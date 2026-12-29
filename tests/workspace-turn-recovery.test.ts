import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebClient } from '@slack/web-api';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { wakeNodeTurnRelay } from '../src/slack/node-turn-relay.ts';
import { executeTurnJob, type TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { buildTagStateStores } from '../src/state/tag-state-stores.ts';
import { shadowRunExecutionId } from '../src/work/lifecycle.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';
import { SLACK_FIXTURES, withRunPlanLane } from './helpers/run-plan-lane.ts';

for (const executor of ['Node', 'Worker']) {
  for (const interrupted of [true, false]) {
    const scenario = interrupted ? 'a previously attempted job' : 'an error escaping the first attempt';
    test(executor + ' holds a workspace turn for reconciliation after ' + scenario, async t => {
      await withRunPlanLane(async lane => {
        const fixture = SLACK_FIXTURES[0]!;
        const turn = lane.turn(fixture);
        turn.speaker = { kind: 'chickpea_as_agent' };
        const original = await lane.assignment(fixture.agentId, fixture.place);
        const id = turn.eventId;
        const evtKey = 'evt:' + id;
        const msgKey = 'msg:' + id;
        const claims = [evtKey, msgKey, 'decision:' + msgKey];
        const state = lane.stores.slackState;
        for (const key of claims) assert(await state.claim(key));
        assert(await state.enqueueTurn!({
          id, evtKey, msgKey, turn,
          assignment: {
            ...original, runtimeContract: 'chickpea-v1', model: antigravityModel,
            agent: { ...original.agent, model: antigravityModel }, modelAttribution: { providerId: 'google', source: 'pinned' },
            workspaceTurnKey: 'workspace_turn_fixture', modelUnavailable: true,
          },
        }));
        if (interrupted) await state.recordTurnAttempt!(id, 1);

        const recordAttempt = t.mock.fn(state.recordTurnAttempt!.bind(state));
        const markRecoveryRequired = t.mock.fn(state.markTurnRecoveryRequired!.bind(state));
        const markDelivered = t.mock.fn(state.markTurnDelivered!.bind(state));
        const executeTurn = t.mock.fn(async () => { throw new Error('execution interrupted'); });
        const post = t.mock.fn(async () => ({ ok: true }));
        const client = {
          apiCall: post, chat: { postMessage: post, postEphemeral: post, update: post, startStream: post },
        } as unknown as WebClient;
        if (executor === 'Node') {
          const wake = () => wakeNodeTurnRelay(undefined, {
            work: lane.stores.work, client, executeTurn,
            state: { ...state, recordTurnAttempt: recordAttempt, markTurnRecoveryRequired: markRecoveryRequired,
              markTurnDelivered: markDelivered },
          });
          await wake();
          await wake();
        } else {
          const [job] = await state.listPendingTurns!();
          assert(job);
          const ports = {
            env: {}, slack: state, runTurn: executeTurn, config: lane.stores.config,
            resolveInstallation: async () => ({ workspaceId: turn.workspaceId, client }),
            turnJobs: { recordAttempt, markRecoveryRequired, markDelivered, markError: state.markTurnError },
          } as unknown as TurnExecutionPorts;
          const onRetry = t.mock.fn();
          assert.equal(await executeTurnJob(job, ports, { latency: { lane: 'cloudflare', executor: 'alarm' }, onRetry }), false);
          assert.equal(onRetry.mock.callCount(), 0);
        }
        assert.deepEqual(recordAttempt.mock.calls.map(call => call.arguments), interrupted ? [] : [[id, 1]]);
        assert.equal(executeTurn.mock.callCount(), interrupted ? 0 : 1);
        assert.deepEqual(markRecoveryRequired.mock.calls.map(call => call.arguments),
          [[id, 'workspace_turn_reconciliation_required']]);
        assert.equal((await state.turnJobView!(id)).status, 'recovery_required');
        assert.deepEqual(await state.listPendingTurns!(), []);
        assert.equal(markDelivered.mock.callCount(), 0);
        assert.equal(post.mock.callCount(), 0);
        for (const key of claims) assert.equal(await state.claim(key), false);
      });
    });
  }
}

test('the state owner holds a settled workspace execution and its job in one expiry transaction', t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const { work, turnJobs } = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'fixture' });
  const job = turnJob('interrupted', 'ledger');
  job.assignment = { ...job.assignment, model: antigravityModel, workspaceTurnKey: 'fixture', modelUnavailable: true };
  const now = Date.now();
  const { run } = work.admitShadowRun(prepareSlackShadowAdmission({
    turn: job.turn, assignment: job.assignment, admittedAt: now, sourceVisibility: 'public', executionAuthority: 'ledger',
  }));
  const runId = run.id;
  assert(turnJobs.enqueue({ ...job, runId }));
  const claim = (claimedAt: number) => work.claimNextInteractiveRun({
    ownerId: 'driver', authorityEpoch: 1, claimedAt, leaseDurationMs: 60_000,
  });
  assert.equal(claim(now)?.run.id, runId);
  turnJobs.recordAttempt(job.id, 1);
  work.prepareRunInput({ runId, body: job.turn.text, sensitivity: 'public', preparedAt: now });
  const executionId = shadowRunExecutionId(runId, 1);
  work.createRunExecution({
    runId, id: executionId, attemptNumber: 1, fencingToken: 1, executorKind: 'agent',
    agentName: job.assignment.agentId, canonicalModel: antigravityModel, startedAt: now,
  });
  work.recordRunExecutionRoute({ executionId, recordedAt: now });
  work.markRunExecutionInvoked({ executionId, fencingToken: 1, invokedAt: now });
  const execution = work.settleRunExecution({
    executionId, fencingToken: 1, modelInvocationStatus: 'settled', outcome: 'succeeded',
    rawSettlementStatus: 'whole_turn_succeeded', finishedAt: now,
  });
  const before = work.getRun(runId);
  // Expiry happens in the same transaction that claims an unrelated turn.
  const other = turnJob('other', 'ledger');
  other.turn.channelId = other.assignment.channelId = 'C_OTHER';
  other.assignment.model = antigravityModel;
  const ordinary = work.admitShadowRun(prepareSlackShadowAdmission({
    turn: other.turn, assignment: other.assignment, admittedAt: now, sourceVisibility: 'public', executionAuthority: 'ledger',
  })).run;
  assert(turnJobs.enqueue({ ...other, runId: ordinary.id }));
  const mark = turnJobs.markRecoveryRequired.bind(turnJobs);
  const unavailable = t.mock.method(turnJobs, 'markRecoveryRequired', (id: string, reason: string) => {
    mark(id, reason);
    throw new Error('storage unavailable');
  });
  assert.throws(() => claim(now + 60_001), /storage unavailable/);
  assert.deepEqual(work.getRun(runId), before);
  assert.equal(turnJobs.getPendingByRunId(runId)?.id, job.id);
  assert.deepEqual(turnJobs.listRecoveryRequired(), []);
  unavailable.mock.restore();

  assert.deepEqual(work.getRun(ordinary.id), ordinary);
  assert.equal(claim(now + 60_002)?.run.id, ordinary.id);
  assert.equal(turnJobs.getPendingByRunId(ordinary.id)?.id, other.id);
  assert.equal(work.getRun(runId)?.status, 'recovery_required');
  assert.deepEqual(work.listRunExecutions(runId), [execution]);
  assert.equal(turnJobs.getPendingByRunId(runId), undefined);
  assert.deepEqual(turnJobs.listRecoveryRequired().map(row => [row.id, row.reason]),
    [[job.id, 'workspace_turn_reconciliation_required']]);
  assert.equal(work.listAuditEvents(runId).filter(row => row.eventType === 'work.run_recovery_required').length, 1);
});
