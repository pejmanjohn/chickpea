import { recipeKit, waitingSetup, AGENT as recipeId, WORKSPACE as recipeTeam, CHANNEL as recipeChannel, CREATOR } from './helpers/agent-recipe-setup.ts';
import { enroll } from './fixtures/engine-binding.ts';
/**
 * The probe C2 of docs/design/agent-recipes.md waits on: a routine stored in
 * `pending_authority` with a Channel destination never runs, is returned by
 * no list, and can be made active only by its activation.
 *
 * The routine here is the worst case the store could hold: a Channel routine
 * forced into `pending_authority` while it keeps a due `next_run_at`, its
 * reservations and an active Agent reference. Every way the scheduler and the
 * controls reach a routine is tried against it.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConfigStoreLogic } from '../src/config/store.ts';
import { agentRoutineDeletion, RoutineStoreLogic } from '../src/routines/store.ts';
import { RoutineStateError, type RoutineDefinition } from '../src/routines/types.ts';
import { openStateDb } from '../src/state/node-state-db.ts';

const HOUR = 3_600_000;
const START = Date.UTC(2026, 10, 2, 12);
const DUE = START + HOUR;
const WORKSPACE = 'T0PROBE';
const CHANNEL = 'C0PROBE';
const AGENT = 'agent_probe';
const ROUTINE = 'routine_probe_waiting';

function refuses(code: string) {
  return (error: unknown) => error instanceof RoutineStateError && error.code === code;
}

function waitingChannelRoutine() {
  const db = openStateDb(':memory:');
  let now = START;
  const config = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  const routines = new RoutineStoreLogic(db, () => now);
  config.createAgent({
    id: AGENT,
    name: 'Probe Agent',
    instructions: 'Report the weather.',
    enabled: true,
    lifecycle: 'active',
    creatorMembershipId: 'membership_probe',
    skills: [],
    mcpServers: [],
    apiConnections: [],
    repositories: [],
  });
  config.putChannel({ workspaceId: WORKSPACE, channelId: CHANNEL, lifecycle: 'active' });
  config.putAgentChannelGrant({
    workspaceId: WORKSPACE,
    channelId: CHANNEL,
    agentId: AGENT,
    status: 'active',
    createdByMembershipId: 'membership_probe',
  }, undefined, 'system');
  const saved = routines.save({
    actorId: 'U0PROBE',
    actorClass: 'member',
    workspaceId: WORKSPACE,
    channelId: CHANNEL,
    idempotencyKey: 'probe:create',
    draft: {
      action: 'create',
      routineId: ROUTINE,
      definition: {
        name: 'Morning report',
        description: '',
        taskText: 'Post the morning report.',
        triggerKind: 'schedule',
        scheduleInput: '0 * * * *',
        scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 * * * *' }),
        timezone: 'UTC',
        outputPolicy: 'post',
        authorityMode: 'live_channel_v1',
      },
      nextRunAt: DUE,
      projectedDailyStarts: 24,
      reservations: [{ windowStart: DUE, count: 1 }],
    },
  }, 'system');
  config.putAgentScheduleReference({
    scheduleId: ROUTINE,
    agentId: AGENT,
    workspaceId: WORKSPACE,
    channelId: CHANNEL,
    destinationKind: 'channel',
    createdByMembershipId: 'membership_probe',
    runsAsMembershipId: 'membership_probe',
    authorityReceiptId: 'receipt_probe',
    requiredConnectionAccountIds: [],
    boundRoutineVersion: saved.version,
    state: 'active',
  }, undefined, 'system');
  // Only the state changes: the due time, the reservations and the reference stay as an active routine's.
  db.run("UPDATE routines SET state = 'pending_authority' WHERE id = ?", ROUTINE);
  // The row every routine in this state has, which records what its activation would set.
  db.run(
    `INSERT INTO routine_pending_authority (
      routine_id, routine_version, destination_binding_digest, next_run_at,
      projected_daily_starts, reservation_windows_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ROUTINE, saved.version, 'b'.repeat(64), DUE, 24, JSON.stringify([{ windowStart: DUE, count: 1 }]), START,
  );
  const read = (): RoutineDefinition => routines.getRoutine(ROUTINE)!;
  return { db, routines, read, at: (time: number) => { now = time; } };
}

test('the probe routine is a Channel routine in pending_authority that is overdue', () => {
  const { read } = waitingChannelRoutine();
  const routine = read();
  assert.equal(routine.state, 'pending_authority');
  assert.equal(routine.destination.kind, 'channel');
  assert.equal(routine.nextRunAt, DUE);
});

test('the scheduler never claims it, however overdue it is', () => {
  const { routines, read, at, db } = waitingChannelRoutine();
  for (const now of [DUE, DUE + HOUR, DUE + 40 * 24 * HOUR]) {
    at(now);
    const batch = routines.claimDueSchedules({ now, owner: 'probe', limit: 25 });
    assert.deepEqual(batch.runs, [], `claimed at ${now}`);
  }
  assert.equal(Number(db.get('SELECT COUNT(*) AS count FROM routine_runs')?.count), 0);
  assert.equal(read().nextRunAt, DUE, 'a claim never advanced it either');
  assert.equal(read().lastScheduledAt, null);
});

test('no occurrence can be created for it: scheduled, one-time or run now', () => {
  const { routines, read, db } = waitingChannelRoutine();
  const routine = read();
  for (const triggerSource of ['schedule', 'once', 'run_now'] as const) {
    assert.throws(() => routines.createOccurrence({
      runId: `rrun_probe_${triggerSource}`,
      idempotencyKey: `probe:occurrence:${triggerSource}`,
      routineId: routine.id,
      routineVersion: routine.version,
      scheduledFor: DUE,
      triggerSource,
      requestedBy: triggerSource === 'run_now' ? 'U0PROBE' : null,
      queuedAt: DUE,
      deadlineAt: DUE + 15 * 60_000,
    }), refuses('routine_state_ineligible'), triggerSource);
  }
  assert.equal(Number(db.get('SELECT COUNT(*) AS count FROM routine_runs')?.count), 0);
});

test('marking it due does nothing', () => {
  const { routines, read } = waitingChannelRoutine();
  routines.markDueNow(ROUTINE, START);
  assert.equal(read().nextRunAt, DUE);
  assert.equal(read().state, 'pending_authority');
});

test('no control makes it active: resume and pause are refused, and a disable cannot be resumed', () => {
  const { routines, read, at } = waitingChannelRoutine();
  const control = (action: 'pause' | 'resume' | 'disable', suffix: string) => routines.control({
    routineId: ROUTINE,
    expectedVersion: read().version,
    action,
    actorId: 'U0PROBE',
    actorClass: 'member',
    idempotencyKey: `probe:control:${suffix}`,
  }, 'system');
  assert.throws(() => control('resume', 'resume'), refuses('routine_transition_invalid'));
  assert.throws(() => control('pause', 'pause'), refuses('routine_transition_invalid'));
  assert.equal(read().state, 'pending_authority');

  assert.equal(control('disable', 'disable').state, 'disabled');
  assert.throws(() => control('resume', 'resume-after-disable'), refuses('routine_transition_invalid'));
  assert.equal(read().state, 'disabled');
  at(DUE + HOUR);
  assert.deepEqual(routines.claimDueSchedules({ now: DUE + HOUR, owner: 'probe', limit: 25 }).runs, []);
});

test('an edit is refused while it waits', () => {
  const { routines, read } = waitingChannelRoutine();
  const routine = read();
  assert.throws(() => routines.save({
    actorId: 'U0PROBE',
    actorClass: 'member',
    workspaceId: WORKSPACE,
    channelId: CHANNEL,
    idempotencyKey: 'probe:edit',
    draft: {
      action: 'edit',
      routineId: routine.id,
      expectedVersion: routine.version,
      definition: {
        name: routine.name,
        description: routine.description,
        taskText: 'Post something else.',
        triggerKind: routine.triggerKind,
        scheduleInput: routine.scheduleInput,
        scheduleJson: routine.scheduleJson,
        timezone: routine.timezone,
        outputPolicy: routine.outputPolicy,
        authorityMode: routine.authorityMode,
      },
      nextRunAt: DUE,
      projectedDailyStarts: 24,
      reservations: [{ windowStart: DUE, count: 1 }],
    },
  }, 'system'), refuses('routine_authority_pending'));
});

test('the DM activation cannot make a Channel routine active', () => {
  const { routines, read } = waitingChannelRoutine();
  assert.throws(() => routines.activateDirectRoutine({
    routineId: ROUTINE,
    expectedVersion: read().version,
    expectedReferenceRevision: 1,
    destinationBindingDigest: 'a'.repeat(64),
  }, 'system'), refuses('routine_authority_binding_invalid'));
  assert.equal(read().state, 'pending_authority');
});

test('no list returns it: it is its start\'s alone until it is activated', () => {
  const { routines } = waitingChannelRoutine();
  assert.deepEqual(routines.listRoutines(WORKSPACE, CHANNEL), []);
  assert.deepEqual(routines.listRoutines(), []);
  for (const state of ['current', 'all', 'disabled', 'deleted'] as const) {
    assert.deepEqual(routines.listAdminRoutinePage({ state, limit: 20 }).routines, [], state);
  }
  assert.equal(routines.getRoutine(ROUTINE)!.state, 'pending_authority');
});

test('a DM routine in the same state is still listed, as it was', () => {
  const { db, routines } = waitingChannelRoutine();
  db.run("UPDATE routines SET destination_kind = 'direct_thread', direct_thread_ts = '1700000000.000100', direct_owner_membership_id = 'membership_probe' WHERE id = ?", ROUTINE);
  assert.deepEqual(routines.listRoutines(WORKSPACE, CHANNEL).map(({ id, state }) => [id, state]), [[ROUTINE, 'pending_authority']]);
  assert.deepEqual(routines.listAdminRoutinePage({ state: 'all', limit: 20 }).routines.map(({ id }) => id), [ROUTINE]);
});

for (const stage of ['save', 'activate']) {
  test('recipe ' + stage + ' accepts a workspace connection change without bypassing activation', async t => {
    const kit = recipeKit();
    t.after(() => kit.db.close());
    await kit.create();
    await kit.join();
    const activationId = 'activation_test';
    const routineId = kit.startRoutineId(activationId, 'changes');
    const step = { agentId: recipeId, activationId, routineId, scheduleKey: 'changes' };
    const start = waitingSetup({ activation: {
      id: activationId, channelId: recipeChannel, actorMembershipId: CREATOR,
      schedules: [{ key: 'changes', scheduleId: routineId, requiredConnectionAccountIds: [] }],
    } });
    assert.equal((await kit.config.updateAgentPendingSetup(recipeId, start, 1, 'system')).outcome, 'written');
    const save = () => kit.routines.saveRecipeRoutineInactive({ ...step, workspaceId: recipeTeam, actorUserId: 'user_test' });
    if (stage === 'activate') assert.equal((await save()).outcome, 'saved');
    await enroll(kit.config, recipeId);
    if (stage === 'save') assert.equal((await save()).outcome, 'saved');
    assert.equal((await kit.routines.getRoutine(routineId))?.state, 'pending_authority');
    assert.deepEqual(kit.references(), []);
    assert.equal((await kit.routines.activateRecipeRoutine(step)).outcome, 'activated');
    assert.equal(kit.references().length, 1);
  });
}
