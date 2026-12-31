import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAdminRoutes } from '../src/admin/routes.ts';
import { GEMINI_SUGGESTIONS } from '../src/config/gemini-models.ts';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { chatModelPickerProviders, workspaceModelChoiceRefusal } from '../src/config/model-choices.ts';
import { resolveModelEfforts } from '../src/config/model-effort-capability.ts';
import { resolveModelReadiness } from '../src/config/model-readiness.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { deleteProviderApiKey, listInstallationModelProviders, saveProviderApiKey } from '../src/config/provider-keys.ts';
import { closeNodeStateStores, getConfigStore, getSettingsStore } from '../src/config/state-backend.ts';
import { antigravityModel, type SelectedWorkspaceTurn, type WorkspaceTurnReader } from '../src/config/whole-turn-selection.ts';
import { createManagementModelSources } from '../src/management/model-sources.ts';
import { configureWorkspaceTurnHost } from '../src/slack/workspace-turn-host.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { withEnv } from './helpers/env.ts';
import { FAKE_PROVIDER_KEYS } from './helpers/fake-providers.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';

const scope = { installationId: 'installation_a', workspaceId: 'TWORKSPACE' };
const selection: SelectedWorkspaceTurn = {
  ...scope, kind: 'subscription', profileRef: 'fixture-profile', profileGeneration: 'fixture-generation',
  selectionRevision: 'fixture-selection', runnerId: 'fixture-runner', policyRevision: 'fixture-policy',
  catalogRevision: 'fixture-catalog',
};
const carbon = 'google/gemini-4-carbon';
type Picker = Parameters<typeof chatModelPickerProviders>[0];

function register(read: WorkspaceTurnReader) {
  configureWorkspaceTurnHost({ read, catalog: async () => assert.fail(), connect: async () => assert.fail() });
}

function funding(source: 'customer' | 'platform') {
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => source,
    admit: async () => assert.fail(), charge: async () => assert.fail(),
  });
}

async function withWorkspace(savedKey: boolean, run: (picker: Picker) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-workspace-models-'));
  try {
    await withEnv({
      SLACK_STATE_DB_PATH: join(dir, 'state.db'), CHICKPEA_CREDENTIAL_KEYRING_PATH: join(dir, 'keyring.json'),
    }, async () => {
      const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, scope);
      configureInstallationAdmission(async id => id === scope.installationId ? 'admitted' : 'refused');
      funding('customer');
      await getConfigStore(env).ensureWorkspaceInstallation({ workspaceId: scope.workspaceId, transportMode: 'gateway' });
      const settings = getSettingsStore(env);
      if (savedKey) await saveProviderApiKey('google', FAKE_PROVIDER_KEYS.google, env, settings);
      const runtimeProviders = await listInstallationModelProviders(env, settings);
      assert.equal(runtimeProviders.find(p => p.id === 'google')?.configured, savedKey);
      await run({ env, settings, runtimeProviders });
    });
  } finally {
    configureWorkspaceTurnHost(undefined);
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
    closeNodeStateStores();
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const savedKey of [false, true]) {
  test('a selected Antigravity subscription offers only Gemini Neon at low effort, saved key ' + savedKey, async () => {
    await withWorkspace(savedKey, async picker => {
      register(async requested => {
        assert.deepEqual(requested, scope);
        return selection;
      });
      const providers = await chatModelPickerProviders(picker);
      assert.deepEqual(providers.filter(p => p.id === 'google'), [{
        id: 'google', source: 'workspace_subscription', configured: true, suggestions: ['google/gemini-4-neon'],
        modelNames: { 'google/gemini-4-neon': 'Gemini Neon' },
      }]);
      const unavailable = await resolveModelReadiness(picker);
      assert.equal(await unavailable(antigravityModel), undefined);
      assert(await unavailable(antigravityModel, 'practice'));
      assert.deepEqual(await resolveModelEfforts(antigravityModel, picker), ['low']);
      const chat = { ...picker, role: 'chat' as const, modelId: antigravityModel };
      assert.equal(await workspaceModelChoiceRefusal({ ...chat, effort: undefined }), undefined);
      assert(await workspaceModelChoiceRefusal({ ...chat, role: 'coding', effort: undefined }));
      assert.equal(await workspaceModelChoiceRefusal({ ...chat, effort: 'low' }), undefined);
      assert.equal((await workspaceModelChoiceRefusal({ ...chat, effort: 'high' }))?.code, 'effort_not_supported');
      for (const modelId of GEMINI_SUGGESTIONS.filter(id => id !== antigravityModel)) {
        assert(await unavailable(modelId), modelId);
        assert.deepEqual(await resolveModelEfforts(modelId, picker), [], modelId);
        assert(await workspaceModelChoiceRefusal({ ...chat, modelId, effort: undefined }), modelId);
      }
      // A single response must not mix a subscription picker with API-key
      // effort levels if the host changes its choice during the request.
      let reads = 0;
      register(async requested => ++reads === 1 ? selection : { ...requested, kind: 'ordinary' });
      const management = await createManagementModelSources(picker).availability();
      assert.equal(reads, 1);
      assert.deepEqual(management.providers.find(p => p.id === 'google'), { id: 'google', access: 'antigravity_subscription' });
      assert.deepEqual(management.catalog.chat.filter(m => m.id.startsWith('google/')), [
        { id: antigravityModel, efforts: ['low'] },
      ]);
      assert.doesNotMatch(JSON.stringify([providers, management]), /fixture-|profileRef|profileGeneration|selectionRevision|runnerId/);
    });
  });
}

async function adminFixture({ env, settings }: Pick<Picker, 'env' | 'settings'>) {
  const store = getConfigStore(env);
  const agent = await store.createAgent({
    id: 'agent_garden', name: 'Garden', instructions: 'Plan a garden.', enabled: true, lifecycle: 'active',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  assert.equal(agent.model, undefined);
  const token = 'fixture-admin';
  const app = createAdminRoutes({ store, settings, ...testAdminAuthority(token) });
  const request = (path: string, method = 'GET', body?: object) => app.request('/admin/api/' + path, {
    method, headers: testAdminHeaders(token, { 'content-type': 'application/json' }),
    ...(body && { body: JSON.stringify(body) }),
  }, env);
  return { agent, request };
}

test('Admin pins Gemini Neon without a Google key and reports a ready workspace default', async () => {
  await withWorkspace(false, async ({ env, settings }) => {
    register(async () => selection);
    // An empty provider registry suppresses all unknown-provider warnings.
    await saveProviderApiKey('openai', FAKE_PROVIDER_KEYS.openai, env, settings);
    assert((await listInstallationModelProviders(env, settings)).some(p => p.id === 'openai' && p.configured));
    const { agent, request: write } = await adminFixture({ env, settings });
    const patch = (model: string, modelEffort: string) => write('agents/' + agent.id, 'PATCH', {
      model, modelEffort, expectedRevision: agent.revision,
    });
    assert.equal((await patch(carbon, 'low')).status, 400);
    const unsupported = await patch(antigravityModel, 'high');
    assert.equal(unsupported.status, 422);
    assert.partialDeepStrictEqual(await unsupported.json(), { error: 'effort_not_supported' });
    const pinned = await patch(antigravityModel, 'low');
    assert.equal(pinned.status, 200);
    const result = await pinned.json() as Record<string, unknown>;
    assert.equal(result.warnings, undefined);
    assert.partialDeepStrictEqual(result.agent, {
      model: antigravityModel, modelEffort: 'low', modelPolicy: { source: 'pinned', efforts: ['low'] },
    });
    const saved = await write('workspace-model-default', 'PUT', {
      expectedRevision: 1, modelId: antigravityModel, effort: 'low',
    });
    assert.equal(saved.status, 200);
    assert.partialDeepStrictEqual(await saved.json(), { workspaceDefault: {
      modelId: antigravityModel, effort: 'low', health: { status: 'ready', providerId: 'google' },
    } });
  });
});

test('Admin repairs saved chat efforts after switching to Antigravity and keeps the coding pin on its key', async () => {
  await withWorkspace(true, async picker => {
    const { agent, request } = await adminFixture(picker);
    const chat = 'workspace-model-default';
    const coding = 'workspace-model-roles/coding';
    const pin = 'agents/' + agent.id;
    const modelId = antigravityModel;
    const save = async (path: string, expectedRevision: number, effort: string) => {
      const response = path === pin
        ? await request(path, 'PATCH', { expectedRevision, model: modelId, modelEffort: effort })
        : await request(path, 'PUT', { expectedRevision, modelId, effort });
      assert.equal(response.status, 200, path);
      return response.json();
    };
    const ready = { status: 'ready', providerId: 'google' };
    assert.partialDeepStrictEqual(await save(chat, 1, 'medium'), {
      workspaceDefault: { modelId, effort: 'medium', health: ready },
    });
    assert.partialDeepStrictEqual(await save(pin, agent.revision, 'high'), {
      agent: { model: modelId, modelEffort: 'high' },
    });
    const original = await save(coding, 0, 'medium');
    const api = { modelId, ready: true, standardEffort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh'] };
    assert.partialDeepStrictEqual(original, { workspaceModelRole: { ...api, effort: 'medium', revision: 1 } });

    register(async () => selection);
    assert.partialDeepStrictEqual(await (await request(chat)).json(), { workspaceDefault: {
      modelId, effort: 'medium', health: { status: 'repair_required', providerId: 'google' },
    } });
    assert.partialDeepStrictEqual(await save(chat, 2, 'low'), {
      workspaceDefault: { modelId, effort: 'low', health: ready },
    });
    assert.partialDeepStrictEqual(await save(pin, agent.revision + 1, 'low'), {
      agent: { model: modelId, modelEffort: 'low', modelPolicy: { source: 'pinned', standardEffort: 'low' } },
    });

    // The same model ID on the coding role still uses the saved API key.
    assert.deepEqual(await (await request(coding)).json(), original);
    const edited = await save(coding, 1, 'high');
    assert.partialDeepStrictEqual(edited, { workspaceModelRole: { ...api, effort: 'high', revision: 2 } });
    const change = () => request(coding, 'PUT', { expectedRevision: 2, modelId: carbon, effort: 'low' });
    assert.equal((await change()).status, 400);
    register(async () => { throw new Error('offline'); });
    const failed = await change();
    assert.equal(failed.status, 400);
    const { message } = await failed.json() as { message: string };
    assert.doesNotMatch(message, /antigravity|subscription|chat only/i);

    register(async () => selection);
    assert.deepEqual(await (await request(coding)).json(), edited);
    await deleteProviderApiKey('google', picker.env, picker.settings);
    assert.partialDeepStrictEqual(await (await request(coding)).json(), { workspaceModelRole: { modelId, ready: false } });
    assert.partialDeepStrictEqual(await (await request(chat)).json(), { workspaceDefault: { modelId, health: ready } });
  });
});

test('no workspace host and an explicit ordinary choice preserve the saved Google API models', async () => {
  await withWorkspace(true, async picker => {
    const providers = await chatModelPickerProviders(picker);
    assert.deepEqual(providers.find(p => p.id === 'google')?.suggestions, GEMINI_SUGGESTIONS);
    const management = createManagementModelSources(picker);
    const before = await management.availability();
    assert.equal(before.providers.find(p => p.id === 'google')?.access, 'api_key');
    register(async requested => ({ kind: 'ordinary', ...requested }));
    assert.deepEqual(await chatModelPickerProviders(picker), providers);
    assert.deepEqual(await management.availability(), before);
    assert.equal(await (await resolveModelReadiness(picker))(carbon), undefined);
    assert.deepEqual(await resolveModelEfforts(antigravityModel, picker), ['low', 'medium', 'high', 'xhigh']);
    assert.equal(await workspaceModelChoiceRefusal({ ...picker, role: 'chat', modelId: carbon, effort: 'high' }), undefined);
  });
});

async function unavailableGoogle(picker: Picker) {
  const google = (await chatModelPickerProviders(picker)).find(p => p.id === 'google');
  assert(!google?.configured);
  assert.deepEqual(google?.suggestions ?? [], []);
  const unavailable = await resolveModelReadiness(picker);
  for (const modelId of [antigravityModel, carbon]) {
    assert(await unavailable(modelId), modelId);
    assert.deepEqual(await resolveModelEfforts(modelId, picker), [], modelId);
    assert(await workspaceModelChoiceRefusal({ ...picker, role: 'chat', modelId, effort: undefined }), modelId);
  }
  const management = await createManagementModelSources(picker).availability();
  assert.equal(management.providers.find(p => p.id === 'google')?.access, undefined);
  assert(!management.catalog.chat.some(m => m.id.startsWith('google/')));
}

test('an unresolved or foreign workspace choice cannot expose saved Google API access', async () => {
  await withWorkspace(true, async picker => {
    register(async () => undefined);
    await unavailableGoogle(picker);
    register(async () => { throw new Error('offline'); });
    await unavailableGoogle(picker);
    register(async () => ({ ...selection, workspaceId: 'TOTHER' }));
    await unavailableGoogle(picker);
    register(async () => ({ kind: 'ordinary', ...scope, installationId: 'installation_b' }));
    await unavailableGoogle(picker);
  });
});

test('a selected subscription requires affirmative customer funding even with a saved key', async () => {
  await withWorkspace(true, async picker => {
    register(async () => selection);
    funding('platform');
    await unavailableGoogle(picker);
    resetPlatformFundingForTests();
    await unavailableGoogle(picker);
  });
});

test('a host replaced during the picker read cannot publish its old subscription', async () => {
  await withWorkspace(true, async picker => {
    register(async () => {
      register(async () => undefined);
      return selection;
    });
    await unavailableGoogle(picker);
  });
});
