import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { WebClient } from '@slack/web-api';
import { promiseBackedStatePort } from '../src/config/local-state-port.ts';
import { createLedgerSlackRunHandler } from '../src/slack/ledger-turn-driver.ts';
import { localSlackPresentationStatePort } from '../src/slack/presentation-state-port.ts';
import {
  SlackRunPresentationStoreLogic, type SlackPresentationMutation, type SlackRunPresentationV3,
} from '../src/slack/run-presentations.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { deliverPersistedSlackPayload } from '../src/slack/web-client-presenter.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { DurableRunDriver } from '../src/work/driver.ts';
import type { WorkStore } from '../src/work/types.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { shadowRunExecutionId } from '../src/work/lifecycle.ts';
import { opaqueId } from '../src/work/opaque-id.ts';
import { WorkStoreLogic } from '../src/work/store.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';

type ClaimInput = Parameters<WorkStoreLogic['claimHeldWorkspaceDelivery']>[0];
const start = 1_900_000_000_000;
const at = start + 90_000;
const method = 'slack_chat_post_message';
const allow = () => true;

function fixture(t: TestContext, options: { expired?: boolean; olderLeaseMs?: number; private?: boolean; renewals?: number } = {}) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const store = new WorkStoreLogic(db, { now: () => at, env: {} });
  db.exec('CREATE TEMP TABLE staged (attempt_id TEXT PRIMARY KEY)');
  const snapshot = () => ['works', 'bindings', 'runs', 'run_executions', 'ledger_content', 'audit_events', 'staged']
    .map(table => db.all('SELECT * FROM ' + table + ' ORDER BY rowid'));
  const changes = () => db.get('SELECT total_changes()');
  const sensitivity = options.private ? 'private' : 'public';
  const admit = (index: number, separate = false) => {
    const { turn, assignment } = turnJob('turn_' + index, 'ledger');
    assignment.model = antigravityModel;
    assignment.modelUnavailable = true;
    assignment.workspaceTurnKey = 'workspace_turn_v1_' + 'a'.repeat(40);
    turn.messageTs = '1800000000.00000' + index;
    if (separate) turn.threadTs = turn.messageTs;
    const { run, binding } = store.admitShadowRun(prepareSlackShadowAdmission({
      turn, assignment, executionAuthority: 'ledger', sourceVisibility: sensitivity, admittedAt: start + index,
    }));
    return { run, binding, turn, assignment };
  };
  const next = (claimedAt: number, leaseDurationMs = 60_000) => store.claimNextInteractiveRun({
    ownerId: 'original', authorityEpoch: 1, claimedAt, leaseDurationMs,
  });
  const older = options.olderLeaseMs ? admit(0, true) : undefined;
  if (older) assert.equal(next(start, options.olderLeaseMs)?.run.id, older.run.id);
  const { run: { id: runId }, binding, turn, assignment } = admit(1);
  const original = next(start + 2);
  assert(original);
  assert.equal(original.run.id, runId);
  assert.equal(original.fencingToken, 1);
  const prepared = store.prepareRunInput({ runId, sensitivity, body: turn.text, preparedAt: start + 3 });
  const executionId = shadowRunExecutionId(runId, 1);
  store.createRunExecution({
    id: executionId, runId, attemptNumber: 1, fencingToken: 1, executorKind: 'agent',
    agentName: assignment.agentId, canonicalModel: antigravityModel, startedAt: start + 4,
  });
  store.recordRunExecutionRoute({ executionId, recordedAt: start + 5 });
  assert(store.claimRunExecutionInvocation({ executionId, fencingToken: 1, invokedAt: start + 6 }, allow));
  const renewals = options.renewals ?? 0;
  for (let i = 0; i < renewals; i++) {
    store.renewRunLease({
      runId, ownerId: original.leaseOwner, fencingToken: 1, renewedAt: start + 7 + i, leaseDurationMs: 60_000,
    });
  }
  const settlement = {
    executionId, fencingToken: 1, modelInvocationStatus: 'settled', outcome: 'succeeded',
    rawSettlementStatus: 'whole_turn_succeeded',
    rawSettlementRef: opaqueId('settlement', executionId + ':whole_turn_succeeded'), finishedAt: start + 7 + renewals,
  } as const;
  const settled = store.settleRunExecution(settlement);
  if (options.expired) {
    assert.equal(next(original.leaseUntil + 1), undefined);
  } else {
    store.releaseRunLease({
      runId, fencingToken: 1, ownerId: original.leaseOwner, outcome: 'recovery_required',
      reasonCode: 'workspace_turn_reconciliation_required', releasedAt: start + 8 + renewals,
    });
  }
  const held = store.getRun(runId);
  assert(held?.status === 'recovery_required');
  assert.equal(held.safeFailureCode, options.expired
    ? 'execution_lease_expired_after_submit' : 'workspace_turn_reconciliation_required');
  const approvedOutput = 'The synthetic order is ready.';
  const payload = { channel: turn.channelId, thread_ts: turn.threadTs, text: approvedOutput };
  const input: ClaimInput = {
    response: {
      runId, fencingToken: 1, executionId, sensitivity, approvedOutput,
      renderedPayload: JSON.stringify({ method, payload }), recordedAt: at,
    },
    lease: { ownerId: 'publisher', authorityEpoch: 1, leaseDurationMs: 60_000, claimedAt: at },
    attemptId: opaqueId('delivery', runId + ':2:persisted'),
  };
  const refuse = (request = input) => {
    const before = changes();
    let calls = 0;
    const unexpected = () => { calls++; return false; };
    assert.equal(store.claimHeldWorkspaceDelivery(request, unexpected, unexpected), undefined);
    assert.equal(calls, 0);
    assert.deepEqual(changes(), before);
  };
  return { db, store, held, runId, turn, assignment, prepared, binding, settlement, settled, next, admit, older,
    snapshot, changes, input, refuse };
}

for (const expired of [false, true]) {
  test('a held answer claims its first delivery once after ' + (expired ? 'lease expiry' : 'explicit recovery'), t => {
    const { db, store, held, runId, prepared, binding, settlement, settled, next, admit, changes, input, refuse } =
      fixture(t, { expired, private: expired });
    const follower = admit(2).run;
    assert.equal(next(at), undefined);
    const before = changes();
    assert.throws(() => store.recordRunResponse(input.response), { code: 'work_transition_invalid' });
    const calls: string[] = [];
    const claimed = store.claimHeldWorkspaceDelivery(input, (run, execution) => {
      assert.deepEqual(changes(), before);
      assert.deepEqual(run, held);
      assert.deepEqual(execution, settled);
      calls.push('authorize');
      return true;
    }, claim => {
      assert.equal(claim.phase, 'delivery');
      assert.equal(claim.fencingToken, 2);
      assert.equal(claim.run.status, 'response_ready');
      assert.equal(claim.run.deliveryStatus, 'not_ready');
      assert.equal(claim.run.deliveryAttemptId, null);
      assert.deepEqual(store.getRun(runId), claim.run);
      calls.push('stage');
      return db.run('INSERT INTO staged VALUES (?)', input.attemptId).changes === 1;
    });
    assert.deepEqual(calls, ['authorize', 'stage']);
    assert(claimed);
    assert.equal(db.get('SELECT attempt_id FROM staged')?.attempt_id, input.attemptId);
    const { run } = claimed;
    assert.deepEqual(run, store.getRun(runId));
    assert.deepEqual(claimed.binding, binding);
    assert.equal(claimed.phase, 'delivery');
    assert.equal(claimed.fencingToken, 2);
    assert.equal(claimed.leaseOwner, input.lease.ownerId);
    assert.equal(claimed.leaseUntil, at + input.lease.leaseDurationMs);
    assert.equal(run.fencingToken, 2);
    assert.equal(run.leaseOwner, claimed.leaseOwner);
    assert.equal(run.leaseUntil, claimed.leaseUntil);
    assert.equal(run.status, 'response_ready');
    assert.equal(run.deliveryStatus, 'pending');
    assert.equal(run.deliveryMethod, method);
    assert.equal(run.deliveryAttemptId, input.attemptId);
    assert.equal(run.safeFailureCode, null);
    assert.equal(run.preparedInputRef, prepared.preparedInputRef);
    assert(run.policyApprovedOutputRef && run.renderedPayloadRef);
    for (const [ref, body] of [
      [run.policyApprovedOutputRef, input.response.approvedOutput], [run.renderedPayloadRef, input.response.renderedPayload],
    ] as const) {
      const content = store.getContent(ref, at);
      assert(content);
      assert.equal(content.body, body);
      assert.equal(content.sensitivity, input.response.sensitivity);
    }
    refuse();
    assert.throws(() => store.settleRunExecution(settlement), { code: 'work_fence_stale' });
    assert.equal(next(at + 1), undefined);
    assert.deepEqual(store.getRun(follower.id), follower);
    assert.deepEqual(store.listRunExecutions(runId), [settled]);
    const events = store.listAuditEvents(runId).map(event => event.eventType);
    for (const name of ['execution_created', 'execution_invoked', 'execution_settled', 'run_recovery_required',
      'response_recorded', 'delivery_started', 'run_claimed', 'run_requeued']) {
      const expected = name === 'run_claimed' ? 2 : name === 'run_requeued' ? 0 : 1;
      assert.equal(events.filter(type => type === 'work.' + name).length, expected, name);
    }
  });
}

test('renewals cannot hide the first invocation or a prior response outside the most recent audit page', t => {
  const { store, input, runId } = fixture(t, { renewals: 125 });
  assert(!store.listAuditEvents(runId).some(event => event.eventType === 'work.execution_invoked'));
  assert.equal(store.claimHeldWorkspaceDelivery(input, allow, allow)?.run.deliveryStatus, 'pending');
  for (const event of ['work.delivery_started', 'work.response_recorded', 'work.execution_invoked']) {
    const { db, refuse } = fixture(t, { renewals: 125 });
    db.run('UPDATE audit_events SET event_type = ? WHERE event_type = ?', event, 'work.execution_route_recorded');
    refuse();
  }
});

for (const olderLeaseMs of [30_000, 120_000]) {
  const state = olderLeaseMs < at - start ? 'expired' : 'active';
  test('an older ' + state + ' lease blocks only the same ordering key and stays untouched', t => {
    const { db, store, older, input, binding, refuse } = fixture(t, { olderLeaseMs });
    assert(older);
    const id = older.run.id;
    const read = () => [store.getRun(id), store.listRunExecutions(id), store.listAuditEvents(id)];
    const original = read();
    // A different binding can share the same queue. Reproduce an earlier
    // coordinator's choice of head without running lease reconciliation.
    const order = (key: string) =>
      db.run('UPDATE bindings SET ordering_key = ? WHERE id = ?', key, older.binding.id);
    order(binding.orderingKey);
    refuse();
    assert.deepEqual(read(), original);
    order(older.binding.orderingKey);
    assert.equal(store.claimHeldWorkspaceDelivery(input, allow, allow)?.run.id, input.response.runId);
    assert.deepEqual(read(), original);
  });
}

test('an earlier reservation blocks the same queue across authority epochs without a lease', t => {
  const { db, older, binding, refuse } = fixture(t, { olderLeaseMs: 120_000 });
  assert(older);
  db.run('UPDATE bindings SET ordering_key = ? WHERE id = ?', binding.orderingKey, older.binding.id);
  db.run("UPDATE runs SET lease_owner = NULL, lease_until = NULL, status = 'queued' WHERE id = ?", older.run.id);
  refuse();
  db.run("UPDATE runs SET executor_selection_ref = 'reserved', authority_epoch = 2 WHERE id = ?", older.run.id);
  refuse();
});

test('a younger run that already holds a lease on the queue takes precedence', t => {
  const { db, admit, next, binding, refuse } = fixture(t);
  const other = admit(2, true);
  assert.equal(next(at)?.run.id, other.run.id);
  db.run('UPDATE bindings SET ordering_key = ? WHERE id = ?', binding.orderingKey, other.binding.id);
  refuse();
});

test('a first post requires the original execution, current epoch and enough lease time', t => {
  const { input, refuse, runId } = fixture(t);
  const { lease, response } = input;
  refuse({ ...input, attemptId: opaqueId('delivery', runId + ':1:persisted') });
  refuse({ ...input, lease: { ...lease, authorityEpoch: 2 } });
  refuse({ ...input, lease: { ...lease, leaseDurationMs: 15_000 } });
  refuse({ ...input, response: { ...response, recordedAt: at - 1 } });
  refuse({ ...input, response: { ...response, fencingToken: 2 } });
  refuse({ ...input, response: { ...response, executionId: shadowRunExecutionId(runId, 2) } });
  refuse({ ...input, response: { ...response, executionId: null } });
  refuse({ ...input, response: { ...response, sensitivity: 'private' } });
});

for (const [name, change] of [
  ['closed work', "UPDATE works SET lifecycle = 'closed', closed_at = updated_at"],
  ['expired binding', "UPDATE bindings SET lifecycle = 'expired', expired_at = created_at"],
  ['reservation', "UPDATE runs SET executor_selection_ref = ''"],
  ['legacy run', "UPDATE runs SET execution_authority = 'legacy'"],
  ['workflow', "UPDATE runs SET coordinator_kind = 'flue_workflow'"],
  ['wrong hold', "UPDATE runs SET safe_failure_code = 'another_failure'"],
  ['active run', "UPDATE runs SET status = 'executing'"],
  ['prior lease', "UPDATE runs SET lease_owner = 'other', lease_until = updated_at"],
  ['advanced fence', 'UPDATE runs SET fencing_token = 2'],
  ['prepared answer', 'UPDATE runs SET policy_approved_output_ref = prepared_input_ref'],
  ['rendered answer', 'UPDATE runs SET rendered_payload_ref = prepared_input_ref'],
  ['prior post', "UPDATE runs SET delivery_status = 'pending', delivery_attempt_id = 'prior'"],
  ['unknown post', "UPDATE runs SET delivery_status = 'unknown', delivery_attempt_id = 'prior'"],
  ['delivered post', "UPDATE runs SET delivery_status = 'delivered', delivery_attempt_id = 'prior', " +
    "delivery_ref = 'previous', delivery_finalized_at = updated_at"],
  ['prior resolution', "UPDATE runs SET recovery_resolution_kind = 'authoritative_reconciliation', " +
    "recovery_reason_code = 'resolved', recovery_request_id = 'prior', recovery_resolved_at = updated_at"],
  ['wrong settlement', "UPDATE run_executions SET raw_settlement_ref = 'other'"],
  ['other operation', "UPDATE run_executions SET raw_settlement_status = 'succeeded'"],
  ['failed attempt', "UPDATE run_executions SET outcome = 'failed'"],
  ['pending attempt', "UPDATE run_executions SET outcome = 'pending', model_invocation_status = 'invoked', finished_at = NULL"],
  ['stale attempt', 'UPDATE run_executions SET fencing_token = 2'],
  ['second attempt', 'UPDATE run_executions SET attempt_number = 2'],
  ['extra execution', 'INSERT INTO run_executions (id, run_id, attempt_number, fencing_token, executor_kind, ' +
    'agent_name, canonical_model, model_invocation_status, started_at, outcome) ' +
    "SELECT 'other', run_id, 2, 1, executor_kind, agent_name, canonical_model, 'ready', started_at, 'pending' FROM run_executions"],
] as const) {
  test('held delivery declines before local authorization for ' + name, t => {
    const { db, refuse } = fixture(t);
    assert.equal(db.run(change).changes, 1);
    refuse();
  });
}

test('local authorization must succeed synchronously before any write or staging', t => {
  const { store, input, changes } = fixture(t);
  const before = changes();
  let calls = 0;
  for (const result of [false, Promise.resolve(true)]) {
    assert.equal(store.claimHeldWorkspaceDelivery(input, () => {
      calls++;
      return result as boolean;
    }, () => assert.fail('Unexpected stage')), undefined);
  }
  assert.equal(calls, 2);
  assert.deepEqual(changes(), before);
});

for (const failure of ['declined', 'exception', 'async', 'delivery audit']) {
  test('held delivery rolls back the answer, lease, stage and audits on ' + failure, t => {
    const { db, store, input, snapshot } = fixture(t);
    if (failure === 'delivery audit') {
      db.exec("CREATE TEMP TRIGGER refuse_audit BEFORE INSERT ON audit_events WHEN NEW.event_type = " +
        "'work.delivery_started' BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    }
    const before = snapshot();
    let staged = 0;
    assert.throws(() => store.claimHeldWorkspaceDelivery(input, allow, claim => {
      assert.equal(claim.fencingToken, 2);
      staged += db.run('INSERT INTO staged VALUES (?)', input.attemptId).changes;
      if (failure === 'exception') throw new Error('fixture');
      if (failure === 'async') return Promise.resolve(true) as unknown as boolean;
      return failure !== 'declined';
    }));
    assert.equal(staged, 1);
    assert.deepEqual(snapshot(), before);
  });
}

function advancePresentation(
  store: SlackRunPresentationStoreLogic, current: SlackRunPresentationV3, mutation: SlackPresentationMutation,
) {
  const result = store.transition({
    runId: current.runId, workBindingGeneration: current.workBindingGeneration,
    runFencingToken: current.runFencingToken, expectedProjectionVersion: current.projectionVersion,
    expectedStreamState: current.stream.state, mutation,
  });
  assert(result.outcome === 'applied' && result.presentation.schemaVersion === 3);
  return result.presentation;
}

for (const posted of [false, true]) {
  test('a held Slack lease expires without replay after interruption ' +
    (posted ? 'after Slack confirms the post' : 'before the post'), async t => {
    const { db, store, runId, turn, assignment, binding, input, settled, admit, changes, refuse } = fixture(t);
    let clock = start + 8;
    const now = () => clock;
    const turns = new TurnJobStoreLogic(db, now);
    const presentations = new SlackRunPresentationStoreLogic(db, now);
    const { workspaceId, channelId, threadTs, messageTs, userId } = turn;
    const id = 'msg:' + channelId + ':' + messageTs;
    const job = { id, msgKey: id, evtKey: 'evt:' + turn.eventId, runId, turn, assignment };
    assert(turns.enqueue({ ...job, executionAuthority: 'ledger' }));
    turns.recordAttempt(id, 1);
    turns.holdExpiredWorkspaceTurn(runId);
    assert.deepEqual(turns.heldWorkspaceTurn(runId), job);
    const follower = admit(2).run;

    const opened = presentations.create({
      schemaVersion: 3, runId, turnJobId: id, bindingId: binding.id, workBindingGeneration: binding.generation,
      root: { workspaceId, channelId, threadTs, requesterUserId: userId }, runFencingToken: 1,
      owner: { kind: 'selected_agent', persona: { name: 'Default', avatarRevision: 1, avatarUrl: 'https://example.com/default.png' } },
      sessionGeneration: 7, currentActivity: {
        kind: 'checking', action: 'Checking', object: 'the order', generation: 7, sequence: 1,
        operation: { operationId: 'activity', certainty: 'pending' },
      },
    });
    assert(opened.schemaVersion === 3);
    const selected = advancePresentation(presentations, opened, {
      kind: 'select_activity_projection', surface: 'assistant_status',
    });
    const original = advancePresentation(presentations, selected, {
      kind: 'record_activity_receipt', operationId: 'activity', certainty: 'acknowledged',
    });
    clock = at;
    const operationId = 'first_answer';
    const pending = store.claimHeldWorkspaceDelivery(input, allow, claim => {
      const tx = new SlackRunPresentationStoreLogic({ ...attachStateDb(db), transaction: fn => fn() }, now);
      const advanced = advancePresentation(tx, original, {
        kind: 'advance_run_fence', runFencingToken: claim.fencingToken,
      });
      advancePresentation(tx, advanced, { kind: 'record_terminal_delivery_intent', operationId, result: 'answer' });
      tx.stageWorkspacePost({
        original, operationId, runFencingToken: claim.fencingToken,
        leaseOwner: claim.leaseOwner, leaseUntil: claim.leaseUntil, authorityEpoch: claim.run.authorityEpoch,
      });
      return true;
    });
    assert(pending?.run.renderedPayloadRef);
    assert.equal(pending.run.deliveryStatus, 'pending');
    assert.equal(pending.run.deliveryAttemptId, input.attemptId);
    const staged = presentations.get(runId);
    assert(staged?.schemaVersion === 3);
    assert.equal(staged.stream.state, 'fallback');
    assert.deepEqual(staged.terminalDelivery, {
      state: 'intended', result: 'answer', operation: { operationId, certainty: 'pending' },
    });

    // A confirmed Slack post whose local acknowledgement never committed
    // leaves the same durable state as a crash before the first request.
    let posts = 0;
    let executions = 0;
    const ts = '1800000062.000002';
    const client = { chat: { postMessage: async () => {
      posts++;
      return { ok: true, channel: channelId, ts };
    } } } as unknown as WebClient;
    if (posted) {
      const payload = store.getContent(pending.run.renderedPayloadRef, clock);
      assert(payload?.body);
      assert.deepEqual(await deliverPersistedSlackPayload(client, payload.body), {
        method, deliveryRef: 'slack:' + channelId + ':' + ts,
      });
    }
    assert.equal(posts, Number(posted));

    const driver = new DurableRunDriver(store, {
      ownerId: 'replacement', authorityEpoch: 1, leaseDurationMs: 60_000, concurrency: 1, maxClaims: 2, now,
      handle: createLedgerSlackRunHandler({
        work: promiseBackedStatePort(store) as unknown as WorkStore, turns, client, now,
        presentationState: localSlackPresentationStatePort({
          presentations, matchFlueObservation: turns.matchFlueObservation.bind(turns),
        }),
        executeTurn: async () => { executions++; },
      }),
    });
    const idle = { claimed: 0, completed: 0, requeued: 0, recoveryRequired: 0 };
    clock = pending.leaseUntil;
    assert.deepEqual(await driver.drain(), idle);
    assert.deepEqual(store.getRun(runId), pending.run);
    clock++;
    assert.deepEqual(await driver.drain(), { ...idle, claimed: 1, recoveryRequired: 1 });
    assert.deepEqual(store.getRun(runId), {
      ...pending.run, fencingToken: 3, status: 'recovery_required', safeFailureCode: 'ledger_adapter_payload_missing',
      leaseOwner: null, leaseUntil: null, updatedAt: clock,
    });
    const afterExpiry = changes();
    clock += 120_000;
    assert.deepEqual(await driver.drain(), idle);
    refuse();
    assert.deepEqual(changes(), afterExpiry);
    assert.equal(posts, Number(posted));
    assert.equal(executions, 0);
    assert.deepEqual(store.listRunExecutions(runId), [settled]);
    assert.equal(store.listAuditEvents(runId).filter(event => event.eventType === 'work.delivery_started').length, 1);
    assert.deepEqual(store.getRun(follower.id), follower);
    assert.deepEqual(presentations.get(runId), staged);
    assert.deepEqual(turns.heldWorkspaceTurn(runId), job);
    assert.equal(turns.getPendingByRunId(runId), undefined);
  });
}
