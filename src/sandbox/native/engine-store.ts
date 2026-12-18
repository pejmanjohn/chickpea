import { isDeepStrictEqual } from 'node:util';
import * as v from 'valibot';
import { engineRecord, type EngineRecord, type Slot } from './engine-contract.ts';

const KEY = 'chickpea.native-engine.v1';

interface Transaction {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface EngineStorage {
  get(key: string): Promise<unknown>;
  transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T>;
  sync(): Promise<void>;
}

export function deadline(slot: Slot): number {
  switch (slot.phase) {
    case 'idle': return Infinity;
    case 'starting': return Math.min(slot.readyBy, slot.grant.expiresAt);
    case 'active': return slot.grant.expiresAt;
    case 'closing': return slot.retryAt;
  }
}

async function stored(storage: Pick<EngineStorage, 'get'>) {
  const value = await storage.get(KEY);
  return value === undefined ? { version: 1, slot: { phase: 'idle' } } : value;
}

export class EngineStore {
  constructor(private readonly storage: EngineStorage) {}

  async read() {
    return v.parse(engineRecord, await stored(this.storage)).slot;
  }

  async change<T>(decide: (record: EngineRecord) => T): Promise<T> {
    const { result, changed } = await this.storage.transaction(async tx => {
      const before = await stored(tx);
      const record = v.parse(engineRecord, before);
      const result = decide(record);
      if (isDeepStrictEqual(before, record)) return { result, changed: false };
      await tx.put(KEY, record);
      if (record.slot.phase === 'idle') await tx.deleteAlarm();
      else await tx.setAlarm(deadline(record.slot));
      return { result, changed: true };
    });
    if (changed) await this.storage.sync();
    return result;
  }
}
