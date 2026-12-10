/**
 * The guarded deploy's window on the shared lease (docs/design/lane-leases.md,
 * "Fencing").
 */
import { spawn as spawnChild, spawnSync } from 'node:child_process';

import { readEnvironmentDeployReceipt } from './environment-preflight.mjs';
import {
  EnvironmentRegistryError,
  defaultEnvironmentRoot,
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

function killTree(child) {
  // Wrangler starts helpers of its own. They go first, so none outlives its parent.
  if (child.pid) spawnSync('pkill', ['-KILL', '-P', String(child.pid)], { stdio: 'ignore' });
  child.kill('SIGKILL');
}

function coordinatorFor(openCoordinator) {
  return openCoordinator ? openCoordinator() : createLaneCoordinator({ registryRoot: defaultEnvironmentRoot() });
}

function leaseOf(target, worktreePath) {
  const held = heldLane(worktreePath);
  if (!held || held.lane !== target) throw new EnvironmentRegistryError('LANE_LEASE_REQUIRED', { lane: target });
  return { lane: target, nonce: held.nonce };
}

export function requireLaneLease({ target, worktreePath, openCoordinator }) {
  const coordinator = coordinatorFor(openCoordinator);
  if (!coordinator) return false;
  const renewed = leaseCall(coordinator.execute, 'renew', leaseOf(target, worktreePath));
  if (!renewed.ok || !renewed.lease.live) throw new EnvironmentRegistryError('LEASE_LOST', { lane: target });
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
  target, worktreePath, intent, steps = LANE_STEPS, openCoordinator, onEnd,
  wallNow = Date.now, monotonicNow = () => performance.now(), tickMs,
}) {
  const coordinator = coordinatorFor(openCoordinator);
  if (!coordinator) return null;
  const lease = leaseOf(target, worktreePath);
  const renewed = leaseCall(coordinator.execute, 'renew', lease);
  if (!renewed.ok || !renewed.lease.live) throw new EnvironmentRegistryError('LEASE_LOST', { lane: target });
  const sentAt = { wall: wallNow(), monotonic: monotonicNow() };
  const [rows] = coordinator.execute([leaseSql.checkpoint({ ...lease, steps, intent })]);
  if (!parseLeaseRows(rows)) throw new EnvironmentRegistryError('LEASE_LOST', { lane: target });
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
  if (!coordinatorFor(openCoordinator)) return null;
  const registryOptions = { ...registry, worktreePath };
  const lease = leaseOf(target, worktreePath);
  const record = readEnvironmentRegistry(registryOptions).targets[target];
  if (record?.claim?.leaseNonce !== lease.nonce) throw new EnvironmentRegistryError('LANE_LEASE_REQUIRED', { lane: target });
  const window = openLaneDeployWindow({
    target, worktreePath, openCoordinator, ...windowOptions,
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
