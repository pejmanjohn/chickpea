/**
 * The guarded deploy's window on the shared lease (docs/design/lane-leases.md,
 * "Fencing").
 */
import { spawn as spawnChild, spawnSync } from 'node:child_process';

import { readEnvironmentDeployReceipt } from './environment-preflight.mjs';
import {
  EnvironmentRegistryError,
  defaultEnvironmentRoot,
  environmentRegistryAuthority,
  readEnvironmentRegistry,
  reclaimEnvironment,
} from './environment-registry.mjs';
import { LANE_STEPS, createLaneCoordinator, leaseCall, leaseSql, parseLeaseRows } from './lane-lease.mjs';
import { heldLane } from './lane-renewal.mjs';

export { describeLeaseFailure } from './lane-renewal.mjs';

export const WINDOW_MARGIN_MS = 15_000;

export function createStepWindow({
  grantedMs, sentAt, marginMs = WINDOW_MARGIN_MS, wallNow = Date.now, monotonicNow = () => performance.now(),
  tickMs = 1_000, onEnd = () => {},
}) {
  const living = new Set();
  let over = false;
  let closed = false;
  const remainingMs = () => grantedMs - marginMs
    - Math.max(wallNow() - sentAt.wall, monotonicNow() - sentAt.monotonic);
  const check = () => {
    if (closed || over || remainingMs() > 0) return;
    over = true;
    clearInterval(timer);
    for (const child of living) killTree(child);
    onEnd();
  };
  const timer = setInterval(check, tickMs);
  timer.unref();
  const watch = (child) => {
    living.add(child);
    child.once('exit', () => living.delete(child));
    // A child that never started has no exit to wait for.
    child.once('error', () => { if (child.pid === undefined) living.delete(child); });
    check();
    if (over) killTree(child);
    return child;
  };
  return {
    remainingMs,
    ended() {
      check();
      return over;
    },
    living: () => living.size,
    watch,
    spawn(command, args, options) {
      check();
      if (over) return Promise.resolve({ status: null, signal: null, error: new Error('The deploy window has ended.') });
      return new Promise((resolve) => {
        const child = watch(spawnChild(command, args, options));
        child.once('error', (error) => resolve({ status: null, signal: null, error }));
        child.once('close', (status, signal) => resolve({ status, signal }));
      });
    },
    close() {
      closed = true;
      clearInterval(timer);
    },
  };
}

// Wrangler's bin starts the real CLI as a child, and an older checkout's wrapper
// starts Wrangler in turn, so the process that calls Cloudflare can be a
// grandchild. Each process is stopped before its children are listed, so none
// can start another while the tree is walked.
function killTree(child) {
  if (!child.pid) return;
  const tree = [];
  const freeze = (pid) => {
    try { process.kill(pid, 'SIGSTOP'); } catch { return; }
    tree.push(pid);
    const listed = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' });
    for (const line of (listed.stdout ?? '').split('\n')) {
      if (/^[0-9]+$/u.test(line.trim())) freeze(Number(line));
    }
  };
  freeze(child.pid);
  for (const pid of tree.reverse()) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  child.kill('SIGKILL');
}

// The table speaks only for a registry that follows it. One that still decides
// claims itself deploys on its local claim, as before. One that follows the
// table has claims only the table can vouch for, so it never falls back.
function coordinatorFor(openCoordinator, registryRoot = defaultEnvironmentRoot()) {
  if (environmentRegistryAuthority({ root: registryRoot }) !== 'shared') return null;
  const coordinator = openCoordinator ? openCoordinator() : createLaneCoordinator({ registryRoot });
  if (!coordinator) throw new EnvironmentRegistryError('SHARED_LEASE_REQUIRED');
  return coordinator;
}

function assertLive(renewed, lane) {
  if (!renewed.ok) throw new EnvironmentRegistryError('LEASE_LOST', { lane, reason: 'taken' });
  if (!renewed.lease.live) throw new EnvironmentRegistryError('LEASE_LOST', { lane, reason: 'expired' });
}

function leaseOf(target, worktreePath) {
  const held = heldLane(worktreePath);
  if (!held || held.lane !== target) throw new EnvironmentRegistryError('LANE_LEASE_REQUIRED', { lane: target });
  return { lane: target, nonce: held.nonce };
}

export function requireLaneLease({ target, worktreePath, openCoordinator, registryRoot }) {
  const coordinator = coordinatorFor(openCoordinator, registryRoot);
  if (!coordinator) return false;
  assertLive(leaseCall(coordinator.execute, 'renew', leaseOf(target, worktreePath)), target);
  return true;
}

export function deployIntentSummary(preflight) {
  const { deploymentMetadata: metadata, registration, localContract, setupFlow } = preflight;
  return {
    claimNonce: metadata.claimNonce,
    sourceRevision: metadata.sourceRevision,
    schemaGeneration: metadata.schemaGeneration,
    priorServingVersion: registration.servingVersion,
    priorSchemaGeneration: registration.schemaGeneration,
    setupFlowUnprovenSince: setupFlow?.proven === false ? metadata.sourceRevision : null,
    ...(localContract?.installContractDigest !== undefined ? {
      installContractDigest: localContract.installContractDigest,
      setupFlowDigest: localContract.setupFlowDigest,
    } : {}),
  };
}

export function openLaneDeployWindow({
  target, worktreePath, intent, steps = LANE_STEPS, openCoordinator, registryRoot, onEnd,
  wallNow = Date.now, monotonicNow = () => performance.now(), tickMs,
}) {
  const coordinator = coordinatorFor(openCoordinator, registryRoot);
  if (!coordinator) return null;
  const lease = leaseOf(target, worktreePath);
  assertLive(leaseCall(coordinator.execute, 'renew', lease), target);
  const sentAt = { wall: wallNow(), monotonic: monotonicNow() };
  const [rows] = coordinator.execute([leaseSql.checkpoint({ ...lease, steps, intent })]);
  if (!parseLeaseRows(rows)) throw new EnvironmentRegistryError('LEASE_LOST', { lane: target, reason: 'taken' });
  const grantedSeconds = rows[0].window_seconds;
  if (!Number.isFinite(grantedSeconds) || grantedSeconds <= 0) throw new EnvironmentRegistryError('INVALID_LANE_ROW');
  const window = createStepWindow({ grantedMs: grantedSeconds * 1_000, sentAt, onEnd, wallNow, monotonicNow, tickMs });
  let settled = false;
  return {
    ...window,
    commit(receipt) {
      if (window.ended()) throw new EnvironmentRegistryError('LEASE_LOST', { lane: target, reason: 'the deploy window ended' });
      if (!leaseCall(coordinator.execute, 'commit', { ...lease, receipt }).ok) {
        throw new EnvironmentRegistryError('LEASE_LOST', { lane: target });
      }
      settled = true;
      window.close();
    },
    abort() {
      if (settled || window.ended() || window.living() > 0) return false;
      settled = true;
      window.close();
      try { return leaseCall(coordinator.execute, 'abort', lease).ok; } catch { return false; }
    },
  };
}

export async function runPinnedDeployInWindow({
  target, worktreePath, command, args, env = process.env, openCoordinator, registry = {}, ...windowOptions
}) {
  if (!coordinatorFor(openCoordinator, registry.root)) return null;
  const registryOptions = { ...registry, worktreePath };
  const lease = leaseOf(target, worktreePath);
  const record = readEnvironmentRegistry(registryOptions).targets[target];
  if (record?.claim?.leaseNonce !== lease.nonce) throw new EnvironmentRegistryError('LANE_LEASE_REQUIRED', { lane: target });
  const window = openLaneDeployWindow({
    target, worktreePath, openCoordinator, registryRoot: registry.root, ...windowOptions,
    intent: {
      claimNonce: lease.nonce,
      sourceRevision: record.claim.claimedRevision,
      schemaGeneration: record.schemaGeneration,
      priorServingVersion: record.servingVersion,
      priorSchemaGeneration: record.schemaGeneration,
      setupFlowUnprovenSince: record.claim.claimedRevision,
    },
  });
  const expireLocalClaimIn = (leaseDurationMs) => reclaimEnvironment(target, {
    ...registryOptions, requireSameWorktree: true, leaseNonce: lease.nonce, ...(leaseDurationMs ? { leaseDurationMs } : {}),
  });
  try {
    expireLocalClaimIn(Math.max(1_000, Math.floor(window.remainingMs())));
    const result = await window.spawn(command, args, { cwd: worktreePath, stdio: 'inherit', env });
    if (window.ended()) return 1;
    if (result.status !== 0) return result.status ?? 1;
    const receipt = readEnvironmentDeployReceipt(record.evidenceRoot);
    if (receipt.claimNonce !== lease.nonce) throw new EnvironmentRegistryError('DEPLOY_RECEIPT_CLAIM_MISMATCH');
    window.commit(receipt);
    return 0;
  } finally {
    window.abort();
    if (!window.ended()) {
      try { expireLocalClaimIn(undefined); } catch {}
    }
  }
}
