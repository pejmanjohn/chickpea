import type { EngineSandbox } from './engine-host.ts';

export {
  specs as pins, engineIds as engines, parseEngineRoutes, type EngineId as NativeEngineId, type EngineRoute,
} from './engine-spec.ts';

export interface EngineNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): EngineSandbox;
}

export function nativeEnginesConfigured(env: unknown): env is { CHICKPEA_NATIVE_ENGINES: string; ENGINE: EngineNamespace } {
  const { CHICKPEA_NATIVE_ENGINES: routes, ENGINE } = (env ?? {}) as { CHICKPEA_NATIVE_ENGINES?: unknown; ENGINE?: Partial<EngineNamespace> };
  return typeof routes === 'string' && routes !== '' && typeof ENGINE?.idFromName === 'function' && typeof ENGINE.get === 'function';
}
