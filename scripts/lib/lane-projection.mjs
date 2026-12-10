/**
 * This machine's registry as a projection of the shared lease rows
 * (docs/design/lane-leases.md, "Where things live").
 */
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import { validateEnvironmentDeployReceipt, writeSharedEnvironmentEvidence } from './environment-preflight.mjs';
import {
  EnvironmentRegistryError,
  activeEnvironmentTargets,
  defaultEnvironmentRoot,
  detachEnvironmentLeases,
  environmentRegistryBuiltFromLeases,
  projectEnvironmentLeases,
  readEnvironmentRegistry,
} from './environment-registry.mjs';
import { laneStatusSql, parseLaneStatus } from './lane-lease.mjs';
import { openSmokeLedgerMirror } from './smoke-ledger-shared.mjs';

const MACHINE_LOCAL_KEYS = Object.freeze(['evidenceRoot', 'claim', 'lastAttestation', 'installation', 'ownership', 'authorityOrigin']);

export function readLaneTable(coordinator, now) {
  return parseLaneStatus(coordinator.execute(laneStatusSql(now)));
}

export function laneRowReceipt(row) {
  if (row.receipt === null) return null;
  try {
    const receipt = validateEnvironmentDeployReceipt(row.receipt);
    return receipt.target === row.lease.lane ? receipt : null;
  } catch {
    return null;
  }
}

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

export function servedBy(receipt) {
  return {
    servingVersion: receipt.activeVersion,
    sourceRevision: receipt.sourceRevision,
    sourceDirty: receipt.sourceDirty,
    schemaGeneration: receipt.schemaGeneration,
    setupFlowUnprovenSince: receipt.setupFlowUnprovenSince ?? null,
  };
}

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
    if (!record || row.baseline === null || record.claim?.leaseNonce === row.lease.nonce) continue;
    const existed = existsSync(join(record.evidenceRoot, 'environment-baseline.json'));
    if (writeSharedEnvironmentEvidence(record.evidenceRoot, { baseline: row.baseline }).baseline && existed) {
      baselinesChanged.push(row.lease.lane);
    }
  }
  return { ...projection, baselinesChanged };
}

/**
 * One call reads the lanes and the next page of the shared smoke ledger, so
 * the mirror costs a lane command no round trip. `onLedger` hears what the
 * mirror did as soon as it ran, so a sync that then refuses has still said it.
 */
export function syncLanes(coordinator, options = {}, onLedger = () => {}) {
  const status = laneStatusSql();
  const mirror = openSmokeLedgerMirror(coordinator);
  const answers = coordinator.execute(mirror ? [...status, mirror.sql] : status);
  if (mirror) onLedger(mirror.apply(answers[status.length]));
  const table = parseLaneStatus(answers.slice(0, status.length));
  return { table, ...projectLaneTable(table, options) };
}

export function leaveSharedLeases(options = {}, { setAside = false } = {}) {
  const root = options.root ?? defaultEnvironmentRoot();
  if (!existsSync(join(root, 'registry.json'))) return { authority: 'missing', changed: false };
  // Only a registry that sync built is set aside. One that existed before, converted or not, is this machine's own record.
  if (setAside && !environmentRegistryBuiltFromLeases(options)) throw new EnvironmentRegistryError('REGISTRY_PREDATES_SYNC');
  const left = detachEnvironmentLeases(options);
  if (!setAside) return left;
  const aside = `${root}.left-${new Date(options.now ? options.now() : Date.now()).toISOString().replace(/[:.]/gu, '-')}`;
  renameSync(root, aside);
  return { authority: 'missing', changed: true, setAside: aside };
}

export function setAsideLocalRegistry(options = {}) {
  const root = options.root ?? defaultEnvironmentRoot();
  let readable = true;
  try { readEnvironmentRegistry(options); } catch { readable = false; }
  if (readable) throw new EnvironmentRegistryError('REGISTRY_READABLE');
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
