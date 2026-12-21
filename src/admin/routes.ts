import { CHATGPT_CONNECTION_PATH, CLAUDE_CONNECTION_PATH, isEngineConnection } from './route-paths.ts';
import { agentEditor } from '../config/store.ts';
import { planDependencies, planStatus, preparePlanConnection, pollPlanHandoff, completePlanHandoff, confirmPlanConnection, cancelPlanConnection, disconnectPlan, resolvePlanSession } from '../chatgpt-plan/connection.ts';
import {
  agentAppPresenceHooks, agentDmPlacementFacts, agentSlackAppsHost,
} from '../slack/agent-apps/index.ts';
import {
  type AgentSlackAppAdminDeps,
  createAgentSlackAppAdminRoutes,
} from '../slack/agent-apps/admin-routes.ts';
import { ChannelDirectoryCache } from '../slack/channel-directory-cache.ts';
import { apiOAuthLifecycleDependencies } from '../connections/api-oauth-lifecycle.ts';
import { mcpOAuthLifecycleDependencies } from '../connections/mcp-oauth-lifecycle.ts';
import { checkConnection, checkSendsNothing, connectionCheckUrl, type ConnectionCheckOptions } from '../connections/connection-check.ts';
import { createHash, randomUUID } from 'node:crypto';

import { Hono, type Context, type Next } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import * as v from 'valibot';
import { actualBodyLimit } from '../security/request-body-limit.ts';
import { base64ToBytes } from '../security/base64url.ts';
import { applicationIdentity } from '../release/identity.ts';
import { isQaTarget, validQaFleet } from '../config/qa-targets.ts';
import { createUpdateChecker } from '../release/update-check.ts';
import { supportReport, type InstallationDetails } from '../release/support-report.ts';

import { isRecord } from '../security/content-validation.ts';
import {
  renderAdminPage,
  type AdminFirstRun,
  type AdminOnboardingPage,
  renderSlackAccessDeniedPage,
  renderSlackAuthorizationHandoffPage,
  renderSlackInvitationCompletePage,
  renderSlackInvitationMismatchPage,
  renderSlackInvitationPage,
  renderSlackInvitationUnavailablePage,
  renderSlackOwnerCompletePage,
  renderSlackRecoveryPage,
  renderSlackManualSetupPage,
  renderSlackSetupHttpsRequiredPage,
  renderSlackSetupPage,
  renderSlackSignInPage,
} from './page.ts';
import { onboardingAssetBytes } from './onboarding-assets.ts';
import { createPublicAssetRoutes } from '../assets/routes.ts';
import { adminUiAssetVersion } from './ui-assets.ts';
import { createRoutineAdminApi } from './routines-api.ts';
import { createAgentPendingSetupAdminApi } from './agent-pending-setup-api.ts';
import { scheduleChannelView } from '../slack/schedule-channel-view.ts';
import {
  RoutineContentAccessResolver,
  routineContentReadable,
} from '../routines/content-access.ts';
import {
  readIdempotencyKey as readAdminIdempotencyKey,
  safeMutationRequest as safeAdminMutationRequest,
} from './api-support.ts';
import { requestOrigin, strictRequestOrigin } from '../http/request-origin.ts';
import {
  ADMIN_CODING_AGENTS_PATH,
  ADMIN_CONNECTED_APPS_PATH,
  ADMIN_PATH,
  ADMIN_SETTINGS_PATH,
  MANAGED_SIGN_IN_RETURN_PATH,
  connectOrigin,
  firstAgentPrompt,
  onboardingAgentConnect,
} from '../management/connect.ts';
import {
  API_CONNECTION_AWAITING_CREDENTIAL,
  agentConnections,
  agentConnectionWrites,
  apiConnectionsAfterWrite,
  apiConnectionStateKept,
  isNativeAccount,
  managementApiConnection,
  managementMcpConnection,
  mcpConnectionsAfterWrite,
  resolveAgentConnectionId,
  type ManagementMcpConnection,
} from '../management/agent-connections.ts';
import type { SavedKeyCheckResult } from '../management/saved-key-check.ts';
import { AgentWriteRuleError, ManagementError, type ManagementActorContext } from '../management/types.ts';
import type { WorkspaceManagementService } from '../management/service.ts';
import { mcpClientsPayload } from '../management/mcp-client-config.ts';
import { checkMcpListing, withListing } from '../management/mcp-listing.ts';
import { channelLabelKey, createUsageAdminApi } from './usage-api.ts';
import { createRunReviewAdminApi } from './run-review-api.ts';
import { platformBilling } from '../config/platform-billing.ts';
import { runReview } from '../review/port.ts';
import { installationFunding, platformFundsProvider } from '../config/platform-funding.ts';
import {
  activeCatalogModels,
  availableRoleModels,
  chatModelName,
  chatModelPickerProviders,
  codingModelChoiceError,
  IMAGE_ROLE_PROVIDER_IDS,
  modelDefaultInstallation,
  modelRoleChoiceError,
  uniqueStrings,
  workspaceModelChoiceRefusal,
  type RoleModelChoice,
  type WorkspaceModelChoiceRefusal,
} from '../config/model-choices.ts';
import {
  BROWSER_ENV_VARS,
  clearBrowserSettings,
  looksLikeBrowserbaseKey,
  readBrowserMonthlyUsage,
  resolveBrowserSettings,
  saveBrowserSettings,
} from '../browser/settings.ts';
import { createWorkAdminApi } from './work-api.ts';
import { createTeamAdminApi } from './team-api.ts';
import { createConnectedAppsAdminApi } from './connected-apps-api.ts';
import { readProposalApprovalStatus } from './proposal-status.ts';
import { ENVIRONMENT_AUTHORITY_PATH, environmentAuthorityResponse } from './environment-authority.ts';
import { ENVIRONMENT_ONBOARDING_PATH, environmentOnboardingResponse } from './environment-onboarding.ts';
import { ENVIRONMENT_ROUTINE_DUE_PATH, environmentRoutineDueResponse } from './environment-routine-due.ts';
import {
  ENVIRONMENT_MODELS_PATH,
  ENVIRONMENT_SEED_PATH,
  environmentModelsResponse,
  environmentSeedResponse,
  seedFingerprintSettingKey,
} from './environment-seed.ts';
import {
  oauthReturnEndedPage,
  oauthReturnWantsPage,
  prepareSeededCatalogConnection,
  replaceCatalogConnection,
} from '../management/setup-routes.ts';
import {
  ConnectionScheduleConflictError,
  ConnectionAccountService,
  ConnectionCredentialEntryUnavailableError,
  ManagedCapabilityChoiceError,
  ManagedConnectionConflictError,
  ManagedConnectionProviderUnavailableError,
  ManagedConnectionRemoteRevokeError,
  ManagedResourceSelectionError,
  type PageSummary,
  attentionNow,
  markCancelledMcpOAuthAccount,
  markConnectionAccountNeedsAttention,
  markManagedProviderAccountsUnavailable,
  nativeCredentialRequired,
  reconcileManagedProviderAccounts,
  switchConnectionAccountToSignIn,
  toAgentConnectionBindingView,
  toConnectionAccountView,
} from '../connections/store.ts';
import { GoogleFileSaveError } from '../connections/google-file-picker.ts';
import { readGoogleFileChoice } from '../connections/google-files.ts';
import { ConnectionKeyShapeUnsupportedError } from '../connections/errors.ts';
import {
  createDefaultManagedConnectionProviderRegistry,
  createManagedConnectionProviderRegistry,
  createResolvedManagedConnectionProviderRegistry,
  managedProviderAvailability,
  type ManagedConnectionProvider,
  type ManagedConnectionProviderRegistry,
} from '../connections/managed.ts';
import {
  ManagedAuthorizationAllocatedError,
  ManagedProviderRequestError,
} from '../connections/managed-errors.ts';
import {
  abandonManagedAuthorization,
  abandonManagedAuthorizationForRestart,
  abandonStaleManagedAuthorization,
  beginManagedAuthorization,
  finalizeManagedAuthorization,
  inspectManagedAuthorization,
  inspectManagedAuthorizationForCleanup,
  inspectStaleManagedAuthorization,
  managedAuthorizationAttemptId,
  ManagedAuthorizationError,
  recoverMalformedManagedAuthorization,
  type ManagedAuthorizationAttempt,
  recordManagedAuthorizationAccount,
  recordManagedAuthorizationRequest,
  assertManagedAuthorizationProvider,
} from '../connections/managed-authorization.ts';
import {
  assertManagedAttemptPrincipal,
  attemptAccessLane,
  discardManagedAuthorizationAfterAuthorityLoss,
  managedOwnerLaneAccount,
} from '../connections/managed-authorization-flow.ts';
import { managedPrincipalRef } from '../connections/managed-principal.ts';
import {
  actorSignedOtherKind,
  ManagedSignInMixError,
  signInOtherKindNotice,
} from '../connections/sign-in-mix.ts';
import {
  completeComposioReconciliation,
  ComposioConfigurationMutationError,
  ComposioConfigurationStateError,
  composioConfigurationIsMutable,
  composioProviderLineage,
  describeComposioConfiguration,
  disableStoredComposioConfiguration,
  resolveComposioConfiguration,
  saveStoredComposioProjectKey,
  type ComposioConfigurationOptions,
  type ResolvedComposioConfiguration,
} from '../config/composio-settings.ts';
import {
  prepareResolvedComposioManagedAuthConfigs,
  validateComposioProjectKey,
  ComposioProjectKeyValidationError,
  ComposioSetupInProgressError,
} from '../connections/composio-setup.ts';
import {
  inspectComposioConnectedAccount,
  type ComposioClientLike,
} from '../connections/providers/composio.ts';
import {
  MANAGED_CONNECTOR_CATALOG,
  loadConnectorDetails,
  managedAccessLane,
  type ManagedConnectorCatalog,
  type ManagedConnectorHeader,
} from '../connections/catalog/index.ts';
import { verifyComposioWebhook } from '../connections/composio-webhook.ts';
import {
  authorizeOAuthContinuationFromProvider,
  cancelOAuthContinuationFromProvider,
  claimOAuthContinuationResume,
  refuseOAuthContinuationResume,
  createOAuthContinuation,
  inspectOAuthContinuationFromProvider,
  isOAuthContinuationActorActive,
  linkOAuthProviderState,
  OAuthContinuationError,
  takeOAuthContinuationForProviderState,
} from '../connections/oauth-continuation.ts';
import type { TypedKey } from '../connections/key-sending.ts';
import type { OAuthContinuation, OAuthResumeOutcome } from '../connections/types.ts';
import {
  safeSetupDestination,
  safeSlackLoginDestination,
  safeSlackOidcDestination,
  slackAuthorizationHandoffScript,
  slackManualSetupClientScript,
  slackSetupClientScript,
} from '../auth/setup-handoff.ts';
import {
  SETUP_CAPABILITY_DIGEST_BINDING,
  SETUP_CAPABILITY_ISSUED_AT_BINDING,
} from '../auth/setup-capability.mjs';
import {
  DEPLOYMENT_ACTIVATION_DIGEST_BINDING,
  DEPLOYMENT_ACTIVATION_ISSUED_AT_BINDING,
  verifyDeploymentActivation,
} from '../auth/deployment-activation.mjs';
import { authorizeDeploymentRecovery, provisionDeploymentRecovery, beginDeploymentRecovery, deploymentUpgradeAllowed } from '../auth/deployment-recovery.ts';
// Build-time JSON import: the committed manifest is the single source of the
// Slack app identity; the wizard deep-link below substitutes the request host
// so users never hand-edit a request_url.
import slackAppManifest from '../../slack-app-manifest.json' with { type: 'json' };
import { AGENT_ID_PATTERN, CHICKPEA_AGENT_ID } from '../config/agent-id.ts';
import {
  apiOAuthSettingKeys,
  apiOAuthClientBindingMatches,
  connectionAccountIdFromOAuthRef,
  connectionAccountOAuthRef,
  apiOAuthReturnRefFromState,
  ApiOAuthError,
  cancelApiOAuthAuthorization,
  completeApiOAuthAuthorization,
  deleteApiOAuthSettings,
  describeApiOAuthSources,
  invalidateApiOAuthAuthorization,
  replaceApiOAuthClient,
  startApiOAuthAuthorization,
  type ApiOAuthDependencies,
  type ApiOAuthProvider,
  type ApiOAuthRef,
} from '../config/api-oauth.ts';
import { isValidApiOAuthConnectionPolicy } from '../config/api-oauth-policy.ts';
import { isCustomSignIn } from '../config/api-oauth-custom-policy.ts';
import { finishAgentSecretCleanup, stageAgentSecretCleanup } from '../config/agent-secret-cleanup.ts';
import {
  apiConnectionsShapeProblem,
  apiConnectionsWriteProblem,
  headerValuePrefixProblem,
  headerValuePrefixSendable,
  CONNECTION_GUIDE_MAX_LENGTH,
  CONNECTION_ID_PATTERN,
  GITHUB_API_CONNECTION_ERROR,
  hasOverlappingConnections,
  isAllowedConnectorHost,
  mcpConnectionsWriteProblem,
  OVERLAPPING_CONNECTIONS_ERROR,
  platformRepositoryGrants,
  REVIEWED_CONNECTOR_SETUP_MESSAGE,
  SKILL_NAME_MAX_LENGTH,
  SKILL_NAME_PATTERN,
  skillsWriteProblem,
} from '../config/agent-write-rules.ts';
import type {
  OAuthAuthorizationAuthority,
  OAuthAuthorizationOwnerKind,
} from '../config/oauth-authorization.ts';
import {
  beginOnboardingJourney,
  completeOnboardingJourney,
  ONBOARDING_PROVIDER_IDS,
  readOnboardingJourney,
  selectOnboardingProvider,
  settleOnboardingConnectAgent,
  startOnboardingTry,
  type OnboardingProviderId,
  type OnboardingSnapshot,
} from '../config/onboarding-state.ts';
import {
  clearConnectorCredential,
  connectorCredentialBindingEnvVar,
  connectorCredentialEnvVar,
  deleteConnectorSecrets,
  describeConnectorCredentialSource,
  saveConnectorCredential,
  stageConnectorSecretCleanup,
  stageConnectorSettingCleanup,
  tombstoneConnectionAccountSecret,
  unstageConnectorSecretCleanup,
  unstageConnectorSettingCleanup,
} from '../config/connector-secrets.ts';
import {
  agentCredentialConfigurationBinding,
  boundApiCredentialRef,
  boundMcpCredentialRef,
  sameApiCredentialDestination,
  validConnectionCredentialRef,
} from '../config/connection-credential-binding.ts';
import {
  computeSnapshotHash,
  resolveEffectiveSlackConfig,
  type EffectiveSlackConfig,
} from '../config/effective-config.ts';
import {
  AgentRevisionConflictError,
  ConnectionAccountRevisionConflictError,
  AgentExistsError,
  AgentStillAssignedError,
  AgentStillReferencedError,
  ModelResolutionError,
  ModelRoleRevisionConflictError,
  ManagedSignInGroupConflictError,
  NoAssignmentError,
  UnknownAgentError,
  WorkspaceModelDefaultRevisionConflictError,
} from '../config/errors.ts';
import {
  connectionHoldsInstallation,
  createInstallationToken,
  consumeGithubSetupState,
  exchangeGithubAppManifest,
  getGithubConnection,
  type GithubConnection,
  getRepositoryInstallation,
  githubErrorIsRateLimited,
  githubErrorStatus,
  isGithubAppManagedHost,
  GITHUB_OWNER_PATTERN,
  GITHUB_SETTING_KEYS,
  isValidRepositoryFullName,
  isValidRepositoryGrantShape,
  listInstallationRepos,
  listInstallations,
  normalizePrivateKeyPem,
  saveGithubSetupState,
} from '../config/github-app.ts';
import { hostedBrowserConfigured, hostedBrowserPolicy } from '../config/hosted-browser.ts';
import {
  disconnectHostedGithubBinding,
  hostedGithubApp,
  hostedGithubBindings,
  hostedGithubConnectPath,
} from '../config/hosted-github.ts';
import { classifyMcpError, McpBlockedUrlError, mcpDebugText, safeMcpFailureText } from '../config/mcp-errors.ts';
import {
  discoverMcpConnectionIdentity,
  type McpIdentityInput,
} from '../config/mcp-identity.ts';
import {
  cancelMcpOAuthAuthorization,
  completeMcpOAuthAuthorization,
  createMcpOAuthClientMetadataDocument,
  deleteMcpOAuthSettings,
  invalidateMcpOAuthAuthorization,
  invalidateConfiguredMcpOAuthAuthorization,
  isCurrentMcpOAuthConnection,
  McpOAuthError,
  mcpOAuthReturnRefFromState,
  mcpOAuthSettingKeys,
  resolveMcpOAuthAccessToken,
  startMcpOAuthAuthorization,
  type CompleteMcpOAuthInput,
  type McpOAuthDependencies,
  type ResolveMcpOAuthAccessInput,
  type StartMcpOAuthInput,
} from '../config/mcp-oauth.ts';
import { allowedToolsAfterMcpDiscovery, isMcpToolReviewRequired } from '../config/mcp-access.ts';
import { keptToolPolicies, withoutMarks } from '../config/mcp-tool-policy.ts';
import { BUGSNAG_MCP_SERVER_URL, BugsnagAccessPolicyError, compileBugsnagToolAccess, isBugsnagMcpConnection } from '../config/bugsnag-policy.ts';
import { compileMetaAdsToolAccess, isMetaAdsMcpConnection, metaAdsOfferedTools, metaAdsToolEffect, metaAdsToolSchemaSupported, MetaAdsAccessPolicyError } from '../config/meta-ads-policy.ts';
import { META_ADS_MCP_SERVER_URL, META_ADS_OAUTH_MANAGEMENT_SCOPE, configuredMcpOAuthCallbackUrl, configuredMcpOAuthClientDescriptor, getConfiguredMcpOAuthClient, saveConfiguredMcpOAuthClient, removeConfiguredMcpOAuthClient, resolveConfiguredMcpOAuthScope, ConfiguredMcpOAuthClientError } from '../config/mcp-oauth-clients.ts';
import {
  buildMcpRequestHeaders,
  deleteMcpSecrets,
  describeMcpSecretSources,
  mcpBearerEnvVar,
  mcpBearerSettingKey,
  mcpCredentialBindingEnvVar,
  mcpHeaderEnvVar,
  mcpHeaderSettingKey,
  resolveMcpSecrets,
  saveMcpSecrets,
  stageMcpSecretCleanup,
  unstageMcpSecretCleanup,
  type ResolvedMcpSecrets,
} from '../config/mcp-secrets.ts';
import { discoverMcpTools, type McpConnectInput, type McpDiscoveryResult } from '../config/mcp-test.ts';
import { MAX_MCP_OAUTH_SCOPE_LENGTH, MAX_MCP_TOOLS } from '../config/mcp-limits.ts';
import { sameMcpServerUrl, validateMcpUrl, type createMcpGuardedFetch } from '../config/mcp-url.ts';
import {
  modelEffortChoiceError,
  resolveModelEfforts,
  type ModelEffortRejection,
} from '../config/model-effort-capability.ts';
import { MODEL_EFFORTS, standardModelEffort, type ModelEffort } from '../config/model-effort.ts';
import {
  resolveAgentModel,
  resolveAgentModelPolicy,
  type ModelResolvableAgent,
} from '../config/model-policy.ts';
import {
  activeCatalogCompatibilityError,
  chatSubscriptionStatus,
  openAiSubscriptionIsReady,
  resolveModelReadiness,
  workersAiStatus,
} from '../config/model-readiness.ts';
import type { ModelRequestFundingSource } from '../usage/model-requests.ts';
import {
  resolveOpenAiAuthMethod,
  saveOpenAiAuthMethod,
} from '../config/openai-auth.ts';
import { isProviderKeyId, PROVIDER_KEY_IDS, type ProviderKeyId } from '../config/provider-key-ids.ts';
import {
  deleteProviderApiKey,
  describeProviderKeySources,
  listInstallationModelProviders,
  saveProviderApiKey,
  type ProviderKeySource,
} from '../config/provider-keys.ts';
import {
  cachedProviderModelCount,
  getProviderFavorites,
  getWorkersAiEnabled,
  isAdminProviderId,
  isFavoriteProviderId,
  listProviderModels,
  primeProviderModelCache,
  ProviderKeyRejectedError,
  ProviderModelsUnavailableError,
  ProviderUnreachableError,
  putProviderFavorites,
  putWorkersAiEnabled,
  validateProviderApiKey,
  type AdminProviderId,
} from '../config/provider-models.ts';
import { ModelCredentialKeyringUnavailableError } from '../config/model-credential-refs.ts';
import {
  listRuntimeModelProviders,
  type RuntimeModelProvider,
} from '../config/providers.ts';
import { resolveProviderRuntimeImpact } from '../config/provider-impact.ts';
import {
  resolveSandboxSettings,
  SANDBOX_PACKAGE_REGISTRY_HOSTS,
  SANDBOX_SETTING_KEYS,
} from '../config/sandbox-settings.ts';
import { validEnabledRepositoryGrants } from '../sandbox/egress-handler.ts';
import { probeSandboxContainer, sandboxBindingInstalled } from '../sandbox/select.ts';
import { workspaceCheckpointsAvailable } from '../sandbox/workspace-checkpoints.ts';
import { parseSkillSource, resolveSkillSource, SkillImportError } from '../config/skill-import.ts';
import { resolveUploadedSkills, SkillUploadError, type UploadedSkillFile } from '../config/skill-upload.ts';
import { skillImportSourceSchema } from '../config/skill-provenance.ts';
import { legacyAgentAdminRedirect } from './agent-url.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import {
  getAgentSnapshotStore,
  getConfigStore,
  getIdentityStore,
  getMemoryStateStore,
  getManagementStore,
  getRoutineStore,
  getSettingsStore,
  getSlackCredentialDependencies,
  getSlackCredentialResolutionDependencies,
  getSlackStateStore,
  getWebChatStore,
  getUsageStore,
  getWorkStore,
  isCloudflareTarget,
  readRuntimeDrainStatus,
  type PlatformEnv,
} from '../config/state-backend.ts';
import {
  deploymentServesManyInstallations,
  deploymentTenancy,
  installationCacheKey,
  installationScopeOf,
  requireInstallationScope,
} from '../config/installation-scope.ts';
import { cloudflareBuildSource } from '../config/runtime-target.ts';
import type { AgentSnapshotStore } from '../config/snapshot-store.ts';
import type { RuntimeDrainStatus } from '../config/state-rpc.ts';
import type { AgentModelRolePatch, ConfigAgentPatch, ConfigStore } from '../config/store.ts';
import {
  isNonChatModelRole,
  type AgentCreateInput,
  type AgentScheduleState,
  type NonChatModelRole,
  type WebsiteLoginGrant,
  type WorkspaceModelDefault,
} from '../config/types.ts';
import {
  agentDeletionWebsiteLogins,
  clearDeletedAgentWebsiteLogins,
  projectAgentWebsiteLogins,
  removeAgentWebsiteLogin,
  updateAgentWebsiteLogins,
  WEBSITE_LOGIN_ADMIN_ONLY,
  websiteLoginView,
  WebsiteLoginGrantNotFoundError,
  WebsiteLoginNotRemovableError,
  WebsiteLoginsUnavailableError,
  type AgentDeletionWebsiteLogins,
} from '../browser/agent-website-logins.ts';
import {
  createWebsiteLogin,
  deleteWebsiteLogin,
  listWebsiteLogins,
  websiteLoginDependencies,
  WebsiteLoginInputError,
  WebsiteLoginLimitError,
  WebsiteLoginStateError,
  type WebsiteLogin,
  type WebsiteLoginDependencies,
} from '../browser/logins.ts';
import {
  findImageModel,
  OPENAI_SUBSCRIPTION_IMAGE_MODEL_ID,
  type ImageModelId,
} from '../model-catalog/image-profiles.ts';
import {
  initializeWorkspaceImageDefaultBestEffort,
  OPENAI_API_IMAGE_DEFAULT_MODEL_ID,
} from '../config/initial-image-default.ts';
import { imageModelProfileReady } from '../images/provider.ts';
import { MemoryStateError, type MemoryStateStore } from '../memory/types.ts';
import {
  RoutineStateError,
  type RoutineDefinition,
  type RoutineStore,
} from '../routines/types.ts';
import { RoutineService } from '../routines/service.ts';
import {
  requireRoutineScheduling,
  resolveRoutineCapability,
  type RoutineCapability,
} from '../routines/scheduler-adapter.ts';
import { nodeRoutineSchedulerAvailable } from '../routines/runtime-state.ts';
import { hashRoutineValue } from '../routines/ids.ts';
import { routineUpcomingRunAt } from '../routines/message-format.ts';
import {
  AUTHORITY_PAUSE_REASONS,
  reassignRoutineAgentAuthority,
  RoutineAuthorityError,
} from '../routines/agent-authority.ts';
import type { UsageStore } from '../usage/types.ts';
import type { WorkStore } from '../work/types.ts';
import { parseSlackThreadKey } from '../slack/thread-key.ts';
import { hasShownOnboardingReply } from './onboarding-proof.ts';
import { onboardingStage, onboardingTryStarted } from './onboarding-stage.ts';
import { onboardingCompanion, type CompanionFacts, type CompanionTeammateFacts, type OnboardingCompanion } from './onboarding-companion.ts';
import { readOnboardingSetup, type OnboardingSetup } from '../config/onboarding-setup.ts';
import { PREVIEW_PRACTICE_ID_PREFIX } from '../management/test-runs.ts';
import type {
  AuthControl,
  HumanIdentityDirectory,
  IdentityStore,
  SlackSetupTransaction,
} from '../identity/types.ts';
import type { SlackStateStore } from '../slack/claim-store.ts';
import {
  cancelOpenAiSubscriptionAuthorization,
  confirmOpenAiSubscriptionAccountChange,
  pollOpenAiSubscriptionAuthorization,
  startOpenAiSubscriptionAuthorization,
  type OpenAiSubscriptionAuthorizationDependencies,
  type OpenAiSubscriptionAuthorizationProtocol,
} from '../openai-subscription/device-auth.ts';
import { disconnectOpenAiSubscription } from '../openai-subscription/credentials.ts';
import { OpenAiSubscriptionError } from '../openai-subscription/errors.ts';
import {
  openAiSubscriptionAvailable,
  requireOpenAiSubscriptionAvailable,
} from '../openai-subscription/availability.ts';
import {
  MODEL_CATALOG_SETTING_KEYS,
  activateBundledModelCatalog,
  activeModelCatalogSnapshot,
  loadModelCatalog,
  readModelCatalogLkg,
  readModelCatalogMode,
  refreshModelCatalog,
  resolveActiveCatalogRoute,
  type ModelCatalogRefreshResult,
  type RefreshModelCatalogOptions,
} from '../model-catalog/index.ts';
import type {
  AgentChannelGrant,
  AgentConnectionBinding,
  AgentReferenceSummary,
  AgentScheduleReference,
  ApiConnectionConfig,
  ConnectionAccount,
  ConnectionAccountPolicy,
  CustomAgentConfig,
  McpConnectionConfig,
  McpConnectionIdentity,
  WorkspaceInstallation,
  WorkspaceModelRole,
} from '../config/types.ts';
import { appRecordOf, resourceConstraintsUnreadable, unplacedDmAccessOf, WORKSPACE_SLACK_INSTALLATION_ID } from '../config/types.ts';
import {
  envManagedSlackBehaviorKeys,
  resolveSlackBehaviorSettings,
  saveSlackBehaviorSettings,
  type SlackBehaviorPatch,
} from '../slack/behavior-settings.ts';
import { listSlackChannels, SlackChannelsError } from '../slack/channels.ts';
import {
  describeSlackCredentialSources,
  readSlackConnectionRevision,
  readStoredSlackTeamInfo,
  resolveSlackCredentials,
  resolveSlackPublicUrl,
  resolveSlackTeamInfo,
  primeStoredSlackPublicUrl,
  slackAuthTest,
  slackConversationsInfo,
  SLACK_SETTING_KEYS,
  type SlackChannelSummary,
  type SlackTeamInfo,
} from '../slack/credentials.ts';
import {
  type SlackInstallationVerificationDeps,
} from '../slack/installation-verification.ts';
import {
  buildSlackAppManifest,
  SLACK_RECOVERY_CALLBACK_PATH,
  slackManifestPrefillUrl,
} from '../slack/app-manifest.ts';
import {
  openSlackSetupTransaction,
  readSlackSetupPublicState,
  SlackAppCreationError,
  SlackAppCreationService,
} from '../slack/app-creation.ts';
import { missingRequiredSlackBotScopes } from '../slack/scopes.ts';
import { slackInstallationCredentialId } from '../slack/hosted-slack-app.ts';
import { resolveSlackInstallationExecutionContext } from '../slack/installation-execution.ts';
import {
  evaluateSlackPermissions,
  hostedSlackPermissionsUpdatePath,
  hostedSlackUpdateGrantsUserGroupToken,
  type SlackPermissionsView,
} from '../slack/hosted-permissions.ts';
import {
  clearSlackInstallationCredentials,
  readActiveSlackCredentialMetadata,
  resolveSlackInstallationCredentials,
  SlackInstallationCredentialRevisionError,
  type SlackCredentialDependencies,
  type SlackCredentialResolutionDependencies,
} from '../slack/installation-credentials.ts';
import {
  AgentAvatarError,
  agentAvatarInstallation,
  agentAvatarUrl,
  agentAvatarUrlForPresentation,
  readAgentAvatarAsset,
  uploadAgentAvatar,
} from '../slack/agent-presence/avatar-assets.ts';
import {
  prepareGeneratedGatewayAgentAvatar,
} from '../slack/agent-presence/gateway-avatar.ts';
import {
  DEFAULT_AGENT_AVATAR_FILES,
  defaultAgentAvatarSeedFor,
  nextDefaultAgentAvatarSeed,
} from '../slack/agent-presence/default-avatar-pool.ts';
import {
  AgentPresenceError,
  agentPresenceRecovery,
  classifyAgentPresenceError,
  restoreHandleRefusal,
} from '../slack/agent-presence/errors.ts';
import { alternativeAgentHandles, handlesOtherAgentsStore, normalizeAgentHandle } from '../slack/agent-presence/handles.ts';
import { agentStillInSlackRefusal } from '../slack/agent-presence/left-slack.ts';
import { reservedAgentIdentityField } from '../config/agent-id.ts';
import {
  agentPresenceAnnouncements,
  type AgentPresenceAnnouncements,
} from '../slack/agent-presence/announcements.ts';
import { AgentPresenceReconciler } from '../slack/agent-presence/reconciler.ts';
import {
  resolvePrivateAgentAudience,
  type PrivateAgentAudience,
} from '../slack/agent-access.ts';
import { createDirectSlackTransport } from '../slack/transport/direct.ts';
import { ownerUserGroupToken, ownerUserGroupTokenWorks } from '../slack/user-group-authority.ts';
import { createGatewaySlackTransport } from '../slack/transport/gateway.ts';
import { GATEWAY_HTTP_SETTING, parseHttpDeliveryState } from '../slack/gateway/http-delivery.ts';
import { createGatewayDeploymentClient, resolveChickpeaGatewayUrl } from '../slack/gateway/runtime.ts';
import { cloudflareWorkerVersionId } from '../config/cloudflare-version.ts';
import {
  GATEWAY_BINDING_SETTING,
  GATEWAY_CLAIM_SETTING,
} from '../slack/gateway/client.ts';
import {
  nodeGatewaySessionStatus,
  refreshNodeGatewaySession,
} from '../slack/gateway/node-runtime.ts';
import {
  reconcileGatewaySessionStatus,
  type GatewaySessionStatusSnapshot,
} from '../slack/gateway/session-runner.ts';
import { GatewaySlackOidcProvider } from '../auth/gateway-slack-oidc.ts';
import {
  SlackTransportError,
  type SlackChannel,
  type SlackTransport,
} from '../slack/transport/types.ts';
import { SLACK_PENDING_ENVELOPE_SETTING } from '../slack/installation-handshake.ts';
import {
  SlackInstallOAuthError,
  SlackInstallOAuthService,
  type SlackInstallOAuthResult,
} from '../slack/install-oauth.ts';
import { setCookieValues } from '../auth/cookies.ts';
import { AuthDeniedError, AuthService, AuthUnavailableError, requestPrincipal, setRequestPrincipal } from '../auth/service.ts';
import { runWithRequestTiming, serverTimingHeader, timed } from '../http/request-timing.ts';
import {
  BetterAuthDirectory,
  BetterAuthSessionAuthenticator,
} from '../auth/better-auth-principal.ts';
import { hostedLoginFence, type HostedSessionRead } from '../auth/hosted-login.ts';
import {
  resolveBetterAuthEnvironment,
  resolveBetterAuthBootstrapEnvironment,
  stableAuthSecret,
  type BetterAuthEnvironment,
} from '../auth/better-auth-environment.ts';
import { SlackAdmissionService } from '../auth/slack-admission.ts';
import { SlackOidcError } from '../auth/slack-oidc.ts';
import {
  AuthorizationError,
  canChangeAgentUnplacedDmAccess,
  canEditAgent,
  canManageOwnedResource,
  canManageWebsiteLogin,
  isOwnerSession,
  permissionForRole,
  requireAgentEdit,
  requirePermission,
  type Permission,
} from '../auth/permissions.ts';
import { validateMutationProvenance } from '../auth/request-provenance.ts';
import { isWebChatApiPath, isWebChatRequest } from '../web-chat/links.ts';
import { isWebThreadKey } from '../slack/web-conversation-id.ts';
import type { WebChatRoute, WebChatRouteHost } from './web-chat-routes.ts';
import { recoveryOnlyGate, requestAuthControl as sharedRequestAuthControl } from '../auth/request-auth-control.ts';
import { AuthRateLimitError, AuthRateLimiter } from '../auth/rate-limit.ts';
import { requestAuthSourceKey } from '../auth/source-key.ts';
import {
  SlackCredentialRecoveryError,
  SlackCredentialRecoveryService,
} from '../auth/recovery.ts';
import { PersonalTokenService } from '../auth/personal-token.ts';
import type { AdminAuthenticationService, AuthPrincipal } from '../auth/types.ts';
import { decodeRecoverySecret } from '../auth/recovery-secret.ts';
import type { ManagementStore } from '../management/store.ts';
import { createLiveWorkspaceManagementService } from '../management/live-service.ts';

const GATEWAY_RECONNECT_REQUIRED_DETAILS = new Set([
  'binding_mismatch',
  'binding_reconnect_required',
  'gateway_binding_missing',
  'gateway_binding_mismatch',
  'gateway_not_connected',
]);
const WORKER_VERSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface BetterAuthContext {
  environment: BetterAuthEnvironment;
  directory: BetterAuthDirectory;
  organizationId: string;
  /** Served for an installation its host routed by a login (installation tenancy). */
  hosted: boolean;
  /** The browser session hosted routing already read for this request. */
  routedSession: HostedSessionRead | undefined;
}

const ADMIN_ENVIRONMENT_HEALTH = [
  'ready', 'unreachable', 'stale_claim', 'identity_mismatch', 'expired_claim',
] as const;

function deployedEnvironmentIdentity(env: unknown): Record<string, unknown> | null {
  if (!isRecord(env) || !isQaTarget(env.CHICKPEA_ENV_TARGET)) return null;
  const sourceSha = env.CHICKPEA_ENV_SOURCE_REVISION;
  const dirty = env.CHICKPEA_ENV_SOURCE_DIRTY;
  const servingVersion = cloudflareWorkerVersionId(env);
  if (typeof sourceSha !== 'string' || !/^[0-9a-f]{40,64}$/u.test(sourceSha)
    || (dirty !== 'true' && dirty !== 'false')
    || !servingVersion || !WORKER_VERSION_ID_PATTERN.test(servingVersion)) {
    throw new Error('INVALID_ENVIRONMENT_IDENTITY');
  }
  // Deployment metadata can identify this build. It cannot claim that a
  // machine-local worktree lease, verifier lock, or fleet health is still live.
  return { schemaVersion: 'chickpea-environment-identity/v1',
    target: env.CHICKPEA_ENV_TARGET, sourceSha, dirty: dirty === 'true', servingVersion };
}

/**
 * Copy the machine-local fleet status into an intentionally small Admin
 * projection. Unknown fields are discarded so a malformed provider cannot
 * accidentally expose immutable IDs, credentials, or registry internals.
 */
export function projectAdminEnvironmentStatus(input: unknown): Record<string, unknown> {
  if (!isRecord(input)
    || input.schemaVersion !== 'chickpea-environment-status/v1'
    || !adminEnvironmentTimestamp(input.generatedAt)
    || !(input.registryRevision === null
      || (Number.isSafeInteger(input.registryRevision) && Number(input.registryRevision) >= 0))
    || !(input.selectedTarget === null
      || isQaTarget(input.selectedTarget))
    || !Array.isArray(input.targets)
    || !(input.sandbox === null || isRecord(input.sandbox))) {
    throw new Error('INVALID_ENVIRONMENT_STATUS');
  }
  const targets = input.targets.map(projectAdminEnvironmentTarget);
  const targetNames = targets.map((target) => target.target).sort();
  if (!validQaFleet(targetNames.map(String))) {
    throw new Error('INVALID_ENVIRONMENT_STATUS');
  }
  if (input.sandbox !== null && (
    !(input.sandbox.archiveDate === null || adminEnvironmentTimestamp(input.sandbox.archiveDate))
    || !(input.sandbox.daysUntilArchive === null || Number.isSafeInteger(input.sandbox.daysUntilArchive))
    || typeof input.sandbox.warning !== 'string'
    || !['none', '45_days', '30_days', '14_days', 'unavailable'].includes(input.sandbox.warning)
    || !Array.isArray(input.sandbox.warningDays)
    || input.sandbox.warningDays.join(',') !== '45,30,14'
    || !(input.sandbox.unusedWorkspaceSlots === null
      || (Number.isSafeInteger(input.sandbox.unusedWorkspaceSlots)
        && Number(input.sandbox.unusedWorkspaceSlots) >= 0
        && Number(input.sandbox.unusedWorkspaceSlots) <= 3))
    || !(input.sandbox.integrationHeadroom === null
      || (Number.isSafeInteger(input.sandbox.integrationHeadroom)
        && Number(input.sandbox.integrationHeadroom) >= 0)))) {
    throw new Error('INVALID_ENVIRONMENT_STATUS');
  }
  return {
    schemaVersion: 'chickpea-environment-status/v1',
    generatedAt: input.generatedAt,
    registryRevision: input.registryRevision,
    selectedTarget: input.selectedTarget,
    targets,
    sandbox: input.sandbox === null ? null : {
      archiveDate: input.sandbox.archiveDate,
      daysUntilArchive: input.sandbox.daysUntilArchive,
      warning: input.sandbox.warning,
      warningDays: [45, 30, 14],
      unusedWorkspaceSlots: input.sandbox.unusedWorkspaceSlots,
      integrationHeadroom: input.sandbox.integrationHeadroom,
    },
  };
}

function projectAdminEnvironmentTarget(input: unknown): Record<string, unknown> {
  if (!isRecord(input)
    || !isQaTarget(input.target)
    || !ADMIN_ENVIRONMENT_HEALTH.includes(input.health as typeof ADMIN_ENVIRONMENT_HEALTH[number])
    || !(input.sourceSha === null
      || (typeof input.sourceSha === 'string' && /^[0-9a-f]{7,64}$/u.test(input.sourceSha)))
    || typeof input.dirty !== 'boolean'
    || !(input.servingVersion === null
      || (typeof input.servingVersion === 'string'
        && (/^version-[A-Za-z0-9._-]{1,96}$/u.test(input.servingVersion)
          || WORKER_VERSION_ID_PATTERN.test(input.servingVersion))))
    || !(input.transport === null || input.transport === 'gateway' || input.transport === 'events')
    || input.workspaceAlias !== `env-${String(input.target)}-workspace`
    || input.appAlias !== `env-${String(input.target)}-slack-app`
    || !adminEnvironmentLabel(input.workspaceLabel)
    || !adminEnvironmentLabel(input.appLabel)
    || !(input.schemaGeneration === null
      || adminEnvironmentDisplay(
        input.schemaGeneration,
        /^d1:[A-Za-z0-9._-]{1,64};do:[A-Za-z0-9._-]{1,64}$/u,
      ))
    || !(input.lastAttestedRevision === null
      || (typeof input.lastAttestedRevision === 'string'
        && /^[0-9a-f]{7,64}(?:-dirty)?$/u.test(input.lastAttestedRevision)))
    || !isRecord(input.verifierLock)
    || typeof input.verifierLock.status !== 'string'
    || !['clear', 'live', 'stale', 'foreign'].includes(input.verifierLock.status)
    || !(input.verifierLock.ownerRunId === undefined
      || adminEnvironmentRunId(input.verifierLock.ownerRunId))) {
    throw new Error('INVALID_ENVIRONMENT_STATUS');
  }
  let claim: Record<string, unknown> | null = null;
  if (input.claim !== null) {
    if (!isRecord(input.claim)
      || !adminEnvironmentDisplay(input.claim.holderId, /^holder-[a-f0-9]{16,64}$/u)
      || !Number.isSafeInteger(input.claim.leaseAgeMs) || Number(input.claim.leaseAgeMs) < 0
      || !adminEnvironmentTimestamp(input.claim.expiresAt)) {
      throw new Error('INVALID_ENVIRONMENT_STATUS');
    }
    claim = {
      holderId: input.claim.holderId,
      leaseAgeMs: input.claim.leaseAgeMs,
      expiresAt: input.claim.expiresAt,
    };
  }
  return {
    target: input.target,
    health: input.health,
    sourceSha: input.sourceSha,
    dirty: input.dirty,
    servingVersion: input.servingVersion,
    transport: input.transport,
    workspaceAlias: input.workspaceAlias,
    workspaceLabel: input.workspaceLabel,
    appAlias: input.appAlias,
    appLabel: input.appLabel,
    claim,
    verifierLock: {
      status: input.verifierLock.status,
      ...(input.verifierLock.ownerRunId === undefined
        ? {}
        : { ownerRunId: input.verifierLock.ownerRunId }),
    },
    schemaGeneration: input.schemaGeneration,
    lastAttestedRevision: input.lastAttestedRevision,
    recoveryAction: adminEnvironmentRecoveryAction(String(input.health), String(input.target)),
  };
}

const ADMIN_ENVIRONMENT_SECRET_LIKE = /(?:xox[abprs]-|xoxe[.-]|sk-[A-Za-z0-9]|-----BEGIN|\b(?:secret|token|password|credential|cookie|private[ _-]?key|browser[ _-]?profile)\b|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|(?:^|[ (])\/(?:Users|home|private|var|tmp)\/)/iu;

function adminEnvironmentDisplay(input: unknown, grammar: RegExp): input is string {
  return typeof input === 'string'
    && grammar.test(input)
    && !ADMIN_ENVIRONMENT_SECRET_LIKE.test(input);
}

function adminEnvironmentLabel(input: unknown): input is string {
  return adminEnvironmentDisplay(input, /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,95}$/u)
    && !/^[ATUWCB][A-Z0-9]{7,}$/u.test(input);
}

function adminEnvironmentRunId(input: unknown): input is string {
  return adminEnvironmentDisplay(input, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u)
    && !/^[ATUWCB][A-Z0-9]{7,}$/u.test(input);
}

function adminEnvironmentRecoveryAction(health: string, target: string): string {
  if (health === 'ready') return 'No recovery needed.';
  if (health === 'unreachable') return `Check ${target} Worker and Slack transport reachability.`;
  if (health === 'stale_claim') return `Run npm run env -- reclaim ${target} from the intended worktree.`;
  if (health === 'expired_claim') return `Run npm run env -- reclaim ${target}.`;
  return `Run npm run env -- reconciliation ${target}.`;
}

function adminEnvironmentString(input: unknown, maximum: number): input is string {
  return typeof input === 'string' && input.length > 0 && input.length <= maximum
    && !/[\u0000-\u001f\u007f]/u.test(input);
}

function adminEnvironmentTimestamp(input: unknown): input is string {
  if (!adminEnvironmentString(input, 64) || !Number.isFinite(Date.parse(input))) return false;
  try {
    return new Date(input).toISOString() === input;
  } catch {
    return false;
  }
}

interface AdminRoutesOptions {
  codexDevice?: import('./chatgpt-connection.ts').CodexDeviceOptions;
  /** Test seam for the Agent Slack app token page: the service for an env. */
  agentSlackApps?: AgentSlackAppAdminDeps['service'];
  updateFetch?: typeof fetch | undefined;
  // Injection seam for tests/harnesses: any async ConfigStore serves the
  // routes; absent, the platform backend is resolved per request (c.env is the
  // Cloudflare bindings object there; Node ignores it).
  store?: ConfigStore | undefined;
  snapshots?: AgentSnapshotStore | undefined;
  // Same seam for the Slack-connection wizard's settings persistence.
  settings?: SettingsStore | undefined;
  productTelemetry?: ((c: Context) => ProductTelemetryCapture) | undefined;
  memory?: MemoryStateStore | undefined;
  routines?: RoutineStore | undefined;
  usage?: UsageStore | undefined;
  work?: WorkStore | undefined;
  routineCapability?: ((c: Context) => RoutineCapability) | undefined;
  slackState?: SlackStateStore | undefined;
  runtimeDrain?: ((env?: PlatformEnv) => Promise<RuntimeDrainStatus>) | undefined;
  environmentStatus?: (() => unknown | Promise<unknown>) | undefined;
  usageAdminUi?: boolean | undefined;
  authService?: AdminAuthenticationService | undefined;
  betterAuthEnvironment?: BetterAuthEnvironment | undefined;
  identity?: IdentityStore | undefined;
  management?: ManagementStore | undefined;
  managedConnectionProviders?: ManagedConnectionProviderRegistry | undefined;
  managedConnectorCatalog?: ManagedConnectorCatalog | undefined;
  composioConfiguration?: Omit<ComposioConfigurationOptions, 'env' | 'settings'> | undefined;
  composioCreateClient?: ((input: { apiKey: string }) => Promise<ComposioClientLike>) | undefined;
  composioInspectAccount?: ((input: {
    apiKey: string;
    accountRef: string;
    principalRef: string;
    toolkit: string;
    signal?: AbortSignal;
  }) => Promise<'match' | 'missing' | 'mismatch' | 'transient'>) | undefined;
  composioReconciliationTimeoutMs?: number | undefined;
  composioPreparationTimeoutMs?: number | undefined;
  slackWorkspaceNameTimeoutMs?: number | undefined;
  /**
   * Explicit encrypted Slack credential realm for tests and embedded hosts.
   * Production resolves persistent TAG_STATE and its target keyring from the
   * request environment. Merely injecting an auth IdentityStore must never
   * cause an unrelated keyring file to be created.
   */
  slackCredentials?: SlackCredentialDependencies | undefined;
  /**
   * Explicit website-login realm (settings + keyring) for tests and embedded
   * hosts. Production resolves TAG_STATE and the target keyring per request.
   */
  websiteLogins?: WebsiteLoginDependencies | undefined;
  slackAdmissionService?: SlackAdmissionService | undefined;
  gatewayAvatarPublish?: ((input: {
    workspaceId: string;
    agentId: string;
    revision: number;
    contentType: 'image/png';
    bytes: Uint8Array;
  }) => Promise<string>) | undefined;
  authSecret?: string | undefined;
  recoveryToken?: string | undefined;
  authRateLimiter?: AuthRateLimiter | undefined;
  knownProviders?: ReadonlySet<string> | undefined;
  // Injection seam for the MCP test-connection route, mirroring how the skills
  // resolve route takes a resolver: tests pass a mock so no real network
  // connect is attempted; production uses the shared discover routine.
  discoverMcp?: ((input: McpConnectInput) => Promise<McpDiscoveryResult>) | undefined;
  /** Test seam; production checks a new API connection's key on the running target. */
  connectionCheck?: ConnectionCheckOptions | undefined;
  /** Test seam for Refresh tools; production lists a reviewed connector through the SSRF-guarded fetch. */
  mcpGuardedFetch?: typeof createMcpGuardedFetch | undefined;
  startMcpOAuth?: ((
    input: StartMcpOAuthInput,
    dependencies: McpOAuthDependencies,
  ) => ReturnType<typeof startMcpOAuthAuthorization>) | undefined;
  completeMcpOAuth?: ((
    input: CompleteMcpOAuthInput,
    dependencies: McpOAuthDependencies,
  ) => ReturnType<typeof completeMcpOAuthAuthorization>) | undefined;
  cancelMcpOAuth?: ((
    state: string,
    dependencies: McpOAuthDependencies,
  ) => ReturnType<typeof cancelMcpOAuthAuthorization>) | undefined;
  resolveMcpOAuthToken?: ((
    input: ResolveMcpOAuthAccessInput,
    dependencies: McpOAuthDependencies,
  ) => ReturnType<typeof resolveMcpOAuthAccessToken>) | undefined;
  identifyMcp?: ((input: McpIdentityInput) => Promise<McpConnectionIdentity | undefined>) | undefined;
  oauthFetch?: typeof fetch | undefined;
  startApiOAuth?: ((
    input: Parameters<typeof startApiOAuthAuthorization>[0],
    dependencies: ApiOAuthDependencies,
  ) => ReturnType<typeof startApiOAuthAuthorization>) | undefined;
  completeApiOAuth?: ((
    input: { code: string; state: string },
    dependencies: ApiOAuthDependencies,
  ) => ReturnType<typeof completeApiOAuthAuthorization>) | undefined;
  cancelApiOAuth?: ((
    state: string,
    dependencies: ApiOAuthDependencies,
  ) => ReturnType<typeof cancelApiOAuthAuthorization>) | undefined;
  /** Delivery seam for resuming the exact Slack task after OAuth succeeds. */
  onOAuthContinuationReady?: ((
    continuation: OAuthContinuation,
    env: PlatformEnv | undefined,
  ) => Promise<OAuthResumeOutcome | void>) | undefined;
  openAiSubscriptionProtocol?: OpenAiSubscriptionAuthorizationProtocol | undefined;
  openAiSubscriptionNow?: (() => number) | undefined;
  openAiSubscriptionRandomBytes?: ((length: number) => Uint8Array) | undefined;
  // Catalog refresh stays deterministic in route tests without weakening the
  // immutable production origin: tests inject the transport/clock, never a URL.
  modelCatalogRefresh?: ((
    options: RefreshModelCatalogOptions,
  ) => Promise<ModelCatalogRefreshResult>) | undefined;
  modelCatalogNow?: (() => number) | undefined;
  modelCatalogRandom?: (() => number) | undefined;
  modelCatalogOwnerId?: (() => string) | undefined;
  modelCatalogFetch?: typeof fetch | undefined;
  modelCatalogTimeoutMs?: number | undefined;
  slackInstallationVerification?: SlackInstallationVerificationDeps | undefined;
  slackConversationsInfo?: typeof slackConversationsInfo | undefined;
  slackAppCreationFetch?: typeof fetch | undefined;
  slackAppCreationNow?: (() => number) | undefined;
  slackInstallFetch?: typeof fetch | undefined;
  slackInstallNow?: (() => number) | undefined;
  slackInstallRandomBytes?: ((length: number) => Uint8Array) | undefined;
  /** Agent-facing Slack capability seam. Production resolves the direct app token. */
  slackTransport?: SlackTransport | ((workspaceId: string) => Promise<SlackTransport>) | undefined;
  /** Web chat seams for route tests: the store, the secret and level of the installation, and the Slack-side admissions. */
  webChat?: Partial<Pick<WebChatRouteHost, 'webChat' | 'secret' | 'level' | 'admit' | 'press' | 'submit' | 'closed'>> | undefined;
}

const MAX_SLACK_INSTALLATION_ADMIN_BODY_BYTES = 64 * 1_024;
const MAX_AUTH_SETUP_BODY_BYTES = 8_192;
const SLACK_WORKSPACE_NAME_TIMEOUT_MS = 3_000;
const SLACK_WORKSPACE_NAME_RETRY_MS = 60_000;
const SLACK_INSTALL_BROWSER_COOKIE = '__Secure-chickpea_slack_install';
const SLACK_OIDC_BROWSER_COOKIE = '__Secure-chickpea_slack_oidc';
const SLACK_RECOVERY_BROWSER_COOKIE = '__Secure-chickpea_slack_recovery_browser';
const SLACK_RECOVERY_SESSION_COOKIE = '__Secure-chickpea_slack_recovery';
const MANAGED_AUTHORIZATION_BROWSER_COOKIE = '__Secure-chickpea_managed_authorization';
const MAX_ADMIN_MUTATION_BODY_BYTES = 1024 * 1024;
const SKILL_UPLOAD_PATH = '/admin/api/skills/upload';
// Base64 of the 8 MiB upload bound plus JSON framing.
const isLargeUpload = (path: string) => path === SKILL_UPLOAD_PATH || /^\/admin\/api\/agents\/[^/]+\/chat\/upload$/.test(path);
const MAX_SKILL_UPLOAD_BODY_BYTES = 12 * 1024 * 1024;


const nonEmptyString = v.pipe(v.string(), v.minLength(1));
const modelSpecifier = v.pipe(v.string(), v.regex(/^[^/]+\/.+$/));
const modelEffortSchema = v.picklist(MODEL_EFFORTS);
const MCP_CONNECTION_ID_PATTERN = CONNECTION_ID_PATTERN;
const agentIdSchema = v.pipe(v.string(), v.regex(AGENT_ID_PATTERN));
const openAiSubscriptionAttemptSchema = v.object({
  attemptCapability: v.pipe(v.string(), v.minLength(32), v.maxLength(512)),
});
const openAiSubscriptionStartSchema = v.object({});
const openAiAuthMethodSchema = v.object({
  method: v.picklist(['api_key', 'subscription']),
});
const workersAiEnabledSchema = v.object({
  enabled: v.boolean(),
});
const workspaceModelDefaultSchema = v.strictObject({
  modelId: modelSpecifier,
  effort: v.optional(v.nullable(modelEffortSchema)),
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(0)),
});
// Role model ids are checked against the image catalog server-side:
// `modelSpecifier` is shape-only and would happily accept a chat model in the
// image role. The regex here only bounds the string before the catalog lookup.
// `null` is the clear: it skips the catalog check and writes an unset row,
// mirroring how an Agent clears its own override with `imageModel: null`.
const workspaceModelRoleSchema = v.strictObject({
  modelId: v.nullable(modelSpecifier),
  effort: v.optional(v.nullable(modelEffortSchema)),
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(0)),
});
const chickpeaCutoverPrepareSchema = v.strictObject({
  confirm: v.literal('prepare-stage-1'),
});
const chickpeaCutoverActivateSchema = v.strictObject({
  confirm: v.literal('activate-chickpea-v1'),
  compatibilityTrafficConfirmed: v.literal(true),
  expectedInstallationRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  expectedDefaultRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
});
const chickpeaCutoverRollbackSchema = v.strictObject({
  confirm: v.literal('rollback-to-legacy'),
  expectedInstallationRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
});
const modelCatalogModeSchema = v.strictObject({
  mode: v.picklist(['hosted', 'bundled']),
});

// A profile skill. `name` must satisfy Flue's `defineSkill` rule so a stored
// row can never become a turn-killing validation throw at runtime; description
// and instructions are bounded to keep a skill focused and the prompt sane.
const skillName = v.pipe(
  v.string(),
  v.regex(SKILL_NAME_PATTERN, 'lowercase letters, digits, and single hyphens only'),
  v.maxLength(SKILL_NAME_MAX_LENGTH),
);
const skillSchema = v.object({
  name: skillName,
  // Trim so the stored value is the normalized one; skillsWriteProblem
  // refuses a whitespace-only value, which defineSkill would skip at turn time.
  description: v.pipe(v.string(), v.trim()),
  instructions: v.pipe(v.string(), v.trim()),
  enabled: v.boolean(),
  suggestedSkillId: v.optional(skillName),
  importSource: v.optional(skillImportSourceSchema),
});
const skillsSchema = v.pipe(
  v.array(skillSchema),
  v.check((skills) => skillsWriteProblem(skills) === undefined, 'skills are invalid'),
);

const oauthScopeSchema = v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(MAX_MCP_OAUTH_SCOPE_LENGTH)));
const connectionGuideSchema = v.optional(v.pipe(v.string(), v.trim(), v.maxLength(CONNECTION_GUIDE_MAX_LENGTH)));

// A single discovered-tool record stored on a Connection's last successful
// test. Bounded to keep the profile row small (matches types.ts limits).
const mcpToolInfoSchema = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)),
  title: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(160))),
  description: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(400))),
  readOnlyHint: v.optional(v.boolean()),
});

const mcpToolPoliciesSchema = v.pipe(v.record(v.pipe(v.string(), v.minLength(1), v.maxLength(120)), v.strictObject({
  effect: v.picklist(['read', 'write']),
  argumentConstraints: v.optional(v.pipe(v.record(v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
    v.pipe(v.array(v.pipe(v.string(), v.maxLength(120))), v.minLength(1), v.maxLength(50))),
    v.check((fields) => Object.keys(fields).length <= 32))),
})), v.check((policies) => Object.keys(policies).length <= MAX_MCP_TOOLS));

const mcpIdentitySchema = v.object({
  workspaceName: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160))),
  accountName: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160))),
});

// A profile Connection (remote MCP server) — POLICY ONLY. No token/header-value
// fields exist by construction, so a secrets-shaped payload can never smuggle a
// value into the profile row. The v.check runs the same SSRF guard as turn time,
// so a private/blocked URL is refused at the write boundary too.
const mcpServerSchema = v.pipe(
  v.object({
    id: v.pipe(v.string(), v.regex(MCP_CONNECTION_ID_PATTERN)),
    displayName: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
    url: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2048)),
    transport: v.picklist(['streamable-http', 'sse']),
    authMode: v.picklist(['none', 'bearer', 'oauth']),
    headerNames: v.array(v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9-]{1,128}$/))),
    credentialHeaderName: v.optional(
      v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9-]{1,128}$/)),
    ),
    // No scheme holds a control character, and fetch refuses CR, LF and NUL, so even a stored one is refused.
    credentialValuePrefix: v.optional(v.pipe(v.string(), v.maxLength(64), v.check(headerValuePrefixSendable))),
    credentialOptional: v.optional(v.boolean()),
    enabled: v.boolean(),
    lifecycleStatus: v.picklist(['pending', 'ready', 'failed']),
    statusText: v.pipe(v.string(), v.maxLength(300)),
    discoveredTools: v.pipe(v.array(mcpToolInfoSchema), v.maxLength(MAX_MCP_TOOLS)),
    toolPolicies: v.optional(mcpToolPoliciesSchema),
    allowedTools: v.pipe(
      v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120))),
      v.maxLength(MAX_MCP_TOOLS),
    ),
    oauthScope: oauthScopeSchema,
    lastCheckedAt: v.optional(v.number()),
    identity: v.optional(mcpIdentitySchema),
    presetId: v.optional(v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]{0,63}$/), v.maxLength(64))),
    guide: connectionGuideSchema,
  }),
  v.check((s) => mcpConnectionsWriteProblem([s]) === undefined, 'MCP connection is invalid'),
);

// A per-profile id must be unique because it becomes the `mcp__<id>__` tool
// prefix and the profile-scoped secret-key suffix.
const mcpServersSchema = v.pipe(
  v.array(mcpServerSchema),
  v.check((servers) => mcpConnectionsWriteProblem(servers) === undefined, 'connection ids must be unique'),
);

const connectorHost = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(253),
  v.check(isAllowedConnectorHost, 'Host not allowed'),
);

const apiConnectionFieldsSchema = v.object({
  id: v.pipe(v.string(), v.regex(CONNECTION_ID_PATTERN)),
  displayName: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  allowedHosts: v.pipe(
    v.array(connectorHost),
    v.maxLength(20),
    v.check(
      (hosts) => hosts.every((host) => !isGithubAppManagedHost(host)),
      GITHUB_API_CONNECTION_ERROR,
    ),
  ),
  pathPrefixes: v.pipe(
    // Path-only: a `?query` or `#fragment` is silently dropped by both
    // matchesEgressPrefix and just-bash, which would broaden credential
    // injection and permitted methods to the whole path. Reject them here, as
    // the host validation above already rejects smuggled URL components.
    v.array(v.pipe(v.string(), v.trim(), v.regex(/^\/[^\s?#]*$/), v.maxLength(512))),
    v.maxLength(20),
  ),
  headerName: v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9-]{1,128}$/)),
  headerValuePrefix: v.optional(v.pipe(v.string(), v.maxLength(64))),
  allowedMethods: v.pipe(
    v.array(v.picklist(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])),
    v.minLength(1),
  ),
  enabled: v.boolean(),
  authMode: v.optional(v.picklist(['credential', 'oauth'])),
  // A custom sign-in (U8) round-trips through an Agent save; its server and grant stay with it (agent-connections.ts).
  oauthProvider: v.optional(v.picklist(['google', 'custom'])),
  oauthScopes: v.optional(
    v.pipe(v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))), v.maxLength(20)),
  ),
  oauthAppType: v.optional(v.picklist(['workspace-internal', 'external'])),
  identity: v.optional(mcpIdentitySchema),
  presetId: v.optional(v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]{0,63}$/), v.maxLength(64))),
  guide: connectionGuideSchema,
  // A custom sign-in's server and grant; the write rules check them (config/api-oauth-custom-policy.ts).
  oauthServer: v.optional(v.strictObject({
    issuer: v.exactOptional(v.pipe(v.string(), v.maxLength(2_048))),
    authorizationEndpoint: v.exactOptional(v.pipe(v.string(), v.maxLength(2_048))),
    tokenEndpoint: v.exactOptional(v.pipe(v.string(), v.maxLength(2_048))),
    audience: v.exactOptional(v.pipe(v.string(), v.maxLength(512))),
    resource: v.exactOptional(v.pipe(v.string(), v.maxLength(2_048))),
  })),
  oauthGrant: v.optional(v.picklist(['client_credentials', 'authorization_code'])),
});

const apiConnectionSchema = v.pipe(
  apiConnectionFieldsSchema,
  v.check(
    (connection) => apiConnectionsWriteProblem([connection]) === undefined,
    (issue) => apiConnectionsWriteProblem([issue.input]) ?? 'API connection is invalid',
  ),
);

const apiConnectionsSchema = v.pipe(
  v.array(apiConnectionSchema),
  v.maxLength(50),
  v.check(
    (connections) => apiConnectionsWriteProblem(connections) === undefined,
    (issue) => apiConnectionsWriteProblem(issue.input) ?? 'API connections are invalid',
  ),
);

/**
 * An Agent PATCH resends the Agent's stored connections, so its handler checks
 * their value prefixes against the stored Agent; everything else is checked here.
 */
const storedApiConnectionsSchema = v.pipe(
  v.array(v.pipe(
    apiConnectionFieldsSchema,
    v.check(
      (connection) => apiConnectionsShapeProblem([connection]) === undefined,
      (issue) => apiConnectionsShapeProblem([issue.input]) ?? 'API connection is invalid',
    ),
  )),
  v.maxLength(50),
  v.check(
    (connections) => apiConnectionsShapeProblem(connections) === undefined,
    (issue) => apiConnectionsShapeProblem(issue.input) ?? 'API connections are invalid',
  ),
);

/** A read endpoint on a custom API's first host, as a path. */
const checkPathSchema = v.pipe(v.string(), v.trim(), v.maxLength(2_048), v.regex(/^\/(?!\/)\S*$/));

/**
 * Admin's edit of one connection: its name and guide, and for a custom connection how and where it sends its key.
 * `mcp` is an MCP server's key header and the text before the key, as the MCP door's mcpKeyHeader and mcpKeyPrefix.
 */
const connectionSettingsSchema = v.object({
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  label: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160)),
  guide: connectionGuideSchema,
  checkPath: v.optional(checkPathSchema),
  api: v.optional(v.object({
    allowedHosts: v.pipe(v.array(connectorHost), v.minLength(1), v.maxLength(20)),
    pathPrefixes: v.pipe(v.array(v.pipe(v.string(), v.trim(), v.regex(/^\/[^\s?#]*$/), v.maxLength(512))), v.maxLength(20)),
    headerName: v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9-]{1,128}$/)),
    headerValuePrefix: v.optional(v.pipe(v.string(), v.maxLength(64), v.check(headerValuePrefixSendable))),
    allowedMethods: v.pipe(v.array(v.picklist(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])), v.minLength(1)),
  })),
  mcp: v.optional(v.object({
    keyHeader: v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9-]{1,128}$/)),
    keyPrefix: v.pipe(v.string(), v.maxLength(64), v.check(headerValuePrefixSendable)),
  })),
});

/**
 * How an MCP server's key is sent, as the MCP door's mcpKeyShape: "Bearer " in Authorization is a bearer token;
 * any other header or prefix is that header with that prefix.
 */
function mcpKeyShape(header: string, prefix: string): Pick<ManagementMcpConnection, 'authMode' | 'headerNames' | 'credentialValuePrefix'> {
  return header.toLowerCase() === 'authorization' && prefix === 'Bearer '
    ? { authMode: 'bearer', headerNames: [] }
    : { authMode: 'none', headerNames: [header], credentialValuePrefix: prefix };
}

const connectionAccountCreateSchema = v.pipe(
  v.object({
    workspaceId: v.pipe(v.string(), v.trim(), v.regex(/^[A-Z0-9_]{2,32}$/)),
    ownerKind: v.picklist(['team', 'member']),
    providerId: v.pipe(v.string(), v.trim(), v.regex(/^[a-z0-9][a-z0-9_-]{0,127}$/)),
    label: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160)),
    purpose: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))),
    credential: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(32_768))),
    // A custom API's read endpoint to check its key at, which becomes its check once the key answers 2xx.
    checkPath: v.optional(checkPathSchema),
    api: v.optional(apiConnectionSchema),
    mcp: v.optional(mcpServerSchema),
    allowedCapabilities: v.optional(v.pipe(
      v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))),
      v.maxLength(128),
    )),
  }),
  v.check((input) =>
    Number(Boolean(input.api)) + Number(Boolean(input.mcp)) === 1,
    'exactly one connection policy is required'),
);

function managedAuthorizationRemoteRef(
  attempt: ManagedAuthorizationAttempt,
): string | undefined {
  return attempt.accountRef ?? attempt.authorizationRef;
}

const scheduleAuthorityReassignSchema = v.strictObject({
  requiredConnectionAccountIds: v.optional(v.pipe(v.array(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,200}$/))), v.maxLength(100))),
  runsAsMembershipId: v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9_-]{1,200}$/)),
  expectedAuthorityRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

const agentScheduleControlSchema = v.strictObject({
  action: v.picklist(['pause', 'resume', 'delete']),
  expectedVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  acknowledgeIrreversible: v.optional(v.boolean()),
});

const repositoryGrantSchema = v.pipe(
  v.object({
    id: v.pipe(v.string(), v.regex(AGENT_ID_PATTERN)),
    installationId: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1))),
    // Owner/repo names become egress URL prefixes — the strict patterns
    // exclude dot segments and metacharacters that URL normalization could
    // collapse into a broader prefix (see github-app.ts).
    accountLogin: v.pipe(v.string(), v.trim(), v.regex(GITHUB_OWNER_PATTERN)),
    fullName: v.pipe(v.string(), v.trim(), v.maxLength(201)),
    allRepos: v.optional(v.boolean()),
    enabled: v.boolean(),
  }),
  v.check(
    (grant) => isValidRepositoryGrantShape(grant, { requireInstallation: true }),
    'repository grant must name one repository or one whole installation',
  ),
);

const repositoriesSchema = v.pipe(
  v.array(repositoryGrantSchema),
  v.maxLength(200),
  v.check(
    (repositories) =>
      new Set(repositories.map((repository) => repository.id)).size === repositories.length,
    'repository grant ids must be unique',
  ),
);

const websiteLoginIdSchema = v.pipe(v.string(), v.regex(/^wl_[a-f0-9]{32}$/));

const websiteLoginGrantSchema = v.object({
  loginId: websiteLoginIdSchema,
  level: v.picklist(['check', 'act']),
  enabled: v.boolean(),
});

const websiteLoginsSchema = v.pipe(
  v.array(websiteLoginGrantSchema),
  v.maxLength(50),
  v.check(
    (grants) => new Set(grants.map((grant) => grant.loginId)).size === grants.length,
    'website login grants must name each login once',
  ),
);

const websiteLoginCreateSchema = v.strictObject({
  host: v.pipe(v.string(), v.maxLength(260)),
  label: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  method: v.picklist(['credentials', 'handoff']),
  username: v.optional(v.pipe(v.string(), v.maxLength(320))),
  password: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(1_024))),
  totpSeed: v.optional(v.pipe(v.string(), v.maxLength(256))),
  level: v.optional(v.picklist(['check', 'act']), 'check'),
});

const websiteLoginLevelSchema = v.strictObject({
  level: v.picklist(['check', 'act']),
});

const agentCredentialConfigurationBindingSchema = v.pipe(
  v.string(),
  v.regex(/^v1:[A-Za-z0-9_-]{43}$/),
);

const agentSchema = v.object({
  id: agentIdSchema,
  name: nonEmptyString,
  description: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))),
  handle: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120))),
  editPolicy: v.optional(v.picklist(['creator_and_admins', 'all_workspace_members'])),
  instructions: nonEmptyString,
  enabled: v.boolean(),
  model: v.optional(modelSpecifier),
  modelEffort: v.optional(v.nullable(modelEffortSchema)),
  imageModel: v.optional(modelSpecifier),
  skills: v.optional(skillsSchema, []),
  mcpServers: v.optional(mcpServersSchema, []),
  apiConnections: v.optional(apiConnectionsSchema, []),
  repositories: v.optional(repositoriesSchema, []),
  websiteLogins: v.optional(websiteLoginsSchema, []),
  // A ready-made Agent keeps the default avatar its row shows.
  avatar: v.optional(v.picklist(DEFAULT_AGENT_AVATAR_FILES)),
});

const agentPatchSchema = v.object({
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  credentialConfigurationBinding: v.optional(agentCredentialConfigurationBindingSchema),
  name: v.optional(nonEmptyString),
  description: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))),
  handle: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120))),
  editPolicy: v.optional(v.picklist(['creator_and_admins', 'all_workspace_members'])),
  unplacedDmAccess: v.optional(v.picklist(['creator_only', 'creator_and_admins'])),
  instructions: v.optional(nonEmptyString),
  enabled: v.optional(v.boolean()),
  model: v.optional(v.nullable(modelSpecifier)),
  modelEffort: v.optional(v.nullable(modelEffortSchema)),
  imageModel: v.optional(v.nullable(modelSpecifier)),
  skills: v.optional(skillsSchema),
  mcpServers: v.optional(mcpServersSchema),
  apiConnections: v.optional(storedApiConnectionsSchema),
  repositories: v.optional(repositoriesSchema),
  credentialResets: v.optional(v.strictObject({
    mcp: v.optional(v.array(v.pipe(v.string(), v.regex(MCP_CONNECTION_ID_PATTERN)))),
    api: v.optional(v.array(v.pipe(v.string(), v.regex(MCP_CONNECTION_ID_PATTERN)))),
  })),
  // Website-login grants change only through /agents/:id/website-logins.
});

const agentMemorySchema = v.strictObject({
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(0)),
  body: v.pipe(v.string(), v.maxLength(64 * 1_024)),
});

const publishAgentSchema = v.strictObject({
  workspaceId: nonEmptyString,
  channelId: nonEmptyString,
});
const retryAgentPresenceSchema = v.strictObject({
  workspaceId: v.optional(nonEmptyString),
});
const archiveAgentSchema = v.strictObject({
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  replacementDefaultAgentId: v.optional(agentIdSchema),
});
const restoreAgentSchema = v.strictObject({
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  workspaceId: v.optional(nonEmptyString),
});
const deleteAgentSchema = v.strictObject({
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  credentialConfigurationBinding: agentCredentialConfigurationBindingSchema,
});
const agentAvatarUploadSchema = v.strictObject({
  contentType: v.picklist(['image/png', 'image/jpeg', 'image/webp']),
  base64: v.pipe(v.string(), v.minLength(4), v.maxLength(750_000)),
});
const skillUploadSchema = v.strictObject({
  files: v.pipe(v.array(v.strictObject({
    name: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
    base64: v.string(),
  })), v.minLength(1)),
});

const githubOrgSchema = v.pipe(
  v.string(),
  v.trim(),
  v.regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/),
  v.maxLength(39),
);
const githubManifestSchema = v.object({ org: v.optional(githubOrgSchema) });
const githubCallbackSchema = v.object({
  code: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(1_024)),
});
const githubInstallationIdSchema = v.pipe(
  v.string(),
  v.regex(/^[1-9]\d*$/),
  v.transform(Number),
  v.integer(),
  v.maxValue(Number.MAX_SAFE_INTEGER),
);
const LEGACY_GITHUB_PAT_SETTING_KEY = 'github.pat';
const githubReposQuerySchema = v.object({
  q: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(256))),
  page: v.optional(
    v.pipe(
      v.string(),
      v.regex(/^[1-9]\d*$/),
      v.transform(Number),
      v.integer(),
      v.maxValue(Number.MAX_SAFE_INTEGER),
    ),
  ),
});

// Test-connection payload: the UNSAVED form. Secrets are transient (never
// persisted here) and merged over stored/env at handler time.
const mcpTestSchema = v.object({
  id: v.pipe(v.string(), v.regex(MCP_CONNECTION_ID_PATTERN)),
  url: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2048)),
  transport: v.picklist(['streamable-http', 'sse']),
  authMode: v.picklist(['none', 'bearer', 'oauth']),
  credentialBinding: v.optional(
    v.pipe(v.string(), v.regex(/^v2:[A-Za-z0-9_-]{43}$/)),
  ),
  bearerToken: v.optional(v.string()),
  // KEYS validated like headerNames — a raw key with ':' or CR/LF would throw
  // deep inside new Headers() and read as a misleading connect failure.
  headers: v.optional(v.record(v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9-]{1,128}$/)), v.string())),
  // The connection's known header names, so re-testing an existing connection
  // resolves STORED header values even when the operator didn't re-type them
  // (the client seeds those fields blank). Typed values in `headers` still win.
  headerNames: v.optional(v.array(v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9-]{1,128}$/)))),
});

// Secrets PUT payload — values plus the header NAMES they map to (the settings
// store has no prefix scan, so delete/describe need the name list).
const headerNameSchema = v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9-]{1,128}$/));
const credentialBindingSchema = v.pipe(
  v.string(),
  v.regex(/^v2:[A-Za-z0-9_-]{43}$/),
);

const mcpSecretsPutSchema = v.object({
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  expectedCredentialBinding: credentialBindingSchema,
  bearerToken: v.optional(v.string()),
  // Record KEYS are header names and get the same validation as headerNames —
  // an unvalidated key with ':' or CR/LF would explode later in new Headers().
  headers: v.optional(v.record(headerNameSchema, v.string())),
  headerNames: v.array(headerNameSchema),
  // Cleanup of orphans: header names removed/renamed in the editor, and a
  // bearer -> none switch, delete their stored settings instead of leaving
  // dead secrets behind under keys nothing references anymore.
  removeHeaderNames: v.optional(v.array(headerNameSchema)),
  clearBearer: v.optional(v.boolean()),
  clearOAuth: v.optional(v.boolean()),
});

const mcpOAuthStartSchema = v.object({
  scope: oauthScopeSchema,
});

const mcpSecretsDeleteSchema = v.object({
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  expectedCredentialBinding: credentialBindingSchema,
  headerNames: v.array(v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9-]{1,128}$/))),
});

const connectorSecretsPutSchema = v.object({
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  expectedCredentialBinding: credentialBindingSchema,
  credential: v.optional(v.string()),
  clearCredential: v.optional(v.boolean()),
});

const connectorSecretsDeleteSchema = v.object({
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  expectedCredentialBinding: credentialBindingSchema,
});

const apiOAuthClientSchema = v.object({
  provider: v.literal('google'),
  clientId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512)),
  clientSecret: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2_048)),
});

const agentApiOAuthClientSchema = v.object({
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  expectedCredentialBinding: credentialBindingSchema,
  provider: v.literal('google'),
  clientId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512)),
  clientSecret: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2_048)),
});

const connectionAccountOAuthStartSchema = v.object({
  scope: oauthScopeSchema,
  continuation: v.optional(v.object({
    workspaceId: v.pipe(v.string(), v.trim(), v.regex(/^[A-Z0-9_]{2,32}$/)),
    channelId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
    threadTs: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64)),
    taskId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160)),
  })),
});

const managedAuthorizationStartSchema = v.union([
  v.strictObject({
    workspaceId: v.pipe(v.string(), v.trim(), v.regex(/^[A-Z0-9_]{2,32}$/)),
    ownerKind: v.picklist(['team', 'member']),
    toolkit: v.pipe(v.string(), v.trim(), v.regex(/^[a-z0-9][a-z0-9_-]{0,127}$/)),
    access: v.picklist(['read', 'write']),
    differentAccount: v.optional(v.literal(true)),
  }),
  v.strictObject({
    workspaceId: v.pipe(v.string(), v.trim(), v.regex(/^[A-Z0-9_]{2,32}$/)),
    connectionAccountId: v.pipe(
      v.string(),
      v.trim(),
      v.regex(/^connection_[A-Za-z0-9_-]{1,180}$/),
    ),
  }),
]);

const agentPageChoiceSchema = v.union([
  v.strictObject({ mode: v.literal('all') }),
  v.strictObject({
    mode: v.literal('only'),
    pages: v.pipe(v.array(v.pipe(v.string(), v.regex(/^page_[0-9a-f]{32}$/))), v.maxLength(256)),
  }),
]);

const managedReuseSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.trim(), v.regex(/^[A-Z0-9_]{2,32}$/)),
  sourceConnectionId: v.pipe(v.string(), v.regex(/^connection_[A-Za-z0-9_-]{1,180}$/)),
  ownerKind: v.picklist(['team', 'member']),
  access: v.picklist(['read', 'write']),
  choice: agentPageChoiceSchema,
});

const agentPagesUpdateSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.trim(), v.regex(/^[A-Z0-9_]{2,32}$/)),
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  choice: agentPageChoiceSchema,
});

const googleFileLinkSchema = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2_000));

/** A Google file row's summary. A choice the store cannot read shows no summary, and the picker says why. */
function googleFileSummary(binding: AgentConnectionBinding): { fileMode: 'all' | 'only' | 'unreadable'; fileCount?: number } {
  if (resourceConstraintsUnreadable(binding)) return { fileMode: 'unreadable' };
  const choice = readGoogleFileChoice(binding);
  return choice.mode === 'only' ? { fileMode: 'only', fileCount: choice.files.size } : { fileMode: 'all' };
}

const agentFilesSearchSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.trim(), v.regex(/^[A-Z0-9_]{2,32}$/)),
  query: v.pipe(v.string(), v.maxLength(2_000)),
});

const agentFilesUpdateSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.trim(), v.regex(/^[A-Z0-9_]{2,32}$/)),
  choice: v.union([
    v.strictObject({ mode: v.literal('all') }),
    v.strictObject({
      mode: v.literal('only'),
      add: v.pipe(v.array(googleFileLinkSchema), v.maxLength(50)),
      remove: v.pipe(v.array(googleFileLinkSchema), v.maxLength(256)),
    }),
  ]),
});

const managedResourceSelectionSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.trim(), v.regex(/^[A-Z0-9_]{2,32}$/)),
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  resourceConstraints: v.pipe(
    v.record(
      v.pipe(v.string(), v.regex(/^[a-z][A-Za-z0-9]{0,127}$/)),
      v.pipe(
        v.array(v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9_-]{0,127}$/))),
        v.maxLength(256),
      ),
    ),
    v.check((value) => Object.keys(value).length <= 32, 'Too many resource keys'),
  ),
});

const managedAuthorizationRecoverySchema = v.strictObject({
  actorMembershipId: v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9_.:@-]{1,256}$/)),
});

const composioProjectSetupSchema = v.strictObject({
  projectKey: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(16_384)),
  continuation: v.optional(v.strictObject({
    agentId: agentIdSchema,
    toolkit: v.pipe(v.string(), v.trim(), v.regex(/^[a-z0-9][a-z0-9_-]{0,127}$/)),
  })),
});

const onboardingProviderSchema = v.strictObject({
  expectedRevision: v.pipe(v.string(), v.minLength(1), v.maxLength(2_048)),
  providerId: v.picklist(ONBOARDING_PROVIDER_IDS),
});

const onboardingTrySchema = v.strictObject({
  expectedRevision: v.pipe(v.string(), v.minLength(1), v.maxLength(2_048)),
  modelId: modelSpecifier,
  expectedDefaultRevision: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

const onboardingCompleteSchema = v.strictObject({
  expectedRevision: v.pipe(v.string(), v.minLength(1), v.maxLength(2_048)),
});

const onboardingConnectAgentSchema = v.strictObject({
  expectedRevision: v.pipe(v.string(), v.minLength(1), v.maxLength(2_048)),
  skipped: v.boolean(),
});

const sandboxSettingsSchema = v.object({
  enabled: v.boolean(),
  readinessConfirmed: v.optional(v.boolean()),
  allowedHosts: v.array(v.picklist(SANDBOX_PACKAGE_REGISTRY_HOSTS)),
  monthlySessionCap: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100_000)),
});

const browserKeySchema = v.object({
  apiKey: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  projectId: v.optional(v.pipe(v.string(), v.maxLength(200))),
});

const sandboxAdvancedSettingsSchema = v.object({
  allowedHosts: v.array(v.picklist(SANDBOX_PACKAGE_REGISTRY_HOSTS)),
  monthlySessionCap: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100_000)),
});

async function sandboxStatus(
  settingsStore: SettingsStore,
  configStore: ConfigStore,
  env: PlatformEnv | undefined,
) {
  const cloudflare = isCloudflareTarget();
  const hosted = deploymentServesManyInstallations(env);
  const bound = cloudflare && sandboxBindingInstalled(env);
  // The binding alone survives a deploy that failed before its Container
  // application existed; installation needs the Container too. An unknown
  // probe result keeps the binding's answer instead of inventing a failure.
  const [resolved, github, agents, containerApplication] = await Promise.all([
    resolveSandboxSettings(settingsStore, env as Record<string, unknown> | undefined),
    getGithubConnection(settingsStore, env),
    configStore.listUserAgents(),
    bound ? probeSandboxContainer(env) : null,
  ]);
  const installed = bound && containerApplication !== 'missing';
  const githubConnected = github.mode === 'app';
  const repositoryGrantReady = validEnabledRepositoryGrants(
    agents.flatMap((agent) => agent.repositories),
  ).length > 0;
  const unmetPrerequisites: string[] = [];
  if (!cloudflare) unmetPrerequisites.push('cloudflare_target');
  if (!bound) unmetPrerequisites.push('sandbox_binding');
  else if (containerApplication === 'missing') unmetPrerequisites.push('sandbox_container');
  if (!githubConnected) unmetPrerequisites.push('github_app');
  if (!repositoryGrantReady) unmetPrerequisites.push('repository_grant');
  return {
    installRequested: resolved.installRequested,
    installed,
    containerApplication,
    storedEnabled: resolved.enabled,
    enabled: installed && resolved.enabled,
    instanceType: resolved.instanceType,
    allowedHosts: resolved.allowedHosts,
    monthlySessionCap: resolved.monthlySessionCap,
    monthlySessionCapConfigured: resolved.monthlySessionCapConfigured,
    target: cloudflare ? ('cloudflare' as const) : ('node' as const),
    deploySource: cloudflare ? cloudflareBuildSource() : ('unknown' as const),
    githubConnected,
    repositoryGrantReady,
    unmetPrerequisites,
    // A deployment serving many installations runs the sandbox for them: no
    // account of theirs pays for it or needs R2.
    workersPaidNote: cloudflare && !hosted
      ? 'Requires Workers Paid. Real containers run on your Cloudflare account; a typical session costs about 1 cent. ' +
        'Workspace checkpoints also need R2 enabled on the account; the free tier is enough.'
      : null,
    // A command deploy on an account without R2 leaves out the checkpoint
    // bucket binding rather than failing; say so, with the fix.
    checkpointsNote: installed && !hosted && !workspaceCheckpointsAvailable(env as Record<string, unknown> | undefined)
      ? 'Workspace checkpoints are off until R2 is enabled, so a coding thread clones its repository again after ' +
        'the sandbox sleeps. Enable R2 in the Cloudflare dashboard, then redeploy the same way you installed the sandbox.'
      : null,
  };
}

const slackBehaviorPatchSchema = v.pipe(
  v.partial(
    v.strictObject({
      welcomeOnJoin: v.boolean(),
    }),
  ),
  v.check((patch) => Object.keys(patch).length > 0),
);
const turnRecoveryResolveSchema = v.strictObject({
  confirm: v.literal('terminalize'),
});
export function createAdminRoutes(options: AdminRoutesOptions = {}): Hono {
  const checkUpdates = createUpdateChecker({ identity: applicationIdentity, ...(options.updateFetch ? { fetch: options.updateFetch } : {}) });
  const app = new Hono();
  app.route('/', createPublicAssetRoutes());
  const principalByContext = new WeakMap<object, AuthPrincipal>();
  const chatAuditByContext = new WeakMap<object, (outcome: 'success' | 'denied') => Promise<void>>();
  const betterAuthByContext = new WeakMap<object, Promise<BetterAuthContext | undefined>>();
  const managedProvidersByContext = new WeakMap<object, ManagedConnectionProviderRegistry>();
  type ResolvedManagedProviderContext = {
    providers: ManagedConnectionProviderRegistry;
    generation: number;
    lineage: string;
    readOnly: boolean;
    /** The env the providers were resolved for; it names remote principals. */
    platformEnv?: PlatformEnv;
  };
  const resolvedManagedProvidersByContext = new WeakMap<
    object,
    Promise<ResolvedManagedProviderContext>
  >();
  const managedCatalog = options.managedConnectorCatalog ?? MANAGED_CONNECTOR_CATALOG;
  const managedCatalogDescriptor = (connector: ManagedConnectorHeader) => ({
    id: connector.id,
    toolkit: connector.toolkit,
    providerId: connector.providerId,
    label: connector.label,
    description: connector.description,
    ...(connector.providerSelection ? { providerSelection: connector.providerSelection } : {}),
    ...(connector.sharedSignIn ? { sharedSignIn: true } : {}),
  });
  const managedCatalogDescriptors = () => managedCatalog.list().map(managedCatalogDescriptor);
  const store = (c: Context) => options.store ?? getConfigStore(c.env as PlatformEnv | undefined);
  const snapshots = (c: Context) =>
    options.snapshots ?? getAgentSnapshotStore(c.env as PlatformEnv | undefined);
  const identity = (c: Context) =>
    options.identity ?? getIdentityStore(c.env as PlatformEnv | undefined);
  const settings = (c: Context) =>
    options.settings ?? getSettingsStore(c.env as PlatformEnv | undefined);
  const PLATFORM_DEFAULT_IMAGE_MODEL_ID: ImageModelId = OPENAI_API_IMAGE_DEFAULT_MODEL_ID;
  const initializeAuthenticatedWorkspaceImageDefault = async (
    c: Context,
    modelId: ImageModelId,
  ): Promise<void> => {
    await initializeWorkspaceImageDefaultBestEffort(async () => {
      const principal = principalByContext.get(c);
      if (!principal) return undefined;
      const organization = await identity(c).getOrganization();
      if (organization?.id !== principal.organizationId || !organization.slackTeamId) {
        return undefined;
      }
      return {
        config: store(c),
        workspaceId: organization.slackTeamId,
        modelId,
        membershipId: principal.membershipId,
      };
    });
  };
  // Chickpea's models come with their default image model, when the workspace
  // has chosen none and Chickpea's models serve it.
  const initializeChickpeaImageDefault = async (
    c: Context,
    workspaceId: string,
    membershipId: string | undefined,
  ): Promise<void> => {
    await initializeWorkspaceImageDefaultBestEffort(async () => {
      const profile = findImageModel(PLATFORM_DEFAULT_IMAGE_MODEL_ID);
      if (!profile || !await imageModelProfileReady(profile, c.env as PlatformEnv | undefined, settings(c))) {
        return undefined;
      }
      return {
        config: store(c),
        workspaceId,
        modelId: PLATFORM_DEFAULT_IMAGE_MODEL_ID,
        ...(membershipId ? { membershipId } : {}),
      };
    });
  };
  const productTelemetry = (c: Context) => options.productTelemetry?.(c);
  const composioConfiguration = (c: Context): ComposioConfigurationOptions => ({
    ...options.composioConfiguration,
    settings: settings(c),
    ...(c.env ? { env: c.env as PlatformEnv } : {}),
  });
  const managedProviders = (c: Context): ManagedConnectionProviderRegistry => {
    if (options.managedConnectionProviders) return options.managedConnectionProviders;
    const cached = managedProvidersByContext.get(c);
    if (cached) return cached;
    const created = createDefaultManagedConnectionProviderRegistry(
      c.env as PlatformEnv | undefined,
    );
    managedProvidersByContext.set(c, created);
    return created;
  };
  const resolvedManagedProviderContext = async (
    c: Context,
  ): Promise<ResolvedManagedProviderContext> => {
    const platformEnv = c.env ? { platformEnv: c.env as PlatformEnv } : {};
    if (options.managedConnectionProviders) {
      return {
        providers: options.managedConnectionProviders,
        generation: 1,
        lineage: '0'.repeat(24),
        readOnly: false,
        ...platformEnv,
      };
    }
    const cached = resolvedManagedProvidersByContext.get(c);
    if (cached) return cached;
    const resolving = (async (): Promise<ResolvedManagedProviderContext> => {
      let resolved: ResolvedComposioConfiguration;
      try {
        resolved = await resolveComposioConfiguration(composioConfiguration(c));
      } catch (error) {
        if (error instanceof ComposioConfigurationStateError) {
          return {
            providers: createManagedConnectionProviderRegistry([]),
            generation: 1,
            lineage: '0'.repeat(24),
            readOnly: false,
            ...platformEnv,
          };
        }
        throw error;
      }
      return {
        providers: createResolvedManagedConnectionProviderRegistry(
          resolved,
          c.env as PlatformEnv | undefined,
        ),
        generation: resolved.generation,
        lineage: composioProviderLineage(resolved),
        readOnly: resolved.readOnly,
        ...platformEnv,
      };
    })();
    resolvedManagedProvidersByContext.set(c, resolving);
    return resolving;
  };
  const resolvedConnectionAccounts = async (c: Context): Promise<ConnectionAccountService> => {
    const providerContext = await resolvedManagedProviderContext(c);
    return connectionAccounts(c, providerContext.providers);
  };
  const memberDisplayName = (c: Context) => async (membershipId: string): Promise<string | undefined> => {
    const membership = await identity(c).getMembership(membershipId);
    const user = membership && await identity(c).getUser(membership.userId);
    return user?.displayName || undefined;
  };
  /** Other Agents' names, which only Owners and Admins are shown. */
  const otherAgentNames = async (
    c: Context,
    principal: AuthPrincipal,
    agentIds: readonly string[],
  ): Promise<string[] | undefined> => {
    if (principal.role !== 'owner' && principal.role !== 'admin') return undefined;
    const agents = await Promise.all(agentIds.map((id) => store(c).getAgent(id).catch(() => undefined)));
    return agents.flatMap((agent) => agent && agent.lifecycle !== 'archived' ? [agent.name] : []);
  };
  const pageSummaryView = async (c: Context, principal: AuthPrincipal, summary: PageSummary) => {
    const alsoUsedBy = await otherAgentNames(c, principal, summary.otherAgentIds);
    const signerName = summary.signerMembershipId && await memberDisplayName(c)(summary.signerMembershipId);
    return {
      pageMode: summary.pageMode,
      ...(summary.pageCount !== undefined ? { pageCount: summary.pageCount } : {}),
      ...(summary.sharedPageCount !== undefined ? { sharedPageCount: summary.sharedPageCount } : {}),
      sharedWithOtherAgents: summary.otherAgentIds.length > 0,
      ...(alsoUsedBy?.length ? { alsoUsedBy } : {}),
      signerName: signerName || '',
      signedByYou: summary.signerMembershipId === principal.membershipId,
    };
  };
  const connectionChanged = (c: Context, message?: string) => c.json({
    error: 'managed_connection_changed',
    message: message ?? 'This connection changed while you were editing it. Reload it and try again.',
  }, 409);
  const slackCredentialDependencies = (
    c: Context,
  ): SlackCredentialDependencies | undefined => {
    if (options.slackCredentials) return options.slackCredentials;
    // Existing route unit tests inject SettingsStore plus a narrow auth-only
    // IdentityStore. They stay on the test-only encrypted compatibility realm;
    // only an explicit credential realm may pair injected state with a keyring.
    if (options.settings) return undefined;
    return getSlackCredentialDependencies(c.env as PlatformEnv | undefined);
  };
  const slackCredentialWriteTarget = (c: Context) =>
    slackCredentialDependencies(c) ?? settings(c);
  const slackCredentialResolutionDependencies = (
    c: Context,
  ): SlackCredentialResolutionDependencies | undefined =>
    options.slackCredentials
      ? options.slackCredentials
      : options.settings
      ? undefined
      : getSlackCredentialResolutionDependencies(c.env as PlatformEnv | undefined);
  const memory = (c: Context) =>
    options.memory ?? getMemoryStateStore(c.env as PlatformEnv | undefined);
  const routines = (c: Context) =>
    options.routines ?? getRoutineStore(c.env as PlatformEnv | undefined);
  const usage = (c: Context) =>
    options.usage ?? getUsageStore(c.env as PlatformEnv | undefined);
  const work = (c: Context) =>
    options.work ?? getWorkStore(c.env as PlatformEnv | undefined);
  const management = (c: Context) =>
    options.management ?? getManagementStore(c.env as PlatformEnv | undefined);
  const managementService = (c: Context) => {
    const env = c.env as PlatformEnv | undefined;
    const identityStore = identity(c);
    const settingsStore = settings(c);
    const telemetry = productTelemetry(c);
    return createLiveWorkspaceManagementService(env, {
      identity: identityStore,
      settings: settingsStore,
      usage: usage(c),
      overrides: {
        config: store(c),
        management: management(c),
        memory: memory(c),
        routines: routines(c),
        work: work(c),
        setupBaseUrl: requestOrigin(c),
        ...(telemetry ? { productTelemetry: telemetry } : {}),
        withBetterAuthAccessRevoker: async (use) =>
          use((await betterAuthContext(c))?.environment.backend),
        mcpOAuthClients: async () => (await betterAuthContext(c))?.environment.backend,
      },
    });
  };
  const sharedManagementEnabled = (!options.store && !options.identity) || Boolean(options.management);
  const slackState = (c: Context) =>
    options.slackState ?? getSlackStateStore(c.env as PlatformEnv | undefined);
  // Every Admin request reads auth control at the recovery gate, again while
  // building the Better Auth context, and again inside authentication. Each
  // read is a store round trip; these share one per request, with the
  // application's own recovery gate when it runs first (src/app.ts).
  const requestAuthControl = (c: Context): Promise<AuthControl | undefined> =>
    sharedRequestAuthControl(c, () => timed('authctl', () => identity(c).getAuthControl()));
  // Success audit writes leave the request path on Cloudflare: waitUntil keeps
  // the Worker alive until the store round trip completes, after the response
  // is sent. Hosts without an execution context (Node, unit tests) await it.
  const backgroundTask = (c: Context, task: () => Promise<void>): Promise<void> => {
    let executionContext: { waitUntil(promise: Promise<unknown>): void } | undefined;
    try {
      executionContext = c.executionCtx;
    } catch {
      executionContext = undefined;
    }
    if (executionContext && typeof executionContext.waitUntil === 'function') {
      executionContext.waitUntil(task().catch((error) => {
        console.error('[chickpea] Deferred auth audit write failed:', error instanceof Error ? error.message : 'unknown error');
      }));
      return Promise.resolve();
    }
    return task();
  };
  // A host serving many installations owns first-run setup, recovery, Slack
  // install and sign-in, the gateway, deployment activation, installing the
  // coding sandbox and the browser's key; under installation tenancy those
  // surfaces are not found, before any store read. So are the website-login
  // routes the host's browser does not serve now (hostedWebsiteLoginRoute).
  app.use('*', async (c, next) => {
    const path = canonicalRoutePath(c.req.path);
    if (isEngineConnection(path) || /^\/admin\/api\/providers\/[^/]+\/connection(?:\/|$)/.test(path)) {
      c.header('Cache-Control', 'no-store');
      if (deploymentTenancy(c.env as PlatformEnv | undefined) === 'installation') return c.json({ error: 'not_found' }, 404);
    }
    if (deploymentTenancy(c.env as PlatformEnv | undefined) === 'installation' &&
        (standaloneOnlyRoute(c.req.method, c.req.path) ||
          (websiteLoginRoute(c.req.path) && !hostedWebsiteLoginRoute(c.req.method)))) return c.notFound();
    return next();
  });
  // Wall-clock breakdown of the request, reported to authenticated Admin
  // callers as Server-Timing so browser resource timing can show where a
  // slow response spent its time.
  app.use('*', (c, next) => runWithRequestTiming(async () => {
    await next();
    if (!principalByContext.get(c)) return;
    const header = serverTimingHeader();
    if (!header) return;
    try {
      c.res.headers.set('Server-Timing', header);
    } catch {
      // Immutable headers (pass-through asset responses) keep their shape.
    }
  }));
  // The recovery gate the application mounts first (src/app.ts), with the
  // same exceptions; behind it, this one reuses its read.
  app.use('*', recoveryOnlyGate(identity));
  const runtimeDrain = options.runtimeDrain ?? readRuntimeDrainStatus;
  const usageAdminUi = (c: Context): boolean => {
    if (options.usageAdminUi !== undefined) return options.usageAdminUi;
    const platformValue = (c.env as PlatformEnv | undefined)?.USAGE_ADMIN_UI;
    const value = platformValue ?? process.env.USAGE_ADMIN_UI;
    return value === undefined || value === '1' || value === 'true';
  };
  const recoveryToken = (c: Context): string | undefined => {
    if (Object.hasOwn(options, 'recoveryToken')) return options.recoveryToken;
    const bound = (c.env as PlatformEnv | undefined)?.CHICKPEA_RECOVERY_TOKEN;
    return typeof bound === 'string' ? bound : process.env.CHICKPEA_RECOVERY_TOKEN;
  };
  const setupCapability = (c: Context): { digest: string; issuedAt: number } | undefined => {
    const env = c.env as PlatformEnv | undefined;
    const digestValue = env?.[SETUP_CAPABILITY_DIGEST_BINDING] ??
      process.env[SETUP_CAPABILITY_DIGEST_BINDING];
    const issuedValue = env?.[SETUP_CAPABILITY_ISSUED_AT_BINDING] ??
      process.env[SETUP_CAPABILITY_ISSUED_AT_BINDING];
    const digest = typeof digestValue === 'string' ? digestValue : undefined;
    const issuedAt = typeof issuedValue === 'string' || typeof issuedValue === 'number'
      ? Number(issuedValue)
      : Number.NaN;
    return digest && Number.isSafeInteger(issuedAt) ? { digest, issuedAt } : undefined;
  };
  const deploymentActivation = (
    c: Context,
  ): { digest: string; issuedAt: number } | undefined => {
    const env = c.env as PlatformEnv | undefined;
    const digestValue = env?.[DEPLOYMENT_ACTIVATION_DIGEST_BINDING] ??
      process.env[DEPLOYMENT_ACTIVATION_DIGEST_BINDING];
    const issuedValue = env?.[DEPLOYMENT_ACTIVATION_ISSUED_AT_BINDING] ??
      process.env[DEPLOYMENT_ACTIVATION_ISSUED_AT_BINDING];
    const digest = typeof digestValue === 'string' ? digestValue : undefined;
    const issuedAt = typeof issuedValue === 'string' || typeof issuedValue === 'number'
      ? Number(issuedValue)
      : Number.NaN;
    return digest && Number.isSafeInteger(issuedAt) ? { digest, issuedAt } : undefined;
  };

  // Operator-only lane attestation has its own token, separate from Admin auth.
  app.get(ENVIRONMENT_AUTHORITY_PATH, (c) => environmentAuthorityResponse({
    memberCleanup: c.req.header('X-Chickpea-Member-Cleanup') === '1',
    authorization: c.req.header('authorization'),
    env: (c.env ?? {}) as PlatformEnv,
    gateway: () => createGatewayDeploymentClient(c.env as PlatformEnv | undefined),
    session: () => readGatewaySessionStatus(c.env),
  }));
  // QA-lane connection seeding has its own lane token and acts as the
  // workspace owner; it answers nothing outside a registered QA target.
  app.get(ENVIRONMENT_MODELS_PATH, (c) => environmentModelsResponse({
    authorization: c.req.header('authorization'),
    env: (c.env ?? {}) as PlatformEnv,
    readModels: async () => {
      const configStore = store(c);
      const installation = await modelDefaultInstallation(configStore);
      if (!installation) return undefined;
      const [chat, image, coding] = await Promise.all([
        configStore.getWorkspaceModelDefault(installation.workspaceId),
        configStore.getWorkspaceModelRole(installation.workspaceId, 'image'),
        configStore.getWorkspaceModelRole(installation.workspaceId, 'coding'),
      ]);
      return {
        defaultChatModel: chat?.modelId ?? null,
        imageModel: image?.modelId ?? null,
        codingModel: coding?.modelId ?? null,
      };
    },
  }));
  app.post(ENVIRONMENT_ROUTINE_DUE_PATH, (c) => environmentRoutineDueResponse({
    authorization: c.req.header('authorization'),
    env: (c.env ?? {}) as PlatformEnv,
    readBody: () => c.req.text(),
    markDueNow: (routineId, now) => routines(c).markDueNow(routineId, now),
  }));
  app.post(ENVIRONMENT_ONBOARDING_PATH, (c) => environmentOnboardingResponse({
    authorization: c.req.header('authorization'),
    env: (c.env ?? {}) as PlatformEnv,
    readBody: () => c.req.text(),
    settings: settings(c),
  }));
  app.post(ENVIRONMENT_SEED_PATH, (c) => environmentSeedResponse({
    authorization: c.req.header('authorization'),
    env: (c.env ?? {}) as PlatformEnv,
    readBody: () => c.req.text(),
    dependencies: {
      owner: async () => {
        const context = await betterAuthContext(c);
        if (!context) return undefined;
        const organization = await context.directory.getOrganization();
        if (!organization?.slackTeamId) return undefined;
        const owner = (await context.directory.listMemberships())
          .filter((membership) => membership.role === 'owner' && membership.status === 'active' &&
            membership.organizationId === organization.id)
          .sort((left, right) => left.createdAt - right.createdAt)[0];
        if (!owner) return undefined;
        return {
          workspaceId: organization.slackTeamId,
          principal: {
            userId: owner.userId,
            membershipId: owner.id,
            organizationId: owner.organizationId,
            role: owner.role,
            authenticatorKind: 'environment_seed',
            credentialId: 'environment_seed',
            correlationId: `seed_${randomUUID().replaceAll('-', '').slice(0, 24)}`,
            machine: true,
          },
        };
      },
      agentState: async (agentId) => {
        const agent = await store(c).getAgent(agentId).catch(() => undefined);
        if (!agent) return 'missing';
        return agent.enabled && agent.lifecycle !== 'archived' ? 'ready' : 'inactive';
      },
      createFixturesAgent: async ({ id, name }) => {
        // Enabled so it can own connections; unpublished with no creator and
        // no Channel grants, so nobody reaches it in Slack or a private DM.
        await store(c).createAgent({
          id,
          name,
          description: 'Holds this QA lane\'s standing test connections.',
          instructions: 'QA fixture Agent. It holds standing test connections for verification runs.',
          enabled: true,
          lifecycle: 'active',
          editPolicy: 'creator_and_admins',
          configurationGeneration: 1,
          skills: [],
          mcpServers: [],
          apiConnections: [],
          repositories: [],
        });
      },
      existingConnection: async ({ agentId, workspaceId, presetId }) => {
        const configStore = store(c);
        const bindings = (await configStore.listAgentConnectionBindings(agentId))
          .filter((binding) => binding.providerId === presetId);
        if (bindings.length === 0) return undefined;
        const accounts = await configStore.listConnectionAccounts(workspaceId);
        const connectionId = bindings
          .map((binding) => accounts.find((account) => account.id === binding.connectionAccountId))
          .find((account) => account && account.lifecycle !== 'revoked')?.id;
        if (!connectionId) return undefined;
        const fingerprint = await settings(c).getSetting(seedFingerprintSettingKey(connectionId));
        return { connectionId, ...(fingerprint ? { fingerprint } : {}) };
      },
      createConnection: async ({ owner, agentId, preset, fields }) => {
        const prepared = await prepareSeededCatalogConnection(preset, fields);
        const { account } = await connectionAccounts(c).createForAgent({
          principal: owner.principal,
          agentId,
          workspaceId: owner.workspaceId,
          ownerKind: 'team',
          providerId: preset.id,
          label: preset.name,
          policy: prepared.policy,
          ...(prepared.credential ? { credential: prepared.credential } : {}),
          allowedCapabilities: prepared.allowedCapabilities,
          ...(prepared.identity ? { identity: prepared.identity } : {}),
        });
        return account.id;
      },
      replaceConnection: async ({ owner, agentId, connectionId, preset, fields }) => {
        const configStore = store(c);
        const account = (await configStore.listConnectionAccounts(owner.workspaceId))
          .find((candidate) => candidate.id === connectionId);
        const binding = await configStore.getAgentConnectionBindingForAccount(connectionId);
        if (!account || !binding || !canManageOwnedResource(owner.principal, account) ||
            !canEditAgent(owner.principal, await configStore.getAgent(agentId)) ||
            binding.agentId !== agentId || account.providerId !== preset.id ||
            account.workspaceId !== owner.workspaceId || account.lifecycle === 'revoked') {
          throw new Error('target_changed');
        }
        const prepared = await prepareSeededCatalogConnection(preset, fields);
        await replaceCatalogConnection({
          editor: { kind: 'member', membershipId: owner.principal.membershipId },
          config: configStore,
          settings: settings(c),
          ...(c.env ? { platformEnv: c.env as PlatformEnv } : {}),
          account,
          binding,
          prepared,
        });
      },
      recordFingerprint: ({ connectionId, fingerprint }) =>
        settings(c).setSetting(seedFingerprintSettingKey(connectionId), fingerprint),
      adminSetupUrl: ({ agentId, presetId }) => new URL(
        `/admin/agents/${encodeURIComponent(agentId)}/connections/new/${encodeURIComponent(presetId)}/team`,
        new URL(c.req.url).origin,
      ).href,
    },
  }));
  // A deploy is not ready merely because one edge serves the new module. For
  // an installed shared Slack gateway, its long-lived Durable Object must also
  // report the same Worker version before the deploy wrapper announces success.
  app.post('/internal/deployment/ready', async (c) => {
    c.header('Cache-Control', 'no-store');
    const authority = deploymentActivation(c);
    const authorization = c.req.header('authorization') ?? '';
    const match = authorization.match(/^Bearer ([A-Za-z0-9_-]{43})$/);
    if (!authority || !match || !await verifyDeploymentActivation({
      capability: match[1]!,
      digest: authority.digest,
      issuedAt: authority.issuedAt,
    })) return c.notFound();

    const targetVersion = c.req.header('x-chickpea-target-version')?.trim();
    const currentVersion = cloudflareWorkerVersionId(c.env);
    if (!targetVersion || !WORKER_VERSION_ID_PATTERN.test(targetVersion)) {
      return c.json({ error: 'invalid_target_version' }, 400);
    }
    if (!currentVersion || currentVersion !== targetVersion) {
      c.header('Retry-After', '1');
      return c.json({ error: 'worker_version_pending' }, 409);
    }

    try {
      const recoveryDigest = c.req.header('x-chickpea-recovery-digest');
      if (recoveryDigest !== undefined) {
        if (!/^[A-Za-z0-9_-]{43}$/.test(recoveryDigest)) return c.json({error:'invalid_recovery_digest'}, 400);
        const recovery = await provisionDeploymentRecovery(settings(c), targetVersion, recoveryDigest, authority.issuedAt);
        if (recovery.binding !== null) await createGatewayDeploymentClient(c.env as PlatformEnv | undefined).claimHttpDeliveryOwner();
        if (recovery.binding !== null && recovery.intent === 'upgrade') {
          const publicOrigin = await resolveSlackPublicUrl(c.env as PlatformEnv | undefined, settings(c)) ?? requestOrigin(c);
          const active = await createGatewayDeploymentClient(c.env as PlatformEnv | undefined).ensureHttpDelivery(publicOrigin, {
            authorizeResume: () => deploymentUpgradeAllowed(settings(c), recovery),
          });
          if (!active && await settings(c).getSetting(GATEWAY_HTTP_SETTING)) {
            c.header('Retry-After', '1');
            return c.json({error:'gateway_upgrade_pending'}, 503);
          }
        }
      }
      const gatewayConfigured = Boolean(
        await settings(c).getSetting(GATEWAY_BINDING_SETTING),
      );
      if (!gatewayConfigured) return c.body(null, 204);
      const gateway = await readGatewaySessionStatus(c.env, { confirm: true });
      if (!gateway.healthy || gateway.versionId !== targetVersion) {
        c.header('Retry-After', '1');
        return c.json({ error: gateway.detail ?? 'gateway_session_offline' }, 503);
      }
      return c.body(null, 204);
    } catch {
      c.header('Retry-After', '1');
      return c.json({ error: 'deployment_readiness_unavailable' }, 503);
    }
  });
  app.post('/internal/deployment/recover-delivery', async (c) => {
    c.header('Cache-Control', 'no-store');
    const targetVersion = c.req.header('x-chickpea-target-version')?.trim();
    const currentVersion = cloudflareWorkerVersionId(c.env);
    if (!targetVersion || !currentVersion || targetVersion !== currentVersion) return c.notFound();
    try {
      const authorization = c.req.header('authorization') ?? '';
      const authority = await beginDeploymentRecovery(settings(c), currentVersion, authorization);
      if (!authority) return c.notFound();
      if (authority.binding === null) return c.body(null, 204);
      await createGatewayDeploymentClient(c.env as PlatformEnv | undefined).rollbackHttpDelivery(authority.binding);
      const gateway = await readGatewaySessionStatus(c.env);
      const deliveryRaw = await settings(c).getSetting(GATEWAY_HTTP_SETTING);
      const delivery = parseHttpDeliveryState(deliveryRaw);
      if ((deliveryRaw && (!delivery || delivery.mode !== 'socket' || delivery.rollback || delivery.registration)) ||
          !gateway.healthy || gateway.versionId !== targetVersion ||
          !await authorizeDeploymentRecovery(settings(c), currentVersion, authorization)) return c.json({error:'gateway_recovery_pending'}, 503);
      return c.body(null, 204);
    } catch {
      return c.json({error:'gateway_recovery_pending'}, 503);
    }
  });
  const slackApiBaseUrl = (c: Context): string | undefined => {
    const bound = (c.env as PlatformEnv | undefined)?.SLACK_API_URL;
    const value = typeof bound === 'string' ? bound : process.env.SLACK_API_URL;
    const normalized = value?.trim().replace(/\/+$/, '');
    return normalized || undefined;
  };
  const slackInstallService = (c: Context): SlackInstallOAuthService | undefined => {
    const credentials = slackCredentialDependencies(c);
    if (!credentials) return undefined;
    const apiBaseUrl = slackApiBaseUrl(c);
    const telemetry = productTelemetry(c);
    return new SlackInstallOAuthService({
      identity: identity(c),
      credentials,
      config: store(c),
      settings: settings(c),
      ...(telemetry ? { productTelemetry: telemetry } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(options.slackInstallFetch ? { fetch: options.slackInstallFetch } : {}),
      ...(options.slackInstallNow ? { now: options.slackInstallNow } : {}),
      ...(options.slackInstallRandomBytes ? { randomBytes: options.slackInstallRandomBytes } : {}),
      ...(options.slackInstallationVerification
        ? { verification: options.slackInstallationVerification }
        : {}),
    });
  };
  const slackRecoveryService = (c: Context): SlackCredentialRecoveryService | undefined => {
    const credentials = slackCredentialDependencies(c);
    const token = recoveryToken(c);
    if (!credentials || !token || !isValidRecoveryConfiguration(token)) return undefined;
    const apiBaseUrl = slackApiBaseUrl(c);
    return new SlackCredentialRecoveryService({
      identity: identity(c),
      credentials,
      config: store(c),
      settings: settings(c),
      expectedRecoveryToken: token,
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(options.slackInstallFetch ? { fetch: options.slackInstallFetch } : {}),
      ...(options.slackInstallNow ? { now: options.slackInstallNow } : {}),
      ...(options.slackInstallRandomBytes ? { randomBytes: options.slackInstallRandomBytes } : {}),
      ...(options.slackInstallationVerification
        ? { verification: options.slackInstallationVerification }
        : {}),
    });
  };
  const slackAdmissionContext = async (c: Context): Promise<{
    service: SlackAdmissionService;
    limiterSecret: string;
  } | undefined> => {
    if (options.slackAdmissionService) {
      const limiterSecret = options.authSecret ?? options.recoveryToken;
      if (!limiterSecret) return undefined;
      return {
        service: options.slackAdmissionService,
        limiterSecret,
      };
    }
    const credentials = slackCredentialDependencies(c);
    if (!credentials) return undefined;
    const identityStore = identity(c);
    const control = await identityStore.getAuthControl();
    const environment = options.betterAuthEnvironment ?? (
      control?.authMode === 'slack_active'
        ? await resolveBetterAuthEnvironment({
            control,
            platformEnv: c.env as PlatformEnv | undefined,
            recoveryToken: recoveryToken(c),
            authSecret: options.authSecret,
          })
        : await resolveBetterAuthBootstrapEnvironment({
            canonicalOrigin: requestOrigin(c),
            platformEnv: c.env as PlatformEnv | undefined,
            recoveryToken: recoveryToken(c),
            authSecret: options.authSecret,
          })
    );
    if (!environment || environment.baseURL !== requestOrigin(c)) return undefined;
    const apiBaseUrl = slackApiBaseUrl(c);
    const gatewayInstallation = (await store(c).listWorkspaceInstallations()).find(
      (installation) => installation.transportMode === 'gateway',
    );
    const gatewayClient = gatewayInstallation
      ? createGatewayDeploymentClient(c.env as PlatformEnv | undefined)
      : undefined;
    const gatewayBinding = gatewayClient ? await gatewayClient.loadBinding() : undefined;
    return {
      service: new SlackAdmissionService({
        identity: identityStore,
        credentials,
        environment,
        onFirstOwnerActivated: async ({ workspaceId, slackUserId }) => {
          await Promise.allSettled([
            beginOnboardingJourney(settings(c)),
            (async () => {
              const resolution = await identityStore.resolveSlackIdentity(workspaceId, slackUserId);
              if (!resolution || resolution.membership.status !== 'active') return;
              await management(c).claimIntroduction({
                organizationId: resolution.membership.organizationId,
                userId: resolution.user.id,
                workspaceId,
                slackUserId,
                trigger: 'first_owner',
                at: Date.now(),
              });
            })(),
          ]);
        },
        ...(gatewayClient && gatewayBinding
          ? {
              gateway: new GatewaySlackOidcProvider(gatewayClient),
              credentialProvider: async () => ({
                appId: gatewayBinding.appId,
                clientId: gatewayBinding.clientId,
                teamId: gatewayBinding.workspaceId,
                connectionRevision: gatewayBinding.bindingId,
              }),
            }
          : {}),
        ...(apiBaseUrl ? { slackApiBaseUrl: apiBaseUrl } : {}),
      }),
      limiterSecret: environment.secret,
    };
  };
  const agentSlackTransport = async (
    c: Context,
    workspaceId: string,
  ): Promise<SlackTransport> => {
    if (typeof options.slackTransport === 'function') {
      return options.slackTransport(workspaceId);
    }
    if (options.slackTransport) return options.slackTransport;
    const installation = await store(c).getWorkspaceInstallation(workspaceId);
    if (!installation) {
      throw new AgentPresenceError(
        'slack_operation_failed',
        'Connect Chickpea to this Slack workspace before publishing an Agent.',
      );
    }
    if (installation.transportMode === 'gateway') {
      return createGatewaySlackTransport(
        createGatewayDeploymentClient(c.env as PlatformEnv | undefined),
      );
    }
    const credentials = await resolveSlackInstallationCredentials(
      slackInstallationCredentialId(c.env as PlatformEnv | undefined),
      c.env as PlatformEnv | undefined,
      slackCredentialResolutionDependencies(c) ?? settings(c),
    );
    if (!credentials.botToken) {
      throw new AgentPresenceError(
        'slack_operation_failed',
        'Connect Chickpea to Slack before publishing an Agent.',
      );
    }
    return createDirectSlackTransport(credentials.botToken, ownerUserGroupToken(credentials, settings(c)));
  };
  const ensureGeneratedGatewayAvatar = async (
    c: Context,
    current: CustomAgentConfig,
    workspaceId: string,
  ): Promise<CustomAgentConfig> => {
    const installation = await store(c).getWorkspaceInstallation(workspaceId);
    const injectedPublish = options.gatewayAvatarPublish;
    return prepareGeneratedGatewayAgentAvatar({
      workspaceId,
      installation,
      agent: current,
      publish: (candidate) => injectedPublish
        ? injectedPublish(candidate)
        : createGatewayDeploymentClient(c.env as PlatformEnv | undefined)
            .publishAvatar(candidate),
      updateAgent: (agentId, patch, expectedRevision) =>
        store(c).updateAgent(agentId, patch, expectedRevision, 'system'),
    });
  };
  const presenceReconciler = (
    c: Context,
    transport: SlackTransport,
    announce: AgentPresenceAnnouncements | null,
  ): AgentPresenceReconciler => {
    const agentApps = agentAppPresenceHooks(c.env as PlatformEnv | undefined, settings(c));
    return new AgentPresenceReconciler({ config: store(c), transport, announce, ...(agentApps ? { agentApps } : {}) });
  };
  const reconcileAgentSlackPresence = async (
    c: Context,
    agent: CustomAgentConfig,
    actor: { principal: AuthPrincipal; slackUserId: string; slackTeamId: string },
    options: { edited?: boolean } = {},
  ): Promise<CustomAgentConfig> => {
    const workspaceId = actor.slackTeamId;
    const transport = await agentSlackTransport(c, workspaceId);
    const reconciler = presenceReconciler(c, transport, presenceAnnouncements(c, transport));
    if (agent.slackPresence?.desiredState === 'disabled') return reconciler.retry(agent.id);
    const pendingGrants = (await store(c).listAgentChannelGrants()).filter(
      (grant) => grant.agentId === agent.id && grant.workspaceId === workspaceId &&
        grant.status !== 'active',
    );
    // An edit never finishes a Channel add for an off Agent; Retry asks, and is refused until it is on.
    if (pendingGrants.length === 0 || (options.edited && !agent.enabled)) return reconciler.retry(agent.id);
    // An edit reaches Slack's user group first: a pending Channel add's own
    // publish needs the editor in that Channel, and must not hold the edit back.
    let updated = options.edited ? await reconciler.retry(agent.id) : agent;
    for (const pendingGrant of pendingGrants) {
      updated = (await reconciler.publish({
        workspaceId,
        agentId: agent.id,
        channelId: pendingGrant.channelId,
        actorMembershipId: actor.principal.membershipId,
        actorSlackUserId: actor.slackUserId,
      })).agent;
    }
    return updated;
  };
  // Installs store no workspace name until something asks Slack for it here.
  // Onboarding reads poll, so asking Slack holds off the next ask for a
  // minute, unless the answer names the workspace.
  const slackWorkspaceNameAskedAt = new Map<string, number>();
  const slackWorkspaceName = async (c: Context, teamId: string): Promise<string | undefined> => {
    if (options.slackAdmissionService && !options.slackCredentials && !options.slackTransport) {
      return undefined;
    }
    const storedTeamName = (await settings(c).getSetting(SLACK_SETTING_KEYS.teamName))?.trim();
    if (storedTeamName) return storedTeamName;
    const askedAt = slackWorkspaceNameAskedAt.get(teamId);
    if (askedAt !== undefined && Date.now() - askedAt < SLACK_WORKSPACE_NAME_RETRY_MS) return undefined;
    const teamName = await askSlackWorkspaceName(c, teamId);
    if (teamName) slackWorkspaceNameAskedAt.delete(teamId);
    return teamName;
  };
  const askSlackWorkspaceName = async (c: Context, teamId: string): Promise<string | undefined> => {
    const settingsStore = settings(c);
    const installation = await store(c).getWorkspaceInstallation(teamId);
    if (installation || options.slackTransport) {
      try {
        const transport = await agentSlackTransport(c, teamId);
        slackWorkspaceNameAskedAt.set(teamId, Date.now());
        // The transport takes no signal, so stop waiting rather than cancel.
        const bound = AbortSignal.timeout(options.slackWorkspaceNameTimeoutMs ?? SLACK_WORKSPACE_NAME_TIMEOUT_MS);
        const live = await Promise.race([
          transport.getWorkspaceInfo?.(),
          new Promise<undefined>((resolve) => bound.addEventListener('abort', () => resolve(undefined), { once: true })),
        ]);
        if (live?.teamId === teamId && live.teamName?.trim()) {
          const teamName = live.teamName.trim().slice(0, 120);
          await settingsStore.setSetting(SLACK_SETTING_KEYS.teamName, teamName);
          return teamName;
        }
      } catch {
        // Workspace metadata is presentation-only. Keep the connected install
        // usable when Slack or the private gateway cannot answer this backfill.
      }
    }

    const credentials = slackCredentialDependencies(c);
    if (!credentials) return undefined;
    try {
      const resolved = await resolveSlackInstallationCredentials(
        slackInstallationCredentialId(c.env as PlatformEnv | undefined),
        c.env as PlatformEnv | undefined,
        credentials,
      );
      if (!resolved.botToken) return undefined;
      slackWorkspaceNameAskedAt.set(teamId, Date.now());
      const live = await slackAuthTest(
        resolved.botToken,
        AbortSignal.timeout(options.slackWorkspaceNameTimeoutMs ?? SLACK_WORKSPACE_NAME_TIMEOUT_MS),
      );
      if (live.ok && live.teamId === teamId && live.teamName?.trim()) {
        const teamName = live.teamName.trim().slice(0, 120);
        await settingsStore.setSetting(SLACK_SETTING_KEYS.teamName, teamName);
        return teamName;
      }
      return undefined;
    } catch {
      return undefined;
    }
  };
  const slackWorkspaceDescriptor = async (c: Context): Promise<{
    teamId: string;
    teamName?: string;
  } | undefined> => {
    const organization = await identity(c).getOrganization();
    if (!organization?.slackTeamId) return undefined;
    const teamId = organization.slackTeamId;
    const teamName = await slackWorkspaceName(c, teamId);
    return teamName ? { teamId, teamName } : { teamId };
  };
  const channelDirectories = new WeakMap<object, ChannelDirectoryCache<Awaited<ReturnType<SlackTransport["listChannels"]>>>>();
  const discoverSlackChannels = async (
    c: Context,
  ): Promise<{
    channels: SlackChannelSummary[];
    truncated: boolean;
    connected: boolean;
    teamInfo: SlackTeamInfo;
  }> => {
    const platformEnv = c.env as PlatformEnv | undefined;
    const settingsStore = settings(c);
    const [installations, credentials] = await Promise.all([
      store(c).listWorkspaceInstallations(),
      resolveSlackCredentials(
        platformEnv,
        settingsStore,
        slackCredentialResolutionDependencies(c),
      ),
    ]);
    let descriptor: { teamId: string; teamName?: string } | undefined;
    try {
      descriptor = await slackWorkspaceDescriptor(c);
    } catch {
      // Token-authenticated fixtures can predate organization metadata.
    }
    const installation = installations.find(({ workspaceId, health }) =>
      health !== 'revoked' && (!descriptor || workspaceId === descriptor.teamId)
    );
    const workspaceId = descriptor?.teamId ?? installation?.workspaceId;
    const connected = Boolean(
      (options.slackTransport && workspaceId) || installation || credentials.botToken,
    );

    if (workspaceId && (options.slackTransport || installation)) {
      try {
        // Scope cached discovery to this environment and installation revision.
        // Live membership and channel authorization continue to use the transport.
        const scope = platformEnv ?? settingsStore;
        let directory = channelDirectories.get(scope);
        if (!directory) {
          directory = new ChannelDirectoryCache();
          channelDirectories.set(scope, directory);
        }
        const key = JSON.stringify([workspaceId, installation?.revision, installation?.gatewayBindingId, installation?.appId]);
        const listed = await directory.get(key,
          async () => (await agentSlackTransport(c, workspaceId)).listChannels(),
          c.req.query('refresh') === '1');
        return {
          channels: listed.channels
            .filter(({ archived }) => !archived)
            .map((channel) => ({
              id: channel.id,
              name: channel.name ?? channel.id,
              isPrivate: channel.private,
              isMember: channel.member,
            })),
          truncated: listed.truncated,
          connected,
          teamInfo: { teamId: workspaceId, teamName: descriptor?.teamName },
        };
      } catch (error) {
        // A legacy direct install can have a valid token before it has a
        // WorkspaceInstallation record. Keep that narrow fallback operational.
        if (!credentials.botToken) throw error;
      }
    }

    if (credentials.botToken) {
      const listed = await listSlackChannels(credentials.botToken, {
        refresh: c.req.query('refresh') === '1',
      });
      const teamInfo = await resolveTeamInfoSafely(
        platformEnv,
        settingsStore,
        slackCredentialResolutionDependencies(c),
      );
      return { ...listed, connected: true, teamInfo };
    }
    return {
      channels: [],
      truncated: false,
      connected,
      teamInfo: { teamId: workspaceId, teamName: descriptor?.teamName },
    };
  };
  const agentActor = async (c: Context): Promise<{
    principal: AuthPrincipal;
    slackUserId: string;
    slackTeamId: string;
  }> => {
    const principal = principalByContext.get(c);
    if (!principal) throw new AuthorizationError('principal_required');
    const membership = await identity(c).getMembership(principal.membershipId);
    const user = membership ? await identity(c).getUser(membership.userId) : undefined;
    if (!membership || membership.status !== 'active' || !user) throw new AuthorizationError();
    return { principal, slackUserId: user.slackUserId, slackTeamId: user.slackTeamId };
  };
  const memberVisibleAgentChannels = async (
    c: Context,
    grants: readonly AgentChannelGrant[],
  ): Promise<ReadonlyMap<string, SlackChannel>> => {
    try {
      const actor = await agentActor(c);
      const transport = await agentSlackTransport(c, actor.slackTeamId);
      const [directory, memberChannels] = await Promise.all([
        transport.listChannels(),
        transport.listMemberChannels(actor.slackUserId).catch(() => {
          // Public Channels remain workspace-visible. Private Channels fail closed
          // when Slack cannot prove the current actor still belongs to them.
          console.warn('[chickpea] Member private-Channel projection unavailable');
          return undefined;
        }),
      ]);
      const grantedKeys = new Set(grants
        .filter(({ workspaceId }) => workspaceId === actor.slackTeamId)
        .map(({ workspaceId, channelId }) => agentChannelProjectionKey(workspaceId, channelId)));
      return new Map(directory.channels.flatMap((channel) => {
        const key = agentChannelProjectionKey(actor.slackTeamId, channel.id);
        if (!grantedKeys.has(key) || channel.archived) return [];
        if (channel.private && (!channel.member || !memberChannels?.has(channel.id))) return [];
        return [[key, channel] as const];
      }));
    } catch {
      // Agent configuration stays usable without exposing cached destination
      // labels or ids when current Slack visibility cannot be established.
      console.warn('[chickpea] Member Agent Channel projection unavailable');
      return new Map();
    }
  };
  const privateAgentAudience = async (
    c: Context,
    agent: CustomAgentConfig,
  ): Promise<PrivateAgentAudience> => {
    try {
      const actor = await agentActor(c);
      const grants = await store(c).listAgentChannelGrants(actor.slackTeamId);
      const activeAgentGrants = grants.filter((grant) =>
        grant.agentId === agent.id && grant.status === 'active'
      );
      return resolvePrivateAgentAudience({
        agent,
        workspaceId: actor.slackTeamId,
        grants,
        ...(activeAgentGrants.length > 0
          ? {
              transport: await agentDmPlacementFacts(
                c.env as PlatformEnv | undefined,
                agent,
                await agentSlackTransport(c, actor.slackTeamId),
              ),
            }
          : {}),
      });
    } catch {
      console.warn('[chickpea] Agent private-use audience unavailable');
      return 'unavailable';
    }
  };
  const agentAvatarOrigin = (c: Context) => ({
    publicOrigin: requestOrigin(c),
    installationId: agentAvatarInstallation(c.env as PlatformEnv | undefined),
  });
  const presenceAnnouncements = (
    c: Context,
    transport: SlackTransport,
  ): AgentPresenceAnnouncements => {
    const origin = agentAvatarOrigin(c);
    return agentPresenceAnnouncements({
      transport,
      installationBot: transport,
      welcomeOnJoin: async () => (await resolveSlackBehaviorSettings(
        c.env as PlatformEnv | undefined,
        settings(c),
      )).welcomeOnJoin.value,
      avatarUrl: (agent) => agentAvatarUrlForPresentation(
        agent,
        origin.publicOrigin,
        origin.installationId,
      ),
      management: { queueOwedAgentWelcome: (input) => management(c).queueOwedAgentWelcome(input) },
    });
  };
  // Agents in one listing mostly share a model; resolve each model's efforts once.
  const agentModelsForRequest = (c: Context): AgentProjectionModels => {
    const env = c.env as PlatformEnv | undefined;
    const resolved = new Map<string, Promise<ModelEffort[]>>();
    return {
      efforts: (model) => {
        let efforts = resolved.get(model);
        if (!efforts) {
          efforts = resolveModelEfforts(model, { settings: settings(c), env });
          resolved.set(model, efforts);
        }
        return efforts;
      },
      displayName: (model) => chatModelName(model, env),
    };
  };
  const agentAdminProjectionForRequest = async (
    c: Context,
    agent: CustomAgentConfig,
    extraAccess: { privateUseAudience?: PrivateAgentAudience } = {},
  ): Promise<object> => {
    const principal = principalByContext.get(c);
    const agentGrants = (await store(c).listAgentChannelGrants())
      .filter(({ agentId }) => agentId === agent.id);
    const visibleMemberChannels = principal?.role === 'member'
      ? agentGrants.length > 0
        ? await memberVisibleAgentChannels(c, agentGrants)
        : new Map<string, SlackChannel>()
      : undefined;
    return agentAdminProjection(agent, store(c), snapshots(c), agentAvatarOrigin(c), agentModelsForRequest(c), undefined, {
      canEdit: principal ? canEditAgent(principal, agent) : true,
      canChangeUnplacedDmAccess: principal ? canChangeAgentUnplacedDmAccess(principal, agent) : true,
      ...extraAccess,
      ...(visibleMemberChannels ? { visibleMemberChannels } : {}),
    });
  };
  const routineAccessByContext = new WeakMap<object, RoutineContentAccessResolver>();
  const routineContentAccess = (c: Context): RoutineContentAccessResolver => {
    const current = routineAccessByContext.get(c);
    if (current) return current;
    const created = new RoutineContentAccessResolver({
      work: work(c),
      actor: async () => {
        const actor = await agentActor(c);
        return { slackTeamId: actor.slackTeamId, slackUserId: actor.slackUserId };
      },
      transport: (workspaceId) => agentSlackTransport(c, workspaceId),
    });
    routineAccessByContext.set(c, created);
    return created;
  };
  const connectionAccounts = (
    c: Context,
    providers: ManagedConnectionProviderRegistry = managedProviders(c),
  ): ConnectionAccountService => {
    const telemetry = productTelemetry(c);
    return new ConnectionAccountService({
      config: store(c),
      settings: settings(c),
      managedProviders: providers,
      managedCatalog,
      ...(telemetry ? { productTelemetry: telemetry } : {}),
      telemetrySurface: 'admin',
      ...(c.env ? { platformEnv: c.env as PlatformEnv } : {}),
    });
  };
  const resumeComposioReconciliation = async (
    c: Context,
    requestSignal?: AbortSignal,
  ) => {
    let resolved = await resolveComposioConfiguration(composioConfiguration(c));
    if (!resolved.reconciliationPending) return resolved;
    if (resolved.desiredState === 'disabled' || !resolved.apiKey) {
      const marked = await markManagedProviderAccountsUnavailable(
        store(c),
        { adapterId: 'composio' },
      );
      if (marked.retryable === 0) {
        await completeComposioReconciliation(resolved.generation, composioConfiguration(c));
        return resolveComposioConfiguration(composioConfiguration(c));
      }
      return resolved;
    }
    const reconciliationSignal = requestSignal ?? AbortSignal.any([
        c.req.raw.signal,
        AbortSignal.timeout(options.composioReconciliationTimeoutMs ?? 30_000),
      ]);
    const inspect = options.composioInspectAccount
      ? ({ accountRef, principalRef, toolkit }: {
          accountRef: string;
          principalRef: string;
          toolkit: string;
        }) => inspectionWithinSignal(reconciliationSignal, () =>
          options.composioInspectAccount!({
            apiKey: resolved.apiKey!, accountRef, principalRef, toolkit,
            signal: reconciliationSignal,
          }))
      : async ({ accountRef, principalRef, toolkit }: {
          accountRef: string;
          principalRef: string;
          toolkit: string;
        }) => inspectionWithinSignal(reconciliationSignal, () =>
          inspectComposioConnectedAccount({
            apiKey: resolved.apiKey!, accountRef, principalRef, toolkit,
            signal: reconciliationSignal,
          }));
    while (!reconciliationSignal.aborted) {
      const inspected = await reconcileManagedProviderAccounts(store(c), {
        adapterId: 'composio',
        generation: resolved.generation,
        lineage: composioProviderLineage(resolved),
        inspect,
        maxInspections: 25,
      });
      if (inspected.retryable === 0) {
        await completeComposioReconciliation(resolved.generation, composioConfiguration(c));
        resolved = await resolveComposioConfiguration(composioConfiguration(c));
        break;
      }
      // A successful batch means more stale accounts may remain beyond the
      // cap. Continue inside the same bounded request. Zero progress means the
      // remaining work is transient or revision-conflicted and needs a retry.
      if (inspected.restored + inspected.needsAttention === 0) break;
    }
    return resolved;
  };
  const managedConnectionAccount = async (
    c: Context,
    agentId: string,
    connectionAccountId: string,
    requireEnabledBinding = true,
  ): Promise<{
    principal: AuthPrincipal;
    account: ConnectionAccount;
    binding?: AgentConnectionBinding;
  }> => {
    const principal = principalByContext.get(c);
    if (!principal) throw new AuthorizationError('principal_required');
    const agent = await store(c).getAgent(agentId);
    requireAgentEdit(principal, agent);
    const account = await connectionAccounts(c).getForManagement(principal, connectionAccountId);
    requirePermission(
      principal,
      account.ownerKind === 'team'
        ? 'connection.create_team'
        : 'connection.create_personal',
    );
    const binding = (await store(c).listAgentConnectionBindings(agentId)).find(
      (candidate) => candidate.connectionAccountId === account.id && candidate.enabled,
    );
    if (requireEnabledBinding && !binding) throw new AuthorizationError();
    const organization = await identity(c).getOrganization();
    if (organization?.slackTeamId !== account.workspaceId) throw new AuthorizationError();
    return { principal, account, ...(binding ? { binding } : {}) };
  };
  /** A setup link for one of the Agent's MCP or API connections, as request_setup makes one; undefined when none was made. */
  const connectionSetupUrl = async (
    c: Context,
    principal: AuthPrincipal,
    agentId: string,
    connectionAccountId: string,
    lane: 'mcp' | 'api' = 'mcp',
  ): Promise<string | undefined> => {
    const applied = await managementService(c).applyWorkspaceChanges({
      context: {
        userId: principal.userId,
        membershipId: principal.membershipId,
        organizationId: principal.organizationId,
        origin: { kind: 'admin', sessionId: principal.correlationId },
      },
      // Each sign-in start gets its own link; a stored request can't show its link again.
      idempotencyKey: `admin:setup:${connectionAccountId}:${randomUUID()}`,
      operations: [{
        itemId: 'setup',
        kind: 'request_setup',
        target: { kind: lane === 'mcp' ? 'mcp_connection' : 'api_connection', agentId, connectionId: connectionAccountId },
      }],
    });
    const outcome = 'outcomes' in applied ? applied.outcomes[0] : undefined;
    return outcome?.disposition === 'setup_required' ? outcome.setupUrl : undefined;
  };
  const oauthAuthorizationAuthority = async (
    c: Context,
    principal: AuthPrincipal,
    agentId: string,
    ownerKind: OAuthAuthorizationOwnerKind,
    workspaceId?: string,
  ): Promise<OAuthAuthorizationAuthority> => {
    const organization = await identity(c).getOrganization();
    const boundWorkspaceId = workspaceId ?? organization?.slackTeamId ?? undefined;
    if (
      !organization ||
      organization.id !== principal.organizationId ||
      !boundWorkspaceId ||
      organization.slackTeamId !== boundWorkspaceId
    ) {
      throw new AuthorizationError();
    }
    return {
      organizationId: organization.id,
      workspaceId: boundWorkspaceId,
      membershipId: principal.membershipId,
      agentId,
      ownerKind,
    };
  };
  const requireCurrentOAuthAuthorization = async (
    c: Context,
    authority: OAuthAuthorizationAuthority,
    lane: 'mcp' | 'api',
    ref: ApiOAuthRef,
  ): Promise<void> => {
    const [organization, membership, accessOverlay] = await Promise.all([
      identity(c).getOrganization(),
      identity(c).getMembership(authority.membershipId),
      identity(c).getMembershipAccessOverlay(authority.membershipId),
    ]);
    if (
      !organization ||
      organization.id !== authority.organizationId ||
      organization.slackTeamId !== authority.workspaceId ||
      !membership ||
      membership.status !== 'active' ||
      membership.organizationId !== authority.organizationId ||
      (accessOverlay &&
        (accessOverlay.organizationId !== authority.organizationId ||
          accessOverlay.accessStatus !== 'active'))
    ) {
      throw new AuthorizationError();
    }
    const principal: AuthPrincipal = {
      userId: membership.userId,
      membershipId: membership.id,
      organizationId: membership.organizationId,
      role: membership.role,
      authenticatorKind: 'oauth_callback_authority',
      credentialId: 'oauth_callback_authority',
      correlationId: 'oauth_callback_authority',
      machine: false,
    };
    const agent = await store(c).getAgent(authority.agentId);
    requireAgentEdit(principal, agent);

    const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
    if (!connectionAccountId) {
      const connection = (lane === 'mcp' ? agent.mcpServers : agent.apiConnections).find(
        ({ id }) => id === ref.connectionId,
      );
      if (authority.ownerKind !== 'legacy_agent' || ref.agentId !== authority.agentId ||
          !connection || connection.authMode !== 'oauth' ||
          connection.credentialRef !== ref.credentialRef) {
        throw new AuthorizationError();
      }
      return;
    }
    if (authority.ownerKind === 'legacy_agent') throw new AuthorizationError();
    const account = await findConnectionAccount(store(c), connectionAccountId);
    if (
      !account ||
      account.lifecycle === 'revoked' ||
      account.workspaceId !== authority.workspaceId ||
      account.ownerKind !== authority.ownerKind
    ) {
      throw new AuthorizationError();
    }
    const binding = (await store(c).listAgentConnectionBindings(agent.id)).find(
      (candidate) => candidate.connectionAccountId === account.id && candidate.enabled,
    );
    if (!binding) throw new AuthorizationError();
    requirePermission(
      principal,
      account.ownerKind === 'team'
        ? 'connection.create_team'
        : 'connection.create_personal',
    );
    if (account.ownerKind === 'member' && account.ownerMembershipId !== membership.id) {
      throw new AuthorizationError();
    }
  };
  const currentOAuthAuthorization = async (
    c: Context,
    authority: OAuthAuthorizationAuthority | undefined,
    lane: 'mcp' | 'api',
    ref: ApiOAuthRef,
  ): Promise<boolean> => {
    if (!authority) return false;
    try {
      await requireCurrentOAuthAuthorization(c, authority, lane, ref);
      return true;
    } catch {
      return false;
    }
  };
  const agentPresenceFailureResponse = async (
    c: Context,
    agentId: string,
    error: unknown,
  ): Promise<Response> => {
    const classified = classifyAgentPresenceError(error);
    const agent = await store(c).getAgent(agentId);
    const status = classified.code === 'rate_limited'
      ? 429
      : classified.code === 'slack_unavailable'
      ? 503
      : 409;
    return c.json({
      error: classified.code,
      message: classified.message,
      retryable: classified.retryable,
      suggestions: classified.suggestions,
      recovery: agentPresenceRecovery(classified, agent),
      agent: await agentAdminProjectionForRequest(c, agent),
    }, status);
  };
  const authRateLimiter = (c: Context, token: string): AuthRateLimiter =>
    options.authRateLimiter ?? new AuthRateLimiter(identity(c), { pepper: token });
  const recordSandboxAudit = async (
    c: Context,
    action: 'sandbox.install.request' | 'sandbox.install.cancel' |
      'sandbox.runtime.enable' | 'sandbox.runtime.disable' | 'sandbox.advanced.update',
    outcome: 'success' | 'denied',
    reasonCode?: string,
  ): Promise<void> => {
    const principal = principalByContext.get(c);
    await identity(c).recordAuthAudit({
      event: 'authorization',
      outcome,
      action,
      correlationId: principal?.correlationId ?? randomUUID(),
      authenticatorKind: principal?.authenticatorKind ?? 'unavailable',
      ...(principal
        ? { userId: principal.userId, membershipId: principal.membershipId }
        : {}),
      ...(reasonCode ? { reasonCode } : {}),
    });
  };
  const betterAuthContext = (c: Context): Promise<BetterAuthContext | undefined> => {
    const cached = betterAuthByContext.get(c);
    if (cached) return cached;
    const pending = (async () => {
      const identityStore = identity(c);
      const control = await requestAuthControl(c);
      if (control?.authMode !== 'slack_active' || control.healthGate !== 'normal' ||
          !control.betterAuthOrganizationId ||
          !control.canonicalAdminOrigin) return undefined;
      const environment = options.betterAuthEnvironment ?? await resolveBetterAuthEnvironment({
          control,
          platformEnv: c.env as PlatformEnv | undefined,
          recoveryToken: recoveryToken(c),
        });
      if (!environment) return undefined;
      if (environment.baseURL !== control.canonicalAdminOrigin) return undefined;
      const hostedLogin = hostedLoginFence(c.env as PlatformEnv | undefined);
      return {
        environment,
        directory: new BetterAuthDirectory({
          backend: environment.backend,
          access: identityStore,
          organizationId: control.betterAuthOrganizationId,
          canonicalAdminOrigin: control.canonicalAdminOrigin,
          hostedLogin,
        }),
        organizationId: control.betterAuthOrganizationId,
        hosted: hostedLogin !== undefined,
        routedSession: hostedLogin?.routed?.session,
      };
    })();
    betterAuthByContext.set(c, pending);
    return pending;
  };
  const humanDirectory = async (c: Context): Promise<HumanIdentityDirectory> =>
    (await betterAuthContext(c))?.directory ?? identity(c);
  const configuredAuthService = async (c: Context): Promise<AdminAuthenticationService | undefined> => {
    if (options.authService) return options.authService;
    const identityStore = identity(c);
    const context = await betterAuthContext(c);
    if (context) {
      const { environment, directory, organizationId, hosted, routedSession } = context;
      // A host serving many installations routes Admin by the browser session alone.
      const refusedBearer = hosted && c.req.header('authorization') !== undefined;
      return new AuthService({
        identity: identityStore,
        ...(refusedBearer ? {} : {
          sessionAuthenticator: new BetterAuthSessionAuthenticator({
            ...environment,
            directory,
            organizationId,
            routedSession,
          }),
        }),
        ...(hosted ? {} : { personalTokens: new PersonalTokenService(identityStore, { directory }) }),
        authControl: () => requestAuthControl(c),
        background: (task) => backgroundTask(c, task),
      });
    }
    const organization = await identityStore.getOrganization();
    if (!organization) return undefined;
    const control = await identityStore.getAuthControl();
    console.error('[chickpea] Admin authentication is not configured:', JSON.stringify({
      authMode: control?.authMode ?? 'missing',
      healthGate: control?.healthGate ?? 'missing',
      canonicalOrigin: Boolean(control?.canonicalAdminOrigin),
      betterAuthOrganization: Boolean(control?.betterAuthOrganizationId),
    }));
    return undefined;
  };
  // The providers this request's installation can use, read per request.
  const modelProviders = async (c: Context): Promise<RuntimeModelProvider[]> =>
    options.knownProviders
      ? listRuntimeModelProviders({ registeredProviders: options.knownProviders })
      : listInstallationModelProviders(c.env as PlatformEnv | undefined, settings(c));
  const providerIds = async (c: Context): Promise<ReadonlySet<string>> =>
    options.knownProviders ?? new Set(
      (await modelProviders(c)).filter((provider) => provider.configured).map((provider) => provider.id),
    );
  // Default to the shared connect+discover routine; tests inject a mock so no
  // real network connect is attempted (same seam idea as the store/settings).
  const discoverMcp = (input: McpConnectInput): Promise<McpDiscoveryResult> =>
    (options.discoverMcp ?? discoverMcpTools)(input);
  const startMcpOAuth = options.startMcpOAuth ?? startMcpOAuthAuthorization;
  const completeMcpOAuth =
    options.completeMcpOAuth ?? completeMcpOAuthAuthorization;
  const cancelMcpOAuth = options.cancelMcpOAuth ?? cancelMcpOAuthAuthorization;
  const resolveMcpOAuthToken =
    options.resolveMcpOAuthToken ?? resolveMcpOAuthAccessToken;
  const identifyMcp = options.identifyMcp ?? discoverMcpConnectionIdentity;
  const startApiOAuth = options.startApiOAuth ?? startApiOAuthAuthorization;
  const completeApiOAuth = options.completeApiOAuth ?? completeApiOAuthAuthorization;
  const cancelApiOAuth = options.cancelApiOAuth ?? cancelApiOAuthAuthorization;
  const mcpCallbackUrl = async (c: Context, serverUrl: string): Promise<string> => {
    if (!configuredMcpOAuthClientDescriptor(serverUrl)) return `${requestOrigin(c)}/oauth/callback`;
    const client = await getConfiguredMcpOAuthClient(serverUrl, settings(c));
    const control = await identity(c).getAuthControl();
    if (!client || !control?.canonicalAdminOrigin) throw new McpOAuthError('oauth_configuration_required', 'Configure Meta Ads before signing in.');
    return configuredMcpOAuthCallbackUrl(control.canonicalAdminOrigin);
  };
  const oauthDependencies = (c: Context): McpOAuthDependencies => ({
    settings: settings(c),
    ...(options.oauthFetch ? { fetchFn: options.oauthFetch } : {}),
    validateAuthorization: (authority, ref) =>
      currentOAuthAuthorization(c, authority, 'mcp', ref),
    validateConnection: async (ref, serverUrl, accountRevision, oauthAttemptId) => {
      const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
      if (connectionAccountId) {
        const account = await findConnectionAccount(store(c), connectionAccountId);
        if (!account || account.lifecycle === 'revoked' || !isMcpOAuthAccount(account, serverUrl)) {
          return false;
        }
        if (accountRevision !== undefined && account.revision !== accountRevision) {
          throw new McpOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
        }
        if (oauthAttemptId !== undefined && account.policy.oauthAttemptId !== oauthAttemptId) {
          throw new McpOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
        }
        return true;
      }
      return isCurrentMcpOAuthConnection(store(c), ref, serverUrl);
    },
    ...mcpOAuthLifecycleDependencies(store(c), settings(c)),
    refreshTelemetry: { trigger: 'admin' },
    onAuthorizationCancelled: async (
      ref, serverUrl, accountRevision, oauthAttemptId,
    ) => {
      const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
      if (!connectionAccountId) return;
      if (!await markCancelledMcpOAuthAccount(store(c), {
        connectionAccountId, serverUrl,
        ...(accountRevision !== undefined ? { accountRevision } : {}),
        ...(oauthAttemptId ? { oauthAttemptId } : {}),
      })) {
        throw new McpOAuthError(
          'oauth_attempt_superseded', 'OAuth attempt was superseded',
        );
      }
    },
  });
  const apiOAuthDependencies = (c: Context): ApiOAuthDependencies => ({
    settings: settings(c),
    ...apiOAuthLifecycleDependencies(store(c), settings(c)),
    ...(options.oauthFetch ? { fetchFn: options.oauthFetch } : {}),
    validateAuthorization: (authority, ref) =>
      currentOAuthAuthorization(c, authority, 'api', ref),
    validateConnection: async (ref, provider, accountRevision, oauthAttemptId) => {
      const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
      if (connectionAccountId) {
        const account = await findConnectionAccount(store(c), connectionAccountId);
        if (!account || account.lifecycle === 'revoked' || !isApiOAuthAccount(account, provider)) {
          return false;
        }
        if (accountRevision !== undefined && account.revision !== accountRevision) {
          throw new ApiOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
        }
        if (oauthAttemptId !== undefined && account.policy.oauthAttemptId !== oauthAttemptId) {
          throw new ApiOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
        }
        return true;
      }
      return isCurrentApiOAuthConnection(store(c), ref, provider, accountRevision);
    },
  });
  const openAiSubscriptionDependencies = (
    c: Context,
  ): OpenAiSubscriptionAuthorizationDependencies => ({
    settings: settings(c),
    ...(options.openAiSubscriptionProtocol
      ? { protocol: options.openAiSubscriptionProtocol }
      : {}),
    ...(options.openAiSubscriptionNow ? { now: options.openAiSubscriptionNow } : {}),
    ...(options.openAiSubscriptionRandomBytes
      ? { randomBytes: options.openAiSubscriptionRandomBytes }
      : {}),
  });
  const refreshCatalog = async (
    c: Context,
    force: boolean,
  ): Promise<ModelCatalogRefreshResult> => {
    try {
      return await (options.modelCatalogRefresh ?? refreshModelCatalog)({
        settings: settings(c),
        env: c.env as PlatformEnv | undefined,
        force,
        ...(options.modelCatalogNow ? { now: options.modelCatalogNow } : {}),
        ...(options.modelCatalogRandom ? { random: options.modelCatalogRandom } : {}),
        ...(options.modelCatalogOwnerId ? { ownerId: options.modelCatalogOwnerId() } : {}),
        ...(options.modelCatalogFetch ? { fetch: options.modelCatalogFetch } : {}),
        ...(options.modelCatalogTimeoutMs !== undefined
          ? { timeoutMs: options.modelCatalogTimeoutMs }
          : {}),
      });
    } catch {
      return {
        status: 'failed',
        revision: activeModelCatalogSnapshot(c.env as PlatformEnv | undefined).revision,
        code: 'unavailable',
      };
    }
  };
  const slackInstallationAdminBodyLimit = actualBodyLimit({
    maxSize: MAX_SLACK_INSTALLATION_ADMIN_BODY_BYTES,
    onError: (c) => c.json({ error: 'payload_too_large' }, 413),
  });
  const authSetupBodyLimit = actualBodyLimit({
    maxSize: MAX_AUTH_SETUP_BODY_BYTES,
    onError: (c) => c.json({ error: 'invalid_request' }, 413),
  });
  const adminMutationBodyLimit = actualBodyLimit({
    maxSize: MAX_ADMIN_MUTATION_BODY_BYTES,
    onError: async (c) => {
      // A chat request refused here never reaches the route that records it.
      await chatAuditByContext.get(c)?.('success');
      return c.json({ error: 'request_too_large' }, 413);
    },
  });
  const skillUploadBodyLimit = actualBodyLimit({
    maxSize: MAX_SKILL_UPLOAD_BODY_BYTES,
    onError: (c) => c.json({ error: 'request_too_large' }, 413),
  });
  const requireAdminUserAgent = async (
    c: Context,
    agentId: string,
  ): Promise<CustomAgentConfig> => {
    const agent = await store(c).getAgent(agentId);
    if (agent.kind !== 'user') throw new UnknownAgentError(agentId);
    return agent;
  };
  const requireCurrentAgentEdit = async (
    c: Context,
    agentId: string,
    principal: AuthPrincipal | undefined = principalByContext.get(c),
  ): Promise<CustomAgentConfig> => {
    const agent = await requireAdminUserAgent(c, agentId);
    requireAgentEdit(principal, agent);
    return agent;
  };
  const agentRowGone = (c: Context, agentId: string): Promise<boolean> =>
    store(c).getAgent(agentId).then(() => false, (error: unknown) => {
      if (error instanceof UnknownAgentError) return true;
      throw error;
    });
  const agentEditFailureResponse = (c: Context, error: unknown): Response => {
    if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
    if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
    return internalError(c, error);
  };
  const enforceAgentRouteAuthority = async (
    c: Context,
    principal: AuthPrincipal,
  ): Promise<void> => {
    const match = c.req.path.match(/^\/admin\/api\/agents\/([^/]+)/);
    if (!match) return;
    const agentId = decodeURIComponent(match[1]!);
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) {
      try {
        await requireCurrentAgentEdit(c, agentId, principal);
      } catch (error) {
        // Deleting an Agent whose row is gone finishes the cleanup its
        // deletion staged, or finds none; the route answers either way. A row
        // of any other kind keeps the refusal.
        const deleteRetry = c.req.method === 'DELETE' && c.req.path === match[0] &&
          error instanceof UnknownAgentError && await agentRowGone(c, agentId);
        if (!deleteRetry) throw error;
      }
    } else {
      await requireAdminUserAgent(c, agentId);
    }
  };
  const enforceAgentMemoryAuthority = async (
    c: Context,
    principal: AuthPrincipal,
  ): Promise<void> => {
    const match = c.req.path.match(
      /^\/admin\/api\/audit\/memory\/owners\/([^/]+)\/[^/]+\/([^/]+)(?:\/|$)/,
    );
    if (!match) return;
    const ownerKind = decodeURIComponent(match[1]!);
    if (ownerKind !== 'agent') {
      throw new AuthorizationError();
    }
    requireAgentEdit(
      principal,
      await requireAdminUserAgent(c, decodeURIComponent(match[2]!)),
    );
  };

  const adminGate = async (c: Context, next: Next) => {
    let authService: AdminAuthenticationService | undefined;
    try {
      authService = await timed('authsvc', () => configuredAuthService(c));
    } catch (error) {
      console.error(
        '[chickpea] Admin authentication initialization failed:',
        error instanceof Error ? error.message : 'unknown error',
      );
      return c.json({ error: 'authentication_unavailable' }, 503);
    }
    if (authService) {
      try {
        // A chat route decides who may chat, and records each request once it has (webChatRoute).
        const chat = isWebChatRequest(c.req.method, c.req.path);
        const principal = await timed('auth', () => authService.authenticateRequest(c.req.raw, { deferSuccessAudit: chat }));
        copyAuthResponseCookies(c, authService.takeResponseHeaders?.(c.req.raw));
        principalByContext.set(c, principal);
        setRequestPrincipal(c.req.raw, principal);
        const permission = permissionForAdminRequest(c, principal);
        const authenticated = authService.takeSuccessAudit?.(c.req.raw);
        const recordAuthorization = async (outcome: 'success' | 'denied', reasonCode?: string): Promise<void> => {
          const write = async () => {
            await authenticated?.();
            await identity(c).recordAuthAudit({
              event: 'authorization',
              outcome,
              action: permission,
              correlationId: principal.correlationId,
              authenticatorKind: principal.authenticatorKind,
              userId: principal.userId,
              membershipId: principal.membershipId,
              ...(reasonCode ? { reasonCode } : {}),
            });
          };
          await (outcome === 'success' ? backgroundTask(c, write) : write());
        };
        try {
          if (principal.machine && !machinePrincipalAllowed(c)) throw new AuthorizationError();
          requirePermission(principal, permission);
          if (chat) {
            let recorded = false;
            chatAuditByContext.set(c, async (outcome) => {
              if (recorded) return;
              recorded = true;
              await recordAuthorization(outcome, outcome === 'denied' ? 'chat_unavailable' : undefined);
            });
          } else {
            await timed('authz', async () => {
              // Under an Agent's chat path the Agent is the chat policy's to look for, so one that is missing and one
              // that is hidden answer alike whatever the method: here, no route.
              if (!isWebChatApiPath(c.req.path)) await enforceAgentRouteAuthority(c, principal);
              await enforceAgentMemoryAuthority(c, principal);
            });
            await recordAuthorization('success');
          }
        } catch (error) {
          if (error instanceof AuthorizationError) {
            await recordAuthorization('denied', 'permission_denied');
            // A page lands somewhere this person may open, never on JSON.
            if (isAdminPageGet(c) && !principal.machine) {
              authResponseHeaders(c);
              return c.redirect(refusedAdminPageDestination(c.req.path), 303);
            }
          }
          throw error;
        }
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) {
          const origin = (await betterAuthContext(c))?.environment.baseURL ??
            (await identity(c).getOrganization())?.canonicalAdminOrigin;
          if (!origin) {
            await chatAuditByContext.get(c)?.('success');
            throw new AuthDeniedError();
          }
          if (isHumanAuthFormMutation(c)) {
            const formFailure = authFormPostFailureReason(c, origin);
            if (formFailure) {
              if (formFailure === 'content_length') {
                return c.json({ error: 'request_too_large' }, 413);
              }
              if (formFailure === 'content_type') {
                return c.json({ error: 'unsupported_media_type' }, 415);
              }
              return c.json({ error: 'forbidden' }, 403);
            }
            return next();
          }
          const provenance = validateMutationProvenance(c.req.raw, principal, {
            canonicalOrigin: origin,
            maxBodyBytes: isLargeUpload(c.req.path) ? MAX_SKILL_UPLOAD_BODY_BYTES : MAX_ADMIN_MUTATION_BODY_BYTES,
            requireJson: c.req.method !== 'DELETE' || isEngineConnection(c.req.path),
          });
          if (!provenance.ok) {
            // The permission passed; a chat request its route never sees is recorded here.
            await chatAuditByContext.get(c)?.('success');
            if (provenance.code === 'body_too_large') {
              return c.json({ error: 'request_too_large' }, 413);
            }
            if (provenance.code === 'content_type_denied') {
              return c.json({ error: 'unsupported_media_type' }, 415);
            }
            return c.json({ error: 'forbidden' }, 403);
          }
        }
        return next();
      } catch (error) {
        if (error instanceof UnknownAgentError) {
          return c.json({ error: 'not_found' }, 404);
        }
        if (error instanceof AuthorizationError) {
          // A chat route answers whoever may not chat one way, whichever rule refused them.
          return c.json({ error: isWebChatApiPath(c.req.path) ? 'chat_unavailable' : 'forbidden' }, 403);
        }
        if (error instanceof AuthUnavailableError) {
          return c.json({ error: 'authentication_unavailable' }, 503);
        }
        // A page, or Sign out from a tab whose session already ended, goes
        // to sign-in rather than to a JSON error.
        if (isAdminPageGet(c) || isHumanAuthFormMutation(c)) {
          authResponseHeaders(c);
          const query = new URLSearchParams({
            destination: isAdminPageGet(c) ? safeAdminReturnPath(c.req.path) : '/admin',
          });
          return c.redirect(`/auth/slack/sign-in?${query.toString()}`, 303);
        }
        return c.json({ error: 'unauthorized' }, 401);
      }
    }
    return c.json({ error: 'authentication_unavailable' }, 503);
  };

  const completeGithubSetupCallback = async (c: Context): Promise<Response> => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const parsed = v.safeParse(githubCallbackSchema, { code: c.req.query('code') });
    if (!parsed.success) return invalidRequest(c);
    try {
      const state = c.req.query('state')?.trim() ?? '';
      const setupState = await consumeGithubSetupState(settings(c), state);
      if (!setupState) return c.json({ error: 'invalid_setup_state' }, 403);
      const membership = (await (await humanDirectory(c)).listMemberships()).find(
        (candidate) => candidate.id === setupState.membershipId,
      );
      const accessOverlay = await identity(c).getMembershipAccessOverlay(setupState.membershipId);
      if (!membership || membership.status !== 'active' ||
          !['owner', 'admin'].includes(membership.role) ||
          (accessOverlay &&
            (accessOverlay.organizationId !== membership.organizationId ||
              accessOverlay.accessStatus !== 'active'))) {
        return c.json({ error: 'invalid_setup_state' }, 403);
      }
      const conversion = await exchangeGithubAppManifest(parsed.output.code);
      await settings(c).applySettingsPatch({
        set: [
          { key: GITHUB_SETTING_KEYS.appId, value: String(conversion.id) },
          { key: GITHUB_SETTING_KEYS.appSlug, value: conversion.slug },
          {
            key: GITHUB_SETTING_KEYS.privateKey,
            value: normalizePrivateKeyPem(conversion.privateKeyPem),
          },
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
      return internalError(c, error);
    }
  };

  const beginSlackInstall = async (c: Context, resume: boolean): Promise<Response> => {
    authResponseHeaders(c);
    const authority = setupCapability(c);
    const service = slackInstallService(c);
    if (!authority || !service) return c.notFound();
    const source = authSourceKey(c);
    const limiter = authRateLimiter(c, authority.digest);
    let setup: SlackSetupTransaction | undefined;
    try {
      await Promise.all([
        limiter.assertAllowed('slack_install_start_source', source),
        limiter.assertAllowed('slack_install_start_deployment', 'deployment'),
      ]);
      if (!validAuthFormPost(c, requestOrigin(c))) throw new AuthDeniedError();
      const form = await readForm(c);
      setup = await openSlackSetupTransaction(identity(c), {
        capability: boundedSetupField(form.capability, 512),
        authority,
        canonicalAdminOrigin: requestOrigin(c),
        ...(form.destination === undefined ? {} : { destination: form.destination }),
        ...(options.slackInstallNow ? { now: options.slackInstallNow } : {}),
      });
      await persistPinnedSetupOrigin(settings(c), requestOrigin(c), c.env as PlatformEnv | undefined);
      await limiter.assertAllowed('slack_install_start_operation', setup.id);
      const browserBinding = `${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
      const startInput = {
        setupId: setup.id,
        expectedSetupRevision: setup.revision,
        browserBinding,
        redirectUri: `${requestOrigin(c)}/auth/slack/install/callback`,
        destination: setup.destination,
      };
      const started = resume
        ? await service.resume(startInput)
        : await service.start(startInput);
      setCookie(c, SLACK_INSTALL_BROWSER_COOKIE, browserBinding, {
        path: '/auth/slack/install',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        maxAge: Math.max(
          1,
          Math.floor((started.expiresAt - (options.slackInstallNow?.() ?? Date.now())) / 1_000),
        ),
      });
      await Promise.all([
        limiter.recordSuccess('slack_install_start_source', source),
        limiter.recordSuccess('slack_install_start_operation', setup.id),
      ]);
      return c.html(renderSlackAuthorizationHandoffPage(started.authorizationUrl));
    } catch (error) {
      await limiter.recordFailure('slack_install_start_source', source);
      if (setup) await limiter.recordFailure('slack_install_start_operation', setup.id);
      if (error instanceof AuthRateLimitError) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1_000))));
        return c.json({ error: 'rate_limited' }, 429);
      }
      return c.json({ error: slackInstallPublicError(error) }, slackInstallHttpStatus(error));
    }
  };

  // Slack redirects here without a Chickpea session. The callback's only
  // browser authority is the independent narrow cookie plus hashed OAuth
  // state; neither endpoint is routed through Better Auth or the Admin gate.
  app.use('/auth/slack/install/*', authSetupBodyLimit);
  app.get('/auth/slack/continue.js', (c) => {
    authResponseHeaders(c);
    c.header('Content-Type', 'application/javascript; charset=UTF-8');
    return c.body(slackAuthorizationHandoffScript());
  });
  app.post('/auth/slack/install/start', (c) => beginSlackInstall(c, false));
  app.post('/auth/slack/install/resume', (c) => beginSlackInstall(c, true));
  app.post('/auth/slack/install/finalize', async (c) => {
    authResponseHeaders(c);
    const authority = setupCapability(c);
    const service = slackInstallService(c);
    if (!authority || !service) return c.notFound();
    const source = authSourceKey(c);
    const limiter = authRateLimiter(c, authority.digest);
    let setup: SlackSetupTransaction | undefined;
    try {
      await Promise.all([
        limiter.assertAllowed('slack_install_finalize_source', source),
        limiter.assertAllowed('slack_install_finalize_deployment', 'deployment'),
      ]);
      if (!validAuthFormPost(c, requestOrigin(c))) throw new AuthDeniedError();
      const form = await readForm(c);
      setup = await openSlackSetupTransaction(identity(c), {
        capability: boundedSetupField(form.capability, 512),
        authority,
        canonicalAdminOrigin: requestOrigin(c),
        ...(form.destination === undefined ? {} : { destination: form.destination }),
        ...(options.slackInstallNow ? { now: options.slackInstallNow } : {}),
      });
      await persistPinnedSetupOrigin(settings(c), requestOrigin(c), c.env as PlatformEnv | undefined);
      await limiter.assertAllowed('slack_install_finalize_operation', setup.id);
      const result = await service.finalizeWaitingInstallation(setup.id);
      await Promise.all([
        limiter.recordSuccess('slack_install_finalize_source', source),
        limiter.recordSuccess('slack_install_finalize_operation', setup.id),
      ]);
      return c.redirect(slackInstallResultRedirect(result), 303);
    } catch (error) {
      await limiter.recordFailure('slack_install_finalize_source', source);
      if (setup) await limiter.recordFailure('slack_install_finalize_operation', setup.id);
      if (error instanceof AuthRateLimitError) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1_000))));
        return c.json({ error: 'rate_limited' }, 429);
      }
      return c.json({ error: slackInstallPublicError(error) }, slackInstallHttpStatus(error));
    }
  });
  app.get('/auth/slack/install/callback', async (c) => {
    authResponseHeaders(c);
    const authority = setupCapability(c);
    const service = slackInstallService(c);
    if (!authority || !service) return c.notFound();
    const state = c.req.query('state')?.trim() ?? '';
    const code = c.req.query('code')?.trim();
    const providerError = c.req.query('error')?.trim();
    const browserBinding = getCookie(c, SLACK_INSTALL_BROWSER_COOKIE) ?? '';
    const source = authSourceKey(c);
    const limiter = authRateLimiter(c, authority.digest);
    if (state.length < 32 || state.length > 512 ||
        (code !== undefined && code.length > 2_048) ||
        (providerError !== undefined && providerError.length > 128) ||
        browserBinding.length > 512) {
      clearSlackInstallBrowserCookie(c);
      return c.json({ error: 'invalid_state' }, 400);
    }
    try {
      await Promise.all([
        limiter.assertAllowed('slack_install_callback_source', source),
        limiter.assertAllowed('slack_install_callback_operation', state),
        limiter.assertAllowed('slack_install_callback_deployment', 'deployment'),
      ]);
      const result = await service.callback({
        state,
        browserBinding,
        redirectUri: `${requestOrigin(c)}/auth/slack/install/callback`,
        ...(code === undefined ? {} : { code }),
        ...(providerError === undefined ? {} : { error: providerError }),
      });
      clearSlackInstallBrowserCookie(c);
      await Promise.all([
        limiter.recordSuccess('slack_install_callback_source', source),
        limiter.recordSuccess('slack_install_callback_operation', state),
      ]);
      return c.redirect(slackInstallResultRedirect(result), 303);
    } catch (error) {
      await Promise.all([
        limiter.recordFailure('slack_install_callback_source', source),
        limiter.recordFailure('slack_install_callback_operation', state),
      ]);
      if (error instanceof AuthRateLimitError) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1_000))));
        return c.json({ error: 'rate_limited' }, 429);
      }
      if (!(error instanceof SlackInstallOAuthError) ||
          !['slack_unreachable', 'processing'].includes(error.code)) {
        clearSlackInstallBrowserCookie(c);
      }
      return c.json({ error: slackInstallPublicError(error) }, slackInstallHttpStatus(error));
    }
  });

  // Sign in with Slack is a separate confidential OIDC grant. Its cookie is
  // narrower than the bot-install cookie and carries only the raw nonce plus
  // an independent browser binding; TAG_STATE stores their hashes.
  app.use('/auth/slack/oidc/*', authSetupBodyLimit);
  app.use('/auth/slack/invite', authSetupBodyLimit);
  app.use('/auth/slack/invite/*', authSetupBodyLimit);
  app.get('/auth/slack/invite/client.js', (c) => {
    authResponseHeaders(c);
    c.header('Content-Type', 'application/javascript; charset=UTF-8');
    return c.body(slackInvitationClientScript());
  });
  app.get('/auth/slack/invite', async (c) => {
    authResponseHeaders(c);
    const context = await slackAdmissionContext(c).catch(() => undefined);
    const workspace = context
      ? await slackWorkspaceDescriptor(c).catch(() => undefined)
      : undefined;
    if (!context || !workspace) return c.notFound();
    return c.html(renderSlackInvitationPage(workspace));
  });
  app.get('/auth/slack/sign-in', async (c) => {
    authResponseHeaders(c);
    const context = await slackAdmissionContext(c).catch(() => undefined);
    if (!context) return c.notFound();
    return c.html(renderSlackSignInPage(safeSlackLoginDestination(c.req.query('destination'))), 401);
  });
  app.post('/auth/slack/oidc/start', async (c) => {
    authResponseHeaders(c);
    const context = await slackAdmissionContext(c).catch(() => undefined);
    if (!context) return c.notFound();
    if (!validAuthFormPost(c, requestOrigin(c))) return c.json({ error: 'forbidden' }, 403);
    const form = await readForm(c);
    const purpose = form.purpose === 'first_owner' ? 'first_owner' :
      form.purpose === 'login' ? 'login' :
      form.purpose === 'invitation' ? 'invitation' : undefined;
    if (!purpose) return c.json({ error: 'invalid_state' }, 400);
    const source = authSourceKey(c);
    const limiter = authRateLimiter(c, context.limiterSecret);
    const browserBinding = `${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    let operationKey = purpose;
    let retryDestination = '/admin';
    try {
      await Promise.all([
        limiter.assertAllowed('slack_oidc_start_source', source),
        limiter.assertAllowed('slack_oidc_start_deployment', 'deployment'),
      ]);
      let started;
      if (purpose === 'first_owner') {
        const authority = setupCapability(c);
        if (!authority) return c.notFound();
        const setup = await openSlackSetupTransaction(identity(c), {
          capability: boundedSetupField(form.capability, 512),
          authority,
          canonicalAdminOrigin: requestOrigin(c),
          ...(form.destination === undefined ? {} : { destination: form.destination }),
        });
        await persistPinnedSetupOrigin(settings(c), requestOrigin(c), c.env as PlatformEnv | undefined);
        operationKey = setup.id;
        retryDestination = setup.destination;
        await limiter.assertAllowed('slack_oidc_start_operation', operationKey);
        started = await context.service.startFirstOwner({
          setupId: setup.id,
          expectedSetupRevision: setup.revision,
          browserBinding,
          redirectUri: `${requestOrigin(c)}/auth/slack/oidc/callback`,
          destination: setup.destination,
        });
      } else if (purpose === 'login') {
        operationKey = 'login';
        retryDestination = safeSlackLoginDestination(form.destination);
        await limiter.assertAllowed('slack_oidc_start_operation', operationKey);
        started = await context.service.startLogin({
          browserBinding,
          redirectUri: `${requestOrigin(c)}/auth/slack/oidc/callback`,
          destination: safeSlackLoginDestination(form.destination),
        });
      } else {
        const locator = form.invitation?.trim() ?? '';
        if (locator.length < 32 || locator.length > 512 || /\s/.test(locator)) {
          throw new SlackOidcError('invalid_state');
        }
        operationKey = createHash('sha256').update(locator).digest('hex');
        retryDestination = '/admin/team';
        await limiter.assertAllowed('slack_oidc_start_operation', operationKey);
        started = await context.service.startInvitation({
          locator,
          browserBinding,
          redirectUri: `${requestOrigin(c)}/auth/slack/oidc/callback`,
          destination: '/admin/team',
        });
      }
      setCookie(c, SLACK_OIDC_BROWSER_COOKIE,
        encodeSlackOidcCookie(purpose, browserBinding, started.nonce, retryDestination), {
          path: '/auth/slack/oidc', httpOnly: true, secure: true, sameSite: 'Lax',
          maxAge: Math.max(1, Math.floor((started.expiresAt - Date.now()) / 1_000)),
        });
      await Promise.all([
        limiter.recordSuccess('slack_oidc_start_source', source),
        limiter.recordSuccess('slack_oidc_start_operation', operationKey),
      ]);
      return c.html(renderSlackAuthorizationHandoffPage(started.authorizationUrl));
    } catch (error) {
      await Promise.all([
        limiter.recordFailure('slack_oidc_start_source', source),
        limiter.recordFailure('slack_oidc_start_operation', operationKey),
      ]);
      if (error instanceof AuthRateLimitError) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1_000))));
        return c.json({ error: 'rate_limited' }, 429);
      }
      if (purpose === 'invitation' && error instanceof SlackOidcError &&
          ['invalid_state', 'invitation_unavailable'].includes(error.code)) {
        return c.html(renderSlackInvitationUnavailablePage(), 410);
      }
      return c.json({ error: slackOidcPublicError(error) }, slackOidcHttpStatus(error));
    }
  });
  app.get('/auth/slack/oidc/callback', async (c) => {
    authResponseHeaders(c);
    const context = await slackAdmissionContext(c).catch(() => undefined);
    if (!context) return c.notFound();
    const state = c.req.query('state')?.trim() ?? '';
    const code = c.req.query('code')?.trim();
    const providerError = c.req.query('error')?.trim();
    const cookie = decodeSlackOidcCookie(getCookie(c, SLACK_OIDC_BROWSER_COOKIE));
    if (!cookie || state.length < 32 || state.length > 512 ||
        (code !== undefined && code.length > 2_048) ||
        (providerError !== undefined && providerError.length > 128)) {
      clearSlackOidcBrowserCookie(c);
      return c.json({ error: 'invalid_state' }, 400);
    }
    const source = authSourceKey(c);
    const limiter = authRateLimiter(c, context.limiterSecret);
    try {
      await Promise.all([
        limiter.assertAllowed('slack_oidc_callback_source', source),
        limiter.assertAllowed('slack_oidc_callback_operation', state),
        limiter.assertAllowed('slack_oidc_callback_deployment', 'deployment'),
      ]);
      const result = await context.service.callback({
        purpose: cookie.purpose,
        state,
        nonce: cookie.nonce,
        browserBinding: cookie.browserBinding,
        redirectUri: `${requestOrigin(c)}/auth/slack/oidc/callback`,
        request: c.req.raw,
        ...(code === undefined ? {} : { code }),
        ...(providerError === undefined ? {} : { error: providerError }),
      });
      copyAuthResponseCookies(c, result.sessionResponse.headers);
      clearSlackOidcBrowserCookie(c);
      await Promise.all([
        limiter.recordSuccess('slack_oidc_callback_source', source),
        limiter.recordSuccess('slack_oidc_callback_operation', state),
      ]);
      if (cookie.purpose === 'invitation') {
        return c.html(renderSlackInvitationCompletePage(result.destination));
      }
      if (cookie.purpose === 'first_owner') {
        return c.html(renderSlackOwnerCompletePage(result.destination));
      }
      return c.redirect(result.destination, 303);
    } catch (error) {
      await Promise.all([
        limiter.recordFailure('slack_oidc_callback_source', source),
        limiter.recordFailure('slack_oidc_callback_operation', state),
      ]);
      if (!(error instanceof SlackOidcError) ||
          !['slack_unreachable', 'processing', 'session_unavailable'].includes(error.code)) {
        clearSlackOidcBrowserCookie(c);
      }
      if (error instanceof AuthRateLimitError) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1_000))));
        return c.json({ error: 'rate_limited' }, 429);
      }
      if (cookie.purpose === 'invitation' && error instanceof SlackOidcError &&
          ['inactive_user', 'user_mismatch', 'workspace_mismatch'].includes(error.code)) {
        const workspace = await slackWorkspaceDescriptor(c).catch(() => undefined);
        return c.html(renderSlackInvitationMismatchPage(workspace), 403);
      }
      if (cookie.purpose === 'invitation' && error instanceof SlackOidcError &&
          error.code === 'invitation_unavailable') {
        return c.html(renderSlackInvitationUnavailablePage(), 410);
      }
      if (cookie.purpose !== 'invitation' && error instanceof SlackOidcError &&
          !['slack_unreachable', 'processing', 'session_unavailable'].includes(error.code)) {
        const workspace = await slackWorkspaceDescriptor(c).catch(() => undefined);
        return c.html(renderSlackAccessDeniedPage({
          purpose: cookie.purpose,
          destination: cookie.destination,
          reason: error.code,
          ...(workspace ? { workspace } : {}),
        }), slackOidcHttpStatus(error));
      }
      return c.json({ error: slackOidcPublicError(error) }, slackOidcHttpStatus(error));
    }
  });

  // The deploy-time capability authorizes only the bounded Slack app bootstrap.
  // It is never a browser login, and the resumable transaction remains private
  // until Slack OIDC establishes the first Owner in the later setup step.
  app.use('/admin/setup', authSetupBodyLimit);
  app.use('/admin/setup/*', authSetupBodyLimit);
  app.use('/admin/recovery', authSetupBodyLimit);

  // The deployment digest alone identifies this deployment's single durable
  // setup transaction. Its public state name carries no secret, so the setup
  // pages can render the real stage before any capability-bearing POST.
  const publicSetupState = async (
    c: Context,
    authority: { digest: string; issuedAt: number },
  ): Promise<{ state: SlackSetupTransaction['state']; destination: string } | undefined> => {
    try {
      return await readSlackSetupPublicState(identity(c), {
        authority,
        ...(options.slackAppCreationNow ? { now: options.slackAppCreationNow } : {}),
      });
    } catch {
      return undefined;
    }
  };

  app.get('/admin/setup/client.js', (c) => {
    authResponseHeaders(c);
    c.header('Content-Type', 'application/javascript; charset=UTF-8');
    return c.body(slackSetupClientScript());
  });

  app.get('/admin/setup/gateway-continue.js', (c) => {
    authResponseHeaders(c);
    c.header('Content-Type', 'application/javascript; charset=UTF-8');
    return c.body(slackAuthorizationHandoffScript(
      new URL(resolveChickpeaGatewayUrl(c.env as PlatformEnv | undefined)).origin,
    ));
  });

  app.get('/admin/setup/manual/client.js', (c) => {
    authResponseHeaders(c);
    c.header('Content-Type', 'application/javascript; charset=UTF-8');
    return c.body(slackManualSetupClientScript());
  });

  // The pre-owner manual setup journey embeds these immutable historical
  // screenshots, so they must remain available before the Admin auth gate.
  app.get('/admin/assets/onboarding/:name', async (c) => {
    const bytes = await onboardingAssetBytes(c.req.param('name'));
    if (!bytes) return c.notFound();
    c.header('Cache-Control', 'public, max-age=31536000, immutable');
    c.header('Content-Type', 'image/webp');
    return c.body(bytes);
  });

  app.get('/admin/setup/manual', async (c) => {
    authResponseHeaders(c);
    const capability = setupCapability(c);
    if (!capability) return c.notFound();
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const origin = requestOrigin(c);
    const httpsRequired = slackSetupHttpsRequirement(origin);
    if (httpsRequired) {
      return c.html(
        renderSlackSetupHttpsRequiredPage({ loopback: httpsRequired.loopback }),
        httpsRequired.loopback ? 200 : 400,
      );
    }
    const manifest = buildSlackAppManifest({ kind: 'workspace_app', origin });
    // Read-only: the durable setup is never created or advanced by a GET.
    const current = await publicSetupState(c, capability);
    return c.html(renderSlackManualSetupPage({
      state: current?.state ?? 'awaiting_app_creation',
      destination: current?.destination ??
        safeSetupDestination(c.req.query('destination') ?? '/admin/onboarding'),
      manifest,
      manifestPrefillUrl: slackManifestPrefillUrl(manifest),
    }));
  });

  app.post('/admin/setup/manual', async (c) => {
    authResponseHeaders(c);
    const capability = setupCapability(c);
    if (!capability) return c.notFound();
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const origin = requestOrigin(c);
    const httpsRequired = slackSetupHttpsRequirement(origin);
    if (httpsRequired) {
      return c.html(renderSlackSetupHttpsRequiredPage({ loopback: httpsRequired.loopback }), 400);
    }
    const source = authSourceKey(c);
    const limiter = authRateLimiter(c, capability.digest);
    let setup: SlackSetupTransaction | undefined;
    let action = 'open';
    try {
      await limiter.assertAllowed('slack_manual_setup_source', source);
      if (!validAuthFormPost(c, origin)) throw new AuthDeniedError();
      const rawForm = await readForm(c);
      action = boundedSetupField(rawForm.action ?? 'open', 32);
      setup = await openSlackSetupTransaction(identity(c), {
        capability: boundedSetupField(rawForm.capability, 512),
        authority: capability,
        canonicalAdminOrigin: origin,
        destination: rawForm.destination ?? '/admin/onboarding',
        ...(options.slackAppCreationNow ? { now: options.slackAppCreationNow } : {}),
      });
      await persistPinnedSetupOrigin(settings(c), origin, c.env as PlatformEnv | undefined);
      await Promise.all([
        limiter.assertAllowed(`slack_manual_setup_operation_${action}`, setup.id),
        limiter.assertAllowed('slack_setup_deployment', 'deployment'),
      ]);
      const manifest = buildSlackAppManifest({ kind: 'workspace_app', origin });
      if (action === 'adopt') {
        const credentials = slackCredentialDependencies(c);
        if (!credentials) return c.json({ error: 'slack_setup_unavailable' }, 503);
        const service = new SlackAppCreationService({
          identity: identity(c), credentials,
          ...(options.slackAppCreationNow ? { now: options.slackAppCreationNow } : {}),
        });
        setup = await service.adoptManual({
          setupId: setup.id,
          expectedRevision: setup.revision,
          appId: boundedSetupField(rawForm.appId, 64),
          clientId: boundedSetupField(rawForm.clientId, 256),
          clientSecret: boundedSetupField(rawForm.clientSecret, 4_096),
          signingSecret: boundedSetupField(rawForm.signingSecret, 4_096),
          expectedManifest: manifest,
          observedManifest: parseSetupManifest(rawForm.observedManifest),
        });
      } else if (action !== 'open') {
        throw new AuthDeniedError();
      }
      await Promise.all([
        limiter.recordSuccess('slack_manual_setup_source', source),
        limiter.recordSuccess(`slack_manual_setup_operation_${action}`, setup.id),
        limiter.recordSuccess('slack_setup_deployment', 'deployment'),
      ]);
      if (action === 'adopt') return c.redirect('/admin/setup', 303);
      return c.html(renderSlackManualSetupPage({
        setup,
        destination: setup.destination,
        manifest,
        manifestPrefillUrl: slackManifestPrefillUrl(manifest),
      }));
    } catch (error) {
      if (error instanceof AuthRateLimitError) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1_000))));
      } else {
        await limiter.recordFailure('slack_manual_setup_source', source);
        if (setup) await Promise.all([
          limiter.recordFailure(`slack_manual_setup_operation_${action}`, setup.id),
          limiter.recordFailure('slack_setup_deployment', 'deployment'),
        ]);
      }
      const code = error instanceof AuthRateLimitError ? 'rate_limited'
        : error instanceof SlackAppCreationError ? error.code : 'setup_invalid';
      const status = error instanceof AuthRateLimitError ? 429
        : code === 'setup_expired' ? 410
          : code === 'setup_conflict' ? 409 : 400;
      const manifest = buildSlackAppManifest({ kind: 'workspace_app', origin });
      return c.html(renderSlackManualSetupPage({
        ...(setup ? { setup } : {}),
        destination: setup?.destination ?? '/admin/onboarding',
        manifest,
        manifestPrefillUrl: slackManifestPrefillUrl(manifest),
        error: code,
      }), status);
    }
  });

  app.get('/admin/setup', async (c) => {
    authResponseHeaders(c);
    const capability = setupCapability(c);
    if (!capability) return c.notFound();
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const origin = requestOrigin(c);
    const httpsRequired = slackSetupHttpsRequirement(origin);
    if (httpsRequired) {
      return c.html(
        renderSlackSetupHttpsRequiredPage({ loopback: httpsRequired.loopback }),
        httpsRequired.loopback ? 200 : 400,
      );
    }
    const installStatus = safeSlackInstallStatus(c.req.query('slack_install'));
    let gatewayNotice = c.req.query('gateway_status') === 'expired' ? 'gateway_claim_expired' : undefined;
    let gatewayState: 'disconnected' | 'pending' | 'connected' | 'error' = 'disconnected';
    try {
      if (await settings(c).getSetting(GATEWAY_BINDING_SETTING)) {
        gatewayState = 'connected';
      } else if (await settings(c).getSetting(GATEWAY_CLAIM_SETTING)) {
        if (c.req.query('gateway_return') === '1') {
          const result = await createGatewayDeploymentClient(
            c.env as PlatformEnv | undefined,
            { productTelemetry: productTelemetry(c) },
          ).refreshClaim();
          gatewayState = result.state === 'bound' ? 'connected'
            : result.state === 'pending' ? 'pending'
            : result.state === 'unknown' ? 'error' : 'disconnected';
          if (result.state === 'expired' || result.state === 'cancelled') gatewayNotice = 'gateway_claim_expired';
          if (gatewayState === 'connected') {
            refreshNodeGatewaySession(c.env as PlatformEnv | undefined);
          }
        } else {
          gatewayState = c.req.query('gateway_status') === 'unknown' ? 'error' : 'pending';
        }
      }
    } catch {
      gatewayState = 'error';
    }
    const manifest = buildSlackAppManifest({ kind: 'workspace_app', origin });
    // Read-only: the durable setup is never created or advanced by a GET. The
    // capability itself stays in the fragment and is bound to each POST only.
    const current = await publicSetupState(c, capability);
    return c.html(renderSlackSetupPage({
      state: current?.state ?? 'awaiting_app_creation',
      destination: current?.destination ??
        safeSetupDestination(c.req.query('destination') ?? '/admin/onboarding'),
      manifest,
      gatewayState,
      ...(gatewayNotice ? { notice: gatewayNotice } : {}),
      ...(installStatus ? { notice: installStatus } : {}),
    }));
  });

  app.post('/admin/setup', async (c) => {
    authResponseHeaders(c);
    const capability = setupCapability(c);
    if (!capability) return c.notFound();
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const origin = requestOrigin(c);
    const httpsRequired = slackSetupHttpsRequirement(origin);
    if (httpsRequired) {
      return c.html(renderSlackSetupHttpsRequiredPage({ loopback: httpsRequired.loopback }), 400);
    }
    const source = authSourceKey(c);
    const limiter = authRateLimiter(c, capability.digest);
    let setup: SlackSetupTransaction | undefined;
    let action = 'open';
    let notice: string | undefined;
    try {
      await limiter.assertAllowed('slack_setup_source', source);
      if (!validAuthFormPost(c, origin)) throw new AuthDeniedError();
      const rawForm = await readForm(c);
      action = boundedSetupField(rawForm.action ?? 'open', 32);
      notice = safeSlackInstallStatus(rawForm.notice);
      setup = await openSlackSetupTransaction(identity(c), {
        capability: boundedSetupField(rawForm.capability, 512),
        authority: capability,
        canonicalAdminOrigin: origin,
        destination: rawForm.destination ?? '/admin/onboarding',
        ...(options.slackAppCreationNow ? { now: options.slackAppCreationNow } : {}),
      });
      await persistPinnedSetupOrigin(settings(c), origin, c.env as PlatformEnv | undefined);
      await Promise.all([
        limiter.assertAllowed(`slack_setup_operation_${action}`, setup.id),
        limiter.assertAllowed('slack_setup_deployment', 'deployment'),
      ]);
      const credentials = slackCredentialDependencies(c);
      if (!credentials) return c.json({ error: 'slack_setup_unavailable' }, 503);
      const apiBaseUrl = slackApiBaseUrl(c);
      const service = new SlackAppCreationService({
        identity: identity(c), credentials,
        ...(apiBaseUrl ? { apiBaseUrl } : {}),
        ...(options.slackAppCreationFetch ? { fetch: options.slackAppCreationFetch } : {}),
        ...(options.slackAppCreationNow ? { now: options.slackAppCreationNow } : {}),
      });
      const manifest = buildSlackAppManifest({ kind: 'workspace_app', origin });
      if (action === 'gateway_begin' || action === 'gateway_resume') {
        const gateway = createGatewayDeploymentClient(
          c.env as PlatformEnv | undefined,
        );
        await gateway.resumeClaimSetup({ setupId: setup.id, setupRevision: setup.revision });
        const claim = await gateway.beginClaim(
          `${origin}/admin/setup?gateway_return=1`,
          { setupId: setup.id, setupRevision: setup.revision },
          { resumeOnly: action === 'gateway_resume' },
        );
        await Promise.all([
          limiter.recordSuccess('slack_setup_source', source),
          limiter.recordSuccess(`slack_setup_operation_${action}`, setup.id),
          limiter.recordSuccess('slack_setup_deployment', 'deployment'),
        ]);
        return c.html(renderSlackAuthorizationHandoffPage(
          claim.authorizationUrl,
          new URL(resolveChickpeaGatewayUrl(c.env as PlatformEnv | undefined)).origin,
        ));
      } else if (action === 'gateway_refresh') {
        const gateway = createGatewayDeploymentClient(
          c.env as PlatformEnv | undefined,
          { productTelemetry: productTelemetry(c) },
        );
        await gateway.resumeClaimSetup({ setupId: setup.id, setupRevision: setup.revision });
        const result = await gateway.refreshClaim();
        if (result.state === 'bound') {
          refreshNodeGatewaySession(c.env as PlatformEnv | undefined);
        }
        return c.redirect(result.state === 'unknown' ? '/admin/setup?gateway_status=unknown'
          : result.state === 'expired' || result.state === 'cancelled' ? '/admin/setup?gateway_status=expired'
            : '/admin/setup', 303);
      } else if (action === 'create') {
        setup = await service.create({
          setupId: setup.id, expectedRevision: setup.revision,
          configurationToken: boundedSetupField(rawForm.configurationToken, 512), manifest,
        });
      } else if (action === 'adopt') {
        setup = await service.adoptManual({
          setupId: setup.id, expectedRevision: setup.revision,
          appId: boundedSetupField(rawForm.appId, 64),
          clientId: boundedSetupField(rawForm.clientId, 256),
          clientSecret: boundedSetupField(rawForm.clientSecret, 4_096),
          signingSecret: boundedSetupField(rawForm.signingSecret, 4_096),
          expectedManifest: manifest,
          observedManifest: parseSetupManifest(rawForm.observedManifest),
        });
      } else if (action === 'restart') {
        setup = await service.restart({ setupId: setup.id, expectedRevision: setup.revision });
      } else if (action === 'inspect') {
        setup = await service.inspect(setup.id);
      } else if (action !== 'open') {
        throw new AuthDeniedError();
      }
      await Promise.all([
        limiter.recordSuccess('slack_setup_source', source),
        limiter.recordSuccess(`slack_setup_operation_${action}`, setup.id),
        limiter.recordSuccess('slack_setup_deployment', 'deployment'),
      ]);
      return c.html(renderSlackSetupPage({
        setup, destination: setup.destination, manifest,
        ...(notice ? { notice } : {}),
      }));
    } catch (error) {
      if (setup && (action === 'gateway_begin' || action === 'gateway_resume') && error instanceof SlackTransportError) {
        if (error.code === 'gateway_already_connected') {
          refreshNodeGatewaySession(c.env as PlatformEnv | undefined);
          return c.redirect('/admin/setup', 303);
        }
        if (error.code === 'gateway_claim_retry') return c.redirect('/admin/setup', 303);
        if (error.code === 'gateway_claim_expired') return c.redirect('/admin/setup?gateway_status=expired', 303);
        if (error.code === 'gateway_claim_unknown') return c.redirect('/admin/setup?gateway_status=unknown', 303);
      }
      if (action === 'gateway_begin' || action === 'gateway_resume' || action === 'gateway_refresh') {
        const detail = error instanceof SlackTransportError
          ? `${error.operation}:${error.code}`
          : error instanceof Error
            ? error.message.replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]').slice(0, 240)
            : 'unknown';
        console.error('[chickpea] shared Slack gateway setup failed:', detail);
      }
      if (error instanceof AuthRateLimitError) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1_000))));
        const manifest = buildSlackAppManifest({ kind: 'workspace_app', origin });
        return c.html(renderSlackSetupPage({
          ...(setup ? { setup } : {}),
          destination: setup?.destination ?? '/admin/onboarding',
          manifest,
          error: 'rate_limited',
        }), 429);
      }
      await limiter.recordFailure('slack_setup_source', source);
      if (setup) await Promise.all([
        limiter.recordFailure(`slack_setup_operation_${action}`, setup.id),
        limiter.recordFailure('slack_setup_deployment', 'deployment'),
      ]);
      const code = (action === 'gateway_begin' || action === 'gateway_resume' || action === 'gateway_refresh')
        && error instanceof SlackTransportError
        ? slackGatewaySetupPageError(error.code)
        : error instanceof SlackAppCreationError ? error.code : 'setup_invalid';
      const status = code === 'ambiguous_external_effect' ? 409
        : code === 'setup_expired' ? 410
        : code === 'setup_conflict' ? 409
        : code === 'gateway_not_configured' || code === 'gateway_unreachable' ? 503
        : code === 'gateway_redirect_rejected' || code === 'gateway_rejected' ? 502
        : 400;
      const manifest = buildSlackAppManifest({ kind: 'workspace_app', origin });
      return c.html(renderSlackSetupPage({
        ...(setup ? { setup } : {}),
        destination: setup?.destination ?? '/admin/onboarding',
        manifest,
        error: code,
      }), status);
    }
  });

  // Hidden deployment recovery is credential repair only. Its two cookies are
  // independent from Better Auth and carry no person, membership, or role.
  const recoveryBrowserBinding = (c: Context, create: boolean): string | undefined => {
    const existing = getCookie(c, SLACK_RECOVERY_BROWSER_COOKIE);
    if (existing && /^[A-Za-z0-9_-]{32,512}$/.test(existing)) return existing;
    if (!create) return undefined;
    const value = `${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    setCookie(c, SLACK_RECOVERY_BROWSER_COOKIE, value, recoveryCookieOptions());
    return value;
  };
  const recoveryAuthority = (c: Context) => {
    const browserBinding = recoveryBrowserBinding(c, false);
    const encoded = getCookie(c, SLACK_RECOVERY_SESSION_COOKIE) ?? '';
    const separator = encoded.indexOf('.');
    const recoveryId = separator > 0 ? encoded.slice(0, separator) : '';
    const sessionSecret = separator > 0 ? encoded.slice(separator + 1) : '';
    if (!browserBinding || !/^recovery_[A-Za-z0-9_-]{8,192}$/.test(recoveryId) ||
        !/^[A-Za-z0-9_-]{32,512}$/.test(sessionSecret)) return undefined;
    return { recoveryId, sessionSecret, browserBinding };
  };

  app.get('/admin/recovery', async (c) => {
    authResponseHeaders(c);
    if (!slackRecoveryService(c)) return c.notFound();
    const authority = recoveryAuthority(c);
    if (!authority) {
      const active = await identity(c).getActiveSlackCredentialRevision(
        WORKSPACE_SLACK_INSTALLATION_ID,
      );
      if (!active || active.purpose !== 'connected_credentials' || !active.teamId) return c.notFound();
      return c.html(renderSlackRecoveryPage());
    }
    try {
      const session = await slackRecoveryService(c)!.inspect(authority);
      const stage = session.status === 'waiting_events' ? 'waiting_events'
        : session.status === 'consumed' ? 'complete' : 'credentials';
      return c.html(renderSlackRecoveryPage({
        stage, expectedAppId: session.expectedAppId, expectedTeamId: session.expectedTeamId,
      }));
    } catch {
      clearSlackRecoveryCookies(c);
      return c.html(renderSlackRecoveryPage({ error: 'This recovery session expired or is unavailable.' }), 401);
    }
  });

  app.post('/admin/recovery', async (c) => {
    authResponseHeaders(c);
    const service = slackRecoveryService(c);
    const token = recoveryToken(c);
    if (!service || !token) return c.notFound();
    if (!recoveryAuthority(c)) {
      const active = await identity(c).getActiveSlackCredentialRevision(
        WORKSPACE_SLACK_INSTALLATION_ID,
      );
      if (!active || active.purpose !== 'connected_credentials' || !active.teamId) return c.notFound();
    }
    const source = authSourceKey(c);
    const limiter = authRateLimiter(c, token);
    let action = 'invalid';
    try {
      await Promise.all([
        limiter.assertAllowed('slack_recovery_source', source),
        limiter.assertAllowed('slack_recovery_deployment', 'deployment'),
      ]);
      if (!validAuthFormPost(c, requestOrigin(c))) throw new AuthDeniedError();
      const form = await readForm(c);
      action = boundedSetupField(form.action, 32);
      await limiter.assertAllowed(`slack_recovery_${action}`, source);
      if (action === 'begin') {
        const browserBinding = recoveryBrowserBinding(c, true)!;
        const begun = await service.begin({
          recoveryToken: boundedSetupField(form.recoveryToken, 512), browserBinding,
        });
        setCookie(
          c,
          SLACK_RECOVERY_SESSION_COOKIE,
          `${begun.recoveryId}.${begun.sessionSecret}`,
          recoveryCookieOptions(),
        );
        await recoveryLimiterSuccess(limiter, source, action);
        return c.html(renderSlackRecoveryPage({
          stage: 'credentials', expectedAppId: begun.expectedAppId, expectedTeamId: begun.expectedTeamId,
        }));
      }
      const authority = recoveryAuthority(c);
      if (!authority) throw new SlackCredentialRecoveryError('invalid_session');
      if (action === 'stage') {
        const manifest = buildSlackAppManifest({ kind: 'workspace_app', origin: requestOrigin(c) });
        if (typeof form.configurationToken === 'string' && form.configurationToken.trim()) {
          await service.repairUrls({
            ...authority,
            configurationToken: boundedSetupField(form.configurationToken, 512),
            expectedManifest: manifest,
          });
        }
        await service.stageAppCredentials({
          ...authority,
          appId: boundedSetupField(form.appId, 64),
          teamId: boundedSetupField(form.teamId, 64),
          clientId: boundedSetupField(form.clientId, 256),
          clientSecret: boundedSetupField(form.clientSecret, 4_096),
          signingSecret: boundedSetupField(form.signingSecret, 4_096),
          manifest,
        });
        const started = await service.startBotOAuth({
          ...authority, redirectUri: `${requestOrigin(c)}${SLACK_RECOVERY_CALLBACK_PATH}`,
        });
        await recoveryLimiterSuccess(limiter, source, action);
        return c.html(renderSlackAuthorizationHandoffPage(started.authorizationUrl));
      }
      if (action === 'finalize') {
        await service.finalize(authority);
        clearSlackRecoveryCookies(c);
        await recoveryLimiterSuccess(limiter, source, action);
        return c.html(renderSlackRecoveryPage({ stage: 'complete' }));
      }
      throw new SlackCredentialRecoveryError('invalid_session');
    } catch (error) {
      await Promise.all([
        limiter.recordFailure('slack_recovery_source', source),
        limiter.recordFailure('slack_recovery_deployment', 'deployment'),
        limiter.recordFailure(`slack_recovery_${action}`, source),
      ]);
      if (error instanceof AuthRateLimitError) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1_000))));
        return c.html(renderSlackRecoveryPage({ error: 'Too many recovery attempts. Try again later.' }), 429);
      }
      const authority = recoveryAuthority(c);
      const session = authority ? await service.inspect(authority).catch(() => undefined) : undefined;
      const stage = session?.status === 'waiting_events' ? 'waiting_events'
        : session ? 'credentials' : 'token';
      return c.html(renderSlackRecoveryPage({
        stage,
        ...(session ? { expectedAppId: session.expectedAppId, expectedTeamId: session.expectedTeamId } : {}),
        error: slackRecoveryPublicMessage(error),
      }), slackRecoveryHttpStatus(error));
    }
  });

  app.get(SLACK_RECOVERY_CALLBACK_PATH, async (c) => {
    authResponseHeaders(c);
    const service = slackRecoveryService(c);
    const token = recoveryToken(c);
    const authority = recoveryAuthority(c);
    if (!service || !token || !authority) return c.notFound();
    const source = authSourceKey(c);
    const limiter = authRateLimiter(c, token);
    try {
      await Promise.all([
        limiter.assertAllowed('slack_recovery_callback_source', source),
        limiter.assertAllowed('slack_recovery_deployment', 'deployment'),
      ]);
      await service.callback({
        ...authority,
        state: boundedSetupField(c.req.query('state'), 512),
        code: boundedSetupField(c.req.query('code'), 2_048),
        redirectUri: `${requestOrigin(c)}${SLACK_RECOVERY_CALLBACK_PATH}`,
      });
      await Promise.all([
        limiter.recordSuccess('slack_recovery_callback_source', source),
        limiter.recordSuccess('slack_recovery_deployment', 'deployment'),
      ]);
      return c.html(renderSlackRecoveryPage({ stage: 'waiting_events' }));
    } catch (error) {
      await Promise.all([
        limiter.recordFailure('slack_recovery_callback_source', source),
        limiter.recordFailure('slack_recovery_deployment', 'deployment'),
      ]);
      return c.html(renderSlackRecoveryPage({
        stage: 'credentials', error: slackRecoveryPublicMessage(error),
      }), slackRecoveryHttpStatus(error));
    }
  });

  // GitHub calls this endpoint without a Chickpea or Access session. The
  // single-use state is the authorization boundary and is bound to the Admin
  // membership that initiated the manifest flow. Keep the old path public for
  // states minted before upgrade; both paths delegate to the same consumer.
  app.get('/oauth/github/setup/callback', completeGithubSetupCallback);
  app.get('/admin/api/github/setup/callback', completeGithubSetupCallback);

  // CIMD is fetched by the provider, not an administrator's browser. It is
  // intentionally public and contains client policy only — never a client
  // secret. The document's client_id is its exact HTTPS URL.
  app.get('/.well-known/oauth-client-metadata.json', (c) => {
    try {
      const documentUrl =
        `${requestOrigin(c)}/.well-known/oauth-client-metadata.json`;
      return c.json(createMcpOAuthClientMetadataDocument(documentUrl));
    } catch {
      return c.notFound();
    }
  });

  // The provider redirects here without an admin Authorization header. State is
  // one-time state and its stored initiating authority are the authorization
  // boundary. The OAuth module consumes state and rechecks live authority
  // before exchange. Neither codes nor error text enter the redirect.
  app.get('/oauth/callback', async (c) => {
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Cache-Control', 'no-store');
    const state = c.req.query('state');
    const code = c.req.query('code');
    const providerError = c.req.query('error');
    if (
      !state ||
      state.length > 2_048 ||
      (code !== undefined && code.length > 8_192) ||
      (providerError !== undefined && providerError.length > 256) ||
      (!code && !providerError) ||
      (code && providerError)
    ) {
      return unusableOAuthReturn(c);
    }
    let ref: { agentId: string; connectionId: string; credentialRef?: string };
    let returnAgentId: string | undefined;
    let accountRevision: number | undefined;
    let oauthAttemptId: string | undefined;
    let authorizationAuthority: OAuthAuthorizationAuthority | undefined;
    try {
      if (providerError) {
        const cancelled = await cancelMcpOAuth(state, oauthDependencies(c));
        const status = providerError === 'access_denied' ? 'cancelled' : 'failed';
        return c.redirect(mcpOAuthAdminRedirect(status, cancelled.ref, cancelled.returnAgentId), 303);
      }
      ({ ref, returnAgentId, accountRevision, oauthAttemptId, authorizationAuthority } = await completeMcpOAuth(
        { code: code!, state },
        oauthDependencies(c),
      ));
    } catch (error) {
      if (error instanceof McpOAuthError && error.code === 'invalid_state') {
        return unusableOAuthReturn(c);
      }
      console.error(
        '[chickpea] MCP OAuth callback failed:',
        error instanceof McpOAuthError ? error.code : 'internal_error',
      );
      if (error instanceof McpOAuthError && error.callbackContext) {
        return c.redirect(
          mcpOAuthAdminRedirect(
            'failed',
            error.callbackContext.ref,
            error.callbackContext.returnAgentId,
          ),
          303,
        );
      }
      try {
        // This decoded ref selects only the admin status destination; it does
        // not authorize or mutate anything. Malformed state falls through to
        // the generic admin landing page.
        return c.redirect(
          mcpOAuthAdminRedirect('failed', mcpOAuthReturnRefFromState(state)),
          303,
        );
      } catch {
        // Keep malformed state out of the redirect path.
      }
      return c.redirect('/admin?oauth=failed', 303);
    }
    try {
      if (!authorizationAuthority) {
        throw new McpOAuthError(
          'authorization_expired', 'OAuth initiating authority is missing',
        );
      }
      await requireCurrentOAuthAuthorization(c, authorizationAuthority, 'mcp', ref);
      await verifyAndStoreMcpOAuthConnection({
        membershipId: authorizationAuthority.membershipId,
        ref,
        configStore: store(c),
        ...((c.env as PlatformEnv | undefined) !== undefined
          ? { platformEnv: c.env as PlatformEnv }
          : {}),
        discoverMcp,
        identifyMcp,
        resolveMcpOAuthToken,
        oauthDependencies: oauthDependencies(c),
        ...(accountRevision !== undefined ? { accountRevision } : {}),
        ...(oauthAttemptId ? { oauthAttemptId } : {}),
        validateAuthorization: () =>
          requireCurrentOAuthAuthorization(c, authorizationAuthority, 'mcp', ref),
      });
      return c.redirect(mcpOAuthAdminRedirect('connected', ref, returnAgentId), 303);
    } catch (error) {
      if (error instanceof AuthorizationError ||
          (error instanceof McpOAuthError && error.code === 'authorization_expired')) {
        await invalidateMcpOAuthAuthorization(ref, settings(c)).catch(() => undefined);
      } else if (error instanceof McpOAuthError && error.code === 'connection_missing') {
        await deleteMcpOAuthSettings(ref, settings(c), 'system').catch(() => undefined);
      }
      console.warn(
        `[chickpea] MCP OAuth verification failed (${ref.connectionId}): ` +
          mcpDebugText(error),
      );
      return c.redirect(mcpOAuthAdminRedirect('verification_failed', ref, returnAgentId), 303);
    }
  });

  // BYO REST OAuth uses its own fixed callback so provider-managed MCP OAuth
  // state and operator-supplied client credentials can never cross lanes.
  app.get('/oauth/api/callback', async (c) => {
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Cache-Control', 'no-store');
    const state = c.req.query('state');
    const code = c.req.query('code');
    const providerError = c.req.query('error');
    if (
      !state ||
      state.length > 2_048 ||
      (code !== undefined && code.length > 8_192) ||
      (providerError !== undefined && providerError.length > 256) ||
      (!code && !providerError) ||
      (code && providerError)
    ) {
      return unusableOAuthReturn(c);
    }
    let ref: ApiOAuthRef | undefined;
    let returnAgentId: string | undefined;
    try {
      if (providerError) {
        const cancelled = await cancelApiOAuth(state, apiOAuthDependencies(c));
        const continuationState = await takeOAuthContinuationForProviderState({
          settings: settings(c),
          providerState: state,
        });
        if (continuationState) {
          await cancelOAuthContinuationFromProvider({
            settings: settings(c),
            state: continuationState,
          });
        }
        const status = providerError === 'access_denied' ? 'cancelled' : 'failed';
        return c.redirect(apiOAuthAdminRedirect(status, cancelled.ref, cancelled.returnAgentId), 303);
      }
      const completed = await completeApiOAuth(
        { code: code!, state },
        apiOAuthDependencies(c),
      );
      ref = completed.ref;
      returnAgentId = completed.returnAgentId;
      const continuationState = await takeOAuthContinuationForProviderState({
        settings: settings(c),
        providerState: state,
      });
      if (continuationState) {
        const pendingContinuation = await inspectOAuthContinuationFromProvider({
          settings: settings(c),
          state: continuationState,
        });
        if (!(await isOAuthContinuationActorActive({
          continuation: pendingContinuation,
          identity: identity(c),
        }))) {
          await deleteApiOAuthSettings(completed.ref, settings(c), 'system');
          throw new OAuthContinuationError('wrong_actor');
        }
      }
      try {
        if (!completed.authorizationAuthority) {
          throw new ApiOAuthError(
            'authorization_expired', 'OAuth initiating authority is missing',
          );
        }
        await requireCurrentOAuthAuthorization(
          c, completed.authorizationAuthority, 'api', completed.ref,
        );
        if (!await apiOAuthClientBindingMatches(
          completed.ref,
          completed.clientBinding,
          settings(c),
        )) {
          throw new ApiOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
        }
        await replaceReadyApiOAuthConnection(
          completed.authorizationAuthority.membershipId,
          store(c),
          completed.ref,
          completed.provider,
          completed.identity,
          completed.accountRevision,
          completed.oauthAttemptId,
        );
      } catch (error) {
        // Remove orphaned OAuth state only when the row truly disappeared or
        // changed. A transient config-store error must not destroy the
        // operator's write-only client and freshly minted tokens.
        if (error instanceof ApiOAuthError && error.code === 'connection_missing') {
          await deleteApiOAuthSettings(completed.ref, settings(c), 'system');
        }
        throw error;
      }
      if (continuationState) {
        const continuation = await authorizeOAuthContinuationFromProvider({
          settings: settings(c),
          state: continuationState,
        });
        if (options.onOAuthContinuationReady) {
          const resume = { settings: settings(c), continuationId: continuation.id };
          if (await options.onOAuthContinuationReady(continuation, c.env as PlatformEnv | undefined) === 'refused') {
            await refuseOAuthContinuationResume(resume);
          } else {
            await claimOAuthContinuationResume(resume);
          }
        }
      }
      return c.redirect(apiOAuthAdminRedirect('connected', completed.ref, returnAgentId), 303);
    } catch (error) {
      if (error instanceof ApiOAuthError && error.code === 'invalid_state') {
        return unusableOAuthReturn(c);
      }
      console.error(
        '[chickpea] API OAuth callback failed:',
        error instanceof ApiOAuthError ? error.code : 'internal_error',
      );
      if (
        ref &&
        (error instanceof AuthorizationError ||
          (error instanceof ApiOAuthError && error.code === 'authorization_expired'))
      ) {
        await invalidateApiOAuthAuthorization(ref, settings(c)).catch(() => undefined);
      }
      if (error instanceof ApiOAuthError && error.callbackContext) {
        return c.redirect(
          apiOAuthAdminRedirect(
            'failed',
            error.callbackContext.ref,
            error.callbackContext.returnAgentId,
          ),
          303,
        );
      }
      if (ref) {
        return c.redirect(apiOAuthAdminRedirect('failed', ref, returnAgentId), 303);
      }
      try {
        ref = apiOAuthReturnRefFromState(state);
        return c.redirect(apiOAuthAdminRedirect('failed', ref, returnAgentId), 303);
      } catch {
        return c.redirect('/admin?oauth=failed&lane=api', 303);
      }
    }
  });

  // Slack fetches persona images without a Chickpea browser session. Revisions
  // are immutable, so public caching cannot make a later upload appear stale.
  // Under installation tenancy the URL names the installation, and only the
  // installation the host scoped this request to serves it.
  const serveAgentAvatar = async (c: Context, installationId: string | undefined) => {
    const agentId = c.req.param('agentId') ?? '';
    const revision = Number(c.req.param('revision'));
    if (!AGENT_ID_PATTERN.test(agentId) || !Number.isSafeInteger(revision) || revision < 1 ||
        installationId !== agentAvatarInstallation(c.env as PlatformEnv | undefined)) {
      return c.notFound();
    }
    try {
      const agent = await store(c).getAgent(agentId);
      const asset = await readAgentAvatarAsset({
        settings: settings(c),
        agentId,
        revision,
        ...(agent.slackPresence ? { avatar: agent.slackPresence.avatar } : {}),
      });
      if (!asset) return c.notFound();
      c.header('Content-Type', asset.contentType);
      c.header('Cache-Control', 'public, max-age=31536000, immutable');
      c.header('X-Content-Type-Options', 'nosniff');
      return c.body(new Uint8Array(asset.bytes).buffer);
    } catch (error) {
      if (error instanceof UnknownAgentError) return c.notFound();
      return internalError(c, error);
    }
  };
  app.get('/assets/agents/:agentId/avatar/:revision', (c) => serveAgentAvatar(c, undefined));
  app.get('/assets/i/:installationId/agents/:agentId/avatar/:revision',
    (c) => serveAgentAvatar(c, c.req.param('installationId')));

  app.post(
    '/webhooks/composio',
    actualBodyLimit({
      maxSize: 256 * 1024,
      onError: (c) => c.json({ error: 'payload_too_large' }, 413),
    }),
    async (c) => {
      const env = c.env as PlatformEnv | undefined;
      const boundSecret = env?.COMPOSIO_WEBHOOK_SECRET;
      const secret = (typeof boundSecret === 'string'
        ? boundSecret
        : process.env.COMPOSIO_WEBHOOK_SECRET)?.trim();
      if (!secret) return c.json({ error: 'not_configured' }, 503);
      let event: Awaited<ReturnType<typeof verifyComposioWebhook>>;
      try {
        event = await verifyComposioWebhook({
          rawBody: await c.req.text(),
          webhookId: c.req.header('webhook-id') ?? '',
          webhookTimestamp: c.req.header('webhook-timestamp') ?? '',
          webhookSignature: c.req.header('webhook-signature') ?? '',
          secret,
        });
      } catch {
        return c.json({ error: 'invalid_webhook' }, 401);
      }
      if (event.kind === 'ignored') {
        console.log(JSON.stringify({
          event: 'chickpea.managed_connection.webhook_ignored',
          adapterId: 'composio',
          type: event.type,
        }));
        return c.body(null, 204);
      }
      try {
        const changed = await connectionAccounts(c).markManagedAccountExpired({
          adapterId: 'composio',
          accountRef: event.accountRef,
        });
        console.log(JSON.stringify({
          event: 'chickpea.managed_connection.expired',
          adapterId: 'composio',
          toolkit: event.toolkit,
          affectedAccounts: changed,
        }));
        return c.body(null, 204);
      } catch {
        console.error(JSON.stringify({
          event: 'chickpea.managed_connection.expiry_processing_failed',
          adapterId: 'composio',
        }));
        return c.json({ error: 'webhook_processing_failed' }, 503);
      }
    },
  );

  // The worker's root is not a product surface — send visitors to the admin
  // (the gate/login there handles auth). Bare 404 at `/` read as a broken
  // install during live testing.
  app.get('/', (c) => c.redirect('/admin', 302));

  app.post('/auth/chatgpt-plan/handoff', actualBodyLimit({ maxSize: 16_384, onError: c => c.json({ error: 'body_too_large' }, 413) }), async (c) => {
    if (!isCloudflareTarget()) return c.notFound();
    c.header('Cache-Control', 'no-store');
    // Native helper only. Browser requests must use authenticated Admin routes.
    if (c.req.header('Origin') || c.req.header('Sec-Fetch-Site')) return c.json({ error: 'forbidden' }, 403);
    const body = await readJson(c.req) as Record<string, unknown> | undefined;
    if (!body) return invalidRequest(c);
    const d = planDependencies(c.env as PlatformEnv | undefined, settings(c));
    try {
      return c.json(body.code === undefined ? await pollPlanHandoff(d, body.verifier) : await completePlanHandoff(d, { verifier: body.verifier, code: body.code, clientId: body.clientId }));
    } catch (error) { return openAiSubscriptionRouteError(c, error instanceof OpenAiSubscriptionError ? error : new OpenAiSubscriptionError('provider_unavailable')); }
  });

  app.use('/admin', adminGate);
  // Retired human-auth endpoints are dark before authentication so callers
  // cannot use them as a session or deployment-state oracle.
  for (const path of [
    '/admin/login',
    '/admin/migrate',
    '/admin/account/password',
    '/admin/reset',
  ]) {
    app.all(path, (c) => c.notFound());
  }
  app.use('/admin/*', adminGate);
  app.all(CHATGPT_CONNECTION_PATH, async c =>
    (await import('./chatgpt-connection.ts')).chatgptConnection(c, principalByContext.get(c), options.codexDevice));
  app.all(CLAUDE_CONNECTION_PATH, async c =>
    (await import('./engine-connection.ts')).claudeConnection(c, principalByContext.get(c)));
  app.use('/admin/api/*', (c, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) return next();
    const slackInstallationMutation =
      c.req.path === '/admin/api/slack-connection' ||
      c.req.path.startsWith('/admin/api/slack-connection/');
    if (slackInstallationMutation) return slackInstallationAdminBodyLimit(c, next);
    return isLargeUpload(c.req.path)
      ? skillUploadBodyLimit(c, next)
      : adminMutationBodyLimit(c, next);
  });
  app.use('/admin/api/*', async (c, next) => {
    // Body-limit middleware may replace the Request object while retaining the
    // Hono Context. Reattach the trusted principal to that exact Request so
    // routed sub-apps (work/memory/etc.) receive attribution, never a
    // caller-supplied identity header.
    const principal = principalByContext.get(c);
    if (principal) setRequestPrincipal(c.req.raw, principal);
    // The cutover drain probe must be observational: do not let the general
    // admin middleware pin request-origin state.
    if (c.req.method === 'GET' &&
        (c.req.path === '/admin/api/runtime/drain' ||
          c.req.path === '/admin/api/runtime/recovery-turns' ||
          c.req.path === '/admin/api/installation' ||
          c.req.path.startsWith('/admin/api/installation/') ||
          c.req.path === '/admin/api/environment/status')) {
      return next();
    }
    const settingsStore = settings(c);
    // Opportunistically pin the resolved origin so the Slack "Configure" deep
    // link works even on a button deploy that never set SLACK_TAG_PUBLIC_URL.
    // No-op on the steady state.
    // The observational connection test must mutate NOTHING, and disconnect
    // promises to preserve the already-stored public URL, so those two
    // lifecycle operations deliberately skip the opportunistic write.
    const slackConnectionTest =
      c.req.method === 'POST' && c.req.path === '/admin/api/slack-connection/test';
    const slackDisconnect =
      c.req.method === 'DELETE' && c.req.path === '/admin/api/slack-connection';
    // Identity-authenticated installs pin their canonical Admin origin during
    // setup. Never let an arbitrary later request host rewrite it (or the
    // Slack public URL derived from it).
    if (!principal && !slackConnectionTest && !slackDisconnect) {
      await persistRequestOrigin(c, settingsStore);
    }
    return next();
  });
  const installationOwner = async (c: Context, next: Next) => {
    c.header('Cache-Control', 'no-store');
    const principal = principalByContext.get(c);
    if (!isOwnerSession(principal)) return c.json({ error: 'forbidden' }, 403);
    return next();
  };
  app.use('/admin/api/installation', installationOwner);
  app.use('/admin/api/installation/*', installationOwner);
  const installationDetails = async (c: Context): Promise<InstallationDetails> => {
    const details: InstallationDetails = {
      identity: applicationIdentity,
      deployment: isCloudflareTarget() ? 'cloudflare' : 'node',
      setup: 'unknown',
      providers: { anthropic: 'unknown', openai: 'unknown', openrouter: 'unknown', google: 'unknown', 'workers-ai': 'unknown' },
      errors: [],
    };
    try {
      const control = await identity(c).getAuthControl();
      details.setup = control?.authMode === 'slack_active' && control.healthGate === 'normal' ? 'ready' : 'needs-attention';
    } catch { details.errors.push('setup-status-unavailable'); }
    try {
      const env = c.env as PlatformEnv | undefined;
      const sources = await describeProviderKeySources(env, settings(c));
      for (const id of PROVIDER_KEY_IDS) details.providers[id] = sources[id] === 'missing' ? 'missing' : 'configured';
      if (!deploymentServesManyInstallations(env)) {
        const subscription = await chatSubscriptionStatus(settings(c), env);
        if (subscription.state === 'connected') details.providers.openai = 'configured';
      }
      details.providers['workers-ai'] = workersAiStatus(env) === 'missing' ? 'missing' : 'configured';
    } catch { details.errors.push('provider-status-unavailable'); }
    return details;
  };
  app.get('/admin/api/installation', async (c) => c.json(await installationDetails(c)));
  app.get('/admin/api/installation/updates', async (c) => {
    const status = await checkUpdates(c.req.query('refresh') === '1');
    // The guided `npm run upgrade` path supports only the core profile, so a
    // live coding sandbox must follow the update guide's deploy:sandbox path.
    return c.json(status.guidedUpdate === 'supported' && isCloudflareTarget()
      && sandboxBindingInstalled(c.env as PlatformEnv | undefined)
      ? { ...status, guidedUpdate: 'unsupported' as const }
      : status);
  });
  app.get('/admin/api/installation/support', async (c) => c.json({ report: supportReport(await installationDetails(c)) }));

  app.get('/admin/api/settings/connectors/meta-ads', async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      const principal = principalByContext.get(c);
      const canConfigure = Boolean(principal && permissionForRole(principal.role).has('admin.configure'));
      const client = await getConfiguredMcpOAuthClient(META_ADS_MCP_SERVER_URL, settings(c));
      const control = await identity(c).getAuthControl();
      return c.json({ configured: Boolean(client), canConfigure,
        ...(canConfigure ? { clientId: client?.clientId ?? '', callbackUrl: control?.canonicalAdminOrigin ? configuredMcpOAuthCallbackUrl(control.canonicalAdminOrigin) : '' } : {}),
      });
    } catch (error) { return internalError(c, error); }
  });

  app.on(['PUT', 'DELETE'], '/admin/api/settings/connectors/meta-ads', async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      requirePermission(principalByContext.get(c), 'admin.configure');
      const input = c.req.method === 'DELETE' ? undefined : v.safeParse(v.strictObject({
        clientId: v.pipe(v.string(), v.trim(), v.regex(/^[0-9]{1,64}$/)),
      }), await readJson(c.req));
      if (input && !input.success) return invalidRequest(c);
      const config = store(c);
      const previous = await getConfiguredMcpOAuthClient(META_ADS_MCP_SERVER_URL, settings(c));
      const affected = [];
      for (const installation of await config.listWorkspaceInstallations()) {
        for (const account of await config.listConnectionAccounts(installation.workspaceId)) {
          if (account.lifecycle !== 'revoked' && account.policy.kind === 'mcp' && account.policy.url === META_ADS_MCP_SERVER_URL) affected.push(account);
        }
      }
      const next = input?.success
        ? await saveConfiguredMcpOAuthClient(META_ADS_MCP_SERVER_URL, input.output, settings(c))
        : await removeConfiguredMcpOAuthClient(META_ADS_MCP_SERVER_URL, settings(c));
      if (previous && previous.generation !== next.generation) {
        for (const account of affected) {
          await invalidateConfiguredMcpOAuthAuthorization(connectionAccountOAuthRef(account.id), settings(c), previous.generation);
          await markConnectionAccountNeedsAttention(config, account, attentionNow('sign_in_app_changed'));
        }
        for (const agent of await config.listAgents()) {
          for (const server of agent.mcpServers) {
            if (server.url === META_ADS_MCP_SERVER_URL && validConnectionCredentialRef(server.credentialRef)) {
              await invalidateConfiguredMcpOAuthAuthorization(boundMcpCredentialRef(agent.id, server), settings(c), previous.generation);
            }
          }
        }
      }
      return c.json({ configured: Boolean(input?.success) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof ConfiguredMcpOAuthClientError) return c.json({ error: error.code, message: 'Meta Ads configuration could not be saved. Reload and try again.' }, 409);
      return internalError(c, error);
    }
  });

  app.get('/admin/api/settings/connectors/composio', async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      const principal = principalByContext.get(c);
      const canConfigure = Boolean(
        principal && permissionForRole(principal.role).has('admin.configure'),
      );
      const provider = (await resolvedManagedProviderContext(c)).providers.get('composio');
      const configuration = await describeComposioConfiguration(composioConfiguration(c));
      const { lastSetupResult: _lastSetupResult, ...memberConfiguration } = configuration;
      return c.json({
        provider: canConfigure ? configuration : memberConfiguration,
        canConfigure,
        ...(canConfigure ? { impact: await managedProviderImpact(store(c), 'composio') } : {}),
        catalog: managedCatalogDescriptors().map((connector) => ({
          ...connector,
          access: {
            read: managedProviderAvailability(provider, {
              toolkit: connector.toolkit,
              accessLane: 'read',
            }),
            write: managedProviderAvailability(provider, {
              toolkit: connector.toolkit,
              accessLane: 'write',
            }),
          },
        })),
      });
    } catch (error) {
      if (error instanceof ComposioConfigurationStateError) {
        const principal = principalByContext.get(c);
        const canAdminConfigure = Boolean(
          principal && permissionForRole(principal.role).has('admin.configure'),
        );
        return c.json({
          error: 'composio_configuration_unavailable',
          message: 'The managed connector configuration needs attention.',
          recovery: {
            canConfigure: canAdminConfigure,
            catalog: managedCatalogDescriptors(),
          },
        }, 503);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/settings/connectors/composio/setup', async (c) => {
    c.header('Cache-Control', 'no-store');
    const parsed = v.safeParse(composioProjectSetupSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    let projectKeyValidated = false;
    let projectKeySaved = false;
    const setupSignal = AbortSignal.any([
      c.req.raw.signal,
      AbortSignal.timeout(Math.min(
        60_000,
        options.composioReconciliationTimeoutMs ?? 60_000,
        options.composioPreparationTimeoutMs ?? 60_000,
      )),
    ]);
    try {
      const principal = principalByContext.get(c);
      requirePermission(principal, 'admin.configure');
      if (!composioConfigurationIsMutable(composioConfiguration(c))) {
        throw new ComposioConfigurationMutationError();
      }
      if (parsed.output.continuation) {
        const agent = await store(c).getAgent(parsed.output.continuation.agentId);
        requireAgentEdit(principal, agent);
        if (!managedCatalog.connector(parsed.output.continuation.toolkit)) return invalidRequest(c);
      }
      await validateComposioProjectKey(parsed.output.projectKey, {
        ...(options.composioCreateClient ? { createClient: options.composioCreateClient } : {}),
        signal: setupSignal,
      });
      projectKeyValidated = true;
      await saveStoredComposioProjectKey(
        parsed.output.projectKey,
        composioConfiguration(c),
      );
      projectKeySaved = true;
      const reconciled = await resumeComposioReconciliation(c, setupSignal);
      if (reconciled.reconciliationPending) {
        return c.json({
          error: 'composio_reconciliation_incomplete',
          message: 'Chickpea is still reconciling managed accounts. Try again shortly.',
          provider: await describeComposioConfiguration(composioConfiguration(c)),
        }, 503);
      }
      await prepareResolvedComposioManagedAuthConfigs({
        ...composioConfiguration(c),
        ...(options.composioCreateClient ? { createClient: options.composioCreateClient } : {}),
        signal: setupSignal,
      });
      return c.json({
        provider: await describeComposioConfiguration(composioConfiguration(c)),
        ...(parsed.output.continuation
          ? {
              continuation: {
                ...parsed.output.continuation,
                action: 'authorize' as const,
              },
            }
          : {}),
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (isAbortOrTimeoutError(error)) {
        return c.json({
          error: 'composio_setup_unavailable',
          message: projectKeySaved
            ? 'The key was saved, but managed connectors could not be prepared. Retry setup.'
            : 'Composio could not be reached before setup timed out. Try again.',
        }, 503);
      }
      if (error instanceof ComposioProjectKeyValidationError) {
        return projectKeyValidated
          ? c.json({
              error: 'composio_setup_unavailable',
              message: 'The key was saved, but managed connectors could not be prepared. Retry setup.',
            }, 503)
          : c.json({ error: 'invalid_composio_project_key' }, 400);
      }
      if (error instanceof ComposioSetupInProgressError) {
        return c.json({
          error: 'composio_setup_in_progress',
          message: 'Managed connector setup is already in progress. Try again shortly.',
        }, 409);
      }
      if (error instanceof ComposioConfigurationMutationError) {
        return c.json({
          error: 'composio_configuration_deployment_managed',
          message: 'This Composio project is managed by deployment configuration and cannot be changed here.',
        }, 409);
      }
      if (error instanceof ComposioConfigurationStateError) {
        return c.json({
          error: 'composio_configuration_unavailable',
          message: 'The managed connector configuration needs attention. Repair it in Settings and try again.',
        }, 503);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/settings/connectors/composio/retry', async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      const principal = principalByContext.get(c);
      requirePermission(principal, 'admin.configure');
      // A shared project is reconciled and prepared only by its operator;
      // refuse before inspecting or re-stamping any account.
      if (deploymentTenancy(c.env as PlatformEnv | undefined) === 'installation') {
        throw new ComposioConfigurationMutationError();
      }
      const reconciled = await resumeComposioReconciliation(c);
      if (!reconciled.apiKey || reconciled.desiredState !== 'enabled') {
        return c.json({
          error: 'composio_configuration_missing',
          message: 'Add a Composio project key before preparing managed connectors.',
        }, 409);
      }
      if (reconciled.reconciliationPending) {
        return c.json({
          error: 'composio_reconciliation_incomplete',
          message: 'Chickpea is still reconciling managed accounts. Try again shortly.',
        }, 503);
      }
      await prepareResolvedComposioManagedAuthConfigs({
        ...composioConfiguration(c),
        ...(options.composioCreateClient ? { createClient: options.composioCreateClient } : {}),
        signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(45_000)]),
      });
      return c.json({ provider: await describeComposioConfiguration(composioConfiguration(c)) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof ComposioSetupInProgressError) {
        return c.json({
          error: 'composio_setup_in_progress',
          message: 'Managed connector setup is already in progress. Try again shortly.',
        }, 409);
      }
      if (error instanceof ComposioConfigurationMutationError) {
        return c.json({
          error: 'composio_configuration_deployment_managed',
          message: 'This Composio project is managed by deployment configuration and cannot be changed here.',
        }, 409);
      }
      if (error instanceof ComposioConfigurationStateError) {
        return c.json({
          error: 'composio_configuration_unavailable',
          message: 'The managed connector configuration needs attention. Repair it in Settings and try again.',
        }, 503);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/settings/connectors/composio/disable', async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      const principal = principalByContext.get(c);
      requirePermission(principal, 'admin.configure');
      await disableStoredComposioConfiguration(composioConfiguration(c));
      await resumeComposioReconciliation(c);
      return c.json({ provider: await describeComposioConfiguration(composioConfiguration(c)) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof ComposioConfigurationMutationError) {
        return c.json({
          error: 'composio_configuration_deployment_managed',
          message: 'This Composio project is managed by deployment configuration and cannot be changed here.',
        }, 409);
      }
      if (error instanceof ComposioConfigurationStateError) {
        return c.json({
          error: 'composio_configuration_unavailable',
          message: 'The managed connector configuration needs attention. Repair it in Settings and try again.',
        }, 503);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/connections/managed/recover', async (c) => {
    c.header('Cache-Control', 'no-store');
    const parsed = v.safeParse(managedAuthorizationRecoverySchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const principal = principalByContext.get(c);
      requirePermission(principal, 'auth.recover');
      const membership = await identity(c).getMembership(parsed.output.actorMembershipId);
      if (!principal || !membership || membership.status !== 'active' ||
          membership.organizationId !== principal.organizationId) {
        throw new AuthorizationError();
      }
      const recovered = await recoverMalformedManagedAuthorization({
        settings: settings(c),
        actorMembershipId: membership.id,
        // Nothing is deleted unless the record names this installation's
        // member or organization. A record naming none predates principal
        // names, which only standalone can hold.
        assertPrincipalRef: (principalRef) => {
          const env = c.env as PlatformEnv | undefined;
          const owned = principalRef === undefined
            ? deploymentTenancy(env) !== 'installation'
            : principalRef === managedPrincipalRef({ ...principal, membershipId: membership.id }, 'member', env) ||
              principalRef === managedPrincipalRef(principal, 'team', env);
          if (!owned) throw new AuthorizationError();
        },
        cleanupRemoteAccount: async ({ adapterId, accountRef }) => {
          if (await connectionAccounts(c).hasManagedRemoteRef({ adapterId, accountRef })) {
            return false;
          }
          const provider = (await resolvedManagedProviderContext(c)).providers.get(adapterId);
          if (!provider?.cleanupRemoteAccount) {
            throw new ManagedConnectionProviderUnavailableError(adapterId);
          }
          await provider.cleanupRemoteAccount({ accountRef });
          return true;
        },
      });
      console.info(JSON.stringify({
        event: 'chickpea.managed_connection.invalid_authorization_attempt_recovered',
        adapterId: recovered.adapterId,
        actorMembershipId: membership.id,
        deletedRemoteAccounts: recovered.deletedRemoteAccounts,
      }));
      return c.json({
        recovered: true,
        deletedRemoteAccounts: recovered.deletedRemoteAccounts,
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof ManagedConnectionProviderUnavailableError) return c.json({
        error: 'managed_provider_unavailable',
        message: `Restore the ${error.adapterId} provider credentials before recovery.`,
      }, 503);
      if (error instanceof ManagedAuthorizationError &&
          (error.code === 'in_progress' || error.code === 'recovery_required')) {
        return c.json({
          error: 'managed_authorization_recovery_required',
          message: 'The stored sign-in cannot be recovered automatically. Contact Chickpea support before retrying.',
        }, 409);
      }
      return internalError(c, error);
    }
  });

  app.on(['GET', 'PUT'], '/admin/api/agents/:id/funding', async (c) =>
    (await import('./agent-funding.ts')).agentFunding(c, principalByContext.get(c), store(c)));

  app.post('/admin/api/agents/:id/connections/managed/start', async (c) => {
    c.header('Cache-Control', 'no-store');
    const parsed = v.safeParse(managedAuthorizationStartSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    let startedAttempt: Awaited<ReturnType<typeof beginManagedAuthorization>> | undefined;
    let startedAuthorizationRef: string | undefined;
    let startedAuthorizationRecorded = false;
    let authorizationProviders: ManagedConnectionProviderRegistry | undefined;
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const agent = await store(c).getAgent(c.req.param('id'));
      requireAgentEdit(principal, agent);
      const organization = await identity(c).getOrganization();
      if (organization?.slackTeamId !== parsed.output.workspaceId) throw new AuthorizationError();
      // This helper calls ConnectionAccountService.getForManagement before
      // any Connect Link is created, so reconnect consent is manager-only.
      const replacement = 'connectionAccountId' in parsed.output
        ? await managedConnectionAccount(c, agent.id, parsed.output.connectionAccountId, false)
        : undefined;
      if (!('connectionAccountId' in parsed.output)) {
        requirePermission(
          principal,
          parsed.output.ownerKind === 'team'
            ? 'connection.create_team'
            : 'connection.create_personal',
        );
      }
      const replacementPolicy = replacement?.account.policy.kind === 'managed'
        ? replacement.account.policy
        : undefined;
      const toolkit = replacementPolicy?.toolkit ??
        ('toolkit' in parsed.output ? parsed.output.toolkit : undefined);
      const connector = toolkit ? managedCatalog.connector(toolkit) : undefined;
      const ownerKind = replacement?.account.ownerKind ??
        ('ownerKind' in parsed.output ? parsed.output.ownerKind : undefined);
      const principalRef = ownerKind
        ? managedPrincipalRef(principal, ownerKind, c.env as PlatformEnv | undefined)
        : undefined;
      if (!connector || !ownerKind) return invalidRequest(c);
      // Whether this deployment offers the connector at all is answered before
      // who may authorize it: a deployment without its Composio environment
      // names no principal and is reported as not configured.
      const capabilities = replacementPolicy
        ? [...replacementPolicy.allowedCapabilities]
        : managedCatalog.capabilities(
            connector.toolkit,
            'access' in parsed.output ? parsed.output.access : 'read',
          ).map(({ id }) => id);
      const providerContext = await resolvedManagedProviderContext(c);
      authorizationProviders = providerContext.providers;
      const provider = providerContext.providers.get('composio');
      const accessLane = replacement && replacementPolicy
        ? await connectionAccounts(c, providerContext.providers).signInAccessLane(replacement.account)
        : managedAccessLane(connector, capabilities);
      if (!provider?.authorize || managedProviderAvailability(provider, {
        toolkit: connector.toolkit,
        accessLane,
      }).status !== 'ready') return c.json({
        error: 'managed_provider_unavailable',
        message: `${connector.label} managed access is not configured for this deployment.`,
      }, 503);
      if (!principalRef) return invalidRequest(c);
      if (replacement && (
        replacement.account.workspaceId !== parsed.output.workspaceId ||
        replacement.account.lifecycle === 'revoked' ||
        !replacementPolicy ||
        replacementPolicy.adapterId.trim().toLowerCase() !== 'composio' ||
        replacementPolicy.principalRef !== principalRef
      )) {
        throw new AuthorizationError();
      }
      if (!replacement) {
        const [accounts, bindings] = await Promise.all([
          store(c).listConnectionAccounts(parsed.output.workspaceId),
          store(c).listAgentConnectionBindings(agent.id),
        ]);
        const enabledAccountIds = new Set(
          bindings.filter((binding) => binding.enabled)
            .map((binding) => binding.connectionAccountId),
        );
        if (managedOwnerLaneAccount(accounts, enabledAccountIds, {
          ownerKind,
          membershipId: principal.membershipId,
          toolkit: connector.toolkit,
        })) {
          return c.json({
            error: 'managed_connection_lane_exists',
            message: `This Agent already has a ${ownerKind === 'team' ? 'team' : 'personal'} ${connector.label} connection. Use that connection's menu to sign in again or change what it shares, or disconnect it first.`,
          }, 409);
        }
        const signed = 'differentAccount' in parsed.output && parsed.output.differentAccount
          ? undefined
          : actorSignedOtherKind({
              connector,
              adapterId: 'composio',
              ownerKind,
              actorMembershipId: principal.membershipId,
              accounts,
            });
        if (signed) {
          return c.json({
            error: 'managed_sign_in_other_kind',
            message: signInOtherKindNotice(connector, signed.ownerKind),
          }, 409);
        }
      }
      const existingBrowserSecret = getCookie(c, MANAGED_AUTHORIZATION_BROWSER_COOKIE) ?? '';
      if (existingBrowserSecret) {
        let existingAttempt: ManagedAuthorizationAttempt | undefined;
        try {
          existingAttempt = await inspectManagedAuthorizationForCleanup({
            settings: settings(c),
            actorMembershipId: principal.membershipId,
            browserSecret: existingBrowserSecret,
          });
        } catch {
          // A malformed or foreign cookie cannot cancel another browser's attempt.
        }
        const existingRemoteRef = existingAttempt
          ? managedAuthorizationRemoteRef(existingAttempt)
          : undefined;
        if (existingAttempt) {
          assertManagedAttemptPrincipal(existingAttempt, principal, c.env as PlatformEnv | undefined);
          requirePermission(
            principal,
            existingAttempt.ownerKind === 'team'
              ? 'connection.create_team'
              : 'connection.create_personal',
          );
        }
        if (existingAttempt && existingRemoteRef) {
          const alreadyImported = await connectionAccounts(c).hasManagedRemoteRef({
            adapterId: existingAttempt.adapterId,
            accountRef: existingRemoteRef,
          });
          if (!alreadyImported) {
            const cleanupProvider = providerContext.providers.get(existingAttempt.adapterId);
            if (!cleanupProvider) throw new Error('managed provider is unavailable');
            await cleanupProvider.revoke({
              policy: {
                kind: 'managed',
                adapterId: existingAttempt.adapterId,
                toolkit: existingAttempt.toolkit,
                principalRef: existingAttempt.principalRef,
                accountRef: existingRemoteRef,
                allowedCapabilities: [...existingAttempt.allowedCapabilities],
              },
            });
          }
        }
        if (existingAttempt) {
          // Returning from or closing consent leaves a browser-bound attempt.
          // A pending Connect Link already owns a revocable account reference;
          // discard either attempt state only after that exact remote grant is
          // imported or successfully revoked above. Cleanup failures block a
          // new flow so the remote grant cannot be orphaned.
          await abandonManagedAuthorizationForRestart({
            settings: settings(c),
            actorMembershipId: principal.membershipId,
            browserSecret: existingBrowserSecret,
          });
        }
      }
      let staleAttempt: ManagedAuthorizationAttempt | undefined;
      try {
        staleAttempt = await inspectStaleManagedAuthorization({
          settings: settings(c),
          actorMembershipId: principal.membershipId,
        });
      } catch (error) {
        // Let beginManagedAuthorization preserve malformed state, emit its
        // bounded reconciliation event, and return the normal in-progress 409.
        if (!(error instanceof ManagedAuthorizationError && error.code === 'invalid')) throw error;
      }
      const staleRemoteRef = staleAttempt
        ? managedAuthorizationRemoteRef(staleAttempt)
        : undefined;
      if (staleAttempt) {
        assertManagedAttemptPrincipal(staleAttempt, principal, c.env as PlatformEnv | undefined);
        requirePermission(
          principal,
          staleAttempt.ownerKind === 'team'
            ? 'connection.create_team'
            : 'connection.create_personal',
        );
      }
      if (staleAttempt && staleRemoteRef) {
        const alreadyImported = await connectionAccounts(c).hasManagedRemoteRef({
          adapterId: staleAttempt.adapterId,
          accountRef: staleRemoteRef,
        });
        if (!alreadyImported) {
          const cleanupProvider = providerContext.providers.get(staleAttempt.adapterId);
          if (!cleanupProvider) throw new Error('managed provider is unavailable');
          await cleanupProvider.revoke({
            policy: {
              kind: 'managed',
              adapterId: staleAttempt.adapterId,
              toolkit: staleAttempt.toolkit,
              principalRef: staleAttempt.principalRef,
              accountRef: staleRemoteRef,
              allowedCapabilities: [...staleAttempt.allowedCapabilities],
            },
          });
        }
        // The compare-and-set delete happens only after the remote grant is
        // either known to Chickpea or successfully revoked. A failed cleanup
        // leaves the durable handle available for the next authenticated try.
        await abandonStaleManagedAuthorization({
          settings: settings(c),
          actorMembershipId: principal.membershipId,
        });
      }
      startedAttempt = await beginManagedAuthorization({
        settings: settings(c),
        input: {
          workspaceId: parsed.output.workspaceId,
          agentId: agent.id,
          actorMembershipId: principal.membershipId,
          ownerKind,
          providerId: replacement?.account.providerId ?? connector.providerId,
          adapterId: 'composio',
          toolkit: connector.toolkit,
          label: replacement?.account.label ??
            `${connector.label} · ${ownerKind === 'team' ? 'Team' : 'Personal'}`,
          principalRef,
          allowedCapabilities: capabilities,
          ...(replacement
            ? { connectionAccountId: replacement.account.id }
            : { bindingCapabilities: [...capabilities] }),
          accessLane,
          providerGeneration: providerContext.generation,
          providerLineage: providerContext.lineage,
        },
      });
      const authorization = await provider.authorize({
        principalRef,
        toolkit: connector.toolkit,
        allowedCapabilities: capabilities,
        accessLane,
        returnUrl: `${strictRequestOrigin(c)}${MANAGED_SIGN_IN_RETURN_PATH}`,
      });
      startedAuthorizationRef = authorization.authorizationRef;
      await recordManagedAuthorizationRequest({
        settings: settings(c),
        actorMembershipId: principal.membershipId,
        browserSecret: startedAttempt.browserSecret,
        authorizationRef: authorization.authorizationRef,
      });
      startedAuthorizationRecorded = true;
      setCookie(c, MANAGED_AUTHORIZATION_BROWSER_COOKIE, startedAttempt.browserSecret, {
        path: '/admin',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        maxAge: 30 * 60,
      });
      return c.json({
        authorizationUrl: authorization.authorizationUrl.toString(),
        pollUrl: `/admin/api/agents/${encodeURIComponent(agent.id)}/connections/managed/poll`,
      });
    } catch (error) {
      if (error instanceof ManagedAuthorizationAllocatedError) {
        startedAuthorizationRef = error.authorizationRef;
      }
      if (startedAttempt) {
        let remoteCleanupComplete = true;
        if (startedAuthorizationRef && !startedAuthorizationRecorded) {
          try {
            await recordManagedAuthorizationRequest({
              settings: settings(c),
              actorMembershipId: startedAttempt.attempt.actorMembershipId,
              browserSecret: startedAttempt.browserSecret,
              authorizationRef: startedAuthorizationRef,
            });
            startedAuthorizationRecorded = true;
          } catch {
            console.error(JSON.stringify({
              event: 'chickpea.managed_connection.authorization_start_reference_persist_failed',
              adapterId: startedAttempt.attempt.adapterId,
            }));
          }
        }
        if (startedAuthorizationRef) {
          try {
            const cleanupProvider = (authorizationProviders ?? managedProviders(c))
              .get(startedAttempt.attempt.adapterId);
            if (!cleanupProvider) throw new Error('managed provider is unavailable');
            await cleanupProvider.revoke({
              policy: {
                kind: 'managed',
                adapterId: startedAttempt.attempt.adapterId,
                toolkit: startedAttempt.attempt.toolkit,
                principalRef: startedAttempt.attempt.principalRef,
                accountRef: startedAuthorizationRef,
                allowedCapabilities: [...startedAttempt.attempt.allowedCapabilities],
              },
            });
          } catch {
            remoteCleanupComplete = false;
            console.error(JSON.stringify({
              event: 'chickpea.managed_connection.authorization_start_remote_cleanup_failed',
              adapterId: startedAttempt.attempt.adapterId,
            }));
          }
        }
        try {
          if (remoteCleanupComplete) {
            await abandonManagedAuthorization({
              settings: settings(c),
              actorMembershipId: startedAttempt.attempt.actorMembershipId,
              browserSecret: startedAttempt.browserSecret,
            });
          }
        } catch {
          console.error(JSON.stringify({
            event: 'chickpea.managed_connection.authorization_start_cleanup_failed',
            adapterId: startedAttempt.attempt.adapterId,
          }));
        }
      }
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ManagedAuthorizationError && error.code === 'recovery_required') {
        return c.json({
          error: 'managed_authorization_recovery_required',
          message: 'An earlier sign-in needs administrator cleanup before another connection can start. Contact your Chickpea workspace owner.',
        }, 409);
      }
      if (error instanceof ManagedAuthorizationError && error.code === 'in_progress') {
        return c.json({
          error: 'managed_authorization_in_progress',
          message: 'A sign-in is already in progress in another browser. Finish that sign-in before starting another.',
        }, 409);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:id/connections/managed/poll', async (c) => {
    c.header('Cache-Control', 'no-store');
    const body = await readJson(c.req);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0) {
      return invalidRequest(c);
    }
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const agent = await store(c).getAgent(c.req.param('id'));
      requireAgentEdit(principal, agent);
      const browserSecret = getCookie(c, MANAGED_AUTHORIZATION_BROWSER_COOKIE) ?? '';
      const poll = (async () => {
          let cleanupAttempt: ManagedAuthorizationAttempt | undefined;
          let cleanupService: ConnectionAccountService | undefined;
          let cleanupProvider: ManagedConnectionProvider | undefined;
          let remoteAccountObserved = false;
          try {
            let attempt = await inspectManagedAuthorization({
              settings: settings(c),
              actorMembershipId: principal.membershipId,
              browserSecret,
            });
            cleanupAttempt = attempt;
            const organization = await identity(c).getOrganization();
            if (organization?.slackTeamId !== attempt.workspaceId) throw new AuthorizationError();
            assertManagedAttemptPrincipal(attempt, principal, c.env as PlatformEnv | undefined);
            if (attempt.agentId !== agent.id || !attempt.authorizationRef) {
              throw new ManagedAuthorizationError('invalid');
            }
            if (attempt.connectionAccountId) {
              const binding = await store(c).getAgentConnectionBindingForAccount(
                attempt.connectionAccountId,
              );
              if (binding?.agentId !== agent.id) throw new AuthorizationError();
            }
          try {
            requirePermission(
              principal,
              attempt.ownerKind === 'team'
                ? 'connection.create_team'
                : 'connection.create_personal',
            );
          } catch (error) {
            if (!(error instanceof AuthorizationError)) throw error;
            const providerContext = await resolvedManagedProviderContext(c);
            await discardManagedAuthorizationAfterAuthorityLoss({
              config: store(c),
              settings: settings(c),
              catalog: managedCatalog,
              providerContext,
            }, {
              principal,
              browserSecret,
              attempt,
            });
            throw error;
          }
          const providerContext = await resolvedManagedProviderContext(c);
          assertManagedAuthorizationProvider(attempt, {
            generation: providerContext.generation,
            lineage: providerContext.lineage,
          });
          const provider = providerContext.providers.get(attempt.adapterId);
          if (!provider?.pollAuthorization) {
            throw new ManagedConnectionProviderUnavailableError(attempt.adapterId);
          }
          cleanupProvider = provider;
          const result = await provider.pollAuthorization({
            authorizationRef: attempt.authorizationRef,
            principalRef: attempt.principalRef,
            toolkit: attempt.toolkit,
          });
          if (result.status === 'pending') return { status: 'pending' as const };
          if (result.status === 'terminal') {
            const service = connectionAccounts(c, providerContext.providers);
            const remoteRef = managedAuthorizationRemoteRef(attempt);
            if (remoteRef && !await service.hasManagedRemoteRef({
              adapterId: attempt.adapterId,
              accountRef: remoteRef,
            })) {
              if (provider.cleanupRemoteAccount) {
                await provider.cleanupRemoteAccount({ accountRef: remoteRef });
              } else {
                await provider.revoke({
                  policy: {
                    kind: 'managed',
                    adapterId: attempt.adapterId,
                    toolkit: attempt.toolkit,
                    principalRef: attempt.principalRef,
                    accountRef: remoteRef,
                    allowedCapabilities: [...attempt.allowedCapabilities],
                  },
                });
              }
            }
            await abandonManagedAuthorization({
              settings: settings(c),
              actorMembershipId: principal.membershipId,
              browserSecret,
            });
            return { status: 'terminal' as const, reason: result.reason };
          }
          remoteAccountObserved = true;
          attempt = await recordManagedAuthorizationAccount({
            settings: settings(c),
            actorMembershipId: principal.membershipId,
            browserSecret,
            accountRef: result.accountRef,
            toolkit: result.toolkit,
          });
          cleanupAttempt = attempt;
          assertManagedAuthorizationProvider(attempt, {
            generation: providerContext.generation,
            lineage: providerContext.lineage,
          });
          const service = connectionAccounts(c, providerContext.providers);
          cleanupService = service;
          if (!attempt.connectionAccountId) {
            await service.assertManagedLaneAvailable({
              principal,
              agentId: agent.id,
              ownerKind: attempt.ownerKind,
              adapterId: attempt.adapterId,
              toolkit: attempt.toolkit,
            });
          }
          const imported = await service.findManagedByRemoteRef({
            principal,
            workspaceId: attempt.workspaceId,
            adapterId: attempt.adapterId,
            accountRef: attempt.accountRef!,
            oauthAttemptId: managedAuthorizationAttemptId(attempt),
          });
          let account: ConnectionAccount;
          if (attempt.connectionAccountId) {
            const current = await service.getForManagement(principal, attempt.connectionAccountId);
            if (current.policy.kind !== 'managed') throw new ManagedAuthorizationError('invalid');
            account = await service.replaceManagedAuthorization({
              principal,
              agentId: agent.id,
              connectionAccountId: current.id,
              expectedRevision: current.revision,
              adapterId: attempt.adapterId,
              toolkit: attempt.toolkit,
              principalRef: attempt.principalRef,
              expectedAllowedCapabilities: attempt.allowedCapabilities,
              allowedCapabilities: attempt.allowedCapabilities,
              accountRef: attempt.accountRef!,
              issuedAccessLane: attemptAccessLane(attempt, managedCatalog),
              providerGeneration: providerContext.generation,
              providerLineage: providerContext.lineage,
            });
          } else if (imported) {
            const binding = await store(c).getAgentConnectionBindingForAccount(imported.id);
            if (
              imported.policy.kind !== 'managed' ||
              imported.policy.oauthAttemptId !== managedAuthorizationAttemptId(attempt) ||
              binding?.agentId !== agent.id
            ) {
              throw new ManagedConnectionConflictError(
                'Managed authorization returned an account that belongs to another setup',
              );
            }
            account = imported;
          } else {
            if (!attempt.bindingCapabilities) throw new ManagedAuthorizationError('invalid');
            const created = await service.createForAgent({
              principal,
              agentId: agent.id,
              workspaceId: attempt.workspaceId,
              ownerKind: attempt.ownerKind,
              providerId: attempt.providerId,
              label: attempt.label,
              policy: {
                kind: 'managed',
                adapterId: attempt.adapterId,
                toolkit: attempt.toolkit,
                principalRef: attempt.principalRef,
                accountRef: attempt.accountRef!,
                allowedCapabilities: [...attempt.allowedCapabilities],
                oauthAttemptId: managedAuthorizationAttemptId(attempt),
                providerGeneration: providerContext.generation,
                providerLineage: providerContext.lineage,
              },
              allowedCapabilities: [...attempt.bindingCapabilities],
              issuedAccessLane: attemptAccessLane(attempt, managedCatalog),
            });
            account = created.account;
          }
          try {
            await finalizeManagedAuthorization({
              settings: settings(c),
              actorMembershipId: principal.membershipId,
              browserSecret,
            });
          } catch {
            // The account and optional Agent binding are already durable. A
            // competing poll may have consumed the attempt, so report the
            // working connection instead of deleting valid authorization.
            console.warn(JSON.stringify({
              event: 'chickpea.managed_connection.finalization_deferred',
              adapterId: attempt.adapterId,
              toolkit: attempt.toolkit,
            }));
          }
          return { status: 'connected' as const, account: await service.view(account) };
          } catch (error) {
            if (error instanceof ManagedProviderRequestError &&
                error.metadata.definiteFailure !== true) {
              throw error;
            }
            if (!remoteAccountObserved) throw error;
            let cleanupComplete = true;
            let remoteIdentitySafe = false;
            const remoteRef = cleanupAttempt && managedAuthorizationRemoteRef(cleanupAttempt);
            if (!remoteIdentitySafe && cleanupComplete && remoteRef && cleanupService) {
              try {
                if (await cleanupService.hasManagedRemoteRef({
                  adapterId: cleanupAttempt!.adapterId,
                  accountRef: remoteRef,
                })) {
                  remoteIdentitySafe = true;
                } else if (cleanupProvider?.cleanupRemoteAccount) {
                  await cleanupProvider.cleanupRemoteAccount({ accountRef: remoteRef });
                  remoteIdentitySafe = true;
                } else {
                  cleanupComplete = false;
                }
              } catch {
                cleanupComplete = false;
              }
            }
            if (cleanupComplete && remoteIdentitySafe) {
              try {
                await abandonManagedAuthorizationForRestart({
                  settings: settings(c),
                  actorMembershipId: principal.membershipId,
                  browserSecret,
                });
              } catch {
                cleanupComplete = false;
              }
            }
            if (!cleanupComplete) {
              console.error(JSON.stringify({
                event: 'chickpea.managed_connection.poll_cleanup_failed',
                adapterId: cleanupAttempt?.adapterId ?? 'composio',
              }));
              throw error;
            }
            if (error instanceof ManagedProviderRequestError &&
                error.metadata.definiteFailure === true) {
              return { status: 'terminal' as const, reason: 'failed' as const };
            }
            if (error instanceof ManagedSignInMixError) {
              return { status: 'refused' as const, message: error.message };
            }
            if (error instanceof AuthorizationError || error instanceof UnknownAgentError ||
                error instanceof ManagedConnectionProviderUnavailableError ||
                error instanceof ManagedAuthorizationError) {
              throw error;
            }
            throw new ManagedAuthorizationError('invalid');
          }
        })();
      const result = await poll;
      if (result.status === 'pending') return c.json({ status: 'pending' }, 202);
      deleteCookie(c, MANAGED_AUTHORIZATION_BROWSER_COOKIE, { path: '/admin', secure: true });
      if (result.status === 'terminal') {
        return c.json({ error: 'managed_authorization_terminal', reason: result.reason }, 409);
      }
      if (result.status === 'refused') {
        return c.json({ error: 'managed_sign_in_mix_refused', message: result.message }, 409);
      }
      return c.json({ status: 'connected', account: result.account });
    } catch (error) {
      if (error instanceof AuthorizationError) {
        return c.json({
          error: 'forbidden',
          message: 'You no longer have permission to finish this sign-in.',
        }, 403);
      }
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ManagedAuthorizationError && error.code === 'stale_provider') {
        return c.json({
          error: 'managed_authorization_stale_provider',
          message: 'The connector configuration changed. Start this sign-in again.',
        }, 409);
      }
      if (error instanceof ManagedAuthorizationError) {
        deleteCookie(c, MANAGED_AUTHORIZATION_BROWSER_COOKIE, { path: '/admin', secure: true });
        return c.json({ error: 'managed_authorization_invalid' }, 409);
      }
      if (error instanceof ManagedConnectionProviderUnavailableError) {
        return c.json({
          error: 'managed_provider_unavailable',
          message: 'Managed sign-in is temporarily unavailable. Try again.',
        }, 503);
      }
      if (error instanceof ManagedProviderRequestError) {
        return c.json({
          error: 'managed_authorization_poll_unavailable',
          message: 'Managed sign-in could not be checked yet. Chickpea will keep trying.',
        }, 503);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:id/connections/managed/cancel', async (c) => {
    c.header('Cache-Control', 'no-store');
    const body = await readJson(c.req);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0) {
      return invalidRequest(c);
    }
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const agent = await store(c).getAgent(c.req.param('id'));
      requireAgentEdit(principal, agent);
      const browserSecret = getCookie(c, MANAGED_AUTHORIZATION_BROWSER_COOKIE) ?? '';
      const attempt = await inspectManagedAuthorization({
        settings: settings(c),
        actorMembershipId: principal.membershipId,
        browserSecret,
      });
      const organization = await identity(c).getOrganization();
      if (organization?.slackTeamId !== attempt.workspaceId) throw new AuthorizationError();
      assertManagedAttemptPrincipal(attempt, principal, c.env as PlatformEnv | undefined);
      if (attempt.agentId !== agent.id) throw new ManagedAuthorizationError('invalid');
      try {
        requirePermission(
          principal,
          attempt.ownerKind === 'team'
            ? 'connection.create_team'
            : 'connection.create_personal',
        );
      } catch (error) {
        if (!(error instanceof AuthorizationError)) throw error;
        const providerContext = await resolvedManagedProviderContext(c);
        await discardManagedAuthorizationAfterAuthorityLoss({
          config: store(c),
          settings: settings(c),
          catalog: managedCatalog,
          providerContext,
        }, {
          principal,
          browserSecret,
          attempt,
        });
        throw error;
      }
      const remoteRef = managedAuthorizationRemoteRef(attempt);
      if (remoteRef) {
        const service = await resolvedConnectionAccounts(c);
        const imported = await service.hasManagedRemoteRef({
          adapterId: attempt.adapterId,
          accountRef: remoteRef,
        });
        if (!imported) {
          const provider = (await resolvedManagedProviderContext(c)).providers.get(attempt.adapterId);
          if (!provider) throw new ManagedConnectionProviderUnavailableError(attempt.adapterId);
          await provider.revoke({
            policy: {
              kind: 'managed',
              adapterId: attempt.adapterId,
              toolkit: attempt.toolkit,
              principalRef: attempt.principalRef,
              accountRef: remoteRef,
              allowedCapabilities: [...attempt.allowedCapabilities],
            },
          });
        }
      }
      await abandonManagedAuthorization({
        settings: settings(c),
        actorMembershipId: principal.membershipId,
        browserSecret,
      });
      deleteCookie(c, MANAGED_AUTHORIZATION_BROWSER_COOKIE, { path: '/admin', secure: true });
      return c.json({ cancelled: true });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ManagedAuthorizationError) {
        return c.json({ error: 'managed_authorization_invalid' }, 409);
      }
      if (error instanceof ManagedConnectionProviderUnavailableError) {
        return c.json({ error: 'managed_provider_unavailable' }, 503);
      }
      return internalError(c, error);
    }
  });

  app.get(
    '/admin/api/agents/:agentId/connections/:connectionAccountId/managed/resources',
    async (c) => {
      c.header('Cache-Control', 'no-store');
      const workspaceId = c.req.query('workspaceId')?.trim() ?? '';
      const resourceKey = c.req.query('resourceKey')?.trim() ?? '';
      const cursor = c.req.query('cursor')?.trim();
      if (!/^[A-Z0-9_]{2,32}$/.test(workspaceId) ||
          !/^[a-z][A-Za-z0-9]{0,127}$/.test(resourceKey) ||
          cursor && cursor.length > 2_000) return invalidRequest(c);
      try {
        const principal = principalByContext.get(c);
        if (!principal) throw new AuthorizationError('principal_required');
        const agent = await store(c).getAgent(c.req.param('agentId'));
        requireAgentEdit(principal, agent);
        const organization = await identity(c).getOrganization();
        if (organization?.slackTeamId !== workspaceId) throw new AuthorizationError();
        const service = await resolvedConnectionAccounts(c);
        const account = await service.getForManagement(
          principal,
          c.req.param('connectionAccountId'),
        );
        if (account.workspaceId !== workspaceId) throw new AuthorizationError();
        return c.json(await service.listManagedResources({
          principal,
          agentId: agent.id,
          connectionAccountId: account.id,
          resourceKey,
          ...(cursor ? { cursor } : {}),
        }));
      } catch (error) {
        if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
        if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
        if (error instanceof ManagedResourceSelectionError) return c.json({
          error: error.code === 'unavailable'
            ? 'managed_resources_unavailable'
            : 'invalid_managed_resource',
          message: error.message,
        }, error.code === 'unavailable' ? 503 : 400);
        return internalError(c, error);
      }
    },
  );

  app.post(
    '/admin/api/agents/:agentId/connections/:connectionAccountId/managed/resources',
    async (c) => {
      c.header('Cache-Control', 'no-store');
      const parsed = v.safeParse(managedResourceSelectionSchema, await readJson(c.req));
      if (!parsed.success) return invalidRequest(c);
      try {
        const principal = principalByContext.get(c);
        if (!principal) throw new AuthorizationError('principal_required');
        const organization = await identity(c).getOrganization();
        if (organization?.slackTeamId !== parsed.output.workspaceId) {
          throw new AuthorizationError();
        }
        const service = await resolvedConnectionAccounts(c);
        const account = await service.getForManagement(
          principal,
          c.req.param('connectionAccountId'),
        );
        if (account.workspaceId !== parsed.output.workspaceId) throw new AuthorizationError();
        return c.json(await service.selectManagedResources({
          principal,
          agentId: c.req.param('agentId'),
          connectionAccountId: account.id,
          expectedRevision: parsed.output.expectedRevision,
          resourceConstraints: parsed.output.resourceConstraints,
        }));
      } catch (error) {
        if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
        if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
        if (error instanceof ManagedSignInGroupConflictError) return connectionChanged(c);
        if (error instanceof ManagedResourceSelectionError) {
          const status = error.code === 'stale' ? 409 : error.code === 'unavailable' ? 503 : 400;
          return c.json({
            error: error.code === 'stale'
              ? 'managed_resource_selection_stale'
              : error.code === 'unavailable'
              ? 'managed_resources_unavailable'
              : 'invalid_managed_resource',
            message: error.message,
          }, status);
        }
        return internalError(c, error);
      }
    },
  );

  app.get('/admin/api/agents/:id/connections/managed/reusable', async (c) => {
    c.header('Cache-Control', 'no-store');
    const workspaceId = c.req.query('workspaceId')?.trim() ?? '';
    const toolkit = c.req.query('toolkit')?.trim() ?? '';
    const ownerKind = c.req.query('ownerKind');
    const access = c.req.query('access');
    if (!/^[A-Z0-9_]{2,32}$/.test(workspaceId) || !/^[a-z0-9_-]{1,128}$/.test(toolkit) ||
        (ownerKind !== 'team' && ownerKind !== 'member') ||
        (access !== 'read' && access !== 'write')) return invalidRequest(c);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const agent = await store(c).getAgent(c.req.param('id'));
      requireAgentEdit(principal, agent);
      const organization = await identity(c).getOrganization();
      if (organization?.slackTeamId !== workspaceId) throw new AuthorizationError();
      const signIns = await (await resolvedConnectionAccounts(c)).listReusableSignIns({
        principal, agentId: agent.id, workspaceId, toolkit, ownerKind, access,
        signerName: memberDisplayName(c),
      });
      return c.json({
        signIns: await Promise.all(signIns.map(async (signIn) => {
          const alsoUsedBy = await otherAgentNames(c, principal, signIn.agentIds);
          return {
            sourceConnectionId: signIn.sourceConnectionId,
            label: signIn.signerName ?? '',
            signedByYou: signIn.signedByYou,
            pageCount: signIn.pages.length,
            pages: signIn.pages,
            complete: signIn.complete,
            ...(alsoUsedBy?.length ? { alsoUsedBy } : {}),
          };
        })),
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ManagedResourceSelectionError) {
        return c.json({ error: 'managed_resources_unavailable', message: error.message }, 503);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:id/connections/managed/reuse', async (c) => {
    c.header('Cache-Control', 'no-store');
    const parsed = v.safeParse(managedReuseSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const agent = await store(c).getAgent(c.req.param('id'));
      requireAgentEdit(principal, agent);
      const organization = await identity(c).getOrganization();
      if (organization?.slackTeamId !== parsed.output.workspaceId) throw new AuthorizationError();
      const service = await resolvedConnectionAccounts(c);
      const { account, binding } = await service.reuseSignIn({
        principal,
        agentId: agent.id,
        workspaceId: parsed.output.workspaceId,
        sourceConnectionId: parsed.output.sourceConnectionId,
        ownerKind: parsed.output.ownerKind,
        access: parsed.output.access,
        choice: parsed.output.choice,
      });
      return c.json({
        account: await service.view(account),
        binding: toAgentConnectionBindingView(binding),
      }, 201);
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ManagedSignInGroupConflictError) return connectionChanged(c);
      if (error instanceof ManagedConnectionConflictError) return connectionChanged(c, `${error.message}.`);
      if (error instanceof ManagedResourceSelectionError) {
        return c.json({
          error: error.code === 'unavailable' ? 'managed_resources_unavailable' : 'invalid_managed_resource',
          message: error.message,
        }, error.code === 'unavailable' ? 503 : 400);
      }
      if (error instanceof ManagedConnectionProviderUnavailableError || error instanceof ManagedProviderRequestError) {
        return c.json({
          error: 'managed_provider_unavailable',
          message: 'Chickpea could not check that sign-in with Notion. Try again.',
        }, 503);
      }
      return internalError(c, error);
    }
  });

  app.get('/admin/api/agents/:agentId/connections/:connectionAccountId/pages', async (c) => {
    c.header('Cache-Control', 'no-store');
    const workspaceId = c.req.query('workspaceId')?.trim() ?? '';
    if (!/^[A-Z0-9_]{2,32}$/.test(workspaceId)) return invalidRequest(c);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const organization = await identity(c).getOrganization();
      if (organization?.slackTeamId !== workspaceId) throw new AuthorizationError();
      const service = await resolvedConnectionAccounts(c);
      const account = await service.getForManagement(principal, c.req.param('connectionAccountId'));
      if (account.workspaceId !== workspaceId) throw new AuthorizationError();
      const pages = await service.agentPages({
        principal, agentId: c.req.param('agentId'), connectionAccountId: account.id,
      });
      const binding = await store(c).getAgentConnectionBindingForAccount(account.id);
      const summary = binding && (await service.pageSummaries(workspaceId, [binding])).get(account.id);
      return c.json({
        ...pages,
        ...(summary ? await pageSummaryView(c, principal, summary) : {}),
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ManagedResourceSelectionError) {
        return c.json({
          error: error.code === 'unavailable' ? 'managed_resources_unavailable' : 'invalid_managed_resource',
          message: error.message,
        }, error.code === 'unavailable' ? 503 : 400);
      }
      return internalError(c, error);
    }
  });

  app.put('/admin/api/agents/:agentId/connections/:connectionAccountId/pages', async (c) => {
    c.header('Cache-Control', 'no-store');
    const parsed = v.safeParse(agentPagesUpdateSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const organization = await identity(c).getOrganization();
      if (organization?.slackTeamId !== parsed.output.workspaceId) throw new AuthorizationError();
      const service = await resolvedConnectionAccounts(c);
      const account = await service.getForManagement(principal, c.req.param('connectionAccountId'));
      if (account.workspaceId !== parsed.output.workspaceId) throw new AuthorizationError();
      const updated = await service.setAgentPages({
        principal,
        agentId: c.req.param('agentId'),
        connectionAccountId: account.id,
        expectedRevision: parsed.output.expectedRevision,
        choice: parsed.output.choice,
      });
      return c.json({
        account: await service.view(updated.account),
        binding: toAgentConnectionBindingView(updated.binding),
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ManagedSignInGroupConflictError) return connectionChanged(c);
      if (error instanceof ManagedResourceSelectionError) {
        const status = error.code === 'stale' ? 409 : error.code === 'unavailable' ? 503 : 400;
        return c.json({
          error: error.code === 'stale'
            ? 'managed_resource_selection_stale'
            : error.code === 'unavailable' ? 'managed_resources_unavailable' : 'invalid_managed_resource',
          message: error.code === 'stale'
            ? 'This connection changed while you were editing it. Reload it and try again.'
            : error.message,
        }, status);
      }
      return internalError(c, error);
    }
  });

  const googleFilesResponse = async (
    c: Context,
    workspaceId: string,
    run: (
      service: ConnectionAccountService,
      input: { principal: AuthPrincipal; agentId: string; connectionAccountId: string },
    ) => Promise<unknown>,
  ) => {
    c.header('Cache-Control', 'no-store');
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const organization = await identity(c).getOrganization();
      if (organization?.slackTeamId !== workspaceId) throw new AuthorizationError();
      const service = await resolvedConnectionAccounts(c);
      const account = await service.getForManagement(principal, c.req.param('connectionAccountId') ?? '');
      if (account.workspaceId !== workspaceId) throw new AuthorizationError();
      return c.json(await run(service, {
        principal, agentId: c.req.param('agentId') ?? '', connectionAccountId: account.id,
      }));
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof GoogleFileSaveError) {
        return c.json({
          error: error.code === 'full' ? 'google_file_limit'
            : error.code === 'unavailable' ? 'google_file_unavailable' : 'invalid_google_file',
          message: error.message,
          ...(error.link ? { link: error.link } : {}),
        }, error.code === 'full' ? 409 : 400);
      }
      if (error instanceof ManagedResourceSelectionError) {
        const status = error.code === 'stale' ? 409 : error.code === 'unavailable' ? 503 : 400;
        return c.json({
          error: error.code === 'stale'
            ? 'managed_resource_selection_stale'
            : error.code === 'unavailable' ? 'managed_resources_unavailable' : 'invalid_managed_resource',
          message: error.code === 'stale'
            ? 'This connection changed while you were editing it. Reload it and try again.'
            : error.message,
        }, status);
      }
      return internalError(c, error);
    }
  };

  app.get('/admin/api/agents/:agentId/connections/:connectionAccountId/files', async (c) => {
    const workspaceId = c.req.query('workspaceId')?.trim() ?? '';
    if (!/^[A-Z0-9_]{2,32}$/.test(workspaceId)) return invalidRequest(c);
    return googleFilesResponse(c, workspaceId, (service, input) => service.agentFiles(input));
  });

  // A POST body keeps file names and pasted links out of request URLs and their logs.
  app.post('/admin/api/agents/:agentId/connections/:connectionAccountId/files/search', async (c) => {
    const parsed = v.safeParse(agentFilesSearchSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    return googleFilesResponse(c, parsed.output.workspaceId,
      (service, input) => service.searchAgentFiles({ ...input, query: parsed.output.query }));
  });

  app.put('/admin/api/agents/:agentId/connections/:connectionAccountId/files', async (c) => {
    const parsed = v.safeParse(agentFilesUpdateSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    return googleFilesResponse(c, parsed.output.workspaceId,
      (service, input) => service.setAgentFiles({ ...input, choice: parsed.output.choice }));
  });

  app.post('/admin/api/agents/:agentId/mcp/oauth/:connectionId/start', async (c) => {
    c.header('Cache-Control', 'no-store');
    const agentId = c.req.param('agentId');
    const connectionId = c.req.param('connectionId');
    if (!AGENT_ID_PATTERN.test(agentId) || !MCP_CONNECTION_ID_PATTERN.test(connectionId)) {
      return invalidRequest(c);
    }
    const parsed = v.safeParse(mcpOAuthStartSchema, await readJson(c.req));
    if (!parsed.success) {
      return invalidRequest(c);
    }
    let connection: McpConnectionConfig | undefined;
    try {
      connection = (await requireCurrentAgentEdit(c, agentId)).mcpServers.find(
        (server) => server.id === connectionId,
      );
    } catch (error) {
      return agentEditFailureResponse(c, error);
    }
    if (!connection) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (connection.authMode !== 'oauth') {
      return c.json({ error: 'oauth_not_enabled' }, 409);
    }
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const oauthScope = configuredMcpOAuthClientDescriptor(connection.url)
        ? resolveConfiguredMcpOAuthScope(
            connection.url,
            parsed.output.scope ?? connection.oauthScope,
          )
        : connection.oauthScope ?? parsed.output.scope;
      const result = await startMcpOAuth(
        {
          ref: boundMcpCredentialRef(agentId, connection),
          serverUrl: connection.url,
          callbackUrl: await mcpCallbackUrl(c, connection.url),
          ...(oauthScope ? { scope: oauthScope } : {}),
          authorizationAuthority: await oauthAuthorizationAuthority(
            c, principal, agentId, 'legacy_agent',
          ),
        },
        oauthDependencies(c),
      );
      return c.json({ authorizationUrl: result.authorizationUrl.href });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof ConfiguredMcpOAuthClientError && error.code === 'invalid_scope') return invalidRequest(c, error.message);
      if (error instanceof McpOAuthError && error.code === 'oauth_configuration_required') return c.json({ error: error.code, message: 'An administrator must configure the Meta App ID in Settings → Connectors before sign-in.' }, 409);
      if (error instanceof McpOAuthError && error.code === 'connection_missing') {
        return c.json({ error: 'not_found' }, 404);
      }
      console.error(
        '[chickpea] MCP OAuth start failed:',
        error instanceof McpOAuthError ? error.code : 'internal_error',
      );
      return c.json({ error: 'oauth_unavailable' }, 502);
    }
  });

  app.post('/admin/api/agents/:agentId/connections/:connectionAccountId/oauth/mcp/start', async (c) => {
    c.header('Cache-Control', 'no-store');
    const agentId = c.req.param('agentId');
    const connectionAccountId = c.req.param('connectionAccountId');
    if (!AGENT_ID_PATTERN.test(agentId) || !/^connection_[A-Za-z0-9_-]{1,180}$/.test(connectionAccountId)) {
      return invalidRequest(c);
    }
    const parsed = v.safeParse(connectionAccountOAuthStartSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const { principal, account } = await managedConnectionAccount(c, agentId, connectionAccountId);
      if (account.policy.kind !== 'mcp' || account.policy.authMode !== 'oauth') {
        return c.json({ error: 'oauth_not_enabled' }, 409);
      }
      const callbackUrl = await mcpCallbackUrl(c, account.policy.url);
      const ref = connectionAccountOAuthRef(account.id);
      const oauthScope = configuredMcpOAuthClientDescriptor(account.policy.url)
        ? resolveConfiguredMcpOAuthScope(
            account.policy.url,
            parsed.output.scope ?? account.policy.oauthScope,
          )
        : account.policy.oauthScope ?? parsed.output.scope;
      const pendingAccount = await replacePendingMcpOAuthConnection(
        store(c), principalByContext.get(c)!.membershipId, ref, account.policy.url, oauthScope,
      );
      const result = await startMcpOAuth(
        {
          ref,
          serverUrl: account.policy.url,
          callbackUrl,
          ...(pendingAccount.policy.kind === 'mcp' && pendingAccount.policy.oauthScope
            ? { scope: pendingAccount.policy.oauthScope }
            : {}),
          returnAgentId: agentId,
          accountRevision: pendingAccount.revision,
          oauthAttemptId: pendingAccount.policy.oauthAttemptId!,
          authorizationAuthority: await oauthAuthorizationAuthority(
            c, principal, agentId, account.ownerKind, account.workspaceId,
          ),
        },
        oauthDependencies(c),
      ).catch(async (error: unknown) => {
        // The server registers no client for Chickpea: the setup page takes the person's own OAuth app, then signs in.
        if (!(error instanceof McpOAuthError && error.code === 'oauth_client_required')) throw error;
        return { setupUrl: await connectionSetupUrl(c, principal, agentId, account.id) };
      });
      if ('setupUrl' in result) {
        return result.setupUrl
          ? c.json({ error: 'oauth_client_required', setupUrl: result.setupUrl }, 409)
          : c.json({ error: 'oauth_unavailable' }, 502);
      }
      return c.json({ authorizationUrl: result.authorizationUrl.href });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ConfiguredMcpOAuthClientError && error.code === 'invalid_scope') return invalidRequest(c, error.message);
      if (error instanceof McpOAuthError && error.code === 'oauth_configuration_required') return c.json({ error: error.code, message: 'An administrator must configure the Meta App ID in Settings → Connectors before sign-in.' }, 409);
      if (error instanceof McpOAuthError && error.code === 'connection_missing') {
        return c.json({ error: 'not_found' }, 404);
      }
      console.error(
        '[chickpea] Connection-account MCP OAuth start failed:',
        error instanceof McpOAuthError ? error.code : 'internal_error',
      );
      return c.json({ error: 'oauth_unavailable' }, 502);
    }
  });

  app.put('/admin/api/agents/:agentId/api-connections/oauth/:connectionId/client', async (c) => {
    c.header('Cache-Control', 'no-store');
    const agentId = c.req.param('agentId');
    const connectionId = c.req.param('connectionId');
    if (!AGENT_ID_PATTERN.test(agentId) || !MCP_CONNECTION_ID_PATTERN.test(connectionId)) {
      return invalidRequest(c);
    }
    const parsed = v.safeParse(agentApiOAuthClientSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    let agent: CustomAgentConfig;
    let connection: CustomAgentConfig['apiConnections'][number] | undefined;
    try {
      agent = await requireCurrentAgentEdit(c, agentId);
      if (!credentialWriteRevisionCurrent(agent, parsed.output.expectedRevision)) {
        return c.json({ error: 'agent_revision_conflict' }, 409);
      }
      connection = agent.apiConnections.find(
        (candidate) => candidate.id === connectionId,
      );
    } catch (error) {
      return agentEditFailureResponse(c, error);
    }
    if (
      !connection ||
      connection.authMode !== 'oauth' ||
      connection.oauthProvider !== parsed.output.provider ||
      !isValidApiOAuthConnectionPolicy(connection)
    ) {
      return c.json({ error: 'not_found' }, 404);
    }
    const ref = boundApiCredentialRef(agentId, connection);
    if (ref.credentialBinding !== parsed.output.expectedCredentialBinding) {
      return c.json({ error: 'connection_changed' }, 409);
    }
    const oauthKeys = apiOAuthSettingKeys(ref);
    try {
      await stageConnectorSettingCleanup(
        agentId, oauthKeys, c.env as PlatformEnv | undefined, settings(c),
      );
      await replacePendingApiOAuthConnection(store(c), principalByContext.get(c)!.membershipId, ref, parsed.output.provider);
      await replaceApiOAuthClient(ref, parsed.output, settings(c), { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
      if (!(await isCurrentApiOAuthConnection(store(c), ref, parsed.output.provider))) {
        await deleteApiOAuthSettings(ref, settings(c), { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
        await unstageConnectorSettingCleanup(
          agentId, oauthKeys, c.env as PlatformEnv | undefined, settings(c),
        );
        return c.json({ error: 'connection_changed' }, 409);
      }
      await unstageConnectorSettingCleanup(
        agentId, oauthKeys, c.env as PlatformEnv | undefined, settings(c),
      );
      return c.json({ source: 'stored' });
    } catch (error) {
      const retired = await connectionCredentialWasRetired(
        store(c), 'api', agentId, connectionId, ref.credentialRef,
      );
      if (retired === true) await deleteApiOAuthSettings(ref, settings(c), { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } }).catch(() => undefined);
      await unstageConnectorSettingCleanup(
        agentId, oauthKeys, c.env as PlatformEnv | undefined, settings(c),
      ).catch(() => undefined);
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:agentId/api-connections/oauth/:connectionId/start', async (c) => {
    c.header('Cache-Control', 'no-store');
    const agentId = c.req.param('agentId');
    const connectionId = c.req.param('connectionId');
    if (!AGENT_ID_PATTERN.test(agentId) || !MCP_CONNECTION_ID_PATTERN.test(connectionId)) {
      return invalidRequest(c);
    }
    const body = await readJson(c.req);
    if (!isRecord(body) || Object.keys(body).length > 0) return invalidRequest(c);
    let agent: CustomAgentConfig;
    let connection: CustomAgentConfig['apiConnections'][number] | undefined;
    try {
      agent = await requireCurrentAgentEdit(c, agentId);
      connection = agent.apiConnections.find(
        (candidate) => candidate.id === connectionId,
      );
    } catch (error) {
      return agentEditFailureResponse(c, error);
    }
    if (
      !connection ||
      connection.authMode !== 'oauth' ||
      connection.oauthProvider !== 'google' ||
      !connection.oauthScopes ||
      !isValidApiOAuthConnectionPolicy(connection)
    ) {
      return c.json({ error: 'oauth_not_enabled' }, 409);
    }
    const ref = boundApiCredentialRef(agentId, connection);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const pending = await replacePendingApiOAuthConnection(
        store(c), principalByContext.get(c)!.membershipId, ref, connection.oauthProvider,
      );
      if (pending.kind !== 'agent') {
        throw new ApiOAuthError('connection_missing', 'OAuth connection no longer exists');
      }
      const pendingAgent = pending.agent;
      const pendingConnection = pendingAgent.apiConnections.find(
        (candidate) => candidate.id === connectionId &&
          candidate.credentialRef === ref.credentialRef &&
          candidate.authMode === 'oauth' &&
          candidate.oauthProvider === connection.oauthProvider,
      );
      if (!pendingConnection) {
        throw new ApiOAuthError('connection_missing', 'OAuth connection no longer exists');
      }
      const result = await startApiOAuth(
        {
          ref,
          provider: connection.oauthProvider,
          callbackUrl: `${requestOrigin(c)}/oauth/api/callback`,
          scopes: pendingConnection.oauthScopes!,
          accountRevision: pendingAgent.revision,
          authorizationAuthority: await oauthAuthorizationAuthority(
            c, principal, agentId, 'legacy_agent',
          ),
        },
        apiOAuthDependencies(c),
      );
      return c.json({ authorizationUrl: result.authorizationUrl.href });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof ApiOAuthError && error.code === 'connection_missing') {
        return c.json({ error: 'not_found' }, 404);
      }
      if (error instanceof ApiOAuthError && error.code === 'client_missing') {
        return c.json({ error: 'oauth_client_missing' }, 409);
      }
      console.error(
        '[chickpea] API OAuth start failed:',
        error instanceof ApiOAuthError ? error.code : 'internal_error',
      );
      return c.json({ error: 'oauth_unavailable' }, 502);
    }
  });

  app.put('/admin/api/agents/:agentId/connections/:connectionAccountId/oauth/api/client', async (c) => {
    c.header('Cache-Control', 'no-store');
    const agentId = c.req.param('agentId');
    const connectionAccountId = c.req.param('connectionAccountId');
    if (!AGENT_ID_PATTERN.test(agentId) || !/^connection_[A-Za-z0-9_-]{1,180}$/.test(connectionAccountId)) {
      return invalidRequest(c);
    }
    const parsed = v.safeParse(apiOAuthClientSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const { account } = await managedConnectionAccount(c, agentId, connectionAccountId);
      if (!isApiOAuthAccount(account, parsed.output.provider)) {
        return c.json({ error: 'oauth_not_enabled' }, 409);
      }
      const ref = connectionAccountOAuthRef(account.id);
      await replacePendingApiOAuthConnection(store(c), principalByContext.get(c)!.membershipId, ref, parsed.output.provider);
      await replaceApiOAuthClient(ref, parsed.output, settings(c), { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
      if (!(await isCurrentApiOAuthConnection(store(c), ref, parsed.output.provider))) {
        await deleteApiOAuthSettings(ref, settings(c), { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
        return c.json({ error: 'connection_changed' }, 409);
      }
      return c.json({ source: 'stored' });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:agentId/connections/:connectionAccountId/oauth/api/start', async (c) => {
    c.header('Cache-Control', 'no-store');
    const agentId = c.req.param('agentId');
    const connectionAccountId = c.req.param('connectionAccountId');
    if (!AGENT_ID_PATTERN.test(agentId) || !/^connection_[A-Za-z0-9_-]{1,180}$/.test(connectionAccountId)) {
      return invalidRequest(c);
    }
    const parsed = v.safeParse(connectionAccountOAuthStartSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const { principal, account } = await managedConnectionAccount(c, agentId, connectionAccountId);
      // A custom API's own sign-in takes the person's OAuth app on the setup page, as an MCP app does (U7d).
      if (account.policy.kind === 'api' && isCustomSignIn(account.policy)) {
        const setupUrl = await connectionSetupUrl(c, principal, agentId, account.id, 'api');
        return setupUrl
          ? c.json({ error: 'oauth_client_required', setupUrl }, 409)
          : c.json({ error: 'oauth_unavailable' }, 502);
      }
      if (!isApiOAuthAccount(account, 'google') || account.policy.kind !== 'api') {
        return c.json({ error: 'oauth_not_enabled' }, 409);
      }
      if (parsed.output.continuation?.workspaceId !== undefined &&
          parsed.output.continuation.workspaceId !== account.workspaceId) {
        throw new AuthorizationError();
      }
      const ref = connectionAccountOAuthRef(account.id);
      const pending = await replacePendingApiOAuthConnection(store(c), principalByContext.get(c)!.membershipId, ref, 'google');
      if (pending.kind !== 'account') throw new ApiOAuthError(
        'connection_missing', 'Agent-owned OAuth connection is missing',
      );
      const pendingAccount = pending.account;
      const result = await startApiOAuth(
        {
          ref,
          provider: 'google',
          callbackUrl: `${requestOrigin(c)}/oauth/api/callback`,
          scopes: account.policy.oauthScopes!,
          returnAgentId: agentId,
          accountRevision: pendingAccount.revision,
          oauthAttemptId: pendingAccount.policy.oauthAttemptId!,
          authorizationAuthority: await oauthAuthorizationAuthority(
            c, principal, agentId, account.ownerKind, account.workspaceId,
          ),
        },
        apiOAuthDependencies(c),
      );
      let continuationId: string | undefined;
      if (parsed.output.continuation) {
        const issued = await createOAuthContinuation({
          settings: settings(c),
          workspaceId: account.workspaceId,
          actorMembershipId: principal.membershipId,
          agentId,
          channelId: parsed.output.continuation.channelId,
          threadTs: parsed.output.continuation.threadTs,
          taskId: parsed.output.continuation.taskId,
          providerId: account.providerId,
          accountId: account.id,
        });
        await linkOAuthProviderState({
          settings: settings(c),
          providerState: result.state,
          continuationState: issued.state,
        });
        continuationId = issued.continuation.id;
      }
      return c.json({
        authorizationUrl: result.authorizationUrl.href,
        ...(continuationId ? { continuationId } : {}),
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ApiOAuthError && error.code === 'client_missing') {
        return c.json({ error: 'oauth_client_missing' }, 409);
      }
      if (error instanceof ApiOAuthError && error.code === 'connection_missing') {
        return c.json({ error: 'not_found' }, 404);
      }
      return internalError(c, error);
    }
  });

  const adminFirstRun = async (c: Context, principal: AuthPrincipal): Promise<AdminFirstRun> => {
    const origin = connectOrigin(requestOrigin(c));
    let firstName: string | null = null;
    try {
      firstName = (await identity(c).getUser(principal.userId))?.displayName?.trim().split(/\s+/)[0] || null;
    } catch {
      // The welcome reads "Welcome" without a name.
    }
    return { firstName, prompt: origin ? firstAgentPrompt(origin) : null };
  };

  const adminPage = async (c: Context, onboarding?: AdminOnboardingPage): Promise<Response> => {
    const legacyTarget = legacyAgentAdminRedirect(c.req.url);
    if (legacyTarget) return c.redirect(legacyTarget, 302);
    // The shell pins the application script by content hash. Never let a
    // browser keep an older deployment's shell after the Worker has been updated.
    c.header('Cache-Control', 'no-store');
    const principal = principalByContext.get(c);
    const standalone = deploymentTenancy(c.env as PlatformEnv | undefined) !== 'installation';
    const workspaceAdminUi = Boolean(
      principal && permissionForRole(principal.role).has('admin.configure'),
    );
    return c.html(renderAdminPage({
      usageAdminUi: usageAdminUi(c),
      installationOwner: isOwnerSession(principal),
      agentSlackAppsOffered: agentSlackAppsHost() !== undefined && isOwnerSession(principal),
      browserSetupOffered: standalone,
      websiteLoginsOffered: standalone || hostedWebsiteLoginsOffered(),
      websiteLoginsRemoveOnly: !standalone && hostedBrowserConfigured() && !hostedWebsiteLoginsOffered(),
      selfHosted: standalone,
      billingOffered: !standalone && platformBilling() !== undefined,
      helpImprovePrivacyUrl: standalone ? undefined : runReview()?.privacyUrl,
      workspaceAdminUi,
      assetVersion: await adminUiAssetVersion(),
      onboarding,
      firstRun: principal && workspaceAdminUi && !principal.machine ? await adminFirstRun(c, principal) : undefined,
    }));
  };

  // Already set up: any saved provider key, plus any active, enabled Agent or
  // any Chickpea workspace with a default model. The key need not be for that
  // Agent's or default's provider.
  const installationSetUp = async (c: Context): Promise<boolean> => {
    const sources = await describeProviderKeySources(c.env as PlatformEnv | undefined, settings(c));
    if (PROVIDER_KEY_IDS.every((id) => sources[id] === 'missing')) return false;
    const configStore = store(c);
    const [installations, agents] = await Promise.all([
      configStore.listWorkspaceInstallations(),
      configStore.listUserAgents(),
    ]);
    if (agents.some((agent) => agent.lifecycle === 'active' && agent.enabled)) return true;
    const defaults = await Promise.all(installations
      .filter((installation) => installation.runtimeContract === 'chickpea-v1')
      .map((installation) => configStore.getWorkspaceModelDefault(installation.workspaceId)));
    return defaults.some((workspaceDefault) => Boolean(workspaceDefault?.modelId));
  };

  // Onboarding's Connect Slack step is standalone's own setup. Hosted, Slack
  // is connected at the host, and Admin's Slack status leads an Owner whose
  // connection ended back there.
  const hostedSlackConnected = async (c: Context): Promise<boolean> => {
    const slack = await onboardingSlackContext(c);
    return slack.connected && Boolean(slack.teamId);
  };

  // A hosted Owner signs up at the host, which then opens Admin: until the
  // guided onboarding their sign-up started is finished, opening Admin lands
  // the Owner in it, unless the installation is already set up or its Slack
  // connection ended. A link with a query opens what it asks for. Standalone
  // lands there from its own setup.
  const hostedOnboardingUnfinished = async (c: Context): Promise<boolean> => {
    const principal = principalByContext.get(c);
    if (deploymentTenancy(c.env as PlatformEnv | undefined) !== 'installation' ||
        !isOwnerSession(principal) || new URL(c.req.url).search) return false;
    const snapshot = await readOnboardingJourney(settings(c));
    if (snapshot?.journey.state !== 'active' || await installationSetUp(c)) return false;
    return hostedSlackConnected(c);
  };

  app.get('/admin', async (c) => {
    let unfinished = false;
    try {
      unfinished = await hostedOnboardingUnfinished(c);
    } catch {
      // Guidance only: Admin opens as usual when the journey cannot be read.
      console.warn('[chickpea] Hosted onboarding state unavailable');
    }
    if (!unfinished) return adminPage(c);
    c.header('Cache-Control', 'no-store');
    return c.redirect('/admin/onboarding', 302);
  });

  // Hosted, an unfinished journey whose Slack connection ended would stop at
  // Connect Slack: onboarding opens Admin instead.
  app.get('/admin/onboarding', async (c) => {
    const principal = principalByContext.get(c);
    let initial: AdminOnboardingPage['initial'] = null;
    try {
      const snapshot = await readOnboardingJourney(settings(c));
      if (deploymentTenancy(c.env as PlatformEnv | undefined) === 'installation' &&
          snapshot?.journey.state === 'active' && !await hostedSlackConnected(c)) {
        c.header('Cache-Control', 'no-store');
        return c.redirect('/admin', 302);
      }
      if (snapshot && principal && permissionForRole(principal.role).has('admin.configure')) {
        initial = await onboardingView(c, snapshot);
      }
    } catch {
      console.warn('[chickpea] Onboarding state unavailable');
    }
    return adminPage(c, { initial });
  });

  app.post('/admin/logout', async (c) => {
    authResponseHeaders(c);
    const context = await betterAuthContext(c);
    if (!context) return c.redirect('/auth/slack/sign-in?destination=%2Fadmin', 303);
    const { createBetterAuthEnvironmentPublicHandler } = await import('../auth/better-auth-runtime.ts');
    const handler = createBetterAuthEnvironmentPublicHandler({
      environment: context.environment,
    });
    const response = await handler(betterAuthJsonRequest(
      c.req.raw,
      context.environment.baseURL,
      '/api/auth/sign-out',
      {},
    ));
    copyAuthResponseCookies(c, response.headers);
    clearBetterAuthCookies(c);
    return c.redirect('/auth/slack/sign-in?destination=%2Fadmin', 303);
  });

  app.route('/admin/api', createTeamAdminApi({
    store: identity,
    memberProfile: async (c, slackTeamId, slackUserId) => {
      try {
        return await (await agentSlackTransport(c, slackTeamId)).lookupMember(slackUserId);
      } catch {
        return undefined;
      }
    },
    betterAuthBackend: async (c) => (await betterAuthContext(c))?.environment.backend,
    rateLimiter: async (c) => {
      const context = await betterAuthContext(c);
      const secret = context?.environment.secret ?? options.authSecret;
      return secret ? authRateLimiter(c, secret) : undefined;
    },
    ...(sharedManagementEnabled
      ? { management: managementService }
      : {}),
  }));
  app.route('/admin/api', createConnectedAppsAdminApi(managementService));
  app.route('/admin/api', createRoutineAdminApi({
    store: routines,
    config: store,
    usage,
    work,
    contentAccess: routineContentAccess,
    ...(options.routineCapability ? { capability: options.routineCapability } : {}),
  }));
  // A recipe's setup that waits on an Agent: its creator reads it and starts its schedules.
  app.route('/admin/api', createAgentPendingSetupAdminApi({
    principal: (c) => principalByContext.get(c),
    dependencies: (c) => ({
      config: store(c),
      routines: routines(c),
      identity: identity(c),
      // The check a schedule's own run makes, read from Slack for this request: a real Channel of this
      // workspace that a bot of the Agent is in, and the person in it unless Admin's schedules policy
      // exempts them. A conversation Slack cannot confirm is never posted to.
      channelView: async ({ workspaceId, channelId, slackUserId, role, agent, starting }) => {
        try {
          return await scheduleChannelView({
            workspaceId,
            channelId,
            slackUserId,
            configuresWorkspace: permissionForRole(role).has('admin.configure'),
            botMustBeIn: starting,
            transport: await agentDmPlacementFacts(
              c.env as PlatformEnv | undefined, agent, await agentSlackTransport(c, workspaceId),
            ),
          });
        } catch {
          return 'unavailable';
        }
      },
      schedulingAvailable: () => (options.routineCapability?.(c) ?? resolveRoutineCapability({
        cloudflare: isCloudflareTarget(),
        nodeAvailable: nodeRoutineSchedulerAvailable(),
      })).available,
    }),
  }));
  const usageAgentNames = async (c: Context) => new Map([
    [CHICKPEA_AGENT_ID, 'Chickpea'],
    ...(await store(c).listUserAgents()).map((agent) => [agent.id, agent.name] as const),
  ]);
  const usagePersonNames = async (c: Context): Promise<ReadonlyMap<string, string> | null> => {
    // Who used what is an Owner's to see, as on the Plan page; never a token's.
    if (!isOwnerSession(principalByContext.get(c))) return null;
    const memberships = await identity(c).listMemberships();
    const users = await Promise.all(memberships.map((membership) => identity(c).getUser(membership.userId)));
    return new Map(memberships.flatMap((membership, index) => {
      const name = users[index]?.displayName;
      return name ? [[membership.id, name] as const] : [];
    }));
  };
  app.route('/admin/api', createUsageAdminApi({
    store: usage,
    work,
    agentNames: usageAgentNames,
    personNames: usagePersonNames,
    viewerMembershipId: (c) => {
      const principal = principalByContext.get(c);
      return principal && !principal.machine ? principal.membershipId : undefined;
    },
    channelLabels: async (c) => new Map((await store(c).listChannels()).flatMap((channel) =>
      channel.label ? [[channelLabelKey(channel.workspaceId, channel.channelId), channel.label]] : [])),
    routineMessage: async (c, routineRunId) => {
      const run = await routines(c).getRun(routineRunId);
      return run?.deliveryChannelId && run.deliveryMessageTs
        ? { channelId: run.deliveryChannelId, messageTs: run.deliveryMessageTs }
        : undefined;
    },
    slackPermalink: async (c, message) => {
      const credentialDependencies = slackCredentialResolutionDependencies(c);
      const slack = await resolveSlackInstallationExecutionContext(
        message.workspaceId,
        c.env as PlatformEnv | undefined,
        {
          config: store(c),
          ...(options.settings ? { settings: options.settings } : {}),
          ...(credentialDependencies ? { credentialDependencies } : {}),
        },
      );
      const result = await slack.client.chat.getPermalink({
        channel: message.channelId,
        message_ts: message.messageTs,
      });
      return result.permalink;
    },
  }));
  app.route('/admin/api', createRunReviewAdminApi({ identity }));
  // The Plan page's API loads with its first request, and stays loaded.
  let billingApi: Promise<Hono> | undefined;
  const billingRoutes = async (c: Context) => {
    billingApi ??= import('./billing-api.ts')
      .then(({ createBillingAdminApi }) => new Hono().route('/admin/api', createBillingAdminApi(billingOptions)))
      .catch((error: unknown) => {
        billingApi = undefined;
        throw error;
      });
    return (await billingApi).fetch(c.req.raw, c.env);
  };
  const billingOptions: Parameters<typeof import('./billing-api.ts').createBillingAdminApi>[0] = {
    agentNames: async (c) => new Map([
      [CHICKPEA_AGENT_ID, 'Chickpea'],
      ...(await store(c).listUserAgents()).map((agent) => [agent.id, agent.name] as const),
    ]),
    personNames: async (c) => {
      const memberships = await identity(c).listMemberships();
      const users = await Promise.all(memberships.map((membership) => identity(c).getUser(membership.userId)));
      return new Map(memberships.flatMap((membership, index) => {
        const name = users[index]?.displayName;
        return name ? [[membership.id, name] as const] : [];
      }));
    },
    ownKeyFacts: async (c) => {
      const configStore = store(c);
      const [sources, installation, agents] = await Promise.all([
        describeProviderKeySources(c.env as PlatformEnv | undefined, settings(c)),
        modelDefaultInstallation(configStore),
        configStore.listUserAgents(),
      ]);
      return {
        savedKeys: new Set(PROVIDER_KEY_IDS.filter((id) => sources[id] !== 'missing')),
        defaultModel: installation && (await configStore.getWorkspaceModelDefault(installation.workspaceId))?.modelId,
        agents: agents.filter((agent) => agent.lifecycle === 'active' && agent.enabled),
      };
    },
    choseChickpeaModels: async (c) => {
      const installation = await modelDefaultInstallation(store(c));
      if (installation) {
        await initializeChickpeaImageDefault(c, installation.workspaceId, requestPrincipal(c.req.raw)?.membershipId);
      }
    },
    actor: async (c) => {
      const membershipId = requestPrincipal(c.req.raw)?.membershipId ?? '';
      const [installation, bindings] = await Promise.all([modelDefaultInstallation(store(c)), identity(c).listExternalIdentities()]);
      const binding = bindings.find((candidate) =>
        candidate.membershipId === membershipId && (!installation || candidate.slackTeamId === installation.workspaceId));
      return { membershipId, slackUserId: binding?.slackUserId ?? null };
    },
  };
  app.all('/admin/api/billing', billingRoutes);
  app.all('/admin/api/billing/*', billingRoutes);
  app.route('/admin/api', createWorkAdminApi({
    store: work,
    usage,
    privateWork: async (c, workId) =>
      (await routines(c).getRoutineByWorkId(workId))?.destination.kind === 'direct_thread',
  }));

  app.get('/admin/api/runtime/drain', async (c) => {
    try {
      const status = await runtimeDrain(c.env as PlatformEnv | undefined);
      c.header('Cache-Control', 'no-store');
      return c.json(status);
    } catch {
      console.error('[chickpea] runtime drain state unavailable');
      return c.json({ error: 'runtime_drain_unavailable' }, 503);
    }
  });

  app.get('/admin/api/environment/status', async (c) => {
    const runtimeBinding = (c.env as { CHICKPEA_ENVIRONMENT_STATUS?: unknown } | undefined)
      ?.CHICKPEA_ENVIRONMENT_STATUS;
    try {
      if (!options.environmentStatus && runtimeBinding === undefined) {
        const identity = deployedEnvironmentIdentity(c.env);
        c.header('Cache-Control', 'no-store');
        return identity ? c.json(identity) : c.json({ error: 'environment_status_unavailable' }, 404);
      }
      if (typeof runtimeBinding === 'string' && runtimeBinding.length > 65_536) {
        throw new Error('INVALID_ENVIRONMENT_STATUS');
      }
      const raw = options.environmentStatus
        ? await options.environmentStatus()
        : typeof runtimeBinding === 'string'
          ? JSON.parse(runtimeBinding)
          : runtimeBinding;
      const status = projectAdminEnvironmentStatus(raw);
      c.header('Cache-Control', 'no-store');
      return c.json(status);
    } catch {
      console.error('[chickpea] environment status unavailable');
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'environment_status_unavailable' }, 503);
    }
  });

  app.get('/admin/api/runtime/agents/:id/creation-status', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = principalByContext.get(c);
    if (!principal || principal.machine || !['owner', 'admin'].includes(principal.role)) {
      return c.json({ error: 'forbidden' }, 403);
    }
    try {
      const agent = await store(c).getAgent(c.req.param('id'));
      if (!canEditAgent(principal, agent)) return c.json({ error: 'not_found' }, 404);
      const organization = await identity(c).getOrganization();
      if (organization?.id !== principal.organizationId || !organization.slackTeamId) {
        return c.json({ error: 'workspace_not_authorized' }, 403);
      }
      const result = await management(c).execute({
        kind: 'list_agent_creation_welcomes',
        agentId: agent.id,
        workspaceId: organization.slackTeamId,
        requesterMembershipId: principal.membershipId,
      });
      if (result.kind !== 'outbox_batch') throw new Error('Unexpected creation receipt response.');
      const presentations = slackState(c);
      const welcomes = await Promise.all(result.outbox.map(async (outbox) => {
        const receipt = outbox.receipt;
        const destination = outbox.destination;
        if (!('kind' in receipt) || receipt.kind !== 'agent_created_welcome' || receipt.agentId !== agent.id ||
            receipt.requesterMembershipId !== principal.membershipId || destination.kind !== 'thread' ||
            destination.workspaceId !== organization.slackTeamId) {
          throw new Error('Unexpected creation receipt scope.');
        }
        const presentation = receipt.presentationRunId
          ? await presentations.getRunPresentation?.(receipt.presentationRunId)
          : undefined;
        const correlated = presentation?.schemaVersion === 3 &&
          presentation.root.workspaceId === destination.workspaceId &&
          presentation.root.channelId === destination.channelId &&
          presentation.root.threadTs === destination.threadTs;
        // Closed projection: receipts can also contain setup links and private prose.
        return {
          outboxId: outbox.outboxId,
          status: outbox.status,
          channelId: destination.channelId,
          threadTs: destination.threadTs,
          publication: receipt.publication ? {
            status: receipt.publication.status,
            incomplete: receipt.publication.incomplete,
          } : null,
          deliveryRef: outbox.deliveryRef ?? null,
          activity: correlated ? {
            surface: presentation.activityProjection.surface,
            state: presentation.activityProjection.state,
            cleanup: presentation.cleanup.state,
            lifecycle: presentation.lifecyclePhase,
          } : null,
        };
      }));
      return c.json({ agentId: agent.id, welcomes });
    } catch (error) {
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      console.error('[chickpea] Agent creation status unavailable');
      return c.json({ error: 'agent_creation_status_unavailable' }, 503);
    }
  });

  app.get('/admin/api/runtime/agents/:id/proposal-status', async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = principalByContext.get(c);
    if (!principal || principal.machine || !['owner', 'admin'].includes(principal.role)) {
      return c.json({ error: 'forbidden' }, 403);
    }
    try {
      const agent = await store(c).getAgent(c.req.param('id'));
      if (!canEditAgent(principal, agent)) return c.json({ error: 'not_found' }, 404);
      const identities = identity(c);
      const organization = await identities.getOrganization();
      if (organization?.id !== principal.organizationId || !organization.slackTeamId) {
        return c.json({ error: 'workspace_not_authorized' }, 403);
      }
      const result = await management(c).execute({
        kind: 'list_agent_update_proposals', agentId: agent.id, workspaceId: organization.slackTeamId,
        organizationId: principal.organizationId, actorUserId: principal.userId,
        actorMembershipId: principal.membershipId,
      });
      if (result.kind !== 'change_set_proposals' || result.proposals.length > 2) {
        throw new Error('Unexpected proposal response.');
      }
      const user = await identities.getUser(principal.userId);
      const linked = user?.id === principal.userId && user.slackTeamId === organization.slackTeamId
        ? await identities.resolveSlackIdentity(organization.slackTeamId, user.slackUserId, organization.id)
        : undefined;
      const slackUserId = linked?.user.id === principal.userId &&
        linked.membership.id === principal.membershipId && linked.membership.organizationId === organization.id &&
        linked.membership.status === 'active' && linked.binding.slackTeamId === organization.slackTeamId &&
        linked.binding.slackUserId === user?.slackUserId ? linked.binding.slackUserId : null;
      const proposals = await Promise.all(result.proposals.map(async (proposal) => {
        const updates = proposal.operations.filter((operation) => operation.kind === 'update_agent')
          .filter((operation) => operation.agentId === agent.id);
        if (proposal.organizationId !== principal.organizationId || proposal.actorUserId !== principal.userId ||
            proposal.actorMembershipId !== principal.membershipId ||
            !proposal.originKey.startsWith(`slack:${organization.slackTeamId}:`) || updates.length === 0) {
          throw new Error('Unexpected proposal scope.');
        }
        // Never serialize the raw proposal: other operations may contain secrets.
        return {
          proposalId: proposal.proposalId, actorUserId: proposal.actorUserId,
          actorMembershipId: proposal.actorMembershipId, originKey: proposal.originKey,
          approvalScopeKey: proposal.approvalScopeKey, status: proposal.status, digest: proposal.digest,
          targetRevision: proposal.targetRevisions[`agent:${agent.id}`] ?? null,
          operationCount: proposal.operations.length, createdAt: proposal.createdAt, updatedAt: proposal.updatedAt,
          approval: await readProposalApprovalStatus(slackState(c), proposal, slackUserId),
          updates: updates.map((operation) => ({
            itemId: operation.itemId, kind: operation.kind, agentId: operation.agentId,
            expectedRevision: operation.expectedRevision,
            fields: Object.keys(operation.patch).sort(),
            instructions: operation.patch.instructions ?? null,
            description: operation.patch.description ?? null,
          })),
          result: proposal.result ? {
            status: proposal.result.status,
            outcomes: proposal.result.outcomes.filter((outcome) => updates.some((update) => update.itemId === outcome.itemId))
              .map((outcome) => ({ itemId: outcome.itemId, disposition: outcome.disposition,
                changed: (outcome.changed ?? []).filter((ref) => ref.kind === 'agent' && ref.id === agent.id)
                  .map((ref) => ({ kind: ref.kind, id: ref.id, revision: ref.revision ?? null })),
              })),
          } : null,
        };
      }));
      return c.json({ agentId: agent.id, requester: {
        userId: principal.userId, membershipId: principal.membershipId, slackUserId,
      }, proposals });
    } catch (error) {
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      console.error('[chickpea] Agent proposal status unavailable');
      return c.json({ error: 'agent_proposal_status_unavailable' }, 503);
    }
  });

  app.get('/admin/api/runtime/slack-presentations', async (c) => {
    const workspaceId = c.req.query('workspaceId')?.trim();
    if (!workspaceId || !/^[A-Za-z0-9_-]{1,200}$/.test(workspaceId)) {
      return invalidRequest(c);
    }
    try {
      const connected = await readStoredSlackTeamInfo(
        c.env as PlatformEnv | undefined,
        settings(c),
        slackCredentialResolutionDependencies(c),
      );
      if (!connected.teamId || connected.teamId !== workspaceId) {
        c.header('Cache-Control', 'no-store');
        return c.json({ error: 'workspace_not_authorized' }, 403);
      }
      const presentationStore = slackState(c);
      const summarize = presentationStore.summarizeRunPresentations;
      if (!summarize) throw new Error('Slack presentation summary is unavailable.');
      c.header('Cache-Control', 'no-store');
      return c.json(await summarize.call(presentationStore, workspaceId));
    } catch {
      console.error('[chickpea] Slack presentation summary unavailable');
      return c.json({ error: 'slack_presentation_summary_unavailable' }, 503);
    }
  });

  app.get('/admin/api/runtime/recovery-turns', async (c) => {
    const rawLimit = c.req.query('limit');
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        (rawLimit !== undefined && !/^\d+$/.test(rawLimit))) {
      return invalidRequest(c);
    }
    try {
      const recoveryStore = slackState(c);
      const list = recoveryStore.listTurnRecoveryRequired;
      if (!list) throw new Error('Turn recovery inventory is unavailable.');
      c.header('Cache-Control', 'no-store');
      return c.json({ turns: await list.call(recoveryStore, limit) });
    } catch {
      console.error('[chickpea] turn recovery inventory unavailable');
      return c.json({ error: 'turn_recovery_unavailable' }, 503);
    }
  });

  app.post('/admin/api/runtime/recovery-turns/:id/resolve', async (c) => {
    const id = c.req.param('id');
    const idempotencyKey = c.req.header('idempotency-key')?.trim();
    const origin = c.req.header('origin');
    const bearerAuthenticated = c.req.header('authorization') !== undefined;
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(id) ||
        !idempotencyKey || idempotencyKey.length > 200 ||
        !/^[A-Za-z0-9_.:-]+$/.test(idempotencyKey) ||
        (!bearerAuthenticated && origin !== requestOrigin(c))) {
      return invalidRequest(c);
    }
    const parsed = v.safeParse(turnRecoveryResolveSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const recoveryStore = slackState(c);
      const resolve = recoveryStore.resolveTurnRecoveryRequired;
      if (!resolve) throw new Error('Turn recovery resolution is unavailable.');
      const resolved = await resolve.call(recoveryStore, id);
      c.header('Cache-Control', 'no-store');
      return c.json({ id, resolved });
    } catch {
      console.error('[chickpea] turn recovery resolution unavailable');
      return c.json({ error: 'turn_recovery_unavailable' }, 503);
    }
  });

  // Settings → Coding agents renders exactly this table, and it is the same
  // one `/connect.md` serves publicly. Every authenticated principal may read
  // it — a member connecting their own coding agent needs the snippets too —
  // and the body carries only public origin-derived facts, no secrets.
  app.get('/admin/api/mcp-clients', (c) => {
    const origin = connectOrigin(requestOrigin(c));
    if (!origin) return c.notFound();
    c.header('Cache-Control', 'no-store');
    return c.json(mcpClientsPayload(origin));
  });

  app.get('/admin/api/agents', async (c) => {
    const platformEnv = c.env as PlatformEnv | undefined;
    const settingsStore = settings(c);
    const configStore = store(c);
    const [allAgents, grants, installations] = await Promise.all([
      configStore.listUserAgents(),
      configStore.listAgentChannelGrants(),
      configStore.listWorkspaceInstallations(),
    ]);
    const principal = principalByContext.get(c);
    const rawAgents = principal
      ? allAgents.filter((agent) => canEditAgent(principal, agent))
      : allAgents;
    const visibleAgentIds = new Set(rawAgents.map(({ id }) => id));
    const visibleMemberChannels = principal?.role === 'member'
      ? await memberVisibleAgentChannels(
          c,
          grants.filter(({ agentId }) => visibleAgentIds.has(agentId)),
        )
      : undefined;
    const agents = await Promise.all(
      rawAgents.map((agent) =>
        withApiConnectionSources(agent, platformEnv, settingsStore),
      ),
    );
    const roots = await Promise.all(
      agents.map((agent) => snapshots(c).listLiveRootsByAgent(agent.id)),
    );
    // Every Agent in a workspace resolves the same image-role row, so read it
    // once per workspace rather than once per Agent in the projection below.
    const listedWorkspaceIds = [...new Set(agents.flatMap((agent) => {
      const workspaceId = grants.find(({ agentId }) => agentId === agent.id)?.workspaceId ??
        installations[0]?.workspaceId;
      return workspaceId ? [workspaceId] : [];
    }))];
    const workspaceImageRoles = new Map(await Promise.all(
      listedWorkspaceIds.map(async (workspaceId) =>
        [workspaceId, await configStore.getWorkspaceModelRole(workspaceId, 'image')] as const),
    ));
    const avatarOrigin = agentAvatarOrigin(c);
    const models = agentModelsForRequest(c);
    return c.json({
      // The connected workspace, when unambiguous. Admin loads Agent
      // connections against it without first waiting for Slack status.
      workspaceId: installations.length === 1 ? installations[0]!.workspaceId : null,
      agents: await Promise.all(agents.map((agent, index) =>
        agentAdminProjection(agent, configStore, snapshots(c), avatarOrigin, models, {
          references: {
            agentId: agent.id,
            channelGrants: [...new Map(
              grants
                .filter(({ agentId }) => agentId === agent.id)
                .map(({ workspaceId, channelId }) => ({ workspaceId, channelId }))
                .map((reference) => [
                `${reference.workspaceId}\u0000${reference.channelId}`,
                reference,
              ]),
            ).values()],
          },
          grants: grants.filter(({ agentId }) => agentId === agent.id),
          installations,
          snapshotRoots: roots[index]!,
        }, {
          canEdit: principal ? canEditAgent(principal, agent) : true,
          canChangeUnplacedDmAccess: principal ? canChangeAgentUnplacedDmAccess(principal, agent) : true,
          ...(visibleMemberChannels ? { visibleMemberChannels } : {}),
        }, workspaceImageRoles)
      )),
    });
  });

  app.get('/admin/api/model-catalog', async (c) => {
    await loadModelCatalog(settings(c), c.env as PlatformEnv | undefined);
    return c.json(await safeModelCatalogStatus(settings(c), c.env as PlatformEnv | undefined));
  });

  app.post('/admin/api/model-catalog/refresh', async (c) => {
    const refresh = await refreshCatalog(c, true);
    return c.json({
      refresh,
      catalog: await safeModelCatalogStatus(settings(c), c.env as PlatformEnv | undefined),
    });
  });

  app.put('/admin/api/model-catalog/mode', async (c) => {
    const parsed = v.safeParse(modelCatalogModeSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const settingsStore = settings(c);
    await settingsStore.setSetting(MODEL_CATALOG_SETTING_KEYS.mode, parsed.output.mode);
    const refresh = parsed.output.mode === 'bundled'
      ? ({
          status: 'bundled',
          revision: activateBundledModelCatalog(c.env as PlatformEnv | undefined).revision,
        } satisfies ModelCatalogRefreshResult)
      : await refreshCatalog(c, true);
    return c.json({
      refresh,
      catalog: await safeModelCatalogStatus(settingsStore, c.env as PlatformEnv | undefined),
    });
  });

  // The profile picker's single source of provider groups + suggestions.
  // Reviewed catalog entries augment the API-key providers. OpenRouter and the keyless
  // Workers AI binding show ONLY the user's starred favorites (curated in the
  // Settings managers), so this route folds those favorites into their
  // suggestions — the per-provider search/favorites endpoints stay the editors.
  const chatPickerProviders = async (c: Context, funding?: ModelRequestFundingSource) => {
    await refreshCatalog(c, false);
    return chatModelPickerProviders({
      settings: settings(c),
      env: c.env as PlatformEnv | undefined,
      runtimeProviders: await modelProviders(c),
      ...(funding ? { funding } : {}),
    });
  };

  app.get('/admin/api/models', async (c) => c.json({ providers: await chatPickerProviders(c) }));

  app.get('/admin/api/model-efforts', async (c) => {
    const parsed = v.safeParse(modelSpecifier, c.req.query('model'));
    if (!parsed.success) return invalidRequest(c);
    const efforts = await resolveModelEfforts(parsed.output, {
      settings: settings(c),
      env: c.env as PlatformEnv | undefined,
    });
    return c.json({ model: parsed.output, efforts, standard: standardModelEffort(efforts) ?? null });
  });

  const chatModelReadiness = (c: Context, funding?: ModelRequestFundingSource) => resolveModelReadiness({
    settings: settings(c),
    env: c.env as PlatformEnv | undefined,
    runtimeProviders: modelProviders(c),
    ...(funding ? { funding } : {}),
  });

  app.get('/admin/api/models/readiness', async (c) => {
    const modelId = c.req.query('modelId') ?? '';
    if (modelId.indexOf('/') < 1) return invalidRequest(c);
    const answer = await (await chatModelReadiness(c))(modelId);
    return c.json({ modelId, ...(answer ?? { unavailable: null }) });
  });

  // The image role's picker source, kept separate from the chat model list so a
  // chat model can never reach an image field. Entries are the image catalog
  // narrowed to profiles whose own credential lane is ready, each flagged when it
  // costs less per image. `providers` lets Admin tell "no image
  // model chosen" apart from "no image provider connected".
  app.get('/admin/api/image-models', async (c) => {
    const models = await availableRoleModels(
      'image',
      settings(c),
      c.env as PlatformEnv | undefined,
    );
    return c.json({
      models: models.map((model) => ({
        ...model,
        lowerCost: LOWER_COST_IMAGE_MODEL_IDS.has(model.id),
      })),
      providers: IMAGE_ROLE_PROVIDER_IDS.map((id) => ({
        id,
        configured: models.some((model) => model.providerId === id),
      })),
    });
  });

  app.get('/admin/api/workspace-model-default', async (c) => {
    const configStore = store(c);
    const installation = await modelDefaultInstallation(configStore);
    if (!installation) {
      return c.json({ error: 'workspace_installation_required' }, 409);
    }
    await loadModelCatalog(settings(c), c.env as PlatformEnv | undefined);
    return c.json({
      workspaceDefault: await workspaceModelDefaultProjection({
        installation,
        configStore,
        settingsStore: settings(c),
        platformEnv: c.env as PlatformEnv | undefined,
        runtimeProviders: await modelProviders(c),
      }),
    });
  });

  app.put('/admin/api/workspace-model-default', async (c) => {
    const parsed = v.safeParse(workspaceModelDefaultSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const configStore = store(c);
    const installation = await modelDefaultInstallation(configStore);
    if (!installation) {
      return c.json({ error: 'workspace_installation_required' }, 409);
    }
    const principal = principalByContext.get(c);
    if (!principal || (principal.role !== 'owner' && principal.role !== 'admin')) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const effort = parsed.output.effort ?? undefined;
    const refusal = await workspaceModelChoiceRefusal({
      role: 'chat',
      modelId: parsed.output.modelId,
      effort,
      settings: settings(c),
      env: c.env as PlatformEnv | undefined,
      runtimeProviders: await modelProviders(c),
    });
    if (refusal) return modelChoiceRefused(c, refusal);
    try {
      await configStore.putWorkspaceModelDefault({
        workspaceId: installation.workspaceId,
        modelId: parsed.output.modelId,
        ...(effort ? { effort } : {}),
        provenance: 'admin_selected',
        lastChangedByMembershipId: principal.membershipId,
      }, parsed.output.expectedRevision);
      return c.json({
        workspaceDefault: await workspaceModelDefaultProjection({
          installation,
          configStore,
          settingsStore: settings(c),
          platformEnv: c.env as PlatformEnv | undefined,
          runtimeProviders: await modelProviders(c),
        }),
      });
    } catch (error) {
      if (error instanceof WorkspaceModelDefaultRevisionConflictError) {
        return c.json({
          error: 'workspace_model_default_revision_conflict',
          expectedRevision: error.expectedRevision,
          actualRevision: error.actualRevision,
          workspaceDefault: await workspaceModelDefaultProjection({
            installation,
            configStore,
            settingsStore: settings(c),
            platformEnv: c.env as PlatformEnv | undefined,
            runtimeProviders: await modelProviders(c),
          }),
        }, 409);
      }
      return internalError(c, error);
    }
  });

  app.get('/admin/api/workspace-model-roles/:role', async (c) => {
    const role = c.req.param('role');
    if (!isNonChatModelRole(role)) return c.json({ error: 'not_found' }, 404);
    const configStore = store(c);
    const installation = await modelDefaultInstallation(configStore);
    if (!installation) {
      return c.json({ error: 'workspace_installation_required' }, 409);
    }
    return c.json({
      workspaceModelRole: await workspaceModelRoleProjection({
        configStore,
        settingsStore: settings(c),
        ...(c.env ? { platformEnv: c.env as PlatformEnv } : {}),
        installation,
        role,
        runtimeProviders: await modelProviders(c),
      }),
    });
  });

  app.put('/admin/api/workspace-model-roles/:role', async (c) => {
    const role = c.req.param('role');
    if (!isNonChatModelRole(role)) return c.json({ error: 'not_found' }, 404);
    const parsed = v.safeParse(workspaceModelRoleSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const configStore = store(c);
    const installation = await modelDefaultInstallation(configStore);
    if (!installation) {
      return c.json({ error: 'workspace_installation_required' }, 409);
    }
    const principal = principalByContext.get(c);
    if (!principal || (principal.role !== 'owner' && principal.role !== 'admin')) {
      return c.json({ error: 'forbidden' }, 403);
    }
    // The choice check and the projection below read the same picker list, and
    // this write cannot change it: build it once for the whole request.
    const availableModels = await availableRoleModels(
      role,
      settings(c),
      c.env as PlatformEnv | undefined,
    );
    const effort = parsed.output.effort ?? undefined;
    const refusal = await workspaceModelChoiceRefusal({
      role,
      modelId: parsed.output.modelId,
      effort,
      settings: settings(c),
      env: c.env as PlatformEnv | undefined,
      runtimeProviders: await modelProviders(c),
      availableImageModels: availableModels,
    });
    if (refusal) return modelChoiceRefused(c, refusal);
    try {
      await configStore.putWorkspaceModelRole({
        workspaceId: installation.workspaceId,
        role,
        // Omitting the key is the store's clear; the row stays and its
        // revision still climbs, so the next write is guarded from here.
        ...(parsed.output.modelId === null ? {} : { modelId: parsed.output.modelId }),
        ...(effort ? { effort } : {}),
        lastChangedByMembershipId: principal.membershipId,
      }, parsed.output.expectedRevision);
      return c.json({
        workspaceModelRole: await workspaceModelRoleProjection({
          configStore,
          settingsStore: settings(c),
          ...(c.env ? { platformEnv: c.env as PlatformEnv } : {}),
          installation,
          role,
          availableModels,
          runtimeProviders: await modelProviders(c),
        }),
      });
    } catch (error) {
      if (error instanceof ModelRoleRevisionConflictError) {
        return c.json({
          error: 'model_role_revision_conflict',
          expectedRevision: error.expectedRevision,
          actualRevision: error.actualRevision,
          workspaceModelRole: await workspaceModelRoleProjection({
            configStore,
            settingsStore: settings(c),
            ...(c.env ? { platformEnv: c.env as PlatformEnv } : {}),
            installation,
            role,
            availableModels,
            runtimeProviders: await modelProviders(c),
          }),
        }, 409);
      }
      return internalError(c, error);
    }
  });

  app.get('/admin/api/chickpea-cutover/preflight', async (c) => {
    const principal = principalByContext.get(c);
    if (!principal || (principal.role !== 'owner' && principal.role !== 'admin')) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const configStore = store(c);
    const installation = await modelDefaultInstallation(configStore);
    if (!installation) return c.json({ error: 'workspace_installation_required' }, 409);
    await loadModelCatalog(settings(c), c.env as PlatformEnv | undefined);
    const [cutover, workspaceDefault] = await Promise.all([
      configStore.preflightChickpeaCutover(installation.workspaceId),
      workspaceModelDefaultProjection({
        installation,
        configStore,
        settingsStore: settings(c),
        platformEnv: c.env as PlatformEnv | undefined,
        runtimeProviders: await modelProviders(c),
      }),
    ]);
    return c.json({
      cutover: {
        ...cutover,
        defaultHealth: workspaceDefault.health,
        readyForActivation: cutover.blockers.length === 0 &&
          workspaceDefault.health.status === 'ready',
      },
    });
  });

  app.post('/admin/api/chickpea-cutover/prepare', async (c) => {
    const parsed = v.safeParse(chickpeaCutoverPrepareSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const principal = principalByContext.get(c);
    if (!principal || (principal.role !== 'owner' && principal.role !== 'admin')) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const configStore = store(c);
    const installation = await modelDefaultInstallation(configStore);
    if (!installation) return c.json({ error: 'workspace_installation_required' }, 409);
    const legacyEnvironmentModel = cutoverEnvironmentModel(c.env as PlatformEnv | undefined);
    const cutover = await configStore.prepareChickpeaCutover({
      workspaceId: installation.workspaceId,
      ...(legacyEnvironmentModel ? { legacyEnvironmentModel } : {}),
    });
    await loadModelCatalog(settings(c), c.env as PlatformEnv | undefined);
    const workspaceDefault = await workspaceModelDefaultProjection({
      installation,
      configStore,
      settingsStore: settings(c),
      platformEnv: c.env as PlatformEnv | undefined,
      runtimeProviders: await modelProviders(c),
    });
    return c.json({
      cutover: {
        ...cutover,
        defaultHealth: workspaceDefault.health,
        readyForActivation: cutover.blockers.length === 0 &&
          workspaceDefault.health.status === 'ready',
      },
    });
  });

  app.post('/admin/api/chickpea-cutover/activate', async (c) => {
    const parsed = v.safeParse(chickpeaCutoverActivateSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const principal = principalByContext.get(c);
    if (!principal || (principal.role !== 'owner' && principal.role !== 'admin')) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const configStore = store(c);
    const installation = await modelDefaultInstallation(configStore);
    if (!installation) return c.json({ error: 'workspace_installation_required' }, 409);
    await loadModelCatalog(settings(c), c.env as PlatformEnv | undefined);
    const [cutover, workspaceDefault] = await Promise.all([
      configStore.preflightChickpeaCutover(installation.workspaceId),
      workspaceModelDefaultProjection({
        installation,
        configStore,
        settingsStore: settings(c),
        platformEnv: c.env as PlatformEnv | undefined,
        runtimeProviders: await modelProviders(c),
      }),
    ]);
    if (cutover.blockers.length > 0 || workspaceDefault.health.status !== 'ready') {
      return c.json({
        error: 'chickpea_cutover_preflight_failed',
        blockers: cutover.blockers,
        defaultHealth: workspaceDefault.health,
      }, 409);
    }
    if (cutover.installationRevision !== parsed.output.expectedInstallationRevision) {
      return c.json({
        error: 'chickpea_cutover_revision_conflict',
        expectedRevision: parsed.output.expectedInstallationRevision,
        actualRevision: cutover.installationRevision,
      }, 409);
    }
    if (cutover.defaultRevision !== parsed.output.expectedDefaultRevision) {
      return c.json({
        error: 'workspace_model_default_revision_conflict',
        expectedRevision: parsed.output.expectedDefaultRevision,
        actualRevision: cutover.defaultRevision,
      }, 409);
    }
    try {
      return c.json({
        activation: await configStore.activateChickpeaCutover({
          workspaceId: installation.workspaceId,
          expectedInstallationRevision: parsed.output.expectedInstallationRevision,
          expectedDefaultRevision: parsed.output.expectedDefaultRevision,
          defaultReady: true,
        }),
      });
    } catch (error) {
      if (error instanceof WorkspaceModelDefaultRevisionConflictError) {
        return c.json({
          error: 'workspace_model_default_revision_conflict',
          expectedRevision: error.expectedRevision,
          actualRevision: error.actualRevision,
        }, 409);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/chickpea-cutover/rollback', async (c) => {
    const parsed = v.safeParse(chickpeaCutoverRollbackSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const principal = principalByContext.get(c);
    if (!principal || (principal.role !== 'owner' && principal.role !== 'admin')) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const configStore = store(c);
    const installation = await modelDefaultInstallation(configStore);
    if (!installation) return c.json({ error: 'workspace_installation_required' }, 409);
    if (installation.revision !== parsed.output.expectedInstallationRevision) {
      return c.json({
        error: 'chickpea_cutover_revision_conflict',
        expectedRevision: parsed.output.expectedInstallationRevision,
        actualRevision: installation.revision,
      }, 409);
    }
    try {
      return c.json({
        cutover: await configStore.rollbackChickpeaCutover({
          workspaceId: installation.workspaceId,
          expectedInstallationRevision: parsed.output.expectedInstallationRevision,
        }),
      });
    } catch (error) {
      return internalError(c, error);
    }
  });

  // An installation of a deployment serving many is offered only the providers
  // it brings its own key for; the deployment-funded and subscription lanes
  // do not exist for it. Each lane handler checks too, so a route registered
  // above this middleware cannot bypass the refusal.
  const deploymentLaneRefused = (c: Context) => deploymentServesManyInstallations(c.env as PlatformEnv | undefined);
  const unknownProvider = (c: Context) => c.json({ error: 'unknown_provider' }, 404);
  const deploymentLaneRoute = async (c: Context, next: Next) =>
    deploymentLaneRefused(c) ? unknownProvider(c) : next();
  for (const path of [
    '/admin/api/providers/workers-ai/*',
    '/admin/api/providers/openai/subscription',
    '/admin/api/providers/openai/subscription/*',
    '/admin/api/providers/openai/chatgpt-plan/*',
  ]) {
    app.use(path, deploymentLaneRoute);
  }

  for (const action of ['prepare', 'confirm', 'cancel'] as const) {
    app.post(`/admin/api/providers/openai/chatgpt-plan/${action}`, async (c) => {
      if (deploymentLaneRefused(c)) return unknownProvider(c);
      if (!isCloudflareTarget()) return c.notFound();
      const principal = principalByContext.get(c);
      if (!isOwnerSession(principal)) return c.json({ error: 'forbidden' }, 403);
      const d = planDependencies(c.env as PlatformEnv | undefined, settings(c));
      try {
        if (action === 'prepare') await preparePlanConnection(d, await readJson(c.req));
        else if (action === 'confirm') await confirmPlanConnection(d, (await readJson(c.req) as { challenge?: unknown } | undefined)?.challenge);
        else await cancelPlanConnection(d);
        return c.json({ status: await planStatus(d) });
      } catch (error) { return openAiSubscriptionRouteError(c, error instanceof OpenAiSubscriptionError ? error : new OpenAiSubscriptionError('provider_unavailable')); }
    });
  }

  app.get('/admin/api/providers', async (c) => {
    const platformEnv = c.env as PlatformEnv | undefined;
    const settingsStore = settings(c);
    if (deploymentServesManyInstallations(platformEnv)) {
      // Only this installation's own keys; no subscription or Workers AI lane.
      let sources: Awaited<ReturnType<typeof describeProviderKeySources>>;
      let activeAuthMethod: Awaited<ReturnType<typeof resolveOpenAiAuthMethod>>;
      try {
        [sources, activeAuthMethod] = await Promise.all([
          describeProviderKeySources(platformEnv, settingsStore),
          resolveOpenAiAuthMethod(settingsStore),
        ]);
      } catch (err) {
        return internalError(c, err);
      }
      const funding = await installationFunding(platformEnv);
      const served = funding === 'platform'
        ? new Set((await chatPickerProviders(c, funding)).filter(({ configured }) => configured).map(({ id }) => id))
        : new Set<string>();
      return c.json({
        providers: PROVIDER_KEY_IDS.map((id) => ({
          ...providerSummary(id, sources[id], platformEnv),
          ...(id === 'openai' ? { activeAuthMethod, subscriptionAvailable: false } : {}),
          ...(served.has(id) ? { platformFunded: true } : {}),
        })),
      });
    }
    const [sources, subscription, activeAuthMethod, workersAiEnabled] = await Promise.all([
      describeProviderKeySources(platformEnv, settingsStore),
      chatSubscriptionStatus(settingsStore, c.env as PlatformEnv | undefined),
      resolveOpenAiAuthMethod(settingsStore),
      getWorkersAiEnabled(settingsStore),
    ]);
    const subscriptionAvailable = true;
    return c.json({
      providers: [
        ...PROVIDER_KEY_IDS.map((id) => ({
          ...providerSummary(id, sources[id], platformEnv),
          ...(id === 'openai'
            ? { activeAuthMethod, subscription, subscriptionAvailable, subscriptionProtocol: isCloudflareTarget() ? 'chatgpt-plan' : 'codex' }
            : {}),
        })),
        {
          ...providerSummary('workers-ai', workersAiStatus(platformEnv), platformEnv),
          enabled: workersAiEnabled,
        },
      ],
    });
  });

  app.put('/admin/api/providers/workers-ai/enabled', async (c) => {
    if (deploymentLaneRefused(c)) return unknownProvider(c);
    const parsed = v.safeParse(workersAiEnabledSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    return c.json({
      provider: 'workers-ai',
      enabled: await putWorkersAiEnabled(parsed.output.enabled, settings(c)),
    });
  });

  app.get('/admin/api/providers/openai/subscription', async (c) => {
    if (deploymentLaneRefused(c)) return unknownProvider(c);
    return c.json({
      status: await chatSubscriptionStatus(settings(c), c.env as PlatformEnv | undefined),
      subscriptionAvailable: true,
    });
  });

  app.put('/admin/api/providers/openai/auth-method', async (c) => {
    const parsed = v.safeParse(openAiAuthMethodSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const method = parsed.output.method;
    const settingsStore = settings(c);
    if (method === 'subscription' && deploymentLaneRefused(c)) return unknownProvider(c);
    if (method === 'api_key') {
      const sources = await describeProviderKeySources(c.env as PlatformEnv | undefined, settingsStore);
      if (sources.openai === 'missing') {
        return c.json({
          error: 'openai_api_key_missing',
          message: 'Add an OpenAI API key before selecting it.',
        }, 409);
      }
    } else {
      const subscription = await chatSubscriptionStatus(settingsStore, c.env as PlatformEnv | undefined);
      if (!openAiSubscriptionIsReady(subscription)) {
        return c.json({
          error: 'openai_subscription_missing',
          message: 'Connect a ChatGPT subscription before selecting it.',
        }, 409);
      }
    }
    return c.json({
      activeAuthMethod: await saveOpenAiAuthMethod(settingsStore, method),
    });
  });

  app.post('/admin/api/providers/openai/subscription/start', async (c) => {
    if (deploymentLaneRefused(c)) return unknownProvider(c);
    const parsed = v.safeParse(openAiSubscriptionStartSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      requireOpenAiSubscriptionAvailable();
      return c.json(await startOpenAiSubscriptionAuthorization(openAiSubscriptionDependencies(c)));
    } catch (error) {
      return openAiSubscriptionRouteError(c, error);
    }
  });

  app.post('/admin/api/providers/openai/subscription/poll', async (c) => {
    if (deploymentLaneRefused(c)) return unknownProvider(c);
    const parsed = v.safeParse(openAiSubscriptionAttemptSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      requireOpenAiSubscriptionAvailable();
      const priorStatus = await chatSubscriptionStatus(settings(c), c.env as PlatformEnv | undefined);
      const firstConnection = priorStatus.state === 'authorizing' &&
        priorStatus.accountFingerprint === undefined && priorStatus.connectedAt === undefined;
      const result = await pollOpenAiSubscriptionAuthorization(
        parsed.output,
        openAiSubscriptionDependencies(c),
      );
      if (firstConnection && result.state === 'connected') {
        await initializeAuthenticatedWorkspaceImageDefault(
          c,
          OPENAI_SUBSCRIPTION_IMAGE_MODEL_ID,
        );
      }
      return c.json(result);
    } catch (error) {
      return openAiSubscriptionRouteError(c, error);
    }
  });

  app.post('/admin/api/providers/openai/subscription/confirm-account', async (c) => {
    if (deploymentLaneRefused(c)) return unknownProvider(c);
    const parsed = v.safeParse(openAiSubscriptionAttemptSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      requireOpenAiSubscriptionAvailable();
      const status = await confirmOpenAiSubscriptionAccountChange(
        parsed.output,
        openAiSubscriptionDependencies(c),
      );
      return c.json(status);
    } catch (error) {
      return openAiSubscriptionRouteError(c, error);
    }
  });

  app.post('/admin/api/providers/openai/subscription/cancel', async (c) => {
    if (deploymentLaneRefused(c)) return unknownProvider(c);
    const parsed = v.safeParse(openAiSubscriptionAttemptSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      return c.json(await cancelOpenAiSubscriptionAuthorization(
        parsed.output,
        openAiSubscriptionDependencies(c),
      ));
    } catch (error) {
      return openAiSubscriptionRouteError(c, error);
    }
  });

  app.delete('/admin/api/providers/openai/subscription', async (c) => {
    if (deploymentLaneRefused(c)) return unknownProvider(c);
    try {
      const settingsStore = settings(c);
      if (isCloudflareTarget()) {
        const d = planDependencies(c.env as PlatformEnv | undefined, settingsStore);
        await disconnectPlan(d);
        return c.json({ status: await planStatus(d) });
      }
      const status = await disconnectOpenAiSubscription(settingsStore, {
        ...(options.openAiSubscriptionNow ? { now: options.openAiSubscriptionNow } : {}),
      });
      return c.json({ status });
    } catch (error) {
      return openAiSubscriptionRouteError(c, error);
    }
  });

  const providerConnection = async (c: Context) =>
    (await import('./workspace-connection.ts')).providerConnection(c, principalByContext.get(c));
  app.on(['GET', 'PUT', 'DELETE'], '/admin/api/providers/:id/connection', providerConnection);
  app.put('/admin/api/providers/:id/connection/subscription', providerConnection);
  app.post('/admin/api/providers/:id/connection/device/:action', providerConnection);

  app.post('/admin/api/providers/:id/key', async (c) => {
    const id = c.req.param('id');
    if (!isProviderKeyId(id)) {
      return c.json({ error: 'unknown_provider' }, 404);
    }
    const apiKey = providerApiKeyFromBody(await readJson(c.req));
    if (!apiKey) {
      return invalidRequest(c);
    }

    const platformEnv = c.env as PlatformEnv | undefined;
    const settingsStore = settings(c);
    const source = (await describeProviderKeySources(platformEnv, settingsStore))[id];
    if (source === 'env') {
      return c.json({ error: 'provider_key_read_only', provider: id }, 409);
    }

    try {
      const models = await validateProviderApiKey(id, apiKey, { env: platformEnv });
      await saveProviderApiKey(id, apiKey, platformEnv, settingsStore, usage(c));
      if (id === 'openai' && source === 'missing') {
        await initializeAuthenticatedWorkspaceImageDefault(c, OPENAI_API_IMAGE_DEFAULT_MODEL_ID);
      }
      primeProviderModelCache(id, models, platformEnv);
      return c.json({
        ok: true,
        provider: providerSummary(id, 'stored', platformEnv),
        models,
      });
    } catch (err) {
      if (err instanceof ProviderKeyRejectedError) {
        return c.json(
          {
            error: 'provider_key_rejected',
            provider: err.provider,
            status: err.status,
            detail: err.detail,
          },
          422,
        );
      }
      if (err instanceof ProviderUnreachableError) {
        return c.json({ error: 'provider_unreachable', provider: err.provider }, 502);
      }
      if (err instanceof ProviderModelsUnavailableError) {
        return c.json({ error: err.code, provider: err.provider }, 502);
      }
      return internalError(c, err);
    }
  });

  app.delete('/admin/api/providers/:id/key', async (c) => {
    const id = c.req.param('id');
    if (!isProviderKeyId(id)) {
      return c.json({ error: 'unknown_provider' }, 404);
    }
    const platformEnv = c.env as PlatformEnv | undefined;
    const settingsStore = settings(c);
    if (sharedManagementEnabled) {
      const principal = principalByContext.get(c);
      if (!principal) return c.json({ error: 'forbidden' }, 403);
      const context = {
        userId: principal.userId,
        membershipId: principal.membershipId,
        organizationId: principal.organizationId,
        origin: { kind: 'admin' as const, sessionId: principal.correlationId },
      };
      const applied = await managementService(c).applyWorkspaceChanges({
        context,
        idempotencyKey: `admin:provider:remove:${principal.correlationId}:${id}`,
        operations: [{
          itemId: 'remove_provider',
          kind: 'remove_provider_credential',
          providerId: id,
        }],
      });
      if (applied.status === 'clarification_required') {
        return c.json({ error: 'provider_key_unavailable' }, 409);
      }
      const outcome = applied.outcomes[0];
      if (outcome?.disposition !== 'applied') {
        return c.json({ error: outcome?.code ?? 'provider_key_unavailable' }, 409);
      }
      const source = (await describeProviderKeySources(platformEnv, settingsStore))[id];
      const impact = await providerRemovalImpact(store(c), id);
      return c.json({
        ok: true,
        provider: providerSummary(id, source, platformEnv),
        ...impact,
      });
    }
    const resolved = await deleteProviderApiKey(
      id,
      platformEnv,
      settingsStore,
      usage(c),
    );
    const impact = await providerRemovalImpact(store(c), id);
    return c.json({
      ok: true,
      provider: providerSummary(id, resolved.source, platformEnv),
      ...impact,
    });
  });

  app.get('/admin/api/providers/:id/models', async (c) => {
    const id = c.req.param('id');
    if (!isAdminProviderId(id) || (id === 'workers-ai' && deploymentLaneRefused(c))) {
      return unknownProvider(c);
    }
    try {
      const platformEnv = c.env as PlatformEnv | undefined;
      const settingsStore = settings(c);
      const { catalogLane, creditsListServedModels } = id === 'workers-ai'
        ? { catalogLane: undefined, creditsListServedModels: false }
        : PROVIDER_MODEL_LISTS[id];
      const funding = creditsListServedModels ? await installationFunding(platformEnv) : undefined;
      if (funding === 'platform') {
        const served = (await chatPickerProviders(c, funding)).find((provider) => provider.id === id)?.suggestions ?? [];
        return c.json({ provider: id, models: served.map((model) => ({ id: model.slice(id.length + 1) })), cached: true });
      }
      if (id === 'openai' && !deploymentServesManyInstallations(platformEnv) &&
          await resolveOpenAiAuthMethod(settingsStore) === 'subscription') {
        if (isCloudflareTarget()) {
          const bundle = await resolvePlanSession(planDependencies(platformEnv, settingsStore));
          return c.json({ provider: id, models: bundle.models.map(model => ({ id: model.id, display_name: model.name })), cached: true });
        }
        await refreshCatalog(c, c.req.query('refresh') === '1');
        const snapshot = activeModelCatalogSnapshot(platformEnv);
        return c.json({
          provider: id,
          models: activeCatalogModels('openai_subscription', c.env as PlatformEnv | undefined).map((model) => ({ id: model.id })),
          cached: true,
          source: snapshot.source,
        });
      }
      if (catalogLane) {
        await refreshCatalog(c, c.req.query('refresh') === '1');
      }
      const result = await listProviderModels(id, {
        store: settingsStore,
        refresh: c.req.query('refresh') === '1',
        ...(platformEnv !== undefined ? { env: platformEnv } : {}),
      });
      const models = catalogLane
        ? result.models.flatMap((model) => {
            const specifier = `${id}/${model.id}`;
            if (resolveActiveCatalogRoute(specifier, catalogLane, platformEnv) === undefined) return [];
            const name = chatModelName(specifier, platformEnv) ?? model.display_name;
            return [name ? { ...model, display_name: name } : model];
          })
        : result.models;
      return c.json({ provider: id, models, cached: result.cached });
    } catch (err) {
      if (err instanceof OpenAiSubscriptionError) return openAiSubscriptionRouteError(c, err);
      if (err instanceof ProviderModelsUnavailableError) {
        return c.json({ error: err.code, provider: err.provider }, err.status as 409 | 502);
      }
      if (err instanceof ProviderUnreachableError) {
        return c.json({ error: 'provider_unreachable', provider: err.provider }, 502);
      }
      return internalError(c, err);
    }
  });

  app.get('/admin/api/providers/:id/favorites', async (c) => {
    const id = c.req.param('id');
    if (!isFavoriteProviderId(id) || (id === 'workers-ai' && deploymentLaneRefused(c))) {
      return unknownProvider(c);
    }
    return c.json({ provider: id, favorites: await getProviderFavorites(id, settings(c)) });
  });

  app.put('/admin/api/providers/:id/favorites', async (c) => {
    const id = c.req.param('id');
    if (!isFavoriteProviderId(id) || (id === 'workers-ai' && deploymentLaneRefused(c))) {
      return unknownProvider(c);
    }
    const favorites = providerFavoritesFromBody(await readJson(c.req));
    if (!favorites) {
      return invalidRequest(c);
    }
    return c.json({
      provider: id,
      favorites: await putProviderFavorites(id, favorites, settings(c)),
    });
  });

  app.get('/admin/api/sandbox/status', async (c) => {
    return c.json(await sandboxStatus(
      settings(c),
      store(c),
      c.env as PlatformEnv | undefined,
    ));
  });

  app.post('/admin/api/sandbox/install', async (c) => {
    if (!isCloudflareTarget()) {
      await recordSandboxAudit(c, 'sandbox.install.request', 'denied', 'target_unsupported');
      return c.json({ error: 'sandbox_unsupported' }, 409);
    }
    await settings(c).setSetting(SANDBOX_SETTING_KEYS.installRequested, 'true');
    await recordSandboxAudit(c, 'sandbox.install.request', 'success');
    return c.json(await sandboxStatus(
      settings(c),
      store(c),
      c.env as PlatformEnv | undefined,
    ));
  });

  app.delete('/admin/api/sandbox/install', async (c) => {
    await settings(c).applySettingsPatch({
      delete: [SANDBOX_SETTING_KEYS.installRequested, SANDBOX_SETTING_KEYS.enabled],
    });
    await recordSandboxAudit(c, 'sandbox.install.cancel', 'success');
    return c.json(await sandboxStatus(
      settings(c),
      store(c),
      c.env as PlatformEnv | undefined,
    ));
  });

  app.put('/admin/api/sandbox/status', async (c) => {
    const parsed = v.safeParse(sandboxSettingsSchema, await readJson(c.req));
    if (!parsed.success) {
      return invalidRequest(c);
    }
    const sandbox = parsed.output;
    if (sandbox.enabled && !isCloudflareTarget()) {
      await recordSandboxAudit(c, 'sandbox.runtime.enable', 'denied', 'target_unsupported');
      return c.json({ error: 'sandbox_unsupported' }, 409);
    }
    if (sandbox.enabled && (!sandboxBindingInstalled(c.env as PlatformEnv | undefined)
      || await probeSandboxContainer(c.env as PlatformEnv | undefined) === 'missing')) {
      await recordSandboxAudit(c, 'sandbox.runtime.enable', 'denied', 'binding_missing');
      return c.json({ error: 'sandbox_not_installed' }, 409);
    }
    if (sandbox.enabled && sandbox.readinessConfirmed !== true) {
      await recordSandboxAudit(c, 'sandbox.runtime.enable', 'denied', 'readiness_unconfirmed');
      return c.json({ error: 'sandbox_readiness_confirmation_required' }, 409);
    }
    await settings(c).applySettingsPatch({
      set: [
        { key: SANDBOX_SETTING_KEYS.enabled, value: String(sandbox.enabled) },
        {
          key: SANDBOX_SETTING_KEYS.allowedHosts,
          value: JSON.stringify([...new Set(sandbox.allowedHosts)]),
        },
        {
          key: SANDBOX_SETTING_KEYS.monthlySessionCap,
          value: String(sandbox.monthlySessionCap),
        },
      ],
    });
    await recordSandboxAudit(
      c,
      sandbox.enabled ? 'sandbox.runtime.enable' : 'sandbox.runtime.disable',
      'success',
    );
    return c.json(await sandboxStatus(
      settings(c),
      store(c),
      c.env as PlatformEnv | undefined,
    ));
  });

  app.patch('/admin/api/sandbox/status', async (c) => {
    const parsed = v.safeParse(sandboxAdvancedSettingsSchema, await readJson(c.req));
    if (!parsed.success) {
      return invalidRequest(c);
    }
    const sandbox = parsed.output;
    await settings(c).applySettingsPatch({
      set: [
        {
          key: SANDBOX_SETTING_KEYS.allowedHosts,
          value: JSON.stringify([...new Set(sandbox.allowedHosts)]),
        },
        {
          key: SANDBOX_SETTING_KEYS.monthlySessionCap,
          value: String(sandbox.monthlySessionCap),
        },
      ],
    });
    await recordSandboxAudit(c, 'sandbox.advanced.update', 'success');
    return c.json(await sandboxStatus(
      settings(c),
      store(c),
      c.env as PlatformEnv | undefined,
    ));
  });

  // Settings › Browser: one hosted-browser key per install. The response
  // carries only what the Admin card shows (key hint, project, monthly usage).
  // The platform env: Worker bindings, or undefined on Node (process.env).
  const browserEnv = (c: Context) => c.env as Record<string, unknown> | undefined;
  const browserStatus = async (c: Context, settingsStore: SettingsStore) => {
    const [resolved, usage] = await Promise.all([
      resolveBrowserSettings(settingsStore, browserEnv(c)),
      readBrowserMonthlyUsage(settingsStore),
    ]);
    return {
      provider: resolved.provider,
      connected: resolved.connected,
      source: resolved.source,
      ...(resolved.source === 'env' ? { envVar: BROWSER_ENV_VARS.apiKey } : {}),
      ...(resolved.keyHint ? { keyHint: resolved.keyHint } : {}),
      ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
      usage,
    };
  };
  const browserKeyReadOnly = (c: Context) =>
    c.json({ error: 'browser_key_read_only', envVar: BROWSER_ENV_VARS.apiKey }, 409);

  app.get('/admin/api/browser/status', async (c) => {
    try {
      return c.json(await browserStatus(c, settings(c)));
    } catch (err) {
      return internalError(c, err);
    }
  });

  app.put('/admin/api/browser/key', async (c) => {
    const parsed = v.safeParse(browserKeySchema, await readJson(c.req));
    if (!parsed.success) {
      return invalidRequest(c);
    }
    try {
      const settingsStore = settings(c);
      if ((await resolveBrowserSettings(settingsStore, browserEnv(c))).source === 'env') return browserKeyReadOnly(c);
      const apiKey = parsed.output.apiKey.trim();
      if (!looksLikeBrowserbaseKey(apiKey)) {
        return c.json({ error: 'invalid_key' }, 422);
      }
      const { verifyBrowserbaseApiKey } = await import('../browser/browserbase.ts');
      const verified = await verifyBrowserbaseApiKey({ apiKey });
      if (!verified.ok) {
        return verified.reason === 'invalid_key'
          ? c.json({ error: 'invalid_key' }, 422)
          : c.json({ error: 'provider_unreachable' }, 502);
      }
      const projectId = parsed.output.projectId?.trim() || verified.projectId;
      await saveBrowserSettings(settingsStore, { apiKey, ...(projectId ? { projectId } : {}) });
      return c.json(await browserStatus(c, settingsStore));
    } catch (err) {
      return internalError(c, err);
    }
  });

  app.delete('/admin/api/browser/key', async (c) => {
    try {
      const settingsStore = settings(c);
      if ((await resolveBrowserSettings(settingsStore, browserEnv(c))).source === 'env') return browserKeyReadOnly(c);
      await clearBrowserSettings(settingsStore);
      return c.json(await browserStatus(c, settingsStore));
    } catch (err) {
      return internalError(c, err);
    }
  });

  app.get('/admin/api/github/status', async (c) => {
    try {
      // Serving many installations: the installation's own bound accounts, never the App's full installation list.
      const connection = await getGithubConnection(settings(c), c.env as PlatformEnv | undefined);
      // Agents holding grants are reported up front so the UI can warn
      // before a disconnect, not after (DELETE also reports, but too late).
      const referencingAgents = (await store(c).listUserAgents())
        .filter((agent) => agent.repositories.length > 0)
        .map(({ id, name }) => ({ id, name }));
      if (deploymentServesManyInstallations(c.env as PlatformEnv | undefined)) {
        return c.json({
          ...await hostedGithubStatus(c.env as PlatformEnv | undefined, connection),
          referencingAgents,
        });
      }
      if (connection.mode !== 'app') {
        return c.json({
          mode: connection.mode,
          referencingAgents,
        });
      }
      // A revoked/rejected App key must still yield a recoverable status: the
      // operator needs the Disconnect and re-setup controls, not a 500+Retry.
      let installations: Awaited<ReturnType<typeof listInstallations>>;
      try {
        installations = await listInstallations(connection);
      } catch {
        return c.json({
          mode: 'app' as const,
          ...(connection.appSlug ? { appSlug: connection.appSlug } : {}),
          installations: [],
          installationsUnavailable: true,
          referencingAgents,
        });
      }
      const withCounts = await Promise.all(
        installations.map(async (installation) => {
          // One suspended or stalling installation must not take down status
          // for the healthy ones; the UI renders a null count as unavailable.
          try {
            const repositories = await listInstallationRepos(
              connection,
              installation.id,
              { page: 1 },
            );
            return { ...installation, repoCount: repositories.totalCount };
          } catch {
            return { ...installation, repoCount: null };
          }
        }),
      );
      return c.json({
        mode: 'app' as const,
        ...(connection.appSlug ? { appSlug: connection.appSlug } : {}),
        installations: withCounts,
        referencingAgents,
      });
    } catch (err) {
      return internalError(c, err);
    }
  });

  app.post('/admin/api/github/manifest', async (c) => {
    const parsed = v.safeParse(githubManifestSchema, await readJson(c.req));
    if (!parsed.success) {
      return invalidRequest(c);
    }
    const origin = requestOrigin(c);
    const suffix = randomUUID().replaceAll('-', '').slice(0, 6).toLowerCase();
    const org = parsed.output.org;
    // Single-use CSRF state: GitHub echoes ?state= back to the callback, and
    // the callback refuses any code that does not carry the state minted by
    // this admin-authenticated request. Without it, an attacker could hand a
    // logged-in admin a callback URL carrying a code for an attacker-owned
    // App and silently overwrite this deployment's GitHub credentials.
    const setupState = randomUUID().replaceAll('-', '');
    const setupPrincipal = principalByContext.get(c);
    if (!setupPrincipal) throw new AuthorizationError();
    await saveGithubSetupState(settings(c), {
      state: setupState,
      mintedAt: Date.now(),
      membershipId: setupPrincipal.membershipId,
    });
    const base = org
      ? `https://github.com/organizations/${org}/settings/apps/new`
      : 'https://github.com/settings/apps/new';
    // GitHub validates the hook URL even when the hook is inactive and
    // rejects anything not publicly reachable (localhost dev, tunnels aside).
    // Webhooks are deferred anyway — only advertise one when the origin could
    // actually receive it.
    const originHost = new URL(origin).hostname;
    const publicOrigin =
      origin.startsWith('https://') &&
      originHost !== 'localhost' &&
      originHost !== '127.0.0.1' &&
      originHost !== '::1' &&
      !originHost.endsWith('.local');
    return c.json({
      target: `${base}?state=${setupState}`,
      manifest: {
        name: `chickpea-${suffix}`,
        url: origin,
        redirect_url: `${origin}/oauth/github/setup/callback`,
        // After the user finishes installing the app (picking repos), GitHub
        // returns them here — closing the create→install→back loop without a
        // manual "now go refresh Settings" step.
        setup_url: `${origin}/admin/settings`,
        ...(publicOrigin
          ? { hook_attributes: { active: false, url: `${origin}/github/webhook` } }
          : {}),
        public: false,
        default_permissions: {
          contents: 'write',
          pull_requests: 'write',
          issues: 'write',
          metadata: 'read',
          actions: 'write',
        },
      },
    });
  });

  app.delete('/admin/api/github', async (c) => {
    try {
      const referencingAgents = (await store(c).listUserAgents())
        .filter((agent) => agent.repositories.length > 0)
        .map(({ id, name }) => ({ id, name }));
      await settings(c).applySettingsPatch({
        delete: [
          ...Object.values(GITHUB_SETTING_KEYS),
          // Cleanup only: older installs may still have this now-ignored key.
          LEGACY_GITHUB_PAT_SETTING_KEY,
        ],
      });
      return c.json({ ok: true, referencingAgents });
    } catch (err) {
      return internalError(c, err);
    }
  });

  app.get('/admin/api/github/installations/:id/repos', async (c) => {
    const parsedId = v.safeParse(githubInstallationIdSchema, c.req.param('id'));
    const parsedQuery = v.safeParse(githubReposQuerySchema, {
      q: c.req.query('q'),
      page: c.req.query('page'),
    });
    if (!parsedId.success || !parsedQuery.success) {
      return invalidRequest(c);
    }
    try {
      const connection = await getGithubConnection(settings(c), c.env as PlatformEnv | undefined);
      if (connection.mode !== 'app') {
        return c.json({ error: 'github_not_configured' }, 409);
      }
      // Serving many installations, only an installation's own bound GitHub accounts are listed.
      if (!connectionHoldsInstallation(connection, parsedId.output)) {
        return c.json({ error: 'not_found' }, 404);
      }
      const page = await listInstallationRepos(
        connection,
        parsedId.output,
        {
          q: parsedQuery.output.q ?? '',
          page: parsedQuery.output.page ?? 1,
        },
      );
      return c.json({
        repos: page.repositories,
        totalCount: page.totalCount,
        truncated: page.truncated,
      });
    } catch (err) {
      return internalError(c, err);
    }
  });

  // Serving many installations, disconnect ends one of the installation's
  // own bound GitHub accounts through the host, which removes the platform
  // App from it. Standalone disconnects its whole App (DELETE /admin/api/github).
  app.delete('/admin/api/github/installations/:id', async (c) => {
    try {
      const scope = requireInstallationScope(c.env as PlatformEnv | undefined);
      if (!scope) return c.notFound();
      const parsedId = v.safeParse(githubInstallationIdSchema, c.req.param('id'));
      if (!parsedId.success) return invalidRequest(c);
      const ended = await disconnectHostedGithubBinding(scope.installationId, parsedId.output);
      if (!ended) return c.json({ error: 'not_found' }, 404);
      const account = ended.accountLogin.toLowerCase();
      const referencingAgents = (await store(c).listUserAgents())
        .filter((agent) => agent.repositories.some((grant) => grant.accountLogin.toLowerCase() === account))
        .map(({ id, name }) => ({ id, name }));
      return c.json({ ok: true, referencingAgents });
    } catch (err) {
      return internalError(c, err);
    }
  });

  app.post('/admin/api/agents', async (c) => {
    const body = await readJson(c.req);
    const parsed = v.safeParse(agentSchema, body);
    if (!parsed.success) {
      return invalidRequest(c, githubApiConnectionValidationMessage(parsed.issues));
    }
    if (parsed.output.mcpServers.some((server) => isMcpToolReviewRequired(server))) return invalidRequest(c, REVIEWED_CONNECTOR_SETUP_MESSAGE);
    const mcpPrefixProblem = headerValuePrefixProblem(mcpKeyPrefixes(parsed.output.mcpServers));
    if (mcpPrefixProblem) return invalidRequest(c, mcpPrefixProblem);
    const requestedHandle = parsed.output.handle ?? parsed.output.name;
    if (reservedAgentIdentityField({
      id: parsed.output.id,
      name: parsed.output.name,
      handle: requestedHandle,
    })) {
      return invalidRequest(c);
    }
    const principal = principalByContext.get(c);
    if (parsed.output.websiteLogins.length > 0 && websiteLoginGrantWidensWithoutAuthority(
      principal,
      [],
      parsed.output.websiteLogins,
      await listWebsiteLogins(websiteLoginSettings(c)),
    )) {
      return c.json({ error: 'forbidden' }, 403);
    }
    let agent: AgentCreateInput = {
      ...toAgentConfig(parsed.output),
      // Saved Agents are ready for private use by their creator, Owners, and
      // Admins before publication. Channel reach remains governed by explicit
      // grants and Slack presence.
      lifecycle: 'active',
      ...(principal
        ? { creatorMembershipId: principal.membershipId, unplacedDmAccess: 'creator_and_admins' as const }
        : {}),
      editPolicy: parsed.output.editPolicy ?? 'creator_and_admins',
      configurationGeneration: 1,
      slackPresence: {
        requestedHandle,
        normalizedHandle: normalizeAgentHandle(requestedHandle),
        desiredState: 'unpublished',
        health: 'unpublished',
        avatar: {
          kind: 'generated',
          revision: 1,
          seed: randomUUID(),
          url: agentAvatarUrl(
            requestOrigin(c), parsed.output.id, 1,
            agentAvatarInstallation(c.env as PlatformEnv | undefined),
          ),
        },
      },
    };
    const repositories = await platformRepositoryGrants(
      settings(c), c.env as PlatformEnv | undefined, agent.repositories,
    );
    if (repositories === 'github_account_not_connected') return c.json({ error: repositories }, 400);
    agent = { ...agent, repositories };
    await loadModelCatalog(settings(c), c.env as PlatformEnv | undefined);
    const modelCompatibilityError = await activeCatalogCompatibilityError(
      agent.model,
      await resolveOpenAiAuthMethod(settings(c)),
      settings(c), c.env as PlatformEnv | undefined,
    );
    if (modelCompatibilityError) return invalidRequest(c, modelCompatibilityError);
    const modelError = await configuredModelResolutionError(store(c), {
      ...agent,
      kind: 'user',
    }, c.env as PlatformEnv | undefined);
    if (modelError) {
      return modelNotResolvable(c, modelError);
    }
    const effortRejection = agent.modelEffort && await modelEffortChoiceError(agent.model, agent.modelEffort, {
      settings: settings(c),
      env: c.env as PlatformEnv | undefined,
    });
    if (effortRejection) return modelEffortRejected(c, effortRejection);
    if (parsed.output.imageModel !== undefined) {
      const rejection = await modelRoleChoiceError({
        settingsStore: settings(c),
        ...(c.env ? { platformEnv: c.env as PlatformEnv } : {}),
        role: 'image',
        modelId: parsed.output.imageModel,
      });
      if (rejection) return invalidRequest(c, rejection);
    }
    try {
      const configStore = store(c);
      const handle = agent.slackPresence!.normalizedHandle;
      if (handlesOtherAgentsStore(await configStore.listAgents(), agent.id).has(handle)) {
        return invalidRequest(c, `@${handle} is already in use.`);
      }
      const existingGeneratedSeeds = (await configStore.listUserAgents()).flatMap((existing) => {
        const avatar = existing.slackPresence?.avatar;
        return avatar?.kind === 'generated' ? [avatar.seed ?? existing.id] : [];
      });
      const currentPresence = agent.slackPresence!;
      const avatarNonce = currentPresence.avatar.seed ?? randomUUID();
      agent = {
        ...agent,
        slackPresence: {
          ...currentPresence,
          avatar: {
            ...currentPresence.avatar,
            seed: parsed.output.avatar
              ? defaultAgentAvatarSeedFor(parsed.output.avatar, avatarNonce)
              : nextDefaultAgentAvatarSeed(existingGeneratedSeeds, avatarNonce),
          },
        },
        apiConnections: await normalizeApiOAuthPatch(
          agent.id,
          [],
          agent.apiConnections,
          settings(c),
          new Set(),
        ),
      };
      const created = await configStore.createAgent(agent);
      if (parsed.output.imageModel !== undefined) {
        await configStore.putAgentModelRole({
          agentId: created.id,
          role: 'image',
          modelId: parsed.output.imageModel,
        }, undefined, { kind: 'member', membershipId: principalByContext.get(c)!.membershipId });
      }
      try {
        const actor = await agentActor(c);
        productTelemetry(c)?.capture({
          event: 'agent_created',
          workspaceId: actor.slackTeamId,
          agentId: created.id,
          surface: 'admin',
        });
      } catch {
        // A completed Agent creation never depends on advisory telemetry.
      }
      return c.json({
        agent: await agentAdminProjectionForRequest(c, created),
        ...providerWarnings(agent.model, await providerIds(c)),
      }, 201);
    } catch (err) {
      if (err instanceof AgentExistsError) {
        return c.json({ error: 'agent_exists' }, 409);
      }
      return internalError(c, err);
    }
  });

  // Read uploaded skill files and archives into the same candidates as the
  // resolve route. Read-only, like resolve: the picked skills save through the
  // normal agent PATCH.
  app.post(SKILL_UPLOAD_PATH, async (c) => {
    const parsed = v.safeParse(skillUploadSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const files: UploadedSkillFile[] = [];
    for (const file of parsed.output.files) {
      try {
        files.push({ name: file.name, bytes: base64ToBytes(file.base64) });
      } catch {
        return invalidRequest(c, `${file.name} is not valid base64.`);
      }
    }
    try {
      return c.json({ resolution: await resolveUploadedSkills(files) });
    } catch (error) {
      if (error instanceof SkillUploadError) return c.json({ error: error.code, message: error.message }, 413);
      return internalError(c, error);
    }
  });

  // Resolve a pasted GitHub repo / skills.sh link into importable skill
  // candidates (Phase 3). Read-only: the operator picks in the UI and the
  // selected skills persist via the normal agent PATCH (the skills column).
  app.post('/admin/api/skills/resolve', async (c) => {
    const body = await readJson(c.req);
    const parsed = v.safeParse(v.object({ source: nonEmptyString }), body);
    if (!parsed.success) {
      return invalidRequest(c);
    }
    const source = parseSkillSource(parsed.output.source);
    if (!source) {
      return c.json({ error: 'unrecognized_source' }, 400);
    }
    const fullName = `${source.owner}/${source.repo}`;
    if (!isValidRepositoryFullName(fullName)) {
      return c.json({ error: 'unrecognized_source' }, 400);
    }
    const repositoryUnavailable = () => c.json({
      error: 'repository_not_found_or_inaccessible',
      message: 'Repository not found or not accessible. Check the source and GitHub App access.',
    }, 404);
    const githubRateLimited = (message = 'GitHub rate limit reached. Try again after it resets.') =>
      c.json({ error: 'github_rate_limited', message }, 429);
    const githubAccessUnavailable = () => c.json({
      error: 'github_access_unavailable',
      message: 'GitHub App access could not be verified. Check GitHub settings and retry.',
    }, 502);
    const skillImportFailure = (error: SkillImportError) => {
      if (error.code === 'rate_limited') {
        return githubRateLimited(error.message);
      }
      if (error.code === 'access_candidate' || error.code === 'repository_inaccessible') {
        return repositoryUnavailable();
      }
      return c.json({ error: error.code, message: error.message },
        error.code === 'document_not_found' ? 404 : error.code === 'github_error' ? 502 : 400);
    };
    try {
      let probeFailure: SkillImportError;
      try {
        const resolution = await resolveSkillSource(source, fetch);
        return c.json({ resolution });
      } catch (error) {
        if (!(error instanceof SkillImportError)) throw error;
        probeFailure = error;
      }
      // Serving many installations, the anonymous probe leaves from shared
      // egress, so its rate limit says nothing about the repository: ask the
      // installation's own binding instead, and keep the probe's answer when
      // no binding grants the repository.
      const appCandidate = probeFailure.code === 'access_candidate' || (probeFailure.code === 'rate_limited' &&
        deploymentServesManyInstallations(c.env as PlatformEnv | undefined));
      if (!appCandidate) return skillImportFailure(probeFailure);

      // Public imports are available to Agent authors. Private repository
      // access still requires authority over the shared GitHub App connection.
      const principal = principalByContext.get(c);
      if (!principal || !permissionForRole(principal.role).has('admin.configure')) {
        return skillImportFailure(probeFailure);
      }

      const connection = await getGithubConnection(settings(c), c.env as PlatformEnv | undefined);
      if (connection.mode !== 'app') {
        return skillImportFailure(probeFailure);
      }

      let installation;
      try {
        installation = await getRepositoryInstallation(connection, fullName);
      } catch (error) {
        if (githubErrorIsRateLimited(error)) {
          return githubRateLimited();
        }
        return githubAccessUnavailable();
      }
      if (!installation) {
        return skillImportFailure(probeFailure);
      }

      let token: string;
      try {
        ({ token } = await createInstallationToken(
          connection,
          installation.id,
          {
            repositories: [source.repo],
            permissions: { contents: 'read' },
          },
        ));
      } catch (error) {
        const status = githubErrorStatus(error);
        if (githubErrorIsRateLimited(error)) {
          return githubRateLimited();
        }
        if (status === 403 || status === 404 || status === 422) {
          return skillImportFailure(probeFailure);
        }
        return githubAccessUnavailable();
      }

      try {
        const resolution = await resolveSkillSource(source, fetch, { token });
        return c.json({ resolution });
      } catch (error) {
        if (error instanceof SkillImportError) return skillImportFailure(error);
        throw error;
      }
    } catch (err) {
      return internalError(c, err);
    }
  });

  // Test an unsaved Connection form: connect + list tools without persisting
  // anything. A schema-invalid body is a 400; every OTHER outcome (blocked URL,
  // unauthorized, timeout, ...) is HTTP 200 with a classified `{ ok: false }`
  // envelope — the client renders the safe message inline, and a raw error
  // string (which could leak internals) never crosses this boundary.
  app.post('/admin/api/agents/:agentId/mcp/test', async (c) => {
    const agentId = c.req.param('agentId');
    if (!AGENT_ID_PATTERN.test(agentId)) {
      return invalidRequest(c);
    }
    const body = await readJson(c.req);
    const parsed = v.safeParse(mcpTestSchema, body);
    if (!parsed.success) {
      return invalidRequest(c);
    }
    const input = parsed.output;
    let agent: CustomAgentConfig;
    try {
      agent = await requireCurrentAgentEdit(c, agentId);
    } catch (error) {
      return agentEditFailureResponse(c, error);
    }
    const validated = validateMcpUrl(input.url);
    if (!validated.ok) {
      // Never even attempt a connect to a blocked target: classify the SSRF
      // rejection into the same envelope shape as a runtime failure.
      const err = new McpBlockedUrlError(validated.reason);
      return c.json({ ok: false, code: classifyMcpError(err), message: safeMcpFailureText(err) });
    }

    const platformEnv = c.env as PlatformEnv | undefined;
    const settingsStore = settings(c);
    const savedConnection = agent.mcpServers.find(({ id }) => id === input.id);
    let savedRef: ReturnType<typeof boundMcpCredentialRef> | undefined;
    try {
      savedRef = savedConnection ? boundMcpCredentialRef(agentId, savedConnection) : undefined;
    } catch {
      savedRef = undefined;
    }
    const inputHeaderNames = (input.headerNames ?? []).map((name) => name.toLowerCase()).sort();
    const savedHeaderNames = (savedConnection?.headerNames ?? []).map((name) => name.toLowerCase()).sort();
    const testsExactSavedCredentialPolicy = (): boolean => Boolean(
      savedConnection && savedRef &&
      input.credentialBinding === savedRef.credentialBinding &&
      sameMcpServerUrl(savedConnection.url, validated.url) &&
      savedConnection.transport === input.transport &&
      savedConnection.authMode === input.authMode &&
      JSON.stringify(savedHeaderNames) === JSON.stringify(inputHeaderNames),
    );
    const testsSavedConnection = testsExactSavedCredentialPolicy();
    const resolved = testsSavedConnection && savedRef
      ? await resolveMcpSecrets(
          savedRef,
          // Union of the connection's known header names and any typed this
          // session, so a stored value backs a header the operator didn't
          // re-enter.
          [...new Set([...(input.headerNames ?? []), ...Object.keys(input.headers ?? {})])],
          platformEnv,
          settingsStore,
        )
      : { headers: {} };
    const merged: ResolvedMcpSecrets = {
      ...(input.bearerToken !== undefined ? { bearer: input.bearerToken } : {}),
      headers: { ...resolved.headers, ...(input.headers ?? {}) },
    };
    if (input.bearerToken === undefined && resolved.bearer !== undefined) {
      merged.bearer = resolved.bearer;
    }
    if (input.authMode === 'oauth') {
      if (!testsSavedConnection || !savedRef) {
        return c.json({
          ok: false,
          code: 'unauthorized',
          message: 'This connection needs OAuth authorization.',
        });
      }
      try {
        merged.bearer = await resolveMcpOAuthToken(
          {
            ref: savedRef,
            serverUrl: validated.url,
          },
          oauthDependencies(c),
        );
      } catch (error) {
        const needsAuthorization =
          error instanceof McpOAuthError &&
          error.code === 'reauthorization_required';
        return c.json({
          ok: false,
          code: needsAuthorization ? 'unauthorized' : 'mcp_connection_failed',
          message: needsAuthorization
            ? 'This connection needs OAuth authorization.'
            : 'The OAuth connection could not be prepared.',
        });
      }
    }
    const headers = buildMcpRequestHeaders(input.authMode, merged);
    const authorizeSavedCredential = testsSavedConnection && savedRef
      ? async () => {
          const currentAgent = await requireCurrentAgentEdit(c, agentId);
          const current = currentAgent.mcpServers.find(({ id }) => id === input.id);
          if (!current || boundMcpCredentialRef(agentId, current).credentialBinding !==
              savedRef!.credentialBinding) {
            throw new Error('connection_changed');
          }
        }
      : undefined;

    try {
      await authorizeSavedCredential?.();
      const result = await discoverMcp({
        id: input.id,
        url: validated.url,
        transport: input.transport,
        headers,
        ...(authorizeSavedCredential ? { authorizeRequest: authorizeSavedCredential } : {}),
      });
      return c.json({ ok: true, tools: result.tools });
    } catch (err) {
      // Classify first — err.message may carry raw internals and must never be
      // returned to the client. The log line keeps the bounded debug text so a
      // failing Test connection is diagnosable from observability.
      console.warn(
        '[chickpea] MCP test failed (' +
          input.id +
          '): ' +
          mcpDebugText(err, { url: validated.url, headers }),
      );
      const sent = input.authMode === 'oauth' ? 'sign_in' : Object.keys(headers).length > 0 ? 'key' : 'none';
      return c.json({ ok: false, ...await adminMcpFailure(err, validated.url, sent) });
    }
  });

  // Store a Connection's secrets by reference (never in the profile row). The
  // response reports source only (`env`/`stored`/`missing`) — values are never
  // echoed back. The profile PATCH path never touches settings; this is the one
  // secret-write choke point alongside DELETE below.
  app.put('/admin/api/agents/:agentId/mcp/secrets/:connectionId', async (c) => {
    const agentId = c.req.param('agentId');
    const connectionId = c.req.param('connectionId');
    if (!AGENT_ID_PATTERN.test(agentId) || !MCP_CONNECTION_ID_PATTERN.test(connectionId)) {
      return invalidRequest(c);
    }
    const body = await readJson(c.req);
    const parsed = v.safeParse(mcpSecretsPutSchema, body);
    if (!parsed.success) {
      return invalidRequest(c);
    }
    const input = parsed.output;
    const platformEnv = c.env as PlatformEnv | undefined;
    const settingsStore = settings(c);
    let agent: CustomAgentConfig;
    let connection: CustomAgentConfig['mcpServers'][number] | undefined;
    try {
      agent = await requireCurrentAgentEdit(c, agentId);
      if (!credentialWriteRevisionCurrent(agent, input.expectedRevision)) {
        return c.json({ error: 'agent_revision_conflict' }, 409);
      }
      connection = agent.mcpServers.find(
        (server) => server.id === connectionId,
      );
    } catch (err) {
      return agentEditFailureResponse(c, err);
    }
    if (!connection) {
      return c.json({ error: 'not_found' }, 404);
    }
    let ref;
    try {
      ref = boundMcpCredentialRef(agentId, connection);
    } catch {
      return c.json({ error: 'connection_changed' }, 409);
    }
    if (ref.credentialBinding !== input.expectedCredentialBinding) {
      return c.json({ error: 'connection_changed' }, 409);
    }

    const writtenHeaderNames = Object.keys(input.headers ?? {});
    const allowedHeaderNames = new Set(connection.headerNames.map((name) => name.toLowerCase()));
    if (writtenHeaderNames.some((name) => !allowedHeaderNames.has(name.toLowerCase()))) {
      return invalidRequest(c);
    }
    const removableHeaderNames = (input.removeHeaderNames ?? []).filter(
      (name) => !allowedHeaderNames.has(name.toLowerCase()),
    );
    const cleanupHeaderNames = [
      ...new Set([...connection.headerNames, ...removableHeaderNames]),
    ];
    await stageMcpSecretCleanup(
      agentId,
      [
        mcpBearerSettingKey(ref),
        ...cleanupHeaderNames.map((name) => mcpHeaderSettingKey(ref, name)),
      ],
      settingsStore,
    );
    await saveMcpSecrets(
      ref,
      {
        ...(input.bearerToken !== undefined ? { bearerToken: input.bearerToken } : {}),
        ...(input.headers !== undefined ? { headers: input.headers } : {}),
      },
      platformEnv,
      settingsStore,
      { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } },
    );
    if (input.clearBearer) {
      await settingsStore.deleteSetting(mcpBearerSettingKey(ref));
    }
    for (const name of removableHeaderNames) {
      await settingsStore.deleteSetting(mcpHeaderSettingKey(ref, name));
    }

    let currentConnection: CustomAgentConfig['mcpServers'][number] | undefined;
    try {
      const currentAgent = await requireCurrentAgentEdit(c, agentId);
      currentConnection = currentAgent.mcpServers.find(
        (server) => server.id === connectionId,
      );
    } catch (err) {
      try {
        const retired = await connectionCredentialWasRetired(
          store(c), 'mcp', agentId, connectionId, ref.credentialRef,
        );
        if (retired === true) {
          await deleteMcpSecrets(ref, cleanupHeaderNames, platformEnv, settingsStore, { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
          await unstageMcpSecretCleanup(
            agentId,
            [
              mcpBearerSettingKey(ref),
              ...cleanupHeaderNames.map((name) => mcpHeaderSettingKey(ref, name)),
            ],
            settingsStore,
          );
        }
        if (err instanceof UnknownAgentError) {
          return c.json({ error: 'not_found' }, 404);
        }
        if (err instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
        return internalError(c, err);
      } catch (cleanupError) {
        return internalError(c, cleanupError);
      }
    }
    if (!currentConnection || currentConnection.credentialRef !== ref.credentialRef) {
      try {
        await deleteMcpSecrets(ref, cleanupHeaderNames, platformEnv, settingsStore, { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
        await unstageMcpSecretCleanup(
          agentId,
          [
            mcpBearerSettingKey(ref),
            ...cleanupHeaderNames.map((name) => mcpHeaderSettingKey(ref, name)),
          ],
          settingsStore,
        );
      } catch (cleanupError) {
        return internalError(c, cleanupError);
      }
      return c.json({ error: currentConnection ? 'connection_changed' : 'not_found' }, currentConnection ? 409 : 404);
    }
    if (input.clearOAuth) {
      await deleteMcpOAuthSettings(ref, settingsStore, { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
    }

    await unstageMcpSecretCleanup(
      agentId,
      [
        mcpBearerSettingKey(ref),
        ...cleanupHeaderNames.map((name) => mcpHeaderSettingKey(ref, name)),
      ],
      settingsStore,
    );

    const sources = await describeMcpSecretSources(ref, input.headerNames, platformEnv, settingsStore);
    return c.json(sources);
  });

  app.put('/admin/api/agents/:agentId/api-connections/secrets/:connectionId', async (c) => {
    const agentId = c.req.param('agentId');
    const connectionId = c.req.param('connectionId');
    if (!AGENT_ID_PATTERN.test(agentId) || !MCP_CONNECTION_ID_PATTERN.test(connectionId)) {
      return invalidRequest(c);
    }
    const parsed = v.safeParse(connectorSecretsPutSchema, await readJson(c.req));
    if (!parsed.success) {
      return invalidRequest(c);
    }

    const input = parsed.output;
    const platformEnv = c.env as PlatformEnv | undefined;
    const settingsStore = settings(c);
    let agent: CustomAgentConfig;
    let connection: CustomAgentConfig['apiConnections'][number] | undefined;
    try {
      agent = await requireCurrentAgentEdit(c, agentId);
      if (!credentialWriteRevisionCurrent(agent, input.expectedRevision)) {
        return c.json({ error: 'agent_revision_conflict' }, 409);
      }
      connection = agent.apiConnections.find(
        (candidate) => candidate.id === connectionId,
      );
    } catch (err) {
      return agentEditFailureResponse(c, err);
    }
    if (!connection || connection.authMode === 'oauth') {
      return c.json({ error: 'not_found' }, 404);
    }
    let ref;
    try {
      ref = boundApiCredentialRef(agentId, connection);
    } catch {
      return c.json({ error: 'connection_changed' }, 409);
    }
    if (ref.credentialBinding !== input.expectedCredentialBinding) {
      return c.json({ error: 'connection_changed' }, 409);
    }

    const editor = agentEditor(agent, principalByContext.get(c)!.membershipId);
    await stageConnectorSecretCleanup(
      agentId,
      [ref],
      platformEnv,
      settingsStore,
    );
    if (input.credential !== undefined && input.credential !== '') {
      await saveConnectorCredential(
        ref,
        input.credential,
        platformEnv,
        settingsStore,
        { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } },
      );
    }
    if (input.clearCredential) {
      await clearConnectorCredential(ref, platformEnv, settingsStore, { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
    }

    let currentConnection: CustomAgentConfig['apiConnections'][number] | undefined;
    try {
      const currentAgent = await requireCurrentAgentEdit(c, agentId);
      currentConnection = currentAgent.apiConnections.find(
        (candidate) => candidate.id === connectionId,
      );
    } catch (err) {
      try {
        const retired = await connectionCredentialWasRetired(
          store(c), 'api', agentId, connectionId, ref.credentialRef,
        );
        if (retired === true) {
          await deleteConnectorSecrets(agentId, [ref], platformEnv, settingsStore);
          await unstageConnectorSecretCleanup(agentId, [ref], platformEnv, settingsStore);
        }
        if (err instanceof UnknownAgentError) {
          return c.json({ error: 'not_found' }, 404);
        }
        if (err instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
        return internalError(c, err);
      } catch (cleanupError) {
        return internalError(c, cleanupError);
      }
    }
    if (!currentConnection || currentConnection.credentialRef !== ref.credentialRef) {
      try {
        await deleteConnectorSecrets(
          agentId,
          [ref],
          platformEnv,
          settingsStore,
        );
        await unstageConnectorSecretCleanup(agentId, [ref], platformEnv, settingsStore);
      } catch (cleanupError) {
        return internalError(c, cleanupError);
      }
      return c.json({ error: currentConnection ? 'connection_changed' : 'not_found' }, currentConnection ? 409 : 404);
    }

    const oauthSources = await describeApiOAuthSources(ref, settingsStore);
    if (oauthSources.client === 'stored' || oauthSources.tokens === 'stored') {
      const oauthKeys = apiOAuthSettingKeys(ref);
      await stageConnectorSettingCleanup(
        agentId,
        oauthKeys,
        platformEnv,
        settingsStore,
      );
      await deleteApiOAuthSettings(ref, settingsStore, { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
      await unstageConnectorSettingCleanup(
        agentId,
        oauthKeys,
        platformEnv,
        settingsStore,
      );
    }

    await unstageConnectorSecretCleanup(agentId, [ref], platformEnv, settingsStore);
    if (input.credential && !input.clearCredential) {
      await store(c).markApiCredentialReady(ref, editor);
    }

    return c.json({
      source: await describeConnectorCredentialSource(
        ref,
        platformEnv,
        settingsStore,
      ),
    });
  });

  app.delete('/admin/api/agents/:agentId/api-connections/secrets/:connectionId', async (c) => {
    const agentId = c.req.param('agentId');
    const connectionId = c.req.param('connectionId');
    if (!AGENT_ID_PATTERN.test(agentId) || !MCP_CONNECTION_ID_PATTERN.test(connectionId)) {
      return invalidRequest(c);
    }
    const parsed = v.safeParse(connectorSecretsDeleteSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    let connection: CustomAgentConfig['apiConnections'][number] | undefined;
    try {
      const agent = await requireCurrentAgentEdit(c, agentId);
      if (agent.revision !== parsed.output.expectedRevision) {
        return c.json({ error: 'agent_revision_conflict' }, 409);
      }
      connection = agent.apiConnections.find((candidate) => candidate.id === connectionId);
    } catch (error) {
      return agentEditFailureResponse(c, error);
    }
    const platformEnv = c.env as PlatformEnv | undefined;
    const settingsStore = settings(c);
    const ref = connection?.credentialRef ? boundApiCredentialRef(agentId, connection) : undefined;
    if (!ref) return c.json({ error: 'not_found' }, 404);
    if (ref.credentialBinding !== parsed.output.expectedCredentialBinding) {
      return c.json({ error: 'connection_changed' }, 409);
    }
    await clearConnectorCredential(ref, platformEnv, settingsStore, { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
    await deleteApiOAuthSettings(ref, settingsStore, { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
    await unstageConnectorSecretCleanup(agentId, [ref], platformEnv, settingsStore);
    return c.json({
      source: await describeConnectorCredentialSource(ref, platformEnv, settingsStore),
    });
  });

  app.delete('/admin/api/agents/:agentId/mcp/secrets/:connectionId', async (c) => {
    const agentId = c.req.param('agentId');
    const connectionId = c.req.param('connectionId');
    if (!AGENT_ID_PATTERN.test(agentId) || !MCP_CONNECTION_ID_PATTERN.test(connectionId)) {
      return invalidRequest(c);
    }
    const body = await readJson(c.req);
    const parsed = v.safeParse(mcpSecretsDeleteSchema, body);
    if (!parsed.success) {
      return invalidRequest(c);
    }
    let connection: CustomAgentConfig['mcpServers'][number] | undefined;
    try {
      const agent = await requireCurrentAgentEdit(c, agentId);
      if (agent.revision !== parsed.output.expectedRevision) {
        return c.json({ error: 'agent_revision_conflict' }, 409);
      }
      connection = agent.mcpServers.find((candidate) => candidate.id === connectionId);
    } catch (error) {
      return agentEditFailureResponse(c, error);
    }
    const platformEnv = c.env as PlatformEnv | undefined;
    const settingsStore = settings(c);
    if (!connection?.credentialRef) return c.json({ error: 'not_found' }, 404);
    const ref = boundMcpCredentialRef(agentId, connection);
    if (ref.credentialBinding !== parsed.output.expectedCredentialBinding) {
      return c.json({ error: 'connection_changed' }, 409);
    }
    await deleteMcpSecrets(ref, parsed.output.headerNames, platformEnv, settingsStore, { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
    await deleteMcpOAuthSettings(ref, settingsStore, { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
    await unstageMcpSecretCleanup(
      agentId,
      [
        mcpBearerSettingKey(ref),
        ...parsed.output.headerNames.map((name) => mcpHeaderSettingKey(ref, name)),
        ...mcpOAuthSettingKeys(ref),
      ],
      settingsStore,
    );
    return c.json({ ok: true });
  });

  app.get('/admin/api/connections', async (c) => {
    const workspaceId = c.req.query('workspaceId')?.trim();
    if (!workspaceId || !/^[A-Z0-9_]{2,32}$/.test(workspaceId)) return invalidRequest(c);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const organization = await identity(c).getOrganization();
      if (organization?.slackTeamId !== workspaceId) throw new AuthorizationError();
      const [views, agents] = await Promise.all([
        connectionAccounts(c).listViews(workspaceId),
        store(c).listUserAgents(),
      ]);
      const visibleAccounts = views.filter(
        (account) => account.lifecycle !== 'revoked' && (
          account.ownerKind === 'team' ||
          account.ownerMembershipId === principal.membershipId
        ),
      );
      const visibleAgents = new Map(
        agents.filter((agent) => canEditAgent(principal, agent)).map((agent) => [agent.id, agent]),
      );
      const ownership = await Promise.all(visibleAccounts.map(async (account) => ({
        account,
        binding: await store(c).getAgentConnectionBindingForAccount(account.id),
      })));
      return c.json({
        accounts: ownership.map(({ account, binding }) => {
          const agent = binding ? visibleAgents.get(binding.agentId) : undefined;
          const accountAgents = agent ? [{ id: agent.id, name: agent.name }] : [];
          return {
            account,
            agents: accountAgents,
            reconnectAgentId: binding?.enabled ? accountAgents[0]?.id : undefined,
          };
        }),
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      return internalError(c, error);
    }
  });

  app.get('/admin/api/agents/:id/connections', async (c) => {
    const workspaceId = c.req.query('workspaceId')?.trim();
    if (!workspaceId || !/^[A-Z0-9_]{2,32}$/.test(workspaceId)) return invalidRequest(c);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const agent = await store(c).getAgent(c.req.param('id'));
      if (!canEditAgent(principal, agent)) throw new AuthorizationError();
      const organization = await identity(c).getOrganization();
      if (organization?.slackTeamId !== workspaceId) throw new AuthorizationError();
      const [views, choices, bindings, providerContext, details] = await Promise.all([
        connectionAccounts(c).listViews(workspaceId),
        connectionAccounts(c).managedCapabilityChoices(workspaceId),
        store(c).listAgentConnectionBindings(agent.id),
        resolvedManagedProviderContext(c),
        // Every connector's tool descriptions, which load per toolkit.
        loadConnectorDetails(managedCatalog.list().map(({ toolkit }) => toolkit), managedCatalog),
      ]);
      const byId = new Map(views.map((account) => [account.id, account]));
      const summaries = await connectionAccounts(c).pageSummaries(
        workspaceId,
        bindings.filter((binding) => binding.enabled),
      );
      const pageViews = new Map(await Promise.all([...summaries].map(async ([accountId, summary]) =>
        [accountId, await pageSummaryView(c, principal, summary)] as const)));
      const provider = providerContext.providers.get('composio');
      const managedConnectorCatalog = managedCatalog.list().map((connector) => ({
        ...managedCatalogDescriptor(connector),
        securityDescription: connector.securityDescription,
        capabilities: details.get(connector.toolkit)!.connector.capabilities.map((capability) => ({
          id: capability.id,
          accessLane: capability.accessLane,
          description: capability.description,
        })),
        resources: (connector.resources ?? []).map((resource) => ({
          key: resource.key,
          label: resource.label,
          required: resource.required,
          multiple: resource.multiple,
        })),
        access: {
          read: managedProviderAvailability(provider, {
            toolkit: connector.toolkit,
            accessLane: 'read',
          }),
          write: managedProviderAvailability(provider, {
            toolkit: connector.toolkit,
            accessLane: 'write',
          }),
        },
      }));
      return c.json({
        attached: bindings.flatMap((binding) => {
          const account = byId.get(binding.connectionAccountId);
          if (!binding.enabled || !account || account.lifecycle === 'revoked') return [];
          if (account.ownerKind === 'member' &&
              account.ownerMembershipId !== principal.membershipId) return [];
          const choosesFiles = account.policy.kind === 'managed' &&
            managedCatalog.connector(account.policy.toolkit)?.reach === 'googleFiles';
          const choosable = choices.get(account.id);
          return [{ account, binding: toAgentConnectionBindingView(binding),
            ...(choosable ? { choosableCapabilities: choosable } : {}),
            ...pageViews.get(account.id),
            ...(choosesFiles ? googleFileSummary(binding) : {}),
            ...(account.policy.kind === 'mcp' && isMetaAdsMcpConnection(account.policy) ? {
              mcpToolAccess: metaAdsOfferedTools(account.policy.discoveredTools).map((tool) => {
                const effect = metaAdsToolEffect(tool.name) ?? 'write';
                const schemaSupported = metaAdsToolSchemaSupported(tool);
                const requiresEditingAccess = schemaSupported && effect === 'write' &&
                  account.policy.kind === 'mcp' &&
                  (account.policy.authMode !== 'oauth' ||
                    account.policy.oauthScope !== META_ADS_OAUTH_MANAGEMENT_SCOPE);
                return {
                  name: tool.name,
                  ...(tool.title ? { title: tool.title } : {}),
                  available: schemaSupported && !requiresEditingAccess,
                  effect,
                  ...(requiresEditingAccess ? { requiresEditingAccess: true } : {}),
                };
              }),
            } : {}),
          }];
        }),
        managedConnectors: {
          composio: managedConnectorCatalog.some((connector) => connector.access.read.status === 'ready'),
          canConfigure: permissionForRole(principal.role).has('admin.configure'),
          configurationReadOnly: providerContext.readOnly,
          catalog: managedConnectorCatalog,
        },
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:id/connections', async (c) => {
    const parsed = v.safeParse(connectionAccountCreateSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const mcpPrefixProblem = parsed.output.mcp && headerValuePrefixProblem(mcpKeyPrefixes([parsed.output.mcp]));
    if (mcpPrefixProblem) return invalidRequest(c, mcpPrefixProblem);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const organization = await identity(c).getOrganization();
      if (organization?.slackTeamId !== parsed.output.workspaceId) throw new AuthorizationError();
      const configStore = store(c);
      const agent = await configStore.getAgent(c.req.param('id'));
      requireAgentEdit(principal, agent);
      const source = parsed.output.api ?? parsed.output.mcp!;
      const policy: ConnectionAccountPolicy = parsed.output.api
        ? {
            kind: 'api' as const,
            allowedHosts: [...parsed.output.api.allowedHosts],
            pathPrefixes: [...parsed.output.api.pathPrefixes],
            headerName: parsed.output.api.headerName,
            ...(parsed.output.api.headerValuePrefix
              ? { headerValuePrefix: parsed.output.api.headerValuePrefix }
              : {}),
            allowedMethods: [...parsed.output.api.allowedMethods],
            authMode: parsed.output.api.authMode ?? 'credential' as const,
            ...(parsed.output.api.oauthProvider
              ? { oauthProvider: parsed.output.api.oauthProvider }
              : {}),
            ...(parsed.output.api.oauthScopes
              ? { oauthScopes: [...parsed.output.api.oauthScopes] }
              : {}),
            ...(parsed.output.api.oauthAppType
              ? { oauthAppType: parsed.output.api.oauthAppType }
              : {}),
            ...(parsed.output.api.presetId ? { presetId: parsed.output.api.presetId } : {}),
            ...(parsed.output.api.guide ? { guide: parsed.output.api.guide } : {}),
            // A custom sign-in's app is entered on the setup page its Sign in hands off to, which checks at this read.
            ...(parsed.output.api.oauthProvider === 'custom' && parsed.output.api.oauthServer
              ? {
                  oauthServer: { ...parsed.output.api.oauthServer },
                  ...(parsed.output.api.oauthGrant ? { oauthGrant: parsed.output.api.oauthGrant } : {}),
                  ...(parsed.output.checkPath !== undefined
                    ? { checkRequest: { method: 'GET' as const, path: parsed.output.checkPath } }
                    : {}),
                }
              : {}),
          }
        : {
            kind: 'mcp' as const,
            url: parsed.output.mcp!.url,
            transport: parsed.output.mcp!.transport,
            authMode: parsed.output.mcp!.authMode,
            headerNames: [...parsed.output.mcp!.headerNames],
            ...(parsed.output.mcp!.credentialHeaderName
              ? { credentialHeaderName: parsed.output.mcp!.credentialHeaderName }
              : {}),
            ...(parsed.output.mcp!.credentialValuePrefix
              ? { credentialValuePrefix: parsed.output.mcp!.credentialValuePrefix }
              : {}),
            ...(parsed.output.mcp!.credentialOptional
              ? { credentialOptional: true }
              : {}),
            discoveredTools: parsed.output.mcp!.discoveredTools.map((tool) => ({
              name: tool.name,
              ...(tool.title ? { title: tool.title } : {}),
              ...(tool.description ? { description: tool.description } : {}),
              ...(tool.readOnlyHint !== undefined ? { readOnlyHint: tool.readOnlyHint } : {}),
            })),
            allowedTools: [...parsed.output.mcp!.allowedTools],
            ...(parsed.output.mcp!.toolPolicies ? { toolPolicies: parsed.output.mcp!.toolPolicies } : {}),
            ...(parsed.output.mcp!.oauthScope ? { oauthScope: parsed.output.mcp!.oauthScope } : {}),
            ...(parsed.output.mcp!.presetId ? { presetId: parsed.output.mcp!.presetId } : {}),
            ...(parsed.output.mcp!.guide ? { guide: parsed.output.mcp!.guide } : {}),
          };
      if (policy.kind === 'mcp' && isMcpToolReviewRequired(policy)) {
        if (policy.transport !== 'streamable-http' || policy.authMode !== 'oauth' || policy.headerNames.length) return invalidRequest(c);
        if (isMetaAdsMcpConnection(policy)) {
          if (policy.url !== META_ADS_MCP_SERVER_URL) return invalidRequest(c);
          if (!(await getConfiguredMcpOAuthClient(policy.url, settings(c)))) return c.json({ error: 'oauth_configuration_required', message: 'An administrator must configure the Meta App ID in Settings → Connectors before adding this connection.' }, 409);
          const oauthScope = resolveConfiguredMcpOAuthScope(policy.url, policy.oauthScope);
          if (!oauthScope) return invalidRequest(c);
          policy.oauthScope = oauthScope;
        } else if (isBugsnagMcpConnection(policy)) {
          if (policy.url !== BUGSNAG_MCP_SERVER_URL) return invalidRequest(c);
          policy.oauthScope = 'api';
        }
        policy.toolAccessMode = 'review';
        policy.discoveredTools = [];
        policy.allowedTools = [];
        policy.toolPolicies = {};
      }
      // A custom API's form takes one URL, which becomes its host and path prefix; a GET of it is the connection's check.
      const typedUrl = policy.kind === 'api' && policy.authMode === 'credential' && !policy.presetId &&
          policy.allowedMethods.some((method) => method.toUpperCase() === 'GET')
        ? connectionCheckUrl(policy)
        : undefined;
      if (policy.kind === 'api' && typedUrl !== undefined) {
        policy.checkRequest = { method: 'GET', path: new URL(typedUrl).pathname };
      }
      const { credential } = parsed.output;
      // A typed key follows the one save rule (connection-key-replacement.ts): ready on a 2xx, otherwise saved
      // unused beside its reason. A catalog API keeps its own rule until the catalog gives it a read to check.
      const typedKey = credential !== undefined && (policy.kind === 'api'
        ? policy.authMode === 'credential' && !policy.presetId
        : policy.authMode !== 'oauth' && !isMcpToolReviewRequired(policy) && nativeCredentialRequired(policy));
      // A server that needs no key lists its tools here, so what the connection stores is what the server offers now.
      if (policy.kind === 'mcp' && policy.authMode !== 'oauth' && !isMcpToolReviewRequired(policy) &&
          !nativeCredentialRequired(policy)) {
        const header = policy.credentialHeaderName;
        const listed = await checkMcpListing({
          id: parsed.output.mcp!.id,
          url: policy.url,
          transport: policy.transport,
          headers: credential !== undefined && header ? { [header]: (policy.credentialValuePrefix ?? '') + credential } : {},
          grantedTools: policy.allowedTools,
        }, { ...options.connectionCheck, discoverMcp });
        if (listed.kind !== 'ok') {
          return c.json({ error: 'mcp_unavailable', message: listed.reason.summary, reason: listed.reason.code }, 422);
        }
        Object.assign(policy, withListing(policy, listed.listing, Date.now()), {
          allowedTools: allowedToolsAfterMcpDiscovery(policy, listed.listing.tools),
        });
      }
      const check = policy.kind === 'api' && policy.authMode === 'credential' && credential && !typedKey
        ? await checkConnection(
            { kind: 'api', connection: policy, credential },
            options.connectionCheck,
          )
        : undefined;
      if (check?.kind === 'key_rejected') {
        return c.json({
          error: 'key_rejected',
          message: `${new URL(check.url).host} rejected this token. ` + (parsed.output.api?.presetId
            ? 'Check the token, then save again.'
            : 'Check the token, and the token header and prefix under Advanced, then save again.'),
        }, 422);
      }
      const service = connectionAccounts(c);
      const created = await service.createForAgent({
        principal,
        agentId: agent.id,
        workspaceId: parsed.output.workspaceId,
        ownerKind: parsed.output.ownerKind,
        providerId: parsed.output.providerId,
        label: parsed.output.label,
        ...(parsed.output.purpose ? { purpose: parsed.output.purpose } : {}),
        ...(source.identity ? {
          identity: {
            ...(source.identity.workspaceName
              ? { workspaceName: source.identity.workspaceName }
              : {}),
            ...(source.identity.accountName
              ? { accountName: source.identity.accountName }
              : {}),
          },
        } : {}),
        policy,
        ...(typedKey ? { pendingSetup: true } : credential ? { credential } : {}),
        allowedCapabilities: policy.kind === 'mcp' && isMcpToolReviewRequired(policy) ? [] : parsed.output.allowedCapabilities ?? [],
      });
      const { binding } = created;
      let { account } = created;
      let keyNotInUse: { reason: string; message: string } | undefined;
      if (typedKey) {
        const telemetry = productTelemetry(c);
        const keys = await import('./connection-key-replacement.ts');
        // The connection exists now, so a key save that fails answers with it, never as if nothing were created.
        const saved = await keys.saveAwaitedKey({
          editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId },
          stores: {
            config: store(c),
            settings: settings(c),
            platformEnv: c.env as PlatformEnv | undefined,
            ...(telemetry ? { productTelemetry: telemetry } : {}),
          },
          account,
          binding,
          credential: credential!,
          ...(policy.kind === 'api' && parsed.output.checkPath !== undefined ? { checkPath: parsed.output.checkPath } : {}),
          ...(options.connectionCheck ? { connectionCheck: options.connectionCheck } : {}),
          discoverMcp,
        }).catch((error: unknown) => {
          console.error('[chickpea] Admin create saved the connection but not its key:', error instanceof Error ? error.name : 'unknown');
          return undefined;
        });
        if (!saved) {
          keyNotInUse = { reason: 'not_saved', message: 'Chickpea saved the connection, but not its key. Enter it with Set up on its row.' };
        } else {
          account = saved.account;
          if (saved.kind === 'pending') {
            keyNotInUse = { reason: saved.reason.code, message: `${keys.KEY_SAVED_NOT_IN_USE} ${saved.reason.summary}` };
          }
        }
      }
      const { secretRefId: _secretRefId, ...safeAccount } = account;
      return c.json({
        account: safeAccount,
        binding,
        ...(check ? { check: { kind: check.kind, ...(check.status === undefined ? {} : { status: check.status }) } } : {}),
        ...(typedKey && policy.kind === 'api' && !keyNotInUse
          ? { check: { kind: checkSendsNothing(policy) ? 'inconclusive' : 'ok' } } : {}),
        ...(keyNotInUse ? { keyNotInUse } : {}),
      }, 201);
    } catch (error) {
      if (error instanceof ConnectionAccountRevisionConflictError) {
        return c.json({ error: 'revision_conflict', message: 'This connection changed. Reload it before saving the credential.' }, 409);
      }
      if (error instanceof ConfiguredMcpOAuthClientError && error.code === 'invalid_scope') return invalidRequest(c, error.message);
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      return internalError(c, error);
    }
  });

  app.put('/admin/api/agents/:agentId/connections/:connectionAccountId/mcp/authentication', async (c) => {
    const parsed = v.safeParse(v.object({
      expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
      authMode: v.literal('oauth'),
    }), await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const { account } = await managedConnectionAccount(c, c.req.param('agentId'), c.req.param('connectionAccountId'));
      if (account.policy.kind !== 'mcp' || account.policy.presetId || account.policy.authMode === 'oauth' || account.lifecycle === 'revoked') {
        return c.json({ error: 'authentication_change_unavailable' }, 409);
      }
      const {
        credentialHeaderName: _header, credentialValuePrefix: _prefix, credentialOptional: _optional, pendingKey: _pendingKey,
        toolsListed: _toolsListed, ...oauthPolicy
      } = account.policy;
      const updated = await switchConnectionAccountToSignIn(store(c), account, {
        ...oauthPolicy, authMode: 'oauth', headerNames: [], discoveredTools: [], allowedTools: [],
      }, parsed.output.expectedRevision, { kind: 'member', membershipId: principalByContext.get(c)!.membershipId });
      // A sign-in never inherits a key, in use or not. The write is fenced first, so a stale request deletes nothing.
      await tombstoneConnectionAccountSecret(account.secretRefId, c.env as PlatformEnv | undefined, settings(c), { agentId: c.req.param('agentId'), editor: { kind: 'member', membershipId: principalByContext.get(c)!.membershipId } });
      return c.json({ account: toConnectionAccountView(updated) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ConnectionAccountRevisionConflictError) return c.json({ error: 'revision_conflict' }, 409);
      return internalError(c, error);
    }
  });

  app.put('/admin/api/agents/:agentId/connections/:connectionAccountId/credential', async (c) => {
    const parsed = v.safeParse(v.pipe(v.object({
      expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
      credential: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(32_768))),
      // HTTP Basic's two fields, which Chickpea composes into the one key; a key taken as the username has no password.
      username: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(8_192))),
      password: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(8_192))),
      // Each key part's value, in part order, for a connection that sends two or more keys together.
      keyParts: v.optional(v.pipe(
        v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(16_384))),
        v.minLength(2),
        v.maxLength(4),
      )),
      // The read endpoint to check an API key at, when the stored check can't tell.
      checkPath: v.optional(checkPathSchema),
    }), v.check((input) => [input.credential, input.username, input.keyParts].filter((given) => given !== undefined).length === 1 &&
      (input.password === undefined || input.username !== undefined), 'a credential, a username and password, or key parts')), await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const agentId = c.req.param('agentId');
      const connectionAccountId = c.req.param('connectionAccountId');
      const { account, binding } = await managedConnectionAccount(c, agentId, connectionAccountId);
      const keys = await import('./connection-key-replacement.ts');
      const replaces = keys.replacesConnectionKey(account);
      if (!binding || (!replaces && !keys.awaitsTypedKey(account))) {
        throw new ConnectionCredentialEntryUnavailableError(`Connection account ${account.id} is not waiting for a credential`);
      }
      if (account.revision !== parsed.output.expectedRevision) {
        throw new ConnectionAccountRevisionConflictError(account.id, parsed.output.expectedRevision, account.revision);
      }
      let credential: TypedKey | undefined = parsed.output.credential;
      if (parsed.output.keyParts !== undefined) {
        // Only a connection that sends that many key parts takes them.
        const { keyPartsOf } = await import('../connections/key-sending.ts');
        const { policy } = account;
        const parts = policy.kind === 'managed' ? undefined : keyPartsOf(policy);
        if (parts?.length !== parsed.output.keyParts.length) {
          return invalidRequest(c, 'This connection changed. Reload it before saving the credential.');
        }
        if (parsed.output.keyParts.some((value) => /[\u0000-\u001f\u007f]/.test(value))) {
          return invalidRequest(c, 'Enter each value on one line.');
        }
        credential = parsed.output.keyParts;
      }
      if (parsed.output.username !== undefined) {
        // Only a connection that sends HTTP Basic takes them; nothing is sent for a problem the form can fix.
        const { basicFieldsProblem, composeBasicCredential, keySendingOf } = await import('../connections/key-sending.ts');
        const { policy } = account;
        if (policy.kind === 'managed' || keySendingOf(policy).kind !== 'basic') {
          return invalidRequest(c, 'This connection takes one key, not a username and password.');
        }
        const basic = { username: parsed.output.username, password: parsed.output.password ?? '' };
        const problem = basicFieldsProblem(basic);
        if (problem) return invalidRequest(c, problem.message);
        credential = composeBasicCredential(basic);
      }
      if (credential === undefined || (typeof credential === 'string' && credential.length > 32_768)) return invalidRequest(c);
      if (account.policy.kind === 'mcp' && typeof credential === 'string') {
        // A server URL that holds the secret is taken only on the connection's own server, and says why when it isn't.
        const { keySendingOf } = await import('../connections/key-sending.ts');
        if (keySendingOf(account.policy).kind === 'server_url') {
          const { admitServerUrl } = await import('../connections/server-url.ts');
          const admitted = admitServerUrl(credential, account.policy.url);
          if (!admitted.ok) return invalidRequest(c, admitted.message);
          credential = admitted.url;
        }
      }
      const telemetry = productTelemetry(c);
      const form = {
        editor: { kind: 'member' as const, membershipId: principalByContext.get(c)!.membershipId },
        stores: {
          config: store(c),
          settings: settings(c),
          platformEnv: c.env as PlatformEnv | undefined,
          ...(telemetry ? { productTelemetry: telemetry } : {}),
        },
        account,
        binding,
        credential,
        ...(parsed.output.checkPath === undefined ? {} : { checkPath: parsed.output.checkPath }),
        ...(options.connectionCheck ? { connectionCheck: options.connectionCheck } : {}),
        discoverMcp,
        identifyMcp,
      };
      // Set up: ready on a 2xx, otherwise saved unused beside its reason, which the connection's row shows too.
      if (!replaces) {
        const saved = await keys.saveAwaitedKey(form);
        if (saved.kind === 'ready') return c.json({ account: toConnectionAccountView(saved.account) });
        return c.json({
          error: 'key_not_in_use',
          message: `${keys.KEY_SAVED_NOT_IN_USE} ${saved.reason.summary}`,
          reason: saved.reason.code,
          account: toConnectionAccountView(saved.account),
        }, 422);
      }
      // Replace key: a connection that already works keeps its key unless the new one passes its check.
      const replaced = await keys.replaceConnectionKey(form);
      if (!replaced.replaced) {
        return c.json({
          error: 'key_not_replaced',
          message: `${replaced.reason.summary} ${keys.CURRENT_KEY_KEPT}`,
          reason: replaced.reason.code,
        }, 422);
      }
      return c.json({ account: toConnectionAccountView(replaced.account) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      const message = 'This connection changed. Reload it before saving the credential.';
      if (error instanceof ConnectionAccountRevisionConflictError) return c.json({ error: 'revision_conflict', message }, 409);
      if (error instanceof ConnectionCredentialEntryUnavailableError) return c.json({ error: 'credential_entry_unavailable', message }, 409);
      if (error instanceof ConnectionKeyShapeUnsupportedError) {
        const { keyShapeUnsupportedReason } = await import('../connections/connection-reason.ts');
        const reason = keyShapeUnsupportedReason(undefined);
        return c.json({ error: 'key_not_saved', message: reason.summary, reason: reason.code }, 422);
      }
      return internalError(c, error);
    }
  });

  // Edit a connection in place by the Agent edit's own rules: a change to where its key goes drops the key, and a
  // change to how the key is sent checks the saved key again first (management/saved-key-check.ts).
  app.put('/admin/api/agents/:agentId/connections/:connectionAccountId/settings', async (c) => {
    const parsed = v.safeParse(connectionSettingsSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const { expectedRevision, label, guide, checkPath, api, mcp } = parsed.output;
    try {
      const agentId = c.req.param('agentId');
      const { principal, account, binding } = await managedConnectionAccount(c, agentId, c.req.param('connectionAccountId'));
      const { policy } = account;
      const custom = (policy.kind === 'api' || policy.kind === 'mcp') && !policy.presetId;
      // A custom API's key settings are Admin's to edit only while one header carries one key to every host and path.
      const oneHeader = policy.kind === 'api' && policy.authMode === 'credential' && !policy.keySending && !policy.hostPaths;
      const keyedServer = policy.kind === 'mcp' && policy.authMode !== 'oauth' &&
        (policy.authMode === 'bearer' || policy.credentialHeaderName !== undefined);
      // A reviewed connector (Meta Ads, BugSnag) changes only through its own review, as the management service holds it.
      if (!binding || !isNativeAccount(account) || account.lifecycle === 'revoked' ||
          (policy.kind === 'mcp' && isMcpToolReviewRequired(policy)) ||
          (api && !(custom && oneHeader)) ||
          (mcp && !(custom && keyedServer)) ||
          // A catalog API takes a read path too, as update_connection's checkPath does; the path stays inside it.
          (checkPath !== undefined && !(policy.kind === 'api' && policy.authMode === 'credential'))) {
        return c.json({ error: 'connection_edit_unavailable', message: 'This connection can\'t change these settings.' }, 409);
      }
      if (account.revision !== expectedRevision) {
        throw new ConnectionAccountRevisionConflictError(account.id, expectedRevision, account.revision);
      }
      const configStore = store(c);
      const connections = agentConnections(
        await configStore.listConnectionAccounts(account.workspaceId),
        await configStore.listAgentConnectionBindings(agentId),
        principal.membershipId,
      );
      const lane = account.policy.kind === 'api' ? 'api' : 'mcp';
      const id = resolveAgentConnectionId(connections, lane, account.id);
      if (id === undefined) throw new AuthorizationError();
      // An absent guide keeps the stored one; an empty one removes it.
      const named = { displayName: label, ...(guide === undefined ? {} : { guide }) };
      // The write rules name a connection by its id, which is the account's own id when two share a provider.
      const refused = (problem: string) => invalidRequest(c, problem.replace(`Connection ${id} `, `${label} `));
      let desired: Parameters<typeof agentConnectionWrites>[1];
      if (lane === 'api') {
        const edited = (connection: ApiConnectionConfig): ApiConnectionConfig => {
          if (!api) return { ...connection, ...named };
          const { headerValuePrefix: _stored, ...rest } = connection;
          const { headerValuePrefix, ...scope } = api;
          // An empty prefix is no prefix, as Admin's create form stores it.
          return { ...rest, ...named, ...scope, ...(headerValuePrefix ? { headerValuePrefix } : {}) };
        };
        const written = connections.apiConnections.map((connection) =>
          managementApiConnection(connection.id === id ? edited(connection) : connection));
        const after = apiConnectionsAfterWrite(connections.apiConnections, written);
        const previous = connections.apiConnections.find((connection) => connection.id === id)!;
        const next = after.find((connection) => connection.id === id)!;
        // Admin lets a Team and a Personal connection cover the same URLs on one Agent, so only an edit that
        // moves this connection is held to the overlap rule, against each connection beside it.
        const overlaps = !sameApiCredentialDestination(previous, next) &&
          after.some((other) => other.id !== id && hasOverlappingConnections([next, other]));
        const problem = apiConnectionsShapeProblem([next]) ?? (overlaps ? OVERLAPPING_CONNECTIONS_ERROR : undefined) ??
          headerValuePrefixProblem(written, connections.apiConnections);
        if (problem) return refused(problem);
        desired = { apiConnections: after };
      } else {
        const shape = mcp && mcpKeyShape(mcp.keyHeader, mcp.keyPrefix);
        const written = connections.mcpServers.map((server) => server.id !== id
          ? managementMcpConnection(server)
          : {
              ...managementMcpConnection({ ...server, ...named, ...shape }),
              ...(shape?.credentialValuePrefix === undefined ? {} : { credentialValuePrefix: shape.credentialValuePrefix }),
            });
        const servers = mcpConnectionsAfterWrite(connections.mcpServers, written);
        const problem = mcpConnectionsWriteProblem(servers) ??
          headerValuePrefixProblem(mcpKeyPrefixes(servers), mcpKeyPrefixes(connections.mcpServers));
        if (problem) return refused(problem);
        desired = { mcpServers: servers };
      }
      const planned = agentConnectionWrites(connections, desired, 'destination')
        .filter((write) => write.kind === 'update' && write.entry.account.id === account.id);
      const env = c.env as PlatformEnv | undefined;
      // The first check of each key is the one under the new settings; its reason is the one to show.
      const checked = new Map<string, SavedKeyCheckResult>();
      const savedKeys = await import('../management/saved-key-check.ts');
      const { writes } = await savedKeys.checkedKeyShapes({
        writes: planned,
        connections,
        checkPath: checkPath === undefined ? undefined : { connectionId: id, path: checkPath },
        check: async (input) => {
          const result = await savedKeys.checkSavedKey(input, {
            ...(env ? { env } : {}),
            settings: settings(c),
            ...(options.connectionCheck ? { connectionCheck: options.connectionCheck } : {}),
            discoverMcp,
          });
          if (!checked.has(input.account.id)) checked.set(input.account.id, result);
          return result;
        },
        mayManage: (candidate) => canManageOwnedResource(principal, candidate),
        revisionOf: async (candidate) => (await configStore.listConnectionAccounts(candidate.workspaceId))
          .find(({ id: candidateId }) => candidateId === candidate.id)?.revision,
      }).catch((error: unknown) => {
        if (!(error instanceof AgentWriteRuleError)) throw error;
        return { writes: undefined };
      });
      if (!writes) {
        const result = checked.get(account.id);
        return c.json({
          error: 'key_check_failed',
          message: ['Nothing changed.', result?.kind === 'fails' ? result.reason.summary : undefined,
            'The connection keeps the settings its key works with.'].filter(Boolean).join(' '),
        }, 422);
      }
      const [write] = writes;
      if (!write || write.kind !== 'update') return c.json({ account: toConnectionAccountView(account, binding) });
      const updated = await connectionAccounts(c).updateForAgent({
        principal,
        agentId,
        connectionAccountId: account.id,
        expectedRevision: account.revision,
        label: write.label,
        policy: write.policy,
        ...(write.identity ? { identity: write.identity } : {}),
        resetCredential: write.resetCredential,
        ...('promote' in write && write.promote ? { promote: true } : {}),
      });
      const result = checked.get(account.id);
      return c.json({
        account: toConnectionAccountView(updated, binding),
        ...(write.resetCredential && nativeCredentialRequired(write.policy) ? { keyDropped: true } : {}),
        ...(result && result.kind !== 'no_key' ? { keyCheck: result.kind === 'works' ? 'works' : 'fails' } : {}),
        ...(result?.kind === 'fails' ? { message: result.reason.summary } : {}),
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ConnectionAccountRevisionConflictError) {
        return c.json({ error: 'revision_conflict', message: 'This connection changed. Reload it before saving.' }, 409);
      }
      return internalError(c, error);
    }
  });

  app.put('/admin/api/agents/:agentId/connections/:connectionAccountId/mcp/tools', async (c) => {
    const parsed = v.safeParse(v.object({
      expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
      allowedTools: v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(256))), v.maxLength(MAX_MCP_TOOLS)),
      toolPolicies: v.optional(mcpToolPoliciesSchema),
      approvedAccountIds: v.optional(v.pipe(v.array(v.pipe(v.string(), v.trim(), v.regex(/^(?:act_)?[0-9]{1,32}$/))), v.maxLength(50))),
    }), await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const { account, binding } = await managedConnectionAccount(
        c, c.req.param('agentId'), c.req.param('connectionAccountId'),
      );
      if (account.policy.kind !== 'mcp' || (account.policy.presetId && !isMcpToolReviewRequired(account.policy)) || account.lifecycle !== 'ready') {
        return c.json({ error: 'connection_not_ready' }, 409);
      }
      // Outside review mode a granted tool the server doesn't list now stays choosable: keeping it never widens the grant.
      const offered = new Set([...(isMetaAdsMcpConnection(account.policy)
        ? metaAdsOfferedTools(account.policy.discoveredTools) : account.policy.discoveredTools).map((tool) => tool.name),
        ...(isMcpToolReviewRequired(account.policy) ? [] : account.policy.allowedTools)]);
      const ceiling = binding?.allowedCapabilities ?? [];
      const allowedTools = [...new Set(parsed.output.allowedTools)];
      if (allowedTools.some((tool) => !offered.has(tool) || (ceiling.length > 0 && !ceiling.includes(tool)))) {
        return c.json({ error: 'invalid_tool_selection' }, 400);
      }
      if (parsed.output.toolPolicies && Object.keys(parsed.output.toolPolicies).some((tool) => !allowedTools.includes(tool))) {
        return c.json({ error: 'invalid_tool_policy' }, 400);
      }
      if (isMetaAdsMcpConnection(account.policy) &&
          (account.policy.authMode !== 'oauth' ||
            account.policy.oauthScope !== META_ADS_OAUTH_MANAGEMENT_SCOPE) &&
          allowedTools.some((tool) => metaAdsToolEffect(tool) === 'write')) {
        return c.json({
          error: 'invalid_tool_selection',
          message: 'Reconnect with Reporting and editing access before selecting tools that may change ads.',
        }, 400);
      }
      const compiled = isMetaAdsMcpConnection(account.policy)
        ? compileMetaAdsToolAccess({ discoveredTools: account.policy.discoveredTools, requestedTools: allowedTools, approvedAccountIds: parsed.output.approvedAccountIds ?? [] })
        : isBugsnagMcpConnection(account.policy)
          ? compileBugsnagToolAccess({ discoveredTools: account.policy.discoveredTools, requestedTools: allowedTools })
          : undefined;
      // The editor sends only the allowed tools; a tool it dis-allows or allows again loses its mark, never its limits.
      const toolPolicies = compiled?.toolPolicies ?? parsed.output.toolPolicies ??
        (account.policy.toolPolicies && keptToolPolicies(account.policy, allowedTools));
      const updated = await store(c).putConnectionAccount({
        ...account, policy: { ...account.policy, allowedTools, ...(toolPolicies ? { toolPolicies } : {}) },
      }, parsed.output.expectedRevision, { kind: 'member', membershipId: principalByContext.get(c)!.membershipId });
      return c.json({ account: toConnectionAccountView(updated) });
    } catch (error) {
      if (error instanceof MetaAdsAccessPolicyError || error instanceof BugsnagAccessPolicyError) return c.json({ error: 'invalid_tool_selection', message: error.message }, 400);
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ConnectionAccountRevisionConflictError) return c.json({ error: 'revision_conflict', message: 'This connection changed. Reload it before saving tool access.' }, 409);
      return internalError(c, error);
    }
  });

  // Refresh tools on a reviewed connector's picker: its tools listed again with its saved sign-in or key, and its
  // grant kept by its review's rule (management/reviewed-tools.ts). The picker says what that removes before it runs.
  app.post('/admin/api/agents/:agentId/connections/:connectionAccountId/mcp/refresh', async (c) => {
    const parsed = v.safeParse(v.object({ expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)) }), await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const agentId = c.req.param('agentId');
      const { principal, account, binding } = await managedConnectionAccount(c, agentId, c.req.param('connectionAccountId'));
      if (account.policy.kind !== 'mcp' || !isMcpToolReviewRequired(account.policy) || account.lifecycle !== 'ready' || !binding) {
        return c.json({ error: 'connection_not_ready' }, 409);
      }
      if (account.revision !== parsed.output.expectedRevision) {
        return c.json({ error: 'revision_conflict', message: 'This connection changed. Reload it before refreshing its tools.' }, 409);
      }
      const [{ listManagedMcpTools }, { reviewedToolsPolicy }] = await Promise.all([
        import('../management/discovery.ts'),
        import('../management/reviewed-tools.ts'),
      ]);
      const { policy, note } = await reviewedToolsPolicy({
        entry: { account: { ...account, policy: account.policy }, binding },
        change: { refresh: true },
        now: Date.now(),
        list: async (grantedTools) => {
          const listed = await listManagedMcpTools({
            agentId,
            connectionId: account.id,
            grantedTools,
            actor: { workspaceId: account.workspaceId, actorMembershipId: principal.membershipId },
            config: store(c),
            identity: identity(c),
            settings: settings(c),
            ...(c.env ? { env: c.env as PlatformEnv } : {}),
            ...(options.mcpGuardedFetch ? { createGuardedFetch: options.mcpGuardedFetch } : {}),
          });
          // Admin shows the reason alone; the next step in `message` is written for the plugin's model.
          return listed.ok || !listed.summary ? listed : { ok: false, message: listed.summary };
        },
      });
      // Only the tool fields change: how the key is sent (keySending, hostPaths and the fields beside them) stays as stored.
      const { discoveredTools, toolsListed, allowedTools, toolPolicies } = policy;
      const updated = await store(c).putConnectionAccount({
        ...account,
        policy: { ...account.policy, discoveredTools, allowedTools, ...(toolsListed ? { toolsListed } : {}), ...(toolPolicies ? { toolPolicies } : {}) },
      }, account.revision, { kind: 'member', membershipId: principalByContext.get(c)!.membershipId });
      return c.json({ account: toConnectionAccountView(updated), ...(note ? { notice: note } : {}) });
    } catch (error) {
      if (error instanceof AgentWriteRuleError || error instanceof ManagementError) {
        return c.json({ error: 'tools_not_refreshed', message: error.message }, 400);
      }
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ConnectionAccountRevisionConflictError) return c.json({ error: 'revision_conflict', message: 'This connection changed. Reload it before refreshing its tools.' }, 409);
      return internalError(c, error);
    }
  });

  app.put('/admin/api/agents/:agentId/connections/:connectionAccountId/managed/capabilities', async (c) => {
    const parsed = v.safeParse(v.object({
      expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
      allowedCapabilities: v.pipe(
        v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
        v.maxLength(128),
      ),
    }), await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const agentId = c.req.param('agentId');
      const { principal, account } = await managedConnectionAccount(c, agentId, c.req.param('connectionAccountId'));
      const service = connectionAccounts(c);
      const updated = await service.setManagedCapabilities({
        principal, agentId, connectionAccountId: account.id, ...parsed.output,
      });
      return c.json({
        account: await service.view(updated.account),
        binding: toAgentConnectionBindingView(updated.binding),
      });
    } catch (error) {
      if (error instanceof ManagedCapabilityChoiceError) {
        return error.code === 'unavailable'
          ? c.json({ error: 'connection_not_ready', message: 'This connection is not ready. Reload it to see what it needs.' }, 409)
          : c.json({
              error: 'invalid_tool_selection',
              message: error.code === 'empty'
                ? 'Choose at least one tool. To stop this Agent from using the account, disconnect it.'
                : 'This account does not allow one of the chosen tools. Reload it and try again.',
            }, 400);
      }
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof ConnectionAccountRevisionConflictError || error instanceof ManagedSignInGroupConflictError) {
        return c.json({ error: 'revision_conflict', message: 'This connection changed. Reload it before saving tool access.' }, 409);
      }
      return internalError(c, error);
    }
  });

  app.delete('/admin/api/agents/:id/connections/:connectionAccountId', async (c) => {
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const service = await resolvedConnectionAccounts(c);
      const managedAccount = await service.getForManagement(
        principal,
        c.req.param('connectionAccountId'),
      );
      requirePermission(
        principal,
        managedAccount.ownerKind === 'team'
          ? 'connection.create_team'
          : 'connection.create_personal',
      );
      const account = await service.disconnectForAgent({
        principal,
        agentId: c.req.param('id'),
        connectionAccountId: c.req.param('connectionAccountId'),
      });
      return c.json({ account: toConnectionAccountView(account) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      const managed = managedDisconnectFailure(c, error);
      if (managed) return managed;
      if (error instanceof ConnectionScheduleConflictError) return c.json({
        error: 'connection_schedule_changed',
        message: error.message,
      }, 409);
      return internalError(c, error);
    }
  });

  // Website logins: metadata + per-Agent grants. Secrets are written once,
  // encrypted, and never returned by any of these routes.
  const websiteLoginSettings = (c: Context): SettingsStore =>
    options.websiteLogins?.store ?? settings(c);
  const websiteLoginWriteDependencies = (c: Context): WebsiteLoginDependencies | undefined =>
    options.websiteLogins ??
    // Injected plain settings (route unit tests) never pair with a keyring
    // implicitly; only an explicit realm or production state may.
    (options.settings ? undefined : websiteLoginDependencies(c.env as PlatformEnv | undefined));

  app.get('/admin/api/agents/:id/website-logins', async (c) => {
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const agent = await store(c).getAgent(c.req.param('id'));
      // Same visibility gate as the Agent's Connections GET (and the Agents
      // list): anyone who can see this Agent in Admin may read its website
      // logins. The list is metadata only; widening access is gated separately.
      if (!canEditAgent(principal, agent)) throw new AuthorizationError();
      const logins = await listWebsiteLogins(websiteLoginSettings(c));
      return c.json({ logins: projectAgentWebsiteLogins(agent.websiteLogins, logins) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:id/website-logins', async (c) => {
    const parsed = v.safeParse(websiteLoginCreateSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const input = parsed.output;
    if (input.method === 'credentials' && input.password === undefined) {
      return invalidRequest(c, 'Enter the password for this website.');
    }
    if (input.method === 'handoff' &&
        (input.password !== undefined || input.totpSeed !== undefined)) {
      return invalidRequest(c);
    }
    const agentId = c.req.param('id');
    let created: WebsiteLogin | undefined;
    let deps: WebsiteLoginDependencies | undefined;
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const agent = await store(c).getAgent(agentId);
      requireAgentEdit(principal, agent);
      if (!canManageWebsiteLogin(principal)) {
        return c.json({ error: 'forbidden', message: WEBSITE_LOGIN_ADMIN_ONLY }, 403);
      }
      if ((agent.websiteLogins ?? []).length >= 50) {
        return c.json({ error: 'website_login_limit', message: 'This Agent already has 50 website logins.' }, 409);
      }
      deps = websiteLoginWriteDependencies(c);
      if (!deps) return c.json({ error: 'website_logins_unavailable' }, 503);
      created = await createWebsiteLogin(deps, {
        host: input.host,
        label: input.label,
        ownerKind: 'team',
        createdByMembershipId: principal.membershipId,
        method: input.method,
        ...(input.username !== undefined ? { username: input.username } : {}),
        ...(input.password !== undefined ? { password: input.password } : {}),
        ...(input.totpSeed !== undefined ? { totpSeed: input.totpSeed } : {}),
      });
      const loginId = created.id;
      const grant: WebsiteLoginGrant = { loginId, level: input.level, enabled: true };
      let full = false;
      const updated = await updateAgentWebsiteLogins(store(c), agentId, principal.membershipId, (grants) => {
        if (grants.length >= 50) {
          full = true;
          return undefined;
        }
        return [...grants, grant];
      });
      if (full || !updated) throw new WebsiteLoginLimitError();
      const login = created;
      created = undefined;
      return c.json({ login: websiteLoginView(login, grant) }, 201);
    } catch (error) {
      // The Agent never received the grant, so the new login is unreachable:
      // remove it and its secret rather than leave an orphan behind.
      if (created && deps) {
        await deleteWebsiteLogin(deps, created.id).catch(() => undefined);
      }
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof WebsiteLoginInputError) {
        return c.json({ error: 'invalid_website_login', field: error.code }, 422);
      }
      if (error instanceof WebsiteLoginLimitError) {
        return c.json({ error: 'website_login_limit', message: error.message }, 409);
      }
      if (error instanceof WebsiteLoginStateError || error instanceof AgentRevisionConflictError) {
        return c.json({ error: 'website_login_conflict' }, 409);
      }
      return internalError(c, error);
    }
  });

  // Change what an Agent may do with one granted login. Any Agent editor may
  // lower it to checking only; raising it to actions needs an Owner or Admin.
  app.patch('/admin/api/agents/:id/website-logins/:loginId', async (c) => {
    const agentId = c.req.param('id');
    const loginId = c.req.param('loginId');
    if (!/^wl_[a-f0-9]{32}$/.test(loginId)) return invalidRequest(c);
    const parsed = v.safeParse(websiteLoginLevelSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const level = parsed.output.level;
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const agent = await store(c).getAgent(agentId);
      requireAgentEdit(principal, agent);
      if (!(agent.websiteLogins ?? []).some((grant) => grant.loginId === loginId)) {
        return c.json({ error: 'not_found' }, 404);
      }
      const logins = await listWebsiteLogins(websiteLoginSettings(c));
      const login = logins.find((candidate) => candidate.id === loginId);
      if (!login) return c.json({ error: 'not_found' }, 404);
      let changed: WebsiteLoginGrant | undefined;
      const updated = await updateAgentWebsiteLogins(store(c), agentId, principal.membershipId, (grants) => {
        const index = grants.findIndex((grant) => grant.loginId === loginId);
        if (index < 0) return undefined;
        const next = [...grants];
        next[index] = { ...grants[index]!, level };
        if (websiteLoginGrantWidensWithoutAuthority(principal, grants, next, logins)) {
          throw new AuthorizationError();
        }
        changed = next[index];
        return grants[index]!.level === level ? undefined : next;
      });
      const grant = changed ?? (updated?.websiteLogins ?? []).find((candidate) => candidate.loginId === loginId);
      if (!grant) return c.json({ error: 'not_found' }, 404);
      return c.json({ login: websiteLoginView(login, grant) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof AgentRevisionConflictError) {
        return c.json({ error: 'website_login_conflict' }, 409);
      }
      return internalError(c, error);
    }
  });

  app.delete('/admin/api/agents/:id/website-logins/:loginId', async (c) => {
    const agentId = c.req.param('id');
    const loginId = c.req.param('loginId');
    if (!/^wl_[a-f0-9]{32}$/.test(loginId)) return invalidRequest(c);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const { loginDeleted } = await removeAgentWebsiteLogin({
        principal,
        agentId,
        loginId,
        config: store(c),
        logins: websiteLoginSettings(c),
        deletion: () => websiteLoginWriteDependencies(c),
      });
      return c.json({ removed: true, loginDeleted });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError || error instanceof WebsiteLoginGrantNotFoundError) {
        return c.json({ error: 'not_found' }, 404);
      }
      if (error instanceof WebsiteLoginsUnavailableError) return c.json({ error: 'website_logins_unavailable' }, 503);
      if (error instanceof WebsiteLoginStateError || error instanceof AgentRevisionConflictError) {
        return c.json({ error: 'website_login_conflict' }, 409);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/connections/:connectionAccountId/revoke', async (c) => {
    const body = await readJson(c.req);
    if (!isRecord(body) || Object.keys(body).length > 0) return invalidRequest(c);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const service = await resolvedConnectionAccounts(c);
      const managedAccount = await service.getForManagement(
        principal,
        c.req.param('connectionAccountId'),
      );
      requirePermission(
        principal,
        managedAccount.ownerKind === 'team'
          ? 'connection.create_team'
          : 'connection.create_personal',
      );
      const account = await service.revoke({
        principal,
        connectionAccountId: managedAccount.id,
        onFailure: 'restore',
      });
      return c.json({ account: toConnectionAccountView(account) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      const managed = managedDisconnectFailure(c, error);
      if (managed) return managed;
      if (error instanceof ConnectionScheduleConflictError) return c.json({
        error: 'connection_schedule_changed',
        message: error.message,
      }, 409);
      return internalError(c, error);
    }
  });

  app.get('/admin/api/agents/:id/schedules', async (c) => {
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const agent = await store(c).getAgent(c.req.param('id'));
      requireAgentEdit(principal, agent);
      const config = store(c);
      const references = (await config.listAgentScheduleReferences(agent.id))
        .filter((reference) => reference.state !== 'archived');
      return c.json({
        schedules: (await Promise.all(references.map(async (reference) => {
          const routine = await routines(c).getRoutine(reference.scheduleId);
          if (!routine || routine.deletedAt !== null ||
              routine.workspaceId !== reference.workspaceId ||
              routine.channelId !== reference.channelId) return null;
          const direct = reference.destinationKind === 'direct_thread';
          if (direct && !ownsDirectSchedule(principal, routine, reference)) return null;
          const access = direct ? undefined : await routineContentAccess(c).resolve(routine);
          const readable = access === undefined || routineContentReadable(access);
          const channel = readable && !direct
            ? await config.getChannel(routine.workspaceId, routine.channelId)
            : undefined;
          const status = agentScheduleStatus(reference.state, routine.state);
          const actions = agentScheduleActions(readable, reference.state, routine.state);
          return {
            id: routine.id,
            name: readable ? routine.name : null,
            contentAccess: access ?? 'private',
            status,
            version: routine.version,
            cadence: readable
              ? {
                  triggerKind: routine.triggerKind,
                  scheduleInput: routine.scheduleInput,
                  timezone: routine.timezone,
                }
              : null,
            channelLabel: readable ? channel?.label ?? null : null,
            workspaceId: readable && !direct ? routine.workspaceId : null,
            channelId: readable && !direct ? routine.channelId : null,
            directMessage: direct,
            nextRunAt: routineUpcomingRunAt(routine),
            lastFinishedAt: routine.lastFinishedAt,
            actions,
          };
        }))).filter((schedule) => schedule !== null),
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:id/schedules/:scheduleId/control', async (c) => {
    if (!safeAdminMutationRequest(c)) return c.json({ error: 'cross_origin_denied' }, 403);
    const idempotencyKey = readAdminIdempotencyKey(c);
    if (!idempotencyKey) return c.json({ error: 'idempotency_key_required' }, 400);
    const parsed = v.safeParse(agentScheduleControlSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const config = store(c);
      const agent = await config.getAgent(c.req.param('id'));
      requireAgentEdit(principal, agent);
      const reference = await config.getAgentScheduleReference(c.req.param('scheduleId'));
      if (!reference || reference.agentId !== agent.id) {
        return c.json({ error: 'not_found' }, 404);
      }
      const state = routines(c);
      const routine = await state.getRoutine(reference.scheduleId);
      if (!routine || routine.workspaceId !== reference.workspaceId ||
          routine.channelId !== reference.channelId) {
        return c.json({ error: 'not_found' }, 404);
      }
      if (reference.destinationKind === 'direct_thread') {
        if (!ownsDirectSchedule(principal, routine, reference)) return c.json({ error: 'not_found' }, 404);
      } else if (!routineContentReadable(await routineContentAccess(c).resolve(routine))) {
        return c.json({ error: 'forbidden' }, 403);
      }

      const action = parsed.output.action;
      const operationKey = `admin:agent:${agent.id}:schedule:${routine.id}:${action}:${idempotencyKey}`;
      if (action === 'delete') {
        if (parsed.output.acknowledgeIrreversible !== true) return invalidRequest(c);
        const token = createHash('sha256').update(`agent-schedule-delete\0${operationKey}`).digest('hex');
        const draft = {
          action: 'delete' as const,
          routineId: routine.id,
          expectedVersion: parsed.output.expectedVersion,
        };
        const service = new RoutineService(state, {
          confirmationId: () => `rconfirm_admin_${createHash('sha256').update(operationKey).digest('hex').slice(0, 32)}`,
          token: () => token,
        });
        const previewHash = hashRoutineValue(JSON.stringify(draft));
        if (routine.deletedAt === null) {
          const existingConfirmation = await state.getConfirmation(hashRoutineValue(token));
          if (!existingConfirmation) {
            await service.createConfirmation({
              action: 'delete',
              actorId: principal.membershipId,
              actorClass: 'operator',
              workspaceId: routine.workspaceId,
              channelId: routine.channelId,
              routineId: routine.id,
              expectedVersion: parsed.output.expectedVersion,
            });
          }
        }
        const deleted = await service.confirm({
          token,
          actorId: principal.membershipId,
          workspaceId: routine.workspaceId,
          channelId: routine.channelId,
          previewHash,
          idempotencyKey: operationKey,
        }, { kind: 'member', membershipId: principalByContext.get(c)!.membershipId });
        return c.json({
          schedule: { id: deleted.id, status: 'deleted', version: deleted.version },
          irreversible: true,
        });
      }
      if (routine.deletedAt !== null || reference.state === 'archived') {
        return c.json({ error: 'not_found' }, 404);
      }
      if (action === 'resume') {
        const { scheduleRefusal } = await import('../routines/schedule-availability.ts');
        if (await scheduleRefusal(config, { action, actorMembershipId: principal.membershipId }, reference)) {
          return c.json({ error: 'routine_action_unavailable' }, 403);
        }
      }
      const expectedVersion = parsed.output.expectedVersion;
      if (expectedVersion === routine.version) {
        const allowed = agentScheduleActions(true, reference.state, routine.state);
        if (!allowed[action]) {
          return c.json({ error: 'routine_action_unavailable' }, 409);
        }
      }
      if (action === 'resume') {
        requireRoutineScheduling(
          options.routineCapability?.(c) ??
            resolveRoutineCapability({
              cloudflare: isCloudflareTarget(),
              nodeAvailable: nodeRoutineSchedulerAvailable(),
            }),
        );
      }
      const updated = await new RoutineService(state).control({
        routineId: routine.id,
        expectedVersion,
        action,
        actorId: principal.membershipId,
        actorClass: 'operator',
        reasonCode: 'admin_control',
        idempotencyKey: operationKey,
      }, { kind: 'member', membershipId: principalByContext.get(c)!.membershipId });
      return c.json({
        schedule: {
          id: updated.id,
          status: agentScheduleStatus(reference.state, updated.state),
          version: updated.version,
        },
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof RoutineStateError) {
        if (error.code === 'routine_not_found') return c.json({ error: 'not_found' }, 404);
        if (error.code === 'routine_version_conflict') {
          return c.json({ error: error.code, ...error.details }, 409);
        }
        console.warn({
          event: 'chickpea.admin.schedule_control_rejected',
          agentId: c.req.param('id'),
          scheduleId: c.req.param('scheduleId'),
          action: parsed.output.action,
          code: error.code,
          message: error.message,
        });
        return c.json({ error: error.code }, 400);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:id/schedules/:scheduleId/reassign', async (c) => {
    const parsed = v.safeParse(scheduleAuthorityReassignSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError('principal_required');
      const config = store(c);
      const agent = await config.getAgent(c.req.param('id'));
      requireAgentEdit(principal, agent);
      const current = await config.getAgentScheduleReference(c.req.param('scheduleId'));
      if (!current || current.agentId !== agent.id ||
          current.destinationKind === 'direct_thread') {
        return c.json({ error: 'not_found' }, 404);
      }
      if (current.revision !== parsed.output.expectedAuthorityRevision) {
        return c.json({ error: 'schedule_authority_conflict', currentRevision: current.revision }, 409);
      }
      // A Runs as grant is durable personal authority. An editor may take over
      // their own schedule, but cannot silently grant another member's identity
      // or personal connections. A future delegation flow must require that
      // target member's explicit acceptance.
      if (parsed.output.runsAsMembershipId !== principal.membershipId) {
        throw new AuthorizationError('forbidden');
      }
      const [membership, organization] = await Promise.all([
        identity(c).getMembership(parsed.output.runsAsMembershipId),
        identity(c).getOrganization(),
      ]);
      if (!membership || membership.status !== 'active' ||
          membership.organizationId !== organization?.id ||
          organization.slackTeamId !== current.workspaceId) {
        return c.json({ error: 'runs_as_unavailable' }, 409);
      }
      const reference = await reassignRoutineAgentAuthority({
        actorMembershipId: principal.membershipId,
        scheduleId: current.scheduleId,
        runsAsMembershipId: membership.id,
        ...(parsed.output.requiredConnectionAccountIds !== undefined
          ? { requiredConnectionAccountIds: parsed.output.requiredConnectionAccountIds }
          : {}),
        config,
        identity: identity(c),
      });
      const routine = await routines(c).getRoutine(current.scheduleId);
      const resumed = reference.state === 'active' && routine?.state === 'paused' &&
          AUTHORITY_PAUSE_REASONS.has(routine.pausedReason ?? '')
        ? await new RoutineService(routines(c)).control({
            routineId: routine.id,
            expectedVersion: routine.version,
            action: 'resume',
            actorId: principal.membershipId,
            actorClass: 'operator',
            reasonCode: 'authority_reassigned',
            idempotencyKey: `admin:schedule-reassign:${reference.authorityReceiptId}`,
          }, { kind: 'member', membershipId: principalByContext.get(c)!.membershipId })
        : routine;
      return c.json({ reference, routine: resumed ?? null });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof RoutineAuthorityError) {
        return c.json({ error: 'runs_as_unavailable' }, 409);
      }
      return internalError(c, error);
    }
  });

  app.get('/admin/api/agents/:id', async (c) => {
    try {
      const agent = await store(c).getAgent(c.req.param('id'));
      const principal = principalByContext.get(c);
      const canEdit = principal ? canEditAgent(principal, agent) : true;
      if (!canEdit) return c.json({ error: 'not_found' }, 404);
      const enriched = await withApiConnectionSources(
        agent,
        c.env as PlatformEnv | undefined,
        settings(c),
      );
      return c.json({
        agent: await agentAdminProjectionForRequest(c, enriched, {
          privateUseAudience: await privateAgentAudience(c, agent),
        }),
      });
    } catch (err) {
      if (err instanceof UnknownAgentError) {
        return c.json({ error: 'not_found' }, 404);
      }
      return internalError(c, err);
    }
  });

  // The chat routes load with the first chat request, and decide their own policy on every one.
  const webChatRoute = (route: WebChatRoute) => async (c: Context): Promise<Response> => {
    const audit = async (outcome: 'success' | 'denied'): Promise<void> => chatAuditByContext.get(c)?.(outcome);
    try {
      const env = c.env as PlatformEnv | undefined;
      const { handleWebChatRoute } = await import('./web-chat-routes.ts');
      const origin = agentAvatarOrigin(c);
      return await handleWebChatRoute(c, {
        principal: principalByContext.get(c),
        env,
        stores: { config: store(c), identity: identity(c), slackState: slackState(c) },
        transport: (workspaceId) => agentSlackTransport(c, workspaceId),
        placementFacts: (agent, transport) => agentDmPlacementFacts(env, agent, transport),
        origin: origin.publicOrigin,
        agentAvatar: (agent) => agentAvatarUrlForPresentation(agent, origin.publicOrigin, origin.installationId),
        secret: options.authSecret ?? stableAuthSecret(env),
        audit,
        ...options.webChat,
        webChat: options.webChat?.webChat ?? getWebChatStore(env),
      }, route, c.req.param('id')!);
    } catch (error) {
      await audit('success');
      return internalError(c, error);
    }
  };
  app.get('/admin/api/agents/:id/chat/availability', webChatRoute('availability'));
  app.get('/admin/api/agents/:id/chat', webChatRoute('read'));
  app.get('/admin/api/agents/:id/chat/files/:token', webChatRoute('file'));
  for (const route of ['upload', 'messages', 'press', 'stop', 'new'] as const) {
    app.post(`/admin/api/agents/:id/chat/${route}`, webChatRoute(route));
  }

  app.get('/admin/api/agents/:id/memory', async (c) => {
    try {
      const agent = await store(c).getAgent(c.req.param('id'));
      const principal = principalByContext.get(c);
      if (principal) requireAgentEdit(principal, agent);
      return c.json({ memory: await memory(c).getAgentMemory(agent.id) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      return internalError(c, error);
    }
  });

  app.put('/admin/api/agents/:id/memory', async (c) => {
    const parsed = v.safeParse(agentMemorySchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const agent = await store(c).getAgent(c.req.param('id'));
      const principal = principalByContext.get(c);
      if (principal) requireAgentEdit(principal, agent);
      const saved = await memory(c).putAgentMemory({
        agentId: agent.id,
        body: parsed.output.body,
        expectedRevision: parsed.output.expectedRevision,
      }, { kind: 'member', membershipId: principalByContext.get(c)!.membershipId });
      return c.json({ memory: saved });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof MemoryStateError && error.code === 'memory_version_conflict') {
        const current = await memory(c).getAgentMemory(c.req.param('id'));
        return c.json({ error: error.code, currentVersion: current.revision }, 409);
      }
      if (error instanceof MemoryStateError) return invalidRequest(c, error.message);
      return internalError(c, error);
    }
  });

  app.patch('/admin/api/agents/:id', async (c) => {
    const body = await readJson(c.req);
    const parsed = v.safeParse(agentPatchSchema, body);
    if (!parsed.success) {
      return invalidRequest(c, githubApiConnectionValidationMessage(parsed.issues));
    }
    if (reservedAgentIdentityField({
      id: c.req.param('id'),
      name: parsed.output.name ?? '',
      ...(parsed.output.handle !== undefined ? { handle: parsed.output.handle } : {}),
    })) {
      return invalidRequest(c);
    }
    try {
      const configStore = store(c);
      const agentId = c.req.param('id');
      const current = await configStore.getAgent(agentId);
      const principal = principalByContext.get(c);
      if (!principal) throw new AuthorizationError();
      requireAgentEdit(principal, current);
      if (current.revision !== parsed.output.expectedRevision) {
        throw new AgentRevisionConflictError(
          agentId,
          parsed.output.expectedRevision,
          current.revision,
        );
      }
      if (principal && parsed.output.unplacedDmAccess !== undefined &&
          parsed.output.unplacedDmAccess !== unplacedDmAccessOf(current) &&
          !canChangeAgentUnplacedDmAccess(principal, current)) {
        throw new AuthorizationError();
      }
      const prefixProblem = (parsed.output.apiConnections &&
        headerValuePrefixProblem(parsed.output.apiConnections, current.apiConnections)) ||
        (parsed.output.mcpServers &&
          headerValuePrefixProblem(mcpKeyPrefixes(parsed.output.mcpServers), mcpKeyPrefixes(current.mcpServers)));
      if (prefixProblem) return invalidRequest(c, prefixProblem);
      const changesConnectionPolicy = parsed.output.mcpServers !== undefined ||
        parsed.output.apiConnections !== undefined ||
        parsed.output.credentialResets !== undefined;
      const currentCredentialConfigurationBinding = agentCredentialConfigurationBinding(
        current.credentialIncarnation,
      );
      if (changesConnectionPolicy &&
          parsed.output.credentialConfigurationBinding !== currentCredentialConfigurationBinding) {
        throw new AgentRevisionConflictError(
          agentId,
          parsed.output.expectedRevision,
          current.revision,
        );
      }
      const patch = toAgentPatch(parsed.output);
      if (changesConnectionPolicy) {
        patch.credentialRequirements = { agent: current.credentialIncarnation! };
      }
      if (patch.repositories) {
        const repositories = await platformRepositoryGrants(
          settings(c), c.env as PlatformEnv | undefined, patch.repositories, current.repositories,
        );
        if (repositories === 'github_account_not_connected') return c.json({ error: repositories }, 400);
        patch.repositories = repositories;
      }
      if (parsed.output.handle !== undefined) {
        const requestedHandle = parsed.output.handle;
        const presence = current.slackPresence;
        if (!presence) throw new Error(`Agent ${agentId} has no Slack presence`);
        const handle = normalizeAgentHandle(requestedHandle);
        const held = handle === presence.normalizedHandle
          ? undefined
          : handlesOtherAgentsStore(await configStore.listAgents(), agentId);
        if (held?.has(handle)) {
          // The handles the management MCP suggests for this refusal: no other Agent stores them. Slack is not asked.
          return c.json({
            error: 'invalid_request',
            message: `@${handle} is already in use.`,
            suggestions: alternativeAgentHandles(handle, new Set([handle, ...held])),
          }, 400);
        }
        patch.slackPresence = {
          ...presence,
          requestedHandle,
          normalizedHandle: handle,
          health: presence.desiredState === 'active' ? 'pending' : presence.health,
        };
      }
      if (patch.mcpServers?.some((server) => isMcpToolReviewRequired(server))) {
        return invalidRequest(c, REVIEWED_CONNECTOR_SETUP_MESSAGE);
      }
      if (patch.apiConnections) {
        const resets = new Set(parsed.output.credentialResets?.api ?? []);
        const stored = new Map(current.apiConnections.map((connection) => [connection.id, connection]));
        patch.apiConnections = await normalizeApiOAuthPatch(
          agentId,
          current.apiConnections,
          patch.apiConnections.map((connection) => ({
            ...connection,
            ...(resets.has(connection.id) ? undefined : apiConnectionStateKept(stored.get(connection.id), connection)) ??
              API_CONNECTION_AWAITING_CREDENTIAL,
          })),
          settings(c),
          resets,
        );
      }
      const next: ModelResolvableAgent = {
        ...current,
        ...patch,
        id: agentId,
      };
      await loadModelCatalog(settings(c), c.env as PlatformEnv | undefined);
      const modelCompatibilityError = await activeCatalogCompatibilityError(
        next.model,
        await resolveOpenAiAuthMethod(settings(c)),
        settings(c), c.env as PlatformEnv | undefined,
      );
      if (modelCompatibilityError) return invalidRequest(c, modelCompatibilityError);
      const modelError = await configuredModelResolutionError(configStore, {
        ...next,
        kind: current.kind,
      }, c.env as PlatformEnv | undefined);
      if (modelError) {
        return modelNotResolvable(c, modelError);
      }
      // Chickpea can pin no model, so it can pin no effort either.
      const effortRejection = patch.modelEffort && await modelEffortChoiceError(
        current.kind === 'system' ? undefined : next.model ?? undefined,
        patch.modelEffort,
        { settings: settings(c), env: c.env as PlatformEnv | undefined },
      );
      if (effortRejection) return modelEffortRejected(c, effortRejection);
      // The system Agent follows the Workspace role default and can pin
      // nothing, exactly as it cannot pin a chat model.
      if (parsed.output.imageModel && current.kind === 'system') {
        return invalidRequest(c, 'Chickpea follows the Workspace image model.');
      }
      if (parsed.output.imageModel) {
        const rejection = await modelRoleChoiceError({
          settingsStore: settings(c),
          ...(c.env ? { platformEnv: c.env as PlatformEnv } : {}),
          role: 'image',
          modelId: parsed.output.imageModel,
        });
        if (rejection) return invalidRequest(c, rejection);
      }
      const roleUpdates: AgentModelRolePatch[] = parsed.output.imageModel === undefined
        ? []
        : [{ role: 'image', modelId: parsed.output.imageModel }];
      // One PATCH commits the Agent row and its role rows together: a failing
      // role write must not leave a half-applied Agent behind.
      let updated = await configStore.updateAgentWithModelRoles(
        agentId,
        patch,
        roleUpdates,
        parsed.output.expectedRevision, agentEditor(current, principal.membershipId),
      );
      await retireReplacedAgentConnectionCredentials(
        agentId,
        current,
        updated,
        c.env as PlatformEnv | undefined,
        settings(c),
      );
      let presenceRecovery = null;
      const reconcilePresence = updated.slackPresence?.desiredState === 'active' && (
        parsed.output.handle !== undefined ||
        parsed.output.name !== undefined ||
        parsed.output.description !== undefined
      );
      if (reconcilePresence) {
        try {
          updated = await reconcileAgentSlackPresence(c, updated, await agentActor(c), { edited: true });
        } catch (error) {
          const classified = classifyAgentPresenceError(error);
          updated = await configStore.getAgent(agentId);
          presenceRecovery = agentPresenceRecovery(classified, updated);
        }
      }
      return c.json({
        agent: await agentAdminProjectionForRequest(c, updated),
        presenceRecovery,
        ...providerWarnings(next.model, await providerIds(c)),
      });
    } catch (err) {
      if (err instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (err instanceof UnknownAgentError) {
        return c.json({ error: 'not_found' }, 404);
      }
      if (err instanceof AgentRevisionConflictError) {
        return c.json({
          error: 'agent_revision_conflict',
          agentId: err.agentId,
          expectedRevision: err.expectedRevision,
          actualRevision: err.actualRevision,
        }, 409);
      }
      if (err instanceof AgentStillReferencedError) {
        return agentStillReferenced(c, err);
      }
      return internalError(c, err);
    }
  });

  app.put('/admin/api/agents/:id/avatar', async (c) => {
    const parsed = v.safeParse(agentAvatarUploadSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const agentId = c.req.param('id');
    try {
      const current = await store(c).getAgent(agentId);
      requireAgentEdit(principalByContext.get(c), current);
      let bytes: Uint8Array;
      try {
        const binary = atob(parsed.output.base64);
        bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      } catch {
        return invalidRequest(c, 'The avatar data is not valid base64.');
      }
      const gatewayInstallation = (await store(c).listWorkspaceInstallations()).find(
        (installation) => installation.transportMode === 'gateway',
      );
      const gatewayClient = gatewayInstallation
        ? createGatewayDeploymentClient(c.env as PlatformEnv | undefined)
        : undefined;
      const updated = await uploadAgentAvatar({
        editor: agentEditor(current, principalByContext.get(c)!.membershipId),
        config: store(c),
        settings: settings(c),
        agentId,
        bytes,
        contentType: parsed.output.contentType,
        publicOrigin: requestOrigin(c),
        installationId: agentAvatarInstallation(c.env as PlatformEnv | undefined),
        ...(gatewayClient && gatewayInstallation
          ? {
              publish: (avatar) => gatewayClient.publishAvatar({
                workspaceId: gatewayInstallation.workspaceId,
                ...avatar,
              }),
            }
          : {}),
      });
      // An Agent with its own Slack app gets the new picture there too, from the app's job.
      await agentAppPresenceHooks(c.env as PlatformEnv | undefined, settings(c))?.follow(updated);
      return c.json({
        agent: await agentAdminProjectionForRequest(c, updated),
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof AgentAvatarError) {
        return c.json({ error: error.code }, error.code === 'too_large' ? 413 : 400);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:id/channels', async (c) => {
    const parsed = v.safeParse(publishAgentSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const agentId = c.req.param('id');
    try {
      const actor = await agentActor(c);
      if (actor.slackTeamId !== parsed.output.workspaceId) throw new AuthorizationError();
      let current = await store(c).getAgent(agentId);
      requireAgentEdit(actor.principal, current);
      current = await ensureGeneratedGatewayAvatar(
        c,
        current,
        parsed.output.workspaceId,
      );
      const transport = await agentSlackTransport(c, parsed.output.workspaceId);
      const result = await presenceReconciler(c, transport, presenceAnnouncements(c, transport)).publish({
        workspaceId: parsed.output.workspaceId,
        agentId,
        channelId: parsed.output.channelId,
        actorMembershipId: actor.principal.membershipId,
        actorSlackUserId: actor.slackUserId,
      });
      return c.json({
        grant: result.grant,
        agent: await agentAdminProjectionForRequest(c, result.agent),
        ...(result.appBot ? { appBot: result.appBot } : {}),
      }, 201);
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      return agentPresenceFailureResponse(c, agentId, error);
    }
  });

  app.delete('/admin/api/agents/:id/channels/:workspaceId/:channelId', async (c) => {
    const agentId = c.req.param('id');
    try {
      const actor = await agentActor(c);
      if (actor.slackTeamId !== c.req.param('workspaceId')) throw new AuthorizationError();
      const current = await store(c).getAgent(agentId);
      requireAgentEdit(actor.principal, current);
      const removed = await store(c).deleteAgentChannelGrant(
        c.req.param('workspaceId'),
        c.req.param('channelId'),
        agentId,
        { kind: 'member', membershipId: principalByContext.get(c)!.membershipId },
      );
      return c.json({ removed });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:id/slack/retry', async (c) => {
    const parsed = v.safeParse(retryAgentPresenceSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const agentId = c.req.param('id');
    try {
      const actor = await agentActor(c);
      const workspaceId = parsed.output.workspaceId ?? actor.slackTeamId;
      if (actor.slackTeamId !== workspaceId) throw new AuthorizationError();
      let current = await store(c).getAgent(agentId);
      requireAgentEdit(actor.principal, current);
      current = await ensureGeneratedGatewayAvatar(c, current, workspaceId);
      const updated = await reconcileAgentSlackPresence(c, current, actor);
      return c.json({
        agent: await agentAdminProjectionForRequest(c, updated),
      });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      return agentPresenceFailureResponse(c, agentId, error);
    }
  });

  app.post('/admin/api/agents/:id/archive', async (c) => {
    const parsed = v.safeParse(archiveAgentSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const agentId = c.req.param('id');
    try {
      const actor = await agentActor(c);
      const current = await store(c).getAgent(agentId);
      requireAgentEdit(actor.principal, current);
      if (current.revision !== parsed.output.expectedRevision) {
        throw new AgentRevisionConflictError(
          agentId,
          parsed.output.expectedRevision,
          current.revision,
        );
      }
      const isWorkspaceDefault = (await store(c).listWorkspaceInstallations()).some(
        (installation) => installation.defaultAgentId === agentId,
      );
      if (isWorkspaceDefault && !parsed.output.replacementDefaultAgentId) {
        return c.json({ error: 'replacement_default_agent_required' }, 409);
      }
      const archiveOptions = parsed.output.replacementDefaultAgentId
        ? { replacementDefaultAgentId: parsed.output.replacementDefaultAgentId }
        : {};
      const updated = current.slackPresence?.userGroupId || appRecordOf(current.slackPresence)
        ? await presenceReconciler(c, await agentSlackTransport(c, actor.slackTeamId), null).archive(agentId, agentEditor(current, actor.principal.membershipId), archiveOptions)
        : await store(c).archiveAgent(agentId, {
            expectedRevision: current.revision,
            ...archiveOptions,
          }, agentEditor(current, actor.principal.membershipId));
      return c.json({ agent: await agentAdminProjectionForRequest(c, updated) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof AgentRevisionConflictError) {
        return c.json({ error: 'agent_revision_conflict' }, 409);
      }
      if (error instanceof AgentPresenceError) {
        return agentPresenceFailureResponse(c, agentId, error);
      }
      return internalError(c, error);
    }
  });

  app.post('/admin/api/agents/:id/restore', async (c) => {
    const parsed = v.safeParse(restoreAgentSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const agentId = c.req.param('id');
    try {
      const actor = await agentActor(c);
      const current = await store(c).getAgent(agentId);
      requireAgentEdit(actor.principal, current);
      if (current.revision !== parsed.output.expectedRevision) {
        throw new AgentRevisionConflictError(
          agentId,
          parsed.output.expectedRevision,
          current.revision,
        );
      }
      const workspaceId = parsed.output.workspaceId ?? actor.slackTeamId;
      if (workspaceId !== actor.slackTeamId) throw new AuthorizationError();
      const agentApps = agentAppPresenceHooks(c.env as PlatformEnv | undefined, settings(c));
      // The reconciler's restore turns the presence back on; with no group where each new Agent is its own app, the
      // Agent is not in Slack yet. A store-only restore would leave the presence marked for archiving.
      const ownApp = !current.slackPresence?.userGroupId && Boolean(agentApps && await agentApps.ownAppMode(current));
      // An Agent that will wait for its own app takes no handle, so it is not refused for one.
      if (!ownApp || current.slackPresence?.kind === 'agent_app') {
        const refused = restoreHandleRefusal(await store(c).listAgents(), current);
        if (refused) throw refused;
      }
      const updated = current.slackPresence?.userGroupId || ownApp
        ? await new AgentPresenceReconciler({
            config: store(c),
            transport: await agentSlackTransport(c, workspaceId),
            announce: null,
            ...(agentApps ? { agentApps } : {}),
          }).restore(agentId, agentEditor(current, actor.principal.membershipId))
        : await store(c).restoreAgent(agentId, current.revision, undefined, agentEditor(current, actor.principal.membershipId));
      return c.json({ agent: await agentAdminProjectionForRequest(c, updated) });
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
      if (error instanceof AgentRevisionConflictError) {
        return c.json({ error: 'agent_revision_conflict' }, 409);
      }
      return agentPresenceFailureResponse(c, agentId, error);
    }
  });

  app.delete('/admin/api/agents/:id', async (c) => {
    const parsed = v.safeParse(deleteAgentSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    const configStore = store(c);
    const agentId = c.req.param('id');
    const cleanupScope = parsed.output.credentialConfigurationBinding;
    const principal = principalByContext.get(c);
    if (!principal) return c.json({ error: 'forbidden' }, 403);
    const deletedAgentLogins = {
      principal,
      config: configStore,
      deletion: () => websiteLoginWriteDependencies(c),
    };
    let agent: CustomAgentConfig;
    try {
      agent = await configStore.getAgent(agentId);
    } catch (err) {
      if (!(err instanceof UnknownAgentError)) {
        return internalError(c, err);
      }
      try {
        return await finishAgentSecretCleanup(
          agentId,
          c.env as PlatformEnv | undefined,
          settings(c),
          cleanupScope,
          deletedAgentLogins,
        )
          ? c.body(null, 204)
          : c.json({ error: 'not_found' }, 404);
      } catch (cleanupError) {
        return internalError(c, cleanupError);
      }
    }

    // The gate checks these too; this route also runs for an Agent it found gone.
    if (agent.kind !== 'user') return c.json({ error: 'not_found' }, 404);
    if (!canEditAgent(principal, agent)) return c.json({ error: 'forbidden' }, 403);
    if (agent.revision !== parsed.output.expectedRevision ||
        agentCredentialConfigurationBinding(agent.credentialIncarnation) !== cleanupScope) {
      return c.json({ error: 'agent_revision_conflict' }, 409);
    }

    const references = await configStore.getAgentReferences(agentId);
    if (agentReferenceCount(references) > 0) {
      return c.json({ error: 'agent_still_referenced', references }, 409);
    }
    const stillInSlack = agentStillInSlackRefusal(agent, references);
    if (stillInSlack) return c.json({ error: 'agent_still_in_slack', message: stillInSlack }, 409);
    const liveSnapshotRoots = projectLiveSnapshotRoots(
      await snapshots(c).listLiveRootsByAgent(agentId),
    );
    if (liveSnapshotRoots.length > 0) {
      return c.json({
        error: 'agent_live_snapshot_roots',
        agentId,
        roots: liveSnapshotRoots,
      }, 409);
    }
    let websiteLogins: AgentDeletionWebsiteLogins;
    try {
      websiteLogins = await agentDeletionWebsiteLogins({
        principal,
        agent,
        config: configStore,
        logins: websiteLoginSettings(c),
      });
      await (await resolvedConnectionAccounts(c)).prepareAgentDeletion({
        principal,
        agentId,
        expectedRevision: agent.revision,
        expectedCredentialIncarnation: agent.credentialIncarnation!,
      });
    } catch (error) {
      if (error instanceof WebsiteLoginNotRemovableError) {
        return c.json({ error: 'website_login_not_removable', message: error.message }, 409);
      }
      if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
      if (error instanceof AgentRevisionConflictError) {
        return c.json({ error: 'agent_revision_conflict' }, 409);
      }
      if (error instanceof AgentStillReferencedError) return agentStillReferenced(c, error);
      if (error instanceof ConnectionScheduleConflictError) return c.json({
        error: 'connection_schedule_changed',
        message: error.message,
      }, 409);
      return internalError(c, error);
    }
    // Persist the cleanup inventory before deleting the Agent. The marker is
    // independent of the config row, so settings cleanup can be retried after a
    // partial failure or an ambiguous DO/RPC response where the delete committed
    // but the caller only observed an error.
    const settingsStore = settings(c);
    try {
      await stageAgentSecretCleanup(
        agent,
        c.env as PlatformEnv | undefined,
        settingsStore,
        cleanupScope,
        websiteLogins,
      );
    } catch (err) {
      return internalError(c, err);
    }

    try {
      // Config and Agent-owned memory delete in one state transaction after
      // every durable reference and live frozen root has been cleared.
      await configStore.deleteAgentWithMemory(
        agentId,
        agentDeleteIdempotencyKey(c, agentId),
        parsed.output.expectedRevision,
        agent.credentialIncarnation!,
      );
    } catch (err) {
      try {
        await configStore.getAgent(agentId);
        // The Agent stays, so this attempt's logins must not be deleted later.
        await clearDeletedAgentWebsiteLogins(agentId, settingsStore, cleanupScope).catch(() => undefined);
      } catch (inspectionError) {
        if (inspectionError instanceof UnknownAgentError) {
          // The delete committed but its response was lost. Continue using the
          // durable marker rather than restoring secrets into an orphaned scope.
          try {
            await finishAgentSecretCleanup(
              agentId,
              c.env as PlatformEnv | undefined,
              settingsStore,
              cleanupScope,
              deletedAgentLogins,
            );
            return c.body(null, 204);
          } catch (cleanupError) {
            return internalError(c, cleanupError);
          }
        }
        return internalError(c, inspectionError);
      }
      if (err instanceof AgentStillAssignedError) {
        return c.json({ error: 'agent_still_assigned' }, 409);
      }
      if (err instanceof AgentRevisionConflictError) {
        return c.json({ error: 'agent_revision_conflict' }, 409);
      }
      if (err instanceof AgentStillReferencedError) {
        return agentStillReferenced(c, err);
      }
      return internalError(c, err);
    }

    try {
      await finishAgentSecretCleanup(
        agentId,
        c.env as PlatformEnv | undefined,
        settingsStore,
        cleanupScope,
        deletedAgentLogins,
      );
      return c.body(null, 204);
    } catch (err) {
      return internalError(c, err);
    }
  });

  const onboardingSlackContext = async (c: Context) => {
    const settingsStore = settings(c);
    const gatewayInstallation = (await store(c).listWorkspaceInstallations()).find(
      (installation) => installation.transportMode === 'gateway' &&
        installation.health !== 'revoked' && Boolean(installation.gatewayBindingId),
    );
    if (gatewayInstallation) {
      const descriptor = await slackWorkspaceDescriptor(c);
      return {
        connected: true,
        teamId: gatewayInstallation.teamId ?? gatewayInstallation.workspaceId,
        teamName: descriptor?.teamName ??
          await settingsStore.getSetting(SLACK_SETTING_KEYS.teamName) ?? undefined,
        appId: gatewayInstallation.appId,
      };
    }
    const [credentials, teamInfo, installations] = await Promise.all([
      describeSlackCredentialSources(
        c.env as PlatformEnv | undefined,
        settingsStore,
        slackCredentialResolutionDependencies(c),
      ),
      readStoredSlackTeamInfo(
        c.env as PlatformEnv | undefined,
        settingsStore,
        slackCredentialResolutionDependencies(c),
      ),
      store(c).listWorkspaceInstallations(),
    ]);
    const installation = teamInfo.teamId
      ? installations.find((candidate) => candidate.workspaceId === teamInfo.teamId)
      : installations.find((candidate) => candidate.transportMode === 'direct');
    // Hosted, the host owns the Slack app and its signing secret, and the
    // installation stores only its bot, as the Slack card reads it.
    const appConnected = deploymentTenancy(c.env as PlatformEnv | undefined) === 'installation'
      ? installation?.transportMode === 'direct'
      : credentials.signingSecret !== 'missing';
    const connected =
      Boolean(installation) && installation?.health !== 'revoked' &&
      credentials.botToken !== 'missing' && appConnected;
    const teamId = teamInfo.teamId ?? installation?.workspaceId;
    return {
      connected,
      teamId,
      // Setting up names the workspace on a fresh install's first read.
      teamName: teamInfo.teamName ??
        (connected && teamId ? await slackWorkspaceName(c, teamId) : undefined),
      appId: installation?.appId,
    };
  };

  const onboardingProviderReady = async (
    c: Context,
    providerId: OnboardingProviderId,
  ): Promise<boolean> => {
    if (providerId === 'cloudflare') {
      return await getWorkersAiEnabled(settings(c)) &&
        workersAiStatus(c.env as PlatformEnv | undefined) !== 'missing';
    }
    if (!isProviderKeyId(providerId)) return false;
    const env = c.env as PlatformEnv | undefined;
    // On Chickpea's models, Chickpea's own key pays for the request.
    if (await installationFunding(env) === 'platform') return platformFundsProvider(providerId);
    if (providerId === 'openai') {
      const settingsStore = settings(c);
      const method = await resolveOpenAiAuthMethod(settingsStore);
      if (method === 'subscription') {
        return !deploymentServesManyInstallations(env) &&
          openAiSubscriptionIsReady(await chatSubscriptionStatus(settingsStore, env));
      }
    }
    return (await describeProviderKeySources(env, settings(c)))[providerId] !== 'missing';
  };

  const onboardingModelOptions = async (
    c: Context,
    providerId: OnboardingProviderId,
  ): Promise<string[]> => {
    await loadModelCatalog(settings(c), c.env as PlatformEnv | undefined);
    const runtime = (await modelProviders(c)).find((provider) => provider.id === providerId);
    if (providerId === 'cloudflare') {
      const favorites = await getProviderFavorites('workers-ai', settings(c));
      return uniqueStrings([
        ...favorites.map((model) => `cloudflare/${model}`),
        ...(runtime?.suggestions ?? []),
      ]);
    }
    switch (providerId) {
      case 'anthropic':
        return uniqueStrings([
          ...activeCatalogModels('anthropic_api_key', c.env as PlatformEnv | undefined).map((model) => model.canonical),
          ...(runtime?.suggestions ?? []),
        ]);
      case 'openai': {
        const method = await resolveOpenAiAuthMethod(settings(c));
        if (method === 'subscription') {
          if (deploymentServesManyInstallations(c.env as PlatformEnv | undefined)) return [];
          if (isCloudflareTarget()) return (await planStatus(planDependencies(c.env as PlatformEnv | undefined, settings(c)))).models.map(model => `openai/${model.id}`);
          return openAiSubscriptionAvailable()
            ? activeCatalogModels('openai_subscription', c.env as PlatformEnv | undefined).map((model) => model.canonical)
            : [];
        }
        return uniqueStrings([
          ...activeCatalogModels('openai_api_key', c.env as PlatformEnv | undefined).map((model) => model.canonical),
          ...(runtime?.suggestions ?? []),
        ]);
      }
      case 'openrouter': {
        const favorites = await getProviderFavorites('openrouter', settings(c));
        return uniqueStrings([
          ...favorites.map((model) => `openrouter/${model}`),
          ...(runtime?.suggestions ?? []),
        ]);
      }
      case 'google':
        return runtime?.suggestions ?? [];
    }
  };

  const onboardingResponse = async (c: Context, snapshot: OnboardingSnapshot): Promise<Response> => {
    c.header('Cache-Control', 'no-store');
    return c.json(await onboardingView(c, snapshot));
  };

  /** The signed-in viewer, as the management service reads them. */
  const onboardingViewer = (c: Context): ManagementActorContext => {
    const principal = principalByContext.get(c)!;
    return {
      userId: principal.userId,
      membershipId: principal.membershipId,
      organizationId: principal.organizationId,
      origin: { kind: 'admin', sessionId: principal.correlationId },
    };
  };

  /**
   * The viewer's newest connected coding agent, from their own grants. A
   * deployment that signs no MCP client in with Chickpea accounts has none,
   * and a read that fails counts as none: the next poll reads again.
   */
  const onboardingConnectedApp = async (
    service: WorkspaceManagementService,
    viewer: ManagementActorContext,
  ): Promise<CompanionFacts['app']> => {
    let clients: Awaited<ReturnType<WorkspaceManagementService['listMcpClients']>>['clients'];
    try {
      ({ clients } = await service.listMcpClients(viewer));
    } catch (error) {
      if (!(error instanceof ManagementError)) {
        console.warn('[chickpea] Onboarding could not read connected apps', JSON.stringify({ error: error instanceof Error ? error.name : typeof error }));
      }
      return null;
    }
    const newest = clients.reduce<typeof clients[number] | undefined>(
      (latest, client) => !latest || client.connectedAt > latest.connectedAt ? client : latest,
      undefined,
    );
    return newest ? { clientId: newest.clientId, name: newest.name ?? null } : null;
  };

  /** The management service and the 5.0 tools' deps, for the signed-in viewer. */
  const onboardingDeps = (c: Context) => {
    const viewer = onboardingViewer(c);
    const origin = connectOrigin(requestOrigin(c));
    const env = c.env as PlatformEnv | undefined;
    return {
      service: managementService(c),
      context: async () => viewer,
      ...(origin ? { baseUrl: origin } : {}),
      ...(env ? { env } : {}),
    };
  };

  /**
   * The viewer's teammate: an Agent they created, read by get_agent's own
   * reader, and where its hello landed in Slack, read from the hello's
   * delivery record with no Slack call. The teammate is the one onboarding
   * recorded while it is still theirs and not archived. An Agent row keeps no
   * creation time, so otherwise, with several, the first by ID is the one shown.
   */
  const onboardingTeammate = async (
    c: Context,
    deps: ReturnType<typeof onboardingDeps>,
    setup: OnboardingSetup,
  ): Promise<{ agentId: string; facts: CompanionTeammateFacts; helloThread: CompanionFacts['helloThread'] } | null> => {
    const viewer = await deps.context();
    const mine = (await store(c).listUserAgents()).filter((agent) => agent.creatorMembershipId === viewer.membershipId &&
      agent.lifecycle !== 'archived' && agent.archivedAt === undefined);
    const own = mine.find((agent) => agent.id === setup.teammateAgentId) ?? mine[0];
    if (!own) return null;
    const { getAgent } = await import('../management/mcp-v5/reads.ts');
    const [facts, helloThread] = await Promise.all([
      // Gone between the two reads, or no longer theirs to change: no teammate to show.
      getAgent(deps, { agentId: own.id }).catch(() => null),
      // Without it the page links the Chickpea app and says where to reply.
      deps.service.agentWelcomeThread(viewer, own.id).catch(() => undefined),
    ]);
    return facts && { agentId: own.id, facts, helloThread: helloThread ?? null };
  };

  /**
   * The companion's rows, each read for the viewer and in order: the
   * teammate once one exists, then the viewer's practice runs of it.
   */
  const onboardingCompanionView = async (
    c: Context,
    input: { app?: CompanionFacts['app']; replied: boolean },
  ): Promise<OnboardingCompanion> => {
    const deps = onboardingDeps(c);
    const viewer = await deps.context();
    try {
      const reading = readOnboardingSetup(settings(c));
      const [app, setup, teammate] = await Promise.all([
        input.app !== undefined ? input.app : onboardingConnectedApp(deps.service, viewer),
        reading,
        reading.then((setup) => onboardingTeammate(c, deps, setup)),
      ]);
      const practiceStore = await deps.service.testRunStore(viewer);
      const practiceRuns = !practiceStore ? null : !teammate ? [] : (await practiceStore.list({
        organizationId: viewer.organizationId,
        actorMembershipId: viewer.membershipId,
        agentId: teammate.agentId,
      })).filter(({ practiceId }) => !practiceId.startsWith(PREVIEW_PRACTICE_ID_PREFIX));
      return onboardingCompanion({
        app, setup, teammate: teammate?.facts ?? null, helloThread: teammate?.helloThread ?? null, practiceRuns, replied: input.replied,
      });
    } catch (error) {
      // Guidance only: the journey's own view never fails on it.
      console.warn('[chickpea] Onboarding companion unavailable', JSON.stringify({ error: error instanceof Error ? error.name : typeof error }));
      return onboardingCompanion({
        app: input.app ?? null, setup: { version: 1 }, teammate: null, helloThread: null, practiceRuns: [], replied: input.replied,
      });
    }
  };

  async function onboardingView(c: Context, initial: OnboardingSnapshot) {
    let snapshot = initial;
    const { journey } = snapshot;
    const connectAgentSkipped = journey.connectAgentSkippedAt !== undefined;
    if (journey.state === 'complete') {
      const installation = journey.selectedWorkspaceId
        ? await store(c).getWorkspaceInstallation(journey.selectedWorkspaceId)
        : undefined;
      return {
        stage: 'complete',
        revision: snapshot.revision,
        agentId: journey.agentId ?? null,
        redirectTo: '/admin/agents',
        workspace: journey.selectedWorkspaceId
          ? { id: journey.selectedWorkspaceId, name: null }
          : null,
        channel: journey.selectedChannelId
          ? { id: journey.selectedChannelId, name: journey.selectedChannelName }
          : null,
        providerId: journey.selectedProviderId ?? null,
        modelId: journey.selectedModelId ?? null,
        models: [],
        slackAppId: installation?.appId ?? null,
        tryStartedAt: journey.tryStartedAt ?? null,
        completedAt: journey.completedAt ?? null,
        connectAgentSkipped,
        // A complete journey's last step is done, whether by the reply or by the person moving on.
        companion: await onboardingCompanionView(c, { replied: true }),
      };
    }

    const slack = await onboardingSlackContext(c);
    if (!slack.connected || !slack.teamId) {
      return {
        stage: 'connect_slack',
        revision: snapshot.revision,
        agentId: null,
        redirectTo: null,
        workspace: null,
        channel: null,
        providerId: null,
        modelId: null,
        models: [],
        slackAppId: null,
        tryStartedAt: null,
        completedAt: null,
        connectAgentSkipped,
      };
    }

    if (onboardingTryStarted(journey)) {
      const presentations = slackState(c);
      const replied = await hasShownOnboardingReply(work(c), {
          workspaceId: journey.selectedWorkspaceId,
          slackUserId: journey.trySlackUserId,
          tryStartedAt: journey.tryStartedAt,
        }, presentations.getRunPresentation?.bind(presentations));
      if (replied) {
        try {
          snapshot = await completeOnboardingJourney(settings(c), snapshot.revision);
        } catch (error) {
          const raced = await readOnboardingJourney(settings(c));
          if (!raced || raced.journey.state !== 'complete') throw error;
          snapshot = raced;
        }
      }
      // Read lazily: an Owner who skipped, or a finished journey, needs no grant read.
      const app = snapshot.journey.state === 'active' && snapshot.journey.connectAgentSkippedAt === undefined
        ? await onboardingConnectedApp(managementService(c), onboardingViewer(c))
        : null;
      const stage = onboardingStage({ journey: snapshot.journey, slackConnected: true, replied, agentConnected: app !== null });
      const origin = connectOrigin(requestOrigin(c));
      return {
        stage,
        revision: snapshot.revision,
        agentId: journey.agentId ?? null,
        redirectTo: snapshot.journey.state === 'complete' ? '/admin/agents' : null,
        workspace: {
          id: journey.selectedWorkspaceId,
          name: slack.teamId === journey.selectedWorkspaceId ? (slack.teamName ?? null) : null,
        },
        channel: null,
        providerId: journey.selectedProviderId ?? null,
        modelId: journey.selectedModelId ?? null,
        models: [],
        slackAppId: slack.appId ?? null,
        tryStartedAt: journey.tryStartedAt,
        completedAt: snapshot.journey.completedAt ?? null,
        connectAgentSkipped: snapshot.journey.connectAgentSkippedAt !== undefined,
        ...(stage === 'connect_agent' && origin ? { connectAgent: onboardingAgentConnect(origin) } : {}),
        ...(stage === 'agent_setup' || stage === 'complete'
          ? { companion: await onboardingCompanionView(c, { ...(stage === 'agent_setup' ? { app } : {}), replied }) }
          : {}),
      };
    }

    return {
      stage: journey.selectedProviderId ? 'choose_model' : 'choose_provider',
      revision: snapshot.revision,
      agentId: journey.agentId ?? null,
      redirectTo: null,
      workspace: {
        id: journey.selectedWorkspaceId ?? slack.teamId,
        name: slack.teamId === (journey.selectedWorkspaceId ?? slack.teamId)
          ? (slack.teamName ?? null)
          : null,
      },
      channel: null,
      providerId: journey.selectedProviderId ?? null,
      modelId: null,
      models: journey.selectedProviderId
        ? await onboardingModelOptions(c, journey.selectedProviderId)
        : [],
      slackAppId: slack.appId ?? null,
      tryStartedAt: null,
      completedAt: null,
      connectAgentSkipped,
    };
  }

  app.get('/admin/api/onboarding', async (c) => {
    try {
      const snapshot = await readOnboardingJourney(settings(c));
      if (!snapshot) return c.json({ error: 'onboarding_not_found' }, 404);
      return onboardingResponse(c, snapshot);
    } catch (error) {
      return internalError(c, error);
    }
  });

  app.post('/admin/api/onboarding/provider', async (c) => {
    const parsed = v.safeParse(onboardingProviderSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const snapshot = await readOnboardingJourney(settings(c));
      if (!snapshot) return c.json({ error: 'onboarding_not_found' }, 404);
      if (snapshot.revision !== parsed.output.expectedRevision) {
        return c.json({ error: 'onboarding_changed' }, 409);
      }
      if (snapshot.journey.state === 'complete') return onboardingResponse(c, snapshot);
      const slack = await onboardingSlackContext(c);
      if (!slack.connected || !slack.teamId) {
        return c.json({ error: 'slack_not_connected' }, 409);
      }
      if (!await onboardingProviderReady(c, parsed.output.providerId)) {
        return c.json({ error: 'onboarding_provider_not_configured' }, 409);
      }
      const selected = await selectOnboardingProvider(settings(c), {
        expectedRevision: snapshot.revision,
        workspaceId: slack.teamId,
        providerId: parsed.output.providerId,
      });
      return onboardingResponse(c, selected);
    } catch (error) {
      return internalError(c, error);
    }
  });

  /**
   * The chosen model becomes the workspace default, a legacy workspace cuts
   * over to Chickpea, and the journey starts Try.
   */
  const startOnboardingTryWithModel = async (
    c: Context,
    snapshot: OnboardingSnapshot,
    choice: {
      workspaceId: string;
      providerId: OnboardingProviderId;
      modelId: string;
      expectedDefaultRevision: number;
    },
  ): Promise<Response> => {
    const principal = principalByContext.get(c)!;
    const { workspaceId } = choice;
    const modelOptions = await onboardingModelOptions(c, choice.providerId);
    if (!modelOptions.includes(choice.modelId)) {
      return invalidRequest(c, 'Choose a model from the selected provider.');
    }
    if (!await onboardingProviderReady(c, choice.providerId)) {
      return c.json({ error: 'onboarding_provider_not_configured' }, 409);
    }
    const compatibilityError = await activeCatalogCompatibilityError(
      choice.modelId,
      await resolveOpenAiAuthMethod(settings(c)),
      settings(c), c.env as PlatformEnv | undefined,
    );
    if (compatibilityError) return invalidRequest(c, compatibilityError);
    const slack = await onboardingSlackContext(c);
    if (!slack.connected || !slack.teamId) {
      return c.json({ error: 'slack_not_connected' }, 409);
    }
    if (slack.teamId !== workspaceId) {
      return c.json({ error: 'workspace_mismatch' }, 400);
    }
    const actor = await agentActor(c);
    if (actor.slackTeamId !== workspaceId) {
      return c.json({ error: 'workspace_mismatch' }, 400);
    }
    const installation = await store(c).getWorkspaceInstallation(workspaceId);
    if (!installation) {
      return c.json({ error: 'workspace_installation_required' }, 409);
    }
    if (!(slack.appId ?? installation.appId)) {
      return c.json({ error: 'slack_app_id_required' }, 409);
    }
    try {
      await store(c).putWorkspaceModelDefault({
        workspaceId,
        modelId: choice.modelId,
        provenance: 'admin_selected',
        lastChangedByMembershipId: principal.membershipId,
      }, choice.expectedDefaultRevision);
    } catch (error) {
      if (!(error instanceof WorkspaceModelDefaultRevisionConflictError)) throw error;
      const current = await store(c).getWorkspaceModelDefault(workspaceId);
      if (current?.modelId !== choice.modelId) {
        return c.json({
          error: 'workspace_model_default_revision_conflict',
          expectedRevision: error.expectedRevision,
          actualRevision: error.actualRevision,
          workspaceDefault: await workspaceModelDefaultProjection({
            installation,
            configStore: store(c),
            settingsStore: settings(c),
            platformEnv: c.env as PlatformEnv | undefined,
            runtimeProviders: await modelProviders(c),
          }),
        }, 409);
      }
    }
    const [currentInstallation, currentDefault] = await Promise.all([
      store(c).getWorkspaceInstallation(workspaceId),
      store(c).getWorkspaceModelDefault(workspaceId),
    ]);
    if (!currentInstallation || !currentDefault?.modelId) {
      return c.json({ error: 'workspace_installation_required' }, 409);
    }
    if (currentInstallation.runtimeContract !== 'chickpea-v1') {
      const preflight = await store(c).preflightChickpeaCutover(workspaceId);
      if (preflight.blockers.length) {
        return c.json({
          error: 'chickpea_cutover_preflight_failed',
          blockers: preflight.blockers,
        }, 409);
      }
      try {
        await store(c).activateChickpeaCutover({
          workspaceId,
          expectedInstallationRevision: currentInstallation.revision,
          expectedDefaultRevision: currentDefault.revision,
          defaultReady: true,
        });
      } catch (error) {
        if (error instanceof WorkspaceModelDefaultRevisionConflictError) {
          return c.json({ error: 'workspace_model_default_revision_conflict' }, 409);
        }
        throw error;
      }
    }
    const started = await startOnboardingTry(settings(c), {
      expectedRevision: snapshot.revision,
      agentId: CHICKPEA_AGENT_ID,
      modelId: choice.modelId,
      slackUserId: actor.slackUserId,
    });
    return onboardingResponse(c, started);
  };

  app.post('/admin/api/onboarding/try', async (c) => {
    const parsed = v.safeParse(onboardingTrySchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const snapshot = await readOnboardingJourney(settings(c));
      if (!snapshot) return c.json({ error: 'onboarding_not_found' }, 404);
      if (snapshot.revision !== parsed.output.expectedRevision) {
        return c.json({ error: 'onboarding_changed' }, 409);
      }
      if (snapshot.journey.state === 'complete') return onboardingResponse(c, snapshot);
      const { selectedProviderId: providerId, selectedWorkspaceId: workspaceId } = snapshot.journey;
      if (!providerId || !workspaceId) {
        return c.json({ error: 'onboarding_provider_required' }, 409);
      }
      return await startOnboardingTryWithModel(c, snapshot, {
        workspaceId,
        providerId,
        modelId: parsed.output.modelId,
        expectedDefaultRevision: parsed.output.expectedDefaultRevision,
      });
    } catch (error) {
      return internalError(c, error);
    }
  });

  const PLATFORM_DEFAULT_MODEL = { providerId: 'anthropic', modelId: 'anthropic/claude-opus-5-5' } as const;

  app.post('/admin/api/onboarding/platform', async (c) => {
    const principal = principalByContext.get(c);
    if (!isOwnerSession(principal)) return c.json({ error: 'forbidden' }, 403);
    try {
      const port = platformBilling();
      const installationId = port && requireInstallationScope(c.env as PlatformEnv | undefined)?.installationId;
      if (!port || !installationId) return c.json({ error: 'not_found' }, 404);
      const snapshot = await readOnboardingJourney(settings(c));
      if (!snapshot) return c.json({ error: 'onboarding_not_found' }, 404);
      if (snapshot.journey.state === 'complete' || snapshot.journey.tryStartedAt) return onboardingResponse(c, snapshot);
      const slack = await onboardingSlackContext(c);
      if (!slack.connected || !slack.teamId) return c.json({ error: 'slack_not_connected' }, 409);
      try {
        await port.chooseFunding(installationId, 'platform');
        const selected = await selectOnboardingProvider(settings(c), {
          expectedRevision: snapshot.revision,
          workspaceId: slack.teamId,
          providerId: PLATFORM_DEFAULT_MODEL.providerId,
        });
        const started = await startOnboardingTryWithModel(c, selected, {
          workspaceId: slack.teamId,
          providerId: PLATFORM_DEFAULT_MODEL.providerId,
          modelId: PLATFORM_DEFAULT_MODEL.modelId,
          expectedDefaultRevision: (await store(c).getWorkspaceModelDefault(slack.teamId))?.revision ?? 0,
        });
        if (started.ok) await initializeChickpeaImageDefault(c, slack.teamId, principal.membershipId);
        return started;
      } catch (error) {
        const raced = await readOnboardingJourney(settings(c));
        if (!raced || (raced.journey.state !== 'complete' && !raced.journey.tryStartedAt)) throw error;
        return onboardingResponse(c, raced);
      }
    } catch (error) {
      return internalError(c, error);
    }
  });

  // Connect agent (optional): Skip for now, or "Connect a coding agent
  // instead" to take the Skip back. Nothing else about the journey changes.
  app.post('/admin/api/onboarding/connect-agent', async (c) => {
    const parsed = v.safeParse(onboardingConnectAgentSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const snapshot = await readOnboardingJourney(settings(c));
      if (!snapshot) return c.json({ error: 'onboarding_not_found' }, 404);
      if (snapshot.revision !== parsed.output.expectedRevision) {
        return c.json({ error: 'onboarding_changed' }, 409);
      }
      if (snapshot.journey.state === 'complete') return onboardingResponse(c, snapshot);
      if (!onboardingTryStarted(snapshot.journey)) {
        return c.json({ error: 'onboarding_try_required' }, 409);
      }
      return onboardingResponse(c, await settleOnboardingConnectAgent(settings(c), snapshot.revision, {
        skipped: parsed.output.skipped,
      }));
    } catch (error) {
      return internalError(c, error);
    }
  });

  /**
   * The companion's Connect button: a form post, so no setup link is ever on
   * the page. A connection of the viewer's own teammate that still waits for
   * them gets a link minted now, for the viewer, through reconnect_service's
   * own call, and the tab goes there. Anything else goes back to onboarding.
   */
  app.post(ONBOARDING_CONNECT_FORM_PATH, async (c) => {
    const back = () => {
      c.header('Cache-Control', 'no-store');
      return c.redirect('/admin/onboarding', 303);
    };
    try {
      const form = await c.req.parseBody();
      const ref = typeof form.connection === 'string' ? form.connection.trim() : '';
      if (!ref || ref.length > 200) return back();
      const snapshot = await readOnboardingJourney(settings(c));
      if (snapshot?.journey.state !== 'active' || !onboardingTryStarted(snapshot.journey)) return back();
      const deps = onboardingDeps(c);
      const teammate = await onboardingTeammate(c, deps, await readOnboardingSetup(settings(c)));
      const waiting = teammate?.facts.connections.find((connection) => connection.connectionId === ref);
      if (!teammate || (waiting?.status !== 'waiting_for_setup' && waiting?.status !== 'needs_attention')) return back();
      const { reconnectService } = await import('../management/mcp-v5/connections.ts');
      const result = await reconnectService(deps, { agentId: teammate.agentId, connectionId: ref });
      const url = result.setup?.url;
      if (!url || !sameOrigin(url, requestOrigin(c))) return back();
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      return c.redirect(url, 303);
    } catch {
      return back();
    }
  });

  app.post('/admin/api/onboarding/complete', async (c) => {
    const parsed = v.safeParse(onboardingCompleteSchema, await readJson(c.req));
    if (!parsed.success) return invalidRequest(c);
    try {
      const snapshot = await readOnboardingJourney(settings(c));
      if (!snapshot) return c.json({ error: 'onboarding_not_found' }, 404);
      if (snapshot.revision !== parsed.output.expectedRevision) {
        return c.json({ error: 'onboarding_changed' }, 409);
      }
      if (snapshot.journey.state === 'complete') return onboardingResponse(c, snapshot);
      if (!snapshot.journey.tryStartedAt) {
        return c.json({ error: 'onboarding_try_required' }, 409);
      }
      return onboardingResponse(
        c,
        await completeOnboardingJourney(settings(c), snapshot.revision),
      );
    } catch (error) {
      return internalError(c, error);
    }
  });

  app.get('/admin/api/channels', async (c) => {
    const configStore = store(c);
    const [configuredChannels, grants, agents] = await Promise.all([
      configStore.listChannels(),
      configStore.listAgentChannelGrants(),
      configStore.listUserAgents(),
    ]);
    let discoveredChannels: Awaited<ReturnType<typeof listSlackChannels>>['channels'] = [];
    let discoveryError: string | null = null;
    let discoveryConnected = false;
    let teamInfo: SlackTeamInfo = { teamId: undefined, teamName: undefined };
    try {
      const discovery = await discoverSlackChannels(c);
      discoveredChannels = discovery.channels;
      discoveryConnected = discovery.connected;
      teamInfo = discovery.teamInfo;
    } catch (error) {
      discoveryConnected = true;
      discoveryError = error instanceof SlackChannelsError
        ? error.slackError
        : error instanceof SlackTransportError
          ? error.code
          : 'slack_list_failed';
    }
    const discoveredChannelsById = new Map(
      discoveredChannels.map((channel) => [channel.id, channel]),
    );
    const channelsByKey = new Map(
      configuredChannels.map((channel) => [
        `${channel.workspaceId}\u0000${channel.channelId}`,
        {
          channel,
          discovered: channel.workspaceId === teamInfo.teamId
            ? discoveredChannelsById.get(channel.channelId)
            : undefined,
        },
      ]),
    );
    if (teamInfo.teamId) {
      for (const discovered of discoveredChannels) {
        const key = `${teamInfo.teamId}\u0000${discovered.id}`;
        if (!channelsByKey.has(key)) {
          channelsByKey.set(key, {
            channel: {
              workspaceId: teamInfo.teamId,
              channelId: discovered.id,
              label: discovered.name,
              lifecycle: 'active',
            },
            discovered,
          });
        }
      }
    }
    for (const grant of grants) {
      const key = `${grant.workspaceId}\u0000${grant.channelId}`;
      if (!channelsByKey.has(key)) {
        channelsByKey.set(key, {
          channel: {
            workspaceId: grant.workspaceId,
            channelId: grant.channelId,
            ...(grant.channelLabel ? { label: grant.channelLabel } : {}),
            lifecycle: 'active',
          },
          discovered: grant.workspaceId === teamInfo.teamId
            ? discoveredChannelsById.get(grant.channelId)
            : undefined,
        });
      }
    }
    const grantsByChannel = new Map<string, AgentChannelGrant[]>();
    for (const grant of grants) {
      const key = `${grant.workspaceId}\u0000${grant.channelId}`;
      const current = grantsByChannel.get(key) ?? [];
      current.push(grant);
      grantsByChannel.set(key, current);
    }
    // Slack Channels can be renamed after Chickpea cached their names. Bring
    // stored labels (used by schedules and usage) up to the discovered name.
    await Promise.all([...channelsByKey.entries()].flatMap(([key, { channel, discovered }]) => {
      if (!discovered?.name || discovered.name === discovered.id) return [];
      const storedLabels = [
        ...(configuredChannels.some(({ workspaceId, channelId }) =>
          workspaceId === channel.workspaceId && channelId === channel.channelId)
          ? [channel.label]
          : []),
        ...(grantsByChannel.get(key) ?? []).map((grant) => grant.channelLabel),
      ];
      if (storedLabels.every((label) => label === discovered.name)) return [];
      return [configStore.refreshChannelLabel(channel.workspaceId, channel.channelId, discovered.name)
        .catch(() => false)];
    }));
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    return c.json({
      channels: [...channelsByKey.values()].map(({ channel, discovered }) => {
        const channelGrants = grantsByChannel.get(
          `${channel.workspaceId}\u0000${channel.channelId}`,
        ) ?? [];
        const projectedGrants = channelGrants.map((grant) => {
          const agent = agentsById.get(grant.agentId);
          return {
            agentId: grant.agentId,
            agentName: agent?.name ?? null,
            agentEnabled: agent?.enabled ?? false,
            agentLifecycle: agent?.lifecycle ?? null,
            status: grant.status,
            channelIsPrivate: grant.channelIsPrivate ?? null,
          };
        });
        const readiness = channel.lifecycle === 'archived'
          ? { ready: false, code: 'channel_archived', reasons: ['Channel is archived.'] }
          : channelGrants.length === 0
            ? { ready: false, code: 'no_agents', reasons: ['No Agents are active in this Channel.'] }
            : projectedGrants.some(({ agentName }) => agentName === null)
              ? { ready: false, code: 'agent_missing', reasons: ['A granted Agent no longer exists.'] }
              : projectedGrants.some(({ agentEnabled, agentLifecycle }) =>
                  !agentEnabled || agentLifecycle === 'archived')
                ? { ready: false, code: 'agent_unavailable', reasons: ['A granted Agent is unavailable.'] }
                : channelGrants.some(({ status }) => status !== 'active')
                  ? { ready: false, code: 'grant_needs_attention', reasons: ['An Agent grant needs attention.'] }
                  : discovered?.isMember === false
                    ? { ready: false, code: 'membership_required', reasons: ['Invite Chickpea to this Channel.'] }
                    : { ready: true, code: 'ready', reasons: [] };
        return {
          workspaceId: channel.workspaceId,
          channelId: channel.channelId,
          channelName: discovered?.name ?? channel.label ?? channel.channelId,
          source: discovered
            ? (channelGrants.length > 0
              ? 'granted_and_discovered'
              : 'discovered')
            : 'granted',
          isPrivate: discovered?.isPrivate ?? null,
          isMember: discovered?.isMember ?? null,
          grants: projectedGrants,
          readiness,
          links: {
            channel: `/admin/channels/${encodeURIComponent(channel.workspaceId)}/${encodeURIComponent(channel.channelId)}`,
          },
        };
      }),
      discovery: {
        connected: discoveryConnected,
        error: discoveryError,
      },
    });
  });

  // Server-side channel picker source for the Add-channel form: the browser
  // never touches a Slack token. Cursor-paginated + cached in-isolate (see
  // channels.ts); ?refresh=1 bypasses after the operator invites the bot to a
  // new channel. Fails closed with a clear envelope when Slack is not connected.
  app.get('/admin/api/slack-channels', async (c) => {
    try {
      const { channels, truncated, connected, teamInfo } = await discoverSlackChannels(c);
      if (!connected) return c.json({ error: 'slack_not_configured' }, 409);
      return c.json({
        channels,
        teamId: teamInfo.teamId ?? null,
        teamName: teamInfo.teamName ?? null,
        truncated,
      });
    } catch (err) {
      if (err instanceof SlackChannelsError) {
        // A live Slack rejection (invalid_auth, missing_scope, ...): surface it
        // as a clear 502 envelope rather than a bare internal error.
        return c.json({ error: 'slack_list_failed', detail: err.slackError }, 502);
      }
      if (err instanceof SlackTransportError) {
        return c.json({ error: 'slack_list_failed', detail: err.code }, 502);
      }
      return internalError(c, err);
    }
  });

  app.get('/admin/api/effective-config', async (c) => {
    const key = channelKey(c);
    if (!key) {
      return invalidRequest(c);
    }
    try {
      const configStore = store(c);
      return c.json({
        config: effectiveConfigResponse(
          await resolveEffectiveSlackConfig(key.workspaceId, key.channelId, {
            agents: configStore,
            grants: configStore,
            settings: settings(c),
          }, process.env, c.req.query('agentId'), c.env as PlatformEnv | undefined),
        ),
      });
    } catch (err) {
      if (err instanceof NoAssignmentError || err instanceof UnknownAgentError) {
        return c.json({ error: 'not_found' }, 404);
      }
      if (err instanceof ModelResolutionError) {
        return modelNotResolvable(c, err);
      }
      return internalError(c, err);
    }
  });

  // First-run Slack-connection wizard state: one active encrypted bundle plus
  // the manifest deep-link with this install's events URL substituted
  // server-side. The canonical public revision supplies the team identity.
  app.get('/admin/api/slack-connection', async (c) => {
    try {
      const settingsStore = settings(c);
      const credentials = await describeSlackCredentialSources(
        c.env as PlatformEnv | undefined,
        settingsStore,
        slackCredentialResolutionDependencies(c),
      );
      // Prefer stored metadata. Shared-app installs that predate workspace-name
      // persistence do one best-effort gateway lookup, then cache the result.
      let teamInfo = await readStoredSlackTeamInfo(
        c.env as PlatformEnv | undefined,
        settingsStore,
        slackCredentialResolutionDependencies(c),
      );
      const installations = await store(c).listWorkspaceInstallations();
      const connectedTeamId = teamInfo.teamId;
      const installation = connectedTeamId
        ? installations.find((candidate) => candidate.workspaceId === connectedTeamId)
        : installations[0];
      if (deploymentTenancy(c.env as PlatformEnv | undefined) === 'installation') {
        // The host owns the Slack app, its signing secret, Request URL and
        // manifest; this installation stores only its bot.
        if (installation && !teamInfo.teamName) {
          const descriptor = await slackWorkspaceDescriptor(c);
          if (descriptor?.teamId === installation.workspaceId && descriptor.teamName) {
            teamInfo = { teamId: installation.workspaceId, teamName: descriptor.teamName };
          }
        }
        const connected = installation?.transportMode === 'direct' && credentials.botToken !== 'missing';
        const health = installation?.health ?? 'pending';
        return c.json({
          credentials: { botToken: credentials.botToken, botUserId: credentials.botUserId },
          connected,
          teamId: installation?.workspaceId ?? connectedTeamId ?? null,
          teamName: teamInfo.teamName ?? null,
          appId: installation?.appId ?? null,
          transportMode: 'direct',
          health,
          healthDetail: installation?.healthDetail ?? null,
          gateway: null,
          hosted: true,
          slackPermissions: await hostedSlackPermissions(c, connected && health !== 'revoked' && health !== 'pending'),
        });
      }
      const directConnected =
        credentials.botToken !== 'missing' && credentials.signingSecret !== 'missing';
      const gatewayConnected =
        installation?.transportMode === 'gateway' &&
        Boolean(installation.gatewayBindingId) &&
        installation.health !== 'revoked';
      const gateway = gatewayConnected
        ? await readGatewaySessionStatus(c.env, { observe: true })
        : null;
      let effectiveHealth = installation?.health ?? 'pending';
      let effectiveHealthDetail = installation?.healthDetail ?? null;
      if (gatewayConnected && gateway) {
        // This GET is an observation, not a configuration mutation. Preserve
        // persisted attention states, but never report a stale persisted
        // healthy value when the inbound session is currently unavailable.
        if (effectiveHealth === 'healthy' && !gateway.healthy) {
          effectiveHealth = 'needs_attention';
          effectiveHealthDetail = gateway.detail ?? 'gateway_session_offline';
        }
      }
      if (gatewayConnected && !teamInfo.teamName) {
        const descriptor = await slackWorkspaceDescriptor(c);
        if (descriptor && (!teamInfo.teamId || descriptor.teamId === teamInfo.teamId)) {
          teamInfo = {
            teamId: teamInfo.teamId ?? descriptor.teamId,
            teamName: descriptor.teamName,
          };
        }
      }
      const requestUrl = `${requestOrigin(c)}/channels/slack/events`;
      return c.json({
        credentials,
        connected: Boolean(installation) && (directConnected || gatewayConnected),
        teamId: installation?.workspaceId ?? connectedTeamId ?? null,
        teamName: teamInfo.teamName ?? null,
        appId: installation?.appId ?? null,
        transportMode: installation?.transportMode ?? 'direct',
        health: effectiveHealth,
        healthDetail: effectiveHealthDetail,
        gateway: gateway === null ? null : {
          healthy: gateway.healthy,
          phase: gateway.phase,
          detail: gateway.detail,
          generation: gateway.generation,
          versionId: gateway.versionId ?? null,
        },
        requestUrl,
        manifestUrl: slackManifestUrl(requestUrl),
      });
    } catch (err) {
      return internalError(c, err);
    }
  });

  // Whether a hosted installation's grant lacks scopes this build requests.
  // Only a connected installation that is not revoked or still being set up
  // is judged; the others keep their own Slack card copy.
  const hostedSlackPermissions = async (c: Context, judged: boolean): Promise<SlackPermissionsView> => {
    const principal = principalByContext.get(c);
    const path = hostedSlackPermissionsUpdatePath();
    const canUpdate = Boolean(path && principal && !principal.machine &&
      permissionForRole(principal.role).has('auth.manage'));
    if (!judged) return { status: 'unknown', canUpdate, updatePath: path };
    const env = c.env as PlatformEnv | undefined;
    const { installationId } = requireInstallationScope(env)!;
    const dependencies = slackCredentialResolutionDependencies(c) ?? settings(c);
    const active = await readActiveSlackCredentialMetadata(slackInstallationCredentialId(env), env, dependencies);
    const status = await evaluateSlackPermissions(
      active && {
        installationId,
        revision: active.revision,
        grantedScopes: active.grantedScopes,
        validatedAt: active.validatedAt,
      },
      {
        botToken: async () => (await resolveSlackCredentials(
          env, settings(c), slackCredentialResolutionDependencies(c),
        )).botToken,
        ...(hostedSlackUpdateGrantsUserGroupToken() ? {
          requiredUserGroupTokenWorks: async () => ownerUserGroupTokenWorks(await resolveSlackInstallationCredentials(
            slackInstallationCredentialId(env), env, dependencies,
          ), settings(c)),
        } : {}),
      },
    );
    return { status, canUpdate, updatePath: path };
  };

  // Re-check the CURRENT effective bot token without changing any stored
  // identity. This is deliberately separate from the paste-back wizard:
  // operators can diagnose an existing install without silently backfilling
  // metadata or rotating credentials.
  app.post('/admin/api/slack-connection/test', async (c) => {
    let botToken: string | undefined;
    try {
      botToken = (
        await resolveSlackCredentials(
          c.env as PlatformEnv | undefined,
          settings(c),
          slackCredentialResolutionDependencies(c),
        )
      ).botToken;
    } catch (err) {
      return internalError(c, err);
    }
    if (!botToken) {
      const installation = (await store(c).listWorkspaceInstallations()).find(
        (candidate) => candidate.transportMode === 'gateway' &&
          Boolean(candidate.gatewayBindingId) && candidate.health !== 'revoked',
      );
      if (!installation?.botUserId) {
        return c.json({ error: 'slack_not_configured' }, 409);
      }
      let inboundStatus = await readGatewaySessionStatus(c.env);
      if (!inboundStatus.healthy) {
        // An explicit Admin retry is also the recovery action. A stale or
        // needs-attention runner can otherwise remain observable-but-idle
        // after the gateway Worker is redeployed even though the binding and
        // outbound Slack credential are still healthy.
        await restartCloudflareGatewaySession(c.env);
        inboundStatus = await readGatewaySessionStatus(c.env);
      }
      try {
        const bot = await (await agentSlackTransport(c, installation.workspaceId))
          .lookupMember(installation.botUserId);
        if (
          bot.id !== installation.botUserId ||
          (bot.teamId !== undefined && bot.teamId !== installation.workspaceId) ||
          bot.deleted
        ) {
          return c.json({
            error: 'slack_auth_failed',
            detail: 'gateway_identity_mismatch',
          }, 422);
        }
        if (!inboundStatus.healthy) {
          const healthDetail = inboundStatus.detail ?? 'gateway_session_offline';
          // A reconnect can still be opening immediately after restart. Report
          // live transport health, but do not persist it as an installation
          // failure: that stale warning would survive recovery and downgrade
          // selected-Agent presentation. GET already projects current outages.
          return c.json({
            error: 'slack_gateway_unreachable',
            detail: healthDetail,
          }, 502);
        }
        if (installation.health !== 'healthy' || installation.healthDetail) {
          const current = await store(c).getWorkspaceInstallation(installation.workspaceId);
          if (current && (current.health !== 'healthy' || current.healthDetail)) {
            await store(c).updateWorkspaceInstallation(installation.workspaceId, {
              health: 'healthy',
              healthDetail: null,
            }, current.revision);
          }
        }
        const teamInfo = await readStoredSlackTeamInfo(
          c.env as PlatformEnv | undefined,
          settings(c),
          slackCredentialResolutionDependencies(c),
        );
        return c.json({
          ok: true,
          teamId: installation.workspaceId,
          teamName: teamInfo.teamName ?? null,
          botName: bot.displayName ?? bot.name ?? null,
          botUserId: bot.id,
          transportMode: 'gateway',
        });
      } catch (error) {
        const detail = error instanceof SlackTransportError ? error.code : 'gateway_unreachable';
        if (GATEWAY_RECONNECT_REQUIRED_DETAILS.has(detail)) {
          try {
            const current = await store(c).getWorkspaceInstallation(installation.workspaceId);
            if (current && current.healthDetail !== detail) {
              await store(c).updateWorkspaceInstallation(installation.workspaceId, {
                health: 'needs_attention',
                healthDetail: detail,
              }, current.revision);
            }
          } catch {
            // The diagnostic response is still authoritative for this request;
            // a concurrent installation update will be reflected on reload.
          }
        }
        const diagnostic = error instanceof Error
          ? error.message.replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]').slice(0, 240)
          : 'unknown';
        console.error('[chickpea] shared Slack connection test failed:', detail, diagnostic);
        return c.json({ error: 'slack_gateway_unreachable', detail }, 502);
      }
    }

    let auth;
    try {
      auth = await slackAuthTest(botToken);
    } catch (err) {
      console.error(
        '[chickpea] connection auth.test unreachable:',
        err instanceof Error ? err.message : String(err),
      );
      return c.json({ error: 'slack_unreachable' }, 502);
    }
    if (!auth.ok) {
      return c.json(
        { error: 'slack_auth_failed', ...(auth.error ? { detail: auth.error } : {}) },
        422,
      );
    }
    const missingScopes = missingRequiredSlackBotScopes(auth.grantedScopes);
    if (missingScopes?.length) {
      return c.json({ error: 'slack_missing_scopes', missingScopes }, 422);
    }
    return c.json({
      ok: true,
      teamId: auth.teamId ?? null,
      teamName: auth.teamName ?? null,
      botName: auth.botName ?? null,
      botUserId: auth.botUserId ?? null,
    });
  });

  // A shared-app grant can be revoked independently of the deployment. Let an
  // authenticated Admin replace that grant without reopening first-run setup
  // or recreating Agents and Channel grants. This is deliberately POST-only:
  // opening or prefetching an Admin page must never create a replacement claim.
  const beginSlackGatewayRefresh = async (c: Context): Promise<Response> => {
    try {
      const claim = await createGatewayDeploymentClient(
        c.env as PlatformEnv | undefined,
      ).beginClaim(
        `${requestOrigin(c)}/admin/slack-gateway/refresh/finish`,
        undefined,
        { reconnect: true },
      );
      if ((c.req.header('accept') ?? '').includes('application/json')) {
        return c.json({ authorizationUrl: claim.authorizationUrl });
      }
      return c.redirect(claim.authorizationUrl, 303);
    } catch (error) {
      console.error(
        '[chickpea] shared Slack reconnect failed to start:',
        error instanceof SlackTransportError ? error.code :
          error instanceof Error ? error.message : String(error),
      );
      if ((c.req.header('accept') ?? '').includes('application/json')) {
        return c.json({ error: 'slack_reconnect_start_failed' }, 502);
      }
      return c.redirect('/admin/settings/slack?slack_reconnect=failed', 303);
    }
  };
  // Keep the original endpoint as a compatibility alias for bookmarks and
  // already-rendered Admin tabs; the attached UI uses the neutral refresh URL.
  app.get('/admin/slack-gateway/reconnect', (c) =>
    c.json({ error: 'method_not_allowed' }, 405)
  );
  app.post('/admin/slack-gateway/reconnect', beginSlackGatewayRefresh);
  app.get('/admin/slack-gateway/refresh', (c) =>
    c.json({ error: 'method_not_allowed' }, 405)
  );
  app.post('/admin/slack-gateway/refresh', beginSlackGatewayRefresh);

  const finishSlackGatewayRefresh = async (c: Context): Promise<Response> => {
    try {
      const result = await createGatewayDeploymentClient(
        c.env as PlatformEnv | undefined,
        { productTelemetry: productTelemetry(c) },
      ).refreshClaim();
      if (result.state !== 'bound') {
        return c.redirect('/admin/settings/slack?slack_reconnect=pending', 303);
      }
      refreshNodeGatewaySession(c.env as PlatformEnv | undefined);
      await restartCloudflareGatewaySession(c.env);
      return c.redirect('/admin/settings/slack?slack_reconnect=connected', 303);
    } catch (error) {
      console.error(
        '[chickpea] shared Slack reconnect could not finish:',
        error instanceof SlackTransportError ? error.code :
          error instanceof Error ? error.message : String(error),
      );
      return c.redirect('/admin/settings/slack?slack_reconnect=failed', 303);
    }
  };
  app.get('/admin/slack-gateway/reconnect/finish', finishSlackGatewayRefresh);
  app.get('/admin/slack-gateway/refresh/finish', finishSlackGatewayRefresh);

  // Disconnect is a LOCAL credential removal, not a Slack uninstall/revoke.
  // Environment-managed credentials cannot be removed from a browser, and a
  // partial stored install is treated as read-only rather than implying the
  // app has been fully disconnected.
  app.delete('/admin/api/slack-connection', async (c) => {
    try {
      const settingsStore = settings(c);
      const configStore = store(c);
      const expectedRevision = await readSlackConnectionRevision(
        settingsStore,
        slackCredentialResolutionDependencies(c),
      );
      const sources = await describeSlackCredentialSources(
        c.env as PlatformEnv | undefined,
        settingsStore,
        slackCredentialResolutionDependencies(c),
      );
      const hasStoredCredentials =
        sources.botToken === 'stored' && sources.signingSecret === 'stored';
      if (!hasStoredCredentials) {
        return c.json({ error: 'slack_connection_read_only' }, 409);
      }

      // Clear non-authoritative presentation/setup metadata first. If this
      // store is unavailable, the active credential revision remains intact.
      // Once the credential tombstone wins, a retry may resume from the stale
      // connected lifecycle without restoring or regenerating secrets.
      const applied = await settingsStore.applySettingsPatch({
        delete: [
          SLACK_SETTING_KEYS.teamName,
          SLACK_PENDING_ENVELOPE_SETTING,
        ],
      });
      if (!applied) {
        return c.json(
          {
            error: 'slack_connection_changed',
            message: 'Slack connection changed before it could be disconnected. Try again.',
          },
          409,
        );
      }
      if (hasStoredCredentials) {
        await clearSlackInstallationCredentials(
          slackCredentialWriteTarget(c),
          WORKSPACE_SLACK_INSTALLATION_ID,
          expectedRevision,
        );
      }
      for (const installation of await configStore.listWorkspaceInstallations()) {
        if (installation.transportMode !== 'direct') continue;
        await configStore.updateWorkspaceInstallation(
          installation.workspaceId,
          { health: 'needs_attention', healthDetail: 'credentials_missing' },
          installation.revision,
        );
      }
      return c.json({
        ok: true,
        connected: false,
        slackAppUninstalled: false,
        slackAppRevoked: false,
        configurationPreserved: true,
        message:
          'Disconnected Chickpea locally. The Slack app was not uninstalled or revoked, and Agents, Channel grants, transcripts, and the public URL were preserved.',
      });
    } catch (err) {
      if (err instanceof SlackInstallationCredentialRevisionError) {
        return c.json(
          {
            error: 'slack_connection_changed',
            message: 'Slack connection changed before it could be disconnected. Try again.',
          },
          409,
        );
      }
      return internalError(c, err);
    }
  });

  app.get('/admin/api/slack-behavior', async (c) => {
    try {
      return c.json(
        await resolveSlackBehaviorSettings(
          c.env as PlatformEnv | undefined,
          settings(c),
        ),
      );
    } catch (err) {
      return internalError(c, err);
    }
  });

  app.put('/admin/api/slack-behavior', async (c) => {
    const body = await readJson(c.req);
    const parsed = v.safeParse(slackBehaviorPatchSchema, body);
    if (!parsed.success) {
      return invalidRequest(c);
    }
    const patch = parsed.output as SlackBehaviorPatch;
    const readOnly = envManagedSlackBehaviorKeys(patch);
    if (readOnly.length > 0) {
      return c.json({ error: 'slack_setting_read_only', settings: readOnly }, 409);
    }
    try {
      const settingsStore = settings(c);
      await saveSlackBehaviorSettings(settingsStore, patch);
      return c.json(
        await resolveSlackBehaviorSettings(
          c.env as PlatformEnv | undefined,
          settingsStore,
        ),
      );
    } catch (err) {
      return internalError(c, err);
    }
  });

  // SPA catch-all, registered LAST: every client-routed page path
  // (/admin/agents, /admin/channels/T/C, ...) serves the same page so deep
  // links and refreshes work. Unmatched /admin/api/* stays a 404, never HTML.
  app.get('/admin/sessions', (c) => c.redirect('/admin/channels'));
  app.get('/admin/sessions/*', (c) => c.redirect('/admin/channels'));
  app.get('/admin/profiles', (c) => c.notFound());
  app.get('/admin/profiles/*', (c) => c.notFound());
  app.route('/', createAgentSlackAppAdminRoutes({
    actor: agentActor,
    identity,
    placeInSlack: async (c, agentIds) => {
      const actor = await agentActor(c);
      const transport = await agentSlackTransport(c, actor.slackTeamId);
      const reconciler = presenceReconciler(c, transport, presenceAnnouncements(c, transport));
      const { placeInSlack } = await import('../slack/agent-presence/place-in-slack.ts');
      // The mode is already `shared`, so each Agent's failure is recorded on it, for its Retry; the rest go on.
      for (const agentId of agentIds) {
        await placeInSlack({ reconciler, config: store(c), identity: identity(c) }, agentId).catch(() => undefined);
      }
    },
    ...(options.agentSlackApps ? { service: options.agentSlackApps } : {}),
  }));

  app.get('/admin/*', (c) => {
    const pathname = new URL(c.req.url).pathname;
    if (pathname.startsWith('/admin/api/')) return c.notFound();
    return adminPage(c);
  });

  return app;
}

function slackGatewaySetupPageError(code: string): string {
  switch (code) {
    case 'gateway_setup_changed':
      return 'setup_conflict';
    case 'gateway_not_configured':
    case 'gateway_unreachable':
    case 'gateway_redirect_rejected':
    case 'gateway_rejected':
      return code;
    default:
      return 'gateway_rejected';
  }
}

function mcpOAuthAdminRedirect(
  status: 'connected' | 'cancelled' | 'failed' | 'verification_failed',
  ref: { agentId: string; connectionId: string },
  returnAgentId?: string,
): string {
  const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
  if (connectionAccountId) {
    const destination = returnAgentId && AGENT_ID_PATTERN.test(returnAgentId)
      ? `/admin/agents/${encodeURIComponent(returnAgentId)}`
      : '/admin';
    return `${destination}?oauth=${status}&connection=${encodeURIComponent(connectionAccountId)}&lane=mcp`;
  }
  return (
    `/admin/agents/${encodeURIComponent(ref.agentId)}` +
    `?oauth=${status}&connection=${encodeURIComponent(ref.connectionId)}`
  );
}

function apiOAuthAdminRedirect(
  status: 'connected' | 'cancelled' | 'failed',
  ref: ApiOAuthRef,
  returnAgentId?: string,
): string {
  const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
  if (connectionAccountId) {
    const destination = returnAgentId && AGENT_ID_PATTERN.test(returnAgentId)
      ? `/admin/agents/${encodeURIComponent(returnAgentId)}`
      : '/admin';
    return `${destination}?oauth=${status}&connection=${encodeURIComponent(connectionAccountId)}&lane=api`;
  }
  return (
    `/admin/agents/${encodeURIComponent(ref.agentId)}` +
    `?oauth=${status}&connection=${encodeURIComponent(ref.connectionId)}&lane=api`
  );
}

async function isCurrentApiOAuthConnection(
  configStore: ConfigStore,
  ref: ApiOAuthRef,
  provider: ApiOAuthProvider,
  expectedAgentRevision?: number,
): Promise<boolean> {
  const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
  if (connectionAccountId) {
    const account = await findConnectionAccount(configStore, connectionAccountId);
    if (!account || account.lifecycle === 'revoked') return false;
    return isApiOAuthAccount(account, provider);
  }
  try {
    const agent = await configStore.getAgent(ref.agentId);
    if (expectedAgentRevision !== undefined && agent.revision !== expectedAgentRevision) {
      throw new ApiOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
    }
    const connection = agent.apiConnections.find(
      (candidate) => candidate.id === ref.connectionId,
    );
    return ref.credentialRef !== undefined && !!connection &&
      connection.credentialRef === ref.credentialRef &&
      connection.authMode === 'oauth' &&
      connection.oauthProvider === provider &&
      isValidApiOAuthConnectionPolicy(connection);
  } catch (error) {
    if (error instanceof UnknownAgentError) return false;
    throw error;
  }
}

async function replaceReadyApiOAuthConnection(
  membershipId: string,
  configStore: ConfigStore,
  ref: ApiOAuthRef,
  provider: ApiOAuthProvider,
  identity: { accountName?: string } | undefined,
  accountRevision?: number,
  oauthAttemptId?: string,
): Promise<void> {
  const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
  if (connectionAccountId) {
    const account = await findConnectionAccount(configStore, connectionAccountId);
    if (!account || account.lifecycle !== 'pending' ||
        (accountRevision !== undefined && account.revision !== accountRevision) ||
        (oauthAttemptId !== undefined && account.policy.oauthAttemptId !== oauthAttemptId) ||
        !isApiOAuthAccount(account, provider)) {
      if (account && (
        (accountRevision !== undefined && account.revision !== accountRevision) ||
        (oauthAttemptId !== undefined && account.policy.oauthAttemptId !== oauthAttemptId)
      )) {
        throw new ApiOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
      }
      throw new ApiOAuthError('connection_missing', 'OAuth connection no longer exists');
    }
    await configStore.putConnectionAccount({
      ...account,
      lifecycle: 'ready',
      ...(identity ? { identity } : {}),
    }, account.revision, { kind: 'member', membershipId });
    return;
  }
  const agent = await configStore.getAgent(ref.agentId);
  if (accountRevision !== undefined && agent.revision !== accountRevision) {
    throw new ApiOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
  }
  const index = agent.apiConnections.findIndex(
    (connection) => connection.id === ref.connectionId &&
      ref.credentialRef !== undefined && connection.credentialRef === ref.credentialRef &&
      connection.authMode === 'oauth' &&
      connection.oauthProvider === provider &&
      isValidApiOAuthConnectionPolicy(connection),
  );
  if (index < 0) {
    throw new ApiOAuthError('connection_missing', 'OAuth connection no longer exists');
  }
  const apiConnections = agent.apiConnections.slice();
  const current = apiConnections[index]!;
  apiConnections[index] = {
    ...current,
    lifecycleStatus: 'ready',
    statusText: 'Connected',
    ...(identity ? { identity } : {}),
  };
  await configStore.updateAgent(ref.agentId, {
    apiConnections,
    credentialRequirements: { api: { [current.id]: current.credentialRef! } },
  }, agent.revision, agentEditor(agent, membershipId));
}

async function replacePendingApiOAuthConnection(
  configStore: ConfigStore,
  membershipId: string,
  ref: ApiOAuthRef,
  provider: ApiOAuthProvider,
): Promise<
  | { kind: 'account'; account: ConnectionAccount }
  | { kind: 'agent'; agent: CustomAgentConfig }
> {
  const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
  if (connectionAccountId) {
    const account = await findConnectionAccount(configStore, connectionAccountId);
    if (!account || account.lifecycle === 'revoked' || !isApiOAuthAccount(account, provider)) {
      throw new ApiOAuthError('connection_missing', 'OAuth connection no longer exists');
    }
    const { identity: _identity, ...withoutIdentity } = account;
    return {
      kind: 'account',
      account: await configStore.putConnectionAccount({
      ...withoutIdentity,
      lifecycle: 'pending',
      policy: { ...withoutIdentity.policy, oauthAttemptId: randomUUID() },
      }, account.revision, { kind: 'member', membershipId }),
    };
  }
  const agent = await configStore.getAgent(ref.agentId);
  const index = agent.apiConnections.findIndex(
    (connection) => connection.id === ref.connectionId &&
      ref.credentialRef !== undefined && connection.credentialRef === ref.credentialRef &&
      connection.authMode === 'oauth' &&
      connection.oauthProvider === provider &&
      isValidApiOAuthConnectionPolicy(connection),
  );
  if (index < 0) {
    throw new ApiOAuthError('connection_missing', 'OAuth connection no longer exists');
  }
  const apiConnections = agent.apiConnections.slice();
  const current = apiConnections[index]!;
  const { identity: _identity, ...withoutIdentity } = current;
  apiConnections[index] = {
    ...withoutIdentity,
    lifecycleStatus: 'pending',
    statusText: 'Not connected',
  };
  return {
    kind: 'agent',
    agent: await configStore.updateAgent(ref.agentId, {
      apiConnections,
      credentialRequirements: { api: { [current.id]: current.credentialRef! } },
    }, agent.revision, agentEditor(agent, membershipId)),
  };
}

async function replacePendingMcpOAuthConnection(
  configStore: ConfigStore,
  membershipId: string,
  ref: { agentId: string; connectionId: string },
  serverUrl: string,
  oauthScope?: string,
): Promise<ConnectionAccount> {
  const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
  if (!connectionAccountId) {
    throw new McpOAuthError('connection_missing', 'Agent-owned OAuth connection is missing');
  }
  const account = await findConnectionAccount(configStore, connectionAccountId);
  if (!account || account.lifecycle === 'revoked' || !isMcpOAuthAccount(account, serverUrl)) {
    throw new McpOAuthError('connection_missing', 'OAuth connection no longer exists');
  }
  const { identity: _identity, ...withoutIdentity } = account;
  if (withoutIdentity.policy.kind !== 'mcp') {
    throw new McpOAuthError('connection_missing', 'OAuth connection no longer exists');
  }
  const policy = withoutIdentity.policy;
  const allowedTools = !isMetaAdsMcpConnection(policy) ||
    oauthScope === META_ADS_OAUTH_MANAGEMENT_SCOPE
    ? policy.allowedTools
    : policy.allowedTools.filter((tool) => metaAdsToolEffect(tool) !== 'write');
  // A reviewed connector's policies are compiled again by its review; a custom tool keeps its limit.
  const toolPolicies = isMcpToolReviewRequired(policy)
    ? Object.fromEntries(Object.entries(policy.toolPolicies ?? {}).filter(([tool]) => allowedTools.includes(tool)))
    : withoutMarks(policy.toolPolicies, (tool) => !allowedTools.includes(tool));
  return configStore.putConnectionAccount({
    ...withoutIdentity,
    lifecycle: 'pending',
    policy: {
      ...policy,
      allowedTools,
      toolPolicies,
      ...(oauthScope ? { oauthScope } : {}),
      oauthAttemptId: randomUUID(),
    },
  }, account.revision, { kind: 'member', membershipId });
}

async function findConnectionAccount(
  configStore: ConfigStore,
  connectionAccountId: string,
): Promise<ConnectionAccount | undefined> {
  for (const installation of await configStore.listWorkspaceInstallations()) {
    const account = (await configStore.listConnectionAccounts(installation.workspaceId)).find(
      (candidate) => candidate.id === connectionAccountId,
    );
    if (account) return account;
  }
  return undefined;
}

function isApiOAuthAccount(
  account: ConnectionAccount,
  provider: ApiOAuthProvider,
): boolean {
  return account.policy.kind === 'api' &&
    account.policy.authMode === 'oauth' &&
    account.policy.oauthProvider === provider &&
    Array.isArray(account.policy.oauthScopes) &&
    account.policy.oauthScopes.length > 0;
}

function isMcpOAuthAccount(account: ConnectionAccount, serverUrl?: string): boolean {
  if (account.policy.kind !== 'mcp' || account.policy.authMode !== 'oauth') return false;
  return !serverUrl || sameMcpServerUrl(account.policy.url, serverUrl);
}

async function normalizeApiOAuthPatch(
  agentId: string,
  currentConnections: readonly CustomAgentConfig['apiConnections'][number][],
  nextConnections: readonly CustomAgentConfig['apiConnections'][number][],
  settingsStore: SettingsStore,
  resetConnectionIds: ReadonlySet<string>,
): Promise<CustomAgentConfig['apiConnections']> {
  const currentById = new Map(currentConnections.map((connection) => [connection.id, connection]));
  return Promise.all(nextConnections.map(async (connection) => {
    if (connection.authMode !== 'oauth' || connection.oauthProvider !== 'google') {
      return connection;
    }
    const current = currentById.get(connection.id);
    const sameAuthorization = !resetConnectionIds.has(connection.id) &&
      current?.authMode === 'oauth' &&
      current.oauthProvider === connection.oauthProvider &&
      sameStringSet(current.oauthScopes ?? [], connection.oauthScopes ?? []);
    const sources = sameAuthorization && current
      ? await describeApiOAuthSources(boundApiCredentialRef(agentId, current), settingsStore)
      : { client: 'missing' as const, tokens: 'missing' as const };
    if (sameAuthorization && sources.tokens === 'stored') {
      return {
        ...connection,
        lifecycleStatus: 'ready' as const,
        statusText: current.statusText || 'Connected',
        ...(current.identity ? { identity: current.identity } : {}),
      };
    }
    const { identity: _identity, ...withoutIdentity } = connection;
    return {
      ...withoutIdentity,
      lifecycleStatus: 'pending' as const,
      statusText: 'Not connected',
    };
  }));
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

interface VerifyMcpOAuthConnectionInput {
  membershipId: string;
  ref: { agentId: string; connectionId: string; credentialRef?: string };
  configStore: ConfigStore;
  platformEnv?: PlatformEnv;
  discoverMcp: (input: McpConnectInput) => Promise<McpDiscoveryResult>;
  identifyMcp: (input: McpIdentityInput) => Promise<McpConnectionIdentity | undefined>;
  resolveMcpOAuthToken: (
    input: ResolveMcpOAuthAccessInput,
    dependencies: McpOAuthDependencies,
  ) => Promise<string>;
  oauthDependencies: McpOAuthDependencies;
  accountRevision?: number;
  oauthAttemptId?: string;
  validateAuthorization?: () => Promise<void>;
}

async function verifyAndStoreMcpOAuthConnection(
  input: VerifyMcpOAuthConnectionInput,
): Promise<void> {
  await input.validateAuthorization?.();
  const connectionAccountId = connectionAccountIdFromOAuthRef(input.ref);
  let connection: McpConnectionConfig | undefined;
  let oauthRef = input.ref;
  if (connectionAccountId) {
    const account = await findConnectionAccount(input.configStore, connectionAccountId);
    if (account?.policy.kind === 'mcp' && account.policy.authMode === 'oauth') {
      connection = {
        id: account.id,
        displayName: account.label,
        url: account.policy.url,
        transport: account.policy.transport,
        authMode: 'oauth',
        headerNames: [...account.policy.headerNames],
        enabled: true,
        lifecycleStatus: 'pending',
        statusText: '',
        discoveredTools: [...account.policy.discoveredTools],
        allowedTools: [...account.policy.allowedTools],
        ...(account.policy.oauthScope ? { oauthScope: account.policy.oauthScope } : {}),
        ...(account.policy.presetId ? { presetId: account.policy.presetId } : {}),
      };
    }
  } else {
    const agent = await input.configStore.getAgent(input.ref.agentId);
    connection = agent.mcpServers.find(
      (entry) => entry.id === input.ref.connectionId,
    );
    if (connection) {
      const liveRef = boundMcpCredentialRef(agent.id, connection);
      if (input.ref.credentialRef !== undefined &&
          input.ref.credentialRef !== liveRef.credentialRef) {
        throw new McpOAuthError('connection_missing', 'OAuth connection no longer exists');
      }
      oauthRef = liveRef;
    }
  }
  if (!connection || connection.authMode !== 'oauth') {
    throw new McpOAuthError('connection_missing', 'OAuth connection no longer exists');
  }
  const validated = validateMcpUrl(connection.url);
  if (!validated.ok) throw new McpBlockedUrlError(validated.reason);
  const accessToken = await input.resolveMcpOAuthToken(
    { ref: oauthRef, serverUrl: validated.url },
    input.oauthDependencies,
  );
  const secrets = connectionAccountId
    ? { headers: {} }
    : await resolveMcpSecrets(
        boundMcpCredentialRef(input.ref.agentId, connection),
        connection.headerNames,
        input.platformEnv,
        input.oauthDependencies.settings,
      );
  secrets.bearer = accessToken;
  const headers = buildMcpRequestHeaders('oauth', secrets);
  const authorizeRequest = async () => {
    await input.validateAuthorization?.();
    if (connectionAccountId) {
      const current = await findConnectionAccount(input.configStore, connectionAccountId);
      if (!current || current.lifecycle === 'revoked' || !isMcpOAuthAccount(current, validated.url) ||
          (input.accountRevision !== undefined && current.revision !== input.accountRevision) ||
          (input.oauthAttemptId !== undefined &&
            (current.policy.kind !== 'mcp' || current.policy.oauthAttemptId !== input.oauthAttemptId))) {
        throw new McpOAuthError('connection_missing', 'OAuth connection no longer exists');
      }
      return;
    }
    const currentAgent = await input.configStore.getAgent(oauthRef.agentId);
    const current = currentAgent.mcpServers.find(({ id }) => id === oauthRef.connectionId);
    if (!current || current.authMode !== 'oauth' ||
        boundMcpCredentialRef(currentAgent.id, current).credentialRef !== oauthRef.credentialRef ||
        !sameMcpServerUrl(current.url, validated.url)) {
      throw new McpOAuthError('connection_missing', 'OAuth connection no longer exists');
    }
  };

  try {
    await authorizeRequest();
    const discovery = await input.discoverMcp({
      id: connection.id,
      url: validated.url,
      transport: connection.transport,
      headers,
      authorizeRequest,
      grantedTools: connection.allowedTools,
    });
    let identity: McpConnectionIdentity | undefined;
    try {
      await authorizeRequest();
      identity = await input.identifyMcp({
        id: connection.id,
        url: validated.url,
        transport: connection.transport,
        headers,
        ...(connection.presetId ? { presetId: connection.presetId } : {}),
        authorizeRequest,
      });
    } catch (error) {
      console.warn(
        `[chickpea] MCP identity probe failed (${connection.id}): ` +
          mcpDebugText(error),
      );
    }
    await authorizeRequest();
    await replaceVerifiedMcpConnection(input.membershipId, input.configStore, input.ref, connection, {
      lifecycleStatus: 'ready',
      statusText:
        `Connected · ${discovery.tools.length} tool` +
        (discovery.tools.length === 1 ? '' : 's'),
      discovery,
      lastCheckedAt: Date.now(),
      ...(identity ? { identity } : {}),
    }, input.accountRevision, input.oauthAttemptId);
  } catch (error) {
    if (!(error instanceof AuthorizationError)) {
      await replaceVerifiedMcpConnection(input.membershipId, input.configStore, input.ref, connection, {
        lifecycleStatus: 'failed',
        statusText: (await adminMcpFailure(error, connection.url, 'sign_in')).message,
        lastCheckedAt: Date.now(),
      }, input.accountRevision, input.oauthAttemptId).catch(() => undefined);
    }
    throw error;
  }
}

type VerifiedMcpConnectionResult = Pick<
  McpConnectionConfig,
  'statusText' | 'lastCheckedAt'
> &
  (
    | {
        lifecycleStatus: 'ready';
        discovery: McpDiscoveryResult;
        identity?: McpConnectionIdentity;
      }
    | {
        lifecycleStatus: 'failed';
      }
  );

async function replaceVerifiedMcpConnection(
  membershipId: string,
  configStore: ConfigStore,
  ref: { agentId: string; connectionId: string; credentialRef?: string },
  original: McpConnectionConfig,
  result: VerifiedMcpConnectionResult,
  accountRevision?: number,
  oauthAttemptId?: string,
): Promise<void> {
  const connectionAccountId = connectionAccountIdFromOAuthRef(ref);
  if (connectionAccountId) {
    const account = await findConnectionAccount(configStore, connectionAccountId);
    if (!account || account.lifecycle !== 'pending' ||
        (accountRevision !== undefined && account.revision !== accountRevision) ||
        (oauthAttemptId !== undefined && account.policy.oauthAttemptId !== oauthAttemptId) ||
        account.policy.kind !== 'mcp' || account.policy.authMode !== 'oauth' ||
        !sameMcpServerUrl(account.policy.url, original.url)) {
      if (account && (
        (accountRevision !== undefined && account.revision !== accountRevision) ||
        (oauthAttemptId !== undefined && account.policy.oauthAttemptId !== oauthAttemptId)
      )) {
        throw new McpOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
      }
      throw new McpOAuthError('connection_missing', 'OAuth connection no longer exists');
    }
    if (result.lifecycleStatus === 'failed') {
      if (!await markConnectionAccountNeedsAttention(configStore, account, attentionNow('sign_in_failed'))) {
        throw new McpOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
      }
      return;
    }
    const policy = account.policy;
    const discoveredTools = result.discovery.tools;
    // Outside review mode a custom server keeps its grant when it was listed before, as allowedToolsAfterMcpDiscovery
    // does, but a first sign-in here grants nothing until the person chooses: that function would grant every tool.
    const allowedTools = policy.presetId
      ? allowedToolsAfterMcpDiscovery(policy, discoveredTools)
      : policy.toolsListed && !isMcpToolReviewRequired(policy)
        ? [...policy.allowedTools]
        : discoveredTools.map((tool) => tool.name).filter((name) => policy.allowedTools.includes(name));
    await configStore.putConnectionAccount({
      ...account,
      lifecycle: 'ready',
      policy: { ...withListing(policy, result.discovery, Date.now()), allowedTools },
      ...(result.identity ? { identity: result.identity } : {}),
    }, account.revision, { kind: 'member', membershipId });
    return;
  }
  const latest = await configStore.getAgent(ref.agentId);
  const index = latest.mcpServers.findIndex(
    (entry) =>
      entry.id === ref.connectionId &&
      ref.credentialRef !== undefined && entry.credentialRef === ref.credentialRef &&
      entry.credentialRef === original.credentialRef &&
      entry.authMode === 'oauth' &&
      sameMcpServerUrl(entry.url, original.url),
  );
  if (index < 0) {
    throw new McpOAuthError('connection_missing', 'OAuth connection no longer exists');
  }
  const current = latest.mcpServers[index]!;
  const { identity: _priorIdentity, ...policy } = current;
  const mcpServers = latest.mcpServers.slice();
  // A legacy Agent row keeps no listing record: config_agents.mcp_servers_json never stored one.
  if (result.lifecycleStatus === 'ready') {
    const { discovery, ...observed } = result;
    mcpServers[index] = {
      ...policy,
      ...observed,
      discoveredTools: discovery.tools,
      allowedTools: allowedToolsAfterMcpDiscovery(current, discovery.tools),
    };
  } else {
    mcpServers[index] = { ...policy, ...result };
  }
  await configStore.updateAgent(ref.agentId, {
    mcpServers,
    credentialRequirements: { mcp: { [current.id]: current.credentialRef! } },
  }, latest.revision, agentEditor(latest, membershipId));
}

async function restartCloudflareGatewaySession(rawEnv: unknown): Promise<void> {
  const env = (rawEnv ?? {}) as Record<string, unknown>;
  const namespace = env.SLACK_GATEWAY_SESSION as {
    idFromName(name: string): unknown;
    get(id: unknown): { restart(): Promise<void> };
  } | undefined;
  if (!namespace || deploymentTenancy(env) === 'installation') return;
  await namespace.get(namespace.idFromName('deployment')).restart();
}

async function readGatewaySessionStatus(
  rawEnv: unknown,
  options: { observe?: boolean; confirm?: boolean } = {},
): Promise<GatewaySessionStatusSnapshot> {
  const env = (rawEnv ?? {}) as Record<string, unknown>;
  const namespace = env.SLACK_GATEWAY_SESSION as {
    idFromName(name: string): unknown;
    get(id: unknown): {
      status(): Promise<GatewaySessionStatusSnapshot>;
      observe?(): Promise<GatewaySessionStatusSnapshot>;
      confirmDelivery?(deployedVersion?: string): Promise<GatewaySessionStatusSnapshot>;
    };
  } | undefined;
  // A deployment serving many installations has no shared-app session.
  if (namespace && deploymentTenancy(env) === 'installation') {
    return reconcileGatewaySessionStatus(undefined, undefined);
  }
  if (namespace) {
    try {
      const stub = namespace.get(namespace.idFromName('deployment'));
      // Deployment readiness must see the woken session, and the gateway must
      // answer on it; an Admin observation reads the snapshot and lets the
      // wake run behind the response.
      const status = await timed('gw', () =>
        options.confirm && typeof stub.confirmDelivery === 'function' ? stub.confirmDelivery(cloudflareWorkerVersionId(rawEnv))
          : options.observe && typeof stub.observe === 'function' ? stub.observe() : stub.status());
      if (typeof status?.healthy === 'boolean') {
        const currentVersion = cloudflareWorkerVersionId(rawEnv);
        if (currentVersion && status.versionId !== currentVersion) {
          return {
            healthy: false,
            phase: 'stale',
            detail: 'gateway_session_stale_version',
            generation: status.generation,
            versionId: status.versionId ?? null,
          };
        }
        return status;
      }
    } catch {
      // A missing or unreachable live-health RPC is itself an offline inbound
      // path. The outbound Slack diagnostic still runs and may provide a
      // narrower reconnect-required detail.
    }
  } else {
    const nodeStatus = nodeGatewaySessionStatus();
    if (nodeStatus) return nodeStatus;
  }
  return reconcileGatewaySessionStatus(undefined, undefined);
}

function authResponseHeaders(c: Context): void {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self' data: https://*.slack-edge.com https://secure.gravatar.com; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
}

function isValidRecoveryConfiguration(token: string): boolean {
  try {
    decodeRecoverySecret(token);
    return true;
  } catch {
    return false;
  }
}

function validAuthFormPost(c: Context, expectedOrigin: string): boolean {
  return authFormPostFailureReason(c, expectedOrigin) === null;
}

function authFormPostFailureReason(c: Context, expectedOrigin: string): string | null {
  if (c.req.method !== 'POST') return 'method';
  const fetchSite = c.req.header('sec-fetch-site');
  let normalizedExpected: string;
  try {
    normalizedExpected = new URL(expectedOrigin).origin;
  } catch {
    return 'expected_origin';
  }
  const origin = c.req.header('origin');
  if (origin === 'null' && (
    isLoopbackHttpOrigin(normalizedExpected) || fetchSite === 'same-origin'
  )) {
    // Headless Chrome and embedded browsers can give their document an opaque
    // origin. On hosted HTTPS, accept that only when the browser-controlled
    // Fetch Metadata header still proves the navigation is same-origin. Local
    // loopback previews keep their existing capability-gated exception because
    // some embedded clients omit Fetch Metadata there.
  } else if (origin) {
    let normalizedActual: string;
    try {
      normalizedActual = new URL(origin).origin;
    } catch {
      return 'origin_invalid';
    }
    if (normalizedActual !== normalizedExpected) return 'origin_mismatch';
  } else if (fetchSite !== 'same-origin') {
    // Some embedded browsers omit Origin. Fetch Metadata is the remaining
    // browser-authenticated CSRF signal: only an exact same-origin navigation
    // is accepted. `same-site` is deliberately insufficient because a sibling
    // subdomain is not this Admin origin.
    return 'origin_missing';
  }
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site') return 'fetch_site';
  const mediaType = c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/x-www-form-urlencoded') return 'content_type';
  const length = Number(c.req.header('content-length') ?? 0);
  if (!Number.isFinite(length) || length < 0 || length > MAX_AUTH_SETUP_BODY_BYTES) return 'content_length';
  return null;
}

function isLoopbackHttpOrigin(value: string): boolean {
  const url = new URL(value);
  return url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function slackSetupHttpsRequirement(value: string): { loopback: boolean } | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return undefined;
    return { loopback: isLoopbackHttpOrigin(url.origin) };
  } catch {
    return { loopback: false };
  }
}

function boundedSetupField(value: string | undefined, maximum: number): string {
  const normalized = value?.trim() ?? '';
  if (!normalized || normalized.length > maximum || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new SlackAppCreationError('setup_invalid', 'Slack setup input is invalid.');
  }
  return normalized;
}

function parseSetupManifest(value: string | undefined): unknown {
  const normalized = value?.trim() ?? '';
  if (!normalized || normalized.length > 7_500) {
    throw new SlackAppCreationError('setup_invalid', 'Slack setup input is invalid.');
  }
  // Exported manifests and our own form use multiline JSON. Let the JSON parser
  // validate its whitespace; credentials still use the strict single-line guard.
  return JSON.parse(normalized);
}

function slackInstallResultRedirect(result: SlackInstallOAuthResult): string {
  const query = new URLSearchParams({
    slack_install: result.status,
    destination: result.destination,
  });
  return `/admin/setup?${query.toString()}`;
}

function safeSlackInstallStatus(value: string | undefined): string | undefined {
  return value && [
    'approval_pending', 'denied', 'cancelled', 'expired', 'waiting_events', 'bot_installed',
  ].includes(value) ? value : undefined;
}

function slackInstallPublicError(error: unknown): string {
  return error instanceof SlackInstallOAuthError ? error.code : 'install_unavailable';
}

function slackInstallHttpStatus(error: unknown): 400 | 409 | 410 | 502 | 503 {
  if (!(error instanceof SlackInstallOAuthError)) return 400;
  if (error.code === 'expired_state') return 410;
  if (error.code === 'stale_revision') return 409;
  if (error.code === 'processing') return 409;
  if (error.code === 'slack_unreachable') return 503;
  if (['directory_unavailable', 'channel_unavailable'].includes(error.code)) return 502;
  return 400;
}

function clearSlackInstallBrowserCookie(c: Context): void {
  deleteCookie(c, SLACK_INSTALL_BROWSER_COOKIE, {
    path: '/auth/slack/install', secure: true, httpOnly: true, sameSite: 'Lax',
  });
}

function recoveryCookieOptions() {
  return {
    path: '/', secure: true, httpOnly: true, sameSite: 'Lax' as const,
    maxAge: 15 * 60,
  };
}

function clearSlackRecoveryCookies(c: Context): void {
  deleteCookie(c, SLACK_RECOVERY_SESSION_COOKIE, recoveryCookieOptions());
  deleteCookie(c, SLACK_RECOVERY_BROWSER_COOKIE, recoveryCookieOptions());
}

async function recoveryLimiterSuccess(
  limiter: AuthRateLimiter,
  source: string,
  action: string,
): Promise<void> {
  await Promise.all([
    limiter.recordSuccess('slack_recovery_source', source),
    limiter.recordSuccess('slack_recovery_deployment', 'deployment'),
    limiter.recordSuccess(`slack_recovery_${action}`, source),
  ]);
}

function slackRecoveryPublicMessage(error: unknown): string {
  if (!(error instanceof SlackCredentialRecoveryError)) {
    return 'Recovery could not continue. No active credential was changed.';
  }
  switch (error.code) {
    case 'app_mismatch': return 'These credentials belong to a different Slack app.';
    case 'workspace_mismatch': return 'This app grant belongs to a different Slack workspace.';
    case 'manifest_mismatch': return 'The Slack app contract differs beyond the permitted deployment URLs.';
    case 'missing_scopes': return 'Slack did not grant every required bot permission.';
    case 'slack_unreachable': return 'Slack is unavailable. The existing credential remains active; retry later.';
    case 'events_unverified': return 'The signed Slack Events challenge has not been verified yet.';
    case 'session_expired': return 'This 15-minute recovery session expired.';
    case 'session_consumed': return 'This recovery session was already consumed.';
    case 'grant_reused': return 'This one-time deployment recovery token was already used.';
    case 'parallel_recovery': return 'Another recovery session is already active.';
    default: return 'Recovery could not continue. No active credential was changed.';
  }
}

function slackRecoveryHttpStatus(error: unknown): 400 | 401 | 409 | 410 | 502 | 503 {
  if (!(error instanceof SlackCredentialRecoveryError)) return 400;
  if (['invalid_grant', 'invalid_session', 'wrong_browser'].includes(error.code)) return 401;
  if (['session_expired', 'session_consumed', 'grant_reused'].includes(error.code)) return 410;
  if (['parallel_recovery', 'processing', 'stale_revision'].includes(error.code)) return 409;
  if (error.code === 'slack_unreachable') return 503;
  if (error.code === 'events_unverified') return 502;
  return 400;
}

function encodeSlackOidcCookie(
  purpose: 'first_owner' | 'login' | 'invitation',
  browserBinding: string,
  nonce: string,
  destination: string,
): string {
  return `${purpose}.${browserBinding}.${nonce}.${encodeURIComponent(safeSlackOidcDestination(purpose, destination))}`;
}

function decodeSlackOidcCookie(value: string | undefined): {
  purpose: 'first_owner' | 'login' | 'invitation';
  browserBinding: string;
  nonce: string;
  destination: string;
} | undefined {
  if (!value || value.length > 1_500) return undefined;
  const [purpose, browserBinding, nonce, ...destinationParts] = value.split('.');
  if (destinationParts.length === 0 ||
      (purpose !== 'first_owner' && purpose !== 'login' && purpose !== 'invitation') ||
      !browserBinding || browserBinding.length < 32 || browserBinding.length > 512 ||
      !nonce || nonce.length < 32 || nonce.length > 512 ||
      /\s/.test(browserBinding) || /\s/.test(nonce)) return undefined;
  let destination: string;
  try {
    destination = safeSlackOidcDestination(purpose, decodeURIComponent(destinationParts.join('.')));
  }
  catch { return undefined; }
  return { purpose, browserBinding, nonce, destination };
}

function clearSlackOidcBrowserCookie(c: Context): void {
  deleteCookie(c, SLACK_OIDC_BROWSER_COOKIE, {
    path: '/auth/slack/oidc', secure: true, httpOnly: true, sameSite: 'Lax',
  });
}

function slackOidcPublicError(error: unknown): string {
  return error instanceof SlackOidcError ? error.code : 'identity_unavailable';
}

function slackOidcHttpStatus(error: unknown): 400 | 403 | 409 | 410 | 503 {
  if (!(error instanceof SlackOidcError)) return 400;
  if (error.code === 'expired_state') return 410;
  if (error.code === 'invitation_unavailable') return 410;
  if (['processing', 'stale_revision'].includes(error.code)) return 409;
  if (error.code === 'slack_unreachable') return 503;
  if (error.code === 'session_unavailable') return 503;
  if (['inactive_user', 'user_mismatch', 'workspace_mismatch'].includes(error.code)) return 403;
  return 400;
}

function slackInvitationClientScript(): string {
  return `(function () {
  "use strict";
  var storageKey = "chickpea.slack-invitation.v1";
  var state = document.documentElement.getAttribute("data-invitation-state") || "";
  if (state === "complete") {
    try { sessionStorage.removeItem(storageKey); } catch (_) {}
    var destination = document.documentElement.getAttribute("data-destination") || "/admin";
    if (!/^\\/admin(?:\\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*)?$/.test(destination)) destination = "/admin";
    location.replace(destination);
    return;
  }
  if (state === "unavailable") {
    try { sessionStorage.removeItem(storageKey); } catch (_) {}
    return;
  }
  if (state !== "ready") return;
  var locator = "";
  try {
    var fragment = new URLSearchParams(location.hash.slice(1));
    locator = fragment.get("invite") || "";
    if (locator) sessionStorage.setItem(storageKey, locator);
    if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  } catch (_) {}
  if (!locator) {
    try { locator = sessionStorage.getItem(storageKey) || ""; } catch (_) {}
  }
  if (locator.length < 32 || locator.length > 512 || /\\s/.test(locator)) {
    locator = "";
    try { sessionStorage.removeItem(storageKey); } catch (_) {}
  }
  var input = document.getElementById("invitation-locator");
  var submit = document.getElementById("invitation-submit");
  var status = document.getElementById("invitation-status");
  if (input) input.value = locator;
  if (submit) submit.disabled = !locator;
  if (status) status.textContent = locator
    ? "Invitation ready. Slack will verify the exact invited account."
    : "This invitation link is missing or no longer available.";
  locator = "";
})();`;
}

function authSourceKey(c: Context): string {
  return requestAuthSourceKey(c.req.raw);
}

async function readForm(c: Context): Promise<Record<string, string>> {
  const raw = await c.req.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_AUTH_SETUP_BODY_BYTES) return {};
  return Object.fromEntries(new URLSearchParams(raw));
}

// Per-isolate memo of the last origin we wrote to each installation's
// slack.publicUrl, so the opportunistic persist below is a no-op read/write on
// the steady state (every admin request would otherwise hit the settings store).
const MAX_PERSISTED_PUBLIC_URLS = 64;
const lastPersistedPublicUrls = new Map<string, string>();

/**
 * Persist the request origin as slack.publicUrl so the Slack reply footer /
 * onboarding "Configure" deep link works on a button deploy where
 * SLACK_TAG_PUBLIC_URL is never set. Best-effort and non-blocking to the
 * response: an env pin already wins at resolution time, and a settings write
 * failure must never break an admin request. Skips the write when the origin is
 * unchanged since this isolate last wrote it.
 */
async function persistRequestOrigin(c: Context, store: SettingsStore): Promise<void> {
  const origin = requestOrigin(c);
  const env = c.env as PlatformEnv | undefined;
  const key = installationCacheKey(env);
  if (!origin || origin === lastPersistedPublicUrls.get(key)) {
    return;
  }
  try {
    await store.setSetting(SLACK_SETTING_KEYS.publicUrl, origin);
    primeStoredSlackPublicUrl(origin, env);
    if (!lastPersistedPublicUrls.has(key) && lastPersistedPublicUrls.size >= MAX_PERSISTED_PUBLIC_URLS) {
      lastPersistedPublicUrls.clear();
    }
    lastPersistedPublicUrls.set(key, origin);
  } catch (err) {
    console.error(
      '[chickpea] failed to persist slack.publicUrl:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * Store the canonical origin a Slack setup step pinned as slack.publicUrl:
 * the app's Request URLs name it, and an install signed in through Slack never
 * makes the unsigned Admin request persistRequestOrigin serves. Setup steps are
 * rare, so this reads the stored value rather than trusting that function's
 * per-isolate memo, which cannot see a different store.
 */
async function persistPinnedSetupOrigin(
  store: SettingsStore,
  origin: string,
  env: PlatformEnv | undefined,
): Promise<void> {
  try {
    if (await store.getSetting(SLACK_SETTING_KEYS.publicUrl) !== origin) {
      await store.setSetting(SLACK_SETTING_KEYS.publicUrl, origin);
    }
    primeStoredSlackPublicUrl(origin, env);
  } catch (err) {
    console.error(
      '[chickpea] failed to persist slack.publicUrl:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * Slack's "create an app from a manifest" deep link. The committed manifest
 * carries the `https://<YOUR_PUBLIC_HOST>` placeholder in its URL fields;
 * substituting the real origin here (server-side, from the admin request)
 * removes the copy-the-events-URL step entirely. `$schema` is editor tooling,
 * not part of Slack's manifest schema — strip it from the deep link.
 */
function slackManifestUrl(requestUrl: string): string {
  // Preserve the local Node admin response shape even though Slack itself will
  // reject a non-HTTPS Request URL. Public installs take the validated builder
  // path below; the Admin UI already explains that setup needs its public URL.
  if (new URL(requestUrl).protocol !== 'https:') {
    const manifest = structuredClone(slackAppManifest);
    manifest.settings.event_subscriptions.request_url = requestUrl;
    return `https://api.slack.com/apps?new_app=1&manifest_json=${
      encodeURIComponent(JSON.stringify(manifest))
    }`;
  }
  const origin = new URL(requestUrl).origin;
  return slackManifestPrefillUrl(buildSlackAppManifest({
    kind: 'workspace_app',
    origin,
    appName: slackAppManifest.display_information.name,
    botDisplayName: slackAppManifest.features.bot_user.display_name,
  }));
}

// Any GET under /admin that is a PAGE navigation (the SPA serves every
// client-routed path), as opposed to an /admin/api/* call.
function isAdminPageGet(c: Context): boolean {
  if (c.req.method !== 'GET') return false;
  const pathname = c.req.path;
  return (
    pathname === '/admin' ||
    (pathname.startsWith('/admin/') && !pathname.startsWith('/admin/api/'))
  );
}

// Standalone-only surfaces: first-run and manual setup, recovery, the Slack
// app's install and sign-in, the gateway, deployment activation, the QA lane
// environment bridge, the legacy configuration cutover, the ChatGPT plan
// handoff, the browser's Browserbase key, the request
// to install or remove the coding sandbox, which only whoever deploys can
// complete, and creating, storing or removing the deployment's own GitHub App
// (the host owns the platform App). The host's policy owns the sandbox's
// runtime settings, so only its status stays served.
const STANDALONE_ONLY_PREFIXES = [
  '/admin/setup',
  '/admin/recovery',
  '/admin/slack-gateway',
  '/auth/slack',
  '/internal/deployment',
  '/internal/environment',
  '/admin/api/chickpea-cutover',
  '/auth/chatgpt-plan',
  '/admin/api/browser',
  '/admin/api/sandbox/install',
  // Creating and storing an installation's own GitHub App: its manifest and both setup callbacks.
  '/admin/api/github/manifest',
  '/admin/api/github/setup',
  '/oauth/github/setup',
] as const;

/** Whether a request names one of an Agent's website-login routes, however its path repeats or ends in slashes. */
function websiteLoginRoute(path: string): boolean {
  return /^\/admin\/api\/agents\/[^/]+\/website-logins(?:\/|$)/.test(canonicalRoutePath(path));
}

/** A deployment serving many installations offers website logins while its host's browser is on. */
function hostedWebsiteLoginsOffered(): boolean {
  return hostedBrowserConfigured() && hostedBrowserPolicy().enabled;
}

/**
 * Whether a deployment serving many installations serves a website-login
 * route. While its host's browser is off, saved logins can still be listed
 * and removed, so a person can delete a stored password; adding one or
 * changing a level waits until the browser is on. Without the host's port,
 * none is served.
 */
function hostedWebsiteLoginRoute(method: string): boolean {
  if (!hostedBrowserConfigured()) return false;
  return hostedBrowserPolicy().enabled || method === 'GET' || method === 'DELETE';
}

function canonicalRoutePath(path: string): string {
  return path.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
}

/** Whether a request names a standalone-only surface, however its path repeats or ends in slashes. */
function standaloneOnlyRoute(method: string, path: string): boolean {
  const canonical = canonicalRoutePath(path);
  if (/^\/admin\/api\/agents\/[^/]+\/funding$/.test(canonical)) return true;
  // Removing the stored Slack credentials is the host's installation lifecycle.
  if (method === 'DELETE' && canonical === '/admin/api/slack-connection') return true;
  // The host's policy owns a hosted coding sandbox; its status stays readable.
  if ((method === 'PUT' || method === 'PATCH') && canonical === '/admin/api/sandbox/status') return true;
  // The host's platform GitHub App is the only one: no installation removes it whole (it disconnects one account).
  if (method === 'DELETE' && canonical === '/admin/api/github') return true;
  return STANDALONE_ONLY_PREFIXES.some((prefix) => canonical === prefix || canonical.startsWith(`${prefix}/`));
}

/**
 * An Admin page needs the permission its data API asks for, so a page someone
 * reaches inside the app also loads when they reload or deep-link it.
 */
function permissionForAdminPage(path: string): Permission {
  if (path === ADMIN_PATH || path === '/admin/agents' || path.startsWith('/admin/agents/')) return 'agent.create';
  if (path === '/admin/team') return 'team.view';
  // Settings → MCP reads only GET /admin/api/mcp-clients, which every
  // signed-in person may read.
  if (path === ADMIN_CODING_AGENTS_PATH) return 'account.view';
  // Every signed-in person manages their own connected apps.
  if (path === ADMIN_CONNECTED_APPS_PATH) return 'account.view';
  // Everyone sees the plan's usage; only an Owner's page offers to buy.
  if (path === '/admin/plan') return 'account.view';
  return 'admin.configure';
}

/**
 * Where a signed-in person lands from an Admin page they may not open, as the
 * app's own navigation does: a Settings path opens their Settings page, and
 * anything else opens Admin home. Every signed-in person may open both.
 */
function refusedAdminPageDestination(path: string): string {
  return path === ADMIN_SETTINGS_PATH || path.startsWith(`${ADMIN_SETTINGS_PATH}/`)
    ? ADMIN_CODING_AGENTS_PATH
    : ADMIN_PATH;
}

function permissionForAdminRequest(c: Context, _principal: AuthPrincipal): Permission {
  if (
    c.req.method === 'GET' &&
    ['/admin/slack-gateway/reconnect', '/admin/slack-gateway/refresh'].includes(c.req.path)
  ) return 'account.view';
  if (isAdminPageGet(c)) return permissionForAdminPage(c.req.path);
  if (c.req.path === '/admin/logout' || isEngineConnection(c.req.path)) return 'account.view';
  // The coding-agent client table is the same public material `/connect.md`
  // serves unauthenticated, so any signed-in person may read it to connect
  // their own client — it grants no configuration authority.
  if (c.req.method === 'GET' && c.req.path === '/admin/api/mcp-clients') return 'account.view';
  // The service lists and disconnects only the person's own apps.
  if (CONNECTED_APPS_API_ROUTES.has(`${c.req.method} ${c.req.path}`)) return 'account.view';
  if (c.req.method === 'GET' && ['/admin/api/settings/connectors/composio', '/admin/api/settings/connectors/meta-ads'].includes(c.req.path)) {
    return 'agent.create';
  }
  if (c.req.method === 'GET' && c.req.path === '/admin/api/team') return 'team.view';
  if (c.req.method === 'GET' && c.req.path === '/admin/api/billing') return 'account.view';
  if (c.req.path.startsWith('/admin/api/team/memberships')) return 'team.manage_members';
  if (c.req.path === '/admin/api/connections/managed/recover') return 'auth.recover';
  if (
    c.req.method === 'POST' &&
    /^\/admin\/api\/connections\/[^/]+\/revoke$/.test(c.req.path)
  ) return 'connection.create_personal';
  if (c.req.path.startsWith('/admin/api/connections/')) return 'connection.create_team';
  if (
    (c.req.method === 'POST' && ['/admin/api/skills/resolve', SKILL_UPLOAD_PATH].includes(c.req.path)) ||
    c.req.path === '/admin/api/agents' ||
    c.req.path.startsWith('/admin/api/agents/') ||
    (c.req.method === 'GET' && [
      '/admin/api/models',
      '/admin/api/models/readiness',
      '/admin/api/model-efforts',
      // The per-Agent image field reads its options here, so an Agent editor
      // needs the same access it has to the chat model list.
      '/admin/api/image-models',
    ].includes(c.req.path))
  ) return 'agent.create';
  return 'admin.configure';
}

const CONNECTED_APPS_API_ROUTES = new Set([
  'GET /admin/api/connected-apps',
  'POST /admin/api/connected-apps/disconnect',
]);

function machinePrincipalAllowed(c: Context): boolean {
  const path = c.req.path;
  return path.startsWith('/admin/api/') &&
    path !== '/admin/api/account' &&
    !path.startsWith('/admin/api/team') &&
    !path.startsWith('/admin/api/connected-apps');
}

function isHumanAuthFormMutation(c: Context): boolean {
  return c.req.method === 'POST' && (c.req.path === '/admin/logout' || c.req.path === ONBOARDING_CONNECT_FORM_PATH);
}

/** The companion's Connect form, which answers with a redirect to a setup link. */
const ONBOARDING_CONNECT_FORM_PATH = '/admin/onboarding/connect';

/** The Connect form only ever sends its tab to this deployment's own pages. */
function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === new URL(origin).origin;
  } catch {
    return false;
  }
}

async function inspectionWithinSignal(
  signal: AbortSignal,
  inspect: () => Promise<'match' | 'missing' | 'mismatch' | 'transient'>,
): Promise<'match' | 'missing' | 'mismatch' | 'transient'> {
  if (signal.aborted) return 'transient';
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result: 'match' | 'missing' | 'mismatch' | 'transient') => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', aborted);
      resolve(result);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', aborted);
      reject(error);
    };
    const aborted = () => finish('transient');
    signal.addEventListener('abort', aborted, { once: true });
    inspect().then(finish, fail);
  });
}

async function managedProviderImpact(
  config: ConfigStore,
  adapterId: string,
): Promise<{ accounts: number; schedules: number }> {
  const normalizedAdapterId = adapterId.trim().toLowerCase();
  const accountIds = new Set<string>();
  for (const installation of await config.listWorkspaceInstallations()) {
    for (const account of await config.listConnectionAccounts(installation.workspaceId)) {
      if (account.lifecycle !== 'revoked' && account.policy.kind === 'managed' &&
          account.policy.adapterId.trim().toLowerCase() === normalizedAdapterId) {
        accountIds.add(account.id);
      }
    }
  }
  let schedules = 0;
  if (accountIds.size > 0) {
    for (const agent of await config.listAgents()) {
      for (const reference of await config.listAgentScheduleReferences(agent.id)) {
        if (reference.destinationKind !== 'direct_thread' &&
            reference.requiredConnectionAccountIds.some((id) => accountIds.has(id))) {
          schedules += 1;
        }
      }
    }
  }
  return { accounts: accountIds.size, schedules };
}

function betterAuthJsonRequest(
  source: Request,
  baseURL: string,
  path: string,
  body: Record<string, unknown>,
): Request {
  const encoded = JSON.stringify(body);
  const headers = new Headers(source.headers);
  headers.set('origin', baseURL);
  headers.set('content-type', 'application/json');
  headers.set('content-length', String(new TextEncoder().encode(encoded).byteLength));
  headers.set('sec-fetch-site', 'same-origin');
  return new Request(`${baseURL}${path}`, { method: 'POST', headers, body: encoded });
}

function clearBetterAuthCookies(c: Context): void {
  for (const name of ['__Secure-better-auth.session_token', 'better-auth.session_token']) {
    deleteCookie(c, name, { path: '/', secure: name.startsWith('__Secure-') });
  }
}

function safeAdminReturnPath(candidate: string | null | undefined): string {
  if (!candidate) return '/admin';
  try {
    const parsed = new URL(candidate, 'https://chickpea.invalid');
    if (
      parsed.origin !== 'https://chickpea.invalid' ||
      parsed.pathname !== candidate ||
      parsed.pathname === '/admin/login' ||
      parsed.pathname === '/admin/api' ||
      parsed.pathname.startsWith('/admin/api/') ||
      !(parsed.pathname === '/admin' || parsed.pathname.startsWith('/admin/'))
    ) {
      return '/admin';
    }
    return parsed.pathname;
  } catch {
    return '/admin';
  }
}

function toAgentConfig(input: v.InferOutput<typeof agentSchema>): AgentCreateInput {
  return {
    id: input.id,
    name: input.name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.editPolicy !== undefined ? { editPolicy: input.editPolicy } : {}),
    instructions: input.instructions,
    enabled: input.enabled,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.modelEffort ? { modelEffort: input.modelEffort } : {}),
    skills: toSkills(input.skills),
    mcpServers: toMcpServers(input.mcpServers),
    apiConnections: toApiConnections(input.apiConnections),
    repositories: toRepositories(input.repositories),
    websiteLogins: toWebsiteLogins(input.websiteLogins),
  };
}

function toSkills(
  skills: v.InferOutput<typeof skillsSchema>,
): CustomAgentConfig['skills'] {
  return skills.map((skill) => ({
    name: skill.name,
    description: skill.description,
    instructions: skill.instructions,
    enabled: skill.enabled,
    ...(skill.suggestedSkillId !== undefined ? { suggestedSkillId: skill.suggestedSkillId } : {}),
    ...(skill.importSource !== undefined ? { importSource: skill.importSource } : {}),
  }));
}

// Valibot's `v.optional(...)` infers `key?: T | undefined`, which is not
// assignable to the exact-optional (`key?: T`) fields on McpConnectionConfig
// under `exactOptionalPropertyTypes`. Rebuild each server with conditional
// spreads so an absent optional stays absent (never `undefined`).
/** MCP connections' key prefixes, as headerValuePrefixProblem reads a value prefix. */
function mcpKeyPrefixes(
  servers: ReadonlyArray<{ id: string; credentialValuePrefix?: string | undefined }>,
): Array<{ id: string; headerValuePrefix?: string | undefined }> {
  return servers.map(({ id, credentialValuePrefix }) => ({ id, headerValuePrefix: credentialValuePrefix }));
}

function toMcpServers(
  servers: v.InferOutput<typeof mcpServersSchema>,
): CustomAgentConfig['mcpServers'] {
  return servers.map((server) => ({
    id: server.id,
    displayName: server.displayName,
    url: server.url,
    transport: server.transport,
    authMode: server.authMode,
    headerNames: server.headerNames,
    ...(server.credentialHeaderName !== undefined
      ? { credentialHeaderName: server.credentialHeaderName }
      : {}),
    ...(server.credentialValuePrefix !== undefined
      ? { credentialValuePrefix: server.credentialValuePrefix }
      : {}),
    ...(server.credentialOptional !== undefined
      ? { credentialOptional: server.credentialOptional }
      : {}),
    enabled: server.enabled,
    lifecycleStatus: server.lifecycleStatus,
    statusText: server.statusText,
    discoveredTools: server.discoveredTools.map((tool) => ({
      name: tool.name,
      ...(tool.title !== undefined ? { title: tool.title } : {}),
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      ...(tool.readOnlyHint !== undefined ? { readOnlyHint: tool.readOnlyHint } : {}),
    })),
    ...(isMcpToolReviewRequired(server) ? { toolAccessMode: 'review' as const, discoveredTools: [], allowedTools: [], toolPolicies: {} } : { allowedTools: server.allowedTools }),
    ...(!isMcpToolReviewRequired(server) && server.toolPolicies ? { toolPolicies: server.toolPolicies } : {}),
    ...(server.oauthScope !== undefined ? { oauthScope: server.oauthScope } : {}),
    ...(server.lastCheckedAt !== undefined ? { lastCheckedAt: server.lastCheckedAt } : {}),
    ...(server.identity !== undefined
      ? {
          identity: {
            ...(server.identity.workspaceName !== undefined
              ? { workspaceName: server.identity.workspaceName }
              : {}),
            ...(server.identity.accountName !== undefined
              ? { accountName: server.identity.accountName }
              : {}),
          },
        }
      : {}),
    ...(server.presetId !== undefined ? { presetId: server.presetId } : {}),
  }));
}

// Credentials are write-only, so the admin UI cannot see the value — but it must
// know whether one exists. Resolve each connection's real source (stored / env /
// missing) so the editor shows the truth instead of assuming a persisted policy
// carries a usable credential (turn-time resolution silently skips a connection
// whose credential is absent).
async function withApiConnectionSources(
  agent: CustomAgentConfig,
  platformEnv: PlatformEnv | undefined,
  settingsStore: SettingsStore,
): Promise<CustomAgentConfig> {
  if (agent.apiConnections.length === 0) return agent;
  const apiConnections = await Promise.all(
    agent.apiConnections.map(async (connection) => {
      const bound = validConnectionCredentialRef(connection.credentialRef);
      if (connection.authMode === 'oauth') {
        const sources = bound
          ? await describeApiOAuthSources(boundApiCredentialRef(agent.id, connection), settingsStore)
          : { client: 'missing' as const, tokens: 'missing' as const };
        return {
          ...connection,
          credentialSource: 'missing' as const,
          oauthClientSource: sources.client,
          oauthTokenSource: sources.tokens,
        };
      }
      return {
        ...connection,
        credentialSource: bound
          ? await describeConnectorCredentialSource(
              boundApiCredentialRef(agent.id, connection),
              platformEnv,
              settingsStore,
            )
          : 'missing' as const,
      };
    }),
  );
  return { ...agent, apiConnections };
}

function toApiConnections(
  connections: v.InferOutput<typeof apiConnectionsSchema>,
): CustomAgentConfig['apiConnections'] {
  return connections.map((connection) => ({
    id: connection.id,
    displayName: connection.displayName,
    allowedHosts: connection.allowedHosts,
    pathPrefixes: connection.pathPrefixes,
    headerName: connection.headerName,
    ...(connection.headerValuePrefix !== undefined
      ? { headerValuePrefix: connection.headerValuePrefix }
      : {}),
    allowedMethods: connection.allowedMethods,
    enabled: connection.enabled,
    ...(connection.authMode !== undefined ? { authMode: connection.authMode } : {}),
    ...(connection.oauthProvider !== undefined ? { oauthProvider: connection.oauthProvider } : {}),
    ...(connection.oauthScopes !== undefined ? { oauthScopes: connection.oauthScopes } : {}),
    ...(connection.oauthAppType !== undefined ? { oauthAppType: connection.oauthAppType } : {}),
    ...(connection.presetId !== undefined ? { presetId: connection.presetId } : {}),
  }));
}

function toRepositories(
  repositories: v.InferOutput<typeof repositoriesSchema>,
): CustomAgentConfig['repositories'] {
  return repositories.map((repository) => ({
    id: repository.id,
    installationId: repository.installationId,
    accountLogin: repository.accountLogin,
    fullName: repository.fullName,
    ...(repository.allRepos !== undefined ? { allRepos: repository.allRepos } : {}),
    enabled: repository.enabled,
  }));
}

/**
 * Settings › GitHub on a deployment serving many installations: the GitHub
 * accounts this installation connected, from the host's bindings (suspended
 * ones too, so Admin can say so) while the platform App is complete, and the
 * path the Connect form posts to. Never the App's slug, and never GitHub's
 * list of the App's installations. `mode` is `app` only while an active
 * account can mint.
 */
async function hostedGithubStatus(env: PlatformEnv | undefined, connection: GithubConnection) {
  const scope = installationScopeOf(env);
  const app = await hostedGithubApp();
  const connectPath = app ? await hostedGithubConnectPath(app) : null;
  const bindings = scope && app ? await hostedGithubBindings(scope.installationId) : [];
  const installations = await Promise.all(bindings.map(async (binding) => {
    const account = {
      id: binding.githubInstallationId,
      accountLogin: binding.accountLogin,
      accountType: binding.accountType,
      status: binding.status,
    };
    // A suspended account mints nothing, so its repositories cannot be counted.
    if (binding.status !== 'active' || connection.mode !== 'app') return { ...account, repoCount: null };
    try {
      return { ...account, repoCount: (await listInstallationRepos(connection, binding.githubInstallationId, { page: 1 })).totalCount };
    } catch {
      return { ...account, repoCount: null };
    }
  }));
  installations.sort((left, right) => left.accountLogin.localeCompare(right.accountLogin));
  return { mode: connection.mode, installations, connectPath };
}

/**
 * The repository grants a save stores. Standalone: as given. Serving many
 * installations: each grant names its account's active binding as its
 * installation, whatever ID the request sent, and a grant this save adds or
 * changes that names an account the installation has not connected is
 * refused. A grant left as stored keeps its account even while that account
 * is disconnected, so saving an Agent never drops its selections.
 */
function toWebsiteLogins(
  grants: v.InferOutput<typeof websiteLoginsSchema>,
): WebsiteLoginGrant[] {
  return grants.map((grant) => ({
    loginId: grant.loginId,
    level: grant.level,
    enabled: grant.enabled,
  }));
}

/**
 * Agent editors may always narrow website-login access (remove, disable, or
 * lower a grant). Anything that widens it — a new grant, re-enabling one, or
 * raising `check` to `act` — needs an Owner or Admin and an existing login.
 */
function websiteLoginGrantWidensWithoutAuthority(
  principal: AuthPrincipal | undefined,
  current: readonly WebsiteLoginGrant[],
  next: readonly WebsiteLoginGrant[],
  logins: readonly WebsiteLogin[],
): boolean {
  const before = new Map(current.map((grant) => [grant.loginId, grant]));
  const byId = new Map(logins.map((login) => [login.id, login]));
  return next.some((grant) => {
    const previous = before.get(grant.loginId);
    // A new grant needs authority even disabled: it would keep the login alive
    // after an Admin removes it from every other Agent.
    const widens = !previous || (grant.enabled && (
      !previous.enabled || (grant.level === 'act' && previous.level !== 'act')
    ));
    if (!widens) return false;
    const login = byId.get(grant.loginId);
    return !login || !principal || !canManageWebsiteLogin(principal);
  });
}

type AgentPatch = ConfigAgentPatch;

function toAgentPatch(input: v.InferOutput<typeof agentPatchSchema>): AgentPatch {
  const patch: AgentPatch = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.description !== undefined) patch.description = input.description;
  if (input.editPolicy !== undefined) patch.editPolicy = input.editPolicy;
  if (input.unplacedDmAccess !== undefined) patch.unplacedDmAccess = input.unplacedDmAccess;
  if (input.instructions !== undefined) patch.instructions = input.instructions;
  if (input.enabled !== undefined) patch.enabled = input.enabled;
  if (input.model !== undefined) patch.model = input.model;
  if (input.modelEffort !== undefined) patch.modelEffort = input.modelEffort;
  if (input.skills !== undefined) patch.skills = toSkills(input.skills);
  if (input.mcpServers !== undefined) patch.mcpServers = toMcpServers(input.mcpServers);
  if (input.apiConnections !== undefined) {
    patch.apiConnections = toApiConnections(input.apiConnections);
  }
  if (input.repositories !== undefined) {
    patch.repositories = toRepositories(input.repositories);
  }
  if (input.credentialResets !== undefined) {
    patch.credentialResets = {
      ...(input.credentialResets.mcp ? { mcp: input.credentialResets.mcp } : {}),
      ...(input.credentialResets.api ? { api: input.credentialResets.api } : {}),
    };
  }
  return patch;
}

// Team-identity resolution that never throws: a backfill auth.test that cannot
// reach Slack must not fail the whole assignment PUT / channels GET — the caller
// treats an empty result as "team unknown, skip the workspace check".
async function resolveTeamInfoSafely(
  env: PlatformEnv | undefined,
  store: SettingsStore,
  credentialDependencies?: SlackCredentialResolutionDependencies,
): Promise<SlackTeamInfo> {
  try {
    return await resolveSlackTeamInfo(env, store, credentialDependencies);
  } catch {
    return { teamId: undefined, teamName: undefined };
  }
}

function modelResolutionError(agent: ModelResolvableAgent): ModelResolutionError | undefined {
  try {
    resolveAgentModel(agent);
    return undefined;
  } catch (err) {
    if (err instanceof ModelResolutionError) {
      return err;
    }
    throw err;
  }
}

async function configuredModelResolutionError(
  configStore: ConfigStore,
  agent: ModelResolvableAgent & Pick<CustomAgentConfig, 'kind'>,
  platformEnv: PlatformEnv | undefined,
): Promise<ModelResolutionError | undefined> {
  const installations = await configStore.listWorkspaceInstallations();
  const installation = installations.length === 1 ? installations[0] : undefined;
  if (!installation || installation.runtimeContract === 'legacy') {
    return modelResolutionError(agent);
  }
  const workspaceDefault = await configStore.getWorkspaceModelDefault(installation.workspaceId);
  try {
    resolveAgentModelPolicy({
      agent,
      runtimeContract: installation.runtimeContract,
      ...(workspaceDefault ? { workspaceDefault } : {}),
      ...(platformEnv ? { platformEnv } : {}),
    });
    return undefined;
  } catch (error) {
    if (error instanceof ModelResolutionError) return error;
    throw error;
  }
}

function modelNotResolvable(
  c: { json(body: { error: string; message: string }, status: 422): Response },
  err: ModelResolutionError,
): Response {
  return c.json({ error: 'model_not_resolvable', message: err.message }, 422);
}

function modelEffortRejected(
  c: { json(body: { error: ModelEffortRejection; message: string }, status: 422): Response },
  rejection: { code: ModelEffortRejection; message: string },
): Response {
  return c.json({ error: rejection.code, message: rejection.message }, 422);
}

function modelChoiceRefused(
  c: { json(body: { error: string; message: string }, status: 400 | 422): Response },
  refusal: WorkspaceModelChoiceRefusal,
): Response {
  return refusal.code === 'invalid_request'
    ? invalidRequest(c, refusal.message)
    : modelEffortRejected(c, { code: refusal.code, message: refusal.message });
}

interface ModelEffortProjection {
  /** The stored effort; null runs the model's standard level. */
  effort: ModelEffort | null;
  /** Levels the model accepts, in order; empty when it has no effort setting. */
  efforts: ModelEffort[];
  standardEffort: ModelEffort | null;
}

/** One request's model lookups, shared by every Agent it projects. */
interface AgentProjectionModels {
  efforts(model: string): Promise<ModelEffort[]>;
  /** The model's name for people, or null when none is known. */
  displayName(model: string): string | null;
}

async function modelEffortProjection(
  model: string | null,
  effort: ModelEffort | undefined,
  modelEfforts: AgentProjectionModels['efforts'],
): Promise<ModelEffortProjection> {
  const efforts = model ? await modelEfforts(model) : [];
  return { effort: effort ?? null, efforts, standardEffort: standardModelEffort(efforts) ?? null };
}

/**
 * Owner-facing view of one non-chat model role: the stored choice, its
 * revision, and the models an Owner may pick from right now (the role's
 * catalog, narrowed to profiles whose credential lane is ready).
 */
async function workspaceModelRoleProjection(input: {
  configStore: ConfigStore;
  settingsStore: SettingsStore;
  platformEnv?: PlatformEnv;
  installation: WorkspaceInstallation;
  role: NonChatModelRole;
  /** The role's picker list when the caller already built it for this request. */
  availableModels?: readonly RoleModelChoice[];
  /** Chat providers, for the coding role's readiness. */
  runtimeProviders: RuntimeModelProvider[];
}): Promise<object> {
  const stored = await input.configStore.getWorkspaceModelRole(
    input.installation.workspaceId,
    input.role,
  );
  if (input.role === 'coding') {
    // The coding role picks from the chat models Admin already lists, so it
    // carries no catalog of its own; `ready` says whether turns can use it.
    const modelId = stored?.modelId ?? null;
    return {
      workspaceId: input.installation.workspaceId,
      role: input.role,
      modelId,
      ...await modelEffortProjection(modelId, stored?.effort, (model) => resolveModelEfforts(model, {
        settings: input.settingsStore,
        env: input.platformEnv,
      })),
      revision: stored?.revision ?? 0,
      ready: modelId === null ? null : await codingModelChoiceError({
        modelId,
        settingsStore: input.settingsStore,
        ...(input.platformEnv ? { platformEnv: input.platformEnv } : {}),
        runtimeProviders: input.runtimeProviders,
      }) === undefined,
    };
  }
  return {
    workspaceId: input.installation.workspaceId,
    role: input.role,
    modelId: stored?.modelId ?? null,
    revision: stored?.revision ?? 0,
    availableModels: input.availableModels ?? await availableRoleModels(
      input.role,
      input.settingsStore,
      input.platformEnv,
    ),
  };
}

// Model choice is the only cost lever in this release, so the Owner-facing
// picker says which entries cost less. Held here rather than on the profile:
// it is a purchasing note for Admin, not a model capability. At the same token
// rates, the 2.5 models bill fewer output tokens than 2.6 below high quality
// (measured at 1024x1024: about a quarter at low, a third at medium).
const LOWER_COST_IMAGE_MODEL_IDS = new Set<string>(['openai/gpt-image-2.5-flare', 'openai/gpt-image-2.5-sunburst']);

function cutoverEnvironmentModel(platformEnv: PlatformEnv | undefined): string | undefined {
  const platformValue = (platformEnv as unknown as Record<string, unknown> | undefined)
    ?.SLACK_TAG_MODEL;
  const raw = typeof platformValue === 'string' ? platformValue : process.env.SLACK_TAG_MODEL;
  const model = raw?.trim();
  return model && /^[^/]+\/.+$/.test(model) ? model : undefined;
}

interface WorkspaceModelDefaultProjection extends ModelEffortProjection {
  workspaceId: string;
  modelId: string | null;
  revision: number;
  provenance: WorkspaceModelDefault['provenance'];
  runtimeContract: WorkspaceInstallation['runtimeContract'];
  live: boolean;
  inheritingAgentCount: number;
  health: {
    status: 'ready' | 'selection_required' | 'repair_required';
    providerId: string | null;
    code?: 'workspace_default_missing' | 'model_unsupported' | 'provider_unavailable' | 'funding_not_offered';
    repairPath?: '/admin/settings/providers';
  };
}

async function workspaceModelDefaultProjection(input: {
  installation: WorkspaceInstallation;
  configStore: ConfigStore;
  settingsStore: SettingsStore;
  platformEnv: PlatformEnv | undefined;
  runtimeProviders: RuntimeModelProvider[];
}): Promise<WorkspaceModelDefaultProjection> {
  const [workspaceDefault, agents, unavailable] = await Promise.all([
    input.configStore.getWorkspaceModelDefault(input.installation.workspaceId),
    input.configStore.listUserAgents(),
    resolveModelReadiness({
      settings: input.settingsStore,
      env: input.platformEnv,
      runtimeProviders: input.runtimeProviders,
    }),
  ]);
  const modelId = workspaceDefault?.modelId ?? null;
  const separator = modelId?.indexOf('/') ?? -1;
  const providerId = modelId && separator > 0 ? modelId.slice(0, separator) : null;
  let health: WorkspaceModelDefaultProjection['health'];
  if (!workspaceDefault || !modelId) {
    health = {
      status: 'selection_required',
      providerId: null,
      code: 'workspace_default_missing',
      repairPath: '/admin/settings/providers',
    };
  } else if (!providerId) {
    health = {
      status: 'repair_required',
      providerId,
      code: 'model_unsupported',
      repairPath: '/admin/settings/providers',
    };
  } else {
    const answer = await unavailable(modelId);
    health = answer
      ? {
          status: 'repair_required',
          providerId,
          // A platform-funded installation never uses a saved key, so only another model repairs it.
          code: answer.unavailable === 'credential_missing' ? 'provider_unavailable' : answer.unavailable,
          repairPath: '/admin/settings/providers',
        }
      : { status: 'ready', providerId };
  }
  return {
    workspaceId: input.installation.workspaceId,
    modelId,
    ...await modelEffortProjection(modelId, workspaceDefault?.effort, (model) => resolveModelEfforts(model, {
      settings: input.settingsStore,
      env: input.platformEnv,
    })),
    revision: workspaceDefault?.revision ?? 0,
    provenance: workspaceDefault?.provenance ?? 'migration_pending',
    runtimeContract: input.installation.runtimeContract,
    live: input.installation.runtimeContract === 'chickpea-v1',
    inheritingAgentCount: agents.filter((agent) =>
      agent.kind === 'user' &&
      agent.lifecycle === 'active' &&
      agent.enabled &&
      !agent.model
    ).length,
    health,
  };
}

async function readJson(req: { json(): Promise<unknown> }): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

function channelKey(c: { req: { query(name: string): string | undefined } }):
  | { workspaceId: string; channelId: string }
  | undefined {
  const workspaceId = c.req.query('workspaceId');
  const channelId = c.req.query('channelId');
  if (!workspaceId || !channelId) {
    return undefined;
  }
  return { workspaceId, channelId };
}

function githubApiConnectionValidationMessage(
  issues: readonly { message: string }[],
): string | undefined {
  return issues.some((issue) => issue.message === GITHUB_API_CONNECTION_ERROR)
    ? GITHUB_API_CONNECTION_ERROR
    : undefined;
}

/** An OAuth return no attempt can finish: a browser gets the ended page, other clients the JSON error. */
function unusableOAuthReturn(c: Context): Response {
  return oauthReturnWantsPage(c) ? oauthReturnEndedPage(c) : invalidRequest(c);
}

function invalidRequest(
  c: { json(body: { error: string; message?: string }, status: 400): Response },
  message?: string,
): Response {
  return c.json(
    message
      ? { error: 'invalid_request', message }
      : { error: 'invalid_request' },
    400,
  );
}

function openAiSubscriptionRouteError(c: Context, error: unknown): Response {
  if (!(error instanceof OpenAiSubscriptionError)) return internalError(c, error);
  const body = {
    error: error.code,
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
  };
  switch (error.code) {
    case 'attempt_forbidden':
      return c.json(body, 403);
    case 'authorization_expired':
      return c.json(body, 410);
    case 'authorization_rate_limited':
      return c.json(body, 429);
    case 'authorization_missing':
    case 'authorization_pending':
    case 'account_change_confirmation_required':
    case 'auth_reconnect_required':
    case 'unsupported_runtime':
      return c.json(body, 409);
    case 'unsupported_model':
      return c.json(body, 422);
    default:
      return c.json(body, 502);
  }
}

// Free text accepts any provider/model specifier (locked model-picker
// decision: warn, never block — the registry approximates Flue/Pi's real
// provider surface, so an unknown prefix may still work at runtime). A warning
// on the success body keeps the pre-check honest without false blocking. An
// empty registry means "unknown environment" (route module used without
// src/app.ts registrations, e.g. unit tests) — no warning either way.
function providerWarnings(
  model: string | null | undefined,
  known: ReadonlySet<string>,
): { warnings?: Array<{ code: string; provider: string; knownProviders: string[] }> } {
  if (!model || known.size === 0) return {};
  const prefix = model.slice(0, model.indexOf('/'));
  if (known.has(prefix)) return {};
  return {
    warnings: [{ code: 'unknown_provider', provider: prefix, knownProviders: [...known].sort() }],
  };
}

async function safeModelCatalogStatus(settingsStore: SettingsStore, env: PlatformEnv | undefined): Promise<{
  mode: 'bundled' | 'hosted';
  source: 'bundled' | 'hosted';
  revision: number;
  generatedAt: string | null;
  checkedAt: number | null;
  nextRefreshAt: number | null;
  lkgAvailable: boolean;
}> {
  const mode = await readModelCatalogMode(settingsStore);
  const active = activeModelCatalogSnapshot(env);
  try {
    const lkg = await readModelCatalogLkg(settingsStore);
    return {
      mode,
      source: active.source,
      revision: active.revision,
      generatedAt: lkg?.document.generatedAt ?? null,
      checkedAt: lkg?.checkedAt ?? null,
      nextRefreshAt: lkg?.nextRefreshAt ?? null,
      lkgAvailable: lkg !== undefined,
    };
  } catch {
    return {
      mode,
      source: active.source,
      revision: active.revision,
      generatedAt: null,
      checkedAt: null,
      nextRefreshAt: null,
      lkgAvailable: false,
    };
  }
}

interface ProviderSummary {
  id: AdminProviderId;
  status: ProviderKeySource;
  modelCount: number | null;
}

/**
 * How Admin lists a key-backed provider's models: the active catalog lane
 * that filters the list, when one does, and whether a credits installation
 * sees only the models Chickpea's models serve instead.
 */
const PROVIDER_MODEL_LISTS: Record<
  ProviderKeyId,
  { catalogLane?: 'anthropic_api_key' | 'openai_api_key'; creditsListServedModels: boolean }
> = {
  anthropic: { catalogLane: 'anthropic_api_key', creditsListServedModels: true },
  openai: { catalogLane: 'openai_api_key', creditsListServedModels: true },
  // Its favorites editor searches the whole public list.
  openrouter: { creditsListServedModels: false },
  google: { creditsListServedModels: true },
};

function providerSummary(
  id: AdminProviderId,
  status: ProviderKeySource,
  env: PlatformEnv | undefined,
): ProviderSummary {
  return {
    id,
    status,
    modelCount: cachedProviderModelCount(id, env) ?? null,
  };
}

function copyAuthResponseCookies(c: Context, headers: Headers | undefined): void {
  if (!headers) return;
  for (const cookie of setCookieValues(headers)) c.header('Set-Cookie', cookie, { append: true });
}

function providerApiKeyFromBody(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') {
    return undefined;
  }
  const record = body as Record<string, unknown>;
  const value = record.apiKey ?? record.key;
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function providerFavoritesFromBody(body: unknown): string[] | undefined {
  const raw = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as Record<string, unknown>).favorites)
      ? ((body as Record<string, unknown>).favorites as unknown[])
      : undefined;
  if (!raw) {
    return undefined;
  }
  const favorites = raw.filter((value): value is string => typeof value === 'string');
  return favorites.length === raw.length ? favorites : undefined;
}

async function providerRemovalImpact(
  configStore: ConfigStore,
  provider: string,
): Promise<{
  pinnedAgentCount: number;
  workspaceDefaultAffected: boolean;
  inheritingAgentCount: number;
  affectedWorkspaceRoles: NonChatModelRole[];
}> {
  const impact = await resolveProviderRuntimeImpact(configStore, provider);
  return {
    pinnedAgentCount: impact.pinnedAgents.length,
    workspaceDefaultAffected: impact.workspaceDefaultAffected,
    inheritingAgentCount: impact.activeInheritingAgentCount,
    affectedWorkspaceRoles: impact.affectedWorkspaceRoles,
  };
}

// Never echo internal error text (raw SQLite messages) to API clients; log it
// server-side and return a stable retriable status instead.
/** A person's Disconnect that failed at the managed provider: what happened, and how to finish it. */
function managedDisconnectFailure(
  c: { json(body: { error: string; message: string }, status: 502 | 503): Response },
  error: unknown,
): Response | undefined {
  if (error instanceof ManagedConnectionProviderUnavailableError) return c.json({
    error: 'managed_provider_unavailable',
    message: `Restore the ${error.adapterId} provider credentials before disconnecting this managed account so its remote account can also be removed.`,
  }, 503);
  if (error instanceof ManagedConnectionRemoteRevokeError) return c.json({
    error: 'removal_incomplete',
    message: 'Chickpea stopped using this connection, but could not remove its sign-in yet. Disconnect it again to finish.',
  }, 502);
  return undefined;
}

function internalError(
  c: { json(body: { error: string; message?: string }, status: 500 | 503): Response },
  err: unknown,
): Response {
  // A hosted deployment whose keyring will not load: every saved model key is
  // temporarily unreadable, which is not the same as missing.
  if (err instanceof ModelCredentialKeyringUnavailableError) {
    return c.json({
      error: 'model_credentials_unavailable',
      message: 'Model provider keys are temporarily unavailable. Try again shortly.',
    }, 503);
  }
  console.error('[chickpea] admin API failure:', err instanceof Error ? err.message : String(err));
  return c.json({ error: 'internal_error' }, 500);
}

function agentReferenceCount(references: AgentReferenceSummary): number {
  return references.channelGrants.length;
}

function agentScheduleStatus(
  authorityState: AgentScheduleState,
  routineState: RoutineDefinition['state'],
): 'active' | 'paused' | 'needs_attention' | 'completed' {
  if (authorityState === 'needs_attention') return 'needs_attention';
  if (routineState === 'paused' || authorityState === 'paused') return 'paused';
  if (routineState === 'active') return 'active';
  return 'completed';
}

/**
 * Admin's words for a failed MCP check. A 403 says the key or sign-in lacks a
 * permission, naming the scope the server's challenge named, as Slack and the
 * management tools do; anything else keeps the classified sentence, and so
 * does a 403 to a request that carried no key or sign-in to lack one.
 */
async function adminMcpFailure(
  error: unknown,
  url: string,
  sent: 'key' | 'sign_in' | 'none',
): Promise<{ code: string; message: string }> {
  const { mcpFailureReason, signInCheckReason } = await import('../connections/connection-reason.ts');
  const reason = mcpFailureReason(error, { host: new URL(url).host });
  if (reason.code === 'not_permitted' && sent !== 'none') {
    return { code: reason.code, message: (sent === 'sign_in' ? signInCheckReason(reason) : reason).summary };
  }
  return { code: classifyMcpError(error), message: safeMcpFailureText(error) };
}

/**
 * A schedule that posts to a person's DM is theirs alone, as the management
 * tools hold (WorkspaceManagementService.directRoutineIsVisible): Admin shows
 * and controls it only for that person, an Owner included.
 */
function ownsDirectSchedule(
  principal: Pick<AuthPrincipal, 'membershipId'>,
  routine: RoutineDefinition,
  reference: AgentScheduleReference,
): boolean {
  return routine.destination.kind === 'direct_thread' && reference.destinationKind === 'direct_thread' &&
    routine.destination.ownerMembershipId === principal.membershipId &&
    reference.createdByMembershipId === principal.membershipId;
}

function agentScheduleActions(
  readable: boolean,
  authorityState: AgentScheduleState,
  routineState: RoutineDefinition['state'],
): { pause: boolean; resume: boolean; delete: boolean } {
  return {
    pause: readable && authorityState === 'active' && routineState === 'active',
    resume: readable && authorityState === 'active' && routineState === 'paused',
    delete: readable,
  };
}

function agentStillReferenced(c: Context, error: AgentStillReferencedError): Response {
  return c.json({
    error: 'agent_still_referenced',
    references: error.references.split(', ').filter(Boolean),
  }, 409);
}

async function retireReplacedAgentConnectionCredentials(
  agentId: string,
  previous: CustomAgentConfig,
  current: CustomAgentConfig,
  env: PlatformEnv | undefined,
  settingsStore: SettingsStore,
): Promise<void> {
  const currentMcpRefs = new Set(current.mcpServers.map(({ credentialRef }) => credentialRef));
  const retiredMcp = previous.mcpServers.filter(
    ({ credentialRef }) => credentialRef !== undefined && !currentMcpRefs.has(credentialRef),
  );
  const mcpKeys = retiredMcp.flatMap((connection) => {
    const ref = boundMcpCredentialRef(agentId, connection);
    return [
      mcpBearerSettingKey(ref),
      ...connection.headerNames.map((name) => mcpHeaderSettingKey(ref, name)),
      ...mcpOAuthSettingKeys(ref),
    ];
  });
  if (mcpKeys.length > 0) {
    for (const connection of retiredMcp) {
      const ref = boundMcpCredentialRef(agentId, connection);
      await deleteMcpSecrets(
        ref,
        connection.headerNames,
        env,
        settingsStore,
        'system',
      );
      await deleteMcpOAuthSettings(ref, settingsStore, 'system');
    }
    await unstageMcpSecretCleanup(agentId, mcpKeys, settingsStore);
  }

  const currentApiRefs = new Set(current.apiConnections.map(({ credentialRef }) => credentialRef));
  const retiredApi = previous.apiConnections.filter(
    ({ credentialRef }) => credentialRef !== undefined && !currentApiRefs.has(credentialRef),
  );
  if (retiredApi.length > 0) {
    const refs = retiredApi.map((connection) => boundApiCredentialRef(agentId, connection));
    await deleteConnectorSecrets(agentId, refs, env, settingsStore);
    for (const connection of retiredApi) {
      if (connection.authMode !== 'oauth') continue;
      await deleteApiOAuthSettings(boundApiCredentialRef(agentId, connection), settingsStore, 'system');
    }
    await unstageConnectorSecretCleanup(agentId, refs, env, settingsStore);
    await unstageConnectorSettingCleanup(
      agentId,
      retiredApi
        .filter(({ authMode }) => authMode === 'oauth')
        .flatMap((connection) => apiOAuthSettingKeys(boundApiCredentialRef(agentId, connection))),
      env,
      settingsStore,
    );
  }
}

/**
 * Whether a credential write from the Admin save that produced
 * `expectedRevision` may proceed. That save sends its credential writes in
 * parallel at one revision, and a key it stores can mark a pending connection
 * ready, which is a new revision. So the write proceeds while every later
 * revision is such a mark, and stops at any other change.
 */
function credentialWriteRevisionCurrent(agent: CustomAgentConfig, expectedRevision: number): boolean {
  const readyRevisions = new Set(agent.apiConnections.map(({ readyRevision }) => readyRevision));
  let revision = agent.revision;
  while (revision > expectedRevision && readyRevisions.has(revision)) revision -= 1;
  return revision === expectedRevision;
}

async function connectionCredentialWasRetired(
  configStore: ConfigStore,
  lane: 'mcp' | 'api',
  agentId: string,
  connectionId: string,
  credentialRef: string,
): Promise<boolean | undefined> {
  try {
    const agent = await configStore.getAgent(agentId);
    const connection = (lane === 'mcp' ? agent.mcpServers : agent.apiConnections)
      .find(({ id }) => id === connectionId);
    return !connection || connection.credentialRef !== credentialRef;
  } catch (error) {
    if (error instanceof UnknownAgentError) return true;
    return undefined;
  }
}

function agentDeleteIdempotencyKey(c: Context, agentId: string): string {
  const supplied = c.req.header('idempotency-key')?.trim();
  return supplied && /^[A-Za-z0-9_.:-]{1,512}$/.test(supplied)
    ? supplied
    : `admin:agent-delete:${agentId}:${randomUUID()}`;
}

function agentChannelProjectionKey(workspaceId: string, channelId: string): string {
  return `${workspaceId}\u0000${channelId}`;
}

async function agentAdminProjection(
  agent: CustomAgentConfig,
  configStore: ConfigStore,
  snapshotStore: AgentSnapshotStore,
  avatarOrigin: { publicOrigin: string; installationId: string | undefined },
  models: AgentProjectionModels,
  preloaded?: {
    references: AgentReferenceSummary;
    grants: AgentChannelGrant[];
    installations: WorkspaceInstallation[];
    snapshotRoots: Awaited<ReturnType<AgentSnapshotStore['listLiveRootsByAgent']>>;
  },
  access: {
    canEdit: boolean;
    canChangeUnplacedDmAccess: boolean;
    privateUseAudience?: PrivateAgentAudience;
    visibleMemberChannels?: ReadonlyMap<string, SlackChannel>;
  } = { canEdit: true, canChangeUnplacedDmAccess: true },
  /**
   * Workspace image-role rows already read for this request, keyed by
   * workspace id. The agents list hoists that read out of its per-agent loop —
   * every Agent in one workspace shares the row — and a caller that projects a
   * single Agent omits the map and reads the one row here.
   */
  workspaceImageRoles?: ReadonlyMap<string, WorkspaceModelRole | undefined>,
): Promise<object> {
  const { credentialIncarnation, ...publicAgent } = agent;
  const credentialConfigurationBinding = agentCredentialConfigurationBinding(
    credentialIncarnation,
  );
  const projectionData = preloaded ?? await (async () => {
    const [references, grants, installations, snapshotRoots] = await Promise.all([
      configStore.getAgentReferences(agent.id),
      configStore.listAgentChannelGrants(),
      configStore.listWorkspaceInstallations(),
      snapshotStore.listLiveRootsByAgent(agent.id),
    ]);
    return {
      references,
      grants: grants.filter((grant) => grant.agentId === agent.id),
      installations,
      snapshotRoots,
    };
  })();
  const { references, grants, installations, snapshotRoots } = projectionData;
  const visibleMemberChannels = access.visibleMemberChannels;
  const projectedGrants = visibleMemberChannels
    ? grants.filter(({ workspaceId, channelId }) =>
        visibleMemberChannels.has(agentChannelProjectionKey(workspaceId, channelId)))
    : grants;
  const projectedReferences = visibleMemberChannels
    ? {
        ...references,
        channelGrants: references.channelGrants.filter(({ workspaceId, channelId }) =>
          visibleMemberChannels.has(agentChannelProjectionKey(workspaceId, channelId))),
      }
    : references;
  const projectedSnapshotRoots = visibleMemberChannels
    ? snapshotRoots.filter((root) => {
        const { workspaceId: rootWorkspaceId, channelId } = parseSlackThreadKey(root.threadKey);
        return visibleMemberChannels.has(
          agentChannelProjectionKey(rootWorkspaceId, channelId),
        );
      })
    : snapshotRoots;
  const workspaceId = grants[0]?.workspaceId ?? installations[0]?.workspaceId;
  const installation = workspaceId
    ? installations.find((candidate) => candidate.workspaceId === workspaceId)
    : undefined;
  const workspaceDefault = workspaceId
    ? await configStore.getWorkspaceModelDefault(workspaceId)
    : undefined;
  const [agentImageRole, workspaceImageRole] = await Promise.all([
    configStore.getAgentModelRole(agent.id, 'image'),
    !workspaceId
      ? Promise.resolve(undefined)
      : workspaceImageRoles?.has(workspaceId)
        ? Promise.resolve(workspaceImageRoles.get(workspaceId))
        : configStore.getWorkspaceModelRole(workspaceId, 'image'),
  ]);
  const legacyDefaultInstallations = installations.filter(
    ({ defaultAgentId, runtimeContract }) =>
      runtimeContract === 'legacy' && defaultAgentId === agent.id,
  );
  const effectiveModel = agent.model ?? workspaceDefault?.modelId ?? null;
  const avatarUrl = agentAvatarUrlForPresentation(
    agent, avatarOrigin.publicOrigin, avatarOrigin.installationId,
  );
  // A connection an earlier release saved without a credential reference gets
  // one on the next start. Until then it has no binding, which the editor
  // treats as a secret to enter again.
  const mcpServers = agent.mcpServers.map((storedConnection) => {
    const { credentialRef, ...connection } = storedConnection;
    if (!access.canEdit || !validConnectionCredentialRef(credentialRef)) return connection;
    const ref = boundMcpCredentialRef(agent.id, storedConnection);
    return {
      ...connection,
      credentialBinding: ref.credentialBinding,
      credentialEnvironment: {
        bindingVariable: mcpCredentialBindingEnvVar(ref),
        ...(connection.authMode === 'bearer'
          ? { bearerVariable: mcpBearerEnvVar(ref) }
          : {}),
        headerVariables: connection.headerNames.map((name) => ({
          name,
          variable: mcpHeaderEnvVar(ref, name),
        })),
      },
    };
  });
  const apiConnections = agent.apiConnections.map((storedConnection) => {
    const { credentialRef, readyRevision: _readyRevision, ...connection } = storedConnection;
    if (!access.canEdit || !validConnectionCredentialRef(credentialRef)) return connection;
    const ref = boundApiCredentialRef(agent.id, storedConnection);
    return {
      ...connection,
      credentialBinding: ref.credentialBinding,
      ...(connection.authMode === 'oauth'
        ? {}
        : {
            credentialEnvironment: {
              bindingVariable: connectorCredentialBindingEnvVar(ref),
              credentialVariable: connectorCredentialEnvVar(ref),
            },
          }),
    };
  });
  return {
    ...publicAgent,
    ...(access.canEdit ? { credentialConfigurationBinding } : {}),
    mcpServers,
    apiConnections,
    ...(agent.slackPresence && avatarUrl
      ? {
          slackPresence: {
            ...agent.slackPresence,
            avatar: { ...agent.slackPresence.avatar, url: avatarUrl },
          },
        }
      : {}),
    canEdit: access.canEdit,
    unplacedDmAccess: unplacedDmAccessOf(agent),
    canChangeUnplacedDmAccess: access.canChangeUnplacedDmAccess,
    modelEffort: agent.modelEffort ?? null,
    modelPolicy: {
      source: agent.model ? 'pinned' : 'workspace_default',
      effectiveModel,
      effectiveModelName: effectiveModel ? models.displayName(effectiveModel) : null,
      ...await modelEffortProjection(
        effectiveModel,
        agent.model ? agent.modelEffort : workspaceDefault?.effort,
        models.efforts,
      ),
      live: installation?.runtimeContract === 'chickpea-v1',
      ...(workspaceDefault ? { workspaceDefaultRevision: workspaceDefault.revision } : {}),
    },
    imageModel: agentImageRole?.modelId ?? null,
    imageModelPolicy: {
      source: agentImageRole?.modelId ? 'pinned' : 'workspace_default',
      effectiveModel: agentImageRole?.modelId ?? workspaceImageRole?.modelId ?? null,
    },
    slackPresenceRecovery: agent.slackPresence?.health === 'needs_attention' &&
        agent.slackPresence.errorCode
      ? agentPresenceRecovery(
          {
            code: agent.slackPresence.errorCode as AgentPresenceError['code'],
            message: agent.slackPresence.errorDetail ?? 'Slack could not finish the change.',
          },
          agent,
        )
      : null,
    tabs: ['instructions', 'skills', 'connectors', 'repositories', 'websites', 'memory', 'schedules', 'model'],
    capabilityPreviews: {
      skills: agent.skills.map(({ name, description, enabled }) => ({ name, description, enabled })),
      connectors: [
        ...agent.mcpServers.map(({ id, displayName, enabled, lifecycleStatus, presetId }) => ({
          id,
          name: displayName,
          kind: 'mcp',
          enabled,
          status: lifecycleStatus,
          ...(presetId ? { presetId } : {}),
        })),
        ...agent.apiConnections.map(({ id, displayName, enabled, lifecycleStatus, presetId }) => ({
          id,
          name: displayName,
          kind: 'api',
          enabled,
          status: lifecycleStatus ?? 'ready',
          ...(presetId ? { presetId } : {}),
        })),
      ],
      repositories: agent.repositories.map(({ id, fullName, accountLogin, enabled }) => ({
        id,
        name: fullName || accountLogin,
        enabled,
      })),
      websiteLogins: (agent.websiteLogins ?? []).filter(({ enabled }) => enabled).length,
    },
    isWorkspaceDefault: legacyDefaultInstallations.length > 0,
    defaultForWorkspaces: legacyDefaultInstallations
      .map(({ workspaceId: installedWorkspaceId }) => installedWorkspaceId),
    whereItWorks: {
      ...(access.privateUseAudience
        ? { privateUseAudience: access.privateUseAudience }
        : {}),
      channels: projectedGrants.map((grant) => {
        const liveChannel = visibleMemberChannels?.get(
          agentChannelProjectionKey(grant.workspaceId, grant.channelId),
        );
        return {
          workspaceId: grant.workspaceId,
          channelId: grant.channelId,
          channelName: liveChannel?.name ?? grant.channelLabel ?? grant.channelId,
          status: grant.status,
          channelIsPrivate: liveChannel?.private ?? grant.channelIsPrivate ?? null,
          href: `/admin/channels/${encodeURIComponent(grant.workspaceId)}/${encodeURIComponent(grant.channelId)}`,
        };
      }),
    },
    memoryOwner: workspaceId
      ? { ownerKind: 'agent', workspaceId, ownerId: agent.id }
      : null,
    deletion: {
      blocked: agentReferenceCount(references) > 0 || snapshotRoots.length > 0,
      references: projectedReferences,
      liveSnapshotRoots: projectLiveSnapshotRoots(projectedSnapshotRoots),
    },
  };
}

/**
 * A web chat's thread that still holds the Agent frozen, as Admin is told of
 * it: by kind. Its channel id and thread key name nothing a person can open,
 * so neither is sent, and it has no Channel page to link to.
 */
const WEB_CHAT_ROOT = { kind: 'web_chat' };

function projectLiveSnapshotRoots(
  roots: Awaited<ReturnType<AgentSnapshotStore['listLiveRootsByAgent']>>,
): Array<object> {
  return roots.map((root) => {
    if (isWebThreadKey(root.threadKey)) return WEB_CHAT_ROOT;
    const { workspaceId, channelId, threadTs } = parseSlackThreadKey(root.threadKey);
    return {
      threadKey: root.threadKey,
      workspaceId,
      channelId,
      threadTs,
      lastActivityAt: root.lastActivityAt,
      channelHref: `/admin/channels/${encodeURIComponent(workspaceId)}/${encodeURIComponent(channelId)}`,
    };
  });
}

function effectiveConfigResponse(config: EffectiveSlackConfig): object {
  return {
    workspaceId: config.workspaceId,
    channelId: config.channelId,
    agentId: config.agentId,
    agent: {
      id: config.agent.id,
      name: config.agent.name,
      enabled: config.agent.enabled,
      model: config.agent.model ?? null,
    },
    model: config.model,
    provider: config.provider,
    instructions: config.instructions,
    snapshotHash: computeSnapshotHash(config),
  };
}

function isAbortOrTimeoutError(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError');
}
