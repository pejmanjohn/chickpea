import * as v from 'valibot';
import { opaqueId } from '../../work/admission.ts';
import type { FrozenEngineRoute } from '../../agents/engine-route.ts';

export type NativeEngineId = FrozenEngineRoute['engine'];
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

/** One engine Sandbox per Agent. Workspace Sandbox ids never take this prefix. */
export function engineSandboxId(agentId: string): EngineSandboxId {
  return opaqueId('engine', agentId) as EngineSandboxId;
}

export function engineUntil(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return 0;
  const ms = Number(value);
  return Number.isSafeInteger(ms) ? ms : 0;
}
