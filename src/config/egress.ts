import type { NetworkConfig, SecureFetch } from 'just-bash';
import { bash, type SandboxFactory } from '@flue/runtime';

import type { KeyQueryParam } from '../connections/key-sending.ts';

type EgressMode = 'allowlist' | 'open' | 'off';

export interface EgressPolicy {
  mode: EgressMode;
  domains: string[];
}

export interface ResolvedApiConnection {
  allowedHosts: string[];
  pathPrefixes: string[];
  headerName: string;
  /** Absent when the key goes only in the query. */
  headerValue?: string;
  /** Query parameters a key goes in: only a connection fetch sends them, never the shell. */
  query?: readonly KeyQueryParam[];
  /** Key parts' headers with their values: only a connection fetch sends them, never the shell. */
  keyHeaders?: Readonly<Record<string, string>>;
  /** The key as typed, never sent itself: redaction removes it whatever prefix it went after. */
  keyValues?: readonly string[];
  /** A token Chickpea gets and renews, sent in its header at each request: only a connection fetch, never the shell. */
  token?: ConnectorToken;
  allowedMethods: string[];
  /** Optional credential-free routing guard for scopes that share a URL path. */
  matchesRequest?: (url: string) => boolean;
  authorize?: () => Promise<boolean>;
  forward?: ConnectorForward;
}

/** What a connector scope's fetch answers: GitHub's, a provider's, or a forward hook's own. */
export type ConnectorFetchResult = Awaited<ReturnType<SecureFetch>>;

/**
 * A connection's token that Chickpea resolves at each request (U8): a custom
 * API's OAuth client credentials. It holds no token itself until a request
 * asks (connections/connection-token.ts sends it).
 */
export interface ConnectorToken {
  /** The header the token goes in, and the text before it, such as "Bearer ". */
  header: string;
  prefix: string;
  /** The token to send now. `rejected`: one a 401 answered, which it replaces when it may. */
  current(rejected?: string): Promise<string>;
  /** Every token it has returned, which the caller takes out of anything it reads. */
  readonly sent: readonly string[];
}

/** A connection fetch's answer; a 401 whose token was renewed but whose streamed body couldn't be sent again says so. */
export type ConnectionFetchResult = ConnectorFetchResult & { tokenRenewedNotResent?: true };

/** One request a connector scope admitted by host, path, method and authority, before it leaves. */
export interface ConnectorRequest {
  url: string;
  /** Upper case. */
  method: string;
  /** The request's own headers; the connector's credential is added later. */
  headers: Headers;
}

/**
 * An optional async hook around each request a connector scope forwards. It
 * answers in the request's place, so the request never leaves, or calls
 * `send` and sees the answer. `followRedirects: false` returns a redirect
 * to the caller instead of sending the request again.
 */
export type ConnectorForward = (
  request: ConnectorRequest,
  send: (options?: { followRedirects: false }) => Promise<ConnectorFetchResult>,
) => Promise<ConnectorFetchResult>;

/**
 * The installation-wide egress policy, always: an allowlist with no operator
 * domains. Each connection adds its own scope; no setting changes it.
 */
export const DEFAULT_EGRESS_POLICY: EgressPolicy = {
  mode: 'allowlist',
  domains: [],
};

interface DnsAnswer {
  type?: unknown;
  data?: unknown;
}

interface DnsResponse {
  Status?: unknown;
  Answer?: unknown;
}

type DnsResult = { address: string; family: number };

interface PrefixEntry {
  url: string;
  transform?: [{ headers: Record<string, string> }];
}

interface ConnectorScopeSpec {
  entries: PrefixEntry[];
  methods: string[];
  query?: readonly KeyQueryParam[];
  /** Header key parts' values, cleaned off what comes back as a query key is. */
  headerKeyValues?: readonly string[];
  token?: ConnectorToken;
  matchesRequest?: (url: string) => boolean;
  authorize?: () => Promise<boolean>;
  forward?: ConnectorForward;
}

// A per-connector egress scope: a network whose allow-list contains ONLY this
// connector's own hosts (with its credential transform) and whose methods are
// exactly this connector's. Each scope becomes its own secure-fetch delegate, so
// a redirect off a connector host cannot reach — or carry an elevated method to —
// any host outside the connector's own allow-list.
interface EgressScope {
  prefixes: string[];
  methods: Set<string>;
  network: NetworkConfig;
  query?: readonly KeyQueryParam[];
  headerKeyValues?: readonly string[];
  token?: ConnectorToken;
  matchesRequest?: (url: string) => boolean;
  authorize?: () => Promise<boolean>;
  forward?: ConnectorForward;
}

interface EgressPlan {
  scopes: EgressScope[];
  // Requests matching no connector scope (operator "Domains" and, in open mode,
  // arbitrary hosts) go through this network at the baseline method set.
  baseNetwork: NetworkConfig;
  baseMethods: Set<string>;
}

export interface ScopedDelegate {
  prefixes: string[];
  methods: Set<string>;
  delegate: SecureFetch;
  query?: readonly KeyQueryParam[];
  headerKeyValues?: readonly string[];
  token?: ConnectorToken;
  matchesRequest?: (url: string) => boolean;
  authorize?: () => Promise<boolean>;
  forward?: ConnectorForward;
}

// The methods permitted for any host NOT governed by a specific connection —
// operator "Domains" and, in `open` mode, arbitrary internet hosts. A connector
// requesting a broader method must not widen this baseline for unrelated hosts.
const BASE_EGRESS_METHODS = ['GET', 'HEAD', 'POST'] as const;

// The combined network: every allow-listed prefix (domains + all connector
// transforms) under one global method set. Used for the descriptive whole-policy
// view and the credential-free base delegate.
function buildCombinedNetwork(
  entries: PrefixEntry[],
  policy: EgressPolicy,
  opts: { cloudflare: boolean },
  methods: readonly string[],
): NetworkConfig {
  const network: NetworkConfig = {
    allowedMethods: [...methods] as NonNullable<NetworkConfig['allowedMethods']>,
    denyPrivateRanges: true,
  };
  if (opts.cloudflare) {
    // just-bash marks _dnsResolve @internal, so this hook carries rename risk.
    network._dnsResolve = dohResolve;
  }
  if (policy.mode === 'open') {
    network.dangerouslyAllowFullInternetAccess = true;
  } else {
    network.allowedUrlPrefixes = [];
  }
  if (entries.length > 0) {
    network.allowedUrlPrefixes = entries.map(({ url, transform }) =>
      transform === undefined ? url : { url, transform },
    );
  }
  return network;
}

function unionMethods(connectors: ResolvedApiConnection[]): string[] {
  return [
    ...new Set([...BASE_EGRESS_METHODS, ...connectors.flatMap((c) => c.allowedMethods)]),
  ];
}

export function buildEgressNetworkConfig(
  policy: EgressPolicy,
  opts: { cloudflare: boolean },
  connectors: ResolvedApiConnection[] = [],
): NetworkConfig {
  const entries = [
    ...buildDomainEntries(policy),
    ...buildConnectorScopeSpecs(connectors).flatMap((spec) => spec.entries),
  ];
  return buildCombinedNetwork(entries, policy, opts, unionMethods(connectors));
}

export function buildEgressPlan(
  policy: EgressPolicy,
  opts: { cloudflare: boolean; timeoutMs?: number },
  connectors: ResolvedApiConnection[] = [],
): EgressPlan {
  const domainEntries = buildDomainEntries(policy);
  const connectorSpecs = buildConnectorScopeSpecs(connectors);

  // Operator domains keep the GET/HEAD baseline; open mode reaches arbitrary
  // hosts at the read/create baseline. Connector hosts are handled by their own
  // scopes, so neither the base nor the open path grants connector write methods.
  const baseMethods = new Set<string>(policy.mode === 'open' ? BASE_EGRESS_METHODS : ['GET', 'HEAD']);
  const baseNetwork = buildCombinedNetwork(domainEntries, policy, opts, [...baseMethods]);

  const scopes: EgressScope[] = connectorSpecs.map((spec) => ({
    prefixes: spec.entries.map((entry) => entry.url),
    methods: new Set(spec.methods),
    ...(spec.query ? { query: spec.query } : {}),
    ...(spec.headerKeyValues ? { headerKeyValues: spec.headerKeyValues } : {}),
    ...(spec.token ? { token: spec.token } : {}),
    ...(spec.matchesRequest ? { matchesRequest: spec.matchesRequest } : {}),
    ...(spec.authorize ? { authorize: spec.authorize } : {}),
    ...(spec.forward ? { forward: spec.forward } : {}),
    // A scope network is never open-internet: its allow-list is exactly this
    // connector's hosts, so a redirect target outside them is refused by
    // just-bash's own allow-list re-check on each redirect hop.
    network: buildScopeNetwork(spec, opts),
  }));

  return { scopes, baseNetwork, baseMethods };
}

function buildScopeNetwork(
  spec: ConnectorScopeSpec,
  opts: { cloudflare: boolean; timeoutMs?: number },
): NetworkConfig {
  const network: NetworkConfig = {
    allowedMethods: [...new Set(spec.methods)] as NonNullable<NetworkConfig['allowedMethods']>,
    denyPrivateRanges: true,
    allowedUrlPrefixes: spec.entries.map(({ url, transform }) =>
      transform === undefined ? url : { url, transform },
    ),
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  };
  if (opts.cloudflare) {
    network._dnsResolve = dohResolve;
  }
  return network;
}

// Match a request URL against a method-map prefix using the SAME semantics as
// just-bash's allow-list: exact origin, then path-segment boundaries — NOT a
// raw string prefix. Without this a connector prefix `/v1` would wrongly match
// `/v10` (a sibling path served by a broader allow-list entry), leaking the
// connector's methods onto a path it does not govern.
export function matchesEgressPrefix(url: string, prefix: string): boolean {
  let target: URL;
  let base: URL;
  try {
    target = new URL(url);
    base = new URL(prefix);
  } catch {
    return false;
  }
  if (target.origin !== base.origin) return false;
  const basePath = base.pathname.replace(/\/+$/, '');
  if (basePath === '') return true; // whole-origin entry allows any path
  return target.pathname === basePath || target.pathname.startsWith(basePath + '/');
}

// Route each request to the delegate that owns its URL: a connector scope (whose
// own secure-fetch enforces that connector's hosts and methods, including across
// redirects) when a prefix matches, otherwise the base delegate at the baseline
// method set. A connector's write methods can therefore only ever reach that
// connector's own hosts.
export function createScopedFetch(params: {
  scopes: ScopedDelegate[];
  baseDelegate: SecureFetch;
  baseMethods: Set<string>;
}): SecureFetch {
  const routes = params.scopes
    .flatMap((scope) =>
      scope.prefixes.map((prefix) => ({
        prefix,
        methods: scope.methods,
        delegate: scope.delegate,
        matchesRequest: scope.matchesRequest,
        authorize: scope.authorize,
        forward: scope.forward,
        query: scope.query,
        headerKeyValues: scope.headerKeyValues,
        token: scope.token,
      })),
    )
    .sort((left, right) => right.prefix.length - left.prefix.length);

  return async (url, options) => {
    const method = (options?.method || 'GET').toUpperCase();
    // Several scopes can share a prefix (one guarded /search/code scope per
    // installation), so a guard rejection falls through to the NEXT matching
    // scope — but never past the matching set to the base delegate: base
    // rules (or operator Domains) could readmit a URL the guards exist to
    // deny. All matches rejected → policy denial, fail closed.
    const matching = routes.filter((entry) => matchesEgressPrefix(url, entry.prefix));
    const route = matching.find(
      (entry) => entry.matchesRequest === undefined || entry.matchesRequest(url),
    );
    if (route === undefined && matching.length > 0) {
      const error = new Error('URL blocked by connection policy: ' + url);
      error.name = 'BlockedUrlError';
      throw error;
    }
    const allowed = route ? route.methods : params.baseMethods;
    if (!allowed.has(method)) {
      const error = new Error(
        "HTTP method '" + method + "' not allowed. Allowed methods: " + [...allowed].join(', '),
      );
      error.name = 'MethodNotAllowedError';
      throw error;
    }
    if (route?.authorize && !(await route.authorize())) {
      const error = new Error('Connection authority changed; refresh the runtime.');
      error.name = 'BlockedUrlError';
      throw error;
    }
    const query = route?.query;
    const headerKeyValues = route?.headerKeyValues;
    const token = route?.token;
    // A query key goes on the URL, or the token in its header, only now, after every check, and every key part comes
    // off everything the caller sees.
    const send: SecureFetch = query?.length || headerKeyValues?.length
      ? async (target, sendOptions) => (await import('../connections/query-key.ts'))
        .sendWithQueryKey(query ?? [], route!.delegate, target, sendOptions, headerKeyValues ?? [])
      : token
        ? async (target, sendOptions) =>
          (await import('../connections/connection-token.ts')).sendWithToken(token, route!.delegate, target, sendOptions)
        : route ? route.delegate : params.baseDelegate;
    if (route?.forward) {
      return route.forward(
        { url, method, headers: new Headers(options?.headers) },
        (overrides) => send(url, { ...options, ...overrides }),
      );
    }
    return send(url, options);
  };
}

function buildDomainEntries(policy: EgressPolicy): PrefixEntry[] {
  if (policy.mode !== 'allowlist') return [];
  return [
    ...new Set(
      policy.domains
        .map(normalizeDomain)
        .filter((domain): domain is string => domain !== undefined),
    ),
  ].map((url) => ({ url }));
}

function buildConnectorScopeSpecs(connectors: ResolvedApiConnection[]): ConnectorScopeSpec[] {
  return connectors
    .filter((connector) => connector.headerValue || connector.query?.length || hasKeyHeaders(connector) || connector.token)
    .map((connector) => {
      const prefixes = connector.pathPrefixes.length > 0 ? connector.pathPrefixes : [''];
      const headers = {
        ...(connector.headerValue ? { [connector.headerName]: connector.headerValue } : {}),
        ...connector.keyHeaders,
      };
      const entries: PrefixEntry[] = connector.allowedHosts.flatMap((host) =>
        prefixes.map((prefix) => ({
          // Strip trailing slashes so routing (matchesEgressPrefix, which
          // normalizes) and enforcement (just-bash's raw allow-list entry) use
          // identical prefix semantics — otherwise `/v1/` would route into a
          // scope whose network rejects the very same URL.
          url: 'https://' + host + prefix.replace(/\/+$/, ''),
          ...(Object.keys(headers).length
            ? { transform: [{ headers }] as [{ headers: Record<string, string> }] }
            : {}),
        })),
      );
      return {
        entries,
        methods: connector.allowedMethods,
        ...(connector.query?.length ? { query: connector.query } : {}),
        ...(hasKeyHeaders(connector)
          ? { headerKeyValues: [...Object.values(connector.keyHeaders!), ...connector.keyValues ?? []] }
          : {}),
        ...(connector.token ? { token: connector.token } : {}),
        ...(connector.matchesRequest ? { matchesRequest: connector.matchesRequest } : {}),
        ...(connector.authorize ? { authorize: connector.authorize } : {}),
        ...(connector.forward ? { forward: connector.forward } : {}),
      };
    });
}

function hasKeyHeaders(connector: ResolvedApiConnection): boolean {
  return connector.keyHeaders !== undefined && Object.keys(connector.keyHeaders).length > 0;
}

function normalizeDomain(domain: string): string | undefined {
  const trimmed = domain.trim();
  if (trimmed === '') return undefined;

  const url = /^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

// NOT cached: just-bash calls this to validate that a hostname resolves to a
// public address, then fetches by hostname (it does not pin to the validated
// address). Caching the first result would let a rebinding hostname — public at
// first lookup, then repointed to a private/loopback address — keep passing the
// denyPrivateRanges check indefinitely. Resolve fresh on every request so the
// check reflects current DNS; the residual validate-vs-fetch window is a
// just-bash limitation (no address pinning) tracked separately.
function dohResolve(hostname: string): Promise<DnsResult[]> {
  return fetchDns(hostname.toLowerCase());
}

async function fetchDns(hostname: string): Promise<DnsResult[]> {
  const results = (await Promise.all([
    fetchDnsFamily(hostname, 'A', 1, 4),
    fetchDnsFamily(hostname, 'AAAA', 28, 6),
  ])).flat();

  if (results.length === 0) {
    // Do not use ENODATA/ENOTFOUND here. just-bash deliberately treats those
    // resolver codes as permission to continue with unpinned system DNS,
    // which would turn a DoH failure into a private-range validation bypass.
    throw new Error('DoH returned no A or AAAA records for ' + hostname);
  }

  return results;
}

async function fetchDnsFamily(
  hostname: string,
  queryType: 'A' | 'AAAA',
  answerType: 1 | 28,
  family: 4 | 6,
): Promise<DnsResult[]> {
  const response = await globalThis.fetch(
    'https://cloudflare-dns.com/dns-query?name=' + encodeURIComponent(hostname) +
      '&type=' + queryType,
    { headers: { accept: 'application/dns-json' } },
  );
  if (!response.ok) {
    throw new Error('DoH HTTP ' + response.status);
  }

  const payload = (await response.json()) as DnsResponse;
  if (!Number.isInteger(payload.Status) || payload.Status !== 0) {
    throw new Error(
      'DoH DNS status ' + (typeof payload.Status === 'number' ? payload.Status : 'invalid'),
    );
  }
  const answers = Array.isArray(payload.Answer) ? (payload.Answer as DnsAnswer[]) : [];
  return answers
    .filter((answer) => answer.type === answerType && typeof answer.data === 'string')
    .map((answer) => ({ address: answer.data as string, family }));
}

/** Shared virtual sandbox for ordinary and repository-fallback Agent turns. */
export function createConnectorScopedBash(
  policy: EgressPolicy,
  cloudflare: boolean,
  connectors: ResolvedApiConnection[],
): SandboxFactory {
  // The interpreter is a 1 MB bundle that only a running turn needs; loading
  // it inside the factory keeps it out of the Worker's startup graph.
  // curl would print a query key in its own URL, and a renewed token can't reach a shell: the shell mounts neither,
  // nor key parts.
  connectors = connectors.filter((connector) => !connector.query?.length && !hasKeyHeaders(connector) && !connector.token);
  return bash(async () => {
    const { Bash, InMemoryFs } = await import('just-bash');
    if (connectors.length === 0 && policy.mode !== 'open' && policy.domains.length === 0) {
      return new Bash({ fs: new InMemoryFs() });
    }
    const { scopes, baseNetwork, baseMethods } = buildEgressPlan(policy, { cloudflare }, connectors);
    const secureFetchOf = secureFetchFactory(Bash, InMemoryFs);
    const baseDelegate = secureFetchOf(baseNetwork);
    const delegates = scopes.map((scope) => ({ ...scope, delegate: secureFetchOf(scope.network) }));
    if (!baseDelegate || delegates.some(({ delegate }) => !delegate)) {
      // Without the scoped admission seam, credentials must never be mounted.
      return new Bash({ fs: new InMemoryFs() });
    }
    const fetch = createScopedFetch({ scopes: delegates as ScopedDelegate[], baseDelegate, baseMethods });
    return new Bash({ fs: new InMemoryFs(), fetch });
  });
}

type JustBashModule = typeof import('just-bash');

/** just-bash builds its allow-list-enforcing fetch per Bash instance; borrow it. */
function secureFetchFactory(
  BashClass: JustBashModule['Bash'],
  InMemoryFsClass: JustBashModule['InMemoryFs'],
): (network: NetworkConfig) => SecureFetch | undefined {
  return (network) =>
    (new BashClass({ fs: new InMemoryFsClass(), network }) as unknown as { secureFetch?: SecureFetch }).secureFetch;
}

/** A request body a Chickpea tool sends as real bytes, never as shell text. */
export type ConnectionRequestBody = Uint8Array | Blob | ReadableStream<Uint8Array>;

export type ConnectionFetchOptions = Omit<NonNullable<Parameters<SecureFetch>[1]>, 'body'> & {
  body?: ConnectionRequestBody;
};

export type ConnectionScopedFetch = (
  url: string,
  options?: ConnectionFetchOptions,
) => Promise<ConnectionFetchResult>;

const ALL_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']);

/**
 * The fetch a Worker-side tool uses to send a file to a connection. It is
 * built from the SAME per-connector scopes as the sandbox `curl`: each scope's
 * own just-bash secure fetch enforces that connector's hosts, path prefixes,
 * and methods, injects its credential, and applies the private-range and DNS
 * checks. Unlike the sandbox there is no base route: a URL no connection
 * governs is refused rather than sent through operator Domains or open mode.
 *
 * just-bash hands `body` to the platform fetch unchanged, so binary bodies
 * (bytes, a Blob, or a stream on Workers) arrive byte-exact; the shell's own
 * `curl` is what re-encodes file contents as text.
 */
export async function createConnectionScopedFetch(
  connectors: ResolvedApiConnection[],
  opts: { cloudflare: boolean; timeoutMs?: number },
): Promise<ConnectionScopedFetch | undefined> {
  const { scopes } = buildEgressPlan({ mode: 'allowlist', domains: [] }, opts, connectors);
  if (scopes.length === 0) return undefined;
  const { Bash, InMemoryFs } = await import('just-bash');
  const secureFetchOf = secureFetchFactory(Bash, InMemoryFs);
  const delegates = scopes.map((scope) => ({ ...scope, delegate: secureFetchOf(scope.network) }));
  if (delegates.some(({ delegate }) => !delegate)) return undefined;
  const refuse: SecureFetch = async (url) => {
    const error = new Error('URL is not governed by a connection: ' + url);
    error.name = 'BlockedUrlError';
    throw error;
  };
  const fetch = createScopedFetch({
    scopes: delegates as ScopedDelegate[],
    baseDelegate: refuse,
    // Every method reaches `refuse`, so an ungoverned URL reports the URL, not the method.
    baseMethods: ALL_HTTP_METHODS,
  });
  return (url, options) => fetch(url, options as Parameters<SecureFetch>[1]);
}
