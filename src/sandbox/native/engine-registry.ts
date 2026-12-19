import { claudeCodeDriver } from './claude-code.ts';
import { CLAUDE_BINARY } from './engine-bootstrap.ts';
import type { EngineDriver, EngineId } from './engine-driver.ts';

export interface EngineEntry {
  readonly binary: string;
  readonly version: string;
  readonly driver: EngineDriver;
  readonly placeholder: 'claude-oauth' | 'codex-chatgpt';
  // Reserved for the outbound bundle. The daemon has no spending authority.
  readonly outboundPolicy?: never;
  readonly usageParser?: never;
}

type Registry = Readonly<Partial<Record<EngineId, EngineEntry>>>;
const engines: Registry = {
  'claude-code': {
    binary: CLAUDE_BINARY, version: '2.1.345', driver: claudeCodeDriver, placeholder: 'claude-oauth',
  },
};

export function engineEntry(id: string, registry: Registry = engines): EngineEntry {
  const entry = Object.hasOwn(registry, id) && registry[id as EngineId];
  if (!entry || entry.driver.id !== id) throw new Error('Unknown engine.');
  return entry;
}
