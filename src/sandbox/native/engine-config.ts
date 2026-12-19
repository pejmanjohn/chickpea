import * as v from 'valibot';
import { createHash } from 'node:crypto';
import type { FrozenRuntimeModelRoute } from '../../config/runtime-model.ts';
import type { EngineSandbox } from './engine-host.ts';

export type NativeEngineId = Extract<FrozenRuntimeModelRoute, { source: 'native_engine' }>['engine'];
export interface EngineRoute {
  readonly agentId: string;
  readonly engine: NativeEngineId;
  readonly ownerMembershipId: string;
}
export type EngineSandboxId = string & { readonly __engineSandbox: unique symbol };

const text = v.pipe(v.string(), v.nonEmpty());
const engineRoutes = v.pipe(
  v.array(v.strictObject({ agentId: text, engine: v.picklist(['claude-code'] satisfies NativeEngineId[]), ownerMembershipId: text })),
  // A second entry for one Agent would leave its engine or its paying owner ambiguous.
  v.check((routes) => new Set(routes.map(({ agentId }) => agentId)).size === routes.length),
);

/** The variable's routes. Anything invalid, including an Agent named twice, gives none. */
export function parseEngineRoutes(raw: unknown): readonly EngineRoute[] {
  try {
    const parsed = v.safeParse(engineRoutes, typeof raw === 'string' ? JSON.parse(raw) : raw);
    return parsed.success ? parsed.output : [];
  } catch {
    return [];
  }
}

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

interface EngineNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): EngineSandbox;
}

export function nativeEnginesConfigured(env: unknown): env is { CHICKPEA_NATIVE_ENGINES: string; ENGINE: EngineNamespace } {
  const { CHICKPEA_NATIVE_ENGINES: routes, ENGINE } = (env ?? {}) as { CHICKPEA_NATIVE_ENGINES?: unknown; ENGINE?: Partial<EngineNamespace> };
  return typeof routes === 'string' && routes !== '' && typeof ENGINE?.idFromName === 'function' && typeof ENGINE.get === 'function';
}
