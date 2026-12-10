/**
 * Renewal is work, not liveness (docs/design/lane-leases.md, "The lease").
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BACKGROUND_RENEWAL_INTERVAL_MS = 2 * 60_000;

export function heldLane(worktreePath) {
  try {
    const marker = JSON.parse(readFileSync(path.join(worktreePath, '.chickpea-environment'), 'utf8'));
    return typeof marker?.target === 'string' && typeof marker.leaseNonce === 'string'
      ? { lane: marker.target, nonce: marker.leaseNonce }
      : null;
  } catch {
    return null;
  }
}

export async function renewLaneLease({
  lane, worktreePath = process.cwd(), mode = 'now', root, registryOptions = {},
  openCoordinator, spawnChild = spawnDetached, stampDirectory, now = Date.now,
} = {}) {
  const held = heldLane(worktreePath);
  if (!held || (lane !== undefined && held.lane !== lane)) return { renewed: false, reason: 'no_claim' };
  if (mode === 'background') {
    if (!openCoordinator && !existsSync(path.join(homedir(), '.chickpea', 'lane-coordinator.json'))) {
      return { renewed: false, reason: 'no_coordinator' };
    }
    const stamp = path.join(stampDirectory ?? path.join(homedir(), '.chickpea', 'lane-renewals'), held.lane);
    try {
      if (now() - statSync(stamp).mtimeMs < BACKGROUND_RENEWAL_INTERVAL_MS) return { renewed: false, reason: 'recent' };
    } catch {}
    mkdirSync(path.dirname(stamp), { recursive: true, mode: 0o700 });
    writeFileSync(stamp, `${new Date(now()).toISOString()}\n`, { mode: 0o600 });
    spawnChild([fileURLToPath(import.meta.url), held.lane, worktreePath, ...(root ? [root] : [])]);
    return { renewed: true, reason: 'background' };
  }
  const { createLaneCoordinator, leaseCall } = await import('./lane-lease.mjs');
  const { EnvironmentRegistryError, defaultEnvironmentRoot } = await import('./environment-registry.mjs');
  const options = { ...registryOptions, ...(root ? { root } : {}), worktreePath };
  const coordinator = openCoordinator
    ? openCoordinator()
    : createLaneCoordinator({ registryRoot: root ?? defaultEnvironmentRoot() });
  if (!coordinator) return { renewed: false, reason: 'no_coordinator' };
  const result = leaseCall(coordinator.execute, 'renew', { lane: held.lane, nonce: held.nonce });
  if (!result.ok) {
    try {
      const { syncLanes } = await import('./lane-projection.mjs');
      syncLanes(coordinator, options);
    } catch {}
    throw new EnvironmentRegistryError('LEASE_LOST', { lane: held.lane, reason: 'taken' });
  }
  if (!result.lease.live) {
    throw new EnvironmentRegistryError('LEASE_LOST', {
      lane: held.lane, reason: 'expired', next: 'restamp or hold makes the lease live again if nobody took the lane',
    });
  }
  return { renewed: true, lease: result.lease };
}

export function describeLeaseFailure(error) {
  const lane = error?.details?.lane ?? 'the lane';
  if (error?.code === 'LEASE_LOST') {
    return `LEASE_LOST: the shared lease on ${lane} has a new holder or is no longer live. Stop here, and clean up nothing on the lane.`;
  }
  if (error?.code === 'LANE_LEASE_REQUIRED') {
    return `LANE_LEASE_REQUIRED: this worktree holds no shared lease on ${lane}. Claim it with npm run env -- wait-claim ${lane} --timeout-ms 0 --poll-ms 1000, then deploy again.`;
  }
  return error instanceof Error ? error.message : String(error);
}

function spawnDetached(args) {
  spawn(process.execPath, args, { detached: true, stdio: 'ignore' }).unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [lane, worktreePath, root] = process.argv.slice(2);
  try {
    await renewLaneLease({ lane, worktreePath, mode: 'now', ...(root ? { root } : {}) });
  } catch {}
}
