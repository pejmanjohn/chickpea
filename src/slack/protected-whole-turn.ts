import { hkdfSync } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as v from 'valibot';
import { decryptTurnReply, encryptTurnReply, type CredentialKeyring } from './secret-envelope.ts';
import {
  wholeTurnCheckpoint, WholeTurnFailure, wholeTurnHost, type WholeTurnHost, type WholeTurnJournal,
  type WholeTurnReceipt, type WholeTurnTarget,
} from './whole-turn-driver.ts';

const positive = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const sealed = v.strictObject({
  kind: v.literal('sealed'), receipt: v.unknown(), expiresAt: positive,
  envelope: v.strictObject({
    version: v.literal(1), algorithm: v.literal('AES-GCM-256'),
    keyId: v.pipe(v.string(), v.regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)),
    nonce: v.pipe(v.string(), v.length(16)),
    ciphertext: v.pipe(v.string(), v.maxLength(65_536)),
  }),
});
type Sealed = v.InferOutput<typeof sealed> & { receipt: WholeTurnReceipt };
type Checkpoint = NonNullable<ReturnType<typeof wholeTurnCheckpoint>>;
type Stored = { kind: 'fresh' } | Exclude<Checkpoint, { kind: 'settled' }> | Sealed;
const awaitingReceipt = { kind: 'stopped', awaitingReceipt: true } as const;

export interface ProtectedTurnSlot {
  installationId: string;
  target: WholeTurnTarget;
  revision: number;
  updatedAt: number;
  deadline: number;
  keyGeneration: number;
  checkpoint: unknown;
}

type Change<T> = { result: T; checkpoint?: Stored | typeof awaitingReceipt };
type Operation = 'execute' | 'observer_stop' | 'owner_stop' | 'cleanup_receipt';

/** Disabled pilot. The installation owner authenticates each operation on
 * an existing slot, including independent Stop. Never create a missing slot.
 * Execute requires a live local grant and lease. Observer Stop requires its
 * current fence. Owner Stop requires the exact original target authenticated
 * against the admission independently of potentially damaged slot contents.
 * Owner Stop and cleanup do not require a live lease or key.
 * Run change once synchronously. Apply a replacement
 * and advance revision and updatedAt in that same transaction. */
export interface ProtectedTurnOwner {
  transaction<T>(target: WholeTurnTarget, operation: Operation,
    change: (slot: ProtectedTurnSlot, now: number) => Change<T>): T;
  /** Plain, non-transactional read of the recorded generation. Reservation
   * already holds the transaction and Node transactions cannot nest. */
  keys(generation: number): CredentialKeyring | undefined;
}

function unavailable(): never { throw new WholeTurnFailure('unavailable'); }
function invalid(): never { throw new WholeTurnFailure('invalid'); }

function transact<T>(
  owner: ProtectedTurnOwner, target: WholeTurnTarget, operation: Operation,
  change: (slot: ProtectedTurnSlot, now: number) => Change<T>,
): T {
  try {
    // Never put the answer in a transaction result that an owner may trace.
    let output: { value: T } | undefined;
    const committed = owner.transaction(target, operation, (slot, now) => {
      if (output) return invalid();
      if (!isDeepStrictEqual(slot.target, target) &&
          (operation !== 'owner_stop' || slot.target?.key !== target.key)) throw new WholeTurnFailure('conflict');
      if (operation === 'execute') {
        if (!v.is(positive, slot.revision) || !v.is(positive, slot.keyGeneration) ||
            !v.is(positive, slot.deadline) || !v.is(positive, slot.updatedAt) || !v.is(positive, now) ||
            now < slot.updatedAt || now >= slot.deadline) throw new WholeTurnFailure('authority');
      }
      const { result, checkpoint } = change(slot, now);
      output = { value: result };
      return { result: true, ...(checkpoint && { checkpoint }) };
    });
    if (committed !== true || !output) return unavailable();
    return output.value;
  } catch (error) {
    if (error instanceof WholeTurnFailure) throw new WholeTurnFailure(error.kind);
    return unavailable();
  }
}

function record({ fence: _fence, ...address }: WholeTurnTarget, checkpoint: unknown) {
  return { version: 1, address, checkpoint };
}

function verifiedReceipt(target: WholeTurnTarget, receipt: unknown) {
  const value = wholeTurnCheckpoint(target, record(target, { kind: 'running', receipt }));
  if (value?.kind !== 'running') return invalid();
  return value.receipt;
}

function read(slot: ProtectedTurnSlot, now: number): Stored {
  const value = slot.checkpoint;
  if (slot.revision === 1 && isDeepStrictEqual(value, { kind: 'fresh' })) return { kind: 'fresh' };
  if (slot.revision === 1) return invalid();
  if (isDeepStrictEqual(value, awaitingReceipt)) return { kind: 'stopped' };
  const parsed = v.safeParse(sealed, value);
  if (parsed.success) {
    const { receipt, expiresAt } = parsed.output;
    if (expiresAt > slot.deadline || now >= expiresAt) throw new WholeTurnFailure('authority');
    return { ...parsed.output, receipt: verifiedReceipt(slot.target, receipt) };
  }
  const state = wholeTurnCheckpoint(slot.target, record(slot.target, value));
  if (!state || state.kind === 'settled') return invalid();
  return state;
}

function ring(owner: ProtectedTurnOwner, slot: ProtectedTurnSlot, id?: string): CredentialKeyring {
  const keys = owner.keys(slot.keyGeneration);
  if (!keys) return unavailable();
  const keyId = id ?? keys.currentKeyId;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(keyId)) return unavailable();
  const secret = keys.keys[keyId];
  if (!secret || !/^[a-zA-Z0-9_-]{43}$/.test(secret)) return unavailable();
  const subkey = hkdfSync('sha256', Buffer.from(secret, 'base64url'), 'chickpea-turn-reply-v1',
    JSON.stringify([slot.installationId, keyId]), 32);
  return { currentKeyId: keyId, keys: { [keyId]: Buffer.from(subkey).toString('base64url') } };
}

function binding({ installationId, target }: ProtectedTurnSlot, receipt: WholeTurnReceipt, expiresAt: number) {
  const { key, digest, fence } = target;
  return { installationId, key, digest, fence, receiptId: receipt.receiptId, expiresAt };
}

// Neither Stop path parses the answer. A damaged body must not prevent
// revocation. Retain only a receipt that still matches the admitted slot.
function stop(
  owner: ProtectedTurnOwner, target: WholeTurnTarget, operation: 'observer_stop' | 'owner_stop', expiredOnly = false,
) {
  return transact(owner, target, operation, (slot, now) => {
    if (expiredOnly) {
      const state = slot.checkpoint as Partial<Sealed> | undefined;
      const deadline = v.is(positive, slot.deadline) ? slot.deadline : Infinity;
      const expires = state?.kind === 'sealed' && v.is(positive, state.expiresAt) ? state.expiresAt : Infinity;
      if (!v.is(positive, now) || now < Math.min(deadline, expires)) return { result: false };
    }
    if (!isDeepStrictEqual(slot.target, target)) {
      // The authenticated owner can discard a damaged slot. Nothing in it
      // is reliable enough to become a cleanup receipt.
      if (isDeepStrictEqual(slot.checkpoint, { kind: 'stopped' })) return { result: false };
      return { result: true, checkpoint: { kind: 'stopped' } };
    }
    if (isDeepStrictEqual(slot.checkpoint, awaitingReceipt)) return { result: false };
    if (isDeepStrictEqual(slot.checkpoint, { kind: 'uncertain' })) return { result: true, checkpoint: awaitingReceipt };
    let receipt;
    try { receipt = verifiedReceipt(slot.target, (slot.checkpoint as { receipt?: unknown })?.receipt); }
    catch { /* The supervisor can also address cleanup by execution key. */ }
    const checkpoint = { kind: 'stopped' as const, ...(receipt && { receipt }) };
    return isDeepStrictEqual(slot.checkpoint, checkpoint) ? { result: false } : { result: true, checkpoint };
  });
}

/** Only for the authenticated state owner. Does not establish process exit. */
export function stopProtectedTurn(owner: ProtectedTurnOwner, target: WholeTurnTarget) {
  stop(owner, target, 'owner_stop');
}

/** Purge expired content with the same owner authority, even after key retirement. */
export function expireProtectedTurn(owner: ProtectedTurnOwner, target: WholeTurnTarget) {
  return stop(owner, target, 'owner_stop', true);
}

/** Only an existing, individually leased slot may reach this host. It
 * neither writes ordinary Work content nor authorizes delivery. */
export function protectedWholeTurnHost(
  owner: ProtectedTurnOwner, current: WholeTurnHost['current'], lifetimeMs: number,
): WholeTurnHost {
  if (!v.is(positive, lifetimeMs)) return invalid();
  const journal: WholeTurnJournal = {
    async edit<T>(target: WholeTurnTarget, change: (previous: unknown) => {
      result: T; entry?: { checkpoint: Checkpoint };
    }) {
      type Pending =
        | { kind: 'done'; result: T }
        | { kind: 'open'; startedAt: number; slot: ProtectedTurnSlot; state: Sealed }
        | { kind: 'seal'; startedAt: number; slot: ProtectedTurnSlot; state: Extract<Checkpoint, { kind: 'settled' }>; expiresAt: number; result: T };
      const pending = transact<Pending>(owner, target, 'execute', (slot, now) => {
        const state = read(slot, now);
        if (state.kind === 'sealed') return { result: { kind: 'open', startedAt: now, slot: structuredClone(slot), state } };
        const { result, entry } = change(state.kind === 'fresh' ? undefined : record(slot.target, state));
        const next = entry?.checkpoint;
        // Refuse to spend a launch when the current protection key is already unavailable.
        if (next?.kind === 'uncertain') ring(owner, slot);
        if (next?.kind === 'settled') {
          const expiresAt = Math.min(slot.deadline, now + lifetimeMs);
          return { result: { kind: 'seal', startedAt: now, slot: structuredClone(slot), state: next, expiresAt, result } };
        }
        return { result: { kind: 'done', result }, ...(next && { checkpoint: next }) };
      });
      if (pending.kind === 'done') return pending.result;
      // No database transaction spans an await. Recheck the entire slot,
      // including the key generation and exact bytes, even for a read.
      const { slot, startedAt } = pending;
      function finish(apply: (now: number) => Change<T>) {
        return transact(owner, target, 'execute', (live, now) => {
          if (now < startedAt || !isDeepStrictEqual(live, slot)) throw new WholeTurnFailure('conflict');
          read(live, now);
          return apply(now);
        });
      }
      try {
        if (pending.kind === 'open') {
          const { envelope, expiresAt, receipt } = pending.state;
          const { text, metadata } = await decryptTurnReply(ring(owner, slot, envelope.keyId),
            binding(slot, receipt, expiresAt), envelope);
          const fields = JSON.parse(metadata);
          if (!isDeepStrictEqual(Object.keys(fields).sort(), ['returnedModel', 'usage'])) return invalid();
          const answer = { ...fields, text };
          return finish(() => {
            const result = change(record(slot.target, { kind: 'settled', receipt, answer }));
            if (result.entry) throw new WholeTurnFailure('settlement_refused');
            return { result: result.result };
          });
        }
        const { state: { receipt, answer }, expiresAt, result } = pending;
        const { text, ...metadata } = answer;
        const envelope = await encryptTurnReply(ring(owner, slot), binding(slot, receipt, expiresAt),
          { text, metadata: JSON.stringify(metadata) });
        return finish(now => {
          if (now >= expiresAt) throw new WholeTurnFailure('authority');
          return { result, checkpoint: { kind: 'sealed', receipt, expiresAt, envelope } };
        });
      } catch (error) {
        if (error instanceof WholeTurnFailure) throw new WholeTurnFailure(error.kind);
        return invalid();
      }
    },
  };

  const host = wholeTurnHost(journal, current);
  return {
    ...host,
    async current(target) {
      let live;
      try { live = await current(target); } catch { return unavailable(); }
      if (!live) return undefined;
      // Check Stop after the external read without opening a saved answer.
      return transact(owner, target, 'execute', (slot, now) => {
        if (slot.installationId !== live.route.installationId) throw new WholeTurnFailure('authority');
        const state = read(slot, now);
        if (state.kind === 'stopped') throw new WholeTurnFailure('stopped');
        if (state.kind === 'rejected') throw new WholeTurnFailure('settlement_refused');
        return { result: live };
      });
    },
    async revoke(target) { stop(owner, target, 'observer_stop'); },
    async recordReceipt(target, value) {
      try { await host.recordReceipt(target, value); }
      catch (error) {
        // Acknowledgement may arrive after Stop and lease expiry. It may
        // supply missing cleanup evidence, never reopen the execution.
        try {
          transact(owner, target, 'cleanup_receipt', slot => {
            if (!isDeepStrictEqual(slot.checkpoint, awaitingReceipt)) return { result: undefined };
            const receipt = verifiedReceipt(slot.target, value);
            return { result: undefined, checkpoint: { kind: 'stopped', receipt } };
          });
        } catch { /* The original refusal still governs the observer. */ }
        throw error;
      }
    },
  };
}
