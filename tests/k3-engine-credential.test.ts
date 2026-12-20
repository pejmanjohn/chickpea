import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { inspect } from 'node:util';
import * as credentials from '../src/config/engine-credential.ts';
import { censusInstallationCredentials, rewrapInstallationCredentials } from '../src/config/hosted-credential-operations.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { exportWorkspaceRecipe } from '../src/management/recipes.ts';
import { purgeSettledConversation, STATE_STORE_CONVERSATION_PURGES } from '../src/state/conversation-purge.ts';
import { AGENT, recipeAgent } from './helpers/agent-recipe-setup.ts';
import { generateCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { encryptSlackSecretEnvelope } from '../src/slack/secret-envelope.ts';
import { promisify } from '../src/state/async-facade.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { objectHostFunctions } from '../src/state/object-host.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { reachable, workerEntries } from './helpers/import-graph.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const marker = 'fabricated_'.repeat(4);
const engine = 'claude-code';
const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'install_test' });

async function fixture(t: TestContext) {
  const storage = new FakeObjectStorage();
  t.after(() => storage.database.close());
  const db = new DoSqlStateDb(storage.asDurableObjectStorage());
  const stores = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'test' });
  const { identity } = localGatewayAppStores(stores);
  const owner = (await createSlackOwner(identity)).membership;
  const member = stores.identity.provisionSlackMember({ slackTeamId: 'T12345678', slackUserId: 'U87654321' }).resolution.membership;
  const settings = promisify(stores.settings, { close() {} });
  const ring = generateCredentialKeyring('initial');
  const installationId = 'install_test';
  async function seed(membershipId: string, token = marker) {
    const contextId = crypto.randomUUID();
    const revision = crypto.randomUUID();
    const key = 'engine_subscription.' + engine + '.' + membershipId;
    const envelope = await encryptSlackSecretEnvelope(ring, {
      purpose: 'engine_subscription', deploymentId: contextId, identityClass: 'workspace_installation',
      identityId: installationId, appId: engine, teamId: membershipId, revision,
    }, { token });
    const row = await settings.replaceEncryptedCredentialRevision({ key, expectedRevision: null, revision, contextId, envelope });
    assert.ok(row);
    return { row, scope: { installationId, membershipId, engine } as const };
  }
  const next = generateCredentialKeyring('next');
  const rotate = () => rewrapInstallationCredentials(env, {
    identity, settings, expectedCurrentKeyId: next.currentKeyId, keyring: { ...next, keys: { ...ring.keys, ...next.keys } },
  });
  return { storage, stores, db, identity, owner, member, settings, ring, next, seed, rotate };
}

test('only outbound opens a member row and every authenticated coordinate matters', async t => {
  const { member, owner, seed, ring } = await fixture(t);
  const { row, scope } = await seed(member.id);
  const { openEngineCredentialForOutboundOnly: open } = await import('../src/config/engine-credential-outbound.ts');
  const result = await open(ring, scope, row);
  assert.ok(result.revealPlaintextForAuthorizationHeader() === marker);
  for (const output of [JSON.stringify(result), String(result), inspect(result)]) assert.ok(!output.includes(marker));
  for (const change of [{ membershipId: owner.id }, { installationId: 'other' }, { engine: 'other' }]) {
    const wrong = { ...scope, ...change } as typeof scope;
    await assert.rejects(open(ring, wrong, { ...row, key: 'engine_subscription.' + wrong.engine + '.' + wrong.membershipId }));
  }
  for (const change of [
    { contextId: crypto.randomUUID() }, { revision: crypto.randomUUID() }, { key: 'engine_subscription.claude-code' },
    { envelope: { ...row.envelope, ciphertext: row.envelope.ciphertext.slice(2) } },
  ]) await assert.rejects(open(ring, scope, { ...row, ...change }), /^Error: invalid_engine_credential$/);
  await assert.rejects(open(generateCredentialKeyring(), scope, row), /^Error: invalid_engine_credential$/);
  const unsafe = await seed(owner.id, 'unsafe\r\nheader');
  await assert.rejects(open(ring, unsafe.scope, unsafe.row), /^Error: invalid_engine_credential$/);
});

test('rotation counts both members, keeps generation, changes revision and needs only the new slot', async t => {
  const { owner, member, seed, settings, identity, next, rotate } = await fixture(t);
  const rows = await Promise.all([seed(member.id), seed(owner.id)]);
  assert.deepEqual((await censusInstallationCredentials(env, { settings, identity })).encryptedSettings.engine_subscription,
    { initial: 2 });
  const drive = await rotate();
  assert.deepEqual(drive.unrewrappable, []);
  assert.ok(drive.done);
  assert.deepEqual(drive.census.encryptedSettings.engine_subscription, { next: 2 });
  const { openEngineCredentialForOutboundOnly: open } = await import('../src/config/engine-credential-outbound.ts');
  for (const { scope, row } of rows) {
    const after = (await settings.getEncryptedCredentialRevision(row.key))!;
    assert.equal(after.contextId, row.contextId);
    assert.notEqual(after.revision, row.revision);
    assert.ok(after.envelope.ciphertext !== row.envelope.ciphertext);
    assert.ok((await open(next, scope, after)).revealPlaintextForAuthorizationHeader() === marker);
    await rotate();
    assert.equal((await settings.getEncryptedCredentialRevision(row.key))!.revision, after.revision);
  }
});

test('a rewrap cannot revive a disconnected row or overwrite a replacement', async t => {
  const { owner, member, seed, settings, rotate } = await fixture(t);
  const first = await seed(member.id);
  const second = await seed(owner.id);
  const list = settings.listEncryptedCredentialRevisions.bind(settings);
  let raced = false;
  const replacement = crypto.randomUUID();
  t.mock.method(settings, 'listEncryptedCredentialRevisions', async (prefix: string) => {
    const rows = await list(prefix);
    if (prefix === 'engine_subscription.' && !raced) {
      raced = true;
      await settings.deleteEncryptedCredentialRevision(first.row.key, first.row.revision);
      await settings.replaceEncryptedCredentialRevision({ ...second.row, expectedRevision: second.row.revision, revision: replacement });
    }
    return rows;
  });
  assert.equal((await rotate()).done, false);
  assert.ok(raced);
  assert.equal(await settings.getEncryptedCredentialRevision(first.row.key), undefined);
  assert.equal((await settings.getEncryptedCredentialRevision(second.row.key))!.revision, replacement);
  await seed(member.id);
  const retry = await rotate();
  assert.deepEqual(retry.census.encryptedSettings.engine_subscription, { initial: 1, next: 1 });
  assert.ok(!retry.done);
});

for (const departure of ['removed', 'slack_event'] as const) {
  test(departure + ' deletes only the departing subscription in the membership transaction', async t => {
    const { owner, member, stores, seed, db } = await fixture(t);
    const [target, other] = departure === 'removed' ? [member, owner] : [owner, member];
    const { row } = await seed(target.id);
    const kept = await seed(other.id);
    const change = () => stores.identity.updateMembershipAuthority({
      membershipId: target.id, correlationId: 'test', reasonCode: 'departure',
      ...(departure === 'removed'
        ? { actorMembershipId: owner.id, status: 'removed', authenticationSurface: 'better_auth' } as const
        : { status: 'suspended', authenticationSurface: 'slack_event' } as const),
    });
    db.exec("CREATE TRIGGER stop_delete BEFORE DELETE ON app_encrypted_credential_revisions BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    assert.throws(change, /blocked/);
    assert.equal(stores.identity.getMembership(target.id)?.status, 'active');
    assert.equal(stores.identity.getMembershipAccessOverlay(target.id), undefined);
    db.exec('DROP TRIGGER stop_delete');
    change();
    assert.ok(!stores.settings.getEncryptedCredentialRevision(row.key));
    assert.ok(stores.settings.getEncryptedCredentialRevision(kept.row.key));
    stores.identity.updateMembershipAuthority({
      membershipId: target.id, actorMembershipId: owner.id, status: 'active', authenticationSurface: 'better_auth',
      correlationId: 'test', reasonCode: 'restored',
    });
    assert.ok(!stores.settings.getEncryptedCredentialRevision(row.key));
  });
}

test('both exports omit entire member rows and erasure clears the store', async t => {
  const { storage, member, seed, settings, stores, db } = await fixture(t);
  const { row } = await seed(member.id);
  stores.config.createAgent(recipeAgent());
  const recipe = await exportWorkspaceRecipe({ listUserAgents: async () => stores.config.listUserAgents() }, { agentIds: [AGENT] });
  for (const value of [row.key, row.contextId, row.revision, row.envelope.ciphertext, marker]) {
    assert.ok(!JSON.stringify(recipe).includes(value));
  }
  purgeSettledConversation(db, STATE_STORE_CONVERSATION_PURGES, { workspaceId: 'T_TEST', channelId: 'C_TEST' });
  assert.ok(await settings.getEncryptedCredentialRevision(row.key));
  const host = objectHostFunctions({ env, storage });
  await settings.replaceEncryptedCredentialRevision({ ...row, key: 'other.test', expectedRevision: null, contextId: crypto.randomUUID(),
    revision: crypto.randomUUID(), envelope: { ...row.envelope, ciphertext: 'other' } });
  for (const mode of ['portable', 'full'] as const) {
    let cursor: string | null = null;
    let lines = '';
    do {
      const page = await host.chickpeaHostExportPage({ installationId: 'install_test', mode, cursor, maxBytes: 4096 });
      lines += page.lines;
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(lines.includes('other.test'));
    for (const value of [row.key, row.revision, row.contextId, row.envelope.ciphertext, marker]) assert.ok(!lines.includes(value));
  }
  await host.chickpeaHostErase({ installationId: 'install_test' });
  assert.deepEqual(storage.tables(), []);
});

test('Admin, tools and exports cannot reach the outbound reveal even through dynamic imports', () => {
  assert.ok(!('openEngineCredentialForOutboundOnly' in credentials));
  const roots = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter(path => /^(admin|management)\/.*\.ts$|routes\.ts$|tools\.ts$|object-host\.ts$/.test(path))
    .map(path => 'src/' + path);
  const graph = reachable(roots, true);
  assert.ok(graph.has('src/config/engine-credential.ts'));
  assert.equal(graph.get('src/config/engine-credential-outbound.ts'), undefined);
  assert.equal(reachable(workerEntries(), false).get('src/config/engine-credential.ts'), undefined);
});

test('a dedicated member slot isolates both directions and rotates only subscription rows', async t => {
  const { owner, seed, settings, identity, ring } = await fixture(t);
  const { scope, row } = await seed(owner.id);
  const special = generateCredentialKeyring('engine_fixture');
  const full = { ...ring, keys: { ...ring.keys, ...special.keys } };
  const dedicated = { ...env, CHICKPEA_ENGINE_MEMBER_KEY_ID: special.currentKeyId };
  const isolated = credentials.engineKeyring(full, dedicated);
  const { openEngineCredentialForOutboundOnly: open } = await import('../src/config/engine-credential-outbound.ts');
  await assert.rejects(open(isolated, scope, row));
  const sealed = await credentials.sealEngineCredential(full, scope, marker, undefined, dedicated);
  assert.equal(sealed.envelope.keyId, special.currentKeyId);
  await assert.rejects(open(ring, scope, { ...sealed, key: row.key }));
  const result = await rewrapInstallationCredentials(dedicated, {
    identity, settings, expectedCurrentKeyId: full.currentKeyId, keyring: full,
  });
  assert.ok(result.done);
  const after = (await settings.getEncryptedCredentialRevision(row.key))!;
  assert.ok(after.contextId === row.contextId && after.revision !== row.revision);
  assert.ok((await open(isolated, scope, after)).revealPlaintextForAuthorizationHeader() === marker);
  await assert.rejects(open(ring, scope, after));
});
