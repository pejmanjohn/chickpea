import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveApiConnectionsForTurn } from '../src/agents/slack-thread.ts';
import { apiOAuthSettingKeys, connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import {
  connectionAccountKeySlotSettingKey,
  connectionAccountSecretEnvVar,
  connectionAccountSlotSettingKeys,
  resolveConnectionAccountSecret,
  saveConnectionAccountSecret,
} from '../src/config/connector-secrets.ts';
import { resolveConnectionAccountMcpSecrets } from '../src/config/profile-mcp.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import type {
  ConnectionAccount,
  ConnectionAccountApiPolicy,
  ConnectionAccountMcpPolicy,
  ConnectionAccountPolicy,
  KeySending,
} from '../src/config/types.ts';
import { checkConnection } from '../src/connections/connection-check.ts';
import { mcpFailureReason } from '../src/connections/connection-reason.ts';
import type { RejectedCredential } from '../src/connections/connection-health.ts';
import { ConnectionCredentialUnavailableError, ConnectionKeyShapeUnsupportedError } from '../src/connections/errors.ts';
import {
  projectEffectiveApiConnections,
  projectEffectiveMcpConnections,
  resolveConnectionSecretForInvocation,
  resolveEffectiveConnectionAccounts,
} from '../src/connections/runtime.ts';
import { ConnectionAccountService, switchConnectionAccountToSignIn } from '../src/connections/store.ts';
import {
  agentConnections,
  agentConnectionWrites,
  apiConnectionsAfterWrite,
  type ManagementApiConnection,
} from '../src/management/agent-connections.ts';
import { saveKeyWhereChecked } from '../src/management/checked-key-write.ts';
import { testManagedConnection } from '../src/management/discovery.ts';
import { tryMcpKey } from '../src/management/key-in-chat.ts';
import { checkKey } from '../src/management/saved-key-check.ts';
import { saveTypedKey } from '../src/management/typed-key.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';

const WORKSPACE = 'T_SHAPES';
const AGENT = 'agent_shapes';
const CREATOR = 'membership_creator';
const QUERY_KEY: KeySending = { kind: 'parts', parts: [{ label: 'API key', query: 'key' }] };

function keyed(host: string, overrides: Partial<ConnectionAccountApiPolicy> = {}): ConnectionAccountApiPolicy {
  return {
    kind: 'api', allowedHosts: [host], pathPrefixes: ['/v1/'], headerName: 'Authorization', headerValuePrefix: 'Bearer ',
    allowedMethods: ['GET'], authMode: 'credential', ...overrides,
  };
}

/** A key in the `key` query parameter: Authorization with no prefix is its exact legacy projection. */
function queryKeyed(host: string): ConnectionAccountApiPolicy {
  const { headerValuePrefix: _prefix, ...unprefixed } = keyed(host);
  return { ...unprefixed, keySending: QUERY_KEY };
}

/** A query key sent only to its host's own paths, which this build doesn't send yet (U6b-6): the same legacy projection. */
function unsentKeyed(host: string): ConnectionAccountApiPolicy {
  return { ...queryKeyed(host), hostPaths: [{ host, pathPrefixes: ['/v1/'] }] };
}

/** Two keys to an MCP server, which this build doesn't send yet (U6b-4 sends key parts to an API only). */
const MCP_PARTS = { kind: 'parts' as const, parts: [{ label: 'Key', query: 'key' }, { label: 'Token', query: 'token' }] };
const UNSENT_MCP: ConnectionAccountMcpPolicy = {
  kind: 'mcp', url: 'https://automations.example.com/', transport: 'streamable-http', authMode: 'bearer',
  headerNames: [], keySending: MCP_PARTS, discoveredTools: [{ name: 'run' }], allowedTools: ['run'],
};

/** An identity store that says CREATOR is an active member of WORKSPACE. */
function activeIdentity() {
  const user = { id: 'user_creator', slackTeamId: WORKSPACE, slackUserId: 'U_CREATOR', displayName: 'Creator', contactEmail: null, createdAt: 1, updatedAt: 1 };
  const membership = { id: CREATOR, userId: user.id, organizationId: 'organization_shapes', role: 'owner' as const, status: 'active' as const, createdAt: 1, updatedAt: 1 };
  const binding = {
    id: 'binding_creator', provider: 'slack' as const, userId: user.id, membershipId: CREATOR, organizationId: 'organization_shapes',
    slackTeamId: WORKSPACE, slackUserId: user.slackUserId, betterAuthUserId: null, betterAuthMembershipId: null, revision: 1, createdAt: 1, updatedAt: 1,
  };
  return {
    getOrganization: async () => ({
      id: 'organization_shapes', displayName: 'Shapes', slackTeamId: WORKSPACE, authMode: 'slack_active' as const,
      canonicalAdminOrigin: 'https://chickpea.test', createdAt: 1, updatedAt: 1,
    }),
    getMembership: async () => membership,
    getMembershipAccessOverlay: async () => undefined,
    getUser: async () => user,
    resolveSlackIdentity: async () => ({ user, membership, binding }),
  };
}

function owner(): AuthPrincipal {
  return {
    userId: 'user_creator', membershipId: CREATOR, organizationId: 'organization_shapes', role: 'owner',
    authenticatorKind: 'test', credentialId: 'credential_creator', correlationId: 'shapes', machine: false,
  };
}

async function fixture() {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  await config.createAgent({
    id: AGENT, name: 'Shapes', instructions: 'Use the connections.', enabled: true, creatorMembershipId: CREATOR,
    editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await config.ensureWorkspaceInstallation({ workspaceId: WORKSPACE, transportMode: 'direct', defaultAgentId: AGENT });
  const add = async (providerId: string, policy: ConnectionAccountPolicy, lifecycle: ConnectionAccount['lifecycle'] = 'ready') => {
    const account = await config.putConnectionAccount({
      id: `connection_${providerId}`, workspaceId: WORKSPACE, ownerKind: 'team', createdByMembershipId: CREATOR,
      providerId, label: providerId, lifecycle, secretRefId: `secret_${providerId}`, policy,
    }, 0);
    await config.putAgentConnectionBinding({
      agentId: AGENT, connectionAccountId: account.id, providerId, allowedCapabilities: [], enabled: true,
    });
    return account;
  };
  const current = async (id: string) => (await config.listConnectionAccounts(WORKSPACE)).find((account) => account.id === id)!;
  const secretFor = (connectionAccountId: string) => resolveConnectionSecretForInvocation({
    config, settings, identity: activeIdentity(), workspaceId: WORKSPACE, agentId: AGENT, actorMembershipId: CREATOR, connectionAccountId,
  });
  return { config, settings, add, current, secretFor, close() { config.close(); settings.close(); } };
}

test('one API connection\'s empty slot drops only that connection, reported as key_missing; a stored new shape never mounts', async () => {
  const f = await fixture();
  try {
    const tickets = await f.add('tickets', keyed('tickets.example.com'));
    await saveConnectionAccountSecret(tickets.secretRefId, 'synthetic-tickets-key', undefined, f.settings);
    const billing = await f.add('billing', keyed('billing.example.com'));
    const maps = await f.add('maps', unsentKeyed('maps.example.com'));
    await f.settings.setSetting(connectionAccountKeySlotSettingKey(maps.secretRefId, 1), 'synthetic-maps-key');
    assert.deepEqual((await f.current(maps.id)).policy, unsentKeyed('maps.example.com'), 'stored as written');

    const effective = await resolveEffectiveConnectionAccounts({ config: f.config, workspaceId: WORKSPACE, agentId: AGENT, actorMembershipId: CREATOR });
    const connections = projectEffectiveApiConnections(effective);
    assert.deepEqual(connections.map(({ id }) => id).sort(), [billing.id, maps.id, tickets.id].sort());
    const missing: RejectedCredential[] = [];
    const resolved = await resolveApiConnectionsForTurn(AGENT, connections, undefined, {
      accountContext: { config: f.config, settings: f.settings, workspaceId: WORKSPACE, actorMembershipId: CREATOR, identity: activeIdentity() },
      reportMissingKey: (report) => missing.push(report),
    });
    assert.deepEqual(resolved.map(({ policy }) => policy.id), [tickets.id], 'the keyed connection still works; the others are left out');
    assert.deepEqual(resolved[0]?.connectors.map(({ headerValue }) => headerValue), ['Bearer synthetic-tickets-key']);
    assert.deepEqual(missing, [{ workspaceId: WORKSPACE, agentId: AGENT, actorMembershipId: CREATOR, connectionAccountId: billing.id }],
      'only the ready account with an empty slot is reported; the unsendable shape is not missing a key');

    await assert.rejects(f.secretFor(billing.id), ConnectionCredentialUnavailableError);
    await assert.rejects(f.secretFor(maps.id), ConnectionKeyShapeUnsupportedError, 'its v2 slot holds a key, and it is never returned');

    // The turn read maps while it was legacy-shaped; a write since then stored its two query keys.
    const { keySending: _readBefore, ...readAsLegacy } = connections.find(({ id }) => id === maps.id)!;
    const midTurn = await resolveApiConnectionsForTurn(AGENT, [connections.find(({ id }) => id === tickets.id)!, readAsLegacy], undefined, {
      accountContext: { config: f.config, settings: f.settings, workspaceId: WORKSPACE, actorMembershipId: CREATOR, identity: activeIdentity() },
      reportMissingKey: (report) => missing.push(report),
    });
    assert.deepEqual(midTurn.map(({ policy }) => policy.id), [tickets.id], 'the shape change drops that connection only');
    assert.equal(missing.length, 1, 'and it is not missing a key');
  } finally { f.close(); }
});

// U6b-3, review. Defect caught: a turn that read the connection as a header key sending its v2 query key as a bare
// header after a write since stored the query shape.
test('a connection the turn read as a header key, stored since as a query key, sends nothing', async () => {
  const f = await fixture();
  try {
    const maps = await f.add('maps', queryKeyed('maps.example.com'));
    await f.settings.setSetting(connectionAccountKeySlotSettingKey(maps.secretRefId, 1), 'synthetic-maps-key');
    const effective = await resolveEffectiveConnectionAccounts({ config: f.config, workspaceId: WORKSPACE, agentId: AGENT, actorMembershipId: CREATOR });
    const [live] = projectEffectiveApiConnections(effective);
    const { keySending: _readBefore, ...readAsLegacy } = live!;
    const context = { accountContext: { config: f.config, settings: f.settings, workspaceId: WORKSPACE, actorMembershipId: CREATOR, identity: activeIdentity() } };
    const [stale] = await resolveApiConnectionsForTurn(AGENT, [readAsLegacy], undefined, context);
    assert.equal(await stale?.connectors[0]?.authorize?.(), false, 'the old shape never sends the key');
    const [fresh] = await resolveApiConnectionsForTurn(AGENT, [live!], undefined, context);
    assert.deepEqual(fresh?.connectors.map(({ query }) => query), [[{ name: 'key', value: 'synthetic-maps-key' }]]);
    assert.equal(fresh?.connectors[0]?.headerValue, undefined, 'and in no header');
    assert.equal(await fresh?.connectors[0]?.authorize?.(), true);
  } finally { f.close(); }
});

// U8-2 sends client credentials; a person's sign-in (authorization code) waits for U8-3.
test('a stored custom sign-in by either grant mounts with its token only, and a token with no app it was minted by is never given', async () => {
  const f = await fixture();
  try {
    const signIn = (host: string, grant: 'authorization_code' | 'client_credentials'): ConnectionAccountApiPolicy => ({
      ...keyed(host), authMode: 'oauth', oauthProvider: 'custom', oauthGrant: grant, oauthScopes: ['read'],
      oauthServer: grant === 'client_credentials' ? { tokenEndpoint: `https://${host}/oauth/token` } : { issuer: `https://${host}/` },
      oauthAttemptId: '3c8e2f1a-9b4d-4e7f-8a6c-1d2e3f4a5b6c',
    });
    const tickets = await f.add('tickets', keyed('tickets.example.com'));
    await saveConnectionAccountSecret(tickets.secretRefId, 'synthetic-tickets-key', undefined, f.settings);
    const ledger = await f.add('ledger', signIn('ledger.example.com', 'authorization_code'));
    const shipping = await f.add('shipping', signIn('shipping.example.com', 'client_credentials'));
    for (const account of [ledger, shipping]) {
      // A token a later build stored, with no app it was minted by: neither is ever sent.
      await f.settings.setSetting(apiOAuthSettingKeys(connectionAccountOAuthRef(account.id))[2], JSON.stringify({
        provider: 'custom', grant: account.policy.kind === 'api' ? account.policy.oauthGrant : undefined, clientKind: 'registered',
        clientBinding: 'b'.repeat(43), oauthAttemptId: '3c8e2f1a-9b4d-4e7f-8a6c-1d2e3f4a5b6c', accessToken: 'synthetic-access',
        tokenType: 'Bearer', obtainedAt: Date.now(), tokenEndpoint: 'https://ledger.example.com/oauth/token',
      }));
    }

    const effective = await resolveEffectiveConnectionAccounts({ config: f.config, workspaceId: WORKSPACE, agentId: AGENT, actorMembershipId: CREATOR });
    const connections = projectEffectiveApiConnections(effective);
    assert.deepEqual(connections.find(({ id }) => id === ledger.id)?.oauthServer, { issuer: 'https://ledger.example.com/' }, 'projected as stored');
    assert.equal(connections.find(({ id }) => id === shipping.id)?.oauthGrant, 'client_credentials', 'and its grant');
    const missing: RejectedCredential[] = [];
    const resolved = await resolveApiConnectionsForTurn(AGENT, connections, undefined, {
      accountContext: { config: f.config, settings: f.settings, workspaceId: WORKSPACE, actorMembershipId: CREATOR, identity: activeIdentity() },
      reportMissingKey: (report) => missing.push(report),
      resolveOAuthToken: async () => { throw new Error('no token is resolved'); },
    });
    // U8-3: a person's sign-in by authorization code mounts as client credentials does.
    assert.deepEqual(resolved.map(({ policy }) => policy.id).sort(), [ledger.id, shipping.id, tickets.id].sort());
    for (const id of [ledger.id, shipping.id]) {
      const signedIn = resolved.find(({ policy }) => policy.id === id)!;
      assert.ok(signedIn.connectors.every((connector) => connector.token !== undefined && connector.headerValue === undefined),
        'a custom sign-in mounts a token resolved at each request, never a static header');
      assert.deepEqual(signedIn.connectors[0]!.token!.sent, [], 'and asks for none until a request does');
    }
    const mounted = resolved.find(({ policy }) => policy.id === shipping.id)!;
    assert.deepEqual(missing, []);
    const ledgerToken = resolved.find(({ policy }) => policy.id === ledger.id)!.connectors[0]!.token!;
    await assert.rejects(ledgerToken.current(), (error: Error & { failure?: string }) => error.failure === 'not_usable');
    assert.deepEqual(ledgerToken.sent, [], 'a token with no app it was minted by is never given');
    await assert.rejects(f.secretFor(ledger.id), ConnectionCredentialUnavailableError, 'a sign-in has no key to read');
    const check = (id: string) => testManagedConnection({
      agentId: AGENT, connectionId: id, actor: { workspaceId: WORKSPACE, actorMembershipId: CREATOR },
      failedRenewal: 'report', config: f.config, identity: activeIdentity(), settings: f.settings,
    });
    const ledgerCheck = await check(ledger.id);
    assert.equal(ledgerCheck.kind, 'inconclusive', 'a stored token with no app it was minted by is never sent');
    assert.match('reason' in ledgerCheck ? ledgerCheck.reason!.summary : '', /has no sign-in Chickpea can use right now/);
    const shippingCheck = await check(shipping.id);
    assert.equal(shippingCheck.kind, 'inconclusive', 'a stored token with no app it was minted by is never sent');
    assert.match('reason' in shippingCheck ? shippingCheck.reason!.summary : '', /has no OAuth app Chickpea can use right now/);
    // With an app and a usable token stored, the mounted connection gives its token.
    const { clientCredentialsClient, customApiOAuthClientRaw, oauthClientBinding } = await import('../src/config/api-oauth-custom.ts');
    const appRaw = customApiOAuthClientRaw(clientCredentialsClient({
      clientId: 'shipping-m2m', clientSecret: 'synthetic-shipping-secret', tokenEndpoint: 'https://shipping.example.com/oauth/token',
    }));
    const [clientKey, , tokensKey] = apiOAuthSettingKeys(connectionAccountOAuthRef(shipping.id));
    await f.settings.setSetting(clientKey, appRaw);
    await f.settings.setSetting(tokensKey, JSON.stringify({
      provider: 'custom', grant: 'client_credentials', clientKind: 'registered', clientBinding: oauthClientBinding(appRaw),
      oauthAttemptId: '3c8e2f1a-9b4d-4e7f-8a6c-1d2e3f4a5b6c', accessToken: 'synthetic-shipping-access', tokenType: 'Bearer',
      expiresIn: 3_600, obtainedAt: Date.now(), tokenEndpoint: 'https://shipping.example.com/oauth/token',
    }));
    assert.equal(await mounted.connectors[0]!.token!.current(), 'synthetic-shipping-access');
    // The connection moves after the turn mounted it: the turn's token is never given for the old route (U8-2 delta N3).
    const current = (await f.config.listConnectionAccounts(WORKSPACE)).find(({ id }) => id === shipping.id)!;
    if (current.policy.kind !== 'api') throw new Error('API account expected');
    await f.config.putConnectionAccount({ ...current, policy: { ...current.policy, allowedHosts: ['elsewhere.example.com'] } }, current.revision);
    await assert.rejects(mounted.connectors[0]!.token!.current(), (error: Error & { failure?: string }) => error.failure === 'not_usable');
  } finally { f.close(); }
});

test('a check of a stored new shape sends nothing, and MCP key headers refuse it before reading any key', async () => {
  const check = await checkConnection({
    kind: 'api',
    connection: unsentKeyed('maps.example.com'),
    credential: 'synthetic-maps-key',
  }, { cloudflare: false, timeoutMs: 1 });
  assert.equal(check.kind, 'inconclusive');
  assert.equal(check.url, '');
  assert.match(check.reason.summary, /can't send this connection's key yet, so nothing was sent/);

  const [server] = projectEffectiveMcpConnections([{
    account: {
      id: 'connection_automations', workspaceId: WORKSPACE, revision: 1, ownerKind: 'team', createdByMembershipId: CREATOR,
      providerId: 'automations', label: 'Automations', policy: UNSENT_MCP, secretRefId: 'secret_automations', lifecycle: 'ready', createdAt: 1, updatedAt: 1,
    },
    binding: { agentId: AGENT, connectionAccountId: 'connection_automations', providerId: 'automations', allowedCapabilities: [], enabled: true, createdAt: 1, updatedAt: 1 },
    policy: UNSENT_MCP,
    scope: 'team',
  }]);
  assert.deepEqual(server?.keySending, MCP_PARTS);
  let read = false;
  await assert.rejects(resolveConnectionAccountMcpSecrets(server!, async () => { read = true; return 'synthetic'; }), ConnectionKeyShapeUnsupportedError);
  assert.equal(read, false);
});

function written(connection: ReturnType<typeof agentConnections>['apiConnections'][number]): ManagementApiConnection {
  const { lifecycleStatus: _s, statusText: _t, keySending: _k, hostPaths: _h, identity: _i, ...client } = connection;
  return client;
}

test('an orphan v2 key an older build left behind is deleted when a later edit moves the policy into its family', async () => {
  const f = await fixture();
  try {
    // An older build changed the hosts of a query-key connection: it stripped the new field, tombstoned only
    // .credential, and left the row legacy-shaped and pending with the old key still in .key.1.
    const { keySending: _stripped, ...legacy } = queryKeyed('new-billing.example.com');
    const stripped = await f.add('billing', legacy, 'pending');
    const orphan = connectionAccountKeySlotSettingKey(stripped.secretRefId, 1);
    await f.settings.setSetting(orphan, 'synthetic-orphan-key');

    const lanes = agentConnections(await f.config.listConnectionAccounts(WORKSPACE), await f.config.listAgentConnectionBindings(AGENT), CREATOR);
    const [stored] = lanes.apiConnections;
    const desired = apiConnectionsAfterWrite(lanes.apiConnections, [{ ...written(stored!), keySending: QUERY_KEY }]);
    const [write] = agentConnectionWrites(lanes, { apiConnections: desired }, 'destination');
    assert.ok(write?.kind === 'update');
    assert.equal(write.resetCredential, true, 'moving into the v2 family is a new destination');
    const service = new ConnectionAccountService({ config: f.config, settings: f.settings });
    await service.updateForAgent({
      principal: owner(), agentId: AGENT, connectionAccountId: stripped.id, expectedRevision: stripped.revision,
      label: write.label, policy: write.policy, resetCredential: write.resetCredential,
    });
    assert.equal(await f.settings.getSetting(orphan), undefined, 'the orphan is gone before the policy could send it');
    const after = await f.current(stripped.id);
    assert.deepEqual(after.policy.kind === 'api' && after.policy.keySending, QUERY_KEY);
    assert.equal(after.lifecycle, 'pending');
    await assert.rejects(f.secretFor(after.id), /not available|support/, 'and this build sends no v2 key');
  } finally { f.close(); }
});

test('every account write keeps the new fields beside legacy fields that still say them; a sign-in switch drops them', async () => {
  const f = await fixture();
  try {
    const automations = await f.add('automations', UNSENT_MCP);
    const demoted = await f.config.putConnectionAccount({ ...automations, lifecycle: 'needs_attention' }, automations.revision);
    assert.deepEqual(demoted.policy.kind === 'mcp' && demoted.policy.keySending, MCP_PARTS);
    const { credentialHeaderName: _h, credentialValuePrefix: _p, credentialOptional: _o, ...oauth } = UNSENT_MCP;
    const switched = await switchConnectionAccountToSignIn(f.config, demoted, {
      ...oauth, authMode: 'oauth', headerNames: [], discoveredTools: [], allowedTools: [],
    }, demoted.revision);
    assert.equal(switched.policy.kind === 'mcp' && switched.policy.keySending, undefined);

    const maps = await f.add('maps', queryKeyed('maps.example.com'));
    const moved = await f.config.putConnectionAccount({ ...maps, policy: { ...queryKeyed('maps.example.com'), headerName: 'X-Maps-Key' } }, maps.revision);
    assert.equal(moved.policy.kind === 'api' && moved.policy.keySending, undefined, 'a legacy writer moved the header');
  } finally { f.close(); }
});

test('a v2 shape is refused while the environment overrides the legacy slot, and a v2 policy reads no legacy key', async () => {
  const f = await fixture();
  const variable = connectionAccountSecretEnvVar('secret_maps');
  try {
    process.env[variable] = 'synthetic-override';
    await assert.rejects(
      f.add('maps', queryKeyed('maps.example.com')),
      /key in the deployment environment/,
    );
    const legacy = await f.add('maps', keyed('maps.example.com'));
    assert.equal(await resolveConnectionAccountSecret(legacy, undefined, f.settings), 'synthetic-override');
    await saveConnectionAccountSecret(legacy.secretRefId, 'synthetic-legacy-key', undefined, f.settings);
    const v2 = { ...legacy, policy: queryKeyed('maps.example.com') };
    assert.equal(await resolveConnectionAccountSecret(v2, undefined, f.settings), undefined,
      'neither the override nor .credential answers for a policy whose keys live in the v2 slots');
  } finally {
    delete process.env[variable];
    f.close();
  }
});

async function slotValues(settings: SqliteSettingsStore, secretRefId: string) {
  return Promise.all(connectionAccountSlotSettingKeys(secretRefId).map((key) => settings.getSetting(key)));
}

test('a key typed for a shape this build does not send is never saved, checked or not', async () => {
  const f = await fixture();
  try {
    const maps = await f.add('maps', unsentKeyed('maps.example.com'), 'pending');
    const [binding] = await f.config.listAgentConnectionBindings(AGENT);
    const stores = { config: f.config, settings: f.settings };
    const options = { surface: 'admin' as const, retired: async () => false, now: 1_800_000_000_000 };
    const reason = mcpFailureReason(new ConnectionKeyShapeUnsupportedError(), { host: 'maps.example.com' });
    // A check that didn't answer 2xx would hold a pending key; Admin treats a connection with no read as checked.
    // A check's changes never make a stored v2 policy savable, even if they name a legacy one.
    const { keySending: _v2, ...legacy } = unsentKeyed('maps.example.com');
    for (const check of [{ ok: false as const, reason }, { ok: true as const }, { ok: true as const, changes: { policy: legacy } }]) {
      await assert.rejects(saveTypedKey(stores, { account: maps, binding: binding! }, 'synthetic-typed-key', check, options),
        ConnectionKeyShapeUnsupportedError);
    }
    assert.deepEqual(await slotValues(f.settings, maps.secretRefId), [undefined, undefined, undefined, undefined, undefined]);
    assert.deepEqual(await f.current(maps.id), maps, 'the account is as it was');

    // A ready connection is marked ready before its slot is written, so the refusal comes first.
    const weather = await f.add('weather', unsentKeyed('weather.example.com'));
    const weatherBinding = (await f.config.listAgentConnectionBindings(AGENT)).find(({ connectionAccountId }) => connectionAccountId === weather.id)!;
    const { keySending: _weatherV2, ...weatherLegacy } = unsentKeyed('weather.example.com');
    await assert.rejects(saveTypedKey(stores, { account: weather, binding: weatherBinding }, 'synthetic-typed-key',
      { ok: true, changes: { policy: weatherLegacy } }, options), ConnectionKeyShapeUnsupportedError);
    assert.deepEqual(await f.current(weather.id), weather, 'the ready account is as it was');

    // The slot write itself refuses, for every caller: Replace key, the catalog replacement, the typed save.
    await assert.rejects(saveKeyWhereChecked(stores, maps, 'synthetic-typed-key', async () => false), ConnectionKeyShapeUnsupportedError);
    const service = new ConnectionAccountService({ config: f.config, settings: f.settings });
    await assert.rejects(service.setCredentialForAgent({
      principal: owner(), agentId: AGENT, connectionAccountId: maps.id, expectedRevision: maps.revision, credential: 'synthetic-typed-key',
    }), ConnectionKeyShapeUnsupportedError);
    assert.deepEqual(await slotValues(f.settings, maps.secretRefId), [undefined, undefined, undefined, undefined, undefined]);
    await assert.rejects(service.createForAgent({
      principal: owner(), agentId: AGENT, workspaceId: WORKSPACE, ownerKind: 'team', providerId: 'forecast',
      label: 'Forecast', policy: unsentKeyed('forecast.example.com'), credential: 'synthetic-created-key',
    }), ConnectionKeyShapeUnsupportedError);
    assert.equal((await f.config.listConnectionAccounts(WORKSPACE)).some(({ providerId }) => providerId === 'forecast'), false);
  } finally { f.close(); }
});

test('an MCP key check of a shape this build does not send answers why, with nothing sent', async () => {
  const f = await fixture();
  try {
    const automations = await f.add('automations', UNSENT_MCP, 'pending');
    const [binding] = await f.config.listAgentConnectionBindings(AGENT);
    const checked = await checkKey({
      account: automations, binding: binding!, policy: UNSENT_MCP, replacement: false,
      unchanged: async () => true, credential: 'synthetic-automations-key',
    }, { discoverMcp: async () => { throw new Error('nothing is sent'); } });
    assert.equal(checked.kind, 'fails');
    assert.match(checked.kind === 'fails' ? checked.reason.summary : '', /can't send this connection's key yet, so nothing was sent/);
    assert.equal(checked.kind === 'fails' && checked.reason.evidence.host, 'automations.example.com');

    // A key pasted in Slack chat for the same server.
    const tried = await tryMcpKey({
      kind: 'mcp', agentId: AGENT, actor: { workspaceId: WORKSPACE, actorMembershipId: CREATOR },
      credential: { kind: 'key', key: 'synthetic-pasted-key', within: { connectionId: automations.id, revision: automations.revision } },
      config: f.config, settings: f.settings, identity: activeIdentity(),
      connectionCheck: { discoverMcp: async () => { throw new Error('nothing is sent'); } },
    });
    assert.equal(tried.kind, 'inconclusive');
    assert.match('reason' in tried ? tried.reason?.summary ?? '' : '', /can't send this connection's key yet, so nothing was sent/);
  } finally { f.close(); }
});

test('a row already in the v2 slots can still be turned off while the override is set; a drop by a legacy writer is logged', async () => {
  const f = await fixture();
  const variable = connectionAccountSecretEnvVar('secret_maps');
  const warnings: string[] = [];
  const warn = console.warn;
  try {
    const maps = await f.add('maps', queryKeyed('maps.example.com'));
    process.env[variable] = 'synthetic-override';
    const demoted = await f.config.putConnectionAccount({ ...maps, lifecycle: 'needs_attention' }, maps.revision);
    assert.equal(demoted.lifecycle, 'needs_attention');
    assert.deepEqual(demoted.policy.kind === 'api' && demoted.policy.keySending, QUERY_KEY);
    delete process.env[variable];

    console.warn = (line: unknown) => { warnings.push(String(line)); };
    await f.config.putConnectionAccount({ ...demoted, policy: { ...queryKeyed('maps.example.com'), headerName: 'X-Maps-Key' } }, demoted.revision);
    const automations = await f.add('automations', UNSENT_MCP);
    await switchConnectionAccountToSignIn(f.config, automations, {
      ...UNSENT_MCP, authMode: 'oauth', headerNames: [], discoveredTools: [], allowedTools: [],
    }, automations.revision);
    console.warn = warn;
    assert.deepEqual(warnings.map((line) => JSON.parse(line)), [
      { event: 'chickpea.key_sending.dropped', connectionAccountId: maps.id, lifecycle: 'needs_attention' },
    ], 'the legacy writer\'s drop is logged; the switch to a sign-in is not');
  } finally {
    console.warn = warn;
    delete process.env[variable];
    f.close();
  }
});
