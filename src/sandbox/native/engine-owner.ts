import { DurableObject, type DurableObjectState } from 'cloudflare:workers';
import * as v from 'valibot';
import { ENGINE_TURN_MAX_MS } from './daemon-protocol.ts';
import type { OwnerRpc } from './engine-contract.ts';
import type { EngineStorage } from './engine-store.ts';

const KEY = 'claims';
const OWNER_CLOCK_SKEW_MS = 5_000;
const name = v.pipe(v.string(), v.regex(/^turn\/v2\/[a-f0-9]{64}$/));
const expiry = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const token = v.pipe(v.string(), v.uuid());
const claims = v.map(name, v.union([expiry, v.strictObject({ epoch: token, expiresAt: expiry })]));
type Held = v.InferOutput<typeof claims>;
const end = (entry: number | { expiresAt: number }) => typeof entry === 'number' ? entry : entry.expiresAt;

export class EngineOwner extends DurableObject implements OwnerRpc {
  readonly #storage: EngineStorage;

  constructor(ctx: DurableObjectState & { storage: EngineStorage }, env: unknown) {
    super(ctx, env);
    this.#storage = ctx.storage;
  }

  // Serialize deleteAll with new claims. No network calls inside this gate.
  #change<T>(update: (held: Held, now: number) => T) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.#storage;
      const value = await storage.get(KEY);
      const held: Held = value === undefined ? new Map() : v.parse(claims, value);
      const now = Date.now();
      for (const [ref, entry] of held) if (end(entry) <= now) held.delete(ref);
      const result = update(held, now);
      if (!held.size) await storage.deleteAll();
      else await storage.transaction(async tx => {
        await tx.put(KEY, held);
        await tx.setAlarm(Math.min(...Array.from(held.values(), end)));
      });
      await storage.sync();
      return result;
    });
  }

  claim(ref: string, expiresAt: number, cap: number, epoch: string) {
    v.parse(token, epoch);
    v.parse(name, ref);
    v.parse(expiry, expiresAt);
    v.parse(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(32)), cap);
    return this.#change((held, now) => {
      const prior = held.get(ref);
      if (expiresAt <= now || expiresAt > now + ENGINE_TURN_MAX_MS + 60_000 + OWNER_CLOCK_SKEW_MS || (prior === undefined && held.size >= cap)) {
        return { ok: false, reason: 'capacity' } as const;
      }
      // Same-epoch extension promotes a short speculative reservation. A
      // successor replaces even a lost release without competing for capacity.
      const until = typeof prior === 'object' && prior.epoch === epoch ? Math.max(prior.expiresAt, expiresAt) : expiresAt;
      held.set(ref, { epoch, expiresAt: until });
      return { ok: true, expiresAt: until } as const;
    });
  }

  release(ref: string, epoch: string) {
    v.parse(token, epoch);
    v.parse(name, ref);
    return this.#change(held => {
      const entry = held.get(ref);
      if (typeof entry === 'object' && entry.epoch === epoch) held.delete(ref);
    });
  }

  alarm() { return this.#change(() => {}); }
}
