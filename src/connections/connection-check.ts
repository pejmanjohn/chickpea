import { createConnectionScopedFetch, matchesEgressPrefix } from '../config/egress.ts';
import { classifyMcpError, mcpTransportStatus, safeMcpFailureText, type McpErrorCode } from '../config/mcp-errors.ts';
import { McpOAuthError } from '../config/mcp-oauth.ts';
import type { McpConnectInput, McpDiscoveryResult } from '../config/mcp-test.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import type { ApiConnectionCheckRequest, ConnectionAccountApiPolicy, McpConnectionToolInfo } from '../config/types.ts';
import { bytesToBase64 } from '../security/base64url.ts';
import type { ConnectionReason, McpReasonContext } from './connection-reason.ts';
import { apiScopesOf, basicHeaderSecrets, sendableByThisBuild, type TypedKey } from './key-sending.ts';
import { connectionFetchFailureReason, MIN_REDACTED_SECRET_LENGTH, redactConnectionText, secretForms } from './response.ts';

export type ConnectionCheckFailure =
  | 'key_rejected'
  | 'not_permitted'
  | 'path_not_found'
  | 'unreachable'
  | 'inconclusive';

/**
 * What one read with an API connection's key found. `url` and `detail` never
 * carry the key. `reason` says why a failure failed and what to do next.
 * `method` is set only when the check sent HEAD; otherwise it sent GET.
 */
export type ApiConnectionCheck =
  | { kind: 'ok'; url: string; status: number; method?: 'HEAD' }
  | {
    [K in ConnectionCheckFailure]: {
      kind: K;
      url: string;
      status?: number;
      detail: string;
      reason?: ConnectionReason;
      method?: 'HEAD';
    }
  }[ConnectionCheckFailure];

export type McpConnectionCheck =
  | { kind: 'ok'; tools: McpConnectionToolInfo[] }
  | { kind: ConnectionCheckFailure; status?: number; detail: string; reason?: ConnectionReason };

export type ConnectionCheckOutcome = ApiConnectionCheck | McpConnectionCheck;

/** A check as checkConnection returns it: every failure carries its reason. */
type Explained<Check> = Check extends { kind: 'ok' } ? Check : Check & { reason: ConnectionReason };
export type CheckedApiConnection = Explained<ApiConnectionCheck>;
export type CheckedMcpConnection = Explained<McpConnectionCheck>;

/**
 * How a key reaches an API: `header` sends the header value prefix and the
 * key; `basic_username` sends it as HTTP Basic credentials, the key as the
 * username with an empty password, base64-encoded host-side; `query` sends it
 * as the query parameter the connection names (its keySending).
 */
export type ConnectionAuthShape = 'header' | 'basic_username' | 'query';

export type ApiConnectionScope = Pick<
  ConnectionAccountApiPolicy,
  'allowedHosts' | 'pathPrefixes' | 'headerName' | 'headerValuePrefix' | 'allowedMethods' | 'checkRequest' |
  'keySending' | 'hostPaths'
>;

export interface ApiCheckTarget {
  kind: 'api';
  connection: ApiConnectionScope;
  credential: TypedKey;
  /** `basic_username` sends `credential` as an HTTP Basic username with an empty password. */
  authShape?: ConnectionAuthShape;
  /**
   * A path on the connection's first host to GET. Without it the check sends
   * the connection's stored check request, or GETs its first path prefix.
   */
  path?: string;
  /** Live fence run before the request leaves, as a turn's connection scope runs it. */
  authorize?: () => Promise<boolean>;
}

export interface McpCheckTarget {
  kind: 'mcp';
  server: McpConnectInput;
}

export interface ConnectionCheckOptions {
  /** Defaults to the running target: Workers resolve DNS over HTTPS. */
  cloudflare?: boolean;
  timeoutMs?: number;
  discoverMcp?: (input: McpConnectInput) => Promise<McpDiscoveryResult>;
  /**
   * The check sends a key a person just typed. Its reason is typedKeyReason's,
   * built from the answer's status and Chickpea's own words: a service can
   * echo the key in anything it sends, so none of it is read.
   */
  typedKey?: boolean;
}

/**
 * A connection that allows no read, so its check sends nothing and can't tell
 * a working key from a wrong one. A key typed for one is used as typed.
 */
export function checkSendsNothing(connection: { allowedMethods: readonly string[] }): boolean {
  return !connection.allowedMethods.some((method) => ['GET', 'HEAD'].includes(method.toUpperCase()));
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_CHECK_REDIRECTS = 5;

/** Why a check failed is worked out only when one fails, so Worker startup never loads it. */
const reasons = () => import('./connection-reason.ts');

const CONNECTION_CHECK_TIMEOUT_MS = 15_000;
const MAX_DETAIL_CHARS = 200;
const EXCERPT_WINDOW_BYTES = 8 * 1024;

const STATUS_FAILURES: Partial<Record<number, ConnectionCheckFailure>> = {
  401: 'key_rejected',
  403: 'not_permitted',
  404: 'path_not_found',
};

const FAILURE_DETAIL: Record<ConnectionCheckFailure, string> = {
  key_rejected: 'The service rejected the key.',
  not_permitted: 'The service refused this request, which usually means the key works but lacks a scope.',
  path_not_found: 'The service did not find this path, so the key could not be checked.',
  unreachable: 'The service could not be reached or had an error.',
  inconclusive: 'The answer does not show whether the key works.',
};

const MCP_FAILURES: Record<McpErrorCode, ConnectionCheckFailure> = {
  unauthorized: 'key_rejected',
  timeout: 'unreachable',
  network: 'unreachable',
  blocked_url: 'inconclusive',
  tool_name_collision: 'inconclusive',
  discovery_failed: 'inconclusive',
  mcp_connection_failed: 'inconclusive',
};

/**
 * Check that a credential works with its connection. An API connection gets
 * one read (apiCheckRequest) inside its own hosts, path prefixes and methods;
 * an MCP connection lists its tools. Nothing is written and the credential is
 * never returned.
 */
export function checkConnection(target: ApiCheckTarget, options?: ConnectionCheckOptions): Promise<CheckedApiConnection>;
export function checkConnection(target: McpCheckTarget, options?: ConnectionCheckOptions): Promise<CheckedMcpConnection>;
export function checkConnection(
  target: ApiCheckTarget | McpCheckTarget,
  options?: ConnectionCheckOptions,
): Promise<CheckedApiConnection | CheckedMcpConnection>;
export function checkConnection(
  target: ApiCheckTarget | McpCheckTarget,
  options: ConnectionCheckOptions = {},
): Promise<CheckedApiConnection | CheckedMcpConnection> {
  return target.kind === 'api' ? checkApi(target, options) : checkMcp(target, options);
}

/**
 * Check a key that would replace a working one. A 2xx counts only when the
 * same read refuses a key that cannot work: an address that answers any key
 * shows nothing about the new one, and would let a wrong key replace the
 * working key. That takes one more request, with a random key; for key parts,
 * one per part with only that part random, since an address that doesn't read
 * a part shows nothing about it.
 */
export async function checkReplacementKey(
  target: ApiCheckTarget,
  options: ConnectionCheckOptions = {},
): Promise<CheckedApiConnection> {
  const check = await checkConnection(target, options);
  if (check.kind !== 'ok') return check;
  const typed = target.credential;
  const probes = typeof typed === 'string'
    ? [unusableKey()]
    : typed.map((_, index) => typed.map((value, at) => at === index ? unusableKey() : value));
  let answered = false;
  for (const credential of probes) {
    if ((await checkConnection({ ...target, credential }, options)).kind === 'ok') {
      answered = true;
      break;
    }
  }
  if (!answered) return check;
  return {
    kind: 'inconclusive',
    url: check.url,
    status: check.status,
    detail: 'This address also answered a key that cannot work, so it shows nothing about the key.',
    reason: (await reasons()).apiNotCheckedReason(
      target.connection.allowedHosts[0],
      'That address answers any key, so Chickpea couldn\'t tell whether the new key works.',
      'Check the key at a read endpoint that needs a working key, such as a list.',
    ),
    ...(check.method ? { method: check.method } : {}),
  };
}

/** A random key no service issued. */
function unusableKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `chickpea-check-${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

type ScopeFields = Pick<ApiConnectionScope, 'allowedHosts' | 'pathPrefixes' | 'hostPaths'>;

/** Every `https://<host><prefix>` the connection sends its key to. */
export function connectionUrlPrefixes(connection: ScopeFields): string[] {
  return apiScopesOf(connection).flatMap(({ hosts, pathPrefixes }) => {
    const prefixes = pathPrefixes.length > 0 ? pathPrefixes : [''];
    return hosts.flatMap((host) => prefixes.map((prefix) => 'https://' + host + prefix.replace(/\/+$/, '')));
  });
}

/** The host a check asks: the connection's first. */
export function connectionCheckHost(connection: ScopeFields): string | undefined {
  return apiScopesOf(connection)[0]?.hosts[0];
}

/** The URL a check GETs: `path` on the first host, or the first host and path prefix. */
export function connectionCheckUrl(connection: ScopeFields, path?: string): string | undefined {
  const host = connectionCheckHost(connection);
  if (host === undefined) return undefined;
  return path === undefined ? connectionUrlPrefixes(connection)[0] : 'https://' + host + path;
}

/** The request a check sends. Without a path it GETs the connection's first host and path prefix. */
export interface ApiCheckRequest {
  method: ApiConnectionCheckRequest['method'];
  path?: string;
}

const CHECK_PATH = /^\/(?!\/)\S*$/;
const MAX_CHECK_PATH_CHARS = 2_048;

/**
 * The request that checks `credential` against this connection: `path` as a
 * GET; else the connection's stored check request while it still fits the
 * connection; else a GET of its first host and path prefix, as every check
 * did before a connection stored one. A stored request fits while it is a GET
 * or HEAD the connection allows, on a path inside the connection that does
 * not carry the key. With no key to hand, `credential` is empty.
 */
export function apiCheckRequest(connection: ApiConnectionScope, credential: TypedKey, path?: string): ApiCheckRequest {
  if (path !== undefined) return { method: 'GET', path };
  const stored = connection.checkRequest;
  return stored !== undefined && storedCheckFits(connection, stored, credential)
    ? { method: stored.method, path: stored.path }
    : { method: 'GET' };
}

/** Stored JSON is data: anything but a GET or HEAD the connection allows, on a path inside it, is ignored. */
function storedCheckFits(connection: ApiConnectionScope, stored: unknown, credential: TypedKey): boolean {
  if (typeof stored !== 'object' || stored === null) return false;
  const { method, path } = stored as Record<string, unknown>;
  return (method === 'GET' || method === 'HEAD') &&
    connection.allowedMethods.some((allowed) => allowed.toUpperCase() === method) &&
    typeof path === 'string' && path.length <= MAX_CHECK_PATH_CHARS && CHECK_PATH.test(path) &&
    pathInsideConnection(connection, path) && !keyInPath(path, credential);
}

/** Whether `path` on the connection's first host sits inside one of its URL prefixes. */
export function pathInsideConnection(connection: ScopeFields, path: string): boolean {
  const url = connectionCheckUrl(connection, path);
  return url !== undefined && connectionUrlPrefixes(connection).some((prefix) => matchesEgressPrefix(url, prefix));
}

/** Whether a path carries the key or a part of it, as typed, percent-encoded or as Basic credentials. */
export function keyInPath(path: string, key: TypedKey): boolean {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // A malformed escape leaves the raw path to check.
  }
  // A key part too short to tell from ordinary text, such as a short app ID, isn't looked for.
  const values = typeof key === 'string' ? [key] : key.filter((value) => value.length >= MIN_REDACTED_SECRET_LENGTH);
  return values.filter((value) => value !== '').some((value) =>
    [value, connectionHeaderCredential(value, 'basic_username')].some((form) => path.includes(form) || decoded.includes(form)));
}

/** The credential part of the header value: the key, or for `basic_username` base64 of `key:`. */
export function connectionHeaderCredential(key: string, authShape: ConnectionAuthShape = 'header'): string {
  return authShape === 'basic_username' ? bytesToBase64(new TextEncoder().encode(`${key}:`)) : key;
}

async function checkApi(target: ApiCheckTarget, options: ConnectionCheckOptions): Promise<CheckedApiConnection> {
  const { connection } = target;
  if (!sendableByThisBuild(connection)) {
    const detail = 'This connection sends its key in a way this version of Chickpea does not support yet, so nothing was sent.';
    return {
      kind: 'inconclusive',
      url: '',
      detail,
      reason: (await reasons()).keyShapeUnsupportedReason(connectionCheckHost(connection)),
    };
  }
  const credential = typeof target.credential === 'string'
    ? connectionHeaderCredential(target.credential, target.authShape)
    : target.credential;
  const placement = (await import('./key-parts.ts')).apiKeyPlacement(connection, credential);
  const headers = {
    ...(placement?.headerValue === undefined ? {} : { [connection.headerName]: placement.headerValue }),
    ...placement?.keyHeaders,
  };
  const secrets = [...new Set([
    ...Object.entries(headers).flatMap(([name, value]) => [value, ...basicHeaderSecrets(name, value)]),
    ...[credential, target.credential].flat().flatMap(secretForms),
  ])].filter(Boolean).sort((left, right) => right.length - left.length);
  const request = apiCheckRequest(connection, target.credential, target.path);
  const { method } = request;
  const sent = method === 'HEAD' ? { method } : {};
  const requested = connectionCheckUrl(connection, request.path);
  if (!placement) {
    const detail = 'The key doesn\'t fill every field this connection sends, so nothing was sent.';
    return { kind: 'inconclusive', url: '', detail, reason: (await reasons()).apiNotCheckedReason(connectionCheckHost(connection), detail, 'Enter each value this connection sends, then check it again.'), ...sent };
  }
  if (requested === undefined) {
    const detail = 'This connection has no host, so nothing was sent.';
    return {
      kind: 'inconclusive',
      url: '',
      detail,
      reason: (await reasons()).apiNotCheckedReason(undefined, detail, 'Add the API\'s host to the connection, then check it again.'),
    };
  }
  const url = redactConnectionText(requested, secrets);
  const host = connectionCheckHost(connection);
  if (!connection.allowedMethods.some((allowed) => allowed.toUpperCase() === method)) {
    return {
      kind: 'inconclusive',
      url,
      detail: 'This connection does not allow GET requests, so nothing was sent.',
      reason: (await reasons()).apiNotCheckedReason(
        host,
        'This connection doesn\'t allow reads, so Chickpea couldn\'t check the key.',
        'Chickpea checks a key with one GET, and this connection allows none. Test the key with a real request the connection allows, and tell the person the check could not run.',
      ),
    };
  }
  // The check's own scopes hold only its one read method, so neither it nor a redirect can write.
  const fetch = await createConnectionScopedFetch(apiScopesOf(connection).map((scope) => ({
    allowedHosts: scope.hosts,
    pathPrefixes: scope.pathPrefixes,
    headerName: connection.headerName,
    ...placement,
    allowedMethods: [method],
    ...(target.authorize ? { authorize: target.authorize } : {}),
  })), {
    cloudflare: options.cloudflare ?? isCloudflareTarget(),
    timeoutMs: options.timeoutMs ?? CONNECTION_CHECK_TIMEOUT_MS,
  });
  if (!fetch) {
    const detail = 'Chickpea could not prepare a request for this connection.';
    return { kind: 'inconclusive', url, detail, reason: (await reasons()).apiNotCheckedReason(host, detail, 'Try the check once more.'), ...sent };
  }
  let result: Awaited<ReturnType<typeof fetch>>;
  try {
    // A fenced check follows each redirect itself, so its fence is asked again before the key goes to the next address.
    const send = (address: string) =>
      fetch(address, { method, headers: { accept: 'application/json' }, followRedirects: !target.authorize });
    result = await send(requested);
    for (let hop = 0, at = requested; target.authorize && REDIRECT_STATUSES.has(result.status) && result.headers.location; hop += 1) {
      if (hop === MAX_CHECK_REDIRECTS) throw Object.assign(new Error('The check was redirected too many times.'), { name: 'TooManyRedirectsError' });
      at = new URL(result.headers.location, at).href;
      result = await send(at);
    }
  } catch (error) {
    const { apiNotCheckedReason, apiUnreachableReason } = await reasons();
    return connectionFetchFailureReason(error) === 'failed'
      ? { kind: 'unreachable', url, detail: 'The request did not complete (network error or timeout).', reason: apiUnreachableReason(host), ...sent }
      : {
          kind: 'inconclusive',
          url,
          detail: 'The request left this connection\'s hosts and paths, so Chickpea stopped it.',
          reason: apiNotCheckedReason(
            host,
            'Chickpea stopped its check because it would have left this connection\'s addresses.',
            'The request would have gone outside the connection\'s hosts and path prefixes, usually through a redirect. Check with a path that does not redirect, or use the address the service\'s docs give as the connection\'s host and prefix.',
          ),
          ...sent,
        };
  }
  const kind = statusKind(result.status);
  if (kind === 'ok') return { kind, url, status: result.status, ...sent };
  const clean = placement.query?.length ? (await import('./query-key.ts')).queryKeyCleaner(placement.query) : undefined;
  const excerpt = options.typedKey ? undefined : responseExcerpt(result.body, result.headers['content-type'], secrets, clean);
  // A challenge that echoes the key never reaches the reason, which reads its scope.
  const challenge = result.headers['www-authenticate'];
  const echoed = challenge !== undefined && secrets.some((secret) => secret.length >= 8 && challenge.includes(secret));
  const { apiAnswerReason, typedKeyReason } = await reasons();
  return {
    kind,
    url,
    status: result.status,
    detail: excerpt ?? FAILURE_DETAIL[kind],
    reason: options.typedKey
      ? typedKeyReason({ noun: 'service', status: result.status, address: url, ...(host ? { host } : {}) })
      : apiAnswerReason({
          status: result.status,
          url,
          headers: echoed ? { ...result.headers, 'www-authenticate': '' } : result.headers,
          ...(host ? { host } : {}),
          ...(excerpt ? { excerpt } : {}),
        }),
    ...sent,
  };
}

async function checkMcp(target: McpCheckTarget, options: ConnectionCheckOptions): Promise<CheckedMcpConnection> {
  try {
    const discover = options.discoverMcp ?? (await import('../config/mcp-test.ts')).discoverMcpTools;
    const listing = await discover(target.server);
    const { listingWithoutCredential } = await import('./reflected-credential.ts');
    return { kind: 'ok', tools: (await listingWithoutCredential(listing, target.server)).tools };
  } catch (error) {
    return mcpCheckFailure(error, {
      sentCredential: Object.keys(target.server.headers).length > 0 || !!target.server.query?.length || !!target.server.serverUrl,
      ...(options.typedKey ? { typedKey: true } : {}),
      ...hostOf(target.server.url),
    });
  }
}

/** A failed MCP check, from discovery or from resolving its credential first; never the server's own text. */
export async function mcpCheckFailure(
  error: unknown,
  context: McpReasonContext = {},
): Promise<Exclude<CheckedMcpConnection, { kind: 'ok' }>> {
  const reason = (await reasons()).mcpFailureReason(error, context);
  if (error instanceof McpOAuthError && error.code === 'reauthorization_required') {
    return { kind: 'key_rejected', detail: 'This connection needs OAuth authorization.', reason };
  }
  const status = mcpTransportStatus(error);
  const kind = status === undefined ? MCP_FAILURES[classifyMcpError(error)] : statusKind(status);
  return {
    kind: kind === 'ok' ? 'inconclusive' : kind,
    ...(status === undefined ? {} : { status }),
    detail: safeMcpFailureText(error),
    reason,
  };
}

function hostOf(url: string): { host?: string } {
  try {
    return { host: new URL(url).host };
  } catch {
    return {};
  }
}

function statusKind(status: number): ApiConnectionCheck['kind'] {
  if (status >= 200 && status < 300) return 'ok';
  if (status >= 500) return 'unreachable';
  return STATUS_FAILURES[status] ?? 'inconclusive';
}

function responseExcerpt(
  body: Uint8Array,
  contentType: string | undefined,
  secrets: readonly string[],
  clean: ((text: string) => string) | undefined,
): string | undefined {
  if (!/json|text\/plain/i.test(contentType ?? '')) return undefined;
  // redactConnectionText leaves secrets under 8 characters in place.
  if (secrets.some((secret) => secret.length > 0 && secret.length < 8)) return undefined;
  let text = new TextDecoder().decode(body.subarray(0, EXCERPT_WINDOW_BYTES));
  if (body.byteLength > EXCERPT_WINDOW_BYTES) {
    // A secret cut in half at the window's end would escape redaction.
    text = text.slice(0, Math.max(0, text.length - Math.max(...secrets.map(({ length }) => length))));
  }
  const excerpt = redactConnectionText(clean ? clean(text) : text, secrets).replace(/\s+/g, ' ').trim().slice(0, MAX_DETAIL_CHARS);
  return excerpt || undefined;
}
