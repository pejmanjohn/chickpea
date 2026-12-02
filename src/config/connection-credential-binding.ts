import { createHash, randomUUID } from 'node:crypto';

import { canonicalHostPaths, canonicalKeySending, secretKindOf } from '../connections/key-sending.ts';
import { canonicalOAuthServer, customSignInGrant } from './api-oauth-custom-policy.ts';
import { canonicalMcpServerUrl } from './mcp-url.ts';
import type { ApiConnectionConfig, McpConnectionConfig } from './types.ts';

const CREDENTIAL_REF_PATTERN = /^connection_[0-9a-f]{32}$/;
const AGENT_CREDENTIAL_INCARNATION_PATTERN = /^agent_[0-9a-f]{32}$/;

export interface AgentConnectionCredentialResets {
  mcp?: readonly string[];
  api?: readonly string[];
}

export interface AgentConnectionCredentialRequirements {
  agent?: string;
  mcp?: Readonly<Record<string, string>>;
  api?: Readonly<Record<string, string>>;
}

export function validAgentCredentialIncarnation(value: string | undefined): value is string {
  return value !== undefined && AGENT_CREDENTIAL_INCARNATION_PATTERN.test(value);
}

export function newAgentCredentialIncarnation(): string {
  return `agent_${randomUUID().replaceAll('-', '')}`;
}

export function agentCredentialConfigurationBinding(incarnation: string | undefined): string {
  if (!validAgentCredentialIncarnation(incarnation)) {
    throw new Error('Agent credential configuration binding is unavailable');
  }
  return `v1:${createHash('sha256')
    .update('agent')
    .update('\0')
    .update(incarnation)
    .digest('base64url')}`;
}

export function validConnectionCredentialRef(value: string | undefined): value is string {
  return value !== undefined && CREDENTIAL_REF_PATTERN.test(value);
}

export function newConnectionCredentialRef(): string {
  return `connection_${randomUUID().replaceAll('-', '')}`;
}

export function reconcileMcpCredentialRefs(
  current: readonly McpConnectionConfig[],
  next: readonly McpConnectionConfig[],
  resetIds: ReadonlySet<string> = new Set(),
): McpConnectionConfig[] {
  const currentById = new Map(current.map((connection) => [connection.id, connection]));
  return next.map((connection) => {
    const previous = currentById.get(connection.id);
    const credentialRef = previous && !resetIds.has(connection.id) &&
        validConnectionCredentialRef(previous.credentialRef) &&
        sameMcpCredentialPolicy(previous, connection)
      ? previous.credentialRef
      : newConnectionCredentialRef();
    return { ...connection, credentialRef };
  });
}

export function reconcileApiCredentialRefs(
  current: readonly ApiConnectionConfig[],
  next: readonly ApiConnectionConfig[],
  resetIds: ReadonlySet<string> = new Set(),
): ApiConnectionConfig[] {
  const currentById = new Map(current.map((connection) => [connection.id, connection]));
  return next.map((connection) => {
    const previous = currentById.get(connection.id);
    const credentialRef = previous && !resetIds.has(connection.id) &&
        validConnectionCredentialRef(previous.credentialRef) &&
        sameApiCredentialPolicy(previous, connection)
      ? previous.credentialRef
      : newConnectionCredentialRef();
    return { ...connection, credentialRef };
  });
}

export function sameMcpCredentialPolicy(
  left: McpConnectionConfig,
  right: McpConnectionConfig,
): boolean {
  return comparableMcpCredentialPolicy(left) === comparableMcpCredentialPolicy(right);
}

export function mcpCredentialBinding(connection: McpConnectionConfig): string {
  if (!validConnectionCredentialRef(connection.credentialRef)) {
    throw new Error('MCP connection credential binding is unavailable');
  }
  // Hashes the URL as stored: an operator's MCP_AGENT_*_BINDING variable
  // pins this value, so canonicalizing here would orphan it for raw URLs.
  return credentialBinding('mcp', connection.credentialRef, canonicalMcpCredentialPolicy(connection));
}

export function boundMcpCredentialRef(agentId: string, connection: McpConnectionConfig) {
  if (!validConnectionCredentialRef(connection.credentialRef)) {
    throw new Error('MCP connection credential binding is unavailable');
  }
  return {
    agentId,
    connectionId: connection.id,
    credentialRef: connection.credentialRef,
    credentialBinding: mcpCredentialBinding(connection),
  };
}

export function sameApiCredentialPolicy(
  left: ApiConnectionConfig,
  right: ApiConnectionConfig,
): boolean {
  return canonicalApiCredentialPolicy(left) === canonicalApiCredentialPolicy(right);
}

export function apiCredentialBinding(connection: ApiConnectionConfig): string {
  if (!validConnectionCredentialRef(connection.credentialRef)) {
    throw new Error('API connection credential binding is unavailable');
  }
  return credentialBinding('api', connection.credentialRef, canonicalApiCredentialPolicy(connection));
}

export function boundApiCredentialRef(agentId: string, connection: ApiConnectionConfig) {
  if (!validConnectionCredentialRef(connection.credentialRef)) {
    throw new Error('API connection credential binding is unavailable');
  }
  return {
    agentId,
    connectionId: connection.id,
    credentialRef: connection.credentialRef,
    credentialBinding: apiCredentialBinding(connection),
  };
}

/**
 * Whether a saved key may stay with a connection account through an edit:
 * where the key can go is unchanged. Header, prefix, methods, check path and
 * transport are how it is sent, and may change under it.
 */
export function sameMcpCredentialDestination(
  left: Pick<McpConnectionConfig, McpDestinationField>,
  right: Pick<McpConnectionConfig, McpDestinationField>,
): boolean {
  return mcpCredentialDestination(left) === mcpCredentialDestination(right);
}

/** See sameMcpCredentialDestination. */
export function sameApiCredentialDestination(
  left: Pick<ApiConnectionConfig, ApiDestinationField>,
  right: Pick<ApiConnectionConfig, ApiDestinationField>,
): boolean {
  return apiCredentialDestination(left) === apiCredentialDestination(right);
}

type ConnectionAccountLanePolicy = { lane: 'mcp'; policy: McpConnectionConfig } | { lane: 'api'; policy: ApiConnectionConfig };

/** Fences a connection account's setup link to its secret slot and the destination its key goes to. */
export function connectionAccountCredentialBinding(secretRefId: string, connection: ConnectionAccountLanePolicy): string {
  return `v3:${bindingDigest(
    connection.lane,
    secretRefId,
    connection.lane === 'mcp' ? mcpCredentialDestination(connection.policy) : apiCredentialDestination(connection.policy),
  )}`;
}

/**
 * Whether a binding a setup link stored still fences this connection. A link
 * made before destination bindings stored the whole credential policy, which
 * matches only while nothing in it changed, so it still holds.
 */
export function connectionAccountCredentialBindingHolds(
  stored: string | undefined,
  secretRefId: string,
  connection: ConnectionAccountLanePolicy,
): boolean {
  if (stored === undefined) return false;
  return stored === connectionAccountCredentialBinding(secretRefId, connection) ||
    stored === credentialBinding(
      connection.lane,
      secretRefId,
      connection.lane === 'mcp'
        ? comparableMcpCredentialPolicy(connection.policy)
        : canonicalApiCredentialPolicy(connection.policy),
    );
}

type McpDestinationField = 'presetId' | 'url' | 'transport' | 'authMode' | 'oauthScope' | 'credentialHeaderName' | 'keySending';
type ApiDestinationField = 'presetId' | 'allowedHosts' | 'pathPrefixes' | 'headerName' | 'headerValuePrefix' | 'authMode' |
  'oauthProvider' | 'oauthScopes' | 'oauthAppType' | 'keySending' | 'hostPaths' | 'oauthServer' | 'oauthGrant';

/**
 * The server a key goes to and what kind of secret it is. A key in
 * Authorization as a bearer token and a key in another header are one kind,
 * so moving it between them keeps it; a sign-in's tokens are another, and so
 * are keys in the v2 slots: `keys:<n>` for n typed keys, or a server URL that
 * holds the secret (connections/key-sending.ts). A key's new header or
 * transport is checked with the key before it counts
 * (management/saved-key-check.ts); a sign-in's tokens are not, so for a
 * sign-in how they are sent stays part of the fence.
 */
function mcpCredentialDestination(connection: Pick<McpConnectionConfig, McpDestinationField>): string {
  const secret = secretKindOf(connection);
  return JSON.stringify({
    presetId: connection.presetId ?? null,
    url: canonicalMcpServerUrl(connection.url),
    secret,
    signIn: secret === 'oauth' ? { scope: connection.oauthScope ?? null, transport: connection.transport } : null,
  });
}

/** `hostPaths`, and a custom sign-in's server and grant, appear only when present, so a legacy row hashes as it did. */
function apiCredentialDestination(connection: Pick<ApiConnectionConfig, ApiDestinationField>): string {
  const oauth = connection.authMode === 'oauth';
  return JSON.stringify({
    presetId: connection.presetId ?? null,
    allowedHosts: sorted(connection.allowedHosts, (value) => value.toLowerCase()),
    pathPrefixes: sorted(connection.pathPrefixes),
    ...(connection.hostPaths ? { hostPaths: canonicalHostPaths(connection.hostPaths) } : {}),
    secret: secretKindOf(connection),
    signIn: oauth
      ? {
          provider: connection.oauthProvider ?? null,
          scopes: sorted(connection.oauthScopes ?? []),
          appType: connection.oauthAppType ?? null,
          headerName: connection.headerName.toLowerCase(),
          headerValuePrefix: connection.headerValuePrefix ?? '',
          ...customSignInDestination(connection),
        }
      : null,
  });
}

function customSignInDestination(connection: Pick<ApiConnectionConfig, 'oauthProvider' | 'oauthServer' | 'oauthGrant'>) {
  return connection.oauthProvider === 'custom'
    ? { server: canonicalOAuthServer(connection.oauthServer), grant: customSignInGrant(connection) }
    : {};
}

/** The policy with its server URL in canonical form, so a row stored raw matches its rewrite. */
function comparableMcpCredentialPolicy(connection: McpConnectionConfig): string {
  return canonicalMcpCredentialPolicy({ ...connection, url: canonicalMcpServerUrl(connection.url) });
}

function canonicalMcpCredentialPolicy(connection: McpConnectionConfig): string {
  return JSON.stringify({
    presetId: connection.presetId ?? null,
    url: connection.url,
    transport: connection.transport,
    authMode: connection.authMode,
    oauthScope: connection.oauthScope ?? null,
    headerNames: sorted(connection.headerNames, (value) => value.toLowerCase()),
    credentialHeaderName: connection.credentialHeaderName?.toLowerCase() ?? null,
    credentialValuePrefix: connection.credentialValuePrefix ?? '',
    credentialOptional: connection.credentialOptional === true,
    ...(connection.keySending ? { keySending: canonicalKeySending(connection.keySending) } : {}),
  });
}

function canonicalApiCredentialPolicy(connection: ApiConnectionConfig): string {
  return JSON.stringify({
    presetId: connection.presetId ?? null,
    allowedHosts: sorted(connection.allowedHosts, (value) => value.toLowerCase()),
    pathPrefixes: sorted(connection.pathPrefixes),
    headerName: connection.headerName.toLowerCase(),
    headerValuePrefix: connection.headerValuePrefix ?? '',
    allowedMethods: sorted(connection.allowedMethods, (value) => value.toUpperCase()),
    authMode: connection.authMode ?? 'credential',
    oauthProvider: connection.oauthProvider ?? null,
    oauthScopes: sorted(connection.oauthScopes ?? []),
    oauthAppType: connection.oauthAppType ?? null,
    ...(connection.keySending ? { keySending: canonicalKeySending(connection.keySending) } : {}),
    ...(connection.hostPaths ? { hostPaths: canonicalHostPaths(connection.hostPaths) } : {}),
    ...customSignInDestination(connection),
  });
}

function sorted(values: readonly string[], normalize: (value: string) => string = String): string[] {
  return values.map(normalize).sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
}

function credentialBinding(
  lane: 'mcp' | 'api',
  credentialRef: string,
  canonicalPolicy: string,
): string {
  return `v2:${bindingDigest(lane, credentialRef, canonicalPolicy)}`;
}

function bindingDigest(lane: 'mcp' | 'api', credentialRef: string, canonical: string): string {
  return createHash('sha256')
    .update(lane)
    .update('\0')
    .update(credentialRef)
    .update('\0')
    .update(canonical)
    .digest('base64url');
}
