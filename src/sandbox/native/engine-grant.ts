import { sourceGeneration, envelopeDigest, validSource, type ClaimSource } from './engine-source-contract.ts';
import { createHmac, randomBytes } from 'node:crypto';
import { constantTimeTextEqual } from '../../security/constant-time.ts';
import { ENGINE_DAEMON_PROTOCOL, ENGINE_TURN_MAX_MS, type DaemonRequest } from './daemon-protocol.ts';
import { decodeEngine, expiringSubscription, specs } from './engine-spec.ts';
import { companion } from './engine-policies.ts';
import { engineSandboxId, isOccurrenceRef } from './engine-config.ts';
import {
  MAX_TURN_LAUNCHES, MAX_TURN_MODEL_REQUESTS,
  type EngineEgressCall, type EngineEgressResult, type EngineGrant, type EngineJob, type EngineLinkRefusal,
  type EngineTurnRef, type Claim,
} from './engine-contract.ts';

export const ENGINE_GRANT_MAX_MS = ENGINE_TURN_MAX_MS + 5_000;

export function matchesRoute(turn: EngineTurnRef, job: EngineJob, installationId?: string) {
  return job.hostId === engineSandboxId(turn.turnJobId, installationId) && job.generation === 1 && job.harness === decodeEngine(turn) &&
    job.instanceId === turn.instanceId && job.fundingId === specs[decodeEngine(turn)].provider &&
    /^[a-zA-Z0-9._-]+$/.test(turn.apiModel) && job.model === specs[decodeEngine(turn)].provider + turn.apiModel;
}

export function same<T extends EngineJob | EngineTurnRef>(left: T, right: T) {
  if ('turnJobId' in left && 'turnJobId' in right && decodeEngine(left) !== decodeEngine(right)) return false;
  return (Object.keys(left) as (keyof T)[]).every(key => key === 'engine' || left[key] === right[key]);
}

export function placeholder(turn: Pick<EngineTurnRef, 'engine'>) {
  return specs[decodeEngine(turn)].prefix + randomBytes(16).toString('hex');
}

export function matchesSource(grant: EngineGrant, source?: ClaimSource) {
  return grant.version === 1 && (!grant.installationId ||
    grant.installationId === source?.installationId && source.expiresAt === null) &&
    validSource(source) && grant.deploymentId === source.installationId &&
    grant.generationDigest === sourceGeneration(source) && grant.turn.connection === grant.generationDigest &&
    grant.turn.installation === source.installationId && specs[decodeEngine(grant.turn)].provider === source.provider + '/';
}

export function refreshSource(grant: EngineGrant, source?: ClaimSource, expectedRevision?: string) {
  if (!source || !grant.source || !matchesSource(grant, source) || expectedRevision !== grant.source.revision ||
      source.authorizedAt < grant.source.authorizedAt) return false;
  grant.source = source;
  grant.bindingDigest = source.bindingDigest;
  grant.seal = envelopeDigest(source);
  return true;
}

function launchDigest(key: string, call: Claim) {
  // Consumer identity is fenced separately. Both peers must match every launch byte.
  const { consumer: _, source, ...projection } = call;
  const launch = { ...projection, generationDigest: sourceGeneration(source!) };
  const encoded = JSON.stringify(launch, (_, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHmac('sha256', key).update(encoded).digest('hex');
}

export function launchGrant(
  call: Claim, key: string, expiresAt: number, previous?: EngineGrant,
): EngineGrant | EngineLinkRefusal {
  const { turn, request: { job }, replaces, restore, restoredFileCheck } = call;
  if (!matchesRoute(turn, job, call.installationId) || (restoredFileCheck && !restore?.length) || (!replaces && restore)) return 'no_grant';
  const engine = decodeEngine(turn);
  const spec = companion[engine];
  const { installationId, deploymentId, source } = call;
  if (installationId && (installationId !== source?.installationId || source.expiresAt !== null) ||
      !validSource(source) || source.installationId !== deploymentId ||
      turn.installation !== deploymentId || turn.connection !== sourceGeneration(source) ||
      spec.provider !== source.provider + '/') return 'no_grant';
  if (previous && (previous.installationId !== installationId || previous.deploymentId !== deploymentId ||
      !matchesSource(previous, source))) return 'no_grant';
  const digest = launchDigest(key, call);
  if (previous) {
    if (previous.report?.refusal || previous.listRejected) return 'no_grant';
    if (!same(turn, previous.turn)) return 'busy';
    if (same(job, previous.job)) {
      const matched = previous.launchDigest === digest;
      return matched && (previous.session === 'open' || (call.consumer && !previous.consumer && previous.session === 'stopping'))
        ? previous : 'no_grant';
    }
    if (previous.job.submissionId !== replaces || job.expiresAt !== previous.job.expiresAt) return 'busy';
    if (previous.launches >= MAX_TURN_LAUNCHES) return 'launch_limit';
    if (previous.cancelAt || previous.session !== 'erased' || job.submissionId === previous.first.submissionId) return 'no_grant';
  } else if (replaces) return 'no_grant';
  return {
    ...(call.attachBy ? { attachBy: call.attachBy, ...(call.consumer ? { consumer: call.consumer } : {}) } : {}),
    ...(installationId ? { installationId } : {}),
    version: 1, deploymentId, source, generationDigest: sourceGeneration(source),
    bindingDigest: source.bindingDigest, seal: envelopeDigest(source),
    turn, first: previous?.first ?? job, job, launchDigest: digest, expiresAt, session: 'open',
    launches: (previous?.launches ?? 0) + 1, spent: previous?.spent ?? 0, spentSeq: 0, permittedSeq: 0,
    placeholder: placeholder(turn),
    ...spec.policy.binding?.(call.request.command.turn),
  };
}

export function prepareMessage(call: Claim, grant: EngineGrant): DaemonRequest {
  const launch = { placeholder: grant.placeholder, maxModelRequests: Math.max(1, MAX_TURN_MODEL_REQUESTS - grant.spent) };
  const engine = decodeEngine(grant.turn);
  if (!call.restore?.length) return { v: ENGINE_DAEMON_PROTOCOL, kind: 'prepare', engine, launch };
  return {
    v: ENGINE_DAEMON_PROTOCOL, kind: 'restore', engine, request: call.request,
    launch: {
      ...launch, restore: call.restore,
      ...(call.restoredFileCheck ? { fileCheck: call.restoredFileCheck } : {}),
    },
  };
}

export function hasModelPermit(grant: EngineGrant) {
  return grant.permittedSeq > Math.max(grant.spentSeq, grant.closedSeq ?? 0) && grant.spent < MAX_TURN_MODEL_REQUESTS;
}

export function authorizeEgress(grant: EngineGrant, call: EngineEgressCall, now = Date.now(), epoch?: string): EngineEgressResult {
  const deny = { allow: false } as const;
  if (call.installationId !== grant.installationId || call.deploymentId && call.deploymentId !== grant.deploymentId) return deny;
  if (grant.installationId && (grant.version !== 1 || grant.deploymentId !== grant.installationId ||
      grant.turn.installation !== grant.installationId || grant.source && (grant.source.installationId !== grant.installationId ||
        grant.source.expiresAt !== null))) return deny;
  const installation = grant.installationId ? { installationId: grant.installationId } : {};
  if (grant.session !== 'open' || grant.report?.refusal || !constantTimeTextEqual(call.placeholder, grant.placeholder)) return deny;
  if (grant.version !== 1) {
    if (call.op !== 'report' || grant.deploymentId !== call.deploymentId || call.seal || call.bindingDigest || call.report.refusal) return deny;
  } else if (call.op !== 'check' && (call.deploymentId !== grant.deploymentId ||
      call.bindingDigest !== grant.bindingDigest ||
      (call.op === 'report' || call.op === 'listRenewal') && call.seal !== grant.seal)) return deny;
  // The harness may still ask for its local catalog miss. It gets no reservation or source.
  if (grant.listRejected && call.op !== 'report') return call.op === 'check' && grant.version === 1 && grant.catalog
    ? { allow: true, seq: 0 } : deny;
  if (call.op === 'report') {
    const { report } = call;
    const prior = grant.report;
    if (report.seq !== grant.spentSeq) return deny;
    if (report.refusal?.kind === 'rejected' || report.refusal?.kind === 'renew') {
      if ((report.refusal.kind === 'renew') !== (specs[decodeEngine(grant.turn)].provider === expiringSubscription + '/')) return deny;
      // A list refusal can drop the seal while this model request is in flight.
      const expected = grant.source ? grant.bindingDigest : grant.listRejected;
      if (!expected || report.refusal.id !== expected) return deny;
    }
    if (report.refusal?.kind === 'plan_limit' && !isOccurrenceRef(grant.turn.turnJobId)) return deny;
    if (report.refusal && (report.state !== 'unknown' ||
        report.responseId || Object.values(report.usage).some(Boolean))) return deny;
    if (prior && (prior.state === 'unknown' || (prior.state === 'final' && report.state !== 'final') ||
      (prior.responseId !== report.responseId && !(grant.catalog && prior.state === 'started' && !prior.responseId)) ||
      (Object.keys(prior.usage) as (keyof typeof prior.usage)[]).some(key => report.usage[key] < prior.usage[key]))) return deny;
    if (report.refusal) delete grant.source;
    grant.report = report;
    if (grant.version !== 1) return { allow: true, seq: report.seq };
    return { allow: true, seq: report.seq, ...installation, deploymentId: grant.deploymentId!, bindingDigest: grant.bindingDigest, seal: grant.seal };
  }
  const source = grant.source;
  if (!source || !matchesSource(grant, source) || source.bindingDigest !== grant.bindingDigest ||
      envelopeDigest(source) !== grant.seal) return deny;
  const scope = { ...installation, deploymentId: source.installationId, bindingDigest: source.bindingDigest, seal: grant.seal };
  const { modelList } = specs[decodeEngine(grant.turn)];
  if (call.op === 'listRenewal') {
    const read = grant.modelsRead;
    if (!modelList || !read || read === true || epoch !== call.epoch || read.epoch !== epoch ||
        read.seq !== call.seq || grant.permittedSeq !== call.seq || read.seal !== call.seal) return deny;
    grant.listRejected = source.bindingDigest;
    delete grant.source;
    return { allow: true, seq: call.seq, ...scope };
  }
  if (call.op === 'check') {
    const binding = grant.catalog && { model: grant.turn.apiModel, ...grant.catalog };
    return { allow: true, seq: grant.permittedSeq, ...scope,
      ...(grant.claude ? { claude: grant.claude } : {}), ...(binding ? { binding } : {}) };
  }
  if (!hasModelPermit(grant) || call.seq !== grant.permittedSeq || now < source.authorizedAt - 1000 ||
      now >= source.authorizedAt + 15_000 || source.expiresAt !== null && source.expiresAt <= now) return deny;
  if (call.op !== 'models' && (call.op !== 'spend' || call.model !== grant.turn.apiModel)) return deny;
  if (call.seal !== grant.seal) {
    // The first consumer can rewrap the same access revision between check
    // and reservation. Return only the new seal, before consuming anything.
    return call.seq === 1 && grant.attachBy && grant.consumer
      ? { allow: false, resealed: { v: 1, seal: grant.seal } } : deny;
  }
  if (call.op === 'models') {
    if (!modelList || !grant.catalog || grant.modelsRead || !epoch) return deny;
    grant.modelsRead = { epoch, seq: call.seq, seal: grant.seal };
    return { allow: true, seq: call.seq, ...scope, source, listEpoch: epoch };
  }
  grant.spentSeq = grant.permittedSeq;
  grant.spent++;
  if (grant.catalog) grant.report = { seq: grant.spentSeq, responseId: '', state: 'started',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  else delete grant.report;
  return { allow: true, seq: grant.spentSeq, ...scope, source,
    ...(isOccurrenceRef(grant.turn.turnJobId) ? { occurrenceReport: 1 as const } : {}) };
}
