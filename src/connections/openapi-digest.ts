/**
 * A compact digest of an OpenAPI 3.x or Swagger 2.0 document, so an agent can
 * pick the operations a job needs without reading the whole spec. The spec
 * never becomes tools: the digest names its servers, how it signs in, its
 * operations counted by tag and method, up to 60 of them with reads first, a
 * read to check a key against, and a read-only connection that fits
 * `connect_service`.
 *
 * Everything in the document is the service's data. Descriptions are dropped;
 * a title, tag, summary or server URL is kept as one bounded line, and one
 * that looks like it holds a credential is dropped too.
 */
import { validateMcpUrl } from '../config/mcp-url.ts';
import { hasCredentialLikeContent } from '../security/content-validation.ts';
import type { ConnectionReason } from './connection-reason.ts';

export const DIGEST_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE'] as const;
export type DigestMethod = typeof DIGEST_METHODS[number];
export type MethodCounts = Partial<Record<DigestMethod, number>>;

export interface DigestServer {
  /** The server URL with its variables' defaults filled in, resolved against the document's own URL. */
  url: string;
  host: string;
  basePath: string;
  /** Why Chickpea won't send a key there; such a server is never suggested. */
  refused?: string;
}

export interface DigestSecurityScheme {
  /** The scheme's name in the document. */
  name: string;
  type: string;
  in?: 'header' | 'query' | 'cookie';
  /** For a scheme Chickpea can send: the header, and the text before the key, or the query parameter the key goes in. */
  headerName?: string;
  headerValuePrefix?: string;
  /** OAuth: where the app gets its token, and the scopes the document lists for it. */
  tokenUrl?: string;
  /** OAuth authorization code: where the person signs in. */
  authorizationUrl?: string;
  scopes?: string[];
  queryParam?: string;
  /** Whether a Chickpea connection can hold this shape today. */
  supported: boolean;
  reason: string;
}

export interface DigestOperation {
  method: DigestMethod;
  path: string;
  summary?: string;
  tag?: string;
}

export interface OpenApiDigest {
  title?: string;
  /** How many servers the document declares. */
  servers: number;
  specVersion?: string;
  apiVersion?: string;
  /** The document this digest was read from, when it isn't the URL inspected. */
  specUrl?: string;
  serverUrls: DigestServer[];
  securitySchemes: DigestSecurityScheme[];
  operationsTotal: number;
  methodCounts: MethodCounts;
  tagCounts: Array<{ tag: string; total: number; methods: MethodCounts }>;
  operations: DigestOperation[];
}

/** A read-only custom API connection, in `connect_service`'s shape. */
export interface SuggestedApi {
  kind: 'api';
  name: string;
  hosts: string[];
  pathPrefixes: string[];
  methods: Array<'GET' | 'HEAD'>;
  headerName?: string;
  headerValuePrefix?: string;
  /** An API that gets its token from its own OAuth server, in place of a key. */
  oauthGrant?: 'client_credentials' | 'authorization_code';
  oauthTokenUrl?: string;
  /** authorization_code: where the person signs in. */
  oauthAuthorizationUrl?: string;
  /** authorization_code: offline_access when the document lists it, so the sign-in can renew itself (D2 B8). */
  oauthScope?: string;
  /** In place of a header: the query parameter the key goes in. */
  keyQueryParam?: string;
}

export interface DigestResult {
  digest: OpenApiDigest;
  /**
   * Absent when no setup Chickpea offers today would work. `signIn`: the
   * connection signs a person in with an app they register, which lists
   * these scopes.
   */
  suggested?: { custom: SuggestedApi; checkPath?: string; signIn?: { scopes: string[] } };
  /** Whether a scheme Chickpea can send was chosen. */
  keyScheme: boolean;
  evidence: string[];
  problems: ConnectionReason[];
}

/** The digest as JSON stays under this, so the whole inspection stays near 12 KB however large the spec. */
export const MAX_DIGEST_BYTES = 11_000;
const MAX_OPERATIONS = 60;
const MAX_TAGS = 30;
const MAX_SCHEMES = 12;
const MAX_SERVERS = 8;
const MAX_TITLE = 120;
const MAX_NAME = 80;
const MAX_SUMMARY = 70;
const MAX_PATH = 160;
const MAX_TAG = 48;
const MAX_URL = 300;
/** A DNS name's limit. */
const MAX_HOST = 253;
/** Steps the walk may take: an operation or a parameter each. YAML aliases can share one subtree many times. */
const MAX_WALK_STEPS = 100_000;
const MAX_REF_DEPTH = 6;
/** connect_service takes a header name up to 120 characters. */
const HEADER_NAME = /^[A-Za-z0-9-]{1,120}$/;
/** A query parameter a key may go in, as the write rules take it (config/agent-write-rules.ts). */
const QUERY_PARAMETER = /^[A-Za-z0-9_.-]{1,64}$/;
/** A path as an API names it: no whitespace, control characters, query or fragment. */
const PLAIN_PATH = /^\/[^\s\u0000-\u001f\u007f?#]*$/;
const AUTH_SCHEME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,20}$/;
/** HTTP auth schemes that answer a challenge or sign each request: one key in a header can't do them. */
const SIGNED_SCHEMES = new Set([
  'digest', 'negotiate', 'ntlm', 'hoba', 'mutual', 'vapid', 'scram-sha-1', 'scram-sha-256', 'aws4-hmac-sha256', 'signature', 'privatetoken', 'concealed',
]);
/** Who the key belongs to: the best check, since it fails on a wrong key and reads nothing else. */
const IDENTITY_PATH = /\/(?:me|myself|self|whoami|user|account|profile|viewer|current[-_]?user|users\/(?:me|current|self))\/?$/i;
/** Often answers without a key, so it proves the least; used only when nothing else fits. */
const HEALTH_PATH = /\/(?:health|healthz|healthcheck|ping|status|heartbeat|version|ready|readyz|livez)\/?$/i;

type Json = Record<string, unknown>;

/** Whether a parsed document is an OpenAPI or Swagger document. */
export function isOpenApiDocument(document: unknown): document is Json {
  return isRecord(document) && (version(document.openapi) !== undefined || version(document.swagger) !== undefined);
}

/** A version field's text. YAML reads an unquoted `swagger: 2.0` as a number. */
function version(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Number.isInteger(value) ? `${value}.0` : String(value);
  return typeof value === 'string' ? value : undefined;
}

/**
 * The digest of `document`, read from `specUrl`. `inspectedUrl` is the URL the
 * person gave; when a docs page led here they differ, and the digest says
 * where it was read.
 */
export function digestOpenApi(document: Json, specUrl: string, inspectedUrl: string = specUrl): DigestResult {
  const walk = new Walk(document);
  const swagger = version(document.swagger) !== undefined;
  const info = isRecord(document.info) ? document.info : {};
  const title = line(info.title, MAX_TITLE);
  const specVersion = line(version(swagger ? document.swagger : document.openapi), 20);
  const apiVersion = line(info.version, 40);
  const declaredServers = swagger ? (typeof document.host === 'string' ? 1 : 0)
    : Array.isArray(document.servers) ? document.servers.length : 0;
  const serverUrls = swagger ? swaggerServers(document, specUrl) : openApiServers(document, specUrl);
  const schemes = securitySchemes(walk, swagger);
  const requirements = securityRequirements(document.security);
  const operations = walk.operations();

  const evidence = [
    `It is ${swagger ? 'a Swagger' : 'an OpenAPI'} ${specVersion ? `${specVersion} ` : ''}document with ${plural(operations.total, 'operation')}${operations.stopped ? ', counted until Chickpea stopped' : ''}.`,
  ];
  if (specUrl !== inspectedUrl) evidence.push('The page links to it, so Chickpea read it there.');
  if (declaredServers === 0) evidence.push('It names no servers, so its API is at the document\'s own host.');
  if (operations.tagsCut) evidence.push(`It has more than ${MAX_TAGS} tags; only the first ${MAX_TAGS} are counted by name.`);
  const problems: ConnectionReason[] = [];

  const server = serverUrls.find(({ refused }) => !refused);
  if (!server) {
    const host = serverUrls[0]?.host;
    problems.push({
      code: 'blocked_url',
      summary: `Every server the document names is one Chickpea won't send a key to: ${serverUrls[0]?.refused ?? 'it names none it can use.'}`,
      evidence: host ? { host } : {},
      nextStep: 'Ask the person for the API\'s public address, from its docs, and set the connection up with that host.',
    });
  }
  if (server && server.host !== new URL(inspectedUrl).hostname.toLowerCase()) {
    evidence.push(`Its API is at ${server.host}, not the host the person gave; name that host when they approve where the key goes.`);
  }
  const chosen = chooseScheme(schemes, requirements);
  if (chosen.note) evidence.push(chosen.note);
  const checkPath = server ? walk.checkPath(server.basePath) : undefined;

  const digest = bounded({
    ...(title ? { title } : {}),
    servers: declaredServers,
    ...(specVersion ? { specVersion } : {}),
    ...(apiVersion ? { apiVersion } : {}),
    ...(specUrl !== inspectedUrl ? { specUrl: specUrl.slice(0, MAX_URL) } : {}),
    serverUrls: serverUrls.slice(0, MAX_SERVERS),
    securitySchemes: schemes,
    operationsTotal: operations.total,
    methodCounts: operations.methods,
    tagCounts: operations.tags,
    operations: operations.listed,
  });

  const suggested = server && chosen.kind !== 'unsupported' ? {
    custom: {
      kind: 'api' as const,
      name: title?.slice(0, MAX_NAME) ?? server.host,
      hosts: [server.host],
      pathPrefixes: server.basePath === '/' ? [] : [server.basePath],
      methods: ['GET', 'HEAD'] as Array<'GET' | 'HEAD'>,
      ...(chosen.kind === 'key' && chosen.scheme.queryParam ? { keyQueryParam: chosen.scheme.queryParam } : {}),
      ...(chosen.kind === 'key' && chosen.scheme.headerName ? { headerName: chosen.scheme.headerName } : {}),
      ...(chosen.kind === 'key' && chosen.scheme.headerValuePrefix ? { headerValuePrefix: chosen.scheme.headerValuePrefix } : {}),
      ...(chosen.kind === 'key' && chosen.scheme.tokenUrl && !chosen.scheme.authorizationUrl
        ? { oauthGrant: 'client_credentials' as const, oauthTokenUrl: chosen.scheme.tokenUrl }
        : {}),
      ...(chosen.kind === 'key' && chosen.scheme.tokenUrl && chosen.scheme.authorizationUrl
        ? {
            oauthGrant: 'authorization_code' as const,
            oauthAuthorizationUrl: chosen.scheme.authorizationUrl,
            oauthTokenUrl: chosen.scheme.tokenUrl,
            ...(chosen.scheme.scopes?.includes('offline_access') ? { oauthScope: 'offline_access' } : {}),
          }
        : {}),
    },
    ...(checkPath ? { checkPath } : {}),
    ...(chosen.kind === 'key' && chosen.scheme.authorizationUrl ? { signIn: { scopes: chosen.scheme.scopes ?? [] } } : {}),
  } : undefined;
  return { digest, ...(suggested ? { suggested } : {}), keyScheme: chosen.kind === 'key', evidence, problems };
}

type Scheme = DigestSecurityScheme;
type Chosen =
  | { kind: 'key'; scheme: Scheme; note?: string }
  | { kind: 'open'; note?: string }
  | { kind: 'unsupported'; note: string };

/**
 * The scheme a connection would use: the first single-scheme requirement
 * Chickpea supports, in the document's order; without requirements, the
 * first supported scheme declared.
 */
function chooseScheme(schemes: Scheme[], requirements: string[][] | undefined): Chosen {
  const byName = new Map(schemes.map((scheme) => [scheme.name, scheme]));
  if (requirements !== undefined) {
    if (requirements.length === 0 || requirements.some((names) => names.length === 0)) {
      return { kind: 'open', note: 'Its security requirements allow a call with no credential, so it may need no key.' };
    }
    const single = requirements.filter((names) => names.length === 1).map(([name]) => byName.get(name!));
    const scheme = single.find((candidate) => candidate?.supported);
    if (scheme) return { kind: 'key', scheme };
    if (single.length === 0) {
      return { kind: 'unsupported', note: 'Every security requirement asks for more than one credential together, and a Chickpea connection sends one key.' };
    }
    return { kind: 'unsupported', note: 'None of its security requirements is one Chickpea supports yet; securitySchemes says why for each.' };
  }
  if (schemes.length === 0) return { kind: 'open', note: 'It declares no security schemes; its docs say whether it takes a key.' };
  const scheme = schemes.find(({ supported }) => supported);
  return scheme ? { kind: 'key', scheme }
    : { kind: 'unsupported', note: 'None of its security schemes is one Chickpea supports yet; securitySchemes says why for each.' };
}

/** `security`: alternatives, each the scheme names that must all be sent together. */
function securityRequirements(value: unknown): string[][] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(isRecord).map((requirement) => Object.keys(requirement));
}

function securitySchemes(walk: Walk, swagger: boolean): Scheme[] {
  const root = walk.document;
  const declared = swagger ? root.securityDefinitions
    : isRecord(root.components) ? root.components.securitySchemes : undefined;
  if (!isRecord(declared)) return [];
  const schemes: Scheme[] = [];
  for (const [rawName, rawScheme] of Object.entries(declared)) {
    if (schemes.length >= MAX_SCHEMES) break;
    const scheme = walk.resolve(rawScheme);
    const name = line(rawName, MAX_NAME);
    if (!name || !isRecord(scheme)) continue;
    schemes.push({ name, ...mapScheme(scheme) });
  }
  return schemes;
}

/** One declared scheme as Chickpea would send it, or why it can't yet. */
function mapScheme(scheme: Json): Omit<DigestSecurityScheme, 'name'> {
  const type = line(scheme.type, 24) ?? 'unknown';
  switch (type) {
    case 'apiKey': {
      const where = scheme.in === 'header' || scheme.in === 'query' || scheme.in === 'cookie' ? scheme.in : undefined;
      const headerName = line(scheme.name, 128);
      if (where === 'header' && headerName && HEADER_NAME.test(headerName)) {
        return { type, in: where, headerName, supported: true, reason: `Chickpea sends the key in the ${headerName} header.` };
      }
      if (where === 'header') return { type, in: where, supported: false, reason: 'Its header name isn\'t one Chickpea can send.' };
      if (where === 'query' && headerName && QUERY_PARAMETER.test(headerName) && !hasCredentialLikeContent(headerName)) {
        return {
          type, in: where, queryParam: headerName, supported: true,
          reason: `Chickpea sends the key as the ${headerName} query parameter and keeps it out of every URL it shows.`,
        };
      }
      if (where === 'query') return { type, in: where, supported: false, reason: 'Its query parameter name isn\'t one Chickpea can send.' };
      if (where === 'cookie') return { type, in: where, supported: false, reason: 'A key in a cookie isn\'t supported.' };
      return { type, supported: false, reason: 'It doesn\'t say where the key goes.' };
    }
    case 'basic':
      return basicScheme('basic');
    case 'http': {
      const raw = line(scheme.scheme, 40) ?? '';
      const lower = raw.toLowerCase();
      if (lower === 'basic') return basicScheme(type);
      if (lower === 'bearer') {
        return { type, headerName: 'Authorization', headerValuePrefix: 'Bearer ', supported: true, reason: 'Chickpea sends the key as a Bearer token in the Authorization header.' };
      }
      if (AUTH_SCHEME.test(raw) && !SIGNED_SCHEMES.has(lower)) {
        return { type, headerName: 'Authorization', headerValuePrefix: `${raw} `, supported: true, reason: `Chickpea sends the key after "${raw} " in the Authorization header.` };
      }
      return { type, supported: false, reason: `HTTP ${raw || 'auth'} signs or negotiates each request, which Chickpea can't do.` };
    }
    case 'oauth2':
      return clientCredentialsScheme(type, scheme) ?? authorizationCodeScheme(type, scheme) ??
        { type, supported: false, reason: 'Its OAuth flows are ones Chickpea can\'t use; ask whether the service also offers the authorization code or client credentials flow, an API key or a token.' };
    case 'openIdConnect':
      return { type, supported: false, reason: 'A sign-in for an API isn\'t supported yet; ask whether the service also offers an API key or token.' };
    case 'mutualTLS':
      return { type, supported: false, reason: 'A client certificate isn\'t supported.' };
    default:
      return { type, supported: false, reason: 'Chickpea doesn\'t know this kind of scheme.' };
  }
}

/**
 * An OAuth scheme's client-credentials flow (OpenAPI 3's `clientCredentials`,
 * Swagger 2's `application`): its token URL, when it is one Chickpea would
 * send a secret to, and the scopes the document lists.
 */
function clientCredentialsScheme(type: string, scheme: Json): Omit<DigestSecurityScheme, 'name'> | undefined {
  const flow = isRecord(scheme.flows) && isRecord(scheme.flows.clientCredentials) ? scheme.flows.clientCredentials
    : scheme.flow === 'application' ? scheme : undefined;
  const raw = flow ? line(flow.tokenUrl, MAX_URL) : undefined;
  if (!flow || !raw) return undefined;
  const validated = /^https:\/\//i.test(raw) && !raw.includes('?') && !raw.includes('#') ? validateMcpUrl(raw) : undefined;
  if (!validated?.ok || hasCredentialLikeContent(raw)) {
    return { type, supported: false, reason: 'Its client-credentials token URL isn\'t a public https address Chickpea would send a secret to.' };
  }
  const scopes = isRecord(flow.scopes)
    ? Object.keys(flow.scopes).map((scope) => line(scope, 64)).filter((scope): scope is string => scope !== undefined && /^[\x21\x23-\x5B\x5D-\x7E]+$/.test(scope)).slice(0, 20)
    : [];
  return {
    type,
    tokenUrl: validated.url,
    ...(scopes.length > 0 ? { scopes } : {}),
    supported: true,
    reason: `Chickpea gets a token with the app's client ID and secret (client credentials) at ${new URL(validated.url).host}; the person enters them on Chickpea's page.`,
  };
}

/**
 * An OAuth scheme's authorization-code flow (OpenAPI 3's `authorizationCode`,
 * Swagger 2's `accessCode`): a person signs in with an app they register with
 * the service, at a sign-in URL and a token URL Chickpea would send the
 * person and the secret to.
 */
function authorizationCodeScheme(type: string, scheme: Json): Omit<DigestSecurityScheme, 'name'> | undefined {
  const flow = isRecord(scheme.flows) && isRecord(scheme.flows.authorizationCode) ? scheme.flows.authorizationCode
    : scheme.flow === 'accessCode' ? scheme : undefined;
  if (!flow) return undefined;
  const url = (value: unknown) => {
    const raw = line(value, MAX_URL);
    const validated = raw && /^https:\/\//i.test(raw) && !raw.includes('?') && !raw.includes('#') && !hasCredentialLikeContent(raw)
      ? validateMcpUrl(raw)
      : undefined;
    return validated?.ok ? validated.url : undefined;
  };
  const tokenUrl = url(flow.tokenUrl);
  const authorizationUrl = url(flow.authorizationUrl);
  if (!tokenUrl || !authorizationUrl) {
    return { type, supported: false, reason: 'Its sign-in or token URL isn\'t a public https address Chickpea would send a person or a secret to.' };
  }
  const scopes = isRecord(flow.scopes)
    ? Object.keys(flow.scopes).map((scope) => line(scope, 64)).filter((scope): scope is string => scope !== undefined && /^[\x21\x23-\x5B\x5D-\x7E]+$/.test(scope)).slice(0, 20)
    : [];
  return {
    type,
    authorizationUrl,
    tokenUrl,
    ...(scopes.length > 0 ? { scopes } : {}),
    supported: true,
    reason: `A person signs in at ${new URL(authorizationUrl).host} with an OAuth app they register with the service; they enter the app on Chickpea's page.`,
  };
}

function basicScheme(type: string): Omit<DigestSecurityScheme, 'name'> {
  return {
    type,
    headerName: 'Authorization',
    headerValuePrefix: 'Basic ',
    supported: true,
    reason: 'Chickpea sends HTTP Basic auth: its setup page and Slack\'s Add key form ask the person for a username and a password or token, and Chickpea encodes them.',
  };
}

function openApiServers(document: Json, specUrl: string): DigestServer[] {
  const declared = Array.isArray(document.servers) ? document.servers.filter(isRecord) : [];
  if (declared.length === 0) return [server('/', specUrl)];
  return declared.slice(0, MAX_SERVERS).map((entry) => {
    // A server with no URL is the default one, `/`; an empty URL would resolve to the document's own path.
    let url = typeof entry.url === 'string' && entry.url.trim() ? entry.url : '/';
    const variables = isRecord(entry.variables) ? entry.variables : {};
    url = url.replace(/\{([^{}]{1,64})\}/g, (whole, name: string) => {
      const variable = variables[name];
      return isRecord(variable) && typeof variable.default === 'string' ? variable.default : whole;
    });
    return server(url, specUrl);
  });
}

function swaggerServers(document: Json, specUrl: string): DigestServer[] {
  const spec = new URL(specUrl);
  const host = typeof document.host === 'string' ? document.host : spec.host;
  const basePath = typeof document.basePath === 'string' ? document.basePath : '/';
  const schemes = Array.isArray(document.schemes) ? document.schemes.filter((scheme): scheme is string => typeof scheme === 'string') : [];
  const scheme = schemes.includes('https') ? 'https' : schemes[0] ?? spec.protocol.replace(/:$/, '');
  return [server(`${scheme}://${host}${basePath.startsWith('/') ? '' : '/'}${basePath}`, specUrl)];
}

/**
 * One server: where the key would go, or why Chickpea won't send it there.
 * A connection names hosts only and always uses HTTPS on the standard port.
 */
function server(raw: string, specUrl: string): DigestServer {
  let url: URL;
  try {
    url = new URL(raw, specUrl);
  } catch {
    return { url: line(raw, MAX_URL) ?? '', host: '', basePath: '/', refused: 'It isn\'t a valid URL.' };
  }
  // Bounded first: the host and path go out in the digest and the suggestion.
  if (url.hostname.length > MAX_HOST) return { url: '', host: '', basePath: '/', refused: 'Its host name is too long.' };
  if (hasCredentialLikeContent(decodeSafely(url.href))) {
    // Show only what holds no part of the secret.
    const origin = hasCredentialLikeContent(url.origin) ? '' : url.origin;
    return { url: origin, host: origin ? url.hostname.toLowerCase() : '', basePath: '/', refused: 'Its URL looks like it holds a key or token.' };
  }
  const shown = `${url.origin}${url.pathname}`.slice(0, MAX_URL);
  const basePath = decodeSafely(url.pathname).replace(/\/+$/, '') || '/';
  const host = url.hostname.toLowerCase();
  if (basePath.length > MAX_PATH) return { url: url.origin, host, basePath: '/', refused: 'Its path is too long.' };
  const refuse = (refused: string): DigestServer => ({ url: shown, host, basePath, refused });
  if (/[{}]/.test(decodeSafely(url.href))) return refuse('Its URL has a variable with no default.');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return refuse('It isn\'t a web address.');
  if (!PLAIN_PATH.test(basePath)) return { url: url.origin, host, basePath: '/', refused: 'Its path isn\'t a plain path.' };
  const validated = validateMcpUrl(`https://${url.host}/`);
  if (!validated.ok) return refuse(validated.reason);
  if (url.port) return refuse('It names a port; a Chickpea connection uses the standard HTTPS port.');
  return { url: shown, host, basePath };
}

/** The document's operations, counted and listed, and the read that best checks a key. */
class Walk {
  private steps = 0;
  private walked?: Operations;

  constructor(readonly document: Json) {}

  /** A local `$ref`, followed a few levels; anything else as it is. */
  resolve(value: unknown, depth = 0): unknown {
    if (!isRecord(value) || typeof value.$ref !== 'string') return value;
    if (depth >= MAX_REF_DEPTH || !value.$ref.startsWith('#/')) return undefined;
    let target: unknown = this.document;
    for (const raw of value.$ref.slice(2).split('/')) {
      const key = decodeSafely(raw.replace(/~1/g, '/').replace(/~0/g, '~'));
      if (!isRecord(target) || !Object.hasOwn(target, key)) return undefined;
      target = target[key];
    }
    return this.resolve(target, depth + 1);
  }

  operations(): Operations {
    this.walked ??= this.walk();
    return this.walked;
  }

  /**
   * A GET with no parameter to fill and a key required: who the key belongs
   * to first, then the first such list, then a health or status read.
   */
  checkPath(basePath: string): string | undefined {
    const candidates = this.operations().checkCandidates;
    const best = candidates.find(({ path }) => IDENTITY_PATH.test(path))
      ?? candidates.find(({ path }) => !HEALTH_PATH.test(path))
      ?? candidates[0];
    if (!best) return undefined;
    const joined = `${basePath === '/' ? '' : basePath}/${best.path.replace(/^\/+/, '')}`;
    return /^\/(?!\/)\S*$/.test(joined) && joined.length <= 2_048 ? joined : undefined;
  }

  private walk(): Operations {
    const paths = isRecord(this.document.paths) ? this.document.paths : {};
    const methods: MethodCounts = {};
    const tags = new Map<string, { total: number; methods: MethodCounts }>();
    let tagsCut = false;
    const reads: DigestOperation[] = [];
    const writes: DigestOperation[] = [];
    const checkCandidates: Array<{ path: string }> = [];
    let total = 0;
    let stopped = false;
    const globalSecurity = this.document.security;
    walk: for (const [path, rawItem] of Object.entries(paths)) {
      if (!this.step()) {
        stopped = true;
        break;
      }
      if (!path.startsWith('/')) continue;
      // A path is the service's text too: one shown is a plain path, never one that looks like it holds a credential.
      const shown = path.length <= MAX_PATH && PLAIN_PATH.test(path) && !hasCredentialLikeContent(path);
      const item = this.resolve(rawItem);
      if (!isRecord(item)) continue;
      const shared = Array.isArray(item.parameters) ? item.parameters : [];
      for (const method of DIGEST_METHODS) {
        const operation = item[method.toLowerCase()];
        if (!isRecord(operation)) continue;
        if (!this.step()) {
          stopped = true;
          break walk;
        }
        total += 1;
        methods[method] = (methods[method] ?? 0) + 1;
        const tag = line(Array.isArray(operation.tags) ? operation.tags.find((value) => typeof value === 'string') : undefined, MAX_TAG);
        const counted = tag ?? '(untagged)';
        let counts = tags.get(counted);
        if (!counts && tags.size >= MAX_TAGS) tagsCut = true;
        else {
          counts ??= { total: 0, methods: {} };
          tags.set(counted, counts);
          counts.total += 1;
          counts.methods[method] = (counts.methods[method] ?? 0) + 1;
        }
        if (!shown) continue;
        const summary = line(operation.summary ?? operation.operationId, MAX_SUMMARY);
        const listed: DigestOperation = {
          method,
          path,
          ...(summary ? { summary } : {}),
          ...(tag ? { tag } : {}),
        };
        const list = method === 'GET' || method === 'HEAD' ? reads : writes;
        if (list.length < MAX_OPERATIONS) list.push(listed);
        if (method === 'GET' && !path.includes('{')) {
          const parameters = [...shared, ...(Array.isArray(operation.parameters) ? operation.parameters : [])];
          const security = operation.security ?? globalSecurity;
          const keyless = Array.isArray(security) && (security.length === 0 || security.some((entry) => isRecord(entry) && Object.keys(entry).length === 0));
          const fill = this.needsParameter(parameters);
          if (fill === undefined) {
            stopped = true;
            break walk;
          }
          if (!fill && !keyless) checkCandidates.push({ path });
        }
      }
    }
    return {
      total,
      stopped,
      methods,
      tags: [...tags].map(([tag, counts]) => ({ tag, ...counts })),
      tagsCut,
      listed: [...reads, ...writes].slice(0, MAX_OPERATIONS),
      checkCandidates,
    };
  }

  /** Whether a call needs a parameter filled in; undefined once the walk is out of steps. */
  private needsParameter(parameters: unknown[]): boolean | undefined {
    for (const raw of parameters) {
      if (!this.step()) return undefined;
      const parameter = this.resolve(raw);
      if (isRecord(parameter) && parameter.required === true && parameter.in !== 'path') return true;
    }
    return false;
  }

  private step(): boolean {
    this.steps += 1;
    return this.steps <= MAX_WALK_STEPS;
  }
}

interface Operations {
  total: number;
  stopped: boolean;
  methods: MethodCounts;
  tags: Array<{ tag: string; total: number; methods: MethodCounts }>;
  tagsCut: boolean;
  /** Reads first, then the rest, in the document's order. */
  listed: DigestOperation[];
  checkCandidates: Array<{ path: string }>;
}

/**
 * Drops listed operations, then tag counts, then all but the first server and
 * scheme, last first, until the digest fits `MAX_DIGEST_BYTES`. The suggestion
 * comes from the first usable server and the chosen scheme, before this runs.
 */
function bounded(digest: OpenApiDigest): OpenApiDigest {
  const fits = () => JSON.stringify(digest).length <= MAX_DIGEST_BYTES;
  while (!fits() && digest.operations.length > 0) digest.operations.pop();
  while (!fits() && digest.tagCounts.length > 0) digest.tagCounts.pop();
  while (!fits() && digest.serverUrls.length > 1) digest.serverUrls.pop();
  while (!fits() && digest.securitySchemes.length > 1) digest.securitySchemes.pop();
  return digest;
}

/** Third-party text as data: one line, cut to `max`, and nothing that looks like a credential. */
function line(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim().slice(0, max).trim();
  return text && !hasCredentialLikeContent(text) ? text : undefined;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function decodeSafely(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
