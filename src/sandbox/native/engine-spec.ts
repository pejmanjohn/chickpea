import { engineShapes } from '../../model-catalog/engine-shapes.ts';
import * as v from 'valibot';
import type { codecs } from './engine-telemetry.ts';

// Data only. This table is also used during synchronous admission and by the
// image verifier. Executable projections are isolated by runtime.
const ROOT = '/opt/chickpea/engine';
// Generated version literals from cli-pins.json by npm run engines:update.
export const CLAUDE_VERSION = '2.1.345';
export const CODEX_VERSION = '0.180.0';
export function codexCompactionLimit(clientWindow: number) {
  return clientWindow * 0.9;
}
// The pinned app-server's offline default model and the engine's turn/start effort.
export const CODEX_DEFAULT_TURN = { model: 'gpt-6.3-astra', reasoning_effort: 'medium' } as const;
export const CODEX_BINARY = ROOT + '/codex/bin/codex';
export const CLAUDE_BINARY = ROOT + '/claude/claude';

export interface EngineSpec {
  pattern: RegExp;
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
export const specs = {
  'claude-code': {
    ...engineShapes['claude-code'], reserved: /^cp_/, api: 'anthropic-messages',
    binary: CLAUDE_BINARY, version: CLAUDE_VERSION,
    placeholder: 'claude-oauth', prefix: 'sk-ant-oat01-cpe-', fixedTools: false,
    pictures: 'standard', followUpOrder: 2, modelList: false, failureTelemetry: 'sdk',
  },
  codex: {
    ...engineShapes.codex, api: 'openai-codex-responses',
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
