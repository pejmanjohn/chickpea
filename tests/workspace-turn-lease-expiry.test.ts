import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { closeNodeStateStores, getWorkStore } from '../src/config/state-backend.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { createWorkExecutionLifecycle } from '../src/work/executor.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';

function installation(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-lease-'));
  const path = join(directory, 'state.sqlite');
  const previous = process.env.SLACK_STATE_DB_PATH;
  const db = openStateDb(path);
  process.env.SLACK_STATE_DB_PATH = path;
  t.after(() => {
    db.close();
    closeNodeStateStores();
    if (previous === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  // Exercise the Node factory with a separate queue connection to the same file.
  return { turns: new TurnJobStoreLogic(db), work: getWorkStore() };
}

for (const scenario of ['workspace', 'ordinary', 'already held'] as const) {
  test('Node reconciles an expired submitted ledger turn, ' + scenario, async t => {
    const { turns, work } = installation(t);
    const job = turnJob('turn_lease', 'ledger');
    const { turn, assignment } = job;
    // The same model is available without the workspace subscription.
    assignment.model = antigravityModel;
    if (scenario !== 'ordinary') {
      assignment.workspaceTurnKey = 'workspace_turn_fixture';
      assignment.modelUnavailable = true;
    }
    const now = Date.now();
    const { run } = await work.admitShadowRun(prepareSlackShadowAdmission({
      turn, assignment, sourceVisibility: 'public', executionAuthority: 'ledger', admittedAt: now,
    }));
    const runId = run.id;
    assert(turns.enqueue({ ...job, runId }));
    const claim = (ownerId: string, claimedAt: number) =>
      work.claimNextInteractiveRun({ ownerId, claimedAt, authorityEpoch: 1, leaseDurationMs: 60_000 });
    const lease = await claim('original', now);
    assert(lease);
    assert.equal(lease.run.id, runId);
    turns.recordAttempt(job.id, 1);
    const lifecycle = await createWorkExecutionLifecycle(work, {
      runId, attemptNumber: 1, fencingToken: lease.fencingToken, executorKind: 'agent',
      agentName: assignment.agentId, canonicalModel: antigravityModel, routeEvidence: {},
    }, { mode: 'enforce' });
    assert.equal(await lifecycle.prepareExecution(turn.text), turn.text);
    await lifecycle.markInvoked();
    const invoked = await work.latestRunExecution(runId);
    assert.equal(invoked?.modelInvocationStatus, 'invoked');
    assert.equal(await claim('replacement', lease.leaseUntil), undefined);
    assert.equal((await work.getRun(runId))?.status, 'executing');
    assert.equal(turns.getPendingByRunId(runId)?.id, job.id);

    if (scenario === 'already held') turns.markRecoveryRequired(job.id, 'slack_installation_unavailable');
    assert.equal(await claim('replacement', lease.leaseUntil + 1), undefined);
    assert.equal(await claim('later', lease.leaseUntil + 2), undefined);
    const held = await work.getRun(runId);
    assert(held);
    assert.equal(held.status, 'recovery_required');
    assert.equal(held.safeFailureCode, 'execution_lease_expired_after_submit');
    assert.equal(held.leaseOwner, null);
    assert.equal(held.fencingToken, lease.fencingToken);
    assert.equal(held.deliveryStatus, 'not_ready');
    assert.deepEqual(await work.listRunExecutions(runId), [invoked]);
    const audit = await work.listAuditEvents(runId);
    assert.equal(audit.filter(event => event.eventType === 'work.run_recovery_required').length, 1);

    if (scenario === 'ordinary') {
      assert.equal(turns.getPendingByRunId(runId)?.id, job.id);
      assert.deepEqual(turns.listRecoveryRequired(), []);
      return;
    }
    assert.equal(turns.runnerView(job.id).status, 'recovery_required');
    assert.equal(turns.getPendingByRunId(runId), undefined);
    assert.deepEqual(turns.listPending(10, 'ledger'), []);
    const reason = scenario === 'already held'
      ? 'slack_installation_unavailable'
      : 'workspace_turn_reconciliation_required';
    assert.deepEqual(turns.listRecoveryRequired().map(row => [row.id, row.reason]), [[job.id, reason]]);
  });
}
