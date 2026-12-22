import type { EngineStorage } from '../../src/sandbox/native/engine-store.ts';

export class EngineMemory implements EngineStorage {
  readonly kv = new Map<string, unknown>();
  get rows() {
    return this.kv.size + [this.value, this.route, this.legacy].filter(row => row !== undefined).length;
  }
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
      const markers = new Map<string, unknown>();
      const result = await callback({
        get: key => this.get(key),
        async put(key, next) {
          writes++;
          if (key === 'chickpea.engine.installation.v1') markers.set(key, next);
          else if (key === 'chickpea.engine.route') route = structuredClone(next);
          else value = structuredClone(next);
        },
        async setAlarm(at) { writes++; alarm = at; },
      });
      for (const [key, marker] of markers) this.kv.set(key, marker);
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
