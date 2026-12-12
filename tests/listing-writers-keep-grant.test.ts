import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { MAX_MCP_TOOLS } from '../src/config/mcp-limits.ts';
import { discoverMcpTools, type McpConnectInput } from '../src/config/mcp-test.ts';
import type { ConnectionAccountMcpPolicy } from '../src/config/types.ts';
import { ConnectionAccountService } from '../src/connections/store.ts';
import { discoverOpenMcpServer, listManagedMcpTools, saveManagedConnectionKey } from '../src/management/discovery.ts';
import { recordMcpListing } from '../src/management/mcp-listing-record.ts';
import { checkKey } from '../src/management/saved-key-check.ts';
import { createFixtureAgent, createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

/**
 * Every listing writer passes the connection's grant to discovery, which
 * then keeps a granted tool wherever the server lists it (mcp-test.ts
 * mapMcpListing). On a server with more than MAX_MCP_TOOLS tools a writer
 * that forgot the grant stores the first 64: a granted tool past them reads
 * as not listed, and a writer on a row no listing recorded narrows the grant
 * to the 64. The setup page's key save and sign-in check what they pass in
 * management-setup.test.ts; Admin's in agent-admin-routes.test.ts.
 */

const AGENT = 'agent_large_server';
const NAMES = Array.from({ length: 70 }, (_, index) => `tool_${String(index).padStart(2, '0')}`);
const GRANT = ['tool_03', 'tool_68'];
const URL_ = 'https://mcp.large.example/mcp';
const KEY = ['sk', 'large', '0123456789abcdef'].join('-');

/** A Streamable HTTP server listing 70 tools on one page, whatever key it is sent. */
const largeServer: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const rpc = await request.json() as { id?: number; method: string };
  if (rpc.id === undefined) return new Response(null, { status: 202 });
  if (rpc.method === 'initialize') {
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'large', version: '1' } } });
  }
  return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { tools: NAMES.map((name) => ({ name, inputSchema: { type: 'object' } })) } });
};
const discover = (input: McpConnectInput) => discoverMcpTools(input, undefined, () => largeServer);

function assertKept(tools: ReadonlyArray<{ name: string }>, writer: string): void {
  assert.equal(tools.length, MAX_MCP_TOOLS, writer);
  assert.ok(tools.some(({ name }) => name === 'tool_68'), `${writer} stored the granted tool past the 64th`);
}

async function fixture(t: TestContext, suffix: string, policy: Partial<ConnectionAccountMcpPolicy>, lifecycle: 'ready' | 'pending' = 'ready') {
  const f = await createManagementAdapterFixture(`listing-writers-${suffix}`);
  t.after(() => f.close());
  await createFixtureAgent(f, AGENT);
  const workspaceId = f.owner.binding.slackTeamId!;
  const { account } = await new ConnectionAccountService({ config: f.config, settings: f.settings }).createForAgent({
    principal: { userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId, role: 'owner' } as never,
    agentId: AGENT, workspaceId, ownerKind: 'team', providerId: 'large', label: 'Large',
    policy: {
      kind: 'mcp', url: URL_, transport: 'streamable-http', authMode: 'none', headerNames: [], discoveredTools: [], allowedTools: GRANT, ...policy,
    } as ConnectionAccountMcpPolicy,
    ...(lifecycle === 'pending' ? { pendingSetup: true } : {}),
    allowedCapabilities: [],
  });
  const actor = { workspaceId, actorMembershipId: f.owner.membership.id };
  const stored = async () => (await f.config.listConnectionAccounts(workspaceId)).find(({ id }) => id === account.id)!;
  return { f, account, actor, stored };
}

// Defect caught (U7b-1 follow-up): the management door's saved-key check stored the first 64 of a large server.
test('a saved key checked under new settings keeps a granted tool past the 64th', async (t) => {
  const { f, account } = await fixture(t, 'saved-key', { authMode: 'bearer' });
  const [binding] = await f.config.listAgentConnectionBindings(AGENT);
  const result = await checkKey({
    account, binding: binding!, policy: account.policy as ConnectionAccountMcpPolicy, replacement: false, credential: KEY,
    unchanged: async () => true,
  }, { discoverMcp: discover });
  assert.equal(result.kind, 'works', JSON.stringify(result));
  if (result.kind !== 'works' || result.policy.kind !== 'mcp') return;
  assertKept(result.policy.discoveredTools, 'saved-key-check.ts');
  assert.deepEqual(result.policy.allowedTools, GRANT);
});

// Defect caught: a first key pasted in Slack narrowed a large server's grant to its first 64 tools.
test('a key saved from Slack chat keeps a granted tool past the 64th, in the listing and the grant', async (t) => {
  const { f, account, actor, stored } = await fixture(t, 'chat-key', { authMode: 'bearer' }, 'pending');
  await saveManagedConnectionKey({
    agentId: AGENT, connectionId: account.id, actor, key: KEY, expectedRevision: account.revision, surface: 'mcp',
    config: f.config, settings: f.settings, connectionCheck: { discoverMcp: discover },
  });
  const saved = await stored();
  assert.equal(saved.lifecycle, 'ready');
  assert.equal(saved.policy.kind, 'mcp');
  if (saved.policy.kind !== 'mcp') return;
  assertKept(saved.policy.discoveredTools, 'key-in-chat.ts');
  assert.deepEqual(saved.policy.allowedTools, GRANT, 'a row no listing recorded keeps the granted tools the server lists');
});

test('an open server\'s listing before an edit saves keeps a granted tool past the 64th', async () => {
  const result = await discoverOpenMcpServer({
    server: { id: 'large', url: URL_, transport: 'streamable-http', grantedTools: GRANT }, createGuardedFetch: () => largeServer,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (result.ok) assertKept(result.tools, 'discovery.ts discoverOpenMcpServer');
});

test('update_connection\'s listing (refreshTools, addTools) keeps a granted tool past the 64th', async (t) => {
  const { f, account, actor } = await fixture(t, 'refresh', { discoveredTools: [{ name: 'tool_03' }], toolsListed: { at: 1, total: 1 } });
  // The grant plus a tool addTools names, which the server lists past the 64th too.
  const result = await listManagedMcpTools({
    agentId: AGENT, connectionId: account.id, actor, grantedTools: ['tool_03', 'tool_68', 'tool_69'],
    config: f.config, identity: f.identity, settings: f.settings, createGuardedFetch: () => largeServer,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assertKept(result.listing.tools, 'discovery.ts listManagedMcpTools');
  assert.ok(result.listing.tools.some(({ name }) => name === 'tool_69'), 'the tool addTools names is kept too');
});

test('a conversation\'s own listing keeps a granted tool past the 64th', async (t) => {
  const { f, account, stored } = await fixture(t, 'record', {});
  const record = await recordMcpListing({
    config: f.config, account, url: URL_, transport: 'streamable-http', authMode: 'none',
    tools: NAMES.map((name) => ({ name, inputSchema: { type: 'object' } })), sent: { headers: {} }, now: Date.now(),
  });
  assert.equal(record, 'recorded');
  const after = (await stored()).policy;
  assert.ok(after.kind === 'mcp');
  if (after.kind === 'mcp') assertKept(after.discoveredTools, 'mcp-listing-record.ts');
});
