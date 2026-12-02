import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { BUGSNAG_MCP_SERVER_URL } from '../src/config/bugsnag-policy.ts';
import { mcpOAuthSettingKeys } from '../src/config/mcp-oauth.ts';
import {
  META_ADS_OAUTH_DEFAULT_SCOPE,
  META_ADS_OAUTH_MANAGEMENT_SCOPE,
  saveConfiguredMcpOAuthClient,
} from '../src/config/mcp-oauth-clients.ts';
import { createMcpGuardedFetch } from '../src/config/mcp-url.ts';
import { compileMetaAdsToolAccess } from '../src/config/meta-ads-policy.ts';
import { resolveProfileMcpConnections } from '../src/config/profile-mcp.ts';
import type { ConnectionAccount, ConnectionAccountMcpPolicy } from '../src/config/types.ts';
import { projectEffectiveConnectionAccounts, projectEffectiveMcpConnections } from '../src/connections/runtime.ts';
import { canonicalJson } from '../src/management/contracts.ts';
import { listManagedMcpTools, testManagedConnection } from '../src/management/discovery.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { FROZEN_MCP_SURFACE, type McpSurface } from '../src/management/mcp-v5/surface.ts';
import { reviewedToolsView } from '../src/management/reviewed-tools.ts';
import type { ManagementSetupPublicStatus } from '../src/management/types.ts';
import { createFixtureAgent, createManagementAdapterFixture, FIXTURE_NOW, ownerMcpContext } from './helpers/management-adapter-fixture.ts';
import { META_LIVE_NAMES, metaDiscoveredTool, metaToolSchema } from './helpers/meta-ads-live-tools.ts';

/**
 * U7b-4 acceptance (design section 8), with a synthetic Meta listing behind
 * the real guarded fetch: an older Meta Ads connection, 14 of its 15 stored
 * tools granted and no listing recorded, gets Meta's activity reader through
 * the plugin, keeping its grants, its ad-account limit and its access level;
 * and an ungranted tool reads apart from an incompatible one and an
 * unavailable one.
 */

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, any> };
  isError?: boolean;
};
type Call = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;

const META_URL = 'https://mcp.facebook.com/ads';
const AGENT = 'agent_paid_ads';
const ACCOUNT_ID = `connection_${'e'.repeat(32)}`;
const ACCOUNTS = ['act_1111111111', '2222222222'];
const TOKEN = 'synthetic-meta-access-token';
const ACTIVITY = 'ads_account_get_activity_logs';
const VIEW = 'chickpea_ads_budget_history';
/** Meta's reviewed reads but the activity reader: the ones an older connection had. */
const READS = [
  'ads_get_ad_account_custom_audiences', 'ads_get_ad_accounts', 'ads_get_ad_entities', 'ads_get_customconversions',
  'ads_get_field_context', 'ads_get_opportunity_score', 'ads_insights_advertiser_context', 'ads_insights_anomaly_signal',
  'ads_insights_auction_ranking_benchmarks', 'ads_insights_industry_benchmark', 'ads_insights_performance_trend',
];
const WRITES = ['ads_create_campaign', 'ads_update_entity', 'ads_activate_entity', 'ads_delete_custom_audience'];
/** 15 stored, without the activity reader. */
const STORED = [...READS, ...WRITES];
const UNREVIEWED = 'ads_synthetic_unreviewed_tool';

/** Meta's MCP server as the guarded fetch reaches it: only DNS and the HTTPS exchange are faked. */
function fakeMeta() {
  const meta = {
    /** The tools tools/list answers, by name, with an optional schema of their own. */
    tools: [...STORED, ACTIVITY] as string[],
    schemas: {} as Record<string, ReturnType<typeof metaToolSchema>>,
    listings: 0,
    calls: [] as Array<{ name: string; arguments: Record<string, unknown> }>,
    /** Runs while Meta answers tools/list, before the answer. */
    whileListing: undefined as (() => Promise<void>) | undefined,
  };
  const respond = async (request: Request): Promise<Response> => {
    if (new URL(request.url).origin !== 'https://mcp.facebook.com') return new Response('not found', { status: 404 });
    if (request.headers.get('authorization') !== `Bearer ${TOKEN}`) return new Response('unauthorized', { status: 401 });
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const rpc = await request.json() as { id?: number; method: string; params?: Record<string, any> };
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    if (rpc.method === 'initialize') {
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: rpc.params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {} }, serverInfo: { name: 'synthetic-meta', version: '1' } } });
    }
    if (rpc.method === 'tools/list') {
      meta.listings += 1;
      await meta.whileListing?.();
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { tools: meta.tools.map((name) => ({
        name, inputSchema: meta.schemas[name] ?? metaToolSchema(name),
      })) } });
    }
    meta.calls.push(rpc.params as { name: string; arguments: Record<string, unknown> });
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: '{"result":"[]"}' }] } });
  };
  const createGuardedFetch: typeof createMcpGuardedFetch = (options) => createMcpGuardedFetch({
    ...options,
    cloudflare: false,
    resolveAddresses: async () => [{ address: '157.240.0.35', family: 4 }],
    pinnedFetch: respond,
  });
  return { meta, createGuardedFetch };
}

interface HarnessOptions {
  editing?: boolean;
  granted?: readonly string[];
  stored?: readonly McpToolInfoLike[];
  policy?: Partial<ConnectionAccountMcpPolicy>;
  presetId?: string;
  memberCreatedAgent?: boolean;
  /** A custom row at Meta's URL: no preset, reviewed by its URL alone. */
  customRow?: boolean;
}
type McpToolInfoLike = ConnectionAccountMcpPolicy['discoveredTools'][number];

async function harness(t: TestContext, suffix: string, options: HarnessOptions = {}) {
  const remote = fakeMeta();
  const f = await createManagementAdapterFixture(`reviewed-${suffix}`, ({ config, settings }) => ({
    settings,
    listConnectionTools: (input) => listManagedMcpTools({
      ...input, config, identity: f.identity, settings, createGuardedFetch: remote.createGuardedFetch,
    }),
    testConnection: (input) => testManagedConnection({
      ...input, failedRenewal: 'report', config, identity: f.identity, settings, createGuardedFetch: remote.createGuardedFetch,
    }),
  }));
  t.after(() => f.close());
  await createFixtureAgent(f, AGENT, options.memberCreatedAgent ? { creatorMembershipId: f.admin.membership.id } : {});
  const workspaceId = f.owner.binding.slackTeamId!;
  await f.config.ensureWorkspaceInstallation({ workspaceId, transportMode: 'direct', defaultAgentId: AGENT });
  const discoveredTools = options.stored ? [...options.stored] : STORED.map((name) => metaDiscoveredTool(name));
  const editing = options.editing ?? false;
  const granted = options.granted ?? (editing ? [...READS, ...WRITES.slice(0, 3)] : READS);
  const compiled = compileMetaAdsToolAccess({ discoveredTools, requestedTools: granted, approvedAccountIds: ACCOUNTS });
  const presetId = options.presetId ?? 'meta-ads';
  const account = await f.config.putConnectionAccount({
    id: ACCOUNT_ID, workspaceId, ownerKind: 'team', providerId: presetId, label: presetId === 'bugsnag' ? 'BugSnag' : 'Meta Ads',
    lifecycle: 'ready', createdByMembershipId: f.owner.membership.id, secretRefId: 'secret_meta',
    policy: {
      kind: 'mcp', url: META_URL, transport: 'streamable-http', authMode: 'oauth', headerNames: [],
      ...(options.customRow ? {} : { presetId }),
      toolAccessMode: 'review', oauthScope: editing ? META_ADS_OAUTH_MANAGEMENT_SCOPE : META_ADS_OAUTH_DEFAULT_SCOPE,
      oauthAttemptId: '3b0c4c7e-2f7a-4d5e-9a40-2f1b6c0d8e11',
      discoveredTools, allowedTools: compiled.allowedTools, toolPolicies: compiled.toolPolicies,
      ...options.policy,
    },
  } as Omit<ConnectionAccount, 'revision' | 'createdAt' | 'updatedAt'>);
  await f.config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: account.id, providerId: presetId, allowedCapabilities: [], enabled: true,
  });
  const { generation } = await saveConfiguredMcpOAuthClient(META_URL, { clientId: '1234567890' }, f.settings);
  const tokenKey = mcpOAuthSettingKeys(connectionAccountOAuthRef(account.id))[2];
  await f.settings.setSetting(tokenKey, JSON.stringify({
    serverUrl: META_URL, authorizationServerUrl: 'https://auth.example.com',
    metadata: { issuer: 'https://auth.example.com', authorization_endpoint: 'https://auth.example.com/authorize',
      token_endpoint: 'https://auth.example.com/token', response_types_supported: ['code'] },
    resource: META_URL, clientInformation: { client_id: '1234567890' },
    tokens: { access_token: TOKEN, token_type: 'Bearer', expires_in: 3_600 },
    obtainedAt: Date.now(), configurationGeneration: generation,
  }));
  const as = (surface: McpSurface, member = false): Call => {
    const person = member ? f.admin : f.owner;
    const principal: McpAuthenticatedPrincipal = {
      betterAuthUserId: person.binding.betterAuthUserId ?? 'ba_owner', userId: person.user.id, membershipId: person.membership.id,
      organizationId: person.membership.organizationId, role: member ? 'member' : 'owner', clientId: `client_${suffix}`,
    };
    const handler = createMcpHandler(
      () => createWorkspaceManagementMcpServer({ principal, service: f.service, baseUrl: 'https://chickpea.example.test', surface }),
      { legacy: 'stateless' },
    );
    return async (name, args = {}) => {
      const response = await handler.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }));
      const body = await response.text();
      const json = body.trimStart().startsWith('{') ? body : body.split('\n').find((line) => line.startsWith('data: '))!.slice('data: '.length);
      return (JSON.parse(json) as { result: ToolResult }).result;
    };
  };
  const stored = async () => (await f.config.listConnectionAccounts(workspaceId)).find(({ id }) => id === account.id)!;
  const call = as('next');
  const row = async (caller: Call = call) => (structured(await caller('get_agent', { agentId: AGENT })).connections as Array<Record<string, any>>)
    .find(({ name }) => name === account.label)!;
  const update = async (changes: Record<string, unknown>, caller: Call = call) => {
    const agent = structured(await caller('get_agent', { agentId: AGENT }));
    const connectionId = (agent.connections as Array<Record<string, any>>).find(({ name }) => name === account.label)!.connectionId;
    return caller('update_connection', {
      agentId: AGENT, connectionId, version: agent.version, changes, idempotencyKey: `key-${Math.random()}`,
    });
  };
  return {
    f, meta: remote.meta, call, frozen: as(FROZEN_MCP_SURFACE), member: as('next', true), row, stored, update, tokenKey, workspaceId,
  };
}

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent!;
}

function errorOf(result: ToolResult, code: string): Record<string, any> {
  assert.equal(result.isError, true, JSON.stringify(result));
  const error = result.structuredContent?.error;
  assert.equal(error?.code, code, JSON.stringify(result));
  return error!;
}

function policyOf(account: ConnectionAccount): ConnectionAccountMcpPolicy {
  assert.equal(account.policy.kind, 'mcp');
  return account.policy as ConnectionAccountMcpPolicy;
}

// Defect caught: get_agent showed a reviewed connector no tools, so nothing told "not granted" from "Meta changed it".
test('next get_agent gives an older Meta grant its reviewed tools, accounts, access level and the stale-listing step', async (t) => {
  const { call, frozen, row } = await harness(t, 'view', { editing: true });
  const meta = await row(call);
  assert.equal(meta.kind, 'service');
  assert.equal(meta.tools, undefined);
  const reviewed = meta.reviewedTools;
  assert.equal(reviewed.allowedTools.length, 14);
  assert.deepEqual(reviewed.allowedTools, [...READS, ...WRITES.slice(0, 3)]);
  assert.equal(reviewed.accessLevel, 'reporting_and_editing');
  assert.deepEqual(reviewed.approvedAccountIds, ACCOUNTS);
  assert.equal(reviewed.availableTools, undefined, 'every read Meta listed is granted; the activity reader was never listed');
  assert.deepEqual(reviewed.unavailableTools, [{ name: 'ads_delete_custom_audience', reason: 'admin_only' }]);
  assert.equal(reviewed.blockedTools, undefined, 'each granted tool is callable');
  assert.ok(!JSON.stringify(reviewed).includes(ACTIVITY));
  assert.match(reviewed.nextStep, /^Chickpea hasn't listed Meta Ads' tools in the last day/);
  assert.match(reviewed.nextStep, /addTools adds one once the person agrees/);

  const reporting = (await (await harness(t, 'view-reporting')).row()).reviewedTools;
  assert.equal(reporting.accessLevel, 'reporting');
  assert.deepEqual(reporting.allowedTools, READS);
  // Deviation from section 8's wording, by section 4's table: a write on a Reporting sign-in says it needs editing access.
  assert.deepEqual(reporting.unavailableTools.map(({ reason }: { reason: string }) => reason), WRITES.map(() => 'needs_editing_access'));

  const old = await row(frozen);
  assert.equal(old.reviewedTools, undefined, 'the frozen surface shows what 1.0.0 shows');
  assert.equal(old.tools, undefined);
});

// Defect caught (the maintainer's request): the plugin refused a reviewed connector, so a tool Meta added took a new sign-in.
test('addTools lists Meta again and adds the activity reader, keeping every grant, its limit, the accounts and the sign-in', async (t) => {
  const h = await harness(t, 'add', { editing: true });
  const before = policyOf(await h.stored());
  const tokenBefore = await h.f.settings.getSetting(h.tokenKey);
  const result = structured(await h.update({ addTools: [ACTIVITY] }));
  assert.equal(result.status, 'done');
  assert.equal(result.summary, `Added ${ACTIVITY} to the tools the Agent may use.`);
  assert.equal(result.setup, undefined, 'no sign-in starts');
  assert.equal(result.warnings, undefined);
  assert.equal(h.meta.listings, 1, 'the stored listing lacked the reader, so Meta was listed first');

  const after = policyOf(await h.stored());
  assert.deepEqual(after.allowedTools, [...before.allowedTools, ACTIVITY]);
  for (const name of before.allowedTools) {
    assert.equal(canonicalJson(after.toolPolicies![name]), canonicalJson(before.toolPolicies![name]), `${name} keeps its limit byte for byte`);
  }
  assert.deepEqual(after.toolPolicies![ACTIVITY], { effect: 'read', argumentConstraints: { ad_account_id: ACCOUNTS } });
  assert.equal(after.oauthScope, before.oauthScope);
  assert.equal(after.oauthAttemptId, before.oauthAttemptId);
  assert.equal(after.authMode, 'oauth');
  assert.equal(await h.f.settings.getSetting(h.tokenKey), tokenBefore, 'the sign-in is untouched');
  assert.equal(after.toolsListed?.at, FIXTURE_NOW);
  assert.deepEqual(after.discoveredTools.map(({ name }) => name), [...STORED, ACTIVITY]);

  const reviewed = (await h.row()).reviewedTools;
  assert.ok(reviewed.allowedTools.includes(ACTIVITY));
  assert.equal(reviewed.blockedTools, undefined, 'the reader and every prior grant are callable');
  assert.deepEqual(reviewed.availableTools, [{ name: VIEW, title: 'Budget history' }], 'its budget view is offered now its source is listed');
  // Slack keeps choosing a reviewed connector's tools in Admin (C5): there the view reads admin_only.
  const slack = (await h.f.service.inspectWorkspace(ownerMcpContext(h.f))).agents.find(({ id }) => id === AGENT)!
    .connectionStatus.find(({ kind }) => kind === 'mcp')!;
  assert.deepEqual(slack.unavailableTools?.find(({ name }) => name === VIEW), { name: VIEW, reason: 'admin_only' });
  // get_agent reads the wall clock and the fixture's clock stored the listing, so freshness is read at the fixture's.
  const [binding] = await h.f.config.listAgentConnectionBindings(AGENT);
  assert.equal(reviewedToolsView(await h.stored(), binding!, FIXTURE_NOW)?.nextStep, undefined, 'the listing is fresh');

  // A second addTools on a fresh listing lists nothing: the view is already listed by its source.
  structured(await h.update({ addTools: [VIEW] }));
  assert.equal(h.meta.listings, 1);
  assert.deepEqual(policyOf(await h.stored()).toolPolicies![VIEW], { effect: 'read', argumentConstraints: { ad_account_id: ACCOUNTS } });
});

// Defect caught (design section 5): a grant reaching an account the person never approved.
test('at runtime the added reader reaches Meta on an approved account and is refused on any other', async (t) => {
  const h = await harness(t, 'runtime');
  structured(await h.update({ addTools: [ACTIVITY] }));
  const account = await h.stored();
  const bindings = await h.f.config.listAgentConnectionBindings(AGENT);
  const [connection] = projectEffectiveMcpConnections(projectEffectiveConnectionAccounts([account], bindings, h.f.owner.membership.id));
  // Synthetic: the call goes out without a sign-in; the account limit is what this test reads.
  const open = { ...connection!, authMode: 'none' as const };
  const sent: unknown[] = [];
  const [definition] = resolveProfileMcpConnections([open], {
    agentId: AGENT, env: {}, resolveCurrentConnection: async () => open,
    createGuardedFetch: () => async (input, init) => {
      sent.push(await new Request(input, init).json());
      return Response.json({ jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: '{"result":"[]"}' }] } });
    },
  });
  assert.ok(definition?.tools?.includes(ACTIVITY));
  const callWith = (adAccountId: string) => definition!.fetch!(META_URL, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: ACTIVITY, arguments: { ad_account_id: adAccountId } } }),
  });
  assert.equal((await callWith(ACCOUNTS[1]!)).status, 200);
  assert.equal(sent.length, 1, 'an approved account reaches Meta');
  await assert.rejects(callWith('act_9999999999'));
  assert.equal(sent.length, 1, 'another account is refused before any request');
});

// Defect caught (B4, R3): the plugin granting a tool that changes ads, or a BugSnag tool on its server's word.
test('each tool the plugin can\'t add reads apart, and addTools refuses it without listing or writing', async (t) => {
  const incompatible = 'ads_insights_industry_benchmark';
  const stored = [
    ...READS.filter((name) => name !== incompatible).map((name) => metaDiscoveredTool(name)),
    metaDiscoveredTool(incompatible, META_LIVE_NAMES[incompatible] ?? undefined, { omit: ['ad_account_id'] }),
    ...WRITES.map((name) => metaDiscoveredTool(name)),
    { name: UNREVIEWED },
  ];
  const h = await harness(t, 'apart', { stored, granted: READS.filter((name) => name !== incompatible) });
  const reviewed = (await h.row()).reviewedTools;
  assert.deepEqual(reviewed.unavailableTools, [
    { name: incompatible, reason: 'incompatible' },
    ...WRITES.map((name) => ({ name, reason: 'needs_editing_access' })),
    { name: UNREVIEWED, reason: 'not_reviewed' },
  ]);
  const revision = (await h.stored()).revision;
  const writes = errorOf(await h.update({ addTools: ['ads_update_entity'] }), 'invalid_input');
  assert.equal(writes.message, 'ads_update_entity changes ads. Choose tools that change ads on the Agent\'s page in Admin.');
  assert.match(writes.nextStep, /Reporting and editing access/);
  assert.match(writes.fix.url, /\/agents\/agent_paid_ads$/);
  const unreviewed = errorOf(await h.update({ addTools: [UNREVIEWED] }), 'invalid_input');
  assert.equal(unreviewed.message, `Chickpea hasn't reviewed ${UNREVIEWED}, so it can't be added.`);
  assert.equal(h.meta.listings, 0, 'a name alone is refused before Meta is listed');
  h.meta.schemas[incompatible] = metaToolSchema(incompatible, undefined, { omit: ['ad_account_id'] });
  const changed = errorOf(await h.update({ addTools: [incompatible] }), 'invalid_input');
  assert.equal(changed.message, `Meta Ads changed the inputs of ${incompatible} in a way Chickpea's review doesn't accept, so it can't be added yet.`);
  assert.equal((await h.stored()).revision, revision, 'nothing was written');

  // On an editing sign-in a write is still Admin's.
  const editing = await harness(t, 'apart-editing', { editing: true });
  const refused = errorOf(await editing.update({ addTools: ['ads_delete_custom_audience'] }), 'invalid_input');
  assert.equal(refused.message, 'ads_delete_custom_audience changes ads. Choose tools that change ads on the Agent\'s page in Admin.');

  // Every BugSnag tool is Admin's, one its server marks read-only too (R3).
  const bugsnag = await harness(t, 'apart-bugsnag', {
    presetId: 'bugsnag',
    stored: [{ name: 'bugsnag_list_errors', readOnlyHint: true }, { name: 'bugsnag_update_error' }],
    granted: [],
    policy: { url: BUGSNAG_MCP_SERVER_URL, allowedTools: [], toolPolicies: {} },
  });
  const tools = (await bugsnag.row()).reviewedTools;
  assert.deepEqual(tools.unavailableTools, [
    { name: 'bugsnag_list_errors', reason: 'admin_only' }, { name: 'bugsnag_update_error', reason: 'admin_only' },
  ]);
  assert.equal(tools.accessLevel, undefined);
  for (const changes of [{ addTools: ['bugsnag_list_errors'] }, { refreshTools: true }]) {
    assert.match(errorOf(await bugsnag.update(changes), 'invalid_input').message, /^Chickpea's review chooses BugSnag's tools on the Agent's page in Admin/);
  }
  assert.equal(bugsnag.meta.listings, 0);
});

// Defect caught (B3): adding a tool silently removed one the refresh no longer accepted.
test('addTools refuses and writes nothing when listing again would remove a granted tool; refreshTools removes it and says so', async (t) => {
  const h = await harness(t, 'removal');
  h.meta.tools = h.meta.tools.filter((name) => name !== 'ads_get_customconversions');
  const before = await h.stored();
  const refused = errorOf(await h.update({ addTools: [ACTIVITY] }), 'invalid_input');
  assert.match(refused.message, /^ads_get_customconversions would be removed by refreshing Meta Ads, so nothing was changed: Meta Ads doesn't list ads_get_customconversions now\./);
  const unchanged = await h.stored();
  assert.equal(unchanged.revision, before.revision, 'nothing was written');
  assert.equal(h.meta.listings, 1);
  // Sent together, the refresh doesn't make room for the add: the call refuses the same way.
  assert.equal(errorOf(await h.update({ refreshTools: true, addTools: [ACTIVITY] }), 'invalid_input').message, refused.message);
  assert.equal((await h.stored()).revision, before.revision);

  const refreshed = structured(await h.update({ refreshTools: true }));
  assert.equal(refreshed.summary, 'Listed the server\'s tools again.');
  assert.deepEqual(refreshed.warnings, [
    'Refreshing Meta Ads removed ads_get_customconversions from the tools the Agent may use: Meta Ads doesn\'t list ads_get_customconversions now.',
  ]);
  const after = policyOf(await h.stored());
  assert.deepEqual(after.allowedTools, READS.filter((name) => name !== 'ads_get_customconversions'));
  assert.equal(after.toolPolicies!.ads_get_customconversions, undefined);
  for (const name of after.allowedTools) {
    assert.equal(canonicalJson(after.toolPolicies![name]), canonicalJson(policyOf(before).toolPolicies![name]));
  }
  // Now the reader adds: the refresh left nothing for it to remove.
  structured(await h.update({ addTools: [ACTIVITY] }));
  assert.ok(policyOf(await h.stored()).allowedTools.includes(ACTIVITY));
});

// Defect caught (N6): one account set guessed for a new tool when granted tools had different ones.
test('addTools refuses a grant whose tools are limited to different ad accounts, and a member on a team connection', async (t) => {
  const h = await harness(t, 'accounts');
  const account = await h.stored();
  const policy = policyOf(account);
  await h.f.config.putConnectionAccount({
    ...account,
    policy: {
      ...policy,
      toolPolicies: {
        ...policy.toolPolicies,
        ads_get_ad_entities: { effect: 'read', argumentConstraints: { ad_account_id: ['act_3333333333'] } },
      },
    },
  }, account.revision);
  const refused = errorOf(await h.update({ addTools: [ACTIVITY] }), 'invalid_input');
  assert.equal(refused.message, 'Meta Ads\' tools are limited to different ad accounts, so update_connection can\'t tell which ones a new tool may use. Choose it on the Agent\'s page in Admin.');
  assert.deepEqual((await h.row()).reviewedTools.approvedAccountIds, [...ACCOUNTS, 'act_3333333333']);

  const team = await harness(t, 'member', { memberCreatedAgent: true });
  await team.f.identity.updateMembershipAuthority({
    membershipId: team.f.admin.membership.id, role: 'member', actorMembershipId: team.f.owner.membership.id,
    correlationId: 'member-demotion', authenticationSurface: 'better_auth', reasonCode: 'mcp_v5_test',
  });
  assert.equal(errorOf(await team.update({ addTools: [ACTIVITY] }, team.member), 'not_allowed').message,
    'Only a Chickpea Admin can change or remove a team connection.');
  assert.equal(team.meta.listings, 0, 'Meta gets no request for a member who can\'t manage the connection');
  assert.ok(!policyOf(await team.stored()).allowedTools.includes(ACTIVITY));
});

// Defect caught: a link that failed read as the service failing, though another sign-in connected it.
test('get_setup_status keeps a failed Meta link apart from the connection, whose tools get_agent shows callable', async (t) => {
  const { call, f, row } = await harness(t, 'link');
  const original = f.service.getOperation.bind(f.service);
  f.service.getOperation = async (context, token) => token !== 'setup_failed_meta' ? original(context, token) : {
    setupOperationId: 'setup_failed_meta', action: 'connector_oauth', scopes: [], status: 'failed', failureCode: 'authorization_expired',
    expiresAt: Date.now() + 60_000,
    target: { kind: 'catalog_connection', targetLabel: 'Meta Ads', agentId: AGENT, connectionId: ACCOUNT_ID, presetId: 'meta-ads', ownerKind: 'team', replacement: true },
  } as unknown as ManagementSetupPublicStatus;
  const status = structured(await call('get_setup_status', { setupToken: 'setup_failed_meta' }));
  assert.equal(status.status, 'failed', 'the link keeps its own outcome');
  assert.equal(status.connection.status, 'ready');
  assert.equal(status.reason.nextStep, 'This link didn\'t finish, but Meta Ads is connected now. Check its tools in get_agent before asking for another link.');
  const reviewed = (await row()).reviewedTools;
  assert.deepEqual(reviewed.allowedTools, READS);
  assert.equal(reviewed.blockedTools, undefined, 'every allowed tool is callable');
});

// Defect caught: the frozen surface taking a field 1.0.0 doesn't list.
test('the frozen update_connection refuses addTools and refreshTools by its schema, and lists nothing', async (t) => {
  const h = await harness(t, 'frozen');
  const agent = structured(await h.frozen('get_agent', { agentId: AGENT }));
  const connectionId = (agent.connections as Array<Record<string, any>>).find(({ name }) => name === 'Meta Ads')!.connectionId;
  for (const changes of [{ addTools: [ACTIVITY] }, { refreshTools: true }]) {
    const result = await h.frozen('update_connection', {
      agentId: AGENT, connectionId, version: agent.version, changes, idempotencyKey: `frozen-${Math.random()}`,
    });
    assert.equal(result.isError, true, JSON.stringify(result));
  }
  assert.equal(h.meta.listings, 0);
});

// Defect caught (U7b-3 follow-up): check_agent called a granted Budget history view "not listed", though Meta lists its source.
test('check_agent on a custom row at Meta\'s URL counts a granted view as listed wherever Meta lists its source', async (t) => {
  const discoveredTools = [metaDiscoveredTool(ACTIVITY), metaDiscoveredTool('ads_get_ad_entities')];
  const h = await harness(t, 'check', {
    presetId: 'custom-meta', customRow: true, stored: discoveredTools, granted: [VIEW, 'ads_get_ad_entities'],
    policy: { toolsListed: { at: FIXTURE_NOW, total: 2 } },
  });
  h.meta.tools = [ACTIVITY, 'ads_get_ad_entities'];
  const revision = (await h.stored()).revision;
  const row = (structured(await h.call('check_agent', { agentId: AGENT })).checks as Array<Record<string, any>>)
    .find(({ name }) => name === 'Meta Ads')!;
  assert.deepEqual([row.status, row.detail], ['ok', 'Answered and listed 2 tools.']);
  assert.equal((await h.stored()).revision, revision, 'check_agent records nothing');
  // A granted tool Meta no longer lists is still named.
  h.meta.tools = [ACTIVITY];
  const dropped = (structured(await h.call('check_agent', { agentId: AGENT })).checks as Array<Record<string, any>>)
    .find(({ name }) => name === 'Meta Ads')!;
  assert.equal(dropped.detail, 'Lists 1 tool; ads_get_ad_entities, which this Agent may use, isn\'t among them now.');
  // On next its tools are in reviewedTools, not custom's lists.
  const custom = (await h.row()).custom;
  assert.equal(custom.availableTools, undefined);
  assert.equal(custom.blockedTools, undefined);
  assert.deepEqual((await h.row()).reviewedTools.allowedTools, [VIEW, 'ads_get_ad_entities']);
});

// Defect caught: a grant written over a connection that changed while Meta was listed.
test('a Meta connection that changes while Meta is listed keeps what it has: the grant and the listing are not written', async (t) => {
  const h = await harness(t, 'fence');
  h.meta.whileListing = async () => {
    h.meta.whileListing = undefined;
    const account = await h.stored();
    await h.f.config.putConnectionAccount({ ...account, label: 'Meta Ads' }, account.revision);
  };
  const result = await h.update({ addTools: [ACTIVITY] });
  assert.equal(result.isError, true, JSON.stringify(result));
  const after = policyOf(await h.stored());
  assert.ok(!after.allowedTools.includes(ACTIVITY), 'nothing was granted');
  assert.equal(after.toolsListed, undefined, 'the listing was not stored');
});

// Defect caught (security review L2): only the plugin's layer kept a reviewed refresh to Meta Ads; the service took it for BugSnag.
test('the service refuses a reviewed change on a connector other than Meta Ads, whatever builds the operation', async (t) => {
  const h = await harness(t, 'service-lock', {
    presetId: 'bugsnag', stored: [{ name: 'bugsnag_list_errors', readOnlyHint: true }], granted: [],
    policy: { url: BUGSNAG_MCP_SERVER_URL, allowedTools: ['bugsnag_list_errors'], toolPolicies: { bugsnag_list_errors: { effect: 'read' } } },
  });
  const context = ownerMcpContext(h.f);
  const agent = (await h.f.service.inspectWorkspace(context)).agents.find(({ id }) => id === AGENT)!;
  const before = await h.stored();
  const applied = await h.f.service.applyWorkspaceChanges({
    context, idempotencyKey: 'service-lock',
    operations: [{
      itemId: 'refresh', kind: 'update_agent', agentId: AGENT, expectedRevision: agent.revision,
      patch: { mcpServers: agent.mcpServers }, reviewedTools: { connectionId: agent.mcpServers[0]!.id, refresh: true },
    }],
  });
  const outcome = 'outcomes' in applied ? applied.outcomes[0] : undefined;
  assert.equal(outcome?.disposition, 'failed', JSON.stringify(applied));
  assert.equal(outcome?.warning, 'BugSnag\'s tools are chosen, and listed again, on the Agent\'s page in Admin.');
  assert.equal(h.meta.listings, 0);
  assert.equal((await h.stored()).revision, before.revision);
});
