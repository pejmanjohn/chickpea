import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  configureInstallationAdmission, workspaceSubscriptionEnrollmentConfigured as configured, configureWorkspaceSubscriptionEnrollment as configure, engineEnrolled,
  engineEnrollment, enginesConfigured, resetInstallationAdmissionForTests, workspaceSubscriptionEnabled as enabled,
} from '../src/config/installation-admission.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import {
  freezeToolSelections, installedEngines, resolveModelRoute, routeFor, type ModelConnection, type Vendor,
} from '../src/config/model-routing.ts';
import { frozenSubscription, unusedEngineBinding } from './fixtures/engine-binding.ts';
import { listRuntimeModelProviders } from '../src/config/providers.ts';
import { engineModels } from '../src/model-catalog/engines.ts';
import { hostedClaude } from './fixtures/hosted-claude.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';

const model = 'anthropic/claude-sonnet-4-6';
const claude = { engine: 'claude-code' } as const;
const codex = { engine: 'codex' } as const;
const bindings = { CHICKPEA_NATIVE_ENGINES: JSON.stringify([codex]), ENGINE: unusedEngineBinding };
const many = { ...bindings, CHICKPEA_TENANCY: 'installation' };
const scoped = (installationId: string) => scopeInstallationEnv(many, { installationId });
const a = scoped('a'), b = scoped('b');

function clock(t: TestContext) {
  const time = { now: 0 };
  resetInstallationAdmissionForTests({ now: () => time.now });
  t.after(() => resetInstallationAdmissionForTests());
  return time;
}

test('missing reader, unknown provider, unscoped or malformed tenancy and malformed answers fail closed', async t => {
  clock(t);
  assert.equal(await enabled(a, 'anthropic'), false);
  assert.deepEqual(engineEnrollment(a)?.routes, []);
  const read = t.mock.fn(async () => true);
  configure(read);
  for (const env of [undefined, {}, bindings, many, { CHICKPEA_TENANCY: 'invalid' }]) {
    assert.equal(await enabled(env, 'anthropic'), false);
  }
  assert.equal(await enabled(a, 'other' as Vendor), false);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(engineEnrollment(many)?.routes, []);
  for (const value of [null, undefined, 'true', { enabled: true }, 1, new Boolean(true)]) {
    configure(async () => value as boolean);
    assert.equal(await enabled(a, 'anthropic'), false);
    assert.deepEqual(engineEnrollment(a)?.routes, []);
  }
  const failure = t.mock.fn(() => { throw new Error('offline'); });
  configure(failure);
  assert.equal(await enabled(a, 'openai'), false);
  assert.equal(await enabled(a, 'openai'), false);
  assert.equal(failure.mock.callCount(), 1);
});

test('the enrollment probe and rate-limited warning reveal no installation or reader details', async t => {
  const time = clock(t);
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(configured(), false);
  configure(async () => false);
  assert.equal(configured(), true);
  assert.equal(await enabled(a, 'openai'), false);
  assert.equal(warn.mock.callCount(), 0);
  configure(() => { throw new Error('private'); });
  assert.equal(await enabled(a, 'anthropic'), false);
  time.now = 59_999;
  configure(async () => { throw new Error('private'); });
  assert.equal(await enabled(b, 'openai'), false);
  const message = JSON.stringify({ component: 'installation_admission', event: 'workspace_subscription_enrollment_unavailable' });
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[message]]);
  time.now++;
  configure(async () => 'invalid' as unknown as boolean);
  assert.equal(await enabled(a, 'openai'), false);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[message], [message]]);
  configure(undefined);
  assert.equal(configured(), false);
});

test('a hung enrollment read times out for all waiters and a late success cannot replace cached off', async t => {
  const time = clock(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warn = t.mock.method(console, 'warn', () => {});
  const gate = Promise.withResolvers<boolean>();
  const read = t.mock.fn(() => gate.promise);
  configure(read);
  const pending = [enabled(a, 'anthropic'), enabled(a, 'anthropic')];
  await Promise.resolve();
  assert.equal(read.mock.callCount(), 1);
  time.now = 3000;
  t.mock.timers.tick(3000);
  assert.deepEqual(await Promise.all(pending), [false, false]);
  assert.equal(warn.mock.callCount(), 1);
  gate.resolve(true);
  time.now += 4_999;
  assert.equal(await enabled(a, 'anthropic'), false);
  assert.equal(engineEnrolled(a, claude), false);
  assert.equal(read.mock.callCount(), 1);
  time.now++;
  assert.equal(await enabled(a, 'anthropic'), true);
  assert.equal(read.mock.callCount(), 2);
});

test('the 2049th pair evicts only the oldest fresh enrollment decision', async t => {
  clock(t);
  configure(async () => true);
  for (let index = 0; index < 1024; index++) {
    const env = scoped(String(index));
    assert.ok(await enabled(env, 'anthropic'));
    assert.ok(await enabled(env, 'openai'));
  }
  assert.ok(engineEnrolled(scoped('0'), claude));
  assert.ok(await enabled(a, 'anthropic'));
  assert.equal(engineEnrolled(scoped('0'), claude), false);
  assert.ok(engineEnrolled(scoped('0'), codex));
  assert.ok(engineEnrolled(a, claude));
});

test('concurrent scoped decisions expire at 30 seconds on all four synchronous paths', async t => {
  const time = clock(t);
  const calls: string[] = [];
  configure(async (id, provider) => {
    calls.push(id + '/' + provider);
    return (id === 'a' && provider === 'anthropic' || id === 'b' && provider === 'openai') && time.now < 30_000;
  });
  await withCloudflareUserAgent(async () => {
    assert.deepEqual(await Promise.all([enabled(a, 'anthropic'), enabled(scoped('a'), 'anthropic'),
      enabled(b, 'anthropic'), enabled(a, 'openai'), enabled(b, 'openai')]), [true, true, false, false, true]);
    const first = ['a/anthropic', 'b/anthropic', 'a/openai', 'b/openai'];
    assert.deepEqual(calls, first);
    time.now = 29_999;
    assert.equal(await enabled(a, 'anthropic'), true);
    assert.equal(await enabled(a, 'openai'), false);
    assert.deepEqual(calls, first);
    assert.deepEqual(installedEngines(a), [claude]);
    assert.deepEqual(installedEngines(b), [codex]);
    assert.deepEqual(installedEngines(scoped('c')), []);
    assert.equal(enginesConfigured(a), true);
    assert.equal(enginesConfigured(scoped('c')), false);
    assert.equal(engineEnrolled(b, claude), false);
    assert.equal(engineEnrolled(a, claude), true);
    assert.deepEqual(engineEnrollment(a)?.routes, [claude]);
    assert.deepEqual(engineEnrollment(b)?.routes, [codex]);
    assert.deepEqual(engineEnrollment(scoped('c'))?.routes, []);
    time.now++;
    assert.deepEqual(installedEngines(a), []);
    assert.equal(enginesConfigured(a), false);
    assert.equal(engineEnrolled(a, claude), false);
    assert.deepEqual(engineEnrollment(a)?.routes, []);
    assert.deepEqual(calls, first);
    assert.equal(await enabled(a, 'anthropic'), false);
    assert.equal(await enabled(a, 'openai'), false);
    assert.deepEqual(calls, [...first, 'a/anthropic', 'a/openai']);
  });
});

test('replacing a reader invalidates pending results and cached answers', async t => {
  clock(t);
  const gate = Promise.withResolvers<boolean>();
  configure(() => gate.promise);
  const pending = [enabled(a, 'anthropic'), enabled(a, 'anthropic')];
  await Promise.resolve();
  configure(async () => false);
  assert.equal(await enabled(a, 'anthropic'), false);
  gate.resolve(true);
  assert.deepEqual(await Promise.all(pending), [false, false]);
  assert.equal(engineEnrolled(a, claude), false);
  configure(async () => true);
  assert.equal(await enabled(a, 'anthropic'), true);
  configure(undefined);
  assert.equal(engineEnrolled(a, claude), false);
});

test('only the requested subscription warms enrollment, never a key, an unrelated selection or a failed read', async t => {
  clock(t);
  const calls: string[] = [];
  configure(async (id, provider) => { calls.push(id + '/' + provider); return id === 'a'; });
  const frozen = frozenSubscription('workspace', 'claude-code');
  frozen.connection!.installationId = 'a';
  const view: ModelConnection = { ...frozen.connection!, vendor: 'anthropic', revision: 'selection',
    method: 'subscription', accessRevision: 'access', state: 'active', usable: true };
  const config = { getModelConnection: async (vendor: Vendor) => ({ ...view, vendor }) };
  const key = { getModelConnection: async () => ({ ...view, method: 'api_key' as const, revision: null }) };
  await withCloudflareUserAgent(async () => {
    await freezeToolSelections(config, a);
    await assert.rejects(resolveModelRoute(model, { getModelConnection: async () => { throw new Error(); } }, a));
    const standard = await resolveModelRoute(model, key, a);
    assert.equal(standard?.payer, 'workspace-key');
    assert.equal(await resolveModelRoute(model, config, a, standard), undefined);
    assert.deepEqual(calls, []);
    assert.equal(await resolveModelRoute(model, config, a), undefined);
    assert.equal(await resolveModelRoute(model, config, b), undefined);
    assert.equal(await resolveModelRoute(model, key, scoped('c'), frozen), undefined);
    assert.deepEqual(calls, ['a/anthropic', 'b/anthropic']);
    assert.deepEqual(installedEngines(a), [claude]);
    assert.deepEqual(installedEngines(b), []);
    assert.equal(routeFor('anthropic', 'workspace-subscription', a)?.harness, 'claude-code');
    assert.equal(routeFor('openai', 'workspace-subscription', a), undefined);
    assert.equal(routeFor('anthropic', 'workspace-subscription', b), undefined);
    assert.equal(await resolveModelRoute(model, config, a, frozen), undefined);
    assert.equal((await resolveModelRoute(model, config, { ...bindings,
      CHICKPEA_NATIVE_ENGINES: JSON.stringify([claude]) }, frozen))?.harness, 'claude-code');
    assert.deepEqual(installedEngines(bindings), [codex]);
    assert.deepEqual(calls, ['a/anthropic', 'b/anthropic']);
  });
});

test('a missing hosted occurrence needs a staged native dispatch even with a warm route', async t => {
  clock(t);
  const { lookupAttemptModelAccess } = await import('../src/agents/model-access-lookup.ts');
  const { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME } = await import('../src/agents/names.ts');
  const calls: string[] = [];
  const env = { ...a, TAG_STATE: { getByName: () => ({
    async routinesExecute(request: { kind: string }) {
      calls.push(request.kind);
      return { ok: true, value: { kind: 'agent_dispatch', envelope: null } };
    },
  }) } };
  configure(async () => true);
  configureInstallationAdmission(async () => 'admitted');
  assert.ok(await enabled(env, 'anthropic'));
  await withCloudflareUserAgent(async () => {
    await assert.rejects(lookupAttemptModelAccess({
      agentName: CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME, instanceId: 'instance', submissionId: 'submission',
    }, async () => env), { code: 'scope_missing' });
  });
  assert.deepEqual(calls, ['find_running_agent_dispatch', 'engine_execution']);
});

async function warmSelection(t: TestContext, workspaceId: string, savedKey = true) {
  clock(t);
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
    admit: async () => assert.fail(), charge: async () => assert.fail() });
  t.after(() => resetPlatformFundingForTests());
  const selection = await hostedClaude(t, scoped('deployment'), workspaceId, savedKey);
  const { current: view, stores, binding: connection } = selection;
  const getModelConnection = t.mock.fn(async (vendor: Vendor) => stores.config.getModelConnection(vendor, selection.env));
  const env = { ...selection.env, TAG_STATE: { getByName: () => ({
    async configModelConnection(vendor: Vendor) { return { ok: true, value: await getModelConnection(vendor) }; },
  }) } };
  configure(async (id, provider) => id === connection.installationId && provider === view.vendor);
  assert.ok(await enabled(env, view.vendor));
  await withCloudflareUserAgent(async () => {
    assert.deepEqual(installedEngines(env), [claude]);
    assert.deepEqual(await getModelConnection('anthropic'), view);
    const standalone = { ...bindings, CHICKPEA_NATIVE_ENGINES: JSON.stringify([claude]) };
    assert.equal((await resolveModelRoute(model, { getModelConnection }, standalone))?.harness, 'claude-code');
  });
  getModelConnection.mock.resetCalls();
  const decrypt = t.mock.method(crypto.subtle, 'decrypt');
  t.after(() => assert.equal(decrypt.mock.callCount(), 0, 'no saved key or subscription opened'));
  return { env, getModelConnection, stores, store: selection.store, current: view };
}

async function readiness(t: TestContext, env: import('../src/config/state-backend.ts').PlatformEnv) {
  const { SqliteSettingsStore } = await import('../src/config/settings-store.ts');
  const { resolveModelReadiness } = await import('../src/config/model-readiness.ts');
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => settings.close());
  const check = await withCloudflareUserAgent(() =>
    resolveModelReadiness({ settings, env, runtimeProviders: [], funding: 'customer' }));
  return { check, settings };
}

test('readiness starts key or credit funding alongside provider lookup', async t => {
  const { SqliteSettingsStore } = await import('../src/config/settings-store.ts');
  const { resolveModelReadiness } = await import('../src/config/model-readiness.ts');
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => { settings.close(); resetPlatformFundingForTests(); });
  const order: string[] = [];
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES,
    funding: async () => { order.push('funding'); return 'customer'; },
    admit: async () => assert.fail(), charge: async () => assert.fail() });
  await withCloudflareUserAgent(() => resolveModelReadiness({ settings, env: a,
    get runtimeProviders() { order.push('providers'); return []; },
  }));
  assert.deepEqual(order, ['funding', 'providers']);
});

test('subscription readiness never waits for the general funding answer', async t => {
  const { resolveModelReadiness } = await import('../src/config/model-readiness.ts');
  const { localGatewayAppStores } = await import('../src/state/tag-state-stores.ts');
  const { env, stores } = await warmSelection(t, 'workspace');
  const fallback = Promise.withResolvers<'customer'>();
  let reads = 0;
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES,
    funding: async () => ++reads === 1 ? fallback.promise : 'customer',
    admit: async () => assert.fail(), charge: async () => assert.fail() });
  await withCloudflareUserAgent(async () => {
    const check = await resolveModelReadiness({ settings: localGatewayAppStores(stores).settings, env, runtimeProviders: [] });
    try {
      assert.equal(await Promise.race([check(model), new Promise(resolve => setTimeout(resolve, 500, 'blocked'))]), undefined);
      assert.equal(reads, 2);
    } finally { fallback.resolve('customer'); }
  });
});

for (const mode of ['google', 'anthropic', 'credit', 'subscription']) {
  test('an unreadable Claude selection leaves the rest of the picker intact on ' + mode, async t => {
    const { localGatewayAppStores } = await import('../src/state/tag-state-stores.ts');
    const { createManagementModelSources } = await import('../src/management/model-sources.ts');
    const { encryptModelProviderKeyEnvelope } = await import('../src/slack/secret-envelope.ts');
    const { loadWorkerCredentialKeyring } = await import('../src/slack/worker-credential-keyring.ts');
    const enrolled = mode === 'subscription';
    const { env, stores, getModelConnection } = await warmSelection(t, 'workspace', enrolled || mode === 'anthropic');
    if (!enrolled) {
      configure(async () => false);
      stores.settings.deleteSetting('provider.anthropic.connection');
      const key = 'workspace_subscription.anthropic.access';
      assert.ok(stores.settings.deleteEncryptedCredentialRevision(key, stores.settings.getEncryptedCredentialRevision(key)!.revision));
    }
    if (mode === 'credit') configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES,
      funding: async () => 'platform', admit: async () => assert.fail(), charge: async () => assert.fail() });
    const credentialRefId = 'other_key_reference';
    const envelope = await encryptModelProviderKeyEnvelope(loadWorkerCredentialKeyring(env), {
      purpose: 'model_provider_key', installationId: 'deployment', providerId: 'google', credentialRefId, credentialVersion: 1,
    }, 'fabricated_key');
    assert.ok(stores.settings.publishModelCredential({ providerId: 'google', credentialRefId, expectedVersion: 0,
      version: 1, activeFrom: Date.now(), envelope }));
    const { settings } = localGatewayAppStores(stores);
    await withCloudflareUserAgent(async () => {
      const picker = createManagementModelSources({ env, settings });
      const claudeModels = (list: Awaited<ReturnType<typeof picker.availability>>) =>
        list.catalog.chat.filter(choice => choice.id.startsWith('anthropic/'));
      const reads = () => getModelConnection.mock.calls.filter(call => call.arguments[0] === 'anthropic').length;
      const before = await picker.availability();
      assert.ok(before.catalog.chat.some(choice => choice.id.startsWith('google/')));
      if (enrolled) {
        assert.deepEqual(claudeModels(before).map(choice => choice.id),
          engineModels('claude-code', env).filter(row => !row.legacy).map(row => 'anthropic/' + row.id));
      } else {
        const claude = listRuntimeModelProviders({ env: {}, registeredProviders: new Set() })
          .find(provider => provider.id === 'anthropic')!;
        assert.deepEqual(claudeModels(before).map(choice => choice.id).sort(), mode === 'google' ? [] : claude.suggestions.sort());
      }
      assert.equal(before.providers.find(p => p.id === 'anthropic')?.access,
        enrolled ? 'claude_subscription' : mode === 'credit' ? 'platform' : mode === 'anthropic' ? 'api_key' : undefined);
      assert.equal(reads(), 1);
      getModelConnection.mock.resetCalls();
      getModelConnection.mock.mockImplementation(async vendor => {
        if (vendor === 'anthropic') throw new Error('offline');
        return stores.config.getModelConnection(vendor, env);
      });
      // The failed lookup can be the first request in this isolate.
      const enrollment = t.mock.fn(async (id: string, provider: Vendor) =>
        enrolled && id === 'deployment' && provider === 'anthropic');
      configure(enrollment);
      for (const cache of ['cold', 'warm']) {
        const after = await picker.availability();
        assert.equal(reads(), 1, cache);
        assert.deepEqual(enrollment.mock.calls.map(c => c.arguments), [['deployment', 'anthropic']], cache);
        getModelConnection.mock.resetCalls();
        if (!enrolled) assert.deepEqual(after, before, cache);
        else {
          assert.deepEqual(after.catalog.chat, before.catalog.chat.filter(choice => !choice.id.startsWith('anthropic/')), cache);
          assert.deepEqual(after.catalog.image, before.catalog.image, cache);
          assert.deepEqual(after.providers, before.providers.map(p => p.id === 'anthropic' ? { id: p.id } : p), cache);
        }
      }
    });
  });
}

test('an enrolled Claude subscription is ready only under strict customer funding', async t => {
  const { env, getModelConnection } = await warmSelection(t, 'workspace');
  const { check } = await readiness(t, env);
  assert.equal(await withCloudflareUserAgent(() => check(model)), undefined);
  resetPlatformFundingForTests();
  assert.deepEqual(await withCloudflareUserAgent(() => check(model)), { unavailable: 'credential_missing' });
  assert.equal(getModelConnection.mock.callCount(), 1);
});

for (const savedKey of [false, true]) test('Claude choices report subscription access without a key grant, saved key ' + savedKey, async t => {
  const { localGatewayAppStores } = await import('../src/state/tag-state-stores.ts');
  const { createManagementModelSources } = await import('../src/management/model-sources.ts');
  const { installationModelAccessGrant } = await import('../src/config/installation-model-access.ts');
  const { listInstallationModelProviders } = await import('../src/config/provider-keys.ts');
  const { env, stores, getModelConnection } = await warmSelection(t, 'workspace', savedKey);
  const { settings } = localGatewayAppStores(stores);
  await withCloudflareUserAgent(async () => {
    const providers = await listInstallationModelProviders(env, settings);
    assert.equal(providers.some(provider => provider.id === 'anthropic' && provider.configured), savedKey);
    const choices = await createManagementModelSources({ env, settings }).availability();
    assert.equal(getModelConnection.mock.calls.filter(call => call.arguments[0] === 'anthropic').length, 1);
    assert.ok(choices.catalog.chat.some(choice => choice.id === 'anthropic/claude-sonnet-5'));
    assert.equal(choices.providers.find(p => p.id === 'anthropic')?.access, 'claude_subscription');
    assert.equal(choices.providers.some(p => p.access === 'chatgpt_plan'), false);
    assert.equal(await installationModelAccessGrant('anthropic', env, 'run', settings), undefined);
  });
});

test('management and list_models follow hosted Claude readiness even with a saved key', async t => {
  const { localGatewayAppStores } = await import('../src/state/tag-state-stores.ts');
  const { connectionOutcome } = await import('../src/config/workspace-connection-record.ts');
  const { createManagementModelSources } = await import('../src/management/model-sources.ts');
  const { listModels } = await import('../src/management/mcp-v5/reads.ts');
  const { createManagementAdapterFixture, ownerMcpContext } = await import('./helpers/management-adapter-fixture.ts');
  const { env, stores, store, current } = await warmSelection(t, 'workspace');
  const f = await createManagementAdapterFixture('subscription', {
    models: createManagementModelSources({ env, settings: localGatewayAppStores(stores).settings }),
  });
  t.after(() => f.close());
  await withCloudflareUserAgent(async () => {
    const owner = ownerMcpContext(f);
    const check = async (ready: boolean) => {
      const snapshot = await f.service.inspectWorkspace(owner);
      const row = snapshot.providers.find(p => p.id === 'anthropic');
      assert.equal(row?.available, ready);
      assert.equal(row?.access, ready ? 'claude_subscription' : undefined);
      assert.equal(snapshot.modelCatalog.chat.some(c => c.id.startsWith('anthropic/')), ready);
      const listed = await listModels({ service: f.service, context: async () => owner });
      assert.equal(listed.providers?.find(p => p.provider === 'anthropic')?.ready, ready);
    };
    await check(true);
    configure(async () => false);
    await check(false);
    configure(async (_, vendor) => vendor === 'anthropic');
    await check(true);
    assert.ok(connectionOutcome(store, current, { kind: 'rejected' }));
    await check(false);
  });
});

async function setupRequired(action: () => Promise<unknown>) {
  const { ModelRouteUnavailableError } = await import('../src/config/installation-model-access.ts');
  await assert.rejects(withCloudflareUserAgent(action), error => error instanceof ModelRouteUnavailableError &&
    error.status === 'provider_setup_required' && error.providerId === 'anthropic');
}

for (const surface of ['Slack', 'web']) test(surface + ' cannot upgrade an assignment missing its admitted hosted route', async t => {
  const { turnJob } = await import('./fixtures/state-db/maintenance.ts');
  const { mintWebConversationId } = await import('../src/slack/web-conversation-id.ts');
  const { freezeRuntimePlanForTurn } = await import('../src/slack/run-turn.ts');
  const { getConfigStore } = await import('../src/config/state-backend.ts');
  const { routeAssignment } = await import('../src/config/model-routing.ts');
  const { turn, assignment } = turnJob('subscription');
  assignment.model = model;
  if (surface === 'web') {
    assignment.channelId = turn.channelId = mintWebConversationId();
    turn.source = 'dm_message';
    turn.channelType = 'im';
  }
  const { env, getModelConnection } = await warmSelection(t, turn.workspaceId);
  await setupRequired(() => freezeRuntimePlanForTurn({
    turn, assignment, platformEnv: env, memoryEpoch: Promise.resolve(1), persist: () => assert.fail('plan persisted'),
  }));
  const routed = await withCloudflareUserAgent(() => routeAssignment(assignment, getConfigStore(env), env));
  assert.equal(routed.modelUnavailable, true);
  assert.equal(routed.modelRoute, undefined);
  assert.equal(getModelConnection.mock.callCount(), 2);
  if (surface === 'web') {
    const web = await withCloudflareUserAgent(() => routeAssignment(assignment, getConfigStore(env), env, turn));
    assert.equal(web.modelUnavailable, undefined);
    assert.equal(web.modelRoute?.payer, 'workspace-subscription');
    assert.equal(web.modelRoute?.harness, 'claude-code');
  }
});

test('only live schedule authority builds the enrolled engine plan and withdrawal never falls back', async t => {
  const { scheduleKit } = await import('./helpers/funded-schedule.ts');
  const { WORKSPACE, AGENT } = await import('./helpers/agent-recipe-setup.ts');
  const { resolveRoutineAgentAuthority } = await import('../src/routines/agent-authority.ts');
  const { config, add, join, dependencies, db, manual, routines } = await scheduleKit();
  t.after(() => db.close());
  await config.ensureWorkspaceInstallation({ workspaceId: WORKSPACE, transportMode: 'direct', runtimeContract: 'chickpea-v1' });
  const routine = await add();
  await join();
  await config.updateAgent(AGENT, { model }, (await config.getAgent(AGENT)).revision);
  const { env, getModelConnection } = await warmSelection(t, WORKSPACE);
  const { settings } = await readiness(t, env);
  const authority = () => resolveRoutineAgentAuthority(routine, env, {
    config: Object.assign(Object.create(config), { getModelConnection }), identity: dependencies.identity, settings,
  });
  const allowed = await withCloudflareUserAgent(authority);
  assert.equal(allowed.engine?.resolvedModel.runtimeModel, 'claude-code/claude-sonnet-4-6');
  configure(async () => false);
  const { executeRoutineOccurrence } = await import('../src/routines/execution.ts');
  configureInstallationAdmission(async () => 'admitted');
  const run = await manual();
  const now = run.queuedAt;
  const admission = await routines.startAdmissionAttempt({ occurrenceId: run.id, owner: 'heartbeat',
    invokeStartedAt: now, leaseUntil: now + 30_000 });
  await withCloudflareUserAgent(() => executeRoutineOccurrence({ env, store: routines,
    occurrenceId: run.id, attempt: admission.attempt }, {
    now: () => now, settingsStore: settings, usageRecordingEnabled: false,
    resolveAccess: async () => { await authority(); return assert.fail('schedule authorized'); },
  }));
  const failed = await routines.getRun(run.id);
  assert.equal(failed?.publicError, 'The model provider needs setup before this routine can run.');
  assert.equal(failed?.failureClass, 'tool_failed');
});

test('a management run marks a warm hosted subscription unavailable and builds no native plan', async t => {
  const { authorityFixture, createAgent, mcp } = await import('./helpers/management-authority-fixture.ts');
  const { readAgentRun, resolveAgentRun } = await import('../src/management/mcp-v5/agent-run.ts');
  const f = await authorityFixture('subscription');
  t.after(() => f.close());
  const agent = await createAgent(f, f.owner, 'agent_check', { model });
  const reading = await readAgentRun({ service: f.service, context: async () => mcp(f.owner) }, { agentId: agent.id });
  const { env, getModelConnection } = await warmSelection(t, f.workspaceId);
  const { settings, check } = await readiness(t, env);
  const stores = { ...reading.stores, env, settings, modelReadiness: async () => check,
    config: Object.assign(Object.create(f.config), { getModelConnection }) };
  const run = await withCloudflareUserAgent(() => resolveAgentRun({ ...reading, stores }));
  assert.equal(run.model.model, model);
  assert.equal(run.model.canRun, false);
  assert.equal(run.model.unavailable, 'credential_missing');
  assert.equal(run.model.why, 'Its provider, Anthropic, is not set up.');
  assert.equal(run.assignment?.modelUnavailable, true);
  assert.equal(run.assignment?.modelRoute, undefined);
  assert.ok(run.plan);
  assert.equal(run.plan.modelRoute, undefined);
  assert.notEqual(run.plan.runtimeModelRoute?.source, 'native_engine');
  assert.equal(getModelConnection.mock.callCount(), 2);
});

test('Admin only offers hosted subscription models after selection, enrollment and customer funding', async t => {
  const { subscriptionModels } = await import('../src/config/model-choices.ts');
  const { env, getModelConnection } = await warmSelection(t, 'workspace');
  const read = t.mock.fn(async () => true);
  configure(read);
  await withCloudflareUserAgent(async () => {
    const group = () => subscriptionModels('anthropic', env);
    assert.equal(await subscriptionModels('anthropic', env, async () => ({
      ...await getModelConnection('anthropic'), method: 'api_key', revision: null,
    })), undefined);
    assert.equal(read.mock.callCount(), 0);
    assert.equal((await group())?.configured, true);
    resetPlatformFundingForTests();
    assert.equal(await group(), undefined);
  });
});
