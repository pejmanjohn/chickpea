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

// Match opaqueId without loading admission and the provider graph into the companion.
export function engineSandboxId(agentId: string): EngineSandboxId {
  return ('engine_' + createHash('sha256').update(agentId).digest('hex').slice(0, 40)) as EngineSandboxId;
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
