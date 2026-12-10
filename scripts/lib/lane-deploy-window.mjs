/**
 * The guarded deploy's window on the shared lease (docs/design/lane-leases.md,
 * "Fencing").
 *
 * A checkpoint asks the lease table for a window before the first mutation.
 * Nobody can take the lane before the window ends plus grace, on the server
 * clock. The deploy kills its children before the window ends, so a holder
 * that stalled cannot overlap the next one.
 *
 * One window covers the whole mutating phase for now: D1 migrations, the
 * egress upload and activation, as the sum of their `meta` windows. A later
 * change checkpoints each step; `openLaneDeployWindow` takes the steps a
 * window covers, so that change passes one step at a time.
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

/** A client measures only durations, shortened by this margin (and by the request time). */
export const WINDOW_MARGIN_MS = 15_000;

/**
 * A window of `grantedMs`, counted from `sentAt`, the moment the checkpoint
 * request left. Elapsed time is the larger of the wall clock and the
 * monotonic clock, because the monotonic clock may stand still while a Mac
 * sleeps. When the window ends, every child it watches is killed and `onEnd`
 * runs once.
 */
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
    /** True once the window is over. It also ends the window the moment it is asked after the deadline. */
    ended() {
      check();
      return over;
    },
    living: () => living.size,
    watch,
    /** Like `spawnSync`, but the event loop stays free to end the window. Resolves `{ status, signal, error? }`. */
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

/**
 * Refuse a deploy that has no live shared lease. Returns false on a machine
 * without the coordinator file, where the local claim decides as before.
 */
export function requireLaneLease({ target, worktreePath, openCoordinator }) {
  const coordinator = coordinatorFor(openCoordinator);
  if (!coordinator) return false;
  const renewed = leaseCall(coordinator.execute, 'renew', leaseOf(target, worktreePath));
  if (!renewed.ok || !renewed.lease.live) throw new EnvironmentRegistryError('LEASE_LOST', { lane: target });
  return true;
}

/** What the row keeps of a deploy in flight, so the next holder can tell what became of it. */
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

/**
 * Checkpoint once before the first mutation and return the window, or null
 * on a machine without the coordinator file. A lease that expired during a
 * long build and that nobody took is renewed first. A lease that is gone
 * throws `LEASE_LOST` before anything is mutated.
 */
export function openLaneDeployWindow({
  target, worktreePath, intent, steps = LANE_STEPS, openCoordinator, onEnd,
  wallNow = Date.now, monotonicNow = () => performance.now(), ...windowOptions
}) {
  const coordinator = coordinatorFor(openCoordinator);
  if (!coordinator) return null;
  const lease = leaseOf(target, worktreePath);
  const renewed = leaseCall(coordinator.execute, 'renew', lease);
  if (!renewed.ok || !renewed.lease.live) throw new EnvironmentRegistryError('LEASE_LOST', { lane: target });
  const sentAt = { wall: wallNow(), monotonic: monotonicNow() };
  const [rows] = coordinator.execute([leaseSql.checkpoint({ ...lease, steps, intent })]);
  if (!parseLeaseRows(rows)) throw new EnvironmentRegistryError('LEASE_LOST', { lane: target });
  const grantedSeconds = rows[0].window;
  if (!Number.isFinite(grantedSeconds) || grantedSeconds <= 0) throw new EnvironmentRegistryError('INVALID_LANE_ROW');
  const window = createStepWindow({ grantedMs: grantedSeconds * 1_000, sentAt, onEnd, wallNow, monotonicNow, ...windowOptions });
  let settled = false;
  return {
    ...window,
    /** Store the receipt in the row and return the lane to idle. The row learns it before this machine does. */
    commit(receipt) {
      if (window.ended()) throw new EnvironmentRegistryError('LEASE_LOST', { lane: target, reason: 'the deploy window ended' });
      if (!leaseCall(coordinator.execute, 'commit', { ...lease, receipt }).ok) {
        throw new EnvironmentRegistryError('LEASE_LOST', { lane: target });
      }
      settled = true;
      window.close();
    },
    /**
     * The deploy stopped without a commit and every step has exited, so the
     * window closes and the lane is not blocked for its remainder. The intent
     * stays in the row. While a step may still run, the window stays open.
     */
    abort() {
      if (settled || window.ended() || window.living() > 0) return false;
      settled = true;
      window.close();
      try { return leaseCall(coordinator.execute, 'abort', lease).ok; } catch { return false; }
    },
  };
}

/**
 * Run an older checkout's own deploy wrapper inside this runner's lease and
 * window. That wrapper knows nothing of shared leases, so the runner opens
 * one window around it, gives the local claim the window's end as its expiry,
 * kills the wrapper when the window ends, and commits the receipt it wrote.
 * Returns the exit status, or undefined on a machine without the coordinator
 * file.
 */
export async function runPinnedDeployInWindow({
  target, worktreePath, command, args, env = process.env, openCoordinator, registry = {}, ...windowOptions
}) {
  if (!coordinatorFor(openCoordinator)) return undefined;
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
      // The older wrapper does not say whether its setup flow was proven.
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
      try { expireLocalClaimIn(undefined); } catch { /* `restamp` renews it once the deploy is settled */ }
    }
  }
}
