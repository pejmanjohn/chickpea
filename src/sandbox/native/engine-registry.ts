import { claudeCodeDriver } from './claude-code.ts';
import { codexDriver } from './codex-driver.ts';
import { registerHarnesses, specs } from './engine-spec.ts';
import type { EngineDriver } from './engine-driver.ts';

export interface EngineEntry {
  readonly enabled?: boolean;
  readonly binary: string;
  readonly version: string;
  readonly driver: EngineDriver<string>;
  readonly placeholder: string;
}

// Only the daemon imports process implementations.
const engines = registerHarnesses(specs, {
  'claude-code': { enabled: true, driver: claudeCodeDriver },
  codex: { enabled: true, driver: codexDriver },
});

type Registry = Readonly<Record<string, EngineEntry>>;

export function engineEntry(id: string, registry: Registry = engines): EngineEntry {
  const entry = Object.hasOwn(registry, id) && registry[id];
  if (!entry || entry.enabled === false || entry.driver.id !== id) throw new Error('Unknown engine.');
  return entry;
}
