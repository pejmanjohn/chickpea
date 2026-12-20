import { companionEnrollment } from '../../config/installation-admission.ts';
import * as v from 'valibot';
import { loadWorkerCredentialKeyring } from '../../slack/worker-credential-keyring.ts';
import { CLAUDE_CREDENTIAL_PREFIX, engineKeyring } from '../../config/engine-credential.ts';
import { codexMemberRing } from './codex-member.ts';
import { ExpiredCodexCredential, openCodexForOutboundOnly, openEngineCredentialForOutboundOnly } from '../../config/engine-credential-outbound.ts';
import { listSeal, rejectionId } from './engine-rejection.ts';

import { containerRef, EngineTiming, validRefs, type TimingRefs } from './engine-timing.ts';
import { engineUntil } from './engine-config.ts';
import { codexOperatorConfigured, engineId, legacyEngine, specs, validPlaceholder } from './engine-spec.ts';
import type { EngineId } from './engine-driver.ts';
import { codexAuth } from './codex-auth.ts';
import { codexEndpoint, codexPathLabel, decideCodexEgress, codexUsageScanner, type CodexDecision } from './codex-outbound.ts';
import { ENGINE_IMAGE_TYPES, ENGINE_MAX_OUTPUT_TOKENS, MAX_ENGINE_MESSAGES_BYTES } from './practice-worker.ts';
import type { EngineEgressCall, EngineEgressResult, EngineReport } from './engine-contract.ts';

/**
 * The model host, for a native engine's CLI. The container holds a
 * placeholder bearer. A request that names it, fits one of two shapes and is
 * covered by a permit of the container's own grant is rebuilt here and sent
 * with the owner's token: a constant URL, allowlisted headers and the parsed
 * body serialized again. Nothing of the incoming request is passed on as it
 * came, and nothing of an upstream refusal is passed back.
 */

const MODEL_HOST = 'api.anthropic.com';
/** Interception matches a hostname on any scheme, port or path, so the target is never taken from the request. */
const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const BETA_QUERY = '?beta=true';
/** What the pinned CLI 2.1.345 is configured to ask for. A request for more is cut to the catalog limit. */
export { ENGINE_MAX_OUTPUT_TOKENS };
const MAX_HEADER_VALUE_LENGTH = 256;
/** Longer than any message_start or message_delta event. Longer lines are content and are not read. */
const MAX_EVENT_LINE_BYTES = 64 * 1024;

const REFUSED_HEADERS = ['x-api-key', 'cookie', 'proxy-authorization'];
/** With `x-stainless-*`, `anthropic-version` and `anthropic-beta`, every header the pinned CLI sends that means anything upstream. */
const FORWARDED_HEADERS = new Set([
  'accept', 'user-agent', 'x-app', 'x-claude-code-session-id', 'anthropic-dangerous-direct-browser-access',
  'x-claude-1p-request-class', 'x-claude-code-prompt-id', 'x-claude-code-request-class', 'x-claude-code-sandy-plover',
  'x-client-request-id',
]);
const FORWARDED_HEADER_PREFIX = 'x-stainless-';
const ANTHROPIC_VERSION = '2023-06-01';
/**
 * A beta flag changes how the API reads the body, so one outside this set refuses the request. Anthropic's own
 * request filter passes each of these. `tool-provenance` is undocumented and is here on that filter's word alone.
 */
const ANTHROPIC_BETAS = new Set([
  'claude-code-20250219', 'oauth-2025-04-20', 'interleaved-thinking-2025-05-14', 'context-management-2025-06-27',
  'thinking-token-count-2026-05-13', 'effort-2025-11-24', 'thinking-display-updates-2026-08-18', 'extended-cache-ttl-2025-04-11',
  'cache-diagnosis-2026-04-07', 'mid-conversation-system-clear-at-2026-08-21', 'thinking-binding-controls-2026-08-01',
  'per-turn-control-2026-07-01', 'mid-conversation-tool-changes-2026-07-01', 'tool-provenance-2026-10-26',
]);
/** Left out and not refused, as Anthropic's filter does. The API refuses a `cache_control.scope` without it, so the body check deletes each one. */
const DROPPED_BETA_PREFIX = 'prompt-caching-scope';
const RESPONSE_HEADERS = ['content-type', 'request-id'];
/** How Anthropic counted the request, in response headers it sets. A logged value is one short word or number. */
const LIMIT_HEADER_PREFIX = 'anthropic-ratelimit-unified-';
const LIMIT_FIELDS = [
  'status', 'representative-claim', 'fallback', 'overage-status', 'overage-in-use', 'overage-disabled-reason',
  '5h-utilization', '7d-utilization',
] as const;
const LIMIT_VALUE = /^[A-Za-z0-9_.-]{1,40}$/;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
/** The two refusals that mean the plan token was not taken as Claude Code's own use. The message is matched and never logged. */
const PLAN_REFUSALS = [
  ['third_party_usage', /^Third-party apps now draw from your extra usage/],
  ['not_claude_code', /only authorized for use with Claude Code/],
] as const;

/** Which check refused a request's content. The log line carries one of these words and nothing the container chose. */
type Refusal =
  | 'header_version' | 'header_beta'
  | 'body_size' | 'body_syntax' | 'body_depth' | 'body_shape' | 'body_field' | 'body_type' | 'body_text';

const NOT_FOUND_BODY = '{"type":"error","error":{"type":"not_found_error","message":"Not found."}}';
const UPSTREAM_ERROR_BODY = '{"type":"error","error":{"type":"api_error","message":"The model request failed."}}';

export type EngineEgressDecision =
  | { kind: 'messages'; placeholder: string; beta: boolean }
  | { kind: 'local'; placeholder: string }
  | { kind: 'deny' };

const DENY: EngineEgressDecision = { kind: 'deny' };

export function decideEngineEgress(input: { method: string; url: string; headers: Headers }): EngineEgressDecision {
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    return DENY;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') return DENY;
  // The platform matches the host lower-cased and without trailing dots, so both spellings arrive here.
  if (url.hostname.replace(/\.+$/, '') !== MODEL_HOST) return DENY;
  if (REFUSED_HEADERS.some((name) => input.headers.has(name))) return DENY;
  const placeholder = /^Bearer (\S+)$/.exec(input.headers.get('authorization') ?? '')?.[1];
  if (!placeholder || !validPlaceholder(legacyEngine, placeholder)) return DENY;
  if (input.method === 'POST' && url.pathname === '/v1/messages' && (url.search === '' || url.search === BETA_QUERY)) {
    return { kind: 'messages', placeholder, beta: url.search === BETA_QUERY };
  }
  // The CLI's policy and settings reads, answered here so they never carry the token.
  if (input.method === 'GET' && url.pathname.startsWith('/api/')) return { kind: 'local', placeholder };
  return DENY;
}

/** The headers passed upstream, without the bearer, or why the request is refused. */
function forwardedHeaders(headers: Headers): Headers | Refusal {
  const version = headers.get('anthropic-version');
  if (version !== null && version !== ANTHROPIC_VERSION) return 'header_version';
  const betas = (headers.get('anthropic-beta') ?? '').split(',').map((value) => value.trim())
    .filter((value) => value !== '' && !value.startsWith(DROPPED_BETA_PREFIX));
  if (betas.some((value) => !ANTHROPIC_BETAS.has(value))) return 'header_beta';
  const forwarded = new Headers({ 'content-type': 'application/json' });
  if (version) forwarded.set('anthropic-version', version);
  if (!betas.includes('oauth-2025-04-20')) betas.push('oauth-2025-04-20');
  forwarded.set('anthropic-beta', betas.join(','));
  for (const [name, value] of headers) {
    if ((FORWARDED_HEADERS.has(name) || name.startsWith(FORWARDED_HEADER_PREFIX)) && value.length <= MAX_HEADER_VALUE_LENGTH) {
      forwarded.set(name, value);
    }
  }
  return forwarded;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * What a Messages body may ask for: the model's answer, and nothing that runs or fetches on Anthropic's side
 * with the owner's account. The tables and `policyRefusal` port `checked`, `_check` and `_check_part` of the
 * request filter in Anthropic's claude-security plugin, the reference. Where a line differs from it, the line
 * is stricter and says so.
 */

/** The fields of the body itself. */
const BODY_FIELDS = new Set([
  'cache_control', 'compaction', 'context_management', 'diagnostics', 'inference_geo', 'max_tokens', 'messages', 'metadata',
  'model', 'output_config', 'output_format', 'safeguards', 'service_tier', 'speed', 'stop_sequences', 'stream', 'system',
  'temperature', 'thinking', 'tool_choice', 'tools', 'top_k', 'top_p',
  // Stricter than the reference: no `anthropic_beta` or `anthropic_version`, which this handler takes from headers only.
  // Stricter than the reference: no `fallbacks`, whose entries name models and output caps that the permit and the cap do not cover.
]);
/** Fields that name something outside the request. Below the body's own fields they pass only inside the caller's own JSON. */
const NEVER_FIELDS = new Set(['container', 'file_id', 'mcp_servers', 'uri', 'url']);
/** Fields that hold prose, where an address is content and not something to fetch. */
const TEXT_FIELDS = new Set([
  'cited_text', 'content', 'context', 'data', 'description', 'document_title', 'signature', 'stop_sequences', 'system', 'text',
  'thinking', 'title',
]);
/** Where the caller's own JSON sits, as `place type field`: a schema or a tool's input. The field and text rules stop there. */
const OWN_JSON = new Set([
  '.messages.content tool_use input',
  '.output_config.format json_schema schema',
  '.output_format json_schema schema',
  '.safeguards dangerous_tool_use classifier_context',
  '.tools custom input_schema',
]);
const LONGEST_OWN_JSON_PLACE = Math.max(...Array.from(OWN_JSON, (entry) => entry.indexOf(' ')));
const NAME = /^[a-z0-9_]{1,80}$/;
/** Type names that reach out: a URL, a file, MCP, a container, a server tool, or any dated name but three context edits. */
const REACHING_TYPE = /^(?:url|file|mcp.*|.*container.*|server_tool.*|(?!(?:clear_tool_uses|clear_thinking|compact)_\d{8}$).*_\d{8})$/;
/** The only types an object in these fields may have. */
const FIELD_TYPES = new Map([
  ['definition', new Set(['custom'])],
  // Stricter than the reference: no `tool_definition`, and so no definition's schema in OWN_JSON. A tool change names its tool.
  ['tool', new Set(['tool_reference'])],
  ['tools', new Set(['custom'])],
]);
/** Fields that hold tools. An object without a `type` is `custom` there and `none` elsewhere, and text there is refused. */
const TOOL_FIELDS = new Set(['definition', 'tool', 'tools']);
/** Deeper than any request the CLI builds, and far short of the nesting at which JSON.stringify runs out of stack. */
const MAX_BODY_DEPTH = 128;

type List = 'messages' | 'user' | 'result';

/**
 * A nested list keeps its policy field name but cannot inherit an image position.
 * Client JSON has no policy place. Only depth and finite numbers matter there.
 */
function policyRefusal(value: unknown, place: string | undefined, depth = 0, list?: List): Refusal | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? undefined : 'body_syntax';
  if (typeof value === 'object' && value !== null && depth === MAX_BODY_DEPTH) return 'body_depth';
  if (place === undefined) {
    if (typeof value === 'object' && value !== null) {
      for (const inner of Object.values(value)) {
        const refusal = policyRefusal(inner, undefined, depth + 1);
        if (refusal) return refusal;
      }
    }
    return undefined;
  }
  const field = place.slice(place.lastIndexOf('.') + 1);
  if (typeof value === 'string') {
    const address = value.includes('://') || value.startsWith('//');
    return TOOL_FIELDS.has(field) || (address && !TEXT_FIELDS.has(field)) ? 'body_text' : undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const refusal = policyRefusal(item, place, depth + 1, Array.isArray(item) ? undefined : list);
      if (refusal) return refusal;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;

  // Own properties only: a `type` that is present and null is refused, and nothing is read from a prototype.
  const kind = Object.hasOwn(value, 'type') ? value.type : TOOL_FIELDS.has(field) ? 'custom' : 'none';
  if (typeof kind !== 'string' || !NAME.test(kind) || REACHING_TYPE.test(kind)) return 'body_type';
  if (FIELD_TYPES.get(field)?.has(kind) === false) return 'body_type';
  if (kind === 'document') return 'body_type';
  if (kind === 'image') {
    const { source } = value;
    if (list !== 'result' || !isRecord(source) || source.type !== 'base64' || typeof source.data !== 'string' ||
        !ENGINE_IMAGE_TYPES.some(type => type === source.media_type)) return 'body_type';
  }
  // For another caller the API adds a tool of its own that runs code.
  const callers = Object.hasOwn(value, 'allowed_callers') ? value.allowed_callers : ['direct'];
  if (!Array.isArray(callers) || callers.length !== 1 || callers[0] !== 'direct') return 'body_shape';
  for (const [name, inner] of Object.entries(value)) {
    if (!NAME.test(name) || (place === '' ? !BODY_FIELDS.has(name) : NEVER_FIELDS.has(name))) return 'body_field';
    if (name === 'tools' && !Array.isArray(inner)) return 'body_shape';
    let next: List | undefined;
    if (Array.isArray(inner)) {
      if (place === '' && name === 'messages') next = 'messages';
      else if (list === 'messages' && value.role === 'user' && name === 'content') next = 'user';
      else if (list === 'user' && kind === 'tool_result' && name === 'content') next = 'result';
    }
    // Below a place longer than any in OWN_JSON only the last field matters. Cutting the rest keeps a body of long, deep names
    // cheap to check. `*` is in no name, so a cut place is neither the body's own nor one in OWN_JSON.
    const child = (field === 'cache_control' && name === 'scope') || OWN_JSON.has(`${place} ${kind} ${name}`) ? undefined :
      `${place.length > LONGEST_OWN_JSON_PLACE ? '*' : place}.${name}`;
    const refusal = policyRefusal(inner, child, depth + 1, next);
    if (refusal) return refusal;
    if (name === 'source' && kind !== 'image') return 'body_type';
  }
  if (field === 'cache_control') delete value.scope;
  return undefined;
}

/**
 * The model the body names and the body to send, or why the request is refused. The body is the parsed value
 * serialized again, so the API reads exactly what was checked: of a repeated key only the value the parser kept.
 */
function checkedMessagesBody(bytes: Uint8Array, bound: Arrival['claude']): { model: string; body: string } | Refusal {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return 'body_syntax';
  }
  if (!isRecord(parsed)) return 'body_shape';
  const refusal = policyRefusal(parsed, '');
  if (refusal) return refusal;
  const { stream, model, tools, max_tokens: maxTokens } = parsed;
  if (stream !== true || typeof model !== 'string' || model === '') return 'body_shape';
  // Stricter than the reference, which lets a null or a list stand where a tool goes.
  if (Array.isArray(tools) && !tools.every(isRecord)) return 'body_shape';
  if (typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens < 1) return 'body_shape';
  if (bound) {
    const cap = bound.maxThinkingTokens;
    // With mid-conversation effort markers the top-level value stays fixed for caching.
    // Budget models can ignore those markers, so check their top-level value too.
    let effort = isRecord(parsed.output_config) ? parsed.output_config.effort : undefined;
    if (cap !== undefined && effort !== undefined && effort !== bound.effort) return 'body_shape';
    if (Array.isArray(parsed.messages)) for (const message of parsed.messages) {
      if (isRecord(message) && message.role === 'system' && isRecord(message.output_config) && 'effort' in message.output_config) {
        effort = message.output_config.effort;
      }
    }
    // Only budget-based launches may omit effort. Adaptive and legacy grants
    // require it because the provider default can exceed the saved level.
    if (effort !== bound.effort && (cap === undefined || effort !== undefined)) return 'body_shape';
    if (cap !== undefined && parsed.thinking !== undefined) {
      if (!isRecord(parsed.thinking)) return 'body_shape';
      const { type, budget_tokens: budget } = parsed.thinking;
      // A newer client may select adaptive thinking before the catalog reflects it.
      if (type === 'adaptive') {
        if (effort !== bound.effort) return 'body_shape';
      } else if (type !== 'disabled' && (type !== 'enabled' || typeof budget !== 'number' ||
          !Number.isSafeInteger(budget) || budget < 1 || budget > cap)) return 'body_shape';
    }
  }
  return { model, body: JSON.stringify({ ...parsed, max_tokens: Math.min(maxTokens, bound?.maxOutputTokens ?? ENGINE_MAX_OUTPUT_TOKENS) }) };
}

/** The body's bytes, none for a request without one. Undefined when it is over the cap. */
async function readCapped(body: ReadableStream<Uint8Array> | null, limit = MAX_ENGINE_MESSAGES_BYTES, boundWait = false): Promise<Uint8Array | undefined> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  const timeout = boundWait ? setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 1_000) : undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return undefined;
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        if (boundWait) void reader.cancel().catch(() => {});
        else await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally { clearTimeout(timeout); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

type Usage = EngineReport['usage'];
type UsageReport = Omit<EngineReport, 'seq'>;

const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function usageFrom(raw: unknown, base: Usage): Usage {
  const usage = isRecord(raw) ? raw : {};
  return {
    input: tokens(usage.input_tokens) ?? base.input,
    output: tokens(usage.output_tokens) ?? base.output,
    cacheRead: tokens(usage.cache_read_input_tokens) ?? base.cacheRead,
    cacheWrite: tokens(usage.cache_creation_input_tokens) ?? base.cacheWrite,
  };
}

const NO_BYTES: Uint8Array = new Uint8Array(0);

function join(a: Uint8Array, b: Uint8Array): Uint8Array {
  const joined = new Uint8Array(a.byteLength + b.byteLength);
  joined.set(a);
  joined.set(b, a.byteLength);
  return joined;
}

/**
 * Passes an Anthropic event stream through unchanged and reports its usage:
 * `started` at message_start, `final` at message_delta. The chunk that ends
 * either line is held until its report is stored, so the CLI cannot act on a
 * finished message whose usage was not recorded.
 */
export function usageScanner(
  onReport: (report: UsageReport) => Promise<void>,
  onByte?: () => void,
  onText?: () => void,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  // Copied, because a chunk already passed on may be detached.
  let unfinished = NO_BYTES;
  let skipping = false;
  let message: { responseId: string; usage: Usage } | undefined;

  async function readLine(bytes: Uint8Array) {
    const line = decoder.decode(bytes);
    if (!line.startsWith('data:') ||
      (!/"message_(?:start|delta)"/.test(line) && !(onText && line.includes('"content_block_delta"')))) return;
    let event: unknown;
    try {
      event = JSON.parse(line.slice('data:'.length));
    } catch {
      return;
    }
    if (!isRecord(event)) return;
    if (onText && event.type === 'content_block_delta' && isRecord(event.delta) &&
        event.delta.type === 'text_delta' && typeof event.delta.text === 'string' && event.delta.text) {
      onText();
      onText = undefined;
    }
    if (event.type === 'message_start' && isRecord(event.message) && typeof event.message.id === 'string') {
      message = {
        responseId: event.message.id.slice(0, 128),
        usage: usageFrom(event.message.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      };
      await onReport({ ...message, state: 'started' });
    } else if (event.type === 'message_delta' && message) {
      message = { ...message, usage: usageFrom(event.usage, message.usage) };
      await onReport({ ...message, state: 'final' });
    }
  }

  return new TransformStream({
    async transform(chunk, controller) {
      if (chunk.byteLength) onByte?.();
      let from = 0;
      while (from < chunk.byteLength) {
        const end = chunk.indexOf(10, from);
        const piece = chunk.subarray(from, end === -1 ? chunk.byteLength : end);
        if (unfinished.byteLength + piece.byteLength > MAX_EVENT_LINE_BYTES) skipping = true;
        if (end === -1) {
          unfinished = skipping ? NO_BYTES : join(unfinished, piece);
          break;
        }
        if (!skipping) await readLine(unfinished.byteLength ? join(unfinished, piece) : piece);
        unfinished = NO_BYTES;
        skipping = false;
        from = end + 1;
      }
      controller.enqueue(chunk);
    },
  });
}

interface OutboundEnv {
  [slot: `CHICKPEA_CREDENTIAL_KEY_${string}`]: unknown;
  ENGINE: {
    idFromString(id: string): { toString(): string };
    get(id: { toString(): string }): { engineEgress(call: EngineEgressCall, local?: boolean): Promise<EngineEgressResult> };
  };
  CHICKPEA_TENANCY: string;
  CHICKPEA_ENGINE_UNTIL: string;
  CHICKPEA_ENGINE_MEMBER_KEY_ID?: string;
  NATIVE_ENGINE_CLAUDE_TOKEN?: string;
  CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED?: string;
  NATIVE_ENGINE_CODEX_AUTH?: string;
}

function owner(props: unknown) {
  if (!isRecord(props) || Object.getPrototypeOf(props) !== Object.prototype) return;
  const id: unknown = Object.getOwnPropertyDescriptor(props, 'containerId')?.value;
  const explicit = Object.hasOwn(props, 'engine');
  const scoped = Object.hasOwn(props, 'installationId');
  const installationId: unknown = scoped ? Object.getOwnPropertyDescriptor(props, 'installationId')?.value : undefined;
  if (scoped && (!explicit || typeof installationId !== 'string' || !installationId)) return;
  if (Reflect.ownKeys(props).length !== (scoped ? 3 : explicit ? 2 : 1)) return;
  const engine: unknown = explicit ? Object.getOwnPropertyDescriptor(props, 'engine')?.value : legacyEngine;
  if (typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) && v.is(engineId, engine)) return {
    containerId: id, engine, ...(typeof installationId === 'string' ? { installationId } : {}),
  };
}

type Counted = Partial<Record<typeof LIMIT_FIELDS[number], string>>;
type RefusalClass = {
  errorType?: string;
  planRefusal?: typeof PLAN_REFUSALS[number][0];
  errorCode?: string;
  errorParam?: string;
};

function countedAs(headers: Headers): Counted | undefined {
  const counted: Counted = {};
  for (const field of LIMIT_FIELDS) {
    const value = headers.get(LIMIT_HEADER_PREFIX + field);
    if (value !== null && LIMIT_VALUE.test(value)) counted[field] = value;
  }
  return Object.keys(counted).length ? counted : undefined;
}

/** The class of an upstream refusal: its error type and whether it is one of the plan refusals. Never its text. */
async function refusalClass(body: ReadableStream<Uint8Array> | null, anthropic: boolean, member401: boolean): Promise<RefusalClass> {
  try {
    const bytes = await readCapped(body, MAX_ERROR_BODY_BYTES, member401);
    const parsed: unknown = bytes ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
    const error = isRecord(parsed) ? parsed.error : undefined;
    if (!isRecord(error)) return {};
    const { type, message } = error;
    const kind = typeof type === 'string' && /^[a-z_]{1,40}$/.test(type) ? { errorType: type } : {};
    if (!anthropic) {
      const { codexErrorFields } = await import('./codex-refusal.ts');
      return { ...kind, ...codexErrorFields(error) };
    }
    const planRefusal = typeof message === 'string' ? PLAN_REFUSALS.find(([, text]) => text.test(message))?.[0] : undefined;
    return {
      ...kind,
      ...(planRefusal ? { planRefusal } : {}),
    };
  } catch {
    return {};
  }
}

type CodexRefusal = Extract<CodexDecision, { kind: 'deny' }>['reason'];
type Outcome = { response: Response; seq?: number; requestId?: string; limits?: Counted } & RefusalClass & (
  | { decision: 'models'; models: string[] }
  | { decision: 'forwarded' | 'upstream_refused' | 'local' }
  | { decision: 'denied_request' | 'denied_grant' | 'failed'; reason?: CodexRefusal }
  | { decision: 'denied_content'; reason: Refusal }
);

const denied = (decision: 'denied_request' | 'denied_grant' | 'failed', reason?: CodexRefusal): Outcome => ({
  response: new Response('Origin is disallowed', { status: 520 }), decision, ...(reason ? { reason } : {}),
});
const refused = (reason: Refusal): Outcome => ({ response: new Response('Origin is disallowed', { status: 520 }), decision: 'denied_content', reason });

function json(status: number, body: string, retryAfter?: string | null): Response {
  return new Response(body, {
    status, headers: { 'content-type': 'application/json', ...(retryAfter ? { 'retry-after': retryAfter } : {}) },
  });
}

class OutboundTiming extends EngineTiming {
  refs: TimingRefs | undefined;

  end() {
    if (this.refs) this.flush('outbound', this.refs);
  }
}

type Arrival = Extract<EngineEgressResult, { allow: true }>;
type ModelList = Extract<CodexDecision, { kind: 'models' }>;
type Forward = { model: string; send(env: OutboundEnv, deps: EngineOutboundDeps, member?: Arrival['member']): Promise<Response> };
interface Policy {
  identify(request: Request): { placeholder: string; local: boolean; headers?: Headers; beta?: boolean } | Outcome | undefined;
  validate(request: Request, arrival: Arrival, placeholder: string, timing: OutboundTiming, prepared: { headers?: Headers; beta?: boolean }): Promise<Forward | Outcome | ModelList>;
  scan: typeof usageScanner;
  anthropicHeaders: boolean;
}

const policies: Record<typeof specs[EngineId]['policy'], Policy> = {
  messages: {
    anthropicHeaders: true,
    identify(request) {
      const decision = decideEngineEgress(request);
      if (decision.kind === 'deny') return;
      if (decision.kind === 'local') return { placeholder: decision.placeholder, local: true };
      const headers = forwardedHeaders(request.headers);
      if (typeof headers === 'string') return refused(headers);
      return { placeholder: decision.placeholder, local: false, headers, beta: decision.beta };
    },
    async validate(request, arrival, _placeholder, timing, { headers, beta }) {
      if (!headers) return localReply(arrival.seq);
      const bytes = await timing.measure('provider', 'body_read', () => readCapped(request.body), value => !value);
      if (!bytes) return refused('body_size');
      const checked = checkedMessagesBody(bytes, arrival.claude);
      if (typeof checked === 'string') return refused(checked);
      return { model: checked.model, async send(env, deps, member) {
        // Remove the operator path once the member path is proven on a lane.
        if (member && 'expiresAt' in member) throw new Error('Invalid credential.');
        const token = member ? (await openEngineCredentialForOutboundOnly(engineKeyring(loadWorkerCredentialKeyring(env), env),
          member.scope, { ...member, key: CLAUDE_CREDENTIAL_PREFIX + member.scope.membershipId })).revealPlaintextForAuthorizationHeader()
          : env.NATIVE_ENGINE_CLAUDE_TOKEN;
        if (typeof token !== 'string' || !token.trim()) throw new Error('Missing credential.');
        headers.set('authorization', `Bearer ${token}`);
        return deps.fetch(beta ? MESSAGES_URL + BETA_QUERY : MESSAGES_URL, {
          method: 'POST', headers, body: checked.body, redirect: 'manual', signal: request.signal,
        });
      } };
    },
    scan: usageScanner,
  },
  responses: {
    anthropicHeaders: false,
    identify(request) {
      if (!codexEndpoint(request)) return;
      const placeholder = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
      if (placeholder && validPlaceholder('codex', placeholder)) return { placeholder, local: request.method === 'GET' };
    },
    async validate(request, arrival, placeholder, timing) {
      const { binding } = arrival;
      if (!binding && request.method !== 'GET') return denied('denied_grant');
      const decision = await timing.measure('provider', 'body_read', () => decideCodexEgress(request, {
        placeholder, model: arrival.seq && binding ? binding.model : '', effort: binding?.effort ?? '', tools: binding?.digest ?? [],
      }), result => result.kind === 'deny');
      if (decision.kind === 'local') return localReply(arrival.seq);
      if (decision.kind === 'deny') return denied('denied_request', decision.reason);
      if (decision.kind === 'models') return decision;
      return { model: decision.model, async send(env, deps, member) {
        checkCodexWindow(env, request.signal, member);
        const credential = await codexCredential(env, member);
        const rebuilt = decision.rebuild(credential);
        checkCodexWindow(env, rebuilt.signal, member);
        return deps.fetch(rebuilt);
      } };
    },
    scan(report, onByte, onText) {
      let responseId = '';
      return codexUsageScanner(async value => {
        if (value.state !== 'unknown') responseId = value.responseId;
        await report(value.state === 'final' ? value : { state: value.state, responseId,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
      }, onByte, onText);
    },
  },
};

function localReply(seq: number): Outcome {
  return { response: json(404, NOT_FOUND_BODY), decision: 'local', seq };
}

async function codexCredential(env: OutboundEnv, member?: Arrival['member']) {
  if (member) {
    if (!('expiresAt' in member) || member.scope.engine !== 'codex') throw new Error('Invalid credential.');
    return openCodexForOutboundOnly(codexMemberRing(env), member);
  }
  if (!codexOperatorConfigured(env)) throw new Error('Invalid arrangement.');
  const credential = codexAuth(env.NATIVE_ENGINE_CODEX_AUTH);
  if (!credential) throw new Error('Invalid credential.');
  return credential;
}

function checkCodexWindow(env: OutboundEnv, signal: AbortSignal, member?: Arrival['member']) {
  const now = Date.now();
  if (member && 'expiresAt' in member && now >= member.expiresAt) throw new ExpiredCodexCredential();
  if (signal.aborted || now >= engineUntil(env.CHICKPEA_ENGINE_UNTIL) ||
      member && (now < member.authorizedAt - 1000 || now >= member.authorizedAt + 15000)) throw new Error('Grant ended.');
}

function matchesCodexMember(check: Arrival, result: Arrival) {
  const member = result.member;
  return check.requiresMember === true && !check.member && !check.codexOperator && !result.codexOperator &&
    !result.requiresMember && member?.scope.engine === 'codex' && 'expiresAt' in member &&
    check.seq === result.seq && member.scope.installationId === check.deploymentId &&
    member.scope.membershipId === check.ownerMembershipId;
}

// The one catalog reservation never creates a spend or usage report.
async function codexModels(
  decision: ModelList, env: OutboundEnv, deps: EngineOutboundDeps, { seq, member }: Arrival, reject: () => Promise<void>,
): Promise<Outcome> {
  const credential = await codexCredential(env, member);
  const rebuilt = decision.rebuild(credential);
  checkCodexWindow(env, rebuilt.signal, member);
  const upstream = await deps.fetch(rebuilt);
  if (upstream.status !== 200) {
    // The CLI can stop after this read without ever making a model request.
    if (member && upstream.status === 401) {
      const parsed = await refusalClass(upstream.body, false, true);
      if (parsed.errorType !== 'usage_limit_reached') await reject();
    } else await upstream.body?.cancel();
    return { decision: 'upstream_refused', response: json(upstream.status >= 400 ? upstream.status : 502, UPSTREAM_ERROR_BODY), seq };
  }
  const bytes = await readCapped(upstream.body, 2 * 1024 * 1024);
  if (!bytes) return denied('failed');
  const { models } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!Array.isArray(models) || models.length > 128 || !models.every(m =>
    typeof m?.slug === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(m.slug))) return denied('failed');
  const body = JSON.stringify({ models });
  if (body.includes(credential.accessToken) || body.includes(credential.accountId)) return denied('failed');
  return { decision: 'models', models: models.map(m => m.slug), response: json(200, body), seq };
}

async function answer(
  request: Request, rawEnv: unknown, target: ReturnType<typeof owner>, deps: EngineOutboundDeps, timing: OutboundTiming,
): Promise<Outcome> {
  const env = rawEnv as OutboundEnv;
  const until = engineUntil(env.CHICKPEA_ENGINE_UNTIL);
  if (!target || Date.now() >= until) return denied('denied_request');
  const { engine, containerId, installationId } = target;
  const enrollment = companionEnrollment(env.CHICKPEA_TENANCY, installationId);
  if (enrollment && !enrollment.routes.some(route => route.engine === engine)) return denied('denied_request');
  const scope = installationId ? { installationId } : {};
  const codex = !enrollment && engine === 'codex';
  const personal = codex && !Object.hasOwn(env, 'CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED') &&
    (Object.hasOwn(env, 'CHICKPEA_CREDENTIAL_KEY_CURRENT_ID') || !Object.hasOwn(env, 'NATIVE_ENGINE_CODEX_AUTH'));
  const operator = codex && !personal;
  const consent = personal ? { acceptsCodexMember: true as const } : operator ? { acceptsCodexOperator: true as const } : {};
  const policy = policies[specs[engine].policy];
  const decision = policy.identify(request);
  if (!decision) return denied('denied_request');
  if ('response' in decision) return decision;
  const { placeholder } = decision;
  const id = env.ENGINE.idFromString(containerId);
  if (id.toString() !== containerId) return denied('denied_request');
  const stub = env.ENGINE.get(id);
  // Engine-specific placeholder prefixes also bind every RPC to the recorded engine.
  const arrival = await timing.measure('provider', 'grant_check',
    () => stub.engineEgress({ op: 'check', placeholder, ...scope, ...consent }, decision.local), result => !result.allow);
  if (arrival.allow && (decision.local || engine === 'codex')) timing.refs = arrival.timing;
  if (!arrival.allow || arrival.installationId !== installationId || (!arrival.seq && !decision.local)) return denied('denied_grant');
  // A standalone spare was intercepted before its first claim. Only a current peer
  // can return the deployment identity, so legacy peers keep the old projection.
  const authority = arrival.deploymentId ? { deploymentId: arrival.deploymentId } : scope;
  const owner = arrival.ownerMembershipId;
  if (enrollment && arrival.seq && (!owner || !enrollment.routes.some(route =>
      route.engine === engine && route.ownerMembershipId === owner))) return denied('denied_grant');
  const checked = await policy.validate(request, arrival, placeholder, timing, decision);
  if ('response' in checked) return checked;
  if ('kind' in checked) {
    if (!arrival.seq || !arrival.binding || request.signal.aborted || Date.now() >= until) return denied('denied_grant');
    if (operator && (arrival.codexOperator !== true || arrival.member || arrival.requiresMember ||
        !codexOperatorConfigured(env))) return denied('denied_grant');
    const reserved = await stub.engineEgress({ op: 'models', placeholder, seq: arrival.seq, ...authority, ...consent });
    if (!reserved.allow) return localReply(arrival.seq);
    if (reserved.installationId !== installationId || reserved.deploymentId !== arrival.deploymentId ||
        reserved.ownerMembershipId !== owner || reserved.seq !== arrival.seq ||
        (personal ? !matchesCodexMember(arrival, reserved) :
          !operator || reserved.codexOperator !== true || reserved.member || reserved.requiresMember)) return denied('denied_grant');
    if (personal && !reserved.listEpoch) return denied('denied_grant');
    const reject = async () => {
      if (!reserved.member || !reserved.listEpoch || !reserved.deploymentId) return;
      const call = { op: 'listRejected' as const, placeholder, deploymentId: reserved.deploymentId, seq: reserved.seq,
        acceptsCodexMember: true as const, epoch: reserved.listEpoch, seal: listSeal(reserved.member) };
      // Retry only the observation. A duplicate or a superseded read is inert.
      try { await stub.engineEgress(call); }
      catch { await env.ENGINE.get(id).engineEgress(call).catch(() => {}); }
    };
    try {
      checkCodexWindow(env, request.signal, reserved.member);
      return await codexModels(checked, env, deps, reserved, reject);
    } catch (error) {
      if (error instanceof ExpiredCodexCredential) await reject();
      throw error;
    }
  }
  const spend = await timing.measure('provider', 'grant_spend',
    () => stub.engineEgress({ op: 'spend', placeholder, ...authority, ...consent, model: checked.model, seq: arrival.seq,
      ...(arrival.requiresMember ? { acceptsMember: true as const } : {}) }), result => !result.allow);
  if (spend.allow) timing.refs = spend.timing ?? timing.refs;
  if (!spend.allow || spend.installationId !== installationId || spend.deploymentId !== arrival.deploymentId ||
      spend.ownerMembershipId !== owner ||
      !!arrival.requiresMember !== !!spend.member || enrollment && engine === 'claude-code' &&
      (spend.member?.scope.installationId !== installationId || spend.member?.scope.membershipId !== owner)) return denied('denied_grant');
  let latest: UsageReport | undefined;
  const storeReport = async (report: UsageReport) => {
    const call = { op: 'report' as const, placeholder, ...authority, report: { ...report, seq: spend.seq } };
    const stored = await timing.measure('provider', 'usage_report', async () => {
      try { return await stub.engineEgress(call); }
      catch (error) {
        if (error && typeof error === 'object' &&
            ('overloaded' in error && error.overloaded || 'name' in error && error.name === 'AbortError')) throw error;
        // Only the observation is replayable. Never repeat spend or the POST.
        return env.ENGINE.get(id).engineEgress(call);
      }
    }, result => !result.allow);
    if (!stored.allow || stored.installationId !== installationId || stored.deploymentId !== arrival.deploymentId ||
        stored.ownerMembershipId !== owner) throw new Error('The grant ended before its usage was stored.');
    latest = report;
  };
  const interrupted = async () => {
    if (policy.anthropicHeaders || (latest && latest.state !== 'started')) return;
    await storeReport({ state: 'unknown', responseId: latest?.responseId ?? '',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  };
  // Count a valid POST before testing this invocation's arrangement. Never read
  // operator auth for a legacy grant, a member, or an ambiguous deployment.
  if (personal && !matchesCodexMember(arrival, spend) || operator && (arrival.codexOperator !== true || spend.codexOperator !== true || arrival.member ||
      spend.requiresMember || spend.member || !codexOperatorConfigured(env))) {
    await interrupted();
    return denied('denied_grant');
  }
  if (Date.now() >= until || request.signal.aborted) {
    await interrupted();
    return denied('denied_grant');
  }
  const rejectedReport = (member: NonNullable<Arrival['member']>) => storeReport({
    state: 'unknown', responseId: '', refusal: { v: 1, kind: 'rejected', id: rejectionId(member) },
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  const upstream = await timing.measure('provider', 'upstream_headers', () => checked.send(env, deps, spend.member), response => !response.ok)
    .catch(async error => {
      if (error instanceof ExpiredCodexCredential && personal && spend.member) await rejectedReport(spend.member);
      else await interrupted();
      throw error;
    });
  if (upstream.ok && !upstream.body) await interrupted();
  const headersAt = timing.now();
  const requestId = !policy.anthropicHeaders ? undefined : /^[\w-]{1,64}$/.exec(upstream.headers.get('request-id') ?? '')?.[0];
  const limits = policy.anthropicHeaders ? countedAs(upstream.headers) : undefined;
  const sent = { seq: spend.seq, ...(requestId ? { requestId } : {}), ...(limits ? { limits } : {}) };

  const { status } = upstream;
  if (status < 200 || status > 299) {
    // An error body can quote the request and names the account, so the CLI gets a fixed one and the log gets its class.
    // A rejected credential must not wait on a possibly stalled error stream.
    const parsed = await refusalClass(upstream.body, policy.anthropicHeaders, status === 401 && !!spend.member);
    const rejected = status === 401 && (personal ? parsed.errorType !== 'usage_limit_reached' :
      parsed.errorType === 'authentication_error' && !parsed.planRefusal) && spend.member;
    // A generic 429 (even with rejected status) need not be a subscription window.
    const exhausted = status === 429 && (policy.anthropicHeaders
      ? parsed.errorType === 'rate_limit_error' && !parsed.planRefusal && limits?.status === 'rejected' &&
        ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'].includes(limits['representative-claim'] ?? '')
      : parsed.errorType === 'usage_limit_reached');
    if (rejected) {
      await rejectedReport(rejected);
    } else if (spend.occurrenceReport === 1 && exhausted) {
      await storeReport({ state: 'unknown', responseId: '', refusal: { v: 1, kind: 'plan_limit' },
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    } else await interrupted();
    const refusal = policy.anthropicHeaders ? parsed : { ...parsed, errorType:
      ['invalid_request_error', 'authentication_error', 'permission_error', 'rate_limit_error', 'server_error']
        .find(type => type === parsed.errorType) ?? 'other' };
    if (status === 401) console.warn(JSON.stringify({ component: 'engine_egress', event: 'engine_token_rejected' }));
    const passable = status >= 300 && status <= 599 && status !== 304 ? status : 502;
    const retryAfter = policy.anthropicHeaders ? upstream.headers.get('retry-after') : null;
    return {
      response: json(passable, UPSTREAM_ERROR_BODY, retryAfter && retryAfter.length <= 64 ? retryAfter : undefined),
      decision: 'upstream_refused', ...sent, ...refusal,
    };
  }

  // Timestamp bytes as they enter the existing scanner, before any usage RPC.
  const first = timing.start('provider', 'first_sse', headersAt);
  const text = timing.start('provider', 'first_answer_delta', headersAt);
  const last = timing.start('provider', 'last_byte', headersAt);
  let lastAt: number | undefined;
  const scanner = policy.scan(storeReport, () => {
    lastAt = timing.now();
    first('ok', undefined, lastAt);
  }, () => text('ok', undefined, lastAt));
  const passed = new Headers();
  if (!policy.anthropicHeaders) passed.set('content-type', 'text/event-stream');
  else for (const name of RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) passed.set(name, value);
  }
  // Observe the same pipe's completion (including cancellation) without a
  // second consumer, buffering, or delaying the return of the response.
  const body = upstream.body;
  if (body) {
    const end = (outcome: 'ok' | 'error') => {
      if (lastAt !== undefined) last(outcome, undefined, lastAt);
      timing.end();
    };
    void body.pipeTo(scanner.writable, policy.anthropicHeaders ? {} : { signal: request.signal }).then(() => end('ok'), async () => {
      try { await interrupted(); } catch { /* Stop also settles pending usage under the grant fence. */ }
      end('error');
    });
  }
  return {
    response: new Response(body ? scanner.readable : null, { status, headers: passed }),
    decision: 'forwarded', ...sent,
  };
}

const LOGGED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** The path without its query, or `other` for one that could carry content into the log. */
function loggedPath(url: string): string {
  const { pathname } = new URL(url);
  return pathname === '/v1/messages' || pathname === '/api/claude_code/policy_limits' ? pathname : codexPathLabel(url);
}

export interface EngineOutboundDeps {
  fetch: typeof fetch;
  now(): number;
}

export function engineOutbound(deps: EngineOutboundDeps) {
  return async (request: Request, rawEnv: unknown, props: unknown) => {
    const began = deps.now();
    const timing = new OutboundTiming();
    let outcome: Outcome;
    let target: ReturnType<typeof owner>;
    try {
      target = owner(props);
      outcome = await answer(request, rawEnv, target, deps, timing);
    } catch {
      outcome = denied('failed');
    }
    if (outcome.decision !== 'forwarded' || !outcome.response.body) timing.end();
    if (target?.engine === 'codex' && (outcome.decision === 'denied_request' ||
        outcome.decision === 'denied_grant' || outcome.decision === 'failed')) {
      const refs = timing.refs;
      try {
        console.warn({
          event: 'chickpea.codex.failure', errorCode: 'codex_egress', reason: outcome.reason ?? outcome.decision,
          path: loggedPath(request.url),
          ...(refs && validRefs(refs) ? { turnRef: refs.turnRef, launchRef: refs.launchRef } : { containerRef: containerRef(target.containerId) }),
        });
      } catch { /* Timing never gates a turn. */ }
    }
    // One line per request, made of fixed words, numbers, Anthropic's own request ID and how Anthropic counted it.
    // Codex refusals may also name a filtered error code and request parameter.
    // It never holds a request header value or a body.
    console.log(JSON.stringify({
      component: 'engine_egress', event: 'request', decision: outcome.decision,
      ...('reason' in outcome ? { reason: outcome.reason } : {}),
      ...(outcome.decision === 'models' ? { models: outcome.models } : {}),
      method: LOGGED_METHODS.has(request.method) ? request.method : 'other', path: loggedPath(request.url),
      status: outcome.response.status, seq: outcome.seq, requestId: outcome.requestId, ms: deps.now() - began,
      limits: outcome.limits, errorType: outcome.errorType, planRefusal: outcome.planRefusal,
      errorCode: outcome.errorCode, errorParam: outcome.errorParam,
    }));
    return outcome.response;
  };
}

export const engineModelOutbound = engineOutbound({
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
});
