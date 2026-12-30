import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { IdentityStoreLogic } from '../src/identity/store.ts';
import { sha256HexNode } from '../src/security/digest.ts';
import { agentAvatarUrl } from '../src/slack/agent-presence/avatar-assets.ts';
import { slackSessionGenerationFromTimestamp } from '../src/slack/claim-store.ts';
import type { SlackPresentationMutation, SlackPresentationOwner } from '../src/slack/run-presentations.ts';
import { slackAgentThreadKey } from '../src/slack/thread-key.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import { workspaceTurnTarget } from '../src/slack/whole-turn-driver.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { workspaceTurnKeyFor, workspaceTurnRecovery } from '../src/slack/workspace-turn-host.ts';
import { prepareWorkspaceTurn } from '../src/slack/workspace-turn.ts';
import { reconcileWorkspaceTurnUsage as reconcile } from '../src/slack/workspace-turn-usage.ts';
import { publishHeldWorkspaceWebReply as publish } from '../src/slack/workspace-web-reply.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { InteractiveUsageRecorder } from '../src/usage/runtime-recorder.ts';
import { createWorkExecutionLifecycle } from '../src/work/executor.ts';
import { opaqueId } from '../src/work/opaque-id.ts';
import { dmTurn } from './helpers/admission-fixture.ts';
import { EVERY_PROVIDER_FUNDED } from './helpers/platform-funding.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

async function heldChat(t: TestContext, owner?: SlackPresentationOwner, platformUrl = '') {
  const db = openStateDb(':memory:');
  const tenancy = { installationId: 'installation_1', organizationId: 'org_1' };
  const env = scopeInstallationEnv({
    CHICKPEA_TENANCY: 'installation', USAGE_RUNTIME_RECORDING: '1', SLACK_TAG_PUBLIC_URL: platformUrl,
  }, tenancy);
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
  if (owner) {
    const installation = stores.config.ensureWorkspaceInstallation({
      workspaceId, transportMode: 'gateway', appId: 'A1', botUserId: 'UBOT', gatewayBindingId: 'binding',
    });
    if (owner.kind !== 'chickpea') {
      stores.config.updateWorkspaceInstallation(workspaceId, { health: 'healthy' }, installation.revision);
    }
  }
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
  const sessionGeneration = slackSessionGenerationFromTimestamp(turn.messageTs);
  const activity = opaqueId('activity', runId + ':' + turnId + ':1');
  const saved = await ports.slackState.admitWebTurn!({
    kind: 'admit', authority, send, admission: {
      evtKey, msgKey: turnId, admission, threadKey: slackAgentThreadKey(turn, assignment),
      turnJob: { id: turnId, msgKey: turnId, evtKey, turn, assignment, runId, executionAuthority: 'legacy' },
      ...(owner && {
        presentation: {
          schemaVersion: 3, sessionGeneration,
          root: { workspaceId, channelId, threadTs: turn.threadTs, requesterUserId: slackUserId },
          owner,
          currentActivity: {
            kind: 'preparing', action: 'Thinking', object: 'the request', family: 'unknown', phase: 'thinking',
            generation: sessionGeneration, sequence: 1, operation: { operationId: activity, certainty: 'pending' },
          },
        } as const,
      }),
    },
  });
  assert(saved.ok && saved.kind === 'admitted' && saved.stored && saved.result.claimed);
  function transition(mutation: SlackPresentationMutation) {
    const current = stores.presentations.get(runId);
    assert(current?.schemaVersion === 3);
    const result = stores.presentations.transition({
      runId, mutation, workBindingGeneration: current.workBindingGeneration, runFencingToken: current.runFencingToken,
      expectedProjectionVersion: current.projectionVersion, expectedStreamState: current.stream.state,
    });
    assert.equal(result.outcome, 'applied');
  }
  if (owner) {
    const operationId = 'session_' + sha256HexNode(runId + ':processing:1').slice(0, 24);
    transition({ kind: 'set_agent_session_desired', desired: 'processing', operationId });
    assert(chat.execute({
      op: 'set_status', workspaceId, channelId,
      status: { method: 'agents.sessions.setStatus', status: 'processing', initiator_user_id: slackUserId },
    }).ok);
    transition({ kind: 'record_agent_session_receipt', operationId, certainty: 'acknowledged', acknowledged: 'processing' });
    transition({ kind: 'select_activity_projection', surface: 'assistant_status' });
    assert(chat.execute({
      op: 'set_status', workspaceId, channelId,
      status: { method: 'assistant.threads.setStatus', status: 'Thinking…', loading_messages: ['Thinking…'] },
    }).ok);
    transition({ kind: 'record_activity_receipt', operationId: activity, certainty: 'acknowledged' });
  }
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
  const original = { target, route: input.route, actorId: membership.id, turnId, conversationKey: input.conversationKey };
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
      current: async () => original,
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
  return {
    request, detail, snapshot, changes, executionId, restart: () => chat.restart(workspaceId, channelId, slackUserId),
    db, chat, person, turn, turnId, transition, answer, original,
  };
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

type Publication = Parameters<typeof publish>[0];

async function visibleChat(
  t: TestContext, expectedUrl?: string, platformUrl?: string, owner: SlackPresentationOwner = { kind: 'chickpea' },
) {
  const held = await heldChat(t, owner, platformUrl);
  const persona = owner.kind === 'selected_agent' ? owner.persona : undefined;
  const completedAt = Date.now();
  const { request, db, turn, turnId, answer, original } = held;
  const { binding: { target, receipt }, stores, runId } = request;
  const chunks = [{ type: 'markdown_text', text: answer.text }];
  const configure = expectedUrl ? '<' + expectedUrl + '/admin/agents/agent_reader|Configure>' : 'Configure';
  const blocks = [{ type: 'context', elements: [
    { type: 'mrkdwn', text: (persona?.name ?? 'Chickpea') + ' | ' + antigravityModel + ' | ' + configure },
  ] }];
  const rendered = JSON.stringify({
    method: 'slack_chat_stream',
    start: {
      channel: turn.channelId, thread_ts: turn.threadTs, recipient_user_id: turn.userId,
      recipient_team_id: turn.workspaceId, chunks,
      ...(persona && { username: persona.name, icon_url: persona.avatarUrl }),
    },
    stop: { blocks }, terminalTaskStatus: 'complete',
  });
  // The owner grants one exact reply. Its receipt must commit or disappear with the local message.
  db.exec('CREATE TEMP TABLE publication (id INTEGER PRIMARY KEY CHECK (id = 1), digest TEXT NOT NULL)');
  const committed = () => db.get('SELECT digest FROM publication')?.digest;
  let claims = 0;
  function permission(allow = true): Publication {
    const current: Publication['publicationHost']['currentInTransaction'] = (subject, recorded) =>
      isDeepStrictEqual(subject, target) && isDeepStrictEqual(recorded, receipt);
    return {
      ...request, completedAt, slack: request.slack!,
      publicationHost: {
        currentInTransaction: current,
        current: async subject => isDeepStrictEqual(subject, target) ? structuredClone(original) : undefined,
        readSettlement: async subject => isDeepStrictEqual(subject, target)
          ? { kind: 'settled', receipt: structuredClone(receipt), answer: structuredClone(answer) } : undefined,
      },
      consumeInTransaction(subject, recorded, digest, sealedAt) {
        claims++;
        return allow && sealedAt === completedAt && current(subject, recorded) && digest === sha256HexNode(rendered) &&
          db.run('INSERT OR IGNORE INTO publication VALUES (1, ?)', digest).changes === 1;
      },
    };
  }
  const snapshot = () => ({
    ...held.snapshot(), usage: held.detail(), publication: committed(), audit: stores.work.listAuditEvents(runId),
    presentation: stores.presentations.get(runId), queue: db.get('SELECT * FROM turn_jobs WHERE id = ?', turnId),
    claims: db.all('SELECT * FROM slack_claims ORDER BY key'), content: db.all('SELECT ref FROM ledger_content ORDER BY ref'),
  });
  return { ...held, completedAt, snapshot, permission, claims: () => claims, committed, chunks, blocks, rendered };
}

test('only one publisher can finish a measured Web Chat reply with the original Work and billing', async t => {
  const w = await visibleChat(t);
  w.request.stores.turnJobs.recordInteractionIntent(w.turnId, { disposition: 'reply', reason: 'substantive_request' });
  assert.equal(await reconcile(w.request), 'recorded');
  const before = w.snapshot();
  const { runId, stores: { work } } = w.request;
  const results = await Promise.all([publish(w.permission()), publish(w.permission())]);
  assert.deepEqual(results.sort(), ['delivered', undefined]);
  const done = w.snapshot();
  assert.equal(done.publication, sha256HexNode(w.rendered));
  assert.equal(done.job.status, 'done');
  assert.equal(done.queue?.delivered, 1);
  assert.equal(done.queue?.attempts, 1);
  assert.deepEqual(done.claims, before.claims);
  assert.deepEqual(done.usage, before.usage);
  assert.equal(done.usage.measurements[0]?.billingRunId, runId);
  assert.equal(done.usage.measurements[0]?.runExecutionId, w.executionId);
  assert.equal(work.listRunExecutions(runId).length, 1);
  assert.equal(done.execution?.modelInvocationStatus, 'settled');
  assert.equal(done.execution?.rawSettlementStatus, 'whole_turn_succeeded');
  assert.equal(done.execution?.finishedAt, w.completedAt);
  assert(done.run);
  assert.equal(done.run.terminalDisposition, 'succeeded');
  assert.equal(done.run.deliveryStatus, 'delivered');
  assert.deepEqual(done.audit.map(e => e.eventType).sort(), [
    ...before.audit.map(e => e.eventType), 'work.execution_settled', 'work.response_recorded',
    'work.delivery_started', 'work.delivery_delivered',
  ].sort());
  assert(done.messages.ok && done.messages.messages?.length === 2);
  assert.equal(done.messages.conversation.statusLine, undefined);
  const reply = done.messages.messages[1]!;
  assert.equal(reply.author, 'UBOT');
  assert.equal(reply.threadTs, w.turn.threadTs);
  assert.equal(reply.text, w.answer.text);
  assert.deepEqual(reply.stream, { state: 'stopped', chunks: w.chunks });
  assert.deepEqual(reply.blocks, w.blocks);
  assert.equal(done.run.deliveryRef, 'slack:' + w.turn.channelId + ':' + reply.ts);
  assert(done.run.policyApprovedOutputRef && done.run.renderedPayloadRef);
  assert.equal(work.getContent(done.run.policyApprovedOutputRef)?.body, reply.text);
  assert.equal(work.getContent(done.run.renderedPayloadRef)?.body, w.rendered);
  const p = done.presentation;
  assert(p?.schemaVersion === 3 && p.terminalDelivery.state === 'intended' && p.cleanup.state === 'required');
  assert.equal(p.stream.state, 'finalized');
  assert.equal(p.stream.messageTs, reply.ts);
  assert.equal(p.terminalDelivery.operation.certainty, 'acknowledged');
  assert.equal(p.agentSession.acknowledged, 'active');
  assert.equal(p.cleanup.operation.certainty, 'acknowledged');
  assert.equal(p.lifecyclePhase, 'settled');
  assert.equal(p.repairRequired, false);
  const changes = w.changes();
  assert.equal(await publish(w.permission()), undefined);
  assert.equal(w.changes(), changes);
  assert.deepEqual(w.snapshot(), done);
  assert.equal(w.claims(), 1);
});

const agentOrigin = 'https://chat.example.invalid';
const reader = {
  name: 'Reader', avatarRevision: 1, avatarUrl: agentAvatarUrl(agentOrigin, 'agent_reader', 1, 'installation_1'),
};

test('a recovered Web Chat reply commits the selected Agent, Work payload and receipt together', async t => {
  const owner = { kind: 'selected_agent', persona: reader } as const;
  const w = await visibleChat(t, agentOrigin, agentOrigin, owner);
  const { stores, runId } = w.request;
  stores.turnJobs.recordInteractionIntent(w.turnId, { disposition: 'reply', reason: 'classifier_fallback' });
  assert.equal(await reconcile(w.request), 'recorded');
  const before = w.snapshot();
  assert(before.presentation?.schemaVersion === 3);
  assert.deepEqual(before.presentation.owner, owner);

  // Observation can open read transactions. Every write, including the
  // permission and the visible message, must belong to one commit.
  const transaction: typeof w.db.transaction = w.db.transaction.bind(w.db);
  const changes = w.changes();
  const writes: number[] = [];
  w.db.transaction = <T>(fn: () => T): T => {
    const initial = w.changes();
    const result = transaction(fn);
    const delta = w.changes() - initial;
    if (delta) writes.push(delta);
    return result;
  };
  try {
    assert.equal(await publish(w.permission()), 'delivered');
  } finally {
    w.db.transaction = transaction;
  }
  assert.deepEqual(writes, [w.changes() - changes]);
  const done = w.snapshot();
  assert.equal(w.claims(), 1);
  assert.equal(done.publication, sha256HexNode(w.rendered));
  assert.deepEqual(done.usage, before.usage);
  assert.equal(done.job.status, 'done');
  assert.equal(done.queue?.attempts, 1);
  assert.equal(done.queue?.delivered, 1);
  assert(done.messages.ok && done.messages.messages?.length === 2);
  const reply = done.messages.messages[1]!;
  assert.equal(reply.author, 'UBOT');
  assert.equal(reply.senderName, reader.name);
  assert.equal(reply.senderAvatar, reader.avatarUrl);
  assert.equal(reply.threadTs, w.turn.threadTs);
  assert.equal(reply.text, w.answer.text);
  assert.deepEqual(reply.stream, { state: 'stopped', chunks: w.chunks });
  assert.deepEqual(reply.blocks, w.blocks);
  assert.equal(done.messages.conversation.statusLine, undefined);
  assert(done.presentation?.schemaVersion === 3 && done.presentation.terminalDelivery.state === 'intended');
  assert.deepEqual(done.presentation.owner, owner);
  assert.equal(done.presentation.stream.messageTs, reply.ts);
  assert.equal(done.presentation.terminalDelivery.operation.certainty, 'acknowledged');
  assert(done.run?.policyApprovedOutputRef && done.run.renderedPayloadRef);
  assert.equal(done.run.deliveryStatus, 'delivered');
  assert.equal(done.run.deliveryRef, 'slack:' + w.turn.channelId + ':' + reply.ts);
  const output = stores.work.getContent(done.run.policyApprovedOutputRef);
  const envelope = stores.work.getContent(done.run.renderedPayloadRef);
  assert.equal(output?.body, reply.text);
  assert.equal(envelope?.body, w.rendered);
  assert.deepEqual([output?.sensitivity, envelope?.sensitivity], ['private', 'private']);
  assert.equal(stores.work.listRunExecutions(runId).length, 1);
});

const otherRevision = agentAvatarUrl(agentOrigin, 'agent_reader', 2, 'installation_1');
const mismatches: Record<string, SlackPresentationOwner> = {
  'Agent app': { kind: 'agent_app', agentName: reader.name },
  'Agent name': { kind: 'selected_agent', persona: { ...reader, name: 'Writer' } },
  'avatar revision': { kind: 'selected_agent', persona: { ...reader, avatarRevision: 2 } },
  'avatar path': { kind: 'selected_agent', persona: { ...reader, avatarUrl: otherRevision } },
  'stale avatar': { kind: 'selected_agent', persona: { ...reader, avatarRevision: 2, avatarUrl: otherRevision } },
  'other Agent': { kind: 'selected_agent', persona: {
    ...reader, avatarUrl: agentAvatarUrl(agentOrigin, 'agent_writer', 1, 'installation_1'),
  } },
  'other installation': { kind: 'selected_agent', persona: {
    ...reader, avatarUrl: agentAvatarUrl(agentOrigin, 'agent_reader', 1, 'installation_2'),
  } },
  'other origin': { kind: 'selected_agent', persona: {
    ...reader, avatarUrl: agentAvatarUrl('https://other.example.invalid', 'agent_reader', 1, 'installation_1'),
  } },
};
for (const [field, owner] of Object.entries(mismatches)) {
  test('Web Chat withholds a mismatched frozen sender before consuming permission / ' + field, async t => {
    // The fixture permits the bytes for this owner. Core must reject the
    // mismatch against the admitted Agent before asking for that permission.
    const w = await visibleChat(t, agentOrigin, agentOrigin, owner);
    assert.equal(await reconcile(w.request), 'recorded');
    const before = w.snapshot();
    assert(before.presentation?.schemaVersion === 3);
    assert.deepEqual(before.presentation.owner, owner);
    const changes = w.changes();
    assert.equal(await publish(w.permission()), undefined);
    assert.equal(w.claims(), 0);
    assert.equal(w.changes(), changes);
    assert.deepEqual(w.snapshot(), before);
  });
}

for (const source of ['stored', 'platform', 'explicit', 'omitted']) {
  test('a recovered Web Chat footer uses the ordinary ' + source + ' origin', async t => {
    const url = 'https://' + source + '.example.invalid';
    const w = await visibleChat(t, source === 'omitted' ? undefined : url, source === 'platform' ? ' ' + url + '// ' : '');
    w.request.stores.settings.setSetting('slack.publicUrl', source === 'stored' ? url + '/' : 'https://other.example.invalid');
    w.request.stores.turnJobs.recordInteractionIntent(w.turnId, { disposition: 'reply', reason: 'classifier_fallback' });
    assert.equal(await reconcile(w.request), 'recorded');
    const permission = w.permission();
    if (source === 'explicit' || source === 'omitted') permission.publicUrl = source === 'explicit' ? url : null;
    assert.equal(await publish(permission), 'delivered');
    const { messages } = w.snapshot();
    assert(messages.ok);
    assert.deepEqual(messages.messages?.[1]?.blocks, w.blocks);
    assert.equal(w.committed(), sha256HexNode(w.rendered));
  });
}

test('a changed Configure destination withholds the recovered reply before consuming permission', async t => {
  const url = 'https://original.example.invalid';
  const w = await visibleChat(t, url);
  const { settings } = w.request.stores;
  settings.setSetting('slack.publicUrl', url);
  assert.equal(await reconcile(w.request), 'recorded');
  const permission = w.permission();
  const before = w.snapshot();
  const read = permission.publicationHost.readSettlement;
  permission.publicationHost.readSettlement = async target => {
    const result = await read(target);
    settings.setSetting('slack.publicUrl', 'https://changed.example.invalid');
    return result;
  };
  assert.equal(await publish(permission), undefined);
  assert.equal(settings.getSetting('slack.publicUrl'), 'https://changed.example.invalid');
  assert.deepEqual(w.snapshot(), before);
  assert.equal(w.claims(), 0);
});

test('publication needs a current reply grant even when usage observation remains authorized', async t => {
  const w = await visibleChat(t);
  assert.equal(await reconcile(w.request), 'recorded');
  const before = w.snapshot();
  const permission = w.permission();
  const read = t.mock.method(permission.publicationHost, 'readSettlement');
  permission.publicationHost.currentInTransaction = () => false;
  assert.equal(await publish(permission), undefined);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(w.claims(), 0);
  assert.deepEqual(w.snapshot(), before);
});

test('a recorded Stop notice prevents recovery even without a pending interaction', async t => {
  const w = await visibleChat(t);
  assert.equal(await reconcile(w.request), 'recorded');
  w.db.run('UPDATE turn_jobs SET stop_notice_at = ? WHERE id = ?', Date.now(), w.turnId);
  const before = w.snapshot();
  assert.equal(await publish(w.permission()), undefined);
  assert.equal(w.claims(), 0);
  assert.deepEqual(w.snapshot(), before);
});

test('publication cannot fill missing usage or consume a grant for an earlier terminal intent', async t => {
  const w = await visibleChat(t);
  const admitted = w.snapshot();
  assert.equal(await publish(w.permission()), undefined);
  assert.deepEqual(w.snapshot(), admitted);
  assert.equal(await reconcile(w.request), 'recorded');
  w.transition({ kind: 'record_terminal_delivery_intent', operationId: 'prior_answer', result: 'answer' });
  const prior = w.snapshot();
  assert.equal(await publish(w.permission()), undefined);
  assert.deepEqual(w.snapshot(), prior);
  assert.equal(w.claims(), 0);
});

test('a queued interaction outside the original execution prevents a recovered answer', async t => {
  const w = await visibleChat(t);
  assert.equal(await reconcile(w.request), 'recorded');
  w.request.stores.turnJobs.recordInteractionIntent(w.turnId, {
    disposition: 'work', reason: 'substantive_request', checklist: ['Look up an order'],
  });
  const before = w.snapshot();
  assert.equal(await publish(w.permission()), undefined);
  assert.deepEqual(w.snapshot(), before);
  assert.equal(w.claims(), 0);
});

test('a different token count in the recovered result cannot replace the original measurement', async t => {
  const w = await visibleChat(t);
  assert.equal(await reconcile(w.request), 'recorded');
  const measured = w.snapshot();
  const permission = w.permission();
  const read = permission.publicationHost.readSettlement;
  permission.publicationHost.readSettlement = async target => {
    const result = await read(target);
    if (result) result.answer.usage = { inputTokens: 8, outputTokens: 4, totalTokens: 12 };
    return result;
  };
  assert.equal(await publish(permission), undefined);
  assert.deepEqual(w.snapshot(), measured);
  assert.equal(w.claims(), 0);
});

for (const conflict of ['newer send', 'Stop']) {
  test('a ' + conflict + ' while reading the sealed Web Chat reply prevents publication', async t => {
    const w = await visibleChat(t);
    assert.equal(await reconcile(w.request), 'recorded');
    const permission = w.permission();
    const read = permission.publicationHost.readSettlement;
    let after: ReturnType<typeof w.snapshot> | undefined;
    permission.publicationHost.readSettlement = async target => {
      const result = await read(target);
      if (!after) {
        if (conflict === 'Stop') {
          assert.deepEqual(w.chat.panel({
            op: 'answer', action: 'stop', person: w.person, key: 'stop', fingerprint: 'hold', owner: 'first',
          }), { ok: true, op: 'answer', state: 'reserved' });
        } else {
          assert(w.chat.appendPersonMessage({
            workspaceId: w.turn.workspaceId, channelId: w.turn.channelId, clientMessageId: 'next', text: 'And tomorrow?',
          }).ok);
        }
        after = w.snapshot();
      }
      return result;
    };
    assert.equal(await publish(permission), undefined);
    assert(after);
    assert.deepEqual(w.snapshot(), after);
    assert.equal(w.claims(), 0);
  });
}

test('a replacement cannot move the original completion time or swap the launch during observation', async t => {
  const w = await visibleChat(t);
  assert.equal(await reconcile(w.request), 'recorded');
  const before = w.snapshot();
  const { observedAt } = before.usage.measurements[0]!;
  for (const completedAt of [0, observedAt + 1, Number.NaN]) {
    assert.equal(await publish({ ...w.permission(), completedAt }), undefined);
  }
  const request = w.permission();
  const read = request.publicationHost.readSettlement;
  request.publicationHost.readSettlement = async target => {
    const result = await read(target);
    request.binding = { ...request.binding, memoryEpoch: 2 };
    return result;
  };
  assert.equal(await publish(request), undefined);
  assert.equal(w.claims(), 0);
  assert.deepEqual(w.snapshot(), before);
});

test('a last-moment refusal leaves no Web Chat reply or partial settlement', async t => {
  const w = await visibleChat(t);
  assert.equal(await reconcile(w.request), 'recorded');
  const before = w.snapshot();
  assert.equal(await publish(w.permission(false)), undefined);
  assert.equal(w.claims(), 1);
  assert.deepEqual(w.snapshot(), before);
});

for (const [stage, statement] of Object.entries({
  grant: 'INSERT ON publication',
  settlement: "UPDATE OF outcome ON run_executions WHEN NEW.outcome = 'succeeded'",
  claim: "UPDATE OF delivery_status ON runs WHEN NEW.delivery_status = 'pending'",
  message: "INSERT ON web_chat_messages WHEN NEW.author = 'UBOT'",
  stream: "UPDATE OF stream_state ON web_chat_messages WHEN NEW.stream_state = 'stopped'",
  presentation: "UPDATE OF stream_state ON slack_run_presentations WHEN NEW.stream_state = 'finalized'",
  delivery: "UPDATE OF delivery_status ON runs WHEN NEW.delivery_status = 'delivered'",
  queue: 'UPDATE OF delivered ON turn_jobs WHEN NEW.delivered = 1',
})) {
  test('a failed ' + stage + ' write rolls back the entire Web Chat publication', async t => {
    const w = await visibleChat(t);
    assert.equal(await reconcile(w.request), 'recorded');
    const before = w.snapshot();
    w.db.exec("CREATE TEMP TRIGGER interrupt AFTER " + statement + " BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    const run = w.db.run.bind(w.db);
    let interrupted = false;
    w.db.run = (...args) => {
      try { return run(...args); }
      catch (error) {
        if (error instanceof Error && error.message.includes('interrupted')) interrupted = true;
        throw error;
      }
    };
    assert.equal(await publish(w.permission()), undefined);
    assert(interrupted);
    assert.equal(w.claims(), 1);
    assert.deepEqual(w.snapshot(), before);
  });
}

test('losing confirmation after commit leaves one durable Web Chat reply and no second authorization', async t => {
  const w = await visibleChat(t);
  assert.equal(await reconcile(w.request), 'recorded');
  const measured = w.detail();
  const transaction: typeof w.db.transaction = w.db.transaction.bind(w.db);
  let lost = false;
  w.db.transaction = <T>(fn: () => T): T => {
    const result = transaction(fn);
    if (!lost && w.committed()) {
      lost = true;
      throw new Error('Lost confirmation after commit');
    }
    return result;
  };
  assert.equal(await publish(w.permission()), undefined);
  assert(lost);
  const after = w.snapshot();
  assert.equal(after.job.status, 'done');
  assert(after.messages.ok && after.messages.messages?.length === 2);
  assert.equal(after.messages.messages[1]?.text, w.answer.text);
  assert.deepEqual(after.usage, measured);
  assert.equal(await publish(w.permission()), undefined);
  assert.deepEqual(w.snapshot(), after);
  assert.equal(w.claims(), 1);
});
