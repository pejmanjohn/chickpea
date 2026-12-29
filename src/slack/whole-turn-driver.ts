import * as v from 'valibot';
import { sha256HexNode } from '../security/digest.ts';
import type { AgentDispatchResult, TurnDriver, TurnDriverInput } from './turn-driver.ts';

// This pilot has no product selector. The host must admit a private, linked
// human and supply a fresh execution authority, including on reattachment.
const id = v.pipe(v.string(), v.minLength(1), v.maxLength(256), v.regex(/^[^\s\x00-\x1f\x7f]+$/));
const generation = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const hash = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
const route = v.strictObject({
  version: v.literal(1),
  executor: v.literal('antigravity-acp'),
  payer: v.literal('member-subscription'),
  surface: v.literal('direct_message'),
  installationId: id, workspaceId: id, memberId: id, agentId: id, agentRevision: id,
  profileRef: id, profileGeneration: id, runnerId: id, policyRevision: id, catalogRevision: id,
  model: v.literal('gemini-4-neon'), effort: v.literal('low'),
});
const execution = v.strictObject({ runId: id, executionId: id, fence: generation });
const address = v.strictObject({ key: hash, digest: hash, runnerId: id, profileGeneration: id });
const targetSchema = v.strictObject({ ...address.entries, fence: generation });
const receipt = v.strictObject({ ...address.entries, receiptId: id });
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const answer = v.strictObject({
  text: v.pipe(v.string(), v.maxLength(16_384), v.check(value => value.trim().length > 0)),
  returnedModel: v.nullable(route.entries.model),
  usage: v.nullable(v.strictObject({
    inputTokens: v.nullable(count), outputTokens: v.nullable(count), totalTokens: v.nullable(count),
    cacheReadTokens: v.exactOptional(v.nullable(count)), cacheWriteTokens: v.exactOptional(v.nullable(count)),
  })),
});

export type WholeTurnRoute = v.InferOutput<typeof route>;
type Execution = v.InferOutput<typeof execution>;
export type WholeTurnReceipt = v.InferOutput<typeof receipt>;
export type WholeTurnAnswer = v.InferOutput<typeof answer>;

export interface WholeTurnInput extends TurnDriverInput {
  route: WholeTurnRoute;
  execution: Execution;
}

/** The fence belongs to an observer. A takeover must find the same key. */
export type WholeTurnTarget = v.InferOutput<typeof targetSchema>;

type Claim =
  | { kind: 'reserved' }
  | { kind: 'uncertain' }
  | { kind: 'running'; receipt: WholeTurnReceipt }
  | { kind: 'settled'; receipt: WholeTurnReceipt; answer: WholeTurnAnswer };

export interface WholeTurnHost {
  /** Read trusted live state. Refuse inactive installations, stale leases,
   * disconnected profiles, noninteractive senders and unavailable funding. */
  current(target: WholeTurnTarget): Promise<{
    /** The target computed at admission from the protected input. */
    target: WholeTurnTarget;
    route: WholeTurnRoute;
    actorId: string;
    ownerId: string;
    conversationKey: string;
    turnId: string;
  } | undefined>;
  /** Atomic and durable. Return reserved only to the one caller creating
   * this key. Never accept a different digest, a stale fence or a stopped key.
   * A reserved key without a receipt is uncertain on every subsequent read. */
  claim(target: WholeTurnTarget): Promise<Claim>;
  /** All mutations recheck the fence, Stop and binding at commit. */
  recordReceipt(target: WholeTurnTarget, value: WholeTurnReceipt): Promise<void>;
  settle(target: WholeTurnTarget, value: WholeTurnReceipt, result: WholeTurnAnswer): Promise<void>;
  /** Revoke starts, tools and publication durably, even before claim. */
  revoke(target: WholeTurnTarget): Promise<void>;
}

export interface WholeTurnRunner {
  /** Atomically check the live grant and claim the key before sending.
   * A transport loss at any point makes the outcome uncertain. */
  start(target: WholeTurnTarget, message: string): Promise<WholeTurnReceipt>;
  lookup(target: WholeTurnTarget): Promise<WholeTurnReceipt | undefined>;
  /** Wait for a normal terminal answer. A yield detaches only this observer. */
  observe(target: WholeTurnTarget, value: WholeTurnReceipt, signal?: AbortSignal): Promise<WholeTurnAnswer>;
  /** Idempotent. Reject stale fences and never use a thread-wide abort. */
  stop(target: WholeTurnTarget): Promise<void>;
}

function checked<S extends v.GenericSchema>(schema: S, value: unknown): v.InferOutput<S> {
  const result = v.safeParse(schema, value);
  if (!result.success) throw new Error('Invalid whole-turn record.');
  return result.output;
}

function digest(parts: unknown[]) {
  return sha256HexNode(JSON.stringify(parts));
}

function bind(input: WholeTurnInput) {
  const plan = checked(route, input.route);
  const { runId, executionId, fence } = checked(execution, input.execution);
  const conversationKey = checked(id, input.conversationKey);
  const turnId = checked(id, input.turnId);
  const message = checked(v.pipe(v.string(), v.maxLength(64_000), v.check(s => !!s.trim())), input.message);
  if (input.requestedModel !== plan.model) throw new Error('Whole-turn model changed.');
  const key = digest(['whole-turn', 1, plan.installationId, runId, executionId]);
  const target = Object.freeze(checked(targetSchema, {
    key, digest: digest([key, plan, turnId, conversationKey, message]), fence,
    runnerId: plan.runnerId, profileGeneration: plan.profileGeneration,
  }));
  return { target, plan, conversationKey, turnId, message };
}

export function wholeTurnTarget(input: WholeTurnInput): WholeTurnTarget {
  return bind(input).target;
}

function matchingReceipt(target: WholeTurnTarget, value: unknown) {
  const parsed = checked(receipt, value);
  if (parsed.key !== target.key || parsed.digest !== target.digest ||
    parsed.runnerId !== target.runnerId || parsed.profileGeneration !== target.profileGeneration) {
    throw new Error('Whole-turn receipt mismatch.');
  }
  return Object.freeze(parsed);
}

// A runner may include prompts, transcripts or credentials in a transport error.
async function invoke<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await operation();
  } catch {
    signal?.throwIfAborted();
    throw new Error('Whole-turn runner unavailable.');
  }
}

function result(plan: WholeTurnRoute, { text, returnedModel, usage }: WholeTurnAnswer): AgentDispatchResult {
  const counts = [usage?.inputTokens, usage?.outputTokens, usage?.totalTokens];
  const reported = usage && Object.values(usage).some(value => value != null && value > 0);
  return {
    text, requestedModel: plan.model, returnedModel: returnedModel && { provider: 'google', id: returnedModel },
    reportedUsage: reported ? usage : null,
    usageCompleteness: !reported ? 'not_reported' : counts.includes(null) ? 'partial' : 'complete',
  };
}

export function createWholeTurnDriver(
  host: WholeTurnHost, runner: WholeTurnRunner,
): TurnDriver<WholeTurnInput, WholeTurnTarget> {
  return {
    async execute(input) {
      const { target, plan, conversationKey, turnId, message } = bind(input);
      const { observationSignal, dispatchAllowed, onDispatchSent, onObservationStarted, onSettlementObserved } = input;
      async function authorize() {
        const live = await host.current(target);
        if (!live || live.actorId !== plan.memberId || live.ownerId !== plan.memberId ||
            JSON.stringify(checked(targetSchema, live.target)) !== JSON.stringify(target) ||
            live.conversationKey !== conversationKey || live.turnId !== turnId ||
            JSON.stringify(checked(route, live.route)) !== JSON.stringify(plan)) {
          throw new Error('Whole-turn authority unavailable.');
        }
      }
      observationSignal?.throwIfAborted();
      await authorize();
      const claim = await host.claim(target);
      if (claim.kind === 'settled') {
        matchingReceipt(target, claim.receipt);
        const saved = checked(answer, claim.answer);
        await authorize();
        observationSignal?.throwIfAborted();
        return result(plan, saved);
      }

      let accepted: WholeTurnReceipt;
      switch (claim.kind) {
        case 'reserved':
          if (dispatchAllowed && await dispatchAllowed() !== true) throw new Error('Whole-turn dispatch refused.');
          await authorize();
          observationSignal?.throwIfAborted();
          onDispatchSent?.();
          accepted = matchingReceipt(target, await invoke(() => runner.start(target, message)));
          break;
        case 'uncertain': {
          await authorize();
          const found = await invoke(() => runner.lookup(target));
          if (!found) throw new Error('Whole-turn outcome unknown.');
          accepted = matchingReceipt(target, found);
          break;
        }
        case 'running':
          accepted = matchingReceipt(target, claim.receipt);
          break;
        default:
          throw new Error('Unsupported whole-turn checkpoint.');
      }
      if (claim.kind !== 'running') await host.recordReceipt(target, accepted);
      await authorize();
      observationSignal?.throwIfAborted();
      onObservationStarted?.();
      const terminal = checked(answer, await invoke(() => runner.observe(target, accepted, observationSignal), observationSignal));
      observationSignal?.throwIfAborted();
      await authorize();
      await host.settle(target, accepted, terminal);
      await authorize();
      observationSignal?.throwIfAborted();
      onSettlementObserved?.(result(plan, structuredClone(terminal)));
      return result(plan, terminal);
    },
    async stop(value) {
      const target = Object.freeze(checked(targetSchema, value));
      await host.revoke(target);
      await invoke(() => runner.stop(target));
    },
  };
}

// Only the reply lives in the protected terminal checkpoint. No prompt,
// credential, CLI transcript, tool arguments or host grants belong here.
const checkpoint = v.variant('kind', [
  v.strictObject({ kind: v.literal('uncertain') }),
  v.strictObject({ kind: v.literal('running'), receipt }),
  v.strictObject({ kind: v.literal('settled'), receipt, answer }),
  v.strictObject({ kind: v.literal('stopped') }),
]);
const record = v.strictObject({ version: v.literal(1), address, checkpoint });
type Entry = v.InferOutput<typeof record>;

export interface WholeTurnJournal {
  /** Inside the turn owner's transaction, verify the admitted key, digest,
   * runner, profile generation and current fence even on the first edit.
   * Apply the edit by key. Only an absent row supplies undefined. Keep
   * tombstones while the execution can still be addressed. A callback
   * returning only a result leaves the row unchanged. */
  edit<T>(target: WholeTurnTarget, change: (previous: unknown) => { entry?: Entry; result: T }): Promise<T>;
}

export function wholeTurnHost(
  journal: WholeTurnJournal, current: WholeTurnHost['current'],
): WholeTurnHost {
  function edit<T>(target: WholeTurnTarget, apply: (state: Entry['checkpoint'] | undefined) => {
    checkpoint?: Entry['checkpoint']; result: T;
  }) {
    const { key, digest, runnerId, profileGeneration } = target;
    const expected = { key, digest, runnerId, profileGeneration };
    return journal.edit(target, previous => {
      const prior = previous === undefined ? undefined : checked(record, previous);
      if (prior && JSON.stringify(prior.address) !== JSON.stringify(expected)) {
        throw new Error('Whole-turn execution conflict.');
      }
      if (prior && 'receipt' in prior.checkpoint) matchingReceipt(target, prior.checkpoint.receipt);
      const { checkpoint, result } = apply(prior?.checkpoint);
      if (!checkpoint) return { result };
      return { entry: { version: 1, address: expected, checkpoint }, result };
    });
  }
  return {
    async current(target) {
      const live = await current(target);
      if (!live) return undefined;
      // Stop can arrive while the authority lookup is in flight, including
      // between settlement and replay. Read the tombstone after that lookup.
      return edit(target, state => {
        if (state?.kind === 'stopped') throw new Error('Whole turn stopped.');
        return { result: live };
      });
    },
    claim: target => edit<Claim>(target, state => {
      if (state?.kind === 'stopped') throw new Error('Whole turn stopped.');
      if (state) return { result: state };
      return { checkpoint: { kind: 'uncertain' }, result: { kind: 'reserved' } };
    }),
    recordReceipt: (target, value) => edit(target, state => {
      const receipt = matchingReceipt(target, value);
      if (state?.kind === 'running' && state.receipt.receiptId === receipt.receiptId) {
        return { checkpoint: state, result: undefined };
      }
      if (state?.kind !== 'uncertain') throw new Error('Whole-turn receipt refused.');
      return { checkpoint: { kind: 'running', receipt }, result: undefined };
    }),
    settle: (target, value, terminal) => edit(target, state => {
      const receipt = matchingReceipt(target, value);
      if (state?.kind !== 'running' || state.receipt.receiptId !== receipt.receiptId) {
        throw new Error('Whole-turn settlement refused.');
      }
      return { checkpoint: { kind: 'settled', receipt, answer: checked(answer, terminal) }, result: undefined };
    }),
    revoke: target => edit(target, () => ({ checkpoint: { kind: 'stopped' }, result: undefined })),
  };
}
