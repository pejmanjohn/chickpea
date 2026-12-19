import type { ContainerStartupOptions } from '@cloudflare/workers-types';
import { createHash } from 'node:crypto';

export { nativeEnginesConfigured, parseEngineRoutes, type EngineRoute, type NativeEngineId } from './engine-routes.ts';

export type EngineSandboxId = string & { readonly __engineSandbox: unique symbol };

// Each standalone namespace belongs to one installation. Keep its scope
// explicit and separate from any future multi-installation routing scheme.
function address(kind: 'turn' | 'owner', id: string, installation?: string) {
  return createHash('sha256').update(JSON.stringify([kind, 2, installation === undefined
    ? ['standalone'] : ['installation', installation], id])).digest('hex');
}

export function engineSandboxId(turnJobId: string, installation?: string): EngineSandboxId {
  return ('turn/v2/' + address('turn', turnJobId, installation)) as EngineSandboxId;
}

export function engineOwnerId(membershipId: string, installation?: string) {
  return address('owner', membershipId, installation);
}

export function engineOwnerCap(raw: unknown) {
  if (raw === undefined) return 4;
  if (typeof raw !== 'string' || !/^[1-9]\d?$/.test(raw) || Number(raw) > 32) throw new Error('Invalid engine owner cap.');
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
