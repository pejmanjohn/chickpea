/**
 * The `npm run env` commands that go through the shared lease table
 * (docs/design/lane-leases.md, migration step 2): `claim`, `wait-claim`,
 * `restamp`, `release`, `reclaim`, `hold`, `sync`, `status`, `notes` and
 * `lanes init|import|status`.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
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
import { EnvironmentWaitError } from './environment-wait.mjs';
import { hydrateLane } from './lane-hydrate.mjs';
import {
  LANE_RECORD_COLUMN_SQL,
  LANE_TABLES,
  LANE_TRIGGERS,
  acquireLease,
  importLaneSql,
  laneNotesReadSql,
  laneNotesSql,
  laneSchemaSql,
  laneStatementProbeSql,
  laneTriggerSql,
  leaseCall,
  leaseSql,
  machineLabel,
  parseLaneNotes,
  parseLeaseRows,
  readLease,
  readinessSql,
} from './lane-lease.mjs';
import { readLaneTable, setAsideLocalRegistry, syncLanes } from './lane-projection.mjs';
import { heldLane, renewLaneLease } from './lane-renewal.mjs';

const READINESS_VALID_SECONDS = 60 * 60;
const UNUSABLE_LANE_ERRORS = Object.freeze(['LANE_IDENTITY_MISMATCH', 'LANE_OBSERVATION_UNAVAILABLE', 'TARGET_MUTATION_LOCKED']);

export function initLanes(coordinator) {
  coordinator.execute(laneSchemaSql());
  if (coordinator.execute([LANE_RECORD_COLUMN_SQL.present])[0][0]?.present !== 1) coordinator.execute([LANE_RECORD_COLUMN_SQL.add]);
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

/** For `syncLanes`: says on `warn` what a sync did with the shared smoke ledger. Silent when it added nothing and nothing went wrong. */
export function ledgerReporter(warn) {
  return ({ mirrored, error }) => {
    if (mirrored) warn(`lanes: the shared smoke ledger added ${mirrored} line${mirrored === 1 ? '' : 's'} to this machine's ledger\n`);
    if (error) warn(`lanes: the shared smoke ledger was not mirrored to this machine (${error}); npm run env -- lanes ledger-sync shows why\n`);
  };
}

export function readSharedStatus(coordinator, options, cacheFile, warn = () => {}) {
  let leases;
  try {
    const { table } = syncLanes(coordinator, options, ledgerReporter(warn));
    leases = laneStatusView(table);
    try { writeFileSync(cacheFile, `${JSON.stringify({ readAt: Date.now(), leases })}\n`, { mode: 0o600 }); } catch {}
  } catch (error) {
    if (error?.code !== 'LANE_COORDINATOR_UNAVAILABLE' && error?.code !== 'LANE_COORDINATOR_BUSY') throw error;
    let cached;
    try { cached = JSON.parse(readFileSync(cacheFile, 'utf8')); } catch { throw error; }
    leases = { ...cached.leases, cachedAgeSeconds: Math.max(0, Math.round((Date.now() - cached.readAt) / 1_000)) };
  }
  const status = readEnvironmentStatus({ ...options, worktreePath: options.worktreePath ?? process.cwd() });
  const local = readEnvironmentRegistry(options).targets;
  return { ...status, targets: status.targets.map((entry) => leaseClaim(entry, local[entry.target]?.claim, options, leases)), leases };
}

/**
 * A lane this machine does not hold carries a sentinel claim that never
 * expires, so an older checkout sees it taken. A reader of this status, such
 * as Cloud's tenant lanes, sees the lease instead: no claim on a free lane, and
 * on a held one the time it can be taken.
 */
function leaseClaim(entry, claim, options, leases) {
  if (!entry.claim || !isEnvironmentLeaseSentinel(claim, options)) return entry;
  const lease = leases.lanes?.find((lane) => lane.lane === entry.target);
  if (!lease) return entry;
  if (lease.state === 'free') return { ...entry, claim: null };
  const at = leases.generatedAt === undefined ? Date.now() : Date.parse(leases.generatedAt);
  return { ...entry, claim: { ...entry.claim, expiresAt: new Date(at + lease.takeableInSeconds * 1_000).toISOString() } };
}

export function syncCommand(coordinator, options, { rebuild = false, warn = () => {} } = {}) {
  const setAside = rebuild ? setAsideLocalRegistry(options) : null;
  if (environmentRegistryAuthority(options) === 'host') {
    try { importLanes(coordinator, options); } catch (error) {
      if (error?.code !== 'LANE_IMPORT_CLAIM_HELD') throw error;
    }
  }
  const result = syncLanes(coordinator, { ...options, convert: true, ...(setAside?.aside ? { replacesRegistry: true } : {}) }, ledgerReporter(warn));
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

export function consumeLostLease(table, worktreePath) {
  const held = heldLane(worktreePath);
  if (!held || table.lanes.find(({ lease }) => lease.lane === held.lane)?.lease.nonce === held.nonce) return null;
  try { unlinkSync(join(worktreePath, '.chickpea-environment')); } catch {}
  return held.lane;
}

function syncIfReachable(coordinator, options) {
  try { syncLanes(coordinator, options); } catch { return false; }
  return true;
}

// Two machines can share a checkout path, and a copied machine identity file would share the fingerprint too.
function namesWorktree(lease, options, worktree) {
  const actor = laneActor(options);
  return lease.holder?.machine === actor.machine && lease.holder.hostname === actor.hostname && lease.holder.worktree === worktree.path;
}

function isLive(result) {
  return result.ok && result.lease.live;
}

function laneActor(options) {
  return {
    machine: options.hostFingerprint ?? currentHostFingerprint(options),
    hostname: options.machineLabel ?? machineLabel(),
  };
}

function heldClaim(lane, options) {
  const claim = readEnvironmentRegistry(options).targets[lane]?.claim;
  if (!claim || isEnvironmentLeaseSentinel(claim, options)) throw new EnvironmentRegistryError('CLAIM_REQUIRED');
  if (claim.canonicalWorktreePath !== resolveEnvironmentWorktree(options).path) throw new EnvironmentRegistryError('CLAIM_OWNER_MISMATCH');
  return claim;
}

function publicHolder(lease) {
  return lease?.holder ? { hostname: lease.holder.hostname, worktree: lease.holder.worktree, branch: lease.holder.branch } : null;
}

export async function claimLane(coordinator, lane, options, synced) {
  const sync = synced ?? syncLanes(coordinator, options);
  const worktree = resolveEnvironmentWorktree(options);
  const registry = readEnvironmentRegistry(options);
  const mine = Object.values(registry.targets).find(({ claim }) => claim?.canonicalWorktreePath === worktree.path);
  if (mine) throw new EnvironmentRegistryError('WORKTREE_ALREADY_CLAIMED', { target: mine.target });
  const known = sync.table.lanes.filter(({ lease }) => activeEnvironmentTargets.includes(lease.lane));
  const resumable = (row) => namesWorktree(row.lease, options, worktree);
  // A worktree holds one lane. While the table still names it for another, that one is resumed or released first.
  const own = known.find(resumable);
  if (own && lane && own.lease.lane !== lane) throw new EnvironmentRegistryError('WORKTREE_ALREADY_CLAIMED', { target: own.lease.lane });
  const candidates = lane
    ? known.filter(({ lease }) => lease.lane === lane)
    : [...known.filter(resumable), ...known.filter(({ takeable, lease }) => takeable && lease.nonce === null),
      ...known.filter(({ takeable, lease }) => takeable && lease.nonce !== null)];
  if (lane && candidates.length === 0) throw new EnvironmentRegistryError('TARGET_NOT_REGISTERED', { target: lane });
  for (const row of candidates) {
    const holder = { ...laneActor(options), worktree: worktree.path, branch: worktree.branch, head: worktree.revision };
    // The row named this worktree when it was read. A renewal proves the lease is still its own.
    let lease = resumable(row) && isLive(leaseCall(coordinator.execute, 'renew', { lane: row.lease.lane, nonce: row.lease.nonce }))
      ? row.lease : null;
    if (!lease) {
      let result = acquireLease(coordinator.execute, { lane: row.lease.lane, nonce: randomUUID(), holder });
      if (!result.ok && row.lease.holder?.machine === holder.machine && row.lease.holder?.hostname === holder.hostname
        && !(options.worktreeExists ?? existsSync)(row.lease.holder.worktree)
        && leaseCall(coordinator.execute, 'force', {
          lane: row.lease.lane, nonce: row.lease.nonce, actor: { ...laneActor(options), reason: 'the holding worktree no longer exists' },
        }).ok) {
        result = acquireLease(coordinator.execute, { lane: row.lease.lane, nonce: randomUUID(), holder });
      }
      if (!result.ok) continue;
      lease = result.lease;
    }
    try {
      const current = readLaneTable(coordinator).lanes.find((entry) => entry.lease.lane === lease.lane) ?? row;
      const hydrated = await hydrateLane(coordinator, current, { ...lease, intent: current.lease.intent }, options);
      return {
        ...hydrated,
        epoch: lease.epoch,
        takenFrom: row.lease.nonce !== null && !resumable(row) ? publicHolder(row.lease) : null,
      };
    } catch (error) {
      try { leaseCall(coordinator.execute, 'release', { lane: lease.lane, nonce: lease.nonce }); } catch {}
      syncIfReachable(coordinator, options);
      // Once the registry no longer carries the claim, its marker is not a lost lease, so the retry is not told LEASE_LOST.
      // While the registry still carries it, the release did not land, and the holding stays whole.
      if (heldLane(worktree.path)?.nonce === lease.nonce
        && readEnvironmentRegistry(options).targets[lease.lane]?.claim?.leaseNonce !== lease.nonce) {
        rmSync(join(worktree.path, '.chickpea-environment'), { force: true });
      }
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

export function describeTakeover({ claim, resolution, takenFrom, unrecordedDeploy, schemaAhead, retired }) {
  return [
    `${claim.target} is held by this worktree under the shared lease (${resolution})`,
    ...(takenFrom ? [`taken over from ${takenFrom.hostname} ${takenFrom.worktree}; treat fixtures this run did not create as foreign`] : []),
    ...(unrecordedDeploy ? ['the lane serves a deploy that no receipt recorded; its receipt was rebuilt from the Worker stamp'] : []),
    ...(schemaAhead ? ['the lane database is one recorded step ahead of the serving Worker; the next deploy catches up'] : []),
    ...(retired.length ? [`set aside from an earlier holding of this lane: ${retired.join(', ')}`] : []),
  ].map((line) => `lanes: ${line}\n`).join('');
}

export function laneWaitAdapter(coordinator, { warn = () => {}, selector = 'any' } = {}) {
  const unusable = new Set();
  let synced;
  let announced;
  // A wait polls. The command's first sync has said so if the ledger cannot be written, and each poll says only what it added.
  const reportAdded = ledgerReporter(warn);
  const onLedger = ({ mirrored }) => reportAdded({ mirrored });
  // The lane whose row names this worktree as holder. Only one can: a worktree holds one lane at a time.
  const ownRow = (registryOptions) => synced.table.lanes
    .find(({ lease }) => namesWorktree(lease, registryOptions, resolveEnvironmentWorktree(registryOptions))) ?? null;
  return {
    readStatus(registryOptions) {
      synced = syncLanes(coordinator, registryOptions, onLedger);
      const status = readEnvironmentStatus(registryOptions);
      const rows = new Map(synced.table.lanes.map((row) => [row.lease.lane, row]));
      // An acquire that landed before this machine recorded it. `claim` finishes it, so the wait offers that lane and no other.
      let own = status.selectedTarget ? null : ownRow(registryOptions)?.lease.lane ?? null;
      if (own && unusable.has(own)) {
        // The release after the failed takeover did not land. Until it does, this worktree is offered nothing else.
        if (leaseCall(coordinator.execute, 'release', { lane: own, nonce: rows.get(own).lease.nonce }).ok) {
          synced = syncLanes(coordinator, registryOptions, onLedger);
          for (const row of synced.table.lanes) rows.set(row.lease.lane, row);
          own = null;
        }
      }
      if (own && own !== announced) {
        announced = own;
        warn(`wait-claim: the shared table still names this worktree as the holder of ${own}; it resumes that lease and is offered no other lane. npm run env -- release ${own} gives it back\n`);
      }
      if (own && selector !== 'any' && selector !== own) {
        throw new EnvironmentWaitError('WAIT_WORKTREE_ALREADY_CLAIMED', { selectedTarget: own });
      }
      const offered = (target) => (own ? target === own : rows.get(target)?.takeable === true)
        && status.selectedTarget !== target && !unusable.has(target);
      const order = ({ target }) => {
        const row = rows.get(target);
        return !row?.takeable ? 2 : row.lease.nonce === null ? 0 : 1;
      };
      return {
        ...status,
        targets: status.targets
          .map((target) => (offered(target.target) ? { ...target, claim: null } : target))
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
    release: (target, registryOptions) => releaseLane(coordinator, target, registryOptions, warn),
    ownsMarker(registryOptions) {
      const marker = heldLane(registryOptions.worktreePath);
      const row = ownRow(registryOptions);
      return marker !== null && row?.lease.lane === marker.lane && row.lease.nonce === marker.nonce;
    },
    async reuse(target, registryOptions) {
      const claim = heldClaim(target, registryOptions);
      const { lease } = await renewLaneLease({
        lane: target, worktreePath: registryOptions.worktreePath, registryOptions, openCoordinator: () => coordinator,
      });
      // A claim in the registry whose marker is gone cannot be renewed. `restamp` writes the marker again.
      if (!lease) throw new EnvironmentRegistryError('MARKER_MISSING');
      return { claim, heartbeatAt: new Date(lease.now * 1_000).toISOString() };
    },
  };
}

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

export function holdLane(coordinator, lane, { seconds, reason }, options) {
  const result = leaseCall(coordinator.execute, 'hold', { lane, nonce: heldClaim(lane, options).leaseNonce, seconds, reason });
  if (!result.ok) throw lost(coordinator, lane, options);
  const heldForSeconds = Math.round(result.lease.expiresAt - result.lease.now);
  return { target: lane, held: true, reason, requestedSeconds: seconds, heldForSeconds, capped: heldForSeconds < seconds - 1 };
}

export function releaseLane(coordinator, lane, options, warn) {
  // An acquire that this machine never recorded left no local claim. The row is all there is to give back.
  const local = readEnvironmentRegistry(options).targets[lane]?.claim;
  if (!local || isEnvironmentLeaseSentinel(local, options)) {
    const row = readLease(coordinator.execute, lane);
    if (row?.nonce && namesWorktree(row, options, resolveEnvironmentWorktree(options))) {
      if (!leaseCall(coordinator.execute, 'release', { lane, nonce: row.nonce }).ok) {
        throw new EnvironmentRegistryError('LEASE_LOST', { lane, reason: 'taken' });
      }
      syncIfReachable(coordinator, options);
      return { target: lane, released: true };
    }
  }
  let taken = false;
  const releaseOptions = {
    ...options,
    ownerHeadMayMove: true,
    releaseSharedLease: (claim) => {
      const lease = { lane, nonce: claim.leaseNonce };
      let withBaseline;
      try {
        const baseline = readEnvironmentBaseline(readEnvironmentRegistry(options).targets[lane].evidenceRoot);
        withBaseline = leaseSql.release({ ...lease, baseline });
      } catch (error) {
        // The lane goes back either way. A baseline that cannot be read or sent stays this machine's problem.
        if (error?.code !== 'BASELINE_MISSING') {
          warn?.(`lanes: the local baseline of ${lane} could not be read, so the release leaves the shared one as it is\n`);
        }
      }
      taken = withBaseline
        ? parseLeaseRows(coordinator.execute([withBaseline])[0]) === null
        : !leaseCall(coordinator.execute, 'release', lease).ok;
    },
  };
  const result = withEnvironmentReleaseFence(lane, releaseOptions, (fence) => releaseEnvironment(lane, {
    ...releaseOptions, expectedTargetLockRunId: fence.runId,
  }));
  if (taken) throw new EnvironmentRegistryError('LEASE_LOST', { lane, reason: 'taken' });
  return result;
}

/** A table made before lane notes has no column for them until `lanes init` runs again. */
function notesCall(coordinator, sql) {
  try {
    return coordinator.execute([sql])[0];
  } catch (error) {
    if (error?.code === 'LANE_COORDINATOR_UNAVAILABLE' && /no such column: record/u.test(error.details?.reason ?? '')) {
      throw new EnvironmentRegistryError('LANE_NOTES_NOT_INITIALIZED', { next: 'npm run env -- lanes init' });
    }
    throw error;
  }
}

export function readLaneNotes(coordinator) {
  return parseLaneNotes(notesCall(coordinator, laneNotesReadSql()));
}

/**
 * The worktree that holds the lane writes its notes under its lease. With a
 * reason, any machine writes them whoever holds the lane.
 */
export function setLaneNotes(coordinator, lane, { text, reason }, options) {
  const notes = text.replace(/\r\n?/gu, '\n').trim() || null;
  const forced = reason !== undefined;
  const rows = notesCall(coordinator, laneNotesSql(forced
    ? { lane, notes, actor: { ...laneActor(options), reason } }
    : { lane, notes, nonce: heldClaim(lane, options).leaseNonce }));
  if (rows.length === 0) throw forced ? new EnvironmentRegistryError('TARGET_NOT_REGISTERED', { target: lane }) : lost(coordinator, lane, options);
  return { target: lane, notes: notes === null ? 'cleared' : 'set', forced };
}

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
  syncIfReachable(coordinator, options);
  return {
    target: lane,
    forced: true,
    epoch: result.lease.epoch,
    ...(evenIfMutating ? { warning: 'A deploy step of the evicted holder may still be running against this lane.' } : {}),
  };
}

export function publishLaneReceipt(coordinator, lane, options) {
  const claim = heldClaim(lane, options);
  const evidenceRoot = readEnvironmentRegistry(options).targets[lane].evidenceRoot;
  if (existsSync(`${evidenceRoot}/deploy-intent.json`)) return { published: false };
  const receipt = optional(() => readEnvironmentDeployReceipt(evidenceRoot), 'DEPLOY_RECEIPT_MISSING');
  const result = leaseCall(coordinator.execute, 'commit', { lane, nonce: claim.leaseNonce, receipt });
  if (!result.ok) throw lost(coordinator, lane, options);
  return { published: true };
}

export function recordLaneReadiness(coordinator, lanes, options = {}) {
  const entries = Object.entries(lanes).map(([lane, { verdict, reasons }]) => ({
    lane, grade: verdict, reasons: reasons.map(({ text }) => String(text).replace(/[\s\u0000-\u001f\u007f]+/gu, ' ').slice(0, 512)).slice(0, 16),
  }));
  if (entries.length) coordinator.execute([readinessSql({ ...laneActor(options), lanes: entries })]);
  return entries.length;
}

function lost(coordinator, lane, options) {
  syncIfReachable(coordinator, options);
  return new EnvironmentRegistryError('LEASE_LOST', { lane, reason: 'taken' });
}
