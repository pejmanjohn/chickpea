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
    return typeof marker?.target === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(marker.target)
      && typeof marker.leaseNonce === 'string' && /^[0-9a-f-]{36}$/u.test(marker.leaseNonce)
      ? { lane: marker.target, nonce: marker.leaseNonce }
      : null;
  } catch {
    return null;
  }
}

export async function renewLaneLease({
  lane, worktreePath = process.cwd(), mode = 'now', required = false, root, registryOptions = {},
  openCoordinator, spawnChild = spawnDetached, stampDirectory, now = Date.now,
} = {}) {
  const held = heldLane(worktreePath);
  if (!held || (lane !== undefined && held.lane !== lane)) {
    if (required) await refuseUnclaimedWrite({ ...registryOptions, ...(root ? { root } : {}) }, openCoordinator, lane);
    return { renewed: false, reason: 'no_claim' };
  }
  if (mode === 'background') {
    if (!openCoordinator && !existsSync(path.join(homedir(), '.chickpea', 'lane-coordinator.json'))) {
      return { renewed: false, reason: 'no_coordinator' };
    }
    // One stamp per holding: a worktree whose marker names a lease that is gone must not quiet the holder's renewal.
    const stamp = path.join(stampDirectory ?? path.join(homedir(), '.chickpea', 'lane-renewals'), `${held.lane}-${held.nonce}`);
    try {
      if (now() - statSync(stamp).mtimeMs < BACKGROUND_RENEWAL_INTERVAL_MS) return { renewed: false, reason: 'recent' };
    } catch {}
    mkdirSync(path.dirname(stamp), { recursive: true, mode: 0o700 });
    writeFileSync(stamp, `${new Date(now()).toISOString()}\n`, { mode: 0o600 });
    spawnChild([fileURLToPath(import.meta.url), held.lane, worktreePath, ...(root ? [root] : [])]);
    return { renewed: true, reason: 'background' };
  }
  const { assertNotHeldElsewhere, leaseCall, resolveLaneAuthority } = await import('./lane-lease.mjs');
  const { EnvironmentRegistryError } = await import('./environment-registry.mjs');
  const options = { ...registryOptions, ...(root ? { root } : {}), worktreePath };
  const { mode: authority, coordinator } = resolveLaneAuthority(options, openCoordinator);
  if (authority === 'local') return { renewed: false, reason: 'local_registry' };
  if (authority === 'host') {
    assertNotHeldElsewhere(coordinator, held.lane, held.nonce);
    return { renewed: false, reason: 'local_registry' };
  }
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
  if (error?.code === 'LEASE_LOST' && error.details?.reason === 'expired') {
    return `LEASE_LOST: the shared lease on ${lane} expired and nobody has taken the lane yet. npm run env -- restamp ${lane} makes it live again. Until then, touch nothing on the lane.`;
  }
  if (error?.code === 'LEASE_LOST') {
    return `LEASE_LOST: the shared lease on ${lane} has a new holder or is no longer live. Stop here, and clean up nothing on the lane.`;
  }
  if (error?.code === 'SHARED_LEASE_REQUIRED') {
    return `SHARED_LEASE_REQUIRED: this machine's lane registry follows the shared leases, but ~/.chickpea/lane-coordinator.json is missing, so nobody can tell who holds ${lane}. Restore the file, or run npm run env -- sync --leave once no lane is held here.`;
  }
  if (error?.code === 'AMBIGUOUS_ENVIRONMENT_AUTHORITY' && error.details?.holder) {
    const { hostname, worktree } = error.details.holder;
    return `AMBIGUOUS_ENVIRONMENT_AUTHORITY: this machine's lane registry still decides claims itself, and the shared table shows that ${hostname} ${worktree} holds ${lane}. Stop here and touch nothing on the lane. Then run ${error.details.next}. If that holder is gone, the maintainer runs release --force.`;
  }
  if (error?.code === 'LANE_LEASE_REQUIRED') {
    return `LANE_LEASE_REQUIRED: this worktree holds no shared lease on ${lane}. Claim it with npm run env -- wait-claim ${lane} --timeout-ms 0 --poll-ms 1000, then deploy again.`;
  }
  return error instanceof Error ? error.message : String(error);
}

// A command that writes to a lane and has no claim on it: where the table decides, it needs a lease.
// Where the local registry decides, it only must not write to a lane the table gave to someone.
async function refuseUnclaimedWrite(options, openCoordinator, lane) {
  const { assertNotHeldElsewhere, resolveLaneAuthority } = await import('./lane-lease.mjs');
  const { EnvironmentRegistryError } = await import('./environment-registry.mjs');
  const { mode, coordinator } = resolveLaneAuthority(options, openCoordinator);
  if (mode === 'table') throw new EnvironmentRegistryError('LANE_LEASE_REQUIRED', { lane });
  if (mode === 'host') assertNotHeldElsewhere(coordinator, lane, null);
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
