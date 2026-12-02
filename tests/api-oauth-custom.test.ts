import assert from 'node:assert/strict';
import test from 'node:test';

import { apiConnectionsWriteProblem } from '../src/config/agent-write-rules.ts';
import { copyOAuthServer } from '../src/config/api-oauth-custom-policy.ts';
import {
  customTokensUsable,
  oauthClientBinding,
  parseCustomApiOAuthClient,
  parseCustomApiOAuthPending,
  parseCustomApiOAuthTokens,
} from '../src/config/api-oauth-custom.ts';
import { googleWorkspaceApiPolicy } from '../src/config/api-oauth-policy.ts';
import {
  apiCredentialBinding,
  connectionAccountCredentialBinding,
  sameApiCredentialDestination,
  sameApiCredentialPolicy,
} from '../src/config/connection-credential-binding.ts';
import { apiOAuthSettingKeys, connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { ConnectionAccountService } from '../src/connections/store.ts';
import type {
  AgentConnectionBinding,
  ApiConnectionConfig,
  ConnectionAccount,
  ConnectionAccountApiPolicy,
} from '../src/config/types.ts';
import { sendableByThisBuild } from '../src/connections/key-sending.ts';
import { applyConnectionCapabilityCeiling } from '../src/connections/runtime.ts';
import {
  agentConnections,
  agentConnectionWrites,
  apiConnectionsAfterWrite,
  managementApiConnection,
} from '../src/management/agent-connections.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';

const ATTEMPT = '3c8e2f1a-9b4d-4e7f-8a6c-1d2e3f4a5b6c';
const CREDENTIAL_REF = 'connection_76c41787f6fb4c84b1d48a96bd1aff5b';

function signIn(overrides: Partial<ApiConnectionConfig> = {}): ApiConnectionConfig {
  return {
    id: 'ledger', displayName: 'Ledger', allowedHosts: ['api.ledger.example.com'], pathPrefixes: ['/v2/'],
    headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET', 'POST'], enabled: true,
    authMode: 'oauth', oauthProvider: 'custom', oauthScopes: ['ledger.read'],
    oauthServer: { issuer: 'https://login.ledger.example.com/' }, credentialRef: CREDENTIAL_REF,
    ...overrides,
  };
}

/** A connection without the named fields, as a door that doesn't send them writes it. */
function without(connection: ApiConnectionConfig, ...fields: Array<keyof ApiConnectionConfig>): ApiConnectionConfig {
  const copy = { ...connection };
  for (const field of fields) delete copy[field];
  return copy;
}

const clientCredentials = (server: ApiConnectionConfig['oauthServer'] = { tokenEndpoint: 'https://auth.ledger.example.com/oauth/token' }) =>
  signIn({ oauthGrant: 'client_credentials', oauthServer: server });

const problem = (connection: ApiConnectionConfig) => apiConnectionsWriteProblem([connection]);

test('a custom sign-in names its server by an issuer or by its URLs, as its grant needs', () => {
  assert.equal(problem(signIn()), undefined, 'an issuer alone, for a person\'s sign-in');
  assert.equal(problem(signIn({ oauthServer: {
    authorizationEndpoint: 'https://login.ledger.example.com/authorize', tokenEndpoint: 'https://login.ledger.example.com/token',
  } })), undefined, 'both URLs without an issuer');
  assert.equal(problem(clientCredentials()), undefined, 'a token URL alone, for client credentials');
  assert.equal(problem(clientCredentials({ issuer: 'https://login.ledger.example.com/' })), undefined);
  assert.equal(problem({
    ...clientCredentials({ tokenEndpoint: 'https://auth.ledger.example.com/oauth/token', audience: 'https://api.ledger.example.com' }),
    oauthScopes: [],
  }), undefined, 'an audience and no scopes');
  assert.equal(problem(signIn({
    oauthServer: { issuer: 'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0' },
  })), undefined, 'a tenant GUID in the issuer\'s path');
  assert.equal(problem(without(signIn(), 'oauthServer')), undefined, 'a write may leave the server out and keep the stored one');
  assert.equal(problem(signIn({ oauthServer: { tokenEndpoint: 'https://auth.ledger.example.com/token' } })), undefined,
    'a write that names no grant may carry the stored client-credentials grant');

  const refused: Array<[string, ApiConnectionConfig, RegExp]> = [
    ['issuer and URLs', signIn({ oauthServer: { issuer: 'https://login.ledger.example.com/', tokenEndpoint: 'https://login.ledger.example.com/token' } }), /not both/],
    ['no token URL', clientCredentials({ authorizationEndpoint: 'https://login.ledger.example.com/authorize' }), /issuer or token URL/],
    ['no sign-in URL', signIn({ oauthGrant: 'authorization_code', oauthServer: { tokenEndpoint: 'https://login.ledger.example.com/token' } }), /sign-in URL beside the token URL/],
    ['a sign-in URL for client credentials', clientCredentials({
      authorizationEndpoint: 'https://login.ledger.example.com/authorize', tokenEndpoint: 'https://login.ledger.example.com/token',
    }), /no one signs in/],
    ['http', clientCredentials({ tokenEndpoint: 'http://auth.ledger.example.com/token' }), /token URL must be an https URL\.$/],
    ['a private host', signIn({ oauthServer: { issuer: 'https://10.0.0.7/' } }), /issuer isn't allowed/],
    ['a query', clientCredentials({ tokenEndpoint: 'https://auth.ledger.example.com/token?tenant=1' }), /can't have a query/],
    ['a fragment', signIn({ oauthServer: { issuer: 'https://login.ledger.example.com/#x' } }), /can't have a fragment/],
    // Built from parts, so the file holds no token-shaped literal.
    ['a key in the path', clientCredentials({ tokenEndpoint: `https://auth.ledger.example.com/${'ghp_'}${'a1B2c3D4e5F6g7H8i9J0'}${'k1L2m3N4o5P6q7R8'}/token` }), /carries a key/],
    ['a long URL', clientCredentials({ tokenEndpoint: `https://auth.ledger.example.com/${'a'.repeat(2_100)}` }), /2,048/],
    ['an unknown server field', signIn({ oauthServer: { issuer: 'https://login.ledger.example.com/', clientSecret: 'x' } as never }), /by its issuer or by its URLs/],
    ['an audience with a space', clientCredentials({ tokenEndpoint: 'https://auth.ledger.example.com/token', audience: 'ledger api' }), /audience/],
    ['a resource with a query', signIn({ oauthServer: { issuer: 'https://login.ledger.example.com/', resource: 'https://api.ledger.example.com/?v=2' } }), /resource can't have a query/],
    ['21 scopes', signIn({ oauthScopes: Array.from({ length: 21 }, (_, index) => `scope.${index}`) }), /0 to 20/],
    ['a quoted scope', signIn({ oauthScopes: ['ledger "read"'] }), /scope names/],
    ['an unknown grant', signIn({ oauthGrant: 'password' as never }), /authorization_code or client_credentials/],
    ['a URL whose stored form is too long', signIn({ oauthServer: { issuer: `https://login.ledger.example.com/${'é'.repeat(2_000)}` } }), /2,048/],
    ['a percent-encoded key', clientCredentials({ tokenEndpoint: `https://auth.ledger.example.com/${'ghp%5F'}${'a1B2c3D4e5F6g7H8i9J0'}${'k1L2m3N4o5P6q7R8'}/token` }), /carries a key/],
    ['a secret in a path parameter', clientCredentials({ tokenEndpoint: 'https://auth.ledger.example.com/t;client_secret=abc123' }), /carries a key/],
    ['a secret as the audience', clientCredentials({ tokenEndpoint: 'https://auth.ledger.example.com/t', audience: 'client_secret=abc123' }), /audience/],
    ['a Google app audience', signIn({ oauthAppType: 'external' }), /no Google app audience/],
  ];
  for (const [why, connection, expected] of refused) assert.match(problem(connection) ?? '', expected, why);
});

test('only a custom sign-in carries a server or a grant', () => {
  const google: ApiConnectionConfig = {
    id: 'mail', displayName: 'Mail', enabled: true, authMode: 'oauth', oauthProvider: 'google', oauthAppType: 'external',
    oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    ...googleWorkspaceApiPolicy(['https://www.googleapis.com/auth/gmail.readonly']),
  };
  assert.equal(problem(google), undefined);
  assert.equal(problem({ ...google, oauthServer: { issuer: 'https://accounts.google.com' } }), 'OAuth connection policy is invalid');
  assert.equal(problem({ ...google, oauthGrant: 'client_credentials' }), 'OAuth connection policy is invalid');
  const key: ApiConnectionConfig = { ...without(signIn(), 'oauthProvider', 'oauthScopes'), authMode: 'credential' };
  assert.equal(problem(without(key, 'oauthServer')), undefined);
  assert.equal(problem(key), 'OAuth connection policy is invalid');
  assert.equal(problem({ ...without(key, 'oauthServer'), oauthProvider: 'custom' }), 'OAuth connection policy is invalid');
});

// U8-2 sends client credentials; a person's sign-in by authorization code waits for U8-3.
test('this build sends a custom sign-in by either grant, still sends Google\'s, and never one beside a shape it doesn\'t send', () => {
  assert.equal(sendableByThisBuild(signIn()), true, 'a person\'s sign-in by authorization code (U8-3)');
  assert.equal(sendableByThisBuild(clientCredentials()), true);
  assert.equal(sendableByThisBuild({ ...without(signIn(), 'oauthServer'), oauthProvider: 'google' }), true);
  assert.equal(sendableByThisBuild(signIn({ hostPaths: [{ host: 'api.ledger.example.com', pathPrefixes: ['/v2/'] }] })), false,
    'per-host paths (U6b-6) aren\'t sent yet, sign-in or not');
});

const LEDGER_CLIENT = JSON.stringify({
  kind: 'registered',
  authorizationServerUrl: 'https://login.ledger.example.com/',
  clientInformation: { client_id: 'ledger-chickpea', client_secret: 'synthetic-secret', token_endpoint_auth_method: 'client_secret_post' },
});

const TOKENS = {
  provider: 'custom', grant: 'authorization_code', clientKind: 'registered', clientBinding: oauthClientBinding(LEDGER_CLIENT),
  oauthAttemptId: ATTEMPT, accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', tokenType: 'Bearer',
  expiresIn: 3_600, obtainedAt: 1_000, tokenEndpoint: 'https://login.ledger.example.com/token',
};

test('the custom records parse as stored, keep the method that worked, and never read a Google record', () => {
  assert.deepEqual(parseCustomApiOAuthClient(LEDGER_CLIENT), JSON.parse(LEDGER_CLIENT), 'the SDK schema would drop the method');
  assert.equal(parseCustomApiOAuthClient(JSON.stringify({ kind: 'registered', clientInformation: { client_id: 'x', token_endpoint_auth_method: 'private_key_jwt' } })), undefined);
  assert.equal(parseCustomApiOAuthClient(JSON.stringify({ provider: 'google', clientId: 'x', clientSecret: 'y' })), undefined);
  assert.equal(parseCustomApiOAuthClient('not json'), undefined);

  assert.deepEqual(parseCustomApiOAuthTokens(JSON.stringify(TOKENS)), TOKENS);
  const { oauthAttemptId: _attempt, ...withoutAttempt } = TOKENS;
  assert.equal(parseCustomApiOAuthTokens(JSON.stringify(withoutAttempt)), undefined, 'a bundle with no attempt is never read');
  assert.equal(parseCustomApiOAuthTokens(JSON.stringify({ ...TOKENS, clientKind: 'cimd' })), undefined);
  assert.equal(parseCustomApiOAuthTokens(JSON.stringify({ ...TOKENS, tokenType: 'mac' })), undefined);
  for (const tokenEndpoint of ['http://login.ledger.example.com/token', 'https://u:p@login.ledger.example.com/token', 'https://169.254.169.254/t', 'https://localhost/t']) {
    assert.equal(parseCustomApiOAuthTokens(JSON.stringify({ ...TOKENS, tokenEndpoint })), undefined, tokenEndpoint);
  }
  assert.equal(parseCustomApiOAuthTokens(JSON.stringify({
    provider: 'google', accessToken: 'a', tokenType: 'Bearer', obtainedAt: 1,
  })), undefined);

  const pending = {
    provider: 'custom', state: 'state', codeVerifier: 'verifier', expiresAt: 2_000,
    callbackUrl: 'https://chickpea.example.com/oauth/api/callback', issuer: 'https://login.ledger.example.com/', issParameterSupported: true,
    authorizationEndpoint: 'https://login.ledger.example.com/authorize', tokenEndpoint: 'https://login.ledger.example.com/token',
    scopes: ['ledger.read'], clientBinding: oauthClientBinding(LEDGER_CLIENT), oauthAttemptId: ATTEMPT, setupOperationId: 'setup_1',
  };
  assert.deepEqual(parseCustomApiOAuthPending(JSON.stringify(pending)), pending);
  assert.deepEqual(parseCustomApiOAuthPending(JSON.stringify({ ...pending, callbackUrl: 'http://localhost:8787/oauth/api/callback' }))?.callbackUrl,
    'http://localhost:8787/oauth/api/callback', 'a local Worker\'s callback');
  assert.equal(parseCustomApiOAuthPending(JSON.stringify({ ...pending, oauthAttemptId: undefined })), undefined);
  for (const callbackUrl of ['https://u:p@chickpea.example.com/cb', 'https://chickpea.example.com/cb?x=1', 'https://chickpea.example.com/cb#f', 'http://chickpea.example.com/cb']) {
    assert.equal(parseCustomApiOAuthPending(JSON.stringify({ ...pending, callbackUrl })), undefined, callbackUrl);
  }
  assert.equal(parseCustomApiOAuthPending(JSON.stringify({ ...pending, provider: 'google' })), undefined);
});

function account(lifecycle: ConnectionAccount['lifecycle'], policy: Partial<ConnectionAccountApiPolicy> = {}): Pick<ConnectionAccount, 'lifecycle' | 'policy'> {
  return {
    lifecycle,
    policy: {
      kind: 'api', allowedHosts: ['api.ledger.example.com'], pathPrefixes: ['/v2/'], headerName: 'Authorization',
      allowedMethods: ['GET'], authMode: 'oauth', oauthProvider: 'custom', oauthServer: { issuer: 'https://login.ledger.example.com/' },
      oauthAttemptId: ATTEMPT, ...policy,
    },
  };
}

test('a token is usable only with its client record, its attempt and a ready account', () => {
  const binding = oauthClientBinding(LEDGER_CLIENT);
  assert.equal(customTokensUsable(TOKENS as never, binding, account('ready')), true);
  assert.equal(customTokensUsable(TOKENS as never, undefined, account('ready')), false, 'the client record is gone');
  assert.equal(customTokensUsable(TOKENS as never, oauthClientBinding(`${LEDGER_CLIENT} `), account('ready')), false, 'another client record');
  assert.equal(customTokensUsable(TOKENS as never, binding, account('ready', { oauthAttemptId: '4d9f3a2b-0c5e-4f8a-9b7d-2e3f4a5b6c7d' })), false,
    'minted under an attempt an edit rotated');
  const noAttempt = account('ready');
  if (noAttempt.policy.kind === 'api') delete noAttempt.policy.oauthAttemptId;
  assert.equal(customTokensUsable(TOKENS as never, binding, noAttempt), false, 'absent never equals absent');
  assert.equal(customTokensUsable(TOKENS as never, binding, account('ready', { oauthGrant: 'client_credentials' })), false, 'another grant');
  assert.equal(customTokensUsable(TOKENS as never, binding, account('ready', { oauthProvider: 'google' })), false);
  assert.equal(customTokensUsable(TOKENS as never, binding, account('pending')), false, 'a pending account');
  assert.equal(customTokensUsable(TOKENS as never, binding, account('pending'), true), true, 'the setup page\'s own check of it');
  assert.equal(customTokensUsable(TOKENS as never, binding, account('needs_attention'), true), false);
});

test('any change to where a sign-in\'s token or secret goes breaks both fences; respelling a URL breaks neither', () => {
  const fences = [
    ['destination', sameApiCredentialDestination],
    ['full policy', sameApiCredentialPolicy],
  ] as const;
  const named = signIn({ oauthServer: {
    authorizationEndpoint: 'https://login.ledger.example.com/authorize', tokenEndpoint: 'https://login.ledger.example.com/token',
    audience: 'https://api.ledger.example.com', resource: 'https://api.ledger.example.com/',
  } });
  const server = (changes: Partial<NonNullable<ApiConnectionConfig['oauthServer']>>) => ({ ...named, oauthServer: { ...named.oauthServer, ...changes } });
  for (const [why, next] of [
    ['issuer', signIn({ oauthServer: { issuer: 'https://login.other.example.com/' } })],
    ['sign-in URL', server({ authorizationEndpoint: 'https://login.other.example.com/authorize' })],
    ['token URL', server({ tokenEndpoint: 'https://login.other.example.com/token' })],
    ['audience', server({ audience: 'https://other.example.com' })],
    ['resource', server({ resource: 'https://other.example.com/' })],
    ['grant', { ...named, oauthGrant: 'client_credentials' }],
    ['scopes', { ...named, oauthScopes: ['ledger.write'] }],
    ['hosts', { ...named, allowedHosts: ['api.other.example.com'] }],
    ['paths', { ...named, pathPrefixes: ['/v3/'] }],
    ['header', { ...named, headerName: 'X-Ledger-Token' }],
    ['prefix', { ...named, headerValuePrefix: 'Token ' }],
    ['provider', { ...named, oauthProvider: 'google' }],
    ['no server', without(named, 'oauthServer')],
  ] as const) {
    const base = why === 'issuer' ? signIn() : named;
    for (const [fence, same] of fences) assert.equal(same(base, next as ApiConnectionConfig), false, `${fence}: ${why}`);
  }
  for (const [fence, same] of fences) {
    assert.equal(same(named, server({ tokenEndpoint: 'https://LOGIN.ledger.example.com:443/token' })), true, `${fence}: a respelled URL`);
    assert.equal(same(signIn(), signIn({ oauthGrant: 'authorization_code' })), true, `${fence}: no grant is an authorization code`);
  }
  const getOnly: ApiConnectionConfig = { ...named, allowedMethods: ['GET'] };
  assert.equal(sameApiCredentialDestination(named, getOnly), true, 'methods change what the token may do, not where it goes');
});

test('Google, keyed and MCP bindings hash as they did before custom sign-ins', () => {
  // Computed with main's connection-credential-binding.ts and key-sending.ts at 34d1627fd.
  const google: ApiConnectionConfig = {
    id: 'mail', displayName: 'Mail', allowedHosts: ['gmail.googleapis.com'], pathPrefixes: ['/gmail/v1/users/me'],
    headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET', 'HEAD'], enabled: true,
    authMode: 'oauth', oauthProvider: 'google', oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    oauthAppType: 'external', credentialRef: CREDENTIAL_REF,
  };
  const keyed: ApiConnectionConfig = {
    id: 'tickets', displayName: 'Tickets', allowedHosts: ['api.tickets.example.com'], pathPrefixes: ['/v1/'],
    headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET', 'POST'], enabled: true,
    authMode: 'credential', credentialRef: CREDENTIAL_REF,
  };
  assert.equal(connectionAccountCredentialBinding('secret_mail', { lane: 'api', policy: google }), 'v3:KzenIbYcLf3Y28tiuzhsyCHH97uqIgPgBcjkyi4p3lU');
  assert.equal(apiCredentialBinding(google), 'v2:LPiBHs2icjiJNcv6f8thOfZVKkjAnAsIKdwcELS4pmk');
  assert.equal(connectionAccountCredentialBinding('secret_tickets', { lane: 'api', policy: keyed }), 'v3:EQaN46PMgTK6YpXCwcN-7dgW00Y_hFHf83RGMfRB1SQ');
  assert.equal(apiCredentialBinding(keyed), 'v2:0V2zx8ED5KyPb9HCB5bjjFvnJSn_MpwZZNfEgBAPcgg');
  assert.equal(connectionAccountCredentialBinding('secret_docs', {
    lane: 'mcp',
    policy: {
      id: 'docs', displayName: 'Docs', url: 'https://docs.example.com/mcp', transport: 'streamable-http', authMode: 'oauth',
      headerNames: [], enabled: true, lifecycleStatus: 'ready', statusText: '', discoveredTools: [], allowedTools: [],
      oauthScope: 'docs.read', credentialRef: CREDENTIAL_REF,
    },
  }), 'v3:CbTLoaeP8uFKr-aqqdU3CjUBskPPc7M1kQh851QZBSw');
});

test('a write that leaves out a custom sign-in\'s server keeps it only while the connection still signs in there', () => {
  const stored = [clientCredentials({ tokenEndpoint: 'https://auth.ledger.example.com/oauth/token', audience: 'https://api.ledger.example.com' })];
  const resend = (changes: Partial<ApiConnectionConfig>) => {
    const { oauthServer: _server, oauthGrant: _grant, ...doorFields } = { ...stored[0]!, ...changes };
    return apiConnectionsAfterWrite(stored, [managementApiConnection(doorFields)])[0]!;
  };
  const carried = resend({ allowedMethods: ['GET'] });
  assert.deepEqual([carried.oauthServer, carried.oauthGrant], [stored[0]!.oauthServer, 'client_credentials'], 'resent by a door that knows only the older fields');
  assert.equal(carried.lifecycleStatus, undefined, 'the same destination keeps its state');
  const named = apiConnectionsAfterWrite(stored, [{ ...stored[0]!, oauthServer: { issuer: 'https://login.ledger.example.com/' } }])[0]!;
  assert.deepEqual([named.oauthServer, named.oauthGrant], [{ issuer: 'https://login.ledger.example.com/' }, 'client_credentials'], 'a named field wins');
  for (const [why, changes] of [
    ['a key', { authMode: 'credential', oauthProvider: undefined, oauthScopes: undefined }],
    ['Google', { oauthProvider: 'google' }],
  ] as const) {
    const switched = resend(changes as Partial<ApiConnectionConfig>);
    assert.deepEqual([switched.oauthServer, switched.oauthGrant], [undefined, undefined], why);
  }
});

async function store() {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  await config.createAgent({
    id: 'agent_ledger', name: 'Ledger', instructions: 'Read the ledger.', enabled: true, creatorMembershipId: 'membership_owner',
    editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await config.ensureWorkspaceInstallation({ workspaceId: 'T_LEDGER', transportMode: 'direct', defaultAgentId: 'agent_ledger' });
  const put = (id: string, policy: ConnectionAccountApiPolicy, lifecycle: ConnectionAccount['lifecycle'] = 'ready') =>
    config.putConnectionAccount({
      id, workspaceId: 'T_LEDGER', ownerKind: 'team', createdByMembershipId: 'membership_owner', providerId: id,
      label: id, lifecycle, secretRefId: `secret_${id}`, policy,
    }, 0);
  return { config, put };
}

const CUSTOM_POLICY: ConnectionAccountApiPolicy = {
  kind: 'api', allowedHosts: ['api.ledger.example.com'], pathPrefixes: ['/v2/'], headerName: 'Authorization',
  headerValuePrefix: 'Bearer ', allowedMethods: ['GET', 'POST'], authMode: 'oauth', oauthProvider: 'custom',
  oauthServer: { issuer: 'https://Login.Ledger.example.com' }, oauthScopes: ['ledger.read'], oauthAttemptId: ATTEMPT,
};

test('an account stores a custom sign-in with its server, and drops the server from anything else', async () => {
  const { config, put } = await store();
  try {
    const stored = await put('connection_ledger', CUSTOM_POLICY);
    assert.deepEqual(stored.policy, CUSTOM_POLICY, 'stored as written');
    const { oauthServer: _server, ...incomplete } = CUSTOM_POLICY;
    await assert.rejects(put('connection_incomplete', incomplete), /requires its authorization server/);
    const key = await put('connection_key', { ...CUSTOM_POLICY, authMode: 'credential', oauthProvider: undefined as never, oauthScopes: undefined as never, oauthGrant: 'client_credentials' });
    assert.equal(key.policy.kind === 'api' && (key.policy.oauthServer ?? key.policy.oauthGrant), undefined);
  } finally { config.close(); }
});

test('an Agent edit that moves a custom sign-in rotates its attempt; any other edit keeps it, and Google\'s is dropped as before', async () => {
  const { config, put } = await store();
  try {
    const machine: ConnectionAccountApiPolicy = {
      ...CUSTOM_POLICY, oauthGrant: 'client_credentials', oauthServer: { tokenEndpoint: 'https://AUTH.ledger.example.com/oauth/token' },
    };
    for (const [id, policy] of [['connection_ledger', machine], ['connection_mail', {
      kind: 'api', authMode: 'oauth', oauthProvider: 'google', oauthAppType: 'external', oauthAttemptId: ATTEMPT,
      oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'], ...googleWorkspaceApiPolicy(['https://www.googleapis.com/auth/gmail.readonly']),
    }]] as const) {
      await put(id, policy as ConnectionAccountApiPolicy);
      await config.putAgentConnectionBinding({ agentId: 'agent_ledger', connectionAccountId: id, providerId: id, allowedCapabilities: [], enabled: true });
    }
    const lanes = agentConnections(await config.listConnectionAccounts('T_LEDGER'), await config.listAgentConnectionBindings('agent_ledger'), 'membership_owner');
    const policyOf = (desired: ApiConnectionConfig[], id: string, fence: 'destination' | 'policy' = 'destination') => {
      const write = agentConnectionWrites(lanes, { apiConnections: desired }, fence).find((entry) => entry.kind !== 'create' && entry.entry.account.id === id);
      return write?.kind === 'update' ? { reset: write.resetCredential, policy: write.policy as ConnectionAccountApiPolicy } : undefined;
    };
    const edit = (id: string, changes: Partial<ApiConnectionConfig>) =>
      apiConnectionsAfterWrite(lanes.apiConnections, lanes.apiConnections.map((connection) =>
        managementApiConnection(connection.id === id ? { ...connection, ...changes } : connection)));

    const moved = policyOf(edit('connection_ledger', { allowedHosts: ['api.other.example.com'] }), 'connection_ledger');
    assert.equal(moved?.reset, true);
    assert.match(moved?.policy.oauthAttemptId ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(moved?.policy.oauthAttemptId, ATTEMPT);
    assert.deepEqual([moved?.policy.oauthServer, moved?.policy.oauthGrant],
      [{ tokenEndpoint: 'https://auth.ledger.example.com/oauth/token' }, 'client_credentials'], 'carried, the server in canonical form');
    const renamed = policyOf(edit('connection_ledger', { displayName: 'General ledger', allowedMethods: ['GET'] }), 'connection_ledger');
    assert.equal(renamed?.reset, false);
    assert.equal(renamed?.policy.oauthAttemptId, ATTEMPT);
    assert.equal(renamed?.policy.oauthGrant, 'client_credentials', 'a door that names no grant keeps the stored one');
    const newServer = policyOf(apiConnectionsAfterWrite(lanes.apiConnections, lanes.apiConnections.map((connection) =>
      connection.id === 'connection_ledger' ? { ...managementApiConnection(connection), oauthServer: { tokenEndpoint: 'https://auth.other.example.com/token' } }
        : managementApiConnection(connection))), 'connection_ledger');
    assert.deepEqual([newServer?.reset, newServer?.policy.oauthGrant], [true, 'client_credentials'], 'a new server alone keeps the stored grant');
    const sent = lanes.apiConnections.map((connection) => connection.id === 'connection_ledger'
      ? { ...managementApiConnection(connection), oauthGrant: 'authorization_code' as const } : managementApiConnection(connection));
    assert.equal(apiConnectionsWriteProblem(sent), undefined, 'the write as sent names no server to judge');
    const grantOnly = apiConnectionsAfterWrite(lanes.apiConnections, sent);
    assert.throws(() => agentConnectionWrites(lanes, { apiConnections: grantOnly }, 'destination'), /sign-in URL beside the token URL/,
      'the connection as it would be stored is refused before any account write');
    const frozenFence = policyOf(edit('connection_ledger', { allowedMethods: ['GET'] }), 'connection_ledger', 'policy');
    assert.equal(frozenFence?.reset, true, 'the frozen surface\'s full-policy fence breaks on methods too');
    assert.notEqual(frozenFence?.policy.oauthAttemptId, ATTEMPT);
    const toKey = policyOf(edit('connection_ledger', { authMode: 'credential', oauthScopes: undefined as never, oauthProvider: undefined as never }), 'connection_ledger');
    assert.deepEqual([toKey?.reset, toKey?.policy.oauthAttemptId, toKey?.policy.oauthServer], [true, undefined, undefined], 'a key has no attempt or server');
    const google = policyOf(edit('connection_mail', { oauthAppType: 'workspace-internal' }), 'connection_mail');
    assert.equal(google?.reset, true);
    assert.equal(google?.policy.oauthAttemptId, undefined);

    const created = agentConnectionWrites(lanes, { apiConnections: [...lanes.apiConnections, { ...signIn(), id: 'ledger_two' }] }, 'destination')
      .find((entry) => entry.kind === 'create');
    assert.equal(created?.kind === 'create' && created.policy.kind === 'api' && created.policy.oauthAttemptId, undefined,
      'a new custom sign-in gets its first attempt when its setup starts, not from the Agent write');
  } finally { config.close(); }
});

const OWNER: AuthPrincipal = {
  userId: 'user_owner', membershipId: 'membership_owner', organizationId: 'organization_ledger', role: 'owner',
  authenticatorKind: 'test', credentialId: 'credential_owner', correlationId: 'ledger', machine: false,
};

test('a fence break deletes the sign-in\'s records again after its write, so an app saved meanwhile is gone too', async () => {
  const { config, put } = await store();
  const settings = new SqliteSettingsStore(':memory:');
  try {
    const keyPolicy: ConnectionAccountApiPolicy = {
      kind: 'api', allowedHosts: ['api.ledger.example.com'], pathPrefixes: ['/v2/'], headerName: 'Authorization',
      headerValuePrefix: 'Bearer ', allowedMethods: ['GET', 'POST'], authMode: 'credential',
    };
    for (const [id, policy] of [['connection_ledger', CUSTOM_POLICY], ['connection_keyed', keyPolicy]] as const) {
      await put(id, policy);
      await config.putAgentConnectionBinding({ agentId: 'agent_ledger', connectionAccountId: id, providerId: id, allowedCapabilities: [], enabled: true });
    }
    const keys = (id: string) => apiOAuthSettingKeys(connectionAccountOAuthRef(id));
    await settings.setSetting(keys('connection_ledger')[2], JSON.stringify(TOKENS));
    // A setup page's app lands after the edit's first delete and before its write, for whichever row is being moved.
    let landing = '';
    const landed = new Proxy(config, {
      get(target, property) {
        if (property === 'putConnectionAccount') {
          return async (...args: Parameters<SqliteConfigStore['putConnectionAccount']>) => {
            await settings.setSetting(keys(landing)[0], LEDGER_CLIENT);
            return target.putConnectionAccount(...args);
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const lanes = agentConnections(await config.listConnectionAccounts('T_LEDGER'), await config.listAgentConnectionBindings('agent_ledger'), 'membership_owner');
    const update = async (id: string, changes: Partial<ApiConnectionConfig>) => {
      // A next-surface door names the sign-in fields itself; the carry keeps them for the others.
      const desired = apiConnectionsAfterWrite(lanes.apiConnections, lanes.apiConnections.map((connection) =>
        connection.id === id ? { ...connection, ...changes } : managementApiConnection(connection)));
      const write = agentConnectionWrites(lanes, { apiConnections: desired }, 'destination')
        .find((entry) => entry.kind === 'update' && entry.entry.account.id === id);
      if (write?.kind !== 'update') throw new Error(`no update for ${id}`);
      landing = id;
      return new ConnectionAccountService({ config: landed, settings }).updateForAgent({
        principal: OWNER, agentId: 'agent_ledger', connectionAccountId: id, expectedRevision: write.entry.account.revision,
        label: write.label, policy: write.policy, resetCredential: write.resetCredential,
      });
    };

    const moved = await update('connection_ledger', { allowedHosts: ['api.other.example.com'] });
    assert.deepEqual(await settings.getSettings(keys('connection_ledger')), [undefined, undefined, undefined, undefined],
      'the app that landed while the row moved, and the old tokens, are gone');
    assert.equal(moved.lifecycle, 'pending');
    assert.ok(moved.policy.kind === 'api' && moved.policy.oauthAttemptId && moved.policy.oauthAttemptId !== ATTEMPT, 'the stored attempt is the rotated one');

    const signedIn = await update('connection_keyed', {
      authMode: 'oauth', oauthProvider: 'custom', oauthServer: { tokenEndpoint: 'https://auth.ledger.example.com/token' },
      oauthGrant: 'client_credentials', oauthScopes: [],
    });
    assert.equal(await settings.getSetting(keys('connection_keyed')[0]), undefined, 'a key that becomes a sign-in keeps no app saved while it was a key');
    assert.ok(signedIn.policy.kind === 'api' && signedIn.policy.oauthAttemptId);
  } finally { config.close(); settings.close(); }
});

test('a resource keeps the spelling written, as an audience does, while URLs take their canonical form', () => {
  assert.deepEqual(copyOAuthServer({ tokenEndpoint: 'https://AUTH.example.com/t', resource: 'https://api.example.com', audience: 'urn:api' }),
    { tokenEndpoint: 'https://auth.example.com/t', audience: 'urn:api', resource: 'https://api.example.com' });
});

test('a binding narrows a custom sign-in by methods and leaves its scopes alone', () => {
  const binding = (allowedCapabilities: string[]): AgentConnectionBinding => ({
    agentId: 'agent_ledger', connectionAccountId: 'connection_ledger', providerId: 'ledger', allowedCapabilities, enabled: true, createdAt: 1, updatedAt: 1,
  });
  const narrowed = applyConnectionCapabilityCeiling({ ...CUSTOM_POLICY, oauthScopes: ['ledger.read', 'ledger.write'] }, binding(['GET']));
  assert.deepEqual(narrowed.kind === 'api' && [narrowed.allowedMethods, narrowed.oauthScopes], [['GET'], ['ledger.read', 'ledger.write']],
    'a GET-only binding leaves no POST, and the token still asks for every scope');
  const google: ConnectionAccountApiPolicy = {
    kind: 'api', authMode: 'oauth', oauthProvider: 'google', oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    ...googleWorkspaceApiPolicy(['https://www.googleapis.com/auth/gmail.readonly']),
  };
  const googleNarrowed = applyConnectionCapabilityCeiling(google, binding(['https://www.googleapis.com/auth/calendar.readonly']));
  assert.deepEqual(googleNarrowed.kind === 'api' && googleNarrowed.oauthScopes, [], 'Google\'s capabilities are still its scopes');
});
