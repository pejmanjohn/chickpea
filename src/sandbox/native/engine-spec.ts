import * as v from 'valibot';
import type { codecs } from './engine-telemetry.ts';

// Data only. This table is also used during synchronous admission and by the
// image verifier. Executable projections are isolated by runtime.
const ROOT = '/opt/chickpea/engine';
export const CLAUDE_VERSION = '2.1.345';
export const CODEX_VERSION = '0.179.0';
// The app-server uses its bundled model table even when the installation
// catalog has an older window or no entry. Recheck both limits on a pin bump.
export function codexCompactionLimit(model: string) {
  const large = model === 'openai/gpt-6.1-sol' || model === 'openai/gpt-6.1-terra' || model === 'openai/gpt-6.2-sol';
  return (large ? 500_000 : 272_000) * 0.9;
}
// The pinned app-server's offline default model and the engine's turn/start effort.
export const CODEX_DEFAULT_TURN = { model: 'gpt-6.3-astra', reasoning_effort: 'medium' } as const;
export const CODEX_BINARY = ROOT + '/codex/bin/codex';
export const CLAUDE_BINARY = ROOT + '/claude/claude';

export interface EngineSpec {
  pattern: RegExp;
  lane: string;
  provider: string;
  api: string;
  reserved: RegExp;
  prefix: string;
  placeholder: string;
  binary: string;
  version: string;
  fixedTools: boolean;
  pictures: false | 'standard' | 'extended';
  /** The advertised order is part of the existing header. */
  followUpOrder?: number;
  modelList: boolean;
  failureTelemetry: keyof typeof codecs | undefined;
}

export const subscriptionProviders = ['anthropic', 'openai'] as const;
export const expiringSubscription = 'openai';
export const pictureProvider = 'openai';
// GPT-5.5 remains decodable for already frozen standalone turns only.
export function allowedForNewSubscription(model: string) {
  return model !== 'openai/gpt-5.5';
}

export const specs = {
  'claude-code': {
    pattern: /^anthropic\/claude-[a-z0-9]+(?:[.-][a-z0-9]+)*$/, lane: 'anthropic_api_key',
    provider: 'anthropic/', reserved: /^cp_/, api: 'anthropic-messages',
    binary: CLAUDE_BINARY, version: CLAUDE_VERSION,
    placeholder: 'claude-oauth', prefix: 'sk-ant-oat01-cpe-', fixedTools: false,
    pictures: 'standard', followUpOrder: 2, modelList: false, failureTelemetry: 'sdk',
  },
  // Picker-visible slugs in Codex 0.179.0. The installation catalog still
  // decides which subscription models may run. Keep 5.5 for frozen plans.
  codex: {
    pattern: /^openai\/gpt-(?:5\.5|5\.6-(?:sol|terra|luna)|6-(?:astra|sol|luna)|6\.1-(?:terra|sol)|6\.2-(?:sol|astra)|6\.3-astra)$/,
    lane: 'openai_subscription',
    provider: 'openai/', api: 'openai-codex-responses',
    reserved: /^(mcp__|cp_|message_user$|exec_command$|shell_command$)/,
    binary: CODEX_BINARY, version: CODEX_VERSION,
    placeholder: 'codex-chatgpt', prefix: 'cpe-codex-', fixedTools: true,
    pictures: 'extended', followUpOrder: 1, modelList: true, failureTelemetry: 'appServer',
  },
} as const satisfies Record<string, EngineSpec>;

// Each runtime links only its own implementations. Require a complete table
// at compile time without making the daemon import Worker credentials.
export function registerHarnesses<Id extends string, Entries extends Record<Id, object>>(
  table: Record<Id, EngineSpec>, implementations: Entries,
): { [K in Id]: EngineSpec & Entries[K] } {
  const ids = Object.keys(table) as Id[];
  return Object.fromEntries(ids.map(id => [id, { ...implementations[id], ...table[id] }])) as { [K in Id]: EngineSpec & Entries[K] };
}

export type EngineId = keyof typeof specs;
export const engineIds = Object.keys(specs) as EngineId[];
export const engineId = v.picklist(engineIds);

export function engineSpec(id: unknown): EngineSpec | undefined {
  return typeof id === 'string' && Object.hasOwn(specs, id) ? specs[id as EngineId] : undefined;
}

/** Only for decoding old records or messages that carry no engine. */
export function decodeEngine(record?: { engine?: EngineId }): EngineId {
  return record?.engine ?? 'claude-code';
}

/** Preserve the omission in records read by older peers. */
export function encodeEngine(engine: EngineId) {
  return engine === decodeEngine() ? {} : { engine };
}

export function validPlaceholder(engine: EngineId, value: string) {
  const { prefix } = specs[engine];
  return value.startsWith(prefix) && /^[a-f0-9]{32}$/.test(value.slice(prefix.length));
}

const route = v.strictObject({ engine: engineId });
export type EngineRoute = Readonly<v.InferOutput<typeof route>>;
const routes = v.pipe(v.array(route), v.check(list => new Set(list.map(r => r.engine)).size === list.length));

export function parseEngineRoutes(raw: unknown): readonly EngineRoute[] {
  try { return v.parse(routes, typeof raw === 'string' ? JSON.parse(raw) : raw); }
  catch { return []; }
}

export { parseEngineRoutes as companionRoutes };
