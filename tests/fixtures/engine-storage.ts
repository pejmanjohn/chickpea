import type { EngineStorage } from '../../src/sandbox/native/engine-store.ts';

export class EngineMemory implements EngineStorage {
  readonly kv = Object.assign(new Map<string, unknown>(), {
    put: (key: string, value: string) => { this.kv.set(key, value); },
  });
  value: unknown;
  route: unknown;
  alarm: number | null = null;
  fire(run: () => Promise<void>) {
    this.alarm = null;
    return run();
  }
  synced = false;
  transactions = 0;
  writes = 0;
  syncs = 0;
  private tail = Promise.resolve();
  legacy: unknown;
  async get(key: string) { return structuredClone(key === 'chickpea.engine.route' ? this.route : key === 'chickpea.native-engine.v1' ? this.legacy : this.value); }
  async deleteAll() { this.kv.clear(); this.value = this.route = this.legacy = undefined; this.alarm = null; this.synced = false; }
  async sync() { this.synced = true; this.syncs++; }
  transaction<T>(callback: Parameters<EngineStorage['transaction']>[0]): Promise<T> {
    const result = this.tail.then(async () => {
      this.transactions++;
      let { value, alarm, route } = this;
      let writes = 0;
      const result = await callback({
        get: key => this.get(key),
        async put(key, next) {
          writes++;
          if (key === 'chickpea.engine.route') route = structuredClone(next);
          else value = structuredClone(next);
        },
        async delete(key) {
          if (key !== 'claims' && key !== 'chickpea.native-engine.v2') throw new Error('Unexpected record.');
          writes++;
          value = undefined;
          return true;
        },
        async deleteAlarm() { writes++; alarm = null; },
        async setAlarm(at) { writes++; alarm = at; },
      });
      if (writes) Object.assign(this, { value, alarm, route, writes: this.writes + writes, synced: false });
      return result as T;
    });
    this.tail = result.then(() => {}, () => {});
    return result;
  }
}

export const availableOwner = {
  async claim(_ref: string, expiresAt: number, _cap: number) { return { ok: true as const, expiresAt }; },
  async release(_ref: string) {},
};
