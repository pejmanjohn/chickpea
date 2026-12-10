/**
 * Taking over a lane (docs/design/lane-leases.md, "Taking over a lane").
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
  normalizeTarget,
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
const DEPLOY_AUTHORITY_FILES = Object.freeze(['deploy-intent.json', 'deploy-receipt.pending.json', 'deploy-prior-state.json']);
const SCHEMA_INTENT_FILE = 'schema-advancement-intent.json';

export function resolveLaneState({ lane, registration, receipt, intent, live, schemaHistory, issuedAt }) {
  const mismatch = (reason) => ({ resolution: 'identity_mismatch', reason });
  const stamp = live.stampedMetadata;
  // Migrations only add, so D1 one recorded step ahead of what the Worker was deployed with is adopted.
  // The Durable Object generation belongs to the serving version and cannot run ahead of it.
  const schemaFollows = (deployed) => {
    if (live.schemaGeneration === deployed) return true;
    const durableObject = (generation) => generation.slice(generation.indexOf(';do:'));
    const recorded = (intent?.priorSchemaGeneration === deployed && intent.schemaGeneration === live.schemaGeneration)
      || (schemaHistory !== undefined && schemaStep(deployed, live.schemaGeneration, schemaHistory()) === 'one_step');
    return recorded && durableObject(live.schemaGeneration) === durableObject(deployed);
  };
  if (!stamp) {
    const untouched = !receipt && live.activeVersion === registration.servingVersion
      && live.textBindings?.CHICKPEA_ENV_TARGET === lane
      && (!intent || intent.priorServingVersion === live.activeVersion)
      && schemaFollows(registration.schemaGeneration);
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
  const schemaAhead = live.schemaGeneration !== stamp.schemaGeneration;
  if (!schemaFollows(stamp.schemaGeneration)) {
    return mismatch('the live schema is not one recorded D1 step ahead of the serving Worker');
  }
  const served = (backing) => ({ ...registration, ...servedBy(backing), schemaGeneration: live.schemaGeneration });
  if (receipt && receipt.activeVersion === live.activeVersion
    && RECEIPT_STAMP_KEYS.every((key) => stableEnvironmentJson(receipt[key]) === stableEnvironmentJson(stamp[key]))) {
    return { resolution: 'receipt', registration: served(receipt), receipt, settle: Boolean(intent), schemaAhead, unrecordedDeploy: false };
  }
  // One lease nonce stamps every deploy of a holding, so the nonce alone does not say this intent's deploy went live.
  const activated = Boolean(intent) && stamp.claimNonce === intent.claimNonce && live.activeVersion !== intent.priorServingVersion;
  const synthesized = signEnvironmentDeployReceipt({
    schemaVersion: 'chickpea-environment-deploy-receipt/v1',
    ...Object.fromEntries(RECEIPT_STAMP_KEYS.map((key) => [key, stamp[key]])),
    authDatabaseBinding: registration.authDatabaseBinding,
    transport: registration.transport,
    activeVersion: live.activeVersion,
    ...(activated && intent.installContractDigest !== undefined
      ? { installContractDigest: intent.installContractDigest, setupFlowDigest: intent.setupFlowDigest } : {}),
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

export async function hydrateLane(coordinator, row, lease, options = {}) {
  const lane = lease.lane;
  const evidenceRoot = readEnvironmentRegistry(options).targets[lane]?.evidenceRoot;
  if (!evidenceRoot) throw new EnvironmentRegistryError('TARGET_NOT_REGISTERED', { target: lane });
  const registration = laneRowRegistration(row);
  normalizeTarget({ ...registration, evidenceRoot, claim: null, lastAttestation: null });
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
  let state;
  try {
    state = resolveLaneState({
      lane,
      registration,
      receipt: laneRowReceipt(row),
      intent: lease.intent,
      live,
      schemaHistory: () => readLocalEnvironmentContract({ projectRoot: options.worktreePath ?? process.cwd() }).schemaHistory,
      issuedAt: new Date(options.now ? options.now() : Date.now()).toISOString(),
    });
  } catch (error) {
    // A stamp or an intent that cannot make a valid receipt is a lane nobody can vouch for.
    if (!(error instanceof EnvironmentPreflightError)) throw error;
    state = { resolution: 'identity_mismatch', reason: error.code };
  }
  if (state.resolution === 'identity_mismatch') {
    throw new EnvironmentRegistryError('LANE_IDENTITY_MISMATCH', { lane, reason: state.reason });
  }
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
