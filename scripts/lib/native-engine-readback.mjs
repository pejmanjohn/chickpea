import { codexSwitch, memberSlot, ringPrefix, currentSlot, ringSlot } from './deploy-operator-secrets.mjs';
import { engineUntil } from '../../src/sandbox/native/engine-config.ts';
import { engineRoutes } from './native-engine-profile.mjs';

export const codexSecret = 'NATIVE_ENGINE_CODEX_AUTH';
export const secret = 'NATIVE_ENGINE_CLAUDE_TOKEN';
export class CompanionError extends Error {}

export function requireState(ok, message) {
  if (!ok) throw new CompanionError(message);
}

// Never serialize a provider object. Even a malformed binding can contain secret text.
function observed(value) {
  if (value === undefined) return 'missing';
  if (Array.isArray(value)) return 'array of length ' + value.length;
  if (value && typeof value === 'object') return 'object';
  if (typeof value === 'string' && value.length > 256) return 'string of length ' + value.length;
  return JSON.stringify(value);
}

function expect(field, value, expected) {
  if (field === 'CHICKPEA_NATIVE_ENGINES.text' && value !== expected) throw new CompanionError(field + ' mismatch.');
  if (value !== expected) throw new CompanionError(`${field} expected ${observed(expected)}, saw ${observed(value)}.`);
}

function matches(field, value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new CompanionError(`${field} expected ${pattern}, saw ${observed(value)}.`);
  }
}

function list(field, value) {
  if (!Array.isArray(value)) throw new CompanionError(`${field} expected an array, saw ${observed(value)}.`);
  return value;
}

export function cloudflare(account, auth, fetchImpl, fence) {
  requireState(['oauth', 'api_token'].includes(auth?.type) && typeof auth.token === 'string' && auth.token,
    'Wrangler auth token needs OAuth or an API token.');
  return async (path, method = 'GET', { missing = false, body } = {}) => {
    if (method !== 'GET') fence();
    const step = method + ' ' + (path.includes(ringPrefix) ? 'credential slot' : path);
    const headers = { Authorization: 'Bearer ' + auth.token };
    if (typeof body === 'string') headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl('https://api.cloudflare.com/client/v4/accounts/' + account + path, {
        method, headers, body, redirect: 'error', signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new CompanionError(`${step} failed (${error.cause?.code ?? error.code ?? error.name}).`);
    }
    if (response.status === 204 && method !== 'GET') return;
    if (response.status === 404 && missing === 'cleanup') return null;
    const data = await response.json().catch(() => {
      throw new CompanionError(`${step} returned HTTP ${response.status} with invalid JSON.`);
    });
    if (response.status === 404 && missing) {
      expect(step + ' success', data?.success, false);
      expect(step + ' errors.length', data.errors?.length, 1);
      const code = data.errors[0]?.code;
      requireState([10007, 10090, 10092].includes(code), `${step} unexpected 404 errors[0].code, saw ${observed(code)}.`);
      return null;
    }
    requireState(response.ok, `${step} returned HTTP ${response.status}, errors[0].code ${observed(data?.errors?.[0]?.code)}.`);
    expect(step + ' success', data?.success, true);
    if (method === 'GET') requireState(data.result != null, `${step} result is ${observed(data.result)}.`);
    return data.result;
  };
}

export async function currentVersion(api, worker) {
  const base = '/workers/scripts/' + worker;
  const live = list(worker + ' deployments[0].versions', (await api(base + '/deployments'))?.deployments?.[0]?.versions);
  expect(worker + ' deployments[0].versions.length', live.length, 1);
  expect(worker + ' versions[0].percentage', live[0]?.percentage, 100);
  const id = live[0]?.version_id;
  matches(worker + ' versions[0].version_id', id, /^[a-zA-Z0-9-]+$/);
  const version = await api(base + '/versions/' + id);
  expect(worker + ' version.id', version?.id, id);
  list(worker + ' resources.bindings', version.resources?.bindings);
  return version;
}

function binding(bindings, name, type) {
  const found = bindings.filter(item => item?.name === name);
  expect(name + ' binding count', found.length, 1);
  expect(name + ' binding.type', found[0].type, type);
  return found[0];
}

export async function checkLane(api, registration, command) {
  const base = '/workers/scripts/' + registration.workerName;
  let bindings;
  if (command === 'park' || command === 'delete') {
    // A known main version proves the account without relying on the order of deployments.
    const version = await api(base + '/versions/' + registration.servingVersion);
    expect('registered main version.id', version.id, registration.servingVersion);
    if (command === 'park') return [];
    bindings = list('main settings.bindings', (await api(base + '/settings')).bindings);
  } else {
    const version = await currentVersion(api, registration.workerName);
    expect('main serving version', version.id, registration.servingVersion);
    bindings = version.resources.bindings;
  }
  requireState(bindings.length, 'Empty main binding inventory. Cannot confirm the main Worker identity or unbind.');
  if (command !== 'delete') {
    const db = binding(bindings, 'AUTH_DB', 'd1');
    const state = binding(bindings, 'TAG_STATE', 'durable_object_namespace');
    expect('main AUTH_DB.id', db.id ?? db.database_id, registration.authDatabaseId);
    expect('main TAG_STATE.class_name', state.class_name, 'TagStateStore');
    expect('main TAG_STATE.namespace_id', state.namespace_id ?? state.id ?? registration.workerName + ':TagStateStore',
      registration.bindingIdentities.TAG_STATE);
  }
  const name = registration.workerName + '-native-engine';
  for (const item of bindings) {
    requireState(typeof item?.name === 'string', 'Missing main binding.name.');
    if (command !== 'delete' && item.name === 'CHICKPEA_TENANCY') expect('main CHICKPEA_TENANCY', item.text, 'standalone');
    if (command === 'delete' && (item.name === 'ENGINE' || item.script_name === name || item.service === name)) {
      throw new CompanionError('Main is still bound to the companion. Deploy main from this branch without CHICKPEA_DEPLOY_NATIVE_ENGINE before delete.');
    }
  }
  return bindings;
}

export async function application(api, name) {
  const apps = list('applications', await api('/containers/applications?name=' + name + '-app'));
  requireState(apps.length <= 1, 'Expected at most one application, saw ' + apps.length + '.');
  if (!apps.length) return null;
  expect('application.name', apps[0]?.name, name + '-app');
  matches('application.id', apps[0].id, /^[a-f0-9-]{32,36}$/i);
  return apps[0];
}

function requireObject(field, value) {
  requireState(value && typeof value === 'object' && !Array.isArray(value), field + ' expected an object, saw ' + observed(value));
}

function checkDisabled(field, value) {
  if (value === undefined) return;
  requireObject(field, value);
  if (value.enabled !== undefined) expect(field + '.enabled', value.enabled, false);
}

async function checkExposure(api, name, environment) {
  const base = '/workers/services/' + name + '/environments/' + environment;
  const subdomain = await api(base + '/subdomain');
  expect('subdomain.enabled', subdomain?.enabled, false);
  expect('subdomain.previews_enabled', subdomain?.previews_enabled, false);
  expect('public exposure routes.length', list('routes', await api(base + '/routes')).length, 0);
  const domains = await api('/workers/domains/records?page=0&per_page=5&service=' + name + '&environment=' + environment);
  expect('public exposure domains.length', list('domains', domains).length, 0);
  const settings = await api('/workers/scripts/' + name + '/settings');
  expect('settings.logpush', settings.logpush, false);
  checkDisabled('settings.observability', settings.observability);
  checkDisabled('settings.observability.logs', settings.observability?.logs);
  checkDisabled('settings.observability.traces', settings.observability?.traces);
  expect('settings.tail_consumers.length', list('settings.tail_consumers', settings.tail_consumers).length, 0);
  if (settings.streaming_tail_consumers !== undefined) {
    expect('settings.streaming_tail_consumers.length', list('settings.streaming_tail_consumers', settings.streaming_tail_consumers).length, 0);
  }
  if (settings.upload_source_maps !== undefined) expect('settings.upload_source_maps', settings.upload_source_maps, false);
}

export async function inspect(api, name, repository, expected, { allowLegacy = false, onVersion } = {}) {
  const service = await api('/workers/services/' + name, 'GET', { missing: true });
  const app = await application(api, name);
  const report = { name, exists: Boolean(service), application: app && { name: app.name, scheduling_policy: app.scheduling_policy } };
  if (expected) {
    expect('companion service exists', report.exists, true);
    expect('container application exists', Boolean(app), true);
  }
  if (!service) {
    if (app) expect('application.scheduling_policy', app.scheduling_policy, 'durable_object');
    return report;
  }
  expect('service.id', service.id, name);
  const environment = service.default_environment?.environment;
  matches('service.default_environment.environment', environment, /^[a-z0-9_-]+$/i);
  const tag = service.default_environment.script?.migration_tag;
  const legacy = allowLegacy && tag === 'v1';
  if (!legacy) expect('service.default_environment.script.migration_tag', tag, 'v2');
  const { resources, id } = await currentVersion(api, name);
  const engine = binding(resources.bindings, 'ENGINE', 'durable_object_namespace');
  expect('ENGINE.class_name', engine.class_name, 'NativeEngine');
  expect('ENGINE.script_name', engine.script_name ?? name, name);
  matches('ENGINE.namespace_id', engine.namespace_id, /^[a-f0-9-]{32,36}$/i);
  if (!legacy) {
    const owner = binding(resources.bindings, 'ENGINE_OWNER', 'durable_object_namespace');
    expect('ENGINE_OWNER.class_name', owner.class_name, 'EngineOwner');
    expect('ENGINE_OWNER.script_name', owner.script_name ?? name, name);
    matches('ENGINE_OWNER.namespace_id', owner.namespace_id, /^[a-f0-9-]{32,36}$/i);
    requireState(owner.namespace_id !== engine.namespace_id, 'ENGINE_OWNER must have a separate namespace.');
  }
  if (app) {
    expect('application.id', app.id, engine.namespace_id);
    expect('application.scheduling_policy', app.scheduling_policy, 'durable_object');
    expect('application.durable_objects.namespace_id', app.durable_objects?.namespace_id, engine.namespace_id);
  }
  const ring = resources.bindings.filter(item => item?.name?.startsWith(ringPrefix));
  const names = new Set(ring.map(item => item.name));
  requireState(!ring.length || (names.size === ring.length && names.has(currentSlot) && names.size === 2 && ring.some(item => memberSlot.test(item.name)) &&
    ring.every(item => ringSlot.test(item.name) && item.type === 'secret_text')), 'Invalid credential ring bindings.');
  if (expected?.ring) requireState(names.size === expected.ring.length && expected.ring.every(name => names.has(name)),
    'Credential ring binding mismatch.');
  binding(resources.bindings, secret, 'secret_text');
  const codex = resources.bindings.some(item => item.name === codexSecret);
  if (codex || expected?.codex) binding(resources.bindings, codexSecret, 'secret_text');
  const switches = resources.bindings.filter(item => item.name === codexSwitch);
  const codexPays = switches.length === 1 && switches[0].type === 'plain_text' && switches[0].text === 'on';
  requireState(!switches.length || codexPays, 'Invalid ' + codexSwitch + ' binding.');
  const vars = {};
  for (const key of ['CHICKPEA_TENANCY', 'CHICKPEA_NATIVE_ENGINES', 'CHICKPEA_ENGINE_UNTIL']) {
    vars[key] = binding(resources.bindings, key, 'plain_text').text;
    if (expected) expect(key + '.text', vars[key], expected.vars[key]);
  }
  expect('resources.bindings.length', resources.bindings.length, (legacy ? 5 : 6) + Number(codex) + switches.length + ring.length);
  expect('CHICKPEA_TENANCY.text', vars.CHICKPEA_TENANCY, 'standalone');
  const parked = vars.CHICKPEA_ENGINE_UNTIL === '0';
  if (parked) expect('CHICKPEA_NATIVE_ENGINES.text', vars.CHICKPEA_NATIVE_ENGINES, '[]');
  else {
    requireState(engineUntil(vars.CHICKPEA_ENGINE_UNTIL), 'Invalid CHICKPEA_ENGINE_UNTIL.text, saw ' + observed(vars.CHICKPEA_ENGINE_UNTIL));
    expect('CHICKPEA_NATIVE_ENGINES.text', vars.CHICKPEA_NATIVE_ENGINES, engineRoutes(vars.CHICKPEA_NATIVE_ENGINES));
  }
  const runtime = resources.script_runtime;
  requireObject('resources.script_runtime', runtime);
  // The versions created by parking through the API can omit containers.
  if (expected || !parked || runtime.containers !== undefined) {
    const containers = list('resources.script_runtime.containers', runtime.containers);
    expect('containers.length', containers.length, 1);
    expect('containers[0].name', containers[0]?.name, name + '-app');
    expect('containers[0].class_name', containers[0].class_name, 'NativeEngine');
    const image = containers[0].images?.engine;
    const field = 'containers[0].images.engine';
    if (expected) expect(field, image, expected.image);
    requireState(typeof image === 'string' && image.startsWith(repository + '@'), field + ' expected the claimed repository, saw ' + observed(image));
    matches(field + ' digest', image.slice(repository.length), /^@sha256:[a-f0-9]{64}$/);
    report.image = image.replace(repository, name + '-app');
  }
  const routed = JSON.parse(vars.CHICKPEA_NATIVE_ENGINES).some(route => route.engine === 'codex');
  requireState(codex === codexPays && (!codexPays || (!parked && !ring.length)) && (!routed || codexPays || ring.length > 0) &&
    (!expected || expected.codex === codexPays), 'Check ' + codexSwitch + ' and the Codex credential. Park before changing modes.');
  await checkExposure(api, name, environment);
  onVersion?.(id, codex, ring.find(item => memberSlot.test(item.name))?.name);
  return { ...report, publicRoute: false, vars, codexOperatorPaysIfUnconnected: codexPays,
    ...(routed || parked ? { codexMember: routed && ring.length > 0 } : {}), credentialRing: ring.length > 0 };
}
