import { listSeal, rejectionId } from './engine-rejection.ts';
import { createHmac, randomBytes } from 'node:crypto';
import { constantTimeTextEqual } from '../../security/constant-time.ts';
import { ENGINE_DAEMON_PROTOCOL, ENGINE_TURN_MAX_MS, type DaemonRequest } from './daemon-protocol.ts';
import { ENGINE_MAX_OUTPUT_TOKENS } from './practice-worker.ts';
import { decodeEngine, specs } from './engine-spec.ts';
import { catalogDigest } from './codex-outbound.ts';
import { engineSandboxId, isOccurrenceRef } from './engine-config.ts';
import {
  MAX_TURN_LAUNCHES, MAX_TURN_MODEL_REQUESTS,
  type EngineMember, type EngineEgressCall, type EngineEgressResult, type EngineGrant, type EngineJob, type EngineLinkRefusal,
  type EngineTurnRef, type Claim,
} from './engine-contract.ts';

export const ENGINE_GRANT_MAX_MS = ENGINE_TURN_MAX_MS + 5_000;

export function matchesRoute(turn: EngineTurnRef, job: EngineJob, installationId?: string) {
  return job.hostId === engineSandboxId(turn.turnJobId, installationId) && job.generation === 1 && job.harness === decodeEngine(turn) &&
    job.instanceId === turn.instanceId && job.fundingId === turn.ownerMembershipId &&
    /^[a-zA-Z0-9._-]+$/.test(turn.apiModel) && job.model === specs[decodeEngine(turn)].provider + turn.apiModel;
}

export function same<T extends EngineJob | EngineTurnRef>(left: T, right: T) {
  if ('turnJobId' in left && 'turnJobId' in right && decodeEngine(left) !== decodeEngine(right)) return false;
  return (Object.keys(left) as (keyof T)[]).every(key => key === 'engine' || left[key] === right[key]);
}

export function placeholder(turn: Pick<EngineTurnRef, 'engine'>) {
  return specs[decodeEngine(turn)].prefix + randomBytes(16).toString('hex');
}

function sourceId({ scope, contextId }: EngineMember) {
  return rejectionId({ scope, contextId, revision: '' });
}

export function matchesMemberSource(grant: EngineGrant, member?: EngineMember) {
  return grant.source === (member && sourceId(member));
}

export function refreshMember(grant: EngineGrant, member?: EngineMember) {
  if (!grant.source) return !member && !grant.member;
  if (!member || !grant.member || !matchesMemberSource(grant, member) || member.expectedRevision !== grant.member.revision ||
      member.authorizedAt < grant.member.authorizedAt) return false;
  grant.member = member;
  return true;
}

function launchDigest(key: string, call: Claim) {
  // Consumer identity is fenced separately. Both peers must match every launch byte.
  const { consumer: _, member, ...projection } = call;
  // A rewrap or a second gate at attach changes the seal or clock, never the payer.
  const launch = member ? { ...projection, source: sourceId(member) } : projection;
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
  const { effort, maxOutputTokens, maxThinkingTokens } = call.request.command.turn;
  const { installationId, deploymentId } = call;
  if (installationId && (deploymentId || decodeEngine(turn) !== 'claude-code' || !call.member)) return 'no_grant';
  if (call.member && (installationId || deploymentId) && call.member.scope.installationId !== (installationId ?? deploymentId)) return 'no_grant';
  if (previous && (previous.installationId !== installationId || previous.deploymentId && deploymentId && previous.deploymentId !== deploymentId)) return 'no_grant';
  const source = call.member && sourceId(call.member);
  if (call.member && (call.member.scope.membershipId !== turn.ownerMembershipId || decodeEngine(turn) !== call.member.scope.engine ||
      call.member.scope.engine === 'codex' && !deploymentId ||
      call.member.expectedRevision !== undefined)) return 'no_grant';
  if (previous && previous.source !== source) return 'no_grant';
  const standalone = deploymentId ?? previous?.deploymentId;
  const digest = launchDigest(key, standalone ? { ...call, deploymentId: standalone } : call);
  if (previous) {
    if (previous.report?.refusal || previous.listRejected) return 'no_grant';
    if (!same(turn, previous.turn)) return 'busy';
    // A mixed standalone pair may have parked the same launch before the trailing argument existed.
    if (same(job, previous.job)) {
      const { deploymentId: _, ...legacy } = call;
      const matched = previous.launchDigest === digest ||
        !installationId && deploymentId && !previous.deploymentId && previous.launchDigest === launchDigest(key, legacy);
      return matched && (previous.session === 'open' || (call.consumer && !previous.consumer && previous.session === 'stopping'))
        ? previous : 'no_grant';
    }
    if (previous.job.submissionId !== replaces || job.expiresAt !== previous.job.expiresAt) return 'busy';
    if (previous.launches >= MAX_TURN_LAUNCHES) return 'launch_limit';
    if (previous.cancelAt || previous.session !== 'erased' || job.submissionId === previous.first.submissionId) return 'no_grant';
  } else if (replaces) return 'no_grant';
  return {
    ...(call.attachBy ? { attachBy: call.attachBy, ...(call.consumer ? { consumer: call.consumer } : {}) } : {}),
    ...(installationId ? { installationId } : {}), ...(standalone ? { deploymentId: standalone } : {}),
    turn, first: previous?.first ?? job, job, launchDigest: digest, expiresAt, session: 'open',
    launches: (previous?.launches ?? 0) + 1, spent: previous?.spent ?? 0, spentSeq: 0, permittedSeq: 0,
    ...(!call.member && !installationId && decodeEngine(turn) === 'codex' ? { codexOperator: true as const } : {}),
    ...(call.member && source ? { member: call.member, source } : {}),
    placeholder: placeholder(turn),
    ...(specs[decodeEngine(turn)].fixedTools ? { catalog: {
      digest: catalogDigest(call.request.command.turn.reads), effort: effort ?? 'medium',
    } } : effort ? { claude: {
      effort, maxOutputTokens: maxOutputTokens ?? ENGINE_MAX_OUTPUT_TOKENS,
      ...(maxThinkingTokens !== undefined ? { maxThinkingTokens } : {}),
    } } : {}),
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
  if (grant.session !== 'open' || grant.report?.refusal || !constantTimeTextEqual(call.placeholder, grant.placeholder)) return deny;
  if (grant.listRejected && call.op !== 'report') {
    return call.op === 'check' && call.acceptsCodexMember && !call.acceptsCodexOperator ? { allow: true, seq: 0 } : deny;
  }
  if (call.op === 'report') {
    const { report } = call;
    const prior = grant.report;
    if (report.seq !== grant.spentSeq) return deny;
    if (report.refusal?.kind === 'rejected') {
      // A list refusal can drop the seal while this model request is in flight.
      const expected = grant.member ? rejectionId(grant.member) : grant.listRejected;
      if (!expected || report.refusal.id !== expected) return deny;
    }
    if (report.refusal?.kind === 'plan_limit' && !isOccurrenceRef(grant.turn.turnJobId)) return deny;
    if (report.refusal && (report.state !== 'unknown' ||
        report.responseId || Object.values(report.usage).some(Boolean))) return deny;
    if (prior && (prior.state === 'unknown' || (prior.state === 'final' && report.state !== 'final') ||
      (prior.responseId !== report.responseId && !(grant.catalog && prior.state === 'started' && !prior.responseId)) ||
      (Object.keys(prior.usage) as (keyof typeof prior.usage)[]).some(key => report.usage[key] < prior.usage[key]))) return deny;
    if (report.refusal) delete grant.member;
    grant.report = report;
    return { allow: true, seq: report.seq };
  }
  const codex = decodeEngine(grant.turn) === 'codex';
  const operator = codex && !grant.source;
  if (codex && grant.installationId || (codex && !!grant.source) !== !!call.acceptsCodexMember) return deny;
  if (codex && grant.member && (grant.member.scope.engine !== 'codex' ||
      grant.member.scope.installationId !== grant.deploymentId || grant.member.scope.membershipId !== grant.turn.ownerMembershipId ||
      sourceId(grant.member) !== grant.source || call.deploymentId !== grant.deploymentId && call.op !== 'check')) return deny;
  if (call.op === 'listRejected') {
    const read = grant.modelsRead;
    if (!codex || grant.codexOperator || !grant.member || !read || read === true ||
        epoch !== call.epoch || read.epoch !== epoch || read.seq !== call.seq || grant.permittedSeq !== call.seq ||
        read.seal !== call.seal || listSeal(grant.member) !== call.seal) return deny;
    grant.listRejected = rejectionId(grant.member);
    delete grant.member;
    return { allow: true, seq: call.seq };
  }
  if (operator !== !!grant.codexOperator || operator !== !!call.acceptsCodexOperator) return deny;
  if (!!grant.source !== !!grant.member) return deny;
  if (call.op === 'models') {
    if (!codex || !grant.catalog || grant.modelsRead || !hasModelPermit(grant) || call.seq !== grant.permittedSeq ||
        grant.member && (!('expiresAt' in grant.member) || grant.member.expiresAt <= now ||
          now < grant.member.authorizedAt - 1_000 || now >= grant.member.authorizedAt + 15_000)) return deny;
    if (grant.member) {
      if (!epoch) return deny;
      grant.modelsRead = { epoch, seq: call.seq, seal: listSeal(grant.member) };
      return { allow: true, seq: call.seq, member: grant.member, listEpoch: epoch };
    }
    grant.modelsRead = true;
  }
  if (call.op === 'spend') {
    // A pre-member outbound Worker must not spend and attach its operator credential.
    if (!!call.acceptsMember !== !!grant.source || grant.member &&
        (now < grant.member.authorizedAt - 1_000 || now >= grant.member.authorizedAt + 15_000)) return deny;
    if ((call.seq !== undefined || call.acceptsCodexMember) && call.seq !== grant.permittedSeq) return deny;
    if (call.model !== grant.turn.apiModel || !hasModelPermit(grant)) return deny;
    grant.spentSeq = grant.permittedSeq;
    grant.spent++;
    // Commit a pending record with the spend, even if headers never arrive.
    if (grant.catalog) grant.report = { seq: grant.spentSeq, responseId: '', state: 'started',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    else delete grant.report;
  }
  const binding = call.op === 'check' && grant.catalog && { model: grant.turn.apiModel, ...grant.catalog };
  return { allow: true, seq: grant.permittedSeq,
    ...(operator ? { codexOperator: true as const } : {}),
    ...(grant.member ? call.op === 'check' ? { requiresMember: true as const } : { member: grant.member } : {}),
    ...(call.op === 'spend' && isOccurrenceRef(grant.turn.turnJobId) ? { occurrenceReport: 1 as const } : {}),
    ...(call.op === 'check' && grant.claude ? { claude: grant.claude } : {}),
    ...(binding ? { binding } : {}) };
}
