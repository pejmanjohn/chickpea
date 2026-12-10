/**
 * Taking over a lane (docs/design/lane-leases.md, "Taking over a lane").
 *
 * Hydrate runs after every acquire. It trusts nothing local to the previous
 * holder: the lane's state comes from its shared row and from what the live
 * Worker serves. It is idempotent, so a crash reruns it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

import { targetLockPath } from '../../qa/live/safety/lock.ts';
import {
  EnvironmentPreflightError,
  observeEnvironmentWorker,
  readLocalEnvironmentContract,
  schemaStep,
  signEnvironmentDeployReceipt,
  writeSharedEnvironmentEvidence,
} from './environment-preflight.mjs';
import {
  EnvironmentRegistryError,
  adoptEnvironmentLease,
  readEnvironmentRegistry,
  readEnvironmentTargetLockStatus,
  stableEnvironmentJson,
} from './environment-registry.mjs';
import { leaseCall } from './lane-lease.mjs';
import { laneRowReceipt, laneRowRegistration, servedBy } from './lane-projection.mjs';

const STAMP_IDENTITY = Object.freeze({
  workerName: (registration) => registration.workerName,
  authDatabaseId: (registration) => registration.authDatabaseId,
  tagStateId: (registration) => registration.bindingIdentities.TAG_STATE,
  slackTeamId: (registration) => registration.workspaceId,
  slackAppId: (registration) => registration.slackAppId,
  slackBotUserId: (registration) => registration.botUserId,
});
const RECEIPT_STAMP_KEYS = Object.freeze([
  'target', 'sourceRevision', 'sourceDirty', 'claimNonce', 'registryRevision', 'schemaGeneration', 'workerName',
  'authDatabaseId', 'tagStateId', 'slackTeamId', 'slackAppId', 'slackBotUserId', 'manifestDigest',
  'setupContractDigest', 'baselineDigest',
]);
// Files a deploy leaves in the evidence root for its own resume. They bind to
// the claim nonce that wrote them, so a new lease has no use for them.
const DEPLOY_AUTHORITY_FILES = Object.freeze(['deploy-intent.json', 'deploy-receipt.pending.json', 'deploy-prior-state.json']);
const SCHEMA_INTENT_FILE = 'schema-advancement-intent.json';

/**
 * What the lane serves and which receipt backs it, from its shared record and
 * the live Worker. Pure.
 *
 * `resolution` is `receipt` (live is the last committed receipt), `activated`
 * (an open intent's deploy went live and its holder died before committing),
 * `not_activated` (an open intent's deploy never went live), `unrecorded` (a
 * complete stamp no receipt or intent accounts for), `registered` (the
 * registered Worker, which no guarded deploy has stamped yet) or
 * `identity_mismatch`, which a maintainer has to look at.
 */
export function resolveLaneState({ lane, registration, receipt, intent, live, schemaHistory, issuedAt }) {
  const mismatch = (reason) => ({ resolution: 'identity_mismatch', reason });
  const stamp = live.stampedMetadata;
  if (!stamp) {
    // Only the registered Worker may lack a stamp, before its first guarded deploy went live.
    const untouched = !receipt && live.activeVersion === registration.servingVersion
      && (!intent || intent.priorServingVersion === live.activeVersion);
    return untouched
      ? {
        resolution: intent ? 'not_activated' : 'registered',
        registration: { ...registration, schemaGeneration: live.schemaGeneration },
        receipt: null, settle: Boolean(intent), schemaAhead: false, unrecordedDeploy: false,
      }
      : mismatch('the live Worker carries no deploy stamp');
  }
  if (stamp.target !== lane || Object.entries(STAMP_IDENTITY).some(([field, expected]) => stamp[field] !== expected(registration))) {
    return mismatch('the live stamp names other resources than the lane registration');
  }
  // Migrations only add, so D1 one recorded step ahead of the Worker is adopted.
  // The Durable Object generation belongs to the serving version and cannot run ahead of it.
  const schemaAhead = live.schemaGeneration !== stamp.schemaGeneration;
  if (schemaAhead) {
    const durableObject = (generation) => generation.slice(generation.indexOf(';do:'));
    const recorded = (intent?.priorSchemaGeneration === stamp.schemaGeneration && intent.schemaGeneration === live.schemaGeneration)
      || (schemaHistory !== undefined && schemaStep(stamp.schemaGeneration, live.schemaGeneration, schemaHistory()) === 'one_step');
    if (!recorded || durableObject(live.schemaGeneration) !== durableObject(stamp.schemaGeneration)) {
      return mismatch('the live schema is not one recorded D1 step ahead of the serving Worker');
    }
  }
  const served = (backing) => ({ ...registration, ...servedBy(backing), schemaGeneration: live.schemaGeneration });
  if (receipt && receipt.activeVersion === live.activeVersion
    && RECEIPT_STAMP_KEYS.every((key) => stableEnvironmentJson(receipt[key]) === stableEnvironmentJson(stamp[key]))) {
    return { resolution: 'receipt', registration: served(receipt), receipt, settle: Boolean(intent), schemaAhead, unrecordedDeploy: false };
  }
  const activated = Boolean(intent) && stamp.claimNonce === intent.claimNonce;
  const synthesized = signEnvironmentDeployReceipt({
    schemaVersion: 'chickpea-environment-deploy-receipt/v1',
    ...Object.fromEntries(RECEIPT_STAMP_KEYS.map((key) => [key, stamp[key]])),
    authDatabaseBinding: registration.authDatabaseBinding,
    transport: registration.transport,
    activeVersion: live.activeVersion,
    ...(activated && intent.installContractDigest !== undefined
      ? { installContractDigest: intent.installContractDigest, setupFlowDigest: intent.setupFlowDigest } : {}),
    // Only the deploy's own intent knows whether its setup flow was proven.
    setupFlowUnprovenSince: activated ? intent.setupFlowUnprovenSince ?? null : stamp.sourceRevision,
    issuedAt,
  });
  const resolution = activated ? 'activated'
    : intent && live.activeVersion === intent.priorServingVersion ? 'not_activated' : 'unrecorded';
  return {
    resolution, registration: served(synthesized), receipt: synthesized, settle: true, schemaAhead,
    unrecordedDeploy: resolution === 'unrecorded',
  };
}

/**
 * Set aside what an earlier holding of this lane left in the evidence root.
 * A lock whose owner still runs here stops the takeover.
 */
function retireSupersededAuthority(evidenceRoot, leaseNonce, options) {
  const read = (name) => {
    try { return JSON.parse(readFileSync(join(evidenceRoot, name), 'utf8')); } catch { return null; }
  };
  const intent = read('deploy-intent.json');
  const schemaIntent = read(SCHEMA_INTENT_FILE);
  const superseded = [
    ...(intent && intent.claimNonce !== leaseNonce ? DEPLOY_AUTHORITY_FILES : []),
    ...(schemaIntent && schemaIntent.claimNonce !== leaseNonce ? [SCHEMA_INTENT_FILE] : []),
  ].filter((name) => existsSync(join(evidenceRoot, name)));
  const lock = readEnvironmentTargetLockStatus(evidenceRoot, {
    host: options.lockHost ?? hostname(),
    ...(options.isPidActive ? { isPidActive: options.isPidActive } : {}),
  });
  if (lock.status === 'live' || lock.status === 'foreign') {
    throw new EnvironmentRegistryError('TARGET_MUTATION_LOCKED', { status: lock.status });
  }
  const moves = superseded.map((name) => [join(evidenceRoot, name), name]);
  if (lock.status === 'stale' && intent && intent.claimNonce !== leaseNonce && lock.ownerRunId === intent.runId) {
    moves.push([targetLockPath(evidenceRoot), 'target.lock']);
  }
  if (moves.length === 0) return [];
  const aside = join(evidenceRoot, 'superseded', new Date(options.now ? options.now() : Date.now()).toISOString().replace(/[:.]/gu, '-'));
  mkdirSync(aside, { recursive: true, mode: 0o700 });
  for (const [from, name] of moves) renameSync(from, join(aside, name));
  return moves.map(([, name]) => name);
}

/**
 * Bring this machine in line with a lane whose lease `lease.nonce` this
 * worktree now holds: evidence files, one registry revision with the claim,
 * the worktree marker, and the row's intent settled. `row` is the lane's row
 * from the lane table.
 */
export async function hydrateLane(coordinator, row, lease, options = {}) {
  const lane = lease.lane;
  const registration = laneRowRegistration(row);
  let live;
  try {
    live = await (options.observeLaneWorker ?? observeEnvironmentWorker)(
      { target: lane, registration },
      { ...(options.providerContext ? { providerContext: options.providerContext } : {}) },
    );
  } catch (error) {
    if (!(error instanceof EnvironmentPreflightError)) throw error;
    const unavailable = ['WORKER_AUTHORITY_UNAVAILABLE', 'D1_SCHEMA_AUTHORITY_UNAVAILABLE'].includes(error.code);
    throw new EnvironmentRegistryError(unavailable ? 'LANE_OBSERVATION_UNAVAILABLE' : 'LANE_IDENTITY_MISMATCH', { lane, reason: error.code });
  }
  const state = resolveLaneState({
    lane,
    registration,
    receipt: laneRowReceipt(row),
    intent: lease.intent,
    live,
    schemaHistory: () => readLocalEnvironmentContract({ projectRoot: options.worktreePath ?? process.cwd() }).schemaHistory,
    issuedAt: new Date(options.now ? options.now() : Date.now()).toISOString(),
  });
  if (state.resolution === 'identity_mismatch') {
    throw new EnvironmentRegistryError('LANE_IDENTITY_MISMATCH', { lane, reason: state.reason });
  }
  const evidenceRoot = readEnvironmentRegistry(options).targets[lane]?.evidenceRoot;
  if (!evidenceRoot) throw new EnvironmentRegistryError('TARGET_NOT_REGISTERED', { target: lane });
  const retired = retireSupersededAuthority(evidenceRoot, lease.nonce, options);
  writeSharedEnvironmentEvidence(evidenceRoot, { baseline: row.baseline, receipt: state.receipt });
  const claim = adoptEnvironmentLease(lane, { leaseNonce: lease.nonce, registration: state.registration }, options);
  if (state.settle) {
    const settled = leaseCall(coordinator.execute, 'commit', {
      lane, nonce: lease.nonce, receipt: state.resolution === 'receipt' ? null : state.receipt,
    });
    if (!settled.ok) throw new EnvironmentRegistryError('LEASE_LOST', { lane });
  }
  return {
    claim,
    resolution: state.resolution,
    servingVersion: state.registration.servingVersion,
    schemaAhead: state.schemaAhead,
    unrecordedDeploy: state.unrecordedDeploy,
    retired,
  };
}
