/**
 * The reads behind a lane's readiness on this machine (lane-readiness.mjs).
 * Each returns a check, `{ state, detail? }`, and a failure is a state, never
 * a throw. Nothing here claims, deploys, signs in or changes a lane.
 *
 * The fast checks can change at any moment: the browser daemon, both sign-ins
 * and the lane's two credentials. `wait-claim any` repeats them just before it
 * takes a lane. The slow checks, the live Worker read and Docker, are cached.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { laneReadiness, wranglerCheck } from './lane-readiness.mjs';
import { laneCredentialsDirectory } from './lane-secrets.mjs';
import { dockerBinary } from './sandbox-deploy-preflight.mjs';

const COMMAND_TIMEOUT_MS = 20_000;
const run = (command, args, options = {}) => spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: COMMAND_TIMEOUT_MS, ...options });

/**
 * What this session can do with the login keychain. On macOS a session such
 * as SSH finds it locked: a Chrome it starts cannot decrypt the profile's
 * cookies and empties them, and a Docker keychain credential helper fails.
 * `security show-keychain-info` reads no secret and answers "User interaction
 * is not allowed" there (measured over SSH, macOS 26, 2026-12-10).
 */
export function sessionCapability({ platform = process.platform, env = process.env, runCommand = run } = {}) {
  const ssh = Boolean(env.SSH_CONNECTION || env.SSH_TTY);
  if (platform !== 'darwin') return { keychain: 'not_applicable', ssh };
  const result = runCommand('security', ['show-keychain-info'], { timeout: 5_000 });
  if (!result.error && result.status === 0) return { keychain: 'unlocked', ssh };
  return { keychain: /User interaction is not allowed/iu.test(String(result.stderr)) ? 'locked' : 'unknown', ssh };
}

/**
 * Whether Docker can build the linux/amd64 sandbox image here, and whether it
 * keeps registry credentials in the keychain (`credsStore` of Docker's config).
 */
export function dockerCapability({ env = process.env, home = homedir(), runCommand = run } = {}) {
  const docker = dockerBinary(env);
  const info = runCommand(docker, ['info', '--format', '{{.ServerVersion}}'], { env });
  if (info.error?.code === 'ENOENT') return { state: 'not_installed' };
  if (info.error || info.status !== 0) return { state: 'daemon_down' };
  const builder = runCommand(docker, ['buildx', 'inspect'], { env });
  if (builder.error || builder.status !== 0 || !/^\s*Platforms:.*\blinux\/amd64\b/mu.test(String(builder.stdout))) return { state: 'no_amd64' };
  let store;
  try {
    store = JSON.parse(readFileSync(path.join(env.DOCKER_CONFIG?.trim() || path.join(home, '.docker'), 'config.json'), 'utf8')).credsStore;
  } catch {
    store = undefined;
  }
  return { state: 'ok', credentials: store === 'osxkeychain' || store === 'desktop' ? 'keychain' : 'file' };
}

/** The lane's https origin from its owner-only credential file, or null. */
export function laneOrigin(lane, env = process.env) {
  try {
    const origin = new URL(JSON.parse(readFileSync(path.join(laneCredentialsDirectory(env), `${lane}-live.json`), 'utf8')).origin);
    return origin.protocol === 'https:' && !origin.username && !origin.password ? origin.origin : null;
  } catch {
    return null;
  }
}

/** auth.test with the lane's readback token: a read that changes nothing and names the workspace. */
export async function checkReadback({ lane, registration, entries, fetchImpl }) {
  const api = await import('./slack-readback.mjs');
  const token = entries ? api.readbackToken(entries, lane) : undefined;
  if (!token) return { state: 'missing' };
  try {
    const who = await api.whoami(api.slackClient(token, fetchImpl ? { fetchImpl } : {}), registration.workspaceId);
    return { state: who.matchesLane === false ? 'other_workspace' : 'ok' };
  } catch (error) {
    return { state: 'error', detail: error?.code === 'SLACK_ERROR' ? error.message.replace(/^SLACK_ERROR: /u, '') : (typeof error?.code === 'string' ? error.code : error?.name ?? 'unknown') };
  }
}

/**
 * The read the deploy preflight makes of the lane's live authority, with the
 * same credential. The token goes only to the lane's own https origin.
 */
export async function checkAuthority({ lane, env = process.env, fetchImpl = fetch }) {
  const { resolveLaneAuthorityCredentials } = await import('./environment-preflight.mjs');
  const credentials = resolveLaneAuthorityCredentials(lane, { env, credentialsRoot: laneCredentialsDirectory(env) });
  let endpoint;
  try { endpoint = new URL(credentials.url); } catch { return { state: 'missing' }; }
  if (typeof credentials.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(credentials.token)
    || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) return { state: 'missing' };
  try {
    const response = await fetchImpl(endpoint, {
      headers: { Authorization: `Bearer ${credentials.token}` }, redirect: 'error', signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.ok ? { state: 'ok' } : { state: 'error', detail: `http_${response.status}` };
  } catch (error) {
    return { state: 'error', detail: error?.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

/**
 * Daemon state, then Admin and Slack sign-in through one owned tab each, as
 * `{ checks, started }`. A stopped daemon is started first only when `start`
 * is true, so the caller decides whether this session may start a browser. A
 * held profile is only reported.
 */
export async function probeLaneBrowser({ lane, registration, env = process.env, start = false, browserApi, pages }) {
  browserApi ??= await import('./lane-browser.mjs');
  const status = start
    ? await browserApi.ensureDaemon({ lane, env })
    : { ...await browserApi.daemonStatus({ lane, root: browserApi.verifierRoot({ env, create: false }), env }), started: false };
  if (status.state !== 'running') {
    return { checks: { daemon: { state: status.state, ...(status.holder ? { detail: String(status.holder.pid) } : {}) } }, started: false };
  }
  const probe = pages ?? await import('./lane-browser-probe.mjs');
  const surface = async (ask) => { try { return await ask(); } catch { return { state: 'unknown', detail: 'probe_failed' }; } };
  const origin = laneOrigin(lane, env);
  return {
    started: status.started === true,
    checks: {
      daemon: { state: 'running' },
      admin: origin ? await surface(() => probe.adminAccount({ port: status.port, origin })) : { state: 'not_probed' },
      slack: registration.workspaceId
        ? await surface(() => probe.slackAuthTest({ port: status.port, teamId: registration.workspaceId }))
        : { state: 'not_probed' },
    },
  };
}

/** A browser probe that throws is a daemon that could not be checked. */
export async function probeBrowserSafely(probe, input) {
  try { return await probe(input); } catch (error) {
    return { checks: { daemon: { state: 'error', detail: String(error?.message ?? error).slice(0, 200) } }, started: false };
  }
}

/** The fast checks. They only look: a stopped browser is reported, never started. */
export async function probeLaneFast({ lane, registration, env, browser = probeLaneBrowser, readback = checkReadback, authority = checkAuthority }) {
  const { readLaneSecretEntries } = await import('./lane-secrets.mjs');
  let entries;
  try { entries = readLaneSecretEntries({ env }); } catch { entries = undefined; }
  const [probed, readbackCheck, authorityCheck] = await Promise.all([
    probeBrowserSafely(browser, { lane, registration, env, start: false }),
    readback({ lane, registration, entries }),
    authority({ lane, env }),
  ]);
  return { ...probed.checks, readback: readbackCheck, authority: authorityCheck };
}

async function probeLaneSlow({ registration, env, providerContext }) {
  const { readLiveWorkerProfile } = await import('./environment-capabilities.mjs');
  const live = await readLiveWorkerProfile(registration.workerName, providerContext ? { providerContext } : {});
  return { profile: live.profile, wrangler: wranglerCheck(live.errors), ...(live.profile === 'sandbox' ? { docker: dockerCapability({ env }) } : {}) };
}

async function registeredLane(lane, registryOptions) {
  const { readEnvironmentRegistry } = await import('./environment-registry.mjs');
  return readEnvironmentRegistry(registryOptions).targets?.[lane] ?? {};
}

/**
 * One lane's cache entry, graded now. The fast checks always run. A trusted
 * cached entry supplies the slow ones; without it they run too.
 */
export async function gradeLane({
  lane, cached, session, env = process.env, registryOptions = {}, readRegistration = registeredLane, fast = probeLaneFast, slow = probeLaneSlow,
}) {
  const registration = await readRegistration(lane, registryOptions);
  const [quick, kept] = await Promise.all([
    fast({ lane, registration, env }),
    cached ? { profile: cached.profile, wrangler: cached.checks.wrangler, docker: cached.checks.docker } : slow({ registration, env, providerContext: registryOptions.providerContext }),
  ]);
  const checks = { ...quick, wrangler: kept.wrangler, ...(kept.docker ? { docker: kept.docker } : {}) };
  const { verdict, reasons } = laneReadiness({ lane, profile: kept.profile, checks, session });
  return { verdict, reasons, profile: kept.profile, checks, ...(cached ? { notAfter: cached.expiresAt } : {}) };
}
