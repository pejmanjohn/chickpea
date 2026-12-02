import {
  createConnectionScopedFetch,
  type ConnectionScopedFetch,
  type ResolvedApiConnection,
} from '../config/egress.ts';
import { basicHeaderSecrets } from './key-sending.ts';
import { secretForms } from './response.ts';

/** What the model may know about a connection: never its credential. */
export interface ConnectionDeclaration {
  id: string;
  displayName: string;
  allowedHosts: string[];
  pathPrefixes: string[];
  allowedMethods: string[];
  /** `https://<host><prefix>` for each host and path prefix a scope actually pairs. */
  urlPrefixes: string[];
  /** The request header that carries the credential; a request may not set it. */
  headerName: string;
  /** The query parameters that carry a key; a request may not name them. */
  queryParams: string[];
  /** The headers key parts go in; a request may not set them. */
  keyHeaderNames: string[];
}

export interface ConnectionFetch {
  fetch: ConnectionScopedFetch;
  /** The credential values in play, removed from anything the model reads; a renewed token joins them as it is sent. */
  readonly secrets: readonly string[];
  /** Takes query keys out of a body by parameter name (query-key.ts). */
  clean?: (text: string) => string;
}

/** This turn's live API connections, each sendable only through its own scopes. */
export interface ConnectionAccess {
  connections: ConnectionDeclaration[];
  /** A fetch governed by ONE connection's scopes, so a shared host never borrows another's credential. */
  fetchFor(connectionId: string): Promise<ConnectionFetch | undefined>;
  /** A fetch governed by every connection's scopes, routed by URL. */
  fetchAll(): Promise<ConnectionFetch | undefined>;
}

export interface ResolvedConnectionEntry {
  policy: { id: string; displayName: string; headerName: string };
  /** Credential-bearing connectors, GitHub hosts already removed. */
  connectors: ResolvedApiConnection[];
}

/**
 * Build the turn's connection access from connections resolved live. The
 * declarations are the connectors' own hosts, prefixes, and methods (after
 * `filter`), so a declaration never names more than its scopes enforce.
 */
export function buildConnectionAccess(
  resolved: readonly ResolvedConnectionEntry[],
  options: {
    cloudflare: boolean;
    timeoutMs: number;
    filter?: (connector: ResolvedApiConnection) => boolean;
  },
): ConnectionAccess {
  const entries = resolved
    .map(({ policy, connectors }) => ({
      policy,
      connectors: connectors.filter((connector) => options.filter?.(connector) ?? true),
    }))
    .filter(({ connectors }) => connectors.length > 0);
  const open = async (connectors: ResolvedApiConnection[]): Promise<ConnectionFetch | undefined> => {
    const fetch = await createConnectionScopedFetch(connectors, {
      cloudflare: options.cloudflare,
      timeoutMs: options.timeoutMs,
    });
    if (!fetch) return undefined;
    const query = connectors.flatMap((connector) => connector.query ?? []);
    const clean = query.length ? (await import('./query-key.ts')).queryKeyCleaner(query) : undefined;
    const fixed = connectionSecrets(connectors);
    const tokens = connectors.flatMap(({ token }) => token ? [token] : []);
    return {
      fetch,
      // Read after the request, so every token a request sent, renewed or not, is in it.
      get secrets() {
        return tokens.length
          ? unique([...fixed, ...tokens.flatMap(({ prefix, sent }) => sent.flatMap((value) => [prefix + value, ...secretForms(value)]))])
          : fixed;
      },
      ...(clean ? { clean } : {}),
    };
  };
  return {
    connections: entries.map(({ policy, connectors }) => ({
      id: policy.id,
      displayName: policy.displayName,
      allowedHosts: unique(connectors.flatMap(({ allowedHosts }) => allowedHosts)),
      pathPrefixes: unique(connectors.flatMap(({ pathPrefixes }) => pathPrefixes)),
      allowedMethods: unique(connectors.flatMap(({ allowedMethods }) => allowedMethods.map((m) => m.toUpperCase()))),
      urlPrefixes: unique(connectors.flatMap(({ allowedHosts, pathPrefixes }) =>
        allowedHosts.flatMap((host) =>
          (pathPrefixes.length > 0 ? pathPrefixes : ['']).map((prefix) =>
            'https://' + host + prefix.replace(/\/+$/, ''))))),
      headerName: policy.headerName,
      queryParams: unique(connectors.flatMap(({ query }) => (query ?? []).map(({ name }) => name))),
      keyHeaderNames: unique(connectors.flatMap(({ keyHeaders }) => Object.keys(keyHeaders ?? {}))),
    })),
    fetchFor: async (connectionId) => {
      const entry = entries.find(({ policy }) => policy.id === connectionId);
      return entry ? open(entry.connectors) : undefined;
    },
    fetchAll: () => open(entries.flatMap(({ connectors }) => connectors)),
  };
}

/** Each credential value, header, key part or query, in every form a service may echo it. */
function connectionSecrets(connectors: readonly ResolvedApiConnection[]): string[] {
  const headerSecrets = (name: string, value: string) =>
    [value, ...secretForms(value.replace(/^\S+\s+/, '')), ...basicHeaderSecrets(name, value)];
  return unique(connectors.flatMap(({ headerName, headerValue, query, keyHeaders, keyValues }) => [
    ...(headerValue ? headerSecrets(headerName, headerValue) : []),
    ...Object.entries(keyHeaders ?? {}).flatMap(([name, value]) => [...headerSecrets(name, value), ...secretForms(value)]),
    ...(keyValues ?? []).flatMap(secretForms),
    ...(query ?? []).flatMap(({ value }) => secretForms(value)),
  ]));
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
