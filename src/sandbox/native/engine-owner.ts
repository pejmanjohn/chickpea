import { DurableObject, type DurableObjectState } from 'cloudflare:workers';
import * as v from 'valibot';
import type { OwnerRpc } from './engine-contract.ts';
import type { EngineStorage } from './engine-store.ts';

const KEY = 'claims';
const name = v.pipe(v.string(), v.regex(/^turn\/v2\/[a-f0-9]{64}$/));
const expiry = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const claims = v.map(name, expiry);

export class EngineOwner extends DurableObject implements OwnerRpc {
  readonly #storage: EngineStorage;

  constructor(ctx: DurableObjectState & { storage: EngineStorage }, env: unknown) {
    super(ctx, env);
    this.#storage = ctx.storage;
  }

  // Serialize deleteAll with new claims. No network calls inside this gate.
  #change<T>(update: (held: Map<string, number>, now: number) => T) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.#storage;
      const value = await storage.get(KEY);
      const held = value === undefined ? new Map<string, number>() : v.parse(claims, value);
      const now = Date.now();
      for (const [ref, end] of held) if (end <= now) held.delete(ref);
      const result = update(held, now);
      if (!held.size) await storage.deleteAll();
      else await storage.transaction(async tx => {
        await tx.put(KEY, held);
        await tx.setAlarm(Math.min(...held.values()));
      });
      await storage.sync();
      return result;
    });
  }

  claim(ref: string, expiresAt: number, cap: number) {
    v.parse(name, ref);
    v.parse(expiry, expiresAt);
    v.parse(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(32)), cap);
    return this.#change((held, now) => {
      const prior = held.get(ref);
      if (expiresAt <= now || (prior === undefined && held.size >= cap)) return { ok: false, reason: 'capacity' } as const;
      const end = Math.min(prior ?? expiresAt, expiresAt);
      held.set(ref, end);
      return { ok: true, expiresAt: end } as const;
    });
  }

  release(ref: string) {
    v.parse(name, ref);
    return this.#change(held => { held.delete(ref); });
  }

  alarm() { return this.#change(() => {}); }
}
