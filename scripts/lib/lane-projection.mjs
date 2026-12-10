/**
 * This machine's registry as a projection of the shared lease rows
 * (docs/design/lane-leases.md, "Where things live").
 *
 * The rows decide who holds a lane. The local registry keeps its v2 format and
 * its same-machine fences, and follows the rows: a lane this machine holds
 * carries the holder's claim under the lease nonce, and every other lane
 * carries a sentinel claim, so no checkout can claim it from the local file.
 */
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import { validateEnvironmentDeployReceipt, writeSharedEnvironmentEvidence } from './environment-preflight.mjs';
import {
  EnvironmentRegistryError,
  activeEnvironmentTargets,
  defaultEnvironmentRoot,
  detachEnvironmentLeases,
  projectEnvironmentLeases,
  readEnvironmentRegistry,
} from './environment-registry.mjs';
import { laneStatusSql, parseLaneStatus } from './lane-lease.mjs';

const MACHINE_LOCAL_KEYS = Object.freeze(['evidenceRoot', 'claim', 'lastAttestation', 'installation', 'ownership', 'authorityOrigin']);

/** Every lane row with its server-judged lease state, plus `meta`, the log tail and readiness. */
export function readLaneTable(coordinator, now) {
  return parseLaneStatus(coordinator.execute(laneStatusSql(now)));
}

/** A row's receipt when it is a well-formed receipt for that lane, else null. */
export function laneRowReceipt(row) {
  if (row.receipt === null) return null;
  try {
    const receipt = validateEnvironmentDeployReceipt(row.receipt);
    return receipt.target === row.lease.lane ? receipt : null;
  } catch {
    return null;
  }
}

/**
 * The lane's shared record as a local registration, without the keys each
 * machine owns. What the lane serves comes from the last committed receipt.
 * Health is unknown until a holder observes the Worker, so it reads as ready.
 */
export function laneRowRegistration(row) {
  if (row.registration === null || row.registration.target !== row.lease.lane) {
    throw new EnvironmentRegistryError('INVALID_LANE_ROW', { lane: row.lease.lane });
  }
  const registration = Object.fromEntries(Object.entries(row.registration).filter(([key]) => !MACHINE_LOCAL_KEYS.includes(key)));
  const receipt = laneRowReceipt(row);
  return {
    ...registration,
    ...(receipt ? servedBy(receipt) : {}),
    reachable: true,
    identityMatches: true,
  };
}

/** The registration fields a deploy receipt decides. */
export function servedBy(receipt) {
  return {
    servingVersion: receipt.activeVersion,
    sourceRevision: receipt.sourceRevision,
    sourceDirty: receipt.sourceDirty,
    schemaGeneration: receipt.schemaGeneration,
    setupFlowUnprovenSince: receipt.setupFlowUnprovenSince ?? null,
  };
}

/**
 * Make the local registry follow `table`. A registry that still decides
 * claims itself is converted only with `convert`. Returns the registry's
 * projection result and the lanes whose baseline changed on this machine.
 */
export function projectLaneTable(table, options = {}) {
  const rows = table.lanes.filter(({ lease, registration }) => activeEnvironmentTargets.includes(lease.lane) && registration !== null);
  const projection = projectEnvironmentLeases(rows.map((row) => ({
    target: row.lease.lane,
    registration: laneRowRegistration(row),
    heldNonce: row.lease.nonce,
  })), options);
  if (projection.authority !== 'shared') return { ...projection, baselinesChanged: [] };
  const registry = readEnvironmentRegistry(options);
  const baselinesChanged = [];
  for (const row of rows) {
    const record = registry.targets[row.lease.lane];
    // The holder's own copy stands while it works on the lane.
    if (!record || row.baseline === null || record.claim?.leaseNonce === row.lease.nonce) continue;
    const existed = existsSync(join(record.evidenceRoot, 'environment-baseline.json'));
    if (writeSharedEnvironmentEvidence(record.evidenceRoot, { baseline: row.baseline }).baseline && existed) {
      baselinesChanged.push(row.lease.lane);
    }
  }
  return { ...projection, baselinesChanged };
}

/** Read the rows and make the local registry follow them. */
export function syncLanes(coordinator, options = {}) {
  const table = readLaneTable(coordinator);
  return { table, ...projectLaneTable(table, options) };
}

/**
 * Undo `env sync` on this machine, without the table: the registry decides
 * claims again. With `setAside`, the whole registry directory, evidence
 * included, then moves to a sibling, which leaves a machine that never hosted
 * a registry as it was. Returns what it did; a second run does nothing.
 */
export function leaveSharedLeases(options = {}, { setAside = false } = {}) {
  const root = options.root ?? defaultEnvironmentRoot();
  if (!existsSync(join(root, 'registry.json'))) return { authority: 'missing', changed: false };
  const left = detachEnvironmentLeases(options);
  if (!setAside) return left;
  const aside = `${root}.left-${new Date(options.now ? options.now() : Date.now()).toISOString().replace(/[:.]/gu, '-')}`;
  renameSync(root, aside);
  return { authority: 'missing', changed: true, setAside: aside };
}

/**
 * Move a registry that cannot be read out of the way, so the next sync builds
 * a new one from the rows. Evidence roots stay where they are.
 */
export function setAsideLocalRegistry(options = {}) {
  const root = options.root ?? defaultEnvironmentRoot();
  const aside = `${root}.corrupt-${new Date(options.now ? options.now() : Date.now()).toISOString().replace(/[:.]/gu, '-')}`;
  const moved = [];
  for (const name of ['registry.json', 'revisions', 'lease-projection.json', 'lease-sentinels']) {
    if (!existsSync(join(root, name))) continue;
    mkdirSync(aside, { recursive: true, mode: 0o700 });
    renameSync(join(root, name), join(aside, name));
    moved.push(name);
  }
  return { aside: moved.length ? aside : null, moved };
}
