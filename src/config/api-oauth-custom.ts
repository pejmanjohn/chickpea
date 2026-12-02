/**
 * A custom REST API's own sign-in, as stored: under the API lane's keys,
 * `connector.<account>.account.oauth.{client,pending,tokens}`, the person's
 * registered app, a sign-in in flight and the token bundle. Google's parsers
 * (config/api-oauth.ts) read each as invalid storage, so a build that predates
 * them sends nothing. No build sends with them yet (connections/key-sending.ts).
 */
import { createHash } from 'node:crypto';

import { isRecord } from '../security/content-validation.ts';
import { AGENT_ID_PATTERN } from './agent-id.ts';
import { customSignInGrant, GRANTS, isCustomSignIn, MAX_OAUTH_URL_LENGTH } from './api-oauth-custom-policy.ts';
import { validateMcpUrl } from './mcp-url.ts';
import { parseOAuthAuthorizationAuthority, type OAuthAuthorizationAuthority } from './oauth-authorization.ts';
import { parseOAuthClientRecordFields, type OAuthClientRecordFields, type OAuthTokenAuthMethod } from './oauth-registered-client.ts';
import { isOAuthAttemptId, isSetupOperationId } from './oauth-shared.ts';
import type { ApiOAuthGrant, ConnectionAccount } from './types.ts';

const CLIENT_BINDING_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * The person's own app: U5's registered record, bound to the issuer or token
 * endpoint the page showed. A record saved before any sign-in has neither
 * issuer nor callback, and an empty client ID when the page is still to ask
 * for it.
 */
export interface CustomApiOAuthClient extends OAuthClientRecordFields {
  kind: 'registered';
}

const TOKEN_AUTH_METHODS: readonly OAuthTokenAuthMethod[] = ['none', 'client_secret_basic', 'client_secret_post'];

/** What the client record's raw value binds a pending sign-in and a token bundle to: its SHA-256. */
export function oauthClientBinding(raw: string): string {
  return createHash('sha256').update(raw).digest('base64url');
}

/** A sign-in in flight, between the authorization redirect and the callback. Authorization code only. */
export interface CustomApiOAuthPending {
  provider: 'custom';
  state: string;
  codeVerifier: string;
  expiresAt: number;
  callbackUrl: string;
  /** The issuer the endpoints came from, when the policy names one; RFC 9207's `iss` is compared with it. */
  issuer?: string;
  /** The issuer's metadata said every authorization response names it. */
  issParameterSupported?: true;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  scopes: string[];
  resource?: string;
  audience?: string;
  clientBinding: string;
  oauthAttemptId: string;
  setupOperationId?: string;
  returnAgentId?: string;
  accountRevision?: number;
  authorizationAuthority?: OAuthAuthorizationAuthority;
}

/**
 * The tokens a custom sign-in got, bound to the client record that minted them
 * and the attempt they were minted under (customTokensUsable).
 */
export interface CustomApiOAuthTokens {
  provider: 'custom';
  grant: ApiOAuthGrant;
  /** Always the person's app: a client ID that is an https URL is never read as a metadata document. */
  clientKind: 'registered';
  clientBinding: string;
  oauthAttemptId: string;
  accessToken: string;
  refreshToken?: string;
  tokenType: 'Bearer';
  expiresIn?: number;
  scope?: string;
  obtainedAt: number;
  issuer?: string;
  /** Where a refresh or a new client-credentials token comes from. */
  tokenEndpoint: string;
}

/**
 * Each record's parser: undefined when the value is not that record, as a
 * Google record or a damaged one is. The client keeps the token endpoint
 * method that worked, which the SDK's client schema would drop.
 */
export function parseCustomApiOAuthClient(raw: string): CustomApiOAuthClient | undefined {
  const value = storedRecord(raw);
  if (!value || value.kind !== 'registered') return undefined;
  const fields = parseOAuthClientRecordFields(value, true);
  const method = isRecord(value.clientInformation) ? value.clientInformation.token_endpoint_auth_method : undefined;
  if (!fields || (method !== undefined && !TOKEN_AUTH_METHODS.includes(method as OAuthTokenAuthMethod))) return undefined;
  return {
    kind: 'registered',
    ...fields,
    ...(method === undefined
      ? {}
      : { clientInformation: { ...fields.clientInformation, token_endpoint_auth_method: method as OAuthTokenAuthMethod } }),
  };
}

export function parseCustomApiOAuthPending(raw: string): CustomApiOAuthPending | undefined {
  const value = storedRecord(raw);
  if (!value) return undefined;
  let authorizationAuthority: OAuthAuthorizationAuthority | undefined;
  try {
    authorizationAuthority = value.authorizationAuthority === undefined
      ? undefined
      : parseOAuthAuthorizationAuthority(value.authorizationAuthority);
  } catch {
    return undefined;
  }
  if (
    value.provider !== 'custom' ||
    typeof value.state !== 'string' || !value.state ||
    typeof value.codeVerifier !== 'string' || !value.codeVerifier ||
    typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt) ||
    !storedCallbackUrl(value.callbackUrl) ||
    (value.issuer !== undefined && !storedUrl(value.issuer)) ||
    (value.issParameterSupported !== undefined && value.issParameterSupported !== true) ||
    !storedUrl(value.authorizationEndpoint) ||
    !storedUrl(value.tokenEndpoint) ||
    !Array.isArray(value.scopes) || !value.scopes.every((scope) => typeof scope === 'string') ||
    (value.resource !== undefined && !storedUrl(value.resource)) ||
    (value.audience !== undefined && typeof value.audience !== 'string') ||
    typeof value.clientBinding !== 'string' || !CLIENT_BINDING_PATTERN.test(value.clientBinding) ||
    !isOAuthAttemptId(value.oauthAttemptId) ||
    (value.setupOperationId !== undefined && !isSetupOperationId(value.setupOperationId)) ||
    (value.returnAgentId !== undefined &&
      (typeof value.returnAgentId !== 'string' || !AGENT_ID_PATTERN.test(value.returnAgentId))) ||
    (value.accountRevision !== undefined &&
      (!Number.isSafeInteger(value.accountRevision) || (value.accountRevision as number) < 1))
  ) {
    return undefined;
  }
  return {
    provider: 'custom',
    state: value.state,
    codeVerifier: value.codeVerifier,
    expiresAt: value.expiresAt,
    callbackUrl: value.callbackUrl as string,
    ...(typeof value.issuer === 'string' ? { issuer: value.issuer } : {}),
    ...(value.issParameterSupported === true ? { issParameterSupported: true as const } : {}),
    authorizationEndpoint: value.authorizationEndpoint as string,
    tokenEndpoint: value.tokenEndpoint as string,
    scopes: [...value.scopes as string[]],
    ...(typeof value.resource === 'string' ? { resource: value.resource } : {}),
    ...(typeof value.audience === 'string' ? { audience: value.audience } : {}),
    clientBinding: value.clientBinding,
    oauthAttemptId: value.oauthAttemptId,
    ...(typeof value.setupOperationId === 'string' ? { setupOperationId: value.setupOperationId } : {}),
    ...(typeof value.returnAgentId === 'string' ? { returnAgentId: value.returnAgentId } : {}),
    ...(typeof value.accountRevision === 'number' ? { accountRevision: value.accountRevision } : {}),
    ...(authorizationAuthority ? { authorizationAuthority } : {}),
  };
}

export function parseCustomApiOAuthTokens(raw: string): CustomApiOAuthTokens | undefined {
  const value = storedRecord(raw);
  if (
    !value ||
    value.provider !== 'custom' ||
    !GRANTS.includes(value.grant as ApiOAuthGrant) ||
    value.clientKind !== 'registered' ||
    typeof value.clientBinding !== 'string' || !CLIENT_BINDING_PATTERN.test(value.clientBinding) ||
    !isOAuthAttemptId(value.oauthAttemptId) ||
    typeof value.accessToken !== 'string' || !value.accessToken ||
    (value.refreshToken !== undefined && (typeof value.refreshToken !== 'string' || !value.refreshToken)) ||
    value.tokenType !== 'Bearer' ||
    (value.expiresIn !== undefined &&
      (typeof value.expiresIn !== 'number' || !Number.isFinite(value.expiresIn) || value.expiresIn <= 0)) ||
    (value.scope !== undefined && typeof value.scope !== 'string') ||
    typeof value.obtainedAt !== 'number' || !Number.isFinite(value.obtainedAt) ||
    (value.issuer !== undefined && !storedUrl(value.issuer)) ||
    !storedUrl(value.tokenEndpoint)
  ) {
    return undefined;
  }
  return {
    provider: 'custom',
    grant: value.grant as ApiOAuthGrant,
    clientKind: 'registered',
    clientBinding: value.clientBinding,
    oauthAttemptId: value.oauthAttemptId,
    accessToken: value.accessToken,
    ...(typeof value.refreshToken === 'string' ? { refreshToken: value.refreshToken } : {}),
    tokenType: 'Bearer',
    ...(typeof value.expiresIn === 'number' ? { expiresIn: value.expiresIn } : {}),
    ...(typeof value.scope === 'string' ? { scope: value.scope } : {}),
    obtainedAt: value.obtainedAt,
    ...(typeof value.issuer === 'string' ? { issuer: value.issuer } : {}),
    tokenEndpoint: value.tokenEndpoint as string,
  };
}

/**
 * Whether a stored token may be sent (D2 B7, R8, R10). All of these hold:
 * - the client record that minted it is still the stored one;
 * - it was minted under the account's current attempt, and both have one, so
 *   a bundle written after an edit rotated the attempt is stored and never used;
 * - the account still signs in at its own server with the bundle's grant;
 * - the account is ready, except for the setup page's own check of the
 *   pending account it is setting up.
 * Writes can't make the attempt atomic with the tokens (the attempt is on the
 * account row, the tokens in the settings store), so this check at use is the
 * attempt's guard.
 */
export function customTokensUsable(
  tokens: Pick<CustomApiOAuthTokens, 'grant' | 'clientBinding' | 'oauthAttemptId'>,
  clientBinding: string | undefined,
  account: Pick<ConnectionAccount, 'lifecycle' | 'policy'>,
  settingUp = false,
): boolean {
  const { policy } = account;
  if (policy.kind !== 'api' || !isCustomSignIn(policy)) return false;
  return clientBinding !== undefined && tokens.clientBinding === clientBinding &&
    policy.oauthAttemptId !== undefined && tokens.oauthAttemptId === policy.oauthAttemptId &&
    tokens.grant === customSignInGrant(policy) &&
    (account.lifecycle === 'ready' || (settingUp && account.lifecycle === 'pending'));
}

function storedUrl(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_OAUTH_URL_LENGTH && validateMcpUrl(value).ok;
}

/** A callback is https, or loopback http for a local Worker, as Google's lane takes it. */
function storedCallbackUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_OAUTH_URL_LENGTH || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash && (url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
}

function storedRecord(raw: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
