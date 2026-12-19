import { createHmac, randomBytes } from 'node:crypto';
import { constantTimeTextEqual } from '../../security/constant-time.ts';
import { ENGINE_DAEMON_PROTOCOL, ENGINE_TURN_MAX_MS, type DaemonRequest } from './daemon-protocol.ts';
import { selected, specs } from './engine-spec.ts';
import { catalogDigest } from './codex-outbound.ts';
import { engineSandboxId } from './engine-config.ts';
import {
  MAX_TURN_LAUNCHES, MAX_TURN_MODEL_REQUESTS,
  type EngineEgressCall, type EngineEgressResult, type EngineGrant, type EngineJob, type EngineLinkRefusal,
  type EngineTurnRef, type Claim, type ResultImages,
} from './engine-contract.ts';

export const ENGINE_GRANT_MAX_MS = ENGINE_TURN_MAX_MS + 5_000;

export function matchesRoute(turn: EngineTurnRef, job: EngineJob) {
  return job.hostId === engineSandboxId(turn.turnJobId) && job.generation === 1 && job.harness === selected(turn) &&
    job.instanceId === turn.instanceId && job.fundingId === turn.ownerMembershipId &&
    /^[a-zA-Z0-9._-]+$/.test(turn.apiModel) && job.model === specs[selected(turn)].provider + turn.apiModel;
}

export function same<T extends EngineJob | EngineTurnRef>(left: T, right: T) {
  if ('turnJobId' in left && 'turnJobId' in right && selected(left) !== selected(right)) return false;
  return (Object.keys(left) as (keyof T)[]).every(key => key === 'engine' || left[key] === right[key]);
}

export function placeholder(turn: Pick<EngineTurnRef, 'engine'>) {
  return specs[selected(turn)].prefix + randomBytes(16).toString('hex');
}

function launchDigest(key: string, call: Claim) {
  // Consumer identity is fenced separately. Both peers must match every launch byte.
  const { consumer: _, ...launch } = call;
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
  if (!matchesRoute(turn, job) || (restoredFileCheck && !restore?.length) || (!replaces && restore)) return 'no_grant';
  const digest = launchDigest(key, call);
  if (previous) {
    if (!same(turn, previous.turn)) return 'busy';
    if (same(job, previous.job)) return previous.launchDigest === digest &&
      (previous.session === 'open' || (call.consumer && !previous.consumer && previous.session === 'stopping')) ? previous : 'no_grant';
    if (previous.job.submissionId !== replaces || job.expiresAt !== previous.job.expiresAt) return 'busy';
    if (previous.launches >= MAX_TURN_LAUNCHES) return 'launch_limit';
    if (previous.cancelAt || previous.session !== 'erased' || job.submissionId === previous.first.submissionId) return 'no_grant';
  } else if (replaces) return 'no_grant';
  return {
    ...(call.attachBy ? { attachBy: call.attachBy, ...(call.consumer ? { consumer: call.consumer } : {}) } : {}),
    turn, first: previous?.first ?? job, job, launchDigest: digest, expiresAt, session: 'open',
    launches: (previous?.launches ?? 0) + 1, spent: previous?.spent ?? 0, spentSeq: 0, permittedSeq: 0,
    placeholder: placeholder(turn),
    ...(specs[selected(turn)].fixedTools ? { catalog: {
      digest: catalogDigest(call.request.command.turn.reads), effort: call.request.command.turn.effort ?? 'low',
    } } : {}),
  };
}

export function prepareMessage(call: Claim, grant: EngineGrant): DaemonRequest {
  const launch = { placeholder: grant.placeholder, maxModelRequests: Math.max(1, MAX_TURN_MODEL_REQUESTS - grant.spent) };
  const engine = selected(grant.turn);
  if (!call.restore?.length) return { v: ENGINE_DAEMON_PROTOCOL, kind: 'prepare', engine, launch };
  return {
    v: ENGINE_DAEMON_PROTOCOL, kind: 'restore', engine, request: call.request,
    launch: {
      ...launch, restore: call.restore,
      ...(call.restoredFileCheck ? { fileCheck: call.restoredFileCheck } : {}),
    },
  };
}

export type DeliveredImages = ResultImages & { spent: number };

function matchesImages(sent: ResultImages[], delivered: readonly DeliveredImages[], spent: number) {
  let index = 0;
  for (const result of delivered) {
    const found = sent[index];
    if (found?.callId !== result.callId) {
      // Several tool results can share one continuation. Only history from an earlier spend may disappear.
      if (result.spent === spent) return false;
      continue;
    }
    if (found.digests.length !== result.digests.length || found.digests.some((digest, i) => digest !== result.digests[i])) return false;
    index++;
  }
  return index === sent.length;
}

export function authorizeEgress(grant: EngineGrant, call: EngineEgressCall, delivered: readonly DeliveredImages[]): EngineEgressResult {
  const deny = { allow: false } as const;
  if (grant.session !== 'open' || !constantTimeTextEqual(call.placeholder, grant.placeholder)) return deny;
  if (call.op === 'report') {
    const { report } = call;
    const prior = grant.report;
    if (report.seq !== grant.spentSeq) return deny;
    if (prior && (prior.state === 'unknown' || (prior.state === 'final' && report.state !== 'final') ||
      (prior.responseId !== report.responseId && !(grant.catalog && prior.state === 'started' && !prior.responseId)) ||
      (Object.keys(prior.usage) as (keyof typeof prior.usage)[]).some(key => report.usage[key] < prior.usage[key]))) return deny;
    grant.report = report;
    return { allow: true, seq: report.seq };
  }
  if (call.op === 'spend') {
    if (call.seq !== undefined && call.seq !== grant.permittedSeq) return deny;
    if (call.model !== grant.turn.apiModel || grant.permittedSeq <= Math.max(grant.spentSeq, grant.closedSeq ?? 0) || grant.spent >= MAX_TURN_MODEL_REQUESTS) return deny;
    if ((delivered.length || call.images) && (call.seq === undefined || !call.images ||
        !matchesImages(call.images, delivered, grant.spent))) return { allow: false, media: true };
    grant.spentSeq = grant.permittedSeq;
    grant.spent++;
    // Commit a pending record with the spend, even if headers never arrive.
    if (grant.catalog) grant.report = { seq: grant.spentSeq, responseId: '', state: 'started',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    else delete grant.report;
  }
  const binding = call.op === 'check' && grant.catalog && { model: grant.turn.apiModel, ...grant.catalog };
  return { allow: true, seq: grant.permittedSeq, ...(call.op === 'check' && delivered.length ? { media: true } : {}), ...(binding ? { binding } : {}) };
}
