import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { IdentityStoreLogic } from '../src/identity/store.ts';
import { slackAgentThreadKey } from '../src/slack/thread-key.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import { workspaceTurnTarget } from '../src/slack/whole-turn-driver.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { workspaceTurnKeyFor, workspaceTurnRecovery } from '../src/slack/workspace-turn-host.ts';
import { prepareWorkspaceTurn } from '../src/slack/workspace-turn.ts';
import { reconcileWorkspaceTurnUsage as reconcile } from '../src/slack/workspace-turn-usage.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { InteractiveUsageRecorder } from '../src/usage/runtime-recorder.ts';
import { createWorkExecutionLifecycle } from '../src/work/executor.ts';
import { dmTurn } from './helpers/admission-fixture.ts';
import { EVERY_PROVIDER_FUNDED } from './helpers/platform-funding.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

async function heldChat(t: TestContext) {
  const db = openStateDb(':memory:');
  const tenancy = { installationId: 'installation_1', organizationId: 'org_1' };
  const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation', USAGE_RUNTIME_RECORDING: '1' }, tenancy);
  const forbidden = t.mock.fn(async () => assert.fail('Unexpected model or billing call'));
  configureInstallationAdmission(async () => 'admitted');
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, funding: async () => 'customer',
    admit: forbidden, charge: forbidden, postFee: forbidden, creditBack: forbidden, admitTask: forbidden,
  });
  t.after(() => {
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
    db.close();
    assert.equal(forbidden.mock.callCount(), 0);
  });
  const stores = buildTagStateStores(db, env, { gatewayLeaseOwner: 'fixture' });
  stores.installationBinding.bind(tenancy);
  const ports = localGatewayAppStores(stores);
  const { work, turnJobs } = stores;
  const workspaceId = 'T1', slackUserId = 'U2';
  // Provision the owner separately from the member who starts the conversation.
  const setup = new IdentityStoreLogic(attachStateDb(db), { installation: () => tenancy });
  await createSlackOwner(localGatewayAppStores({ ...stores, identity: setup }).identity, {
    organizationId: tenancy.organizationId, teamId: workspaceId, userId: 'U1',
  });
  const { membership } = stores.identity.provisionSlackMember({ slackTeamId: workspaceId, slackUserId }).resolution;
  assert.equal(membership.role, 'member');
  const agent = stores.config.createAgent({
    id: 'agent_reader', name: 'Reader', model: antigravityModel, instructions: 'Answer clearly.',
    creatorMembershipId: membership.id, editPolicy: 'creator_and_admins', lifecycle: 'active', enabled: true,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  const selected = {
    kind: 'subscription' as const, installationId: tenancy.installationId, workspaceId,
    profileRef: 'profile', profileGeneration: 'one', selectionRevision: 's1',
    runnerId: 'r1', policyRevision: 'p1', catalogRevision: 'c1',
  };
  const read = async () => structuredClone(selected);
  const chat = await stores.webChat();
  const person = { workspaceId, agentId: agent.id, membershipId: membership.id, slackUserId };
  const { channelId } = chat.open(person);
  const send = { clientMessageId: 'question', text: 'What day follows Monday?' };
  const authority = chat.authority(person);
  const prepared = await ports.slackState.admitWebTurn!({ kind: 'prepare', workspaceId, channelId, person, authority, ...send });
  assert(prepared.ok && prepared.kind === 'prepared');
  const turn = dmTurn(prepared.ts, send.text, {
    workspaceId, channelId, userId: slackUserId, actorMembershipId: membership.id, speaker: { kind: 'chickpea_as_agent' },
    sessionThreadTs: 'dm', contextMode: 'dm_history', eventId: `web:${channelId}:${send.clientMessageId}`,
  });
  const plain: ResolvedAssignment = {
    workspaceId, channelId, agentId: agent.id, agent, runtimeContract: 'chickpea-v1', model: antigravityModel,
    modelAttribution: { providerId: 'google', source: 'pinned' },
  };
  const assignment = { ...plain, workspaceTurnKey: workspaceTurnKeyFor(selected), modelUnavailable: true as const };
  const admission = prepareSlackShadowAdmission({
    turn, assignment, sourceVisibility: 'private', executionAuthority: 'legacy', admittedAt: Date.now(),
  });
  const runId = admission.run.id;
  const turnId = `msg:${channelId}:${turn.messageTs}`, evtKey = 'evt:' + turn.eventId;
  const saved = await ports.slackState.admitWebTurn!({
    kind: 'admit', authority, send, admission: {
      evtKey, msgKey: turnId, admission, threadKey: slackAgentThreadKey(turn, assignment),
      turnJob: { id: turnId, msgKey: turnId, evtKey, turn, assignment, runId, executionAuthority: 'legacy' },
    },
  });
  assert(saved.ok && saved.kind === 'admitted' && saved.stored && saved.result.claimed);
  turnJobs.recordAttempt(turnId, 1);
  const lifecycle = await createWorkExecutionLifecycle(ports.work, {
    runId, attemptNumber: 1, executorKind: 'agent', agentName: agent.id, canonicalModel: antigravityModel, routeEvidence: {},
  }, { mode: 'observe' });
  const { executionId, fencingToken: fence } = lifecycle;
  const message = await lifecycle.prepareExecution(send.text);
  assert(message);
  await new InteractiveUsageRecorder({
    turn, assignment, platformEnv: env, engine: 'antigravity', requestedModel: antigravityModel,
    operationId: turnId, executionId: `exec:${turnId}:antigravity`, runId, runExecutionId: executionId,
    billingRunId: () => runId, store: ports.usage,
  }).admit();
  const memoryEpoch = stores.memory.getAgentMemory(agent.id).revision + 1;
  const projection = await prepareWorkspaceTurn({ env, read, selected, turn, assignment: plain, memoryEpoch });
  const input = projection.input({ message, turnId, execution: { runId, executionId, fence } }, { tools: [] });
  const target = workspaceTurnTarget(input);
  const { fence: _, ...address } = target;
  const receipt = { ...address, receiptId: 'original' };
  assert(work.claimRunExecutionInvocation({ executionId, fencingToken: fence, invokedAt: Date.now() }, () => true));
  turnJobs.markRecoveryRequired(turnId, workspaceTurnRecovery);
  assert.equal(work.getRun(runId)?.executionAuthority, 'legacy');
  assert.equal(work.getRun(runId)?.status, 'executing');
  assert.equal(turnJobs.runnerView(turnId).status, 'recovery_required');

  const answer = { text: 'Tuesday.', returnedModel: null, usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } };
  const request: Parameters<typeof reconcile>[0] = {
    stores, env, runId, read, binding: { target, receipt, memoryEpoch, tools: [], uploads: [] },
    slack: createGatewaySlackTransport({
      workspaceId,
      async call(operation) {
        assert.equal(operation, 'users.info');
        return { user: { id: slackUserId, team_id: workspaceId } };
      },
    }),
    host: {
      current: async () => ({ target, route: input.route, actorId: membership.id, turnId, conversationKey: input.conversationKey }),
      readSettlement: async () => ({ kind: 'settled', receipt, answer }),
    },
    currentInTransaction: () => true,
  };
  const detail = () => stores.usage.getOperation(turnId)!;
  assert.equal(detail().operation.status, 'admitted');
  const snapshot = () => ({
    run: work.getRun(runId), execution: work.getRunExecution(executionId), job: turnJobs.runnerView(turnId),
    messages: chat.read({ workspaceId, channelId, viewerSlackUserId: slackUserId }),
  });
  const changes = () => Number(db.get('SELECT total_changes() AS n')!.n);
  return { request, detail, snapshot, changes, executionId, restart: () => chat.restart(workspaceId, channelId, slackUserId) };
}

test('a held Web Chat send records its original usage once and leaves legacy Work executing', async t => {
  const { request, detail, snapshot, changes, executionId } = await heldChat(t);
  const before = snapshot(), initial = changes();
  assert.equal(await reconcile(request), 'recorded');
  assert.equal(changes() - initial, 2);
  const saved = detail();
  assert.equal(saved.operation.status, 'completed');
  assert.equal(saved.measurements.length, 1);
  const row = saved.measurements[0]!;
  assert.equal(row.runExecutionId, executionId);
  assert.equal(row.billingRunId, request.runId);
  assert.equal(row.estimateCompleteness, 'not_priced');
  assert.equal(row.totalTokens, 11);
  assert.equal(await reconcile(request), 'existing');
  assert.equal(changes() - initial, 2);
  assert.deepEqual(detail(), saved);
  assert.deepEqual(snapshot(), before);
});

test('unavailable Slack membership or host authority prevents reading a held Web Chat result', async t => {
  const { request, detail, snapshot, changes } = await heldChat(t);
  const before = snapshot(), initial = changes();
  const read = t.mock.method(request.host, 'readSettlement');
  const slack = { ...request.slack!, lookupMember: async () => { throw new Error('Unavailable'); } };
  assert.equal(await reconcile({ ...request, slack }), undefined);
  assert.equal(await reconcile({ ...request, currentInTransaction: () => false }), undefined);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(changes(), initial);
  assert.deepEqual(snapshot(), before);
  assert.equal(detail().measurements.length, 0);
});

test('starting a new chat during observation withholds usage for the previous generation', async t => {
  const { request, detail, changes, restart } = await heldChat(t);
  const read = request.host.readSettlement;
  const before = detail();
  let afterRestart: number | undefined;
  request.host.readSettlement = async target => {
    const result = await read(target);
    const next = restart();
    if (next?.generation === 2) afterRestart = changes();
    return result;
  };
  assert.equal(await reconcile(request), undefined);
  assert.notEqual(afterRestart, undefined);
  assert.equal(changes(), afterRestart);
  assert.deepEqual(detail(), before);
});
