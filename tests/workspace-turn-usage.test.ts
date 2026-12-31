import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import type { WebClient } from '@slack/web-api';
import { configureHostedActivity, resetHostedActivityForTests } from '../src/config/hosted-activity.ts';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { TurnReads } from '../src/config/turn-read-batch.ts';
import { turnReads, withTurnReads } from '../src/config/turn-reads.ts';
import { antigravityModel, antigravityModelId } from '../src/config/whole-turn-selection.ts';
import { IdentityStoreLogic } from '../src/identity/store.ts';
import { agentMemoryPromptBlock } from '../src/memory/runtime.ts';
import { createMemoryScopeSlack, createMemoryScopeSlackFromWebClient } from '../src/memory/scope.ts';
import { sha256HexNode } from '../src/security/digest.ts';
import { agentAvatarUrl } from '../src/slack/agent-presence/avatar-assets.ts';
import { selectSlackPresentationOwner, slackSessionGenerationFromTimestamp } from '../src/slack/claim-store.ts';
import { assembleRetainedSlackContext, recordAcceptedSlackHumanMessage } from '../src/slack/public-context.ts';
import type { SlackPresentationMutation } from '../src/slack/run-presentations.ts';
import { slackContextSinceWatermark } from '../src/slack/thread-continuity.ts';
import { slackAgentThreadKey, slackConversationKind } from '../src/slack/thread-key.ts';
import { slackClientMessageId } from '../src/slack/transport/message-id.ts';
import { assembleSlackPrompt, promptMemoryText } from '../src/slack/web-client-context.ts';
import { workspaceTurnTarget, type WholeTurnAnswer } from '../src/slack/whole-turn-driver.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { claimWorkspaceInvocation } from '../src/slack/workspace-invocation.ts';
import { prepareWorkspaceReadContext } from '../src/slack/workspace-read-context.ts';
import { recoverHeldWorkspaceTurn as recover, type WorkspaceRecoverySubject } from '../src/slack/workspace-recovery.ts';
import { publishHeldWorkspaceSlackReply as publish } from '../src/slack/workspace-slack-reply.ts';
import { configureWorkspaceTurnHost, workspaceTurnKeyFor, workspaceTurnRecovery } from '../src/slack/workspace-turn-host.ts';
import type { WorkspaceTurnHost } from '../src/slack/workspace-turn-runtime.ts';
import { prepareWorkspaceTurn } from '../src/slack/workspace-turn.ts';
import { observeHeldWorkspaceTurn, reconcileWorkspaceTurnUsage as reconcile } from '../src/slack/workspace-turn-usage.ts';
import { NodeStateDb, openStateDb } from '../src/state/node-state-db.ts';
import { stateStoreHostFunctions } from '../src/state/state-store-host.ts';
import { createWorkspaceTurnRecovery } from '../src/state/workspace-turn-recovery.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { InteractiveUsageRecorder } from '../src/usage/runtime-recorder.ts';
import { shadowRunExecutionId } from '../src/work/lifecycle.ts';
import { opaqueId } from '../src/work/opaque-id.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const counts = { inputTokens: 8, outputTokens: 3, totalTokens: 11, cacheReadTokens: 2, cacheWriteTokens: 0 };
type Observation = Parameters<typeof reconcile>[0];

const origin = 'https://chickpea.example.invalid';
const savedNote = 'Write weekday names in full.';
type MemoryPrompt = 'current' | 'stale' | 'since cleared' | 'missing' | 'quoted' | 'duplicate' | 'other actor' | 'other message' | 'cleared';

async function fixture(
  t: TestContext, direct: boolean | 'mpim' = false, ownBot = false, withReply = false, prompt?: MemoryPrompt,
  channelCase?: 'private' | 'thread guest' | 'no revision', executionAuthority: 'ledger' | 'legacy' = 'ledger',
  invocation: 'ready' | 'invoked' = 'invoked', storage?: FakeObjectStorage,
) {
  const db = storage ? new NodeStateDb(storage.database) : openStateDb(':memory:');
  const tenancy = { installationId: 'installation_1', organizationId: 'org_1' };
  const env = scopeInstallationEnv({
    CHICKPEA_TENANCY: 'installation', DO_NOT_TRACK: '1', ...(withReply && { SLACK_TAG_PUBLIC_URL: origin }),
  }, tenancy);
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
  let agent = config.createAgent({
    id: 'agent_reader', name: 'Reader', model: antigravityModel, instructions: 'Answer clearly.',
    creatorMembershipId: owner.membership.id, lifecycle: 'active', enabled: true,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  if (withReply) {
    const installed = config.ensureWorkspaceInstallation({
      workspaceId, teamId: workspaceId, appId: 'AMAIN', botUserId: 'UBOT', transportMode: 'direct',
    });
    config.updateWorkspaceInstallation(workspaceId, { health: 'healthy' }, installed.revision);
    // A live Agent app can still be represented by Chickpea in the main DM.
    const installedAt = Date.now() - 120_000;
    agent = config.updateAgent(agent.id, {
      slackPresence: {
        kind: 'agent_app', requestedHandle: 'reader', normalizedHandle: 'reader',
        desiredState: 'active', health: 'healthy', avatar: agent.slackPresence!.avatar,
        app: { state: 'active', at: installedAt, installedAt, installedBy: 'U1',
          app: { appId: 'A0AGENT1', clientId: '1.client' }, icon: 'agent_avatar', botUserId: 'UAGENT' },
      },
    }, agent.revision);
    if (!direct) {
      config.putChannel({ workspaceId, channelId: 'C1', label: 'team', lifecycle: 'active' }, 0);
      config.putAgentChannelGrant({
        workspaceId, channelId: 'C1', agentId: agent.id, status: 'active',
        createdByMembershipId: owner.membership.id, channelLabel: 'team', channelIsPrivate: channelCase === 'private',
      }, 0);
    }
  }
  const selected = {
    kind: 'subscription' as const, installationId: tenancy.installationId, workspaceId,
    profileRef: 'profile', profileGeneration: 'one', selectionRevision: 's1',
    runnerId: 'r1', policyRevision: 'p1', catalogRevision: 'c1',
  };
  const read = async () => structuredClone(selected);
  const job = turnJob('original', executionAuthority);
  const { turn, assignment } = job;
  const at = Date.now() - 90_000;
  const channelId = direct === 'mpim' ? 'G1' : direct ? 'D1' : 'C1';
  Object.assign(turn, {
    workspaceId, channelId, userId, actorMembershipId: membership.id,
    speaker: ownBot ? { kind: 'own_bot', botUserId: 'UAGENT' } : { kind: 'chickpea_as_agent' },
    messageTs: Math.floor(at / 1000) + '.000000', threadTs: (Math.floor(at / 1000) - 1) + '.000000',
    ...(withReply && ownBot && { interactionIntent: {
      disposition: 'work', reason: 'substantive_request', checklist: ['Check details', 'Summarize'],
    } }),
    ...(direct ? {
      channelType: direct === 'mpim' ? 'mpim' : 'im', source: 'dm_message', contextMode: 'dm_history', sessionThreadTs: 'dm',
    } : { channelType: 'channel' }),
  });
  Object.assign(assignment, {
    workspaceId, channelId, agentId: agent.id, agent, runtimeContract: 'chickpea-v1', model: antigravityModel,
    modelAttribution: { providerId: 'google', source: 'pinned' },
    ...(withReply && !direct && channelCase !== 'no revision' && { channelRevision: config.getChannel(workspaceId, channelId)!.revision }),
    ...(channelCase === 'thread guest' && { threadGuest: true }),
  });
  if (invocation === 'ready' || prompt) {
    turn.text = 'What day follows Monday?';
    if (direct === true && ownBot) assignment.inAgentAppDm = true;
  }
  if (invocation === 'ready' && direct === true) turn.threadTs = turn.messageTs;
  if (prompt) {
    stores.memory.putAgentMemory({ agentId: agent.id, body: prompt === 'cleared' || prompt === 'since cleared' ? '' : savedNote, expectedRevision: 0 });
    if (prompt === 'quoted' || prompt === 'duplicate') turn.text += '\n' + promptMemoryText(agentMemoryPromptBlock(savedNote)!);
  }
  const memory = stores.memory.getAgentMemory(agent.id);
  const memoryEpoch = memory.revision + 1;
  const prepared = await prepareWorkspaceTurn({ env, read, selected, turn, assignment, memoryEpoch });
  assignment.workspaceTurnKey = workspaceTurnKeyFor(selected);
  assignment.modelUnavailable = true;
  job.evtKey = 'evt:' + turn.eventId;
  job.id = job.msgKey = 'msg:' + channelId + ':' + turn.messageTs;
  const sourceVisibility = direct || channelCase === 'private' ? 'private' : 'public';
  const admission = prepareSlackShadowAdmission({
    turn, assignment, sourceVisibility, admittedAt: at, executionAuthority,
  });
  const runId = job.runId = admission.run.id;
  if (withReply) {
    admitVisible(stores, job, admission, tenancy.installationId);
  } else {
    work.admitShadowRun(admission);
    assert(db.transaction(() => turnJobs.enqueueInTransaction(job)));
  }
  const claim = (claimedAt: number) => work.claimNextInteractiveRun({
    ownerId: 'driver', authorityEpoch: 1, claimedAt, leaseDurationMs: 60_000,
  });
  if (executionAuthority === 'ledger') assert.equal(claim(at)?.run.id, runId);
  else {
    assert(turnJobs.assignRunner(job.id));
    turnJobs.confirmRunner(job.id);
  }
  turnJobs.recordAttempt(job.id, 1);
  // Freeze this exact input in Work and in the original launch target, even
  // when simulating an older prompt restored beside a newer memory epoch.
  const memoryBlock = agentMemoryPromptBlock(prompt === 'stale' || prompt === 'since cleared' ? 'Use short weekday names.' : memory.body);
  const message = prompt ? assembleSlackPrompt({
    ...turn, ...(prompt === 'other actor' && { userId: 'U3' }), ...(prompt === 'other message' && { messageTs: turn.threadTs }),
  }, { mode: turn.contextMode, messages: [], truncated: false, degradations: [] }, {
    ...(memoryBlock && prompt !== 'missing' && prompt !== 'quoted' && { memoryBlock }),
    memorySelected: prompt !== 'quoted' && prompt !== 'cleared', wholeTurn: true, currentRequestPolicyVersion: 2,
    slackApp: { botUserId: ownBot ? 'UAGENT' : 'UBOT' },
  }) : 'What day follows Monday?';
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
  if (invocation === 'invoked') {
    assert(work.claimRunExecutionInvocation({ executionId, fencingToken: 1, invokedAt: at }, () => true));
  }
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
  return { request, expire, grant, receipt, answer, selected, detail, snapshot, recorder, executionId, agent, db, job };
}

type InvocationOwner = Parameters<typeof claimWorkspaceInvocation>[0];

async function readySlack(t: TestContext, direct = false, ownBot = false, commit = () => true, prompt?: MemoryPrompt, storage?: FakeObjectStorage) {
  const w = await fixture(t, direct, ownBot, true, prompt, undefined, 'legacy', 'ready', storage);
  const { db, executionId, job, request: { env, stores, read, runId, binding } } = w;
  const { work, turnJobs } = stores;
  await recordAcceptedSlackHumanMessage(stores.config, job.turn, job.assignment);
  const pending = turnJobs.runnerView(job.id);
  assert(pending.status === 'pending' && pending.executor === 'runner' && pending.job?.attempts === 1);
  assert.equal(work.getRunExecution(executionId)?.modelInvocationStatus, 'ready');
  const invocations = () => work.listAuditEvents(runId).filter(row => row.eventType === 'work.execution_invoked');
  assert.equal(invocations().length, 0);
  const mark = t.mock.method(work, 'markRunExecutionInvoked', () => assert.fail('Unexpected generic invocation'));
  t.after(() => assert.equal(mark.mock.callCount(), 0));

  // A receipt row stands in for the owner's prepared launch write on this
  // installation. It must commit or roll back with the Work transition.
  db.exec('CREATE TEMP TABLE launch (receipt TEXT NOT NULL)');
  const receipts = () => db.all('SELECT receipt FROM launch').map(row => row.receipt);
  const command = {
    installationId: w.selected.installationId, runId, executionId, fence: 1 as const,
    targetDigest: binding.target.digest, receiptId: crypto.randomUUID(),
  };
  const opened: unknown[] = [];
  const commits: unknown[] = [];
  const owner: InvocationOwner = {
    env, stores, read, ownerCurrent: () => true,
    async open(subject) {
      opened.push(subject);
      return {
        target: binding.target, memoryEpoch: binding.memoryEpoch, tools: [], uploads: [], deadline: Date.now() + 10_000,
        currentInTransaction: () => true,
        commitInTransaction() {
          const status = work.getRunExecution(executionId)?.modelInvocationStatus;
          const audits = invocations().length;
          const { changes } = db.run('INSERT INTO launch VALUES (?)', subject.receiptId);
          commits.push({ status, audits, changes });
          return commit();
        },
      };
    },
  };
  return { ...w, owner, command, opened, commits, receipts, invocations };
}

async function scopedSlack(t: TestContext) {
  const storage = new FakeObjectStorage();
  const w = await readySlack(t, false, false, undefined, undefined, storage);
  const { env, stores, runId, read } = w.request;
  const active = { stores, available: true };
  const retained: Promise<unknown>[] = [];
  const state = createWorkspaceTurnRecovery(() => active.stores, task => { retained.push(task); });
  const unexpected = (): never => assert.fail('Unexpected runner operation');
  const host: WorkspaceTurnHost = {
    read, catalog: unexpected, connect: unexpected, invocation: () => w.owner, recovery: () => undefined,
  };
  configureWorkspaceTurnHost(host);
  t.after(() => configureWorkspaceTurnHost(undefined));
  const begin = (signal = AbortSignal.timeout(10_000)) => state.begin(env, runId, w.job.id, signal, () => active.available);
  return { ...w, state, active, host, env, stores, runId, retained, begin, storage };
}

test('the installation holds one original runner through claim and excludes only its own recovery', async t => {
  const w = await scopedSlack(t);
  const { state, env, runId } = w;
  const opening = w.begin();
  assert(state.pending());
  assert.equal(await w.begin(), undefined);
  const scope = await opening;
  assert(scope && scope.ownerCurrent());
  assert.equal(scope.env, env);
  assert.equal(scope.stores, w.stores);
  assert.equal(scope.runId, runId);
  assert.equal(scope.turnId, w.job.id);
  const reader = await prepareWorkspaceReadContext(scope);
  assert(reader && !await reader.invoked());
  assert.deepEqual(w.opened, []);
  assert.equal(await state.recover(env, runId), false);
  assert.equal(w.retained.length, 0);
  await state.recover(env, 'run_' + 'a'.repeat(40));
  assert.equal(w.retained.length, 1);
  assert(await state.claim(env, w.command, () => true));
  assert(state.pending() && await reader.invoked());
  assert.deepEqual(w.receipts(), [w.command.receiptId]);
  scope[Symbol.dispose]();
  assert(!state.pending() && !scope.ownerCurrent() && !await reader.current());
  await state.recover(env, runId);
  assert.equal(w.retained.length, 2);
});

test('a returned scope keeps its fence until disposal, even when aborted', async t => {
  const w = await scopedSlack(t);
  const controller = new AbortController();
  const first = await w.begin(controller.signal);
  assert(first && w.state.pending());
  controller.abort();
  assert(!first.ownerCurrent() && w.state.pending());
  assert.equal(await w.begin(), undefined);
  first[Symbol.dispose]();
  const next = await w.begin();
  assert(next);
  first[Symbol.dispose]();
  assert(next.ownerCurrent() && w.state.pending());
  next[Symbol.dispose]();
  assert(!w.state.pending());
  assert.deepEqual(w.opened, []);
});

test('after claim, a draining writer still blocks restore and same-run recovery on abort', async t => {
  const w = await scopedSlack(t);
  const { env, state, storage, runId } = w;
  const host = stateStoreHostFunctions({
    env, storage, restoreContext: storage.restoreContext, workspaceRecovery: state,
    stores: () => w.stores, onErased: () => assert.fail(),
  });
  const controller = new AbortController();
  const scope = await w.begin(controller.signal);
  assert(scope && await state.claim(env, w.command, () => true));
  controller.abort();
  assert(!scope.ownerCurrent() && state.pending());
  const installationId = w.selected.installationId;
  await assert.rejects(host.chickpeaHostRestoreBookmarks({ installationId, timestamp: Date.now() - 1000 }), {
    code: 'restore_object_busy', message: 'The state store is still processing a workspace turn.',
  });
  assert.deepEqual(storage.bookmarkCalls, []);
  assert.equal(await host.chickpeaHostRecoverWorkspaceTurn({ installationId, runId }), false);
  assert.equal(w.retained.length, 0);
  scope[Symbol.dispose]();
  assert(!state.pending());
  await host.chickpeaHostRecoverWorkspaceTurn({ installationId, runId });
  assert.equal(w.retained.length, 1);
  assert.deepEqual(w.receipts(), [w.command.receiptId]);
});

test('an aborted open cannot release the next owner when its import finishes', async t => {
  const w = await scopedSlack(t);
  const controller = new AbortController();
  const first = w.begin(controller.signal);
  controller.abort();
  const next = w.begin();
  assert.equal(await first, undefined);
  const scope = await next;
  assert(scope && scope.ownerCurrent() && w.state.pending());
  assert.equal(await w.begin(), undefined);
  scope[Symbol.dispose]();
  assert(!w.state.pending());
});

test('an installation scope checks the stored binding even when the store has cached it', async t => {
  const w = await scopedSlack(t);
  const binding = w.stores.installationBinding;
  assert.equal(binding.get()?.installationId, 'installation_1');
  w.db.run("UPDATE installation_binding SET installation_id = 'installation_2'");
  assert.equal(binding.get()?.installationId, 'installation_1');
  assert.equal(await w.begin(), undefined);
  assert(!w.state.pending());
});

for (const change of ['host re-registration', 'store replacement', 'pending restore']) {
  test('the installation reader loses its original scope on ' + change, async t => {
    const w = await scopedSlack(t);
    const scope = await w.begin();
    assert(scope && scope.ownerCurrent());
    if (change === 'host re-registration') configureWorkspaceTurnHost(w.host);
    if (change === 'store replacement') w.active.stores = { ...w.stores };
    if (change === 'pending restore') w.active.available = false;
    assert(!scope.ownerCurrent());
    w.active.available = true;
    w.active.stores = w.stores;
    assert(!scope.ownerCurrent() && w.state.pending());
    assert.equal(await w.begin(), undefined);
    assert.equal(await prepareWorkspaceReadContext(scope), undefined);
    scope[Symbol.dispose]();
    assert(!w.state.pending());
    assert.deepEqual(w.opened, []);
  });
}

test('an installation scope requires the original pending runner, binding and invocation factory', async t => {
  const w = await scopedSlack(t);
  const wrong = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'installation_2' });
  const signal = AbortSignal.timeout(10_000);
  assert.equal(await w.state.begin(wrong, w.runId, w.job.id, signal, () => true), undefined);
  assert.equal(await w.state.begin(w.env, w.runId, 'other', signal, () => true), undefined);
  assert.equal(await w.begin(AbortSignal.abort()), undefined);
  const { read, catalog, connect } = w.host;
  configureWorkspaceTurnHost({ read, catalog, connect });
  assert.equal(await w.begin(), undefined);
  configureWorkspaceTurnHost(w.host);
  w.stores.turnJobs.markRecoveryRequired(w.job.id, workspaceTurnRecovery);
  assert.equal(await w.begin(), undefined);
  assert(!w.state.pending());
  assert.deepEqual(w.opened, []);
});

for (const prompt of ['current', 'cleared', 'stale', 'since cleared', 'missing', 'quoted', 'duplicate', 'other actor', 'other message'] as const) {
  test('an original workspace invocation checks the prepared memory selection / ' + prompt, async t => {
    const w = await readySlack(t, false, true, undefined, prompt);
    const allowed = prompt === 'current' || prompt === 'cleared';
    assert.equal(await claimWorkspaceInvocation(w.owner, w.command), allowed);
    assert.deepEqual(w.receipts(), allowed ? [w.command.receiptId] : []);
    assert.equal(w.invocations().length, Number(allowed));
    assert.equal(w.snapshot().executions[0]?.modelInvocationStatus, allowed ? 'invoked' : 'ready');
  });
}

for (const own of [false, true]) for (const direct of [false, true]) {
  const place = (own ? 'Agent app' : 'main app') + (direct ? ' DM' : ' channel');
  test('the installation keeps the original read context across one invocation in the ' + place, async t => {
    const w = await readySlack(t, direct, own);
    const { runId, executionId, fence } = w.command;
    const request = { ...w.owner, runId, turnId: w.job.id };
    const changes = () => w.db.get('SELECT total_changes() AS n')!.n;
    const before = changes();
    const context = await prepareWorkspaceReadContext(request);
    assert(context && await context.current());
    assert.equal(await context.invoked(), false);
    assert.deepEqual(context.turn.speaker, w.job.turn.speaker);
    assert.deepEqual(context.route, w.grant.route);
    assert.deepEqual(context.execution, { runId, executionId, fence });
    assert.deepEqual(workspaceTurnTarget({
      route: context.route, execution: context.execution, turnId: context.turnId,
      requestedModel: antigravityModel, conversationKey: w.grant.conversationKey, message: context.messageFor([]),
    }), w.grant.target);
    const { tools } = context.slackReaders({ authorized: async () => assert.fail(), execute: async () => assert.fail() });
    assert.deepEqual(tools.map(tool => tool.name), ['read_slack_thread', 'read_slack_channel', 'lookup_slack_user']);
    assert.match(context.messageFor(tools), /read_slack_thread/);
    assert.equal(changes(), before);
    assert.deepEqual(w.opened, []);

    assert(await claimWorkspaceInvocation(w.owner, w.command));
    const claimed = changes();
    assert(await context.current() && await context.invoked());
    assert.throws(() => context.messageFor(tools));
    assert.equal(await prepareWorkspaceReadContext(request), undefined);
    assert.equal(changes(), claimed);
    assert.deepEqual(w.receipts(), [w.command.receiptId]);
    assert.equal(w.invocations().length, 1);

    w.owner.stores.identity.setMembershipAccessOverlay({
      membershipId: w.job.turn.actorMembershipId!, organizationId: 'org_1', accessStatus: 'suspended',
    });
    assert.equal(await context.current(), false);
    assert.equal(await context.invoked(), false);
    assert.equal(w.detail().measurements.length, 0);
  });

  test('two runners can claim only one workspace invocation in the ' + place, async t => {
    const w = await readySlack(t, direct, own);
    const before = w.snapshot();
    const usage = w.detail();
    const contenders = [w.command, { ...w.command, receiptId: crypto.randomUUID() }];
    const results = await Promise.all(contenders.map(command => claimWorkspaceInvocation(w.owner, command)));
    assert.deepEqual([...results].sort(), [false, true]);
    const winner = contenders[results.indexOf(true)]!;
    assert(w.opened.some(subject => same(subject, winner)));
    for (const subject of w.opened) {
      assert(Object.isFrozen(subject) && contenders.some(command => same(subject, command)));
    }
    assert.deepEqual(w.commits, [{ status: 'invoked', audits: 1, changes: 1 }]);
    assert.deepEqual(w.receipts(), [winner.receiptId]);
    assert.equal(w.invocations().length, 1);
    const after = w.snapshot();
    assert.deepEqual(after.job, before.job);
    assert.deepEqual(after.executions, [{ ...before.executions[0], modelInvocationStatus: 'invoked' }]);
    assert.equal(after.run?.deliveryStatus, 'not_ready');
    assert.deepEqual(w.detail(), usage);
  });
}

test('the installation refuses the wrong job, missing upload context and a changed original Slack turn', async t => {
  const w = await readySlack(t);
  const request = { ...w.owner, runId: w.command.runId, turnId: w.job.id };
  assert.equal(await prepareWorkspaceReadContext({ ...request, turnId: 'another' }), undefined);
  const context = await prepareWorkspaceReadContext(request);
  assert(context);
  assert.throws(() => context.messageFor([{ name: 'read_slack_file', description: 'Read file', inputSchema: {} }]));
  assert.equal(w.db.run("UPDATE turn_jobs SET turn_json = json_set(turn_json, '$.text', 'Changed') WHERE id = ?",
    w.job.id).changes, 1);
  assert.equal(await context.current(), false);
  assert.throws(() => context.messageFor([]));
  assert.equal(await prepareWorkspaceReadContext(request), undefined);
  assert.deepEqual(w.opened, []);
});

for (const [source, files] of [
  ['uploaded file', { attachments: [{ fileId: 'F0REPORT1' }], attachmentIntake: { status: 'ok', count: 1 } }],
  ['file reference alone', { attachments: [{ fileId: 'F0REPORT1' }] }],
  ['rejected upload', { attachmentIntake: { status: 'invalid_metadata', count: 1 } }],
] as const) {
  test('a ready reader cannot omit the original ' + source + ' from a tool-free launch', async t => {
    const w = await readySlack(t);
    assert.equal(w.db.run('UPDATE turn_jobs SET turn_json = json_patch(turn_json, ?) WHERE id = ?',
      JSON.stringify(files), w.job.id).changes, 1);
    const context = await prepareWorkspaceReadContext({ ...w.owner, runId: w.command.runId, turnId: w.job.id });
    assert(context && await context.current());
    assert.throws(() => context.messageFor([]));
    assert.deepEqual(w.opened, []);
  });
}

test('the installation checks the subscription outside the runner’s turn reads on preparation and reuse', async t => {
  const w = await readySlack(t);
  const batch = new TurnReads(Promise.resolve(undefined));
  await withTurnReads(batch, async () => {
    let reads = 0;
    const context = await prepareWorkspaceReadContext({
      ...w.owner, runId: w.command.runId, turnId: w.job.id,
      async read(scope) {
        assert.equal(turnReads(), undefined);
        reads++;
        return w.owner.read(scope);
      },
    });
    assert(context && reads > 0);
    assert.equal(turnReads(), batch);
    const before = reads;
    assert(await context.current());
    assert(reads > before);
    assert.equal(turnReads(), batch);
  });
});

for (const change of ['subscription', 'recovery hold', 'memory', 'reader projection']) {
  test('a live installation reader refuses a changed ' + change, async t => {
    const w = await readySlack(t);
    const request = { ...w.owner, runId: w.command.runId, turnId: w.job.id };
    const context = await prepareWorkspaceReadContext(request);
    assert(context && await claimWorkspaceInvocation(w.owner, w.command));
    assert(await context.invoked());
    if (change === 'subscription') w.selected.selectionRevision = 'replacement';
    if (change === 'recovery hold') request.stores.turnJobs.markRecoveryRequired(w.job.id, workspaceTurnRecovery);
    if (change === 'memory') {
      const memory = request.stores.memory.getAgentMemory(w.agent.id);
      request.stores.memory.putAgentMemory({ agentId: w.agent.id, body: 'Prefer short answers.', expectedRevision: memory.revision });
    }
    if (change === 'reader projection') context.turn.text = 'Another question';
    assert.equal(await context.invoked(), false);
    assert.equal(await context.current(), false);
    assert.equal(w.invocations().length, 1);
    assert.equal(w.detail().measurements.length, 0);
  });
}

test('losing the installation owner during Slack selection prevents opening any reader', async t => {
  const w = await readySlack(t, true, true);
  let current = true;
  const before = w.snapshot();
  const context = await prepareWorkspaceReadContext({
    ...w.owner, runId: w.command.runId, turnId: w.job.id, ownerCurrent: () => current,
    async read(scope) {
      const selection = await w.owner.read(scope);
      current = false;
      return selection;
    },
  });
  assert(!current);
  assert.equal(context, undefined);
  assert.deepEqual(w.snapshot(), before);
});

test('an earlier pending job in the same thread prevents reader preparation', async t => {
  const w = await readySlack(t);
  const { turnJobs } = w.owner.stores;
  const earlier = turnJob('earlier');
  earlier.assignment = w.job.assignment;
  earlier.turn = { ...w.job.turn, eventId: 'earlier', messageTs: w.job.turn.threadTs };
  assert(w.db.transaction(() => turnJobs.enqueueInTransaction(earlier)));
  w.db.run('UPDATE turn_jobs SET enqueued_at = (SELECT enqueued_at - 1 FROM turn_jobs WHERE id = ?) WHERE id = ?',
    w.job.id, earlier.id);
  assert(turnJobs.queuedBehind(w.job.id));
  const request = { ...w.owner, runId: w.command.runId, turnId: w.job.id };
  assert.equal(await prepareWorkspaceReadContext(request), undefined);
  assert.deepEqual(w.opened, []);
});

for (const folded of [false, true]) {
  test('only a follow-up folded into the prepared request invalidates its launch / folded ' + folded, async t => {
    const w = await readySlack(t);
    const { turnJobs } = w.request.stores;
    const context = await prepareWorkspaceReadContext({ ...w.owner, runId: w.command.runId, turnId: w.job.id });
    assert(context);
    const later = turnJob('later');
    later.assignment = w.job.assignment;
    later.turn = { ...w.job.turn, eventId: 'later', messageTs: w.job.turn.messageTs.slice(0, -1) + '1' };
    assert(w.db.transaction(() => turnJobs.enqueueInTransaction(later)));
    assert(turnJobs.queuedBehind(later.id));
    if (folded) {
      w.db.run('UPDATE turn_jobs SET fold_json = ? WHERE id = ?', JSON.stringify({ headId: w.job.id }), later.id);
    }
    assert.equal(await context.current(), !folded);
    assert.equal(await claimWorkspaceInvocation(w.owner, w.command), !folded);
    assert.equal(await context.invoked(), !folded);
    assert.equal(w.receipts().length, Number(!folded));
    assert.equal(w.invocations().length, Number(!folded));
    assert.equal(w.detail().measurements.length, 0);
  });
}

for (const failure of ['refusal', 'exception'] as const) {
  test('a launch write ' + failure + ' rolls back its receipt, invocation and audit', async t => {
    const w = await readySlack(t, false, true, () => {
      if (failure === 'exception') throw new Error('Launch write failed');
      return false;
    });
    const before = w.snapshot();
    const usage = w.detail();
    assert.equal(await claimWorkspaceInvocation(w.owner, w.command), false);
    assert.deepEqual(w.commits, [{ status: 'invoked', audits: 1, changes: 1 }]);
    assert.deepEqual(w.receipts(), []);
    assert.deepEqual(w.snapshot(), before);
    assert.deepEqual(w.detail(), usage);
  });
}

test('losing the workspace invocation commit response gives no launch confirmation', async t => {
  const w = await readySlack(t);
  const transaction: typeof w.db.transaction = w.db.transaction.bind(w.db);
  let lost = false;
  w.db.transaction = <T>(fn: () => T): T => {
    const result = transaction(fn);
    if (!lost && w.receipts().length) {
      lost = true;
      throw new Error('Commit response lost');
    }
    return result;
  };
  assert.equal(await claimWorkspaceInvocation(w.owner, w.command), false);
  assert(lost);
  assert.deepEqual(w.receipts(), [w.command.receiptId]);
  assert.equal(w.invocations().length, 1);
  assert.equal(w.detail().measurements.length, 0);
});

for (const change of ['registration', 'membership', 'Work authority', 'runner handoff', 'Stop', 'memory', 'app health'] as const) {
  test('a change in ' + change + ' while opening the launch grant prevents invocation', async t => {
    const w = await readySlack(t);
    const { stores, runId } = w.request;
    const before = w.detail();
    let changed = false;
    const result = await claimWorkspaceInvocation({
      ...w.owner,
      ownerCurrent: () => change !== 'registration' || !changed,
      async open(subject) {
        const grant = await w.owner.open(subject);
        switch (change) {
          case 'registration': break;
          case 'membership': stores.identity.setMembershipAccessOverlay({
            membershipId: w.job.turn.actorMembershipId!, organizationId: 'org_1', accessStatus: 'suspended',
          }); break;
          case 'Work authority': w.db.run("UPDATE runs SET execution_authority = 'ledger' WHERE id = ?", runId); break;
          case 'runner handoff': w.db.run("UPDATE turn_jobs SET executor = 'handoff' WHERE run_id = ?", runId); break;
          case 'Stop': w.db.run("UPDATE turn_jobs SET stop_json = '{}' WHERE run_id = ?", runId); break;
          case 'memory': stores.memory.putAgentMemory({ agentId: w.agent.id, body: 'New', expectedRevision: 0 }); break;
          case 'app health': {
            const { workspaceId } = w.job.turn;
            const app = stores.config.getWorkspaceInstallation(workspaceId)!;
            stores.config.updateWorkspaceInstallation(workspaceId, { health: 'needs_attention' }, app.revision);
            break;
          }
        }
        changed = true;
        return grant;
      },
    }, w.command);
    assert(changed);
    assert.equal(result, false);
    assert.deepEqual(w.commits, []);
    assert.equal(stores.work.getRunExecution(w.executionId)?.modelInvocationStatus, 'ready');
    assert.equal(w.invocations().length, 0);
    assert.deepEqual(w.detail(), before);
  });
}

for (const failure of ['expired', 'different target', 'withdrawn'] as const) {
  test('a workspace invocation requires the original live grant / ' + failure, async t => {
    const w = await readySlack(t, true, true);
    const before = w.snapshot();
    const result = await claimWorkspaceInvocation({
      ...w.owner,
      async open(subject) {
        const grant = await w.owner.open(subject);
        if (!grant) return;
        if (failure === 'expired') return { ...grant, deadline: Date.now() - 1 };
        if (failure === 'different target') return { ...grant, target: { ...grant.target, key: 'another' } };
        return { ...grant, currentInTransaction: () => false };
      },
    }, w.command);
    assert.equal(w.opened.length, 1);
    assert.equal(result, false);
    assert.deepEqual(w.commits, []);
    assert.deepEqual(w.snapshot(), before);
  });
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

function admitVisible(
  stores: Observation['stores'], job: ReturnType<typeof turnJob>,
  admission: ReturnType<typeof prepareSlackShadowAdmission>, installationId: string,
) {
  const { turn, assignment, id, evtKey, msgKey } = job;
  const { workspaceId, channelId, messageTs, threadTs, userId, speaker } = turn;
  const { agent } = assignment;
  const { slack, work, turnJobs, presentations, config } = stores;
  const runId = admission.run.id;
  const threadKey = slackAgentThreadKey(turn, assignment);
  const installation = config.getWorkspaceInstallation(workspaceId);
  assert(installation && speaker && agent.slackPresence);
  const owner = selectSlackPresentationOwner({
    agentId: agent.id, agentName: agent.name, speaker, slackPresence: agent.slackPresence,
    installationHealth: installation.health, conversationKind: slackConversationKind(turn),
    avatarUrl: agentAvatarUrl(origin, agent.id, agent.slackPresence.avatar.revision, installationId),
  });
  const sessionGeneration = slackSessionGenerationFromTimestamp(messageTs);
  const activity = opaqueId('activity', runId + ':' + id + ':1');
  const result = slack.admitCanonical({
    evtKey, msgKey, admission, threadKey, turnJob: job,
    presentation: {
      ...(turn.interactionIntent?.disposition === 'work' && { taskLabels: turn.interactionIntent.checklist }),
      schemaVersion: 3, sessionGeneration, owner, root: { workspaceId, channelId, threadTs, requesterUserId: userId },
      currentActivity: {
        kind: 'preparing', action: 'Thinking', object: 'the request', family: 'unknown', phase: 'thinking',
        generation: sessionGeneration, sequence: 1, operation: { operationId: activity, certainty: 'pending' },
      },
    },
  }, work, turnJobs, presentations);
  assert(result.claimed);
  slack.setActiveWork(threadKey, id, true);
  if (!turn.interactionIntent && turn.channelType !== 'im') {
    turnJobs.recordInteractionIntent(id, { disposition: 'reply', reason: 'classifier_fallback' });
  }
  turnJobs.recordSlackInteractionProgress(id, {
    acknowledgment: { channelId, messageTs, name: 'eyes', created: true, cleanup: 'pending' },
  });
  function move(mutation: SlackPresentationMutation) {
    const current = presentations.get(runId);
    assert(current?.schemaVersion === 3);
    assert.equal(presentations.transition({
      runId, mutation, workBindingGeneration: current.workBindingGeneration, runFencingToken: current.runFencingToken,
      expectedProjectionVersion: current.projectionVersion, expectedStreamState: current.stream.state,
    }).outcome, 'applied');
  }
  const operationId = 'session_' + sha256HexNode(runId + ':processing:1').slice(0, 24);
  move({ kind: 'set_agent_session_desired', operationId, desired: 'processing' });
  move({ kind: 'record_agent_session_receipt', operationId, certainty: 'acknowledged', acknowledged: 'processing' });
  move({ kind: 'select_activity_projection', surface: 'assistant_status' });
  move({ kind: 'record_activity_receipt', operationId: activity, certainty: 'acknowledged' });
}

type Publication = Parameters<typeof publish>[0];

// Only the selected speaker is a member. Use the ordinary adapter so
// channel and user checks get the same facts as a fresh Slack lookup.
function channelDirectory(own: boolean) {
  const reads: string[] = [];
  const facts = {
    conversation: { id: 'C1', name: 'team', team_id: 'T1', is_channel: true, is_member: true },
    actor: { id: 'U2', team_id: 'T1', deleted: false, is_bot: false, is_app_user: false },
    ids: ['U2', own ? 'UAGENT' : 'UBOT'], more: false,
  };
  const client = {
    conversations: {
      async info({ channel }: { channel: string }) {
        reads.push('conversation:' + channel);
        return { ok: true, channel: facts.conversation };
      },
      async members({ channel, cursor }: { channel: string; cursor?: string }) {
        reads.push('members:' + channel);
        return { ok: true, members: cursor ? [] : facts.ids,
          response_metadata: { next_cursor: facts.more ? 'page' + reads.length : '' } };
      },
    },
    users: {
      async info({ user }: { user: string }) {
        reads.push('user:' + user);
        return { ok: true, user: facts.actor };
      },
    },
  };
  const scope = createMemoryScopeSlackFromWebClient(client as unknown as WebClient, 'T1');
  return { facts, reads, scope };
}

async function visibleSlack(
  t: TestContext, ownBot = false, direct: boolean | 'mpim' = false,
  scenario?: 'context' | 'capture' | 'activity' | 'unmeasured' | 'legacy', prompt?: MemoryPrompt,
  channelCase?: 'private' | 'thread guest' | 'no revision',
) {
  const held = await fixture(t, direct, ownBot, true, prompt, channelCase, scenario === 'legacy' ? 'legacy' : 'ledger');
  const { request, db, job, grant, answer, agent } = held;
  const { binding: { target, receipt }, stores, runId } = request;
  const { turn: { workspaceId, channelId, threadTs }, assignment } = job;
  const threadKey = slackAgentThreadKey(job.turn, assignment);
  const completedAt = Date.now();
  const ts = Math.floor(completedAt / 1000) + '.000001';
  const operationId = 'terminal_' + sha256HexNode(runId + ':first-post').slice(0, 24);
  const method = 'slack_chat_post_message';
  const approvedOutput = answer.text;
  const avatar = agentAvatarUrl(origin, agent.id, agent.slackPresence!.avatar.revision, 'installation_1');
  const renderedPayload = JSON.stringify({ method, payload: {
    channel: channelId, thread_ts: threadTs, text: approvedOutput,
    blocks: [
      { type: 'markdown', text: approvedOutput },
      { type: 'context', elements: [{ type: 'mrkdwn',
        text: 'Reader | ' + antigravityModel + ' | <' + origin + '/admin/agents/agent_reader|Configure>' }] },
    ],
    client_msg_id: slackClientMessageId(operationId),
    ...(!ownBot && { username: 'Reader', icon_url: avatar }),
  } });
  const digest = sha256HexNode(JSON.stringify({ method, approvedOutput, renderedPayload }));
  db.exec('CREATE TEMP TABLE publication (id INTEGER PRIMARY KEY CHECK (id = 1), digest TEXT NOT NULL)');
  const committed = () => db.get('SELECT digest FROM publication')?.digest;
  const posts: string[] = [];
  let claims = 0;
  const deliveryRef = 'slack:' + channelId + ':' + ts;
  const context = () => stores.config.listSlackPublicContext(workspaceId, channelId, threadTs);
  await recordAcceptedSlackHumanMessage(stores.config, job.turn, assignment);
  const original = context();
  assert.equal(original.length, 1);
  assert.equal(original[0]?.role, 'human');

  // Best-effort callbacks swallow exceptions. Check their order and the
  // committed state they observed outside the callbacks.
  const calls: unknown[] = [];
  function observe(stage: string, ...args: unknown[]) {
    calls.push([stage, stores.turnJobs.runnerView(job.id).status, stores.work.getRun(runId)?.deliveryRef, ...args]);
    if (stage === scenario) throw new Error('Unavailable ' + stage);
  }
  const put = stores.config.putSlackPublicContext.bind(stores.config);
  stores.config.putSlackPublicContext = input => {
    if (input.role === 'agent') observe('context');
    return put(input);
  };
  configureHostedActivity({ async interactiveDelivered(id) { observe('activity', id); } });
  t.after(() => resetHostedActivityForTests());

  function checkCompletion(state: 'none' | 'held' | 'done', caller = 'publisher', deleted = false) {
    const expected: unknown[] = [];
    if (state !== 'none') {
      expected.push(['context', state === 'held' ? 'recovery_required' : 'done', deliveryRef]);
    }
    if (state === 'done') {
      expected.push(['capture', 'done', deliveryRef, caller, {
        event: 'run_completed', workspaceId, agentId: agent.id, triggerKind: 'interactive', outcome: 'succeeded',
      }], ['activity', 'done', deliveryRef, 'installation_1']);
    }
    assert.deepEqual(calls, expected);
    const rows = context();
    if (state === 'none' || deleted || scenario === 'context') {
      assert.deepEqual(rows, original);
      return;
    }
    assert.deepEqual(rows.slice(0, -1), original);
    const { updatedAt, ...reply } = rows.at(-1)!;
    assert(Number.isSafeInteger(updatedAt));
    assert.deepEqual(reply, { workspaceId, channelId, rootTs: threadTs, messageTs: ts,
      role: 'agent', agentId: agent.id, wholeTurn: true, text: approvedOutput });
  }

  const directory = channelDirectory(ownBot);
  if (channelCase === 'private') Object.assign(directory.facts.conversation, { is_private: true });
  function permission(caller = 'publisher'): Publication {
    const current: Publication['publicationHost']['currentInTransaction'] = (subject, recorded) =>
      same(subject, target) && same(recorded, receipt) && !committed();
    return {
      ...request, completedAt, leaseOwner: 'publisher',
      channel: { reader: directory.scope, botUserId: ownBot ? 'UAGENT' : 'UBOT', grantRevision: 1 },
      productTelemetry: { capture(event) { observe('capture', caller, event); } },
      publicationHost: {
        currentInTransaction: current,
        current: async subject => same(subject, target) ? structuredClone(grant) : undefined,
        readSettlement: async subject => same(subject, target)
          ? { kind: 'settled', receipt: structuredClone(receipt), answer: structuredClone(answer) } : undefined,
      },
      consumeInTransaction(subject, recorded, renderDigest, sealedAt) {
        claims++;
        return current(subject, recorded) && sealedAt === completedAt && renderDigest === digest &&
          db.run('INSERT OR IGNORE INTO publication VALUES (1, ?)', renderDigest).changes === 1;
      },
      async post(body) {
        posts.push(body);
        return { method, deliveryRef };
      },
    };
  }
  const snapshot = () => ({
    ...held.snapshot(), usage: held.detail(), publication: committed(), active: stores.slack.isActiveWork(threadKey),
    context: context(), calls: [...calls],
    presentation: stores.presentations.get(runId), queue: db.get('SELECT * FROM turn_jobs WHERE id = ?', job.id),
    claims: db.all('SELECT * FROM slack_claims ORDER BY key'), content: db.all('SELECT ref FROM ledger_content ORDER BY ref'),
  });
  if (scenario === 'legacy') stores.turnJobs.markRecoveryRequired(job.id, workspaceTurnRecovery);
  else held.expire();
  if (scenario !== 'unmeasured' && scenario !== 'legacy') assert.equal(await reconcile(request), 'recorded');
  return { ...held, directory, snapshot, permission, claims: () => claims, posts, digest, renderedPayload, completedAt,
    operationId, deliveryRef, ts, committed, checkCompletion };
}

for (const surface of ['Agent app', 'selected Agent in channel', 'selected Agent in main DM']) {
  test('two observers publish one measured Slack reply as the ' + surface, async t => {
    const own = surface === 'Agent app';
    const w = await visibleSlack(t, own, surface === 'selected Agent in main DM');
    const before = w.snapshot();
    const { runId, stores: { work } } = w.request;
    assert(before.active && before.presentation?.schemaVersion === 3);
    assert.equal(before.presentation.owner.kind, own ? 'agent_app' : 'selected_agent');
    assert.equal(before.queue?.status, 'recovery_required');
    const callers = ['first', 'second'];
    const results = await Promise.all(callers.map(caller => publish(w.permission(caller))));
    assert.deepEqual([...results].sort(), ['delivered', undefined]);
    w.checkCompletion('done', callers[results.indexOf('delivered')]);
    const done = w.snapshot();
    assert.equal(w.claims(), 1);
    assert.equal(done.publication, w.digest);
    assert.deepEqual(w.posts, [w.renderedPayload]);
    assert.equal(done.queue?.status, 'done');
    assert.equal(done.queue?.delivered, 1);
    assert.equal(done.queue?.attempts, 1);
    assert(!done.active);
    if (w.job.turn.channelType === 'im') assert.deepEqual(w.directory.reads, []);
    else assert.deepEqual([...new Set(w.directory.reads)].sort(), ['conversation:C1', 'members:C1', 'user:U2']);
    assert.deepEqual(done.claims, before.claims);
    assert.deepEqual(done.usage, before.usage);
    assert.equal(done.usage.measurements[0]?.billingRunId, runId);
    assert.equal(done.usage.measurements[0]?.runExecutionId, w.executionId);
    assert.equal(done.executions.length, 1);
    assert.equal(done.executions[0]?.rawSettlementStatus, 'whole_turn_succeeded');
    assert.equal(done.executions[0]?.finishedAt, w.completedAt);
    assert.equal(done.run?.status, 'settled');
    assert.equal(done.run?.deliveryStatus, 'delivered');
    assert.equal(done.run?.deliveryRef, w.deliveryRef);
    assert.equal(done.run?.terminalDisposition, 'succeeded');
    assert(done.run?.renderedPayloadRef && done.run.policyApprovedOutputRef);
    assert.equal(work.getContent(done.run.renderedPayloadRef)?.body, w.renderedPayload);
    assert.equal(work.getContent(done.run.policyApprovedOutputRef)?.body, w.answer.text);
    const p = done.presentation;
    assert(p?.schemaVersion === 3);
    assert.deepEqual(p.owner, before.presentation.owner);
    assert.equal(p.stream.state, 'artifact_delivered');
    assert.equal(p.stream.messageTs, w.ts);
    assert.deepEqual(p.terminalDelivery, {
      state: 'intended', result: 'answer', operation: { operationId: w.operationId, certainty: 'acknowledged' },
    });
    assert.equal(await publish(w.permission()), undefined);
    assert.deepEqual(w.snapshot(), done);
    assert.equal(w.claims(), 1);
    assert.deepEqual(w.posts, [w.renderedPayload]);

    await checkFollowUp(w);
  });
}

type VisibleSlack = Awaited<ReturnType<typeof visibleSlack>>;

async function checkFollowUp(w: VisibleSlack) {
  // A continuing transcript drops its own ordinary replies. This one
  // came from a different harness, so even the same Agent needs it.
  const { turn, assignment: { agentId } } = w.job;
  const messageTs = (Math.floor(w.completedAt / 1000) + 1) + '.000001';
  const next = { ...turn, eventId: 'Ev_next', text: 'And the next day?', messageTs,
    threadTs: turn.contextMode === 'dm_history' ? messageTs : turn.threadTs };
  const context = await assembleRetainedSlackContext({
    mode: next.contextMode, truncated: false, degradations: [], messages: [],
  }, next, { store: w.request.stores.config, agentId });
  assert.deepEqual(context.degradations, []);
  const delta = slackContextSinceWatermark(context, turn.messageTs, agentId);
  assert.deepEqual(delta.messages.map(row => row.text), [w.answer.text, next.text]);
  const [reply] = delta.messages;
  assert(reply?.wholeTurn && reply.agentId === agentId && reply.ts === w.ts && reply.rootTs === turn.threadTs);
  assert.deepEqual(slackContextSinceWatermark(context, w.ts, agentId).messages.map(row => row.text), [next.text]);
}

type Recovery = Parameters<typeof recover>[0];
type Interruption = 'usage read' | 'usage close' | 'different receipt' | 'publication close' | 'lost response' | 'late Stop';

function coordinator(w: VisibleSlack, caller: string, interruption?: Interruption) {
  const { stores, env, read, runId, host, currentInTransaction, binding } = w.request;
  const { productTelemetry, completedAt, publicationHost, consumeInTransaction, leaseOwner, post, channel } = w.permission(caller);
  assert(productTelemetry);
  const expected = { installationId: 'installation_1', runId, executionId: w.executionId, surface: 'slack' };
  const steps: string[] = [];
  function opened(stage: string, subject: WorkspaceRecoverySubject) {
    steps.push(Object.isFrozen(subject) && same(subject, expected) ? stage : 'unexpected subject');
  }
  const request: Recovery = {
    stores, env, read, runId, productTelemetry,
    async openUsage(subject) {
      opened('usage', subject);
      const observation = {
        binding: structuredClone(binding),
        currentInTransaction(...args: Parameters<typeof currentInTransaction>) {
          assert.equal(this, observation);
          return currentInTransaction(...args);
        },
        host: interruption === 'usage read' ? { ...host, async readSettlement() { throw new Error('Unavailable'); } } : host,
        async close() {
          await Promise.resolve();
          steps.push('usage closed');
          if (interruption === 'usage close') throw new Error('Observation close failed');
        },
      };
      return observation;
    },
    async openPublication(subject) {
      opened('publication', subject);
      const launch = structuredClone(binding);
      if (interruption === 'different receipt') {
        launch.receipt = { ...launch.receipt, receiptId: 'other' };
        publicationHost.readSettlement = async () => { steps.push('unexpected read'); return undefined; };
      }
      const permission = {
        surface: 'slack' as const, binding: launch, completedAt, publicationHost, leaseOwner,
        ...(channel && { channel }),
        consumeInTransaction(...args: Parameters<typeof consumeInTransaction>) {
          assert.equal(this, permission);
          return consumeInTransaction(...args);
        },
        async post(body: string) {
          assert.equal(this, permission);
          steps.push('post');
          const result = await post(body);
          if (interruption === 'lost response') throw new Error('Response lost after posting');
          if (interruption === 'late Stop') {
            w.db.run('UPDATE turn_jobs SET stop_notice_at = ? WHERE id = ?', Date.now(), w.job.id);
          }
          return result;
        },
        async close() {
          await Promise.resolve();
          steps.push('publication closed');
          if (interruption === 'publication close') throw new Error('Publication close failed');
        },
      };
      return permission;
    },
  };
  return { request, steps, caller };
}

const observationSteps = ['usage', 'usage closed'];
const publicationSteps = [...observationSteps, 'publication', 'publication closed'];
const postSteps = [...observationSteps, 'publication', 'post', 'publication closed'];

for (const own of [false, true]) {
  const app = own ? 'the Agent app' : 'the main app';
  for (const direct of [true, false]) {
    test('recover a ' + (direct ? 'DM' : 'channel reply') + ' with unchanged saved memory through ' + app, async t => {
      const w = await visibleSlack(t, own, direct, own ? undefined : 'unmeasured', 'current');
      const before = w.snapshot();
      const { stores, binding } = w.request;
      const memory = stores.memory.getAgentMemory(w.agent.id);
      assert.deepEqual(memory, { agentId: w.agent.id, body: savedNote, revision: 1 });
      assert.equal(binding.memoryEpoch, 2);
      assert(before.run?.preparedInputRef);
      const message = stores.work.getContent(before.run.preparedInputRef)?.body;
      assert(message);
      assert.equal(message.split(promptMemoryText(agentMemoryPromptBlock(memory.body)!)).length, 2);
      assert.equal(before.usage.measurements.length, own ? 1 : 0);

      const owner = coordinator(w, 'publisher');
      assert.equal(await recover(owner.request), 'delivered');
      assert.deepEqual(owner.steps, postSteps);
      assert.deepEqual(w.directory.reads.sort(), direct ? [] : ['conversation:C1', 'members:C1', 'user:U2']);
      w.checkCompletion('done');
      const done = w.snapshot();
      assert.equal(w.claims(), 1);
      assert.deepEqual(w.posts, [w.renderedPayload]);
      assert.equal(done.publication, w.digest);
      assert.equal(done.queue?.status, 'done');
      assert.equal(done.run?.deliveryRef, w.deliveryRef);
      assert.equal(done.usage.measurements.length, 1);
      assert.equal(done.usage.measurements[0]?.runExecutionId, w.executionId);
      assert.equal(done.usage.measurements[0]?.estimateCompleteness, 'not_priced');
      if (own) assert.deepEqual(done.usage, before.usage);
      assert.deepEqual(stores.memory.getAgentMemory(w.agent.id), memory);
      await checkFollowUp(w);
    });
  }

  test('a revoked installation holds a DM with saved memory through ' + app, async t => {
    const w = await visibleSlack(t, own, true, undefined, 'current');
    const { config } = w.request.stores;
    const { workspaceId } = w.job.turn;
    const installation = config.getWorkspaceInstallation(workspaceId);
    assert(installation);
    config.updateWorkspaceInstallation(workspaceId, { health: 'revoked' }, installation.revision);
    await expectMemoryWithheld(w);
  });
}

async function expectMemoryWithheld(w: VisibleSlack) {
  const before = w.snapshot();
  const owner = coordinator(w, 'publisher');
  const open = owner.request.openPublication;
  owner.request.openPublication = async subject => {
    const grant = await open(subject);
    assert(grant);
    grant.publicationHost.readSettlement = async () => {
      owner.steps.push('unexpected read');
      return undefined;
    };
    return grant;
  };
  assert.equal(await recover(owner.request), undefined);
  assert.deepEqual(owner.steps, publicationSteps);
  assert.equal(w.claims(), 0);
  assert.deepEqual(w.posts, []);
  assert.equal(before.usage.measurements.length, 1);
  assert.deepEqual(w.snapshot(), before);
}

for (const prompt of ['stale', 'missing', 'quoted', 'duplicate', 'other actor', 'other message', 'cleared'] as const) {
  test('withhold a DM before reading its saved answer when the memory prompt is ' + prompt, async t => {
    await expectMemoryWithheld(await visibleSlack(t, false, true, undefined, prompt));
  });
}

for (const change of ['unavailable', 'replaced'] as const) {
  test('withhold a DM with saved memory when its Agent bot is ' + change + ' at the same revision', async t => {
    const w = await visibleSlack(t, true, true, undefined, 'current');
    const presence = w.agent.slackPresence;
    assert(presence?.kind === 'agent_app' && presence.app.state === 'active');
    const app = change === 'replaced' ? { ...presence.app, botUserId: 'UREPLACED' } : {
      state: 'uninstalling', at: Date.now(), startedBy: 'U1', app: presence.app.app,
      botUserId: presence.app.botUserId, next: 'uninstall',
    };
    // Isolate the app check from the independent Agent revision check.
    assert.equal(w.db.run('UPDATE config_agents SET slack_presence_json = ? WHERE id = ?',
      JSON.stringify({ ...presence, app }), w.agent.id).changes, 1);
    const live = w.request.stores.config.getAgent(w.agent.id);
    assert.equal(live.revision, w.agent.revision);
    assert.deepEqual(live.slackPresence?.app, app);
    await expectMemoryWithheld(w);
  });
}

for (const body of ['Use short weekday names.', '']) {
  test('hold a DM if saved memory is ' + (body ? 'edited' : 'cleared') + ' just before the reply claim', async t => {
    const w = await visibleSlack(t, !!body, true, undefined, 'current');
    const before = w.snapshot();
    const { memory } = w.request.stores;
    const agentId = w.agent.id;
    const owner = coordinator(w, 'publisher');
    const open = owner.request.openPublication;
    let checks = 0;
    let change: Promise<unknown> | undefined;
    owner.request.openPublication = async subject => {
      const grant = await open(subject);
      assert(grant);
      const host = grant.publicationHost;
      const current = host.currentInTransaction.bind(host);
      host.currentInTransaction = (...args) => {
        const allowed = current(...args);
        // Commit outside the second observation transaction, after the
        // settlement read and before the first-post transaction starts.
        if (++checks === 2) change = Promise.resolve().then(() =>
          memory.putAgentMemory({ agentId, body, expectedRevision: 1 }));
        return allowed;
      };
      return grant;
    };
    assert.equal(await recover(owner.request), undefined);
    assert(change);
    await change;
    assert.deepEqual(memory.getAgentMemory(agentId), { agentId, body, revision: 2 });
    assert.equal(checks, 3);
    assert.deepEqual(owner.steps, publicationSteps);
    assert.equal(w.claims(), 0);
    assert.deepEqual(w.posts, []);
    assert.deepEqual(w.snapshot(), before);
  });
}

for (const prompt of [undefined, 'current'] as const) {
  test('a group DM ' + (prompt ? 'with' : 'without') + ' saved memory records usage without publication', async t => {
    const w = await visibleSlack(t, false, 'mpim', 'unmeasured', prompt);
    assert.equal(w.request.binding.memoryEpoch, prompt ? 2 : 1);
    const before = w.snapshot();
    assert.equal(before.usage.measurements.length, 0);
    const owner = coordinator(w, 'publisher');
    assert.equal(await recover(owner.request), undefined);
    assert.deepEqual(owner.steps, observationSteps);
    assert.deepEqual(w.directory.reads, []);
    assert.equal(w.claims(), 0);
    assert.deepEqual(w.posts, []);
    const after = w.snapshot();
    assert.equal(after.usage.measurements.length, 1);
    assert.equal(after.usage.measurements[0]?.runExecutionId, w.executionId);
    assert.equal(after.usage.measurements[0]?.estimateCompleteness, 'not_priced');
    assert.deepEqual({ ...after, usage: before.usage }, before);
  });
}

async function expectChannelHeld(w: VisibleSlack, permission = w.permission()) {
  const before = w.snapshot();
  assert.equal(await publish(permission), undefined);
  assert.equal(w.claims(), 0);
  assert.deepEqual(w.posts, []);
  assert.equal(before.usage.measurements.length, 1);
  assert.deepEqual(w.snapshot(), before);
}

for (const own of [false, true]) {
  const app = own ? 'Agent app' : 'main app';
  test(app + ' can recover an unchanged private channel and saved memory', async t => {
    const w = await visibleSlack(t, own, false, undefined, 'current', 'private');
    assert.equal(await recover(coordinator(w, 'publisher').request), 'delivered');
    assert.deepEqual(w.directory.reads.sort(), ['conversation:C1', 'members:C1', 'user:U2']);
    assert.deepEqual(w.posts, [w.renderedPayload]);
  });
  test(app + ' with a different original posting bot holds before the membership lookup', async t => {
    const w = await visibleSlack(t, own);
    const permission = w.permission();
    permission.channel = { ...permission.channel!, botUserId: 'UOTHER' };
    await expectChannelHeld(w, permission);
    assert.deepEqual(w.directory.reads, []);
  });
  test(app + ' channel requires the actual posting bot even when Slack reports is_member', async t => {
    const w = await visibleSlack(t, own);
    assert.equal(w.request.binding.memoryEpoch, 1);
    w.directory.facts.ids = ['U2', own ? 'UBOT' : 'UAGENT'];
    await expectChannelHeld(w);
    assert(w.directory.reads.includes('members:C1'));
  });
  test(app + ' channel requires a reader on the Slack publication grant', async t => {
    const w = await visibleSlack(t, own, false, undefined, own ? 'current' : undefined);
    const permission = w.permission();
    delete permission.channel;
    await expectChannelHeld(w, permission);
    assert.deepEqual(w.directory.reads, []);
  });
}

for (const channelCase of ['thread guest', 'no revision'] as const) {
  test('a channel assignment with ' + channelCase + ' cannot establish the original destination', async t => {
    const w = await visibleSlack(t, false, false, undefined, undefined, channelCase);
    await expectChannelHeld(w);
    assert.deepEqual(w.directory.reads, []);
  });
}

for (const unavailable of ['archived Channel', 'reactivated Channel', 'missing grant', 'inactive grant', 'revised grant']) {
  test('hold a channel reply with a local ' + unavailable, async t => {
    const w = await visibleSlack(t);
    const { config } = w.request.stores;
    if (unavailable === 'missing grant') assert(config.deleteAgentChannelGrant('T1', 'C1', w.agent.id));
    else if (unavailable.endsWith('grant')) {
      const [grant] = config.listAgentChannelGrants('T1', 'C1');
      assert(grant);
      config.putAgentChannelGrant({ ...grant, status: unavailable === 'inactive grant' ? 'pending' : 'active' }, grant.revision);
    } else {
      config.putChannel({ workspaceId: 'T1', channelId: 'C1', lifecycle: 'archived' }, 1);
      if (unavailable === 'reactivated Channel') {
        config.putChannel({ workspaceId: 'T1', channelId: 'C1', lifecycle: 'active' }, 2);
      }
    }
    await expectChannelHeld(w);
    assert.deepEqual(w.directory.reads, []);
  });
}

for (const change of ['actor left', 'incomplete without actor', 'unavailable', 'grant', 'memory', 'deadline'] as const) {
  test('hold a saved channel reply on a membership check with ' + change, async t => {
    const w = await visibleSlack(t, true, false, undefined, 'current');
    const { scope, facts, reads } = w.directory;
    const { config, memory } = w.request.stores;
    const permission = w.permission();
    let now = Date.now();
    permission.now = () => now;
    if (change === 'actor left' || change === 'incomplete without actor') facts.ids = ['UAGENT'];
    facts.more = change === 'incomplete without actor';
    const members = scope.members;
    let checked = false;
    scope.members = async channel => {
      const result = await members(channel);
      if (change === 'grant') {
        const [grant] = config.listAgentChannelGrants('T1', channel);
        assert(grant);
        // Even a still-active grant at a new revision needs fresh authority.
        config.putAgentChannelGrant(grant, grant.revision);
      }
      if (change === 'memory') memory.putAgentMemory({ agentId: w.agent.id, body: '', expectedRevision: 1 });
      if (change === 'deadline') now += 10_001;
      checked = true;
      return change === 'unavailable' ? { ...result, ok: false, retryable: true } : result;
    };
    await expectChannelHeld(w, permission);
    assert(checked);
    assert.equal(reads.filter(read => read === 'members:C1').length, facts.more ? 5 : 1);
  });
}

test('a membership read that never answers holds the channel reply without another lookup', async t => {
  const w = await visibleSlack(t, true, false, undefined, 'current');
  const waiting = Promise.withResolvers<void>();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const members = t.mock.method(w.directory.scope, 'members', () => {
    waiting.resolve();
    return new Promise<never>(() => {});
  });
  const held = expectChannelHeld(w);
  await waiting.promise;
  t.mock.timers.tick(10_000);
  await held;
  assert.equal(members.mock.callCount(), 1);
});

for (const limited of [false, true]) {
  test('the direct Slack membership reader ' + (limited ? 'holds a rate limit' : 'confirms the reply destination'), async t => {
    const w = await visibleSlack(t, false, false, undefined, 'current');
    const { conversation, actor, ids } = w.directory.facts;
    const reads: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const method = url.split('/').at(-1)!;
      reads.push(method);
      if (method === 'conversations.info') return Response.json({ ok: true, channel: conversation });
      if (method === 'users.info') return Response.json({ ok: true, user: actor });
      assert.equal(method, 'conversations.members');
      return limited ? Response.json({ ok: false, error: 'ratelimited' }, { status: 429 })
        : Response.json({ ok: true, members: ids });
    });
    const permission = w.permission();
    permission.channel = { ...permission.channel!, reader: createMemoryScopeSlack('test-only') };
    if (limited) await expectChannelHeld(w, permission);
    else {
      assert.equal(await publish(permission), 'delivered');
      assert.deepEqual(w.posts, [w.renderedPayload]);
    }
    assert.deepEqual(reads.sort(), ['conversations.info', 'conversations.members', 'users.info']);
  });
}

test('a partial channel membership listing suffices when both actor and posting bot are found', async t => {
  const w = await visibleSlack(t, false, false, undefined, 'current');
  w.directory.facts.more = true;
  const owner = coordinator(w, 'publisher');
  assert.equal(await recover(owner.request), 'delivered');
  assert.deepEqual(owner.steps, postSteps);
  assert.equal(w.directory.reads.filter(read => read === 'members:C1').length, 5);
  assert.deepEqual(w.posts, [w.renderedPayload]);
  assert.equal(w.claims(), 1);
  assert.equal(w.snapshot().usage.measurements.length, 1);
});

for (const [kind, edits] of [
  ['conversation', [{ id: 'C2' }, { team_id: 'T2' }, { team_id: undefined }, { is_member: false },
    { is_private: true }, { is_im: true }, { is_mpim: true }, { is_archived: true }, { is_frozen: true }, { is_shared: true },
    { is_ext_shared: true }, { is_org_shared: true }, { is_pending_ext_shared: true }]],
  ['actor', [{ id: 'U3' }, { team_id: 'T2' }, { team_id: undefined }, { deleted: true }, { is_bot: true },
    { is_app_user: true }, { is_stranger: true }, { is_restricted: true }, { is_ultra_restricted: true }]],
] as const) {
  for (const edit of edits) {
    const field = Object.keys(edit)[0] + '=' + Object.values(edit)[0];
    test('hold a channel reply on a changed ' + kind + ' field ' + field, async t => {
      const w = await visibleSlack(t);
      Object.assign(w.directory.facts[kind], edit);
      await expectChannelHeld(w);
    });
  }
}

function registeredRecovery(t: TestContext, w: VisibleSlack) {
  const { request, steps } = coordinator(w, 'owner');
  const { stores, env, runId, read } = w.request;
  const tasks: Promise<unknown>[] = [];
  let live = true;
  const recoverOriginal = createWorkspaceTurnRecovery(
    () => live ? stores : undefined, task => { tasks.push(task); },
  );
  const unexpected = (): never => { steps.push('unexpected execution'); assert.fail(); };
  const host: WorkspaceTurnHost = {
    read, catalog: unexpected, connect: unexpected,
    recovery(input) {
      steps.push(input.stores === stores && input.env === env && input.installationId === 'installation_1' &&
        input.runId === runId ? 'factory' : 'unexpected owner');
      return { openUsage: request.openUsage, openPublication: request.openPublication };
    },
  };
  configureWorkspaceTurnHost(host);
  t.after(() => configureWorkspaceTurnHost(undefined));
  return { host, request, steps, tasks, pending: recoverOriginal.pending, erase() { live = false; },
    recover: (id: string = runId) => recoverOriginal.recover(env, id) };
}

test('the installation owner retains one recovery and refuses a concurrent duplicate', async t => {
  const w = await visibleSlack(t, false, true, 'unmeasured');
  const owner = registeredRecovery(t, w);
  assert.deepEqual(await Promise.all([owner.recover(), owner.recover()]), [true, false]);
  assert.equal(owner.tasks.length, 1);
  assert.deepEqual(owner.steps, ['factory', ...postSteps]);
  assert.equal(w.claims(), 1);
  assert.deepEqual(w.posts, [w.renderedPayload]);
  const done = w.snapshot();
  assert.equal(done.run?.deliveryRef, w.deliveryRef);
  assert.equal(done.queue?.status, 'done');
  assert.equal(done.usage.measurements.length, 1);
  assert.equal(done.usage.measurements[0]?.runExecutionId, w.executionId);
  assert.deepEqual(done.calls, [['context', 'done', w.deliveryRef], ['activity', 'done', w.deliveryRef, 'installation_1']]);
  await checkFollowUp(w);
});

test('an owner change during the original Slack post still retains the confirmed receipt', async t => {
  const w = await visibleSlack(t, true, false, 'unmeasured');
  const owner = registeredRecovery(t, w);
  const open = owner.request.openPublication;
  owner.request.openPublication = async subject => {
    const grant = await open(subject);
    assert(grant?.surface === 'slack');
    const post = grant.post.bind(grant);
    grant.post = async body => {
      const response = await post(body);
      assert(owner.pending());
      configureWorkspaceTurnHost(undefined);
      return response;
    };
    return grant;
  };
  const result = owner.recover();
  assert(owner.pending());
  assert.equal(await result, true);
  assert(!owner.pending());
  assert.deepEqual(owner.steps, ['factory', ...postSteps]);
  assert.deepEqual(w.posts, [w.renderedPayload]);
  assert.equal(w.snapshot().run?.deliveryRef, w.deliveryRef);
});

test('a refused owner lifetime starts no recovery even after the import resolves', async t => {
  const w = await visibleSlack(t, false, true, 'unmeasured');
  const before = w.snapshot();
  const owner = registeredRecovery(t, w);
  const { env, stores, runId } = w.request;
  const recoverOriginal = createWorkspaceTurnRecovery(() => stores, task => {
    owner.tasks.push(task);
    throw new Error('Owner is shutting down');
  });
  assert.equal(await recoverOriginal.recover(env, runId), false);
  assert.deepEqual(await Promise.all(owner.tasks), [false]);
  assert.deepEqual(owner.steps, []);
  assert.deepEqual(w.snapshot(), before);
});

test('a registration replaced by the last usage check cannot commit a measurement', async t => {
  const w = await visibleSlack(t, true, false, 'unmeasured');
  const before = w.snapshot();
  const owner = registeredRecovery(t, w);
  const open = owner.request.openUsage;
  let checks = 0;
  owner.request.openUsage = async subject => {
    const grant = await open(subject);
    assert(grant);
    const current = grant.currentInTransaction.bind(grant);
    grant.currentInTransaction = (...args) => {
      const valid = current(...args);
      if (++checks === 3) configureWorkspaceTurnHost(owner.host);
      return valid;
    };
    return grant;
  };
  assert.equal(await owner.recover(), false);
  assert.equal(checks, 3);
  assert.deepEqual(owner.steps, ['factory', ...observationSteps]);
  assert.deepEqual(w.snapshot(), before);
});

test('a stale registration closes the arriving usage grant without observing the answer', async t => {
  const w = await visibleSlack(t, true, false, 'unmeasured');
  const before = w.snapshot();
  const owner = registeredRecovery(t, w);
  const open = owner.request.openUsage;
  owner.request.openUsage = async subject => {
    const grant = await open(subject);
    configureWorkspaceTurnHost(undefined);
    // Reinstalling the same host must not revive its outstanding grant.
    configureWorkspaceTurnHost(owner.host);
    return grant;
  };
  w.request.host.readSettlement = async () => { owner.steps.push('unexpected read'); return undefined; };
  assert.equal(await owner.recover(), false);
  assert.deepEqual(owner.steps, ['factory', ...observationSteps]);
  assert.deepEqual(w.snapshot(), before);
});

test('erasing the installation store during observation prevents recording usage', async t => {
  const w = await visibleSlack(t, false, false, 'unmeasured');
  const before = w.snapshot();
  const owner = registeredRecovery(t, w);
  const read = w.request.host.readSettlement;
  w.request.host.readSettlement = async target => {
    const saved = await read(target);
    owner.erase();
    owner.steps.push('erased');
    return saved;
  };
  assert.equal(await owner.recover(), false);
  assert.deepEqual(owner.steps, ['factory', 'usage', 'erased', 'usage closed']);
  assert.deepEqual(w.snapshot(), before);
});

test('a replacement during a channel lookup prevents the remaining owner reads', async t => {
  const w = await visibleSlack(t);
  const owner = registeredRecovery(t, w);
  const conversation = w.directory.scope.conversation;
  w.directory.scope.conversation = id => {
    const result = conversation(id);
    configureWorkspaceTurnHost({ ...owner.host });
    return result;
  };
  assert.equal(await owner.recover(), false);
  assert.deepEqual(w.directory.reads, ['conversation:C1']);
  assert.equal(w.claims(), 0);
  assert.deepEqual(w.posts, []);
});

test('a host replaced at the final publication check cannot consume the grant', async t => {
  const w = await visibleSlack(t, true);
  const before = w.snapshot();
  const owner = registeredRecovery(t, w);
  let checks = 0;
  const open = owner.request.openPublication;
  owner.request.openPublication = async subject => {
    const grant = await open(subject);
    assert(grant);
    const { publicationHost } = grant;
    const current = publicationHost.currentInTransaction.bind(publicationHost);
    publicationHost.currentInTransaction = (...args) => {
      const allowed = current(...args);
      // Two checks bracket the read. The third precedes consumption in the claim transaction.
      if (++checks === 3) configureWorkspaceTurnHost({ ...owner.host });
      return allowed;
    };
    return grant;
  };
  assert.equal(await owner.recover(), false);
  assert.equal(checks, 3);
  assert.deepEqual(owner.steps, ['factory', ...publicationSteps]);
  assert.equal(w.claims(), 0);
  assert.deepEqual(w.posts, []);
  assert.deepEqual(w.snapshot(), before);
});

test('a missing host, missing factory or malformed run ID starts no recovery', async t => {
  const w = await visibleSlack(t);
  const before = w.snapshot();
  const owner = registeredRecovery(t, w);
  for (const invalid of ['', w.request.runId.slice(0, -1), w.request.runId + '0', 'run_' + 'A'.repeat(40)]) {
    assert.equal(await owner.recover(invalid), false);
  }
  const { read, catalog, connect } = owner.host;
  configureWorkspaceTurnHost({ read, catalog, connect });
  assert.equal(await owner.recover(), false);
  configureWorkspaceTurnHost(undefined);
  assert.equal(await owner.recover(), false);
  assert.equal(owner.tasks.length, 0);
  assert.deepEqual(owner.steps, []);
  assert.deepEqual(w.snapshot(), before);
});

// Refusal must precede either grant. This check has no host or sender.
async function expectNoGrant(w: VisibleSlack, env = w.request.env) {
  const before = w.snapshot();
  const { stores, read, runId } = w.request;
  let opens = 0;
  const unexpected = async () => { opens++; return undefined; };
  assert.equal(await recover({ stores, env, read, runId, openUsage: unexpected, openPublication: unexpected }), undefined);
  assert.equal(opens, 0);
  assert.deepEqual(w.snapshot(), before);
}

function settleOriginal(w: VisibleSlack) {
  w.request.stores.work.settleRunExecution({
    executionId: w.executionId, fencingToken: 1, modelInvocationStatus: 'settled',
    outcome: 'succeeded', rawSettlementStatus: 'whole_turn_succeeded', finishedAt: Date.now(),
  });
}

for (const own of [false, true]) {
  for (const direct of [false, true]) {
    const surface = (own ? 'Agent app' : 'main app') + (direct ? ' DM' : ' channel');
    for (const state of ['invoked', 'settled']) {
      test('default Slack recovery records only usage for ' + surface + ' / ' + state, async t => {
        const w = await visibleSlack(t, own, direct, 'legacy', 'current');
        if (state === 'settled') settleOriginal(w);
        const { request, executionId } = w;
        const before = w.snapshot();
        assert.partialDeepStrictEqual(before.run, { executionAuthority: 'legacy', status: 'executing', leaseOwner: null });
        assert.partialDeepStrictEqual({ ...before.queue }, {
          execution_authority: 'legacy', executor: 'runner', status: 'recovery_required', attempts: 1, delivered: 0,
        });
        assert.equal(request.stores.turnJobs.heldWorkspaceTurn(request.runId), undefined);
        assert.equal(before.usage.measurements.length, 0);
        const web = t.mock.method(request.stores, 'webChat');
        const owner = registeredRecovery(t, w);
        if (state === 'settled') assert.equal(await reconcile(request), 'recorded');
        assert.equal(await owner.recover(), false);
        assert.deepEqual(owner.steps, ['factory', ...observationSteps]);
        const usage = w.detail();
        assert.equal(usage.operation.status, 'completed');
        assert.equal(usage.measurements.length, 1);
        assert.partialDeepStrictEqual(usage.measurements[0], {
          ...counts, providerRoute: 'antigravity', runExecutionId: executionId, billingRunId: request.runId,
          estimateCompleteness: 'not_priced', estimateAmountMicros: null,
        });
        assert.equal(await reconcile(request), 'existing');
        assert.equal(await observeHeldWorkspaceTurn(request, 'slack_reply'), undefined);
        assert.equal(await observeHeldWorkspaceTurn(request, 'web_reply'), undefined);
        assert.equal(web.mock.callCount(), 0);
        assert.deepEqual(w.snapshot(), { ...before, usage });
        assert.equal(w.claims(), 0);
        assert.deepEqual(w.posts, []);
      });
    }
  }
}

test('a late original Slack writer can finish delivery without replacing the recovered measurement', async t => {
  const w = await visibleSlack(t, true, false, 'legacy');
  const { stores: { work, turnJobs }, runId } = w.request;
  assert.equal(await reconcile(w.request), 'recorded');
  const saved = w.detail();
  assert.equal(saved.measurements.length, 1);
  settleOriginal(w);
  await w.recorder.recordSuccess({ text: w.answer.text, requestedModel: antigravityModel, reportedUsage: counts,
    usageCompleteness: 'complete', returnedModel: { provider: 'google', id: antigravityModelId } });
  const delivery = { runId, fencingToken: 1, attemptId: opaqueId('delivery', w.executionId) };
  work.recordRunResponse({ runId, executionId: w.executionId, fencingToken: 1, approvedOutput: w.answer.text,
    sensitivity: 'public', renderedPayload: w.renderedPayload, recordedAt: Date.now() });
  work.startRunDelivery({ ...delivery, method: 'slack_chat_post_message', startedAt: Date.now() });
  work.finalizeRunDelivery({ ...delivery, outcome: 'delivered', deliveryRef: w.deliveryRef, finalizedAt: Date.now() });
  turnJobs.markDelivered(w.job.id);
  await w.recorder.repairAfterDelivery();
  const after = w.snapshot();
  assert.deepEqual(after.usage, saved);
  assert.equal(after.run?.deliveryRef, w.deliveryRef);
  assert.partialDeepStrictEqual({ ...after.queue }, { status: 'done', delivered: 1, attempts: 1 });
  await expectNoGrant(w);
});

for (const [reason, mutation] of [
  ['Web surface', `UPDATE turn_jobs SET id = 'msg:Dweb_abcdefghijklmnop:' || message_ts,
    msg_key = 'msg:Dweb_abcdefghijklmnop:' || message_ts,
    turn_json = json_set(turn_json, '$.channelId', 'Dweb_abcdefghijklmnop'),
    assignment_json = json_set(assignment_json, '$.channelId', 'Dweb_abcdefghijklmnop') WHERE run_id = ?`],
  ['job authority', "UPDATE turn_jobs SET execution_authority = 'ledger' WHERE run_id = ?"],
  ['Work authority', "UPDATE runs SET execution_authority = 'ledger' WHERE id = ?"],
  ['Stop', "UPDATE turn_jobs SET stop_json = '{}' WHERE run_id = ?"],
  ['fold', "UPDATE turn_jobs SET fold_json = '{}' WHERE run_id = ?"],
  ['conflicting history', `UPDATE audit_events SET event_type = 'work.delivery_started'
    WHERE subject_id = ? AND event_type = 'work.execution_invoked'`],
] as const) {
  test('withhold default Slack usage when observation encounters a change in ' + reason, async t => {
    const w = await visibleSlack(t, false, true, 'legacy');
    const { host, runId } = w.request;
    const read = host.readSettlement;
    let changes = 0;
    host.readSettlement = async target => {
      const result = await read(target);
      changes += w.db.run(mutation, runId).changes;
      return result;
    };
    assert.equal(await reconcile(w.request), undefined);
    assert.equal(changes, 1);
    assert.equal(w.detail().measurements.length, 0);
    await expectNoGrant(w);
  });
}

test('a default Slack hold still needs current permission, the original receipt and a unique job', async t => {
  const w = await visibleSlack(t, false, false, 'legacy');
  const { request, receipt } = w;
  const before = w.snapshot();
  assert.equal(await reconcile({ ...request, currentInTransaction: () => false }), undefined);
  assert.equal(await reconcile({ ...request, binding: {
    ...request.binding, receipt: { ...receipt, receiptId: 'other' },
  } }), undefined);
  assert.deepEqual(w.snapshot(), before);
  assert(request.stores.turnJobs.enqueue({ ...w.job, id: 'sibling' }));
  await expectNoGrant(w);
});

for (const channelId of ['Dweb_incomplete', 'X1', 'C1']) {
  test('a default Slack DM refuses an inconsistent channel ID ' + channelId, async t => {
    const w = await visibleSlack(t, false, true, 'legacy');
    const id = 'msg:' + channelId + ':' + w.job.turn.messageTs;
    w.db.run(`UPDATE turn_jobs SET id = ?, msg_key = ?, turn_json = json_set(turn_json, '$.channelId', ?),
      assignment_json = json_set(assignment_json, '$.channelId', ?) WHERE run_id = ?`,
      id, id, channelId, channelId, w.request.runId);
    await expectNoGrant(w);
  });
}

for (const own of [false, true]) {
  test('racing recoveries deliver once through the ' + (own ? 'Agent app' : 'main DM'), async t => {
    const w = await visibleSlack(t, own, !own, own ? undefined : 'unmeasured');
    const before = w.snapshot();
    assert.equal(before.usage.measurements.length, Number(own));
    const owners = ['first', 'second'].map(caller => coordinator(w, caller, 'publication close'));
    const results = await Promise.all(owners.map(owner => recover(owner.request)));
    assert.deepEqual([...results].sort(), ['delivered', undefined]);
    const winner = owners[results.indexOf('delivered')]!;
    for (const owner of owners) {
      const losingSteps = owner.steps.includes('publication') ? publicationSteps : observationSteps;
      assert.deepEqual(owner.steps, owner === winner ? postSteps : losingSteps);
    }
    w.checkCompletion('done', winner.caller);
    const after = w.snapshot();
    assert.equal(after.queue?.status, 'done');
    assert.equal(after.run?.deliveryRef, w.deliveryRef);
    assert.equal(after.executions.length, 1);
    assert.equal(after.usage.measurements.length, 1);
    assert.equal(after.usage.measurements[0]?.billingRunId, w.request.runId);
    assert.equal(after.usage.measurements[0]?.runExecutionId, w.executionId);
    if (own) assert.deepEqual(after.usage, before.usage);
    assert.deepEqual(after.claims, before.claims);
    assert.equal(w.claims(), 1);
    assert.deepEqual(w.posts, [w.renderedPayload]);
    await checkFollowUp(w);
    await expectNoGrant(w);
  });
}

test('disabled usage recording prevents either recovery grant from opening', async t => {
  const w = await visibleSlack(t);
  await expectNoGrant(w, { ...w.request.env, USAGE_RUNTIME_RECORDING: '0' });
});

test('another installation cannot open a Slack recovery grant', async t => {
  const w = await visibleSlack(t);
  const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation', SLACK_TAG_PUBLIC_URL: origin },
    { installationId: 'installation_2' });
  await expectNoGrant(w, env);
});

for (const interruption of ['usage read', 'usage close', 'different receipt', 'lost response', 'late Stop'] as const) {
  test('Slack recovery closes each grant once after ' + interruption, async t => {
    const w = await visibleSlack(t, true);
    const before = w.snapshot();
    const owner = coordinator(w, 'publisher', interruption);
    assert.equal(await recover(owner.request), undefined);
    const held = interruption === 'late Stop';
    const posted = held || interruption === 'lost response';
    assert.deepEqual(owner.steps, posted ? postSteps : interruption === 'different receipt' ? publicationSteps : observationSteps);
    w.checkCompletion(held ? 'held' : 'none');
    const after = w.snapshot();
    if (!posted) {
      assert.deepEqual(after, before);
      assert.deepEqual(w.posts, []);
      assert.equal(w.claims(), 0);
      return;
    }
    assert.equal(after.run?.deliveryStatus, held ? 'delivered' : 'pending');
    assert.equal(after.run?.deliveryRef, held ? w.deliveryRef : null);
    assert.equal(after.queue?.status, 'recovery_required');
    assert.equal(after.queue?.delivered, 0);
    assert.deepEqual(after.usage, before.usage);
    assert.deepEqual(w.posts, [w.renderedPayload]);
    assert.equal(w.claims(), 1);
    await expectNoGrant(w);
  });
}

test('the Slack context write follows the receipt commit before yielding, and publication awaits activity', async t => {
  const w = await visibleSlack(t);
  const { stores: { config, work }, runId } = w.request;
  const permission = w.permission();
  delete permission.productTelemetry;
  const order: string[] = [];
  const transaction: typeof w.db.transaction = w.db.transaction.bind(w.db);
  w.db.transaction = <T>(fn: () => T): T => {
    const value = transaction(fn);
    if (!order.length && work.getRun(runId)?.deliveryStatus === 'delivered') {
      order.push('committed');
      queueMicrotask(() => order.push('yielded'));
    }
    return value;
  };
  const put = config.putSlackPublicContext.bind(config);
  config.putSlackPublicContext = input => {
    const entry = put(input);
    order.push('recorded');
    return entry;
  };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  configureHostedActivity({ async interactiveDelivered(id) {
    order.push(id);
    entered.resolve();
    await release.promise;
  } });
  const publication = publish(permission).then(result => { order.push('returned'); return result; });
  try {
    await Promise.race([entered.promise, publication]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(order.slice(0, 2), ['committed', 'recorded']);
    assert(order.includes('yielded') && order.includes('installation_1'));
    assert(!order.includes('returned'));
    assert.equal(await publish(w.permission()), undefined);
    assert.deepEqual(w.posts, [w.renderedPayload]);
  } finally { release.resolve(); }
  assert.equal(await publication, 'delivered');
  assert.equal(order.at(-1), 'returned');
});

for (const failure of ['context', 'capture', 'activity'] as const) {
  test('a failed Slack ' + failure + ' callback preserves the delivery and the other callbacks', async t => {
    const w = await visibleSlack(t, false, false, failure);
    const usage = w.detail();
    assert.equal(await publish(w.permission()), 'delivered');
    w.checkCompletion('done');
    const after = w.snapshot();
    assert.equal(after.run?.deliveryRef, w.deliveryRef);
    assert.equal(after.queue?.status, 'done');
    assert.deepEqual(after.usage, usage);
    assert.equal(await publish(w.permission()), undefined);
    assert.deepEqual(w.snapshot(), after);
    assert.deepEqual(w.posts, [w.renderedPayload]);
  });
}

test('an echoed Slack reply deleted before acknowledgement stays out of context', async t => {
  const w = await visibleSlack(t);
  const { workspaceId, channelId, threadTs } = w.job.turn;
  const { config } = w.request.stores;
  const permission = w.permission();
  const post = permission.post;
  let deleted = false;
  permission.post = async body => {
    const receipt = await post(body);
    config.putSlackPublicContext({ workspaceId, channelId, rootTs: threadTs, messageTs: w.ts,
      role: 'app', authorName: 'Reader', text: w.answer.text });
    deleted = config.deleteSlackPublicContextMessage(workspaceId, channelId, threadTs, w.ts);
    return receipt;
  };
  assert.equal(await publish(permission), 'delivered');
  assert(deleted);
  w.checkCompletion('done', 'publisher', true);
  assert.deepEqual(w.posts, [w.renderedPayload]);
});

for (const decision of [
  { disposition: 'ignore', reason: 'pure_ack' },
  { disposition: 'react_only', reason: 'pure_ack', reaction: 'agreement', target: 'trigger' },
  { disposition: 'reply', reason: 'classifier_fallback' },
  { disposition: 'work', reason: 'substantive_request', checklist: ['Check details', 'Send files'] },
] as const) {
  test('a late ' + decision.disposition + ' decision cannot replace the original Slack work plan', async t => {
    const w = await visibleSlack(t, true);
    const { turnJobs } = w.request.stores;
    const progress = turnJobs.recordInteractionIntent(w.job.id, decision.disposition === 'work'
      ? { ...decision, checklist: [...decision.checklist] } : decision);
    assert.deepEqual(progress?.interactionIntent, decision);
    const before = w.snapshot();
    assert.equal(await publish(w.permission()), undefined);
    assert.deepEqual(w.snapshot(), before);
    assert.equal(w.claims(), 0);
    assert.deepEqual(w.posts, []);
  });
}

test('a different host receipt cannot authorize publication of the measured answer', async t => {
  const w = await visibleSlack(t);
  const before = w.snapshot();
  const permission = w.permission();
  let read = false;
  permission.publicationHost.readSettlement = async () => {
    read = true;
    return { kind: 'settled', receipt: { ...w.receipt, receiptId: 'another' }, answer: w.answer };
  };
  assert.equal(await publish(permission), undefined);
  assert(read);
  assert.deepEqual(w.snapshot(), before);
  assert.equal(w.claims(), 0);
  assert.deepEqual(w.posts, []);
});

for (const phase of ['claim', 'acknowledgement'] as const) {
  test('lost confirmation of the Slack ' + phase + ' commit cannot lead to another post', async t => {
    const w = await visibleSlack(t);
    const before = w.snapshot();
    const transaction: typeof w.db.transaction = w.db.transaction.bind(w.db);
    let lost = false;
    const confirmed = phase === 'acknowledgement';
    w.db.transaction = <T>(fn: () => T): T => {
      const result = transaction(fn);
      if (!lost && w.committed() && (!confirmed ||
          w.db.get('SELECT delivered FROM turn_jobs WHERE id = ?', w.job.id)?.delivered === 1)) {
        lost = true;
        throw new Error('Lost the return from a committed transaction');
      }
      return result;
    };
    assert.equal(await publish(w.permission()), undefined);
    assert(lost);
    w.checkCompletion('none');
    const after = w.snapshot();
    assert.equal(after.publication, w.digest);
    assert.equal(after.run?.deliveryStatus, confirmed ? 'delivered' : 'pending');
    assert.equal(after.run?.deliveryRef, confirmed ? w.deliveryRef : null);
    assert.equal(after.queue?.status, confirmed ? 'done' : 'recovery_required');
    assert.equal(after.active, !confirmed);
    assert.deepEqual(after.usage, before.usage);
    assert.equal(await publish(w.permission()), undefined);
    assert.deepEqual(w.snapshot(), after);
    assert.equal(w.claims(), 1);
    assert.deepEqual(w.posts, confirmed ? [w.renderedPayload] : []);
  });
}

test('a later turn on the same thread during observation prevents a Slack claim', async t => {
  const w = await visibleSlack(t);
  const before = w.snapshot();
  const permission = w.permission();
  const read = permission.publicationHost.readSettlement;
  const { stores: { turnJobs } } = w.request;
  const turn = { ...w.job.turn, messageTs: w.ts, eventId: 'Ev_later' };
  const id = 'msg:' + turn.channelId + ':' + turn.messageTs;
  let enqueued = false;
  permission.publicationHost.readSettlement = async target => {
    const result = await read(target);
    enqueued = turnJobs.enqueue({
      id, msgKey: id, evtKey: 'evt:' + turn.eventId, runId: 'run_later', executionAuthority: 'ledger',
      turn, assignment: w.job.assignment,
    });
    return result;
  };
  assert.equal(await publish(permission), undefined);
  assert(enqueued);
  assert.equal(turnJobs.getPendingByRunId('run_later')?.id, id);
  assert.deepEqual(w.snapshot(), before);
  assert.equal(w.claims(), 0);
  assert.deepEqual(w.posts, []);
});

for (const fault of ['different channel', 'stale timestamp', 'expired lease', 'lost response'] as const) {
  test('the original Slack post stays pending without replay on ' + fault, async t => {
    const w = await visibleSlack(t, true);
    const before = w.snapshot();
    const permission = w.permission();
    const post = permission.post;
    let clock = Date.now();
    permission.now = () => clock;
    permission.post = async body => {
      const result = await post(body);
      if (fault === 'different channel') return { ...result, deliveryRef: 'slack:C_OTHER:' + w.ts };
      const { channelId, messageTs } = w.job.turn;
      if (fault === 'stale timestamp') return { ...result, deliveryRef: 'slack:' + channelId + ':' + messageTs };
      if (fault === 'lost response') throw new Error('No confirmation');
      clock += 60_000;
      return result;
    };
    assert.equal(await publish(permission), undefined);
    const after = w.snapshot();
    assert.equal(after.publication, w.digest);
    w.checkCompletion('none');
    assert.equal(after.run?.status, 'response_ready');
    assert.equal(after.run?.deliveryStatus, 'pending');
    assert.equal(after.run?.deliveryRef, null);
    assert.equal(after.queue?.status, 'recovery_required');
    assert.equal(after.queue?.attempts, 1);
    assert.equal(after.queue?.delivered, 0);
    assert(after.active && after.presentation?.schemaVersion === 3);
    assert.equal(after.presentation.stream.state, 'fallback');
    assert.equal(after.presentation.stream.messageTs, undefined);
    assert.deepEqual(after.presentation.terminalDelivery, {
      state: 'intended', result: 'answer', operation: { operationId: w.operationId, certainty: 'pending' },
    });
    assert.deepEqual(after.usage, before.usage);
    assert.equal(await publish(w.permission()), undefined);
    assert.deepEqual(w.snapshot(), after);
    assert.equal(w.claims(), 1);
    assert.deepEqual(w.posts, [w.renderedPayload]);
  });
}

for (const change of ['reaction cleanup', 'follow-up', 'installation update', 'Stop', 'fold'] as const) {
  test('a ' + change + ' during a Slack post preserves its confirmed receipt', async t => {
    const w = await visibleSlack(t, true);
    const { request: { stores, runId }, job, db } = w;
    const { workspaceId, channelId, messageTs } = job.turn;
    const key = slackAgentThreadKey(job.turn, job.assignment);
    const original = w.detail();
    const permission = w.permission();
    const post = permission.post;
    let saved: ReturnType<typeof w.snapshot> | undefined;
    permission.post = async body => {
      const result = await post(body);
      if (change === 'reaction cleanup') {
        stores.turnJobs.recordSlackInteractionProgress(job.id, {
          acknowledgment: { channelId, messageTs, name: 'eyes', created: true, cleanup: 'done' },
        });
      } else if (change === 'follow-up') {
        const turn = { ...job.turn, messageTs: w.ts, eventId: 'Ev_later' };
        const id = 'msg:' + channelId + ':' + w.ts;
        assert(stores.turnJobs.enqueue({
          id, msgKey: id, evtKey: 'evt:' + turn.eventId, runId: 'run_later', executionAuthority: 'ledger',
          turn, assignment: job.assignment,
        }));
        stores.slack.setActiveWork(key, id, true);
      } else if (change === 'installation update') {
        const current = stores.config.getWorkspaceInstallation(workspaceId)!;
        stores.config.updateWorkspaceInstallation(workspaceId, { health: 'needs_attention' }, current.revision);
      } else if (change === 'Stop') {
        db.run('UPDATE turn_jobs SET stop_notice_at = ? WHERE id = ?', Date.now(), job.id);
      } else {
        db.run("UPDATE turn_jobs SET fold_json = '{}' WHERE id = ?", job.id);
      }
      saved = w.snapshot();
      return result;
    };
    const keepHeld = change === 'Stop' || change === 'fold';
    assert.equal(await publish(permission), keepHeld ? undefined : 'delivered');
    w.checkCompletion(keepHeld ? 'held' : 'done');
    assert(saved);
    const after = w.snapshot();
    assert.equal(after.run?.deliveryRef, w.deliveryRef);
    assert.equal(after.run?.deliveryStatus, 'delivered');
    assert.equal(after.run?.status, 'settled');
    assert.equal(after.presentation?.stream.messageTs, w.ts);
    assert.deepEqual(after.usage, original);
    assert.equal(after.queue?.status, keepHeld ? 'recovery_required' : 'done');
    assert.equal(after.active, keepHeld || change === 'follow-up');
    assert.equal(after.queue?.progress_json, saved.queue?.progress_json);
    if (keepHeld) assert.deepEqual(after.queue, saved.queue);
    if (change === 'follow-up') assert(stores.turnJobs.getPendingByRunId('run_later'));
    if (change === 'reaction cleanup') {
      assert.equal(stores.turnJobs.getProgress(job.id)?.slackInteraction?.acknowledgment?.cleanup, 'done');
    }
    if (change === 'installation update') {
      assert.equal(stores.config.getWorkspaceInstallation(workspaceId)?.health, 'needs_attention');
    }
    assert.equal(stores.work.listRunExecutions(runId).length, 1);
    assert.deepEqual(w.posts, [w.renderedPayload]);
  });
}

for (const text of ['@here Hello', 'x'.repeat(16_385)]) {
  test('a Slack answer requiring ' + (text.length > 100 ? 'splitting' : 'rewriting') + ' stays held', async t => {
    const w = await visibleSlack(t);
    const before = w.snapshot();
    w.answer.text = text;
    assert.equal(await publish(w.permission()), undefined);
    assert.equal(w.claims(), 0);
    assert.deepEqual(w.posts, []);
    assert.deepEqual(w.snapshot(), before);
  });
}
