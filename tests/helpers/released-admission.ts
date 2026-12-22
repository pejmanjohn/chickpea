// Also loaded inside the main archive. Each writer admits the same signed
// deliveries and runs the same model and Slack doubles through its own stores.
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { WebClient } from '@slack/web-api';

import { createSlackTurnInput, serializeSlackTurnInput, parseSlackTurnInput } from '../../src/agents/turn-input.ts';
import { CHICKPEA_AGENT_ID } from '../../src/config/agent-id.ts';
import { saveConnectionAccountSecret, resolveConnectionAccountSecret } from '../../src/config/connector-secrets.ts';
import { effectiveSlackConfigFromAssignment } from '../../src/config/effective-config.ts';
import type { PlatformEnv } from '../../src/config/state-backend.ts';
import { WORKSPACE_SLACK_INSTALLATION_ID } from '../../src/config/types.ts';
import { deliverManagementReceiptToSlack, drainManagementReceiptOutbox } from '../../src/management/receipts.ts';
import { resolveSlackInstallationCredentials, invalidateSlackInstallationCredentialCache } from '../../src/slack/installation-credentials.ts';
import { runTurn } from '../../src/slack/run-turn.ts';
import { slackAgentThreadKey } from '../../src/slack/thread-key.ts';
import { validatePresentCards } from '../../src/slack/ui/presentation-tools.ts';
import { displaySurfaceId } from '../../src/slack/ui/surface.ts';
import { DoSqlStateDb } from '../../src/state/do-state-db.ts';
import { buildTagStateStores, localGatewayAppStores, type TagStateStores } from '../../src/state/tag-state-stores.ts';
import { COMPOSIO_CONNECTOR_PRICE_VERSION } from '../../src/usage/connectors/pricing.ts';
import { modelRequestRecord, NO_PROVIDER_REPORT, usageInstallationId } from '../../src/usage/model-requests.ts';
import { InteractiveUsageRecorder } from '../../src/usage/runtime-recorder.ts';
import { ShadowWorkLifecycle } from '../../src/work/lifecycle.ts';
import type { RunId } from '../../src/work/types.ts';
import { withCompiler } from '../fixtures/released-plans/compiler.ts';
import { DM, WORKER_MENTION, withDirectWorker, type DirectWorker } from './direct-worker.ts';
import type { FakeObjectStorage } from './installation-objects.ts';

const reply = { ...DM, ts: '6000.000200', thread_ts: DM.ts, text: 'And since Monday?' };
const removed = { ...reply, ts: '6000.000250', text: 'Withdrawn' };
const edit = { type: 'message', subtype: 'message_changed', channel: DM.channel, channel_type: DM.channel_type,
  message: { ...reply, text: 'And since Tuesday?', edited: { user: DM.user, ts: '6000.000300' } }, previous_message: reply };
const deletion = { type: 'message', subtype: 'message_deleted', channel: DM.channel, channel_type: DM.channel_type,
  ts: '6000.000500', deleted_ts: removed.ts, previous_message: removed };

async function admit(worker: DirectWorker) {
  const { config } = worker.stores;
  const { workspaceId } = config.listWorkspaceInstallations()[0]!;
  const agent = config.getAgent(CHICKPEA_AGENT_ID);
  const thread = [workspaceId, DM.channel, DM.ts] as const;
  config.putAgentThreadRoute({ workspaceId, channelId: DM.channel, threadTs: DM.ts,
    agentId: agent.id, agentGeneration: agent.configurationGeneration ?? agent.revision });
  async function send(delivery: Record<string, unknown>) {
    const kept: Promise<unknown>[] = [];
    const response = await worker.deliver(worker.event(delivery), {
      waitUntil: promise => kept.push(promise), passThroughOnException() {}, props: {},
    });
    assert.equal(response.status, 200);
    await Promise.all(kept);
  }
  for (const event of [DM, WORKER_MENTION, reply, removed, edit, deletion, removed]) await send(event);
  const messages = config.listSlackPublicContext(...thread);
  await send(deletion);
  assert.ok(!config.listSlackPublicContext(...thread).some(row => row.messageTs === removed.ts));
  assert.ok(messages.some(row => row.text === edit.message.text));
  assert.deepEqual(worker.failures, []);
  const fence = { workspace_id: workspaceId, channel_id: DM.channel, root_ts: DM.ts, message_ts: removed.ts, updated_at: Date.now() };
  return { workspaceId, fence, replayed: messages.some(row => row.messageTs === removed.ts) };
}

function reserveSlackCalls({ presentations }: TagStateStores, workspaceId: string) {
  return [
    presentations.reserveAppend(workspaceId),
    presentations.reserveActivityStatus(workspaceId),
    presentations.reserveSlackRead(workspaceId, 'conversations.history'),
    presentations.reserveSlackRead(workspaceId, 'conversations.replies'),
  ];
}

async function execute(worker: DirectWorker) {
  const { stores, env } = worker;
  const { turnJobs, usage, work } = stores;
  const ports = localGatewayAppStores(stores);
  const jobs = turnJobs.listPending();
  const job = jobs.find(row => row.turn.messageTs === DM.ts)!;
  assert.ok(job.runId);
  const { turn, assignment, id, runId } = job;
  const { channelId, workspaceId, threadTs } = turn;
  const { agentId } = assignment;
  reserveSlackCalls(stores, workspaceId);
  // Age a completed operation into daily usage using the real retention pass.
  const then = Date.now() - 100 * 86_400_000;
  const prior = new InteractiveUsageRecorder({
    turn: { ...turn, messageTs: String(Math.floor(then / 1000)) + '.000100' }, assignment, requestedModel: assignment.model!,
    operationId: 'earlier', executionId: 'earlier-execution', store: ports.usage, now: () => then + 100,
  });
  await prior.admit();
  await prior.recordSuccess({ text: 'Done.', requestedModel: assignment.model!, returnedModel: null,
    reportedUsage: { inputTokens: 12, outputTokens: 2, totalTokens: 14 }, usageCompleteness: 'complete' });
  usage.cleanupRetention(Date.now());
  const ok = async () => ({ ok: true, messages: [], ts: '6001.000100', channel: channelId });
  const client = { apiCall: ok, assistant: { threads: { setStatus: ok, setTitle: ok } },
    conversations: { replies: ok, history: ok }, reactions: { add: ok, remove: ok },
    chat: { postMessage: ok, startStream: ok, appendStream: ok, stopStream: ok, update: ok, delete: ok },
  } as unknown as WebClient;
  let calls = 0;
  const outcomes: string[] = [];
  const requestId = 'request_reply';
  await runTurn(turn, assignment, env, {
    client, appStores: ports, settingsStore: ports.settings, workStore: ports.work, usageStore: ports.usage,
    usageRecordingEnabled: true, turnId: id, runId, runAttempt: 1, publicUrl: null,
    onRuntimePlan(plan) {
      const frozen = turnJobs.freezeRuntimePlan(id, plan);
      turnJobs.stageTurnInput(serializeSlackTurnInput(createSlackTurnInput({
        turnJobId: id, instanceId: frozen.instanceId, runtimePlan: frozen.runtimePlan,
      })));
      return frozen;
    },
    onDelivered(outcome) { outcomes.push(outcome ?? 'succeeded'); },
    async agentPrompt({ onConversationChunk, workCorrelation, executionPrepared }) {
      await executionPrepared;
      assert.ok(workCorrelation);
      calls++;
      const submission = 'submission';
      const chunk = (body: Record<string, unknown>, index: number) => onConversationChunk?.({
        conversationId: 'thread', messageId: 'answer', toolCallId: 'card', position: { batch: 1, index }, ...body,
      } as Parameters<NonNullable<typeof onConversationChunk>>[0], submission);
      chunk({ type: 'tool-input', toolName: 'update_card', input: {} }, 0);
      chunk({ type: 'tool-output', output: { ok: true } }, 1);
      const text = 'Done.';
      const record = modelRequestRecord({
        ...NO_PROVIDER_REPORT, requestId, purpose: 'reply', fundingSource: 'customer', finishedAt: Date.now(),
        attribution: { installationId: usageInstallationId(env), runId, attemptId: workCorrelation.runExecutionId, agentId },
        route: 'local-stub', model: 'chickpea', message: {
          role: 'assistant', api: 'openai-completions', provider: 'local-stub', model: 'chickpea',
          stopReason: 'stop', timestamp: Date.now(), content: [{ type: 'text', text }],
          usage: { input: 12, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 14,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        },
      });
      usage.recordModelRequest(record);
      return { text, requestedModel: assignment.model!, returnedModel: null,
        reportedUsage: { inputTokens: record.inputTokens, outputTokens: record.outputTokens.total, totalTokens: 14 },
        usageCompleteness: 'complete' };
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(outcomes, ['succeeded']);
  assert.equal(work.getRun(runId as RunId)?.deliveryStatus, 'delivered');
  assert.equal(usage.getOperation(id)?.operation.status, 'completed');
  assert.ok(usage.getModelRequest(requestId));
  assert.equal(usage.getRunSteps(id)?.steps.length, 1);
  const now = Date.now();
  usage.reserveConnectorQuota({ workspaceId, adapterId: 'composio', toolkit: 'gmail', bucket: 'general_units',
    units: 1, limit: 100, periodStart: now, periodEnd: now + 86_400_000, reservationId: 'connector:attempt:general_units' });
  usage.recordConnectorUsage({
    attemptId: 'connector_attempt', workspaceId, agentId, connectionAccountId: 'connection_reports', operationId: id,
    runId, runExecutionId: work.latestRunExecution(runId as RunId)!.id, adapterId: 'composio', toolkit: 'gmail',
    capability: 'gmail.messages.search', providerTool: 'GMAIL_FETCH_EMAILS', providerVersion: '20260817_00',
    effectClass: 'read', outcome: 'success', retryClassification: 'none', startedAt: now, finishedAt: now + 125,
    latencyMs: 125, remoteCallCount: 1, providerToolCallCount: 1, resultBytes: 256, httpStatus: null,
    rateLimitRemaining: 500, retryAfterMs: null, providerLogId: 'log', priceVersionId: COMPOSIO_CONNECTOR_PRICE_VERSION.id,
    estimatedCostMicros: 600, estimateCurrency: 'USD',
  });
  assert.ok(turnJobs.readTurnInputJson(id));
  turnJobs.markDelivered(id);
  const surfaceId = displaySurfaceId(id, 0);
  stores.uiSurfaces.put({
    id: surfaceId, namespace: 'ui', workspaceId, channelId, threadTs, conversationThreadTs: threadTs, conversationKind: 'im',
    agentId, turnJobId: id, requesterUserId: turn.userId,
    spec: { kind: 'cards', cards: validatePresentCards({ caption: 'Plan', cards: [{ title: 'Step one', actions: [{ label: 'Approve' }] }] }) },
    status: 'open', createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60_000,
  });
  return { id, runId: runId as RunId, requestId, surfaceId };
}

async function memberAndBoard(stores: TagStateStores, workspaceId: string) {
  const { identity } = stores;
  const owner = identity.listMemberships()[0]!;
  const { organizationId } = owner;
  const invitation = identity.createInvitation({
    organizationId, slackTeamId: workspaceId, slackUserId: 'U2', role: 'admin',
    locatorHash: 'a'.repeat(64), inviterMembershipId: owner.id,
  });
  const member = identity.consumeInvitation({
    invitationId: invitation.id, locatorHash: 'a'.repeat(64), slackTeamId: workspaceId, slackUserId: 'U2',
    betterAuthUserId: 'user_admin', betterAuthMembershipId: 'membership_admin',
  });
  const subject = { organizationId, userId: member.user.id, membershipId: member.membership.id };
  const introduction = { organizationId, userId: subject.userId, workspaceId, slackUserId: 'U2',
    trigger: 'first_interaction' as const, at: Date.now() };
  assert.ok(stores.management.claimIntroduction(introduction).created);
  identity.setMembershipAccessOverlay({ membershipId: subject.membershipId, organizationId, accessStatus: 'active' });
  identity.recordAuthRateFailure('sign-in', 'e'.repeat(64), Date.now());
  const token = identity.createPersonalToken({ ...subject, tokenHash: 'b'.repeat(64), prefix: 'testadmin123', label: 'Admin' });
  identity.createBrowserSession({ ...subject, personalTokenId: token.id, sessionHash: 'c'.repeat(64),
    prefix: 'testsession1', expiresAt: Date.now() + 60_000 });
  stores.management.reserveRequest({ organizationId, operationId: 'update_memory', actorUserId: subject.userId,
    actorMembershipId: subject.membershipId, originKey: 'mcp:client', idempotencyKey: 'memory', digest: 'd'.repeat(64),
    operations: [{ itemId: 'memory', kind: 'update_agent_memory', agentId: CHICKPEA_AGENT_ID, expectedRevision: 0,
      body: 'Prefer short summaries.' }], at: Date.now() });
  const board = await stores.board();
  const scope = { kind: 'channel' as const, workspaceId, channelId: WORKER_MENTION.channel };
  const at = Date.now();
  const { task } = board.createTask({ organizationId, scope,
    slackBinding: { workspaceId, channelId: scope.channelId, threadTs: WORKER_MENTION.ts }, sourceVisibility: 'public', idempotencyKey: 'create', at,
    actor: { kind: 'agent', agentId: CHICKPEA_AGENT_ID, label: 'Helper' }, title: 'Prepare summary', body: 'List changes.' });
  const action = { organizationId, taskId: task.id, at, actor: { kind: 'member' as const, membershipId: subject.membershipId, label: 'Admin' } };
  board.claimTask({ ...action, idempotencyKey: 'claim' });
  board.updateTask({ ...action, idempotencyKey: 'progress', action: 'progress', text: 'Reviewing.' });
  return { introduction, tokenId: token.id, membershipId: subject.membershipId, organizationId, scope, taskId: task.id };
}

async function connectorReceipt(stores: TagStateStores, workspaceId: string) {
  const { settings, management, identity } = localGatewayAppStores(stores);
  await saveConnectionAccountSecret('secret_report', 'synthetic', undefined, settings);
  const now = Date.now();
  await management.putOutbox({
    outboxId: 'receipt_connector', operationId: 'setup_connector',
    destination: { kind: 'thread', workspaceId, channelId: DM.channel, threadTs: DM.ts },
    receipt: { kind: 'connector_connected', setupOperationId: 'setup_connector', connector: 'Reports', toolkit: 'reports',
      agentId: CHICKPEA_AGENT_ID, agentName: 'Helper', ownerKind: 'member', accessLane: 'read', completedAt: now },
    status: 'pending', attempts: 0, nextAttemptAt: now, createdAt: now, updatedAt: now,
  });
  let posts = 0;
  const client = { chat: { async postMessage() { posts++; return { ok: true, ts: '6001.000200' }; } } } as unknown as WebClient;
  const summary = await drainManagementReceiptOutbox({ management, now: Date.now,
    deliver: record => deliverManagementReceiptToSlack(record, { identity,
      resolveInstallation: async () => ({ workspaceId, transportMode: 'direct', sharedAppReads: false, botUserId: 'UBOT', client }),
    }),
  });
  assert.equal(posts, 1);
  assert.equal(summary.delivered, 1);
}

const output = { approvedOutput: 'Saved answer', renderedPayload: '{"text":"Saved answer"}' };

function lifecycle(stores: TagStateStores, runId: RunId, attemptNumber: number) {
  const execution = stores.work.latestRunExecution(runId);
  return new ShadowWorkLifecycle({
    runId, attemptNumber, store: localGatewayAppStores(stores).work, mode: 'enforce', routeEvidence: {},
    sensitivity: 'public', agentName: CHICKPEA_AGENT_ID, canonicalModel: 'local-stub/chickpea',
    ...(execution && { resumedExecution: execution }),
  });
}

async function resume(stores: TagStateStores) {
  const job = stores.turnJobs.listPending().find(row => row.turn.messageTs === WORKER_MENTION.ts)!;
  const runId = job.runId as RunId;
  const activeKey = slackAgentThreadKey(job.turn, job.assignment);
  stores.slack.setActiveWork(activeKey, job.id, true);
  const first = lifecycle(stores, runId, 1);
  await first.prepareExecution(job.turn.text);
  await first.markInvoked();
  await first.settleExecution({ outcome: 'succeeded', rawStatus: 'flue_succeeded' });
  // Lose the runner just before delivery. Its replacement posts the saved
  // answer and stops before confirming the stream to the ledger.
  const retry = lifecycle(stores, runId, 2);
  assert.equal(await retry.prepareExecution('unused'), job.turn.text);
  assert.equal(retry.executionId, first.executionId);
  const attempt = await retry.beforeDelivery({ method: 'slack_chat_stream', ...output });
  assert.ok(attempt);
  assert.equal(stores.work.getRun(runId)?.deliveryAttemptId, attempt);
  return { runId, attempt, activeKey, executionId: retry.executionId };
}

export async function directWorkload(t: TestContext, storage: FakeObjectStorage) {
  return withCompiler(async () => {
    async function write(worker: DirectWorker) {
      const { stores } = worker;
      const admission = await admit(worker);
      const { workspaceId } = admission;
      const executed = await execute(worker);
      const resumed = await resume(stores);
      await connectorReceipt(stores, workspaceId);
      const member = await memberAndBoard(stores, workspaceId);
      const env = Object.fromEntries(Object.entries(worker.env).filter(([key]) => key.startsWith('CHICKPEA_CREDENTIAL_'))) as PlatformEnv;
      return { env, ...admission, executed, resumed, member };
    }
    let result!: Awaited<ReturnType<typeof write>>;
    await withDirectWorker(t, async worker => { result = await write(worker); }, { storage });
    return result;
  });
}

export async function readDirect(storage: FakeObjectStorage, ids: Awaited<ReturnType<typeof directWorkload>>) {
  return withCompiler(async () => {
    const db = new DoSqlStateDb(storage.asDurableObjectStorage());
    const stores = buildTagStateStores(db, ids.env, { gatewayLeaseOwner: 'reader' });
    const { work, turnJobs, usage, identity, management, slack } = stores;
    const { executed, resumed, member } = ids;
    invalidateSlackInstallationCredentialCache();
    const credentials = await resolveSlackInstallationCredentials(WORKSPACE_SLACK_INSTALLATION_ID, ids.env,
      { state: localGatewayAppStores(stores).identity, env: ids.env });
    assert.equal(credentials.botUserId, 'UBOT');
    invalidateSlackInstallationCredentialCache();
    const pending = work.getRun(resumed.runId)!;
    assert.equal(pending.deliveryStatus, 'pending');
    assert.equal(pending.deliveryAttemptId, resumed.attempt);
    const started = work.listAuditEvents(resumed.runId).filter(event => event.eventType === 'work.delivery_started');
    assert.equal(started.length, 1);
    assert.equal(started[0]!.eventId, 'work:delivery_started:' + resumed.attempt);
    assert.equal(started[0]!.idempotencyKey, started[0]!.eventId);
    assert.deepEqual(JSON.parse(started[0]!.metadataJson), { deliveryAttemptId: resumed.attempt, runId: resumed.runId });
    const recovery = lifecycle(stores, resumed.runId, 3);
    await recovery.prepareExecution('unused');
    const attemptId = await recovery.beforeDelivery({ method: 'slack_chat_stream_recover', ...output });
    assert.equal(attemptId, resumed.attempt);
    await recovery.afterDelivery({ attemptId, outcome: 'delivered', deliveryRef: 'receipt_stream' });
    const delivered = work.getRun(resumed.runId)!;
    assert.equal(delivered.deliveryStatus, 'delivered');
    assert.equal(delivered.status, 'settled');
    assert.equal(delivered.deliveryRef, 'receipt_stream');
    assert.equal(work.listAuditEvents(resumed.runId).filter(event => event.eventType === 'work.delivery_started').length, 1);
    assert.equal(work.listRunExecutions(resumed.runId).length, 1);
    const board = await stores.board();
    assert.equal(management.claimIntroduction(member.introduction).created, false);
    assert.equal(management.getOutboxForOperation('setup_connector')?.status, 'delivered');
    assert.equal(identity.listMemberships().length, 2);
    assert.equal(identity.findBrowserSessions('testsession1').length, 1);
    assert.equal(usage.getModelRequest(executed.requestId)?.inputTokens, 12);
    assert.equal(usage.getRunSteps(executed.id)?.steps[0]?.tool, 'update_card');
    assert.ok(slack.isActiveWork(resumed.activeKey));
    const { organizationId, taskId, scope } = member;
    const secret = await resolveConnectionAccountSecret({ secretRefId: 'secret_report' }, undefined, localGatewayAppStores(stores).settings);
    assert.equal(secret, 'synthetic');
    const threads = db.all('SELECT key FROM slack_threads').map(row => slack.has(String(row.key)));
    const duplicates = db.all('SELECT key FROM slack_claims').map(row => slack.claim(String(row.key)));
    assert.ok(threads.every(Boolean) && !duplicates.some(Boolean));
    const snapshots = db.all('SELECT thread_key FROM agent_snapshots').map(row => stores.snapshots.get(String(row.thread_key)));
    return {
      presentations: db.all('SELECT run_id FROM slack_run_presentations').map(row => stores.presentations.get(String(row.run_id))),
      reservations: reserveSlackCalls(stores, ids.workspaceId), change: management.getRequest('update_memory'),
      connectors: usage.summarizeConnectorUsage({ workspaceId: ids.workspaceId, from: Date.now(), to: Date.now() + 1000 }),
      delivered, executions: work.listRunExecutions(resumed.runId), settled: work.getRun(executed.runId),
      executed: work.listRunExecutions(executed.runId), activity: slack.isActiveWork(resumed.activeKey),
      request: usage.getModelRequest(executed.requestId), operation: usage.getOperation(executed.id),
      credentials: usage.listCredentials(), steps: usage.getRunSteps(executed.id),
      threads, duplicates, config: work.getConfigRevision(delivered.configRevisionId),
      snapshots, input: parseSlackTurnInput(turnJobs.readTurnInputJson(executed.id)!),
      assignments: turnJobs.listPending().map(row => effectiveSlackConfigFromAssignment(row.assignment)),
      surface: stores.uiSurfaces.get(executed.surfaceId), receipt: management.getOutboxForOperation('setup_connector'),
      invitations: identity.listInvitations(), memberships: identity.listMemberships(), identities: identity.listExternalIdentities(),
      access: identity.getMembershipAccessOverlay(member.membershipId), rate: identity.getAuthRateLimit('sign-in', 'e'.repeat(64)),
      token: identity.getPersonalToken(member.tokenId), sessions: identity.findBrowserSessions('testsession1'),
      boardOutbox: board.listDueOutbox(Date.now()),
      task: board.getTask(organizationId, taskId, Date.now()), messages: board.listMessages(organizationId, taskId),
      events: board.listEvents({ organizationId, scopes: [scope], taskId }),
    };
  });
}
