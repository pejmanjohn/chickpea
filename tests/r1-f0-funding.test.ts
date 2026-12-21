import { installLegacyAgentFunding } from './helpers/legacy-agent-funding.ts';
import { seedSubscription } from './fixtures/workspace-subscription.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { SettingsStoreLogic } from '../src/config/settings-store.ts';
import contract from '../src/config/storage-contract.json' with { type: 'json' };
import { ConfigStoreLogic } from '../src/config/store.ts';
import { exportWorkspaceRecipe, previewWorkspaceRecipe } from '../src/management/recipes.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { StateDb } from '../src/state/state-db.ts';
import { ADMIN, AGENT, CREATOR, WORKSPACE, digestOf, recipeAgent, waitingSetup } from './helpers/agent-recipe-setup.ts';
import { PREVIOUS_RELEASE_FIXTURE, restoreStorage, snapshotStorage } from './helpers/config-storage.ts';

function install(db: StateDb = openStateDb(':memory:')) {
  new SettingsStoreLogic(db);
  return new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
}

async function setup(t: import('node:test').TestContext) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const store = install(db);
  await seedSubscription(db, 'anthropic');
  store.createAgent(recipeAgent());
  return store;
}

function legacy(store: ConfigStoreLogic) {
  installLegacyAgentFunding(store.db);
  store.db.run(`INSERT INTO config_agent_funding
    SELECT id, credential_incarnation, 'claude-code', 'anthropic/claude-sonnet-4-5',
      creator_membership_id, revision, 1, 1 FROM config_agents WHERE id = ?`, AGENT);
  return store.db.get('SELECT * FROM config_agent_funding');
}

test('a fresh installation has no per-Agent funding table', t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  install(db);
  assert.equal(db.get("SELECT 1 FROM sqlite_master WHERE name = 'config_agent_funding'"), undefined);
});

test('the prior release upgrades before access with existing Agents and no personal selection', () => {
  const db = openStateDb(':memory:');
  restoreStorage(db, JSON.parse(readFileSync(PREVIOUS_RELEASE_FIXTURE, 'utf8')));
  assert.equal(db.get("SELECT 1 FROM sqlite_master WHERE name = 'config_agent_funding'"), undefined);
  const store = install(db);
  const agents = store.listAgents();
  assert.ok(agents.length > 1);
  assert.equal(db.get("SELECT 1 FROM sqlite_master WHERE name = 'config_agent_funding'"), undefined);
  db.close();
  assert.equal('config_agent_funding' in contract.tables, false);
  assert.ok(contract.tables.config_agents > 4);
});

test('portable export omits funding and creating from the clone preview starts ordinary', async t => {
  const store = await setup(t);
  const saved = legacy(store);
  const source = { listUserAgents: async () => store.listUserAgents() };
  const recipe = await exportWorkspaceRecipe(source, { agentIds: [AGENT] });
  assert.doesNotMatch(JSON.stringify(recipe), /funding|claude-code|membership_recipe_creator|claude-sonnet/);
  const preview = await previewWorkspaceRecipe(source, async () => undefined, { recipe, agentStrategy: 'clone' });
  const creation = preview.operations.find((op) => op.kind === 'create_agent');
  assert.ok(creation && creation.agent.id);
  const clone = store.createAgent(recipeAgent({
    ...creation.agent, mcpServers: [], apiConnections: [], creatorMembershipId: ADMIN,
  }));
  assert.equal(store.db.get('SELECT * FROM config_agent_funding WHERE agent_id = ?', clone.id), undefined);
  const update = await previewWorkspaceRecipe(source, async () => undefined, { recipe, agentStrategy: 'update' });
  const operation = update.operations.find((op) => op.kind === 'update_agent');
  assert.ok(operation && operation.agentId === AGENT);
  store.updateAgent(AGENT, { instructions: operation.patch.instructions! }, operation.expectedRevision);
  assert.deepEqual(store.db.get('SELECT * FROM config_agent_funding'), saved);
});

test('a second Agent created from a recipe starts ordinary even with the same creator', async t => {
  const store = await setup(t);
  const saved = legacy(store);
  const id = 'agent_recipe_copy';
  const created = await store.createAgentFromRecipe({
    workspaceId: WORKSPACE, membershipId: CREATOR, requestId: 'request_copy',
    payloadDigest: digestOf('copy'), expiresAt: Date.now() + 60_000,
    agent: recipeAgent({ id }), pendingSetup: waitingSetup(),
  });
  assert.equal(created.outcome, 'created');
  assert.equal(store.db.get('SELECT * FROM config_agent_funding WHERE agent_id = ?', id), undefined);
  assert.deepEqual(store.db.get('SELECT * FROM config_agent_funding'), saved);
});

test('archive and restore leave the old row inert under every creator', async t => {
  const store = await setup(t);
  const saved = legacy(store);
  store.archiveAgent(AGENT, undefined);
  const snapshot = snapshotStorage(store.db, contract);
  // The config snapshot omits encrypted material. A full database restore preserves it too.
  const table = 'app_encrypted_credential_revisions';
  snapshot.ddl.push(String(store.db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", table)!.sql));
  snapshot.rows[table] = store.db.all('SELECT * FROM app_encrypted_credential_revisions') as typeof snapshot.rows[string];
  for (const creator of [CREATOR, ADMIN, null]) {
    const db = openStateDb(':memory:');
    restoreStorage(db, snapshot);
    db.run('UPDATE config_agents SET creator_membership_id = ? WHERE id = ?', creator, AGENT);
    const restored = install(db);
    restored.restoreAgent(AGENT, undefined, undefined);
    assert.deepEqual(restored.db.get('SELECT * FROM config_agent_funding'), saved);
    assert.equal(restored.getAgent(AGENT).lifecycle, 'active');
    db.close();
  }
});

test('both deletes cascade and a recreated Agent gets a new incarnation', async t => {
  for (const withMemory of [false, true]) {
    const store = await setup(t);
    legacy(store);
    const agent = store.getAgent(AGENT);
    if (withMemory) store.deleteAgentWithMemory(AGENT, 'delete-one', agent.revision, agent.credentialIncarnation!);
    else store.deleteAgent(AGENT);
    assert.equal(store.db.get('SELECT * FROM config_agent_funding'), undefined);
    store.createAgent(recipeAgent());
    assert.notEqual(store.getAgent(AGENT).credentialIncarnation, agent.credentialIncarnation);
  }
});
