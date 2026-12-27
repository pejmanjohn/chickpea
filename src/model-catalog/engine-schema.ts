// Also read directly by source hygiene before dependencies are installed.
import { MODEL_EFFORTS, isModelEffort, type ModelEffort } from '../config/effort-levels.ts';
import type { EngineId } from '../sandbox/native/engine-spec.ts';

export const engineShapes = {
  'claude-code': { provider: 'anthropic/', pattern: /^anthropic\/claude-[a-z0-9]+(?:[.-][a-z0-9]+)*$/ },
  codex: { provider: 'openai/', pattern: /^openai\/gpt-\d+(?:\.\d+)?(?:-[a-z0-9]+)*$/ },
} as const satisfies Record<EngineId, unknown>;

export interface EngineModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  efforts: readonly ModelEffort[];
  thinking?: 'budget';
  legacy?: true;
  minVersion?: string;
  clientWindow?: number;
}

export interface EngineDocument {
  schemaVersion: 1;
  revision: number;
  generatedAt: string;
  engines: Record<EngineId, readonly EngineModel[]>;
}

const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function exact(value: object, keys: string[]) {
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error('Unknown engine catalog field ' + key);
}

function supported(pin: string, minimum: string) {
  const have = pin.split('.').map(Number);
  for (const [i, part] of minimum.split('.').entries()) {
    if (have[i] !== Number(part)) return have[i]! > Number(part);
  }
  return true;
}

function row(engine: EngineId, value: unknown, strict: boolean): EngineModel | undefined {
  if (!object(value)) return;
  if (strict) exact(value, ['id', 'name', 'contextWindow', 'maxTokens', 'efforts', 'thinking', 'legacy', 'minVersion', 'clientWindow']);
  const { id, name, contextWindow, maxTokens, efforts, thinking, legacy, minVersion, clientWindow } = value;
  const { pattern, provider } = engineShapes[engine];
  if (typeof id !== 'string' || id.length > 128 || !pattern.test(provider + id) ||
      typeof name !== 'string' || !name.trim() || name.length > 128 || /[\x00-\x1f\x7f]/.test(name) ||
      !positive(contextWindow) || !positive(maxTokens) || maxTokens > contextWindow ||
      !Array.isArray(efforts) || !efforts.length || !efforts.every(isModelEffort) ||
      efforts.some((e, i) => i > 0 && MODEL_EFFORTS.indexOf(e) <= MODEL_EFFORTS.indexOf(efforts[i - 1]!)) ||
      (thinking !== undefined && (engine !== 'claude-code' || thinking !== 'budget')) ||
      (legacy !== undefined && legacy !== true) ||
      (minVersion !== undefined && (typeof minVersion !== 'string' || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(minVersion))) ||
      (clientWindow !== undefined && (engine !== 'codex' || !positive(clientWindow) || clientWindow <= contextWindow))) return;
  return Object.freeze({ id, name, contextWindow, maxTokens, efforts: Object.freeze([...efforts]),
    ...(thinking && { thinking }), ...(legacy && { legacy }), ...(minVersion && { minVersion }), ...(clientWindow && { clientWindow }) });
}

// Publishers validate even rows meant for a later pin. Readers ignore additions
// they cannot interpret without invalidating the rest of the installation's list.
export function parseEngineDocument(value: unknown, mode: 'publish' | Record<EngineId, { version: string }>): EngineDocument {
  if (!object(value) || value.schemaVersion !== 1 || !positive(value.revision) ||
      typeof value.generatedAt !== 'string' || value.generatedAt.length > 64 ||
      !Number.isFinite(Date.parse(value.generatedAt)) || !object(value.engines)) throw new Error('Invalid engine catalog header');
  const strict = mode === 'publish';
  if (strict) {
    exact(value, ['schemaVersion', 'revision', 'generatedAt', 'engines']);
    exact(value.engines, Object.keys(engineShapes));
  }
  const engines = {} as EngineDocument['engines'];
  for (const engine of Object.keys(engineShapes) as EngineId[]) {
    const list = value.engines[engine];
    if (!Array.isArray(list)) throw new Error('Missing engine catalog list for ' + engine);
    const rows: EngineModel[] = [];
    const ids = new Set<string>();
    for (const [index, item] of list.entries()) {
      const model = row(engine, item, strict);
      if (!model || ids.has(model.id)) {
        if (strict) throw new Error(`Invalid or duplicate engine catalog row ${engine}[${index}]`);
        continue;
      }
      if (!strict && model.minVersion && !supported(mode[engine].version, model.minVersion)) continue;
      ids.add(model.id);
      rows.push(model);
    }
    if (!rows.some(model => !model.legacy)) throw new Error('No offered engine catalog model for ' + engine);
    engines[engine] = Object.freeze(rows);
  }
  return Object.freeze({ schemaVersion: 1, revision: value.revision, generatedAt: value.generatedAt, engines: Object.freeze(engines) });
}

export const ENGINE_LIST_MAX_BYTES = 128 * 1024;

export function decodeEngineDocument(bytes: Uint8Array) {
  if (bytes.length > ENGINE_LIST_MAX_BYTES) throw new Error('Engine catalog oversized');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
}

export function checkEnginePublication(bytes: Uint8Array, previous?: Uint8Array) {
  const current = parseEngineDocument(decodeEngineDocument(bytes), 'publish');
  if (!previous || bytes.length === previous.length && previous.every((b, i) => b === bytes[i])) return;
  const before = parseEngineDocument(decodeEngineDocument(previous), 'publish');
  if (current.revision <= before.revision) throw new Error('Raise the engine catalog revision when changing catalog/engines.json');
  for (const engine of Object.keys(engineShapes) as EngineId[]) {
    for (const { id } of before.engines[engine]) {
      if (!current.engines[engine].some(row => row.id === id)) throw new Error('Mark ' + id + ' legacy instead of removing it');
    }
  }
}
