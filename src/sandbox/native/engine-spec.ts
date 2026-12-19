import * as v from 'valibot';
import type { EngineId } from './engine-driver.ts';

// Shared registry data. Keep process imports in the daemon and credentials in egress.
export const specs = {
  'claude-code': {
    provider: 'anthropic/', placeholder: 'claude-oauth', prefix: 'sk-ant-oat01-cpe-', fixedTools: false,
    policy: 'messages', requiredBinding: undefined,
  },
  codex: {
    provider: 'openai/', placeholder: 'codex-chatgpt', prefix: 'cpe-codex-', fixedTools: true,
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

// The companion can support more engines than the main deployment currently routes.
const text = v.pipe(v.string(), v.nonEmpty());
const routes = v.pipe(v.array(v.strictObject({ agentId: text, engine: engineId, ownerMembershipId: text })),
  v.check(list => new Set(list.map(route => route.agentId)).size === list.length));
export function companionRoutes(raw: unknown) {
  try { return v.parse(routes, typeof raw === 'string' ? JSON.parse(raw) : raw); }
  catch { return []; }
}
