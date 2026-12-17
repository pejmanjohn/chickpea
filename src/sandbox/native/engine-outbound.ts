import * as v from 'valibot';

import { deploymentTenancy } from '../../config/installation-scope.ts';
import { denySandboxOutbound, NATIVE_ENGINE_TOKEN_ENV, sandboxPlatformEnv, type SandboxOutboundHandler } from '../egress-outbound.ts';
import { enginePlaceholder } from './daemon-protocol.ts';
import type { EngineEgressCall, EngineEgressResult, EngineReport } from './engine-grant.ts';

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
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** What the pinned CLI 2.1.345 asks for. A request for more is cut to it. */
export const ENGINE_MAX_OUTPUT_TOKENS = 32_000;
const MAX_HEADER_VALUE_LENGTH = 256;
/** Longer than any message_start or message_delta event. Longer lines are content and are not read. */
const MAX_EVENT_LINE_BYTES = 64 * 1024;

const REFUSED_HEADERS = ['x-api-key', 'cookie', 'proxy-authorization'];
/** With `x-stainless-*`, `anthropic-version` and `anthropic-beta`, every header the pinned CLI sends that means anything upstream. */
const FORWARDED_HEADERS = new Set([
  'accept', 'user-agent', 'x-app', 'x-claude-code-session-id', 'anthropic-dangerous-direct-browser-access',
]);
const FORWARDED_HEADER_PREFIX = 'x-stainless-';
const ANTHROPIC_VERSION = '2023-06-01';
/** A beta flag changes how the API reads the body, so one outside the pinned CLI's set refuses the request. */
const ANTHROPIC_BETAS = new Set([
  'claude-code-20250219', 'oauth-2025-04-20', 'interleaved-thinking-2025-05-14', 'context-management-2025-06-27',
  'thinking-token-count-2026-05-13', 'effort-2025-11-24', 'thinking-display-updates-2026-08-18', 'extended-cache-ttl-2025-04-11',
]);
const RESPONSE_HEADERS = ['content-type', 'request-id'];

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
  if (!placeholder || !v.is(enginePlaceholder, placeholder)) return DENY;
  if (input.method === 'POST' && url.pathname === '/v1/messages' && (url.search === '' || url.search === BETA_QUERY)) {
    return { kind: 'messages', placeholder, beta: url.search === BETA_QUERY };
  }
  // The CLI's policy and settings reads, answered here so they never carry the token.
  if (input.method === 'GET' && url.pathname.startsWith('/api/')) return { kind: 'local', placeholder };
  return DENY;
}

/** The headers passed upstream, without the bearer. Undefined refuses the request. */
function forwardedHeaders(headers: Headers): Headers | undefined {
  const version = headers.get('anthropic-version');
  const betas = (headers.get('anthropic-beta') ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  if ((version !== null && version !== ANTHROPIC_VERSION) || betas.some((value) => !ANTHROPIC_BETAS.has(value))) return undefined;
  const forwarded = new Headers({ 'content-type': 'application/json' });
  if (version) forwarded.set('anthropic-version', version);
  if (betas.length) forwarded.set('anthropic-beta', betas.join(','));
  for (const [name, value] of headers) {
    if ((FORWARDED_HEADERS.has(name) || name.startsWith(FORWARDED_HEADER_PREFIX)) && value.length <= MAX_HEADER_VALUE_LENGTH) {
      forwarded.set(name, value);
    }
  }
  return forwarded;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A tool the CLI runs itself. A typed tool runs on Anthropic's side, with the owner's account. */
const isCustomTool = (tool: unknown) => isRecord(tool) && (!Object.hasOwn(tool, 'type') || tool.type === 'custom');

/** A block whose source is not inline, such as an image by URL, is fetched on Anthropic's side with the owner's account. */
function fetchesRemotely(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(fetchesRemotely);
  if (!isRecord(value)) return false;
  const { source } = value;
  if (isRecord(source) && source.type !== 'base64' && source.type !== 'text') return true;
  return Object.values(value).some(fetchesRemotely);
}

/**
 * The model the body names and the body to send. It is the parsed value
 * serialized again, so the API reads exactly what was checked: of a repeated
 * key only the value the parser kept.
 */
function checkedMessagesBody(bytes: Uint8Array): { model: string; body: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const { stream, model, tools, max_tokens: maxTokens } = parsed;
  if (stream !== true || typeof model !== 'string' || model === '') return undefined;
  if (Object.hasOwn(parsed, 'mcp_servers') || Object.hasOwn(parsed, 'container')) return undefined;
  if (tools !== undefined && !(Array.isArray(tools) && tools.every(isCustomTool))) return undefined;
  if (fetchesRemotely(parsed.messages) || fetchesRemotely(parsed.system)) return undefined;
  if (typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens < 1) return undefined;
  return { model, body: JSON.stringify({ ...parsed, max_tokens: Math.min(maxTokens, ENGINE_MAX_OUTPUT_TOKENS) }) };
}

async function readCapped(body: ReadableStream<Uint8Array> | null): Promise<Uint8Array | undefined> {
  if (!body) return undefined;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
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
export function usageScanner(onReport: (report: UsageReport) => Promise<void>): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  // Copied, because a chunk already passed on may be detached.
  let unfinished = NO_BYTES;
  let skipping = false;
  let message: { responseId: string; usage: Usage } | undefined;

  async function readLine(bytes: Uint8Array) {
    const line = decoder.decode(bytes);
    if (!line.startsWith('data:') || !/"message_(?:start|delta)"/.test(line)) return;
    let event: unknown;
    try {
      event = JSON.parse(line.slice('data:'.length));
    } catch {
      return;
    }
    if (!isRecord(event)) return;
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

/** The Sandbox method the handler asks: the container's own object, found from an ID the platform sets. */
interface EngineEgressStub {
  engineEgress(call: EngineEgressCall): Promise<EngineEgressResult>;
}

type Outcome = {
  response: Response;
  decision: 'forwarded' | 'upstream_refused' | 'local' | 'denied_request' | 'denied_content' | 'denied_grant' | 'failed';
  seq?: number;
  requestId?: string;
};

const denied = (decision: Outcome['decision']): Outcome => ({ response: denySandboxOutbound(), decision });

function json(status: number, body: string, retryAfter?: string | null): Response {
  return new Response(body, {
    status, headers: { 'content-type': 'application/json', ...(retryAfter ? { 'retry-after': retryAfter } : {}) },
  });
}

async function answer(
  request: Request, rawEnv: unknown, containerId: string, deps: EngineOutboundDeps,
): Promise<Outcome> {
  const env = sandboxPlatformEnv<EngineEgressStub>(rawEnv);
  // An engine route exists only on a standalone deployment, so no installation's Sandbox is ever asked.
  if (deploymentTenancy(env) !== 'standalone') return denied('denied_request');
  const decision = decideEngineEgress({ method: request.method, url: request.url, headers: request.headers });
  if (decision.kind === 'deny') return denied('denied_request');
  const { placeholder } = decision;
  const stub = env.SANDBOX.get(env.SANDBOX.idFromString(containerId));

  if (decision.kind === 'local') {
    const check = await stub.engineEgress({ op: 'check', placeholder });
    return check.allow ? { response: json(404, NOT_FOUND_BODY), decision: 'local', seq: check.seq } : denied('denied_grant');
  }

  const headers = forwardedHeaders(request.headers);
  const bytes = headers && await readCapped(request.body);
  const checked = bytes && checkedMessagesBody(bytes);
  if (!headers || !checked) return denied('denied_content');
  const spend = await stub.engineEgress({ op: 'spend', placeholder, model: checked.model });
  if (!spend.allow) return denied('denied_grant');

  // The owner's token is read here and nowhere earlier, after every check has passed and a permit is spent.
  const token = env[NATIVE_ENGINE_TOKEN_ENV];
  if (typeof token !== 'string' || token === '') return denied('failed');
  headers.set('authorization', `Bearer ${token}`);
  // The request's signal ends the upstream call when the CLI is gone, as after a Stop.
  const upstream = await deps.fetch(decision.beta ? MESSAGES_URL + BETA_QUERY : MESSAGES_URL, {
    method: 'POST', headers, body: checked.body, redirect: 'manual', signal: request.signal,
  });
  const requestId = /^[\w-]{1,64}$/.exec(upstream.headers.get('request-id') ?? '')?.[0];
  const sent = { seq: spend.seq, ...(requestId ? { requestId } : {}) };

  const { status } = upstream;
  if (status < 200 || status > 299) {
    // An error body can quote the request and names the account, so the CLI gets a fixed one.
    await upstream.body?.cancel().catch(() => {});
    if (status === 401) console.warn(JSON.stringify({ component: 'engine_egress', event: 'engine_token_rejected' }));
    const passable = status >= 300 && status <= 599 && status !== 304 ? status : 502;
    const retryAfter = upstream.headers.get('retry-after');
    return {
      response: json(passable, UPSTREAM_ERROR_BODY, retryAfter && retryAfter.length <= 64 ? retryAfter : undefined),
      decision: 'upstream_refused', ...sent,
    };
  }

  const scanner = usageScanner(async (report) => {
    const stored = await stub.engineEgress({ op: 'report', placeholder, report: { ...report, seq: spend.seq } });
    if (!stored.allow) throw new Error('The grant ended before its usage was stored.');
  });
  const passed = new Headers();
  for (const name of RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) passed.set(name, value);
  }
  return {
    response: new Response(upstream.body?.pipeThrough(scanner) ?? null, { status, headers: passed }),
    decision: 'forwarded', ...sent,
  };
}

const LOGGED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** The path without its query, or `other` for one that could carry content into the log. */
function loggedPath(url: string): string {
  const { pathname } = new URL(url);
  return /^[a-z0-9/_.-]{1,64}$/.test(pathname) ? pathname : 'other';
}

export interface EngineOutboundDeps {
  fetch: typeof fetch;
  now(): number;
}

export function engineOutbound(deps: EngineOutboundDeps): SandboxOutboundHandler {
  return async (request, rawEnv, ctx) => {
    const began = deps.now();
    let outcome: Outcome;
    try {
      outcome = await answer(request, rawEnv, ctx.containerId, deps);
    } catch {
      outcome = denied('failed');
    }
    // One line per request, made of fixed words, numbers and Anthropic's own request ID. It never holds a header value or a body.
    console.log(JSON.stringify({
      component: 'engine_egress', event: 'request', decision: outcome.decision,
      method: LOGGED_METHODS.has(request.method) ? request.method : 'other', path: loggedPath(request.url),
      status: outcome.response.status, seq: outcome.seq, requestId: outcome.requestId, ms: deps.now() - began,
    }));
    return outcome.response;
  };
}

export const engineModelOutbound: SandboxOutboundHandler = engineOutbound({
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
});
