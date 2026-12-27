import { customSignInProblem, isCustomSignIn } from './api-oauth-custom-policy.ts';
import { isValidApiOAuthConnectionPolicy } from './api-oauth-policy.ts';
import { freshGithubConnection, isGithubAppManagedHost, mintableInstallation } from './github-app.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import { validateMcpUrl } from './mcp-url.ts';
import { hasCredentialLikeContent, hasDisallowedControlCharacter } from '../security/content-validation.ts';
import type { SettingsStore } from './settings-store.ts';
import type { PlatformEnv } from './state-backend.ts';
import type { ApiHostPaths, ApiOAuthGrant, ApiOAuthProviderKind, ApiOAuthServer, KeySending, RepositoryGrant } from './types.ts';
import {
  apiScopesOf,
  hostPathsFitLegacyFields,
  isHeaderPart,
  keySendingFitsLegacyFields,
  MAX_KEY_PARTS,
} from '../connections/key-sending.ts';

/**
 * The Agent write rules Admin and workspace management both enforce. Each
 * check returns what is wrong in words a person can act on, or undefined.
 */

/**
 * Every connection id an Agent write may name, on both doors: a provider id
 * for a connection account, or the id of a legacy Agent-row connection.
 */
export const CONNECTION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Flue's `defineSkill` name rule, so a stored skill never fails a turn. */
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_NAME_MAX_LENGTH = 64;
export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;
export const CONNECTION_GUIDE_MAX_LENGTH = 8_000;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]{1,128}$/;
/**
 * A value prefix is stored as plain config and exported in recipes, so it is
 * a short scheme such as "Bearer ", never a key: a long run of token
 * characters is refused, and so is anything headerValuePrefixSendable refuses.
 */
export const HEADER_VALUE_PREFIX_MAX_LENGTH = 32;
const TOKEN_LIKE_RUN = /[A-Za-z0-9_+/=.-]{16,}/;
/** A control character other than tab, which no header value can hold. */
const HEADER_VALUE_CONTROL = /[\u0000-\u0008\u000A-\u001F\u007F]/;

/** Whether a value prefix can start a header value at all: no line break or other control character. */
export function headerValuePrefixSendable(prefix: string): boolean {
  return !HEADER_VALUE_CONTROL.test(prefix);
}

function isHeaderValuePrefix(prefix: string): boolean {
  return prefix.length <= HEADER_VALUE_PREFIX_MAX_LENGTH && !TOKEN_LIKE_RUN.test(prefix) && headerValuePrefixSendable(prefix);
}

/**
 * Headers HTTP or the MCP transport sets on every request. A key never goes
 * in one. Host is where a request goes: the Node lane sends the Host it is
 * given (mcp-url.ts `nodePinnedFetch`), so a key in it would reach whichever
 * site that address serves under the name its prefix spells.
 */
const TRANSPORT_OWNED_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'content-type',
  'accept',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

export function isTransportOwnedHeader(name: string): boolean {
  return TRANSPORT_OWNED_HEADERS.has(name.toLowerCase());
}
/** Path-only: a query or fragment would widen credential injection to the whole path. */
const PATH_PREFIX_PATTERN = /^\/[^\s?#]*$/;
const QUERY_PARAMETER_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
export const KEY_LABEL_MAX_LENGTH = 40;
export const MAX_HOST_PATHS = 10;
const API_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

export const GITHUB_API_CONNECTION_ERROR =
  'GitHub is managed by the GitHub App integration; connect it in Settings → GitHub';
export const REVIEWED_CONNECTOR_SETUP_MESSAGE =
  'Add this connector from the Agent’s Connections tab so you can review its tool access.';
export const OVERLAPPING_CONNECTIONS_ERROR =
  'enabled connections must not cover overlapping URLs; narrow their hosts or path prefixes so each connection governs a distinct URL space';

interface SkillRuleInput {
  name: string;
  description: string;
  instructions: string;
}

interface McpConnectionRuleInput {
  id: string;
  url: string;
  authMode: 'none' | 'bearer' | 'oauth';
  headerNames: string[];
  credentialHeaderName?: string | undefined;
  credentialValuePrefix?: string | undefined;
  credentialOptional?: boolean | undefined;
  keySending?: KeySending | undefined;
  guide?: string | undefined;
}

interface ApiConnectionRuleInput {
  id: string;
  allowedHosts: string[];
  pathPrefixes: string[];
  headerName: string;
  headerValuePrefix?: string | undefined;
  allowedMethods: string[];
  enabled: boolean;
  authMode?: 'credential' | 'oauth' | undefined;
  oauthProvider?: ApiOAuthProviderKind | undefined;
  oauthScopes?: string[] | undefined;
  oauthAppType?: 'workspace-internal' | 'external' | undefined;
  oauthServer?: ApiOAuthServer | undefined;
  oauthGrant?: ApiOAuthGrant | undefined;
  identity?: object | undefined;
  keySending?: KeySending | undefined;
  hostPaths?: readonly ApiHostPaths[] | undefined;
  guide?: string | undefined;
}

export function skillsWriteProblem(skills: readonly SkillRuleInput[]): string | undefined {
  for (const { name, description, instructions } of skills) {
    if (!SKILL_NAME_PATTERN.test(name) || name.length > SKILL_NAME_MAX_LENGTH) {
      return `Skill name ${name} must be lowercase letters, digits, and single hyphens, at most ${SKILL_NAME_MAX_LENGTH} characters.`;
    }
    if (!description.trim() || description.trim().length > SKILL_DESCRIPTION_MAX_LENGTH) {
      return `Skill ${name} needs a description of at most ${SKILL_DESCRIPTION_MAX_LENGTH} characters.`;
    }
    if (!instructions.trim()) return `Skill ${name} needs instructions.`;
  }
  return uniqueIds(skills.map(({ name }) => name)) ? undefined : 'skill names must be unique';
}

export function mcpConnectionsWriteProblem(connections: readonly McpConnectionRuleInput[]): string | undefined {
  for (const connection of connections) {
    if (!validateMcpUrl(connection.url).ok) return `The URL of connection ${connection.id} is not allowed.`;
    if (!connection.headerNames.every((name) => HEADER_NAME_PATTERN.test(name))) {
      return `Connection ${connection.id} has a header name that is not allowed.`;
    }
    const owned = connection.headerNames.find(isTransportOwnedHeader);
    if (owned !== undefined) {
      return `Connection ${connection.id} can't send its key in ${owned}: HTTP or the MCP transport sets that header itself.`;
    }
    const credentialHeader = connection.credentialHeaderName?.toLowerCase();
    if (credentialHeader !== undefined &&
        !connection.headerNames.some((name) => name.toLowerCase() === credentialHeader)) {
      return 'credential header must be declared in headerNames';
    }
    const keyProblem = connection.keySending && keySendingProblem(connection.id, 'mcp', connection, connection.keySending);
    if (keyProblem) return keyProblem;
    const guideProblem = connectionGuideProblem(connection);
    if (guideProblem) return guideProblem;
  }
  return uniqueIds(connections.map(({ id }) => id)) ? undefined : 'connection ids must be unique';
}

/** Every rule for API connections, each value prefix checked as new. */
export function apiConnectionsWriteProblem(connections: readonly ApiConnectionRuleInput[]): string | undefined {
  return apiConnectionsShapeProblem(connections) ?? headerValuePrefixProblem(connections);
}

/**
 * Every rule for API connections but the value prefix's. Only an Agent edit,
 * which resends the Agent's stored connections, uses it, and checks prefixes
 * with headerValuePrefixProblem once it has read them.
 */
export function apiConnectionsShapeProblem(connections: readonly ApiConnectionRuleInput[]): string | undefined {
  for (const connection of connections) {
    if (connection.allowedHosts.length === 0) return 'allowed hosts must not be empty';
    if (connection.allowedHosts.some(isGithubAppManagedHost)) return GITHUB_API_CONNECTION_ERROR;
    if (!connection.allowedHosts.every(isAllowedConnectorHost)) {
      return `Connection ${connection.id} has a host that is not allowed.`;
    }
    if (!connection.pathPrefixes.every((prefix) => PATH_PREFIX_PATTERN.test(prefix) && prefix.length <= 512)) {
      return `Connection ${connection.id} path prefixes must be paths without a query or fragment.`;
    }
    if (!HEADER_NAME_PATTERN.test(connection.headerName)) {
      return `Connection ${connection.id} has a header name that is not allowed.`;
    }
    if (isTransportOwnedHeader(connection.headerName)) {
      return `Connection ${connection.id} can't send its key in ${connection.headerName}: HTTP sets that header itself.`;
    }
    if (connection.allowedMethods.length === 0 ||
        !connection.allowedMethods.every((method) => API_METHODS.has(method))) {
      return `Connection ${connection.id} methods must be GET, HEAD, POST, PUT, PATCH or DELETE.`;
    }
    if (isCustomSignIn(connection)) {
      const signInProblem = customSignInProblem(connection);
      if (signInProblem) return signInProblem;
    } else {
      const oauthPolicyValid = connection.authMode === 'oauth'
        ? isValidApiOAuthConnectionPolicy(connection) && connection.oauthAppType !== undefined
        : connection.oauthProvider === undefined && connection.oauthScopes === undefined &&
          connection.oauthAppType === undefined && connection.identity === undefined;
      if (!oauthPolicyValid || connection.oauthServer !== undefined || connection.oauthGrant !== undefined) {
        return 'OAuth connection policy is invalid';
      }
    }
    const keyProblem = connection.keySending && keySendingProblem(connection.id, 'api', connection, connection.keySending);
    if (keyProblem) return keyProblem;
    const hostPathsProblem = connection.hostPaths && apiHostPathsProblem(connection, connection.hostPaths);
    if (hostPathsProblem) return hostPathsProblem;
    const guideProblem = connectionGuideProblem(connection);
    if (guideProblem) return guideProblem;
  }
  if (!uniqueIds(connections.map(({ id }) => id))) return 'connection ids must be unique';
  return hasOverlappingConnections(connections) ? OVERLAPPING_CONNECTIONS_ERROR : undefined;
}

/**
 * A connection's keys beyond the one its legacy fields describe: 1 to 4 typed
 * keys, each to its own header or query parameter, or (MCP only) a server URL
 * that holds the secret. Labels and names are policy, stored in the clear and
 * exported, so none may hold a key. The legacy fields must say exactly what
 * the keys stand for (connections/key-sending.ts).
 */
function keySendingProblem(
  id: string,
  lane: 'api' | 'mcp',
  connection: Parameters<typeof keySendingFitsLegacyFields>[0],
  keySending: KeySending,
): string | undefined {
  if (connection.authMode === 'oauth') return `Connection ${id} signs in, so it sends no key of its own.`;
  if (keySending.kind === 'server_url' && lane === 'api') {
    return `Connection ${id} can't take a server URL as its key: only an MCP server can.`;
  }
  if (keySending.kind === 'parts') {
    const { parts } = keySending;
    if (parts.length < 1 || parts.length > MAX_KEY_PARTS) return `Connection ${id} sends 1 to ${MAX_KEY_PARTS} keys.`;
    const [only] = parts;
    if (parts.length === 1 && only && isHeaderPart(only)) {
      return `Connection ${id} sends one key in one header: set its header name and prefix instead of key parts.`;
    }
    const names = new Set<string>();
    for (const part of parts) {
      const { label } = part;
      if (!label.trim() || label.length > KEY_LABEL_MAX_LENGTH || hasDisallowedControlCharacter(label) ||
          hasCredentialLikeContent(label)) {
        return `Connection ${id} key labels name each key in at most ${KEY_LABEL_MAX_LENGTH} characters, and are never a key.`;
      }
      if (isHeaderPart(part)) {
        if (!HEADER_NAME_PATTERN.test(part.header) || hasCredentialLikeContent(part.header)) {
          return `Connection ${id} has a header name that is not allowed.`;
        }
        if (isTransportOwnedHeader(part.header)) {
          return `Connection ${id} can't send its key in ${part.header}: HTTP sets that header itself.`;
        }
        if (part.prefix !== undefined && !isHeaderValuePrefix(part.prefix)) {
          return `Connection ${id} value prefix is the text before the key, such as "Bearer ", at most ${HEADER_VALUE_PREFIX_MAX_LENGTH} characters. Keys go in the connection's setup.`;
        }
      } else if (!QUERY_PARAMETER_PATTERN.test(part.query) || hasCredentialLikeContent(part.query)) {
        return `Connection ${id} has a query parameter name that is not allowed.`;
      }
      const name = isHeaderPart(part) ? `the ${part.header} header` : `the ${part.query} parameter`;
      if (names.has(name.toLowerCase())) return `Connection ${id} sends two keys in ${name}.`;
      names.add(name.toLowerCase());
    }
  }
  return keySendingFitsLegacyFields(connection, keySending)
    ? undefined
    : `Connection ${id} header fields must say how its keys are sent.`;
}

/** Each host with its own path prefixes: they only narrow where the key goes. */
function apiHostPathsProblem(connection: ApiConnectionRuleInput, hostPaths: readonly ApiHostPaths[]): string | undefined {
  const { id } = connection;
  if (connection.authMode === 'oauth') return `Connection ${id} signs in, so its hosts take no paths of their own.`;
  if (hostPaths.length < 1 || hostPaths.length > MAX_HOST_PATHS) {
    return `Connection ${id} lists 1 to ${MAX_HOST_PATHS} hosts with their path prefixes.`;
  }
  const hosts = new Set<string>();
  for (const { host, pathPrefixes } of hostPaths) {
    if (isGithubAppManagedHost(host)) return GITHUB_API_CONNECTION_ERROR;
    if (!isAllowedConnectorHost(host)) return `Connection ${id} has a host that is not allowed.`;
    if (hosts.has(host.toLowerCase())) return `Connection ${id} lists ${host} twice.`;
    hosts.add(host.toLowerCase());
    if (pathPrefixes.length === 0 ||
        !pathPrefixes.every((prefix) => PATH_PREFIX_PATTERN.test(prefix) && prefix.length <= 512)) {
      return `Connection ${id} needs at least one path prefix for ${host}, each a path without a query or fragment; "/" is the whole host.`;
    }
  }
  return hostPathsFitLegacyFields(connection, hostPaths)
    ? undefined
    : `Connection ${id} hosts and path prefixes must be exactly those its hosts with paths list.`;
}

type PrefixRuleInput = Pick<ApiConnectionRuleInput, 'id' | 'headerValuePrefix'>;

/**
 * A new or changed value prefix must be a short scheme, never a key. A prefix
 * a connection already stores is kept as it is, so an Agent saved before this
 * rule keeps saving until someone changes that prefix.
 */
export function headerValuePrefixProblem(
  connections: readonly PrefixRuleInput[],
  stored: readonly PrefixRuleInput[] = [],
): string | undefined {
  for (const { id, headerValuePrefix } of connections) {
    if (headerValuePrefix === undefined || isHeaderValuePrefix(headerValuePrefix)) continue;
    if (stored.some((kept) => kept.id === id && kept.headerValuePrefix === headerValuePrefix)) continue;
    return `Connection ${id} value prefix is the text before the key, such as "Bearer ", at most ${HEADER_VALUE_PREFIX_MAX_LENGTH} characters. Keys go in the connection's setup.`;
  }
  return undefined;
}

/** The guide becomes instructions the owning Agent reads, so it holds plain text and never a key. */
function connectionGuideProblem({ id, guide }: { id: string; guide?: string | undefined }): string | undefined {
  if (guide === undefined) return undefined;
  if (guide.trim().length > CONNECTION_GUIDE_MAX_LENGTH) {
    return `Connection ${id} guide must be at most 8,000 characters.`;
  }
  if (hasDisallowedControlCharacter(guide)) return `Connection ${id} guide cannot contain control characters.`;
  if (hasCredentialLikeContent(guide)) {
    return `Connection ${id} guide cannot contain a key or token. Keys go in the connection's setup.`;
  }
  return undefined;
}

export function isAllowedConnectorHost(host: string): boolean {
  // Wildcards need a custom SecureFetch wrapper (documented follow-up).
  if (host.includes('*')) return false;
  const result = validateMcpUrl(`https://${host}`);
  if (!result.ok) return false;
  // `allowedHosts` stores hosts, not URLs. Keep the SSRF validation above as
  // the security boundary, then reject values that smuggle in URL components.
  const url = new URL(result.url);
  return url.hostname.toLowerCase() === host.toLowerCase() &&
    url.port === '' && url.pathname === '/' && url.search === '';
}

// just-bash applies EVERY allow-list transform whose prefix matches a request,
// so two connections that cover an overlapping URL space would inject both
// credentials into one request, leaking one connection's secret to the other's
// endpoint. Each connection must govern a distinct URL space.
type ConnectionScope = {
  allowedHosts: readonly string[];
  pathPrefixes: readonly string[];
  hostPaths?: readonly ApiHostPaths[] | undefined;
  enabled: boolean;
};

export function hasOverlappingConnections(connections: readonly ConnectionScope[]): boolean {
  return connections.some((left, index) =>
    connections.slice(index + 1).some((right) => connectionsOverlap(left, right)));
}

/**
 * On a deployment that serves many installations, each repository grant takes
 * its installation from the workspace's own GitHub connection. A grant the
 * connection cannot mint stays only exactly as it was stored.
 */
export async function platformRepositoryGrants(
  settingsStore: SettingsStore,
  env: PlatformEnv | undefined,
  grants: RepositoryGrant[],
  stored: RepositoryGrant[] = [],
): Promise<RepositoryGrant[] | 'github_account_not_connected'> {
  if (!deploymentServesManyInstallations(env) || grants.length === 0) return grants;
  const connection = await freshGithubConnection(settingsStore, env);
  const saved: RepositoryGrant[] = [];
  for (const grant of grants) {
    const installationId = mintableInstallation(connection, grant);
    if (installationId !== undefined) {
      saved.push({ ...grant, installationId });
      continue;
    }
    const prior = stored.find(({ id }) => id === grant.id);
    if (!prior || prior.accountLogin !== grant.accountLogin || prior.fullName !== grant.fullName ||
        (prior.allRepos === true) !== (grant.allRepos === true) || prior.installationId !== grant.installationId) {
      return 'github_account_not_connected';
    }
    saved.push({ ...prior, enabled: grant.enabled });
  }
  return saved;
}

function uniqueIds(ids: readonly string[]): boolean {
  return new Set(ids).size === ids.length;
}

// Two path prefixes overlap when they are equal or one is a segment-ancestor
// of the other (`/v1` and `/v1/tasks`, but not `/v1` and `/v10`). An empty
// list means the whole host, which overlaps every path.
function pathPrefixesOverlap(left: readonly string[], right: readonly string[]): boolean {
  if (left.length === 0 || right.length === 0) return true;
  return left.some((rawLeft) => right.some((rawRight) => {
    const a = rawLeft.replace(/\/+$/, '');
    const b = rawRight.replace(/\/+$/, '');
    if (a === b) return true;
    const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
    return shorter === '' || longer.startsWith(shorter + '/');
  }));
}

/** Two connections overlap where any host of one shares a host and a path with the other, per `hostPaths` entry. */
function connectionsOverlap(left: ConnectionScope, right: ConnectionScope): boolean {
  if (!left.enabled || !right.enabled) return false;
  return apiScopesOf(left).some((leftScope) => apiScopesOf(right).some((rightScope) => {
    const rightHosts = new Set(rightScope.hosts.map((host) => host.toLowerCase()));
    return leftScope.hosts.some((host) => rightHosts.has(host.toLowerCase())) &&
      pathPrefixesOverlap(leftScope.pathPrefixes, rightScope.pathPrefixes);
  }));
}
