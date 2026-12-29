import { createHash } from 'node:crypto';
import * as v from 'valibot';

import { constantTimeTextEqual } from '../../security/constant-time.ts';
import { engineImage, MAX_RESPONSES_BYTES, MAX_RESPONSES_TEXT_BYTES } from './practice-worker.ts';
import { CODEX_VERSION } from './engine-spec.ts';
import { ENGINE_BLOCKS } from './engine-ending.ts';
import type { EngineReport } from './engine-contract.ts';

const client = CODEX_VERSION.replaceAll('.', '\\.');
export const codexUserAgent = new RegExp(String.raw`^chickpea/${client} \([\w. -]{1,80}; x86_64\) unknown \(chickpea; 1\)$`);
const startupUserAgent = new RegExp(String.raw`^codex_cli_rs/${client} \([\w. -]{1,80}; x86_64\) unknown$`);
const BASE = 'https://chatgpt.com/backend-api/';
const RESPONSES = BASE + 'codex/responses';
const MODELS = BASE + 'codex/models?client_version=' + CODEX_VERSION;
const LITE = 'x-openai-internal-codex-responses-lite';
const STARTUP = new Map([
  [MODELS, 'models'],
  [BASE + 'wham/accounts/check', 'accounts'],
  [BASE + 'wham/settings/user', 'settings'],
]);

// Only the companion's picture operation may use these. Container egress
// remains limited to the model and startup endpoints below.
export function codexPictureUrl(edit: boolean) {
  return BASE + (edit ? 'codex/images/edits' : 'codex/images/generations');
}

const responsesLabel = 'responses';
export const codexPaths = [responsesLabel, ...STARTUP.values()];

export function codexPathLabel(url: string) {
  return url === RESPONSES ? responsesLabel : STARTUP.get(url) ?? 'other';
}

export function codexEndpoint({ method, url }: Request) {
  return method === 'GET' ? STARTUP.has(url) : method === 'POST' && url === RESPONSES;
}
const MAX_EVENT_LENGTH = 2 * 1024 * 1024;
const refused = ['cookie', 'proxy-authorization', 'x-api-key', 'api-key', 'upgrade', 'sec-websocket-key', 'content-encoding'];
// Codex 0.179.0 negotiates these exact response omissions (core/src/client.rs).
const exclusions = {
  'x-codex-exclude': 'tools,usage.attribution',
  'x-codex-exclude-stream-fields': 'delta.sequence_number,reasoning.added.encrypted_content',
};
const uuid = v.pipe(v.string(), v.uuid());
const identifier = v.pipe(v.string(), v.regex(/^[\w-]{1,256}$/));
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const name = v.pipe(v.string(), v.regex(/^[\w-]{1,128}$/));

export interface CodexBinding {
  placeholder: string;
  model: string;
  effort: string;
  tools: readonly { name: string; description: string; inputSchema: object }[] | string;
}

type Credential = { accessToken: string; accountId: string };
export const codexRefusals = ['route', 'headers', 'placeholder', 'body_size', 'body_syntax', 'body_shape', 'tools', 'metadata'] as const;
type Refusal = typeof codexRefusals[number];
export type CodexDecision =
  | { kind: 'deny'; reason: Refusal }
  | { kind: 'local'; placeholder: string; status: 404 }
  | { kind: 'models'; placeholder: string; rebuild(credential: Credential): Request }
  | { kind: 'responses'; placeholder: string; model: string; tools: ReadonlySet<string>; rebuild(credential: Credential): Request };

const samplingRequestId = v.pipe(v.string(), v.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
// Codex 0.180.0 core/src/turn_metadata/sampling_lineage.rs accepts only these
// response IDs. With agents disabled there is no mail, just the previous sample.
const predecessor = v.pipe(v.string(), v.regex(/^resp_(?:[0-9a-f]{32}|[0-9a-f]{48}|[0-9a-f]{50})$/));
const turnMetadata = v.strictObject({
  installation_id: uuid, session_id: uuid, thread_id: uuid, agent_name: v.literal('/root'), turn_id: uuid,
  window_id: v.string(), window_number: v.literal(0), context_window_id: uuid, request_kind: v.literal('turn'),
  history_initialization: v.literal('new'), root_turn_id: uuid, sandbox: v.literal('seccomp'),
  sandbox_mode: v.literal('read-only'), auto_review_enabled: v.literal(false), node_repl_auto_review_required: v.boolean(),
  node_repl_disabled: v.literal(false), turn_started_at_unix_ms: count, analytics_enabled: v.literal(false),
  model: v.pipe(v.string(), v.regex(/^[\w.-]{1,128}$/)), reasoning_effort: identifier,
  sampling_request_id: v.exactOptional(samplingRequestId),
  predecessor_response_ids: v.exactOptional(v.pipe(v.array(predecessor), v.maxLength(1))),
});
const metadata = v.strictObject({
  originator: v.literal('chickpea'), 'x-codex-installation-id': uuid, 'x-codex-window-id': v.string(),
  'x-codex-turn-metadata': v.pipe(v.string(), v.maxLength(4096)), session_id: uuid, thread_id: uuid, turn_id: uuid, root_turn_id: uuid,
});

function validMetadata(meta: v.InferOutput<typeof metadata>, session: string, binding: CodexBinding, lite: boolean) {
  const raw: unknown = JSON.parse(meta['x-codex-turn-metadata']);
  if (!bounded(raw)) return false;
  const data = v.safeParse(turnMetadata, raw);
  if (!data.success) return false;
  const m = data.output;
  return (lite || !m.node_repl_auto_review_required) &&
    meta.session_id === session && meta.thread_id === session && meta.turn_id === meta.root_turn_id &&
    m.session_id === session && m.thread_id === session && m.turn_id === meta.turn_id && m.root_turn_id === meta.turn_id &&
    m.installation_id === meta['x-codex-installation-id'] && m.window_id === session + ':0' &&
    meta['x-codex-window-id'] === m.window_id && m.model === binding.model && m.reasoning_effort === binding.effort;
}

const imageUrl = v.pipe(v.string(), v.check(url => {
  const prefix = /^data:(image\/\w+);base64,/.exec(url);
  return !!prefix && v.is(engineImage, { mediaType: prefix[1], bytes: url.slice(prefix[0].length) });
}));

const item = (lite: boolean) => v.variant('type', [
  v.pipe(v.strictObject({
    type: v.literal('message'), id: identifier, role: v.picklist(['developer', 'user', 'assistant']),
    phase: v.exactOptional(v.picklist(['commentary', 'final_answer'])),
    status: v.exactOptional(v.literal('completed')),
    content: v.array(v.variant('type', [
      v.strictObject({ type: v.literal('input_text'), text: v.string() }),
      v.strictObject({ type: v.literal('output_text'), text: v.string(),
        annotations: v.exactOptional(v.strictTuple([])), logprobs: v.exactOptional(v.strictTuple([])) }),
    ])),
  }), v.check(item => !item.status || item.role === 'assistant')),
  // History can contain a function the CLI rejected. Only the catalog binds tools.
  v.strictObject({ type: v.literal('function_call'), id: identifier,
    name: v.pipe(v.string(), v.nonEmpty(), v.maxLength(128)), arguments: v.string(), call_id: identifier,
    status: v.exactOptional(v.literal('completed')), namespace: v.exactOptional(lite ? v.literal('functions') : v.never()) }),
  v.strictObject({
    type: v.literal('function_call_output'), id: identifier, call_id: identifier,
    output: v.union([v.string(), v.strictTuple([
      v.strictObject({ type: v.literal('input_text'), text: v.string() }),
      // Codex 0.179.0 removes the original-detail hint for Responses Lite.
      v.strictObject({ type: v.literal('input_image'), image_url: imageUrl,
        detail: lite ? v.exactOptional(v.never()) : v.literal('original') }),
    ])]),
  }),
  v.strictObject({
    type: v.literal('reasoning'), id: identifier, encrypted_content: v.pipe(v.string(), v.regex(/^[\w+/=-]+$/)),
    // The pin replays absent reasoning content as null on a tool continuation.
    content: v.exactOptional(v.nullable(v.array(v.strictObject({ type: v.literal('reasoning_text'), text: v.string() })))),
    summary: v.array(v.strictObject({ type: v.literal('summary_text'), text: v.string() })),
  }),
]);
const functions = v.array(v.strictObject({
  type: v.literal('function'), name, description: v.string(), strict: v.literal(false), parameters: v.unknown(),
}));
const common = {
  model: v.pipe(v.string(), v.regex(/^[\w.-]{1,128}$/)), stream: v.literal(true), store: v.literal(false),
  tool_choice: v.literal('auto'), include: v.strictTuple([v.literal('reasoning.encrypted_content')]), prompt_cache_key: uuid,
  text: v.strictObject({ verbosity: v.literal('low') }), client_metadata: metadata,
};
const bodyShape = v.strictObject({
  ...common, input: v.pipe(v.array(item(false)), v.nonEmpty()), tools: functions,
  parallel_tool_calls: v.literal(true), reasoning: v.strictObject({ effort: identifier }),
});

// 0.179.0 moves isolated functions into one leading developer item for Responses Lite.
const additionalTools = v.strictObject({
  type: v.literal('additional_tools'), id: identifier, role: v.literal('developer'),
  tools: v.strictTuple([v.strictObject({
    type: v.literal('namespace'), name: v.literal('functions'), description: v.literal(''), tools: functions,
  })]),
});
const liteItem = item(true);
const liteShape = v.strictObject({
  ...common,
  // No additional_tools item is emitted for an empty catalog.
  input: v.union([v.tupleWithRest([additionalTools, liteItem], liteItem), v.pipe(v.array(liteItem), v.nonEmpty())]),
  parallel_tool_calls: v.literal(false), reasoning: v.strictObject({ effort: identifier, context: v.literal('all_turns') }),
});

// One non-ASCII character can widen an entire base64 picture to two bytes per
// character. Keep each validated data URL separate when encoding the request.
function responsesBody(checked: v.InferOutput<typeof bodyShape | typeof liteShape>, placeholder: string) {
  const { input, ...fields } = checked;
  if (!input.some(item => item.type === 'function_call_output' && Array.isArray(item.output))) {
    const body = JSON.stringify(checked);
    return body.includes(placeholder) ? undefined : body;
  }
  const parts = [JSON.stringify(fields).slice(0, -1), ',"input":['];
  for (const item of input) {
    if (parts.length > 2) parts.push(',');
    if (item.type !== 'function_call_output' || !Array.isArray(item.output)) {
      parts.push(JSON.stringify(item));
      continue;
    }
    const { output: [receipt, image], ...call } = item;
    parts.push(JSON.stringify(call).slice(0, -1), ',"output":[', JSON.stringify(receipt), ',',
      JSON.stringify(image), ']}');
  }
  parts.push(']}');
  return parts.some(part => part.includes(placeholder)) ? undefined : new Blob(parts);
}

function bounded(value: unknown, depth = 0, request?: { size: number }): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (!value || typeof value !== 'object') return true;
  if (depth >= 128) return false;
  if (Array.isArray(value)) return value.every(inner => {
    // Only the root input array receives the budget. The strict result tuple
    // below must validate before any of these bytes can be forwarded.
    if (request && inner?.type === 'function_call_output' && Array.isArray(inner.output)) {
      const url = inner.output[1]?.image_url;
      if (typeof url === 'string') request.size -= url.length - url.indexOf(',') - 1;
    }
    return bounded(inner, depth + 1);
  });
  // strictObject uses the in operator on its entries. Reject inherited
  // names too, so none can pass through in the reserialized request.
  return Object.entries(value).every(([key, inner]) => !Object.hasOwn(Object.prototype, key) &&
    bounded(inner, depth + 1, depth === 0 && key === 'input' ? request : undefined));
}

function canonical(value: unknown) {
  return JSON.stringify(value, (_, field: unknown) => field && typeof field === 'object' && !Array.isArray(field)
    ? Object.fromEntries(Object.entries(field).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : field);
}

// Codex 0.179.0 (tools/src/json_schema.rs and json_schema/types.rs) drops
// these constraints and rewrites const in Slack's mounted schemas. Project
// only the trusted catalog. The request must match the wire schema exactly.
// The pin measures normalized UTF-8 JSON per function and stops as soon as
// it fits (tools/src/json_schema/compaction.rs).
const passes = ['normalize', 'descriptions', 'definitions', 'deep', 'compositions'] as const;
type Pass = typeof passes[number];
const composition = ['anyOf', 'oneOf', 'allOf'];
const complex = [...composition, 'items', 'properties', 'additionalProperties', '$ref'];
const omitted = new Set(['minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'maxItems', 'format', 'propertyNames']);

function wireSchema(value: unknown) {
  let schema = value;
  for (const pass of passes) {
    schema = project(schema, pass, 0);
    if (Buffer.byteLength(JSON.stringify(schema)) <= 5_000) break;
  }
  return schema;
}

function project(value: unknown, pass: Pass, depth: number): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(child => project(child, pass, depth));
  const schema = { ...value } as Record<string, unknown>;
  if (pass === 'deep' && depth >= 3 && complex.some(key => Object.hasOwn(schema, key))) return {};
  if (pass === 'compositions' && composition.some(key => Object.hasOwn(schema, key))) return {};
  if (pass === 'definitions') {
    if (typeof schema.$ref === 'string' && /^#\/(?:\$defs|definitions)\//.test(schema.$ref)) return {};
    if (!depth) {
      delete schema.$defs;
      delete schema.definitions;
    }
  }
  if (pass === 'descriptions') delete schema.description;
  if (pass === 'normalize') {
    for (const key of omitted) delete schema[key];
    if (Object.hasOwn(schema, 'const')) {
      schema.enum = [schema.const];
      delete schema.const;
      schema.type ??= 'string';
    }
    if (schema.type === 'object') schema.properties ??= {};
    if (schema.type === 'array') schema.items ??= { type: 'string' };
  }
  const child = (field: unknown) => project(field, pass, depth + 1);
  for (const [key, field] of Object.entries(schema)) {
    if ((key === 'properties' || key === '$defs' || key === 'definitions') && field && typeof field === 'object') {
      schema[key] = Object.fromEntries(Object.entries(field).map(([name, value]) => [name, child(value)]));
    } else if (key === 'items' || key === 'additionalProperties' || composition.includes(key)) {
      schema[key] = child(field);
    }
  }
  return schema;
}

type Catalog = readonly { name: string; description: string; inputSchema: unknown }[];

// Persist only a digest, never the projected schemas or descriptions.
export function catalogDigest(tools: Catalog) {
  return wireDigest(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema: wireSchema(inputSchema) })));
}

function wireDigest(tools: Catalog) {
  const sorted = [...tools].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return createHash('sha256').update(canonical(sorted)).digest('hex');
}

function matchesTools(tools: v.InferOutput<typeof bodyShape>['tools'], binding: CodexBinding) {
  if (typeof binding.tools === 'string') {
    return wireDigest(tools.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters }))) === binding.tools;
  }
  const expected = new Map(binding.tools.map(tool => [tool.name, tool]));
  if (expected.size !== binding.tools.length || expected.size !== tools.length) return false;
  return tools.every(tool => {
    const bound = expected.get(tool.name);
    return bound && expected.delete(tool.name) && tool.description === bound.description &&
      canonical(tool.parameters) === canonical(wireSchema(bound.inputSchema));
  });
}

async function readBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return { text: body + decoder.decode(), size };
    size += value.byteLength;
    if (size > MAX_RESPONSES_BYTES) {
      void reader.cancel().catch(() => {});
      return;
    }
    body += decoder.decode(value, { stream: true });
  }
}

/** The dispatcher must check the launch for local reads and spend one fresh
 * permit for each responses decision before obtaining a credential. */
export async function decideCodexEgress(request: Request, binding: CodexBinding): Promise<CodexDecision> {
  const { method, headers, signal } = request;
  const { placeholder, model, effort } = binding;
  if (refused.some(key => headers.has(key)) || /\bupgrade\b/i.test(headers.get('connection') ?? '')) {
    return { kind: 'deny', reason: 'headers' };
  }
  if (!/^cpe-codex-[a-f0-9]{32}$/.test(placeholder) ||
      !constantTimeTextEqual(headers.get('authorization') ?? '', 'Bearer ' + placeholder) ||
      headers.get('chatgpt-account-id') !== 'synthetic-account') return { kind: 'deny', reason: 'placeholder' };
  if (!codexEndpoint(request)) return { kind: 'deny', reason: 'route' };
  if (method === 'GET' && (request.url !== MODELS || !model)) return { kind: 'local', placeholder, status: 404 };
  const agent = headers.get('user-agent');
  if (method === 'GET') {
    if (request.body || (headers.get('content-length') ?? '0') !== '0') return { kind: 'deny', reason: 'headers' };
    // The app-server refresh worker can start before initialize and reach us after permit.
    if (headers.get('originator') === 'codex_cli_rs' && headers.get('accept') === '*/*' &&
        !headers.has('if-none-match') && agent && !agent.includes(placeholder) &&
        startupUserAgent.test(agent)) {
      return { kind: 'local', placeholder, status: 404 };
    }
  }
  if (headers.get('originator') !== 'chickpea' || !agent ||
      !codexUserAgent.test(agent) ||
      agent.includes(placeholder)) return { kind: 'deny', reason: 'headers' };
  if (method === 'GET') {
    return { kind: 'models', placeholder, rebuild({ accessToken, accountId }) {
      return new Request(MODELS, {
        method: 'GET', redirect: 'manual', signal,
        headers: { accept: 'application/json', originator: 'chickpea', 'user-agent': agent,
          authorization: 'Bearer ' + accessToken, 'chatgpt-account-id': accountId },
      });
    } };
  }
  if (headers.get('content-type') !== 'application/json' || headers.get('accept') !== 'text/event-stream') {
    return { kind: 'deny', reason: 'headers' };
  }
  try {
    const raw = await readBody(request);
    if (raw === undefined) return { kind: 'deny', reason: 'body_size' };
    let parsed: unknown;
    try { parsed = JSON.parse(raw.text); }
    catch { return { kind: 'deny', reason: raw.size > MAX_RESPONSES_TEXT_BYTES ? 'body_size' : 'body_syntax' }; }
    if (!bounded(parsed, 0, raw)) return { kind: 'deny', reason: 'body_syntax' };
    if (raw.size > MAX_RESPONSES_TEXT_BYTES) return { kind: 'deny', reason: 'body_size' };
    const lite = headers.get(LITE) === 'true';
    const checked = v.safeParse(lite ? liteShape : bodyShape, parsed, { abortEarly: true });
    if (!checked.success || checked.output.model !== model || checked.output.reasoning.effort !== effort) {
      return { kind: 'deny', reason: 'body_shape' };
    }
    const { client_metadata, prompt_cache_key } = checked.output;
    const first = checked.output.input[0];
    const tools = 'tools' in checked.output ? checked.output.tools :
      first?.type === 'additional_tools' ? first.tools[0].tools : [];
    if (!matchesTools(tools, binding)) return { kind: 'deny', reason: 'tools' };
    if (!validMetadata(client_metadata, prompt_cache_key, binding, lite)) return { kind: 'deny', reason: 'metadata' };
    const body = responsesBody(checked.output, placeholder);
    if (!body) return { kind: 'deny', reason: 'placeholder' };
    const optional: Record<string, string> = {};
    if (lite) optional[LITE] = 'true';
    // ChatGPT uses session-id for cache affinity. This driver starts a fresh UUIDv7 thread.
    if (headers.get('session-id') === prompt_cache_key &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(prompt_cache_key)) {
      optional['session-id'] = prompt_cache_key;
    }
    for (const [key, value] of Object.entries(exclusions)) {
      if (headers.get(key) === value) optional[key] = value;
    }
    return {
      kind: 'responses', placeholder, model, tools: new Set(tools.map(tool => tool.name)),
      rebuild({ accessToken, accountId }) {
        if (!/^\S+$/.test(accessToken) || !/^[\w-]+$/.test(accountId)) throw new Error('Invalid Codex credential.');
        return new Request(RESPONSES, {
          method: 'POST', redirect: 'manual', signal, body,
          headers: {
            ...optional, accept: 'text/event-stream', 'content-type': 'application/json', originator: 'chickpea', 'user-agent': agent,
            authorization: 'Bearer ' + accessToken, 'chatgpt-account-id': accountId,
          },
        });
      },
    };
  } catch { return { kind: 'deny', reason: 'body_syntax' }; }
}

export type CodexUsage = { state: 'unknown' } | { state: 'started'; responseId: string } |
  { state: 'final'; responseId: string; usage: EngineReport['usage']; ending: NonNullable<EngineReport['ending']> };
const completion = v.object({
  type: v.picklist(['response.completed', 'response.incomplete']),
  response: v.object({
    id: v.pipe(v.string(), v.regex(/^[\w-]{1,128}$/)), status: v.picklist(['completed', 'incomplete']),
    usage: v.object({
      input_tokens: count, input_tokens_details: v.object({ cached_tokens: count }), output_tokens: count, total_tokens: count,
    }),
  }),
});

function usage(data: string, blocks: Set<typeof ENGINE_BLOCKS[number]>, tools?: ReadonlySet<string>, onText?: () => void): CodexUsage | undefined {
  let event: unknown;
  try { event = JSON.parse(data); } catch { return; }
  const kind = v.safeParse(v.object({ type: v.string() }), event);
  if (!kind.success) return;
  if (kind.output.type === 'response.output_text.delta' && !blocks.has('text') &&
      v.is(v.object({ delta: v.pipe(v.string(), v.nonEmpty()) }), event)) {
    blocks.add('text');
    onText?.();
  }
  if (kind.output.type === 'response.output_item.done') {
    const call = v.safeParse(v.object({ item: v.object({ type: v.literal('function_call'), name: v.string() }) }), event);
    if (call.success) blocks.add(tools?.has(call.output.item.name) ? 'tool' : 'unknown_tool');
    return;
  }
  if (kind.output.type === 'response.created') {
    const created = v.safeParse(v.object({ response: v.object({ id: name }) }), event);
    if (created.success) return { state: 'started', responseId: created.output.response.id };
    return;
  }
  if (kind.output.type === 'response.failed' || kind.output.type === 'error') return { state: 'unknown' };
  if (!['response.completed', 'response.incomplete'].includes(kind.output.type)) return;
  const parsed = v.safeParse(completion, event);
  if (!parsed.success || parsed.output.type !== 'response.' + parsed.output.response.status) return { state: 'unknown' };
  const { id: responseId, usage: u } = parsed.output.response;
  const cached = u.input_tokens_details.cached_tokens;
  if (cached > u.input_tokens || u.total_tokens !== u.input_tokens + u.output_tokens) return { state: 'unknown' };
  return { state: 'final', responseId,
    ending: { stop: parsed.output.response.status === 'completed' ? 'end_turn' : 'other', blocks: ENGINE_BLOCKS.filter(block => blocks.has(block)) },
    usage: { input: u.input_tokens - cached, cacheRead: cached, output: u.output_tokens, cacheWrite: 0 } };
}

/** Hold the completing chunk until accounting settles. Bound the entire SSE
 * event, including multiline data, independently of transport chunk sizes. */
export function codexUsageScanner(
  report: (value: CodexUsage) => Promise<void>, onByte?: () => void, onText?: () => void, tools?: ReadonlySet<string>,
): TransformStream<Uint8Array, Uint8Array> {
  const blocks = new Set<typeof ENGINE_BLOCKS[number]>();
  let reported = false;
  let started: string | undefined;
  let skipping = false;
  let line = '';
  let data = '';
  let cr = false;
  const decoder = new TextDecoder();
  async function finish(value: CodexUsage = { state: 'unknown' }) {
    if (reported) return;
    if (value.state !== 'unknown' && started && started !== value.responseId) value = { state: 'unknown' };
    if (value.state === 'started') {
      if (started) return;
      started = value.responseId;
    } else reported = true;
    await report(value);
  }
  const scanner: Transformer<Uint8Array, Uint8Array> & { cancel(): Promise<void> } = {
    async transform(chunk, controller) {
      if (chunk.byteLength) onByte?.();
      if (!reported) {
        const decoded = decoder.decode(chunk, { stream: true });
        let from = 0;
        for (let i = 0; i < decoded.length && !reported; i++) {
          const char = decoded[i];
          if (cr && char === '\n') { cr = false; from = i + 1; continue; }
          cr = char === '\r';
          if (!cr && char !== '\n') continue;
          const piece = decoded.slice(from, i);
          from = i + 1;
          if (!line && !piece) {
            if (!skipping && data) {
              const result = usage(data, blocks, tools, onText);
              if (result) await finish(result);
            }
            skipping = false;
            data = '';
          } else if (!skipping) {
            line += piece;
            if (line.length + data.length > MAX_EVENT_LENGTH) skipping = true;
            else if (line.startsWith('data:')) data += line.slice(5).replace(/^ /, '') + '\n';
          }
          line = '';
        }
        if (!reported && from < decoded.length) {
          line += decoded.slice(from);
          if (line.length + data.length > MAX_EVENT_LENGTH) { skipping = true; line = ' '; }
        }
      }
      controller.enqueue(chunk);
    },
    flush: () => finish(),
    // Stop can fence the grant first. The outbound pipe retries interrupted accounting.
    cancel: () => finish().catch(() => {}),
  };
  return new TransformStream(scanner);
}

// The offline CLI check uses the same schemas to locate a refusal without logging values.
export { bodyShape, liteShape, turnMetadata };
