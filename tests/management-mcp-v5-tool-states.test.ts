import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { MAX_MCP_TOOLS } from '../src/config/mcp-limits.ts';
import type { ConnectionAccount, ConnectionAccountMcpPolicy } from '../src/config/types.ts';
import type { ManagedMcpListing } from '../src/management/discovery.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { FROZEN_MCP_SURFACE, nextOnlyNameIn, type McpSurface } from '../src/management/mcp-v5/surface.ts';
import type { ManagementSetupPublicStatus } from '../src/management/types.ts';
import { createFixtureAgent, createManagementAdapterFixture, ownerMcpContext } from './helpers/management-adapter-fixture.ts';

/**
 * U7b-3: each tool's state on next's get_agent, update_connection's addTools
 * and refreshTools for a custom MCP server, check_agent's sentence for a
 * granted tool its server stopped listing, and get_setup_status's step for a
 * catalog link that failed beside a connection that works.
 */

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, any> };
  isError?: boolean;
};
type Call = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;

const AGENT = 'agent_drift';
const V1 = ['drift_alpha', 'drift_beta', 'drift_gamma'];
const V2 = ['drift_alpha', 'drift_gamma', 'drift_delta'];
const listedAt = Date.now() - 60 * 60_000;

/** A drift server whose tool list a test moves, and every listing Chickpea asked of it. */
function driftServer() {
  const server = {
    tools: V2, fails: undefined as string | undefined, listings: [] as Array<readonly string[]>,
    /** The grant each open-server listing before an edit saves was asked to keep. */
    openListings: [] as Array<readonly string[] | undefined>,
    /** The tools each open-server listing was asked to read on for. */
    openFinds: [] as Array<readonly string[] | undefined>,
    /** Runs while Chickpea lists the server, before the listing answers. */
    whileListing: undefined as (() => Promise<void>) | undefined,
  };
  const listing = (grantedTools: readonly string[]): ManagedMcpListing => {
    server.listings.push(grantedTools);
    if (server.fails) return { ok: false, message: server.fails };
    return { ok: true, listing: { tools: server.tools.map((name) => ({ name })), total: server.tools.length } };
  };
  return { server, listing };
}

async function harness(t: TestContext, suffix: string, policy: Partial<ConnectionAccountMcpPolicy> = {}, memberCreatedAgent = false) {
  const drift = driftServer();
  const f = await createManagementAdapterFixture(`tool-states-${suffix}`, {
    listConnectionTools: async ({ grantedTools }) => {
      await drift.server.whileListing?.();
      return drift.listing(grantedTools);
    },
    testConnection: async () => ({ kind: 'ok', tools: drift.server.tools.map((name) => ({ name })) }),
    discoverMcpServer: async (server) => {
      drift.server.openListings.push(server.grantedTools);
      drift.server.openFinds.push(server.findTools);
      return { ok: true, tools: drift.server.tools.map((name) => ({ name })), total: drift.server.tools.length };
    },
  });
  t.after(() => f.close());
  await createFixtureAgent(f, AGENT, memberCreatedAgent ? { creatorMembershipId: f.admin.membership.id } : {});
  const workspaceId = f.owner.binding.slackTeamId!;
  await f.config.ensureWorkspaceInstallation({ workspaceId, transportMode: 'direct', defaultAgentId: AGENT });
  const account = await f.config.putConnectionAccount({
    id: `connection_${'d'.repeat(32)}`, workspaceId, ownerKind: 'team', providerId: 'drift', label: 'Drift', lifecycle: 'ready',
    createdByMembershipId: f.owner.membership.id, secretRefId: 'secret_drift',
    policy: {
      kind: 'mcp', url: 'https://mcp.drift.example/mcp', transport: 'streamable-http', authMode: 'none', headerNames: [],
      // The conversation's record left v2 stored, with drift_beta still granted.
      discoveredTools: V2.map((name) => ({ name })), allowedTools: V1, toolsListed: { at: listedAt, total: V2.length },
      ...policy,
    },
  } as Omit<ConnectionAccount, 'revision' | 'createdAt' | 'updatedAt'>);
  await f.config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: account.id, providerId: 'drift', allowedCapabilities: [], enabled: true,
  });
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
  const version = async (caller: Call = call) => structured(await caller('get_agent', { agentId: AGENT })).version as string;
  const update = async (changes: Record<string, unknown>, caller: Call = call) => caller('update_connection', {
    agentId: AGENT, connectionId: 'drift', version: await version(caller), changes, idempotencyKey: `key-${Math.random()}`,
  });
  return { f, drift: drift.server, call, frozen: as(FROZEN_MCP_SURFACE), member: as('next', true), stored, update, version, workspaceId };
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

async function customRow(call: Call): Promise<Record<string, any>> {
  return (structured(await call('get_agent', { agentId: AGENT })).connections as Array<Record<string, any>>)
    .find(({ connectionId }) => connectionId === 'drift')!.custom;
}

// Defect caught: after v2, get_agent showed the dropped tool as plainly allowed and the new one nowhere a person could pick it.
test('next get_agent shows the added tool as offered and the dropped granted one as not listed; the frozen surface shows neither', async (t) => {
  const { call, frozen } = await harness(t, 'view');
  const custom = await customRow(call);
  assert.deepEqual(custom.allowedTools, V1, 'the grant is kept as it was');
  assert.deepEqual(custom.availableTools, [{ name: 'drift_delta' }]);
  assert.deepEqual(custom.blockedTools, [{ name: 'drift_beta', reason: 'not_listed' }]);
  assert.equal(custom.unavailableTools, undefined, 'a custom server has no tool only another place adds');
  const old = await customRow(frozen);
  assert.deepEqual(Object.keys(old).sort(), ['allowedTools', 'url'], 'the frozen row is what 1.0.0 lists');
});

// Defect caught: Slack's view listed v2's tools with nothing saying the granted drift_beta can't be called now.
test('Slack\'s view of the Agent says which granted tool its server doesn\'t list now, and which tools it can\'t add', async (t) => {
  const { f } = await harness(t, 'slack');
  const agent = (await f.service.inspectWorkspace(ownerMcpContext(f))).agents.find(({ id }) => id === AGENT)!;
  const status = agent.connectionStatus.find(({ kind, id }) => kind === 'mcp' && id === 'drift')!;
  assert.deepEqual(status.blockedTools, [{ name: 'drift_beta', reason: 'not_listed' }]);
  assert.equal(status.unavailableTools, undefined);
  assert.deepEqual(status.discoveredTools?.map(({ name }) => name), V2);
  const catalog = await harness(t, 'slack-catalog', { presetId: 'linear' });
  const listed = (await catalog.f.service.inspectWorkspace(ownerMcpContext(catalog.f))).agents.find(({ id }) => id === AGENT)!
    .connectionStatus.find(({ kind }) => kind === 'mcp')!;
  assert.deepEqual(listed.unavailableTools, [{ name: 'drift_delta', reason: 'outside_ceiling' }]);
});

// Defect caught: adding a tool replaced the grant, dropping the granted tool the server doesn't list now.
test('addTools grants drift_delta after v2, keeps every granted tool, and lists nothing when the stored listing has it', async (t) => {
  const { call, drift, stored, update } = await harness(t, 'add');
  const before = await stored();
  const result = structured(await update({ addTools: ['drift_delta'] }));
  assert.equal(result.summary, 'Added drift_delta to the tools the Agent may use.');
  const after = await stored();
  assert.deepEqual(after.policy.kind === 'mcp' && after.policy.allowedTools, [...V1, 'drift_delta']);
  assert.deepEqual(drift.listings, [], 'the stored listing already has it, so nothing was asked of the server');
  assert.deepEqual(after.policy.kind === 'mcp' && after.policy.toolsListed, before.policy.kind === 'mcp' && before.policy.toolsListed);
  assert.deepEqual((await customRow(call)).availableTools, [], 'nothing left to offer');
});

// Defect caught: a tool the server added after the last listing was refused as "does not offer" until someone re-keyed.
test('a tool the stored listing lacks is listed first: a listed one is added, an unlisted one refused with what it lists, nothing written', async (t) => {
  const { drift, stored, update } = await harness(t, 'list-first');
  drift.tools = [...V2, 'drift_epsilon'];
  const before = await stored();
  const refused = errorOf(await update({ addTools: ['drift_zeta'] }), 'invalid_input');
  assert.match(refused.message, /Drift does not offer drift_zeta\. Its tools are: drift_alpha, drift_gamma, drift_delta, drift_epsilon\./);
  assert.equal((await stored()).revision, before.revision, 'nothing was written');
  assert.deepEqual(drift.listings, [[...V1, 'drift_zeta']], 'the listing kept the chosen tools wherever the server lists them');

  structured(await update({ addTools: ['drift_epsilon'] }));
  const after = await stored();
  assert.equal(after.policy.kind, 'mcp');
  if (after.policy.kind !== 'mcp') return;
  assert.deepEqual(after.policy.allowedTools, [...V1, 'drift_epsilon'], 'drift_beta stays granted');
  assert.deepEqual(after.policy.discoveredTools.map(({ name }) => name), [...V2, 'drift_epsilon'], 'the listing is stored');
  assert.ok(after.policy.toolsListed!.at > listedAt);
  assert.equal(after.lifecycle, 'ready');
});

// Defect caught (D2 B2): a person's re-list narrowed the grant to what the server listed that minute.
test('refreshTools stores a fresh listing and keeps the grant byte for byte; a listing that fails changes nothing', async (t) => {
  const { call, drift, stored, update } = await harness(t, 'refresh');
  drift.tools = ['drift_alpha', 'drift_delta'];
  const result = structured(await update({ refreshTools: true }));
  assert.equal(result.summary, 'Listed the server\'s tools again; the tools the Agent may use are unchanged.');
  const after = await stored();
  assert.deepEqual(after.policy.kind === 'mcp' && after.policy.allowedTools, V1);
  assert.deepEqual((await customRow(call)).blockedTools, [
    { name: 'drift_beta', reason: 'not_listed' }, { name: 'drift_gamma', reason: 'not_listed' },
  ]);

  drift.fails = 'Chickpea couldn\'t reach mcp.drift.example.';
  const refused = errorOf(await update({ refreshTools: true }), 'invalid_input');
  assert.match(refused.message, /^Nothing changed: Chickpea couldn't list Drift's tools\. Chickpea couldn't reach mcp\.drift\.example\./);
  const unchanged = await stored();
  assert.equal(unchanged.revision, after.revision);
  assert.equal(unchanged.lifecycle, 'ready', 'a refresh never demotes');
});

test('addTools and refreshTools go alone: not beside allowedTools or a change to where or how the server signs in', async (t) => {
  const { stored, update } = await harness(t, 'alone');
  const before = await stored();
  assert.equal(errorOf(await update({ addTools: ['drift_delta'], allowedTools: V1 }), 'invalid_input').message,
    'Send addTools or allowedTools, not both.');
  assert.match(errorOf(await update({ refreshTools: true, url: 'https://mcp.drift.example/v2' }), 'invalid_input').message,
    /go without url\.$/);
  assert.equal((await stored()).revision, before.revision);
});

test('a not-ready connection is not listed: refreshTools says why and writes nothing', async (t) => {
  const { drift, stored, update, f, workspaceId } = await harness(t, 'not-ready');
  const account = await stored();
  await f.config.putConnectionAccount({ ...account, lifecycle: 'needs_attention' }, account.revision);
  const refused = errorOf(await update({ refreshTools: true }), 'invalid_input');
  assert.equal(refused.message, 'Drift isn\'t ready, so Chickpea can\'t list its tools. Finish its setup, then try again.');
  assert.deepEqual(drift.listings, []);
  assert.equal((await f.config.listConnectionAccounts(workspaceId)).find(({ id }) => id === account.id)!.lifecycle, 'needs_attention');
});

// Defect caught (D2 N4): the frozen update_connection reached the server, or took a field 1.0.0 doesn't list.
test('the frozen surface never lists: addTools is refused by its schema, an unknown tool is refused from storage, a kept one saves', async (t) => {
  const { drift, frozen, stored, update } = await harness(t, 'frozen');
  errorOf(await update({ addTools: ['drift_delta'] }, frozen), 'invalid_input');
  errorOf(await update({ refreshTools: true }, frozen), 'invalid_input');
  const unknown = errorOf(await update({ allowedTools: [...V1, 'drift_epsilon'] }, frozen), 'invalid_input');
  assert.match(unknown.message, /does not offer drift_epsilon/);
  assert.equal(nextOnlyNameIn(unknown.message + (unknown.nextStep ?? '')), undefined, 'the refusal names nothing 1.0.0 lacks');
  structured(await update({ allowedTools: [...V1, 'drift_delta'] }, frozen));
  assert.deepEqual(drift.listings, [], 'the frozen surface asked nothing of the server');
  const after = await stored();
  assert.deepEqual(after.policy.kind === 'mcp' && after.policy.allowedTools, [...V1, 'drift_delta'], 'drift_beta, granted and not listed, is kept');
});

// Defect caught (D2 R2): a catalog service took a tool its binding's ceiling would drop, reading as callable.
test('a catalog service and a reviewed server take no addTools or refreshTools, and say what does', async (t) => {
  const catalog = await harness(t, 'catalog', { presetId: 'linear' });
  const refused = errorOf(await catalog.update({ addTools: ['drift_delta'] }), 'invalid_input');
  assert.equal(refused.message, 'Drift is a catalog service, so update_connection doesn\'t add or list its tools.');
  assert.match(refused.nextStep, /reconnect_service signs it in again and adds what it lists then\.$/);
  const row = (structured(await catalog.call('get_agent', { agentId: AGENT })).connections as Array<Record<string, any>>)
    .find(({ connectionId }) => connectionId === 'drift')!;
  assert.deepEqual(row.tools.unavailableTools, [{ name: 'drift_delta', reason: 'outside_ceiling' }]);

  // U7b-4 adds Meta Ads read tools through the plugin (management-mcp-v5-reviewed-tools.test.ts); BugSnag's stay in Admin.
  const reviewed = await harness(t, 'reviewed', { presetId: 'bugsnag' });
  for (const changes of [{ refreshTools: true }, { addTools: ['drift_delta'] }]) {
    assert.match(errorOf(await reviewed.update(changes), 'invalid_input').message, /^Chickpea's review chooses Drift's tools on the Agent's page in Admin/);
  }
  assert.deepEqual(reviewed.drift.listings, []);
  const service = (structured(await reviewed.call('get_agent', { agentId: AGENT })).connections as Array<Record<string, any>>)
    .find(({ connectionId }) => connectionId === 'drift')!;
  assert.equal(service.tools, undefined, 'a reviewed service has no catalog tools block');
  assert.deepEqual(service.reviewedTools.unavailableTools, [{ name: 'drift_delta', reason: 'admin_only' }]);
  assert.equal(service.reviewedTools.availableTools, undefined);
});

// Defect caught: check_agent called a tool the server dropped working, or wrote the listing it made.
test('check_agent names a granted tool its server doesn\'t list now, changes nothing, and fails only when it lists none of them', async (t) => {
  const { call, drift, frozen, stored } = await harness(t, 'check');
  const before = await stored();
  for (const caller of [call, frozen]) {
    const row = (structured(await caller('check_agent', { agentId: AGENT })).checks as Array<Record<string, any>>)
      .find(({ connectionId }) => connectionId === 'drift')!;
    assert.deepEqual([row.status, row.detail], ['ok', 'Lists 3 tools; drift_beta, which this Agent may use, isn\'t among them now.']);
    assert.equal(nextOnlyNameIn(JSON.stringify(row)), undefined);
  }
  assert.equal((await stored()).revision, before.revision, 'check_agent records nothing');

  drift.tools = Array.from({ length: MAX_MCP_TOOLS }, (_, index) => `tool_${index}`);
  const long = (structured(await call('check_agent', { agentId: AGENT })).checks as Array<Record<string, any>>)
    .find(({ connectionId }) => connectionId === 'drift')!;
  assert.deepEqual([long.status, long.detail], ['ok', `Answered and listed ${MAX_MCP_TOOLS} tools.`],
    'a listing that may have stopped before a granted tool says nothing of it');

  drift.tools = ['drift_delta'];
  const none = (structured(await call('check_agent', { agentId: AGENT })).checks as Array<Record<string, any>>)
    .find(({ connectionId }) => connectionId === 'drift')!;
  assert.equal(none.status, 'failing');
  assert.equal(none.detail, 'Lists 1 tool; none of them is one this Agent may use (drift_alpha, drift_beta, drift_gamma), so it can\'t use Drift now.');
  assert.equal(none.fix?.label, 'Choose its tools in Admin');
});

// Defect caught: a failed reconnect link read as the service being broken, so the agent asked for link after link.
test('get_setup_status tells a catalog link that failed apart from the service, which is connected', async (t) => {
  const { call, f, stored } = await harness(t, 'link', { presetId: 'linear' });
  const account = await stored();
  const original = f.service.getOperation.bind(f.service);
  f.service.getOperation = async (context, token) => token !== 'setup_failed_link' ? original(context, token) : {
    setupOperationId: 'setup_failed_link', action: 'connector_oauth', scopes: [], status: 'failed', failureCode: 'authorization_expired',
    expiresAt: Date.now() + 60_000,
    target: { kind: 'catalog_connection', targetLabel: 'Linear', agentId: AGENT, connectionId: account.id, presetId: 'linear', ownerKind: 'team', replacement: true },
  } as unknown as ManagementSetupPublicStatus;
  const status = structured(await call('get_setup_status', { setupToken: 'setup_failed_link' }));
  assert.equal(status.status, 'failed', 'the link keeps its own outcome');
  assert.equal(status.connection.status, 'ready');
  assert.equal(status.reason.summary, 'The sign-in to Linear took too long and expired.');
  assert.equal(status.reason.nextStep, 'This link didn\'t finish, but Drift is connected now. Check its tools in get_agent before asking for another link.');

  // A service that isn't connected keeps the failure's own next step.
  const ready = await stored();
  await f.config.putConnectionAccount({ ...ready, lifecycle: 'needs_attention' }, ready.revision);
  const broken = structured(await call('get_setup_status', { setupToken: 'setup_failed_link' }));
  assert.doesNotMatch(broken.reason.nextStep, /is connected now/);

  // A sign-in that stopped for a tool review in Admin keeps its own next step: that review is what is left.
  const fixed = await stored();
  await f.config.putConnectionAccount({ ...fixed, lifecycle: 'ready' }, fixed.revision);
  const scripted = f.service.getOperation;
  f.service.getOperation = async (context, token) => {
    const result = await scripted(context, token);
    return token === 'setup_failed_link' ? { ...result, failureCode: 'tool_access_review_required' } as ManagementSetupPublicStatus : result;
  };
  const review = structured(await call('get_setup_status', { setupToken: 'setup_failed_link' }));
  assert.equal(review.connection.status, 'ready');
  assert.doesNotMatch(review.reason.nextStep, /is connected now/);
});

// Defect caught: a choice naming a tool the stored listing lacks listed a connection that isn't ready, with its key.
test('a tool choice on a connection that isn\'t ready is checked from storage, with no listing', async (t) => {
  const { drift, f, stored, update } = await harness(t, 'not-ready-choice');
  const account = await stored();
  await f.config.putConnectionAccount({ ...account, lifecycle: 'needs_attention' }, account.revision);
  const refused = errorOf(await update({ allowedTools: [...V1, 'drift_epsilon'] }), 'invalid_input');
  assert.match(refused.message, /does not offer drift_epsilon/);
  assert.deepEqual(drift.listings, [], 'nothing was asked of the server');
});

// Defect caught: an open server's listing on a new URL stored its first 64 tools, dropping a granted tool past them.
test('an open server listed for an edit to its URL is asked to keep the tools the edit grants', async (t) => {
  const { drift, stored, update } = await harness(t, 'open-relist');
  drift.tools = V1;
  structured(await update({ url: 'https://mcp.drift.example/v2' }));
  assert.deepEqual(drift.openListings, [V1]);
  assert.deepEqual(drift.openFinds, [V1], 'and to read on until it finds them (U11-2)');
  assert.deepEqual(drift.listings, [], 'a destination change lists through the open-server check, not the saved-key listing');
  const after = await stored();
  assert.deepEqual(after.policy.kind === 'mcp' && after.policy.allowedTools, V1);
});

// Defect caught: a member listed a team connection's server with its saved key before being refused the change.
test('a member who can edit the Agent but not its team connection is refused before the server is listed', async (t) => {
  const { f, drift, member, stored, update } = await harness(t, 'member', {}, true);
  await f.identity.updateMembershipAuthority({
    membershipId: f.admin.membership.id, role: 'member', actorMembershipId: f.owner.membership.id,
    correlationId: 'member-demotion', authenticationSurface: 'better_auth', reasonCode: 'mcp_v5_test',
  });
  const before = await stored();
  for (const changes of [{ refreshTools: true }, { addTools: ['drift_epsilon'] }]) {
    assert.equal(errorOf(await update(changes, member), 'not_allowed').message, 'Only a Chickpea Admin can change or remove a team connection.');
  }
  assert.deepEqual(drift.listings, [], 'nothing was asked of the server');
  assert.equal((await stored()).revision, before.revision);
});

// Defect caught: a listing stored over a connection that changed while its server was being listed.
test('a connection that changes while its server is listed keeps what it has: the listing and the grant are not written', async (t) => {
  const { f, drift, stored, update } = await harness(t, 'fence');
  drift.tools = [...V2, 'drift_epsilon'];
  drift.whileListing = async () => {
    const account = await stored();
    await f.config.putConnectionAccount({ ...account, label: 'Drift, renamed' }, account.revision);
  };
  errorOf(await update({ addTools: ['drift_epsilon'] }), 'changed_since_read');
  const after = await stored();
  assert.equal(after.label, 'Drift, renamed');
  assert.ok(after.policy.kind === 'mcp');
  if (after.policy.kind !== 'mcp') return;
  assert.deepEqual(after.policy.allowedTools, V1);
  assert.deepEqual(after.policy.discoveredTools.map(({ name }) => name), V2);
});

// Defect caught: on a connection no listing recorded, a refresh dropped the granted tool its server doesn't list and
// said the tools the Agent may use were unchanged.
test('a listing that removes a tool says so: a connection no listing recorded keeps only the tools its server lists', async (t) => {
  const { f, stored, update } = await harness(t, 'unrecorded');
  const account = await stored();
  assert.ok(account.policy.kind === 'mcp');
  if (account.policy.kind !== 'mcp') return;
  const { toolsListed: _recorded, ...policy } = account.policy;
  await f.config.putConnectionAccount({ ...account, policy }, account.revision);
  const result = structured(await update({ refreshTools: true }));
  const after = await stored();
  assert.deepEqual(after.policy.kind === 'mcp' && after.policy.allowedTools, ['drift_alpha', 'drift_gamma'], 'the one grant rule, as any listing writer');
  assert.equal(result.summary, 'Listed the server\'s tools again.');
  assert.deepEqual(result.warnings, [
    'Drift doesn\'t list drift_beta now, and Chickpea had no earlier listing of its tools to keep it by, so the Agent may no longer use it.',
  ]);
});

// Defect caught: a refresh of a connection with no tools listed or chosen granted every tool and called the grant unchanged.
test('a listing that gives a connection its first tools names them', async (t) => {
  const { stored, update } = await harness(t, 'first', { discoveredTools: [], allowedTools: [] });
  const result = structured(await update({ refreshTools: true }));
  const after = await stored();
  assert.deepEqual(after.policy.kind === 'mcp' && after.policy.allowedTools, V2);
  assert.equal(result.summary, 'Listed the server\'s tools again.');
  assert.deepEqual(result.warnings, ['Drift had no tools listed or chosen, so the Agent may now use every tool it lists: drift_alpha, drift_gamma, drift_delta.']);
});
