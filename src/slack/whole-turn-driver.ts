import * as v from 'valibot';
import { workspaceTurnRoute, type WorkspaceTurnRoute } from '../config/whole-turn-selection.ts';
import { PILOT_PROMPT_UNITS, validTurnPrompt } from '../sandbox/antigravity/turn-limits.ts';
import { CoreError } from '../core-error.ts';
import { sha256HexNode } from '../security/digest.ts';
import { AlarmTurnBudgetYield } from './alarm-turn-drain.ts';
import { canonicalSlackReplyText, escapeSlackControlCharacters, slackMarkdownPartFits } from './message-format.ts';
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

type Plan = WholeTurnRoute | WorkspaceTurnRoute;
export interface WholeTurnInput<R extends Plan = WholeTurnRoute> extends TurnDriverInput {
  route: R;
  execution: Execution;
  /** Only after the host confirms the terminal refusal for this receipt. */
  onAnswerRejected?: () => void;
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
    route: Plan;
    actorId: string;
    /** Required only for the original private DM pilot. */
    ownerId?: string;
    conversationKey: string;
    turnId: string;
  } | undefined>;
  /** Atomic and durable. Return reserved only to the one caller creating
   * this key. Never accept a different digest, a stale fence or a stopped key.
   * Await beforeReserve once for a new key only. Leave the row absent if
   * it rejects. Re-read under the transaction before creating a reservation.
   * A reserved key without a receipt is uncertain on every subsequent read. */
  claim(target: WholeTurnTarget, beforeReserve: () => Promise<void>): Promise<Claim>;
  /** Read an existing completion under the original grant. Never reserve
   * a missing record or attach to a running session. */
  readSettlement(target: WholeTurnTarget): Promise<Extract<Claim, { kind: 'settled' }> | undefined>;
  /** All mutations recheck the fence, Stop and binding at commit. */
  recordReceipt(target: WholeTurnTarget, value: WholeTurnReceipt): Promise<void>;
  /** A terminal answer that cannot be published consumes this receipt.
   * Keep only the refusal. Never replace an already settled answer. */
  reject(target: WholeTurnTarget, value: WholeTurnReceipt): Promise<void>;
  settle(target: WholeTurnTarget, value: WholeTurnReceipt, result: WholeTurnAnswer): Promise<void>;
  /** Revoke starts, tools and publication durably, even before claim.
   * After delivery takeover the state owner uses the current Work fence
   * with the original address. No execution lease is revived. */
  revoke(target: WholeTurnTarget): Promise<void>;
}

export interface WholeTurnRunner {
  /** An isolated execution with its own deadline can finish its original
   * reservation after an alarm yield. Never grants a right to publish. */
  readonly settleOnAlarmYield?: true;
  /** Atomically check the live grant and claim the key before sending.
   * A transport loss at any point makes the outcome uncertain. */
  start(target: WholeTurnTarget, message: string): Promise<WholeTurnReceipt>;
  lookup(target: WholeTurnTarget): Promise<WholeTurnReceipt | undefined>;
  /** Wait for a normal terminal answer. A yield detaches only this observer. */
  observe(target: WholeTurnTarget, value: WholeTurnReceipt, signal?: AbortSignal): Promise<WholeTurnAnswer>;
  /** Idempotent, including before start. Tombstone the key so a delayed
   * start cannot run, reject stale fences and never abort a whole thread. */
  stop(target: WholeTurnTarget): Promise<void>;
}

const failures = {
  invalid: 'Invalid whole-turn record.',
  delivery_unknown: 'Whole-turn delivery unconfirmed.',
  model: 'Whole-turn model changed.',
  receipt: 'Whole-turn receipt mismatch.',
  unavailable: 'Whole-turn runner unavailable.',
  authority: 'Whole-turn authority unavailable.',
  refused: 'Whole-turn dispatch refused.',
  unknown: 'Whole-turn outcome unknown.',
  unsupported: 'Unsupported whole-turn checkpoint.',
  conflict: 'Whole-turn execution conflict.',
  stopped: 'Whole turn stopped.',
  receipt_refused: 'Whole-turn receipt refused.',
  settlement_refused: 'Whole-turn settlement refused.',
};

export class WholeTurnFailure extends CoreError {
  readonly kind: keyof typeof failures;
  constructor(kind: keyof typeof failures) {
    super(failures[kind]);
    this.kind = kind;
  }
}

function checked<S extends v.GenericSchema>(schema: S, value: unknown): v.InferOutput<S> {
  const result = v.safeParse(schema, value);
  if (!result.success) throw new WholeTurnFailure('invalid');
  return result.output;
}

/** This pilot supports one plain-text message. Bound the escaped text,
 * but checkpoint the canonical, unescaped answer for exact replay. */
export function wholeTurnReplyText(value: string) {
  const approvedOutput = canonicalSlackReplyText(value, 'plain_text');
  const text = escapeSlackControlCharacters(approvedOutput);
  if (!value.trim() || text.length > 4_000 || canonicalSlackReplyText(approvedOutput, 'plain_text') !== approvedOutput) {
    throw new WholeTurnFailure('unsupported');
  }
  return { approvedOutput, text };
}

/** Validate the original runner report before any normalization for Slack. */
export function parseWholeTurnAnswer(value: unknown): WholeTurnAnswer {
  return checked(answer, value);
}

/** Workspace turns use the ordinary final presenter with no live handles.
 * A second message would require another delivery decision. Keep room for
 * metadata, JSON framing and base64url expansion under the protected
 * checkpoint’s 65,536-character ciphertext limit. */
function workspaceReplyText(value: string) {
  const text = canonicalSlackReplyText(value, 'markdown');
  if (!slackMarkdownPartFits(text) || Buffer.byteLength(JSON.stringify(text)) > 48_000 ||
      canonicalSlackReplyText(text, 'markdown') !== text) throw new WholeTurnFailure('unsupported');
  return text;
}

function terminalAnswer(value: unknown, source: 'runner' | 'checkpoint', version: Plan['version'] | 'journal'): WholeTurnAnswer {
  const parsed = parseWholeTurnAnswer(value);
  // The journal has an address but no route. Accept either canonical shape
  // there. The driver checks the specific version on every use.
  const plain = version === 1 || version === 'journal' && escapeSlackControlCharacters(parsed.text).length <= 4_000;
  const text = plain ? wholeTurnReplyText(parsed.text).approvedOutput : workspaceReplyText(parsed.text);
  if (source === 'checkpoint' && text !== parsed.text) throw new WholeTurnFailure('settlement_refused');
  return { ...parsed, text };
}

function digest(parts: unknown[]) {
  return sha256HexNode(JSON.stringify(parts));
}

function requestedModel(plan: Plan) {
  return plan.version === 1 ? plan.model : 'google/' + plan.model;
}

function bind(input: WholeTurnInput<Plan>, schema: typeof route | typeof workspaceTurnRoute) {
  const plan = checked(schema, input.route);
  const { runId, executionId, fence } = checked(execution, input.execution);
  const conversationKey = checked(id, input.conversationKey);
  const turnId = checked(id, input.turnId);
  const message = checked(v.pipe(v.string(), v.check(validTurnPrompt)), input.message);
  // Only the driver knows the route. Keep the original DM pilot ceiling.
  if (plan.version === 1 && message.length > PILOT_PROMPT_UNITS) throw new WholeTurnFailure('invalid');
  if (input.requestedModel !== requestedModel(plan)) throw new WholeTurnFailure('model');
  // One reservation per execution across both adapters. The versioned
  // route in the digest makes a change of adapter a conflict.
  const key = digest(['whole-turn', 1, plan.installationId, runId, executionId]);
  const target = Object.freeze(checked(targetSchema, {
    // An existing plain-text workspace job keeps its key and conflicts
    // with a new Markdown request, even if the prompt bytes are identical.
    key, digest: digest([key, plan, turnId, conversationKey, message, ...(plan.version === 2 ? ['markdown'] : [])]), fence,
    runnerId: plan.runnerId, profileGeneration: plan.profileGeneration,
  }));
  return { target, plan, conversationKey, turnId, message };
}

export function wholeTurnTarget(input: WholeTurnInput): WholeTurnTarget {
  return bind(input, route).target;
}

export function workspaceTurnTarget(input: WholeTurnInput<WorkspaceTurnRoute>): WholeTurnTarget {
  return bind(input, workspaceTurnRoute).target;
}

function matchingReceipt(target: WholeTurnTarget, value: unknown) {
  const parsed = checked(receipt, value);
  if (parsed.key !== target.key || parsed.digest !== target.digest ||
    parsed.runnerId !== target.runnerId || parsed.profileGeneration !== target.profileGeneration) {
    throw new WholeTurnFailure('receipt');
  }
  return Object.freeze(parsed);
}

// A runner may include prompts, transcripts or credentials in a transport error.
async function invoke<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await operation();
  } catch {
    signal?.throwIfAborted();
    throw new WholeTurnFailure('unavailable');
  }
}

type TurnUsage = Pick<AgentDispatchResult, 'requestedModel' | 'returnedModel' | 'reportedUsage' | 'usageCompleteness'>;

function turnUsage(plan: Plan, { returnedModel, usage }: WholeTurnAnswer): TurnUsage {
  const reported = usage && Object.values(usage).some(value => value != null && value > 0);
  // Usage completeness describes input, output and total. Cache counts
  // can be recorded independently, even when all three are missing.
  const counts = reported ? [usage.inputTokens, usage.outputTokens, usage.totalTokens] : [];
  const known = counts.filter(value => value !== null).length;
  return {
    requestedModel: requestedModel(plan),
    returnedModel: returnedModel && { provider: 'google', id: returnedModel },
    reportedUsage: reported ? usage : null,
    usageCompleteness: known === 0 ? 'not_reported' : known === 3 ? 'complete' : 'partial',
  };
}

function result(plan: Plan, answer: WholeTurnAnswer): AgentDispatchResult {
  return { text: answer.text, ...turnUsage(plan, answer) };
}

export function createWholeTurnDriver(
  host: WholeTurnHost, runner: WholeTurnRunner,
): TurnDriver<WholeTurnInput, WholeTurnTarget> {
  return driver(host, runner, route);
}

type BindReply = (confirm: () => Promise<void>) => void;

export function createWorkspaceTurnDriver(
  host: WholeTurnHost, runner: WholeTurnRunner, bindReply?: BindReply,
): TurnDriver<WholeTurnInput<WorkspaceTurnRoute>, WholeTurnTarget> {
  return driver(host, runner, workspaceTurnRoute, bindReply);
}

async function authorizeTurn(
  host: Pick<WholeTurnHost, 'current'>, schema: typeof route | typeof workspaceTurnRoute,
  { target, plan, conversationKey, turnId }: Pick<ReturnType<typeof bind>, 'target' | 'plan' | 'conversationKey' | 'turnId'>,
) {
  const live = await host.current(target);
  if (!live || live.actorId !== plan.memberId || (plan.version === 1 && live.ownerId !== plan.memberId) ||
      JSON.stringify(checked(targetSchema, live.target)) !== JSON.stringify(target) ||
      live.conversationKey !== conversationKey || live.turnId !== turnId ||
      JSON.stringify(checked(schema, live.route)) !== JSON.stringify(plan)) {
    throw new WholeTurnFailure('authority');
  }
}

/**
 * A replacement state owner can compare an existing measurement with the
 * original completion without acquiring a runner or a publication callback.
 * The host supplies a fresh observation grant bound to the original input
 * and checks it in the journal transaction. No completion leaves the outcome
 * unknown, even if a tool already ran. This says nothing about delivery.
 */
export async function readWorkspaceTurnUsage(
  host: Pick<WholeTurnHost, 'current' | 'readSettlement'>, input: WholeTurnInput<WorkspaceTurnRoute>,
): Promise<TurnUsage | undefined> {
  const bound = bind(input, workspaceTurnRoute);
  const { observationSignal } = input;
  const authorize = async () => {
    observationSignal?.throwIfAborted();
    await authorizeTurn(host, workspaceTurnRoute, bound);
    observationSignal?.throwIfAborted();
  };
  try {
    await authorize();
    const saved = await host.readSettlement(bound.target);
    let usage: TurnUsage | undefined;
    if (saved !== undefined) {
      if (saved?.kind !== 'settled') throw new WholeTurnFailure('settlement_refused');
      matchingReceipt(bound.target, saved.receipt);
      usage = turnUsage(bound.plan, terminalAnswer(saved.answer, 'checkpoint', 2));
    }
    await authorize();
    return usage;
  } catch (error) {
    observationSignal?.throwIfAborted();
    if (error instanceof WholeTurnFailure) throw new WholeTurnFailure(error.kind);
    throw new WholeTurnFailure('unavailable');
  }
}

// Keep only a comparison value across delivery preparation. A live route
// alone does not establish which result reached the journal. This lookup
// has no runner or reservation port and cannot establish delivery.
function workspaceReplyCheck(
  host: Pick<WholeTurnHost, 'readSettlement'>, target: WholeTurnTarget, authorize: () => Promise<void>,
  receipt: WholeTurnReceipt, answer: WholeTurnAnswer,
) {
  const expected = digest([receipt, answer]);
  return async () => {
    await authorize();
    const saved = await host.readSettlement(target);
    if (saved?.kind !== 'settled' ||
        digest([matchingReceipt(target, saved.receipt), terminalAnswer(saved.answer, 'checkpoint', 2)]) !== expected) {
      throw new WholeTurnFailure('settlement_refused');
    }
    await authorize();
  };
}

// A bounded isolated runner can finish the original reservation after
// the alarm yields. A yield still ends the right to publish. Other aborts,
// including a Stop, retain their normal timing.
async function observeReservation(
  runner: WholeTurnRunner, target: WholeTurnTarget, receipt: WholeTurnReceipt,
  signal: AbortSignal | undefined, carry: boolean,
) {
  if (!carry || !signal) return runner.observe(target, receipt, signal);
  const observer = new AbortController();
  const abort = () => {
    if (!(signal.reason instanceof AlarmTurnBudgetYield)) observer.abort(signal.reason);
  };
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  try {
    return await runner.observe(target, receipt, observer.signal);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function driver(
  host: WholeTurnHost, runner: WholeTurnRunner, schema: typeof route | typeof workspaceTurnRoute,
  bindReply?: BindReply,
): TurnDriver<WholeTurnInput<Plan>, WholeTurnTarget> {
  return {
    async execute(input) {
      const { target, plan, conversationKey, turnId, message } = bind(input, schema);
      const { observationSignal, dispatchAllowed, onDispatchSent, onObservationStarted, onSettlementObserved } = input;
      const authorize = () => authorizeTurn(host, schema, { target, plan, conversationKey, turnId });
      observationSignal?.throwIfAborted();
      await authorize();
      let prepared = false;
      const claim = await host.claim(target, async () => {
        if (dispatchAllowed && await dispatchAllowed() !== true) throw new WholeTurnFailure('refused');
        await authorize();
        observationSignal?.throwIfAborted();
        prepared = true;
      });
      if (claim.kind === 'settled') {
        const receipt = matchingReceipt(target, claim.receipt);
        const saved = terminalAnswer(claim.answer, 'checkpoint', plan.version);
        await authorize();
        observationSignal?.throwIfAborted();
        bindReply?.(workspaceReplyCheck(host, target, authorize, receipt, saved));
        return result(plan, saved);
      }

      let accepted: WholeTurnReceipt;
      switch (claim.kind) {
        case 'reserved':
          if (!prepared) throw new WholeTurnFailure('refused');
          // After reservation a yield only detaches observation. The runner
          // still checks the live grant atomically with consuming its key.
          onDispatchSent?.();
          accepted = matchingReceipt(target, await invoke(() => runner.start(target, message)));
          break;
        case 'uncertain': {
          await authorize();
          const found = await invoke(() => runner.lookup(target));
          if (!found) throw new WholeTurnFailure('unknown');
          accepted = matchingReceipt(target, found);
          break;
        }
        case 'running':
          accepted = matchingReceipt(target, claim.receipt);
          break;
        default:
          throw new WholeTurnFailure('unsupported');
      }
      if (claim.kind !== 'running') await host.recordReceipt(target, accepted);
      await authorize();
      // A fresh reservation on a bounded runner has only this one
      // opportunity to store an answer. Never carry a reattachment.
      const carry = claim.kind === 'reserved' && plan.version === 2 && runner.settleOnAlarmYield === true;
      function checkObserver() {
        if (!carry || !(observationSignal?.reason instanceof AlarmTurnBudgetYield)) observationSignal?.throwIfAborted();
      }
      checkObserver();
      if (!observationSignal?.aborted) onObservationStarted?.();
      // Only an actual terminal value can lead to a permanent rejection.
      const observed = await invoke(
        () => observeReservation(runner, target, accepted, observationSignal, carry), observationSignal,
      );
      let terminal: WholeTurnAnswer;
      try {
        terminal = terminalAnswer(observed, 'runner', plan.version);
      } catch (error) {
        observationSignal?.throwIfAborted();
        await authorize();
        observationSignal?.throwIfAborted();
        try { await host.reject(target, accepted); }
        catch (failure) {
          if (failure instanceof WholeTurnFailure &&
              (failure.kind === 'stopped' || failure.kind === 'settlement_refused')) {
            throw new WholeTurnFailure(failure.kind);
          }
          throw new WholeTurnFailure('unavailable');
        }
        observationSignal?.throwIfAborted();
        input.onAnswerRejected?.();
        const unsupported = error instanceof WholeTurnFailure && error.kind === 'unsupported';
        throw new WholeTurnFailure(unsupported ? 'unsupported' : 'invalid');
      }
      checkObserver();
      await authorize();
      checkObserver();
      const confirm = bindReply && workspaceReplyCheck(host, target, authorize, accepted, terminal);
      await host.settle(target, accepted, terminal);
      await authorize();
      observationSignal?.throwIfAborted();
      if (confirm) bindReply?.(confirm);
      // Only a durable, still authorized answer can trigger publication.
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
  v.strictObject({ kind: v.literal('rejected'), receipt }),
  v.strictObject({ kind: v.literal('stopped'), receipt: v.exactOptional(receipt) }),
]);
const record = v.strictObject({ version: v.literal(1), address, checkpoint });
type Entry = v.InferOutput<typeof record>;

function addressOf({ key, digest, runnerId, profileGeneration }: WholeTurnTarget) {
  return { key, digest, runnerId, profileGeneration };
}

/** The execution observer and delivery owner must validate the same record. */
export function wholeTurnCheckpoint(target: WholeTurnTarget, previous: unknown) {
  if (previous === undefined) return undefined;
  const prior = checked(record, previous);
  if (JSON.stringify(prior.address) !== JSON.stringify(addressOf(target))) throw new WholeTurnFailure('conflict');
  if ('receipt' in prior.checkpoint) matchingReceipt(target, prior.checkpoint.receipt);
  return prior.checkpoint;
}

export interface WholeTurnJournal {
  /** Inside the turn owner's transaction, verify the admitted key, digest,
   * runner, profile generation and current fence even on the first edit.
   * Apply the edit by key. Only an absent row supplies undefined. Keep
   * tombstones while the execution can still be addressed. A callback
   * returning only a result leaves the row unchanged. */
  edit<T>(target: WholeTurnTarget, change: (previous: unknown) => { entry?: Entry; result: T }): Promise<T>;
}

type Checkpoint = Entry['checkpoint'];
type ActiveCheckpoint = Exclude<Checkpoint, { kind: 'stopped' | 'rejected' }>;

function requireActive(state: Checkpoint | undefined): asserts state is ActiveCheckpoint | undefined {
  if (state?.kind === 'stopped') throw new WholeTurnFailure('stopped');
  if (state?.kind === 'rejected') throw new WholeTurnFailure('settlement_refused');
}

export function wholeTurnHost(
  journal: WholeTurnJournal, current: WholeTurnHost['current'],
): WholeTurnHost {
  function edit<T>(target: WholeTurnTarget, apply: (state: Checkpoint | undefined) => {
    checkpoint?: Checkpoint; result: T;
  }) {
    return journal.edit(target, previous => {
      const { checkpoint, result } = apply(wholeTurnCheckpoint(target, previous));
      if (!checkpoint) return { result };
      return { entry: { version: 1, address: addressOf(target), checkpoint }, result };
    });
  }
  function read(target: WholeTurnTarget) {
    return edit(target, state => {
      requireActive(state);
      return { result: state };
    });
  }
  return {
    async current(target) {
      const live = await current(target);
      if (!live) return undefined;
      // Stop can arrive while the authority lookup is in flight, including
      // between settlement and replay. Read the tombstone after that lookup.
      return edit(target, state => {
        requireActive(state);
        return { result: live };
      });
    },
    async readSettlement(target) {
      const state = await read(target);
      if (state?.kind === 'settled') return { ...state, answer: terminalAnswer(state.answer, 'checkpoint', 'journal') };
    },
    async claim(target, beforeReserve) {
      // Run the asynchronous dispatch guard only for new work. A refusal
      // leaves no ambiguous send. Re-read atomically after that guard, since
      // another observer or Stop can have won while it was running.
      const existing = await read(target);
      if (existing) return existing;
      await beforeReserve();
      return edit<Claim>(target, state => {
        requireActive(state);
        if (state) return { result: state };
        return { checkpoint: { kind: 'uncertain' }, result: { kind: 'reserved' } };
      });
    },
    recordReceipt: (target, value) => edit(target, state => {
      if (state?.kind === 'stopped') throw new WholeTurnFailure('stopped');
      const receipt = matchingReceipt(target, value);
      if (state?.kind === 'running' && state.receipt.receiptId === receipt.receiptId) {
        return { checkpoint: state, result: undefined };
      }
      if (state?.kind !== 'uncertain') throw new WholeTurnFailure('receipt_refused');
      return { checkpoint: { kind: 'running', receipt }, result: undefined };
    }),
    reject: (target, value) => edit(target, state => {
      if (state?.kind === 'stopped') throw new WholeTurnFailure('stopped');
      const receipt = matchingReceipt(target, value);
      if ((state?.kind !== 'running' && state?.kind !== 'rejected') ||
          state.receipt.receiptId !== receipt.receiptId) throw new WholeTurnFailure('settlement_refused');
      if (state.kind === 'rejected') return { result: undefined };
      return { checkpoint: { kind: 'rejected', receipt }, result: undefined };
    }),
    settle: (target, value, terminal) => edit(target, state => {
      if (state?.kind === 'stopped') throw new WholeTurnFailure('stopped');
      const receipt = matchingReceipt(target, value);
      const saved = terminalAnswer(terminal, 'checkpoint', 'journal');
      if (state?.kind === 'settled' && state.receipt.receiptId === receipt.receiptId &&
          JSON.stringify(state.answer) === JSON.stringify(saved)) return { result: undefined };
      if (state?.kind !== 'running' || state.receipt.receiptId !== receipt.receiptId) {
        throw new WholeTurnFailure('settlement_refused');
      }
      return { checkpoint: { kind: 'settled', receipt, answer: saved }, result: undefined };
    }),
    // Revocation blocks publication even after settlement. Retain the opaque
    // receipt for cleanup, but never return a reply from a stopped key.
    revoke: target => edit(target, state => ({
      checkpoint: { kind: 'stopped', ...(state && 'receipt' in state ? { receipt: state.receipt } : {}) },
      result: undefined,
    })),
  };
}
