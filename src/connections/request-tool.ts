import { defineTool, type JsonValue, type Sandbox } from '@flue/runtime';
import * as v from 'valibot';

import { matchesEgressPrefix, type ConnectionScopedFetch } from '../config/egress.ts';
import { overridesMethod } from '../config/method-override.ts';
import { assertConnectionWriteAllowed } from '../memory/tool-policy.ts';
import type { ConnectionAccess, ConnectionDeclaration } from './access.ts';
import {
  connectionFetchFailureReason,
  connectionRefusal,
  readConnectionResponse,
  redactConnectionText,
  type ConnectionResponse,
} from './response.ts';

export const CONNECTION_REQUEST_TOOL_NAME = 'connection_request';

/** The network bound for one request, inside the connection's egress scope. */
export const CONNECTION_REQUEST_TIMEOUT_MS = 60_000;
/** The whole call, including resolving the connection's credential. */
const CONNECTION_REQUEST_TOOL_TIMEOUT_MS = 90_000;
/** How much of the service's response the model reads back. */
export const MAX_CONNECTION_RESPONSE_CHARS = 48_000;
/**
 * A response cut at that bound is saved whole to the turn's sandbox when it
 * is at most this long, and while the files the turn saved, indented JSON
 * included, stay within the second bound, so the Agent can read the rest
 * with its file tools.
 */
export const MAX_SAVED_RESPONSE_CHARS = 2_000_000;
export const MAX_SAVED_RESPONSES_CHARS = 8_000_000;
/** The most of a response the connection fetch reads: just-bash's default `maxResponseSize`, which it keeps. */
export const MAX_CONNECTION_RESPONSE_BYTES = 10 * 1024 * 1024;
/** Where in the sandbox a cut response is saved, by its tool call. */
const SAVED_RESPONSES_DIR = 'connection-responses';
/**
 * How much a turn has saved, by its sandbox. Flue builds the tool again
 * before every model call, so a count kept in the tool would start over at
 * each one; the sandbox lasts the turn.
 */
const savedChars = new WeakMap<object, number>();
export const MAX_CONNECTION_REQUEST_BODY_BYTES = 256 * 1024;
const MAX_URL_CHARS = 2048;
const MAX_QUERY_KEYS = 50;
const MAX_HEADERS = 20;

export const CONNECTION_REQUEST_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
type Method = (typeof CONNECTION_REQUEST_METHODS)[number];
const READ_METHODS = new Set<Method>(['GET', 'HEAD']);

/** Credential-bearing or transport-owned headers a request may never set. */
const BLOCKED_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-auth-token',
  'api-key',
  'host',
  'content-length',
  'transfer-encoding',
]);

/** Response headers worth the model's attention: paging, rate limits, redirects. */
const ECHOED_RESPONSE_HEADERS = [
  'content-type',
  'link',
  'location',
  'retry-after',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'etag',
];

/** The tool mounts for a plan with any API connection and an actor whose credentials can be resolved. */
export function planAllowsConnectionRequests(plan: {
  actorMembershipId?: string | undefined;
  apiConnections: ReadonlyArray<unknown>;
}): boolean {
  return Boolean(plan.actorMembershipId) && plan.apiConnections.length > 0;
}

/**
 * Whether a 401 from this connection is about a key Chickpea saved for it. A
 * Google sign-in has no key to replace, so its 401 is never reported as one.
 */
export function planConnectionSendsSavedKey(
  plan: { apiConnections: ReadonlyArray<{ id: string; authMode: 'credential' | 'oauth' }> },
  connectionId: string,
): boolean {
  return plan.apiConnections.some(({ id, authMode }) => id === connectionId && authMode === 'credential');
}

export interface ConnectionRequestToolOptions {
  /** This turn's live connections; resolved per call. */
  resolveAccess(): Promise<ConnectionAccess>;
  agentId: string;
  /** A test run's: only GET and HEAD, whatever the connection allows. */
  readsOnly?: boolean;
  /** Operator log line; defaults to console.info. Never receives credentials or bodies. */
  log?: (event: ConnectionRequestLogEvent) => void;
  /**
   * A connection answered 401: its saved key may be dead. Resolves what this
   * call's result should add for the model, when Chickpea acted on it.
   */
  onCredentialRejected?: (connectionId: string) => Promise<string | undefined>;
}

export interface ConnectionRequestLogEvent {
  agentId: string;
  connectionId?: string;
  method: string;
  host?: string;
  pathname?: string;
  status?: number;
  durationMs: number;
  responseBytes?: number;
  truncated?: boolean;
  /** For a cut response: whether it was saved whole to the sandbox. */
  saved?: boolean;
  refusal?: string;
}

const DESCRIPTION = [
  "Call one of this Agent's API connections (for example Asana, Zendesk, or Google Workspace) over HTTPS.",
  "Chickpea adds the connection's credential, so never send authorization headers, cookies, or API keys.",
  '`url` is the full https URL; it must be on a host, path prefix, and method the connection allows. Put query parameters in `url` or in `query`.',
  'Send a JSON body with `json`, or a text body with `body`. Omit `connection` when only one connection matches the URL.',
  'Returns `ok`, `status`, and the response (parsed JSON when it fits). A response over 48,000 characters is cut: `hint` says how much you got and where the whole response is saved in the sandbox for your file tools.',
  'A result with ok: false did not succeed: report the reason or the service error rather than claiming success.',
  'Files cannot be sent through this tool; use attach_file_to_connection for those.',
].join(' ');

const scalar = v.union([v.string(), v.number(), v.boolean()]);

const INPUT = v.pipe(
  v.object({
    connection: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
    method: v.optional(v.picklist(CONNECTION_REQUEST_METHODS)),
    url: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_URL_CHARS)),
    query: v.optional(v.pipe(
      v.record(v.pipe(v.string(), v.minLength(1), v.maxLength(200)), v.union([scalar, v.array(v.string())])),
      v.check((query) => Object.keys(query).length <= MAX_QUERY_KEYS, `at most ${MAX_QUERY_KEYS} query keys`),
    )),
    headers: v.optional(v.pipe(
      v.record(
        v.pipe(v.string(), v.regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/, 'invalid header name')),
        v.pipe(v.string(), v.maxLength(1024)),
      ),
      v.check((headers) => Object.keys(headers).length <= MAX_HEADERS, `at most ${MAX_HEADERS} headers`),
    )),
    json: v.optional(v.unknown()),
    body: v.optional(v.string()),
  }),
  v.check((input) => input.json === undefined || input.body === undefined, 'send either json or body, not both'),
);

type RefusalReason =
  | 'no_connection'
  | 'ambiguous_connection'
  | 'url_not_allowed'
  | 'method_not_allowed'
  | 'headers_not_allowed'
  | 'query_not_allowed'
  | 'body_too_large'
  | 'body_not_allowed'
  | 'write_not_allowed'
  | 'token_unavailable'
  | 'failed';

async function save(sandbox: () => SavingSandbox, toolCallId: string, whole: SavedText) {
  const size = whole.text.length;
  let env: SavingSandbox;
  try {
    env = sandbox();
  } catch {
    return undefined;
  }
  if ((savedChars.get(env) ?? 0) + size > MAX_SAVED_RESPONSES_CHARS) return undefined;
  savedChars.set(env, (savedChars.get(env) ?? 0) + size);
  try {
    const path = env.resolvePath(`${SAVED_RESPONSES_DIR}/${toolCallId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}.${whole.json ? 'json' : 'txt'}`);
    await env.writeFile(path, whole.text);
    // As the read tool counts them: a last line break ends a line rather than starting one.
    let lines = whole.text.endsWith('\n') ? 0 : 1;
    for (let at = whole.text.indexOf('\n'); at !== -1; at = whole.text.indexOf('\n', at + 1)) lines += 1;
    return { path, lines };
  } catch {
    savedChars.set(env, (savedChars.get(env) ?? 0) - size);
    return undefined;
  }
}

/** Keep the same file and turn limits for catalog reads and custom APIs. */
export async function largeCatalogRead(bytes: Uint8Array, limit: number, sandbox: () => SavingSandbox, toolCallId: string) {
  const { shown, whole } = readConnectionResponse(bytes, 'application/json', [], {
    maxChars: Math.min(MAX_CONNECTION_RESPONSE_CHARS, Math.floor((limit - 1024) / 4)),
    whole: { maxChars: MAX_SAVED_RESPONSE_CHARS },
  });
  if (!shown.responseTruncated || typeof shown.response !== 'string' || typeof shown.responseChars !== 'number') {
    return JSON.stringify(shown.response);
  }
  const saved = whole ? await save(sandbox, toolCallId, whole) : undefined;
  return JSON.stringify({
    ...shown,
    ...(saved ? { savedTo: saved.path } : {}),
    hint: cutHint(shown.responseChars, saved, whole?.json === true, shown.response.length),
  });
}

export function createConnectionRequestTool(options: ConnectionRequestToolOptions) {
  const log = options.log ?? ((event) => console.info('[chickpea] connection_request', event));
  return defineTool({
    name: CONNECTION_REQUEST_TOOL_NAME,
    description: DESCRIPTION,
    input: INPUT,
    timeoutMs: CONNECTION_REQUEST_TOOL_TIMEOUT_MS,
    harness: true,
    async run({ data, harness, toolCallId }) {
      const started = Date.now();
      const method: Method = data.method ?? 'GET';
      let connectionId: string | undefined;
      let target: URL | undefined;
      const refuse = (reason: RefusalReason, message: string, extra: Record<string, JsonValue> = {}) => {
        log({
          agentId: options.agentId,
          ...(connectionId ? { connectionId } : {}),
          method,
          ...(target ? { host: target.host, pathname: target.pathname } : {}),
          durationMs: Date.now() - started,
          refusal: reason,
        });
        return connectionRefusal(reason, message, extra);
      };
      if (options.readsOnly && !READ_METHODS.has(method)) {
        return refuse('write_not_allowed', 'This run can only read through connections: send GET or HEAD.');
      }

      try {
        target = new URL(data.url);
      } catch {
        return refuse('url_not_allowed', 'url must be an absolute https URL.');
      }
      if (target.protocol !== 'https:' || target.username || target.password) {
        return refuse('url_not_allowed', 'url must be an https URL without credentials.');
      }
      target.hash = '';
      for (const [key, value] of Object.entries(data.query ?? {})) {
        for (const item of Array.isArray(value) ? value : [value]) {
          target.searchParams.append(key, String(item));
        }
      }
      if (target.href.length > MAX_URL_CHARS * 2) {
        return refuse('url_not_allowed', 'The URL with its query is too long.');
      }
      // Some services let a GET act as another method, which would skip the
      // connection's method check and the write gate below.
      if (READ_METHODS.has(method) && overridesMethod(target, Object.keys(data.headers ?? {}))) {
        return refuse('write_not_allowed', 'A GET or HEAD cannot carry a method override header or a _method parameter. ' +
          'The same request will be refused again, so remove the override before retrying.');
      }

      const access = await options.resolveAccess();
      const selected = selectConnection(access.connections, data.connection, target.href);
      if (!selected.ok) {
        return refuse(selected.reason, selected.message, selected.extra ?? {});
      }
      const connection = selected.connection;
      connectionId = connection.id;
      if (!connection.allowedMethods.includes(method)) {
        return refuse('method_not_allowed', `The ${connection.displayName} connection does not allow ${method} requests.`, {
          allowedMethods: connection.allowedMethods,
        });
      }

      const keyHeaders = new Set(connection.keyHeaderNames.map((name) => name.toLowerCase()));
      const blockedHeader = Object.keys(data.headers ?? {}).find((name) => {
        const lower = name.toLowerCase();
        return BLOCKED_HEADERS.has(lower) || lower === connection.headerName.toLowerCase() || keyHeaders.has(lower);
      });
      if (blockedHeader !== undefined) {
        return refuse('headers_not_allowed', `Remove the ${blockedHeader} header: Chickpea adds the connection's credential itself.`);
      }
      const keyParams = new Set(connection.queryParams.map((name) => name.toLowerCase()));
      const blockedParam = [...target.searchParams.keys()].find((name) => keyParams.has(name.toLowerCase()));
      if (blockedParam !== undefined) {
        return refuse('query_not_allowed', `Remove the ${blockedParam} parameter: Chickpea adds the connection's key there itself.`);
      }

      let body: Uint8Array | undefined;
      let contentType: string | undefined;
      if (data.json !== undefined) {
        body = new TextEncoder().encode(JSON.stringify(data.json));
        contentType = 'application/json';
      } else if (data.body !== undefined) {
        body = new TextEncoder().encode(data.body);
        contentType = 'text/plain; charset=utf-8';
      }
      if (body && READ_METHODS.has(method)) {
        return refuse('body_not_allowed', `${method} requests cannot carry a body; put parameters in the URL or query.`);
      }
      if (body && body.byteLength > MAX_CONNECTION_REQUEST_BODY_BYTES) {
        return refuse('body_too_large', 'The request body is larger than Chickpea sends to a connection.', {
          byteLength: body.byteLength, maxBytes: MAX_CONNECTION_REQUEST_BODY_BYTES,
        });
      }

      if (!READ_METHODS.has(method)) {
        try {
          assertConnectionWriteAllowed('request');
        } catch {
          return refuse('write_not_allowed', 'Changing data through a connection is unavailable for this response.');
        }
      }

      const scoped = await access.fetchFor(connection.id);
      if (!scoped) {
        return refuse('no_connection', `The ${connection.displayName} connection is not available to this Agent right now.`);
      }
      const headers: Record<string, string> = { accept: 'application/json' };
      for (const [name, value] of Object.entries(data.headers ?? {})) headers[name.toLowerCase()] = value;
      if (contentType && headers['content-type'] === undefined) headers['content-type'] = contentType;

      let result: Awaited<ReturnType<ConnectionScopedFetch>>;
      try {
        result = await scoped.fetch(target.href, {
          method,
          headers,
          ...(body ? { body } : {}),
          // Reads follow redirects; the scope re-checks every hop. A write is
          // never replayed at another location: the redirect is reported.
          followRedirects: READ_METHODS.has(method),
        });
      } catch (error) {
        // A connection whose token Chickpea gets (connections/connection-token.ts) had none to send: nothing was sent.
        if (error instanceof Error && error.name === 'CustomApiTokenError') {
          const [{ CustomApiTokenError }, { customTokenFailureReason }] = await Promise.all([
            import('../config/api-oauth-custom.ts'),
            import('./connection-reason.ts'),
          ]);
          if (error instanceof CustomApiTokenError) {
            const found = customTokenFailureReason(error, connection.displayName, error.signsIn);
            return refuse('token_unavailable', `Nothing was sent: Chickpea couldn't get a token for ${connection.displayName}. ${found.summary} ${found.nextStep}`);
          }
        }
        if (error instanceof Error && error.name === 'ResponseTooLargeError') {
          // The service answered, so the result never says `sent: false`; the log names why nothing came back.
          log({
            agentId: options.agentId,
            connectionId: connection.id,
            method,
            host: target.host,
            pathname: target.pathname,
            durationMs: Date.now() - started,
            refusal: 'response_too_large',
          });
          return {
            output: {
              ok: false,
              reason: 'response_too_large',
              message: `The service's response was over ${(MAX_CONNECTION_RESPONSE_BYTES / 1024 / 1024).toLocaleString('en-US')} MB, ` +
                'the most Chickpea reads from one request, so none of it was kept. Ask for less: fewer records per page, fewer fields, or a narrower range.' +
                (READ_METHODS.has(method) ? '' : ' Check whether the change took effect before you retry it.'),
            },
          };
        }
        const reason = connectionFetchFailureReason(error);
        if (reason === 'method_not_allowed') {
          return refuse(reason, `The ${connection.displayName} connection does not allow ${method} requests to that URL.`);
        }
        if (reason === 'url_not_allowed') {
          return refuse(reason, `That URL is not an endpoint the ${connection.displayName} connection allows.`);
        }
        return refuse(reason, 'The request did not complete (network error or timeout). Nothing is known about whether a write took effect; check before retrying.');
      }

      const { shown: response, whole } = readConnectionResponse(result.body, result.headers['content-type'], scoped.secrets, {
        maxChars: MAX_CONNECTION_RESPONSE_CHARS,
        summarizeBinary: true,
        clean: scoped.clean,
        whole: { maxChars: MAX_SAVED_RESPONSE_CHARS },
      });
      const truncated = response.responseTruncated === true;
      const saved = whole ? await save(() => harness.sandbox, toolCallId, whole) : undefined;
      const echoedHeaders: Record<string, string> = {};
      for (const name of ECHOED_RESPONSE_HEADERS) {
        const value = result.headers[name];
        if (value !== undefined) echoedHeaders[name] = redactConnectionText(value, scoped.secrets);
      }
      log({
        agentId: options.agentId,
        connectionId: connection.id,
        method,
        host: target.host,
        pathname: target.pathname,
        status: result.status,
        durationMs: Date.now() - started,
        responseBytes: result.body.byteLength,
        truncated,
        ...(truncated ? { saved: saved !== undefined } : {}),
      });
      const connectionHealth = result.status === 401
        ? await options.onCredentialRejected?.(connection.id).catch(() => undefined)
        : undefined;
      return {
        output: {
          ok: result.status >= 200 && result.status < 300,
          status: result.status,
          connection: connection.id,
          displayName: connection.displayName,
          method,
          url: redactConnectionText(result.url || target.href, scoped.secrets),
          headers: echoedHeaders,
          ...(result.status >= 300 && result.status < 400 && !READ_METHODS.has(method)
            ? { note: 'The service redirected the request; Chickpea does not follow redirects for writes, so check whether it took effect.' }
            : {}),
          ...response,
          ...(saved ? { savedTo: saved.path } : {}),
          ...(truncated ? { hint: cutHint(response.responseChars as number, saved, whole?.json === true) } : {}),
          ...(connectionHealth ? { connectionHealth } : {}),
        } as JsonValue,
      };
    },
  });
}

type SavingSandbox = Pick<Sandbox, 'resolvePath' | 'writeFile'>;
type SavedText = NonNullable<ConnectionResponse['whole']>;

/** Beside a cut response: how much the model got, and how it reads the rest. */
function cutHint(total: number, saved: { path: string; lines: number } | undefined, json: boolean, shown = MAX_CONNECTION_RESPONSE_CHARS): string {
  const count = (value: number) => value.toLocaleString('en-US');
  const cut = `Cut: this is only the first ${count(shown)} of ${count(total)} characters, so don't answer as if it were all of it.`;
  if (!saved) {
    return `${cut} Chickpea didn't keep the rest. Ask the service for less, such as fewer records per page or fewer fields, and follow its next-page cursor or link to read it all.`;
  }
  return `${cut} The whole response is saved at ${saved.path} (${count(saved.lines)} lines${json ? ' of indented JSON' : ''}). ` +
    `Read the rest there before you answer: read with offset and limit, grep, or ${json ? 'jq in bash' : 'bash'}. ` +
    'It is working data for this request, so attach it only if someone asks for the file. ' +
    'Or ask the service for less, such as fewer records per page or fewer fields.';
}

type Selection =
  | { ok: true; connection: ConnectionDeclaration }
  | { ok: false; reason: RefusalReason; message: string; extra?: Record<string, JsonValue> };

function selectConnection(
  connections: readonly ConnectionDeclaration[],
  requested: string | undefined,
  url: string,
): Selection {
  const listing = connections.map(({ id, displayName }) => ({ id, displayName }));
  const governs = (connection: ConnectionDeclaration) =>
    connection.urlPrefixes.some((prefix) => matchesEgressPrefix(url, prefix));
  if (requested !== undefined) {
    const connection = connections.find(({ id }) => id === requested);
    if (!connection) {
      return {
        ok: false,
        reason: 'no_connection',
        message: 'That connection is not available to this Agent right now.',
        extra: { connections: listing },
      };
    }
    if (!governs(connection)) {
      return {
        ok: false,
        reason: 'url_not_allowed',
        message: `That URL is not an endpoint the ${connection.displayName} connection allows.`,
        extra: { urlPrefixes: connection.urlPrefixes },
      };
    }
    return { ok: true, connection };
  }
  if (connections.length === 0) {
    return { ok: false, reason: 'no_connection', message: 'No API connection is available to this Agent right now.' };
  }
  const matches = connections.filter(governs);
  if (matches.length === 0) {
    return {
      ok: false,
      reason: 'url_not_allowed',
      message: "That URL is not an endpoint this Agent's connections allow.",
      extra: { connections: listing },
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous_connection',
      message: 'More than one connection serves that URL; pass `connection` with one of these ids.',
      extra: { connections: matches.map(({ id, displayName }) => ({ id, displayName })) },
    };
  }
  return { ok: true, connection: matches[0]! };
}
