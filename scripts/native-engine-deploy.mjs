#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';

import { acquireTargetLock, releaseOwnedTargetLock, targetLockPath } from '../qa/live/safety/lock.ts';
import { engineUntil } from '../src/sandbox/native/engine-config.ts';
import { stageEngineImage } from './lib/engine-daemon-bundle.mjs';
import { assertEnvironmentReleaseAllowed, beginEnvironmentDeployment, completeEnvironmentDeployment,
  preflightEnvironmentMutation, readEnvironmentDeployReceipt, recheckEnvironmentMutationAuthority } from './lib/environment-preflight.mjs';
import { assertLiveEnvironmentClaim, assertSafeEvidenceRoot } from './lib/environment-registry.mjs';
import { openLaneDeployWindow, requireLaneLease } from './lib/lane-deploy-window.mjs';
import { assertEngineInputs, companionName, engineRoutes } from './lib/native-engine-profile.mjs';
import { application, checkLane, cloudflare, CompanionError, currentVersion, inspect, requireState, secret } from './lib/native-engine-readback.mjs';
import { inheritedHostChecks } from './lib/verification-host.mjs';
import { admitQaCandidate, recheckQaCandidate } from './lib/qa-candidate.mjs';
import { readPrivateJson, writePrivateJson, writePrivateText } from './lib/upgrade-receipt.mjs';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');
const parked = 'disabled-parked-native-engine';
const day = 86_400_000;

const inert = { CHICKPEA_TENANCY: 'standalone', CHICKPEA_NATIVE_ENGINES: '[]', CHICKPEA_ENGINE_UNTIL: '0' };
const commands = ['deploy', 'park', 'delete', 'remove-main-secret'];
const usage = `Usage: node scripts/native-engine-deploy.mjs plan | verify | park | delete | remove-main-secret
Deploy: npm run verify:host -- --wait-ms 300000 npm run deploy -- native-engine --secrets-file PATH
The dummy file contains only {"NATIVE_ENGINE_CLAUDE_TOKEN":"disabled-parked-native-engine"}.
For remove-main-secret, first deploy main from this branch without the engine flag to stamp its current claim.
Teardown: park, deploy main from this branch without CHICKPEA_DEPLOY_NATIVE_ENGINE or CHICKPEA_NATIVE_ENGINES,
then delete from this branch. Only then switch to a named branch at origin/main, restamp and restore the lane.
Token custody and resource or secret deletion require the maintainer's grant.`;

function activeVars(env, now, expiresAt, window) {
  const requested = engineUntil(env.CHICKPEA_ENGINE_UNTIL);
  requireState(requested > now, 'Set CHICKPEA_ENGINE_UNTIL to a future epoch in milliseconds.');
  const until = Math.min(requested, now + day, Date.parse(expiresAt), now + Math.floor(window?.remainingMs() ?? day));
  requireState(until > now, 'The lane claim or deployment window has expired.');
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
    && value.length <= 4096, 'Expected only a nonempty NATIVE_ENGINE_CLAUDE_TOKEN.');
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
  try {
    acquireTargetLock(file, owner);
  } catch (error) {
    rmSync(header, { force: true });
    throw error;
  }
  return () => releaseOwnedTargetLock(file, owner, header);
}

function runChild(command, args, options, window) {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, options);
    window?.watch(child);
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-2_000_000); });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => {
      if (stderr !== null) stderr = stderr.length + chunk.length > 128_000 ? null : stderr + chunk;
    });
    child.once('error', reject);
    child.once('close', (status, signal) => accept({ status, signal, stdout: output, stderr }));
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

async function park(api, name) {
  const base = '/workers/scripts/' + name;
  const replacement = { type: 'secret_text', name: secret, text: parked };
  // Remove spending authority first, even if the settings endpoint rejects the binding update.
  await api(base + '/secrets', 'PUT', { body: JSON.stringify(replacement) });
  const body = new FormData();
  body.set('settings', JSON.stringify({ bindings: [
    { type: 'durable_object_namespace', name: 'ENGINE', class_name: 'NativeEngine' }, replacement,
    ...Object.entries(inert).map(([name, text]) => ({ type: 'plain_text', name, text })),
  ] }));
  try {
    await api(base + '/settings', 'PATCH', { body });
  } catch (error) {
    throw new CompanionError('The token was replaced, but disabling the routes and deadline failed. ' + reason(error));
  }
}

async function uploadSecret(directory, token, run, signals) {
  const file = join(directory, 'secrets.json');
  const cleanup = () => rmSync(file, { force: true });
  const handlers = Object.entries({ SIGINT: 130, SIGHUP: 129, SIGTERM: 143 }).map(([signal, code]) => {
    const stop = () => {
      try { cleanup(); } finally { signals.exit(code); }
    };
    signals.once(signal, stop);
    return [signal, stop];
  });
  signals.once('exit', cleanup);
  try {
    writePrivateJson(file, { [secret]: token });
    await run(['deploy', '--secrets-file', file]);
  } finally {
    cleanup();
    signals.off('exit', cleanup);
    for (const [signal, stop] of handlers) signals.off(signal, stop);
  }
}

async function deleteCompanion({ api, name, account, run, print }) {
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
    const remaining = { name, exists: Boolean(await api(servicePath, 'GET', { missing: 'cleanup' })),
      application: (await application(api, name))?.name ?? null, images: await images() };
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
    recheck: () => recheckEnvironmentMutationAuthority(stamped, { ...options, mutationLease }),
    complete: (deployedVersion, window) => completeEnvironmentDeployment(stamped, {
      ...options, deployedVersion, mutationLease,
      ...(window && { commitSharedReceipt: receipt => window.commit(receipt) }),
    }),
  };
}

export async function nativeEngineCommand(args, {
  env = process.env, now = Date.now, print = value => console.log(JSON.stringify(value, null, 2)),
  claim = assertLiveEnvironmentClaim, checkIdle = assertEnvironmentReleaseAllowed, lease = requireLaneLease, openWindow = openLaneDeployWindow,
  admit = admitQaCandidate, recheck = recheckQaCandidate, child = runChild, fetchImpl = fetch, signals = process,
  beginMain = mainSecretMutation,
} = {}) {
  const [command, flag, file] = args;
  if (command === '--help' && args.length === 1) return print(usage);
  const deploy = command === 'deploy';
  const plan = command === 'plan';
  const remove = command === 'remove-main-secret';
  const mutating = commands.includes(command);
  requireState((mutating || plan || command === 'verify')
    && (deploy ? args.length === 3 && flag === '--secrets-file' : args.length === 1), usage);
  assertEngineInputs(env);
  const target = env.CHICKPEA_DEPLOY_TARGET;
  const worktree = { worktreePath: root, ownerHeadMayMove: !deploy && !remove };
  const authority = claim(target, worktree);
  const { registration } = authority;
  const name = companionName(env, authority);
  const evidence = assertSafeEvidenceRoot(registration.evidenceRoot);
  requireState(evidence !== root && !evidence.startsWith(root + sep), 'Companion evidence must be outside the checkout.');
  const statusPath = join(evidence, 'native-engine-status.json');
  if (!mutating) interrupted(statusPath, name, print);
  const appName = name + '-app';
  const requested = plan || deploy ? activeVars(env, now(), authority.claim.expiresAt) : inert;
  if (plan) {
    print({ name, application: appName, scheduling_policy: 'durable_object', publicRoute: false, vars: requested,
      steps: ['Check the claimed account and lane', 'Cap the deadline at the deployment window', 'Build and push the staged engine image',
        'Deploy by digest with a private secrets file', 'Verify the serving companion'] });
    return;
  }
  const token = deploy ? planSecret(file) : undefined;
  if (deploy) requireState(!Object.values(requested).some(value => value.includes(token)), 'Do not supply the companion secret in variables.');
  const lane = { target, ...worktree };
  if (mutating) lease(lane);
  const admission = deploy ? admit(root) : undefined;
  const temp = realpathSync(tmpdir());
  requireState(temp !== root && !temp.startsWith(root + sep), 'Select a temporary directory outside the checkout.');
  const directory = mkdtempSync(join(temp, 'chickpea-companion-'));
  const configPath = join(directory, 'wrangler.json');
  let unlock, window, mainMutation;
  let account = env.CLOUDFLARE_ACCOUNT_ID;
  const sensitive = [token, env.CLOUDFLARE_API_TOKEN];
  let parking = command === 'park';
  let uploading = false;
  function fence() {
    if (!mutating) return;
    const current = claim(target, parking ? { ...worktree, ownerHeadMayMove: true } : worktree);
    requireState(current.claim.leaseNonce === authority.claim.leaseNonce, 'The lane lease nonce changed.');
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
    if (!inventory) fence();
    const childEnv = childEnvironment(env, account);
    if (deploy) requireState(!Object.values(childEnv).some(value => value.includes(token)),
      'Do not supply the companion secret in the environment.');
    if (argv[0] === 'deploy') uploading = true;
    const result = await child(process.execPath, [wrangler, ...argv, '--config', configPath], {
      cwd: directory, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
    }, inventory ? undefined : window);
    if (result.error || result.status !== 0) {
      const step = argv[0] === 'containers' ? argv.slice(0, argv[1] === 'images' ? 3 : 2).join(' ') : argv[0];
      const detail = scrub(result.stderr ?? 'No bounded stderr available.', sensitive, true).slice(0, 2000);
      throw new CompanionError(`Wrangler ${step} failed (${result.signal ?? result.error?.code ?? result.status}). ${detail}`);
    }
    return result.stdout;
  }
  try {
    if (mutating) {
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
    sensitive.push(account);
    writePrivateJson(configPath, { name, account_id: account });
    const auth = parseOutput(await run(['auth', 'token', '--json']), 'auth token');
    const api = cloudflare(account, auth, fetchImpl, fence);
    sensitive.push(auth.token);
    const main = await checkLane(api, registration, command);
    const leftover = main.some(item => item.name === secret);
    const mainWorkerSecrets = { [secret]: leftover };
    const repository = 'registry.cloudflare.com/' + account + '/' + appName;
    if (command === 'verify') {
      const report = await inspect(api, name, repository);
      print({ ...report, mainWorkerSecrets });
      requireState(report.exists === Boolean(report.application), report.exists
        ? 'Missing companion container application.' : 'Orphan companion application. Run delete after unbinding main.');
      if (report.vars && report.vars.CHICKPEA_ENGINE_UNTIL !== '0' && main.some(item => item.name === 'ENGINE')) {
        const routes = main.filter(item => item.name === 'CHICKPEA_NATIVE_ENGINES');
        requireState(routes.length === 1 && routes[0].type === 'plain_text' && routes[0].text === report.vars.CHICKPEA_NATIVE_ENGINES,
          'Main and companion CHICKPEA_NATIVE_ENGINES differ.');
      }
      return;
    }
    if (deploy && token !== parked && leftover) {
      throw new CompanionError(secret + ' remains on main. Run native-engine-deploy.mjs remove-main-secret before deploying a real token.');
    }
    if (remove) {
      if (!leftover) return print({ mainWorkerSecrets });
      requireState(main.filter(item => item.name === secret).length === 1 && main.some(item => item.name === secret && item.type === 'secret_text'),
        'Only the exact NATIVE_ENGINE_CLAUDE_TOKEN secret_text binding can be removed.');
      mainMutation = await beginMain(target, registration, worktree);
    }
    window = openWindow({ ...lane, intent: { claimNonce: authority.claim.leaseNonce,
      sourceRevision: authority.claim.claimedRevision, schemaGeneration: registration.schemaGeneration,
      priorServingVersion: registration.servingVersion, priorSchemaGeneration: registration.schemaGeneration,
      setupFlowUnprovenSince: null } });
    const vars = deploy ? activeVars(requested, now(), authority.claim.expiresAt, window) : inert;
    const status = { command, name, CHICKPEA_ENGINE_UNTIL: vars.CHICKPEA_ENGINE_UNTIL, startedAt: now() };
    writePrivateJson(statusPath, status);
    if (remove) {
      await api('/workers/scripts/' + registration.workerName + '/secrets/' + secret, 'DELETE');
      const after = await currentVersion(api, registration.workerName);
      requireState(!after.resources.bindings.some(item => item.name === secret), secret + ' is still present on main.');
      fence();
      await mainMutation.complete(after.id, window);
      print({ mainWorkerSecrets: { [secret]: false } });
    } else if (parking) {
      await park(api, name);
      print({ name, parked: true, vars: inert });
    } else if (command === 'delete') {
      await deleteCompanion({ api, name, account, run, print });
    } else {
      const before = await inspect(api, name, repository);
      requireState(!before.application || before.exists, 'Delete the orphan companion application before deploying.');
      const image = await buildImage(run, appName, repository, now);
      requireState(now() < Number(vars.CHICKPEA_ENGINE_UNTIL), 'CHICKPEA_ENGINE_UNTIL expired during the image build.');
      writePrivateJson(configPath, configFor(name, account, vars, image));
      let report;
      try {
        await uploadSecret(directory, token, run, signals);
        report = await inspect(api, name, repository, { image, vars });
        fence();
        window?.commit(null);
      } catch (error) {
        if (!uploading) throw error;
        parking = true;
        let outcome;
        try {
          await park(api, name);
          outcome = 'Automatic park succeeded.';
        } catch (failure) {
          outcome = 'Automatic park failed. ' + reason(failure) + ' Run park immediately.';
        }
        throw new CompanionError(reason(error) + '\n' + outcome);
      }
      print(report);
    }
    if (!remove && !deploy) {
      fence();
      window?.commit(null);
    }
    writePrivateJson(statusPath, { ...status, finishedAt: now() });
  } catch (error) {
    const recovery = mainMutation ? ' Run npm run env -- reconciliation ' + target + ' before retrying.' : '';
    throw new CompanionError(scrub(reason(error), sensitive) + recovery);
  } finally {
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
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === 'deploy') {
    console.error('Use the guarded npm run deploy wrapper for companion uploads. ' + usage);
    process.exitCode = 1;
  } else await runCompanionCli(args);
}
