import * as v from 'valibot';
import type { EngineSandbox } from './engine-host.ts';

// Used inside synchronous queue and funding transactions.
export const pins = {
  'claude-code': { pattern: /^anthropic\/claude-[a-z0-9]+(?:[.-][a-z0-9]+)*$/, lane: 'anthropic_api_key' },
  // Picker-visible slugs in Codex 0.179.0. The installation catalog still
  // decides which subscription models may run. Keep 5.5 for frozen plans.
  codex: {
    pattern: /^openai\/gpt-(?:5\.5|5\.6-(?:sol|terra|luna)|6-(?:astra|sol|luna)|6\.1-(?:terra|sol)|6\.2-(?:sol|astra)|6\.3-astra)$/,
    lane: 'openai_subscription',
  },
} as const;
export type NativeEngineId = keyof typeof pins;
export const engines = Object.keys(pins) as NativeEngineId[];
const text = v.pipe(v.string(), v.nonEmpty());
const route = v.strictObject({ agentId: text, engine: v.picklist(engines), ownerMembershipId: text });
export type EngineRoute = Readonly<v.InferOutput<typeof route>>;
const routes = v.pipe(v.array(route), v.check(list => new Set(list.map(r => r.agentId)).size === list.length));

export function parseEngineRoutes(raw: unknown): readonly EngineRoute[] {
  try { return v.parse(routes, typeof raw === 'string' ? JSON.parse(raw) : raw); }
  catch { return []; }
}

export interface EngineNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): EngineSandbox;
}

export function nativeEnginesConfigured(env: unknown): env is { CHICKPEA_NATIVE_ENGINES: string; ENGINE: EngineNamespace } {
  const { CHICKPEA_NATIVE_ENGINES: routes, ENGINE } = (env ?? {}) as { CHICKPEA_NATIVE_ENGINES?: unknown; ENGINE?: Partial<EngineNamespace> };
  return typeof routes === 'string' && routes !== '' && typeof ENGINE?.idFromName === 'function' && typeof ENGINE.get === 'function';
}
