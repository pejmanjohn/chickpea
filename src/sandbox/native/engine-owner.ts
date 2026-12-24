import { companionCall, companionFailure } from './engine-link-log.ts';
import { installationScopeOfObjectName, scopedObjectName, splitInstallationObjectName } from '../../config/installation-scope.ts';
import { isDeepStrictEqual } from 'node:util';
import { DurableObject, type DurableObjectState } from 'cloudflare:workers';
import * as v from 'valibot';
import { engineMonthlyHours, engineOwnerCap, engineUntil } from './engine-config.ts';
import { within } from './engine-container.ts';
import type { OwnerRpc } from './engine-contract.ts';
import { engineId, specs } from './engine-spec.ts';
import { companionInstallation, type EngineStorage, SCOPE } from './engine-store.ts';
import {
  drop, FULL, payer, poolSchema, pop, RETRY, retryDelay, SLOW, slotName, supply, ticket, turnName as name,
  type PoolAction, type PoolEngine, type PoolOwner, type Ticket,
} from './engine-pool.ts';

const KEY = 'claims';
const expiry = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const token = v.pipe(v.string(), v.uuid());
const spareAddress = v.pipe(v.string(), v.check(value => /^spare\/v2\/[0-9a-f]{64}\/[0-9a-f-]{36}$/.test(splitInstallationObjectName(value).name)));
const claims = v.map(name, v.union([expiry, v.strictObject({ epoch: token, expiresAt: expiry, spare: v.exactOptional(spareAddress), checkingSince: v.exactOptional(expiry) })]));
const legacy = v.strictObject({ held: claims, pool: poolSchema });
const stored = v.strictObject({ version: v.literal(2), held: claims, pools: v.map(v.string(), poolSchema) });
type State = v.InferOutput<typeof stored>;
function decode(value: unknown): State {
  if (value === undefined || value instanceof Map) {
    return { version: 2, held: v.parse(claims, value ?? new Map()), pools: new Map() };
  }
  if (v.is(legacy, value)) {
    // Unversioned blanks cannot be checked out or replenished.
    return { version: 2, held: value.held, pools: new Map([['legacy', { ...value.pool, quiet: 0 }]]) };
  }
  return v.parse(stored, value);
}
const seatsUsed = (pools: State['pools']) => Array.from(pools.values()).flatMap(pool => pool.slots);
const end = (entry: number | { expiresAt: number }) => typeof entry === 'number' ? entry : entry.expiresAt;
// Old owners strictly decode each claim. Keep one separate checkpoint for
// the whole set, advanced atomically whenever membership or a deadline changes.
const MONTHLY = 'chickpea.engine.monthly-hours.v1';
const nonnegative = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const checkpoint = v.strictObject({ at: nonnegative, usedMs: nonnegative });
// The month is read from the checkpoint, so one further ahead than a clock steps back would outlive its month.
const CLOCK_STEP = 3_600_000;
// Saturate a damaged month above every valid cap, even if the cap changes.
// Persist the repair on a read-only refusal too, so it expires on the 1st.
const FULL_MONTH = Number.MAX_SAFE_INTEGER;
function monthlyUsage(raw: unknown, held: State['held'], now: number) {
  // A pre-upgrade lease has no known start. Count it from first observation.
  if (raw === undefined) return { at: now, usedMs: 0 };
  if (!v.is(checkpoint, raw) || raw.at > now + CLOCK_STEP) return { at: now, usedMs: FULL_MONTH, damaged: true };
  const previous = raw;
  const at = Math.max(now, previous.at);
  const date = new Date(at);
  const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const since = Math.max(previous.at, month);
  let usedMs = previous.at < month ? 0 : previous.usedMs;
  if (usedMs === FULL_MONTH) return { at, usedMs };
  for (const entry of held.values()) {
    // checkingSince starts the teardown fence, which holds capacity only.
    if (typeof entry === 'object' && entry.checkingSince !== undefined) continue;
    usedMs += Math.max(0, Math.min(at, end(entry)) - since);
  }
  return { at, usedMs };
}

interface Env {
  CHICKPEA_TENANCY?: string;
  ENGINE: { getByName(name: string): PoolEngine };
  ENGINE_OWNER: { idFromName(name: string): { toString(): string } };
  CHICKPEA_ENGINE_OWNER_CAP?: string;
  CHICKPEA_ENGINE_MONTHLY_HOURS?: string;
  CHICKPEA_ENGINE_UNTIL?: string;
}

export class EngineOwner extends DurableObject<Env> implements OwnerRpc, PoolOwner {
  declare protected readonly ctx: DurableObjectState & { waitUntil(task: Promise<unknown>): void };
  readonly #installationId?: string;
  readonly #storage: EngineStorage;

  constructor(ctx: DurableObjectState & { storage: EngineStorage }, env: unknown) {
    super(ctx, env as Env);
    try {
      this.#storage = ctx.storage;
      if (this.env?.CHICKPEA_TENANCY === 'installation') {
        this.#installationId = companionInstallation(ctx, this.env.ENGINE_OWNER, true);
      } else if (installationScopeOfObjectName(ctx.id?.name)) throw new Error('Wrong owner.');
    } catch (error) { throw companionFailure(error); }
  }

  #checkScope(ref: string) {
    const scope = this.#installationId;
    if (!!scope !== (this.env?.CHICKPEA_TENANCY === 'installation') ||
        installationScopeOfObjectName(ref)?.installationId !== scope) throw new Error('Wrong owner.');
  }

  #checkSpare(spare: string) {
    if (this.#installationId) throw new Error('Wrong owner.');
    this.#checkScope(spare);
    const { name, scope } = splitInstallationObjectName(v.parse(spareAddress, spare));
    const owner = name.split('/')[2]!;
    this.#checkOwner(scope ? scopedObjectName(scope, owner) : owner);
  }

  #enrolled(_engine?: Ticket['engine']) {
    return !this.#installationId && this.env?.CHICKPEA_TENANCY !== 'installation';
  }

  #validate({ held, pools }: State) {
    if (this.#installationId && pools.size) throw new Error('Wrong owner.');
    for (const [ref, entry] of held) {
      this.#checkScope(ref);
      if (typeof entry === 'object' && entry.spare) this.#checkSpare(entry.spare);
    }
    for (const [provider, pool] of pools) {
      if (provider !== 'legacy' && (provider !== specs[pool.engine].provider ||
          [...pool.slots, ...pool.bindings.values()].some(({ ticket }) =>
            ticket.engine !== pool.engine || ticket.provider !== provider))) throw new Error('Wrong provider.');
      this.#checkScope(pool.owner);
      this.#checkOwner(pool.owner);
      for (const ref of pool.misses.keys()) this.#checkScope(ref);
      for (const slot of pool.slots) if (slot.ticket.owner !== pool.owner) throw new Error('Wrong owner.');
      for (const [ref, bound] of pool.bindings) {
        this.#checkScope(ref);
        this.#checkScope(bound.ref);
        this.#checkScope(bound.ticket.owner);
        if (ref !== bound.ref || bound.ticket.owner !== pool.owner) throw new Error('Wrong owner.');
      }
    }
  }

  // Only local storage inside the gate. Effects follow sync, including retries.
  async #change<T>(update: (state: State, now: number, usedMs: number) => T, fill = true, alarm = false) {
    const { result, actions, expired } = await this.ctx.blockConcurrencyWhile(() => companionCall(async () => {
      const storage = this.#storage;
      const value = await storage.get(KEY);
      const state = decode(value);
      this.#validate(state);
      const { held } = state;
      const now = Date.now();
      const saved = this.#installationId ? storage.kv.get(MONTHLY) : undefined;
      const usage = this.#installationId ? monthlyUsage(saved, held, now) : undefined;
      const expired: { ref: string; epoch: string; target: string; alternate?: string }[] = [];
      for (const [ref, entry] of held) {
        if (end(entry) > now) continue;
        // Expiry ends authority, but cannot prove physical absence. Keep
        // charging a failed teardown against capacity while retrying it.
        if (typeof entry === 'number') held.delete(ref);
        else if (this.#installationId) {
          // A lost claim reply can leave no engine record to drive teardown.
          // Allow the full cleanup window, even when the first alarm is late.
          entry.checkingSince ??= entry.expiresAt;
          entry.expiresAt = entry.checkingSince + FULL;
          if (now >= entry.expiresAt) held.delete(ref);
        } else if (!this.env?.ENGINE) held.delete(ref);
        else {
          const bound = Array.from(state.pools.values(), pool => pool.bindings.get(ref)).find(Boolean);
          // A new epoch can be a cold replacement in S or a local
          // launch from a legacy pending decision. Require both vacant.
          const target = entry.spare ?? (bound?.ticket.id === entry.epoch ? slotName(bound.ticket) : ref);
          expired.push({ ref, epoch: entry.epoch, target,
            ...(bound && target === ref ? { alternate: slotName(bound.ticket) } : {}) });
          entry.checkingSince ??= now;
          entry.expiresAt = now + retryDelay(entry.checkingSince, now);
        }
      }
      for (const pool of state.pools.values()) {
        for (const [ref, expiry] of pool.misses) if (expiry <= now) pool.misses.delete(ref);
        if (!this.#enrolled(pool.engine) || now >= engineUntil(this.env.CHICKPEA_ENGINE_UNTIL)) pool.quiet = 0;
      }
      const result = update(state, now, usage?.usedMs ?? 0);
      const { pools } = state;
      const actions: PoolAction[] = [];
      const deadlines = Array.from(held.values(), end);
      for (const [provider, pool] of pools) {
        for (const [ref, entry] of pool.bindings) if (entry.expiresAt <= now && !held.has(ref)) pool.bindings.delete(ref);
        pool.quiet = Math.min(pool.quiet, engineUntil(this.env.CHICKPEA_ENGINE_UNTIL));
        const seats = engineOwnerCap(this.env.CHICKPEA_ENGINE_OWNER_CAP) - held.size - seatsUsed(pools).length + pool.slots.length;
        actions.push(...supply(pool, seats, now, fill));
        deadlines.push(...pool.slots.map(s => s.checkAt), ...Array.from(pool.bindings.values(), b => b.expiresAt).filter(at => at > now), ...pool.misses.values());
        if (pool.quiet > now) {
          deadlines.push(pool.quiet);
          if (pool.burst > now) deadlines.push(pool.burst);
          if (pool.retry > now || !fill) deadlines.push(Math.max(pool.retry, now + RETRY));
        } else if (!pool.slots.length && !pool.bindings.size) pools.delete(provider);
      }
      const next = pools.size ? state : held.size ? held : undefined;
      // A consumed alarm needs rearming even on a read-only pass.
      const adopt = usage && saved === undefined && held.size > 0;
      if (!alarm && !adopt && !usage?.damaged && isDeepStrictEqual(value, next)) return { result, actions, expired };
      if (!next && !usage) await storage.deleteAll();
      else await storage.transaction(async tx => {
        if (usage) await tx.put(MONTHLY, { at: usage.at, usedMs: usage.usedMs });
        if (!next) {
          await tx.delete([KEY, SCOPE]);
          await tx.deleteAlarm();
          return;
        }
        if (value === undefined && this.#installationId) await tx.put(SCOPE, this.#installationId);
        await tx.put(KEY, next);
        await tx.setAlarm(Math.min(...deadlines));
      });
      await storage.sync();
      if (usage?.damaged) console.warn({ event: 'chickpea.native_engine.invalid_monthly_usage' });
      return { result, actions, expired };
    }));
    for (const { ref, epoch, target, alternate } of expired) {
      const targets = alternate ? [target, alternate] : [target];
      const vacant = { op: 'vacant' as const };
      const checks = targets.map(async name => this.env.ENGINE.getByName(name).spare(vacant));
      this.ctx.waitUntil(Promise.all(checks).then(async results => {
        if (results.every(result => result.ok)) await this.release(ref, epoch);
      }).catch(() => { /* The vacancy check is retried by the armed alarm. */ }));
    }
    for (const action of actions) this.ctx.waitUntil(this.#run(action).catch(() => {
      // Dispatch is best effort. The owner already armed a retry.
    }));
    return result;
  }

  async #run(action: PoolAction, refill = true) {
    const { ticket, op } = action;
    const result = await this.env.ENGINE.getByName(slotName(ticket)).spare(action);
    await this.#change(({ pools }, now) => {
      const pool = pools.get(ticket.provider ?? 'legacy');
      const slot = pool?.slots.find(s => s.ticket.id === ticket.id);
      if (!pool || !slot) return;
      // Supply already scheduled the next check. A bind still needs its
      // own proof and will discard this candidate on any uncertainty.
      if (op === 'probe' && !result.ok && result.reason === 'unavailable') return;
      if (op === 'drop') {
        if (result.ok && slot.phase === 'dropping') pool.slots.splice(pool.slots.indexOf(slot), 1);
      } else if (slot.phase !== 'dropping') {
        if (result.ok) {
          slot.phase = 'parked';
          slot.checkAt = now + 30_000;
        } else {
          slot.phase = 'dropping';
          slot.droppingAt = now;
          slot.checkAt = now;
          if (op === 'fill') pool.retry = now + RETRY;
        }
      }
    }, refill);
    return result.ok;
  }

  #checkOwner(owner: string) {
    if (this.env.ENGINE_OWNER.idFromName(owner).toString() !== this.ctx.id.toString()) throw new Error('Wrong owner.');
  }

  pop(owner: string, ref: string, engine: Ticket['engine'], readyBy: number) {
    return companionCall(() => {
      v.parse(payer, owner);
      v.parse(name, ref);
      this.#checkScope(ref);
      v.parse(engineId, engine);
      v.parse(expiry, readyBy);
      this.#checkOwner(owner);
      if (!this.#enrolled(engine)) throw new Error('Wrong owner.');
      return this.#pop(owner, ref, engine, readyBy);
    });
  }

  async #pop(owner: string, ref: string, engine: Ticket['engine'], readyBy: number) {
    // Read a candidate without holding the owner gate during the RPC.
    // The commit below may consume only that exact, still-parked ticket.
    const value = await this.#storage.get(KEY);
    const state = decode(value);
    this.#validate(state);
    const provider = specs[engine].provider;
    const snapshot = state.pools.get(provider);
    const candidate = snapshot && snapshot.owner === owner && snapshot.quiet > Date.now() &&
      !snapshot.bindings.has(ref) && !snapshot.misses.has(ref) && readyBy > Date.now()
      ? snapshot.slots.find(s => s.phase === 'parked' && s.ticket.engine === engine)?.ticket : undefined;
    const verified = candidate && await within(
      this.env.ENGINE.getByName(slotName(candidate)).spare({ op: 'probe', ticket: candidate }), 2000,
    ).then(result => result.ok, () => false);
    return this.#change((state, now) => {
      // Recover an acknowledged or lost pop even after the prediction
      // deadline. The slot alone decides whether the launch is still usable.
      const existing = state.pools.get(provider)?.bindings.get(ref);
      if (existing) return existing.expiresAt > now && existing.ticket.owner === owner && existing.ticket.engine === engine ? existing : null;
      if (readyBy <= now || readyBy > now + 20_000 || now >= engineUntil(this.env.CHICKPEA_ENGINE_UNTIL)) return null;
      if (Array.from(state.pools.values()).some(p => p.bindings.has(ref))) return null;
      const pool = state.pools.get(provider) ?? { owner, engine, quiet: 0, burst: 0, retry: 0, slots: [], bindings: new Map(), misses: new Map() };
      state.pools.set(provider, pool);
      if (pool.owner !== owner) throw new Error('Owner mismatch.');
      if (state.held.has(ref)) return null;
      // A late alarm must not let fresh demand renew an expired blank.
      for (const slot of pool.slots) {
        if (slot.phase === 'dropping') continue;
        if (pool.quiet <= now || (!verified && slot.ticket.id === candidate?.id)) {
          drop(slot, now);
          slot.checkAt = now;
        }
      }
      const bound = pop(pool, ref, engine, readyBy, now, verified ? candidate?.id : undefined);
      if (bound) state.held.set(ref, { epoch: bound.ticket.id, expiresAt: bound.expiresAt });
      return bound;
    });
  }

  inspectSlot(raw: Ticket, abandon = false) {
    return companionCall(() => {
      if (this.#installationId) throw new Error('Wrong owner.');
      const { owner, id, engine, provider } = v.parse(ticket, raw);
      if (provider !== specs[engine].provider) return Promise.resolve(null);
      this.#checkScope(owner);
      return this.#change(({ pools, held }, now) => {
        const pool = pools.get(provider);
        if (pool?.owner !== owner) return null;
        const slot = pool.slots.find(s => s.ticket.id === id && s.ticket.engine === engine);
        if (slot && slot.phase !== 'dropping') {
          if (!abandon) return slot.phase;
          // Fence a failed local proof before the slot destroys its process.
          slot.phase = 'dropping';
          slot.droppingAt = now;
          slot.checkAt = 0;
          // A lost proof is not grounds for a tight speculative restart loop.
          pool.retry = Math.max(pool.retry, now + SLOW);
        }
        for (const bound of pool.bindings.values()) {
          const claim = held.get(bound.ref);
          if (bound.ticket.id === id && bound.ticket.engine === engine && typeof claim === 'object' && claim.epoch === id) return bound;
        }
        return null;
      });
    });
  }

  async claim(ref: string, expiresAt: number, cap: number, epoch: string, spare?: string): ReturnType<OwnerRpc['claim']> {
    return companionCall(() => this.#claim(ref, expiresAt, cap, epoch, spare));
  }

  async #claim(ref: string, expiresAt: number, cap: number, epoch: string, spare?: string): ReturnType<OwnerRpc['claim']> {
    v.parse(token, epoch);
    v.parse(name, ref);
    this.#checkScope(ref);
    v.parse(expiry, expiresAt);
    if (spare !== undefined) this.#checkSpare(spare);
    v.parse(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(32)), cap);
    cap = Math.min(cap, engineOwnerCap(this.env?.CHICKPEA_ENGINE_OWNER_CAP));
    const full = { ok: false, reason: 'capacity' } as const;
    const attempted = new Set<string>();
    for (;;) {
      const result = await this.#change(({ held, pools }, now, usedMs) => {
        const slots = seatsUsed(pools);
        const prior = held.get(ref);
        if (expiresAt <= now || expiresAt > now + FULL + 5_000) return full;
        const renewing = typeof prior === 'object' && prior.epoch === epoch && prior.checkingSince === undefined;
        if (this.#installationId && !renewing) {
          const monthlyHours = engineMonthlyHours(this.env.CHICKPEA_ENGINE_MONTHLY_HOURS);
          if (usedMs >= monthlyHours * 3_600_000) return { ...full, monthlyHours };
        }
        if (prior === undefined && held.size + slots.length >= cap) {
          // Rejoin a recent drop first. A failed or backed-off victim
          // must not hide a disposable sibling from real demand.
          const candidates = slots.filter(s => !attempted.has(s.ticket.id));
          const victim = candidates.find(s => s.phase === 'dropping' && now - (s.droppingAt ?? now) < SLOW)
            ?? candidates.find(s => s.phase !== 'dropping')
            // A backed-off blank may already have stopped. Demand can
            // confirm absence now instead of waiting for the next alarm.
            ?? candidates[0];
          if (!victim) return full;
          return { action: drop(victim, now), fallback: candidates.length > 1 };
        }
        const until = typeof prior === 'object' && prior.epoch === epoch ? Math.max(prior.expiresAt, expiresAt) : expiresAt;
        held.set(ref, { epoch, expiresAt: until, ...(spare ? { spare } : {}) });
        return { ok: true, expiresAt: until } as const;
      });
      if (result.ok !== undefined) return result;
      attempted.add(result.action.ticket.id);
      const work = this.#run(result.action, false);
      // A wedged victim must leave time for a sibling inside take's
      // three-second RPC deadline. The timed-out drop remains fenced.
      await (result.fallback ? within(work, 1500) : work).catch(() => false);
    }
  }

  release(ref: string, epoch: string) {
    return companionCall(() => {
      v.parse(token, epoch);
      v.parse(name, ref);
      this.#checkScope(ref);
      return this.#change(({ held }) => {
        const entry = held.get(ref);
        if (typeof entry === 'object' && entry.epoch === epoch) held.delete(ref);
      });
    });
  }

  alarm() { return companionCall(() => this.#change(() => {}, true, true)); }
}
