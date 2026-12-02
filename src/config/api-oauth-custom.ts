/**
 * A custom REST API's own sign-in, as stored: under the API lane's keys,
 * `connector.<account>.account.oauth.{client,pending,tokens}`, the person's
 * registered app, a sign-in in flight and the token bundle. Google's parsers
 * (config/api-oauth.ts) read each as invalid storage, so a build that predates
 * them sends nothing. This build sends client credentials only
 * (connections/key-sending.ts): the token request, the stored app and token,
 * and the renewal a connection's requests use are below. Every caller loads
 * this module on first use, so Worker startup never pays for it.
 */
import { createHash } from 'node:crypto';

import { readBoundedText } from '../http/bounded-body.ts';
import { applicationIdentity } from '../release/identity.ts';
import { isRecord } from '../security/content-validation.ts';
import { AGENT_ID_PATTERN } from './agent-id.ts';
import { customSignInGrant, GRANTS, isCustomSignIn, MAX_OAUTH_URL_LENGTH } from './api-oauth-custom-policy.ts';
import { apiOAuthSettingKeys, connectionAccountOAuthRef } from './api-oauth.ts';
import { createMcpGuardedFetch, validateMcpUrl } from './mcp-url.ts';
import { parseOAuthAuthorizationAuthority, type OAuthAuthorizationAuthority } from './oauth-authorization.ts';
import {
  clientInformationWithoutSecret,
  formEncoded,
  parseOAuthClientRecordFields,
  sameIssuer,
  type OAuthClientRecordFields,
  type OAuthTokenAuthMethod,
} from './oauth-registered-client.ts';
import {
  isOAuthAttemptId,
  isSetupOperationId,
  LEASE_ATTEMPTS,
  LEASE_MAX_RETRY_MS,
  LEASE_RETRY_MS,
  LEASE_TTL_MS,
  oauthNow,
  oauthRandomId,
  oauthSleep,
  REFRESH_SKEW_MS,
} from './oauth-shared.ts';
import type { McpOAuthSdk } from './mcp-sdk.ts';
import type { SettingsStore } from './settings-store.ts';
import type { ApiOAuthGrant, ApiOAuthServer, ConnectionAccount, ConnectionAccountApiPolicy } from './types.ts';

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

// ---------------------------------------------------------------------------
// Client credentials: the token request, the stored app and token, renewal.
// ---------------------------------------------------------------------------

const TOKEN_FETCH_TIMEOUT_MS = 10_000;
const TOKEN_RESPONSE_MAX_BYTES = 64 * 1024;
/** A 401 renews a token at most this often per connection, so a refused path can't make it mint in a loop. */
export const REJECTED_TOKEN_RENEWAL_MS = 60_000;
const OAUTH_USER_AGENT = `Chickpea/${applicationIdentity.version}`;
const OAUTH_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** How the app's secret reaches the token endpoint: HTTP Basic first (RFC 6749 §2.3.1), or in the form body. */
export type TokenSecretMethod = 'client_secret_basic' | 'client_secret_post';

/**
 * Why a token request failed, by what someone can do about it:
 * - `client_rejected`: `invalid_client`, the client ID or secret is wrong;
 * - `grant_refused`: `unauthorized_client`, the app may not use this grant;
 * - `request_refused`: another OAuth error, such as `invalid_scope`;
 * - `redirected`: the token URL answered with a redirect, which is never followed;
 * - `unsupported_token`: the token is not a Bearer token;
 * - `unavailable`: a 5xx, a 429, a network failure or an answer that isn't a token;
 * - `not_usable`: Chickpea holds no app or sign-in it may use for this connection now.
 */
export type CustomTokenFailure =
  | 'client_rejected' | 'grant_refused' | 'request_refused' | 'redirected' | 'unsupported_token' | 'unavailable'
  | 'not_usable';

/** A token request that failed. Its message and evidence never hold a secret, a token or the service's own words. */
export class CustomApiTokenError extends Error {
  readonly name = 'CustomApiTokenError';

  constructor(
    readonly failure: CustomTokenFailure,
    readonly evidence: { host?: string; status?: number; error?: string; retryAfterSeconds?: number } = {},
  ) {
    super(`The token request${evidence.host ? ` to ${evidence.host}` : ''} failed (${failure}).`);
  }
}

export interface ClientCredentialsRequest {
  tokenEndpoint: string;
  clientId: string;
  clientSecret: string;
  scopes: readonly string[];
  audience?: string | undefined;
  resource?: string | undefined;
  /** The method that worked before. Without one, Basic goes first, then the form body once on `invalid_client`. */
  method?: TokenSecretMethod | undefined;
}

export interface MintedToken {
  accessToken: string;
  expiresIn?: number;
  scope?: string;
}

/**
 * One client-credentials token request, to the token endpoint only: pinned
 * to its origin, never following a redirect, its answer read up to 64 KiB.
 * Nothing is stored. The secret goes nowhere else.
 */
export async function requestClientCredentialsToken(
  request: ClientCredentialsRequest,
  dependencies: { fetchFn?: typeof fetch | undefined } = {},
): Promise<{ token: MintedToken; method: TokenSecretMethod }> {
  const first = request.method ?? 'client_secret_basic';
  try {
    return { token: await tokenRequest(request, first, dependencies.fetchFn), method: first };
  } catch (error) {
    if (request.method !== undefined || !(error instanceof CustomApiTokenError) || error.failure !== 'client_rejected') throw error;
    return { token: await tokenRequest(request, 'client_secret_post', dependencies.fetchFn), method: 'client_secret_post' };
  }
}

async function tokenRequest(
  request: ClientCredentialsRequest,
  method: TokenSecretMethod,
  fetchFn: typeof fetch | undefined,
): Promise<MintedToken> {
  const endpoint = new URL(request.tokenEndpoint);
  const { host } = endpoint;
  const body = new URLSearchParams({ grant_type: 'client_credentials' });
  if (request.scopes.length > 0) body.set('scope', request.scopes.join(' '));
  if (request.audience !== undefined) body.set('audience', request.audience);
  if (request.resource !== undefined) body.set('resource', request.resource);
  const headers = new Headers({
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
    'User-Agent': OAUTH_USER_AGENT,
  });
  if (method === 'client_secret_basic') {
    headers.set('Authorization', `Basic ${btoa(`${formEncoded(request.clientId)}:${formEncoded(request.clientSecret)}`)}`);
  } else {
    body.set('client_id', request.clientId);
    body.set('client_secret', request.clientSecret);
  }
  const pinned = createMcpGuardedFetch({
    ...(fetchFn ? { fetch: fetchFn, cloudflare: true } : {}),
    allowedOrigin: endpoint.origin,
    followRedirects: false,
    signal: AbortSignal.timeout(TOKEN_FETCH_TIMEOUT_MS),
  });
  let response: Response;
  try {
    response = await pinned(endpoint.href, { method: 'POST', headers, body });
  } catch {
    throw new CustomApiTokenError('unavailable', { host });
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new CustomApiTokenError('redirected', { host, status: response.status });
  }
  let text: string;
  try {
    text = await readBoundedText(response, { maxBytes: TOKEN_RESPONSE_MAX_BYTES, onOversize: () => new Error('token response too large') });
  } catch {
    throw new CustomApiTokenError('unavailable', { host, status: response.status });
  }
  const answer = jsonRecord(text);
  if (!response.ok) throw tokenErrorFor(response, answer, host);
  const accessToken = answer?.access_token;
  const tokenType = answer?.token_type;
  if (typeof accessToken !== 'string' || accessToken.length === 0 || accessToken.length > 16_384 ||
      typeof tokenType !== 'string') {
    throw new CustomApiTokenError('unavailable', { host, status: response.status, error: 'invalid_response' });
  }
  if (tokenType.toLowerCase() !== 'bearer') throw new CustomApiTokenError('unsupported_token', { host, status: response.status });
  const expiresIn = typeof answer!.expires_in === 'string' && /^\d{1,9}$/.test(answer!.expires_in)
    ? Number(answer!.expires_in)
    : answer!.expires_in;
  return {
    accessToken,
    ...(typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresIn } : {}),
    ...(typeof answer!.scope === 'string' && answer!.scope.length <= 4_096 ? { scope: answer!.scope } : {}),
  };
}

function tokenErrorFor(response: Response, answer: Record<string, unknown> | undefined, host: string): CustomApiTokenError {
  const { status } = response;
  if (status === 429 || status >= 500) {
    const retryAfter = Number(response.headers.get('retry-after'));
    return new CustomApiTokenError('unavailable', {
      host, status, ...(Number.isSafeInteger(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
    });
  }
  const error = typeof answer?.error === 'string' && OAUTH_ERROR_CODE.test(answer.error) ? answer.error : undefined;
  // A 401 that names no OAuth error, such as a gateway's, refuses the app too; only invalid_client says the secret is
  // wrong, which is what forgets it (refuseApp).
  if (error === 'invalid_client' || (error === undefined && status === 401)) {
    return new CustomApiTokenError('client_rejected', { host, status, ...(error ? { error } : {}) });
  }
  if (error === 'unauthorized_client') return new CustomApiTokenError('grant_refused', { host, status, error });
  return new CustomApiTokenError('request_refused', { host, status, ...(error ? { error } : {}) });
}

function jsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The stores and seams the custom sign-in's token code uses. */
export interface CustomTokenDependencies {
  settings: SettingsStore;
  fetchFn?: typeof fetch | undefined;
  now?: () => number;
  randomId?: () => string;
  sleep?: (ms: number) => Promise<void>;
}

type CustomSignInAccount = Pick<ConnectionAccount, 'id' | 'revision' | 'lifecycle' | 'policy'>;

/** The app's record and its raw value, which every token write is compared against. */
interface StoredCustomClient {
  client: CustomApiOAuthClient;
  raw: string;
  binding: string;
}

function customOAuthKeys(accountId: string): { client: string; pending: string; tokens: string; lease: string } {
  const [client, pending, tokens, lease] = apiOAuthSettingKeys(connectionAccountOAuthRef(accountId));
  return { client, pending, tokens, lease };
}

/** The person's app as stored for a custom sign-in, or undefined when there is none this build can read. */
export async function readCustomApiOAuthClient(
  settings: SettingsStore,
  accountId: string,
): Promise<CustomApiOAuthClient | undefined> {
  const raw = await settings.getSetting(customOAuthKeys(accountId).client);
  return raw === undefined ? undefined : parseCustomApiOAuthClient(raw);
}

/** A client record's raw value, as stored: keys in one order, so its binding is the same each time. */
export function customApiOAuthClientRaw(client: CustomApiOAuthClient): string {
  return JSON.stringify({
    kind: 'registered',
    ...(client.authorizationServerUrl !== undefined ? { authorizationServerUrl: client.authorizationServerUrl } : {}),
    ...(client.callbackUrl !== undefined ? { callbackUrl: client.callbackUrl } : {}),
    ...(client.tokenEndpointHost !== undefined ? { tokenEndpointHost: client.tokenEndpointHost } : {}),
    clientInformation: client.clientInformation,
    ...(client.scope !== undefined ? { scope: client.scope } : {}),
  });
}

/**
 * The person's client-credentials app, bound to the token endpoint's host the
 * page showed and, with an issuer, to that issuer. A mint refuses any other.
 */
export function clientCredentialsClient(input: {
  clientId: string;
  clientSecret?: string | undefined;
  tokenEndpoint: string;
  issuer?: string | undefined;
  method?: TokenSecretMethod | undefined;
}): CustomApiOAuthClient {
  return {
    kind: 'registered',
    ...(input.issuer !== undefined ? { authorizationServerUrl: input.issuer } : {}),
    tokenEndpointHost: new URL(input.tokenEndpoint).host,
    clientInformation: {
      client_id: input.clientId,
      ...(input.clientSecret !== undefined ? { client_secret: input.clientSecret } : {}),
      token_endpoint_auth_method: input.method ?? 'client_secret_basic',
    },
  };
}

/**
 * Where a client-credentials connection gets its token: the token URL its
 * policy names, or the one its issuer's metadata names, read only at that
 * issuer's own well-known locations and only when the metadata names the
 * same issuer (RFC 8414 §3.3).
 */
export async function clientCredentialsTokenEndpoint(
  server: ApiOAuthServer | undefined,
  fetchFn?: typeof fetch,
): Promise<{ tokenEndpoint: string; issuer?: string }> {
  if (server?.tokenEndpoint !== undefined) return { tokenEndpoint: server.tokenEndpoint };
  const issuer = server?.issuer;
  if (issuer === undefined) throw new CustomApiTokenError('not_usable');
  const host = URL.canParse(issuer) ? new URL(issuer).host : undefined;
  const { mcpOAuthSdk } = await import('./mcp-sdk.ts');
  const { guardedOAuthFetch } = await import('./oauth-registered-client.ts');
  let metadata: Awaited<ReturnType<McpOAuthSdk['discoverAuthorizationServerMetadata']>>;
  try {
    metadata = await (await mcpOAuthSdk.load()).discoverAuthorizationServerMetadata(issuer, { fetchFn: guardedOAuthFetch(fetchFn) });
  } catch {
    throw new CustomApiTokenError('unavailable', host ? { host } : {});
  }
  const tokenEndpoint = metadata?.token_endpoint;
  const validated = typeof tokenEndpoint === 'string' && tokenEndpoint.length <= MAX_OAUTH_URL_LENGTH &&
    tokenEndpoint.startsWith('https://') ? validateMcpUrl(tokenEndpoint) : undefined;
  if (!metadata || !sameIssuer(metadata.issuer, issuer) || !validated?.ok) {
    throw new CustomApiTokenError('unavailable', { ...(host ? { host } : {}), error: 'invalid_metadata' });
  }
  return { tokenEndpoint: validated.url, issuer };
}

/** Whether `client` was entered for this token endpoint and this connection's issuer: the page showed both. */
export function clientBoundTo(
  client: CustomApiOAuthClient,
  tokenEndpoint: string,
  server: ApiOAuthServer | undefined,
): boolean {
  if (client.tokenEndpointHost === undefined || !URL.canParse(tokenEndpoint) ||
      new URL(tokenEndpoint).host !== client.tokenEndpointHost) return false;
  const issuer = server?.issuer;
  return issuer === undefined
    ? client.authorizationServerUrl === undefined
    : client.authorizationServerUrl !== undefined && sameIssuer(client.authorizationServerUrl, issuer);
}

/** The token bundle a mint stores: bound to the app record that minted it and the attempt it was minted under. */
function clientCredentialsBundle(
  token: MintedToken,
  input: { clientBinding: string; oauthAttemptId: string; tokenEndpoint: string; issuer?: string | undefined; obtainedAt: number },
): CustomApiOAuthTokens {
  return {
    provider: 'custom',
    grant: 'client_credentials',
    clientKind: 'registered',
    clientBinding: input.clientBinding,
    oauthAttemptId: input.oauthAttemptId,
    accessToken: token.accessToken,
    tokenType: 'Bearer',
    ...(token.expiresIn !== undefined ? { expiresIn: token.expiresIn } : {}),
    ...(token.scope !== undefined ? { scope: token.scope } : {}),
    obtainedAt: input.obtainedAt,
    ...(input.issuer !== undefined ? { issuer: input.issuer } : {}),
    tokenEndpoint: input.tokenEndpoint,
  };
}

/** A store write that found another value than it was compared against: another writer won. */
export class CustomSignInWriteRaceError extends Error {
  readonly name = 'CustomSignInWriteRaceError';

  constructor() {
    super('Another write changed the connection\'s app first, so nothing was saved.');
  }
}

/** The app was not saved: the connection now sends its token somewhere other than where the page showed. */
export class CustomSignInDestinationChangedError extends Error {
  readonly name = 'CustomSignInDestinationChangedError';

  constructor() {
    super('The connection changed where its token goes, so the app was not saved.');
  }
}

/**
 * Stores a setup's app, and the token it got when it got one, in one write
 * compared against the app record the setup read. Only while `retired`
 * answers false: the connection still sends its token where the page showed
 * (follow-up 3 of U8-1). The read after the write removes what it wrote when
 * an edit moved the connection meanwhile, as the edit itself does once its
 * account write lands (connections/store.ts), so a late secret never stays
 * where it wasn't entered. The token is bound to `oauthAttemptId`, which the
 * caller wrote to the account before the mint (R8), and to this app record.
 */
export async function storeClientCredentialsApp(input: {
  settings: SettingsStore;
  accountId: string;
  /** The app record's raw value when the setup read it, or null when there was none. */
  expectedClientRaw: string | null;
  client: CustomApiOAuthClient;
  token?: { minted: MintedToken; tokenEndpoint: string; issuer?: string | undefined; oauthAttemptId: string; obtainedAt: number } | undefined;
  retired: () => Promise<boolean | undefined>;
}): Promise<void> {
  const keys = customOAuthKeys(input.accountId);
  if (await input.retired() !== false) throw new CustomSignInDestinationChangedError();
  const clientRaw = customApiOAuthClientRaw(input.client);
  const tokensRaw = input.token
    ? JSON.stringify(clientCredentialsBundle(input.token.minted, {
        clientBinding: oauthClientBinding(clientRaw),
        oauthAttemptId: input.token.oauthAttemptId,
        tokenEndpoint: input.token.tokenEndpoint,
        issuer: input.token.issuer,
        obtainedAt: input.token.obtainedAt,
      }))
    : undefined;
  const stored = await input.settings.applySettingsPatch({
    expected: { key: keys.client, value: input.expectedClientRaw },
    set: [{ key: keys.client, value: clientRaw }, ...(tokensRaw ? [{ key: keys.tokens, value: tokensRaw }] : [])],
    delete: [keys.pending, keys.lease, ...(tokensRaw ? [] : [keys.tokens])],
  });
  if (!stored) throw new CustomSignInWriteRaceError();
  if (await input.retired() === true) {
    await input.settings.applySettingsPatch({
      expected: { key: keys.client, value: clientRaw },
      delete: [keys.client, keys.tokens, keys.lease],
    });
    throw new CustomSignInDestinationChangedError();
  }
}

export interface ResolveCustomTokenInput<Account extends CustomSignInAccount = CustomSignInAccount> {
  /** The account as it is now. Read again before a token is used and before a renewal's write. */
  account: () => Promise<Account | undefined>;
  /** The setup page's own check of the pending account it sets up (R10). */
  settingUp?: boolean;
  /** A 401 answered this token: renew it, unless it changed meanwhile or was minted in the last minute. */
  rejectedToken?: string | undefined;
  /**
   * The runtime's answer to a terminal refusal from the token endpoint: it
   * demotes the account. Checks pass none, so they change nothing. Before it
   * runs, `invalid_client` has forgotten the app's secret, keeping its
   * client ID, and `unauthorized_client` has kept it (D2 N18).
   */
  onAppRefused?: ((account: Account, failure: 'client_rejected' | 'grant_refused') => Promise<void>) | undefined;
}

/**
 * The access token a custom client-credentials connection sends now. A token
 * is used only while it is usable (customTokensUsable) and was minted at the
 * token endpoint the app was entered for. One near its expiry, or one a 401
 * answered, is replaced by a new one under the account's lease, so
 * concurrent requests share one renewal. A 5xx, a 429 or a network failure
 * never demotes.
 */
export async function resolveCustomApiAccessToken<Account extends CustomSignInAccount>(
  input: ResolveCustomTokenInput<Account>,
  dependencies: CustomTokenDependencies,
): Promise<string> {
  const owner = oauthRandomId(dependencies);
  let retryDelay = LEASE_RETRY_MS;
  for (let attempt = 0; attempt < LEASE_ATTEMPTS; attempt += 1) {
    const account = await input.account();
    if (!account || account.policy.kind !== 'api' || !isCustomSignIn(account.policy) ||
        customSignInGrant(account.policy) !== 'client_credentials') {
      throw new CustomApiTokenError('not_usable');
    }
    const keys = customOAuthKeys(account.id);
    const [clientRaw, tokensRaw, leaseRaw] = await dependencies.settings.getSettings([keys.client, keys.tokens, keys.lease]);
    const stored = clientRaw === undefined ? undefined : storedClient(clientRaw);
    if (!stored) throw new CustomApiTokenError('not_usable');
    const tokens = tokensRaw === undefined ? undefined : parseCustomApiOAuthTokens(tokensRaw);
    const usable = tokens !== undefined && customTokensUsable(tokens, stored.binding, account, input.settingUp) &&
      clientBoundTo(stored.client, tokens.tokenEndpoint, account.policy.oauthServer) &&
      (account.policy.oauthServer?.tokenEndpoint === undefined || tokens.tokenEndpoint === account.policy.oauthServer.tokenEndpoint);
    const now = oauthNow(dependencies);
    if (usable && !needsRenewal(tokens, now, input.rejectedToken)) return tokens.accessToken;
    if (!accountMayMint(account, input.settingUp)) throw new CustomApiTokenError('not_usable');
    const lease = leaseOf(leaseRaw);
    if (lease && lease.expiresAt > now) {
      // Another request is renewing: a token still inside its lifetime serves meanwhile.
      if (usable && !hardExpired(tokens, now) && input.rejectedToken === undefined) return tokens.accessToken;
    } else {
      const acquired = await dependencies.settings.applySettingsPatch({
        expected: { key: keys.lease, value: leaseRaw ?? null },
        set: [{ key: keys.lease, value: JSON.stringify({ owner, expiresAt: now + LEASE_TTL_MS }) }],
      });
      if (acquired) {
        try {
          const minted = await mintAndStore(account, stored, tokensRaw ?? null, input, dependencies);
          if (minted !== undefined) return minted;
        } finally {
          await releaseLease(dependencies.settings, keys.lease, owner);
        }
      }
    }
    await oauthSleep(dependencies, retryDelay);
    retryDelay = Math.min(retryDelay * 2, LEASE_MAX_RETRY_MS);
  }
  throw new CustomApiTokenError('unavailable');
}

/** The account a mint may write a token for: ready with an attempt, or the pending one the setup page sets up. */
function accountMayMint(account: CustomSignInAccount, settingUp: boolean | undefined): boolean {
  return account.policy.kind === 'api' && account.policy.oauthAttemptId !== undefined &&
    (account.lifecycle === 'ready' || (settingUp === true && account.lifecycle === 'pending'));
}

/**
 * Mints with the stored app and stores the token, compared against the app
 * record and the token it read. Undefined when another write won, so the
 * caller reads again.
 */
async function mintAndStore<Account extends CustomSignInAccount>(
  account: Account,
  stored: StoredCustomClient,
  expectedTokensRaw: string | null,
  input: ResolveCustomTokenInput<Account>,
  dependencies: CustomTokenDependencies,
): Promise<string | undefined> {
  const policy = account.policy as ConnectionAccountApiPolicy;
  const { client } = stored;
  const secret = client.clientInformation.client_secret;
  if (secret === undefined) throw new CustomApiTokenError('not_usable');
  const { tokenEndpoint, issuer } = await clientCredentialsTokenEndpoint(policy.oauthServer, dependencies.fetchFn);
  // The secret goes only to the token endpoint the person entered it for.
  if (!clientBoundTo(client, tokenEndpoint, policy.oauthServer)) throw new CustomApiTokenError('not_usable');
  const method = (client.clientInformation as { token_endpoint_auth_method?: string }).token_endpoint_auth_method;
  let result: Awaited<ReturnType<typeof requestClientCredentialsToken>>;
  try {
    result = await requestClientCredentialsToken({
      tokenEndpoint,
      clientId: client.clientInformation.client_id,
      clientSecret: secret,
      scopes: policy.oauthScopes ?? [],
      audience: policy.oauthServer?.audience,
      resource: policy.oauthServer?.resource,
      method: method === 'client_secret_basic' || method === 'client_secret_post' ? method : undefined,
    }, dependencies);
  } catch (error) {
    if (error instanceof CustomApiTokenError && input.onAppRefused &&
        (error.failure === 'client_rejected' || error.failure === 'grant_refused')) {
      await refuseApp(account, stored, error.failure, error.evidence.error === 'invalid_client', input.onAppRefused, dependencies.settings);
    }
    throw error;
  }
  const current = await input.account();
  if (!current || !accountMayMint(current, input.settingUp) || current.policy.kind !== 'api' ||
      current.policy.oauthAttemptId !== policy.oauthAttemptId) {
    // An edit moved the connection during the mint: the token is never stored.
    throw new CustomApiTokenError('not_usable');
  }
  const keys = customOAuthKeys(account.id);
  const clientRaw = result.method === method ? stored.raw : customApiOAuthClientRaw({
    ...client, clientInformation: { ...client.clientInformation, token_endpoint_auth_method: result.method },
  });
  const bundle = clientCredentialsBundle(result.token, {
    clientBinding: oauthClientBinding(clientRaw),
    oauthAttemptId: policy.oauthAttemptId!,
    tokenEndpoint,
    issuer,
    obtainedAt: oauthNow(dependencies),
  });
  const written = await dependencies.settings.applySettingsPatch({
    expected: { key: keys.tokens, value: expectedTokensRaw },
    expectedAll: [{ key: keys.client, value: stored.raw }],
    set: [
      ...(clientRaw === stored.raw ? [] : [{ key: keys.client, value: clientRaw }]),
      { key: keys.tokens, value: JSON.stringify(bundle) },
    ],
  });
  return written ? bundle.accessToken : undefined;
}

/**
 * A terminal refusal from the token endpoint on the runtime path. Only an
 * answer that names `invalid_client` says the secret is wrong, so only it
 * forgets the secret, keeping the client ID for the page that asks for the
 * secret again (D2 N18). A bare 401 turns the connection off and keeps it.
 */
async function refuseApp<Account extends CustomSignInAccount>(
  account: Account,
  stored: StoredCustomClient,
  failure: 'client_rejected' | 'grant_refused',
  forget: boolean,
  onAppRefused: NonNullable<ResolveCustomTokenInput<Account>['onAppRefused']>,
  settings: SettingsStore,
): Promise<void> {
  const keys = customOAuthKeys(account.id);
  const forgotten = !forget || await settings.applySettingsPatch({
    expected: { key: keys.client, value: stored.raw },
    set: [{
      key: keys.client,
      value: customApiOAuthClientRaw({ ...stored.client, clientInformation: clientInformationWithoutSecret(stored.client.clientInformation) }),
    }],
    delete: [keys.tokens],
  });
  // Another write replaced the app meanwhile, such as a person entering a new secret: that one stands.
  if (forgotten) await onAppRefused(account, failure);
}

function storedClient(raw: string): StoredCustomClient | undefined {
  const client = parseCustomApiOAuthClient(raw);
  return client ? { client, raw, binding: oauthClientBinding(raw) } : undefined;
}

function needsRenewal(tokens: CustomApiOAuthTokens, now: number, rejectedToken: string | undefined): boolean {
  if (rejectedToken !== undefined && rejectedToken === tokens.accessToken) {
    return tokens.obtainedAt <= now - REJECTED_TOKEN_RENEWAL_MS;
  }
  return tokens.expiresIn !== undefined && tokens.obtainedAt + tokens.expiresIn * 1_000 <= now + REFRESH_SKEW_MS;
}

function hardExpired(tokens: CustomApiOAuthTokens, now: number): boolean {
  return tokens.expiresIn !== undefined && tokens.obtainedAt + tokens.expiresIn * 1_000 <= now;
}

function leaseOf(raw: string | undefined): { owner: string; expiresAt: number } | undefined {
  const value = raw === undefined ? undefined : jsonRecord(raw);
  return value && typeof value.owner === 'string' && typeof value.expiresAt === 'number'
    ? { owner: value.owner, expiresAt: value.expiresAt }
    : undefined;
}

async function releaseLease(settings: SettingsStore, key: string, owner: string): Promise<void> {
  const raw = await settings.getSetting(key).catch(() => undefined);
  if (raw === undefined || leaseOf(raw)?.owner !== owner) return;
  await settings.applySettingsPatch({ expected: { key, value: raw }, delete: [key] }).catch(() => false);
}

/**
 * The client ID of the person's app, saved before its first token so the
 * setup page asks only for the secret; it is not a secret. It is bound to the
 * token URL, or the issuer, the policy names, as the page will show them. An
 * app already saved stays. False when the ID is not one Chickpea can send.
 */
export async function saveCustomApiOAuthClientId(
  settings: SettingsStore,
  accountId: string,
  server: ApiOAuthServer | undefined,
  clientId: string,
): Promise<boolean> {
  const { MAX_OAUTH_CLIENT_ID_LENGTH, validOAuthClientCredential } = await import('./mcp-oauth-clients.ts');
  if (!validOAuthClientCredential(clientId, MAX_OAUTH_CLIENT_ID_LENGTH)) return false;
  const key = customOAuthKeys(accountId).client;
  await settings.applySettingsPatch({
    expected: { key, value: null },
    set: [{
      key,
      value: customApiOAuthClientRaw({
        kind: 'registered',
        ...(server?.issuer !== undefined ? { authorizationServerUrl: server.issuer } : {}),
        ...(server?.tokenEndpoint !== undefined ? { tokenEndpointHost: new URL(server.tokenEndpoint).host } : {}),
        clientInformation: { client_id: clientId },
      }),
    }],
  });
  return true;
}
