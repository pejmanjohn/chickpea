import assert from 'node:assert/strict';
import vm from 'node:vm';
import { test } from 'node:test';

import { renderAdminPageWithInlineAssets as renderAdminPage } from './helpers/admin-ui.ts';

// The Admin client is a static asset executed here the way the browser runs it:
// the shell's inline script inside a fake document, driven through its own
// document-level listeners. This file owns the model role and effort surfaces;
// the broader page contract lives in tests/admin-page.test.ts.

const FLARE_2_6 = 'openai/gpt-image-2.6-flare';
const SUNBURST_2_6 = 'openai/gpt-image-2.6-sunburst';
const FLARE = 'openai/gpt-image-2.5-flare';
const SUNBURST = 'openai/gpt-image-2.5-sunburst';
const CHATGPT_IMAGE = 'openai/gpt-image-2';
const CHAT_MODEL = 'local-stub/release';
const OPUS = 'anthropic/claude-opus-5-5';
const SONNET = 'anthropic/claude-sonnet-5';
const HAIKU = 'anthropic/claude-haiku-4-5';
const NEON = 'google/gemini-4-neon';
const googleSubscription = {
  id: 'google',
  source: 'workspace_subscription',
  configured: true,
  suggestions: [NEON],
  modelNames: { [NEON]: 'Gemini Neon' },
};
const ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const HAIKU_EFFORTS = ['low', 'medium', 'high'];

interface FakeResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

type Listener = (event: { target: unknown; key?: string; preventDefault?(): void }) => void;

interface ImageCatalogFixture {
  keyModelNames?: Record<string, string>;
  models: Array<{
    id: string;
    name: string;
    providerId: string;
    acceptsImageInput: boolean;
    lowerCost: boolean;
    authMethod: 'api_key' | 'subscription';
    maxOutputs: number;
    supportsOutputControls: boolean;
  }>;
  providers: Array<{ id: string; configured: boolean }>;
}

interface ImageRoleFixture {
  workspaceId: string;
  role: 'image';
  modelId: string | null;
  revision: number;
}

function jsonResponse(body: unknown, status = 200): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

async function flushAsync(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function actionTarget(attributes: Record<string, string>): unknown {
  return {
    closest(selector: string) {
      return selector === '[data-action]' ? this : null;
    },
    getAttribute(name: string) {
      return attributes[name] ?? null;
    },
  };
}

/** A click inside the combobox popover: `closest` also matches `.model-combo`. */
function comboTarget(attributes: Record<string, string>): unknown {
  return {
    closest(selector: string) {
      return selector === '[data-action]' || selector === '.model-combo' ? this : null;
    },
    getAttribute(name: string) {
      return attributes[name] ?? null;
    },
  };
}

function valueTarget(attributes: Record<string, string>, value: string): unknown {
  return {
    value,
    closest() {
      return null;
    },
    getAttribute(name: string) {
      return attributes[name] ?? null;
    },
  };
}

function apiKeyImageModel(id: string, name: string, lowerCost: boolean): ImageCatalogFixture['models'][number] {
  return { id, name, providerId: 'openai', acceptsImageInput: true, lowerCost, authMethod: 'api_key', maxOutputs: 10, supportsOutputControls: true };
}

function imageCatalog(configured: boolean): ImageCatalogFixture {
  if (!configured) return { models: [], providers: [{ id: 'openai', configured: false }] };
  return {
    models: [
      apiKeyImageModel(FLARE_2_6, 'GPT Image 2.6 Flare', false),
      apiKeyImageModel(SUNBURST_2_6, 'GPT Image 2.6 Sunburst', false),
      apiKeyImageModel(FLARE, 'GPT Image 2.5 Flare', true),
      apiKeyImageModel(SUNBURST, 'GPT Image 2.5 Sunburst', true),
      {
        id: CHATGPT_IMAGE,
        name: 'GPT Image 2',
        providerId: 'openai',
        acceptsImageInput: true,
        lowerCost: false,
        authMethod: 'subscription',
        maxOutputs: 1,
        supportsOutputControls: false,
      },
    ],
    providers: [{ id: 'openai', configured: true }],
  };
}

const releaseAgent = {
  id: 'agent_release',
  kind: 'user',
  revision: 3,
  name: 'Release Profile',
  description: 'Release readiness profile',
  instructions: 'Answer with release context.',
  enabled: true,
  model: CHAT_MODEL,
  imageModel: null as string | null,
  imageModelPolicy: { source: 'workspace_default', effectiveModel: FLARE },
  modelPolicy: { source: 'pinned', effectiveModel: CHAT_MODEL, live: true },
  skills: [],
  mcpServers: [],
  apiConnections: [],
  repositories: [],
  canEdit: true,
  tabs: ['instructions', 'skills', 'connectors', 'repositories', 'memory', 'schedules', 'model'],
};

/** The levels each model accepts, as /admin/api/model-efforts answers them. */
const MODEL_EFFORTS: Record<string, string[]> = {
  [OPUS]: ALL_EFFORTS,
  [SONNET]: ALL_EFFORTS,
  [HAIKU]: HAIKU_EFFORTS,
  [NEON]: ['low'],
  [CHAT_MODEL]: [],
};

function standardEffort(efforts: string[]): string | null {
  return ['medium', 'high', 'xhigh', 'max', 'low'].find((level) => efforts.includes(level)) ?? null;
}

function effortProjection(model: string | null, effort: string | null, role: 'chat' | 'coding' = 'chat') {
  const efforts = model === NEON && role === 'coding'
    ? ['low', 'medium', 'high', 'xhigh']
    : model ? MODEL_EFFORTS[model] ?? [] : [];
  return { effort, efforts, standardEffort: standardEffort(efforts) };
}

interface WorkspaceDefaultFixture {
  modelId: string;
  effort: string | null;
  revision: number;
  health?: { status: string; providerId: string; code?: string };
}

interface HarnessOptions {
  initialPath?: string;
  workspaceDefault?: WorkspaceDefaultFixture;
  modelProviders?: Array<{
    id: string;
    source: string;
    configured: boolean;
    suggestions: string[];
    modelNames?: Record<string, string>;
  }>;
  googleKey?: 'missing' | 'stored' | 'env';
  agentPatchError?: { status: number; body: Record<string, unknown> };
  imageModels?: ImageCatalogFixture;
  imageRole?: ImageRoleFixture | null;
  imageRolePutError?: { status: number; body: Record<string, unknown> };
  /** Number of leading /admin/api/image-models GETs answered with a failure. */
  imageModelsFailures?: number;
  /** Number of leading /admin/api/model-efforts GETs answered with a failure. */
  modelEffortsFailures?: number;
  deferImageRolePut?: boolean;
  agents?: Array<Record<string, unknown>>;
  codingRole?: CodingRoleFixture;
}

interface CodingRoleFixture {
  workspaceId: string;
  role: 'coding';
  modelId: string | null;
  effort?: string | null;
  revision: number;
  ready: boolean | null;
}

function runHarness(options: HarnessOptions = {}) {
  // The chat model input reads back the value each render writes, the way the
  // browser's does; a pick then overwrites it before the draft collects it.
  const modelInput = { value: '' };
  let appHtml = '';
  const app = {
    get innerHTML() {
      return appHtml;
    },
    set innerHTML(html: string) {
      appHtml = html;
      imageModelInput.value = html.match(/id="p-image-model"[^>]* value="([^"]*)"/)?.[1] ?? '';
      modelInput.value = html.match(/id="p-model"[^>]* value="([^"]*)"/)?.[1] ?? '';
    },
  };
  const modalRoot = { innerHTML: '' };
  const region = {
    inert: false,
    setAttribute() {},
    getAttribute() {
      return null;
    },
    hasAttribute() {
      return false;
    },
    removeAttribute() {},
  };
  const listeners: Record<string, Listener> = {};
  const windowListeners: Record<string, Listener> = {};
  const imageRolePuts: Array<{ modelId: string | null; expectedRevision: number }> = [];
  const codingRolePuts: Array<{ modelId: string | null; effort?: string | null; expectedRevision: number }> = [];
  const workspaceDefaultPuts: Array<{ modelId: string; effort?: string | null; expectedRevision: number }> = [];
  let codingRole: CodingRoleFixture = options.codingRole ??
    { workspaceId: 'T_DESIGN', role: 'coding', modelId: null, revision: 0, ready: null };
  const agentPatchBodies: Array<{ id: string; body: Record<string, unknown> }> = [];
  const fetchCalls: Array<{ path: string; method: string }> = [];
  let imageRolePutResolver: ((response: FakeResponse) => void) | null = null;
  let imageModelCalls = 0;
  let modelEffortsCalls = 0;
  let focusedAction: string | null = null;

  const imageModels = options.imageModels ?? imageCatalog(true);
  let imageRole: ImageRoleFixture | null = options.imageRole === undefined
    ? { workspaceId: 'T_DESIGN', role: 'image', modelId: null, revision: 0 }
    : options.imageRole;
  const agents: Array<Record<string, unknown>> = (options.agents ?? [releaseAgent]).map((agent) => ({ ...agent }));

  const workspaceDefaultValue = (value: WorkspaceDefaultFixture) => ({
    workspaceId: 'T_DESIGN',
    modelId: value.modelId,
    ...effortProjection(value.modelId, value.effort),
    revision: value.revision,
    provenance: 'admin_selected',
    runtimeContract: 'chickpea-v1',
    live: true,
    inheritingAgentCount: 1,
    health: value.health ?? { status: 'ready', providerId: value.modelId.split('/')[0] },
  });
  let workspaceDefault = workspaceDefaultValue(
    options.workspaceDefault ?? { modelId: CHAT_MODEL, effort: null, revision: 2 },
  );

  const focusElement = (action: string) => ({
    focus() {
      focusedAction = action;
    },
    select() {},
    setSelectionRange() {},
  });

  const imageModelInput = { value: '' };

  const document = {
    visibilityState: 'visible',
    activeElement: null,
    getElementById(id: string) {
      if (id === 'app') return app;
      if (id === 'modal-root') return modalRoot;
      if (id === 'p-model' && app.innerHTML.includes('id="p-model"')) return modelInput;
      if (id === 'p-image-model' && app.innerHTML.includes('id="p-image-model"')) {
        return imageModelInput;
      }
      if (id.startsWith('ptab-') && app.innerHTML.includes(`id="${id}"`)) return focusElement(id);
      return null;
    },
    querySelector(selector: string) {
      if (selector === '.main-inner') return app;
      if (selector === '.topbar' || selector === '.body' || selector === '.main') return region;
      const modelPolicyAction = selector.match(
        /^\[data-action="(workspace-default-model|workspace-image-model|workspace-coding-model|profile-model|profile-image-model)"\]$/,
      )?.[1];
      if (modelPolicyAction && app.innerHTML.includes(`data-action="${modelPolicyAction}"`)) {
        return focusElement(modelPolicyAction);
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(type: string, listener: Listener) {
      listeners[type] = listener;
    },
    createElement() {
      return { style: {}, setAttribute() {}, appendChild() {}, submit() {} };
    },
  };

  const fetch = (path: string, init?: { method?: string; body?: string }): Promise<FakeResponse> => {
    const method = init?.method ?? 'GET';
    fetchCalls.push({ path, method });
    if (path === '/admin/api/agents' && method === 'GET') {
      return Promise.resolve(jsonResponse({ agents }));
    }
    const agentDetail = path.match(/^\/admin\/api\/agents\/([^/?]+)$/);
    if (agentDetail && method === 'GET') {
      const agent = agents.find((candidate) => candidate.id === agentDetail[1]);
      return Promise.resolve(agent
        ? jsonResponse({ agent })
        : jsonResponse({ error: 'not_found' }, 404));
    }
    if (agentDetail && method === 'PATCH') {
      const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
      agentPatchBodies.push({ id: agentDetail[1] as string, body });
      if (options.agentPatchError) {
        return Promise.resolve(jsonResponse(options.agentPatchError.body, options.agentPatchError.status));
      }
      const agent = agents.find((candidate) => candidate.id === agentDetail[1]);
      if (agent) {
        agent.revision = Number(agent.revision) + 1;
        if (body.model !== undefined) {
          const model = (body.model as string | null) ?? null;
          const modelEffort = (body.modelEffort as string | null | undefined) ?? null;
          agent.model = model;
          agent.modelEffort = modelEffort;
          agent.modelPolicy = model
            ? { source: 'pinned', effectiveModel: model, ...effortProjection(model, modelEffort), live: true }
            : {
                source: 'workspace_default',
                effectiveModel: workspaceDefault.modelId,
                ...effortProjection(workspaceDefault.modelId, workspaceDefault.effort),
                live: true,
              };
        }
        if ('imageModel' in body) {
          agent.imageModel = (body.imageModel as string | null) ?? null;
          agent.imageModelPolicy = {
            source: body.imageModel ? 'pinned' : 'workspace_default',
            effectiveModel: (body.imageModel as string | null) ?? imageRole?.modelId ?? null,
          };
        }
      }
      return Promise.resolve(jsonResponse({ agent }));
    }
    if (path === '/admin/api/models') {
      return Promise.resolve(jsonResponse({
        providers: options.modelProviders ?? [{
          id: 'local-stub',
          configured: true,
          source: 'registered in src/app.ts',
          suggestions: [CHAT_MODEL],
        }, {
          id: 'anthropic',
          configured: true,
          source: 'via ANTHROPIC_API_KEY',
          suggestions: [OPUS, SONNET, HAIKU],
          modelNames: { [OPUS]: 'Claude Opus 5.5' },
        }],
      }));
    }
    if (path.startsWith('/admin/api/model-efforts?')) {
      modelEffortsCalls += 1;
      if (modelEffortsCalls <= (options.modelEffortsFailures ?? 0)) {
        return Promise.resolve(jsonResponse({ error: 'unavailable' }, 503));
      }
      const model = new URLSearchParams(path.slice(path.indexOf('?'))).get('model') ?? '';
      const efforts = MODEL_EFFORTS[model] ?? [];
      return Promise.resolve(jsonResponse({ model, efforts, standard: standardEffort(efforts) }));
    }
    if (path === '/admin/api/image-models') {
      imageModelCalls += 1;
      if (imageModelCalls <= (options.imageModelsFailures ?? 0)) {
        return Promise.resolve(jsonResponse({ error: 'image_catalog_unavailable' }, 503));
      }
      return Promise.resolve(jsonResponse({ ...imageModels }));
    }
    if (path === '/admin/api/channels') {
      return Promise.resolve(jsonResponse({ channels: [] }));
    }
    if (path.startsWith('/admin/api/workspace-model-default')) {
      if (method === 'PUT') {
        const body = JSON.parse(init?.body ?? '{}') as { modelId: string; effort?: string | null; expectedRevision: number };
        workspaceDefaultPuts.push(body);
        workspaceDefault = workspaceDefaultValue({
          modelId: body.modelId,
          effort: body.effort ?? null,
          revision: workspaceDefault.revision + 1,
        });
      }
      return Promise.resolve(jsonResponse({ workspaceDefault }));
    }
    if (path.startsWith('/admin/api/workspace-model-roles/coding')) {
      if (method === 'PUT') {
        const body = JSON.parse(init?.body ?? '{}') as {
          modelId: string | null;
          effort?: string | null;
          expectedRevision: number;
        };
        codingRolePuts.push(body);
        codingRole = {
          ...codingRole,
          modelId: body.modelId,
          effort: body.effort ?? null,
          revision: codingRole.revision + 1,
          ready: body.modelId ? true : null,
        };
      }
      return Promise.resolve(jsonResponse({
        workspaceModelRole: { ...codingRole, ...effortProjection(codingRole.modelId, codingRole.effort ?? null, 'coding') },
      }));
    }
    if (path.startsWith('/admin/api/workspace-model-roles/image')) {
      if (method === 'PUT') {
        const body = JSON.parse(init?.body ?? '{}') as {
          modelId: string | null;
          expectedRevision: number;
        };
        imageRolePuts.push(body);
        const respond = (): FakeResponse => {
          if (options.imageRolePutError) {
            return jsonResponse(options.imageRolePutError.body, options.imageRolePutError.status);
          }
          imageRole = {
            workspaceId: 'T_DESIGN',
            role: 'image',
            modelId: body.modelId,
            revision: (imageRole?.revision ?? 0) + 1,
          };
          return jsonResponse({ workspaceModelRole: { ...imageRole } });
        };
        if (options.deferImageRolePut) {
          return new Promise<FakeResponse>((resolve) => {
            imageRolePutResolver = () => resolve(respond());
          });
        }
        return Promise.resolve(respond());
      }
      return Promise.resolve(imageRole
        ? jsonResponse({ workspaceModelRole: { ...imageRole } })
        : jsonResponse({ error: 'workspace_installation_required' }, 409));
    }
    if (path === '/admin/api/providers') {
      return Promise.resolve(jsonResponse({
        providers: [
          { id: 'openai', status: imageModels.providers[0]?.configured ? 'stored' : 'missing', modelCount: null },
          ...(options.googleKey ? [{ id: 'google', status: options.googleKey, modelCount: null }] : []),
        ],
      }));
    }
    return Promise.resolve(jsonResponse({ error: 'not_found' }, 404));
  };

  const location = {
    pathname: '/admin',
    search: '',
    hash: '',
    origin: 'https://admin.example',
    href: 'https://admin.example' + (options.initialPath ?? '/admin'),
    assign() {},
  };
  const history = {
    pushState(_state: unknown, _title: string, path: string) {
      applyPath(path);
    },
    replaceState(_state: unknown, _title: string, path: string) {
      applyPath(path);
    },
  };
  function applyPath(path: string) {
    const [pathname, search] = String(path).split('?');
    location.pathname = pathname ?? '/admin';
    location.search = search ? `?${search}` : '';
  }

  applyPath(options.initialPath ?? '/admin');

  const sessionStorage = {
    getItem() {
      return null;
    },
    setItem() {},
    removeItem() {},
  };

  const script = renderAdminPage().match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, 'admin page should include one inline script');

  vm.runInNewContext(
    script,
    {
      document,
      fetch,
      console,
      URL,
      URLSearchParams,
      navigator: {},
      setTimeout,
      clearTimeout,
      window: {
        addEventListener(type: string, listener: Listener) {
          windowListeners[type] = listener;
        },
        scrollTo() {},
        scrollX: 0,
        scrollY: 0,
        pageXOffset: 0,
        pageYOffset: 0,
        open() {
          return null;
        },
        setTimeout,
        location,
        history,
        sessionStorage,
      },
      sessionStorage,
      history,
      location,
    },
    { filename: 'admin-ui-model-roles.js' },
  );

  return {
    app,
    listeners,
    imageRolePuts,
    codingRolePuts,
    workspaceDefaultPuts,
    agentPatchBodies,
    fetchCalls,
    focusedAction: () => focusedAction,
    modelInput,
    imageModelInput,
    resolveImageRolePut() {
      assert.ok(imageRolePutResolver, 'expected an image role PUT to be pending');
      const resolve = imageRolePutResolver;
      imageRolePutResolver = null;
      resolve(jsonResponse({}));
    },
  };
}

test('Settings offers the default image model with the consent and cost note', async () => {
  const harness = runHarness({ initialPath: '/admin/settings/providers' });
  await flushAsync();

  const html = harness.app.innerHTML;
  assert.match(html, /id="workspace-image-model-heading">Default image model<\/h2>/);
  assert.match(html, /data-action="workspace-image-model"/);
  assert.match(html, new RegExp(`<option value="${FLARE.replace('/', '\\/')}"`));
  assert.match(html, new RegExp(`<option value="${SUNBURST.replace('/', '\\/')}"`));
  // R16: the disclosure sits with the picker and names the prompt text.
  const note = html.slice(html.indexOf('data-action="workspace-image-model"'));
  assert.match(note, /prompt text/);
  assert.match(note, /images people post/);
  assert.match(note, /GPT Image 2\.5 Flare and GPT Image 2\.5 Sunburst cost less per image than the newer models, except at high quality and above\./);
  // Nothing changed yet, so Save cannot be pressed.
  assert.match(html, /data-action="workspace-image-model-save" disabled/);
});

test('an Owner can clear the default image model back to Not set', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    imageRole: { workspaceId: 'T_DESIGN', role: 'image', modelId: FLARE, revision: 4 },
  });
  await flushAsync();

  // A set role renders Ready and offers Not set as a real choice.
  assert.match(harness.app.innerHTML, /badge badge-on"><span class="dot"><\/span>Ready/);
  assert.match(harness.app.innerHTML, /<option value="">Not set<\/option>/);

  const change = harness.listeners.change;
  const click = harness.listeners.click;
  assert.ok(change && click);

  change({ target: valueTarget({ 'data-action': 'workspace-image-model' }, '') });
  await flushAsync();
  // Not set differs from the stored model, so Save is live.
  assert.doesNotMatch(harness.app.innerHTML, /data-action="workspace-image-model-save" disabled/);

  click({ target: actionTarget({ 'data-action': 'workspace-image-model-save' }) });
  await flushAsync();
  assert.deepEqual(harness.imageRolePuts, [{ modelId: null, expectedRevision: 4 }]);

  const html = harness.app.innerHTML;
  assert.match(html, /<option value="" selected>Not set<\/option>/);
  assert.match(html, /badge badge-off"><span class="dot"><\/span>Not set/);
  assert.match(html, /Default image model cleared/);
  assert.match(html, /lose the image tool/);
  // Nothing left to change, so Save is disabled again.
  assert.match(html, /data-action="workspace-image-model-save" disabled/);
  assert.equal(harness.focusedAction(), 'workspace-image-model');
});

test('an already unset default image model offers Not set with Save disabled', async () => {
  const harness = runHarness({ initialPath: '/admin/settings/providers' });
  await flushAsync();

  // The role starts unset: Not set is the selected option, the badge reads off,
  // and Save stays disabled because the draft already matches the stored value.
  const html = harness.app.innerHTML;
  assert.match(html, /badge badge-off"><span class="dot"><\/span>Not set/);
  assert.match(html, /<option value="" selected>Not set<\/option>/);
  assert.match(html, /data-action="workspace-image-model-save" disabled/);
  assert.deepEqual(harness.imageRolePuts, []);
});

test('Settings hints at connecting OpenAI instead of rendering an empty image select', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    imageModels: imageCatalog(false),
  });
  await flushAsync();

  const html = harness.app.innerHTML;
  assert.match(html, /id="workspace-image-model-heading">Default image model<\/h2>/);
  assert.doesNotMatch(html, /data-action="workspace-image-model"/);
  assert.match(html, /Add an OpenAI API key/);
  assert.doesNotMatch(html, /ChatGPT subscription/);
});

test('saving the default image model sends the current revision and re-renders the readback', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    imageRole: { workspaceId: 'T_DESIGN', role: 'image', modelId: FLARE, revision: 4 },
    deferImageRolePut: true,
  });
  await flushAsync();

  const change = harness.listeners.change;
  const click = harness.listeners.click;
  assert.ok(change && click);

  change({ target: valueTarget({ 'data-action': 'workspace-image-model' }, SUNBURST) });
  await flushAsync();
  assert.doesNotMatch(harness.app.innerHTML, /data-action="workspace-image-model-save" disabled/);

  click({ target: actionTarget({ 'data-action': 'workspace-image-model-save' }) });
  await flushAsync();
  assert.deepEqual(harness.imageRolePuts, [{ modelId: SUNBURST, expectedRevision: 4 }]);
  // Busy: the select and Save are both disabled until the write settles.
  assert.match(harness.app.innerHTML, /data-action="workspace-image-model-save" disabled/);
  assert.match(harness.app.innerHTML, /Saving/);

  harness.resolveImageRolePut();
  await flushAsync();
  const html = harness.app.innerHTML;
  assert.match(html, new RegExp(`<option value="${SUNBURST.replace('/', '\\/')}" selected>`));
  assert.match(html, /Default image model saved/);
  assert.match(html, /data-action="workspace-image-model-save" disabled/);
  assert.equal(harness.focusedAction(), 'workspace-image-model');
});

test('a stale image role revision surfaces the conflict and reloads the readback', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    imageRole: { workspaceId: 'T_DESIGN', role: 'image', modelId: FLARE, revision: 1 },
    imageRolePutError: {
      status: 409,
      body: {
        error: 'model_role_revision_conflict',
        expectedRevision: 1,
        actualRevision: 2,
        workspaceModelRole: {
          workspaceId: 'T_DESIGN',
          role: 'image',
          modelId: SUNBURST,
          revision: 2,
        },
      },
    },
  });
  await flushAsync();

  const change = harness.listeners.change;
  const click = harness.listeners.click;
  assert.ok(change && click);
  change({ target: valueTarget({ 'data-action': 'workspace-image-model' }, SUNBURST) });
  click({ target: actionTarget({ 'data-action': 'workspace-image-model-save' }) });
  await flushAsync();

  assert.deepEqual(harness.imageRolePuts, [{ modelId: SUNBURST, expectedRevision: 1 }]);
  const html = harness.app.innerHTML;
  assert.match(html, /changed in another session/);
  assert.match(html, new RegExp(`<option value="${SUNBURST.replace('/', '\\/')}" selected>`));

  // The reloaded readback carries the newer revision, so a second save is clean.
  click({ target: actionTarget({ 'data-action': 'workspace-image-model-save' }) });
  await flushAsync();
  assert.deepEqual(harness.imageRolePuts[1], { modelId: SUNBURST, expectedRevision: 2 });
});

test('an image model whose provider credential is gone shows repair required', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    imageModels: imageCatalog(false),
    imageRole: { workspaceId: 'T_DESIGN', role: 'image', modelId: SUNBURST, revision: 3 },
  });
  await flushAsync();

  const html = harness.app.innerHTML;
  assert.match(html, /Repair required/);
  assert.match(html, /href="\/admin\/settings\/providers">Review openai provider settings<\/a>/);
  assert.match(html, new RegExp(SUNBURST.replace('/', '\\/')));
});

test('a retired image pin stays visible until an editor chooses a replacement', async () => {
  const imageModel = 'openai/chatgpt-image';
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [{ ...releaseAgent, imageModel, imageModelPolicy: { source: 'pinned', effectiveModel: imageModel } }],
  });
  await flushAsync();
  assert.match(harness.app.innerHTML, /value="openai\/chatgpt-image"/);
  assert.match(harness.app.innerHTML, /This image model is no longer available. Choose another image model./);
  assert.deepEqual(harness.agentPatchBodies, []);
});

test('the Agent image picker lists image models only', async () => {
  const harness = runHarness({ initialPath: '/admin/agents/agent_release?tab=model' });
  await flushAsync();

  const click = harness.listeners.click;
  assert.ok(click);
  assert.match(harness.app.innerHTML, /id="p-image-model"/);

  click({ target: comboTarget({ 'data-action': 'profile-image-model' }) });
  await flushAsync();

  const html = harness.app.innerHTML;
  const picker = html.slice(html.indexOf('id="p-image-model"'));
  assert.match(picker, new RegExp(`data-action="pick-image-model" data-model="${FLARE.replace('/', '\\/')}"`));
  assert.match(picker, new RegExp(`data-action="pick-image-model" data-model="${SUNBURST.replace('/', '\\/')}"`));
  assert.match(picker, new RegExp(`data-action="pick-image-model" data-model="${CHATGPT_IMAGE.replace('/', '\\/')}"`));
  assert.match(picker, /<div class="combo-group">OpenAI<\/div>/);
  const option = (name: string, rest: string) =>
    `<span class="combo-name">${name}</span><span class="combo-id"> · ${rest}</span></button>`;
  assert.ok(picker.includes(option('GPT Image 2', 'openai/gpt-image-2 · ChatGPT subscription · generation and edits · one per call')));
  assert.ok(picker.includes(option('GPT Image 2.5 Flare', 'openai/gpt-image-2.5-flare · lower cost')));
  assert.ok(picker.includes(option('GPT Image 2.5 Sunburst', 'openai/gpt-image-2.5-sunburst · lower cost')));
  assert.ok(picker.includes(option('GPT Image 2.6 Flare', 'openai/gpt-image-2.6-flare')));
  assert.ok(picker.includes(option('GPT Image 2.6 Sunburst', 'openai/gpt-image-2.6-sunburst')));
  assert.doesNotMatch(picker, new RegExp(`data-action="pick-image-model" data-model="${CHAT_MODEL.replace('/', '\\/')}"`));
});

test('Settings explains the bounded GPT Image 2 capability beside the image picker', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    imageRole: { workspaceId: 'T_DESIGN', role: 'image', modelId: CHATGPT_IMAGE, revision: 1 },
  });
  await flushAsync();

  const html = harness.app.innerHTML;
  assert.match(html, /GPT Image 2 · openai\/gpt-image-2 · ChatGPT subscription · generation and edits/);
  assert.match(html, /uses the connected ChatGPT subscription and generates one image per call/);
  assert.match(html, /It can edit images. Exact output settings are unavailable/);
});

test('the system Agent has no image model override field', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_chickpea?tab=model',
    agents: [{ ...releaseAgent, id: 'agent_chickpea', kind: 'system', name: 'Chickpea' }],
  });
  await flushAsync();

  const html = harness.app.innerHTML;
  assert.doesNotMatch(html, /id="p-image-model"/);
  assert.doesNotMatch(html, /data-action="profile-image-model"/);
  // The chat model field is still the one the Model tab renders.
  assert.match(html, /id="p-model"/);
});

test('an Agent image override is saved and reads back as Pinned on its Model tab, not its tile', async () => {
  const harness = runHarness({ initialPath: '/admin/agents/agent_release?tab=model' });
  await flushAsync();

  const click = harness.listeners.click;
  assert.ok(click);
  click({ target: comboTarget({ 'data-action': 'profile-image-model' }) });
  await flushAsync();
  click({
    target: comboTarget({ 'data-action': 'pick-image-model', 'data-model': SUNBURST }),
  });
  await flushAsync();
  assert.equal(harness.imageModelInput.value, SUNBURST);

  click({ target: actionTarget({ 'data-action': 'save-profile' }) });
  await flushAsync();

  assert.equal(harness.agentPatchBodies.length, 1);
  assert.equal(harness.agentPatchBodies[0]?.body.imageModel, SUNBURST);

  click({ target: actionTarget({ 'data-action': 'open-profiles' }) });
  await flushAsync();
  const tiles = harness.app.innerHTML.split('<ul class="agent-tiles">')[1]!.split('</ul></section>')[0]!;
  assert.match(tiles, /data-agent="agent_release"/);
  assert.doesNotMatch(tiles, /gpt-image|Image/, 'a tile names the chat model only');

  click({ target: actionTarget({ 'data-action': 'edit-profile', 'data-agent': 'agent_release' }) });
  click({ target: actionTarget({ 'data-action': 'profile-tab', 'data-tab': 'model' }) });
  await flushAsync();
  assert.match(harness.app.innerHTML, new RegExp(
    '<label class="field-label" for="p-image-model">Image model</label><div class="workspace-default-meta"><span class="badge-src">Pinned</span><span class="hint">GPT Image 2.5 Sunburst</span>',
  ));
  assert.equal(harness.imageModelInput.value, SUNBURST, 'the input keeps the specifier people type');
});

/**
 * The image catalog loads once with the page data so the Agent Model tab has it
 * without ever opening Settings; Settings must not re-fetch what is already in
 * state, but it must still retry a catalog whose boot fetch failed.
 */
function imageCatalogCalls(harness: { fetchCalls: Array<{ path: string; method: string }> }): number {
  return harness.fetchCalls.filter((call) => call.path === '/admin/api/image-models').length;
}

function openSettingsProviders(click: Listener): void {
  click({
    target: actionTarget({ 'data-action': 'settings-section', 'data-section': 'providers' }),
  });
}

test('opening Settings reuses the image catalog the page already loaded', async () => {
  const harness = runHarness();
  await flushAsync();
  assert.equal(imageCatalogCalls(harness), 1, 'the page data load owns the only catalog fetch');

  const click = harness.listeners.click;
  assert.ok(click);
  openSettingsProviders(click);
  await flushAsync();

  assert.equal(imageCatalogCalls(harness), 1, 'Settings renders the catalog already in state');
  assert.match(harness.app.innerHTML, /data-action="workspace-image-model"/);
});

test('opening Settings retries the image catalog when the page load failed', async () => {
  const harness = runHarness({ imageModelsFailures: 1 });
  await flushAsync();
  assert.equal(imageCatalogCalls(harness), 1);
  // The failed load left the empty state, not the select.
  assert.doesNotMatch(harness.app.innerHTML, /data-action="workspace-image-model"/);

  const click = harness.listeners.click;
  assert.ok(click);
  openSettingsProviders(click);
  await flushAsync();

  assert.equal(imageCatalogCalls(harness), 2, 'a failed catalog is refetched on Settings open');
  assert.match(harness.app.innerHTML, /data-action="workspace-image-model"/);
  assert.match(harness.app.innerHTML, new RegExp(`<option value="${FLARE.replace('/', '\\/')}"`));
});

test('Settings offers the default coding model from the chat models, unset by default', async () => {
  const harness = runHarness({ initialPath: '/admin/settings/providers' });
  await flushAsync();

  const html = harness.app.innerHTML;
  assert.match(html, /id="workspace-coding-model-heading">Default coding model<\/h2>/);
  const section = html.slice(html.indexOf('workspace-coding-model-heading'));
  assert.match(section, /Used by coding workspaces\. Agents without one use their own model\./);
  assert.match(section, /<span class="dot"><\/span>Not set/);
  assert.match(section, /<option value="" selected>Not set<\/option>/);
  // The picker lists chat models, never the image catalog.
  assert.match(section, new RegExp(`<option value="${CHAT_MODEL.replace('/', '\\/')}"`));
  assert.doesNotMatch(section.slice(0, section.indexOf('</section>')), /gpt-image/);
  assert.match(html, /data-action="workspace-coding-model-save" disabled/);
  // The section sits beside the image model, after it.
  assert.ok(html.indexOf('workspace-image-model-heading') < html.indexOf('workspace-coding-model-heading'));
});

function modelSelect(html: string, id: string) {
  const select = html.match(new RegExp(`<select class="input mono" id="${id}"[\\s\\S]*?</select>`))?.[0] ?? '';
  assert.ok(select, 'missing ' + id);
  return select;
}

function googleCard(html: string) {
  const card = html.match(/data-provider-card="google">[\s\S]*?<\/article>/)?.[0];
  assert.ok(card);
  return card;
}

test('Settings names each chat model beside its id in the default and coding selects', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    workspaceDefault: { modelId: OPUS, effort: null, revision: 2 },
  });
  await flushAsync();

  const options = (id: string) => {
    const select = modelSelect(harness.app.innerHTML, id);
    return [...select.matchAll(/<option value="([^"]+)"[^>]*>([^<]*)<\/option>/g)].map((match) => [match[1], match[2]]);
  };
  const named = [
    [CHAT_MODEL, CHAT_MODEL],
    [OPUS, `Claude Opus 5.5 · ${OPUS}`],
    [SONNET, SONNET],
    [HAIKU, HAIKU],
  ];
  assert.deepEqual(options('workspace-default-model'), named);
  assert.deepEqual(options('workspace-coding-model'), named);
});

test('Settings offers Gemini Neon for chat with fixed Low effort and omits the subscription from coding choices', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    workspaceDefault: { modelId: OPUS, effort: 'max', revision: 3 },
    modelProviders: [googleSubscription],
    googleKey: 'missing',
  });
  await flushAsync();
  const html = harness.app.innerHTML;
  assert.match(modelSelect(html, 'workspace-default-model'), /<option value="google\/gemini-4-neon">Gemini Neon · google\/gemini-4-neon<\/option>/);
  assert.doesNotMatch(modelSelect(html, 'workspace-coding-model'), /gemini-4-neon/);
  assert.match(googleCard(html), /Connected.*Google AI subscription/);
  assert.doesNotMatch(googleCard(html), /Key needed|API key|prov-add-key|subscription-start/);

  harness.listeners.change!({ target: valueTarget({ 'data-action': 'workspace-default-model' }, NEON) });
  await flushAsync();
  assert.match(harness.app.innerHTML, /<output aria-labelledby="workspace-default-effort-label">Low<\/output>/);
  assert.doesNotMatch(harness.app.innerHTML, /Higher effort|data-action="workspace-default-effort"/);
  harness.listeners.click!({ target: actionTarget({ 'data-action': 'workspace-default-save' }) });
  await flushAsync();
  assert.deepEqual(harness.workspaceDefaultPuts, [{ modelId: NEON, effort: null, expectedRevision: 3 }]);
});

test('the Google subscription keeps a saved coding pin and independent key maintenance', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    modelProviders: [googleSubscription],
    codingRole: { workspaceId: 'T_DESIGN', role: 'coding', modelId: NEON, revision: 3, ready: false },
    googleKey: 'stored',
  });
  await flushAsync();
  const html = harness.app.innerHTML;
  assert.match(modelSelect(html, 'workspace-coding-model'), /<option value="google\/gemini-4-neon" selected>/);
  assert.match(googleCard(html), /Google AI subscription.*API key saved.*prov-change-key.*prov-remove/);
  harness.listeners.click!({ target: actionTarget({ 'data-action': 'prov-remove', 'data-provider': 'google' }) });
  await flushAsync();
  assert.match(googleCard(harness.app.innerHTML), /Chat continues using the selected Google AI subscription/);
});

test('a saved Neon coding model uses Google API effort levels independently of the same chat model on a subscription', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    modelProviders: [googleSubscription],
    googleKey: 'stored',
    workspaceDefault: { modelId: NEON, effort: 'low', revision: 5 },
    codingRole: { workspaceId: 'T_DESIGN', role: 'coding', modelId: NEON, effort: 'high', revision: 3, ready: true },
  });
  await flushAsync();
  const assertChatUnchanged = () => {
    assert.match(harness.app.innerHTML, /<output aria-labelledby="workspace-default-effort-label">Low<\/output>/);
    assert.doesNotMatch(harness.app.innerHTML, /data-action="workspace-default-effort"/);
    assert.match(harness.app.innerHTML, /data-action="workspace-default-save" disabled/);
    assert.deepEqual(harness.workspaceDefaultPuts, []);
  };
  assertChatUnchanged();
  assert.match(harness.app.innerHTML, /Coding uses your Google API key\./);
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'workspace-coding-effort'), [
    ['low', false, false], ['medium', false, false], ['high', true, false], ['xhigh', false, false],
  ]);
  const click = harness.listeners.click!;
  click({ target: chooseEffortTarget('workspace-coding-effort', 'xhigh') });
  await flushAsync();
  assertChatUnchanged();
  assert.doesNotMatch(harness.app.innerHTML, /data-action="workspace-coding-model-save" disabled/);
  click({ target: actionTarget({ 'data-action': 'workspace-coding-model-save' }) });
  await flushAsync();
  assert.deepEqual(harness.codingRolePuts, [{ modelId: NEON, effort: 'xhigh', expectedRevision: 3 }]);
  assertChatUnchanged();
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'workspace-coding-effort').find(([, checked]) => checked), ['xhigh', true, false]);
});

test('a saved Google default outside the subscription points to the model picker instead of provider repair', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    modelProviders: [googleSubscription],
    workspaceDefault: {
      modelId: 'google/gemini-4-carbon', effort: null, revision: 3,
      health: { status: 'repair_required', providerId: 'google', code: 'model_unsupported' },
    },
  });
  await flushAsync();
  const html = harness.app.innerHTML;
  assert.match(html, /Choose Gemini Neon or another available model\./);
  assert.doesNotMatch(html, /Review google provider settings|>Use Low<\/button>/);
  assert.match(modelSelect(html, 'workspace-default-model'), /<option value="google\/gemini-4-carbon" selected>/);
  assert.match(modelSelect(html, 'workspace-default-model'), /<option value="google\/gemini-4-neon">/);
});

test('Google models using a key or platform funding stay in the coding picker', async () => {
  for (const source of ['via GEMINI_API_KEY', 'Chickpea’s models']) {
    const harness = runHarness({
      initialPath: '/admin/settings/providers',
      modelProviders: [{ ...googleSubscription, source }],
    });
    await flushAsync();
    assert.match(modelSelect(harness.app.innerHTML, 'workspace-coding-model'), /gemini-4-neon/);
  }
});

test('saving the default coding model sends the revision and re-renders the readback', async () => {
  const harness = runHarness({ initialPath: '/admin/settings/providers' });
  await flushAsync();
  const change = harness.listeners.change;
  const click = harness.listeners.click;
  assert.ok(change && click);

  change({ target: valueTarget({ 'data-action': 'workspace-coding-model' }, CHAT_MODEL) });
  await flushAsync();
  assert.doesNotMatch(harness.app.innerHTML, /data-action="workspace-coding-model-save" disabled/);
  click({ target: actionTarget({ 'data-action': 'workspace-coding-model-save' }) });
  await flushAsync();

  assert.deepEqual(harness.codingRolePuts, [{ modelId: CHAT_MODEL, effort: null, expectedRevision: 0 }]);
  const html = harness.app.innerHTML;
  const section = html.slice(html.indexOf('workspace-coding-model-heading'));
  assert.match(section, new RegExp(`<option value="${CHAT_MODEL.replace('/', '\\/')}" selected>`));
  assert.match(section, /Default coding model saved/);
  assert.match(section, /<span class="dot"><\/span>Ready/);
  assert.equal(harness.focusedAction(), 'workspace-coding-model');

  // Clearing sends an explicit null.
  change({ target: valueTarget({ 'data-action': 'workspace-coding-model' }, '') });
  await flushAsync();
  click({ target: actionTarget({ 'data-action': 'workspace-coding-model-save' }) });
  await flushAsync();
  assert.deepEqual(harness.codingRolePuts[1], { modelId: null, effort: null, expectedRevision: 1 });
  assert.match(harness.app.innerHTML, /Default coding model cleared/);
});

test('a coding model whose provider is not ready shows repair required', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    codingRole: { workspaceId: 'T_DESIGN', role: 'coding', modelId: 'openai/gpt-5.6-sol', revision: 3, ready: false },
  });
  await flushAsync();
  const html = harness.app.innerHTML;
  const section = html.slice(html.indexOf('workspace-coding-model-heading'));
  assert.match(section, /Repair required/);
  assert.match(section, /Review openai provider settings/);
  assert.match(section, /use each Agent&#39;s own model|use each Agent's own model/);
  // A stored choice the picker no longer lists stays selectable as itself.
  assert.match(section, /<option value="openai\/gpt-5\.6-sol" selected>/);
});

/** An Agent pinned to `model` at `effort`, projected the way the server does. */
function pinnedAgent(model: string, effort: string | null, fields: Record<string, unknown> = {}) {
  return {
    ...releaseAgent,
    model,
    modelEffort: effort,
    modelPolicy: { source: 'pinned', effectiveModel: model, ...effortProjection(model, effort), live: true },
    ...fields,
  };
}

/** The Effort radios in `html`, as `[level, checked, disabled]`. */
function effortRadios(html: string, action: string): Array<[string, boolean, boolean]> {
  return [...html.matchAll(/<button type="button" role="radio"[^>]*>/g)]
    .map((match) => match[0])
    .filter((button) => button.includes(`data-action="${action}"`))
    .map((button) => [
      button.match(/data-effort="([^"]+)"/)?.[1] ?? '',
      button.includes('aria-checked="true"'),
      / disabled[ >]/.test(button),
    ]);
}

function effortCount(harness: { fetchCalls: Array<{ path: string }> }): number {
  return harness.fetchCalls.filter((call) => call.path.startsWith('/admin/api/model-efforts')).length;
}

function chooseEffortTarget(action: string, level: string): unknown {
  return actionTarget({ 'data-action': action, 'data-effort': level, 'aria-checked': 'false' });
}

function useLowTarget(html: string, action: string) {
  const button = [...html.matchAll(/<button\b[^>]*>Use Low<\/button>/g)]
    .find(([markup]) => markup.includes('data-action="' + action + '"'))?.[0];
  assert.ok(button, 'missing Use Low button for ' + action);
  assert.match(button, /data-effort="low"/);
  assert.doesNotMatch(button, / disabled[ >]/);
  return actionTarget({ 'data-action': action, 'data-effort': 'low' });
}

test('Use Low repairs a saved High effort on the Gemini Neon workspace default without changing models', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    modelProviders: [googleSubscription],
    workspaceDefault: {
      modelId: NEON, effort: 'high', revision: 3,
      health: { status: 'repair_required', providerId: 'google', code: 'model_unsupported' },
    },
  });
  await flushAsync();
  const click = harness.listeners.click!;
  assert.doesNotMatch(harness.app.innerHTML, /Review google provider settings/);
  click({ target: useLowTarget(harness.app.innerHTML, 'workspace-default-effort') });
  await flushAsync();
  assert.doesNotMatch(harness.app.innerHTML, /data-action="workspace-default-save" disabled/);
  click({ target: actionTarget({ 'data-action': 'workspace-default-save' }) });
  await flushAsync();
  assert.deepEqual(harness.workspaceDefaultPuts, [{ modelId: NEON, effort: 'low', expectedRevision: 3 }]);
  assert.doesNotMatch(harness.app.innerHTML, />Use Low<\/button>/);
  assert.match(harness.app.innerHTML, /<output aria-labelledby="workspace-default-effort-label">Low<\/output>/);
});

test('Use Low repairs a saved High effort on an Agent pinned to Gemini Neon without changing models', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(NEON, 'high')],
    modelProviders: [googleSubscription],
  });
  await flushAsync();
  const click = harness.listeners.click!;
  click({ target: useLowTarget(harness.app.innerHTML, 'profile-effort') });
  await flushAsync();
  assert.doesNotMatch(harness.app.innerHTML, /save-bar-sticky is-clean/);
  click({ target: actionTarget({ 'data-action': 'save-profile' }) });
  await flushAsync();
  assert.equal(harness.agentPatchBodies.length, 1);
  assert.equal(harness.agentPatchBodies[0]?.body.model, NEON);
  assert.equal(harness.agentPatchBodies[0]?.body.modelEffort, 'low');
  assert.doesNotMatch(harness.app.innerHTML, />Use Low<\/button>/);
  assert.match(harness.app.innerHTML, /<output aria-labelledby="p-effort-label">Low<\/output>/);
});

test('an Agent can switch from Max to Gemini Neon through the subscription picker with effort fixed at Low', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(OPUS, 'max')],
    modelProviders: [googleSubscription],
  });
  await flushAsync();
  const click = harness.listeners.click!;
  click({ target: comboTarget({ 'data-action': 'profile-model' }) });
  await flushAsync();
  assert.match(harness.app.innerHTML, /Google Gemini<span class="src">· via your subscription<\/span>/);
  assert.match(harness.app.innerHTML, /data-action="pick-model" data-model="google\/gemini-4-neon"><span class="combo-name">Gemini Neon<\/span>/);
  click({ target: comboTarget({ 'data-action': 'pick-model', 'data-model': NEON }) });
  await flushAsync();
  assert.match(harness.app.innerHTML, /<output aria-labelledby="p-effort-label">Low<\/output>/);
  assert.doesNotMatch(harness.app.innerHTML, /Higher effort|data-action="profile-effort"|No key for this provider/);
  click({ target: actionTarget({ 'data-action': 'save-profile' }) });
  await flushAsync();
  assert.equal(harness.agentPatchBodies[0]?.body.model, NEON);
  assert.equal(harness.agentPatchBodies[0]?.body.modelEffort, null);
});

test('unavailable Google chat keeps the saved model without prompting for a key or a different subscription', async () => {
  const modelProviders = [{ id: 'google', source: 'unavailable', configured: false, suggestions: [] }];
  const settings = runHarness({
    initialPath: '/admin/settings/providers',
    modelProviders,
    googleKey: 'missing',
    workspaceDefault: { modelId: NEON, effort: null, revision: 3, health: { status: 'repair_required', providerId: 'google' } },
  });
  await flushAsync();
  assert.match(googleCard(settings.app.innerHTML), /Unavailable.*Google Gemini is unavailable/);
  assert.doesNotMatch(googleCard(settings.app.innerHTML), /Key needed|API key|prov-add-key/);
  assert.match(modelSelect(settings.app.innerHTML, 'workspace-default-model'), /<option value="google\/gemini-4-neon" selected>/);
  assert.doesNotMatch(settings.app.innerHTML, /Review google provider settings/);
  for (const source of ['unavailable', 'workspace_subscription']) {
    const harness = runHarness({
      initialPath: '/admin/agents/agent_release?tab=model',
      modelProviders: [{ id: 'google', source, configured: false, suggestions: [] }],
      agents: [pinnedAgent(NEON, null)],
    });
    await flushAsync();
    harness.listeners.click!({ target: comboTarget({ 'data-action': 'profile-model' }) });
    await flushAsync();
    const html = harness.app.innerHTML;
    const field = html.slice(html.indexOf('for="p-model"'), html.indexOf('for="p-image-model"'));
    assert.match(field, /id="p-model" aria-invalid="true".*Google Gemini is unavailable.*profile-model-reset/);
    assert.doesNotMatch(field, /Claude|ChatGPT|No key|API key|Reconnect|Needs sign-in|no providers configured|data-action="pick-model"/);
  }
});

test('the Agent Effort row offers only the levels its model accepts, at the standard level when unset', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(HAIKU, null)],
  });
  await flushAsync();

  const html = harness.app.innerHTML;
  assert.deepEqual(effortRadios(html, 'profile-effort'), [
    ['low', false, false],
    ['medium', true, false],
    ['high', false, false],
  ]);
  assert.match(html, /role="radiogroup" aria-labelledby="p-effort-label"/);
  assert.match(html, />Low<\/button>.*>Medium<\/button>.*>High<\/button>/);
  assert.match(html, /Higher effort thinks longer before answering\. It is slower and uses more tokens\. Standard is Medium\./);
  // The standard level is no choice, so the summary names the model alone.
  assert.match(html, new RegExp(`<span class="mono hint">${HAIKU.replace('/', '\\/')}</span>`));
  assert.equal(effortCount(harness), 0, 'the projection carries the levels for the first paint');
});

test('choosing an Agent effort marks it dirty and saves modelEffort with the model', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(OPUS, null)],
  });
  await flushAsync();
  const click = harness.listeners.click;
  assert.ok(click);
  assert.match(harness.app.innerHTML, /save-bar-sticky is-clean/);

  click({ target: chooseEffortTarget('profile-effort', 'xhigh') });
  await flushAsync();
  const html = harness.app.innerHTML;
  assert.doesNotMatch(html, /save-bar-sticky is-clean/);
  assert.deepEqual(effortRadios(html, 'profile-effort').find(([, checked]) => checked), ['xhigh', true, false]);
  assert.match(html, /<span class="hint">Claude Opus 5\.5 · Extra high<\/span>/);

  click({ target: actionTarget({ 'data-action': 'save-profile' }) });
  await flushAsync();
  assert.equal(harness.agentPatchBodies.length, 1);
  assert.equal(harness.agentPatchBodies[0]?.body.model, OPUS);
  assert.equal(harness.agentPatchBodies[0]?.body.modelEffort, 'xhigh');
});

test('an Agent keeps its effort on a model that accepts it and drops it on one that does not', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(OPUS, 'max')],
  });
  await flushAsync();
  const click = harness.listeners.click;
  assert.ok(click);

  click({ target: comboTarget({ 'data-action': 'profile-model' }) });
  await flushAsync();
  click({ target: comboTarget({ 'data-action': 'pick-model', 'data-model': SONNET }) });
  await flushAsync();
  assert.equal(effortCount(harness), 1, 'a new model asks the server for its levels');
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'profile-effort').find(([, checked]) => checked), ['max', true, false]);

  click({ target: comboTarget({ 'data-action': 'profile-model' }) });
  await flushAsync();
  click({ target: comboTarget({ 'data-action': 'pick-model', 'data-model': HAIKU }) });
  await flushAsync();
  const html = harness.app.innerHTML;
  assert.deepEqual(effortRadios(html, 'profile-effort').map(([level]) => level), HAIKU_EFFORTS);
  assert.deepEqual(effortRadios(html, 'profile-effort').find(([, checked]) => checked), ['medium', true, false]);
  assert.match(html, new RegExp(`<span class="mono hint">${HAIKU.replace('/', '\\/')}</span>`));

  // Back on a model with Max, the dropped effort stays dropped.
  click({ target: comboTarget({ 'data-action': 'profile-model' }) });
  await flushAsync();
  click({ target: comboTarget({ 'data-action': 'pick-model', 'data-model': SONNET }) });
  await flushAsync();
  assert.equal(effortCount(harness), 2, 'levels are cached per model');
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'profile-effort').find(([, checked]) => checked), ['medium', true, false]);

  click({ target: actionTarget({ 'data-action': 'save-profile' }) });
  await flushAsync();
  assert.equal(harness.agentPatchBodies[0]?.body.model, SONNET);
  assert.equal(harness.agentPatchBodies[0]?.body.modelEffort, null);
});

test('a model without effort levels says so instead of offering a row', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(OPUS, 'high')],
  });
  await flushAsync();
  const click = harness.listeners.click;
  assert.ok(click);

  click({ target: comboTarget({ 'data-action': 'profile-model' }) });
  await flushAsync();
  click({ target: comboTarget({ 'data-action': 'pick-model', 'data-model': CHAT_MODEL }) });
  await flushAsync();
  const html = harness.app.innerHTML;
  assert.match(html, /<span class="field-label" id="p-effort-label">Effort<\/span><p class="hint">This model has no effort setting\.<\/p>/);
  assert.deepEqual(effortRadios(html, 'profile-effort'), []);
  assert.doesNotMatch(html, /Standard is/);

  click({ target: actionTarget({ 'data-action': 'save-profile' }) });
  await flushAsync();
  assert.equal(harness.agentPatchBodies[0]?.body.modelEffort, null);
});

test('an Agent following the Workspace default shows its effort, disabled, until a model is pinned', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    workspaceDefault: { modelId: OPUS, effort: 'high', revision: 4 },
    agents: [pinnedAgent(SONNET, 'xhigh')],
  });
  await flushAsync();
  const click = harness.listeners.click;
  assert.ok(click);

  // "Use the Workspace default" clears the pin and its effort together.
  click({ target: actionTarget({ 'data-action': 'profile-model-reset' }) });
  await flushAsync();
  let html = harness.app.innerHTML;
  assert.deepEqual(effortRadios(html, 'profile-effort'), [
    ['low', false, true],
    ['medium', false, true],
    ['high', true, true],
    ['xhigh', false, true],
    ['max', false, true],
  ]);
  assert.match(html, /Follows the Workspace default\. Pin a model to choose a different effort\./);
  assert.doesNotMatch(html, /Standard is/);
  assert.match(html, /<span class="hint">Claude Opus 5\.5 · High<\/span>/);

  // Pinning again starts from the model's standard level, not the cleared effort.
  click({ target: comboTarget({ 'data-action': 'profile-model' }) });
  await flushAsync();
  click({ target: comboTarget({ 'data-action': 'pick-model', 'data-model': SONNET }) });
  await flushAsync();
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'profile-effort').find(([, checked]) => checked), ['medium', true, false]);
  click({ target: actionTarget({ 'data-action': 'profile-model-reset' }) });
  await flushAsync();

  click({ target: actionTarget({ 'data-action': 'save-profile' }) });
  await flushAsync();
  assert.equal(harness.agentPatchBodies[0]?.body.model, null);
  assert.equal(harness.agentPatchBodies[0]?.body.modelEffort, null);

  // The saved readback still follows the default's effort.
  html = harness.app.innerHTML;
  assert.deepEqual(effortRadios(html, 'profile-effort').find(([, checked]) => checked), ['high', true, true]);
});

test('a read-only Agent shows its effort as text', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(OPUS, 'xhigh', { canEdit: false })],
  });
  await flushAsync();
  const html = harness.app.innerHTML;
  assert.match(html, /<div class="input" aria-label="Agent effort">Extra high<\/div>/);
  assert.deepEqual(effortRadios(html, 'profile-effort'), []);
});

test('an Agent Model tab names its models and keeps the specifiers in the inputs', async () => {
  const modelField = (html: string) => html.slice(html.indexOf('<label class="field-label" for="p-model">'), html.indexOf('<div class="model-combo">'));
  let harness = runHarness({ initialPath: '/admin/agents/agent_release?tab=model', agents: [pinnedAgent(OPUS, null)] });
  await flushAsync();
  assert.match(modelField(harness.app.innerHTML), /<span class="badge-src">Pinned<\/span><span class="hint">Claude Opus 5\.5<\/span>/);
  assert.equal(harness.modelInput.value, OPUS);

  // The picker cannot name an Agent's model it does not offer; the projection still can.
  const gemini = 'google/gemini-4-argon';
  harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(gemini, null, { modelPolicy: { source: 'pinned', effectiveModel: gemini, effectiveModelName: 'Gemini 4 Argon', live: true } })],
  });
  await flushAsync();
  assert.match(modelField(harness.app.innerHTML), /<span class="hint">Gemini 4 Argon<\/span>/);

  harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [{ ...releaseAgent, model: undefined, modelPolicy: { source: 'workspace_default', effectiveModel: OPUS, live: true } }],
    workspaceDefault: { modelId: OPUS, effort: null, revision: 2 },
  });
  await flushAsync();
  assert.match(harness.app.innerHTML, /id="p-model" name="model" type="text" value="" [^>]*placeholder="Workspace default — Claude Opus 5\.5"/);
  assert.match(harness.app.innerHTML, /id="p-image-model" name="imageModel" type="text" value="" [^>]*placeholder="Workspace default — GPT Image 2\.5 Flare"/);

  harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(OPUS, null, {
      canEdit: false,
      imageModel: SUNBURST,
      imageModelPolicy: { source: 'pinned', effectiveModel: SUNBURST },
    })],
  });
  await flushAsync();
  assert.match(harness.app.innerHTML, /<div class="input mono" aria-label="Agent model">Claude Opus 5\.5 · anthropic\/claude-opus-5-5<\/div>/);
  assert.match(harness.app.innerHTML, /<div class="input mono" aria-label="Agent image model">GPT Image 2\.5 Sunburst · openai\/gpt-image-2\.5-sunburst<\/div>/);
});

test('an effort the server refuses shows its message with the other save errors', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(OPUS, null)],
    agentPatchError: {
      status: 422,
      body: { error: 'effort_not_supported', message: `${OPUS} does not support max effort.` },
    },
  });
  await flushAsync();
  const click = harness.listeners.click;
  assert.ok(click);
  click({ target: chooseEffortTarget('profile-effort', 'max') });
  click({ target: actionTarget({ 'data-action': 'save-profile' }) });
  await flushAsync();
  assert.match(harness.app.innerHTML, /<div class="field-error" role="alert" aria-live="polite">anthropic\/claude-opus-5-5 does not support max effort\./);
});

test('an Agents tile names its model without the effort or the image model', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents',
    agents: [pinnedAgent(OPUS, 'xhigh', { id: 'agent_pinned', name: 'Pinned Effort' })],
  });
  await flushAsync();
  const tiles = harness.app.innerHTML.split('<ul class="agent-tiles">')[1]!.split('</ul></section>')[0]!;
  assert.match(tiles, /<span class="agent-tile-model">claude-opus-5-5<\/span>/);
  assert.doesNotMatch(tiles, /Extra high|gpt-image|Image/);
});

test('the Default model card saves an effort change on its own', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    workspaceDefault: { modelId: OPUS, effort: null, revision: 2 },
  });
  await flushAsync();
  const click = harness.listeners.click;
  assert.ok(click);

  let html = harness.app.innerHTML;
  assert.deepEqual(effortRadios(html, 'workspace-default-effort').map(([level, checked]) => [level, checked]), [
    ['low', false], ['medium', true], ['high', false], ['xhigh', false], ['max', false],
  ]);
  assert.match(html, /data-action="workspace-default-save" disabled/);
  // The image model has no effort setting.
  const imageSection = html.slice(html.indexOf('workspace-image-model-heading'), html.indexOf('workspace-coding-model-heading'));
  assert.doesNotMatch(imageSection, /role="radiogroup"|Effort/);

  click({ target: chooseEffortTarget('workspace-default-effort', 'high') });
  await flushAsync();
  assert.doesNotMatch(harness.app.innerHTML, /data-action="workspace-default-save" disabled/);
  // Back at the stored level, nothing is left to save.
  click({ target: chooseEffortTarget('workspace-default-effort', 'medium') });
  await flushAsync();
  assert.match(harness.app.innerHTML, /data-action="workspace-default-save" disabled/);

  click({ target: chooseEffortTarget('workspace-default-effort', 'high') });
  click({ target: actionTarget({ 'data-action': 'workspace-default-save' }) });
  await flushAsync();
  assert.deepEqual(harness.workspaceDefaultPuts, [{ modelId: OPUS, effort: 'high', expectedRevision: 2 }]);
  html = harness.app.innerHTML;
  assert.deepEqual(effortRadios(html, 'workspace-default-effort').find(([, checked]) => checked)?.[0], 'high');
  assert.match(html, /data-action="workspace-default-save" disabled/);
});

test('the Default model card drops an effort the newly selected model lacks', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    workspaceDefault: { modelId: OPUS, effort: 'max', revision: 3 },
  });
  await flushAsync();
  const change = harness.listeners.change;
  const click = harness.listeners.click;
  assert.ok(change && click);

  change({ target: valueTarget({ 'data-action': 'workspace-default-model' }, HAIKU) });
  await flushAsync();
  const html = harness.app.innerHTML;
  assert.deepEqual(effortRadios(html, 'workspace-default-effort').map(([level, checked]) => [level, checked]), [
    ['low', false], ['medium', true], ['high', false],
  ]);
  click({ target: actionTarget({ 'data-action': 'workspace-default-save' }) });
  await flushAsync();
  assert.deepEqual(harness.workspaceDefaultPuts, [{ modelId: HAIKU, effort: null, expectedRevision: 3 }]);
});

test('the Default coding model card offers an effort for a chosen model and saves it', async () => {
  const harness = runHarness({ initialPath: '/admin/settings/providers' });
  await flushAsync();
  const change = harness.listeners.change;
  const click = harness.listeners.click;
  assert.ok(change && click);
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'workspace-coding-effort'), [], 'Not set has no effort');

  change({ target: valueTarget({ 'data-action': 'workspace-coding-model' }, OPUS) });
  await flushAsync();
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'workspace-coding-effort').find(([, checked]) => checked)?.[0], 'medium');
  click({ target: chooseEffortTarget('workspace-coding-effort', 'xhigh') });
  click({ target: actionTarget({ 'data-action': 'workspace-coding-model-save' }) });
  await flushAsync();
  assert.deepEqual(harness.codingRolePuts, [{ modelId: OPUS, effort: 'xhigh', expectedRevision: 0 }]);
  const section = harness.app.innerHTML.slice(harness.app.innerHTML.indexOf('workspace-coding-model-heading'));
  assert.deepEqual(effortRadios(section, 'workspace-coding-effort').find(([, checked]) => checked)?.[0], 'xhigh');
  assert.match(section, /data-action="workspace-coding-model-save" disabled/);

  change({ target: valueTarget({ 'data-action': 'workspace-coding-model' }, '') });
  click({ target: actionTarget({ 'data-action': 'workspace-coding-model-save' }) });
  await flushAsync();
  assert.deepEqual(harness.codingRolePuts[1], { modelId: null, effort: null, expectedRevision: 1 });
});

test('a failed levels request hides the Effort row until the model is chosen again', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(OPUS, null)],
    modelEffortsFailures: 1,
  });
  await flushAsync();
  const click = harness.listeners.click;
  assert.ok(click);

  click({ target: comboTarget({ 'data-action': 'profile-model' }) });
  await flushAsync();
  click({ target: comboTarget({ 'data-action': 'pick-model', 'data-model': SONNET }) });
  await flushAsync();
  assert.equal(effortCount(harness), 1, 'a failure does not ask again by itself');
  assert.doesNotMatch(harness.app.innerHTML, /p-effort-label/);

  click({ target: comboTarget({ 'data-action': 'profile-model' }) });
  await flushAsync();
  click({ target: comboTarget({ 'data-action': 'pick-model', 'data-model': SONNET }) });
  await flushAsync();
  assert.equal(effortCount(harness), 2);
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'profile-effort').map(([level]) => level), ALL_EFFORTS);
});

test('an Agent drops a stored effort its model no longer accepts before an unrelated save', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(HAIKU, 'max')],
  });
  await flushAsync();
  const click = harness.listeners.click;
  const input = harness.listeners.input;
  assert.ok(click && input);
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'profile-effort').find(([, checked]) => checked), ['medium', true, false]);

  input({ target: valueTarget({ 'data-action': 'profile-instructions' }, 'Summarize the release.') });
  click({ target: actionTarget({ 'data-action': 'save-profile' }) });
  await flushAsync();
  assert.equal(harness.agentPatchBodies[0]?.body.model, HAIKU);
  assert.equal(harness.agentPatchBodies[0]?.body.modelEffort, null);
});

test('the Default model card drops a stored effort its model no longer accepts', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    workspaceDefault: { modelId: HAIKU, effort: 'max', revision: 5 },
  });
  await flushAsync();
  const change = harness.listeners.change;
  const click = harness.listeners.click;
  assert.ok(change && click);

  // Sonnet accepts Max, so a kept stored effort would resurface here.
  change({ target: valueTarget({ 'data-action': 'workspace-default-model' }, SONNET) });
  await flushAsync();
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'workspace-default-effort').find(([, checked]) => checked)?.[0], 'medium');
  click({ target: actionTarget({ 'data-action': 'workspace-default-save' }) });
  await flushAsync();
  assert.deepEqual(harness.workspaceDefaultPuts, [{ modelId: SONNET, effort: null, expectedRevision: 5 }]);
});

test('the Effort row holds its place while the picker is open and the next levels load', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(OPUS, 'max')],
  });
  await flushAsync();
  const click = harness.listeners.click;
  const input = harness.listeners.input;
  assert.ok(click && input);
  const opusRow = effortRadios(harness.app.innerHTML, 'profile-effort');
  assert.equal(opusRow.length, 5);

  click({ target: comboTarget({ 'data-action': 'profile-model' }) });
  input({ target: valueTarget({ 'data-action': 'profile-model' }, 'anthropic/claude-ha') });
  await flushAsync();
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'profile-effort'), opusRow);
  assert.equal(effortCount(harness), 0, 'a half-typed model asks for no levels');

  click({ target: comboTarget({ 'data-action': 'pick-model', 'data-model': HAIKU }) });
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'profile-effort'), opusRow, 'the row stays while Haiku levels load');
  await flushAsync();
  assert.deepEqual(effortRadios(harness.app.innerHTML, 'profile-effort'), [
    ['low', false, false],
    ['medium', true, false],
    ['high', false, false],
  ]);
});

test('an effort level the Admin cannot name is skipped and never rendered raw', async () => {
  const harness = runHarness({
    initialPath: '/admin/agents/agent_release?tab=model',
    agents: [pinnedAgent(OPUS, null, {
      modelPolicy: {
        source: 'pinned',
        effectiveModel: OPUS,
        effort: null,
        efforts: ['low', '"><img src=x>', 'high'],
        standardEffort: 'high',
        live: true,
      },
    })],
  });
  await flushAsync();
  const html = harness.app.innerHTML;
  assert.deepEqual(effortRadios(html, 'profile-effort').map(([level]) => level), ['low', 'high']);
  assert.doesNotMatch(html, /<img src=x>/);
});

test('removing a provider key names the default coding model that uses it', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    codingRole: { workspaceId: 'T_DESIGN', role: 'coding', modelId: 'openai/gpt-5.6', revision: 1, ready: true },
  });
  await flushAsync();
  const click = harness.listeners.click;
  assert.ok(click);

  click({ target: actionTarget({ 'data-action': 'prov-remove', 'data-provider': 'openai' }) });
  assert.match(
    harness.app.innerHTML,
    /Default coding model<\/b> uses an OpenAI model\. Coding workspaces use each Agent's own model until the credential returns\./,
  );
});

test('removing a provider key leaves out a default coding model on another provider', async () => {
  const harness = runHarness({
    initialPath: '/admin/settings/providers',
    codingRole: { workspaceId: 'T_DESIGN', role: 'coding', modelId: OPUS, revision: 1, ready: true },
  });
  await flushAsync();
  const click = harness.listeners.click;
  assert.ok(click);

  click({ target: actionTarget({ 'data-action': 'prov-remove', 'data-provider': 'openai' }) });
  assert.match(harness.app.innerHTML, /Remove the stored OpenAI key\?/);
  assert.doesNotMatch(harness.app.innerHTML, /Default coding model<\/b> uses/);
});

test('the subscription picture picker describes edits and a single output', async () => {
  const imageModels = imageCatalog(true);
  imageModels.models = [{ ...imageModels.models.at(-1)!, id: 'openai/gpt-image-2', name: 'GPT Image 2', acceptsImageInput: true }];
  const page = runHarness({ initialPath: '/admin/agents/agent_release?tab=model', imageModels });
  await flushAsync();
  page.listeners.click?.({ target: comboTarget({ 'data-action': 'profile-image-model' }) });
  await flushAsync();
  const picker = page.app.innerHTML.slice(page.app.innerHTML.indexOf('id="p-image-model"'));
  assert.match(picker, /GPT Image 2.*ChatGPT subscription · generation and edits · one per call/);
  assert.doesNotMatch(picker, /generation only|Flare|Sunburst/);
});

const pictureNote = 'On the ChatGPT subscription, pictures use GPT Image 2.';

function subscriptionImages(): ImageCatalogFixture {
  const catalog = imageCatalog(true);
  const keys = catalog.models.filter(m => m.authMethod === 'api_key');
  return { ...catalog, models: catalog.models.filter(m => m.authMethod === 'subscription'),
    keyModelNames: Object.fromEntries(keys.map(m => [m.id, m.name])) };
}

for (const choice of imageCatalog(true).models.filter(m => m.authMethod === 'api_key')) {
  test('subscription, key, subscription preserves the saved picture choice ' + choice.name, async () => {
    const key = imageCatalog(true);
    key.models = key.models.filter(m => m.authMethod === 'api_key');
    const imageRole: ImageRoleFixture = { workspaceId: 'T_DESIGN', role: 'image', modelId: choice.id, revision: 3 };
    for (const imageModels of [subscriptionImages(), key, subscriptionImages()]) {
      const subscription = !!imageModels.keyModelNames;
      const page = runHarness({ initialPath: '/admin/settings/providers', imageRole, imageModels });
      await flushAsync();
      const section = page.app.innerHTML.split('id="workspace-image-model-heading"')[1]!.split('</section>')[0]!;
      assert.match(section, />Ready</);
      assert.doesNotMatch(section, /Repair required|no longer available/);
      assert.ok(section.includes('value="' + choice.id + '" selected>' + choice.name));
      assert.equal(section.includes(pictureNote), subscription);
      assert.match(section, /workspace-image-model-save" disabled/);
      assert.deepEqual(page.imageRolePuts, []);
      for (const pinned of [false, true]) {
        const agent = { ...releaseAgent, imageModel: pinned ? choice.id : null,
          imageModelPolicy: { source: pinned ? 'pinned' : 'workspace_default', effectiveModel: choice.id } };
        const f = runHarness({ initialPath: '/admin/agents/agent_release?tab=model', agents: [agent], imageRole, imageModels });
        await flushAsync();
        const field = f.app.innerHTML.split('for="p-image-model"')[1]!.split('</label>')[1]!.split('Manage image models')[0]!;
        assert.ok(field.includes(choice.name));
        assert.equal(field.includes(pictureNote), subscription);
        if (subscription) {
          assert.match(field, />Ready</);
          assert.ok(!field.includes(choice.id));
          f.listeners.click?.({ target: comboTarget({ 'data-action': 'profile-image-model' }) });
          await flushAsync();
          assert.doesNotMatch(f.app.innerHTML, /data-action="pick-image-model" data-model="[^"]*-(flare|sunburst)"/);
          if (pinned) {
            f.listeners.click?.({ target: actionTarget({ 'data-action': 'save-profile' }) });
            await flushAsync();
            assert.equal(f.agentPatchBodies.length, 1);
            assert.equal('imageModel' in f.agentPatchBodies[0]!.body, false);
          }
        }
      }
    }
  });
}

test('subscription picture compatibility excludes retired and unknown ids and labels read-only pins', async () => {
  for (const modelId of ['openai/chatgpt-image', 'openai/unknown', SUNBURST]) {
    const agent = { ...releaseAgent, canEdit: false, imageModel: modelId, imageModelPolicy: { source: 'pinned', effectiveModel: modelId } };
    const page = runHarness({ initialPath: '/admin/agents/agent_release?tab=model', agents: [agent], imageModels: subscriptionImages() });
    await flushAsync();
    assert.equal(page.app.innerHTML.includes(pictureNote), modelId === SUNBURST);
    if (modelId === SUNBURST) assert.match(page.app.innerHTML, /GPT Image 2.5 Sunburst.*>Ready</);
    const settings = runHarness({ initialPath: '/admin/settings/providers', imageModels: subscriptionImages(),
      imageRole: { workspaceId: 'T_DESIGN', role: 'image', modelId, revision: 2 } });
    await flushAsync();
    const section = settings.app.innerHTML.split('id="workspace-image-model-heading"')[1]!.split('</section>')[0]!;
    assert.equal(section.includes('Repair required'), modelId !== SUNBURST);
    assert.equal(section.includes(pictureNote), modelId === SUNBURST);
  }
});

test('changing or clearing a saved key pin still sends the explicit image edit on a subscription', async () => {
  for (const model of [CHATGPT_IMAGE, null]) {
    const f = runHarness({
      initialPath: '/admin/agents/agent_release?tab=model',
      agents: [{ ...releaseAgent, imageModel: FLARE, imageModelPolicy: { source: 'pinned', effectiveModel: FLARE } }],
      imageModels: subscriptionImages(),
    });
    await flushAsync();
    const click = f.listeners.click!;
    if (model) {
      click({ target: comboTarget({ 'data-action': 'profile-image-model' }) });
      click({ target: comboTarget({ 'data-action': 'pick-image-model', 'data-model': model }) });
    } else click({ target: actionTarget({ 'data-action': 'profile-image-model-reset' }) });
    click({ target: actionTarget({ 'data-action': 'save-profile' }) });
    await flushAsync();
    assert.equal(f.agentPatchBodies[0]?.body.imageModel, model);
  }
});
