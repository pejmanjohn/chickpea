import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { inspect } from 'node:util';
import {
  disconnectEngineCredential, EngineCredentialError, findEngineCredentialOwner, openEngineCredentialForOutboundOnly,
  readEngineCredential, removeEngineCredential, rewrapEngineCredential, writeEngineCredential, type EngineCredentialScope,
} from '../src/config/engine-credential.ts';
import { InstallationContextError } from '../src/config/installation-scope.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { exportWorkspaceRecipe } from '../src/management/recipes.ts';
import { generateCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { decryptSlackSecretEnvelope, encryptSlackSecretEnvelope, type SlackSecretEnvelopeContext } from '../src/slack/secret-envelope.ts';
import { promisify } from '../src/state/async-facade.ts';
import { purgeSettledConversation, STATE_STORE_CONVERSATION_PURGES } from '../src/state/conversation-purge.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { eraseObjectStorage, objectHostFunctions } from '../src/state/object-host.ts';
import { buildTagStateStores } from '../src/state/tag-state-stores.ts';
import { AGENT, recipeAgent } from './helpers/agent-recipe-setup.ts';
import { reachable, workerEntries } from './helpers/import-graph.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';

const TOKEN = 'sk-ant-oat01-' + 'fabricated_'.repeat(4);
const SECOND = TOKEN + 'replacement';
const KEY = 'engine_subscription.claude-code';
const binding = { installationId: 'install_one', ownerMembershipId: 'member_one', engine: 'claude-code' } as const;

function setup(t: TestContext) {
  let clock = 100;
  const store = new SqliteSettingsStore(':memory:', () => clock++);
  t.after(() => store.close());
  return { ...binding, store, keyring: generateCredentialKeyring('first') };
}

function refused(code: EngineCredentialError['code']) {
  return (error: unknown) => error instanceof EngineCredentialError && error.code === code &&
    error.message === `Engine credential: ${code}` && !error.cause;
}

test('only a deliberate reveal on the outbound result returns the credential', async t => {
  const scope = setup(t);
  assert.deepEqual(await readEngineCredential(scope), { kind: 'absent' });
  const saved = await writeEngineCredential(scope, null, TOKEN);
  assert.deepEqual(saved, {
    kind: 'present', engine: binding.engine, ownerMembershipId: binding.ownerMembershipId,
    revision: saved.revision, createdAt: 100, updatedAt: 100,
  });
  assert.deepEqual(await readEngineCredential(scope), saved);
  const result = await openEngineCredentialForOutboundOnly(scope, saved.revision);
  assert.equal(result.revealPlaintextForAuthorizationHeader(), TOKEN);
  assert.equal(JSON.stringify(result), '{}');
  const rows = await scope.store.listEncryptedCredentialRevisions('engine_subscription.');
  assert.deepEqual(rows.map(row => row.key), [KEY]);
  assert.equal(await scope.store.getSetting(KEY), undefined);
  for (const value of [result, saved, rows]) {
    for (const output of [JSON.stringify(value), String(value), inspect(value)]) assert.ok(!output.includes(TOKEN));
  }
});

test('a different installation, owner, engine or revision cannot use or modify the row', async t => {
  const scope = setup(t);
  const { revision } = await writeEngineCredential(scope, null, TOKEN);
  for (const change of [{ installationId: 'other' }, { ownerMembershipId: 'other' }]) {
    const wrong = { ...scope, ...change };
    await assert.rejects(readEngineCredential(wrong), refused('binding_mismatch'));
    await assert.rejects(openEngineCredentialForOutboundOnly(wrong, revision), refused('binding_mismatch'));
    await assert.rejects(writeEngineCredential(wrong, revision, SECOND), refused('binding_mismatch'));
    await assert.rejects(disconnectEngineCredential(wrong, revision), refused('binding_mismatch'));
    await assert.rejects(rewrapEngineCredential(wrong, revision), refused('binding_mismatch'));
  }
  await assert.rejects(openEngineCredentialForOutboundOnly({ ...scope, engine: 'other' as never }, revision), refused('invalid'));
  await assert.rejects(openEngineCredentialForOutboundOnly(scope, 'stale'), refused('conflict'));
  await assert.rejects(openEngineCredentialForOutboundOnly(scope, undefined as never), refused('invalid'));
  const row = (await scope.store.getEncryptedCredentialRevision(KEY))!;
  const context: SlackSecretEnvelopeContext = {
    deploymentId: row.contextId, identityId: binding.installationId, identityClass: 'workspace_installation',
    appId: binding.engine, teamId: binding.ownerMembershipId, revision, purpose: 'engine_subscription',
  };
  assert.deepEqual(await decryptSlackSecretEnvelope(scope.keyring, context, row.envelope), { token: TOKEN });
  for (const change of [
    { deploymentId: 'other' }, { identityId: 'other' }, { teamId: 'other' }, { appId: 'other' },
    { revision: 'other' }, { purpose: 'connection_secret' as const },
  ]) {
    await assert.rejects(decryptSlackSecretEnvelope(scope.keyring, { ...context, ...change }, row.envelope), /could not be decrypted/);
  }
});

test('rejects empty identities, unknown engines, wrong token types, placeholders and unsafe bearers', async t => {
  const scope = setup(t);
  for (const change of [{ installationId: '' }, { ownerMembershipId: '  ' }, { engine: 'codex' as never }]) {
    await assert.rejects(writeEngineCredential({ ...scope, ...change }, null, TOKEN), refused('invalid'));
  }
  for (const bad of [
    '', ' ', 'sk-ant-oat01-short', 'sk-ant-api03-' + 'dummy'.repeat(10), 'sk-ant-oat01-placeholder',
    'sk-ant-oat01-cpe-' + 'ab'.repeat(16), TOKEN + '\r\n', TOKEN + '\nextra', TOKEN + ' ', TOKEN.repeat(100),
  ]) await assert.rejects(writeEngineCredential(scope, null, bad), refused('invalid'));
  assert.deepEqual(await readEngineCredential(scope), { kind: 'absent' });
});

test('concurrent connects and replacements each have one winner and stale deletes cannot win', async t => {
  const scope = setup(t);
  async function race(expected: string | null) {
    const results = await Promise.allSettled([TOKEN, SECOND].map(token => writeEngineCredential(scope, expected, token)));
    const winners = results.filter(result => result.status === 'fulfilled');
    assert.equal(winners.length, 1);
    assert.ok(refused('conflict')(results.find(result => result.status === 'rejected')?.reason));
    return winners[0]!.value;
  }
  const first = await race(null);
  const next = await race(first.revision);
  assert.notEqual(next.revision, first.revision);
  assert.equal(next.createdAt, first.createdAt);
  assert.ok(next.updatedAt > first.updatedAt);
  await assert.rejects(disconnectEngineCredential(scope, first.revision), refused('conflict'));
  await assert.rejects(writeEngineCredential(scope, first.revision, TOKEN), refused('conflict'));
  await assert.rejects(openEngineCredentialForOutboundOnly(scope, first.revision), refused('conflict'));
  assert.deepEqual(await readEngineCredential(scope), next);
  await disconnectEngineCredential(scope, next.revision);
  assert.deepEqual(await readEngineCredential(scope), { kind: 'absent' });
  const again = await writeEngineCredential(scope, null, TOKEN);
  assert.notEqual(again.revision, next.revision);
  await assert.rejects(disconnectEngineCredential(scope, next.revision), refused('conflict'));
});

test('maintenance matches only supplied owner candidates without needing a keyring', async t => {
  const scope = setup(t);
  const { store, installationId, engine, ownerMembershipId } = scope;
  const installation = { store, installationId, engine };
  assert.deepEqual(await findEngineCredentialOwner(installation, []), { kind: 'absent' });
  const { revision } = await writeEngineCredential(scope, null, TOKEN);
  const unmatched = { kind: 'unmatched', revision };
  assert.deepEqual(await findEngineCredentialOwner(installation, []), unmatched);
  assert.deepEqual(await findEngineCredentialOwner(installation, ['other', 'another']), unmatched);
  assert.deepEqual(await findEngineCredentialOwner({ ...installation, installationId: 'other' }, [ownerMembershipId]), unmatched);
  assert.deepEqual(await findEngineCredentialOwner(installation, ['other', ownerMembershipId, 'another']),
    { kind: 'matched', revision, ownerMembershipId });
  await assert.rejects(findEngineCredentialOwner(installation, ['']), refused('invalid'));
});

test('after the payer leaves, an installation Owner can only remove the old row and connect afresh', async t => {
  const scope = setup(t);
  const successor = { ...scope, ownerMembershipId: 'member_two' };
  const installation = { store: scope.store, installationId: scope.installationId, engine: scope.engine };
  const old = await writeEngineCredential(scope, null, TOKEN);
  const recovery = await findEngineCredentialOwner(installation, [successor.ownerMembershipId]);
  assert.equal(recovery.kind, 'unmatched');
  assert.deepEqual(recovery, { kind: 'unmatched', revision: old.revision });
  await assert.rejects(openEngineCredentialForOutboundOnly(successor, old.revision), refused('binding_mismatch'));
  await assert.rejects(writeEngineCredential(successor, null, SECOND), refused('conflict'));
  await assert.rejects(writeEngineCredential(successor, old.revision, SECOND), refused('binding_mismatch'));
  await assert.rejects(rewrapEngineCredential(successor, old.revision), refused('binding_mismatch'));
  await assert.rejects(removeEngineCredential(installation, ''), refused('invalid'));
  assert.equal(await removeEngineCredential(installation, recovery.revision), undefined);
  await assert.rejects(openEngineCredentialForOutboundOnly(scope, old.revision), refused('conflict'));
  const replacement = await writeEngineCredential(successor, null, SECOND);
  await assert.rejects(removeEngineCredential(installation, recovery.revision), refused('conflict'));
  await assert.rejects(openEngineCredentialForOutboundOnly(successor, old.revision), refused('conflict'));
  await assert.rejects(openEngineCredentialForOutboundOnly(scope, replacement.revision), refused('binding_mismatch'));
  const opened = await openEngineCredentialForOutboundOnly(successor, replacement.revision);
  assert.equal(opened.revealPlaintextForAuthorizationHeader(), SECOND);
});

test('previously sealed bearers survive vendor format changes but unsafe header values fail closed', async t => {
  const scope = setup(t);
  const { revision } = await writeEngineCredential(scope, null, TOKEN);
  const row = (await scope.store.getEncryptedCredentialRevision(KEY))!;
  const context: SlackSecretEnvelopeContext = {
    deploymentId: row.contextId, identityId: binding.installationId, identityClass: 'workspace_installation',
    appId: binding.engine, teamId: binding.ownerMembershipId, revision, purpose: 'engine_subscription',
  };
  for (const token of ['fictional-legacy-bearer', 'unsafe\r\nheader', 'unsafe\u0000']) {
    await assert.rejects(writeEngineCredential(scope, revision, token), refused('invalid'));
    const envelope = await encryptSlackSecretEnvelope(scope.keyring, context, { token });
    await scope.store.replaceEncryptedCredentialRevision({ ...row, expectedRevision: revision, envelope });
    const result = openEngineCredentialForOutboundOnly(scope, revision);
    if (token.startsWith('unsafe')) await assert.rejects(result, refused('damaged'));
    else assert.equal((await result).revealPlaintextForAuthorizationHeader(), token);
  }
});

test('rewrap moves the census to the new key and the previous slot can disappear', async t => {
  const scope = setup(t);
  const saved = await writeEngineCredential(scope, null, TOKEN);
  const next = generateCredentialKeyring('next');
  const rotating = { ...scope, keyring: { ...next, keys: { ...scope.keyring.keys, ...next.keys } } };
  const census = (keyId: string) => [{ credentialClass: 'engine_subscription', keyId, count: 1 }];
  assert.deepEqual(await scope.store.censusEncryptedCredentialRevisions(), census('first'));
  const before = (await scope.store.getEncryptedCredentialRevision(KEY))!;
  const changed = await rewrapEngineCredential(rotating, saved.revision);
  const after = (await scope.store.getEncryptedCredentialRevision(KEY))!;
  assert.equal(changed.revision, saved.revision);
  assert.equal(after.contextId, before.contextId);
  assert.notEqual(after.envelope.nonce, before.envelope.nonce);
  assert.notEqual(after.envelope.ciphertext, before.envelope.ciphertext);
  assert.deepEqual(await scope.store.censusEncryptedCredentialRevisions(), census('next'));
  const retired = { ...scope, keyring: next };
  const opened = await openEngineCredentialForOutboundOnly(retired, saved.revision);
  assert.equal(opened.revealPlaintextForAuthorizationHeader(), TOKEN);
  assert.deepEqual(await rewrapEngineCredential(retired, changed.revision), changed);
  await assert.rejects(openEngineCredentialForOutboundOnly(scope, changed.revision), refused('keyring_unavailable'));
});

test('removing an orphan during a rewrap cannot resurrect the deleted row', async t => {
  const scope = setup(t);
  const { revision } = await writeEngineCredential(scope, null, TOKEN);
  const next = generateCredentialKeyring('next');
  const racing = {
    ...scope, keyring: { ...next, keys: { ...scope.keyring.keys, ...next.keys } },
    store: {
      getEncryptedCredentialRevision: async (name: string) => {
        const before = await scope.store.getEncryptedCredentialRevision(name);
        await removeEngineCredential(scope, revision);
        return before;
      },
      replaceEncryptedCredentialRevision: scope.store.replaceEncryptedCredentialRevision,
      deleteEncryptedCredentialRevision: scope.store.deleteEncryptedCredentialRevision,
    },
  };
  await assert.rejects(rewrapEngineCredential(racing, revision), refused('conflict'));
  assert.deepEqual(await readEngineCredential(scope), { kind: 'absent' });
});

test('a write between lookup and rewrap or delete survives the stale operation', async t => {
  const scope = setup(t);
  const next = generateCredentialKeyring('next');
  const rotating = { ...scope, keyring: { ...next, keys: { ...scope.keyring.keys, ...next.keys } } };
  let saved = await writeEngineCredential(scope, null, TOKEN);
  const racing: EngineCredentialScope = {
    ...rotating,
    store: {
      getEncryptedCredentialRevision: async name => {
        const before = await scope.store.getEncryptedCredentialRevision(name);
        saved = await writeEngineCredential(scope, saved.revision, SECOND);
        return before;
      },
      replaceEncryptedCredentialRevision: input => scope.store.replaceEncryptedCredentialRevision(input),
      deleteEncryptedCredentialRevision: (name, revision) => scope.store.deleteEncryptedCredentialRevision(name, revision),
    },
  };
  for (const operation of [rewrapEngineCredential, disconnectEngineCredential]) {
    await assert.rejects(operation(racing, saved.revision), refused('conflict'));
    assert.deepEqual(await readEngineCredential(scope), saved);
    assert.equal((await openEngineCredentialForOutboundOnly(scope, saved.revision)).revealPlaintextForAuthorizationHeader(), SECOND);
  }
});

test('missing ring, lost key, damaged ciphertext and changed context fail closed without values', async t => {
  const scope = setup(t);
  const missing = { ...scope, keyring: undefined };
  await assert.rejects(readEngineCredential(missing), refused('keyring_unavailable'));
  await assert.rejects(writeEngineCredential(missing, null, TOKEN), refused('keyring_unavailable'));
  const { revision } = await writeEngineCredential(scope, null, TOKEN);
  const row = (await scope.store.getEncryptedCredentialRevision(KEY))!;
  for (const keyring of [undefined, generateCredentialKeyring('other'), { currentKeyId: 'first', keys: { first: 'malformed' } }]) {
    await assert.rejects(readEngineCredential({ ...scope, keyring }), refused('keyring_unavailable'));
    await assert.rejects(openEngineCredentialForOutboundOnly({ ...scope, keyring }, revision), refused('keyring_unavailable'));
  }
  const ciphertext = row.envelope.ciphertext.replace(/^./, c => c === 'X' ? 'Y' : 'X');
  await scope.store.replaceEncryptedCredentialRevision({ ...row, expectedRevision: revision, envelope: { ...row.envelope, ciphertext } });
  await assert.rejects(openEngineCredentialForOutboundOnly(scope, revision), refused('damaged'));
  await assert.rejects(rewrapEngineCredential(scope, revision), refused('damaged'));
  await scope.store.replaceEncryptedCredentialRevision({ ...row, expectedRevision: revision, contextId: crypto.randomUUID() });
  await assert.rejects(openEngineCredentialForOutboundOnly(scope, revision), refused('binding_mismatch'));
});

test('standalone recipe and object export boundaries, conversation retention and whole-store erasure', async () => {
  const storage = new FakeObjectStorage('singleton');
  const db = new DoSqlStateDb(storage.asDurableObjectStorage());
  const stores = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'test' });
  stores.config.createAgent(recipeAgent());
  const store = promisify(stores.settings, { close: () => storage.database.close() });
  const scope = { ...binding, store, keyring: generateCredentialKeyring() };
  const saved = await writeEngineCredential(scope, null, TOKEN);
  const row = (await store.getEncryptedCredentialRevision(KEY))!;
  const recipe = await exportWorkspaceRecipe({ listUserAgents: async () => stores.config.listUserAgents() }, { agentIds: [AGENT] });
  for (const value of [KEY, row.contextId, row.revision, row.envelope.ciphertext, TOKEN]) {
    assert.ok(!JSON.stringify(recipe).includes(value));
  }
  const host = objectHostFunctions({ env: {}, storage });
  for (const mode of ['full', 'portable'] as const) {
    await assert.rejects(host.chickpeaHostExportPage({ mode, installationId: binding.installationId }), InstallationContextError);
  }
  purgeSettledConversation(db, STATE_STORE_CONVERSATION_PURGES, { workspaceId: 'T_TEST', channelId: 'C_TEST' });
  assert.deepEqual(await readEngineCredential(scope), saved);
  await eraseObjectStorage(storage);
  assert.deepEqual(storage.tables(), []);
  store.close();
});

test('Worker entry points cannot statically reach engine credential accessors', () => {
  assert.equal(reachable(workerEntries(), false).has('src/config/engine-credential.ts'), false);
});
