import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { antigravityModel, antigravityModelId } from '../src/config/whole-turn-selection.ts';
import { IdentityStoreLogic } from '../src/identity/store.ts';
import { workspaceTurnTarget, type WholeTurnAnswer } from '../src/slack/whole-turn-driver.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { workspaceTurnKeyFor } from '../src/slack/workspace-turn-host.ts';
import { prepareWorkspaceTurn } from '../src/slack/workspace-turn.ts';
import { reconcileWorkspaceTurnUsage as reconcile } from '../src/slack/workspace-turn-usage.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { InteractiveUsageRecorder } from '../src/usage/runtime-recorder.ts';
import { shadowRunExecutionId } from '../src/work/lifecycle.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const counts = { inputTokens: 8, outputTokens: 3, totalTokens: 11, cacheReadTokens: 2, cacheWriteTokens: 0 };
type Observation = Parameters<typeof reconcile>[0];

async function fixture(t: TestContext, direct = false, ownBot = false) {
  const db = openStateDb(':memory:');
  const tenancy = { installationId: 'installation_1', organizationId: 'org_1' };
  const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, tenancy);
  configureInstallationAdmission(async () => 'admitted');
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
    admit: async () => assert.fail(), charge: async () => assert.fail(),
  });
  t.after(() => {
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
    db.close();
  });
  const stores = buildTagStateStores(db, env, { gatewayLeaseOwner: 'fixture' });
  const { turnJobs, work, config, identity } = stores;
  stores.installationBinding.bind(tenancy);
  const workspaceId = 'T1';
  // Pre-provision the owner without running the hosted welcome flow in SQLite.
  const setup = new IdentityStoreLogic(attachStateDb(db), { installation: () => tenancy });
  const owner = await createSlackOwner(localGatewayAppStores({ ...stores, identity: setup }).identity, {
    organizationId: tenancy.organizationId, teamId: workspaceId, userId: 'U1',
  });
  const userId = 'U2';
  const { membership } = identity.provisionSlackMember({ slackTeamId: workspaceId, slackUserId: userId }).resolution;
  assert.equal(membership.role, 'member');
  const agent = config.createAgent({
    id: 'agent_reader', name: 'Reader', model: antigravityModel, instructions: 'Answer clearly.',
    creatorMembershipId: owner.membership.id, lifecycle: 'active', enabled: true,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  const selected = {
    kind: 'subscription' as const, installationId: tenancy.installationId, workspaceId,
    profileRef: 'profile', profileGeneration: 'one', selectionRevision: 's1',
    runnerId: 'r1', policyRevision: 'p1', catalogRevision: 'c1',
  };
  const read = async () => structuredClone(selected);
  const job = turnJob('original', 'ledger');
  const { turn, assignment } = job;
  const at = Date.now() - 90_000;
  const channelId = direct ? 'D1' : 'C1';
  Object.assign(turn, {
    workspaceId, channelId, userId, actorMembershipId: membership.id,
    speaker: ownBot ? { kind: 'own_bot', botUserId: 'UAGENT' } : { kind: 'chickpea_as_agent' },
    messageTs: Math.floor(at / 1000) + '.000000', threadTs: (Math.floor(at / 1000) - 1) + '.000000',
    ...(direct ? { channelType: 'im', source: 'dm_message', contextMode: 'dm_history', sessionThreadTs: 'dm' }
      : { channelType: 'channel' }),
  });
  Object.assign(assignment, {
    workspaceId, channelId, agentId: agent.id, agent, runtimeContract: 'chickpea-v1', model: antigravityModel,
    modelAttribution: { providerId: 'google', source: 'pinned' },
  });
  const memoryEpoch = stores.memory.getAgentMemory(agent.id).revision + 1;
  const prepared = await prepareWorkspaceTurn({ env, read, selected, turn, assignment, memoryEpoch });
  assignment.workspaceTurnKey = workspaceTurnKeyFor(selected);
  assignment.modelUnavailable = true;
  job.evtKey = 'evt:' + turn.eventId;
  job.id = job.msgKey = 'msg:' + channelId + ':' + turn.messageTs;
  const sourceVisibility = direct ? 'private' : 'public';
  const { run } = work.admitShadowRun(prepareSlackShadowAdmission({
    turn, assignment, sourceVisibility, admittedAt: at, executionAuthority: 'ledger',
  }));
  const runId = job.runId = run.id;
  assert(db.transaction(() => turnJobs.enqueueInTransaction(job)));
  const claim = (claimedAt: number) => work.claimNextInteractiveRun({
    ownerId: 'driver', authorityEpoch: 1, claimedAt, leaseDurationMs: 60_000,
  });
  assert.equal(claim(at)?.run.id, runId);
  turnJobs.recordAttempt(job.id, 1);
  const message = 'What day follows Monday?';
  work.prepareRunInput({ runId, body: message, sensitivity: sourceVisibility, preparedAt: at });
  const executionId = shadowRunExecutionId(runId, 1);
  work.createRunExecution({ runId, id: executionId, attemptNumber: 1, fencingToken: 1, executorKind: 'agent',
    agentName: agent.id, canonicalModel: antigravityModel, startedAt: at });
  work.recordRunExecutionRoute({ executionId, recordedAt: at });
  const recorder = new InteractiveUsageRecorder({
    turn, assignment, platformEnv: env, requestedModel: antigravityModel, engine: 'antigravity',
    operationId: job.id, executionId: 'exec:' + job.id + ':antigravity', runId, runExecutionId: executionId,
    billingRunId: () => runId, now: () => at, store: localGatewayAppStores(stores).usage,
  });
  await recorder.admit();
  assert(work.claimRunExecutionInvocation({ executionId, fencingToken: 1, invokedAt: at }, () => true));
  const execution = { executionId, runId, fence: 1 };
  const input = prepared.input({ message, turnId: job.id, execution }, { tools: [] });
  const target = workspaceTurnTarget(input);
  const { fence: _, ...address } = target;
  const receipt = { ...address, receiptId: 'original' };
  const answer: WholeTurnAnswer = { text: 'Tuesday.', returnedModel: antigravityModelId, usage: counts };
  const grant = { target, route: input.route, actorId: membership.id, turnId: job.id, conversationKey: input.conversationKey };
  const snapshot = () => ({
    run: work.getRun(runId), executions: work.listRunExecutions(runId, 2),
    events: work.listAuditEvents(runId, 100), job: turnJobs.runnerView(job.id),
  });
  const detail = () => stores.usage.getOperation(job.id)!;
  const request: Observation = {
    stores, env, runId, read, binding: { target, receipt, memoryEpoch, tools: [], uploads: [] },
    host: { current: async () => grant, readSettlement: async () => ({ kind: 'settled', receipt, answer }) },
    currentInTransaction: () => true,
  };
  const expire = () => {
    assert.equal(claim(at + 60_001), undefined);
    assert.equal(turnJobs.runnerView(job.id).status, 'recovery_required');
    assert.equal(work.getRun(runId)?.status, 'recovery_required');
  };
  return { request, expire, grant, receipt, answer, selected, detail, snapshot, recorder, executionId, agent, db };
}

test('a held turn can reconcile usage after more than a page of lease renewals', async t => {
  const { request, expire, detail } = await fixture(t);
  const { stores: { work }, runId } = request;
  const started = work.getRun(runId)!.updatedAt;
  for (let i = 1; i <= 125; i++) {
    work.renewRunLease({ runId, ownerId: 'driver', fencingToken: 1, renewedAt: started + i, leaseDurationMs: 30_000 });
  }
  expire();
  assert(!work.listAuditEvents(runId).some(event => event.eventType === 'work.execution_invoked'));
  assert.equal(await reconcile(request), 'recorded');
  assert.equal(await reconcile(request), 'existing');
  assert.equal(detail().measurements.length, 1);
});

for (const surface of ['DM', 'thread', 'Agent app thread']) {
  test('two observers keep one measurement and the original ' + surface + ' hold', async t => {
    const { request, expire, detail, snapshot, executionId, db } = await fixture(t, surface === 'DM', surface === 'Agent app thread');
    assert.equal(await reconcile(request), undefined);
    expire();
    const before = snapshot();
    const changes = () => Number(db.get('SELECT total_changes() AS n')!.n);
    const original = changes();
    assert.deepEqual((await Promise.all([reconcile(request), reconcile(request)])).sort(), ['existing', 'recorded']);
    assert.equal(changes() - original, 2);
    const { operation, measurements } = detail();
    assert.equal(operation.status, 'completed');
    assert.equal(measurements.length, 1);
    const row = measurements[0]!;
    assert.equal(row.estimateCompleteness, 'not_priced');
    assert.equal(row.billingRunId, request.runId);
    assert.equal(row.runExecutionId, executionId);
    assert.equal(row.providerRoute, 'antigravity');
    assert.equal(row.totalTokens, 11);
    assert.equal(row.cacheReadTokens, 2);
    assert.deepEqual(snapshot(), before);
  });
}

test('the original owner already finished recording a successful execution', async t => {
  const { request, expire, recorder, executionId, detail, db } = await fixture(t);
  request.stores.work.settleRunExecution({ executionId, fencingToken: 1, modelInvocationStatus: 'settled',
    outcome: 'succeeded', rawSettlementStatus: 'whole_turn_succeeded', finishedAt: Date.now() });
  await recorder.recordSuccess({ text: 'Tuesday.', requestedModel: antigravityModel, reportedUsage: counts,
    usageCompleteness: 'complete', returnedModel: { provider: 'google', id: antigravityModelId } });
  expire();
  const before = detail();
  const changes = db.get('SELECT total_changes()');
  assert.equal(await reconcile(request), 'existing');
  assert.deepEqual(detail(), before);
  assert.deepEqual(db.get('SELECT total_changes()'), changes);
});

test('a different original target, execution, member, profile, receipt or result cannot supply a report', async t => {
  const { request, expire, detail, grant, receipt, answer, selected } = await fixture(t);
  expire();
  const { binding, host } = request;
  const saved = await host.readSettlement(binding.target);
  assert(saved);
  for (const overrides of [
    { binding: { ...binding, target: { ...binding.target, digest: 'f'.repeat(64) } } },
    { binding: { ...binding, target: { ...binding.target, fence: 2 } } },
    { binding: { ...binding, receipt: { ...receipt, receiptId: 'another' } } },
    { binding: { ...binding, memoryEpoch: binding.memoryEpoch + 1 } },
    { read: async () => ({ ...selected, profileGeneration: 'two' }) },
    { host: { ...host, current: async () => ({ ...grant, actorId: 'another' }) } },
    { host: { ...host, readSettlement: async () => undefined } },
    { host: { ...host, readSettlement: async () => { throw new Error('unavailable'); } } },
    { host: { ...host, readSettlement: async () => ({ ...saved, answer: { ...answer, text: '' } }) } },
  ]) assert.equal(await reconcile({ ...request, ...overrides }), undefined);
  assert.equal(detail().operation.status, 'admitted');
  assert.equal(detail().measurements.length, 0);
});

for (const change of ['memory', 'agent', 'access', 'selection', 'elapsed', 'grant', 'stop', 'attempt', 'delivery', 'proposal'] as const) {
  test('withhold usage on a change during observation to ' + change, async t => {
    const { request, expire, selected, detail, agent, db } = await fixture(t);
    expire();
    const { stores, runId, host } = request;
    const { operation } = detail();
    let at = Date.now();
    let changed = false;
    const reading = host.readSettlement;
    request.now = () => at;
    host.readSettlement = async target => {
      const result = await reading(target);
      switch (change) {
        case 'memory': stores.memory.putAgentMemory({ agentId: agent.id, body: 'New', expectedRevision: 0 }); break;
        case 'agent': stores.config.updateAgent(agent.id, { name: 'Updated' }, agent.revision); break;
        case 'access': stores.identity.setMembershipAccessOverlay({
          membershipId: operation.requesterMembershipId!, organizationId: 'org_1', accessStatus: 'suspended',
        }); break;
        case 'selection': selected.selectionRevision = 'new'; break;
        case 'elapsed': at += 30_000; break;
        case 'grant': request.binding.receipt = { ...request.binding.receipt, receiptId: 'new' }; break;
        case 'stop': db.run("UPDATE turn_jobs SET stop_json = '{}' WHERE run_id = ?", runId); break;
        case 'attempt': db.run('UPDATE turn_jobs SET attempts = 2 WHERE run_id = ?', runId); break;
        case 'delivery': db.run('UPDATE turn_jobs SET delivered = 1 WHERE run_id = ?', runId); break;
        case 'proposal':
          db.run("UPDATE turn_jobs SET turn_json = json_set(turn_json, '$.managementProposalPending', 1) WHERE run_id = ?", runId);
          break;
      }
      changed = true;
      return result;
    };
    assert.equal(await reconcile(request), undefined);
    assert(changed);
    assert.equal(detail().measurements.length, 0);
  });
}

test('the local observation grant must still be valid at the actual insert', async t => {
  const { request, expire, detail } = await fixture(t);
  expire();
  let checks = 0;
  request.currentInTransaction = () => ++checks < 3;
  assert.equal(await reconcile(request), undefined);
  assert.equal(checks, 3);
  assert.equal(detail().measurements.length, 0);
});

for (const usage of [null, { ...counts, outputTokens: null },
  { inputTokens: null, outputTokens: null, totalTokens: null, cacheReadTokens: 2 }]) {
  test('preserve ' + (usage ? usage.inputTokens ? 'partial' : 'cache-only' : 'unreported') + ' counts', async t => {
    const { request, expire, detail, answer } = await fixture(t);
    expire();
    answer.usage = usage;
    assert.equal(await reconcile(request), 'recorded');
    const [row] = detail().measurements;
    assert.equal(row?.usageCompleteness, usage?.inputTokens ? 'partial' : 'not_reported');
    assert.equal(row?.totalTokens, usage?.totalTokens ?? null);
    assert.equal(row?.cacheReadTokens, usage?.cacheReadTokens ?? null);
    assert.equal(row?.outputTokens, null);
  });
}
