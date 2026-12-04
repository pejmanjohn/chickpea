import { createCimdClientDiscovery, validateClientIdUrl, type CimdOptions } from '@better-auth/cimd';
import { APIError, getSessionFromCtx, isAPIError } from 'better-auth/api';

import { createMcpGuardedFetch, validateMcpUrl } from '../config/mcp-url.ts';
import { readBoundedRequestBody } from '../security/request-body-limit.ts';
import type { McpRegistrationThrottle } from './better-auth-backend.ts';
import { isLoopbackHost, validRedirectUri } from './mcp-oauth.ts';

type ClientDiscovery = ReturnType<typeof createCimdClientDiscovery>;
type ResolveContext = Parameters<ClientDiscovery['resolve']>[0];
type Client = NonNullable<Awaited<ReturnType<ClientDiscovery['resolve']>>>;
export type ClientMetadataFetch = CimdOptions['fetchClientMetadataResource'];

/**
 * Whether a client ID is the URL of a metadata document Chickpea may fetch:
 * Better Auth's client ID rules (HTTPS, an explicit path, no credentials,
 * dot segment or fragment, no private or reserved host), the MCP egress
 * guard's (no internal or bare hostname), a DNS name for the consent page to
 * show rather than an IP address, written as URL parsing writes it with no
 * trailing dot, so one document has one client ID and no control character
 * reaches a log, and off Chickpea's own origin, which it would fetch itself.
 * Any other client ID is an unknown client, before any throttle, fetch
 * permit, write or fetch.
 */
export function isClientMetadataDocumentUrl(clientId: string, ownOrigin: string): boolean {
  if (validateClientIdUrl(clientId) !== null || !validateMcpUrl(clientId).ok) return false;
  const url = new URL(clientId);
  return url.href === clientId && !url.hostname.endsWith('.') && !IP_ADDRESS_HOST.test(url.hostname) &&
    url.origin !== new URL(ownOrigin).origin;
}

// URL parsing writes every IPv4 form as dotted decimal and brackets IPv6.
const IP_ADDRESS_HOST = /^(?:\[.*\]|[\d.]+)$/;

/** A client's published key set as last fetched: the body Better Auth parses, and when. */
interface FetchedKeySet {
  body: string;
  contentType: string;
  fetchedAt: number;
}

/**
 * One transport's discovery, the stored clients whose last fetch could not
 * reach their document, and those whose last fetch failed any other way,
 * most often a document refusing them. Nothing stands in for those until a
 * fetch succeeds again. `keySets` holds key sets by their exact `jwks_uri`.
 * All are this isolate's memory only.
 */
interface TransportState {
  discovery: ClientDiscovery;
  unreachable: Set<string>;
  refused: Set<string>;
  keySets: Map<string, FetchedKeySet>;
}

const MAX_REMEMBERED_CLIENTS = 1_000;
/** With MAX_KEY_SET_BYTES, at most 1 MiB of key sets per isolate. */
const MAX_REMEMBERED_KEY_SETS = 64;
/** How long a key set serves without a fetch: ChatGPT publishes its own with max-age=300. */
const KEY_SET_FRESH_MS = 5 * 60_000;
/** How long a key set serves while its URL cannot be fetched. */
const KEY_SET_STALE_MS = 10 * 60_000;
/** How soon after a fetch an assertion naming an unknown key fetches the set again. */
const KEY_SET_REFETCH_COOLDOWN_MS = 30_000;
const MAX_KEY_SET_BYTES = 16 * 1024;
const JSON_MEDIA_TYPE = /^application\/(?:[-\w.]+\+)?json\s*(?:;|$)/i;
/** How long after its document last answered a stored client stands in for a document it cannot reach. */
const STORED_CLIENT_STAND_IN_MS = 24 * 60 * 60_000;
/** How long after its document last answered a stored client stands in while the fetch budget is spent. */
const SPENT_BUDGET_STAND_IN_MS = 60 * 60_000;
let guardedFetch: ClientMetadataFetch | undefined;
const transports = new WeakMap<ClientMetadataFetch, TransportState>();

interface NewClientGate {
  throttle?: McpRegistrationThrottle | undefined;
  admitPending(): Promise<boolean>;
}

/**
 * Sign-in for a client whose `client_id` is the HTTPS URL of its Client ID
 * Metadata Document (MCP 2026-07-28), whoever publishes it. The discovery
 * matches only a client ID isClientMetadataDocumentUrl accepts, and Better
 * Auth asks it before resolving a client, so any other client ID is an
 * unknown client: never fetched, throttled or stored. Better Auth fetches
 * the document over `fetchClientMetadataResource`, by default the MCP
 * connection guard: public HTTPS hosts only, every DNS answer checked and
 * pinned on Node, no redirect followed. The plugin adds a 5-second timeout,
 * a 5 KB JSON-only body and the MCP profile's required fields. A document
 * client is public or signs its token requests with a key published on its
 * own client ID's origin, and redirects as a registered one must; a refused
 * new one is not kept. A document may list a redirect off its own host, but
 * no request may use one: the code goes only to loopback or the client ID's
 * host, which the consent page names. A native app signs in only on loopback.
 *
 * Better Auth is built per request, so the discovery, which caches documents
 * and budgets fetches per origin, is kept per transport for the isolate.
 * Storing a client the database does not hold yet first passes `gate`: the
 * per-source limit and the bound on clients no one consented to that dynamic
 * registration has. A stored client no one has consented to still passes the
 * per-source limit at every lookup, so its document cannot be fetched again
 * faster than that limit allows; one someone consented to never does.
 *
 * A stored client's document is fetched again once its cached copy lapses.
 * When that fetch cannot reach the document, the stored client stands for up
 * to a day after the document last answered, so an outage at the client's
 * host does not sign its users out. While the fetch budget is spent, a stored
 * client stands in for an hour after its document last answered, and only
 * for a person who has consented to it, so strangers who spend the budget
 * cannot sign that person out. A document that answers still replaces the
 * stored client, or refuses it; after a refusal this isolate lets nothing
 * stand in until the document answers well again.
 */
export function clientMetadataDiscovery(
  fetchClientMetadataResource: ClientMetadataFetch | undefined,
  gate: NewClientGate,
  ownOrigin: string,
): ClientDiscovery {
  // One function for the isolate, since the state above is kept per transport, but a guarded fetch per call: with a
  // SECRET_EGRESS binding a guarded fetch holds an RPC session, and a session ends with the request that opened it.
  const transport = fetchClientMetadataResource ??
    (guardedFetch ??= ((input, init) =>
      createMcpGuardedFetch({ followRedirects: false })(input, init)) as NonNullable<ClientMetadataFetch>);
  const { discovery, unreachable, refused, keySets } = transports.get(transport) ?? createState(transport);
  return {
    ...discovery,
    fetchClientMetadataResource: keySetFetch(transport, keySets),
    matches: (clientId) => isClientMetadataDocumentUrl(clientId, ownOrigin),
    async resolve(ctx, clientId, existing) {
      // Better Auth asks `matches` first; asking again keeps the throttle, the
      // pending bound and the plugin's fetch permit behind the URL check
      // whatever order it calls in.
      if (!isClientMetadataDocumentUrl(clientId, ownOrigin)) return null;
      const source = ctx.request ?? new Request(ctx.context.baseURL, { headers: ctx.headers ?? {} });
      if (!existing) {
        await assertSourceAdmitted(gate, source);
        await assertPendingAdmitted(gate);
        const created = await discovery.resolve(ctx, clientId, null);
        const refusal = created && registrationRefusal(created);
        if (refusal) {
          await ctx.context.adapter.delete({ model: 'oauthClient', where: [{ field: 'clientId', value: clientId }] });
          throw refusal;
        }
        unreachable.delete(clientId);
        refused.delete(clientId);
        assertNativeAppOnLoopback(ctx, created);
        assertRedirectOnNamedHost(ctx, created);
        return created;
      }
      const consentedByAnyone = Boolean(await ctx.context.adapter.findOne({
        model: 'oauthConsent', where: [{ field: 'clientId', value: clientId }],
      }));
      if (!consentedByAnyone) await assertSourceAdmitted(gate, source);
      let client: Client | null;
      try {
        client = await discovery.resolve(ctx, clientId, existing);
        unreachable.delete(clientId);
        refused.delete(clientId);
      } catch (error) {
        const failure = readFailure(error);
        if (failure === undefined) {
          unreachable.delete(clientId);
          remember(refused, clientId);
          ctx.context.logger.warn(`Client metadata lookup failed; nothing stands in until its document answers: ${clientId}`);
        }
        if (refused.has(clientId)) throw error;
        // The plugin rewrites updatedAt each time the document answers, changed or not.
        const sinceAnswered = Date.now() - (existing.updatedAt?.getTime() ?? 0);
        // The plugin declines a fetch for a second after a failed one, or when
        // its budget is spent; a decline stands in for the last fetch's
        // outcome. Otherwise a decline lets the stored client stand in, for an
        // hour, only for a person who consented to it.
        const lastFetchUnreachable = failure === 'unreachable' || (failure === 'declined' && unreachable.has(clientId));
        const declinedStandIn = !lastFetchUnreachable && failure === 'declined' &&
          sinceAnswered <= SPENT_BUDGET_STAND_IN_MS && await requesterConsented(ctx, clientId);
        if (!lastFetchUnreachable && !declinedStandIn) {
          unreachable.delete(clientId);
          throw error;
        }
        if (lastFetchUnreachable) {
          remember(unreachable, clientId);
          if (sinceAnswered > STORED_CLIENT_STAND_IN_MS) {
            ctx.context.logger.warn(`Client metadata document unreachable for over a day; refusing the stored client: ${clientId}`);
            throw error;
          }
        }
        const why = lastFetchUnreachable ? 'unreachable' : 'not fetched, the fetch budget is spent';
        ctx.context.logger.warn(`Client metadata document ${why}; using the stored client: ${clientId}`);
        client = existing;
      }
      const refusal = client && registrationRefusal(client);
      if (refusal) throw refusal;
      assertNativeAppOnLoopback(ctx, client);
      assertRedirectOnNamedHost(ctx, client);
      return client;
    },
  };
}

/**
 * In practice a desktop app's HTTPS redirect is a page that relays the code
 * to wherever the request's state points. VS Code's `https://vscode.dev/redirect`
 * forwards it to vscode.dev and github.dev hosts as well as this computer,
 * and a codespace's `<name>.github.dev` host belongs to whoever made it. So a
 * document that declares a native app signs in only on loopback (RFC 8252
 * section 7.3). This refuses the request, not the client, which still signs
 * in on its loopback port.
 */
function assertNativeAppOnLoopback(ctx: ResolveContext, client: Client | null): void {
  const redirectUri: unknown = (ctx.query as Record<string, unknown> | undefined)?.redirect_uri;
  if (client?.applicationType !== 'native' || typeof redirectUri !== 'string') return;
  const url = URL.parse(redirectUri);
  if (url?.protocol === 'http:' && isLoopbackHost(url.hostname)) return;
  throw new APIError('BAD_REQUEST', {
    error: 'invalid_request',
    error_description: 'a native app signs in only through an HTTP redirect_uri on a loopback host (127.0.0.1, localhost or [::1], any port), not a web page that relays the code',
  });
}

/**
 * Where Better Auth asks for a client while handling a request for a code:
 * authorize, and consent and continue, which resume a signed authorization
 * request. Each puts that request's parameters in `ctx.query` first.
 */
const AUTHORIZATION_PATHS: ReadonlySet<string> = new Set(['/oauth2/authorize', '/oauth2/consent', '/oauth2/continue']);

/**
 * The code goes only where the consent page says: this computer, or the
 * client ID's host, which its Domain row names. A document may list other
 * redirects, as Cursor's lists grok.com; no request may use one. A request
 * for a code carries its redirect_uri in `ctx.query`, and a token request in
 * `ctx.body`. Better Auth's schema lets an authorization request leave it
 * out, so for such a client one that does is refused. A client whose every
 * redirect is on its own host or loopback is not checked. This refuses the
 * request, not the client, which still signs in on loopback or its own host.
 */
function assertRedirectOnNamedHost(ctx: ResolveContext, client: Client | null): void {
  if (!client) return;
  const clientHost = new URL(client.clientId).hostname;
  if ((client.redirectUris ?? []).every((uri) => redirectsToNamedHost(uri, clientHost))) return;
  const sent = [ctx.query, ctx.body].flatMap((parameters: unknown) => {
    const value = typeof parameters === 'object' && parameters !== null
      ? (parameters as Record<string, unknown>).redirect_uri
      : undefined;
    return value === undefined ? [] : [value];
  });
  const missing = sent.length === 0 && AUTHORIZATION_PATHS.has(ctx.path);
  if (!missing && sent.every((value) => typeof value === 'string' && redirectsToNamedHost(value, clientHost))) return;
  throw new APIError('BAD_REQUEST', {
    error: 'invalid_request',
    error_description: 'redirect_uri must be on the client ID\'s host or a subdomain of it, or on a loopback host, the only places the consent page says the code may go',
  });
}

/** A redirect a registered client may use, on a loopback host or on `clientHost` or a subdomain of it. */
function redirectsToNamedHost(uri: string, clientHost: string): boolean {
  if (!validRedirectUri(uri)) return false;
  const { hostname } = new URL(uri);
  return isLoopbackHost(hostname) || hostname === clientHost || hostname.endsWith(`.${clientHost}`);
}

/**
 * Whether the person this request acts for has consented to the client: the
 * owner of the refresh token or code at the token endpoint, otherwise the
 * signed-in person. A request that acts for no known person has not.
 */
async function requesterConsented(ctx: ResolveContext, clientId: string): Promise<boolean> {
  const userId = await requestingUserId(ctx);
  return userId !== undefined && Boolean(await ctx.context.adapter.findOne({
    model: 'oauthConsent', where: [{ field: 'clientId', value: clientId }, { field: 'userId', value: userId }],
  }));
}

async function requestingUserId(ctx: ResolveContext): Promise<string | undefined> {
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  if (body.grant_type === 'refresh_token' && typeof body.refresh_token === 'string') {
    const token = await ctx.context.adapter.findOne<{ userId?: string | null }>({
      model: 'oauthRefreshToken', where: [{ field: 'token', value: await storedTokenDigest(body.refresh_token) }],
    });
    return token?.userId ?? undefined;
  }
  if (body.grant_type === 'authorization_code' && typeof body.code === 'string') {
    const verification = await ctx.context.internalAdapter.findVerificationValue(await storedTokenDigest(body.code));
    const value: unknown = verification ? JSON.parse(verification.value) : undefined;
    const userId = value && typeof value === 'object' && 'userId' in value ? value.userId : undefined;
    return typeof userId === 'string' ? userId : undefined;
  }
  if (body.grant_type !== undefined) return undefined;
  return (await getSessionFromCtx(ctx))?.user.id;
}

/**
 * How the OAuth provider stores a refresh token or code by default: SHA-256,
 * base64url without padding. Chickpea sets no `storeTokens`, token prefix or
 * `formatRefreshToken`; with one, this finds no one, and nothing stands in.
 */
async function storedTokenDigest(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  return btoa(String.fromCharCode(...digest)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function assertSourceAdmitted(gate: NewClientGate, request: Request): Promise<void> {
  const throttled = await gate.throttle?.(request);
  if (throttled) {
    const retryAfter = throttled.headers.get('retry-after');
    throw new APIError('TOO_MANY_REQUESTS', {
      error: 'temporarily_unavailable',
      error_description: 'Too many new apps are signing in from here. Try again later.',
    }, retryAfter ? { 'retry-after': retryAfter } : undefined);
  }
}

async function assertPendingAdmitted(gate: NewClientGate): Promise<void> {
  if (!(await gate.admitPending())) {
    throw new APIError('TOO_MANY_REQUESTS', {
      error: 'temporarily_unavailable',
      error_description: 'Too many apps are waiting for sign-in approval. Try again later.',
    });
  }
}

/**
 * A document client is public, or proves itself with private_key_jwt against
 * keys published on its client ID's exact origin. Better Auth would also take
 * keys on a trusted origin, and Chickpea trusts its own, so a document could
 * otherwise name keys served by Chickpea. Then dynamic registration's redirect
 * rules (validatePublicMcpClientRegistration). A listed redirect may be off
 * the client ID's host; assertRedirectOnNamedHost keeps every request off it.
 */
function registrationRefusal(client: Client): APIError | undefined {
  const refuse = (description: string) => new APIError('BAD_REQUEST', { error: 'invalid_client', error_description: description });
  switch (client.tokenEndpointAuthMethod) {
    case 'none':
      if (client.jwks || client.jwksUri) {
        return refuse('metadata document must list no jwks or jwks_uri for token_endpoint_auth_method "none"');
      }
      break;
    case 'private_key_jwt':
      const keysUrl = client.jwksUri ? URL.parse(client.jwksUri) : null;
      if (client.jwks || keysUrl?.protocol !== 'https:' || keysUrl.origin !== new URL(client.clientId).origin) {
        return refuse('metadata document jwks_uri must be an https URL on the client ID\'s origin; inline jwks is not accepted');
      }
      break;
    default:
      return refuse('metadata document token_endpoint_auth_method must be "none" or "private_key_jwt"');
  }
  if (!(client.redirectUris ?? []).every(validRedirectUri)) {
    return refuse('metadata document redirect_uris must be HTTPS, or HTTP on a loopback host, with no wildcard, credentials or fragment');
  }
  return undefined;
}

function createState(transport: ClientMetadataFetch): TransportState {
  const state = {
    discovery: createCimdClientDiscovery({ fetchClientMetadataResource: transport, metadataProfile: 'mcp-2026-07-28' }),
    unreachable: new Set<string>(),
    refused: new Set<string>(),
    keySets: new Map<string, FetchedKeySet>(),
  };
  transports.set(transport, state);
  return state;
}

/**
 * Better Auth's key-set fetch for one Better Auth instance, which on the
 * hosted path serves one request. Better Auth keeps key sets per instance, so
 * alone it would fetch a client's keys at every token request; this keeps
 * them for the isolate. The first fetch of a URL takes a copy under five
 * minutes old. A later fetch of it in the same instance is Better Auth asking
 * again for a key the copy lacks: it reaches the network once the copy is 30
 * seconds old, so assertions naming unknown keys cannot make Chickpea fetch at
 * every request. A failed fetch takes a copy under ten minutes old. Documents
 * never come through here: the plugin fetches them over its own transport.
 */
function keySetFetch(transport: ClientMetadataFetch, keySets: Map<string, FetchedKeySet>): ClientMetadataFetch {
  const asked = new Set<string>();
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const copy = keySets.get(url);
    const age = copy ? Date.now() - copy.fetchedAt : Infinity;
    const again = asked.has(url);
    asked.add(url);
    if (copy && age < (again ? KEY_SET_REFETCH_COOLDOWN_MS : KEY_SET_FRESH_MS)) return keySetResponse(copy);
    const fetched = await fetchKeySet(transport, url, init);
    if (fetched) {
      keySets.delete(url);
      // Insertion order is fetch order, so the oldest copies lead; one past
      // the stale window never serves again.
      for (const [kept, { fetchedAt }] of keySets) {
        if (keySets.size < MAX_REMEMBERED_KEY_SETS && fetched.fetchedAt - fetchedAt < KEY_SET_STALE_MS) break;
        keySets.delete(kept);
      }
      keySets.set(url, fetched);
      return keySetResponse(fetched);
    }
    if (copy && age < KEY_SET_STALE_MS) return keySetResponse(copy);
    throw new Error('Client key set fetch failed');
  };
}

/** A key set worth keeping: a 200 in a JSON media type, at most 16 KiB, holding a non-empty `keys` array. */
async function fetchKeySet(
  transport: ClientMetadataFetch,
  url: string,
  init: RequestInit | undefined,
): Promise<FetchedKeySet | undefined> {
  try {
    const response = await transport(url, init);
    const contentType = response.headers.get('content-type') ?? '';
    if (response.status !== 200 || !JSON_MEDIA_TYPE.test(contentType)) {
      await response.body?.cancel();
      return undefined;
    }
    const read = await readBoundedRequestBody(response, MAX_KEY_SET_BYTES);
    if (!read.ok) return undefined;
    const body = new TextDecoder().decode(read.body ?? new Uint8Array());
    const parsed: unknown = JSON.parse(body);
    const keys = parsed && typeof parsed === 'object' ? (parsed as { keys?: unknown }).keys : undefined;
    if (!Array.isArray(keys) || keys.length === 0) return undefined;
    return { body, contentType, fetchedAt: Date.now() };
  } catch {
    return undefined;
  }
}

function keySetResponse({ body, contentType }: FetchedKeySet): Response {
  return new Response(body, { status: 200, headers: { 'content-type': contentType } });
}

function remember(clients: Set<string>, clientId: string): void {
  clients.delete(clientId);
  if (clients.size >= MAX_REMEMBERED_CLIENTS) clients.delete(clients.values().next().value!);
  clients.add(clientId);
}

const UNREACHABLE_DOCUMENT = /^(?:Failed to fetch metadata document|Metadata document fetch timed out|Metadata document fetch returned HTTP (?:429|5\d\d)$)/;

/**
 * Why the plugin did not resolve a stored client, when the reason allows a
 * stand-in: its fetch could not reach the document, or it declined to fetch,
 * for its pause after a failed fetch or a spent budget.
 */
function readFailure(error: unknown): 'unreachable' | 'declined' | undefined {
  if (!isAPIError(error)) return undefined;
  if (error.status === 'TOO_MANY_REQUESTS') return 'declined';
  const description = (error.body as { error_description?: unknown } | undefined)?.error_description;
  return typeof description === 'string' && UNREACHABLE_DOCUMENT.test(description) ? 'unreachable' : undefined;
}

/**
 * The host, with any non-default port, that published a client's metadata
 * document, or undefined when its client ID is not a document URL.
 */
export function clientMetadataHost(clientId: string): string | undefined {
  try {
    const url = new URL(clientId);
    return url.protocol === 'https:' ? url.host : undefined;
  } catch {
    return undefined;
  }
}
