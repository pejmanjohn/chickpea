import { isDeepStrictEqual } from 'node:util';

import { codexSwitch, engineMode, memberSelector, operatorSwitch } from './deploy-operator-secrets.mjs';
import { isQaTarget, QA_TARGETS } from '../../src/config/qa-targets.ts';
import { companionRoutes as parseEngineRoutes } from '../../src/sandbox/native/engine-spec.ts';

export function engineRoutes(raw) {
  const routes = parseEngineRoutes(raw);
  if (!routes.length || routes.length > 16 || new Set(routes.map(route => route.ownerMembershipId)).size !== 1) {
    throw new Error('CHICKPEA_NATIVE_ENGINES must select 1 to 16 distinct Agents for one owner.');
  }
  return JSON.stringify(routes);
}

export function fundedEngineRoutes(env, mode) {
  const routes = engineRoutes(env.CHICKPEA_NATIVE_ENGINES);
  if (!mode.codexPays && !mode.slot && JSON.parse(routes).some(route => route.engine === 'codex')) {
    throw new Error('Codex routes require ' + codexSwitch + '=on or a dedicated member slot on both deploy commands.');
  }
  return routes;
}

export function assertEngineInputs(env) {
  if (memberSelector in env || [operatorSwitch, codexSwitch].some(key => key in env && (env[key] !== 'on' ||
      !isQaTarget(env.CHICKPEA_DEPLOY_TARGET) || (env.CHICKPEA_TENANCY ?? 'standalone') !== 'standalone'))) {
    throw new Error('Invalid native engine funding mode.');
  }
  if ('NATIVE_ENGINE_CODEX_AUTH' in env) throw new Error('NATIVE_ENGINE_CODEX_AUTH belongs only in a private companion secrets file.');
  if (Object.keys(env).some(key => /^CHICKPEA_(?:DEPLOY_)?(?:NATIVE_)?ENGINE_.*NAME$/.test(key))
    || env.NATIVE_ENGINE_CLAUDE_TOKEN !== undefined) {
    throw new Error(env.NATIVE_ENGINE_CLAUDE_TOKEN !== undefined
      ? 'NATIVE_ENGINE_CLAUDE_TOKEN belongs only in a private companion secrets file.'
      : 'The companion name is derived from the lane. Remove engine name overrides.');
  }
  if (env.CHICKPEA_DEPLOY_NATIVE_ENGINE !== undefined && env.CHICKPEA_DEPLOY_NATIVE_ENGINE !== 'on') {
    throw new Error('CHICKPEA_DEPLOY_NATIVE_ENGINE must be on or unset.');
  }
}

export function companionName(env, authority) {
  assertEngineInputs(env);
  const { registration, claim } = authority ?? {};
  const target = env.CHICKPEA_DEPLOY_TARGET;
  if (!isQaTarget(target) || registration?.target !== target || claim?.target !== target || !claim.leaseNonce) {
    throw new Error('Native engine deployment requires a claimed standalone QA lane matching CHICKPEA_DEPLOY_TARGET.');
  }
  if (registration.role !== 'branch' || registration.installation || !registration.authDatabaseId) {
    throw new Error('Expected a branch lane with AUTH_DB and no installation.');
  }
  // The claimed registration names the lane's Worker. Lanes registered before
  // the chickpea-<lane>-live convention keep their names, so refuse by what a
  // lane Worker is never called. The length leaves room for the companion
  // suffix in a 63 character script name.
  const name = registration.workerName ?? '';
  if (!/^chickpea-[a-z0-9-]{1,40}$/.test(name) || /production|staging|cloud/.test(name)
    || QA_TARGETS.some(lane => lane !== target && name.includes(lane))
    || (env.CHICKPEA_DEPLOY_WORKER_NAME && env.CHICKPEA_DEPLOY_WORKER_NAME !== name)) {
    throw new Error(`Expected the claimed main Worker registered for ${target}.`);
  }
  for (const [key, value] of Object.entries({
    CHICKPEA_DEPLOY_STATE_MODE: 'permanent', CHICKPEA_TELEMETRY_ENVIRONMENT: 'test', CHICKPEA_TENANCY: 'standalone',
  })) {
    if ((env[key] ?? value) !== value) throw new Error(`Native engines require ${key}=${value}.`);
  }
  for (const key of ['CI', 'WORKERS_CI', 'WORKERS_CI_BUILD_UUID', 'CHICKPEA_INSTALLATION_LANE',
    'CHICKPEA_UPGRADE_CONTEXT', 'CHICKPEA_LOCAL_LANE', 'CLOUDFLARE_ENV']) {
    if (env[key]) throw new Error(`Native engines refuse ${key}.`);
  }
  return registration.workerName + '-native-engine';
}

function overlay(config, selected, env, authority) {
  assertEngineInputs(env);
  if (env.CHICKPEA_DEPLOY_NATIVE_ENGINE === undefined) {
    if (operatorSwitch in env || codexSwitch in env || env.CHICKPEA_NATIVE_ENGINES !== undefined) throw new Error('Engine routes require CHICKPEA_DEPLOY_NATIVE_ENGINE=on.');
    return;
  }
  const script_name = companionName(env, authority);
  if (selected?.stateMode !== 'permanent' || selected.target !== authority.registration.target
    || selected.authDatabaseId !== authority.registration.authDatabaseId
    || selected.workerName !== authority.registration.workerName || config.name !== selected.workerName
    || (config.vars?.CHICKPEA_TENANCY ?? 'standalone') !== 'standalone') {
    throw new Error('The native engine must match the claimed permanent standalone Worker.');
  }
  const mode = engineMode(env);
  const { id, pays, codexPays } = mode;
  return { id, pays, codexPays, binding: { name: 'ENGINE', class_name: 'NativeEngine', script_name }, routes: fundedEngineRoutes(env, mode) };
}

function checkMain(config, expected) {
  const bindings = (config.durable_objects?.bindings ?? []).filter(binding =>
    binding.name === 'ENGINE_OWNER' || binding.class_name === 'EngineOwner' ||
    binding.name === 'ENGINE' || binding.class_name === 'NativeEngine' || binding.script_name?.endsWith('-native-engine'));
  const vars = config.vars ?? {};
  if (!isDeepStrictEqual(bindings, expected ? [expected.binding] : [])
    || vars.CHICKPEA_NATIVE_ENGINES !== expected?.routes
    || vars[codexSwitch] !== (expected?.codexPays ? 'on' : undefined)
    || vars[memberSelector] !== expected?.id || vars[operatorSwitch] !== (expected?.pays ? 'on' : undefined)
    || ['ENGINE', 'NATIVE_ENGINE_CLAUDE_TOKEN', 'NATIVE_ENGINE_CODEX_AUTH', 'CHICKPEA_ENGINE_UNTIL', 'CHICKPEA_ENGINE_ACTIVATION'].some(key => key in vars)
    || config.services?.some(service => service.binding === 'ENGINE' || service.service?.endsWith('-native-engine')
      || service.entrypoint === 'EngineOutbound')
    || config.exports?.EngineOwner !== undefined
    || JSON.stringify(config.migrations ?? []).includes('"EngineOwner"')
    || config.containers?.some(container => container.class_name === 'EngineOwner')
    || config.exports?.NativeEngine !== undefined
    || JSON.stringify(config.migrations ?? []).includes('"NativeEngine"')
    || config.containers?.some(container => container.class_name === 'NativeEngine' || container.name?.endsWith('-native-engine-app'))) {
    throw new Error('Unsafe native engine resources on the main Worker.');
  }
}

export function applyNativeEngineOverlay(config, selected, env, authority) {
  checkMain(config);
  const expected = overlay(config, selected, env, authority);
  if (!expected) return;
  config.durable_objects ??= {};
  config.durable_objects.bindings ??= [];
  config.durable_objects.bindings.push(expected.binding);
  config.vars.CHICKPEA_NATIVE_ENGINES = expected.routes;
  if (expected.id) config.vars[memberSelector] = expected.id;
  if (expected.codexPays) config.vars[codexSwitch] = 'on';
  if (expected.pays) config.vars[operatorSwitch] = 'on';
}

export function validateNativeEngineOverlay(config, selected, env, authority) {
  checkMain(config, overlay(config, selected, env, authority));
}
