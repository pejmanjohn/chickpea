import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { RunFailureCause } from '../src/observability/run-failure.ts';
import { runFailurePolicy } from '../src/observability/run-failure-policy.ts';
import { opaqueRunRef } from '../src/observability/runtime-latency.ts';
import { reportOperatorIncident } from '../src/routines/recovery.ts';
import { RoutineStoreLogic } from '../src/routines/store.ts';
import { promisify } from '../src/state/async-facade.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { SqlParam } from '../src/state/state-db.ts';
import { saveScheduledRoutine } from './helpers/scheduled-occurrence.ts';

const midnight = Date.UTC(2026, 10, 30);
const quarter = 15 * 60_000;

async function fixture(t: TestContext, event = false) {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const logic = new RoutineStoreLogic(db, () => midnight);
  const store = promisify(logic, { close() {} });
  const routine = await saveScheduledRoutine(store, { taskText: 'Check the report.', event, provenance: null });
  let index = 0;
  async function admit(at = midnight + index * quarter) {
    const run = await store.createOccurrence({
      runId: 'rrun_' + ++index, routineId: routine.id, routineVersion: routine.version, idempotencyKey: 'run:' + index,
      triggerSource: event ? 'event' : 'schedule', scheduledFor: at, queuedAt: at, deadlineAt: at + 60_000,
    });
    await store.startAdmissionAttempt({ occurrenceId: run.id, owner: 'test', invokeStartedAt: at, leaseUntil: at + 30_000 });
    return run;
  }
  return { store, logic, db, routine, admit };
}

test('96 failed admissions in one UTC day count every run and report at 1, 3 and 10', async t => {
  const { admit, store, routine } = await fixture(t);
  const revisions: number[] = [];
  const key = `failed:${routine.id}:admission_failed:2026-11-30`;
  for (let n = 1; n <= 97; n++) {
    const run = await admit();
    const at = run.queuedAt + 1;
    await store.resolveAdmission({ occurrenceId: run.id, attempt: 1, outcome: 'unknown', at });
    const pending = await store.listUnreportedOperatorIncidents();
    if (n === 97) {
      assert.deepEqual(pending.map(i => [i.incidentKey, i.attemptCount, i.revision]),
        [[`failed:${routine.id}:admission_failed:2026-12-01`, 1, 1]]);
      break;
    }
    if (pending.length) {
      revisions.push(n);
      assert.deepEqual(pending.map(i => [i.incidentKey, i.attemptCount, i.revision]), [[key, n, revisions.length]]);
      await store.markOperatorIncidentReported({ incidentKey: key, revision: revisions.length, at });
    }
    const row = await store.markOperatorIncidentReported({ incidentKey: key, revision: 1, at });
    assert.deepEqual([row?.attemptCount, row?.occurrenceId, row?.reportedRevision],
      [n, opaqueRunRef(run.canonicalRunId ?? run.id), revisions.length]);
  }
  assert.deepEqual(revisions, [1, 3, 10]);
});

test('a stale acknowledgement leaves the new revision pending, with the latest run and stage', async t => {
  const { admit, store } = await fixture(t, true);
  for (const stage of ['model', 'model', 'prepare'] as const) {
    const run = await admit();
    await store.transitionRun({ occurrenceId: run.id, from: ['admitting'], to: 'failed', at: run.queuedAt + 1,
      failureClass: 'schedule_invalid', diagnostic: { cause: 'admission_failed', stage } });
  }
  const [incident] = await store.listUnreportedOperatorIncidents();
  assert.ok(incident);
  await store.markOperatorIncidentReported({ incidentKey: incident.incidentKey, revision: 1, at: midnight + 4 * quarter });
  assert.deepEqual((await store.listUnreportedOperatorIncidents()).map(i => [i.revision, i.reportedRevision, i.failedStage]),
    [[2, 1, 'prepare']]);
});

test('two causes stay separate, replays do not count, and the third consecutive failure keeps the pause incident', async t => {
  const { admit, store, routine } = await fixture(t);
  const ids: string[] = [];
  for (const cause of ['provider_http', 'result_invalid', 'provider_http'] as const) {
    const run = await admit();
    const at = run.queuedAt + 1;
    const input = { occurrenceId: run.id, from: ['admitting'], to: 'failed', at,
      failureClass: cause === 'result_invalid' ? 'result_invalid' : 'tool_failed', diagnostic: { cause, stage: 'model' } } as const;
    await store.transitionRun(input);
    await store.transitionRun(input);
    await reportOperatorIncident(store, run.id, 'execution', at);
    ids.push(run.id);
  }
  assert.equal((await store.getRoutine(routine.id))?.state, 'paused');
  assert.deepEqual((await store.listUnreportedOperatorIncidents()).map(i => [i.kind, i.incidentKey, i.attemptCount]), [
    ['run_failed', `failed:${routine.id}:provider_http:2026-11-30`, 1],
    ['run_failed', `failed:${routine.id}:result_invalid:2026-11-30`, 1],
    ['platform_fault_paused', 'occ:' + ids[2], 1],
  ]);
});

const silent = [
  'context_too_long', 'access_denied', 'credential_unavailable', 'out_of_usage', 'installation_not_admitted',
  'model_connection_missing', 'model_unsupported', 'model_route_unavailable', 'engine_route_changed',
  'engine_member_inactive', 'engine_agent_changed', 'engine_plan_limit', 'monthly_hours', 'subscription_busy',
  'engine_capacity', 'engine_stopped', 'web_access_unavailable', 'engine_access_ended', 'engine_routine_access',
  'schedule_skipped', 'cancelled', 'superseded', 'codex_limit', 'codex_context', 'codex_model',
  'claude_limit', 'claude_context', 'claude_model',
] as const satisfies readonly RunFailureCause[];

test('customer actions, usage limits and withdrawn runs stay silent even under a generic failure class', async t => {
  const { store, admit } = await fixture(t);
  assert.deepEqual(Object.keys(runFailurePolicy).filter(key => !runFailurePolicy[key as RunFailureCause].alert).sort(),
    [...silent].sort());
  for (const cause of silent) {
    const run = await admit();
    await store.transitionRun({ occurrenceId: run.id, from: ['admitting'], to: 'failed', at: run.queuedAt + 1,
      failureClass: 'schedule_invalid', diagnostic: { cause, stage: 'prepare' } });
    assert.deepEqual(await store.listUnreportedOperatorIncidents(), [], cause);
  }
});

test('a pause after the run ended does not turn its failure into two incidents', async t => {
  const { store, admit, routine } = await fixture(t);
  const run = await admit(midnight - quarter);
  await store.transitionRun({ occurrenceId: run.id, from: ['admitting'], to: 'failed', at: midnight - 1,
    failureClass: 'result_invalid' });
  await store.control({ action: 'pause', routineId: routine.id, expectedVersion: routine.version,
    actorClass: 'operator', actorId: 'operator', idempotencyKey: 'pause' });
  await reportOperatorIncident(store, run.id, 'execution', midnight);
  assert.deepEqual((await store.listUnreportedOperatorIncidents()).map(i => i.kind), ['run_failed']);
});

test('an ordinary skip cannot alert even with a platform failure diagnostic', async t => {
  const { store, admit } = await fixture(t);
  for (const skipReason of ['trigger_source_mismatch', 'overlap', 'missed_schedule']) {
    const run = await admit();
    await store.transitionRun({ occurrenceId: run.id, from: ['admitting'], to: 'skipped', at: run.queuedAt + 1,
      skipReason, diagnostic: { cause: 'provider_http', stage: 'model' } });
  }
  assert.deepEqual(await store.listUnreportedOperatorIncidents(), []);
});

test('a run that ends because its schedule was deleted, or for want of capacity, alerts nobody', async t => {
  const { db, store, admit, routine } = await fixture(t);
  const end = async (failureClass: 'capacity_limited' | 'result_invalid') => {
    const run = await admit();
    await store.transitionRun({ occurrenceId: run.id, from: ['admitting'], to: 'failed', at: run.queuedAt + 1, failureClass });
  };
  await end('capacity_limited');
  const last = await admit();
  db.run('UPDATE routines SET deleted_at = ? WHERE id = ?', midnight, routine.id);
  await store.transitionRun({ occurrenceId: last.id, from: ['admitting'], to: 'failed', at: last.queuedAt + 1,
    failureClass: 'result_invalid' });
  assert.deepEqual(await store.listUnreportedOperatorIncidents(), []);
});

test('an admission the heartbeat gives up on alerts once', async t => {
  const { store, admit, routine } = await fixture(t);
  const run = await admit(midnight - 2 * quarter);
  await store.cleanupRetention();
  assert.equal((await store.getRun(run.id))?.failureClass, 'admission_unknown');
  assert.deepEqual((await store.listUnreportedOperatorIncidents()).map(i => [i.kind, i.incidentKey]),
    [['run_failed', `failed:${routine.id}:admission_failed:2026-11-30`]]);
});

test('a failed incident write cannot delay or change settlement, and says so', async t => {
  const { db, logic, admit } = await fixture(t);
  const run = await admit();
  const write = db.run.bind(db);
  let attempts = 0;
  t.mock.method(db, 'run', (sql: string, ...args: SqlParam[]) => {
    if (sql.includes('INSERT INTO routine_operator_incidents')) {
      attempts++;
      throw new Error('incident store unavailable');
    }
    return write(sql, ...args);
  });
  const ended = logic.transitionRun({ occurrenceId: run.id, from: ['admitting'], to: 'failed', at: midnight + 1,
    failureClass: 'tool_failed', diagnostic: { cause: 'provider_timeout', stage: 'model' } });
  assert.equal(ended.status, 'failed');
  assert.equal(attempts, 0);
  await Promise.resolve();
  assert.equal(attempts, 1);
  assert.deepEqual(logic.getRun(run.id), ended);
  assert.equal(logic.getRoutine(run.routineId)?.consecutiveFailures, 1);
  const lost = (console.warn as unknown as { mock: { calls: { arguments: Record<string, unknown>[] }[] } }).mock.calls
    .map(call => call.arguments[0]!).filter(line => line.event === 'routine.operator_incident_lost');
  assert.deepEqual(lost, [{ component: 'runtime', event: 'routine.operator_incident_lost', cause: 'provider_timeout',
    stage: 'model', runRef: opaqueRunRef(run.canonicalRunId ?? run.id), errorKind: 'Error' }]);
});

test('subscription failures use the fault and alert policy for the same condition elsewhere', () => {
  for (const [cause, equivalent] of [
    ['codex_limit', 'engine_plan_limit'], ['codex_context', 'context_too_long'], ['codex_model', 'model_unsupported'],
    ['codex_auth', 'engine_credential_rejected'], ['codex_connection', 'provider_connection_failed'],
    ['codex_internal', 'provider_http'], ['claude_api', 'provider_http'], ['claude_auth', 'engine_credential_rejected'],
    ['claude_limit', 'engine_plan_limit'], ['claude_context', 'context_too_long'], ['claude_model', 'model_unsupported'],
    ['claude_result', 'result_invalid'],
  ] as const) assert.deepEqual(runFailurePolicy[cause], runFailurePolicy[equivalent], cause);
});
