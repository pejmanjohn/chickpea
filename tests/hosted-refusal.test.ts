import { opaqueId } from '../src/work/admission.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import timers from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { useAgentObjectStorageForTests, type SlackTurnInput } from '../src/agents/turn-input.ts';
import type { RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { configureInstallationAdmission, configureWorkspaceSubscriptionEnrollment,
  resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { createModelAccessInterceptor, currentHostedAttempt, modelAccessRequest, observeModelAccess, withModelRequestPurpose } from '../src/config/model-access.ts';
import type { HostedReason, HostedSite } from '../src/config/hosted-refusal.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import { createWorkModelInvocationInterceptor } from '../src/work/model-invocation.ts';
import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import { linkReference } from '../src/sandbox/native/engine-link-log.ts';
import { ENGINE_TURN_MAX_MS } from '../src/sandbox/native/engine-clock.ts';
import { opaqueTurnRef } from '../src/observability/runtime-latency.ts';
import { stage } from './fixtures/hosted-stage.ts';
import { hostedSource, transportEnv } from './fixtures/hosted-claude.ts';
import { frozenSubscription } from './fixtures/engine-binding.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== './turn-input.ts' || !context.parentURL?.endsWith('/agents/hosted-attempt.ts')) return next(specifier, context);
    return { shortCircuit: true, url: new URL('./fixtures/hosted-stage.ts', import.meta.url).href };
  },
});
const { hostedAccess, takeAttempt } = await import('../src/agents/hosted-attempt.ts').finally(() => hooks.deregister());
const turnJobId = 'private-turn';
const installationId = 'trial';
const agent = { type: 'agent', operationKind: 'prompt', operationId: 'prompt' } as const;
const model = { type: 'model', turnId: 'step' } as const;
const context = { instanceId: 'instance', submissionId: 'submission', agentName: 'chickpea-slack-v2' };
const session = { instanceId: context.instanceId, agentName: context.agentName, harness: 'default', session: 'default',
  operationId: agent.operationId, conversationId: 'conversation' };
const ended = { message: 'Slack turn access ended.' };
const denied = { name: 'ModelAccessError', code: 'scope_missing', message: 'No model access is in scope for this model call.' };
const never = async () => assert.fail('unauthorized continuation');
const event = 'chickpea.native_engine.hosted_refusal';
const address = engineSandboxId(turnJobId, installationId);
const idFromName = (name: string) => ({ toString: () => 'object-' + name });
const reference = linkReference(address, { id: idFromName(address) });

async function fixture(t: TestContext) {
  const rows: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    if ((args[0] as { event?: string })?.event === event) rows.push(args);
  });
  const expect = (site: HostedSite, reason: HostedReason, turnRef = reference, submissionId = context.submissionId) =>
    assert.deepEqual(rows, [[{ event, site, reason, turnRef, ...(submissionId && { flueSubmissionRef: opaqueId('fluesubmission', submissionId) }) }]]);
  configureInstallationAdmission(async () => 'admitted');
  configureWorkspaceSubscriptionEnrollment(async id => id === installationId);
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES,
    funding: async () => 'customer', admit: never, charge: never });
  const source = await hostedSource(installationId);
  const { workspaceId, ref, generation, selectionRevision } = source;
  const plan = {
    installation: { version: 1, installationId }, agentId: 'reader', harnessRevision: 'revision',
    model: 'anthropic/claude-opus-5-5', runtimeModel: 'claude-code/claude-opus-5-5',
    runtimeModelRoute: { source: 'native_engine', engine: 'claude-code' },
    conversation: { workspaceId, surface: 'channel_thread', channelId: 'channel' },
    modelRoute: { ...frozenSubscription(workspaceId, 'claude-code'),
      connection: { installationId, workspaceId, ref, generation, selectionRevision } },
  } as RuntimePlanV2;
  const target = { ...context, turnJobId, generation: turnJobId };
  const input: SlackTurnInput = { ...context, turnJobId, runtimePlan: plan, observation: { generation: turnJobId } };
  stage.read = () => input;
  const checked = { kind: 'checked', v: 1, dispatchStartedAt: Date.now() };
  const owner = { decision: (): unknown => checked };
  const rpc = { async engineAuthority(request: { hosted: { nonce: string } }) {
    return { ok: true, value: { kind: 'hosted', v: 1, nonce: request.hosted.nonce, decision: await owner.decision() } };
  } };
  const env: PlatformEnv = { ...transportEnv(installationId), ENGINE: { idFromName, get: never },
    TAG_STATE: { getByName: () => rpc } };
  const sql = sqlStorage();
  const storage = { env, storage: { sql } };
  useAgentObjectStorageForTests(() => storage);
  t.after(() => {
    sql.db.close();
    useAgentObjectStorageForTests(undefined);
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
    stage.read = () => undefined;
  });
  const work = createWorkModelInvocationInterceptor({ resolveTarget: async () => target });
  const lookup = () => hostedAccess(env, plan, context.instanceId, context.submissionId);
  const access = createModelAccessInterceptor({ lookup, installationGrants: never });
  const run = (next: () => Promise<void>) => work(agent, context, () => access(agent, context, next));
  const prompt = (next: () => Promise<void>) => run(() => access(agent, session, next));
  return { work, run, prompt, access, lookup, storage, source, owner, plan, checked, target, env, input, expect, rows };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
function scenario(name: string, run: (f: Fixture, t: TestContext) => Promise<void>) {
  test(name, t => withCloudflareUserAgent(async () => run(await fixture(t), t)));
}

const routes: Partial<Record<HostedReason, (f: Fixture, t: TestContext) => void>> = {
  unbound: f => { delete f.env.ENGINE; },
  unenrolled: () => configureWorkspaceSubscriptionEnrollment(async () => false),
  unfunded: () => configurePlatformFunding(undefined),
  connection_installation: f => { f.plan.modelRoute!.connection!.installationId = 'foreign'; },
  workspace: f => { f.plan.modelRoute!.connection!.workspaceId = 'foreign'; },
  web: f => { f.plan.conversation.channelId = 'Dweb_' + 'a'.repeat(16); },
  surface: f => { f.plan.conversation.surface = 'test'; },
  provider: f => { f.plan.modelRoute!.provider = 'other'; },
  payer: f => { f.plan.modelRoute!.payer = 'workspace-key'; },
  harness: f => { f.plan.modelRoute!.harness = 'standard'; },
  credential: f => { f.plan.modelCredential = {} as never; },
  coding: f => { f.plan.codingWorkspace = {} as never; },
  image: f => { f.plan.imageCapability = { filled: true } as never; },
  runtime_source: f => { delete f.plan.runtimeModelRoute; },
  runtime_engine: f => { Object.assign(f.plan.runtimeModelRoute!, { engine: 'codex' }); },
  runtime_model: f => { f.plan.runtimeModel = 'changed'; },
  model_pattern: f => { f.plan.model = 'other/claude-opus-5-5'; },
  route: f => { f.env.CHICKPEA_MODEL_ROUTES = '[{"provider":"anthropic","payer":"workspace-subscription","harness":"standard"}]'; },
  catalog: f => { f.plan.model = 'anthropic/claude-unknown'; f.plan.runtimeModel = 'claude-code/claude-unknown'; },
  expired: (f, t) => { t.mock.method(Date, 'now', () => f.checked.dispatchStartedAt + ENGINE_TURN_MAX_MS); },
  ended: () => currentHostedAttempt()!.close(),
  stage_missing: () => { stage.read = () => undefined; },
  stage_instance: f => { f.input.instanceId = 'other'; },
  stage_submission: f => { f.input.submissionId = 'other'; },
  early: f => { f.input.early = {} as never; },
  stage_generation: f => { f.input.observation!.generation = 'other'; },
  harness_revision: f => { f.input.runtimePlan = { ...f.plan, harnessRevision: 'other' }; },
  stage_plan: f => { f.input.runtimePlan = { ...f.plan, agentId: 'other' }; },
  object_scope: f => { f.storage.env = transportEnv('other'); },
};

for (const [reason, change] of Object.entries(routes)) scenario('model refresh refuses ' + reason, async (f, t) => {
  await f.prompt(async () => {
    change(f, t);
    await assert.rejects(f.access(model, session, never), denied);
  });
  f.expect('model', reason as HostedReason, reason === 'unbound' ? opaqueTurnRef(turnJobId) : reference);
});

for (const reason of ['active_instance', 'active_submission', 'active_turn'] as const) scenario(reason, async f => {
  await f.run(async () => {
    const other = { ...context };
    if (reason === 'active_instance') other.instanceId = 'other';
    if (reason === 'active_submission') other.submissionId = 'other';
    if (reason === 'active_turn') f.target.turnJobId = 'other';
    await f.work(agent, other, async () => assert.equal(await currentHostedAttempt()!.refresh(), false));
  });
  f.expect('refresh', reason);
});

for (const reason of ['generation', 'instance', 'submission', 'scope', 'installation', 'payer', 'runtime_model'] as const) {
  scenario('lookup refuses ' + reason, async f => {
    if (reason === 'generation') f.target.generation = '';
    if (reason === 'instance') f.target.instanceId = 'other';
    if (reason === 'submission') f.target.submissionId = 'other';
    if (reason === 'scope') delete f.env.CHICKPEA_TENANCY;
    if (reason === 'installation') f.plan.installation = { version: 1, installationId: 'other' };
    if (reason === 'payer') f.plan.modelRoute!.payer = 'workspace-key';
    if (reason === 'runtime_model') delete f.plan.runtimeModel;
    await assert.rejects(f.run(never), ended);
    f.expect('lookup', reason);
  });
}

for (const reason of ['agent', 'instance', 'submission'] as const) {
  const other = { ...context, [reason === 'agent' ? 'agentName' : reason + 'Id']: 'other' };
  scenario('binding refuses ' + reason, async f => {
    await f.work(agent, context, async () => {
      const access = await f.lookup();
      assert.throws(() => takeAttempt(access, other), ended);
      assert.equal(takeAttempt(access, context), undefined);
    });
    f.expect('bind', reason);
  });
  scenario('nested agent refuses ' + reason, async f => {
    await f.run(() => assert.rejects(f.access(agent, other, never), denied));
    f.expect('agent', reason);
  });
}

for (const [field, reason] of [
  ['instanceId', 'instance'], ['submissionId', 'submission'], ['operationId', 'operation'], ['conversationId', 'conversation'],
  ['session', 'session'], ['harness', 'harness'], ['taskId', 'task'], ['agentName', 'agent'],
] as const) {
  scenario('a model cannot switch ' + field + ' inside a session', async f => {
    await f.run(() => f.access(agent, session, () => assert.rejects(f.access(model, { ...session, [field]: 'other' }, never), denied)));
    f.expect('model', reason);
  });
}

for (const order of ['inside', 'after', 'beside']) scenario('no second root prompt ' + order + ' the first', async f => {
  await f.run(async () => {
    const again = () => assert.rejects(f.access({ ...agent, operationId: 'second' },
      { ...session, operationId: 'second' }, never), denied);
    if (order === 'inside') await f.access(agent, session, again);
    else if (order === 'after') {
      await f.access(agent, session, async () => {});
      await again();
    } else {
      const release = Promise.withResolvers<void>();
      const first = f.access(agent, session, () => release.promise);
      try { await again(); } finally { release.resolve(); await first; }
    }
  });
  f.expect('agent', 'submission');
});
scenario('a skill cannot bind the root prompt', async f => {
  await f.run(() => assert.rejects(f.access({ ...agent, operationKind: 'skill' }, session, never), denied));
  f.expect('agent', 'submission');
});
scenario('a fresh attempt can bind its own prompt', async f => {
  for (let n = 0; n < 2; n++) await f.prompt(() => f.access(model, { ...session, ...context }, async () => {}));
  assert.deepEqual(f.rows, []);
});
scenario('the outer submission cannot call a model without binding its prompt', async f => {
  await f.run(() => assert.rejects(f.access(model, context, never), denied));
  f.expect('model', 'no_prompt');
});
for (const [reason, fields] of [
  ['session', { session: 'task:default:child', taskId: 'child' }],
  ['task', { taskId: 'child' }],
  ['harness', { harness: 'default:action:hook' }],
  ['operation', { operationId: 'other' }],
  ['conversation', { conversationId: 'other' }],
  ['agent', { agentName: 'other' }],
] as const) scenario('a submission id cannot override the model ' + reason, async f => {
  await f.prompt(() => assert.rejects(f.access(model, { ...session, ...context, ...fields }, never), denied));
  f.expect('model', reason);
});
scenario('a direct provider request cannot compact a hosted session', async f => {
  await f.prompt(() => assert.rejects(withModelRequestPurpose('compaction', async () =>
    modelAccessRequest('claude-code', { provider: 'claude-code', id: 'claude-opus-5-5' } as never, {})),
    { code: 'provider_not_offered' }));
  f.expect('provider', 'compaction');
});
scenario('a lost funding decision logs once across repeated probes and a refused model call', async f => {
  await f.prompt(async () => {
    configurePlatformFunding(undefined);
    const attempt = currentHostedAttempt()!;
    assert.equal(attempt.live(), false);
    assert.equal(attempt.live(), false);
    await assert.rejects(f.access(model, session, never), denied);
  });
  f.expect('live', 'unfunded');
});

scenario('a session model without its prompt is refused', async f => {
  await f.run(() => assert.rejects(f.access(model, session, never), denied));
  f.expect('model', 'no_prompt');
});
scenario('no cell', async f => {
  await f.work(agent, context, () => assert.rejects(f.access(model, context, never), denied));
  f.expect('model', 'no_cell');
});
scenario('no attempt', async f => {
  const access = createModelAccessInterceptor({ lookup: async () => ({ env: f.env }), installationGrants: never });
  await f.work(agent, context, () => access(agent, context, () => assert.rejects(access(model, context, never), denied)));
  f.expect('model', 'no_attempt');
});
scenario('compaction', async f => {
  await f.prompt(async () => {
    observeModelAccess({ type: 'turn_request', purpose: 'compaction', turnId: model.turnId } as never);
    await assert.rejects(f.access(model, session, never), denied);
  });
  f.expect('model', 'compaction');
});
scenario('restricted tool', async f => {
  await f.run(() => assert.rejects(f.access({ type: 'tool', toolName: 'workspace_task', toolCallId: 'call' }, context, never), denied));
  f.expect('tool', 'restricted_tool');
});
scenario('wrong native model', async f => {
  await f.run(async () => assert.throws(() => modelAccessRequest('claude-code', { id: 'changed' } as never, {}),
    { code: 'provider_mismatch', message: 'The native engine does not answer this request.' }));
  f.expect('provider', 'model_mismatch');
});

for (const phase of ['check', 'permit'] as const) {
  for (const answer of ['not_staged', 'route_changed', 'not_owner', 'turn_ended', 'stopped', 'agent_changed',
    'member_inactive', 'allowed', 'private-unknown-answer'] as const) {
    scenario(phase + ' owner answer ' + answer, async f => {
      await f.run(async () => {
        f.owner.decision = () => answer;
        assert.equal(await currentHostedAttempt()!.check(phase), answer === 'allowed' ? 'route_changed' : answer);
      });
      f.expect(phase, answer === 'allowed' ? 'untagged' : answer === 'private-unknown-answer' ? 'invalid_decision' : answer);
    });
  }
  scenario(phase + ' wrong reply kind', async f => {
    await f.run(async () => {
      f.owner.decision = () => phase === 'check' ? { kind: 'workspace', source: f.source } : f.checked;
      await assert.rejects(currentHostedAttempt()!.check(phase), ended);
    });
    f.expect(phase, 'reply_kind');
  });
}

for (const reason of ['check_version', 'dispatch_invalid', 'dispatch_changed'] as const) {
  scenario(reason, async f => {
    await f.run(async () => {
      f.owner.decision = () => ({ ...f.checked, ...(reason === 'check_version' ? { v: 2 } :
        { dispatchStartedAt: reason === 'dispatch_invalid' ? 0 : f.checked.dispatchStartedAt + 1 }) });
      await assert.rejects(currentHostedAttempt()!.check('check'), ended);
    });
    f.expect('check', reason);
  });
}

for (const [field, reason] of [
  ['installationId', 'source_installation'], ['provider', 'source_provider'], ['workspaceId', 'source_workspace'],
  ['ref', 'source_ref'], ['generation', 'source_generation'], ['selectionRevision', 'source_selection'],
  ['expiresAt', 'source_expiry'], ['version', 'source_shape'], ['proof', 'source_proof'], ['key', 'transport_key'],
] as const) scenario('permit verifies ' + field, async f => {
  await f.run(async () => {
    const source = { ...f.source };
    if (field === 'key') delete f.env.CHICKPEA_ENGINE_TRANSPORT_KEY;
    else Object.assign(source, { [field]: field === 'proof' ? 'f'.repeat(64) : 'private-substitution' });
    f.owner.decision = () => ({ kind: 'workspace', source });
    await assert.rejects(currentHostedAttempt()!.check('permit'), ended);
  });
  f.expect('permit', reason);
});

for (const reason of ['source_pending', 'source_replayed', 'source_missing', 'source_future', 'source_expired'] as const) {
  scenario(reason, async (f, t) => {
    await f.run(async () => {
      f.owner.decision = () => ({ kind: 'workspace', source: f.source });
      const attempt = currentHostedAttempt()!;
      if (reason !== 'source_missing') assert.equal(await attempt.check('permit'), 'allowed');
      if (reason === 'source_pending' || reason === 'source_replayed') {
        if (reason === 'source_replayed') assert.equal(attempt.takeSource(), f.source);
        await assert.rejects(attempt.check('permit'), ended);
      } else {
        if (reason !== 'source_missing') {
          t.mock.method(Date, 'now', () => f.source.authorizedAt + (reason === 'source_future' ? -1001 : 15_000));
        }
        assert.throws(() => attempt.takeSource(), ended);
      }
    });
    f.expect(reason === 'source_pending' || reason === 'source_replayed' ? 'permit' : 'source', reason);
  });
}

for (const lead of [1500, 5001]) scenario(`an owner clock ${lead} ms ahead`, async (f, t) => {
  await f.run(async () => {
    const start = f.source.authorizedAt - lead;
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const waits: number[] = [];
    t.mock.method(timers, 'setTimeout', async (ms: number) => { waits.push(ms); t.mock.timers.tick(ms); });
    f.owner.decision = () => ({ kind: 'workspace', source: f.source });
    const attempt = currentHostedAttempt()!;
    if (lead < 5000) {
      assert.equal(await attempt.check('permit'), 'allowed');
      assert.equal(attempt.takeSource(), f.source);
      assert.deepEqual(waits, [lead]);
      assert.deepEqual(f.rows, []);
    } else {
      await assert.rejects(attempt.check('permit'), ended);
      assert.deepEqual(waits, []);
    }
  });
  if (lead > 5000) f.expect('permit', 'source_future');
});

scenario('a failed SQL read keeps the original error', async f => {
  const error = new Error('private storage error');
  stage.read = () => { throw error; };
  await assert.rejects(f.run(never), e => e === error);
  f.expect('check', 'stage_read');
});
scenario('a failed owner request keeps the original error', async f => {
  const error = new Error('private owner error');
  f.owner.decision = () => { throw error; };
  await assert.rejects(f.run(never), e => e === error);
  f.expect('check', 'owner_error');
});
scenario('admission refusal', async f => {
  configureInstallationAdmission(async () => 'refused');
  await assert.rejects(f.run(never), { code: 'installation_not_admitted' });
  f.expect('check', 'admission');
});
scenario('a late owner reply does not log twice', async (f, t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const pending = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  f.owner.decision = () => { started.resolve(); return pending.promise; };
  const result = assert.rejects(f.run(never), ended);
  await started.promise;
  t.mock.timers.tick(15_000);
  await result;
  pending.resolve('not_staged');
  await new Promise<void>(resolve => setImmediate(resolve));
  f.expect('check', 'timeout');
});
for (const recovered of [false, true]) scenario('only a terminal host refusal logs, recovery ' + recovered, async (f, t) => {
  await f.run(async () => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    resetInstallationAdmissionForTests({ now: () => Date.now() });
    let reads = 0;
    configureWorkspaceSubscriptionEnrollment(async () => {
      if (++reads === 1) throw new Error('private read error');
      return recovered;
    });
    const result = currentHostedAttempt()!.refresh();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(f.rows, []);
    t.mock.timers.tick(5000);
    assert.equal(await result, recovered);
    assert.equal(reads, 2);
  });
  if (recovered) assert.deepEqual(f.rows, []);
  else f.expect('refresh', 'unenrolled');
});
scenario('logging failures cannot replace the customer error', async (f, t) => {
  t.mock.method(console, 'warn', () => { throw new Error('sink unavailable'); });
  await f.run(() => assert.rejects(f.access(model, session, never), denied));
});

const noGrant = { name: 'EngineLinkRefused', reason: 'no_grant' };
for (const reason of ['instance', 'submission', 'active_turn', 'early', 'harness_revision'] as const) {
  scenario('provider names the engine open mismatch ' + reason, async f => {
    const { createNativeEngineInterceptor } = await import('../src/agents/native-engine-provider.ts');
    await f.run(async () => {
      const other = { ...context };
      const input = structuredClone(f.input);
      if (reason === 'instance') other.instanceId = 'other';
      if (reason === 'submission') other.submissionId = 'other';
      if (reason === 'active_turn') f.target.turnJobId = 'other';
      if (reason === 'early') input.early = {} as never;
      if (reason === 'harness_revision') input.runtimePlan.harnessRevision = 'other';
      const provider = createNativeEngineInterceptor({ staged: () => input, open: () => assert.fail() });
      await assert.rejects(provider(agent, other, never), ended);
    });
    f.expect(reason === 'active_turn' ? 'live' : 'engine', reason);
  });
}

for (const [reason, change] of [
  ['active_turn', { turnJobId: 'other' }], ['instance', { instanceId: 'other' }],
  ['submission', { submissionId: 'other' }], ['early', { early: {} as never }],
  ['alternate_authority', { authority: {} as never }], ['alternate_host', { host: {} as never }],
] as const) scenario('open turn refuses ' + reason, async f => {
  const { openEngineTurn } = await import('../src/agents/engine-turn.ts');
  await f.run(async () => {
    assert.throws(() => openEngineTurn({ env: f.env, plan: f.plan, ...context, turnJobId, ...change }), noGrant);
  });
  f.expect('turn', reason);
});

for (const reason of ['installation', 'active_turn'] as const) scenario('engine host refuses ' + reason, async f => {
  const { engineHost } = await import('../src/sandbox/native/engine-host.ts');
  await f.run(async () => {
    assert.throws(() => engineHost(reason === 'installation' ? transportEnv('different') : f.env,
      reason === 'active_turn' ? 'different' : turnJobId), noGrant);
  });
  f.expect('host', reason);
});

const turn = { turnJobId, instanceId: context.instanceId, flueSubmissionId: context.submissionId,
  agentId: 'reader', engine: 'claude-code' as const, apiModel: 'claude-opus-5-5' };
for (const [reason, change] of [
  ['instance', { instanceId: 'other' }], ['submission', { flueSubmissionId: 'other' }],
  ['agent', { agentId: 'other' }], ['harness', { engine: 'codex' }], ['model_mismatch', { apiModel: 'other' }],
] as const) scenario('host launch refuses ' + reason, async f => {
  const { engineHost } = await import('../src/sandbox/native/engine-host.ts');
  await f.run(async () => {
    const host = engineHost(f.env, turnJobId);
    assert.throws(() => host.open({ ...turn, ...change }), noGrant);
  });
  f.expect('host', reason);
});

scenario('another engine host cannot reopen an attempted launch', async f => {
  const { engineHost } = await import('../src/sandbox/native/engine-host.ts');
  await f.run(async () => {
    engineHost(f.env, turnJobId).open(turn);
    assert.throws(() => engineHost(f.env, turnJobId).open(turn), noGrant);
  });
  f.expect('host', 'relaunch');
});

scenario('only the same live attempt may restore one file check after confirmed erase', async f => {
  const { engineHost } = await import('../src/sandbox/native/engine-host.ts');
  const outside = AsyncLocalStorage.snapshot();
  await f.run(async () => {
    let erased = false;
    const host = engineHost(f.env, turnJobId, { sandbox: { async engineLink(call) {
      assert.ok(call.op === 'exchange' && call.request.command.kind === 'erase');
      return { ok: true, installationId, spent: 0, reply: { job: call.request.job, progress: { kind: erased ? 'erased' : 'stopped' } } };
    } } });
    const first = host.open(turn);
    const { expiresAt } = first.job;
    const repair = () => host.open(turn, expiresAt, undefined, undefined, 'file_check');
    const erase = () => first.exchange({ job: first.job, command: { kind: 'erase' } });
    assert.throws(repair, noGrant);
    await erase();
    assert.throws(repair, noGrant);
    erased = true;
    await erase();
    assert.throws(() => host.open(turn), noGrant);
    assert.throws(() => host.open(turn, expiresAt + 1, undefined, undefined, 'file_check'), noGrant);
    assert.throws(() => host.open(turn, expiresAt, undefined, {} as never, 'file_check'), noGrant);
    assert.throws(() => host.open({ ...turn, installation: 'other' }, expiresAt, undefined, undefined, 'file_check'), noGrant);
    assert.throws(() => host.open({ ...turn, connection: 'other' }, expiresAt, undefined, undefined, 'file_check'), noGrant);
    const attempt = currentHostedAttempt();
    await outside(() => f.run(async () => {
      assert.notEqual(currentHostedAttempt(), attempt);
      assert.throws(repair, noGrant);
    }));
    const second = repair();
    assert.throws(() => second.restore!([]), noGrant);
    assert.throws(() => second.restore!([], { previousAnswer: 'Draft', continuation: 'Check' }), noGrant);
    assert.throws(repair, noGrant);
  });
});

scenario('a permit without a claim revision never reaches the companion', async f => {
  const { engineHost } = await import('../src/sandbox/native/engine-host.ts');
  await f.run(async () => {
    const host = engineHost(f.env, turnJobId, { sandbox: { engineLink: never } });
    const link = host.open(turn);
    f.owner.decision = () => ({ kind: 'workspace', source: f.source });
    assert.equal(await currentHostedAttempt()!.check('permit'), 'allowed');
    await assert.rejects(link.exchange({ job: link.job, command: { kind: 'permit', seq: 1 } }), noGrant);
  });
  f.expect('host', 'revision_missing');
});

for (const reason of ['instance', 'submission', 'stage_missing'] as const) scenario('Slack lookup names missing ' + reason, async f => {
  const { lookupAttemptModelAccess } = await import('../src/agents/model-access-lookup.ts');
  await f.work(agent, context, async () => {
    const other = { ...context };
    if (reason === 'instance') other.instanceId = '';
    if (reason === 'submission') other.submissionId = '';
    await assert.rejects(lookupAttemptModelAccess(other, async () => f.env), {
      code: 'scope_missing', message: 'No persisted run binds model access for this attempt.',
    });
  });
  f.expect('lookup', reason, reference, reason === 'submission' ? '' : context.submissionId);
});

scenario('a new reason and a fresh attempt each get their own warning', async f => {
  for (let n = 0; n < 2; n++) await f.prompt(async () => {
    for (const harness of ['hook', 'other']) {
      await assert.rejects(f.access(model, { ...session, harness }, never), denied);
    }
    await assert.rejects(f.access(model, { ...session, taskId: 'child' }, never), denied);
  });
  assert.deepEqual(f.rows, ['harness', 'task', 'harness', 'task'].map(reason =>
    [{ event, site: 'model', reason, turnRef: reference, flueSubmissionRef: opaqueId('fluesubmission', context.submissionId) }]));
});

scenario('an engine stage read failure keeps its error and logs a fixed reason', async f => {
  const { createNativeEngineInterceptor } = await import('../src/agents/native-engine-provider.ts');
  const failure = new Error('unlogged details');
  const provider = createNativeEngineInterceptor({ staged: () => { throw failure; } });
  await f.run(() => assert.rejects(provider(agent, context, never), error => error === failure));
  f.expect('engine', 'stage_read');
});
