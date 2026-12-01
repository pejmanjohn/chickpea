import { isRecord } from '../security/content-validation.ts';
import { decodeBase64Url, encodeBase64Url } from '../security/base64url.ts';
import { applicationIdentity } from '../release/identity.ts';
import type { AddClientAuthentication } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthProtectedResourceMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  OAuthClientInformationFullSchema,
  OAuthClientInformationSchema,
  OAuthMetadataSchema,
  OAuthTokensSchema,
  OpenIdProviderDiscoveryMetadataSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js';

import { UnknownAgentError } from './errors.ts';
import { AGENT_ID_PATTERN } from './agent-id.ts';
import { validConnectionCredentialRef } from './connection-credential-binding.ts';
import { mcpOAuthSdk, type McpOAuthSdk } from './mcp-sdk.ts';
import {
  stageMcpSecretCleanup,
  type McpSecretRef,
} from './mcp-secrets.ts';
import {
  configuredMcpOAuthClientDescriptor,
  ConfiguredMcpOAuthClientError,
  getConfiguredMcpOAuthClient,
  isConfiguredMcpOAuthClientOrigin,
  isConfiguredMcpOAuthClientGeneration,
  MAX_OAUTH_CLIENT_ID_LENGTH,
  MAX_OAUTH_CLIENT_SECRET_LENGTH,
  META_ADS_MCP_SERVER_URL,
  META_ADS_OAUTH_MANAGEMENT_SCOPE,
  resolveConfiguredMcpOAuthScope,
  validOAuthClientCredential,
  type ConfiguredMcpOAuthClient,
} from './mcp-oauth-clients.ts';

export { MAX_OAUTH_CLIENT_ID_LENGTH, MAX_OAUTH_CLIENT_SECRET_LENGTH, validOAuthClientCredential };
import { createMcpGuardedFetch, sameMcpServerUrl, validateMcpUrl } from './mcp-url.ts';
import {
  isOAuthAttemptId,
  LEASE_ATTEMPTS,
  LEASE_MAX_RETRY_MS,
  LEASE_RETRY_MS,
  LEASE_TTL_MS,
  oauthNow,
  oauthRandomId,
  oauthSleep,
  parseOAuthLease,
  PENDING_TTL_MS,
  publishFencedOAuthState,
  REFRESH_SKEW_MS,
  type StoredOAuthLease,
  validateOAuthAttemptId,
} from './oauth-shared.ts';
import {
  oauthRequestFailureReason,
  reportOAuthRefresh,
  type OAuthRefreshOutcome,
  type OAuthRefreshTelemetry,
} from './oauth-refresh-telemetry.ts';
import type { SettingsStore } from './settings-store.ts';
import type { ConfigStore } from './store.ts';
import {
  parseOAuthAuthorizationAuthority,
  type OAuthAuthorizationAuthority,
} from './oauth-authorization.ts';

const OAUTH_FETCH_TIMEOUT_MS = 8_000;
const CONNECTION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CONFIGURED_CLIENT_PUBLISH_ATTEMPTS = 16;
const MCP_OAUTH_USER_AGENT = `Chickpea/${applicationIdentity.version}`;

type McpOAuthErrorCode =
  | 'authorization_expired'
  | 'connection_missing'
  | 'invalid_state'
  | 'oauth_attempt_superseded'
  | 'oauth_client_rejected'
  | 'oauth_client_required'
  | 'oauth_configuration_required'
  | 'oauth_discovery_failed'
  | 'oauth_issuer_mismatch'
  | 'oauth_storage_invalid'
  | 'oauth_unavailable'
  | 'reauthorization_required';

/**
 * How Chickpea got a sign-in's OAuth client, in the MCP specification's
 * order: an app the person registered with the service, the installation's
 * configured client (Meta Ads), Chickpea's client ID metadata document, or a
 * dynamic registration. A client record from before U5 has no kind and is
 * read by its shape.
 */
export type McpOAuthClientKind = 'registered' | 'configured' | 'cimd' | 'dcr';

/** How a token endpoint authenticates an app the person registered (RFC 8414's names). */
export type McpOAuthTokenAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

/**
 * Why a sign-in needs the person's own OAuth app before it can start:
 * - `no_registration`: the authorization server takes neither Chickpea's
 *   client ID metadata document nor a dynamic registration.
 * - `confirm_issuer`: the page showed no authorization server, so it shows
 *   this one before a secret goes to it.
 * - `issuer_changed`: the app was registered at, or the page showed, another
 *   authorization server than the one the server names now.
 * - `confirm_token_endpoint`: the app's secret goes to a token endpoint on
 *   another host than the issuer's, which the page didn't show.
 * - `secret_required`: the authorization server takes no public client.
 */
export type McpOAuthClientRequirement =
  | 'no_registration'
  | 'confirm_issuer'
  | 'issuer_changed'
  | 'confirm_token_endpoint'
  | 'secret_required';

interface McpOAuthCallbackContext {
  ref: McpSecretRef;
  accountRevision?: number;
  oauthAttemptId?: string;
  returnAgentId?: string;
}

interface McpOAuthErrorOptions extends ErrorOptions {
  callbackContext?: McpOAuthCallbackContext;
  clientRequirement?: McpOAuthClientRequirementDetail;
}

/** For `oauth_client_required`: the authorization server the sign-in found, and why it needs the person's app. */
export interface McpOAuthClientRequirementDetail {
  issuer: string;
  reason: McpOAuthClientRequirement;
  /** Where the app's secret goes, when that is another host than the issuer's. */
  tokenEndpointHost?: string;
}

export class McpOAuthError extends Error {
  readonly callbackContext?: McpOAuthCallbackContext;
  readonly clientRequirement?: McpOAuthClientRequirementDetail;

  constructor(
    readonly code: McpOAuthErrorCode,
    message: string,
    options?: McpOAuthErrorOptions,
  ) {
    super(message, options);
    this.name = 'McpOAuthError';
    if (options?.callbackContext) this.callbackContext = options.callbackContext;
    if (options?.clientRequirement) this.clientRequirement = options.clientRequirement;
  }
}

export interface McpOAuthDependencies {
  settings: SettingsStore;
  fetchFn?: typeof fetch;
  now?: () => number;
  randomId?: () => string;
  sleep?: (ms: number) => Promise<void>;
  validateConnection?: (
    ref: McpSecretRef,
    serverUrl: string,
    accountRevision?: number,
    oauthAttemptId?: string,
  ) => boolean | Promise<boolean>;
  validateAuthorization?: (
    authority: OAuthAuthorizationAuthority | undefined,
    ref: McpSecretRef,
  ) => boolean | Promise<boolean>;
  /**
   * Connection-account revision, read before a refresh request so a late
   * rejection cannot demote a reconnect. Undefined for connections without
   * a revisioned account (legacy per-Agent lanes).
   */
  getConnectionRevision?: (ref: McpSecretRef) => Promise<number | undefined>;
  onReauthorizationRequired?: (
    ref: McpSecretRef,
    serverUrl: string,
    expectedConnectionRevision?: number,
  ) => void | Promise<void>;
  refreshTelemetry?: OAuthRefreshTelemetry;
  /**
   * Completion is about to publish this sign-in's token record, exactly as it
   * will be stored, so a step-up that fails from here on can put the earlier
   * one back. Said before the publish, so a write that lands and then throws
   * is covered too; the put-back is a compare-and-set, so a record that never
   * landed changes nothing.
   */
  onTokensPublishing?: (ref: McpSecretRef, record: string) => void;
  /** A check's resolve: an unusable credential throws, but is neither deleted nor reported. */
  keepUnusableAuthorization?: true;
  onAuthorizationCancelled?: (
    ref: McpSecretRef,
    serverUrl: string,
    accountRevision?: number,
    oauthAttemptId?: string,
  ) => void | Promise<void>;
}

export interface StartMcpOAuthInput {
  ref: McpSecretRef;
  serverUrl: string;
  callbackUrl: string;
  scope?: string;
  /** Admin Agent page that initiated this Agent-owned connection flow. */
  returnAgentId?: string;
  /** Agent-owned connection revision that fences this authorization attempt. */
  accountRevision?: number;
  /** Stable attempt identity retained after the account revision advances. */
  oauthAttemptId?: string;
  /** Management setup resumed after the provider returns to the fixed callback. */
  setupOperationId?: string;
  authorizationAuthority?: OAuthAuthorizationAuthority;
  /**
   * The OAuth app the person registered with the service, as Chickpea's setup
   * page took it. Its secret goes only to `expectedIssuer`, the authorization
   * server the page showed. A secret left out keeps the one saved for the same
   * app at that issuer; with none saved, the app is a public client.
   */
  registeredClient?: RegisteredMcpOAuthClientInput;
}

export interface RegisteredMcpOAuthClientInput {
  clientId: string;
  clientSecret?: string;
  expectedIssuer?: string;
  /** The token endpoint's host the page showed, when it differs from the issuer's. */
  expectedTokenEndpointHost?: string;
}

export interface CompleteMcpOAuthInput {
  code: string;
  state: string;
  /**
   * RFC 9207's `iss` on the authorization response, or null when the
   * response carried none. A caller that doesn't read the response's
   * parameters leaves it out, and no issuer is checked.
   */
  iss?: string | null;
}

export interface ResolveMcpOAuthAccessInput {
  ref: McpSecretRef;
  serverUrl: string;
  /** Also renew a still-valid credential last issued before this time. */
  refreshIfObtainedBefore?: number;
  /**
   * The MCP server just answered 401 to this access token. Renew it now,
   * before its expiry, if it is still the stored credential and was not
   * itself issued moments ago.
   */
  rejectedAccessToken?: string;
}

/**
 * A credential issued this recently is never force-renewed on a 401: a server
 * that rejects fresh tokens would otherwise drive a refresh per request.
 */
export const UNAUTHORIZED_REFRESH_MIN_AGE_MS = 60_000;

/**
 * A sign-in's OAuth client, in the encrypted realm under the connection's
 * OAuth reference (connection-secret-keys.ts). A registered app is bound to
 * the issuer the person saw: connect_service may save its client ID before
 * any sign-in, with the issuer inspection found or none, and only a sign-in
 * names its callback. Every other kind has both.
 */
interface StoredClient {
  kind?: McpOAuthClientKind;
  authorizationServerUrl?: string;
  callbackUrl?: string;
  /** A registered app's token endpoint host the person saw, when it differs from the issuer's. */
  tokenEndpointHost?: string;
  clientInformation: OAuthClientInformationMixed;
  scope?: string;
  configurationGeneration?: string;
}

interface PendingAuthorization {
  state: string;
  expiresAt: number;
  serverUrl: string;
  callbackUrl: string;
  authorizationServerUrl: string;
  metadata: AuthorizationServerMetadata;
  resource: string;
  clientInformation: OAuthClientInformationMixed;
  scope?: string;
  returnAgentId?: string;
  accountRevision?: number;
  oauthAttemptId?: string;
  setupOperationId?: string;
  configurationGeneration?: string;
  authorizationAuthority?: OAuthAuthorizationAuthority;
  clientKind?: McpOAuthClientKind;
}

interface StoredTokenBundle {
  serverUrl: string;
  authorizationServerUrl: string;
  metadata: AuthorizationServerMetadata;
  resource: string;
  clientInformation: OAuthClientInformationMixed;
  tokens: OAuthTokens;
  obtainedAt: number;
  accountRevision?: number;
  oauthAttemptId?: string;
  configurationGeneration?: string;
}

export function mcpOAuthSettingKeys(ref: McpSecretRef): [
  client: string,
  pending: string,
  tokens: string,
  registrationLease: string,
  refreshLease: string,
] {
  const prefix = validConnectionCredentialRef(ref.credentialRef)
    ? `mcp.${ref.agentId}.credential.${ref.credentialRef}.oauth`
    : `mcp.${ref.agentId}.${ref.connectionId}.oauth`;
  return [
    `${prefix}.client`,
    `${prefix}.pending`,
    `${prefix}.tokens`,
    `${prefix}.registration-lease`,
    `${prefix}.refresh-lease`,
  ];
}

export function createMcpOAuthClientMetadata(
  callbackUrl: string,
): OAuthClientMetadata {
  validateCallbackUrl(callbackUrl);
  return {
    redirect_uris: [callbackUrl],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    client_name: 'Chickpea',
  };
}

export function createMcpOAuthClientMetadataDocument(
  documentUrl: string,
): OAuthClientMetadata & { client_id: string } {
  const url = new URL(documentUrl);
  if (
    url.protocol !== 'https:' ||
    url.pathname !== '/.well-known/oauth-client-metadata.json' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'OAuth client metadata document URL is invalid',
    );
  }
  const callbackUrl = new URL('/oauth/callback', url).href;
  return {
    client_id: url.href,
    ...createMcpOAuthClientMetadata(callbackUrl),
  };
}

export async function isCurrentMcpOAuthConnection(
  store: Pick<ConfigStore, 'getAgent'>,
  ref: McpSecretRef,
  serverUrl: string,
): Promise<boolean> {
  try {
    const connection = (await store.getAgent(ref.agentId)).mcpServers.find(
      (server) => server.id === ref.connectionId,
    );
    return (
      connection?.authMode === 'oauth' &&
      (ref.credentialRef === undefined || connection.credentialRef === ref.credentialRef) &&
      sameMcpServerUrl(connection.url, serverUrl)
    );
  } catch (error) {
    if (error instanceof UnknownAgentError) return false;
    throw error;
  }
}

export async function startMcpOAuthAuthorization(
  input: StartMcpOAuthInput,
  dependencies: McpOAuthDependencies,
): Promise<{ authorizationUrl: URL; state: string }> {
  validateRef(input.ref);
  const serverUrl = normalizedServerUrl(input.serverUrl);
  const callbackUrl = validateCallbackUrl(input.callbackUrl).href;
  if (input.returnAgentId !== undefined && !AGENT_ID_PATTERN.test(input.returnAgentId)) {
    throw new McpOAuthError('oauth_unavailable', 'OAuth return Agent is invalid');
  }
  if (input.accountRevision !== undefined &&
      (!Number.isSafeInteger(input.accountRevision) || input.accountRevision < 1)) {
    throw new McpOAuthError('oauth_unavailable', 'OAuth account revision is invalid');
  }
  validateOAuthAttemptId(
    input.oauthAttemptId,
    () => new McpOAuthError('oauth_unavailable', 'OAuth attempt identity is invalid'),
  );
  validateSetupOperationId(input.setupOperationId);
  await requireCurrentAuthorization(input.ref, input.authorizationAuthority, dependencies);
  const settings = dependencies.settings;
  const oauthKeys = mcpOAuthSettingKeys(input.ref);
  const [, pendingKey] = oauthKeys;
  await stageMcpSecretCleanup(
    input.ref.agentId,
    oauthKeys,
    settings,
  );

  await requireCurrentConnection(
    input.ref, serverUrl, dependencies, input.accountRevision, input.oauthAttemptId,
  );

  // A reviewed configured-client server must never fall through to CIMD or
  // dynamic registration. Resolve installation state before the first
  // provider request so missing setup is an actionable local failure.
  const configuredClient = await configuredClientForStart(serverUrl, dependencies);
  const registeredClient = input.registeredClient && validRegisteredClientInput(input.registeredClient);
  if (configuredClient && registeredClient) {
    throw new McpOAuthError('oauth_unavailable', 'This MCP server signs in with the installation\'s configured client');
  }
  // Existing accounts may predate a reviewed configured provider's required
  // scopes. Default only an absent scope; an explicit caller scope remains an
  // exact authorization boundary and is never broadened here.
  let scope: string | undefined;
  try {
    scope = resolveConfiguredMcpOAuthScope(serverUrl, input.scope);
  } catch (error) {
    if (error instanceof ConfiguredMcpOAuthClientError && error.code === 'invalid_scope') {
      throw new McpOAuthError('oauth_unavailable', error.message, { cause: error });
    }
    throw error;
  }

  const fetchFn = guardedOAuthFetch(dependencies);
  const oauth = await mcpOAuthSdk.load();
  const { authorizationServerUrl, metadata, resource: resourceIndicator } =
    await discoverMcpAuthorization(serverUrl, configuredClient, oauth, fetchFn);
  validateAuthorizationServerMetadata(authorizationServerUrl, metadata);
  if (configuredClient &&
      !metadata.token_endpoint_auth_methods_supported?.includes('none')) {
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'Authorization server does not support the configured public client',
    );
  }
  if ((configuredClient && !metadata.code_challenge_methods_supported?.includes('S256')) ||
      (metadata.code_challenge_methods_supported &&
        !metadata.code_challenge_methods_supported.includes('S256'))) {
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'Authorization server does not advertise PKCE S256',
    );
  }

  const resource = new URL(resourceIndicator);
  const { clientInformation, kind: clientKind } = await resolveClientInformation(
    input.ref,
    authorizationServerUrl,
    callbackUrl,
    metadata,
    scope,
    dependencies,
    configuredClient,
    registeredClient,
  );
  const state = encodeState(input.ref, oauthRandomId(dependencies));
  const { authorizationUrl, codeVerifier } = await oauth.startAuthorization(
    authorizationServerUrl,
    {
      metadata,
      clientInformation,
      redirectUrl: callbackUrl,
      ...(scope ? { scope } : {}),
      state,
      resource,
    },
  );
  try {
    await requireConfiguredClientGeneration(
      serverUrl, configuredClient?.generation, dependencies,
    );
  } catch (error) {
    if (configuredClient && isConfiguredClientDrift(error)) {
      await invalidateConfiguredMcpOAuthAuthorization(
        input.ref, settings, configuredClient.generation,
      );
    }
    throw error;
  }
  const pending: PendingAuthorization = {
    state,
    expiresAt: oauthNow(dependencies) + PENDING_TTL_MS,
    serverUrl,
    callbackUrl,
    authorizationServerUrl,
    metadata,
    resource: resourceIndicator,
    clientInformation,
    ...(scope ? { scope } : {}),
    ...(input.returnAgentId ? { returnAgentId: input.returnAgentId } : {}),
    ...(input.accountRevision !== undefined ? { accountRevision: input.accountRevision } : {}),
    ...(input.oauthAttemptId ? { oauthAttemptId: input.oauthAttemptId } : {}),
    ...(input.setupOperationId ? { setupOperationId: input.setupOperationId } : {}),
    ...(configuredClient
      ? { configurationGeneration: configuredClient.generation }
      : {}),
    ...(input.authorizationAuthority
      ? { authorizationAuthority: input.authorizationAuthority }
      : {}),
    clientKind,
  };
  const storedPending = { ...pending, codeVerifier };
  await publishFencedOAuthState(
    pendingKey,
    storedPending,
    settings,
    {
      parseCurrent: parsePendingAuthorization,
      superseded: attemptSuperseded,
      unavailable: () =>
        new McpOAuthError('oauth_unavailable', 'Could not publish OAuth authorization'),
    },
  );
  try {
    await requireConfiguredClientGeneration(
      serverUrl, configuredClient?.generation, dependencies,
    );
    await requireCurrentConnection(
      input.ref, serverUrl, dependencies, input.accountRevision, input.oauthAttemptId,
    );
  } catch (error) {
    if (configuredClient &&
        (isConnectionMissing(error) || isConfiguredClientDrift(error))) {
      await invalidateConfiguredMcpOAuthAuthorization(
        input.ref, settings, configuredClient.generation,
      );
    }
    if (isConnectionMissing(error) && !configuredClient) {
      await deleteMcpOAuthSettings(input.ref, settings);
    }
    throw error;
  }
  return { authorizationUrl, state };
}

export async function completeMcpOAuthAuthorization(
  input: CompleteMcpOAuthInput,
  dependencies: McpOAuthDependencies,
): Promise<{
  ref: McpSecretRef;
  accountRevision?: number;
  oauthAttemptId?: string;
  returnAgentId?: string;
  authorizationAuthority?: OAuthAuthorizationAuthority;
}> {
  await refuseForeignIssuer(input.state, input.iss, dependencies);
  const { ref, pending } = await consumePendingAuthorization(
    input.state,
    dependencies,
  );
  try {
    const settings = dependencies.settings;
    requireResponseIssuer(pending.metadata, input.iss);
    await requireConfiguredClientGeneration(
      pending.serverUrl, pending.configurationGeneration, dependencies,
    );
    await requireCurrentAuthorization(ref, pending.authorizationAuthority, dependencies);
    await requireCurrentConnection(
      ref, pending.serverUrl, dependencies, pending.accountRevision, pending.oauthAttemptId,
    );

    let tokens: OAuthTokens;
    try {
      const oauth = await mcpOAuthSdk.load();
      tokens = await oauth.exchangeAuthorization(pending.authorizationServerUrl, {
        metadata: pending.metadata,
        clientInformation: pending.clientInformation,
        authorizationCode: input.code,
        codeVerifier: pending.codeVerifier,
        redirectUri: pending.callbackUrl,
        resource: new URL(pending.resource),
        ...colonSafeClientAuthentication(oauth, pending.clientInformation, pending.metadata, pending.clientKind),
        fetchFn: guardedOAuthFetch(dependencies),
      });
    } catch (error) {
      if (pending.clientKind === 'registered' && oauthErrorCode(error) === 'invalid_client') {
        // The secret saved with it is wrong or retired: the page asks for it again.
        await forgetRejectedClient(ref, pending.clientInformation, settings);
        throw new McpOAuthError(
          'oauth_client_rejected',
          'The service rejected the OAuth app\'s client ID or secret',
          { cause: error },
        );
      }
      throw new McpOAuthError(
        'oauth_unavailable',
        'OAuth authorization-code exchange failed',
        { cause: error },
      );
    }
    assertBearerTokens(tokens);
    assertGrantedOAuthScope(pending.serverUrl, tokens.scope, pending.scope);
    await requireConfiguredClientGeneration(
      pending.serverUrl, pending.configurationGeneration, dependencies,
    );
    await requireCurrentAuthorization(ref, pending.authorizationAuthority, dependencies);
    const [, , tokenKey] = mcpOAuthSettingKeys(ref);
    const bundle: StoredTokenBundle = {
      serverUrl: pending.serverUrl,
      authorizationServerUrl: pending.authorizationServerUrl,
      metadata: pending.metadata,
      resource: pending.resource,
      clientInformation: pending.clientInformation,
      // RFC 6749 §5.1: a response without scope granted exactly what was asked, so the bundle says so.
      tokens: tokens.scope === undefined && pending.scope ? { ...tokens, scope: pending.scope } : tokens,
      obtainedAt: oauthNow(dependencies),
      ...(pending.accountRevision !== undefined
        ? { accountRevision: pending.accountRevision }
        : {}),
      ...(pending.oauthAttemptId ? { oauthAttemptId: pending.oauthAttemptId } : {}),
      ...(pending.configurationGeneration
        ? { configurationGeneration: pending.configurationGeneration }
        : {}),
    };
    dependencies.onTokensPublishing?.(ref, JSON.stringify(bundle));
    await publishFencedOAuthState(tokenKey, bundle, settings, {
      parseCurrent: parseStoredTokenBundle,
      superseded: attemptSuperseded,
      unavailable: () =>
        new McpOAuthError('oauth_unavailable', 'Could not publish OAuth credentials'),
    });

    try {
      await requireConfiguredClientGeneration(
        pending.serverUrl, pending.configurationGeneration, dependencies,
      );
      await requireCurrentConnection(
        ref, pending.serverUrl, dependencies, pending.accountRevision, pending.oauthAttemptId,
      );
    } catch (error) {
      if (isConnectionMissing(error)) {
        if (pending.configurationGeneration === undefined) {
          await deleteMcpOAuthSettings(ref, settings);
        } else {
          await deleteSettingIfCurrent(tokenKey, JSON.stringify(bundle), settings);
        }
      } else if (isConfiguredClientDrift(error)) {
        await deleteSettingIfCurrent(tokenKey, JSON.stringify(bundle), settings);
      }
      throw error;
    }
    return {
      ref,
      ...(pending.accountRevision !== undefined
        ? { accountRevision: pending.accountRevision }
        : {}),
      ...(pending.oauthAttemptId ? { oauthAttemptId: pending.oauthAttemptId } : {}),
      ...(pending.returnAgentId ? { returnAgentId: pending.returnAgentId } : {}),
      ...(pending.authorizationAuthority
        ? { authorizationAuthority: pending.authorizationAuthority }
        : {}),
    };
  } catch (error) {
    if (pending.configurationGeneration && isConfiguredClientDrift(error)) {
      await invalidateConfiguredMcpOAuthAuthorization(
        ref, dependencies.settings, pending.configurationGeneration,
      );
    }
    const oauthError = error instanceof McpOAuthError
      ? error
      : new McpOAuthError('oauth_unavailable', 'OAuth completion failed', { cause: error });
    throw new McpOAuthError(oauthError.code, oauthError.message, {
      cause: oauthError,
      callbackContext: {
        ref,
        ...(pending.accountRevision !== undefined
          ? { accountRevision: pending.accountRevision }
          : {}),
        ...(pending.oauthAttemptId ? { oauthAttemptId: pending.oauthAttemptId } : {}),
        ...(pending.returnAgentId ? { returnAgentId: pending.returnAgentId } : {}),
      },
    });
  }
}

/**
 * A provider's error answer ends the attempt. `iss` is as for completion: an
 * error from another authorization server than the attempt's says nothing
 * about this sign-in (RFC 9207 §2.4), so it is refused and the attempt stays.
 */
export async function cancelMcpOAuthAuthorization(
  state: string,
  dependencies: McpOAuthDependencies,
  iss?: string | null,
): Promise<{
  ref: McpSecretRef;
  accountRevision?: number;
  oauthAttemptId?: string;
  returnAgentId?: string;
  authorizationAuthority?: OAuthAuthorizationAuthority;
}> {
  await refuseForeignIssuer(state, iss, dependencies);
  const { ref, pending } = await consumePendingAuthorization(state, dependencies);
  requireResponseIssuer(pending.metadata, iss);
  await requireConfiguredClientGeneration(
    pending.serverUrl, pending.configurationGeneration, dependencies,
  );
  await requireCurrentAuthorization(ref, pending.authorizationAuthority, dependencies);
  await requireCurrentConnection(
    ref, pending.serverUrl, dependencies, pending.accountRevision, pending.oauthAttemptId,
  );
  await dependencies.onAuthorizationCancelled?.(
    ref, pending.serverUrl, pending.accountRevision, pending.oauthAttemptId,
  );
  return {
    ref,
    ...(pending.accountRevision !== undefined
      ? { accountRevision: pending.accountRevision }
      : {}),
    ...(pending.oauthAttemptId ? { oauthAttemptId: pending.oauthAttemptId } : {}),
    ...(pending.returnAgentId ? { returnAgentId: pending.returnAgentId } : {}),
    ...(pending.authorizationAuthority
      ? { authorizationAuthority: pending.authorizationAuthority }
      : {}),
  };
}

export async function resolveMcpOAuthAccessToken(
  input: ResolveMcpOAuthAccessInput,
  dependencies: McpOAuthDependencies,
): Promise<string> {
  validateRef(input.ref);
  const serverUrl = normalizedServerUrl(input.serverUrl);
  const [, , tokenKey, , refreshLeaseKey] = mcpOAuthSettingKeys(input.ref);
  const raw = await dependencies.settings.getSetting(tokenKey);
  if (!raw) {
    await configuredClientForStart(serverUrl, dependencies);
    await reportMissingAuthorization(input.ref, serverUrl, dependencies);
    throw authorizationMissing();
  }
  const initial = parseStoredTokenBundle(raw);
  assertTokenResource(initial, serverUrl);
  await requireCurrentConnection(
    input.ref, serverUrl, dependencies, undefined, initial.oauthAttemptId,
  );
  await requireStoredTokenConfiguration(initial, raw, tokenKey, dependencies);
  if (!tokenNeedsRefresh(initial, oauthNow(dependencies), input)) {
    await requireStoredTokenConfiguration(initial, raw, tokenKey, dependencies);
    return initial.tokens.access_token;
  }
  if (!initial.tokens.refresh_token) {
    if (!tokenHardExpired(initial, oauthNow(dependencies))) {
      await requireStoredTokenConfiguration(initial, raw, tokenKey, dependencies);
      return initial.tokens.access_token;
    }
    return rejectStoredAuthorization({
      ref: input.ref,
      serverUrl,
      tokenKey,
      currentRaw: raw,
      current: initial,
      outcome: 'expired',
      reason: null,
    }, dependencies);
  }

  const leaseRaw = await dependencies.settings.getSetting(refreshLeaseKey);
  const lease = leaseRaw ? parseLease(leaseRaw) : undefined;
  if (
    lease &&
    lease.expiresAt > oauthNow(dependencies) &&
    !tokenHardExpired(initial, oauthNow(dependencies))
  ) {
    await requireStoredTokenConfiguration(initial, raw, tokenKey, dependencies);
    return initial.tokens.access_token;
  }

  return withLease(
    refreshLeaseKey,
    dependencies,
    async () => {
      const currentRaw = await dependencies.settings.getSetting(tokenKey);
      // Whoever deleted the credential already reported it.
      if (!currentRaw) throw authorizationMissing();
      const current = parseStoredTokenBundle(currentRaw);
      assertTokenResource(current, serverUrl);
      await requireCurrentConnection(
        input.ref, serverUrl, dependencies, undefined, current.oauthAttemptId,
      );
      await requireStoredTokenConfiguration(current, currentRaw, tokenKey, dependencies);
      if (!tokenNeedsRefresh(current, oauthNow(dependencies), input)) {
        await requireStoredTokenConfiguration(current, currentRaw, tokenKey, dependencies);
        return current.tokens.access_token;
      }
      const refreshToken = current.tokens.refresh_token;
      if (!refreshToken) {
        if (!tokenHardExpired(current, oauthNow(dependencies))) {
          await requireStoredTokenConfiguration(current, currentRaw, tokenKey, dependencies);
          return current.tokens.access_token;
        }
        return rejectStoredAuthorization({
          ref: input.ref,
          serverUrl,
          tokenKey,
          currentRaw,
          current,
          outcome: 'expired',
          reason: null,
        }, dependencies);
      }

      const revision = await connectionRevision(input.ref, dependencies);
      const startedAt = oauthNow(dependencies);
      let tokens: OAuthTokens;
      try {
        const oauth = await mcpOAuthSdk.load();
        // Only a client with a secret and a colon in its ID can be sent another way; an unread kind is no guess.
        const colonClientKind = current.clientInformation.client_secret && current.clientInformation.client_id.includes(':')
          ? await tokenClientKind(input.ref, current, dependencies.settings) ?? clientRecordUnreadable()
          : undefined;
        tokens = await oauth.refreshAuthorization(current.authorizationServerUrl, {
          metadata: current.metadata,
          clientInformation: current.clientInformation,
          refreshToken,
          resource: new URL(current.resource),
          ...colonSafeClientAuthentication(oauth, current.clientInformation, current.metadata, colonClientKind),
          fetchFn: guardedOAuthFetch(dependencies),
        });
      } catch (error) {
        await requireStoredTokenConfiguration(current, currentRaw, tokenKey, dependencies);
        const code = oauthErrorCode(error);
        if (await isTerminalRefreshRejection(code, () => tokenClientKind(input.ref, current, dependencies.settings))) {
          return rejectStoredAuthorization({
            ref: input.ref,
            serverUrl,
            tokenKey,
            currentRaw,
            current,
            outcome: 'rejected',
            reason: code,
            connectionRevision: revision,
            startedAt,
            cause: error,
          }, dependencies);
        }
        reportRefresh(input.ref, 'unavailable', {
          reason: code ?? oauthRequestFailureReason(error),
          tokenDeleted: false,
          obtainedAt: current.obtainedAt,
          startedAt,
        }, dependencies);
        throw new McpOAuthError('oauth_unavailable', 'MCP OAuth refresh failed', {
          cause: error,
        });
      }
      assertBearerTokens(tokens);
      await requireStoredTokenConfiguration(current, currentRaw, tokenKey, dependencies);
      // OAuth servers may rotate a refresh token, but they are allowed to omit
      // one when the existing refresh token remains valid. Preserve the prior
      // value (and unchanged scope metadata) so the next expiry can still
      // refresh instead of forcing an unnecessary reconnect.
      const refreshedTokens: OAuthTokens = {
        ...tokens,
        ...(tokens.refresh_token === undefined && current.tokens.refresh_token !== undefined
          ? { refresh_token: current.tokens.refresh_token }
          : {}),
        ...(tokens.scope === undefined && current.tokens.scope !== undefined
          ? { scope: current.tokens.scope }
          : {}),
      };
      const refreshed: StoredTokenBundle = {
        ...current,
        tokens: refreshedTokens,
        obtainedAt: oauthNow(dependencies),
      };
      const refreshedRaw = JSON.stringify(refreshed);
      await requireStoredTokenConfiguration(current, currentRaw, tokenKey, dependencies);
      const stored = await dependencies.settings.applySettingsPatch({
        expected: { key: tokenKey, value: currentRaw },
        set: [{ key: tokenKey, value: refreshedRaw }],
      });
      if (!stored) {
        const winner = await dependencies.settings.getSetting(tokenKey);
        if (!winner) throw authorizationMissing();
        const winnerBundle = parseStoredTokenBundle(winner);
        assertTokenResource(winnerBundle, serverUrl);
        await requireCurrentConnection(
          input.ref, serverUrl, dependencies, undefined, winnerBundle.oauthAttemptId,
        );
        await requireStoredTokenConfiguration(winnerBundle, winner, tokenKey, dependencies);
        return winnerBundle.tokens.access_token;
      }
      reportRefresh(input.ref, 'refreshed', {
        reason: null,
        tokenDeleted: false,
        obtainedAt: current.obtainedAt,
        startedAt,
      }, dependencies);
      try {
        await requireStoredTokenConfiguration(refreshed, refreshedRaw, tokenKey, dependencies);
        await requireCurrentConnection(
          input.ref, serverUrl, dependencies, undefined, refreshed.oauthAttemptId,
        );
      } catch (error) {
        if (dependencies.keepUnusableAuthorization) throw error;
        if (isConnectionMissing(error)) {
          if (refreshed.configurationGeneration === undefined) {
            await deleteMcpOAuthSettings(input.ref, dependencies.settings);
          } else {
            await deleteSettingIfCurrent(tokenKey, refreshedRaw, dependencies.settings);
          }
        } else if (isConfiguredClientDrift(error)) {
          await deleteSettingIfCurrent(tokenKey, refreshedRaw, dependencies.settings);
        }
        throw error;
      }
      await requireStoredTokenConfiguration(refreshed, refreshedRaw, tokenKey, dependencies);
      return refreshedTokens.access_token;
    },
  );
}

/**
 * Retire a credential the provider will never accept again. The delete is
 * fenced to the exact stored value: if a concurrent refresh or reconnect
 * already replaced it, that winner's token is used instead of failing.
 */
async function rejectStoredAuthorization(
  input: {
    ref: McpSecretRef;
    serverUrl: string;
    tokenKey: string;
    currentRaw: string;
    current: StoredTokenBundle;
    outcome: Extract<OAuthRefreshOutcome, 'rejected' | 'expired'>;
    reason: string | null;
    /**
     * Captured before a refresh request (possibly unknown), so a late rejection
     * cannot demote a reconnect. Read now when no request was made.
     */
    connectionRevision?: number | undefined;
    startedAt?: number;
    cause?: unknown;
  },
  dependencies: McpOAuthDependencies,
): Promise<string> {
  const { ref, serverUrl, tokenKey, currentRaw, current } = input;
  const keep = dependencies.keepUnusableAuthorization === true;
  const deleted = !keep && await dependencies.settings.applySettingsPatch({
    expected: { key: tokenKey, value: currentRaw },
    delete: [tokenKey],
  });
  if (!deleted) {
    const winner = await dependencies.settings.getSetting(tokenKey);
    // Kept in place, the credential this resolve read is no winner.
    if (winner && !(keep && winner === currentRaw)) {
      const winnerBundle = parseStoredTokenBundle(winner);
      assertTokenResource(winnerBundle, serverUrl);
      await requireCurrentConnection(
        ref, serverUrl, dependencies, undefined, winnerBundle.oauthAttemptId,
      );
      await requireStoredTokenConfiguration(winnerBundle, winner, tokenKey, dependencies);
      return winnerBundle.tokens.access_token;
    }
  }
  if (deleted && input.reason === 'invalid_client') {
    // The authorization server no longer recognizes this client. Reconnecting
    // would reuse it and fail again: register afresh next time, or for the
    // person's own app, ask for its secret again.
    await forgetRejectedClient(ref, current.clientInformation, dependencies.settings);
  }
  reportRefresh(ref, input.outcome, {
    reason: input.reason,
    tokenDeleted: deleted,
    obtainedAt: current.obtainedAt,
    ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
  }, dependencies);
  if (!keep) {
    await notifyReauthorizationRequired(
      ref,
      serverUrl,
      dependencies,
      'connectionRevision' in input ? input.connectionRevision : await connectionRevision(ref, dependencies),
    );
  }
  throw new McpOAuthError(
    'reauthorization_required',
    input.outcome === 'expired'
      ? 'MCP OAuth access expired and cannot be renewed; reconnect this connection'
      : 'MCP OAuth authorization was rejected by the provider; reconnect this connection',
    input.cause === undefined ? undefined : { cause: input.cause },
  );
}

/**
 * A ready connection account with no stored credential can never recover on
 * its own. Report it so the account is demoted instead of failing silently on
 * every turn. Connections without a revisioned account are left unchanged.
 */
async function reportMissingAuthorization(
  ref: McpSecretRef,
  serverUrl: string,
  dependencies: McpOAuthDependencies,
): Promise<void> {
  if (dependencies.keepUnusableAuthorization) return;
  const revision = await connectionRevision(ref, dependencies);
  if (revision === undefined) return;
  reportRefresh(ref, 'missing', { reason: null, tokenDeleted: false }, dependencies);
  await notifyReauthorizationRequired(ref, serverUrl, dependencies, revision);
}

/**
 * A lifecycle lookup failure must never block a renewal or mask its outcome;
 * without a revision the connection is simply not demoted.
 */
async function connectionRevision(
  ref: McpSecretRef,
  dependencies: McpOAuthDependencies,
): Promise<number | undefined> {
  try {
    return await dependencies.getConnectionRevision?.(ref);
  } catch {
    return undefined;
  }
}

function reportRefresh(
  ref: McpSecretRef,
  outcome: OAuthRefreshOutcome,
  details: { reason: string | null; tokenDeleted: boolean; obtainedAt?: number; startedAt?: number },
  dependencies: McpOAuthDependencies,
): void {
  reportOAuthRefresh(dependencies.refreshTelemetry, {
    lane: 'mcp', ref, now: oauthNow(dependencies), outcome, ...details,
  });
}

/**
 * client_secret_basic as RFC 6749 §2.3.1 sends it, for the person's own app
 * whose client ID has a colon: the ID and the secret each form-encoded before
 * they are joined, so the server can tell where the ID ends. The SDK joins
 * them as they are, which a colon in the ID breaks. Every other client keeps
 * the header the SDK sends, including a registration a server issued with a
 * colon, which may work today with a server that reads it raw.
 */
function colonSafeClientAuthentication(
  oauth: McpOAuthSdk,
  clientInformation: OAuthClientInformationMixed,
  metadata: AuthorizationServerMetadata,
  kind: McpOAuthClientKind | undefined,
): { addClientAuthentication?: AddClientAuthentication } {
  const { client_id: id, client_secret: secret } = clientInformation;
  if (kind !== 'registered' || !secret || !id.includes(':') ||
      oauth.selectClientAuthMethod(clientInformation, metadata.token_endpoint_auth_methods_supported ?? []) !== 'client_secret_basic') {
    return {};
  }
  return {
    addClientAuthentication: (headers) => {
      headers.set('Authorization', `Basic ${btoa(`${formEncoded(id)}:${formEncoded(secret)}`)}`);
    },
  };
}

/** application/x-www-form-urlencoded, as RFC 6749 Appendix B encodes a client's ID and secret. */
function formEncoded(value: string): string {
  return new URLSearchParams([['', value]]).toString().slice(1);
}

function oauthErrorCode(error: unknown): string | null {
  return isRecord(error) && typeof error.errorCode === 'string' ? error.errorCode : null;
}

/**
 * Provider answers that no retry can fix. `invalid_client` is terminal for
 * every client but Chickpea's published client metadata document, for which
 * it more likely means the server could not fetch the document, which
 * recovers without user action. The kind is read only for `invalid_client`;
 * one that can't be read now leaves the sign-in for a later refresh.
 */
async function isTerminalRefreshRejection(
  code: string | null,
  clientKind: () => Promise<McpOAuthClientKind | undefined>,
): Promise<boolean> {
  if (code === 'invalid_grant' || code === 'unauthorized_client') return true;
  if (code !== 'invalid_client') return false;
  const kind = await clientKind();
  return kind !== undefined && kind !== 'cimd';
}

/**
 * The kind of client a token was issued to: the kind its client record names,
 * so a person's app whose client ID is an https URL is never read as a
 * metadata document. A record that is gone, will never open or parse, or
 * holds another client by now leaves the token's own client, read by its
 * shape. Undefined when the settings store can't be read now, such as while
 * the keyring is unavailable.
 */
async function tokenClientKind(
  ref: McpSecretRef,
  bundle: StoredTokenBundle,
  settings: SettingsStore,
): Promise<McpOAuthClientKind | undefined> {
  const [clientKey] = mcpOAuthSettingKeys(ref);
  let raw: string | undefined;
  try {
    raw = await settings.getSetting(clientKey);
  } catch (error) {
    // connection-secret-store.ts's, by name: an envelope that will never open is a record that is gone.
    if (!(error instanceof Error && error.name === 'ConnectionSecretUnreadableError')) return undefined;
    raw = undefined;
  }
  let stored: StoredClient | undefined;
  try {
    stored = raw ? parseStoredClient(raw) : undefined;
  } catch {
    stored = undefined;
  }
  return storedClientKind(stored?.clientInformation.client_id === bundle.clientInformation.client_id
    ? stored
    : {
        clientInformation: bundle.clientInformation,
        ...(bundle.configurationGeneration !== undefined ? { configurationGeneration: bundle.configurationGeneration } : {}),
      });
}

function clientRecordUnreadable(): never {
  throw new McpOAuthError('oauth_unavailable', 'The OAuth client record could not be read');
}

function isClientMetadataDocumentId(clientId: string): boolean {
  try {
    return new URL(clientId).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Forget a client the authorization server rejected: a dynamic registration
 * is deleted, so the next sign-in registers again; the person's own app keeps
 * its client ID and issuer, for the page to show, but not its secret. The
 * installation's configured client is the operator's to change.
 */
async function forgetRejectedClient(
  ref: McpSecretRef,
  rejected: OAuthClientInformationMixed,
  settings: SettingsStore,
): Promise<void> {
  const [clientKey] = mcpOAuthSettingKeys(ref);
  let raw: string | undefined;
  let stored: StoredClient;
  try {
    // A record that can't be read or parsed is left alone: the rejection still ends the sign-in and says so.
    raw = await settings.getSetting(clientKey);
    if (!raw) return;
    stored = parseStoredClient(raw);
  } catch {
    return;
  }
  // Only the client that was rejected; a newer one belongs to a reconnect.
  if (stored.configurationGeneration !== undefined ||
      stored.clientInformation.client_id !== rejected.client_id) return;
  if (storedClientKind(stored) !== 'registered') {
    await deleteSettingIfCurrent(clientKey, raw, settings);
    return;
  }
  const { client_secret: _secret, client_secret_expires_at: _expiry, ...withoutSecret } = stored.clientInformation;
  await settings.applySettingsPatch({
    expected: { key: clientKey, value: raw },
    set: [{ key: clientKey, value: JSON.stringify({ ...stored, clientInformation: withoutSecret } satisfies StoredClient) }],
  });
}

function authorizationMissing(): McpOAuthError {
  return new McpOAuthError(
    'reauthorization_required',
    'MCP OAuth authorization is missing; reconnect this connection',
  );
}

async function notifyReauthorizationRequired(
  ref: McpSecretRef,
  serverUrl: string,
  dependencies: McpOAuthDependencies,
  expectedConnectionRevision?: number,
): Promise<void> {
  try {
    await dependencies.onReauthorizationRequired?.(ref, serverUrl, expectedConnectionRevision);
  } catch {
    // Token deletion is authoritative. A cosmetic lifecycle update must never
    // turn a rejected grant into a retry loop or preserve unusable credentials.
    console.warn('[chickpea] Could not update MCP OAuth reconnection status');
  }
}

export async function deleteMcpOAuthSettings(
  ref: McpSecretRef,
  settings: SettingsStore,
): Promise<void> {
  await settings.applySettingsPatch({ delete: mcpOAuthSettingKeys(ref) });
}

/** Clear authorization state while preserving reusable OAuth client registration. */
export async function invalidateMcpOAuthAuthorization(
  ref: McpSecretRef,
  settings: SettingsStore,
): Promise<void> {
  const [, pending, tokens, , refreshLease] = mcpOAuthSettingKeys(ref);
  await settings.applySettingsPatch({ delete: [pending, tokens, refreshLease] });
}

/**
 * The scopes the connection's sign-in holds: those its token response
 * granted, or, when the response named none, those it asked for (completion
 * records them). A step-up asks for these beside the new ones, so signing in
 * again never drops one (MCP authorization, step-up). A step-up that was
 * declined or abandoned left this record as it was, so its scopes are never
 * counted. An unreadable record adds none.
 */
export async function readMcpOAuthSignInScopes(
  ref: McpSecretRef,
  settings: SettingsStore,
): Promise<string[]> {
  validateRef(ref);
  const raw = await settings.getSetting(mcpOAuthSettingKeys(ref)[2]);
  let scope: string | undefined;
  try {
    scope = raw ? parseStoredTokenBundle(raw).tokens.scope : undefined;
  } catch {
    // Unreadable: the step-up still asks for the policy's scope and the new one.
  }
  return [...new Set(scope?.trim().split(/\s+/).filter(Boolean) ?? [])];
}

/** The stored sign-in as it is now, for a step-up to put back if it fails after replacing it. */
export async function readMcpOAuthTokenRecord(ref: McpSecretRef, settings: SettingsStore): Promise<string | undefined> {
  validateRef(ref);
  return settings.getSetting(mcpOAuthSettingKeys(ref)[2]);
}

/**
 * Puts a step-up's earlier sign-in back after the step-up replaced it and
 * then failed, so a failed step-up leaves the connection as it was. Only
 * while the step-up's own record is still the stored one: a renewal or
 * another sign-in since then is kept. Whether it put it back.
 */
export async function restoreMcpOAuthTokenRecord(
  ref: McpSecretRef,
  settings: SettingsStore,
  previous: string,
  replacedBy: string,
): Promise<boolean> {
  validateRef(ref);
  const key = mcpOAuthSettingKeys(ref)[2];
  return settings.applySettingsPatch({ expected: { key, value: replacedBy }, set: [{ key, value: previous }] });
}

/** The person's own OAuth app as a setup page shows it: never its secret. */
export interface RegisteredMcpOAuthClientView {
  clientId?: string;
  /** The authorization server it is bound to, once known. */
  issuer?: string;
  /** Where its secret goes, when that is another host than the issuer's and the person saw it. */
  tokenEndpointHost?: string;
  /** Whether a secret is saved for it, which a sign-in at that issuer reuses when the page leaves the field blank. */
  secretSaved: boolean;
}

/** The connection's own OAuth app, when it signs in with one. */
export async function readRegisteredMcpOAuthClient(
  ref: McpSecretRef,
  settings: SettingsStore,
): Promise<RegisteredMcpOAuthClientView | undefined> {
  validateRef(ref);
  const [clientKey] = mcpOAuthSettingKeys(ref);
  const raw = await settings.getSetting(clientKey);
  if (!raw) return undefined;
  const stored = parseStoredClient(raw);
  if (storedClientKind(stored) !== 'registered') return undefined;
  const clientId = stored.clientInformation.client_id;
  return {
    ...(clientId ? { clientId } : {}),
    ...(stored.authorizationServerUrl ? { issuer: stored.authorizationServerUrl } : {}),
    ...(stored.tokenEndpointHost ? { tokenEndpointHost: stored.tokenEndpointHost } : {}),
    secretSaved: stored.clientInformation.client_secret !== undefined,
  };
}

/**
 * Before its first sign-in, record that a connection signs in with an app the
 * person registered with the service, so its setup page asks for the app and
 * the sign-in uses it instead of registering Chickpea's own client. With a
 * client ID, the page shows it; without one, the page asks for it (an empty
 * client ID in the record). `issuer` is the authorization server inspection
 * found, which the page shows; an unusable one is left out, and the first
 * sign-in shows the one it finds before any secret is sent. A connection that
 * already has its app keeps it, unless this names another client ID, so a
 * retried call keeps a secret saved meanwhile.
 */
export async function saveRegisteredMcpOAuthClientId(
  ref: McpSecretRef,
  input: { clientId?: string; issuer?: string },
  settings: SettingsStore,
): Promise<void> {
  validateRef(ref);
  if (input.clientId !== undefined && !validOAuthClientCredential(input.clientId, MAX_OAUTH_CLIENT_ID_LENGTH)) {
    throw new McpOAuthError('oauth_unavailable', 'The OAuth app\'s client ID is invalid');
  }
  const issuer = input.issuer !== undefined && validateMcpUrl(input.issuer).ok ? input.issuer : undefined;
  const keys = mcpOAuthSettingKeys(ref);
  const [clientKey] = keys;
  const raw = await settings.getSetting(clientKey);
  const current = raw ? parseStoredClient(raw) : undefined;
  // A callback means a sign-in already used the app: from then on the page owns it.
  if (current && storedClientKind(current) === 'registered' &&
      (input.clientId === undefined || current.clientInformation.client_id === input.clientId ||
        current.callbackUrl !== undefined)) return;
  await stageMcpSecretCleanup(ref.agentId, keys, settings);
  const record: StoredClient = {
    kind: 'registered',
    ...(issuer ? { authorizationServerUrl: issuer } : {}),
    clientInformation: { client_id: input.clientId ?? '' },
  };
  await settings.applySettingsPatch({
    expected: { key: clientKey, value: raw ?? null },
    set: [{ key: clientKey, value: JSON.stringify(record) }],
  });
}

/**
 * Eager cleanup after an installation client change. Every delete is fenced by
 * the stale generation and exact raw value, so a concurrent reconnect using
 * the replacement configuration is preserved. Generation-less leases remain
 * bounded by their normal TTL rather than risking deletion of a newer lease.
 */
export async function invalidateConfiguredMcpOAuthAuthorization(
  ref: McpSecretRef,
  settings: SettingsStore,
  staleGeneration: string,
): Promise<void> {
  validateRef(ref);
  if (!isConfiguredMcpOAuthClientGeneration(staleGeneration)) {
    throw new McpOAuthError('oauth_storage_invalid', 'OAuth client generation is invalid');
  }
  const [clientKey, pendingKey, tokenKey] = mcpOAuthSettingKeys(ref);
  for (const key of [clientKey, pendingKey, tokenKey]) {
    const raw = await settings.getSetting(key);
    if (!raw) continue;
    if (storedConfigurationGeneration(raw) !== staleGeneration) continue;
    await deleteSettingIfCurrent(key, raw, settings);
  }
}

function storedConfigurationGeneration(raw: string): string | undefined {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isRecord(value) ||
        !isConfiguredMcpOAuthClientGeneration(value.configurationGeneration)) {
      return undefined;
    }
    return value.configurationGeneration;
  } catch {
    return undefined;
  }
}

async function resolveClientInformation(
  ref: McpSecretRef,
  authorizationServerUrl: string,
  callbackUrl: string,
  metadata: AuthorizationServerMetadata,
  scope: string | undefined,
  dependencies: McpOAuthDependencies,
  configuredClient: ConfiguredMcpOAuthClient | undefined,
  registeredClient: RegisteredMcpOAuthClientInput | undefined,
): Promise<{ clientInformation: OAuthClientInformationMixed; kind: McpOAuthClientKind }> {
  const [clientKey, , , registrationLeaseKey] = mcpOAuthSettingKeys(ref);
  if (configuredClient) {
    const clientInformation: OAuthClientInformationMixed = {
      client_id: configuredClient.clientId,
    };
    const record: StoredClient = {
      kind: 'configured',
      authorizationServerUrl,
      callbackUrl,
      clientInformation,
      ...(scope ? { scope } : {}),
      configurationGeneration: configuredClient.generation,
    };
    await publishConfiguredClientRecord(
      clientKey, record, configuredClient, dependencies,
    );
    return { clientInformation, kind: 'configured' };
  }
  // The person's own app wins over any client Chickpea could get itself. An
  // unreadable record is no app of theirs: the paths below replace it, as before.
  const savedRaw = await dependencies.settings.getSetting(clientKey);
  let saved: StoredClient | undefined;
  try {
    saved = savedRaw ? parseStoredClient(savedRaw) : undefined;
  } catch {
    saved = undefined;
  }
  const savedApp = saved && storedClientKind(saved) === 'registered' ? saved : undefined;
  if (registeredClient || savedApp) {
    const { clientInformation, tokenEndpointHost } = registeredClientInformation(
      authorizationServerUrl, metadata, registeredClient, savedApp,
    );
    const record: StoredClient = {
      kind: 'registered',
      authorizationServerUrl,
      callbackUrl,
      clientInformation,
      ...(tokenEndpointHost ? { tokenEndpointHost } : {}),
      ...(scope ? { scope } : {}),
    };
    await dependencies.settings.setSetting(clientKey, JSON.stringify(record));
    return { clientInformation, kind: 'registered' };
  }
  const clientMetadataUrl = new URL(
    '/.well-known/oauth-client-metadata.json',
    callbackUrl,
  ).href;
  // The server checks redirect_uri against the published document, which
  // lists only /oauth/callback; any other callback must be registered.
  if (
    metadata.client_id_metadata_document_supported === true &&
    new URL(clientMetadataUrl).protocol === 'https:' &&
    createMcpOAuthClientMetadataDocument(clientMetadataUrl).redirect_uris.includes(callbackUrl)
  ) {
    const clientInformation = { client_id: clientMetadataUrl };
    const record: StoredClient = {
      kind: 'cimd',
      authorizationServerUrl,
      callbackUrl,
      clientInformation,
      ...(scope ? { scope } : {}),
    };
    await dependencies.settings.setSetting(clientKey, JSON.stringify(record));
    return { clientInformation, kind: 'cimd' };
  }
  const clientInformation = await withLease(registrationLeaseKey, dependencies, async () => {
    const raw = await dependencies.settings.getSetting(clientKey);
    if (raw) {
      const stored = parseStoredClient(raw);
      if (
        stored.authorizationServerUrl === authorizationServerUrl &&
        stored.callbackUrl === callbackUrl &&
        stored.scope === scope &&
        // A stored CIMD client is no registration; earlier releases also
        // stored one for setup callbacks.
        stored.clientInformation.client_id !== clientMetadataUrl &&
        storedClientKind(stored) === 'dcr' &&
        !clientInformationExpired(stored.clientInformation, oauthNow(dependencies))
      ) {
        return stored.clientInformation;
      }
    }
    // After the reuse: a registration saved while the server still offered one keeps working.
    if (!metadata.registration_endpoint) {
      throw clientRequired(authorizationServerUrl, 'no_registration', foreignTokenHost(authorizationServerUrl, metadata));
    }
    let registered: OAuthClientInformationMixed;
    try {
      registered = await (await mcpOAuthSdk.load()).registerClient(authorizationServerUrl, {
        metadata,
        clientMetadata: createMcpOAuthClientMetadata(callbackUrl),
        ...(scope ? { scope } : {}),
        fetchFn: guardedOAuthFetch(dependencies),
      });
    } catch (error) {
      throw new McpOAuthError(
        'oauth_unavailable',
        'OAuth dynamic client registration failed',
        { cause: error },
      );
    }
    const record: StoredClient = {
      kind: 'dcr',
      authorizationServerUrl,
      callbackUrl,
      clientInformation: registered,
      ...(scope ? { scope } : {}),
    };
    await dependencies.settings.setSetting(clientKey, JSON.stringify(record));
    return registered;
  });
  return { clientInformation, kind: 'dcr' };
}

/**
 * The person's app as the token endpoint will see it. From the setup page:
 * the client ID and secret it took, for the authorization server it showed.
 * With no page (Admin's Sign in), the saved app, for the issuer it is bound
 * to. Either way a secret goes only to the issuer the person saw, and a saved
 * secret only with its own client ID at its own issuer.
 */
function registeredClientInformation(
  authorizationServerUrl: string,
  metadata: AuthorizationServerMetadata,
  input: RegisteredMcpOAuthClientInput | undefined,
  saved: StoredClient | undefined,
): { clientInformation: OAuthClientInformationMixed; tokenEndpointHost?: string } {
  const tokenHost = foreignTokenHost(authorizationServerUrl, metadata);
  const required = (reason: McpOAuthClientRequirement) => clientRequired(authorizationServerUrl, reason, tokenHost);
  const seen = input ? input.expectedIssuer : saved?.authorizationServerUrl;
  if (!seen || !sameIssuer(seen, authorizationServerUrl)) throw required(seen ? 'issuer_changed' : 'confirm_issuer');
  const clientId = input?.clientId ?? saved?.clientInformation.client_id;
  if (!clientId) throw required('confirm_issuer');
  const savedSecret = saved?.clientInformation.client_id === clientId &&
      saved.authorizationServerUrl !== undefined && sameIssuer(saved.authorizationServerUrl, authorizationServerUrl)
    ? saved.clientInformation.client_secret
    : undefined;
  const secret = input?.clientSecret ?? savedSecret;
  const method = tokenAuthMethod(metadata, secret);
  if (!method) {
    throw secret === undefined
      ? required('secret_required')
      : new McpOAuthError('oauth_unavailable', 'The authorization server takes no client secret Chickpea can send');
  }
  // The secret goes to the token endpoint. On another host than the issuer's, the person must have seen it.
  const sendsSecret = method !== 'none' && secret !== undefined;
  if (sendsSecret && tokenHost && (input ? input.expectedTokenEndpointHost : saved?.tokenEndpointHost) !== tokenHost) {
    throw required('confirm_token_endpoint');
  }
  return {
    clientInformation: {
      client_id: clientId,
      ...(sendsSecret ? { client_secret: secret } : {}),
      token_endpoint_auth_method: method,
    },
    ...(sendsSecret && tokenHost ? { tokenEndpointHost: tokenHost } : {}),
  };
}

/** The token endpoint's host, when it is not the issuer's: there the page must show it before a secret goes. */
function foreignTokenHost(issuer: string, metadata: AuthorizationServerMetadata): string | undefined {
  const tokenHost = URL.canParse(metadata.token_endpoint) ? new URL(metadata.token_endpoint).host : undefined;
  return tokenHost && URL.canParse(issuer) && new URL(issuer).host !== tokenHost ? tokenHost : undefined;
}

/**
 * How the app authenticates at the token endpoint: by its secret in HTTP
 * Basic, RFC 8414's default when the server lists no methods, or in the form
 * body when that is all it lists; with no secret, as a public client. A
 * server that lists only `none` gets no secret. Undefined when the server
 * takes neither the secret it has nor a public client. The SDK picks the same
 * method again from the server's list at each exchange and refresh (the
 * stored method doesn't survive its client schema), so what this decides is
 * whether a secret is sent at all, and the refusals.
 */
function tokenAuthMethod(
  metadata: AuthorizationServerMetadata,
  secret: string | undefined,
): McpOAuthTokenAuthMethod | undefined {
  const supported = metadata.token_endpoint_auth_methods_supported;
  if (secret === undefined) return !supported || supported.includes('none') ? 'none' : undefined;
  if (!supported || supported.includes('client_secret_basic')) return 'client_secret_basic';
  if (supported.includes('client_secret_post')) return 'client_secret_post';
  return supported.includes('none') ? 'none' : undefined;
}

function validRegisteredClientInput(input: RegisteredMcpOAuthClientInput): RegisteredMcpOAuthClientInput {
  if (!validOAuthClientCredential(input.clientId, MAX_OAUTH_CLIENT_ID_LENGTH) ||
      (input.clientSecret !== undefined &&
        !validOAuthClientCredential(input.clientSecret, MAX_OAUTH_CLIENT_SECRET_LENGTH)) ||
      (input.expectedIssuer !== undefined && !URL.canParse(input.expectedIssuer))) {
    throw new McpOAuthError('oauth_unavailable', 'The OAuth app\'s client ID or secret is invalid');
  }
  return input;
}

function sameIssuer(left: string, right: string): boolean {
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return false;
  }
}

function clientRequired(issuer: string, reason: McpOAuthClientRequirement, tokenEndpointHost?: string): McpOAuthError {
  return new McpOAuthError(
    'oauth_client_required',
    reason === 'no_registration'
      ? 'The authorization server registers no client itself; the sign-in needs an OAuth app registered with the service'
      : 'The sign-in needs the OAuth app registered with the service, for the authorization server it names',
    { clientRequirement: { issuer, reason, ...(tokenEndpointHost ? { tokenEndpointHost } : {}) } },
  );
}

/** A client record's kind; one from before U5 is read by its shape. */
function storedClientKind(stored: StoredClient): McpOAuthClientKind {
  if (stored.kind) return stored.kind;
  if (stored.configurationGeneration !== undefined) return 'configured';
  return isClientMetadataDocumentId(stored.clientInformation.client_id) ? 'cimd' : 'dcr';
}

/**
 * RFC 9207: an authorization response that names its issuer must name the
 * attempt's, compared as strings; one from a server that says it always
 * names it must. A mismatch is never shown: the response may not be from
 * the server the attempt went to.
 */
/**
 * Before an answer consumes the attempt: one from another issuer is refused
 * and the attempt stays, so the right server's answer can still finish it.
 * The check after consuming stays for an attempt replaced in between.
 */
async function refuseForeignIssuer(
  state: string,
  iss: string | null | undefined,
  dependencies: Pick<McpOAuthDependencies, 'settings'>,
): Promise<void> {
  if (iss === undefined) return;
  const [, pendingKey] = mcpOAuthSettingKeys(decodeStateRef(state));
  const raw = await dependencies.settings.getSetting(pendingKey);
  const pending = raw ? parsePendingAuthorization(raw) : undefined;
  if (pending?.state === state) requireResponseIssuer(pending.metadata, iss);
}

function requireResponseIssuer(metadata: AuthorizationServerMetadata, iss: string | null | undefined): void {
  if (iss === undefined) return;
  if (iss === null
    ? (metadata as { authorization_response_iss_parameter_supported?: unknown })
      .authorization_response_iss_parameter_supported !== true
    : iss === metadata.issuer) return;
  throw new McpOAuthError(
    'oauth_issuer_mismatch',
    'The authorization response did not come from the authorization server the sign-in started at',
  );
}

async function consumePendingAuthorization(
  state: string,
  dependencies: McpOAuthDependencies,
): Promise<{
  ref: McpSecretRef;
  pending: PendingAuthorization & { codeVerifier: string };
}> {
  const ref = decodeStateRef(state);
  const settings = dependencies.settings;
  const [, pendingKey] = mcpOAuthSettingKeys(ref);
  const raw = await settings.getSetting(pendingKey);
  if (!raw) {
    throw new McpOAuthError('invalid_state', 'OAuth state is missing or already used');
  }
  const pending = parsePendingAuthorization(raw);
  if (pending.state !== state) {
    throw new McpOAuthError('invalid_state', 'OAuth state is invalid or expired');
  }
  if (pending.expiresAt <= oauthNow(dependencies)) {
    await settings.applySettingsPatch({
      expected: { key: pendingKey, value: raw },
      delete: [pendingKey],
    });
    throw new McpOAuthError('invalid_state', 'OAuth state is invalid or expired');
  }
  const consumed = await settings.applySettingsPatch({
    expected: { key: pendingKey, value: raw },
    delete: [pendingKey],
  });
  if (!consumed) {
    throw new McpOAuthError('invalid_state', 'OAuth state is missing or already used');
  }
  return { ref, pending };
}

async function withLease<T>(
  key: string,
  dependencies: McpOAuthDependencies,
  operation: () => Promise<T>,
): Promise<T> {
  const owner = oauthRandomId(dependencies);
  const settings = dependencies.settings;
  let retryDelay = LEASE_RETRY_MS;
  for (let attempt = 0; attempt < LEASE_ATTEMPTS; attempt += 1) {
    const currentRaw = await settings.getSetting(key);
    const current = currentRaw ? parseLease(currentRaw) : undefined;
    if (!current || current.expiresAt <= oauthNow(dependencies)) {
      const leaseRaw = JSON.stringify({
        owner,
        expiresAt: oauthNow(dependencies) + LEASE_TTL_MS,
      } satisfies StoredOAuthLease);
      const acquired = await settings.applySettingsPatch({
        expected: { key, value: currentRaw ?? null },
        set: [{ key, value: leaseRaw }],
      });
      if (acquired) {
        try {
          return await operation();
        } finally {
          await settings.applySettingsPatch({
            expected: { key, value: leaseRaw },
            delete: [key],
          });
        }
      }
    }
    await oauthSleep(dependencies, retryDelay);
    retryDelay = Math.min(retryDelay * 2, LEASE_MAX_RETRY_MS);
  }
  throw new McpOAuthError('oauth_unavailable', 'OAuth operation is already in progress');
}

function tokenNeedsRefresh(
  bundle: StoredTokenBundle,
  currentTime: number,
  { refreshIfObtainedBefore, rejectedAccessToken }: ResolveMcpOAuthAccessInput,
): boolean {
  if (
    rejectedAccessToken !== undefined &&
    bundle.tokens.access_token === rejectedAccessToken &&
    bundle.obtainedAt <= currentTime - UNAUTHORIZED_REFRESH_MIN_AGE_MS
  ) return true;
  if (bundle.tokens.expires_in === undefined) return false;
  return (
    bundle.obtainedAt + bundle.tokens.expires_in * 1_000 <=
    currentTime + REFRESH_SKEW_MS
  ) || (refreshIfObtainedBefore !== undefined && bundle.obtainedAt < refreshIfObtainedBefore);
}

function tokenHardExpired(bundle: StoredTokenBundle, currentTime: number): boolean {
  if (bundle.tokens.expires_in === undefined) return false;
  return bundle.obtainedAt + bundle.tokens.expires_in * 1_000 <= currentTime;
}

function clientInformationExpired(
  clientInformation: OAuthClientInformationMixed,
  currentTime: number,
): boolean {
  const expiresAt = clientInformation.client_secret_expires_at;
  return (
    expiresAt !== undefined &&
    expiresAt !== 0 &&
    expiresAt <= Math.floor(currentTime / 1_000)
  );
}

async function configuredClientForStart(
  serverUrl: string,
  dependencies: McpOAuthDependencies,
): Promise<ConfiguredMcpOAuthClient | undefined> {
  if (!configuredMcpOAuthClientDescriptor(serverUrl)) return undefined;
  let configured: ConfiguredMcpOAuthClient | undefined;
  try {
    configured = await getConfiguredMcpOAuthClient(serverUrl, dependencies.settings);
  } catch (error) {
    if (error instanceof ConfiguredMcpOAuthClientError) throw invalidStorage(error);
    throw error;
  }
  if (!configured) {
    throw new McpOAuthError(
      'oauth_configuration_required',
      'Configure the Meta App ID before connecting Meta Ads.',
    );
  }
  return configured;
}

async function publishConfiguredClientRecord(
  clientKey: string,
  record: StoredClient,
  configuredClient: ConfiguredMcpOAuthClient,
  dependencies: McpOAuthDependencies,
): Promise<void> {
  const nextRaw = JSON.stringify(record);
  for (let attempt = 0; attempt < CONFIGURED_CLIENT_PUBLISH_ATTEMPTS; attempt += 1) {
    await requireConfiguredClientGeneration(
      configuredClient.serverUrl, configuredClient.generation, dependencies,
    );
    const currentRaw = await dependencies.settings.getSetting(clientKey);
    const stored = await dependencies.settings.applySettingsPatch({
      expected: { key: clientKey, value: currentRaw ?? null },
      set: [{ key: clientKey, value: nextRaw }],
    });
    if (!stored) continue;
    try {
      await requireConfiguredClientGeneration(
        configuredClient.serverUrl, configuredClient.generation, dependencies,
      );
    } catch (error) {
      await deleteSettingIfCurrent(clientKey, nextRaw, dependencies.settings);
      throw error;
    }
    return;
  }
  throw new McpOAuthError('oauth_unavailable', 'Could not publish configured OAuth client');
}

async function requireConfiguredClientGeneration(
  serverUrl: string,
  expectedGeneration: string | undefined,
  dependencies: Pick<McpOAuthDependencies, 'settings'>,
): Promise<void> {
  if (!configuredMcpOAuthClientDescriptor(serverUrl)) {
    if (expectedGeneration !== undefined) throw invalidStorage();
    return;
  }
  let current: ConfiguredMcpOAuthClient | undefined;
  try {
    current = await getConfiguredMcpOAuthClient(serverUrl, dependencies.settings);
  } catch (error) {
    if (error instanceof ConfiguredMcpOAuthClientError) throw invalidStorage(error);
    throw error;
  }
  if (!current) {
    throw new McpOAuthError(
      'oauth_configuration_required',
      'Configure the Meta App ID before connecting Meta Ads.',
    );
  }
  if (!expectedGeneration || current.generation !== expectedGeneration) {
    throw new McpOAuthError(
      'reauthorization_required',
      'The configured MCP OAuth client changed and must be reauthorized.',
    );
  }
}

async function requireStoredTokenConfiguration(
  bundle: StoredTokenBundle,
  raw: string,
  tokenKey: string,
  dependencies: Pick<McpOAuthDependencies, 'settings' | 'keepUnusableAuthorization'>,
): Promise<void> {
  try {
    await requireConfiguredClientGeneration(
      bundle.serverUrl, bundle.configurationGeneration, dependencies,
    );
  } catch (error) {
    if (!dependencies.keepUnusableAuthorization) await deleteSettingIfCurrent(tokenKey, raw, dependencies.settings);
    throw error;
  }
}

async function deleteSettingIfCurrent(
  key: string,
  raw: string,
  settings: SettingsStore,
): Promise<void> {
  await settings.applySettingsPatch({
    expected: { key, value: raw },
    delete: [key],
  });
}

async function requireCurrentConnection(
  ref: McpSecretRef,
  serverUrl: string,
  dependencies: McpOAuthDependencies,
  accountRevision?: number,
  oauthAttemptId?: string,
): Promise<void> {
  if (
    dependencies.validateConnection &&
    !(await dependencies.validateConnection(ref, serverUrl, accountRevision, oauthAttemptId))
  ) {
    throw new McpOAuthError('connection_missing', 'OAuth connection no longer exists');
  }
}

function validateSetupOperationId(value: string | undefined): void {
  if (value !== undefined && !isSetupOperationId(value)) {
    throw new McpOAuthError('oauth_unavailable', 'OAuth setup continuation is invalid');
  }
}

function isSetupOperationId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

async function requireCurrentAuthorization(
  ref: McpSecretRef,
  authority: OAuthAuthorizationAuthority | undefined,
  dependencies: McpOAuthDependencies,
): Promise<void> {
  if (
    dependencies.validateAuthorization &&
    (!authority || !(await dependencies.validateAuthorization(authority, ref)))
  ) {
    throw new McpOAuthError(
      'authorization_expired',
      'OAuth initiating authority is no longer current',
    );
  }
}

function assertTokenResource(bundle: StoredTokenBundle, serverUrl: string): void {
  if (bundle.serverUrl !== serverUrl) {
    throw new McpOAuthError(
      'reauthorization_required',
      'MCP OAuth resource changed and must be reauthorized',
    );
  }
}

function assertBearerTokens(tokens: OAuthTokens): void {
  if (tokens.token_type.toLowerCase() !== 'bearer') {
    throw new McpOAuthError(
      'oauth_unavailable',
      'MCP OAuth server returned an unsupported token type',
    );
  }
}

function assertGrantedOAuthScope(
  serverUrl: string,
  grantedScope: string | undefined,
  requestedScope: string | undefined,
): void {
  if (serverUrl !== META_ADS_MCP_SERVER_URL ||
      requestedScope !== META_ADS_OAUTH_MANAGEMENT_SCOPE || !grantedScope) return;
  const granted = new Set(grantedScope.trim().split(/\s+/).filter(Boolean));
  if (!granted.has('ads_mcp_management') || !granted.has('ads_management')) {
    throw new McpOAuthError(
      'oauth_unavailable',
      'Meta did not grant reporting and editing access',
    );
  }
}

/**
 * The authorization server, its metadata and the resource indicator for an
 * MCP server. Protected-resource metadata (RFC 9728) names them. A server
 * whose protected-resource metadata can't be read falls back to its own
 * origin's metadata, as the MCP SDK's clients do, except a configured-client
 * server, whose reviewed provider publishes it.
 */
async function discoverMcpAuthorization(
  serverUrl: string,
  configuredClient: ConfiguredMcpOAuthClient | undefined,
  oauth: McpOAuthSdk,
  fetchFn: typeof fetch,
): Promise<{ authorizationServerUrl: string; metadata: AuthorizationServerMetadata; resource: string }> {
  const discoveryFailed = (cause: unknown) =>
    new McpOAuthError('oauth_discovery_failed', 'MCP OAuth metadata discovery failed', { cause });
  let resourceMetadata: OAuthProtectedResourceMetadata;
  try {
    resourceMetadata = await oauth.discoverOAuthProtectedResourceMetadata(serverUrl, undefined, fetchFn);
  } catch (error) {
    if (configuredClient) throw discoveryFailed(error);
    const atOrigin = await discoverOriginAuthorizationServer(serverUrl, fetchFn);
    // The resource indicator is still sent: the server's own URL.
    if (atOrigin) return { ...atOrigin, resource: serverUrl };
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'The MCP server publishes no protected-resource metadata, and its origin no authorization server metadata of its own',
      { cause: error },
    );
  }
  let authorizationServerUrl: string;
  let metadata: AuthorizationServerMetadata | undefined;
  try {
    authorizationServerUrl = resourceMetadata.authorization_servers?.[0] ?? '';
    if (!authorizationServerUrl) {
      throw new Error('Protected Resource Metadata has no authorization server');
    }
    if (configuredClient &&
        new URL(authorizationServerUrl).href !== configuredClient.authorizationServerUrl) {
      throw new Error('Protected Resource Metadata returned an untrusted authorization server');
    }
    metadata = await oauth.discoverAuthorizationServerMetadata(authorizationServerUrl, {
      fetchFn,
    });
  } catch (error) {
    throw discoveryFailed(error);
  }
  if (!metadata) {
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'Authorization Server Metadata is required',
    );
  }
  if (configuredClient && new URL(resourceMetadata.resource).href !== serverUrl) {
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'Protected resource metadata does not match the reviewed MCP server',
    );
  }
  if (
    !oauth.checkResourceAllowed({
      requestedResource: oauth.resourceUrlFromServerUrl(serverUrl),
      configuredResource: resourceMetadata.resource,
    })
  ) {
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'Protected resource metadata does not match the MCP server',
    );
  }
  return { authorizationServerUrl, metadata, resource: resourceMetadata.resource };
}

/**
 * The authorization server of an MCP server that publishes no
 * protected-resource metadata, found where MCP revisions before 2025-06-18
 * told clients to look: the MCP server's own origin. In order: RFC 8414 with
 * the server's path inserted (RFC 8414 §3.1), RFC 8414 at the origin, then
 * OpenID Connect discovery at the origin. The first document whose issuer is
 * the one its location implies wins; any other is skipped.
 *
 * Same-origin is the safety condition. Metadata speaks for an issuer only
 * when it comes from that issuer's own well-known location (RFC 8414 §3.3),
 * and protected-resource metadata is how a resource names an issuer
 * elsewhere. Without it, the MCP server can speak only for an issuer on its
 * own origin. A server that owns its origin gains nothing RFC 9728 doesn't
 * already give it: it could publish protected-resource metadata naming its
 * own origin and serve the same document there. A cross-origin issuer would
 * instead be another provider's metadata forged by the server, with
 * endpoints that provider never published, and everything that trusts the
 * issuer would trust it.
 *
 * Accepted limit: a server that is only a path on an origin it doesn't own
 * can't publish that origin's well-known documents, yet the origin-root
 * steps here pair it with the origin's authorization server, and it then
 * receives the token a person gets there. Older MCP revisions and the MCP
 * SDK's clients share this; the resource indicator names the server's URL
 * so an authorization server can restrict the token's audience.
 *
 * Deliberately not tried: the 2025-03-26 revision's default endpoints
 * (`/authorize`, `/token` and `/register` at the origin) for a server with
 * no metadata at all. Without a document, a server that wants a sign-in
 * looks like any API that wants a key, and guessing would send people to
 * pages that aren't sign-ins.
 */
export async function discoverOriginAuthorizationServer(
  serverUrl: string,
  fetchFn: typeof fetch,
): Promise<{ authorizationServerUrl: string; metadata: AuthorizationServerMetadata } | undefined> {
  const { origin, pathname } = new URL(serverUrl);
  const path = pathname.replace(/\/+$/, '');
  const locations = [
    ...(path
      ? [{ issuer: origin + path, url: `${origin}/.well-known/oauth-authorization-server${path}`, oidc: false }]
      : []),
    { issuer: origin, url: `${origin}/.well-known/oauth-authorization-server`, oidc: false },
    { issuer: origin, url: `${origin}/.well-known/openid-configuration`, oidc: true },
  ];
  for (const location of locations) {
    const metadata = await originMetadataAt(location, fetchFn);
    if (metadata) return { authorizationServerUrl: location.issuer, metadata };
  }
  return undefined;
}

/** The document at one location, when it is metadata for the issuer that location implies. */
async function originMetadataAt(
  { issuer, url, oidc }: { issuer: string; url: string; oidc: boolean },
  fetchFn: typeof fetch,
): Promise<AuthorizationServerMetadata | undefined> {
  try {
    const response = await fetchFn(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const body: unknown = await response.json();
    const metadata = oidc
      ? OpenIdProviderDiscoveryMetadataSchema.parse(body)
      : OAuthMetadataSchema.parse(body);
    return new URL(metadata.issuer).href === new URL(issuer).href ? metadata : undefined;
  } catch {
    // Unreachable, unreadable or not metadata: nothing is published here.
    return undefined;
  }
}

function validateAuthorizationServerMetadata(
  authorizationServerUrl: string,
  metadata: AuthorizationServerMetadata,
): void {
  if (new URL(metadata.issuer).href !== new URL(authorizationServerUrl).href) {
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'Authorization server issuer does not match discovery',
    );
  }
  const endpoints = [
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.registration_endpoint,
  ].filter((value): value is string => value !== undefined);
  if (endpoints.some((endpoint) => !validateMcpUrl(endpoint).ok)) {
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'Authorization server metadata contains a blocked endpoint',
    );
  }
}

function encodeState(ref: McpSecretRef, nonce: string): string {
  return encodeBase64Url(new TextEncoder().encode(
    JSON.stringify({
      a: ref.agentId,
      c: ref.connectionId,
      ...(ref.credentialRef ? { r: ref.credentialRef } : {}),
      n: nonce,
    }),
  ));
}

/**
 * Recover the status-only connection target from callback state after an OAuth
 * completion error. This is routing metadata, not an authorization check; the
 * callback must still let completeMcpOAuthAuthorization validate and consume
 * state before using this fallback.
 */
export function mcpOAuthReturnRefFromState(state: string): McpSecretRef {
  return decodeStateRef(state);
}

/**
 * Read where an exact live provider state returns: the callback its attempt
 * registered, and the management setup it resumes, if any. This never
 * consumes state and exposes no OAuth client, verifier, or token.
 */
export async function readMcpOAuthSetupContinuation(
  state: string,
  dependencies: Pick<McpOAuthDependencies, 'settings' | 'now'>,
): Promise<{ callbackUrl: string; setupOperationId?: string }> {
  const ref = decodeStateRef(state);
  const [, pendingKey] = mcpOAuthSettingKeys(ref);
  const raw = await dependencies.settings.getSetting(pendingKey);
  if (!raw) {
    throw new McpOAuthError('invalid_state', 'OAuth state is missing or already used');
  }
  const pending = parsePendingAuthorization(raw);
  if (pending.state !== state || pending.expiresAt <= oauthNow(dependencies)) {
    throw new McpOAuthError('invalid_state', 'OAuth state is invalid or expired');
  }
  return {
    callbackUrl: pending.callbackUrl,
    ...(pending.setupOperationId ? { setupOperationId: pending.setupOperationId } : {}),
  };
}

/**
 * The setup named by the stored attempt for a state's connection, even when
 * that attempt expired or a newer state replaced it. Consumes nothing, and
 * says nothing about who sent the state: anyone can write one for a
 * connection.
 */
export async function readMcpOAuthAttemptSetupId(
  state: string,
  dependencies: Pick<McpOAuthDependencies, 'settings'>,
): Promise<string | undefined> {
  const [, pendingKey] = mcpOAuthSettingKeys(decodeStateRef(state));
  const raw = await dependencies.settings.getSetting(pendingKey);
  return raw ? parsePendingAuthorization(raw).setupOperationId : undefined;
}

function decodeStateRef(state: string): McpSecretRef {
  if (!state || state.length > 2_048 || !/^[A-Za-z0-9_-]+$/.test(state)) {
    throw new McpOAuthError('invalid_state', 'OAuth state is malformed');
  }
  try {
    const decoded = JSON.parse(new TextDecoder().decode(decodeBase64Url(state))) as unknown;
    if (
      !isRecord(decoded) ||
      typeof decoded.a !== 'string' ||
      typeof decoded.c !== 'string' ||
      (decoded.r !== undefined && typeof decoded.r !== 'string') ||
      typeof decoded.n !== 'string'
    ) {
      throw new Error('invalid state payload');
    }
    const ref = {
      agentId: decoded.a,
      connectionId: decoded.c,
      ...(decoded.r === undefined ? {} : { credentialRef: decoded.r }),
    };
    validateRef(ref);
    return ref;
  } catch (error) {
    if (error instanceof McpOAuthError) throw error;
    throw new McpOAuthError('invalid_state', 'OAuth state is malformed', {
      cause: error,
    });
  }
}

function parsePendingAuthorization(
  raw: string,
): PendingAuthorization & { codeVerifier: string } {
  const value = parseStoredRecord(raw);
  let authorizationAuthority: OAuthAuthorizationAuthority | undefined;
  try {
    authorizationAuthority = value.authorizationAuthority === undefined
      ? undefined
      : parseOAuthAuthorizationAuthority(value.authorizationAuthority);
  } catch {
    throw invalidStorage();
  }
  if (
    typeof value.state !== 'string' ||
    typeof value.expiresAt !== 'number' ||
    typeof value.serverUrl !== 'string' ||
    typeof value.callbackUrl !== 'string' ||
    (value.scope !== undefined && typeof value.scope !== 'string') ||
    typeof value.authorizationServerUrl !== 'string' ||
    typeof value.codeVerifier !== 'string' ||
    typeof value.resource !== 'string' ||
    (value.returnAgentId !== undefined &&
      (typeof value.returnAgentId !== 'string' || !AGENT_ID_PATTERN.test(value.returnAgentId))) ||
    (value.accountRevision !== undefined &&
      (!Number.isSafeInteger(value.accountRevision) || (value.accountRevision as number) < 1)) ||
    (value.oauthAttemptId !== undefined && !isOAuthAttemptId(value.oauthAttemptId)) ||
    (value.setupOperationId !== undefined && !isSetupOperationId(value.setupOperationId)) ||
    (value.configurationGeneration !== undefined &&
      !isConfiguredMcpOAuthClientGeneration(value.configurationGeneration)) ||
    (value.clientKind !== undefined && !isClientKind(value.clientKind)) ||
    !isRecord(value.metadata) ||
    !isRecord(value.clientInformation)
  ) {
    throw invalidStorage();
  }
  return {
    state: value.state,
    expiresAt: value.expiresAt,
    serverUrl: value.serverUrl,
    callbackUrl: value.callbackUrl,
    authorizationServerUrl: value.authorizationServerUrl,
    metadata: parseAuthorizationServerMetadata(value.metadata),
    resource: value.resource,
    clientInformation: parseClientInformation(value.clientInformation),
    codeVerifier: value.codeVerifier,
    ...(typeof value.scope === 'string' ? { scope: value.scope } : {}),
    ...(typeof value.returnAgentId === 'string' ? { returnAgentId: value.returnAgentId } : {}),
    ...(typeof value.accountRevision === 'number'
      ? { accountRevision: value.accountRevision }
      : {}),
    ...(typeof value.oauthAttemptId === 'string'
      ? { oauthAttemptId: value.oauthAttemptId }
      : {}),
    ...(typeof value.setupOperationId === 'string'
      ? { setupOperationId: value.setupOperationId }
      : {}),
    ...(typeof value.configurationGeneration === 'string'
      ? { configurationGeneration: value.configurationGeneration }
      : {}),
    ...(authorizationAuthority ? { authorizationAuthority } : {}),
    ...(isClientKind(value.clientKind) ? { clientKind: value.clientKind } : {}),
  };
}

const CLIENT_KINDS: readonly McpOAuthClientKind[] = ['registered', 'configured', 'cimd', 'dcr'];

function isClientKind(value: unknown): value is McpOAuthClientKind {
  return CLIENT_KINDS.includes(value as McpOAuthClientKind);
}

function parseStoredClient(raw: string): StoredClient {
  const value = parseStoredRecord(raw);
  // Only the person's app may lack its issuer and callback: it waits for its first sign-in.
  const unbound = value.kind === 'registered';
  if (
    (value.kind !== undefined && !isClientKind(value.kind)) ||
    (typeof value.authorizationServerUrl !== 'string' && !(unbound && value.authorizationServerUrl === undefined)) ||
    (typeof value.callbackUrl !== 'string' && !(unbound && value.callbackUrl === undefined)) ||
    (value.tokenEndpointHost !== undefined && typeof value.tokenEndpointHost !== 'string') ||
    (value.scope !== undefined && typeof value.scope !== 'string') ||
    (value.configurationGeneration !== undefined &&
      !isConfiguredMcpOAuthClientGeneration(value.configurationGeneration)) ||
    !isRecord(value.clientInformation) ||
    typeof value.clientInformation.client_id !== 'string'
  ) {
    throw invalidStorage();
  }
  return {
    ...(isClientKind(value.kind) ? { kind: value.kind } : {}),
    ...(typeof value.authorizationServerUrl === 'string' ? { authorizationServerUrl: value.authorizationServerUrl } : {}),
    ...(typeof value.callbackUrl === 'string' ? { callbackUrl: value.callbackUrl } : {}),
    ...(typeof value.tokenEndpointHost === 'string' ? { tokenEndpointHost: value.tokenEndpointHost } : {}),
    clientInformation: parseClientInformation(value.clientInformation),
    ...(typeof value.scope === 'string' ? { scope: value.scope } : {}),
    ...(typeof value.configurationGeneration === 'string'
      ? { configurationGeneration: value.configurationGeneration }
      : {}),
  };
}

function parseStoredTokenBundle(raw: string): StoredTokenBundle {
  const value = parseStoredRecord(raw);
  if (
    typeof value.serverUrl !== 'string' ||
    typeof value.authorizationServerUrl !== 'string' ||
    typeof value.resource !== 'string' ||
    typeof value.obtainedAt !== 'number' ||
    (value.accountRevision !== undefined &&
      (!Number.isSafeInteger(value.accountRevision) || (value.accountRevision as number) < 1)) ||
    (value.oauthAttemptId !== undefined && !isOAuthAttemptId(value.oauthAttemptId)) ||
    (value.configurationGeneration !== undefined &&
      !isConfiguredMcpOAuthClientGeneration(value.configurationGeneration)) ||
    !isRecord(value.metadata) ||
    !isRecord(value.clientInformation) ||
    !isRecord(value.tokens)
  ) {
    throw invalidStorage();
  }
  return {
    serverUrl: value.serverUrl,
    authorizationServerUrl: value.authorizationServerUrl,
    metadata: parseAuthorizationServerMetadata(value.metadata),
    resource: value.resource,
    clientInformation: parseClientInformation(value.clientInformation),
    tokens: parseTokens(value.tokens),
    obtainedAt: value.obtainedAt,
    ...(typeof value.accountRevision === 'number'
      ? { accountRevision: value.accountRevision }
      : {}),
    ...(typeof value.oauthAttemptId === 'string'
      ? { oauthAttemptId: value.oauthAttemptId }
      : {}),
    ...(typeof value.configurationGeneration === 'string'
      ? { configurationGeneration: value.configurationGeneration }
      : {}),
  };
}

function parseAuthorizationServerMetadata(
  value: Record<string, unknown>,
): AuthorizationServerMetadata {
  const oauth = OAuthMetadataSchema.safeParse(value);
  if (oauth.success) return oauth.data;
  const openId = OpenIdProviderDiscoveryMetadataSchema.safeParse(value);
  if (openId.success) return openId.data;
  throw invalidStorage();
}

function parseClientInformation(
  value: Record<string, unknown>,
): OAuthClientInformationMixed {
  const full = OAuthClientInformationFullSchema.safeParse(value);
  if (full.success) return full.data;
  const minimal = OAuthClientInformationSchema.safeParse(value);
  if (minimal.success) return minimal.data;
  throw invalidStorage();
}

function parseTokens(value: Record<string, unknown>): OAuthTokens {
  const parsed = OAuthTokensSchema.safeParse(value);
  if (!parsed.success) throw invalidStorage();
  return parsed.data;
}

function parseLease(raw: string): StoredOAuthLease {
  return parseOAuthLease(raw, parseStoredRecord, invalidStorage);
}

function parseStoredRecord(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) throw new Error('not an object');
    return parsed;
  } catch (error) {
    throw invalidStorage(error);
  }
}

function invalidStorage(cause?: unknown): McpOAuthError {
  return new McpOAuthError(
    'oauth_storage_invalid',
    'Stored MCP OAuth state is invalid',
    cause === undefined ? undefined : { cause },
  );
}

function attemptSuperseded(): McpOAuthError {
  return new McpOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
}

function isConnectionMissing(error: unknown): boolean {
  return error instanceof McpOAuthError && error.code === 'connection_missing';
}

function isConfiguredClientDrift(error: unknown): boolean {
  return error instanceof McpOAuthError &&
    (error.code === 'oauth_configuration_required' || error.code === 'reauthorization_required');
}

function validateRef(ref: McpSecretRef): void {
  if (
    !AGENT_ID_PATTERN.test(ref.agentId) ||
    !CONNECTION_ID_PATTERN.test(ref.connectionId) ||
    (ref.credentialRef !== undefined && !validConnectionCredentialRef(ref.credentialRef))
  ) {
    throw new McpOAuthError('invalid_state', 'OAuth connection reference is invalid');
  }
}

function normalizedServerUrl(value: string): string {
  const validated = validateMcpUrl(value);
  if (!validated.ok) {
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'MCP OAuth resource URL is blocked',
    );
  }
  if (isConfiguredMcpOAuthClientOrigin(validated.url) &&
      !configuredMcpOAuthClientDescriptor(validated.url)) {
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'MCP OAuth resource URL is not the reviewed configured-client endpoint',
    );
  }
  return validated.url;
}

function validateCallbackUrl(value: string): URL {
  const url = new URL(value);
  const loopback =
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback) {
    throw new McpOAuthError(
      'oauth_discovery_failed',
      'OAuth callback must use HTTPS or loopback HTTP',
    );
  }
  return url;
}

function guardedOAuthFetch(dependencies: McpOAuthDependencies): typeof fetch {
  const guardedFetch = createMcpGuardedFetch(
    dependencies.fetchFn
      ? {
          fetch: dependencies.fetchFn,
          cloudflare: true,
          signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
        }
      : { signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS) },
  );
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    request.headers.set('User-Agent', MCP_OAUTH_USER_AGENT);
    return guardedFetch(request);
  }) as typeof fetch;
}
