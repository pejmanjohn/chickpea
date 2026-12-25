import { opaqueId } from '../src/work/admission.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { is } from 'valibot';
import { JpegEncoder } from 'image-in-browser/lib/src/formats/jpeg-encoder.js';
import { MemoryImage } from 'image-in-browser/lib/src/image/image.js';
import { makeTextPdf } from './helpers/pdf.ts';
import { privatePreview } from './fixtures/engine-media.ts';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { CHICKPEA_SUBMISSION_DURABILITY } from '../src/agents/submission-durability.ts';
import { slackTurnSubmissionId } from '../src/agents/turn-input.ts';
import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { engineAuthorityRequest, prepareHostedFreeze } from '../src/config/engine-authority.ts';
import { authorizeEngineSource, rejectEngineCredential, requestEngineRenewal } from '../src/config/engine-source.ts';
import { verifySource } from '../src/config/engine-transport-keys.ts';
import { outOfUsageOf, configurePlatformFunding, resetPlatformFundingForTests, type PlatformFundingPort } from '../src/config/platform-funding.ts';
import { installationOwnershipOf } from '../src/config/installation-scope.ts';
import { assignmentForPlan, routeAssignment } from '../src/config/model-routing.ts';
import { CHICKPEA_AGENT_ID } from '../src/config/agent-id.ts';
import { admitSetupWake, processSlackAgentAsks, processSlackFrontDeskHandoff } from '../src/channels/slack.ts';
import { admitSlackTurn } from '../src/channels/slack-admission.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import { createGatewaySlackWebClient } from '../src/slack/gateway/web-client.ts';
import { runTurn, freezeRuntimePlanForTurn } from '../src/slack/run-turn.ts';
import { stageTurnInputForDispatch } from '../src/slack/stage-turn.ts';
import { CHICKPEA_SLACK_AGENT_BINDING } from '../src/slack/bounded-agent-observation.ts';
import { slackAgentThreadKey } from '../src/slack/thread-key.ts';
import { localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { frozenSubscription, unusedEngineBinding } from './fixtures/engine-binding.ts';
import { hostedClaude, hostedOwner, transportEnv } from './fixtures/hosted-claude.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { attestConnectionAction, workspaceConnection } from '../src/config/workspace-connection.ts';
import { checkWindow, type OutboundEnv } from '../src/sandbox/native/engine-policy.ts';
import { engineBounds, oauthResumeTurnJobId, turnStopThreadKey } from '../src/slack/turn-jobs.ts';
import { seedSubscription, syntheticAccess } from './fixtures/workspace-subscription.ts';
import type { EngineLinkCall } from '../src/sandbox/native/engine-contract.ts';
import { linkedRunner } from './fixtures/hosted-engine-run.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { releaseAdmission, releaseStoredAdmission } from '../src/slack/engine-admission.ts';
import { engineHost } from '../src/sandbox/native/engine-host.ts';
import { connectEngine } from '../src/sandbox/native/engine-connection.ts';
import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import { readWorkspaceConnection } from '../src/config/workspace-connection-record.ts';
import { DatabaseSync } from 'node:sqlite';
import { normalizeContext } from '@earendil-works/pi-ai';
import { installationModelAccessGrant, createInstallationModelAccessResolver } from '../src/config/installation-model-access.ts';
import { configureModelAccessResolver, createModelAccessInterceptor, currentHostedAttempt } from '../src/config/model-access.ts';
import { runFeeInterceptor } from '../src/config/run-fee-interceptor.ts';
import { registeredPiProvider } from '../src/config/pi-provider-registry.ts';
import { answers, callsTools, scriptedProvider } from './helpers/scripted-provider.ts';
import { configureInstallationAdmission, configureWorkspaceSubscriptionEnrollment,
  resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';

const model = 'anthropic/claude-sonnet-4-6';
function ports(t: TestContext) {
  const state = { now: 0, enrolled: true, customer: true, enrollment: 0, funding: 0 };
  const clock = { now: () => state.now };
  resetInstallationAdmissionForTests(clock);
  resetPlatformFundingForTests(clock);
  configureInstallationAdmission(async () => 'admitted');
  configureWorkspaceSubscriptionEnrollment(async (_, provider) => {
    state.enrollment++;
    return provider === 'anthropic' && state.enrolled;
  });
  configurePlatformFunding({ funding: async () => {
    state.funding++;
    return state.customer ? 'customer' : 'platform';
  } } as unknown as PlatformFundingPort);
  t.after(() => { resetInstallationAdmissionForTests(); resetPlatformFundingForTests(); });
  return state;
}

type SlackCase = 'web' | { webUpload: { name: string; chunks: string[] } } |
  'app_mention' | 'dm_message' | 'implicit_thread_reply' | 'ask' | 'setup' | 'handoff' | 'oauth';
async function staged(t: TestContext, installationId = 'fixture_a', linked = true, origin?: SlackCase,
  stored?: Partial<ReturnType<typeof turnJob>['turn']>, reuse?: Awaited<ReturnType<typeof hostedOwner>> & { step: number }, model = 'anthropic/claude-sonnet-4-6') {
  const source = typeof origin === 'object' ? 'web' : origin === 'handoff' || origin === 'oauth' ? 'dm_message'
    : origin === 'ask' || origin === 'setup' ? 'implicit_thread_reply' : origin;
  let job = turnJob(reuse ? 'turn_' + reuse.step : 'same_job');
  if (stored) {
    Object.assign(job.turn, stored);
    job.assignment.channelId = job.turn.channelId;
  }
  let { turn, assignment } = job;
  const state = reuse ?? await hostedClaude(t, { ...transportEnv(installationId), ENGINE: unusedEngineBinding }, turn.workspaceId);
  const { stores, env } = state;
  const { config, turnJobs, identity } = stores;
  const owner = identity.resolveSlackIdentity(turn.workspaceId, 'U12345678')!;
  turn.userId = linked ? owner.user.slackUserId! : 'U87654321';
  if (linked && !source) turn.actorMembershipId = owner.membership.id;
  if (!reuse || reuse.step === 1) config.createAgent({ id: assignment.agentId, name: 'Reader', instructions: 'Read.', enabled: true,
    ...(origin === 'ask' && { slackPresence: { requestedHandle: 'reader', normalizedHandle: 'reader', desiredState: 'active',
      health: 'healthy', userGroupId: 'SREADER', avatar: { kind: 'generated', revision: 1, seed: 'reader' } } }),
    creatorMembershipId: owner.membership.id, lifecycle: 'active', model, skills: [], mcpServers: [], apiConnections: [], repositories: [] });
  const agent = config.getAgent(assignment.agentId);
  const app = localGatewayAppStores(stores);
  Object.assign(assignment, { model, agent });
  const slack = { deleted: false, lookups: 0, failures: new Set<number>(), holds: new Map<number, Promise<void>>() };
  turn.text = 'Order?';
  if (source) {
    const installation = config.ensureWorkspaceInstallation({ workspaceId: turn.workspaceId, transportMode: 'gateway',
      gatewayBindingId: 'fixture', appId: 'A1', defaultAgentId: agent.id, botUserId: 'UBOT' });
    if (source !== 'web') config.putAgentChannelGrant({ agentId: assignment.agentId, workspaceId: turn.workspaceId, channelId: turn.channelId,
      status: 'active', createdByMembershipId: owner.membership.id, channelLabel: 'orders' });
    const conversation = source === 'web' ? (await stores.webChat()).open({
      workspaceId: turn.workspaceId, agentId: agent.id, membershipId: owner.membership.id, slackUserId: turn.userId,
    }) : undefined;
    turn.source = source === 'web' ? 'dm_message' : source;
    if (source === 'implicit_thread_reply') turn.threadTs = '1799999999.000001';
    if (source === 'dm_message' || conversation) {
      turn.channelId = assignment.channelId = conversation?.channelId ?? 'D12345678';
      turn.channelType = 'im';
      turn.contextMode = 'dm_history';
    }
    if (source === 'implicit_thread_reply' || origin === 'handoff') {
      const current = origin === 'handoff' ? config.getAgent(CHICKPEA_AGENT_ID) : origin === 'ask'
        ? config.createAgent({ id: 'agent_asker', name: 'Asker', instructions: 'Ask.', enabled: true,
          creatorMembershipId: owner.membership.id, lifecycle: 'active', model, skills: [], mcpServers: [], apiConnections: [], repositories: [] })
        : agent;
      config.putAgentThreadRoute({ workspaceId: turn.workspaceId, channelId: turn.channelId, threadTs: turn.threadTs,
        agentId: current.id, agentGeneration: current.configurationGeneration ?? current.revision });
    }
    const gateway = {
      workspaceId: turn.workspaceId,
      async loadBinding() { return { ...installation, bindingId: installation.gatewayBindingId }; },
      async call(operation: string, args: { channel?: string }) {
        if (operation === 'auth.test') return { user_id: 'UBOT', team_id: turn.workspaceId };
        if (operation === 'users.info') {
          const lookup = ++slack.lookups;
          await slack.holds.get(lookup);
          if (slack.failures.has(lookup)) throw new Error('Slack unavailable');
        }
        if (operation === 'users.info') return { user: { id: turn.userId, name: 'Member', team_id: turn.workspaceId,
          deleted: slack.deleted, is_bot: false, is_app_user: false, is_restricted: false, is_ultra_restricted: false, is_stranger: false } };
        if (operation === 'conversations.info') return { channel: { id: args.channel, name: 'orders', is_member: true, is_private: false, is_archived: false,
          is_im: args.channel === turn.channelId && turn.channelType === 'im', user: turn.userId } };
        if (operation === 'conversations.members') return { members: ['UBOT', turn.userId] };
        if (operation === 'users.conversations') return { channels: [{ id: 'C_TEST' }] };
        if (operation === 'chat.postMessage') return { ts: '1800000000.000999', channel: turn.channelId };
        throw new Error('Unexpected Slack operation');
      },
    } as unknown as import('../src/slack/gateway/client.ts').GatewayDeploymentClient;
    if (conversation) {
      const web = await stores.webChat();
      const earlier = web.execute({ op: 'post', workspaceId: turn.workspaceId,
        channelId: conversation.channelId, botUserId: 'UBOT', text: 'Number 43' });
      assert.ok(earlier.ok && earlier.conversation.rootTs);
      turn.threadTs = earlier.conversation.rootTs;
      turn.messageTs = `${Math.floor(Date.now() / 1000) + 1}.000001`;
      const file = web.execute({ op: 'upload', workspaceId: turn.workspaceId, channelId: conversation.channelId,
        authority: web.authority(conversation), viewerSlackUserId: turn.userId, uploadId: '1'.repeat(32),
        ...(typeof origin === 'object' ? origin.webUpload :
          { name: 'order.txt', chunks: [Buffer.from('Order details').toString('base64')] }) });
      assert.ok(file.ok && file.file);
      turn.attachments = [{ fileId: file.file.id }];
      turn.attachmentIntake = { status: 'ok', count: 1 };
      const { GatewayDeploymentClient } = await import('../src/slack/gateway/client.ts');
      t.mock.method(GatewayDeploymentClient.prototype, 'loadBinding', async () => ({
        workspaceId: turn.workspaceId, bindingId: 'fixture', botUserId: 'UBOT',
      }));
      t.mock.method(GatewayDeploymentClient.prototype, 'call', gateway.call.bind(gateway));
    }
    const enqueueTurn = async (queued: typeof job) => {
      job = queued;
      ({ turn, assignment } = job);
      return { ok: true as const, value: null };
    };
    const provided = { stores: app, gatewayClient: gateway, enqueueTurn };
    if (origin === 'handoff') {
      await processSlackFrontDeskHandoff({ turn, fromAgentId: CHICKPEA_AGENT_ID, agentId: agent.id, agentName: agent.name }, env, provided);
      assert.equal(turn.frontDesk?.via, 'handoff');
    } else if (origin === 'setup') {
      const { workspaceId, channelId, threadTs, userId } = turn;
      assert.equal(await admitSetupWake({ workspaceId, channelId, threadTs, setupOperationId: 'fixture',
        wake: { agentId: agent.id, slackUserId: userId, note: 'Order?' }, notice: 'Setup completed.' }, env, provided), 'queued');
    } else if (origin === 'ask') {
      await processSlackAgentAsks({ turn: { ...turn, messageTs: turn.threadTs }, fromAgentId: 'agent_asker', fromThreadOwner: true,
        deliveries: [{ text: '@reader Order?', messageTs: turn.messageTs }] }, env, provided);
      assert.equal(turn.agentAsk?.fromAgentId, 'agent_asker');
    } else {
      const admitted = await admitSlackTurn({ turn, eventId: turn.eventId, files: undefined, installation, stores: app,
        ...(conversation && { webAgentId: agent.id, web: { conversation, send: { text: turn.text, clientMessageId: 'question', fileId: turn.attachments![0]!.fileId } } }),
        credentials: { connectionRevision: null } as never, botUserId: 'UBOT', siblingBotUserIds: [], appBots: [],
        threadRoute: (channel, ts) => app.config.getAgentThreadRoute(turn.workspaceId, channel, ts), platformEnv: env,
        ui: undefined, ask: undefined, admitCoAddressedTurns: async () => {},
        execution: { botUserId: 'UBOT', stores: app, transport: createGatewaySlackTransport(gateway),
          client: createGatewaySlackWebClient(gateway), enqueueTurn },
      });
      assert.equal(admitted.kind, 'admitted');
    }
    assert.equal(assignment.modelRoute?.payer, 'workspace-subscription');
  } else if ('binding' in state) {
    assignment.modelRoute = { ...frozenSubscription(turn.workspaceId, 'claude-code'), connection: state.binding,
      ...(agent.credentialIncarnation ? { incarnation: agent.credentialIncarnation } : {}) };
  } else {
    Object.assign(assignment, await routeAssignment(assignment, app.config, env, turn));
    assert.equal(assignment.modelRoute?.payer, 'workspace-subscription');
  }
  if (!source || turnJobs.runnerView(job.id).status === 'missing') turnJobs.enqueue(job);
  if (origin === 'oauth') {
    assert.ok(turnJobs.resumeAfterOAuth(job.id, 'fixture'));
    turnJobs.markDelivered(job.id);
    job = turnJobs.runnerView(oauthResumeTurnJobId('fixture')).job!;
    ({ turn, assignment } = job);
    assert.equal(turn.eventId, oauthResumeTurnJobId('fixture'));
  }
  assert.ok(turnJobs.assignRunner(job.id));
  turnJobs.confirmRunner(job.id);
  const persist = async (candidate: ReturnType<typeof compileRuntimePlanV2>) =>
    turnJobs.freezeRuntimePlan(job.id, candidate, await prepareHostedFreeze(stores, env, candidate.modelRoute?.provider, source === 'web' ? job.id : undefined));
  const decision = source ? (await freezeRuntimePlanForTurn({ turn, assignment, memoryEpoch: Promise.resolve(1),
    configStore: app.config, settingsStore: app.settings, platformEnv: env, persist })).decision
    : await persist(compileRuntimePlanV2({ turn, assignment, installation: installationOwnershipOf(env)!,
      instructions: agent.instructions, memoryEpoch: 1, ...engineRuntimeModel({ engine: assignment.modelRoute?.harness === 'codex' ? 'codex' : 'claude-code' }, model) }));
  const { instanceId, runtimePlan: plan } = decision;
  const dispatch = turnJobs.prepareFlueDispatch(job.id, turn.text, { generation: job.id, executor: 'runner',
    runnerKey: turnJobs.runnerThreadKey(job.id, slackAgentThreadKey)! });
  const submissionId = await slackTurnSubmissionId(instanceId, job.id);
  const request = { ...engineAuthorityRequest({ turnJobId: job.id, instanceId, submissionId }, plan, turn.actorMembershipId),
    kind: 'slack_turn' as const, hosted: { v: 1 as const, phase: 'permit' as const, harnessRevision: plan.harnessRevision } };
  const issue = () => authorizeEngineSource(stores, env, request, true);
  const permit = async () => {
    const result = await issue();
    assert.ok(typeof result === 'object' && result.kind === 'workspace' && verifySource(env, result.source));
    return result.source;
  };
  const denied = async () => {
    const result = await issue();
    assert.ok(typeof result === 'string' && result !== 'allowed');
  };
  return { env, plan, stores, request, job, slack, issue, permit, denied, db: config.db, app, decision, dispatch, fromSlack: !!source };
}

for (const earlierPicture of [false, true]) {
  test('hosted thread listing ' + (earlierPicture ? 'gives a prior upload a handle' : 'skips the import without files'), t =>
    withCloudflareUserAgent(async () => {
      linkedPorts(t);
      const f = await staged(t, 'fixture_a', true, 'implicit_thread_reply');
      let imports = 0;
      const hooks = registerHooks({ resolve(specifier, context, next) {
        if (specifier === './upload-listing.ts' && context.parentURL?.endsWith('/slack/run-turn.ts')) imports++;
        return next(specifier, context);
      } });
      t.after(() => hooks.deregister());
      const { dispatched } = await slackReply(t, { ...f, earlierPicture });
      assert.ok(dispatched);
      assert.equal(imports, Number(earlierPicture));
      assert.deepEqual(dispatched.ids, earlierPicture ? ['F0EARLIER01'] : undefined);
      if (earlierPicture) assert.match(dispatched.message, /handle=file:1 \| filename=earlier\.png \| kind=image\/png/);
    }));
}

function recordFees(submissionId: string) {
  const fees: string[] = [];
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
    admit: async () => assert.fail(), charge: async () => { fees.push('model'); },
    async postFee(post) {
      assert.equal(post.runId, submissionId);
      fees.push(post.tier);
      return post.tier === 'chat' ? { kind: 'not_applicable' } : { kind: 'posted' };
    } });
  return fees;
}

for (const provider of ['Claude', 'ChatGPT'] as const) {
  test(provider + ' web chat releases only the checked answer after shell work', t => withCloudflareUserAgent(async () => {
    if (provider === 'Claude') linkedPorts(t);
    const f = provider === 'Claude' ? await staged(t, 'fixture_a', true, 'web') : await chatgpt(t, undefined, 'web');
    const { r } = await slackReply(t, { ...f, sandboxWork: 'bash' });
    assert.equal(firstWebReply(f), 'Order checked.');
    assert.equal(r.claims.length, 2);
  }));

  for (const sandboxWork of ['bash', 'write', 'completed'] as const) {
    test(provider + ' releases only the checked Slack answer after ' + sandboxWork, t => withCloudflareUserAgent(async () => {
      if (provider === 'Claude') linkedPorts(t);
      const f = provider === 'Claude' ? await staged(t, 'fixture_a', true, 'app_mention') : await chatgpt(t, undefined, 'app_mention');
      const fees = recordFees(f.request.submissionId);
      const { r, posts } = await slackReply(t, { ...f, sandboxWork });
      assert.equal(posts, 'Order checked.');
      assert.deepEqual(r.uploads, sandboxWork === 'write' ? ['order.txt=shipped'] : []);
      assert.deepEqual(fees, sandboxWork === 'write' ? ['chat'] : ['chat', 'task']);
      const checked = sandboxWork === 'completed';
      assert.equal(r.claims.length, checked ? 1 : 2);
      assert.deepEqual(r.records, Array(checked ? 3 : 4).fill('customer'));
      assert.deepEqual(r.sends, Array(checked ? 3 : 4).fill(true));
      assert.equal(r.container.calls.started.length, 1);
      assert.equal(r.seats.rows, 1, 'the original seat was returned');
      assert.equal(new Set(r.proofs).size, r.proofs.length);
      assert.equal(r.proofs.length, r.phases.filter(phase => phase === 'permit').length);
      if (checked) {
        assert.deepEqual(r.commands.slice(-2), ['erase', 'release']);
        return;
      }
      assert.equal(r.streamed[0], true, 'host release was offered initially');
      assert.ok(r.streamed.slice(2).every(value => !value), 'no draft or repair prefixes');
      const [first, second] = r.claims;
      assert.equal(second!.replaces, first!.request.job.submissionId);
      assert.notEqual(second!.request.job.submissionId, second!.replaces);
      assert.deepEqual({ ...second!.request.job, submissionId: second!.replaces }, first!.request.job);
      assert.deepEqual(second!.turn, first!.turn);
      assert.equal(second!.restoredFileCheck?.previousAnswer, 'Unchecked draft');
      assert.deepEqual(second!.restore?.map(call => call.name), [sandboxWork]);
      assert.deepEqual(second!.request.command.turn.reads.map(tool => tool.name), ['complete_file_delivery']);
      assert.equal(r.commands.indexOf('erase') + 1, r.commands.lastIndexOf('claim'));
      assert.equal(r.commands.at(-1), 'erase');
    }));
  }
}

for (const provider of ['Claude', 'ChatGPT'] as const) {
  test(provider + ' web chat uses the hosted runner, keeps history and charges one task without a model debit', t =>
    withCloudflareUserAgent(async () => {
      linkedPorts(t);
      const f = provider === 'ChatGPT' ? await chatgpt(t, undefined, 'web') : await staged(t, 'fixture_a', true, 'web');
      const fees = recordFees(f.request.submissionId);
      const before = f.slack.lookups;
      const { r } = await slackReply(t, f, undefined, 'Number 43');
      assert.deepEqual([before, f.slack.lookups - before, r.phases.filter(p => p === 'permit').length], [3, 3, 3]);
      assert.deepEqual(r.sends, [true, true]);
      assert.ok(r.history());
      assert.deepEqual(fees, ['chat', 'task']);
      const { workspaceId, userId: slackUserId, channelId } = f.job.turn;
      const { webAttachmentClient } = await import('../src/web-chat/attachment.ts');
      const { normalizeSlackAttachments } = await import('../src/slack/attachment-normalization.ts');
      const { attachments } = await normalizeSlackAttachments({
        gateway: webAttachmentClient(f.app.webChat!, workspaceId, channelId, f.plan.agentId),
        fileIds: f.stores.turnJobs.runnerView(f.job.id).job!.turn.attachments!.map(file => file.fileId),
      });
      assert.equal(attachments[0]?.kind === 'text' && attachments[0].text, 'Order details');
      const reopened = (await f.stores.webChat()).open({ workspaceId, slackUserId, agentId: f.plan.agentId,
        membershipId: f.request.actorMembershipId! });
      assert.equal(reopened.channelId, channelId);
      assert.match(JSON.stringify(f.db.all('SELECT text FROM web_chat_messages WHERE channel_id = ?', channelId)), /Order 43: shipped/);
    }));
}

function firstWebReply(f: Awaited<ReturnType<typeof staged>>) {
  return f.db.get('SELECT text FROM web_chat_messages WHERE channel_id = ? AND ts > ? ORDER BY ts LIMIT 1',
    f.job.turn.channelId, f.job.turn.messageTs)?.text;
}

test('hosted web chat asks Slack again after a minute and retries an unavailable check and permit once', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t, 'fixture_a', true, 'web');
    const { slack } = f;
    const before = slack.lookups;
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 60_000);
    slack.failures.add(before + 1);
    slack.failures.add(before + 3);
    const { r } = await slackReply(t, f);
    assert.match(String(firstWebReply(f)), /Order 43: shipped/);
    assert.deepEqual(r.sends, [true, true]);
    assert.equal(slack.lookups - before, 6, 'one expired check and three permits plus two retries');
  }));

test('hosted web chat checks do not extend the minute or keep the answer after delivery', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const f = await staged(t, 'fixture_a', true, 'web');
    const { env, stores, request, slack } = f;
    const check = () => authorizeEngineSource(stores, env, { ...request, hosted: { ...request.hosted, phase: 'check' } }, true);
    const before = slack.lookups;
    now += 59_999;
    assert.equal(typeof await check(), 'object');
    assert.equal(slack.lookups, before);
    now++;
    assert.equal(typeof await check(), 'object');
    assert.equal(slack.lookups, before + 1);
    assert.ok(stores.turnJobs.webTurnChecks.has(f.job.id));
    stores.turnJobs.markDelivered(f.job.id);
    assert.equal(stores.turnJobs.webTurnChecks.has(f.job.id), false);
    assert.equal(typeof await check(), 'string');
  }));

for (const denied of [true, false]) {
  test('a late Slack yes for a web permit ' + (denied ? 'is refused once a later ask was denied' : 'stands beside a later yes'), t =>
    withCloudflareUserAgent(async () => {
      linkedPorts(t);
      const { env, stores, request, slack } = await staged(t, 'fixture_a', true, 'web');
      const permit = () => authorizeEngineSource(stores, env, { ...request, hosted: { ...request.hosted, phase: 'permit' } }, true);
      const held = Promise.withResolvers<void>();
      const lookup = slack.lookups + 1;
      slack.holds.set(lookup, held.promise);
      const late = permit();
      while (slack.lookups < lookup) await new Promise(resolve => setImmediate(resolve));
      slack.deleted = denied;
      assert.equal(typeof await permit(), denied ? 'string' : 'object');
      slack.deleted = false;
      held.resolve();
      assert.equal(typeof await late, denied ? 'string' : 'object');
    }));
}

test('hosted web chat gives the web recovery reply after two unavailable permit reads without a launch', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t, 'fixture_a', true, 'web');
    const before = f.slack.lookups;
    f.slack.failures.add(before + 1);
    f.slack.failures.add(before + 2);
    const { WEB_CHAT_RECOVERY_FAILURE_TEXT } = await import('../src/slack/web-client-presenter.ts');
    const { r } = await slackReply(t, f);
    assert.equal(f.slack.lookups, before + 2);
    assert.equal(firstWebReply(f), WEB_CHAT_RECOVERY_FAILURE_TEXT);
    assert.deepEqual(r.sends, []);
  }));

for (const change of ['member', 'grant', 'retired', 'switched', 'stop'] as const) {
  test('hosted web chat confirms ' + change + ' after Slack answered and before the permit transaction', t =>
    withCloudflareUserAgent(async () => {
      linkedPorts(t);
      const f = await staged(t, 'fixture_a', true, 'web');
      const { db, stores, job, plan } = f;
      const web = await stores.webChat();
      const execute = web.execute.bind(web);
      let changed = false;
      t.mock.method(web, 'execute', (request: Parameters<typeof execute>[0]) => {
        const result = execute(request);
        if (!changed && result.ok && request.op === 'describe' && request.authority) {
          switch (change) {
            case 'member': db.run("UPDATE identity_memberships SET status = 'removed'"); break;
            case 'grant': stores.config.putAgentChannelGrant({ agentId: plan.agentId, workspaceId: job.turn.workspaceId,
              channelId: 'C12345678', status: 'active', createdByMembershipId: job.turn.actorMembershipId!, channelLabel: 'orders' }); break;
            case 'retired': web.restart(job.turn.workspaceId, job.turn.channelId); break;
            case 'switched': db.run("UPDATE web_chat_conversations SET membership_id = 'another_member'"); break;
            case 'stop': db.transaction(() => stores.turnJobs.stopWebTurnInTransaction({ kind: 'stop',
              threadKey: turnStopThreadKey(job.turn, job.assignment), source: 'typed', stopperUserId: job.turn.userId })); break;
          }
          changed = true;
        }
        return result;
      });
      await f.denied();
      assert.ok(changed);
    }));
}

test('hosted web chat mounts the interactive subscription instruction on a reply', async t => {
  linkedPorts(t);
  const f = await withCloudflareUserAgent(() => staged(t, 'fixture_a', true, 'web'));
  const { start } = await import('@flue/runtime/node');
  const { init } = await import('@flue/runtime');
  const { fauxProvider, fauxAssistantMessage, getCurrentSystemPrompt } = await import('@earendil-works/pi-ai');
  const { useChickpeaSlackRuntimeCapabilities, HOSTED_CLAUDE_LIMITS } = await import('../src/agents/slack-thread.ts');
  const faux = fauxProvider({ provider: 'claude-code', models: [{ id: f.plan.model.split('/')[1]! }] });
  let prompt = '';
  faux.setResponses([context => {
    prompt = getCurrentSystemPrompt(context.messages);
    return fauxAssistantMessage('Done.');
  }]);
  const { getConfigStore } = await import('../src/config/state-backend.ts');
  t.mock.method(getConfigStore(), 'getAgent', f.app.config.getAgent.bind(f.app.config));
  const { useOfflineEngineLaneForTests } = await import('./fixtures/engine-binding.ts');
  useOfflineEngineLaneForTests({ CHICKPEA_NATIVE_ENGINES: '[{"engine":"claude-code"}]', ENGINE: unusedEngineBinding });
  t.after(() => useOfflineEngineLaneForTests(undefined));
  function Reply({ id }: { id: string }) {
    useChickpeaSlackRuntimeCapabilities(f.plan, id, undefined, () => {}, () => {}, false);
    return f.plan.instructions;
  }
  const runtime = await start({ agents: [Reply], providers: [faux.provider] });
  try {
    const handle = init(Reply, { id: f.request.instanceId });
    await handle.read(await handle.dispatch({ message: f.dispatch.message } as Parameters<typeof handle.dispatch>[0]));
    assert.ok(prompt.includes(HOSTED_CLAUDE_LIMITS));
  } finally { await runtime.stop(); }
});

test('hosted web chat refuses the first task with the same words as a key', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t, 'fixture_a', true, 'web');
  const refusal = { kind: 'credits_exhausted', cause: { kind: 'own_key_tasks_used' } } as const;
  const fees: string[] = [];
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
    admit: async () => assert.fail(), charge: async () => { fees.push('model'); }, admitTask: async () => refusal,
    postFee: async post => { fees.push(post.tier); return { kind: 'not_applicable' }; } });
  const { fundingRefusalText } = await import('../src/slack/credits-ask.ts');
  let ran = false;
  const { r } = await slackReply(t, f, async () => { ran = true; });
  assert.equal(firstWebReply(f), fundingRefusalText(refusal));
  assert.equal(ran, false);
  assert.deepEqual(r.sends, [true]);
  assert.deepEqual(fees, ['chat']);
}));

test('hosted web chat binds the job, conversation and permit to one installation in both directions', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const a = await staged(t, 'fixture_a', true, 'web'), b = await staged(t, 'fixture_b', true, 'web');
    for (const [here, there] of [[a, b], [b, a]] as const) {
      const source = await here.permit();
      assert.equal(verifySource(there.env, source), false);
      assert.equal(typeof await authorizeEngineSource(here.stores, here.env, there.request, true), 'string');
      assert.equal(typeof await authorizeEngineSource(here.stores, there.env, here.request, true), 'string');
      await here.permit();
    }
  }));

for (const loss of ['member', 'conversation owner', 'Agent access', 'Slack membership', 'stop', 'new chat'] as const) {
  test('hosted web chat rechecks ' + loss + ' on both checks and permits', t => withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t, 'fixture_a', true, 'web');
    const { job, db, stores, request, env } = f;
    const check = () => authorizeEngineSource(stores, env, { ...request, hosted: { ...request.hosted, phase: 'check' } }, true);
    assert.equal(typeof await check(), 'object');
    await f.permit();
    switch (loss) {
      case 'member': db.run("UPDATE identity_memberships SET status = 'removed'"); break;
      case 'conversation owner': db.run("UPDATE web_chat_conversations SET membership_id = 'another_member'"); break;
      case 'Agent access': db.run("UPDATE config_agents SET creator_membership_id = 'another_member', unplaced_dm_access = 'creator_only'"); break;
      case 'Slack membership': {
        f.slack.deleted = true;
        const before = f.slack.lookups;
        await f.denied();
        assert.equal(f.slack.lookups, before + 1, 'no retry or fallback on a definite denial');
        break;
      }
      case 'stop': db.transaction(() => stores.turnJobs.stopWebTurnInTransaction({ kind: 'stop',
        threadKey: turnStopThreadKey(job.turn, job.assignment), source: 'typed', stopperUserId: job.turn.userId })); break;
      case 'new chat': (await stores.webChat()).restart(job.turn.workspaceId, job.turn.channelId); break;
    }
    const result = await check();
    assert.ok(typeof result === 'string' && result !== 'allowed');
    await f.denied();
  }));
}

test('owner admits only exact scoped Slack authority, even without a receipt or a linked member', t => withCloudflareUserAgent(async () => {
  const state = ports(t);
  const a = await staged(t);
  const b = await staged(t, 'fixture_b', false);
  for (const [here, there] of [[a, b], [b, a]] as const) {
    const { env, stores, request } = here;
    const source = await here.permit();
    assert.equal(verifySource(there.env, source), false);
    assert.equal(typeof await authorizeEngineSource(stores, env, request, false), 'string');
    assert.equal(typeof await authorizeEngineSource(stores, there.env, request, true), 'string');
    for (const wrong of [there.request, { submissionId: 'foreign' }, { instanceId: there.request.instanceId },
      { kind: 'occurrence' }, { early: {} }, { claimBy: Date.now() + 1000 }, { hosted: undefined }, { hosted: { ...request.hosted, v: 2 } },
      { hosted: { ...request.hosted, harnessRevision: 'different' } }]) {
      assert.equal(typeof await authorizeEngineSource(stores, env, { ...request, ...wrong } as typeof request, true), 'string');
    }
    await here.permit();
  }
  assert.deepEqual([state.enrollment, state.funding], [2, 2]);
}));

for (const condition of ['enrolled', 'customer'] as const) {
  test(condition + ' lost at read start denies at 30 seconds without another warm host call', t => withCloudflareUserAgent(async () => {
    const state = ports(t);
    const f = await staged(t);
    const start = Date.now();
    t.mock.method(Date, 'now', () => start + state.now);
    await f.permit();
    state[condition] = false;
    state.now = 29_999;
    const last = await f.permit();
    assert.deepEqual([state.enrollment, state.funding], [1, 1]);
    state.now++;
    await f.denied();
    const window = () => checkWindow({ CHICKPEA_ENGINE_UNTIL: String(start + 60_000) } as OutboundEnv,
      new AbortController().signal, last);
    state.now = 44_998;
    window();
    state.now++;
    assert.throws(window, /Grant ended/);
  }));
}

for (const loss of ['member', 'agent', 'selection', 'key', 'disconnect', 'organization', 'installation', 'Stop', 'recovery'] as const) {
  test('loss of ' + loss + ' denies the next permit without waiting for cache expiry', t => withCloudflareUserAgent(async () => {
    const state = ports(t);
    const { permit, denied, db, request, stores, job, env, plan } = await staged(t);
    const start = Date.now();
    t.mock.method(Date, 'now', () => start + state.now);
    const last = await permit();
    switch (loss) {
      case 'member': db.run("UPDATE identity_memberships SET status = 'removed'"); break;
      case 'agent': db.run("UPDATE config_agents SET credential_incarnation = ? WHERE id = ?", 'agent_' + '0'.repeat(32), request.agentId); break;
      case 'selection': db.run("UPDATE app_settings SET value = json_set(value, '$.revision', ?) WHERE key = 'provider.anthropic.connection'", crypto.randomUUID()); break;
      case 'key':
      case 'disconnect': {
        const member = stores.identity.getMembership(request.actorMembershipId!)!;
        const actor = { membershipId: member.id, userId: member.userId, organizationId: member.organizationId,
          session: '0'.repeat(64), installationId: plan.installation!.installationId };
        const result = await workspaceConnection({ db, env, identity: stores.identity, settings: stores.settings },
          attestConnectionAction(env, { actor, vendor: 'anthropic', expectedRevision: last.selectionRevision,
            ...(loss === 'key' ? { kind: 'select', method: 'api_key' } : { kind: 'disconnect' }) }));
        assert.ok('status' in result && result.status.method === 'api_key');
        assert.equal(result.status.revision === null, loss === 'disconnect');
        break;
      }
      case 'installation': db.run("UPDATE installation_binding SET installation_id = 'fixture_b'"); break;
      case 'organization': db.run("UPDATE installation_binding SET organization_id = 'different'"); break;
      case 'Stop': {
        stores.turnJobs.steer({ kind: 'stop', threadKey: turnStopThreadKey(job.turn, job.assignment), source: 'typed',
          stopperUserId: job.turn.userId, cutoffTs: '1800000000.000002' });
        assert.equal(stores.turnJobs.runnerView(job.id).job?.stop?.role, 'stopped');
        break;
      }
      case 'recovery': db.run("UPDATE turn_jobs SET status = 'recovery_required'"); break;
    }
    const warnings = t.mock.method(console, 'warn', () => {});
    await denied();
    const reason = { member: 'member_inactive', agent: 'agent_changed', selection: 'selection_revision',
      key: 'connection_method', disconnect: 'connection_method', organization: 'owner_organization',
      installation: 'owner_installation', Stop: 'stopped', recovery: 'turn_ended' }[loss];
    const event = 'chickpea.native_engine.hosted_refusal';
    const { opaqueTurnRef } = await import('../src/observability/runtime-latency.ts');
    assert.deepEqual(warnings.mock.calls.filter(call => call.arguments[0]?.event === event).map(call => call.arguments),
      [[{ event, site: 'owner_permit', flueSubmissionRef: opaqueId('fluesubmission', request.submissionId), reason, turnRef: opaqueTurnRef(job.id) }]]);
    assert.equal(state.now, 0);
    state.now = 15_000;
    assert.throws(() => checkWindow({ CHICKPEA_ENGINE_UNTIL: String(start + 60_000) } as OutboundEnv,
      new AbortController().signal, last), /Grant ended/);
    if (loss === 'key' || loss === 'disconnect') {
      const before = [state.enrollment, state.funding];
      state.now = 30_000;
      await denied();
      assert.deepEqual([state.enrollment, state.funding], before);
    }
  }));
}

test('the state owner refuses a suspended installation even with both decisions warm', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  await f.permit();
  configureInstallationAdmission(async () => 'refused');
  await f.denied();
}));

test('a hung admission read cannot keep the owner waiting past the issue deadline', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  const gate = Promise.withResolvers<'admitted'>();
  configureInstallationAdmission(() => gate.promise);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const pending = f.issue().then(result => result === 'route_changed' ? 'refused' : 'unexpected');
  const observe = () => Promise.race([pending, new Promise<string>(resolve => setImmediate(() => resolve('pending')))]);
  try {
    t.mock.timers.tick(14_999);
    assert.equal(await observe(), 'pending');
    t.mock.timers.tick(1);
    assert.equal(await observe(), 'refused');
  } finally {
    gate.resolve('admitted');
    await pending;
  }
}));

test('a transport seal consuming the entire issue budget cannot be signed', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const original = crypto.subtle.encrypt.bind(crypto.subtle);
  let calls = 0;
  Object.defineProperty(crypto.subtle, 'encrypt', { configurable: true, value: async (...args: Parameters<typeof original>) => {
    const result = await original(...args);
    calls++;
    now += 15_000;
    return result;
  } });
  try { await f.denied(); } finally { Reflect.deleteProperty(crypto.subtle, 'encrypt'); }
  assert.equal(calls, 1);
}));

test('a live permit ends at the exact dispatch expiry', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  const expires = engineBounds(f.stores.turnJobs.runnerView(f.job.id).job!.dispatchStartedAt!).expiresAt;
  let now = expires - 1;
  t.mock.method(Date, 'now', () => now);
  await f.permit();
  now++;
  await f.denied();
}));

test('only a live runner job without early records or extra capabilities gets a permit', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  const view = f.stores.turnJobs.runnerView(f.job.id);
  const job = view.job!;
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  await f.permit();
  for (const patch of [
    { recoveryReason: 'post_dispatch_redrive_required' }, { flueSettlement: { outcome: 'completed' } },
    { stop: { role: 'held' } }, { earlyEngine: { version: 2, ordinary: true } },
    { runtimePlan: { ...job.runtimePlan, codingWorkspace: { available: true } } },
    { runtimePlan: { ...job.runtimePlan, imageCapability: { role: 'image', filled: true, acceptsImageInput: false } } },
  ]) {
    view.job = { ...job, ...patch } as typeof job;
    await f.denied();
  }
  view.job = job;
  delete view.executor;
  await f.denied();
}));

test('a member’s handoff stays with its installation and loses access when the target is disabled', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const a = await staged(t, 'fixture_a', false, 'handoff'), b = await staged(t, 'fixture_b', false, 'handoff');
    assert.equal(a.stores.identity.getMembership(a.request.actorMembershipId!)?.role, 'member');
    assert.equal(a.job.id, b.job.id);
    assert.equal(verifySource(b.env, await a.permit()), false);
    assert.equal(typeof await authorizeEngineSource(a.stores, a.env, b.request, true), 'string');
    assert.equal(typeof await authorizeEngineSource(a.stores, b.env, a.request, true), 'string');
    a.db.run('UPDATE config_agents SET enabled = 0 WHERE id = ?', a.request.agentId);
    assert.equal(await a.issue(), 'agent_changed');
    await b.permit();
  }));

test('the default resolver without a Slack requester never authorizes a hosted assignment', t => withCloudflareUserAgent(async () => {
  ports(t);
  const { env, stores, job } = await staged(t);
  const result = await routeAssignment(job.assignment, localGatewayAppStores(stores).config, env);
  assert.equal(result.modelUnavailable, true);
}));

for (const boundary of ['decrypt', 'encrypt'] as const) {
  for (const lost of ['enrolled', 'customer', 'member'] as const) {
    test('authority rechecks ' + lost + ' after ' + boundary, t => withCloudflareUserAgent(async () => {
      const state = ports(t);
      const f = await staged(t);
      const subtle = crypto.subtle;
      const original = subtle[boundary].bind(subtle);
      let calls = 0;
      // Do not capture crypto parameters in a mock call log.
      const wrapped = async (...args: Parameters<typeof original>) => {
        const result = await Reflect.apply(original, subtle, args);
        if (lost === 'member') f.db.run("UPDATE identity_memberships SET status = 'removed'");
        else { state[lost] = false; state.now += 30_000; }
        calls++;
        return result;
      };
      Object.defineProperty(subtle, boundary, { configurable: true, value: wrapped });
      let reseals = 0;
      if (boundary === 'decrypt') Object.defineProperty(subtle, 'encrypt', {
        configurable: true, value: async () => { reseals++; throw new Error('unexpected seal'); },
      });
      try { await f.denied(); } finally {
        Reflect.deleteProperty(subtle, boundary);
        if (boundary === 'decrypt') Reflect.deleteProperty(subtle, 'encrypt');
      }
      assert.equal(reseals, 0);
      assert.equal(calls, 1);
    }));
  }
}

test('an expired positive decision is refreshed after reseal, and checks never issue', t => withCloudflareUserAgent(async () => {
  const state = ports(t);
  const f = await staged(t);
  // The freeze primed both caches. The first owner transaction must also
  // work after they expire, before any access material has been opened.
  state.now = 30_000;
  const check = await authorizeEngineSource(f.stores, f.env, { ...f.request,
    hosted: { ...f.request.hosted, phase: 'check' } }, true);
  assert.ok(typeof check === 'object' && check.kind === 'checked' && !('source' in check));
  assert.deepEqual([state.enrollment, state.funding], [2, 2]);
  const original = crypto.subtle.encrypt.bind(crypto.subtle);
  Object.defineProperty(crypto.subtle, 'encrypt', { configurable: true, value: async (...args: Parameters<typeof original>) => {
    const result = await original(...args);
    state.now += 30_000;
    return result;
  } });
  state.now += 30_000;
  try { await f.permit(); } finally { Reflect.deleteProperty(crypto.subtle, 'encrypt'); }
  assert.deepEqual([state.enrollment, state.funding], [4, 4]);
}));

const dm = { source: 'dm_message', channelType: 'im', channelId: 'D_TEST', contextMode: 'dm_history' } as const;
for (const [kind, turn] of [
  ['DM', dm],
  ['legacy DM', { ...dm, sessionThreadTs: '1700000000.000001' }],
  ['thread follow-up', { source: 'implicit_thread_reply', messageTs: '1800000000.000005' }],
  ['group DM', { ...dm, channelType: 'mpim', channelId: 'G_TEST' }],
  ['reaction', { source: 'reaction_added', reaction: 'eyes', reactionTargetTs: '1800000000.000001' }],
  ['unlinked DM', dm],
] as const) {
  test('the owner permits a stored ' + kind, t => withCloudflareUserAgent(async () => {
    ports(t);
    const linked = kind !== 'unlinked DM';
    const f = await staged(t, 'fixture_a', linked, undefined, turn);
    const stored = f.stores.turnJobs.runnerView(f.job.id).job!.turn;
    assert.equal(stored.source, turn.source);
    assert.equal(!!stored.actorMembershipId, linked);
    assert.equal(f.plan.conversation.threadTs, stored.sessionThreadTs ?? stored.threadTs);
    assert.equal(f.plan.conversation.surface, turn.source === 'dm_message' ? 'direct_message' : 'channel_thread');
    await f.permit();
  }));
}

test('only a person on the stored Slack surface can authorize, independent of input kind', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  const view = f.stores.turnJobs.runnerView(f.job.id);
  const job = view.job!;
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  const original = job.turn;
  for (const patch of [{ source: 'reaction_added' }, { uiResponse: {} }, { managementApprovalProposalId: 'fixture' },
    { frontDesk: { via: 'click' } }]) {
    job.turn = { ...original, ...patch } as typeof original;
    await f.permit();
  }
  const { mintWebConversationId } = await import('../src/slack/web-conversation-id.ts');
  for (const patch of [{ userId: 'other' }, { userId: '' }, { channelId: mintWebConversationId() }]) {
    job.turn = { ...original, ...patch } as typeof original;
    await f.denied();
  }
  job.turn = original;
  job.runtimePlan!.conversation.surface = 'test';
  await f.denied();
}));

test('a failed, foreign or changed assignment cannot underwrite a matching plan', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  const view = f.stores.turnJobs.runnerView(f.job.id);
  const assignment = view.job!.assignment;
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  for (const change of [{ modelUnavailable: true }, { model: 'anthropic/other' }, { modelCredential: {} },
    { modelRoute: undefined }, { modelRoute: { ...assignment.modelRoute, payer: 'workspace-key' } }, { workspaceId: 'foreign' }, { agent: { ...assignment.agent, id: 'foreign' } }]) {
    view.job!.assignment = { ...assignment, ...change } as typeof assignment;
    await f.denied();
  }
}));

test('a Slack sender absent from the plan cannot bypass an existing removed membership', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t, 'fixture_a', false);
  await f.permit();
  const view = f.stores.turnJobs.runnerView(f.job.id);
  view.job!.turn.userId = 'U12345678';
  t.mock.method(f.stores.turnJobs, 'runnerView', () => view);
  f.db.run("UPDATE identity_memberships SET status = 'removed'");
  await f.denied();
}));

test('caller installation hints never determine the source or the sealing ring', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  Object.assign(f.request, { installationId: 'fixture_b', deploymentId: 'fixture_b' });
  const source = await f.permit();
  assert.ok(source.installationId === 'fixture_a' && !verifySource(transportEnv('fixture_b'), source));
}));

test('the owner refuses if funding disappears inside the last synchronous check', t => withCloudflareUserAgent(async () => {
  ports(t);
  const f = await staged(t);
  const original = f.stores.turnJobs.runnerView.bind(f.stores.turnJobs);
  let count = 0;
  t.mock.method(f.stores.turnJobs, 'runnerView', (id: string) => {
    if (++count === 3) configurePlatformFunding(undefined);
    return original(id);
  });
  await f.denied();
  assert.equal(count, 3);
}));

test('the exact staged Agent pays for two scoped model steps with one launch and no warm host calls', t => withCloudflareUserAgent(async () => {
  const state = ports(t);
  let funding = 0;
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => { funding++; return 'customer'; },
    admit: async () => assert.fail(), charge: async () => assert.fail() });
  const f = await staged(t);
  const runner = linkedRunner(t, f);
  assert.equal(await runner.run(), 'Order 43: shipped');
  assert.deepEqual(runner.phases, ['check', 'check', 'permit', 'permit', 'check', 'check', 'permit', 'check', 'check']);
  assert.deepEqual(runner.commands, ['claim', 'permit', 'result', 'permit', 'erase']);
  assert.deepEqual(runner.sends, [true, true]);
  assert.deepEqual(runner.records, ['customer', 'customer']);
  assert.deepEqual([state.enrollment, funding, runner.seats.rows], [1, 1, 1]);
  assert.equal((await runner.spend()).status, 520);
}));

test('the hosted submission owns Flue’s nested session prompt and model operations', t => withCloudflareUserAgent(async () => {
  ports(t);
  const installation = 'trial';
  const until = Date.now() + 60_000;
  configureWorkspaceSubscriptionEnrollment(async (id, provider) =>
    id === installation && provider === 'anthropic' && until - Date.now() > 30_000);
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async id => {
    if (id !== installation) throw new Error('Funding unverified');
    return 'customer';
  }, admit: async () => assert.fail(), charge: async () => assert.fail() });
  const f = await staged(t, installation);
  assert.ok(f.env.CHICKPEA_ENGINE_TRANSPORT_KEY);
  const runner = linkedRunner(t, f);
  const warnings = t.mock.method(console, 'warn', () => {});
  assert.equal(await runner.run(), 'Order 43: shipped');
  assert.ok(!warnings.mock.calls.some(call => call.arguments[0]?.event === 'chickpea.native_engine.hosted_refusal'));
  assert.deepEqual(runner.commands, ['claim', 'permit', 'result', 'permit', 'erase']);
  assert.deepEqual(runner.sends, [true, true]);
  assert.equal(runner.seats.rows, 1);
}));

function linkedPorts(t: TestContext) {
  const state = ports(t);
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => {
    state.funding++;
    return state.customer ? 'customer' : 'platform';
  }, admit: async () => assert.fail(), charge: async () => assert.fail() });
  return state;
}

test('hosted cleanup needs a matching stored dispatch and an explicit Stop', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const a = await staged(t), b = await staged(t, 'fixture_b');
  const jobs = a.stores.turnJobs;
  const calls: string[] = [];
  const counting = (env: typeof a.env) => ({ ...env, ENGINE: { idFromName: String, get: () => ({
    async engineLink(call: { op: string }) { calls.push(call.op); return { ok: false, reason: 'no_grant' }; },
  }) } });
  const own = counting(a.env);
  await releaseAdmission(own, jobs.runnerView(a.job.id).job!);
  await releaseStoredAdmission(own, jobs, a.job.id, false);
  await releaseStoredAdmission(counting(b.env), jobs, a.job.id, true);
  assert.deepEqual(calls, []);
  assert.ok(jobs.enqueue({ ...a.job, id: 'pending', evtKey: 'pending', msgKey: 'pending' }));
  assert.ok(jobs.resumeAfterOAuth(a.job.id, 'callback'));
  for (const id of ['pending', oauthResumeTurnJobId('callback')]) {
    const job = jobs.runnerView(id).job!;
    assert.equal(job.assignment.modelRoute?.payer, 'workspace-subscription');
    assert.ok(!job.runtimePlan);
    await releaseAdmission(own, job);
    await releaseStoredAdmission(own, jobs, id, false);
    await releaseStoredAdmission(own, jobs, id, true);
    assert.deepEqual(calls, []);
  }
  await releaseStoredAdmission(own, jobs, a.job.id, true);
  assert.deepEqual(calls, ['release']);
  const resumed = await staged(t, 'fixture_c', true, 'oauth');
  const { turn, assignment, id } = resumed.job;
  await resumed.permit();
  resumed.stores.turnJobs.steer({ kind: 'stop', threadKey: turnStopThreadKey(turn, assignment), source: 'typed',
    stopperUserId: turn.userId, cutoffTs: '1800000000.000002' });
  assert.equal(await resumed.issue(), 'stopped');
  await releaseStoredAdmission(counting(resumed.env), resumed.stores.turnJobs, id, true);
  assert.deepEqual(calls, ['release', 'release']);
}));

for (const first of ['completed', 'failed', 'evicted'] as const) {
  test('the companion fences the same job after the first Agent ' + first, t => withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const r = linkedRunner(t, await staged(t));
    const send = r.links.engineLink.bind(r.links);
    const claims: string[] = [];
    let gone = false;
    r.links.engineLink = async (call, max) => {
      if (gone) throw new Error('Agent gone');
      if (call.op === 'claim') claims.push(JSON.stringify(call.request.job));
      return send(call, max);
    };
    if (first === 'completed') assert.equal(await r.run(), 'Order 43: shipped');
    else await assert.rejects(r.run(async () => {
      gone = first === 'evicted';
      throw new Error('Interrupted');
    }), /Interrupted/);
    assert.equal(r.sends.length, first === 'completed' ? 2 : 1);
    assert.equal(r.seats.rows, gone ? 3 : 1);
    gone = false;
    assert.equal(await r.run(), first === 'evicted' ? 'Order 43: shipped' : 'error');
    assert.ok(claims.length === 2 && claims[0] === claims[1]);
    assert.equal(r.sends.length, first === 'failed' ? 1 : 2);
    assert.equal(r.seats.rows, 1);
  }));
}

test('the active attempt cannot spread or serialize the Agent environment', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const r = linkedRunner(t, await staged(t));
  Object.assign(r.env, { sentinel: 'private-environment-value' });
  assert.equal(await r.run(async () => {
    const attempt = currentHostedAttempt()!;
    assert.ok(attempt.live());
    assert.ok(!('env' in { ...attempt }));
    assert.ok(!Object.hasOwn(attempt.plan, 'instructions'));
    assert.ok(!JSON.stringify(attempt).includes('private-environment-value'));
  }), 'Order 43: shipped');
}));

test('only an exact first job can stop a dispatched turn after eviction and revocation', t => withCloudflareUserAgent(async () => {
  const state = linkedPorts(t);
  const f = await staged(t);
  const r = linkedRunner(t, f);
  const link = r.links.engineLink.bind(r.links);
  let first = '', stopped = '';
  r.links.engineLink = async (call, max) => {
    if (call.op === 'claim') first = JSON.stringify(call.request.job);
    if (call.op === 'release' && call.stop) stopped = JSON.stringify(call.first);
    return link(call, max);
  };
  const answer = await r.run(async () => {
    const jobs = f.stores.turnJobs;
    jobs.steer({ kind: 'stop', threadKey: turnStopThreadKey(f.job.turn, f.job.assignment), source: 'typed',
      stopperUserId: f.job.turn.userId, cutoffTs: '1800000000.000002' });
    state.enrolled = false;
    state.now = 30_000;
    r.wake();
    await releaseStoredAdmission(r.env, jobs, f.job.id, true);
    assert.equal((await r.spend()).status, 520);
  });
  assert.ok(first && first === stopped);
  assert.notEqual(answer, 'Order 43: shipped');
  assert.deepEqual(r.sends, [true]);
}));

for (const loss of ['customer', 'enrolled', 'member', 'disconnect', 'Stop'] as const) {
  test('a live turn ends before spending again after loss of ' + loss, t => withCloudflareUserAgent(async () => {
    const state = linkedPorts(t);
    const f = await staged(t);
    const r = linkedRunner(t, f);
    const result = await r.run(async () => {
      if (loss === 'member') f.db.run("UPDATE identity_memberships SET status = 'removed'");
      else if (loss === 'disconnect') f.db.run("DELETE FROM app_settings WHERE key = 'provider.anthropic.connection'");
      else if (loss === 'Stop') f.stores.turnJobs.steer({ kind: 'stop', threadKey: turnStopThreadKey(f.job.turn, f.job.assignment),
        source: 'typed', stopperUserId: f.job.turn.userId, cutoffTs: '1800000000.000002' });
      else { state[loss] = false; state.now = 30_000; }
    });
    assert.ok(result === 'error' || result === 'aborted');
    assert.deepEqual(r.sends, [true]);
    assert.equal(r.seats.rows, 1);
  }));
}

function watchRetry(t: TestContext) {
  const schedule = globalThis.setTimeout;
  const retry = t.mock.fn(() => {});
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number) => {
    if (ms === 5000) { retry(); return schedule(fn, 0); }
    return schedule(fn, ms);
  });
  return retry.mock;
}

test('an unanswered first Agent check refuses without scheduling a retry', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const r = linkedRunner(t, await staged(t));
  const retry = watchRetry(t);
  const read = t.mock.fn(async () => { throw new Error('offline'); });
  configureWorkspaceSubscriptionEnrollment(read);
  await assert.rejects(r.run(), /Slack turn access ended/);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(retry.callCount(), 0);
  assert.deepEqual(r.phases, []);
}));

test('a retained Agent context cannot request another permit after exit', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const r = linkedRunner(t, await staged(t));
  let retained!: ReturnType<typeof AsyncLocalStorage.snapshot>;
  assert.equal(await r.run(async () => { retained = AsyncLocalStorage.snapshot(); }), 'Order 43: shipped');
  const before = [r.phases.length, r.commands.length];
  await retained(async () => {
    const attempt = currentHostedAttempt()!;
    assert.ok(attempt);
    await assert.rejects(attempt.check('permit'), /Slack turn access ended/);
    assert.equal(await attempt.refresh(), false);
  });
  assert.deepEqual([r.phases.length, r.commands.length], before);
}));

for (const host of ['enrollment', 'funding'] as const) {
  test('the Agent waits out one unanswered ' + host + ' read without sending', t => withCloudflareUserAgent(async () => {
    const state = linkedPorts(t);
    const r = linkedRunner(t, await staged(t));
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<boolean>();
    const budget = host === 'enrollment' ? 3000 : 2000;
    let reads = 0;
    const read = async () => {
      if (++reads > 1) return true;
      started.resolve();
      return answer.promise;
    };
    const result = r.run(async () => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      if (host === 'enrollment') configureWorkspaceSubscriptionEnrollment(read);
      else configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES,
        funding: async () => await read() ? 'customer' : 'platform',
        admit: async () => assert.fail(), charge: async () => assert.fail() });
    });
    // An earlier refusal must fail here without waiting for a host read that never starts.
    assert.equal(await Promise.race([started.promise.then(() => true), result.then(() => false)]), true);
    const phases = r.phases.length;
    const advance = async (ms: number) => {
      state.now += ms;
      t.mock.timers.tick(ms);
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    await advance(budget);
    answer.resolve(true);
    await advance(4999);
    assert.deepEqual([reads, r.sends.length, r.phases.length], [1, 1, phases]);
    await advance(1);
    t.mock.timers.reset();
    assert.equal(await result, 'Order 43: shipped');
    assert.deepEqual([reads, r.sends.length], [2, 2]);
  }));

  test('the Agent honours a definite ' + host + ' refusal for 30 seconds', t => withCloudflareUserAgent(async () => {
    const state = linkedPorts(t);
    const r = linkedRunner(t, await staged(t));
    assert.equal(await r.run(async () => {
      const attempt = currentHostedAttempt()!;
      const retry = watchRetry(t);
      const flag = host === 'enrollment' ? 'enrolled' : 'customer';
      state[flag] = false;
      state.now = 30_000;
      assert.equal(await attempt.refresh(), false);
      state[flag] = true;
      state.now += 29_999;
      assert.equal(await attempt.refresh(), false);
      assert.equal(retry.callCount(), 0);
      assert.equal(state[host], 2);
      state.now++;
      assert.equal(await attempt.refresh(), true);
      assert.equal(state[host], 3);
    }), 'Order 43: shipped');
  }));
}

function rejectionFixture(f: Awaited<ReturnType<typeof staged>>) {
  const { db, env, stores, request } = f;
  const store = { db, env, identity: stores.identity, settings: stores.settings };
  const member = stores.identity.getMembership(request.actorMembershipId!)!;
  const actor = { membershipId: member.id, userId: member.userId, organizationId: member.organizationId,
    session: '0'.repeat(64), installationId: f.plan.installation!.installationId };
  const read = () => readWorkspaceConnection(store, 'anthropic');
  const status = () => workspaceConnection(store, attestConnectionAction(env, { kind: 'status', actor, vendor: 'anthropic' }));
  return { store, read, status, actor };
}

function refusal(status = 401, type = 'authentication_error', message = 'Token revoked') {
  return async () => Response.json({ type: 'error', error: { type, message } }, { status });
}

test('hosted Claude rejection retires only its subscription and the next turn needs setup before any lookup', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t, 'fixture_a', true, 'app_mention');
    const { store, read, status } = rejectionFixture(f);
    const before = read();
    const key = store.settings.readModelCredential('anthropic');
    assert.ok(key && before.usable);
    store.settings.setSetting('provider.openai.connection', JSON.stringify({ version: 2, method: 'api_key', vendor: 'openai',
      workspaceId: before.workspaceId, installationId: before.installationId, revision: crypto.randomUUID(),
      key: { source: 'stored', ref: 'other', endpointPolicyId: 'a'.repeat(64) } }));
    const other = store.settings.getSetting('provider.openai.connection');
    const { r, posts } = await slackReply(t, { ...f, failure: refusal() });
    const { AGENT_FAILURE_TEXT } = await import('../src/slack/web-client-presenter.ts');
    assert.ok(posts.includes(AGENT_FAILURE_TEXT));
    assert.deepEqual(r.sends, [true]);
    assert.equal(r.seats.rows, 1);
    assert.deepEqual(await status(), { status: { method: 'subscription', revision: before.revision,
      state: 'retired', subscriptionConnected: false, pending: false } });
    assert.equal(store.settings.getEncryptedCredentialRevision(before.ref!), undefined);
    assert.deepEqual(store.settings.readModelCredential('anthropic'), key);
    assert.equal(store.settings.getSetting('provider.openai.connection'), other);
    const get = t.mock.method(unusedEngineBinding, 'get');
    const { modelRoute, ...fresh } = f.job.assignment;
    const assignment = await routeAssignment(fresh, f.app.config, f.env, f.job.turn);
    assert.equal(assignment.modelUnavailable, true);
    await assert.rejects(freezeRuntimePlanForTurn({ turn: f.job.turn, assignment, platformEnv: f.env,
      configStore: f.app.config, settingsStore: f.app.settings, memoryEpoch: Promise.resolve(1),
      persist: () => assert.fail('unexpected plan') }), { status: 'provider_setup_required', providerId: 'anthropic' });
    assert.equal(get.mock.callCount(), 0);
  }));

for (const [name, failure] of Object.entries({
  plan: refusal(401, 'authentication_error', 'This token is only authorized for use with Claude Code'),
  usage: refusal(401, 'authentication_error', 'Third-party apps now draw from your extra usage'),
  limit: refusal(429, 'rate_limit_error'), model: refusal(403), outage: refusal(503),
  network: async () => { throw new Error('offline'); },
  timeout: async () => { throw new DOMException('late', 'TimeoutError'); },
  malformed: async () => new Response('{', { status: 401 }), unrelated: refusal(401, 'api_error'),
})) test('hosted Claude keeps its sign-in after ' + name, t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t);
  const { read } = rejectionFixture(f);
  const before = read();
  const r = linkedRunner(t, { ...f, failure });
  const rejected = t.mock.method(r.rpc, 'engineRejected');
  assert.equal(await r.run(), 'error');
  assert.deepEqual(r.sends, [true]);
  assert.equal(rejected.mock.callCount(), 0);
  assert.deepEqual(read(), before);
  await f.permit();
}));

async function heldRejection(t: TestContext, f: Awaited<ReturnType<typeof staged>>) {
  const source = await f.permit();
  const r = linkedRunner(t, { ...f, failure: refusal() });
  const held = t.mock.method(r.rpc, 'engineRejected', async () => ({ ok: true, value: false }));
  assert.equal(await r.run(), 'error');
  assert.deepEqual(r.sends, [true]);
  const [engine, digest, proof] = held.mock.calls[0]?.arguments ?? [];
  assert.ok(engine === 'claude-code' && digest === source.bindingDigest && proof);
  return { source, digest, proof, deliver: () => rejectEngineCredential(f.stores, f.env, engine, digest, proof) };
}

test('only the issuing installation accepts a signed rejection, once, even with a shared transport root', t =>
  withCloudflareUserAgent(async () => {
    const state = linkedPorts(t);
    const a = await staged(t), b = await staged(t, 'fixture_b');
    const { source, digest, proof, deliver } = await heldRejection(t, a);
    const other = await b.permit();
    const { rejectionProof } = await import('../src/config/engine-transport-keys.ts');
    const foreign = rejectionProof(b.env, digest);
    const reads = state.enrollment;
    assert.equal(await rejectEngineCredential(a.stores, a.env, 'claude-code', digest, foreign), false);
    const tampered = (proof.startsWith('a') ? 'b' : 'a') + proof.slice(1);
    assert.equal(await rejectEngineCredential(a.stores, a.env, 'claude-code', digest, tampered), false);
    assert.equal(await rejectEngineCredential(a.stores, a.env, 'claude-code', digest, source.proof), false);
    assert.equal(await rejectEngineCredential(a.stores, a.env, 'codex', digest, proof), false);
    assert.equal(await rejectEngineCredential(b.stores, b.env, 'claude-code', digest, proof), false);
    assert.equal(await rejectEngineCredential(b.stores, b.env, 'claude-code', other.bindingDigest, proof), false);
    assert.equal(await rejectEngineCredential(b.stores, a.env, 'claude-code', digest, proof), false);
    assert.equal(state.enrollment, reads);
    await a.permit();
    assert.equal(await deliver(), true);
    assert.equal(await deliver(), false);
    assert.equal(rejectionFixture(a).read().state, 'retired');
    await b.permit();
  }));

for (const change of ['off', 'unanswered', 'late enrollment', 'selection', 'access', 'key', 'reconnect',
  'installation', 'organization', 'reselection'] as const) {
  test('a late hosted rejection cannot retire after ' + change, t => withCloudflareUserAgent(async () => {
    const state = linkedPorts(t);
    const f = await staged(t);
    const { read, actor, store } = rejectionFixture(f);
    const { source, deliver } = await heldRejection(t, f);
    const expectedRevision = source.selectionRevision;
    if (change === 'off') state.enrolled = false; // The original positive is still cached.
    if (change === 'unanswered') configureWorkspaceSubscriptionEnrollment(async () => { throw new Error('offline'); });
    if (change === 'late enrollment') configureWorkspaceSubscriptionEnrollment(async () => { state.now += 3000; return true; });
    const reselect = () => f.db.run("UPDATE app_settings SET value = json_set(value, '$.revision', ?) WHERE key = 'provider.anthropic.connection'", crypto.randomUUID());
    if (change === 'selection') reselect();
    if (change === 'reselection') configureWorkspaceSubscriptionEnrollment(async () => { reselect(); return true; });
    if (change === 'key') {
      const selected = await workspaceConnection(store, attestConnectionAction(f.env, {
        kind: 'select', actor, vendor: 'anthropic', method: 'api_key', expectedRevision,
      }));
      assert.ok('status' in selected && selected.status.method === 'api_key');
    }
    if (change === 'reconnect') {
      const { intakeContext } = await import('../src/config/workspace-connection.ts');
      const { workspaceRing, workspaceScope } = await import('../src/config/workspace-connection-record.ts');
      const { encryptSlackSecretEnvelope } = await import('../src/slack/secret-envelope.ts');
      const { loadWorkerCredentialKeyring } = await import('../src/slack/worker-credential-keyring.ts');
      const scope = workspaceScope(store, 'anthropic');
      const revision = crypto.randomUUID();
      const envelope = await encryptSlackSecretEnvelope(workspaceRing(loadWorkerCredentialKeyring(f.env), 'pending', f.env),
        intakeContext(scope, actor.session, expectedRevision, revision), { token: 'sk-ant-oat01-' + 'replacement'.repeat(4) });
      const connected = await workspaceConnection(store, attestConnectionAction(f.env, {
        kind: 'connect', actor, vendor: 'anthropic', expectedRevision, revision, scope, envelope,
      }));
      assert.ok('status' in connected && connected.status.subscriptionConnected);
      assert.notEqual(read().generation, source.generation);
    }
    if (change === 'access') {
      // Change only the access revision during the last asynchronous wait.
      const { seedHostedClaude } = await import('./fixtures/hosted-claude.ts');
      configureWorkspaceSubscriptionEnrollment(async () => { await seedHostedClaude(store); return true; });
    }
    if (change === 'installation' || change === 'organization') {
      configureWorkspaceSubscriptionEnrollment(async () => {
        if (change === 'installation') f.db.run("UPDATE installation_binding SET installation_id = 'fixture_b'");
        else f.db.run("UPDATE installation_binding SET organization_id = 'other'");
        return true;
      });
    }
    const before = read();
    assert.equal(await deliver(), false);
    const after = read();
    assert.ok(after.usable);
    if (change === 'access') {
      assert.notEqual(after.accessRevision, before.accessRevision);
      assert.equal(after.revision, expectedRevision);
      assert.equal(after.generation, source.generation);
    } else if (change === 'reselection') {
      assert.notEqual(after.revision, expectedRevision);
      assert.equal(after.accessRevision, source.revision);
    } else assert.deepEqual(after, before);
  }));
}

for (const invalid of ['crossed installation echo', 'missing proof']) {
  test('the hosted link drops a rejection with ' + invalid, t => withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t);
    const r = linkedRunner(t, { ...f, failure: refusal() });
    const send = r.links.engineLink.bind(r.links);
    const rejected = t.mock.method(r.rpc, 'engineRejected');
    let changed = false;
    r.links.engineLink = async (call, max) => {
      const result = await send(call, max);
      if (!result.ok || result.report?.refusal?.kind !== 'rejected') return result;
      changed = true;
      if (invalid === 'crossed installation echo') return { ...result, installationId: 'fixture_b' };
      const { proof, ...refusal } = result.report.refusal;
      return { ...result, report: { ...result.report, refusal } };
    };
    assert.equal(await r.run(), 'error');
    assert.ok(changed);
    assert.equal(rejected.mock.callCount(), 0);
    await f.permit();
  }));
}

test('replacing an enrollment reader invalidates a rejection confirmation already in flight', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t);
    const { deliver } = await heldRejection(t, f);
    configureWorkspaceSubscriptionEnrollment(async () => {
      configureWorkspaceSubscriptionEnrollment(async () => false);
      return true;
    });
    assert.equal(await deliver(), false);
    assert.ok(rejectionFixture(f).read().usable);
  }));

test('multiple rejection replies in one failed hosted turn share one declined host read', t =>
  withCloudflareUserAgent(async () => {
    const state = linkedPorts(t);
    const f = await staged(t);
    const r = linkedRunner(t, { ...f, failure: async () => {
      state.enrolled = false;
      return refusal()();
    } });
    const rejected = t.mock.method(r.rpc, 'engineRejected');
    const before = state.enrollment;
    assert.equal(await r.run(), 'error');
    assert.ok(rejected.mock.callCount() >= 2);
    assert.equal(state.enrollment - before, 1);
    assert.ok(rejectionFixture(f).read().usable);
  }));

for (const [answer, ttl] of [['off', 30_000], ['unanswered', 5_000]] as const) {
  test('concurrent rejection confirmations share one read and remember ' + answer + ' until expiry', t =>
    withCloudflareUserAgent(async () => {
      const state = linkedPorts(t);
      const f = await staged(t);
      const { deliver } = await heldRejection(t, f);
      const read = t.mock.fn(async () => {
        if (state.enrolled) return true;
        if (answer === 'unanswered') throw new Error('offline');
        return false;
      });
      configureWorkspaceSubscriptionEnrollment(read);
      state.enrolled = false;
      assert.deepEqual(await Promise.all([deliver(), deliver()]), [false, false]);
      assert.equal(read.mock.callCount(), 1);
      state.enrolled = true;
      state.now += ttl - 1;
      assert.equal(await deliver(), false);
      assert.equal(read.mock.callCount(), 1);
      assert.ok(rejectionFixture(f).read().usable);
      state.now++;
      assert.equal(await deliver(), true);
      assert.equal(read.mock.callCount(), 2);
      assert.equal(rejectionFixture(f).read().state, 'retired');
    }));
}

test('outbound cannot sign a rejection for a spend whose claim proof was replaced', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t);
    const r = linkedRunner(t, { ...f, failure: refusal() });
    const egress = r.engine.engineEgress.bind(r.engine);
    let changed = false;
    t.mock.method(r.engine, 'engineEgress', async (...args: Parameters<typeof egress>) => {
      const result = await egress(...args);
      if (result.allow && 'source' in result && result.source) {
        changed = true;
        return { ...result, source: { ...result.source, proof: '0'.repeat(64) } };
      }
      return result;
    });
    const rejected = t.mock.method(r.rpc, 'engineRejected');
    assert.equal(await r.run(), 'error');
    assert.ok(changed);
    assert.equal(rejected.mock.callCount(), 0);
    await f.permit();
  }));

test('a guest with the placeholder and exact spend coordinates cannot report a fabricated rejection', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t);
    const installationId = f.plan.installation!.installationId;
    let accepted: boolean | undefined;
    const r = linkedRunner(t, { ...f, failure: async (): Promise<Response> => {
      const placeholder = r.container.launches[0]!.placeholder;
      const checked = await r.engine.engineEgress({ op: 'check', placeholder, installationId });
      assert.ok(checked.allow && 'seal' in checked && checked.seal && checked.bindingDigest && checked.deploymentId);
      const { seq, seal, deploymentId, bindingDigest } = checked;
      const result = await r.engine.engineEgress({ op: 'report', installationId, deploymentId, bindingDigest, seal, placeholder,
        report: { seq, responseId: '', state: 'unknown', refusal: { v: 1, kind: 'rejected', id: bindingDigest },
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } });
      accepted = result.allow;
      return refusal(503)();
    } });
    assert.equal(await r.run(), 'error');
    assert.equal(accepted, false);
    await f.permit();
  }));

test('a bare hosted digest cannot retire, refresh or rewrite the selected pair', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t);
  const store = { db: f.db, env: f.env, identity: f.stores.identity, settings: f.stores.settings };
  const before = readWorkspaceConnection(store, 'anthropic');
  const { bindingDigest } = await f.permit();
  assert.equal(await rejectEngineCredential(f.stores, f.env, 'claude-code', bindingDigest), false);
  assert.equal(requestEngineRenewal(f.stores, f.env, bindingDigest, { waitUntil: () => assert.fail() }), false);
  assert.ok(JSON.stringify(before) === JSON.stringify(readWorkspaceConnection(store, 'anthropic')));
  await f.permit();
}));

test('a hung owner cannot hold Agent authorization beyond 15 seconds', async t => {
  const { boundedOwnerWait } = await import('../src/agents/hosted-attempt.ts');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const gate = Promise.withResolvers<void>();
  const attempt = boundedOwnerWait(() => gate.promise);
  t.mock.timers.tick(15_000);
  await assert.rejects(attempt, /Slack turn access ended/);
  gate.resolve();
});

for (const attack of ['owner', 'source', 'replayed permit', 'stale', 'legacy', 'untagged permit', 'revision', 'installation', 'digest', 'ambiguous', 'forged proof'] as const) {
  test('a crossed or ambiguous ' + attack + ' never authorizes another request', t => withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const a = await staged(t), b = await staged(t, 'fixture_b');
    for (const [f, other] of [[a, b], [b, a]] as const) {
      const r = linkedRunner(t, f);
      const original = r.rpc.engineAuthority.bind(r.rpc);
      let previous = '';
      let saved: Awaited<ReturnType<typeof f.permit>> | undefined;
      r.rpc.engineAuthority = async (request, scoped) => {
        const reply = await original(attack === 'owner' ? other.request : request, scoped);
        if (!reply.ok || typeof reply.value === 'string' || reply.value.kind !== 'hosted') return reply;
        const result = reply.value;
        if (attack === 'legacy' || attack === 'untagged permit' && request.hosted?.phase === 'permit') return { ok: true, value: result.decision };
        if (attack === 'stale' && previous) result.nonce = previous;
        previous = result.nonce;
        if (attack === 'replayed permit' && typeof result.decision === 'object' && result.decision.kind === 'workspace') {
          result.decision.source = saved ??= result.decision.source;
        }
        if (attack === 'forged proof' && typeof result.decision === 'object' && result.decision.kind === 'workspace') {
          result.decision.source.proof = '0'.repeat(64);
        }
        if (attack === 'source' && typeof result.decision === 'object' && result.decision.kind === 'workspace') {
          result.decision.source = await other.permit();
        }
        return reply;
      };
      const send = r.links.engineLink.bind(r.links);
      r.links.engineLink = async (call, max) => {
        const reply = await send(call, max);
        if (reply.ok && call.op === 'claim') {
          if (attack === 'revision') reply.sourceRevision = crypto.randomUUID();
          if (attack === 'installation') reply.installationId = other.plan.installation!.installationId;
          if (attack === 'digest') reply.bindingDigest = '0'.repeat(64);
          if (attack === 'ambiguous') throw new Error('disconnected');
        }
        return reply;
      };
      const result = await r.run().catch(() => 'refused');
      assert.notEqual(result, 'Order 43: shipped');
      assert.equal(r.sends.length, 0);
      // Refuse here even when the companion would independently fence a bad revision.
      assert.equal(r.commands.includes('permit'), false);
      if (attack === 'untagged permit') assert.ok(r.phases.includes('permit') && !r.commands.includes('claim'));
      if (attack === 'forged proof') assert.deepEqual(r.commands, ['stop', 'release']);
      assert.ok(r.commands.filter(c => c === 'claim').length <= 1);
    }
  }));
}

test('the Agent refuses a stale permit before sending and notices a changed stage at the same revision', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t);
  const r = linkedRunner(t, f);
  let checked = false;
  await r.run(async () => {
    const attempt = currentHostedAttempt()!;
    assert.ok(await attempt.check('permit') === 'allowed');
    const now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now + 15_000);
    try {
      assert.ok(attempt.live());
      assert.throws(() => attempt.takeSource(), /access ended/);
    } finally { clock.mock.restore(); }
    r.replacePlan({ ...f.plan, artifactDestination: { ...f.plan.artifactDestination, threadTs: '1811111111.000002' } });
    assert.equal(attempt.live(), false);
    checked = true;
  });
  assert.ok(checked);
  assert.equal(r.sends.length, 1);
}));

for (const loss of ['Stop', 'member', 'route', 'stage', 'expiry', 'installation', 'replayed source'] as const) {
  test('the hosted file check cannot spend after loss of authority between launches: ' + loss, t => withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t);
    const other = loss === 'installation' ? await staged(t, 'fixture_b') : undefined;
    let checking = false;
    const r = linkedRunner(t, { ...f, sandboxWork: 'bash', beforeCheck() {
      checking = true;
      if (loss === 'Stop') f.stores.turnJobs.steer({ kind: 'stop', threadKey: turnStopThreadKey(f.job.turn, f.job.assignment),
        source: 'typed', stopperUserId: f.job.turn.userId, cutoffTs: '1800000000.000002' });
      if (loss === 'member') f.db.run("UPDATE identity_memberships SET status = 'removed'");
      if (loss === 'route') f.db.run("DELETE FROM app_settings WHERE key = 'provider.anthropic.connection'");
      if (loss === 'stage') r.unstage();
      if (loss === 'expiry') {
        const expiry = r.claims[0]!.request.job.expiresAt;
        t.mock.method(Date, 'now', () => expiry);
      }
    } });
    const original = r.rpc.engineAuthority.bind(r.rpc);
    let crossed = false;
    r.rpc.engineAuthority = async (request, scoped) => {
      const reply = await original(request, scoped);
      if (checking && (other || loss === 'replayed source') && reply.ok && typeof reply.value === 'object' && reply.value.kind === 'hosted') {
        const { decision } = reply.value;
        if (typeof decision === 'object' && decision.kind === 'workspace') {
          decision.source = other ? await other.permit() : r.claims[0]!.source!;
          crossed = true;
        }
      }
      return reply;
    };
    const answer = await r.run().catch(error => {
      if (error?.code === 'scope_missing') return 'error';
      throw error;
    });
    assert.ok(checking);
    assert.equal(crossed, !!other || loss === 'replayed source');
    assert.ok(answer === 'error' || answer === 'aborted');
    assert.equal(r.claims.length, 1);
    assert.deepEqual(r.sends, [true, true]);
    assert.ok(r.commands.includes('release'));
  }));
}

test('a replacement fails at the turn and revocation after result authorization prevents the link', t => withCloudflareUserAgent(async () => {
  const state = linkedPorts(t);
  const f = await staged(t);
  const r = linkedRunner(t, f);
  const { SlackHarnessTurn } = await import('../src/agents/slack-harness.ts');
  const steps = t.mock.method(SlackHarnessTurn.prototype, 'step');
  let revoked = false;
  await r.run(async () => {
    const harness = steps.mock.calls[0]!.this as InstanceType<typeof SlackHarnessTurn>;
    const submission = harness['submission'];
    for (const reason of ['summary', 'memory', 'tools', 'result', undefined] as const) {
      assert.throws(() => submission.open(undefined, reason), { reason: 'engine_launch_refused' });
    }
    const authorize = submission.authorize;
    submission.authorize = async phase => {
      const allowed = await authorize(phase);
      if (allowed && phase === 'result') {
        revoked = true;
        state.enrolled = false;
        state.now = 30_000;
      }
      return allowed;
    };
  });
  assert.ok(revoked);
  assert.ok(!r.commands.includes('result'));
  assert.equal(r.sends.length, 1);
}));

test('even in a live turn the caller cannot replace the launch, present a bare link or reuse a permit', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t);
  const r = linkedRunner(t, f);
  const send = r.links.engineLink.bind(r.links);
  let attempts = 0;
  r.links.engineLink = async (call, max) => {
    if (call.op === 'claim') {
      attempts++;
      const bare = connectEngine(r.env, engineSandboxId(f.job.id, f.plan.installation!.installationId));
      assert.equal((await bare.engineLink(call)).ok, false);
      assert.ok(currentHostedAttempt());
      assert.throws(() => currentHostedAttempt()!.takeSource());
      assert.throws(() => engineHost(r.env, f.job.id).open(call.turn));
    }
    return send(call, max);
  };
  assert.equal(await r.run(), 'Order 43: shipped');
  assert.equal(attempts, 1);
}));

async function runKeyTurn(b: Awaited<ReturnType<typeof staged>>) {
  const { config, settings } = localGatewayAppStores(b.stores);
  const { modelRoute: previous, ...assignment } = b.job.assignment;
  const { modelRoute } = await routeAssignment(assignment, config, b.env);
  assert.equal(modelRoute?.payer, 'workspace-key');
  const runId = b.request.submissionId;
  const grant = await installationModelAccessGrant('anthropic', b.env, runId, settings, modelRoute);
  assert.ok(grant?.fundingSource === 'customer' && modelRoute);
  configureModelAccessResolver(createInstallationModelAccessResolver({ settings: () => settings }));
  const modelAccess = createModelAccessInterceptor({ lookup: async () => ({ grant, modelRoute, runId,
    env: b.env, agentId: assignment.agentId, runKind: 'interactive' }), installationGrants: async () => assert.fail() });
  const context = { agentName: 'chickpea-slack-v2', instanceId: b.request.instanceId, submissionId: runId };
  const { model: keyModel, sent } = scriptedProvider([callsTools('read_slack_channel'), answers], { providerId: 'anthropic' });
  await modelAccess({ type: 'agent', operationKind: 'prompt', operationId: 'reply' }, context, async () => {
    const ask = () => registeredPiProvider('anthropic')!.streamSimple({ ...keyModel, id: model.split('/')[1]! },
      normalizeContext({ messages: [{ role: 'user', content: 'Order?', timestamp: 1 }] }), {}).result();
    assert.equal((await ask()).stopReason, 'toolUse');
    await runFeeInterceptor({ type: 'tool', toolName: 'read_slack_channel' } as never, context, async () => {});
    assert.equal((await ask()).stopReason, 'stop');
  });
  assert.equal(sent.length, 2);
  return { modelAccess, context };
}

for (const mode of ['off', 'unanswered']) for (const exit of ['disconnect', 'api_key']) {
  test(exit + ' with enrollment ' + mode + ' restores key execution without enrollment or companion calls', t =>
    withCloudflareUserAgent(async () => {
      linkedPorts(t);
      const f = await staged(t);
      const member = f.stores.identity.getMembership(f.request.actorMembershipId!)!;
      const store = { db: f.db, env: f.env, identity: f.stores.identity, settings: f.stores.settings };
      const read = t.mock.fn(async () => {
        if (mode === 'unanswered') throw new Error('offline');
        return false;
      });
      configureWorkspaceSubscriptionEnrollment(read);
      const result = await workspaceConnection(store, attestConnectionAction(f.env, {
        ...(exit === 'disconnect' ? { kind: 'disconnect' } : { kind: 'select', method: 'api_key' }),
        vendor: 'anthropic', expectedRevision: f.plan.modelRoute!.connection!.selectionRevision, actor: {
          session: '0'.repeat(64), userId: member.userId, membershipId: member.id,
          organizationId: member.organizationId, installationId: 'fixture_a',
        },
      }));
      assert.ok('status' in result && result.status.method === 'api_key');
      const { resetModelAccessForTests } = await import('../src/config/model-access.ts');
      t.after(resetModelAccessForTests);
      const get = t.mock.method(unusedEngineBinding, 'get');
      read.mock.resetCalls();
      await runKeyTurn(f);
      assert.equal(read.mock.callCount(), 0);
      assert.equal(get.mock.callCount(), 0);
    }));
}

test('the ledger behind the funding port has identical fee rows and no model debit on either installation', t =>
  withCloudflareUserAgent(async () => {
    const state = ports(t);
    const ledger = new DatabaseSync(':memory:');
    t.after(() => ledger.close());
    ledger.exec('CREATE TABLE fees (installation, run, tier, agent, UNIQUE(installation,run,tier))');
    const attempts: string[] = [];
    const post = ledger.prepare('INSERT OR IGNORE INTO fees VALUES (?, ?, ?, ?)');
    configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
      admit: async () => assert.fail(),
      async charge() { post.run('unexpected', 'unexpected', 'model', 'unexpected'); },
      async postFee(row) {
        attempts.push(row.installationId + '/' + row.tier);
        return post.run(row.installationId, row.runId, row.tier, row.agentId).changes ? { kind: 'posted' } : { kind: 'duplicate' };
      },
    });
    const a = await staged(t, 'fixture_a', true, 'app_mention'), b = await staged(t, 'fixture_b');
    const member = b.stores.identity.getMembership(b.request.actorMembershipId!)!;
    const store = { db: b.db, env: b.env, identity: b.stores.identity, settings: b.stores.settings };
    const result = await workspaceConnection(store, attestConnectionAction(b.env, { kind: 'select', vendor: 'anthropic',
      method: 'api_key', expectedRevision: b.plan.modelRoute!.connection!.selectionRevision, actor: {
        session: '0'.repeat(64), userId: member.userId, membershipId: member.id, organizationId: member.organizationId,
        installationId: 'fixture_b',
      } }));
    assert.ok('status' in result && result.status.method === 'api_key');
    const { posts, r } = await slackReply(t, a);
    assert.ok(posts.includes('Order 43: shipped'));
    const before = state.enrollment;
    const { modelAccess, context } = await runKeyTurn(b);
    assert.equal(state.enrollment, before);
    assert.deepEqual(attempts, ['fixture_a/chat', 'fixture_a/task', 'fixture_b/chat', 'fixture_b/task']);
    // The retired engine refuses the replay before it can post a chat fee.
    assert.equal(await r.run(), 'error');
    await modelAccess({ type: 'agent', operationKind: 'prompt', operationId: 'retry' }, context, async () => {});
    assert.deepEqual(attempts.slice(4), ['fixture_b/chat']);
    assert.deepEqual(ledger.prepare('SELECT * FROM fees ORDER BY installation, tier').all().map(r => ({ ...r })),
      [a, b].flatMap(f => ['chat', 'task'].map(tier => ({ installation: f.plan.installation!.installationId,
        run: f.request.submissionId, tier, agent: f.plan.agentId }))));
  }));

test('owner must revalidate the installed assignment inside the freeze transaction', t => withCloudflareUserAgent(async () => {
  const state = linkedPorts(t);
  const a = await staged(t), b = await staged(t, 'fixture_b');
  for (const [f, other] of [[a, b], [b, a]] as const) {
    const { turnJobs } = f.stores;
    const id = 'pending_freeze';
    turnJobs.enqueue({ ...f.job, id, evtKey: id, msgKey: id });
    assert.ok(turnJobs.assignRunner(id));
    turnJobs.confirmRunner(id);
    assert.throws(() => turnJobs.freezeRuntimePlan(id, f.plan));
    const verify = await prepareHostedFreeze(f.stores, f.env);
    const { modelRoute, ...legacy } = f.job.assignment;
    const old = 'unrouted';
    assert.ok(turnJobs.enqueue({ ...f.job, id: old, evtKey: old, msgKey: old, assignment: legacy }));
    assert.ok(turnJobs.assignRunner(old));
    turnJobs.confirmRunner(old);
    assert.throws(() => turnJobs.freezeRuntimePlan(old, f.plan, verify));
    assert.equal(turnJobs.getFrozenRuntimePlan(old), undefined);
    assert.throws(() => turnJobs.freezeRuntimePlan(id, other.plan, verify));
    state.now += 30_000;
    assert.throws(() => turnJobs.freezeRuntimePlan(id, f.plan, verify));
    f.db.run("UPDATE app_settings SET value = json_set(value, '$.revision', ?) WHERE key = 'provider.anthropic.connection'", crypto.randomUUID());
    const replaced = await prepareHostedFreeze(f.stores, f.env);
    assert.throws(() => turnJobs.freezeRuntimePlan(id, f.plan, replaced));
    assert.equal(turnJobs.getFrozenRuntimePlan(id), undefined);
    f.db.run("UPDATE app_settings SET value = json_set(value, '$.revision', ?) WHERE key = 'provider.anthropic.connection'",
      modelRoute!.connection!.selectionRevision);
    const warmed = await prepareHostedFreeze(f.stores, f.env);
    f.db.run("DELETE FROM app_settings WHERE key = 'provider.anthropic.connection'");
    assert.throws(() => turnJobs.freezeRuntimePlan(id, f.plan, warmed));
    assert.equal(turnJobs.getFrozenRuntimePlan(id), undefined);
    state.now += 30_000;
    const before = state.enrollment;
    await assert.rejects(prepareHostedFreeze(f.stores, f.env));
    assert.equal(state.enrollment, before);
  }
}));

test('a hosted native plan can view pictures but cannot code or make images', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t);
  const { canViewSlackPictures } = await import('../src/slack/thread-files.ts');
  const { createRuntimePlanArtifactTools, runtimePlanWorkspaceToolsMounted } = await import('../src/agents/slack-thread.ts');
  const { createArtifactReceiptAccumulator } = await import('../src/slack/artifact-receipts.ts');
  const forged = { ...f.plan, codingWorkspace: { available: true as const },
    imageCapability: { role: 'image' as const, filled: true, acceptsImageInput: true },
    browserCapability: { provider: 'browserbase' as const } };
  assert.equal(canViewSlackPictures(f.plan), true);
  assert.equal(runtimePlanWorkspaceToolsMounted(forged, false), false);
  const tools = createRuntimePlanArtifactTools(forged, createArtifactReceiptAccumulator(() => {}), () => {});
  assert.ok(tools.every(tool => !['generate_image', 'recover_image', 'browser_look'].includes(tool.name)));
  const r = linkedRunner(t, f);
  assert.equal(await r.run(async () => {
    const { currentPictureReceiver, currentUploadReceiver } = await import('../src/agents/native-engine-provider.ts');
    assert.ok(currentPictureReceiver());
    assert.ok(currentUploadReceiver());
    await assert.rejects(r.nested('absent'), { code: 'scope_missing' });
    await assert.rejects(r.nested('joined'), { code: 'scope_missing' });
    for (const tool of ['workspace_task', 'workspace_open', 'generate_image', 'recover_image']) {
      await assert.rejects(r.invoke(tool, async () => assert.fail()), { code: 'scope_missing' });
    }
  }), 'Order 43: shipped');
  assert.equal(r.sends.length, 2);
}));

test('a hosted subscription follow-up is never folded into a key or subscription head, or vice versa', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t);
  const rows = f.stores.turnJobs;
  for (const pair of ['sk', 'ss', 'ks']) {
    const threadTs = '180000000' + (['sk', 'ss', 'ks'].indexOf(pair) + 1) + '.000001';
    for (let i = 0; i < 2; ++i) {
      const id = pair + i;
      const assignment = { ...f.job.assignment };
      if (pair[i] === 'k') delete assignment.modelRoute;
      rows.enqueue({ id, msgKey: id, evtKey: id, assignment, turn: { ...f.job.turn, eventId: id,
        threadTs, messageTs: threadTs.slice(0, -1) + (i + 1), source: i ? 'implicit_thread_reply' : 'app_mention' } });
    }
    assert.equal(rows.fold({ phase: 'start', headId: pair + 0 }).messages.length, 0);
  }
}));

async function slackReply(t: TestContext, f: Awaited<ReturnType<typeof staged>> & {
  view?: NonNullable<Parameters<typeof linkedRunner>[1]['view']>;
  sandboxWork?: NonNullable<Parameters<typeof linkedRunner>[1]['sandboxWork']>;
  earlierPicture?: boolean;
  failure?: () => Promise<Response>; arrange?: (runner: ReturnType<typeof linkedRunner>) => void;
}, tool = async () => {}, prior = '', limits?: string) {
  const r = linkedRunner(t, f, limits);
  f.arrange?.(r);
  const { turn, assignment } = f.job;
  const posts: string[] = [];
  const ok = async () => ({ ok: true, channel: turn.channelId, ts: '1800000000.000005', messages: [] });
  const post = async (input: { text?: string; markdown_text?: string; chunks?: { text?: string }[] }) => {
    posts.push(input.text ?? input.markdown_text ?? input.chunks?.map(c => c.text).join('') ?? '');
    return ok();
  };
  const client = { apiCall: ok, assistant: { threads: { setStatus: ok } }, reactions: { add: ok, remove: ok },
    conversations: { replies: f.earlierPicture ? async () => ({ ok: true, messages: [
      { ts: turn.threadTs, user: turn.userId, text: 'See attached.', files: [
        { id: 'F0EARLIER01', name: 'earlier.png', mimetype: 'image/png', size: 512 },
      ] },
    ] }) : ok, history: ok, info: async () => ({ ok: true, channel: { id: turn.channelId, is_member: true } }),
      members: async () => ({ ok: true, members: [turn.userId, 'UBOT'] }) },
    users: { info: async () => ({ ok: true, user: { id: turn.userId, team_id: turn.workspaceId } }) },
    chat: { postMessage: post, startStream: post, appendStream: post, stopStream: post, update: post, delete: ok } };
  const env = { ...f.env, [CHICKPEA_SLACK_AGENT_BINDING]: {
    idFromName: (id: string) => id, get: () => ({ chickpeaWake: async () => 'history' }),
  } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true, channel: { id: turn.channelId, is_member: true },
    members: ['UBOT', turn.userId], user: { id: turn.userId, team_id: turn.workspaceId } });
  t.after(() => { globalThis.fetch = originalFetch; });
  const { bindWebConversation } = await import('../src/slack/web-conversation-binding.ts');
  const installationContext = await bindWebConversation({ workspaceId: turn.workspaceId, transportMode: 'direct' as const,
    botUserId: 'UBOT', botToken: 'synthetic', sharedAppReads: false, client: client as never },
    turn.workspaceId, f.plan.conversation.channelId, () => f.app.webChat!);
  let dispatched: { message: string; ids: readonly string[] | undefined } | undefined;
  await runTurn(turn, assignment, env, {
    installationContext, turnId: f.job.id, appStores: f.app, settingsStore: f.app.settings,
    locallyStopped: () => f.stores.turnJobs.runnerView(f.job.id).job?.stop?.role === 'stopped',
    stopEnding: { finish: async () => ({ stopperUserId: turn.userId, unread: 0, pullRequests: [], windingDown: false }) },
    runtimePlanDecision: f.decision, usageRecordingEnabled: false, publicUrl: 'https://example.invalid',
    async agentPrompt(input) {
      dispatched = { message: input.message, ids: input.threadFileIds };
      assert.equal(input.runtimePlan?.harnessRevision, f.plan.harnessRevision);
      await stageTurnInputForDispatch({ ...input, stageTurnInput: r.stageInput }, f.dispatch, f.plan,
        r.observation, undefined, Date.now(), true);
      let failure: string | undefined;
      const text = await r.run(tool, prior).catch(error => {
        if (!outOfUsageOf(error)) throw error;
        failure = error.message;
        return 'error';
      });
      if (!text || text === 'error' || text === 'aborted') {
        const { promptSlackThreadAgent } = await import('../src/slack/flue-dispatch.ts');
        const { AgentRunError } = await import('@flue/runtime');
        const { submissionId } = f.request;
        return promptSlackThreadAgent({
          ...input, handle: {} as never,
          state: { ...input.state, dispatchEnvelope: f.dispatch,
            dispatchReceipt: { submissionId, acceptedAt: new Date().toISOString(), uid: 'fixture' },
            recordSettlement: async value => value },
          async observeReply() {
            throw new AgentRunError({ outcome: 'failed', submissionId,
              cause: { type: 'operation_failed', message: 'Agent turn failed: ' + (failure ?? r.errorMessage) } });
          },
        });
      }
      return { text, requestedModel: f.plan.model, returnedModel: null, reportedUsage: null, usageCompleteness: 'not_reported' };
    },
  });
  return { r, posts: posts.join(''), dispatched };
}

test('a hosted refusal matches its link log and leaves the Slack failure and Owner status unchanged', t =>
  withCloudflareUserAgent(async () => {
    const state = linkedPorts(t);
    const f = await staged(t, 'trial', true, 'app_mention');
    const { status } = rejectionFixture(f);
    const before = await status();
    const warnings = t.mock.method(console, 'warn', () => {});
    const logs = t.mock.method(console, 'log', () => {});
    const { r, posts } = await slackReply(t, f, async () => {
      state.customer = false;
      state.now += 30_000;
    });
    const { AGENT_FAILURE_TEXT } = await import('../src/slack/web-client-presenter.ts');
    assert.ok(posts.includes(AGENT_FAILURE_TEXT));
    assert.ok(!posts.includes('unfunded'));
    assert.deepEqual(r.sends, [true]);
    const link = logs.mock.calls.find(call => call.arguments[0]?.event === 'chickpea.native_engine.link_attempt');
    assert.ok(link?.arguments[0].turnRef);
    const event = 'chickpea.native_engine.hosted_refusal';
    assert.deepEqual(warnings.mock.calls.filter(call => call.arguments[0]?.event === event).map(call => call.arguments),
      [[{ event, site: 'model', reason: 'unfunded', flueSubmissionRef: link.arguments[0].flueSubmissionRef, turnRef: link.arguments[0].turnRef }]]);
    state.customer = true;
    assert.deepEqual(await status(), before);
  }));

for (const source of ['app_mention', 'dm_message', 'implicit_thread_reply'] as const) {
  test('Slack ' + source + ' freezes, stages and delivers a scoped two-step reply', t => withCloudflareUserAgent(async () => {
    const state = linkedPorts(t);
    const thread = source === 'implicit_thread_reply';
    const f = await staged(t, 'fixture_a', true, source);
    assert.equal(f.plan.codingWorkspace, undefined);
    assert.equal(f.plan.imageCapability?.filled, false);
    const { r, posts } = await slackReply(t, f, async () => {}, thread ? 'Number 43' : '');
    assert.ok(posts.includes('Order 43: shipped'), 'missing delivered answer');
    assert.equal(r.history(), thread);
    assert.deepEqual(r.commands, ['claim', 'permit', 'result', 'permit', 'erase']);
    assert.deepEqual(r.sends, [true, true]);
    assert.deepEqual([state.enrollment, state.funding, r.seats.rows], [1, 1, 1]);
  }));
}

for (const provider of ['Claude', 'ChatGPT'] as const) {
  for (const origin of ['ask', 'setup', 'handoff', 'oauth'] as const) {
    test('hosted ' + provider + ' answers a Slack continuation for the original member (' + origin + ')', t =>
      withCloudflareUserAgent(async () => {
        if (provider === 'Claude') linkedPorts(t);
        const f = provider === 'ChatGPT' ? await chatgpt(t, undefined, origin) : await staged(t, 'fixture_a', true, origin);
        const { turn } = f.job;
        const member = f.stores.identity.resolveSlackIdentity(turn.workspaceId, 'U12345678')!.membership;
        assert.equal(turn.actorMembershipId, member.id);
        assert.equal(f.plan.actorMembershipId, member.id);
        assert.equal(f.plan.modelRoute?.harness, provider === 'Claude' ? 'claude-code' : 'codex');
        const fees = recordFees(f.request.submissionId);
        const { r, posts } = await slackReply(t, f);
        assert.match(posts, /Order 43: shipped/);
        assert.deepEqual(r.sends, [true, true]);
        assert.deepEqual(r.records, ['customer', 'customer']);
        assert.deepEqual(fees, ['chat', 'task']);
        f.db.run("UPDATE identity_memberships SET status = 'removed'");
        assert.equal(await f.issue(), 'member_inactive');
      }));
  }
}

test('hosted web chat can resume setup and sign-in but cannot ask or hand off to another Agent', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t, 'fixture_a', true, 'web');
    const { assignment, turn } = f.job;
    for (const patch of [{ setupWake: { setupOperationId: 'fixture', notice: 'Done.' } }, { eventId: oauthResumeTurnJobId('fixture') }]) {
      const routed = await routeAssignment(assignment, f.app.config, f.env, { ...turn, ...patch });
      assert.equal(routed.modelRoute?.payer, 'workspace-subscription');
    }
    for (const patch of [{ agentAsk: { fromAgentId: 'agent_asker', fromAgentName: 'Asker', originMessageTs: turn.threadTs } },
      { frontDesk: { via: 'handoff' as const, fromAgentId: CHICKPEA_AGENT_ID } }]) {
      const routed = await routeAssignment(assignment, f.app.config, f.env, { ...turn, ...patch });
      assert.equal(routed.modelUnavailable, true);
    }
  }));

test('a held Slack subscription cannot answer in a different web conversation', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t, 'fixture_a', true, 'dm_message');
  const { mintWebConversationId } = await import('../src/slack/web-conversation-id.ts');
  f.job.turn.channelId = f.job.assignment.channelId = mintWebConversationId();
  const { r, posts } = await slackReply(t, f);
  assert.equal(r.phases.length, 0);
  assert.equal(r.commands.length, 0);
  const { WEB_CHAT_AGENT_FAILURE_TEXT } = await import('../src/slack/web-client-presenter.ts');
  assert.ok(posts.includes(WEB_CHAT_AGENT_FAILURE_TEXT));
}));

test('released peers refuse the unchanged stored subscription plan without a plain retry', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t, 'fixture_a', true, 'app_mention');
    const { portsForBegin } = await import('../src/slack/legacy-turn-store.ts');
    const { hasImplicitKeys } = await import('../src/agents/turn-selections.ts');
    const { releasedPlan } = await import('./helpers/mixed-build.ts');
    const stored = f.stores.turnJobs.getFrozenRuntimePlan(f.job.id)!.runtimePlan;
    assert.equal(stored.modelRoute?.payer, 'workspace-subscription');
    assert.equal(stored.modelRoute?.harness, 'claude-code');
    assert.ok(stored.modelRoute?.connection?.selectionRevision);
    assert.equal(hasImplicitKeys(f.plan), false);
    assert.deepEqual(f.plan, stored);
    assert.deepEqual(f.dispatch.initialData, stored);
    let writes = 0;
    const old = portsForBegin({ env: f.env, turnJobs: { freezeRuntimePlan() { writes++; } } } as never, {});
    await assert.rejects(async () => old.turnJobs.freezeRuntimePlan(f.job.id, f.plan), /lacks engine/);
    assert.equal(writes, 0);
    // A peer change after the capability check can still reach a released parser.
    const stages: unknown[] = [];
    const agent = {
      async chickpeaWake() { return true; },
      async chickpeaStageTurnInput(json: string, ...rest: unknown[]) {
        const { runtimePlan } = JSON.parse(json);
        stages.push({ runtimePlan, implicit: rest[3] });
        releasedPlan(runtimePlan);
      },
    };
    const env = { ...f.env, [CHICKPEA_SLACK_AGENT_BINDING]: { idFromName: String, get: () => agent } };
    await assert.rejects(stageTurnInputForDispatch({
      env, turnId: f.job.id, conversationKey: f.plan.conversation.continuityKey, requestedModel: model,
      message: f.job.turn.text, state: {} as never,
    }, f.dispatch, f.plan, { generation: f.job.id }, undefined, Date.now()), { status: 503 });
    assert.deepEqual(stages, [{ runtimePlan: JSON.parse(JSON.stringify(stored)), implicit: undefined }]);
    assert.deepEqual(f.stores.turnJobs.getFrozenRuntimePlan(f.job.id)!.runtimePlan, stored);
    assert.deepEqual(f.plan, stored);
  }));

for (const loss of ['customer', 'enrolled', 'member', 'agent', 'disconnect', 'key', 'Stop', 'overflow'] as const) {
  test('Slack ends with the existing text after ' + loss, t => withCloudflareUserAgent(async () => {
    const state = linkedPorts(t);
    const { SlackHarnessTurn } = await import('../src/agents/slack-harness.ts');
    const steps = loss === 'overflow' ? t.mock.method(SlackHarnessTurn.prototype, 'step') : undefined;
    const f = await staged(t, 'fixture_a', true, loss === 'overflow' ? 'implicit_thread_reply' : 'dm_message');
    const { r, posts } = await slackReply(t, f, async () => {
      if (loss === 'customer' || loss === 'enrolled') { state[loss] = false; state.now += 30_000; }
      if (loss === 'member') f.db.run("UPDATE identity_memberships SET status = 'removed'");
      if (loss === 'agent') f.db.run("UPDATE config_agents SET credential_incarnation = 'changed'");
      if (loss === 'disconnect' || loss === 'key') {
        const member = f.stores.identity.getMembership(f.request.actorMembershipId!)!;
        const actor = { membershipId: member.id, userId: member.userId, organizationId: member.organizationId,
          session: '0'.repeat(64), installationId: f.plan.installation!.installationId };
        const result = await workspaceConnection({ db: f.db, env: f.env, identity: f.stores.identity, settings: f.stores.settings },
          attestConnectionAction(f.env, { actor, vendor: 'anthropic', expectedRevision: f.plan.modelRoute!.connection!.selectionRevision,
            ...(loss === 'key' ? { kind: 'select', method: 'api_key' } : { kind: 'disconnect' }) }));
        assert.ok('status' in result);
      }
      if (loss === 'Stop') f.stores.turnJobs.steer({ kind: 'stop', threadKey: turnStopThreadKey(f.job.turn, f.job.assignment),
        source: 'typed', stopperUserId: f.job.turn.userId, cutoffTs: '1800000000.000002' });
    }, loss === 'overflow' ? 'earlier '.repeat(550_000) : '');
    if (loss === 'disconnect' || loss === 'key') {
      // A later turn can use the saved key. The frozen turn still cannot.
      const before = state.enrollment;
      const { modelRoute: previous, ...fresh } = f.job.assignment;
      const next = await routeAssignment(fresh, f.app.config, f.env, f.job.turn);
      assert.equal(next.modelRoute?.payer, 'workspace-key');
      const admitted = await assignmentForPlan(next, f.app.config, f.env);
      assert.equal(admitted.modelRoute?.payer, loss === 'key' ? 'workspace-key' : undefined);
      assert.equal(state.enrollment, before);
      assert.equal(previous?.payer, 'workspace-subscription');
      await f.denied();
      assert.equal(r.commands.filter(command => command === 'claim').length, 1);
    }
    if (steps) {
      assert.equal(steps.mock.callCount(), 1);
      await assert.rejects(steps.mock.calls[0]!.result!, /^Error: Slack worker failed\.$/);
      assert.ok(!r.commands.includes('claim'));
    }
    assert.equal(r.sends.length, loss === 'overflow' ? 0 : 1);
    assert.equal(r.seats.rows, loss === 'overflow' ? 0 : 1);
    const { AGENT_FAILURE_TEXT } = await import('../src/slack/web-client-presenter.ts');
    assert.ok(posts.includes(loss === 'Stop' ? 'Stopped by <@U12345678>.' : AGENT_FAILURE_TEXT));
  }));
}

test('a scripted model can disclose the limits from its first launch in a Slack reply', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t, 'fixture_a', true, 'dm_message');
    const { HOSTED_CLAUDE_LIMITS } = await import('../src/agents/slack-thread.ts');
    const { r, posts } = await slackReply(t, f, undefined, '', HOSTED_CLAUDE_LIMITS);
    assert.equal(r.sends.length, 1);
    assert.ok(posts.includes(HOSTED_CLAUDE_LIMITS));
    assert.doesNotMatch(posts, /image (?:generation and )?inspection|PDF page rendering/);
  }));

test('the legacy analysis path still cannot open a hosted side prompt for images or PDFs', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const { plan } = await staged(t);
    const { createSlackAttachmentAnalysis, formatSlackAttachmentSignal } = await import('../src/slack/attachment-context.ts');
    const { HOSTED_CLAUDE_LIMITS } = await import('../src/agents/slack-thread.ts');
    assert.match(HOSTED_CLAUDE_LIMITS, /practice runs/);
    assert.match(HOSTED_CLAUDE_LIMITS, /API key.*do the rest/);
    assert.match(HOSTED_CLAUDE_LIMITS, /Running a command.*with your own tools is not one of these/);
    assert.match(HOSTED_CLAUDE_LIMITS, /Read text files with read_slack_file/);
    let calls = 0;
    const result = await createSlackAttachmentAnalysis({
      plan, gateway: {} as never, intake: { kind: 'ready', request: 'Read', fileIds: ['F1', 'F2', 'F3'], count: 3 },
      async prompt() { calls++; return { text: 'unexpected' }; },
      normalize: async () => ({ attachments: [
        { ordinal: 1, fileId: 'F1', label: 'A', filename: 'a.txt', kind: 'text', text: 'hello', handle: 'file:1',
          representation: 'text_original', contentType: 'text/plain' },
        { ordinal: 2, fileId: 'F2', label: 'B', filename: 'b.png', kind: 'image', representation: 'image_original',
          contentType: 'image/png', image: { type: 'image', data: 'aQ==', mimeType: 'image/png' } },
        { ordinal: 3, fileId: 'F3', label: 'C', filename: 'c.pdf', kind: 'pdf', representation: 'pdf_original',
          contentType: 'application/pdf', bytes: new Uint8Array(), text: '', pdfCompleteness: 'native_required' },
      ], failures: [], totalBytes: 10, totalCharacters: 5 }),
    });
    assert.equal(calls, 0);
    const { body } = formatSlackAttachmentSignal(result);
    assert.match(body, /handle=file:1 .*read_slack_file/);
    assert.match(body, /This Agent’s model cannot read images/);
    assert.match(body, /Provide a text-searchable PDF so its contents can be verified completely/);
  }));

for (const transition of ['reconnect', 'replace', 'reselect'] as const) test(
  'hosted turns use the current sign-in after ' + transition, t => withCloudflareUserAgent(async () => {
  const state = linkedPorts(t);
  const installationId = 'trial';
  const workspace = turnJob('first').turn.workspaceId;
  const fixture = await hostedOwner(t, { ...transportEnv(installationId), ENGINE: unusedEngineBinding }, workspace);
  const { env, store, stores } = fixture;
  const member = stores.identity.resolveSlackIdentity(workspace, 'U12345678')!.membership;
  const actor = { membershipId: member.id, userId: member.userId, organizationId: member.organizationId,
    session: '0'.repeat(64), installationId };
  const { intakeContext } = await import('../src/config/workspace-connection.ts');
  const { workspaceRing, workspaceScope } = await import('../src/config/workspace-connection-record.ts');
  const { encryptSlackSecretEnvelope } = await import('../src/slack/secret-envelope.ts');
  const { loadWorkerCredentialKeyring } = await import('../src/slack/worker-credential-keyring.ts');
  const scope = workspaceScope(store, 'anthropic');
  const read = () => readWorkspaceConnection(store, 'anthropic');
  let token = 'sk-ant-oat01-' + 'synthetic'.repeat(5);
  async function connect() {
    const revision = crypto.randomUUID();
    const expectedRevision = read().revision;
    const envelope = await encryptSlackSecretEnvelope(workspaceRing(loadWorkerCredentialKeyring(env), 'pending', env),
      intakeContext(scope, actor.session, expectedRevision, revision), { token });
    const result = await workspaceConnection(store, attestConnectionAction(env, {
      kind: 'connect', actor, vendor: 'anthropic', expectedRevision, revision, scope, envelope,
    }));
    assert.ok('status' in result && result.status.subscriptionConnected);
  }
  async function select(method: 'api_key' | 'subscription') {
    const selected = await workspaceConnection(store, attestConnectionAction(env, {
      kind: 'select', actor, vendor: 'anthropic', expectedRevision: read().revision, method,
    }));
    assert.ok('status' in selected && selected.status.method === method);
  }
  async function run(step: number) {
    const ts = '1800000000.00000' + step;
    const f = await staged(t, installationId, true, undefined, { threadTs: ts, messageTs: ts }, { ...fixture, step });
    const r = linkedRunner(t, { ...f, expectedToken: token });
    assert.equal(await r.run(), 'Order 43: shipped');
    assert.deepEqual(r.sends, [true, true]);
    assert.equal(r.seats.rows, 1);
    return f;
  }
  await connect();
  await select('subscription');
  let previous = await run(1);
  for (const step of [2, 3]) {
    if (transition === 'reselect') await select('api_key');
    else {
      if (transition === 'reconnect') {
        const disconnected = await workspaceConnection(store, attestConnectionAction(env, {
          kind: 'disconnect', actor, vendor: 'anthropic', expectedRevision: read().revision,
        }));
        assert.ok('status' in disconnected && disconnected.status.revision === null);
      } else token = 'sk-ant-oat01-' + 'replacement'.repeat(4) + step;
      await connect();
    }
    await select('subscription');
    state.now += 80_000;
    const old = previous.plan.modelRoute!.connection!;
    assert.notEqual(read().revision, old.selectionRevision);
    assert.equal(read().generation === old.generation, transition === 'reselect');
    const warnings = t.mock.method(console, 'warn', () => {});
    assert.equal(await previous.issue(), 'route_changed');
    const event = 'chickpea.native_engine.hosted_refusal';
    const reason = transition === 'reselect' ? 'selection_revision' : 'connection_generation';
    const { opaqueTurnRef } = await import('../src/observability/runtime-latency.ts');
    assert.deepEqual(warnings.mock.calls.filter(call => call.arguments[0]?.event === event).map(call => call.arguments),
      [[{ event, site: 'owner_permit', flueSubmissionRef: opaqueId('fluesubmission', previous.request.submissionId), reason, turnRef: opaqueTurnRef(previous.job.id) }]]);
    warnings.mock.restore();
    previous = await run(step);
  }
}));

for (const failure of ['transport_key', 'access_open', 'transport_seal'] as const) {
  test('owner names ' + failure + ' only in its permit log', t => withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t);
    const env: import('../src/config/state-backend.ts').PlatformEnv = { ...f.env, ENGINE: { idFromName: () => 'object', get: () => assert.fail() } };
    if (failure === 'transport_key') delete env.CHICKPEA_ENGINE_TRANSPORT_KEY;
    else {
      // Keep crypto arguments out of the mock call history.
      const method = failure === 'access_open' ? 'decrypt' : 'encrypt';
      Object.defineProperty(crypto.subtle, method, { configurable: true, value: async () => {
        throw new Error('private failure details');
      } });
      t.after(() => { Reflect.deleteProperty(crypto.subtle, method); });
    }
    const warnings = t.mock.method(console, 'warn', () => {});
    const checked = await authorizeEngineSource(f.stores, env, { ...f.request,
      hosted: { ...f.request.hosted, phase: 'check' } }, true);
    assert.ok(typeof checked === 'object' && checked.kind === 'checked');
    assert.equal(await authorizeEngineSource(f.stores, env, f.request, true), 'route_changed');
    const event = 'chickpea.native_engine.hosted_refusal';
    const { opaqueTurnRef } = await import('../src/observability/runtime-latency.ts');
    assert.deepEqual(warnings.mock.calls.filter(call => call.arguments[0]?.event === event).map(call => call.arguments),
      [[{ event, site: 'owner_permit', flueSubmissionRef: opaqueId('fluesubmission', f.request.submissionId), reason: failure, turnRef: opaqueTurnRef('object') }]]);
  }));
}

async function chatgpt(t: TestContext, lifetime?: number, slack?: SlackCase, installationId = 'fixture_a') {
  linkedPorts(t);
  configureWorkspaceSubscriptionEnrollment(async (_, provider) => provider === 'openai');
  const owner = await hostedOwner(t, { ...transportEnv(installationId), ENGINE: unusedEngineBinding },
    turnJob('fixture').turn.workspaceId, false);
  await seedSubscription(owner.store.db, 'openai', lifetime, owner.env);
  const f = await staged(t, installationId, true, slack, undefined, { ...owner, step: 1 }, 'openai/gpt-6.1-terra');
  const selected = readWorkspaceConnection(owner.store, 'openai');
  return { ...f, store: owner.store, expectedToken: syntheticAccess(selected.expiresAt!) };
}

for (const provider of ['Claude', 'ChatGPT'] as const) {
  for (const scenario of ['limit', 'limit on web', 'limit with untrusted reset', 'short throttle', 'overload', 'challenge'] as const) {
    const source = scenario === 'limit on web' ? 'web' : 'app_mention';
    test('hosted ' + (source === 'web' ? 'web ' : 'Slack ') + provider + ' ' + scenario, t => withCloudflareUserAgent(async () => {
      const codex = provider === 'ChatGPT';
      if (!codex) linkedPorts(t);
      const f = codex ? await chatgpt(t, undefined, source) : await staged(t, 'fixture_a', true, source);
      const store = rejectionFixture(f).store;
      const read = () => readWorkspaceConnection(store, codex ? 'openai' : 'anthropic');
      const before = read();
      const limited = scenario.startsWith('limit');
      const challenge = scenario === 'challenge';
      const overload = scenario === 'overload';
      const type = challenge ? 'authentication_error' : overload ? 'overloaded_error' :
        limited && codex ? 'usage_limit_reached' : 'rate_limit_error';
      const reset = scenario === 'limit with untrusted reset';
      const logs = (['log', 'info', 'warn', 'error'] as const).map(method => t.mock.method(console, method, () => {}));
      const { posts, r } = await slackReply(t, { ...f, failure: async () => Response.json({ error: {
        type, message: 'private_reply', plan_type: 'private_plan', account_id: 'private_account',
        ...(reset && { resets_at: 1900000000 }),
      } }, { status: challenge ? 401 : overload ? 529 : 429, headers: {
        ...(!codex && limited && { 'anthropic-ratelimit-unified-status': 'rejected',
          'anthropic-ratelimit-unified-representative-claim': 'seven_day' }),
        ...(reset && { 'anthropic-ratelimit-unified-reset': '1900000000', 'retry-after': '30' }),
      } }) });
      const { AGENT_FAILURE_TEXT } = await import('../src/slack/web-client-presenter.ts');
      assert.equal(source === 'web' ? firstWebReply(f) : posts, limited ?
        `This workspace's ${provider} subscription has reached its usage limit, so I can't answer right now. It works again when the limit resets.` :
        AGENT_FAILURE_TEXT);
      assert.deepEqual(r.sends, [true]);
      assert.equal(r.renewals, Number(codex && challenge));
      assert.doesNotMatch(JSON.stringify([posts, r.errorMessage, logs.map(log => log.mock.calls.map(c => c.arguments))]),
        /private_reply|private_plan|private_account/);
      if (!challenge) {
        assert.deepEqual(read(), before);
        await f.permit();
      }
    }));
  }
}

test('hosted ChatGPT Slack mention uses Codex for both steps and refuses a revoked selection', t =>
  withCloudflareUserAgent(async () => {
    const f = await chatgpt(t, undefined, 'app_mention');
    assert.equal(f.plan.modelRoute?.harness, 'codex');
    const { posts, r } = await slackReply(t, f);
    assert.match(posts, /Order 43: shipped/);
    assert.deepEqual(r.sends, [true, true]);
    assert.deepEqual(r.records, ['customer', 'customer']);
    configureWorkspaceSubscriptionEnrollment(async (_, provider) => provider === 'anthropic');
    const routed = await routeAssignment(f.job.assignment, f.app.config, f.env, f.job.turn);
    assert.ok(routed.modelUnavailable && !routed.modelRoute && !routed.modelCredential);
    await f.denied();
  }));

test('hosted ChatGPT renews only at permit and seals just the rotated access for this installation', t =>
  withCloudflareUserAgent(async () => {
    const f = await chatgpt(t, -60_000);
    const before = readWorkspaceConnection(f.store, 'openai');
    let posts = 0;
    const expiresAt = (Math.floor(Date.now() / 1000) + 172800) * 1000;
    const send = async () => {
      posts++;
      return Response.json({ access_token: syntheticAccess(expiresAt), refresh_token: 'fabricated_replacement' });
    };
    const check = await authorizeEngineSource(f.stores, f.env, { ...f.request, hosted: { ...f.request.hosted, phase: 'check' } },
      true, { fetch: send });
    assert.ok(typeof check === 'object' && check.kind === 'checked');
    assert.equal(posts, 0);
    const result = await authorizeEngineSource(f.stores, f.env, f.request, true, { fetch: send });
    assert.equal(posts, 1);
    assert.ok(typeof result === 'object' && result.kind === 'workspace');
    const { source } = result;
    assert.ok(source.expiresAt && source.expiresAt > before.expiresAt!);
    assert.notEqual(source.revision, before.accessRevision);
    assert.equal(source.revision, readWorkspaceConnection(f.store, 'openai').accessRevision);
    assert.ok(verifySource(f.env, source));
    assert.ok(!verifySource(transportEnv('fixture_b'), source));
    const { openTransport } = await import('../src/config/engine-transport-outbound.ts');
    const access = await openTransport(f.env, source);
    assert.deepEqual(Object.keys(access).sort(), ['accessToken', 'accountId', 'expiresAt']);
    assert.ok('accessToken' in access && access.accessToken === syntheticAccess(expiresAt));
  }));

for (const minutes of [4, 6]) {
  test('hosted ChatGPT renewal failure with ' + minutes + ' minutes left respects the five-minute floor', t =>
    withCloudflareUserAgent(async () => {
      const f = await chatgpt(t, minutes * 60_000);
      const send = t.mock.fn(async () => new Response(null, { status: 503 }));
      const result = await authorizeEngineSource(f.stores, f.env, f.request, true, { fetch: send });
      assert.equal(send.mock.callCount(), 1);
      if (minutes < 5) assert.ok(result === 'route_changed');
      else assert.ok(typeof result === 'object' && result.kind === 'workspace' && verifySource(f.env, result.source));
    }));
}

test('hosted ChatGPT challenges force one paced renewal without retiring the sign-in', t =>
  withCloudflareUserAgent(async () => {
    const f = await chatgpt(t);
    const source = await f.permit();
    assert.equal(await rejectEngineCredential(f.stores, f.env, 'codex', source.bindingDigest), false);
    const runner = linkedRunner(t, { ...f, failure: refusal() });
    assert.equal(await runner.run(), 'error');
    assert.deepEqual(runner.sends, [true]);
    assert.equal(runner.renewals, 1);
    assert.equal((await runner.rpc.engineRenew('0'.repeat(64))).value, false);
    assert.ok((await runner.rpc.engineRenew(source.bindingDigest)).value);
    await runner.settle();
    assert.equal(runner.renewals, 1);
    assert.equal((await f.permit()).revision, source.revision);
  }));

for (const provider of ['Claude', 'ChatGPT'] as const) for (const source of ['app_mention', 'web'] as const) {
  test(provider + ' ' + source + ' monthly hours refuse before boot with one content-free notice and no charge', t => withCloudflareUserAgent(async () => {
    if (provider === 'Claude') linkedPorts(t);
    const f = provider === 'Claude' ? await staged(t, 'fixture_a', true, source) : await chatgpt(t, undefined, source);
    const warnings = t.mock.method(console, 'warn', () => {});
    const { posts, r } = await slackReply(t, { ...f, arrange(runner) {
      runner.seats.kv.set('chickpea.engine.monthly-hours.v1', { at: Date.now(), usedMs: 150 * 3_600_000 });
    } });
    assert.equal(source === 'web' ? firstWebReply(f) : posts, 'This workspace has used its 150 hours of subscription time this month. Subscription Agents answer again on the 1st at 00:00 UTC. An Agent on an API key works now.');
    assert.deepEqual([r.container.calls.started, r.sends, r.records, r.renewals], [[], [], [], 0]);
    assert.deepEqual(r.commands, ['claim']);
    const event = 'chickpea.native_engine.link_refused';
    assert.deepEqual(warnings.mock.calls.filter(c => c.arguments[0]?.event === event)
      .map(c => c.arguments), [[{ event, command: 'start', flueSubmissionRef: opaqueId('fluesubmission', f.request.submissionId), reason: 'monthly_hours', hours: 150 }]]);
  }));
}

function occupied(r: ReturnType<typeof linkedRunner>, until: number) {
  r.seats.value = new Map([
    [engineSandboxId('first', 'fixture_a'), until],
    [engineSandboxId('second', 'fixture_a'), Date.now() + 120_000],
  ]);
}

for (const provider of ['Claude', 'ChatGPT'] as const) for (const outcome of ['free', 'timeout', 'web'] as const) {
  test(provider + ' third subscription request waits for a session: ' + outcome, t => withCloudflareUserAgent(async () => {
    const source = outcome === 'web' ? 'web' : 'app_mention';
    if (provider === 'Claude') linkedPorts(t);
    const f = provider === 'Claude' ? await staged(t, 'fixture_a', true, source) : await chatgpt(t, undefined, source);
    const fees: string[] = [];
    configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
      admit: async () => assert.fail(), charge: async () => assert.fail(),
      postFee: async ({ tier }) => { fees.push(tier); return { kind: 'posted' }; } });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const claims: { job: string; proof: string; at: number }[] = [];
    const { posts, r } = await slackReply(t, { ...f, arrange(runner) {
      occupied(runner, Date.now() + (outcome === 'free' ? 15_000 : 120_000));
      const send = runner.links.engineLink.bind(runner.links);
      runner.links.engineLink = async (call, max) => {
        if (call.op === 'claim') {
          claims.push({ job: call.request.job.submissionId, proof: call.source!.proof, at: call.source!.authorizedAt });
          assert.deepEqual(fees, []);
        }
        const result = await send(call, max);
        if (!result.ok && result.reason === 'capacity') {
          setImmediate(() => t.mock.timers.tick(claims.length === 1 ? 16_000 : 74_000));
        }
        return result;
      };
    } });
    assert.equal(claims.length, 2);
    assert.equal(claims[0]!.job, claims[1]!.job);
    assert.notEqual(claims[0]!.proof, claims[1]!.proof);
    assert.ok(claims[1]!.at - claims[0]!.at >= 16_000);
    if (outcome === 'free') {
      assert.match(posts, /Order 43: shipped/);
      assert.deepEqual(fees, ['chat', 'task']);
      assert.equal(r.container.calls.started.length, 1);
    } else {
      assert.equal(source === 'web' ? firstWebReply(f) : posts,
        "This workspace's subscription is busy with other requests, so I couldn't start on this one. Send it again in a minute.");
      assert.deepEqual([fees, r.records, r.sends, r.container.calls.started], [[], [], [], []]);
      assert.deepEqual(r.commands, ['claim', 'claim']);
    }
  }));
}

for (const end of ['abort', 'Stop', 'member', 'route', 'settled', 'deadline'] as const) {
  test('subscription wait ends before another claim on ' + end, t => withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    if (end === 'deadline') f.db.run('UPDATE turn_jobs SET dispatch_started_at = ? WHERE id = ?',
      Date.now() - CHICKPEA_SUBMISSION_DURABILITY.timeoutMs + 17_000, f.job.id);
    const r = linkedRunner(t, f);
    occupied(r, Date.now() + 60_000);
    const stop = new AbortController();
    const waiting = Promise.withResolvers<void>();
    const send = r.links.engineLink.bind(r.links);
    r.links.engineLink = async (call, max) => {
      const result = await send(call, max);
      if (!result.ok && result.reason === 'capacity') setImmediate(waiting.resolve);
      return result;
    };
    const pending = end === 'abort' ? r.run(undefined, '', stop.signal) : r.run();
    await waiting.promise;
    r.seats.value = undefined;
    const late = Promise.withResolvers<void>();
    if (end === 'abort') stop.abort();
    else if (end === 'deadline') {
      const check = r.rpc.engineAuthority.bind(r.rpc);
      r.rpc.engineAuthority = async (request, scoped) => {
        const reply = await check(request, scoped);
        if (request.hosted?.phase === 'permit') {
          setImmediate(() => t.mock.timers.tick(1_000));
          await late.promise;
        }
        return reply;
      };
      t.mock.timers.tick(1_000);
    } else {
      if (end === 'member') f.db.run("UPDATE identity_memberships SET status = 'removed'");
      if (end === 'route') f.db.run("DELETE FROM app_settings WHERE key = 'provider.anthropic.connection'");
      if (end === 'Stop') f.stores.turnJobs.steer({ kind: 'stop', threadKey: turnStopThreadKey(f.job.turn, f.job.assignment),
        source: 'typed', stopperUserId: f.job.turn.userId, cutoffTs: '1800000000.000002' });
      if (end === 'settled') {
        f.stores.turnJobs.recordFlueReceipt(f.job.id, { submissionId: f.request.submissionId, acceptedAt: new Date().toISOString(), uid: 'inst_' + 'A'.repeat(26) });
        f.stores.turnJobs.recordFlueSettlement(f.job.id, { outcome: 'failed', failureKind: 'agent', settledAt: Date.now() });
      }
      t.mock.timers.tick(5_000);
    }
    assert.equal(await pending, end === 'abort' || end === 'Stop' ? 'aborted' : 'error');
    if (end === 'deadline') assert.match(r.errorMessage!, /subscription_busy/);
    late.resolve();
    t.mock.timers.tick(100_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(r.commands, ['claim']);
    assert.deepEqual([r.records, r.sends, r.container.calls.started], [[], [], []]);
  }));
}

for (const reason of ['busy', 'no_grant', 'expired', 'lost', 'unavailable', 'launch_limit'] as const) {
  test('monthly hours leave the Slack reply unchanged for ' + reason, t => withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t, 'fixture_a', true, 'app_mention');
    const { posts } = await slackReply(t, { ...f, arrange(runner) {
      const link = runner.links.engineLink.bind(runner.links);
      runner.links.engineLink = async (call, max) => call.op === 'claim'
        ? { ok: false, reason, monthlyHours: 150 } : link(call, max);
    } });
    const { AGENT_FAILURE_TEXT } = await import('../src/slack/web-client-presenter.ts');
    assert.equal(posts, AGENT_FAILURE_TEXT);
  }));
}

test('monthly hours use the companion setting even when it resembles a retryable status', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t, 'fixture_a', true, 'app_mention');
  const { posts, r } = await slackReply(t, { ...f, arrange(runner) {
    const link = runner.links.engineLink.bind(runner.links);
    runner.links.engineLink = async (call, max) => call.op === 'claim'
      ? { ok: false, reason: 'capacity', monthlyHours: 503 } : link(call, max);
  } });
  assert.match(posts, /used its 503 hours of subscription time/);
  assert.doesNotMatch(r.errorMessage!, /503/);
  assert.deepEqual(r.records, []);
}));

test('hosted companion refuses a follow-up on an otherwise authorized permit', t => withCloudflareUserAgent(async () => {
  linkedPorts(t);
  const f = await staged(t);
  const r = linkedRunner(t, f);
  const send = r.links.engineLink.bind(r.links);
  let refused = false;
  r.links.engineLink = async (call, max) => {
    if (call.op === 'exchange' && call.request.command.kind === 'permit' && call.request.command.seq > 1) {
      const command = { ...call.request.command, followUp: 'another request' };
      const result = await r.engine.engineLink({ ...call, request: { ...call.request, command } }, max);
      refused = !result.ok && result.reason === 'no_grant';
    }
    return send(call, max);
  };
  assert.equal(await r.run(), 'Order 43: shipped');
  assert.ok(refused);
}));

function pageImage() {
  return new JpegEncoder(80).encode({ image: new MemoryImage({ width: 8, height: 8, numChannels: 3 }) });
}

for (const provider of ['Claude', 'ChatGPT'] as const) {
  for (const scenario of ['picture', 'page', 'web picture', 'web page', 'viewport', 'byte limit', 'pixel limit', 'read limit', 'denied', 'old companion', 'old main'] as const) {
    test('hosted visual read ' + provider + ' ' + scenario, t => withCloudflareUserAgent(async () => {
      const { enableHostedBrowser, look, openPicturePage } = await import('./helpers/engine-picture.ts');
      if (scenario === 'viewport') enableHostedBrowser(t);
      if (provider === 'Claude') linkedPorts(t);
      const { canViewSlackPictures, fileHandleIds } = await import('../src/slack/thread-files.ts');
      const { createReadSlackFileTool, MAX_FILE_READS_PER_TURN } = await import('../src/slack/slack-file-tool.ts');
      const { MAX_ENGINE_IMAGE_BYTES } = await import('../src/sandbox/native/practice-worker.ts');
      const photo = privatePreview('toolu_1');
      const pdf = makeTextPdf(['private-page-text', '']);
      const jpeg = Buffer.from(pageImage());
      if (scenario === 'pixel limit') jpeg.writeUInt16BE(1569, jpeg.indexOf(Buffer.from([255, 192])) + 5);
      const page = scenario === 'page' || scenario === 'web page' || scenario === 'pixel limit';
      const web = scenario.startsWith('web ');
      const source: SlackCase = web ? { webUpload: page
        ? { name: 'private.pdf', chunks: [Buffer.from(pdf).toString('base64')] }
        : { name: 'private.png', chunks: [photo.bytes] } } : 'app_mention';
      const f = provider === 'Claude' ? await staged(t, 'fixture_a', true, source) : await chatgpt(t, undefined, source);
      const { runAttachmentClient } = await import('../src/slack/agent-apps/files.ts');
      const chat = f.app.webChat!;
      const webClient = web && runAttachmentClient({ ...f.env, TAG_STATE: { getByName: () => ({
        webChatExecute: async (request: Parameters<typeof chat.execute>[0]) => ({ ok: true, value: await chat.execute(request) }),
        webChatPanel: async (request: Parameters<NonNullable<typeof chat.panel>>[0]) => ({ ok: true, value: await chat.panel!(request) }),
      }) } }, f.plan, undefined);
      const viewport = scenario === 'viewport';
      const log = { info() {}, warn() {}, error() {} };
      const logs: string[] = [];
      for (const key of ['log', 'info', 'warn', 'error'] as const) {
        t.mock.method(console, key, (...args: unknown[]) => { logs.push(JSON.stringify(args)); });
      }
      let downloads = 0;
      const reader = createReadSlackFileTool({
        instanceId: f.request.instanceId, turnKey: f.request.turnJobId + provider + scenario,
        pictures: scenario !== 'old main' && canViewSlackPictures(f.plan),
        fileIds: fileHandleIds([], web ? f.job.turn.attachments!.map(file => file.fileId) : ['F0PICTURE']),
        client: async () => ({
          async readAttachment(fileId, maxBytes, signal, accept) {
            downloads++;
            if (webClient) return webClient.readAttachment(fileId, maxBytes, signal, accept);
            if (scenario === 'denied') throw new Error('https://private.invalid/photo.png');
            if (scenario === 'byte limit') throw Object.assign(new Error(), { code: 'attachment_too_large' });
            assert.equal(maxBytes, MAX_ENGINE_IMAGE_BYTES);
            return page ? { fileId, filename: 'private.pdf', representation: 'pdf_original', contentType: 'application/pdf', bytes: pdf }
              : { fileId, filename: 'private.png', representation: 'image_original', contentType: 'image/png', bytes: Buffer.from(photo.bytes, 'base64') };
          },
        }),
      });
      const data = { file: 'file:1', ...(page ? { page: 2 } : scenario === 'old main' ? {} : { view: true }) };
      const view = viewport ? { ...look, async run(toolCallId: string) {
        const { createRuntimePlanArtifactTools, createRuntimePlanBrowserSession } = await import('../src/agents/slack-thread.ts');
        const { createArtifactReceiptAccumulator } = await import('../src/slack/artifact-receipts.ts');
        openPicturePage(t, () => jpeg);
        const browserSession = createRuntimePlanBrowserSession(f.plan);
        const tools = createRuntimePlanArtifactTools(f.plan,
          createArtifactReceiptAccumulator(() => {}), () => {}, { browserSession });
        const tool = tools.find(tool => tool.name === look.name);
        assert.ok(tool);
        return JSON.stringify(await tool.run({ toolCallId, data: look.args, log } as never));
      } } : { name: reader.name, args: data, async run(toolCallId: string) {
        assert.ok(is(reader.input!, data));
        const attempts = scenario === 'read limit' ? MAX_FILE_READS_PER_TURN : 1;
        for (let i = 0; i < attempts; i++) {
          const bad = await reader.run({ data: { file: 'file:2', view: true }, toolCallId: 'missing_' + i, log });
          assert.match(String(bad), /not one of this conversation/);
        }
        return String(await reader.run({ data, toolCallId, log }));
      } };
      const calls: EngineLinkCall[] = [];
      let renders = 0;
      const { r, posts } = await slackReply(t, { ...f, view, arrange(runner) {
        runner.container.state.render = async (bytes, number, count) => {
          renders++;
          assert.deepEqual([number, count], [2, 2]);
          assert.deepEqual(Buffer.from(bytes), Buffer.from(pdf));
          return jpeg;
        };
        const send = runner.links.engineLink.bind(runner.links);
        runner.links.engineLink = async (call, max) => {
          if (call.op === 'render' || call.op === 'exchange' && call.request.command.kind === 'result') calls.push(call);
          if (scenario === 'old main' && call.op === 'exchange' && call.request.command.kind === 'result') {
            // An unbound image cannot displace an older Worker's text-only reply.
            const { deploymentId: _, ...unbound } = call;
            const forged = { ...unbound, request: { job: call.request.job, command: { ...call.request.command, images: photo.images } } };
            assert.equal((await runner.engine.engineLink(forged)).ok, false);
          }
          const reply = await send(call, max);
          if (reply.ok && scenario === 'old companion') {
            delete reply.media;
            delete reply.pageBoot;
            delete reply.maxImageBytes;
          }
          return reply;
        };
      } });
      assert.match(web ? String(firstWebReply(f)) : posts, /Checked\./);
      assert.deepEqual(r.sends, [true, true]);
      assert.equal(r.viewed.length, 1);
      const [result] = r.viewed;
      assert.equal(downloads, viewport || scenario === 'old companion' || scenario === 'read limit' ? 0 : scenario === 'byte limit' ? 2 : 1);
      assert.equal(renders, Number(page));
      if (web || scenario === 'picture' || scenario === 'page' || viewport) {
        assert.match(result!.output, /attached to this result/);
        assert.deepEqual(result!.images, scenario.endsWith('picture') ? photo.images : [{ mediaType: 'image/jpeg', bytes: jpeg.toString('base64') }]);
      } else {
        const reason = scenario === 'byte limit' ? /too large.*smaller/ : scenario === 'read limit' ? /used its 20 file reads/ :
          scenario === 'old main' ? /cannot read images/ : /can’t view pictures/;
        assert.match(result!.output, reason);
        assert.equal(result!.images, undefined);
      }
      assert.equal(r.commands.at(-1), 'erase');
      assert.equal(r.container.api.running, false);
      r.wake();
      for (const call of calls) assert.equal((await r.engine.engineLink(call)).ok, false);
      const saved = JSON.stringify(r.storage.value);
      photo.check({ logs, saved: [saved] });
      for (const needle of ['private.png', 'private.pdf', 'private-page-text', 'private.invalid', jpeg.toString('base64')]) {
        assert.ok(!logs.join('').includes(needle) && !saved.includes(needle));
      }
    }));
  }
}

for (const [provider, from, to] of [
  ['Claude', 'fixture_a', 'fixture_b'], ['Claude', 'fixture_b', 'fixture_a'],
  ['ChatGPT', 'fixture_a', 'fixture_b'], ['ChatGPT', 'fixture_b', 'fixture_a'],
] as const) {
  test('hosted visual replay ' + provider + ' from ' + from + ' to ' + to + ' is refused during the same pending read', t => withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const { currentPictureReceiver } = await import('../src/agents/native-engine-provider.ts');
    const jpeg = pageImage();
    const foreign: EngineLinkCall[] = [];
    for (const installationId of [from, to]) {
      const f = provider === 'Claude' ? await staged(t, installationId) : await chatgpt(t, undefined, undefined, installationId);
      const photo = privatePreview('toolu_1');
      const runner = linkedRunner(t, { ...f, view: {
        name: 'read_slack_file', args: { file: 'file:1', page: 1 },
        async run(id) {
          const receiver = currentPictureReceiver()!;
          assert.ok(receiver?.renderPage);
          const pdf = makeTextPdf([installationId]);
          assert.deepEqual(await receiver.renderPage(id, pdf, 1, 1), jpeg);
          assert.equal(receiver.attach(id, photo.images[0]!, photo.output), 'attached');
          return photo.output;
        },
      } });
      runner.container.state.render = async () => jpeg;
      const send = runner.links.engineLink.bind(runner.links);
      let refused = 0;
      runner.links.engineLink = async (call, max) => {
        if (call.op === 'render' || call.op === 'exchange' && call.request.command.kind === 'result') {
          const job = call.op === 'render' ? call.job : call.request.job;
          // The once-only authorization has already been consumed by the main Worker.
          const stub = connectEngine(runner.env, engineSandboxId(f.request.turnJobId, installationId));
          assert.equal((await stub.engineLink(call)).ok, false);
          const { deploymentId: _, ...unbound } = call;
          assert.equal((await runner.engine.engineLink(unbound)).ok, false);
          if (installationId === from) foreign.push(call);
          else {
            const old = foreign.find(item => item.op === call.op)!;
            for (const replay of [old, { ...old, installationId: to, deploymentId: to },
              old.op === 'render' ? { ...old, installationId: to, deploymentId: to, job } :
                { ...call, deploymentId: from }]) {
              assert.equal((await runner.engine.engineLink(replay)).ok, false);
              refused++;
            }
          }
        }
        return send(call, max);
      };
      assert.equal(await runner.run(), 'Checked.');
      assert.deepEqual(runner.viewed[0]?.images, photo.images);
      if (installationId === to) assert.equal(refused, 6);
    }
  }));
}

test('hosted visual read rechecks membership after download and before the PDF leaves the Worker', t =>
  withCloudflareUserAgent(async () => {
    linkedPorts(t);
    const f = await staged(t);
    const { currentPictureReceiver } = await import('../src/agents/native-engine-provider.ts');
    const runner = linkedRunner(t, { ...f, view: {
      name: 'read_slack_file', args: { file: 'file:1', page: 1 },
      async run(id) {
        const render = currentPictureReceiver()?.renderPage;
        assert.ok(render);
        f.db.run("UPDATE identity_memberships SET status = 'removed'");
        assert.equal(await render(id, makeTextPdf(['private']), 1, 1), undefined);
        return 'No access.';
      },
    } });
    runner.container.state.render = async () => pageImage();
    assert.equal(await runner.run(), 'error');
    assert.ok(!runner.commands.includes('render'));
    assert.deepEqual(runner.sends, [true]);
  }));
