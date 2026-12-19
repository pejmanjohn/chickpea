import { DurableObject, type DurableObjectState } from 'cloudflare:workers';
import * as v from 'valibot';
import { engineOwnerCap, engineUntil } from './engine-config.ts';
import type { OwnerRpc } from './engine-contract.ts';
import { engineId } from './engine-spec.ts';
import type { EngineStorage } from './engine-store.ts';
import {
  drop, FULL, payer, poolSchema, pop, RETRY, slotName, supply, ticket, turnName as name,
  type Pool, type PoolAction, type PoolEngine, type PoolOwner, type Ticket,
} from './engine-pool.ts';

const KEY = 'claims';
const expiry = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const token = v.pipe(v.string(), v.uuid());
const claims = v.map(name, v.union([expiry, v.strictObject({ epoch: token, expiresAt: expiry })]));
const stored = v.strictObject({ held: claims, pool: poolSchema });
type State = { held: v.InferOutput<typeof claims>; pool?: Pool };
const end = (entry: number | { expiresAt: number }) => typeof entry === 'number' ? entry : entry.expiresAt;
interface Env {
  ENGINE: { getByName(name: string): PoolEngine };
  ENGINE_OWNER: { idFromName(name: string): { toString(): string } };
  CHICKPEA_ENGINE_OWNER_CAP?: string;
  CHICKPEA_ENGINE_UNTIL?: string;
}

export class EngineOwner extends DurableObject<Env> implements OwnerRpc, PoolOwner {
  declare protected readonly ctx: DurableObjectState & { waitUntil(task: Promise<unknown>): void };
  readonly #storage: EngineStorage;

  constructor(ctx: DurableObjectState & { storage: EngineStorage }, env: unknown) {
    super(ctx, env as Env);
    this.#storage = ctx.storage;
  }

  // Only local storage inside the gate. Effects follow sync, including retries.
  async #change<T>(update: (state: State, now: number) => T, fill = true) {
    const { result, actions, expired } = await this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.#storage;
      const value = await storage.get(KEY);
      const state: State = value === undefined ? { held: new Map() } :
        value instanceof Map ? { held: v.parse(claims, value) } : v.parse(stored, value);
      const { held } = state;
      const now = Date.now();
      const expired: { ref: string; epoch: string; target: string }[] = [];
      for (const [ref, entry] of held) {
        if (end(entry) > now) continue;
        // Expiry ends authority, but cannot prove physical absence. Keep
        // charging a failed teardown against capacity while retrying it.
        if (typeof entry === 'number' || !this.env?.ENGINE) held.delete(ref);
        else {
          const bound = state.pool?.bindings.get(ref);
          expired.push({ ref, epoch: entry.epoch, target: bound ? slotName(bound.ticket) : ref });
          entry.expiresAt = now + RETRY;
        }
      }
      if (state.pool) {
        const pool = state.pool;
        for (const [ref, expiry] of pool.misses) if (expiry <= now) pool.misses.delete(ref);
        if (now >= engineUntil(this.env.CHICKPEA_ENGINE_UNTIL)) pool.quiet = 0;
      }
      const result = update(state, now);
      const { pool } = state;
      const actions: PoolAction[] = [];
      const deadlines = Array.from(held.values(), end);
      if (pool) {
        for (const [ref, entry] of pool.bindings) if (entry.expiresAt <= now && !held.has(ref)) pool.bindings.delete(ref);
        pool.quiet = Math.min(pool.quiet, engineUntil(this.env.CHICKPEA_ENGINE_UNTIL));
        const seats = engineOwnerCap(this.env.CHICKPEA_ENGINE_OWNER_CAP) - held.size;
        actions.push(...supply(pool, seats, now, fill));
        deadlines.push(...pool.slots.map(s => s.checkAt), ...Array.from(pool.bindings.values(), b => b.expiresAt).filter(at => at > now), ...pool.misses.values());
        if (pool.quiet > now) {
          deadlines.push(pool.quiet);
          if (pool.burst > now) deadlines.push(pool.burst);
          if (pool.retry > now || !fill) deadlines.push(Math.max(pool.retry, now + RETRY));
        } else if (!pool.slots.length && !pool.bindings.size) delete state.pool;
      }
      if (!held.size && !state.pool) await storage.deleteAll();
      else await storage.transaction(async tx => {
        await tx.put(KEY, state.pool ? state : held);
        await tx.setAlarm(Math.min(...deadlines));
      });
      await storage.sync();
      return { result, actions, expired };
    });
    for (const { ref, epoch, target } of expired) {
      this.ctx.waitUntil(this.env.ENGINE.getByName(target).spare({ op: 'vacant' }).then(async result => {
        if (result.ok) await this.release(ref, epoch);
      }));
    }
    for (const action of actions) this.ctx.waitUntil(this.#run(action).catch(() => {
      // Dispatch is best effort. The owner already armed a retry.
    }));
    return result;
  }

  async #run(action: PoolAction, refill = true) {
    const { ticket, op } = action;
    const result = await this.env.ENGINE.getByName(slotName(ticket)).spare(action);
    await this.#change(({ pool }, now) => {
      const slot = pool?.slots.find(s => s.ticket.id === ticket.id);
      if (!pool || !slot) return;
      if (op === 'drop') {
        if (result.ok && slot.phase === 'dropping') pool.slots.splice(pool.slots.indexOf(slot), 1);
      } else if (slot.phase !== 'dropping') {
        if (result.ok) {
          slot.phase = 'parked';
          slot.checkAt = now + 30_000;
        } else {
          slot.phase = 'dropping';
          slot.checkAt = now;
          if (op === 'fill') pool.retry = now + RETRY;
        }
      }
    }, refill);
    return result.ok;
  }

  pop(owner: string, ref: string, engine: Ticket['engine'], readyBy: number) {
    v.parse(payer, owner);
    v.parse(name, ref);
    v.parse(engineId, engine);
    v.parse(expiry, readyBy);
    if (this.env.ENGINE_OWNER.idFromName(owner).toString() !== this.ctx.id.toString()) throw new Error('Wrong owner.');
    return this.#change((state, now) => {
      if (readyBy <= now || readyBy > now + 20_000 || now >= engineUntil(this.env.CHICKPEA_ENGINE_UNTIL)) return null;
      const pool = state.pool ??= { owner, engine, quiet: 0, burst: 0, retry: 0, slots: [], bindings: new Map(), misses: new Map() };
      if (pool.owner !== owner) throw new Error('Owner mismatch.');
      if (state.held.has(ref)) {
        const prior = pool.bindings.get(ref);
        return prior?.ticket.engine === engine ? prior : null;
      }
      const bound = pop(pool, ref, engine, readyBy, now);
      if (bound) state.held.set(ref, { epoch: bound.ticket.id, expiresAt: bound.expiresAt });
      return bound;
    });
  }

  inspectSlot(raw: Ticket, abandon = false) {
    const { owner, id, engine } = v.parse(ticket, raw);
    return this.#change(({ pool, held }) => {
      if (pool?.owner !== owner) return null;
      const slot = pool.slots.find(s => s.ticket.id === id && s.ticket.engine === engine);
      if (slot && slot.phase !== 'dropping') {
        if (!abandon) return slot.phase;
        // Fence a failed local proof before the slot destroys its process.
        slot.phase = 'dropping';
        slot.checkAt = 0;
      }
      for (const bound of pool.bindings.values()) {
        const claim = held.get(bound.ref);
        if (bound.ticket.id === id && bound.ticket.engine === engine && typeof claim === 'object' && claim.epoch === id) return bound;
      }
      return null;
    });
  }

  async claim(ref: string, expiresAt: number, cap: number, epoch: string): ReturnType<OwnerRpc['claim']> {
    v.parse(token, epoch);
    v.parse(name, ref);
    v.parse(expiry, expiresAt);
    v.parse(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(32)), cap);
    const full = { ok: false, reason: 'capacity' } as const;
    for (;;) {
      const result = await this.#change(({ held, pool }, now) => {
        const prior = held.get(ref);
        if (expiresAt <= now || expiresAt > now + FULL + 5_000) return full;
        if (prior === undefined && held.size + (pool?.slots.length ?? 0) >= cap) {
          const victim = pool?.slots.find(s => s.phase !== 'dropping') ?? pool?.slots[0];
          return victim ? drop(victim, now) : full;
        }
        const until = typeof prior === 'object' && prior.epoch === epoch ? Math.max(prior.expiresAt, expiresAt) : expiresAt;
        held.set(ref, { epoch, expiresAt: until });
        return { ok: true, expiresAt: until } as const;
      });
      if ('ok' in result) return result;
      if (!await this.#run(result, false)) return full;
    }
  }

  release(ref: string, epoch: string) {
    v.parse(token, epoch);
    v.parse(name, ref);
    return this.#change(({ held }) => {
      const entry = held.get(ref);
      if (typeof entry === 'object' && entry.epoch === epoch) held.delete(ref);
    });
  }

  alarm() { return this.#change(() => {}); }
}
