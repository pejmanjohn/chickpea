import type { EngineStorage } from '../../src/sandbox/native/engine-store.ts';

export class EngineMemory implements EngineStorage {
  value: unknown;
  alarm: number | null = null;
  synced = false;
  private tail = Promise.resolve();
  async get() { return structuredClone(this.value); }
  async sync() { this.synced = true; }
  transaction<T>(callback: Parameters<EngineStorage['transaction']>[0]): Promise<T> {
    const result = this.tail.then(async () => {
      let { value, alarm } = this;
      const result = await callback({
        get: () => this.get(),
        async put(_, next) { value = structuredClone(next); },
        async setAlarm(at) { alarm = at; },
        async deleteAlarm() { alarm = null; },
      });
      Object.assign(this, { value, alarm, synced: false });
      return result as T;
    });
    this.tail = result.then(() => {}, () => {});
    return result;
  }
}
