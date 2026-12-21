import { engineOwnerId } from './engine-config.ts';
import { installationScopeOfObjectName, validInstallationIdentityId } from '../../config/installation-scope.ts';
import { isDeepStrictEqual } from 'node:util';
import * as v from 'valibot';
import { engineRecord, legacyEngineRecord, type EngineRecord, type Slot } from './engine-contract.ts';

const LEGACY = 'chickpea.native-engine.v1';
export const KEY = 'chickpea.native-engine.v2';

interface Transaction {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  deleteAlarm(): Promise<void>;
  setAlarm(at: number): Promise<void>;
}

export interface EngineStorage {
  kv: { get(key: string): unknown; put(key: string, value: string): void };
  get(key: string): Promise<unknown>;
  transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T>;
  deleteAll(): Promise<void>;
  sync(): Promise<void>;
}

const SCOPE = 'chickpea.engine.installation.v1';

// Both classes are SQLite-backed. Resolve scope synchronously before any
// invocation, including alarms and outbound wakes addressed only by ID.
export function companionInstallation(
  { id, storage }: { id: { name?: string; toString(): string }; storage: EngineStorage },
  namespace: { idFromName(name: string): { toString(): string } }, owner = false,
) {
  const wrong = () => new Error(owner ? 'Wrong owner.' : 'Wrong engine address.');
  const named = installationScopeOfObjectName(id.name)?.installationId;
  if (id.name !== undefined && (!named || namespace.idFromName(id.name).toString() !== id.toString())) throw wrong();
  const stored = storage?.kv.get(SCOPE);
  if (stored !== undefined && named && stored !== named) throw wrong();
  const scope = named ?? stored;
  if (!scope) throw wrong();
  const installationId = validInstallationIdentityId(scope, 'installation');
  if (owner && namespace.idFromName(engineOwnerId(installationId, installationId)).toString() !== id.toString()) throw wrong();
  if (stored === undefined) storage.kv.put(SCOPE, installationId);
  return installationId;
}

// deleteAll would forget ownership on the next wake by ID.
export async function clearWork(storage: EngineStorage, key: string, installationId?: string) {
  if (!installationId) return storage.deleteAll();
  await storage.transaction(async tx => {
    await tx.delete(key);
    await tx.deleteAlarm();
  });
}

export function deadline(slot: Slot): number {
  switch (slot.phase) {
    case 'absent': return Infinity;
    case 'preparing': case 'parked': return slot.readyBy;
    case 'cold': case 'retired': return slot.collectAt;
    case 'binding': case 'starting': return Math.min(slot.readyBy, slot.grant.expiresAt);
    case 'active': return Math.min(slot.grant.expiresAt,
      slot.grant.consumer && slot.grant.session === 'open' ? Infinity : slot.grant.attachBy ?? Infinity);
    case 'draining': case 'closing': return slot.retryAt;
  }
}

async function stored(storage: Pick<EngineStorage, 'get'>) {
  const [value, legacy] = await Promise.all([storage.get(KEY), storage.get(LEGACY)]);
  if (legacy !== undefined) throw new Error('Legacy engine is cleanup only.');
  return value === undefined ? { version: 2, slot: { phase: 'absent' } } : value;
}

function alarmTime(slot: Slot) {
  return slot.phase === 'active' ? Math.min(deadline(slot), slot.grant.cancelAt ?? Infinity) : deadline(slot);
}

export class EngineStore {
  constructor(private readonly storage: EngineStorage, readonly installationId?: string) {}

  private parse(value: unknown) {
    const record = v.parse(engineRecord, value);
    if (record.slot.phase === 'absent') return record;
    if (this.installationId && 'grant' in record.slot && (
        record.slot.grant.version !== 1 || record.slot.grant.deploymentId !== this.installationId ||
        record.slot.grant.first.hostId !== record.slot.grant.job.hostId ||
        record.slot.grant.source && record.slot.grant.source.expiresAt !== null) ||
        record.installationId !== this.installationId ||
        'claim' in record.slot && (installationScopeOfObjectName(record.slot.claim.owner)?.installationId !== this.installationId ||
          installationScopeOfObjectName(record.slot.claim.ref)?.installationId !== this.installationId) ||
        'grant' in record.slot && (record.slot.grant.installationId !== this.installationId ||
          installationScopeOfObjectName(record.slot.grant.job.hostId)?.installationId !== this.installationId ||
          record.slot.grant.version === 1 && (!record.slot.grant.deploymentId ||
            record.slot.grant.turn.installation !== record.slot.grant.deploymentId ||
            record.slot.claim.owner !== engineOwnerId(record.slot.grant.deploymentId, this.installationId) ||
            record.slot.claim.ref !== record.slot.grant.job.hostId ||
            record.slot.grant.source && record.slot.grant.source.installationId !== record.slot.grant.deploymentId))) {
      throw new Error('Wrong engine installation.');
    }
    return record;
  }

  // Old addresses receive only alarms. Never copy a v1 grant into a turn.
  async legacyCleanup(retryAt: number) {
    if (this.installationId) return false;
    const legacy = await this.storage.get(LEGACY);
    if (legacy === undefined) return false;
    if (await this.storage.get(KEY) !== undefined) throw new Error('Conflicting engine records.');
    v.parse(legacyEngineRecord, legacy);
    await this.storage.transaction(tx => tx.setAlarm(retryAt));
    await this.storage.sync();
    return true;
  }

  async clear() {
    // The companion compatibility date includes the alarm in deleteAll.
    await clearWork(this.storage, KEY, this.installationId);
    await this.storage.sync();
  }

  async rearm() {
    await this.storage.transaction(async tx => {
      const { slot } = this.parse(await stored(tx));
      if (slot.phase !== 'absent') await tx.setAlarm(alarmTime(slot));
    });
    await this.storage.sync();
  }

  async read() {
    return this.parse(await stored(this.storage)).slot;
  }

  async change<T>(decide: (record: EngineRecord) => T): Promise<T> {
    const { result, changed } = await this.storage.transaction(async tx => {
      const before = await stored(tx);
      const record = this.parse(before);
      const result = decide(record);
      if (isDeepStrictEqual(before, record)) return { result, changed: false };
      if (record.slot.phase === 'absent') throw new Error('Use clear to remove an engine record.');
      if (this.installationId) {
        record.installationId ??= this.installationId;
        this.parse(record);
      }
      await tx.put(KEY, record);
      await tx.setAlarm(alarmTime(record.slot));
      return { result, changed: true };
    });
    if (changed) await this.storage.sync();
    return result;
  }
}
