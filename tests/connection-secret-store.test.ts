import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { apiOAuthSettingKeys, connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import {
  ConnectionSecretSettingsStore,
  ConnectionSecretUnreadableError,
  connectionSecretCredentialKey,
  connectionSecretCustody,
  isConnectionSecretSettingKey,
  withConnectionSecretCustody,
} from '../src/config/connection-secret-store.ts';
import {
  clearConnectorCredential,
  connectionAccountKeySlotSettingKey,
  connectionAccountSecretEnvVar,
  connectionAccountSecretSettingKey,
  connectionAccountSlotSettingKeys,
  connectorCredentialSettingKey,
  connectorSecretCleanupMarkerKey,
  describeConnectorCredentialSource,
  resolveConnectionAccountSecret,
  resolveConnectorCredential,
  saveConnectionAccountSecret,
  saveConnectorCredential,
  tombstoneConnectionAccountSecret,
} from '../src/config/connector-secrets.ts';
import { deleteMcpOAuthSettings, mcpOAuthSettingKeys } from '../src/config/mcp-oauth.ts';
import {
  deleteMcpSecrets,
  describeMcpSecretSources,
  finishMcpSecretCleanup,
  mcpBearerSettingKey,
  mcpHeaderSettingKey,
  mcpSecretCleanupMarkerKey,
  resolveMcpSecrets,
  saveMcpSecrets,
  stageMcpSecretCleanup,
} from '../src/config/mcp-secrets.ts';
import { CfSettingsStore, StateStoreDisconnectedError } from '../src/config/cf-state-proxies.ts';
import {
  SettingsStoreLogic,
  SqliteSettingsStore,
  type CredentialSettingsPatch,
  type ReplaceEncryptedCredentialRevisionInput,
  type SettingsPatch,
} from '../src/config/settings-store.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import { closeNodeStateStores, getSettingsStore, type PlatformEnv } from '../src/config/state-backend.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { buildTagStateStores, localGatewayAppStores, localSettingsPort } from '../src/state/tag-state-stores.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { isCredentialKeyringUnavailable, generateCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { encryptedSettingsStore, TEST_CONNECTION_KEYRING } from './helpers/connection-secrets.ts';
import { withEnv } from './helpers/env.ts';

function credentialRef(seed: string) {
  const digest = createHash('sha256').update(seed).digest('hex');
  return {
    agentId: 'agent_secrets',
    connectionId: `conn-${seed}`,
    credentialRef: `connection_${digest.slice(0, 32)}`,
    credentialBinding: `test:${digest}`,
  };
}

const API = credentialRef('api');
const MCP = credentialRef('mcp');
const ACCOUNT = 'secret_account_one';
const ACCOUNT_KEY = connectionAccountSecretSettingKey(ACCOUNT);

/** What is on disk for one settings key: its plaintext row and its encrypted revision. */
async function stored(store: ReturnType<typeof encryptedSettingsStore>, key: string) {
  return {
    plaintext: await store.raw.getSetting(key),
    encrypted: await store.raw.getEncryptedCredentialRevision(connectionSecretCredentialKey(key)),
  };
}

/**
 * Both forms at once, as a write on the base build leaves them during an
 * update: the encrypted `value`, and a stale plaintext row under it. This
 * build's own plaintext write would drop the revision, so the revision is
 * put back beside the row.
 */
async function shadowed(store: ReturnType<typeof encryptedSettingsStore>, key: string, value: string) {
  await store.setSetting(key, value);
  const revision = (await store.raw.getEncryptedCredentialRevision(connectionSecretCredentialKey(key)))!;
  await store.raw.setSetting(key, `${value}-old`);
  await store.raw.applyCredentialSettingsPatch({ putCredentials: [{
    key: revision.key, revision: revision.revision, contextId: revision.contextId, envelope: revision.envelope,
  }] });
  const { plaintext, encrypted } = await stored(store, key);
  assert.ok(plaintext && encrypted, `${key} has both forms`);
}

test('every key a connection secret is stored under is classified, and nothing else is', () => {
  const mcpOAuth = mcpOAuthSettingKeys(MCP);
  const apiOAuth = apiOAuthSettingKeys(API);
  const accountMcpOAuth = mcpOAuthSettingKeys(connectionAccountOAuthRef('connection_docs'));
  const accountApiOAuth = apiOAuthSettingKeys(connectionAccountOAuthRef('connection_calendar'));
  // A reference without a credential still names an OAuth record.
  const unboundMcpOAuth = mcpOAuthSettingKeys({ agentId: MCP.agentId, connectionId: MCP.connectionId });
  const unboundApiOAuth = apiOAuthSettingKeys({ agentId: API.agentId, connectionId: API.connectionId });
  const secrets = [
    ACCOUNT_KEY,
    connectorCredentialSettingKey(API),
    mcpBearerSettingKey(MCP),
    mcpHeaderSettingKey(MCP, 'X-Api-Key'),
    mcpHeaderSettingKey(MCP, 'x.dotted'),
    ...[mcpOAuth, apiOAuth, accountMcpOAuth, accountApiOAuth, unboundMcpOAuth, unboundApiOAuth]
      .flatMap(([client, pending, tokens]) => [client, pending, tokens]),
  ];
  const plain = [
    mcpOAuth[3], mcpOAuth[4], apiOAuth[3], accountMcpOAuth[3], accountMcpOAuth[4], accountApiOAuth[3],
    unboundMcpOAuth[3], unboundMcpOAuth[4], unboundApiOAuth[3],
    mcpSecretCleanupMarkerKey(MCP.agentId),
    connectorSecretCleanupMarkerKey(API.agentId),
    'connection-oauth-continuation.abc',
    'mcp-secret-cleanup.agent_secrets',
    'browser.logins.v1',
    'provider.anthropic.apiKey',
  ];
  assert.deepEqual(secrets.filter((key) => !isConnectionSecretSettingKey(key)), []);
  assert.deepEqual(plain.filter(isConnectionSecretSettingKey), []);
});

test('a saved secret is written encrypted only, and reads back', async () => {
  const store = encryptedSettingsStore();
  await saveConnectionAccountSecret(ACCOUNT, 'sk-synthetic-account', undefined, store, 'system');
  await saveConnectorCredential(API, 'sk-synthetic-api', undefined, store, 'system');
  await saveMcpSecrets(MCP, { bearerToken: 'synthetic-bearer', headers: { 'X-Api-Key': 'synthetic-header' } },
    undefined, store, 'system');

  for (const [key, value] of [
    [ACCOUNT_KEY, 'sk-synthetic-account'],
    [connectorCredentialSettingKey(API), 'sk-synthetic-api'],
    [mcpBearerSettingKey(MCP), 'synthetic-bearer'],
    [mcpHeaderSettingKey(MCP, 'X-Api-Key'), 'synthetic-header'],
  ] as const) {
    const { plaintext, encrypted } = await stored(store, key);
    assert.equal(plaintext, undefined, `${key} has no plaintext row`);
    assert.ok(encrypted, `${key} has an encrypted revision`);
    assert.equal(JSON.stringify(encrypted).includes(value), false);
  }
  assert.equal(await resolveConnectionAccountSecret({ secretRefId: ACCOUNT }, undefined, store), 'sk-synthetic-account');
  assert.equal(await resolveConnectorCredential(API, undefined, store), 'sk-synthetic-api');
  assert.deepEqual(await resolveMcpSecrets(MCP, ['X-Api-Key'], undefined, store), {
    bearer: 'synthetic-bearer',
    headers: { 'X-Api-Key': 'synthetic-header' },
  });
  assert.deepEqual(
    (await store.raw.censusEncryptedCredentialRevisions()).map(({ credentialClass, count }) => [credentialClass, count]),
    [['connection_secret', 4]],
  );
});

test('a plaintext secret an earlier release stored still works at runtime and in checks', async () => {
  const store = encryptedSettingsStore();
  // As the previous release wrote them: plain settings rows.
  await store.raw.setSetting(ACCOUNT_KEY, 'sk-legacy-account');
  await store.raw.setSetting(connectorCredentialSettingKey(API), 'sk-legacy-api');
  await store.raw.setSetting(mcpBearerSettingKey(MCP), 'legacy-bearer');
  await store.raw.setSetting(mcpHeaderSettingKey(MCP, 'X-Api-Key'), 'legacy-header');

  assert.equal(await resolveConnectionAccountSecret({ secretRefId: ACCOUNT }, undefined, store), 'sk-legacy-account');
  assert.equal(await resolveConnectorCredential(API, undefined, store), 'sk-legacy-api');
  assert.equal(await describeConnectorCredentialSource(API, undefined, store), 'stored');
  assert.deepEqual(await resolveMcpSecrets(MCP, ['X-Api-Key'], undefined, store), {
    bearer: 'legacy-bearer',
    headers: { 'X-Api-Key': 'legacy-header' },
  });
  assert.deepEqual(await describeMcpSecretSources(MCP, ['X-Api-Key'], undefined, store), {
    bearer: 'stored',
    headers: { 'X-Api-Key': 'stored' },
  });
  // Reading leaves the old row as it was.
  assert.deepEqual(await stored(store, ACCOUNT_KEY), { plaintext: 'sk-legacy-account', encrypted: undefined });
});

test('replacing a plaintext secret stores the new one encrypted and retires the old row', async () => {
  const store = encryptedSettingsStore();
  await store.raw.setSetting(ACCOUNT_KEY, 'sk-legacy-account');
  await saveConnectionAccountSecret(ACCOUNT, 'sk-replacement', undefined, store, 'system');
  const { plaintext, encrypted } = await stored(store, ACCOUNT_KEY);
  assert.equal(plaintext, undefined);
  assert.ok(encrypted);
  assert.equal(await resolveConnectionAccountSecret({ secretRefId: ACCOUNT }, undefined, store), 'sk-replacement');
});

test('disconnect and remove delete both forms of a secret', async () => {
  const store = encryptedSettingsStore();
  const both = (key: string, value: string) => shadowed(store, key, value);
  const gone = async (key: string) => assert.deepEqual(await stored(store, key), {
    plaintext: undefined, encrypted: undefined,
  }, `${key} is gone in both forms`);

  await both(ACCOUNT_KEY, 'account');
  await tombstoneConnectionAccountSecret(ACCOUNT, undefined, store, 'system');
  await gone(ACCOUNT_KEY);

  await both(connectorCredentialSettingKey(API), 'api');
  await clearConnectorCredential(API, undefined, store, 'system');
  await gone(connectorCredentialSettingKey(API));

  await both(mcpBearerSettingKey(MCP), 'bearer');
  await both(mcpHeaderSettingKey(MCP, 'X-Api-Key'), 'header');
  await deleteMcpSecrets(MCP, ['X-Api-Key'], undefined, store, 'system');
  await gone(mcpBearerSettingKey(MCP));
  await gone(mcpHeaderSettingKey(MCP, 'X-Api-Key'));

  const [client, pending, tokens] = mcpOAuthSettingKeys(MCP);
  for (const key of [client, pending, tokens]) await both(key, JSON.stringify({ synthetic: key }));
  await deleteMcpOAuthSettings(MCP, store, 'system');
  for (const key of [client, pending, tokens]) await gone(key);

  // Agent deletion: the cleanup marker names keys, and finishing it removes both forms.
  await both(mcpBearerSettingKey(MCP), 'bearer');
  await stageMcpSecretCleanup(MCP.agentId, [mcpBearerSettingKey(MCP)], store);
  assert.equal(await finishMcpSecretCleanup(MCP.agentId, store), true);
  await gone(mcpBearerSettingKey(MCP));
});

test('every slot of an account, in both families, is a connection secret, and a tombstone deletes all five in both forms', async () => {
  const slots = connectionAccountSlotSettingKeys(ACCOUNT);
  assert.deepEqual(slots, [ACCOUNT_KEY, ...[1, 2, 3, 4].map((n) => `connection-account.${ACCOUNT}.key.${n}`)]);
  for (const key of slots) assert.equal(isConnectionSecretSettingKey(key), true, key);
  for (const key of [`connection-account.${ACCOUNT}.key.0`, `connection-account.${ACCOUNT}.key.5`, `connection-account.${ACCOUNT}.keys`]) {
    assert.equal(isConnectionSecretSettingKey(key), false, key);
  }
  assert.throws(() => connectionAccountKeySlotSettingKey(ACCOUNT, 5), /slot is invalid/);

  const store = encryptedSettingsStore();
  for (const key of slots) await shadowed(store, key, `synthetic ${key}`);
  await tombstoneConnectionAccountSecret(ACCOUNT, undefined, store, 'system');
  for (const key of slots) {
    assert.deepEqual(await stored(store, key), { plaintext: undefined, encrypted: undefined }, `${key} is gone in both forms`);
  }
  // Deleting a slot that holds nothing is harmless.
  await tombstoneConnectionAccountSecret(ACCOUNT, undefined, store, 'system');
});

test('an encrypted secret wins over a plaintext row, and one that will not open never falls back', async () => {
  const store = encryptedSettingsStore();
  await shadowed(store, ACCOUNT_KEY, 'current');
  assert.equal(await resolveConnectionAccountSecret({ secretRefId: ACCOUNT }, undefined, store), 'current');

  const otherKeyring = encryptedSettingsStore({ raw: store.raw, keyring: generateCredentialKeyring('other') });
  await assert.rejects(otherKeyring.getSetting(ACCOUNT_KEY), ConnectionSecretUnreadableError);
  const otherInstallation = encryptedSettingsStore({ raw: store.raw, installationId: 'inst_other' });
  await assert.rejects(otherInstallation.getSetting(ACCOUNT_KEY), ConnectionSecretUnreadableError);
});

test('a revision copied onto another secret\'s key does not open there', async () => {
  const store = encryptedSettingsStore();
  await saveConnectionAccountSecret(ACCOUNT, 'one', undefined, store, 'system');
  const copied = (await store.raw.getEncryptedCredentialRevision(connectionSecretCredentialKey(ACCOUNT_KEY)))!;
  const target = connectionAccountSecretSettingKey('secret_account_two');
  await store.raw.replaceEncryptedCredentialRevision({
    key: connectionSecretCredentialKey(target),
    expectedRevision: null,
    revision: copied.revision,
    contextId: copied.contextId,
    envelope: copied.envelope,
  });
  await assert.rejects(store.getSetting(target), ConnectionSecretUnreadableError);
});

test('a compare-and-set on a secret compares its value and fences the revision it read', async () => {
  const store = encryptedSettingsStore();
  const [, , tokens, , lease] = mcpOAuthSettingKeys(MCP);
  await store.raw.setSetting(tokens, 'tokens-v1');
  // A plaintext value is compared as stored, and replacing it retires the row.
  assert.equal(await store.applySettingsPatch({
    expected: { key: tokens, value: 'tokens-v0' },
    set: [{ key: tokens, value: 'tokens-v2' }],
  }), false);
  assert.equal(await store.applySettingsPatch({
    expected: { key: tokens, value: 'tokens-v1' },
    set: [{ key: tokens, value: 'tokens-v2' }],
    delete: [lease],
  }), true);
  assert.deepEqual((await stored(store, tokens)).plaintext, undefined);
  assert.equal(await store.getSetting(tokens), 'tokens-v2');

  // An encrypted value: equal value, then a lost race on the revision.
  const revision = (await stored(store, tokens)).encrypted!.revision;
  assert.equal(await store.raw.applyCredentialSettingsPatch({
    expectedCredentials: [{ key: connectionSecretCredentialKey(tokens), revision: 'cs_not_the_one' }],
    delete: [tokens],
    deleteCredentials: [connectionSecretCredentialKey(tokens)],
  }), false);
  assert.equal((await stored(store, tokens)).encrypted?.revision, revision, 'a failed fence writes nothing');
  assert.equal(await store.applySettingsPatch({
    expected: { key: tokens, value: 'tokens-v2' },
    delete: [tokens],
  }), true);
  assert.deepEqual(await stored(store, tokens), { plaintext: undefined, encrypted: undefined });

  // A fence that fails on a plain key writes no secret either.
  await store.raw.setSetting(lease, 'held');
  assert.equal(await store.applySettingsPatch({
    expectedAll: [{ key: lease, value: 'free' }],
    set: [{ key: tokens, value: 'tokens-v3' }],
  }), false);
  assert.equal(await store.getSetting(tokens), undefined);
});

test('an empty secret is no secret, and a large one round-trips in parts', async () => {
  const store = encryptedSettingsStore();
  await store.raw.setSetting(ACCOUNT_KEY, 'legacy');
  await store.setSetting(ACCOUNT_KEY, '');
  assert.deepEqual(await stored(store, ACCOUNT_KEY), { plaintext: undefined, encrypted: undefined });

  const [, , tokens] = mcpOAuthSettingKeys(MCP);
  // A surrogate pair straddles the first part boundary.
  const large = `${'a'.repeat(16_383)}😀${'b'.repeat(40_000)}`;
  await store.setSetting(tokens, large);
  assert.equal(await store.getSetting(tokens), large);
  await assert.rejects(store.setSetting(tokens, 'x'.repeat(16_384 * 4 + 1)), /too large/);
});

test('a batch read mixes plain settings, encrypted secrets and plaintext secrets', async () => {
  const store = encryptedSettingsStore();
  await store.setSetting('browser.logins.v1', '[]');
  await saveConnectorCredential(API, 'encrypted-api', undefined, store, 'system');
  await store.raw.setSetting(ACCOUNT_KEY, 'plaintext-account');
  assert.deepEqual(
    await store.getSettings(['browser.logins.v1', connectorCredentialSettingKey(API), ACCOUNT_KEY, 'missing']),
    ['[]', 'encrypted-api', 'plaintext-account', undefined],
  );
});

test('the deployment env override still wins over a stored secret', async () => {
  const store = encryptedSettingsStore();
  await saveConnectionAccountSecret(ACCOUNT, 'stored', undefined, store, 'system');
  await withEnv({ [connectionAccountSecretEnvVar(ACCOUNT)]: 'from-env' }, async () => {
    assert.equal(await resolveConnectionAccountSecret({ secretRefId: ACCOUNT }, undefined, store), 'from-env');
  });
  assert.equal(await resolveConnectionAccountSecret({ secretRefId: ACCOUNT }, undefined, store), 'stored');
});

test('without its keyring, a secret is neither saved nor read, while a plaintext one still reads', async () => {
  await withEnv({ CHICKPEA_CREDENTIAL_KEYRING_PATH: undefined, SLACK_STATE_DB_PATH: ':memory:' }, async () => {
    const raw = new SqliteSettingsStore(':memory:');
    const store = withConnectionSecretCustody(raw, connectionSecretCustody(undefined));
    await raw.setSetting(connectorCredentialSettingKey(API), 'plaintext-api');
    assert.equal(await resolveConnectorCredential(API, undefined, store), 'plaintext-api');
    await assert.rejects(
      saveConnectionAccountSecret(ACCOUNT, 'value', undefined, store, 'system'),
      (error) => isCredentialKeyringUnavailable(error),
    );
    assert.equal(await raw.getSetting(ACCOUNT_KEY), undefined, 'nothing is written in the clear instead');
  });
});

/** A Worker's stub of a state store on the current build, or on the base build that lacks the credential patch. */
function stateStoreStub(logic: SettingsStoreLogic, build: 'current' | 'base'): TagStateRpc {
  // The base build's plaintext writes leave an encrypted revision alone.
  if (build === 'base') Object.assign(logic, { dropConnectionSecretRevision: () => undefined });
  const answer = <T>(read: () => T) => Promise.resolve({ ok: true as const, value: read() });
  return {
    settingGet: (key: string) => answer(() => logic.getSetting(key) ?? null),
    settingGetMany: (keys: string[]) => answer(() => logic.getSettings(keys).map((value) => value ?? null)),
    settingSet: (key: string, value: string) => answer(() => { logic.setSetting(key, value); return null; }),
    settingDelete: (key: string) => answer(() => { logic.deleteSetting(key); return null; }),
    settingApplyPatch: (patch: SettingsPatch) => answer(() => logic.applySettingsPatch(patch)),
    encryptedCredentialGet: (key: string) => answer(() => logic.getEncryptedCredentialRevision(key) ?? null),
    encryptedCredentialReplace: (input: ReplaceEncryptedCredentialRevisionInput) =>
      answer(() => logic.replaceEncryptedCredentialRevision(input) ?? null),
    encryptedCredentialDelete: (key: string, revision: string) =>
      answer(() => logic.deleteEncryptedCredentialRevision(key, revision)),
    ...(build === 'current'
      ? { encryptedCredentialPatch: (patch: CredentialSettingsPatch) => answer(() => logic.applyCredentialSettingsPatch(patch)) }
      : {}),
  } as unknown as TagStateRpc;
}

// Defects caught: a new Worker failing every secret write against a state
// store a deploy still holds on the base build, and a fallback that writes a
// secret in the clear, skips a fence, or leaves a plaintext row behind.
test('a state store still on the base build gets the same secret writes, fenced, in steps', async (t) => {
  const logged: unknown[] = [];
  t.mock.method(console, 'info', (record: unknown) => { logged.push(record); });
  const [, , tokens] = mcpOAuthSettingKeys(MCP);
  const outcomes = [];
  const fallbacks: Record<string, number> = {};
  for (const build of ['current', 'base'] as const) {
    const logic = new SettingsStoreLogic(openStateDb(':memory:'));
    const store = withConnectionSecretCustody(
      new CfSettingsStore(stateStoreStub(logic, build)),
      connectionSecretCustody(undefined, TEST_CONNECTION_KEYRING),
    );
    logic.setSetting(ACCOUNT_KEY, 'legacy');
    await saveConnectionAccountSecret(ACCOUNT, 'replacement', undefined, store, 'system');
    await store.setSetting(tokens, 'tokens-v1');
    const lost = await store.applySettingsPatch({ expected: { key: tokens, value: 'tokens-v0' }, delete: [tokens] });
    const won = await store.applySettingsPatch({
      expected: { key: tokens, value: 'tokens-v1' },
      set: [{ key: tokens, value: 'tokens-v2' }],
    });
    await store.setSetting(mcpBearerSettingKey(MCP), 'bearer');
    await deleteMcpSecrets(MCP, [], undefined, store, 'system');
    outcomes.push({
      account: await store.getSetting(ACCOUNT_KEY),
      tokens: await store.getSetting(tokens),
      lost,
      won,
      plaintextRows: logic.getSettings([ACCOUNT_KEY, tokens, mcpBearerSettingKey(MCP)]),
      revisions: logic.censusEncryptedCredentialRevisions().map(({ credentialClass, count }) => [credentialClass, count]),
    });
    fallbacks[build] = logged.splice(0).filter((record) =>
      (record as { method?: unknown }).method === 'encryptedCredentialPatch').length;
  }
  assert.equal(fallbacks.current, 0);
  assert.ok(fallbacks.base! > 0, 'the base build took the stepped path');
  assert.deepEqual(outcomes[0], {
    account: 'replacement',
    tokens: 'tokens-v2',
    lost: false,
    won: true,
    plaintextRows: [undefined, undefined, undefined],
    revisions: [['connection_secret', 2]],
  });
  assert.deepEqual(outcomes[1], outcomes[0]);
});

// Defect caught: a settings port that production hands out without custody,
// which would write a connection secret in the clear and read an encrypted
// one as missing.
test('every settings port production hands out keeps connection secrets in custody', async () => {
  await withEnv({ SLACK_STATE_DB_PATH: ':memory:', TAG_DB_PATH: ':memory:' }, () => {
    closeNodeStateStores();
    try {
      assert.ok(getSettingsStore() instanceof ConnectionSecretSettingsStore);
      assert.equal(getSettingsStore(), getSettingsStore(), 'Node keeps one store');
    } finally {
      closeNodeStateStores();
    }
  });
  const tag = buildTagStateStores(
    new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage()),
    {} as PlatformEnv,
    { gatewayLeaseOwner: 'custody-test' },
  );
  assert.ok(localGatewayAppStores(tag).settings instanceof ConnectionSecretSettingsStore);
  assert.ok(localSettingsPort(tag) instanceof ConnectionSecretSettingsStore);
});

// Defects caught: an old Worker's disconnect or key replace, written as a
// plaintext row during an update, losing to the encrypted revision this
// build wrote, so the old key keeps working.
test('a plaintext write or delete from an older build drops the encrypted revision, so the latest write wins', async () => {
  const store = encryptedSettingsStore();
  await saveConnectionAccountSecret(ACCOUNT, 'saved-by-this-build', undefined, store, 'system');
  // The older build's replace and disconnect reach the state store as plain settings calls.
  await store.raw.setSetting(ACCOUNT_KEY, 'replaced-by-older-build');
  assert.deepEqual(await stored(store, ACCOUNT_KEY), { plaintext: 'replaced-by-older-build', encrypted: undefined });
  assert.equal(await resolveConnectionAccountSecret({ secretRefId: ACCOUNT }, undefined, store), 'replaced-by-older-build');
  await saveConnectionAccountSecret(ACCOUNT, 'saved-again', undefined, store, 'system');
  await store.raw.applySettingsPatch({ delete: [ACCOUNT_KEY] });
  assert.deepEqual(await stored(store, ACCOUNT_KEY), { plaintext: undefined, encrypted: undefined });
  assert.equal(await resolveConnectionAccountSecret({ secretRefId: ACCOUNT }, undefined, store), undefined);
});

// Defects caught: the credential patch, reachable by any Worker of the
// deployment, writing a model key or another class outside its own fence,
// or an envelope moved onto a key it was not sealed for.
test('the credential patch writes only connection secrets, each with its own context', async () => {
  const store = encryptedSettingsStore();
  await store.setSetting(ACCOUNT_KEY, 'value');
  const row = (await store.raw.getEncryptedCredentialRevision(connectionSecretCredentialKey(ACCOUNT_KEY)))!;
  const put = { key: row.key, revision: row.revision, contextId: row.contextId, envelope: row.envelope };
  await assert.rejects(store.raw.applyCredentialSettingsPatch({ putCredentials: [{ ...put, key: 'model_provider.openai' }] }),
    /outside the connection-secret class/);
  await assert.rejects(store.raw.applyCredentialSettingsPatch({ deleteCredentials: ['website_login.wl_x'] }),
    /outside the connection-secret class/);
  await assert.rejects(store.raw.applyCredentialSettingsPatch({
    putCredentials: [{ ...put, key: connectionSecretCredentialKey(connectionAccountSecretSettingKey('secret_other')) }],
  }), /context does not match/);
  await assert.rejects(store.raw.applyCredentialSettingsPatch({
    deleteCredentials: Array.from({ length: 65 }, (_, index) =>
      connectionSecretCredentialKey(connectionAccountSecretSettingKey(`secret_${index}`))),
  }), /too large/);
  assert.equal(await store.getSetting(ACCOUNT_KEY), 'value');
});

// Defects caught: the stepped path running after a current-build store
// dropped a call it may have committed (a replay that answers `false` over
// the caller's own write), a failure between the steps losing both forms of
// a legacy key, and a lost unfenced write reported as saved.
test('the stepped path runs only for a store without the method, keeps the new value, and reports a lost write', async () => {
  const outcome = async (stub: Partial<Record<keyof TagStateRpc, unknown>>) => {
    const logic = new SettingsStoreLogic(openStateDb(':memory:'));
    const base = stateStoreStub(logic, 'base');
    const store = withConnectionSecretCustody(
      new CfSettingsStore({ ...base, ...stub } as TagStateRpc),
      connectionSecretCustody(undefined, TEST_CONNECTION_KEYRING),
    );
    return { logic, store };
  };

  const dropped = await outcome({
    encryptedCredentialPatch: () => Promise.reject(new Error('The Durable Object was reset')),
  });
  await assert.rejects(dropped.store.setSetting(ACCOUNT_KEY, 'value'), StateStoreDisconnectedError);
  assert.equal(dropped.logic.getEncryptedCredentialRevision(connectionSecretCredentialKey(ACCOUNT_KEY)), undefined,
    'a dropped call runs no steps');

  // The base build replaces a legacy plaintext key and the store goes away after the put.
  const interrupted = await outcome({
    settingApplyPatch: () => Promise.reject(new Error('The Durable Object was reset')),
  });
  interrupted.logic.setSetting(ACCOUNT_KEY, 'legacy');
  await assert.rejects(interrupted.store.setSetting(ACCOUNT_KEY, 'replacement'));
  assert.equal(await interrupted.store.getSetting(ACCOUNT_KEY), 'replacement', 'the new value, never neither');

  const racing = await outcome({
    encryptedCredentialReplace: () => Promise.resolve({ ok: true, value: null }),
  });
  await assert.rejects(racing.store.setSetting(ACCOUNT_KEY, 'value'), /did not apply/);
});
