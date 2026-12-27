import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Hono } from 'hono';

import bundledEngines from '../catalog/engines.json' with { type: 'json' };
import { resetEngineModelsForTests } from '../src/model-catalog/engines.ts';
import { ENGINE_MODELS_URL } from '../src/model-catalog/refresh.ts';
import { engineStore } from '../src/model-catalog/store.ts';
import { createAdminRoutes } from '../src/admin/routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { PROVIDER_KEY_SETTING_KEYS, invalidateProviderKeyCache } from '../src/config/provider-keys.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { SqliteUsageStore } from '../src/usage/store.ts';
import { FAKE_PROVIDER_KEYS } from './helpers/fake-providers.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { withEnv } from './helpers/env.ts';

const ADMIN_TOKEN = 'model-roles-admin-token';
const FLARE_2_6 = 'openai/gpt-image-2.6-flare';
const SUNBURST_2_6 = 'openai/gpt-image-2.6-sunburst';
const FLARE = 'openai/gpt-image-2.5-flare';
const SUNBURST = 'openai/gpt-image-2.5-sunburst';
const CHATGPT_IMAGE = 'openai/chatgpt-image';

function apiKeyImageModel(id: string, name: string) {
  return { id, name, providerId: 'openai', acceptsImageInput: true, authMethod: 'api_key', maxOutputs: 10, supportsOutputControls: true };
}

function auth(): HeadersInit {
  return testAdminHeaders(ADMIN_TOKEN, { 'content-type': 'application/json' });
}

function harness(principal?: AuthPrincipal, modelCatalogFetch: typeof fetch = async () => new Response(null, { status: 503 })) {
  invalidateProviderKeyCache();
  const app = new Hono();
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  const usage = new SqliteUsageStore(':memory:');
  app.route('/', createAdminRoutes({
    store: config,
    settings,
    usage,
    ...testAdminAuthority(ADMIN_TOKEN, undefined, undefined, principal),
    knownProviders: new Set(['openai', 'local-stub']),
    modelCatalogFetch,
  }));
  return {
    app,
    config,
    settings,
    close: () => {
      config.close();
      settings.close();
      usage.close();
      invalidateProviderKeyCache();
    },
  };
}

test('opening the Admin picker refreshes the engine list even when the API-key catalog fails', async t => {
  const revision = bundledEngines.revision + 1;
  const fixture = harness(undefined, async url => String(url) === ENGINE_MODELS_URL
    ? Response.json({ ...bundledEngines, revision }) : new Response(null, { status: 503 }));
  t.after(() => { fixture.close(); resetEngineModelsForTests(); });
  const response = await fixture.app.request('/admin/api/models', { headers: auth() });
  assert.equal(response.status, 200);
  assert.equal((await engineStore.read(fixture.settings))?.document.revision, revision);
});

async function installWorkspace(fixture: ReturnType<typeof harness>) {
  const base = await fixture.config.createAgent({
    id: 'agent_base',
    name: 'Base',
    instructions: 'Start.',
    enabled: true,
    lifecycle: 'active',
    model: 'openai/gpt-5.6-sol',
    skills: [],
    mcpServers: [],
    apiConnections: [],
    repositories: [],
  });
  await fixture.config.ensureWorkspaceInstallation({
    workspaceId: 'T_TEST',
    transportMode: 'direct',
    runtimeContract: 'chickpea-v1',
    defaultAgentId: base.id,
  });
  return base;
}

async function connectOpenAi(fixture: ReturnType<typeof harness>) {
  await fixture.settings.setSetting(PROVIDER_KEY_SETTING_KEYS.openai, FAKE_PROVIDER_KEYS.openai);
  invalidateProviderKeyCache();
}

async function seedRetiredRows(fixture: ReturnType<typeof harness>) {
  await fixture.settings.setSetting('openai.subscription.status', JSON.stringify({ state: 'connected', version: 1, updatedAt: 1, connectedAt: 1 }));
  await fixture.settings.setSetting('openai.subscription.tokens', 'inert');
}

test('the image role rejects a chat model and accepts a catalog model once OpenAI is connected', async () => {
  const fixture = harness();
  try {
    await installWorkspace(fixture);

    // Shape-only ids are not enough: the role validates against the catalog.
    const chatModel = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: 'openai/gpt-5.6-sol', expectedRevision: 0 }),
    });
    assert.equal(chatModel.status, 400);
    assert.deepEqual(await chatModel.json(), {
      error: 'invalid_request',
      message: 'openai/gpt-5.6-sol is not an image model.',
    });

    // A catalog model still needs the provider credential behind it.
    const unconnected = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: FLARE, expectedRevision: 0 }),
    });
    assert.equal(unconnected.status, 400);
    assert.match(
      (await unconnected.json() as { message: string }).message,
      /Add an OpenAI API key/,
    );

    await connectOpenAi(fixture);
    const saved = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: FLARE, expectedRevision: 0 }),
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), {
      workspaceModelRole: {
        workspaceId: 'T_TEST',
        role: 'image',
        modelId: FLARE,
        revision: 1,
        availableModels: [
          apiKeyImageModel(FLARE_2_6, 'GPT Image 2.6 Flare'),
          apiKeyImageModel(SUNBURST_2_6, 'GPT Image 2.6 Sunburst'),
          apiKeyImageModel(FLARE, 'GPT Image 2.5 Flare'),
          apiKeyImageModel(SUNBURST, 'GPT Image 2.5 Sunburst'),
        ],
      },
    });

    const read = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      headers: auth(),
    });
    assert.equal(read.status, 200);
    assert.equal(
      (await read.json() as { workspaceModelRole: { modelId: string } }).workspaceModelRole.modelId,
      FLARE,
    );

    // Nothing is seeded and no role beyond the declared ones exists.
    const unknownRole = await fixture.app.request('/admin/api/workspace-model-roles/video', {
      headers: auth(),
    });
    assert.equal(unknownRole.status, 404);
  } finally {
    fixture.close();
  }
});

test('the image model list is empty until its provider has a credential', async () => {
  const fixture = harness();
  try {
    await installWorkspace(fixture);

    const unconnected = await fixture.app.request('/admin/api/image-models', { headers: auth() });
    assert.equal(unconnected.status, 200);
    assert.deepEqual(await unconnected.json(), {
      models: [],
      providers: [{ id: 'openai', configured: false }],
    });

    await connectOpenAi(fixture);
    const connected = await fixture.app.request('/admin/api/image-models', { headers: auth() });
    assert.equal(connected.status, 200);
    assert.deepEqual(await connected.json(), {
      models: [
        { ...apiKeyImageModel(FLARE_2_6, 'GPT Image 2.6 Flare'), lowerCost: false },
        { ...apiKeyImageModel(SUNBURST_2_6, 'GPT Image 2.6 Sunburst'), lowerCost: false },
        { ...apiKeyImageModel(FLARE, 'GPT Image 2.5 Flare'), lowerCost: true },
        { ...apiKeyImageModel(SUNBURST, 'GPT Image 2.5 Sunburst'), lowerCost: true },
      ],
      providers: [{ id: 'openai', configured: true }],
    });
    // The chat model list and the image list never share entries.
    const chatModels = await fixture.app.request('/admin/api/models', { headers: auth() });
    assert.equal(chatModels.status, 200);
    const chatBody = await chatModels.text();
    assert.ok(!chatBody.includes('gpt-image-2.5'), 'chat model list must not carry image models');
  } finally {
    fixture.close();
  }
});

test('a blocked OpenAI selector keeps its key out of discovery and leaves other providers visible', async () => {
  const fixture = harness();
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('unexpected model discovery'); };
  try {
    await fixture.settings.setSetting(PROVIDER_KEY_SETTING_KEYS.openai, FAKE_PROVIDER_KEYS.openai);
    for (const selector of ['subscription', 'invalid']) {
      await fixture.settings.setSetting('provider.openai.authMethod', selector);
      const result = await fixture.app.request('/admin/api/providers/openai/models', { headers: auth() });
      assert.equal(result.status, 200);
      assert.deepEqual((await result.json() as { models: unknown[] }).models, []);
      const picker = await fixture.app.request('/admin/api/models', { headers: auth() });
      assert.equal(picker.status, 200);
      const { providers } = await picker.json() as { providers: Array<{ id: string; configured: boolean }> };
      assert.equal(providers.find(p => p.id === 'openai')?.configured, false);
      assert.ok(providers.some(p => p.id !== 'openai'));
    }
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = originalFetch;
    fixture.close();
  }
});

test('retired sign-in routes are absent and dormant rows cannot enable an image pin', async () => {
  const fixture = harness();
  try {
    await installWorkspace(fixture);
    await seedRetiredRows(fixture);
    for (const [method, suffix] of [
      ['GET', 'subscription'], ['DELETE', 'subscription'], ['PUT', 'auth-method'],
      ...['start', 'poll', 'cancel', 'confirm-account'].map(action => ['POST', 'subscription/' + action]),
      ...['prepare', 'confirm', 'cancel'].map(action => ['POST', 'chatgpt-plan/' + action]),
    ] as const) {
      const result = await fixture.app.request('/admin/api/providers/openai/' + suffix, {
        method: method!, headers: auth(), ...(method === 'GET' ? {} : { body: '{}' }),
      });
      assert.equal(result.status, 404, method + ' ' + suffix);
    }
    assert.equal((await fixture.app.request('/auth/chatgpt-plan/handoff', { method: 'POST' })).status, 404);
    const listed = await fixture.app.request('/admin/api/image-models', { headers: auth() });
    assert.deepEqual(await listed.json(), { models: [], providers: [{ id: 'openai', configured: false }] });
    const saved = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT', headers: auth(), body: JSON.stringify({ modelId: CHATGPT_IMAGE, expectedRevision: 0 }),
    });
    assert.equal(saved.status, 400);
    assert.equal(await fixture.settings.getSetting('openai.subscription.tokens'), 'inert');
  } finally {
    fixture.close();
  }
});

test('Cloudflare never lists or accepts ChatGPT Image even when a subscription row exists', async () => {
  const fixture = harness();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    await installWorkspace(fixture);
    await connectOpenAi(fixture);
    await seedRetiredRows(fixture);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent: 'Cloudflare-Workers' },
    });

    const listed = await fixture.app.request('/admin/api/image-models', { headers: auth() });
    assert.equal(listed.status, 200);
    const body = await listed.json() as { models: Array<{ id: string }> };
    assert.deepEqual(body.models.map((model) => model.id), [FLARE_2_6, SUNBURST_2_6, FLARE, SUNBURST]);

    const rejected = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: CHATGPT_IMAGE, expectedRevision: 0 }),
    });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json() as { message: string }).message, /not an image model/);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else delete (globalThis as { navigator?: Navigator }).navigator;
    fixture.close();
  }
});

test('a stale image role revision conflicts and returns the current value', async () => {
  const fixture = harness();
  try {
    await installWorkspace(fixture);
    await connectOpenAi(fixture);
    const first = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: FLARE, expectedRevision: 0 }),
    });
    assert.equal(first.status, 200);

    const stale = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: SUNBURST, expectedRevision: 0 }),
    });
    assert.equal(stale.status, 409);
    const body = await stale.json() as {
      error: string;
      expectedRevision: number;
      actualRevision: number;
      workspaceModelRole: { modelId: string; revision: number };
    };
    assert.equal(body.error, 'model_role_revision_conflict');
    assert.equal(body.expectedRevision, 0);
    assert.equal(body.actualRevision, 1);
    assert.equal(body.workspaceModelRole.modelId, FLARE);
    assert.equal(body.workspaceModelRole.revision, 1);
  } finally {
    fixture.close();
  }
});

test('an Agent model needs its provider key until one is saved, and a member editing Agents may ask', async () => {
  invalidateProviderKeyCache();
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  const app = new Hono();
  app.route('/', createAdminRoutes({
    store: config,
    settings,
    ...testAdminAuthority(ADMIN_TOKEN, undefined, undefined, {
      userId: 'user_member',
      membershipId: 'membership_member',
      organizationId: 'org_oss',
      role: 'member',
      authenticatorKind: 'test_slack_session',
      credentialId: 'member_session',
      correlationId: 'member_request',
      machine: false,
    }),
  }));
  const readiness = (modelId: string) =>
    app.request(`/admin/api/models/readiness?modelId=${encodeURIComponent(modelId)}`, { headers: auth() });
  try {
    await withEnv({ ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined }, async () => {
      const keyless = await readiness('anthropic/claude-opus-5-5');
      assert.equal(keyless.status, 200);
      assert.deepEqual(await keyless.json(), { modelId: 'anthropic/claude-opus-5-5', unavailable: 'credential_missing' });
      assert.deepEqual(
        await (await readiness('acme/model-1')).json(),
        { modelId: 'acme/model-1', unavailable: 'credential_missing' },
      );

      await settings.setSetting(PROVIDER_KEY_SETTING_KEYS.anthropic, FAKE_PROVIDER_KEYS.anthropic);
      invalidateProviderKeyCache();
      assert.deepEqual(
        await (await readiness('anthropic/claude-opus-5-5')).json(),
        { modelId: 'anthropic/claude-opus-5-5', unavailable: null },
      );
    });

    assert.equal((await readiness('claude-opus-5-5')).status, 400);
  } finally {
    config.close();
    settings.close();
    invalidateProviderKeyCache();
  }
});

test('a workspace member cannot write the image role through Admin', async () => {
  const member: AuthPrincipal = {
    userId: 'user_member',
    membershipId: 'membership_member',
    organizationId: 'org_oss',
    role: 'member',
    authenticatorKind: 'test_slack_session',
    credentialId: 'member_session',
    correlationId: 'member_request',
    machine: false,
  };
  const fixture = harness(member);
  try {
    await installWorkspace(fixture);
    await connectOpenAi(fixture);

    const response = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: FLARE, expectedRevision: 0 }),
    });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'forbidden' });
    assert.equal(await fixture.config.getWorkspaceModelRole('T_TEST', 'image'), undefined);
  } finally {
    fixture.close();
  }
});

test('the image role clears back to unset and can be set again from cleared', async () => {
  const fixture = harness();
  try {
    await installWorkspace(fixture);
    await connectOpenAi(fixture);
    const set = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: FLARE, expectedRevision: 0 }),
    });
    assert.equal(set.status, 200);

    // A stale revision conflicts before anything is cleared.
    const stale = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: null, expectedRevision: 0 }),
    });
    assert.equal(stale.status, 409);
    const staleBody = await stale.json() as {
      error: string;
      expectedRevision: number;
      actualRevision: number;
      workspaceModelRole: { modelId: string | null; revision: number };
    };
    assert.equal(staleBody.error, 'model_role_revision_conflict');
    assert.equal(staleBody.expectedRevision, 0);
    assert.equal(staleBody.actualRevision, 1);
    assert.equal(staleBody.workspaceModelRole.modelId, FLARE);

    const cleared = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: null, expectedRevision: 1 }),
    });
    assert.equal(cleared.status, 200);
    const clearedBody = await cleared.json() as {
      workspaceModelRole: {
        workspaceId: string;
        role: string;
        modelId: string | null;
        revision: number;
        availableModels: unknown[];
      };
    };
    assert.equal(clearedBody.workspaceModelRole.workspaceId, 'T_TEST');
    assert.equal(clearedBody.workspaceModelRole.role, 'image');
    assert.equal(clearedBody.workspaceModelRole.modelId, null);
    assert.equal(clearedBody.workspaceModelRole.revision, 2);
    // The picker list still ships with the cleared projection.
    assert.equal(clearedBody.workspaceModelRole.availableModels.length, 4);
    assert.equal(
      (await fixture.config.getWorkspaceModelRole('T_TEST', 'image'))?.modelId,
      undefined,
    );

    const read = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      headers: auth(),
    });
    assert.equal(read.status, 200);
    assert.deepEqual(
      (await read.json() as { workspaceModelRole: { modelId: string | null; revision: number } })
        .workspaceModelRole.modelId,
      null,
    );

    // Setting again from the cleared state uses the bumped revision.
    const reset = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: SUNBURST, expectedRevision: 2 }),
    });
    assert.equal(reset.status, 200);
    const resetBody = await reset.json() as {
      workspaceModelRole: { modelId: string; revision: number };
    };
    assert.equal(resetBody.workspaceModelRole.modelId, SUNBURST);
    assert.equal(resetBody.workspaceModelRole.revision, 3);
  } finally {
    fixture.close();
  }
});

test('clearing the image role still requires an Owner or Admin', async () => {
  const member: AuthPrincipal = {
    userId: 'user_member',
    membershipId: 'membership_member',
    organizationId: 'org_oss',
    role: 'member',
    authenticatorKind: 'test_slack_session',
    credentialId: 'member_session',
    correlationId: 'member_request',
    machine: false,
  };
  const fixture = harness(member);
  try {
    await installWorkspace(fixture);
    await connectOpenAi(fixture);
    const response = await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: null, expectedRevision: 0 }),
    });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'forbidden' });
  } finally {
    fixture.close();
  }
});

test('an Agent PATCH sets and clears its image override', async () => {
  const fixture = harness();
  try {
    await installWorkspace(fixture);
    await connectOpenAi(fixture);
    await fixture.app.request('/admin/api/workspace-model-roles/image', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ modelId: FLARE, expectedRevision: 0 }),
    });

    const createdResponse = await fixture.app.request('/admin/api/agents', {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({
        id: 'agent_analyst',
        name: 'Analyst',
        instructions: 'Make things.',
        enabled: true,
        model: 'openai/gpt-5.6-sol',
      }),
    });
    assert.equal(createdResponse.status, 201);
    const created = (await createdResponse.json() as { agent: Record<string, any> }).agent;
    assert.equal(created.imageModel, null);
    assert.deepEqual(created.imageModelPolicy, {
      source: 'workspace_default',
      effectiveModel: FLARE,
    });

    const rejected = await fixture.app.request('/admin/api/agents/agent_analyst', {
      method: 'PATCH',
      headers: auth(),
      body: JSON.stringify({
        expectedRevision: created.revision,
        imageModel: 'openai/gpt-5.6-sol',
      }),
    });
    assert.equal(rejected.status, 400);
    assert.equal(
      await fixture.config.getAgentModelRole('agent_analyst', 'image'),
      undefined,
      'a rejected role choice writes nothing',
    );

    const pinnedResponse = await fixture.app.request('/admin/api/agents/agent_analyst', {
      method: 'PATCH',
      headers: auth(),
      body: JSON.stringify({ expectedRevision: created.revision, imageModel: SUNBURST }),
    });
    assert.equal(pinnedResponse.status, 200);
    const pinned = (await pinnedResponse.json() as { agent: Record<string, any> }).agent;
    assert.equal(pinned.imageModel, SUNBURST);
    assert.deepEqual(pinned.imageModelPolicy, { source: 'pinned', effectiveModel: SUNBURST });

    const clearedResponse = await fixture.app.request('/admin/api/agents/agent_analyst', {
      method: 'PATCH',
      headers: auth(),
      body: JSON.stringify({ expectedRevision: pinned.revision, imageModel: null }),
    });
    assert.equal(clearedResponse.status, 200);
    const cleared = (await clearedResponse.json() as { agent: Record<string, any> }).agent;
    assert.equal(cleared.imageModel, null);
    assert.deepEqual(cleared.imageModelPolicy, {
      source: 'workspace_default',
      effectiveModel: FLARE,
    });
  } finally {
    fixture.close();
  }
});

const CODING = 'openai/gpt-5.6-sol';

async function putCoding(
  fixture: ReturnType<typeof harness>,
  modelId: string | null,
  expectedRevision: number,
) {
  return fixture.app.request('/admin/api/workspace-model-roles/coding', {
    method: 'PUT',
    headers: auth(),
    body: JSON.stringify({ modelId, expectedRevision }),
  });
}

test('the coding role starts unset and needs a ready chat provider', async () => {
  const fixture = harness();
  try {
    await installWorkspace(fixture);

    const initial = await fixture.app.request('/admin/api/workspace-model-roles/coding', {
      headers: auth(),
    });
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), {
      workspaceModelRole: {
        workspaceId: 'T_TEST',
        role: 'coding',
        modelId: null,
        effort: null,
        efforts: [],
        standardEffort: null,
        revision: 0,
        ready: null,
      },
    });

    const unconnected = await putCoding(fixture, CODING, 0);
    assert.equal(unconnected.status, 400);
    assert.deepEqual(await unconnected.json(), {
      error: 'invalid_request',
      message: `Set up openai in Model providers before choosing ${CODING}.`,
    });

    await connectOpenAi(fixture);
    // An image model is not a chat model, so the chat catalog refuses it.
    const imageModel = await putCoding(fixture, FLARE, 0);
    assert.equal(imageModel.status, 400);
    assert.match(
      (await imageModel.json() as { message: string }).message,
      /active OpenAI API-key catalog does not support this model/,
    );
    const shapeless = await putCoding(fixture, 'no-provider', 0);
    assert.equal(shapeless.status, 400);
    assert.equal(await fixture.config.getWorkspaceModelRole('T_TEST', 'coding'), undefined);
  } finally {
    fixture.close();
  }
});

test('the coding role saves, reads back after a reload, and clears', async () => {
  const fixture = harness();
  try {
    await installWorkspace(fixture);
    await connectOpenAi(fixture);

    const saved = await putCoding(fixture, CODING, 0);
    assert.equal(saved.status, 200);
    const expected = {
      workspaceModelRole: {
        workspaceId: 'T_TEST',
        role: 'coding',
        modelId: CODING,
        effort: null,
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        standardEffort: 'medium',
        revision: 1,
        ready: true,
      },
    };
    assert.deepEqual(await saved.json(), expected);

    // A fresh read is the reload: the stored row, not the response, answers.
    const read = await fixture.app.request('/admin/api/workspace-model-roles/coding', {
      headers: auth(),
    });
    assert.deepEqual(await read.json(), expected);
    // The coding role is its own row; the image role is untouched.
    assert.equal(await fixture.config.getWorkspaceModelRole('T_TEST', 'image'), undefined);

    const cleared = await putCoding(fixture, null, 1);
    assert.equal(cleared.status, 200);
    assert.deepEqual(await cleared.json(), {
      workspaceModelRole: {
        workspaceId: 'T_TEST',
        role: 'coding',
        modelId: null,
        effort: null,
        efforts: [],
        standardEffort: null,
        revision: 2,
        ready: null,
      },
    });
  } finally {
    fixture.close();
  }
});

test('a coding role whose provider loses its key reads back as not ready', async () => {
  const fixture = harness();
  try {
    await installWorkspace(fixture);
    await connectOpenAi(fixture);
    assert.equal((await putCoding(fixture, CODING, 0)).status, 200);

    await fixture.settings.deleteSetting(PROVIDER_KEY_SETTING_KEYS.openai);
    invalidateProviderKeyCache();
    const read = await fixture.app.request('/admin/api/workspace-model-roles/coding', {
      headers: auth(),
    });
    const body = await read.json() as { workspaceModelRole: { modelId: string; ready: boolean } };
    assert.equal(body.workspaceModelRole.modelId, CODING);
    assert.equal(body.workspaceModelRole.ready, false);
  } finally {
    fixture.close();
  }
});

test('a stale coding role revision conflicts and a member cannot write it', async () => {
  const fixture = harness();
  try {
    await installWorkspace(fixture);
    await connectOpenAi(fixture);
    assert.equal((await putCoding(fixture, CODING, 0)).status, 200);
    const stale = await putCoding(fixture, null, 0);
    assert.equal(stale.status, 409);
    const body = await stale.json() as {
      error: string;
      workspaceModelRole: { modelId: string; revision: number };
    };
    assert.equal(body.error, 'model_role_revision_conflict');
    assert.equal(body.workspaceModelRole.modelId, CODING);
    assert.equal(body.workspaceModelRole.revision, 1);
  } finally {
    fixture.close();
  }

  const memberFixture = harness({
    userId: 'user_member',
    membershipId: 'membership_member',
    organizationId: 'org_oss',
    role: 'member',
    authenticatorKind: 'test_slack_session',
    credentialId: 'member_session',
    correlationId: 'member_request',
    machine: false,
  });
  try {
    await installWorkspace(memberFixture);
    await connectOpenAi(memberFixture);
    const response = await putCoding(memberFixture, CODING, 0);
    assert.equal(response.status, 403);
    assert.equal(await memberFixture.config.getWorkspaceModelRole('T_TEST', 'coding'), undefined);
  } finally {
    memberFixture.close();
  }
});
