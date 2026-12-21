import { claudeCodeDriver } from './claude-code.ts';
import { codexDriver } from './codex-driver.ts';
import { engineIds, specs } from './engine-spec.ts';
import type { EngineDriver, EngineId } from './engine-driver.ts';

export interface EngineEntry {
  readonly enabled?: boolean;
  readonly binary: string;
  readonly version: string;
  readonly driver: EngineDriver<string>;
  readonly placeholder: string;
}

// Only the daemon imports process implementations.
const drivers: Record<EngineId, EngineDriver> = {
  'claude-code': claudeCodeDriver,
  codex: codexDriver,
};

type Registry = Readonly<Record<string, EngineEntry>>;
const engines: Registry = Object.fromEntries(engineIds.map(id => {
  const { binary, version, placeholder } = specs[id];
  return [id, { enabled: true, binary, version, placeholder, driver: drivers[id] }];
}));

export function engineEntry(id: string, registry: Registry = engines): EngineEntry {
  const entry = Object.hasOwn(registry, id) && registry[id];
  if (!entry || entry.enabled === false || entry.driver.id !== id) throw new Error('Unknown engine.');
  return entry;
}
