import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { classifyMcpError, mcpTransportStatus } from '../src/config/mcp-errors.ts';
import { McpOAuthError } from '../src/config/mcp-oauth.ts';
import { mcpToolDeclaredRead } from '../src/config/mcp-tool-policy.ts';
import type { ConnectionAccount, ConnectionAccountPolicy } from '../src/config/types.ts';
import { mcpFailureReason } from '../src/connections/connection-reason.ts';
import { ConnectionAccountService } from '../src/connections/store.ts';
import { testManagedConnection } from '../src/management/discovery.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { getSetupStatus, type FiveZeroDeps } from '../src/management/mcp-v5/reads.ts';
import { CONNECTION_REASON_CODES } from '../src/management/mcp-v5/schemas.ts';
import { setupFailureReason } from '../src/management/mcp-v5/setup-reason.ts';
import { FROZEN_MCP_SURFACE, NEXT_ONLY_NAMES, type McpSurface } from '../src/management/mcp-v5/surface.ts';
import { createManagementSetupRoutes, safeFailureCode, SetupCheckFailedError } from '../src/management/setup-routes.ts';
import { emitManagementMetric, SETUP_FAILURE_REASONS } from '../src/management/telemetry.ts';
import { ManagementError, type ManagementSetupPublicStatus } from '../src/management/types.ts';
import { withConnectionNetwork } from './helpers/connection-network.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

/**
 * U1b: what the plugin's coding agent learns on the next surface. Why a
 * setup failed and a wait for it to change (get_setup_status), the tools a
 * server offers and how each key is sent (get_agent), a sign-in's OAuth
 * scope (connect_service, update_connection), and a check's reason in
 * check_agent. The frozen surface serves none of it. Each call goes through
 * createWorkspaceManagementMcpServer as a client's would.
 */

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, any> };
  isError?: boolean;
};
type Call = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;

const BASE_URL = 'https://chickpea.example.test';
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
  const workspaceId = f.owner.binding.slackTeamId;
  await f.config.ensureWorkspaceInstallation({ workspaceId, transportMode: 'direct', botUserId: 'UBOT', runtimeContract: 'chickpea-v1' });
  const accounts = new ConnectionAccountService({ config: f.config, settings: f.settings });
  /** A connection as Admin's form creates it, with its key saved when one is given. */
  const connect = async (providerId: string, policy: ConnectionAccountPolicy, credential?: string) => (await accounts.createForAgent({
    principal: authPrincipal(f), agentId: AGENT, workspaceId, ownerKind: 'team', providerId, label: providerId, policy,
    ...(credential ? { credential } : {}), allowedCapabilities: [],
  })).account;
  const clientId = `client_${suffix}`;
  const as = (surface: McpSurface): Call => {
    const principal: McpAuthenticatedPrincipal = {
      betterAuthUserId: f.owner.binding.betterAuthUserId ?? 'ba_owner',
      userId: f.owner.user.id,
      membershipId: f.owner.membership.id,
      organizationId: f.owner.membership.organizationId,
      role: 'owner',
      clientId,
    };
    const handler = createMcpHandler(
      () => createWorkspaceManagementMcpServer({ principal, service: f.service, baseUrl: BASE_URL, surface }),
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
  const account = async (id: string) => (await f.config.listConnectionAccounts(workspaceId)).find((each) => each.id === id)!;
  /** Claims a setup link as the person's browser does, and returns the page to submit to. */
  const openSetup = async (setup: { url: string; setupToken: string }) => {
    const issued = (await f.management.getSetup(setup.setupToken))!;
    const app = createManagementSetupRoutes({
      management: f.management, config: f.config, settings: f.settings, identity: f.identity,
      now: () => issued.createdAt,
      authenticatePrincipal: async () => ({ ...authPrincipal(f), authenticatorKind: 'better_auth' }),
      deliverReceipt: async () => ({ deliveryRef: 'slack:receipt' }),
      connectionCheck: { cloudflare: true },
    });
    const claimed = await app.request(`http://localhost/setup/${setup.setupToken}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: new URL(setup.url).hash.slice('#setup='.length) }),
    });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    return (credential: string) => app.request(`http://localhost/setup/${setup.setupToken}/complete`, {
      method: 'POST',
      headers: { origin: 'http://localhost', cookie: claimed.headers.get('set-cookie')!, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ credential }).toString(),
    });
  };
  return { f, call, as, version, connect, account, openSetup, workspaceId };
}

function authPrincipal(f: Awaited<ReturnType<typeof createManagementAdapterFixture>>): AuthPrincipal {
  return {
    userId: f.owner.user.id,
    membershipId: f.owner.membership.id,
    organizationId: f.owner.membership.organizationId,
    role: 'owner',
    authenticatorKind: 'session',
    credentialId: `session:${f.owner.membership.id}`,
    correlationId: 'plugin-door-fields',
    machine: false,
  };
}

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.structuredContent, JSON.stringify(result));
  return result.structuredContent;
}

function errorOf(result: ToolResult, code: string): Record<string, any> {
  assert.equal(result.isError, true, JSON.stringify(result));
  const error = result.structuredContent?.error;
  assert.equal(error?.code, code, JSON.stringify(result));
  return error!;
}

/** An API whose list endpoint needs the key, and which limits requests when asked to. */
function reportsApi(limited = false) {
  return (request: { url: string; headers: Headers }): Response => {
    if (limited) return Response.json({ message: 'Slow down' }, { status: 429, headers: { 'retry-after': '30' } });
    if (new URL(request.url).pathname !== '/v1/reports') return Response.json({ message: 'No route' }, { status: 404 });
    return request.headers.get('authorization') === `Bearer ${KEY}`
      ? Response.json({ items: [] })
      : Response.json({ message: 'Invalid token' }, { status: 401 });
  };
}

/** connect_service for the reports API, with its check path: the setup link it returns. */
async function connectReports(call: Call, version: () => Promise<string>) {
  const added = structured(await call('connect_service', {
    agentId: AGENT,
    custom: { kind: 'api', name: 'Reports API', hosts: ['reports.example.com'], pathPrefixes: ['/v1'], methods: ['GET', 'HEAD'] },
    checkPath: '/v1/reports',
    version: await version(),
    idempotencyKey: 'reports',
  }));
  assert.equal(added.status, 'needs_setup');
  return added.setup as { url: string; setupToken: string };
}

// Defect caught: a failed setup that tells the coding agent only "failed", or a reason reaching the frozen surface.
test('get_setup_status says why a setup failed and what to do next, on next only', async (t) => {
  const { call, as, version, openSetup } = await harness(t, 'reason');
  const setup = await connectReports(call, version);
  const submit = await openSetup(setup);
  await withConnectionNetwork(reportsApi(), async () => {
    const failed = await submit('sk-wrong-0123456789');
    assert.notEqual(failed.headers.get('location'), `/setup/${setup.setupToken}`, 'the wrong key is not in use');
  });
  const status = structured(await call('get_setup_status', { setupToken: setup.setupToken }));
  assert.equal(status.status, 'failed');
  assert.equal(status.reason.code, 'key_rejected');
  assert.equal(status.reason.summary, 'Reports API rejected the key. Chickpea saved the key, but it isn\'t in use yet.');
  assert.match(status.reason.nextStep,
    /headerName or headerValuePrefix.*update_connection: Chickpea checks the saved key again.*another key on the setup page they have open/);
  assert.deepEqual(status.reason.evidence, { host: 'reports.example.com' });

  const frozen = structured(await as(FROZEN_MCP_SURFACE)('get_setup_status', { setupToken: setup.setupToken }));
  assert.equal(frozen.status, 'failed');
  assert.equal('reason' in frozen, false, 'the frozen surface returns what it froze with');
  errorOf(await as(FROZEN_MCP_SURFACE)('get_setup_status', { setupToken: setup.setupToken, waitSeconds: 1 }), 'invalid_input');

  // The person tries again on the same page with the right key: the reason goes with the failure.
  await withConnectionNetwork(reportsApi(), async () => {
    assert.equal((await submit(KEY)).headers.get('location'), `/setup/${setup.setupToken}`);
  });
  const done = structured(await call('get_setup_status', { setupToken: setup.setupToken }));
  assert.deepEqual([done.status, done.reason, done.connection?.status], ['done', undefined, 'ready']);
});

// Defect caught: a wait that sleeps its whole length after the person finished, or a 1.0.0 call that now waits.
test('waitSeconds answers as soon as the person finishes; without it, get_setup_status answers at once', async (t) => {
  const { call, version, openSetup } = await harness(t, 'wait');
  const setup = await connectReports(call, version);
  const submit = await openSetup(setup);
  const started = Date.now();
  const at1_0 = structured(await call('get_setup_status', { setupToken: setup.setupToken }));
  assert.equal(at1_0.status, 'opened');
  assert.ok(Date.now() - started < 1_000, 'a 1.0.0-shaped call does not wait');

  await withConnectionNetwork(reportsApi(), async () => {
    const waiting = call('get_setup_status', { setupToken: setup.setupToken, waitSeconds: 20 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await submit(KEY);
    const finished = structured(await waiting);
    assert.equal(finished.status, 'done');
    assert.ok(Date.now() - started < 6_000, `answered ${Date.now() - started} ms in, not after 20 s`);
  });
  errorOf(await call('get_setup_status', { setupToken: setup.setupToken, waitSeconds: 26 }), 'invalid_input');
});

/** A service that answers get_operation from a script of statuses, one per read, and counts the reads. */
function scriptedSetup(statuses: Array<ManagementSetupPublicStatus['status']>) {
  let reads = 0;
  const status = (): ManagementSetupPublicStatus => ({
    setupOperationId: 'setup_scripted',
    action: 'mcp_credentials',
    target: { kind: 'mcp_connection', targetLabel: 'Docs' },
    scopes: [],
    status: statuses[Math.min(reads, statuses.length - 1)]!,
    expiresAt: 1_800_000_000_000,
  } as unknown as ManagementSetupPublicStatus);
  const deps = {
    service: { getOperation: async () => { const result = status(); reads += 1; return result; } },
    context: async () => ({}),
  } as unknown as FiveZeroDeps;
  return { deps, reads: () => reads };
}

function fakeClock() {
  let now = 0;
  return { timing: { now: () => now, sleep: async (ms: number) => { now += ms; } }, elapsed: () => now };
}

// Defect caught: a wait that runs past waitSeconds, polls a settled link, or misses a change.
test('a wait never runs past waitSeconds, stops at the first change, and never waits on a settled link', async () => {
  const still = scriptedSetup(['pending']);
  const clock = fakeClock();
  assert.equal((await getSetupStatus(still.deps, { setupToken: 'setup_scripted', waitSeconds: 25 }, clock.timing)).status, 'waiting');
  assert.ok(clock.elapsed() <= 25_000, `waited ${clock.elapsed()} ms`);
  assert.ok(clock.elapsed() >= 23_000, `gave up early at ${clock.elapsed()} ms`);

  const changes = scriptedSetup(['pending', 'pending', 'claimed', 'completed']);
  const quick = fakeClock();
  assert.equal((await getSetupStatus(changes.deps, { setupToken: 'setup_scripted', waitSeconds: 25 }, quick.timing)).status, 'opened');
  assert.deepEqual([changes.reads(), quick.elapsed()], [3, 4_000], 'the first change ends the wait');

  for (const settled of ['completed', 'revoked', 'expired'] as const) {
    const done = scriptedSetup([settled]);
    const idle = fakeClock();
    await getSetupStatus(done.deps, { setupToken: 'setup_scripted', waitSeconds: 25 }, idle.timing);
    assert.deepEqual([done.reads(), idle.elapsed()], [1, 0], `${settled} never changes again`);
  }
  const none = scriptedSetup(['pending']);
  const instant = fakeClock();
  await getSetupStatus(none.deps, { setupToken: 'setup_scripted' }, instant.timing);
  assert.deepEqual([none.reads(), instant.elapsed()], [1, 0]);
  const brief = scriptedSetup(['pending']);
  const second = fakeClock();
  await getSetupStatus(brief.deps, { setupToken: 'setup_scripted', waitSeconds: 1 }, second.timing);
  assert.deepEqual([brief.reads(), second.elapsed()], [2, 1_000], 'a wait shorter than the poll still waits, and reads once more');
});

// Defect caught: get_agent hiding a server's other tools, an MCP key's header, an API's prefix or a sign-in's scope; or any of them on frozen.
test('get_agent names each custom connection\'s key header and prefix, a sign-in\'s scope, and the tools a server offers, on next only', async (t) => {
  const { f, as, connect, workspaceId } = await harness(t, 'agent-fields');
  await connect('reports', {
    kind: 'api', allowedHosts: ['reports.example.com'], pathPrefixes: ['/v1'], headerName: 'Authorization', headerValuePrefix: 'Token ',
    allowedMethods: ['GET'], authMode: 'credential',
  }, KEY);
  const tools = [
    { name: 'search', title: 'Search docs', readOnlyHint: true },
    { name: 'read_page', readOnlyHint: true },
    { name: 'delete_page', readOnlyHint: false },
    { name: 'export_all' },
  ];
  const put = async (providerId: string, policy: Record<string, unknown>) => {
    const account = await f.config.putConnectionAccount({
      id: `connection_${providerId}`, workspaceId, ownerKind: 'team', providerId, label: providerId, lifecycle: 'ready',
      createdByMembershipId: f.owner.membership.id, secretRefId: `secret_${providerId}`,
      policy: { kind: 'mcp', transport: 'streamable-http', headerNames: [], discoveredTools: tools, ...policy },
    } as unknown as Omit<ConnectionAccount, 'revision' | 'createdAt' | 'updatedAt'>);
    await f.config.putAgentConnectionBinding({ agentId: AGENT, connectionAccountId: account.id, providerId, allowedCapabilities: [], enabled: true });
  };
  // A grant narrowed to three tools, one of which a person marked as a write.
  await put('docs', {
    url: 'https://docs.example/mcp', authMode: 'bearer', allowedTools: ['search', 'read_page', 'delete_page'],
    toolPolicies: { read_page: { effect: 'write' } },
  });
  await put('wiki', {
    url: 'https://wiki.example/mcp', authMode: 'none', headerNames: ['X-Api-Key'], credentialHeaderName: 'X-Api-Key',
    credentialValuePrefix: 'Token ', allowedTools: ['search'],
  });
  await put('notes', { url: 'https://notes.example/mcp', authMode: 'oauth', oauthScope: 'notes:read', allowedTools: ['search'] });

  const rows = async (surface: McpSurface) => Object.fromEntries((structured(await as(surface)('get_agent', { agentId: AGENT })).connections as Array<Record<string, any>>)
    .map(({ connectionId, custom }) => [connectionId, custom]));
  const next = await rows('next');
  assert.deepEqual([next.reports.headerName, next.reports.headerValuePrefix], ['Authorization', 'Token ']);
  assert.deepEqual(next.docs, {
    headerName: 'Authorization', headerValuePrefix: 'Bearer ', url: 'https://docs.example/mcp',
    allowedTools: ['search', 'read_page', 'delete_page'],
    readTools: ['search'], writeTools: ['read_page'], serverReadTools: ['search'],
    availableTools: [{ name: 'export_all' }], toolsTotal: 4,
  }, 'the person\'s write mark outranks the server\'s read-only hint, and a write hint is never a read');
  assert.deepEqual([next.wiki.headerName, next.wiki.headerValuePrefix], ['X-Api-Key', 'Token '], 'the stored prefix, which the snapshot leaves out');
  assert.deepEqual(next.wiki.availableTools, [
    { name: 'read_page', readOnlyHint: true }, { name: 'delete_page', readOnlyHint: false }, { name: 'export_all' },
  ]);
  assert.equal(next.wiki.availableTools.find(({ name }: { name: string }) => name === 'search'), undefined);
  assert.deepEqual([next.notes.oauthScope, next.notes.headerName], ['notes:read', undefined]);

  const frozen = await rows(FROZEN_MCP_SURFACE);
  assert.deepEqual(frozen.docs, {
    url: 'https://docs.example/mcp', allowedTools: ['search', 'read_page', 'delete_page'], writeTools: ['read_page'],
  }, 'the frozen surface\'s readTools are a person\'s marks only, as its practice runs use');
  assert.deepEqual(frozen.reports.headerName, 'Authorization');
  for (const custom of Object.values(frozen)) {
    for (const field of ['headerValuePrefix', 'oauthScope', 'serverReadTools', 'availableTools', 'toolsTotal']) {
      assert.equal(field in (custom as object), false, field);
    }
  }
  assert.equal('headerName' in (frozen.wiki as object), false, 'the frozen surface names no MCP key header');
  const frozenText = (await as(FROZEN_MCP_SURFACE)('get_agent', { agentId: AGENT })).content.map(({ text }) => text).join('');
  assert.doesNotMatch(frozenText, /availableTools|serverReadTools|toolsTotal|oauthScope/);
});

// Defect caught: a sign-in scope that is dropped, sent with a key, reaches the frozen surface, or changes without signing in again.
test('connect_service and update_connection take a sign-in\'s OAuth scope on next only, and a new scope signs it in again', async (t) => {
  const { f, call, as, version, workspaceId } = await harness(t, 'scope');
  const added = structured(await call('connect_service', {
    agentId: AGENT,
    custom: { kind: 'mcp', name: 'Notes', url: 'https://notes.example/mcp', auth: 'sign_in', oauthScope: 'notes:read offline_access' },
    version: await version(), idempotencyKey: 'notes',
  }));
  assert.equal(added.status, 'needs_setup');
  const stored = async () => (await f.config.listConnectionAccounts(workspaceId)).find(({ providerId }) => providerId === 'notes')!;
  const scope = (account: ConnectionAccount) => account.policy.kind === 'mcp' ? account.policy.oauthScope : undefined;
  assert.equal(scope(await stored()), 'notes:read offline_access');

  for (const [custom, why] of [
    [{ kind: 'mcp', name: 'Keyed', url: 'https://keyed.example/mcp', auth: 'key', oauthScope: 'read' }, 'a key takes no scope'],
    [{ kind: 'mcp', name: 'Keyed', url: 'https://keyed.example/mcp', oauthScope: 'read' }, 'nor does the default, a key'],
    [{ kind: 'api', name: 'Api', hosts: ['api.example.com'], oauthScope: 'read' }, 'an API takes no scope'],
    [{ kind: 'mcp', name: 'Odd', url: 'https://odd.example/mcp', auth: 'sign_in', oauthScope: 'read  write' }, 'scopes are single-spaced'],
  ] as const) {
    errorOf(await call('connect_service', { agentId: AGENT, custom, version: await version(), idempotencyKey: why }), 'invalid_input');
  }
  errorOf(await as(FROZEN_MCP_SURFACE)('connect_service', {
    agentId: AGENT, custom: { kind: 'mcp', name: 'Frozen', url: 'https://frozen.example/mcp', auth: 'sign_in', oauthScope: 'read' },
    version: await version(), idempotencyKey: 'frozen',
  }), 'invalid_input');

  const changed = structured(await call('update_connection', {
    agentId: AGENT, connectionId: 'notes', version: await version(), changes: { oauthScope: 'notes:read notes:write' }, idempotencyKey: 'widen',
  }));
  assert.equal(changed.status, 'needs_setup', 'a new scope needs a new sign-in');
  assert.match(changed.summary, /sign it in/);
  const after = await stored();
  assert.deepEqual([scope(after), after.lifecycle], ['notes:read notes:write', 'pending']);
  errorOf(await as(FROZEN_MCP_SURFACE)('update_connection', {
    agentId: AGENT, connectionId: 'notes', version: await version(), changes: { oauthScope: 'notes:read' }, idempotencyKey: 'frozen',
  }), 'invalid_input');
  structured(await call('update_connection', {
    agentId: AGENT, connectionId: 'notes', version: await version(), changes: { oauthScope: null }, idempotencyKey: 'default',
  }));
  assert.equal(scope(await stored()), undefined, 'null goes back to the server\'s default scope');

  structured(await call('connect_service', {
    agentId: AGENT, custom: { kind: 'mcp', name: 'Docs', url: 'https://docs.example/mcp', auth: 'key' },
    version: await version(), idempotencyKey: 'docs',
  }));
  const refused = errorOf(await call('update_connection', {
    agentId: AGENT, connectionId: 'docs', version: await version(), changes: { oauthScope: 'read' }, idempotencyKey: 'keyed-scope',
  }), 'invalid_input');
  assert.equal(refused.message, 'Docs doesn\'t sign in with OAuth, so it has no OAuth scope to change.');
});

// Defect caught: a check_agent row that reads "could not tell" for a 429, or a card line with a status code in it.
test('check_agent words a failed check by its reason: a rate limit says how long to wait', async (t) => {
  const { call, connect } = await harness(t, 'check-reason');
  await connect('reports', {
    kind: 'api', allowedHosts: ['reports.example.com'], pathPrefixes: ['/v1'], headerName: 'Authorization', headerValuePrefix: 'Bearer ',
    allowedMethods: ['GET'], authMode: 'credential', checkRequest: { method: 'GET', path: '/v1/reports' },
  }, KEY);
  const row = async (limited: boolean) => withConnectionNetwork(reportsApi(limited), async () => {
    const health = structured(await call('check_agent', { agentId: AGENT }));
    return (health.checks as Array<Record<string, any>>).find(({ part }) => part === 'connection')!;
  });
  const limited = await row(true);
  assert.equal(limited.status, 'unknown', 'a rate limit says nothing about the key');
  assert.equal(limited.plain, 'reports.example.com is limiting requests right now, so Chickpea couldn\'t finish its check. Wait about 30 seconds, then check again.');
  assert.match(limited.detail, /answered 429\. Wait about 30 seconds, then try again\. Change nothing/);
  assert.match(limited.detail, /Its answer began: .*Slow down/);
  assert.doesNotMatch(limited.plain, /\b429\b|Slow down/);
  assert.deepEqual([(await row(false)).status, (await row(false)).plain], ['ok', 'It answered.']);
});

// Defect caught: a JSON-RPC error code read as an HTTP status, so a server's own error 429 reads as a rate limit.
test('a JSON-RPC error code is never an HTTP status, while a transport\'s is', () => {
  class McpError extends Error {
    constructor(readonly code: number) {
      super(`MCP error ${code}: nope`);
      this.name = 'McpError';
    }
  }
  const transport = Object.assign(new Error('Streamable HTTP error: Too Many Requests'), { code: 429 });
  assert.equal(mcpTransportStatus(transport), 429);
  for (const code of [404, 429, -32_601]) assert.equal(mcpTransportStatus(new McpError(code)), undefined, String(code));
  assert.equal(mcpFailureReason(transport, { host: 'mcp.example' }).code, 'rate_limited');
  for (const code of [404, 429]) {
    const reason = mcpFailureReason(new McpError(code), { host: 'mcp.example' });
    assert.notEqual(reason.code, code === 404 ? 'path_not_found' : 'rate_limited', String(code));
    assert.equal(reason.evidence.status, undefined, String(code));
  }
  // Nor is a 401 or 403 one a rejected key, while a server's own words saying so still are.
  for (const code of [401, 403]) {
    assert.equal(classifyMcpError(new McpError(code)), 'mcp_connection_failed', String(code));
    assert.notEqual(mcpFailureReason(new McpError(code), { host: 'mcp.example' }).code, 'key_rejected', String(code));
  }
  const said = Object.assign(new Error('MCP error -32001: Unauthorized'), { name: 'McpError', code: -32_001 });
  assert.equal(classifyMcpError(said), 'unauthorized');
  assert.equal(classifyMcpError(Object.assign(new Error('Streamable HTTP error: Forbidden'), { code: 403 })), 'unauthorized');
});

// Defect caught: a server's read-only hint ignored, or allowed to outrank a person's mark or a server's own write hint.
test('a tool no one marked is a read when its server says it only reads; a person\'s mark wins, and a write hint blocks a read mark', () => {
  const connection = (toolPolicies: Record<string, { effect: 'read' | 'write' }>, readOnlyHint?: boolean) => ({
    url: 'https://docs.example/mcp',
    toolPolicies,
    discoveredTools: [{ name: 'search', ...(readOnlyHint === undefined ? {} : { readOnlyHint }) }],
  });
  assert.equal(mcpToolDeclaredRead(connection({}, true), 'search'), true, 'the server\'s hint marks it');
  assert.equal(mcpToolDeclaredRead(connection({}), 'search'), false, 'no hint and no mark');
  assert.equal(mcpToolDeclaredRead(connection({}, false), 'search'), false);
  assert.equal(mcpToolDeclaredRead(connection({ search: { effect: 'write' } }, true), 'search'), false, 'the person\'s write mark wins');
  assert.equal(mcpToolDeclaredRead(connection({ search: { effect: 'read' } }), 'search'), true);
  assert.equal(mcpToolDeclaredRead(connection({ search: { effect: 'read' } }, false), 'search'), false, 'a write hint blocks a read mark');
});

// Defect caught: the setup metric counting a code a setup stores as `other`, as it did U5's three sign-in codes.
// SETUP_FAILURE_REASONS satisfies Record<SetupFailureCode, true>, so a code added to the setup and not to it fails to compile.
test('the setup metric counts every code a setup stores as itself', () => {
  const seen: Array<Record<string, unknown>> = [];
  const sink = { info: (record: Record<string, unknown>) => seen.push(record) };
  for (const code of SETUP_FAILURE_REASONS) emitManagementMetric('setup.lifecycle', { action: 'api_credential', outcome: 'failed', reason: code }, sink);
  assert.deepEqual(seen.map(({ reason }) => reason), SETUP_FAILURE_REASONS);
  const tooNew = Object.assign(new Error('MCP error -32022: Unsupported protocol version'), { name: 'McpError', code: -32_022 });
  for (const [error, code] of [
    [new SetupCheckFailedError(mcpFailureReason(tooNew, { host: 'mcp.example' })), 'mcp_protocol_too_new'],
    [new McpOAuthError('oauth_client_required', 'needs an app'), 'oauth_client_required'],
    [new McpOAuthError('oauth_client_rejected', 'rejected'), 'oauth_client_rejected'],
    [new McpOAuthError('oauth_issuer_mismatch', 'another issuer'), 'oauth_issuer_mismatch'],
    [new ManagementError('model_provider_unavailable', 'no provider'), 'model_provider_unavailable'],
  ] as const) {
    assert.equal(safeFailureCode(error), code);
    assert.ok(SETUP_FAILURE_REASONS.includes(code), code);
  }
  for (const code of CONNECTION_REASON_CODES) assert.ok(SETUP_FAILURE_REASONS.includes(code), code);
});

// Defect caught: a stored code with no record, or a record that names a status or wait the code never stored.
test('a reason built from a stored code alone names no status, and maps every code a setup stores', () => {
  for (const code of CONNECTION_REASON_CODES) {
    for (const kind of ['api', 'mcp', 'service'] as const) {
      const reason = setupFailureReason(code, { name: 'Docs', kind });
      assert.equal(reason.code, code);
      assert.doesNotMatch(`${reason.summary} ${reason.nextStep}`, /\b[1-5]\d\d\b|undefined/, `${code} ${kind}`);
    }
  }
  assert.equal(setupFailureReason('mcp_unauthorized', { name: 'Linear', kind: 'service' }).code, 'key_rejected');
  // Defect caught: a catalog service's failure telling the coding agent to change or inspect a connection whose settings are Chickpea's.
  for (const code of [...CONNECTION_REASON_CODES, 'mcp_blocked_url', 'mcp_connection_failed', 'oauth_discovery_failed', 'oauth_unavailable', 'oauth_configuration_required']) {
    assert.doesNotMatch(setupFailureReason(code, { name: 'Linear', kind: 'service' }).nextStep,
      /update_connection|inspect_connection|connect it again|Remove the connection|address and auth against/, code);
  }
  assert.match(setupFailureReason('oauth_unavailable', { name: 'Docs', kind: 'mcp' }).nextStep, /inspect_connection/);
  assert.equal(setupFailureReason('oauth_discovery_failed', { name: 'Docs', kind: 'mcp' }).code, 'oauth_discovery_failed');
  const unknown = setupFailureReason('forbidden', { name: 'Docs', kind: 'mcp', host: 'docs.example' });
  assert.deepEqual([unknown.code, unknown.evidence], ['setup_failed', { host: 'docs.example' }]);
});

test('every name U1b adds to next is a watched next-only name', () => {
  for (const name of ['waitSeconds', 'oauthScope', 'availableTools', 'serverReadTools', 'toolsTotal']) {
    assert.ok(NEXT_ONLY_NAMES.includes(name), name);
  }
});

// Defect caught: the frozen surface describing person-only marks while its practice runs use a server's hints.
test('the frozen surface keeps get_service\'s practice text to a person\'s marks, and next names the server\'s', async (t) => {
  const { as } = await harness(t, 'practice-text');
  const nextStep = async (surface: McpSurface) => structured(await as(surface)('get_service', { service: 'linear' })).nextStep as string;
  assert.match(await nextStep('next'), /A practice run uses the ones its server says only read/);
  const frozen = await nextStep(FROZEN_MCP_SURFACE);
  assert.match(frozen, /a practice run leaves it out until update_connection marks the ones that only read with readTools/);
  assert.doesNotMatch(frozen, /server says/);
});
