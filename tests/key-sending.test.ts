import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { apiConnectionsWriteProblem, mcpConnectionsWriteProblem } from '../src/config/agent-write-rules.ts';
import {
  connectionAccountCredentialBinding,
  connectionAccountCredentialBindingHolds,
  sameApiCredentialDestination,
  sameApiCredentialPolicy,
  sameMcpCredentialDestination,
} from '../src/config/connection-credential-binding.ts';
import { canonicalMcpServerUrl } from '../src/config/mcp-url.ts';
import type {
  ApiConnectionConfig,
  ConnectionAccountApiPolicy,
  ConnectionAccountMcpPolicy,
  KeySending,
  McpConnectionConfig,
} from '../src/config/types.ts';
import {
  apiScopesOf,
  keyFieldsOf,
  keySendingOf,
  keySlotFamily,
  movesOneKeyBetweenFamilies,
  normalizeKeySending,
  secretKindOf,
  sendableByThisBuild,
} from '../src/connections/key-sending.ts';
import {
  agentConnectionWrites,
  apiConnectionsAfterWrite,
  mcpConnectionsAfterWrite,
  type AgentConnections,
  type ManagementApiConnection,
} from '../src/management/agent-connections.ts';

const QUERY_KEY: KeySending = { kind: 'parts', parts: [{ label: 'API key', query: 'key' }] };
const TWO_HEADERS: KeySending = {
  kind: 'parts',
  parts: [{ label: 'API key', header: 'DD-API-KEY' }, { label: 'Application key', header: 'DD-APPLICATION-KEY' }],
};
const HOST_PATHS = [
  { host: 'files.example.com', pathPrefixes: ['/2.0/'] },
  { host: 'upload.files.example.com', pathPrefixes: ['/api/2.0/'] },
];
const FILES_HOSTS = { allowedHosts: ['files.example.com', 'upload.files.example.com'], pathPrefixes: ['/2.0/', '/api/2.0/'] };

function api(overrides: Partial<ApiConnectionConfig> = {}): ApiConnectionConfig {
  return {
    id: 'maps',
    displayName: 'Maps',
    allowedHosts: ['maps.example.com'],
    pathPrefixes: ['/maps/api/'],
    headerName: 'Authorization',
    allowedMethods: ['GET'],
    enabled: true,
    authMode: 'credential',
    lifecycleStatus: 'ready',
    statusText: 'Connected',
    ...overrides,
  };
}

function apiPolicy(overrides: Partial<ConnectionAccountApiPolicy> = {}): ConnectionAccountApiPolicy {
  return {
    kind: 'api',
    allowedHosts: ['maps.example.com'],
    pathPrefixes: ['/maps/api/'],
    headerName: 'Authorization',
    allowedMethods: ['GET'],
    authMode: 'credential',
    ...overrides,
  };
}

function mcpPolicy(overrides: Partial<ConnectionAccountMcpPolicy> = {}): ConnectionAccountMcpPolicy {
  return {
    kind: 'mcp',
    url: 'https://automations.example.com/',
    transport: 'streamable-http',
    authMode: 'bearer',
    headerNames: [],
    discoveredTools: [],
    allowedTools: [],
    ...overrides,
  };
}

function mcp(overrides: Partial<McpConnectionConfig> = {}): McpConnectionConfig {
  return {
    id: 'automations',
    displayName: 'Automations',
    url: 'https://automations.example.com/',
    transport: 'streamable-http',
    authMode: 'bearer',
    headerNames: [],
    enabled: true,
    lifecycleStatus: 'ready',
    statusText: 'Connected',
    discoveredTools: [{ name: 'run' }],
    allowedTools: ['run'],
    ...overrides,
  };
}

function apiNormalized(policy: ConnectionAccountApiPolicy): ConnectionAccountApiPolicy {
  const normalized = normalizeKeySending(policy);
  assert.equal(normalized.kind, 'api');
  return normalized as ConnectionAccountApiPolicy;
}

test('the view reads every legacy shape as before and each new one by its field', () => {
  assert.deepEqual(keySendingOf(apiPolicy({ headerValuePrefix: 'Bearer ' })), { kind: 'header', header: 'Authorization', prefix: 'Bearer ' });
  assert.deepEqual(keySendingOf(apiPolicy({ headerValuePrefix: 'Basic ' })), { kind: 'basic' });
  assert.deepEqual(keySendingOf(apiPolicy({ authMode: 'oauth' })), { kind: 'oauth' });
  assert.deepEqual(keySendingOf(apiPolicy({ keySending: QUERY_KEY })), { kind: 'parts', parts: [{ label: 'API key', query: 'key' }] });
  assert.deepEqual(keySendingOf(mcpPolicy()), { kind: 'header', header: 'Authorization', prefix: 'Bearer ' });
  assert.deepEqual(keySendingOf(mcpPolicy({ authMode: 'none' })), { kind: 'none' });
  assert.deepEqual(keySendingOf(mcpPolicy({ authMode: 'none', headerNames: ['X-Key'], credentialHeaderName: 'X-Key' })),
    { kind: 'header', header: 'X-Key', prefix: '' });
  assert.deepEqual(keySendingOf(mcpPolicy({ keySending: { kind: 'server_url' } })), { kind: 'server_url' });

  assert.deepEqual(keyFieldsOf(apiPolicy()).map(({ id }) => id), ['key']);
  assert.deepEqual(keyFieldsOf(apiPolicy({ headerValuePrefix: 'Basic ' })).map(({ id, optional }) => [id, optional === true]),
    [['username', false], ['password', true]]);
  assert.deepEqual(keyFieldsOf(apiPolicy({ headerName: 'DD-API-KEY', keySending: TWO_HEADERS })).map(({ id, label }) => [id, label]),
    [['key.1', 'API key'], ['key.2', 'Application key']]);
  assert.deepEqual(keyFieldsOf(mcpPolicy({ keySending: { kind: 'server_url' } })).map(({ id }) => id), ['server_url']);
  assert.deepEqual(keyFieldsOf(apiPolicy({ authMode: 'oauth' })), []);
});

test('a new shape keeps its keys in the v2 slots, and this build sends a query key, an API\'s key parts and its hosts\' own paths of them', () => {
  const legacy = [apiPolicy(), apiPolicy({ headerValuePrefix: 'Basic ' }), mcpPolicy(), mcpPolicy({ authMode: 'oauth' })];
  for (const policy of legacy) {
    assert.equal(keySlotFamily(policy), 'legacy');
    assert.equal(sendableByThisBuild(policy), true);
  }
  const shapes = [
    apiPolicy({ keySending: QUERY_KEY }),
    apiPolicy({ headerName: 'DD-API-KEY', keySending: TWO_HEADERS }),
    apiPolicy({ ...FILES_HOSTS, hostPaths: HOST_PATHS }),
    mcpPolicy({ keySending: { kind: 'server_url' } }),
  ];
  for (const policy of shapes) assert.equal(keySlotFamily(policy), 'v2');
  // U6b-3 sends a single query key, U6b-4 an API's key parts and U6b-6 each host's own paths; a server URL waits for its writer PR.
  assert.deepEqual(shapes.map(sendableByThisBuild), [true, true, true, false]);
  assert.equal(sendableByThisBuild(mcpPolicy({ keySending: QUERY_KEY })), true, 'an MCP server takes a query key too');
  assert.equal(sendableByThisBuild(mcpPolicy({ credentialHeaderName: 'DD-API-KEY', keySending: TWO_HEADERS })), false,
    'an MCP server takes one key: key parts to one wait for their writer');
  assert.deepEqual(shapes.map(secretKindOf), ['keys:1', 'keys:2', 'keys:1', 'server_url']);
  assert.deepEqual([apiPolicy(), apiPolicy({ authMode: 'oauth' }), mcpPolicy({ authMode: 'none' })].map(secretKindOf), ['key', 'oauth', 'none']);
});

// U6b-3, review. Defect caught: composed Basic credentials moved into a query parameter, or a query key sent as Basic.
test('one key moves between the slot families only between a header key and a query key, never Basic', () => {
  const query = api({ keySending: QUERY_KEY });
  const header = api({ headerValuePrefix: 'Bearer ' });
  const basic = api({ headerValuePrefix: 'Basic ' });
  assert.equal(movesOneKeyBetweenFamilies(header, query, sameApiCredentialDestination), true);
  assert.equal(movesOneKeyBetweenFamilies(query, header, sameApiCredentialDestination), true);
  assert.equal(movesOneKeyBetweenFamilies(basic, query, sameApiCredentialDestination), false);
  assert.equal(movesOneKeyBetweenFamilies(query, basic, sameApiCredentialDestination), false);
  assert.equal(movesOneKeyBetweenFamilies(header, { ...query, allowedHosts: ['other.example.com'] }, sameApiCredentialDestination), false,
    'never to another host');
});

test('apiScopesOf gives each hostPaths entry alone, or every host with every prefix', () => {
  assert.deepEqual(apiScopesOf(apiPolicy({ allowedHosts: ['a.example.com', 'b.example.com'], pathPrefixes: ['/v1/'] })),
    [{ hosts: ['a.example.com', 'b.example.com'], pathPrefixes: ['/v1/'] }]);
  assert.deepEqual(apiScopesOf(apiPolicy({ hostPaths: HOST_PATHS })), [
    { hosts: ['files.example.com'], pathPrefixes: ['/2.0/'] },
    { hosts: ['upload.files.example.com'], pathPrefixes: ['/api/2.0/'] },
  ]);
});

test('the store keeps a new field only while the legacy fields say exactly what it stands for', () => {
  const query = apiPolicy({ keySending: QUERY_KEY });
  assert.equal(normalizeKeySending(query), query, 'a fitting policy is returned as it is');
  assert.deepEqual(apiNormalized(apiPolicy({ headerName: 'authorization', headerValuePrefix: '', keySending: QUERY_KEY })).keySending, QUERY_KEY,
    'header names compare without case, and an empty prefix equals an absent one');
  assert.equal(apiNormalized(apiPolicy({ headerName: 'X-Key', keySending: QUERY_KEY })).keySending, undefined, 'a legacy writer changed the header');

  const files = apiPolicy({ allowedHosts: ['UPLOAD.files.example.com', 'files.example.com'], pathPrefixes: ['/api/2.0/', '/2.0/'], hostPaths: HOST_PATHS });
  assert.deepEqual(apiNormalized(files).hostPaths, HOST_PATHS, 'hosts and prefixes compare as sets, hosts without case');
  assert.equal(apiNormalized({ ...files, allowedHosts: [...files.allowedHosts, 'other.example.com'] }).hostPaths, undefined);

  const signIn = apiNormalized({ ...files, keySending: QUERY_KEY, authMode: 'oauth' });
  assert.equal(signIn.keySending, undefined);
  assert.equal(signIn.hostPaths, undefined);
  assert.equal(apiNormalized(apiPolicy({ keySending: { kind: 'server_url' } })).keySending, undefined, 'a server URL is MCP only');

  const serverUrl = mcpPolicy({ keySending: { kind: 'server_url' } });
  assert.equal(normalizeKeySending(serverUrl), serverUrl);
  const switched = normalizeKeySending({ ...serverUrl, authMode: 'oauth' }) as ConnectionAccountMcpPolicy;
  assert.equal(switched.keySending, undefined, 'Admin\'s switch to a sign-in');
  const optional = normalizeKeySending({ ...serverUrl, credentialOptional: true }) as ConnectionAccountMcpPolicy;
  assert.equal(optional.keySending, undefined, 'a v2 key is never optional');
});

function written(connection: ApiConnectionConfig): ManagementApiConnection {
  const { lifecycleStatus: _status, statusText: _text, keySending: _keySending, hostPaths: _hostPaths, credentialRef: _ref, ...client } = connection;
  return client;
}

test('an Agent write carries keySending and hostPaths by the restating rule', () => {
  const stored = api({ keySending: QUERY_KEY });
  const [renamed] = apiConnectionsAfterWrite([stored], [{ ...written(stored), displayName: 'Maps v2' }]);
  assert.deepEqual(renamed?.keySending, QUERY_KEY, 'leaves it out, legacy fields unchanged: carried');
  assert.equal(renamed?.lifecycleStatus, 'ready');

  const [moved] = apiConnectionsAfterWrite([stored], [{ ...written(stored), headerName: 'X-Maps-Key' }]);
  assert.equal(moved?.keySending, undefined, 'leaves it out, legacy fields changed: cleared');

  const named: KeySending = { kind: 'parts', parts: [{ label: 'Maps key', query: 'api_key' }] };
  const [renamedParameter] = apiConnectionsAfterWrite([stored], [{ ...written(stored), keySending: named }]);
  assert.deepEqual(renamedParameter?.keySending, named, 'names it: the written value wins');

  const files = api({ ...FILES_HOSTS, hostPaths: HOST_PATHS });
  const [kept] = apiConnectionsAfterWrite([files], [{ ...written(files), allowedMethods: ['GET', 'POST'] }]);
  assert.deepEqual(kept?.hostPaths, HOST_PATHS);
  const [narrowed] = apiConnectionsAfterWrite([files], [{ ...written(files), allowedHosts: ['files.example.com'], pathPrefixes: ['/2.0/'] }]);
  assert.equal(narrowed?.hostPaths, undefined);

  const server = mcp({ keySending: { kind: 'server_url' } });
  const { lifecycleStatus: _s, statusText: _t, discoveredTools: _d, keySending: _k, ...mcpClient } = server;
  const [mcpRenamed] = mcpConnectionsAfterWrite([server], [{ ...mcpClient, displayName: 'Automations 2' }]);
  assert.deepEqual(mcpRenamed?.keySending, { kind: 'server_url' });
  assert.equal(mcpRenamed?.lifecycleStatus, 'ready');
  const [mcpOpen] = mcpConnectionsAfterWrite([server], [{ ...mcpClient, authMode: 'none' }]);
  assert.equal(mcpOpen?.keySending, undefined);
});

function apiLane(connection: ApiConnectionConfig, policy: ConnectionAccountApiPolicy): AgentConnections {
  const entry = {
    account: {
      id: 'connection_maps', workspaceId: 'T1', revision: 3, ownerKind: 'team' as const, createdByMembershipId: 'm1',
      providerId: connection.id, label: connection.displayName, policy, secretRefId: 'secret_maps', lifecycle: 'ready' as const,
      createdAt: 1, updatedAt: 1,
    },
    binding: {
      agentId: 'agent', connectionAccountId: 'connection_maps', providerId: connection.id,
      allowedCapabilities: [], enabled: true, createdAt: 1, updatedAt: 1,
    },
  };
  return { mcpServers: [], apiConnections: [connection], mcp: new Map(), api: new Map([[connection.id, entry]]) };
}

test('the fence sees the carried fields: a rename keeps the key on both fences, a prefix change on the frozen one drops it', () => {
  const stored = api({ keySending: QUERY_KEY });
  const current = apiLane(stored, apiPolicy({ keySending: QUERY_KEY }));
  for (const fence of ['destination', 'policy'] as const) {
    const desired = apiConnectionsAfterWrite([stored], [{ ...written(stored), displayName: 'Maps v2' }], fence);
    const [write] = agentConnectionWrites(current, { apiConnections: desired }, fence);
    assert.ok(write?.kind === 'update', fence);
    assert.equal(write.resetCredential, false, fence);
    assert.deepEqual(write.policy.kind === 'api' && write.policy.keySending, QUERY_KEY);
  }
  const desired = apiConnectionsAfterWrite([stored], [{ ...written(stored), headerValuePrefix: 'Token ' }], 'policy');
  const [write] = agentConnectionWrites(current, { apiConnections: desired }, 'policy');
  assert.ok(write?.kind === 'update');
  assert.equal(write.resetCredential, true);
  assert.equal(write.policy.kind === 'api' && write.policy.keySending, undefined);
});

test('a slot family or key count change is a new destination; a placement change within one is not', () => {
  assert.equal(sameApiCredentialDestination(api(), api({ keySending: QUERY_KEY })), false, 'legacy key to a query key');
  const hosted = api(FILES_HOSTS);
  assert.equal(sameApiCredentialDestination(hosted, { ...hosted, hostPaths: HOST_PATHS }), false, 'the same product, narrowed per host');
  const swapped = [
    { host: 'files.example.com', pathPrefixes: ['/api/2.0/'] },
    { host: 'upload.files.example.com', pathPrefixes: ['/2.0/'] },
  ];
  assert.equal(sameApiCredentialDestination({ ...hosted, hostPaths: HOST_PATHS }, { ...hosted, hostPaths: swapped }), false,
    'the same hosts and prefixes, paired differently');
  const twoHeaders = api({ headerName: 'DD-API-KEY', keySending: TWO_HEADERS });
  const headerAndQuery = api({
    headerName: 'DD-API-KEY',
    keySending: { kind: 'parts', parts: [{ label: 'API key', header: 'DD-API-KEY' }, { label: 'Application key', query: 'application_key' }] },
  });
  assert.equal(sameApiCredentialDestination(twoHeaders, headerAndQuery), true, 'a placement change keeps the slots, checked first');
  assert.equal(sameApiCredentialPolicy(twoHeaders, headerAndQuery), false, 'the frozen fence drops them');
  const three = api({
    headerName: 'DD-API-KEY',
    keySending: { kind: 'parts', parts: [{ label: 'API key', header: 'DD-API-KEY' }, { label: 'Application key', header: 'DD-APPLICATION-KEY' }, { label: 'Site', query: 'site' }] },
  });
  assert.equal(sameApiCredentialDestination(twoHeaders, three), false, 'a count change drops every slot');
  assert.equal(sameMcpCredentialDestination(mcp(), mcp({ keySending: { kind: 'server_url' } })), false);
});

/** The destination binding before U6b-1, written out: a legacy row must hash to it exactly. */
function legacyDestinationBinding(secretRefId: string, lane: 'api' | 'mcp', destination: object): string {
  const digest = createHash('sha256').update(lane).update('\0').update(secretRefId).update('\0')
    .update(JSON.stringify(destination)).digest('base64url');
  return `v3:${digest}`;
}

test('legacy rows bind exactly as before, so setup links in flight still hold', () => {
  const key = api({ headerValuePrefix: 'Bearer ', allowedHosts: ['B.example.com', 'a.example.com'], pathPrefixes: ['/v2/', '/v1/'] });
  assert.equal(connectionAccountCredentialBinding('secret_a', { lane: 'api', policy: key }), legacyDestinationBinding('secret_a', 'api', {
    presetId: null, allowedHosts: ['a.example.com', 'b.example.com'], pathPrefixes: ['/v1/', '/v2/'], secret: 'key', signIn: null,
  }));
  const server = mcp({ url: 'https://Tracker.Example.com', authMode: 'none', headerNames: ['X-Key'], credentialHeaderName: 'X-Key' });
  assert.equal(connectionAccountCredentialBinding('secret_b', { lane: 'mcp', policy: server }), legacyDestinationBinding('secret_b', 'mcp', {
    presetId: null, url: canonicalMcpServerUrl(server.url), secret: 'key', signIn: null,
  }));
  const open = mcp({ authMode: 'none' });
  assert.equal(connectionAccountCredentialBinding('secret_c', { lane: 'mcp', policy: open }), legacyDestinationBinding('secret_c', 'mcp', {
    presetId: null, url: canonicalMcpServerUrl(open.url), secret: 'none', signIn: null,
  }));
  const stored = connectionAccountCredentialBinding('secret_a', { lane: 'api', policy: key });
  assert.equal(connectionAccountCredentialBindingHolds(stored, 'secret_a', { lane: 'api', policy: { ...key, keySending: QUERY_KEY } }), false,
    'a link minted before the key moved to the v2 slots no longer holds');
});

test('the write rules take each new shape and refuse what it can\'t send', () => {
  const problem = (connection: ApiConnectionConfig) => apiConnectionsWriteProblem([connection]) ?? '';
  assert.equal(apiConnectionsWriteProblem([api({ keySending: QUERY_KEY })]), undefined);
  assert.equal(apiConnectionsWriteProblem([api({ headerName: 'DD-API-KEY', keySending: TWO_HEADERS })]), undefined);
  assert.equal(apiConnectionsWriteProblem([api({ ...FILES_HOSTS, hostPaths: HOST_PATHS })]), undefined);
  assert.match(problem(api({ keySending: { kind: 'parts', parts: [{ label: 'Key', header: 'Authorization' }] } })), /one key in one header/);
  assert.match(problem(api({ keySending: { kind: 'parts', parts: [] } })), /1 to 4 keys/);
  assert.match(problem(api({ keySending: { kind: 'server_url' } })), /only an MCP server/);
  // Built at runtime so the source never holds a token shape (push protection).
  const tokenShaped = ['sk', 'ant', 'a'.repeat(24)].join('-');
  assert.match(problem(api({ keySending: { kind: 'parts', parts: [{ label: tokenShaped, query: 'key' }] } })), /never a key/);
  assert.match(problem(api({ keySending: { kind: 'parts', parts: [{ label: 'Key', query: 'api key' }] } })), /query parameter name/);
  assert.match(problem(api({ headerName: 'X-A', keySending: { kind: 'parts', parts: [{ label: 'A', header: 'X-A' }, { label: 'B', header: 'x-a' }] } })), /two keys in/);
  assert.match(problem(api({ headerName: 'X-Other', keySending: QUERY_KEY })), /header fields must say/);
  assert.match(problem(api({ headerName: 'X-A', keySending: { kind: 'parts', parts: [{ label: 'A', header: 'X-A' }, { label: 'B', header: 'Accept' }] } })), /HTTP sets that header itself/);
  assert.match(problem(api({ headerName: 'X-A', keySending: { kind: 'parts', parts: [{ label: 'A', header: 'X-A' }, { label: 'B', header: 'X B' }] } })), /header name that is not allowed/);
  assert.match(problem(api({ allowedHosts: ['files.example.com'], pathPrefixes: ['/2.0/', '/x/'], hostPaths: [HOST_PATHS[0]!, { host: 'FILES.example.com', pathPrefixes: ['/x/'] }] })), /twice/);
  assert.match(problem(api({ allowedHosts: ['files.example.com'], pathPrefixes: [], hostPaths: [{ host: 'files.example.com', pathPrefixes: [] }] })), /at least one path prefix/);
  assert.match(problem(api({ ...FILES_HOSTS, pathPrefixes: ['/'], hostPaths: HOST_PATHS })), /exactly those/);

  assert.equal(mcpConnectionsWriteProblem([mcp({ keySending: { kind: 'server_url' } })]), undefined);
  assert.match(mcpConnectionsWriteProblem([mcp({ authMode: 'none', keySending: { kind: 'server_url' } })]) ?? '', /header fields must say/);
  assert.match(mcpConnectionsWriteProblem([mcp({ authMode: 'oauth', keySending: { kind: 'server_url' } })]) ?? '', /signs in/);
});

test('the overlap rule runs per hostPaths entry', () => {
  const files = api({ id: 'files', ...FILES_HOSTS, hostPaths: HOST_PATHS });
  // As a hosts × prefixes product files.example.com would also cover /api/2.0/; per entry it does not.
  const other = api({ id: 'other', allowedHosts: ['files.example.com'], pathPrefixes: ['/api/2.0/'] });
  assert.equal(apiConnectionsWriteProblem([files, other]), undefined);
  const clash = api({ id: 'clash', allowedHosts: ['files.example.com'], pathPrefixes: ['/2.0/folders'] });
  assert.match(apiConnectionsWriteProblem([files, clash]) ?? '', /overlapping/);
});
