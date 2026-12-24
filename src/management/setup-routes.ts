import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { Hono, type Context } from 'hono';

import { escapeHtml } from '../security/html-escape.ts';
import { isRecord } from '../security/content-validation.ts';
import { sha256HexNode } from '../security/digest.ts';
import { BetterAuthDirectory, BetterAuthSessionAuthenticator } from '../auth/better-auth-principal.ts';
import { hostedLoginFence } from '../auth/hosted-login.ts';
import type { BetterAuthMcpOAuthClients } from '../auth/better-auth-backend.ts';
import { resolveBetterAuthEnvironment } from '../auth/better-auth-environment.ts';
import { setCookieValues } from '../auth/cookies.ts';
import {
  AuthorizationError,
  canManageOwnedResource,
  requireAgentEdit,
  requirePermission,
} from '../auth/permissions.ts';
import { validateBrowserMutationProvenance } from '../auth/request-provenance.ts';
import { AuthService } from '../auth/service.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { actualBodyLimit } from '../security/request-body-limit.ts';
// Setup origins never come from a forwarded header.
import { strictRequestOrigin as requestOrigin } from '../http/request-origin.ts';
import { SLACK_SETTING_KEYS } from '../slack/credentials.ts';
import { createWorkspaceNameReader } from '../slack/workspace-name.ts';
import {
  UnknownAgentError,
  AgentConnectionCredentialConflictError,
  AgentRevisionConflictError,
  ConnectionAccountRevisionConflictError,
  ManagedSignInGroupConflictError,
} from '../config/errors.ts';

import {
  ApiOAuthError,
  completeApiOAuthAuthorization,
  apiOAuthClientBindingMatches,
  connectionAccountIdFromOAuthRef,
  apiOAuthSettingKeys,
  connectionAccountOAuthRef,
  replaceApiOAuthClient,
  startApiOAuthAuthorization,
  type ApiOAuthDependencies,
} from '../config/api-oauth.ts';
import { isValidApiOAuthConnectionPolicy } from '../config/api-oauth-policy.ts';
import { customSignInGrant, isCustomSignIn } from '../config/api-oauth-custom-policy.ts';
import type { AuthorizationCodeServer } from '../config/api-oauth-custom.ts';
import { connectionAccountSecretSettingKey } from '../config/connector-secrets.ts';
import {
  exchangeGithubAppManifest,
  getGithubConnection,
  getRepositoryInstallation,
  GITHUB_OWNER_PATTERN,
  GITHUB_SETTING_KEYS,
  normalizePrivateKeyPem,
} from '../config/github-app.ts';
import { buildMcpRequestHeaders, type McpSecretRef } from '../config/mcp-secrets.ts';
import { mcpKeyRequest, resolveConnectionAccountMcpSecrets } from '../config/profile-mcp.ts';
import {
  cancelMcpOAuthAuthorization,
  completeMcpOAuthAuthorization,
  invalidateMcpOAuthAuthorization,
  McpOAuthError,
  mcpOAuthReturnRefFromState,
  MAX_OAUTH_CLIENT_ID_LENGTH,
  MAX_OAUTH_CLIENT_SECRET_LENGTH,
  readMcpOAuthAttemptSetupId,
  readMcpOAuthSetupContinuation,
  readMcpOAuthSignInScopes,
  readMcpOAuthTokenRecord,
  readRegisteredMcpOAuthClient,
  resolveMcpOAuthAccessToken,
  restoreMcpOAuthTokenRecord,
  startMcpOAuthAuthorization,
  validOAuthClientCredential,
  type McpOAuthClientRequirement,
  type McpOAuthDependencies,
  type RegisteredMcpOAuthClientInput,
} from '../config/mcp-oauth.ts';
import {
  configuredMcpOAuthCallbackUrl,
  configuredMcpOAuthClientDescriptor,
  getConfiguredMcpOAuthClient,
  META_ADS_OAUTH_MANAGEMENT_SCOPE,
  resolveConfiguredMcpOAuthScope,
} from '../config/mcp-oauth-clients.ts';
import {
  allowedToolsAfterMcpDiscovery,
  toolsPastFirstListing,
  isMcpToolReviewRequired,
} from '../config/mcp-access.ts';
import { keptToolPolicies } from '../config/mcp-tool-policy.ts';
import {
  approvedMetaAdsAccountIds,
  compileMetaAdsToolAccess,
  isMetaAdsMcpConnection,
  metaAdsOfferedTools,
  metaAdsToolEffect,
  MetaAdsAccessPolicyError,
  normalizeMetaAdsAccountIds,
} from '../config/meta-ads-policy.ts';
import { BugsnagAccessPolicyError, compileBugsnagToolAccess, isBugsnagMcpConnection } from '../config/bugsnag-policy.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import { sameMcpServerUrl, validateMcpUrl } from '../config/mcp-url.ts';
import type { OAuthAuthorizationAuthority } from '../config/oauth-authorization.ts';
import { discoverMcpConnectionIdentity } from '../config/mcp-identity.ts';
import { classifyMcpError, McpBlockedUrlError, mcpDebugText, type McpErrorCode } from '../config/mcp-errors.ts';
import { discoverMcpTools, type McpDiscoveryResult } from '../config/mcp-test.ts';
import {
  mcpPresetKeyOptional,
  resolveConnectorCatalogPreset,
  type ConnectorPreset,
} from '../config/presets.ts';
import {
  initializeWorkspaceImageDefaultBestEffort,
  OPENAI_API_IMAGE_DEFAULT_MODEL_ID,
} from '../config/initial-image-default.ts';
import { validateProviderApiKey } from '../config/provider-models.ts';
import { PROVIDER_DISPLAY_NAMES, type ProviderKeyId } from '../config/provider-key-ids.ts';
import {
  describeProviderKeySources,
  saveProviderApiKey,
} from '../config/provider-keys.ts';
import { installationModelCredentialVersion } from '../config/model-credential-refs.ts';
import {
  getConfigStore,
  getIdentityStore,
  getManagementStore,
  getRoutineStore,
  getSettingsStore,
  getSlackStateStore,
  getSlackCredentialResolutionDependencies,
  getUsageStore,
  getWorkStore,
  type PlatformEnv,
} from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import {
  resourceConstraintsUnreadable,
  type AgentConnectionBinding,
  type ConnectionAccount,
  type ConnectionAccountApiPolicy,
  type ConnectionAccountPolicy,
  type CustomAgentConfig,
} from '../config/types.ts';
import type { IdentityStore } from '../identity/types.ts';
import { markConnectionAccountReady } from './connection-credential.ts';
import { checkMcpListing, withListing } from './mcp-listing.ts';
import { askAgainOnPage, setupRequestedTools } from './tools-not-found.ts';
import type { TypedKeyCheck, TypedKeySave } from './typed-key.ts';
import type { UsageStore } from '../usage/types.ts';
import { MANAGED_CONNECTOR_CATALOG, type ManagedConnectorCatalog } from '../connections/catalog/index.ts';
import {
  apiCheckRequest,
  checkConnection,
  checkReplacementKey,
  checkSendsNothing,
  connectionUrlPrefixes,
  keyInPath,
  pathInsideConnection,
  type ApiConnectionCheck,
  type ApiConnectionScope,
  type ConnectionCheckOptions,
} from '../connections/connection-check.ts';
import {
  apiAnswerReason,
  mcpFailureReason,
  mcpListingUncheckedReason,
  retryWait,
  signInLastsText,
  type ConnectionReason,
  type ConnectionReasonCode,
} from '../connections/connection-reason.ts';
import {
  ManagedConnectionLaneExistsError,
  cancelManagedAuthorizationFlow,
  pollManagedAuthorizationFlow,
  startManagedAuthorizationFlow,
  type ManagedAuthorizationFlowDependencies,
} from '../connections/managed-authorization-flow.ts';
import { ManagedAuthorizationError } from '../connections/managed-authorization.ts';
import { ManagedSignInOtherKindError } from '../connections/sign-in-mix.ts';
import { mcpOAuthLifecycleDependencies } from '../connections/mcp-oauth-lifecycle.ts';
import { ManagedProviderRequestError } from '../connections/managed-errors.ts';
import {
  managedProviderAvailability,
  type ManagedConnectionProviderRegistry,
} from '../connections/managed.ts';
import { resolveManagedAuthorizationProviderContext } from '../connections/managed-provider-context.ts';
import { reviewedToolProblem } from '../connections/tool-states.ts';
import {
  basicFieldsProblem,
  composeBasicCredential,
  isHeaderPart,
  keyFieldsOf,
  keyPartsOf,
  keyQueryParamOf,
  keySendingOf,
  type KeyField,
  type KeyPolicy,
  type TypedKey,
} from '../connections/key-sending.ts';
import { keyPartsLayout } from '../connections/key-parts.ts';
import { KeyNoLongerTakenError } from '../connections/errors.ts';
import { projectEffectiveMcpConnections } from '../connections/runtime.ts';
import {
  ConnectionAccountService,
  ManagedConnectionConflictError,
  ManagedConnectionProviderUnavailableError,
  ManagedResourceSelectionError,
  attentionNow,
  markCancelledMcpOAuthAccount,
  markConnectionAccountNeedsAttention,
} from '../connections/store.ts';
import { signInGroupKey } from '../config/sign-in-group.ts';
import {
  agentAvatarInstallation,
  agentAvatarUrlForPresentation,
  sameOriginAgentAvatarUrl,
} from '../slack/agent-presence/avatar-assets.ts';
import { resolveSlackInstallationExecutionContext } from '../slack/installation-execution.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { slackPresentationStatePort } from '../slack/presentation-state-port.ts';
import {
  connectionSetupBindingHolds,
  findSetupConnection,
  mcpCredentialField,
  setupConnectionTarget,
  type AgentConnectionEntry,
} from './agent-connections.ts';
import {
  completeAgentWelcomeDelivery,
  completeSettledAgentWelcomeHandoff,
  completeManagementSetupReceipt,
  deliverManagementReceiptToSlack,
  drainManagementReceiptOutbox,
  failAgentWelcomeDelivery,
  type SetupWakeRequest,
} from './receipts.ts';
import { setupWakeAgent, setupWakeNote, type SavedKeyCheck, type SetupWakeCompletion } from './setup-wake.ts';
import type { ManagementStore } from './store.ts';
import {
  ManagementError,
  type ManagementSetupCompletionAuthority,
  type ManagementSetupRecord,
  type ManagementSetupWake,
} from './types.ts';
import { emitManagementMetric } from './telemetry.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import {
  type ConnectorLandingPageInput,
  renderManagedConnectionDeparturePage,
  renderCatalogConnectionAccessReviewPage,
  renderConnectionCancelledPage,
  renderCatalogConnectionSetupPage,
  renderManagedConnectionSetupPage,
  renderManagedConnectionSuccessPage,
  renderManagedConnectionUnavailablePage,
  renderManagedConnectionWaitingPage,
  renderSetupClaimPage,
  renderSetupDeparturePage,
  renderSetupPanelPage,
} from './connector-landing-page.ts';

const CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SETUP_ID_PATTERN = /^setup_[A-Za-z0-9_-]{1,128}$/;
const MAX_FORM_BYTES = 16 * 1024;
const SESSION_COOKIE = '__Secure-chickpea-setup';

export interface ManagementSetupRoutesOptions {
  management?: ManagementStore;
  config?: ConfigStore;
  settings?: SettingsStore;
  identity?: Pick<
    IdentityStore,
    'getUser' | 'listExternalIdentities' | 'getOrganization' | 'getAuthControl' | 'getMembership' |
      'getMembershipAccessOverlay'
  >;
  usage?: UsageStore;
  platformEnv?: PlatformEnv;
  productTelemetry?: ((c: Context) => ProductTelemetryCapture) | undefined;
  now?: () => number;
  randomCapability?: () => string;
  /** In-process dispatch through the same authenticated routes as the Admin card. */
  admin?: Pick<Hono, 'request'>;
  validateProviderKey?: typeof validateProviderApiKey;
  deliverReceipt?: typeof deliverManagementReceiptToSlack;
  /**
   * Wakes the Agent that asked for a finished setup (admitSetupWake, which
   * the app passes). Without it every finished setup posts its notice.
   */
  wakeAgent?: (request: SetupWakeRequest, platformEnv?: PlatformEnv) => Promise<'queued' | 'refused'>;
  managedConnectionProviders?: ManagedConnectionProviderRegistry;
  managedConnectorCatalog?: ManagedConnectorCatalog;
  /** Test seams for native connector setup without live provider traffic. */
  startMcpOAuth?: typeof startMcpOAuthAuthorization;
  completeMcpOAuth?: typeof completeMcpOAuthAuthorization;
  resolveMcpOAuthToken?: typeof resolveMcpOAuthAccessToken;
  discoverMcp?: typeof discoverMcpTools;
  identifyMcp?: typeof discoverMcpConnectionIdentity;
  /** Test seam; production checks a key on the running target with the default timeout. */
  connectionCheck?: ConnectionCheckOptions;
  /** Test seam; production asks a custom API's token endpoint with the platform fetch. */
  tokenFetch?: typeof fetch;
  /** Test seam; production resolves the current Better Auth browser session. */
  authenticatePrincipal?: (request: Request) => Promise<AuthPrincipal | undefined>;
  /** Test seam; production reads Better Auth's MCP clients to name the app a link came from. */
  mcpOAuthClients?: () => Promise<BetterAuthMcpOAuthClients | undefined>;
}

export function createManagementSetupRoutes(
  options: ManagementSetupRoutesOptions = {},
): Hono {
  const app = new Hono();
  const now = options.now ?? Date.now;

  // Setup links return through the one callback Admin uses. This router is
  // mounted before Admin, so inspect the stored state without consuming it
  // and handle only management continuations. Admin's handler checks no
  // setup cookie, so only an attempt that registered this callback and names
  // no setup goes on to it.
  app.get('/oauth/callback', async (c, next) => {
    const continuation = await setupOAuthContinuation(c, options);
    if (!continuation) {
      const setupId = await endedSetupThisBrowserHolds(c, options);
      return setupId ? oauthReturnEndedPage(c, setupId) : next();
    }
    const setupId = continuation.setupOperationId;
    const registeredHere = new URL(continuation.callbackUrl).pathname === '/oauth/callback';
    if (!setupId && registeredHere) return next();
    setupResponseHeaders(c);
    if (!setupId || !registeredHere || !SETUP_ID_PATTERN.test(setupId)) return genericDenied(c);
    return completeManagementMcpOAuthCallback(c, setupId, options, now());
  });

  // A custom API's sign-in returns to the fixed callback the person registered with their app (U8 C3). Only its
  // state is handled here, under the setup that started it; Google's and Slack's go on to Admin's handler.
  app.get('/oauth/api/callback', async (c, next) => {
    const { customApiOAuthStateAccount } = await import('../config/api-oauth-custom.ts');
    if (customApiOAuthStateAccount(c.req.query('state') ?? '') === undefined) return next();
    setupResponseHeaders(c);
    return completeAuthorizationCodeCallback(c, options, now());
  });

  app.use('/setup/*', async (c, next) => {
    setupResponseHeaders(c);
    await next();
  });
  app.use('/setup/*', actualBodyLimit({
    maxSize: MAX_FORM_BYTES,
    onError: (c) => c.json({ error: 'request_too_large' }, 413),
  }));

  app.get('/setup/:setupOperationId', async (c) => {
    const dependencies = setupDependencies(c, options);
    const setupId = setupIdFromContext(c);
    if (!setupId) return unavailablePage(c);
    const setup = await dependencies.management.getSetup(setupId, now());
    const principal = await authenticateSetupPrincipal(c, options);
    const session = setupSession(c, setupId);

    // Where Cancel on an app's link ends once it is cancelled: only for the person it was made for.
    if (setup?.status === 'revoked' && setup.origin.kind === 'mcp' && c.req.query('cancelled') === '1' &&
        principalMatchesSetup(principal, setup)) {
      const page = await cancelledPageInput(c, setup, dependencies);
      if (page) return c.html(renderConnectionCancelledPage({ ...page, ...await setupReturnApp(setup, dependencies, options) }));
    }

    if (setup?.action === 'managed_connection') {
      if (setup.status === 'revoked' || setup.status === 'expired') {
        return managedUnavailablePage(c, setup);
      }
      const authorized = await principalCanEditManagedSetup(
        principal,
        setup,
        dependencies.config,
      );
      if (setup.status === 'completed') {
        if (!authorized) return managedUnavailablePage(c, setup);
        const page = await managedConnectionPageInput(c, setup, dependencies, options);
        return page
          ? c.html(c.req.query('poll') === '1' && session && CAPABILITY_PATTERN.test(session)
              ? renderManagedConnectionWaitingPage(page)
              : renderManagedConnectionSuccessPage({
                  ...page,
                  continuing: await wakeQueued(setup, dependencies.management),
                  ...await setupReturnApp(setup, dependencies, options),
                }))
          : managedUnavailablePage(c, setup);
      }
      if (principal && !authorized) return managedUnavailablePage(c, setup);
      if (!principal || !session || !managedSetupSessionMatches(setup, session)) {
        return c.html(renderSetupClaimPage({ setupId, reusable: true }));
      }
      if (setup.status !== 'pending') return managedUnavailablePage(c, setup);
      // The waiting page offers nothing to reuse, so it skips the page listings.
      const polling = c.req.query('poll') === '1';
      const page = await managedConnectionPageInput(c, setup, dependencies, options, polling ? undefined : principal);
      if (!page) return managedUnavailablePage(c, setup);
      return c.html(polling
        ? renderManagedConnectionWaitingPage(page)
        : renderManagedConnectionSetupPage(page));
    }

    if (setup?.action === 'catalog_connection') {
      const authorized = await principalCanEditCatalogSetup(
        principal,
        setup,
        dependencies.config,
      );
      if (setup.status === 'completed') {
        if (!authorized) return unavailablePage(c);
        const page = await catalogConnectionPageInput(c, setup, dependencies);
        return page
          ? c.html(renderManagedConnectionSuccessPage({
              ...page,
              continuing: await wakeQueued(setup, dependencies.management),
              ...await setupReturnApp(setup, dependencies, options),
            }))
          : unavailablePage(c);
      }
      if (principal && !authorized) return unavailablePage(c);
      const browserMatches = Boolean(
        principal && session && sessionMatches(setup, session),
      );
      if (!principal || !session || !browserMatches) {
        return c.html(renderSetupClaimPage({ setupId, reusable: false }));
      }
      if (!['claimed', 'failed', 'authorizing'].includes(setup.status)) {
        return terminalPage(c, setup, dependencies);
      }
      if (setup.status === 'failed' && setup.failureCode === 'target_changed') return staleLinkPage(c, setup, 410);
      // Cancel on an app's link whose sign-in was already being finished: the link stays as it was.
      if (setup.origin.kind === 'mcp' && setup.status === 'authorizing' && c.req.query('cancelled') === '1') {
        const page = await catalogConnectionPageInput(c, setup, dependencies);
        return page
          ? c.html(renderConnectionCancelledPage({ ...page, ...await setupReturnApp(setup, dependencies, options) }))
          : unavailablePage(c);
      }
      const page = await catalogConnectionPageInput(c, setup, dependencies, principal);
      return page
        ? c.html(page.accessReview
            ? renderCatalogConnectionAccessReviewPage(page)
            : renderCatalogConnectionSetupPage({
                ...page,
                ...(setup.status === 'failed'
                  ? { failureMessage: 'Connection setup did not complete. Try again.' }
                  : {}),
              }))
        : unavailablePage(c);
    }

    const browserMatches = setup && principal && session
      ? principalMatchesSetup(principal, setup) && sessionMatches(setup, session)
      : false;
    if (setup?.status === 'completed' && principalMatchesSetup(principal, setup)) {
      return terminalPage(c, setup, dependencies);
    }
    if (setup && principal && !principalMatchesSetup(principal, setup)) {
      return unavailablePage(c);
    }
    if (!setup || !principal || !session || !browserMatches) {
      return c.html(renderSetupClaimPage({ setupId, reusable: false }));
    }
    if (!['claimed', 'failed', 'authorizing'].includes(setup.status)) {
      return terminalPage(c, setup, dependencies);
    }
    if (setup.status === 'failed' && setup.failureCode === 'target_changed') return staleLinkPage(c, setup, 410);
    if (KEY_FORM_ACTIONS.has(setup.action) && await setupTargetChanged(setup, dependencies)) {
      return staleLinkPage(c, setup, 410);
    }
    return c.html(await renderSetupSummary(setup, dependencies, {
      destination: await setupDestination(setup, dependencies),
      kept: await workingKeyKept(setup, dependencies),
      pending: await savedKeyNotInUse(setup, dependencies),
      oauthApp: await setupOAuthApp(c, setup, dependencies),
      clientCredentials: await setupClientCredentialsPage(setup, dependencies),
      authorizationCode: await setupAuthorizationCodePage(c, setup, dependencies),
    }));
  });

  app.post('/setup/:setupOperationId/exchange', async (c) => {
    const dependencies = setupDependencies(c, options);
    const setupId = setupIdFromContext(c);
    if (!setupId || !sameOriginMutation(c)) return genericDenied(c);
    const setup = await dependencies.management.getSetup(setupId, now());
    const principal = await authenticateSetupPrincipal(c, options);
    if (!principal) return authenticationRequired(c);
    if (!setup) return genericDenied(c);
    const body = await readJsonBody(c);
    const capability = isRecord(body) && typeof body.capability === 'string'
      ? body.capability
      : '';
    if (!CAPABILITY_PATTERN.test(capability)) return genericDenied(c);

    let rawSession = capability;
    try {
      if (setup.action === 'managed_connection') {
        if (setup.status !== 'pending' || !setup.tokenDigest ||
            setup.tokenDigest !== digest(capability) ||
            principal.organizationId !== setup.organizationId ||
            !connectorLinkIsFor(principal, setup)) {
          throw new AuthorizationError();
        }
        requireAgentEdit(principal, await currentManagedAgent(setup, dependencies.config));
      } else {
        if (setup.action === 'catalog_connection') {
          if (principal.organizationId !== setup.organizationId ||
              !connectorLinkIsFor(principal, setup)) {
            throw new AuthorizationError();
          }
          requireAgentEdit(principal, await currentCatalogAgent(setup, dependencies.config));
        } else {
          if (!principalMatchesSetup(principal, setup)) return genericDenied(c);
          await requireCurrentLegacySetupAuthority(principal, setup, dependencies);
        }
        rawSession = (options.randomCapability ?? randomCapability)();
        if (!CAPABILITY_PATTERN.test(rawSession)) return genericDenied(c);
        await dependencies.management.exchangeSetup({
          setupOperationId: setupId,
          tokenDigest: digest(capability),
          browserSessionDigest: digest(rawSession),
          at: now(),
        });
      }
      emitManagementMetric('setup.lifecycle', {
        action: 'exchange',
        outcome: 'success',
      });
    } catch {
      emitManagementMetric('setup.lifecycle', {
        action: 'exchange',
        outcome: 'denied',
      });
      return genericDenied(c);
    }
    const cookieMaxAge = Math.max(1, Math.ceil((setup.expiresAt - now()) / 1_000));
    c.header('Set-Cookie', setupCookie(setupId, rawSession, cookieMaxAge));
    return c.json({ ok: true });
  });

  app.post('/setup/:setupOperationId/complete', async (c) => {
    const dependencies = setupDependencies(c, options);
    const setupId = setupIdFromContext(c);
    if (!setupId || !sameOriginFormMutation(c)) return genericDenied(c);
    const principal = await authenticateSetupPrincipal(c, options);
    if (!principal) return authenticationRequired(c);
    const setup = await requireBrowserSetup(
      c, dependencies, setupId, principal, now(),
    );
    if (!setup) return genericDenied(c);
    const fields = await readFormFields(c);
    if (!fields) return formFailure(c, setup, dependencies);
    try {
      if (setup.action === 'catalog_connection') {
        if (principal.organizationId !== setup.organizationId) throw new AuthorizationError();
        requireAgentEdit(principal, await currentCatalogAgent(setup, dependencies.config));
      } else if (isLegacySetupAction(setup.action)) {
        await requireCurrentLegacySetupAuthority(principal, setup, dependencies);
      }
      await dependencies.management.authorizeSetup({
        setupOperationId: setupId,
        browserSessionDigest: digest(setupSession(c, setupId)!),
        at: now(),
      });
      const result = await completeFormAction(setup, fields, dependencies, options, now());
      if (setup.action === 'provider_credential' && setup.target.provider === 'openai' && options.admin) {
        await selectKeyAfterSetup(c, dependencies, options.admin);
      }
      await finishSetup(c, setup, result, dependencies, options, now());
      clearSetupCookie(c, setupId);
      return c.redirect(`/setup/${encodeURIComponent(setupId)}${result.check && result.check !== 'ok' ? '?check=unchecked' : ''}`, 303);
    } catch (error) {
      if (error instanceof AuthorizationError) return genericDenied(c);
      const code = safeFailureCode(error);
      await markSetupFailure(setup, c, dependencies.management, code, now());
      if (error instanceof SetupKeyPendingError) await wakeOnPendingKey(setup, error, dependencies, options).catch(() => undefined);
      if (code === 'target_changed') return staleLinkPage(c, setup, 422);
      return formFailure(
        c, setup, dependencies,
        error instanceof SetupCheckFailedError || error instanceof SetupFieldsError ||
          error instanceof SetupOAuthClientRejectedError ? error.message : undefined,
      );
    }
  });

  app.post('/setup/:setupOperationId/mcp/access', async (c) => {
    const dependencies = setupDependencies(c, options);
    const setupId = setupIdFromContext(c);
    if (!setupId || !sameOriginFormMutation(c)) return genericDenied(c);
    const principal = await authenticateSetupPrincipal(c, options);
    if (!principal) return authenticationRequired(c);
    const setup = await requireBrowserSetup(
      c, dependencies, setupId, principal, now(),
    );
    if (!setup || setup.action !== 'catalog_connection' || setup.status !== 'authorizing') {
      return genericDenied(c);
    }
    const fields = await readFormFields(c);
    if (!fields) return genericDenied(c);
    try {
      requireAgentEdit(principal, await currentCatalogAgent(setup, dependencies.config));
      const { account, binding } = await currentCatalogReviewAccount(
        setup, principal, dependencies,
      );
      if (account.policy.kind !== 'mcp') throw new AuthorizationError();
      const metaAds = isMetaAdsMcpConnection(account.policy);
      const discovered = new Set(account.policy.kind === 'mcp'
        ? (metaAds ? metaAdsOfferedTools(account.policy.discoveredTools) : account.policy.discoveredTools).map(({ name }) => name)
        : []);
      const requestedTools = Object.entries(fields)
        .filter(([key, value]) => key.startsWith('tool:') && value === 'on')
        .map(([key]) => key.slice('tool:'.length));
      if (requestedTools.length === 0 || requestedTools.some((tool) => !discovered.has(tool))) {
        throw metaAds
          ? new MetaAdsAccessPolicyError('Choose at least one tool that can be limited to the approved ad accounts.')
          : new BugsnagAccessPolicyError('Choose at least one available tool.');
      }
      if (metaAds && (account.policy.authMode !== 'oauth' ||
          account.policy.oauthScope !== META_ADS_OAUTH_MANAGEMENT_SCOPE) &&
          requestedTools.some((tool) => metaAdsToolEffect(tool) === 'write')) {
        throw new MetaAdsAccessPolicyError(
          'Reconnect with Reporting and editing access before selecting tools that may change ads.',
        );
      }
      const approvedAccountIds = metaAds ? normalizeMetaAdsAccountIds(
        (fields.adAccountIds ?? '')
          .split(/[\s,]+/)
          .map((value) => value.trim())
          .filter(Boolean),
      ) : [];
      const compiled = metaAds ? compileMetaAdsToolAccess({
        discoveredTools: account.policy.kind === 'mcp' ? account.policy.discoveredTools : [],
        requestedTools,
        approvedAccountIds,
      }) : compileBugsnagToolAccess({ discoveredTools: account.policy.discoveredTools, requestedTools });
      const updated = await dependencies.config.putConnectionAccount({
        ...account,
        policy: {
          ...account.policy,
          allowedTools: compiled.allowedTools,
          toolPolicies: compiled.toolPolicies,
        },
      }, account.revision);
      dependencies.productTelemetry?.capture({
        event: 'connection_ready',
        workspaceId: updated.workspaceId,
        agentId: binding.agentId,
        connectionKind: 'mcp',
        ownerKind: updated.ownerKind,
        surface: setup.origin.kind,
      });
      await finishSetup(c, setup, catalogSetupResult(updated, principal, setup),
        dependencies, options, now());
      clearSetupCookie(c, setupId);
      return c.redirect(`/setup/${encodeURIComponent(setupId)}`, 303);
    } catch (error) {
      if (error instanceof AuthorizationError) return genericDenied(c);
      const page = await catalogConnectionPageInput(
        c, setup, dependencies, principal,
        error instanceof MetaAdsAccessPolicyError || error instanceof BugsnagAccessPolicyError
          ? error.message
          : 'Tool access could not be saved. Reload this page and try again.',
      );
      return page
        ? c.html(renderCatalogConnectionAccessReviewPage(page), 422)
        : genericDenied(c);
    }
  });

  app.post('/setup/:setupOperationId/authorize', async (c) => {
    const dependencies = setupDependencies(c, options);
    const setupId = setupIdFromContext(c);
    if (!setupId || !sameOriginFormMutation(c)) return genericDenied(c);
    const principal = await authenticateSetupPrincipal(c, options);
    if (!principal) return authenticationRequired(c);
    const setup = await requireBrowserSetup(
      c, dependencies, setupId, principal, now(),
    );
    if (!setup) return genericDenied(c);
    const fields = await readFormFields(c);
    if (!fields) return formFailure(c, setup, dependencies);

    let activeSetup = setup;
    try {
      if (setup.action === 'managed_connection') {
        const agent = await currentManagedAgent(setup, dependencies.config);
        requireAgentEdit(principal, agent);
        if (setup.status === 'completed') {
          if (authorizationJsonRequest(c)) {
            return c.json({
              error: 'managed_authorization_superseded',
              message: `${setup.target.targetLabel} is already connected to ${agent.name}.`,
            }, 409);
          }
          return c.redirect(`/setup/${encodeURIComponent(setupId)}`, 303);
        }
        if (setup.status !== 'pending') return genericDenied(c);
        const upgrade = fields.upgradeToWrite === '1';
        if (upgrade && (!setup.target.replacement || !setup.target.connectionId || fields.access !== 'read')) {
          throw new ManagedAuthorizationError('invalid');
        }
        const selection = managedSetupSelection(setup, upgrade ? { ...fields, access: 'write' } : fields, dependencies.catalog);
        const workspaceId = await setupWorkspaceId(setup, dependencies.identity);
        if (!workspaceId || !selection) {
          throw new ManagedAuthorizationError('invalid');
        }
        if (setup.target.replacement && setup.target.connectionId) {
          // Only the separate, opt-in upgrade may widen the provider sign-in.
          const reconnecting = await reconnectAccount(setup, dependencies);
          if (!reconnecting || selection.ownerKind !== reconnecting.ownerKind ||
              fields.access !== managedAccountAccessLane(
                reconnecting,
                setup.target.provider,
                dependencies.catalog,
              )) {
            throw new ManagedAuthorizationError('invalid');
          }
        }
        if (fields.reuseSignInId) {
          if (setup.target.replacement) throw new ManagedAuthorizationError('invalid');
          return await reuseSetupSignIn(c, setup, agent, principal, selection, fields, dependencies, options);
        }
        const browserSession = setupSession(c, setupId);
        if (!browserSession) throw new ManagedAuthorizationError('invalid');
        const browserSecret = sha256HexNode(browserSession);
        const started = await startManagedAuthorizationFlow(
          await managedFlowDependencies(dependencies, options, setup),
          {
            principal,
            agent,
            workspaceId,
            ownerKind: selection.ownerKind,
            toolkit: setup.target.provider,
            access: selection.accessLane,
            capabilities: selection.scopes,
            existingBrowserSecret: browserSecret,
            ...(setup.target.replacement && setup.target.connectionId
              ? { connectionAccountId: setup.target.connectionId }
              : {}),
            ...(fields.differentAccount === '1' ? { differentAccount: true } : {}),
            attemptScopeId: setupId,
            returnUrl: `${requestOrigin(c)}/setup/${encodeURIComponent(setupId)}?poll=1`,
            randomSecret: () => browserSecret,
          },
        );
        const authorizationUrl = managedAuthorizationUrl(started.authorizationUrl);
        if (authorizationJsonRequest(c)) return c.json({ authorizationUrl });
        const page = await managedConnectionPageInput(c, setup, dependencies, options);
        return page
          ? c.html(renderManagedConnectionDeparturePage(page, authorizationUrl))
          : managedUnavailablePage(c, setup);
      }

      if (setup.action === 'catalog_connection') {
        requireAgentEdit(principal, await currentCatalogAgent(setup, dependencies.config));
        const requestedOwnerKind = fields.ownerKind?.trim();
        if (requestedOwnerKind === 'member' || requestedOwnerKind === 'team') {
          requireCatalogOwnerLanePermission(principal, requestedOwnerKind);
        }
      } else if (isLegacySetupAction(setup.action)) {
        try {
          await requireCurrentLegacySetupAuthority(principal, setup, dependencies);
          if (setup.action === 'repository_access') {
            const github = await getGithubConnection(dependencies.settings, dependencies.platformEnv);
            if (github.mode !== 'app') requirePermission(principal, 'admin.configure');
          }
        } catch {
          return genericDenied(c);
        }
      }
      activeSetup = await dependencies.management.authorizeSetup({
        setupOperationId: setupId,
        browserSessionDigest: digest(setupSession(c, setupId)!),
        at: now(),
      });
      await assertExactTarget(activeSetup, dependencies);
      if (activeSetup.action === 'catalog_connection') {
        const started = await beginCatalogConnectionSetup(
          c,
          activeSetup,
          fields,
          principal,
          dependencies,
          options,
        );
        if (started.authorizationUrl) {
          if (authorizationJsonRequest(c)) {
            return c.json({ authorizationUrl: started.authorizationUrl });
          }
          return c.redirect(started.authorizationUrl, 303);
        }
        await finishSetup(c, activeSetup, started.result, dependencies, options, now());
        clearSetupCookie(c, setupId);
        if (authorizationJsonRequest(c)) return c.json({ completed: true });
        return c.redirect(`/setup/${encodeURIComponent(setupId)}`, 303);
      }
      if (activeSetup.action === 'api_oauth') {
        const clientId = requiredField(fields, 'clientId', 512);
        const clientSecret = requiredField(fields, 'clientSecret', 2_048);
        const { account } = await currentSetupConnection(activeSetup, dependencies);
        if (account.lifecycle === 'ready') throw new Error('target_changed');
        // Google's page writes a Google app: never over a custom sign-in's app and tokens, as a link made before
        // custom sign-ins had their own page would (U8-1 follow-up 1).
        if (account.policy.kind !== 'api' || account.policy.authMode !== 'oauth' || isCustomSignIn(account.policy)) {
          throw new Error('target_changed');
        }
        const ref = connectionAccountOAuthRef(account.id);
        await replaceApiOAuthClient(
          ref,
          { provider: 'google', clientId, clientSecret },
          dependencies.settings,
        );
        const started = await startApiOAuthAuthorization({
          ref,
          provider: 'google',
          callbackUrl: `${requestOrigin(c)}/setup/${encodeURIComponent(setupId)}/oauth/api/callback`,
          scopes: activeSetup.scopes,
          accountRevision: account.revision,
        }, apiOAuthDependencies(dependencies));
        return providerDeparture(c, activeSetup, started.authorizationUrl);
      }
      if (activeSetup.action === 'mcp_oauth') {
        const { agent, account } = await currentSetupConnection(activeSetup, dependencies);
        if (account.policy.kind !== 'mcp' || account.policy.authMode !== 'oauth') {
          throw new Error('target_changed');
        }
        if (configuredMcpOAuthClientDescriptor(account.policy.url)) {
          await markSetupFailure(
            activeSetup,
            c,
            dependencies.management,
            'catalog_setup_required',
            now(),
          );
          return c.html(renderSetupPanelPage({
            title: 'Connect Meta Ads from Admin',
            surface: 'setup-meta-ads-admin',
            content: `<h1>Use the Meta Ads connector setup</h1>
            <p>Meta Ads needs an ad account and tool access review before this Agent can use it.</p>
            <p><a href="/admin/agents/${encodeURIComponent(agent.id)}">Return to ${escapeHtml(agent.name)} in Admin</a> and add Meta Ads from the connection catalog.</p>`,
          }), 422);
        }
        const app = oauthAppFields(fields);
        if (app === 'invalid') {
          return c.html(await renderSetupSummary(activeSetup, dependencies, {
            oauthApp: await setupOAuthApp(c, activeSetup, dependencies, {
              ...(fields.issuer ? { issuer: fields.issuer } : {}),
              ...(fields.tokenHost ? { tokenEndpointHost: fields.tokenHost } : {}),
              ...(fields.clientId?.trim() ? { clientId: fields.clientId.trim() } : {}),
            }),
            failure: 'Enter the app\'s client ID exactly as the service shows it, and its client secret only if it has one.',
          }), 422);
        }
        // A step-up leaves the connection and its attempt as they are, so its sign-in stays in use until this one lands.
        // One whose connection stopped working since the link was made is no step-up any more: it needs a new link.
        if (stepUpAdds(account.policy.oauthScope, activeSetup).length > 0 && account.lifecycle !== 'ready') {
          throw new Error('target_changed');
        }
        const { identity: _identity, ...withoutIdentity } = account;
        const pending = keepsSignInUntilDone(activeSetup, account) ? account : await dependencies.config.putConnectionAccount({
          ...withoutIdentity,
          lifecycle: 'pending',
          policy: { ...account.policy, oauthAttemptId: randomUUID() },
        }, account.revision);
        const oauthAttemptId = pending.policy.kind === 'mcp' ? pending.policy.oauthAttemptId : undefined;
        let started: Awaited<ReturnType<typeof startMcpOAuthAuthorization>>;
        const scope = mcpSignInScope(account.policy.oauthScope, activeSetup);
        try {
          started = await (options.startMcpOAuth ?? startMcpOAuthAuthorization)({
            ref: connectionAccountOAuthRef(pending.id),
            serverUrl: account.policy.url,
            callbackUrl: oauthCallbackUrl(c),
            ...(scope ? { scope } : {}),
            returnAgentId: agent.id,
            accountRevision: pending.revision,
            ...(oauthAttemptId ? { oauthAttemptId } : {}),
            setupOperationId: setupId,
            authorizationAuthority: {
              organizationId: principal.organizationId,
              workspaceId: pending.workspaceId,
              membershipId: principal.membershipId,
              agentId: agent.id,
              ownerKind: pending.ownerKind,
            },
            ...(app ? { registeredClient: app } : {}),
          }, mcpOAuthDependencies(dependencies, true));
        } catch (error) {
          // Not a failure: the page asks for the person's app, at the server the sign-in found.
          if (error instanceof McpOAuthError && error.code === 'oauth_client_required' && error.clientRequirement) {
            return c.html(await renderSetupSummary(activeSetup, dependencies, {
              oauthApp: await setupOAuthApp(c, activeSetup, dependencies, {
                issuer: error.clientRequirement.issuer,
                requirement: error.clientRequirement.reason,
                ...(error.clientRequirement.tokenEndpointHost
                  ? { tokenEndpointHost: error.clientRequirement.tokenEndpointHost }
                  : {}),
                ...(app ? { clientId: app.clientId } : {}),
              }),
            }));
          }
          throw error;
        }
        return providerDeparture(c, activeSetup, started.authorizationUrl);
      }
      if (activeSetup.action === 'api_oauth_custom') {
        return await startAuthorizationCodeSignIn(c, activeSetup, fields, dependencies, now());
      }
      if (activeSetup.action === 'repository_access') {
        return beginRepositorySetup(c, activeSetup, fields, principal, dependencies);
      }
      throw new Error('wrong_action');
    } catch (error) {
      if (error instanceof AuthorizationError) return genericDenied(c);
      if (error instanceof ManagedSignInOtherKindError) {
        if (authorizationJsonRequest(c)) {
          return c.json({ error: 'managed_sign_in_other_kind', message: error.message }, 409);
        }
        const page = await managedConnectionPageInput(c, activeSetup, dependencies, options, principal);
        const signInNotice = {
          ownerKind: fields.ownerKind === 'team' ? 'team' as const : 'member' as const,
          message: error.message,
        };
        return page
          ? c.html(renderManagedConnectionSetupPage({ ...page, signInNotice }), 409)
          : managedUnavailablePage(c, activeSetup);
      }
      const code = safeFailureCode(error);
      await markSetupFailure(activeSetup, c, dependencies.management, code, now());
      if (activeSetup.action === 'managed_connection') {
        const message = managedStartFailureMessage(error);
        if (authorizationJsonRequest(c)) {
          return c.json({ error: code, message }, 422);
        }
        const page = await managedConnectionPageInput(c, activeSetup, dependencies, options, principal);
        return page
          ? c.html(renderManagedConnectionSetupPage({ ...page, failureMessage: message }), 422)
          : managedUnavailablePage(c, activeSetup);
      }
      if (activeSetup.action === 'catalog_connection' && code === 'target_changed') {
        return authorizationJsonRequest(c)
          ? c.json({ error: code, message: staleLinkText(activeSetup) }, 422)
          : staleLinkPage(c, activeSetup, 422);
      }
      if (activeSetup.action === 'catalog_connection') {
        const message = error instanceof McpOAuthError &&
            error.code === 'oauth_configuration_required'
          ? 'Meta Ads must be configured in Chickpea Admin before you can sign in.'
          : 'Chickpea could not prepare this connection. Check the details and try again.';
        if (authorizationJsonRequest(c)) {
          return c.json({ error: code, message }, 422);
        }
        const page = await catalogConnectionPageInput(c, activeSetup, dependencies);
        return page
          ? c.html(renderCatalogConnectionSetupPage({ ...page, failureMessage: message }), 422)
          : unavailablePage(c);
      }
      if (code === 'target_changed') return staleLinkPage(c, activeSetup, 422);
      return formFailure(c, activeSetup, dependencies, error instanceof SetupFieldsError ? error.message : undefined);
    }
  });

  app.post('/setup/:setupOperationId/managed/poll', async (c) => {
    const dependencies = setupDependencies(c, options);
    const setupId = setupIdFromContext(c);
    if (!setupId || !sameOriginMutation(c)) return genericDenied(c);
    const body = await readJsonBody(c);
    if (!isRecord(body) || Object.keys(body).length > 0) return genericDenied(c);
    const principal = await authenticateSetupPrincipal(c, options);
    if (!principal) return authenticationRequired(c);
    const setup = await requireBrowserSetup(
      c, dependencies, setupId, principal, now(),
    );
    if (!setup || setup.action !== 'managed_connection') return genericDenied(c);
    const workspaceId = await setupWorkspaceId(setup, dependencies.identity);
    if (!workspaceId) return genericDenied(c);

    try {
      const agent = await currentManagedAgent(setup, dependencies.config);
      requireAgentEdit(principal, agent);
      if (setup.status === 'completed') {
        const cleanup = await cancelManagedAuthorizationFlow(
          await managedFlowDependencies(dependencies, options, setup),
          {
            principal,
            browserSecret: sha256HexNode(setupSession(c, setupId)!),
            attemptScopeId: setupId,
          },
        );
        if (cleanup === 'discarded') {
          return c.json({
            error: 'managed_authorization_superseded',
            message: `Someone else already connected ${setup.target.targetLabel} to ${agent.name}. Your sign-in was discarded.`,
          }, 409);
        }
        return c.json({ status: 'connected' });
      }
      if (setup.status !== 'pending') return genericDenied(c);
      const result = await pollManagedAuthorizationFlow(
        await managedFlowDependencies(dependencies, options, setup),
        {
          principal,
          agent,
          workspaceId,
          browserSecret: sha256HexNode(setupSession(c, setupId)!),
          attemptScopeId: setupId,
          commit: async (account) => {
            try {
              await finishSetup(
                c,
                setup,
                {
                  connector: setup.target.targetLabel,
                  connectionAccountId: account.id,
                  completedByUserId: principal.userId,
                  completedByMembershipId: principal.membershipId,
                  ownerKind: account.ownerKind,
                  accessLane: account.policy.kind === 'managed' && account.policy.signIn
                    ? account.policy.signIn.accessLane
                    : managedAccountAccessLane(account, setup.target.provider, dependencies.catalog),
                },
                dependencies,
                options,
                now(),
              );
              return true;
            } catch (error) {
              if (error instanceof ManagementError && error.code === 'setup_unavailable') {
                return false;
              }
              throw error;
            }
          },
        },
      );
      if (result.status === 'pending') return c.json({ status: 'pending' }, 202);
      if (result.status === 'lost') {
        return c.json({
          error: 'managed_authorization_superseded',
          message: `Someone else already connected ${setup.target.targetLabel} to ${agent.name}. Your sign-in was discarded.`,
        }, 409);
      }
      if (result.status === 'refused') {
        await markSetupFailure(setup, c, dependencies.management, 'managed_sign_in_mix_refused', now());
        return c.json({ error: 'managed_sign_in_mix_refused', message: result.message }, 409);
      }
      if (result.status === 'terminal') {
        await markSetupFailure(
          setup,
          c,
          dependencies.management,
          `managed_authorization_${result.reason}`,
          now(),
        );
        return c.json({
          error: 'managed_authorization_terminal',
          message: 'This connection did not finish. Start over and try again.',
          reason: result.reason,
        }, 409);
      }
      return c.json({ status: 'connected' });
    } catch (error) {
      if (error instanceof AuthorizationError) {
        return c.json({
          error: 'managed_authorization_forbidden',
          message: 'You no longer have permission to connect this Agent.',
        }, 409);
      }
      if (error instanceof ManagedAuthorizationError && error.code === 'stale_provider') {
        return c.json({
          error: 'managed_authorization_stale_provider',
          message: 'The connector configuration changed. Ask the Agent for a new link.',
        }, 409);
      }
      if (error instanceof ManagedAuthorizationError) {
        if (error.code === 'expired') {
          return c.json({
            error: 'managed_authorization_expired',
            message: 'Provider sign-in expired. Start over and try again.',
          }, 409);
        }
        return c.json({
          error: 'managed_authorization_invalid',
          message: 'This sign-in did not finish. Start over and try again.',
        }, 409);
      }
      if (error instanceof ManagedConnectionProviderUnavailableError ||
          error instanceof ManagedProviderRequestError) {
        return c.json({
          error: 'managed_authorization_poll_unavailable',
          message: 'Managed sign-in could not be checked yet. Chickpea will keep trying.',
        }, 503);
      }
      return c.json({ error: 'managed_authorization_poll_unavailable' }, 503);
    }
  });

  app.post('/setup/:setupOperationId/cancel', async (c) => {
    const dependencies = setupDependencies(c, options);
    const setupId = setupIdFromContext(c);
    if (!setupId || !sameOriginFormMutation(c)) return genericDenied(c);
    const principal = await authenticateSetupPrincipal(c, options);
    if (!principal) return authenticationRequired(c);
    const setup = await requireBrowserSetup(
      c, dependencies, setupId, principal, now(),
    );
    if (!setup) return genericDenied(c);
    // Cancel on an app's link ends it, so the app reads it as cancelled; Start over keeps it.
    const ends = setup.origin.kind === 'mcp' && (await readFormFields(c))?.intent === 'cancel';
    if (setup.action !== 'managed_connection' && !(ends && setup.action === 'catalog_connection')) return genericDenied(c);
    try {
      if (setup.action === 'managed_connection') {
        requireAgentEdit(principal, await currentManagedAgent(setup, dependencies.config));
        await cancelManagedAuthorizationFlow(
          await managedFlowDependencies(dependencies, options, setup),
          {
            principal,
            browserSecret: sha256HexNode(setupSession(c, setupId)!),
            attemptScopeId: setupId,
          },
        );
      } else {
        requireAgentEdit(principal, await currentCatalogAgent(setup, dependencies.config));
      }
      if (!ends) return c.redirect(`/setup/${encodeURIComponent(setupId)}`, 303);
      // A link whose sign-in is already being finished, or is done, stays as it is.
      await dependencies.management.revokeSetup({
        setupOperationId: setupId,
        organizationId: setup.organizationId,
        actorUserId: principal.userId,
        at: now(),
      }).catch((error: unknown) => {
        if (!(error instanceof ManagementError)) throw error;
      });
      return c.redirect(`/setup/${encodeURIComponent(setupId)}?cancelled=1`, 303);
    } catch {
      return genericDenied(c);
    }
  });

  app.get('/setup/:setupOperationId/oauth/api/callback', async (c) => {
    const dependencies = setupDependencies(c, options);
    const setupId = setupIdFromContext(c);
    const principal = await authenticateSetupPrincipal(c, options);
    const setup = setupId && principal
      ? await requireBrowserSetup(c, dependencies, setupId, principal, now())
      : undefined;
    const state = c.req.query('state') ?? '';
    const code = c.req.query('code') ?? '';
    if (!setup || !principal || setup.action !== 'api_oauth' || !state || !code) {
      return genericDenied(c);
    }
    try {
      await requireCurrentLegacySetupAuthority(principal, setup, dependencies);
    } catch {
      return genericDenied(c);
    }
    try {
      await assertExactTarget(setup, dependencies);
      const completed = await completeApiOAuthAuthorization(
        { code, state },
        apiOAuthDependencies(dependencies),
      );
      if (!await apiOAuthClientBindingMatches(
        completed.ref,
        completed.clientBinding,
        dependencies.settings,
      )) throw new Error('target_changed');
      const entry = await currentSetupConnection(setup, dependencies);
      if (connectionAccountIdFromOAuthRef(completed.ref) !== entry.account.id ||
          completed.accountRevision !== entry.account.revision) {
        throw new Error('target_changed');
      }
      const accountName = completed.identity?.accountName;
      const ready = await markConnectionAccountReady(
        dependencies,
        entry,
        accountName ? { identity: { accountName } } : {},
        setup.origin.kind,
      );
      if (!await apiOAuthClientBindingMatches(
        completed.ref,
        completed.clientBinding,
        dependencies.settings,
      )) {
        await markConnectionAccountNeedsAttention(dependencies.config, ready, attentionNow('sign_in_failed'));
        throw new Error('target_changed');
      }
      await finishSetup(
        c,
        setup,
        {
          connector: setup.target.targetLabel,
          ...(accountName ? { accountLabel: accountName } : {}),
        },
        dependencies,
        options,
        now(),
      );
      clearSetupCookie(c, setupId!);
      return c.redirect(`/setup/${encodeURIComponent(setupId!)}`, 303);
    } catch (error) {
      await markSetupFailure(setup, c, dependencies.management, safeFailureCode(error), now());
      return c.redirect(`/setup/${encodeURIComponent(setupId!)}?status=failed`, 303);
    }
  });

  // Serves attempts started before setup links returned through
  // /oauth/callback. A state completes only at the callback its attempt
  // registered, so a newer setup's state or an Admin state is refused here.
  app.get('/setup/:setupOperationId/oauth/mcp/callback', async (c) => {
    const setupId = setupIdFromContext(c);
    if (!setupId) return genericDenied(c);
    const continuation = await setupOAuthContinuation(c, options);
    if (continuation &&
        new URL(continuation.callbackUrl).pathname !== `/setup/${setupId}/oauth/mcp/callback`) {
      return genericDenied(c);
    }
    return completeManagementMcpOAuthCallback(c, setupId, options, now());
  });

  app.get('/setup/:setupOperationId/github/callback', async (c) => {
    const dependencies = setupDependencies(c, options);
    const setupId = setupIdFromContext(c);
    const principal = await authenticateSetupPrincipal(c, options);
    const setup = setupId && principal
      ? await requireBrowserSetup(c, dependencies, setupId, principal, now())
      : undefined;
    const code = c.req.query('code') ?? '';
    const state = c.req.query('state') ?? '';
    if (!setup || !principal || setup.action !== 'repository_access' || !code || !state) {
      return genericDenied(c);
    }
    // The host owns the platform GitHub App; no installation stores its own.
    if (deploymentServesManyInstallations(dependencies.platformEnv)) return genericDenied(c);
    try {
      await requireCurrentLegacySetupAuthority(principal, setup, dependencies);
      requirePermission(principal, 'admin.configure');
    } catch {
      return genericDenied(c);
    }
    try {
      const stateKey = githubSetupStateKey(setup.setupOperationId);
      const expected = await dependencies.settings.getSetting(stateKey);
      if (!expected || expected !== digest(state)) throw new Error('invalid_state');
      await dependencies.settings.deleteSetting(stateKey);
      await assertExactTarget(setup, dependencies);
      const conversion = await exchangeGithubAppManifest(code);
      await dependencies.settings.applySettingsPatch({
        set: [
          { key: GITHUB_SETTING_KEYS.appId, value: String(conversion.id) },
          { key: GITHUB_SETTING_KEYS.appSlug, value: conversion.slug },
          { key: GITHUB_SETTING_KEYS.privateKey, value: normalizePrivateKeyPem(conversion.privateKeyPem) },
          ...(conversion.webhookSecret
            ? [{ key: GITHUB_SETTING_KEYS.webhookSecret, value: conversion.webhookSecret }]
            : []),
        ],
        ...(conversion.webhookSecret ? {} : { delete: [GITHUB_SETTING_KEYS.webhookSecret] }),
      });
      return c.redirect(
        `https://github.com/apps/${encodeURIComponent(conversion.slug)}/installations/new`,
        302,
      );
    } catch (error) {
      await markSetupFailure(setup, c, dependencies.management, safeFailureCode(error), now());
      return c.redirect(`/setup/${encodeURIComponent(setupId!)}?status=failed`, 303);
    }
  });

  app.get('/setup/:setupOperationId/repository/finish', async (c) => {
    const dependencies = setupDependencies(c, options);
    const setupId = setupIdFromContext(c);
    const principal = await authenticateSetupPrincipal(c, options);
    const setup = setupId && principal
      ? await requireBrowserSetup(c, dependencies, setupId, principal, now())
      : undefined;
    if (!setup || !principal || setup.action !== 'repository_access') return genericDenied(c);
    try {
      await requireCurrentLegacySetupAuthority(principal, setup, dependencies);
    } catch {
      return genericDenied(c);
    }
    try {
      await assertExactTarget(setup, dependencies);
      const agent = await dependencies.config.getAgent(setup.target.agentId!);
      const repositoryIndex = agent.repositories.findIndex(({ id }) => id === setup.target.repositoryId);
      if (repositoryIndex < 0) throw new Error('target_changed');
      const repository = agent.repositories[repositoryIndex]!;
      const github = await getGithubConnection(dependencies.settings, dependencies.platformEnv);
      if (github.mode !== 'app') throw new Error('github_not_connected');
      // Serving many installations, only the installation's own binding for the repository's owner resolves.
      const installation = await getRepositoryInstallation(github, repository.fullName);
      if (!installation) throw new Error('repository_unavailable');
      const repositories = agent.repositories.slice();
      repositories[repositoryIndex] = {
        ...repository,
        installationId: installation.id,
        accountLogin: installation.accountLogin,
        enabled: true,
      };
      await dependencies.config.updateAgent(agent.id, { repositories }, agent.revision);
      await finishSetup(
        c,
        setup,
        { connector: 'GitHub', accountLabel: installation.accountLogin },
        dependencies,
        options,
        now(),
      );
      clearSetupCookie(c, setupId!);
      return c.redirect(`/setup/${encodeURIComponent(setupId!)}`, 303);
    } catch (error) {
      await markSetupFailure(setup, c, dependencies.management, safeFailureCode(error), now());
      return c.redirect(`/setup/${encodeURIComponent(setupId!)}?status=failed`, 303);
    }
  });

  return app;
}

/** Where a live provider state returns; undefined when no attempt holds it. */
async function setupOAuthContinuation(
  c: Context,
  options: ManagementSetupRoutesOptions,
): Promise<{ callbackUrl: string; setupOperationId?: string } | undefined> {
  const state = c.req.query('state');
  if (!state || state.length > 2_048) return undefined;
  try {
    // The same clock as the start and completion that write and consume it.
    return await readMcpOAuthSetupContinuation(state, mcpOAuthDependencies(setupDependencies(c, options)));
  } catch (error) {
    // Only a state no live attempt holds goes on. A failed read must not
    // pass a setup's state to Admin's handler, which checks no setup cookie.
    if (error instanceof McpOAuthError) return undefined;
    throw error;
  }
}

/**
 * The setup a browser's unusable state was started for, when the browser
 * sends that setup's own session cookie. Only then does the ended page link
 * back to it: the state is anyone's to write, so without the cookie the page
 * must not show whether a setup exists. Reads only.
 */
async function endedSetupThisBrowserHolds(
  c: Context,
  options: ManagementSetupRoutesOptions,
): Promise<string | undefined> {
  const state = c.req.query('state');
  if (!oauthReturnWantsPage(c) || !state || state.length > 2_048) return undefined;
  const dependencies = setupDependencies(c, options);
  let setupId: string | undefined;
  try {
    setupId = await readMcpOAuthAttemptSetupId(state, dependencies);
  } catch (error) {
    if (error instanceof McpOAuthError) return undefined;
    throw error;
  }
  if (!setupId || !SETUP_ID_PATTERN.test(setupId)) return undefined;
  const session = setupSession(c, setupId);
  if (!session) return undefined;
  const setup = await dependencies.management.getSetup(setupId);
  return setup && sessionMatches(setup, session) ? setupId : undefined;
}

/** A browser navigating to an OAuth return gets a page; other clients keep the JSON error. */
export function oauthReturnWantsPage(c: Context): boolean {
  return (c.req.header('accept') ?? '').toLowerCase().includes('text/html');
}

/**
 * For an OAuth return whose state can no longer finish: it expired, was
 * already used, or no attempt holds it. Names nothing from the request; links
 * to a setup only when the caller proved this browser holds it.
 */
export function oauthReturnEndedPage(c: Context, setupId?: string): Response {
  setupResponseHeaders(c);
  const next = setupId
    ? `<p><a href="/setup/${encodeURIComponent(setupId)}">Go back to the setup page</a> to sign in again.</p>`
    : '<p>Go back to where you started this connection, or to <a href="/admin">Chickpea Admin</a>, to check it or start it again.</p>';
  return c.html(renderSetupPanelPage({
    title: 'Sign-in ended',
    surface: 'oauth-return-ended',
    content: `<h1>This sign-in has ended</h1><p>It expired, or it was already used, maybe in another tab.</p>${next}`,
  }), 400);
}

async function completeManagementMcpOAuthCallback(
  c: Context,
  setupId: string,
  options: ManagementSetupRoutesOptions,
  at: number,
): Promise<Response> {
  const dependencies = setupDependencies(c, options);
  const principal = await authenticateSetupPrincipal(c, options);
  const setup = principal
    ? await requireBrowserSetup(c, dependencies, setupId, principal, at)
    : undefined;
  const state = c.req.query('state') ?? '';
  const code = c.req.query('code') ?? '';
  const providerError = c.req.query('error') ?? '';
  if (!setup || !principal || !['mcp_oauth', 'catalog_connection'].includes(setup.action) ||
      !state || state.length > 2_048 || code.length > 16_384 || providerError.length > 512 ||
      (c.req.query('iss')?.length ?? 0) > 2_048 ||
      Boolean(code) === Boolean(providerError)) return genericDenied(c);
  if (setup.action === 'mcp_oauth') {
    try {
      await requireCurrentLegacySetupAuthority(principal, setup, dependencies);
    } catch {
      return genericDenied(c);
    }
  }
  let completedMcpOAuthRef: { agentId: string; connectionId: string } | undefined;
  let kept: Awaited<ReturnType<typeof keptSignInRecord>>;
  let verified = false;
  try {
    if (setup.action === 'catalog_connection') {
      requireAgentEdit(principal, await currentCatalogAgent(setup, dependencies.config));
    }
    await requireSetupOAuthCallbackAuthority(setup, principal, state, dependencies);
    kept = await keptSignInRecord(setup, state, dependencies);
    await assertExactTarget(setup, dependencies);
    // RFC 9207: the issuer the provider says answered, checked against the attempt's. Custom
    // servers only for now: no catalog provider's answer has been checked against it yet.
    const iss = setup.action === 'mcp_oauth' ? c.req.query('iss') ?? null : undefined;
    if (providerError) {
      await cancelMcpOAuthAuthorization(state, mcpOAuthDependencies(dependencies, true), iss);
      await markSetupFailure(setup, c, dependencies.management, 'authorization_cancelled', at);
      return c.redirect(`/setup/${encodeURIComponent(setupId)}?status=cancelled`, 303);
    }
    const completed = await (options.completeMcpOAuth ?? completeMcpOAuthAuthorization)(
      { code, state, ...(iss !== undefined ? { iss } : {}) },
      {
        ...mcpOAuthDependencies(dependencies, true),
        // This attempt's own record, so a failure from here on puts the earlier sign-in back.
        ...(kept ? { onTokensPublishing: (_ref: McpSecretRef, record: string) => { kept!.replacedBy = record; } } : {}),
      },
    );
    completedMcpOAuthRef = completed.ref;
    const result = await verifyMcpConnection(
      setup,
      dependencies,
      completed.ref,
      principal,
      options,
      completed.accountRevision,
      completed.oauthAttemptId,
      completed.authorizationAuthority,
    );
    verified = true;
    if (result.requiresToolReview) {
      if (setup.action === 'catalog_connection') {
        return c.redirect(`/setup/${encodeURIComponent(setupId)}?review=1`, 303);
      }
      await markSetupFailure(setup, c, dependencies.management, 'tool_access_review_required', at);
      return c.redirect(
        `/admin/agents/${encodeURIComponent(setup.target.agentId!)}?oauth=connected&connection=${encodeURIComponent(result.connectionAccountId)}&lane=mcp`,
        303,
      );
    }
    await finishSetup(c, setup, setup.action === 'catalog_connection'
      ? {
          ...result,
          completedByUserId: principal.userId,
          completedByMembershipId: principal.membershipId,
        }
      : result, dependencies, options, at);
    clearSetupCookie(c, setupId);
    return c.redirect(`/setup/${encodeURIComponent(setupId)}`, 303);
  } catch (error) {
    // A step-up that replaced its sign-in and then failed puts the earlier one back, so it changed nothing.
    if (!verified && kept?.replacedBy !== undefined) {
      await restoreMcpOAuthTokenRecord(kept.ref, dependencies.settings, kept.previous, kept.replacedBy).catch(() => false);
    }
    if (error instanceof McpOAuthError && error.code === 'oauth_attempt_superseded') {
      return c.redirect(`/setup/${encodeURIComponent(setupId)}?status=superseded`, 303);
    }
    if (error instanceof McpOAuthError && error.code === 'authorization_expired') {
      // A step-up never deletes: what it can't put back is a renewal of its own grant, still in use.
      if (completedMcpOAuthRef && !kept) {
        await invalidateMcpOAuthAuthorization(
          completedMcpOAuthRef,
          dependencies.settings,
        ).catch(() => undefined);
      }
      return genericDenied(c);
    }
    if (error instanceof AuthorizationError) {
      if (completedMcpOAuthRef && !kept) {
        await invalidateMcpOAuthAuthorization(
          completedMcpOAuthRef,
          dependencies.settings,
        ).catch(() => undefined);
      }
      return genericDenied(c);
    }
    await markSetupFailure(setup, c, dependencies.management, safeFailureCode(error), at);
    return c.redirect(`/setup/${encodeURIComponent(setupId)}?status=failed`, 303);
  }
}

export interface SetupDependencies {
  workspaceName?: (teamId: string) => Promise<string | undefined>;
  management: ManagementStore;
  config: ConfigStore;
  settings: SettingsStore;
  identity: Pick<
    IdentityStore,
    'getUser' | 'listExternalIdentities' | 'getOrganization' | 'getAuthControl' | 'getMembership' |
      'getMembershipAccessOverlay'
  >;
  usage: UsageStore;
  catalog: ManagedConnectorCatalog;
  platformEnv?: PlatformEnv;
  productTelemetry?: ProductTelemetryCapture;
  tokenFetch?: typeof fetch;
  /**
   * For a key typed somewhere that can stop taking it. `taken` is asked
   * before each request that carries the key and before its writes,
   * and answers false from its first refusal on; `lost` says whether it has
   * refused, without asking.
   */
  keyFence?: { taken: () => Promise<boolean>; lost: () => boolean };
}

const readWorkspaceName = createWorkspaceNameReader();

async function setupWorkspaceName(setup: ManagementSetupRecord, dependencies: SetupDependencies) {
  if (!dependencies.workspaceName) return (await dependencies.settings.getSetting(SLACK_SETTING_KEYS.teamName))?.trim();
  const teamId = await setupWorkspaceId(setup, dependencies.identity);
  return teamId ? dependencies.workspaceName(teamId) : undefined;
}

function setupDependencies(c: Context, options: ManagementSetupRoutesOptions): SetupDependencies {
  const platformEnv = options.platformEnv ?? c.env as PlatformEnv | undefined;
  const config = options.config ?? getConfigStore(platformEnv);
  const settings = options.settings ?? getSettingsStore(platformEnv);
  return {
    management: options.management ?? getManagementStore(platformEnv),
    config, settings,
    ...(!options.settings && !options.config ? {
      workspaceName: (teamId: string) => readWorkspaceName(teamId, {
        settings, config, env: platformEnv, credentials: () => getSlackCredentialResolutionDependencies(platformEnv),
      }),
    } : {}),
    identity: options.identity ?? getIdentityStore(platformEnv),
    usage: options.usage ?? getUsageStore(platformEnv),
    catalog: options.managedConnectorCatalog ?? MANAGED_CONNECTOR_CATALOG,
    ...(options.productTelemetry ? { productTelemetry: options.productTelemetry(c) } : {}),
    ...(platformEnv ? { platformEnv } : {}),
    ...(options.tokenFetch ? { tokenFetch: options.tokenFetch } : {}),
  };
}

async function managedFlowDependencies(
  dependencies: SetupDependencies,
  options: ManagementSetupRoutesOptions,
  setup: ManagementSetupRecord,
): Promise<ManagedAuthorizationFlowDependencies> {
  return {
    config: dependencies.config,
    settings: dependencies.settings,
    catalog: dependencies.catalog,
    providerContext: await resolveManagedAuthorizationProviderContext({
      settings: dependencies.settings,
      ...(dependencies.platformEnv ? { platformEnv: dependencies.platformEnv } : {}),
      ...(options.managedConnectionProviders
        ? { providers: options.managedConnectionProviders }
        : {}),
    }),
    ...(dependencies.productTelemetry ? { productTelemetry: dependencies.productTelemetry } : {}),
    telemetrySurface: setup.origin.kind,
  };
}

async function currentManagedAgent(
  setup: ManagementSetupRecord,
  config: ConfigStore,
): Promise<CustomAgentConfig> {
  if (setup.action !== 'managed_connection' || !setup.target.agentId) {
    throw new ManagedAuthorizationError('invalid');
  }
  const agent = await config.getAgent(setup.target.agentId);
  if (agent.lifecycle === 'archived') throw new AuthorizationError();
  return agent;
}

async function principalCanEditManagedSetup(
  principal: AuthPrincipal | undefined,
  setup: ManagementSetupRecord,
  config: ConfigStore,
): Promise<boolean> {
  if (!principal || principal.machine || principal.organizationId !== setup.organizationId ||
      !connectorLinkIsFor(principal, setup)) {
    return false;
  }
  try {
    requireAgentEdit(principal, await currentManagedAgent(setup, config));
    return true;
  } catch {
    return false;
  }
}

/** A cancelled one-connection link's page: its Agent and connector, nothing to continue. */
async function cancelledPageInput(
  c: Context,
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
): Promise<ConnectorLandingPageInput | undefined> {
  if ((setup.action !== 'managed_connection' && setup.action !== 'catalog_connection') || !setup.target.agentId) return undefined;
  const agent = await dependencies.config.getAgent(setup.target.agentId).catch(() => undefined);
  if (!agent || agent.lifecycle === 'archived') return undefined;
  const avatarUrl = sameOriginAgentAvatarUrl(agent, requestOrigin(c), agentAvatarInstallation(c.env as PlatformEnv | undefined));
  return { setup, agent, ...(avatarUrl ? { avatarUrl } : {}) };
}

async function currentCatalogAgent(
  setup: ManagementSetupRecord,
  config: ConfigStore,
): Promise<CustomAgentConfig> {
  if (setup.action !== 'catalog_connection' || !setup.target.agentId) {
    throw new AuthorizationError();
  }
  const agent = await config.getAgent(setup.target.agentId);
  if (agent.lifecycle === 'archived') throw new AuthorizationError();
  return agent;
}

async function currentCatalogReviewAccount(
  setup: ManagementSetupRecord,
  principal: AuthPrincipal,
  { config, identity }: Pick<SetupDependencies, 'config' | 'identity'>,
): Promise<{ account: ConnectionAccount; binding: AgentConnectionBinding }> {
  const workspaceId = await setupWorkspaceId(setup, identity);
  if (setup.action !== 'catalog_connection' || !workspaceId ||
      !setup.target.connectionId || !setup.target.agentId || !setup.target.presetId ||
      principal.machine || principal.organizationId !== setup.organizationId) {
    throw new AuthorizationError();
  }
  requireAgentEdit(principal, await currentCatalogAgent(setup, config));
  const candidateIds = new Set([
    setup.target.connectionId,
    catalogSetupConnectionId(setup, 'member', principal.membershipId),
    catalogSetupConnectionId(setup, 'team', principal.membershipId),
  ]);
  const candidates: Array<{ account: ConnectionAccount; binding: AgentConnectionBinding }> = [];
  for (const account of await config.listConnectionAccounts(workspaceId)) {
    if (!candidateIds.has(account.id) || account.lifecycle !== 'ready' ||
        account.providerId !== setup.target.presetId || account.policy.kind !== 'mcp' ||
        !isMcpToolReviewRequired(account.policy)) continue;
    const binding = await config.getAgentConnectionBindingForAccount(account.id);
    if (!binding?.enabled || binding.agentId !== setup.target.agentId) continue;
    try {
      requireCatalogOwnerLanePermission(principal, account.ownerKind);
      if (account.ownerKind === 'member' &&
          account.ownerMembershipId !== principal.membershipId) continue;
    } catch {
      continue;
    }
    candidates.push({ account, binding });
  }
  if (candidates.length !== 1) throw new AuthorizationError();
  return candidates[0]!;
}

async function principalCanEditCatalogSetup(
  principal: AuthPrincipal | undefined,
  setup: ManagementSetupRecord,
  config: ConfigStore,
): Promise<boolean> {
  if (!principal || principal.machine || principal.organizationId !== setup.organizationId ||
      !connectorLinkIsFor(principal, setup)) {
    return false;
  }
  try {
    requireAgentEdit(principal, await currentCatalogAgent(setup, config));
    return true;
  } catch {
    return false;
  }
}

type LegacySetupAction = Exclude<
  ManagementSetupRecord['action'],
  'catalog_connection' | 'managed_connection'
>;

function isLegacySetupAction(
  action: ManagementSetupRecord['action'],
): action is LegacySetupAction {
  return action !== 'catalog_connection' && action !== 'managed_connection';
}

/** Recheck live authority before a delegated legacy setup can mutate or call a provider. */
export async function requireCurrentLegacySetupAuthority(
  principal: AuthPrincipal,
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
): Promise<void> {
  if (!isLegacySetupAction(setup.action) || principal.machine ||
      principal.organizationId !== setup.organizationId) {
    throw new AuthorizationError();
  }
  if (setup.action === 'provider_credential') {
    requirePermission(principal, 'admin.configure');
    return;
  }
  if (!setup.target.agentId) throw new AuthorizationError();
  let agent: CustomAgentConfig;
  try {
    agent = await dependencies.config.getAgent(setup.target.agentId);
  } catch {
    throw new AuthorizationError();
  }
  if (agent.lifecycle === 'archived') throw new AuthorizationError();
  requireAgentEdit(principal, agent);
  if (setup.target.kind === 'api_connection' || setup.target.kind === 'mcp_connection') {
    // A missing account fails the exact-target check instead.
    const entry = await setupConnectionEntry(setup, dependencies);
    if (entry && !canManageOwnedResource(principal, entry.account)) throw new AuthorizationError();
  }
}

async function managedConnectionPageInput(
  c: Context,
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
  options: ManagementSetupRoutesOptions,
  /** Whoever opened a pending link; their reusable sign-ins are offered. */
  principal?: AuthPrincipal,
) {
  try {
    const agent = await currentManagedAgent(setup, dependencies.config);
    const avatarUrl = sameOriginAgentAvatarUrl(
      agent, requestOrigin(c), agentAvatarInstallation(c.env as PlatformEnv | undefined),
    );
    const writeCapabilities = new Set(dependencies.catalog
      .capabilities(setup.target.provider, 'write')
      .filter(({ accessLane }) => accessLane === 'write')
      .map(({ id }) => id));
    const providerContext = (await managedFlowDependencies(dependencies, options, setup)).providerContext;
    const provider = providerContext.providers.get('composio');
    const writeReady = Boolean(provider?.authorize) && managedProviderAvailability(provider, {
      toolkit: setup.target.provider,
      accessLane: 'write',
    }).status === 'ready';
    const reconnecting = await reconnectAccount(setup, dependencies);
    const changingSelection = reconnecting?.lifecycle === 'ready'
      ? dependencies.catalog.connector(setup.target.provider)?.providerSelection?.label
      : undefined;
    const writeAvailable = writeReady && setup.scopes.some((scope) => writeCapabilities.has(scope));
    const reconnectGroupKey = reconnecting && signInGroupKey(reconnecting);
    const workspaceId = await setupWorkspaceId(setup, dependencies.identity);
    const sharedSignIn = Boolean(reconnectGroupKey) && workspaceId !== undefined &&
      (await dependencies.config.listConnectionAccounts(workspaceId))
        .some((account) => account.id !== reconnecting!.id && signInGroupKey(account) === reconnectGroupKey);
    const reusable = principal && !reconnecting && workspaceId &&
        dependencies.catalog.connector(setup.target.provider)?.sharedSignIn
      ? await reusableSetupSignIns(setup, workspaceId, agent, principal, writeAvailable ? 'write' : 'read', dependencies, providerContext.providers)
      : undefined;
    return {
      setup,
      agent,
      writeAvailable,
      workspaceName: await setupWorkspaceName(setup, dependencies),
      ...(sharedSignIn ? { sharedSignIn } : {}),
      ...(reusable ? { reusable } : {}),
      ...(reconnecting
        ? {
            locked: {
              ownerKind: reconnecting.ownerKind,
              access: managedAccountAccessLane(reconnecting, setup.target.provider, dependencies.catalog),
            },
          }
        : {}),
      ...(changingSelection ? { changingSelection } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
    };
  } catch {
    return undefined;
  }
}

async function catalogConnectionPageInput(
  c: Context,
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
  principal?: AuthPrincipal,
  failureMessage?: string,
): Promise<ConnectorLandingPageInput | undefined> {
  try {
    if (setup.action !== 'catalog_connection' || !setup.target.agentId ||
        !setup.target.presetId) return undefined;
    const preset = resolveConnectorCatalogPreset(setup.target.presetId);
    if (!preset || 'managedToolkit' in preset) return undefined;
    const agent = await dependencies.config.getAgent(setup.target.agentId);
    if (agent.lifecycle === 'archived') return undefined;
    const avatarUrl = sameOriginAgentAvatarUrl(
      agent, requestOrigin(c), agentAvatarInstallation(c.env as PlatformEnv | undefined),
    );
    if (setup.status === 'authorizing' && principal &&
        'toolAccessMode' in preset && preset.toolAccessMode === 'review') {
      let account: ConnectionAccount | undefined;
      try {
        account = (await currentCatalogReviewAccount(
          setup,
          principal,
          dependencies,
        )).account;
      } catch (error) {
        if (!(error instanceof AuthorizationError)) throw error;
      }
      if (account?.policy.kind === 'mcp' && isMcpToolReviewRequired(account.policy)) {
        // The same review the plugin and Admin read (connections/tool-states.ts), and the accounts of granted tools only.
        const policy = account.policy;
        const metaAds = isMetaAdsMcpConnection(policy);
        const approvedAccountIds = metaAds ? approvedMetaAdsAccountIds(policy).accountIds : [];
        const allowed = new Set(policy.allowedTools);
        const tools = (metaAds ? metaAdsOfferedTools(policy.discoveredTools) : policy.discoveredTools).map((tool) => {
          if (isBugsnagMcpConnection(policy)) {
            const readOnly = tool.readOnlyHint === true &&
              tool.name !== 'bugsnag_update_error' && tool.name !== 'bugsnag_set_network_endpoint_groupings';
            return {
              name: tool.name,
              ...(tool.title ? { title: tool.title } : {}),
              ...(tool.description ? { description: tool.description } : {}),
              available: true,
              selected: allowed.has(tool.name) || allowed.size === 0 && readOnly,
              effect: readOnly ? 'read' as const : 'write' as const,
            };
          }
          const problem = reviewedToolProblem(policy, tool.name);
          const effect = metaAdsToolEffect(tool.name);
          return {
            name: tool.name,
            ...(tool.title ? { title: tool.title } : {}),
            ...(tool.description ? { description: tool.description } : {}),
            available: problem === undefined,
            selected: problem === undefined && allowed.has(tool.name),
            ...(effect ? { effect } : {}),
            ...(problem === 'needs_editing_access' ? { requiresEditingAccess: true } : {}),
          };
        });
        return {
          setup,
          agent,
          ...(avatarUrl ? { avatarUrl } : {}),
          ...(failureMessage ? { failureMessage } : {}),
          accessReview: {
            tools,
            approvedAccountIds,
          },
        };
      }
    }
    const reconnecting = await reconnectAccount(setup, dependencies);
    return {
      setup,
      agent,
      workspaceName: await setupWorkspaceName(setup, dependencies),
      ...(reconnecting
        ? {
            locked: {
              ownerKind: reconnecting.ownerKind,
              ...(preset.id === 'meta-ads'
                ? {
                    access: catalogAccountAccessLane(reconnecting, setup.scopes) === 'write'
                      ? 'editing' as const
                      : 'reporting' as const,
                  }
                : {}),
            },
          }
        : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(failureMessage ? { failureMessage } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The account a reconnect link re-authorizes; the page and the flow keep its owner and access. */
function setupConnectionAccounts(
  dependencies: SetupDependencies,
  providers: ManagedConnectionProviderRegistry,
  setup: ManagementSetupRecord,
): ConnectionAccountService {
  return new ConnectionAccountService({
    config: dependencies.config,
    settings: dependencies.settings,
    managedProviders: providers,
    managedCatalog: dependencies.catalog,
    ...(dependencies.productTelemetry ? { productTelemetry: dependencies.productTelemetry } : {}),
    telemetrySurface: setup.origin.kind,
    ...(dependencies.platformEnv ? { platformEnv: dependencies.platformEnv } : {}),
  });
}

/**
 * The sign-ins this person may add the setup's Agent to, per owner kind. The
 * page is not Admin, so no other Agent is named; a list that cannot be read
 * leaves the page as it was.
 */
async function reusableSetupSignIns(
  setup: ManagementSetupRecord,
  workspaceId: string,
  agent: CustomAgentConfig,
  principal: AuthPrincipal,
  access: 'read' | 'write',
  dependencies: SetupDependencies,
  providers: ManagedConnectionProviderRegistry,
): Promise<NonNullable<ConnectorLandingPageInput['reusable']> | undefined> {
  const service = setupConnectionAccounts(dependencies, providers, setup);
  const signerName = async (membershipId: string) => {
    const membership = await dependencies.identity.getMembership(membershipId);
    const user = membership && await dependencies.identity.getUser(membership.userId);
    return user?.displayName || undefined;
  };
  const list = async (ownerKind: 'member' | 'team') => {
    try {
      return (await service.listReusableSignIns({
        principal, agentId: agent.id, workspaceId, toolkit: setup.target.provider, ownerKind, access, signerName,
      })).map(({ sourceConnectionId, signerName: label, signedByYou, pages, complete }) =>
        ({ sourceConnectionId, label: label ?? '', signedByYou, pages, complete }));
    } catch {
      return [];
    }
  };
  const [member, team] = await Promise.all([list('member'), list('team')]);
  return member.length || team.length ? { member, team } : undefined;
}

/** Add the setup's Agent to a sign-in it can reuse, chosen on the page, and finish the setup without the provider. */
async function reuseSetupSignIn(
  c: Context,
  setup: ManagementSetupRecord,
  agent: CustomAgentConfig,
  principal: AuthPrincipal,
  selection: NonNullable<ReturnType<typeof managedSetupSelection>>,
  fields: Record<string, string>,
  dependencies: SetupDependencies,
  options: ManagementSetupRoutesOptions,
): Promise<Response> {
  const workspaceId = await setupWorkspaceId(setup, dependencies.identity);
  if (!workspaceId) throw new ManagedAuthorizationError('invalid');
  const service = setupConnectionAccounts(
    dependencies,
    (await managedFlowDependencies(dependencies, options, setup)).providerContext.providers,
    setup,
  );
  const pages = Object.entries(fields)
    .filter(([key, value]) => key.startsWith('page:') && value === 'on')
    .map(([key]) => key.slice('page:'.length));
  let account: ConnectionAccount;
  try {
    ({ account } = await service.reuseSignIn({
      principal,
      agentId: agent.id,
      workspaceId,
      sourceConnectionId: fields.reuseSignInId!,
      ownerKind: selection.ownerKind,
      access: selection.accessLane,
      capabilities: selection.scopes,
      choice: fields.pageMode === 'only' ? { mode: 'only', pages } : { mode: 'all' },
    }));
  } catch (error) {
    if (!(error instanceof ManagedConnectionConflictError) &&
        !(error instanceof ManagedSignInGroupConflictError) &&
        !(error instanceof ManagedResourceSelectionError)) throw error;
    const message = error instanceof ManagedResourceSelectionError
      ? `Chickpea could not add ${setup.target.targetLabel} with those pages. Reload this page and try again.`
      : `That ${setup.target.targetLabel} sign-in changed. Reload this page and try again.`;
    if (authorizationJsonRequest(c)) return c.json({ error: 'managed_connection_changed', message }, 409);
    const page = await managedConnectionPageInput(c, setup, dependencies, options, principal);
    return page
      ? c.html(renderManagedConnectionSetupPage({ ...page, failureMessage: message }), 409)
      : managedUnavailablePage(c, setup);
  }
  try {
    await finishSetup(c, setup, {
      connector: setup.target.targetLabel,
      connectionAccountId: account.id,
      completedByUserId: principal.userId,
      completedByMembershipId: principal.membershipId,
      ownerKind: account.ownerKind,
      accessLane: selection.accessLane,
    }, dependencies, options, (options.now ?? Date.now)());
  } catch (error) {
    // The link finished elsewhere first; this Agent keeps no second Notion row from it.
    await service.revoke({ principal, connectionAccountId: account.id }).catch(() => undefined);
    throw error;
  }
  if (authorizationJsonRequest(c)) return c.json({ completed: true });
  return c.redirect(`/setup/${encodeURIComponent(setup.setupOperationId)}`, 303);
}

async function reconnectAccount(
  setup: ManagementSetupRecord,
  { config, identity }: Pick<SetupDependencies, 'config' | 'identity'>,
): Promise<ConnectionAccount | undefined> {
  if (!setup.target.replacement || !setup.target.connectionId) return undefined;
  const workspaceId = await setupWorkspaceId(setup, identity);
  if (!workspaceId) return undefined;
  return (await config.listConnectionAccounts(workspaceId))
    .find(({ id }) => id === setup.target.connectionId);
}

interface CatalogSetupResult {
  connector: string;
  accountLabel?: string;
  connectionAccountId: string;
  ownerKind: 'member' | 'team';
  accessLane: 'read' | 'write';
  completedByUserId: string;
  completedByMembershipId: string;
}

function catalogSetupResult(
  account: ConnectionAccount,
  principal: AuthPrincipal,
  setup: ManagementSetupRecord,
): CatalogSetupResult {
  return {
    connector: setup.target.targetLabel,
    connectionAccountId: account.id,
    ownerKind: account.ownerKind,
    accessLane: catalogAccountAccessLane(account, setup.scopes),
    completedByUserId: principal.userId,
    completedByMembershipId: principal.membershipId,
    ...(account.identity?.accountName || account.identity?.workspaceName
      ? { accountLabel: account.identity.accountName ?? account.identity.workspaceName }
      : {}),
  };
}

async function beginCatalogConnectionSetup(
  c: Context,
  setup: ManagementSetupRecord,
  fields: Record<string, string>,
  principal: AuthPrincipal,
  dependencies: SetupDependencies,
  options: ManagementSetupRoutesOptions,
): Promise<{ authorizationUrl?: string; result: CatalogSetupResult }> {
  const workspaceId = await setupWorkspaceId(setup, dependencies.identity);
  if (setup.action !== 'catalog_connection' || !workspaceId ||
      !setup.target.agentId || !setup.target.presetId || !setup.target.connectionId) {
    throw new Error('target_changed');
  }
  const preset = resolveConnectorCatalogPreset(setup.target.presetId);
  if (!preset || 'managedToolkit' in preset) throw new Error('target_changed');
  requireAgentEdit(principal, await dependencies.config.getAgent(setup.target.agentId));
  const configuredOAuthCallback = typeof preset.url === 'string'
    ? await configuredManagementMcpOAuthCallback(preset.url, dependencies)
    : undefined;
  const ownerKind = fields.ownerKind?.trim();
  if (ownerKind !== 'member' && ownerKind !== 'team') throw new Error('invalid_owner');
  // A reconnect keeps its account's owner. The other owner would disconnect this account for a new one.
  if (setup.target.replacement && ownerKind !== setup.target.ownerKind) throw new Error('target_changed');
  requireCatalogOwnerLanePermission(principal, ownerKind);
  const result = (account: ConnectionAccount): CatalogSetupResult => ({
    connector: preset.name,
    connectionAccountId: account.id,
    ownerKind: account.ownerKind,
    accessLane: catalogAccountAccessLane(account, setup.scopes),
    completedByUserId: principal.userId,
    completedByMembershipId: principal.membershipId,
    ...(account.identity?.accountName || account.identity?.workspaceName
      ? { accountLabel: account.identity.accountName ?? account.identity.workspaceName }
      : {}),
  });

  const prepared = await prepareCatalogConnection(preset, fields, options);
  const requestedConnectionId = catalogSetupConnectionId(setup, ownerKind, principal.membershipId);
  const accounts = await dependencies.config.listConnectionAccounts(workspaceId);
  const generatedIds = [
    requestedConnectionId.slice('connection_'.length),
    randomUUID().replaceAll('-', ''),
  ];
  const service = new ConnectionAccountService({
    config: dependencies.config,
    settings: dependencies.settings,
    randomId: () => generatedIds.shift() ?? randomUUID().replaceAll('-', ''),
    ...(dependencies.productTelemetry ? { productTelemetry: dependencies.productTelemetry } : {}),
    telemetrySurface: setup.origin.kind,
  });
  let account = accounts.find(({ id }) => id === requestedConnectionId) ??
    accounts.find(({ id, ownerKind: existingOwner }) =>
      id === setup.target.connectionId && existingOwner === ownerKind
    );
  let replaced: { account: ConnectionAccount; binding: AgentConnectionBinding } | undefined;
  if (account) {
    account = await service.getForManagement(principal, account.id);
    // Refused before the loop below disconnects the other owner's connection.
    const binding = await dependencies.config.getAgentConnectionBindingForAccount(account.id);
    if (account.workspaceId !== workspaceId || account.providerId !== preset.id ||
        !binding || binding.agentId !== setup.target.agentId || account.lifecycle === 'revoked' ||
        account.ownerKind !== ownerKind || account.ownerKind === 'member' &&
          account.ownerMembershipId !== principal.membershipId) {
      throw new Error('target_changed');
    }
    if (resourceConstraintsUnreadable(binding)) throw new Error(UNREADABLE_RESOURCE_CONSTRAINTS);
    replaced = { account, binding };
  }
  const otherOwnerKind = ownerKind === 'member' ? 'team' : 'member';
  const supersededIds = new Set([
    setup.target.connectionId,
    catalogSetupConnectionId(setup, otherOwnerKind, principal.membershipId),
  ]);
  for (const superseded of accounts.filter(({ id, lifecycle }) =>
    id !== account?.id && supersededIds.has(id) && lifecycle !== 'revoked'
  )) {
    try {
      await service.getForManagement(principal, superseded.id);
    } catch (error) {
      if (error instanceof AuthorizationError) continue;
      throw error;
    }
    await service.revoke({
      principal,
      connectionAccountId: superseded.id,
    });
  }
  if (replaced) {
    account = await replaceCatalogConnection({
      config: dependencies.config,
      settings: dependencies.settings,
      ...(dependencies.platformEnv ? { platformEnv: dependencies.platformEnv } : {}),
      ...replaced,
      prepared,
    });
  } else {
    const accountIdSuffix = requestedConnectionId.slice('connection_'.length);
    if (!requestedConnectionId.startsWith('connection_') || !accountIdSuffix) {
      throw new Error('target_changed');
    }
    account = (await service.createForAgent({
      principal,
      agentId: setup.target.agentId,
      workspaceId,
      ownerKind,
      providerId: preset.id,
      label: preset.name,
      policy: prepared.policy,
      ...(prepared.credential ? { credential: prepared.credential } : {}),
      allowedCapabilities: prepared.allowedCapabilities,
      ...(prepared.identity ? { identity: prepared.identity } : {}),
    })).account;
  }

  if (account.policy.kind !== 'mcp' || account.policy.authMode !== 'oauth') {
    return { result: result(account) };
  }
  const { identity: _identity, ...withoutIdentity } = account;
  const pending = await dependencies.config.putConnectionAccount({
    ...withoutIdentity,
    lifecycle: 'pending',
    policy: { ...withoutIdentity.policy, oauthAttemptId: randomUUID() },
  }, account.revision);
  if (pending.policy.kind !== 'mcp' || pending.policy.authMode !== 'oauth') {
    throw new Error('target_changed');
  }
  const ref = connectionAccountOAuthRef(pending.id);
  const started = await (options.startMcpOAuth ?? startMcpOAuthAuthorization)({
    ref,
    serverUrl: pending.policy.url,
    callbackUrl: configuredOAuthCallback ?? `${requestOrigin(c)}/oauth/callback`,
    ...(pending.policy.oauthScope ? { scope: pending.policy.oauthScope } : {}),
    returnAgentId: setup.target.agentId,
    accountRevision: pending.revision,
    oauthAttemptId: pending.policy.oauthAttemptId!,
    setupOperationId: setup.setupOperationId,
    authorizationAuthority: {
      organizationId: principal.organizationId,
      workspaceId,
      membershipId: principal.membershipId,
      agentId: setup.target.agentId,
      ownerKind: pending.ownerKind,
    },
  }, mcpOAuthDependencies(dependencies, true));
  return {
    authorizationUrl: managedAuthorizationUrl(started.authorizationUrl),
    result: result(pending),
  };
}

async function configuredManagementMcpOAuthCallback(
  serverUrl: string,
  dependencies: SetupDependencies,
): Promise<string | undefined> {
  if (!configuredMcpOAuthClientDescriptor(serverUrl)) return undefined;
  const [client, control] = await Promise.all([
    getConfiguredMcpOAuthClient(serverUrl, dependencies.settings),
    dependencies.identity.getAuthControl(),
  ]);
  if (!client || !control?.canonicalAdminOrigin) {
    throw new McpOAuthError(
      'oauth_configuration_required',
      'Configure Meta Ads in Admin before signing in.',
    );
  }
  try {
    return configuredMcpOAuthCallbackUrl(control.canonicalAdminOrigin);
  } catch {
    throw new McpOAuthError(
      'oauth_configuration_required',
      'Configure the Admin address before signing in to Meta Ads.',
    );
  }
}

function requireCatalogOwnerLanePermission(
  principal: AuthPrincipal,
  ownerKind: 'member' | 'team',
): void {
  requirePermission(
    principal,
    ownerKind === 'team' ? 'connection.create_team' : 'connection.create_personal',
  );
}

async function requireSetupOAuthCallbackAuthority(
  setup: ManagementSetupRecord,
  principal: AuthPrincipal,
  state: string,
  dependencies: SetupDependencies,
): Promise<void> {
  let connectionAccountId: string | undefined;
  try {
    connectionAccountId = connectionAccountIdFromOAuthRef(
      mcpOAuthReturnRefFromState(state),
    );
  } catch {
    throw new AuthorizationError();
  }
  if (!connectionAccountId) throw new AuthorizationError();
  const workspaceId = await setupWorkspaceId(setup, dependencies.identity);
  const account = await findConnectionAccount(dependencies.config, connectionAccountId, workspaceId);
  const binding = account
    ? await dependencies.config.getAgentConnectionBindingForAccount(account.id)
    : undefined;
  if (!account) throw new AuthorizationError();
  requireSetupOAuthAccountPermission(setup, principal, account, binding, workspaceId);
}

function requireSetupOAuthAccountPermission(
  setup: ManagementSetupRecord,
  principal: AuthPrincipal,
  account: ConnectionAccount,
  binding: AgentConnectionBinding | undefined,
  workspaceId: string | undefined,
): void {
  if (principal.machine || principal.organizationId !== setup.organizationId ||
      (account.lifecycle !== 'pending' && !keepsSignInUntilDone(setup, account)) || account.policy.kind !== 'mcp' ||
      account.policy.authMode !== 'oauth' || !binding?.enabled ||
      binding.agentId !== setup.target.agentId || !setupOAuthAccountMatches(setup, account, workspaceId)) {
    throw new AuthorizationError();
  }
  if (setup.action === 'mcp_oauth') {
    if (!canManageOwnedResource(principal, account)) throw new AuthorizationError();
    return;
  }
  requireCatalogOwnerLanePermission(principal, account.ownerKind);
  if (account.ownerKind === 'member' &&
      account.ownerMembershipId !== principal.membershipId) {
    throw new AuthorizationError();
  }
}

/** A catalog setup completes its preset's account in the member's lane; a management setup, the account it froze. */
function setupOAuthAccountMatches(
  setup: ManagementSetupRecord,
  account: ConnectionAccount,
  workspaceId: string | undefined,
): boolean {
  if (setup.action === 'mcp_oauth') return account.id === setup.target.connectionId;
  return setup.action === 'catalog_connection' && workspaceId !== undefined &&
    account.workspaceId === workspaceId && account.providerId === setup.target.presetId;
}

async function requireCurrentAccountOAuthAuthorization(
  dependencies: SetupDependencies,
  authority: OAuthAuthorizationAuthority | undefined,
  ref: { agentId: string; connectionId: string },
): Promise<void> {
  if (!authority || authority.ownerKind === 'legacy_agent') throw new AuthorizationError();
  const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
  if (!connectionAccountId) throw new AuthorizationError();
  const [organization, membership, overlay] = await Promise.all([
    dependencies.identity.getOrganization(),
    dependencies.identity.getMembership(authority.membershipId),
    dependencies.identity.getMembershipAccessOverlay(authority.membershipId),
  ]);
  if (!organization || organization.id !== authority.organizationId ||
      organization.slackTeamId !== authority.workspaceId || !membership ||
      membership.status !== 'active' || membership.organizationId !== authority.organizationId ||
      overlay && (overlay.organizationId !== authority.organizationId ||
        overlay.accessStatus !== 'active')) {
    throw new AuthorizationError();
  }
  const currentPrincipal: AuthPrincipal = {
    userId: membership.userId,
    membershipId: membership.id,
    organizationId: membership.organizationId,
    role: membership.role,
    authenticatorKind: 'oauth_callback_authority',
    credentialId: 'oauth_callback_authority',
    correlationId: 'oauth_callback_authority',
    machine: false,
  };
  requireCatalogOwnerLanePermission(currentPrincipal, authority.ownerKind);
  let agent: CustomAgentConfig;
  try {
    agent = await dependencies.config.getAgent(authority.agentId);
  } catch {
    throw new AuthorizationError();
  }
  if (agent.lifecycle === 'archived') throw new AuthorizationError();
  requireAgentEdit(currentPrincipal, agent);
  const account = await findConnectionAccount(
    dependencies.config,
    connectionAccountId,
    authority.workspaceId,
  );
  // A step-up signs in while its connection stays ready (keepsSignInUntilDone). The attempt itself is fenced on
  // the account's revision and attempt (validateConnection, verifyMcpConnection); this checks the person.
  if (!account || (account.lifecycle !== 'pending' && account.lifecycle !== 'ready') ||
      account.workspaceId !== authority.workspaceId || account.ownerKind !== authority.ownerKind ||
      account.policy.kind !== 'mcp' || account.policy.authMode !== 'oauth') {
    throw new AuthorizationError();
  }
  const binding = await dependencies.config.getAgentConnectionBindingForAccount(account.id);
  if (!binding?.enabled || binding.agentId !== authority.agentId) {
    throw new AuthorizationError();
  }
  requireCatalogOwnerLanePermission(currentPrincipal, account.ownerKind);
  if (account.ownerKind === 'member' && account.ownerMembershipId !== membership.id) {
    throw new AuthorizationError();
  }
}

async function accountOAuthAuthorizationIsCurrent(
  dependencies: SetupDependencies,
  authority: OAuthAuthorizationAuthority | undefined,
  ref: { agentId: string; connectionId: string },
): Promise<boolean> {
  try {
    await requireCurrentAccountOAuthAuthorization(dependencies, authority, ref);
    return true;
  } catch {
    return false;
  }
}

const UNREADABLE_RESOURCE_CONSTRAINTS = 'Connection binding resource constraints are unreadable';

/**
 * Replace a catalog connection's policy and credential in place, restoring the
 * previous account, binding, and stored credential if any step fails. Shared
 * by the Slack setup handoff and the QA-lane environment seed.
 */
export async function replaceCatalogConnection(input: {
  config: ConfigStore;
  settings: SettingsStore;
  platformEnv?: PlatformEnv;
  account: ConnectionAccount;
  binding: AgentConnectionBinding;
  prepared: Awaited<ReturnType<typeof prepareCatalogConnection>>;
}): Promise<ConnectionAccount> {
  const { account, binding, prepared } = input;
  if (resourceConstraintsUnreadable(binding)) throw new Error(UNREADABLE_RESOURCE_CONSTRAINTS);
  const previousAccount = account;
  const credentialKey = connectionAccountSecretSettingKey(account.secretRefId);
  const previousCredential = prepared.credential
    ? await input.settings.getSetting(credentialKey)
    : undefined;
  let updatedAccount: ConnectionAccount | undefined;
  let bindingWrite: { before: AgentConnectionBinding; after: AgentConnectionBinding } | undefined;
  try {
    const preserveReviewedAccess = account.policy.kind === 'mcp' &&
      prepared.policy.kind === 'mcp' && isMcpToolReviewRequired(prepared.policy);
    let nextPolicy: ConnectionAccountPolicy = prepared.policy;
    if (account.policy.kind === 'mcp' && prepared.policy.kind === 'mcp' &&
        preserveReviewedAccess) {
      const allowedTools = !isMetaAdsMcpConnection(prepared.policy) || prepared.policy.authMode === 'oauth' &&
        prepared.policy.oauthScope === META_ADS_OAUTH_MANAGEMENT_SCOPE
        ? account.policy.allowedTools
        : account.policy.allowedTools.filter((tool) => metaAdsToolEffect(tool) !== 'write');
      // The kept tools keep the record of the listing they came from, and no other.
      const { toolsListed: _preparedListing, ...preparedPolicy } = prepared.policy;
      nextPolicy = {
        ...preparedPolicy,
        discoveredTools: account.policy.discoveredTools,
        ...(account.policy.toolsListed ? { toolsListed: account.policy.toolsListed } : {}),
        allowedTools,
        ...(account.policy.toolPolicies
          ? {
              toolPolicies: Object.fromEntries(
                Object.entries(account.policy.toolPolicies)
                  .filter(([tool]) => allowedTools.includes(tool)),
              ),
            }
          : {}),
      };
    } else if (account.policy.kind === 'mcp' && prepared.policy.kind === 'mcp') {
      // A mark goes with its tool's allowance; an argument limit stays with its tool.
      const toolPolicies = { ...keptToolPolicies(account.policy, prepared.policy.allowedTools), ...prepared.policy.toolPolicies };
      if (Object.keys(toolPolicies).length > 0) nextPolicy = { ...prepared.policy, toolPolicies };
    }
    const guide = account.policy.kind === 'managed' ? undefined : account.policy.guide;
    if (guide && nextPolicy.kind !== 'managed') nextPolicy = { ...nextPolicy, guide };
    updatedAccount = await input.config.putConnectionAccount({
      ...account,
      policy: nextPolicy,
      ...(prepared.identity ? { identity: prepared.identity } : {}),
      lifecycle: prepared.credential ||
          prepared.policy.kind === 'mcp' && prepared.policy.authMode === 'none'
        ? 'ready'
        : account.lifecycle,
    }, account.revision);
    // Only the tools change, on the binding as it is now, so a file or page limit changed since the caller read it stays.
    for (let attempt = 1; !bindingWrite; attempt += 1) {
      if (attempt > 3) throw new Error('Connection binding kept changing during the replacement');
      const before = await input.config.getAgentConnectionBindingForAccount(account.id);
      if (!before || before.agentId !== binding.agentId) throw new Error('target_changed');
      if (resourceConstraintsUnreadable(before)) throw new Error(UNREADABLE_RESOURCE_CONSTRAINTS);
      const after = await input.config.putAgentConnectionBindingIfUnchanged(before, {
        ...before,
        ...(preserveReviewedAccess ? {} : { allowedCapabilities: prepared.allowedCapabilities }),
      });
      if (after) bindingWrite = { before, after };
    }
    if (prepared.credential) {
      const { saveReplacedCatalogKey } = await import('./checked-key-write.ts');
      await saveReplacedCatalogKey(input, updatedAccount, bindingWrite.after, prepared.credential);
    }
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    // The previous key goes back only beside the account it served: a write since this one owns the slot.
    let accountRestored = false;
    if (updatedAccount) {
      try {
        await input.config.putConnectionAccount(previousAccount, updatedAccount.revision);
        accountRestored = true;
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (bindingWrite) {
      try {
        // Only the binding this replacement wrote is restored, to what it replaced; a change made since then stays.
        if (!await input.config.putAgentConnectionBindingIfUnchanged(bindingWrite.after, bindingWrite.before)) {
          throw new Error('Connection binding changed before it could be restored');
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (prepared.credential && accountRestored) {
      try {
        if (previousCredential === undefined) {
          await input.settings.deleteSetting(credentialKey);
        } else {
          await input.settings.setSetting(credentialKey, previousCredential);
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        'Connection replacement failed and its previous state could not be fully restored',
      );
    }
    throw error;
  }
  return updatedAccount;
}

/** Expands a token catalog preset outside a setup link, for QA lane seeding. */
export function prepareSeededCatalogConnection(
  preset: ConnectorPreset,
  fields: Record<string, string>,
): ReturnType<typeof prepareCatalogConnection> {
  return prepareCatalogConnection(preset, fields, {});
}

async function prepareCatalogConnection(
  preset: ConnectorPreset,
  fields: Record<string, string>,
  options: ManagementSetupRoutesOptions,
): Promise<{
  policy: ConnectionAccountPolicy;
  credential?: string;
  allowedCapabilities: string[];
  identity?: ConnectionAccount['identity'];
}> {
  if (typeof preset.url === 'string' && preset.transport && preset.auth) {
    const validated = validateMcpUrl(preset.url);
    if (!validated.ok) throw new Error('blocked_url');
    const credential = fields.credential?.trim() ?? '';
    const auth = preset.auth;
    const keyOptional = mcpPresetKeyOptional(auth);
    if ((auth.kind === 'bearer' || auth.kind === 'header' && !keyOptional) && !credential) {
      throw new Error('credential_required');
    }
    const authMode = auth.kind === 'oauth' ? 'oauth' as const
      : auth.kind === 'bearer' ? 'bearer' as const
        : 'none' as const;
    let discovery: McpDiscoveryResult | undefined;
    let identity: ConnectionAccount['identity'];
    if (auth.kind !== 'oauth') {
      const customHeaders = auth.kind === 'header' && credential
        ? { [auth.headerName]: `${auth.valuePrefix ?? ''}${credential}` }
        : {};
      const headers = buildMcpRequestHeaders(authMode, {
        ...(auth.kind === 'bearer' && credential ? { bearer: credential } : {}),
        headers: customHeaders,
      });
      const discoveryInput = {
        id: preset.id,
        url: validated.url,
        transport: preset.transport,
        headers,
      };
      try {
        discovery = await (options.discoverMcp ?? discoverMcpTools)(discoveryInput);
      } catch (error) {
        console.warn(`[chickpea] MCP setup discovery failed (${preset.id}): ${mcpDebugText(error)}`);
        throw new SetupMcpDiscoveryError(error);
      }
      identity = await (options.identifyMcp ?? discoverMcpConnectionIdentity)({
        ...discoveryInput,
        presetId: preset.id,
      }).catch(() => undefined);
    }
    const requestedOAuthScope = auth.kind === 'oauth'
      ? resolveConfiguredMcpOAuthScope(
          validated.url,
          auth.writeScope && fields.access?.trim() === 'editing'
            ? auth.writeScope
            : auth.scope,
        )
      : undefined;
    if (auth.kind === 'oauth' && auth.writeScope && fields.access?.trim() &&
        fields.access.trim() !== 'reporting' && fields.access.trim() !== 'editing') {
      throw new Error('invalid_access');
    }
    const basePolicy: ConnectionAccountPolicy = {
      kind: 'mcp',
      url: validated.url,
      transport: preset.transport,
      authMode,
      headerNames: auth.kind === 'header' ? [auth.headerName] : [],
      ...(auth.kind === 'header'
        ? {
            credentialHeaderName: auth.headerName,
            ...(auth.valuePrefix ? { credentialValuePrefix: auth.valuePrefix } : {}),
            ...(keyOptional ? { credentialOptional: true } : {}),
          }
        : {}),
      discoveredTools: [],
      allowedTools: [],
      ...(preset.toolAccessMode ? { toolAccessMode: preset.toolAccessMode } : {}),
      ...(requestedOAuthScope ? { oauthScope: requestedOAuthScope } : {}),
      presetId: preset.id,
    };
    if (basePolicy.kind !== 'mcp') throw new Error('target_changed');
    const allowedTools = allowedToolsAfterMcpDiscovery(basePolicy, discovery?.tools ?? []);
    return {
      policy: {
        ...(discovery ? withListing(basePolicy, discovery, (options.now ?? Date.now)()) : basePolicy),
        allowedTools,
      },
      ...(credential ? { credential } : {}),
      allowedCapabilities: allowedTools,
      ...(identity ? { identity } : {}),
    };
  }

  const credential = requiredField(fields, 'credential', 8_192);
  const hosts = preset.api.hostTemplate
    ? catalogTemplateHosts(preset.api.hosts, requiredField(fields, 'workspaceSubdomain', 63))
    : [...preset.api.hosts];
  return {
    policy: {
      kind: 'api',
      allowedHosts: hosts,
      pathPrefixes: [...(preset.api.pathPrefixes ?? [])],
      headerName: preset.api.headerName,
      ...(preset.api.valuePrefix ? { headerValuePrefix: preset.api.valuePrefix } : {}),
      allowedMethods: [...preset.api.methods],
      authMode: 'credential',
      presetId: preset.id,
    },
    credential,
    allowedCapabilities: [],
  };
}

function catalogTemplateHosts(templates: readonly string[], rawSubdomain: string): string[] {
  const subdomain = rawSubdomain.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) {
    throw new Error('invalid_subdomain');
  }
  return templates.map((template) => {
    const labels = template.split('.');
    if (labels.length < 2 || labels[0] !== 'your-subdomain') {
      throw new Error('invalid_host_template');
    }
    return [subdomain, ...labels.slice(1)].join('.');
  });
}

function catalogAccessLane(scopes: readonly string[]): 'read' | 'write' {
  return scopes.length === 0 || scopes.some((scope) =>
    /(?:^|[:_\s])write(?:$|[:_\s])/i.test(scope) ||
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(scope.toUpperCase())
  ) ? 'write' : 'read';
}

function catalogAccountAccessLane(
  account: ConnectionAccount,
  fallbackScopes: readonly string[],
): 'read' | 'write' {
  return account.policy.kind === 'mcp' && account.policy.authMode === 'oauth' &&
    account.policy.oauthScope === META_ADS_OAUTH_MANAGEMENT_SCOPE
    ? 'write'
    : account.policy.kind === 'mcp' && account.policy.presetId === 'meta-ads'
      ? 'read'
      : catalogAccessLane(fallbackScopes);
}

function managedSetupSelection(
  setup: ManagementSetupRecord,
  fields: Record<string, string>,
  catalog: ManagedConnectorCatalog,
): { ownerKind: 'member' | 'team'; accessLane: 'read' | 'write'; scopes: string[] } {
  const ownerKind = fields.ownerKind?.trim();
  const accessLane = fields.access?.trim();
  if ((ownerKind !== 'member' && ownerKind !== 'team') ||
      (accessLane !== 'read' && accessLane !== 'write')) {
    throw new ManagedAuthorizationError('invalid');
  }
  const definitions = catalog.capabilities(setup.target.provider, accessLane);
  if (definitions.length === 0 ||
      (accessLane === 'write' && !definitions.some(({ accessLane: lane }) => lane === 'write'))) {
    throw new ManagedAuthorizationError('invalid');
  }
  const ceiling = new Set(setup.scopes);
  const scopes = definitions.map(({ id }) => id);
  if (scopes.some((scope) => !ceiling.has(scope))) {
    throw new ManagedAuthorizationError('invalid');
  }
  return { ownerKind, accessLane, scopes };
}

function managedAccountAccessLane(
  account: ConnectionAccount,
  toolkit: string,
  catalog: ManagedConnectorCatalog,
): 'read' | 'write' {
  if (account.policy.kind !== 'managed') return 'read';
  const writeCapabilities = new Set(catalog.capabilities(toolkit, 'write')
    .filter(({ accessLane }) => accessLane === 'write')
    .map(({ id }) => id));
  return account.policy.allowedCapabilities.some((capability) =>
    writeCapabilities.has(capability)) ? 'write' : 'read';
}

function authorizationJsonRequest(c: Context): boolean {
  return c.req.header('x-requested-with') === 'chickpea-setup' &&
    (c.req.header('accept') ?? '').split(',').some((value) =>
      value.trim().toLowerCase().startsWith('application/json'));
}

function managedAuthorizationUrl(url: URL): string {
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new ManagedAuthorizationError('invalid');
  }
  return url.href;
}

function managedStartFailureMessage(error: unknown): string {
  if (error instanceof ManagedConnectionLaneExistsError) {
    return `This Agent already has a ${error.ownerKind === 'team' ? 'team' : 'personal'} ${error.connectorLabel} connection.`;
  }
  if (error instanceof ManagedConnectionProviderUnavailableError) {
    return 'Managed sign-in is not configured for this deployment yet.';
  }
  if (error instanceof ManagedAuthorizationError && error.code === 'in_progress') {
    return 'A sign-in is already in progress in another tab. Finish it there before trying again.';
  }
  if (error instanceof ManagedAuthorizationError && error.code === 'recovery_required') {
    return 'This sign-in needs administrator cleanup before another connection can start.';
  }
  if (error instanceof AuthorizationError) return 'You no longer have permission to connect this Agent.';
  return 'Managed sign-in could not start. Try again.';
}

async function authenticateSetupPrincipal(
  c: Context,
  options: ManagementSetupRoutesOptions,
): Promise<AuthPrincipal | undefined> {
  if (options.authenticatePrincipal) {
    return options.authenticatePrincipal(c.req.raw);
  }
  const platformEnv = options.platformEnv ?? c.env as PlatformEnv | undefined;
  const identity = getIdentityStore(platformEnv);
  const control = await identity.getAuthControl();
  if (control?.authMode !== 'slack_active' || control.healthGate !== 'normal' ||
      !control.betterAuthOrganizationId || !control.canonicalAdminOrigin) return undefined;
  const environment = await resolveBetterAuthEnvironment({ control, platformEnv });
  if (!environment || environment.baseURL !== control.canonicalAdminOrigin) return undefined;
  const hostedLogin = hostedLoginFence(platformEnv);
  const directory = new BetterAuthDirectory({
    backend: environment.backend,
    access: identity,
    organizationId: control.betterAuthOrganizationId,
    canonicalAdminOrigin: control.canonicalAdminOrigin,
    hostedLogin,
  });
  const auth = new AuthService({
    identity,
    sessionAuthenticator: new BetterAuthSessionAuthenticator({
      ...environment,
      directory,
      organizationId: control.betterAuthOrganizationId,
      routedSession: hostedLogin?.routed?.session,
    }),
  });
  try {
    const principal = await auth.authenticateRequest(c.req.raw);
    const headers = auth.takeResponseHeaders(c.req.raw);
    if (headers) {
      for (const cookie of setCookieValues(headers)) {
        c.header('Set-Cookie', cookie, { append: true });
      }
    }
    return principal.machine ? undefined : principal;
  } catch {
    return undefined;
  }
}

function principalMatchesSetup(
  principal: AuthPrincipal | undefined,
  setup: ManagementSetupRecord,
): principal is AuthPrincipal {
  return Boolean(principal && !principal.machine &&
    principal.userId === setup.actorUserId &&
    principal.membershipId === setup.actorMembershipId &&
    principal.organizationId === setup.organizationId);
}

/**
 * Who may open and finish a catalog or managed connector link. One posted in
 * a Slack thread is for anyone there who can edit its Agent. One an app asked
 * for over MCP was handed to one person, so only that person can use it.
 */
function connectorLinkIsFor(principal: AuthPrincipal, setup: ManagementSetupRecord): boolean {
  return setup.origin.kind === 'slack' || principalMatchesSetup(principal, setup);
}

/** Whether two URLs name one address, as a request reads them: a query makes another, a trailing slash doesn't. */
function sameAddress(url: string, other: string): boolean {
  try {
    const [a, b] = [new URL(url), new URL(other)];
    return a.origin === b.origin && a.search === b.search &&
      a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '');
  } catch {
    return false;
  }
}

/** A finished MCP link's success page sends the person back to the app that asked for it. */
async function setupReturnApp(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
  options: ManagementSetupRoutesOptions,
): Promise<Pick<ConnectorLandingPageInput, 'returnTo'>> {
  if (setup.origin.kind !== 'mcp') return {};
  const { mcpReturnApp } = await import('./setup-return-app.ts');
  return { returnTo: await mcpReturnApp(setup.origin.clientId, setup.actorMembershipId, dependencies, options.mcpOAuthClients) };
}

async function selectKeyAfterSetup(c: Context, { settings, platformEnv }: SetupDependencies, admin: Pick<Hono, 'request'>) {
  if (deploymentServesManyInstallations(platformEnv)) return;
  const { workerSelection } = await import('../config/model-routing.ts');
  const choice = await workerSelection('openai', undefined, settings);
  if (choice.revision !== null || choice.method === 'api_key') return;

  // Recheck availability as this browser. Only a blocked pre-connection
  // installation needs an explicit choice. Never forward the submitted key.
  const origin = requestOrigin(c);
  const url = origin + '/admin/api/providers/openai/connection';
  const headers = { origin, cookie: c.req.header('cookie') ?? '', 'content-type': 'application/json' };
  const response = await admin.request(url, { headers }, platformEnv);
  if (!response.ok) throw new Error('connection_unavailable');
  const status = await response.json() as { method: string | null; revision: string | null;
    subscriptionAvailable: boolean | null; subscriptionConnected: boolean; pending: boolean };
  if (status.revision !== null || status.method === 'api_key' || status.subscriptionAvailable !== false ||
      status.subscriptionConnected !== false || status.pending !== false) return;
  const selected = await admin.request(url, { method: 'PUT', headers,
    body: JSON.stringify({ method: 'api_key', expectedRevision: null }) }, platformEnv);
  if (!selected.ok) throw new Error('connection_unavailable');
}

export async function completeFormAction(
  setup: ManagementSetupRecord,
  fields: Record<string, string>,
  dependencies: SetupDependencies,
  options: ManagementSetupRoutesOptions,
  at: number,
): Promise<{ connector?: string; accountLabel?: string; check?: SavedKeyCheck }> {
  await assertExactTarget(setup, dependencies);
  if (setup.action === 'provider_credential') {
    const providerId = setup.target.provider as ProviderKeyId;
    const current = (await describeProviderKeySources(
      dependencies.platformEnv,
      dependencies.settings,
    ))[providerId];
    if ((setup.target.replacement ? current !== 'stored' : current !== 'missing') || current === 'env') {
      throw new Error('target_changed');
    }
    const apiKey = requiredField(fields, 'apiKey', 8_192);
    await (options.validateProviderKey ?? validateProviderApiKey)(providerId, apiKey);
    await saveProviderApiKey(
      providerId,
      apiKey,
      dependencies.platformEnv,
      dependencies.settings,
      dependencies.usage,
      setup.target.expectedRevision,
    );
    if (providerId === 'openai' && current === 'missing') {
      await initializeWorkspaceImageDefaultBestEffort(async () => {
        const organization = await dependencies.identity.getOrganization();
        if (organization?.id !== setup.organizationId || !organization.slackTeamId) {
          return undefined;
        }
        return {
          config: dependencies.config,
          workspaceId: organization.slackTeamId,
          modelId: OPENAI_API_IMAGE_DEFAULT_MODEL_ID,
          membershipId: setup.actorMembershipId,
        };
      });
    }
    return { connector: PROVIDER_DISPLAY_NAMES[providerId] };
  }
  if (setup.action === 'api_oauth_custom') return completeClientCredentialsSetup(setup, fields, dependencies, options);
  if (setup.action === 'api_credential') {
    const entry = await currentSetupConnection(setup, dependencies);
    const { policy } = entry.account;
    if (policy.kind !== 'api' || policy.authMode !== 'credential') {
      throw new Error('target_changed');
    }
    const credential = setupCredential(policy, fields, 'credential');
    const { checkPath } = setup.target;
    // A stored path outside the connection as it is now, or one holding the key, is never sent.
    const path = checkPath !== undefined && pathInsideConnection(policy, checkPath) &&
      !keyInPath(checkPath, credential) ? checkPath : undefined;
    // A connection with a working key keeps it unless the new key answers 2xx where a key that cannot work does not.
    const kept = entry.account.lifecycle === 'ready';
    const target = {
      kind: 'api' as const,
      connection: policy,
      credential,
      ...(path === undefined ? {} : { path }),
      authorize: async () => (await dependencies.keyFence?.taken() ?? true) &&
        (await currentSetupConnection(setup, dependencies).catch(() => undefined))?.account.revision === entry.account.revision,
    };
    const typed = { ...options.connectionCheck, typedKey: true };
    const check = kept ? await checkReplacementKey(target, typed) : await checkConnection(target, typed);
    // A check the fence stopped says nothing of the key or the service.
    if (dependencies.keyFence?.lost()) throw new KeyNoLongerTakenError();
    const host = policy.allowedHosts[0]!;
    if (kept && check.kind !== 'ok') {
      throw check.kind === 'key_rejected'
        ? new SetupKeyRejectedError(host, check.reason, kept)
        : new SetupKeyUnconfirmedError(host, check.kind, check.reason, kept);
    }
    // A stored check at the prefix itself, as Admin stores for the URL its form took, is the bare prefix too.
    const barePrefix = (checked: string | undefined) =>
      checked === undefined || sameAddress(`https://${host}${checked}`, connectionUrlPrefixes(policy)[0]!);
    // The path this link checked becomes the connection's check, which every later check without a path sends,
    // unless the service had nothing there. A path that did not answer 2xx never replaces a read path the
    // connection already checks: a mistyped path can answer 400, 403 or 405 as well as 404.
    // A connection that allows no read can't be checked, so a key typed for it is used as typed.
    if (check.kind !== 'ok' && checkSendsNothing(policy)) {
      await saveSetupKey(setup, dependencies, entry, credential, { ok: true, changes: {} });
      return { connector: setup.target.targetLabel, check: 'inconclusive' };
    }
    const keepsCheck = check.kind !== 'ok' && !barePrefix(apiCheckRequest(policy, credential).path);
    const stored = path === undefined || check.kind === 'path_not_found' || keepsCheck ||
        (policy.checkRequest?.method === 'GET' && policy.checkRequest.path === path)
      ? {}
      : { policy: { ...policy, checkRequest: { method: 'GET' as const, path } } };
    if (check.kind !== 'ok') await holdSetupKey(setup, dependencies, entry, credential, check.reason, stored, host);
    await saveSetupKey(setup, dependencies, entry, credential, { ok: true, changes: stored });
    return { connector: setup.target.targetLabel, check: 'ok' };
  }
  if (setup.action === 'mcp_credentials') {
    const entry = await currentSetupConnection(setup, dependencies);
    const { account } = entry;
    if (account.policy.kind !== 'mcp' || account.policy.authMode === 'oauth') {
      throw new Error('target_changed');
    }
    const policy = account.policy;
    const credential = await setupServerUrl(policy, setupCredential(policy, fields, mcpCredentialField(policy)));
    const validated = validateMcpUrl(policy.url);
    if (!validated.ok) throw new SetupCheckFailedError(mcpFailureReason(new McpBlockedUrlError(validated.reason)));
    const [server] = projectEffectiveMcpConnections([{
      account,
      binding: entry.binding,
      policy,
      scope: account.ownerKind === 'team' ? 'team' : 'personal',
    }]);
    if (!server) throw new Error('target_changed');
    const keyRequest = mcpKeyRequest(policy.authMode, await resolveConnectionAccountMcpSecrets(server, async () => credential));
    const authorizeRequest = async () => {
      if (dependencies.keyFence && !await dependencies.keyFence.taken()) throw new KeyNoLongerTakenError();
      if ((await currentSetupConnection(setup, dependencies)).account.revision !== account.revision) {
        throw new Error('target_changed');
      }
    };
    const discoveryInput = {
      id: account.id,
      url: validated.url,
      transport: policy.transport,
      ...keyRequest,
      authorizeRequest,
      grantedTools: policy.allowedTools,
    };
    const check = await checkMcpListing(discoveryInput, {
      ...options.connectionCheck,
      typedKey: true,
      ...(options.discoverMcp ? { discoverMcp: options.discoverMcp } : {}),
    });
    await authorizeRequest();
    // A working key stays until a new one lists the server's tools.
    const kept = account.lifecycle === 'ready' && policy.credentialOptional !== true;
    const host = new URL(validated.url).host;
    if (check.kind !== 'ok' && account.lifecycle === 'ready') {
      throw check.kind === 'key_rejected' ? new SetupKeyRejectedError(host, check.reason, kept) : new SetupCheckFailedError(check.reason, kept);
    }
    if (check.kind !== 'ok') return holdSetupKey(setup, dependencies, entry, credential, check.reason, {}, host);
    if (check.listing.tools.length === 0 && check.listing.withheld) {
      const unchecked = mcpListingUncheckedReason(host);
      if (account.lifecycle === 'ready') throw new SetupCheckFailedError(unchecked, kept);
      return holdSetupKey(setup, dependencies, entry, credential, unchecked, {}, host);
    }
    const { identityWithoutCredential } = await import('../connections/reflected-credential.ts');
    const identity = await identityWithoutCredential(await (options.identifyMcp ?? discoverMcpConnectionIdentity)({
      ...discoveryInput,
      ...(policy.presetId ? { presetId: policy.presetId } : {}),
    }).catch(() => undefined), discoveryInput);
    await saveSetupKey(setup, dependencies, entry, credential, {
      ok: true,
      changes: {
        policy: {
          ...withListing(policy, check.listing, at),
          allowedTools: allowedToolsAfterMcpDiscovery(policy, check.listing.tools),
        },
        ...(identity ? { identity } : {}),
      },
    });
    const accountLabel = identity?.accountName ?? identity?.workspaceName;
    return {
      connector: setup.target.targetLabel,
      ...(accountLabel ? { accountLabel } : {}),
    };
  }
  throw new Error(`wrong_action:${setup.action}:${at}`);
}

/** What finishing a setup produced, as each setup kind's route reports it. */
interface SetupCompletion {
  via?: 'slack_form';
  connector?: string;
  accountLabel?: string;
  connectionAccountId?: string;
  completedByUserId?: string;
  completedByMembershipId?: string;
  ownerKind?: 'member' | 'team';
  accessLane?: 'read' | 'write';
  check?: SavedKeyCheck;
}

async function finishSetup(
  c: Context,
  setup: ManagementSetupRecord,
  result: SetupCompletion,
  dependencies: SetupDependencies,
  options: ManagementSetupRoutesOptions,
  at: number,
): Promise<void> {
  const connectionReceipt = ['managed_connection', 'catalog_connection'].includes(setup.action) &&
      setup.target.agentId
    ? await dependencies.config.getAgent(setup.target.agentId).then((agent) => {
        const avatarUrl = agentAvatarUrlForPresentation(
          agent, requestOrigin(c), agentAvatarInstallation(c.env as PlatformEnv | undefined),
        );
        return {
          receiptKind: 'connector_connected' as const,
          agentId: agent.id,
          agentName: agent.name,
          ownerKind: result.ownerKind ?? setup.target.ownerKind ?? 'member',
          accessLane: result.accessLane ?? setup.target.accessLane ?? 'read',
          toolkit: setup.target.provider,
          ...(avatarUrl ? { avatarUrl } : {}),
        };
      })
    : undefined;
  await completeSetupWithReceipt(setup, result, {
    browserSessionDigest: digest(setupSession(c, setup.setupOperationId)!),
  }, dependencies, at, connectionReceipt);
  const presentationState = slackPresentationStatePort(
    getSlackStateStore(dependencies.platformEnv),
    dependencies.platformEnv,
  );
  const presentation = presentationState
    ? {
        state: presentationState,
        resolveClient: async (workspaceId: string) =>
          (await resolveSlackInstallationExecutionContext(
            workspaceId,
            dependencies.platformEnv,
          )).client,
      }
    : undefined;
  const work = getWorkStore(dependencies.platformEnv);
  const { wakeAgent } = options;
  await drainManagementReceiptOutbox({
    management: dependencies.management,
    onDeliveredSettled: (record) => completeSettledAgentWelcomeHandoff(
      record,
      dependencies.config,
      dependencies.management,
    ),
    onTerminalFailure: (record) => failAgentWelcomeDelivery(record, presentation, work),
    ...(wakeAgent ? { wake: (request: SetupWakeRequest) => wakeAgent(request, dependencies.platformEnv) } : {}),
    deliver: (record) => (options.deliverReceipt ?? deliverManagementReceiptToSlack)(record, {
      identity: dependencies.identity,
      ...(dependencies.platformEnv ? { env: dependencies.platformEnv } : {}),
      agentPresence: async (agentId) =>
        (await dependencies.config.listAgents()).find(({ id }) => id === agentId)?.slackPresence,
      scheduleAction: (actionId) => getRoutineStore(dependencies.platformEnv).getScheduleAction(actionId),
      agentAppBots: () => dependencies.config.listAgentAppBots(),
      onDelivered: (deliveredRecord, delivery) => completeAgentWelcomeDelivery(
        deliveredRecord,
        delivery,
        dependencies.config,
        presentation,
        work,
      ),
    }),
    now: () => at,
  }).catch(() => undefined);
}

export async function completeSetupWithReceipt(
  setup: ManagementSetupRecord,
  result: SetupCompletion,
  authority: ManagementSetupCompletionAuthority,
  dependencies: SetupDependencies,
  at: number,
  connectionReceipt?: Pick<Parameters<typeof completeManagementSetupReceipt>[1],
    'receiptKind' | 'agentId' | 'agentName' | 'ownerKind' | 'accessLane' | 'toolkit' | 'avatarUrl'>,
): Promise<void> {
  // A wake that cannot be built leaves the notice; it never fails the setup.
  const wake = await setupWakeFor(setup, result, dependencies).catch(() => undefined);
  const initiator = connectionReceipt
    ? setup.actorUserId
    : (await dependencies.identity.getUser(setup.actorUserId))?.displayName ?? setup.actorUserId;
  await completeManagementSetupReceipt(dependencies.management, {
    setup,
    ...authority,
    ...(result.completedByUserId
      ? { completedByUserId: result.completedByUserId }
      : {}),
    ...(result.completedByMembershipId
      ? { completedByMembershipId: result.completedByMembershipId }
      : {}),
    ...(result.connectionAccountId
      ? { connectionAccountId: result.connectionAccountId }
      : {}),
    ...(result.connector ? { connector: result.connector } : {}),
    ...(result.accountLabel ? { accountLabel: result.accountLabel } : {}),
    initiator,
    at,
    ...(connectionReceipt ?? {}),
    ...(wake ? { wake } : {}),
  });
  emitManagementMetric('setup.lifecycle', {
    action: setup.action,
    outcome: 'completed',
  });
}

/**
 * The wake a finished setup queues for the Agent that asked for it, as the
 * person who finished it, or undefined when it posts its notice instead
 * (setupWakeAgent). That person must be a member of the setup's Slack
 * workspace; their access to the Agent there is checked when the wake is
 * admitted.
 */
async function setupWakeFor(
  setup: ManagementSetupRecord,
  result: SetupCompletion,
  dependencies: SetupDependencies,
): Promise<ManagementSetupWake | undefined> {
  const agent = setupWakeAgent(setup, result.completedByUserId);
  if (!agent || setup.origin.kind !== 'slack') return undefined;
  const person = await dependencies.identity.getUser(setup.actorUserId);
  if (!person || person.slackTeamId !== setup.origin.workspaceId) return undefined;
  const keyed = setup.action === 'api_credential' || setup.action === 'mcp_credentials';
  // An MCP key is saved only once the server answered with it.
  const check = setup.action === 'mcp_credentials' ? 'ok' : result.check;
  const completion: SetupWakeCompletion = keyed
    ? { kind: 'key', ...(check ? { check } : {}), ...(result.via ? { via: result.via } : {}) }
    : { kind: 'sign_in', ...await signInAccess(setup, result, dependencies) };
  return {
    agentId: agent.agentId,
    slackUserId: person.slackUserId,
    ...(setup.origin.conversationKind ? { conversationKind: setup.origin.conversationKind } : {}),
    note: setupWakeNote({
      person: person.displayName ?? 'The person',
      connector: result.connector ?? setup.target.targetLabel,
      completion,
      connectorTools: setup.action !== 'api_credential' && setup.action !== 'api_oauth',
      toolsNotFound: await setupToolsNotFound(setup, dependencies),
      ...(isWebConversationId(setup.origin.channelId) ? { web: true } : {}),
    }),
  };
}

/**
 * The access a sign-in granted: the managed lane, or what an API connection's
 * methods allow; for an MCP step-up, the scopes it asked for beyond the
 * connection's own.
 */
async function signInAccess(
  setup: ManagementSetupRecord,
  result: SetupCompletion,
  dependencies: SetupDependencies,
): Promise<{ access?: 'read' | 'write'; added?: string[]; notGranted?: string[] }> {
  if (setup.action === 'mcp_oauth') {
    const account = (await setupConnectionEntry(setup, dependencies).catch(() => undefined))?.account;
    const asked = account?.policy.kind === 'mcp' ? stepUpAdds(account.policy.oauthScope, setup) : [];
    if (account && asked.length > 0) {
      // What the token response granted; completion records the asked scopes when it names none.
      const granted = await readMcpOAuthSignInScopes(connectionAccountOAuthRef(account.id), dependencies.settings).catch((): string[] => []);
      const added = granted.length === 0 ? asked : asked.filter((scope) => granted.includes(scope));
      const notGranted = asked.filter((scope) => !added.includes(scope));
      return { added, ...(notGranted.length > 0 ? { notGranted } : {}) };
    }
  }
  const lane = result.accessLane ?? setup.target.accessLane;
  if (lane) return { access: lane };
  if (setup.action !== 'api_oauth') return {};
  const policy = (await setupConnectionEntry(setup, dependencies).catch(() => undefined))?.account.policy;
  if (policy?.kind !== 'api') return {};
  return { access: policy.allowedMethods.every((method) => method === 'GET' || method === 'HEAD') ? 'read' : 'write' };
}

async function verifyMcpConnection(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
  ref: { agentId: string; connectionId: string; credentialRef?: string },
  principal: AuthPrincipal,
  options: ManagementSetupRoutesOptions,
  accountRevision?: number,
  oauthAttemptId?: string,
  authorizationAuthority?: OAuthAuthorizationAuthority,
): Promise<{
  connector: string;
  accountLabel?: string;
  connectionAccountId: string;
  ownerKind: 'member' | 'team';
  accessLane: 'read' | 'write';
  requiresToolReview?: boolean;
}> {
  const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
  if (!connectionAccountId) {
    throw new McpOAuthError('connection_missing', 'OAuth connection no longer exists');
  }
  const workspaceId = await setupWorkspaceId(setup, dependencies.identity);
  const account = await findConnectionAccount(dependencies.config, connectionAccountId, workspaceId);
  const binding = account
    ? await dependencies.config.getAgentConnectionBindingForAccount(account.id)
    : undefined;
  // A pending attempt, or a step-up that kept the sign-in in use (keepsSignInUntilDone); either way fenced on revision and attempt.
  const signingIn = (candidate: ConnectionAccount) =>
    candidate.lifecycle === 'pending' || keepsSignInUntilDone(setup, candidate);
  if (!account || !signingIn(account) || account.policy.kind !== 'mcp' ||
      account.policy.authMode !== 'oauth' ||
      accountRevision !== undefined && account.revision !== accountRevision ||
      oauthAttemptId !== undefined && account.policy.oauthAttemptId !== oauthAttemptId ||
      !binding || binding.agentId !== setup.target.agentId ||
      !setupOAuthAccountMatches(setup, account, workspaceId)) {
    throw new McpOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
  }
  requireSetupOAuthAccountPermission(setup, principal, account, binding, workspaceId);
  await requireCurrentAccountOAuthAuthorization(dependencies, authorizationAuthority, ref);
  const validated = validateMcpUrl(account.policy.url);
  if (!validated.ok) throw new Error('blocked_url');
  const authorizeRequest = async () => {
    const current = await findConnectionAccount(dependencies.config, connectionAccountId, workspaceId);
    const currentBinding = current
      ? await dependencies.config.getAgentConnectionBindingForAccount(current.id)
      : undefined;
    if (!current || !signingIn(current) || current.policy.kind !== 'mcp' ||
        current.policy.authMode !== 'oauth' ||
        !sameMcpServerUrl(current.policy.url, validated.url) ||
        (accountRevision !== undefined && current.revision !== accountRevision) ||
        (oauthAttemptId !== undefined && current.policy.oauthAttemptId !== oauthAttemptId) ||
        currentBinding?.agentId !== setup.target.agentId) {
      throw new McpOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
    }
    requireSetupOAuthAccountPermission(setup, principal, current, currentBinding, workspaceId);
    await requireCurrentAccountOAuthAuthorization(dependencies, authorizationAuthority, ref);
  };
  const bearer = await (options.resolveMcpOAuthToken ?? resolveMcpOAuthAccessToken)(
    { ref, serverUrl: validated.url },
    {
      ...mcpOAuthDependencies(dependencies),
      // A step-up's new token that can't be used fails the check without being deleted or demoting the
      // connection, so the callback can put the earlier sign-in back.
      ...(keepsSignInUntilDone(setup, account) ? { keepUnusableAuthorization: true as const } : {}),
    },
  );
  const headers = buildMcpRequestHeaders('oauth', { bearer, headers: {} });
  const discoveryInput = {
    id: account.id,
    url: validated.url,
    transport: account.policy.transport,
    headers,
    authorizeRequest,
    grantedTools: account.policy.allowedTools,
  };
  await authorizeRequest();
  const discovery = await (options.discoverMcp ?? discoverMcpTools)(discoveryInput);
  await authorizeRequest();
  const identity = await (options.identifyMcp ?? discoverMcpConnectionIdentity)({
    ...discoveryInput,
    ...(account.policy.presetId ? { presetId: account.policy.presetId } : {}),
  }).catch(() => undefined);
  const allowedTools = allowedToolsAfterMcpDiscovery(account.policy, discovery.tools);
  const requiresToolReview = isMcpToolReviewRequired(account.policy);
  requireSetupOAuthAccountPermission(setup, principal, account, binding, workspaceId);
  await requireCurrentAccountOAuthAuthorization(dependencies, authorizationAuthority, ref);
  const ready = await markConnectionAccountReady(dependencies, { account, binding }, {
    policy: { ...withListing(account.policy, discovery, (options.now ?? Date.now)()), allowedTools },
    ...(identity ? { identity } : {}),
  }, setup.origin.kind);
  return {
    connector: setup.target.targetLabel,
    connectionAccountId: ready.id,
    ownerKind: ready.ownerKind,
    accessLane: catalogAccountAccessLane(ready, setup.scopes),
    ...(requiresToolReview ? { requiresToolReview: true } : {}),
    ...(identity?.accountName || identity?.workspaceName
      ? { accountLabel: identity.accountName ?? identity.workspaceName }
      : {}),
  };
}

async function assertExactTarget(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
): Promise<void> {
  if (setup.target.kind === 'provider_credential') {
    const providerId = setup.target.provider as ProviderKeyId;
    const source = (await describeProviderKeySources(
      dependencies.platformEnv,
      dependencies.settings,
    ))[providerId];
    const revision = await installationModelCredentialVersion(providerId, dependencies.platformEnv, dependencies.settings);
    if (source === 'env' || revision !== setup.target.expectedRevision ||
        (setup.target.replacement ? source !== 'stored' : source !== 'missing')) {
      throw new Error('target_changed');
    }
    return;
  }
  if (setup.target.kind === 'api_connection' || setup.target.kind === 'mcp_connection') {
    await currentSetupConnection(setup, dependencies);
    return;
  }
  const agent = await currentSetupAgent(setup, dependencies.config);
  if (setup.target.kind === 'catalog_connection') {
    const preset = setup.target.presetId
      ? resolveConnectorCatalogPreset(setup.target.presetId)
      : undefined;
    if (!preset || 'managedToolkit' in preset || preset.name !== setup.target.targetLabel) {
      throw new Error('target_changed');
    }
  } else {
    // A repository grant lives in the Agent config, so this setup still pins the Agent's revision.
    const repository = agent.repositories.find(({ id }) => id === setup.target.repositoryId);
    if (agent.revision !== setup.target.expectedRevision || !repository ||
        repository.fullName !== setup.target.targetLabel) throw new Error('target_changed');
  }
}

async function currentSetupAgent(
  setup: ManagementSetupRecord,
  config: ConfigStore,
): Promise<CustomAgentConfig> {
  if (!setup.target.agentId) throw new Error('target_changed');
  const agent = await config.getAgent(setup.target.agentId);
  if (agent.lifecycle === 'archived') throw new Error('target_changed');
  return agent;
}

/** The connection account a management setup froze, unchanged since, on its live Agent. */
async function currentSetupConnection(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
): Promise<AgentConnectionEntry & { agent: CustomAgentConfig }> {
  const agent = await currentSetupAgent(setup, dependencies.config);
  const listed = await setupConnectionLists(setup, dependencies);
  const entry = listed && setupConnectionTarget(setup, agent, listed.accounts, listed.bindings);
  if (!entry) throw new Error('target_changed');
  return { agent, ...entry };
}

/** The setup's connection on its Agent as the requesting member manages it, if it is still there. */
async function setupConnectionEntry(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
): Promise<AgentConnectionEntry | undefined> {
  const listed = await setupConnectionLists(setup, dependencies);
  return listed && findSetupConnection(setup, listed.accounts, listed.bindings);
}

async function setupConnectionLists(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
): Promise<{ accounts: ConnectionAccount[]; bindings: AgentConnectionBinding[] } | undefined> {
  const workspaceId = await setupWorkspaceId(setup, dependencies.identity);
  if (!workspaceId || !setup.target.agentId) return undefined;
  const [accounts, bindings] = await Promise.all([
    dependencies.config.listConnectionAccounts(workspaceId),
    dependencies.config.listAgentConnectionBindings(setup.target.agentId),
  ]);
  return { accounts, bindings };
}

async function setupWorkspaceId(
  setup: ManagementSetupRecord,
  identity: SetupDependencies['identity'],
): Promise<string | undefined> {
  if (setup.origin.kind === 'slack') return setup.origin.workspaceId;
  const organization = await identity.getOrganization();
  return organization?.id === setup.organizationId ? organization.slackTeamId ?? undefined : undefined;
}

/** Saves a typed key by the one save rule (typed-key.ts). */
async function saveSetupKey(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
  entry: AgentConnectionEntry,
  credential: TypedKey,
  check: TypedKeyCheck,
): Promise<TypedKeySave> {
  const { saveTypedKey } = await import('./typed-key.ts');
  try {
    return await saveTypedKey(dependencies, entry, credential, check, {
      surface: setup.origin.kind,
      retired: () => setupCredentialWasRetired(setup, dependencies),
      taken: dependencies.keyFence?.taken,
      now: Date.now(),
    });
  } catch (error) {
    // Another write moved the account during the check without changing what
    // the setup writes, so the same link can save the key on the next try.
    if (error instanceof ConnectionAccountRevisionConflictError && !await setupTargetChanged(setup, dependencies)) {
      throw new SetupSaveRaceError();
    }
    throw error;
  }
}

/**
 * A key whose check did not answer 2xx, for a connection with no working key:
 * saved unused beside its reason, so the page says so and the person can try
 * another key on it. A connection that became ready meanwhile keeps its key.
 */
async function holdSetupKey(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
  entry: AgentConnectionEntry,
  credential: TypedKey,
  reason: ConnectionReason,
  changes: Partial<Pick<ConnectionAccount, 'policy'>>,
  host: string,
): Promise<never> {
  const saved = await saveSetupKey(setup, dependencies, entry, credential, { ok: false, reason, changes });
  throw saved.kind === 'pending' ? new SetupKeyPendingError(host, saved.reason) : new SetupCheckFailedError(reason, true);
}

class SetupSaveRaceError extends Error {
  constructor() {
    super('setup_failed');
  }
}

/** A catalog setup's MCP discovery failure, by classifyMcpError's class. */
type SetupMcpDiscoveryCode = 'mcp_connection_failed' | `mcp_${Exclude<McpErrorCode, 'mcp_connection_failed'>}`;

/** Setup could not list an MCP server's tools. The code names the class of failure, never the server's words. */
class SetupMcpDiscoveryError extends Error {
  readonly code: SetupMcpDiscoveryCode;

  constructor(cause: unknown) {
    const kind = classifyMcpError(cause);
    const code = kind === 'mcp_connection_failed' ? kind : `mcp_${kind}` as const;
    super(code);
    this.code = code;
  }
}

/** The setups whose page asks the person to type a secret. */
const KEY_FORM_ACTIONS: ReadonlySet<ManagementSetupRecord['action']> = new Set([
  'provider_credential',
  'api_credential',
  'mcp_credentials',
  'api_oauth_custom',
]);

/** Whether what the setup writes changed since the link was made; a failed read counts as unchanged. */
async function setupTargetChanged(setup: ManagementSetupRecord, dependencies: SetupDependencies): Promise<boolean> {
  try {
    await assertExactTarget(setup, dependencies);
    return false;
  } catch (error) {
    return safeFailureCode(error) === 'target_changed';
  }
}

/**
 * Whether the account's secret slot stopped serving the setup's credential
 * policy. A rename keeps the slot, so a newer credential saved there survives.
 */
async function setupCredentialWasRetired(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
): Promise<boolean | undefined> {
  try {
    const entry = await setupConnectionEntry(setup, dependencies);
    return !entry || !connectionSetupBindingHolds(entry, setup.target.credentialBinding);
  } catch {
    return undefined;
  }
}

function catalogSetupConnectionId(
  setup: ManagementSetupRecord,
  ownerKind: 'member' | 'team',
  membershipId: string,
): string {
  const base = setup.target.connectionId;
  if (!base?.startsWith('connection_')) throw new Error('target_changed');
  const suffix = createHash('sha256')
    .update(`${base}:${ownerKind}:${ownerKind === 'member' ? membershipId : 'workspace'}`)
    .digest('hex')
    .slice(0, 32);
  return `connection_${suffix}`;
}

async function beginRepositorySetup(
  c: Context,
  setup: ManagementSetupRecord,
  fields: Record<string, string>,
  principal: AuthPrincipal,
  dependencies: SetupDependencies,
): Promise<Response> {
  const github = await getGithubConnection(dependencies.settings, dependencies.platformEnv);
  if (github.mode === 'app') {
    return c.redirect(
      `/setup/${encodeURIComponent(setup.setupOperationId)}/repository/finish`,
      303,
    );
  }
  // The host owns the platform GitHub App; an installation connects GitHub in Admin, never with its own App.
  if (deploymentServesManyInstallations(dependencies.platformEnv)) throw new Error('github_not_connected');
  requirePermission(principal, 'admin.configure');
  const org = fields.organization?.trim() ?? '';
  if (org && !GITHUB_OWNER_PATTERN.test(org)) throw new Error('invalid_organization');
  const state = randomCapability();
  await dependencies.settings.setSetting(githubSetupStateKey(setup.setupOperationId), digest(state));
  const suffix = randomUUID().replaceAll('-', '').slice(0, 6).toLowerCase();
  const origin = requestOrigin(c);
  const base = org
    ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new`
    : 'https://github.com/settings/apps/new';
  const manifest = {
    name: `chickpea-${suffix}`,
    url: origin,
    redirect_url: `${origin}/setup/${encodeURIComponent(setup.setupOperationId)}/github/callback`,
    setup_url: `${origin}/setup/${encodeURIComponent(setup.setupOperationId)}/repository/finish`,
    public: false,
    default_permissions: {
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      metadata: 'read',
      actions: 'write',
    },
  };
  return c.html(renderGithubManifestPost(`${base}?state=${state}`, manifest));
}

function apiOAuthDependencies(dependencies: SetupDependencies): ApiOAuthDependencies {
  return {
    settings: dependencies.settings,
    validateConnection: async (ref, provider, accountRevision) => {
      const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
      const account = connectionAccountId
        ? await findConnectionAccount(dependencies.config, connectionAccountId)
        : undefined;
      if (!account || account.lifecycle === 'revoked' || account.policy.kind !== 'api' ||
          account.policy.oauthProvider !== provider ||
          !isValidApiOAuthConnectionPolicy(account.policy)) return false;
      if (accountRevision !== undefined && account.revision !== accountRevision) {
        throw new ApiOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
      }
      return true;
    },
  };
}

function mcpOAuthDependencies(
  dependencies: SetupDependencies,
  validateAuthorization = false,
): McpOAuthDependencies {
  return {
    settings: dependencies.settings,
    ...mcpOAuthLifecycleDependencies(dependencies.config, dependencies.settings),
    refreshTelemetry: { trigger: 'admin' },
    ...(validateAuthorization
      ? {
          validateAuthorization: (
            authority: OAuthAuthorizationAuthority | undefined,
            ref: { agentId: string; connectionId: string },
          ) => accountOAuthAuthorizationIsCurrent(dependencies, authority, ref),
        }
      : {}),
    validateConnection: async (ref, serverUrl, accountRevision, oauthAttemptId) => {
      const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
      const account = connectionAccountId
        ? await findConnectionAccount(dependencies.config, connectionAccountId)
        : undefined;
      if (!account || account.lifecycle === 'revoked' || account.policy.kind !== 'mcp' ||
          account.policy.authMode !== 'oauth') return false;
      if (!sameMcpServerUrl(account.policy.url, serverUrl)) return false;
      if (accountRevision !== undefined && account.revision !== accountRevision) {
        throw new McpOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
      }
      if (oauthAttemptId !== undefined && account.policy.oauthAttemptId !== oauthAttemptId) {
        throw new McpOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
      }
      return true;
    },
    onAuthorizationCancelled: async (
      ref, serverUrl, accountRevision, oauthAttemptId,
    ) => {
      const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
      if (!connectionAccountId) return;
      if (await markCancelledMcpOAuthAccount(dependencies.config, {
        connectionAccountId, serverUrl,
        ...(accountRevision !== undefined ? { accountRevision } : {}),
        ...(oauthAttemptId ? { oauthAttemptId } : {}),
      })) return;
      // A declined step-up: its attempt left the account ready, and the current sign-in stays.
      const account = await findConnectionAccount(dependencies.config, connectionAccountId);
      if (account?.lifecycle === 'ready' && account.policy.kind === 'mcp' && account.policy.authMode === 'oauth' &&
          sameMcpServerUrl(account.policy.url, serverUrl) && account.revision === accountRevision &&
          account.policy.oauthAttemptId === oauthAttemptId) return;
      throw new McpOAuthError(
        'oauth_attempt_superseded', 'OAuth attempt was superseded',
      );
    },
  };
}

async function findConnectionAccount(
  config: ConfigStore,
  connectionAccountId: string,
  workspaceId?: string,
): Promise<ConnectionAccount | undefined> {
  if (workspaceId) {
    return (await config.listConnectionAccounts(workspaceId)).find(
      ({ id }) => id === connectionAccountId,
    );
  }
  for (const installation of await config.listWorkspaceInstallations()) {
    const account = (await config.listConnectionAccounts(installation.workspaceId)).find(
      ({ id }) => id === connectionAccountId,
    );
    if (account) return account;
  }
  return undefined;
}

async function requireBrowserSetup(
  c: Context,
  dependencies: SetupDependencies,
  setupId: string,
  principal: AuthPrincipal,
  at: number,
): Promise<ManagementSetupRecord | undefined> {
  const setup = await browserSetup(c, dependencies.management, setupId, principal, at);
  if (setup?.target.agentId && setup.status !== 'completed') {
    try {
      const agent = await dependencies.config.getAgent(setup.target.agentId);
      requireAgentEdit(principal, agent);
    } catch (error) {
      if (error instanceof AuthorizationError || error instanceof UnknownAgentError) return undefined;
      throw error;
    }
  }
  return setup;
}

async function browserSetup(
  c: Context,
  management: ManagementStore,
  setupId: string,
  principal: AuthPrincipal,
  at: number,
): Promise<ManagementSetupRecord | undefined> {
  const session = setupSession(c, setupId);
  if (!session) return undefined;
  const setup = await management.getSetup(setupId, at);
  if (!setup) return undefined;
  if (setup.action === 'managed_connection') {
    const sessionAuthorized = setup.status === 'completed'
      ? CAPABILITY_PATTERN.test(session)
      : managedSetupSessionMatches(setup, session);
    return !principal.machine && principal.organizationId === setup.organizationId &&
        connectorLinkIsFor(principal, setup) && sessionAuthorized
      ? setup
      : undefined;
  }
  if (setup.action === 'catalog_connection') {
    return !principal.machine && principal.organizationId === setup.organizationId &&
        connectorLinkIsFor(principal, setup) && sessionMatches(setup, session)
      ? setup
      : undefined;
  }
  return principalMatchesSetup(principal, setup) && sessionMatches(setup, session)
    ? setup
    : undefined;
}

type ManagedTerminalReason = Extract<Awaited<ReturnType<typeof pollManagedAuthorizationFlow>>, { status: 'terminal' }>['reason'];

/**
 * Every code a failed setup stores, which its setup.lifecycle metric counts
 * as its reason. management/telemetry.ts lists each one by this type, so a
 * code added here and not there fails to compile.
 */
export type SetupFailureCode =
  | ConnectionReasonCode
  | McpOAuthError['code']
  | ManagementError['code']
  | SetupMcpDiscoveryCode
  | 'setup_failed'
  | 'target_changed'
  | 'managed_provider_unavailable'
  | 'validation_failed'
  | 'invalid_state'
  | 'managed_sign_in_mix_refused'
  | `managed_authorization_${ManagedTerminalReason}`
  | 'catalog_setup_required'
  | 'authorization_cancelled'
  | 'tool_access_review_required';

async function markSetupFailure(
  setup: ManagementSetupRecord,
  c: Context,
  management: ManagementStore,
  code: SetupFailureCode,
  at: number,
): Promise<void> {
  const session = setupSession(c, setup.setupOperationId);
  if (!session) return;
  if (setup.action === 'managed_connection') {
    emitManagementMetric('setup.lifecycle', {
      action: setup.action,
      outcome: 'failed',
      reason: code,
    });
    return;
  }
  await management.failSetup(
    setup.setupOperationId,
    digest(session),
    code,
    at,
  ).catch(() => undefined);
  emitManagementMetric('setup.lifecycle', {
    action: setup.action,
    outcome: 'failed',
    reason: code,
  });
}

async function renderSetupSummary(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
  input: {
    failure?: string | undefined;
    destination?: SetupDestination | undefined;
    kept?: boolean;
    pending?: boolean;
    oauthApp?: OAuthAppPage | undefined;
    clientCredentials?: ClientCredentialsPage | undefined;
    authorizationCode?: AuthorizationCodePage | undefined;
  } = {},
): Promise<string> {
  const team = await setupWorkspaceName(setup, dependencies);
  const workspace = team ? `Chickpea for ${team}` : 'Chickpea delegated setup';
  if (input.authorizationCode) {
    return renderAuthorizationCodePage(setup, input.authorizationCode, workspace,
      input.failure ?? (setup.status === 'failed' ? authorizationCodeFailureText(setup) : undefined));
  }
  const failure = input.failure ?? (setup.status === 'failed'
    ? storedFailureText(setup, input.kept === true, input.pending === true)
    : undefined);
  if (input.oauthApp) return renderOAuthAppPage(setup, input.oauthApp, workspace, failure);
  if (input.clientCredentials) return renderClientCredentialsPage(setup, input.clientCredentials, workspace, failure);
  const action = setup.action === 'api_oauth' || setup.action === 'mcp_oauth' ||
      setup.action === 'repository_access'
    ? 'authorize'
    : 'complete';
  const fields = setup.action === 'repository_access'
    ? '<label>GitHub organization (optional)<input name="organization" autocomplete="organization"></label>'
    : input.destination?.basic
      ? basicSetupFields(input.destination.basic)
      : input.destination?.kind === 'api' && input.destination.parts
        ? keyPartSetupFields(input.destination.parts, input.destination.layout ?? '')
      : input.destination?.kind === 'mcp' && input.destination.serverUrl
        ? serverUrlSetupField(input.destination.origin)
      // A key that goes in the query is a key, whatever header its legacy fields name.
      : (setup.target.formFields ?? []).map((field) => setupField(field, input.destination?.queryParam === undefined ? undefined : 'Key')).join('');
  const heading = replacesKey(setup)
    ? `Replace the ${setup.target.targetLabel} key`
    : `Connect ${setup.target.targetLabel}`;
  const replacing = !setup.target.replacement ? ''
    : replacesKey(setup)
      ? '<p class="warning">Chickpea checks the new key before it replaces the current one. If the check fails, nothing changes.</p>'
      : '<p class="warning">This will replace the currently connected credential.</p>';
  return renderSetupPanelPage({
    title: heading,
    surface: 'setup-summary',
    content: `<p class="eyebrow">${escapeHtml(workspace)}</p>
    <h1>${escapeHtml(heading)}</h1>
    <dl><div><dt>Provider</dt><dd>${escapeHtml(setup.target.provider)}</dd></div>
    <div><dt>Target</dt><dd>${escapeHtml(setup.target.agentName ?? setup.target.targetLabel)}</dd></div>
    <div><dt>Requested access</dt><dd>${escapeHtml(setup.scopes.join(', ') || 'Provider default')}</dd></div>
    ${input.destination ? destinationRows(input.destination) : ''}</dl>
    ${replacing}
    ${failure ? `<p class="error">${escapeHtml(failure)}</p>` : ''}
    <form method="post" action="/setup/${encodeURIComponent(setup.setupOperationId)}/${action}" autocomplete="off">
      ${fields}<button type="submit">Continue</button>
    </form>`,
  });
}

/** What the setup page shows for a sign-in with an OAuth app the person registered with the service. */
interface OAuthAppPage {
  serverUrl: string;
  /** The callback this page's sign-in sends, which the app must list. */
  redirectUri: string;
  clientId?: string;
  /** The authorization server the app is registered at; the sign-in refuses any other. */
  issuer?: string;
  /** Where the app's secret goes, when that is another host than the issuer's. */
  tokenEndpointHost?: string;
  secretSaved: boolean;
  /** Why a sign-in just asked for the app. */
  requirement?: McpOAuthClientRequirement;
}

/**
 * The scope an MCP sign-in asks for: the connection's own, exactly as set,
 * plus any a step-up link added (service.ts `stepUpScopes`), which the page
 * shows as its requested access. Any other link's scopes are the
 * connection's own, so it asks for what it always did.
 */
export function mcpSignInScope(
  oauthScope: string | undefined,
  setup: Pick<ManagementSetupRecord, 'scopes'>,
): string | undefined {
  const added = stepUpAdds(oauthScope, setup);
  return added.length === 0 ? oauthScope : [...scopeTokens(oauthScope), ...added].join(' ');
}

/** The scopes a setup's link asks for beyond the connection's own: none, unless it is a step-up. */
function stepUpAdds(oauthScope: string | undefined, setup: Pick<ManagementSetupRecord, 'scopes'>): string[] {
  const own = scopeTokens(oauthScope);
  return [...new Set(setup.scopes.filter((scope) => !own.includes(scope)))];
}

function scopeTokens(scope: string | undefined): string[] {
  return scope?.trim().split(/\s+/).filter(Boolean) ?? [];
}

/**
 * A step-up on a working sign-in: the link adds scopes to the connection's
 * own, and the connection is ready. Its current sign-in stays in use until
 * the new one lands, as a checked key replacement keeps its key, so a
 * declined or abandoned step-up leaves the connection as it was. The attempt
 * is fenced on the account's revision and attempt as they are now.
 */
function keepsSignInUntilDone(setup: Pick<ManagementSetupRecord, 'action' | 'scopes'>, account: ConnectionAccount): boolean {
  return setup.action === 'mcp_oauth' && account.lifecycle === 'ready' && account.policy.kind === 'mcp' &&
    account.policy.authMode === 'oauth' && stepUpAdds(account.policy.oauthScope, setup).length > 0;
}

/**
 * A step-up's earlier sign-in, read before its callback replaces it, so a
 * failure after the replacement puts it back. Undefined for any other
 * sign-in, which replaces nothing that works.
 */
async function keptSignInRecord(
  setup: ManagementSetupRecord,
  state: string,
  dependencies: SetupDependencies,
): Promise<{ ref: McpSecretRef; previous: string; replacedBy?: string } | undefined> {
  if (setup.action !== 'mcp_oauth') return undefined;
  const ref = mcpOAuthReturnRefFromState(state);
  const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
  const account = connectionAccountId ? await findConnectionAccount(dependencies.config, connectionAccountId) : undefined;
  if (!account || !keepsSignInUntilDone(setup, account)) return undefined;
  const previous = await readMcpOAuthTokenRecord(ref, dependencies.settings);
  return previous === undefined ? undefined : { ref, previous };
}

/** The one callback a setup page's sign-ins return to, on the origin the page was opened at. */
function oauthCallbackUrl(c: Context): string {
  return `${requestOrigin(c)}/oauth/callback`;
}

/**
 * The person's own OAuth app for an MCP sign-in setup, as its page shows it:
 * the app saved with the connection, or, after a sign-in found it needs one,
 * the authorization server it found. Undefined when the sign-in uses a
 * client Chickpea gets itself. Never its secret.
 */
async function setupOAuthApp(
  c: Context,
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
  found: { issuer?: string; tokenEndpointHost?: string; clientId?: string; requirement?: McpOAuthClientRequirement } = {},
): Promise<OAuthAppPage | undefined> {
  if (setup.action !== 'mcp_oauth') return undefined;
  const account = (await setupConnectionEntry(setup, dependencies).catch(() => undefined))?.account;
  if (account?.policy.kind !== 'mcp' || account.policy.authMode !== 'oauth') return undefined;
  const saved = await readRegisteredMcpOAuthClient(connectionAccountOAuthRef(account.id), dependencies.settings)
    .catch(() => undefined);
  if (!saved && !found.requirement && !found.issuer) return undefined;
  const issuer = found.issuer ?? saved?.issuer;
  const tokenEndpointHost = found.tokenEndpointHost ?? (found.issuer === undefined ? saved?.tokenEndpointHost : undefined);
  const clientId = found.clientId ?? saved?.clientId;
  // A saved secret goes only with its own issuer, and never to a server that refused it.
  const secretSaved = saved?.secretSaved === true && found.requirement !== 'secret_required' &&
    (found.issuer === undefined || (saved.issuer !== undefined && sameUrl(saved.issuer, found.issuer)));
  return {
    serverUrl: account.policy.url,
    redirectUri: oauthCallbackUrl(c),
    ...(clientId ? { clientId } : {}),
    ...(issuer ? { issuer } : {}),
    ...(tokenEndpointHost ? { tokenEndpointHost } : {}),
    secretSaved,
    ...(found.requirement ? { requirement: found.requirement } : {}),
  };
}

function sameUrl(left: string, right: string): boolean {
  return URL.canParse(left) && URL.canParse(right) && new URL(left).href === new URL(right).href;
}

/**
 * The app the person entered on the page: its client ID, the secret if they
 * typed one, and the authorization server the page showed them. Undefined
 * when the page took no app; `invalid` when what they typed can't be sent.
 */
function oauthAppFields(fields: Record<string, string>): RegisteredMcpOAuthClientInput | 'invalid' | undefined {
  if (fields.clientId === undefined) return undefined;
  const clientId = fields.clientId.trim();
  const clientSecret = fields.clientSecret?.trim() || undefined;
  const issuer = fields.issuer?.trim() || undefined;
  const tokenHost = fields.tokenHost?.trim() || undefined;
  if (!validOAuthClientCredential(clientId, MAX_OAUTH_CLIENT_ID_LENGTH) ||
      (clientSecret !== undefined && !validOAuthClientCredential(clientSecret, MAX_OAUTH_CLIENT_SECRET_LENGTH)) ||
      (issuer !== undefined && !URL.canParse(issuer)) ||
      (tokenHost !== undefined && tokenHost.length > 253)) return 'invalid';
  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    ...(issuer ? { expectedIssuer: issuer } : {}),
    ...(tokenHost ? { expectedTokenEndpointHost: tokenHost } : {}),
  };
}

/** Why the page asks for the app now, for the authorization server at `host`. */
function oauthAppRequirementText(
  requirement: McpOAuthClientRequirement,
  label: string,
  host: string,
  tokenHost: string | undefined,
): string {
  switch (requirement) {
    case 'no_registration': return `${host} doesn't let Chickpea register itself, so ${label} needs an OAuth app you register there.`;
    case 'confirm_issuer': return `${label} signs in at ${host}. Check that is where you registered the app, enter its client secret again if it has one, then continue.`;
    case 'issuer_changed': return `${label} now signs in at ${host}. Enter the app you registered there.`;
    case 'confirm_token_endpoint': return `${label}'s sign-in sends the app's client secret to ${tokenHost ?? host}. Check that it belongs to the service, enter the client secret again, then continue.`;
    case 'secret_required': return `${host} needs the app's client secret.`;
  }
}

/** An issuer as the page names it: its host, and its path when it has one, which picks the tenant on a shared host. */
function issuerDisplay(issuer: string): string | undefined {
  if (!URL.canParse(issuer)) return undefined;
  const url = new URL(issuer);
  return url.host + (url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, ''));
}

function renderOAuthAppPage(setup: ManagementSetupRecord, app: OAuthAppPage, workspace: string, failure: string | undefined): string {
  const label = setup.target.targetLabel;
  const host = app.issuer ? issuerDisplay(app.issuer) : undefined;
  const notice = app.requirement && host
    ? oauthAppRequirementText(app.requirement, label, host, app.tokenEndpointHost)
    : undefined;
  const heading = `Connect ${label}`;
  const secretHint = app.secretSaved
    ? 'A secret is saved for this app. Leave this blank to keep it.'
    : 'Leave this blank if the app has no secret.';
  return renderSetupPanelPage({
    title: heading,
    surface: 'setup-oauth-app',
    content: `<p class="eyebrow">${escapeHtml(workspace)}</p>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(label)} signs in with an OAuth app you register with the service. Give the app the redirect URI below, then enter its client ID, and its client secret if it has one.</p>
    <dl><div><dt>MCP server</dt><dd>${escapeHtml(app.serverUrl)}</dd></div>
    ${host ? `<div><dt>Signs in at</dt><dd>${escapeHtml(host)}</dd></div>` : ''}
    ${app.tokenEndpointHost ? `<div><dt>Client secret goes to</dt><dd>${escapeHtml(app.tokenEndpointHost)}</dd></div>` : ''}
    <div><dt>Target</dt><dd>${escapeHtml(setup.target.agentName ?? label)}</dd></div>
    <div><dt>Requested access</dt><dd>${escapeHtml(setup.scopes.join(', ') || 'Provider default')}</dd></div></dl>
    ${notice ? `<p class="warning">${escapeHtml(notice)}</p>` : ''}
    ${failure ? `<p class="error">${escapeHtml(failure)}</p>` : ''}
    <form method="post" action="/setup/${encodeURIComponent(setup.setupOperationId)}/authorize" autocomplete="off">
      <label>Redirect URI<input id="oauth-redirect-uri" type="text" value="${escapeHtml(app.redirectUri)}" readonly spellcheck="false"></label>
      <button type="button" id="oauth-redirect-copy">Copy redirect URI</button>
      ${app.issuer ? `<input type="hidden" name="issuer" value="${escapeHtml(app.issuer)}">` : ''}
      ${app.tokenEndpointHost ? `<input type="hidden" name="tokenHost" value="${escapeHtml(app.tokenEndpointHost)}">` : ''}
      <label>Client ID<input type="text" name="clientId" value="${escapeHtml(app.clientId ?? '')}" required autocomplete="off" spellcheck="false"></label>
      <label>Client secret<input type="password" name="clientSecret" autocomplete="off" spellcheck="false" aria-describedby="oauth-secret-hint"></label>
      <p id="oauth-secret-hint">${escapeHtml(secretHint)}</p>
      <button type="submit">Continue</button>
    </form>
    ${REDIRECT_COPY_SCRIPT}`,
  });
}

/**
 * What a custom API's client-credentials page shows before any secret is
 * typed: where the token goes, where the secret goes, and, when the token
 * URL is on none of the API's domains, that it isn't part of the API.
 */
interface ClientCredentialsPage {
  /** Every URL prefix the token is sent to. */
  tokenSentTo: string[];
  methods: string[];
  /** Where the secret goes; absent when the issuer's details couldn't be read. */
  tokenEndpoint?: string;
  issuer?: string;
  /** The token URL's host, when it is on none of the API's domains. */
  foreignHost?: string;
  clientId?: string;
  audience?: string;
  replacing: boolean;
}

async function setupClientCredentialsPage(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
): Promise<ClientCredentialsPage | undefined> {
  if (setup.action !== 'api_oauth_custom') return undefined;
  const account = (await setupConnectionEntry(setup, dependencies).catch(() => undefined))?.account;
  if (account?.policy.kind !== 'api' || !isCustomSignIn(account.policy) ||
      customSignInGrant(account.policy) !== 'client_credentials') return undefined;
  const { policy } = account;
  const custom = await import('../config/api-oauth-custom.ts');
  const saved = await custom.readCustomApiOAuthClient(dependencies.settings, account.id).catch(() => undefined);
  const endpoint = await custom.clientCredentialsTokenEndpoint(policy.oauthServer, dependencies.tokenFetch).catch(() => undefined);
  const tokenHost = endpoint ? new URL(endpoint.tokenEndpoint).host : undefined;
  const apiHosts = connectionUrlPrefixes(policy).map((prefix) => new URL(prefix).host);
  const clientId = saved?.clientInformation.client_id;
  return {
    tokenSentTo: connectionUrlPrefixes(policy),
    methods: policy.allowedMethods.map((method) => method.toUpperCase()),
    ...(endpoint ? { tokenEndpoint: endpoint.tokenEndpoint } : {}),
    ...(policy.oauthServer?.issuer ? { issuer: policy.oauthServer.issuer } : {}),
    ...(tokenHost && !apiHosts.some((host) => sameRegistrableDomain(host, tokenHost)) ? { foreignHost: tokenHost } : {}),
    ...(clientId ? { clientId } : {}),
    ...(policy.oauthServer?.audience ? { audience: policy.oauthServer.audience } : {}),
    replacing: account.lifecycle === 'ready',
  };
}

/** Second-level labels under which a two-letter country code registers names, as example.co.uk does. */
const COUNTRY_SECOND_LEVELS = new Set(['ac', 'co', 'com', 'edu', 'gov', 'go', 'ne', 'net', 'or', 'org']);

/** Domains whose subdomains belong to different customers: each host under one is its own domain. */
const SHARED_HOSTING = new Set([
  'amazonaws.com', 'appspot.com', 'azure-api.net', 'azurecontainerapps.io', 'azurestaticapps.net', 'azurewebsites.net',
  'cloudapp.azure.com', 'cloudfront.net', 'cloudfunctions.net', 'deno.dev', 'elasticbeanstalk.com', 'firebaseapp.com',
  'fly.dev', 'github.io', 'glitch.me', 'herokuapp.com', 'hf.space', 'netlify.app', 'ngrok-free.app', 'ngrok.io', 'on.aws',
  'ondigitalocean.app', 'onrender.com', 'pages.dev', 'r2.dev', 'railway.app', 'replit.app', 'run.app', 'supabase.co',
  'vercel.app', 'web.app', 'windows.net', 'workers.dev',
]);

/**
 * Whether two hosts share a registrable domain, read without a public
 * suffix list: the last two labels, or three under a country code's usual
 * second level. A host on a shared hosting domain is its own domain, so two
 * customers there never read as one service.
 */
function sameRegistrableDomain(left: string, right: string): boolean {
  const registrable = (host: string) => {
    const lower = host.toLowerCase().replace(/:\d+$/, '');
    const labels = lower.split('.');
    if (labels.length < 2 || /^\d+$/.test(labels.at(-1)!) || host.startsWith('[')) return lower;
    if ([...SHARED_HOSTING].some((suffix) => lower.endsWith(`.${suffix}`))) return lower;
    const tld = labels.at(-1)!;
    const keep = tld.length === 2 && labels.length >= 3 && COUNTRY_SECOND_LEVELS.has(labels.at(-2)!) ? 3 : 2;
    return labels.slice(-keep).join('.');
  };
  return registrable(left) === registrable(right);
}

function renderClientCredentialsPage(setup: ManagementSetupRecord, page: ClientCredentialsPage, workspace: string, failure: string | undefined): string {
  const label = setup.target.targetLabel;
  const heading = page.replacing ? `Replace ${label}'s client secret` : `Connect ${label}`;
  const access = page.methods.every((method) => method === 'GET' || method === 'HEAD') ? 'Read only' : 'Read and write';
  const secretTo = page.tokenEndpoint ? new URL(page.tokenEndpoint) : undefined;
  const form = page.tokenEndpoint
    ? `<form method="post" action="/setup/${encodeURIComponent(setup.setupOperationId)}/complete" autocomplete="off">
      <input type="hidden" name="tokenEndpoint" value="${escapeHtml(page.tokenEndpoint)}">
      <label>Client ID<input type="text" name="clientId" value="${escapeHtml(page.clientId ?? '')}" required autocomplete="off" spellcheck="false"></label>
      <label>Client secret<input type="password" name="clientSecret" required autocomplete="off" spellcheck="false"></label>
      <button type="submit">Continue</button>
    </form>`
    : `<p class="error">${escapeHtml(`Chickpea couldn't read where ${label} gets its token, so it can't take the secret now. Try again in a few minutes.`)}</p>`;
  return renderSetupPanelPage({
    title: heading,
    surface: 'setup-oauth-app',
    content: `<p class="eyebrow">${escapeHtml(workspace)}</p>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(`${label} gets its token with the app's client ID and secret; no one signs in.`)}</p>
    <dl><div><dt>The sign-in's token is sent only to</dt><dd>${page.tokenSentTo.map(escapeHtml).join('<br>')}</dd></div>
    <div><dt>Allowed requests</dt><dd>${escapeHtml(`${access} (${page.methods.join(', ')})`)}</dd></div>
    ${page.issuer ? `<div><dt>Authorization server</dt><dd>${escapeHtml(issuerDisplay(page.issuer) ?? page.issuer)}</dd></div>` : ''}
    ${secretTo ? `<div><dt>Client secret goes to</dt><dd>${escapeHtml(secretTo.host + secretTo.pathname)}</dd></div>` : ''}
    <div><dt>Target</dt><dd>${escapeHtml(setup.target.agentName ?? label)}</dd></div>
    <div><dt>Requested access</dt><dd>${escapeHtml(setup.scopes.join(', ') || 'Provider default')}</dd></div>
    ${page.audience ? `<div><dt>Audience</dt><dd>${escapeHtml(page.audience)}</dd></div>` : ''}</dl>
    ${page.foreignHost ? `<p class="warning">${escapeHtml(`${page.foreignHost} isn't part of ${label}'s API. Check that it belongs to the service before you enter the secret.`)}</p>` : ''}
    ${page.replacing ? '<p class="warning">Chickpea checks the new secret before it replaces the current one. If the check fails, nothing changes.</p>' : ''}
    ${failure ? `<p class="error">${escapeHtml(failure)}</p>` : ''}
    ${form}`,
  });
}

/** What a failed client-credentials page says when it kept the working secret. */
const CURRENT_SECRET_KEPT = 'Your current secret is still in use.';

/** The token endpoint refused the app's client ID or secret (`invalid_client`). */
class SetupOAuthClientRejectedError extends Error {
  constructor(readonly kept: boolean) {
    super([SIGN_IN_FAILURE_TEXT.oauth_client_rejected, kept ? CURRENT_SECRET_KEPT : undefined].filter(Boolean).join(' '));
  }
}

/**
 * The client-credentials page's submit. The person's app gets a token at the
 * token endpoint the page showed, and the token reads the API by the
 * connection's stored check; then the one save rule (U4c):
 *
 * | Result         | Not ready (no working token)        | Ready                       |
 * |----------------|-------------------------------------|-----------------------------|
 * | 2xx            | ready                               | the new secret replaces it  |
 * | Anything else  | saved pending, with the reason      | the old secret stays        |
 *
 * A secret the token endpoint refused (`invalid_client`) is never saved; the
 * client ID is, so the page asks only for the secret. A connection with no
 * working token gets a new attempt before the mint, so its token is bound to
 * this setup (R8); a ready one's working token stays in use until the new
 * secret's token passes, and its rotation writes the new attempt with it.
 */
async function completeClientCredentialsSetup(
  setup: ManagementSetupRecord,
  fields: Record<string, string>,
  dependencies: SetupDependencies,
  options: ManagementSetupRoutesOptions,
): Promise<{ connector: string; check: SavedKeyCheck }> {
  const entry = await currentSetupConnection(setup, dependencies);
  const { account } = entry;
  const { policy } = account;
  if (policy.kind !== 'api' || !isCustomSignIn(policy) || customSignInGrant(policy) !== 'client_credentials') {
    throw new Error('target_changed');
  }
  const label = setup.target.targetLabel;
  const clientId = fields.clientId?.trim() ?? '';
  const clientSecret = fields.clientSecret?.trim() ?? '';
  if (!validOAuthClientCredential(clientId, MAX_OAUTH_CLIENT_ID_LENGTH) ||
      !validOAuthClientCredential(clientSecret, MAX_OAUTH_CLIENT_SECRET_LENGTH)) {
    throw new SetupFieldsError('Enter the app\'s client ID and client secret exactly as the service shows them.');
  }
  const custom = await import('../config/api-oauth-custom.ts');
  const { customTokenFailureReason } = await import('../connections/connection-reason.ts');
  const ready = account.lifecycle === 'ready';
  const tokenFailure = (error: unknown): never => {
    if (!(error instanceof custom.CustomApiTokenError)) throw error;
    if (error.failure === 'client_rejected') throw new SetupOAuthClientRejectedError(ready);
    const reason = customTokenFailureReason(error, label);
    throw new SetupAppCheckFailedError(reason, ready, appFailureText(reason, label, 'token', ready));
  };
  const endpoint = await custom.clientCredentialsTokenEndpoint(policy.oauthServer, dependencies.tokenFetch).catch(tokenFailure);
  // The secret goes only where the page showed it would.
  if (fields.tokenEndpoint === undefined || !sameUrl(fields.tokenEndpoint, endpoint.tokenEndpoint)) throw new Error('target_changed');
  const clientKey = apiOAuthSettingKeys(connectionAccountOAuthRef(account.id))[0];
  const expectedClientRaw = await dependencies.settings.getSetting(clientKey) ?? null;
  const app = (secret: boolean, method?: 'client_secret_basic' | 'client_secret_post') => custom.clientCredentialsClient({
    clientId,
    ...(secret ? { clientSecret } : {}),
    tokenEndpoint: endpoint.tokenEndpoint,
    issuer: endpoint.issuer,
    method,
  });
  // R8: a connection with no working token gets the attempt its token is bound to now, before the mint.
  const working = ready ? entry : {
    ...entry,
    account: await dependencies.config.putConnectionAccount(
      { ...account, policy: { ...policy, oauthAttemptId: randomUUID() } },
      account.revision,
    ),
  };
  const retiredAt = (revision: number) => async () => {
    try {
      const current = await setupConnectionEntry(setup, dependencies);
      return !current || current.account.revision !== revision ||
        !connectionSetupBindingHolds(current, setup.target.credentialBinding);
    } catch {
      return undefined;
    }
  };
  const save = async (input: Parameters<typeof custom.storeClientCredentialsApp>[0]['client'], token?: {
    minted: import('../config/api-oauth-custom.ts').MintedToken;
    oauthAttemptId: string;
  }, revision = working.account.revision) => {
    try {
      await custom.storeClientCredentialsApp({
        settings: dependencies.settings,
        accountId: account.id,
        expectedClientRaw,
        client: input,
        ...(token ? { token: { ...token, tokenEndpoint: endpoint.tokenEndpoint, issuer: endpoint.issuer, obtainedAt: Date.now() } } : {}),
        retired: retiredAt(revision),
      });
    } catch (error) {
      if (error instanceof custom.CustomSignInWriteRaceError || error instanceof custom.CustomSignInDestinationChangedError) {
        if (await setupTargetChanged(setup, dependencies)) throw new Error('target_changed');
        throw new SetupSaveRaceError();
      }
      throw error;
    }
  };
  const hold = async (reason: ConnectionReason, token?: Parameters<typeof save>[1], method?: 'client_secret_basic' | 'client_secret_post'): Promise<never> => {
    await save(app(true, method), token);
    await dependencies.config.putConnectionAccount({
      ...working.account,
      policy: { ...policy, oauthAttemptId: (working.account.policy as ConnectionAccountApiPolicy).oauthAttemptId!, pendingKey: (await import('./typed-key.ts')).pendingConnectionKey(reason, Date.now()) },
    }, working.account.revision);
    throw new SetupAppPendingError(reason, appFailureText(reason, label, token ? 'api' : 'token', false));
  };

  let minted: Awaited<ReturnType<typeof custom.requestClientCredentialsToken>>;
  try {
    minted = await custom.requestClientCredentialsToken({
      tokenEndpoint: endpoint.tokenEndpoint,
      clientId,
      clientSecret,
      scopes: policy.oauthScopes ?? [],
      audience: policy.oauthServer?.audience,
      resource: policy.oauthServer?.resource,
    }, { fetchFn: dependencies.tokenFetch });
  } catch (error) {
    if (ready || !(error instanceof custom.CustomApiTokenError)) return tokenFailure(error);
    // The client ID stays so the page asks only for the secret; a refused secret is never saved.
    if (error.failure === 'client_rejected') {
      await save(app(false));
      return tokenFailure(error);
    }
    return hold(customTokenFailureReason(error, label));
  }
  const attempt = ready ? randomUUID() : (working.account.policy as ConnectionAccountApiPolicy).oauthAttemptId!;
  const token = { minted: minted.token, oauthAttemptId: attempt };
  // A path stored with the link, inside the connection as it is now, is what this check reads and every later one.
  const { checkPath } = setup.target;
  const path = checkPath !== undefined && pathInsideConnection(policy, checkPath) ? checkPath : undefined;
  const checkRequest = path === undefined ? {} : { checkRequest: { method: 'GET' as const, path } };
  const target = {
    kind: 'api' as const,
    connection: checkScopeOf(policy),
    credential: minted.token.accessToken,
    ...(path === undefined ? {} : { path }),
    authorize: async () => (await currentSetupConnection(setup, dependencies)
      .catch(() => undefined))?.account.revision === working.account.revision,
  };
  const check = ready
    ? await checkReplacementKey(target, options.connectionCheck)
    : await checkConnection(target, options.connectionCheck);
  // A connection that allows no read can't be checked; the token itself shows the app works.
  if (check.kind !== 'ok' && !checkSendsNothing(policy)) {
    if (ready) throw new SetupAppCheckFailedError(check.reason, true, appFailureText(check.reason, label, 'api', true));
    return hold(check.reason, token, minted.method);
  }
  if (ready) {
    // The swap: the new attempt first, so the old token is never used after it, then the app and its token. A turn
    // that mints between the two uses the old secret under the new attempt; if that secret was revoked, the turn
    // turns the connection off, this save loses its compare-and-set, and the same link works on the next try.
    const swapped = await markConnectionAccountReady(dependencies, entry, {
      policy: { ...policy, oauthAttemptId: attempt, ...checkRequest },
    }, setup.origin.kind);
    await save(app(true, minted.method), token, swapped.revision);
  } else {
    await save(app(true, minted.method), token);
    await markConnectionAccountReady(dependencies, working, {
      policy: { ...working.account.policy as ConnectionAccountApiPolicy, ...checkRequest },
    }, setup.origin.kind);
  }
  return { connector: label, check: 'ok' };
}

/**
 * What a custom API's authorization-code page shows before any secret is
 * typed: where the token goes, where the person signs in, where the secret
 * goes, the fixed redirect URI their app must list, and, when the token URL
 * is on none of the API's domains, that it isn't part of the API.
 */
interface AuthorizationCodePage {
  /** Every URL prefix the token is sent to. */
  tokenSentTo: string[];
  methods: string[];
  /** Absent when the issuer's details couldn't be read. */
  server?: AuthorizationCodeServer;
  /** The token URL's host, when it is on none of the API's domains. */
  foreignHost?: string;
  redirectUri: string;
  clientId?: string;
  /** A secret is saved for this app at this server: a blank secret keeps it. */
  secretSaved: boolean;
  audience?: string;
  replacing: boolean;
}

/** The one callback every custom API sign-in returns to, on the origin the page was opened at (U8 C3). */
function apiOAuthCallbackUrl(c: Context): string {
  return `${requestOrigin(c)}/oauth/api/callback`;
}

async function setupAuthorizationCodePage(
  c: Context,
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
): Promise<AuthorizationCodePage | undefined> {
  if (setup.action !== 'api_oauth_custom') return undefined;
  const account = (await setupConnectionEntry(setup, dependencies).catch(() => undefined))?.account;
  if (account?.policy.kind !== 'api' || !isCustomSignIn(account.policy) ||
      customSignInGrant(account.policy) !== 'authorization_code') return undefined;
  const { policy } = account;
  const custom = await import('../config/api-oauth-custom.ts');
  const [saved, server] = await Promise.all([
    custom.readCustomApiOAuthClient(dependencies.settings, account.id).catch(() => undefined),
    custom.authorizationCodeServer(policy.oauthServer, dependencies.tokenFetch).catch(() => undefined),
  ]);
  const tokenHost = server ? new URL(server.tokenEndpoint).host : undefined;
  const apiHosts = connectionUrlPrefixes(policy).map((prefix) => new URL(prefix).host);
  const clientId = saved?.clientInformation.client_id || undefined;
  return {
    tokenSentTo: connectionUrlPrefixes(policy),
    methods: policy.allowedMethods.map((method) => method.toUpperCase()),
    ...(server ? { server } : {}),
    ...(tokenHost && !apiHosts.some((host) => sameRegistrableDomain(host, tokenHost)) ? { foreignHost: tokenHost } : {}),
    redirectUri: apiOAuthCallbackUrl(c),
    ...(clientId ? { clientId } : {}),
    secretSaved: Boolean(saved?.clientInformation.client_secret && server &&
      custom.clientBoundTo(saved, server.tokenEndpoint, policy.oauthServer)),
    ...(policy.oauthServer?.audience ? { audience: policy.oauthServer.audience } : {}),
    replacing: account.lifecycle === 'ready',
  };
}

/** A URL as a page names a place to sign in: its host and path. */
function hostAndPath(url: string): string {
  const parsed = new URL(url);
  return parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname);
}

const REDIRECT_COPY_SCRIPT = '<script nonce="setup">(function(){var input=document.getElementById("oauth-redirect-uri"),button=document.getElementById("oauth-redirect-copy");if(!input||!button)return;button.addEventListener("click",function(){var done=function(){button.textContent="Copied"};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(input.value).then(done,function(){input.select()})}else{input.select()}})})();</script>';

function renderAuthorizationCodePage(setup: ManagementSetupRecord, page: AuthorizationCodePage, workspace: string, failure: string | undefined): string {
  const label = setup.target.targetLabel;
  const heading = `Connect ${label}`;
  const access = page.methods.every((method) => method === 'GET' || method === 'HEAD') ? 'Read only' : 'Read and write';
  const { server } = page;
  const signsInAt = server ? (server.issuer ? issuerDisplay(server.issuer) ?? server.issuer : hostAndPath(server.authorizationEndpoint)) : undefined;
  const secretHint = page.secretSaved
    ? 'A secret is saved for this app. Leave this blank to keep it.'
    : 'Leave this blank if the app has no secret.';
  const form = server
    ? `<form method="post" action="/setup/${encodeURIComponent(setup.setupOperationId)}/authorize" autocomplete="off">
      <label>Redirect URI<input id="oauth-redirect-uri" type="text" value="${escapeHtml(page.redirectUri)}" readonly spellcheck="false"></label>
      <button type="button" id="oauth-redirect-copy">Copy redirect URI</button>
      <input type="hidden" name="authorizationEndpoint" value="${escapeHtml(server.authorizationEndpoint)}">
      <input type="hidden" name="tokenEndpoint" value="${escapeHtml(server.tokenEndpoint)}">
      <label>Client ID<input type="text" name="clientId" value="${escapeHtml(page.clientId ?? '')}" required autocomplete="off" spellcheck="false"></label>
      <label>Client secret<input type="password" name="clientSecret" autocomplete="off" spellcheck="false" aria-describedby="oauth-secret-hint"></label>
      <p id="oauth-secret-hint">${escapeHtml(secretHint)}</p>
      <button type="submit">Continue</button>
    </form>
    ${REDIRECT_COPY_SCRIPT}`
    : `<p class="error">${escapeHtml(`Chickpea couldn't read where ${label} signs in, so it can't start the sign-in now. Try again in a few minutes.`)}</p>`;
  return renderSetupPanelPage({
    title: heading,
    surface: 'setup-oauth-app',
    content: `<p class="eyebrow">${escapeHtml(workspace)}</p>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(`${label} signs in with an OAuth app you register with the service. Give the app the redirect URI below, then enter its client ID, and its client secret if it has one.`)}</p>
    <dl><div><dt>The sign-in's token is sent only to</dt><dd>${page.tokenSentTo.map(escapeHtml).join('<br>')}</dd></div>
    <div><dt>Allowed requests</dt><dd>${escapeHtml(`${access} (${page.methods.join(', ')})`)}</dd></div>
    ${signsInAt ? `<div><dt>Signs in at</dt><dd>${escapeHtml(signsInAt)}</dd></div>` : ''}
    ${server ? `<div><dt>Client secret goes to</dt><dd>${escapeHtml(hostAndPath(server.tokenEndpoint))}</dd></div>` : ''}
    <div><dt>Target</dt><dd>${escapeHtml(setup.target.agentName ?? label)}</dd></div>
    <div><dt>Requested access</dt><dd>${escapeHtml(setup.scopes.join(', ') || 'Provider default')}</dd></div>
    ${page.audience ? `<div><dt>Audience</dt><dd>${escapeHtml(page.audience)}</dd></div>` : ''}</dl>
    ${page.foreignHost ? `<p class="warning">${escapeHtml(`${page.foreignHost} isn't part of ${label}'s API. Check that it belongs to the service before you enter the secret.`)}</p>` : ''}
    ${page.replacing ? '<p class="warning">Signing in again replaces the current sign-in.</p>' : ''}
    ${failure ? `<p class="error">${escapeHtml(failure)}</p>` : ''}
    ${form}`,
  });
}

/** What an authorization-code page says when it loads again after its sign-in failed. Never the service's own text. */
function authorizationCodeFailureText(setup: ManagementSetupRecord): string {
  const code = setup.failureCode;
  const label = setup.target.targetLabel;
  if (code !== undefined && Object.hasOwn(SIGN_IN_FAILURE_TEXT, code)) return SIGN_IN_FAILURE_TEXT[code]!;
  if (code !== undefined && Object.hasOwn(STORED_FAILURE_FINDING, code)) return signInCheckFailureText(code as ConnectionReasonCode, label);
  return setupFailedText(setup);
}

/** What the page says when a sign-in worked and the stored check of its token didn't, as it happens and on reload. */
function signInCheckFailureText(code: ConnectionReasonCode, label: string, retryAfterSeconds?: number): string {
  if (code === 'rate_limited' || code === 'server_error' || code === 'unreachable') {
    return `${STORED_FAILURE_FINDING[code](label)} ${code === 'rate_limited' ? `Wait ${retryWait(retryAfterSeconds)}, then try again.` : SETUP_FIX[code]}`;
  }
  return `The sign-in didn't give Chickpea a token ${label}'s API accepts. Check the app's access, such as its scopes, where you registered it, then sign in again.`;
}

/**
 * The authorization-code page's Continue: the app the person entered, bound
 * to the server the page showed, and a new attempt on the connection (R8),
 * which takes it out of use until this sign-in lands. Then the provider.
 */
async function startAuthorizationCodeSignIn(
  c: Context,
  setup: ManagementSetupRecord,
  fields: Record<string, string>,
  dependencies: SetupDependencies,
  at: number,
): Promise<Response> {
  const { account } = await currentSetupConnection(setup, dependencies);
  const { policy } = account;
  if (policy.kind !== 'api' || !isCustomSignIn(policy)) throw new Error('target_changed');
  if (customSignInGrant(policy) !== 'authorization_code') throw new Error('wrong_action');
  const label = setup.target.targetLabel;
  const custom = await import('../config/api-oauth-custom.ts');
  const server = await custom.authorizationCodeServer(policy.oauthServer, dependencies.tokenFetch).catch((error: unknown) => {
    if (!(error instanceof custom.CustomApiTokenError)) throw error;
    throw new SetupFieldsError(`Chickpea couldn't read where ${label} signs in, so it can't start the sign-in now. Try again in a few minutes.`);
  });
  // The person signs in, and the secret goes, only where the page showed. Issuer metadata that changed since the page
  // loaded shows the page again with the new places, which the person checks before continuing.
  if (fields.tokenEndpoint === undefined || !sameUrl(fields.tokenEndpoint, server.tokenEndpoint) ||
      fields.authorizationEndpoint === undefined || !sameUrl(fields.authorizationEndpoint, server.authorizationEndpoint)) {
    if (policy.oauthServer?.issuer !== undefined) {
      throw new SetupFieldsError(`Where ${label} signs in, or where its secret goes, changed since this page loaded. Check them below, then continue.`);
    }
    throw new Error('target_changed');
  }
  const clientId = fields.clientId?.trim() ?? '';
  const typedSecret = fields.clientSecret?.trim() || undefined;
  if (!validOAuthClientCredential(clientId, MAX_OAUTH_CLIENT_ID_LENGTH) ||
      (typedSecret !== undefined && !validOAuthClientCredential(typedSecret, MAX_OAUTH_CLIENT_SECRET_LENGTH))) {
    throw new SetupFieldsError('Enter the app\'s client ID exactly as the service shows it, and its client secret only if it has one.');
  }
  const clientKey = apiOAuthSettingKeys(connectionAccountOAuthRef(account.id))[0];
  const expectedClientRaw = await dependencies.settings.getSetting(clientKey) ?? null;
  const saved = expectedClientRaw === null ? undefined : custom.parseCustomApiOAuthClient(expectedClientRaw);
  // A blank secret keeps the saved one, for the same app at the same server only.
  const keptSecret = typedSecret === undefined && saved?.clientInformation.client_id === clientId &&
      custom.clientBoundTo(saved, server.tokenEndpoint, policy.oauthServer)
    ? saved.clientInformation.client_secret
    : undefined;
  const client = custom.authorizationCodeClient({
    clientId, clientSecret: typedSecret ?? keptSecret, server, callbackUrl: apiOAuthCallbackUrl(c),
  });
  const { identity: _identity, ...withoutIdentity } = account;
  const pending = await dependencies.config.putConnectionAccount({
    ...withoutIdentity,
    lifecycle: 'pending',
    policy: { ...policy, oauthAttemptId: randomUUID() },
  }, account.revision);
  try {
    return providerDeparture(c, setup, await custom.startCustomApiOAuthAuthorization({
      settings: dependencies.settings,
      account: pending,
      expectedClientRaw,
      client,
      server,
      setupOperationId: setup.setupOperationId,
      returnAgentId: setup.target.agentId,
      retired: async () => {
        try {
          const current = await setupConnectionEntry(setup, dependencies);
          return !current || current.account.revision !== pending.revision ||
            !connectionSetupBindingHolds(current, setup.target.credentialBinding);
        } catch {
          return undefined;
        }
      },
    // The attempt expires on the clock its return is read with (completeAuthorizationCodeCallback).
    }, { now: () => at }));
  } catch (error) {
    if (error instanceof custom.CustomSignInWriteRaceError || error instanceof custom.CustomSignInDestinationChangedError) {
      if (await setupTargetChanged(setup, dependencies)) throw new Error('target_changed');
      throw new SetupSaveRaceError();
    }
    throw error;
  }
}

/**
 * A custom API sign-in's return to the fixed callback (R10). Before anything
 * is used, the browser must hold the setup's own cookie and be its person,
 * whose authority is checked again, and the response must come from the
 * attempt's issuer. Only then is the code exchanged, for the connection the
 * setup froze. The stored check then reads the API with the token (the one
 * save rule), and a sign-in the service gave no way to renew says how long
 * it lasts.
 */
async function completeAuthorizationCodeCallback(
  c: Context,
  options: ManagementSetupRoutesOptions,
  at: number,
): Promise<Response> {
  const state = c.req.query('state') ?? '';
  const code = c.req.query('code') ?? '';
  const providerError = c.req.query('error') ?? '';
  const iss = c.req.query('iss');
  if (state.length > 2_048 || code.length > 16_384 || providerError.length > 512 || (iss?.length ?? 0) > 2_048 ||
      Boolean(code) === Boolean(providerError)) return genericDenied(c);
  const dependencies = setupDependencies(c, options);
  const custom = await import('../config/api-oauth-custom.ts');
  const live = await custom.readCustomApiOAuthReturn(state, { settings: dependencies.settings, now: () => at });
  if (live.kind !== 'live') return oauthReturnWantsPage(c) ? oauthReturnEndedPage(c) : genericDenied(c);
  const setupId = live.pending.setupOperationId;
  const principal = await authenticateSetupPrincipal(c, options);
  const setup = principal && setupId !== undefined && SETUP_ID_PATTERN.test(setupId)
    ? await requireBrowserSetup(c, dependencies, setupId, principal, at)
    : undefined;
  if (!setup || !principal || setup.action !== 'api_oauth_custom' || setup.target.connectionId !== live.accountId) {
    return genericDenied(c);
  }
  try {
    await requireCurrentLegacySetupAuthority(principal, setup, dependencies);
    await dependencies.management.authorizeSetup({
      setupOperationId: setup.setupOperationId,
      browserSessionDigest: digest(setupSession(c, setup.setupOperationId)!),
      at,
    });
  } catch {
    return genericDenied(c);
  }
  const label = setup.target.targetLabel;
  const tokenDependencies = { settings: dependencies.settings, ...(dependencies.tokenFetch ? { fetchFn: dependencies.tokenFetch } : {}) };
  try {
    await assertExactTarget(setup, dependencies);
    if (providerError) {
      await custom.cancelCustomApiOAuthAuthorization(state, iss ?? null, tokenDependencies);
      await markSetupFailure(setup, c, dependencies.management, 'authorization_cancelled', at);
      return c.redirect(`/setup/${encodeURIComponent(setup.setupOperationId)}?status=cancelled`, 303);
    }
    const completed = await custom.completeCustomApiOAuthAuthorization({
      state,
      code,
      iss: iss ?? null,
      at,
      account: async () => (await setupConnectionEntry(setup, dependencies))?.account,
    }, tokenDependencies);
    const entry = await currentSetupConnection(setup, dependencies);
    if (entry.account.revision !== completed.account.revision || entry.account.policy.kind !== 'api') {
      throw new Error('target_changed');
    }
    const policy = entry.account.policy;
    // A path stored with the link, inside the connection as it is now, is what this check reads and every later one.
    const { checkPath } = setup.target;
    const path = checkPath !== undefined && pathInsideConnection(policy, checkPath) ? checkPath : undefined;
    const check = await checkConnection({
      kind: 'api',
      connection: checkScopeOf(policy),
      credential: completed.tokens.accessToken,
      ...(path === undefined ? {} : { path }),
      authorize: async () => (await currentSetupConnection(setup, dependencies)
        .catch(() => undefined))?.account.revision === entry.account.revision,
    }, options.connectionCheck);
    // A connection that allows no read can't be checked; the token itself shows the sign-in works.
    if (check.kind !== 'ok' && !checkSendsNothing(policy)) {
      await dependencies.config.putConnectionAccount({
        ...entry.account,
        policy: { ...policy, pendingKey: (await import('./typed-key.ts')).pendingConnectionKey(check.reason, Date.now()) },
      }, entry.account.revision);
      throw new SetupAppCheckFailedError(check.reason, false, signInCheckFailureText(check.reason.code, label, check.reason.evidence.retryAfterSeconds));
    }
    await markConnectionAccountReady(dependencies, entry, {
      policy: { ...policy, ...(path === undefined ? {} : { checkRequest: { method: 'GET' as const, path } }) },
    }, setup.origin.kind);
    await finishSetup(c, setup, { connector: label, check: 'ok' }, dependencies, options, at);
    clearSetupCookie(c, setup.setupOperationId);
    return c.redirect(`/setup/${encodeURIComponent(setup.setupOperationId)}`, 303);
  } catch (error) {
    if (error instanceof AuthorizationError) return genericDenied(c);
    if (error instanceof custom.CustomSignInReturnError && error.code === 'invalid_state') {
      return oauthReturnWantsPage(c) ? oauthReturnEndedPage(c, setup.setupOperationId) : genericDenied(c);
    }
    let failure: SetupFailureCode = safeFailureCode(error);
    let text: string | undefined = error instanceof SetupCheckFailedError ? error.message : undefined;
    if (error instanceof custom.CustomSignInReturnError) {
      // A superseded attempt needs a new link only when the link's target changed (setupTargetChanged: the connection's
      // destination, or anything else the link pins, such as its name); after any other edit, such as its methods, a
      // second Continue or another link finishing first, the same link signs in again.
      failure = error.code === 'oauth_issuer_mismatch' ? 'oauth_issuer_mismatch'
        : await setupTargetChanged(setup, dependencies) ? 'target_changed' : 'oauth_attempt_superseded';
      text = SIGN_IN_FAILURE_TEXT[failure];
    } else if (error instanceof custom.CustomApiTokenError) {
      if (error.failure === 'client_rejected') {
        // The app keeps its client ID, so the page asks only for the secret. A bare 401, such as a gateway's, keeps the
        // secret too, as a turn does.
        if (custom.secretRefused(error)) {
          await custom.forgetCustomApiOAuthClientSecret(dependencies.settings, live.accountId, live.pending.clientBinding)
            .catch(() => undefined);
        }
        failure = 'oauth_client_rejected';
        text = SIGN_IN_FAILURE_TEXT.oauth_client_rejected;
      } else {
        const { customTokenFailureReason } = await import('../connections/connection-reason.ts');
        const reason = customTokenFailureReason(error, label, true);
        failure = reason.code;
        text = appFailureText(reason, label, 'token', false);
      }
    }
    await markSetupFailure(setup, c, dependencies.management, failure, at);
    if (failure === 'target_changed') return staleLinkPage(c, setup, 422);
    return formFailure(c, setup, dependencies, text);
  }
}

/** A check takes the connection's hosts, paths, methods and header, with the token's prefix, and never its sign-in. */
function checkScopeOf(policy: ConnectionAccountApiPolicy): ApiConnectionScope {
  return {
    allowedHosts: policy.allowedHosts,
    pathPrefixes: policy.pathPrefixes,
    headerName: policy.headerName,
    // As a turn sends it (connections/connection-token.ts): "Bearer " when the connection names no prefix.
    headerValuePrefix: policy.headerValuePrefix || 'Bearer ',
    allowedMethods: policy.allowedMethods,
    ...(policy.checkRequest ? { checkRequest: policy.checkRequest } : {}),
  };
}

/**
 * The tools a finished MCP setup asked for that its first listing didn't
 * reach, so the grant dropped them (toolsPastFirstListing). None for a
 * sign-in link made before it recorded its tools (setupRequestedTools).
 */
async function setupToolsNotFound(setup: ManagementSetupRecord, dependencies: SetupDependencies): Promise<string[]> {
  const requested = setupRequestedTools(setup);
  if (!requested) return [];
  const entry = await setupConnectionEntry(setup, dependencies);
  return entry?.account.policy.kind === 'mcp' ? toolsPastFirstListing(requested, entry.account.policy) : [];
}

async function terminalPage(
  c: Context,
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
): Promise<Response> {
  const { management } = dependencies;
  if (setup.action === 'managed_connection') {
    return managedUnavailablePage(c, setup);
  }
  if (setup.status === 'completed') {
    const agent = await wakeQueued(setup, management) ? setupWakeAgent(setup)?.agentName : undefined;
    // checkSendsNothing: a key for a connection that allows no read is saved unchecked.
    const unchecked = c.req.query('check') === 'unchecked';
    const next = agent
      ? `${escapeHtml(agent)} is ${unchecked ? 'trying' : 'testing'} it in Slack now.`
      : unchecked ? 'Your Agent will use it on its next request.' : 'Chickpea checked it, and it works.';
    // A custom sign-in the service gave no way to renew says how long it lasts, as get_setup_status does.
    const lasts = await customSignInLastsSeconds(setup, dependencies.settings);
    const lastsNotice = lasts === undefined
      ? ''
      : `<p class="warning">${escapeHtml(signInLastsText(setup.target.targetLabel, lasts))}</p>`;
    const notFound = await setupToolsNotFound(setup, dependencies);
    const notFoundNotice = notFound.length > 0
      ? `<p class="warning">${escapeHtml(askAgainOnPage(setup.target.targetLabel, notFound))}</p>`
      : '';
    return c.html(renderSetupPanelPage({
      title: 'Setup complete',
      surface: 'setup-complete',
      content: setup.action === 'api_credential' || setup.action === 'mcp_credentials'
        ? `<h1>Key saved</h1><p>${unchecked ? 'This connection allows no reads, so Chickpea couldn&#39;t check the key. ' : ''}${next} You can close this window.</p>${notFoundNotice}`
        : `<h1>Connected</h1><p>${agent ? `${escapeHtml(agent)} is continuing in Slack.` : 'This setup is complete.'} You can close this window.</p>${lastsNotice}${notFoundNotice}`,
    }));
  }
  return unavailablePage(c);
}

/**
 * How long the sign-in a finished custom setup made lasts, in seconds, when
 * the service gave it no refresh token; read from the stored token, never
 * the request. Undefined for any other setup.
 */
async function customSignInLastsSeconds(setup: ManagementSetupRecord, settings: SettingsStore): Promise<number | undefined> {
  if (setup.action !== 'api_oauth_custom' || !setup.target.connectionId) return undefined;
  const { readCustomApiOAuthTokens } = await import('../config/api-oauth-custom.ts');
  const tokens = await readCustomApiOAuthTokens(settings, setup.target.connectionId).catch(() => undefined);
  return tokens?.grant === 'authorization_code' && tokens.refreshToken === undefined ? tokens.expiresIn : undefined;
}

/**
 * Whether this finished setup's Agent is continuing in Slack: its receipt
 * carries a wake that is queued, or still on its way because another drain
 * holds it, and has not fallen back to posting the notice.
 */
async function wakeQueued(setup: ManagementSetupRecord, management: ManagementStore): Promise<boolean> {
  const outbox = await management.getOutboxForOperation(setup.setupOperationId).catch(() => undefined);
  if (outbox?.destination.kind !== 'thread' || !outbox.destination.wake) return false;
  if (outbox.status === 'failed') return false;
  return outbox.status !== 'delivered' || outbox.deliveryRef?.startsWith('wake:') === true;
}

function managedUnavailablePage(c: Context, setup: ManagementSetupRecord): Response {
  return c.html(renderManagedConnectionUnavailablePage(setup.origin.kind), 410);
}

function unavailablePage(c: Context): Response {
  return c.html(renderSetupPanelPage({
    title: 'Setup unavailable',
    surface: 'setup-unavailable',
    content: '<h1>Setup link unavailable</h1><p>Ask the person who created this link to issue a new one.</p>',
  }), 410);
}

function providerDeparture(c: Context, setup: ManagementSetupRecord, authorizationUrl: URL): Response {
  return c.html(renderSetupDeparturePage({
    connector: setup.target.targetLabel,
    authorizationUrl: authorizationUrl.href,
  }));
}

/** A link whose target changed since it was issued can never finish; only a new link can. */
function staleLinkPage(c: Context, setup: ManagementSetupRecord, status: 410 | 422): Response {
  return c.html(renderSetupPanelPage({
    title: 'Setup link out of date',
    surface: 'setup-stale',
    content: `<h1>This setup link is out of date</h1><p>${escapeHtml(staleLinkText(setup))}</p>`,
  }), status);
}

function staleLinkText(setup: ManagementSetupRecord): string {
  return `${setup.target.targetLabel} changed after this link was made. Ask the Agent or coding agent that sent it for a new link.`;
}

async function formFailure(
  c: Context,
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
  failure = setupFailedText(setup),
): Promise<Response> {
  return c.html(await renderSetupSummary(setup, dependencies, {
    failure,
    destination: await setupDestination(setup, dependencies),
    oauthApp: await setupOAuthApp(c, setup, dependencies),
    clientCredentials: await setupClientCredentialsPage(setup, dependencies),
    authorizationCode: await setupAuthorizationCodePage(c, setup, dependencies),
  }), 422);
}

function setupFailedText(setup: ManagementSetupRecord): string {
  return (setup.target.formFields ?? []).some(secretField)
    ? 'Setup did not complete. Secret fields were cleared; follow the steps and try again.'
    : 'Setup did not complete. Try again.';
}

type KeySavedCheck = Exclude<ApiConnectionCheck['kind'], 'ok' | 'key_rejected'>;

/**
 * What a failed key setup says when its page loads again: the stored reason
 * code's finding about the connection and the person's fix, or the generic
 * line for a failure that has no reason.
 */
function storedFailureText(setup: ManagementSetupRecord, kept: boolean, pending: boolean): string {
  const code = setup.failureCode;
  if (code !== undefined && Object.hasOwn(SIGN_IN_FAILURE_TEXT, code)) return SIGN_IN_FAILURE_TEXT[code]!;
  if (code === undefined || !Object.hasOwn(STORED_FAILURE_FINDING, code)) return setupFailedText(setup);
  const reason = code as ConnectionReasonCode;
  const fix = reason === 'rate_limited' ? `Wait ${retryWait(undefined)}, then try again.` : SETUP_FIX[reason];
  const finding = STORED_FAILURE_FINDING[reason](setup.target.targetLabel);
  return [pending ? KEY_SAVED_NOT_IN_USE : undefined, finding, fix, kept ? CURRENT_KEY_KEPT : undefined]
    .filter(Boolean).join(' ');
}

/** What a sign-in page says when it loads again after its sign-in failed this way. Never the provider's own text. */
const SIGN_IN_FAILURE_TEXT: Readonly<Record<string, string>> = {
  oauth_client_rejected: 'The service rejected the OAuth app\'s client ID or secret. Check both where you registered the app, then try again.',
  oauth_issuer_mismatch: 'The sign-in answer didn\'t come from the service the sign-in started at, so Chickpea didn\'t use it. Try again.',
  oauth_attempt_superseded: 'The connection changed while you signed in, so Chickpea didn\'t use that sign-in. Sign in again.',
};

/** Whether a key page's connection holds a key this page saved that isn't working yet, read now. */
async function savedKeyNotInUse(setup: ManagementSetupRecord, dependencies: SetupDependencies): Promise<boolean> {
  if (setup.action !== 'api_credential' && setup.action !== 'mcp_credentials') return false;
  const account = (await setupConnectionEntry(setup, dependencies).catch(() => undefined))?.account;
  return account !== undefined && account.lifecycle !== 'ready' && account.policy.pendingKey !== undefined;
}

/** Whether a key page's connection still has the working key a failed key left in place, read now, not from the link. */
async function workingKeyKept(setup: ManagementSetupRecord, dependencies: SetupDependencies): Promise<boolean> {
  if (!replacesKey(setup)) return false;
  const account = (await setupConnectionEntry(setup, dependencies).catch(() => undefined))?.account;
  return account?.lifecycle === 'ready' && !(account.policy.kind === 'mcp' && account.policy.credentialOptional === true);
}

/** A key page for a connection that had a working key: it checks the new key before it replaces that one. */
function replacesKey(setup: ManagementSetupRecord): boolean {
  return setup.target.replacement && (setup.action === 'api_credential' || setup.action === 'mcp_credentials');
}

/** A failed check's finding by its reason code, about the named connection, for a page that loads again. */
const STORED_FAILURE_FINDING: Readonly<Record<ConnectionReasonCode, (name: string) => string>> = {
  needs_sign_in: (name) => `${name} asked for a sign-in and didn't accept this key.`,
  key_rejected: (name) => `${name} rejected this key.`,
  not_permitted: (name) => `${name} refused this key's request. The key may be missing a permission.`,
  path_not_found: (name) => `${name} had nothing at the address Chickpea checked.`,
  rate_limited: (name) => `${name} was limiting requests, so Chickpea couldn't finish its check.`,
  server_error: (name) => `${name} had an error on its side, so Chickpea couldn't finish its check.`,
  unreachable: (name) => `Chickpea couldn't reach ${name}.`,
  blocked_url: () => 'Chickpea connects only to public internet addresses, and only to the one the connection names.',
  not_mcp: (name) => `${name} answered, but not as an MCP server.`,
  discovery_failed: (name) => `Chickpea connected to ${name}, but couldn't read its list of tools.`,
  tool_name_collision: (name) => `Two of ${name}'s tools have names that clash once Chickpea formats them.`,
  mcp_protocol_too_new: (name) => `${name} speaks only a newer MCP version that Chickpea can't use yet.`,
  inconclusive: () => 'Chickpea couldn\'t confirm the key with its check.',
};

const ASK_SENDER = 'the Agent or coding agent that sent this link';

/** What the person on a key setup page can do about a failed check, where they can do something. */
const SETUP_FIX: Readonly<Record<Exclude<ConnectionReasonCode, 'rate_limited'>, string | undefined>> = {
  needs_sign_in: `If this service also takes keys, check that you copied the whole key. Otherwise, ask ${ASK_SENDER} to set it up with a sign-in instead.`,
  // A rejected key may be cut short, or right and sent where the service doesn't read it (G1 finding 6b).
  key_rejected: `The key may be incomplete, or Chickpea may be sending it where the service doesn't look for it. Paste the whole key and try again. If it still fails, ask ${ASK_SENDER} to check how the service takes its key.`,
  not_permitted: 'Give the key the access this connection needs, or create one that has it, then try again.',
  path_not_found: `Ask ${ASK_SENDER} to check the address.`,
  server_error: 'Try again in a few minutes.',
  unreachable: 'Check that the service is up and reachable from the internet, then try again.',
  blocked_url: undefined,
  not_mcp: `Ask ${ASK_SENDER} to check that this is the service's MCP address.`,
  discovery_failed: 'Try again later. If it keeps failing, the server\'s maintainer needs to fix its tool list.',
  tool_name_collision: 'Rename one of them on the server, or ask its maintainer to.',
  mcp_protocol_too_new: `Ask ${ASK_SENDER} whether the service has an older MCP address. Another key won't help.`,
  inconclusive: `Try again, or ask ${ASK_SENDER} to check the address.`,
};

/** What a failed replacement leaves: the connection keeps the key it had. */
const CURRENT_KEY_KEPT = 'Your current key is still in use.';

/** The setup page's line for a failed check: what Chickpea found, then the person's fix. */
function setupFailureText(reason: ConnectionReason, kept: boolean): string {
  const fix = reason.code === 'rate_limited'
    ? `Wait ${retryWait(reason.evidence.retryAfterSeconds)}, then try again.`
    : SETUP_FIX[reason.code];
  return [reason.summary, fix, kept ? CURRENT_KEY_KEPT : undefined].filter(Boolean).join(' ');
}

/**
 * A connection check that failed during setup. The page shows the reason's
 * summary and the person's fix, and the setup stores the reason's code.
 * `kept`: the connection had a working key, and keeps it.
 */
export class SetupCheckFailedError extends Error {
  constructor(readonly reason: ConnectionReason, readonly kept = false) {
    super(setupFailureText(reason, kept));
  }
}

/** The service answered 401: the key was wrong, or the server wants a sign-in instead. */
export class SetupKeyRejectedError extends SetupCheckFailedError {
  constructor(readonly host: string, reason: ConnectionReason = apiAnswerReason({ status: 401, host }), kept = false) {
    super(reason, kept);
  }
}

/**
 * A key that would replace a working one and whose check did not answer
 * 2xx, so nothing was saved and the connection keeps its key.
 */
export class SetupKeyUnconfirmedError extends SetupCheckFailedError {
  constructor(readonly host: string, readonly check: KeySavedCheck, reason: ConnectionReason, kept = false) {
    super(reason, kept);
  }
}

/**
 * A setup link from Slack whose key was saved but isn't in use: the Agent that
 * asked is woken with the finding, as the Slack Add key form does, since no
 * finished setup wakes it. One wake per setup, which the thread admits once.
 */
async function wakeOnPendingKey(
  setup: ManagementSetupRecord,
  error: SetupKeyPendingError,
  dependencies: SetupDependencies,
  options: ManagementSetupRoutesOptions,
): Promise<void> {
  const agent = setupWakeAgent(setup);
  if (!options.wakeAgent || !agent || setup.origin.kind !== 'slack') return;
  const person = await dependencies.identity.getUser(setup.actorUserId);
  if (!person || person.slackTeamId !== setup.origin.workspaceId) return;
  const connector = setup.target.targetLabel;
  const { pendingKeyWakeNote } = await import('./pending-key-note.ts');
  await options.wakeAgent({
    setupOperationId: `${setup.setupOperationId}.pending`,
    workspaceId: setup.origin.workspaceId,
    channelId: setup.origin.channelId,
    threadTs: setup.origin.threadTs,
    wake: {
      agentId: agent.agentId,
      slackUserId: person.slackUserId,
      ...(setup.origin.conversationKind ? { conversationKind: setup.origin.conversationKind } : {}),
      note: pendingKeyWakeNote({ person: person.displayName ?? 'The person', connector, host: error.host, reason: error.reason, door: 'link' }),
    },
    notice: `${error.host} didn't accept the key for ${connector}. Chickpea saved it, but it isn't in use until it works.`,
  }, dependencies.platformEnv);
}

/** A key saved for a connection with no working key, whose check did not answer 2xx: it waits unused beside its reason. */
export class SetupKeyPendingError extends SetupCheckFailedError {
  constructor(readonly host: string, reason: ConnectionReason) {
    super(reason);
    this.message = `${KEY_SAVED_NOT_IN_USE} ${this.message}`;
  }
}

/** An app saved for a connection with no working token, whose token didn't read the API: it waits unused beside its reason. */
class SetupAppPendingError extends SetupCheckFailedError {
  constructor(reason: ConnectionReason, text: string) {
    super(reason);
    this.message = `Chickpea saved this app, but it isn't in use yet. ${text}`;
  }
}

/** A client-credentials page's failed check, said about the app and its secret rather than a key. */
class SetupAppCheckFailedError extends SetupCheckFailedError {
  constructor(reason: ConnectionReason, kept: boolean, text: string) {
    super(reason, kept);
    this.message = text;
  }
}

/**
 * What a client-credentials page says when the app's token didn't work:
 * `token`, the token request failed, which its reason says; `api`, the
 * service gave a token and the API refused it, which usually means the app
 * lacks access.
 */
function appFailureText(reason: ConnectionReason, label: string, where: 'token' | 'api', kept: boolean): string {
  const finding = where === 'token' ? reason.summary
    : reason.code === 'rate_limited' || reason.code === 'server_error' || reason.code === 'unreachable' ? setupFailureText(reason, false)
      : `The service gave the app a token, but ${label}'s API didn't accept it. Check the app's access, such as its scopes or audience, where you registered it, then try again.`;
  return [finding, kept ? 'Your current secret is still in use.' : undefined].filter(Boolean).join(' ');
}

/** What a key page says first when it saved a key that isn't working yet. */
const KEY_SAVED_NOT_IN_USE = 'Chickpea saved this key, but it isn\'t in use yet.';

/**
 * Where a key setup's key goes: an API's URL prefixes, or an MCP server's
 * origin. `basic`: the connection sends HTTP Basic, so the page asks for
 * these fields in place of one key.
 */
type SetupDestination =
  | {
    kind: 'api';
    connection: ApiConnectionScope;
    basic?: readonly KeyField[];
    queryParam?: string;
    parts?: readonly KeyPartField[];
    /** The parts' layout (keyPartsLayout), which the form posts back so a submit after they change is refused. */
    layout?: string;
  }
  | {
    kind: 'mcp';
    origin: string;
    basic?: readonly KeyField[];
    queryParam?: string;
    /** The server's URL is its secret: the page takes that URL in place of a key. */
    serverUrl?: true;
  };

/** One of the values a connection that sends key parts asks for, and where it goes. */
interface KeyPartField extends KeyField {
  /** How the page names where it goes: "the X-App-Id header" or "the api_key query parameter". */
  sentAs: string;
}

/** The connection a key setup's key is for, so the page can show where the key goes. */
async function setupDestination(
  setup: ManagementSetupRecord,
  dependencies: SetupDependencies,
): Promise<SetupDestination | undefined> {
  if (setup.action !== 'api_credential' && setup.action !== 'mcp_credentials') return undefined;
  const policy = (await setupConnectionEntry(setup, dependencies))?.account.policy;
  if (setup.action === 'api_credential') {
    return policy?.kind === 'api'
      ? { kind: 'api', connection: policy, ...basicFields(policy), ...queryParamField(policy), ...keyPartFields(policy) }
      : undefined;
  }
  if (policy?.kind !== 'mcp') return undefined;
  // The key goes only to the server's own origin: discovery and every call refuse a cross-origin redirect.
  const validated = validateMcpUrl(policy.url);
  return validated.ok
    ? {
        kind: 'mcp', origin: new URL(validated.url).origin, ...basicFields(policy), ...queryParamField(policy),
        ...(keySendingOf(policy).kind === 'server_url' ? { serverUrl: true as const } : {}),
      }
    : undefined;
}

/** The input for a server URL that holds the secret, and where Chickpea sends it. */
function serverUrlSetupField(origin: string): string {
  return `<label>Server URL<input type="password" name="server_url" required autocomplete="off"></label><p>${escapeHtml(`Paste the whole server URL the service gave you, including its secret part. Chickpea keeps it with your keys and sends requests only to ${origin}.`)}</p>`;
}

/**
 * A server URL that holds the secret, as the page took it: in the one form it
 * is stored and sent in, and only on the connection's own server. Any other
 * key as typed.
 */
async function setupServerUrl(policy: ConnectionAccount['policy'] & { kind: 'mcp' }, typed: TypedKey): Promise<TypedKey> {
  if (keySendingOf(policy).kind !== 'server_url') return typed;
  if (typeof typed !== 'string') throw new Error('invalid_form');
  const { admitServerUrl } = await import('../connections/server-url.ts');
  const admitted = admitServerUrl(typed, policy.url);
  if (!admitted.ok) throw new SetupFieldsError(admitted.message);
  return admitted.url;
}

/** The query parameter the key goes in, which the page names so the person knows how it is sent. */
function queryParamField(policy: KeyPolicy): { queryParam?: string } {
  const queryParam = keyQueryParamOf(policy);
  return queryParam === undefined ? {} : { queryParam };
}

function queryParamRow(destination: SetupDestination): string {
  return destination.queryParam === undefined ? ''
    : `<div><dt>Sent as</dt><dd>${escapeHtml(`The ${destination.queryParam} query parameter`)}</dd></div>`;
}

/** The values a connection that sends key parts asks for, as keyFieldsOf names them, each with where it goes. */
function keyPartFields(policy: KeyPolicy): { parts?: readonly KeyPartField[]; layout?: string } {
  const parts = keyPartsOf(policy);
  if (!parts) return {};
  const fields = keyFieldsOf(policy);
  return {
    layout: keyPartsLayout(policy)!,
    parts: parts.map((part, index) => ({
      ...fields[index]!,
      sentAs: isHeaderPart(part) ? `the ${part.header} header` : `the ${part.query} query parameter`,
    })),
  };
}

/** One input per key part, labelled as the connection names it; each is sent only where its row says. */
function keyPartSetupFields(parts: readonly KeyPartField[], layout: string): string {
  const inputs = parts.map(({ id, label }) =>
    `<label>${escapeHtml(label)}<input type="password" name="${escapeHtml(id)}" required autocomplete="off"></label>`);
  return `<input type="hidden" name="layout" value="${escapeHtml(layout)}">${inputs.join('')}<p>This service needs each of these values. Chickpea sends each one only as its row above says.</p>`;
}

function keyPartRows(destination: SetupDestination): string {
  if (destination.kind !== 'api' || !destination.parts) return '';
  const rows = destination.parts.map(({ label, sentAs }) => `${label}: ${sentAs}`);
  return `<div><dt>Sent as</dt><dd>${rows.map(escapeHtml).join('<br>')}</dd></div>`;
}

function basicFields(policy: KeyPolicy): { basic?: readonly KeyField[] } {
  return keySendingOf(policy).kind === 'basic' ? { basic: keyFieldsOf(policy) } : {};
}

/** Basic's username and password inputs, as keyFieldsOf names them, and what Chickpea does with them. */
function basicSetupFields(fields: readonly KeyField[]): string {
  const inputs = fields.map(({ id, label, optional }) =>
    `<label>${escapeHtml(label)}<input type="${id === 'password' ? 'password' : 'text'}" name="${escapeHtml(id)}"${optional ? '' : ' required'} autocomplete="off"></label>`);
  return `${inputs.join('')}<p>Chickpea sends them to the service as HTTP Basic credentials. If the service takes only a key, enter it as the username and leave the password empty.</p>`;
}

function destinationRows(destination: SetupDestination): string {
  if (destination.kind === 'mcp') {
    return `<div><dt>${destination.serverUrl ? 'Server URL used only at' : 'Key sent only to'}</dt><dd>${escapeHtml(destination.origin)}</dd></div>${queryParamRow(destination)}`;
  }
  const { connection } = destination;
  const methods = connection.allowedMethods.map((method) => method.toUpperCase());
  const access = methods.every((method) => method === 'GET' || method === 'HEAD') ? 'Read only' : 'Read and write';
  return `<div><dt>Key sent only to</dt><dd>${connectionUrlPrefixes(connection).map(escapeHtml).join('<br>')}</dd></div>${queryParamRow(destination)}${keyPartRows(destination)}
    <div><dt>Allowed requests</dt><dd>${escapeHtml(`${access} (${methods.join(', ')})`)}</dd></div>`;
}

function renderGithubManifestPost(target: string, manifest: unknown): string {
  return renderSetupPanelPage({
    title: 'Continue to GitHub',
    surface: 'setup-github',
    content: `<h1>Continue to GitHub</h1><p>GitHub will ask which account and repositories Chickpea may use.</p><form method="post" action="${escapeHtml(target)}"><input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}"><button type="submit">Open GitHub</button></form>`,
  });
}

function setupField(field: string, keyLabel?: string): string {
  const name = field.startsWith('header:') ? field : field;
  const label = keyLabel ?? (field === 'apiKey' ? 'API key'
    : field === 'clientId' ? 'OAuth client ID'
      : field === 'clientSecret' ? 'OAuth client secret'
        : field === 'credential' ? 'Credential'
          : field === 'bearerToken' ? 'Bearer token'
            : field === 'botToken' ? 'Slack bot token'
              : field === 'signingSecret' ? 'Slack signing secret'
            : field.slice('header:'.length));
  const type = secretField(field) ? 'password' : 'text';
  return `<label>${escapeHtml(label)}<input type="${type}" name="${escapeHtml(name)}" required autocomplete="off"></label>`;
}

function secretField(field: string): boolean {
  return field !== 'clientId';
}

function setupResponseHeaders(c: Context): void {
  c.header('Cache-Control', 'no-store, max-age=0');
  c.header('Pragma', 'no-cache');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Cross-Origin-Opener-Policy', 'same-origin');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; script-src 'nonce-setup'; connect-src 'self'; img-src 'self' data:; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'");
}

function sameOriginMutation(c: Context): boolean {
  const origin = c.req.header('origin');
  return !!origin && origin === requestOrigin(c);
}

function sameOriginFormMutation(c: Context): boolean {
  return validateBrowserMutationProvenance(c.req.raw, {
    canonicalOrigin: requestOrigin(c),
    maxBodyBytes: MAX_FORM_BYTES,
    requireJson: false,
    allowOpaqueOriginFormNavigation: true,
  }).ok;
}

function setupIdFromContext(c: Context): string | undefined {
  const value = c.req.param('setupOperationId');
  return value && SETUP_ID_PATTERN.test(value) ? value : undefined;
}

function setupSession(c: Context, setupId: string): string | undefined {
  const cookie = c.req.header('cookie') ?? '';
  const encodedName = `${SESSION_COOKIE}-${cookieSuffix(setupId)}`;
  for (const part of cookie.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === encodedName) {
      const value = rest.join('=');
      return CAPABILITY_PATTERN.test(value) ? value : undefined;
    }
  }
  return undefined;
}

function setupCookie(setupId: string, value: string, maxAge: number): string {
  return `${SESSION_COOKIE}-${cookieSuffix(setupId)}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function clearSetupCookie(c: Context, setupId: string): void {
  c.header('Set-Cookie', setupCookie(setupId, '', 0));
}

function cookieSuffix(setupId: string): string {
  return createHash('sha256').update(setupId).digest('hex').slice(0, 16);
}

function sessionMatches(setup: ManagementSetupRecord, session: string): boolean {
  return !!setup.browserSessionDigest && setup.browserSessionDigest === digest(session);
}

function managedSetupSessionMatches(setup: ManagementSetupRecord, session: string): boolean {
  return !!setup.tokenDigest && setup.tokenDigest === digest(session);
}

async function readJsonBody(c: Context): Promise<unknown> {
  if (!withinBodyLimit(c)) return undefined;
  if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) return undefined;
  return c.req.json().catch(() => undefined);
}

async function readFormFields(c: Context): Promise<Record<string, string> | undefined> {
  if (!withinBodyLimit(c)) return undefined;
  if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/x-www-form-urlencoded')) return undefined;
  const params = new URLSearchParams(await c.req.text());
  const result: Record<string, string> = {};
  for (const [key, value] of params) {
    if (key.length > 160 || value.length > 16_384 || key in result) return undefined;
    result[key] = value;
  }
  return result;
}

function withinBodyLimit(c: Context): boolean {
  const raw = c.req.header('content-length');
  if (!raw) return true;
  const length = Number(raw);
  return Number.isSafeInteger(length) && length >= 0 && length <= MAX_FORM_BYTES;
}

/**
 * The key a key page's form gives: its one field; for a connection that
 * sends HTTP Basic, the username and password composed as the header sends
 * them, which nothing stores apart; or for one that sends key parts, each
 * part's field in part order.
 */
function setupCredential(policy: KeyPolicy, fields: Record<string, string>, field: string): TypedKey {
  if (keyPartsOf(policy)) {
    // The form fills part N with its field N: one drawn for parts that have since changed would send a value elsewhere.
    if (fields.layout !== keyPartsLayout(policy)) {
      throw new SetupFieldsError('This connection changed after this page opened. Enter each value again where the page now says it goes.');
    }
    return keyFieldsOf(policy).map(({ id }) => requiredField(fields, id, 16_384));
  }
  if (keySendingOf(policy).kind !== 'basic') return requiredField(fields, field, 16_384);
  const basic = { username: fields.username?.trim() ?? '', password: fields.password?.trim() ?? '' };
  const problem = basicFieldsProblem(basic);
  if (problem) throw new SetupFieldsError(problem.message);
  const credential = composeBasicCredential(basic);
  if (credential.length > 16_384) throw new Error('invalid_form');
  return credential;
}

/** A key page's fields that can't be sent as typed: the page says why beside the form, and nothing is sent. */
class SetupFieldsError extends Error {}

function requiredField(fields: Record<string, string>, name: string, max: number): string {
  const value = fields[name]?.trim() ?? '';
  if (!value || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error('invalid_form');
  }
  return value;
}

function githubSetupStateKey(setupId: string): string {
  return `management.${setupId}.github-state`;
}

function randomCapability(): string {
  return randomBytes(32).toString('base64url');
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

export function safeFailureCode(error: unknown): SetupFailureCode {
  if (error instanceof SetupOAuthClientRejectedError) return 'oauth_client_rejected';
  if (error instanceof SetupCheckFailedError) return error.reason.code;
  if (error instanceof SetupFieldsError) return 'validation_failed';
  if (error instanceof SetupSaveRaceError) return 'setup_failed';
  if (error instanceof SetupMcpDiscoveryError) return error.code;
  if (error instanceof ManagementError) return error.code;
  if (error instanceof McpOAuthError) return error.code;
  // The connection or Agent the setup writes changed under it.
  if (error instanceof AgentConnectionCredentialConflictError || error instanceof AgentRevisionConflictError ||
      error instanceof ConnectionAccountRevisionConflictError) return 'target_changed';
  if (error instanceof ManagedConnectionProviderUnavailableError) {
    return 'managed_provider_unavailable';
  }
  const message = error instanceof Error ? error.message : '';
  if (message === 'target_changed') return 'target_changed';
  if (/provider|key|credential|validation|invalid_form/i.test(message)) return 'validation_failed';
  if (/state/i.test(message)) return 'invalid_state';
  return 'setup_failed';
}

function genericDenied(c: Context): Response {
  return c.json({ error: 'setup_unavailable' }, 403);
}

function authenticationRequired(c: Context): Response {
  return c.json({ error: 'authentication_required' }, 401);
}
