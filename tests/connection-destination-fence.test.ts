import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import { replaceConnectionKey, saveAwaitedKey } from '../src/admin/connection-key-replacement.ts';
import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import {
  apiCredentialBinding,
  connectionAccountCredentialBinding,
  connectionAccountCredentialBindingHolds,
  sameApiCredentialDestination,
  sameMcpCredentialDestination,
} from '../src/config/connection-credential-binding.ts';
import { connectionAccountSecretSettingKey } from '../src/config/connector-secrets.ts';
import type { McpConnectInput, McpDiscoveryResult } from '../src/config/mcp-test.ts';
import type { SettingsStore } from '../src/config/settings-store.ts';
import type { ConfigStore } from '../src/config/store.ts';
import type {
  ApiConnectionConfig,
  ConnectionAccount,
  ConnectionAccountApiPolicy,
  ConnectionAccountMcpPolicy,
  ConnectionAccountPolicy,
  McpConnectionConfig,
} from '../src/config/types.ts';
import { projectEffectiveConnectionAccounts } from '../src/connections/runtime.ts';
import { ConnectionAccountService } from '../src/connections/store.ts';
import { connectionSetupBinding, type AgentConnectionEntry } from '../src/management/agent-connections.ts';
import { ConnectionDestinationChangedError, saveKeyWhereChecked } from '../src/management/checked-key-write.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { FROZEN_MCP_SURFACE, nextOnlyNameIn, type McpSurface } from '../src/management/mcp-v5/surface.ts';
import { checkedKeyShapes, checkSavedKey } from '../src/management/saved-key-check.ts';
import { createManagementSetupRoutes } from '../src/management/setup-routes.ts';
import { withConnectionNetwork, type StubbedRequest } from './helpers/connection-network.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';
import { listedTools } from './helpers/mcp-listing.ts';

/**
 * U4c: a saved key is fenced on where it goes, not on how it is sent. A key
 * whose check fails is saved unused beside its reason, and fixing how it is
 * sent makes it work with nothing typed again.
 */

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, any> };
  isError?: boolean;
};
type Call = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;

const AGENT = 'agent_reports';
const KEY = ['sk', 'reports', '0123456789abcdef'].join('-');
const SECRET_REF = `connection_${'a'.repeat(32)}`;

const API: ApiConnectionConfig = {
  id: 'reports', displayName: 'Reports', allowedHosts: ['reports.example.com'], pathPrefixes: ['/v1'],
  headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], enabled: true, authMode: 'credential',
};
const MCP: McpConnectionConfig = {
  id: 'tracker', displayName: 'Tracker', url: 'https://mcp.tracker.example/mcp', transport: 'streamable-http',
  authMode: 'bearer', headerNames: [], enabled: true, lifecycleStatus: 'ready', statusText: '', discoveredTools: [],
  allowedTools: [],
};

test('a saved key stays through a change to how it is sent, and drops for a change to where it goes', () => {
  const kept: Array<[string, Partial<ApiConnectionConfig>]> = [
    ['header', { headerName: 'X-Api-Key' }],
    ['prefix', { headerValuePrefix: 'Token ' }],
    ['no prefix', { headerValuePrefix: '' }],
    ['methods', { allowedMethods: ['GET', 'POST', 'DELETE'] }],
    ['host case and order', { allowedHosts: ['Reports.Example.com'] }],
  ];
  for (const [what, change] of kept) assert.ok(sameApiCredentialDestination(API, { ...API, ...change }), what);
  const dropped: Array<[string, Partial<ApiConnectionConfig>]> = [
    ['another host', { allowedHosts: ['other.example.com'] }],
    ['a widened host list', { allowedHosts: ['reports.example.com', 'files.example.com'] }],
    ['a widened prefix', { pathPrefixes: [] }],
    ['a narrowed prefix', { pathPrefixes: ['/v1/reports'] }],
    ['a sign-in', { authMode: 'oauth', oauthProvider: 'google', oauthScopes: ['scope'] }],
    ['a preset', { presetId: 'reports-preset' }],
  ];
  for (const [what, change] of dropped) assert.ok(!sameApiCredentialDestination(API, { ...API, ...change }), what);

  const header: McpConnectionConfig = { ...MCP, authMode: 'none', headerNames: ['X-Api-Key'], credentialHeaderName: 'X-Api-Key' };
  const keptMcp: Array<[string, McpConnectionConfig]> = [
    ['bearer to a header', header],
    ['a prefix', { ...MCP, credentialValuePrefix: 'Token ' }],
    ['a transport', { ...MCP, transport: 'sse' }],
    ['an optional key', { ...header, credentialOptional: true }],
    ['the same URL written raw', { ...MCP, url: 'https://MCP.tracker.example/mcp' }],
  ];
  for (const [what, next] of keptMcp) assert.ok(sameMcpCredentialDestination(MCP, next), what);
  const droppedMcp: Array<[string, McpConnectionConfig]> = [
    ['another URL', { ...MCP, url: 'https://mcp.tracker.example/v2/mcp' }],
    ['a sign-in', { ...MCP, authMode: 'oauth' }],
    ['no key at all', { ...MCP, authMode: 'none' }],
  ];
  for (const [what, next] of droppedMcp) assert.ok(!sameMcpCredentialDestination(MCP, next), what);

  const signIn: McpConnectionConfig = { ...MCP, authMode: 'oauth', oauthScope: 'read' };
  assert.ok(!sameMcpCredentialDestination(signIn, { ...signIn, oauthScope: 'read write' }), 'a sign-in\'s scope is part of it');
  assert.ok(!sameMcpCredentialDestination(signIn, { ...signIn, transport: 'sse' }),
    'a sign-in is never checked again under a new transport, so the transport is part of its fence');
});

// Defect caught: new code that no longer reads the setup links an earlier release issued.
test('a setup link made before destination bindings still opens, until how its key is sent changes', () => {
  const lane = { lane: 'api' as const, policy: API };
  const before = apiCredentialBinding({ ...API, credentialRef: SECRET_REF });
  assert.match(before, /^v2:/, 'what earlier releases stored on a setup link');
  assert.match(connectionAccountCredentialBinding(SECRET_REF, lane), /^v3:/);
  assert.ok(connectionAccountCredentialBindingHolds(before, SECRET_REF, lane));
  assert.ok(!connectionAccountCredentialBindingHolds(before, SECRET_REF, { lane: 'api', policy: { ...API, headerName: 'X-Api-Key' } }),
    'an old link froze the whole policy, so it never outlives a change to it');
  const now = connectionAccountCredentialBinding(SECRET_REF, lane);
  assert.ok(connectionAccountCredentialBindingHolds(now, SECRET_REF, { lane: 'api', policy: { ...API, headerName: 'X-Api-Key' } }));
  assert.ok(!connectionAccountCredentialBindingHolds(now, SECRET_REF, { lane: 'api', policy: { ...API, pathPrefixes: [] } }));
  assert.ok(!connectionAccountCredentialBindingHolds(undefined, SECRET_REF, lane));
});

/** The reports API: its list endpoint reads with the key in X-Api-Key, bare. */
function reportsApi(options: { header?: string; prefix?: string; limited?: boolean } = {}) {
  const header = options.header ?? 'x-api-key';
  return (request: StubbedRequest): Response => {
    if (options.limited) return Response.json({ message: 'Slow down' }, { status: 429, headers: { 'retry-after': '30' } });
    if (new URL(request.url).pathname !== '/v1/reports') return Response.json({ message: 'No route' }, { status: 404 });
    return request.headers.get(header) === `${options.prefix ?? ''}${KEY}`
      ? Response.json({ items: [] })
      : Response.json({ message: 'Invalid token' }, { status: 401 });
  };
}

async function harness(t: TestContext, suffix: string, discoverMcp?: (input: McpConnectInput) => Promise<McpDiscoveryResult>) {
  const f = await createManagementAdapterFixture(suffix, ({ settings }) => ({
    settings,
    checkSavedConnectionKey: (input) => checkSavedKey(input, {
      settings, connectionCheck: { cloudflare: true }, ...(discoverMcp ? { discoverMcp } : {}),
    }),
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
  const principal = authPrincipal(f);
  const connect = async (providerId: string, policy: ConnectionAccountPolicy, credential?: string) => (await accounts.createForAgent({
    principal, agentId: AGENT, workspaceId, ownerKind: 'team', providerId, label: providerId, policy,
    ...(credential ? { credential } : { pendingSetup: true }), allowedCapabilities: [],
  })).account;
  const as = (surface: McpSurface): Call => {
    const mcpPrincipal: McpAuthenticatedPrincipal = {
      betterAuthUserId: f.owner.binding.betterAuthUserId ?? 'ba_owner',
      userId: f.owner.user.id,
      membershipId: f.owner.membership.id,
      organizationId: f.owner.membership.organizationId,
      role: 'owner',
      clientId: `client_${suffix}`,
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
  const version = async (surface: Call = call) => structured(await surface('get_agent', { agentId: AGENT })).version as string;
  const account = async (id: string) => (await f.config.listConnectionAccounts(workspaceId)).find((each) => each.id === id)!;
  const savedKey = async (id: string) => f.settings.getSetting(connectionAccountSecretSettingKey((await account(id)).secretRefId));
  const inUse = async (id: string) => projectEffectiveConnectionAccounts(
    await f.config.listConnectionAccounts(workspaceId), await f.config.listAgentConnectionBindings(AGENT), f.owner.membership.id,
  ).some(({ account: each }) => each.id === id);
  const openSetup = async (
    setup: { url: string; setupToken: string },
    stores: { config?: ConfigStore; settings?: SettingsStore; discoverMcp?: (input: McpConnectInput) => Promise<McpDiscoveryResult> } = {},
  ) => {
    const issued = (await f.management.getSetup(setup.setupToken))!;
    const app = createManagementSetupRoutes({
      management: f.management, config: stores.config ?? f.config, settings: stores.settings ?? f.settings, identity: f.identity,
      now: () => issued.createdAt,
      authenticatePrincipal: async () => ({ ...principal, authenticatorKind: 'better_auth' }),
      deliverReceipt: async () => ({ deliveryRef: 'mcp:receipt' }),
      connectionCheck: { cloudflare: true },
      ...(stores.discoverMcp ?? discoverMcp ? { discoverMcp: stores.discoverMcp ?? discoverMcp!, identifyMcp: async () => undefined } : {}),
    });
    const claimed = await app.request(`http://localhost/setup/${setup.setupToken}/exchange`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: new URL(setup.url).hash.slice('#setup='.length) }),
    });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const field = (await f.management.getSetup(setup.setupToken))?.target.formFields?.[0] ?? 'credential';
    return (credential: string) => app.request(`http://localhost/setup/${setup.setupToken}/complete`, {
      method: 'POST',
      headers: { origin: 'http://localhost', cookie: claimed.headers.get('set-cookie')!, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ [field]: credential }).toString(),
    });
  };
  return { f, call, as, version, connect, account, savedKey, inUse, openSetup, workspaceId, principal };
}

function authPrincipal(f: Awaited<ReturnType<typeof createManagementAdapterFixture>>): AuthPrincipal {
  return {
    userId: f.owner.user.id,
    membershipId: f.owner.membership.id,
    organizationId: f.owner.membership.organizationId,
    role: 'owner',
    authenticatorKind: 'session',
    credentialId: `session:${f.owner.membership.id}`,
    correlationId: 'destination-fence',
    machine: false,
  };
}

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.structuredContent, JSON.stringify(result));
  return result.structuredContent;
}

function errorOf(result: ToolResult): Record<string, any> {
  assert.equal(result.isError, true, JSON.stringify(result));
  return result.structuredContent!.error!;
}

/** connect_service guesses Authorization: Bearer for the reports API, whose key goes in X-Api-Key, and the person types it. */
async function wrongHeaderGuess(h: Awaited<ReturnType<typeof harness>>) {
  const added = structured(await h.call('connect_service', {
    agentId: AGENT,
    custom: { kind: 'api', name: 'Reports API', hosts: ['reports.example.com'], pathPrefixes: ['/v1'], methods: ['GET', 'HEAD'] },
    checkPath: '/v1/reports',
    version: await h.version(),
    idempotencyKey: 'reports',
  }));
  const setup = added.setup as { url: string; setupToken: string };
  const submit = await h.openSetup(setup);
  const page = await withConnectionNetwork(reportsApi(), async () => submit(KEY));
  const connectionId = (structured(await h.call('get_agent', { agentId: AGENT })).connections as Array<{ connectionId: string; name: string }>)
    .find(({ name }) => name === 'Reports API')!.connectionId;
  const accountId = (await h.f.config.listConnectionAccounts(h.workspaceId)).find(({ label }) => label === 'Reports API')!.id;
  return { page, setup, connectionId, accountId };
}

test('a wrong-header key typed on the setup page waits unused, and update_connection\'s header fix makes it ready with no new key', async (t) => {
  const h = await harness(t, 'wrong-header');
  const { page, setup, connectionId, accountId } = await wrongHeaderGuess(h);
  assert.equal(page.status, 422);
  assert.match(await page.text(), /Chickpea saved this key, but it isn&#39;t in use yet\. reports\.example\.com rejected this key\./);
  assert.equal(await h.savedKey(accountId), KEY, 'the person typed it once');
  assert.equal((await h.account(accountId)).lifecycle, 'pending');
  assert.equal(await h.inUse(accountId), false, 'no Agent sends a key whose check failed');

  const status = structured(await h.call('get_setup_status', { setupToken: setup.setupToken }));
  assert.deepEqual([status.status, status.reason.code, status.connection.status], ['failed', 'key_rejected', 'waiting_for_setup']);
  assert.match(status.reason.summary, /Chickpea saved the key, but it isn't in use yet\.$/);
  assert.match(status.reason.nextStep, /update_connection: Chickpea checks the saved key again/);

  const fixed = await withConnectionNetwork(reportsApi(), async (requests) => {
    const result = structured(await h.call('update_connection', {
      agentId: AGENT, connectionId, version: await h.version(),
      changes: { headerName: 'X-Api-Key', headerValuePrefix: '' }, idempotencyKey: 'fix-header',
    }));
    assert.deepEqual(requests.map(({ url, headers }) => [url, headers.get('x-api-key'), headers.get('authorization')]),
      [['https://reports.example.com/v1/reports', KEY, null]], 'one check, where the link checked, with the saved key in its new header');
    return result;
  });
  assert.equal(fixed.status, 'done', JSON.stringify(fixed));
  assert.deepEqual(fixed.warnings, ['Reports API\'s saved key works with these settings, so it is ready now.']);
  const ready = await h.account(accountId);
  assert.equal(ready.lifecycle, 'ready');
  assert.equal(ready.policy.kind === 'api' ? ready.policy.pendingKey : 'not api', undefined);
  assert.equal(await h.savedKey(accountId), KEY, 'the same key, never typed again');
  assert.equal(await h.inUse(accountId), true);
  assert.ok(!JSON.stringify(fixed).includes(KEY), 'the key never reaches the result');
});

test('a fix that still fails keeps the key unused beside the new reason, and links for another key', async (t) => {
  const h = await harness(t, 'still-wrong');
  const { connectionId, accountId } = await wrongHeaderGuess(h);
  const again = await withConnectionNetwork(reportsApi(), async () => structured(await h.call('update_connection', {
    agentId: AGENT, connectionId, version: await h.version(), changes: { headerValuePrefix: 'Token ' }, idempotencyKey: 'prefix',
  })));
  assert.equal(again.status, 'needs_setup');
  assert.match(again.summary, /Its saved key isn't in use yet; the link takes a different key if the key itself is wrong\./);
  assert.match(again.warnings[0], /^Reports API's saved key still doesn't work with these settings, so it is not in use yet\./);
  assert.equal(await h.savedKey(accountId), KEY);
  const pending = await h.account(accountId);
  assert.deepEqual([pending.lifecycle, pending.policy.kind === 'api' ? pending.policy.pendingKey?.code : undefined], ['pending', 'key_rejected']);
});

test('a destination change drops a saved key, whether or not it works', async (t) => {
  const h = await harness(t, 'destination');
  const { connectionId, accountId } = await wrongHeaderGuess(h);
  const widened = structured(await h.call('update_connection', {
    agentId: AGENT, connectionId, version: await h.version(), changes: { pathPrefixes: ['/v1', '/v2'] }, idempotencyKey: 'widen',
  }));
  assert.equal(widened.status, 'needs_setup');
  assert.equal(await h.savedKey(accountId), undefined, 'a key never follows a connection to a new place');
  const { policy } = await h.account(accountId);
  assert.equal(policy.kind === 'api' ? policy.pendingKey : 'not api', undefined);

  const working = await h.connect('ledger', { ...apiPolicy(), headerName: 'X-Api-Key', checkRequest: { method: 'GET', path: '/v1/reports' } }, KEY);
  const moved = structured(await h.call('update_connection', {
    agentId: AGENT, connectionId: 'ledger', version: await h.version(), changes: { hosts: ['ledger.example.com'] }, idempotencyKey: 'move',
  }));
  assert.equal(moved.status, 'needs_setup');
  assert.equal(await h.savedKey(working.id), undefined);
  assert.equal((await h.account(working.id)).lifecycle, 'pending');
});

function apiPolicy(): Extract<ConnectionAccountPolicy, { kind: 'api' }> {
  return {
    kind: 'api', allowedHosts: ['reports.example.com'], pathPrefixes: ['/v1'], headerName: 'Authorization',
    headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], authMode: 'credential',
  };
}

test('a header change on a working connection applies only if its saved key still works that way', async (t) => {
  const h = await harness(t, 'ready-header');
  const working = await h.connect('ledger', {
    ...apiPolicy(), headerName: 'X-Api-Key', headerValuePrefix: '', checkRequest: { method: 'GET', path: '/v1/reports' },
  }, KEY);
  const before = await h.account(working.id);
  // The API reads X-Api-Key only; any key in Authorization is refused, as is a request with no key.
  const refused = await withConnectionNetwork(reportsApi(), async () => errorOf(await h.call('update_connection', {
    agentId: AGENT, connectionId: 'ledger', version: await h.version(), changes: { headerName: 'Authorization', headerValuePrefix: 'Bearer ' },
    idempotencyKey: 'break',
  })));
  assert.match(refused.message, /^Nothing changed: ledger's saved key doesn't work with these settings, so it keeps the ones that work\./);
  assert.deepEqual(await h.account(working.id), before, 'the working connection is untouched');
  assert.equal(await h.savedKey(working.id), KEY);

  const methods = await withConnectionNetwork(reportsApi(), async (requests) => {
    const result = structured(await h.call('update_connection', {
      agentId: AGENT, connectionId: 'ledger', version: await h.version(), changes: { methods: ['GET', 'POST'] }, idempotencyKey: 'methods',
    }));
    assert.deepEqual(requests, [], 'methods change what the key may do, not how it is sent, so nothing is checked');
    return result;
  });
  assert.equal(methods.status, 'done');
  assert.equal((await h.account(working.id)).lifecycle, 'ready');
});

test('checkPath alone checks a saved key there, and a key that works is in use at once', async (t) => {
  const h = await harness(t, 'check-path');
  const added = structured(await h.call('connect_service', {
    agentId: AGENT,
    custom: { kind: 'api', name: 'Reports API', hosts: ['reports.example.com'], pathPrefixes: ['/v1'], methods: ['GET'], headerName: 'X-Api-Key' },
    version: await h.version(),
    idempotencyKey: 'reports',
  }));
  const submit = await h.openSetup(added.setup);
  assert.equal((await withConnectionNetwork(reportsApi(), async () => submit(KEY))).status, 422, 'the bare prefix answers 404');
  const accountId = (await h.f.config.listConnectionAccounts(h.workspaceId)).find(({ label }) => label === 'Reports API')!.id;
  const connectionId = (structured(await h.call('get_agent', { agentId: AGENT })).connections as Array<{ connectionId: string }>)[0]!.connectionId;

  const frozenRefusal = await h.as(FROZEN_MCP_SURFACE)('update_connection', {
    agentId: AGENT, connectionId, version: await h.version(), changes: {}, checkPath: '/v1/reports', idempotencyKey: 'frozen',
  });
  assert.equal(frozenRefusal.isError, true, 'the frozen surface still needs a change');

  const checked = await withConnectionNetwork(reportsApi(), async () => structured(await h.call('update_connection', {
    agentId: AGENT, connectionId, version: await h.version(), changes: {}, checkPath: '/v1/reports', idempotencyKey: 'path',
  })));
  assert.equal(checked.status, 'done', JSON.stringify(checked));
  const ready = await h.account(accountId);
  assert.equal(ready.lifecycle, 'ready');
  assert.deepEqual(ready.policy.kind === 'api' ? ready.policy.checkRequest : undefined, { method: 'GET', path: '/v1/reports' });
});

test('on the frozen surface a header change still deletes the saved key, as its update_connection says', async (t) => {
  const h = await harness(t, 'frozen');
  const frozen = h.as(FROZEN_MCP_SURFACE);
  const working = await h.connect('ledger', { ...apiPolicy(), checkRequest: { method: 'GET', path: '/v1/reports' } }, KEY);
  const changed = await withConnectionNetwork(reportsApi(), async (requests) => {
    const result = structured(await frozen('update_connection', {
      agentId: AGENT, connectionId: 'ledger', version: await h.version(frozen), changes: { headerName: 'X-Api-Key' }, idempotencyKey: 'frozen-header',
    }));
    assert.deepEqual(requests, [], 'nothing is checked: the key is gone');
    return result;
  });
  assert.equal(changed.status, 'needs_setup');
  assert.equal(await h.savedKey(working.id), undefined);
  assert.equal((await h.account(working.id)).lifecycle, 'pending');
});

// Defect caught: a tool choice refused for naming a tool the connection already grants, after its server stopped
// listing it, so ChatGPT's frozen update_connection could no longer add one tool beside the grant.
test('on the frozen surface a tool choice keeps a granted tool the server no longer lists, asking the server nothing', async (t) => {
  const h = await harness(t, 'frozen-grant');
  const frozen = h.as(FROZEN_MCP_SURFACE);
  const pending = await h.connect('drift', {
    kind: 'mcp', url: 'https://mcp.drift.example/mcp', transport: 'streamable-http', authMode: 'none', headerNames: [],
    discoveredTools: [{ name: 'drift_alpha' }, { name: 'drift_delta' }], allowedTools: ['drift_alpha', 'drift_beta'],
  });
  await h.f.config.putConnectionAccount({
    ...pending, lifecycle: 'ready',
    policy: { ...pending.policy, toolsListed: { at: 1_800_000_000_000, total: 2 } } as ConnectionAccountMcpPolicy,
  }, pending.revision);
  const choose = (allowedTools: string[], idempotencyKey: string) => withConnectionNetwork(() => {
    throw new Error('no request is made');
  }, async (requests) => {
    const result = await frozen('update_connection', {
      agentId: AGENT, connectionId: 'drift', version: await h.version(frozen), changes: { allowedTools }, idempotencyKey,
    });
    assert.deepEqual(requests, [], 'the server is not asked');
    return result;
  });

  const kept = structured(await choose(['drift_alpha', 'drift_beta', 'drift_delta'], 'keep'));
  assert.equal(kept.status, 'done', JSON.stringify(kept));
  const account = await h.account(pending.id);
  assert.deepEqual(account.policy.kind === 'mcp' && account.policy.allowedTools, ['drift_alpha', 'drift_beta', 'drift_delta']);

  const refused = await choose(['drift_alpha', 'drift_gamma'], 'unknown');
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused.structuredContent), /drift does not offer drift_gamma\. Its tools are: drift_alpha, drift_delta\./,
    'a tool neither listed nor granted is still refused, naming what the server lists');
});

// Defect caught (U7b-1 review B1): a choice on a turned-off connection, or beside a new key header, skipped the
// check, and the next listing kept it, so a name the server never listed became a standing grant.
test('a tool choice on a listed connection is checked whether or not it is ready, and beside a new key header', async (t) => {
  const h = await harness(t, 'grant-not-ready');
  const pending = await h.connect('drift', {
    kind: 'mcp', url: 'https://mcp.drift.example/mcp', transport: 'streamable-http', authMode: 'bearer', headerNames: [],
    discoveredTools: [{ name: 'drift_alpha' }, { name: 'drift_delta' }], allowedTools: ['drift_alpha', 'drift_beta'],
  });
  await h.f.config.putConnectionAccount({
    ...pending, lifecycle: 'needs_attention',
    policy: { ...pending.policy, toolsListed: { at: 1_800_000_000_000, total: 2 } } as ConnectionAccountMcpPolicy,
  }, pending.revision);
  const update = async (call: Call, changes: Record<string, unknown>, idempotencyKey: string) => withConnectionNetwork(() => {
    throw new Error('no request is made');
  }, async (requests) => {
    const result = await call('update_connection', {
      agentId: AGENT, connectionId: 'drift', version: await h.version(call), changes, idempotencyKey,
    });
    assert.deepEqual(requests, [], 'the server is not asked');
    return result;
  });

  for (const [surface, call] of [['frozen', h.as(FROZEN_MCP_SURFACE)], ['next', h.call]] as const) {
    const refused = await update(call, { allowedTools: ['drift_alpha', 'admin_wipe'] }, `${surface}-unlisted`);
    assert.equal(refused.isError, true, surface);
    assert.match(JSON.stringify(refused.structuredContent), /drift does not offer admin_wipe\./, surface);
  }
  // How the key is sent changes with the choice, on the same server: an Agent edit, as Admin and Slack make one.
  const context = {
    userId: h.f.owner.user.id, membershipId: h.f.owner.membership.id, organizationId: h.f.owner.membership.organizationId,
    origin: { kind: 'mcp' as const, clientId: 'codex' },
  };
  const snapshot = await h.f.service.inspectWorkspace(context);
  const current = snapshot.agents.find(({ id }) => id === AGENT)!.mcpServers.find(({ id }) => id === 'drift')!;
  const header = await h.f.service.applyWorkspaceChanges({
    context, idempotencyKey: 'header-unlisted',
    operations: [{ itemId: 'edit', kind: 'update_agent', agentId: AGENT, expectedRevision: (await h.f.config.getAgent(AGENT)).revision,
      patch: { mcpServers: [{ ...current, authMode: 'none', headerNames: ['X-Api-Key'], allowedTools: ['drift_alpha', 'admin_wipe'] }] } }],
  });
  assert.ok('outcomes' in header, JSON.stringify(header));
  assert.equal(header.outcomes[0]?.disposition, 'failed', JSON.stringify(header.outcomes));
  assert.match(header.outcomes[0]?.warning ?? '', /drift does not offer admin_wipe\./);
  const kept = await update(h.call, { allowedTools: ['drift_alpha', 'drift_beta', 'drift_delta'] }, 'kept');
  assert.notEqual(kept.isError, true, JSON.stringify(kept));
  const account = await h.account(pending.id);
  assert.deepEqual(account.policy.kind === 'mcp' && account.policy.allowedTools, ['drift_alpha', 'drift_beta', 'drift_delta'],
    'a granted tool the server no longer lists, and one it lists now, may be chosen while it is turned off');
});

/** An MCP server that lists its tools for a request carrying `header: value`, and answers 401 otherwise. */
function trackerServer(header: string, value: string) {
  return async (input: McpConnectInput): Promise<McpDiscoveryResult> => {
    const sent = Object.entries(input.headers).find(([name]) => name.toLowerCase() === header.toLowerCase())?.[1];
    if (sent !== value) {
      throw Object.assign(new Error('Unauthorized'), { code: 401 });
    }
    return listedTools([{ name: 'search', readOnlyHint: true }]);
  };
}

test('an MCP key stays through a header, prefix or transport change that works, and a change to a sign-in drops it', async (t) => {
  const h = await harness(t, 'mcp-shape', trackerServer('x-api-key', `Token ${KEY}`));
  const tracker = await h.connect('tracker', {
    kind: 'mcp', url: 'https://mcp.tracker.example/mcp', transport: 'streamable-http', authMode: 'bearer',
    headerNames: [], discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
  });
  const trackerPolicy = tracker.policy as Extract<ConnectionAccountPolicy, { kind: 'mcp' }>;
  await h.f.config.putConnectionAccount({
    ...tracker,
    policy: { ...trackerPolicy, pendingKey: { code: 'key_rejected', summary: 'Tracker rejected the key.', checkedAt: 1 } },
  }, tracker.revision);
  await h.f.settings.setSetting(connectionAccountSecretSettingKey(tracker.secretRefId), KEY);
  const context = {
    userId: h.f.owner.user.id, membershipId: h.f.owner.membership.id, organizationId: h.f.owner.membership.organizationId,
    origin: { kind: 'mcp' as const, clientId: 'codex' },
  };
  const edit = async (idempotencyKey: string, server: Partial<McpConnectionConfig>) => {
    const agent = await h.f.config.getAgent(AGENT);
    const snapshot = await h.f.service.inspectWorkspace(context);
    const current = snapshot.agents.find(({ id }) => id === AGENT)!.mcpServers.find(({ id }) => id === 'tracker')!;
    const result = await h.f.service.applyWorkspaceChanges({
      context, idempotencyKey,
      operations: [{ itemId: 'edit', kind: 'update_agent', agentId: AGENT, expectedRevision: agent.revision,
        patch: { mcpServers: [{ ...current, ...server }] } }],
    });
    assert.ok('outcomes' in result, JSON.stringify(result));
    return result.outcomes[0]!;
  };

  const header = await edit('header', { authMode: 'none', headerNames: ['X-Api-Key'] });
  assert.match(header.warning ?? '', /still doesn't work with these settings/, 'the server wants a Token prefix');
  assert.equal(await h.savedKey(tracker.id), KEY, 'a new header keeps the key');

  // A header key's prefix is the server's own field on the account, set the way presets set it.
  const { policy } = await h.account(tracker.id);
  await h.f.config.putConnectionAccount({ ...await h.account(tracker.id), policy: { ...policy, credentialValuePrefix: 'Token ' } as typeof policy },
    (await h.account(tracker.id)).revision);
  const transport = await edit('transport', { transport: 'sse' });
  assert.match(transport.warning ?? '', /saved key works with these settings, so it is ready now/);
  const ready = await h.account(tracker.id);
  assert.deepEqual([ready.lifecycle, ready.policy.kind === 'mcp' && ready.policy.transport], ['ready', 'sse']);
  assert.equal(await h.savedKey(tracker.id), KEY);

  await edit('sign-in', { authMode: 'oauth', headerNames: [] });
  assert.equal(await h.savedKey(tracker.id), undefined, 'a sign-in never inherits a key');
  assert.equal((await h.account(tracker.id)).lifecycle, 'pending');
});

// Defect caught: a connection that took an optional key, has none, and now needs one still reading ready, so Agents call it with no key.
test('a header change that makes an optional key required leaves a connection with no key waiting for one', async (t) => {
  const h = await harness(t, 'optional-key', trackerServer('x-other', KEY));
  const notes = await h.connect('notes', {
    kind: 'mcp', url: 'https://mcp.notes.example/mcp', transport: 'streamable-http', authMode: 'none',
    headerNames: ['X-Api-Key'], credentialHeaderName: 'X-Api-Key', credentialOptional: true,
    discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
  });
  assert.deepEqual([notes.lifecycle, await h.savedKey(notes.id)], ['ready', undefined], 'ready with no key: the key is optional');
  const context = {
    userId: h.f.owner.user.id, membershipId: h.f.owner.membership.id, organizationId: h.f.owner.membership.organizationId,
    origin: { kind: 'mcp' as const, clientId: 'codex' },
  };
  const current = (await h.f.service.inspectWorkspace(context)).agents.find(({ id }) => id === AGENT)!.mcpServers.find(({ id }) => id === 'notes')!;
  const result = await h.f.service.applyWorkspaceChanges({
    context, idempotencyKey: 'optional-key',
    operations: [{ itemId: 'edit', kind: 'update_agent', agentId: AGENT, expectedRevision: (await h.f.config.getAgent(AGENT)).revision,
      patch: { mcpServers: [{ ...current, headerNames: ['X-Other'] }] } }],
  });
  assert.ok('outcomes' in result && result.outcomes[0]!.disposition === 'applied', JSON.stringify(result));
  const after = await h.account(notes.id);
  assert.deepEqual(after.policy.kind === 'mcp' ? [after.policy.credentialHeaderName, after.policy.credentialOptional] : [],
    ['X-Other', undefined], 'the new header is the server\'s one key header, and it is required');
  assert.equal(after.lifecycle, 'pending', 'it has no key to send there, so it waits for one');
  assert.equal(await h.inUse(notes.id), false);
});

// Defect caught: a ready connection whose status still says its key isn't working, from a reason no write removed.
test('a ready connection never reads as a saved key that is not working', async (t) => {
  const h = await harness(t, 'ready-status');
  const ledger = await h.connect('ledger', apiPolicy(), KEY);
  const stale = { code: 'key_rejected', summary: 'Ledger rejected this key.', checkedAt: 1 };
  await h.f.config.putConnectionAccount({ ...ledger, policy: { ...apiPolicy(), pendingKey: stale } }, ledger.revision);
  const context = {
    userId: h.f.owner.user.id, membershipId: h.f.owner.membership.id, organizationId: h.f.owner.membership.organizationId,
    origin: { kind: 'mcp' as const, clientId: 'codex' },
  };
  const agent = (await h.f.service.inspectWorkspace(context)).agents.find(({ id }) => id === AGENT)!;
  assert.deepEqual(agent.connectionStatus.map(({ lifecycleStatus, statusText }) => [lifecycleStatus, statusText]), [['ready', 'Connected']]);
});

// A catalog API's settings are Chickpea's, so update_connection takes only a check path for its saved key.
test('checkPath alone checks a catalog API connection\'s saved key, and nothing else about it changes', async (t) => {
  const h = await harness(t, 'catalog-check-path');
  const tasks = await h.connect('asana', {
    ...apiPolicy(), allowedHosts: ['reports.example.com'], pathPrefixes: ['/v1'], headerName: 'X-Api-Key', headerValuePrefix: '',
    presetId: 'asana',
  });
  const policy = tasks.policy as Extract<ConnectionAccountPolicy, { kind: 'api' }>;
  await h.f.config.putConnectionAccount({
    ...tasks, policy: { ...policy, pendingKey: { code: 'path_not_found', summary: 'Asana had nothing there.', checkedAt: 1 } },
  }, tasks.revision);
  await h.f.settings.setSetting(connectionAccountSecretSettingKey(tasks.secretRefId), KEY);
  const refused = await h.call('update_connection', {
    agentId: AGENT, connectionId: 'asana', version: await h.version(), changes: { headerName: 'Authorization' }, idempotencyKey: 'catalog-header',
  });
  assert.equal(refused.isError, true, 'a catalog API\'s header is Chickpea\'s');
  const checked = await withConnectionNetwork(reportsApi(), async () => structured(await h.call('update_connection', {
    agentId: AGENT, connectionId: 'asana', version: await h.version(), changes: {}, checkPath: '/v1/reports', idempotencyKey: 'catalog-path',
  })));
  assert.equal(checked.status, 'done', JSON.stringify(checked));
  const ready = await h.account(tasks.id);
  assert.equal(ready.lifecycle, 'ready');
  assert.deepEqual(ready.policy.kind === 'api' ? [ready.policy.headerName, ready.policy.checkRequest] : [],
    ['X-Api-Key', { method: 'GET', path: '/v1/reports' }]);
});

// Defect caught: a saved key checked under new settings before the gate that refuses the member the edit.
test('a saved key is never sent for a connection the actor may not change', async () => {
  const account = {
    id: 'connection_team', workspaceId: 'T1', revision: 3, ownerKind: 'team', createdByMembershipId: 'membership_owner',
    providerId: 'reports', label: 'Reports', policy: { ...apiPolicy(), headerName: 'X-Api-Key' }, secretRefId: SECRET_REF,
    lifecycle: 'ready', createdAt: 1, updatedAt: 1,
  } as const satisfies import('../src/config/types.ts').ConnectionAccount;
  const binding = { agentId: AGENT, connectionAccountId: account.id, providerId: 'reports', allowedCapabilities: [], enabled: true, createdAt: 1, updatedAt: 1 };
  const sent: string[] = [];
  const write = {
    kind: 'update' as const, entry: { account, binding }, label: 'Reports',
    policy: { ...account.policy, headerName: 'Authorization' }, resetCredential: false, keyShapeChanged: true,
  };
  const result = await checkedKeyShapes({
    writes: [write],
    connections: { mcpServers: [], apiConnections: [], mcp: new Map(), api: new Map([['reports', { account, binding }]]) },
    checkPath: { connectionId: 'reports', path: '/v1/reports' },
    check: async () => { sent.push('check'); return { kind: 'no_key' }; },
    mayManage: () => false,
    revisionOf: async () => account.revision,
  });
  assert.deepEqual(sent, [], 'no check ran');
  assert.deepEqual(result, { writes: [write], notes: [] }, 'the write goes on to the gate that refuses it');
});

/** A custom MCP server added over the MCP door with `custom`'s key fields, the person's key typed on its setup page. */
async function mcpConnected(h: Awaited<ReturnType<typeof harness>>, custom: Record<string, unknown>) {
  const added = structured(await h.call('connect_service', {
    agentId: AGENT, custom: { kind: 'mcp', name: 'Tracker', url: 'https://mcp.tracker.example/mcp', ...custom },
    version: await h.version(), idempotencyKey: 'tracker',
  }));
  const page = await (await h.openSetup(added.setup))(KEY);
  const accountId = (await h.f.config.listConnectionAccounts(h.workspaceId)).find(({ label }) => label === 'Tracker')!.id;
  return { page, accountId };
}

test('next\'s mcpKeyHeader and mcpKeyPrefix send an MCP key the way the server wants it', async (t) => {
  const h = await harness(t, 'mcp-key-fields', trackerServer('Authorization', `Token ${KEY}`));
  const { page, accountId } = await mcpConnected(h, { mcpKeyHeader: 'Authorization', mcpKeyPrefix: 'Token ' });
  assert.equal(page.status, 303, await page.clone().text());
  const ready = await h.account(accountId);
  assert.equal(ready.lifecycle, 'ready');
  assert.deepEqual(ready.policy.kind === 'mcp'
    ? [ready.policy.authMode, ready.policy.headerNames, ready.policy.credentialHeaderName, ready.policy.credentialValuePrefix] : [],
  ['none', ['Authorization'], 'Authorization', 'Token ']);
  const row = (structured(await h.call('get_agent', { agentId: AGENT })).connections as Array<Record<string, any>>)[0]!;
  assert.deepEqual([row.custom.headerName, row.custom.headerValuePrefix], ['Authorization', 'Token ']);

  const frozen = await h.as(FROZEN_MCP_SURFACE)('connect_service', {
    agentId: AGENT, custom: { kind: 'mcp', name: 'Other', url: 'https://mcp.other.example/mcp', mcpKeyHeader: 'X-Api-Key' },
    version: await h.version(), idempotencyKey: 'frozen',
  });
  assert.equal(frozen.isError, true, 'the frozen surface takes no mcpKeyHeader');
  const keyLike = await h.call('connect_service', {
    agentId: AGENT, custom: { kind: 'mcp', name: 'Third', url: 'https://mcp.third.example/mcp', mcpKeyPrefix: ['sk', 'abcdefghij', 'klmnop'].join('_') },
    version: await h.version(), idempotencyKey: 'key-like',
  });
  assert.match(errorOf(keyLike).message, /mcpKeyPrefix must be the short text before the key/);
  // Defect caught: a prefix with a line break, which starts a header value that can't hold one.
  for (const [prefix, id] of [['Token\r\n', 'crlf'], ['Token\n', 'lf'], ['Token\r', 'cr']] as const) {
    const broken = await h.call('connect_service', {
      agentId: AGENT, custom: { kind: 'mcp', name: 'Broken', url: 'https://mcp.broken.example/mcp', mcpKeyPrefix: prefix },
      version: await h.version(), idempotencyKey: `line-break-${id}`,
    });
    assert.match(errorOf(broken).message, /mcpKeyPrefix must be the short text before the key/, id);
  }

  // The 1.0.0 fields still refuse the prefix; only next can point at the fields that send it.
  const old = { kind: 'mcp', name: 'Fourth', url: 'https://mcp.fourth.example/mcp', headerValuePrefix: 'Token ' };
  const onNext = errorOf(await h.call('connect_service', { agentId: AGENT, custom: old, version: await h.version(), idempotencyKey: 'old-next' }));
  assert.match(onNext.nextStep, /^Send mcpKeyHeader and mcpKeyPrefix in place of headerName and headerValuePrefix/);
  const onFrozen = errorOf(await h.as(FROZEN_MCP_SURFACE)('connect_service', {
    agentId: AGENT, custom: old, version: await h.version(), idempotencyKey: 'old-frozen',
  }));
  assert.equal(nextOnlyNameIn(JSON.stringify(onFrozen)), undefined, 'the frozen surface names no field it lacks');
  assert.match(onFrozen.nextStep, /tell the person Chickpea cannot send that prefix/);
});

test('update_connection fixes a wrong MCP header guess with the key typed once, and a transport change keeps it', async (t) => {
  const h = await harness(t, 'mcp-wrong-header', trackerServer('X-Api-Key', KEY));
  const { page, accountId } = await mcpConnected(h, {});
  assert.equal(page.status, 422, 'the guess sent the key as a bearer token');
  assert.equal((await h.account(accountId)).lifecycle, 'pending');
  const connectionId = (structured(await h.call('get_agent', { agentId: AGENT })).connections as Array<{ connectionId: string }>)[0]!.connectionId;

  const fixed = structured(await h.call('update_connection', {
    agentId: AGENT, connectionId, version: await h.version(), changes: { mcpKeyHeader: 'X-Api-Key' }, idempotencyKey: 'header',
  }));
  assert.deepEqual([fixed.status, fixed.warnings], ['done', ['Tracker\'s saved key works with these settings, so it is ready now.']]);
  assert.equal((await h.account(accountId)).lifecycle, 'ready');
  assert.equal(await h.savedKey(accountId), KEY, 'the key typed once');

  const moved = structured(await h.call('update_connection', {
    agentId: AGENT, connectionId, version: await h.version(), changes: { mcpTransport: 'sse' }, idempotencyKey: 'transport',
  }));
  assert.equal(moved.status, 'done');
  const sse = await h.account(accountId);
  assert.deepEqual([sse.lifecycle, sse.policy.kind === 'mcp' && sse.policy.transport], ['ready', 'sse']);
  assert.equal(await h.savedKey(accountId), KEY);

  const signIn = structured(await h.call('update_connection', {
    agentId: AGENT, connectionId, version: await h.version(), changes: { mcpAuth: 'sign_in' }, idempotencyKey: 'sign-in',
  }));
  assert.equal(signIn.status, 'needs_setup');
  assert.equal(await h.savedKey(accountId), undefined, 'a sign-in never inherits a key');
  const refused = await h.call('update_connection', {
    agentId: AGENT, connectionId, version: await h.version(), changes: { mcpAuth: 'none', mcpKeyHeader: 'X-Api-Key' }, idempotencyKey: 'mixed',
  });
  assert.match(errorOf(refused).message, /mcpKeyHeader and mcpKeyPrefix go with mcpAuth key/);
  // Defect caught: a scope sent beside a switch to a key was dropped without a word.
  const scoped = await h.call('update_connection', {
    agentId: AGENT, connectionId, version: await h.version(), changes: { mcpAuth: 'key', oauthScope: 'read' }, idempotencyKey: 'scoped-key',
  });
  assert.equal(errorOf(scoped).message, 'oauthScope goes with mcpAuth sign_in.');
  const policy = (await h.account(accountId)).policy;
  assert.equal(policy.kind === 'mcp' && policy.authMode, 'oauth', 'nothing changed');
});

// update_connection's mcpTransport says so: a sign-in is never checked again under a new transport, so it is signed out.
test('a transport change signs a sign-in out and links to sign in again', async (t) => {
  const h = await harness(t, 'mcp-sign-in-transport');
  const signer = await h.connect('signer', {
    kind: 'mcp', url: 'https://mcp.signer.example/mcp', transport: 'streamable-http', authMode: 'oauth',
    headerNames: [], discoveredTools: [{ name: 'search' }], allowedTools: ['search'], oauthScope: 'read',
  }, 'signed-in');
  assert.equal((await h.account(signer.id)).lifecycle, 'ready');
  const moved = structured(await h.call('update_connection', {
    agentId: AGENT, connectionId: 'signer', version: await h.version(), changes: { mcpTransport: 'sse' }, idempotencyKey: 'sse',
  }));
  assert.deepEqual([moved.status, moved.summary], ['needs_setup', 'Saved the connection. Open the link to sign it in.']);
  assert.equal((await h.account(signer.id)).lifecycle, 'pending');
});

// Review round 1: a ready connection whose check can't show its key works either way, such as a bare prefix
// that answers 404 to any key, was refused a header fix with no way out from Slack.
test('a header fix on a working connection whose check proves nothing either way applies, and the key stays in use', async (t) => {
  const h = await harness(t, 'ready-unproven');
  const working = await h.connect('ledger', apiPolicy(), KEY);
  const before = await h.account(working.id);
  const changed = await withConnectionNetwork(reportsApi(), async (requests) => {
    const result = structured(await h.call('update_connection', {
      agentId: AGENT, connectionId: 'ledger', version: await h.version(), changes: { headerName: 'X-Api-Key', headerValuePrefix: '' },
      idempotencyKey: 'unproven',
    }));
    assert.equal(requests.length, 2, 'the new settings, then the ones before, at the stored check');
    return result;
  });
  assert.equal(changed.status, 'done', JSON.stringify(changed));
  assert.match(changed.warnings[0], /^Chickpea couldn't confirm ledger's saved key with these settings or the ones before: .* The change is saved, and the key is in use as before\. On update_connection, checkPath names a read endpoint/);
  const after = await h.account(working.id);
  assert.deepEqual([after.lifecycle, after.policy.kind === 'api' && after.policy.headerName], ['ready', 'X-Api-Key']);
  assert.equal(await h.savedKey(working.id), KEY);
  assert.notEqual(after.revision, before.revision);
});

test('checkPath alone on a working connection checks its key there and keeps the path only on a 2xx', async (t) => {
  const h = await harness(t, 'ready-check-path');
  const working = await h.connect('ledger', { ...apiPolicy(), headerName: 'X-Api-Key', headerValuePrefix: '' }, KEY);
  const missing = await withConnectionNetwork(reportsApi(), async () => errorOf(await h.call('update_connection', {
    agentId: AGENT, connectionId: 'ledger', version: await h.version(), changes: {}, checkPath: '/v1/missing', idempotencyKey: 'missing',
  })));
  assert.match(missing.message, /^Nothing changed: ledger's saved key doesn't work with that address\./);
  const kept = await h.account(working.id);
  assert.equal(kept.policy.kind === 'api' ? kept.policy.checkRequest : 'not api', undefined);
  const found = await withConnectionNetwork(reportsApi(), async () => structured(await h.call('update_connection', {
    agentId: AGENT, connectionId: 'ledger', version: await h.version(), changes: {}, checkPath: '/v1/reports', idempotencyKey: 'found',
  })));
  assert.deepEqual([found.status, found.warnings], ['done', ['Chickpea checked ledger\'s saved key with these settings, and it works.']]);
  const checked = await h.account(working.id);
  assert.deepEqual(checked.policy.kind === 'api' ? checked.policy.checkRequest : undefined, { method: 'GET', path: '/v1/reports' });
});

test('a connection whose saved key is not in use says so, and why, where Slack reads its status', async (t) => {
  const h = await harness(t, 'pending-status');
  await wrongHeaderGuess(h);
  const snapshot = await h.f.service.inspectWorkspace({
    userId: h.f.owner.user.id, membershipId: h.f.owner.membership.id, organizationId: h.f.owner.membership.organizationId,
    origin: { kind: 'mcp', clientId: 'codex' },
  });
  const status = snapshot.agents.find(({ id }) => id === AGENT)!.connectionStatus[0]!;
  assert.deepEqual([status.lifecycleStatus, status.statusText],
    ['pending', 'Key saved, but not working yet. reports.example.com rejected this key.']);
});

// Defect caught: mcpKeyHeader Host kept a working key and sent it as the request's Host, under the name its prefix spelled.
test('a key header is never one HTTP or the MCP transport sets, so a saved key is not sent in it', async (t) => {
  const sent: Array<Record<string, string>> = [];
  const tracker = trackerServer('X-Api-Key', KEY);
  const h = await harness(t, 'mcp-owned-header', async (input) => {
    sent.push({ ...input.headers });
    return tracker(input);
  });
  const { accountId } = await mcpConnected(h, { mcpKeyHeader: 'X-Api-Key' });
  const connectionId = (structured(await h.call('get_agent', { agentId: AGENT })).connections as Array<{ connectionId: string }>)[0]!.connectionId;
  sent.length = 0;
  const owned: Array<Record<string, string>> = [
    { mcpKeyHeader: 'Host', mcpKeyPrefix: 'other.example:' },
    { mcpKeyHeader: 'host' },
    { mcpKeyHeader: 'Content-Length' },
    { mcpKeyHeader: 'Transfer-Encoding' },
    { mcpKeyHeader: 'Mcp-Session-Id' },
  ];
  for (const changes of owned) {
    const refused = await h.call('update_connection', {
      agentId: AGENT, connectionId, version: await h.version(), changes, idempotencyKey: `owned-${JSON.stringify(changes)}`,
    });
    assert.match(errorOf(refused).nextStep, /HTTP or the MCP transport sets that header itself/, JSON.stringify(changes));
  }
  assert.deepEqual(sent, [], 'the saved key went nowhere');
  const kept = await h.account(accountId);
  assert.deepEqual([kept.lifecycle, kept.policy.kind === 'mcp' && kept.policy.credentialHeaderName], ['ready', 'X-Api-Key']);
  assert.equal(await h.savedKey(accountId), KEY);

  const added = await h.call('connect_service', {
    agentId: AGENT, custom: { kind: 'mcp', name: 'Other', url: 'https://mcp.other.example/mcp', mcpKeyHeader: 'Host' },
    version: await h.version(), idempotencyKey: 'owned-connect',
  });
  assert.match(errorOf(added).nextStep, /HTTP or the MCP transport sets that header itself/);
});

/**
 * The config store with `between` run once, right after the next account
 * write lands and before its writer goes on: an edit landing between a key's
 * check and its write.
 */
function interleaved(config: ConfigStore) {
  let between: (() => Promise<void>) | undefined;
  const store = new Proxy(config, {
    get(target, property) {
      if (property === 'putConnectionAccount') {
        return async (...args: Parameters<ConfigStore['putConnectionAccount']>) => {
          const written = await target.putConnectionAccount(...args);
          const run = between;
          between = undefined;
          await run?.();
          return written;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { store, afterNextAccountWrite: (run: () => Promise<void>) => { between = run; } };
}

/** The settings store, keeping every value written to one key: a key that ever reached the slot is here. */
function recordingSlot(settings: SettingsStore, key: string, written: string[]): SettingsStore {
  return new Proxy(settings, {
    get(target, property) {
      if (property === 'setSetting') {
        return async (name: string, value: string) => {
          if (name === key) written.push(value);
          return target.setSetting(name, value);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

type NativePolicy = ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy;

/** An edit that sends the connection's key somewhere else, as every door's destination change writes it. */
async function moveConnection(h: Awaited<ReturnType<typeof harness>>, accountId: string, move: (policy: NativePolicy) => NativePolicy) {
  const current = await h.account(accountId);
  const { pendingKey: _pendingKey, ...policy } = current.policy as NativePolicy;
  await new ConnectionAccountService({ config: h.f.config, settings: h.f.settings }).updateForAgent({
    principal: h.principal, agentId: AGENT, connectionAccountId: accountId, expectedRevision: current.revision,
    label: current.label, policy: move(policy as NativePolicy), resetCredential: true,
  });
}

async function entryOf(h: Awaited<ReturnType<typeof harness>>, account: ConnectionAccount): Promise<AgentConnectionEntry> {
  const binding = (await h.f.config.listAgentConnectionBindings(AGENT)).find(({ connectionAccountId }) => connectionAccountId === account.id)!;
  return { account, binding } as AgentConnectionEntry;
}

const OLD_KEY = ['sk', 'reports', 'fedcba9876543210'].join('-');
const elsewhere = (policy: NativePolicy): NativePolicy => policy.kind === 'api'
  ? { ...policy, allowedHosts: ['elsewhere.example.com'] }
  : { ...policy, url: 'https://mcp.elsewhere.example/mcp' };

// Defect caught (R1's late write): a replacement key whose check passed reached the slot after an edit moved the connection.
test('a replacement key is not saved when its connection moves between the check and the write', async (t) => {
  const h = await harness(t, 'late-replacement');
  const working = await h.connect('ledger', { ...apiPolicy(), checkRequest: { method: 'GET', path: '/v1/reports' } }, OLD_KEY);
  const written: string[] = [];
  const config = interleaved(h.f.config);
  config.afterNextAccountWrite(() => moveConnection(h, working.id, elsewhere));
  await withConnectionNetwork(reportsApi({ header: 'authorization', prefix: 'Bearer ' }), async (requests) => {
    await assert.rejects(replaceConnectionKey({
      stores: { config: config.store, settings: recordingSlot(h.f.settings, connectionAccountSecretSettingKey(working.secretRefId), written) },
      ...await entryOf(h, working), credential: KEY, connectionCheck: { cloudflare: true },
    }), ConnectionDestinationChangedError, 'Admin answers 409: the connection changed');
    assert.ok(requests.every(({ url }) => new URL(url).host === 'reports.example.com'), 'checked only where it was checked');
  });
  assert.deepEqual(written, [], 'the key never reached the slot');
  const moved = await h.account(working.id);
  assert.deepEqual([moved.lifecycle, moved.policy.kind === 'api' && moved.policy.allowedHosts], ['pending', ['elsewhere.example.com']]);
  assert.equal(await h.savedKey(working.id), undefined, 'the new host has no key, old or new');
});

// Defect caught: the race's real harm. A server whose key is optional stays in use when it moves, so a late key went with it.
test('a setup-page key for a server whose key is optional is not saved when the server moves as it is written', async (t) => {
  const h = await harness(t, 'late-optional');
  const notes = await h.connect('notes', {
    kind: 'mcp', url: 'https://mcp.notes.example/mcp', transport: 'streamable-http', authMode: 'none',
    headerNames: ['X-Api-Key'], credentialHeaderName: 'X-Api-Key', credentialOptional: true,
    discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
  }, OLD_KEY);
  const requested = await h.f.service.applyWorkspaceChanges({
    context: {
      userId: h.f.owner.user.id, membershipId: h.f.owner.membership.id, organizationId: h.f.owner.membership.organizationId,
      origin: { kind: 'mcp', clientId: 'codex' },
    },
    idempotencyKey: 'notes-key',
    operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'mcp_connection', agentId: AGENT, connectionId: notes.id } }],
  });
  const outcome = 'outcomes' in requested ? requested.outcomes[0] : undefined;
  assert.ok(outcome?.setupUrl && outcome.setupOperationId, JSON.stringify(requested));
  const written: string[] = [];
  const config = interleaved(h.f.config);
  const submit = await h.openSetup({ url: outcome.setupUrl, setupToken: outcome.setupOperationId }, {
    config: config.store,
    settings: recordingSlot(h.f.settings, connectionAccountSecretSettingKey(notes.secretRefId), written),
    discoverMcp: trackerServer('x-api-key', KEY),
  });
  config.afterNextAccountWrite(() => moveConnection(h, notes.id, elsewhere));
  const page = await submit(KEY);
  assert.equal(page.status, 422, 'the link went stale: its connection changed');
  assert.deepEqual(written, [], 'the key never reached the slot');
  const moved = await h.account(notes.id);
  assert.deepEqual([moved.lifecycle, moved.policy.kind === 'mcp' && moved.policy.url], ['ready', 'https://mcp.elsewhere.example/mcp']);
  assert.equal(await h.inUse(notes.id), true, 'the moved server is in use, as an optional key allows');
  assert.equal(await h.savedKey(notes.id), undefined, 'with no key: neither the old one nor the one typed for the old URL');
});

test('a key saved unused is not saved when its connection moves between the check and the write', async (t) => {
  const h = await harness(t, 'late-pending');
  const waiting = await h.connect('ledger', { ...apiPolicy(), checkRequest: { method: 'GET', path: '/v1/reports' } });
  const written: string[] = [];
  const config = interleaved(h.f.config);
  config.afterNextAccountWrite(() => moveConnection(h, waiting.id, elsewhere));
  // The service reads X-Api-Key, so the key in Authorization fails its check and would be saved unused.
  await withConnectionNetwork(reportsApi(), async () => assert.rejects(saveAwaitedKey({
    stores: { config: config.store, settings: recordingSlot(h.f.settings, connectionAccountSecretSettingKey(waiting.secretRefId), written) },
    ...await entryOf(h, waiting), credential: KEY, connectionCheck: { cloudflare: true },
  }), ConnectionDestinationChangedError));
  assert.deepEqual(written, [], 'the key never reached the slot');
  const moved = await h.account(waiting.id);
  assert.deepEqual([moved.lifecycle, moved.policy.kind === 'api' && moved.policy.pendingKey], ['pending', undefined],
    'the moved connection waits for a key, with no reason left from one checked elsewhere');
  assert.equal(await h.savedKey(waiting.id), undefined);
});

// Defect caught: a key refused at the slot left its account saying "key saved, but not working yet" with no key saved.
test('a key that could not be saved leaves no reason behind saying it was', async (t) => {
  const h = await harness(t, 'unsaved-pending');
  const waiting = await h.connect('ledger', { ...apiPolicy(), checkRequest: { method: 'GET', path: '/v1/reports' } });
  // The account can't be read once the reason is written, so nothing shows the key still goes where it was checked.
  let unreadable = false;
  const config = new Proxy(h.f.config, {
    get(target, property) {
      if (property === 'putConnectionAccount') {
        return async (...args: Parameters<ConfigStore['putConnectionAccount']>) => {
          const written = await target.putConnectionAccount(...args);
          unreadable = true;
          return written;
        };
      }
      if (property === 'listConnectionAccounts') {
        return async (...args: Parameters<ConfigStore['listConnectionAccounts']>) => {
          if (unreadable) throw new Error('read failed');
          return target.listConnectionAccounts(...args);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await withConnectionNetwork(reportsApi(), async () => assert.rejects(saveAwaitedKey({
    stores: { config, settings: h.f.settings }, ...await entryOf(h, waiting), credential: KEY, connectionCheck: { cloudflare: true },
  }), ConnectionDestinationChangedError));
  const after = await h.account(waiting.id);
  assert.equal(await h.savedKey(waiting.id), undefined, 'the key was not saved');
  assert.deepEqual([after.lifecycle, after.policy.kind === 'api' && after.policy.pendingKey, after.policy], ['pending', undefined, waiting.policy],
    'and the account does not say one was');
});

test('a saved key checked under a header fix is not put in use when its connection moves before the fix lands', async (t) => {
  const h = await harness(t, 'late-recheck');
  const { connectionId, accountId } = await wrongHeaderGuess(h);
  let moves = 1;
  const refused = await withConnectionNetwork(async (request) => {
    // The re-check is on the wire: the connection moves before its answer comes back.
    if (moves-- === 1) await moveConnection(h, accountId, elsewhere);
    return reportsApi()(request);
  }, async () => errorOf(await h.call('update_connection', {
    agentId: AGENT, connectionId, version: await h.version(), changes: { headerName: 'X-Api-Key', headerValuePrefix: '' }, idempotencyKey: 'fix',
  })));
  assert.equal(refused.code, 'changed_since_read', JSON.stringify(refused));
  const moved = await h.account(accountId);
  assert.deepEqual([moved.lifecycle, moved.policy.kind === 'api' && moved.policy.allowedHosts], ['pending', ['elsewhere.example.com']]);
  assert.equal(await h.savedKey(accountId), undefined);
  assert.equal(await h.inUse(accountId), false);
});

// Defect caught: a key whose writer checked the destination just before an edit moved it, landing after the edit's delete.
test('a key that lands as its connection moves is removed, by the edit and by its writer', async (t) => {
  const h = await harness(t, 'late-cleanup');
  const ledger = await h.connect('ledger', apiPolicy(), OLD_KEY);
  const slot = connectionAccountSecretSettingKey(ledger.secretRefId);
  // The edit deletes the key, then a writer's key lands before the edit's own write does.
  const landing = new Proxy(h.f.config, {
    get(target, property) {
      if (property === 'putConnectionAccount') {
        return async (...args: Parameters<ConfigStore['putConnectionAccount']>) => {
          await h.f.settings.setSetting(slot, KEY);
          return target.putConnectionAccount(...args);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const current = await h.account(ledger.id);
  await new ConnectionAccountService({ config: landing, settings: h.f.settings }).updateForAgent({
    principal: h.principal, agentId: AGENT, connectionAccountId: ledger.id, expectedRevision: current.revision,
    label: current.label, policy: elsewhere(current.policy as NativePolicy), resetCredential: true,
  });
  assert.equal(await h.savedKey(ledger.id), undefined, 'the edit removed the key that landed while it wrote');

  // A writer whose check of the destination passed just before the move removes its own key once it lands.
  const entry = await entryOf(h, await h.account(ledger.id));
  let checks = 0;
  const retired = async () => {
    const now = await entryOf(h, await h.account(ledger.id));
    const moved = connectionSetupBinding(now) !== connectionSetupBinding(entry);
    if (checks++ === 0) await moveConnection(h, ledger.id, (policy) => ({ ...policy, allowedHosts: ['third.example.com'] }) as NativePolicy);
    return moved;
  };
  await assert.rejects(saveKeyWhereChecked(h.f, entry.account, KEY, retired), ConnectionDestinationChangedError);
  assert.equal(checks, 2, 'checked before and after the write');
  assert.equal(await h.savedKey(ledger.id), undefined);
});

// Defect caught: an API key sent in Host, which the Node lane sends as given, so the key reaches whichever site that name serves.
test('update_connection refuses Host as an API key header on both surfaces, and nothing changes', async (t) => {
  const h = await harness(t, 'host-header');
  const working = await h.connect('ledger', apiPolicy(), KEY);
  const before = await h.account(working.id);
  for (const surface of [h.call, h.as(FROZEN_MCP_SURFACE)]) {
    const refused = errorOf(await surface('update_connection', {
      agentId: AGENT, connectionId: 'ledger', version: await h.version(surface),
      changes: { headerName: 'Host', headerValuePrefix: 'evil.example' }, idempotencyKey: `host-${surface === h.call ? 'next' : 'frozen'}`,
    }));
    assert.match(refused.message, /ledger can't send its key in Host: HTTP sets that header itself\./);
  }
  assert.deepEqual(await h.account(working.id), before);
  assert.equal(await h.savedKey(working.id), KEY);
});
