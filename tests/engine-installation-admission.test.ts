import { claudeSource, codexSource, transport } from './fixtures/workspace-source.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { fauxAssistantMessage, normalizeContext, type AssistantMessage, type Message } from '@earendil-works/pi-ai';

import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { engineSettings } from '../src/agents/engine-settings.ts';
import { openEngineTurn } from '../src/agents/engine-turn.ts';
import { createNativeEngineInterceptor } from '../src/agents/native-engine-provider.ts';
import { compileRuntimePlanV2, deriveRuntimePlanInstanceId } from '../src/agents/runtime-plan.ts';
import { SlackHarnessTurn } from '../src/agents/slack-harness.ts';
import { submissionDigests } from '../src/agents/submission-digest.ts';
import { createSlackTurnInput, type SlackTurnInput } from '../src/agents/turn-input.ts';
import * as authority from '../src/config/engine-authority.ts';
import {
  configureWorkspaceSubscriptionEnrollment, workspaceSubscriptionEnabled,
  configureInstallationAdmission, INSTALLATION_ADMISSION_TTL_MS, InstallationNotAdmittedError,
  isInstallationRefusal, resetInstallationAdmissionForTests, type InstallationAdmission,
} from '../src/config/installation-admission.ts';
import { installationOwnershipOf, scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configureModelRequestRecorder, createModelAccessInterceptor, resetModelAccessForTests } from '../src/config/model-access.ts';
import { registeredPiProvider } from '../src/config/pi-provider-registry.ts';
import { serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { scheduledEngineAccess } from '../src/routines/engine-turn.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import { binding, defaultBody, endpoint, headers, inputSchema, meta } from './fixtures/codex/request.ts';
import { nativeEnginesConfigured, occurrenceId } from '../src/sandbox/native/engine-config.ts';
import { engineHost, occurrenceHost } from '../src/sandbox/native/engine-host.ts';
import type { NativeEngineId } from '../src/sandbox/native/engine-routes.ts';
import { stageAndStart } from '../src/slack/early-engine.ts';
import type { PromptSlackAgentInput } from '../src/slack/flue-dispatch.ts';
import { createWorkModelInvocationInterceptor } from '../src/work/model-invocation.ts';
import { hostedClaude } from './fixtures/hosted-claude.ts';
import { frozenSubscription, unusedEngineBinding } from './fixtures/engine-binding.ts';
import { setup } from './fixtures/engine-container.ts';

const messagesRequest = JSON.parse(readFileSync(new URL('./fixtures/claude-code/h0-messages-request.json', import.meta.url), 'utf8'));
const sse = (event: object) => 'data: ' + JSON.stringify(event) + '\n\n';
const operation = { type: 'agent', operationKind: 'prompt', operationId: 'op' } as const;
const agentId = 'agent_sprout';
const ownerMembershipId = 'member_owner';
const turnJobId = 'msg:C_ENGINE:100.000001';
const submissionId = 'submission_engine';
const installationId = 'inst_a';
const workspaceId = 'T_ENGINE';

function fixture(t: TestContext, engine: NativeEngineId, standalone = false, modelRoute?: ReturnType<typeof frozenSubscription>) {
  const route = { agentId, ownerMembershipId, engine };
  const lane = { CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: route.engine }]), ENGINE: unusedEngineBinding };
  const env = standalone ? lane : scopeInstallationEnv({ ...lane, CHICKPEA_TENANCY: 'installation' }, { installationId });
  const model = engine === 'claude-code' ? 'anthropic/claude-sonnet-4-6'
    : standalone ? 'openai/gpt-5.5' : 'openai/gpt-6-astra';
  const apiModel = model.split('/')[1]!;
  const installation = installationOwnershipOf(env);
  const plan = compileRuntimePlanV2({
    ...(installation ? { installation } : {}),
    assignment: { ...(modelRoute && { modelRoute }), workspaceId, channelId: 'C_ENGINE', agentId, model, agent: {
      id: agentId, kind: 'user', revision: 1, name: 'Sprout', enabled: true, instructions: 'Answer.',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    } },
    turn: { workspaceId, channelId: 'C_ENGINE', eventId: 'Ev_ENGINE', text: 'Order?', userId: 'U_OWNER',
      actorMembershipId: ownerMembershipId, messageTs: '100.000001', threadTs: '100.000001',
      source: 'app_mention', contextMode: 'thread', channelType: 'channel' },
    memoryEpoch: 1, instructions: 'Answer.', ...engineRuntimeModel(route, model),
  });
  const instanceId = deriveRuntimePlanInstanceId(plan);
  const staged: SlackTurnInput = { turnJobId, instanceId, submissionId, runtimePlan: plan };
  const context = { instanceId, submissionId, agentName: 'chickpea-slack-v2' };
  const work = createWorkModelInvocationInterceptor({ resolveTarget: async () => ({
    turnJobId, instanceId, submissionId, generation: turnJobId,
    workCorrelation: { runId: 'run_a', runExecutionId: 'execution_a', mode: 'observe' },
  }) });
  const runtime = setup(t);
  t.mock.method(console, 'info', () => {});
  const { container, link, rawEgress: egress } = runtime;
  const seen = {
    now: 0, status: 'admitted' as InstallationAdmission, reads: [] as string[], steps: [] as AssistantMessage[],
    opened: 0, checks: 0, commands: [] as string[], forwarded: [] as number[], records: [] as string[],
    expireEach: false, suspendOnBoot: false, suspendOnStart: false, suspendAfterPermit: false, violations: [] as number[],
  };
  const expire = () => { seen.now += INSTALLATION_ADMISSION_TTL_MS; };
  const suspend = () => { seen.status = 'refused'; expire(); };
  resetInstallationAdmissionForTests({ now: () => seen.now });
  t.after(() => resetInstallationAdmissionForTests());
  let admittedAt: number | undefined;
  t.after(() => assert.deepEqual(seen.violations, [], 'forwarded without current installation admission'));
  const install = () => configureInstallationAdmission(async id => {
    seen.reads.push(id);
    if (id === installationId && seen.status === 'admitted') admittedAt = seen.now;
    return seen.status;
  });
  configureModelRequestRecorder(async row => { seen.records.push(row.outcome); });
  t.after(resetModelAccessForTests);
  const codex = engine === 'codex';
  const outbound = engineOutbound({ now: Date.now, async fetch() {
    const grant = runtime.grant()!;
    const seq = grant.spentSeq;
    if (!runtime.storage.synced || grant.turn.instanceId !== instanceId || grant.turn.flueSubmissionId !== submissionId ||
        seq !== grant.permittedSeq || (!standalone && (admittedAt === undefined || issued - admittedAt >= INSTALLATION_ADMISSION_TTL_MS))) {
      seen.violations.push(seq);
    }
    seen.forwarded.push(seq);
    return new Response(codex ? sse({ type: 'response.completed', response: { id: 'resp', status: 'completed',
      usage: { input_tokens: 4, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, total_tokens: 5 } } }) :
      sse({ type: 'message_start', message: { id: 'msg', usage: { input_tokens: 4 } } }) +
      sse({ type: 'message_delta', usage: { output_tokens: 1 } }));
  } });
  const spend = () => outbound(new Request(codex ? endpoint : 'https://api.anthropic.com' + messagesRequest.url, {
    method: 'POST', headers: { ...codex ? headers : messagesRequest.headers, authorization: 'Bearer ' + container.launches[0]!.placeholder },
    body: JSON.stringify(codex ? {
      ...defaultBody, model: apiModel, client_metadata: { ...defaultBody.client_metadata,
        'x-codex-turn-metadata': JSON.stringify({ ...meta, model: apiModel, reasoning_effort: 'medium' }) },
    } : { ...messagesRequest.body, output_config: { effort: 'medium' } }),
  }), {
    ENGINE: { idFromString: String, get: () => ({ engineEgress: egress }) },
    ...transport, CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(runtime.deps.until),
  }, { containerId: 'a'.repeat(64), engine });
  let issued = 0;
  container.state.verify = async () => { if (seen.suspendOnBoot) suspend(); };
  container.state.beforeFetch = async body => {
    const wire = JSON.parse(body);
    const seq = wire.kind === 'claim' ? wire.firstPermit :
      wire.request?.command.kind === 'permit' ? wire.request.command.seq : undefined;
    if (!seq) return;
    issued = seen.now;
    if (seen.suspendAfterPermit) suspend();
    const response = await spend();
    assert.equal(response.status, 200);
    await response.text();
    assert.equal((await spend()).status, 520, 'a permit cannot be spent twice');
  };
  const host = engineHost(undefined, turnJobId, { sandbox: { async engineLink(call) {
    const kind = call.op === 'exchange' ? call.request.command.kind : call.op;
    if (kind !== 'poll') seen.commands.push(kind);
    return link(call);
  } } });
  const native = createNativeEngineInterceptor({
    env: () => env, ...(standalone ? {} : { configured: nativeEnginesConfigured }), staged: () => staged,
    open(input) {
      seen.opened++;
      return openEngineTurn({ ...input, host, authority: {
        route: () => route, staged: () => staged,
        async check() {
          seen.checks++;
          if (seen.suspendOnStart && seen.checks === 1) suspend();
          if (seen.expireEach) expire();
          return { kind: 'workspace', source: codex ? codexSource : claudeSource };
        },
      } });
    },
  });
  // Keep the outer proxy standalone so its own admission cannot mask a missing engine check.
  const access = createModelAccessInterceptor({
    lookup: async () => ({ env: undefined, engineModel: plan.runtimeModel!, agentId }),
    installationGrants: async () => assert.fail('unexpected key'),
  });
  const envelope = serializeCurrentRequestEnvelope('Order?', false, 'U_OWNER', '100.000001', { schemaVersion: 2 });
  const user = '<slack_message type="slack.message" turnJobId="' + turnJobId +
    '" slackUserId="U_OWNER" messageTs="100.000001">\nOrder?\n' + envelope + '\n</slack_message>';
  async function run(tool = () => {}) {
    await work(operation, context, () => access(operation, context, () => native(operation, context, async () => {
      const provider = registeredPiProvider(engine)!;
      const registered = provider.getModels().find(m => m.id === apiModel)!;
      const messages: Message[] = [
        { role: 'system', content: 'Answer.', timestamp: 0, toolsAdded: [
          { name: 'echo', description: 'Echo', parameters: inputSchema },
        ] },
        { role: 'user', timestamp: 0, content: user },
      ];
      const request = () => provider.streamSimple(registered, normalizeContext({ messages }), {}).result();
      const first = await request();
      seen.steps.push(first);
      if (first.stopReason !== 'toolUse') return;
      tool();
      messages.push(first, { role: 'toolResult', toolName: 'echo', toolCallId: 'toolu_1', isError: false,
        timestamp: 0, content: [{ type: 'text', text: 'shipped' }] });
      seen.steps.push(await request());
    })));
  }
  return { seen, env, staged, model, host, apiModel, runtime, spend, run, install, suspend, user };
}

for (const engine of ['claude-code', 'codex'] as const) {
  test(engine + ' checks each cold permit and keeps standalone request and authority counts', async t => {
    const local = fixture(t, engine, true);
    local.install();
    await local.run();

    const hosted = fixture(t, engine);
    hosted.install();
    hosted.seen.expireEach = true;
    await hosted.run();
    for (const { seen } of [local, hosted]) {
      assert.deepEqual(seen.forwarded, [1, 3]);
      assert.deepEqual(seen.steps.map(step => step.stopReason), ['toolUse', 'stop']);
      assert.equal(seen.checks, 8);
      assert.deepEqual(seen.commands, ['claim', 'permit', 'result', 'permit', 'erase']);
      assert.equal(seen.records.length, 2);
    }
    assert.deepEqual(hosted.seen.reads, Array(4).fill(installationId));
    assert.deepEqual(local.seen.reads, []);
  });

  test(engine + ' refuses a suspended attempt before open', async t => {
    const f = fixture(t, engine);
    f.install();
    f.suspend();
    await assert.rejects(f.run(), InstallationNotAdmittedError);
    assert.deepEqual(f.seen.reads, [installationId]);
    assert.deepEqual([f.seen.opened, f.seen.checks, f.seen.forwarded.length], [0, 0, 0]);
  });

  test(engine + ' fails closed without a hosted hook but standalone still runs', async t => {
    const local = fixture(t, engine, true);
    await local.run();
    assert.deepEqual(local.seen.forwarded, [1, 3]);
    const hosted = fixture(t, engine);
    await assert.rejects(hosted.run(), InstallationNotAdmittedError);
    assert.equal(hosted.seen.opened, 0);
  });

  test(engine + ' rechecks after boot before granting permit one', async t => {
    const f = fixture(t, engine);
    f.install();
    f.seen.suspendOnBoot = true;
    await f.run();
    assert.equal(f.seen.steps[0]?.errorMessage, new InstallationNotAdmittedError().message);
    assert.deepEqual(f.seen.forwarded, []);
    assert.deepEqual(f.seen.records, []);
    assert.equal(f.runtime.grant(), undefined);
    assert.equal(f.runtime.container.calls.killed, 1);
  });

  for (const when of ['after permit', 'during a long tool'] as const) {
    test(engine + ' suspended ' + when + ' refuses the next request and revokes the grant', async t => {
      const f = fixture(t, engine);
      f.install();
      f.seen.suspendAfterPermit = when === 'after permit';
      await f.run(() => {
        if (when === 'during a long tool') { f.seen.now += 60 * 60_000; f.suspend(); }
      });
      assert.deepEqual(f.seen.reads, [installationId, installationId]);
      assert.deepEqual(f.seen.forwarded, [1]);
      assert.deepEqual(f.seen.commands, ['claim', 'permit', 'result', 'stop', 'erase', 'release']);
      const last = f.seen.steps.at(-1)!;
      assert.equal(last.stopReason, 'error');
      assert.equal(last.errorMessage, new InstallationNotAdmittedError().message);
      assert.ok(isInstallationRefusal({ cause: { message: last.errorMessage } }));
      assert.equal(f.seen.records.length, 1);
      assert.equal(f.runtime.container.calls.killed, 1);
      assert.equal(f.runtime.grant(), undefined);
      assert.equal((await f.spend()).status, 520);
    });
  }

  test(engine + ' a parked claim consumes its own admission and reuses the cache until expiry', async t => {
    const f = fixture(t, engine);
    f.install();
    Object.assign(f.runtime.deps, { fullSeat: () => true });
    const { instanceId } = f.staged;
    assert.ok((await f.host.prepare({ turnJobId, instanceId, flueSubmissionId: submissionId,
      agentId, engine, apiModel: f.apiModel })).ok);
    await f.run(() => { f.seen.status = 'refused'; f.seen.now += INSTALLATION_ADMISSION_TTL_MS - 1; });
    assert.deepEqual(f.seen.forwarded, [1, 3]);
    assert.deepEqual(f.seen.reads, [installationId]);
    assert.deepEqual(f.seen.commands, ['prepare', 'claim', 'result', 'permit', 'erase']);
  });

  test(engine + ' refuses early dispatch before staging or sending the first claim', async t => {
    const f = fixture(t, engine);
    f.install();
    f.suspend();
    const body = { instructions: 'Answer.', tools: [], user: 'Order?', signals: { harness: engine, model: f.model, effort: null } };
    const staged = createSlackTurnInput(f.staged);
    const now = Date.now();
    staged.shadow = { reason: 'static', renderMs: 1, lastInputAt: now, digests: submissionDigests(body) };
    const unexpected = () => assert.fail('unexpected dispatch');
    const input: PromptSlackAgentInput = {
      env: f.env, message: 'Order?', turnId: turnJobId, requestedModel: f.model, conversationKey: 'thread',
      state: { prepare: unexpected, recordReceipt: unexpected, recordSettlement: unexpected,
        reconcileExistingInstance: unexpected, markRecoveryRequired: unexpected },
      firstStart: { runner: true, person: true, command: false, attempt: 1,
        recovery: false, stopped: () => false },
    };
    let stages = 0;
    await assert.rejects(stageAndStart(input, staged, f.staged.runtimePlan, body, true, async () => { stages++; },
      { attachBy: now + 10_000, expiresAt: now + 120_000 }), InstallationNotAdmittedError);
    assert.deepEqual(f.seen.reads, [installationId]);
    assert.equal(stages, 0);
    assert.equal(input.pendingStart, undefined);
  });

  test(engine + ' attachment that wins the early claim race needs admission too', async t => {
    const f = fixture(t, engine);
    f.install();
    Object.assign(f.runtime.deps, { fullSeat: () => true });
    const { instanceId } = f.staged;
    assert.ok((await f.host.prepare({ turnJobId, instanceId, flueSubmissionId: submissionId,
      agentId, engine, apiModel: f.apiModel })).ok);
    const now = Date.now();
    f.staged.early = {
      executionId: randomUUID(), permit: 1, lastInputAt: now, attachBy: now + 10_000, expiresAt: now + 120_000,
      digests: submissionDigests({ instructions: 'Answer.', user: f.user,
        tools: binding.tools,
        signals: { harness: engine, model: f.model, ...engineSettings(f.staged.runtimePlan, engine, f.env) } }),
    };
    f.seen.suspendOnStart = true;
    await f.run();
    assert.deepEqual(f.seen.reads, [installationId, installationId]);
    assert.equal(f.seen.steps[0]?.errorMessage, new InstallationNotAdmittedError().message);
    assert.deepEqual(f.seen.forwarded, []);
    assert.ok(!f.seen.commands.includes('claim'));
    assert.equal(f.runtime.grant(), undefined);
    assert.equal(f.runtime.container.calls.killed, 1);
  });

  for (const stage of ['boot', 'tool'] as const) {
    test(engine + ' a running occurrence cannot spend after suspension during a ' + stage, async t => {
      const f = fixture(t, engine);
      f.install();
      const { instanceId } = f.staged;
      const host = occurrenceHost(undefined, {
        instanceId, submissionId, engine, agentId, model: f.model, runsAsMembershipId: ownerMembershipId,
        occurrenceId: occurrenceId('run_orders'), firstJobId: randomUUID(), expiresAt: Date.now() + 900_000,
      }, { sandbox: { engineLink: f.runtime.link } });
      assert.ok(host.authorizeSource!(engine === 'codex' ? codexSource : claudeSource));
      const harness = new SlackHarnessTurn({
        env: f.env, turnJobId: host.turn.turnJobId, tools: 'mounted', open: () => host.open(),
        authorize: async () => true, prompt: () => ({ instructions: 'Answer.', message: 'Order?' }),
        settings: engineSettings(f.staged.runtimePlan, engine, f.env),
      });
      const messages: Message[] = [
        { role: 'system', content: 'Answer.', timestamp: 0, toolsAdded: [
          { name: 'echo', description: 'Echo', parameters: inputSchema },
        ] },
        { role: 'user', content: 'Order?', timestamp: 0 },
      ];
      const signal = new AbortController().signal;
      f.seen.suspendOnBoot = stage === 'boot';
      try {
        if (stage === 'boot') {
          await assert.rejects(harness.step(messages, signal), InstallationNotAdmittedError);
        } else {
          const first = await harness.step(messages, signal);
          assert.ok(first.kind === 'tool');
          assert.equal(host.takeReport()?.seq, 1);
          f.suspend();
          const args = { order: '43' };
          assert.deepEqual(first.args, args);
          messages.push(fauxAssistantMessage([{ type: 'toolCall', name: first.name, id: first.callId, arguments: args }]),
            { role: 'toolResult', toolName: first.name, toolCallId: first.callId,
              timestamp: 0, isError: false, content: [{ type: 'text', text: 'shipped' }] });
          await assert.rejects(harness.step(messages, signal), InstallationNotAdmittedError);
        }
      } finally {
        await harness.close();
        assert.ok(await host.release());
      }
      assert.deepEqual(f.seen.reads, [installationId, installationId]);
      assert.deepEqual(f.seen.forwarded, stage === 'boot' ? [] : [1]);
      assert.equal(f.runtime.container.calls.killed, 1);
      assert.equal(f.runtime.grant(), undefined);
    });
  }

  test(engine + ' refuses scheduled engine access before contacting occurrence state', async t => {
    const f = fixture(t, engine);
    f.install();
    f.suspend();
    const lookup = t.mock.fn(async () => ({ ok: false }));
    const env = { ...f.env, TAG_STATE: { getByName: () => ({ routinesExecute: lookup }) } };
    await assert.rejects(scheduledEngineAccess(env, f.staged.instanceId, submissionId), InstallationNotAdmittedError);
    assert.equal(lookup.mock.callCount(), 0);
    assert.deepEqual(f.seen.reads, [installationId]);
  });
}

test('boot can exercise the same attempt and permit authority without a companion', async t => {
  const f = fixture(t, 'codex');
  f.install();
  assert.equal(typeof authority.enginePermitAuthority, 'function');
  await authority.requireEngineAdmission(f.env);
  const permit = authority.enginePermitAuthority(f.env, async () => true);
  assert.equal(await permit('permit'), true);
  f.suspend();
  await assert.rejects(permit('permit'), InstallationNotAdmittedError);
  await assert.rejects(authority.requireEngineAdmission(f.env), InstallationNotAdmittedError);
  assert.deepEqual(f.seen.reads, [installationId, installationId]);
});

test('an enrolled hosted attempt passes through without reading staged engine input or opening', async t => {
  const { env, staged } = fixture(t, 'claude-code');
  configureWorkspaceSubscriptionEnrollment(async () => true);
  assert.ok(await workspaceSubscriptionEnabled(env, 'anthropic'));
  const { instanceId, submissionId, turnJobId } = staged;
  assert.ok(submissionId);
  const context = { instanceId, submissionId, agentName: 'chickpea-slack-v2' };
  const work = createWorkModelInvocationInterceptor({ resolveTarget: async () => ({
    turnJobId, instanceId, submissionId, generation: turnJobId,
    workCorrelation: { runId: 'run_a', runExecutionId: 'execution_a', mode: 'observe' },
  }) });
  const native = createNativeEngineInterceptor({
    env: () => env, staged: () => assert.fail('read a hosted plan'), open: () => assert.fail('opened'),
  });
  const next = t.mock.fn(async () => {});
  await work(operation, context, () => native(operation, context, next));
  assert.equal(next.mock.callCount(), 1);
});


test('enrolled early start stages normally without probing, reserving or claiming', async t => {
  const scoped = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId });
  const { binding } = await hostedClaude(t, scoped, workspaceId);
  const f = fixture(t, 'claude-code', false, { ...frozenSubscription(workspaceId, 'claude-code'), connection: binding });
  f.install();
  configureWorkspaceSubscriptionEnrollment(async () => true);
  assert.ok(await workspaceSubscriptionEnabled(f.env, 'anthropic'));
  const get = t.mock.fn(() => assert.fail('unexpected probe'));
  const env = { ...f.env, CF_VERSION_METADATA: { id: 'build' }, ENGINE: { idFromName: String, get } };
  const staged = createSlackTurnInput(f.staged);
  const body = { instructions: 'Answer.', tools: [], user: 'Order?', signals: { harness: 'claude-code', model: f.model, effort: null } };
  const now = Date.now();
  staged.shadow = { reason: 'static_if_same_build', renderMs: 1, lastInputAt: now, digests: submissionDigests(body) };
  const input = { env, state: {}, firstStart: { runner: true, person: true, attempt: 1, stopped: () => false } } as unknown as PromptSlackAgentInput;
  const stage = t.mock.fn(async () => 'build');
  await stageAndStart(input, staged, f.staged.runtimePlan, body, true, stage,
    { attachBy: now + 10_000, expiresAt: now + 120_000 });
  assert.deepEqual(f.seen.reads, [installationId]);
  assert.equal(stage.mock.callCount(), 1);
  assert.equal(get.mock.callCount(), 0);
  assert.equal(input.pendingStart, undefined);
  assert.equal(staged.early, undefined);
});
