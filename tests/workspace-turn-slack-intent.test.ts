import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import {
  SlackPresentationStateError, SlackRunPresentationStoreLogic,
  type SlackPresentationMutation, type SlackRunPresentationV3,
} from '../src/slack/run-presentations.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import type { StateDb } from '../src/state/state-db.ts';
import { shadowRunExecutionId } from '../src/work/lifecycle.ts';
import { opaqueId } from '../src/work/opaque-id.ts';
import { WorkStoreLogic } from '../src/work/store.ts';
import { NOW, turnJob } from './fixtures/state-db/maintenance.ts';

type Store = SlackRunPresentationStoreLogic;
type Input = Parameters<Store['stageWorkspacePost']>[0];
type V3 = SlackRunPresentationV3;
const operationId = 'first_answer';
const at = NOW + 60_001;

function move(store: Store, current: V3, mutation: SlackPresentationMutation): V3 {
  const result = store.transition({
    runId: current.runId, workBindingGeneration: current.workBindingGeneration,
    runFencingToken: current.runFencingToken, expectedProjectionVersion: current.projectionVersion,
    expectedStreamState: current.stream.state, mutation,
  });
  assert(result.outcome === 'applied' && result.presentation.schemaVersion === 3);
  return result.presentation;
}

function setup(t: TestContext, own = true) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const work = new WorkStoreLogic(db, { now: () => NOW, env: {} });
  const job = turnJob('post', 'ledger');
  job.assignment.model = antigravityModel;
  const { run } = work.admitShadowRun(prepareSlackShadowAdmission({
    turn: job.turn, assignment: job.assignment, executionAuthority: 'ledger', admittedAt: NOW, sourceVisibility: 'public',
  }));
  const runId = run.id;
  const claim = (claimedAt: number) => work.claimNextInteractiveRun({
    ownerId: 'writer', authorityEpoch: 1, claimedAt, leaseDurationMs: 60_000,
  });
  assert.equal(claim(NOW)?.phase, 'execute');
  work.prepareRunInput({ runId, body: job.turn.text, sensitivity: 'public', preparedAt: NOW });
  const executionId = shadowRunExecutionId(runId, 1);
  work.createRunExecution({
    runId, id: executionId, attemptNumber: 1, fencingToken: 1, executorKind: 'agent',
    agentName: job.assignment.agentId, canonicalModel: antigravityModel, startedAt: NOW,
  });
  work.recordRunExecutionRoute({ executionId, recordedAt: NOW });
  work.markRunExecutionInvoked({ executionId, fencingToken: 1, invokedAt: NOW });
  work.settleRunExecution({
    executionId, fencingToken: 1, outcome: 'succeeded', modelInvocationStatus: 'settled', finishedAt: NOW,
    rawSettlementStatus: 'whole_turn_succeeded', rawSettlementRef: opaqueId('settlement', executionId + ':whole_turn_succeeded'),
  });
  work.recordRunResponse({
    runId, executionId, fencingToken: 1, sensitivity: 'public', approvedOutput: 'Ready',
    renderedPayload: JSON.stringify({ method: 'slack_chat_post_message', payload: { text: 'Ready' } }), recordedAt: NOW,
  });
  // Build a real, populated response-ready lease. No sender or runner is installed.
  const lease = claim(at);
  assert(lease && lease.phase === 'delivery' && lease.fencingToken === 2);
  const { workspaceId, channelId, threadTs, userId } = job.turn;
  const root = { workspaceId, channelId, threadTs, requesterUserId: userId };
  const initial = new SlackRunPresentationStoreLogic(db, () => NOW);
  const p = initial.create({
    schemaVersion: 3, runId, turnJobId: job.id, root, bindingId: run.bindingId,
    workBindingGeneration: lease.binding.generation, runFencingToken: own ? 0 : 1,
    owner: own ? { kind: 'agent_app', agentName: 'Support' } : {
      kind: 'selected_agent', persona: { name: 'Finance', avatarRevision: 1, avatarUrl: 'https://example.com/finance.png' },
    },
    sessionGeneration: 7,
    currentActivity: {
      kind: 'checking', action: 'Checking', object: 'the order', generation: 7, sequence: 1,
      operation: { operationId: 'activity', certainty: 'pending' },
    },
    ...(own && { taskLabels: ['Check the order', 'Read shipping updates'] }),
  });
  assert(p.schemaVersion === 3);
  let original = move(initial, p, { kind: 'select_activity_projection', surface: 'assistant_status' });
  original = move(initial, original, { kind: 'record_activity_receipt', operationId: 'activity', certainty: 'acknowledged' });
  if (own) {
    original = move(initial, original, { kind: 'set_agent_session_desired', operationId: 'session', desired: 'processing' });
    original = move(initial, original, {
      kind: 'record_agent_session_receipt', operationId: 'session', certainty: 'acknowledged', acknowledged: 'processing',
    });
  }
  const input: Input = {
    original, operationId, runFencingToken: lease.fencingToken,
    leaseOwner: lease.leaseOwner, leaseUntil: lease.leaseUntil, authorityEpoch: lease.run.authorityEpoch,
  };
  function transaction<T>(action: (store: Store, request: Input) => T, now = at) {
    return db.transaction(() => {
      const tx: StateDb = { ...attachStateDb(db), transaction: fn => fn() };
      return action(new SlackRunPresentationStoreLogic(tx, () => now), structuredClone(input));
    });
  }
  const snapshot = () => [
    db.all('SELECT * FROM slack_run_presentations ORDER BY run_id'), work.getRun(runId),
    work.getBinding(run.bindingId), work.listRunExecutions(runId), work.listAuditEvents(runId),
  ];
  return { db, input, runId, initial, transaction, snapshot };
}

function pending(store: Store, request: Input, terminal: SlackPresentationMutation = {
  kind: 'record_terminal_delivery_intent', operationId, result: 'answer',
}) {
  const advanced = move(store, request.original, { kind: 'advance_run_fence', runFencingToken: request.runFencingToken });
  return move(store, advanced, terminal);
}

for (const own of [true, false]) {
  test('First workspace post preserves the original ' + (own ? 'Agent app and untouched plan' : 'selected persona'), t => {
    const { initial, input, transaction, runId, snapshot } = setup(t, own);
    const before = snapshot();
    const staged = transaction((store, request) => {
      const intent = pending(store, request);
      const result = store.stageWorkspacePost(request);
      assert.deepEqual(result, {
        ...intent, projectionVersion: input.original.projectionVersion + 3, runFencingToken: 2,
        stream: { state: 'fallback', acknowledgedByteLength: 0, slackAppendCursor: 0, presentationOutcome: 'terminal_only' },
        repairRequired: true, updatedAt: at,
      });
      return result;
    });
    assert.deepEqual(initial.get(runId), staged);
    assert.deepEqual(snapshot().slice(1), before.slice(1));
    assert.deepEqual(staged.plan, input.original.plan);
    assert.deepEqual(staged.owner, input.original.owner);
    assert.throws(() => transaction((store, request) => store.stageWorkspacePost(request)), SlackPresentationStateError);
    assert.deepEqual(initial.get(runId), staged);
    const ack = transaction(store => {
      const delivered = move(store, staged, { kind: 'mark_artifact_delivered', outcome: 'fallback', messageTs: '1800000062.000002' });
      return move(store, delivered, { kind: 'record_terminal_delivery_receipt', operationId, certainty: 'acknowledged' });
    }, at + 1);
    assert.deepEqual(ack.terminalDelivery, {
      state: 'intended', result: 'answer', operation: { operationId, certainty: 'acknowledged' },
    });
    assert.equal(ack.stream.messageTs, '1800000062.000002');
    assert.deepEqual(ack.plan, input.original.plan);
  });
}

test('First workspace post rejects competing ownership, earlier effects and changed terminal state atomically', t => {
  const { db, input, transaction, snapshot } = setup(t);
  const before = snapshot();
  type Change = (store: Store, request: Input) => void;
  function refuses(label: string, arrange: Change, clock = at) {
    let attempted = false;
    assert.throws(() => transaction((store, request) => {
      arrange(store, request);
      attempted = true;
      return store.stageWorkspacePost(request);
    }, clock), SlackPresentationStateError, label);
    assert(attempted, label);
    assert.deepEqual(snapshot(), before, label);
  }
  const change = (label: string, edit: Change) => refuses(label, (store, request) => {
    pending(store, request);
    edit(store, request);
  });
  change('different operation', (_, i) => { i.operationId = 'another_answer'; });
  change('different writer', (_, i) => { i.leaseOwner = 'another_owner'; });
  change('renewed lease', (_, i) => { i.leaseUntil++; });
  change('wrong fence', (_, i) => { i.runFencingToken--; });
  change('wrong epoch', (_, i) => { i.authorityEpoch++; });
  change('different binding', (_, i) => { i.original.bindingId = 'another_binding'; });
  change('different owner', (_, i) => { i.original.owner = { kind: 'agent_app', agentName: 'Other agent' }; });
  change('different requester', (_, i) => { i.original.root.requesterUserId = 'U_OTHER'; });
  change('another session generation', (_, i) => {
    i.original.sessionGeneration++;
    i.original.currentActivity!.generation++;
  });
  change('wrong version', (_, i) => { i.original.projectionVersion++; });
  change('different turn', (_, i) => { i.original.turnJobId = 'another_turn'; });
  change('inactive binding', () => { db.run("UPDATE bindings SET lifecycle = 'closed', expired_at = ?", at); });
  change('expired presentation', () => { db.run('UPDATE slack_run_presentations SET hard_expires_at = ?', at); });
  change('newer visible session', (store, i) => {
    const p = i.original;
    const newer = store.create({
      schemaVersion: 3, runId: 'later_run', turnJobId: 'later_job', root: p.root, bindingId: p.bindingId,
      workBindingGeneration: p.workBindingGeneration, runFencingToken: 0, sessionGeneration: p.sessionGeneration + 1,
      owner: p.owner,
    });
    assert(newer.schemaVersion === 3);
    move(store, newer, { kind: 'set_agent_session_desired', operationId: 'later_status', desired: 'processing' });
  });
  refuses('expired lease', (s, i) => pending(s, i), input.leaseUntil);
  refuses('no intent', () => {});
  refuses('failure terminal', (s, i) => pending(s, i, { kind: 'record_terminal_delivery_intent', operationId, result: 'failure' }));
  refuses('stop terminal', (s, i) => pending(s, i, {
    kind: 'record_terminal_delivery_intent', operationId, result: 'answer', reason: 'stopped',
  }));
  for (const certainty of ['unknown', 'failed', 'acknowledged'] as const) {
    refuses('receipt ' + certainty, (s, i) => move(s, pending(s, i), {
      kind: 'record_terminal_delivery_receipt', operationId, certainty,
    }));
  }
  refuses('abandoned', (s, i) => move(s, pending(s, i), { kind: 'abandon_terminal_delivery', operationId }));
  refuses('prior stream', (s, i) => move(s, pending(s, i), { kind: 'stream_start_intent' }));
  refuses('declared streaming', (store, i) => {
    const offered = move(store, i.original, {
      kind: 'freeze_progressive_eligibility', eligibility: { allowed: true, reason: 'safe_early_release' },
    });
    i.original = move(store, offered, { kind: 'progressive_intent_candidate', toolCallId: 'candidate' });
    pending(store, i);
  });
  refuses('new activity', (store, i) => {
    i.original = move(store, i.original, {
      kind: 'set_current_activity',
      activity: { ...i.original.currentActivity!, sequence: 2, operation: { operationId: 'later', certainty: 'pending' } },
    });
    pending(store, i);
  });
  for (const mutation of [
    { kind: 'set_agent_session_desired', operationId: 'new_status', desired: 'processing' },
    { kind: 'record_title_intent', valueHash: 'a'.repeat(64) },
    { kind: 'reserve_midrun_reply', messageTs: '1800000001.000001' },
    { kind: 'freeze_progressive_eligibility', eligibility: { allowed: true, reason: 'safe_early_release' } },
    { kind: 'transition_task', taskId: input.original.plan!.tasks[0]!.id, to: 'in_progress' },
    { kind: 'transition_task', taskId: input.original.plan!.tasks[0]!.id, to: 'skipped', detail: 'Skipped: no records.' },
  ] as const) {
    refuses(mutation.kind, (store, i) => {
      i.original = move(store, i.original, mutation);
      pending(store, i);
    });
  }
  const interrupted = new Error('Interrupted after staging');
  assert.throws(() => transaction((store, request) => {
    pending(store, request);
    store.stageWorkspacePost(request);
    throw interrupted;
  }), error => error === interrupted);
  assert.deepEqual(snapshot(), before);
});
