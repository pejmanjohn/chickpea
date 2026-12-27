import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import {
  createAssistantMessageEventStream,
  createProvider,
  normalizeContext,
  type AssistantMessage,
  type Context,
  type Model,
  type StreamOptions,
} from '@earendil-works/pi-ai';
import type { FlueExecutionContext } from '@flue/runtime';

import { lookupAttemptModelAccess } from '../src/agents/model-access-lookup.ts';
import { compileRuntimePlanV2, deriveRuntimePlanInstanceId, parseRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { compileTestRunPlan } from '../src/agents/test-run-plan.ts';
import { createSlackTurnInput, rememberInProcessTurnInput } from '../src/agents/turn-input.ts';
import {
  codingWorkerInstanceId,
  type CodingWorkerBinding,
  type CodingWorkerBindingV2,
} from '../src/sandbox/coding-worker-binding.ts';
import { InstallationContextError } from '../src/config/installation-scope.ts';
import {
  configureInstallationAdmission,
  resetInstallationAdmissionForTests,
} from '../src/config/installation-admission.ts';
import {
  createInstallationModelAccessResolver,
  installationModelAccessGrant,
  installationModelAccessGrants,
  RuntimeModelReadinessError,
  withStatelessModelAccess,
} from '../src/config/installation-model-access.ts';
import {
  deploymentServesManyInstallations,
  installationOwnershipOf,
  installationScopeOf,
  scopeInstallationEnv,
  scopedObjectName,
} from '../src/config/installation-scope.ts';
import {
  ModelAccessError,
  configureModelAccessResolver,
  configureModelRequestRecorder,
  createModelAccessInterceptor,
  resetModelAccessForTests,
  withDeploymentLane,
  withModelAccess,
  type AttemptModelAccess,
  type ModelAccessGrant,
} from '../src/config/model-access.ts';
import {
  ModelCredentialRevisionError,
  rotateInstallationModelCredential,
  type ModelCredentialAction,
} from '../src/config/model-credential-refs.ts';
import type { ProviderKeyId } from '../src/config/provider-key-ids.ts';
import {
  describeProviderKeySources,
  invalidateProviderKeyCache,
  listInstallationModelProviders,
  resolveProviderApiKey,
} from '../src/config/provider-keys.ts';
import {
  cachedProviderModelCount,
  invalidateProviderModelCache,
  primeProviderModelCache,
} from '../src/config/provider-models.ts';
import { recordRegisteredProvider } from '../src/config/providers.ts';
import { registerPiProvider, registeredPiProvider } from '../src/config/pi-provider-registry.ts';
import { resolveRuntimeModel } from '../src/config/runtime-model.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { closeNodeStateStores, getConfigStore, getSettingsStore, getRoutineStore, getSlackStateStore, type PlatformEnv } from '../src/config/state-backend.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { createWorkModelInvocationInterceptor } from '../src/work/model-invocation.ts';
import { SqliteUsageStore } from '../src/usage/store.ts';
import { useDeploymentKeyring } from './helpers/deployment-keyring.ts';
import { withEnv } from './helpers/env.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { startRequest } from './helpers/test-runs.ts';
import { TestRunUsageRecorder } from '../src/usage/test-run-usage.ts';

const HOSTED = { CHICKPEA_TENANCY: 'installation' } as const;
const KEY_A1 = 'sk-ant-tenant-a-version-one';
const KEY_A2 = 'sk-ant-tenant-a-version-two';
const KEY_B = 'sk-ant-tenant-b-only';
const NO_DEPLOYMENT_KEYS = {
  CHICKPEA_TENANCY: undefined,
  ANTHROPIC_API_KEY: undefined,
  OPENAI_API_KEY: undefined,
  OPENROUTER_API_KEY: undefined,
  ANTHROPIC_BASE_URL: undefined,
  LOCAL_STUB_URL: undefined,
};

interface SentRequest {
  provider: string;
  apiKey: string | undefined;
  baseUrl: string;
  step: string;
}

/** A provider registered through the production seam that records what each request carried. */
function recordingProvider(id: string, sent: SentRequest[], reply?: (options?: StreamOptions) => AssistantMessage) {
  const model = {
    id: 'probe-model', name: 'Probe model', api: 'anthropic-messages', provider: id,
    baseUrl: 'https://provider.invalid', reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16_000, maxTokens: 1_024,
  } as Model<'anthropic-messages'>;
  const stream = (requestModel: Model<string>, context: Context, options?: StreamOptions) => {
    const last = context.messages.at(-1);
    sent.push({
      provider: id,
      apiKey: options?.apiKey,
      baseUrl: requestModel.baseUrl,
      step: typeof last?.content === 'string' ? last.content : '',
    });
    const output = createAssistantMessageEventStream();
    const message = reply?.(options) ?? assistant(id, 'stop');
    queueMicrotask(() => {
      output.push(message.stopReason === 'error'
        ? { type: 'error', reason: 'error', error: message }
        : { type: 'done', reason: 'stop', message });
      output.end();
    });
    return output;
  };
  registerPiProvider(createProvider({
    id,
    auth: { apiKey: { name: 'probe', resolve: async () => ({ auth: {} }) } },
    models: [model],
    api: { stream, streamSimple: stream },
  }));
  return model;
}

function assistant(provider: string, stopReason: 'stop' | 'error', errorMessage?: string): AssistantMessage {
  return {
    role: 'assistant', content: stopReason === 'stop' ? [{ type: 'text', text: 'ok' }] : [],
    api: 'anthropic-messages', provider, model: 'probe-model', stopReason, timestamp: 1,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    ...(errorMessage ? { errorMessage } : {}),
  };
}

async function modelCall(model: Model<string>, step: string): Promise<AssistantMessage> {
  return registeredPiProvider(model.provider)!.streamSimple(model, normalizeContext({
    systemPrompt: 'probe',
    messages: [{ role: 'user', content: step, timestamp: 1 }],
  }), {}).result();
}

/** Two installations of a deployment serving many, each with its own settings store and key. */
async function twoInstallations(t: TestContext) {
  resetModelAccessForTests();
  invalidateProviderKeyCache();
  // The host's registry admits both, as a deployment serving many installs it.
  configureInstallationAdmission(async () => 'admitted');
  const envA = scopeInstallationEnv(HOSTED as Record<string, unknown>, { installationId: 'inst_a' });
  const envB = scopeInstallationEnv(HOSTED as Record<string, unknown>, { installationId: 'inst_b' });
  const settings = new Map([['inst_a', new SqliteSettingsStore(':memory:')], ['inst_b', new SqliteSettingsStore(':memory:')]]);
  const usage = new SqliteUsageStore(':memory:');
  t.after(() => {
    for (const store of settings.values()) store.close();
    usage.close();
    resetModelAccessForTests();
    resetInstallationAdmissionForTests();
  });
  const settingsOf = (env: PlatformEnv | undefined) => settings.get(installationScopeOf(env)?.installationId ?? '')!;
  const keyring = useDeploymentKeyring(t);
  configureModelAccessResolver(createInstallationModelAccessResolver({ settings: settingsOf, keyring: () => keyring }));
  const rotate = (env: PlatformEnv, provider: ProviderKeyId, action: ModelCredentialAction) =>
    rotateInstallationModelCredential(provider, action, { env, settings: settingsOf(env), usage, keyring });
  await rotate(envA, 'anthropic', { kind: 'save', apiKey: KEY_A1 });
  await rotate(envB, 'anthropic', { kind: 'save', apiKey: KEY_B });
  const grant = async (env: PlatformEnv, runId: string) =>
    (await installationModelAccessGrant('anthropic', env, runId, settingsOf(env)))!;
  return { envA, envB, settingsOf, usage, grant, rotate };
}

/** Flue's coordinates for one attempt, as its coordinator opens the agent operation. */
function attemptContext(instanceId: string): FlueExecutionContext {
  return { instanceId, submissionId: `sub_${instanceId}`, agentName: 'chickpea-slack-v2' };
}

const AGENT_OPERATION = { type: 'agent', operationId: 'op', operationKind: 'prompt' } as const;
const MODEL_OPERATION = { type: 'model', turnId: 'turn' } as const;

function assistantAssignment(): ResolvedAssignment {
  return {
    workspaceId: 'T1', channelId: 'C1', agentId: 'agent_lookup', runtimeContract: 'chickpea-v1', ownerIncarnation: 1,
    agent: {
      id: 'agent_lookup', kind: 'user', revision: 1, name: 'Lookup', instructions: 'Answer.', enabled: true,
      model: 'anthropic/claude-haiku-4-5', skills: [], mcpServers: [], apiConnections: [], repositories: [],
    },
    model: 'anthropic/claude-haiku-4-5',
    modelAttribution: { source: 'pinned', providerId: 'anthropic' },
    modelCredential: {
      credentialRefId: 'cred_anthropic_environment', version: 1, providerId: 'anthropic',
      sourceKind: 'environment', label: 'Environment credential', scopeLabel: null, unknownRotation: true,
    },
  };
}

function retiredAssignment() {
  const assignment = assistantAssignment();
  delete assignment.modelCredential;
  assignment.model = assignment.agent.model = 'openai/gpt-5.4-mini';
  assignment.modelAttribution = { source: 'pinned', providerId: 'openai' };
  return assignment;
}

async function rejectsRetiredAttempt(lookup: () => Promise<unknown>) {
  const before = globalThis.fetch;
  let sends = 0;
  globalThis.fetch = async () => { sends++; throw new Error('unexpected request'); };
  try {
    await assert.rejects(lookup, (error: unknown) => error instanceof RuntimeModelReadinessError &&
      error.status === 'provider_setup_required' && error.providerId === 'openai');
    assert.equal(sends, 0);
  } finally { globalThis.fetch = before; }
}

function compiledPlan(env?: PlatformEnv, engineRevision?: number, route?: RuntimePlanV2['modelRoute'], retired = false): RuntimePlanV2 {
  const installation = installationOwnershipOf(env);
  const assignment = retired ? retiredAssignment() : assistantAssignment();
  if (engineRevision) {
    delete assignment.modelCredential;
    assignment.agent.revision = engineRevision;
    if (route) assignment.modelRoute = route;
  }
  return compileRuntimePlanV2({
    ...(retired ? { runtimeModel: 'chatgpt-plan/gpt-5.4-mini', runtimeModelRoute: { source: 'chatgpt_plan' as const } } : {}),
    ...(engineRevision ? {
      runtimeModel: 'claude-code/claude-haiku-4-5',
      runtimeModelRoute: { source: 'native_engine' as const, engine: 'claude-code' as const },
    } : {}),
    ...(installation ? { installation } : {}),
    turn: {
      workspaceId: 'T1', channelId: 'C1', eventId: 'E1', text: 'Hello', userId: 'U1', actorMembershipId: 'membership_1',
      messageTs: '1788000000.000200', threadTs: '1788000000.000100', source: 'app_mention', contextMode: 'thread',
    },
    assignment,
    instructions: 'Answer.',
    memoryEpoch: 1,
  });
}

test('interleaved attempts of two installations each send only their own key', async (t) => {
  const { envA, envB, grant } = await twoInstallations(t);
  const sent: SentRequest[] = [];
  const model = recordingProvider('anthropic', sent);
  const records = new Map<string, AttemptModelAccess>([
    ['agent_a', { env: envA, grant: await grant(envA, 'sub_agent_a') }],
    ['agent_b', { env: envB, grant: await grant(envB, 'sub_agent_b') }],
  ]);
  let lookups = 0;
  const interceptor = createModelAccessInterceptor({
    lookup: async (context) => { lookups += 1; return records.get(context.instanceId!)!; },
    installationGrants: async () => { throw new Error('a deployment serving many never falls back'); },
  });
  const step = (instanceId: string, label: string) =>
    interceptor(MODEL_OPERATION, attemptContext(instanceId), () => modelCall(model, label));
  let releaseA!: () => void;
  const aWaits = new Promise<void>((resolve) => { releaseA = resolve; });
  let releaseB!: () => void;
  const bWaits = new Promise<void>((resolve) => { releaseB = resolve; });
  await Promise.all([
    interceptor(AGENT_OPERATION, attemptContext('agent_a'), async () => {
      await step('agent_a', 'A1');
      releaseB();
      await aWaits;
      // A structured prompt or skill opens a nested agent operation of the same instance.
      await interceptor({ ...AGENT_OPERATION, operationKind: 'skill' }, { instanceId: 'agent_a' },
        () => step('agent_a', 'A2-skill'));
    }),
    interceptor(AGENT_OPERATION, attemptContext('agent_b'), async () => {
      await bWaits;
      await step('agent_b', 'B1');
      releaseA();
      await step('agent_b', 'B2');
    }),
  ]);
  assert.deepEqual(sent.map(({ step, apiKey }) => [step, apiKey]).sort(), [
    ['A1', KEY_A1], ['A2-skill', KEY_A1], ['B1', KEY_B], ['B2', KEY_B],
  ]);
  assert.equal(lookups, 2, 'one lookup per top-level attempt; the nested operation shares the cell');
});

test('rotation mid-attempt keeps the running attempt on its version; the next attempt is refused, then deletion fails closed', async (t) => {
  const { envA, envB, settingsOf, grant, rotate } = await twoInstallations(t);
  const sent: SentRequest[] = [];
  const model = recordingProvider('anthropic', sent);
  const frozenA = await grant(envA, 'sub_agent_a');
  const records = new Map<string, AttemptModelAccess>([
    ['agent_a', { env: envA, grant: frozenA }],
    ['agent_b', { env: envB, grant: await grant(envB, 'sub_agent_b') }],
  ]);
  const interceptor = createModelAccessInterceptor({
    lookup: async (context) => records.get(context.instanceId!)!,
    installationGrants: async () => [],
  });
  const attempt = (instanceId: string, run: () => Promise<unknown>) =>
    interceptor(AGENT_OPERATION, attemptContext(instanceId), run);

  await attempt('agent_a', async () => {
    await modelCall(model, 'A-before-rotation');
    await rotate(envA, 'anthropic', { kind: 'save', apiKey: KEY_A2 });
    // The running stream and the attempt's later steps keep the version they started with.
    await modelCall(model, 'A-after-rotation');
    // Another instance's attempt started from inside A's cell binds its own.
    await attempt('agent_b', () => modelCall(model, 'B-during-rotation'));
  });
  assert.deepEqual(sent.map(({ step, apiKey }) => [step, apiKey]), [
    ['A-before-rotation', KEY_A1], ['A-after-rotation', KEY_A1], ['B-during-rotation', KEY_B],
  ]);

  // The next attempt of the run frozen to the superseded version never gets the new key.
  sent.length = 0;
  await assert.rejects(
    attempt('agent_a', () => modelCall(model, 'A-next-attempt')),
    (error: unknown) => error instanceof ModelCredentialRevisionError &&
      error.credentialRefId === frozenA.credentialRefId && error.expectedVersion === frozenA.credentialVersion &&
      !error.message.includes(KEY_A1) && !error.message.includes(KEY_A2),
  );
  assert.deepEqual(sent, [], 'nothing was sent for the refused attempt');

  // A run admitted after the rotation uses the new version.
  records.set('agent_a', { env: envA, grant: await grant(envA, 'sub_agent_a_2') });
  await attempt('agent_a', () => modelCall(model, 'A-new-run'));
  assert.deepEqual(sent.map(({ apiKey }) => apiKey), [KEY_A2]);

  // Deleting A's key fails A closed while B keeps working.
  sent.length = 0;
  await rotate(envA, 'anthropic', { kind: 'delete' });
  await assert.rejects(attempt('agent_a', () => modelCall(model, 'A-after-delete')), ModelCredentialRevisionError);
  assert.equal(await installationModelAccessGrant('anthropic', envA, 'run', settingsOf(envA)), undefined);
  await attempt('agent_b', () => modelCall(model, 'B-after-delete'));
  assert.deepEqual(sent.map(({ step, apiKey }) => [step, apiKey]), [['B-after-delete', KEY_B]]);
});

test('a grant is resolved only through the env of its own installation', async (t) => {
  const { envA, envB, grant } = await twoInstallations(t);
  const grantA = await grant(envA, 'run');
  await assert.rejects(
    withModelAccess(grantA, envB, 'reply', async () => undefined),
    (error: unknown) => error instanceof ModelAccessError && error.code === 'installation_mismatch',
  );
  await assert.rejects(
    withModelAccess({ ...grantA, fundingSource: 'platform' as never }, envA, 'reply', async () => undefined),
    (error: unknown) => error instanceof ModelAccessError && error.code === 'funding_not_offered',
  );
});

test('a deployment serving many installations refuses calls without scope, deployment keys, and every deployment lane', async (t) => {
  await withEnv(NO_DEPLOYMENT_KEYS, async () => {
    const { envA, grant } = await twoInstallations(t);
    const sent: SentRequest[] = [];
    const anthropic = recordingProvider('anthropic', sent);
    const lanes = ['cloudflare-workers-ai', 'cloudflare', 'chatgpt-plan', 'openai-subscription']
      .map((id) => recordingProvider(id, sent));
    const localStub = recordingProvider('local-stub', sent);
    const grantA = await grant(envA, 'run');

    // A stateless path invoked without withModelAccess fails before egress, whatever the provider.
    for (const model of [anthropic, ...lanes, localStub]) {
      assert.throws(() => registeredPiProvider(model.provider)!.streamSimple(model, normalizeContext({ messages: [] }), {}),
        (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing', model.provider);
    }
    // Inside a grant of this deployment, a lane with its own credential is refused by the cell itself.
    await withModelAccess(grantA, envA, 'reply', async () => {
      for (const model of lanes) {
        assert.throws(() => registeredPiProvider(model.provider)!.streamSimple(model, normalizeContext({ messages: [] }), {}),
          (error: unknown) => error instanceof ModelAccessError && error.code === 'provider_not_offered', model.provider);
      }
      assert.throws(() => registeredPiProvider('local-stub')!.streamSimple(localStub, normalizeContext({ messages: [] }), {}),
        (error: unknown) => error instanceof ModelAccessError && error.code === 'provider_mismatch');
    });
    await assert.rejects(withDeploymentLane(envA, 'lane', 'reply', async () => undefined),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'provider_not_offered');
    await assert.rejects(withStatelessModelAccess('cloudflare-workers-ai/@cf/model', { env: envA, runId: 'classifier', purpose: 'intent' }, async () => undefined),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'provider_not_offered');
    // The stub has no credential here even with its URL set, and its grant cannot be resolved.
    await withEnv({ LOCAL_STUB_URL: 'http://127.0.0.1:9/v1' }, async () => {
      assert.equal(await installationModelAccessGrant('local-stub', envA, 'run'), undefined);
      await assert.rejects(withModelAccess({ ...grantA, providerId: 'local-stub', credentialRefId: 'cred_local-stub_custom', credentialVersion: 1 }, envA,
        'reply', async () => undefined), ModelCredentialRevisionError);
    });
    // The runtime refuses those lanes before any binding.
    const settings = new SqliteSettingsStore(':memory:');
    t.after(() => settings.close());
    for (const model of ['local-stub/stub-model', 'cloudflare/@cf/model', 'cloudflare-workers-ai/@cf/model']) {
      await assert.rejects(resolveRuntimeModel('agent', model, { settings, env: envA }), (error: unknown) =>
        error instanceof RuntimeModelReadinessError && error.status === 'unsupported', model);
    }
    await settings.setSetting('provider.openai.authMethod', 'subscription');
    await assert.rejects(resolveRuntimeModel('agent', 'openai/gpt-5.4', { settings, env: envA }), (error: unknown) =>
      error instanceof RuntimeModelReadinessError && error.providerId === 'openai');

    // Flue's model operation outside any bound attempt is refused too.
    const interceptor = createModelAccessInterceptor({
      lookup: async () => ({ env: envA }),
      installationGrants: async () => { throw new Error('never on a deployment serving many'); },
    });
    await assert.rejects(interceptor(MODEL_OPERATION, attemptContext('agent_a'), async () => undefined),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing');
    await interceptor(AGENT_OPERATION, attemptContext('agent_unbound'), async () => {
      await assert.rejects(interceptor(MODEL_OPERATION, attemptContext('agent_unbound'), async () => undefined),
        (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing');
    });

    // A deployment-level provider key makes every model call refuse, even one with a grant.
    await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-deployment-environment' }, async () => {
      for (const refused of [
        () => withModelAccess(grantA, envA, 'reply', async () => undefined),
        () => withStatelessModelAccess('anthropic/claude-haiku-4-5', { env: envA, runId: 'classifier', purpose: 'intent' }, async () => undefined),
        () => installationModelAccessGrant('anthropic', envA, 'run'),
      ]) {
        await assert.rejects(refused, (error: unknown) =>
          error instanceof ModelAccessError && error.code === 'deployment_key_present' &&
          error.message.includes('ANTHROPIC_API_KEY') && !error.message.includes('sk-ant-deployment-environment'));
      }
    });
    assert.deepEqual(sent, [], 'no refused path reached the provider');
  });
});

test('a caller that passes no env still gets the deployment\'s own tenancy, and a malformed one throws', async (t) => {
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => { settings.close(); invalidateProviderKeyCache(); });
  await withEnv({ ...NO_DEPLOYMENT_KEYS, CHICKPEA_TENANCY: 'installation', ANTHROPIC_API_KEY: 'sk-ant-deployment-environment' }, async () => {
    invalidateProviderKeyCache();
    assert.equal(deploymentServesManyInstallations(undefined), true);
    assert.deepEqual(await resolveProviderApiKey('anthropic', undefined, settings), { apiKey: undefined, source: 'missing' });
    assert.equal((await describeProviderKeySources(undefined, settings)).anthropic, 'missing');
    const providers = await listInstallationModelProviders(undefined, settings);
    assert.equal(providers.find((provider) => provider.id === 'anthropic')?.configured, false,
      'readiness never counts a deployment key as configured');
  });
  await withEnv({ CHICKPEA_TENANCY: 'hosted' }, async () => {
    assert.throws(() => deploymentServesManyInstallations(undefined), /must be "standalone", "installation" or unset/);
  });
  assert.throws(() => deploymentServesManyInstallations({ CHICKPEA_TENANCY: 'hosted' }), /must be "standalone"/);
});

test('each installation lists only its own configured providers and model counts', async (t) => {
  await withEnv(NO_DEPLOYMENT_KEYS, async () => {
    const { envA, envB, settingsOf, rotate } = await twoInstallations(t);
    await rotate(envB, 'openai', { kind: 'save', apiKey: 'sk-openai-tenant-b' });
    // Deployment lanes registered in this isolate are not an installation's to use.
    recordRegisteredProvider('cloudflare-workers-ai');
    recordRegisteredProvider('local-stub');
    const configured = async (env: PlatformEnv) => (await listInstallationModelProviders(env, settingsOf(env)))
      .filter((provider) => provider.configured).map((provider) => provider.id).sort();
    assert.deepEqual(await configured(envA), ['anthropic']);
    assert.deepEqual(await configured(envB), ['anthropic', 'openai']);
    assert.deepEqual((await listInstallationModelProviders(envA, settingsOf(envA))).map((provider) => provider.id).sort(),
      ['anthropic', 'google', 'openai', 'openrouter']);

    invalidateProviderModelCache();
    t.after(() => invalidateProviderModelCache());
    primeProviderModelCache('anthropic', [{ id: 'claude-tenant-a' }], envA);
    primeProviderModelCache('google', [{ id: 'gemini-3.8-flash' }], envA);
    primeProviderModelCache('openrouter', [{ id: 'public/one' }, { id: 'public/two' }], envA);
    assert.equal(cachedProviderModelCount('anthropic', envA), 1);
    assert.equal(cachedProviderModelCount('anthropic', envB), undefined, 'a keyed list stays with its installation');
    assert.equal(cachedProviderModelCount('google', envA), 1);
    assert.equal(cachedProviderModelCount('google', envB), undefined, 'a Gemini list stays with its installation');
    assert.equal(cachedProviderModelCount('openrouter', envB), 2, 'the public OpenRouter catalog is shared');
  });
});

test('standalone resolves the deployment environment key first, then the key saved in Admin, as before', async (t) => {
  await withEnv(NO_DEPLOYMENT_KEYS, async () => {
    resetModelAccessForTests();
    invalidateProviderKeyCache();
    const settings = new SqliteSettingsStore(':memory:');
    const usage = new SqliteUsageStore(':memory:');
    t.after(() => { settings.close(); usage.close(); resetModelAccessForTests(); });
    configureModelAccessResolver(createInstallationModelAccessResolver({ settings: () => settings }));
    const sent: SentRequest[] = [];
    const model = recordingProvider('anthropic', sent);
    const call = (step: string) =>
      withStatelessModelAccess('anthropic/claude-haiku-4-5', { env: undefined, settings, runId: step, purpose: 'reply' }, () => modelCall(model, step));

    // No credential: the existing actionable readiness error, and no request.
    await assert.rejects(call('missing'), (error: unknown) =>
      error instanceof RuntimeModelReadinessError && error.status === 'provider_setup_required' &&
      error.message === 'Provider anthropic needs setup before this model can run.' &&
      error.repairPath === '/admin/settings#model-providers');

    await rotateInstallationModelCredential('anthropic', { kind: 'save', apiKey: 'sk-ant-stored-admin-key' }, { env: undefined, settings, usage });
    await call('stored');
    await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-worker-secret', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/anthropic' }, async () => {
      await call('environment');
      const environmentGrant = await installationModelAccessGrant('anthropic', undefined, 'run', settings);
      assert.deepEqual(
        { installationId: environmentGrant?.installationId, ref: environmentGrant?.credentialRefId, version: environmentGrant?.credentialVersion },
        { installationId: 'installation_oss', ref: 'cred_anthropic_environment', version: 1 },
      );
    });
    assert.deepEqual(sent.map(({ step, apiKey, baseUrl }) => [step, apiKey, baseUrl]), [
      ['stored', 'sk-ant-stored-admin-key', 'https://provider.invalid'],
      ['environment', 'sk-ant-worker-secret', 'http://127.0.0.1:9/anthropic'],
    ]);

    // A lane that brings its own deployment credential runs as before, inside a standalone cell.
    const workersAi = recordingProvider('cloudflare-workers-ai', sent);
    sent.length = 0;
    await withStatelessModelAccess('cloudflare-workers-ai/probe-model', { env: undefined, runId: 'classifier', purpose: 'intent' },
      () => modelCall(workersAi, 'workers-ai'));
    assert.deepEqual(sent.map(({ step, apiKey }) => [step, apiKey]), [['workers-ai', undefined]]);
  });
});

test('standalone binds the coding worker to the installation\'s current keys in one read', async (t) => {
  await withEnv({ ...NO_DEPLOYMENT_KEYS, OPENAI_API_KEY: 'sk-openai-worker-secret' }, async () => {
    resetModelAccessForTests();
    invalidateProviderKeyCache();
    const settings = new SqliteSettingsStore(':memory:');
    const usage = new SqliteUsageStore(':memory:');
    t.after(() => { settings.close(); usage.close(); resetModelAccessForTests(); });
    configureModelAccessResolver(createInstallationModelAccessResolver({ settings: () => settings }));
    await rotateInstallationModelCredential('anthropic', { kind: 'save', apiKey: 'sk-ant-stored-admin-key' }, { env: undefined, settings, usage });
    const reads: string[][] = [];
    const counting = Object.create(settings) as SqliteSettingsStore;
    counting.getSettings = async (keys) => { reads.push([...keys]); return settings.getSettings(keys); };
    const sent: SentRequest[] = [];
    const anthropic = recordingProvider('anthropic', sent);
    const openai = recordingProvider('openai', sent);
    const workersAi = recordingProvider('cloudflare-workers-ai', sent);
    const interceptor = createModelAccessInterceptor({
      lookup: (context) => lookupAttemptModelAccess(context, async () => undefined),
      installationGrants: (env, runId) => installationModelAccessGrants(env, runId, counting),
    });
    await interceptor(AGENT_OPERATION, { instanceId: 'codingworker_x', submissionId: 'sub_x', agentName: 'chickpea-coding-worker-v1' },
      async () => {
        await modelCall(anthropic, 'anthropic');
        await modelCall(openai, 'openai');
        await modelCall(workersAi, 'workers-ai');
      });
    assert.equal(reads.length, 1, 'the installation-wide grants come from one settings read');
    assert.deepEqual(sent.map(({ step, apiKey }) => [step, apiKey]), [
      ['anthropic', 'sk-ant-stored-admin-key'],
      ['openai', 'sk-openai-worker-secret'],
      ['workers-ai', undefined],
    ]);
  });
});

function hostedWorkerBinding(
  installationId: string,
  modelCredential?: CodingWorkerBindingV2['modelCredential'],
): CodingWorkerBindingV2 {
  return {
    schemaVersion: 2,
    workspaceId: 'T1:C1:1788000000.000100',
    agentId: 'agent_lookup',
    codingModel: { model: 'anthropic/claude-haiku-4-5', runtimeModel: 'anthropic/claude-haiku-4-5' },
    repositories: [],
    installation: { version: 1, installationId },
    ...(modelCredential ? { modelCredential } : {}),
  };
}

test('an installation\'s coding worker binds the credential its coordinator froze, and fails closed without it', async (t) => {
  const { envA, envB, grant, rotate } = await withEnv(NO_DEPLOYMENT_KEYS, () => twoInstallations(t));
  await withEnv(NO_DEPLOYMENT_KEYS, async () => {
    const frozen = await grant(envA, 'freeze');
    const binding = hostedWorkerBinding('inst_a', {
      credentialRefId: frozen.credentialRefId, version: frozen.credentialVersion, providerId: 'anthropic',
    });
    const instanceId = codingWorkerInstanceId(binding);
    assert.match(instanceId, /^i1~inst_a~codingworker_[a-f0-9]{40}$/, 'the worker is named under its installation');
    const staged = new Map<string, CodingWorkerBinding>([[instanceId, binding]]);
    const lookup = (context: FlueExecutionContext, env: PlatformEnv | undefined) =>
      lookupAttemptModelAccess(context, async () => env, async (id) => staged.get(id),
        async () => ({ runId: 'sub_coordinator', agentId: 'agent_lookup' }));
    const worker = (id: string) => ({ instanceId: id, submissionId: `sub_${id}`, agentName: 'chickpea-coding-worker-v1' });

    const earlier = hostedWorkerBinding('inst_a');
    earlier.codingModel = { model: 'openai/gpt-5.4', runtimeModel: 'openai-subscription/gpt-5.4' };
    const oldId = codingWorkerInstanceId(earlier);
    staged.set(oldId, earlier);
    await rejectsRetiredAttempt(() => lookup(worker(oldId), envA));

    const access = await lookup(worker(instanceId), envA);
    assert.equal(access.runKind, undefined, 'its coordinator posts the run\'s fees; a worker posts none');
    assert.deepEqual('grant' in access && access.grant, {
      installationId: 'inst_a', providerId: 'anthropic', credentialRefId: frozen.credentialRefId,
      credentialVersion: frozen.credentialVersion, runId: 'sub_coordinator', fundingSource: 'customer',
    });

    const sent: SentRequest[] = [];
    const anthropic = recordingProvider('anthropic', sent);
    const interceptor = createModelAccessInterceptor({
      lookup: (context) => lookup(context, envA),
      installationGrants: async () => { throw new Error('an installation of many reads no live grants'); },
    });
    await interceptor(AGENT_OPERATION, worker(instanceId), () => modelCall(anthropic, 'worker'));
    assert.deepEqual(sent.map(({ step, apiKey }) => [step, apiKey]), [['worker', KEY_A1]]);

    // Nothing staged, a standalone binding, or a binding staged for another worker: no access at all.
    const unstaged = codingWorkerInstanceId(hostedWorkerBinding('inst_a'));
    await assert.rejects(lookup(worker(unstaged), envA),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing');
    const standaloneBinding: CodingWorkerBinding = { ...binding, schemaVersion: 1 } as never;
    delete (standaloneBinding as Partial<CodingWorkerBindingV2>).installation;
    delete (standaloneBinding as Partial<CodingWorkerBindingV2>).modelCredential;
    const standaloneId = codingWorkerInstanceId(standaloneBinding);
    staged.set(standaloneId, standaloneBinding);
    await assert.rejects(lookup(worker(standaloneId), envA),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing');
    staged.set(unstaged, binding);
    await assert.rejects(lookup(worker(unstaged), envA),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing');
    // Installation B's agent object never runs installation A's worker.
    await assert.rejects(lookup(worker(instanceId), envB), InstallationContextError);
    // A worker named under B carrying A's binding is refused before anything resolves.
    const foreign = `i1~inst_b~${instanceId.split('~')[2]}`;
    staged.set(foreign, binding);
    await assert.rejects(lookup(worker(foreign), envB),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing');

    // A rotated key is another version: the frozen grant no longer resolves.
    await rotate(envA, 'anthropic', { kind: 'save', apiKey: KEY_A2 });
    sent.length = 0;
    await assert.rejects(
      interceptor(AGENT_OPERATION, { ...worker(instanceId), submissionId: 'sub_rotated' }, () => modelCall(anthropic, 'rotated')),
      ModelCredentialRevisionError,
    );
    assert.deepEqual(sent, [], 'no request left the process');

    // Standalone keeps today's live read for its workers.
    assert.deepEqual(
      await lookup(worker('codingworker_standalone'), undefined),
      { env: undefined, runId: 'sub_coordinator', agentId: 'agent_lookup' },
    );
  });
});

test('a coding worker\'s attempt and grant name the run that delegated its task, staged for its own submission', async (t) => {
  const { envA, grant } = await withEnv(NO_DEPLOYMENT_KEYS, () => twoInstallations(t));
  await withEnv(NO_DEPLOYMENT_KEYS, async () => {
    const frozen = await grant(envA, 'freeze');
    const binding = hostedWorkerBinding('inst_a', {
      credentialRefId: frozen.credentialRefId, version: frozen.credentialVersion, providerId: 'anthropic',
    });
    const instanceId = codingWorkerInstanceId(binding);
    // One worker serves tasks from several runs; each task's submission names its own.
    const runs = new Map([
      ['sub_ik_task_1', { runId: 'sub_coordinator_1', agentId: 'agent_lookup' }],
      ['sub_ik_task_2', { runId: 'sub_coordinator_2', agentId: 'agent_lookup' }],
    ]);
    const lookup = (instance: string, submissionId: string, env: PlatformEnv | undefined) => lookupAttemptModelAccess(
      { instanceId: instance, submissionId, agentName: 'chickpea-coding-worker-v1' },
      async () => env,
      async (id) => (id === instanceId ? binding : undefined),
      async (id) => runs.get(id),
    );

    for (const [submissionId, { runId }] of runs) {
      const access = await lookup(instanceId, submissionId, envA);
      assert.equal(access.runId, runId);
      assert.equal('grant' in access && access.grant.runId, runId);
    }
    // A submission Flue re-drives across a deploy has no staged run: its binding still
    // decides the key, and it runs under its own submission with one warning.
    const warn = t.mock.method(console, 'warn', () => undefined);
    const redriven = await lookup(instanceId, 'sub_ik_task_3', envA);
    assert.equal(redriven.runId, 'sub_ik_task_3');
    assert.deepEqual('grant' in redriven && [redriven.grant.runId, redriven.grant.credentialRefId],
      ['sub_ik_task_3', frozen.credentialRefId]);
    assert.deepEqual(warn.mock.calls.map((call) => call.arguments),
      [['[chickpea] coding worker submission has no staged run', { submissionId: 'sub_ik_task_3', instanceId }]]);
    // Without its binding the same submission still fails closed, and the binding check comes first.
    await assert.rejects(lookup(`${instanceId}0`, 'sub_ik_task_3', envA),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing');
    assert.equal(warn.mock.calls.length, 1);
    warn.mock.restore();

    // Standalone runs under the staged run, or under its own submission when none was staged.
    assert.deepEqual(
      await lookup('codingworker_x', 'sub_ik_task_1', undefined),
      { env: undefined, runId: 'sub_coordinator_1', agentId: 'agent_lookup' },
    );
    assert.deepEqual(await lookup('codingworker_x', 'sub_ik_task_3', undefined), { env: undefined });
  });
});

test('a coding worker\'s request is recorded under the run that delegated it, not the worker\'s submission', async (t) => {
  const { envA, grant, usage } = await withEnv(NO_DEPLOYMENT_KEYS, () => twoInstallations(t));
  await withEnv(NO_DEPLOYMENT_KEYS, async () => {
    const frozen = await grant(envA, 'freeze');
    const binding = hostedWorkerBinding('inst_a', {
      credentialRefId: frozen.credentialRefId, version: frozen.credentialVersion, providerId: 'anthropic',
    });
    const instanceId = codingWorkerInstanceId(binding);
    const recorded: string[] = [];
    configureModelRequestRecorder(async (record) => {
      recorded.push(record.requestId);
      return usage.recordModelRequest(record);
    });
    const sent: SentRequest[] = [];
    const anthropic = recordingProvider('anthropic', sent);
    const interceptor = createModelAccessInterceptor({
      lookup: (context) => lookupAttemptModelAccess(
        context,
        async () => envA,
        async (id) => (id === instanceId ? binding : undefined),
        async (id) => (id === 'sub_ik_task' ? { runId: 'sub_coordinator', agentId: 'agent_lookup' } : undefined),
      ),
      installationGrants: async () => { throw new Error('an installation of many reads no live grants'); },
    });

    await interceptor(AGENT_OPERATION, { instanceId, submissionId: 'sub_ik_task', agentName: 'chickpea-coding-worker-v1' },
      () => modelCall(anthropic, 'worker'));

    assert.deepEqual(sent.map(({ step, apiKey }) => [step, apiKey]), [['worker', KEY_A1]]);
    assert.equal(recorded.length, 1);
    const record = await usage.getModelRequest(recorded[0]!);
    assert.deepEqual(
      [record?.installationId, record?.runId, record?.agentId, record?.purpose],
      ['inst_a', 'sub_coordinator', 'agent_lookup', 'reply'],
    );
  });
});

test('routine intent is refused on a deployment serving many installations, with nothing sent; unbound standalone refuses too', async (t) => {
  const { envA, grant } = await withEnv(NO_DEPLOYMENT_KEYS, () => twoInstallations(t));
  const savedGrant = await withEnv(NO_DEPLOYMENT_KEYS, () => grant(envA, 'sub_intent'));
  // A deployment key is present too: the refusal comes first, by name.
  await withEnv({ ...NO_DEPLOYMENT_KEYS, ANTHROPIC_API_KEY: 'sk-ant-deployment-key' }, async () => {
    const sent: SentRequest[] = [];
    const anthropic = recordingProvider('anthropic', sent);
    const interceptor = createModelAccessInterceptor({
      lookup: (context) => lookupAttemptModelAccess(context, async () => envA),
      installationGrants: async () => [savedGrant],
    });
    const intent = { instanceId: 'i1~inst_a~routineintent_x', submissionId: 'sub_intent', agentName: 'chickpea-routine-intent-v2' };
    await assert.rejects(
      interceptor(AGENT_OPERATION, intent, () => modelCall(anthropic, 'intent')),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'provider_not_offered' &&
        /Routine intent is not offered/.test(error.message),
    );
    // A caller that passes no env still gets the deployment's own tenancy.
    await withEnv({ CHICKPEA_TENANCY: 'installation' }, () => assert.rejects(
      lookupAttemptModelAccess(intent, async () => undefined),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'provider_not_offered',
    ));
    assert.deepEqual(sent, [], 'no request left the process');

    await assert.rejects(lookupAttemptModelAccess({ ...intent, instanceId: 'routineintent_x' }, async () => undefined),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing');
  });
});

test('a published-only Slack model reloads at both the cold runner and the cold Agent', async t => {
  const { resetEngineModelsForTests, engineModel } = await import('../src/model-catalog/engines.ts');
  const { loadModelCatalog } = await import('../src/model-catalog/refresh.ts');
  const { engineSettings } = await import('../src/agents/engine-settings.ts');
  const { freezeRuntimePlanForTurn } = await import('../src/slack/run-turn.ts');
  const { buildTurnEnvelope } = await import('../src/slack/turn-envelope-builder.ts');
  const { routeAssignment } = await import('../src/config/model-routing.ts');
  const { enroll, routeForEnrollment, hostedPin, installHostedPin, workspaceIdentity, workspaceEnv, unusedEngineBinding } =
    await import('./fixtures/engine-binding.ts');
  t.after(closeNodeStateStores);
  t.after(resetEngineModelsForTests);
  await withEnv({ ...NO_DEPLOYMENT_KEYS, SLACK_STATE_DB_PATH: ':memory:' }, async () => {
    const config = getConfigStore(), settings = getSettingsStore();
    const base = assistantAssignment();
    const agent = await config.createAgent({ ...base.agent, model: hostedPin, creatorMembershipId: 'membership_1' });
    await workspaceIdentity(config, base.workspaceId);
    t.after(routeForEnrollment(agent.id, 'membership_1'));
    const env = { ...workspaceEnv, ENGINE: unusedEngineBinding, CHICKPEA_NATIVE_ENGINES: '[{"engine":"claude-code"}]' };
    await enroll(config, agent.id, hostedPin);
    await installHostedPin(settings);
    await loadModelCatalog(settings, env);
    const { modelCredential, ...admission } = base;
    const assignment = await routeAssignment({ ...admission, agent, model: hostedPin }, config, env);
    assert.equal(assignment.modelRoute?.harness, 'claude-code');
    const cold = () => {
      resetEngineModelsForTests();
      assert.equal(engineModel('claude-code', hostedPin, env), undefined);
    };
    cold();
    const { decision: { runtimePlan, instanceId } } = await freezeRuntimePlanForTurn({
      assignment, platformEnv: env, configStore: config, settingsStore: settings, memoryEpoch: Promise.resolve(1),
      turn: { workspaceId: 'T1', channelId: 'C1', eventId: 'E1', text: 'Hello', userId: 'U1', actorMembershipId: 'membership_1',
        messageTs: '1788000000.000200', threadTs: '1788000000.000100', source: 'app_mention', contextMode: 'thread' },
    });
    assert.equal(engineSettings(runtimePlan, 'claude-code', env).maxOutputTokens, 32000, 'runner');
    const turnJobId = 'turn_published_only';
    const turnEnvelope = await buildTurnEnvelope({ plan: runtimePlan, config, settings, env });
    assert.ok(turnEnvelope);
    rememberInProcessTurnInput(createSlackTurnInput({ turnJobId, instanceId, runtimePlan, turnEnvelope }));
    cold();
    const work = createWorkModelInvocationInterceptor({
      resolveTarget: async () => ({ generation: 'g1', turnJobId, instanceId }),
    });
    const context = attemptContext(instanceId);
    await work(AGENT_OPERATION, context, () => lookupAttemptModelAccess(context, async () => env));
    assert.equal(engineSettings(runtimePlan, 'claude-code', env).maxOutputTokens, 32000, 'Agent');
  });
});

test('a frozen Flue lookup survives edits and does not replace its frozen connection after reconnection', async t => {
  t.after(closeNodeStateStores);
  await withEnv({ ...NO_DEPLOYMENT_KEYS, SLACK_STATE_DB_PATH: ':memory:' }, async () => {
    const config = getConfigStore();
    const { enroll, useOfflineEngineLaneForTests, unusedEngineBinding, workspaceIdentity, workspaceEnv } = await import('./fixtures/engine-binding.ts');
    const ownerMembershipId = 'membership_1';
    const { id: agentId } = await config.createAgent({ ...assistantAssignment().agent, creatorMembershipId: ownerMembershipId });
    const engine = 'claude-code' as const;
    const env = { ...workspaceEnv, ENGINE: unusedEngineBinding, CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine }]) };
    await workspaceIdentity(config, 'T1');
  t.after((await import('./fixtures/engine-binding.ts')).fixtureKeyring());
    useOfflineEngineLaneForTests(env);
    t.after(() => useOfflineEngineLaneForTests(undefined));
    await enroll(config, agentId, assistantAssignment().model!);
    const { revision } = await config.getAgent(agentId);
    const { resolveModelRoute } = await import('../src/config/model-routing.ts');
    const route = await resolveModelRoute(assistantAssignment().model!, config, env);
    assert.ok(route);
    const plan = compiledPlan(undefined, revision, route);
    const instanceId = deriveRuntimePlanInstanceId(plan);
    const turnJobId = 'turn_frozen_engine';
    rememberInProcessTurnInput(createSlackTurnInput({ turnJobId, instanceId, runtimePlan: plan }));
    const context = attemptContext(instanceId);
    const work = createWorkModelInvocationInterceptor({
      resolveTarget: async () => ({ generation: 'g1', turnJobId, instanceId }),
    });
    const lookup = () => work(AGENT_OPERATION, context, () => lookupAttemptModelAccess(context, async () => env));
    assert.ok('engineModel' in await lookup());
    const { engineAccess } = await import('../src/agents/engine-route.ts');
    assert.doesNotThrow(() => engineAccess(env, {
      ...plan, imageCapability: { role: 'image', filled: true, acceptsImageInput: true },
    }, turnJobId));
    await config.updateAgent(agentId, {}, revision);
    assert.ok('engineModel' in await lookup());
    await (await import('./helpers/funded-schedule.ts')).clearFunding(config, agentId);
    assert.equal(await resolveModelRoute(plan.model, config, env, route), undefined);
    await enroll(config, agentId, assistantAssignment().model!);
    assert.equal(await resolveModelRoute(plan.model, config, env, route), undefined);
  });
});

test('an earlier ChatGPT turn ends unavailable even with a current key', async t => {
  t.after(closeNodeStateStores);
  await withEnv({ ...NO_DEPLOYMENT_KEYS, OPENAI_API_KEY: 'fixture', SLACK_STATE_DB_PATH: ':memory:' }, async () => {
    const plan = compiledPlan(undefined, undefined, undefined, true);
    const instanceId = deriveRuntimePlanInstanceId(plan);
    const turnJobId = 'turn_retired';
    rememberInProcessTurnInput(createSlackTurnInput({ turnJobId, instanceId, runtimePlan: plan }));
    const context = attemptContext(instanceId);
    const work = createWorkModelInvocationInterceptor({
      resolveTarget: async () => ({ generation: 'g1', turnJobId, instanceId }),
    });
    await rejectsRetiredAttempt(() => work(AGENT_OPERATION, context, () => lookupAttemptModelAccess(context, async () => undefined)));
  });
});

test('the Slack lookup binds the plan staged for the attempt\'s TurnJob, and never falls back without it', async t => {
  t.after(closeNodeStateStores);
  await withEnv({ ...NO_DEPLOYMENT_KEYS, ANTHROPIC_API_KEY: 'sk-ant-worker-secret', SLACK_STATE_DB_PATH: ':memory:' }, async () => {
    const plan = compiledPlan();
    const instanceId = deriveRuntimePlanInstanceId(plan);
    rememberInProcessTurnInput(createSlackTurnInput({ turnJobId: 'turn_lookup', instanceId, runtimePlan: plan }));
    const lookupWithin = (turnJobId: string, submissionId: string) => {
      const context = { instanceId, submissionId, agentName: 'chickpea-slack-v2' };
      const work = createWorkModelInvocationInterceptor({
        resolveTarget: async () => ({ generation: 'g1', turnJobId, instanceId, submissionId }),
      });
      return work(AGENT_OPERATION, context, () => lookupAttemptModelAccess(context, async () => undefined));
    };
    const attempt = await lookupWithin('turn_lookup', 'sub_lookup');
    assert.deepEqual('grant' in attempt && attempt.grant, {
      installationId: 'installation_oss', providerId: 'anthropic', credentialRefId: 'cred_anthropic_environment',
      credentialVersion: 1, runId: 'sub_lookup', fundingSource: 'customer',
    });
    assert.equal(JSON.stringify(plan).includes('sk-ant-worker-secret'), false, 'the plan freezes a reference, never the key');
    assert.equal(attempt.runKind, 'interactive', 'a Slack turn is a reply run a person asked for');

    // The very same staged attempt must no longer bind its frozen key after enrollment.
    const config = getConfigStore();
    await config.createAgent({ ...assistantAssignment().agent, creatorMembershipId: 'membership_1' });
    await (await import('./fixtures/engine-binding.ts')).enroll(config, plan.agentId);
    const denied = async () => {
      const attempt = await lookupWithin('turn_lookup', 'sub_lookup');
      assert.ok('grant' in attempt);
      await assert.rejects(withModelAccess(attempt.grant, undefined, 'reply', async () => assert.fail('sent')), RuntimeModelReadinessError);
    };
    await denied();
    await config.updateAgent(plan.agentId, {}, undefined);
    await denied();

    // A thread instance's TurnJob with no staged plan: the lookup broke, so the attempt fails closed.
    await assert.rejects(lookupWithin('turn_never_staged', 'sub_other'),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing');
  });
});

test('the routine lookup binds the running occurrence\'s frozen plan, owned by the attempt\'s installation', async t => {
  t.after(closeNodeStateStores);
  await withEnv({ ...NO_DEPLOYMENT_KEYS, SLACK_STATE_DB_PATH: ':memory:' }, async () => {
    const store = getRoutineStore();
    const now = Date.now();
    // One routine per occurrence: a routine runs one occurrence at a time.
    const dispatch = async (suffix: string, instanceId: string, plan: RuntimePlanV2) => {
      const routine = await store.save({
        actorId: 'U_MEMBER', actorClass: 'member', workspaceId: 'T12345678', channelId: 'C12345678',
        idempotencyKey: `routine:lookup:save:${suffix}`,
        draft: {
          action: 'create', routineId: `routine_lookup_${suffix}`, nextRunAt: now + 3_600_000, projectedDailyStarts: 1,
          reservations: [{ windowStart: now + 3_600_000, count: 1 }],
          definition: {
            name: `Lookup ${suffix}`, description: 'Bind model access.', taskText: 'Summarize the channel.',
            triggerKind: 'schedule', scheduleInput: 'Every day at 9am',
            scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 9 * * *' }),
            timezone: 'America/Los_Angeles', outputPolicy: 'post', authorityMode: 'live_channel_v1',
          },
        },
      });
      const run = await store.createOccurrence({
        runId: `rrun_lookup_${suffix}`, idempotencyKey: `routine:lookup:${suffix}`, routineId: routine.id,
        routineVersion: routine.version, scheduledFor: now, triggerSource: 'run_now',
        requestedBy: 'U_MEMBER', queuedAt: now, deadlineAt: now + 900_000,
      });
      const admission = await store.startAdmissionAttempt({
        occurrenceId: run.id, owner: 'heartbeat', leaseUntil: now + 120_000, invokeStartedAt: now + 1,
      });
      assert.equal(await store.prepareAgentDispatch({
        occurrenceId: run.id, attempt: admission.attempt, startedAt: now + 2,
        envelope: {
          schemaVersion: 1, attemptId: admission.attemptId, instanceId, idempotencyKey: admission.attemptId,
          message: 'Run the saved task.', initialData: { runtimePlan: plan, requestedModel: plan.model },
        },
        resolvedAccessHash: 'a'.repeat(64), resolvedAgentId: 'agent_lookup',
        resolvedAuthorityReceiptId: 'receipt_lookup', resolvedRunsAsMembershipId: 'membership_owner',
        model: plan.model, traceId: `trace_${suffix}`,
      }), 'started');
    };
    const routineContext = (instanceId: string) =>
      ({ instanceId, submissionId: 'sub_routine', agentName: 'chickpea-routine-execution-v2' });

    await dispatch('retired', 'routineagent_retired', compiledPlan(undefined, undefined, undefined, true));
    await rejectsRetiredAttempt(() => lookupAttemptModelAccess(routineContext('routineagent_retired'), async () => undefined));

    // Standalone: the plan's frozen credential.
    await dispatch('s', 'routineagent_standalone', compiledPlan());
    const standalone = await lookupAttemptModelAccess(routineContext('routineagent_standalone'), async () => undefined);
    assert.deepEqual('grant' in standalone && standalone.grant, {
      installationId: 'installation_oss', providerId: 'anthropic', credentialRefId: 'cred_anthropic_environment',
      credentialVersion: 1, runId: 'sub_routine', fundingSource: 'customer',
    });

    // A deployment serving many: the plan, its instance and the attempt's env name one installation.
    const envA = scopeInstallationEnv(HOSTED as Record<string, unknown>, { installationId: 'inst_a' });
    const envB = scopeInstallationEnv(HOSTED as Record<string, unknown>, { installationId: 'inst_b' });
    const hostedInstance = scopedObjectName({ installationId: 'inst_a' }, 'routineagent_hosted');
    await dispatch('hosted', hostedInstance, compiledPlan(envA));
    const hosted = await lookupAttemptModelAccess(routineContext(hostedInstance), async () => envA);
    assert.equal('grant' in hosted && hosted.grant.installationId, 'inst_a');
    assert.equal(hosted.runKind, 'scheduled');
    await assert.rejects(lookupAttemptModelAccess(routineContext(hostedInstance), async () => envB),
      /belongs to another installation/);
    await dispatch('unowned', scopedObjectName({ installationId: 'inst_a' }, 'routineagent_unowned'), compiledPlan());
    await assert.rejects(
      lookupAttemptModelAccess(routineContext(scopedObjectName({ installationId: 'inst_a' }, 'routineagent_unowned')), async () => envA),
      /another installation/, 'a plan with no installation never runs under one');

    const config = getConfigStore();
    await config.createAgent({ ...assistantAssignment().agent, creatorMembershipId: 'membership_1' });
    await (await import('./fixtures/engine-binding.ts')).enroll(config, 'agent_lookup');
    const scheduled = async () => {
      const attempt = await lookupAttemptModelAccess(routineContext('routineagent_standalone'), async () => undefined);
      assert.ok('grant' in attempt);
      return withModelAccess(attempt.grant, undefined, 'reply', async () => assert.fail('sent'));
    };
    await assert.rejects(scheduled(), RuntimeModelReadinessError);
    await config.updateAgent('agent_lookup', {}, undefined);
    await assert.rejects(scheduled(), RuntimeModelReadinessError);

    // No running occurrence names the instance: the attempt fails closed, never falls back.
    await assert.rejects(lookupAttemptModelAccess(routineContext('routineagent_unknown'), async () => undefined),
      (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing');
    // The coding worker has no persisted run here; only it reaches the standalone fallback.
    assert.deepEqual(
      await lookupAttemptModelAccess({ instanceId: 'codingworker_x', submissionId: 'sub', agentName: 'chickpea-coding-worker-v1' },
        async () => undefined),
      { env: undefined },
    );
  });
});

/** A test run of the lookup's Agent, as admission compiles it for a member's DM. */
function testRunPlan(env?: PlatformEnv, retired = false): RuntimePlanV2 {
  const installation = installationOwnershipOf(env);
  return compileTestRunPlan({
    assignment: retired ? retiredAssignment() : assistantAssignment(),
    runtimeModel: retired ? 'openai-subscription/gpt-5.4-mini' : 'anthropic/claude-haiku-4-5',
    imageCapability: { role: 'image', filled: false, acceptsImageInput: false }, sandboxUnavailableFallback: false,
    websiteLogins: [], webSearch: false, connections: [],
  }, {
    workspaceId: 'T1', actorMembershipId: 'membership_1', testRunId: 'testrun_lookup',
    coordinateToken: 'abcdefghijklmnopqrst234567', ...(installation ? { installation } : {}),
    instructions: 'Answer.', memoryEpoch: 1,
  });
}

test('a test run binds model access only through its live run row, and never gets the default bare access', async () => {
  await withEnv({ ...NO_DEPLOYMENT_KEYS, SLACK_STATE_DB_PATH: ':memory:' }, async () => {
    const store = getSlackStateStore();
    const plan = testRunPlan();
    const instanceId = deriveRuntimePlanInstanceId(plan);
    const testRun = (submissionId: string | undefined, instance = instanceId): FlueExecutionContext =>
      ({ instanceId: instance, ...(submissionId ? { submissionId } : {}), agentName: 'chickpea-test-turn-v1' });
    const scopeMissing = (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing';

    // The default branch gives an agent it does not know bare access; a test run with no row gets none.
    assert.deepEqual(await lookupAttemptModelAccess({ ...testRun('sub_test'), agentName: 'chickpea-unknown-v1' },
      async () => undefined), { env: undefined });
    assert.equal(store.bindTestRunModelAccess, undefined, 'no state store serves test runs yet');
    await assert.rejects(lookupAttemptModelAccess(testRun('sub_test'), async () => undefined), scopeMissing);

    const asked: Array<[string, string]> = [];
    let row: { runtimePlan: unknown } | undefined = { runtimePlan: JSON.parse(JSON.stringify(plan)) };
    store.bindTestRunModelAccess = async (instance, submission) => {
      asked.push([instance, submission]);
      return row;
    };
    try {
      // A live row: the plan's frozen credential, with the submission as the run every request and fee carries.
      const attempt = await lookupAttemptModelAccess(testRun('sub_test'), async () => undefined);
      assert.deepEqual('grant' in attempt && attempt.grant, {
        installationId: 'installation_oss', providerId: 'anthropic', credentialRefId: 'cred_anthropic_environment',
        credentialVersion: 1, runId: 'sub_test', fundingSource: 'customer',
      });
      assert.equal(attempt.runKind, 'interactive', 'a test run is a reply its caller asked for');
      assert.deepEqual(asked, [[instanceId, 'sub_test']], 'the store binds the attempt\'s own submission');

      const retired = testRunPlan(undefined, true);
      row = { runtimePlan: retired };
      await rejectsRetiredAttempt(() => lookupAttemptModelAccess(testRun('sub_old', deriveRuntimePlanInstanceId(retired)), async () => undefined));

      // Settled, expired or bound to another submission: the store answers none, and the attempt fails closed.
      row = undefined;
      await assert.rejects(lookupAttemptModelAccess(testRun('sub_test'), async () => undefined), scopeMissing);
      // A row whose plan names another instance, or a Slack turn's plan.
      row = { runtimePlan: plan };
      await assert.rejects(lookupAttemptModelAccess(testRun('sub_test', `agent_${'f'.repeat(40)}`), async () => undefined), scopeMissing);
      const slack = compiledPlan();
      row = { runtimePlan: slack };
      await assert.rejects(lookupAttemptModelAccess(testRun('sub_test', deriveRuntimePlanInstanceId(slack)), async () => undefined), scopeMissing);
      // No submission to bind.
      row = { runtimePlan: plan };
      await assert.rejects(lookupAttemptModelAccess(testRun(undefined), async () => undefined), scopeMissing);

      // A deployment serving many: the plan, its instance and the attempt's env name one installation.
      const envA = scopeInstallationEnv(HOSTED as Record<string, unknown>, { installationId: 'inst_a' });
      const envB = scopeInstallationEnv(HOSTED as Record<string, unknown>, { installationId: 'inst_b' });
      const hosted = testRunPlan(envA);
      row = { runtimePlan: hosted };
      const hostedAttempt = await lookupAttemptModelAccess(testRun('sub_hosted', deriveRuntimePlanInstanceId(hosted)), async () => envA);
      assert.equal('grant' in hostedAttempt && hostedAttempt.grant.installationId, 'inst_a');
      await assert.rejects(lookupAttemptModelAccess(testRun('sub_hosted', deriveRuntimePlanInstanceId(hosted)), async () => envB),
        /another installation/);
    } finally {
      delete store.bindTestRunModelAccess;
    }
  });
});

test('a test run reaches its own case through the state store\'s binding: the first submission only, and only while the run is live', async () => {
  await withEnv({ ...NO_DEPLOYMENT_KEYS, SLACK_STATE_DB_PATH: ':memory:' }, async () => {
    const installation = hostedInstallation('inst_a', {});
    const request = startRequest(installation, { at: Date.now() });
    const instanceId = deriveRuntimePlanInstanceId(parseRuntimePlanV2(request.initialData.runtimePlan));
    installation.stores.testRuns.admit({
      ...request.run, instanceId, planJson: JSON.stringify(request.initialData.runtimePlan),
    }, Date.now());
    const store = getSlackStateStore();
    // As the state store's RPC answers: the plan, or nothing.
    store.bindTestRunModelAccess = async (instance, submission) => {
      const bound = installation.stores.testRuns.bindModelAccess(instance, submission);
      return bound && 'runtimePlan' in bound ? { runtimePlan: bound.runtimePlan } : undefined;
    };
    const attempt = (submissionId: string, agentName = 'chickpea-test-turn-v1'): FlueExecutionContext =>
      ({ instanceId, submissionId, agentName });
    const scopeMissing = (error: unknown) => error instanceof ModelAccessError && error.code === 'scope_missing';
    try {
      const granted = await lookupAttemptModelAccess(attempt('sub_first'), async () => installation.env);
      assert.ok('grant' in granted && granted.grant, 'the test agent\'s case, never the default branch\'s bare access');
      assert.deepEqual([granted.runId, granted.runKind], ['sub_first', 'interactive']);
      assert.equal(installation.stores.testRuns.get(request.run.testRunId)?.submissionId, 'sub_first');
      await assert.rejects(lookupAttemptModelAccess(attempt('sub_second'), async () => installation.env), scopeMissing,
        'another submission of the same instance');
      // Another agent naming the instance gets nothing of the run.
      assert.deepEqual(await lookupAttemptModelAccess(attempt('sub_first', 'chickpea-unknown-v1'), async () => installation.env),
        { env: installation.env });
      installation.stores.testRuns.settle(request.run.testRunId, {
        status: 'failed', failure: 'deadline',
        terminal: new TestRunUsageRecorder(installation.stores.usage.getOperation(request.run.usage.operationId)!.operation)
          .interrupted(Date.now(), 'sub_first'),
      });
      await assert.rejects(lookupAttemptModelAccess(attempt('sub_first'), async () => installation.env), scopeMissing,
        'no new attempt gets model access once the run settles');
    } finally {
      delete store.bindTestRunModelAccess;
    }
  });
});

test('a provider error that echoes the injected key never records it', async (t) => {
  resetModelAccessForTests();
  t.after(resetModelAccessForTests);
  const sent: SentRequest[] = [];
  const model = recordingProvider('anthropic', sent, (options) =>
    assistant('anthropic', 'error', `401 invalid x-api-key: ${options?.apiKey}`));
  configureModelAccessResolver({ resolve: async () => ({ apiKey: KEY_A1 }) });
  const grant: ModelAccessGrant = {
    installationId: 'installation_oss', providerId: 'anthropic', credentialRefId: 'cred_anthropic',
    credentialVersion: 1, runId: 'run', fundingSource: 'customer',
  };
  const events: string[] = [];
  const result = await withModelAccess(grant, undefined, 'reply', async () => {
    const stream = registeredPiProvider('anthropic')!.streamSimple(model, normalizeContext({ messages: [] }), {});
    for await (const event of stream) events.push(JSON.stringify(event));
    return stream.result();
  });
  assert.equal(sent[0]?.apiKey, KEY_A1, 'the request itself carried the key');
  assert.equal(result.errorMessage, '401 invalid x-api-key: [redacted]');
  assert.equal(events.some((event) => event.includes(KEY_A1)), false);
});

test('only the pinned engine model can serve any purpose, including attachment analysis', async () => {
  const { modelAccessRequest, withModelRequestPurpose, currentModelRequestPurpose } =
    await import('../src/config/model-access.ts');
  const { createSlackAttachmentAnalysis } = await import('../src/slack/attachment-context.ts');
  const { MODEL_REQUEST_PURPOSES } = await import('../src/usage/model-requests.ts');
  const engineModel = 'claude-code/probe-model';
  const interceptor = createModelAccessInterceptor({
    lookup: async () => ({ env: undefined, engineModel, agentId: 'sprout' }),
    installationGrants: async () => assert.fail('no grant on an engine turn'),
  });
  await interceptor(AGENT_OPERATION, attemptContext('engine'), async () => {
    const model = { provider: 'claude-code', id: 'probe-model' } as Model<'anthropic-messages'>;
    for (const purpose of MODEL_REQUEST_PURPOSES) {
      await withModelRequestPurpose(purpose, async () => {
        for (const provider of ['cloudflare-workers-ai', 'anthropic']) {
          assert.throws(() => modelAccessRequest(provider, { ...model, provider }, undefined),
            { code: 'provider_mismatch' });
        }
        assert.throws(() => modelAccessRequest(model.provider, { ...model, id: 'other' }, undefined),
          { code: 'provider_mismatch' });
      });
    }
    const result = await createSlackAttachmentAnalysis({
      intake: { kind: 'ready', request: 'Read this.', count: 1, fileIds: ['F1'] },
      model: engineModel, gateway: {} as never,
      normalize: async () => ({
        attachments: [{ kind: 'text', ordinal: 1, fileId: 'F1', filename: 'order.txt', text: 'order',
          label: 'Attachment 1', representation: 'text_original', contentType: 'text/plain' }],
        failures: [], totalBytes: 5, totalCharacters: 5,
      }),
      async prompt(_, options) {
        assert.deepEqual([currentModelRequestPurpose(), options.model, options.tools], ['attachment', engineModel, []]);
        modelAccessRequest(model.provider, model, undefined);
        return { text: 'One order.' };
      },
    });
    assert.equal(result.successCount, 1);
  });
});

test('switching to subscription between tool results preserves only the running key attempt', async t => {
  resetModelAccessForTests();
  closeNodeStateStores();
  t.after(resetModelAccessForTests);
  t.after(closeNodeStateStores);
  await withEnv({ ...NO_DEPLOYMENT_KEYS, TAG_DB_PATH: ':memory:', SLACK_STATE_DB_PATH: ':memory:',
    ANTHROPIC_API_KEY: 'environment' }, async () => {
    const config = getConfigStore();
    const { db } = config as unknown as import('../src/config/store.ts').ConfigStoreLogic;
    const { SettingsStoreLogic } = await import('../src/config/settings-store.ts');
    const settings = new SettingsStoreLogic(db);
    const { resolveModelRoute } = await import('../src/config/model-routing.ts');
    const route = await resolveModelRoute('anthropic/claude-sonnet-4-6', config);
    const grant = await installationModelAccessGrant('anthropic', undefined, 'running');
    assert.ok(grant && route);
    configureModelAccessResolver(createInstallationModelAccessResolver());
    const sent: SentRequest[] = [];
    const model = recordingProvider('anthropic', sent);
    const attempt = createModelAccessInterceptor({
      lookup: async () => ({ grant, modelRoute: route, env: undefined }),
      installationGrants: async () => [],
    });
    await attempt(AGENT_OPERATION, attemptContext('agent_active'), async () => {
      await modelCall(model, 'first');
      settings.setSetting('provider.anthropic.authMethod', 'subscription');
      await modelCall(model, 'second');
    });
    assert.equal(await installationModelAccessGrant('anthropic', undefined, 'new'), undefined);
    assert.deepEqual(sent.map(r => r.apiKey), ['environment', 'environment']);
  });
});
