import { scopedObjectName, splitInstallationObjectName } from '../../config/installation-scope.ts';
import { randomUUID } from 'node:crypto';
import * as v from 'valibot';
import { ENGINE_TURN_MAX_MS } from './daemon-protocol.ts';
import type { EngineLinkCall, EngineLinkResult, Prepare } from './engine-contract.ts';
import { engineId, specs } from './engine-spec.ts';

export const QUIET = 300_000;
export const RETRY = 5_000;
export const SLOW = 60_000;
export const retryDelay = (since: number, now: number) => now - since >= SLOW ? SLOW : RETRY;
export const FULL = ENGINE_TURN_MAX_MS + 60_000;
const time = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
export const payer = v.pipe(v.string(), v.check(value => /^[0-9a-f]{64}$/.test(splitInstallationObjectName(value).name)));
export const turnName = v.pipe(v.string(), v.check(value => /^turn\/v2\/[0-9a-f]{64}$/.test(splitInstallationObjectName(value).name)));
export const ticket = v.strictObject({ owner: payer, provider: v.exactOptional(v.string()), id: v.pipe(v.string(), v.uuid()), engine: engineId });
export const binding = v.strictObject({ ticket, ref: turnName, readyBy: time, expiresAt: time });
export const poolSchema = v.strictObject({
  owner: payer, engine: engineId, quiet: time, burst: time, retry: time,
  slots: v.array(v.strictObject({ ticket, phase: v.picklist(['filling', 'parked', 'dropping']), checkAt: time, droppingAt: v.exactOptional(time) })),
  bindings: v.map(turnName, binding), misses: v.map(turnName, time),
});
export type Pool = v.InferOutput<typeof poolSchema>;
export type Ticket = v.InferOutput<typeof ticket>;
export type Binding = v.InferOutput<typeof binding>;
export type Blank = Pool['slots'][number];
export type Vacancy = { op: 'vacant'; installationId?: string };
export type PoolAction = { op: 'fill' | 'drop' | 'probe'; ticket: Ticket };
export type Forward = {
  op: 'forward'; retry?: true; pdfPage?: true; history?: true; followUp?: true; media?: true; codexMedia?: true; maxImageBytes?: number;
  binding: Binding; prepare: Prepare; call: EngineLinkCall; maxThinkingTokens?: number;
};
export interface PoolEngine {
  spare(action: PoolAction | Forward | Vacancy): Promise<EngineLinkResult>;
}
export interface PoolOwner {
  pop(owner: string, ref: string, engine: Ticket['engine'], readyBy: number): Promise<Binding | null>;
  inspectSlot(slot: Ticket, abandon?: boolean): Promise<Binding | 'filling' | 'parked' | null>;
}
export function slotName({ owner, id }: Ticket) {
  const { name, scope } = splitInstallationObjectName(owner);
  const slot = 'spare/v2/' + name + '/' + id;
  return scope ? scopedObjectName(scope, slot) : slot;
}

export function drop(slot: Blank, now: number): PoolAction {
  slot.phase = 'dropping';
  slot.droppingAt ??= now;
  slot.checkAt = now + retryDelay(slot.droppingAt, now);
  return { op: 'drop', ticket: slot.ticket };
}

export function pop(pool: Pool, ref: string, engine: Ticket['engine'], readyBy: number, now: number, verified: string | undefined) {
  if (pool.misses.has(ref)) return null;
  const index = pool.slots.findIndex(s => s.ticket.id === verified && s.phase === 'parked' && s.ticket.engine === engine && pool.quiet > now);
  pool.engine = engine;
  pool.quiet = now + QUIET;
  if (index < 0) {
    pool.misses.set(ref, readyBy);
    if (pool.slots.some(s => s.phase === 'filling')) pool.burst = now + QUIET;
    return null;
  }
  const { ticket } = pool.slots.splice(index, 1)[0]!;
  const bound = { ticket, ref, readyBy, expiresAt: readyBy + FULL };
  pool.bindings.set(ref, bound);
  return bound;
}

// Every action leaves a durable retry deadline. Even dropping seats count
// until confirmed absence or the explicit blank-only inactivity bound.
export function supply(pool: Pool, seats: number, now: number, fill = true) {
  const actions: PoolAction[] = [];
  const target = pool.quiet <= now ? 0 : pool.burst > now ? 2 : 1;
  let kept = 0;
  for (const slot of [...pool.slots]) {
    if (slot.phase === 'dropping') {
      if (slot.droppingAt !== undefined && now >= slot.droppingAt + FULL) {
        console.warn({ event: 'chickpea.native_engine.spare_cleanup', reason: 'blank_seat_expired' });
        pool.slots.splice(pool.slots.indexOf(slot), 1);
      } else if (slot.checkAt <= now) actions.push(drop(slot, now));
    } else if (slot.ticket.engine !== pool.engine || kept >= target ||
      (slot.phase === 'filling' && slot.checkAt <= now)) {
      actions.push(drop(slot, now));
    } else {
      kept++;
      if (slot.checkAt <= now) {
        actions.push({ op: 'probe', ticket: slot.ticket });
        slot.checkAt = now + 30_000;
      }
    }
  }
  if (fill && now >= pool.retry) {
    while (kept < target && pool.slots.length < seats) {
      const ticket = { owner: pool.owner, provider: specs[pool.engine].provider, id: randomUUID(), engine: pool.engine };
      pool.slots.push({ ticket, phase: 'filling', checkAt: now + 45_000 });
      actions.push({ op: 'fill', ticket });
      kept++;
    }
  }
  return actions;
}
