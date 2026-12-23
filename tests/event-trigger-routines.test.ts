/**
 * An event trigger is a routine that no clock starts. It must stay apart from
 * schedules, and its runs must get less than theirs, because they read text
 * that strangers wrote (docs/design/event-triggers.md).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { SqliteConfigStore } from '../src/config/store.ts';
import type { EffectiveSlackConfig } from '../src/config/effective-config.ts';
import { ROUTINE_FOLLOW_UP_INSTRUCTION } from '../src/routines/day-post.ts';
import { EVENT_RUN_LEDGER_INPUT } from '../src/routines/event-run.ts';
import { executeRoutineOccurrence } from '../src/routines/execution.ts';
import { normalizeRoutineSchedule } from '../src/routines/schedule.ts';
import { EVENT_TRIGGER_SCHEDULE } from '../src/routines/schedule-signal.ts';
import { agentRoutineDeletion, RoutineStoreLogic, SqliteRoutineStore } from '../src/routines/store.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { RoutineDefinition, RoutineDefinitionContent, RoutineStore, SaveRoutineInput } from '../src/routines/types.ts';
import { SqliteWorkStore } from '../src/work/store.ts';
import type { RunId } from '../src/work/types.ts';
import {
  RUNS_AS_MEMBERSHIP, SCHEDULED_CHANNEL, SCHEDULED_DUE_AT, SCHEDULED_OCCURRENCE, SCHEDULED_TRIGGER, SCHEDULED_WORKSPACE,
  saveScheduledRoutine, scheduledOccurrence, slackRequest, tryScheduledOccurrence,
} from './helpers/scheduled-occurrence.ts';

const NOW = Date.UTC(2026, 10, 30, 8, 0);
const MINUTE = 60_000;
const ACTOR = { actorId: 'user_member', actorClass: 'member' as const, workspaceId: 'T_TEST' };

function definition(overrides: Partial<RoutineDefinitionContent> = {}): RoutineDefinitionContent {
  return {
    name: 'Triage new issues', description: '', taskText: 'Say what the issue is about.', triggerKind: 'event',
    ...EVENT_TRIGGER_SCHEDULE, timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1', ...overrides,
  };
}

const untimed = { nextRunAt: null, projectedDailyStarts: 0, reservations: [] };
const saveTrigger = (store: RoutineStore, routineId: string, input: Partial<SaveRoutineInput> = {}) => store.save({
  ...ACTOR, channelId: 'C_TEST', draft: { action: 'create', routineId, definition: definition(), ...untimed },
  idempotencyKey: `save:${routineId}`, ...input,
});

const cron = { triggerKind: 'schedule' as const, scheduleInput: '0 * * * *', scheduleJson: '{"version":1,"kind":"cron","expression":"0 * * * *"}' };
function saveSchedule(store: RoutineStore, routineId: string, channelId = 'C_TEST') {
  const { nextRunAt, projectedDailyStarts, reservations } = normalizeRoutineSchedule('0 * * * *', 'UTC', NOW - MINUTE);
  return store.save({
    ...ACTOR, channelId, draft: { action: 'create', routineId, definition: definition(cron), nextRunAt, projectedDailyStarts, reservations },
    idempotencyKey: `save:${routineId}`,
  });
}

const start = (store: RoutineStore, routine: RoutineDefinition, runId: string, at = NOW) => store.createOccurrence({
  runId, idempotencyKey: `run:${runId}`, routineId: routine.id, routineVersion: routine.version,
  scheduledFor: at, triggerSource: 'event', queuedAt: at, deadlineAt: at + 15 * MINUTE,
});
const control = (store: RoutineStore, routine: RoutineDefinition, action: 'pause' | 'resume') => store.control({
  routineId: routine.id, expectedVersion: routine.version, action, actorId: ACTOR.actorId, actorClass: 'member',
  idempotencyKey: `control:${action}:${routine.version}`,
});
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;

function withStore(run: (store: SqliteRoutineStore, tick: (at: number) => void) => Promise<void>) {
  return async () => {
    let now = NOW;
    const store = new SqliteRoutineStore(':memory:', () => now);
    try { await run(store, (at) => { now = at; }); } finally { store.close(); }
  };
}

test('no clock starts an event trigger, and no schedule list shows it', withStore(async (store) => {
  const trigger = await saveTrigger(store, 'trigger_event');
  assert.deepEqual([trigger.state, trigger.nextRunAt], ['active', null]);
  const year = NOW + 365 * 24 * 60 * MINUTE;
  assert.deepEqual((await store.claimDueSchedules({ now: year, owner: 'heartbeat', limit: 25 })).runs, []);
  assert.deepEqual(await store.listRoutines(), []);
  assert.deepEqual((await store.listAdminRoutinePage({ limit: 100, state: 'all' })).routines, []);
  assert.equal(await store.getRoutine(trigger.id), undefined, 'nor by its ID');
  assert.equal(await store.markDueNow(trigger.id, NOW), undefined);
  assert.equal((await store.getRoutineOrTrigger(trigger.id))?.triggerKind, 'event');
}));

test('a caller that does not ask for triggers, as an older Worker cannot, is told there is no such schedule', () => {
  const db = openStateDb(':memory:');
  try {
    const store = new RoutineStoreLogic(db, () => NOW);
    store.save({ ...ACTOR, channelId: 'C_TEST', draft: { action: 'create', routineId: 'trigger_event', definition: definition(), ...untimed }, idempotencyKey: 'save:event' });
    const read = (request: object) => (store.execute({ kind: 'get_routine', routineId: 'trigger_event', ...request }) as { routine: RoutineDefinition | null }).routine;
    assert.equal(read({}), null);
    assert.equal(read({ triggers: true })?.triggerKind, 'event');
  } finally {
    db.close();
  }
});

test('a paused trigger starts nothing, loses its queued run, and resumes with no next run', withStore(async (store) => {
  const trigger = await saveTrigger(store, 'trigger_event');
  await start(store, trigger, 'rrun_queued');
  const paused = await control(store, trigger, 'pause');
  assert.equal((await store.getRun('rrun_queued'))?.status, 'cancelled');
  await assert.rejects(start(store, paused, 'rrun_paused'), code('routine_state_ineligible'));
  const resumed = await control(store, paused, 'resume');
  assert.deepEqual([resumed.state, resumed.nextRunAt, resumed.projectedDailyStarts], ['active', null, 0]);
  assert.equal((await start(store, resumed, 'rrun_resumed')).status, 'queued');
}));

test('a trigger and a schedule cannot pass for each other', withStore(async (store) => {
  const trigger = await saveTrigger(store, 'trigger_event');
  const schedule = await saveSchedule(store, 'routine_cron');
  const draft = (overrides: object) => ({ draft: { action: 'create' as const, routineId: 'trigger_bad', definition: definition(), ...untimed, ...overrides } });
  await assert.rejects(saveTrigger(store, 'trigger_bad', draft({ nextRunAt: NOW + MINUTE })), 'a trigger with a next run');
  await assert.rejects(saveTrigger(store, 'trigger_bad', draft({ definition: definition({ scheduleJson: cron.scheduleJson }) })), 'a trigger with a cron');
  await assert.rejects(saveTrigger(store, 'routine_bad', draft({ definition: definition({ ...cron, scheduleJson: EVENT_TRIGGER_SCHEDULE.scheduleJson }) })), 'a schedule with none');
  await assert.rejects(saveTrigger(store, 'routine_bad', { draft: { action: 'create', routineId: 'routine_bad',
    definition: definition({ ...cron, scheduleJson: '{"kind":"event","version":1}' }), nextRunAt: NOW + MINUTE, projectedDailyStarts: 24,
    reservations: [{ windowStart: NOW + MINUTE, count: 1 }] } }), code('routine_invalid_schedule'), 'however it is written');
  for (const [id, overrides] of [['routine_new', {}], ['trigger_new', { definition: definition(cron), nextRunAt: NOW + MINUTE, projectedDailyStarts: 24, reservations: [{ windowStart: NOW + MINUTE, count: 1 }] }]] as const) {
    await assert.rejects(saveTrigger(store, id, { draft: { action: 'create', routineId: id, definition: definition(), ...untimed, ...overrides } as never }),
      code('routine_trigger_kind_fixed'), `${id}: an ID says which it is`);
  }
  await assert.rejects(store.saveEventTrigger({ ...ACTOR, channelId: 'C_TEST', idempotencyKey: 'save:sourced', draft: { action: 'create', routineId: 'routine_sourced',
    definition: definition(cron), nextRunAt: NOW + MINUTE, projectedDailyStarts: 24, reservations: [{ windowStart: NOW + MINUTE, count: 1 }] } },
  { scheme: 'github', filter: { types: [], conditions: [] } }), code('routine_event_invalid'), 'a schedule takes no events');
  await assert.rejects(store.save({
    ...ACTOR, channelId: 'C_TEST', idempotencyKey: 'edit:event',
    draft: { action: 'edit', routineId: trigger.id, expectedVersion: 1, definition: definition(cron),
      nextRunAt: NOW + MINUTE, projectedDailyStarts: 24, reservations: [{ windowStart: NOW + MINUTE, count: 1 }] },
  }), code('routine_trigger_kind_fixed'));
  await assert.rejects(store.save({
    ...ACTOR, channelId: 'C_TEST', idempotencyKey: 'edit:cron',
    draft: { action: 'edit', routineId: schedule.id, expectedVersion: 1, definition: definition(), ...untimed },
  }), code('routine_trigger_kind_fixed'));
  await assert.rejects(store.createOccurrence({
    runId: 'rrun_now', idempotencyKey: 'run:now', routineId: trigger.id, routineVersion: 1, scheduledFor: NOW,
    triggerSource: 'run_now', requestedBy: ACTOR.actorId, queuedAt: NOW, deadlineAt: NOW + MINUTE,
  }), code('routine_state_ineligible'));
}));

test('where a schedule\'s post went says nothing of where its next goes', withStore(async (store) => {
  await saveSchedule(store, 'routine_cron');
  const { runs: [run] } = await store.claimDueSchedules({ now: NOW, owner: 'heartbeat', limit: 25 });
  const { db } = store as unknown as { db: { run(sql: string): void } };
  db.run("UPDATE routine_runs SET status = 'running', delivery_status = 'leased'");
  const delivered = await store.recordDelivery({ occurrenceId: run!.id, outcome: 'delivered', at: NOW, channelId: 'C_TEST', messageTs: '1795000100.000100', threadTs: '1795000050.000100' });
  assert.deepEqual([delivered.deliveryMessageTs, delivered.deliveryThreadTs], ['1795000100.000100', null]);
}));

test('a trigger that names a DM is refused and leaves nothing behind', withStore(async (store) => {
  await assert.rejects(saveTrigger(store, 'trigger_dm', {
    channelId: 'D_TEST', destination: { kind: 'direct_thread', conversationId: 'D_TEST', threadTs: '1.2', ownerMembershipId: 'membership_1' },
    draft: { action: 'create', routineId: 'trigger_dm', definition: definition({ authorityMode: 'live_direct_member_v1' }), ...untimed },
  }), code('routine_invalid_destination'));
  assert.equal(await store.getRoutineOrTrigger('trigger_dm'), undefined);
}));

test('events at their limit leave every schedule start free, and schedules at theirs leave events free', withStore(async (store, tick) => {
  const triggers = await Promise.all([1, 2, 3, 4, 5].map((n) => saveTrigger(store, `trigger_event_${n}`)));
  for (const n of [1, 2, 3, 4]) await saveSchedule(store, `routine_cron_${n}`, `C_${n}`);
  await start(store, triggers[0]!, 'rrun_1');
  await start(store, triggers[1]!, 'rrun_2');
  await assert.rejects(start(store, triggers[2]!, 'rrun_3'), code('routine_concurrent_capacity'), 'two event runs at once');
  const { runs, deferredCount } = await store.claimDueSchedules({ now: NOW, owner: 'heartbeat', limit: 25 });
  assert.deepEqual([runs.filter(({ status }) => status === 'queued').length, deferredCount], [4, 0], 'all four schedules still start');

  const finish = (occurrenceId: string) => store.transitionRun({ occurrenceId, from: ['queued'], to: 'skipped', at: NOW });
  for (const id of ['rrun_1', 'rrun_2']) await finish(id);
  // Four schedules are running, which is all a schedule may use. Events have their own room.
  await start(store, triggers[2]!, 'rrun_3');
  await start(store, triggers[3]!, 'rrun_4');
  for (const id of ['rrun_3', 'rrun_4']) await finish(id);
  await assert.rejects(start(store, triggers[4]!, 'rrun_5'), code('routine_cluster_capacity'), 'four event starts in 15 minutes');
  tick(NOW + 16 * MINUTE);
  assert.equal((await start(store, triggers[4]!, 'rrun_5', NOW + 16 * MINUTE)).status, 'queued');
}));

test('a trigger that keeps failing pauses with one notice waiting', withStore(async (store) => {
  let trigger = await saveTrigger(store, 'trigger_event');
  for (const n of [1, 2, 3]) {
    await start(store, trigger, `rrun_${n}`, NOW + n);
    await store.startAdmissionAttempt({ occurrenceId: `rrun_${n}`, owner: 'heartbeat', invokeStartedAt: NOW + n, leaseUntil: NOW + MINUTE });
    await store.transitionRun({ occurrenceId: `rrun_${n}`, from: ['admitting'], to: 'failed', at: NOW + n, failureClass: 'tool_failed', publicError: 'It failed.' });
    trigger = (await store.getRoutineOrTrigger(trigger.id))!;
  }
  assert.deepEqual([trigger.state, trigger.pausedReason], ['paused', 'consecutive_failures']);
  assert.deepEqual((await store.listPendingRecoveryDeliveries()).map(({ occurrenceId }) => occurrenceId), ['rrun_3']);
}));

const AGENT_WITH_CODE = {
  id: 'agent_parity', kind: 'user', revision: 1, name: 'Parity', instructions: 'Report on the work.', enabled: true,
  model: 'anthropic/claude-sonnet-4-6', skills: [], mcpServers: [], apiConnections: [],
  repositories: [{ id: 'repo_1', fullName: 'acme/private-app', installationId: 1, accountLogin: 'acme', enabled: true }],
};
const config = {
  workspaceId: SCHEDULED_WORKSPACE, channelId: SCHEDULED_CHANNEL, agentId: AGENT_WITH_CODE.id, agent: AGENT_WITH_CODE,
  model: AGENT_WITH_CODE.model, provider: 'anthropic', instructions: AGENT_WITH_CODE.instructions,
  modelAttribution: { source: 'pinned', providerId: 'anthropic' },
} as unknown as EffectiveSlackConfig;
const SECRETS = { memory: 'MEMORY: the launch is called Bluebird.', channel: 'CHANNEL: salaries are in the vault.' };
const surroundings = {
  taskText: 'Say what the issue is about.', provenance: null, config, memory: SECRETS.memory,
  channelMessages: [{ user: 'U_OTHER', text: SECRETS.channel, ts: '1794000000.000100' }],
};

test('an event run is sent its task and none of what a scheduled run sees around it', async () => {
  const scheduled = await scheduledOccurrence(surroundings);
  // The control: the same Agent and Channel on a schedule do reach the model.
  assert.ok(scheduled.message.body.includes(SECRETS.memory) && scheduled.message.body.includes(SECRETS.channel));
  assert.equal(scheduled.runtimePlan.repositories.length, 1);

  const event = await scheduledOccurrence({ ...surroundings, event: true });
  assert.equal(event.message.attributes.triggerSource, 'event');
  assert.match(event.message.body, /Say what the issue is about\./);
  const sent = JSON.stringify([event.message, event.runtimePlan]);
  for (const secret of [...Object.values(SECRETS), 'acme/private-app']) assert.ok(!sent.includes(secret), secret);
});

test('a run that will reply in a thread is told so before it reads the event, and any other is not', async () => {
  const body = async (thread: string | null) => {
    const store = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
    try {
      await saveScheduledRoutine(store, { ...surroundings, event: true });
      const threaded = new Proxy(store, { get: (target, key) => {
        const value = Reflect.get(target, key) as unknown;
        if (key === 'getRun') return async (id: string) => { const run = await target.getRun(id); return run && { ...run, deliveryThreadTs: thread }; };
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      const sent = await tryScheduledOccurrence(threaded, { config });
      assert.ok(sent !== 'resumable');
      return sent.message.body;
    } finally {
      store.close();
    }
  };
  const follows = await body('1795000100.000100');
  assert.ok(follows.includes(ROUTINE_FOLLOW_UP_INSTRUCTION));
  assert.ok(follows.indexOf(ROUTINE_FOLLOW_UP_INSTRUCTION) < follows.indexOf('It broke'));
  assert.ok(!(await body(null)).includes(ROUTINE_FOLLOW_UP_INSTRUCTION));
});

test('an event run is not told what the person who saved it typed', async () => {
  const typed = { ...surroundings, provenance: slackRequest(
    'Track it in https://parity.slack.com/lists/TPARITY/FREVIEWS and tell <@U0NAMED> about it.') };
  const attributes = async (event: boolean) => (await scheduledOccurrence({ ...typed, event })).message.attributes;
  // The control: a schedule may write that List, so its run is told of it.
  assert.equal((await attributes(false)).admittedListIds, '["FREVIEWS"]');
  assert.deepEqual(Object.keys(await attributes(true)).sort(), ['actorSlackUserId', 'conversationId', 'destinationKind', 'occurrenceId',
    'ownerAgentId', 'ownerMembershipId', 'requesterTimezone', 'routineId', 'scheduledFor', 'startedAt', 'threadTs', 'triggerSource', 'workspaceId']);
});

test('a trigger started by anything but its event runs nothing', async () => {
  const store = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
  try {
    await saveScheduledRoutine(store, { ...surroundings, event: true });
    // One more counted failure would pause it.
    (store as unknown as { db: { run(sql: string): void } }).db.run('UPDATE routines SET consecutive_failures = 2');
    // What an older state store would hand on: it knows no trigger, so it lets a person run one now.
    const older = new Proxy(store, {
      get: (target, key) => key === 'getRun'
        ? async (id: string) => { const run = await target.getRun(id); return run && { ...run, triggerSource: 'run_now' }; }
        : Reflect.get(target, key),
    });
    let admitted = 0;
    await assert.rejects(tryScheduledOccurrence(older, { config, admit: () => { admitted += 1; } }));
    const run = (await store.getRun(SCHEDULED_OCCURRENCE))!;
    assert.deepEqual([admitted, run.status, run.skipReason], [0, 'skipped', 'trigger_source_mismatch']);
    const trigger = (await store.getRoutineOrTrigger(SCHEDULED_TRIGGER))!;
    assert.deepEqual([trigger.state, trigger.consecutiveFailures], ['active', 2], 'and its trigger is not blamed');
  } finally {
    store.close();
  }
});

test('one already working when that is found is stopped before it is skipped', async () => {
  const store = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
  try {
    const routine = await saveScheduledRoutine(store, { ...surroundings, event: true });
    const run = await start(store, routine, 'rrun_live', SCHEDULED_DUE_AT);
    const { attempt } = await store.startAdmissionAttempt({ occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: SCHEDULED_DUE_AT, leaseUntil: SCHEDULED_DUE_AT + MINUTE });
    const { db } = store as unknown as { db: { run(sql: string, ...params: string[]): void } };
    db.run("UPDATE routine_runs SET status = 'running', trigger_source = 'run_now', flue_agent_envelope_json = ? WHERE id = ?",
      JSON.stringify({ schemaVersion: 2, instanceId: 'routineagent_live' }), run.id);
    db.run('UPDATE routine_run_admissions SET flue_agent_receipt_json = ? WHERE occurrence_id = ?',
      JSON.stringify({ submissionId: 'submission_live', acceptedAt: new Date(SCHEDULED_DUE_AT).toISOString() }), run.id);
    const statusWhenStopped: string[] = [];
    const handle = { id: 'routineagent_live', abort: async () => { statusWhenStopped.push((await store.getRun(run.id))!.status); } };
    await executeRoutineOccurrence({ env: {}, store, occurrenceId: run.id, attempt }, {
      now: () => SCHEDULED_DUE_AT, usageRecordingEnabled: false, handle: handle as never });
    assert.deepEqual(statusWhenStopped, ['running'], 'stopped once, while it was still live');
    assert.equal((await store.getRun(run.id))!.status, 'skipped');
  } finally {
    store.close();
  }
});

for (const [build, marker, refusal] of [
  ['does not narrow', {}, 'routine_admission_invalid'],
  ['did not read every event of', { events: 2 }, 'routine_admission_conflict'],
] as const) test(`an executor that ${build} an event run cannot dispatch it`, async () => {
  const store = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
  try {
    await saveScheduledRoutine(store, { ...surroundings, event: true });
    // Another build's envelope. The state store is this one's.
    const refusals: unknown[] = [];
    const older = new Proxy(store, {
      get(target, key) {
        if (key !== 'prepareAgentDispatch') return Reflect.get(target, key);
        return async (input: Parameters<RoutineStore['prepareAgentDispatch']>[0]) => {
          const { events, ...initialData } = input.envelope.initialData as Record<string, unknown>;
          assert.equal(events, 1, 'this build marks it');
          return target.prepareAgentDispatch({ ...input, envelope: { ...input.envelope, initialData: { ...initialData, ...marker } } as typeof input.envelope })
            .catch((error: unknown) => { refusals.push((error as { code?: string }).code); throw error; });
        };
      },
    });
    let admitted = 0;
    await assert.rejects(tryScheduledOccurrence(older, { config, admit: () => { admitted += 1; } }));
    assert.deepEqual(refusals, [refusal], 'the store refused it, and nothing else did');
    assert.equal(admitted, 0, 'nothing reached the Agent');
    assert.equal((await store.getRun(SCHEDULED_OCCURRENCE))?.flueAgentEnvelope ?? null, null);
  } finally {
    store.close();
  }
});

test('a run whose event is gone is skipped, and its trigger is not blamed', async () => {
  const store = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
  try {
    const routine = await saveScheduledRoutine(store, { ...surroundings, event: true });
    (store as unknown as { db: { run(sql: string): void } }).db.run('UPDATE routines SET consecutive_failures = 2');
    const run = await start(store, routine, 'rrun_gone', SCHEDULED_DUE_AT);
    const { attempt } = await store.startAdmissionAttempt({ occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: SCHEDULED_DUE_AT, leaseUntil: SCHEDULED_DUE_AT + MINUTE });
    await executeRoutineOccurrence({ env: {}, store, occurrenceId: run.id, attempt }, { now: () => SCHEDULED_DUE_AT });
    const [ended, trigger] = [await store.getRun(run.id), await store.getRoutineOrTrigger(routine.id)];
    assert.deepEqual([ended?.status, ended?.skipReason, trigger?.state, trigger?.consecutiveFailures], ['skipped', 'event_not_kept', 'active', 2]);
  } finally {
    store.close();
  }
});

test('the work ledger keeps a scheduled prompt and never an event one', async () => {
  for (const event of [false, true]) {
    const directory = mkdtempSync(join(tmpdir(), 'chickpea-event-ledger-'));
    const path = join(directory, 'state.sqlite');
    const configuration = new SqliteConfigStore(path, agentRoutineDeletion);
    const store = new SqliteRoutineStore(path, () => SCHEDULED_DUE_AT);
    const work = new SqliteWorkStore(path, { now: () => SCHEDULED_DUE_AT });
    try {
      await configuration.createAgent(AGENT_WITH_CODE as never);
      await configuration.putAgentChannelGrant({
        workspaceId: SCHEDULED_WORKSPACE, channelId: SCHEDULED_CHANNEL, agentId: AGENT_WITH_CODE.id, status: 'active',
        createdByMembershipId: RUNS_AS_MEMBERSHIP, channelLabel: 'triage', channelIsPrivate: false,
      } as never);
      const routine = await saveScheduledRoutine(store, { ...surroundings, event, sourceVisibility: 'public' });
      await configuration.putAgentScheduleReference({
        scheduleId: routine.id, agentId: AGENT_WITH_CODE.id, workspaceId: SCHEDULED_WORKSPACE, channelId: SCHEDULED_CHANNEL,
        createdByMembershipId: RUNS_AS_MEMBERSHIP, runsAsMembershipId: RUNS_AS_MEMBERSHIP, authorityReceiptId: 'receipt',
        requiredConnectionAccountIds: [], state: 'active', boundRoutineVersion: routine.version,
      }, 0);
      const { message } = await tryScheduledOccurrence(store, { config, dependencies: { workStore: work } as never }) as { message: { body: string } };
      const runId = (await store.getRun(SCHEDULED_OCCURRENCE))!.canonicalRunId;
      assert.ok(runId, 'the run is linked to the ledger');
      const ref = (await work.getRun(runId as RunId))?.preparedInputRef;
      assert.equal(ref && (await work.getContent(ref))?.body, event ? EVENT_RUN_LEDGER_INPUT : message.body);
    } finally {
      work.close();
      store.close();
      configuration.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
