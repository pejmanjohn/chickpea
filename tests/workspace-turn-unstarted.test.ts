import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { SlackStateLogic } from '../src/slack/claim-store.ts';
import { SlackRunPresentationStoreLogic } from '../src/slack/run-presentations.ts';
import { slackThreadKey } from '../src/slack/thread-key.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { workspaceTurnKeyFor } from '../src/slack/workspace-turn-host.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { shadowRunExecutionId } from '../src/work/lifecycle.ts';
import { WorkStoreLogic } from '../src/work/store.ts';
import { NOW, turnJob } from './fixtures/state-db/maintenance.ts';

function admit(t: TestContext, kind: 'workspace' | 'ordinary' | 'ledger' = 'workspace') {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const now = () => NOW + 100;
  const slack = new SlackStateLogic(db, now);
  const turns = new TurnJobStoreLogic(db, now);
  const work = new WorkStoreLogic(db, { now, env: {} });
  const presentations = new SlackRunPresentationStoreLogic(db, now);
  const executionAuthority = kind === 'ledger' ? 'ledger' : 'legacy';
  const { turn, assignment } = turnJob('unstarted', executionAuthority);
  turn.channelType = 'channel';
  turn.actorMembershipId = 'mem_member';
  turn.speaker = { kind: 'chickpea_as_agent' };
  assignment.runtimeContract = 'chickpea-v1';
  assignment.model = antigravityModel;
  assignment.agent = { ...assignment.agent, model: antigravityModel };
  assignment.modelUnavailable = true;
  if (kind !== 'ordinary') {
    assignment.workspaceTurnKey = workspaceTurnKeyFor({
      kind: 'subscription', installationId: 'installation', workspaceId: turn.workspaceId,
      profileRef: 'profile', profileGeneration: 'v1', selectionRevision: 'selection',
      runnerId: 'runner', policyRevision: 'policy', catalogRevision: 'catalog',
    });
  }
  const admission = prepareSlackShadowAdmission({
    turn, assignment, executionAuthority, sourceVisibility: 'public', admittedAt: NOW,
  });
  const runId = admission.run.id;
  const id = 'msg:' + turn.channelId + ':' + turn.messageTs;
  const job = { id, evtKey: 'evt:' + turn.eventId, msgKey: id, turn, assignment, executionAuthority, runId } as const;
  const result = slack.admitCanonical({
    evtKey: job.evtKey, msgKey: id, threadKey: slackThreadKey(turn), admission, turnJob: job,
  }, work, turns, presentations);
  assert(result.claimed && 'admission' in result);
  turns.recordAttempt(job.id, 1);
  assert.equal(turns.runnerView(id).status, 'pending');
  const end = () => {
    assert.deepEqual(slack.endTurn(id, turns, work, presentations), []);
    assert.equal(turns.runnerView(id).status, 'done');
  };
  const snapshot = (target = runId) => ({
    run: work.getRun(target), executions: work.listRunExecutions(target), audit: work.listAuditEvents(target),
  });
  return { db, turns, work, job, runId, end, snapshot };
}

for (const status of ['admitted', 'queued'] as const) {
  test(`a delivered workspace notice settles its ${status} Run once without model execution or delivery`, t => {
    const { db, work, runId, end, snapshot } = admit(t);
    // Only the ledger coordinator queues new Runs today. Exercise a retained legacy row too.
    if (status === 'queued') db.run("UPDATE runs SET status = 'queued' WHERE id = ?", runId);
    assert.equal(work.getRun(runId)?.status, status);
    end();
    const settled = snapshot();
    assert.equal(settled.run?.status, 'settled');
    assert.equal(settled.run?.terminalDisposition, 'skipped');
    assert.equal(settled.run?.deliveryStatus, 'not_applicable');
    assert.equal(settled.run?.safeFailureCode, 'workspace_turn_not_started');
    assert.equal(settled.run?.preparedInputRef, null);
    assert.deepEqual(settled.executions, []);
    assert.equal(settled.audit.filter(row => row.eventType === 'work.run_settled_without_delivery').length, 1);
    end();
    assert.deepEqual(snapshot(), settled);
  });
}

for (const kind of ['prepared', 'invoked', 'ordinary', 'ledger', 'retry'] as const) {
  test(`delivering a ${kind} job leaves its Run, executions and audit intact`, t => {
    const { work, turns, job, runId, end, snapshot } = admit(t, kind === 'ordinary' || kind === 'ledger' ? kind : 'workspace');
    if (kind === 'retry') turns.recordAttempt(job.id, 2);
    if (kind === 'prepared' || kind === 'invoked') {
      work.prepareRunInput({ runId, body: job.turn.text, sensitivity: 'public', preparedAt: NOW + 1 });
      assert.equal(work.getRun(runId)?.status, 'input_ready');
    }
    if (kind === 'invoked') {
      const executionId = shadowRunExecutionId(runId, 1);
      work.createRunExecution({
        id: executionId, runId, attemptNumber: 1, fencingToken: 1, executorKind: 'agent',
        agentName: job.assignment.agentId, canonicalModel: antigravityModel, startedAt: NOW + 2,
      });
      work.recordRunExecutionRoute({ executionId, recordedAt: NOW + 3 });
      assert(work.claimRunExecutionInvocation({ executionId, fencingToken: 1, invokedAt: NOW + 4 }, () => true));
      assert.equal(work.latestRunExecution(runId)?.modelInvocationStatus, 'invoked');
    }
    const before = snapshot();
    end();
    end();
    assert.deepEqual(snapshot(), before);
  });
}

test('a stale workspace job reference cannot settle another unstarted Run in the same thread', t => {
  const { db, work, job, end, snapshot } = admit(t);
  const { run: other } = work.admitShadowRun(prepareSlackShadowAdmission({
    turn: { ...job.turn, eventId: 'Ev_other', messageTs: '1800000000.000002' },
    assignment: job.assignment, sourceVisibility: 'public', admittedAt: NOW + 1,
  }));
  assert.notEqual(other.id, job.runId);
  assert.equal(other.status, 'admitted');
  db.run('UPDATE turn_jobs SET run_id = ? WHERE id = ?', other.id, job.id);
  const before = [snapshot(), snapshot(other.id)];
  end();
  end();
  assert.deepEqual([snapshot(), snapshot(other.id)], before);
});
