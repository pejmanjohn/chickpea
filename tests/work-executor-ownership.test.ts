import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { attemptFailureFacts } from '../src/observability/error-facts.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { WorkStoreLogic } from '../src/work/store.ts';
import type { RunExecutionId, RunId, WorkRpcRequest } from '../src/work/types.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';

const now = 1_900_000_000_000;
const refused = { code: 'work_executor_reserved' };
const ownerId = 'fixture_owner';
const attemptId = 'fixture_attempt';
const executionId = 'execution_fixture' as RunExecutionId;

function setup(t: TestContext) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const store = new WorkStoreLogic(db, { now: () => now });
  const admission = (index: number, independent = false) => {
    const { turn, assignment } = turnJob('turn_' + index, 'ledger');
    assignment.model = 'openai/gpt-5.6-sol';
    turn.messageTs = '1800000000.00000' + index;
    if (independent) turn.threadTs = turn.messageTs;
    return prepareSlackShadowAdmission({
      turn, assignment, executionAuthority: 'ledger', sourceVisibility: 'public', admittedAt: now + index,
    });
  };
  const input = admission(1);
  const { run } = store.admitShadowRun(input);
  const runId = run.id;
  const claim = (claimedAt = now + 5) =>
    store.claimNextInteractiveRun({ ownerId, authorityEpoch: 1, leaseDurationMs: 100, claimedAt });
  // Simulate an incompatible writer. No ordinary admission can set this field.
  const reserve = (ref = 'future_executor') => {
    const result = db.run('UPDATE runs SET executor_selection_ref = ? WHERE id = ?', ref, runId);
    assert.equal(result.changes, 1);
  };
  const snapshot = () => ['runs', 'run_executions', 'ledger_content', 'audit_events']
    .map(table => db.all('SELECT * FROM ' + table + ' ORDER BY rowid'));
  return { db, store, admission, reserve, claim, input, runId, snapshot };
}

function execution(runId: RunId) {
  return {
    runId, id: executionId, attemptNumber: 1, fencingToken: 1, startedAt: now + 6,
    executorKind: 'agent', agentName: 'fixture_agent', canonicalModel: 'openai/gpt-5.6-sol',
  } as const;
}

for (const variant of ['empty', 'different_epoch', 'legacy', 'future']) {
  test('a reservation is private and blocks only its queue, including ' + variant, t => {
    const { db, store, admission, reserve, claim, runId, input } = setup(t);
    assert.equal(db.get('SELECT executor_selection_ref FROM runs')?.executor_selection_ref, null);
    reserve(variant === 'empty' ? '' : 'unknown_v2');
    if (variant === 'different_epoch') db.run('UPDATE runs SET authority_epoch = 2');
    if (variant === 'legacy') db.run("UPDATE runs SET execution_authority = 'legacy'");
    const waiting = store.admitShadowRun(admission(2)).run;
    const other = store.admitShadowRun(admission(3, true)).run;
    assert.equal(claim()?.run.id, other.id);
    assert.equal(claim(), undefined);
    assert.equal(store.getRun(waiting.id)?.fencingToken, 0);
    assert.throws(() => store.admitShadowRun(input), refused);
    assert.throws(() => db.transaction(() => store.admitShadowRunInTransaction(input)), refused);
    assert.throws(() => store.latestRunExecution(runId), refused);
    assert.throws(() => store.listRunExecutions(runId), refused);
    assert.throws(() => store.settleUnstartedRun({ runId, terminalDisposition: 'cancelled', settledAt: now + 6 }), refused);
    assert.deepEqual(store.getRunVisibilities([runId]), [{ runId, public: false }]);
    assert.deepEqual(store.listRuns({}).items.map(x => x.run.id), [other.id, waiting.id]);
    assert.equal(store.getRun('run_missing' as RunId), undefined);
  });
}

test('the attempt log can identify a refusal without exposing the reservation', t => {
  const { reserve, store, runId } = setup(t);
  reserve('private_selection');
  assert.throws(() => store.getRun(runId), (error: unknown) => {
    assert.deepEqual(attemptFailureFacts(error), [{ kind: 'WorkStateError', workStateCode: 'work_executor_reserved' }]);
    return true;
  });
});

test('ordinary admission rejects selection fields and a missing column never means ordinary', t => {
  const { db, store, admission, runId } = setup(t);
  for (const key of ['executor_selection_ref', 'executorSelectionRef']) {
    const injected = admission(2);
    Object.assign(injected.run, { [key]: 'forged' });
    assert.throws(() => store.admitShadowRun(injected), { code: 'work_input_invalid' });
    assert.equal(store.getRun(injected.run.id), undefined);
  }
  const original = db.get.bind(db);
  db.get = (sql, ...params) => {
    const row = original(sql, ...params);
    if (row) delete row.executor_selection_ref;
    return row;
  };
  assert.throws(() => store.getRun(runId), refused);
});

test('ordinary RPC and local transitions refuse a reserved execution without side effects', t => {
  const { store, input, runId, claim, reserve, snapshot } = setup(t);
  const fencingToken = claim()!.fencingToken;
  const at = now + 6;
  const prepared = { runId, sensitivity: 'public', body: 'Synthetic input', preparedAt: at } as const;
  store.prepareRunInput(prepared);
  store.createRunExecution(execution(runId));
  reserve();
  const before = snapshot();
  const lease = { runId, ownerId, fencingToken };
  const invoke = { executionId, fencingToken, invokedAt: at };
  const requests: WorkRpcRequest[] = [
    { kind: 'get_run', runId },
    { kind: 'admit_shadow_run', input },
    { kind: 'get_execution', executionId },
    { kind: 'latest_run_execution', runId },
    { kind: 'list_run_executions', runId },
    { kind: 'list_audit_events', runId },
    { kind: 'renew_run_lease', input: { ...lease, renewedAt: at, leaseDurationMs: 200 } },
    { kind: 'release_run_lease', input: { ...lease, releasedAt: at, outcome: 'requeue', reasonCode: 'test_retry' } },
    { kind: 'prepare_run_input', input: prepared },
    { kind: 'create_execution', input: execution(runId) },
    { kind: 'record_execution_route', input: { executionId, recordedAt: at } },
    { kind: 'mark_execution_invoked', input: invoke },
    { kind: 'settle_execution', input: {
      executionId, fencingToken, outcome: 'not_submitted', safeFailureCode: 'fixture_error', modelInvocationStatus: 'not_invoked', finishedAt: at,
    } },
    { kind: 'record_run_response', input: {
      runId, fencingToken, approvedOutput: 'Answer', renderedPayload: 'Render', sensitivity: 'public', recordedAt: at,
    } },
    { kind: 'record_work_action', input: {
      runId, fencingToken, runExecutionId: executionId, status: 'unknown', eventId: 'event_action',
      idempotencyKey: 'action_key', actionAttemptId: 'attempt_one', actionClass: 'read',
      targetKind: 'fixture', flueCorrelation: 'correlation', createdAt: at,
    } },
    { kind: 'settle_run_without_delivery', input: { runId, fencingToken, terminalDisposition: 'failed', settledAt: at } },
    { kind: 'require_recovery', input: {
      runId, at, safeFailureCode: 'unknown', auditEventId: 'event_recovery', auditIdempotencyKey: 'key_recovery',
    } },
    { kind: 'quarantine_run', input: {
      runId, resolvedAt: at, safeReasonCode: 'accepted_unknown', adminCredentialId: 'admin_fixture',
      operatorLabel: 'Operator', authOrigin: 'local_admin', requestId: 'request_fixture', idempotencyKey: 'fixture_key',
    } },
  ];
  for (const request of requests) assert.throws(() => store.execute(request), refused, request.kind);
  assert.throws(() => store.claimRunExecutionInvocation(invoke, () => assert.fail()), refused);
  assert.throws(() => store.settleInterruptedRun({ runId, terminalDisposition: 'cancelled', settledAt: at }), refused);
  assert.equal(claim(at + 200), undefined);
  assert.equal(store.countExecutingRuns(), 1, 'drain still sees the executing run');
  assert.deepEqual(snapshot(), before);
});

for (const failed of [false, true]) {
  test('ordinary delivery cannot reopen or replace a reserved ' + (failed ? 'failed' : 'pending') + ' reply', t => {
    const { store, runId, claim, reserve, snapshot } = setup(t);
    const fencingToken = claim()!.fencingToken;
    const prepared = { runId, sensitivity: 'public', body: 'Input', preparedAt: now + 6 } as const;
    const reply = {
      runId, fencingToken, sensitivity: 'public', approvedOutput: 'Answer', renderedPayload: 'Render', recordedAt: now + 7,
    } as const;
    const start = { runId, fencingToken, attemptId, method: 'fixture', startedAt: now + 8 };
    const finish = { runId, fencingToken, attemptId, outcome: 'failed', finalizedAt: now + 9 } as const;
    store.prepareRunInput(prepared);
    store.recordRunResponse(reply);
    store.startRunDelivery(start);
    if (failed) {
      store.finalizeRunDelivery(finish);
      store.releaseRunLease({
        runId, fencingToken, ownerId, releasedAt: now + 10, outcome: 'requeue', reasonCode: 'test_retry',
      });
    }
    reserve();
    const before = snapshot();
    assert.equal(claim(now + 200), undefined);
    assert.throws(() => store.execute({ kind: 'prepare_run_input', input: prepared }), refused);
    assert.throws(() => store.recordRunResponse({ ...reply, renderedPayload: 'Other' }), refused);
    assert.throws(() => store.execute({ kind: 'start_run_delivery', input: start }), refused);
    assert.throws(() => store.claimRunDelivery(start, () => assert.fail()), refused);
    assert.throws(() => store.execute({ kind: 'finalize_run_delivery', input: finish }), refused);
    assert.deepEqual(snapshot(), before);
  });
}
