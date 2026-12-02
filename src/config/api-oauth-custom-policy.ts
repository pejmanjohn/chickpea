/** A custom REST API's own sign-in as policy: its server, grant and write rules. Records: config/api-oauth-custom.ts. */
import { hasCredentialLikeContent, hasDisallowedControlCharacter, isRecord } from '../security/content-validation.ts';
import { validateMcpUrl } from './mcp-url.ts';
import type { ApiOAuthGrant, ApiOAuthProviderKind, ApiOAuthServer, ConnectionAccountPolicy } from './types.ts';

const MAX_CUSTOM_OAUTH_SCOPES = 20;
const MAX_SCOPE_TEXT = 4_096;
export const MAX_OAUTH_URL_LENGTH = 2_048;
/** RFC 6749 §3.3's scope-token. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
export const GRANTS: readonly ApiOAuthGrant[] = ['authorization_code', 'client_credentials'];
const SERVER_FIELDS = ['issuer', 'authorizationEndpoint', 'tokenEndpoint', 'audience', 'resource'] as const;

export interface SignInPolicy {
  authMode?: 'credential' | 'oauth' | undefined;
  oauthProvider?: ApiOAuthProviderKind | undefined;
  oauthServer?: ApiOAuthServer | undefined;
  oauthGrant?: ApiOAuthGrant | undefined;
}

export function isCustomSignIn(policy: SignInPolicy): boolean {
  return policy.authMode === 'oauth' && policy.oauthProvider === 'custom';
}

/** A custom sign-in's grant: one without `oauthGrant` is an authorization code sign-in. */
export function customSignInGrant(policy: Pick<SignInPolicy, 'oauthGrant'>): ApiOAuthGrant {
  return policy.oauthGrant ?? 'authorization_code';
}

/** The server as stored, compared and fenced: URLs as the SSRF guard returns them, so a respelled URL keeps the sign-in. */
export function canonicalOAuthServer(server: ApiOAuthServer | undefined): Record<(typeof SERVER_FIELDS)[number], string | null> {
  const url = (value: string | undefined) => {
    if (value === undefined) return null;
    const validated = validateMcpUrl(value);
    return validated.ok ? validated.url : value;
  };
  return {
    issuer: url(server?.issuer),
    authorizationEndpoint: url(server?.authorizationEndpoint),
    tokenEndpoint: url(server?.tokenEndpoint),
    audience: server?.audience ?? null,
    // Servers match a resource as a string, as they do an audience.
    resource: server?.resource ?? null,
  };
}

/** A copy of the server with its URLs in canonical form, as an account stores it. */
export function copyOAuthServer(server: ApiOAuthServer): ApiOAuthServer {
  const canonical = canonicalOAuthServer(server);
  return Object.fromEntries(SERVER_FIELDS.flatMap((field) =>
    canonical[field] === null ? [] : [[field, canonical[field]]])) as ApiOAuthServer;
}

/**
 * The server and grant a write that leaves them out keeps from the stored
 * connection, while it still signs in at its own server: a door that knows
 * only the older fields resends a custom sign-in without them.
 */
export function carriedSignInFields(
  written: SignInPolicy,
  named: Pick<SignInPolicy, 'oauthServer' | 'oauthGrant'>,
  stored: Pick<SignInPolicy, 'oauthServer' | 'oauthGrant'> | undefined,
): { oauthServer?: ApiOAuthServer; oauthGrant?: ApiOAuthGrant } {
  if (!isCustomSignIn(written)) return {};
  const oauthServer = named.oauthServer ?? stored?.oauthServer;
  const oauthGrant = named.oauthGrant ?? stored?.oauthGrant;
  return {
    ...(oauthServer ? { oauthServer: { ...oauthServer } } : {}),
    ...(oauthGrant ? { oauthGrant } : {}),
  };
}

/** Every account write passes here (config/store.ts), so only a custom sign-in stores a server or grant. */
export function withoutStaleSignInServer<T extends ConnectionAccountPolicy>(policy: T): T {
  if (policy.kind !== 'api' || isCustomSignIn(policy) || (!policy.oauthServer && !policy.oauthGrant)) return policy;
  const { oauthServer: _server, oauthGrant: _grant, ...rest } = policy;
  return rest as T;
}

interface CustomSignInRuleInput extends SignInPolicy {
  id: string;
  oauthScopes?: readonly string[] | undefined;
  oauthAppType?: 'workspace-internal' | 'external' | undefined;
}

/**
 * Why a custom sign-in can't be stored. A write as sent may leave out the
 * server or grant and carry the stored ones, so only the `merged` connection
 * must name a server, and only it is held to a grant it doesn't name.
 */
export function customSignInProblem(connection: CustomSignInRuleInput, merged = false): string | undefined {
  const { id } = connection;
  if (connection.oauthAppType !== undefined) {
    return `Connection ${id} doesn't sign in with Google, so it has no Google app audience.`;
  }
  if (connection.oauthGrant !== undefined && !GRANTS.includes(connection.oauthGrant)) {
    return `Connection ${id} gets its token by authorization_code or client_credentials.`;
  }
  const scopeProblem = connection.oauthScopes && scopesProblem(id, connection.oauthScopes);
  if (scopeProblem) return scopeProblem;
  const server = connection.oauthServer;
  if (!server) return merged ? `Connection ${id} needs its authorization server's issuer or token URL.` : undefined;
  return oauthServerProblem(id, server, merged || connection.oauthGrant ? customSignInGrant(connection) : undefined);
}

function oauthServerProblem(id: string, server: ApiOAuthServer, grant: ApiOAuthGrant | undefined): string | undefined {
  const named = server.authorizationEndpoint !== undefined || server.tokenEndpoint !== undefined;
  if (!isRecord(server) || Object.keys(server).some((field) => !(SERVER_FIELDS as readonly string[]).includes(field)) ||
      (server.issuer !== undefined && named)) {
    return `Connection ${id} names its authorization server by its issuer or by its URLs, not both.`;
  }
  if (server.issuer === undefined) {
    if (server.tokenEndpoint === undefined) {
      return `Connection ${id} needs its authorization server's issuer or token URL.`;
    }
    if (grant === 'authorization_code' && server.authorizationEndpoint === undefined) {
      return `Connection ${id} signs a person in, so it needs the sign-in URL beside the token URL.`;
    }
    if (grant === 'client_credentials' && server.authorizationEndpoint !== undefined) {
      return `Connection ${id} uses client credentials, so no one signs in and it has no sign-in URL.`;
    }
  }
  for (const field of ['issuer', 'authorizationEndpoint', 'tokenEndpoint', 'resource'] as const) {
    const value = server[field];
    if (value === undefined) continue;
    const problem = oauthUrlProblem(value);
    if (problem) return `Connection ${id} ${OAUTH_URL_NAMES[field]} ${problem}`;
  }
  const { audience } = server;
  if (audience !== undefined && (typeof audience !== 'string' || !/^\S{1,512}$/.test(audience) ||
      hasDisallowedControlCharacter(audience) || keyLike(audience))) {
    return `Connection ${id} audience is at most 512 characters without spaces, and never a key.`;
  }
  return undefined;
}

const OAUTH_URL_NAMES = {
  issuer: 'issuer',
  authorizationEndpoint: 'sign-in URL',
  tokenEndpoint: 'token URL',
  resource: 'resource',
} as const;

/**
 * A server URL is shown, fenced and exported. RFC 8414 gives an issuer no
 * query and RFC 8707 a resource none, nor do Okta's, Auth0's or Entra ID's
 * endpoints. Only the key signatures apply to the path: Entra ID's names a
 * tenant by GUID.
 */
function oauthUrlProblem(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !/^https:\/\//i.test(raw)) return 'must be an https URL.';
  const validated = validateMcpUrl(raw);
  // The account stores the canonical URL, which can be longer than the one written.
  if (!validated.ok) return `isn't allowed: ${validated.reason}`;
  if (validated.url.length > MAX_OAUTH_URL_LENGTH) {
    return `must be a URL of at most ${MAX_OAUTH_URL_LENGTH.toLocaleString('en-US')} characters.`;
  }
  if (raw.includes('#')) return 'can\'t have a fragment.';
  if (raw.includes('?')) return 'can\'t have a query.';
  return keyLike(raw) ? 'looks like it carries a key or token. Keys go in the connection\'s setup.' : undefined;
}

/** A key's signature as written or percent-decoded, or a secret assigned in place (`client_secret=…`). */
function keyLike(text: string): boolean {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // A malformed escape leaves the text as written.
  }
  return hasCredentialLikeContent(text) || hasCredentialLikeContent(decoded) ||
    /(?:secret|password|passwd|token|api[_-]?key)\s*=/i.test(decoded);
}

/** Many APIs need only an audience, so none is fine. */
function scopesProblem(id: string, scopes: readonly string[]): string | undefined {
  if (scopes.length > MAX_CUSTOM_OAUTH_SCOPES || new Set(scopes).size !== scopes.length) {
    return `Connection ${id} asks for 0 to ${MAX_CUSTOM_OAUTH_SCOPES} different scopes.`;
  }
  if (!scopes.every((scope) => typeof scope === 'string' && SCOPE_TOKEN.test(scope)) ||
      scopes.join(' ').length > MAX_SCOPE_TEXT || keyLike(scopes.join(' '))) {
    return `Connection ${id} scopes are OAuth scope names without spaces or quotes, ${MAX_SCOPE_TEXT.toLocaleString('en-US')} characters in all, and never a key.`;
  }
  return undefined;
}
