import { hostedRejectionProof, openTransport } from '../../config/engine-transport-outbound.ts';
import { ENGINE_BLOCKS, engineStop } from './engine-ending.ts';
import type { EngineReport } from './engine-contract.ts';
import { validPlaceholder } from './engine-spec.ts';
import { isRecord, checkWindow, localReply, modelRequest, readCapped, refusalClass, type Arrival, type OutboundPolicy, type Outcome, type UsageReport } from './engine-policy.ts';
import { ENGINE_IMAGE_TYPES, ENGINE_MAX_OUTPUT_TOKENS, MAX_ENGINE_MESSAGES_BYTES } from './practice-worker.ts';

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
  // Compaction sends it. Redeeming a credit also needs `fallback_credit_token`, which the body check still refuses.
  'fallback-credit-2026-06-01',
]);
/**
 * Left out and not refused, with the body fields that need them deleted. Anthropic's filter does the same for
 * `prompt-caching-scope` and its `cache_control.scope`. Compaction on some models adds `server-side-fallback` and
 * `fallbacks`; without them a refusal stands instead of moving to a model the permit does not name.
 */
const DROPPED_BETA_PREFIXES = ['prompt-caching-scope', 'server-side-fallback'];
const RESPONSE_HEADERS = ['content-type', 'request-id'];
// These classes also drive the grant's plan-limit decision. Never copy a header value.
const statuses = ['allowed', 'allowed_warning', 'rejected'];
export const limitClasses = {
  status: statuses, 'overage-status': statuses, 'overage-in-use': ['true', 'false'],
  'overage-disabled-reason': ['out_of_credits'],
  'representative-claim': ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_oauth_apps'],
};
/** The two refusals that mean the plan token was not taken as Claude Code's own use. The message is matched and never logged. */
export const PLAN_REFUSALS = [
  ['third_party_usage', /^Third-party apps now draw from your extra usage/],
  ['not_claude_code', /only authorized for use with Claude Code/],
] as const;

/** Which check refused a request's content. The log line carries one of these words and nothing the container chose. */
export const claudeRefusals = [
  'header_version', 'header_beta', 'body_size', 'body_syntax', 'body_depth', 'body_shape', 'body_field', 'body_type', 'body_text',
] as const;
type Refusal = typeof claudeRefusals[number];
export const claudePaths = ['/v1/messages', '/api/claude_code/policy_limits'];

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
  if (!placeholder || !validPlaceholder('claude-code', placeholder)) return DENY;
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
    .filter((value) => value !== '' && !DROPPED_BETA_PREFIXES.some((prefix) => value.startsWith(prefix)));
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
  // `checkedMessagesBody` deletes the body's own before this check.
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
function checkedMessagesBody(bytes: Uint8Array, bound: Arrival['claude']): { model: string; body: string; tools: Set<string> } | Refusal {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return 'body_syntax';
  }
  if (!isRecord(parsed)) return 'body_shape';
  delete parsed.fallbacks;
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
  const names = new Set<string>();
  if (Array.isArray(tools)) for (const tool of tools) if (typeof tool.name === 'string') names.add(tool.name);
  return { model, tools: names, body: JSON.stringify({ ...parsed, max_tokens: Math.min(maxTokens, bound?.maxOutputTokens ?? ENGINE_MAX_OUTPUT_TOKENS) }) };
}

type Usage = EngineReport['usage'];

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
  tools?: ReadonlySet<string>,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  // Copied, because a chunk already passed on may be detached.
  let unfinished = NO_BYTES;
  let skipping = false;
  const blocks = new Set<typeof ENGINE_BLOCKS[number]>();
  let message: { responseId: string; usage: Usage } | undefined;

  async function readLine(bytes: Uint8Array) {
    const line = decoder.decode(bytes);
    if (!line.startsWith('data:') ||
      (!/"(?:message_(?:start|delta)|content_block_start)"/.test(line) && (blocks.has('text') || !line.includes('"content_block_delta"')))) return;
    let event: unknown;
    try {
      event = JSON.parse(line.slice('data:'.length));
    } catch {
      return;
    }
    if (!isRecord(event)) return;
    if (event.type === 'content_block_delta' && isRecord(event.delta) &&
        event.delta.type === 'text_delta' && typeof event.delta.text === 'string' && event.delta.text) {
      blocks.add('text');
      onText?.();
      onText = undefined;
    }
    if (event.type === 'message_start' && isRecord(event.message) && typeof event.message.id === 'string') {
      blocks.clear();
      message = {
        responseId: event.message.id.slice(0, 128),
        usage: usageFrom(event.message.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      };
      await onReport({ ...message, state: 'started' });
    } else if (event.type === 'content_block_start' && message && isRecord(event.content_block)) {
      const { type, name } = event.content_block;
      if (type === 'thinking' || type === 'redacted_thinking') blocks.add('thinking');
      if (type === 'text' && event.content_block.text) blocks.add('text');
      if (type === 'tool_use') blocks.add(typeof name === 'string' && tools?.has(name) ? 'tool' : 'unknown_tool');
    } else if (event.type === 'message_delta' && message) {
      message = { ...message, usage: usageFrom(event.usage, message.usage) };
      const stop = engineStop(isRecord(event.delta) ? event.delta.stop_reason : undefined);
      await onReport({ ...message, state: 'final', ending: { stop, blocks: ENGINE_BLOCKS.filter(block => blocks.has(block)) } });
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

function countedAs(headers: Headers) {
  const counted: Record<string, string> = {};
  for (const [field, classes] of Object.entries(limitClasses)) {
    const value = headers.get('anthropic-ratelimit-unified-' + field);
    const label = classes.find(label => label === value);
    if (label) counted[field] = label;
  }
  return Object.keys(counted).length ? counted : undefined;
}

const refused = (reason: Refusal): Outcome => ({ response: new Response('Origin is disallowed', { status: 520 }), decision: 'denied_content', reason });

export const messagesPolicy: OutboundPolicy = {
  binding({ effort, maxOutputTokens, maxThinkingTokens }) {
    return effort ? { claude: {
      effort, maxOutputTokens: maxOutputTokens ?? ENGINE_MAX_OUTPUT_TOKENS,
      ...(maxThinkingTokens !== undefined ? { maxThinkingTokens } : {}),
    } } : {};
  },
  path(url) {
    const { pathname } = new URL(url);
    return claudePaths.includes(pathname) ? pathname : undefined;
  },
  identify(request) {
    const decision = decideEngineEgress(request);
    if (decision.kind === 'deny') return;
    const { placeholder } = decision;
    if (decision.kind === 'local') return { placeholder, local: true, async validate(arrival) { return localReply(arrival.seq); } };
    const headers = forwardedHeaders(request.headers);
    if (typeof headers === 'string') return refused(headers);
    const { beta } = decision;
    return { placeholder, local: false, async validate(arrival, timing) {
      const bytes = await timing.measure('provider', 'body_read', () => readCapped(request.body, MAX_ENGINE_MESSAGES_BYTES), value => !value);
      if (!bytes) return refused('body_size');
      const checked = checkedMessagesBody(bytes, arrival.claude);
      if (typeof checked === 'string') return refused(checked);
      const forward = modelRequest(checked.model, openTransport, (credential, env, source) => {
        const token = 'token' in credential && credential.token;
        checkWindow(env, request.signal, source);
        if (!token) throw new Error('Missing credential.');
        headers.set('authorization', `Bearer ${token}`);
        return [beta ? MESSAGES_URL + BETA_QUERY : MESSAGES_URL, {
          method: 'POST', headers, body: checked.body, redirect: 'manual', signal: request.signal,
        }];
      });
      return { ...forward, tools: checked.tools };
    } };
  },
  metadata(headers) {
    const limits = countedAs(headers);
    return limits ? { limits } : {};
  },
  rejectionProof: hostedRejectionProof,
  async refusal({ body, status }, limits) {
    const fields = await refusalClass(body, status === 401, ({ message }) => {
      const planRefusal = typeof message === 'string' ? PLAN_REFUSALS.find(([, text]) => text.test(message))?.[0] : undefined;
      return planRefusal ? { planRefusal } : {};
    });
    return {
      fields,
      rejected: status === 401 && fields.errorType === 'authentication_error' && !fields.planRefusal,
      exhausted: status === 429 && fields.errorType === 'rate_limit_error' && !fields.planRefusal && limits?.status === 'rejected' &&
        ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'].includes(limits['representative-claim'] ?? ''),
    };
  },
  retryAfter: headers => headers.get('retry-after'),
  responseHeaders(headers) {
    const passed = new Headers();
    for (const name of RESPONSE_HEADERS) {
      const value = headers.get(name);
      if (value !== null) passed.set(name, value);
    }
    return passed;
  },
  scan: usageScanner,
};

// The offline CLI check replays this check on synthetic subtrees to locate a refusal.
export { policyRefusal };
