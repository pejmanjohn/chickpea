/**
 * What is at a URL and how it wants to be connected, found before anyone is
 * asked for a key. It sends no credential, persists nothing, and never
 * registers an OAuth client: detecting dynamic registration is a read,
 * performing it would be a write to a third party.
 *
 * The probe, in order:
 * 1. A Streamable HTTP `initialize`. On success the server is open: its tools
 *    are counted to the end and the first 64 named. On a 401 the challenge,
 *    protected-resource metadata (RFC 9728) and authorization server metadata
 *    (RFC 8414 or OIDC) say how it signs in.
 * 2. On a 404, a 405 or an answer that isn't JSON-RPC, the legacy HTTP+SSE
 *    transport: a GET read only until the stream names its endpoint.
 * 3. Otherwise a plain GET says whether it is an OpenAPI document, a docs
 *    page or a JSON API. An OpenAPI or Swagger document becomes a compact
 *    digest (openapi-digest.ts). A docs page is searched for the spec it
 *    links, then at most four well-known spec paths at its origin are tried;
 *    those reads share the document's byte and time budget.
 */
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { AuthorizationServerMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';

import {
  classifyMcpError,
  mcpHttpAnswer,
  mcpProtocolTooNew,
  noteMcpDiscoveryEvidence,
  readMcpHttpAnswer,
  type McpHttpAnswer,
} from '../config/mcp-errors.ts';
import { MAX_MCP_TOOLS } from '../config/mcp-limits.ts';
import { discoverOriginAuthorizationServer } from '../config/oauth-registered-client.ts';
import { mcpClientSdk, mcpOAuthSdk } from '../config/mcp-sdk.ts';
import { createMcpGuardedFetch, validateMcpUrl, type McpGuardedFetchOptions } from '../config/mcp-url.ts';
import { hasCredentialLikeContent } from '../security/content-validation.ts';
import { BASIC_PREFIX } from './key-sending.ts';
import type { OpenApiDigest } from './openapi-digest.ts';
import {
  apiAnswerReason,
  apiNotCheckedReason,
  apiUnreachableReason,
  bearerChallenge,
  mcpFailureReason,
  oauthChallenge,
  type ConnectionReason,
} from './connection-reason.ts';

export type InspectedKind = 'mcp' | 'openapi' | 'docs' | 'api' | 'unknown';
export type InspectedAuthPlan = 'none' | 'key' | 'sign_in' | 'sign_in_needs_client' | 'unknown';
/** How Chickpea would get an OAuth client, in the MCP specification's order of preference. */
export type OAuthRegistration = 'cimd' | 'dcr' | 'needs_client';
export type InspectedTransport = 'streamable-http' | 'sse';

export interface InspectedTool {
  name: string;
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

/**
 * A custom connection as `connect_service` takes it: the frozen surface's
 * fields, plus `mcpTransport` only for a server that needs SSE.
 */
export interface SuggestedCustom {
  kind: 'mcp' | 'api';
  name: string;
  url?: string;
  auth?: 'key' | 'sign_in' | 'none';
  mcpTransport?: 'sse';
  hosts?: string[];
  /** An API from an OpenAPI document: its base path, reads only, and the header its key goes in. */
  pathPrefixes?: string[];
  methods?: Array<'GET' | 'HEAD'>;
  headerName?: string;
  headerValuePrefix?: string;
  /** The management MCP door's HTTP Basic, in place of headerName and headerValuePrefix. */
  keyFormat?: 'basic';
  /** In place of a header: the query parameter the key goes in, from an OpenAPI document. */
  keyQueryParam?: string;
  /** An API from an OpenAPI document that gets its token from its own OAuth server, in place of a key. */
  oauthGrant?: 'client_credentials' | 'authorization_code';
  oauthTokenUrl?: string;
  oauthAuthorizationUrl?: string;
  oauthScope?: string;
}

export interface ConnectionInspection {
  kind: InspectedKind;
  /** The URL as Chickpea contacted it. */
  url: string;
  mcp?: {
    /** What answered; after a 401 to initialize it is only what Chickpea tried first. */
    transport: InspectedTransport;
    /** Present only when the server answered initialize. */
    protocolVersion?: string;
    serverName?: string;
    /** How many tools it listed without a key, counted to the end. */
    toolsTotal?: number;
    /** The first 64 of them. */
    tools: InspectedTool[];
  };
  /** An OpenAPI document's digest: at the URL, or linked from the docs page there. */
  openapi?: OpenApiDigest;
  auth: {
    plan: InspectedAuthPlan;
    /** What Chickpea saw, one plain sentence each. */
    evidence: string[];
    oauth?: {
      issuer: string;
      registration: OAuthRegistration;
      scopesSupported: string[];
      /** Where the provider sends the person back; a client registered by hand lists it. */
      redirectUri?: string;
    };
  };
  /**
   * `checkPath`: for an API from an OpenAPI document, a read inside the
   * connection to check the key against. `requires` `oauth_client`: the
   * sign-in works only with an OAuth app the person registers with the
   * service, which lists `oauthApp`'s redirect URI and scopes.
   */
  suggested?: {
    custom: SuggestedCustom;
    checkPath?: string;
    requires?: Array<'oauth_client'>;
    oauthApp?: { redirectUri?: string; scopes: string[] };
  };
  problems: ConnectionReason[];
}

export interface InspectOptions {
  /** Chickpea's OAuth redirect URI, reported for a server that needs a client registered by hand. */
  redirectUri?: string;
  /** The SSRF-guarded fetch; the gauntlet passes the Workers lane. */
  createGuardedFetch?: (options: McpGuardedFetchOptions) => typeof fetch;
  /** Bounds each step; tests shorten it. */
  timeouts?: Partial<typeof TIMEOUTS>;
}

/** A URL Chickpea refuses to contact, with the sentence that says why. */
export type InspectionAdmission = { ok: true; url: string } | { ok: false; refusal: string };

const TIMEOUTS = {
  connectMs: 8_000,
  listMs: 10_000,
  metadataMs: 5_000,
  sseMs: 3_000,
  getMs: 8_000,
};
/** Counting stops here, so a huge catalog cannot hold the probe. */
const MAX_COUNTED_TOOLS = 1_000;
const MAX_TOOL_PAGES = 20;
/**
 * What one inspection reads by GET in all: the document, or a docs page and
 * the specs it leads to. JSON parses about 5 MB in 20 ms within a 32 MB
 * heap; YAML is held to 2 MB, which js-yaml parses in about 50 ms within 48 MB.
 */
const MAX_READ_BYTES = 5 * 1_048_576;
const MAX_YAML_BYTES = 2 * 1_048_576;
/** A docs page's follow-up reads: how many, and how long they take together. */
const MAX_SPEC_FOLLOW_UPS = 4;
const SPEC_FOLLOW_UP_MS = 10_000;
/** Where a service usually serves its spec, tried at a docs page's origin when the page links none. */
const WELL_KNOWN_SPEC_PATHS = ['/openapi.json', '/openapi.yaml', '/swagger.json', '/v3/api-docs'];
const SPEC_ACCEPT = 'application/json, application/yaml;q=0.9, text/yaml;q=0.9, */*;q=0.5';
const MAX_METADATA_BYTES = 262_144;
const MAX_SSE_BYTES = 16_384;
/** One MCP answer, a tools/list page included. */
const MAX_MCP_ANSWER_BYTES = 4_194_304;
/** Statuses whose answer can carry no body. */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const BARE_REFUSAL =
  'That refusal doesn\'t show whether this is an MCP server or an API that refuses every request without a key; what the person said and the service\'s docs decide.';
const PROTOCOL_TOO_NEW =
  'The server refused an MCP initialize request with MCP\'s unsupported-version error, so it is an MCP server that speaks only a newer MCP version than Chickpea does.';
const MAX_NAME = 120;
const MAX_TITLE = 160;
const MAX_ISSUER = 300;
const MAX_SCOPES = 20;
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]{1,64}$/;
/** Query parameter names that carry a credential, such as api_key, apiKey, token or sig. */
const KEY_LIKE_PARAMETER =
  /(?:^|[^a-z])(?:api[-_]?key|key|token|access[-_]?token|secret|password|passwd|pwd|auth|authorization|sig|signature|credentials?|code)s?(?:$|[^a-z])/i;

export const INSPECT_URL_REFUSAL =
  'That address looks like it carries a key or token, so Chickpea didn\'t contact it. Ask the person for the address without the secret part; a key goes through Chickpea\'s setup page, never in a URL.';

/**
 * The SSRF guard first, then the credential rule the connection guide
 * follows, widened for a URL: a key-like query parameter, or a long opaque
 * path segment or query value.
 */
export function admitInspectionUrl(raw: string): InspectionAdmission {
  const validated = validateMcpUrl(raw.trim());
  if (!validated.ok) return { ok: false, refusal: `Chickpea didn't contact that address: ${validated.reason}` };
  return credentialLikeUrl(validated.url) ? { ok: false, refusal: INSPECT_URL_REFUSAL } : { ok: true, url: validated.url };
}

export function credentialLikeUrl(raw: string): boolean {
  if (hasCredentialLikeContent(raw)) return true;
  const url = new URL(raw);
  for (const [name, value] of url.searchParams) {
    // authToken reads as auth_Token, so a camelCase name meets the same rule.
    if (KEY_LIKE_PARAMETER.test(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2'))) return true;
    if (opaqueSegment(value)) return true;
  }
  return url.pathname.split('/').some((segment) => opaqueSegment(segment));
}

/**
 * Long enough and random enough to be a token: one long run; a number or hex
 * string of 16 or more, as random bytes print, which no word, date or version
 * reaches; or a mixed letter-and-digit run in a long segment. An ID people
 * read mixes in letters past f, so a 17-character one such as appAbC123dEf456Gh
 * passes, while a UUID, which vendors' MCP URLs carry as their access, doesn't.
 */
function opaqueSegment(raw: string): boolean {
  let segment: string;
  try {
    segment = decodeURIComponent(raw);
  } catch {
    segment = raw;
  }
  const runs = segment.split(/[^A-Za-z0-9]+/);
  if (runs.some((run) => run.length >= 32 || (run.length >= 16 && /\d/.test(run) && /^[0-9A-Fa-f]+$/.test(run)))) return true;
  return segment.length >= 20 && runs.some((run) => run.length >= 8 && /\d/.test(run) && /[A-Za-z]/.test(run));
}

/** Inspect a URL `admitInspectionUrl` admitted. Never throws for what the server does. */
export async function inspectConnectionUrl(url: string, options: InspectOptions): Promise<ConnectionInspection> {
  const timeouts = { ...TIMEOUTS, ...options.timeouts };
  const createGuardedFetch = options.createGuardedFetch ?? createMcpGuardedFetch;
  const host = new URL(url).host;
  const probe = new Probe(url, host, timeouts, createGuardedFetch, options.redirectUri);
  const { fromSpec, basicChallenge, ...inspection } = await probe.run();
  if (fromSpec) return { ...inspection, suggested: fromSpec };
  const custom = suggestedCustom(inspection, basicChallenge === true);
  if (!custom) return inspection;
  const { oauth } = inspection.auth;
  return {
    ...inspection,
    suggested: inspection.auth.plan === 'sign_in_needs_client' && oauth
      ? {
          custom,
          requires: ['oauth_client'],
          oauthApp: { ...(oauth.redirectUri ? { redirectUri: oauth.redirectUri } : {}), scopes: oauth.scopesSupported },
        }
      : { custom },
  };
}

type Timeouts = typeof TIMEOUTS;
/**
 * What the probe found; an OpenAPI digest brings its own suggestion.
 * `basicChallenge`: an API answered 401 asking for HTTP Basic credentials.
 */
type Inspection = Omit<ConnectionInspection, 'suggested'> & { fromSpec?: ConnectionInspection['suggested']; basicChallenge?: true };

/** What a failed `initialize` said, read from the HTTP answer the SDK threw on. */
type StreamableOutcome =
  | { kind: 'open'; inspection: Inspection }
  | { kind: 'challenge'; answer: McpHttpAnswer }
  | { kind: 'not_mcp'; status?: number }
  | { kind: 'stop'; problem: ConnectionReason }
  /** An MCP server that refused the MCP version Chickpea speaks. */
  | { kind: 'too_new'; problem: ConnectionReason };

class Probe {
  /** What GETs may still read, shared by a docs page and the specs it leads to. */
  private bytesLeft = MAX_READ_BYTES;

  constructor(
    private readonly url: string,
    private readonly host: string,
    private readonly timeouts: Timeouts,
    private readonly createGuardedFetch: (options: McpGuardedFetchOptions) => typeof fetch,
    private readonly redirectUri: string | undefined,
  ) {}

  async run(): Promise<Inspection> {
    const streamable = await this.streamable();
    switch (streamable.kind) {
      case 'open':
        return streamable.inspection;
      case 'challenge': {
        const auth = await this.auth(streamable.answer, 'initialize');
        if (auth.plan !== 'key') return this.mcp('streamable-http', auth);
        // Only OAuth metadata marks a refusal as an MCP server's: an API that
        // refuses every request without a key answers initialize the same way.
        return { kind: 'unknown', url: this.url, auth: { ...auth, evidence: [...auth.evidence, BARE_REFUSAL] }, problems: [] };
      }
      case 'stop':
        return this.unknown([streamable.problem]);
      case 'too_new':
        return {
          ...this.mcp('streamable-http', { plan: 'unknown', evidence: [PROTOCOL_TOO_NEW] }),
          problems: [streamable.problem],
        };
      case 'not_mcp':
        break;
    }
    const sse = await this.sse();
    if (sse) return sse;
    return this.classify(streamable.status);
  }

  private fetch(signal: AbortSignal, sameOrigin: boolean): typeof fetch {
    return this.createGuardedFetch({ signal, ...(sameOrigin ? { allowedOrigin: new URL(this.url).origin } : {}) });
  }

  private mcp(transport: InspectedTransport, auth: Inspection['auth'], extra: Partial<NonNullable<Inspection['mcp']>> = {}): Inspection {
    return { kind: 'mcp', url: this.url, mcp: { transport, tools: [], ...extra }, auth, problems: [] };
  }

  private unknown(problems: ConnectionReason[], evidence: string[] = []): Inspection {
    return { kind: 'unknown', url: this.url, auth: { plan: 'unknown', evidence }, problems };
  }

  /** Step 1: initialize over Streamable HTTP, then count the tools of an open server. */
  private async streamable(): Promise<StreamableOutcome> {
    const sdk = await mcpClientSdk.load();
    const controller = new AbortController();
    const guarded = this.fetch(controller.signal, true);
    // The SDK's errors keep the status but drop the headers that say why. Only
    // requests count: the stream the SDK opens with a GET may refuse first.
    const seen: { failed: McpHttpAnswer | undefined } = { failed: undefined };
    const fetch: typeof globalThis.fetch = async (request, init) => {
      const response = await guarded(request, init);
      const method = init?.method ?? (request instanceof Request ? request.method : 'GET');
      if (!response.ok && method === 'POST' && !seen.failed) {
        // The headers first, so a body that stalls still leaves them.
        seen.failed = mcpHttpAnswer(response);
        seen.failed = await readMcpHttpAnswer(response);
      }
      return byteLimited(response, MAX_MCP_ANSWER_BYTES);
    };
    const transport = new sdk.StreamableHTTPClientTransport(new URL(this.url), { fetch });
    const client = new sdk.Client({ name: 'chickpea', version: '1' }, {
      jsonSchemaValidator: new sdk.CfWorkerJsonSchemaValidator(),
    });
    try {
      try {
        await deadline(client.connect(transport as Parameters<Client['connect']>[0]), this.timeouts.connectMs, controller);
      } catch (error) {
        return this.connectFailed(error, seen.failed);
      }
      const version = client.getServerVersion();
      const protocolVersion = (transport as { protocolVersion?: string }).protocolVersion;
      const identity = {
        ...(protocolVersion ? { protocolVersion: bounded(protocolVersion, 40)! } : {}),
        ...(version?.name ? { serverName: bounded(version.name, MAX_NAME)! } : {}),
      };
      seen.failed = undefined;
      try {
        const listed = await deadline(listAllTools(client), this.timeouts.listMs, controller);
        return {
          kind: 'open',
          inspection: this.mcp('streamable-http', {
            plan: 'none',
            evidence: [
              'The server answered an MCP initialize request without a key.',
              ...(listed.stopped ? [`It lists more than ${MAX_COUNTED_TOOLS} tools; Chickpea stopped counting there.`] : []),
            ],
          }, { ...identity, toolsTotal: listed.total, tools: listed.tools }),
        };
      } catch (error) {
        // Some servers answer initialize openly and ask for a sign-in only to list tools.
        // Read through a cast: the compiler can't see the fetch above set it again.
        const answer = seen.failed as McpHttpAnswer | undefined;
        if (answer?.status === 401) {
          return { kind: 'open', inspection: this.mcp('streamable-http', await this.auth(answer, 'tools/list'), identity) };
        }
        return {
          kind: 'open',
          inspection: {
            ...this.mcp('streamable-http', { plan: 'unknown', evidence: ['The server answered an MCP initialize request without a key, but its tool list failed.'] }, identity),
            problems: [mcpFailureReason(error, { host: this.host, sentCredential: false })],
          },
        };
      }
    } finally {
      controller.abort();
      await client.close().catch(() => undefined);
    }
  }

  private connectFailed(error: unknown, answer: McpHttpAnswer | undefined): StreamableOutcome {
    if (answer) noteMcpDiscoveryEvidence(error, { stage: 'connect', answer });
    if (mcpProtocolTooNew(error)) {
      return { kind: 'too_new', problem: mcpFailureReason(error, { host: this.host, sentCredential: false }) };
    }
    if (answer?.status === 401) return { kind: 'challenge', answer };
    if (answer?.status === 403 && bearerChallenge(answer.wwwAuthenticate)?.has('resource_metadata')) return { kind: 'challenge', answer };
    if (answer && (answer.status === 429 || answer.status >= 500)) {
      const failure = Object.assign(new Error(`HTTP ${answer.status}`), { code: answer.status });
      noteMcpDiscoveryEvidence(failure, { stage: 'connect', answer });
      return { kind: 'stop', problem: mcpFailureReason(failure, { host: this.host, sentCredential: false }) };
    }
    const status = answer?.status;
    if (status === undefined) {
      const code = classifyMcpError(error);
      if (code === 'network' || code === 'timeout' || code === 'blocked_url') {
        return { kind: 'stop', problem: mcpFailureReason(error, { host: this.host, sentCredential: false }) };
      }
    }
    return { kind: 'not_mcp', ...(status === undefined ? {} : { status }) };
  }

  /**
   * A 401 or an OAuth challenge: protected-resource metadata, then the
   * authorization server's. Without protected-resource metadata, the
   * origin's own authorization server metadata, as a sign-in reads it. That
   * is the whole origin's, so it means a sign-in only when the challenge
   * names OAuth too: a key-protected server or API beside an OAuth app on
   * the same host refuses the same way.
   */
  private async auth(answer: McpHttpAnswer, request: 'initialize' | 'tools/list' | 'the SSE stream'): Promise<Inspection['auth']> {
    const challenge = bearerChallenge(answer.wwwAuthenticate);
    const scheme = /^\s*([A-Za-z0-9!#$%&'*+.^_`|~-]+)/.exec(answer.wwwAuthenticate ?? '')?.[1];
    const evidence = [
      `The server answered ${answer.status} to ${request === 'the SSE stream' ? 'a GET of the SSE stream' : `an MCP ${request} request`} with ${
        answer.wwwAuthenticate === undefined ? 'no challenge'
          : challenge?.has('resource_metadata') ? 'a Bearer challenge that names protected-resource metadata'
          : `a ${bounded(scheme, 20) ?? 'malformed'} challenge`
      }.`,
    ];
    const sdk = await mcpOAuthSdk.load();
    const resourceMetadataUrl = challenge?.get('resource_metadata');
    const resource = await this.metadata((fetchFn) => sdk.discoverOAuthProtectedResourceMetadata(
      this.url,
      resourceMetadataUrl && validateMcpUrl(resourceMetadataUrl).ok ? { resourceMetadataUrl } : {},
      fetchFn,
    ));
    if (!resource) {
      const atOrigin = await this.metadata((fetchFn) => discoverOriginAuthorizationServer(this.url, fetchFn));
      if (!atOrigin) {
        evidence.push('It publishes no OAuth metadata, so it takes a key.');
        return { plan: 'key', evidence };
      }
      if (!namesOAuth(answer.wwwAuthenticate)) {
        evidence.push('It publishes no protected-resource metadata and its challenge doesn\'t name OAuth. Its origin publishes OAuth authorization server metadata, which may be another service\'s on the same host; a sign-in works only if this server takes that service\'s tokens.');
        return { plan: 'key', evidence };
      }
      evidence.push('It publishes no protected-resource metadata, but its challenge names OAuth and its origin publishes its own authorization server metadata, as older MCP servers did, so Chickpea signs in there.');
      return this.signIn(evidence, atOrigin.metadata, atOrigin.metadata.scopes_supported);
    }
    const authorizationServer = resource.authorization_servers?.[0];
    const metadata = authorizationServer && validateMcpUrl(authorizationServer).ok
      ? await this.metadata((fetchFn) => sdk.discoverAuthorizationServerMetadata(authorizationServer, { fetchFn }))
      : undefined;
    if (!metadata) {
      evidence.push('Its protected-resource metadata names no authorization server Chickpea could read.');
      return { plan: 'unknown', evidence };
    }
    return this.signIn(evidence, metadata, resource.scopes_supported ?? metadata.scopes_supported);
  }

  /** A sign-in at this authorization server, by the registration it offers. */
  private signIn(evidence: string[], metadata: AuthorizationServerMetadata, scopesSupported: unknown): Inspection['auth'] {
    const registration: OAuthRegistration = metadata.client_id_metadata_document_supported === true ? 'cimd'
      : metadata.registration_endpoint ? 'dcr' : 'needs_client';
    evidence.push({
      cimd: 'Its authorization server accepts client ID metadata documents, so Chickpea can sign in with its own.',
      dcr: 'Its authorization server offers dynamic client registration, so Chickpea can register itself when the person signs in.',
      needs_client: 'Its authorization server offers neither client ID metadata documents nor dynamic registration, so an OAuth app must be registered with the service first.',
    }[registration]);
    return {
      plan: registration === 'needs_client' ? 'sign_in_needs_client' : 'sign_in',
      evidence,
      oauth: {
        issuer: bounded(metadata.issuer, MAX_ISSUER) ?? '',
        registration,
        scopesSupported: scopes(scopesSupported),
        ...(this.redirectUri ? { redirectUri: this.redirectUri } : {}),
      },
    };
  }

  /** One metadata document through the guarded fetch, or undefined when it is missing or unreadable. */
  private async metadata<T>(read: (fetchFn: typeof fetch) => Promise<T | undefined>): Promise<T | undefined> {
    const controller = new AbortController();
    try {
      return await deadline(read(cappedBodies(this.fetch(controller.signal, false))), this.timeouts.metadataMs, controller);
    } catch {
      return undefined;
    } finally {
      controller.abort();
    }
  }

  /** Step 2: the legacy HTTP+SSE transport, read only until it names its endpoint. */
  private async sse(): Promise<Inspection | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('SSE probe timeout')), this.timeouts.sseMs);
    try {
      const response = await this.fetch(controller.signal, true)(this.url, { headers: { accept: 'text/event-stream' } });
      // Any API answers a GET with 401; only an MCP sign-in challenge says this one is a server.
      const answer = mcpHttpAnswer(response);
      if (response.status === 401 && bearerChallenge(answer.wwwAuthenticate)?.has('resource_metadata')) {
        await cancel(response);
        return this.mcp('sse', await this.auth(answer, 'the SSE stream'));
      }
      const type = response.headers.get('content-type') ?? '';
      if (!response.ok || !/^text\/event-stream\b/i.test(type) || !response.body) {
        await cancel(response);
        return undefined;
      }
      if (!await namesEndpoint(response.body)) return undefined;
      return this.mcp('sse', {
        plan: 'none',
        evidence: ['The server opened an SSE stream without a key and named its message endpoint, so it speaks the older HTTP+SSE transport.'],
      });
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  /** Step 3: not MCP. One GET says what it is. */
  private async classify(postStatus: number | undefined): Promise<Inspection> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('GET timeout')), this.timeouts.getMs);
    const notMcp = `It is not an MCP server: an MCP initialize request ${postStatus === undefined ? 'got an answer that isn\'t JSON-RPC' : `answered ${postStatus}`}, and it opened no SSE stream.`;
    try {
      let response: Response;
      try {
        response = await this.fetch(controller.signal, true)(this.url, {
          headers: { accept: 'application/json, application/yaml;q=0.9, text/yaml;q=0.9, text/html;q=0.8, */*;q=0.5' },
        });
      } catch (error) {
        return classifyMcpError(error) === 'blocked_url'
          ? this.unknown([mcpFailureReason(error, { host: this.host, sentCredential: false })], [notMcp])
          : this.unknown([apiUnreachableReason(this.host)], [notMcp]);
      }
      const type = (response.headers.get('content-type') ?? '').toLowerCase();
      if (response.status === 401 || response.status === 403) {
        const answer = mcpHttpAnswer(response);
        await cancel(response);
        const scheme = /^\s*([A-Za-z0-9!#$%&'*+.^_`|~-]+)/.exec(answer.wwwAuthenticate ?? '')?.[1];
        return {
          kind: type.includes('json') ? 'api' : 'unknown',
          url: this.url,
          auth: {
            plan: response.status === 401 ? 'key' : 'unknown',
            evidence: [notMcp, `A GET answered ${response.status}${scheme ? ` with a ${bounded(scheme, 20)} challenge` : ''}, so it wants a credential${response.status === 403 ? ' or refuses Chickpea' : ''}.`],
          },
          problems: [],
          ...(response.status === 401 && scheme?.toLowerCase() === 'basic' ? { basicChallenge: true as const } : {}),
        };
      }
      if (!response.ok) {
        const answer = mcpHttpAnswer(response);
        await cancel(response);
        return this.unknown([apiAnswerReason({
          status: response.status,
          host: this.host,
          url: this.url,
          headers: answer.retryAfter ? { 'retry-after': answer.retryAfter } : {},
        })], [notMcp]);
      }
      let read: BoundedRead;
      try {
        read = await readBounded(response, this.bytesLeft);
      } catch {
        return this.unknown([apiUnreachableReason(this.host)], [notMcp]);
      }
      this.bytesLeft -= read.bytes;
      const body = read.text;
      // A JSON spec served as text/html is still a spec.
      const html = (type.includes('html') && !/^\s*[[{]/.test(body)) || /^\s*(?:<!doctype html|<html)/i.test(body);
      if (!html) {
        const parsed = await parseDocument(read, type);
        if (parsed.kind === 'too_large') {
          return looksLikeSpec(body)
            ? { kind: 'openapi', url: this.url, auth: { plan: 'unknown', evidence: [notMcp] }, problems: [tooLarge(this.host, parsed.yaml)] }
            : this.unknown([tooLarge(this.host, parsed.yaml)], [notMcp]);
        }
        const { isOpenApiDocument } = await import('./openapi-digest.ts');
        if (isOpenApiDocument(parsed.document)) return this.openapi(parsed.document, this.url, [notMcp]);
        if (parsed.document !== undefined && (type.includes('json') || /^\s*[[{]/.test(body))) {
          return {
            kind: 'api',
            url: this.url,
            auth: { plan: 'unknown', evidence: [notMcp, 'A GET answered with JSON without a key; its docs say whether other endpoints take one.'] },
            problems: [],
          };
        }
        return this.unknown([], [notMcp, 'A GET answered with something that is neither JSON nor a web page.']);
      }
      return this.docs(body, notMcp);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  /** An OpenAPI document's digest, read at `specUrl`. */
  private async openapi(document: Record<string, unknown>, specUrl: string, evidence: string[], kind: 'openapi' | 'docs' = 'openapi'): Promise<Inspection> {
    const { digestOpenApi } = await import('./openapi-digest.ts');
    const digested = digestOpenApi(document, specUrl, this.url);
    return {
      kind,
      url: this.url,
      openapi: digested.digest,
      // A person's sign-in needs the app they register with the service, as an MCP server that registers no client does.
      auth: {
        plan: digested.suggested?.signIn ? 'sign_in_needs_client' : digested.keyScheme ? 'key' : 'unknown',
        evidence: [...evidence, ...digested.evidence],
      },
      problems: digested.problems,
      ...(digested.suggested ? { fromSpec: this.specSuggestion(digested.suggested) } : {}),
    };
  }

  /**
   * A spec's suggestion as connect_service takes it. An API whose person
   * signs in needs their own OAuth app, which lists Chickpea's fixed API
   * callback, beside the MCP one (U8 C3).
   */
  private specSuggestion(
    { signIn, ...suggested }: NonNullable<Awaited<ReturnType<typeof import('./openapi-digest.ts').digestOpenApi>>['suggested']>,
  ): NonNullable<ConnectionInspection['suggested']> {
    if (!signIn) return suggested;
    const redirectUri = this.redirectUri && URL.canParse(this.redirectUri)
      ? new URL('/oauth/api/callback', this.redirectUri).href
      : undefined;
    return { ...suggested, requires: ['oauth_client'], oauthApp: { ...(redirectUri ? { redirectUri } : {}), scopes: signIn.scopes } };
  }

  /**
   * A docs page: the spec it links, then the well-known spec paths at its
   * origin, at most four reads in all within the inspection's byte budget
   * and one deadline. The first OpenAPI document found is digested.
   */
  private async docs(html: string, notMcp: string): Promise<Inspection> {
    const evidence = [notMcp, 'It is a web page, such as API docs.'];
    const page = new URL(this.url);
    const candidates = [...specLinks(html, page), ...WELL_KNOWN_SPEC_PATHS.map((path) => new URL(path, page.origin).href)]
      .filter((candidate, index, all) => all.indexOf(candidate) === index && candidate !== this.url && admitInspectionUrl(candidate).ok)
      .slice(0, MAX_SPEC_FOLLOW_UPS);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('spec search timeout')), SPEC_FOLLOW_UP_MS);
    try {
      for (const candidate of candidates) {
        if (this.bytesLeft <= 0) break;
        const found = await this.readSpec(candidate, controller.signal);
        if (found.kind === 'spec') {
          return this.openapi(found.document, candidate, [...evidence, `It links to an OpenAPI document${new URL(candidate).origin === page.origin ? '' : ` at ${new URL(candidate).host}`}, or serves one at a usual path.`], 'docs');
        }
        if (found.kind === 'too_large') {
          return { kind: 'docs', url: this.url, auth: { plan: 'unknown', evidence }, problems: [tooLarge(new URL(candidate).host, found.yaml)] };
        }
        if (controller.signal.aborted) break;
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    evidence.push('Chickpea found no OpenAPI document it links to, or at the usual paths at its origin; read the page for the API.');
    return { kind: 'docs', url: this.url, auth: { plan: 'unknown', evidence }, problems: [] };
  }

  /** One follow-up GET for a spec, pinned to its own origin; anything but an OpenAPI document is skipped. */
  private async readSpec(url: string, phase: AbortSignal): Promise<{ kind: 'spec'; document: Record<string, unknown> } | { kind: 'too_large'; yaml: boolean } | { kind: 'none' }> {
    const controller = new AbortController();
    const abort = () => controller.abort(phase.reason);
    phase.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('GET timeout')), this.timeouts.getMs);
    try {
      const response = await this.createGuardedFetch({ signal: controller.signal, allowedOrigin: new URL(url).origin })(url, { headers: { accept: SPEC_ACCEPT } });
      const type = (response.headers.get('content-type') ?? '').toLowerCase();
      if (!response.ok || type.includes('html')) {
        await cancel(response);
        return { kind: 'none' };
      }
      const read = await readBounded(response, this.bytesLeft);
      this.bytesLeft -= read.bytes;
      const parsed = await parseDocument(read, type);
      // Every candidate has a spec's path, so one too large to read is reported, not passed over.
      if (parsed.kind === 'too_large') return parsed;
      const { isOpenApiDocument } = await import('./openapi-digest.ts');
      return isOpenApiDocument(parsed.document) ? { kind: 'spec', document: parsed.document } : { kind: 'none' };
    } catch {
      return { kind: 'none' };
    } finally {
      clearTimeout(timer);
      phase.removeEventListener('abort', abort);
      controller.abort();
    }
  }
}

/** Every page of tools/list: the true total, up to a bound, and the first 64. */
async function listAllTools(client: Client): Promise<{ total: number; tools: InspectedTool[]; stopped: boolean }> {
  const tools: InspectedTool[] = [];
  const cursors = new Set<string>();
  let total = 0;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
    const listed = await client.listTools(cursor ? { cursor } : {});
    for (const tool of listed.tools) {
      total += 1;
      if (tools.length >= MAX_MCP_TOOLS) continue;
      const title = bounded(tool.title ?? tool.annotations?.title, MAX_TITLE);
      tools.push({
        name: bounded(tool.name, MAX_NAME)!,
        ...(title ? { title } : {}),
        ...(typeof tool.annotations?.readOnlyHint === 'boolean' ? { readOnlyHint: tool.annotations.readOnlyHint } : {}),
        ...(typeof tool.annotations?.destructiveHint === 'boolean' ? { destructiveHint: tool.annotations.destructiveHint } : {}),
      });
    }
    cursor = listed.nextCursor;
    if (!cursor || cursors.has(cursor)) return { total, tools, stopped: false };
    if (total >= MAX_COUNTED_TOOLS) return { total, tools, stopped: true };
    cursors.add(cursor);
  }
  return { total, tools, stopped: cursor !== undefined };
}

/** Reads the stream until an `endpoint` event, within a few kilobytes. */
async function namesEndpoint(body: ReadableStream<Uint8Array>): Promise<boolean> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < MAX_SSE_BYTES) {
      const { done, value } = await reader.read();
      if (done) return false;
      text += decoder.decode(value, { stream: true });
      if (/(?:^|\n)event:\s*endpoint\s*\r?\ndata:\s*\S/.test(text)) return true;
    }
    return false;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

interface BoundedRead {
  text: string;
  bytes: number;
  /** The body runs past the bound; `text` holds only its start. */
  over: boolean;
}

/** Up to `maxBytes` of the body, and whether there was more. A declared length past the bound reads nothing. */
async function readBounded(response: Response, maxBytes: number): Promise<BoundedRead> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await cancel(response);
    return { text: '', bytes: 0, over: true };
  }
  if (!response.body) return { text: '', bytes: 0, over: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (bytes <= maxBytes) {
      const { done, value } = await reader.read();
      if (done) return { text: text + decoder.decode(), bytes, over: false };
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    return { text, bytes, over: true };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function boundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * A fetch whose answers hold at most `MAX_METADATA_BYTES` of body, so a
 * metadata document cannot be made to fill memory; a longer one is cut and
 * fails to parse.
 */
function cappedBodies(fetchFn: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetchFn(input, init);
    if (!response.body) return response;
    const { status, statusText, headers } = response;
    return new Response(await boundedText(response, MAX_METADATA_BYTES), { status, statusText, headers });
  }) as typeof fetch;
}

/** The answer as a stream that fails once it passes `maxBytes`, so a server cannot fill memory. */
function byteLimited(response: Response, maxBytes: number): Response {
  if (!response.body || NULL_BODY_STATUSES.has(response.status)) return response;
  let bytes = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) controller.error(new Error('MCP answer exceeded the inspection bound'));
      else controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

type Parsed = { kind: 'parsed'; document: unknown } | { kind: 'too_large'; yaml: boolean };

/**
 * JSON, or YAML when it says so or starts like an OpenAPI document. A body
 * past the read bound, or YAML past `MAX_YAML_BYTES`, isn't parsed: the
 * bounds keep a parse within tens of milliseconds and megabytes.
 */
async function parseDocument(read: BoundedRead, type: string): Promise<Parsed> {
  if (read.over) return { kind: 'too_large', yaml: false };
  const body = read.text;
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed) || Array.isArray(parsed)) return { kind: 'parsed', document: parsed };
  } catch {
    // Not JSON; maybe YAML.
  }
  if (!/yaml/.test(type) && !/^\s*["']?(?:openapi|swagger)["']?\s*:/m.test(body.slice(0, 4_096))) return { kind: 'parsed', document: undefined };
  if (read.bytes > MAX_YAML_BYTES) return { kind: 'too_large', yaml: true };
  try {
    const { load } = await import('js-yaml');
    const parsed: unknown = load(body, { json: true, maxAliases: 100 });
    return { kind: 'parsed', document: isRecord(parsed) ? parsed : undefined };
  } catch {
    return { kind: 'parsed', document: undefined };
  }
}

/** Whether a document's start reads like an OpenAPI or Swagger document, for one too large to parse. */
function looksLikeSpec(start: string): boolean {
  return /["']?(?:openapi|swagger)["']?\s*:\s*["']?\d/.test(start.slice(0, 4_096));
}

function tooLarge(host: string, yaml: boolean): ConnectionReason {
  return yaml
    ? apiNotCheckedReason(host, `The OpenAPI document at ${host} is YAML larger than 2 MB, more than Chickpea reads as YAML, so it wasn't read.`,
      'Ask the person for the JSON version of the spec, which Chickpea reads up to 5 MB, or which part of the API they need, and set the connection up from that and the docs.')
    : apiNotCheckedReason(host, `The document at ${host} is larger than Chickpea reads in one look (5 MB in all), so it wasn't read.`,
      'Ask the person which part of the API they need, or for its docs page, and set the connection up from that and the docs.');
}

/** A spec's path: openapi.json, swagger.yaml, spec3.json, /v3/api-docs and the like. */
const SPEC_PATH = /\/(?:[^/]*(?:openapi|swagger)[^/]*\.(?:json|ya?ml)|openapi|v[23]\/api-docs|api-docs(?:\.json)?|(?:api[-_.]?)?spec\d*\.(?:json|ya?ml))$/i;
const MAX_PAGE_SCAN = 1_048_576;
const MAX_SPEC_LINKS = 16;

/** The spec URLs a docs page names in a link, a script or a Swagger UI or Redoc setting, its own origin's first. */
function specLinks(html: string, page: URL): string[] {
  const links: string[] = [];
  for (const [, raw] of html.slice(0, MAX_PAGE_SCAN).matchAll(/["'`]([^"'`<>\s]{1,500})["'`]/g)) {
    if (!/openapi|swagger|api-docs|spec/i.test(raw!)) continue;
    let url: URL;
    try {
      url = new URL(raw!.replace(/&amp;/g, '&'), page);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || !SPEC_PATH.test(url.pathname)) continue;
    url.hash = '';
    links.push(url.href);
    if (links.length >= MAX_SPEC_LINKS) break;
  }
  const own = (link: string) => new URL(link).origin === page.origin;
  return [...links.filter(own), ...links.filter((link) => !own(link))];
}

/**
 * What `connect_service` takes for this server, or nothing for what isn't a
 * server at all. A server that needs an OAuth app registered by hand signs
 * in with the person's app. An API that asked for HTTP Basic credentials
 * sends them.
 */
export function suggestedCustom(inspection: Inspection, basicChallenge = false): SuggestedCustom | undefined {
  const host = new URL(inspection.url).host;
  if (inspection.kind === 'api') {
    return { kind: 'api', name: host, hosts: [host], ...(basicChallenge ? { headerName: 'Authorization', headerValuePrefix: BASIC_PREFIX } : {}) };
  }
  if (inspection.kind !== 'mcp' || !inspection.mcp) return undefined;
  const auth = ({ none: 'none', key: 'key', sign_in: 'sign_in', sign_in_needs_client: 'sign_in' } as const)[
    inspection.auth.plan as 'none' | 'key' | 'sign_in' | 'sign_in_needs_client'];
  if (!auth) return undefined;
  return {
    kind: 'mcp',
    name: host,
    url: inspection.url,
    auth,
    ...(inspection.mcp.transport === 'sse' ? { mcpTransport: 'sse' } : {}),
  };
}

/** A custom MCP server as connect_service was asked to add it. */
export interface DeclaredMcpServer {
  name: string;
  auth?: 'key' | 'sign_in' | 'none' | undefined;
  mcpTransport?: InspectedTransport | undefined;
}

/**
 * A custom MCP server's declared auth or transport that can't work against
 * what inspection found: a key or none for a server that asks for a sign-in,
 * none for one that asks for a key, or a transport other than the one that
 * answered. `corrected` holds the fields that would work. A server that needs
 * an OAuth app registered by hand is a sign-in, with the person's app. A
 * sign-in declared where a key was found stands: the sign-in reads the
 * server's OAuth metadata again, and fails on its own when there is none
 * Chickpea can use. A bare refusal leaves the kind unknown, yet the server
 * declared here still needs a key.
 */
export interface ConnectConflict {
  /** For the person: what the server wants. */
  message: string;
  corrected: { auth: 'key' | 'sign_in' | 'none'; mcpTransport?: 'sse' };
}

export function connectConflict(declared: DeclaredMcpServer, inspection: ConnectionInspection): ConnectConflict | undefined {
  const { plan } = inspection.auth;
  if (inspection.kind !== 'mcp' && !(inspection.kind === 'unknown' && plan === 'key')) return undefined;
  const host = new URL(inspection.url).host;
  const auth = declared.auth ?? 'key';
  const signIn = plan === 'sign_in' || plan === 'sign_in_needs_client';
  const wantedAuth = signIn && auth !== 'sign_in' ? 'sign_in' : plan === 'key' && auth === 'none' ? 'key' : undefined;
  const declaredTransport = declared.mcpTransport ?? 'streamable-http';
  // A 401 to initialize says nothing of the transport: a key-protected SSE
  // server refuses the POST the same way, so the declared one stands.
  const answered = inspection.mcp?.transport === 'sse' || inspection.mcp?.protocolVersion !== undefined;
  const transport = answered && inspection.mcp ? inspection.mcp.transport : declaredTransport;
  const wantedTransport = transport !== declaredTransport ? transport : undefined;
  if (!wantedAuth && !wantedTransport) return undefined;
  const reasons = [
    wantedAuth === 'sign_in' && `asks for a sign-in${plan === 'sign_in_needs_client' ? ' with an OAuth app registered with it' : ''}, so ${auth === 'key' ? 'a key' : 'connecting with no key'} won't work`,
    wantedAuth === 'key' && 'asks for a key, so connecting with no key won\'t work',
    wantedTransport === 'sse' && 'speaks only the older SSE transport',
    wantedTransport === 'streamable-http' && 'speaks Streamable HTTP, not SSE',
  ].filter((reason): reason is string => typeof reason === 'string');
  return {
    message: `${host} ${reasons.join(' and ')}. ${declared.name} wasn't added.`,
    corrected: {
      auth: wantedAuth ?? auth,
      ...(transport === 'sse' ? { mcpTransport: 'sse' } : {}),
    },
  };
}

/**
 * A challenge in OAuth's words: a known OAuth realm, or RFC 6750's
 * `invalid_token` to a request that sent no credential, as the MCP SDKs'
 * bearer middleware answered before protected-resource metadata existed.
 */
function namesOAuth(wwwAuthenticate: string | undefined): boolean {
  return oauthChallenge(wwwAuthenticate) ||
    bearerChallenge(wwwAuthenticate)?.get('error')?.toLowerCase() === 'invalid_token';
}

function scopes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((scope): scope is string => typeof scope === 'string' && SCOPE_TOKEN.test(scope)).slice(0, MAX_SCOPES);
}

/** Third-party text as data: one line, cut to `max`. */
function bounded(value: string | undefined, max: number): string | undefined {
  const line = value?.replace(/\s+/g, ' ').trim();
  return line ? line.slice(0, max) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function cancel(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function deadline<T>(promise: Promise<T>, ms: number, controller: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`inspection timeout after ${ms}ms`);
        controller.abort(error);
        reject(error);
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
