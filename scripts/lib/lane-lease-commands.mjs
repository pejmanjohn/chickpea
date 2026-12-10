/**
 * The `npm run env` commands that go through the shared lease table
 * (docs/design/lane-leases.md, migration step 2): `claim`, `wait-claim`,
 * `restamp`, `release`, `reclaim`, `hold`, `sync`, `status` and
 * `lanes init|import|status`.
 *
 * The table decides who holds a lane. Each command makes its transition
 * there, and the local registry follows the result.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readEnvironmentBaseline, readEnvironmentDeployReceipt, withEnvironmentReleaseFence } from './environment-preflight.mjs';
import {
  EnvironmentRegistryError,
  activeEnvironmentTargets,
  currentHostFingerprint,
  environmentRegistryAuthority,
  isEnvironmentLeaseSentinel,
  readEnvironmentRegistry,
  readEnvironmentStatus,
  reclaimEnvironment,
  releaseEnvironment,
  resolveEnvironmentWorktree,
} from './environment-registry.mjs';
import { hydrateLane } from './lane-hydrate.mjs';
import {
  LANE_TABLES,
  LANE_TRIGGERS,
  acquireLease,
  importLaneSql,
  laneSchemaSql,
  laneStatementProbeSql,
  laneTriggerSql,
  leaseCall,
  machineLabel,
  readLease,
  readinessSql,
} from './lane-lease.mjs';
import { readLaneTable, setAsideLocalRegistry, syncLanes } from './lane-projection.mjs';
import { heldLane, renewLaneLease } from './lane-renewal.mjs';

const READINESS_VALID_SECONDS = 60 * 60;
const UNUSABLE_LANE_ERRORS = Object.freeze(['LANE_IDENTITY_MISMATCH', 'LANE_OBSERVATION_UNAVAILABLE', 'TARGET_MUTATION_LOCKED']);

export function initLanes(coordinator) {
  coordinator.execute(laneSchemaSql());
  for (const trigger of laneTriggerSql()) coordinator.execute([trigger]);
  coordinator.execute(laneStatementProbeSql());
  const [objects, meta] = coordinator.execute([
    `SELECT type, name FROM sqlite_master WHERE name IN (${[...LANE_TABLES, ...LANE_TRIGGERS].map((name) => `'${name}'`).join(', ')}) ORDER BY name`,
    'SELECT key, value FROM meta ORDER BY key',
  ]);
  const named = (type) => objects.filter((row) => row.type === type).map((row) => row.name);
  return {
    initialized: true,
    tables: named('table'),
    triggers: named('trigger'),
    meta: Object.fromEntries(meta.map((row) => [row.key, row.value])),
  };
}

/**
 * Upload this machine's registrations and baselines. A claim held here means
 * a lane is in use, and its record may be mid-change, so nothing is uploaded
 * while one is held. The latest receipt is uploaded only from a registry that
 * still decides claims itself: a registry that follows the table got its
 * receipts from the rows, and a copy here can be older than the row's.
 */
export function importLanes(coordinator, options = {}) {
  const registry = readEnvironmentRegistry(options);
  const follows = environmentRegistryAuthority(options) === 'shared';
  const claimed = Object.values(registry.targets)
    .filter(({ claim }) => claim && !isEnvironmentLeaseSentinel(claim, options)).map(({ target }) => target);
  if (claimed.length > 0) throw new EnvironmentRegistryError('LANE_IMPORT_CLAIM_HELD', { targets: claimed });
  const actor = laneActor(options);
  // Every lane is read and checked before the first one is sent.
  const uploads = Object.values(registry.targets).map((record) => {
    // The evidence root is this machine's path, and an attestation is this
    // machine's evidence. The last two keys belong to a removed feature that
    // old registry revisions still carry.
    const {
      evidenceRoot, claim: _claim, lastAttestation: _lastAttestation,
      ownership: _ownership, authorityOrigin: _authorityOrigin, ...registration
    } = record;
    const baseline = optional(() => readEnvironmentBaseline(evidenceRoot), 'BASELINE_MISSING');
    const receipt = follows ? null : optional(() => readEnvironmentDeployReceipt(evidenceRoot), 'DEPLOY_RECEIPT_MISSING');
    return { lane: record.target, sql: importLaneSql({ lane: record.target, registration, baseline, receipt, actor }) };
  });
  return {
    lanes: uploads.map(({ lane, sql }) => {
      const [rows] = coordinator.execute([sql]);
      return rows.length === 1
        ? { lane, imported: true, baseline: rows[0].has_baseline === 1, receipt: rows[0].has_receipt === 1 }
        : { lane, imported: false, reason: 'IN_USE' };
    }),
  };
}

function optional(read, missingCode) {
  try {
    return read();
  } catch (error) {
    if (error?.code === missingCode) return null;
    throw error;
  }
}

/**
 * The shared view of every lane. Every duration comes from the database
 * clock; this machine's clock is never compared with a lease.
 */
export function laneStatusView({ meta, lanes, log, readiness }) {
  const generatedAt = lanes[0]?.lease.now;
  return {
    schemaVersion: 'chickpea-lane-status/v1',
    mode: 'enforced',
    ...(generatedAt === undefined ? {} : { generatedAt: new Date(generatedAt * 1_000).toISOString() }),
    meta,
    lanes: lanes.map(({ lease, takeable, grace, lastOperation, registration, baseline, receipt }) => {
      const takeableAt = lease.nonce === null && lease.phase === 'idle' ? lease.expiresAt : lease.expiresAt + grace;
      return {
        lane: lease.lane,
        state: lease.nonce === null ? (takeable ? 'free' : 'window') : (takeable ? 'expired' : 'held'),
        epoch: lease.epoch,
        holder: lease.holder && {
          hostname: lease.holder.hostname,
          worktree: lease.holder.worktree,
          branch: lease.holder.branch,
          head: lease.holder.head.slice(0, 8),
        },
        phase: lease.phase,
        idleSeconds: lease.nonce === null || lease.renewedAt === null ? null : Math.round(lease.now - lease.renewedAt),
        takeableInSeconds: Math.max(0, Math.round(takeableAt - lease.now)),
        holdReason: lease.holdReason,
        lastOperation,
        registered: registration !== null,
        baseline: baseline !== null,
        receipt: receipt !== null,
        readyOn: readiness.filter((entry) => entry.lane === lease.lane).map((entry) => ({
          hostname: entry.hostname,
          grade: entry.grade,
          reasons: entry.reasons,
          ...(entry.ageSeconds > READINESS_VALID_SECONDS ? { stale: true } : {}),
        })),
      };
    }),
    recent: log.map(({ at, ...entry }) => ({ at: new Date(at * 1_000).toISOString(), ...entry })),
  };
}

export function readLanesStatus(coordinator, now) {
  return laneStatusView(readLaneTable(coordinator, now));
}

/** The view as the table a person reads: holder, idle time, when the lane is takeable, and where it is usable. */
export function renderLaneStatus(view) {
  const minutes = (seconds) => (seconds < 90 ? `${seconds}s` : `${Math.round(seconds / 60)}m`);
  const rows = view.lanes.map((lane) => {
    const usable = lane.readyOn.filter((entry) => !entry.stale);
    const ready = usable.filter((entry) => entry.grade === 'ready').map((entry) => entry.hostname);
    const limited = usable.filter((entry) => entry.grade !== 'ready')
      .map((entry) => `${entry.hostname}: ${entry.grade}${entry.reasons[0] ? `, ${entry.reasons[0]}` : ''}`);
    return [
      lane.lane,
      lane.holder
        ? `${lane.holder.hostname}  ${lane.holder.worktree.split('/').pop()} (${lane.holder.branch})${lane.holdReason ? `  hold: ${lane.holdReason}` : ''}`
        : lane.state === 'window' ? 'free (step window open)' : 'free',
      lane.idleSeconds === null ? '' : minutes(lane.idleSeconds),
      lane.state === 'free' ? '' : lane.takeableInSeconds === 0 ? 'now' : `in ${minutes(lane.takeableInSeconds)}`,
      `${ready.join(', ')}${limited.length ? `${ready.length ? '  ' : ''}(${limited.join('; ')})` : ''}`,
    ];
  });
  const table = [['lane', 'holder', 'idle', 'takeable', 'ready on'], ...rows];
  const widths = table[0].map((_, column) => Math.max(...table.map((row) => row[column].length)));
  return `${table.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd()).join('\n')}\n`;
}

/**
 * `env status` on a machine with the coordinator file: the local view, plus
 * the shared view of every lane. When the table cannot be reached, the last
 * view this machine read is printed with its age.
 */
export function readSharedStatus(coordinator, options, cacheFile) {
  let leases;
  try {
    const { table } = syncLanes(coordinator, options);
    leases = laneStatusView(table);
    try { writeFileSync(cacheFile, `${JSON.stringify({ readAt: Date.now(), leases })}\n`, { mode: 0o600 }); } catch { /* advisory */ }
  } catch (error) {
    if (error?.code !== 'LANE_COORDINATOR_UNAVAILABLE' && error?.code !== 'LANE_COORDINATOR_BUSY') throw error;
    let cached;
    try { cached = JSON.parse(readFileSync(cacheFile, 'utf8')); } catch { throw error; }
    leases = { ...cached.leases, cachedAgeSeconds: Math.max(0, Math.round((Date.now() - cached.readAt) / 1_000)) };
  }
  return { ...readEnvironmentStatus({ ...options, worktreePath: options.worktreePath ?? process.cwd() }), leases };
}

/** `env sync [--rebuild]`: make this machine's registry follow the rows, converting one that still decides claims itself. */
export function syncCommand(coordinator, options, { rebuild = false } = {}) {
  const setAside = rebuild ? setAsideLocalRegistry(options) : null;
  // A registry that decided claims until now holds the newest receipts, so the
  // rows get them before this machine starts to follow the rows. A lane that is
  // claimed here keeps its row: its holder's lease stands, and its next commit updates it.
  if (environmentRegistryAuthority(options) === 'host') {
    try { importLanes(coordinator, options); } catch (error) {
      if (error?.code !== 'LANE_IMPORT_CLAIM_HELD') throw error;
    }
  }
  const result = syncLanes(coordinator, { ...options, convert: true });
  return {
    synced: true,
    authority: result.authority,
    created: result.created,
    changed: result.changed,
    registryRevision: result.registryRevision,
    lanes: result.table.lanes.map(({ lease }) => lease.lane),
    released: result.demoted.map(({ target }) => target),
    baselinesChanged: result.baselinesChanged,
    ...(setAside?.aside ? { setAside: setAside.aside } : {}),
  };
}

/**
 * The lane this worktree lost, or null. A worktree's marker names the lease
 * it claimed under. When the table no longer carries that nonce, the lane has
 * a new holder or was released by force. The marker is removed here, so the
 * worktree is told once and can then claim again.
 */
export function consumeLostLease(table, worktreePath) {
  const held = heldLane(worktreePath);
  if (!held || table.lanes.find(({ lease }) => lease.lane === held.lane)?.lease.nonce === held.nonce) return null;
  try { unlinkSync(join(worktreePath, '.chickpea-environment')); } catch { /* already gone */ }
  return held.lane;
}

function laneActor(options) {
  return {
    machine: options.hostFingerprint ?? currentHostFingerprint(options),
    hostname: options.machineLabel ?? machineLabel(),
  };
}

/** This worktree's claim on `lane` when a lease backs it, else `CLAIM_REQUIRED`. */
function heldClaim(lane, options) {
  const claim = readEnvironmentRegistry(options).targets[lane]?.claim;
  if (!claim || isEnvironmentLeaseSentinel(claim, options)) throw new EnvironmentRegistryError('CLAIM_REQUIRED');
  return claim;
}

function publicHolder(lease) {
  return lease?.holder ? { hostname: lease.holder.hostname, worktree: lease.holder.worktree, branch: lease.holder.branch } : null;
}

/**
 * Claim `lane`, or the first takeable lane when none is named, free before
 * expired. The acquire is one conditional UPDATE, so of two machines that try
 * at once exactly one gets the lane. Hydrate then brings this machine in line
 * with the row and the live Worker.
 */
export async function claimLane(coordinator, lane, options, synced) {
  const sync = synced ?? syncLanes(coordinator, options);
  if (sync.authority !== 'shared') {
    throw new EnvironmentRegistryError('AMBIGUOUS_ENVIRONMENT_AUTHORITY', { next: 'npm run env -- sync' });
  }
  const worktree = resolveEnvironmentWorktree(options);
  const registry = readEnvironmentRegistry(options);
  const mine = Object.values(registry.targets).find(({ claim }) => claim?.canonicalWorktreePath === worktree.path);
  if (mine) throw new EnvironmentRegistryError('WORKTREE_ALREADY_CLAIMED', { target: mine.target });
  const known = sync.table.lanes.filter(({ lease }) => activeEnvironmentTargets.includes(lease.lane));
  const resumable = (row) => row.lease.nonce !== null && row.lease.holder.worktree === worktree.path
    && row.lease.holder.machine === laneActor(options).machine;
  const candidates = lane
    ? known.filter(({ lease }) => lease.lane === lane)
    : [...known.filter(resumable), ...known.filter(({ takeable, lease }) => takeable && lease.nonce === null),
      ...known.filter(({ takeable, lease }) => takeable && lease.nonce !== null)];
  if (lane && candidates.length === 0) throw new EnvironmentRegistryError('TARGET_NOT_REGISTERED', { target: lane });
  for (const row of candidates) {
    const holder = { ...laneActor(options), worktree: worktree.path, branch: worktree.branch, head: worktree.revision };
    // An acquire that landed before this machine recorded it: the row already names this worktree.
    let lease = resumable(row) ? row.lease : null;
    if (!lease) {
      let result = acquireLease(coordinator.execute, { lane: row.lease.lane, nonce: randomUUID(), holder });
      // Provable on this machine: the holder's worktree is gone, so nothing can release its lease.
      if (!result.ok && row.lease.holder?.machine === holder.machine
        && !(options.worktreeExists ?? existsSync)(row.lease.holder.worktree)
        && leaseCall(coordinator.execute, 'force', {
          lane: row.lease.lane, actor: { ...laneActor(options), reason: 'the holding worktree no longer exists' },
        }).ok) {
        result = acquireLease(coordinator.execute, { lane: row.lease.lane, nonce: randomUUID(), holder });
      }
      if (!result.ok) continue;
      lease = result.lease;
    }
    try {
      // The record may have changed between the first read and the acquire.
      const current = readLaneTable(coordinator).lanes.find((entry) => entry.lease.lane === lease.lane) ?? row;
      const hydrated = await hydrateLane(coordinator, current, { ...lease, intent: current.lease.intent }, options);
      return {
        ...hydrated,
        epoch: lease.epoch,
        takenFrom: row.lease.nonce !== null && !resumable(row) ? publicHolder(row.lease) : null,
      };
    } catch (error) {
      // The lane cannot be used from here. Another machine may be able to.
      try { leaseCall(coordinator.execute, 'release', { lane: lease.lane, nonce: lease.nonce }); } catch { /* it expires */ }
      try { syncLanes(coordinator, options); } catch { /* the next lane command syncs */ }
      throw error;
    }
  }
  if (!lane) throw new EnvironmentRegistryError('NO_TARGET_AVAILABLE');
  const current = readLease(coordinator.execute, lane);
  throw new EnvironmentRegistryError('TARGET_CLAIMED', {
    holder: publicHolder(current),
    ...(current ? { expiresInSeconds: Math.max(0, Math.round(current.expiresAt - current.now)) } : {}),
  });
}

/** What a claim found when it took the lane, as lines for stderr. The JSON result stays the claim. */
export function describeTakeover({ claim, resolution, takenFrom, unrecordedDeploy, schemaAhead, retired }) {
  return [
    `${claim.target} is held by this worktree under the shared lease (${resolution})`,
    ...(takenFrom ? [`taken over from ${takenFrom.hostname} ${takenFrom.worktree}; treat fixtures this run did not create as foreign`] : []),
    ...(unrecordedDeploy ? ['the lane serves a deploy that no receipt recorded; its receipt was rebuilt from the Worker stamp'] : []),
    ...(schemaAhead ? ['the lane database is one recorded step ahead of the serving Worker; the next deploy catches up'] : []),
    ...(retired.length ? [`set aside from an earlier holding of this lane: ${retired.join(', ')}`] : []),
  ].map((line) => `lanes: ${line}\n`).join('');
}

/**
 * What `waitForEnvironmentClaim` waits on when the shared table decides: a
 * lane is free to try when the table says it is takeable, and a claim is an
 * acquire. A lane this machine could not hydrate is left out for this wait.
 */
export function laneWaitAdapter(coordinator, { warn = () => {} } = {}) {
  const unusable = new Set();
  let synced;
  return {
    readStatus(registryOptions) {
      synced = syncLanes(coordinator, registryOptions);
      if (synced.authority !== 'shared') {
        throw new EnvironmentRegistryError('AMBIGUOUS_ENVIRONMENT_AUTHORITY', { next: 'npm run env -- sync' });
      }
      const status = readEnvironmentStatus(registryOptions);
      const rows = new Map(synced.table.lanes.map((row) => [row.lease.lane, row]));
      const order = ({ target }) => {
        const row = rows.get(target);
        return !row?.takeable ? 2 : row.lease.nonce === null ? 0 : 1;
      };
      return {
        ...status,
        targets: status.targets
          .map((target) => (rows.get(target.target)?.takeable && status.selectedTarget !== target.target
            && !unusable.has(target.target) ? { ...target, claim: null } : target))
          .sort((left, right) => order(left) - order(right)),
      };
    },
    async claim(target, registryOptions) {
      try {
        const taken = await claimLane(coordinator, target, registryOptions, synced);
        warn(describeTakeover(taken));
        return taken.claim;
      } catch (error) {
        if (!UNUSABLE_LANE_ERRORS.includes(error?.code)) throw error;
        unusable.add(target);
        warn(`wait-claim: ${target} could not be taken over from this machine (${error.code}${error.details?.reason ? `: ${error.details.reason}` : ''})\n`);
        throw new EnvironmentRegistryError('TARGET_CLAIMED', { laneUnusable: true });
      }
    },
    release: (target, registryOptions) => releaseLane(coordinator, target, registryOptions),
    async reuse(target, registryOptions) {
      const claim = heldClaim(target, registryOptions);
      const { lease } = await renewLaneLease({
        lane: target, worktreePath: registryOptions.worktreePath, registryOptions, openCoordinator: () => coordinator,
      });
      return { claim, heartbeatAt: new Date(lease.now * 1_000).toISOString() };
    },
  };
}

/**
 * Move this worktree's claim to its current HEAD and count it as progress.
 * The local claim keeps the lease nonce, so the Worker stamp of the next
 * deploy still names the lease.
 */
export function restampLane(coordinator, lane, options, onReclaimed) {
  const claim = reclaimEnvironment(lane, {
    ...options, requireSameWorktree: true, leaseNonce: heldClaim(lane, options).leaseNonce, onReclaimed,
  });
  const worktree = resolveEnvironmentWorktree(options);
  const result = leaseCall(coordinator.execute, 'restamp', {
    lane, nonce: claim.leaseNonce,
    holder: { ...laneActor(options), worktree: worktree.path, branch: worktree.branch, head: worktree.revision },
  });
  if (!result.ok) throw lost(coordinator, lane, options);
  return claim;
}

/** `hold <lane> --for <duration> --reason <text>`: a declared quiet wait, capped by `meta`. */
export function holdLane(coordinator, lane, { seconds, reason }, options) {
  const result = leaseCall(coordinator.execute, 'hold', { lane, nonce: heldClaim(lane, options).leaseNonce, seconds, reason });
  if (!result.ok) throw lost(coordinator, lane, options);
  const heldForSeconds = Math.round(result.lease.expiresAt - result.lease.now);
  return { target: lane, held: true, reason, requestedSeconds: seconds, heldForSeconds, capped: heldForSeconds < seconds - 1 };
}

/**
 * Give the lane back. Every local check runs first, under the release fence.
 * The shared lease is then released by its nonce, and the local claim becomes
 * the sentinel in the same registry revision.
 */
export function releaseLane(coordinator, lane, options) {
  let taken = false;
  const releaseOptions = {
    ...options,
    ownerHeadMayMove: true,
    releaseSharedLease: (claim) => {
      taken = !leaseCall(coordinator.execute, 'release', { lane, nonce: claim.leaseNonce }).ok;
    },
  };
  const result = withEnvironmentReleaseFence(lane, releaseOptions, (fence) => releaseEnvironment(lane, {
    ...releaseOptions, expectedTargetLockRunId: fence.runId,
  }));
  // The local claim is gone either way. The lane had already changed hands.
  if (taken) throw new EnvironmentRegistryError('LEASE_LOST', { lane, reason: 'taken' });
  return result;
}

/**
 * `release <lane> --force [--now] --reason <text>`: evict the holder on
 * purpose. It refuses while a step window is open, because a deploy step may
 * still be running. `--now` drops that condition.
 */
export function forceReleaseLane(coordinator, lane, { now: evenIfMutating = false, reason }, options) {
  const result = leaseCall(coordinator.execute, 'force', { lane, actor: { ...laneActor(options), reason }, evenIfMutating });
  if (!result.ok) {
    const current = readLease(coordinator.execute, lane);
    if (!current) throw new EnvironmentRegistryError('TARGET_NOT_REGISTERED', { target: lane });
    throw new EnvironmentRegistryError('LANE_STEP_WINDOW_OPEN', {
      lane,
      holder: publicHolder(current),
      next: 'Wait for the step window to end, or pass --now when the holder\'s deploy step cannot still be running.',
    });
  }
  try { syncLanes(coordinator, options); } catch { /* the next lane command syncs */ }
  return {
    target: lane,
    forced: true,
    epoch: result.lease.epoch,
    ...(evenIfMutating ? { warning: 'A deploy step of the evicted holder may still be running against this lane.' } : {}),
  };
}

/** Publish the lane's receipt and settle its intent after a local reconciliation changed them. */
export function publishLaneReceipt(coordinator, lane, options) {
  const claim = heldClaim(lane, options);
  const evidenceRoot = readEnvironmentRegistry(options).targets[lane].evidenceRoot;
  if (existsSync(`${evidenceRoot}/deploy-intent.json`)) return { published: false };
  const receipt = optional(() => readEnvironmentDeployReceipt(evidenceRoot), 'DEPLOY_RECEIPT_MISSING');
  const result = leaseCall(coordinator.execute, 'commit', { lane, nonce: claim.leaseNonce, receipt });
  if (!result.ok) throw lost(coordinator, lane, options);
  return { published: true };
}

/** Record this machine's readiness verdicts for `env status`. `lanes` maps a lane to `{ verdict, reasons }`. */
export function recordLaneReadiness(coordinator, lanes, options = {}) {
  const entries = Object.entries(lanes).map(([lane, { verdict, reasons }]) => ({
    lane, grade: verdict, reasons: reasons.map(({ text }) => String(text).replace(/[\s\u0000-\u001f\u007f]+/gu, ' ').slice(0, 512)).slice(0, 16),
  }));
  if (entries.length) coordinator.execute([readinessSql({ ...laneActor(options), lanes: entries })]);
  return entries.length;
}

/** The lease moved on: the local registry follows, and the caller stops. */
function lost(coordinator, lane, options) {
  try { syncLanes(coordinator, options); } catch { /* the next lane command syncs */ }
  return new EnvironmentRegistryError('LEASE_LOST', { lane, reason: 'taken' });
}
