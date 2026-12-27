import bundledEngines from '../catalog/engines.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { CfRoutineStore } from '../src/config/cf-state-proxies.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import { startAgentPendingSetup } from '../src/management/agent-pending-setup.ts';
import { reassignRoutineAgentAuthority } from '../src/routines/agent-authority.ts';
import { executeRecoveryRequest } from '../src/routines/recovery-store.ts';
import { executeSlackScheduleCommand } from '../src/routines/slack-command.ts';
import type { RoutineRpcRequest } from '../src/routines/types.ts';
import { enroll, routeForEnrollment, savedSubscription, workspaceIdentity } from './fixtures/engine-binding.ts';
import { ADMIN, AGENT, CREATOR, HOUR, START, WORKSPACE, recipeKit } from './helpers/agent-recipe-setup.ts';
import { scheduleKit } from './helpers/funded-schedule.ts';

async function setup(t: TestContext) {
  t.after((await import('./fixtures/engine-binding.ts')).fixtureKeyring());
  t.mock.method(Date, 'now', () => START);
  t.after(routeForEnrollment(AGENT, CREATOR));
  const f = await scheduleKit();
  t.after(() => f.db.close());
  await workspaceIdentity(f.config, WORKSPACE);
  await f.config.ensureWorkspaceInstallation({ workspaceId: WORKSPACE, transportMode: 'direct', botUserId: 'UBOT', runtimeContract: 'chickpea-v1' });
  await f.config.updateAgent(AGENT, { model: 'anthropic/claude-sonnet-4-6' }, undefined);
  await f.join();
  const routine = await f.add();
  const due = { now: routine.nextRunAt!, owner: 'timer', limit: 1 };
  const marker = (id: string) => JSON.parse(String(f.db.get('SELECT engine_run_json FROM routine_runs WHERE id = ?', id)?.engine_run_json));
  const run = (actorMembershipId = CREATOR, expectedVersion = 1) => executeSlackScheduleCommand({
    kind: 'run', actionKey: 'manual', itemId: 'run', actorUserId: actorMembershipId, actorMembershipId,
    // Older callers supplied a version. It never selects the queued revision.
    routineId: routine.id, ...{ expectedVersion },
  }, { config: f.config, routines: f.routines, identity: f.dependencies.identity,
    schedulingAvailable: true, env: undefined, now: () => START });
  return { ...f, routine, due, marker, run };
}

test('switching the connection preserves cadence, earlier work and pauses for both members', async t => {
  const f = await setup(t);
  const other = await f.add('routine_other', ADMIN);
  const paused = await f.routines.control({ ...f.actor, routineId: (await f.add('routine_paused')).id,
    expectedVersion: 1, action: 'pause', idempotencyKey: 'pause:own' }, 'system');
  const previous = await f.manual();
  const reservations = () => f.db.all('SELECT * FROM routine_schedule_reservations WHERE routine_id = ?', f.routine.id);
  const before = reservations();
  await enroll(f.config, AGENT);
  assert.equal((await f.routines.getRun(previous.id))?.status, 'queued');
  const unchanged = async () => {
    assert.deepEqual(await f.routines.getRoutine(f.routine.id), f.routine);
    assert.deepEqual(reservations(), before);
    assert.deepEqual(await f.routines.getRoutine(paused.id), paused);
    assert.deepEqual(await f.routines.getRoutine(other.id), other);
  };
  await unchanged();
  await f.clear();
  assert.equal((await f.routines.getRun(previous.id))?.status, 'queued');
  await unchanged();
  await f.routines.transitionRun({ occurrenceId: previous.id, from: ['queued'], to: 'cancelled', at: START });
  const [ordinary] = (await f.routines.claimDueSchedules(f.due)).runs;
  assert.equal(ordinary?.routineId, f.routine.id);
  assert.equal(f.marker(ordinary.id), null);
});

test('Run now binds its requester and saved principal, even on a pause', async t => {
  const f = await setup(t);
  await enroll(f.config, AGENT);
  const paused = await f.routines.control({ ...f.actor, routineId: f.routine.id, expectedVersion: 1,
    action: 'pause', idempotencyKey: 'pause:own' }, 'system');
  const first = await f.run(CREATOR, 1); // A stale card still runs the saved version.
  assert.ok(first.effect === 'run_queued');
  assert.equal((await f.routines.getRun(first.runId))?.routineVersion, paused.version);
  assert.deepEqual(f.marker(first.runId), { v: 2, agentId: AGENT, runsAsMembershipId: CREATOR, requesterMembershipId: CREATOR });
  assert.deepEqual(await f.run(CREATOR, paused.version), first);
  await assert.rejects(f.run(ADMIN, paused.version), /not available/);
  assert.deepEqual(await f.run(CREATOR, 1), first);
  assert.equal((await f.routines.listRuns()).length, 1);
});

test('legacy holds wait for explicit Resume and takeover uses the current Runs as, even after a teammate edit', async t => {
  const f = await setup(t);
  const assign = (id: string) => reassignRoutineAgentAuthority({ scheduleId: f.routine.id, runsAsMembershipId: id,
    config: f.config, identity: f.dependencies.identity });
  await assign(ADMIN);
  const edited = await edit(f);
  const ref = (await f.config.getAgentScheduleReference(edited.id))!;
  await f.config.putAgentScheduleReference({ ...ref, boundRoutineVersion: edited.version }, ref.revision);
  await assign(CREATOR);
  f.db.run("UPDATE routines SET state='paused', paused_reason='schedule_unavailable', next_run_at=NULL WHERE id=?", edited.id);
  await enroll(f.config, AGENT);
  const held = (await f.routines.getRoutine(edited.id))!;
  assert.equal(held.pausedReason, 'schedule_unavailable');
  const resumed = await f.resume(held.version);
  assert.equal(resumed.taskText, 'Revised task.');
  const [run] = (await f.routines.claimDueSchedules({ ...f.due, now: resumed.nextRunAt! })).runs;
  assert.equal((await f.config.getAgentScheduleReference(run!.routineId))?.runsAsMembershipId, CREATOR);
});

async function edit(f: Awaited<ReturnType<typeof setup>>) {
  const definition = (await f.routines.listRevisions(f.routine.id))[0]!.definition!;
  return f.routines.save({ ...f.actor, actorId: ADMIN, draft: { action: 'edit', routineId: f.routine.id,
    expectedVersion: 1, definition: { ...definition, taskText: 'Revised task.' }, nextRunAt: f.due.now,
    projectedDailyStarts: 24, reservations: f.routine.reservationWindows }, idempotencyKey: 'save:edited' });
}

test('a teammate edit preserves sibling claims but cannot dispatch on the old binding or authorize a manual replay', async t => {
  const f = await setup(t);
  await f.add('routine_sibling');
  await enroll(f.config, AGENT);
  const first = await f.run();
  assert.ok(first.effect === 'run_queued');
  await f.routines.transitionRun({ occurrenceId: first.runId, from: ['queued'], to: 'cancelled', at: START });
  await edit(f);
  assert.ok(savedSubscription(f.config));
  const due = (await f.routines.claimDueSchedules({ ...f.due, limit: 2 })).runs;
  assert.ok(due.some(run => run.routineId === 'routine_sibling'));
  const edited = due.find(run => run.routineId === f.routine.id);
  assert.equal(edited?.status, 'queued');
  const occurrenceId = edited.id;
  const { attempt, attemptId } = await f.routines.startAdmissionAttempt({
    occurrenceId, owner: 'timer', invokeStartedAt: f.due.now, leaseUntil: f.due.now + 5000,
  });
  const ref = (await f.config.getAgentScheduleReference(edited.routineId))!;
  assert.throws(() => f.routineLogic.prepareAgentDispatch({
    occurrenceId, attempt, startedAt: f.due.now, resolvedAccessHash: 'a'.repeat(64), resolvedAgentId: AGENT,
    resolvedAuthorityReceiptId: ref.authorityReceiptId, resolvedRunsAsMembershipId: CREATOR,
    model: 'anthropic/claude-sonnet-4-6', traceId: occurrenceId,
    envelope: { schemaVersion: 2, attemptId, instanceId: 'instance_edited', idempotencyKey: attemptId,
      initialData: { runtimePlan: { runtimeModelRoute: { source: 'native_engine' } } },
      message: { kind: 'signal', type: 'schedule', body: 'Revised task.', attributes: {
        routineId: edited.routineId, occurrenceId, workspaceId: ref.workspaceId, conversationId: ref.channelId,
        destinationKind: 'channel', ownerAgentId: AGENT, ownerMembershipId: CREATOR, threadTs: '',
        triggerSource: 'schedule', scheduledFor: String(f.due.now),
      } } },
  }, true), { code: 'routine_action_unavailable' });
  assert.equal((await f.routines.getRun(occurrenceId))?.status, 'admitting');
  await assert.rejects(f.run(ADMIN), /active Runs as assignment/);
  await edit(f);
  assert.ok(savedSubscription(f.config), 'the replay is not an edit');
});

for (const engine of ['claude-code', 'codex'] as const) {
  for (const reason of ['personal pause', 'schedule_unavailable']) {
    test(engine + ' Admin can Resume after a ' + reason, async t => {
      const f = await setup(t);
      t.after(routeForEnrollment(AGENT, CREATOR, engine));
      const control = (action: 'pause' | 'resume', actorMembershipId: string, expectedVersion: number) =>
        executeSlackScheduleCommand({
          kind: 'control', action, actionKey: action + expectedVersion, itemId: 'control',
          actorUserId: actorMembershipId, routineId: f.routine.id, expectedVersion,
        }, { config: f.config, routines: f.routines, identity: f.dependencies.identity, schedulingAvailable: true, env: undefined });
      await enroll(f.config, AGENT, engine === 'codex' ? 'openai/gpt-6.1-terra' : undefined, engine);
      if (reason === 'schedule_unavailable') f.db.run("UPDATE routines SET state='paused', paused_reason='schedule_unavailable', next_run_at=NULL WHERE id=?", f.routine.id);
      if (reason === 'personal pause') await control('pause', CREATOR, 1);
      const paused = (await f.routines.getRoutine(f.routine.id))!;
      assert.equal(paused.state, 'paused');
      if (reason === 'schedule_unavailable') assert.equal(paused.pausedReason, reason);
      assert.deepEqual((await f.routines.claimDueSchedules(f.due)).runs, []);
      const resumed = (await control('resume', ADMIN, paused.version)).routine;
      const [run] = (await f.routines.claimDueSchedules({ ...f.due, now: resumed.nextRunAt! })).runs;
      assert.equal((await f.config.getAgentScheduleReference(run!.routineId))?.runsAsMembershipId, CREATOR);
      const stopped = (await control('pause', ADMIN, resumed.version)).routine;
      assert.equal(stopped.state, 'paused');
      await f.clear();
      assert.equal((await control('resume', ADMIN, stopped.version)).routine.state, 'active');
    });
  }

  test(engine + ' Admin Run now runs as the saved member and replays after an ordinary Agent edit', async t => {
    const f = await setup(t);
    t.after(routeForEnrollment(AGENT, CREATOR, engine));
    await enroll(f.config, AGENT, engine === 'codex' ? 'openai/gpt-6.1-terra' : undefined, engine);
    const first = await f.run(ADMIN);
    assert.ok(first.effect === 'run_queued');
    assert.deepEqual(f.marker(first.runId), { v: 2, agentId: AGENT, requesterMembershipId: ADMIN, runsAsMembershipId: CREATOR });
    await f.config.updateAgent(AGENT, { instructions: 'Updated' }, undefined);
    assert.ok(savedSubscription(f.config, engine));
    assert.deepEqual(await f.run(ADMIN), first);
    await assert.rejects(f.run(CREATOR), /not available/);
  });
}

test('new claims exclude legacy executors, old sweeps leave the marker alone and history stays visible', async t => {
  const f = await setup(t);
  const store = f.routineLogic;
  const proxy = new CfRoutineStore({ routinesExecute: async (request: RoutineRpcRequest, engines?: 1) =>
    ({ ok: true, value: store.execute(request as never, engines) }) } as unknown as TagStateRpc);
  await enroll(f.config, AGENT);
  const result = await f.run();
  assert.ok(result.effect === 'run_queued');
  const run = (await proxy.getRun(result.runId))!;
  assert.equal(f.marker(run.id).v, 2);
  store.execute({ kind: 'claim_due_schedules', input: { ...f.due, now: START } });
  const filter = { statuses: ['queued', 'admitting', 'running'] as const };
  assert.deepEqual(store.execute({ kind: 'list_runs', filter: { statuses: [...filter.statuses] } }), { kind: 'runs', runs: [] });
  assert.equal((await proxy.listRuns({ statuses: [...filter.statuses] }))[0]?.id, run.id);
  assert.deepEqual(store.execute({ kind: 'list_runs', filter: { routineId: run.routineId } }), { kind: 'runs', runs: [run] });
  const input = { occurrenceId: run.id, owner: 'reader', invokeStartedAt: f.due.now, leaseUntil: f.due.now + 5000 };
  assert.throws(() => store.execute({ kind: 'start_admission', input }), /not available/);
  await proxy.startAdmissionAttempt(input);
  assert.throws(() => store.execute({ kind: 'transition_run', input: {
    occurrenceId: run.id, from: ['admitting'], to: 'failed', at: f.due.now,
  } }), /not available/);
  assert.throws(() => executeRecoveryRequest(store, { kind: 'claim_running_observation',
    input: { occurrenceId: run.id, owner: 'old', at: f.due.now, leaseUntil: f.due.now + 100 } }), /not available/);
});

test('a due occurrence carrying an old funding marker closes without dispatch', async t => {
  const f = await setup(t);
  const old = await f.manual();
  const marker = { v: 1, agentId: AGENT, runsAsMembershipId: CREATOR, requesterMembershipId: CREATOR };
  f.db.run('UPDATE routine_runs SET engine_run_json=? WHERE id=?', JSON.stringify(marker), old.id);
  await enroll(f.config, AGENT);
  assert.deepEqual((await f.routines.claimDueSchedules({ ...f.due, now: START })).runs, []);
  assert.equal((await f.routines.getRun(old.id))?.status, 'cancelled');
  assert.deepEqual(f.marker(old.id), marker);
  assert.deepEqual(await f.routines.listAdmissions(old.id), []);
});

test('a connection change preserves the due slot inside admission grace', async t => {
  const f = await setup(t);
  t.mock.method(Date, 'now', () => f.due.now + 1);
  await enroll(f.config, AGENT);
  assert.equal((await f.routines.getRoutine(f.routine.id))?.nextRunAt, f.due.now);
  assert.equal((await f.routines.claimDueSchedules({ ...f.due, now: f.due.now + 2 })).runs.length, 1);
});

test('a creator starts a recipe and repairs a connection and archive reference on current funding', async t => {
  const f = recipeKit();
  t.after(() => f.db.close());
  t.after(routeForEnrollment(AGENT, CREATOR));
  await f.create();
  await f.join();
  await enroll(f.config, AGENT);
  const result = await startAgentPendingSetup(f.dependencies, AGENT, { membershipId: CREATOR });
  assert.deepEqual(result.started, ['changes']);
  const [ref] = await f.config.listAgentScheduleReferences(AGENT);
  assert.ok(ref);
  const waiting = await f.config.putAgentScheduleReference({ ...ref, state: 'needs_attention',
    connectionPauseAccountIds: ['connection_pending'] }, ref.revision);
  assert.equal((await f.config.putAgentScheduleReference(ref, waiting.revision)).state, 'active');
  const archived = await f.config.archiveAgent(AGENT, {});
  await f.config.restoreAgent(AGENT, archived.revision, undefined);
  assert.equal((await f.config.getAgentScheduleReference(ref.scheduleId))?.state, 'active');
  assert.ok(savedSubscription(f.config));
});

test('an old state response to manual admission is never retried as an ordinary write', async t => {
  const f = await setup(t);
  await enroll(f.config, AGENT);
  const calls: string[] = [];
  const proxy = new CfRoutineStore({ routinesExecute: async (request: RoutineRpcRequest) => {
    calls.push(request.kind);
    return { ok: true, value: undefined };
  } } as unknown as TagStateRpc);
  const input = {
    routineId: f.routine.id, runId: 'run_old', routineVersion: 1, triggerSource: 'run_now' as const,
    requestedBy: CREATOR, requesterMembershipId: CREATOR, idempotencyKey: 'manual:old',
    queuedAt: START, scheduledFor: START, deadlineAt: START + HOUR,
  };
  await assert.rejects(proxy.createOccurrence(input), /not available/);
  assert.deepEqual(calls, ['engine_run_now']);
  const current = new CfRoutineStore({ routinesExecute: async (request: RoutineRpcRequest, engines?: 1) =>
    ({ ok: true, value: f.routineLogic.execute(request as never, engines) }) } as unknown as TagStateRpc);
  const run = await current.createOccurrence(input);
  assert.equal(f.marker(run.id).requesterMembershipId, CREATOR);
  assert.deepEqual(await current.createOccurrence(input), run);
  await assert.rejects(current.createOccurrence({ ...input, requesterMembershipId: ADMIN }), /not available/);
});

test('a one-shot keeps its due slot on a connection change', async t => {
  const f = await setup(t);
  const definition = (await f.routines.listRevisions(f.routine.id))[0]!.definition!;
  const at = START + 60_000;
  const once = await f.routines.save({ ...f.actor, draft: { action: 'create', routineId: 'routine_once',
    definition: { ...definition, triggerKind: 'once', scheduleInput: '2026-11-02T12:01',
      scheduleJson: JSON.stringify({ version: 1, kind: 'once', localDateTime: '2026-11-02T12:01', at }) },
    nextRunAt: at, projectedDailyStarts: 0, reservations: [{ windowStart: at, count: 1 }] },
    idempotencyKey: 'save:once' });
  const ref = (await f.config.getAgentScheduleReference(f.routine.id))!;
  await f.config.putAgentScheduleReference({ ...ref, scheduleId: once.id, authorityReceiptId: 'receipt_once' }, 0);
  t.mock.method(Date, 'now', () => at + 1);
  await enroll(f.config, AGENT);
  assert.equal((await f.routines.getRoutine(once.id))?.state, 'active');
  assert.equal((await f.routines.claimDueSchedules({ ...f.due, now: at + 2 })).runs[0]?.routineId, once.id);
  assert.equal((await f.routines.getRoutine(once.id))?.nextRunAt, null);
});

test('a broken queue is cancelled and another member can still run a schedule', async t => {
  const f = await setup(t);
  const stale = await f.add('routine_a');
  await enroll(f.config, AGENT);
  const manual = await f.run();
  assert.ok(manual.effect === 'run_queued');
  f.db.run("UPDATE routine_runs SET engine_run_json='{}' WHERE id=?", manual.runId);
  f.db.run("UPDATE config_agent_schedule_references SET runs_as_membership_id=? WHERE schedule_id=?", ADMIN, stale.id);
  const old = f.routineLogic.execute({ kind: 'claim_due_schedules', input: f.due });
  assert.ok(old.kind === 'due_claims' && old.batch.runs[0]?.routineId === stale.id);
  assert.equal((await f.routines.getRun(manual.runId))?.status, 'cancelled');
  const [run] = (await f.routines.claimDueSchedules(f.due)).runs;
  assert.equal(run?.routineId, f.routine.id);
});

test('ordinary edits, resumes and Run now stay within their statement budgets and claim only the requested page', async t => {
  const f = await setup(t);
  const { id } = f.routine;
  const get = t.mock.method(f.db, 'get');
  const all = t.mock.method(f.db, 'all');
  const run = t.mock.method(f.db, 'run');
  const statements = () => get.mock.callCount() + all.mock.callCount() + run.mock.callCount();
  const measure = async (operation: () => Promise<unknown>) => {
    const before = statements();
    await operation();
    return statements() - before;
  };
  const definition = (await f.routines.listRevisions(id))[0]!.definition!;
  const save = await measure(() => f.routines.save({ ...f.actor, draft: { action: 'edit', routineId: id,
    expectedVersion: 1, definition: { ...definition, taskText: 'Revised task.' }, nextRunAt: f.due.now,
    projectedDailyStarts: 24, reservations: f.routine.reservationWindows }, idempotencyKey: 'save:edited' }));
  const ref = (await f.config.getAgentScheduleReference(id))!;
  await f.config.putAgentScheduleReference({ ...ref, boundRoutineVersion: 2 }, ref.revision);
  const pause = await measure(() => f.routines.control({ ...f.actor, routineId: id, expectedVersion: 2,
    action: 'pause', idempotencyKey: 'pause:own' }));
  const resume = await measure(() => f.resume(3));
  const manual = await measure(() => f.routines.createOccurrence({ routineId: id, routineVersion: 4,
    runId: 'run_now', idempotencyKey: 'manual:now', triggerSource: 'run_now', requestedBy: CREATOR,
    scheduledFor: START, queuedAt: START, deadlineAt: START + 60_000 }));
  f.db.run("UPDATE routine_runs SET status='cancelled' WHERE id='run_now'");
  for (let i = 0; i < 6; i++) await f.add('routine_bulk_' + i);
  all.mock.resetCalls();
  await f.routines.claimDueSchedules({ ...f.due, now: f.due.now + 2 * HOUR });
  const rows = all.mock.calls.filter(call => /FROM routines\b/.test(call.arguments[0])).map(call => call.result?.length);
  assert.deepEqual({ save, pause, resume, manual, rows }, { save: 13, pause: 11, resume: 15, manual: 30, rows: [1] });
});

test('cold state and Worker preflight see a hosted withdrawal and a switch back to bundled mode', async t => {
  const { CfConfigStore } = await import('../src/config/cf-state-proxies.ts');
  const { SettingsStoreLogic } = await import('../src/config/settings-store.ts');
  const { promisify } = await import('../src/state/async-facade.ts');
  const { engineStore, MODEL_CATALOG_SETTING_KEYS } = await import('../src/model-catalog/store.ts');
  const { activateEngineModels } = await import('../src/model-catalog/engines.ts');
  const { resolveModelRoute } = await import('../src/config/model-routing.ts');
  const { loadModelCatalog } = await import('../src/model-catalog/index.ts');
  const f = await setup(t);
  t.after(() => { activateEngineModels(undefined); });
  t.after(routeForEnrollment(AGENT, CREATOR, 'codex'));
  const settings = promisify(new SettingsStoreLogic(f.db), { close() {} });
  await enroll(f.config, AGENT, 'openai/gpt-6.1-terra', 'codex');
  const proxy = new CfConfigStore({
    configModelConnection: async () => ({ ok: true, value: await f.config.getModelConnection('openai', (await import('./fixtures/engine-binding.ts')).workspaceEnv) }),
    settingGetMany: async (keys: string[]) => ({ ok: true, value: (await settings.getSettings(keys)).map(v => v ?? null) }),
  } as unknown as TagStateRpc);
  await engineStore.accept(settings, {
    bytes: new TextEncoder().encode(JSON.stringify({
      schemaVersion: 1, revision: bundledEngines.revision + 1, generatedAt: '2026-11-06T00:00:00Z',
      engines: {
        'claude-code': [{ id: 'claude-test', name: 'Test', contextWindow: 200000, maxTokens: 32000, efforts: ['medium'] }],
        codex: [{ id: 'gpt-909', name: 'Test', contextWindow: 200000, maxTokens: 32000, efforts: ['medium'] }],
      },
    })), checkedAt: START, nextRefreshAt: START + HOUR,
  });
  activateEngineModels(undefined);
  const selected = async () => {
    await loadModelCatalog(settings, undefined);
    return resolveModelRoute('openai/gpt-6.1-terra', proxy);
  };
  assert.equal(await selected(), undefined);
  await settings.setSetting(MODEL_CATALOG_SETTING_KEYS.mode, 'bundled');
  assert.equal((await selected())?.harness, 'codex');
});
