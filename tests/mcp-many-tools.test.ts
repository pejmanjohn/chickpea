import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { MAX_MCP_TOOLS } from '../src/config/mcp-limits.ts';
import { discoverMcpTools, type McpConnectInput } from '../src/config/mcp-test.ts';
import { createMcpGuardedFetch } from '../src/config/mcp-url.ts';
import type { ConnectionAccount, ConnectionAccountMcpPolicy, CustomAgentConfig, McpToolsListed } from '../src/config/types.ts';
import {
  discoverOpenMcpServer,
  listManagedMcpTools,
  saveManagedConnectionKey,
  testManagedConnection,
} from '../src/management/discovery.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { executeHostSlackManagementApproval } from '../src/management/slack-approval.ts';
import { invokeSlackWorkspaceManagementTool } from '../src/management/slack-tools.ts';
import type { ManagementApplyResult } from '../src/management/types.ts';
import { explainAgentOutputFrozen } from '../src/management/mcp-v5/schemas.ts';
import { FROZEN_MCP_SURFACE, nextOnlyNameIn, type McpSurface } from '../src/management/mcp-v5/surface.ts';
import { manyToolName, manyToolsServer, type ManyToolsOptions } from '../qa/connection-gauntlet/target/many.ts';
import { createFixtureAgent, createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';
import { canonicalJson, captureSurface, resolvedForm, SURFACE_CLIENTS, type SurfaceFixture } from './helpers/mcp-surface.ts';

/**
 * U11-2: an MCP server with more tools than Chickpea keeps, on the official
 * server SDK in process (100 tools, 25 to a page). A listing reads on past
 * MAX_MCP_TOOLS only for a tool a grant names or a search, within its bounds.
 * Key saves and checks read no extra page. A search is matched in Chickpea.
 */

const URL_ = 'https://mcp.many.example/mcp';
const AGENT = 'agent_many';
const TOOL_80 = manyToolName(80);
const KEY = ['sk', 'many', '0123456789abcdef'].join('-');
const FIRST_64 = Array.from({ length: MAX_MCP_TOOLS }, (_, index) => manyToolName(index + 1));

/**
 * The server, and the cursor of every tools/list page and the body of every
 * request Chickpea sent it. With `bearer`, it answers only that key.
 */
function recordedServer(options: ManyToolsOptions & { bearer?: string } = {}) {
  const server = manyToolsServer(options);
  const pages: Array<string | undefined> = [];
  const bodies: string[] = [];
  const respond = async (request: Request): Promise<Response> => {
    if (options.bearer && request.headers.get('authorization') !== `Bearer ${options.bearer}`) {
      return new Response('unauthorized', { status: 401, headers: { 'www-authenticate': 'Bearer realm="many"' } });
    }
    const body = request.method === 'POST' ? await request.clone().text() : '';
    bodies.push(body);
    const rpc = body ? JSON.parse(body) as { method?: string; params?: { cursor?: string } } : {};
    if (rpc.method === 'tools/list') pages.push(rpc.params?.cursor);
    return server.fetch(request);
  };
  const fetch: typeof globalThis.fetch = (input, init) => respond(new Request(input, init));
  /** The real guarded fetch, pinned to the server's origin; only DNS and the exchange are faked. */
  const createGuardedFetch: typeof createMcpGuardedFetch = (guard) => createMcpGuardedFetch({
    ...guard, cloudflare: false, resolveAddresses: async () => [{ address: '93.184.216.34', family: 4 }], pinnedFetch: respond,
  });
  return { pages, bodies, fetch, createGuardedFetch };
}

const base: McpConnectInput = { id: 'many', url: URL_, transport: 'streamable-http', headers: {} };

// Defect caught: a tool past the 64th couldn't be chosen, because no listing read the page it is on.
test('a grant naming tool 80 reads on to the page it is on, keeps it, and counts the whole server', async () => {
  const server = recordedServer();
  const result = await discoverMcpTools({ ...base, grantedTools: [TOOL_80], findTools: [TOOL_80] }, undefined, () => server.fetch);
  assert.deepEqual(server.pages, [undefined, '25', '50', '75']);
  assert.deepEqual(result.tools.map(({ name }) => name), [...FIRST_64.slice(0, 63), TOOL_80]);
  assert.equal(result.total, 100);
  assert.equal(result.more, undefined);
});

// Defect caught (D2 N14): counting on every listing writer added seconds to a key save.
test('a granted tool past the 64th alone, as key saves and checks pass it, reads no extra page', async () => {
  const server = recordedServer();
  const result = await discoverMcpTools({ ...base, grantedTools: [TOOL_80] }, undefined, () => server.fetch);
  assert.deepEqual(server.pages, [undefined, '25', '50']);
  assert.deepEqual(result.tools.map(({ name }) => name), FIRST_64);
  assert.equal(result.total, 75, 'the rest of the page it stopped in is counted');
  assert.equal(result.more, true);
});

test('250 tools 10 to a page: a grant naming a tool the server lacks reads 20 pages, then stops with more', async () => {
  const server = recordedServer({ count: 250, pageSize: 10 });
  const result = await discoverMcpTools({ ...base, findTools: ['many_999'] }, undefined, () => server.fetch);
  assert.equal(server.pages.length, 20);
  assert.equal(result.total, 200);
  assert.equal(result.more, true);
  assert.equal(result.tools.length, MAX_MCP_TOOLS);
});

test('the extra pages stop at their deadline: what was read is kept, a slow page is not waited for', async () => {
  const server = recordedServer({ delayMs: (cursor) => cursor === '75' ? 400 : 0 });
  const started = Date.now();
  const result = await discoverMcpTools(
    { ...base, findTools: [TOOL_80], extraPagesDeadlineMs: 50 }, undefined, () => server.fetch,
  );
  assert.ok(Date.now() - started < 400, 'the slow page was not waited for');
  assert.equal(result.total, 75);
  assert.equal(result.more, true);
  assert.ok(!result.tools.some(({ name }) => name === TOOL_80));
});

// Defect caught: the deadline helper swallowing a refused request, so a listing made past a changed account is stored.
test('a request refused on an extra page fails the listing; the deadline does not turn it into a short list', async () => {
  const server = recordedServer();
  const refused = new Error('the account changed');
  await assert.rejects(discoverMcpTools({
    ...base, findTools: [TOOL_80],
    authorizeRequest: async () => { if (server.pages.length >= 3) throw refused; },
  }, undefined, server.createGuardedFetch), (error) => error === refused || (error as Error).cause === refused || /account changed/.test(String((error as Error).message)));
  assert.deepEqual(server.pages, [undefined, '25', '50'], 'the fourth page was never sent');
});

// Defect caught: a search sent to the server, or one that stopped at the 64 Chickpea keeps.
test('a tool search reads every page, matches in Chickpea, and sends the server none of its words', async () => {
  const server = recordedServer();
  const result = await discoverMcpTools({ ...base, toolSearch: 'Invoice create' }, undefined, () => server.fetch);
  assert.deepEqual(server.pages, [undefined, '25', '50', '75']);
  assert.deepEqual(result.matches, [20, 40, 60, 80, 100].map((position) => ({
    name: manyToolName(position), title: `Create invoice ${position}`, readOnlyHint: false, destructiveHint: false,
  })));
  assert.ok(server.bodies.length > 0);
  assert.ok(server.bodies.every((body) => !/invoice|create/i.test(body)), 'no request carried the search');
  const broad = await discoverMcpTools({ ...base, toolSearch: 'record' }, undefined, () => recordedServer().fetch);
  assert.equal(broad.matches?.length, 50, 'at most 50 matches');
});

/** A ready connection to the server, as its first key save stored it: 64 of at least 75 tools. */
async function writerFixture(
  t: TestContext,
  suffix: string,
  /** `toolsListed: undefined` is a row no listing recorded. */
  policy: Partial<Omit<ConnectionAccountMcpPolicy, 'toolsListed'>> & { toolsListed?: McpToolsListed | undefined } = {},
  lifecycle: ConnectionAccount['lifecycle'] = 'ready',
) {
  const f = await createManagementAdapterFixture(`many-tools-${suffix}`);
  t.after(() => f.close());
  await createFixtureAgent(f, AGENT);
  const workspaceId = f.owner.binding.slackTeamId!;
  const account = await f.config.putConnectionAccount({
    id: `connection_${'m'.repeat(32)}`, workspaceId, ownerKind: 'team', providerId: 'many', label: 'Many', lifecycle,
    createdByMembershipId: f.owner.membership.id, secretRefId: 'secret_many',
    policy: {
      kind: 'mcp', url: URL_, transport: 'streamable-http', authMode: 'none', headerNames: [],
      discoveredTools: FIRST_64.map((name) => ({ name })), allowedTools: [manyToolName(3), TOOL_80],
      toolsListed: { at: 1, total: 75, more: true }, ...policy,
    },
  } as Omit<ConnectionAccount, 'revision' | 'createdAt' | 'updatedAt'>);
  await f.config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: account.id, providerId: 'many', allowedCapabilities: [], enabled: true,
  });
  const actor = { workspaceId, actorMembershipId: f.owner.membership.id };
  const stored = async () => (await f.config.listConnectionAccounts(workspaceId)).find(({ id }) => id === account.id)!;
  return { f, account, actor, stored };
}

// Defect caught: a key saved again dropped a granted tool past the 64th, or read on to find it.
test('a key saved again (a reconnect) reads no extra page and keeps the granted tool at position 80', async (t) => {
  const { f, account, actor, stored } = await writerFixture(t, 'rekey', { authMode: 'bearer' });
  const server = recordedServer({ bearer: KEY });
  await saveManagedConnectionKey({
    agentId: AGENT, connectionId: account.id, actor, key: KEY, expectedRevision: account.revision, surface: 'mcp',
    config: f.config, settings: f.settings,
    connectionCheck: { discoverMcp: (input) => discoverMcpTools(input, undefined, () => server.fetch) },
  });
  assert.deepEqual(server.pages, [undefined, '25', '50'], 'a key save reads no extra page');
  const saved = await stored();
  assert.equal(saved.policy.kind, 'mcp');
  if (saved.policy.kind !== 'mcp') return;
  assert.deepEqual(saved.policy.allowedTools, [manyToolName(3), TOOL_80], 'the granted tool at position 80 stays granted');
  assert.deepEqual(saved.policy.toolsListed && { total: saved.policy.toolsListed.total, more: saved.policy.toolsListed.more }, { total: 75, more: true });
});

// Defect caught (X8): a first key save kept only the granted tools in the 64 it read, so a grant of tool 80 was lost unsaid.
// X8 fix round 1: a row no listing recorded can't say whether its grant was made on this server, so nothing unlisted is kept.
test('a first key save in Slack chat reads no extra page, keeps only the granted tools it read, and names the rest', async (t) => {
  const first = { authMode: 'bearer' as const, discoveredTools: [], toolsListed: undefined };
  const { f, account, actor, stored } = await writerFixture(t, 'first-key', first, 'pending');
  const server = recordedServer({ bearer: KEY });
  const check = await saveManagedConnectionKey({
    agentId: AGENT, connectionId: account.id, actor, key: KEY, expectedRevision: account.revision, surface: 'mcp',
    config: f.config, settings: f.settings,
    connectionCheck: { discoverMcp: (input) => discoverMcpTools(input, undefined, () => server.fetch) },
  });
  assert.deepEqual(server.pages, [undefined, '25', '50'], 'a key save reads no extra page');
  const saved = await stored();
  assert.equal(saved.lifecycle, 'ready');
  assert.equal(saved.policy.kind, 'mcp');
  if (saved.policy.kind !== 'mcp') return;
  assert.deepEqual(saved.policy.allowedTools, [manyToolName(3)]);
  assert.deepEqual(saved.policy.toolsListed && { total: saved.policy.toolsListed.total, more: saved.policy.toolsListed.more }, { total: 75, more: true });
  assert.deepEqual('toolsNotFound' in check && check.toolsNotFound, [TOOL_80], 'the save names the tool it dropped');

  // A server read to its end that has no tool 80 says so: the grant keeps only what it lists.
  const small = await writerFixture(t, 'first-key-small', first, 'pending');
  const whole = recordedServer({ bearer: KEY, count: 30, pageSize: 30 });
  const wholeCheck = await saveManagedConnectionKey({
    agentId: AGENT, connectionId: small.account.id, actor: small.actor, key: KEY, expectedRevision: small.account.revision, surface: 'mcp',
    config: small.f.config, settings: small.f.settings,
    connectionCheck: { discoverMcp: (input) => discoverMcpTools(input, undefined, () => whole.fetch) },
  });
  const narrowed = await small.stored();
  assert.deepEqual(narrowed.policy.kind === 'mcp' && narrowed.policy.allowedTools, [manyToolName(3)]);
  assert.equal('toolsNotFound' in wholeCheck ? wholeCheck.toolsNotFound : undefined, undefined, 'a listing read to its end names none');
});

test('checks read no extra page; a search reads on and reports what it matched and how many tools it read', async (t) => {
  const { f, account, actor, stored } = await writerFixture(t, 'check');
  const before = await stored();
  const server = recordedServer();
  const check = { agentId: AGENT, connectionId: account.id, actor, failedRenewal: 'report' as const, config: f.config, identity: f.identity, settings: f.settings, createGuardedFetch: server.createGuardedFetch };
  const checked = await testManagedConnection(check);
  assert.equal(checked.kind, 'ok');
  assert.deepEqual(server.pages, [undefined, '25', '50'], 'a check reads no extra page');
  server.pages.length = 0;
  const searched = await testManagedConnection({ ...check, toolSearch: 'invoice' });
  assert.deepEqual(server.pages, [undefined, '25', '50', '75']);
  assert.deepEqual(searched.matches?.map(({ name }) => name), [20, 40, 60, 80, 100].map(manyToolName));
  assert.equal(searched.total, 100);
  assert.equal((await stored()).revision, before.revision, 'checks and searches write nothing');
});

test('the listings that write a grant read on for the tools it names: update_connection\'s and an open server\'s', async (t) => {
  const { f, account, actor } = await writerFixture(t, 'writers');
  const server = recordedServer();
  const listed = await listManagedMcpTools({
    agentId: AGENT, connectionId: account.id, actor, grantedTools: [manyToolName(3), TOOL_80], findTools: [TOOL_80],
    config: f.config, identity: f.identity, settings: f.settings, createGuardedFetch: server.createGuardedFetch,
  });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  if (listed.ok) assert.ok(listed.listing.tools.some(({ name }) => name === TOOL_80));
  assert.deepEqual(server.pages, [undefined, '25', '50', '75']);
  const open = await discoverOpenMcpServer({
    server: { id: 'many', url: URL_, transport: 'streamable-http', grantedTools: [TOOL_80], findTools: [TOOL_80] },
    createGuardedFetch: recordedServer().createGuardedFetch,
  });
  assert.equal(open.ok, true, JSON.stringify(open));
  if (open.ok) assert.equal(open.total, 100);
});

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, any> };
  isError?: boolean;
};

/** The management MCP on next and frozen, with the service's real listing, test and open-server discovery. */
async function surfaceHarness(
  t: TestContext,
  suffix: string,
  policy: Partial<ConnectionAccountMcpPolicy> = {},
  serverOptions: ManyToolsOptions = {},
  agent: Partial<CustomAgentConfig> = {},
) {
  const server = recordedServer(serverOptions);
  const f = await createManagementAdapterFixture(`many-surface-${suffix}`, ({ config, settings }) => ({
    settings,
    testConnection: (input) => testManagedConnection({
      ...input, failedRenewal: 'report', config, identity: f.identity, settings, createGuardedFetch: server.createGuardedFetch,
    }),
    listConnectionTools: (input) => listManagedMcpTools({
      ...input, config, identity: f.identity, settings, createGuardedFetch: server.createGuardedFetch,
    }),
    discoverMcpServer: (open) => discoverOpenMcpServer({ server: open, createGuardedFetch: server.createGuardedFetch }),
  }));
  t.after(() => f.close());
  await createFixtureAgent(f, AGENT, { model: 'local-stub/many', ...agent });
  const workspaceId = f.owner.binding.slackTeamId!;
  await f.config.ensureWorkspaceInstallation({ workspaceId, transportMode: 'direct', botUserId: 'UBOT', runtimeContract: 'chickpea-v1' });
  const account = await f.config.putConnectionAccount({
    id: `connection_${'m'.repeat(32)}`, workspaceId, ownerKind: 'team', providerId: 'many', label: 'Many', lifecycle: 'ready',
    createdByMembershipId: f.owner.membership.id, secretRefId: 'secret_many',
    policy: {
      kind: 'mcp', url: URL_, transport: 'streamable-http', authMode: 'none', headerNames: [],
      discoveredTools: FIRST_64.map((name) => ({ name })), allowedTools: [manyToolName(3)],
      toolsListed: { at: 1, total: 75, more: true }, ...policy,
    },
  } as Omit<ConnectionAccount, 'revision' | 'createdAt' | 'updatedAt'>);
  await f.config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: account.id, providerId: 'many', allowedCapabilities: [], enabled: true,
  });
  const principal: McpAuthenticatedPrincipal = {
    betterAuthUserId: f.owner.binding.betterAuthUserId ?? 'ba_owner', userId: f.owner.user.id, membershipId: f.owner.membership.id,
    organizationId: f.owner.membership.organizationId, role: 'owner', clientId: `client_${suffix}`,
  };
  const as = (surface: McpSurface) => {
    const handler = createMcpHandler(
      () => createWorkspaceManagementMcpServer({ principal, service: f.service, baseUrl: 'https://chickpea.example.test', surface }),
      { legacy: 'stateless' },
    );
    return async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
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
  const update = async (changes: Record<string, unknown>) => {
    const agent = structured(await call('get_agent', { agentId: AGENT }));
    return call('update_connection', {
      agentId: AGENT, connectionId: 'many', version: agent.version, changes, idempotencyKey: `key-${Math.random()}`,
    });
  };
  return { f, server, account, call, frozen: as(FROZEN_MCP_SURFACE), stored, update, workspaceId };
}

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent!;
}

test('update_connection addTools names tool 80: Chickpea reads on to find it, saves it, and a refresh keeps it listed', async (t) => {
  const { server, stored, update } = await surfaceHarness(t, 'add');
  structured(await update({ addTools: [TOOL_80] }));
  assert.deepEqual(server.pages, [undefined, '25', '50', '75']);
  const added = await stored();
  assert.equal(added.policy.kind, 'mcp');
  if (added.policy.kind !== 'mcp') return;
  assert.deepEqual(added.policy.allowedTools, [manyToolName(3), TOOL_80]);
  assert.ok(added.policy.discoveredTools.some(({ name }) => name === TOOL_80), 'the stored listing names it');
  assert.equal(added.policy.toolsListed?.total, 100);
  assert.equal(added.policy.toolsListed?.more, undefined);

  server.pages.length = 0;
  structured(await update({ refreshTools: true }));
  assert.deepEqual(server.pages, [undefined, '25', '50', '75'], 'a refresh reads on for the granted tool');
  const refreshed = await stored();
  assert.ok(refreshed.policy.kind === 'mcp' && refreshed.policy.discoveredTools.some(({ name }) => name === TOOL_80));
  assert.deepEqual(refreshed.policy.kind === 'mcp' && refreshed.policy.allowedTools, [manyToolName(3), TOOL_80]);
});

/**
 * A person (the owner unless given) asks the Agent in a Slack DM to choose `tools` on Many, and on each of `others`
 * too, then approves what it proposes.
 */
async function slackChoice(
  h: Awaited<ReturnType<typeof surfaceHarness>>,
  tools: string[],
  person: Pick<typeof h.f.owner, 'binding'> = h.f.owner,
  others: ConnectionAccount[] = [],
) {
  const { f, workspaceId } = h;
  const servers = [await h.stored(), ...others].map((account) => {
    if (account.policy.kind !== 'mcp') throw new Error('not MCP');
    const { policy } = account;
    return {
      id: account.providerId, displayName: account.label, url: policy.url, transport: policy.transport, authMode: policy.authMode,
      headerNames: policy.headerNames, enabled: true, allowedTools: tools,
    };
  });
  const turn = (n: number) => ({ eventId: `Ev_MANY_${n}`, messageTs: `800.${n + 1}`, turnJobId: `turn_MANY_${n}` });
  const agent = await f.config.getAgent(AGENT);
  const applied = await invokeSlackWorkspaceManagementTool({
    signal: {
      agentId: AGENT, workspaceId, channelId: 'D_MANY', threadTs: '800.1', conversationKind: 'im',
      slackUserId: person.binding.slackUserId!, ...turn(1), requesterText: `let the Agent use ${tools.join(' and ')} from Many`,
    },
    identity: f.identity, service: f.service, name: 'apply_workspace_changes',
    args: {
      idempotencyKey: `many-${tools.join('-')}`,
      operations: [{
        itemId: 'tools', kind: 'update_agent', agentId: AGENT, expectedRevision: agent.revision,
        patch: { mcpServers: servers },
      }],
    } as never,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const [outcome] = (applied as { result: ManagementApplyResult }).result.outcomes;
  const approve = async () => executeHostSlackManagementApproval({
    turn: {
      workspaceId, channelId: 'D_MANY', threadTs: '800.1', channelType: 'im', ...turn(2), text: 'Approved.',
      userId: person.binding.slackUserId!, source: 'dm_message', contextMode: 'dm_history',
      uiResponse: { surfaceId: 'surface_approval', namespace: 'host', kind: 'approval', choice: 0 },
    },
    assignment: { workspaceId, channelId: 'D_MANY', agentId: AGENT, runtimeContract: 'chickpea-v1', agent: await f.config.getAgent(AGENT) },
    turnJobId: turn(2).turnJobId, proposalId: outcome!.proposalId!,
    dependencies: { identity: f.identity, config: f.config, management: f.management, service: f.service },
  });
  return { outcome: outcome!, approve };
}

// Defect caught (X8): Slack proposed tool 80, the person approved, and the apply refused it against the 64 Chickpea kept.
test('a Slack choice of tool 80 lists the server before it proposes, and the approved change reads on and saves it', async (t) => {
  const h = await surfaceHarness(t, 'slack');
  const { outcome, approve } = await slackChoice(h, [manyToolName(3), TOOL_80]);
  assert.equal(outcome.disposition, 'confirmation_required', JSON.stringify(outcome));
  assert.deepEqual(h.server.pages, [undefined, '25', '50', '75'], 'listed on to find it before the proposal');
  const proposed = await h.stored();
  assert.deepEqual(proposed.policy.kind === 'mcp' && proposed.policy.allowedTools, [manyToolName(3)],
    'nothing is granted before the person approves');

  h.server.pages.length = 0;
  await approve();
  assert.deepEqual(h.server.pages, [undefined, '25', '50', '75'], 'the approved change lists it again');
  const saved = await h.stored();
  assert.equal(saved.policy.kind, 'mcp');
  if (saved.policy.kind !== 'mcp') return;
  assert.deepEqual(saved.policy.allowedTools, [manyToolName(3), TOOL_80]);
  assert.ok(saved.policy.discoveredTools.some(({ name }) => name === TOOL_80), 'the stored listing names it');
  assert.equal(saved.policy.toolsListed?.total, 100);
});

test('a Slack choice of a tool the server lacks is refused before any proposal, with how much Chickpea read', async (t) => {
  const h = await surfaceHarness(t, 'slack-refused');
  const before = await h.stored();
  const { outcome } = await slackChoice(h, [manyToolName(3), 'many_999']);
  assert.equal(outcome.disposition, 'failed', JSON.stringify(outcome));
  assert.equal(outcome.proposalId, undefined, 'no approval is asked for');
  assert.match(outcome.warning ?? '', /^Many does not offer many_999: Chickpea read all 100 of its tools\. Check the name against Many's docs\.$/);
  assert.equal((await h.stored()).revision, before.revision);

  // The frozen surface never lists: its grant of tool 80 is refused against the stored listing, as before.
  h.server.pages.length = 0;
  const agent = structured(await h.frozen('get_agent', { agentId: AGENT }));
  const frozen = await h.frozen('update_connection', {
    agentId: AGENT, connectionId: 'many', version: agent.version, changes: { allowedTools: [manyToolName(3), TOOL_80] }, idempotencyKey: 'frozen-80',
  });
  assert.equal(frozen.isError, true, JSON.stringify(frozen));
  assert.deepEqual(h.server.pages, [], 'the frozen surface sent the server nothing');
});

// Defect caught (X8 review): nothing held the check that keeps a member's Slack edit from listing a team connection's server with its saved key.
test('a member who can edit the Agent but not its team connection is refused before a Slack choice lists the server', async (t) => {
  const h = await surfaceHarness(t, 'slack-member', {}, {}, { editPolicy: 'all_workspace_members' });
  await h.f.identity.updateMembershipAuthority({
    membershipId: h.f.admin.membership.id, role: 'member', actorMembershipId: h.f.owner.membership.id,
    correlationId: 'member-demotion', authenticationSurface: 'better_auth', reasonCode: 'many_tools_test',
  });
  const before = await h.stored();
  const { outcome } = await slackChoice(h, [manyToolName(3), TOOL_80], h.f.admin);
  assert.equal(outcome.disposition, 'failed', JSON.stringify(outcome));
  assert.equal(outcome.code, 'forbidden');
  assert.equal(outcome.proposalId, undefined, 'no approval is asked for');
  assert.deepEqual(h.server.pages, [], 'nothing was asked of the server');
  assert.equal((await h.stored()).revision, before.revision);
});

// Defect caught (X8 review): only the first server was listed, so the second's tool 80 was proposed, approved, then refused.
test('a Slack choice of tool 80 on two servers lists both before it proposes, and the approved change saves both', async (t) => {
  const h = await surfaceHarness(t, 'slack-two');
  const second = await h.f.config.putConnectionAccount({
    ...await h.stored(), id: `connection_${'n'.repeat(32)}`, providerId: 'many_two', label: 'Many Two', secretRefId: 'secret_many_two',
  } as Omit<ConnectionAccount, 'revision' | 'createdAt' | 'updatedAt'>);
  await h.f.config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: second.id, providerId: 'many_two', allowedCapabilities: [], enabled: true,
  });
  const both = [undefined, '25', '50', '75', undefined, '25', '50', '75'];
  const { outcome, approve } = await slackChoice(h, [manyToolName(3), TOOL_80], h.f.owner, [second]);
  assert.equal(outcome.disposition, 'confirmation_required', JSON.stringify(outcome));
  assert.deepEqual(h.server.pages, both, 'each server is listed on before the proposal');

  h.server.pages.length = 0;
  await approve();
  assert.deepEqual(h.server.pages, both, 'the approved change lists each again');
  for (const account of await h.f.config.listConnectionAccounts(h.workspaceId)) {
    assert.deepEqual(account.policy.kind === 'mcp' && account.policy.allowedTools, [manyToolName(3), TOOL_80], account.label);
    assert.equal(account.policy.kind === 'mcp' && account.policy.toolsListed?.total, 100, account.label);
  }
});

// Defect caught: a refusal that names 64 tools as all a server has, or says "does not offer" of a list read in part.
test('a grant naming a tool the server lacks is refused with nothing saved, and says how much of the list Chickpea read', async (t) => {
  const whole = await surfaceHarness(t, 'refused');
  const before = await whole.stored();
  const refused = await whole.update({ addTools: ['many_999'] });
  assert.equal(refused.isError, true, JSON.stringify(refused));
  assert.deepEqual(whole.server.pages, [undefined, '25', '50', '75'], 'it read the whole server');
  assert.match(refused.structuredContent?.error?.message, /Many does not offer many_999: Chickpea read all 100 of its tools\. Check the name against Many's docs\./);
  assert.equal((await whole.stored()).revision, before.revision);

  const part = await surfaceHarness(t, 'refused-bound', {}, { count: 250, pageSize: 10 });
  const stopped = await part.update({ addTools: ['many_999'] });
  assert.equal(stopped.isError, true, JSON.stringify(stopped));
  assert.equal(part.server.pages.length, 20, 'it stopped at the page bound');
  assert.match(stopped.structuredContent?.error?.message, /Many lists more tools than Chickpea reads at once, and many_999 isn't among the 200 it read\. Check the name against Many's docs\./);
  assert.doesNotMatch(stopped.structuredContent?.error?.message, /does not offer/);
  assert.equal((await part.stored()).revision, before.revision);
});

test('test_connection with toolSearch matches in Chickpea, sends the server none of its words, and writes nothing', async (t) => {
  const { call, server, stored } = await surfaceHarness(t, 'search');
  const before = await stored();
  const result = structured(await call('test_connection', { agentId: AGENT, connectionId: 'many', toolSearch: 'invoice' }));
  assert.equal(result.works, true);
  assert.deepEqual(result.matches.map(({ name }: { name: string }) => name), [20, 40, 60, 80, 100].map(manyToolName));
  assert.deepEqual(result.toolsOnServer, { total: 100 });
  assert.match(result.summary, /5 tools match the search\.$/);
  assert.ok(server.bodies.every((body) => !/invoice/i.test(body)), 'no request carried the search');
  assert.equal((await stored()).revision, before.revision);

  server.pages.length = 0;
  const plain = structured(await call('test_connection', { agentId: AGENT, connectionId: 'many' }));
  assert.equal(plain.matches, undefined);
  assert.deepEqual(plain.toolsOnServer, { total: 75, more: true });
  assert.deepEqual(server.pages, [undefined, '25', '50'], 'a test without a search reads no extra page');
});

// Defect caught: explain_agent called a granted tool past an incomplete listing missing, though it loads.
test('explain_agent counts the tools on next; the frozen surface serves its frozen result, and a left-out connection\'s tools are missing', async (t) => {
  const { call, f, frozen, workspaceId } = await surfaceHarness(t, 'explain', { allowedTools: [manyToolName(3), TOOL_80] });
  const off = await f.config.putConnectionAccount({
    id: `connection_${'o'.repeat(32)}`, workspaceId, ownerKind: 'team', providerId: 'off', label: 'Off', lifecycle: 'ready',
    createdByMembershipId: f.owner.membership.id, secretRefId: 'secret_off',
    policy: {
      kind: 'mcp', url: 'https://mcp.off.example/mcp', transport: 'streamable-http', authMode: 'none', headerNames: [],
      discoveredTools: [{ name: 'off_read' }], allowedTools: ['off_read'], toolsListed: { at: 1, total: 1 },
    },
  } as Omit<ConnectionAccount, 'revision' | 'createdAt' | 'updatedAt'>);
  await f.config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: off.id, providerId: 'off', allowedCapabilities: [], enabled: false,
  });

  const next = structured(await call('explain_agent', { agentId: AGENT }));
  const many = next.tools.find(({ group }: { group: string }) => group === 'Many');
  assert.deepEqual(many.tools, [manyToolName(3), TOOL_80], 'a granted tool past an incomplete listing loads');
  assert.ok(!many.missing.some(({ why }: { why: string }) => why === 'not_discovered'));
  assert.deepEqual(many.toolsOnServer, { total: 75, more: true });
  const named = next.tools.reduce((sum: number, group: { tools: string[] }) => sum + group.tools.length, 0);
  assert.equal(next.functionCount, named, 'with no API or unnamed group, every named tool once');
  const leftOut = next.tools.find(({ group }: { group: string }) => group === 'Off');
  assert.deepEqual(leftOut, {
    group: 'Off', connectionId: off.id, tools: [], tokens: 0,
    missing: [{ tool: 'off_read', why: 'not_chosen', detail: 'This connection is turned off for this Agent.' }],
  });

  const old = structured(await frozen('explain_agent', { agentId: AGENT }));
  assert.equal(old.functionCount, undefined);
  assert.ok(old.tools.every((group: Record<string, unknown>) => !('toolsOnServer' in group)));
  assert.equal(explainAgentOutputFrozen.safeParse(old).success, true, 'the frozen result fits the frozen schema');
  assert.deepEqual(old.tools.find(({ group }: { group: string }) => group === 'Off'), leftOut, 'listed as missing on the frozen surface too');
  assert.deepEqual(old.tools.find(({ group }: { group: string }) => group === 'Many').tools, [manyToolName(3), TOOL_80]);
  assert.equal(nextOnlyNameIn(JSON.stringify(old), ['functionCount', 'toolsOnServer']), undefined, 'nor what next adds');
});

test('the frozen explain_agent output schema is the F0 fixture\'s, byte for byte', async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/mcp-v5/directory-1.0.json', import.meta.url), 'utf8')) as SurfaceFixture;
  const name = 'Codex, 2025-11-25';
  const stored = resolvedForm(fixture.clients[name]!.surface, fixture.shared) as { tools: Array<{ name: string; outputSchema?: unknown }> };
  const served = await captureSurface(SURFACE_CLIENTS[name]!, { surface: FROZEN_MCP_SURFACE });
  const schemaOf = (tools: ReadonlyArray<unknown>) => (tools as Array<{ name: string; outputSchema?: unknown }>)
    .find((tool) => tool.name === 'explain_agent')?.outputSchema;
  assert.ok(schemaOf(stored.tools));
  assert.equal(canonicalJson(schemaOf(served.tools as unknown[])), canonicalJson(schemaOf(stored.tools)));
});
