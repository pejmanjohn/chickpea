import { seedSubscription } from './fixtures/workspace-subscription.ts';
import { scheduleKit } from './helpers/funded-schedule.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { routeForEnrollment } from './fixtures/engine-binding.ts';
import { Worker } from 'node:worker_threads';
import { readAgentFunding, writeAgentFunding, type AgentFundingChange } from '../src/config/agent-funding.ts';
import { UnknownAgentError } from '../src/config/errors.ts';
import { SettingsStoreLogic } from '../src/config/settings-store.ts';
import contract from '../src/config/storage-contract.json' with { type: 'json' };
import { ConfigStoreLogic } from '../src/config/store.ts';
import { exportWorkspaceRecipe, previewWorkspaceRecipe } from '../src/management/recipes.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { StateDb } from '../src/state/state-db.ts';
import { ADMIN, AGENT, BYSTANDER, CREATOR, WORKSPACE, digestOf, recipeAgent, waitingSetup } from './helpers/agent-recipe-setup.ts';
import { PREVIOUS_RELEASE_FIXTURE, restoreStorage, snapshotStorage } from './helpers/config-storage.ts';

after(routeForEnrollment(AGENT, CREATOR));

const engine = { kind: 'engine', engine: 'claude-code', modelPin: 'anthropic/claude-sonnet-4-5' } as const;
const ordinary = { kind: 'ordinary' } as const;

function install(db: StateDb = openStateDb(':memory:')) {
  new SettingsStoreLogic(db);
  return new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
}

async function setup(db = openStateDb(':memory:')) {
  const store = install(db);
  await seedSubscription(db, 'anthropic');
  store.createAgent(recipeAgent());
  return store;
}

function edit(store: ConfigStoreLogic, choice: AgentFundingChange['choice'] = engine): AgentFundingChange {
  return {
    agentId: AGENT, actorMembershipId: CREATOR, choice,
    expectedRevision: store.getAgent(AGENT).revision,
    expectedComparison: readAgentFunding(store, AGENT).comparison,
  };
}

function fund(store: ConfigStoreLogic) {
  const result = writeAgentFunding(store, edit(store));
  assert.equal(result.outcome, 'written');
  assert.equal(result.funding.kind, 'engine');
  return result.funding;
}

test('the prior release upgrades before access and all existing Agents start ordinary', () => {
  const db = openStateDb(':memory:');
  restoreStorage(db, JSON.parse(readFileSync(PREVIOUS_RELEASE_FIXTURE, 'utf8')));
  assert.equal(db.get("SELECT 1 FROM sqlite_master WHERE name = 'config_agent_funding'"), undefined);
  const store = install(db);
  const agents = store.listAgents();
  assert.ok(agents.length > 1);
  for (const agent of agents) assert.equal(readAgentFunding(store, agent.id).kind, 'ordinary');
  assert.ok(contract.tables.config_agent_funding >= 2);
  assert.ok(contract.tables.config_agents > 4);
});

test('a stored experimental Codex pin reads as Terra even after a legacy suspension, without rewriting the row', async t => {
  const store = await setup();
  const saved = fund(store);
  await seedSubscription(store.db, 'openai');
  t.after(routeForEnrollment(AGENT, CREATOR, 'codex'));
  store.db.run("UPDATE config_agent_funding SET engine_id = 'codex', model_pin = 'openai/gpt-5.5' WHERE agent_id = ?", AGENT);
  const previous = readAgentFunding(store, AGENT);
  assert.equal(previous.kind, 'engine');
  assert.equal(previous.modelPin, 'openai/gpt-6.1-terra');
  assert.notEqual(saved.comparison, previous.comparison);
  assert.deepEqual(await store.getAgentFunding(AGENT), { ...previous, comparison: '' });
  assert.equal(store.db.get('SELECT model_pin FROM config_agent_funding WHERE agent_id = ?', AGENT)?.model_pin, 'openai/gpt-5.5');
  store.db.run('UPDATE config_agent_funding SET agent_revision = agent_revision - 1 WHERE agent_id = ?', AGENT);
  const row = () => store.db.get('SELECT * FROM config_agent_funding WHERE agent_id = ?', AGENT);
  const suspended = row();
  const restored = readAgentFunding(install(store.db), AGENT);
  assert.equal(restored.kind, 'engine');
  assert.equal(restored.modelPin, previous.modelPin);
  assert.deepEqual(await store.getAgentFunding(AGENT), { ...restored, comparison: '' });
  assert.deepEqual(row(), suspended);
});

test('the pin, payer, revision and times survive restart and repinning keeps creation time', async () => {
  const store = await setup();
  const saved = fund(store);
  assert.deepEqual(saved, {
    ...engine, ownerMembershipId: CREATOR, agentRevision: 2, comparison: saved.comparison,
    createdAt: saved.createdAt, updatedAt: saved.createdAt,
  });
  assert.ok(saved.createdAt > 0);
  assert.deepEqual(readAgentFunding(install(store.db), AGENT), saved);
  const repin = writeAgentFunding(store, edit(store, { ...engine, modelPin: 'anthropic/claude-opus-4-6' }));
  assert.equal(repin.outcome, 'written');
  assert.equal(repin.funding.kind, 'engine');
  assert.equal(repin.funding.createdAt, saved.createdAt);
  assert.equal(repin.funding.agentRevision, 3);
  assert.equal(repin.funding.modelPin, 'anthropic/claude-opus-4-6');
});

test('a present but unusable choice never reads ordinary, and even its removal compares the exact row', async () => {
  const store = await setup();
  fund(store);
  for (const [column, value] of [
    ['model_pin', 'anthropic/'], ['model_pin', 'openai/gpt-5'], ['model_pin', 'anthropic/claude-4 bad'],
    ['credential_incarnation', 'agent_00000000000000000000000000000000'], ['created_at', Number.MAX_SAFE_INTEGER],
    ['engine_id', 'future'], ['owner_membership_id', ADMIN], ['agent_revision', 999], ['updated_at', -1],
  ] as const) {
    const prior = edit(store, ordinary);
    store.db.run(`UPDATE config_agent_funding SET ${column} = ? WHERE agent_id = ?`, value, AGENT);
    assert.equal(readAgentFunding(store, AGENT).kind, 'unavailable');
    assert.deepEqual(writeAgentFunding(store, prior), { outcome: 'refused', reason: 'conflict' });
    assert.equal(writeAgentFunding(store, edit(store, ordinary)).outcome, 'written');
    fund(store);
  }
});

test('removing an absent choice preserves the revision after checking authority and both comparisons', async () => {
  const store = await setup();
  const remove = edit(store, ordinary);
  const funding = readAgentFunding(store, AGENT);
  assert.deepEqual(writeAgentFunding(store, { ...remove, actorMembershipId: ADMIN }), { outcome: 'refused', reason: 'forbidden' });
  assert.deepEqual(writeAgentFunding(store, { ...remove, expectedComparison: '' }), { outcome: 'refused', reason: 'conflict' });
  assert.deepEqual(writeAgentFunding(store, remove), { outcome: 'written', revision: remove.expectedRevision, funding });
  assert.equal(store.getAgent(AGENT).revision, remove.expectedRevision);
});

test('only the creator can choose, repin or remove, with both comparisons current', async () => {
  const store = await setup();
  const first = edit(store);
  const forbidden = (change: AgentFundingChange) => {
    for (const actorMembershipId of [ADMIN, BYSTANDER, '']) {
      assert.deepEqual(writeAgentFunding(store, { ...change, actorMembershipId }), { outcome: 'refused', reason: 'forbidden' });
    }
  };
  forbidden(first);
  for (const modelPin of ['', 'claude', 'anthropic/claude-4/extra', 'anthropic/claude-4\n']) {
    assert.deepEqual(writeAgentFunding(store, edit(store, { ...engine, modelPin })), { outcome: 'refused', reason: 'invalid' });
  }
  const saved = fund(store);
  const remove = edit(store, ordinary);
  forbidden(remove);
  forbidden(edit(store));
  for (const stale of [{ ...remove, expectedComparison: first.expectedComparison }, { ...remove, expectedRevision: 1 }]) {
    assert.deepEqual(writeAgentFunding(store, stale), { outcome: 'refused', reason: 'conflict' });
  }
  assert.deepEqual(readAgentFunding(store, AGENT), saved);
  assert.equal(writeAgentFunding(store, remove).outcome, 'written');
  assert.equal(readAgentFunding(store, AGENT).kind, 'ordinary');
  assert.deepEqual(writeAgentFunding(store, first), { outcome: 'refused', reason: 'conflict' });
});

test('two SQLite writers starting from the same choice have one winner', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'funding-'));
  const path = join(dir, 'state.sqlite');
  const db = openStateDb(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const store = await setup(db);
  const workers = [engine.modelPin, 'anthropic/claude-opus-4-6'].map((modelPin) => new Worker(`
    import { parentPort, workerData } from 'node:worker_threads';
    import { register } from 'tsx/esm/api';
    register();
    const { writeAgentFunding } = await import('./src/config/agent-funding.ts');
    const { routeForEnrollment } = await import('./tests/fixtures/engine-binding.ts');
    routeForEnrollment(workerData.change.agentId, workerData.change.actorMembershipId);
    const db = (await import('./src/state/node-state-db.ts')).openStateDb(workerData.path);
    const { ConfigStoreLogic } = await import('./src/config/store.ts');
    const { agentRoutineDeletion } = await import('./src/routines/store.ts');
    const config = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
    parentPort.once('message', () => {
      const result = writeAgentFunding(config, workerData.change);
      db.close();
      parentPort.postMessage(result.outcome);
    });
    parentPort.postMessage('ready');
  `, { eval: true, execArgv: [], workerData: { path, change: edit(store, { ...engine, modelPin }) } }));
  t.after(async () => { await Promise.all(workers.map((worker) => worker.terminate())); });
  await Promise.all(workers.map((worker) => once(worker, 'message')));
  const outcomes = workers.map((worker) => once(worker, 'message').then(([outcome]) => outcome));
  for (const worker of workers) worker.postMessage('go');
  assert.deepEqual((await Promise.all(outcomes)).sort(), ['refused', 'written']);
  assert.equal(store.getAgent(AGENT).revision, 2);
  assert.equal(readAgentFunding(store, AGENT).kind, 'engine');
});

test('portable export omits funding and creating from the clone preview starts ordinary', async () => {
  const store = await setup();
  const saved = fund(store);
  const source = { listUserAgents: async () => store.listUserAgents() };
  const recipe = await exportWorkspaceRecipe(source, { agentIds: [AGENT] });
  assert.doesNotMatch(JSON.stringify(recipe), /funding|claude-code|membership_recipe_creator|claude-sonnet/);
  const preview = await previewWorkspaceRecipe(source, async () => undefined, { recipe, agentStrategy: 'clone' });
  const creation = preview.operations.find((op) => op.kind === 'create_agent');
  assert.ok(creation && creation.agent.id);
  const clone = store.createAgent(recipeAgent({
    ...creation.agent, mcpServers: [], apiConnections: [], creatorMembershipId: ADMIN,
  }));
  assert.equal(readAgentFunding(store, clone.id).kind, 'ordinary');
  const update = await previewWorkspaceRecipe(source, async () => undefined, { recipe, agentStrategy: 'update' });
  const operation = update.operations.find((op) => op.kind === 'update_agent');
  assert.ok(operation && operation.agentId === AGENT);
  store.updateAgent(AGENT, { instructions: operation.patch.instructions! }, operation.expectedRevision, { kind: 'creator', membershipId: CREATOR });
  const carried = readAgentFunding(store, AGENT);
  assert.deepEqual(carried, { ...saved, comparison: carried.comparison });
});

test('a second Agent created from a recipe starts ordinary even with the same creator', async () => {
  const store = await setup();
  const saved = fund(store);
  const id = 'agent_recipe_copy';
  const created = await store.createAgentFromRecipe({
    workspaceId: WORKSPACE, membershipId: CREATOR, requestId: 'request_copy',
    payloadDigest: digestOf('copy'), expiresAt: Date.now() + 60_000,
    agent: recipeAgent({ id }), pendingSetup: waitingSetup(),
  });
  assert.equal(created.outcome, 'created');
  assert.equal(readAgentFunding(store, id).kind, 'ordinary');
  assert.deepEqual(readAgentFunding(store, AGENT), saved);
});

test('archive and database restore retain the original choice only for its creator', async () => {
  const store = await setup();
  const saved = fund(store);
  store.archiveAgent(AGENT, undefined, 'system');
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
    restored.restoreAgent(AGENT, undefined, undefined, 'system');
    const choice = readAgentFunding(restored, AGENT);
    if (creator === CREATOR) assert.deepEqual(choice, { ...saved, comparison: choice.comparison });
    else assert.equal(choice.kind, 'unavailable');
  }
});

test('a surviving funding row cannot pay for a recreated Agent with the same id, creator and revision', async () => {
  const store = await setup();
  const saved = fund(store);
  const { db } = store;
  db.exec('CREATE TEMP TABLE surviving_choice AS SELECT * FROM config_agent_funding');
  store.deleteAgent(AGENT);
  const replacement = store.createAgent(recipeAgent());
  const edited = store.updateAgent(AGENT, { instructions: 'New instructions' }, replacement.revision, 'system');
  assert.equal(edited.revision, saved.agentRevision);
  assert.equal(edited.creatorMembershipId, saved.ownerMembershipId);
  db.exec('INSERT INTO config_agent_funding SELECT * FROM surviving_choice');
  assert.equal(readAgentFunding(store, AGENT).kind, 'unavailable');
  // A fresh creator decision must replace the old incarnation on conflict.
  const fresh = fund(store);
  assert.deepEqual(readAgentFunding(store, AGENT), fresh);
  assert.equal(db.get('SELECT credential_incarnation FROM config_agent_funding')?.credential_incarnation,
    replacement.credentialIncarnation);
});

test('both deletes cascade and a recreated Agent rejects edits from its predecessor', async () => {
  for (const withMemory of [false, true]) {
    const store = await setup();
    const stale = edit(store);
    fund(store);
    const agent = store.getAgent(AGENT);
    if (withMemory) store.deleteAgentWithMemory(AGENT, 'delete-one', agent.revision, agent.credentialIncarnation!);
    else store.deleteAgent(AGENT);
    assert.equal(store.db.get('SELECT * FROM config_agent_funding'), undefined);
    assert.throws(() => readAgentFunding(store, AGENT), UnknownAgentError);
    store.createAgent(recipeAgent());
    assert.equal(readAgentFunding(store, AGENT).kind, 'ordinary');
    assert.deepEqual(writeAgentFunding(store, stale), { outcome: 'refused', reason: 'conflict' });
  }
});

test('enrollment cancels manual and timer work, releases reservations and needs an explicit resume after clear', async t => {
  const f = await scheduleKit();
  t.after(() => f.db.close());
  const routine = await f.add('routine_hold', ADMIN);
  const manual = await f.manual();
  await f.add('routine_timer', ADMIN);
  const timer = (await f.routines.claimDueSchedules({ now: routine.nextRunAt!, owner: 'test', limit: 25 }))
    .runs.find(run => run.routineId === 'routine_timer')!;
  await seedSubscription(f.db, 'anthropic');
  fund(f.configLogic);
  for (const run of [manual, timer]) assert.equal((await f.routines.getRun(run.id))?.status, 'cancelled');
  assert.deepEqual(f.db.all('SELECT * FROM routine_schedule_reservations'), []);
  const held = (await f.routines.getRoutine(routine.id))!;
  assert.equal(held.state, 'paused');
  assert.equal(held.pausedReason, 'schedule_unavailable');
  const pauses = await f.routines.listAuditEvents({ eventType: 'routine.auto_paused' });
  const cancelled = await f.routines.listAuditEvents({ eventType: 'routine.occurrence_cancelled' });
  assert.deepEqual(pauses.map(event => event.subjectId).sort(), [routine.id, 'routine_timer']);
  assert.deepEqual(cancelled.map(event => event.subjectId).sort(), [manual.id, timer.id].sort());
  for (const event of [...pauses, ...cancelled]) assert.equal(event.reasonCode, 'schedule_unavailable');
  assert.equal(held.version, routine.version + 1);
  assert.equal(pauses.find(event => event.subjectId === held.id)?.subjectVersion, held.version);
  const revisions = await f.routines.listRevisions(routine.id);
  assert.equal(revisions.length, 2);
  assert.equal(revisions.find(revision => revision.version === held.version)?.actorClass, 'system');
  await assert.rejects(f.resume(held.version));
  await f.clear();
  assert.equal((await f.routines.getRoutine(routine.id))?.state, 'paused');
  await assert.rejects(f.routines.createOccurrence({
    routineId: held.id, routineVersion: held.version, runId: 'run_again', idempotencyKey: 'manual:again',
    triggerSource: 'run_now', requestedBy: CREATOR, scheduledFor: 100, queuedAt: 100, deadlineAt: 200,
  }));
  assert.equal((await f.resume(held.version)).state, 'active');
});

test('a prior state owner and a prior Worker both refuse a lagging choice without switching accounts', async () => {
  const store = await setup();
  const initial = fund(store);
  store.updateAgent(AGENT, { instructions: 'New' }, undefined, { kind: 'member', membershipId: ADMIN });
  const revision = store.getAgent(AGENT).revision;
  const { CfConfigStore } = await import('../src/config/cf-state-proxies.ts');
  const { turnPayer } = await import('../src/slack/turn-payer.ts');
  const priorState = new CfConfigStore({
    configGetAgentFunding: async () => ({ ok: true, value: { kind: 'unavailable', creator: CREATOR, comparison: '' } }),
  } as unknown as import('../src/config/state-rpc.ts').TagStateRpc);
  const blocked = turnPayer(undefined, AGENT, await priorState.getAgentFunding(AGENT));
  assert.equal(blocked?.reason, 'funding');
  const choice = await store.getAgentFunding(AGENT);
  assert.equal(choice.kind, 'engine');
  assert.equal(choice.agentRevision, initial.agentRevision);
  assert.notEqual(choice.agentRevision, revision, 'the prior Worker requires exact equality at the frozen gate');
  assert.deepEqual(fund(store), { ...initial, comparison: readAgentFunding(store, AGENT).comparison });
  assert.equal(store.getAgent(AGENT).revision, revision, 'choosing the same payer does not end an in-flight reply');
});
