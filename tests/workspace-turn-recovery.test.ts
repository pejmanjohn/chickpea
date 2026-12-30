import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { WebClient } from '@slack/web-api';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { wakeNodeTurnRelay } from '../src/slack/node-turn-relay.ts';
import { slackPresentationStatePort } from '../src/slack/presentation-state-port.ts';
import { executeTurnJob, type TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import {
  configureWorkspaceTurnHost, hasWorkspaceTurnHost, workspaceTurnKeyFor, workspaceTurnRecovery,
} from '../src/slack/workspace-turn-host.ts';
import type { WorkspaceTurnHost } from '../src/slack/workspace-turn-runtime.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { stateStoreHostFunctions } from '../src/state/state-store-host.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { createWorkspaceTurnRecovery } from '../src/state/workspace-turn-recovery.ts';
import { createWorkExecutionLifecycle } from '../src/work/executor.ts';
import { shadowRunExecutionId } from '../src/work/lifecycle.ts';
import type { RunId } from '../src/work/types.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { SLACK_FIXTURES, withRunPlanLane } from './helpers/run-plan-lane.ts';

function invocationOwner(t: TestContext) {
  const { env, storage, stores, installationId } = hostedInstallation('installation_1');
  t.after(() => storage.database.close());
  const unexpected = (): never => assert.fail('Unexpected dispatch or erasure');
  const host: WorkspaceTurnHost = {
    read: unexpected, catalog: unexpected, connect: unexpected, recovery: () => undefined, invocation: () => undefined,
  };
  configureWorkspaceTurnHost(host);
  t.after(() => configureWorkspaceTurnHost(undefined));
  const tasks: Promise<unknown>[] = [];
  const active = t.mock.fn((): typeof stores | undefined => stores);
  const owner = createWorkspaceTurnRecovery(active, task => tasks.push(task));
  // Every RPC constructs fresh host functions on the same installation.
  const rpc = () => stateStoreHostFunctions({
    env, storage, restoreContext: storage.restoreContext, stores: () => stores, workspaceRecovery: owner, onErased: unexpected,
  });
  const command = (digit = '1') => {
    const runId = ('run_' + digit.repeat(40)) as RunId;
    return {
      installationId, runId, executionId: shadowRunExecutionId(runId, 1), fence: 1 as const,
      receiptId: '10000000-0000-4000-8000-000000000001', targetDigest: 'a'.repeat(64),
    };
  };
  return { host, active, owner, tasks, rpc, command, stores, installationId };
}

test('the invocation RPC rejects malformed, foreign and unregistered requests before opening stores', async t => {
  const { active, owner, tasks, rpc, command } = invocationOwner(t);
  const foreign = { ...command(), installationId: 'installation_2' };
  const extra = { ...command(), retry: true };
  const getter = t.mock.fn(() => command().installationId);
  const accessor = Object.defineProperty(command(), 'installationId', { get: getter });
  for (const request of [foreign, extra, accessor, { ...command(), receiptId: '' }]) {
    assert.equal(await rpc().chickpeaHostClaimWorkspaceInvocation(request), false);
  }
  configureWorkspaceTurnHost(undefined);
  assert.equal(await rpc().chickpeaHostClaimWorkspaceInvocation(command()), false);
  assert.equal(getter.mock.callCount(), 0);
  assert.equal(active.mock.callCount(), 0);
  assert.equal(tasks.length, 0);
  assert(!owner.pending());
});

test('both competing invocation RPCs block restore and same-run recovery until the last owner check', async t => {
  const { active, owner, tasks, rpc, command, installationId } = invocationOwner(t);
  const first = rpc().chickpeaHostClaimWorkspaceInvocation(command());
  const second = rpc().chickpeaHostClaimWorkspaceInvocation(command());
  const blocked = rpc().chickpeaHostRecoverWorkspaceTurn(command());
  assert(owner.pending());
  assert.equal(active.mock.callCount(), 2);
  assert.equal(tasks.length, 0);
  const restore = assert.rejects(rpc().chickpeaHostRestoreBookmarks({
    installationId, timestamp: Date.now() - 1_000,
  }), { code: 'restore_object_busy' });
  // Retire the owner before the imports complete. Each contender checks its
  // own lifetime, even when another contender has already returned false.
  const checks: boolean[] = [];
  active.mock.mockImplementation(() => { checks.push(owner.pending()); return undefined; });
  assert.deepEqual(await Promise.all([first, second, blocked]), [false, false, false]);
  await restore;
  assert.deepEqual(checks, [true, true]);
  assert(!owner.pending());
  assert.equal(tasks.length, 0);
});

test('recovery excludes only the same invocation and re-registration invalidates both in-flight owners', async t => {
  const { host, active, tasks, owner, rpc, command, stores } = invocationOwner(t);
  const reads = t.mock.method(stores.config.db, 'get');
  const recovery = rpc().chickpeaHostRecoverWorkspaceTurn(command());
  const blocked = rpc().chickpeaHostClaimWorkspaceInvocation(command());
  assert.equal(active.mock.callCount(), 1);
  const other = rpc().chickpeaHostClaimWorkspaceInvocation(command('2'));
  assert.equal(active.mock.callCount(), 2);
  assert.equal(tasks.length, 1);
  configureWorkspaceTurnHost(host);
  assert.deepEqual(await Promise.all([recovery, blocked, other]), [false, false, false]);
  assert.equal(reads.mock.callCount(), 0);
  assert(!owner.pending());
});

test('a scheduled restore refuses new workspace invocation claims in the retiring session', async t => {
  const { active, owner, rpc, command, installationId } = invocationOwner(t);
  const { currentBookmark, targetBookmark, contentDigest } = await rpc().chickpeaHostRestoreBookmarks({
    installationId, timestamp: Date.now() - 1_000,
  });
  await rpc().chickpeaHostRestore({
    installationId, expectedCurrentBookmark: currentBookmark, expectedContentDigest: contentDigest, targetBookmark,
  });
  assert.equal(await rpc().chickpeaHostClaimWorkspaceInvocation(command()), false);
  assert.equal(active.mock.callCount(), 0);
  assert(!owner.pending());
});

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

test('the default Slack alarm holds an Agent app DM after its first invocation without changing Work', async t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const original = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'original' });
  const { turn, assignment } = turnJob('workspace_dm');
  const workspaceId = 'T1', channelId = 'D1', botUserId = 'UAGENT';
  const messageTs = Math.floor(Date.now() / 1000) + '.000001';
  Object.assign(turn, {
    workspaceId, channelId, messageTs, threadTs: messageTs, userId: 'U2', actorMembershipId: 'member2',
    source: 'dm_message', channelType: 'im', contextMode: 'dm_history', sessionThreadTs: 'dm',
    speaker: { kind: 'own_bot', botUserId },
  });
  Object.assign(assignment, {
    workspaceId, channelId, inAgentAppDm: true, runtimeContract: 'chickpea-v1', model: antigravityModel,
    agent: { ...assignment.agent, model: antigravityModel }, modelAttribution: { providerId: 'google', source: 'pinned' },
    modelUnavailable: true, workspaceTurnKey: workspaceTurnKeyFor({
      kind: 'subscription', installationId: 'installation', workspaceId, profileRef: 'profile', profileGeneration: 'v1',
      selectionRevision: 'selection', runnerId: 'runner', policyRevision: 'policy', catalogRevision: 'catalog',
    }),
  });
  const id = 'msg:' + channelId + ':' + messageTs;
  const { run } = original.work.admitShadowRun(prepareSlackShadowAdmission({
    turn, assignment, admittedAt: Date.now(), sourceVisibility: 'private',
  }));
  assert.equal(run.executionAuthority, 'legacy');
  assert(original.turnJobs.enqueue({ id, msgKey: id, evtKey: 'evt:' + turn.eventId, runId: run.id, turn, assignment }));
  original.turnJobs.recordAttempt(id, 1);
  const lifecycle = await createWorkExecutionLifecycle(localGatewayAppStores(original).work, {
    runId: run.id, attemptNumber: 1, executorKind: 'agent', agentName: assignment.agentId,
    canonicalModel: antigravityModel, routeEvidence: {},
  }, { mode: 'observe', persistenceMode: 'durable' });
  assert.equal(await lifecycle.prepareExecution(turn.text), turn.text);
  await lifecycle.markInvoked();
  const before = original.work.getRun(run.id);
  const execution = original.work.latestRunExecution(run.id);
  const audit = original.work.listAuditEvents(run.id);
  assert(before?.status === 'executing' && before.leaseOwner === null && before.deliveryStatus === 'not_ready');
  assert(execution?.modelInvocationStatus === 'invoked' && execution.outcome === 'pending');
  assert.equal(audit.filter(row => row.eventType === 'work.execution_invoked').length, 1);

  // A replacement has the durable job and execution, but no running host.
  assert(!hasWorkspaceTurnHost(antigravityModel));
  const replacement = buildTagStateStores(attachStateDb(db), {}, { gatewayLeaseOwner: 'replacement' });
  const { turnJobs, work, slack } = replacement;
  const [pending] = turnJobs.listPending();
  assert(pending?.id === id && pending.runId === run.id && pending.attempts === 1);
  const forbidden = t.mock.fn((): never => assert.fail('Unexpected dispatch, retry or Slack write'));
  const client = { apiCall: forbidden, chat: { postMessage: forbidden, update: forbidden } } as unknown as WebClient;
  const app = localGatewayAppStores(replacement);
  const presentationState = slackPresentationStatePort(app.slackState);
  assert(presentationState);
  const parked = await executeTurnJob(pending, {
    env: {}, turnJobs, slack, config: app.config, presentationState, runTurn: forbidden,
    telemetry: { capture: forbidden }, sandboxes: forbidden, startJudgment: forbidden,
    resolveInstallation: async () => ({ workspaceId, client, botUserId, transportMode: 'direct' as const, sharedAppReads: false }),
  }, { latency: { lane: 'cloudflare', executor: 'alarm' }, onRetry: forbidden });
  assert.equal(parked, false);
  assert.deepEqual(turnJobs.listPending(), []);
  assert.deepEqual(turnJobs.listPending(10, 'ledger'), []);
  assert.deepEqual(turnJobs.listRecoveryRequired().map(row => [row.id, row.reason]), [[id, workspaceTurnRecovery]]);
  assert.equal(turnJobs.heldWorkspaceTurn(run.id), undefined);
  const saved = db.get('SELECT attempts FROM turn_jobs WHERE id=? AND run_id=? AND delivered=0 AND execution_authority=?',
    id, run.id, 'legacy');
  assert.equal(saved?.attempts, 1);
  assert.deepEqual(work.getRun(run.id), before);
  assert.deepEqual(work.listRunExecutions(run.id), [execution]);
  assert.deepEqual(work.listAuditEvents(run.id), audit);
  assert.equal(forbidden.mock.callCount(), 0);
});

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
