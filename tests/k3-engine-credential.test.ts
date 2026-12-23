import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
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
  await createSlackOwner(identity);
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
  return { storage, stores, db, member, settings, seed };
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
  const roots = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter(path => /^(admin|management)\/.*\.ts$|routes\.ts$|tools\.ts$|object-host\.ts$/.test(path))
    .map(path => 'src/' + path);
  const graph = reachable(roots, true);
  assert.equal(graph.get('src/config/engine-transport-outbound.ts'), undefined);
  assert.equal(reachable(workerEntries(), false).get('src/config/engine-transport-outbound.ts'), undefined);
});
