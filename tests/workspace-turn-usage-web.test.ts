import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { configureHostedActivity, resetHostedActivityForTests } from '../src/config/hosted-activity.ts';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { IdentityStoreLogic } from '../src/identity/store.ts';
import { agentMemoryPromptBlock } from '../src/memory/runtime.ts';
import { sha256HexNode } from '../src/security/digest.ts';
import { agentAvatarUrl } from '../src/slack/agent-presence/avatar-assets.ts';
import { slackSessionGenerationFromTimestamp } from '../src/slack/claim-store.ts';
import { assembleRetainedSlackContext, recordAcceptedSlackHumanMessage } from '../src/slack/public-context.ts';
import type { SlackPresentationMutation, SlackPresentationOwner } from '../src/slack/run-presentations.ts';
import { slackContextSinceWatermark } from '../src/slack/thread-continuity.ts';
import { slackAgentThreadKey } from '../src/slack/thread-key.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import { assembleSlackPrompt } from '../src/slack/web-client-context.ts';
import { workspaceTurnTarget } from '../src/slack/whole-turn-driver.ts';
import { wholeTurnReaders } from '../src/slack/whole-turn-readers.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { claimWorkspaceInvocation } from '../src/slack/workspace-invocation.ts';
import { prepareWorkspaceReadContext } from '../src/slack/workspace-read-context.ts';
import { recoverHeldWorkspaceTurn as recover } from '../src/slack/workspace-recovery.ts';
import {
  configureWorkspaceTurnHost, workspaceTurnKeyFor, workspaceTurnRecovery,
} from '../src/slack/workspace-turn-host.ts';
import { prepareWorkspaceTurn } from '../src/slack/workspace-turn.ts';
import { reconcileWorkspaceTurnUsage as reconcile } from '../src/slack/workspace-turn-usage.ts';
import { publishHeldWorkspaceWebReply as publish } from '../src/slack/workspace-web-reply.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { createWorkspaceTurnRecovery } from '../src/state/workspace-turn-recovery.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { InteractiveUsageRecorder } from '../src/usage/runtime-recorder.ts';
import { authorizeWebTurn } from '../src/web-chat/turn-fence.ts';
import type { WebChatAuthority } from '../src/web-chat/types.ts';
import { createWorkExecutionLifecycle } from '../src/work/executor.ts';
import { opaqueId } from '../src/work/opaque-id.ts';
import { dmTurn } from './helpers/admission-fixture.ts';
import { EVERY_PROVIDER_FUNDED } from './helpers/platform-funding.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const afterClear = [
  'cleared', 'stale frame', 'unselected stale frame', 'selected without a frame',
  'missing envelope', 'wrong requester', 'wrong message', 'edited after clear', 'cleared again',
] as const;
type SavedMemory = 'current' | 'resumed' | 'quarantined' | (typeof afterClear)[number];
type Launch = Pick<Parameters<typeof reconcile>[0]['binding'], 'tools' | 'uploads'> & { assistantStatusOnly?: boolean };

async function chatFixture(
  t: TestContext, state: 'held' | 'runner', owner?: SlackPresentationOwner, platformUrl = '', memory?: SavedMemory,
  { tools, uploads, assistantStatusOnly }: Launch = { tools: [], uploads: [] },
) {
  const db = openStateDb(':memory:');
  const tenancy = { installationId: 'installation_1', organizationId: 'org_1' };
  const env = scopeInstallationEnv({
    CHICKPEA_TENANCY: 'installation', USAGE_RUNTIME_RECORDING: '1', SLACK_TAG_PUBLIC_URL: platformUrl, DO_NOT_TRACK: '1',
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
  const note = 'Use a weekday and no date. Keep <agent_memory> tags literal.';
  const save = (body: string) => stores.memory.putAgentMemory({
    agentId: agent.id, expectedRevision: stores.memory.getAgentMemory(agent.id).revision, body,
  });
  if (memory) save(note);
  const cleared = afterClear.some(scenario => scenario === memory);
  const staleFrame = memory === 'stale frame' || memory === 'unselected stale frame';
  if (cleared && !staleFrame) save('');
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
  if (owner && !assistantStatusOnly) {
    const operationId = 'session_' + sha256HexNode(runId + ':processing:1').slice(0, 24);
    transition({ kind: 'set_agent_session_desired', desired: 'processing', operationId });
    assert(chat.execute({
      op: 'set_status', workspaceId, channelId,
      status: { method: 'agents.sessions.setStatus', status: 'processing', initiator_user_id: slackUserId },
    }).ok);
    transition({ kind: 'record_agent_session_receipt', operationId, certainty: 'acknowledged', acknowledged: 'processing' });
  }
  if (owner) {
    transition({ kind: 'select_activity_projection', surface: 'assistant_status' });
    assert(chat.execute({
      op: 'set_status', workspaceId, channelId,
      status: { method: 'assistant.threads.setStatus', status: 'Thinking…', loading_messages: ['Thinking…'] },
    }).ok);
    transition({ kind: 'record_activity_receipt', operationId: activity, certainty: 'acknowledged' });
  }
  if (state === 'runner') {
    await recordAcceptedSlackHumanMessage(stores.config, turn, assignment);
    stores.slack.setActiveWork(slackAgentThreadKey(turn, assignment), turnId, true);
    assert(turnJobs.assignRunner(turnId));
    turnJobs.confirmRunner(turnId);
  }
  turnJobs.recordAttempt(turnId, 1);
  const lifecycle = await createWorkExecutionLifecycle(ports.work, {
    runId, attemptNumber: 1, executorKind: 'agent', agentName: agent.id, canonicalModel: antigravityModel, routeEvidence: {},
  }, { mode: 'observe' });
  const { executionId, fencingToken: fence } = lifecycle;
  const block = agentMemoryPromptBlock(stores.memory.getAgentMemory(agent.id).body);
  const prompt = memory && memory !== 'missing envelope' ? assembleSlackPrompt({
    ...turn,
    ...(memory === 'wrong requester' && { userId: 'U3' }),
    ...(memory === 'wrong message' && { messageTs: (parseInt(turn.messageTs, 10) - 1) + '.000000' }),
  }, { mode: 'dm_history', messages: [], truncated: false, degradations: [] }, {
    wholeTurn: true, ...(block && { memoryBlock: block }),
    memorySelected: memory === 'selected without a frame' || (!!block && memory !== 'unselected stale frame'),
  }) : send.text;
  const message = await lifecycle.prepareExecution(prompt);
  // Resume with a new launch epoch but the original Work input.
  if (memory === 'resumed') save('Include the full date.');
  if (staleFrame) save('');
  if (memory === 'quarantined') db.run('UPDATE agent_memories SET revision = ? WHERE agent_id = ?',
    Number.MAX_SAFE_INTEGER - 1, agent.id);
  assert(message);
  await new InteractiveUsageRecorder({
    turn, assignment, platformEnv: env, engine: 'antigravity', requestedModel: antigravityModel,
    operationId: turnId, executionId: `exec:${turnId}:antigravity`, runId, runExecutionId: executionId,
    billingRunId: () => runId, store: ports.usage,
  }).admit();
  const memoryEpoch = stores.memory.getAgentMemory(agent.id).revision + 1;
  if (cleared) {
    assert.equal(memoryEpoch, 3);
    assert.equal(stores.memory.getAgentMemory(agent.id).body, '');
  }
  const projection = await prepareWorkspaceTurn({ env, read, selected, turn, assignment: plain, memoryEpoch });
  const input = projection.input({ message, turnId, execution: { runId, executionId, fence } }, { tools }, uploads);
  const target = workspaceTurnTarget(input);
  const { fence: _, ...address } = target;
  const receipt = { ...address, receiptId: 'original' };
  function hold() {
    assert(work.claimRunExecutionInvocation({ executionId, fencingToken: fence, invokedAt: Date.now() }, () => true));
    turnJobs.markRecoveryRequired(turnId, workspaceTurnRecovery);
    assert.equal(turnJobs.runnerView(turnId).status, 'recovery_required');
  }
  if (state === 'held') hold();
  assert.equal(work.getRun(runId)?.executionAuthority, 'legacy');
  assert.equal(work.getRun(runId)?.status, 'executing');

  const answer = { text: 'Tuesday.', returnedModel: null, usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } };
  const original = { target, route: input.route, actorId: membership.id, turnId, conversationKey: input.conversationKey };
  const request: Parameters<typeof reconcile>[0] = {
    stores, env, runId, read, binding: { target, receipt, memoryEpoch, tools, uploads },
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
    db, chat, person, turn, turnId, transition, answer, original, save, hold,
  };
}

async function pendingChat(t: TestContext) {
  const fixture = await chatFixture(t, 'runner');
  const { request: { runId, stores, slack }, db, chat, turn, person, turnId, executionId } = fixture;
  const pending = stores.turnJobs.runnerView(turnId);
  assert(pending.status === 'pending' && pending.executor === 'runner');
  assert.equal(stores.work.getRunExecution(executionId)?.modelInvocationStatus, 'ready');
  const subject = chat.runnerWorkspaceSubject(runId);
  assert(subject && slack);
  assert.deepEqual(subject, {
    workspaceId: person.workspaceId, channelId: turn.channelId, userId: person.slackUserId,
    agentId: person.agentId, actorMembershipId: person.membershipId,
  });
  const { identity, config, webChat } = localGatewayAppStores(stores);
  let authority: WebChatAuthority | undefined;
  const access = await authorizeWebTurn({
    turn: subject, store: webChat!, identity, config,
    slackMember: id => slack.lookupMember(id), placementFacts: slack, passed: value => { authority = value; },
  });
  assert(access === 'allowed' && authority);
  const passed = authority;
  const read = () => db.transaction(() => chat.runnerWorkspaceTurnInTransaction(runId, subject, passed));
  return { ...fixture, runId, stores, subject, passed, read };
}

test('a prepared Web Chat send moves from the runner reader to the recovery reader only when held', async t => {
  const { db, chat, turn, turnId, runId, subject, passed, read, changes, hold } = await pendingChat(t);
  const initial = changes();
  const job = read();
  assert(job);
  assert.equal(job.id, turnId);
  assert.deepEqual(job.turn, turn);
  assert.equal(chat.heldWorkspaceSubject(runId), undefined);
  assert.equal(chat.heldWorkspaceTurn(runId, subject, passed), undefined);
  const other = { ...subject, actorMembershipId: 'other' };
  assert.equal(db.transaction(() => chat.runnerWorkspaceTurnInTransaction(runId, other, passed)), undefined);
  assert.equal(changes(), initial);

  hold();
  const held = changes();
  assert.equal(chat.runnerWorkspaceSubject(runId), undefined);
  assert.equal(read(), undefined);
  assert.deepEqual(chat.heldWorkspaceSubject(runId), subject);
  assert.deepEqual(chat.heldWorkspaceTurn(runId, subject, passed), job);
  assert.equal(changes(), held);
});

for (const change of ['edited message', 'suspended membership', 'changed grants', 'replaced conversation']) {
  test('a pending Web Chat send is rechecked inside the invocation transaction / ' + change, async t => {
    const { stores, db, person, turn, read, changes, restart } = await pendingChat(t);
    assert(read());
    if (change === 'edited message') {
      assert.equal(db.run('UPDATE web_chat_messages SET text = ? WHERE channel_id = ? AND ts = ?',
        'Which day follows Tuesday?', turn.channelId, turn.messageTs).changes, 1);
    } else if (change === 'suspended membership') {
      const { membershipId } = person;
      const member = stores.identity.getMembership(membershipId)!;
      stores.identity.setMembershipAccessOverlay({ membershipId, organizationId: member.organizationId, accessStatus: 'suspended' });
    } else if (change === 'changed grants') {
      stores.config.putAgentChannelGrant({
        workspaceId: person.workspaceId, channelId: 'C1', agentId: person.agentId,
        status: 'pending', createdByMembershipId: person.membershipId,
      });
    } else {
      assert.equal(restart()?.generation, 2);
    }
    const before = changes();
    assert.equal(read(), undefined);
    assert.equal(changes(), before);
  });
}

test('a held Web Chat send records its original usage once and leaves legacy Work executing', async t => {
  const { request, detail, snapshot, changes, executionId } = await chatFixture(t, 'held');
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
  const { request, detail, snapshot, changes } = await chatFixture(t, 'held');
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
  const { request, detail, changes, restart } = await chatFixture(t, 'held');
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
  memory?: SavedMemory, launch?: Launch,
) {
  const held = await chatFixture(t, 'held', owner, platformUrl, memory, launch);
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

function completion(
  t: TestContext, w: Awaited<ReturnType<typeof visibleChat>>, failure?: 'context' | 'telemetry' | 'activity',
) {
  const { config, work, turnJobs } = w.request.stores;
  const { workspaceId, channelId, threadTs } = w.turn;
  const context = () => config.listSlackPublicContext(workspaceId, channelId, threadTs);
  const events: unknown[] = [];
  const put = config.putSlackPublicContext.bind(config);
  config.putSlackPublicContext = input => {
    const run = work.getRun(w.request.runId);
    events.push(['context', w.committed(), run?.deliveryStatus, turnJobs.runnerView(w.turnId).status, input]);
    if (failure === 'context') throw new Error('Context unavailable');
    return put(input);
  };
  resetHostedActivityForTests();
  t.after(() => {
    config.putSlackPublicContext = put;
    resetHostedActivityForTests();
  });
  configureHostedActivity({
    async interactiveDelivered(installationId) {
      events.push(['activity', installationId]);
      await new Promise(resolve => setImmediate(resolve));
      events.push('activity settled');
      if (failure === 'activity') throw new Error('Reporter unavailable');
    },
  });
  function permission(publisher = 0): Publication {
    return {
      ...w.permission(),
      productTelemetry: {
        capture(event) {
          events.push(['telemetry', publisher, event]);
          if (failure === 'telemetry') throw new Error('Telemetry unavailable');
        },
      },
    };
  }
  function delivered(messageTs: string, publisher = 0) {
    assert.deepEqual(events, [
      ['context', sha256HexNode(w.rendered), 'delivered', 'done', {
        workspaceId, channelId, rootTs: threadTs, messageTs, role: 'agent',
        agentId: w.person.agentId, wholeTurn: true, text: w.answer.text,
      }],
      ['telemetry', publisher, {
        event: 'run_completed', workspaceId, agentId: w.person.agentId, triggerKind: 'interactive', outcome: 'succeeded',
      }],
      ['activity', 'installation_1'], 'activity settled',
    ]);
  }
  function silent() {
    assert.deepEqual(events, []);
    assert.deepEqual(context(), []);
  }
  return { context, permission, delivered, silent, lastEvent: () => events.at(-1) };
}

test('only one publisher can finish a measured Web Chat reply with the original Work and billing', async t => {
  const w = await visibleChat(t);
  w.request.stores.turnJobs.recordInteractionIntent(w.turnId, { disposition: 'reply', reason: 'substantive_request' });
  assert.equal(await reconcile(w.request), 'recorded');
  const before = w.snapshot();
  const { runId, stores: { work, config } } = w.request;
  const { workspaceId, channelId, threadTs } = w.turn;
  await recordAcceptedSlackHumanMessage(config, w.turn, { runtimeContract: 'chickpea-v1' });
  const [human] = config.listSlackPublicContext(workspaceId, channelId, threadTs);
  assert(human && human.role === 'human');
  const hooks = completion(t, w);
  const results = await Promise.all([publish(hooks.permission(1)), publish(hooks.permission(2))]);
  assert.deepEqual([...results].sort(), ['delivered', undefined]);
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
  assert.equal(await publish(hooks.permission(3)), undefined);
  assert.equal(w.changes(), changes);
  assert.deepEqual(w.snapshot(), done);
  assert.equal(w.claims(), 1);
  hooks.delivered(reply.ts, results.indexOf('delivered') + 1);
  assert.deepEqual(hooks.context()[0], human);
  await checkFollowUp(w, reply);
});

async function checkFollowUp(w: Awaited<ReturnType<typeof visibleChat>>, reply: { ts: string; text: string }) {
  const { workspaceId, channelId } = w.turn;
  const { config } = w.request.stores;
  const text = 'And the next day?';
  const follow = w.chat.appendPersonMessage({ workspaceId, channelId, clientMessageId: 'follow', text });
  assert(follow.ok && follow.message);
  const next = { ...w.turn, eventId: 'web:' + channelId + ':follow', messageTs: follow.message.ts, text };
  const retained = await assembleRetainedSlackContext({
    mode: 'dm_history', truncated: false, degradations: [], messages: [],
  }, next, { store: config, agentId: w.person.agentId });
  assert.deepEqual(retained.messages.map(row => row.text), [w.turn.text, reply.text, text]);
  const delta = slackContextSinceWatermark(retained, w.turn.messageTs, w.person.agentId);
  assert.deepEqual(delta.messages.map(row => row.text), [reply.text, text]);
  assert.equal(delta.messages[0]?.ts, reply.ts);
  assert.equal(delta.messages[0]?.agentId, w.person.agentId);
  assert.equal(delta.messages[0]?.wholeTurn, true);
}

const otherInstallation = scopeInstallationEnv({
  CHICKPEA_TENANCY: 'installation', USAGE_RUNTIME_RECORDING: '1',
}, { installationId: 'installation_2' });

test('another installation cannot complete the original Web Chat reply', async t => {
  const w = await visibleChat(t);
  assert.equal(await reconcile(w.request), 'recorded');
  const before = w.snapshot();
  const hooks = completion(t, w);
  assert.equal(await publish({ ...hooks.permission(), env: otherInstallation }), undefined);
  hooks.silent();
  assert.equal(w.claims(), 0);
  assert.deepEqual(w.snapshot(), before);
});

for (const failure of ['context', 'telemetry', 'activity'] as const) {
  test('a Web Chat ' + failure + ' failure leaves the delivery and other callbacks intact', async t => {
    const w = await visibleChat(t);
    assert.equal(await reconcile(w.request), 'recorded');
    const measured = w.detail();
    const hooks = completion(t, w, failure);
    if (failure === 'activity') t.mock.method(console, 'warn', () => {});
    assert.equal(await publish(hooks.permission()), 'delivered');
    const done = w.snapshot();
    assert(done.messages.ok && done.messages.messages?.length === 2);
    const reply = done.messages.messages[1]!;
    hooks.delivered(reply.ts);
    assert.deepEqual(hooks.context().map(row => row.messageTs), failure === 'context' ? [] : [reply.ts]);
    assert.equal(done.run?.deliveryRef, 'slack:' + w.turn.channelId + ':' + reply.ts);
    assert.equal(done.queue?.delivered, 1);
    assert.deepEqual(done.usage, measured);
    assert.equal(w.claims(), 1);
  });
}

for (const change of ['deleted message', 'retired conversation']) {
  test('a confirmed Web Chat reply cannot restore context for a ' + change, async t => {
    const w = await visibleChat(t);
    assert.equal(await reconcile(w.request), 'recorded');
    const { workspaceId, channelId, threadTs } = w.turn;
    const { config } = w.request.stores;
    const seed = config.putSlackPublicContext.bind(config);
    const hooks = completion(t, w);
    const transaction: typeof w.db.transaction = w.db.transaction.bind(w.db);
    let messageTs: string | undefined;
    let changed = false;
    w.db.transaction = <T>(fn: () => T): T => {
      const result = transaction(fn);
      if (w.committed()) {
        w.db.transaction = transaction;
        const { messages } = w.snapshot();
        assert(messages.ok && messages.messages?.length === 2);
        messageTs = messages.messages[1]!.ts;
        if (change === 'retired conversation') {
          changed = w.restart()?.generation === 2;
        } else {
          seed({ workspaceId, channelId, rootTs: threadTs, messageTs, role: 'app', authorId: 'UBOT', text: 'Echo' });
          changed = config.deleteSlackPublicContextMessage(workspaceId, channelId, threadTs, messageTs);
        }
      }
      return result;
    };
    assert.equal(await publish(hooks.permission()), 'delivered');
    assert(changed && messageTs);
    hooks.delivered(messageTs);
    assert.deepEqual(hooks.context(), []);
  });
}

const agentOrigin = 'https://chat.example.invalid';
const reader = {
  name: 'Reader', avatarRevision: 1, avatarUrl: agentAvatarUrl(agentOrigin, 'agent_reader', 1, 'installation_1'),
};

for (const change of ['none', 'membership suspension', 'Slack deactivation', ...afterClear] as const) {
  const suspended = change === 'membership suspension' || change === 'Slack deactivation';
  const memory = suspended || change === 'none' ? undefined : change;
  const allowed = change === 'none' || change === 'cleared';
  const name = memory ? 'a Web Chat invocation after clearing Agent memory / ' + memory
    : suspended ? change + ' while opening a Web Chat invocation prevents its claim'
    : 'a claimed Web Chat invocation reconciles its held answer only with the committed receipt';
  test(name, async t => {
    const w = await chatFixture(t, 'runner', { kind: 'selected_agent', persona: reader }, agentOrigin, memory, threadLaunch);
    const { request, turnId, executionId, original, answer } = w;
    const { env, stores, read, slack, binding, runId } = request;
    const { target, memoryEpoch, tools, uploads } = binding;
    const command = {
      installationId: original.route.installationId, runId, executionId, fence: 1 as const,
      targetDigest: target.digest, receiptId: crypto.randomUUID(),
    };
    const before = w.snapshot();
    assert(before.job.status === 'pending' && before.job.executor === 'runner');
    assert.equal(before.execution?.modelInvocationStatus, 'ready');
    const admitted = w.detail();
    const opened: unknown[] = [];
    const committed: string[] = [];
    const claimed = await claimWorkspaceInvocation({
      env, stores, read, slack: slack!, ownerCurrent: () => true,
      async open(subject) {
        opened.push(subject);
        if (change === 'edited after clear') w.save('Add the date.');
        if (change === 'cleared again') w.save('');
        if (change === 'Slack deactivation') {
          const member = await slack!.lookupMember(w.turn.userId);
          t.mock.method(slack!, 'lookupMember', async () => ({ ...member, deleted: true }));
        }
        if (change === 'membership suspension') {
          const { membershipId } = w.person;
          const member = stores.identity.getMembership(membershipId)!;
          stores.identity.setMembershipAccessOverlay({ membershipId, organizationId: member.organizationId, accessStatus: 'suspended' });
        }
        return {
          target, memoryEpoch, tools, uploads, deadline: Date.now() + 10_000, currentInTransaction: () => true,
          commitInTransaction() { committed.push(subject.receiptId); return true; },
        };
      },
    }, command);
    const validPrompt = allowed || suspended || change === 'edited after clear' || change === 'cleared again';
    assert.deepEqual(opened, validPrompt ? [command] : []);
    assert.equal(claimed, allowed);
    assert.deepEqual(w.detail(), admitted);
    const invocations = stores.work.listAuditEvents(runId).filter(row => row.eventType === 'work.execution_invoked');
    assert.equal(invocations.length, Number(claimed));
    if (!allowed) {
      assert.deepEqual(committed, []);
      assert.deepEqual(w.snapshot(), before);
      return;
    }

    assert.deepEqual(committed, [command.receiptId]);
    assert.equal(stores.work.getRunExecution(executionId)?.modelInvocationStatus, 'invoked');
    stores.turnJobs.markRecoveryRequired(turnId, workspaceTurnRecovery);
    const held = w.snapshot();
    assert.equal(held.job.status, 'recovery_required');
    const receipt = { ...binding.receipt, receiptId: committed[0]! };
    const recovery = { ...request, binding: { ...binding, receipt } };
    // The old fixture receipt cannot settle this claim even with the same target.
    assert.equal(await reconcile(recovery), undefined);
    assert.deepEqual(w.detail(), admitted);
    recovery.host.readSettlement = async () => ({ kind: 'settled', receipt, answer });
    assert.equal(await reconcile(recovery), 'recorded');
    assert.equal(await reconcile(recovery), 'existing');
    const { measurements } = w.detail();
    assert.equal(measurements.length, 1);
    assert.equal(measurements[0]?.runExecutionId, executionId);
    assert.equal(measurements[0]?.totalTokens, answer.usage.totalTokens);
    assert.deepEqual(w.snapshot(), held);
  });
}

test('quarantined Web Chat memory cannot be observed even at a matching revision', async t => {
  const w = await visibleChat(t, '', '', undefined, 'quarantined');
  assert.equal(w.request.binding.memoryEpoch, Number.MAX_SAFE_INTEGER);
  const before = w.snapshot();
  const read = t.mock.method(w.request.host, 'readSettlement');
  assert.equal(await reconcile(w.request), undefined);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(w.snapshot(), before);
});

for (const scenario of ['current', 'resumed', ...afterClear, 'edited after usage', 'cleared during commit'] as const) {
  test('recover a Web Chat reply with saved Agent memory / ' + scenario, async t => {
    const w = await visibleChat(t, agentOrigin, agentOrigin, { kind: 'selected_agent', persona: reader },
      scenario === 'edited after usage' || scenario === 'cleared during commit' ? 'current' : scenario);
    const { stores, env, runId, read, slack, binding, host, currentInTransaction } = w.request;
    const before = w.snapshot();
    const { publicationHost, consumeInTransaction, completedAt } = w.permission();
    const settlement = t.mock.method(publicationHost, 'readSettlement');
    const current = publicationHost.currentInTransaction;
    let checks = 0;
    publicationHost.currentInTransaction = (...args) => {
      const allowed = current(...args);
      // Two checks surround the settlement read. The next runs in the claim transaction.
      if (++checks === 3 && scenario === 'cleared during commit') {
        w.db.run("UPDATE agent_memories SET revision = revision + 1, body = '' WHERE agent_id = ?", w.person.agentId);
      }
      return allowed;
    };
    const recovered = await recover({
      stores, env, runId, read, slack: slack!,
      async openUsage() {
        return { binding, host, currentInTransaction, close() {
          if (scenario === 'edited after usage' || scenario === 'edited after clear') w.save('Add the date.');
          if (scenario === 'cleared again') w.save('');
        } };
      },
      async openPublication() {
        return { binding, surface: 'web', publicationHost, consumeInTransaction, completedAt, close() {} };
      },
    });
    const after = w.snapshot();
    assert.equal(after.usage.measurements.length, 1);
    assert.equal(after.usage.measurements[0]!.estimateCompleteness, 'not_priced');
    assert.equal(after.usage.measurements[0]!.billingRunId, runId);
    assert.equal(after.usage.operation.requesterMembershipId, w.person.membershipId);
    const delivered = scenario === 'current' || scenario === 'cleared';
    assert.equal(settlement.mock.callCount(), Number(delivered || scenario === 'cleared during commit'));
    if (scenario === 'cleared during commit') assert.equal(checks, 3);
    if (!delivered) {
      assert.equal(recovered, undefined);
      assert.equal(w.claims(), 0);
      assert.deepEqual(after, { ...before, usage: after.usage });
      return;
    }
    assert.equal(recovered, 'delivered');
    assert.equal(w.claims(), 1);
    assert(after.messages.ok && after.messages.messages?.length === 2);
    const reply = after.messages.messages[1]!;
    assert.equal(reply.text, w.answer.text);
    assert.equal(reply.senderName, reader.name);
    assert.equal(after.run?.deliveryRef, 'slack:' + w.turn.channelId + ':' + reply.ts);
    assert.equal(await publish(w.permission()), undefined);
    assert.deepEqual(w.snapshot(), after);
  });
}

// Use the ordinary declarations. Recovery must never mount a service or repeat the read.
const declarations = wholeTurnReaders({
  async service() { return assert.fail('Unexpected reader service'); },
  async execute() { return assert.fail('Unexpected read'); },
}).tools;
const thread = declarations.find(tool => tool.name === 'read_slack_thread')!;
const threadLaunch: Launch = { tools: [thread], uploads: [] };
const originalThread = { reads: 'original_thread' } as const;

async function webReadContext(t: TestContext) {
  const w = await chatFixture(t, 'runner', { kind: 'selected_agent', persona: reader }, agentOrigin, undefined, threadLaunch);
  const { turnId, executionId, original } = w;
  const { env, stores, read, slack, binding, runId } = w.request;
  assert(slack);
  const options = { env, stores, read, slack, ownerCurrent: () => true, runId, turnId };
  const before = w.changes();
  const context = await prepareWorkspaceReadContext(options);
  assert(context && await context.current());
  assert.equal(await context.invoked(), false);
  assert.equal(w.changes(), before);
  async function claim() {
    const { target, memoryEpoch, tools, uploads } = binding;
    assert(await claimWorkspaceInvocation({
      ...options,
      async open() {
        return {
          target, memoryEpoch, tools, uploads, deadline: Date.now() + 10_000,
          currentInTransaction: () => true, commitInTransaction: () => true,
        };
      },
    }, {
      installationId: original.route.installationId, runId, executionId, fence: 1,
      targetDigest: target.digest, receiptId: crypto.randomUUID(),
    }));
  }
  return { w, options, context, claim };
}

test('only the original Web Chat reader follows its invocation and stays on the same thread', async t => {
  const { w, options, context, claim } = await webReadContext(t);
  const { stores, runId } = options;
  const before = w.changes();
  assert.deepEqual(context.turn, w.turn);
  assert.deepEqual(context.route, w.original.route);
  assert.deepEqual(context.execution, { runId, executionId: w.executionId, fence: 1 });
  const policy = { authorized: async () => assert.fail(), execute: async () => assert.fail() };
  assert.throws(() => context.slackReaders(policy));
  const readers = context.slackReaders({ ...policy, webChatThreadOnly: true });
  assert.deepEqual(readers.tools, threadLaunch.tools);
  const call = { callId: 'thread', remainingAfter: 11 };
  assert.equal(readers.prepare(thread.name, { channel: 'COTHER' }, call), undefined);
  assert(readers.prepare(thread.name, {}, call));
  assert.deepEqual(workspaceTurnTarget({
    route: context.route, execution: context.execution, turnId: context.turnId, requestedModel: antigravityModel,
    conversationKey: w.original.conversationKey, message: context.messageFor(readers.tools),
  }), w.request.binding.target);
  assert.equal(w.changes(), before);
  await claim();
  const claimed = w.changes();
  assert(await context.current() && await context.invoked());
  assert.throws(() => context.messageFor(readers.tools));
  assert.equal(await prepareWorkspaceReadContext(options), undefined);
  assert.equal(stores.work.listAuditEvents(runId).filter(row => row.eventType === 'work.execution_invoked').length, 1);
  assert.equal(w.changes(), claimed);
});

for (const change of ['membership suspension', 'Slack deactivation', 'conversation restart']) {
  test('a Web Chat reader loses access after ' + change, async t => {
    const { w, options, context, claim } = await webReadContext(t);
    const { stores, slack } = options;
    let generation: number | undefined;
    if (change === 'membership suspension') {
      const { membershipId } = w.person;
      const member = stores.identity.getMembership(membershipId)!;
      stores.identity.setMembershipAccessOverlay({ membershipId, organizationId: member.organizationId, accessStatus: 'suspended' });
    } else {
      await claim();
      assert(await context.invoked());
      const member = await slack.lookupMember(w.turn.userId);
      t.mock.method(slack, 'lookupMember', async () => {
        if (change === 'Slack deactivation') return { ...member, deleted: true };
        generation ??= w.restart()?.generation;
        return member;
      });
    }
    assert.equal(await context.current(), false);
    if (change === 'conversation restart') assert.equal(generation, 2);
    assert.equal(await context.invoked(), false);
    assert.equal(await prepareWorkspaceReadContext(options), undefined);
    assert.equal(w.detail().measurements.length, 0);
  });
}

for (const scenario of ['set title', 'pending title', 'uncertain session']) {
  test('Web Chat recovery after an assistant status without native processing / ' + scenario, async t => {
    const owner = { kind: 'selected_agent', persona: reader } as const;
    const w = await visibleChat(t, agentOrigin, agentOrigin, owner, undefined, { ...threadLaunch, assistantStatusOnly: true });
    // The ordinary Web turn records a title after showing the assistant status.
    const valueHash = sha256HexNode(w.turn.text);
    w.transition({ kind: 'record_title_intent', valueHash });
    if (scenario !== 'pending title') w.transition({ kind: 'record_title_outcome', outcome: 'set' });
    if (scenario === 'uncertain session') {
      const operationId = 'session_' + sha256HexNode(w.request.runId + ':processing:1').slice(0, 24);
      w.transition({ kind: 'set_agent_session_desired', desired: 'processing', operationId });
      w.transition({ kind: 'record_agent_session_receipt', operationId, certainty: 'unknown' });
    }
    assert.equal(await reconcile(w.request), 'recorded');
    const before = w.snapshot();
    assert(before.presentation?.schemaVersion === 3);
    assert.equal(before.presentation.agentSession.acknowledged, 'none');
    assert.equal(before.presentation.agentSession.operation?.certainty, scenario === 'uncertain session' ? 'unknown' : undefined);
    const hooks = completion(t, w);
    const result = await publish({ ...hooks.permission(), ...originalThread });
    if (scenario !== 'set title') {
      assert.equal(result, undefined);
      hooks.silent();
      assert.equal(w.claims(), 0);
      assert.deepEqual(w.snapshot(), before);
      return;
    }
    assert.equal(result, 'delivered');
    assert.equal(w.claims(), 1);
    const after = w.snapshot();
    assert.deepEqual(after.usage, before.usage);
    assert(after.presentation?.schemaVersion === 3);
    assert.deepEqual(after.presentation.title, { valueHash, outcome: 'set' });
    assert.equal(after.presentation.agentSession.acknowledged, 'active');
    assert.equal(after.presentation.lifecyclePhase, 'settled');
    assert.equal(after.presentation.repairRequired, false);
    assert(after.messages.ok && after.messages.messages?.length === 2);
    assert.equal(after.messages.conversation.statusLine, undefined);
    const reply = after.messages.messages[1]!;
    assert.equal(reply.text, w.answer.text);
    assert.equal(reply.senderName, reader.name);
    hooks.delivered(reply.ts);
  });
}

for (const scenario of ['delivered', 'missing marker', 'marker without reader', 'read no longer current']) {
  test('Web Chat publication after an original thread read / ' + scenario, async t => {
    const launch = scenario === 'marker without reader' ? undefined : threadLaunch;
    const w = await visibleChat(t, '', '', undefined, undefined, launch);
    assert.equal(await reconcile(w.request), 'recorded');
    const before = w.snapshot();
    const current = scenario !== 'read no longer current';
    const request = { ...w.permission(current), ...(scenario !== 'missing marker' && originalThread) };
    const delivered = scenario === 'delivered';
    assert.equal(await publish(request), delivered ? 'delivered' : undefined);
    assert.equal(w.claims(), Number(delivered || !current));
    const after = w.snapshot();
    if (!delivered) return assert.deepEqual(after, before);
    assert.deepEqual(after.usage, before.usage);
    assert.equal(after.usage.measurements.length, 1);
    assert.equal(after.usage.measurements[0]?.runExecutionId, w.executionId);
    assert.equal(w.request.stores.usage.getRunSteps(w.turnId), undefined);
    assert(after.messages.ok && after.messages.messages?.length === 2);
    assert.equal(after.messages.messages[1]?.text, w.answer.text);
    assert.equal(after.publication, sha256HexNode(w.rendered));
  });
}

test('withdrawal of the thread grant during consumption rolls back both the grant and reply', async t => {
  const w = await visibleChat(t, '', '', undefined, undefined, threadLaunch);
  assert.equal(await reconcile(w.request), 'recorded');
  const before = w.snapshot();
  const request: Publication = { ...w.permission(), ...originalThread };
  const consume = request.consumeInTransaction;
  request.consumeInTransaction = (...args) => {
    const result = consume(...args);
    delete request.reads;
    return result;
  };
  assert.equal(await publish(request), undefined);
  assert.equal(w.claims(), 1);
  assert.deepEqual(w.snapshot(), before);
});

// Descriptions and input schemas can change without changing the prompt.
const unsupported: Record<string, Launch> = {
  'other reader': { tools: [declarations.find(tool => tool.name === 'lookup_slack_user')!], uploads: [] },
  'channel reader': { tools: [declarations.find(tool => tool.name === 'read_slack_channel')!], uploads: [] },
  'duplicate reader': { tools: [thread, thread], uploads: [] },
  'changed description': { tools: [{ ...thread, description: 'Read another thread.' }], uploads: [] },
  'changed schema': { tools: [{ ...thread, inputSchema: {} }], uploads: [] },
  upload: { tools: [thread], uploads: ['file:1'] },
};
for (const [scenario, launch] of Object.entries(unsupported)) {
  test('usage can settle without opening Web Chat publication / ' + scenario, async t => {
    const w = await visibleChat(t, '', '', undefined, undefined, launch);
    const before = w.snapshot();
    const { stores, env, runId, read, slack, binding, host, currentInTransaction } = w.request;
    const openPublication = t.mock.fn(async () => undefined);
    assert.equal(await recover({
      stores, env, runId, read, slack: slack!, openPublication,
      async openUsage() { return { binding, host, currentInTransaction, close() {} }; },
    }), undefined);
    assert.equal(openPublication.mock.callCount(), 0);
    const after = w.snapshot();
    assert.equal(after.usage.measurements.length, 1);
    assert.deepEqual(after, { ...before, usage: after.usage });
    assert.equal(await publish({ ...w.permission(), ...originalThread }), undefined);
    assert.equal(w.claims(), 0);
    assert.deepEqual(w.snapshot(), after);
  });
}

for (const scenario of [
  'delivered', 'original thread', 'missing marker', 'marker without reader', 'changed declaration', 'withdrawn marker',
  'host reinstalled during grant', 'store replaced before consumption',
]) {
  test('the installation owner recovers a Web Chat reply after reopening the store / ' + scenario, async t => {
    const withRead = ['original thread', 'missing marker', 'changed declaration', 'withdrawn marker'].includes(scenario);
    const marker = scenario === 'marker without reader' || (withRead && scenario !== 'missing marker');
    const w = await visibleChat(t, agentOrigin, agentOrigin, { kind: 'selected_agent', persona: reader },
      undefined, withRead ? threadLaunch : undefined);
    assert.equal(await reconcile(w.request), 'recorded');
    const before = w.snapshot();
    const { env, runId, read, binding, host, currentInTransaction, slack } = w.request;
    const stores = buildTagStateStores(attachStateDb(w.db), env, { gatewayLeaseOwner: 'restored' });
    assert.deepEqual(stores.installationBinding.get(), { installationId: 'installation_1', organizationId: 'org_1' });
    let live = stores;
    const pending: Promise<unknown>[] = [];
    const { recover: recoverOriginal } = createWorkspaceTurnRecovery(() => live, task => pending.push(task));
    const unexpected = t.mock.fn(async () => assert.fail('Recovery must not start an execution'));
    const member = t.mock.method(slack!, 'lookupMember');
    const { publicationHost, consumeInTransaction, completedAt } = w.permission();
    const settlement = t.mock.method(publicationHost, 'readSettlement');
    if (scenario === 'store replaced before consumption') {
      // Change the owner at the last grant check inside the reply transaction.
      // Both store instances see the same installation, usage and messages.
      const generation = t.mock.method(stores.presentations, 'getLatestThreadSessionGeneration');
      const current = publicationHost.currentInTransaction;
      publicationHost.currentInTransaction = (...args) => {
        const valid = current(...args);
        if (generation.mock.callCount()) live = w.request.stores;
        return valid;
      };
    }
    const events: string[] = [];
    const registration: NonNullable<Parameters<typeof configureWorkspaceTurnHost>[0]> = {
      read, catalog: unexpected, connect: unexpected,
      recovery(request) {
        assert.equal(request.env, env);
        assert.equal(request.stores, stores);
        assert.equal(request.installationId, 'installation_1');
        assert.equal(request.runId, runId);
        return {
          slack: slack!,
          async openUsage(subject) {
            events.push('observe ' + subject.surface);
            return { binding, host, currentInTransaction, close() { events.push('observed'); } };
          },
          async openPublication(subject) {
            events.push('publish ' + subject.surface);
            if (scenario === 'host reinstalled during grant') configureWorkspaceTurnHost(registration);
            const original = structuredClone(binding);
            if (scenario === 'changed declaration') original.tools[0]!.description = 'Different declaration';
            const permission = {
              surface: 'web' as const, binding: original, publicationHost, consumeInTransaction, completedAt,
              ...(marker && originalThread), close() { events.push('closed'); },
            };
            if (scenario === 'withdrawn marker') {
              permission.consumeInTransaction = (...args) => {
                const result = consumeInTransaction(...args);
                delete permission.reads;
                return result;
              };
            }
            return permission;
          },
        };
      },
    };
    configureWorkspaceTurnHost(registration);
    t.after(() => configureWorkspaceTurnHost(undefined));
    const delivered = scenario === 'delivered' || scenario === 'original thread';
    assert.equal(await recoverOriginal(env, runId), delivered);
    assert(member.mock.callCount() > 0 && member.mock.calls.every(call => call.arguments[0] === w.turn.userId));
    assert.equal(settlement.mock.callCount(), Number(delivered || scenario === 'store replaced before consumption' || scenario === 'withdrawn marker'));
    assert.equal(live !== stores, scenario === 'store replaced before consumption');
    const after = w.snapshot();
    if (delivered) {
      assert(after.messages.ok && after.messages.messages?.length === 2);
      const reply = after.messages.messages[1]!;
      assert.equal(reply.senderName, reader.name);
      assert.equal(reply.senderAvatar, reader.avatarUrl);
      assert.deepEqual(reply.blocks, w.blocks);
      assert.equal(reply.text, w.answer.text);
      assert.equal(after.publication, sha256HexNode(w.rendered));
      assert.deepEqual(after.usage, before.usage);
      assert.equal(after.usage.measurements.length, 1);
      assert.equal(stores.usage.getRunSteps(w.turnId), undefined);
      // A stale reference to a confirmed delivery cannot open either grant again.
      assert.equal(await recoverOriginal(env, runId), false);
      assert.deepEqual(w.snapshot(), after);
    } else {
      assert.deepEqual(after, before);
    }
    assert.deepEqual(await Promise.all(pending), delivered ? [true, false] : [false]);
    assert.deepEqual(events, ['observe web', 'observed', 'publish web', 'closed']);
    assert.equal(w.claims(), Number(delivered || scenario === 'withdrawn marker'));
    assert.equal(unexpected.mock.callCount(), 0);
  });
}

for (const scenario of ['new measurement', 'publication close error', 'observation close error', 'already settled', 'other receipt', 'Slack grant']) {
  test('recover one held Web Chat turn with the original selected Agent / ' + scenario, async t => {
    const w = await visibleChat(t, agentOrigin, '', { kind: 'selected_agent', persona: reader });
    const { stores, env, runId, read, slack, binding, host, currentInTransaction } = w.request;
    const delivered = scenario === 'new measurement' || scenario === 'publication close error';
    if (delivered) await recordAcceptedSlackHumanMessage(stores.config, w.turn, { runtimeContract: 'chickpea-v1' });
    if (scenario === 'publication close error') assert.equal(await reconcile(w.request), 'recorded');
    if (scenario === 'already settled') stores.work.settleRunExecution({
      executionId: w.executionId, fencingToken: 1, modelInvocationStatus: 'settled',
      outcome: 'succeeded', rawSettlementStatus: 'whole_turn_succeeded', finishedAt: Date.now(),
    });
    const before = w.snapshot();
    const hooks = completion(t, w);
    const { publicationHost, consumeInTransaction, completedAt, productTelemetry } = hooks.permission();
    const observation = t.mock.method(host, 'readSettlement');
    const publication = t.mock.method(publicationHost, 'readSettlement');
    const subject = { installationId: 'installation_1', runId, executionId: w.executionId, surface: 'web' };
    const events: unknown[] = [];
    const recovered = await recover({
      stores, env, runId, read, slack: slack!, publicUrl: agentOrigin, productTelemetry: productTelemetry!,
      async openUsage(input) {
        events.push(['observe', input, Object.isFrozen(input)]);
        return {
          binding: structuredClone(binding), host, currentInTransaction,
          async close() {
            await new Promise(resolve => setImmediate(resolve));
            events.push(['observed', w.detail().operation.status]);
            if (scenario === 'observation close error') throw new Error('Cannot close observation');
          },
        };
      },
      async openPublication(input) {
        events.push(['publish', input, Object.isFrozen(input)]);
        const grant = {
          binding: structuredClone(binding), publicationHost, consumeInTransaction, completedAt,
          async close() {
            const last = hooks.lastEvent();
            await new Promise(resolve => setImmediate(resolve));
            events.push(['closed', last]);
            if (scenario === 'publication close error') throw new Error('Cannot close publication');
          },
        };
        if (scenario === 'other receipt') grant.binding.receipt.receiptId = 'different';
        if (scenario === 'Slack grant') return {
          ...grant, surface: 'slack' as const, leaseOwner: 'unexpected',
          async post() { events.push('unexpected Slack post'); throw new Error('Web Chat only'); },
        };
        return { ...grant, surface: 'web' as const };
      },
    });
    assert.equal(recovered, delivered ? 'delivered' : undefined);
    assert.deepEqual(events, [
      ['observe', subject, true], ['observed', 'completed'],
      ...(scenario === 'observation close error' || scenario === 'already settled' ? [] : [
        ['publish', subject, true], ['closed', delivered ? 'activity settled' : undefined],
      ]),
    ]);
    assert.equal(observation.mock.callCount(), 1);
    assert.equal(publication.mock.callCount(), Number(delivered));
    assert.equal(w.claims(), Number(delivered));
    const after = w.snapshot();
    assert.equal(after.usage.measurements.length, 1);
    const row = after.usage.measurements[0]!;
    assert.equal(row.runExecutionId, w.executionId);
    assert.equal(row.billingRunId, runId);
    assert.equal(row.totalTokens, 11);
    if (before.usage.measurements.length) assert.deepEqual(after.usage, before.usage);
    if (!delivered) {
      hooks.silent();
      assert.deepEqual(after, { ...before, usage: after.usage });
      return;
    }
    assert.equal(after.job.status, 'done');
    assert(after.messages.ok && after.messages.messages?.length === 2);
    const reply = after.messages.messages[1]!;
    assert.equal(reply.senderName, reader.name);
    assert.equal(reply.senderAvatar, reader.avatarUrl);
    assert.equal(reply.text, w.answer.text);
    hooks.delivered(reply.ts);
    await checkFollowUp(w, reply);
  });
}

test('a recovered Web Chat reply commits the selected Agent, Work payload and receipt together', async t => {
  const owner = { kind: 'selected_agent', persona: reader } as const;
  const w = await visibleChat(t, agentOrigin, agentOrigin, owner);
  const { stores, runId } = w.request;
  stores.turnJobs.recordInteractionIntent(w.turnId, { disposition: 'reply', reason: 'classifier_fallback' });
  assert.equal(await reconcile(w.request), 'recorded');
  const before = w.snapshot();
  assert(before.presentation?.schemaVersion === 3);
  assert.deepEqual(before.presentation.owner, owner);

  // The message and its permission commit together. Context follows in
  // the same tick, outside that transaction, using the original installation.
  const hooks = completion(t, w);
  const permission = hooks.permission();
  let atCommit = 0;
  let atYield: ReturnType<typeof hooks.context> | undefined;
  const transaction: typeof w.db.transaction = w.db.transaction.bind(w.db);
  const changes = w.changes();
  const writes: number[] = [];
  w.db.transaction = <T>(fn: () => T): T => {
    const initial = w.changes();
    const result = transaction(fn);
    const delta = w.changes() - initial;
    if (delta) writes.push(delta);
    if (!atCommit && w.committed()) {
      atCommit = w.changes();
      permission.env = otherInstallation;
      queueMicrotask(() => { atYield = hooks.context(); });
    }
    return result;
  };
  try {
    assert.equal(await publish(permission), 'delivered');
  } finally {
    w.db.transaction = transaction;
  }
  assert.deepEqual(writes, [atCommit - changes]);
  assert(w.changes() > atCommit);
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
  hooks.delivered(reply.ts);
  assert.deepEqual(atYield?.map(row => row.messageTs), [reply.ts]);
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
    const hooks = completion(t, w);
    assert.equal(await publish(hooks.permission()), undefined);
    hooks.silent();
    assert.equal(w.claims(), 0);
    assert.equal(w.changes(), changes);
    assert.deepEqual(w.snapshot(), before);
  });
}

for (const change of ['name', 'avatar', 'name at commit', 'avatar at commit', 'installation health', 'no public URL']) {
  test('Web Chat withholds a selected Agent reply after a live sender change / ' + change, async t => {
    const owner = { kind: 'selected_agent', persona: reader } as const;
    const w = await visibleChat(t, agentOrigin, agentOrigin, owner);
    assert.equal(await reconcile(w.request), 'recorded');
    const before = w.snapshot();
    assert(before.presentation?.schemaVersion === 3);
    assert.deepEqual(before.presentation.owner, owner);
    const hooks = completion(t, w);
    const permission = hooks.permission();
    const { config, presentations } = w.request.stores;
    const agent = config.getAgent(w.person.agentId);
    const presence = agent.slackPresence!;
    const patch = change.startsWith('name') ? { name: 'Writer' } :
      { slackPresence: { ...presence, avatar: { ...presence.avatar, revision: 2 } } };
    let rechecked = false;
    if (change.endsWith('at commit')) {
      // The publisher rereads the presentation inside the commit. Change only
      // that live sender lookup, keeping the admitted Agent revision intact.
      const presentation = t.mock.method(presentations, 'get');
      const read = config.getAgent.bind(config);
      t.mock.method(config, 'getAgent', (id: string) => {
        const current = read(id);
        if (id !== agent.id || presentation.mock.callCount() < 2) return current;
        rechecked = true;
        return { ...current, ...patch };
      });
    } else if (change === 'installation health') {
      config.updateWorkspaceInstallation(w.turn.workspaceId, { health: 'needs_attention' });
    } else if (change === 'no public URL') {
      permission.publicUrl = null;
    } else {
      config.updateAgent(agent.id, patch, agent.revision);
    }
    const changes = w.changes();
    assert.equal(await publish(permission), undefined);
    assert.equal(rechecked, change.endsWith('at commit'));
    hooks.silent();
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
  const hooks = completion(t, w);
  const permission = hooks.permission();
  const read = t.mock.method(permission.publicationHost, 'readSettlement');
  permission.publicationHost.currentInTransaction = () => false;
  assert.equal(await publish(permission), undefined);
  hooks.silent();
  assert.equal(read.mock.callCount(), 0);
  assert.equal(w.claims(), 0);
  assert.deepEqual(w.snapshot(), before);
});

test('a recorded Stop notice prevents recovery even without a pending interaction', async t => {
  const w = await visibleChat(t);
  assert.equal(await reconcile(w.request), 'recorded');
  w.db.run('UPDATE turn_jobs SET stop_notice_at = ? WHERE id = ?', Date.now(), w.turnId);
  const before = w.snapshot();
  const hooks = completion(t, w);
  assert.equal(await publish(hooks.permission()), undefined);
  hooks.silent();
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
    const hooks = completion(t, w);
    assert.equal(await publish(hooks.permission()), undefined);
    hooks.silent();
    assert(interrupted);
    assert.equal(w.claims(), 1);
    assert.deepEqual(w.snapshot(), before);
  });
}

test('losing confirmation after commit leaves one durable Web Chat reply without completion callbacks', async t => {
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
  const hooks = completion(t, w);
  assert.equal(await publish(hooks.permission()), undefined);
  hooks.silent();
  assert(lost);
  const after = w.snapshot();
  assert.equal(after.job.status, 'done');
  assert(after.messages.ok && after.messages.messages?.length === 2);
  assert.equal(after.messages.messages[1]?.text, w.answer.text);
  assert.deepEqual(after.usage, measured);
  assert.equal(after.publication, sha256HexNode(w.rendered));
  assert.equal(after.run?.deliveryRef, 'slack:' + w.turn.channelId + ':' + after.messages.messages[1]!.ts);
  // A replacement presented with the old run ID must stop at the durable
  // record. Neither a new observation nor a publication is authorized.
  const { stores, env, runId, read, slack } = w.request;
  const open = t.mock.fn(async () => undefined);
  const changes = w.changes();
  assert.equal(await recover({ stores, env, runId, read, slack: slack!, openUsage: open, openPublication: open }), undefined);
  assert.equal(open.mock.callCount(), 0);
  hooks.silent();
  assert.equal(w.changes(), changes);
  assert.deepEqual(w.snapshot(), after);
  assert.equal(w.claims(), 1);
});
