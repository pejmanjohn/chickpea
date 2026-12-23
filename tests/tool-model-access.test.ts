import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai';

import { runtimePlanImageOptions } from '../src/agents/slack-thread.ts';
import { turnSelections, hasImplicitKeys } from '../src/agents/turn-selections.ts';
import { createSlackTurnInput, serializeSlackTurnInput, slackTurnSubmissionId, useAgentObjectStorageForTests, writeStagedTurnInput } from '../src/agents/turn-input.ts';
import { nativeEngineInterceptor } from '../src/agents/native-engine-gate.ts';
import { createWorkModelInvocationInterceptor } from '../src/work/model-invocation.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';
import { prepareCodingModel } from '../src/agents/coding-worker.ts';
import { prepareCodingWorker } from '../src/agents/coding-worker-task.ts';
import {
  codingWorkerCloudflareExtension, codingWorkerSubmissionId, readStagedCodingWorkerBindingFrom,
  readStagedCodingWorkerRunFrom,
} from '../src/agents/coding-worker-staging.ts';
import { lookupAttemptModelAccess } from '../src/agents/model-access-lookup.ts';
import { freezeCodingModelForTurn } from '../src/agents/run-plan-resolution.ts';
import { CHICKPEA_CODING_WORKER_AGENT_NAME } from '../src/agents/names.ts';
import { deriveRuntimePlanInstanceId, frozenModelCredential, parseRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { TurnEnvelopeContext } from '../src/agents/turn-envelope.ts';
import { CfConfigStore, CfSettingsStore } from '../src/config/cf-state-proxies.ts';
import { configureInstallationAdmission, configureWorkspaceSubscriptionEnrollment, resetInstallationAdmissionForTests, workspaceSubscriptionEnabled } from '../src/config/installation-admission.ts';
import {
  ModelSelectionReadError, RuntimeModelReadinessError, installationModelAccessGrants, installationModelAccessResolver,
} from '../src/config/installation-model-access.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import {
  configureModelAccessResolver, configureModelRequestRecorder, createModelAccessInterceptor, resetModelAccessForTests,
} from '../src/config/model-access.ts';
import { resolveModelCredentialAttribution, rotateInstallationModelCredential, storedCredentialMetadata } from '../src/config/model-credential-refs.ts';
import { resolveAgentModelForRole } from '../src/config/model-policy.ts';
import { registeredPiProvider } from '../src/config/pi-provider-registry.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { resolveRuntimeModel } from '../src/config/runtime-model.ts';
import type { ModelCredentialStore } from '../src/config/settings-store.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import type { ConfigStoreLogic } from '../src/config/store.ts';
import { keyCandidate, saveConnection, setting, workspaceScope } from '../src/config/workspace-connection-record.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import { answerStateReads } from '../src/config/turn-read-batch.ts';
import { withTurnReads, type StateRead } from '../src/config/turn-reads.ts';
import { resolveImageProvider } from '../src/images/provider.ts';
import { codingWorkerBindingForPlan, codingWorkerInstanceId } from '../src/sandbox/coding-worker-binding.ts';
import { agentObjectBindingName } from '../src/slack/bounded-agent-observation.ts';
import { freezeRuntimePlanForTurn } from '../src/slack/run-turn.ts';
import { buildTurnEnvelope } from '../src/slack/turn-envelope-builder.ts';
import type { PendingTurnJob } from '../src/slack/turn-jobs.ts';
import { prefetchTurnReads } from '../src/slack/turn-plan-reads.ts';
import { loadCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { isRetryableDependencyFailure } from '../src/slack/transport/types.ts';
import { seedHostedClaude } from './fixtures/hosted-claude.ts';
import { seedSubscription } from './fixtures/workspace-subscription.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { missingMethodError } from './helpers/mixed-build.ts';
import { withEnv } from './helpers/env.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { READY_AGENT, SLACK_FIXTURES, withRunPlanLane, type RunPlanLane } from './helpers/run-plan-lane.ts';
import { answers, scriptedProvider } from './helpers/scripted-provider.ts';

const models = { openai: 'openai/gpt-5.6-terra', anthropic: 'anthropic/claude-sonnet-5-5' };
type Provider = keyof typeof models;
type Funding = 'standalone' | 'customer' | 'platform';
const imageId = 'openai/gpt-image-2.5-flare';

async function tools(t: TestContext, lane: RunPlanLane, funding: Funding, providers: Provider[], trace?: string[]) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 15) });
  const { config, settings, usage } = lane.stores;
  const calls: string[] = [];
  const resolved: string[] = [];
  const references: string[] = [];
  const sent: string[] = [];
  const rollout = { missing: false, broken: false, live: false, slow: false };
  const owner = {
    async configModelConnection(vendor: Provider) {
      return { ok: true, value: await config.getModelConnection(vendor, env) };
    },
    async settingGet(key: string) {
      return { ok: true, value: await settings.getSetting(key) ?? null };
    },
    async settingGetMany(keys: string[]) {
      if (rollout.broken && keys.includes(setting('openai'))) {
        return { ok: false, error: { code: 'internal', message: 'unavailable' } };
      }
      return { ok: true, value: (await settings.getSettings(keys)).map(value => value ?? null) };
    },
    async modelCredentialRead(id: Provider) {
      return { ok: true, value: await (settings as unknown as ModelCredentialStore).readModelCredential(id) ?? null };
    },
  };
  const rpc = new Proxy({}, {
    get: (_, method: string) => method === 'then' ? undefined : (arg: never) => {
      calls.push(method);
      trace?.push('state.' + method);
      if (trace && method === 'stateReadBatch') trace.push(...(arg as StateRead[]).map(r => 'batch.' + r.method));
      if (method === 'slackFlueObservationMatch') return Promise.resolve({ ok: true, value: { turnJobId: 'reply' } });
      if (method === 'stateReadBatch') {
        const reads: StateRead[] = arg;
        return answerStateReads(reads, rollout.missing ? { ...owner, configModelConnection: undefined } : owner);
      }
      if (rollout.missing && method === 'configModelConnection') throw missingMethodError(method);
      if (rollout.live && method === 'configModelConnection') return owner.configModelConnection(arg);
      if (method === 'settingGet' || method === 'settingGetMany' || method === 'modelCredentialRead') return owner[method](arg);
      throw new Error('Unexpected state call: ' + method);
    },
  }) as TagStateRpc;
  const ring = loadCredentialKeyring();
  const bindings = { CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: ring.currentKeyId,
    ['CHICKPEA_CREDENTIAL_KEY_' + ring.currentKeyId.toUpperCase()]: ring.keys[ring.currentKeyId],
    TAG_STATE: { getByName: () => rpc } };
  const env = (funding === 'standalone' ? bindings : scopeInstallationEnv({
    ...bindings, CHICKPEA_TENANCY: 'installation',
    ...(trace && { ENGINE: { idFromName: String, get() { trace.push('companion'); assert.fail(); } } }),
  }, { installationId: 'inst_' + '1'.repeat(32) })) as unknown as PlatformEnv;
  configureInstallationAdmission(async () => { trace?.push('admission'); return 'admitted'; });
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED,
    funding: async () => { trace?.push('funding'); return funding === 'platform' ? 'platform' : 'customer'; },
    admit: async (_, __, stage) => { trace?.push('admit.' + stage); return 'admitted'; },
    charge: async () => { trace?.push('charge'); },
    postFee: async () => { trace?.push('postFee'); return NO_RUN_FEES.postFee(); },
    creditBack: async () => { trace?.push('creditBack'); return NO_RUN_FEES.creditBack(); },
    admitTask: async () => { trace?.push('admitTask'); return NO_RUN_FEES.admitTask(); },
  });
  configureModelRequestRecorder(async () => { trace?.push('record'); });
  configureModelAccessResolver({ async resolve(grant, scope) {
    trace?.push('resolve');
    resolved.push(grant.providerId);
    references.push(grant.credentialRefId);
    return grant.fundingSource === 'platform' ? { apiKey: 'fixture' } : installationModelAccessResolver.resolve(grant, scope);
  } });
  t.after(() => {
    resetModelAccessForTests();
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
  });
  if (funding === 'customer') for (const provider of providers) {
    await rotateInstallationModelCredential(provider, { kind: 'save', apiKey: 'fixture' }, { env, settings, usage });
  }

  // Keep the coding binding identical across turns, including after a switch.
  const codingModels = new Map<Provider, {
    runtime: Awaited<ReturnType<typeof resolveRuntimeModel>>;
    credential: Awaited<ReturnType<typeof resolveModelCredentialAttribution>>;
  }>();
  for (const provider of providers) {
    const runtime = await resolveRuntimeModel(READY_AGENT, models[provider], { env, settings });
    const credential = await resolveModelCredentialAttribution(models[provider], env, settings, undefined, { registerUsage: false });
    codingModels.set(provider, { runtime, credential });
  }
  async function freeze(reply: Provider, coding: Provider = reply) {
    const fixture = SLACK_FIXTURES[3]!;
    const turn = lane.turn(fixture);
    const model = models[reply];
    const credential = await resolveModelCredentialAttribution(model, env, trace ? new CfSettingsStore(rpc) : settings,
      undefined, { registerUsage: false });
    if (trace) assert.deepEqual(calls.splice(0), funding === 'customer' ? ['modelCredentialRead'] : []);
    assert.ok(credential);
    const assignment = { ...await lane.assignment(READY_AGENT, fixture.place), model, modelCredential: credential };
    const codingModel = models[coding];
    const { runtime, credential: codingCredential } = codingModels.get(coding)!;
    const job = { turn, assignment } as PendingTurnJob;
    const { decision } = await withTurnReads(prefetchTurnReads(env, job), () => freezeRuntimePlanForTurn({
      turn, assignment, platformEnv: env, settingsStore: new CfSettingsStore(rpc), configStore: new CfConfigStore(rpc),
      memoryEpoch: Promise.resolve(1),
      resolveRunPlan: async input => {
        if (rollout.slow) {
          t.mock.timers.tick(11_000);
          const role = await withCloudflareUserAgent(() => freezeCodingModelForTurn({
            workspaceId: input.workspaceId, agent: assignment.agent, settings, env, toolSelections: input.toolSelections,
            agentRoute: { model, runtimeModel: model },
            reader: {
              async getAgentModelRole() { return undefined; },
              async getWorkspaceModelRole(workspaceId, role) {
                return { workspaceId, role, modelId: codingModel, revision: 1, createdAt: 1, updatedAt: 1 };
              },
            },
          }));
          assert.equal(role.model, codingModel);
          assert.equal(role.modelUnavailable, undefined);
        }
        return {
          assignment: input.assignment, runtimeModel: model, sandboxUnavailableFallback: false, connections: [],
          websiteLogins: [], webSearch: false, imageCapability: { role: 'image', filled: true, acceptsImageInput: true },
          codingWorkspace: { codingModel: {
            model: codingModel, runtimeModel: runtime.model,
            attribution: { role: 'coding', source: 'pinned', providerId: coding, fallback: false },
            ...(funding !== 'standalone' && codingCredential ? { modelCredential: frozenModelCredential(codingCredential) } : {}),
          } },
        };
      },
      persist: plan => ({ runtimePlan: parseRuntimePlanV2(JSON.parse(JSON.stringify(plan))), instanceId: deriveRuntimePlanInstanceId(plan) }),
    }));
    assert.deepEqual(calls.splice(0), ['stateReadBatch']);
    return decision.runtimePlan;
  }

  async function image(plan: RuntimePlanV2) {
    const options = {
      ...runtimePlanImageOptions(plan),
      fetchImpl: async () => {
        sent.push('image');
        return Response.json({ data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUg==' }] });
      },
    };
    return withCloudflareUserAgent(async () => {
      const result = await resolveImageProvider(imageId, env, new CfSettingsStore(rpc), options);
      if (!result.ok) return result;
      return result.client.generate({ prompt: 'a cloud', format: { format: 'png' }, deadlineMs: 5_000 });
    });
  }

  const storage = new FakeObjectStorage();
  t.after(() => storage.database.close());
  class Base { constructor(readonly ctx: unknown, readonly env: unknown) {} }
  const Worker = codingWorkerCloudflareExtension.base(Base) as unknown as typeof Base;
  const agentName = CHICKPEA_CODING_WORKER_AGENT_NAME;
  const namespace = { idFromName: (name: string) => name, get: (name: string) => new Worker({ id: { name }, storage }, env) };
  async function delegate(plan: RuntimePlanV2, taskKey: string) {
    const binding = codingWorkerBindingForPlan(plan, 'work');
    const instanceId = codingWorkerInstanceId(binding);
    const submissionId = await codingWorkerSubmissionId(instanceId, taskKey);
    const delegation = { taskKey, runId: 'run_' + taskKey, plan };
    await prepareCodingWorker(instanceId, binding, delegation, {
      env: async () => ({ [agentObjectBindingName(agentName)]: namespace }), record: async () => {},
    });
    const envelope = await buildTurnEnvelope({ plan, config, settings, env });
    assert.ok(envelope);
    const context = new TurnEnvelopeContext(taskKey, plan.agentId, async () => envelope, envelope);
    const run = createModelAccessInterceptor({
      lookup: attempt => lookupAttemptModelAccess(attempt, async () => env,
        async id => readStagedCodingWorkerBindingFrom(storage.sql, id),
        async id => readStagedCodingWorkerRunFrom(storage.sql, id)),
      installationGrants: (scope, runId, selections) => installationModelAccessGrants(scope, runId, undefined, selections),
    });
    return withCloudflareUserAgent(() => run({ type: 'agent', operationId: 'op', operationKind: 'prompt' },
      { instanceId, submissionId, agentName }, async () => {
        await prepareCodingModel(binding, env, context);
        const providerId = binding.codingModel.model.split('/')[0]!;
        const { model } = scriptedProvider([request => { sent.push(providerId); return answers(request); }], { providerId });
        const response = await registeredPiProvider(providerId)!.streamSimple({ ...model, id: binding.codingModel.model.split('/')[1]! },
          normalizeContext({ messages: [{ role: 'user', content: 'check', timestamp: 1 }] }), {}).result();
        assert.equal(response.stopReason, 'stop', response.errorMessage ?? providerId);
      }));
  }
  return { freeze, image, delegate, calls, resolved, references, sent, storage, env, rollout, rpc };
}

async function reply(t: TestContext, env: PlatformEnv, plan: RuntimePlanV2, trace: string[]) {
  const instanceId = deriveRuntimePlanInstanceId(plan);
  const submissionId = await slackTurnSubmissionId(instanceId, 'reply');
  const context = { agentName: 'chickpea-slack-v2', instanceId, submissionId };
  const sql = sqlStorage();
  t.after(() => { useAgentObjectStorageForTests(undefined); sql.db.close(); });
  writeStagedTurnInput(sql, serializeSlackTurnInput(createSlackTurnInput({
    turnJobId: 'reply', instanceId, submissionId, runtimePlan: plan,
    observation: { generation: 'reply', harnessRevision: plan.harnessRevision,
      workCorrelation: { runId: 'run', runExecutionId: 'execution', mode: 'observe' } },
  })), 1, undefined, hasImplicitKeys(plan));
  useAgentObjectStorageForTests(() => ({ env, storage: { sql: {
    exec(query: string, ...args: unknown[]) { trace.push('staged'); return sql.exec(query, ...args); },
  } } }));
  const work = createWorkModelInvocationInterceptor({
    resolveTarget: async () => (await import('../src/config/state-backend.ts')).getSlackStateStore(env)
      .matchFlueObservation!(instanceId, submissionId),
  });
  const run = createModelAccessInterceptor({
    lookup: attempt => lookupAttemptModelAccess(attempt, async () => env),
    installationGrants: async () => assert.fail(),
  });
  const op = { type: 'agent', operationId: 'reply', operationKind: 'prompt' } as const;
  const { model, sent } = scriptedProvider([answers], { providerId: 'openai' });
  await withCloudflareUserAgent(() => work(op, context, () => run(op, context, () =>
    nativeEngineInterceptor(op, context, async () => {
      const response = await registeredPiProvider('openai')!.streamSimple({ ...model, id: plan.model.split('/')[1]! },
        normalizeContext({ messages: [{ role: 'user', content: 'check', timestamp: 1 }] }), {}).result();
      assert.equal(response.stopReason, 'stop', response.errorMessage ?? 'hosted reply');
    }))));
  assert.equal(sent.length, 1);
}

// Each request must keep the pre-enrollment trace even if a
// subscription already warmed this isolate. Include the contents of the batch.
for (const mode of ['absent', 'off', 'other provider', 'other installation', 'this provider', 'connected Claude',
  'Anthropic key', 'Anthropic disconnected', 'reply provider key'] as const)
for (const funding of ['customer', 'platform'] as const) {
  test('hosted ' + funding + ' request call order with enrollment ' + mode, async t => {
    await withRunPlanLane(lane => withEnv({
      OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, OPENROUTER_API_KEY: undefined,
      GEMINI_API_KEY: undefined, LOCAL_STUB_URL: undefined,
    }, async () => {
      const trace: string[] = [];
      const { freeze, image, delegate, env, sent } = await tools(t, lane, funding, ['openai'], trace);
      if (mode !== 'absent') {
        const enrolled = mode === 'this provider' || mode === 'reply provider key' ? 'openai' :
          mode === 'other installation' || mode === 'off' ? undefined : 'anthropic';
        configureWorkspaceSubscriptionEnrollment(async (id, provider) => {
          trace.push('enrollment.' + provider);
          return provider === enrolled || mode === 'other installation' && id === 'other';
        });
        if (enrolled) assert.ok(await workspaceSubscriptionEnabled(env, enrolled));
        if (mode === 'connected Claude' || mode === 'Anthropic key' || mode === 'Anthropic disconnected' ||
            mode === 'reply provider key') {
          const { buildTagStateStores } = await import('../src/state/tag-state-stores.ts');
          const db = (lane.stores.config as unknown as ConfigStoreLogic).db;
          const { identity, settings } = buildTagStateStores(db, env, { gatewayLeaseOwner: 'fixture' });
          const store = { db, env, identity, settings };
          if (mode === 'connected Claude') {
            const { current } = await seedHostedClaude(store);
            assert.deepEqual(await lane.stores.config.getModelConnection('anthropic', env), current);
          } else {
            const vendor = mode === 'reply provider key' ? 'openai' : 'anthropic';
            const disconnected = mode === 'Anthropic disconnected';
            if (!disconnected && (vendor !== 'openai' || funding !== 'customer')) {
              await rotateInstallationModelCredential(vendor, { kind: 'save', apiKey: 'fixture' },
                { env, settings: lane.stores.settings, usage: lane.stores.usage });
            }
            const revision = crypto.randomUUID();
            db.transaction(() => {
              const scope = workspaceScope(store, vendor);
              const key = disconnected ? undefined : keyCandidate(store, scope);
              if (!disconnected) assert.ok(key);
              // Include a persisted disconnected choice even though hosted DELETE now clears it.
              saveConnection(store, { version: 2, ...scope, revision, method: key ? 'api_key' : null, key });
            });
            const selected = await lane.stores.config.getModelConnection(vendor, env);
            assert.equal(selected.revision, disconnected ? null : revision);
            assert.equal(selected.state, 'active');
            if (disconnected) assert.equal(selected.method, 'api_key');
          }
        }
        if (mode === 'other installation') assert.ok(await workspaceSubscriptionEnabled(
          scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'other' }), 'openai'));
      }
      trace.length = 0;
      const plan = await freeze('openai');
      if (mode === 'connected Claude') assert.equal(plan.toolSelections?.anthropic, null);
      if (mode === 'Anthropic disconnected') assert.equal(turnSelections(plan)?.anthropic, 'implicit');
      if (mode === 'Anthropic key' || mode === 'reply provider key') {
        const selection = plan.toolSelections?.[mode === 'Anthropic key' ? 'anthropic' : 'openai'];
        assert.ok(selection && selection !== 'implicit' && selection.selectionRevision);
      }
      // A disconnect leaves no stored choice, so that mode freezes the released plan shape.
      const stored = ['connected Claude', 'Anthropic key', 'reply provider key'].includes(mode);
      assert.equal(plan.modelRoute?.payer, stored ? funding === 'customer' ? 'workspace-key' : 'platform-credit' : undefined);
      const hooks = registerHooks({
        resolve(specifier, context, next) {
          if (specifier.endsWith('/native-engine-provider.ts')) trace.push('load.native-engine-provider');
          return next(specifier, context);
        },
      });
      try {
        await reply(t, env, plan, trace);
      } finally {
        hooks.deregister();
      }
      const key = funding === 'customer';
      const read = key ? ['state.modelCredentialRead'] : [];
      const settle = key ? ['record'] : ['record', 'charge'];
      const batch = ['settingGetMany', 'configGetAgent', 'configGetWorkspaceInstallation', 'memoryExecute',
        'configGetAgentModelRole', 'configGetWorkspaceModelRole', 'configListSlackPublicContext',
        'configListAgentChannelGrants', ...Array(4).fill('modelCredentialRead'), 'configModelConnection',
        'configModelConnection', 'settingGetMany', 'settingGetMany'].map(method => 'batch.' + method);
      assert.deepEqual(trace.splice(0), ['funding', ...read, 'state.stateReadBatch', ...batch, ...Array(6).fill('staged'),
        'state.slackFlueObservationMatch', 'admission', 'resolve', ...read, 'postFee', ...(key ? [] : ['admit.start']), ...settle]);
      assert.ok((await image(plan)).ok);
      assert.deepEqual(trace.splice(0), ['funding', ...read, 'resolve', ...read, ...settle]);
      await delegate(plan, 'task');
      assert.deepEqual(trace, ['resolve', ...read, 'funding', ...read, ...settle]);
      assert.deepEqual(sent, ['image', 'openai']);
    }), { sharedStore: true });
  });
}

for (const live of [true, false]) test('a companion and no frozen choice preserve key reads with a ' +
  (live ? 'working' : 'failed') + ' selection read', async t => {
  await withRunPlanLane(lane => withEnv({
    OPENAI_API_KEY: 'fixture', ANTHROPIC_API_KEY: undefined, OPENROUTER_API_KEY: undefined,
    GEMINI_API_KEY: undefined, LOCAL_STUB_URL: undefined,
  }, async () => {
    const { env, calls, rollout, rpc } = await tools(t, lane, 'standalone', ['openai']);
    rollout.live = live;
    Object.assign(env, { OPENAI_API_KEY: 'fixture', CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'codex' }]),
      ENGINE: { get() { assert.fail('unexpected picture'); }, idFromName() { assert.fail('unexpected address'); } } });
    const settings = new CfSettingsStore(rpc);
    const role = await withCloudflareUserAgent(() => resolveAgentModelForRole({
      role: 'image', agent: { id: READY_AGENT, kind: 'user' }, workspaceRole: { modelId: imageId }, env, settings,
    }));
    assert.deepEqual(role, { modelId: imageId, providerId: 'openai', source: 'workspace_default' });
    assert.deepEqual(calls.splice(0), Array(4).fill('settingGet'));
    const resolve = () => withCloudflareUserAgent(() => resolveImageProvider(imageId, env, settings));
    if (live) {
      assert.ok((await resolve()).ok);
      assert.deepEqual(calls.splice(0), ['configModelConnection']);
      await withEnv({ OPENAI_API_KEY: undefined }, async () => {
        assert.deepEqual(await resolve(), { ok: false, reason: 'misconfigured', detail: 'missing_api_key' });
        assert.deepEqual(calls, ['configModelConnection', 'settingGet']);
      });
    } else {
      await assert.rejects(resolve, ModelSelectionReadError);
      assert.deepEqual(calls, ['configModelConnection']);
    }
  }), { sharedStore: true });
});

for (const funding of ['standalone', 'customer', 'platform'] as const) {
  for (const count of [1, 2]) {
    for (const tool of ['image', 'coding']) test(funding + ' ' + tool + ' with ' + count + ' configured provider(s)', async t => {
      await withRunPlanLane(lane => withEnv({
        OPENAI_API_KEY: funding === 'standalone' ? 'fixture' : undefined,
        ANTHROPIC_API_KEY: funding === 'standalone' && count === 2 ? 'fixture' : undefined,
        OPENROUTER_API_KEY: undefined, GEMINI_API_KEY: undefined, LOCAL_STUB_URL: undefined,
      }, async () => {
        const providers: Provider[] = count === 1 ? ['openai'] : ['anthropic', 'openai'];
        const { freeze, image, delegate, calls, resolved, sent } = await tools(t, lane, funding, providers);
        const plan = await freeze(providers[0]!);
        if (tool === 'image') {
          const result = await image(plan);
          assert.deepEqual(calls.splice(0), funding === 'customer' ? ['modelCredentialRead', 'modelCredentialRead'] : []);
          assert.ok(result.ok, JSON.stringify(result));
          assert.deepEqual(resolved.splice(0), ['openai']);
          assert.deepEqual(sent.splice(0), ['image']);
          return;
        }
        // Standalone binds all grants together. Hosted binds one per task, even with both providers saved.
        for (const provider of funding === 'standalone' ? [providers[0]!] : providers) {
          await delegate(provider === providers[0] ? plan : await freeze(providers[0]!, provider), provider);
          assert.deepEqual(calls.splice(0), funding === 'standalone' ? ['settingGetMany']
            : funding === 'customer' ? ['modelCredentialRead', 'modelCredentialRead'] : []);
          assert.deepEqual(resolved.splice(0), funding === 'standalone' ? providers : [provider]);
          assert.deepEqual(sent.splice(0), [provider]);
        }
      }), { sharedStore: true });
    });
  }
}

function withBothKeys(t: TestContext, run: (probe: Awaited<ReturnType<typeof tools>>, lane: RunPlanLane) => Promise<void>) {
  return withRunPlanLane(lane => withEnv({
    OPENAI_API_KEY: 'fixture', ANTHROPIC_API_KEY: 'fixture',
    OPENROUTER_API_KEY: undefined, GEMINI_API_KEY: undefined, LOCAL_STUB_URL: undefined,
  }, async () => {
    const probe = await tools(t, lane, 'standalone', ['anthropic', 'openai']);
    const { settings, usage } = lane.stores;
    for (const provider of ['anthropic', 'openai'] as const) {
      await rotateInstallationModelCredential(provider, { kind: 'save', apiKey: 'saved' }, { env: probe.env, settings, usage });
    }
    await run(probe, lane);
  }), { sharedStore: true });
}

for (const missing of [false, true]) test('standalone tools with two saved keys keep the original credential reads on ' +
  (missing ? 'an older owner' : 'a current owner'), async t => {
  await withBothKeys(t, async ({ freeze, image, delegate, calls, resolved, sent, rollout }) => {
    rollout.missing = missing;
    await withEnv({ OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined }, async () => {
      const plan = await freeze('anthropic', 'openai');
      assert.equal((await image(plan)).ok, true);
      assert.deepEqual(calls.splice(0), ['settingGet', 'settingGetMany', 'settingGetMany']);
      await delegate(plan, 'saved');
      assert.deepEqual(calls, [
        'settingGetMany', 'settingGetMany', 'settingGetMany', 'settingGet', 'settingGet', 'settingGet', 'settingGet',
      ]);
      assert.deepEqual(resolved, ['openai', 'anthropic', 'openai']);
      assert.deepEqual(sent, ['image', 'openai']);
    });
  });
});

for (const vendor of ['openai', 'anthropic'] as const) {
  const reply = vendor === 'openai' ? 'anthropic' : 'openai';
  test(vendor + ' tools finish after a switch and a reused worker takes the new selection on its next submission', async t => {
    await withBothKeys(t, async ({ freeze, delegate, image, resolved, calls, sent }, { stores }) => {
      const first = await freeze(reply, vendor);
      await seedSubscription((stores.config as unknown as ConfigStoreLogic).db, vendor);
      if (vendor === 'openai') {
        assert.equal((await image(first)).ok, true);
        assert.deepEqual(resolved.splice(0), ['openai']);
        assert.deepEqual(sent.splice(0), ['image']);
      }
      await delegate(first, 'first');
      assert.deepEqual(calls.splice(0), ['settingGetMany']);
      assert.deepEqual(resolved.splice(0), ['anthropic', 'openai']);
      assert.deepEqual(sent.splice(0), [vendor]);

      const next = await freeze(reply, vendor);
      assert.deepEqual(codingWorkerBindingForPlan(first, 'work'), codingWorkerBindingForPlan(next, 'work'));
      assert.notEqual(first.harnessRevision, next.harnessRevision);
      assert.throws(() => parseRuntimePlanV2({ ...next, toolSelections: first.toolSelections }), /harnessRevision/);
      if (vendor === 'openai') assert.deepEqual(await image(next),
        { ok: false, reason: 'misconfigured', detail: 'missing_api_key' });
      await assert.rejects(delegate(next, 'next'), RuntimeModelReadinessError);
      assert.deepEqual({ calls, resolved, sent }, { calls: [], resolved: [], sent: [] });

      // Binding other grants must also respect a negative answer for the unused vendor.
      await delegate(await freeze(reply), 'other');
      assert.deepEqual(resolved.splice(0), [reply]);
      assert.deepEqual(sent.splice(0), [reply]);
      // Replaying the old submission after the new one still reads the old run.
      await delegate(first, 'first');
      assert.deepEqual(resolved, ['anthropic', 'openai']);
      assert.deepEqual(sent, [vendor]);
    });
  });

  test(vendor + ' tools refuse unusable selections before resolving either saved or environment keys', async t => {
    await withBothKeys(t, async ({ freeze, delegate, image, resolved, calls, sent, env }, { stores }) => {
      const { db } = stores.config as unknown as ConfigStoreLogic;
      await seedSubscription(db, vendor);
      const name = setting(vendor);
      const active = JSON.parse((await stores.settings.getSetting(name))!);
      const refuse = async (state: string, task: string) => {
        assert.equal((await stores.config.getModelConnection(vendor, env)).state, state);
        const plan = await freeze(reply, vendor);
        if (vendor === 'openai') assert.deepEqual(await image(plan),
          { ok: false, reason: 'misconfigured', detail: 'missing_api_key' }, task);
        await assert.rejects(delegate(plan, task), RuntimeModelReadinessError, task);
        assert.deepEqual({ resolved, calls, sent }, { resolved: [], calls: [], sent: [] }, task);
      };
      await refuse('active', 'no_handler');
      await stores.settings.setSetting(name, JSON.stringify({ ...active, revision: crypto.randomUUID() }));
      await refuse('active', 'replaced');
      await stores.settings.setSetting(name, JSON.stringify(active));
      if (vendor === 'openai') {
        t.mock.timers.setTime(active.subscription.expiresAt + 1);
        await refuse('unavailable', 'expired');
      }
      await stores.settings.setSetting(name, '{}');
      await refuse('needs_reconnect', 'damaged');
      await stores.settings.setSetting(name, JSON.stringify({ ...active, subscription: undefined, retired: true }));
      await refuse('retired', 'rejected');
      await stores.settings.setSetting(name, JSON.stringify({ ...active, subscription: undefined, method: null }));
      const restored = await freeze(reply, vendor);
      assert.equal((await stores.config.getModelConnection(vendor, env)).revision, null);
      assert.equal(turnSelections(restored)?.[vendor], 'implicit');
      await stores.settings.deleteSetting(name);
      await stores.settings.setSetting('provider.' + vendor + '.authMethod', 'subscription');
      await refuse('unavailable', 'legacy');
    });
  });
}

test('an older owner keeps the key turn, image and coding calls and denies a subscription after a switch', async t => {
  await withBothKeys(t, async ({ freeze, delegate, image, resolved, calls, sent, rollout }, { stores }) => {
    rollout.missing = true;
    const plan = await freeze('anthropic', 'openai');
    assert.equal(plan.modelRoute, undefined);
    assert.equal((await image(plan)).ok, true);
    assert.deepEqual(calls.splice(0), []);
    await delegate(plan, 'task');
    assert.deepEqual(calls.splice(0), ['settingGetMany']);
    assert.deepEqual(sent.splice(0), ['image', 'openai']);
    assert.deepEqual(resolved.splice(0), ['openai', 'anthropic', 'openai']);

    await seedSubscription((stores.config as unknown as ConfigStoreLogic).db, 'openai');
    const next = await freeze('anthropic', 'openai');
    assert.equal((await image(next)).ok, false);
    await assert.rejects(delegate(next, 'switched'), RuntimeModelReadinessError);
    assert.deepEqual({ resolved, calls, sent }, { resolved: [], calls: [], sent: [] });
  });
});

test('an older owner failing the settings read defers the freeze and retries against the current choice', async t => {
  await withBothKeys(t, async ({ freeze, delegate, image, resolved, calls, sent, rollout }, { stores }) => {
    rollout.missing = true;
    rollout.broken = true;
    await assert.rejects(freeze('anthropic', 'openai'), error =>
      error instanceof ModelSelectionReadError && error.transient && isRetryableDependencyFailure(error));
    assert.deepEqual(calls.splice(0), ['stateReadBatch', 'configModelConnection', 'settingGetMany']);
    await seedSubscription((stores.config as unknown as ConfigStoreLogic).db, 'openai');
    rollout.broken = false;
    const plan = await freeze('anthropic', 'openai');
    assert.equal((await image(plan)).ok, false);
    await assert.rejects(delegate(plan, 'retry'), RuntimeModelReadinessError);
    assert.deepEqual({ resolved, calls, sent }, { resolved: [], calls: [], sent: [] });
  });
});

test('a worker upgrades its existing rows and keeps live selection for older plans', async t => {
  await withBothKeys(t, async ({ freeze, storage, delegate, image, calls, resolved, sent, rollout }, { stores }) => {
    storage.sql.exec('CREATE TABLE chickpea_coding_worker_run (submission_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, agent_id TEXT NOT NULL, staged_at INTEGER NOT NULL)');
    storage.sql.exec('INSERT INTO chickpea_coding_worker_run VALUES (?, ?, ?, ?)', 'old', 'parent', READY_AGENT, Date.now());
    assert.deepEqual(readStagedCodingWorkerRunFrom(storage.sql, 'old'), { runId: 'parent', agentId: READY_AGENT });
    const legacy = structuredClone(await freeze('anthropic', 'openai'));
    assert.equal(turnSelections(legacy), undefined);
    await seedSubscription((stores.config as unknown as ConfigStoreLogic).db, 'openai');
    rollout.live = true;
    assert.equal((await image(legacy)).ok, false);
    assert.deepEqual(calls.splice(0), ['configModelConnection']);
    await assert.rejects(delegate(legacy, 'old_task'), RuntimeModelReadinessError);
    assert.ok(!resolved.includes('openai'));
    assert.deepEqual(sent, []);
  });
});

test('a slow plan still freezes the selections from the original batch', async t => {
  await withBothKeys(t, async ({ freeze, image, delegate, calls, rollout }) => {
    rollout.slow = true;
    const plan = await freeze('anthropic', 'openai');
    assert.equal((await image(plan)).ok, true);
    await delegate(plan, 'slow');
    assert.deepEqual(calls, ['settingGetMany']);
  });
});

test('a missing coding key needs no further selection read', async t => {
  await withBothKeys(t, async ({ freeze, delegate, calls, resolved, sent }, { stores }) => {
    const plan = await freeze('anthropic', 'openai');
    await stores.settings.deleteSetting('provider.openai.apiKey');
    await withEnv({ OPENAI_API_KEY: undefined }, () =>
      assert.rejects(delegate(plan, 'missing'), error => error instanceof RuntimeModelReadinessError && !error.transient));
    assert.deepEqual(calls, ['settingGetMany']);
    assert.deepEqual(resolved, ['anthropic']);
    assert.deepEqual(sent, []);
  });
});

test('the selected stored key takes precedence over an environment key for both tools', async t => {
  await withBothKeys(t, async ({ freeze, image, delegate, calls, resolved, references }, lane) => {
    const { settings } = lane.stores;
    const saved = await storedCredentialMetadata('openai', settings);
    assert.ok(saved);
    await settings.setSetting(setting('openai'), JSON.stringify({
      version: 2, vendor: 'openai', revision: crypto.randomUUID(), method: 'api_key',
      installationId: 'deployment_' + 'x'.repeat(32), workspaceId: lane.turn(SLACK_FIXTURES[3]!).workspaceId,
      key: { source: 'stored', ref: saved.credentialRefId, endpointPolicyId: '1'.repeat(64) },
    }));
    const plan = await freeze('anthropic', 'openai');
    await settings.deleteSetting(setting('openai'));
    assert.equal((await image(plan)).ok, true);
    assert.deepEqual(calls.splice(0), ['settingGet', 'settingGetMany', 'settingGetMany']);
    await delegate(plan, 'explicit');
    assert.deepEqual(calls, ['settingGetMany', 'settingGetMany']);
    assert.deepEqual(resolved, ['openai', 'anthropic', 'openai']);
    assert.equal(references[0], saved.credentialRefId);
    assert.equal(references[2], saved.credentialRefId);
  });
});

for (const funding of ['customer', 'platform'] as const) {
  test(funding + ' tools keep only their own submission’s selection on a reused hosted worker', async t => {
    await withRunPlanLane(lane => withEnv({
      OPENROUTER_API_KEY: undefined, GEMINI_API_KEY: undefined, LOCAL_STUB_URL: undefined,
    }, async () => {
      const { freeze, image, delegate, calls, resolved, sent } = await tools(t, lane, funding, ['anthropic', 'openai']);
      const first = await freeze('anthropic', 'openai');
      await seedSubscription((lane.stores.config as unknown as ConfigStoreLogic).db, 'openai');
      assert.equal((await image(first)).ok, true);
      await delegate(first, 'before');
      assert.deepEqual(calls.splice(0), funding === 'customer' ? Array(4).fill('modelCredentialRead') : []);
      assert.deepEqual(resolved.splice(0), ['openai', 'openai']);
      assert.deepEqual(sent.splice(0), ['image', 'openai']);
      const next = await freeze('anthropic', 'openai');
      assert.deepEqual(codingWorkerBindingForPlan(first, 'work'), codingWorkerBindingForPlan(next, 'work'));
      assert.equal((await image(next)).ok, false);
      await assert.rejects(delegate(next, 'after'), RuntimeModelReadinessError);
      assert.deepEqual({ resolved, calls, sent }, { resolved: [], calls: [], sent: [] });
    }), { sharedStore: true });
  });
}

test('the envelope only checks a live picture subscription without a frozen key', async t => {
  await withRunPlanLane(lane => withEnv({
    ANTHROPIC_API_KEY: 'fixture', OPENAI_API_KEY: undefined,
  }, async () => {
    const { freeze, env } = await tools(t, lane, 'standalone', ['anthropic']);
    const plan = await freeze('anthropic');
    Object.assign(env, { ENGINE: { get: () => assert.fail(), idFromName: String } });
    const { config, settings } = lane.stores;
    let reads = 0;
    const envelope = (plan: RuntimePlanV2) => withCloudflareUserAgent(() => buildTurnEnvelope({
      plan, settings, env,
      config: {
        getAgent: id => config.getAgent(id),
        getAgentModelRole: async () => undefined,
        getWorkspaceModelRole: async (workspaceId, role) => ({
          workspaceId, role, modelId: imageId, revision: 1, createdAt: 1, updatedAt: 1,
        }),
        getModelConnection: vendor => { reads++; return config.getModelConnection(vendor, env); },
      },
    }));
    assert.equal((await envelope(plan))?.imageModelId, null);
    assert.equal(reads, 0);
    assert.equal((await envelope(structuredClone(plan)))?.imageModelId, null);
    assert.equal(reads, 1);
  }), { sharedStore: true });
});
