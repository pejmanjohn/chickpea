import type { ExitCause } from '../../observability/engine-exit.ts';
import { claimSource, sourceGeneration, type ClaimSource } from './engine-source-contract.ts';
import { ENGINE_BLOCKS, ENGINE_STOPS } from './engine-ending.ts';
import { payer } from './engine-pool.ts';
import { engineId } from './engine-spec.ts';
import * as v from 'valibot';
import { MAX_TURN_MODEL_REQUESTS, pageNumber, pagePdf, enginePlaceholder, restoredCalls, restoredFileCheck } from './daemon-protocol.ts';
import type { TimingRefs } from './engine-timing.ts';
import { engineLinkRequest, linkRequest } from './practice-worker.ts';

export { MAX_TURN_MODEL_REQUESTS };
// One replacement per paid step, plus a discarded speculative launch.
export const MAX_TURN_LAUNCHES = MAX_TURN_MODEL_REQUESTS + 1;
const text = v.pipe(v.string(), v.nonEmpty());
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const job = linkRequest.entries.job;

const turnRef = v.strictObject({
  turnJobId: text, instanceId: text, flueSubmissionId: text, agentId: text, installation: v.exactOptional(text), connection: v.exactOptional(text),
  /** Legacy records without an engine use the original harness. */
  engine: v.exactOptional(engineId),
  apiModel: text,
});

const revision = v.pipe(v.string(), v.uuid());
const coordinate = v.pipe(text, v.maxLength(256));
const hex = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
const report = v.strictObject({
  /** The permit that let the request through. */
  seq: v.pipe(count, v.minValue(1)),
  responseId: v.pipe(v.string(), v.maxLength(128)),
  refusal: v.exactOptional(v.variant('kind', [
    v.strictObject({ v: v.literal(1), kind: v.literal('plan_limit') }),
    v.strictObject({ v: v.literal(1), kind: v.literal('renew'), id: hex }),
    v.strictObject({ v: v.literal(1), kind: v.literal('rejected'), id: hex, proof: v.exactOptional(hex) }),
  ])),
  state: v.picklist(['started', 'final', 'unknown']),
  ending: v.exactOptional(v.strictObject({
    stop: v.picklist(ENGINE_STOPS), blocks: v.pipe(v.array(v.picklist(ENGINE_BLOCKS)), v.maxLength(ENGINE_BLOCKS.length)),
  })),
  usage: v.strictObject({ input: count, output: count, cacheRead: count, cacheWrite: count }),
});

const hosted = { installationId: v.exactOptional(text) };
const installation = { ...hosted, deploymentId: v.exactOptional(text) };

// An old caller can present the original actor-bound proof only for cleanup.
const oldTurn = v.strictObject({ turnJobId: text, instanceId: text, flueSubmissionId: text, agentId: text,
  ownerMembershipId: text, engine: v.exactOptional(engineId), apiModel: text });
const savedTurn = v.union([turnRef, v.pipe(oldTurn, v.transform(value => value as v.InferOutput<typeof turnRef>))]);
const releaseProof = {
  turn: savedTurn, first: job,
  opened: v.pipe(v.array(job.entries.submissionId), v.minLength(1), v.maxLength(MAX_TURN_LAUNCHES)),
};

export const linkProjection = v.variant('op', [
  v.strictObject({
    ...installation, op: v.literal('prepare'), turn: turnRef, engine: engineId, readyBy: count,
    probe: v.exactOptional(v.literal(true)),
  }),
  v.strictObject({
    ...installation, op: v.literal('claim'), source: v.exactOptional(claimSource), turn: turnRef, occurrenceReport: v.exactOptional(v.literal(1)),
    // Both senders present the same launch. Only Flue owns a consumer.
    attachBy: v.exactOptional(count),
    consumer: v.exactOptional(v.pipe(v.string(), v.uuid())),
    request: v.pipe(linkRequest, v.rawTransform(({ dataset, addIssue, NEVER }) => {
      const { job, command } = dataset.value;
      if (command.kind === 'start') return { job, command };
      addIssue({ message: 'Unexpected engine command.' });
      return NEVER;
    })),
    /** The link submission id of the launch this one replaces, in the same turn. */
    replaces: v.exactOptional(job.entries.submissionId),
    restore: v.exactOptional(restoredCalls),
    restoredFileCheck: v.exactOptional(restoredFileCheck),
  }),
  v.strictObject({
    ...installation, op: v.literal('exchange'), source: v.exactOptional(claimSource), expectedRevision: v.exactOptional(revision), consumer: v.exactOptional(v.pipe(v.string(), v.uuid())),
    /** Only with terminal erase. A repairable draft keeps its erased reservation. */
    release: v.exactOptional(v.strictObject(releaseProof)),
    request: v.pipe(engineLinkRequest, v.rawTransform(({ dataset, addIssue, NEVER }) => {
      const { job, command } = dataset.value;
      if (command.kind !== 'start') return { job, command };
      addIssue({ message: 'Unexpected engine command.' });
      return NEVER;
    })),
  }),
  v.pipe(v.strictObject({
    ...installation, op: v.literal('render'), job, consumer: v.exactOptional(v.pipe(v.string(), v.uuid())),
    boot: v.pipe(v.string(), v.uuid()), seq: v.pipe(count, v.minValue(2)), page: pageNumber, pages: pageNumber,
    pdf: v.custom<Uint8Array>(bytes => bytes instanceof Uint8Array && pagePdf(bytes)),
  }), v.check(call => call.page <= call.pages)),
  v.strictObject({ ...installation, op: v.literal('release'), ...releaseProof, stop: v.exactOptional(v.literal(true)), unattachedOnly: v.exactOptional(v.literal(true)), consumer: v.exactOptional(v.pipe(v.string(), v.uuid())), unclaimedOnly: v.exactOptional(v.literal(true)) }),
]);

// Hosts construct the projection before the state owner has replied. Only the
// completed, strict projection is valid at either companion ingress.
export const engineLinkCall = v.pipe(linkProjection, v.check(call => {
  if (call.op === 'prepare') return !!call.turn.installation && !!call.turn.connection &&
    call.turn.installation === call.deploymentId && !call.installationId;
  if (call.op !== 'claim' && call.op !== 'exchange') return true;
  if (call.op === 'exchange' && call.request.command.kind !== 'permit') return !call.source && !call.expectedRevision;
  const source = call.source;
  if (!source || call.deploymentId !== source.installationId ||
      call.installationId && (call.installationId !== source.installationId ||
        call.op === 'claim' && call.attachBy !== undefined) ||
      !call.request.job.model.startsWith(source.provider + '/')) return false;
  return call.op === 'claim' ? call.turn.installation === source.installationId && call.turn.connection === sourceGeneration(source)
    : !!call.expectedRevision;
}));

const epoch = v.pipe(v.string(), v.uuid());
const scope = { ...hosted, deploymentId: coordinate, bindingDigest: hex, seal: hex };
export const engineEgressCall = v.variant('op', [
  v.strictObject({ ...installation, op: v.literal('check'), placeholder: enginePlaceholder }),
  v.strictObject({ ...scope, op: v.literal('spend'), placeholder: enginePlaceholder, model: v.string(), seq: count }),
  v.strictObject({ ...scope, op: v.literal('models'), placeholder: enginePlaceholder, seq: count }),
  v.strictObject({ ...scope, op: v.literal('listRenewal'), placeholder: enginePlaceholder, epoch, seq: count }),
  v.strictObject({ ...installation, op: v.literal('report'), placeholder: enginePlaceholder, report,
    bindingDigest: v.exactOptional(hex), seal: v.exactOptional(hex) }),
]);

const grant = v.strictObject({
  ...installation, version: v.literal(1), generationDigest: hex, bindingDigest: hex, seal: hex,
  source: v.exactOptional(claimSource),
  modelsRead: v.exactOptional(v.union([v.literal(true), v.strictObject({ epoch, seq: count, seal: hex })])),
  listRejected: v.exactOptional(hex),
  attachBy: v.exactOptional(count),
  consumer: v.exactOptional(v.pipe(v.string(), v.uuid())),
  claude: v.exactOptional(v.strictObject({
    effort: text, maxOutputTokens: count, maxThinkingTokens: v.exactOptional(count),
  })),
  catalog: v.exactOptional(v.strictObject({ digest: hex, effort: text })),
  cancelAt: v.exactOptional(count),
  stopped: v.exactOptional(v.literal(true)),
  first: job, session: v.picklist(['open', 'stopping', 'erased']), launchDigest: hex,
  turn: turnRef, job, placeholder: enginePlaceholder,
  /** Set by the turn's first launch. A replacement copies it. */
  expiresAt: count,
  launches: v.pipe(count, v.minValue(1), v.maxValue(MAX_TURN_LAUNCHES)),
  /** This launch's highest permit seq. A list would let a replayed permit count twice. */
  permittedSeq: count,
  /** `permittedSeq` at this launch's last spend. A spend needs a newer permit, so unspent permits never add up. */
  spentSeq: count,
  /** A tool can retire unused credit without inventing a paid request. */
  closedSeq: v.exactOptional(count),
  /** The turn's Messages requests, over all its launches. */
  spent: v.pipe(count, v.maxValue(MAX_TURN_MODEL_REQUESTS)),
  /** This launch's newest usage report. The coordinator reads each one before it permits the next request. */
  report: v.exactOptional(report),
});

// Old records retain opaque fields only for destruction and scoped accounting.
// They are never upgraded to a spendable shape.
const oldGrant = v.looseObject({ ...installation, version: v.exactOptional(v.never()), first: job, turn: oldTurn, job,
  session: grant.entries.session, launchDigest: hex, expiresAt: count, launches: count, placeholder: enginePlaceholder,
  permittedSeq: count, spentSeq: count, spent: count, report: v.exactOptional(report) });
const savedGrant = v.union([grant, v.pipe(oldGrant, v.transform(value => value as unknown as v.InferOutput<typeof grant>))]);
const live = { epoch, image: text, key: hex, grant: savedGrant };
export const legacyEngineRecord = v.strictObject({
  version: v.literal(1),
  slot: v.variant('phase', [
    v.strictObject({ phase: v.literal('idle'), last: v.exactOptional(job.entries.submissionId), firstExpiresAt: v.exactOptional(count) }),
    v.strictObject({ phase: v.literal('starting'), ...live, readyBy: count }),
    v.strictObject({ phase: v.literal('active'), ...live, boot: epoch }),
    v.strictObject({ phase: v.literal('closing'), epoch, firstId: job.entries.submissionId, firstExpiresAt: v.exactOptional(count), retryAt: count }),
  ]),
});

// Empty launches never carry a grant. Only active can spend. Draining
// preserves the single speculative launch charge through confirmed teardown.
const claim = v.strictObject({ owner: payer, ref: text, expiresAt: count });
const spare = { epoch, image: text, key: hex, claim, turn: savedTurn, placeholder: enginePlaceholder, readyBy: count };
// A lost terminal erase reply is recoverable after destruction. No input,
// daemon key, job contents or spend authority survive in the receipt.
const erased = v.exactOptional(v.strictObject({
  digest: v.exactOptional(hex), cleanup: v.exactOptional(hex), observer: v.exactOptional(hex),
  deploymentId: v.exactOptional(coordinate), connection: v.exactOptional(hex),
  spent: count, report: v.exactOptional(report), listRejected: v.exactOptional(hex),
}));
export const engineRecord = v.strictObject({
  ...hosted, version: v.literal(2),
  slot: v.variant('phase', [
    v.strictObject({ phase: v.literal('absent') }),
    v.strictObject({ phase: v.literal('preparing'), ...spare }),
    v.strictObject({ phase: v.literal('parked'), ...spare, boot: epoch, nonce: epoch }),
    v.strictObject({ phase: v.literal('draining'), epoch, claim, turn: savedTurn, retryAt: count, retrySince: v.exactOptional(count), seatReturned: v.exactOptional(v.literal(true)) }),
    // New launch fences need only the job id. Read the original full reference too.
    v.strictObject({ phase: v.literal('cold'), turn: v.union([v.strictObject({ turnJobId: text }), savedTurn]), collectAt: count,
      // Cancellation arrived before reservation. Fence a late prepare without charging a launch.
      unlaunched: v.exactOptional(v.literal(true)) }),
    // Old starting records can only time out and close.
    v.strictObject({ phase: v.literal('starting'), ...live, claim, readyBy: count }),
    v.strictObject({ phase: v.literal('binding'), ...live, claim, readyBy: count }),
    v.strictObject({ phase: v.literal('active'), ...live, claim, boot: epoch }),
    v.strictObject({ phase: v.literal('closing'), epoch, erased, pendingErase: erased, firstId: job.entries.submissionId, claim, retryAt: count, retrySince: v.exactOptional(count), seatReturned: v.exactOptional(v.literal(true)), collectAt: count, spent: v.exactOptional(count) }),
    v.strictObject({ phase: v.literal('retired'), erased, firstId: job.entries.submissionId, collectAt: count, spent: v.exactOptional(count) }),
  ]),
});

// Older engines and hosts still refuse capacity and ignore the extra detail.
type Capacity = { ok: false; reason: 'capacity'; monthlyHours?: number };

export interface OwnerRpc {
  claim(ref: string, expiresAt: number, cap: number, epoch: string, spare?: string): Promise<{ ok: true; expiresAt: number } | Capacity>;
  release(ref: string, epoch: string): Promise<void>;
}

export type EngineTurnRef = v.InferOutput<typeof turnRef>;
export type EngineReport = v.InferOutput<typeof report>;
export type EngineLinkCall = v.InferOutput<typeof engineLinkCall>;
export type EngineEgressCall = v.InferOutput<typeof engineEgressCall>;
export type EngineGrant = v.InferOutput<typeof grant>;
export type EngineJob = EngineGrant['job'];
export type EngineRecord = v.InferOutput<typeof engineRecord>;
export type Slot = EngineRecord['slot'];
export type Live = Extract<Slot, { key: string }>;
export type Spare = Extract<Live, { turn: EngineTurnRef }>;
export type Prepare = Extract<EngineLinkCall, { op: 'prepare' }>;
export type Claim = Extract<EngineLinkCall, { op: 'claim' }>;
export type EngineLinkRefusal = 'capacity' | 'busy' | 'no_grant' | 'expired' | 'lost' | 'unavailable' | 'launch_limit';
export type EngineLinkResult = { failure?: ExitCause } & (
  | { ok: true; installationId?: string; sourceVersion?: 1; rejectedTool?: number; bindingDigest?: string; sourceRevision?: string; pageBoot?: string; seq?: number; jpeg?: Uint8Array; history?: true; followUp?: true; occurrenceReport?: 1; media?: true; maxImageBytes?: number; released?: true; found?: 'parked' | 'booting' | 'none'; reply?: unknown; spent?: number; report?: EngineReport; listRenewal?: string }
  | (Capacity | { ok: false; reason: Exclude<EngineLinkRefusal, 'capacity'> }) & { pendingCleanup?: true }
);
export type EngineEgressResult = { allow: true; listEpoch?: string; installationId?: string; deploymentId?: string; bindingDigest?: string; seal?: string; seq: number; source?: ClaimSource; occurrenceReport?: 1; claude?: NonNullable<EngineGrant['claude']>; binding?: { model: string; effort: string; digest: string }; timing?: TimingRefs } | { allow: false; resealed?: { v: 1; seal: string } };

export interface EngineRpc {
  engineLink(call: EngineLinkCall, maxThinkingTokens?: number): Promise<EngineLinkResult>;
  engineEgress(call: EngineEgressCall): Promise<EngineEgressResult>;
}
