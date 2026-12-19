import { startAgentPendingSetup } from '../src/management/agent-pending-setup.ts';
import { enroll } from './fixtures/engine-binding.ts';
/**
 * The config store's side of Agent recipes (docs/design/agent-recipes.md):
 * the pending setup column, which only its own methods touch, and Create's
 * replay record.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AGENT_RECIPE_CREATE_RETENTION_MS } from '../src/config/agent-recipe-store.ts';
import { AgentExistsError, UnknownAgentError } from '../src/config/errors.ts';
import { ConfigStoreLogic } from '../src/config/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import {
  AGENT, CHANNEL, CREATOR, HOUR, OTHER_CHANNEL, START, WORKSPACE, digestOf, recipeAgent, recipeKit, waitingSetup,
} from './helpers/agent-recipe-setup.ts';

const KEY = { workspaceId: WORKSPACE, membershipId: CREATOR, requestId: 'request_one' };

function atClock<T>(now: number, run: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => now;
  return run().finally(() => { Date.now = real; });
}

// Read old.

test('a store written before the column existed opens, and every Agent in it reads as having no pending setup', async () => {
  const db = openStateDb(':memory:');
  const first = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  first.createAgent(recipeAgent());
  // The store as the previous contract left it: no column, no replay table.
  db.exec('ALTER TABLE config_agents DROP COLUMN pending_setup_json');
  db.exec('DROP TABLE config_agent_recipe_creates');
  const before = db.get('SELECT * FROM config_agents WHERE id = ?', AGENT);

  const upgraded = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  assert.deepEqual(await upgraded.getAgentPendingSetup(AGENT), { agentRevision: 1, pendingSetup: null });
  assert.deepEqual({ ...db.get('SELECT * FROM config_agents WHERE id = ?', AGENT) }, { ...before, pending_setup_json: null });
  assert.equal(await upgraded.getAgentRecipeCreate(KEY), null);
  assert.equal(upgraded.getAgent(AGENT).name, 'Reporter');
});

test('a record with a version or a field this build does not know reads as none and is left as stored', async () => {
  const kit = recipeKit();
  await kit.create();
  for (const unknown of [
    JSON.stringify({ ...waitingSetup(), version: 2 }),
    JSON.stringify({ ...waitingSetup(), later: true }),
    JSON.stringify({ ...waitingSetup(), schedules: [{ ...waitingSetup().schedules[0], later: true }] }),
    'not json',
  ]) {
    kit.db.run('UPDATE config_agents SET pending_setup_json = ? WHERE id = ?', unknown, AGENT);
    const read = await kit.config.getAgentPendingSetup(AGENT);
    assert.equal(read.pendingSetup, null);
    // No write of this build replaces a value it cannot read.
    assert.deepEqual(await kit.config.updateAgentPendingSetup(AGENT, null, read.agentRevision, 'system'),
      { outcome: 'refused', reason: 'none', agentRevision: read.agentRevision });
    assert.deepEqual(await kit.config.updateAgentPendingSetup(AGENT, waitingSetup({ schedules: [] }), read.agentRevision, 'system'),
      { outcome: 'refused', reason: 'none', agentRevision: read.agentRevision });
    assert.equal(kit.stored(), unknown);
  }
});

test('reading the pending setup of an Agent that does not exist says so', async () => {
  const kit = recipeKit();
  await assert.rejects(() => kit.config.getAgentPendingSetup('agent_missing'), UnknownAgentError);
});

// Unrelated edits.

test('renaming the Agent and changing its instructions leave the record byte for byte as it was', async () => {
  const kit = recipeKit();
  await kit.create();
  const stored = kit.stored();
  assert.ok(stored);
  const renamed = await kit.config.updateAgent(AGENT, { name: 'Weekly Reporter' }, undefined, 'system');
  const reworded = await kit.config.updateAgent(AGENT, { instructions: 'Report five changes.', enabled: false }, renamed.revision, 'system');
  await kit.config.updateAgent(AGENT, { enabled: true, description: 'Posts weekly.' }, reworded.revision, 'system');
  assert.equal(kit.stored(), stored);
  assert.deepEqual((await kit.config.getAgentPendingSetup(AGENT)).pendingSetup, waitingSetup());
  // The Agent's own config never carries it.
  assert.equal('pendingSetup' in await kit.config.getAgent(AGENT), false);
  assert.equal(JSON.stringify(await kit.config.getAgent(AGENT)).includes('Weekly report'), false);
});

test('the edit the build before the column ran, with that build\'s column list, leaves the record as it was', async () => {
  const kit = recipeKit();
  await kit.create();
  const stored = kit.stored();
  const agent = await kit.config.getAgent(AGENT);
  // updateAgent's statement as of the previous contract: every column it names, and not this one.
  const written = kit.db.run(
    `UPDATE config_agents
     SET name = ?, description = ?, instructions = ?, enabled = ?, lifecycle = ?,
         creator_membership_id = ?, edit_policy = ?, unplaced_dm_access = ?,
         configuration_generation = ?, slack_presence_json = ?, archived_at = ?, model = ?,
         model_effort = ?,
         skills_json = ?, mcp_servers_json = ?, api_connections_json = ?, repositories_json = ?,
         website_logins_json = ?, revision = revision + 1
     WHERE id = ? AND revision = ? AND credential_incarnation = ?`,
    'Renamed by an older build', null, 'Changed by an older build.', 1, 'active',
    agent.creatorMembershipId ?? null, 'creator_and_admins', 'creator_only',
    2, JSON.stringify(agent.slackPresence), null, null, null,
    '[]', '[]', '[]', '[]', '[]',
    AGENT, agent.revision, agent.credentialIncarnation ?? '',
  );
  assert.equal(written.changes, 1);
  assert.equal(kit.stored(), stored);
  assert.equal((await kit.config.getAgent(AGENT)).name, 'Renamed by an older build');
  assert.deepEqual((await kit.config.getAgentPendingSetup(AGENT)).pendingSetup, waitingSetup());
});

// Create.

test('Create writes the Agent, its pending setup and the replay record together', async () => {
  const kit = recipeKit();
  const result = await atClock(START, () => kit.create());
  assert.equal(result.outcome, 'created');
  assert.deepEqual(result.record, {
    ...KEY, payloadDigest: digestOf('payload:request_one'), agentId: AGENT, createdAt: START, expiresAt: START + HOUR, exists: true,
  });
  const agent = await kit.config.getAgent(AGENT);
  assert.equal(agent.revision, 1);
  assert.equal(agent.enabled, true);
  assert.equal(agent.unplacedDmAccess, 'creator_only');
  assert.equal(agent.creatorMembershipId, CREATOR);
  assert.deepEqual(await kit.config.getAgentPendingSetup(AGENT), { agentRevision: 1, pendingSetup: waitingSetup() });
  assert.deepEqual(await kit.config.getAgentRecipeCreate(KEY), result.record);
});

test('a recipe with nothing left to do stores no record', async () => {
  const kit = recipeKit();
  await kit.create({ version: 1, services: [], schedules: [] });
  assert.equal(kit.stored(), null);
  assert.equal((await kit.config.getAgentPendingSetup(AGENT)).pendingSetup, null);
});

test('repeating a Create returns the same Agent and writes nothing', async () => {
  const kit = recipeKit();
  const first = await kit.create();
  const rows = () => kit.db.all('SELECT id, revision, pending_setup_json FROM config_agents ORDER BY id');
  const before = rows();
  // The repeat carries another Agent ID, as a second request would: it is never used.
  const repeat = await kit.create(waitingSetup(), recipeAgent({ id: 'agent_recipe_second' }));
  assert.equal(repeat.outcome, 'replayed');
  assert.deepEqual(repeat.record, first.record);
  assert.deepEqual(rows(), before);
  assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM config_agent_recipe_creates')?.count), 1);
});

test('a repeat with another payload answers with the first record, whose digest the caller compares', async () => {
  const kit = recipeKit();
  await kit.create();
  const other = await kit.config.createAgentFromRecipe({
    ...KEY,
    payloadDigest: digestOf('another payload'),
    expiresAt: Date.now() + HOUR,
    agent: recipeAgent({ id: 'agent_recipe_second', name: 'Another' }),
    pendingSetup: waitingSetup(),
  });
  assert.equal(other.outcome, 'replayed');
  assert.ok(other.outcome === 'replayed');
  assert.equal(other.record.payloadDigest, digestOf('payload:request_one'));
  assert.equal(other.record.agentId, AGENT);
  await assert.rejects(() => kit.config.getAgent('agent_recipe_second'), UnknownAgentError);
});

test('the same request ID from another member or another workspace is another request', async () => {
  const kit = recipeKit();
  await kit.create();
  const other = await kit.config.createAgentFromRecipe({
    ...KEY,
    membershipId: 'membership_recipe_bystander',
    payloadDigest: digestOf('payload:request_one'),
    expiresAt: Date.now() + HOUR,
    agent: recipeAgent({ id: 'agent_recipe_second', creatorMembershipId: 'membership_recipe_bystander' }),
    pendingSetup: waitingSetup(),
  });
  assert.ok(other.outcome === 'created');
  assert.equal(other.record.agentId, 'agent_recipe_second');
});

test('two Creates with one key that race make one Agent, and both answer with it', async () => {
  const kit = recipeKit();
  const [left, right] = await Promise.all([
    kit.create(waitingSetup(), recipeAgent({ id: 'agent_recipe_left' })),
    kit.create(waitingSetup(), recipeAgent({ id: 'agent_recipe_right' })),
  ]);
  assert.deepEqual([left.outcome, right.outcome].sort(), ['created', 'replayed']);
  assert.equal(left.record.agentId, right.record.agentId);
  assert.deepEqual((await kit.config.listUserAgents()).map(({ id }) => id), [left.record.agentId]);
});

test('a Create whose replay row is refused rolls back with its Agent', async () => {
  const kit = recipeKit();
  // The primary key refusing the insert, as it does for the loser of a race the first read missed.
  kit.db.exec(
    `CREATE TRIGGER refuse_replay BEFORE INSERT ON config_agent_recipe_creates
     BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: config_agent_recipe_creates.workspace_id'); END`,
  );
  await assert.rejects(() => kit.create(), /UNIQUE constraint failed/);
  assert.deepEqual(await kit.config.listUserAgents(), []);
  assert.equal(await kit.config.getAgentRecipeCreate(KEY), null);
  kit.db.exec('DROP TRIGGER refuse_replay');
  assert.equal((await kit.create()).outcome, 'created');
});

test('an Agent that cannot be inserted leaves no replay row behind', async () => {
  const kit = recipeKit();
  const { slackPresence: _presence, ...plain } = recipeAgent();
  await kit.config.createAgent(plain);
  await assert.rejects(() => kit.create(), AgentExistsError);
  assert.equal(await kit.config.getAgentRecipeCreate(KEY), null);
});

test('Create picks a free handle when the recipe\'s is taken, and never replaces an Agent', async () => {
  const kit = recipeKit();
  const first = await kit.create();
  const second = await kit.create(waitingSetup(), recipeAgent({ id: 'agent_recipe_second' }), 'request_two');
  const third = await kit.create(waitingSetup(), recipeAgent({ id: 'agent_recipe_third' }), 'request_three');
  assert.deepEqual([second.outcome, third.outcome], ['created', 'created']);
  const handles = (await kit.config.listUserAgents()).map(({ id, slackPresence }) => [id, slackPresence?.normalizedHandle]);
  assert.deepEqual(handles, [
    ['agent_recipe_reporter', 'reporter'],
    ['agent_recipe_second', 'reporter-team'],
    ['agent_recipe_third', 'reporter-2'],
  ]);
  assert.equal((await kit.config.getAgent(first.record.agentId)).revision, 1);
});

test('Create refuses a request that is not a member\'s own Agent or that already holds a start', async () => {
  const kit = recipeKit();
  const input = {
    ...KEY, payloadDigest: digestOf('payload'), expiresAt: Date.now() + HOUR, agent: recipeAgent(), pendingSetup: waitingSetup(),
  };
  await assert.rejects(() => kit.config.createAgentFromRecipe({ ...input, agent: recipeAgent({ creatorMembershipId: 'membership_other' }) }));
  await assert.rejects(() => kit.config.createAgentFromRecipe({ ...input, agent: recipeAgent({ kind: 'system' }) }));
  await assert.rejects(() => kit.config.createAgentFromRecipe({ ...input, payloadDigest: 'short' }));
  await assert.rejects(() => kit.config.createAgentFromRecipe({ ...input, requestId: 'has spaces' }));
  await assert.rejects(() => kit.config.createAgentFromRecipe({
    ...input,
    pendingSetup: waitingSetup({
      activation: { id: 'activation_x', channelId: CHANNEL, actorMembershipId: CREATOR, schedules: [{ key: 'changes', scheduleId: 'routine_x', requiredConnectionAccountIds: [] }] },
    }),
  }));
  assert.deepEqual(await kit.config.listUserAgents(), []);
});

test('Create refuses a record too large for this build to read back, and makes no Agent', async () => {
  const kit = recipeKit();
  const large = waitingSetup();
  // Each task is within its own limit; together they pass what a read accepts.
  large.schedules = ['one', 'two', 'three'].map((key) => ({ ...large.schedules[1]!, key, task: 'x'.repeat(60 * 1024) }));
  await assert.rejects(() => kit.config.createAgentFromRecipe({
    ...KEY, payloadDigest: digestOf('payload'), expiresAt: Date.now() + HOUR, agent: recipeAgent(), pendingSetup: large,
  }), /Agent recipe create is invalid/);
  assert.deepEqual(await kit.config.listUserAgents(), []);
  assert.equal(await kit.config.getAgentRecipeCreate(KEY), null);
});

test('a replay row is kept for a day past its request\'s expiry, then deleted, at most 100 on each Create', async () => {
  const kit = recipeKit();
  const expired = START - AGENT_RECIPE_CREATE_RETENTION_MS;
  const insert = (requestId: string, expiresAt: number) => kit.db.run(
    `INSERT INTO config_agent_recipe_creates (workspace_id, membership_id, request_id, payload_digest, agent_id, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    WORKSPACE, CREATOR, requestId, digestOf(requestId), 'agent_long_gone', expiresAt - HOUR, expiresAt,
  );
  for (let index = 0; index < 130; index += 1) insert(`request_old_${index}`, expired - 1 - index);
  insert('request_at_the_edge', expired);
  insert('request_recent', START - HOUR);
  const count = () => Number(kit.db.get('SELECT COUNT(*) AS count FROM config_agent_recipe_creates')?.count);

  await atClock(START, () => kit.create());
  assert.equal(count(), 133 - 100);
  await atClock(START, () => kit.create(waitingSetup(), recipeAgent({ id: 'agent_recipe_second' }), 'request_two'));
  assert.equal(count(), 4);
  for (const requestId of ['request_at_the_edge', 'request_recent', 'request_one', 'request_two']) {
    assert.ok(await kit.config.getAgentRecipeCreate({ ...KEY, requestId }), requestId);
  }
  // A repeat prunes nothing: it writes nothing.
  insert('request_old_again', expired - 5);
  await atClock(START, () => kit.create());
  assert.equal(count(), 5);
});

test('a request past its own expiry writes nothing, so no row is pruned while its request could still arrive', async () => {
  const kit = recipeKit();
  const input = {
    ...KEY, payloadDigest: digestOf('payload'), agent: recipeAgent(), pendingSetup: waitingSetup(),
  };
  for (const expiresAt of [START, START - 1, 0]) {
    assert.deepEqual(await atClock(START, () => kit.config.createAgentFromRecipe({ ...input, expiresAt })), { outcome: 'expired' });
  }
  assert.deepEqual(await kit.config.listUserAgents(), []);
  assert.equal(await kit.config.getAgentRecipeCreate(KEY), null);
  // The same key, still in time, creates; after that its record answers even a late repeat's lookup.
  const created = await atClock(START, () => kit.config.createAgentFromRecipe({ ...input, expiresAt: START + 1 }));
  assert.equal(created.outcome, 'created');
  assert.ok(await kit.config.getAgentRecipeCreate(KEY));
});

// Delete and archive.

test('deleting the Agent removes the record and leaves the replay row, so a repeated Create makes no second Agent', async () => {
  const kit = recipeKit();
  const first = await kit.create();
  const agent = await kit.config.getAgent(AGENT);
  assert.equal(await kit.config.deleteAgentWithMemory(AGENT, 'delete_recipe_agent', agent.revision, agent.credentialIncarnation!), true);
  await assert.rejects(() => kit.config.getAgentPendingSetup(AGENT), UnknownAgentError);

  assert.deepEqual(await kit.config.getAgentRecipeCreate(KEY), { ...first.record, exists: false });
  const repeat = await kit.create();
  assert.equal(repeat.outcome, 'replayed');
  assert.equal(repeat.record.exists, false);
  assert.equal(repeat.record.agentId, AGENT);
  assert.deepEqual(await kit.config.listUserAgents(), []);
});

test('archiving clears the record, a restore does not bring it back, and the replay row stays', async () => {
  const kit = recipeKit();
  const first = await kit.create();
  const archived = await kit.config.archiveAgent(AGENT, undefined, 'system');
  assert.equal(archived.lifecycle, 'archived');
  assert.equal(kit.stored(), null);
  const snapshot = kit.db.get('SELECT * FROM config_agent_archive_snapshots WHERE agent_id = ?', AGENT);
  assert.equal(JSON.stringify(snapshot).includes('Weekly report'), false);
  // An archived Agent takes no record.
  assert.deepEqual(await kit.config.updateAgentPendingSetup(AGENT, waitingSetup(), archived.revision, 'system'),
    { outcome: 'refused', reason: 'agent_unavailable', agentRevision: archived.revision });

  const restored = await kit.config.restoreAgent(AGENT, undefined, undefined, 'system');
  assert.equal(restored.lifecycle, 'active');
  assert.deepEqual(await kit.config.getAgentPendingSetup(AGENT), { agentRevision: restored.revision, pendingSetup: null });
  assert.deepEqual(await kit.config.getAgentRecipeCreate(KEY), first.record);
  assert.equal((await kit.create()).outcome, 'replayed');
});

// The dedicated write.

test('a write names the Agent\'s revision, raises it, and only takes away', async () => {
  const kit = recipeKit();
  await kit.create();
  const stale = await kit.config.updateAgentPendingSetup(AGENT, waitingSetup({ channelId: OTHER_CHANNEL }), 7, 'system');
  assert.deepEqual(stale, { outcome: 'refused', reason: 'revision_conflict', agentRevision: 1 });

  const moved = await kit.config.updateAgentPendingSetup(AGENT, waitingSetup({ channelId: OTHER_CHANNEL }), 1, 'system');
  assert.deepEqual(moved, { outcome: 'written', agentRevision: 2, pendingSetup: waitingSetup({ channelId: OTHER_CHANNEL }) });
  assert.equal((await kit.config.getAgent(AGENT)).revision, 2);
  // The write the first read would have made now loses.
  assert.equal((await kit.config.updateAgentPendingSetup(AGENT, waitingSetup(), 1, 'system')).outcome, 'refused');

  const base = waitingSetup({ channelId: OTHER_CHANNEL });
  for (const grown of [
    { ...base, schedules: [...base.schedules, { ...base.schedules[0]!, key: 'added' }] },
    { ...base, schedules: [{ ...base.schedules[0]!, task: 'Post something else.' }, base.schedules[1]!] },
    { ...base, schedules: [{ ...base.schedules[0]!, cron: '* * * * *' }, base.schedules[1]!] },
    { ...base, schedules: [{ ...base.schedules[0]!, services: [] }, base.schedules[1]!] },
    { ...base, services: [...base.services, { service: 'notion', required: false }] },
    { ...base, services: [{ service: base.services[0]!.service, required: false }] },
    { ...base, version: 2 },
  ]) {
    assert.deepEqual(
      await kit.config.updateAgentPendingSetup(AGENT, grown as never, 2, 'system'),
      { outcome: 'refused', reason: 'not_a_reduction', agentRevision: 2 },
    );
  }

  const fewer = { ...base, schedules: [base.schedules[1]!], services: [] };
  assert.deepEqual(await kit.config.updateAgentPendingSetup(AGENT, fewer, 2, 'system'), { outcome: 'written', agentRevision: 3, pendingSetup: fewer });
  // Nothing left to wait for clears the column.
  const empty = await kit.config.updateAgentPendingSetup(AGENT, { ...fewer, schedules: [] }, 3, 'system');
  assert.deepEqual(empty, { outcome: 'written', agentRevision: 4, pendingSetup: null });
  assert.equal(kit.stored(), null);
  assert.deepEqual(await kit.config.updateAgentPendingSetup(AGENT, fewer, 4, 'system'), { outcome: 'refused', reason: 'none', agentRevision: 4 });
});

test('no write replaces a record while its start is unresolved', async () => {
  const kit = recipeKit();
  await kit.create();
  const started = waitingSetup({
    activation: {
      id: 'activation_one',
      channelId: CHANNEL,
      actorMembershipId: CREATOR,
      schedules: [{ key: 'changes', scheduleId: kit.startRoutineId('activation_one', 'changes'), requiredConnectionAccountIds: [] }],
    },
  });
  assert.equal((await kit.config.updateAgentPendingSetup(AGENT, started, 1, 'system')).outcome, 'written');
  for (const next of [null, waitingSetup(), waitingSetup({ channelId: OTHER_CHANNEL }), { ...started, activation: { ...started.activation!, id: 'activation_two' } }]) {
    assert.deepEqual(await kit.config.updateAgentPendingSetup(AGENT, next, 2, 'system'),
      { outcome: 'refused', reason: 'activation_unresolved', agentRevision: 2 });
  }
  assert.deepEqual((await kit.config.getAgentPendingSetup(AGENT)).pendingSetup, started);
});

test('a start that would make the record too large to read back is not written', async () => {
  const kit = recipeKit();
  const limit = 128 * 1024;
  const base = waitingSetup();
  // Each task stays within its own limit.
  const padded = (length: number) => waitingSetup({
    schedules: [
      { ...base.schedules[0]!, task: 'x'.repeat(60 * 1024) },
      { ...base.schedules[1]!, task: 'x'.repeat(length) },
      { ...base.schedules[1]!, key: 'more', task: 'x'.repeat(60 * 1024) },
    ],
  });
  // The largest record a read accepts, to the character.
  const full = padded(limit - JSON.stringify(padded(1)).length + 1);
  assert.equal(JSON.stringify(full).length, limit);
  await kit.create(full);
  assert.deepEqual((await kit.config.getAgentPendingSetup(AGENT)).pendingSetup, full);
  const stored = kit.stored();
  const started = {
    ...full,
    activation: { id: 'activation_one', channelId: CHANNEL, actorMembershipId: CREATOR, schedules: [{ key: 'changes', scheduleId: kit.startRoutineId('activation_one', 'changes'), requiredConnectionAccountIds: [] }] },
  };
  assert.deepEqual(await kit.config.updateAgentPendingSetup(AGENT, started, 1, 'system'),
    { outcome: 'refused', reason: 'not_a_reduction', agentRevision: 1 });
  assert.equal(kit.stored(), stored);
  // What it holds can still be taken away.
  const fewer = { ...full, schedules: [full.schedules[0]!] };
  assert.deepEqual(await kit.config.updateAgentPendingSetup(AGENT, fewer, 1, 'system'), { outcome: 'written', agentRevision: 2, pendingSetup: fewer });
});

test('a start that names another Channel than the record, or a schedule the record lacks, is not written', async () => {
  const kit = recipeKit();
  await kit.create();
  const derived = kit.startRoutineId('activation_one', 'changes');
  const activation = { id: 'activation_one', channelId: CHANNEL, actorMembershipId: CREATOR, schedules: [{ key: 'changes', scheduleId: derived, requiredConnectionAccountIds: [] }] };
  for (const bad of [
    { ...activation, channelId: OTHER_CHANNEL },
    { ...activation, schedules: [{ key: 'missing', scheduleId: derived, requiredConnectionAccountIds: [] }] },
    { ...activation, schedules: [] },
    // A start belongs to the Agent's creator.
    { ...activation, actorMembershipId: 'membership_recipe_admin' },
    { ...activation, schedules: [activation.schedules[0]!, { key: 'weekly', scheduleId: derived, requiredConnectionAccountIds: [] }] },
    // A start names only the routine the store derives for each schedule: not any other ID,
    // not another schedule's, and not the one another start or another Agent would derive.
    { ...activation, schedules: [{ ...activation.schedules[0]!, scheduleId: 'routine_of_someone_else' }] },
    { ...activation, schedules: [{ ...activation.schedules[0]!, scheduleId: kit.startRoutineId('activation_one', 'weekly') }] },
    { ...activation, schedules: [{ ...activation.schedules[0]!, scheduleId: kit.startRoutineId('activation_two', 'changes') }] },
  ]) {
    assert.equal((await kit.config.updateAgentPendingSetup(AGENT, waitingSetup({ activation: bad }), 1, 'system')).outcome, 'refused');
  }
  assert.equal((await kit.config.getAgent(AGENT)).revision, 1);
  assert.equal((await kit.config.updateAgentPendingSetup(AGENT, waitingSetup({ activation }), 1, 'system')).outcome, 'written');
});

test('a funded recipe cannot start or reserve any schedule, even for its creator', async t => {
  const kit = recipeKit();
  t.after(() => kit.db.close());
  await kit.create();
  await kit.join();
  await enroll(kit.config, AGENT);
  const before = kit.stored();
  await assert.rejects(startAgentPendingSetup(kit.dependencies, AGENT, { membershipId: CREATOR }), /scheduling_unavailable/);
  assert.equal(kit.stored(), before);
  assert.deepEqual(kit.allRoutines(), []);
  assert.deepEqual(kit.references(), []);
});

test('an older recipe writer cannot record a funded start and suspend its creator', async t => {
  const kit = recipeKit();
  t.after(() => kit.db.close());
  await kit.create();
  await enroll(kit.config, AGENT);
  const start = waitingSetup({ activation: {
    id: 'activation_old', channelId: CHANNEL, actorMembershipId: CREATOR,
    schedules: [{ key: 'changes', scheduleId: kit.startRoutineId('activation_old', 'changes'), requiredConnectionAccountIds: [] }],
  } });
  assert.deepEqual(await kit.config.updateAgentPendingSetup(AGENT, start, 2, 'unverified'),
    { outcome: 'refused', reason: 'agent_unavailable', agentRevision: 2 });
  assert.equal((await kit.config.getAgentFunding(AGENT)).kind, 'engine');
});
