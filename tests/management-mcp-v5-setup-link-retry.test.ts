import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { testManagedConnection } from '../src/management/discovery.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { FROZEN_MCP_SURFACE, type McpSurface } from '../src/management/mcp-v5/surface.ts';
import { createManagementSetupRoutes } from '../src/management/setup-routes.ts';
import { withConnectionNetwork } from './helpers/connection-network.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

/**
 * X4 (G1 findings 5 and 8): a connect_service call sent again keeps one live
 * setup link, and a link reads done once the connection it was made for is
 * ready, whichever link finished it. Both on next only. Each call goes
 * through createWorkspaceManagementMcpServer, and each key through the real
 * setup page.
 */

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, any> };
  isError?: boolean;
};
type Call = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;
type Link = { url: string; setupToken: string };

const AGENT = 'agent_reports';
const KEY = ['sk', 'reports', '0123456789abcdef'].join('-');

async function harness(t: TestContext, suffix: string) {
  const f = await createManagementAdapterFixture(suffix, ({ config, settings }) => ({
    settings,
    testConnection: (input) => testManagedConnection({ ...input, failedRenewal: 'report', config, identity: f.identity, settings, connectionCheck: { cloudflare: true } }),
  }));
  t.after(() => f.close());
  await f.config.createAgent({
    id: AGENT, name: 'Reports', instructions: 'Answer from the reports API.', enabled: true, lifecycle: 'active',
    creatorMembershipId: f.owner.membership.id, editPolicy: 'all_workspace_members', configurationGeneration: 1,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await f.config.ensureWorkspaceInstallation({
    workspaceId: f.owner.binding.slackTeamId, transportMode: 'direct', botUserId: 'UBOT', runtimeContract: 'chickpea-v1',
  });
  const principal: AuthPrincipal = {
    userId: f.owner.user.id, membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId,
    role: 'owner', authenticatorKind: 'session', credentialId: `session:${f.owner.membership.id}`, correlationId: suffix, machine: false,
  };
  const as = (surface: McpSurface): Call => {
    const mcpPrincipal: McpAuthenticatedPrincipal = {
      betterAuthUserId: f.owner.binding.betterAuthUserId ?? 'ba_owner', userId: f.owner.user.id,
      membershipId: f.owner.membership.id, organizationId: f.owner.membership.organizationId, role: 'owner', clientId: `client_${suffix}`,
    };
    const handler = createMcpHandler(
      () => createWorkspaceManagementMcpServer({ principal: mcpPrincipal, service: f.service, baseUrl: 'https://chickpea.example.test', surface }),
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
  const call = as('next');
  const version = async () => structured(await call('get_agent', { agentId: AGENT })).version as string;
  /** connect_service for the reports API, as `who` sends it each time: the same arguments and key. */
  const connect = async (version: string, who: Call = call): Promise<Record<string, any>> => structured(await who('connect_service', {
    agentId: AGENT,
    custom: { kind: 'api', name: 'Reports API', hosts: ['reports.example.com'], pathPrefixes: ['/v1'], methods: ['GET', 'HEAD'] },
    checkPath: '/v1/reports',
    version,
    idempotencyKey: 'reports',
  }));
  /** Opens a link as the person's browser does: its page to submit a key to, and its browser session. */
  const openSetup = async (link: Link) => {
    const issued = (await f.management.getSetup(link.setupToken))!;
    const app = createManagementSetupRoutes({
      management: f.management, config: f.config, settings: f.settings, identity: f.identity,
      now: () => issued.createdAt,
      authenticatePrincipal: async () => ({ ...principal, authenticatorKind: 'better_auth' }),
      deliverReceipt: async () => ({ deliveryRef: 'slack:receipt' }),
      connectionCheck: { cloudflare: true },
    });
    const claimed = await app.request(`http://localhost/setup/${link.setupToken}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: new URL(link.url).hash.slice('#setup='.length) }),
    });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const cookie = claimed.headers.get('set-cookie')!.split(';')[0]!;
    return {
      submit: (credential: string) => app.request(`http://localhost/setup/${link.setupToken}/complete`, {
        method: 'POST',
        headers: { origin: 'http://localhost', cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ credential }).toString(),
      }),
      session: createHash('sha256').update(cookie.slice(cookie.indexOf('=') + 1)).digest('base64url'),
      at: issued.createdAt,
    };
  };
  const status = async (link: Link, who: Call = call) => structured(await who('get_setup_status', { setupToken: link.setupToken })).status as string;
  return { f, call, as, version, connect, openSetup, status };
}

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.structuredContent, JSON.stringify(result));
  return result.structuredContent;
}

/** The reports API: its list endpoint answers only the right key. */
function reportsApi() {
  return (request: { url: string; headers: Headers }): Response => {
    if (new URL(request.url).pathname !== '/v1/reports') return Response.json({ message: 'No route' }, { status: 404 });
    return request.headers.get('authorization') === `Bearer ${KEY}`
      ? Response.json({ items: [] })
      : Response.json({ message: 'Invalid token' }, { status: 401 });
  };
}

// G1 finding 5: Codex sent connect_service twice with one key, got a second live link, and the unused one read waiting forever.
test('a call sent again cancels the link nobody opened and hands out one that works, so the call keeps one live link', async (t) => {
  const { f, version, connect, openSetup, status } = await harness(t, 'retry-unopened');
  const sent = await version();
  const first = await connect(sent);
  const again = await connect(sent);
  assert.equal(again.version, first.version, 'the add itself is replayed');
  assert.equal(again.undoToken, first.undoToken);
  assert.notEqual(again.setup.setupToken, first.setup.setupToken, 'a link\'s URL can\'t be shown twice, so the retry hands out a new one');
  assert.match(again.nextStep, /^Send the person this link in a message now: a link only in this result never reaches them\./);
  assert.match(again.summary, /This link replaces the one this call made before, which nobody opened and no longer works\.$/);
  assert.doesNotMatch(first.summary, /replaces/);
  assert.equal(await status(first.setup), 'cancelled', 'the first link no longer opens');
  assert.equal(await status(again.setup), 'waiting');

  const third = await connect(sent);
  assert.equal(await status(again.setup), 'cancelled', 'each retry finds the link the last one made');
  const live = await Promise.all([first, again, third].map(async ({ setup }) => (await f.management.getSetup(setup.setupToken))!.status));
  assert.deepEqual(live, ['revoked', 'revoked', 'pending'], 'one live link per call');

  const page = await openSetup(third.setup);
  await withConnectionNetwork(reportsApi(), async () => {
    assert.equal((await page.submit(KEY)).headers.get('location'), `/setup/${third.setup.setupToken}`);
  });
  for (const link of [first, again, third]) {
    assert.equal(await status(link.setup), 'done', 'a link the person never used reads the connection\'s real state');
  }
  assert.equal((await connect(sent)).setup, undefined, 'once the connection is ready, a retry makes no link at all');
});

// G1 finding 8: a wait answered "signing_in" once the connection was ready, a moment before the link was done.
test('a link the person opened stays theirs; whichever link finishes, every link for the new connection reads done', async (t) => {
  const { f, as, version, connect, openSetup, status } = await harness(t, 'retry-opened');
  const sent = await version();
  const first = await connect(sent);
  const page = await openSetup(first.setup);
  assert.equal(await status(first.setup), 'opened');
  const again = await connect(sent);
  assert.notEqual(again.setup.setupToken, first.setup.setupToken);
  assert.equal(await status(first.setup), 'opened', 'a retry never cancels a link the person has open');
  assert.doesNotMatch(again.summary, /replaces/, 'and says it replaced nothing');
  await f.management.authorizeSetup({ setupOperationId: first.setup.setupToken, browserSessionDigest: page.session, at: page.at });
  assert.equal(await status(first.setup), 'signing_in');

  const other = await openSetup(again.setup);
  await withConnectionNetwork(reportsApi(), async () => {
    assert.equal((await other.submit(KEY)).headers.get('location'), `/setup/${again.setup.setupToken}`);
  });
  assert.equal((await f.management.getSetup(first.setup.setupToken))!.status, 'authorizing', 'the first link itself never finished');
  assert.equal(await status(first.setup), 'done', 'it reads done: its connection is ready');
  assert.equal(await status(first.setup, as(FROZEN_MCP_SURFACE)), 'signing_in', 'the frozen surface reads the link as it stands');
});

// Review of X4: a link whose key was refused read failed after another link finished, so the agent "fixed" a working connection.
test('a link that failed reads done once a retry\'s link finishes the connection', async (t) => {
  const { version, connect, openSetup, status } = await harness(t, 'retry-failed');
  const sent = await version();
  const first = await connect(sent);
  const wrong = await openSetup(first.setup);
  await withConnectionNetwork(reportsApi(), async () => {
    assert.equal((await wrong.submit('sk-reports-wrong-0123456789')).status, 422);
  });
  assert.equal(await status(first.setup), 'failed');
  const again = await connect(sent);
  assert.doesNotMatch(again.summary, /replaces/, 'a failed link was opened, so it is not cancelled');
  const page = await openSetup(again.setup);
  await withConnectionNetwork(reportsApi(), async () => {
    assert.equal((await page.submit(KEY)).headers.get('location'), `/setup/${again.setup.setupToken}`);
  });
  assert.equal(await status(first.setup), 'done', 'its connection is ready, so a wait on it ends');
});

test('on the frozen surface a call sent again makes a second live link, as its description says', async (t) => {
  const { f, as, version, connect, openSetup, status } = await harness(t, 'retry-frozen');
  const frozen = as(FROZEN_MCP_SURFACE);
  const sent = await version();
  const first = await connect(sent, frozen);
  const again = await connect(sent, frozen);
  assert.notEqual(again.setup.setupToken, first.setup.setupToken);
  assert.equal(first.nextStep, 'Give the person the link; they finish there. Never ask for the key or password itself. get_setup_status with a setupToken says when it is done.');
  assert.deepEqual(await Promise.all([first, again].map(async ({ setup }) => (await f.management.getSetup(setup.setupToken))!.status)), ['pending', 'pending']);
  const page = await openSetup(again.setup);
  await withConnectionNetwork(reportsApi(), async () => {
    await page.submit(KEY);
  });
  assert.equal(await status(first.setup, frozen), 'waiting');
  assert.equal(await status(first.setup), 'done', 'next reads the same link by its connection');
});

test('a link that replaces a working connection\'s key waits for its own key, though the connection is ready', async (t) => {
  const { call, version, connect, openSetup, status } = await harness(t, 'replacement');
  const added = await connect(await version());
  const page = await openSetup(added.setup);
  await withConnectionNetwork(reportsApi(), async () => {
    await page.submit(KEY);
  });
  const agent = structured(await call('get_agent', { agentId: AGENT }));
  const reports = agent.connections.find(({ name }: { name: string }) => name === 'Reports API');
  assert.equal(reports.status, 'ready');
  const replace = structured(await call('reconnect_service', { agentId: AGENT, connectionId: reports.connectionId }));
  assert.equal(await status(replace.setup), 'waiting', 'the connection being ready says nothing of the new key');
});

// G1 finding 6b: a right key the connection sent where the server doesn't read it was blamed on copying.
test('a rejected key\'s reason has the coding agent check where the key goes before the person pastes it again', async () => {
  const { setupFailureReason } = await import('../src/management/mcp-v5/setup-reason.ts');
  for (const kind of ['api', 'mcp'] as const) {
    const { nextStep } = setupFailureReason('key_rejected', { name: 'Docs', kind });
    assert.match(nextStep, /^The key may be wrong, or sent where the (service|server) doesn't read it\. Check /, kind);
    assert.match(nextStep, kind === 'api' ? /headerName and headerValuePrefix.*update_connection/ : /mcpKeyHeader and mcpKeyPrefix/, kind);
    assert.match(nextStep, /Otherwise the person can paste the whole key again on the setup page they have open\.$/, kind);
  }
});
