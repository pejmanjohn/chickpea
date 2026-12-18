#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { acquireTargetLock, releaseOwnedTargetLock, targetLockPath } from '../qa/live/safety/lock.ts';
import { engineUntil } from '../src/sandbox/native/engine-config.ts';
import { stageEngineImage } from './lib/engine-daemon-bundle.mjs';
import { assertEnvironmentReleaseAllowed } from './lib/environment-preflight.mjs';
import { assertLiveEnvironmentClaim, assertSafeEvidenceRoot } from './lib/environment-registry.mjs';
import { openLaneDeployWindow, requireLaneLease } from './lib/lane-deploy-window.mjs';
import { assertEngineInputs, companionName, engineRoutes } from './lib/native-engine-profile.mjs';
import { admitQaCandidate, recheckQaCandidate } from './lib/qa-candidate.mjs';
import { readPrivateJson, writePrivateJson, writePrivateText } from './lib/upgrade-receipt.mjs';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');
const secret = 'NATIVE_ENGINE_CLAUDE_TOKEN';
const parked = 'disabled-parked-native-engine';
const day = 86_400_000;

class CompanionError extends Error {}

function requireState(ok, message) {
  if (!ok) throw new CompanionError(message);
}

function activeVars(env, now) {
  const until = engineUntil(env.CHICKPEA_ENGINE_UNTIL);
  requireState(until > now && until <= now + day, 'Set CHICKPEA_ENGINE_UNTIL to epoch milliseconds within the next 24 hours.');
  return { CHICKPEA_TENANCY: 'standalone', CHICKPEA_NATIVE_ENGINES: engineRoutes(env.CHICKPEA_NATIVE_ENGINES),
    CHICKPEA_ENGINE_UNTIL: String(until) };
}

function planSecret(file) {
  requireState(isAbsolute(file) && !realpathSync(file).startsWith(root + sep), 'Use an absolute private secrets file outside the checkout.');
  let data;
  try {
    data = readPrivateJson(file, { label: 'The companion secrets file' });
  } catch {
    throw new CompanionError('Use an owner-only private JSON file in an owner-only directory.');
  }
  const value = data?.[secret];
  requireState(typeof value === 'string' && Object.keys(data).length === 1 && value.trim() && value === value.trim()
    && value !== parked && value.length <= 4096, 'Expected only a nonempty NATIVE_ENGINE_CLAUDE_TOKEN.');
  return value;
}

function configFor(name, account_id, vars, image) {
  return {
    name, account_id, main: join(root, 'src/sandbox/native/engine-worker.ts'),
    compatibility_date: '2026-09-30', compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
    workers_dev: false, preview_urls: false, routes: [],
    observability: { enabled: false, logs: { enabled: false, invocation_logs: false }, traces: { enabled: false } },
    logpush: false, tail_consumers: [], streaming_tail_consumers: [], upload_source_maps: false,
    vars, durable_objects: { bindings: [{ name: 'ENGINE', class_name: 'NativeEngine' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['NativeEngine'] }],
    containers: [{ name: name + '-app', class_name: 'NativeEngine', scheduling_policy: 'durable_object',
      images: { engine: { image } }, observability: { logs: { enabled: false } } }],
  };
}

function lockLane(registration) {
  const file = targetLockPath(registration.evidenceRoot);
  const owner = { runId: 'engine-' + randomUUID(), pid: process.pid, host: hostname(), startedAt: new Date().toISOString() };
  // Stale-lock recovery requires a run header even when there is no main deployment intent.
  const runs = join(registration.evidenceRoot, 'runs');
  mkdirSync(runs, { mode: 0o700, recursive: true });
  const header = join(assertSafeEvidenceRoot(runs), owner.runId + '.jsonl');
  writePrivateText(header, JSON.stringify({
    record: 'header', schemaVersion: 'chickpea-live-journal/v1', seq: 0, runId: owner.runId,
  }) + '\n');
  acquireTargetLock(file, owner);
  return () => releaseOwnedTargetLock(file, owner, header);
}

function runChild(command, args, options, window) {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, options);
    window?.watch(child);
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-2_000_000); });
    child.once('error', reject);
    child.once('close', status => accept({ status, stdout: output }));
  });
}

function childEnvironment(env, account) {
  const allowed = ['HOME', 'PATH', 'USER', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'CLOUDFLARE_API_TOKEN'];
  return {
    ...Object.fromEntries(allowed.filter(key => env[key]).map(key => [key, env[key]])),
    ...(account && { CLOUDFLARE_ACCOUNT_ID: account }),
    WRANGLER_WRITE_LOGS: 'false', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_SANITIZE: 'true', NO_COLOR: '1',
  };
}

function cloudflare(account, auth, fetchImpl, fence) {
  requireState(['oauth', 'api_token'].includes(auth?.type) && auth.token, 'Wrangler needs OAuth or an API token.');
  return async (path, method = 'GET', allowMissing = false) => {
    if (method !== 'GET') fence();
    const response = await fetchImpl('https://api.cloudflare.com/client/v4/accounts/' + account + path, {
      method, headers: { Authorization: 'Bearer ' + auth.token }, redirect: 'error', signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 404 && allowMissing) {
      if (path.startsWith('/containers/applications/')) return null;
      const body = await response.json();
      requireState(body.success === false && body.errors?.length === 1 && [10007, 10090, 10092].includes(body.errors[0].code),
        'Unable to establish whether the companion exists.');
      return null;
    }
    requireState(response.ok, 'Cloudflare request failed (' + response.status + ').');
    if (response.status === 204 && method === 'DELETE') return;
    const body = await response.json();
    requireState(body.success === true, 'Cloudflare did not confirm the request.');
    requireState(method === 'DELETE' || body.result != null, 'Cloudflare returned no resource data.');
    return body.result;
  };
}

async function currentVersion(api, worker) {
  const base = '/workers/scripts/' + worker;
  const live = (await api(base + '/deployments'))?.deployments?.[0]?.versions;
  requireState(live?.length === 1 && live[0].percentage === 100 && /^[a-zA-Z0-9-]+$/.test(live[0].version_id ?? ''),
    'Expected one active Worker version.');
  const version = await api(base + '/versions/' + live[0].version_id);
  requireState(version?.id === live[0].version_id && Array.isArray(version.resources?.bindings), 'Unreadable Worker version.');
  return version;
}

function binding(version, name, type) {
  const matches = version.resources.bindings.filter(item => item.name === name);
  requireState(matches.length === 1 && matches[0].type === type, 'Missing or ambiguous Worker binding.');
  return matches[0];
}

async function checkLane(api, registration, deleting) {
  const version = await currentVersion(api, registration.workerName);
  const db = binding(version, 'AUTH_DB', 'd1');
  const state = binding(version, 'TAG_STATE', 'durable_object_namespace');
  const bindings = version.resources.bindings;
  requireState(version.id === registration.servingVersion && (db.id ?? db.database_id) === registration.authDatabaseId
    && state.class_name === 'TagStateStore' && (state.namespace_id ?? state.id ?? registration.workerName + ':TagStateStore') === registration.bindingIdentities.TAG_STATE
    && !bindings.some(item => item.name === 'CHICKPEA_TENANCY' && item.text !== 'standalone'),
  'The selected account does not match the claimed standalone lane.');
  if (deleting) requireState(!bindings.some(item => item.name === 'ENGINE' || item.script_name === registration.workerName + '-native-engine'),
    'Unbind the companion from the main Worker before deletion.');
  return { [secret]: bindings.some(item => item.type === 'secret_text' && item.name === secret) };
}

async function inspect(api, name, repository) {
  const service = await api('/workers/services/' + name, 'GET', true);
  const appName = name + '-app';
  const apps = await api('/containers/applications?name=' + appName);
  requireState(Array.isArray(apps) && apps.length <= 1 && apps.every(app =>
    app.name === appName && app.scheduling_policy === 'durable_object' && /^[a-f0-9-]{32,36}$/i.test(app.id)
    && app.id === app.durable_objects?.namespace_id), 'Unexpected container application name, namespace or scheduling policy.');
  const app = apps[0];
  const application = app ? { name: app.name, scheduling_policy: app.scheduling_policy } : null;
  if (!service) return { report: { name, exists: false, application } };
  const environment = service.default_environment?.environment;
  requireState(service.id === name && /^[a-z0-9_-]+$/i.test(environment ?? '')
    && service.default_environment.script?.migration_tag === 'v1', 'Unexpected companion identity or migration.');
  const version = await currentVersion(api, name);
  const engine = binding(version, 'ENGINE', 'durable_object_namespace');
  const containers = version.resources.script_runtime?.containers;
  const image = containers?.[0]?.images?.engine;
  requireState(engine.class_name === 'NativeEngine' && (engine.script_name ?? name) === name
    && /^[a-f0-9-]{32,36}$/i.test(engine.namespace_id ?? '') && (!app || app.id === engine.namespace_id)
    && containers?.length === 1 && containers[0].name === appName && containers[0].class_name === 'NativeEngine'
    && typeof image === 'string' && image.startsWith(repository + '@') && /^@sha256:[a-f0-9]{64}$/.test(image.slice(repository.length))
    && version.resources.bindings.length === 5, 'Unexpected companion namespace, image or bindings.');
  if (!app) {
    const other = await api('/containers/applications/' + engine.namespace_id, 'GET', true);
    requireState(!other, 'Unexpected application for the engine namespace.');
  }
  binding(version, secret, 'secret_text');
  const text = key => binding(version, key, 'plain_text').text;
  const vars = {
    CHICKPEA_TENANCY: text('CHICKPEA_TENANCY'), CHICKPEA_NATIVE_ENGINES: text('CHICKPEA_NATIVE_ENGINES'),
    CHICKPEA_ENGINE_UNTIL: text('CHICKPEA_ENGINE_UNTIL'),
  };
  requireState(vars.CHICKPEA_TENANCY === 'standalone' && (vars.CHICKPEA_ENGINE_UNTIL === '0'
    ? vars.CHICKPEA_NATIVE_ENGINES === '[]'
    : engineUntil(vars.CHICKPEA_ENGINE_UNTIL) && engineRoutes(vars.CHICKPEA_NATIVE_ENGINES) === vars.CHICKPEA_NATIVE_ENGINES),
  'Unexpected companion variables.');
  const base = '/workers/services/' + name + '/environments/' + environment;
  const subdomain = await api(base + '/subdomain');
  const routes = await api(base + '/routes');
  const domains = await api('/workers/domains/records?page=0&per_page=5&service=' + name + '&environment=' + environment);
  requireState(subdomain?.enabled === false && subdomain.previews_enabled === false
    && Array.isArray(routes) && !routes.length && Array.isArray(domains) && !domains.length, 'Companion exposure detected or unknown.');
  return { id: app?.id, image, report: { name, exists: true, application, publicRoute: false, vars, image } };
}

async function buildImage(run, appName, repository, now) {
  const context = stageEngineImage(root);
  try {
    const tag = appName + ':engine-' + now().toString(36);
    await run(['containers', 'build', context, '--tag', tag]);
    // A separate push prints Docker's manifest digest even when an identical image already exists.
    const pushed = await run(['containers', 'push', tag]);
    const digests = [...pushed.matchAll(/\bdigest: (sha256:[a-f0-9]{64})\b/g)];
    requireState(digests.length === 1 && pushed.split(/\r?\n/).includes('Pushed image: ' + repository + ':' + tag.split(':')[1]),
      'The push did not identify the expected repository and one manifest digest.');
    return repository + '@' + digests[0][1];
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

async function deleteCompanion({ api, name, account, before, run, read, print }) {
  const appName = name + '-app';
  async function images() {
    const repos = JSON.parse(await run(['containers', 'images', 'list', '--json', '--filter', '^(' + account + '/)?' + appName + '$']));
    requireState(Array.isArray(repos) && repos.length <= 1 && repos.every(repo =>
      repo.name === appName && Array.isArray(repo.tags) && repo.tags.every(tag => /^engine-[0-9a-z]+$/.test(tag))),
    'Unexpected registry repository or tag.');
    return (repos[0]?.tags ?? []).map(tag => appName + ':' + tag);
  }
  const tags = await images();
  try {
    if (before.id) {
      await api('/containers/applications/' + before.id, 'DELETE');
      requireState(!(await read()).report.application, 'Container application still present.');
    }
    if (before.report.exists) {
      // Wrangler delete --force would also remove a Worker still bound by another script.
      await api('/workers/services/' + name + '?force=false', 'DELETE');
      requireState(!(await read()).report.exists, 'Companion Worker still present.');
    }
    for (const tag of tags) await run(['containers', 'images', 'delete', tag, '--skip-confirmation']);
  } finally {
    const remaining = { ...(await read()).report, images: await images() };
    print(remaining);
    requireState(!remaining.exists && !remaining.application && !remaining.images.length, 'Companion resources remain.');
  }
}

export async function nativeEngineCommand(args, {
  env = process.env, now = Date.now, print = value => console.log(JSON.stringify(value, null, 2)),
  claim = assertLiveEnvironmentClaim, checkIdle = assertEnvironmentReleaseAllowed, lease = requireLaneLease, openWindow = openLaneDeployWindow,
  admit = admitQaCandidate, recheck = recheckQaCandidate, child = runChild, fetchImpl = fetch,
} = {}) {
  const [command, flag, file] = args;
  const deploy = command === 'deploy';
  const plan = command === 'plan';
  const mutating = !plan && command !== 'verify';
  requireState(['plan', 'deploy', 'park', 'delete', 'verify'].includes(command)
    && (deploy ? args.length === 3 && flag === '--secrets-file' : args.length === 1),
  'Usage: native-engine-deploy.mjs plan | deploy --secrets-file PATH | park | delete | verify');
  assertEngineInputs(env);
  const target = env.CHICKPEA_DEPLOY_TARGET;
  const worktree = { worktreePath: root };
  const authority = claim(target, worktree);
  const { registration } = authority;
  const name = companionName(env, authority);
  requireState(name.endsWith('-native-engine') && name === registration.workerName + '-native-engine'
    && (!env.CHICKPEA_DEPLOY_WORKER_NAME || env.CHICKPEA_DEPLOY_WORKER_NAME === registration.workerName),
  'The companion name must match the claimed lane.');
  const vars = deploy || plan ? activeVars(env, now()) : {
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_NATIVE_ENGINES: '[]', CHICKPEA_ENGINE_UNTIL: '0',
  };
  const appName = name + '-app';
  if (plan) {
    print({ name, application: appName, scheduling_policy: 'durable_object', publicRoute: false, vars,
      steps: ['Check the claimed account and lane', 'Build and push the staged engine image', 'Deploy by digest with a private secrets file', 'Verify the serving companion'] });
    return;
  }
  const token = deploy ? planSecret(file) : parked;
  if (deploy) requireState(!JSON.stringify(vars).includes(token), 'Do not supply the companion secret in variables.');
  const lane = { target, ...worktree };
  if (mutating) lease(lane);
  const admission = deploy || command === 'park' ? admit(root) : undefined;
  const temp = realpathSync(tmpdir());
  requireState(temp !== root && !temp.startsWith(root + sep), 'Select a temporary directory outside the checkout.');
  const directory = mkdtempSync(join(temp, 'chickpea-companion-'));
  const configPath = join(directory, 'wrangler.json');
  let unlock, window;
  let account = env.CLOUDFLARE_ACCOUNT_ID;
  function fence() {
    if (!mutating) return;
    const current = claim(target, worktree);
    requireState(current.claim.leaseNonce === authority.claim.leaseNonce
      && current.claim.claimedRevision === authority.claim.claimedRevision
      && companionName(env, current) === name && isDeepStrictEqual(current.registration, registration),
    'The lane claim or registration changed.');
    if (admission) recheck(admission);
    requireState(!window?.ended(), 'The lane deployment window ended.');
  }
  async function run(argv) {
    fence();
    const childEnv = childEnvironment(env, account);
    if (deploy) requireState(!JSON.stringify(childEnv).includes(token), 'Do not supply the companion secret in the environment.');
    const result = await child(process.execPath, [wrangler, ...argv, '--config', configPath], {
      cwd: directory, env: childEnv, stdio: ['ignore', 'pipe', 'ignore'],
    }, window);
    requireState(!window?.ended() && !result.error && result.status === 0, 'Wrangler ' + argv[0] + ' failed. Verify the companion before retrying.');
    return result.stdout;
  }
  try {
    if (mutating) {
      checkIdle(target, worktree);
      unlock = lockLane(registration);
      window = openWindow({ ...lane, intent: { claimNonce: authority.claim.leaseNonce,
        sourceRevision: authority.claim.claimedRevision, schemaGeneration: registration.schemaGeneration,
        priorServingVersion: registration.servingVersion, priorSchemaGeneration: registration.schemaGeneration,
        setupFlowUnprovenSince: null } });
    }
    if (!account) {
      writePrivateJson(configPath, { name });
      const identity = JSON.parse(await run(['whoami', '--json']));
      requireState(identity.accounts?.length === 1, 'Select the lane account with CLOUDFLARE_ACCOUNT_ID.');
      account = identity.accounts[0].id;
    }
    requireState(/^[a-f0-9]{32}$/.test(account), 'Invalid Cloudflare account.');
    writePrivateJson(configPath, { name, account_id: account });
    const auth = JSON.parse(await run(['auth', 'token', '--json']));
    const api = cloudflare(account, auth, fetchImpl, fence);
    const mainWorkerSecrets = await checkLane(api, registration, command === 'delete');
    const repository = 'registry.cloudflare.com/' + account + '/' + appName;
    const read = () => inspect(api, name, repository);
    const before = await read();
    if (command === 'verify') {
      print({ ...before.report, mainWorkerSecrets });
      requireState(before.report.exists && before.id, 'Missing companion Worker or container application.');
      return;
    }
    requireState(!before.report.application || before.id, 'Cannot prove companion ownership of the application.');
    if (command === 'delete') {
      await deleteCompanion({ api, name, account, before, run, read, print });
    } else {
      const image = deploy ? await buildImage(run, appName, repository, now) : before.image;
      requireState(image, 'No serving companion image to park.');
      if (deploy) activeVars(env, now());
      writePrivateJson(configPath, configFor(name, account, vars, image));
      const upload = join(directory, 'secrets.json');
      const cleanup = () => rmSync(upload, { force: true });
      const signals = ['SIGINT', 'SIGHUP', 'SIGTERM'];
      for (const signal of signals) process.once(signal, cleanup);
      try {
        writePrivateJson(upload, { [secret]: token });
        await run(['deploy', '--secrets-file', upload]);
      } finally {
        for (const signal of signals) process.off(signal, cleanup);
        cleanup();
      }
      const after = await read();
      requireState(after.id && after.image === image && isDeepStrictEqual(after.report.vars, vars),
        'Companion readback did not match the deployment.');
      print(after.report);
    }
    fence();
    // Clear only the shared mutation window. The lane receipt belongs to the main Worker.
    window?.commit(null);
  } finally {
    window?.abort();
    rmSync(directory, { recursive: true, force: true });
    unlock?.();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  delete process.env.WRANGLER_CI_OVERRIDE_NAME;
  try {
    await nativeEngineCommand(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof CompanionError ? error.message : 'Companion operation failed. Check the lane claim, source and provider access.');
    process.exitCode = 1;
  }
}
