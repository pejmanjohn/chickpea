import { claudeCodeDriver } from './claude-code.ts';
import { CODEX_BINARY, codexDriver } from './codex-driver.ts';
import { codexUsageScanner, decideCodexEgress } from './codex-outbound.ts';
import { CLAUDE_BINARY, CLAUDE_VERSION } from './engine-bootstrap.ts';
import type { EngineDriver, EngineId } from './engine-driver.ts';

export interface EngineEntry {
  readonly enabled?: boolean;
  readonly binary: string;
  readonly version: string;
  readonly driver: EngineDriver;
  readonly placeholder: 'claude-oauth' | 'codex-chatgpt';
  // Reserved for the outbound bundle. The daemon has no spending authority.
  readonly outboundPolicy?: typeof decideCodexEgress;
  readonly usageParser?: typeof codexUsageScanner;
}

type Registry = Readonly<Partial<Record<EngineId, EngineEntry>>>;
const engines: Readonly<Record<EngineId, EngineEntry & { enabled: boolean }>> = {
  'claude-code': {
    enabled: true, binary: CLAUDE_BINARY, version: CLAUDE_VERSION, driver: claudeCodeDriver, placeholder: 'claude-oauth',
  },
  codex: {
    enabled: false, binary: CODEX_BINARY, version: '0.179.0', driver: codexDriver, placeholder: 'codex-chatgpt',
    outboundPolicy: decideCodexEgress, usageParser: codexUsageScanner,
  },
};

export function engineEntry(id: string, registry: Registry = engines): EngineEntry {
  const entry = Object.hasOwn(registry, id) && registry[id as EngineId];
  if (!entry || entry.enabled === false || entry.driver.id !== id) throw new Error('Unknown engine.');
  return entry;
}
