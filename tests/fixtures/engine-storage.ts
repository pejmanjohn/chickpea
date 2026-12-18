import type { EngineStorage } from '../../src/sandbox/native/engine-store.ts';

export class EngineMemory implements EngineStorage {
  value: unknown;
  alarm: number | null = null;
  synced = false;
  transactions = 0;
  writes = 0;
  syncs = 0;
  private tail = Promise.resolve();
  async get() { return structuredClone(this.value); }
  async sync() { this.synced = true; this.syncs++; }
  transaction<T>(callback: Parameters<EngineStorage['transaction']>[0]): Promise<T> {
    const result = this.tail.then(async () => {
      this.transactions++;
      let { value, alarm } = this;
      let writes = 0;
      const result = await callback({
        get: () => this.get(),
        async put(_, next) { writes++; value = structuredClone(next); },
        async setAlarm(at) { writes++; alarm = at; },
        async deleteAlarm() { writes++; alarm = null; },
      });
      if (writes) Object.assign(this, { value, alarm, writes: this.writes + writes, synced: false });
      return result as T;
    });
    this.tail = result.then(() => {}, () => {});
    return result;
  }
}
