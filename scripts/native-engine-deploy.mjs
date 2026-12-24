#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';

import { acquireTargetLock, releaseOwnedTargetLock, targetLockPath } from '../qa/live/safety/lock.ts';
import { engineInstance, engineUntil } from '../src/sandbox/native/engine-config.ts';
import { probeLogs as runLogProbe } from './lib/native-engine-log-probe.mjs';
import { stageEngineImage } from './lib/engine-daemon-bundle.mjs';
import { assertEnvironmentReleaseAllowed, beginEnvironmentDeployment, completeEnvironmentDeployment,
  preflightEnvironmentMutation, readBoundedAuthorityJson, readEnvironmentDeployReceipt, resolveLaneAuthorityCredentials, recheckEnvironmentMutationAuthority } from './lib/environment-preflight.mjs';
import { assertLiveEnvironmentClaim, assertSafeEvidenceRoot, readEnvironmentTargetLockStatus } from './lib/environment-registry.mjs';
import { laneHoldUntil, openLaneDeployWindow, requireLaneLease } from './lib/lane-deploy-window.mjs';
import { assertEngineInputs, companionName, engineRoutes } from './lib/native-engine-profile.mjs';
import { application, checkLane, cloudflare, CompanionError, companionObservability, currentVersion, inspect, probeBinding, replaceFixture, requireState, secret } from './lib/native-engine-readback.mjs';
import { engineTransport, OPERATOR_SECRETS_ENV, retiredEngineInputs, ringPrefix } from './lib/deploy-operator-secrets.mjs';
import { inheritedHostChecks } from './lib/verification-host.mjs';
import { admitQaCandidate, recheckQaCandidate } from './lib/qa-candidate.mjs';
import { readPrivateJson, writePrivateJson, writePrivateText } from './lib/upgrade-receipt.mjs';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');
const parked = 'disabled-parked-native-engine';
const day = 86_400_000;

const inert = { CHICKPEA_TENANCY: 'standalone', CHICKPEA_NATIVE_ENGINES: '[]', CHICKPEA_ENGINE_UNTIL: '0' };
const commands = ['deploy', 'park', 'delete', 'remove-main-secret'];
const usage = `Usage: node scripts/native-engine-deploy.mjs plan | verify | park | delete | remove-main-secret [--secret NAME]
Deploy with npm run verify:host -- --wait-ms 300000 npm run deploy -- native-engine [--probe-logs]
Let running turns finish before deploying either Worker.
Set CHICKPEA_NATIVE_ENGINES to the installed clients, for example [{"engine":"claude-code"},{"engine":"codex"}].
Supply CHICKPEA_ENGINE_TRANSPORT_KEY in CHICKPEA_DEPLOY_SECRETS_FILE on both deployments.
Teardown in order. Park, deploy main without CHICKPEA_DEPLOY_NATIVE_ENGINE or CHICKPEA_NATIVE_ENGINES,
remove the transport secret from unbound main, then delete from this branch. Only then switch to a named branch at origin/main, restamp and restore the lane.
Resource or secret deletion requires the maintainer's grant.`;

function activeVars(env, now, expiresAt, sharedEnd = Infinity) {
  engineInstance(env.CHICKPEA_ENGINE_INSTANCE);
  const requested = engineUntil(env.CHICKPEA_ENGINE_UNTIL);
  requireState(requested > 0, 'Set CHICKPEA_ENGINE_UNTIL to a future epoch in milliseconds.');
  const claimEnd = Math.min(Date.parse(expiresAt), sharedEnd);
  const until = Math.min(requested, now + day, claimEnd);
  requireState(until - now >= 600_000,
    'Less than 10 minutes remain. Renew the hold and set CHICKPEA_ENGINE_UNTIL to a future epoch at least 10 minutes away.');
  const expiry = { iso: new Date(until).toISOString(), minutesFromNow: Math.floor((until - now) / 60_000),
    bound: until === claimEnd ? 'lane claim' : until === requested ? 'requested' : '24 hours' };
  const vars = { CHICKPEA_TENANCY: 'standalone', CHICKPEA_NATIVE_ENGINES: engineRoutes(env.CHICKPEA_NATIVE_ENGINES),
    CHICKPEA_ENGINE_UNTIL: String(until) };
  return { vars, expiry };
}

function configFor(name, account_id, vars, image, instance) {
  return {
    name, account_id, main: join(root, 'src/sandbox/native/engine-worker.ts'),
    compatibility_date: '2026-09-30', compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
    workers_dev: false, preview_urls: false, routes: [],
    observability: companionObservability,
    logpush: false, tail_consumers: [], streaming_tail_consumers: [], upload_source_maps: false,
    ...(instance === undefined ? {} : { define: { CHICKPEA_ENGINE_INSTANCE: JSON.stringify(instance) } }),
    vars, durable_objects: { bindings: [
      { name: 'ENGINE', class_name: 'NativeEngine' },
      { name: 'ENGINE_OWNER', class_name: 'EngineOwner' },
    ] },
    migrations: [
      { tag: 'v1', new_sqlite_classes: ['NativeEngine'] },
      { tag: 'v2', new_sqlite_classes: ['EngineOwner'] },
    ],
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
  try {
    acquireTargetLock(file, owner);
  } catch (error) {
    rmSync(header, { force: true });
    throw error;
  }
  return () => {
    releaseOwnedTargetLock(file, owner, header);
    rmSync(header, { force: true });
  };
}

export function runChild(command, args, options, window, interruption, {
  start = spawn, kill = process.kill, graceMs = 5000,
} = {}) {
  return new Promise((accept, reject) => {
    // Wrangler's launcher spawns the uploader. Signal just their private process group.
    const child = start(command, args, { ...options, detached: true });
    let escalate, timeout;
    function forward(signal) {
      if (!(child.pid > 1)) return;
      try { kill(-child.pid, signal); } catch (error) {
        if (error.code !== 'ESRCH') child.kill(signal);
      }
    }
    function stop() {
      forward(interruption.reason);
      escalate = setTimeout(() => forward('SIGKILL'), graceMs);
      timeout = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        reject(new CompanionError('Child exit unconfirmed after SIGKILL. Check for a late upload.'));
      }, graceMs + 2000);
    }
    function done() {
      clearTimeout(escalate);
      clearTimeout(timeout);
      interruption.removeEventListener('abort', stop);
    }
    interruption.addEventListener('abort', stop, { once: true });
    window?.watch(child);
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-2_000_000); });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => {
      if (stderr !== null) stderr = stderr.length + chunk.length > 128_000 ? null : stderr + chunk;
    });
    child.once('error', error => {
      if (child.pid) return;
      done();
      reject(error);
    });
    child.once('close', (status, signal) => { done(); accept({ status, signal, stdout: output, stderr }); });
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

function scrub(text, sensitive, stderr = false) {
  let safe = stripVTControlCharacters(String(text));
  for (const value of sensitive) {
    if (!value || typeof value !== 'string') continue;
    for (const form of [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value.toWellFormed()), Buffer.from(value).toString('base64')]) {
      safe = safe.replaceAll(form, '[redacted]');
    }
  }
  if (stderr) safe = safe.replace(/[\w+/=-]{32,}/g, '[redacted]');
  return safe.replace(/\b(?:bearer|basic)\s+[^\r\n]*/gi, '[redacted]')
    .replace(/(?:authorization|(?:api[_-]?)?(?:token|key|password|secret))["']?\s*[:=]\s*[^\r\n]*/gi, '[redacted]')
    .replace(/\b(?:sk-|xox[baprs]-|gh[pousr]_)[\w.-]+/gi, '[redacted]')
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ').trim();
}

function reason(error) {
  if (error?.code && /^[A-Z][A-Z_0-9]+$/.test(error.code)) return error.code;
  return error.message || error.name;
}

function parseOutput(raw, step) {
  try { return JSON.parse(raw); } catch { throw new CompanionError('Wrangler ' + step + ' returned invalid JSON.'); }
}

function interrupted(file, name, print) {
  if (!existsSync(file)) return;
  const record = readPrivateJson(file, { label: 'Companion status' });
  if (record.finishedAt !== undefined) return;
  const { command, CHICKPEA_ENGINE_UNTIL, startedAt } = record;
  requireState(commands.includes(command) && name === record.name && /^\d+$/.test(CHICKPEA_ENGINE_UNTIL)
    && Number.isSafeInteger(startedAt), 'Invalid unfinished companion status.');
  print({ interrupted: { command, name, CHICKPEA_ENGINE_UNTIL, startedAt } });
}

async function park(api, name, record, sleep, probe = false) {
  const base = '/workers/scripts/' + name;
  const inventory = await api(base + '/settings').catch(() => undefined);
  // Parking replaces all vars but leaves the uploaded code in place. Keep
  // the fixture marker, failing closed if we cannot inspect the bindings.
  const bindings = Array.isArray(inventory?.bindings) ? inventory.bindings : undefined;
  const mayBeFixture = probe || !bindings || bindings.some(item => item?.name === probeBinding);
  const parkedVars = mayBeFixture ? { ...inert, [probeBinding]: '1' } : inert;
  const slots = (bindings ?? []).flatMap(item =>
    typeof item?.name === 'string' && (item.name.startsWith(ringPrefix) ||
      retiredEngineInputs.includes(item.name) && item.type === 'secret_text') ? [item.name] : []);
  const disabled = { type: 'secret_text', name: secret, text: parked };
  // Remove spending authority first, even if the settings endpoint rejects the binding update.
  // Each PUT creates a version. Serialize them, attempting all even after a failed response.
  let failure;
  for (const replacement of [disabled, ...slots.map(name => ({ type: 'secret_text', name, text: parked }))]) {
    try { await api(base + '/secrets', 'PUT', { body: JSON.stringify(replacement) }); }
    catch (error) { failure ??= error; }
  }
  // Keep the owner binding on v2. A failed version lookup must not
  // prevent the original inert settings patch from being attempted.
  const lookup = () => api('/workers/services/' + name);
  const service = await lookup().catch(lookup).catch(() => undefined);
  const ownerBinding = service?.default_environment?.script?.migration_tag !== 'v1'
    ? [{ type: 'durable_object_namespace', name: 'ENGINE_OWNER', class_name: 'EngineOwner' }] : [];
  const body = new FormData();
  body.set('settings', JSON.stringify({ bindings: [
    { type: 'durable_object_namespace', name: 'ENGINE', class_name: 'NativeEngine' },
    // Keep an invalid transport sentinel. Omission alone need not remove a secret.
    ...ownerBinding, disabled,
    ...Object.entries(parkedVars).map(([name, text]) => ({ type: 'plain_text', name, text })),
  ] }));
  try {
    await api(base + '/settings', 'PATCH', { body });
  } catch (error) {
    if (failure) throw failure;
    throw new CompanionError('The token was replaced, but disabling the routes and deadline failed. ' + reason(error));
  }
  if (failure) throw failure;
  try {
    // The inert patch can preserve unnamed secrets. Delete only keys we
    // overwrote, once each, then poll the serving version, never the DELETE.
    const remove = async (key, label) => {
      try { await api(base + '/secrets/' + key, 'DELETE', { missing: 'cleanup' }); }
      catch (error) { throw new CompanionError(label + ' removal unconfirmed. ' + reason(error)); }
    };
    for (const slot of slots) await remove(slot, 'Credential ring');
    let after = await currentVersion(api, name);
    for (let retry = 0; retry < 4 && after.resources.bindings.some(item =>
      item.name?.startsWith(ringPrefix) || retiredEngineInputs.includes(item.name)); retry++) {
      await sleep(5000);
      after = await currentVersion(api, name);
    }
    const { resources, id } = after;
    requireState(!resources.bindings.some(item => item.name?.startsWith(ringPrefix)), 'Credential ring removal unconfirmed.');
    const transport = resources.bindings.filter(item => item.name === secret);
    requireState(transport.length === 1 && transport[0].type === 'secret_text', 'Could not confirm parked secret binding.');
    for (const [key, value] of Object.entries(parkedVars)) {
      const matches = resources.bindings.filter(item => item.name === key);
      requireState(matches.length === 1 && matches[0].type === 'plain_text' && matches[0].text === value,
        'Could not confirm parked ' + key + '.');
    }
    requireState(!resources.bindings.some(item => retiredEngineInputs.includes(item.name)), 'Retired binding removal unconfirmed.');
    record(id, true);
  } catch (error) {
    return { tokenReplaced: true, parked: false, readbackError: reason(error) };
  }
  return { tokenReplaced: true, parked: true, vars: parkedVars };
}

async function uploadSecret(directory, values, run, signals) {
  const file = join(directory, 'secrets.json');
  const cleanup = () => rmSync(file, { force: true });
  signals.once('exit', cleanup);
  try {
    writePrivateJson(file, values);
    await run(['deploy', '--secrets-file', file]);
  } finally {
    cleanup();
    signals.off('exit', cleanup);
  }
}

async function deleteCompanion({ api, name, account, run, print, sleep }) {
  const appName = name + '-app';
  const servicePath = '/workers/services/' + name;
  async function images() {
    const repos = parseOutput(await run(['containers', 'images', 'list', '--json', '--filter',
      '^(' + account + '/)?' + appName + '$'], true), 'containers images list');
    requireState(Array.isArray(repos) && repos.length <= 1 && repos.every(repo => repo?.name === appName),
      'Expected only the claimed companion image repository.');
    const tags = repos.length ? repos[0].tags : [];
    requireState(Array.isArray(tags) && tags.every(tag => typeof tag === 'string' && /^engine-[0-9a-z]+$/.test(tag)),
      'Unexpected tag in the companion image repository.');
    return tags.map(tag => appName + ':' + tag);
  }
  const app = await application(api, name);
  const tags = await images();
  let failure;
  try {
    if (app) {
      const exact = await api('/containers/applications/' + app.id);
      requireState(exact?.name === appName && exact.id === app.id, 'Application id does not resolve to the exact companion name.');
      await api('/containers/applications/' + app.id, 'DELETE');
      requireState(!await application(api, name), 'Container application still present.');
    }
    // force=false protects references from other Workers even if the lane was just unbound.
    await api(servicePath + '?force=false', 'DELETE', { missing: 'cleanup' });
    requireState(!await api(servicePath, 'GET', { missing: 'cleanup' }), 'Companion Worker still present.');
    for (const tag of tags) await run(['containers', 'images', 'delete', tag, '--skip-confirmation']);
  } catch (error) {
    failure = error;
  }
  try {
    let remaining;
    // The registry listing can trail a successful image delete by about a minute.
    for (let retry = 0; ; retry++) {
      remaining = { name, exists: Boolean(await api(servicePath, 'GET', { missing: 'cleanup' })),
        application: (await application(api, name))?.name ?? null, images: await images() };
      if (failure || remaining.exists || remaining.application || !remaining.images.length || retry === 12) break;
      await sleep(10_000);
    }
    print(remaining);
    requireState(!remaining.exists && !remaining.application && !remaining.images.length, 'Companion resources remain.');
  } catch (error) {
    if (!failure) throw error;
    throw new CompanionError(reason(failure) + ' Inventory: ' + reason(error));
  }
  if (failure) throw failure;
}

// A secret DELETE can activate a new main version. Preserve the serving stamp and publish
// its updated version through the same lock, authority readback and receipt as a main deploy.
export async function mainSecretMutation(target, registration, worktree) {
  const options = { ...worktree, projectRoot: root };
  const preflight = await preflightEnvironmentMutation(target, options);
  const receipt = readEnvironmentDeployReceipt(registration.evidenceRoot);
  const metadata = { ...preflight.deploymentMetadata, registryRevision: receipt.registryRevision };
  requireState(!preflight.schemaAdvancement && receipt.activeVersion === registration.servingVersion
    && Object.entries(metadata).every(([key, value]) => receipt[key] === value),
  'Deploy unbound main from this branch under the current claim before remove-main-secret.');
  const stamped = { ...preflight, deploymentMetadata: metadata };
  const mutationLease = beginEnvironmentDeployment(stamped, options);
  return {
    intentDigest: mutationLease.intentDigest,
    recheck: () => recheckEnvironmentMutationAuthority(stamped, { ...options, mutationLease }),
    complete: (deployedVersion, window) => completeEnvironmentDeployment(stamped, {
      ...options, deployedVersion, mutationLease,
      ...(window && { commitSharedReceipt: receipt => window.commit(receipt) }),
    }),
  };
}

// Secret deletion has no fresh deploy activation capability. Poll the
// authenticated authority for the same healthy
// gateway version required by deploy-with-epilogue, then complete exactly once.
async function waitForMainAuthority(target, version, { env, now, sleep, fetchImpl, fence, interruption, window }) {
  const { token, url } = resolveLaneAuthorityCredentials(target, { env });
  const endpoint = new URL(url);
  requireState(token && endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.hash,
    'Invalid lane authority.');
  const configured = Number(env.CHICKPEA_DEPLOY_READINESS_TIMEOUT_MS);
  const timeout = Number.isFinite(configured) && configured > 0 ? Math.min(configured, 600_000) : 360_000;
  const deadline = now() + Math.min(timeout, window?.remainingMs() ?? Infinity);
  while (now() < deadline) {
    fence();
    const remaining = deadline - now();
    if (remaining <= 0) break;
    try {
      const response = await fetchImpl(url, {
        headers: { Authorization: 'Bearer ' + token }, redirect: 'error',
        signal: AbortSignal.any([interruption, AbortSignal.timeout(Math.ceil(Math.min(10_000, remaining)))]),
      });
      if (response.ok) {
        const live = await readBoundedAuthorityJson(response);
        if (live?.target === target && live.transportAuthority?.versionId === version &&
            live.transportAuthority.healthy === true && now() < deadline) return;
      } else await response.body?.cancel();
    } catch {
      // The gateway may still be reconnecting. Never print a provider response.
    }
    const delay = Math.min(2000, deadline - now());
    if (delay > 0) await sleep(delay, undefined, { signal: interruption });
  }
  throw new CompanionError('Current-version gateway authority did not settle in time.');
}

export async function nativeEngineCommand(args, {
  env = process.env, now = Date.now, print = value => console.log(JSON.stringify(value, null, 2)),
  claim = assertLiveEnvironmentClaim, checkIdle = assertEnvironmentReleaseAllowed, lease = requireLaneLease, openWindow = openLaneDeployWindow,
  admit = admitQaCandidate, recheck = recheckQaCandidate, child = runChild, fetchImpl = fetch, signals = process,
  probeLogs = runLogProbe, beginMain = mainSecretMutation, holdUntil = laneHoldUntil, sleep = wait,
} = {}) {
  const [command, flag, file] = args;
  if (command === '--help' && args.length === 1) return print(usage);
  const deploy = command === 'deploy';
  const probe = deploy && args.length === 2 && flag === '--probe-logs';
  const plan = command === 'plan';
  const remove = command === 'remove-main-secret';
  const explicitRemoval = remove && args.length === 3 && flag === '--secret' &&
    ([secret, 'NATIVE_ENGINE_CLAUDE_TOKEN', 'NATIVE_ENGINE_CODEX_AUTH'].includes(file) ||
      /^CHICKPEA_CREDENTIAL_KEY_ENGINE_[A-Z0-9_]{1,57}$/.test(file));
  const removal = explicitRemoval ? file : secret;
  const mutating = commands.includes(command);
  requireState((mutating || plan || command === 'verify') && (args.length === 1 || explicitRemoval || probe), usage);
  assertEngineInputs(env);
  const target = env.CHICKPEA_DEPLOY_TARGET;
  const worktree = { worktreePath: root, ownerHeadMayMove: !deploy && !remove };
  const reclaim = 'Stop cleanup. From the owning worktree run npm run env -- wait-claim ' + target
    + ' --timeout-ms 0 --poll-ms 1000 --worktree "$(pwd -P)"';
  function owned(action) {
    try { return action(); } catch (error) {
      if (command !== 'park' || !/^(amber|cobalt|violet)$/.test(target)) throw error;
      throw new CompanionError(reason(error) + '. ' + reclaim);
    }
  }
  const authority = owned(() => claim(target, worktree));
  const { registration } = authority;
  const name = companionName(env, authority);
  const evidence = assertSafeEvidenceRoot(registration.evidenceRoot);
  requireState(evidence !== root && !evidence.startsWith(root + sep), 'Companion evidence must be outside the checkout.');
  const statusPath = join(evidence, 'native-engine-status.json');
  const pending = join(evidence, 'deploy-intent.json');
  if (!mutating) interrupted(statusPath, name, print);
  const appName = name + '-app';
  const lane = { target, ...worktree };
  const sharedEnd = plan ? holdUntil(lane) : undefined;
  const material = plan || deploy ? engineTransport(env) : undefined;
  if (material) {
    const path = env[OPERATOR_SECRETS_ENV];
    requireState(isAbsolute(path) && !realpathSync(path).startsWith(root + sep), 'Use a private secrets file outside the checkout.');
  }
  const requested = plan || deploy ? activeVars(env, now(), authority.claim.expiresAt, sharedEnd) : undefined;
  if (requested) requireState(!JSON.stringify(requested).includes(material), 'Do not supply the transport key in variables.');
  if (plan) {
    print({ name, transportKeySupplied: true, application: appName, scheduling_policy: 'durable_object', publicRoute: false, ...requested,
      steps: ['Check the claimed account and lane', 'Build and push the staged engine image', 'Recompute expiry against the request, 24 hours and the lane claim',
        'Deploy by digest with a private secrets file', 'Verify the serving companion'] });
    return;
  }
  const values = { [secret]: material };
  const sensitive = material ? [material] : [];
  const containsSecret = value => sensitive.some(part => value.includes(part));
  if (mutating) owned(() => lease(lane));
  const admission = deploy ? admit(root) : undefined;
  const temp = realpathSync(tmpdir());
  requireState(temp !== root && !temp.startsWith(root + sep), 'Select a temporary directory outside the checkout.');
  const directory = mkdtempSync(join(temp, 'chickpea-companion-'));
  const configPath = join(directory, 'wrangler.json');
  let unlock, window, mainMutation, removedVersion;
  let account = env.CLOUDFLARE_ACCOUNT_ID;
  // Cloudflare redacts secret_text. Only attribute a write to the exact serving version.
  const receipt = join(evidence, 'native-engine-secret-status.json');
  const record = (id, parked) => writePrivateJson(receipt, { name, id, parked });
  const redactions = [...sensitive, env.CLOUDFLARE_API_TOKEN];
  let parking = command === 'park';
  let uploading = false;
  const status = { command, name, CHICKPEA_ENGINE_UNTIL: '0', startedAt: now() };
  const controller = new AbortController();
  const interruption = controller.signal;
  const handlers = mutating ? Object.entries({ SIGINT: 130, SIGHUP: 129, SIGTERM: 143 }).map(([signal, code]) => {
    const stop = () => {
      if (interruption.aborted) return;
      signals.exitCode = code;
      controller.abort(signal);
    };
    signals.on(signal, stop);
    return [signal, stop];
  }) : [];
  function checkInterrupted() {
    requireState(!interruption.aborted, 'Interrupted by ' + interruption.reason + '.');
  }
  function fence() {
    if (!mutating) return;
    if (!parking) checkInterrupted();
    const current = owned(() => claim(target, parking ? { ...worktree, ownerHeadMayMove: true } : worktree));
    requireState(current.claim.leaseNonce === authority.claim.leaseNonce, 'The lane lease nonce changed.' + (parking ? ' ' + reclaim : ''));
    requireState(companionName(env, current) === name, 'The claimed companion name changed.');
    requireState(current.registration.servingVersion === registration.servingVersion, 'The registered main Worker version changed.');
    if (mainMutation) mainMutation.recheck();
    else if (!parking && command !== 'delete') {
      requireState(isDeepStrictEqual(current.registration, registration), 'The lane registration changed.');
      requireState(current.claim.claimedRevision === authority.claim.claimedRevision, 'The claimed revision changed.');
      if (admission) recheck(admission);
    }
    requireState(!window?.ended(), 'The lane deployment window ended.');
  }
  async function run(argv, inventory = false) {
    checkInterrupted();
    if (!inventory) fence();
    const childEnv = childEnvironment(env, account);
    if (deploy) requireState(!Object.values(childEnv).some(containsSecret),
      'Do not supply the companion secret in the environment.');
    if (argv[0] === 'deploy') uploading = true;
    const result = await child(process.execPath, [wrangler, ...argv, '--config', configPath], {
      cwd: directory, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
    }, inventory ? undefined : window, interruption);
    checkInterrupted();
    if (result.error || result.status !== 0) {
      const step = argv[0] === 'containers' ? argv.slice(0, argv[1] === 'images' ? 3 : 2).join(' ') : argv[0];
      const detail = scrub(result.stderr ?? 'No bounded stderr available.', redactions, true).slice(0, 2000);
      throw new CompanionError(`Wrangler ${step} failed (${result.signal ?? result.error?.code ?? result.status}). ${detail}`);
    }
    return result.stdout;
  }
  try {
    if (parking) {
      const pendingMainIntent = existsSync(pending);
      const { status: targetLock } = readEnvironmentTargetLockStatus(evidence, { host: hostname() });
      if (pendingMainIntent || targetLock !== 'clear') print({ pendingMainIntent, targetLock });
      requireState(targetLock !== 'live', 'TARGET_LOCK_LIVE');
      if (targetLock === 'clear') unlock = lockLane(registration);
    } else if (mutating) {
      checkIdle(target, worktree);
      if (!remove) unlock = lockLane(registration);
    }
    if (!account) {
      writePrivateJson(configPath, { name });
      const identity = parseOutput(await run(['whoami', '--json']), 'whoami');
      requireState(identity?.accounts?.length === 1, 'Select the lane account with CLOUDFLARE_ACCOUNT_ID.');
      account = identity.accounts[0]?.id;
    }
    requireState(/^[a-f0-9]{32}$/.test(account), 'Invalid Cloudflare account.');
    redactions.push(account);
    writePrivateJson(configPath, { name, account_id: account });
    const auth = parseOutput(await run(['auth', 'token', '--json']), 'auth token');
    const api = cloudflare(account, auth, fetchImpl, fence);
    redactions.push(auth.token);
    const main = await checkLane(api, registration, command);
    checkInterrupted();
    const repository = 'registry.cloudflare.com/' + account + '/' + appName;
    const bound = main.some(item => item.name === 'ENGINE');
    if (deploy || command === 'verify') {
      const secrets = await api('/workers/scripts/' + registration.workerName + '/secrets');
      requireState(Array.isArray(secrets) && secrets.every(item => typeof item?.name === 'string'), 'Invalid main secret inventory.');
      requireState(![...main, ...secrets].some(item => retiredEngineInputs.includes(item.name)), 'Retired engine binding remains on main.');
      const slots = main.filter(item => item.name === secret);
      requireState(slots.length <= 1 && (!slots.length || slots[0].type === 'secret_text') &&
        (!bound || slots.length === 1 && secrets.some(item => item.name === secret)), 'Main transport binding mismatch.');
    }
    if (command === 'verify') {
      const report = await inspect(api, name, repository, undefined, { onVersion(id, parked) {
        const saved = existsSync(receipt) && readPrivateJson(receipt, { label: 'Secret write receipt' });
        requireState(saved?.name === name && saved.id === id && saved.parked === parked,
          'No matching transport receipt for this version. Run verify on the deploying machine.');
      } });
      requireState(report.exists === Boolean(report.application), report.exists
        ? 'Missing companion container application.' : 'Orphan companion application. Run delete after unbinding main.');
      if (report.vars && report.vars.CHICKPEA_ENGINE_UNTIL !== '0' && bound) {
        const routes = main.filter(item => item.name === 'CHICKPEA_NATIVE_ENGINES');
        requireState(routes.length === 1 && routes[0].type === 'plain_text' && routes[0].text === report.vars.CHICKPEA_NATIVE_ENGINES,
          'Main and companion CHICKPEA_NATIVE_ENGINES differ.');
      }
      print({ ...report, mainBound: bound, mainTransportBinding: main.some(item => item.name === secret) });
      return;
    }
    const mainWorkerSecrets = { [removal]: main.some(item => item.name === removal) };
    if (remove) {
      requireState(!bound, 'Deploy unbound main before removing a secret.');
      if (!mainWorkerSecrets[removal]) return print({ mainWorkerSecrets });
      requireState(main.filter(item => item.name === removal).length === 1 && main.some(item => item.name === removal && item.type === 'secret_text'),
        'Only the exact ' + removal + ' secret_text binding can be removed.');
      mainMutation = await beginMain(target, registration, worktree);
    }
    checkInterrupted();
    // Companion changes never publish or settle a main deployment intent.
    window = owned(() => openWindow({ ...lane, preserveIntent: !remove, intent: { claimNonce: authority.claim.leaseNonce,
      sourceRevision: authority.claim.claimedRevision, schemaGeneration: registration.schemaGeneration,
      priorServingVersion: registration.servingVersion, priorSchemaGeneration: registration.schemaGeneration,
      setupFlowUnprovenSince: null } }));
    writePrivateJson(statusPath, status);
    if (remove) {
      await api('/workers/scripts/' + registration.workerName + '/secrets/' + removal, 'DELETE');
      let after = await currentVersion(api, registration.workerName);
      for (let retry = 0; retry < 4 && after.resources.bindings.some(item => item.name === removal); retry++) {
        await sleep(5000, undefined, { signal: interruption });
        fence();
        after = await currentVersion(api, registration.workerName);
      }
      requireState(!after.resources.bindings.some(item => item.name === removal), 'Removed secret is still present on main.');
      removedVersion = after.id;
      await waitForMainAuthority(target, removedVersion, { env, now, sleep, fetchImpl, fence, interruption, window });
      fence();
      await mainMutation.complete(removedVersion, window);
      print({ mainWorkerSecrets: { [removal]: false } });
    } else if (parking) {
      const result = await park(api, name, record, sleep);
      if (!result.parked) {
        print({ name, tokenReplaced: true, parked: false });
        throw new CompanionError('The token was replaced but parked settings are unconfirmed. ' + result.readbackError);
      }
      print({ name, ...result });
    } else if (command === 'delete') {
      await deleteCompanion({ api, name, account, run, print, sleep: ms => sleep(ms, undefined, { signal: interruption }) });
    } else {
      const before = await inspect(api, name, repository, undefined, { allowLegacy: true });
      requireState(!before.application || before.exists, 'Delete the orphan companion application before deploying.');
      const image = await buildImage(run, appName, repository, now);
      const end = holdUntil(lane);
      const current = claim(target, worktree);
      const { vars, expiry } = activeVars(env, now(), current.claim.expiresAt, end);
      requireState(!Object.values(vars).some(containsSecret), 'Do not supply the transport key in variables.');
      status.CHICKPEA_ENGINE_UNTIL = vars.CHICKPEA_ENGINE_UNTIL;
      writePrivateJson(statusPath, status);
      print({ expiry });
      const config = configFor(name, account, vars, image, env.CHICKPEA_ENGINE_INSTANCE);
      const publish = async (main, fixture = false) => {
        writePrivateJson(configPath, { ...config, main, vars: fixture ? { ...vars, [probeBinding]: '1' } : vars });
        await uploadSecret(directory, values, run, signals);
        return inspect(api, name, repository, { image, vars, fixture }, { onVersion: record });
      };
      let report;
      try {
        if (probe) {
          await publish(join(root, 'scripts/fixtures/native-engine-log-worker.mjs'), true);
          await probeLogs({ directory, account, api, name, fence });
          print({ companionLogProbe: 'passed' });
        }
        report = await publish(config.main);
        fence();
        window?.commit(null);
      } catch (error) {
        if (!uploading) throw error;
        parking = true;
        let outcome;
        try {
          const result = await park(api, name, record, sleep, probe);
          outcome = result.parked ? 'Automatic park succeeded.'
            : 'Automatic park failed verification. The token was replaced. ' + result.readbackError + ' Verify immediately.';
        } catch (failure) {
          outcome = 'Automatic park failed. ' + reason(failure)
            + (/^PUT .* returned HTTP 404/.test(reason(failure)) ? ' No companion Worker found. Verify before retrying.' : ' Run park immediately.');
        }
        throw new CompanionError(reason(error) + '\n' + outcome + (probe ? '\n' + replaceFixture : ''));
      }
      print(report);
    }
    checkInterrupted();
    if (!remove && !deploy) {
      fence();
      window?.commit(null);
    }
    writePrivateJson(statusPath, { ...status, finishedAt: now() });
  } catch (error) {
    if (interruption.aborted) writePrivateJson(statusPath, { ...status, interrupted: interruption.reason });
    const recovery = removedVersion
      ? ' The main secret is already removed. Only reconciliation is needed. Run npm run env -- reconciliation ' + target + '.'
      : mainMutation ? ' Run npm run env -- reconciliation ' + target + ' before retrying.' : '';
    throw new CompanionError(scrub(reason(error), redactions) + recovery);
  } finally {
    for (const [signal, stop] of handlers) signals.off(signal, stop);
    window?.abort();
    rmSync(directory, { recursive: true, force: true });
    unlock?.();
  }
}

export async function runCompanionCli(args) {
  delete process.env.WRANGLER_CI_OVERRIDE_NAME;
  try {
    if (args[0] === 'deploy') requireState(inheritedHostChecks(), 'Companion builds need a verify:host reservation. ' + usage);
    await nativeEngineCommand(args, { print: value => console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2)) });
  } catch (error) {
    console.error(reason(error));
    process.exitCode ||= 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === 'deploy') {
    console.error('Use the guarded npm run deploy wrapper for companion uploads. ' + usage);
    process.exitCode = 1;
  } else await runCompanionCli(args);
}
