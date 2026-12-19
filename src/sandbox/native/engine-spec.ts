import { pins } from './engine-routes.ts';
import * as v from 'valibot';
import type { EngineId } from './engine-driver.ts';

// Shared registry data. Keep process imports in the daemon and credentials in egress.
export const specs = {
  'claude-code': {
    ...pins['claude-code'], provider: 'anthropic/', reserved: /^cp_/, api: 'anthropic-messages',
    placeholder: 'claude-oauth', prefix: 'sk-ant-oat01-cpe-', fixedTools: false,
    policy: 'messages', requiredBinding: undefined,
  },
  codex: {
    ...pins.codex, provider: 'openai/', api: 'openai-codex-responses',
    reserved: /^(mcp__|cp_|message_user$|exec_command$|shell_command$)/,
    placeholder: 'codex-chatgpt', prefix: 'cpe-codex-', fixedTools: true,
    policy: 'responses', requiredBinding: 'NATIVE_ENGINE_CODEX_AUTH',
  },
} as const satisfies Record<EngineId, object>;
export const engineIds = Object.keys(specs) as EngineId[];
export const engineId = v.picklist(engineIds);
export const legacyEngine: EngineId = 'claude-code';
export function selected(turn: { engine?: EngineId }) { return turn.engine ?? legacyEngine; }

export function validPlaceholder(engine: EngineId, value: string) {
  const { prefix } = specs[engine];
  return value.startsWith(prefix) && /^[a-f0-9]{32}$/.test(value.slice(prefix.length));
}

export { parseEngineRoutes as companionRoutes } from './engine-routes.ts';
