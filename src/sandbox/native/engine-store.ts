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

function decode(value: unknown): EngineRecord {
  if (value === undefined) return { version: 1, slot: { phase: 'idle' } };
  return v.parse(engineRecord, value);
}

export class EngineStore {
  constructor(private readonly storage: EngineStorage) {}

  async read() {
    return decode(await this.storage.get(KEY)).slot;
  }

  async change<T>(decide: (record: EngineRecord) => T): Promise<T> {
    const result = await this.storage.transaction(async tx => {
      const record = decode(await tx.get(KEY));
      const result = decide(record);
      await tx.put(KEY, record);
      if (record.slot.phase === 'idle') await tx.deleteAlarm();
      else await tx.setAlarm(deadline(record.slot));
      return result;
    });
    await this.storage.sync();
    return result;
  }
}
