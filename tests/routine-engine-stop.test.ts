import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { checkEngineAuthority } from '../src/config/engine-authority.ts';
import { runRoutineHeartbeat } from '../src/routines/heartbeat.ts';
import { claimRunningObservation, settleExpiredRuns } from '../src/routines/recovery-store.ts';
import { RoutineStoreLogic } from '../src/routines/store.ts';
import type { RoutineRpcRequest } from '../src/routines/types.ts';
import type { EngineLinkCall } from '../src/sandbox/native/engine-contract.ts';
import { unusedEngineBinding } from './fixtures/engine-binding.ts';
import { localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { RoutineUsageRecorder } from '../src/usage/runtime-recorder.ts';
import { CHANNEL, START, WORKSPACE } from './helpers/agent-recipe-setup.ts';
import { fixture } from './helpers/engine-occurrence.ts';
import { scheduleKit } from './helpers/funded-schedule.ts';

for (const action of ['pause', 'disable'] as const) {
  test(action + ' fences an engine attempt before receipt, across restart, Resume and a late observer', async t => {
    const { db, stores, subject, plan, agent, control, afterEngineStop, state, attach, prepare, settle, env } = await fixture(t, false);
    const { occurrenceId, instanceId, submissionId } = subject;
    const first = state();
    const { usage } = localGatewayAppStores(stores);
    await new RoutineUsageRecorder({
      operationId: occurrenceId, executionId: 'exec:' + occurrenceId, startedAt: START, agentId: agent.id, agentLabel: 'Reader',
      routineId: 'routine_hold', routineLabel: 'Read', workspaceId: WORKSPACE, channelId: CHANNEL,
      requestedModel: plan.model, engine: 'claude-code', store: usage, credentialRefId: null, credentialVersion: null,
    }).admit();
    control(action);
    assert.deepEqual(state(), { ...first, stopPending: true });
    assert.equal(afterEngineStop.mock.calls[0]?.result, true);
    assert.equal(stores.routines.claimDelivery({ occurrenceId, at: START, leaseUntil: START + 10 }), 'superseded');
    assert.throws(() => stores.routines.transitionRun({ occurrenceId, from: ['running'], to: 'succeeded', at: START }));
    assert.equal(prepare(), 'superseded');
    assert.throws(attach);
    assert.throws(settle);
    assert.equal(checkEngineAuthority(stores, subject, env), 'stopped');
    const restored = new RoutineStoreLogic(db, () => START + 100);
    control('resume', 2);
    assert.equal(afterEngineStop.mock.callCount(), 1);
    assert.equal(claimRunningObservation(restored, { occurrenceId, owner: 'other', at: START + 1, leaseUntil: START + 500 }), 'superseded');
    assert.equal(settleExpiredRuns(restored, START + 86_400_000), 0);
    const { drainEngineStops } = await import('../src/routines/engine-stop.ts');
    const calls: EngineLinkCall[] = [];
    const aborted: string[] = [];
    const binding = { ...env, ENGINE: {
      idFromName: (name: string) => name,
      get: () => ({ async engineLink(call: EngineLinkCall) {
        calls.push(call);
        if (calls.length <= 2) throw new Error('lost release');
        return { ok: true as const, spent: 2, report: { seq: 3, responseId: 'msg_2', state: 'started' as const,
          usage: { input: 13, output: 1, cacheRead: 2, cacheWrite: 0 } } };
      } }),
    } };
    const cleanup = () => drainEngineStops(restored, binding, async id => { aborted.push(id); });
    await cleanup();
    assert.equal(restored.getRun(occurrenceId)?.status, 'running');
    assert.equal(state().stopPending, true);
    assert.equal((await usage.getOperation(occurrenceId))!.measurements.length, 0);
    assert.deepEqual(calls, [calls[0], calls[0]]);
    await cleanup();
    await cleanup();
    assert.deepEqual(aborted, [instanceId, instanceId]);
    assert.deepEqual(calls, [calls[0], calls[0], calls[0]]);
    const detail = (await usage.getOperation(occurrenceId))!;
    assert.deepEqual(detail.measurements.map(m => [m.operationStatus, m.usageCompleteness, m.totalTokens, m.estimateCompleteness]),
      [['interrupted', 'partial', 16, 'not_priced']]);
    const stop = calls[0]!;
    assert.ok(stop.op === 'release' && stop.stop && !stop.unclaimedOnly);
    assert.equal(stop.turn.flueSubmissionId, submissionId);
    assert.equal(stop.first.submissionId, first.firstJobId);
    assert.equal(stop.first.expiresAt, START + 60_000);
    assert.deepEqual(stop.opened, [first.firstJobId]);
    assert.equal(restored.getRun(occurrenceId)?.status, 'skipped');
    assert.equal(restored.getRun(occurrenceId)?.flueAgentSettlement, null);
    assert.equal(state().stopPending, undefined);
    assert.throws(attach);
    assert.equal(checkEngineAuthority(stores, subject, env), 'turn_ended');
  });
}

test('a Stop during a tool blocks its result, preserves uncertain writes and survives abort failure', async t => {
  const { db, stores, env, subject, control, state, settle } = await fixture(t);
  const { occurrenceId } = subject;
  const { routines } = stores;
  assert.equal(checkEngineAuthority(stores, subject, env), 'allowed');
  control('pause');
  control('resume', 2);
  assert.throws(settle);
  assert.equal(checkEngineAuthority(stores, subject, env), 'stopped');
  const { runLedgerKeys } = await import('../src/routines/side-effect-ledgers.ts');
  const { routineOccurrenceRunKey } = await import('../src/routines/schedule-signal.ts');
  const key = runLedgerKeys(routineOccurrenceRunKey(occurrenceId)).list;
  db.run("INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, 1)", key, '{"entries":[{"status":"pending"}]}');
  const { drainEngineStops } = await import('../src/routines/engine-stop.ts');
  let releases = 0;
  const binding = { ...env, ENGINE: { idFromName: String, get: () => ({
    async engineLink() { releases++; return { ok: true as const }; },
  }) } };
  await drainEngineStops(routines, binding, async () => { throw new Error('interrupted'); });
  assert.equal(releases, 1);
  assert.equal(state().stopPending, true);
  await drainEngineStops(routines, binding, async () => {});
  assert.equal(routines.getRun(occurrenceId)?.status, 'skipped');
  assert.equal(routines.getRoutine('routine_hold')?.pausedReason, 'unknown_external_outcome');
});

test('a repeated Pause also cancels manual work on a paused schedule, leaving ordinary manual work alone', async t => {
  for (const engine of [true, false]) {
    for (const admitting of [false, true]) {
      const { actor, db, routines, add } = await scheduleKit();
      t.after(() => db.close());
      const routineId = (await add()).id;
      const input = { ...actor, routineId, expectedVersion: 1, action: 'pause' as const, idempotencyKey: 'control:pause' };
      await routines.control(input, 'system');
      const run = await routines.createOccurrence({ routineId, routineVersion: 2, runId: 'manual', triggerSource: 'run_now',
        idempotencyKey: 'manual:test', requestedBy: actor.actorId, scheduledFor: START, queuedAt: START, deadlineAt: START + 1000 });
      if (engine) db.run('UPDATE routine_runs SET engine_run_json = ?', JSON.stringify({
        v: 1, agentId: 'agent_engine', runsAsMembershipId: 'payer', requesterMembershipId: 'payer',
      }));
      if (admitting) await routines.startAdmissionAttempt({
        occurrenceId: run.id, owner: 'test', invokeStartedAt: START, leaseUntil: START + 500,
      });
      await routines.control({ ...input, expectedVersion: 2, idempotencyKey: 'control:again' }, 'system');
      assert.equal((await routines.getRun(run.id))?.status, engine ? 'cancelled' : admitting ? 'admitting' : 'queued');
    }
  }
});

test('only standalone heartbeats request a Stop drain before admission with a companion bound', async t => {
  const { routines, db } = await scheduleKit();
  t.after(() => db.close());
  const events: string[] = [];
  const env = { CHICKPEA_NATIVE_ENGINES: '[]', ENGINE: unusedEngineBinding, TAG_STATE: { getByName: () => ({
    async routinesExecute(request: RoutineRpcRequest) {
      events.push(request.kind);
      return { ok: true, value: undefined };
    },
  }) } };
  const list = routines.listRuns.bind(routines);
  const store = Object.create(routines);
  store.listRuns = (filter: Parameters<typeof list>[0]) => { events.push('admission'); return list(filter); };
  await runRoutineHeartbeat({ scheduledTime: START, owner: 'test', store, env });
  assert.deepEqual(events.slice(0, 2), ['drain_engine_stops', 'admission']);
  for (const installationId of ['first', 'second']) {
    events.length = 0;
    const hosted = scopeInstallationEnv({ ...env, CHICKPEA_TENANCY: 'installation' }, { installationId });
    await runRoutineHeartbeat({ scheduledTime: START, owner: 'test', store, env: hosted });
    assert.ok(events.includes('admission'));
    assert.ok(!events.includes('drain_engine_stops'));
  }
});

test('Disable cancels queued and admitting timed engine occurrences of both kinds', async t => {
  for (const source of ['schedule', 'once']) {
    for (const admitting of [false, true]) {
      const { db, actor, add, manual, routines } = await scheduleKit();
      t.after(() => db.close());
      const routine = await add();
      const run = await manual();
      db.run('UPDATE routine_runs SET engine_run_json = ?, trigger_source = ?, requested_by = NULL',
        JSON.stringify({ v: 1, agentId: 'agent_engine', runsAsMembershipId: 'payer' }), source);
      if (admitting) await routines.startAdmissionAttempt({
        occurrenceId: run.id, owner: 'test', invokeStartedAt: START, leaseUntil: START + 500,
      });
      await routines.control({ ...actor, action: 'disable', routineId: routine.id,
        expectedVersion: 1, idempotencyKey: 'disable:timed' }, 'system');
      assert.equal((await routines.getRun(run.id))?.status, 'cancelled');
    }
  }
});
