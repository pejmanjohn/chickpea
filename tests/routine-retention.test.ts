import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashRoutineValue } from '../src/routines/ids.ts';
import { ROUTINE_LIMITS } from '../src/routines/limits.ts';
import { RoutineStoreLogic, SqliteRoutineStore } from '../src/routines/store.ts';
import { SettingsStoreLogic } from '../src/config/settings-store.ts';
import { promisify } from '../src/state/async-facade.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { RoutineDefinition, RoutineDefinitionContent } from '../src/routines/types.ts';

const START = Date.UTC(2026, 6, 27, 12);

function definition(): RoutineDefinitionContent {
  return {
    name: 'Retention fixture',
    description: 'Exercises body-free scheduled work retention.',
    taskText: 'Inspect the channel and safely update the configured tracker.',
    triggerKind: 'schedule',
    scheduleInput: '0 9 * * *',
    scheduleJson: '{"version":1,"kind":"cron","expression":"0 9 * * *"}',
    timezone: 'UTC',
    outputPolicy: 'post',
    authorityMode: 'live_channel_v1',
  };
}

async function createRoutine(
  store: SqliteRoutineStore,
  id: string,
  now: number,
): Promise<RoutineDefinition> {
  const tokenHash = hashRoutineValue(`token-${id}`);
  const draft = {
    action: 'create' as const,
    routineId: id,
    definition: definition(),
    nextRunAt: now + 60 * 60_000,
    projectedDailyStarts: 1,
    reservations: [{ windowStart: now + 60 * 60_000, count: 1 }],
  };
  const previewHash = hashRoutineValue(JSON.stringify(draft));
  await store.putConfirmation({
    confirmationId: `rconfirm_${id}`,
    tokenHash,
    actorId: 'U_MEMBER',
    actorClass: 'member',
    workspaceId: 'T_TEST',
    channelId: `C_${id}`,
    draft,
    previewHash,
  });
  return store.confirm({
    tokenHash,
    actorId: 'U_MEMBER',
    workspaceId: 'T_TEST',
    channelId: `C_${id}`,
    previewHash,
    idempotencyKey: `create-${id}`,
  }, 'system');
}

async function startRun(
  store: SqliteRoutineStore,
  routine: RoutineDefinition,
  id: string,
  now: number,
  deadlineAt = now + ROUTINE_LIMITS.occurrenceDeadlineMs,
) {
  const run = await store.createOccurrence({
    runId: id,
    idempotencyKey: `run-${id}`,
    routineId: routine.id,
    routineVersion: routine.version,
    scheduledFor: now,
    triggerSource: 'run_now',
    requestedBy: 'U_MEMBER',
    queuedAt: now,
    deadlineAt,
  });
  await store.startAdmissionAttempt({
    occurrenceId: run.id,
    owner: 'retention-test',
    invokeStartedAt: now + 1,
    leaseUntil: now + ROUTINE_LIMITS.admissionLeaseMs,
  });
  await store.beginOccurrence({
    occurrenceId: run.id,
    flueRunId: `flue_${id}`,
    startedAt: now + 2,
  });
  return (await store.getRun(run.id))!;
}

test('maintenance leaves an expired delivery lease to its own read back, and the heartbeat backstop settles a run no observer reached only after its window', async () => {
  let now = START;
  const store = new SqliteRoutineStore(':memory:', () => now);
  try {
    const deliveryRoutine = await createRoutine(store, 'routine_delivery_lease', now);
    const deliveryRun = await startRun(store, deliveryRoutine, 'rrun_delivery_lease', now);
    await store.claimDelivery({
      occurrenceId: deliveryRun.id,
      at: now + 3,
      leaseUntil: now + 3 + ROUTINE_LIMITS.deliveryLeaseMs,
    });
    now += ROUTINE_LIMITS.deliveryLeaseMs + 4;

    const deliveryCleanup = await store.cleanupRetention();
    assert.equal(deliveryCleanup.deliveryLeasesReconciled, 1);
    const reading = await store.getRun(deliveryRun.id);
    assert.deepEqual([reading?.status, reading?.deliveryStatus], ['running', 'unknown'], 'left for the heartbeat to read back');
    assert.ok(reading?.deliveryLeaseUntil, 'its lease window is kept for the read back');
    assert.equal((await store.getRoutine(deliveryRoutine.id))?.state, 'active');

    // No observer settled it: one delivery lease after its window, the heartbeat's backstop does, without pausing.
    now = deliveryRun.deadlineAt + ROUTINE_LIMITS.deliveryLeaseMs + 1;
    await store.cleanupRetention();
    assert.equal((await store.getRun(deliveryRun.id))?.status, 'running', 'maintenance alone settles no running run');
    assert.equal(await store.settleExpiredRuns(now), 1);
    const settled = await store.getRun(deliveryRun.id);
    assert.equal(settled?.status, 'failed');
    assert.equal(settled?.deliveryStatus, 'unknown');
    assert.equal((await store.getRoutine(deliveryRoutine.id))?.state, 'active');
    assert.equal(
      (await store.listAuditEvents({ subjectId: deliveryRoutine.id }))
        .filter((event) => event.eventType === 'routine.auto_paused').length,
      0,
    );
    const [incident] = await store.listUnreportedOperatorIncidents();
    assert.deepEqual([incident?.incidentKey, incident?.kind, incident?.nextRecoveryStep],
      [`occ:${deliveryRun.id}`, 'delivery_failed_after_recovery', 'notice_not_sent']);

    const deadlineRoutine = await createRoutine(store, 'routine_deadline', now);
    const deadlineRun = await startRun(store, deadlineRoutine, 'rrun_deadline', now, now + 100);
    now += 100 + ROUTINE_LIMITS.deliveryLeaseMs + 1;
    assert.equal(await store.settleExpiredRuns(now), 1);
    // It could have written nothing: no ledger names a write and its plan mounts no write tool.
    assert.equal((await store.getRun(deadlineRun.id))?.failureClass, 'deadline_exceeded');
    assert.equal((await store.getRoutine(deadlineRoutine.id))?.state, 'active');
  } finally {
    store.close();
  }
});

test('the heartbeat backstop pauses a run no observer reached when its ledgers hold a Slack write that may have happened', async () => {
  let now = START;
  const db = openStateDb(':memory:');
  const settings = new SettingsStoreLogic(db, () => now);
  const store = promisify(new RoutineStoreLogic(db, () => now), { close: () => db.close() }) as unknown as SqliteRoutineStore;
  try {
    const routine = await createRoutine(store, 'routine_ledger_backstop', now);
    const run = await startRun(store, routine, 'rrun_ledger_backstop', now, now + 100);
    settings.setSetting(`slack_lists.writes.v1:occurrence:${run.id}`, JSON.stringify({
      schemaVersion: 1, workspaceId: 'T_TEST',
      entries: [{ toolCallId: 'call_1', operation: 'create_item', inputSha256: 'a'.repeat(64), status: 'pending' }],
    }));
    now += 100 + ROUTINE_LIMITS.deliveryLeaseMs + 1;
    assert.equal(await store.settleExpiredRuns(now), 1);
    assert.equal((await store.getRun(run.id))?.failureClass, 'unknown_external_outcome');
    assert.equal((await store.getRoutine(routine.id))?.pausedReason, 'unknown_external_outcome');
    assert.equal((await store.listUnreportedOperatorIncidents())[0]?.kind, 'uncertain_external_effect');
  } finally {
    store.close();
  }
});

test('maintenance deletes terminal run and scheduled-work audit metadata after 365 days', async () => {
  let now = START;
  const store = new SqliteRoutineStore(':memory:', () => now);
  try {
    const routine = await createRoutine(store, 'routine_old_metadata', now);
    const run = await startRun(store, routine, 'rrun_old_metadata', now);
    await store.transitionRun({
      occurrenceId: run.id,
      from: ['running'],
      to: 'succeeded',
      at: now + 3,
      inputTokens: 10,
      outputTokens: 5,
      toolCallCount: 1,
    });
    assert.ok((await store.listAuditEvents()).length > 0);

    now += ROUTINE_LIMITS.metadataRetentionMs + ROUTINE_LIMITS.confirmationPurgeDelayMs + 10;
    const result = await store.cleanupRetention();
    assert.equal(result.runsDeleted, 1);
    assert.ok(result.auditEventsDeleted >= 3);
    assert.equal(result.confirmationsPurged, 1);
    assert.equal(result.reservationsPurged, 1);
    assert.equal(await store.getRun(run.id), undefined);
    assert.equal((await store.listAuditEvents()).length, 0);
    assert.equal((await store.getRoutine(routine.id))?.taskText, definition().taskText);
  } finally {
    store.close();
  }
});

test('resume clears the failure streak after an automatic pause', async () => {
  let now = START;
  const store = new SqliteRoutineStore(':memory:', () => now);
  try {
    let routine = await createRoutine(store, 'routine_failure_reset', now);
    for (let index = 0; index < 3; index += 1) {
      const run = await startRun(store, routine, `rrun_failure_reset_${index}`, now + index * 10);
      await store.transitionRun({
        occurrenceId: run.id,
        from: ['running'],
        to: 'failed',
        at: now + index * 10 + 3,
        failureClass: 'tool_failed',
        publicError: 'The scheduled action failed safely.',
      });
      routine = (await store.getRoutine(routine.id))!;
    }
    assert.equal(routine.consecutiveFailures, 3);
    assert.equal(routine.state, 'paused');
    now += 100;
    const resumed = await store.control({
      routineId: routine.id,
      expectedVersion: routine.version,
      action: 'resume',
      actorId: 'U_MEMBER',
      actorClass: 'member',
      idempotencyKey: 'resume-after-failures',
    }, 'system');
    assert.equal(resumed.state, 'active');
    assert.equal(resumed.consecutiveFailures, 0);
  } finally {
    store.close();
  }
});

test("maintenance deletes a deleted run's Slack write ledgers, receipts and recorded speaker, and nothing else", async () => {
  let now = START;
  const db = openStateDb(':memory:');
  const settings = new SettingsStoreLogic(db, () => now);
  const store = promisify(new RoutineStoreLogic(db, () => now), { close: () => db.close() }) as unknown as SqliteRoutineStore;
  try {
    const routine = await createRoutine(store, 'routine_kept_settings', now);
    const finish = async (id: string) => {
      const run = await startRun(store, routine, id, now);
      await store.transitionRun({ occurrenceId: run.id, from: ['running'], to: 'succeeded', at: now + 3 });
    };
    const kept = (id: string) => ['slack_lists.writes.v1:', 'slack_group_dm.v1:', 'slack_channel_create.v1:', 'slack_run_speaker.v1:']
      .map((prefix) => `${prefix}occurrence:${id}`);
    await finish('rrun_old_settings');
    now += ROUTINE_LIMITS.metadataRetentionMs / 2;
    await finish('rrun_recent_settings');
    for (const key of [...kept('rrun_old_settings'), ...kept('rrun_recent_settings'), 'slack_lists.writes.v1:turn_live']) {
      settings.setSetting(key, '{"status":"pending"}');
    }
    now += ROUTINE_LIMITS.metadataRetentionMs / 2 + 10;
    assert.equal((await store.cleanupRetention()).runsDeleted, 1);
    for (const key of kept('rrun_old_settings')) assert.equal(settings.getSetting(key), undefined, key);
    for (const key of [...kept('rrun_recent_settings'), 'slack_lists.writes.v1:turn_live']) {
      assert.equal(settings.getSetting(key), '{"status":"pending"}', key);
    }
  } finally {
    store.close();
  }
});

test('the heartbeat runs the expired-run backstop after maintenance, and a store without it still heartbeats', async () => {
  const { RoutineScheduler } = await import('../src/routines/scheduler.ts');
  const { RoutineAdmissionController } = await import('../src/routines/admission.ts');
  let now = START;
  const store = new SqliteRoutineStore(':memory:', () => now);
  try {
    const routine = await createRoutine(store, 'routine_heartbeat_backstop', now);
    const run = await startRun(store, routine, 'rrun_heartbeat_backstop', now, now + 100);
    now += 100 + ROUTINE_LIMITS.deliveryLeaseMs + 1;
    const admissions = new RoutineAdmissionController(store, { execute: async () => 'completed' });
    const sink = { info: () => {} };
    const result = await new RoutineScheduler(store, admissions, sink, () => now).heartbeat(now, 'heartbeat-backstop');
    assert.equal(result.maintenance.deadlineRunsReconciled, 1);
    assert.equal((await store.getRun(run.id))?.failureClass, 'deadline_exceeded');

    const older = new Proxy(store, {
      get: (target, key, receiver) => key === 'settleExpiredRuns' ? undefined : Reflect.get(target, key, receiver),
    });
    await new RoutineScheduler(older, new RoutineAdmissionController(older, { execute: async () => 'completed' }), sink, () => now)
      .heartbeat(now, 'heartbeat-older-store');
  } finally {
    store.close();
  }
});
