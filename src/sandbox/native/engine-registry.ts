import { claudeCodeDriver, claudeCodeExecution } from './claude-code.ts';
import { CODEX_BINARY, codexDriver } from './codex-driver.ts';
import { specs } from './engine-spec.ts';
import { CLAUDE_BINARY, CLAUDE_VERSION, CODEX_VERSION } from './engine-bootstrap.ts';
import type { EngineDriver, EngineId } from './engine-driver.ts';

export interface EngineEntry {
  readonly coldRestore?: typeof claudeCodeExecution;
  readonly enabled?: boolean;
  readonly binary: string;
  readonly version: string;
  readonly driver: EngineDriver;
  readonly placeholder: 'claude-oauth' | 'codex-chatgpt';
}

type Registry = Readonly<Partial<Record<EngineId, EngineEntry>>>;
const engines: Readonly<Record<EngineId, EngineEntry & { enabled: boolean }>> = {
  'claude-code': {
    enabled: true, coldRestore: claudeCodeExecution, binary: CLAUDE_BINARY, version: CLAUDE_VERSION,
    driver: claudeCodeDriver, placeholder: specs['claude-code'].placeholder,
  },
  codex: {
    enabled: true, binary: CODEX_BINARY, version: CODEX_VERSION, driver: codexDriver, placeholder: specs.codex.placeholder,
  },
};

export function engineEntry(id: string, registry: Registry = engines): EngineEntry {
  const entry = Object.hasOwn(registry, id) && registry[id as EngineId];
  if (!entry || entry.enabled === false || entry.driver.id !== id) throw new Error('Unknown engine.');
  return entry;
}
