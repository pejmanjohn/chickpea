/**
 * `npm run env -- lanes init|import|status`, and the shadow writes that
 * `claim`, `wait-claim` and `release` add to the shared lease table
 * (docs/design/lane-leases.md, migration step 1).
 *
 * The local registry stays the authority. A shadow write runs after the local
 * claim or release has succeeded and printed its result. It reports to stderr
 * and never throws.
 */
import { appendFileSync } from 'node:fs';
import { hostname } from 'node:os';

import { readEnvironmentBaseline, readEnvironmentDeployReceipt } from './environment-preflight.mjs';
import { EnvironmentRegistryError, readEnvironmentRegistry } from './environment-registry.mjs';
import {
  DEFAULT_NOW_SQL,
  LANE_TABLES,
  LANE_TRIGGERS,
  acquireLease,
  importLaneSql,
  laneSchemaSql,
  laneStatementProbeSql,
  laneStatusSql,
  laneTriggerSql,
  leaseCall,
  parseLaneStatus,
  readLease,
} from './lane-lease.mjs';

// A claim prints its result first, and a caller may kill the command soon
// after, so one shadow write gets this long in total.
const SHADOW_BUDGET_MS = 10_000;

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
 * Upload this machine's registrations, baselines and latest receipts. A local
 * claim means a lane is in use, and its record may be mid-change, so nothing
 * is uploaded while one is held.
 */
export function importLanes(coordinator, options = {}) {
  const registry = readEnvironmentRegistry(options);
  const claimed = Object.values(registry.targets).filter(({ claim }) => claim).map(({ target }) => target);
  if (claimed.length > 0) throw new EnvironmentRegistryError('LANE_IMPORT_CLAIM_HELD', { targets: claimed });
  const actor = { machine: registry.hostFingerprint, hostname: hostname() };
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
    const receipt = optional(() => readEnvironmentDeployReceipt(evidenceRoot), 'DEPLOY_RECEIPT_MISSING');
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

/** Every duration comes from the database clock; this machine's clock is never compared with a lease. */
export function readLanesStatus(coordinator, now = DEFAULT_NOW_SQL) {
  const { meta, lanes, log } = parseLaneStatus(coordinator.execute(laneStatusSql(now)));
  const generatedAt = lanes[0]?.lease.now;
  return {
    schemaVersion: 'chickpea-lane-status/v1',
    mode: 'shadow',
    ...(generatedAt === undefined ? {} : { generatedAt: new Date(generatedAt * 1_000).toISOString() }),
    meta,
    lanes: lanes.map(({ lease, takeable, grace, lastOperation, registered, baseline, receipt }) => {
      const takeableAt = lease.nonce === null ? lease.expiresAt : lease.expiresAt + grace;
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
        registered,
        baseline,
        receipt,
      };
    }),
    recent: log.map(({ at, ...entry }) => ({ at: new Date(at * 1_000).toISOString(), ...entry })),
  };
}

/** After a successful local claim: acquire the same lane in the shared table under the claim's nonce. */
export function shadowLaneClaim(openCoordinator, claim, stderr) {
  shadow(openCoordinator, 'acquire', claim.target, stderr, ({ execute }) => {
    const result = acquireLease(execute, {
      lane: claim.target,
      nonce: claim.leaseNonce,
      holder: {
        machine: claim.hostFingerprint,
        hostname: hostname(),
        worktree: claim.canonicalWorktreePath,
        branch: claim.branch,
        head: claim.claimedRevision,
      },
    });
    if (result.ok) return { agreed: `epoch ${result.lease.epoch}` };
    return { disagreement: `claimed here, but ${describe(readLease(execute, claim.target))}` };
  });
}

/**
 * After a successful local release. `claim` is the claim as it stood before
 * the release. A restamp rotates the local nonce and is not shadowed, so the
 * shared lease is matched by its holder, then released under its own epoch
 * and nonce.
 */
export function shadowLaneRelease(openCoordinator, claim, stderr) {
  shadow(openCoordinator, 'release', claim.target, stderr, ({ execute }) => {
    const current = readLease(execute, claim.target);
    if (current?.holder?.machine !== claim.hostFingerprint
      || current.holder.worktree !== claim.canonicalWorktreePath) {
      return { disagreement: `released here, but ${describe(current)}` };
    }
    return leaseCall(execute, 'release', current).ok
      ? { agreed: `epoch ${current.epoch}` }
      : { disagreement: 'released here, but the shared lease changed hands first' };
  });
}

function describe(lease) {
  if (!lease) return 'the shared table has no row for the lane (run `npm run env -- lanes import`)';
  if (lease.nonce === null) {
    return lease.expiresAt > lease.now
      ? `the shared row is closed by a step window for ${Math.round(lease.expiresAt - lease.now)} s`
      : 'the shared lease is free';
  }
  return `the shared lease is held by ${lease.holder.hostname} ${lease.holder.worktree} (epoch ${lease.epoch})`;
}

function shadow(openCoordinator, operation, lane, stderr, run) {
  let coordinator;
  let entry;
  try {
    coordinator = openCoordinator?.({ budgetMs: SHADOW_BUDGET_MS });
    if (!coordinator) return;
    const outcome = run(coordinator);
    if (outcome.agreed) {
      stderr(`lanes: shadow ${operation} on ${lane} agreed (${outcome.agreed})\n`);
      return;
    }
    entry = { outcome: 'disagreement', detail: outcome.disagreement };
    stderr(`lanes: shadow ${operation} on ${lane} disagrees: ${outcome.disagreement}\n`);
  } catch (error) {
    entry = {
      outcome: 'failed',
      detail: error instanceof EnvironmentRegistryError ? error.code : 'UNKNOWN',
      ...(typeof error?.details?.reason === 'string' ? { reason: error.details.reason } : {}),
    };
    stderr(`lanes: shadow ${operation} on ${lane} did not run (${entry.detail})\n`);
  }
  try {
    if (coordinator?.shadowLog) {
      appendFileSync(coordinator.shadowLog,
        `${JSON.stringify({ at: new Date().toISOString(), lane, operation, ...entry })}\n`, { mode: 0o600 });
    }
  } catch { /* the log is advisory */ }
}
