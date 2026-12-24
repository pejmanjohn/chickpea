import { scopedObjectName } from '../../config/installation-scope.ts';
import type { ContainerStartupOptions } from '@cloudflare/workers-types';
import { createHash } from 'node:crypto';

export { nativeEnginesConfigured, parseEngineRoutes, type EngineRoute, type NativeEngineId } from './engine-routes.ts';

export type EngineSandboxId = string & { readonly __engineSandbox: unique symbol };

// Each standalone namespace belongs to one installation. Keep its scope
// explicit and separate from any future multi-installation routing scheme.
function address(kind: 'turn' | 'owner' | 'occurrence', id: string, installation?: string) {
  return createHash('sha256').update(JSON.stringify([kind, 2, installation === undefined
    ? ['standalone'] : ['installation', installation], id])).digest('hex');
}

const OCCURRENCE_PREFIX = 'occurrence/v1/';

export function isOccurrenceRef(id: string) {
  return id.startsWith(OCCURRENCE_PREFIX);
}

export type OccurrenceId = string & { readonly __occurrence: unique symbol };

export function occurrenceId(id: string): OccurrenceId {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new Error('Invalid occurrence id.');
  return id as OccurrenceId;
}

export function occurrenceRef(id: OccurrenceId) {
  return OCCURRENCE_PREFIX + id;
}

export function engineSandboxId(turnJobId: string, installation?: string): EngineSandboxId {
  const digest = isOccurrenceRef(turnJobId)
    ? address('occurrence', turnJobId.slice(OCCURRENCE_PREFIX.length), installation)
    : address('turn', turnJobId, installation);
  const name = 'turn/v2/' + digest;
  return (installation ? scopedObjectName({ installationId: installation }, name) : name) as EngineSandboxId;
}

export function engineOwnerId(installationId: string, installation?: string) {
  const name = address('owner', 'workspace/v1/' + installationId, installation);
  return installation ? scopedObjectName({ installationId: installation }, name) : name;
}

export function engineOwnerCap(raw: unknown) {
  if (raw === undefined) return 32;
  if (typeof raw !== 'string' || !/^[1-9]\d?$/.test(raw) || Number(raw) > 32) throw new Error('Invalid engine owner cap.');
  return Number(raw);
}

export function engineMonthlyHours(raw: unknown) {
  if (raw === undefined) return 150;
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw) * 3_600_000)) {
    throw new Error('Invalid engine monthly hours.');
  }
  return Number(raw);
}

export function engineUntil(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return 0;
  const ms = Number(value);
  return Number.isSafeInteger(ms) ? ms : 0;
}

export function engineInstance(raw: unknown = 'standard-1') {
  switch (raw) {
    case 'standard-1':
    case 'standard-2':
    case 'standard-4':
      return raw;
    case 'custom-4-2':
      return { vcpu: 4, memoryMib: 2048, diskMb: 4000 } as const satisfies ContainerStartupOptions['instance'];
    default:
      throw new Error('Invalid engine instance.');
  }
}
