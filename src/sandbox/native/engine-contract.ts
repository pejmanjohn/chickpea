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
  turnJobId: text, instanceId: text, flueSubmissionId: text, agentId: text, ownerMembershipId: text,
  /** Legacy records without an engine use the original harness. */
  engine: v.exactOptional(engineId),
  apiModel: text,
});

const revision = v.pipe(v.string(), v.uuid());
const bearerMember = v.strictObject({
  scope: v.strictObject({ installationId: text, membershipId: text, engine: v.literal('claude-code') }),
  contextId: revision, revision, authorizedAt: count, expectedRevision: v.exactOptional(revision),
  envelope: v.strictObject({ version: v.literal(1), algorithm: v.literal('AES-GCM-256'), keyId: text, nonce: text, ciphertext: text }),
});
const coordinate = v.pipe(text, v.maxLength(256));
const expiringMember = v.strictObject({
  scope: v.strictObject({ installationId: coordinate, membershipId: coordinate, engine: v.literal('codex') }),
  contextId: revision, revision, authorizedAt: count, expiresAt: count, expectedRevision: v.exactOptional(revision),
  envelope: v.strictObject({
    version: v.literal(1), algorithm: v.literal('AES-GCM-256'),
    keyId: v.pipe(text, v.regex(/^engine_[a-z0-9_]{1,57}$/)),
    nonce: v.pipe(text, v.regex(/^[\w-]{16}$/)), ciphertext: v.pipe(text, v.regex(/^[\w-]{24,16384}$/)),
  }),
});
const member = v.union([bearerMember, expiringMember]);
export type EngineMember = v.InferOutput<typeof member>;

const report = v.strictObject({
  /** The permit that let the request through. */
  seq: v.pipe(count, v.minValue(1)),
  responseId: v.pipe(v.string(), v.maxLength(128)),
  refusal: v.exactOptional(v.variant('kind', [
    v.strictObject({ v: v.literal(1), kind: v.literal('plan_limit') }),
    v.strictObject({ v: v.literal(1), kind: v.literal('rejected'), id: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)) }),
  ])),
  state: v.picklist(['started', 'final', 'unknown']),
  usage: v.strictObject({ input: count, output: count, cacheRead: count, cacheWrite: count }),
});

const hosted = { installationId: v.exactOptional(text) };
const installation = { ...hosted, deploymentId: v.exactOptional(text) };

const releaseProof = {
  turn: turnRef, first: job,
  opened: v.pipe(v.array(job.entries.submissionId), v.minLength(1), v.maxLength(MAX_TURN_LAUNCHES)),
};

export const engineLinkCall = v.variant('op', [
  v.strictObject({
    ...installation, op: v.literal('prepare'), turn: turnRef, engine: engineId, readyBy: count,
    probe: v.exactOptional(v.literal(true)),
  }),
  v.strictObject({
    ...installation, op: v.literal('claim'), member: v.exactOptional(member), turn: turnRef, occurrenceReport: v.exactOptional(v.literal(1)),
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
    ...installation, op: v.literal('exchange'), member: v.exactOptional(member), consumer: v.exactOptional(v.pipe(v.string(), v.uuid())),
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

const hex = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
const epoch = v.pipe(v.string(), v.uuid());
const payerConsent = {
  acceptsCodexOperator: v.exactOptional(v.literal(true)),
  acceptsCodexMember: v.exactOptional(v.literal(true)),
};
export const engineEgressCall = v.variant('op', [
  v.strictObject({ ...installation, op: v.literal('check'), ...payerConsent, placeholder: enginePlaceholder }),
  v.strictObject({ ...installation, op: v.literal('spend'), ...payerConsent, acceptsMember: v.exactOptional(v.literal(true)), placeholder: enginePlaceholder, model: v.string(), seq: v.exactOptional(count) }),
  v.strictObject({ ...installation, op: v.literal('models'), ...payerConsent, placeholder: enginePlaceholder, seq: count }),
  v.strictObject({ op: v.literal('listRejected'), placeholder: enginePlaceholder, deploymentId: coordinate,
    acceptsCodexMember: v.literal(true), epoch, seq: count, seal: hex, ...hosted }),
  v.strictObject({ ...installation, op: v.literal('report'), placeholder: enginePlaceholder, report }),
]);

const grant = v.strictObject({
  ...installation,
  // Pre-switch grants remain readable for cleanup but cannot authorize an explicit payer.
  codexOperator: v.exactOptional(v.literal(true)),
  modelsRead: v.exactOptional(v.union([v.literal(true), v.strictObject({ epoch, seq: count, seal: hex })])),
  listRejected: v.exactOptional(hex),
  member: v.exactOptional(member), source: v.exactOptional(hex),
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

const live = { epoch, image: text, key: hex, grant };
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
const spare = { epoch, image: text, key: hex, claim, turn: turnRef, placeholder: enginePlaceholder, readyBy: count };
// A lost terminal erase reply is recoverable after destruction. No input,
// daemon key, job contents or spend authority survive in the receipt.
const erased = v.exactOptional(v.strictObject({
  digest: v.exactOptional(hex), cleanup: v.exactOptional(hex), observer: v.exactOptional(hex),
  spent: count, report: v.exactOptional(report), listRejected: v.exactOptional(hex),
}));
export const engineRecord = v.strictObject({
  ...hosted, version: v.literal(2),
  slot: v.variant('phase', [
    v.strictObject({ phase: v.literal('absent') }),
    v.strictObject({ phase: v.literal('preparing'), ...spare }),
    v.strictObject({ phase: v.literal('parked'), ...spare, boot: epoch, nonce: epoch }),
    v.strictObject({ phase: v.literal('draining'), epoch, claim, turn: turnRef, retryAt: count, retrySince: v.exactOptional(count), seatReturned: v.exactOptional(v.literal(true)) }),
    // New launch fences need only the job id. Read the original full reference too.
    v.strictObject({ phase: v.literal('cold'), turn: v.union([v.strictObject({ turnJobId: text }), turnRef]), collectAt: count,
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

export interface OwnerRpc {
  claim(ref: string, expiresAt: number, cap: number, epoch: string, spare?: string): Promise<{ ok: true; expiresAt: number } | { ok: false; reason: 'capacity' }>;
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
export type EngineLinkResult =
  | { ok: true; installationId?: string; codexOperator?: true; member?: true; memberRevision?: string; pageBoot?: string; seq?: number; jpeg?: Uint8Array; history?: true; followUp?: true; occurrenceReport?: 1; media?: true; maxImageBytes?: number; released?: true; found?: 'parked' | 'booting' | 'none'; reply?: unknown; spent?: number; report?: EngineReport; listRejected?: string }
  | { ok: false; reason: EngineLinkRefusal; pendingCleanup?: true };
export type EngineEgressResult = { allow: true; listEpoch?: string; installationId?: string; codexOperator?: true; deploymentId?: string; ownerMembershipId?: string; seq: number; requiresMember?: true; member?: EngineMember; occurrenceReport?: 1; claude?: NonNullable<EngineGrant['claude']>; binding?: { model: string; effort: string; digest: string }; timing?: TimingRefs } | { allow: false };

export interface EngineRpc {
  codexMemberReady?(owner: string, selector: string): Promise<boolean>;
  engineLink(call: EngineLinkCall, maxThinkingTokens?: number, member?: EngineMember, deploymentId?: string): Promise<EngineLinkResult>;
  engineEgress(call: EngineEgressCall): Promise<EngineEgressResult>;
}
