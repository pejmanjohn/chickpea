import { describeSkillPaths } from '../config/skill-package.ts';
import { sameMcpServerUrl } from '../config/mcp-url.ts';
import { customSignInGrant, isCustomSignIn } from '../config/api-oauth-custom-policy.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import {
  revokeBetterAuthUserAccess,
  type BetterAuthAccessRevoker,
  type BetterAuthMcpOAuthClients,
} from '../auth/better-auth-backend.ts';
import {
  AuthorizationError,
  canChangeAgentUnplacedDmAccess,
  canEditAgent,
  canManageOwnedResource,
  permissionForRole,
  requirePermission,
} from '../auth/permissions.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { CHICKPEA_AGENT_ID, isAgentId } from '../config/agent-id.ts';
import {
  CONNECTION_CATALOG_PRESETS,
  resolveConnectorCatalogPreset,
  type ConnectorCatalogPreset,
  type ConnectorPreset,
} from '../config/presets.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../connections/catalog/index.ts';
import { managedOwnerLaneAccount } from '../connections/managed-authorization-flow.ts';
import {
  AgentExistsError,
  AgentRevisionConflictError,
  AgentStillReferencedError,
  ChannelRevisionConflictError,
  ConnectionAccountRevisionConflictError,
  ModelRoleRevisionConflictError,
  UnknownAgentError,
  WorkspaceModelDefaultRevisionConflictError,
} from '../config/errors.ts';
import type { ConfigAgentPatch, ConfigStore } from '../config/store.ts';
import type { TestRunStore } from './test-run-types.ts';
import type { RunHistorySources } from './run-history-sources.ts';
import type { SlackChannel } from '../slack/transport/types.ts';
import type { BoardStore } from '../board/types.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import { recordOnboardingMilestone, type OnboardingMilestone } from '../config/onboarding-setup.ts';
import { readOnboardingJourney } from '../config/onboarding-state.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ModelReadiness } from '../config/model-readiness.ts';
import { modelDefaultInstallation } from '../config/model-choices.ts';
import {
  isProviderKeyId,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_KEY_IDS,
  type ProviderKeyId,
} from '../config/provider-key-ids.ts';
import type { ModelEffortChoice } from '../config/model-effort-capability.ts';
import { agentModelEffortAfterPatch, type ModelEffort } from '../config/model-effort.ts';
import {
  resolveProviderRuntimeImpact,
  resolveProviderRuntimeImpacts,
} from '../config/provider-impact.ts';
import { isMetaAdsMcpConnection } from '../config/meta-ads-policy.ts';
import { allowedToolsAfterMcpDiscovery, isMcpToolReviewRequired, toolsPastFirstListing } from '../config/mcp-access.ts';
import type { McpDiscoveryResult } from '../config/mcp-test.ts';
import {
  apiConnectionsWriteProblem,
  headerValuePrefixProblem,
  REVIEWED_CONNECTOR_SETUP_MESSAGE,
} from '../config/agent-write-rules.ts';
import {
  type AgentChannelGrant,
  type AgentReferenceSummary,
  type AgentScheduleReference,
  type AgentConnectionBinding,
  type AgentCreateInput,
  type AgentSlackPresence,
  type ChannelConfig,
  type ConnectionAccount,
  type ConnectionAccountApiPolicy,
  type KeySending,
  type ConnectionAccountMcpPolicy,
  type ConnectionAccountOwnerKind,
  type ConnectionAccountPolicy,
  AWAITING_OWN_APP,
  agentAppIsLive,
  type CustomAgentConfig,
  MODEL_ROLES,
  type ModelRole,
  type RepositoryGrant,
  type SkillConfig,
  type WorkspaceInstallation,
  type WorkspaceModelDefault,
  type WorkspaceModelRole,
} from '../config/types.ts';
import {
  parseSkillSource,
  resolveSkillSource,
  MAX_INSTRUCTIONS,
  SkillImportError,
  type ParsedSkillSource,
  type SkillResolution,
} from '../config/skill-import.ts';
import {
  MAX_UPLOAD_CANDIDATES,
  resolveUploadedSkills,
  SkillUploadError,
  type SkillUploadIssue,
  type SkillUploadResolution,
  type UploadedSkillCandidate,
  type UploadedSkillFile,
} from '../config/skill-upload.ts';
import { applyPassageEdits } from './passage-edits.ts';
import { readSlackSkillFiles } from './slack-skill-files.ts';
import type { SkillReplacementQuestion } from './skill-replacement-judge.ts';
import { providerPrefix } from '../config/model-access.ts';
import type { GatewayAttachmentClient } from '../slack/gateway/client.ts';
import { isTransientSlackApiError } from '../slack/credentials.ts';
import { slackPlatformErrorCode } from '../slack/errors.ts';
import { SlackInstallationUnavailableError } from '../slack/installation-execution.ts';
import { activeOwnerSlackUserIds } from '../slack/credits-ask.ts';
import { type SlackTransport, SlackTransportError } from '../slack/transport/types.ts';
import { getGithubConnection, isValidRepositoryFullName, type GithubConnection } from '../config/github-app.ts';
import { newAgentCredentialIncarnation } from '../config/connection-credential-binding.ts';
import {
  applyConnectionCapabilityCeiling,
  projectEffectiveConnectionAccounts,
  projectRecoverableConnectionAccounts,
} from '../connections/runtime.ts';
import {
  ConnectionScheduleConflictError,
  ManagedConnectionProviderUnavailableError,
  ManagedConnectionRemoteRevokeError,
  nativeCredentialRequired,
  type ConnectionAccountService,
} from '../connections/store.ts';
import { resolveConnectionAccountSecret } from '../config/connector-secrets.ts';
import type { ConnectionInspection } from '../connections/inspect.ts';
import {
  projectAgentWebsiteLogins,
  removableAgentWebsiteLogin,
  removeAgentWebsiteLogin,
  WebsiteLoginGrantNotFoundError,
} from '../browser/agent-website-logins.ts';
import { listWebsiteLogins, type WebsiteLogin, type WebsiteLoginDependencies } from '../browser/logins.ts';
import { IdentityStateError } from '../identity/errors.ts';
import type { IdentityStore, Membership, Organization } from '../identity/types.ts';
import {
  MemoryStateError,
  type AgentMemory,
  type MemoryStateStore,
} from '../memory/types.ts';
import { isUiResponseEventId } from '../slack/requester-text-source.ts';
import { CHANNEL_REQUEST_EVENT_PREFIX, WEB_CHAT_REQUEST_EVENT_PREFIX } from '../routines/provenance.ts';
import {
  formatRoutineLocalDateTime,
  routineNextRunTime,
  routineUpcomingRunAt,
} from '../routines/message-format.ts';
import { skillImportSource } from '../config/skill-provenance.ts';
import {
  AUTHORITY_PAUSE_REASONS,
  isActiveUserAgent,
  reassignDirectRoutineAgent,
  reassignRoutineAgentAuthority,
  RoutineAuthorityError,
} from '../routines/agent-authority.ts';
import {
  checkScheduleCreation,
  deterministicRoutineId,
  executeSlackScheduleCommand,
  SlackScheduleCommandError,
  type SlackScheduleCommand,
} from '../routines/slack-command.ts';
import { RoutineStateError, SCHEDULE_UNAVAILABLE, type RoutineDefinition, type RoutineStore } from '../routines/types.ts';
import {
  RoutineContentAccessResolver,
  routineContentReadable,
  type RoutineContentAccess,
} from '../routines/content-access.ts';
import type { WorkStore } from '../work/types.ts';
import { alternativeAgentHandles, handlesOtherAgentsStore, normalizeAgentHandle } from '../slack/agent-presence/handles.ts';
import { AgentPresenceError, agentOffError, joinsOnceInSlackMessage, restoreHandleRefusal } from '../slack/agent-presence/errors.ts';
import {
  listPrivatelyUsableAgents,
  logUnavailableFacts,
  memberChannelViews,
  resolveGroupDmEligibility,
  resolvePrivateAgentAccess,
  type GroupDmEligibility,
  type PrivateAgentAccessResult,
  type PrivateAgentPlacementFacts,
} from '../slack/agent-access.ts';
import { agentStillInSlackRefusal, archiveBeforeDeleting } from '../slack/agent-presence/left-slack.ts';
import { THREAD_TTL_MS } from '../slack/state-limits.ts';
import { recordDeliveredSlackAgentMessage } from '../slack/public-context.ts';
import { MAX_SLACK_ATTACHMENTS } from '../slack/attachment-file-ids.ts';
import { defaultAgentAvatarSeedFor, nextDefaultAgentAvatarSeed } from '../slack/agent-presence/default-avatar-pool.ts';
import { stripResolvedSlackCommandAddress, type SlackCommandAddress } from '../slack/command-address.ts';
import { escapeSlackControlCharacters } from '../slack/message-format.ts';
import { readStoredSlackTeamInfo } from '../slack/credentials.ts';
import { base64ToBytes } from '../security/base64url.ts';
import { agentAvatarUrlForPresentation } from '../slack/agent-presence/avatar-assets.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import {
  AGENT_AUTHORING_GUIDE_DIGEST,
  AGENT_AUTHORING_GUIDE_URI,
  AGENT_AUTHORING_GUIDE_VERSION,
} from './agent-authoring/index.ts';
import {
  agentConnections,
  agentConnectionWrites,
  apiConnectionsAfterWrite,
  connectionSetupBinding,
  managementApiConnection,
  managementConnectionStatus,
  managementMcpConnection,
  snapshotApiConnection,
  snapshotMcpConnection,
  mcpConnectionsAfterWrite,
  mcpCredentialField,
  resolveAgentConnectionId,
  withAgentConnectionIds,
  type AgentConnectionEntry,
  type AgentConnections,
  type AgentConnectionWrite,
  type CredentialFence,
  type ManagementApiConnection,
  type ManagementMcpConnection,
} from './agent-connections.ts';
import {
  canonicalJson,
  effectiveConfigurationRevision,
  managementApprovalScopeKey,
  managementActorOriginKey,
  managementOperationDigest,
  managementOriginKey,
  assertValidRepositoryGrants,
  managementIdempotencyScope,
  managementStorageIdempotencyKey,
  validateManagementOperations,
} from './contracts.ts';
import { channelChangeNeedsAdmin, classifyManagementOperation, removesMemberAccess } from './policy.ts';
import type { PreviewWorkspaceRecipeInput, WorkspaceRecipe, WorkspaceRecipePreview } from './recipes.ts';
import { matchesEgressPrefix } from '../config/egress.ts';
import {
  connectionUrlPrefixes,
  keyInPath,
  type ApiConnectionCheck,
  type ApiConnectionScope,
  type ConnectionAuthShape,
} from '../connections/connection-check.ts';
import {
  copyHostPaths,
  copyKeySending,
  isHeaderPart,
  keyPartsOf,
  keyQueryParamOf,
  queryKeySending,
} from '../connections/key-sending.ts';
import type { SlackMessageQuery, SlackTypedMessage } from '../slack/turn-jobs.ts';
import type { SlackMember } from '../slack/transport/types.ts';
import { approvedNewKeyedApiConnections, CONNECTION_APPROVAL_WINDOW_MS } from './connection-approval.ts';
import type { IssuedSetup, SetupDelivery } from './slack-key-setup.ts';
import { isConnectionSetup, setupWakeAgent } from './setup-wake.ts';
import { askAgainInstruction, setupRequestedTools } from './tools-not-found.ts';
import type { SavedKeyCheckInput, SavedKeyCheckResult } from './saved-key-check.ts';
import type { ConnectionReasonCode } from '../connections/connection-reason.ts';
import {
  API_PATH_REQUIRED,
  assertPathInsideConnection,
  assertScopeInsideConnection,
  ConnectionKeyRefusedError,
  mcpServerAddress,
  urlsOutsideConnection,
  type ApiConnectionTrialRequest,
  type ConnectionTestActor,
  type ConnectionTrialRequest,
  type McpConnectionTrialRequest,
  type RefusedConnectionKeyCheck,
  type ManagedMcpListing,
  type McpConnectionTestResult,
  type OpenMcpServer,
  type TestedConnection,
} from './discovery.ts';
import { withListing } from './mcp-listing.ts';
import type { ManagementStore } from './store.ts';
import { requesterTypedUrls } from '../slack/typed-urls.ts';
import { addedInstructionLinks } from '../web/instruction-links.ts';
import { changeSetAccessFits } from './change-set-presentation.ts';
import {
  formatMarkdownChangeSetProposal,
  formatMarkdownSkillImportProposal,
  MARKDOWN_PRESENTATION_DIALECT,
} from './markdown-presentation.ts';
import {
  formatSlackChangeSetProposal,
  formatSlackSkillImportProposal,
  SLACK_PRESENTATION_DIALECT,
} from './slack-presentation.ts';
import type { SlackManagementIdentity } from './slack-tools.ts';
import {
  agentAuthoringArtifactClass,
  emitManagementMetric,
  type ManagementMetricValue,
} from './telemetry.ts';
import { selectAgentCreationConnectors } from './agent-creation-welcome.ts';
import {
  ChickpeaHandoffRequired,
  AgentWriteRuleError,
  ManagementError,
  type ApplyWorkspaceChangesResult,
  type ApplyWorkspaceChangesInput,
  type ConfirmWorkspaceChangeInput,
  type LiveManagementActor,
  type ManagementAgentLabel,
  type ManagementApplyResult,
  type ManagementChangeSetPreview,
  type ManagementChangeSetRecordPreview,
  type ManagementChangeStatement,
  type ManagementConnectionReconnect,
  type ManagementChangeSetProposalRecord,
  type ManagementDeferredSetup,
  type ChickpeaManagementHandoff,
  type ManagementDuplicateIdentityResult,
  type ManagementItemOutcome,
  type ManagementPresentation,
  type ManagementResultLinks,
  type ManagementActorContext,
  type ImportSkillInput,
  type ImportSkillResult,
  type ManageAgentSkillAction,
  type ManageAgentSkillInput,
  type ManageAgentSkillResult,
  type SkillActionReceiptMetadata,
  type SkillTextEdit,
  type UploadedSkillReceipt,
  type UploadSkillsApplication,
  type UploadSkillsFile,
  type UploadSkillsInput,
  type UploadSkillsResult,
  type ManagementMemorySnapshot,
  type ManagementAgentCreationProgress,
  type ManagementModelAccess,
  type ManagementModelProviderId,
  type ManagementModelSources,
  type ManagementAgentCreateInput,
  type ManagementAgentPatch,
  type ManagementObjectRef,
  type ManagementOperation,
  type ManagementOrigin,
  type ManagementOperationResult,
  type ManagementPreparedItem,
  type ManagementRequestRecord,
  type ManagementRequestProgress,
  type ManagementRoutineInspectionInput,
  type ManagementRoutineOperation,
  type ManagementRoutineSnapshot,
  type ManagementSetupPublicStatus,
  type ManagementSetupRecord,
  type ManagementSetupTarget,
  type ManagementUndoRecord,
  type ManagementMcpClientList,
  type ManagementMcpClientRevocation,
  type ManagementWorkspaceSnapshot,
  type PrepareConnectorSetupInput,
  type SaveConnectionKeyInput,
  type SaveConnectionKeyResult,
  type McpKeyCheck,
  type SavedConnectionKeyCheck,
  type ConnectionDraft,
  type TryConnectionInput,
  type TryConnectionResult,
  type PrepareConnectorSetupResult,
  type PrepareProviderSetupInput,
  type PrepareProviderSetupResult,
  type FinalizeSlackAgentCreationWelcomeInput,
  type FinalizeSlackAgentCreationWelcomeResult,
  type ManagementAgentCreatedWelcome,
  type ManagementReceiptOutboxRecord,
  type ProposeSkillImportInput,
  type ProposeSkillImportResult,
  type ProposeWorkspaceChangesInput,
  type ProposeWorkspaceChangesResult,
  type UndoWorkspaceChangeInput,
  isRoutineOperation,
} from './types.ts';
import { SCHEDULE_AGENT_NOT_AVAILABLE } from '../config/store.ts';
import { ADMIN_PATH, adminSettingsLinks, adminTeamLinks } from './admin-links.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { webProposalConversation } from '../slack/web-conversation-support.ts';
import type { ProposalClaims } from './web-proposal-claim.ts';

const MANAGEMENT_CHANGE_SET_APPLY_LEASE_MS = 30_000;
/** try_connection's limit outside Slack, per member. */
export const MEMBER_CONNECTION_TRIES = { tries: 30, windowMs: 10 * 60_000 } as const;
/** inspect_connection's limit on every door, per workspace: it fetches hosts anyone in it names. */
export const WORKSPACE_CONNECTION_INSPECTIONS = { looks: 30, windowMs: 10 * 60_000 } as const;
const SETUP_TTL_MS = 24 * 60 * 60_000;
const NO_MODEL_CATALOG: ManagementWorkspaceSnapshot['modelCatalog'] = { chat: [], image: [] };
const THREAD_TTL_DAYS = THREAD_TTL_MS / 86_400_000;
/** Why a recently used Agent is not deleted yet, naming where it was used: Slack threads, web chats, or both. */
const usedRecently = (agentName: string, threads: number, webChats: number): string => {
  const [where, quiet] = webChats === 0
    ? ['a Slack thread', 'threads']
    : webChats >= threads ? ['a web chat', 'web chats'] : ['a Slack thread and a web chat', 'threads and web chats'];
  return `${agentName} was used in ${where} in the last ${THREAD_TTL_DAYS} days, so it cannot be deleted yet. Keep it archived, then delete it once its ${quiet} have been quiet for ${THREAD_TTL_DAYS} days.`;
};
const LAST_OWNER_REQUIRED = 'At least one active Owner is required. Make someone else an Owner first.';
const META_ADS_CATALOG_SETUP_MESSAGE =
  'Add Meta Ads from the Agent’s Connections tab so you can select ad accounts and tools.';
const TEAM_CONNECTION_ADMIN_ONLY = 'Only a Chickpea Admin can change or remove a team connection.';
const WEBSITE_LOGIN_SETUP = 'An Owner or Admin adds website logins in Admin: open the Agent, choose Websites, and save the sign-in there. Workspace management can list them, and an Owner or Admin can remove one, but it cannot add one.';
const PRIVATE_CHANNEL_NOT_JOINED = 'The routine is in a private Channel this member is not in.';
const DM_ROUTINE_RUNS_AS_OWNER = 'A DM routine always runs as the person whose DM it is, so it cannot be taken over.';
const MCP_DM_ROUTINE_KEEPS_AGENT = "A DM routine keeps its Agent over MCP. To change the Agent, ask Chickpea in that DM.";
const SLACK_ACCESS_UNCONFIRMED = "Slack could not confirm this member's access. Try again.";
const SCHEDULE_DM_UNAVAILABLE = 'Slack could not post in your DM, so the schedule was not saved. Try again.';
const SCHEDULE_SLACK_DISCONNECTED = 'Chickpea\'s Slack connection needs to be reconnected in Admin, so the schedule was not saved. Save it again after that.';
const SCHEDULE_DM_REFUSED = 'Slack would not let Chickpea post in your DM, so the schedule was not saved. A schedule in a Channel can still post.';
/** Slack's codes for a bot token it no longer honors, or one without the access it needs. */
const SLACK_CONNECTION_BROKEN = new Set([
  'account_inactive', 'invalid_auth', 'missing_scope', 'no_permission', 'not_allowed_token_type', 'not_authed',
  'team_access_not_granted', 'token_expired', 'token_revoked',
]);

/**
 * Slack revokes Channel reach from inside Slack, so it rechecks that the
 * person is in the Channel. Admin's detach, and MCP with the same authority,
 * need only editor rights.
 */
const REVOKE_NEEDS_CHANNEL_MEMBERSHIP = {
  slack: true,
  mcp: false,
  admin: false,
} as const satisfies Record<ManagementOrigin['kind'], boolean>;

const UNAVAILABLE_SLACK_FACTS: PrivateAgentPlacementFacts = {
  lookupChannel: () => Promise.reject(new Error('Slack Channel facts are unavailable.')),
  listMemberChannels: () => Promise.reject(new Error('Slack Channel facts are unavailable.')),
};

function oneLookupPerChannel(facts: PrivateAgentPlacementFacts): PrivateAgentPlacementFacts {
  const channels = new Map<string, ReturnType<PrivateAgentPlacementFacts['lookupChannel']>>();
  return {
    lookupChannel(channelId) {
      let channel = channels.get(channelId);
      if (!channel) channels.set(channelId, channel = facts.lookupChannel(channelId));
      return channel;
    },
    listMemberChannels: (slackUserId) => facts.listMemberChannels(slackUserId),
  };
}

type ManagedProviderSource = 'env' | 'stored' | 'missing';

// A member learns nothing about saved keys, and a runtime without the readiness
// seam has none to read, so every key-lane pin reads as unconfigured.
const keyLaneUnconfigured: ModelReadiness = async (modelId) =>
  PROVIDER_KEY_IDS.some((id) => modelId.startsWith(`${id}/`))
    ? { unavailable: 'credential_missing' }
    : undefined;

/** One request's model readiness, resolved on first use; undefined when the runtime has none. */
type RequestModelReadiness = () => Promise<ModelReadiness | undefined>;

class MetaAdsCatalogSetupRequiredError extends AgentWriteRuleError {
  constructor() {
    super(META_ADS_CATALOG_SETUP_MESSAGE);
  }
}

export interface WorkspaceManagementServiceInput {
  identity: Pick<
    IdentityStore,
    | 'getMembership'
    | 'getMembershipAccessOverlay'
    | 'updateMembershipAuthority'
    | 'listMemberships'
    | 'listExternalIdentities'
    | 'getUser'
    | 'getOrganization'
    | 'resolveSlackIdentity'
  >;
  config: Pick<
    ConfigStore,
    | 'listAgents'
    | 'listUserAgents'
    | 'getAgent'
    | 'getModelConnection'
    | 'getModelConnections'
    | 'createAgent'
    | 'updateAgent'
    | 'deleteAgent'
    | 'archiveAgent'
    | 'restoreAgent'
    | 'getWorkspaceInstallation'
    | 'listWorkspaceInstallations'
    | 'getWorkspaceModelDefault'
    | 'putWorkspaceModelDefault'
    | 'getWorkspaceModelRole'
    | 'putWorkspaceModelRole'
    | 'getAgentModelRole'
    | 'updateAgentWithModelRoles'
    | 'listChannels'
    | 'getChannel'
    | 'putChannel'
    | 'listAgentChannelGrants'
    | 'putAgentChannelGrant'
    | 'deleteAgentChannelGrant'
    | 'getAgentReferences'
    | 'getAgentScheduleReference'
    | 'listAgentScheduleReferences'
    | 'putAgentScheduleReference'
    | 'listConnectionAccounts'
    | 'getAgentConnectionBindingForAccount'
    | 'listAgentConnectionBindings'
  > & Partial<Pick<
    ConfigStore,
    'deleteAgentWithMemory' | 'getAgentFirstAsk' | 'getAgentThreadRoute' | 'putAgentThreadRoute' | 'putSlackPublicContext'
  >>;
  management: ManagementStore;
  /**
   * Slack for a DM schedule made over MCP: the caller's DM with Chickpea's
   * bot, the same conversation each run checks it still posts to, and the
   * thread the schedule posts in.
   */
  directScheduleThreads?: {
    /** Opens the DM and returns its conversation. Posts nothing. */
    open(input: { workspaceId: string; slackUserId: string }): Promise<string>;
    /** Posts the thread's first message as the Agent; returns its ts. */
    start(input: {
      workspaceId: string;
      conversationId: string;
      agent: CustomAgentConfig;
      text: string;
    }): Promise<string>;
    /** Deletes that first message when the schedule was not saved. */
    withdraw(input: { workspaceId: string; conversationId: string; threadTs: string }): Promise<void>;
  };
  memory?: Pick<
    MemoryStateStore,
    | 'getAgentMemory'
    | 'putAgentMemory'
  >;
  routines?: RoutineStore;
  triggerTransport?: (workspaceId: string) => Promise<Pick<SlackTransport, 'lookupChannel' | 'channelHasMember'>>;
  pendingSetup?: import('./agent-pending-setup.ts').AgentPendingSetupDependencies;
  placeWaitingAgents?: (workspaceId: string, agentIds: string[]) => Promise<void>;
  /**
   * The installation's platform env, which a Node deployment does not have,
   * and its settings. A routine's run now judges its model by their stored
   * catalog.
   */
  env?: PlatformEnv;
  settings?: SettingsStore;
  work?: Pick<WorkStore, 'getWork' | 'getBinding'>;
  routineSchedulingAvailable?: boolean | (() => boolean | Promise<boolean>);
  setupBaseUrl?: string | (() => string | undefined | Promise<string | undefined>);
  /** The installation Agent avatar URLs name (agentAvatarInstallation). */
  avatarInstallationId?: string;
  providerCredentialSource?: (
    providerId: ProviderKeyId,
  ) => Promise<ManagedProviderSource>;
  modelReadiness?: () => Promise<ModelReadiness>;
  /** The Admin's effort check; alternate runtimes without one accept any level. */
  modelEffortChoice?: (
    model: string | undefined,
    effort: ModelEffort,
  ) => Promise<ModelEffortChoice>;
  providerCredentialRevision?: (
    providerId: ProviderKeyId,
  ) => Promise<number>;
  removeProviderCredential?: (
    providerId: ProviderKeyId,
  ) => Promise<ManagedProviderSource>;
  prepareAgentUpdate?: (
    agent: CustomAgentConfig,
    patch: ConfigAgentPatch,
  ) => Promise<void>;
  reconcileAgentUpdate?: (input: {
    actor: LiveManagementActor;
    previous: CustomAgentConfig;
    agent: CustomAgentConfig;
    patch: ConfigAgentPatch;
  }) => Promise<CustomAgentConfig>;
  discoverSlackChannels?: (actor: LiveManagementActor) => Promise<unknown>;
  testConnection?: (input: {
    agentId: string;
    connectionId: string;
    actor: ConnectionTestActor;
    path?: string;
    /** MCP: words matched against the listed tools, never sent. */
    toolSearch?: string;
  }) => Promise<TestedConnection>;
  /**
   * Lists one MCP connection's tools with its saved key or sign-in, as
   * testConnection checks it, keeping the named tools wherever they appear.
   * A failure changes nothing about the connection.
   */
  listConnectionTools?: (input: {
    agentId: string;
    /** The connection account id. */
    connectionId: string;
    actor: ConnectionTestActor;
    grantedTools: readonly string[];
    /** Tools the edit names, which the listing pages on to find. */
    findTools?: readonly string[];
  }) => Promise<ManagedMcpListing>;
  /**
   * Checks a key against one API connection with one GET to `path`, or one
   * MCP connection by listing its tools, and, only when that works, saves it
   * by the one save rule; any other answer throws ConnectionKeyRefusedError.
   * Without `key`, checks the key the connection saved but doesn't use yet.
   * Never returns the key.
   */
  saveConnectionKey?: (input: {
    agentId: string;
    /** The connection account id. */
    connectionId: string;
    actor: ConnectionTestActor;
    key?: string;
    path?: string;
    authShape?: ConnectionAuthShape;
    /** The account revision whose destination the door checked the key may reach. */
    expectedRevision: number;
    surface: ManagementOrigin['kind'];
  }) => Promise<SavedConnectionKeyCheck>;
  /** Sends the one GET, or the one tool list, of an admitted try_connection call; saves nothing and never returns the key. */
  tryConnection?: (input: ConnectionTrialRequest) => Promise<ApiConnectionCheck | McpKeyCheck>;
  /**
   * Takes one of a member's try_connection tries outside Slack and returns
   * how many are left in the window, or undefined when none are.
   */
  takeConnectionTry?: (membershipId: string) => Promise<number | undefined>;
  /** Looks at a URL inspect_connection admitted, with no credential; persists nothing. */
  inspectConnection?: (input: { url: string; redirectUri?: string }) => Promise<ConnectionInspection>;
  /**
   * Takes one of a workspace's inspect_connection looks and returns how many
   * are left in the window, or undefined when none are.
   */
  takeConnectionInspection?: (organizationId: string) => Promise<number | undefined>;
  /** What a person typed in one Slack message, from the host's own turn record. */
  typedSlackMessage?: (query: SlackMessageQuery) => Promise<SlackTypedMessage | undefined>;
  /** Slack's record of one member, as ingress reads it; throws when Slack does not answer. */
  slackMember?: (slackUserId: string) => Promise<SlackMember>;
  /** The installation's test runs; only a deployment serving many installations has them. */
  testRuns?: TestRunStore;
  /** Lists an open MCP server's tools before a write saves it, as Admin's Test connection does. */
  discoverMcpServer?: (server: OpenMcpServer) => Promise<McpConnectionTestResult>;
  /**
   * Checks a connection's saved key under a new way of sending it to the same
   * destination (saved-key-check.ts). Without it, such an edit keeps the key
   * unchecked: the connection's status stays as it was.
   */
  checkSavedConnectionKey?: (input: SavedKeyCheckInput) => Promise<SavedKeyCheckResult>;
  /** The website-login realm Admin reads and deletes from. */
  websiteLogins?: Pick<WebsiteLoginDependencies, 'store'>;
  managedConnectorAvailable?: (input: {
    toolkit: string;
    accessLane: 'read' | 'write';
  }) => Promise<boolean>;
  /** Admin's model catalog, provider readiness and choice checks. */
  models?: ManagementModelSources;
  /** Test seam for the public, bounded GitHub skill resolver. */
  resolveSkillImport?: (source: ParsedSkillSource) => Promise<SkillResolution>;
  /** Reads a Slack message's files for upload_skills: the gateway when bound, else the bot grant. */
  slackAttachments?: GatewayAttachmentClient;
  /** Judges whether a person's own Slack message asks to replace the named skills, and meters the call. */
  judgeSkillReplacement?: (question: SkillReplacementQuestion) => Promise<boolean>;
  publishAgentPresence?: (input: {
    actor: LiveManagementActor;
    agentId: string;
  }) => Promise<{ agent: CustomAgentConfig; warning?: string }>;
  publishAgentChannel?: (input: {
    actor: LiveManagementActor;
    workspaceId: string;
    channelId: string;
    agentId: string;
  }) => Promise<{ agent: CustomAgentConfig; grant: AgentChannelGrant }>;
  publishGeneratedAgentAvatar?: (input: {
    workspaceId: string;
    agentId: string;
    revision: number;
    seed: string;
  }) => Promise<{ url: string; revision: number } | undefined>;
  assertAgentChannelMembership?: (input: {
    actor: LiveManagementActor;
    workspaceId: string;
    channelId: string;
  }) => Promise<void>;
  /**
   * Slack's live Channel facts, read with Chickpea's bot, or for an Agent
   * with its own Slack app the way its DMs are admitted. Without them, every
   * check that needs Slack fails closed.
   */
  slackFacts?: (input: {
    workspaceId: string;
    agent?: CustomAgentConfig;
  }) => Promise<PrivateAgentPlacementFacts>;
  archiveAgent?: (input: {
    actor: LiveManagementActor;
    agentId: string;
    expectedRevision: number;
    expectedCredentialIncarnation?: string;
    replacementDefaultAgentId?: string;
  }) => Promise<CustomAgentConfig>;
  restoreAgent?: (input: {
    actor: LiveManagementActor;
    agentId: string;
    expectedRevision: number;
    expectedCredentialIncarnation?: string;
  }) => Promise<CustomAgentConfig>;
  deleteAgent?: (input: {
    actor: LiveManagementActor;
    agentId: string;
    expectedRevision: number;
    expectedCredentialIncarnation: string;
    idempotencyKey: string;
  }) => Promise<boolean>;
  /** Admin's connection account service; management connection writes go through it. */
  connectionAccounts?: ConnectionAccountService;
  /** Threads whose frozen runtime still names the Agent; Admin refuses to delete it while any remain. */
  agentLiveThreadCount?: (agentId: string) => Promise<number>;
  /** How many of those threads are web chats, so the refusal names a web chat and not a Slack thread. */
  agentLiveWebChatCount?: (agentId: string) => Promise<number>;
  /** Admin's hosted repository-grant mapping (platformRepositoryGrants). */
  repositoryGrants?: (
    grants: RepositoryGrant[],
    stored: RepositoryGrant[],
  ) => Promise<RepositoryGrant[] | 'github_account_not_connected'>;
  /**
   * Runs a membership change with the Better Auth backend that ends the
   * member's sessions and MCP grants (withBetterAuthAccessRevoker). `use`
   * receives undefined where Better Auth does not sign people in.
   */
  withBetterAuthAccessRevoker?: <T>(
    use: (revoker: BetterAuthAccessRevoker | undefined) => Promise<T>,
  ) => Promise<T>;
  /** Better Auth's record of people's MCP clients; undefined where Better Auth does not sign people in. */
  mcpOAuthClients?: () => Promise<BetterAuthMcpOAuthClients | undefined>;
  /**
   * What list_agent_runs and get_agent_run read, opened on first use so it
   * stays out of Worker startup; a deployment without them has no run history.
   */
  runHistory?: () => Promise<RunHistorySources>;
  board?: BoardStore;
  now?: () => number;
  randomId?: () => string;
  randomCapability?: () => string;
  productTelemetry?: ProductTelemetryCapture;
}

interface ImmediateMutation {
  adminSummary?: string;
  changed: ManagementObjectRef[];
  inverse?: ManagementOperation;
  resultingRevisions: Record<string, number>;
  agentConfigurationDigest?: string;
  handoffUrl?: string;
  warning?: string;
  handleChange?: ManagementItemOutcome['handleChange'];
}

type ActingAgentScopeTarget = {
  requestedAction: ChickpeaManagementHandoff['requestedAction'];
  target: ChickpeaManagementHandoff['target'];
} & (
  | { scope: 'agent'; agentId: string }
  | { scope: 'authority' }
);

/**
 * A Slack model reuses keys such as `disable-foo` in later turns. Scoping a
 * skill key to the requester's message keeps a retry within the turn
 * idempotent without replaying an earlier turn's receipt.
 */
function turnIdempotencyKey(actor: LiveManagementActor, key: string): string {
  return actor.origin.kind === 'slack' && actor.origin.eventId
    ? `${key}@${actor.origin.eventId}`
    : key;
}

/**
 * One requester-bound control plane shared by MCP, Slack, and Admin adapters.
 * Adapters supply trusted actor context; this service re-checks that authority
 * against live identity state on every call.
 */
export class WorkspaceManagementService {
  private readonly now: () => number;
  private readonly randomId: () => string;
  private readonly randomCapability: () => string;

  constructor(private readonly stores: WorkspaceManagementServiceInput) {
    this.now = stores.now ?? Date.now;
    this.randomId = stores.randomId ?? randomUUID;
    this.randomCapability = stores.randomCapability ?? (() => randomBytes(32).toString('base64url'));
  }

  private async captureAgentCreated(actor: LiveManagementActor, agentId: string): Promise<void> {
    if (!this.stores.productTelemetry) return;
    try {
      const workspaceId = actor.origin.kind === 'slack'
        ? actor.origin.workspaceId
        : (await this.stores.identity.getUser(actor.userId))?.slackTeamId;
      if (!workspaceId) return;
      this.stores.productTelemetry.capture({
        event: 'agent_created',
        workspaceId,
        agentId,
        surface: actor.origin.kind,
      });
    } catch {
      // Advisory telemetry never changes a committed management mutation.
    }
  }

  /**
   * Opens the Chickpea app in Slack for the requester's workspace. Presentation
   * only: an unknown team or installation simply omits the link.
   */
  async slackAppLink(context: ManagementActorContext): Promise<string | undefined> {
    const teamId = context.origin.kind === 'slack'
      ? context.origin.workspaceId
      : (await this.stores.identity.getUser(context.userId))?.slackTeamId;
    if (!teamId) return undefined;
    const team = encodeURIComponent(teamId);
    const installation = await this.stores.config.getWorkspaceInstallation(teamId);
    if (installation?.appId) {
      return `https://slack.com/app_redirect?team=${team}&app=${encodeURIComponent(installation.appId)}`;
    }
    if (installation?.botUserId) {
      return `https://slack.com/app_redirect?team=${team}&channel=${encodeURIComponent(installation.botUserId)}`;
    }
    return `slack://open?team=${team}`;
  }

  /** Response-only links for one changed Agent; identical for every door. */
  private async agentResultLinks(
    context: ManagementActorContext,
    agentId: string,
  ): Promise<ManagementResultLinks | undefined> {
    try {
      const admin = await this.agentEditorUrl(agentId);
      if (!admin) return undefined;
      const slack = await this.slackAppLink(context);
      return { admin, ...(slack ? { slack } : {}) };
    } catch {
      // A link is never worth failing a committed workspace mutation.
      return undefined;
    }
  }

  /**
   * Decorates a committed result with Agent links at return time. The durable
   * result stays link-free, so replay through get_operation is unaffected.
   */
  private async withAgentLinks(
    context: ManagementActorContext,
    result: ManagementApplyResult,
    operations?: readonly ManagementOperation[],
  ): Promise<ManagementApplyResult> {
    try {
      // A deleted Agent has no page to link to.
      const targets = result.outcomes.map((outcome) =>
        outcome.disposition === 'applied' && outcome.operationKind !== 'delete_agent'
          ? outcome.changed?.find(({ kind }) => kind === 'agent')?.id
          : undefined);
      const changedAgentIds = [...new Set(targets.filter((agentId): agentId is string =>
        agentId !== undefined))];
      const adminUrls = new Map<string, string>();
      for (const agentId of changedAgentIds) {
        const admin = await this.agentEditorUrl(agentId);
        if (admin) adminUrls.set(agentId, admin);
      }
      const slack = adminUrls.size > 0 ? await this.slackAppLink(context) : undefined;
      const linksFor = (agentId: string | undefined): ManagementResultLinks | undefined => {
        const admin = agentId === undefined ? undefined : adminUrls.get(agentId);
        return admin ? { admin, ...(slack ? { slack } : {}) } : undefined;
      };
      let baseUrl: Promise<string | undefined> | undefined;
      const outcomes: ManagementItemOutcome[] = [];
      let agentLinks: ManagementResultLinks | undefined;
      for (const [index, outcome] of result.outcomes.entries()) {
        const forAgent = linksFor(targets[index]);
        agentLinks ??= forAgent;
        const links = forAgent ?? outcome.links ??
          await this.adminOnlyOutcomeLinks(outcome, operations, () =>
            baseUrl ??= this.optionalSetupBaseUrl());
        outcomes.push(links ? { ...outcome, links } : outcome);
      }
      // The top-level links stay the first changed Agent's, as before; a
      // Settings link is the top-level fallback only when no Agent changed.
      const first = agentLinks ?? outcomes.find(({ links }) => links !== undefined)?.links;
      return { ...result, outcomes, ...(first ? { links: first } : {}) };
    } catch {
      // A link is never worth failing a committed workspace mutation.
      return result;
    }
  }

  /**
   * Settings deep link for an outcome that names something only Admin can
   * change: a model provider key (setup link issued, replacement awaiting
   * confirmation, removal, or a member denied), a Workspace model, and member
   * authority. The
   * operation supplies the target when the caller has it; a setup-link
   * outcome falls back to its own setup record so confirm and replay paths
   * agree with apply.
   */
  private async adminOnlyOutcomeLinks(
    outcome: ManagementItemOutcome,
    operations: readonly ManagementOperation[] | undefined,
    baseUrl: () => Promise<string | undefined>,
  ): Promise<ManagementResultLinks | undefined> {
    try {
      if (outcome.operationKind === 'update_member') return adminTeamLinks(await baseUrl());
      if (outcome.operationKind === 'remove_provider_credential' ||
          outcome.operationKind === 'set_workspace_model') {
        return adminSettingsLinks(await baseUrl(), 'providers');
      }
      if (outcome.operationKind !== 'request_setup') return undefined;
      const operation = operations?.find(({ itemId }) => itemId === outcome.itemId);
      if (operation?.kind === 'request_setup') {
        return operation.target.kind === 'provider_credential'
          ? adminSettingsLinks(await baseUrl(), 'providers')
          : undefined;
      }
      if (!outcome.setupOperationId) return undefined;
      const setup = await this.stores.management.getSetup(outcome.setupOperationId, this.now());
      return setup?.target.kind === 'provider_credential'
        ? adminSettingsLinks(await baseUrl(), 'providers')
        : undefined;
    } catch {
      // The optional Settings link must never cost the Agent links or the result.
      return undefined;
    }
  }

  /** The deployment base URL for presentation links, or undefined when unset; never throws. */
  private async optionalSetupBaseUrl(): Promise<string | undefined> {
    try {
      return await this.resolveSetupBaseUrl();
    } catch {
      return undefined;
    }
  }

  async inspectWorkspace(
    context: ApplyWorkspaceChangesInput['context'],
  ): Promise<ManagementWorkspaceSnapshot> {
    const actor = await this.requireLiveActor(context);
    return this.snapshot(actor);
  }

  async listMcpClients(
    context: ApplyWorkspaceChangesInput['context'],
  ): Promise<ManagementMcpClientList> {
    const { clients, betterAuthUserId, currentClientId } = await this.ownMcpClients(context);
    return {
      clients: (await clients.listOAuthClientsForUser(betterAuthUserId)).map((client) => ({
        clientId: client.clientId,
        name: client.name,
        connectedAt: client.connectedAt.toISOString(),
        lastUsedAt: client.lastTokenAt?.toISOString() ?? null,
        current: client.clientId === currentClientId,
      })),
    };
  }

  /** Ends one of the person's own MCP clients at once; Admin's Connected apps page confirms first. */
  async revokeMcpClient(
    context: ApplyWorkspaceChangesInput['context'],
    clientId: string,
  ): Promise<ManagementMcpClientRevocation> {
    const { clients, betterAuthUserId, currentClientId } = await this.ownMcpClients(context);
    const client = (await clients.listOAuthClientsForUser(betterAuthUserId))
      .find((candidate) => candidate.clientId === clientId);
    if (!client) {
      throw new ManagementError(
        'mcp_client_not_found',
        'None of your connected apps has that appId.',
      );
    }
    await clients.revokeOAuthClientForUser(betterAuthUserId, clientId);
    // Refresh tokens rotate: a refresh that validated the old token before the delete can store
    // its replacement after it, so the grants go once more, as on a member's suspension.
    await clients.revokeOAuthClientForUser(betterAuthUserId, clientId);
    const current = clientId === currentClientId;
    const name = client.name ?? 'The client';
    return {
      clientId,
      name: client.name,
      current,
      message: current
        ? `Revoked ${name}, the client you are using now. Its access ends within 15 minutes; then it must sign in to Chickpea again.`
        : `Revoked ${name}. It can no longer renew its access to Chickpea, and the access it holds ends within 15 minutes. To use it again, sign in to Chickpea from it.`,
    };
  }

  /**
   * Records an onboarding milestone the caller's coding agent reached, or the
   * teammate it created, for the onboarding tab's setup companion. Only an MCP
   * caller who is the person the active journey belongs to, once setup has
   * started, moves it: another member's coding agent never moves the Owner's
   * page. Costs one settings read otherwise. The caller swallows failures; a
   * tool never fails on this.
   */
  async noteOnboardingMilestone(
    context: ApplyWorkspaceChangesInput['context'],
    milestone: OnboardingMilestone,
  ): Promise<void> {
    const settings = this.stores.settings;
    if (!settings || context.origin.kind !== 'mcp') return;
    const journey = (await readOnboardingJourney(settings))?.journey;
    if (journey?.state !== 'active' || !journey.tryStartedAt || !journey.trySlackUserId) return;
    const user = await this.stores.identity.getUser(context.userId);
    if (!user || user.slackUserId !== journey.trySlackUserId ||
        (journey.selectedWorkspaceId && user.slackTeamId !== journey.selectedWorkspaceId)) return;
    await recordOnboardingMilestone(settings, milestone, this.now());
  }

  private async ownMcpClients(context: ApplyWorkspaceChangesInput['context']): Promise<{
    clients: BetterAuthMcpOAuthClients;
    betterAuthUserId: string;
    currentClientId: string | undefined;
  }> {
    const actor = await this.requireLiveActor(context);
    if (actor.origin.kind === 'slack') {
      throw new ManagementError('forbidden', 'Connected MCP clients are listed and revoked over the Chickpea MCP or in Admin.');
    }
    const [clients, bindings] = await Promise.all([
      this.stores.mcpOAuthClients?.(),
      this.stores.identity.listExternalIdentities(),
    ]);
    const betterAuthUserId = bindings.find(({ membershipId }) =>
      membershipId === actor.membershipId)?.betterAuthUserId;
    if (!clients || !betterAuthUserId) {
      throw new ManagementError('invalid_request', 'This deployment does not sign MCP clients in with Chickpea accounts.');
    }
    return {
      clients,
      betterAuthUserId,
      currentClientId: actor.origin.kind === 'mcp' ? actor.origin.clientId : undefined,
    };
  }

  async proposeSkillImport(
    input: ProposeSkillImportInput,
  ): Promise<ProposeSkillImportResult> {
    const resolved = await this.resolveSkillImportCandidate(input, 'propose_skill_import');
    if ('status' in resolved) return resolved;
    const { agent, agentId, skill, skills, existingIndex } = resolved;
    const proposal = await this.proposeWorkspaceChanges({
      context: input.context,
      idempotencyKey: input.idempotencyKey,
      guideVersion: input.guideVersion,
      authoringReason: 'skill_creation',
      operations: [{
        itemId: 'skill-import',
        kind: 'update_agent',
        agentId,
        expectedRevision: agent.revision,
        patch: { skills },
      }],
    }, skill.sourceUrl);
    const { preview: _privatePreview, ...publicProposal } = proposal;
    return {
      ...publicProposal,
      presentation: {
        slack: formatSlackSkillImportProposal(proposal.preview, skill.sourceUrl) +
          formatSkillImportDisclosures(
            skillImportMetadata(skill, existingIndex >= 0),
            escapeSlackControlCharacters,
          ),
        markdown: formatMarkdownSkillImportProposal(proposal.preview, skill.sourceUrl) +
          formatSkillImportDisclosures(
            skillImportMetadata(skill, existingIndex >= 0),
            plainPresentationText,
          ),
      },
      import: skillImportMetadata(skill, existingIndex >= 0),
    };
  }

  async importSkill(
    request: ImportSkillInput,
  ): Promise<ImportSkillResult | ProposeSkillImportResult> {
    const actor = await this.requireLiveActor(request.context);
    const input = { ...request, idempotencyKey: turnIdempotencyKey(actor, request.idempotencyKey) };
    if (startedWithoutPerson(actor)) return await this.proposeSkillImport(input);
    assertExplicitSkillImportRequest(actor, input);
    const replayOperationId = skillImportOperationId(actor, input);
    const replay = await this.stores.management.getRequest(replayOperationId);
    if (replay) return await this.replaySkillImport(actor, replay);

    const resolved = await this.resolveSkillImportCandidate(input, 'import_skill');
    if ('status' in resolved) return resolved;
    const { agent, agentId, skill, importedSkill, skills, existingIndex } = resolved;
    const metadata = skillImportMetadata(skill, existingIndex >= 0);
    const existing = existingIndex >= 0 ? agent.skills[existingIndex] : undefined;
    if (existing && canonicalJson(existing) === canonicalJson(importedSkill)) {
      const partial = Boolean(metadata.omittedPaths?.length || metadata.warnings?.length);
      return {
        status: 'already_installed',
        presentation: skillAlreadyInstalledPresentation(
          skill.name,
          agent.name,
          partial,
          metadata,
          existing.enabled,
        ),
        import: { ...metadata, replacedExisting: false },
      };
    }
    if (existing && input.replaceExisting !== true) {
      return {
        status: 'replacement_confirmation_required',
        instruction: actor.origin.kind === 'mcp'
          ? `Skill ${skill.name} already exists with different content. If the person wants it replaced, import it again from source ${skill.sourceUrl} with replaceExisting true and a new idempotencyKey.`
          : `Skill ${skill.name} already exists with different content. Ask the requester to reply exactly \`replace ${skill.name} from ${skill.sourceUrl}\`. On that new message, call import_skill with that immutable source, replaceExisting true, and a new idempotencyKey. Do not ask for a separate approval after that clarification.`,
        import: { ...metadata, replacedExisting: true },
      };
    }
    if (existing && actor.origin.kind !== 'mcp' &&
        !explicitSkillReplacementRequest(requestAddressedHere(actor), skill)) {
      throw new ManagementError(
        'invalid_request',
        `Replacement needs a new requester message that says \`replace ${skill.name} from ${skill.sourceUrl}\`. No change was made.`,
      );
    }
    const operationId = 'skill-import';
    const applied = requireManagementApplyResult(await this.applyWorkspaceChanges({
      context: input.context,
      idempotencyKey: input.idempotencyKey,
      operationId: replayOperationId,
      operations: [{
        itemId: operationId,
        kind: 'update_agent',
        agentId,
        expectedRevision: agent.revision,
        patch: { skills },
      }],
      approvalBasis: 'explicit_requester_command',
      trustedReversibleOperationIds: [operationId],
      acknowledgementOwner: 'caller',
      receiptMetadata: { skillImport: metadata },
    }));
    const outcome = applied.outcomes.find(({ itemId }) => itemId === operationId);
    if (applied.status !== 'completed' || outcome?.disposition !== 'applied') {
      throw new ManagementError(
        'invalid_state',
        `The bounded skill import did not complete (operation ${applied.operationId}). Inspect the Agent, then retry with a new idempotency key.`,
      );
    }
    const undoAvailable = outcome.undoAvailable === true;
    return {
      status: 'installed',
      operationId: applied.operationId,
      activation: applied.activation,
      undoAvailable,
      presentation: skillImportReceiptPresentation(metadata, agent.name, undoAvailable, importedSkill.enabled),
      ...(outcome.links ? { links: outcome.links } : {}),
      import: metadata,
    };
  }

  /**
   * Installs skills from uploaded files: the same reader as Admin upload, then
   * the same direct-apply, revision, undo and audit path as import_skill. On
   * Slack the files are the ones attached to the person's current message,
   * which the host names in the origin; no tool argument can name or carry one.
   */
  async uploadSkills(request: UploadSkillsInput): Promise<UploadSkillsResult> {
    const actor = await this.requireLiveActor(request.context);
    const input = { ...request, idempotencyKey: turnIdempotencyKey(actor, request.idempotencyKey) };
    const slackOrigin = actor.origin.kind === 'slack' ? actor.origin : undefined;
    const slackFileIds = slackOrigin ? slackSkillUploadFileIds(actor, slackOrigin, input) : undefined;
    const agentId = input.agentId ?? slackOrigin?.agentId;
    if (!agentId || !isAgentId(agentId)) {
      throw new ManagementError('invalid_request', 'Choose a valid Agent for the skill upload.');
    }
    this.assertActingAgentScope(actor, {
      scope: 'agent',
      agentId,
      requestedAction: 'update_agent',
      target: { kind: 'agent', id: agentId },
    });
    const agent = await this.requireEditableAgent(actor, agentId);
    if (input.edit) return await this.editSkillText(actor, agent, { ...input, agentId, edit: input.edit });
    const { slackAttachments } = this.stores;
    if (slackFileIds && !slackAttachments) {
      throw new ManagementError('invalid_request', 'Skill upload from Slack is unavailable. No change was made.');
    }
    const { files, issues } = slackFileIds && slackAttachments
      ? await readSlackSkillFiles(slackAttachments, slackFileIds)
      : { files: decodeUploadFiles(input.files ?? []), issues: [] };
    const resolution = await resolveSkillUpload(files, issues);
    const slack = slackOrigin !== undefined;
    const replaceExisting = input.replaceExisting === true;
    const operationId = skillUploadOperationId(actor, {
      agentId, idempotencyKey: input.idempotencyKey, replaceExisting, files,
    });
    const replay = await this.stores.management.getRequest(operationId);
    // A Slack replay replans both ways rather than judging the message again.
    if (replay) return await this.replaySkillUpload(actor, agent, replay, resolution, slack ? [false, true] : [replaceExisting], slack);
    input.checkRead?.(agent);

    let plan = planSkillUpload(agent.skills, resolution, replaceExisting);
    // A replacement keeps the count, so the cap is known before the metered judgment.
    if (plan.skills.length > MAX_UPLOAD_CANDIDATES) {
      throw new ManagementError('invalid_request', `${agent.name} would have ${plan.skills.length} skills; an Agent holds at most ${MAX_UPLOAD_CANDIDATES}. Remove some first, or upload fewer. No change was made.`);
    }
    if (slackOrigin && plan.conflicts.length > 0 &&
        await this.slackMessageAsksToReplace(actor, slackOrigin, agentId, plan.conflicts.map(({ name }) => name))) {
      plan = planSkillUpload(agent.skills, resolution, true);
    }
    if (plan.added.length === 0 && plan.replaced.length === 0) {
      // A retry of this Slack turn replays the record instead of judging the message again.
      if (slack) await this.recordUnchangedSkillUpload(actor, input.idempotencyKey, operationId, agent);
      return skillUploadResult(
        plan,
        agent.name,
        { status: 'unchanged', undoAvailable: false },
        await this.agentResultLinks(actor, agentId),
        slack,
      );
    }
    return await this.applySkillPlan(input, agent, operationId, plan, slack);
  }

  /** The skills a plan leaves, written as one Agent change at the revision the plan was computed from. */
  private async applySkillPlan(
    input: { context: ManagementActorContext; idempotencyKey: string },
    agent: CustomAgentConfig,
    operationId: string,
    plan: SkillUploadPlan,
    slack: boolean,
  ): Promise<UploadSkillsResult> {
    const itemId = 'skill-upload';
    const applied = requireManagementApplyResult(await this.applyWorkspaceChanges({
      context: input.context,
      idempotencyKey: input.idempotencyKey,
      operationId,
      operations: [{
        itemId,
        kind: 'update_agent',
        agentId: agent.id,
        expectedRevision: agent.revision,
        patch: { skills: plan.skills },
      }],
      approvalBasis: 'explicit_requester_command',
      trustedReversibleOperationIds: [itemId],
      acknowledgementOwner: 'caller',
    }));
    const outcome = applied.outcomes.find((candidate) => candidate.itemId === itemId);
    if (applied.status !== 'completed' || outcome?.disposition !== 'applied') {
      throw new ManagementError(
        'invalid_state',
        `The skill upload did not complete (operation ${applied.operationId}). Inspect the Agent, then retry with a new idempotency key.`,
      );
    }
    return skillUploadResult(plan, agent.name, {
      status: 'updated',
      operationId: applied.operationId,
      activation: applied.activation,
      undoAvailable: outcome.undoAvailable === true,
    }, outcome.links, slack);
  }

  /**
   * One installed skill's text with passage edits applied, written as a
   * replacement of that skill alone: it stays on or off, and an imported one
   * keeps where it came from, as an upload that replaces it does. The replay
   * lookup comes before the edits are applied, so a retry whose passage the
   * first call already changed replays instead of failing to find it.
   */
  private async editSkillText(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    input: UploadSkillsInput & { agentId: string; edit: SkillTextEdit },
  ): Promise<UploadSkillsResult> {
    const { edit } = input;
    const operationId = skillEditOperationId(actor, input);
    const replay = await this.stores.management.getRequest(operationId);
    if (replay) return await this.replaySkillEdit(actor, agent, replay, edit.skill);
    input.checkRead?.(agent);
    const index = agent.skills.findIndex(({ name }) => name === edit.skill);
    const existing = agent.skills[index];
    if (!existing) {
      throw new ManagementError('invalid_request', `${agent.name} has no skill named ${edit.skill}, so nothing changed. Its skills are in get_agent.`);
    }
    const instructions = applyPassageEdits(existing.instructions, edit.edits, `${edit.skill} skill`);
    if (instructions.length > MAX_INSTRUCTIONS) {
      throw new ManagementError('invalid_request', `The ${edit.skill} skill would be ${instructions.length.toLocaleString('en-US')} characters, over the ${MAX_INSTRUCTIONS.toLocaleString('en-US')} limit, so nothing changed.`);
    }
    const receipt: UploadedSkillReceipt = { name: existing.name, path: existing.name, ...(existing.enabled ? {} : { disabled: true as const }) };
    if (instructions === existing.instructions) {
      return skillUploadResult(
        { skills: agent.skills, added: [], replaced: [], unchanged: [receipt], conflicts: [], issues: [] },
        agent.name,
        { status: 'unchanged', undoAvailable: false },
        await this.agentResultLinks(actor, agent.id),
        false,
      );
    }
    const plan: SkillUploadPlan = {
      skills: agent.skills.map((skill, at) => at === index ? replacedSkill(skill, instructions) : skill),
      added: [], replaced: [receipt], unchanged: [], conflicts: [], issues: [],
    };
    return await this.applySkillPlan(input, agent, operationId, plan, false);
  }

  /** A skill edit's receipt again, from the skills its stored change wrote. */
  private async replaySkillEdit(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    request: ManagementRequestRecord,
    skillName: string,
  ): Promise<UploadSkillsResult> {
    const operation = request.operations[0];
    const result = request.result;
    const outcome = result?.outcomes.find(({ itemId }) => itemId === 'skill-upload');
    const undo = await this.stores.management.getUndo(request.operationId);
    const after = operation?.kind === 'update_agent' ? operation.patch.skills : undefined;
    const edited = after?.find(({ name }) => name === skillName);
    if (request.status !== 'completed' || result?.status !== 'completed' || outcome?.disposition !== 'applied' || !after || !edited) {
      throw new ManagementError(
        'invalid_state',
        `The skill edit receipt is unavailable (operation ${request.operationId}). Inspect the Agent before retrying.`,
      );
    }
    const receipt: UploadedSkillReceipt = { name: edited.name, path: edited.name, ...(edited.enabled ? {} : { disabled: true as const }) };
    return skillUploadResult({ skills: after, added: [], replaced: [receipt], unchanged: [], conflicts: [], issues: [] }, agent.name, {
      status: 'updated',
      operationId: result.operationId,
      activation: result.activation,
      undoAvailable: outcome.undoAvailable === true && undo?.status === 'available',
    }, await this.agentResultLinks(actor, agent.id), false);
  }

  /**
   * Slack replaces an installed skill only when the person's own addressed
   * message asks for it. A host call judges that message and the skill names,
   * never file contents or thread history; any failure leaves the skills as
   * they are.
   */
  private async slackMessageAsksToReplace(
    actor: LiveManagementActor,
    origin: Extract<ManagementOrigin, { kind: 'slack' }>,
    targetAgentId: string,
    skillNames: string[],
  ): Promise<boolean> {
    const text = requestAddressedHere(actor);
    const { judgeSkillReplacement } = this.stores;
    if (!text || !judgeSkillReplacement || !origin.agentId || !origin.eventId) return false;
    const routed = await optionalAgent(this.stores.config, origin.agentId);
    const pinned = routed?.kind === 'user' ? routed.model : undefined;
    const workspaceDefault = pinned ? undefined : await this.stores.config.getWorkspaceModelDefault(origin.workspaceId);
    const model = pinned ?? workspaceDefault?.modelId;
    if (!model) return false;
    const { resolveModelRoute } = await import('../config/model-routing.ts');
    const modelRoute = await resolveModelRoute(model, this.stores.config, this.stores.env);
    if (modelRoute?.harness !== 'standard') return false;
    try {
      return await judgeSkillReplacement({
        modelRoute,
        text,
        skillNames,
        model,
        modelAttribution: workspaceDefault
          ? { source: 'workspace_default', providerId: providerPrefix(model), workspaceDefaultRevision: workspaceDefault.revision }
          : { source: 'pinned', providerId: providerPrefix(model) },
        turn: {
          workspaceId: origin.workspaceId,
          channelId: origin.channelId,
          eventId: origin.eventId,
          messageTs: origin.messageTs,
          conversationKind: origin.conversationKind,
          routedAgentId: origin.agentId,
          routedAgentName: routed?.name ?? origin.agentId,
          targetAgentId,
          requesterMembershipId: actor.membershipId,
        },
      });
    } catch {
      return false;
    }
  }

  private async recordUnchangedSkillUpload(
    actor: LiveManagementActor,
    idempotencyKey: string,
    operationId: string,
    agent: CustomAgentConfig,
  ): Promise<void> {
    const operation: ManagementOperation = {
      itemId: 'skill-upload',
      kind: 'update_agent',
      agentId: agent.id,
      expectedRevision: agent.revision,
      patch: { skills: agent.skills },
    };
    const reservation = await this.stores.management.reserveRequest({
      operationId,
      organizationId: actor.organizationId,
      actorUserId: actor.userId,
      actorMembershipId: actor.membershipId,
      originKey: managementActorOriginKey(actor),
      idempotencyKey: managementStorageIdempotencyKey(actor, idempotencyKey),
      digest: managementOperationDigest([operation]),
      operations: [operation],
      at: this.now(),
    });
    if (reservation.request.status !== 'reserved') return;
    await this.stores.management.completeRequest(operationId, {
      operationId,
      idempotencyKey,
      status: 'completed',
      outcomes: [{
        itemId: operation.itemId,
        operationKind: 'update_agent',
        disposition: 'skipped',
        ...unappliedReason('skill_upload_unchanged'),
      }],
      effectiveRevision: await this.effectiveRevision(),
      activation: 'next_turn',
    }, this.now());
  }

  /**
   * The receipt is not stored: replanning the same files against the skills
   * the undo record saved reproduces it, and must reproduce the stored write.
   */
  private async replaySkillUpload(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    request: ManagementRequestRecord,
    resolution: SkillUploadResolution,
    replaceOptions: boolean[],
    slack: boolean,
  ): Promise<UploadSkillsResult> {
    const operation = request.operations[0];
    const result = request.result;
    const outcome = result?.outcomes.find(({ itemId }) => itemId === 'skill-upload');
    if (result?.status === 'completed' && outcome?.disposition === 'skipped' &&
        operation?.kind === 'update_agent' && operation.patch.skills) {
      return skillUploadResult(
        planSkillUpload(operation.patch.skills, resolution, false),
        agent.name,
        { status: 'unchanged', undoAvailable: false },
        await this.agentResultLinks(actor, agent.id),
        slack,
      );
    }
    const undo = await this.stores.management.getUndo(request.operationId);
    const before = undo?.inverse.kind === 'update_agent' ? undo.inverse.patch.skills : undefined;
    const plan = before && operation?.kind === 'update_agent'
      ? replaceOptions.map((replace) => planSkillUpload(before, resolution, replace))
        .find((candidate) => canonicalJson(candidate.skills) === canonicalJson(operation.patch.skills))
      : undefined;
    if (request.status !== 'completed' || result?.status !== 'completed' ||
        outcome?.disposition !== 'applied' || !plan) {
      throw new ManagementError(
        'invalid_state',
        `The skill upload receipt is unavailable (operation ${request.operationId}). Inspect the Agent before retrying.`,
      );
    }
    return skillUploadResult(plan, agent.name, {
      status: 'updated',
      operationId: result.operationId,
      activation: result.activation,
      undoAvailable: outcome.undoAvailable === true && undo?.status === 'available',
    }, await this.agentResultLinks(actor, agent.id), slack);
  }

  async manageAgentSkill(
    request: ManageAgentSkillInput,
  ): Promise<ManageAgentSkillResult | ProposeWorkspaceChangesResult> {
    const actor = await this.requireLiveActor(request.context);
    const input = { ...request, idempotencyKey: turnIdempotencyKey(actor, request.idempotencyKey) };
    const agentId = input.agentId ??
      (actor.origin.kind === 'slack' ? actor.origin.agentId : undefined);
    if (!agentId || !isAgentId(agentId)) {
      throw new ManagementError('invalid_request', 'Choose a valid Agent for the skill change.');
    }
    this.assertActingAgentScope(actor, {
      scope: 'agent',
      agentId,
      requestedAction: 'update_agent',
      target: { kind: 'agent', id: agentId },
    });
    const agent = await this.requireEditableAgent(actor, agentId);
    if (startedWithoutPerson(actor)) {
      const change = skillActionChange(agent, input.action, input.skillName);
      if (change.kind !== 'change') {
        return this.persistUnchangedManagedAgentSkill(
          actor,
          input,
          agent,
          skillActionOperationId(actor, input, agentId),
          change.kind,
        );
      }
      return await this.proposeWorkspaceChanges({
        context: input.context,
        idempotencyKey: input.idempotencyKey,
        guideVersion: AGENT_AUTHORING_GUIDE_VERSION,
        authoringReason: 'agent_edit',
        operations: [change.operation],
      });
    }
    if (actor.origin.kind === 'slack' && !await this.requesterAuthorizedSkillChange(actor, {
      kind: input.action,
      name: input.skillName,
    }, agent)) {
      throw new ManagementError(
        'invalid_request',
        `The current requester message must explicitly ${input.action} the ${input.skillName} skill. No change was made.`,
      );
    }

    const operationId = skillActionOperationId(actor, input, agentId);
    const replay = await this.stores.management.getRequest(operationId);
    if (replay?.status === 'completed' || replay?.status === 'failed') {
      return await this.replayManagedAgentSkill(input.context, replay);
    }
    if (replay) {
      const operation = replay.operations[0];
      if (operation?.kind !== 'update_agent' || replay.operations.length !== 1) {
        throw new ManagementError(
          'invalid_state',
          `The skill change cannot resume (operation ${operationId}). Inspect the Agent before retrying.`,
        );
      }
      const unchangedReason = operation.itemId === `skill-${input.action}-missing`
        ? 'missing'
        : operation.itemId === `skill-${input.action}-already-set`
        ? 'already_set'
        : undefined;
      if (unchangedReason) {
        if (replay.status !== 'reserved') {
          throw new ManagementError(
            'invalid_state',
            `The unchanged skill receipt is invalid (operation ${operationId}). Inspect the Agent before retrying.`,
          );
        }
        return this.completeReservedUnchangedManagedAgentSkill(
          input,
          agent.name,
          replay,
          unchangedReason,
        );
      }
      return this.applyManagedAgentSkill(input, operationId, operation, {
        action: input.action,
        name: input.skillName,
        agentName: agent.name,
        outcome: 'updated',
      });
    }
    input.checkRead?.(agent);

    const change = skillActionChange(agent, input.action, input.skillName);
    if (change.kind !== 'change') {
      return this.persistUnchangedManagedAgentSkill(actor, input, agent, operationId, change.kind);
    }
    return this.applyManagedAgentSkill(input, operationId, change.operation, {
      action: input.action,
      name: input.skillName,
      agentName: agent.name,
      outcome: 'updated',
    });
  }

  private async applyManagedAgentSkill(
    input: ManageAgentSkillInput,
    operationId: string,
    operation: Extract<ManagementOperation, { kind: 'update_agent' }>,
    metadata: SkillActionReceiptMetadata,
  ): Promise<ManageAgentSkillResult> {
    const applied = requireManagementApplyResult(await this.applyWorkspaceChanges({
      context: input.context,
      idempotencyKey: input.idempotencyKey,
      operationId,
      operations: [operation],
      approvalBasis: 'explicit_requester_command',
      trustedReversibleOperationIds: [operation.itemId],
      acknowledgementOwner: 'caller',
      receiptMetadata: { skillAction: metadata },
    }));
    const outcome = applied.outcomes.find(({ itemId }) => itemId === operation.itemId);
    if (applied.status !== 'completed' || outcome?.disposition !== 'applied') {
      throw new ManagementError(
        'invalid_state',
        `The skill ${input.action} did not complete (operation ${applied.operationId}). Inspect the Agent, then retry with a new idempotency key.`,
      );
    }
    return managedSkillActionResult(
      applied.operationId,
      metadata,
      outcome.undoAvailable === true,
      outcome.links,
    );
  }

  private async replayManagedAgentSkill(
    context: ManagementActorContext,
    request: ManagementRequestRecord,
  ): Promise<ManageAgentSkillResult> {
    const result = request.result;
    const metadata = result?.receiptMetadata?.skillAction;
    const operation = request.operations[0];
    const outcome = result?.outcomes.find(({ itemId }) => itemId === operation?.itemId);
    if (request.status !== 'completed' || result?.status !== 'completed' ||
        operation?.kind !== 'update_agent' || !metadata) {
      throw new ManagementError(
        'invalid_state',
        `The skill change did not complete (operation ${request.operationId}). Inspect the Agent, then retry with a new idempotency key.`,
      );
    }
    if (metadata.outcome !== 'updated') {
      if (outcome?.disposition !== 'skipped') {
        throw new ManagementError(
          'invalid_state',
          `The skill change receipt is invalid (operation ${request.operationId}). Inspect the Agent before retrying.`,
        );
      }
      return unchangedSkillActionResult(
        metadata.action,
        metadata.name,
        metadata.agentName,
        metadata.outcome,
      );
    }
    if (outcome?.disposition !== 'applied') {
      throw new ManagementError(
        'invalid_state',
        `The skill ${metadata.action} did not complete (operation ${request.operationId}). Inspect the Agent, then retry with a new idempotency key.`,
      );
    }
    const undo = await this.stores.management.getUndo(request.operationId);
    return managedSkillActionResult(
      result.operationId,
      metadata,
      outcome.undoAvailable === true && undo?.status === 'available',
      await this.agentResultLinks(context, operation.agentId),
    );
  }

  private async persistUnchangedManagedAgentSkill(
    actor: LiveManagementActor,
    input: ManageAgentSkillInput,
    agent: CustomAgentConfig,
    operationId: string,
    reason: 'missing' | 'already_set',
  ): Promise<ManageAgentSkillResult> {
    const itemId = `skill-${input.action}-${reason.replace('_', '-')}`;
    const operation: ManagementOperation = {
      itemId,
      kind: 'update_agent',
      agentId: agent.id,
      expectedRevision: agent.revision,
      patch: { skills: agent.skills },
    };
    const at = this.now();
    const reservation = await this.stores.management.reserveRequest({
      operationId,
      organizationId: actor.organizationId,
      actorUserId: actor.userId,
      actorMembershipId: actor.membershipId,
      originKey: managementActorOriginKey(actor),
      idempotencyKey: managementStorageIdempotencyKey(actor, input.idempotencyKey),
      digest: managementOperationDigest([operation]),
      operations: [operation],
      at,
    });
    if (reservation.request.status === 'completed') {
      return await this.replayManagedAgentSkill(input.context, reservation.request);
    }
    if (reservation.request.status !== 'reserved') {
      throw new ManagementError(
        'operation_in_progress',
        `The prior skill change has not completed (operation ${operationId}).`,
      );
    }
    return this.completeReservedUnchangedManagedAgentSkill(
      input,
      agent.name,
      reservation.request,
      reason,
    );
  }

  private async completeReservedUnchangedManagedAgentSkill(
    input: ManageAgentSkillInput,
    agentName: string,
    request: ManagementRequestRecord,
    reason: 'missing' | 'already_set',
  ): Promise<ManageAgentSkillResult> {
    const operation = request.operations[0];
    if (request.status !== 'reserved' || operation?.kind !== 'update_agent' ||
        request.operations.length !== 1) {
      throw new ManagementError(
        'invalid_state',
        `The unchanged skill receipt is invalid (operation ${request.operationId}). Inspect the Agent before retrying.`,
      );
    }
    const result: ManagementApplyResult = {
      operationId: request.operationId,
      idempotencyKey: input.idempotencyKey,
      status: 'completed',
      outcomes: [{
        itemId: operation.itemId,
        operationKind: 'update_agent',
        disposition: 'skipped',
        ...unappliedReason(reason === 'missing' ? 'skill_missing' : 'skill_already_set'),
      }],
      effectiveRevision: await this.effectiveRevision(),
      activation: 'next_turn',
      receiptMetadata: {
        skillAction: {
          action: input.action,
          name: input.skillName,
          agentName,
          outcome: reason,
        },
      },
    };
    return await this.replayManagedAgentSkill(
      input.context,
      await this.stores.management.completeRequest(request.operationId, result, this.now()),
    );
  }

  private async replaySkillImport(
    actor: LiveManagementActor,
    request: ManagementRequestRecord,
  ): Promise<ImportSkillResult> {
    const result = request.result;
    const operation = request.operations[0];
    const outcome = result?.outcomes.find(({ itemId }) => itemId === 'skill-import');
    if (request.status !== 'completed' || result?.status !== 'completed' ||
        outcome?.disposition !== 'applied' || operation?.kind !== 'update_agent' ||
        !operation.patch.skills) {
      throw new ManagementError(
        'invalid_state',
        `The bounded skill import did not complete (operation ${request.operationId}). Inspect the Agent, then retry with a new idempotency key.`,
      );
    }
    const undo = await this.stores.management.getUndo(request.operationId);
    const beforeSkills = undo?.inverse.kind === 'update_agent' && undo.inverse.patch.skills
      ? undo.inverse.patch.skills
      : undefined;
    const changedSkill = beforeSkills
      ? singleChangedSkill(beforeSkills, operation.patch.skills)
      : undefined;
    if (!beforeSkills || !changedSkill) {
      throw new ManagementError(
        'invalid_state',
        `The skill import receipt is unavailable (operation ${request.operationId}). Inspect the Agent before retrying.`,
      );
    }
    const agent = await this.requireEditableAgent(actor, operation.agentId);
    const replacedExisting = beforeSkills.some(({ name }) => name === changedSkill.name);
    const metadata = result.receiptMetadata?.skillImport;
    if (!metadata || metadata.name !== changedSkill.name ||
        metadata.replacedExisting !== replacedExisting) {
      throw new ManagementError(
        'invalid_state',
        `The skill import receipt is unavailable (operation ${request.operationId}). Inspect the Agent before retrying.`,
      );
    }
    const undoAvailable = outcome.undoAvailable === true && undo?.status === 'available';
    const links = await this.agentResultLinks(actor, agent.id);
    return {
      status: 'installed',
      operationId: result.operationId,
      activation: result.activation,
      undoAvailable,
      presentation: skillImportReceiptPresentation(metadata, agent.name, undoAvailable, changedSkill.enabled),
      ...(links ? { links } : {}),
      import: metadata,
    };
  }

  private async resolveSkillImportCandidate(
    input: ImportSkillInput,
    continuationTool: 'propose_skill_import' | 'import_skill',
  ): Promise<
    | Extract<ProposeSkillImportResult, { status: 'selection_required' }>
    | {
        agent: CustomAgentConfig;
        agentId: string;
        skill: SkillResolution['skills'][number];
        importedSkill: SkillConfig;
        skills: SkillConfig[];
        existingIndex: number;
      }
  > {
    const actor = await this.requireLiveActor(input.context);
    if (input.guideVersion !== AGENT_AUTHORING_GUIDE_VERSION) {
      throw new ManagementError(
        'invalid_request',
        `Read ${AGENT_AUTHORING_GUIDE_URI} and use guide version ${AGENT_AUTHORING_GUIDE_VERSION}.`,
      );
    }
    const agentId = input.agentId ??
      (actor.origin.kind === 'slack' ? actor.origin.agentId : undefined);
    if (!agentId || !isAgentId(agentId)) {
      throw new ManagementError('invalid_request', 'Choose a valid Agent for the skill import.');
    }
    this.assertActingAgentScope(actor, {
      scope: 'agent',
      agentId,
      requestedAction: 'update_agent',
      target: { kind: 'agent', id: agentId },
    });
    const agent = await this.requireEditableAgent(actor, agentId);
    input.checkRead?.(agent);

    const parsedSource = parseSkillSource(input.source);
    if (parsedSource?.skillFilter && input.skillName && parsedSource.skillFilter !== input.skillName) {
      throw new ManagementError('invalid_request', 'The skill name conflicts with the selector in the supplied source. No change was made.');
    }
    const parsed = parsedSource && input.skillName ? { ...parsedSource, skillFilter: input.skillName } : parsedSource;
    if (!parsed) {
      throw new ManagementError(
        'invalid_request',
        'Use a public GitHub repository, SKILL.md or directory URL, raw GitHub URL, skills.sh link, or owner/repo reference.',
      );
    }
    if (!isValidRepositoryFullName(`${parsed.owner}/${parsed.repo}`)) {
      throw new ManagementError('invalid_request', 'Use a valid GitHub owner/repository source.');
    }
    let resolution: SkillResolution;
    try {
      resolution = this.stores.resolveSkillImport
        ? await this.stores.resolveSkillImport(parsed)
        : await resolveSkillSource(parsed, fetch);
    } catch (error) {
      if (!(error instanceof SkillImportError)) throw error;
      const message = error.code === 'access_candidate' || error.code === 'repository_inaccessible'
        ? 'Slack skill import currently supports public GitHub repositories. Use Admin for a private repository connected through the GitHub App.'
        : error.message;
      throw new ManagementError(error.code === 'incomplete_search' ? 'incomplete_search' : 'invalid_request', message);
    }

    const matchingSkills = input.skillName
      ? resolution.skills.filter(({ name }) => name === input.skillName)
      : resolution.skills;
    if (matchingSkills.length === 0) {
      const cappedDetail = resolution.capped
        ? ' The repository scan was capped; use a direct GitHub skill-directory URL.'
        : '';
      throw new ManagementError(
        'invalid_request',
        `No importable SKILL.md matched that source or skill name.${cappedDetail}`,
      );
    }
    const immutableResolution = /^[0-9a-f]{40,64}$/i.test(resolution.ref);
    if (matchingSkills.length > 1) {
      return {
        status: 'selection_required',
        source: {
          owner: resolution.owner,
          repo: resolution.repo,
          ref: resolution.ref,
        },
        candidates: matchingSkills.map(({
          name, description, path, sourceUrl, hasScripts,
        }) => ({ name, description, path, sourceUrl, hasScripts })),
        instruction: `Ask the requester to choose one candidate, then call ${continuationTool} again with that candidate’s sourceUrl as source. Do not create a proposal yet.`,
      };
    }

    const skill = matchingSkills[0]!;
    if (skill.inspection?.complete === false || skill.inspection?.unknownPaths.length) {
      throw new ManagementError('invalid_request', `Skill ${skill.name} contains unsupported or incompletely inspected files: ${describeSkillPaths(skill.inspection.unknownPaths)}. No change was made.`);
    }
    if (skill.hasScripts) {
      throw new ManagementError(
        'invalid_request',
        `Skill ${skill.name} includes executable scripts${skill.inspection ? ` (${describeSkillPaths(skill.inspection.scriptPaths)})` : ''}, which Chickpea Agent skills do not package. No change was made.`,
      );
    }
    if (!immutableResolution) {
      throw new ManagementError('invalid_state', 'The skill source was not resolved to an immutable commit. No change was made.');
    }
    const existingIndex = agent.skills.findIndex(({ name }) => name === skill.name);
    const importedSkill: SkillConfig = {
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
      enabled: agent.skills[existingIndex]?.enabled ?? true,
      importSource: skillImportSource(`${resolution.owner}/${resolution.repo}`, resolution.ref, skill.path, skill)!,
    };
    const skills = existingIndex >= 0
      ? agent.skills.map((existing, index) => index === existingIndex ? importedSkill : existing)
      : [...agent.skills, importedSkill];
    return {
      agent,
      agentId,
      skill,
      importedSkill,
      skills,
      existingIndex,
    };
  }

  /**
   * Direct, secret-free handoff for one workspace model provider key: the
   * same 24-hour setup record `request_setup` issues, without a proposal
   * round trip. Gating matches Admin Settings → Model providers (Owner or
   * Admin). The key is typed on the handoff page and never enters this
   * service through a tool argument or result.
   */
  async prepareProviderSetup(
    context: ApplyWorkspaceChangesInput['context'],
    input: PrepareProviderSetupInput,
  ): Promise<PrepareProviderSetupResult> {
    const actor = await this.requireLiveActor(context, { cleanupRetention: false });
    const providerId = input.providerId;
    if (!PROVIDER_KEY_IDS.includes(providerId)) {
      throw new ManagementError(
        'invalid_request',
        `Unknown model provider. Choose one of: ${PROVIDER_KEY_IDS.join(', ')}.`,
      );
    }
    this.assertActingAgentScope(actor, {
      scope: 'authority',
      requestedAction: 'prepare_provider_setup',
      target: { kind: 'provider', id: providerId },
    });
    const links = adminSettingsLinks(await this.optionalSetupBaseUrl(), 'providers');
    const name = PROVIDER_DISPLAY_NAMES[providerId];
    if (actor.role !== 'owner' && actor.role !== 'admin') {
      throw new ManagementError(
        'forbidden',
        `Only a workspace Owner or Admin can add or replace the ${name} key. Ask one to open Model providers in Admin Settings.`,
        undefined,
        links,
      );
    }
    const setup = await this.resolveSetupTarget(actor, { kind: 'provider_credential', providerId });
    if (setup.target.replacement && !input.replaceExisting) {
      throw new ManagementError(
        'invalid_request',
        `A ${name} key is already stored for this workspace. Pass replaceExisting true to issue a link that replaces it.`,
        undefined,
        links,
      );
    }
    const issued = await this.issueSetupRecord(actor, setup);
    return {
      provider: { id: providerId, name },
      replacement: setup.target.replacement,
      handoffUrl: issued.url,
      setupOperationId: issued.record.setupOperationId,
      expiresAt: issued.record.expiresAt,
      ...(links ? { links } : {}),
    };
  }

  async prepareConnectorSetup(
    context: ApplyWorkspaceChangesInput['context'],
    input: PrepareConnectorSetupInput,
  ): Promise<PrepareConnectorSetupResult> {
    const actor = await this.requireLiveActor(context, { cleanupRetention: false });
    if (!isAgentId(input.agentId)) {
      throw new ManagementError('invalid_request', 'Choose a valid Agent before preparing connector setup.');
    }
    this.assertActingAgentScope(actor, {
      scope: 'agent',
      agentId: input.agentId,
      requestedAction: 'prepare_connector_setup',
      target: { kind: 'agent', id: input.agentId },
    });
    const agent = await this.requireEditableAgent(actor, input.agentId);
    // The config store refuses a system Agent's connection binding, but only
    // after the person has signed in to the provider. Refuse before the link.
    if (agent.kind === 'system') {
      throw new ManagementError(
        'invalid_request',
        `The ${agent.name} system Agent cannot hold connections. Choose the user Agent that will use this service, or create one first, then prepare its connector setup.`,
      );
    }
    const connector = resolveConnectorCatalogPreset(input.connector);
    if (!connector) {
      throw new ManagementError(
        'invalid_request',
        `Unknown connector. Choose one of: ${CONNECTION_CATALOG_PRESETS.map(({ name }) => name).join(', ')}.`,
      );
    }
    const baseUrl = await this.resolveSetupBaseUrl();
    // Connections live in the Slack workspace. Without one, every link would
    // fail only once the person opened it, so refuse before issuing any.
    const workspaceIds = connectionWorkspaceIds(actor, await this.stores.identity.getOrganization());
    if (workspaceIds.length === 0) {
      throw new ManagementError(
        'setup_unavailable',
        'Connect Slack before adding Agent connections. An Owner can connect it in Chickpea Admin.',
        undefined,
        { admin: new URL(ADMIN_PATH, baseUrl).href },
      );
    }
    const reconnecting = await this.connectionToReconnect(actor, agent, connector, input.ownerKind, workspaceIds);
    if (reconnecting) {
      return this.prepareConnectorReconnect(actor, agent, connector, reconnecting, baseUrl);
    }
    // Slack and MCP callers alike get the one-connection setup page. A
    // connector that page cannot serve gets Admin's page instead.
    if ('managedToolkit' in connector) {
      const scopes = await this.managedConnectionCeiling(connector, baseUrl);
      const issued = await this.issueSetupRecord(actor, {
        action: 'managed_connection',
        target: {
          kind: 'managed_connection',
          provider: connector.managedToolkit,
          targetId: `agent:${agent.id}:managed:${connector.managedToolkit}:${input.ownerKind}`,
          targetLabel: connector.name,
          expectedRevision: agent.revision,
          agentId: agent.id,
          agentName: agent.name,
          replacement: false,
          ownerKind: input.ownerKind,
          accessLane: 'read',
          presetId: connector.id,
        },
        scopes,
      });
      return {
        agent: { id: agent.id, name: agent.name },
        connector: { id: connector.id, name: connector.name },
        ownerKind: input.ownerKind,
        handoffUrl: issued.url,
        setupOperationId: issued.record.setupOperationId,
        ...setupWakeInstruction(issued.record),
      };
    }
    if (await this.agentCreationConnectorEligible(connector, baseUrl)) {
      const issued = await this.issueSetupRecord(actor, {
        action: 'catalog_connection',
        target: this.catalogConnectionSetupTarget(agent, connector, input.ownerKind),
        scopes: catalogConnectionScopes(connector),
      });
      return {
        agent: { id: agent.id, name: agent.name },
        connector: { id: connector.id, name: connector.name },
        ownerKind: input.ownerKind,
        handoffUrl: issued.url,
        setupOperationId: issued.record.setupOperationId,
        ...setupWakeInstruction(issued.record),
      };
    }
    const url = new URL([
      '/admin/agents',
      encodeURIComponent(agent.id),
      'connections/new',
      encodeURIComponent(connector.id),
      input.ownerKind,
    ].join('/'), baseUrl);
    return {
      agent: { id: agent.id, name: agent.name },
      connector: { id: connector.id, name: connector.name },
      ownerKind: input.ownerKind,
      handoffUrl: url.href,
    };
  }

  async finalizeSlackAgentCreationWelcome(
    input: FinalizeSlackAgentCreationWelcomeInput,
  ): Promise<FinalizeSlackAgentCreationWelcomeResult> {
    const actor = await this.requireLiveActor(input.context, { cleanupRetention: false });
    if (actor.origin.kind !== 'slack') {
      throw new ManagementError('invalid_request', 'Agent welcomes require a Slack origin.');
    }
    const request = await this.stores.management.getRequest(input.operationId);
    if (!request || request.organizationId !== actor.organizationId ||
        request.actorUserId !== actor.userId ||
        request.actorMembershipId !== actor.membershipId ||
        request.originKey !== managementActorOriginKey(actor) ||
        request.status !== 'completed' || !request.result) {
      throw new ManagementError('operation_not_found', 'The creation operation was not found.');
    }
    const existing = await this.stores.management.getOutboxForOperation(input.operationId);
    if (existing) {
      if (!('kind' in existing.receipt) || existing.receipt.kind !== 'agent_created_welcome') {
        throw new ManagementError('invalid_state', 'The creation operation has another receipt.');
      }
      if (existing.receipt.turnJobId !== input.turnJobId) {
        throw new ManagementError('invalid_state', 'The Agent welcome belongs to another Slack turn.');
      }
      return { outbox: existing, created: false };
    }
    const creation = request.result.outcomes.find((outcome) =>
      outcome.itemId === input.creationItemId &&
      outcome.operationKind === 'create_agent' &&
      outcome.disposition === 'applied' &&
      outcome.changed?.some(({ kind, id }) => kind === 'agent' && id === input.agentId)
    );
    if (!creation) {
      throw new ManagementError('invalid_state', 'The creation operation did not create this Agent.');
    }
    let agent = await this.requireEditableAgent(actor, input.agentId);
    const deferredHandoffProposal = input.pendingProposalId
      ? await this.stores.management.getChangeSetProposal(input.pendingProposalId)
      : undefined;
    // Creation normally publishes the avatar. Retrying here bumps the Agent
    // revision, so skip it while a same-turn proposal targets that revision.
    if (deferredHandoffProposal?.targetRevisions[`agent:${agent.id}`] === undefined) {
      agent = await this.publishGeneratedAvatarForSlackOrigin(actor, agent);
    }
    const sourceChannelMissing = actor.origin.conversationKind === 'channel' &&
      !request.result.outcomes.some((outcome) =>
        outcome.operationKind === 'grant_agent_channel' &&
        outcome.disposition === 'applied'
      );

    const baseUrl = await this.resolveSetupBaseUrl().catch(() => undefined);
    const { connections } = await this.agentWithConnections(actor, agent);
    const attachedPresetIds = new Set([
      ...connections.mcpServers.flatMap(({ presetId }) => presetId ? [presetId] : []),
      ...connections.apiConnections.flatMap(({ presetId }) => presetId ? [presetId] : []),
    ]);
    const connectorPlan = await selectAgentCreationConnectors({
      requestText: actor.origin.requestText ?? '',
      explicitMentions: input.connectorMentions,
      agentCorpus: [agent.name, agent.description ?? '', agent.instructions].join(' '),
      attachedPresetIds,
      isEligible: (preset) => this.agentCreationConnectorEligible(preset, baseUrl),
    });
    const setups: Array<{ record: ManagementSetupRecord }> = [];
    const connectorActions: NonNullable<ManagementAgentCreatedWelcome['connectorActions']> = [];
    const connectorNotices = [...connectorPlan.notices];
    for (const candidate of connectorPlan.candidates) {
      const preset = CONNECTION_CATALOG_PRESETS.find(({ id }) => id === candidate.presetId);
      if (!preset || !baseUrl) continue;
      try {
        const prepared = this.freezeAgentCreationConnectorSetup(
          actor,
          agent,
          input.operationId,
          preset,
          baseUrl,
        );
        setups.push({ record: prepared.record });
        connectorActions.push({
          presetId: preset.id,
          label: preset.name,
          setupOperationId: prepared.record.setupOperationId,
          setupUrl: prepared.url,
        });
      } catch {
        connectorNotices.push({
          kind: 'unavailable',
          label: preset.name,
          text: `${preset.name} isn’t available to connect right now.`,
        });
      }
    }
    const at = this.now();
    const deferredHandoffProposalId = deferredHandoffProposal?.status === 'pending' &&
        deferredHandoffProposal.organizationId === actor.organizationId &&
        deferredHandoffProposal.actorUserId === actor.userId &&
        deferredHandoffProposal.actorMembershipId === actor.membershipId &&
        deferredHandoffProposal.originKey === managementActorOriginKey(actor) &&
        deferredHandoffProposal.approvalScopeKey === managementApprovalScopeKey(actor) &&
        deferredHandoffProposal.operations.some((operation) =>
          'agentId' in operation && operation.agentId === input.agentId
        )
      ? deferredHandoffProposal.proposalId
      : undefined;
    const receipt: ManagementAgentCreatedWelcome = await this.withOwnersAsked(actor, agent, {
      ...this.agentCreatedWelcome({
        actor,
        operationId: input.operationId,
        agent,
        creation,
        baseUrl,
        surface: actor.origin.conversationKind === 'channel' ? 'channel' : 'direct',
        sourceChannelMissing,
      }),
      ...(input.presentationRunId ? { presentationRunId: input.presentationRunId } : {}),
      turnJobId: input.turnJobId,
      connectorActions,
      connectorNotices,
      followOnNotices: input.followOnNotices,
      ...(deferredHandoffProposalId ? { deferredHandoffProposalId } : {}),
    });
    const outbox: ManagementReceiptOutboxRecord = {
      outboxId: `agent_welcome_${input.operationId}`,
      operationId: input.operationId,
      destination: {
        kind: 'thread',
        workspaceId: actor.origin.workspaceId,
        channelId: actor.origin.channelId,
        threadTs: actor.origin.threadTs,
      },
      receipt,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: at,
      createdAt: at,
      updatedAt: at,
    };
    const claimed = await this.stores.management.claimAgentCreationWelcome({
      operationId: input.operationId,
      setups,
      outbox,
    });
    emitManagementMetric('agent_creation.welcome_claim', {
      surface: 'slack',
      outcome: claimed.created ? 'created' : 'replayed',
      connectorActionCount: connectorActions.length,
      connectorNoticeCount: connectorNotices.length,
      publicationStatus: receipt.publication?.status ?? 'partial',
    });
    return claimed;
  }

  private agentCreatedWelcome(input: {
    actor: LiveManagementActor;
    operationId: string;
    agent: CustomAgentConfig;
    creation: ManagementItemOutcome;
    baseUrl: string | undefined;
    surface: ManagementAgentCreatedWelcome['surface'];
    sourceChannelMissing?: boolean;
    firstAsk?: string | undefined;
  }): ManagementAgentCreatedWelcome {
    const { agent, creation, baseUrl } = input;
    // Waiting for its own Slack app is where this Agent should be, not a handle Slack failed to make.
    const waiting = agent.slackPresence?.errorCode === AWAITING_OWN_APP;
    const incomplete: Array<'slack_presence' | 'source_channel'> = [];
    if (!waiting && (creation.warning || agent.slackPresence?.health !== 'healthy' ||
        !agent.slackPresence.userGroupId)) {
      incomplete.push('slack_presence');
    }
    if (input.sourceChannelMissing) incomplete.push('source_channel');
    const handle = waiting ? undefined : agent.slackPresence?.normalizedHandle ?? agent.slackPresence?.requestedHandle;
    const avatarUrl = baseUrl
      ? agentAvatarUrlForPresentation(agent, baseUrl, this.stores.avatarInstallationId)
      : undefined;
    const viewAgentUrl = creation.handoffUrl ?? (baseUrl
      ? new URL(`/admin/agents/${encodeURIComponent(agent.id)}`, baseUrl).href
      : undefined);
    return {
      kind: 'agent_created_welcome',
      creationOperationId: input.operationId,
      agentId: agent.id,
      agentName: agent.name,
      ...(handle ? { agentHandle: handle } : {}),
      ...(creation.handleChange ? { takenHandle: creation.handleChange.requested } : {}),
      ...(agent.description ? { agentDescription: agent.description } : {}),
      requesterMembershipId: input.actor.membershipId,
      surface: input.surface,
      persona: {
        name: agent.name,
        ...(avatarUrl ? { avatarUrl } : {}),
      },
      publication: {
        status: incomplete.length === 0 ? 'complete' : 'partial',
        incomplete,
      },
      ...(viewAgentUrl ? { viewAgentUrl } : {}),
      ...(input.firstAsk ? { firstAsk: input.firstAsk } : {}),
      ...(waiting ? { notInSlackYet: input.actor.role === 'owner' ? 'creator_adds' as const : 'owners_asked' as const } : {}),
    };
  }

  /**
   * The welcome for a new Agent whose Owners are to be asked: they are asked
   * first, so the welcome says so only when at least one was.
   */
  private async withOwnersAsked(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    receipt: ManagementAgentCreatedWelcome,
  ): Promise<ManagementAgentCreatedWelcome> {
    if (receipt.notInSlackYet !== 'owners_asked') return receipt;
    return await this.askOwnersToAdd(actor, agent) > 0 ? receipt : { ...receipt, notInSlackYet: 'owner_needed' };
  }

  /**
   * A new Agent waiting for an Owner to add it to Slack, made by someone who
   * is not one: each active Owner gets a DM naming the creator, with the Add
   * button. One per Owner per Agent, however often the creation replays.
   * Answers how many Owners were asked: none when there is no one to ask or
   * asking failed.
   */
  private async askOwnersToAdd(actor: LiveManagementActor, agent: CustomAgentConfig): Promise<number> {
    try {
      const workspaceId = actor.origin.kind === 'slack'
        ? actor.origin.workspaceId
        : (await this.stores.identity.getUser(actor.userId))?.slackTeamId;
      if (!workspaceId) return 0;
      const [owners, bindings] = await Promise.all([
        activeOwnerSlackUserIds(this.stores.identity, workspaceId),
        this.stores.identity.listExternalIdentities(),
      ]);
      const creator = bindings.find((binding) => binding.membershipId === actor.membershipId && binding.slackTeamId === workspaceId);
      const at = this.now();
      for (const owner of owners) {
        const outboxId = `agent_app_add:${agent.id}:${owner}`;
        await this.stores.management.putOutbox({
          outboxId,
          operationId: outboxId,
          destination: { kind: 'slack_dm', workspaceId, slackUserId: owner },
          receipt: {
            kind: 'agent_app_add_request', agentId: agent.id, agentName: agent.name,
            ...(creator ? { creatorSlackUserId: creator.slackUserId } : {}),
          },
          status: 'pending',
          attempts: 0,
          nextAttemptAt: at,
          createdAt: at,
          updatedAt: at,
        });
      }
      return owners.length;
    } catch (error) {
      // The Agent and its creator's welcome stand; the Owners still see it in Admin.
      console.warn('[chickpea:management] Owners were not asked to add a new Agent to Slack', JSON.stringify({
        agentId: agent.id,
        error: error instanceof Error ? error.name : 'unknown',
      }));
      return 0;
    }
  }

  /**
   * An Agent created over MCP has no Slack thread to introduce itself in, so
   * it says hello in its creator's direct message with Chickpea. Each
   * creation claims one welcome, and a replayed call finds the same rows.
   */
  private async claimMcpAgentWelcomes(
    actor: LiveManagementActor,
    request: Pick<ManagementRequestRecord, 'operationId' | 'operations'>,
    result: Pick<ManagementApplyResult, 'outcomes'>,
  ): Promise<void> {
    if (actor.origin.kind !== 'mcp') return;
    const creations = result.outcomes.flatMap((outcome) => {
      const agentId = outcome.operationKind === 'create_agent' && outcome.disposition === 'applied'
        ? outcome.changed?.find(({ kind }) => kind === 'agent')?.id
        : undefined;
      return agentId ? [{ outcome, agentId }] : [];
    });
    if (creations.length === 0) return;
    const baseUrl = await this.optionalSetupBaseUrl();
    for (const { outcome, agentId } of creations) {
      // One creation keys its welcome on the call, as a Slack creation does.
      const claimId = creations.length === 1
        ? request.operationId
        : `${request.operationId}:${outcome.itemId}`;
      try {
        if (await this.stores.management.getOutboxForOperation(claimId)) {
          emitManagementMetric('agent_creation.welcome_claim', { surface: 'mcp', outcome: 'replayed' });
          continue;
        }
        const operation = request.operations.find(({ itemId }) => itemId === outcome.itemId);
        const agent = await this.stores.config.getAgent(agentId);
        const receipt = await this.withOwnersAsked(actor, agent, this.agentCreatedWelcome({
          actor,
          operationId: request.operationId,
          agent,
          creation: outcome,
          baseUrl,
          surface: 'direct',
          firstAsk: operation?.kind === 'create_agent' ? operation.firstAsk : undefined,
        }));
        const at = this.now();
        const claimed = await this.stores.management.claimAgentCreationWelcome({
          operationId: claimId,
          setups: [],
          outbox: {
            outboxId: `agent_welcome_${claimId}`,
            operationId: claimId,
            destination: {
              kind: 'initiator_dm',
              organizationId: actor.organizationId,
              userId: actor.userId,
            },
            receipt,
            status: 'pending',
            attempts: 0,
            nextAttemptAt: at,
            createdAt: at,
            updatedAt: at,
          },
        });
        emitManagementMetric('agent_creation.welcome_claim', {
          surface: 'mcp',
          outcome: claimed.created ? 'created' : 'replayed',
          publicationStatus: receipt.publication?.status ?? 'partial',
        });
      } catch (error) {
        // The Agent is created; a lost welcome is never worth failing that.
        console.warn('[chickpea:management] Agent welcome claim failed', JSON.stringify({
          error: error instanceof Error ? error.name : 'unknown',
        }));
      }
    }
  }

  /**
   * The complete capability ceiling a managed connection link freezes (the
   * browser uses the full set when configured, otherwise only the available
   * read tools), once the deployment offers the connector.
   */
  private async managedConnectionCeiling(
    connector: Extract<ConnectorCatalogPreset, { managedToolkit: string }>,
    baseUrl: string,
  ): Promise<string[]> {
    const scopes = MANAGED_CONNECTOR_CATALOG.capabilities(connector.managedToolkit, 'write')
      .map(({ id }) => id);
    if (scopes.length === 0) {
      throw new ManagementError(
        'invalid_request',
        `${connector.name} is not available for managed connection setup.`,
      );
    }
    if (this.stores.managedConnectorAvailable &&
        !(await this.stores.managedConnectorAvailable({
          toolkit: connector.managedToolkit,
          accessLane: 'read',
        }))) {
      throw new ManagementError(
        'setup_unavailable',
        `${connector.name} sign-in is not configured for this Chickpea deployment yet. A workspace Owner or Admin can set it up in Connectors in Admin Settings.`,
        undefined,
        adminSettingsLinks(baseUrl, 'connectors'),
      );
    }
    return scopes;
  }

  private async connectionToReconnect(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    connector: ConnectorCatalogPreset,
    ownerKind: ConnectionAccountOwnerKind,
    workspaceIds: string[],
  ): Promise<ConnectionAccount | undefined> {
    const [accounts, bindings] = await Promise.all([
      Promise.all(workspaceIds.map((workspaceId) =>
        this.stores.config.listConnectionAccounts(workspaceId))).then((groups) => groups.flat()),
      this.stores.config.listAgentConnectionBindings(agent.id),
    ]);
    const bound = new Set(bindings.filter(({ enabled }) => enabled).map(({ connectionAccountId }) => connectionAccountId));
    const account = 'managedToolkit' in connector
      ? managedOwnerLaneAccount(accounts, bound, {
          ownerKind,
          membershipId: actor.membershipId,
          toolkit: connector.managedToolkit,
        })
      // A sign-in left unfinished is finished in place, as a managed one is, not added again beside it.
      // Only a catalog connection counts as unfinished: a custom one waiting for its key may share the ID.
      : accounts.find(({ id, lifecycle, ownerKind: owner, ownerMembershipId, providerId, policy }) =>
          bound.has(id) && owner === ownerKind &&
          (owner === 'team' || ownerMembershipId === actor.membershipId) && policy.kind !== 'managed' &&
          (lifecycle === 'needs_attention' && (providerId === connector.id || policy.presetId === connector.id) ||
            lifecycle === 'pending' && policy.presetId === connector.id));
    if (account && !canManageOwnedResource(managementActorPrincipal(actor), account)) {
      throw new ManagementError('forbidden', TEAM_CONNECTION_ADMIN_ONLY);
    }
    return account;
  }

  private async prepareConnectorReconnect(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    connector: ConnectorCatalogPreset,
    account: ConnectionAccount,
    baseUrl: string,
  ): Promise<PrepareConnectorSetupResult> {
    const result = {
      agent: { id: agent.id, name: agent.name },
      connector: { id: connector.id, name: connector.name },
      ownerKind: account.ownerKind,
      reconnect: { connectionId: account.id, label: account.label },
    };
    const linked = 'managedToolkit' in connector ||
      await this.agentCreationConnectorEligible(connector, baseUrl);
    if (!linked) {
      return { ...result, handoffUrl: new URL(`/admin/agents/${encodeURIComponent(agent.id)}`, baseUrl).href };
    }
    const issued = 'managedToolkit' in connector
      ? await this.issueSetupRecord(actor, {
          action: 'managed_connection',
          target: {
            kind: 'managed_connection',
            provider: connector.managedToolkit,
            targetId: `agent:${agent.id}:managed:${connector.managedToolkit}:${account.ownerKind}`,
            targetLabel: connector.name,
            expectedRevision: agent.revision,
            agentId: agent.id,
            agentName: agent.name,
            connectionId: account.id,
            replacement: true,
            ownerKind: account.ownerKind,
            accessLane: 'read',
            presetId: connector.id,
          },
          // As a new connection does, refuse before issuing when the connector is unavailable.
          scopes: await this.managedConnectionCeiling(connector, baseUrl),
        })
      : await this.issueSetupRecord(actor, {
          action: 'catalog_connection',
          target: {
            ...this.catalogConnectionSetupTarget(agent, connector, account.ownerKind),
            connectionId: account.id,
            replacement: true,
          },
          scopes: catalogConnectionScopes(connector),
        });
    return {
      ...result,
      handoffUrl: issued.url,
      setupOperationId: issued.record.setupOperationId,
      ...setupWakeInstruction(issued.record),
    };
  }

  private async agentCreationConnectorEligible(
    preset: ConnectorCatalogPreset,
    baseUrl: string | undefined,
  ): Promise<boolean> {
    if (!baseUrl) return false;
    if (!('managedToolkit' in preset)) {
      if (['sentry', 'supabase'].includes(preset.id)) return false;
      return 'url' in preset || 'api' in preset && !preset.api.oauth;
    }
    if (MANAGED_CONNECTOR_CATALOG.capabilities(preset.managedToolkit, 'write').length === 0) {
      return false;
    }
    if (!this.stores.managedConnectorAvailable) return true;
    try {
      return await this.stores.managedConnectorAvailable({
        toolkit: preset.managedToolkit,
        accessLane: 'read',
      });
    } catch {
      return false;
    }
  }

  private freezeAgentCreationConnectorSetup(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    operationId: string,
    preset: ConnectorCatalogPreset,
    baseUrl: string,
  ): { record: ManagementSetupRecord; url: string } {
    const rawCapability = this.randomCapability();
    if (!/^[A-Za-z0-9_-]{43}$/.test(rawCapability)) {
      throw new ManagementError('invalid_request', 'Setup capability generation failed.');
    }
    const at = this.now();
    const setupOperationId = `setup_welcome_${createHash('sha256')
      .update(`${operationId}:${preset.id}`)
      .digest('hex').slice(0, 32)}`;
    if (!('managedToolkit' in preset)) {
      const record: ManagementSetupRecord = {
        setupOperationId,
        organizationId: actor.organizationId,
        actorUserId: actor.userId,
        actorMembershipId: actor.membershipId,
        origin: actor.origin,
        action: 'catalog_connection',
        target: {
          ...this.catalogConnectionSetupTarget(agent, preset, 'member'),
          connectionId: `connection_${setupOperationId.slice('setup_welcome_'.length)}`,
        },
        scopes: catalogConnectionScopes(preset),
        tokenDigest: capabilityDigest(rawCapability),
        status: 'pending',
        expiresAt: at + SETUP_TTL_MS,
        createdAt: at,
        updatedAt: at,
      };
      const url = new URL(`/setup/${encodeURIComponent(setupOperationId)}`, baseUrl);
      url.hash = `setup=${rawCapability}`;
      return { record, url: url.href };
    }
    const record: ManagementSetupRecord = {
      setupOperationId,
      organizationId: actor.organizationId,
      actorUserId: actor.userId,
      actorMembershipId: actor.membershipId,
      origin: actor.origin,
      action: 'managed_connection',
      target: {
        kind: 'managed_connection',
        provider: preset.managedToolkit,
        targetId: `agent:${agent.id}:managed:${preset.managedToolkit}:welcome`,
        targetLabel: preset.name,
        expectedRevision: agent.revision,
        agentId: agent.id,
        agentName: agent.name,
        replacement: false,
        ownerKind: 'member',
        accessLane: 'read',
        presetId: preset.id,
      },
      scopes: MANAGED_CONNECTOR_CATALOG.capabilities(preset.managedToolkit, 'write')
        .map(({ id }) => id),
      tokenDigest: capabilityDigest(rawCapability),
      status: 'pending',
      expiresAt: at + SETUP_TTL_MS,
      createdAt: at,
      updatedAt: at,
    };
    const url = new URL(`/setup/${encodeURIComponent(setupOperationId)}`, baseUrl);
    url.hash = `setup=${rawCapability}`;
    return { record, url: url.href };
  }

  private catalogConnectionSetupTarget(
    agent: CustomAgentConfig,
    preset: ConnectorPreset,
    ownerKind: 'member' | 'team',
  ): ManagementSetupTarget {
    return {
      kind: 'catalog_connection',
      provider: preset.id,
      targetId: `agent:${agent.id}:catalog:${preset.id}`,
      targetLabel: preset.name,
      expectedRevision: agent.revision,
      agentId: agent.id,
      agentName: agent.name,
      replacement: false,
      ownerKind,
      presetId: preset.id,
    };
  }

  async discoverSlackChannels(
    context: ApplyWorkspaceChangesInput['context'],
  ): Promise<unknown> {
    const actor = await this.requireLiveActor(context);
    this.assertActingAgentScope(actor, {
      scope: 'agent',
      agentId: actor.actingAgentId ?? CHICKPEA_AGENT_ID,
      requestedAction: 'discover_slack_channels',
      target: { kind: 'workspace', id: actor.organizationId },
    });
    if (!this.stores.discoverSlackChannels) {
      throw new ManagementError('invalid_request', 'Slack Channel discovery is unavailable.');
    }
    return this.stores.discoverSlackChannels(actor);
  }

  async testConnection(
    context: ApplyWorkspaceChangesInput['context'],
    input: { agentId: string; connectionId: string; path?: string | undefined; toolSearch?: string | undefined },
  ): Promise<TestedConnection> {
    const { agentId, connectionId } = input;
    const actor = await this.requireLiveActor(context);
    this.assertActingAgentScope(actor, {
      scope: 'agent',
      agentId,
      requestedAction: 'test_connection',
      target: { kind: 'agent', id: agentId },
    });
    const { connections } = await this.agentWithConnections(
      actor,
      await this.requireEditableAgent(actor, agentId),
    );
    if (!this.stores.testConnection) {
      throw new ManagementError('invalid_request', 'Connection testing is unavailable.');
    }
    const [workspaceId] = connectionWorkspaceIds(actor, await this.stores.identity.getOrganization());
    if (!workspaceId) throw new ManagementError('invalid_request', 'The connection was not found.');
    const accountIds = new Set((['mcp', 'api'] as const).flatMap((lane) => {
      const resolved = resolveAgentConnectionId(connections, lane, connectionId);
      return resolved === undefined ? [] : [connections[lane].get(resolved)!.account.id];
    }));
    if (accountIds.size > 1) {
      throw new ManagementError(
        'invalid_request',
        `More than one connection uses ${connectionId}, so Chickpea could not tell which one to test. Name it by its own connection id.`,
      );
    }
    return this.stores.testConnection({
      agentId,
      connectionId: [...accountIds][0] ?? connectionId,
      actor: { workspaceId, actorMembershipId: actor.membershipId },
      ...(input.path === undefined ? {} : { path: input.path }),
      ...(input.toolSearch === undefined ? {} : { toolSearch: input.toolSearch }),
    });
  }

  /**
   * Checks a key against one of an Agent's connections that takes a key and
   * saves it, as the setup page does: an API's with one GET to `path`, an MCP
   * server's by listing its tools. It is a tool, not an operation, so the key
   * never enters an operation record. From Slack the requester must have
   * typed the key in their own current message (pastedKeyRefusal). A
   * connection that already has a working key keeps it unless the new one
   * works. Without a key, it checks again the key the connection saved but
   * doesn't use yet.
   */
  async saveConnectionKey(
    context: ApplyWorkspaceChangesInput['context'],
    input: SaveConnectionKeyInput,
  ): Promise<SaveConnectionKeyResult> {
    const actor = await this.requireLiveActor(context);
    this.assertActingAgentScope(actor, {
      scope: 'agent',
      agentId: input.agentId,
      requestedAction: 'save_connection_key',
      target: { kind: 'agent', id: input.agentId },
    });
    const agent = await this.requireUserAgentForConnectionKey(actor, input.agentId, 'Save the key to');
    const keyed = await this.keyedConnection(actor, agent, input.connectionId);
    const { entry: { account }, policy } = keyed;
    const key = input.key?.trim();
    if (input.key !== undefined && !key) throw new ManagementError('invalid_request', 'The key is empty.');
    requirePathFor(policy, input.path);
    if (input.authShape === 'basic_username' && (policy.kind !== 'api' || !sendsBasicCredentials(policy))) {
      throw new ManagementError(
        'invalid_request',
        'Nothing was saved: authShape basic_username needs a connection whose headerName is Authorization and headerValuePrefix is "Basic ". Change the connection first.',
      );
    }
    if (input.authShape === 'basic_username' && key?.includes(':')) {
      throw new ManagementError('invalid_request', BASIC_USERNAME_COLON_REFUSAL.save);
    }
    refuseQueryAuthShapeFor(policy, input.authShape);
    refusePastedKeyForParts(policy, key, 'saved');
    if (key !== undefined && actor.origin.kind === 'slack') {
      const refusal = await this.pastedKeyRefusal(actor, agent.id, keyed, keyDestinations(policy), key);
      if (refusal) throw new ManagementError('invalid_request', SAVE_KEY_REFUSALS[refusal.reason](refusal.untyped, policy.kind));
    }
    if (!this.stores.saveConnectionKey) {
      throw new ManagementError('invalid_request', 'Saving a connection key is unavailable.');
    }
    const [workspaceId] = connectionWorkspaceIds(actor, await this.stores.identity.getOrganization());
    if (!workspaceId) throw new ManagementError('invalid_request', 'The connection was not found.');
    let check: SavedConnectionKeyCheck;
    try {
      check = await this.stores.saveConnectionKey!({
        agentId: agent.id,
        connectionId: account.id,
        actor: { workspaceId, actorMembershipId: actor.membershipId },
        ...(key === undefined ? {} : { key }),
        ...(input.path === undefined ? {} : { path: input.path }),
        ...(input.authShape ? { authShape: input.authShape } : {}),
        expectedRevision: account.revision,
        surface: actor.origin.kind,
      });
    } catch (error) {
      if (!(error instanceof ConnectionKeyRefusedError)) throw error;
      if (key === undefined) throw new ManagementError(error.code, savedKeyStillUnused(error.check));
      if ('server' in error.check && MCP_KEY_FORM_WONT_HELP.has(error.check.reason.code)) throw error;
      // The link checks the new key where this one was checked, unless the service had nothing there.
      const setup = await this.setupAfterRefusedKey(actor, agent.id, keyed,
        error.check.kind === 'path_not_found' ? undefined : input.path);
      throw setup
        ? new ConnectionKeyRefusedError(error.check, setup.kind === 'link'
          ? { url: setup.url, pastedInChat: actor.origin.kind === 'slack' }
          : { form: true }, error.kept)
        : error;
    }
    const rotate = key !== undefined && actor.origin.kind === 'slack'
      ? ' Because the person pasted the key in Slack, suggest they rotate it at the service and let you ask for the key through Chickpea next time instead of pasting it.'
      : '';
    return {
      agent: { id: agent.id, name: agent.name },
      connection: {
        id: account.id,
        name: account.label,
        sendsKeyTo: keyDestinations(policy),
        ...(policy.kind === 'api' ? { allowedMethods: [...policy.allowedMethods] } : {}),
      },
      check,
      instruction: `${policy.kind === 'api' ? SAVED_KEY_INSTRUCTION : SAVED_MCP_KEY_INSTRUCTION}${
        'toolsNotFound' in check && check.toolsNotFound ? ` ${askAgainInstruction(account.label, check.toolsNotFound)}` : ''}${rotate}`,
    };
  }

  /**
   * Sends one GET with a key, or for an MCP connection lists its tools, and
   * saves nothing, so the Agent can find the host, auth header and endpoint
   * that work before it saves a connection. Each call takes one try: eight a
   * turn in Slack, thirty in ten minutes per member over MCP, and a refused
   * call is not given back.
   */
  async tryConnection(
    context: ApplyWorkspaceChangesInput['context'],
    input: TryConnectionInput,
  ): Promise<TryConnectionResult> {
    const actor = await this.requireLiveActor(context);
    this.assertActingAgentScope(actor, {
      scope: 'agent',
      agentId: input.agentId,
      requestedAction: 'try_connection',
      target: { kind: 'agent', id: input.agentId },
    });
    const agent = await this.requireUserAgentForConnectionKey(actor, input.agentId, 'Try the key on');
    if (!this.stores.tryConnection) throw new ManagementError('invalid_request', 'Trying a connection is unavailable.');
    const [workspaceId] = connectionWorkspaceIds(actor, await this.stores.identity.getOrganization());
    if (!workspaceId) throw new ManagementError('invalid_request', 'The connection was not found.');
    const triesLeft = await this.takeConnectionTry(actor, input.turnTriesLeft);
    const key = input.key?.trim();
    if (input.key !== undefined && !key) throw new ManagementError('invalid_request', 'The key is empty.');
    if (key && input.path !== undefined && keyInPath(input.path, key)) {
      throw new ManagementError('invalid_request', 'Nothing was sent: path contains the key. A key goes only in the auth header; pass a path without it.');
    }
    if (key?.includes(':') && input.draft?.authShape === 'basic_username') {
      throw new ManagementError('invalid_request', BASIC_USERNAME_COLON_REFUSAL.try);
    }
    const trial = input.connectionId === undefined
      ? this.admitDraftTrial(actor, input.draft, key)
      : await this.admitConnectionTrial(actor, agent, { ...input, connectionId: input.connectionId }, key);
    const requester = { agentId: agent.id, actor: { workspaceId, actorMembershipId: actor.membershipId } };
    if (trial.kind === 'mcp') return { check: await this.stores.tryConnection({ ...trial, ...requester }), triesLeft };
    if (input.path === undefined) throw new ManagementError('invalid_request', API_PATH_REQUIRED);
    const check = await this.stores.tryConnection({ ...trial, ...requester, path: input.path });
    return { check, triesLeft };
  }

  /**
   * What is at a URL and how it wants to be connected, before anyone is asked
   * for a key. It sends no credential, saves nothing and registers no OAuth
   * client. A URL that looks like it carries a secret is refused unsent, and
   * every other look takes one of the workspace's.
   */
  async inspectConnection(
    context: ApplyWorkspaceChangesInput['context'],
    input: { url: string },
  ): Promise<ConnectionInspection> {
    const actor = await this.requireLiveActor(context);
    const { admitInspectionUrl } = await import('../connections/inspect.ts');
    const admitted = admitInspectionUrl(input.url);
    if (!admitted.ok) throw new ManagementError('invalid_request', admitted.refusal);
    if (!this.stores.inspectConnection || !this.stores.takeConnectionInspection) {
      throw new ManagementError('invalid_request', 'Inspecting a connection is unavailable.');
    }
    const left = await this.stores.takeConnectionInspection(actor.organizationId);
    if (left === undefined) {
      throw new ManagementError(
        'invalid_request',
        `Nothing was sent: this workspace used all ${WORKSPACE_CONNECTION_INSPECTIONS.looks} inspect_connection looks for the last 10 minutes. Set the connection up from what you know and the service's docs, or try again in a few minutes.`,
      );
    }
    const baseUrl = await this.optionalSetupBaseUrl();
    return this.stores.inspectConnection({
      url: admitted.url,
      ...(baseUrl ? { redirectUri: new URL('/oauth/callback', baseUrl).href } : {}),
    });
  }

  /**
   * Record that a custom MCP server signs in with an OAuth app the person
   * registered with its service, and the app's client ID when known, so its
   * setup page asks for the app and its sign-in uses it. `issuer` is the
   * authorization server inspection found, which the page shows before the
   * app's secret goes anywhere. A client ID is not a secret; the app's secret
   * is typed only on the setup page.
   */
  async saveMcpOAuthAppClientId(
    context: ApplyWorkspaceChangesInput['context'],
    input: { agentId: string; connectionId: string; clientId?: string; issuer?: string },
  ): Promise<void> {
    const actor = await this.requireLiveActor(context);
    const { connections } = await this.agentWithConnections(actor, await this.requireEditableAgent(actor, input.agentId));
    const connectionId = resolveAgentConnectionId(connections, 'mcp', input.connectionId);
    const account = connectionId === undefined ? undefined : connections.mcp.get(connectionId)?.account;
    if (account?.policy.kind !== 'mcp' || account.policy.authMode !== 'oauth' || account.policy.presetId !== undefined) {
      throw new ManagementError('invalid_request', 'Only a custom MCP connection that signs in takes an OAuth app.');
    }
    if (!canManageOwnedResource(managementActorPrincipal(actor), account)) {
      throw new ManagementError('forbidden', TEAM_CONNECTION_ADMIN_ONLY);
    }
    if (!this.stores.settings) throw new ManagementError('invalid_request', 'Saving an OAuth app is unavailable.');
    const [{ McpOAuthError, saveRegisteredMcpOAuthClientId }, { connectionAccountOAuthRef }] = await Promise.all([
      import('../config/mcp-oauth.ts'),
      import('../config/api-oauth.ts'),
    ]);
    try {
      await saveRegisteredMcpOAuthClientId(connectionAccountOAuthRef(account.id), {
        ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
        ...(input.issuer ? { issuer: input.issuer } : {}),
      }, this.stores.settings);
    } catch (error) {
      if (error instanceof McpOAuthError) throw new ManagementError('invalid_request', 'That OAuth client ID is not one Chickpea can send.');
      throw error;
    }
  }

  /**
   * The client ID of the OAuth app a custom API gets its token
   * with, saved before its first token so the setup page asks only for the
   * secret. It is not a secret. It is bound to the token URL the policy names,
   * or its issuer, as the page will show them; an app already saved stays.
   */
  async saveApiOAuthAppClientId(
    context: ApplyWorkspaceChangesInput['context'],
    input: { agentId: string; connectionId: string; clientId: string },
  ): Promise<void> {
    const actor = await this.requireLiveActor(context);
    const { connections } = await this.agentWithConnections(actor, await this.requireEditableAgent(actor, input.agentId));
    const connectionId = resolveAgentConnectionId(connections, 'api', input.connectionId);
    const account = connectionId === undefined ? undefined : connections.api.get(connectionId)?.account;
    if (account?.policy.kind !== 'api' || !isCustomSignIn(account.policy)) {
      throw new ManagementError('invalid_request', 'Only a custom API that gets its token from its own OAuth server takes an OAuth app.');
    }
    if (!canManageOwnedResource(managementActorPrincipal(actor), account)) {
      throw new ManagementError('forbidden', TEAM_CONNECTION_ADMIN_ONLY);
    }
    if (!this.stores.settings) throw new ManagementError('invalid_request', 'Saving an OAuth app is unavailable.');
    const { saveCustomApiOAuthClientId } = await import('../config/api-oauth-custom.ts');
    if (!await saveCustomApiOAuthClientId(this.stores.settings, account.id, account.policy.oauthServer, input.clientId)) {
      throw new ManagementError('invalid_request', 'That OAuth client ID is not one Chickpea can send.');
    }
  }

  /**
   * How long the sign-in a requester's finished setup link made
   * lasts, in seconds, when the service gave it no refresh token, so it can't
   * renew (D2 B8). Undefined for any other link, or a sign-in that renews.
   */
  async setupSignInLastsSeconds(
    context: ApplyWorkspaceChangesInput['context'],
    setupToken: string,
  ): Promise<number | undefined> {
    // The requester's own link only: getOperation refuses anyone else's.
    const result = await this.getOperation(context, setupToken);
    if (!result || !('setupOperationId' in result)) return undefined;
    const setup = await this.stores.management.getSetup(setupToken, this.now());
    const connectionId = setup?.target.connectionId;
    if (setup?.action !== 'api_oauth_custom' || setup.status !== 'completed' || !connectionId || !this.stores.settings) {
      return undefined;
    }
    const { readCustomApiOAuthTokens } = await import('../config/api-oauth-custom.ts');
    const tokens = await readCustomApiOAuthTokens(this.stores.settings, connectionId);
    return tokens?.grant === 'authorization_code' && tokens.refreshToken === undefined ? tokens.expiresIn : undefined;
  }

  /**
   * The tools a requester's finished MCP link asked for that its
   * first listing didn't reach, so the grant dropped them
   * (toolsPastFirstListing). Empty for any other link, and for a sign-in
   * link made before it recorded its tools.
   */
  async setupToolsNotFound(
    context: ApplyWorkspaceChangesInput['context'],
    setupToken: string,
  ): Promise<string[]> {
    // The requester's own link only: getOperation refuses anyone else's.
    const result = await this.getOperation(context, setupToken);
    if (!result || !('setupOperationId' in result)) return [];
    const setup = await this.stores.management.getSetup(setupToken, this.now());
    const connectionId = setup?.target.connectionId;
    const requested = setup && setupRequestedTools(setup);
    if (setup?.status !== 'completed' || !requested || !connectionId) return [];
    const actor = await this.requireLiveActor(context);
    const workspaceIds = connectionWorkspaceIds(actor, await this.stores.identity.getOrganization());
    const account = (await Promise.all(workspaceIds.map((id) => this.stores.config.listConnectionAccounts(id))))
      .flat().find(({ id }) => id === connectionId);
    return account?.policy.kind === 'mcp' ? toolsPastFirstListing(requested, account.policy) : [];
  }

  /** Slack's turn budget arrives from its tools; any other door takes from the member's window. */
  private async takeConnectionTry(actor: LiveManagementActor, turnTriesLeft: number | undefined): Promise<number> {
    if (actor.origin.kind === 'slack') {
      if (turnTriesLeft === undefined) throw new ManagementError('invalid_request', 'Trying a connection is unavailable.');
      return turnTriesLeft;
    }
    if (!this.stores.takeConnectionTry) throw new ManagementError('invalid_request', 'Trying a connection is unavailable.');
    const left = await this.stores.takeConnectionTry(actor.membershipId);
    if (left === undefined) {
      throw new ManagementError(
        'invalid_request',
        `Nothing was sent: this person used all ${MEMBER_CONNECTION_TRIES.tries} try_connection tries for the last 10 minutes. Tell them what was tried, without the key, and the one next step, or ask for the key with request_setup.`,
      );
    }
    return left;
  }

  /** Draft mode: a candidate setup and the key to try it with. From Slack, both are in the requester's current message. */
  private admitDraftTrial(
    actor: LiveManagementActor,
    draft: ConnectionDraft | undefined,
    key: string | undefined,
  ): TrialAdmission {
    if (!draft || !key) {
      throw new ManagementError(
        'invalid_request',
        'Pass a draft with the key to try it, or the connectionId of one of this Agent\'s API connections.',
      );
    }
    const scope = draftScope(draft);
    if (actor.origin.kind === 'slack') {
      const refusal = slackPastedKeyRefusal(actor, connectionUrlPrefixes(scope), key);
      if (refusal) throw new ManagementError('invalid_request', TRY_KEY_REFUSALS[refusal.reason](refusal.untyped));
    }
    return { scope, authShape: draft.authShape ?? 'header', credential: { kind: 'key', key } };
  }

  /**
   * One of the Agent's connections, with its saved key (no `key`) or a pasted
   * one. For an API, a draft may change the header but stays inside the
   * connection's own hosts and paths, so a saved key never reaches a new
   * host. An MCP connection is tried as it is: its own URL and header.
   */
  private async admitConnectionTrial(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    input: TryConnectionInput & { connectionId: string },
    key: string | undefined,
  ): Promise<TrialAdmission> {
    const keyed = await this.keyedConnection(actor, agent, input.connectionId);
    const { entry: { account }, policy } = keyed;
    const within = { connectionId: account.id, revision: account.revision };
    if (policy.kind === 'mcp') {
      if (input.draft) {
        throw new ManagementError(
          'invalid_request',
          'Nothing was sent: a draft applies only to API connections. An MCP connection is tried with its own URL and header; to try another header, change the connection first, then try it again.',
        );
      }
      requirePathFor(policy, input.path);
      if (!key) {
        if (account.lifecycle === 'pending') throw new ManagementError('invalid_request', NO_SAVED_KEY_TO_TRY);
        return { kind: 'mcp', credential: { kind: 'saved', within } };
      }
      if (actor.origin.kind === 'slack') {
        const refusal = await this.pastedKeyRefusal(actor, agent.id, keyed, keyDestinations(policy), key);
        if (refusal) throw new ManagementError('invalid_request', TRY_KEY_REFUSALS[refusal.reason](refusal.untyped, 'mcp'));
      }
      return { kind: 'mcp', credential: { kind: 'key', key, within } };
    }
    refusePastedKeyForParts(policy, key, 'sent');
    const scope = input.draft ? draftScope(input.draft) : {
      allowedHosts: [...policy.allowedHosts],
      pathPrefixes: [...policy.pathPrefixes],
      headerName: policy.headerName,
      ...(policy.headerValuePrefix === undefined ? {} : { headerValuePrefix: policy.headerValuePrefix }),
      ...(policy.keySending ? { keySending: copyKeySending(policy.keySending) } : {}),
      ...(policy.hostPaths ? { hostPaths: copyHostPaths(policy.hostPaths) } : {}),
    };
    assertScopeInsideConnection(scope, policy);
    const authShape = input.draft?.authShape ?? 'header';
    if (!key) {
      if (account.lifecycle === 'pending') throw new ManagementError('invalid_request', NO_SAVED_KEY_TO_TRY);
      // A working key goes only the way its connection sends it: in its own query parameter, or in a header.
      if (keyQueryParamOf(scope) !== keyQueryParamOf(policy)) {
        throw new ManagementError('invalid_request', 'Nothing was sent: a saved key is tried the way its connection sends it. To try it in the query, or in a header, change the connection first.');
      }
      return { scope, authShape, credential: { kind: 'saved', within } };
    }
    if (actor.origin.kind === 'slack') {
      const refusal = await this.pastedKeyRefusal(actor, agent.id, keyed, connectionUrlPrefixes(scope), key);
      if (refusal) throw new ManagementError('invalid_request', TRY_KEY_REFUSALS[refusal.reason](refusal.untyped));
    }
    return { scope, authShape, credential: { kind: 'key', key, within } };
  }

  private async requireUserAgentForConnectionKey(
    actor: LiveManagementActor,
    agentId: string,
    verb: string,
  ): Promise<CustomAgentConfig> {
    const agent = await this.requireEditableAgent(actor, agentId);
    if (agent.kind === 'system') {
      throw new ManagementError(
        'invalid_request',
        `The ${agent.name} system Agent cannot hold connections. ${verb} the user Agent that has the connection.`,
      );
    }
    return agent;
  }

  /**
   * One of the Agent's connections that takes a key, as the member manages it,
   * which they may change: an API connection's key, or an MCP server's token
   * or key header.
   */
  private async keyedConnection(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    id: string,
  ): Promise<KeyedConnection> {
    const { connections } = await this.agentWithConnections(actor, agent);
    const found = (['api', 'mcp'] as const).flatMap((lane) => {
      const connectionId = resolveAgentConnectionId(connections, lane, id);
      const entry = connectionId === undefined ? undefined : connections[lane].get(connectionId);
      return connectionId === undefined || !entry ? [] : [{ connectionId, entry }];
    });
    if (found.length > 1) {
      throw new ManagementError(
        'invalid_request',
        `More than one connection uses ${id}, so Chickpea could not tell which one is meant. Name it by its own connection id.`,
      );
    }
    const [match] = found;
    if (!match) throw new ManagementError('invalid_request', 'The connection was not found.');
    const { connectionId, entry } = match;
    const { policy } = entry.account;
    // A secret pasted for a sign-in is its app's: the setup page takes it, never the chat (standing orders 5 and 6).
    if (policy.kind === 'api' && isCustomSignIn(policy)) throw new ManagementError('invalid_request', APP_SECRET_REFUSAL);
    if (policy.kind === 'api' && policy.authMode !== 'credential') {
      throw new ManagementError('invalid_request', 'This connection signs in with Google, so it has no key.');
    }
    if (policy.kind === 'mcp' && policy.authMode === 'oauth') {
      throw new ManagementError('invalid_request', 'This MCP server signs in with OAuth, so it has no key. Ask for the sign-in with request_setup.');
    }
    if (policy.kind === 'mcp' && policy.authMode !== 'bearer' && policy.credentialHeaderName === undefined) {
      throw new ManagementError(
        'invalid_request',
        'This MCP server is set up without a key. If it takes one, change the connection so it sends one (authMode bearer, or the header the service names), then try the key.',
      );
    }
    if (!canManageOwnedResource(managementActorPrincipal(actor), entry.account)) {
      throw new ManagementError('forbidden', TEAM_CONNECTION_ADMIN_ONLY);
    }
    return { connectionId, entry, policy };
  }

  /**
   * Why Slack refuses a key pasted for one of the Agent's connections, or
   * undefined when it admits it. The key is always one the requester typed in
   * their own current message. A connection still waiting for its first key
   * also needs every URL it goes to typed beside it, or, for an API, the
   * requester's recent approval of the connection (keyFromApprovedConnection).
   * A ready connection's URLs are where its working key already goes, so a
   * key that replaces it needs only to be typed; it never leaves those URLs.
   * As for an approved connection, a message that names another service's URL
   * is about that service's key, so its key is not this connection's.
   */
  private async pastedKeyRefusal(
    actor: LiveManagementActor,
    agentId: string,
    keyed: KeyedConnection,
    urls: readonly string[],
    key: string,
  ): Promise<PastedKeyRefusal | undefined> {
    const refusal = slackPastedKeyRefusal(actor, urls, key);
    if (!refusal) return undefined;
    if (refusal.reason === 'urls_not_typed' && keyed.entry.account.lifecycle === 'ready') {
      const current = requestAddressedHere(actor);
      return current !== undefined && keyTypedForApprovedConnection(current, key, { allowedHosts: keyHosts(keyed.policy) })
        ? undefined
        : refusal;
    }
    return await this.keyFromApprovedConnection(actor, agentId, keyed, key) ? undefined : refusal;
  }

  /**
   * Slack, once the requester approved a change that added this API
   * connection, in the last 30 minutes and in this conversation: approving
   * the card that lists its hosts and paths is their choice of where the key
   * goes, so the key may come from their current message, or from the
   * message that proposed the connection, typed whole. It admits only the
   * connection's first key, and only while the connection sends it inside the
   * hosts and paths that change approved, so an edit made since cannot move
   * the key elsewhere. Both texts are the host's own record of what the
   * person typed; nothing is read from Slack, and nothing about the key is
   * stored. The turn Chickpea starts after the approval (requestTextSource
   * 'approval') may use the proposing message's key as their next message
   * would; its own note is never read as typed words.
   */
  private async keyFromApprovedConnection(
    actor: LiveManagementActor,
    agentId: string,
    { connectionId, entry, policy }: KeyedConnection,
    key: string,
  ): Promise<boolean> {
    const { origin } = actor;
    if (origin.kind !== 'slack' || policy.kind !== 'api') return false;
    if (startedWithoutPerson(actor) && origin.requestTextSource !== 'approval') return false;
    if (entry.account.lifecycle !== 'pending') return false;
    const proposal = await this.stores.management.findConnectionApproval({
      organizationId: actor.organizationId,
      actorUserId: actor.userId,
      actorMembershipId: actor.membershipId,
      approvalScopeKey: managementApprovalScopeKey(actor),
      agentId,
      connectionId,
      completedSince: this.now() - CONNECTION_APPROVAL_WINDOW_MS,
    });
    const approved = proposal && approvedNewKeyedApiConnections(proposal).find((added) =>
      added.agentId === agentId && added.connectionId === connectionId);
    if (!approved || urlsOutsideConnection(policy, approved).length > 0) return false;
    const current = requestAddressedHere(actor);
    if (current !== undefined && keyTypedForApprovedConnection(current, key, approved)) return true;
    if (!proposal.proposedMessageTs || !this.stores.typedSlackMessage) return false;
    const [message, user] = await Promise.all([
      this.stores.typedSlackMessage({
        workspaceId: origin.workspaceId,
        channelId: origin.channelId,
        messageTs: proposal.proposedMessageTs,
      }),
      this.stores.identity.getUser(actor.userId),
    ]);
    if (!message || !user || message.userId !== user.slackUserId) return false;
    const text = addressedRequestText(message.text, actor.commandAddress);
    return text !== undefined && requesterTextContainsExactKey(text, key);
  }

  private async setupAfterRefusedKey(
    actor: LiveManagementActor,
    agentId: string,
    { entry: { account }, policy }: KeyedConnection,
    path: string | undefined,
  ): Promise<SetupDelivery | undefined> {
    return (await this.immediateSetup(actor, {
      itemId: 'save_connection_key',
      kind: 'request_setup',
      target: policy.kind === 'api'
        ? { kind: 'api_connection', agentId, connectionId: account.id, ...(path === undefined ? {} : { path }) }
        : { kind: 'mcp_connection', agentId, connectionId: account.id },
    }))?.delivery;
  }

  /**
   * The setup request_setup would issue the person now, outside a call of
   * theirs that asked for it. Undefined when that request would not apply at
   * once, or issuing fails; the person then has no setup from it.
   */
  private async immediateSetup(
    actor: LiveManagementActor,
    operation: Extract<ManagementOperation, { kind: 'request_setup' }>,
  ): Promise<IssuedSetup | undefined> {
    try {
      const policy = classifyManagementOperation(await this.policyFacts(actor, operation, { operationCount: 1 }));
      if (!policy.allowed || policy.posture !== 'immediate') return undefined;
      return await this.issueSetup(actor, operation);
    } catch (error) {
      if (!isExpectedMutationError(error)) {
        console.warn('[chickpea:management] no setup for a connection key', JSON.stringify({
          errorName: error instanceof Error ? error.name : typeof error,
        }));
      }
      return undefined;
    }
  }

  async approvedProposalHoldsKey(
    context: ManagementActorContext,
    proposalId: string,
    asked: readonly string[] = [],
  ): Promise<boolean> {
    const actor = await this.requireLiveActor(context);
    return (await import('./slack-key-setup.ts')).approvedProposalHoldsKey(actor, proposalId, asked, this.stores);
  }

  async inspectMemory(
    context: ApplyWorkspaceChangesInput['context'],
    agentId: string,
  ): Promise<ManagementMemorySnapshot> {
    const actor = await this.requireLiveActor(context);
    this.assertActingAgentScope(actor, {
      scope: 'agent',
      agentId,
      requestedAction: 'inspect_memory',
      target: { kind: 'agent', id: agentId },
    });
    await this.requireEditableAgent(actor, agentId);
    await this.requireAgentMemory(agentId);
    return this.stores.memory!.getAgentMemory(agentId);
  }

  async inspectRoutines(
    context: ApplyWorkspaceChangesInput['context'],
    input: ManagementRoutineInspectionInput,
  ): Promise<ManagementRoutineSnapshot> {
    const actor = await this.requireLiveActor(context);
    this.assertActingAgentScope(actor, {
      scope: 'agent',
      agentId: actor.actingAgentId ?? CHICKPEA_AGENT_ID,
      requestedAction: 'inspect_routines',
      target: { kind: 'workspace', id: input.workspaceId },
    });
    await this.requireWorkspaceScope(actor, input.workspaceId);
    if (!this.stores.routines) {
      throw new ManagementError('invalid_request', 'Routine management is unavailable.');
    }
    const directOrigin = slackDirectOrigin(actor);
    // A web conversation holds no schedule, so the channel a web turn names filters nothing.
    const inspectedChannelId = directOrigin ? directOrigin.channelId : isWebOrigin(actor) ? undefined : input.channelId;
    if (directOrigin && input.channelId && input.channelId !== directOrigin.channelId) {
      return { routines: [] };
    }
    let routines = await this.stores.routines.listRoutines(input.workspaceId, inspectedChannelId);
    if (input.routineId) routines = routines.filter(({ id }) => id === input.routineId);
    const visible = await Promise.all(routines.map(async (routine) => {
      const reference = await this.stores.config.getAgentScheduleReference(routine.id);
      if (!reference) return undefined;
      if (routine.destination.kind === 'direct_thread') {
        return this.directRoutineIsVisible(actor, routine, reference)
          ? { routine, reference }
          : undefined;
      }
      if (directOrigin || isWebOrigin(actor)) return undefined;
      if (actor.role !== 'member' && !isUserAgentScoped(actor)) return { routine, reference };
      const agent = await optionalAgent(this.stores.config, reference.agentId);
      return agent && this.actorCanEditAgent(actor, agent) &&
        (!isUserAgentScoped(actor) || reference.agentId === actor.actingAgentId)
        ? { routine, reference }
        : undefined;
    }));
    const visibleRoutines = visible.filter((entry): entry is NonNullable<typeof entry> =>
      entry !== undefined);
    const routineStore = this.stores.routines;
    const contentAccess = this.routineContentAccess(actor);
    return {
      routines: await Promise.all(visibleRoutines.map(async ({ routine, reference }) => {
        const direct = routine.destination.kind === 'direct_thread';
        const [access, [lastRun], agent, runsAs] = await Promise.all([
          direct ? 'private' as const : contentAccess.resolve(routine),
          routineStore.listRuns({ routineId: routine.id, limit: 1 }),
          direct ? optionalAgent(this.stores.config, reference.agentId) : undefined,
          this.stores.identity.getMembership(reference.runsAsMembershipId),
        ]);
        const readable = access === 'private' || this.routineContentShownHere(actor, routine, access);
        const nextRunAt = routineUpcomingRunAt(routine);
        return {
          id: routine.id,
          workspaceId: routine.workspaceId,
          channelId: direct ? null : routine.channelId,
          destination: direct
            ? { kind: 'direct_message' as const, label: agent ? `your DM with ${agent.name}` : 'your DM' }
            : { kind: 'channel' as const, channelId: routine.channelId },
          creatorUserId: routine.creatorUserId,
          runsAsUserId: runsAs?.userId ?? null,
          state: routine.deletedAt === null ? routine.state : 'deleted',
          version: routine.version,
          name: readable ? routine.name : null,
          description: readable ? routine.description : null,
          taskText: readable && routine.deletedAt === null ? routine.taskText : null,
          triggerKind: routine.triggerKind,
          scheduleInput: routine.scheduleInput,
          scheduleJson: routine.scheduleJson,
          timezone: routine.timezone,
          outputPolicy: routine.outputPolicy,
          nextRunAt,
          nextRunTime: routineNextRunTime(nextRunAt, routine.timezone),
          pausedReason: routine.pausedReason === SCHEDULE_UNAVAILABLE ? null : routine.pausedReason,
          disabledReason: routine.disabledReason,
          contentAccess: access,
          owningAgentId: reference.agentId,
          requiredConnectionAccountIds: reference.requiredConnectionAccountIds,
          authorityState: reference.state,
          ...(reference.connectionPauseAccountIds?.length
            ? { connectionPauseAccountIds: reference.connectionPauseAccountIds }
            : {}),
          lastRun: lastRun
            ? { status: lastRun.status, publicError: lastRun.publicError, finishedAt: lastRun.finishedAt }
            : null,
        };
      })),
    };
  }

  async exportRecipe(
    context: ApplyWorkspaceChangesInput['context'],
    input: { agentIds?: string[] | undefined },
  ): Promise<WorkspaceRecipe> {
    const actor = await this.requireLiveActor(context);
    this.assertActingAgentScope(actor, {
      scope: 'authority',
      requestedAction: 'export_workspace_recipe',
      target: { kind: 'workspace', id: actor.organizationId },
    });
    const editable = await this.editableAgentsWithConnections(actor);
    const { exportWorkspaceRecipe } = await import('./recipes.ts');
    return exportWorkspaceRecipe({ listUserAgents: async () => editable }, input);
  }

  async previewRecipe(
    context: ApplyWorkspaceChangesInput['context'],
    input: PreviewWorkspaceRecipeInput,
  ): Promise<WorkspaceRecipePreview> {
    const actor = await this.requireLiveActor(context);
    this.assertActingAgentScope(actor, {
      scope: 'authority',
      requestedAction: 'preview_workspace_recipe',
      target: { kind: 'workspace', id: actor.organizationId },
    });
    const editable = await this.editableAgentsWithConnections(actor);
    const readiness = actor.role === 'member' || !this.stores.modelReadiness
      ? keyLaneUnconfigured
      : await this.stores.modelReadiness();
    const { previewWorkspaceRecipe } = await import('./recipes.ts');
    const preview = await previewWorkspaceRecipe({ listUserAgents: async () => editable }, readiness, input);
    emitManagementMetric('recipe.preview', {
      surface: context.origin.kind,
      outcome: 'success',
      agentCount: preview.agents.length,
      operationCount: preview.operations.length,
      conflictCount: preview.agents.filter(({ status }) =>
        status === 'conflict' || status === 'ambiguous').length,
      setupRequiredCount: preview.agents.reduce(
        (total, agent) => total + agent.setupRequired.length,
        0,
      ),
    });
    return preview;
  }

  async applyWorkspaceChanges(
    input: ApplyWorkspaceChangesInput,
  ): Promise<ApplyWorkspaceChangesResult> {
    const result = await this.applyRequestedWorkspaceChanges(input);
    return 'outcomes' in result
      ? await this.withAgentLinks(input.context, result, input.operations)
      : result;
  }

  private async applyRequestedWorkspaceChanges(
    input: ApplyWorkspaceChangesInput,
  ): Promise<ApplyWorkspaceChangesResult> {
    const actor = await this.requireLiveActor(input.context);
    const requestedOperations = validateManagementOperations(input.operations);
    assertBaseAgentCreationContract(requestedOperations);
    assertCreationCallScope(requestedOperations);
    const duplicateIdentity = await this.duplicateAgentIdentityResult(
      actor,
      requestedOperations,
    );
    if (duplicateIdentity) {
      emitManagementMetric('agent_creation.outcome', {
        surface: actor.origin.kind,
        outcome: 'clarification',
      });
      return duplicateIdentity;
    }
    const operations = validateManagementOperations(
      withTrustedSlackOriginGrant(actor, requestedOperations),
    );
    const storageIdempotencyKey = managementStorageIdempotencyKey(actor, input.idempotencyKey);
    const at = this.now();
    const reservation = await this.stores.management.reserveRequest({
      operationId: input.operationId ?? `management_${this.randomId()}`,
      organizationId: actor.organizationId,
      actorUserId: actor.userId,
      actorMembershipId: actor.membershipId,
      originKey: managementActorOriginKey(actor),
      idempotencyKey: storageIdempotencyKey,
      digest: managementOperationDigest(operations),
      operations,
      at,
    });
    if (reservation.request.status === 'completed' && reservation.request.result) {
      await this.claimMcpAgentWelcomes(actor, reservation.request, reservation.request.result);
      if (input.acknowledgementOwner !== 'caller') {
        await queueAppliedPrivateDmRoutineAcknowledgement(
          this.stores.management,
          actor,
          operations,
          reservation.request.result,
          this.now(),
        );
      }
      emitAgentCreationApplyOutcome(
        actor.origin.kind,
        requestedOperations,
        reservation.request.result,
      );
      return emitOperationOutcomes(actor.origin.kind, reservation.request.result);
    }
    if (reservation.request.status === 'failed') {
      throw new ManagementError('operation_in_progress', 'The prior operation did not complete.');
    }

    let request = await this.stores.management.markRequestApplying(
      reservation.request.operationId,
      at,
    );
    let progress = request.progress;
    const clientRefs = agentClientRefs(request.operations);
    if (progress.outcomes.some(({ disposition }) => disposition === 'confirmation_required')) {
      const settled = await this.settleChangeSetRequest(actor, request);
      if (settled) return emitOperationOutcomes(actor.origin.kind, settled.result);
      const pending = await this.resultFor(request.operationId, input.idempotencyKey, progress.outcomes);
      return emitOperationOutcomes(actor.origin.kind, await this.withChangeSetPreview(actor, pending));
    }

    const readiness = this.requestModelReadiness();
    for (let index = progress.nextIndex; index < request.operations.length; index += 1) {
      const storedOperation = request.operations[index]!;
      const operation = resolveClientReferences(storedOperation, clientRefs, progress.outcomes);
      const dependencyFailed = (storedOperation.dependsOn ?? []).some((itemId) =>
        progress.outcomes.find((outcome) => outcome.itemId === itemId)?.disposition !== 'applied');
      if (dependencyFailed) {
        progress = appendOutcome(progress, index, {
          itemId: operation.itemId,
          operationKind: operation.kind,
          disposition: 'skipped',
          ...unappliedReason('dependency_not_applied'),
        });
        request = await this.stores.management.saveRequestProgress(
          request.operationId,
          withoutSetupCapabilitiesFromProgress(progress),
          this.now(),
        );
        continue;
      }

      try {
        if (operation.kind === 'run_routine' && request.actorMembershipId !== actor.membershipId) {
          throw new ManagementError('forbidden', SCHEDULE_AGENT_NOT_AVAILABLE);
        }
        const actingAgentHandoff = await this.actingAgentOperationHandoff(actor, operation);
        if (actingAgentHandoff) {
          progress = appendOutcome(progress, index, {
            itemId: operation.itemId,
            operationKind: operation.kind,
            disposition: 'chickpea_handoff',
            handoff: actingAgentHandoff,
          });
          request = await this.stores.management.saveRequestProgress(
            request.operationId,
            withoutSetupCapabilitiesFromProgress(progress),
            this.now(),
          );
          continue;
        }
        const facts = await this.policyFacts(actor, operation, {
          ...(operation.kind === 'save_routine' &&
              progress.prepared?.itemId === operation.itemId
            ? { allowIdempotentRoutineSaveReplay: true }
            : {}),
          ...(input.approvalBasis ? { approvalBasis: input.approvalBasis } : {}),
          admittedScheduleAction: actor.origin.kind === 'slack' && input.acknowledgementOwner === 'caller' &&
            input.approvalBasis === 'explicit_requester_command',
          ...(input.trustedReversibleOperationIds?.includes(operation.itemId)
            ? { trustedReversibleOperation: true }
            : {}),
          trustedSlackOriginGrant: isTrustedSlackOriginGrant(
            actor,
            request.operations,
            storedOperation,
          ),
          operationCount: request.operations.length,
        });
        const policy = classifyManagementOperation(facts);
        // No message of the person's started this turn, so every write but a setup waits
        // for the person. Schedule actions admitted on their own message carry an approval basis.
        const heldOnAsk = startedWithoutPerson(actor) && input.approvalBasis === undefined &&
          operation.kind !== 'request_setup';
        if (!policy.allowed) {
          progress = appendOutcome(progress, index, {
            itemId: operation.itemId,
            operationKind: operation.kind,
            disposition: 'failed',
            ...policyRefusal(operation, policy.reason),
          });
        } else if (actor.origin.kind === 'slack' && operation.kind === 'request_setup' &&
            policy.posture === 'confirmation' && policy.reason !== 'unchallenged_scope_step_up') {
          // A step-up adding a scope no refusal named is the setup the person approves in Slack: the change set
          // holds it, and the approval issues its link (approvedSetup).
          progress = appendOutcome(progress, index, {
            itemId: operation.itemId,
            operationKind: operation.kind,
            disposition: 'failed',
            code: policy.reason,
            instruction: SLACK_SETUP_APPROVAL_UNAVAILABLE,
          });
        } else if (policy.posture === 'confirmation' || heldOnAsk) {
          const frozen = await this.freezeConfirmation(actor, request, index, progress, input.confirmationLifetimeMs);
          if (frozen) {
            progress = appendOutcome(progress, index, {
              itemId: operation.itemId,
              operationKind: operation.kind,
              disposition: 'confirmation_required',
              proposalId: frozen.changeSet.proposalId,
            });
            for (const refused of frozen.refused) {
              progress = appendOutcome(progress, refused.index, refused.outcome);
            }
          } else {
            progress = appendOutcome(progress, index, {
              itemId: operation.itemId,
              operationKind: operation.kind,
              disposition: 'failed',
              code: 'confirmation_needs_own_call',
              instruction: 'This change needs the person\'s confirmation, and a confirmation cannot hold a setup request or a second change to the same object. The other operations in this call were handled without it, so check their outcomes. Resend only this operation, in a call of its own.',
            });
          }
        } else if (operation.kind === 'request_setup') {
          const setup = await this.issueSetup(actor, operation);
          progress = appendOutcome(progress, index, {
            itemId: operation.itemId,
            operationKind: operation.kind,
            disposition: 'setup_required',
            setupOperationId: setup.record.setupOperationId,
            ...setupDelivery(setup),
          });
        } else {
          const mutation = await this.executeProgressiveItem(
            actor,
            request.operationId,
            operation,
            progress,
            readiness,
          );
          progress = appendOutcome(progress, index, appliedOutcome(operation, mutation));
          if (await this.offerUndo(actor, request.operationId, request.operations, mutation)) {
            progress.outcomes[progress.outcomes.length - 1]!.undoAvailable = true;
          }
        }
        request = await this.stores.management.saveRequestProgress(
          request.operationId,
          withoutSetupCapabilitiesFromProgress(progress),
          this.now(),
        );
        if (progress.outcomes.some(({ disposition }) => disposition === 'confirmation_required')) break;
      } catch (error) {
        if (!isExpectedMutationError(error)) throw error;
        progress = appendOutcome(progress, index, {
          itemId: operation.itemId,
          operationKind: operation.kind,
          disposition: 'failed',
          ...mutationFailure(error),
          ...(error instanceof ManagementError && (error.code === 'model_provider_unavailable' ||
              error.code === 'effort_not_supported' || error.code === 'effort_requires_model')
            ? { warning: error.message }
            : {}),
          ...(error instanceof AgentWriteRuleError ? { warning: error.message } : {}),
          ...(error instanceof ManagementError && error.changed
            ? { changed: error.changed }
            : {}),
          ...(error instanceof ManagementError && error.links
            ? { links: error.links }
            : {}),
        });
        request = await this.stores.management.saveRequestProgress(
          request.operationId,
          withoutSetupCapabilitiesFromProgress(progress),
          this.now(),
        );
      }
    }

    const baseResult = await this.resultFor(
      request.operationId,
      input.idempotencyKey,
      progress.outcomes,
    );
    const result = input.receiptMetadata
      ? { ...baseResult, receiptMetadata: input.receiptMetadata }
      : baseResult;
    await this.claimMcpAgentWelcomes(actor, request, result);
    if (progress.outcomes.some(({ disposition }) => disposition === 'confirmation_required')) {
      return emitOperationOutcomes(actor.origin.kind, await this.withChangeSetPreview(actor, result));
    }
    await this.stores.management.completeRequest(
      request.operationId,
      withoutSetupCapabilities(result),
      this.now(),
    );
    if (input.acknowledgementOwner !== 'caller') {
      await queueAppliedPrivateDmRoutineAcknowledgement(
        this.stores.management,
        actor,
        request.operations,
        result,
        this.now(),
      );
    }
    emitAgentCreationApplyOutcome(actor.origin.kind, requestedOperations, result);
    return emitOperationOutcomes(actor.origin.kind, result);
  }

  /**
   * The operation that needs approval and the rest of the call become one
   * change set with a preview: the Slack Approve card and a typed approval
   * find only change sets, and an MCP client shows the preview before it
   * confirms. A later operation the requester can't make fails on its own, as
   * it would have in the call. In Slack a later setup request waits for the
   * approval, which issues its link with the receipt, because its target may
   * not exist until the set applies; a later change to an object the set
   * already changes waits for a new request. An MCP client can resend, so
   * such a call returns nothing and the item goes back to be confirmed alone.
   */
  private async freezeConfirmation(
    actor: LiveManagementActor,
    request: ManagementRequestRecord,
    index: number,
    progress: ManagementRequestProgress,
    lifetimeMs?: number,
  ): Promise<{
    changeSet: ManagementChangeSetProposalRecord;
    refused: Array<{ index: number; outcome: ManagementItemOutcome }>;
  } | undefined> {
    const clientRefs = agentClientRefs(request.operations);
    const tail = confirmationTail(
      request.operations.map((operation) =>
        resolveClientReferences(operation, clientRefs, progress.outcomes)),
      index,
      progress.outcomes,
    );
    const waitsForApproval = actor.origin.kind === 'slack';
    if (!waitsForApproval && tail.some(waitingOnApproval)) return undefined;
    const proposalAgentIds = new Set(tail.flatMap((operation) =>
      operation.kind === 'create_agent' ? [operation.agent.id] : []
    ));
    const held = [{ index, operation: tail[0]! }];
    const refused: Array<{ index: number; outcome: ManagementItemOutcome }> = [];
    for (const [offset, operation] of tail.entries()) {
      if (offset === 0) continue;
      // The approval applies only the held items, so a setup that waits on a
      // refused one could never be issued.
      const dependencyRefused = operation.kind === 'request_setup' &&
        refused.some(({ outcome }) => operation.dependsOn?.includes(outcome.itemId));
      const outcome: ManagementItemOutcome | undefined = dependencyRefused
        ? { itemId: operation.itemId, operationKind: operation.kind, disposition: 'skipped', code: 'dependency_not_applied' }
        : await this.stepUpNeedingOwnApproval(actor, operation) ?? waitingOnApproval(operation) ??
          await this.refusedLaterOperation(actor, operation, proposalAgentIds);
      if (outcome) refused.push({ index: index + offset, outcome });
      else held.push({ index: index + offset, operation });
    }
    const freeze = (operations: ManagementOperation[]) => this.createChangeSet(actor, operations, {
      idempotencyKey: `confirmation:${request.operationId}`,
      guideVersion: AGENT_AUTHORING_GUIDE_VERSION,
      authoringReason: 'agent_edit',
      requestOperationId: request.operationId,
      ...(lifetimeMs === undefined ? {} : { expiresAt: this.now() + lifetimeMs }),
    });
    const changeSet = await freeze(held.map(({ operation }) => operation)).catch((error: unknown) => {
      if (held.length > 1 && error instanceof ManagementError && error.code === 'revision_conflict') {
        return undefined;
      }
      throw error;
    });
    if (changeSet) return { changeSet, refused };
    if (!waitsForApproval) return undefined;
    const conflicting = held.slice(1).map(({ index: at, operation }) => ({
      index: at,
      outcome: waitingOutcome(operation, 'revision_conflict', CHANGE_AFTER_APPROVAL),
    }));
    return {
      changeSet: await freeze([held[0]!.operation]),
      refused: [...refused, ...conflicting].sort((left, right) => left.index - right.index),
    };
  }

  /**
   * A later setup that is a step-up adding a scope no refusal named. The
   * person approves it on its own card, so a change set it would only follow
   * refuses it now rather than promise its link with that approval
   * (setupAfterApproval refuses it again if it gets there).
   */
  private async stepUpNeedingOwnApproval(
    actor: LiveManagementActor,
    operation: ManagementOperation,
  ): Promise<ManagementItemOutcome | undefined> {
    if (operation.kind !== 'request_setup' || operation.target.kind !== 'mcp_connection' || !operation.target.addScopes) {
      return undefined;
    }
    try {
      const policy = classifyManagementOperation(await this.policyFacts(actor, operation, { operationCount: 1 }));
      return policy.allowed && policy.reason === 'unchallenged_scope_step_up'
        ? {
            itemId: operation.itemId,
            operationKind: operation.kind,
            disposition: 'failed',
            code: policy.reason,
            instruction: STEP_UP_NEEDS_OWN_APPROVAL,
          }
        : undefined;
    } catch (error) {
      if (!isExpectedMutationError(error)) throw error;
      return undefined;
    }
  }

  /** The outcome the call would give a later operation the requester can't make, or none. */
  private async refusedLaterOperation(
    actor: LiveManagementActor,
    operation: ManagementOperation,
    proposalAgentIds: ReadonlySet<string>,
  ): Promise<ManagementItemOutcome | undefined> {
    const item = { itemId: operation.itemId, operationKind: operation.kind };
    try {
      const handoff = await this.actingAgentOperationHandoff(actor, operation);
      if (handoff) return { ...item, disposition: 'chickpea_handoff', handoff };
      const policy = classifyManagementOperation(await this.policyFacts(actor, operation, {
        agentCreatedInProposal: operation.kind === 'grant_agent_channel' &&
          proposalAgentIds.has(operation.agentId!),
      }));
      return policy.allowed
        ? undefined
        : { ...item, disposition: 'failed', ...policyRefusal(operation, policy.reason) };
    } catch (error) {
      if (!isExpectedMutationError(error)) throw error;
      return { ...item, disposition: 'failed', ...mutationFailure(error) };
    }
  }

  /**
   * Completes the call a Slack change set holds the rest of once the set is
   * settled: the set's outcomes replace the confirmation, and a retired set's
   * operations fail as stale. Once the set applied, the setup the call held
   * until the approval is issued.
   */
  private async settleChangeSetRequest(
    actor: LiveManagementActor,
    request: ManagementRequestRecord,
  ): Promise<{ result: ManagementApplyResult; deferredSetup: ManagementDeferredSetup[] } | undefined> {
    const outcomes = request.progress.outcomes;
    const at = outcomes.findIndex(({ disposition }) => disposition === 'confirmation_required');
    const proposalId = outcomes[at]?.proposalId;
    const changeSet = proposalId
      ? await this.stores.management.getChangeSetProposal(proposalId)
      : undefined;
    if (changeSet?.requestOperationId !== request.operationId) return undefined;
    let settled: ManagementItemOutcome[];
    const later = outcomes.slice(at + 1);
    const deferredSetup: ManagementDeferredSetup[] = [];
    if (changeSet.status === 'completed' && changeSet.result) {
      settled = changeSet.result.outcomes;
      const applied = new Set([...outcomes.slice(0, at), ...settled].flatMap(({ itemId, disposition }) =>
        disposition === 'applied' ? [itemId] : []));
      for (const [offset, outcome] of later.entries()) {
        if (outcome.code !== 'setup_after_approval') continue;
        const issued = await this.setupAfterApproval(actor, request, outcome.itemId, applied);
        later[offset] = issued.outcome;
        deferredSetup.push(issued.deferred);
      }
    } else if (changeSet.status === 'stale') {
      settled = changeSet.operations.map((operation) => ({
        itemId: operation.itemId,
        operationKind: operation.kind,
        disposition: 'failed',
        ...unappliedReason('proposal_stale'),
      }));
    } else {
      return undefined;
    }
    const result = await this.resultFor(
      request.operationId,
      publicManagementIdempotencyKey(actor, request.idempotencyKey),
      [...outcomes.slice(0, at), ...settled, ...later],
    );
    await this.stores.management.completeRequest(
      request.operationId,
      withoutSetupCapabilities(result),
      this.now(),
    );
    return { result, deferredSetup };
  }

  /**
   * One setup request a Slack call held until the person approved its change
   * set, checked as the call would have checked it and issued for the person.
   */
  private async setupAfterApproval(
    actor: LiveManagementActor,
    request: ManagementRequestRecord,
    itemId: string,
    applied: ReadonlySet<string>,
  ): Promise<{ outcome: ManagementItemOutcome; deferred: ManagementDeferredSetup }> {
    const item = { itemId, operationKind: 'request_setup' as const };
    const notIssued = (
      outcome: ManagementItemOutcome,
    ): { outcome: ManagementItemOutcome; deferred: ManagementDeferredSetup } => ({
      outcome,
      deferred: { kind: 'not_issued', itemId, code: outcome.code ?? outcome.disposition },
    });
    const stored = request.operations.find((operation) => operation.itemId === itemId);
    if (stored?.kind !== 'request_setup') {
      return notIssued({ ...item, disposition: 'failed', code: 'invalid_state' });
    }
    if ((stored.dependsOn ?? []).some((dependency) => !applied.has(dependency))) {
      return notIssued({ ...item, disposition: 'skipped', ...unappliedReason('dependency_not_applied') });
    }
    try {
      const operation = resolveSetupClientReference(stored, agentClientRefs(request.operations));
      const handoff = await this.actingAgentOperationHandoff(actor, operation);
      if (handoff) return notIssued({ ...item, disposition: 'chickpea_handoff', handoff });
      const policy = classifyManagementOperation(await this.policyFacts(actor, operation, {
        operationCount: request.operations.length,
      }));
      if (!policy.allowed) return notIssued({ ...item, disposition: 'failed', ...unappliedReason(policy.reason) });
      if (policy.posture === 'confirmation') {
        return notIssued({
          ...item,
          disposition: 'failed',
          code: policy.reason,
          instruction: policy.reason === 'unchallenged_scope_step_up'
            ? STEP_UP_NEEDS_OWN_APPROVAL
            : SLACK_SETUP_APPROVAL_UNAVAILABLE,
        });
      }
      return await this.approvedSetup(actor, operation);
    } catch (error) {
      if (!isExpectedMutationError(error)) throw error;
      return notIssued({ ...item, disposition: 'failed', ...mutationFailure(error) });
    }
  }

  /**
   * Issues a setup the person's approval let through: a setup the approved
   * call held until then, or one the change set held itself (a step-up adding
   * a scope no refusal named). Its outcome is the call's; the receipt carries
   * its link.
   */
  private async approvedSetup(
    actor: LiveManagementActor,
    operation: Extract<ManagementOperation, { kind: 'request_setup' }>,
  ): Promise<{ outcome: ManagementItemOutcome; deferred: ManagementDeferredSetup }> {
    const item = { itemId: operation.itemId, operationKind: 'request_setup' as const };
    try {
      const setup = await this.issueSetup(actor, operation);
      return {
        outcome: {
          ...item,
          disposition: 'setup_required',
          setupOperationId: setup.record.setupOperationId,
          ...setupDelivery(setup),
        },
        deferred: deferredSetupOf(operation, setup),
      };
    } catch (error) {
      if (!isExpectedMutationError(error)) throw error;
      const outcome: ManagementItemOutcome = { ...item, disposition: 'failed', ...mutationFailure(error) };
      return { outcome, deferred: { kind: 'not_issued', itemId: operation.itemId, code: outcome.code ?? outcome.disposition } };
    }
  }

  /**
   * The preview of the pending change set a confirmation waits on, for the
   * person to read. A replayed Slack call shows it from a later message, which
   * the set then waits on, as a fresh proposal of the same set would.
   */
  private async withChangeSetPreview(
    actor: LiveManagementActor,
    result: ManagementApplyResult,
  ): Promise<ManagementApplyResult> {
    const proposalId = result.outcomes.find(({ disposition }) =>
      disposition === 'confirmation_required')?.proposalId;
    const changeSet = proposalId
      ? await this.stores.management.getChangeSetProposal(proposalId)
      : undefined;
    if (changeSet?.status !== 'pending') return result;
    // An expired confirmation shows nothing to confirm.
    if (this.changeSetExpired(actor, changeSet)) return result;
    const messageTs = actor.origin.kind === 'slack' ? actor.origin.messageTs : undefined;
    const shown = messageTs && changeSet.proposedMessageTs !== messageTs
      ? await this.stores.management.putChangeSetProposal({
          proposalId: changeSet.proposalId,
          organizationId: changeSet.organizationId,
          actorUserId: changeSet.actorUserId,
          actorMembershipId: changeSet.actorMembershipId,
          originKey: changeSet.originKey,
          approvalScopeKey: changeSet.approvalScopeKey,
          idempotencyKey: changeSet.idempotencyKey,
          guideVersion: changeSet.guideVersion,
          authoringReason: changeSet.authoringReason,
          operations: changeSet.operations,
          digest: changeSet.digest,
          preview: changeSet.preview,
          targetRevisions: changeSet.targetRevisions,
          ...(changeSet.requestOperationId !== undefined ? { requestOperationId: changeSet.requestOperationId } : {}),
          proposedMessageTs: messageTs,
          at: this.now(),
        })
      : changeSet;
    return {
      ...result,
      presentation: publicChangeSetProposal(shown).presentation,
      ...(shown.expiresAt === undefined ? {} : {
        confirmation: { expiresAt: shown.expiresAt, preview: publicChangeSetPreview(shown.preview) },
      }),
    };
  }

  /** `skillSourceUrl` is the Source a skill import's preview leads with. */
  async proposeWorkspaceChanges(
    input: ProposeWorkspaceChangesInput,
    skillSourceUrl?: string,
  ): Promise<ProposeWorkspaceChangesResult> {
    const actor = await this.requireLiveActor(input.context);
    if (input.guideVersion !== AGENT_AUTHORING_GUIDE_VERSION) {
      throw new ManagementError(
        'invalid_request',
        `Read ${AGENT_AUTHORING_GUIDE_URI} and use guide version ${AGENT_AUTHORING_GUIDE_VERSION}.`,
      );
    }
    const requestedOperations = validateManagementOperations(input.operations);
    assertBaseAgentCreationContract(requestedOperations);
    if (requestedOperations.some(({ kind }) => kind === 'create_agent')) {
      throw new ManagementError(
        'invalid_request',
        'Create a standalone base Agent with apply_workspace_changes. Agent creation does not require confirmation.',
      );
    }
    if (requestedOperations.some(({ kind }) => kind === 'request_setup')) {
      throw new ManagementError(
        'invalid_request',
        'Prepare connector or repository setup separately after the reviewed Agent change.',
      );
    }
    const operations = requestedOperations;
    const proposal = await this.createChangeSet(actor, operations, {
      idempotencyKey: input.idempotencyKey,
      guideVersion: input.guideVersion,
      authoringReason: input.authoringReason,
      ...(skillSourceUrl === undefined ? {} : { skillSourceUrl }),
    }, async (operation) => {
      if (operations.length !== 1 || operation.kind !== 'update_agent') return;
      const currentAgent = await this.requireEditableAgent(actor, operation.agentId);
      const directSkillChange = reversibleLocalSkillChange(currentAgent, operation.patch);
      if (directSkillChange && await this.requesterAuthorizedSkillChange(
        actor,
        directSkillChange,
        currentAgent,
      )) {
        const actionNoun = directSkillChange.kind === 'remove'
          ? 'removal'
          : directSkillChange.kind === 'enable'
          ? 'enablement'
          : 'disablement';
        throw new ManagementError(
          'invalid_request',
          `Use manage_agent_skill for this explicit reversible skill ${actionNoun}. No proposal was created.`,
        );
      }
    });
    return publicChangeSetProposal(proposal);
  }

  /**
   * Freezes operations into one reviewed change set, which supersedes this
   * requester's older pending one in the same conversation. The Slack host
   * finds it for the Approve card and a typed approval.
   */
  private async createChangeSet(
    actor: LiveManagementActor,
    operations: ManagementOperation[],
    meta: Pick<ProposeWorkspaceChangesInput, 'idempotencyKey' | 'guideVersion' | 'authoringReason'> &
      { requestOperationId?: string; skillSourceUrl?: string; expiresAt?: number },
    checkOperation?: (operation: ManagementOperation) => Promise<void>,
  ): Promise<ManagementChangeSetProposalRecord> {
    const proposalId = `changeset_${this.randomId()}`;
    const targetRevisions: Record<string, number> = {};
    const changes: ManagementChangeSetRecordPreview['changes'] = [];
    const missingSetup: ManagementChangeSetPreview['missingSetup'] = [];
    const readiness = this.requestModelReadiness();
    const proposalAgentIds = new Set(operations.flatMap((operation) =>
      operation.kind === 'create_agent' ? [operation.agent.id] : []
    ));
    for (const operation of operations) {
      const handoff = await this.actingAgentOperationHandoff(actor, operation);
      if (handoff) {
        emitAgentAuthoringOutcome(actor, operations, {
          proposalOutcome: 'denied',
          handoffClass: handoff.target.kind === 'agent' ? 'cross_agent' : 'workspace_authority',
        });
        throw new ChickpeaHandoffRequired(handoff);
      }
      await checkOperation?.(operation);
      const policy = classifyManagementOperation(
        await this.policyFacts(actor, operation, {
          agentCreatedInProposal: operation.kind === 'grant_agent_channel' &&
            proposalAgentIds.has(operation.agentId!),
        }),
      );
      if (!policy.allowed) {
        emitAgentAuthoringOutcome(actor, operations, { proposalOutcome: 'denied' });
        throw new ManagementError('forbidden', 'Current workspace authority does not permit this proposal.');
      }
      if (operation.kind === 'update_agent') await this.requireSlackToolChoiceListed(actor, operation);
      const revisions = await this.targetRevisions(operation);
      for (const [key, revision] of Object.entries(revisions)) {
        const existing = targetRevisions[key];
        if (existing !== undefined && existing !== revision) {
          throw new ManagementError('revision_conflict', 'The proposal has conflicting target revisions.');
        }
        targetRevisions[key] = revision;
      }
      const prepared = await this.preflightProposalItem(actor, operation, proposalId, readiness);
      const statement = await this.changeStatement(actor, operation);
      changes.push({
        itemId: operation.itemId,
        operationKind: operation.kind,
        target: managementPreviewTarget(operation),
        ...(prepared.agentCredentialIncarnation
          ? { agentCredentialIncarnation: prepared.agentCredentialIncarnation }
          : {}),
        ...(prepared.before === undefined ? {} : { before: prepared.before }),
        ...(prepared.intendedAfter === undefined ? {} : { after: prepared.intendedAfter }),
        ...(statement ? { statement } : {}),
      });
      if (operation.kind === 'request_setup') {
        const setup = await this.resolveSetupTarget(actor, operation.target);
        missingSetup.push({
          itemId: operation.itemId,
          kind: operation.target.kind,
          target: setup.target.targetId,
        });
      }
    }
    await this.assertRevisionMap(targetRevisions);
    const preview = boundedChangeSetPreview({
      summary: `${operations.length} reviewed workspace change${operations.length === 1 ? '' : 's'}`,
      ...(actor.origin.kind === 'slack' && actor.origin.publicDocRead ? { publicDocRead: true } : {}),
      changes,
      missingSetup,
    }, operations, meta.skillSourceUrl);
    const at = this.now();
    const proposal = await this.stores.management.putChangeSetProposal({
      proposalId,
      organizationId: actor.organizationId,
      actorUserId: actor.userId,
      actorMembershipId: actor.membershipId,
      originKey: managementActorOriginKey(actor),
      approvalScopeKey: managementApprovalScopeKey(actor),
      idempotencyKey: meta.idempotencyKey,
      guideVersion: meta.guideVersion,
      authoringReason: meta.authoringReason,
      operations,
      digest: managementOperationDigest(operations),
      preview,
      targetRevisions,
      ...(meta.requestOperationId ? { requestOperationId: meta.requestOperationId } : {}),
      ...(actor.origin.kind === 'slack' ? { proposedMessageTs: actor.origin.messageTs } : {}),
      ...(meta.expiresAt === undefined ? {} : { expiresAt: meta.expiresAt }),
      at,
    });
    emitAgentAuthoringOutcome(actor, operations, { proposalOutcome: 'created' });
    return proposal;
  }

  async confirmWorkspaceChange(input: ConfirmWorkspaceChangeInput): Promise<ManagementApplyResult> {
    return await this.withAgentLinks(
      input.context,
      await this.confirmRequestedWorkspaceChange(input),
    );
  }

  private async confirmRequestedWorkspaceChange(
    input: ConfirmWorkspaceChangeInput,
  ): Promise<ManagementApplyResult> {
    const actor = await this.requireLiveActor(input.context);
    if (actor.origin.kind === 'slack' && actor.origin.approvedProposalId !== input.proposalId) {
      throw new ManagementError(
        'forbidden',
        'Only the person can approve this change, by pressing Approve or saying in their own words that they approve it.',
      );
    }
    const changeSet = await this.stores.management.getChangeSetProposal(input.proposalId);
    if (changeSet) {
      try {
        const result = await this.confirmChangeSetProposal(actor, changeSet);
        emitAgentAuthoringOutcome(actor, changeSet.operations, {
          proposalOutcome: authoringProposalOutcome(result),
        });
        // A 5.0 confirmation expires; its result names what the person confirmed.
        return changeSet.expiresAt === undefined
          ? result
          : { ...result, confirmed: { preview: publicChangeSetPreview(changeSet.preview) } };
      } catch (error) {
        emitAgentAuthoringOutcome(actor, changeSet.operations, authoringProposalFailure(error));
        throw error;
      }
    }
    throw new ManagementError('proposal_not_found', 'The confirmation was not found.');
  }

  /** Retires a set read while it waited; one a confirmation claimed since answers from its row, not `error`. */
  private async retireReadChangeSet(
    actor: LiveManagementActor,
    proposalId: string,
    error: unknown,
  ): Promise<ManagementApplyResult> {
    const settled = await this.stores.management.markChangeSetProposalStale(proposalId, this.now(), { from: 'pending' });
    if (settled.status === 'completed' && settled.result) return emitOperationOutcomes(actor.origin.kind, settled.result);
    if (settled.status === 'applying') {
      throw new ManagementError('operation_in_progress', 'The confirmation is already applying.');
    }
    throw error;
  }

  /**
   * Whether a pending set waited past its confirmation. Every 5.0 tool gives
   * the sets it makes a lifetime, and a Slack set has none by design, so an
   * MCP set without one was made by a 4.x tool. Contract 5.0.0 removed the
   * tool that confirmed it, so it expired with them.
   */
  private changeSetExpired(
    actor: LiveManagementActor,
    changeSet: Pick<ManagementChangeSetProposalRecord, 'expiresAt'>,
  ): boolean {
    return changeSet.expiresAt === undefined ? actor.origin.kind === 'mcp' : this.now() >= changeSet.expiresAt;
  }

  private async confirmChangeSetProposal(
    actor: LiveManagementActor,
    existing: ManagementChangeSetProposalRecord,
  ): Promise<ManagementApplyResult> {
    // A proposal made in a web conversation is claimed with its generation checked, or not at all.
    const conversation = webProposalConversation(actor.origin, existing.approvalScopeKey);
    const claims: ProposalClaims = conversation
      ? (await import('./web-proposal-claim.ts')).webProposalClaims(this.stores.management, conversation)
      : {
          claim: (input) => this.stores.management.claimChangeSetProposal(input),
          reclaim: (input) => this.stores.management.reclaimChangeSetProposal(input),
        };
    this.assertProposalBinding(actor, existing);
    if (existing.status === 'completed' && existing.result) {
      return emitOperationOutcomes(actor.origin.kind, existing.result);
    }
    // Retired: kept as it was, or replaced. Whatever changed since, it never applies.
    if (existing.status === 'stale') {
      throw new ManagementError('proposal_stale', 'The confirmation is no longer available.');
    }
    // Only a pending set expires; a completed one replays above.
    if (existing.status === 'pending' && this.changeSetExpired(actor, existing)) {
      throw new ManagementError('proposal_expired', 'This confirmation expired, so nothing changed.');
    }
    if (managementOperationDigest(existing.operations) !== existing.digest) {
      const error = new ManagementError('proposal_stale', 'The reviewed change set no longer matches its digest.');
      // A claim whose lease ran out has no applier left to protect, and recovery never reaches a set whose digest fails.
      if (existing.status === 'applying' && this.now() - existing.updatedAt >= MANAGEMENT_CHANGE_SET_APPLY_LEASE_MS) {
        await this.stores.management.markChangeSetProposalStale(existing.proposalId, this.now());
        throw error;
      }
      return await this.retireReadChangeSet(actor, existing.proposalId, error);
    }
    let proposal = existing;
    let recovered = false;
    // The frozen preview keeps no inverse; the recheck before the claim derives it from the same state.
    const rechecked = new Map<string, ManagementPreparedItem>();
    if (proposal.status === 'applying') {
      if (this.now() - proposal.updatedAt < MANAGEMENT_CHANGE_SET_APPLY_LEASE_MS) {
        throw new ManagementError('operation_in_progress', 'The confirmation is already applying.');
      }
      proposal = await claims.reclaim({
        proposalId: proposal.proposalId,
        organizationId: actor.organizationId,
        actorUserId: actor.userId,
        actorMembershipId: actor.membershipId,
        originKey: managementActorOriginKey(actor),
        approvalScopeKey: managementApprovalScopeKey(actor),
        expectedUpdatedAt: proposal.updatedAt,
        at: this.now(),
      });
      recovered = true;
    } else {
      try {
        const proposalAgentIds = new Set(proposal.operations.flatMap((operation) =>
          operation.kind === 'create_agent' ? [operation.agent.id] : []
        ));
        const readiness = this.requestModelReadiness();
        for (const operation of proposal.operations) {
          const handoff = await this.actingAgentOperationHandoff(actor, operation);
          if (handoff) throw new ChickpeaHandoffRequired(handoff);
          const policy = classifyManagementOperation(
            await this.policyFacts(actor, operation, {
              agentCreatedInProposal: operation.kind === 'grant_agent_channel' &&
                proposalAgentIds.has(operation.agentId!),
            }),
          );
          if (!policy.allowed) {
            throw new ManagementError('forbidden', 'Current workspace authority no longer permits this confirmation.');
          }
          const currentPrepared = await this.preflightProposalItem(
            actor,
            operation,
            proposal.proposalId,
            readiness,
          );
          assertPreparedAgentIdentity(
            changeSetPreparedItem(proposal, operation),
            currentPrepared,
          );
          await this.assertReviewedAgentReach(operation, proposal.targetRevisions);
          rechecked.set(operation.itemId, currentPrepared);
        }
        await this.assertRevisionMap(proposal.targetRevisions);
      } catch (error) {
        if (invalidatesChangeSetProposal(error)) {
          return await this.retireReadChangeSet(actor, proposal.proposalId, error);
        }
        throw error;
      }
      proposal = await claims.claim({
        proposalId: proposal.proposalId,
        organizationId: actor.organizationId,
        actorUserId: actor.userId,
        actorMembershipId: actor.membershipId,
        originKey: managementActorOriginKey(actor),
        approvalScopeKey: managementApprovalScopeKey(actor),
        at: this.now(),
      });
      if (proposal.status === 'completed' && proposal.result) {
        return emitOperationOutcomes(actor.origin.kind, proposal.result);
      }
    }

    const outcomes: ManagementItemOutcome[] = [...proposal.result?.outcomes ?? []];
    if (!outcomes.every((outcome, index) =>
      outcome.itemId === proposal.operations[index]?.itemId)) {
      await this.stores.management.markChangeSetProposalStale(proposal.proposalId, this.now());
      throw new ManagementError('proposal_stale', 'The saved confirmation progress is invalid.');
    }
    // The one-change rule covers the whole call, so an undo of the held item alone is not offered
    // when the call also changed something else.
    const callOperations = proposal.requestOperationId
      ? (await this.stores.management.getRequest(proposal.requestOperationId))?.operations ?? []
      : proposal.operations;
    const progressEffectiveRevision = proposal.result?.effectiveRevision ?? await this.effectiveRevision();
    const approvedSetups: ManagementDeferredSetup[] = [];
    for (let index = outcomes.length; index < proposal.operations.length; index += 1) {
      const operation = proposal.operations[index]!;
      const dependencyFailed = (operation.dependsOn ?? []).some((itemId) =>
        outcomes.find((outcome) => outcome.itemId === itemId)?.disposition !== 'applied');
      if (dependencyFailed) {
        outcomes.push({
          itemId: operation.itemId,
          operationKind: operation.kind,
          disposition: 'skipped',
          ...unappliedReason('dependency_not_applied'),
        });
      } else {
        let mutation = recovered
          ? await this.reconcileChangeSetOperation(actor, proposal, operation).catch((error) => {
              if (error instanceof ManagementError && error.code === 'revision_conflict') {
                return undefined;
              }
              throw error;
            })
          : undefined;
        let recoveryDenied = false;
        if (recovered && !mutation) {
          try {
            await this.assertChangeSetResumeAuthority(actor, operation);
          } catch (error) {
            if (outcomes.length === 0) {
              if (invalidatesChangeSetProposal(error)) {
                await this.stores.management.markChangeSetProposalStale(
                  proposal.proposalId,
                  this.now(),
                );
              }
              throw error;
            }
            outcomes.push({
              itemId: operation.itemId,
              operationKind: operation.kind,
              disposition: 'failed',
              ...mutationFailure(error),
            });
            recoveryDenied = true;
          }
        }
        if (!recoveryDenied && operation.kind === 'request_setup') {
          // A change set holds a setup only for a step-up adding a scope no refusal named: approving it issues the link.
          // Any other setup in a set was never shown for what it is, so it is not issued.
          const issued = operation.target.kind === 'mcp_connection' && operation.target.addScopes
            ? await this.approvedSetup(actor, operation)
            : {
                outcome: { itemId: operation.itemId, operationKind: operation.kind, disposition: 'failed' as const, code: 'invalid_state' },
                deferred: { kind: 'not_issued' as const, itemId: operation.itemId, code: 'invalid_state' },
              };
          outcomes.push(issued.outcome);
          approvedSetups.push(issued.deferred);
        } else if (!recoveryDenied) {
          try {
            mutation ??= await this.executeChangeSetOperation(
              actor,
              proposal,
              operation,
              rechecked.get(operation.itemId)?.inverse,
            );
            const applied = appliedOutcome(operation, mutation);
            if (await this.offerUndo(
              actor,
              proposal.requestOperationId ?? proposal.proposalId,
              callOperations,
              mutation,
            )) {
              applied.undoAvailable = true;
            }
            outcomes.push(applied);
          } catch (error) {
            const reconciled = await this.reconcileChangeSetOperation(
              actor,
              proposal,
              operation,
            ).catch(() => undefined);
            outcomes.push(reconciled
              ? appliedOutcome(operation, reconciled)
              : {
                  itemId: operation.itemId,
                  operationKind: operation.kind,
                  disposition: 'failed',
                  ...mutationFailure(error),
                  // As an immediate apply does: a write rule's refusal is written for the person.
                  ...(error instanceof AgentWriteRuleError ? { warning: error.message } : {}),
                });
          }
        }
      }
      const progress = await this.resultFor(
        proposal.proposalId,
        `confirmation:${proposal.proposalId}`,
        outcomes,
        progressEffectiveRevision,
      );
      proposal = await this.stores.management.saveChangeSetProposalProgress(
        proposal.proposalId,
        withoutSetupCapabilities(progress),
        proposal.updatedAt,
        this.now(),
      );
    }
    const result = await this.resultFor(
      proposal.proposalId,
      `confirmation:${proposal.proposalId}`,
      outcomes,
    );
    await this.stores.management.completeChangeSetProposal(
      proposal.proposalId,
      withoutSetupCapabilities(result),
      this.now(),
      proposal.updatedAt,
    );
    const requested = proposal.requestOperationId
      ? await this.settleApprovedRequest(actor, proposal.requestOperationId)
      : [];
    const afterApproval = requested.length > 0 || actor.origin.kind !== 'slack'
      ? requested
      : await (await import('./slack-key-setup.ts')).keySetupsAfterApproval(
        { ...proposal, status: 'completed', result },
        (operation) => this.immediateSetup(actor, operation),
      );
    const deferredSetup = [...approvedSetups, ...afterApproval];
    return emitOperationOutcomes(
      actor.origin.kind,
      deferredSetup.length > 0 ? { ...result, deferredSetup } : result,
    );
  }

  /**
   * Settles the call an applied change set came from and returns the setup
   * it held until the approval. The approval has applied either way: a call
   * that fails to settle here settles when it is next read.
   */
  private async settleApprovedRequest(
    actor: LiveManagementActor,
    requestOperationId: string,
  ): Promise<ManagementDeferredSetup[]> {
    try {
      const request = await this.stores.management.getRequest(requestOperationId);
      if (request?.status !== 'applying') return [];
      return (await this.settleChangeSetRequest(actor, request))?.deferredSetup ?? [];
    } catch {
      console.warn('[chickpea:management] the approved call will settle when it is next read');
      return [];
    }
  }

  private async executeChangeSetOperation(
    actor: LiveManagementActor,
    proposal: ManagementChangeSetProposalRecord,
    operation: ManagementOperation,
    inverse: ManagementOperation | undefined,
  ): Promise<ImmediateMutation> {
    const reconciled = await this.reconcileChangeSetOperation(actor, proposal, operation);
    if (reconciled) return reconciled;
    const prepared = changeSetPreparedItem(proposal, operation);
    if (canExecuteImmediately(operation)) {
      return this.executeImmediate(
        actor,
        proposal.proposalId,
        operation,
        inverse ? { ...prepared, inverse } : prepared,
      );
    }
    return this.executeConfirmed(actor, operation, proposal.proposalId, prepared);
  }

  private async reconcileChangeSetOperation(
    actor: LiveManagementActor,
    proposal: ManagementChangeSetProposalRecord,
    operation: ManagementOperation,
  ): Promise<ImmediateMutation | undefined> {
    const prepared = changeSetPreparedItem(proposal, operation);
    await this.assertPreparedAgentExists(prepared, operation.kind === 'delete_agent');
    const preparedResult = await this.reconcilePrepared(actor, prepared, proposal.proposalId);
    if (preparedResult) return preparedResult;
    const changed = await this.reconcileChangeSetConfirmedOperation(actor, operation);
    return changed ? mutationForChanged(changed) : undefined;
  }

  private async assertPreparedAgentExists(
    prepared: ManagementPreparedItem,
    allowMissing: boolean,
  ): Promise<void> {
    const expected = prepared.agentCredentialIncarnation;
    const agentId = preparedAgentId(prepared.operation);
    if (!agentId) return;
    if (!expected) {
      throw new ManagementError('proposal_stale', 'The reviewed Agent identity is unavailable.');
    }
    const current = await optionalAgent(this.stores.config, agentId);
    if (!current && allowMissing) return;
    if (!current || current.credentialIncarnation !== expected) {
      throw new ManagementError('revision_conflict', 'The Agent identity changed. Review the change again.');
    }
  }

  private async reconcileChangeSetConfirmedOperation(
    actor: LiveManagementActor,
    operation: ManagementOperation,
  ): Promise<ManagementObjectRef[] | undefined> {
    if (operation.kind === 'delete_agent') {
      return await optionalAgent(this.stores.config, operation.agentId)
        ? undefined
        : [{ kind: 'agent', id: operation.agentId }];
    }
    if (operation.kind === 'archive_agent') {
      const current = await optionalAgent(this.stores.config, operation.agentId);
      return current?.lifecycle === 'archived'
        ? [{ kind: 'agent', id: current.id, revision: current.revision }]
        : undefined;
    }
    if (operation.kind === 'restore_agent') {
      const current = await optionalAgent(this.stores.config, operation.agentId);
      const presenceSettled = current?.slackPresence?.desiredState === 'active' &&
        (current.slackPresence.health === 'healthy' || current.slackPresence.health === 'unpublished');
      return current && current.lifecycle !== 'archived' && presenceSettled
        ? [{ kind: 'agent', id: current.id, revision: current.revision }]
        : undefined;
    }
    if (operation.kind === 'grant_agent_channel') {
      const current = (await this.stores.config.listAgentChannelGrants(
        operation.workspaceId,
        operation.channelId,
      )).find((grant) => grant.agentId === operation.agentId);
      return current?.status === 'active' && current.createdByMembershipId === actor.membershipId
        ? mutationForGrant(current).changed
        : undefined;
    }
    if (operation.kind === 'revoke_agent_channel') {
      const current = (await this.stores.config.listAgentChannelGrants(
        operation.workspaceId,
        operation.channelId,
      )).find((grant) => grant.agentId === operation.agentId);
      return current ? undefined : [{
        kind: 'channel_grant',
        id: grantKey(operation.workspaceId, operation.channelId, operation.agentId),
        revision: 0,
      }];
    }
    if (operation.kind === 'update_member') {
      // The revoke after the write may not have run, so a membership that
      // already holds an access-ending status is not yet applied.
      if (removesMemberAccess(operation.status)) return undefined;
      const membership = await this.stores.identity.getMembership(operation.membershipId);
      return membership && (!operation.role || membership.role === operation.role) &&
        (!operation.status || membership.status === operation.status)
        ? [{ kind: 'membership', id: membership.id, revision: membershipRevision(membership) }]
        : undefined;
    }
    if (operation.kind === 'disconnect_connection') {
      // The proposal named a connection on this Agent, so one no longer there was disconnected.
      const gone = await this.agentConnectionTarget(actor, operation).then(() => false, (error: unknown) => {
        if (error instanceof ManagementError && error.code === 'invalid_request') return true;
        throw error;
      });
      return gone ? [{ kind: 'agent', id: operation.agentId }] : undefined;
    }
    if (operation.kind === 'remove_website_login') {
      const agent = await optionalAgent(this.stores.config, operation.agentId);
      return agent?.websiteLogins?.some(({ loginId }) => loginId === operation.loginId) !== false
        ? undefined
        : [{ kind: 'agent', id: agent.id, revision: agent.revision }];
    }
    if (operation.kind === 'remove_provider_credential') {
      const source = await this.stores.providerCredentialSource?.(operation.providerId) ?? 'missing';
      return source === 'missing'
        ? [{ kind: 'provider', id: operation.providerId, revision: providerRevision(source) }]
        : undefined;
    }
    if (operation.kind === 'delete_routine') {
      const routine = await this.stores.routines?.getRoutine(operation.routineId);
      return routine && routine.deletedAt !== null
        ? [{ kind: 'routine', id: routine.id, revision: routine.version }]
        : undefined;
    }
    return undefined;
  }

  private async assertChangeSetResumeAuthority(
    actor: LiveManagementActor,
    operation: ManagementOperation,
  ): Promise<void> {
    const handoff = await this.actingAgentOperationHandoff(actor, operation);
    if (handoff) throw new ChickpeaHandoffRequired(handoff);
    if (operation.kind === 'update_member') {
      if (actor.role !== 'owner') {
        throw new ManagementError('forbidden', 'Current workspace authority no longer permits this confirmation.');
      }
      return;
    }
    if (operation.kind === 'admin_change') {
      this.requireAdministrationActor(actor, operation.change);
      return;
    }
    if (operation.kind === 'remove_provider_credential' || operation.kind === 'set_workspace_model' ||
        (operation.kind === 'put_channel' && channelChangeNeedsAdmin(
          operation.channel.lifecycle,
          (await this.stores.config.getChannel(
            operation.channel.workspaceId,
            operation.channel.channelId,
          ))?.lifecycle,
        ))) {
      if (actor.role === 'member') {
        throw new ManagementError('forbidden', 'Current workspace authority no longer permits this confirmation.');
      }
      return;
    }
    let agentId: string | undefined;
    if (operation.kind === 'update_agent' || operation.kind === 'delete_agent' ||
        operation.kind === 'archive_agent' || operation.kind === 'restore_agent' ||
        operation.kind === 'update_agent_memory' || operation.kind === 'disconnect_connection' ||
        operation.kind === 'remove_website_login' || operation.kind === 'set_agent_image_model') {
      agentId = operation.agentId;
    } else if (operation.kind === 'grant_agent_channel' ||
        operation.kind === 'revoke_agent_channel' || operation.kind === 'save_routine') {
      agentId = operation.agentId;
    } else if (operation.kind === 'request_setup' && operation.target.kind !== 'provider_credential') {
      agentId = operation.target.agentId;
    } else if (operation.kind === 'control_routine' || operation.kind === 'run_routine' ||
        operation.kind === 'delete_routine') {
      agentId = (await this.stores.config.getAgentScheduleReference(operation.routineId))?.agentId;
      if (!agentId) {
        throw new ManagementError('forbidden', 'Current workspace authority no longer permits this confirmation.');
      }
    }
    if (!agentId) return;
    const agent = await optionalAgent(this.stores.config, agentId);
    if (!agent || !this.actorCanEditAgent(actor, agent)) {
      throw new ManagementError('forbidden', 'Current workspace authority no longer permits this confirmation.');
    }
  }

  /**
   * One change applied on its own, other than a creation, can be undone while
   * its target still holds what the change left.
   */
  private async offerUndo(
    actor: LiveManagementActor,
    operationId: string,
    operations: readonly ManagementOperation[],
    mutation: ImmediateMutation,
  ): Promise<boolean> {
    if (operations.length !== 1 || operations[0]!.kind === 'create_agent' || !mutation.inverse) {
      return false;
    }
    await this.stores.management.putUndo({
      operationId,
      organizationId: actor.organizationId,
      actorUserId: actor.userId,
      actorMembershipId: actor.membershipId,
      ...(actor.origin.kind === 'mcp' ? { appKey: managementOriginKey(actor.origin) } : {}),
      inverse: mutation.inverse,
      resultingRevisions: mutation.resultingRevisions,
      ...(mutation.agentConfigurationDigest ? { agentConfigurationDigest: mutation.agentConfigurationDigest } : {}),
      status: 'available',
      createdAt: this.now(),
      updatedAt: this.now(),
    });
    return true;
  }

  /** A confirmed change's undo belongs to its call, so its confirmation ID finds it too. */
  private async findUndo(operationId: string): Promise<ManagementUndoRecord | undefined> {
    const undo = await this.stores.management.getUndo(operationId);
    if (undo) return undo;
    const changeSet = await this.stores.management.getChangeSetProposal(operationId);
    return changeSet?.requestOperationId
      ? this.stores.management.getUndo(changeSet.requestOperationId)
      : undefined;
  }

  async undoWorkspaceChange(input: UndoWorkspaceChangeInput): Promise<ManagementApplyResult> {
    const actor = await this.requireLiveActor(input.context);
    const undo = await this.findUndo(input.operationId);
    // Bound to the person and their membership, and an MCP app's change to that app over MCP, like a
    // confirmation. Slack and a trusted connector still undo the person's changes from another door.
    const bound = undo && undo.organizationId === actor.organizationId && undo.actorUserId === actor.userId &&
      (undo.actorMembershipId ?? actor.membershipId) === actor.membershipId &&
      (undo.appKey === undefined || actor.origin.kind !== 'mcp' || undo.appKey === managementOriginKey(actor.origin));
    // A used undo answers only a retry of the request that used it, which replays.
    const retried = bound && undo.status === 'consumed' ? await this.undoRequest(actor, undo, input.idempotencyKey) : undefined;
    if (!bound || (undo.status !== 'available' && !retried)) {
      throw new ManagementError('undo_unavailable', 'No undo action is available.');
    }
    const operations = retried?.operations ?? [await this.currentUndoInverse(undo)];
    const result = requireManagementApplyResult(await this.applyWorkspaceChanges({
      context: input.context,
      idempotencyKey: input.idempotencyKey,
      operations,
      ...(input.undoOperationId ? { operationId: input.undoOperationId } : {}),
      ...(input.confirmationLifetimeMs === undefined ? {} : { confirmationLifetimeMs: input.confirmationLifetimeMs }),
      ...(requesterExplicitlyRequestsUndo(requestAddressedHere(actor))
        ? {
            approvalBasis: 'explicit_requester_command' as const,
            trustedReversibleOperationIds: operations.map(({ itemId }) => itemId),
          }
        : {}),
    }));
    // Over MCP the confirmation is the one way to finish an undo, so proposing the reverse uses it up.
    // In Slack a newer undo replaces a pending one, as any newer proposal does.
    const used = result.status === 'completed' ||
      (result.status === 'confirmation_required' && actor.origin.kind === 'mcp');
    if (!retried && used) {
      await this.stores.management.consumeUndo(undo.operationId, this.now(), result.operationId);
    }
    return result.links ? result : await this.withAgentLinks(input.context, result);
  }

  private async undoRequest(
    actor: LiveManagementActor,
    undo: ManagementUndoRecord,
    idempotencyKey: string,
  ): Promise<ManagementRequestRecord | undefined> {
    const request = undo.consumedBy ? await this.stores.management.getRequest(undo.consumedBy) : undefined;
    return request?.actorMembershipId === actor.membershipId && request.originKey === managementActorOriginKey(actor) &&
      request.idempotencyKey === managementStorageIdempotencyKey(actor, idempotencyKey) ? request : undefined;
  }

  private async currentUndoInverse(undo: ManagementUndoRecord): Promise<ManagementOperation> {
    const { inverse } = undo;
    if ((inverse.kind !== 'update_agent' && inverse.kind !== 'set_agent_image_model') ||
        undo.agentConfigurationDigest === undefined) {
      await this.assertRevisionMap(undo.resultingRevisions);
      return inverse;
    }
    const [agent, imageModel] = await Promise.all([
      optionalAgent(this.stores.config, inverse.agentId),
      // The pin lives in the role table, outside the Agent row the digest covers.
      inverse.kind === 'set_agent_image_model'
        ? this.stores.config.getAgentModelRole(inverse.agentId, 'image').then((role) => role?.modelId ?? null)
        : undefined,
    ]);
    if (!agent || agentConfigurationDigest(agent, imageModel) !== undo.agentConfigurationDigest) {
      throw new ManagementError('proposal_stale', 'The proposed target changed.');
    }
    return { ...inverse, expectedRevision: agent.revision };
  }

  async getOperation(
    context: ApplyWorkspaceChangesInput['context'],
    operationId: string,
  ): Promise<ManagementOperationResult | undefined> {
    const actor = await this.requireLiveActor(context);
    const request = await this.stores.management.getRequest(operationId);
    if (request) {
      if (request.organizationId !== actor.organizationId || request.actorUserId !== actor.userId ||
          request.actorMembershipId !== actor.membershipId ||
          request.originKey !== managementActorOriginKey(actor)) {
        throw new ManagementError('operation_not_found', 'The management operation was not found.');
      }
      return request.result;
    }
    const changeSet = await this.stores.management.getChangeSetProposal(operationId);
    if (changeSet) {
      if (changeSet.organizationId !== actor.organizationId ||
          changeSet.actorUserId !== actor.userId ||
          changeSet.actorMembershipId !== actor.membershipId ||
          changeSet.approvalScopeKey !== managementApprovalScopeKey(actor)) {
        throw new ManagementError('operation_not_found', 'The management operation was not found.');
      }
      return changeSet.result;
    }
    const setup = await this.stores.management.getSetup(operationId, this.now());
    if (!setup || setup.organizationId !== actor.organizationId || setup.actorUserId !== actor.userId ||
        setup.actorMembershipId !== actor.membershipId ||
        managementOriginKey(setup.origin) !== managementOriginKey(actor.origin) ||
        (actor.actingAgentId &&
          (setup.origin.kind !== 'slack' || setup.origin.agentId !== actor.actingAgentId))) {
      throw new ManagementError('operation_not_found', 'The management operation was not found.');
    }
    return this.setupPublicStatus(setup);
  }

  /** A live caller's test runs, where this deployment serves them (management/mcp-v5/test-runs.ts). */
  async testRunStore(context: ManagementActorContext): Promise<TestRunStore | undefined> {
    await this.requireLiveActor(context);
    return this.stores.testRuns;
  }

  /**
   * For list_agent_runs and get_agent_run, once the caller is live: run
   * history's sources, the caller's Slack user, and Slack's current facts for
   * a Channel, undefined when Slack cannot say. The facts are read as
   * Chickpea's own app, never an Agent's: only Chickpea's app subscribes to
   * Channel messages (`message.channels`, `message.groups`), so only while it
   * is in a Channel do Slack's deletions reach the thread record. Which runs
   * the caller may see, the tool decides on every call. Undefined where this
   * deployment keeps no run history.
   */
  async runHistory(context: ManagementActorContext): Promise<{
    sources: RunHistorySources;
    slackUserId?: string;
    slackChannel(channelId: string): Promise<SlackChannel | undefined>;
    /** A workspace member's display name by Slack user id; undefined for anyone not a member here. */
    memberName(slackUserId: string): Promise<string | undefined>;
    /** Whether the caller may chat with the Agent in Admin now (the web chat rule). Never true when Slack cannot say. */
    mayChat(agentId: string): Promise<boolean>;
  } | undefined> {
    await this.requireLiveActor(context);
    const sources = await this.stores.runHistory?.();
    if (!sources) return undefined;
    const user = await this.stores.identity.getUser(context.userId);
    return {
      sources,
      ...(user?.slackUserId ? { slackUserId: user.slackUserId } : {}),
      slackChannel: this.channelReader(user?.slackTeamId),
      memberName: async (slackUserId) => {
        if (!user?.slackTeamId) return undefined;
        const found = await this.stores.identity.resolveSlackIdentity(user.slackTeamId, slackUserId).catch(() => undefined);
        return found?.user.displayName?.trim() || undefined;
      },
      mayChat: async (agentId) => {
        if (!user?.slackTeamId || !user.slackUserId) return false;
        const { resolveWebChatAccess } = await import('../web-chat/access.ts');
        return await resolveWebChatAccess({
          workspaceId: user.slackTeamId,
          agentId,
          membershipId: context.membershipId,
          slackUserId: user.slackUserId,
          identity: this.stores.identity,
          slackMember: this.stores.slackMember ?? (async () => { throw new Error('Slack is not connected.'); }),
          config: this.stores.config,
          placementFacts: await this.slackFactsFor(user.slackTeamId),
        }) === 'allowed';
      },
    };
  }

  /** As runHistory, for the Work Board's tools (mcp-v5/board.ts), which decide what each call shows. */
  async workBoard(context: ManagementActorContext) {
    const { role } = await this.requireLiveActor(context, { cleanupRetention: false });
    const user = await this.stores.identity.getUser(context.userId);
    return this.stores.board && { board: this.stores.board, role, user, slackChannel: this.channelReader(user?.slackTeamId) };
  }

  private channelReader(teamId: string | undefined) {
    let facts: Promise<PrivateAgentPlacementFacts> | undefined;
    return async (channelId: string): Promise<SlackChannel | undefined> => {
      if (!teamId) return undefined;
      facts ??= this.slackFactsFor(teamId).then(oneLookupPerChannel);
      return (await facts).lookupChannel(channelId).catch(() => undefined);
    };
  }

  /** Record the binding edit under the same actor and key as other update_connection calls. */
  async replaceManagedTools(context: ManagementActorContext, input: {
    operationId: string;
    idempotencyKey: string;
    agentId: string;
    connectionAccountId: string;
    expectedRevision: number;
    expectedCapabilities: readonly string[];
    allowedCapabilities: string[];
  }): Promise<void> {
    const { actor, agent, stores } = await this.agentReader(context, input.agentId);
    if (!stores.connectionAccounts) throw new ManagementError('invalid_request', 'Connection changes are unavailable in this workspace.');
    const { operationId, idempotencyKey, ...selection } = input;
    const accounts = stores.connectionAccounts;
    await this.recordDirectEdit({ actor, agent, operationId, idempotencyKey, itemId: 'managed-tools' }, async () => {
      const { account } = await accounts.setManagedCapabilities({
        ...selection, principal: managementActorPrincipal(actor),
      });
      return { kind: 'connection', id: account.id, revision: account.revision };
    });
  }

  private requireAdministrationActor(actor: LiveManagementActor, change: Extract<ManagementOperation, { kind: 'admin_change' }>['change']) {
    if (actor.origin.kind !== 'mcp' || isUserAgentScoped(actor) ||
        (change.kind !== 'agent_setup' && !permissionForRole(actor.role).has('admin.configure'))) {
      throw new ManagementError('forbidden', 'Only Owners and Admins can manage workspace settings.');
    }
  }

  private async administration(actor: LiveManagementActor, operation: Extract<ManagementOperation, { kind: 'admin_change' }>) {
    this.requireAdministrationActor(actor, operation.change);
    return (await import('./administration.ts')).prepareAdministration(this.stores, actor, operation);
  }

  async settingsReader(context: ManagementActorContext) {
    const actor = await this.requireLiveActor(context);
    if (isUserAgentScoped(actor) || !permissionForRole(actor.role).has('admin.configure')) {
      throw new ManagementError('forbidden', 'Only Owners and Admins can manage workspace settings.');
    }
    return { actor, stores: this.stores };
  }

  /** Reserve the same per-actor retry key as a proposed change, without storing credentials or resource choices. */
  async recordDirectEdit(
    { actor, agent, operationId, idempotencyKey, itemId }: {
      actor: LiveManagementActor;
      agent?: CustomAgentConfig;
      operationId: string;
      idempotencyKey: string;
      itemId: string;
    },
    apply: () => Promise<ManagementObjectRef & { slackRetryFailed?: boolean }>,
  ): Promise<ManagementApplyResult> {
    const { management } = this.stores;
    const reservation = await management.reserveRequest({
      operationId, organizationId: actor.organizationId, actorUserId: actor.userId, actorMembershipId: actor.membershipId,
      originKey: managementActorOriginKey(actor), idempotencyKey: managementStorageIdempotencyKey(actor, idempotencyKey),
      digest: operationId,
      operations: agent ? [{ itemId, kind: 'update_agent', agentId: agent.id, expectedRevision: agent.revision, patch: {} }] : [],
      at: this.now(),
    });
    if (!reservation.created) {
      if (reservation.request.result?.status === 'completed') return reservation.request.result;
      if (reservation.request.status === 'failed') {
        throw new ManagementError('idempotency_conflict', 'This attempt failed. Read the current settings and use a new retry key.');
      }
      throw new ManagementError('operation_in_progress', 'Read the current settings again before retrying.');
    }
    try {
      const { slackRetryFailed, ...changed } = await apply();
      const result: ManagementApplyResult = {
        operationId, idempotencyKey, status: 'completed', activation: 'next_turn',
        outcomes: agent ? [{ itemId, operationKind: 'update_agent', disposition: 'applied', changed: [changed] }] : [],
        ...(changed.kind === 'provider' && (changed.id === 'openrouter' || changed.id === 'workers-ai')
          ? { receiptMetadata: { modelPreferences: changed.id } } : {}),
        ...(slackRetryFailed ? { receiptMetadata: { slackRetryFailed } } : {}),
        effectiveRevision: await this.effectiveRevision(),
      };
      await management.completeRequest(operationId, result, this.now());
      return result;
    } catch (error) {
      await management.failRequest(operationId, this.now());
      throw error;
    }
  }

  /** For explain_agent and check_agent; hands out the stores only after the edit-authority check. */
  async agentReader(context: ManagementActorContext, agentId: string) {
    const actor = await this.requireLiveActor(context);
    return { actor, agent: await this.requireEditableAgent(actor, agentId), stores: this.stores };
  }

  async triggerAccess(context: ManagementActorContext, agentId: string) {
    const { actor, agent, stores } = await this.agentReader(context, agentId);
    if (!stores.routines || !stores.triggerTransport) return undefined;
    const user = await stores.identity.getUser(actor.userId);
    const organization = await stores.identity.getOrganization();
    if (!user?.slackUserId || !user.slackTeamId || organization?.id !== actor.organizationId || user.slackTeamId !== organization.slackTeamId) {
      throw new ManagementError('forbidden', 'A Slack account in this workspace is required.');
    }
    const { triggerAvailability } = await import('../events/trigger-management.ts');
    return {
      surface: 'mcp' as const, principal: managementActorPrincipal(actor), agent,
      who: { slackTeamId: user.slackTeamId, slackUserId: user.slackUserId },
      config: stores.config as ConfigStore, identity: stores.identity as IdentityStore,
      routines: stores.routines, transport: stores.triggerTransport, env: stores.env,
      available: triggerAvailability(stores.env, await this.isRoutineSchedulingAvailable()),
    };
  }

  /**
   * For list_agents: the stored GitHub connection, as check_agent reads it,
   * or undefined where this deployment keeps no settings. A read that fails
   * counts as no connection, as it does in check_agent.
   */
  async githubConnection(context: ManagementActorContext): Promise<GithubConnection | undefined> {
    await this.requireLiveActor(context, { cleanupRetention: false });
    if (!this.stores.settings) return undefined;
    return getGithubConnection(this.stores.settings, this.stores.env).catch((): GithubConnection => ({ mode: 'none' }));
  }

  async repositoryAccounts(context: ManagementActorContext): Promise<Array<{ id: number; accountLogin: string }>> {
    const connection = await this.githubConnection(context);
    if (connection?.mode !== 'app') return [];
    const { listInstallations } = await import('../config/github-app.ts');
    return listInstallations(connection);
  }

  private async generatedAvatarSeeds(): Promise<string[]> {
    return (await this.stores.config.listUserAgents()).flatMap((agent) => {
      const avatar = agent.slackPresence?.avatar;
      return avatar?.kind === 'generated' ? [avatar.seed ?? agent.id] : [];
    });
  }

  /** The seeds of the default avatars in use, as creation counts them. */
  async agentAvatarSeeds(context: ManagementActorContext): Promise<string[]> {
    await this.requireLiveActor(context);
    return await this.generatedAvatarSeeds();
  }

  /**
   * The person's "keep it as it is": a pending confirmation is retired, as a
   * Slack decline retires one, so its token never applies. Only a set that
   * still waits is retired, in one store write, so a confirmation that
   * claimed it first is never cut off mid-apply: one applying refuses, and
   * one applied returns its result. A retired one returns nothing again.
   */
  async declineWorkspaceChange(input: ConfirmWorkspaceChangeInput): Promise<ManagementApplyResult | undefined> {
    const actor = await this.requireLiveActor(input.context);
    const proposal = await this.stores.management.getChangeSetProposal(input.proposalId);
    if (!proposal) throw new ManagementError('proposal_not_found', 'The confirmation was not found.');
    this.assertProposalBinding(actor, proposal);
    const settled = proposal.status === 'pending'
      ? await this.stores.management.markChangeSetProposalStale(proposal.proposalId, this.now(), { from: 'pending' })
      : proposal;
    if (settled.status === 'completed' && settled.result) return settled.result;
    if (settled.status === 'applying') {
      throw new ManagementError('operation_in_progress', 'The confirmation is already applying.');
    }
    return undefined;
  }

  /**
   * Where one confirmation stands, for its own person only: whether a card
   * that mounts again can still confirm or keep it. A claim whose lease ran
   * out waits for a confirm to finish it, so it reads as pending. A set that
   * completed with nothing applied, or was retired, can no longer apply.
   * Reads only.
   */
  async workspaceChangeStanding(
    input: ConfirmWorkspaceChangeInput,
  ): Promise<'pending' | 'applied' | 'cancelled' | 'expired'> {
    const actor = await this.requireLiveActor(input.context);
    const proposal = await this.stores.management.getChangeSetProposal(input.proposalId);
    if (!proposal) throw new ManagementError('proposal_not_found', 'The confirmation was not found.');
    this.assertProposalBinding(actor, proposal);
    switch (proposal.status) {
      case 'pending':
        return this.changeSetExpired(actor, proposal) ? 'expired' : 'pending';
      case 'applying':
        return this.now() - proposal.updatedAt < MANAGEMENT_CHANGE_SET_APPLY_LEASE_MS ? 'applied' : 'pending';
      case 'completed':
        return proposal.result?.status === 'failed' ? 'cancelled' : 'applied';
      case 'stale':
        return 'cancelled';
    }
  }

  /**
   * What a creation card polls while a new Agent joins Slack: light reads
   * only, never the workspace snapshot. The caller must be able to edit it.
   */
  async agentCreationProgress(
    context: ApplyWorkspaceChangesInput['context'],
    agentId: string,
  ): Promise<ManagementAgentCreationProgress> {
    const actor = await this.requireLiveActor(context);
    const agent = await this.requireEditableAgent(actor, agentId);
    const [grants, welcomes, firstAsk] = await Promise.all([
      this.stores.config.listAgentChannelGrants(),
      this.stores.management.execute({
        kind: 'list_direct_agent_creation_welcomes',
        userId: actor.userId,
        agentId,
        requesterMembershipId: actor.membershipId,
      }),
      this.stores.config.getAgentFirstAsk?.(agentId),
    ]);
    const welcome = welcomes.kind === 'outbox_batch' ? welcomes.outbox[0] : undefined;
    const handle = agent.slackPresence?.normalizedHandle;
    return {
      agent: { name: agent.name, ...(handle ? { handle } : {}) },
      config: agent,
      ...(agent.slackPresence
        ? {
            presence: {
              health: agent.slackPresence.health,
              ...(agent.slackPresence.errorCode ? { errorCode: agent.slackPresence.errorCode } : {}),
            },
          }
        : {}),
      channelGrants: grants.filter((grant) => grant.agentId === agentId).map(({ status }) => status),
      ...(welcome ? { welcome: { status: welcome.status, receipt: welcome.receipt } } : {}),
      hasFirstAsk: Boolean(firstAsk),
    };
  }

  /**
   * Where the hello of an Agent the viewer created outside Slack landed in
   * their DM with Chickpea, read from its delivery record. Only a hello
   * posted as the Agent counts: its thread is the one handed to the Agent,
   * so a reply there reaches it, while a new DM message reaches Chickpea.
   * Onboarding polls it, so it only reads.
   */
  async agentWelcomeThread(
    context: ApplyWorkspaceChangesInput['context'],
    agentId: string,
  ): Promise<{ channelId: string; messageTs: string } | undefined> {
    const actor = await this.requireLiveActor(context, { cleanupRetention: false });
    const welcomes = await this.stores.management.execute({
      kind: 'list_direct_agent_creation_welcomes',
      userId: actor.userId,
      agentId,
      requesterMembershipId: actor.membershipId,
    });
    const welcome = welcomes.kind === 'outbox_batch' ? welcomes.outbox[0] : undefined;
    if (!welcome || welcome.status !== 'delivered' || !('kind' in welcome.receipt) ||
        welcome.receipt.kind !== 'agent_created_welcome' || welcome.receipt.deliveryPersona !== 'agent') return undefined;
    const delivery = /^slack:(D[A-Z0-9]+):(\d{1,12}\.\d{1,9})$/.exec(welcome.deliveryRef ?? '');
    return delivery ? { channelId: delivery[1]!, messageTs: delivery[2]! } : undefined;
  }

  /**
   * Whether an Agent edit would wait for the person's confirmation on this
   * door, decided by the same policy the change would meet. Applies nothing.
   */
  async agentPatchNeedsConfirmation(
    context: ApplyWorkspaceChangesInput['context'],
    agentId: string,
    patch: ManagementAgentPatch,
  ): Promise<boolean> {
    const actor = await this.requireLiveActor(context);
    const currentAgent = await this.requireEditableAgent(actor, agentId);
    const decision = classifyManagementOperation({
      actor,
      operation: { itemId: 'preview', kind: 'update_agent', agentId, expectedRevision: currentAgent.revision, patch },
      currentAgent,
      agentReferences: await this.stores.config.getAgentReferences(agentId),
    });
    if (!decision.allowed) throw new ManagementError('forbidden', 'The Agent is not available to this member.');
    return decision.posture === 'confirmation';
  }

  async revokeSetupLink(
    context: ApplyWorkspaceChangesInput['context'],
    setupOperationId: string,
    reissue = false,
  ): Promise<{ revoked: ManagementSetupPublicStatus; replacement?: { setupOperationId: string; setupUrl: string } }> {
    const actor = await this.requireLiveActor(context);
    const existing = await this.stores.management.getSetup(setupOperationId, this.now());
    if (!existing || existing.organizationId !== actor.organizationId ||
        existing.actorUserId !== actor.userId ||
        existing.actorMembershipId !== actor.membershipId ||
        managementOriginKey(existing.origin) !== managementOriginKey(actor.origin)) {
      throw new ManagementError('setup_not_found', 'The setup operation was not found.');
    }
    this.assertActingAgentScope(actor, existing.target.agentId
      ? {
          scope: 'agent',
          agentId: existing.target.agentId,
          requestedAction: 'revoke_setup_link',
          target: { kind: 'setup', id: setupOperationId },
        }
      : {
          scope: 'authority',
          requestedAction: 'revoke_setup_link',
          target: { kind: 'setup', id: setupOperationId },
        });
    const revoked = await this.stores.management.revokeSetup({
      setupOperationId,
      organizationId: actor.organizationId,
      actorUserId: actor.userId,
      at: this.now(),
    });
    if (!reissue) return { revoked: await this.setupPublicStatus(revoked) };
    const replacement = await this.issueSetupRecord(actor, {
      action: existing.action,
      target: linkSetupTarget(existing.target),
      scopes: existing.scopes,
      supersedesSetupOperationId: existing.setupOperationId,
    });
    return {
      revoked: await this.setupPublicStatus(revoked),
      replacement: {
        setupOperationId: replacement.record.setupOperationId,
        setupUrl: replacement.url,
      },
    };
  }

  private async setupPublicStatus(
    setup: ManagementSetupRecord,
  ): Promise<ManagementSetupPublicStatus> {
    const outbox = await this.stores.management.getOutboxForOperation(setup.setupOperationId);
    return {
      setupOperationId: setup.setupOperationId,
      action: setup.action,
      target: setup.target,
      scopes: setup.scopes,
      status: setup.status,
      ...(setup.status === 'failed' && setup.failureCode ? { failureCode: setup.failureCode } : {}),
      expiresAt: setup.expiresAt,
      ...(setup.receipt ? { receipt: setup.receipt } : {}),
      ...(outbox ? { delivery: { status: outbox.status, attempts: outbox.attempts } } : {}),
    };
  }

  private async issueSetup(
    actor: LiveManagementActor,
    operation: Extract<ManagementOperation, { kind: 'request_setup' }>,
  ): Promise<IssuedSetup> {
    const frozen = await this.resolveSetupTarget(actor, operation.target);
    if (!asksKeyInSlackForm(actor, frozen)) {
      const { record, url } = await this.issueSetupRecord(actor, frozen);
      return { record, delivery: { kind: 'link', url } };
    }
    const { record } = await this.issueSetupRecord(actor, { ...frozen, target: { ...frozen.target, form: 'slack' } });
    const { formSetupInstruction } = await import('./slack-key-setup.ts');
    return { record, delivery: { kind: 'form', instruction: formSetupInstruction(record) } };
  }

  private async issueSetupRecord(
    actor: LiveManagementActor,
    input: {
      action: ManagementSetupRecord['action'];
      target: ManagementSetupTarget;
      scopes: string[];
      supersedesSetupOperationId?: string;
    },
  ): Promise<{ record: ManagementSetupRecord; url: string }> {
    const baseUrl = await this.resolveSetupBaseUrl();
    const rawCapability = this.randomCapability();
    if (!/^[A-Za-z0-9_-]{43}$/.test(rawCapability)) {
      throw new ManagementError('invalid_request', 'Setup capability generation failed.');
    }
    const at = this.now();
    const setupOperationId = `setup_${this.randomId()}`;
    const target = input.action === 'catalog_connection' && !input.target.connectionId
      ? {
          ...input.target,
          connectionId: `connection_${createHash('sha256')
            .update(setupOperationId)
            .digest('hex').slice(0, 32)}`,
        }
      : input.target;
    const record = await this.stores.management.putSetup({
      record: {
        setupOperationId,
        organizationId: actor.organizationId,
        actorUserId: actor.userId,
        actorMembershipId: actor.membershipId,
        origin: actor.origin,
        action: input.action,
        target,
        scopes: [...input.scopes],
        tokenDigest: capabilityDigest(rawCapability),
        status: 'pending',
        ...(input.supersedesSetupOperationId
          ? { supersedesSetupOperationId: input.supersedesSetupOperationId }
          : {}),
        expiresAt: at + SETUP_TTL_MS,
        createdAt: at,
        updatedAt: at,
      },
    });
    const url = new URL(`/setup/${encodeURIComponent(record.setupOperationId)}`, baseUrl);
    url.hash = `setup=${rawCapability}`;
    return { record, url: url.href };
  }

  private async resolveSetupBaseUrl(): Promise<string> {
    const configured = typeof this.stores.setupBaseUrl === 'function'
      ? await this.stores.setupBaseUrl()
      : this.stores.setupBaseUrl;
    if (!configured) {
      throw new ManagementError('invalid_request', 'The public setup URL is unavailable.');
    }
    const url = new URL(configured);
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
    if (url.protocol !== 'https:' && !local) {
      throw new ManagementError('invalid_request', 'The public setup URL must use HTTPS.');
    }
    url.pathname = '/';
    url.search = '';
    url.hash = '';
    return url.href;
  }

  /** The Agent's Admin link, or undefined without a public URL; never throws after a commit. */
  private async agentEditorUrl(agentId: string): Promise<string | undefined> {
    if (!this.stores.setupBaseUrl) return undefined;
    const baseUrl = await this.optionalSetupBaseUrl();
    return baseUrl ? new URL(`/admin/agents/${encodeURIComponent(agentId)}`, baseUrl).href : undefined;
  }

  private async resolveSetupTarget(
    actor: LiveManagementActor,
    request: Extract<ManagementOperation, { kind: 'request_setup' }>['target'],
  ): Promise<{
    action: ManagementSetupRecord['action'];
    target: ManagementSetupTarget;
    scopes: string[];
    /** A step-up's: whether a refusal the server sent named every scope it adds (stepUpScopes). */
    stepUp?: 'challenged' | 'unchallenged';
    /** A custom API's sign-in by a person: its page starts a new sign-in, which replaces a working one outright. */
    signsIn?: true;
  }> {
    if (request.kind === 'provider_credential') {
      const source = await this.stores.providerCredentialSource?.(request.providerId) ?? 'missing';
      if (source === 'env') {
        throw new ManagementError(
          'invalid_request',
          'Deployment-provided credentials are read-only.',
          undefined,
          adminSettingsLinks(await this.optionalSetupBaseUrl(), 'providers'),
        );
      }
      return {
        action: 'provider_credential',
        target: {
          kind: request.kind,
          provider: request.providerId,
          targetId: `provider:${request.providerId}`,
          targetLabel: `Workspace ${PROVIDER_DISPLAY_NAMES[request.providerId]} model provider`,
          expectedRevision: await this.providerRevision(request.providerId),
          replacement: source === 'stored',
          formFields: ['apiKey'],
        },
        scopes: [`models:${request.providerId}`],
      };
    }

    if (!request.agentId) {
      throw new ManagementError('invalid_request', 'The setup Agent could not be resolved.');
    }
    const { agent, connections } = await this.agentWithConnections(
      actor,
      await this.stores.config.getAgent(request.agentId),
    );
    if (request.kind === 'api_connection' || request.kind === 'mcp_connection') {
      const lane = request.kind === 'api_connection' ? 'api' : 'mcp';
      const connectionId = resolveAgentConnectionId(connections, lane, request.connectionId);
      const entry = connectionId === undefined ? undefined : connections[lane].get(connectionId);
      if (!entry) {
        throw new ManagementError(
          'invalid_request',
          lane === 'api' ? 'The API connection was not found.' : 'The MCP connection was not found.',
        );
      }
      const { account } = entry;
      // Setup completion refuses a Member on a team connection, so never issue them its link.
      if (!canManageOwnedResource(managementActorPrincipal(actor), account)) {
        throw new ManagementError('forbidden', TEAM_CONNECTION_ADMIN_ONLY);
      }
      const target = {
        kind: request.kind,
        targetId: `agent:${agent.id}:${lane}:${account.id}`,
        targetLabel: account.label,
        expectedRevision: agent.revision,
        credentialBinding: connectionSetupBinding(entry),
        agentId: agent.id,
        agentName: agent.name,
        connectionId: account.id,
        replacement: account.lifecycle === 'ready',
      };
      if (account.policy.kind === 'api' && isCustomSignIn(account.policy)) {
        const checkPath = request.kind === 'api_connection' ? request.path : undefined;
        if (checkPath !== undefined) assertPathInsideConnection(account.policy, checkPath);
        return customSignInSetupTarget(account, target, checkPath);
      }
      if (account.policy.kind === 'api') {
        const oauth = account.policy.authMode === 'oauth';
        // Only a key is checked on the setup page, so a sign-in keeps no path.
        const checkPath = !oauth && request.kind === 'api_connection' ? request.path : undefined;
        if (checkPath !== undefined) assertPathInsideConnection(account.policy, checkPath);
        return {
          action: oauth ? 'api_oauth' : 'api_credential',
          target: {
            ...target,
            provider: account.policy.oauthProvider ?? account.policy.presetId ?? account.label,
            formFields: oauth ? ['clientId', 'clientSecret'] : ['credential'],
            ...(checkPath === undefined ? {} : { checkPath }),
          },
          scopes: oauth ? [...account.policy.oauthScopes ?? []] : [apiKeyScope(account.policy)],
        };
      }
      const policy = account.policy;
      // A saved optional key, such as Exa's, is replaced on the same key page. One that needs attention, as a failed
      // removal leaves it, gets the page whether or not that removal already deleted its key.
      if (!nativeCredentialRequired(policy) &&
          !(keyOptional(policy) && (account.lifecycle === 'needs_attention' || await this.optionalKeySaved(account)))) {
        throw new ManagementError('invalid_request', 'This MCP connection does not require setup.');
      }
      const oauth = policy.authMode === 'oauth';
      const addScopes = request.kind === 'mcp_connection' ? request.addScopes : undefined;
      const stepUp = addScopes ? await this.stepUpScopes(account, policy, addScopes) : undefined;
      return {
        action: oauth ? 'mcp_oauth' : 'mcp_credentials',
        target: {
          ...target,
          provider: policy.presetId ?? account.label,
          formFields: oauth ? [] : [mcpCredentialField(policy)],
          requestedTools: [...policy.allowedTools],
        },
        scopes: stepUp?.scopes ?? (oauth ? scopeTokens(policy.oauthScope) : [...policy.allowedTools]),
        ...(stepUp ? { stepUp: stepUp.challenged ? 'challenged' as const : 'unchallenged' as const } : {}),
      };
    }
    const repository = agent.repositories.find(({ id }) => id === request.repositoryId);
    if (!repository) throw new ManagementError('invalid_request', 'The repository grant was not found.');
    return {
      action: 'repository_access',
      target: {
        kind: request.kind,
        provider: 'github',
        targetId: `agent:${agent.id}:repository:${repository.id}`,
        targetLabel: repository.fullName,
        expectedRevision: agent.revision,
        agentId: agent.id,
        agentName: agent.name,
        repositoryId: repository.id,
        replacement: false,
      },
      scopes: [`repository:${repository.fullName}`],
    };
  }

  /**
   * A step-up's scopes: what the sign-in link asks for when a tool call was
   * refused for `addScopes`. The policy's scopes and those the sign-in already
   * holds come first, so signing in again never drops one. The connection's
   * policy is not changed: the link carries the union, and its binding still
   * fences the policy's own scope. `challenged`: a refusal the server sent
   * this connection named every scope the link adds (stepUpChallenged), so
   * the link needs no approval; otherwise Slack's approval reviews it.
   */
  private async stepUpScopes(
    account: ConnectionAccount,
    policy: ConnectionAccountMcpPolicy,
    addScopes: readonly string[],
  ): Promise<{ scopes: string[]; challenged: boolean }> {
    if (policy.authMode !== 'oauth') {
      throw new ManagementError(
        'invalid_request',
        `${account.label} takes a key, and only a sign-in can add permissions. Ask for a key that has them with request_setup, without addScopes.`,
      );
    }
    const [
      { showableScopes, isScopeToken },
      { configuredMcpOAuthClientDescriptor },
      { MAX_MCP_OAUTH_SCOPE_LENGTH },
      { connectionAccountOAuthRef },
    ] = await Promise.all([
      import('../connections/connection-reason.ts'),
      import('../config/mcp-oauth-clients.ts'),
      import('../config/mcp-limits.ts'),
      import('../config/api-oauth.ts'),
    ]);
    if (!showableScopes(addScopes)) {
      throw new ManagementError(
        'invalid_request',
        'addScopes takes the one to five scope names the refusal named, exactly as the server wrote them.',
      );
    }
    // Only a working sign-in is kept in use while the person signs in again; any other needs a plain reconnect.
    if (account.lifecycle !== 'ready') {
      throw new ManagementError(
        'invalid_request',
        `${account.label} isn't working right now, so it needs a full sign-in first: ask for one with request_setup, without addScopes.`,
      );
    }
    if (configuredMcpOAuthClientDescriptor(policy.url) || policy.presetId !== undefined) {
      throw new ManagementError(
        'invalid_request',
        `${account.label} is a catalog connection whose sign-in asks for a set list of permissions, so Chickpea can't add one to it.`,
      );
    }
    // A step-up must ask for something the connection's own scope doesn't, which is what keeps its sign-in in use
    // (setup-routes.ts keepsSignInUntilDone); otherwise it would be a plain reconnect without Slack's review.
    const own = scopeTokens(policy.oauthScope);
    if (addScopes.every((scope) => own.includes(scope))) {
      throw new ManagementError(
        'invalid_request',
        `${account.label}'s sign-in already asks for ${addScopes.join(', ')}, so signing in again would add nothing. Tell the person the service didn't grant it, and that whoever manages the connection can sign it in again from Admin and allow it.`,
      );
    }
    const { settings } = this.stores;
    const held = settings
      ? (await (await import('../config/mcp-oauth.ts')).readMcpOAuthSignInScopes(
          connectionAccountOAuthRef(account.id), settings,
        )).filter(isScopeToken)
      : [];
    const scopes = [...new Set([...own, ...held, ...addScopes])];
    if (scopes.join(' ').length > MAX_MCP_OAUTH_SCOPE_LENGTH) {
      throw new ManagementError('invalid_request', `${account.label}'s sign-in would ask for more scopes than Chickpea sends.`);
    }
    const adds = addScopes.filter((scope) => !own.includes(scope) && !held.includes(scope));
    const challenged = settings !== undefined &&
      await (await import('../connections/scope-step-up.ts')).stepUpChallenged(settings, account.id, adds, this.now());
    return { scopes, challenged };
  }

  /** Whether a key-optional MCP connection holds a saved key, which reconnect_service may replace. */
  private async optionalKeySaved(account: ConnectionAccount): Promise<boolean> {
    const { policy } = account;
    if (policy.kind !== 'mcp' || policy.credentialHeaderName === undefined || !this.stores.settings) return false;
    return await resolveConnectionAccountSecret(account, this.stores.env, this.stores.settings) !== undefined;
  }

  private async requireLiveActor(
    context: ApplyWorkspaceChangesInput['context'],
    options: { cleanupRetention?: boolean } = {},
  ): Promise<LiveManagementActor> {
    const [membership, overlay] = await Promise.all([
      this.stores.identity.getMembership(context.membershipId),
      this.stores.identity.getMembershipAccessOverlay(context.membershipId),
    ]);
    if (!membership || membership.id !== context.membershipId ||
        membership.userId !== context.userId ||
        membership.organizationId !== context.organizationId ||
        membership.status !== 'active' ||
        (overlay && (overlay.organizationId !== context.organizationId ||
          overlay.accessStatus !== 'active'))) {
      throw new ManagementError('forbidden', 'Workspace management is not available.');
    }
    if (options.cleanupRetention !== false) {
      await this.stores.management.cleanupRetention(this.now(), 100).catch(() => 0);
    }
    if (context.origin.kind !== 'slack') {
      if (context.actingAgentId) {
        throw new ManagementError('forbidden', 'The acting Agent route is unavailable.');
      }
      return { ...context, role: membership.role };
    }
    const installation = await this.stores.config.getWorkspaceInstallation(
      context.origin.workspaceId,
    );
    if (installation?.runtimeContract !== 'chickpea-v1') {
      const { actingAgentId: _legacyActingAgentId, ...legacyContext } = context;
      const routedAgent = context.origin.agentId
        ? await optionalAgent(this.stores.config, context.origin.agentId)
        : undefined;
      return {
        ...legacyContext,
        origin: context.origin,
        role: membership.role,
        commandAddress: slackCommandAddress(installation, routedAgent),
      };
    }
    const routedAgentId = context.origin.agentId;
    const actingAgentId = context.actingAgentId ?? routedAgentId;
    if (!actingAgentId || !isAgentId(actingAgentId) ||
        (routedAgentId && routedAgentId !== actingAgentId)) {
      throw new ManagementError('forbidden', 'The acting Agent route is unavailable.');
    }
    const actingAgent = await optionalAgent(this.stores.config, actingAgentId);
    if (!actingAgent ||
        (actingAgentId === CHICKPEA_AGENT_ID && actingAgent.kind !== 'system') ||
        (actingAgentId !== CHICKPEA_AGENT_ID &&
          (actingAgent.kind !== 'user' || !actingAgent.enabled || actingAgent.lifecycle === 'archived'))) {
      throw new ManagementError('forbidden', 'The acting Agent route is unavailable.');
    }
    return {
      ...context,
      actingAgentId,
      origin: { ...context.origin, agentId: actingAgentId },
      role: membership.role,
      commandAddress: slackCommandAddress(installation, actingAgent),
    };
  }

  private assertActingAgentScope(
    actor: LiveManagementActor,
    target: ActingAgentScopeTarget,
  ): void {
    const handoff = this.actingAgentScopeHandoff(actor, target);
    if (handoff) throw new ChickpeaHandoffRequired(handoff);
  }

  private actingAgentScopeHandoff(
    actor: LiveManagementActor,
    target: ActingAgentScopeTarget,
  ): ChickpeaManagementHandoff | undefined {
    if (!isUserAgentScoped(actor) ||
        (target.scope === 'agent' && target.agentId === actor.actingAgentId)) {
      return undefined;
    }
    return chickpeaHandoff(actor, target.requestedAction, target.target);
  }

  private async actingAgentOperationHandoff(
    actor: LiveManagementActor,
    operation: ManagementOperation,
  ): Promise<ChickpeaManagementHandoff | undefined> {
    if (!isUserAgentScoped(actor)) return undefined;
    if ((operation.kind === 'save_routine' || operation.kind === 'control_routine' ||
        operation.kind === 'run_routine' ||
        operation.kind === 'delete_routine') && operation.routineId && this.stores.routines) {
      const routine = await this.stores.routines.getRoutine(operation.routineId);
      if (routine?.destination.kind === 'direct_thread') {
        const reference = await this.stores.config.getAgentScheduleReference(routine.id);
        if (!this.directRoutineIsVisible(actor, routine, reference)) return undefined;
      }
    }
    const target = await this.managementOperationScopeTarget(operation);
    return this.actingAgentScopeHandoff(actor, target);
  }

  private async managementOperationScopeTarget(
    operation: ManagementOperation,
  ): Promise<ActingAgentScopeTarget> {
    if (operation.kind === 'update_agent' || operation.kind === 'delete_agent' ||
        operation.kind === 'archive_agent' || operation.kind === 'restore_agent' ||
        operation.kind === 'update_agent_memory' || operation.kind === 'disconnect_connection' ||
        operation.kind === 'remove_website_login' || operation.kind === 'set_agent_image_model') {
      return operationAgentScopeTarget(operation.kind, operation.agentId);
    }
    if (operation.kind === 'grant_agent_channel' || operation.kind === 'revoke_agent_channel') {
      return operation.agentId
        ? operationAgentScopeTarget(operation.kind, operation.agentId, {
            kind: 'channel',
            id: channelKey(operation.workspaceId, operation.channelId),
          })
        : operationAuthorityScopeTarget(operation);
    }
    if (operation.kind === 'save_routine') {
      return operationAgentScopeTarget(operation.kind, operation.agentId, {
        kind: 'routine',
        id: operation.routineId ?? channelKey(
          operation.workspaceId,
          operation.channelId ?? 'current_dm_thread',
        ),
      });
    }
    if (operation.kind === 'reassign_routine_agent' || operation.kind === 'take_over_routine') {
      return operationAuthorityScopeTarget(operation);
    }
    if (operation.kind === 'control_routine' || operation.kind === 'run_routine' ||
        operation.kind === 'delete_routine') {
      const reference = operation.routineId
        ? await this.stores.config.getAgentScheduleReference(operation.routineId)
        : undefined;
      return reference
        ? operationAgentScopeTarget(operation.kind, reference.agentId, {
            kind: 'routine', id: operation.routineId,
          })
        : operationAuthorityScopeTarget(operation);
    }
    if (operation.kind === 'request_setup' && operation.target.kind !== 'provider_credential' &&
        operation.target.agentId) {
      return operationAgentScopeTarget(operation.kind, operation.target.agentId);
    }
    return operationAuthorityScopeTarget(operation);
  }

  private actorCanEditAgent(actor: LiveManagementActor, agent: CustomAgentConfig): boolean {
    return canEditAgent(managementActorPrincipal(actor), agent);
  }

  private async slackFactsFor(
    workspaceId: string,
    agent?: CustomAgentConfig,
  ): Promise<PrivateAgentPlacementFacts> {
    if (!this.stores.slackFacts) return UNAVAILABLE_SLACK_FACTS;
    return this.stores.slackFacts({ workspaceId, ...(agent ? { agent } : {}) })
      .catch((error: unknown) => {
        logUnavailableFacts('transport', error);
        return UNAVAILABLE_SLACK_FACTS;
      });
  }

  /**
   * A member sees a public Channel, and a private one only while Slack shows
   * them in it, as on the Admin Agent page.
   */
  private async channelsSlackShowsMember<TChannel extends { workspaceId: string; channelId: string }>(
    actor: LiveManagementActor,
    channels: TChannel[],
  ): Promise<TChannel[]> {
    if (channels.length === 0) return channels;
    const user = await this.stores.identity.getUser(actor.userId);
    if (!user) return [];
    const inWorkspace = channels.filter(({ workspaceId }) => workspaceId === user.slackTeamId);
    const views = await memberChannelViews(
      inWorkspace.map(({ channelId }) => channelId),
      user.slackUserId,
      await this.slackFactsFor(user.slackTeamId),
    );
    return inWorkspace.filter(({ channelId }) => views.get(channelId) === 'shown');
  }

  /** A member's new Channel routine needs them in its Channel when it is private. */
  private async requireMemberInChannel(
    actor: LiveManagementActor,
    workspaceId: string,
    channelId: string,
  ): Promise<void> {
    const user = await this.stores.identity.getUser(actor.userId);
    if (!user) throw new ManagementError('forbidden', PRIVATE_CHANNEL_NOT_JOINED);
    const views = await memberChannelViews(
      [channelId],
      user.slackUserId,
      await this.slackFactsFor(workspaceId),
    );
    const view = views.get(channelId);
    if (view === 'unavailable') throw new ManagementError('slack_unavailable', SLACK_ACCESS_UNCONFIRMED);
    if (view !== 'shown') throw new ManagementError('forbidden', PRIVATE_CHANNEL_NOT_JOINED);
  }

  /** Who may read a Channel routine's content, as Admin's schedules page decides. */
  private routineContentAccess(actor: LiveManagementActor): RoutineContentAccessResolver {
    return new RoutineContentAccessResolver({
      work: this.stores.work,
      actor: async () => {
        const user = await this.stores.identity.getUser(actor.userId);
        if (!user) throw new Error('The routine reader has no Slack account.');
        return { slackTeamId: user.slackTeamId, slackUserId: user.slackUserId };
      },
      transport: (workspaceId) => this.slackFactsFor(workspaceId),
    });
  }

  private async routineReadable(
    actor: LiveManagementActor,
    routine: RoutineDefinition,
  ): Promise<boolean> {
    return routineContentReadable(await this.routineContentAccess(actor).resolve(routine));
  }

  /**
   * A Slack Channel answer reaches everyone in that Channel, so there a
   * private routine's content shows only for a routine of that Channel.
   */
  private routineContentShownHere(
    actor: LiveManagementActor,
    routine: RoutineDefinition,
    access: RoutineContentAccess,
  ): boolean {
    if (access === 'public') return true;
    return access === 'private_member' &&
      (actor.origin.kind !== 'slack' || actor.origin.channelId === routine.channelId);
  }

  /** Whether the person may DM this Agent, which a DM routine and a practice run need too. */
  async privateAgentUse(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    workspaceId: string,
  ): Promise<PrivateAgentAccessResult['status']> {
    const [user, grants, facts] = await Promise.all([
      this.stores.identity.getUser(actor.userId),
      this.stores.config.listAgentChannelGrants(workspaceId),
      this.slackFactsFor(workspaceId, agent),
    ]);
    if (!user) return 'denied';
    return (await resolvePrivateAgentAccess({
      agent,
      workspaceId,
      grants,
      // Only full Slack members are provisioned, and every run asks Slack again.
      actor: { fullMember: true, membershipId: actor.membershipId, role: actor.role, slackUserId: user.slackUserId },
      transport: facts,
    })).status;
  }

  /** A DM routine needs the private use the person would need to DM its Agent. */
  private async requirePrivateAgentUse(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    workspaceId: string,
  ): Promise<void> {
    const access = await this.privateAgentUse(actor, agent, workspaceId);
    if (access === 'unavailable') {
      throw new ManagementError('slack_unavailable', SLACK_ACCESS_UNCONFIRMED);
    }
    if (access === 'denied') {
      throw new ManagementError('forbidden', SCHEDULE_AGENT_NOT_AVAILABLE);
    }
  }

  /**
   * The Agents a member may DM, and so schedule DM work with, editable or
   * shared: the App Home directory's set, from one snapshot of Slack's facts.
   */
  private async usableAgents(
    actor: LiveManagementActor,
    agents: readonly CustomAgentConfig[],
    workspaceId: string,
  ): Promise<NonNullable<ManagementWorkspaceSnapshot['usableAgents']>> {
    const [user, grants, facts] = await Promise.all([
      this.stores.identity.getUser(actor.userId),
      this.stores.config.listAgentChannelGrants(workspaceId),
      this.slackFactsFor(workspaceId),
    ]);
    if (!user) return [];
    const { agents: usable } = await listPrivatelyUsableAgents({
      agents,
      workspaceId,
      grants,
      // Only full Slack members are provisioned, and every run asks Slack again.
      actor: { fullMember: true, membershipId: actor.membershipId, role: actor.role, slackUserId: user.slackUserId },
      transport: facts,
    });
    return usable
      .map((agent) => ({
        id: agent.id,
        name: agent.name,
        ...(agent.slackPresence ? { handle: agent.slackPresence.normalizedHandle } : {}),
        canEdit: this.actorCanEditAgent(actor, agent),
      }));
  }

  private async requireEditableAgent(
    actor: LiveManagementActor,
    agentId: string,
    unavailable = 'The Agent is not available to this member.',
  ): Promise<CustomAgentConfig> {
    const agent = await optionalAgent(this.stores.config, agentId);
    if (!agent || !this.actorCanEditAgent(actor, agent)) {
      throw new ManagementError('forbidden', unavailable);
    }
    return agent;
  }

  /**
   * The identity store keeps one active Owner, but a member change ends the
   * person's sessions before the store refuses. So the sole Owner's own
   * demotion, suspension or removal is refused before any preview or revoke.
   */
  private async assertKeepsAnActiveOwner(
    operation: Extract<ManagementOperation, { kind: 'update_member' }>,
    current: Membership | undefined,
  ): Promise<void> {
    if (current?.role !== 'owner' || current.status !== 'active') return;
    if ((operation.role ?? 'owner') === 'owner' && (operation.status ?? 'active') === 'active') return;
    const owners = (await this.stores.identity.listMemberships()).filter(({ organizationId, role, status }) =>
      organizationId === current.organizationId && role === 'owner' && status === 'active');
    if (owners.length <= 1) throw new ManagementError('invalid_request', LAST_OWNER_REQUIRED);
  }

  /** Admin's delete preconditions: the Agent has left Slack and no recent thread still uses it. */
  private async assertAgentDeletable(agent: CustomAgentConfig): Promise<void> {
    assertAgentLeftSlack(agent, await this.stores.config.getAgentReferences(agent.id));
    const threads = await this.stores.agentLiveThreadCount?.(agent.id) ?? 0;
    if (threads > 0) {
      throw new AgentWriteRuleError(usedRecently(agent.name, threads, await this.stores.agentLiveWebChatCount?.(agent.id) ?? 0));
    }
  }

  /** The Agent with the MCP servers and API connections this member manages on it. */
  private async agentWithConnections(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
  ): Promise<{ agent: CustomAgentConfig; connections: AgentConnections }> {
    const workspaceIds = connectionWorkspaceIds(actor, await this.stores.identity.getOrganization());
    const [accounts, bindings] = await Promise.all([
      Promise.all(workspaceIds.map((workspaceId) =>
        this.stores.config.listConnectionAccounts(workspaceId))).then((groups) => groups.flat()),
      this.stores.config.listAgentConnectionBindings(agent.id),
    ]);
    const connections = agentConnections(accounts, bindings, actor.membershipId);
    return {
      agent: { ...agent, mcpServers: connections.mcpServers, apiConnections: connections.apiConnections },
      connections,
    };
  }

  /** The Agent edit as the Agent's connections stand: every existing connection named by its id. */
  private async agentEdit(
    actor: LiveManagementActor,
    agentId: string,
    patch: ManagementAgentPatch,
  ): Promise<{ agent: CustomAgentConfig; connections: AgentConnections; patch: ManagementAgentPatch }> {
    const { agent, connections } = await this.agentWithConnections(
      actor,
      await this.stores.config.getAgent(agentId),
    );
    const edit = agentPatchWithConnectionIds(connections, patch);
    const prefixProblem = edit.apiConnections && headerValuePrefixProblem(edit.apiConnections, connections.apiConnections);
    if (prefixProblem) throw new AgentWriteRuleError(prefixProblem);
    // Admin changes a reviewed connector's tools only through its review; a rename, or leaving out toolPolicies, is harmless.
    const reviewedPolicy = (connection: ManagementMcpConnection) =>
      canonicalJson({ ...managementMcpConnection(connection), displayName: '' });
    for (const connection of edit.mcpServers ?? []) {
      const stored = connections.mcpServers.find(({ id }) => id === connection.id);
      if ((isMcpToolReviewRequired(connection) || (stored && isMcpToolReviewRequired(stored))) &&
          (!stored || reviewedPolicy({
            ...connection,
            ...(connection.toolPolicies || !stored.toolPolicies ? {} : { toolPolicies: stored.toolPolicies }),
          }) !== reviewedPolicy(stored))) {
        throw reviewedConnectorError(stored ?? connection);
      }
    }
    if (!edit.repositories || !this.stores.repositoryGrants) return { agent, connections, patch: edit };
    const repositories = await this.stores.repositoryGrants(edit.repositories, agent.repositories);
    if (repositories === 'github_account_not_connected') {
      throw new AgentWriteRuleError('Connect GitHub in Admin Settings before granting these repositories.');
    }
    return { agent, connections, patch: { ...edit, repositories } };
  }

  /** The Agent when it already shows this edit, connections included. */
  private async appliedAgentEdit(
    actor: LiveManagementActor,
    operation: Extract<ManagementOperation, { kind: 'update_agent' }>,
  ): Promise<CustomAgentConfig | undefined> {
    const stored = await optionalAgent(this.stores.config, operation.agentId);
    if (!stored) return undefined;
    const { agent, connections } = await this.agentWithConnections(actor, stored);
    try {
      return agentPatchMatches(agent, agentPatchWithConnectionIds(connections, operation.patch))
        ? agent
        : undefined;
    } catch (error) {
      if (error instanceof ManagementError) return undefined;
      throw error;
    }
  }

  /** Write an Agent edit: the Agent's own fields, then its connections as Admin's connection accounts. */
  private async writeAgentEdit(
    actor: LiveManagementActor,
    operation: Extract<ManagementOperation, { kind: 'update_agent' }>,
    credentialIncarnation: string | undefined,
  ): Promise<{ agent: CustomAgentConfig; warning?: string }> {
    const edit = await this.agentEdit(actor, operation.agentId, operation.patch);
    // Without a way to check a saved key under new settings, a change to them drops it, as before destination fences.
    const fence = operation.credentialFence ?? (this.stores.checkSavedConnectionKey ? 'destination' : 'policy');
    const { mcpServers, apiConnections, ...agentPatch } = projectManagementAgentPatch(edit.agent, edit.patch, fence);
    const connectionWrites = agentConnectionWrites(edit.connections, {
      ...(mcpServers ? { mcpServers } : {}),
      ...(apiConnections ? { apiConnections } : {}),
    }, fence);
    const listId = operation.listMcpTools &&
      resolveAgentConnectionId(edit.connections, 'mcp', operation.listMcpTools.connectionId);
    const named = listId === undefined ? undefined : edit.connections.mcp.get(listId);
    const listed = operation.listMcpTools ? named ? [named] : []
      : actor.origin.kind === 'slack' ? unlistedToolChoices(connectionWrites).map(({ entry }) => entry) : [];
    if (operation.listMcpTools && !named) {
      throw new AgentWriteRuleError(`Connection ${operation.listMcpTools.connectionId} is not an MCP server on this Agent.`);
    }
    const reviewedId = operation.reviewedTools &&
      resolveAgentConnectionId(edit.connections, 'mcp', operation.reviewedTools.connectionId);
    const reviewed = reviewedId === undefined ? undefined : edit.connections.mcp.get(reviewedId);
    if (operation.reviewedTools && (!reviewed || listed.length > 0)) {
      throw new AgentWriteRuleError(`Connection ${operation.reviewedTools.connectionId} is not a reviewed MCP service on this Agent.`);
    }
    const principal = managementActorPrincipal(actor);
    const mayManage = (account: ConnectionAccount) => canManageOwnedResource(principal, account);
    const checked = await this.checkedMcpWrites(connectionWrites, new Set(listed.map(({ account }) => account.id)));
    // Refuse before any check or write what Admin would refuse the member.
    if (listed.some(({ account }) => !mayManage(account)) || (reviewed && !mayManage(reviewed.account)) ||
        checked.some((write) => write.kind !== 'create' && !mayManage(write.entry.account))) {
      throw new ManagementError('forbidden', TEAM_CONNECTION_ADMIN_ONLY);
    }
    let relisted: { writes: AgentConnectionWrite[]; note?: string } | undefined = reviewed && operation.reviewedTools
      ? await this.withReviewedTools(actor, operation.agentId, reviewed, operation.reviewedTools, checked)
      : undefined;
    for (const entry of listed) {
      const { writes, note } = await this.withListedTools(actor, operation.agentId, entry, relisted?.writes ?? checked);
      const notes = [relisted?.note, note].filter((text) => text !== undefined);
      relisted = { writes, ...(notes.length ? { note: notes.join(' ') } : {}) };
    }
    const planned = relisted?.writes ?? checked;
    const checkSavedKey = this.stores.checkSavedConnectionKey;
    const { writes, notes } = checkSavedKey &&
        (operation.savedKeyCheckPath || planned.some((write) => write.kind === 'update' && write.keyShapeChanged))
      ? await (await import('./saved-key-check.ts')).checkedKeyShapes({
          writes: planned,
          connections: edit.connections,
          checkPath: operation.savedKeyCheckPath,
          check: checkSavedKey,
          mayManage,
          revisionOf: async (account) => (await this.stores.config.listConnectionAccounts(account.workspaceId))
            .find(({ id }) => id === account.id)?.revision,
        })
      : { writes: planned, notes: [] };
    const accounts = this.stores.connectionAccounts;
    const [workspaceId] = connectionWorkspaceIds(actor, await this.stores.identity.getOrganization());
    if (writes.length > 0 && (!accounts || !workspaceId)) {
      throw new ManagementError('invalid_request', 'Connection changes are unavailable in this workspace.');
    }
    // A check path alone adds a write for its connection, which the member must manage too.
    if (writes.some((write) => write.kind !== 'create' && !mayManage(write.entry.account))) {
      throw new ManagementError('forbidden', TEAM_CONNECTION_ADMIN_ONLY);
    }
    const agent = await this.updateAgent(
      actor,
      operation.agentId,
      withAgentCredentialRequirement(agentPatch, credentialIncarnation),
      operation.expectedRevision,
    );
    const allNotes = [...(relisted?.note ? [relisted.note] : []), ...notes];
    const warning = allNotes.length ? allNotes.join(' ') : undefined;
    if (writes.length === 0 || !accounts || !workspaceId) return { agent, ...(warning ? { warning } : {}) };
    const ownerKind = permissionForRole(actor.role).has('connection.create_team') ? 'team' : 'member';
    try {
      // Removals go last, so a failed write never leaves the Agent with fewer working connections.
      for (const write of [...writes].sort((left, right) =>
        Number(left.kind === 'revoke') - Number(right.kind === 'revoke'))) {
        if (write.kind === 'create') {
          await accounts.createForAgent({
            principal,
            agentId: agent.id,
            workspaceId,
            ownerKind,
            providerId: write.providerId,
            label: write.label,
            policy: write.policy,
            pendingSetup: true,
            allowedCapabilities: [],
          });
        } else if (write.kind === 'update') {
          await accounts.updateForAgent({
            principal,
            agentId: agent.id,
            connectionAccountId: write.entry.account.id,
            expectedRevision: write.entry.account.revision,
            label: write.label,
            policy: write.policy,
            ...(write.identity ? { identity: write.identity } : {}),
            resetCredential: write.resetCredential,
            ...('promote' in write && write.promote ? { promote: true } : {}),
          });
        } else {
          requirePermission(
            principal,
            write.entry.account.ownerKind === 'team' ? 'connection.create_team' : 'connection.create_personal',
          );
          await accounts.disconnectForAgent({
            principal,
            agentId: agent.id,
            connectionAccountId: write.entry.account.id,
          });
        }
      }
    } catch (error) {
      if (error instanceof AuthorizationError) {
        throw new ManagementError('forbidden', TEAM_CONNECTION_ADMIN_ONLY);
      }
      if (error instanceof ConnectionAccountRevisionConflictError) {
        throw new ManagementError('revision_conflict', 'A connection changed. Inspect the Agent again.');
      }
      throw error;
    }
    return { agent, ...(warning ? { warning } : {}) };
  }

  /**
   * Admin's checks on the MCP servers an edit writes. A new or re-pointed
   * server that needs no credential is discovered first and saves the tools
   * it offers; a tool choice names only tools the server offers, or tools the
   * connection already grants on the same server. The accounts `relisted`
   * names are checked against the listings withListedTools makes instead.
   */
  private async checkedMcpWrites(writes: AgentConnectionWrite[], relisted: ReadonlySet<string>): Promise<AgentConnectionWrite[]> {
    return Promise.all(writes.map(async (write) => {
      if (write.kind === 'revoke' || write.policy.kind !== 'mcp') return write;
      if (write.kind === 'update' && relisted.has(write.entry.account.id)) return write;
      const { policy } = write;
      // A server whose URL is its secret stores only its address in the clear; the person pastes the URL on the setup page.
      if (policy.keySending?.kind === 'server_url' && (write.kind === 'create' || write.resetCredential)) {
        const { credentialLikeUrl } = await import('../connections/credential-url.ts');
        if (credentialLikeUrl(policy.url)) {
          throw new AgentWriteRuleError(`${write.label}'s url looks like it holds the secret part of its server URL. With keyFormat server_url, url is only the server's address, such as https://mcp.example.com, and the person pastes the whole URL on the setup page.`);
        }
      }
      // A server that takes no key is asked for its tools again whenever where or how Chickpea reaches it changes.
      const listsNow = (write.kind === 'create' || write.resetCredential || write.keyShapeChanged) &&
        !nativeCredentialRequired(policy) && !isMcpToolReviewRequired(policy);
      if (listsNow) {
        const listing = await this.openMcpServerTools(write.label, {
          id: write.kind === 'create' ? write.providerId : write.entry.account.id,
          url: policy.url,
          transport: policy.transport,
          grantedTools: policy.allowedTools,
          findTools: policy.allowedTools,
        });
        // toolsListed survives only a write that keeps the server, so the stored grant names its tools.
        const granted = write.kind !== 'create' && policy.toolsListed && write.entry.account.policy.kind === 'mcp'
          ? write.entry.account.policy.allowedTools : [];
        requireOfferedTools(write.label, policy.allowedTools, listing.tools.map(({ name }) => name), granted, listing);
        return {
          ...write,
          policy: {
            ...withListing(policy, listing, this.now()),
            allowedTools: allowedToolsAfterMcpDiscovery(policy, listing.tools),
          },
        };
      }
      // A new connection, or one whose next listing will narrow its grant, takes the choice as it is. One listed
      // before keeps its grant through every later listing, so its choice is checked now, ready or not.
      if (write.kind === 'create' || (!policy.toolsListed &&
          (write.resetCredential || write.keyShapeChanged || write.entry.account.lifecycle !== 'ready'))) {
        return write;
      }
      const { account, binding } = write.entry;
      if (account.policy.kind !== 'mcp' ||
          canonicalJson(account.policy.allowedTools) === canonicalJson(policy.allowedTools)) return write;
      const ceiling = binding.allowedCapabilities;
      const withinCeiling = (name: string) => ceiling.length === 0 || ceiling.includes(name);
      requireOfferedTools(write.label, policy.allowedTools,
        account.policy.discoveredTools.map(({ name }) => name).filter(withinCeiling),
        account.policy.allowedTools.filter(withinCeiling));
      return write;
    }));
  }

  /**
   * One MCP connection's tools listed again with its saved key or sign-in, as
   * a listing writer stores them, with the edit's tool choice checked against
   * that listing: a tool the server doesn't list is refused unless the
   * connection grants it already. Its grant follows the one rule
   * (allowedToolsAfterMcpDiscovery), which keeps only the listed tools on a
   * connection no listing recorded; `note` names any tool that removes. A
   * listing that fails changes nothing, and the write is fenced on the
   * account revision the edit read.
   */
  private async withListedTools(
    actor: LiveManagementActor,
    agentId: string,
    entry: AgentConnectionEntry,
    writes: AgentConnectionWrite[],
  ): Promise<{ writes: AgentConnectionWrite[]; note?: string }> {
    const { account } = entry;
    const edited = writes.find((write) => write.kind === 'update' && write.entry.account.id === account.id);
    const write: AgentConnectionWrite = edited ??
      { kind: 'update', entry, label: account.label, policy: account.policy, resetCredential: false, keyShapeChanged: false };
    if (write.kind !== 'update' || write.policy.kind !== 'mcp' || account.policy.kind !== 'mcp' ||
        write.resetCredential || write.keyShapeChanged) {
      throw new AgentWriteRuleError(`${account.label}'s tools are listed with its key or sign-in as it is now, so list them in a change of their own.`);
    }
    if (account.lifecycle !== 'ready') {
      throw new AgentWriteRuleError(`${account.label} isn't ready, so Chickpea can't list its tools. Finish its setup, then try again.`);
    }
    const { policy } = write;
    const listing = await this.listedToolChoice(actor, agentId, account, write.label, policy);
    const allowedTools = allowedToolsAfterMcpDiscovery(policy, listing.tools);
    const listed: AgentConnectionWrite = {
      ...write,
      policy: { ...withListing(policy, listing, this.now()), allowedTools },
    };
    const removed = policy.allowedTools.filter((name) => !allowedTools.includes(name));
    const taken = allowedTools.filter((name) => !policy.allowedTools.includes(name));
    const note = removed.length
      ? `${account.label} doesn't list ${removed.join(', ')} now, and Chickpea had no earlier listing of its tools to keep ${removed.length === 1 ? 'it' : 'them'} by, so the Agent may no longer use ${removed.length === 1 ? 'it' : 'them'}.`
      : taken.length
        ? `${account.label} had no tools listed or chosen, so the Agent may now use every tool it lists: ${taken.join(', ')}.`
        : undefined;
    return {
      writes: edited ? writes.map((other) => other === edited ? listed : other) : [...writes, listed],
      ...(note ? { note } : {}),
    };
  }

  /**
   * The MCP connection's tools listed with its saved key or sign-in, reading
   * on until the listing has every tool `policy` chooses (U11-2's bounds),
   * with that choice checked against it as requireOfferedTools does. Nothing
   * is written.
   */
  private async listedToolChoice(
    actor: LiveManagementActor,
    agentId: string,
    account: ConnectionAccount,
    label: string,
    policy: ConnectionAccountMcpPolicy,
  ): Promise<McpDiscoveryResult> {
    if (account.policy.kind !== 'mcp') throw new Error('The connection is not an MCP server');
    const [workspaceId] = connectionWorkspaceIds(actor, await this.stores.identity.getOrganization());
    if (!this.stores.listConnectionTools || !workspaceId) {
      throw new ManagementError('invalid_request', 'Listing a connection\'s tools is unavailable in this workspace.');
    }
    const result = await this.stores.listConnectionTools({
      agentId,
      connectionId: account.id,
      actor: { workspaceId, actorMembershipId: actor.membershipId },
      grantedTools: [...new Set([...account.policy.allowedTools, ...policy.allowedTools])],
      findTools: policy.allowedTools,
    });
    if (!result.ok) {
      throw new AgentWriteRuleError(`Nothing changed: Chickpea couldn't list ${account.label}'s tools. ${result.message}`);
    }
    requireOfferedTools(label, policy.allowedTools, result.listing.tools.map(({ name }) => name),
      account.policy.allowedTools, result.listing);
    return result.listing;
  }

  /**
   * Before a Slack edit waits for the person's approval: when it chooses a
   * tool the stored listing lacks, the server is listed first, so a tool it
   * doesn't offer is refused now instead of after the person approves. The
   * approved edit lists it again (writeAgentEdit).
   */
  private async requireSlackToolChoiceListed(
    actor: LiveManagementActor,
    operation: Extract<ManagementOperation, { kind: 'update_agent' }>,
  ): Promise<void> {
    if (actor.origin.kind !== 'slack' || operation.listMcpTools || !operation.patch.mcpServers) return;
    const edit = await this.agentEdit(actor, operation.agentId, operation.patch);
    const fence = operation.credentialFence ?? (this.stores.checkSavedConnectionKey ? 'destination' : 'policy');
    const { mcpServers } = projectManagementAgentPatch(edit.agent, edit.patch, fence);
    const choices = mcpServers ? unlistedToolChoices(agentConnectionWrites(edit.connections, { mcpServers }, fence)) : [];
    // A listing sends the connection's saved key or sign-in, which only a member who may change it sends.
    if (choices.some(({ entry }) => !canManageOwnedResource(managementActorPrincipal(actor), entry.account))) {
      throw new ManagementError('forbidden', TEAM_CONNECTION_ADMIN_ONLY);
    }
    for (const choice of choices) {
      await this.listedToolChoice(actor, operation.agentId, choice.entry.account, choice.label, choice.policy);
    }
  }

  /**
   * A reviewed connector's tools changed through its review
   * (reviewed-tools.ts), as one more write fenced on the account revision the
   * edit read. The edit itself leaves the connection as it is.
   */
  private async withReviewedTools(
    actor: LiveManagementActor,
    agentId: string,
    entry: AgentConnectionEntry,
    change: { addTools?: string[]; refresh?: true },
    writes: AgentConnectionWrite[],
  ): Promise<{ writes: AgentConnectionWrite[]; note?: string }> {
    const { account } = entry;
    // The plugin grants what Admin may; Slack grants no reviewed tool. Admin's Refresh tools calls the review itself.
    if (actor.origin.kind !== 'mcp') {
      throw new AgentWriteRuleError(`${account.label}'s tools are chosen, and listed again, on the Agent's page in Admin.`);
    }
    if (writes.some((write) => write.kind !== 'create' && write.entry.account.id === account.id)) {
      throw new AgentWriteRuleError(`${account.label}'s tools change through its review in a change of their own.`);
    }
    const [workspaceId] = connectionWorkspaceIds(actor, await this.stores.identity.getOrganization());
    const listTools = this.stores.listConnectionTools;
    const { reviewedToolsPolicy } = await import('./reviewed-tools.ts');
    const { policy, note } = await reviewedToolsPolicy({
      entry,
      change,
      now: this.now(),
      ...(listTools && workspaceId
        ? {
            list: (grantedTools: readonly string[]) => listTools({
              agentId, connectionId: account.id, actor: { workspaceId, actorMembershipId: actor.membershipId }, grantedTools,
            }),
          }
        : {}),
    });
    const write: AgentConnectionWrite = {
      kind: 'update', entry, label: account.label, policy, resetCredential: false, keyShapeChanged: false,
    };
    return { writes: [...writes, write], ...(note ? { note } : {}) };
  }

  private async openMcpServerTools(
    label: string,
    server: OpenMcpServer,
  ): Promise<McpDiscoveryResult> {
    if (!this.stores.discoverMcpServer) {
      throw new ManagementError('invalid_request', 'MCP server checks are unavailable in this workspace.');
    }
    const result = await this.stores.discoverMcpServer(server);
    if (!result.ok) {
      throw new AgentWriteRuleError(`${label} was not saved: Chickpea could not connect to it. ${result.message}`);
    }
    const { ok: _ok, ...listing } = result;
    return listing;
  }

  /**
   * The connection a disconnect names on its Agent, after the checks Admin's
   * Agent-page Disconnect makes: the right to edit the Agent, then an Admin, an
   * Owner or the account's owner. Settings' Disconnect has no Agent check, so
   * it also reaches a Member's own connection on an Agent they cannot edit;
   * this operation does not.
   */
  private async agentConnectionTarget(
    actor: LiveManagementActor,
    operation: Extract<ManagementOperation, { kind: 'disconnect_connection' }>,
  ): Promise<{ agent: CustomAgentConfig; account: ConnectionAccount }> {
    const agent = await this.requireEditableAgent(actor, operation.agentId);
    const { connections } = await this.agentWithConnections(actor, agent);
    const workspaceIds = connectionWorkspaceIds(actor, await this.stores.identity.getOrganization());
    const [accounts, bindings] = await Promise.all([
      Promise.all(workspaceIds.map((workspaceId) =>
        this.stores.config.listConnectionAccounts(workspaceId))).then((groups) => groups.flat()),
      this.stores.config.listAgentConnectionBindings(agent.id),
    ]);
    const laneAccountId = (['mcp', 'api'] as const).flatMap((lane) => {
      const id = resolveAgentConnectionId(connections, lane, operation.connectionId);
      return id === undefined ? [] : [connections[lane].get(id)!.account.id];
    })[0];
    const accountId = laneAccountId ?? operation.connectionId;
    const account = accounts.find(({ id }) => id === accountId);
    const notFound = () => new ManagementError('invalid_request', `The connection was not found on ${agent.name}.`);
    if (!account || account.lifecycle === 'revoked' ||
        !bindings.some(({ connectionAccountId }) => connectionAccountId === account.id)) {
      throw notFound();
    }
    if (!canManageOwnedResource(managementActorPrincipal(actor), account)) {
      // Another member's personal account stays private from a Member, as in Admin.
      if (account.ownerKind === 'member') throw notFound();
      throw new ManagementError('forbidden', TEAM_CONNECTION_ADMIN_ONLY);
    }
    return { agent, account };
  }

  /** Admin's Disconnect: the account is revoked, its credential retired, and its schedules paused. */
  private async executeConnectionDisconnect(
    actor: LiveManagementActor,
    operation: Extract<ManagementOperation, { kind: 'disconnect_connection' }>,
  ): Promise<ImmediateMutation> {
    const { agent, account } = await this.agentConnectionTarget(actor, operation);
    const service = this.stores.connectionAccounts;
    if (!service) throw new ManagementError('invalid_request', 'Connection changes are unavailable in this workspace.');
    const principal = managementActorPrincipal(actor);
    const disconnect = () => service.disconnectForAgent({
      principal,
      agentId: agent.id,
      connectionAccountId: account.id,
    });
    try {
      requirePermission(principal, account.ownerKind === 'team' ? 'connection.create_team' : 'connection.create_personal');
      // Admin retries once when dependent schedules changed mid-disconnect.
      const revoked = await disconnect().catch((error: unknown) => {
        if (error instanceof ConnectionScheduleConflictError) return disconnect();
        throw error;
      });
      return mutationForChanged([{ kind: 'connection', id: `${agent.id}:${revoked.id}:account`, revision: revoked.revision }]);
    } catch (error) {
      if (error instanceof AuthorizationError) throw new ManagementError('forbidden', TEAM_CONNECTION_ADMIN_ONLY);
      if (error instanceof ConnectionScheduleConflictError) throw new ManagementError('revision_conflict', error.message);
      if (error instanceof ManagedConnectionProviderUnavailableError) {
        throw new ManagementError(
          'invalid_request',
          `Restore the ${error.adapterId} provider credentials before disconnecting this managed account so its remote account can also be removed.`,
        );
      }
      if (error instanceof ManagedConnectionRemoteRevokeError) {
        throw new ManagementError(
          'removal_incomplete',
          `${agent.name} no longer uses ${account.label}, but Chickpea could not remove its sign-in yet. Remove the connection again to finish.`,
        );
      }
      throw error;
    }
  }

  /** The website login a removal names on its Agent, after the checks Admin's Remove makes. */
  private async agentWebsiteLoginTarget(
    actor: LiveManagementActor,
    operation: Extract<ManagementOperation, { kind: 'remove_website_login' }>,
  ): Promise<{ agent: CustomAgentConfig; login?: WebsiteLogin }> {
    const agent = await this.requireEditableAgent(actor, operation.agentId);
    if (!this.stores.websiteLogins) {
      throw new ManagementError('invalid_request', 'Website logins are unavailable in this workspace.');
    }
    try {
      const login = await removableAgentWebsiteLogin({
        principal: managementActorPrincipal(actor),
        agent,
        loginId: operation.loginId,
        logins: this.stores.websiteLogins.store,
      });
      return { agent, ...(login ? { login } : {}) };
    } catch (error) {
      if (error instanceof WebsiteLoginGrantNotFoundError) {
        throw new ManagementError('invalid_request', `The website login was not found on ${agent.name}.`);
      }
      if (error instanceof AuthorizationError) {
        throw new ManagementError('forbidden', 'Only a Chickpea Owner or Admin can remove a website login.');
      }
      throw error;
    }
  }

  private async executeWebsiteLoginRemoval(
    actor: LiveManagementActor,
    operation: Extract<ManagementOperation, { kind: 'remove_website_login' }>,
  ): Promise<ImmediateMutation> {
    await this.agentWebsiteLoginTarget(actor, operation);
    const logins = this.stores.websiteLogins!;
    await removeAgentWebsiteLogin({
      principal: managementActorPrincipal(actor),
      agentId: operation.agentId,
      loginId: operation.loginId,
      config: this.stores.config,
      logins: logins.store,
      deletion: () => logins,
    });
    const agent = await this.stores.config.getAgent(operation.agentId);
    return mutationForChanged([{ kind: 'agent', id: agent.id, revision: agent.revision }]);
  }

  private async editableAgentsWithConnections(actor: LiveManagementActor): Promise<CustomAgentConfig[]> {
    return Promise.all((await this.editableAgents(actor)).map(async (agent) =>
      (await this.agentWithConnections(actor, agent)).agent));
  }

  private async editableAgents(actor: LiveManagementActor): Promise<CustomAgentConfig[]> {
    const agents = await this.stores.config.listUserAgents();
    const editable = actor.role === 'member'
      ? agents.filter((agent) => this.actorCanEditAgent(actor, agent))
      : agents;
    return actor.actingAgentId && actor.actingAgentId !== CHICKPEA_AGENT_ID
      ? editable.filter(({ id }) => id === actor.actingAgentId)
      : editable;
  }

  private async duplicateAgentIdentityResult(
    actor: LiveManagementActor,
    operations: readonly ManagementOperation[],
  ): Promise<ManagementDuplicateIdentityResult | undefined> {
    const operation = operations[0];
    if (operations.length !== 1 || operation?.kind !== 'create_agent') return undefined;
    const candidates = (await this.editableAgents(actor))
      .filter(({ id }) => id !== operation.agent.id)
      .map((agent) => ({
        id: agent.id,
        name: agent.name,
        normalizedName: normalizeAgentIdentityName(agent.name),
        handle: agent.slackPresence?.normalizedHandle ?? normalizeAgentHandle(agent.name),
      }));
    const requestedName = operation.agent.name.trim();
    const normalizedName = normalizeAgentIdentityName(requestedName);
    const requestedHandle = normalizeAgentHandle(
      operation.agent.requestedHandle ?? requestedName,
    );
    const handleMatches = candidates.filter(({ handle }) => handle === requestedHandle);
    if (operation.duplicateResolution === 'create_distinct') {
      if (handleMatches.length > 0) {
        throw new ManagementError(
          'invalid_request',
          'Choose a unique Slack handle for the distinct Agent.',
        );
      }
      return undefined;
    }
    const matches = candidates.filter(({ normalizedName: candidateName, handle }) =>
      candidateName === normalizedName || handle === requestedHandle);
    if (matches.length === 0) return undefined;
    const projected = [...matches]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(({ id, name, handle }) => ({ id, name, handle }));
    return {
      status: 'clarification_required',
      clarification: {
        kind: 'duplicate_agent_identity',
        requested: { name: requestedName, handle: requestedHandle },
        matches: projected,
        options: ['use_existing', 'create_distinct'],
      },
      presentation: {
        slack: duplicateAgentIdentityText(projected, escapeSlackControlCharacters),
        markdown: duplicateAgentIdentityText(projected, plainPresentationText),
      },
    };
  }

  private async requesterAuthorizedSkillChange(
    actor: LiveManagementActor,
    change: ReversibleSkillChange,
    targetAgent: CustomAgentConfig,
  ): Promise<boolean> {
    const systemSlackRoute = actor.origin.kind === 'slack' && actor.origin.agentId === CHICKPEA_AGENT_ID;
    const editableAgentNames = systemSlackRoute
      ? (await this.editableAgents(actor)).map(({ name }) => name)
      : [targetAgent.name];
    if (systemSlackRoute && editableAgentNames.filter((name) =>
      name.trim().toLowerCase() === targetAgent.name.trim().toLowerCase()).length !== 1) {
      return false;
    }
    return explicitRequesterSkillChange(requestAddressedHere(actor), systemSlackRoute, change, {
      targetAgentName: targetAgent.name,
      installedSkillNames: targetAgent.skills.map(({ name }) => name),
      editableAgentNames,
    });
  }

  private assertProposalBinding(
    actor: LiveManagementActor,
    proposal: Pick<
      ManagementChangeSetProposalRecord,
      'organizationId' | 'actorUserId' | 'actorMembershipId' | 'approvalScopeKey'
    >,
  ): void {
    if (proposal.organizationId !== actor.organizationId ||
        proposal.actorUserId !== actor.userId ||
        proposal.actorMembershipId !== actor.membershipId ||
        proposal.approvalScopeKey !== managementApprovalScopeKey(actor)) {
      throw new ManagementError(
        'proposal_binding_mismatch',
        'The confirmation does not match its initiating user and origin.',
      );
    }
  }

  private async snapshot(actor: LiveManagementActor): Promise<ManagementWorkspaceSnapshot> {
    const userAgentScoped = isUserAgentScoped(actor);
    // As in Admin, provider and Workspace model settings are for Owners and Admins.
    const showsSettings = actor.role !== 'member' && !userAgentScoped;
    const [
      allAgents, channels, allGrants, organization, caller, keySources, models, currentAgent, workspaceModels,
    ] = await Promise.all([
      this.stores.config.listUserAgents(),
      this.stores.config.listChannels(),
      this.stores.config.listAgentChannelGrants(),
      this.stores.identity.getOrganization(),
      this.stores.identity.getUser(actor.userId),
      showsSettings
        ? Promise.all(PROVIDER_KEY_IDS.map(async (id) => [
            id,
            await this.stores.providerCredentialSource?.(id) ?? 'missing',
          ] as const)).then((sources) => new Map<ManagementModelProviderId, ManagedProviderSource>(sources))
        : undefined,
      this.stores.models?.availability().catch(() => {
        console.warn('[chickpea:management] model availability could not be read');
        return undefined;
      }),
      actor.origin.kind === 'slack' && actor.origin.agentId
        ? optionalAgent(this.stores.config, actor.origin.agentId)
        : Promise.resolve(undefined),
      this.workspaceModelRows(),
    ]);
    // Admin's Providers page rows; without model sources, the key providers with no known access.
    const providerRows: Array<{ id: ManagementModelProviderId; access?: ManagementModelAccess }> =
      models?.providers ?? PROVIDER_KEY_IDS.map((id) => ({ id }));
    const providerImpacts = await resolveProviderRuntimeImpacts(
      this.stores.config,
      keySources ? providerRows.map(({ id }) => id) : [],
    );
    const editable = actor.role === 'member'
      ? allAgents.filter((agent) => this.actorCanEditAgent(actor, agent))
      : allAgents;
    const agents = userAgentScoped
      ? editable.filter(({ id }) => id === actor.actingAgentId)
      : editable;
    const workspaceIds = connectionWorkspaceIds(actor, organization);
    const connectionAgents = currentAgent && !agents.some(({ id }) => id === currentAgent.id)
      ? [...agents, currentAgent]
      : agents;
    const [allConnectionAccounts, agentBindingEntries, websiteLogins] = await Promise.all([
      Promise.all(workspaceIds.map((workspaceId) =>
        this.stores.config.listConnectionAccounts(workspaceId))).then((groups) => groups.flat()),
      Promise.all(connectionAgents.map(async (agent) => [
        agent.id,
        await this.stores.config.listAgentConnectionBindings(agent.id),
      ] as const)),
      this.stores.websiteLogins ? listWebsiteLogins(this.stores.websiteLogins.store) : Promise.resolve([]),
    ]);
    const principal = managementActorPrincipal(actor);
    const visibleConnectionAccounts = visibleConnectionAccountsOf(allConnectionAccounts, actor.membershipId);
    const connectionsByAgent = new Map(agentBindingEntries.map(([agentId, bindings]) => [
      agentId,
      projectAgentConnectionAccounts(principal, agentId, allConnectionAccounts, visibleConnectionAccounts, bindings),
    ] as const));
    const bindingsByAgent = new Map(agentBindingEntries);
    const connectionViews = new Map(agents.map(({ id }) => [
      id,
      agentConnections(allConnectionAccounts, bindingsByAgent.get(id) ?? [], actor.membershipId),
    ]));
    const connectionsOf = (agentId: string) => connectionViews.get(agentId)!;
    const effectiveCurrentConnections = currentAgent
      ? projectEffectiveConnectionAccounts(
          allConnectionAccounts,
          bindingsByAgent.get(currentAgent.id) ?? [],
          actor.membershipId,
        ).filter(({ policy }) => policy.kind === 'managed'
          ? policy.allowedCapabilities.length > 0
          : policy.kind === 'mcp'
            ? policy.allowedTools.length > 0
            : policy.allowedMethods.length > 0)
        .map(({ account, binding, policy }) => {
          const {
            accountRevision: _accountRevision,
            bindingAccountId: _bindingAccountId,
            bindingRevision: _bindingRevision,
            ...connection
          } = managementConnectionProjection(account, binding, policy);
          return connection;
        })
        .sort((left, right) => left.id.localeCompare(right.id))
      : [];
    const visibleAgentIds = new Set(agents.map(({ id }) => id));
    const grants = allGrants.filter((grant) => visibleAgentIds.has(grant.agentId));
    const grantsByChannel = new Map<string, Array<{
      agentId: string;
      status: typeof grants[number]['status'];
      revision: number;
    }>>();
    for (const grant of grants) {
      const key = channelKey(grant.workspaceId, grant.channelId);
      const entries = grantsByChannel.get(key) ?? [];
      entries.push({
        agentId: grant.agentId,
        status: grant.status,
        revision: grant.revision,
      });
      grantsByChannel.set(key, entries);
    }
    // Active Agent grants are the durable reach authority. Older workspaces
    // can legitimately contain a grant without the optional Channel metadata
    // row, and routine execution already honors that shape. Surface a minimal
    // Channel projection so inspection and authoring agree with routing.
    const projectedChannels = [...channels];
    const projectedChannelKeys = new Set(channels.map((channel) =>
      channelKey(channel.workspaceId, channel.channelId)));
    for (const grant of grants) {
      const key = channelKey(grant.workspaceId, grant.channelId);
      if (projectedChannelKeys.has(key)) continue;
      projectedChannels.push({
        workspaceId: grant.workspaceId,
        channelId: grant.channelId,
        revision: 0,
        ...(grant.channelLabel ? { label: grant.channelLabel } : {}),
        lifecycle: 'active',
      });
      projectedChannelKeys.add(key);
    }
    const grantedChannels = userAgentScoped || actor.role === 'member'
      ? projectedChannels.filter((channel) => grantsByChannel.has(channelKey(
          channel.workspaceId,
          channel.channelId,
        )))
      : projectedChannels;
    const visibleChannels = actor.role === 'member'
      ? await this.channelsSlackShowsMember(actor, grantedChannels)
      : grantedChannels;
    const refs: ManagementObjectRef[] = [
      ...agents.map((agent) => ({ kind: 'agent' as const, id: agent.id, revision: agent.revision })),
      ...visibleChannels.map((channel) => ({
        kind: 'channel' as const,
        id: channelKey(channel.workspaceId, channel.channelId),
        revision: channel.revision ?? 1,
      })),
      ...grants.map((grant) => ({
        kind: 'channel_grant' as const,
        id: grantKey(grant.workspaceId, grant.channelId, grant.agentId),
        revision: grant.revision,
      })),
      ...[...connectionsByAgent.entries()].flatMap(([agentId, connections]) =>
        connections.flatMap((connection) => [{
          kind: 'connection' as const,
          id: `${agentId}:${connection.id}:account`,
          revision: connection.accountRevision,
        }, {
          kind: 'connection' as const,
          id: `${agentId}:${connection.bindingAccountId}:binding`,
          revision: connection.bindingRevision,
        }])),
    ];
    if (workspaceModels) {
      for (const role of MODEL_ROLES) {
        refs.push({ kind: 'workspace_model', id: role, revision: workspaceModels[role]?.revision ?? 0 });
      }
    }
    const [team, groupDms, routineSchedulingAvailable, imagePins, slackTeamName] = await Promise.all([
      permissionForRole(actor.role).has('team.view') && !userAgentScoped
        ? this.teamSnapshot(actor.organizationId)
        : undefined,
      this.groupDmEligibility(agents, allGrants, organization?.slackTeamId ?? undefined),
      userAgentScoped ? this.isRoutineSchedulingAvailable() : false,
      Promise.all(agents.map(async ({ id }) => {
        const imageModel = (await this.stores.config.getAgentModelRole(id, 'image'))?.modelId;
        return [id, imageModel ? { imageModel } : {}] as const;
      })).then((entries) => new Map<string, { imageModel?: string }>(entries)),
      this.slackTeamName(organization?.slackTeamId ?? undefined),
    ]);
    const selfAgent = userAgentScoped ? agents[0] : undefined;
    const usableAgents = actor.role === 'member' && !userAgentScoped && organization?.slackTeamId
      ? await this.usableAgents(actor, allAgents, organization.slackTeamId)
      : undefined;
    return {
      organizationId: actor.organizationId,
      ...(organization?.slackTeamId ? { slackTeamId: organization.slackTeamId } : {}),
      ...(slackTeamName ? { slackTeamName } : {}),
      caller: {
        membershipId: actor.membershipId,
        role: actor.role,
        displayName: caller?.displayName ?? null,
      },
      ...(actor.origin.kind === 'slack' && actor.origin.agentId
        ? { currentAgentId: actor.origin.agentId }
        : {}),
      connectors: CONNECTION_CATALOG_PRESETS.map(({ id, name, description }) => ({
        id,
        name,
        description,
        kind: 'setup_catalog_entry' as const,
      })),
      connectorCount: CONNECTION_CATALOG_PRESETS.length,
      ...(currentAgent
        ? {
            currentAgent: {
              id: currentAgent.id,
              name: currentAgent.name,
              effectiveConnections: effectiveCurrentConnections,
            },
          }
        : {}),
      ...(usableAgents ? { usableAgents } : {}),
      agents: agents.map(({
        id,
        revision,
        name,
        description,
        instructions,
        enabled,
        lifecycle,
        creatorMembershipId,
        unplacedDmAccess,
        editPolicy,
        configurationGeneration,
        slackPresence,
        model,
        modelEffort,
        skills,
        repositories,
        websiteLogins: grants,
      }) => ({
        id,
        revision,
        name,
        ...(description ? { description } : {}),
        instructions,
        enabled,
        ...(lifecycle ? { lifecycle } : {}),
        ...(creatorMembershipId ? { creatorMembershipId } : {}),
        ...(creatorMembershipId && canChangeAgentUnplacedDmAccess(actor, { creatorMembershipId }) &&
          !allGrants.some((grant) => grant.agentId === id && grant.status === 'active')
          ? { dmAccess: unplacedDmAccess ?? 'creator_only' } : {}),
        ...(editPolicy ? { editPolicy } : {}),
        ...(configurationGeneration !== undefined ? { configurationGeneration } : {}),
        ...(slackPresence
          ? {
              slackPresence: {
                requestedHandle: slackPresence.requestedHandle,
                normalizedHandle: slackPresence.normalizedHandle,
                desiredState: slackPresence.desiredState,
                health: slackPresence.health,
                ...(slackPresence.errorCode ? { errorCode: slackPresence.errorCode } : {}),
                avatar: { ...slackPresence.avatar },
              },
            }
          : {}),
        ...(model ? { model } : {}),
        ...(modelEffort ? { modelEffort } : {}),
        ...imagePins.get(id),
        effectiveModels: effectiveAgentModels(model, modelEffort, imagePins.get(id)?.imageModel, workspaceModels),
        skills,
        mcpServers: connectionsOf(id).mcpServers.map(snapshotMcpConnection),
        apiConnections: connectionsOf(id).apiConnections.map(snapshotApiConnection),
        connectionStatus: managementConnectionStatus(connectionsOf(id)),
        ...((connectionsByAgent.get(id)?.length ?? 0) > 0
          ? { connections: connectionsByAgent.get(id)!.map(withoutRevisions) }
          : {}),
        repositories,
        ...(grants?.length
          ? { websiteLogins: projectAgentWebsiteLogins(grants, websiteLogins) }
          : {}),
        groupDms: groupDms.get(id)!,
        ...(agentAppIsLive(slackPresence) ? { ownSlackApp: { handle: slackPresence.normalizedHandle } } : {}),
      })),
      channels: visibleChannels.map((channel) => ({
        workspaceId: channel.workspaceId,
        channelId: channel.channelId,
        revision: channel.revision ?? 1,
        ...(channel.label ? { label: channel.label } : {}),
        lifecycle: channel.lifecycle,
        grants: (grantsByChannel.get(channelKey(channel.workspaceId, channel.channelId)) ?? [])
          .sort((left, right) => left.agentId.localeCompare(right.agentId)),
      })),
      providers: !keySources ? [] : providerRows.map(({ id, access }) => {
        const impact = providerImpacts.get(id)!;
        // Workers AI has no key of its own: the deployment provides it or not.
        const source = id === 'workers-ai' ? access ? 'env' : 'missing' : keySources.get(id) ?? 'missing';
        return {
          id,
          available: access !== undefined,
          ...(access ? { access } : {}),
          source,
          mutable: id !== 'workers-ai' && source !== 'env',
          workspaceDefaultAffected: impact.workspaceDefaultAffected,
          inheritingAgentCount: impact.activeInheritingAgentCount,
          affectedAgents: [...impact.pinnedAgents, ...impact.inheritingAgents]
            .filter((agent) => visibleAgentIds.has(agent.id))
            .map(({ id: agentId, name }) => ({ id: agentId, name })),
        };
      }),
      ...(showsSettings && workspaceModels
        ? {
            workspaceModels: {
              chat: workspaceModelChoice(workspaceModels.chat),
              image: {
                model: workspaceModels.image?.modelId ?? null,
                revision: workspaceModels.image?.revision ?? 0,
              },
              coding: workspaceModelChoice(workspaceModels.coding),
            },
          }
        : {}),
      modelCatalog: models?.catalog ?? NO_MODEL_CATALOG,
      ...(userAgentScoped && selfAgent
        ? {
            selfManagement: {
              routineSchedulingAvailable,
              capabilityHealth: selfCapabilityHealth(
                { ...connectionsOf(selfAgent.id), repositories: selfAgent.repositories },
                grants,
                connectionsByAgent.get(selfAgent.id) ?? [],
              ),
            },
          }
        : {}),
      ...(team ? { team } : {}),
      websiteLoginSetup: WEBSITE_LOGIN_SETUP,
      effectiveRevision: effectiveConfigurationRevision(refs),
    };
  }

  /** One Slack lookup per Channel serves every Agent but those with their own Slack app. */
  private async groupDmEligibility(
    agents: readonly CustomAgentConfig[],
    grants: readonly AgentChannelGrant[],
    workspaceId: string | undefined,
  ): Promise<ReadonlyMap<string, GroupDmEligibility>> {
    if (!workspaceId) return new Map(agents.map(({ id }) => [id, 'unknown']));
    let shared: Promise<PrivateAgentPlacementFacts> | undefined;
    const facts = (agent: CustomAgentConfig) => agent.slackPresence?.kind === 'agent_app'
      ? this.slackFactsFor(workspaceId, agent)
      : shared ??= this.slackFactsFor(workspaceId).then(oneLookupPerChannel);
    return new Map(await Promise.all(agents.map(async (agent) => {
      const placed = grants.some((grant) => grant.agentId === agent.id &&
        grant.workspaceId === workspaceId && grant.status === 'active');
      return [agent.id, await resolveGroupDmEligibility({
        agent,
        workspaceId,
        grants,
        ...(placed ? { transport: await facts(agent) } : {}),
      })] as const;
    })));
  }

  /** The Workspace models Admin Settings edits, from the only installation, as Admin reads them. */
  private async workspaceModelRows(): Promise<WorkspaceModelRows | undefined> {
    const installation = await modelDefaultInstallation(this.stores.config);
    if (!installation) return undefined;
    const { workspaceId } = installation;
    const [chat, image, coding] = await Promise.all([
      this.stores.config.getWorkspaceModelDefault(workspaceId),
      this.stores.config.getWorkspaceModelRole(workspaceId, 'image'),
      this.stores.config.getWorkspaceModelRole(workspaceId, 'coding'),
    ]);
    return {
      workspaceId,
      ...(chat ? { chat } : {}),
      ...(image ? { image } : {}),
      ...(coding ? { coding } : {}),
    };
  }

  private async workspaceModel(role: ModelRole): Promise<{ workspaceId: string; current: WorkspaceModelChoice }> {
    const rows = await this.workspaceModelRows();
    if (!rows) throw new ManagementError('invalid_request', 'Connect Slack before choosing a Workspace model.');
    return { workspaceId: rows.workspaceId, current: workspaceModelChoice(rows[role]) };
  }

  /** Admin's model checks; a service built without them writes no model, as an unchecked choice would pass. */
  private requireModelSources(): ManagementModelSources {
    const { models } = this.stores;
    if (!models) {
      throw new ManagementError('invalid_request', 'Model choices cannot be checked on this installation.');
    }
    return models;
  }

  /**
   * The name Admin shows for this workspace. A gateway install keeps no
   * connected credential, so only a credential for another team rules it out.
   */
  private async slackTeamName(slackTeamId: string | undefined): Promise<string | undefined> {
    const { env, settings, identity } = this.stores;
    if (!slackTeamId || !settings) return undefined;
    try {
      const stored = await readStoredSlackTeamInfo(env, settings, { state: identity as IdentityStore });
      return stored.teamId && stored.teamId !== slackTeamId ? undefined : stored.teamName;
    } catch {
      console.warn('[chickpea:management] Slack workspace name could not be read');
      return undefined;
    }
  }

  private async teamSnapshot(
    organizationId: string,
  ): Promise<NonNullable<ManagementWorkspaceSnapshot['team']>> {
    const [memberships, bindings] = await Promise.all([
      this.stores.identity.listMemberships(),
      this.stores.identity.listExternalIdentities(),
    ]);
    const scopedMemberships = memberships.filter((membership) =>
      membership.organizationId === organizationId);
    const users = await Promise.all(scopedMemberships.map(({ userId }) =>
      this.stores.identity.getUser(userId)));
    const usersById = new Map(users.filter(Boolean).map((user) => [user!.id, user!]));
    const bindingsByMembership = new Map(bindings
      .filter((binding) => binding.organizationId === organizationId)
      .map((binding) => [binding.membershipId, binding]));
    return {
      members: scopedMemberships.map((membership) => {
        const binding = bindingsByMembership.get(membership.id);
        return {
          id: membership.id,
          userId: membership.userId,
          displayName: usersById.get(membership.userId)?.displayName ?? null,
          slackTeamId: binding?.slackTeamId ?? null,
          slackUserId: binding?.slackUserId ?? null,
          role: membership.role,
          status: membership.status,
          revision: membershipRevision(membership),
        };
      }),
    };
  }

  private async requireAgentMemory(agentId: string): Promise<AgentMemory> {
    if (!this.stores.memory) {
      throw new ManagementError('invalid_request', 'Memory management is unavailable.');
    }
    const agent = await optionalAgent(this.stores.config, agentId);
    if (!agent) throw new ManagementError('invalid_request', 'The Agent was not found.');
    return this.stores.memory.getAgentMemory(agentId);
  }

  private async requireWorkspaceScope(
    actor: LiveManagementActor,
    workspaceId: string,
  ): Promise<void> {
    const organization = await this.stores.identity.getOrganization();
    if (!organization || organization.id !== actor.organizationId ||
        organization.slackTeamId !== workspaceId) {
      throw new ManagementError('invalid_request', 'The workspace was not found.');
    }
  }

  async preflightScheduleAction(context: ManagementActorContext, operation: ManagementRoutineOperation) {
    const actor = await this.requireLiveActor(context, { cleanupRetention: false });
    if (await this.actingAgentOperationHandoff(actor, operation)) return;
    await this.requireRoutineMutation(actor, operation, { allowIdempotentSaveReplay: true });
  }

  private async requireRoutineMutation(
    actor: LiveManagementActor,
    operation: ManagementRoutineOperation,
    options: { allowIdempotentSaveReplay?: boolean } = {},
  ) {
    const destination = await this.authorizeRoutineMutation(actor, operation, options);
    return destination;
  }

  /** Only execution opens a new DM. Authorization and a refusal must leave it alone. */
  private async authorizeRoutineMutation(
    actor: LiveManagementActor,
    operation: ManagementRoutineOperation,
    options: { allowIdempotentSaveReplay?: boolean },
  ): Promise<string | (() => Promise<string>)> {
    if (!this.stores.routines) {
      throw new ManagementError('invalid_request', 'Routine management is unavailable.');
    }
    await this.requireWorkspaceScope(actor, operation.workspaceId);
    const existingRoutine = operation.routineId
      ? await this.stores.routines.getRoutine(operation.routineId)
      : undefined;
    // An ID that names no schedule, or another person's DM routine, gets this one answer
    // whatever version or Channel is sent, so no error shows that the routine exists.
    if (operation.routineId && !(existingRoutine && (
      existingRoutine.destination.kind !== 'direct_thread' || this.directRoutineIsVisible(
        actor,
        existingRoutine,
        await this.stores.config.getAgentScheduleReference(existingRoutine.id),
      )
    ))) {
      throw new ManagementError('invalid_request', 'The routine was not found.');
    }
    const channelId = await this.routineMutationChannelId(actor, operation, existingRoutine);
    const directRoutine = typeof channelId !== 'string' || existingRoutine?.destination.kind === 'direct_thread' ||
      (operation.kind === 'save_routine' && operation.destination?.kind === 'current_dm_thread');
    if (!directRoutine) {
      const channel = await this.stores.config.getChannel(operation.workspaceId, channelId);
      if (channel?.lifecycle === 'archived') {
        throw new ManagementError('invalid_request', 'The routine Channel was not found.');
      }
    }
    if (operation.kind === 'save_routine' || operation.kind === 'run_routine') {
      const available = await this.isRoutineSchedulingAvailable();
      if (!available) {
        throw new ManagementError(
          'routines_unavailable_on_target',
          'Routine scheduling is unavailable on this deployment.',
        );
      }
    }
    if (operation.kind === 'save_routine') {
      const agent = await optionalAgent(this.stores.config, operation.agentId);
      if (directRoutine) {
        if (!agent || !isActiveUserAgent(agent)) {
          throw new ManagementError('invalid_request', 'The schedule Agent is not available.');
        }
        if (isUserAgentScoped(actor) && operation.agentId !== actor.actingAgentId) {
          throw new ChickpeaHandoffRequired(chickpeaHandoff(actor, operation.kind, {
            kind: 'agent', id: operation.agentId,
          }));
        }
        await this.requirePrivateAgentUse(actor, agent, operation.workspaceId);
      } else {
        const grants = await this.stores.config.listAgentChannelGrants(
          operation.workspaceId,
          channelId,
        );
        if (!agent || !agent.enabled || agent.lifecycle === 'archived' ||
            !grants.some((grant) => grant.agentId === agent.id && grant.status === 'active')) {
          throw new ManagementError(
            'invalid_request',
            'The schedule Agent is not active in this Channel.',
          );
        }
        if (!this.actorCanEditAgent(actor, agent)) {
          throw new ManagementError('forbidden', SCHEDULE_AGENT_NOT_AVAILABLE);
        }
      }
    }
    // Admin's schedules page acts only on a routine the person can read, and
    // keeps disable on its audit route, which needs admin.configure. A member's
    // new Channel routine follows the same read rule for its Channel.
    const readsEveryRoutine = permissionForRole(actor.role).has('admin.configure');
    if (operation.kind === 'save_routine' && !operation.routineId) {
      if (operation.expectedVersion !== undefined) {
        throw new ManagementError('invalid_request', 'A new routine cannot have an expected version.');
      }
      if (!directRoutine && !readsEveryRoutine) {
        await this.requireMemberInChannel(actor, operation.workspaceId, channelId);
      }
      return channelId;
    }
    const routineId = operation.routineId;
    if (!routineId) throw new ManagementError('invalid_request', 'The routine was not found.');
    const routine = existingRoutine;
    const versionChanged = 'expectedVersion' in operation &&
      routine?.version !== operation.expectedVersion;
    if (!routine || routine.deletedAt !== null || routine.workspaceId !== operation.workspaceId ||
        routine.channelId !== channelId ||
        (versionChanged && !options.allowIdempotentSaveReplay)) {
      throw new ManagementError('revision_conflict', 'The routine changed.');
    }
    const reference = await this.stores.config.getAgentScheduleReference(routineId);
    if (!reference) {
      throw new ManagementError('invalid_request', 'The schedule Agent binding was not found.');
    }
    if (routine.destination.kind === 'direct_thread') {
      if ('channelId' in operation && operation.channelId !== undefined) {
        throw new ManagementError('invalid_request', 'The private DM destination is unavailable.');
      }
      if (operation.kind === 'take_over_routine') {
        throw new ManagementError('invalid_request', DM_ROUTINE_RUNS_AS_OWNER);
      }
      if (operation.kind === 'save_routine' && operation.agentId !== reference.agentId) {
        throw new ManagementError(
          'invalid_request',
          actor.origin.kind === 'mcp'
            ? MCP_DM_ROUTINE_KEEPS_AGENT
            : 'Use Chickpea Agent reassignment instead of changing schedule ownership during an edit.',
        );
      }
      if (operation.kind === 'reassign_routine_agent') {
        if (actor.actingAgentId !== CHICKPEA_AGENT_ID || actor.origin.kind !== 'slack') {
          throw new ManagementError('forbidden', 'Mention Chickpea in the private DM to reassign this schedule.');
        }
        const agent = await optionalAgent(this.stores.config, operation.agentId);
        if (!agent || !isActiveUserAgent(agent)) {
          throw new ManagementError('invalid_request', 'The schedule Agent is not available.');
        }
        await this.requirePrivateAgentUse(actor, agent, operation.workspaceId);
      }
      return channelId;
    }
    await this.requireEditableAgent(actor, reference.agentId,
      operation.kind === 'run_routine' ? SCHEDULE_AGENT_NOT_AVAILABLE : undefined);
    if (readsEveryRoutine) return channelId;
    if (operation.kind === 'control_routine' && operation.action === 'disable') {
      throw new ManagementError('forbidden', 'Only an Owner or Admin can disable a routine. Pause it instead.');
    }
    if (!await this.routineReadable(actor, routine)) {
      throw new ManagementError('forbidden', PRIVATE_CHANNEL_NOT_JOINED);
    }
    return channelId;
  }

  private async isRoutineSchedulingAvailable(): Promise<boolean> {
    return typeof this.stores.routineSchedulingAvailable === 'function'
      ? this.stores.routineSchedulingAvailable()
      : this.stores.routineSchedulingAvailable ?? true;
  }

  /** An MCP caller names a routine by ID; its stored conversation is the destination. */
  private async routineMutationChannelId(
    actor: LiveManagementActor,
    operation: ManagementRoutineOperation,
    existing: RoutineDefinition | undefined,
  ): Promise<string | (() => Promise<string>)> {
    if (operation.kind === 'save_routine' && operation.destination?.kind === 'initiator_dm') {
      if (!reachesDmSchedulesByOwner(actor) || operation.channelId !== undefined || operation.routineId !== undefined) {
        throw new ManagementError('invalid_request', 'The private DM destination is unavailable.');
      }
      return this.initiatorDirectMessage(actor, operation.workspaceId);
    }
    const directOrigin = slackDirectOrigin(actor);
    if (operation.kind === 'save_routine' && operation.destination?.kind === 'current_channel_thread') {
      const origin = actor.origin;
      if (origin.kind !== 'slack' || origin.conversationKind !== 'channel' ||
          operation.workspaceId !== origin.workspaceId || operation.channelId !== origin.channelId) {
        throw new ManagementError('invalid_request', 'Thread delivery must be explicitly requested in the current Channel.');
      }
      return origin.channelId;
    }
    if (operation.kind === 'save_routine' && operation.destination?.kind === 'current_dm_thread') {
      if (!directOrigin || operation.workspaceId !== directOrigin.workspaceId ||
          operation.channelId !== undefined) {
        throw new ManagementError('invalid_request', 'The private DM destination is unavailable.');
      }
      return directOrigin.channelId;
    }
    if ('channelId' in operation && operation.channelId) return operation.channelId;
    if (directOrigin && operation.workspaceId === directOrigin.workspaceId) {
      return directOrigin.channelId;
    }
    if (reachesDmSchedulesByOwner(actor) && existing) return existing.channelId;
    throw new ManagementError('invalid_request', 'The routine destination is required.');
  }

  /**
   * The signed-in MCP caller's own DM with Chickpea's bot: the only DM an
   * MCP schedule may post in, as a Slack schedule may post only in the DM
   * it was made in. Opening it posts nothing.
   */
  private async initiatorDirectMessage(actor: LiveManagementActor, workspaceId: string) {
    const threads = this.stores.directScheduleThreads;
    const user = await this.stores.identity.getUser(actor.userId);
    if (!threads || !user || user.slackTeamId !== workspaceId) {
      throw new ManagementError('invalid_request', 'The private DM destination is unavailable.');
    }
    return async () => {
      try {
        return await threads.open({ workspaceId, slackUserId: user.slackUserId });
      } catch (error) {
        throw scheduleDmRefusal('schedule DM did not open', error);
      }
    };
  }

  /**
   * A new DM schedule made over MCP posts in a thread of its own in the
   * caller's DM, which its Agent starts. A retry of the same save finds the
   * routine it made and keeps that thread. Its timing, text and connections
   * are checked first, so a request the save would refuse posts nothing.
   */
  private async startInitiatorScheduleThread(
    actor: LiveManagementActor,
    mutationId: string,
    operation: Extract<ManagementOperation, { kind: 'save_routine' }>,
    conversationId: string,
  ): Promise<{ threadTs: string; posted: boolean }> {
    const prior = await this.stores.routines!.getRoutine(deterministicRoutineId(mutationId, operation.itemId));
    if (prior?.destination.kind === 'direct_thread' && prior.destination.conversationId === conversationId) {
      return { threadTs: prior.destination.threadTs, posted: false };
    }
    const command = this.scheduleCommand(actor, mutationId, operation, conversationId);
    if (command.kind === 'save') {
      await checkScheduleCreation(command, { config: this.stores.config as ConfigStore, now: this.now });
    }
    const agent = await this.stores.config.getAgent(operation.agentId);
    try {
      return {
        threadTs: await this.stores.directScheduleThreads!.start({
          workspaceId: operation.workspaceId,
          conversationId,
          agent,
          text: scheduleThreadOpening(operation.name),
        }),
        posted: true,
      };
    } catch (error) {
      throw scheduleDmRefusal('schedule thread did not start', error);
    }
  }

  /** Replies in a DM schedule's thread go to its Agent, as in a thread the person started with it. */
  private async giveScheduleThread(routine: RoutineDefinition, agentId: string): Promise<void> {
    const config = this.stores.config;
    if (routine.destination.kind !== 'direct_thread' || !config.getAgentThreadRoute || !config.putAgentThreadRoute) return;
    const { conversationId, threadTs } = routine.destination;
    try {
      if (await config.getAgentThreadRoute(routine.workspaceId, conversationId, threadTs)) return;
      const agent = await config.getAgent(agentId);
      await config.putAgentThreadRoute({
        workspaceId: routine.workspaceId,
        channelId: conversationId,
        threadTs,
        agentId,
        agentGeneration: agent.configurationGeneration ?? agent.revision,
        ownerIncarnation: 1,
      }, 0);
    } catch (error) {
      // The schedule is saved; a reply in its thread then reaches Chickpea.
      console.warn('[chickpea:management] schedule thread route not saved', JSON.stringify({
        errorName: error instanceof Error ? error.name : 'unknown',
      }));
    }
  }

  /**
   * The first message this save posted goes in its thread's record as the
   * Agent's own, as the Agent's replies do, so a reply turn there reads it
   * as the Agent's. Slack's events never record a thread's first message,
   * so only this write puts it there. `posted` is the message this call
   * posted: a save that kept another thread records nothing.
   */
  private async recordScheduleThreadOpening(
    routine: RoutineDefinition,
    operation: Extract<ManagementOperation, { kind: 'save_routine' }>,
    posted: { conversationId: string; threadTs: string },
  ): Promise<void> {
    const config = this.stores.config;
    const { destination } = routine;
    if (destination.kind !== 'direct_thread' || destination.conversationId !== posted.conversationId ||
        destination.threadTs !== posted.threadTs || !config.putSlackPublicContext) return;
    const { conversationId, threadTs } = posted;
    try {
      const installation = await config.getWorkspaceInstallation(routine.workspaceId);
      if (!installation) return;
      await recordDeliveredSlackAgentMessage(
        { putSlackPublicContext: config.putSlackPublicContext.bind(config) },
        { workspaceId: routine.workspaceId, channelId: conversationId, threadTs },
        { runtimeContract: installation.runtimeContract, agentId: operation.agentId },
        { messageTs: threadTs, text: scheduleThreadOpening(operation.name) },
      );
    } catch (error) {
      // The message stays: the schedule is saved and runs in its thread, and
      // a reply turn there then reads the message from Slack.
      console.warn('[chickpea:management] schedule thread opening not recorded', JSON.stringify({
        errorName: error instanceof Error ? error.name : 'unknown',
      }));
    }
  }

  /** The first message goes when its save did not make the schedule. */
  private async withdrawScheduleThread(
    mutationId: string,
    operation: Extract<ManagementOperation, { kind: 'save_routine' }>,
    conversationId: string,
    threadTs: string,
  ): Promise<void> {
    try {
      if (await this.stores.routines!.getRoutine(deterministicRoutineId(mutationId, operation.itemId))) return;
      await this.stores.directScheduleThreads!.withdraw({ workspaceId: operation.workspaceId, conversationId, threadTs });
    } catch (error) {
      console.warn('[chickpea:management] schedule thread not withdrawn', JSON.stringify({
        errorName: error instanceof Error ? error.name : 'unknown',
        reasonCode: scheduleDmFailure(error).reasonCode,
      }));
    }
  }

  /**
   * A DM routine belongs to the person whose DM it is: they see it in that DM,
   * or signed in over MCP. Nobody else does, an Owner included.
   */
  private directRoutineIsVisible(
    actor: LiveManagementActor,
    routine: RoutineDefinition,
    reference: AgentScheduleReference | undefined,
  ): boolean {
    if (!reference || routine.destination.kind !== 'direct_thread' ||
        reference.destinationKind !== 'direct_thread' ||
        routine.destination.ownerMembershipId !== actor.membershipId ||
        reference.createdByMembershipId !== actor.membershipId) {
      return false;
    }
    if (actor.origin.kind === 'mcp') return true;
    if (isWebOrigin(actor)) return !isUserAgentScoped(actor) || reference.agentId === actor.actingAgentId;
    const origin = slackDirectOrigin(actor);
    return Boolean(
      origin &&
      routine.workspaceId === origin.workspaceId &&
      routine.destination.conversationId === origin.channelId &&
      (!isUserAgentScoped(actor) || reference.agentId === actor.actingAgentId)
    );
  }

  private async resultFor(
    operationId: string,
    idempotencyKey: string,
    outcomes: ManagementItemOutcome[],
    knownEffectiveRevision?: string,
  ): Promise<ManagementApplyResult> {
    const effectiveRevision = knownEffectiveRevision ?? await this.effectiveRevision();
    const hasConfirmation = outcomes.some(({ disposition }) => disposition === 'confirmation_required');
    const unapplied = ({ disposition }: ManagementItemOutcome) =>
      disposition === 'failed' || disposition === 'skipped';
    const hasFailure = outcomes.some((outcome) =>
      unapplied(outcome) || outcome.disposition === 'chickpea_handoff');
    return {
      operationId,
      idempotencyKey,
      status: outcomes.every(unapplied)
        ? 'failed'
        : hasFailure ? 'partial' : hasConfirmation ? 'confirmation_required' : 'completed',
      outcomes,
      effectiveRevision,
      activation: 'next_turn',
    };
  }

  private async effectiveRevision(): Promise<string> {
    const [agents, channels, grants] = await Promise.all([
      this.stores.config.listUserAgents(),
      this.stores.config.listChannels(),
      this.stores.config.listAgentChannelGrants(),
    ]);
    return effectiveConfigurationRevision([
      ...agents.map(({ id, revision }) => ({ kind: 'agent' as const, id, revision })),
      ...channels.map(({ workspaceId, channelId, revision }) => ({
        kind: 'channel' as const,
        id: channelKey(workspaceId, channelId),
        revision: revision ?? 1,
      })),
      ...grants.map(({ workspaceId, channelId, agentId, revision }) => ({
        kind: 'channel_grant' as const,
        id: grantKey(workspaceId, channelId, agentId),
        revision,
      })),
    ]);
  }

  private async policyFacts(
    actor: LiveManagementActor,
    operation: ManagementOperation,
    options: {
      allowIdempotentRoutineSaveReplay?: boolean;
      admittedScheduleAction?: boolean;
      approvalBasis?: 'explicit_requester_command';
      trustedReversibleOperation?: boolean;
      trustedSlackOriginGrant?: boolean;
      agentCreatedInProposal?: boolean;
      operationCount?: number;
    } = {},
  ) {
    if (operation.kind === 'update_member') {
      const current = await this.stores.identity.getMembership(operation.membershipId);
      // Authority first, so only an Owner learns who the last Owner is.
      if (actor.role === 'owner') await this.assertKeepsAnActiveOwner(operation, current);
      return {
        actor,
        operation,
        adminRequired: true,
        ...(current ? { currentMemberRole: current.role } : {}),
      };
    }
    if (operation.kind === 'update_agent_memory') {
      const agent = await this.requireEditableAgent(actor, operation.agentId);
      const memory = await this.requireAgentMemory(operation.agentId);
      if (memory.revision !== operation.expectedRevision) {
        throw new ManagementError('revision_conflict', 'The Agent memory changed.');
      }
      return { actor, operation, currentAgent: agent, agentEditable: true };
    }
    if (isRoutineOperation(operation)) {
      const replay = { allowIdempotentSaveReplay: operation.kind === 'save_routine' && !!options.allowIdempotentRoutineSaveReplay };
      // Slack checked availability before reservation. Execution checks again, including on an alarm retry.
      if (options.admittedScheduleAction) await this.authorizeRoutineMutation(actor, operation, replay);
      else await this.requireRoutineMutation(actor, operation, replay);
      return { actor, operation, agentEditable: true };
    }
    if (operation.kind === 'set_workspace_model') {
      return { actor, operation, adminRequired: true };
    }
    if (operation.kind === 'set_agent_image_model') {
      const currentAgent = await this.requireEditableAgent(actor, operation.agentId);
      return { actor, operation, currentAgent, agentEditable: true };
    }
    if (operation.kind === 'remove_provider_credential') {
      if (actor.role === 'member') return { actor, operation, adminRequired: true };
      const source = await this.stores.providerCredentialSource?.(operation.providerId) ?? 'missing';
      if (source === 'env') {
        throw new ManagementError(
          'invalid_request',
          'Deployment-provided credentials are read-only.',
          undefined,
          adminSettingsLinks(await this.optionalSetupBaseUrl(), 'providers'),
        );
      }
      if (source !== 'stored') {
        throw new ManagementError(
          'invalid_request',
          'No stored provider credential is available to remove.',
          undefined,
          adminSettingsLinks(await this.optionalSetupBaseUrl(), 'providers'),
        );
      }
      return { actor, operation, adminRequired: true };
    }
    if (operation.kind === 'request_setup') {
      if (operation.target.kind === 'provider_credential' && actor.role === 'member') {
        return { actor, operation, adminRequired: true };
      }
      if (operation.target.kind !== 'provider_credential') {
        if (!operation.target.agentId) {
          throw new ManagementError('invalid_request', 'The setup Agent could not be resolved.');
        }
        await this.requireEditableAgent(actor, operation.target.agentId);
      }
      const setup = await this.resolveSetupTarget(actor, operation.target);
      return {
        actor,
        operation,
        ...(setup.target.replacement
          ? { credentialReplacement: replacementKind(setup) }
          : {}),
        ...(operation.target.kind === 'provider_credential'
          ? { adminRequired: true }
          : { agentEditable: true }),
      };
    }
    if (operation.kind === 'update_agent') {
      await this.requireEditableAgent(actor, operation.agentId);
      const { agent: currentAgent, patch } = await this.agentEdit(actor, operation.agentId, operation.patch);
      const agentReferences = 'enabled' in operation.patch
        ? await this.stores.config.getAgentReferences(operation.agentId)
        : undefined;
      const reversibleSkillChange = reversibleLocalSkillChange(currentAgent, operation.patch);
      const requesterAuthorized = options.operationCount === 1 && reversibleSkillChange &&
        await this.requesterAuthorizedSkillChange(actor, reversibleSkillChange, currentAgent);
      return {
        actor,
        operation,
        currentAgent,
        ...(agentReferences ? { agentReferences } : {}),
        // A reviewed grant leaves the patch as it is, and adds its tools through the review.
        capabilityScopeExpanded: capabilityScopeExpanded(currentAgent, patch) || Boolean(operation.reviewedTools?.addTools?.length),
        connectionRemoved: connectionRemoved(currentAgent, patch),
        requesterTypedNewKeyedConnections: newKeyedConnectionsTypedByRequester(actor, currentAgent, patch),
        addsUntypedInstructionLink: patch.instructions !== undefined &&
          addsUntypedInstructionLink(actor, currentAgent.instructions, patch.instructions),
        agentEditable: true,
        ...(options.approvalBasis || requesterAuthorized
          ? { approvalBasis: 'explicit_requester_command' as const }
          : {}),
        ...(options.trustedReversibleOperation || reversibleSkillChange
          ? { reversibleLocalChange: true }
          : {}),
      };
    }
    if (operation.kind === 'admin_change') {
      await this.administration(actor, operation);
      return { actor, operation };
    }
    if (operation.kind === 'disconnect_connection') {
      await this.agentConnectionTarget(actor, operation);
      return { actor, operation, agentEditable: true };
    }
    if (operation.kind === 'remove_website_login') {
      await this.agentWebsiteLoginTarget(actor, operation);
      return { actor, operation, agentEditable: true };
    }
    if (operation.kind === 'delete_agent' || operation.kind === 'archive_agent' ||
        operation.kind === 'restore_agent') {
      return {
        actor,
        operation,
        currentAgent: await this.requireEditableAgent(actor, operation.agentId),
        agentReferences: await this.stores.config.getAgentReferences(operation.agentId),
        agentEditable: true,
      };
    }
    if (operation.kind === 'put_channel') {
      const currentChannelLifecycle = (await this.stores.config.getChannel(
        operation.channel.workspaceId,
        operation.channel.channelId,
      ))?.lifecycle;
      return {
        actor,
        operation,
        ...(channelChangeNeedsAdmin(operation.channel.lifecycle, currentChannelLifecycle)
          ? { adminRequired: true }
          : {}),
        ...(currentChannelLifecycle ? { currentChannelLifecycle } : {}),
      };
    }
    if (operation.kind === 'grant_agent_channel' || operation.kind === 'revoke_agent_channel') {
      if (!options.agentCreatedInProposal) {
        await this.requireEditableAgent(actor, operation.agentId!);
      }
      return {
        actor,
        operation,
        agentEditable: true,
        ...(operation.kind === 'grant_agent_channel' && options.trustedSlackOriginGrant
          ? { trustedSlackOriginGrant: true }
          : {}),
      };
    }
    if (operation.kind === 'create_agent') {
      return { actor, operation, addsUntypedInstructionLink: addsUntypedInstructionLink(actor, '', operation.agent.instructions) };
    }
    return { actor, operation };
  }


  private async executeMemoryMutation(
    operation: Extract<ManagementOperation, { kind: 'update_agent_memory' }>,
    inverse: ManagementOperation | undefined,
  ): Promise<ImmediateMutation> {
    try {
      await this.requireAgentMemory(operation.agentId);
      const memory = await this.stores.memory!.putAgentMemory({
        agentId: operation.agentId,
        expectedRevision: operation.expectedRevision,
        body: operation.body,
      });
      return memoryMutation(memory, inverse);
    } catch (error) {
      if (error instanceof ManagementError) throw error;
      if (error instanceof MemoryStateError && error.code !== 'memory_version_conflict') {
        throw new ManagementError('invalid_request', error.message);
      }
      throw new ManagementError('revision_conflict', 'The Agent memory changed.');
    }
  }

  private async executeRoutineMutation(
    actor: LiveManagementActor,
    mutationId: string,
    operation: Extract<ManagementOperation, {
      kind: 'save_routine' | 'control_routine' | 'run_routine';
    }>,
  ): Promise<ImmediateMutation> {
    // A durable action retry can arrive after the save committed but before
    // authority compensation settled. The store's save idempotency record is
    // the proof that permits replay past the caller's now-stale version; an
    // unrelated stale edit still fails inside RoutineStore.save.
    const destination = await this.requireRoutineMutation(actor, operation, {
      allowIdempotentSaveReplay: operation.kind === 'save_routine',
    });
    const channelId = typeof destination === 'string' ? destination : await destination();
    const initiatorDm = operation.kind === 'save_routine' && operation.destination?.kind === 'initiator_dm'
      ? operation
      : undefined;
    let thread: { threadTs: string; posted: boolean } | undefined;
    try {
      if (initiatorDm) thread = await this.startInitiatorScheduleThread(actor, mutationId, initiatorDm, channelId);
      const command = this.scheduleCommand(actor, mutationId, operation, channelId, thread?.threadTs);
      const result = await executeSlackScheduleCommand(command, {
        routines: this.stores.routines!,
        config: this.stores.config as ConfigStore,
        identity: this.stores.identity as IdentityStore,
        env: this.stores.env,
        ...(this.stores.settings ? { settings: this.stores.settings } : {}),
        schedulingAvailable: () => this.isRoutineSchedulingAvailable(),
        now: this.now,
      });
      if (initiatorDm && result.effect === 'saved') {
        await this.giveScheduleThread(result.routine, initiatorDm.agentId);
        if (thread?.posted) {
          await this.recordScheduleThreadOpening(result.routine, initiatorDm, { conversationId: channelId, threadTs: thread.threadTs });
        }
      }
      if (operation.kind === 'save_routine' && result.effect === 'saved' && result.created) {
        this.stores.productTelemetry?.capture({
          event: 'schedule_created',
          workspaceId: result.routine.workspaceId,
          agentId: operation.agentId,
          cadenceKind: result.routine.triggerKind === 'schedule' ? 'recurring' : 'one_time',
          destinationKind: result.routine.destination.kind,
        });
      }
      return routineMutation(result.routine);
    } catch (error) {
      if (initiatorDm && thread?.posted) {
        await this.withdrawScheduleThread(mutationId, initiatorDm, channelId, thread.threadTs);
      }
      if (error instanceof ManagementError) throw error;
      if (error instanceof SlackScheduleCommandError) {
        if (error.code === 'schedule_command_failed' || error.code === 'schedule_safety_pending') {
          throw error;
        }
        throw new ManagementError(
          error.code,
          error.message,
          error.safeRoutine
            ? [{
                kind: 'routine',
                id: error.safeRoutine.id,
                revision: error.safeRoutine.version,
              }]
            : undefined,
        );
      }
      if (error instanceof RoutineStateError) {
        throw new ManagementError(
          error.code === 'routine_version_conflict' ? 'revision_conflict' : 'invalid_request',
          error.message,
        );
      }
      console.warn('[chickpea:management] routine mutation failed', JSON.stringify({
        errorName: error instanceof Error ? error.name : 'unknown',
      }));
      throw new ManagementError('invalid_request', 'The routine mutation could not be applied.');
    }
  }

  private scheduleCommand(
    actor: LiveManagementActor,
    mutationId: string,
    operation: Extract<ManagementOperation, {
      kind: 'save_routine' | 'control_routine' | 'run_routine';
    }>,
    channelId: string,
    /** The thread an `initiator_dm` save posts in, started in the caller's DM. */
    initiatorThreadTs?: string,
  ): SlackScheduleCommand {
    if (operation.kind === 'control_routine') {
      return {
        kind: 'control',
        actionKey: mutationId,
        itemId: operation.itemId,
        actorUserId: actor.userId,
        routineId: operation.routineId,
        expectedVersion: operation.expectedVersion,
        action: operation.action,
      };
    }
    if (operation.kind === 'run_routine') {
      return {
        kind: 'run',
        actorMembershipId: actor.membershipId,
        actionKey: mutationId,
        itemId: operation.itemId,
        actorUserId: actor.userId,
        routineId: operation.routineId,
      };
    }
    const directOrigin = slackDirectOrigin(actor);
    return {
      kind: 'save',
      actionKey: mutationId,
      itemId: operation.itemId,
      actorUserId: actor.userId,
      actorMembershipId: actor.membershipId,
      workspaceId: operation.workspaceId,
      channelId,
      agentId: operation.agentId,
      saveSurface: actor.origin.kind,
      // Only the person's typed request is kept: text with a requestTextSource is the host's.
      ...(actor.origin.kind === 'slack' && actor.origin.requestText &&
          actor.origin.requestTextSource === undefined &&
          actor.origin.eventId && actor.origin.messageTs
        ? { sourceRequest: {
            requestText: actor.origin.requestText,
            // A web turn's event names its conversation, and no schedule stores a web id: it keeps the event's digest.
            eventId: isWebOrigin(actor)
              ? `${WEB_CHAT_REQUEST_EVENT_PREFIX}${createHash('sha256').update(actor.origin.eventId).digest('hex').slice(0, 32)}`
              : actor.origin.conversationKind === 'channel' && actor.origin.channelId === channelId &&
                  !isUiResponseEventId(actor.origin.eventId)
                ? `${CHANNEL_REQUEST_EVENT_PREFIX}${createHash('sha256').update(actor.origin.eventId).digest('hex').slice(0, 32)}`
                : actor.origin.eventId,
            messageTs: actor.origin.messageTs,
            threadTs: actor.origin.threadTs,
          } }
        : {}),
      ...(operation.destination?.kind === 'current_channel_thread' && actor.origin.kind === 'slack'
        ? { channelThreadTs: actor.origin.threadTs }
        : {}),
      ...(operation.destination?.kind === 'current_dm_thread' && directOrigin
        ? {
            directDestination: {
              conversationId: channelId,
              threadTs: directOrigin.threadTs,
              ownerMembershipId: actor.membershipId,
            },
          }
        : operation.destination?.kind === 'initiator_dm' && initiatorThreadTs
          ? {
              directDestination: {
                conversationId: channelId,
                threadTs: initiatorThreadTs,
                ownerMembershipId: actor.membershipId,
              },
            }
          : {}),
      ...(operation.routineId ? { routineId: operation.routineId } : {}),
      ...(operation.expectedVersion !== undefined
        ? { expectedVersion: operation.expectedVersion }
        : {}),
      name: operation.name,
      description: operation.description,
      taskText: operation.taskText,
      ...(operation.requiredConnectionAccountIds !== undefined
          ? { requiredConnectionAccountIds: operation.requiredConnectionAccountIds }
          : {}),
      schedule: operation.schedule,
      timezone: operation.timezone,
      outputPolicy: operation.outputPolicy,
    };
  }

  private async executeProgressiveItem(
    actor: LiveManagementActor,
    requestId: string,
    operation: ManagementOperation,
    progress: ManagementRequestProgress,
    readiness: RequestModelReadiness,
  ): Promise<ImmediateMutation> {
    const resumed = progress.prepared?.itemId === operation.itemId ? progress.prepared : undefined;
    const prepared = resumed ?? await this.prepareItem(actor, operation, undefined, readiness);
    if (!progress.prepared) {
      await this.stores.management.saveRequestProgress(
        requestId,
        withoutSetupCapabilitiesFromProgress({ ...progress, prepared }),
        this.now(),
      );
    }
    const reconciled = await this.reconcilePrepared(actor, prepared, requestId);
    if (reconciled) return reconciled;
    // Disabling an Agent with Channel grants is confirmed through a change set,
    // so a direct disable keeps the immediate executor and its undo.
    if (canExecuteImmediately(operation) || operation.kind === 'update_agent') {
      return this.executeImmediate(actor, requestId, operation, prepared);
    }
    // A door without this operation's confirmation runs the confirmed
    // executor directly; a resumed call may have applied it already.
    const changed = resumed
      ? await this.reconcileChangeSetConfirmedOperation(actor, operation)
      : undefined;
    if (changed) return mutationForChanged(changed);
    return this.executeConfirmed(actor, operation, requestId, prepared, 'direct');
  }

  private requestModelReadiness(): RequestModelReadiness {
    // Production adapters supply the workspace's model readiness rule.
    // Alternate runtimes may own their provider bindings.
    const resolve = this.stores.modelReadiness;
    let resolved: Promise<ModelReadiness> | undefined;
    return async () => resolve ? (resolved ??= resolve()) : undefined;
  }

  private async assertModelReady(
    readiness: RequestModelReadiness,
    model: string,
    change: 'create' | 'update',
  ): Promise<void> {
    const answer = await (await readiness())?.(model);
    if (!answer) return;
    const reason = answer.unavailable === 'model_unsupported'
      ? answer.message
      : answer.unavailable === 'funding_not_offered'
        ? "it is not available on Chickpea's models."
        : `provider ${model.split('/')[0]} is not configured.`;
    const guidance = answer.unavailable === 'credential_missing'
      ? 'explain the required provider setup'
      : 'say it is not available and ask them to choose another model';
    const [refusal, unselected] = change === 'create'
      ? [`Cannot create an Agent pinned to ${model}`, 'omit the model field to inherit the workspace default']
      : [`Cannot change the Agent's model to ${model}`, 'leave the model unchanged'];
    throw new ManagementError(
      'model_provider_unavailable',
      `${refusal}: ${reason} If the requester did not select a model, ${unselected}. ` +
        `If they explicitly selected this model, ${guidance}; do not substitute another model.`,
    );
  }

  private async assertModelEffortChoice(model: string | undefined, effort: ModelEffort): Promise<void> {
    const rejection = await this.stores.modelEffortChoice?.(model, effort);
    if (!rejection) return;
    throw new ManagementError(
      rejection.code,
      `${rejection.message} Omit modelEffort unless the requester chose a level this model supports; do not substitute another level.`,
    );
  }

  private async prepareItem(
    actor: LiveManagementActor,
    operation: ManagementOperation,
    creationNonce?: string,
    readiness = this.requestModelReadiness(),
  ): Promise<ManagementPreparedItem> {
    switch (operation.kind) {
      case 'create_agent': {
        if (operation.agent.model) await this.assertModelReady(readiness, operation.agent.model, 'create');
        if (operation.agent.modelEffort) {
          await this.assertModelEffortChoice(operation.agent.model, operation.agent.modelEffort);
        }
        const nonce = creationNonce ?? randomUUID();
        const intendedAfter = {
          ...materializeManagedAgent(
            actor,
            operation.agent,
            operation.defaultAvatar
              ? defaultAgentAvatarSeedFor(operation.defaultAvatar, nonce)
              : nextDefaultAgentAvatarSeed(await this.generatedAvatarSeeds(), nonce),
          ),
          revision: 1,
          credentialIncarnation: newAgentCredentialIncarnation(),
        } satisfies CustomAgentConfig;
        return {
          itemId: operation.itemId,
          operation,
          intendedAfter,
          inverse: {
            itemId: `undo_${operation.itemId}`,
            kind: 'delete_agent',
            agentId: operation.agent.id,
            expectedRevision: 1,
          },
        };
      }
      case 'update_agent': {
        const { agent: before, patch: connectionPatch } = await this.agentEdit(
          actor,
          operation.agentId,
          operation.patch,
        );
        requireExpectedRevision(operation.expectedRevision, before.revision);
        // Also guards proposals stored before submission-time validation existed.
        assertValidRepositoryGrants(operation.patch.repositories);
        if (operation.patch.model && operation.patch.model !== before.model) {
          await this.assertModelReady(readiness, operation.patch.model, 'update');
        }
        if (operation.patch.modelEffort) {
          const model = operation.patch.model === undefined ? before.model : operation.patch.model ?? undefined;
          await this.assertModelEffortChoice(before.kind === 'system' ? undefined : model, operation.patch.modelEffort);
        }
        const patch = projectManagementAgentPatch(before, connectionPatch, operation.credentialFence ?? 'destination');
        return {
          itemId: operation.itemId,
          operation,
          agentCredentialIncarnation: requireAgentCredentialIncarnation(before),
          before,
          intendedAfter: applyAgentPatch(before, patch),
          inverse: {
            itemId: `undo_${operation.itemId}`,
            kind: 'update_agent',
            agentId: before.id,
            expectedRevision: before.revision + 1,
            patch: agentPatchInverse(before, connectionPatch),
          },
        };
      }
      case 'delete_agent':
      case 'archive_agent':
      case 'restore_agent': {
        const before = await this.stores.config.getAgent(operation.agentId);
        requireExpectedRevision(operation.expectedRevision, before.revision);
        return {
          itemId: operation.itemId,
          operation,
          agentCredentialIncarnation: requireAgentCredentialIncarnation(before),
          before,
        };
      }
      case 'put_channel': {
        const before = await this.stores.config.getChannel(
          operation.channel.workspaceId,
          operation.channel.channelId,
        );
        requireExpectedRevision(operation.expectedRevision, before?.revision ?? 0);
        const intendedAfter = {
          ...operation.channel,
          revision: (before?.revision ?? 0) + 1,
        };
        return {
          itemId: operation.itemId,
          operation,
          ...(before ? { before } : {}),
          intendedAfter,
          ...(before ? {
            inverse: {
              itemId: `undo_${operation.itemId}`,
              kind: 'put_channel',
              channel: before,
              expectedRevision: intendedAfter.revision,
            } satisfies ManagementOperation,
          } : {}),
        };
      }
      case 'grant_agent_channel': {
        const [beforeChannel, grants, agent] = await Promise.all([
          this.stores.config.getChannel(operation.workspaceId, operation.channelId),
          this.stores.config.listAgentChannelGrants(operation.workspaceId, operation.channelId),
          operation.agentId ? optionalAgent(this.stores.config, operation.agentId) : undefined,
        ]);
        // The production Slack publisher resolves the live Channel, verifies
        // requester membership, and imports reach-only Channel inventory as
        // part of the confirmed grant. Store-only adapters cannot establish
        // those facts, so they must continue to require a persisted Channel.
        if (!beforeChannel && !this.stores.publishAgentChannel) {
          throw new ManagementError('revision_conflict', 'The Channel does not exist.');
        }
        // Refused before a proposal or any Slack work; the Slack publisher refuses again at the add.
        if (agent && !agent.enabled) throw agentOffError(agent);
        const current = grants.find((grant) => grant.agentId === operation.agentId);
        requireExpectedRevision(operation.expectedRevision, current?.revision ?? 0);
        const intendedAfter = {
          workspaceId: operation.workspaceId,
          channelId: operation.channelId,
          agentId: operation.agentId!,
          revision: (current?.revision ?? 0) + 1,
          status: 'active' as const,
        };
        return {
          itemId: operation.itemId,
          operation,
          ...(agent
            ? { agentCredentialIncarnation: requireAgentCredentialIncarnation(agent) }
            : {}),
          ...(current ? { before: current } : {}),
          intendedAfter,
          inverse: {
            itemId: `undo_${operation.itemId}`,
            kind: current ? 'grant_agent_channel' : 'revoke_agent_channel',
            workspaceId: operation.workspaceId,
            channelId: operation.channelId,
            agentId: operation.agentId!,
            expectedRevision: intendedAfter.revision,
          } satisfies ManagementOperation,
        };
      }
      case 'revoke_agent_channel': {
        const [grants, agent] = await Promise.all([
          this.stores.config.listAgentChannelGrants(operation.workspaceId, operation.channelId),
          this.stores.config.getAgent(operation.agentId),
        ]);
        const current = grants.find((grant) => grant.agentId === operation.agentId);
        if (!current) throw new ManagementError('revision_conflict', 'The Channel grant does not exist.');
        requireExpectedRevision(operation.expectedRevision, current.revision);
        return {
          itemId: operation.itemId,
          operation,
          agentCredentialIncarnation: requireAgentCredentialIncarnation(agent),
          before: current,
          intendedAfter: null,
          inverse: {
            itemId: `undo_${operation.itemId}`,
            kind: 'grant_agent_channel',
            workspaceId: operation.workspaceId,
            channelId: operation.channelId,
            agentId: operation.agentId,
            expectedRevision: 0,
          },
        };
      }
      case 'set_workspace_model': {
        const { current } = await this.workspaceModel(operation.role);
        requireExpectedRevision(operation.expectedRevision, current.revision);
        const refusal = await this.requireModelSources().workspaceModelRefusal({
          role: operation.role,
          model: operation.model,
          effort: operation.modelEffort,
        });
        if (refusal) {
          throw new ManagementError(
            refusal.code,
            refusal.code === 'invalid_request'
              ? refusal.message
              : `${refusal.message} Omit modelEffort unless the requester chose a level this model supports; do not substitute another level.`,
          );
        }
        // A chat default that was never chosen has nothing to go back to.
        const reversible = operation.role !== 'chat' || current.model !== null;
        return {
          itemId: operation.itemId,
          operation,
          before: workspaceModelPreview(operation.role, current),
          intendedAfter: workspaceModelPreview(operation.role, {
            model: operation.model,
            effort: operation.model ? operation.modelEffort ?? null : null,
          }),
          ...(reversible
            ? {
                inverse: {
                  itemId: `undo_${operation.itemId}`,
                  kind: 'set_workspace_model',
                  role: operation.role,
                  model: current.model,
                  ...(current.effort ? { modelEffort: current.effort } : {}),
                  expectedRevision: current.revision + 1,
                } satisfies ManagementOperation,
              }
            : {}),
        };
      }
      case 'set_agent_image_model': {
        const [agent, imageRole] = await Promise.all([
          this.stores.config.getAgent(operation.agentId),
          this.stores.config.getAgentModelRole(operation.agentId, 'image'),
        ]);
        requireExpectedRevision(operation.expectedRevision, agent.revision);
        if (operation.model) {
          // Chickpea can pin no model, exactly as it cannot pin a chat model.
          if (agent.kind === 'system') {
            throw new ManagementError('invalid_request', 'Chickpea follows the Workspace image model.');
          }
          const refusal = await this.requireModelSources().agentImageModelRefusal(operation.model);
          if (refusal) throw new ManagementError('invalid_request', refusal);
        }
        return {
          itemId: operation.itemId,
          operation,
          agentCredentialIncarnation: requireAgentCredentialIncarnation(agent),
          before: { name: agent.name, imageModel: imageRole?.modelId ?? null },
          intendedAfter: { name: agent.name, imageModel: operation.model },
          inverse: {
            itemId: `undo_${operation.itemId}`,
            kind: 'set_agent_image_model',
            agentId: agent.id,
            expectedRevision: agent.revision + 1,
            model: imageRole?.modelId ?? null,
          },
        };
      }
      case 'update_agent_memory': {
        const [before, agent] = await Promise.all([
          this.requireAgentMemory(operation.agentId),
          this.stores.config.getAgent(operation.agentId),
        ]);
        requireExpectedRevision(operation.expectedRevision, before.revision);
        const intendedAfter = {
          agentId: operation.agentId,
          body: operation.body,
          revision: before.revision + 1,
        };
        return {
          itemId: operation.itemId,
          operation,
          agentCredentialIncarnation: requireAgentCredentialIncarnation(agent),
          before,
          intendedAfter,
          inverse: {
            itemId: `undo_${operation.itemId}`,
            kind: 'update_agent_memory',
            agentId: operation.agentId,
            expectedRevision: intendedAfter.revision,
            body: before.body,
          },
        };
      }
      case 'save_routine': {
        const before = operation.routineId
          ? await this.stores.routines?.getRoutine(operation.routineId)
          : undefined;
        const afterChannelId = operation.channelId ?? before?.channelId;
        const [agent, beforeChannel, afterChannel] = await Promise.all([
          optionalAgent(this.stores.config, operation.agentId),
          before?.destination.kind === 'channel'
            ? this.channelLabel(before.workspaceId, before.destination.channelId)
            : undefined,
          afterChannelId ? this.channelLabel(operation.workspaceId, afterChannelId) : undefined,
        ]);
        if (!operation.routineId && operation.channelId && actor.origin.kind === 'slack' &&
            (actor.origin.conversationKind === 'im' || actor.origin.channelId.startsWith('D')) &&
            !afterChannel?.replace(/^#/, '').trim()) {
          throw new ManagementError('invalid_request', 'I couldn’t verify the Channel name. Ask for this schedule in the Channel.');
        }
        return {
          itemId: operation.itemId,
          operation,
          ...(agent
            ? { agentCredentialIncarnation: requireAgentCredentialIncarnation(agent) }
            : {}),
          ...(before ? { before: routinePreview(before, agent?.name, beforeChannel) } : {}),
          intendedAfter: routineOperationPreview(operation, agent?.name, before, afterChannel),
        };
      }
      case 'reassign_routine_agent': {
        const agent = await this.stores.config.getAgent(operation.agentId);
        return {
          itemId: operation.itemId,
          operation,
          agentCredentialIncarnation: requireAgentCredentialIncarnation(agent),
        };
      }
      case 'request_setup': {
        if (operation.target.kind === 'provider_credential') {
          return { itemId: operation.itemId, operation };
        }
        const setup = await this.resolveSetupTarget(actor, operation.target);
        if (setup.target.kind === 'provider_credential') {
          return { itemId: operation.itemId, operation };
        }
        if (!setup.target.agentId) {
          throw new ManagementError('invalid_state', 'The setup Agent identity is unavailable.');
        }
        const agent = await this.stores.config.getAgent(setup.target.agentId);
        return {
          itemId: operation.itemId,
          operation,
          agentCredentialIncarnation: requireAgentCredentialIncarnation(agent),
        };
      }
      default:
        return { itemId: operation.itemId, operation };
    }
  }

  private async preflightProposalItem(
    actor: LiveManagementActor,
    operation: ManagementOperation,
    proposalId: string,
    readiness: RequestModelReadiness,
  ): Promise<ManagementPreparedItem> {
    const prepared = await this.prepareItem(actor, operation, proposalId, readiness);
    if (operation.kind === 'delete_agent') {
      await this.assertAgentDeletable(await this.stores.config.getAgent(operation.agentId));
    }
    if ((operation.kind === 'put_channel' && operation.channel.lifecycle === 'active') ||
        operation.kind === 'grant_agent_channel' ||
        (operation.kind === 'revoke_agent_channel' && REVOKE_NEEDS_CHANNEL_MEMBERSHIP[actor.origin.kind])) {
      const workspaceId = operation.kind === 'put_channel'
        ? operation.channel.workspaceId
        : operation.workspaceId;
      const channelId = operation.kind === 'put_channel'
        ? operation.channel.channelId
        : operation.channelId;
      await this.stores.assertAgentChannelMembership?.({ actor, workspaceId, channelId });
    }
    return prepared;
  }

  /** The names and counts a preview states for an operation whose records mean nothing to a person. */
  private async changeStatement(
    actor: LiveManagementActor,
    operation: ManagementOperation,
  ): Promise<ManagementChangeStatement | undefined> {
    switch (operation.kind) {
      case 'archive_agent': {
        const [agent, references] = await Promise.all([
          this.stores.config.getAgent(operation.agentId),
          this.stores.config.getAgentReferences(operation.agentId),
        ]);
        return {
          kind: operation.kind,
          agent: agentLabel(agent),
          channelCount: references.channelGrants.length,
        };
      }
      case 'restore_agent':
      case 'delete_agent':
      case 'update_agent_memory':
        return {
          kind: operation.kind,
          agent: agentLabel(await this.stores.config.getAgent(operation.agentId)),
        };
      case 'admin_change':
        return (await this.administration(actor, operation)).statement;
      case 'disconnect_connection': {
        const { agent, account } = await this.agentConnectionTarget(actor, operation);
        return { kind: operation.kind, agent: agentLabel(agent), connection: account.label };
      }
      case 'remove_website_login': {
        const { agent, login } = await this.agentWebsiteLoginTarget(actor, operation);
        return { kind: operation.kind, agent: agentLabel(agent), ...(login ? { site: login.host } : {}) };
      }
      case 'update_member': {
        const membership = await this.stores.identity.getMembership(operation.membershipId);
        const member = membership
          ? (await this.stores.identity.getUser(membership.userId))?.displayName
          : undefined;
        return {
          kind: operation.kind,
          ...(member ? { member } : {}),
          ...(operation.role ? { role: operation.role } : {}),
          ...(operation.status ? { status: operation.status } : {}),
        };
      }
      case 'remove_provider_credential': {
        const impact = await resolveProviderRuntimeImpact(this.stores.config, operation.providerId);
        const answering = new Map([...impact.pinnedAgents, ...impact.inheritingAgents]
          .filter((agent) => agent.enabled && agent.lifecycle !== 'archived')
          .map((agent) => [agent.id, agent.name]));
        return {
          kind: operation.kind,
          provider: PROVIDER_DISPLAY_NAMES[operation.providerId],
          affectedAgents: [...answering.values()],
          workspaceDefaultAffected: impact.workspaceDefaultAffected,
          affectedWorkspaceRoles: impact.affectedWorkspaceRoles,
        };
      }
      case 'grant_agent_channel':
      case 'revoke_agent_channel': {
        const [agent, label] = await Promise.all([
          operation.agentId ? optionalAgent(this.stores.config, operation.agentId) : undefined,
          this.channelLabel(operation.workspaceId, operation.channelId),
        ]);
        return {
          kind: operation.kind,
          ...(agent ? { agent: agentLabel(agent) } : {}),
          ...(label ? { channel: label } : {}),
        };
      }
      case 'delete_routine':
      case 'run_routine':
      case 'control_routine':
      case 'reassign_routine_agent': {
        const name = (await this.stores.routines?.getRoutine(operation.routineId))?.name;
        const routine = name ? { routine: name } : {};
        if (operation.kind === 'control_routine') {
          return { kind: operation.kind, ...routine, action: operation.action };
        }
        if (operation.kind === 'reassign_routine_agent') {
          const agent = await optionalAgent(this.stores.config, operation.agentId);
          return { kind: operation.kind, ...routine, ...(agent ? { agent: agentLabel(agent) } : {}) };
        }
        return { kind: operation.kind, ...routine };
      }
      case 'request_setup': {
        const { target } = operation;
        return {
          kind: operation.kind,
          setup: (await this.resolveSetupTarget(actor, target)).target.targetLabel,
          ...(target.kind === 'mcp_connection' && target.addScopes ? { addScopes: [...target.addScopes] } : {}),
        };
      }
      case 'create_agent':
      case 'update_agent':
      case 'put_channel':
      case 'save_routine':
      case 'set_workspace_model':
      case 'set_agent_image_model':
      case 'take_over_routine':
        return undefined;
    }
  }

  /** A Channel's name as people see it: the stored Channel, else the label a grant cached. */
  private async channelLabel(workspaceId: string, channelId: string): Promise<string | undefined> {
    const [channel, grants] = await Promise.all([
      this.stores.config.getChannel(workspaceId, channelId),
      this.stores.config.listAgentChannelGrants(workspaceId, channelId),
    ]);
    return channel?.label ?? grants.find(({ channelLabel }) => channelLabel)?.channelLabel;
  }

  private async executeImmediate(
    actor: LiveManagementActor,
    mutationId: string,
    operation: ManagementOperation,
    prepared: ManagementPreparedItem,
  ): Promise<ImmediateMutation> {
    await this.assertPreparedAgentExists(prepared, false);
    switch (operation.kind) {
      case 'create_agent': {
        const intended = prepared.intendedAfter as CustomAgentConfig;
        const {
          revision: _revision,
          credentialIncarnation,
          ...createInput
        } = intended;
        if (!credentialIncarnation) {
          throw new Error('Prepared Agent creation is missing its credential incarnation');
        }
        const created = await this.stores.config.createAgent(
          createInput,
          { credentialIncarnation },
          // Only a coding agent or ChatGPT names a first ask; a Slack creation's DM is the ask.
          actor.origin.kind === 'slack' ? undefined : operation.firstAsk,
        );
        await this.captureAgentCreated(actor, created.id);
        const published = await this.publishCreatedAgent(actor, created, {
          requestId: mutationId,
          prepared,
        });
        return mutationForAgent(
          await this.publishGeneratedAvatarForSlackOrigin(actor, published.agent),
          prepared.inverse,
          await this.agentEditorUrl(published.agent.id),
          published,
        );
      }
      case 'update_agent': {
        const { agent, warning } = await this.writeAgentEdit(actor, operation, prepared.agentCredentialIncarnation);
        return {
          ...mutationForAgentEdit(agent, prepared.inverse as AgentEditInverse | undefined),
          ...(warning ? { warning } : {}),
        };
      }
      case 'put_channel': {
        if (actor.role === 'member') {
          // Decide the rule on the revision the write replaces, so an Admin's
          // turn-off landing after the policy read cannot be undone by a member.
          const current = await this.stores.config.getChannel(
            operation.channel.workspaceId,
            operation.channel.channelId,
          );
          requireExpectedRevision(operation.expectedRevision, current?.revision ?? 0);
          if (channelChangeNeedsAdmin(operation.channel.lifecycle, current?.lifecycle)) {
            // The Channel changed after the policy read it; read again, as any conflict.
            throw new ChannelRevisionConflictError(
              operation.channel.workspaceId,
              operation.channel.channelId,
              operation.expectedRevision,
              current?.revision ?? 0,
            );
          }
        }
        if (operation.channel.lifecycle === 'active') {
          await this.stores.assertAgentChannelMembership?.({
            actor,
            workspaceId: operation.channel.workspaceId,
            channelId: operation.channel.channelId,
          });
        }
        const channel = await this.stores.config.putChannel(
          operation.channel,
          operation.expectedRevision,
        );
        return mutationForChannel(channel, prepared.inverse);
      }
      case 'grant_agent_channel': {
        await this.stores.assertAgentChannelMembership?.({
          actor,
          workspaceId: operation.workspaceId,
          channelId: operation.channelId,
        });
        const current = (await this.stores.config.listAgentChannelGrants(
          operation.workspaceId,
          operation.channelId,
        )).find((grant) => grant.agentId === operation.agentId);
        const resumablePending = current?.status === 'pending' &&
          current.createdByMembershipId === actor.membershipId &&
          operation.expectedRevision === 0;
        if (!resumablePending) {
          requireExpectedRevision(operation.expectedRevision, current?.revision ?? 0);
        }
        if (this.stores.publishAgentChannel) {
          const published = await this.stores.publishAgentChannel({
            actor,
            workspaceId: operation.workspaceId,
            channelId: operation.channelId,
            agentId: operation.agentId!,
          });
          const mutation = mutationForGrant(
            published.grant,
            grantInverseAtRevision(prepared.inverse, published.grant.revision),
          );
          const waiting = published.grant.status !== 'active' && published.agent.slackPresence?.errorCode === AWAITING_OWN_APP;
          // Publishing reconciles the Agent's Slack presence and can advance its
          // revision; report it so the next change targets the current revision.
          return {
            ...mutation,
            ...(waiting ? { warning: joinsOnceInSlackMessage(
              published.agent,
              published.grant.channelLabel ? `#${published.grant.channelLabel}` : 'the Channel',
              published.grant.channelIsPrivate === true,
            ) } : {}),
            changed: [
              ...mutation.changed,
              { kind: 'agent', id: published.agent.id, revision: published.agent.revision },
            ],
          };
        }
        const channel = await this.stores.config.getChannel(operation.workspaceId, operation.channelId);
        if (!channel) throw new ManagementError('revision_conflict', 'The Channel does not exist.');
        const grant = await this.stores.config.putAgentChannelGrant({
          workspaceId: operation.workspaceId,
          channelId: operation.channelId,
          agentId: operation.agentId!,
          status: 'active',
          createdByMembershipId: actor.membershipId,
          ...(channel.label ? { channelLabel: channel.label } : {}),
        }, operation.expectedRevision);
        return mutationForGrant(grant, prepared.inverse);
      }
      case 'revoke_agent_channel': {
        const current = (await this.stores.config.listAgentChannelGrants(
          operation.workspaceId,
          operation.channelId,
        )).find((grant) => grant.agentId === operation.agentId);
        if (!current || current.revision !== operation.expectedRevision) {
          throw new ManagementError('revision_conflict', 'The Channel grant changed.');
        }
        if (REVOKE_NEEDS_CHANNEL_MEMBERSHIP[actor.origin.kind]) {
          await this.stores.assertAgentChannelMembership?.({
            actor,
            workspaceId: operation.workspaceId,
            channelId: operation.channelId,
          });
        }
        await this.stores.config.deleteAgentChannelGrant(
          operation.workspaceId,
          operation.channelId,
          operation.agentId,
        );
        return mutationForGrant(current, prepared.inverse, true);
      }
      case 'update_agent_memory':
        return this.executeMemoryMutation(operation, prepared.inverse);
      case 'set_workspace_model':
        return workspaceModelMutation(operation.role, await this.writeWorkspaceModel(actor, operation), prepared);
      case 'set_agent_image_model': {
        const agent = await this.stores.config.updateAgentWithModelRoles(
          operation.agentId,
          withAgentCredentialRequirement({}, prepared.agentCredentialIncarnation),
          [{ role: 'image', modelId: operation.model }],
          operation.expectedRevision,
        );
        return mutationForAgentEdit(agent, agentImageInverse(prepared), operation.model);
      }
      case 'save_routine':
      case 'control_routine':
      case 'run_routine':
        return this.executeRoutineMutation(actor, mutationId, operation);
      default:
        throw new ManagementError('invalid_request', 'This operation cannot apply immediately.');
    }
  }

  /** Writes a Workspace model as Admin Settings does and returns the role's new revision. */
  private async writeWorkspaceModel(
    actor: LiveManagementActor,
    operation: Extract<ManagementOperation, { kind: 'set_workspace_model' }>,
  ): Promise<number> {
    const { workspaceId } = await this.workspaceModel(operation.role);
    const effort = operation.model ? operation.modelEffort : undefined;
    try {
      const written = operation.role === 'chat'
        ? await this.stores.config.putWorkspaceModelDefault({
            workspaceId,
            ...(operation.model ? { modelId: operation.model } : {}),
            ...(effort ? { effort } : {}),
            provenance: 'admin_selected',
            lastChangedByMembershipId: actor.membershipId,
          }, operation.expectedRevision)
        : await this.stores.config.putWorkspaceModelRole({
            workspaceId,
            role: operation.role,
            ...(operation.model ? { modelId: operation.model } : {}),
            ...(effort ? { effort } : {}),
            lastChangedByMembershipId: actor.membershipId,
          }, operation.expectedRevision);
      return written.revision;
    } catch (error) {
      if (error instanceof WorkspaceModelDefaultRevisionConflictError ||
          error instanceof ModelRoleRevisionConflictError) {
        throw new ManagementError('revision_conflict', 'The target revision changed.');
      }
      throw error;
    }
  }

  private async reconcilePrepared(
    actor: LiveManagementActor,
    prepared: ManagementPreparedItem,
    requestId?: string,
  ): Promise<ImmediateMutation | undefined> {
    const operation = prepared.operation;
    if (!prepared.intendedAfter) return undefined;
    if (operation.kind === 'set_workspace_model') {
      const { current } = await this.workspaceModel(operation.role);
      const effort = operation.model ? operation.modelEffort ?? null : null;
      return current.revision > operation.expectedRevision &&
          current.model === operation.model && current.effort === effort
        ? workspaceModelMutation(operation.role, current.revision, prepared)
        : undefined;
    }
    if (operation.kind === 'set_agent_image_model') {
      const [agent, imageRole] = await Promise.all([
        optionalAgent(this.stores.config, operation.agentId),
        this.stores.config.getAgentModelRole(operation.agentId, 'image'),
      ]);
      return agent && agent.credentialIncarnation === prepared.agentCredentialIncarnation &&
          agent.revision > operation.expectedRevision && (imageRole?.modelId ?? null) === operation.model
        ? mutationForAgentEdit(agent, agentImageInverse(prepared), operation.model)
        : undefined;
    }
    if (operation.kind === 'update_agent') {
      const current = await this.appliedAgentEdit(actor, operation);
      const before = prepared.before as CustomAgentConfig | undefined;
      if (current && before?.credentialIncarnation !== undefined &&
          current.credentialIncarnation === before.credentialIncarnation &&
          current.revision >= operation.expectedRevision + 1) {
        return mutationForAgentEdit(current, prepared.inverse as AgentEditInverse | undefined);
      }
      return undefined;
    }
    if (operation.kind === 'create_agent') {
      const agentId = operation.agent.id;
      const current = await optionalAgent(this.stores.config, agentId);
      const intended = prepared.intendedAfter as CustomAgentConfig;
      if (current && agentCreationMatches(current, intended)) {
        const published = await this.publishCreatedAgent(actor, current, {
          ...(requestId ? { requestId } : {}),
          prepared,
        });
        return mutationForAgent(
          await this.publishGeneratedAvatarForSlackOrigin(actor, published.agent),
          prepared.inverse,
          await this.agentEditorUrl(published.agent.id),
          published,
        );
      }
      return undefined;
    }
    if (operation.kind === 'put_channel') {
      const current = await this.stores.config.getChannel(
        operation.channel.workspaceId,
        operation.channel.channelId,
      );
      if (current && canonicalJson(current) === canonicalJson(prepared.intendedAfter)) {
        return mutationForChannel(current, prepared.inverse);
      }
      return undefined;
    }
    if (operation.kind === 'update_agent_memory') {
      const current = await this.requireAgentMemory(operation.agentId);
      if (canonicalJson(current) === canonicalJson(prepared.intendedAfter)) {
        return memoryMutation(current, prepared.inverse);
      }
      return undefined;
    }
    if (operation.kind === 'grant_agent_channel') {
      const grant = (await this.stores.config.listAgentChannelGrants(
        operation.workspaceId,
        operation.channelId,
      )).find((candidate) => candidate.agentId === operation.agentId);
      const intended = prepared.intendedAfter as Pick<AgentChannelGrant, 'revision' | 'status'>;
      if (grant && grant.status === intended.status &&
          grant.revision >= intended.revision &&
          grant.createdByMembershipId === actor.membershipId) {
        return mutationForGrant(
          grant,
          grantInverseAtRevision(prepared.inverse, grant.revision),
        );
      }
    }
    if (operation.kind === 'revoke_agent_channel') {
      const grant = (await this.stores.config.listAgentChannelGrants(
        operation.workspaceId,
        operation.channelId,
      )).find((candidate) => candidate.agentId === operation.agentId);
      if (!grant) {
        return mutationForGrant(prepared.before as AgentChannelGrant, prepared.inverse, true);
      }
    }
    return undefined;
  }

  // Publish a generated avatar while the Agent is being created so the
  // revision bump lands before any proposal made later in the same turn.
  private async publishGeneratedAvatarForSlackOrigin(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
  ): Promise<CustomAgentConfig> {
    return actor.origin.kind === 'slack' ? this.publishGeneratedAvatar(actor.origin.workspaceId, agent) : agent;
  }

  async publishGeneratedAvatar(workspaceId: string, agent: CustomAgentConfig, retry = false): Promise<CustomAgentConfig> {
    const generatedAvatar = agent.slackPresence?.avatar;
    if (!this.stores.publishGeneratedAgentAvatar ||
        generatedAvatar?.kind !== 'generated' || (!retry && generatedAvatar.url)) {
      return agent;
    }
    try {
      const published = await this.stores.publishGeneratedAgentAvatar({
        workspaceId,
        agentId: agent.id,
        revision: generatedAvatar.revision,
        seed: generatedAvatar.seed ?? agent.id,
      });
      if (!published || (generatedAvatar.url === published.url && generatedAvatar.revision === published.revision)) return agent;
      return await this.stores.config.updateAgent(agent.id, {
        slackPresence: {
          ...agent.slackPresence!,
          avatar: { ...generatedAvatar, revision: published.revision, url: published.url },
        },
      }, agent.revision);
    } catch (error) {
      if (retry) throw error;
      console.warn('[chickpea] generated Agent avatar publication deferred');
      return agent;
    }
  }

  private async publishCreatedAgent(
    actor: LiveManagementActor,
    agent: CustomAgentConfig,
    options: {
      requestId?: string;
      prepared: ManagementPreparedItem;
    },
  ): Promise<CreatedAgentPublication> {
    const publishAgentPresence = this.stores.publishAgentPresence;
    if (!publishAgentPresence) return { agent };
    if (agent.slackPresence?.desiredState === 'active' &&
        agent.slackPresence.health === 'healthy' && agent.slackPresence.userGroupId) {
      return withHandleChange(options.prepared.operation, agent);
    }
    const publish = async (): Promise<CreatedAgentPublication> => {
      await this.refuseHandleAnotherAgentStores(agent.id);
      const published = await publishAgentPresence({ actor, agentId: agent.id });
      return published.warning
        ? published
        : withHandleChange(options.prepared.operation, published.agent);
    };
    try {
      return await publish();
    } catch (error) {
      let publicationError = error;
      if (isHandleCollision(error)) {
        const tried: string[] = [];
        for (const suggestion of error.suggestions.slice(0, 3)) {
          try {
            tried.push(normalizeAgentHandle(suggestion));
            await this.selectAgentHandle(
              options.requestId,
              options.prepared,
              agent.id,
              suggestion,
              { health: 'pending' },
            );
            return await publish();
          } catch (retryError) {
            publicationError = retryError;
            if (!isHandleCollision(retryError)) break;
          }
        }
        const requested = requestedAgentHandle(options.prepared.operation);
        if (requested && isHandleCollision(publicationError)) {
          try {
            await this.selectAgentHandle(options.requestId, options.prepared, agent.id, requested, {
              health: 'needs_attention',
              errorCode: 'handle_collision',
              errorDetail: error.message,
              handleSuggestions: alternativeAgentHandles(requested, new Set([requested, ...tried])),
              observedAt: this.now(),
            });
            publicationError = error;
          } catch (restoreError) {
            publicationError = restoreError;
          }
        }
      }
      const current = await this.stores.config.getAgent(agent.id);
      const detail = publicationError instanceof AgentPresenceError
        ? publicationError.message
        : 'Slack handle publication did not complete. Retry it from the Agent settings.';
      return {
        agent: current,
        warning: `The Agent was created, but its Slack handle needs attention: ${detail}`,
      };
    }
  }

  /**
   * Choosing a handle at creation: one another Agent stores is refused before
   * Slack is asked, whether or not that Agent is in Slack yet.
   */
  private async refuseHandleAnotherAgentStores(agentId: string): Promise<void> {
    const agents = await this.stores.config.listAgents();
    const handle = agents.find((candidate) => candidate.id === agentId)?.slackPresence?.normalizedHandle;
    const stored = handlesOtherAgentsStore(agents, agentId);
    if (handle && stored.has(handle)) {
      throw new AgentPresenceError('handle_collision', `@${handle} is already in use.`, {
        suggestions: alternativeAgentHandles(handle, new Set([handle, ...stored])),
      });
    }
  }

  private async selectAgentHandle(
    requestId: string | undefined,
    prepared: ManagementPreparedItem,
    agentId: string,
    handle: string,
    status: Pick<AgentSlackPresence, 'health' | 'errorCode' | 'errorDetail' | 'handleSuggestions' | 'observedAt'>,
  ): Promise<void> {
    const current = await this.stores.config.getAgent(agentId);
    const presence = current.slackPresence;
    if (!presence) {
      throw new ManagementError('invalid_state', 'The Agent Slack identity is unavailable.');
    }
    const selected = normalizeAgentHandle(handle);
    await this.stores.config.updateAgent(agentId, {
      slackPresence: {
        ...presence,
        requestedHandle: selected,
        normalizedHandle: selected,
        ...status,
      },
    }, current.revision);
    const intended = prepared.intendedAfter as CustomAgentConfig;
    prepared.intendedAfter = {
      ...intended,
      slackPresence: {
        ...intended.slackPresence!,
        requestedHandle: selected,
        normalizedHandle: selected,
      },
    };
    if (requestId) {
      const request = await this.stores.management.getRequest(requestId);
      if (request?.status === 'applying') {
        await this.stores.management.saveRequestProgress(requestId, {
          ...request.progress,
          prepared,
        }, this.now());
      }
    }
  }

  private async executeConfirmed(
    actor: LiveManagementActor,
    operation: ManagementOperation,
    proposalId: string,
    prepared?: ManagementPreparedItem,
    basis: 'confirmation' | 'direct' = 'confirmation',
  ): Promise<ImmediateMutation> {
    if (prepared) {
      await this.assertPreparedAgentExists(prepared, operation.kind === 'delete_agent');
    }
    if (operation.kind === 'archive_agent' || operation.kind === 'restore_agent') {
      const current = await this.stores.config.getAgent(operation.agentId);
      const expectedCredentialIncarnation = prepared?.agentCredentialIncarnation;
      if (expectedCredentialIncarnation &&
          current.credentialIncarnation !== expectedCredentialIncarnation) {
        throw new ManagementError('revision_conflict', 'The Agent identity changed. Review the change again.');
      }
      let agent: CustomAgentConfig;
      if (operation.kind === 'archive_agent') {
        if (this.stores.archiveAgent) {
          agent = await this.stores.archiveAgent({
            actor,
            agentId: operation.agentId,
            expectedRevision: operation.expectedRevision,
            ...(expectedCredentialIncarnation ? { expectedCredentialIncarnation } : {}),
            ...(operation.replacementDefaultAgentId
              ? { replacementDefaultAgentId: operation.replacementDefaultAgentId }
              : {}),
          });
        } else {
          requireExpectedRevision(operation.expectedRevision, current.revision);
          agent = await this.stores.config.archiveAgent(operation.agentId, {
            expectedRevision: operation.expectedRevision,
            ...(expectedCredentialIncarnation ? { expectedCredentialIncarnation } : {}),
            ...(operation.replacementDefaultAgentId
              ? { replacementDefaultAgentId: operation.replacementDefaultAgentId }
              : {}),
          });
        }
      } else if (this.stores.restoreAgent) {
        agent = await this.stores.restoreAgent({
          actor,
          agentId: operation.agentId,
          expectedRevision: operation.expectedRevision,
          ...(expectedCredentialIncarnation ? { expectedCredentialIncarnation } : {}),
        });
      } else {
        requireExpectedRevision(operation.expectedRevision, current.revision);
        const refused = restoreHandleRefusal(await this.stores.config.listAgents(), current);
        if (refused) throw refused;
        agent = await this.stores.config.restoreAgent(
          operation.agentId,
          operation.expectedRevision,
          expectedCredentialIncarnation,
        );
      }
      return mutationForAgent(agent);
    }
    if (operation.kind === 'delete_agent') {
      const agent = await this.stores.config.getAgent(operation.agentId);
      const expectedCredentialIncarnation = prepared?.agentCredentialIncarnation;
      if (expectedCredentialIncarnation &&
          agent.credentialIncarnation !== expectedCredentialIncarnation) {
        throw new ManagementError('revision_conflict', 'The Agent identity changed. Review the change again.');
      }
      await this.assertAgentDeletable(agent);
      try {
        if (this.stores.deleteAgent) {
          await this.stores.deleteAgent({
            actor,
            agentId: operation.agentId,
            expectedRevision: operation.expectedRevision,
            expectedCredentialIncarnation: expectedCredentialIncarnation ??
              requireAgentCredentialIncarnation(agent),
            idempotencyKey: `management:${proposalId}:${operation.itemId}`,
          });
        } else if (this.stores.config.deleteAgentWithMemory) {
          await this.stores.config.deleteAgentWithMemory(
            operation.agentId,
            `management:${proposalId}:${operation.itemId}`,
            operation.expectedRevision,
            expectedCredentialIncarnation ?? requireAgentCredentialIncarnation(agent),
          );
        } else {
          await this.stores.config.deleteAgent(
            operation.agentId,
            operation.expectedRevision,
            expectedCredentialIncarnation ?? requireAgentCredentialIncarnation(agent),
          );
        }
      } catch (error) {
        if (error instanceof AgentStillReferencedError) {
          throw new ManagementError('still_referenced', archiveBeforeDeleting(agent.name));
        }
        throw error;
      }
      return mutationForChanged([{ kind: 'agent', id: operation.agentId }]);
    }
    if (operation.kind === 'update_member') {
      const [before, bindings] = await Promise.all([
        this.stores.identity.getMembership(operation.membershipId),
        this.stores.identity.listExternalIdentities(),
      ]);
      const betterAuthUserId = bindings.find(({ membershipId }) =>
        membershipId === operation.membershipId)?.betterAuthUserId;
      const statusChanges = operation.status !== undefined && operation.status !== before?.status;
      const roleChanges = operation.role !== undefined && operation.role !== before?.role;
      // A retry finds the status already held and must still end access.
      const endsGrants = statusChanges || removesMemberAccess(operation.status);
      const change = async (revoker: BetterAuthAccessRevoker | undefined) => {
        // Access ends before the membership changes, so a failed revoke
        // leaves the change unapplied for a retry, never applied with the
        // person still signed in. A status change revokes again after the
        // write, because a client can refresh in between while the membership
        // is still active; a failure there fails the change, and the retry
        // revokes again. A status change ends MCP grants too; a role change
        // only needs new sessions, because the MCP resource rereads the role
        // on every request.
        if (revoker && betterAuthUserId) {
          if (endsGrants) {
            await revokeBetterAuthUserAccess(revoker, betterAuthUserId);
          } else if (roleChanges) {
            await revoker.deleteSessionsForUser(betterAuthUserId);
          }
        }
        const result = await this.stores.identity.updateMembershipAuthority({
          membershipId: operation.membershipId,
          ...(operation.role ? { role: operation.role } : {}),
          ...(operation.status ? { status: operation.status } : {}),
          actorMembershipId: actor.membershipId,
          correlationId: proposalId,
          authenticationSurface: actor.origin.kind === 'slack' ? 'slack_event' : 'better_auth',
          reasonCode: basis === 'direct'
            ? 'workspace_management_direct'
            : 'workspace_management_confirmation',
          idempotencyKey: `management:${proposalId}`,
        });
        if (endsGrants && revoker && betterAuthUserId) {
          await revokeBetterAuthUserAccess(revoker, betterAuthUserId);
        }
        return result;
      };
      // Checked again here, because access ends before the store refuses.
      await this.assertKeepsAnActiveOwner(operation, before);
      const result = await (this.stores.withBetterAuthAccessRevoker
        ? this.stores.withBetterAuthAccessRevoker(change)
        : change(undefined)
      ).catch((error: unknown) => {
        if (error instanceof IdentityStateError && error.code === 'last_owner_required') {
          throw new ManagementError('invalid_request', LAST_OWNER_REQUIRED);
        }
        throw error;
      });
      return mutationForChanged([{
        kind: 'membership',
        id: result.membership.id,
        revision: membershipRevision(result.membership),
      }]);
    }
    if (operation.kind === 'admin_change') {
      const { changed, summary } = await (await this.administration(actor, operation)).apply();
      return { ...mutationForChanged(changed), adminSummary: summary };
    }
    if (operation.kind === 'disconnect_connection') {
      return this.executeConnectionDisconnect(actor, operation);
    }
    if (operation.kind === 'remove_website_login') {
      return this.executeWebsiteLoginRemoval(actor, operation);
    }
    if (operation.kind === 'remove_provider_credential') {
      if (!this.stores.removeProviderCredential) {
        throw new ManagementError('invalid_request', 'Provider credential removal is unavailable.');
      }
      const source = await this.stores.removeProviderCredential(operation.providerId);
      return mutationForChanged([{
        kind: 'provider',
        id: operation.providerId,
        revision: providerRevision(source),
      }]);
    }
    if (operation.kind === 'delete_routine') {
      const { RoutineService } = await import('../routines/service.ts');
      const destination = await this.requireRoutineMutation(actor, operation);
      const channelId = typeof destination === 'string' ? destination : await destination();
      const seed = createHash('sha256').update(proposalId).digest('hex');
      const service = new RoutineService(this.stores.routines!, {
        confirmationId: () => `rconfirm_${seed.slice(0, 32)}`,
        token: () => seed.slice(0, 48),
      });
      try {
        const confirmation = await service.createConfirmation({
          action: 'delete',
          routineId: operation.routineId,
          expectedVersion: operation.expectedVersion,
          actorId: actor.userId,
          actorClass: 'operator',
          workspaceId: operation.workspaceId,
          channelId,
        });
        return routineMutation(await service.confirm({
          token: confirmation.token,
          actorId: actor.userId,
          workspaceId: operation.workspaceId,
          channelId,
          previewHash: confirmation.previewHash,
          idempotencyKey: `management:routine:delete:${proposalId}:${operation.itemId}`,
        }));
      } catch (error) {
        if (error instanceof ManagementError) throw error;
        throw new ManagementError('revision_conflict', 'The routine changed.');
      }
    }
    if (operation.kind === 'reassign_routine_agent') {
      await this.requireRoutineMutation(actor, operation);
      const routine = await this.stores.routines!.getRoutine(operation.routineId);
      if (!routine || routine.version !== operation.expectedVersion ||
          routine.destination.kind !== 'direct_thread') {
        throw new ManagementError('revision_conflict', 'The routine changed.');
      }
      try {
        await reassignDirectRoutineAgent({
          scheduleId: routine.id,
          agentId: operation.agentId,
          ownerMembershipId: actor.membershipId,
          ...(operation.requiredConnectionAccountIds !== undefined
          ? { requiredConnectionAccountIds: operation.requiredConnectionAccountIds }
          : {}),
          receiptId: `schedule_authority_${createHash('sha256')
            .update(`${proposalId}:${operation.itemId}:${operation.agentId}`)
            .digest('hex')
            .slice(0, 32)}`,
          config: this.stores.config as ConfigStore,
          identity: this.stores.identity as IdentityStore,
        });
        return routineMutation(routine);
      } catch {
        throw new ManagementError('invalid_request', 'The schedule Agent could not be reassigned.');
      }
    }
    if (operation.kind === 'take_over_routine') {
      const { RoutineService } = await import('../routines/service.ts');
      await this.requireRoutineMutation(actor, operation);
      const routine = await this.stores.routines!.getRoutine(operation.routineId);
      if (!routine || routine.version !== operation.expectedVersion) {
        throw new ManagementError('revision_conflict', 'The routine changed.');
      }
      let reference: AgentScheduleReference;
      try {
        reference = await reassignRoutineAgentAuthority({
          scheduleId: routine.id,
          runsAsMembershipId: actor.membershipId,
          ...(operation.requiredConnectionAccountIds !== undefined
            ? { requiredConnectionAccountIds: operation.requiredConnectionAccountIds }
            : {}),
          receiptId: `schedule_authority_${createHash('sha256')
            .update(`${proposalId}:${operation.itemId}:${actor.membershipId}`)
            .digest('hex')
            .slice(0, 32)}`,
          config: this.stores.config as ConfigStore,
          identity: this.stores.identity as IdentityStore,
        });
      } catch (error) {
        if (error instanceof RoutineAuthorityError) {
          throw new ManagementError('invalid_request', error.message);
        }
        throw error;
      }
      const resumes = reference.state === 'active' && routine.state === 'paused' &&
        AUTHORITY_PAUSE_REASONS.has(routine.pausedReason ?? '');
      return routineMutation(resumes
        ? await new RoutineService(this.stores.routines!).control({
            routineId: routine.id,
            expectedVersion: routine.version,
            action: 'resume',
            actorId: actor.userId,
            actorClass: 'operator',
            reasonCode: 'authority_reassigned',
            idempotencyKey: `management:schedule-take-over:${reference.authorityReceiptId}`,
          })
        : routine);
    }
    const freshPrepared = await this.prepareItem(actor, operation, proposalId);
    assertPreparedAgentIdentity(prepared ?? freshPrepared, freshPrepared);
    const immediatePrepared = prepared?.agentCredentialIncarnation
      ? { ...freshPrepared, agentCredentialIncarnation: prepared.agentCredentialIncarnation }
      : freshPrepared;
    return this.executeImmediate(actor, proposalId, operation, immediatePrepared);
  }

  private async targetRevisions(operation: ManagementOperation): Promise<Record<string, number>> {
    if (operation.kind === 'create_agent') {
      return { [`agent:${operation.agent.id}`]: 0 };
    }
    if (operation.kind === 'update_agent_memory') {
      const memory = await this.stores.memory?.getAgentMemory(operation.agentId);
      return { [`memory:${operation.agentId}`]: memory?.revision ?? 0 };
    }
    // Each admin action binds its own opaque version and checks it again when applying.
    if (operation.kind === 'admin_change') return {};
    if (operation.kind === 'save_routine' && !operation.routineId) return {};
    if (isRoutineOperation(operation)) {
      const routineId = operation.routineId!;
      const routine = await this.stores.routines?.getRoutine(routineId);
      return { [`routine:${routineId}`]: routine?.version ?? 0 };
    }
    if (operation.kind === 'remove_provider_credential') {
      return { [`provider:${operation.providerId}`]: await this.providerRevision(operation.providerId) };
    }
    if (operation.kind === 'disconnect_connection') {
      return { [`agent_connections:${operation.agentId}`]: await this.agentConnectionsRevision(operation.agentId) };
    }
    if (operation.kind === 'remove_website_login') {
      const key = `website_login:${operation.agentId}:${operation.loginId}`;
      return { [key]: await this.currentRevision(key) };
    }
    if (operation.kind === 'set_workspace_model') {
      return { [`workspace_model:${operation.role}`]: operation.expectedRevision };
    }
    if (operation.kind === 'request_setup') {
      const { target } = operation;
      if (target.kind === 'provider_credential') {
        return { [`provider:${target.providerId}`]: await this.providerRevision(target.providerId) };
      }
      if (!target.agentId) throw new ManagementError('invalid_request', 'The setup Agent could not be resolved.');
      return { [`agent:${target.agentId}`]: (await this.stores.config.getAgent(target.agentId)).revision };
    }
    if (operation.kind === 'set_agent_image_model') {
      return { [`agent:${operation.agentId}`]: operation.expectedRevision };
    }
    if (operation.kind === 'update_agent' || operation.kind === 'delete_agent' ||
        operation.kind === 'archive_agent' || operation.kind === 'restore_agent') {
      const target: Record<string, number> = { [`agent:${operation.agentId}`]: operation.expectedRevision };
      if (reachEndingAgentId(operation)) {
        const references = await this.stores.config.getAgentReferences(operation.agentId);
        for (const grant of references.channelGrants) {
          const current = (await this.stores.config.listAgentChannelGrants(
            grant.workspaceId,
            grant.channelId,
          )).find((candidate) => candidate.agentId === operation.agentId);
          target[`channel_grant:${grantKey(grant.workspaceId, grant.channelId, operation.agentId)}`] =
            current?.revision ?? 0;
        }
      }
      if (operation.kind === 'update_agent' && (operation.patch.mcpServers || operation.patch.apiConnections)) {
        target[`agent_connections:${operation.agentId}`] = await this.agentConnectionsRevision(operation.agentId);
      }
      return target;
    }
    if (operation.kind === 'put_channel') {
      return { [`channel:${channelKey(operation.channel.workspaceId, operation.channel.channelId)}`]: operation.expectedRevision };
    }
    if (operation.kind === 'grant_agent_channel' || operation.kind === 'revoke_agent_channel') {
      return {
        [`channel_grant:${grantKey(
          operation.workspaceId,
          operation.channelId,
          operation.agentId!,
        )}`]: operation.expectedRevision,
      };
    }
    if (operation.kind !== 'update_member') {
      throw new ManagementError('invalid_request', 'Unknown management revision target.');
    }
    const membership = await this.stores.identity.getMembership(operation.membershipId);
    return {
      [`membership:${operation.membershipId}`]: membership ? membershipRevision(membership) : 0,
    };
  }

  /**
   * The revision map catches a reviewed grant that changed; this catches one
   * added since the review. Only unreviewed current grants count, because a
   * grant the same change set creates has a reviewed key but no grant yet.
   */
  private async assertReviewedAgentReach(
    operation: ManagementOperation,
    targetRevisions: Record<string, number>,
  ): Promise<void> {
    const agentId = reachEndingAgentId(operation);
    if (!agentId) return;
    const references = await this.stores.config.getAgentReferences(agentId);
    const added = references.channelGrants.some((grant) =>
      targetRevisions[`channel_grant:${grantKey(grant.workspaceId, grant.channelId, agentId)}`] === undefined
    );
    if (added) {
      throw new ManagementError('proposal_stale', 'The Agent Channel grants changed.');
    }
  }

  private async assertRevisionMap(revisions: Record<string, number>): Promise<void> {
    for (const [key, expected] of Object.entries(revisions)) {
      const actual = await this.currentRevision(key);
      if (actual !== expected) {
        throw new ManagementError('proposal_stale', 'The proposed target changed.');
      }
    }
  }

  private async currentRevision(key: string): Promise<number> {
    if (key.startsWith('agent:')) {
      return (await optionalAgent(this.stores.config, key.slice('agent:'.length)))?.revision ?? 0;
    }
    if (key.startsWith('agent_connections:')) {
      return this.agentConnectionsRevision(key.slice('agent_connections:'.length));
    }
    if (key.startsWith('channel:')) {
      const [workspaceId, channelId] = parseChannelKey(key.slice('channel:'.length));
      return (await this.stores.config.getChannel(workspaceId, channelId))?.revision ?? 0;
    }
    if (key.startsWith('channel_grant:')) {
      const [workspaceId, channelId, agentId] = parseGrantKey(key.slice('channel_grant:'.length));
      return (await this.stores.config.listAgentChannelGrants(workspaceId, channelId))
        .find((grant) => grant.agentId === agentId)?.revision ?? 0;
    }
    if (key.startsWith('membership:')) {
      const membership = await this.stores.identity.getMembership(key.slice('membership:'.length));
      return membership ? membershipRevision(membership) : 0;
    }
    if (key.startsWith('provider:')) {
      const providerId = key.slice('provider:'.length);
      if (!isProviderKeyId(providerId)) {
        throw new ManagementError('invalid_request', 'Unknown provider revision target.');
      }
      return this.providerRevision(providerId);
    }
    if (key.startsWith('memory:')) {
      return (await this.stores.memory?.getAgentMemory(key.slice('memory:'.length)))?.revision ?? 0;
    }
    if (key.startsWith('workspace_model:')) {
      const role = key.slice('workspace_model:'.length);
      if (!isModelRole(role)) throw new ManagementError('invalid_request', 'Unknown Workspace model revision target.');
      return (await this.workspaceModel(role)).current.revision;
    }
    if (key.startsWith('routine:')) {
      return (await this.stores.routines?.getRoutine(key.slice('routine:'.length)))?.version ?? 0;
    }
    if (key.startsWith('website_login:')) {
      // A grant has no revision of its own, so the target is whether it exists.
      const [agentId = '', loginId] = key.slice('website_login:'.length).split(':');
      const agent = await optionalAgent(this.stores.config, agentId);
      return agent?.websiteLogins?.some((grant) => grant.loginId === loginId) ? 1 : 0;
    }
    throw new ManagementError('invalid_request', 'Unknown revision target.');
  }

  /**
   * Connection accounts change without an Agent revision, so a held edit of
   * an Agent's connections also fences on every account bound to it.
   */
  private async agentConnectionsRevision(agentId: string): Promise<number> {
    const [bindings, installations] = await Promise.all([
      this.stores.config.listAgentConnectionBindings(agentId),
      this.stores.config.listWorkspaceInstallations(),
    ]);
    const accounts = (await Promise.all(installations.map(({ workspaceId }) =>
      this.stores.config.listConnectionAccounts(workspaceId)))).flat();
    const bound = bindings.map((binding) => {
      const account = accounts.find(({ id }) => id === binding.connectionAccountId);
      return [binding.connectionAccountId, binding.enabled, account?.revision ?? 0, account?.lifecycle ?? null];
    });
    return Number.parseInt(createHash('sha256').update(canonicalJson(bound)).digest('hex').slice(0, 12), 16);
  }

  private async providerRevision(providerId: ProviderKeyId): Promise<number> {
    if (this.stores.providerCredentialRevision) {
      return this.stores.providerCredentialRevision(providerId);
    }
    const source = await this.stores.providerCredentialSource?.(providerId) ?? 'missing';
    return providerRevision(source);
  }

  private async updateAgent(
    actor: LiveManagementActor,
    agentId: string,
    patch: ConfigAgentPatch,
    expectedRevision: number,
  ): Promise<CustomAgentConfig> {
    const current = await this.stores.config.getAgent(agentId);
    if (current.revision !== expectedRevision) {
      throw new AgentRevisionConflictError(agentId, expectedRevision, current.revision);
    }
    // Another Agent's handle is refused as Slack refuses a taken one, before anything is written.
    const requested = patch.slackPresence;
    if (requested && requested.normalizedHandle !== current.slackPresence?.normalizedHandle) {
      const handle = requested.normalizedHandle;
      const held = handlesOtherAgentsStore(await this.stores.config.listAgents(), agentId);
      if (held.has(handle)) {
        const taken = new AgentPresenceError('handle_collision', `@${handle} is already in use.`, {
          suggestions: alternativeAgentHandles(handle, new Set([handle, ...held])),
        });
        // Slack was not asked, so its groups may hold a suggestion too.
        throw refusedAgentUpdate(taken, current, { name: patch.name ?? current.name, slackPresence: requested }, 'Suggested');
      }
    }
    await this.stores.prepareAgentUpdate?.(current, patch);
    const agent = await this.stores.config.updateAgent(agentId, patch, expectedRevision);
    if (!this.stores.reconcileAgentUpdate) return agent;
    try {
      return await this.stores.reconcileAgentUpdate({ actor, previous: current, agent, patch });
    } catch (error) {
      throw refusedAgentUpdate(error, await this.putBackRefusedUpdate(current, agent, patch), agent);
    }
  }

  /**
   * Slack kept the Agent's group as it was, so put back what the refused
   * update wrote, field by field and only where its value is still there: an
   * edit that landed during the Slack call stays. Undefined when edits kept
   * landing and the put-back gave up.
   */
  private async putBackRefusedUpdate(
    previous: CustomAgentConfig,
    written: CustomAgentConfig,
    patch: ConfigAgentPatch,
  ): Promise<CustomAgentConfig | undefined> {
    for (let attempt = 1; ; attempt += 1) {
      const latest = await this.stores.config.getAgent(previous.id);
      const putBack = refusedUpdatePutBack(previous, written, latest, patch);
      if (!putBack) return latest;
      try {
        return await this.stores.config.updateAgent(previous.id, putBack, latest.revision);
      } catch (error) {
        if (!(error instanceof AgentRevisionConflictError)) throw error;
        if (attempt === 3) {
          console.warn('[chickpea:management] refused Agent update not put back after repeated conflicts',
            JSON.stringify({ agentId: previous.id }));
          return undefined;
        }
      }
    }
  }
}

function appliedOutcome(
  operation: ManagementOperation,
  mutation: ImmediateMutation,
): ManagementItemOutcome {
  return {
    itemId: operation.itemId,
    operationKind: operation.kind,
    disposition: 'applied',
    changed: mutation.changed,
    ...(mutation.adminSummary ? { adminSummary: mutation.adminSummary } : {}),
    ...(mutation.handoffUrl ? { handoffUrl: mutation.handoffUrl } : {}),
    ...(mutation.warning ? { warning: mutation.warning } : {}),
    ...(mutation.handleChange ? { handleChange: mutation.handleChange } : {}),
  };
}

function appendOutcome(
  progress: ManagementRequestProgress,
  index: number,
  outcome: ManagementItemOutcome,
): ManagementRequestProgress {
  return { nextIndex: index + 1, outcomes: [...progress.outcomes, outcome] };
}

/** The Slack workspace whose connection accounts the actor manages. */
export function connectionWorkspaceIds(
  actor: LiveManagementActor,
  organization: Organization | undefined,
): string[] {
  return actor.origin.kind === 'slack'
    ? [actor.origin.workspaceId]
    : organization?.id === actor.organizationId && organization.slackTeamId
      ? [organization.slackTeamId]
      : [];
}

export function managementActorPrincipal(actor: LiveManagementActor): AuthPrincipal {
  return {
    userId: actor.userId,
    membershipId: actor.membershipId,
    organizationId: actor.organizationId,
    role: actor.role,
    authenticatorKind: actor.origin.kind,
    credentialId: `management:${actor.membershipId}`,
    correlationId: managementActorOriginKey(actor),
    machine: false,
  };
}

function publicManagementIdempotencyKey(actor: LiveManagementActor, storageKey: string): string {
  const prefix = managementIdempotencyScope(actor);
  if (!storageKey.startsWith(prefix)) {
    throw new ManagementError('idempotency_conflict', 'The management request belongs to another conversation.');
  }
  return storageKey.slice(prefix.length);
}

function requireManagementApplyResult(
  result: ApplyWorkspaceChangesResult,
): ManagementApplyResult {
  if (result.status === 'clarification_required') {
    throw new ManagementError(
      'invalid_state',
      'A non-creation management operation returned Agent identity clarification.',
    );
  }
  return result;
}

function emitOperationOutcomes(
  surface: LiveManagementActor['origin']['kind'],
  result: ManagementApplyResult,
): ManagementApplyResult {
  for (const outcome of result.outcomes) {
    emitManagementMetric('operation.outcome', {
      surface,
      operation: outcome.operationKind,
      outcome: outcome.disposition,
      ...(outcome.code ? { reason: outcome.code } : {}),
    });
  }
  return result;
}

function emitAgentCreationApplyOutcome(
  surface: LiveManagementActor['origin']['kind'],
  requestedOperations: readonly ManagementOperation[],
  result: ManagementApplyResult,
): void {
  const requestedCreation = requestedOperations.length === 1 &&
      requestedOperations[0]?.kind === 'create_agent'
    ? requestedOperations[0]
    : undefined;
  const creation = requestedCreation
    ? result.outcomes.find(({ itemId }) => itemId === requestedCreation.itemId)
    : undefined;
  if (!creation) return;
  emitManagementMetric('agent_creation.outcome', {
    surface,
    outcome: creation.disposition === 'applied' ? 'applied' : 'failed',
  });
}

function emitAgentAuthoringOutcome(
  actor: LiveManagementActor,
  operations: readonly ManagementOperation[],
  fields: Readonly<Record<string, ManagementMetricValue>>,
): void {
  emitManagementMetric('agent_authoring.outcome', {
    surface: actor.origin.kind,
    guideVersion: AGENT_AUTHORING_GUIDE_VERSION,
    posture: 'commit',
    artifactClass: agentAuthoringArtifactClass(operations),
    operationCount: operations.length,
    ...fields,
  });
}

function authoringProposalOutcome(
  result: ManagementApplyResult,
): 'applied' | 'partial' | 'setup_required' | 'failed' {
  if (result.outcomes.some(({ disposition }) => disposition === 'setup_required')) {
    return 'setup_required';
  }
  if (result.status === 'partial') return 'partial';
  if (result.outcomes.some(({ disposition }) => disposition === 'failed')) return 'failed';
  return 'applied';
}

function authoringProposalFailure(
  error: unknown,
): Readonly<Record<string, ManagementMetricValue>> {
  if (error instanceof ChickpeaHandoffRequired) {
    return {
      proposalOutcome: 'denied',
      handoffClass: error.handoff.target.kind === 'agent' ? 'cross_agent' : 'workspace_authority',
    };
  }
  if (!(error instanceof ManagementError)) return { proposalOutcome: 'failed' };
  if (error.code === 'proposal_binding_mismatch') {
    return { proposalOutcome: 'stale', staleReason: 'binding' };
  }
  if (error.code === 'revision_conflict') {
    return { proposalOutcome: 'stale', staleReason: 'target_revision' };
  }
  if (error.code === 'proposal_stale') {
    return { proposalOutcome: 'stale', staleReason: 'unknown' };
  }
  if (error.code === 'proposal_expired') {
    return { proposalOutcome: 'stale', staleReason: 'expired' };
  }
  if (error.code === 'forbidden') {
    return { proposalOutcome: 'denied', staleReason: 'permission_changed' };
  }
  return { proposalOutcome: 'failed' };
}

function agentClientRefs(operations: readonly ManagementOperation[]): Map<string, string> {
  return new Map(operations.flatMap((operation) =>
    operation.kind === 'create_agent' && operation.clientRef
      ? [[operation.clientRef, operation.agent.id] as const]
      : []));
}

function resolveClientReferences(
  operation: ManagementOperation,
  clientRefs: Map<string, string>,
  outcomes: readonly ManagementItemOutcome[],
): ManagementOperation {
  if (editsAgentCreatedLater(operation)) {
    const revision = agentRevisionWrittenInCall(outcomes, operation.agentId);
    return revision === undefined ? operation : { ...operation, expectedRevision: revision };
  }
  if (operation.kind === 'grant_agent_channel' && operation.agentClientRef) {
    const agentId = clientRefs.get(operation.agentClientRef);
    if (!agentId) throw new ManagementError('invalid_request', 'The Agent clientRef was not found.');
    return { ...operation, agentId };
  }
  if (operation.kind === 'request_setup') return resolveSetupClientReference(operation, clientRefs);
  return operation;
}

/** An edit of an Agent this call creates, whose revision is known only once the creation applies. */
function editsAgentCreatedLater(
  operation: ManagementOperation,
): operation is Extract<ManagementOperation, { kind: 'update_agent' }> {
  return operation.kind === 'update_agent' && operation.expectedRevision === 0;
}

function agentRevisionWrittenInCall(
  outcomes: readonly ManagementItemOutcome[],
  agentId: string,
): number | undefined {
  return outcomes
    .flatMap((outcome) => outcome.disposition === 'applied' ? outcome.changed ?? [] : [])
    .findLast(({ kind, id, revision }) => kind === 'agent' && id === agentId && revision !== undefined)
    ?.revision;
}

function resolveSetupClientReference(
  operation: Extract<ManagementOperation, { kind: 'request_setup' }>,
  clientRefs: Map<string, string>,
): Extract<ManagementOperation, { kind: 'request_setup' }> {
  if (!['api_connection', 'mcp_connection', 'repository_access'].includes(operation.target.kind) ||
      !('agentClientRef' in operation.target) || !operation.target.agentClientRef) {
    return operation;
  }
  const agentId = clientRefs.get(operation.target.agentClientRef);
  if (!agentId) throw new ManagementError('invalid_request', 'The Agent clientRef was not found.');
  const { agentClientRef: _agentClientRef, ...target } = operation.target;
  return { ...operation, target: { ...target, agentId } };
}

/**
 * What one approval covers: the operation that needs it and the rest of the
 * call. A dependency on an item the call already applied is met; any other
 * stays, so approval skips its dependents the way the call would have.
 */
function confirmationTail(
  operations: readonly ManagementOperation[],
  index: number,
  outcomes: readonly ManagementItemOutcome[],
): ManagementOperation[] {
  const applied = new Set(outcomes.flatMap(({ itemId, disposition }) =>
    disposition === 'applied' ? [itemId] : []));
  return operations.slice(index).map((operation) => {
    if (!operation.dependsOn) return operation;
    const { dependsOn, ...rest } = operation;
    const pending = dependsOn.filter((itemId) => !applied.has(itemId));
    return (pending.length > 0 ? { ...rest, dependsOn: pending } : rest) as ManagementOperation;
  });
}

function requireExpectedRevision(expected: number, actual: number): void {
  if (expected !== actual) {
    throw new ManagementError('revision_conflict', 'The target revision changed.');
  }
}

function applyAgentPatch(agent: CustomAgentConfig, patch: ConfigAgentPatch): CustomAgentConfig {
  const next = {
    ...agent,
    ...patch,
    revision: agent.revision + 1,
  } as CustomAgentConfig & { model?: string | null; modelEffort?: ModelEffort | null };
  if (patch.model === null) delete next.model;
  const modelEffort = agentModelEffortAfterPatch(agent, patch);
  if (modelEffort) next.modelEffort = modelEffort;
  else delete next.modelEffort;
  return next as CustomAgentConfig;
}

function materializeManagedAgent(
  actor: LiveManagementActor,
  input: ManagementAgentCreateInput,
  avatarSeed: string,
): AgentCreateInput & { kind: 'user' } {
  const { requestedHandle, ...agent } = input;
  const handle = requestedHandle ?? input.name;
  const normalizedHandle = normalizeAgentHandle(handle);
  return {
    ...agent,
    kind: 'user',
    lifecycle: 'active',
    enabled: true,
    mcpServers: [],
    apiConnections: [],
    repositories: [],
    websiteLogins: [],
    creatorMembershipId: actor.membershipId,
    editPolicy: input.editPolicy ?? 'creator_and_admins',
    unplacedDmAccess: 'creator_and_admins',
    configurationGeneration: 1,
    slackPresence: {
      requestedHandle: handle,
      normalizedHandle,
      desiredState: 'unpublished',
      health: 'unpublished',
      avatar: {
        kind: 'generated',
        revision: 1,
        seed: avatarSeed,
      },
    },
  };
}

function projectManagementAgentPatch(
  agent: CustomAgentConfig,
  patch: ManagementAgentPatch,
  fence: CredentialFence,
): ConfigAgentPatch {
  const { requestedHandle, mcpServers, apiConnections, ...rest } = patch;
  const configPatch: ConfigAgentPatch = {
    ...rest,
    ...(mcpServers ? { mcpServers: mcpConnectionsAfterWrite(agent.mcpServers, mcpServers, fence) } : {}),
    ...(apiConnections
      ? { apiConnections: apiConnectionsAfterWrite(agent.apiConnections, apiConnections, fence) }
      : {}),
  };
  if (requestedHandle === undefined) return configPatch;
  const presence = agent.slackPresence ?? {
    requestedHandle: normalizeAgentHandle(agent.name || agent.id),
    normalizedHandle: normalizeAgentHandle(agent.name || agent.id),
    desiredState: 'unpublished' as const,
    health: 'unpublished' as const,
    avatar: { kind: 'generated' as const, revision: 1, seed: agent.id },
  };
  return {
    ...configPatch,
    slackPresence: {
      ...presence,
      requestedHandle,
      normalizedHandle: normalizeAgentHandle(requestedHandle),
      health: presence.desiredState === 'active' ? 'pending' : presence.health,
    },
  };
}

/**
 * The Agent's MCP connections as an undo writes them back. A write that leaves
 * out toolPolicies keeps the stored ones, so a connection the change gave marks
 * or limits, and that had none, sends an empty set to clear them.
 */
function inverseMcpServers(
  before: CustomAgentConfig,
  written: NonNullable<ManagementAgentPatch['mcpServers']>,
): CustomAgentConfig['mcpServers'] {
  const after = new Map(mcpConnectionsAfterWrite(before.mcpServers, written, 'destination').map((connection) => [connection.id, connection]));
  return before.mcpServers.map((connection) =>
    connection.toolPolicies || !after.get(connection.id)?.toolPolicies ? connection : { ...connection, toolPolicies: {} });
}

function agentPatchInverse(before: CustomAgentConfig, patch: ManagementAgentPatch): ManagementAgentPatch {
  const effortChanged = patch.modelEffort !== undefined ||
    agentModelEffortAfterPatch(before, patch) !== before.modelEffort;
  return {
    ...(patch.name !== undefined ? { name: before.name } : {}),
    ...(patch.description !== undefined ? { description: before.description ?? '' } : {}),
    ...(patch.requestedHandle !== undefined
      ? {
          requestedHandle: before.slackPresence?.requestedHandle ??
            normalizeAgentHandle(before.name || before.id),
        }
      : {}),
    ...(patch.editPolicy !== undefined
      ? { editPolicy: before.editPolicy ?? 'creator_and_admins' }
      : {}),
    ...(patch.instructions !== undefined ? { instructions: before.instructions } : {}),
    ...(patch.enabled !== undefined ? { enabled: before.enabled } : {}),
    ...(patch.model !== undefined ? { model: before.model ?? null } : {}),
    ...(effortChanged ? { modelEffort: before.modelEffort ?? null } : {}),
    ...(patch.skills ? { skills: before.skills } : {}),
    ...(patch.mcpServers ? { mcpServers: inverseMcpServers(before, patch.mcpServers) } : {}),
    ...(patch.apiConnections ? { apiConnections: before.apiConnections } : {}),
    ...(patch.repositories ? { repositories: before.repositories } : {}),
  };
}

/**
 * What an undo compares to find the Agent as the change left it, ignoring the
 * revision moves a presence sync makes. An image-model change passes the pin it
 * set: the role table is outside the Agent row.
 */
function agentConfigurationDigest(agent: CustomAgentConfig, imageModel?: string | null): string {
  const {
    revision: _revision,
    configurationGeneration: _configurationGeneration,
    lifecycle: _lifecycle,
    slackPresence,
    ...configured
  } = agent;
  return createHash('sha256')
    .update(canonicalJson({
      ...configured,
      requestedHandle: slackPresence?.requestedHandle,
      ...(imageModel === undefined ? {} : { imageModel }),
    }))
    .digest('hex');
}

/** What prepareItem stores as the inverse of an update_agent; the prepared item types it more widely. */
type AgentEditInverse = Extract<ManagementOperation, { kind: 'update_agent' }>;
type AgentImageInverse = Extract<ManagementOperation, { kind: 'set_agent_image_model' }>;

/** An undoable Agent write: the inverse is aimed at the revision the write left. */
function mutationForAgentEdit(
  agent: CustomAgentConfig,
  inverse: AgentEditInverse | AgentImageInverse | undefined,
  imageModel?: string | null,
): ImmediateMutation {
  return {
    ...mutationForAgent(agent, inverse && { ...inverse, expectedRevision: agent.revision }),
    agentConfigurationDigest: agentConfigurationDigest(agent, imageModel),
  };
}

function mutationForChanged(changed: ManagementObjectRef[]): ImmediateMutation {
  return {
    changed,
    resultingRevisions: Object.fromEntries(changed.map((ref) =>
      [objectRevisionKey(ref), ref.revision ?? 0])),
  };
}

function mutationForAgent(
  agent: CustomAgentConfig,
  inverse?: ManagementOperation,
  handoffUrl?: string,
  { warning, handleChange }: Omit<CreatedAgentPublication, 'agent'> = {},
): ImmediateMutation {
  const changed = [{ kind: 'agent' as const, id: agent.id, revision: agent.revision }];
  return {
    changed,
    ...(inverse ? { inverse } : {}),
    ...(handoffUrl ? { handoffUrl } : {}),
    ...(warning ? { warning } : {}),
    ...(handleChange ? { handleChange } : {}),
    resultingRevisions: { [`agent:${agent.id}`]: agent.revision },
  };
}

interface CreatedAgentPublication {
  agent: CustomAgentConfig;
  warning?: string;
  handleChange?: ManagementItemOutcome['handleChange'];
}

function withHandleChange(
  operation: ManagementOperation,
  agent: CustomAgentConfig,
): CreatedAgentPublication {
  const requested = requestedAgentHandle(operation);
  const used = agent.slackPresence?.normalizedHandle;
  return requested && used && used !== requested
    ? { agent, handleChange: { requested, used } }
    : { agent };
}

function requestedAgentHandle(operation: ManagementOperation): string | undefined {
  return operation.kind === 'create_agent'
    ? normalizeAgentHandle(operation.agent.requestedHandle ?? operation.agent.name)
    : undefined;
}

/** What a refused update and its failed reconcile write to an Agent's user-group presence. */
const RECONCILED_PRESENCE_FIELDS = [
  'requestedHandle', 'normalizedHandle', 'health', 'errorCode', 'errorDetail',
  'handleSuggestions', 'observedAt', 'pendingCreate',
] as const;

function refusedUpdatePutBack(
  previous: CustomAgentConfig,
  written: CustomAgentConfig,
  latest: CustomAgentConfig,
  patch: ConfigAgentPatch,
): ConfigAgentPatch | undefined {
  const putBack: Record<string, unknown> = {};
  for (const key of Object.keys(patch) as (keyof ConfigAgentPatch)[]) {
    if (key === 'credentialRequirements' || key === 'credentialResets') continue;
    if (key === 'slackPresence' || canonicalJson(latest[key]) !== canonicalJson(written[key])) continue;
    putBack[key] = key === 'model'
      ? previous.model ?? null
      : key === 'modelEffort' ? previous.modelEffort ?? null : previous[key];
  }
  // Restoring the model alone would leave the store clearing its effort.
  if ('model' in putBack && latest.modelEffort === written.modelEffort) {
    putBack.modelEffort = previous.modelEffort ?? null;
  }
  const presence = latest.slackPresence;
  if (presence && presence.kind !== 'agent_app' &&
      previous.slackPresence && previous.slackPresence.kind !== 'agent_app' &&
      latest.lifecycle !== 'archived' &&
      presence.requestedHandle === written.slackPresence?.requestedHandle) {
    const restored: Record<string, unknown> = { ...presence };
    for (const field of RECONCILED_PRESENCE_FIELDS) {
      const value = previous.slackPresence[field];
      if (value === undefined) delete restored[field];
      else restored[field] = value;
    }
    putBack.slackPresence = restored;
    if (latest.lifecycle === 'needs_attention' && previous.lifecycle !== 'needs_attention') {
      putBack.lifecycle = previous.lifecycle;
    }
  }
  return Object.keys(putBack).length > 0 ? putBack as ConfigAgentPatch : undefined;
}

function refusedAgentUpdate(
  error: unknown,
  kept: CustomAgentConfig | undefined,
  requested: Pick<CustomAgentConfig, 'name' | 'slackPresence'>,
  suggestionsAre: 'Free' | 'Suggested' = 'Free',
): unknown {
  if (!(error instanceof AgentPresenceError)) return error;
  const unsettled = 'Other edits to this Agent landed at the same time, so read it again before saying what changed.';
  if (error.code === 'handle_collision') {
    const handle = normalizeAgentHandle(requested.slackPresence?.requestedHandle || requested.name);
    const next = error.suggestions.length > 0
      ? `${suggestionsAre} handles: ${error.suggestions.map((suggestion) => `@${suggestion}`).join(', ')}. Offer these, or ask for another handle.`
      : 'Ask for another handle.';
    return new AgentPresenceError(
      error.code,
      kept
        ? `@${handle} is already taken in this Slack workspace, so nothing changed and the Agent keeps @${kept.slackPresence?.normalizedHandle}. ${next}`
        : `@${handle} is already taken in this Slack workspace. ${unsettled} ${next}`,
      error.options,
    );
  }
  if (error.slackCode === 'name_too_long') {
    return new AgentPresenceError(
      error.code,
      kept
        ? 'Slack refused this name because it is too long for a Slack user group, so nothing changed and the Agent keeps its name. Ask for a shorter name.'
        : `Slack refused this name because it is too long for a Slack user group. ${unsettled} Ask for a shorter name.`,
      error.options,
    );
  }
  return error;
}

function isHandleCollision(error: unknown): error is AgentPresenceError {
  return error instanceof AgentPresenceError && error.code === 'handle_collision';
}

function agentCreationMatches(
  agent: CustomAgentConfig,
  intended: CustomAgentConfig,
): boolean {
  return canonicalJson(agentCreationFingerprint(agent)) ===
    canonicalJson(agentCreationFingerprint(intended));
}

function agentCreationFingerprint(agent: CustomAgentConfig): unknown {
  const {
    revision: _revision,
    configurationGeneration: _configurationGeneration,
    slackPresence,
    ...configuration
  } = agent;
  return {
    ...configuration,
    ...(slackPresence
      ? {
          slackPresence: {
            requestedHandle: slackPresence.requestedHandle,
            normalizedHandle: slackPresence.normalizedHandle,
            avatar: {
              kind: slackPresence.avatar.kind,
              ...(slackPresence.avatar.seed ? { seed: slackPresence.avatar.seed } : {}),
            },
          },
        }
      : {}),
  };
}

function mutationForChannel(
  channel: ChannelConfig,
  inverse?: ManagementOperation,
): ImmediateMutation {
  const revision = channel.revision ?? 1;
  const id = channelKey(channel.workspaceId, channel.channelId);
  const changed = [{ kind: 'channel' as const, id, revision }];
  return {
    changed,
    ...(inverse ? { inverse } : {}),
    resultingRevisions: { [`channel:${id}`]: revision },
  };
}

function mutationForGrant(
  grant: AgentChannelGrant,
  inverse?: ManagementOperation,
  deleted = false,
): ImmediateMutation {
  const id = grantKey(grant.workspaceId, grant.channelId, grant.agentId);
  const revision = deleted ? 0 : grant.revision;
  return {
    changed: [{ kind: 'channel_grant', id, revision }],
    ...(inverse ? { inverse } : {}),
    resultingRevisions: { [`channel_grant:${id}`]: revision },
  };
}

function grantInverseAtRevision(
  inverse: ManagementOperation | undefined,
  revision: number,
): ManagementOperation | undefined {
  if (!inverse ||
      (inverse.kind !== 'grant_agent_channel' && inverse.kind !== 'revoke_agent_channel')) {
    return inverse;
  }
  return { ...inverse, expectedRevision: revision };
}

async function optionalAgent(
  config: Pick<ConfigStore, 'getAgent'>,
  agentId: string,
): Promise<CustomAgentConfig | undefined> {
  try {
    return await config.getAgent(agentId);
  } catch (error) {
    if (error instanceof UnknownAgentError) return undefined;
    throw error;
  }
}

type VisibleConnectionAccount = ConnectionAccount & { lifecycle: Exclude<ConnectionAccount['lifecycle'], 'revoked'> };

/** The connection accounts a person sees: the team's and their own, never a revoked one. */
export function visibleConnectionAccountsOf(
  accounts: readonly ConnectionAccount[],
  membershipId: string,
): Map<string, VisibleConnectionAccount> {
  return new Map(accounts
    .filter((account): account is VisibleConnectionAccount => account.lifecycle !== 'revoked' && (
      account.ownerKind === 'team' || account.ownerMembershipId === membershipId
    ))
    .map((account) => [account.id, account]));
}

/** One Agent's connection accounts as the snapshot shows them to this person. */
export function projectAgentConnectionAccounts(
  principal: AuthPrincipal,
  agentId: string,
  accounts: ConnectionAccount[],
  visible: ReadonlyMap<string, VisibleConnectionAccount>,
  bindings: AgentConnectionBinding[],
) {
  const recoverable = projectRecoverableConnectionAccounts(accounts, bindings, principal.membershipId);
  const projectedBindingIds = new Set(recoverable.map(({ binding }) => binding.connectionAccountId));
  const projected = new Map(recoverable.flatMap(({ account, binding, policy }) =>
    account.lifecycle === 'revoked' ? [] : [[
      account.id,
      managementConnectionProjection(account, binding, policy),
    ] as const]));
  for (const binding of bindings) {
    if (projectedBindingIds.has(binding.connectionAccountId)) continue;
    const account = visible.get(binding.connectionAccountId);
    if (!account || account.providerId !== binding.providerId ||
        binding.enabled && account.lifecycle !== 'pending') continue;
    projected.set(account.id, managementConnectionProjection(
      account,
      binding,
      applyConnectionCapabilityCeiling(account.policy, binding),
    ));
  }
  for (const [accountId, connection] of projected) {
    const account = visible.get(accountId);
    const reconnect = account && connectionReconnect(principal, agentId, account);
    if (reconnect) projected.set(accountId, { ...connection, reconnect });
  }
  return [...projected.values()].sort((left, right) => left.id.localeCompare(right.id));
}

export function withoutRevisions<T extends { accountRevision: number; bindingAccountId: string; bindingRevision: number }>({
  accountRevision: _accountRevision,
  bindingAccountId: _bindingAccountId,
  bindingRevision: _bindingRevision,
  ...connection
}: T): Omit<T, 'accountRevision' | 'bindingAccountId' | 'bindingRevision'> {
  return connection;
}

/** An MCP connection that works without a key and takes one, such as Exa. */
function keyOptional(policy: ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy): boolean {
  return policy.kind === 'mcp' && policy.credentialHeaderName !== undefined && !nativeCredentialRequired(policy);
}

/** How a person reconnects a connection that needs attention in place, when they may manage it. */
function connectionReconnect(
  principal: AuthPrincipal,
  agentId: string,
  account: ConnectionAccount,
): ManagementConnectionReconnect | undefined {
  if (account.lifecycle !== 'needs_attention' || !canManageOwnedResource(principal, account)) return undefined;
  const { policy } = account;
  if (policy.kind === 'managed') {
    const connector = CONNECTION_CATALOG_PRESETS.find((preset) =>
      'managedToolkit' in preset && preset.managedToolkit === policy.toolkit);
    return connector
      ? { tool: 'prepare_connector_setup', connector: connector.id, ownerKind: account.ownerKind }
      : undefined;
  }
  if (!nativeCredentialRequired(policy) && !keyOptional(policy)) return undefined;
  return {
    tool: 'apply_workspace_changes',
    operation: {
      kind: 'request_setup',
      target: { kind: policy.kind === 'mcp' ? 'mcp_connection' : 'api_connection', agentId, connectionId: account.id },
    },
  };
}

/**
 * A Slack edit's custom MCP servers whose tool choice names a tool the stored
 * listing lacks and the connection doesn't grant, as update_connection
 * finds for addTools (toolListing): each a ready server whose key and
 * destination stay. Slack has no addTools, so its edit is listed on this rule
 * alone, and it may change several servers at once.
 */
function unlistedToolChoices(
  writes: readonly AgentConnectionWrite[],
): Array<{ entry: AgentConnectionEntry; label: string; policy: ConnectionAccountMcpPolicy }> {
  const choices: Array<{ entry: AgentConnectionEntry; label: string; policy: ConnectionAccountMcpPolicy }> = [];
  for (const write of writes) {
    if (write.kind !== 'update' || write.policy.kind !== 'mcp' || write.resetCredential || write.keyShapeChanged) continue;
    const { account } = write.entry;
    if (account.lifecycle !== 'ready' || account.policy.kind !== 'mcp' || account.policy.presetId ||
        isMcpToolReviewRequired(write.policy)) continue;
    const known = new Set([...account.policy.allowedTools, ...account.policy.discoveredTools.map(({ name }) => name)]);
    if (write.policy.allowedTools.some((name) => !known.has(name))) {
      choices.push({ entry: write.entry, label: write.label, policy: write.policy });
    }
  }
  return choices;
}

/**
 * Refuses a tool choice naming a tool the server does not offer, and names
 * the ones it does. A tool the connection already grants stays choosable
 * while the server doesn't list it, so keeping a grant never widens it. A
 * fresh listing that stopped at its bounds (`more`) says so instead.
 */
function requireOfferedTools(
  label: string,
  chosen: readonly string[],
  offered: readonly string[],
  granted: readonly string[] = [],
  listing?: Pick<McpDiscoveryResult, 'total' | 'more'>,
): void {
  const missing = chosen.filter((name) => !offered.includes(name) && !granted.includes(name));
  if (missing.length === 0) return;
  if (listing?.more) {
    throw new AgentWriteRuleError(`${label} lists more tools than Chickpea reads at once, and ${missing.join(', ')} ${missing.length === 1 ? 'isn\'t' : 'aren\'t'} among the ${listing.total} it read. Check the ${missing.length === 1 ? 'name' : 'names'} against ${label}'s docs.`);
  }
  // A listing read to its end counted more tools than it names, so the names it has aren't all of them.
  if (listing && listing.total > offered.length) {
    throw new AgentWriteRuleError(`${label} does not offer ${missing.join(', ')}: Chickpea read all ${listing.total} of its tools. Check the ${missing.length === 1 ? 'name' : 'names'} against ${label}'s docs.`);
  }
  throw new AgentWriteRuleError(offered.length > 0
    ? `${label} does not offer ${missing.join(', ')}. Its tools are: ${offered.join(', ')}.`
    : `${label} does not offer ${missing.join(', ')}. It offers no tools.`);
}

function capabilityScopeExpanded(agent: CustomAgentConfig, patch: ManagementAgentPatch): boolean {
  if (patch.repositories && containsExpandedRepositories(agent.repositories, patch.repositories)) return true;
  if (patch.mcpServers && containsExpandedMcp(agent.mcpServers, patch.mcpServers)) return true;
  if (patch.apiConnections && containsExpandedApi(agent.apiConnections, patch.apiConnections)) return true;
  return false;
}

function connectionRemoved(agent: CustomAgentConfig, patch: ManagementAgentPatch): boolean {
  const keeps = (before: ReadonlyArray<{ id: string }>, after?: ReadonlyArray<{ id: string }>) =>
    !after || before.every(({ id }) => after.some((entry) => entry.id === id));
  return !keeps(agent.mcpServers, patch.mcpServers) || !keeps(agent.apiConnections, patch.apiConnections);
}

/** The Workspace models Admin Settings edits, with the installation they belong to. */
interface WorkspaceModelRows {
  workspaceId: string;
  chat?: WorkspaceModelDefault;
  image?: WorkspaceModelRole;
  coding?: WorkspaceModelRole;
}

interface WorkspaceModelChoice {
  model: string | null;
  effort: ModelEffort | null;
  revision: number;
}

function workspaceModelChoice(
  row: Pick<WorkspaceModelDefault, 'modelId' | 'effort' | 'revision'> | undefined,
): WorkspaceModelChoice {
  return { model: row?.modelId ?? null, effort: row?.effort ?? null, revision: row?.revision ?? 0 };
}

/** What an Agent runs, as Admin's Agent page reports it: its own pins, else the Workspace's. */
function effectiveAgentModels(
  model: string | undefined,
  modelEffort: ModelEffort | undefined,
  imageModel: string | undefined,
  workspace: WorkspaceModelRows | undefined,
): ManagementWorkspaceSnapshot['agents'][number]['effectiveModels'] {
  return {
    model: model ?? workspace?.chat?.modelId ?? null,
    modelSource: model ? 'pinned' : 'workspace_default',
    effort: (model ? modelEffort : workspace?.chat?.effort) ?? null,
    imageModel: imageModel ?? workspace?.image?.modelId ?? null,
    imageModelSource: imageModel ? 'pinned' : 'workspace_default',
  };
}

/** How a Workspace model change reads in a preview: the role's model, and its effort where it has one. */
function workspaceModelPreview(
  role: ModelRole,
  choice: Pick<WorkspaceModelChoice, 'model' | 'effort'>,
): Record<string, string | null> {
  if (role === 'image') return { defaultImageModel: choice.model };
  return role === 'chat'
    ? { defaultModel: choice.model, defaultModelEffort: choice.effort }
    : { defaultCodingModel: choice.model, defaultCodingModelEffort: choice.effort };
}

/** A Workspace model change at the revision it left, with its undo aimed there. */
function workspaceModelMutation(
  role: ModelRole,
  revision: number,
  prepared: ManagementPreparedItem,
): ImmediateMutation {
  const inverse = prepared.inverse;
  return {
    changed: [{ kind: 'workspace_model', id: role, revision }],
    ...(inverse?.kind === 'set_workspace_model' ? { inverse: { ...inverse, expectedRevision: revision } } : {}),
    resultingRevisions: { [`workspace_model:${role}`]: revision },
  };
}

function isModelRole(value: string): value is ModelRole {
  return (MODEL_ROLES as readonly string[]).includes(value);
}

function selfCapabilityHealth(
  agent: Pick<CustomAgentConfig, 'mcpServers' | 'apiConnections' | 'repositories'>,
  grants: AgentChannelGrant[],
  agentConnections: NonNullable<ManagementWorkspaceSnapshot['agents'][number]['connections']>,
): NonNullable<ManagementWorkspaceSnapshot['selfManagement']>['capabilityHealth'] {
  const mcpConnections = { ready: 0, pending: 0, failed: 0 };
  for (const connection of agent.mcpServers) mcpConnections[connection.lifecycleStatus] += 1;
  const apiConnections = { ready: 0, pending: 0, failed: 0 };
  for (const connection of agent.apiConnections) {
    apiConnections[connection.lifecycleStatus ?? 'ready'] += 1;
  }
  return {
    mcpConnections,
    apiConnections,
    // Serialized for compatibility; these counts now describe only the
    // connections permanently owned by this Agent.
    reusableConnections: {
      ready: agentConnections.filter(({ enabled, lifecycle }) =>
        enabled && lifecycle === 'ready').length,
      pending: agentConnections.filter(({ enabled, lifecycle }) =>
        enabled && lifecycle === 'pending').length,
      needsAttention: agentConnections.filter(({ enabled, lifecycle }) =>
        enabled && lifecycle === 'needs_attention').length,
      disabled: agentConnections.filter(({ enabled }) => !enabled).length,
    },
    repositories: {
      enabled: agent.repositories.filter(({ enabled }) => enabled).length,
      setupRequired: agent.repositories.filter(({ enabled, installationId }) =>
        enabled && installationId === null).length,
    },
    channelGrants: {
      active: grants.filter(({ status }) => status === 'active').length,
      pending: grants.filter(({ status }) => status === 'pending').length,
      needsAttention: grants.filter(({ status }) => status === 'needs_attention').length,
    },
  };
}

function managementConnectionProjection(
  account: ConnectionAccount,
  binding: AgentConnectionBinding,
  policy: ConnectionAccountPolicy,
): NonNullable<ManagementWorkspaceSnapshot['agents'][number]['connections']>[number] & {
  accountRevision: number;
  bindingAccountId: string;
  bindingRevision: number;
} {
  if (account.lifecycle === 'revoked') {
    throw new Error('Revoked connections cannot enter a management snapshot.');
  }
  const allowedCapabilities = policy.kind === 'managed'
    ? policy.allowedCapabilities
    : policy.kind === 'mcp'
      ? policy.allowedTools
      : policy.authMode === 'oauth'
        ? policy.oauthScopes ?? []
        : policy.allowedMethods;
  return {
    id: account.id,
    providerId: account.providerId,
    label: account.label,
    ...(account.purpose ? { purpose: account.purpose } : {}),
    ownerKind: account.ownerKind,
    lifecycle: account.lifecycle,
    enabled: binding.enabled,
    allowedCapabilities,
    ...(account.policy.kind !== 'managed' && account.policy.pendingKey && account.lifecycle !== 'ready'
      ? { savedKeyNotInUse: true as const }
      : {}),
    accountRevision: account.revision,
    bindingAccountId: binding.connectionAccountId,
    bindingRevision: Number.parseInt(createHash('sha256')
      .update(canonicalJson({
        providerId: binding.providerId,
        allowedCapabilities: [...binding.allowedCapabilities].sort(),
        resourceConstraints: binding.resourceConstraints,
        enabled: binding.enabled,
      }))
      .digest('hex')
      .slice(0, 12), 16),
  };
}

function isUserAgentScoped(actor: LiveManagementActor): actor is LiveManagementActor & {
  actingAgentId: string;
} {
  return Boolean(actor.actingAgentId && actor.actingAgentId !== CHICKPEA_AGENT_ID);
}

/** A Slack DM the actor is in. A web conversation is no place a schedule can post, so it is none. */
function slackDirectOrigin(
  actor: LiveManagementActor,
): Extract<ManagementOrigin, { kind: 'slack' }> | undefined {
  return actor.origin.kind === 'slack' && actor.origin.conversationKind === 'im' && !isWebOrigin(actor)
    ? actor.origin
    : undefined;
}

function isWebOrigin(actor: LiveManagementActor): boolean {
  return actor.origin.kind === 'slack' && isWebConversationId(actor.origin.channelId);
}

/** An actor with no Slack conversation of its own: its DM schedules post in the person's real DM. */
function reachesDmSchedulesByOwner(actor: LiveManagementActor): boolean {
  return actor.origin.kind === 'mcp' || isWebOrigin(actor);
}

function operationAgentScopeTarget(
  requestedAction: ChickpeaManagementHandoff['requestedAction'],
  agentId: string,
  target: ChickpeaManagementHandoff['target'] = { kind: 'agent', id: agentId },
): ActingAgentScopeTarget {
  return { scope: 'agent', agentId, requestedAction, target };
}

function operationAuthorityScopeTarget(
  operation: ManagementOperation,
): ActingAgentScopeTarget {
  return {
    scope: 'authority',
    requestedAction: operation.kind,
    target: handoffTargetForOperation(operation),
  };
}

function handoffTargetForOperation(
  operation: ManagementOperation,
): ChickpeaManagementHandoff['target'] {
  if (operation.kind === 'create_agent') {
    return { kind: 'agent', id: operation.agent.id };
  }
  if (operation.kind === 'update_agent' || operation.kind === 'delete_agent' ||
      operation.kind === 'archive_agent' || operation.kind === 'restore_agent' ||
      operation.kind === 'update_agent_memory' || operation.kind === 'disconnect_connection' ||
      operation.kind === 'remove_website_login' || operation.kind === 'set_agent_image_model') {
    return { kind: 'agent', id: operation.agentId };
  }
  if (operation.kind === 'set_workspace_model') {
    return { kind: 'workspace', id: operation.role };
  }
  if (operation.kind === 'put_channel') {
    return {
      kind: 'channel',
      id: channelKey(operation.channel.workspaceId, operation.channel.channelId),
    };
  }
  if (operation.kind === 'grant_agent_channel' || operation.kind === 'revoke_agent_channel') {
    return {
      kind: 'channel',
      id: channelKey(operation.workspaceId, operation.channelId),
    };
  }
  if (operation.kind === 'update_member') {
    return {
      kind: 'membership',
      id: operation.membershipId,
    };
  }
  if (operation.kind === 'admin_change') return { kind: 'workspace', id: operation.change.kind };
  if (operation.kind === 'remove_provider_credential') {
    return {
      kind: 'provider',
      id: operation.providerId,
    };
  }
  if (isRoutineOperation(operation)) {
    return {
      kind: 'routine',
      id: operation.routineId ?? channelKey(
        operation.workspaceId,
        'channelId' in operation ? operation.channelId ?? 'current_dm_thread' : 'current_dm_thread',
      ),
    };
  }
  if (operation.target.kind === 'provider_credential') {
    return {
      kind: 'provider',
      id: operation.target.providerId,
    };
  }
  return {
    kind: 'agent',
    id: operation.target.agentId ?? operation.target.agentClientRef ?? 'unresolved_agent',
  };
}

function chickpeaHandoff(
  actor: LiveManagementActor,
  requestedAction: ChickpeaManagementHandoff['requestedAction'],
  target: ChickpeaManagementHandoff['target'],
): ChickpeaManagementHandoff {
  if (!actor.actingAgentId || actor.actingAgentId === CHICKPEA_AGENT_ID) {
    throw new ManagementError('forbidden', 'The acting Agent handoff is unavailable.');
  }
  return {
    kind: 'chickpea_handoff',
    chickpeaAgentId: CHICKPEA_AGENT_ID,
    actingAgentId: actor.actingAgentId,
    requestedAction,
    target,
    instruction: 'Mention @Chickpea in this thread to continue.',
  };
}

function containsExpandedRepositories(
  before: CustomAgentConfig['repositories'],
  after: CustomAgentConfig['repositories'],
): boolean {
  return after.some((grant) => {
    if (!grant.enabled) return false;
    const prior = before.find((candidate) => candidate.fullName === grant.fullName &&
      candidate.accountLogin === grant.accountLogin);
    return !prior?.enabled || Boolean(grant.allRepos && !prior.allRepos);
  });
}

function containsExpandedMcp(
  before: CustomAgentConfig['mcpServers'],
  after: readonly ManagementMcpConnection[],
): boolean {
  return after.some((connection) => {
    if (!connection.enabled) return false;
    const prior = before.find(({ id }) => id === connection.id);
    return !prior?.enabled || mcpSecurityBoundaryChanged(prior, connection) ||
      !isSubset(connection.allowedTools, prior.allowedTools) ||
      !isSubset(scopeTokens(connection.oauthScope), scopeTokens(prior.oauthScope));
  });
}

function mcpSecurityBoundaryChanged(
  before: ManagementMcpConnection,
  after: ManagementMcpConnection,
): boolean {
  return !sameMcpServerUrl(before.url, after.url) ||
    before.transport !== after.transport ||
    before.authMode !== after.authMode ||
    canonicalJson([...before.headerNames].sort()) !== canonicalJson([...after.headerNames].sort());
}

function containsExpandedApi(
  before: CustomAgentConfig['apiConnections'],
  after: readonly ManagementApiConnection[],
): boolean {
  return after.some((connection) => {
    if (!connection.enabled) return false;
    const prior = before.find(({ id }) => id === connection.id);
    return !prior?.enabled || !isSubset(connection.allowedHosts, prior.allowedHosts) ||
      !isSubset(connection.pathPrefixes, prior.pathPrefixes) ||
      !isSubset(connection.allowedMethods, prior.allowedMethods);
  });
}

function isSubset(values: readonly string[], allowed: readonly string[]): boolean {
  const set = new Set(allowed);
  return values.every((value) => set.has(value));
}

function scopeTokens(scope?: string): string[] {
  return scope?.trim().split(/\s+/).filter(Boolean) ?? [];
}

function catalogConnectionScopes(preset: ConnectorCatalogPreset): string[] {
  if ('url' in preset && typeof preset.url === 'string' &&
      preset.auth?.kind === 'oauth') {
    return scopeTokens([preset.auth.scope, preset.auth.writeScope].filter(Boolean).join(' '));
  }
  if ('api' in preset) return [...preset.api.methods];
  return [];
}

function normalizeAgentIdentityName(name: string): string {
  return name.trim().toLowerCase();
}

function agentPatchMatches(agent: CustomAgentConfig, patch: ManagementAgentPatch): boolean {
  const before = { ...agent, revision: agent.revision - 1 };
  const expected = applyAgentPatch(before, projectManagementAgentPatch(before, patch, 'destination'));
  return canonicalJson(agent) === canonicalJson(expected);
}

function agentPatchWithConnectionIds(
  connections: AgentConnections,
  patch: ManagementAgentPatch,
): ManagementAgentPatch {
  const { mcpServers, apiConnections } = patch;
  return {
    ...patch,
    ...(mcpServers ? { mcpServers: withAgentConnectionIds(connections, 'mcp', mcpServers) } : {}),
    ...(apiConnections ? { apiConnections: withAgentConnectionIds(connections, 'api', apiConnections) } : {}),
  };
}

function requireAgentCredentialIncarnation(agent: CustomAgentConfig): string {
  if (!agent.credentialIncarnation) {
    throw new ManagementError('invalid_state', 'The Agent identity is unavailable.');
  }
  return agent.credentialIncarnation;
}

function assertAgentLeftSlack(agent: CustomAgentConfig, references: AgentReferenceSummary): void {
  const refusal = agentStillInSlackRefusal(agent, references);
  if (refusal) throw new ManagementError('invalid_request', refusal);
}

function withAgentCredentialRequirement(
  patch: ConfigAgentPatch,
  credentialIncarnation: string | undefined,
): ConfigAgentPatch {
  if (!credentialIncarnation) return patch;
  return {
    ...patch,
    credentialRequirements: {
      ...patch.credentialRequirements,
      agent: credentialIncarnation,
    },
  };
}

function preparedAgentId(operation: ManagementOperation): string | undefined {
  if (operation.kind === 'update_agent' || operation.kind === 'delete_agent' ||
      operation.kind === 'archive_agent' || operation.kind === 'restore_agent' ||
      operation.kind === 'update_agent_memory' || operation.kind === 'save_routine' ||
      operation.kind === 'reassign_routine_agent' || operation.kind === 'set_agent_image_model') {
    return operation.agentId;
  }
  if (operation.kind === 'grant_agent_channel' || operation.kind === 'revoke_agent_channel') {
    return operation.agentId;
  }
  if (operation.kind === 'request_setup' && operation.target.kind !== 'provider_credential') {
    return operation.target.agentId;
  }
  return undefined;
}

/** The Agent whose Channel reach this operation ends: archive, delete, or disable. */
function reachEndingAgentId(operation: ManagementOperation): string | undefined {
  if (operation.kind === 'archive_agent' || operation.kind === 'delete_agent') return operation.agentId;
  if (operation.kind === 'update_agent' && operation.patch.enabled === false) return operation.agentId;
  return undefined;
}

function assertPreparedAgentIdentity(
  reviewed: ManagementPreparedItem,
  current: ManagementPreparedItem,
): void {
  if (reviewed.agentCredentialIncarnation && current.agentCredentialIncarnation &&
      reviewed.agentCredentialIncarnation !== current.agentCredentialIncarnation) {
    throw new ManagementError('revision_conflict', 'The Agent identity changed. Review the change again.');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}


function assertBaseAgentCreationContract(operations: readonly ManagementOperation[]): void {
  for (const operation of operations) {
    const skills = operation.kind === 'create_agent'
      ? operation.agent.skills
      : operation.kind === 'update_agent'
        ? operation.patch.skills
        : undefined;
    if (skills?.some(({ name }) => name === 'agent-authoring')) {
      throw new ManagementError(
        'invalid_request',
        'The agent-authoring skill name is reserved by Chickpea.',
      );
    }
    if (operation.kind !== 'create_agent') continue;
    const reviewed = operation.agent.mcpServers.find(isMcpToolReviewRequired);
    if (reviewed) throw reviewedConnectorError(reviewed);
    if (operation.agent.mcpServers.length || operation.agent.apiConnections.length ||
        operation.agent.repositories.length) {
      throw new ManagementError(
        'base_agent_capabilities_require_setup',
        'Create the base Agent without connections or repositories, then add approved access separately.',
      );
    }
  }
}

/** Reviewed connectors are added in Admin, where a person reviews their tool access. */
function reviewedConnectorError(
  connection: Pick<CustomAgentConfig['mcpServers'][number], 'presetId' | 'url'>,
): AgentWriteRuleError {
  return isMetaAdsMcpConnection(connection)
    ? new MetaAdsCatalogSetupRequiredError()
    : new AgentWriteRuleError(REVIEWED_CONNECTOR_SETUP_MESSAGE);
}

const CREATION_CALL_KINDS: ReadonlySet<ManagementOperation['kind']> = new Set([
  'create_agent',
  'update_agent',
  'request_setup',
]);

/** A call that creates Agents may configure them, but Channel reach and schedules wait for a later call. */
function assertCreationCallScope(operations: readonly ManagementOperation[]): void {
  if (!operations.some(({ kind }) => kind === 'create_agent') ||
      operations.every(({ kind }) => CREATION_CALL_KINDS.has(kind))) return;
  throw new ManagementError(
    'base_agent_capabilities_require_setup',
    'A call that creates an Agent can also edit Agents and request setup. Add Channel reach, schedules, and other changes in a later call.',
  );
}

function withTrustedSlackOriginGrant(
  actor: LiveManagementActor,
  operations: readonly ManagementOperation[],
): ManagementOperation[] {
  const creation = operations.length === 1 && operations[0]?.kind === 'create_agent'
    ? operations[0]
    : undefined;
  if (!creation || actor.origin.kind !== 'slack' ||
      actor.origin.conversationKind !== 'channel') {
    return [...operations];
  }
  const preferredItemId = `${creation.itemId}_origin_channel_grant`;
  const itemId = preferredItemId.length <= 128 && preferredItemId !== creation.itemId
    ? preferredItemId
    : 'origin_channel_grant';
  return [
    creation,
    {
      itemId,
      dependsOn: [creation.itemId],
      kind: 'grant_agent_channel',
      workspaceId: actor.origin.workspaceId,
      channelId: actor.origin.channelId,
      agentId: creation.agent.id,
      expectedRevision: 0,
    },
  ];
}

function isTrustedSlackOriginGrant(
  actor: LiveManagementActor,
  operations: readonly ManagementOperation[],
  operation: ManagementOperation,
): boolean {
  const creation = operations[0];
  const grant = operations[1];
  if (operations.length !== 2 || creation?.kind !== 'create_agent' ||
      grant?.kind !== 'grant_agent_channel' || operation.itemId !== grant.itemId) {
    return false;
  }
  const expected = withTrustedSlackOriginGrant(actor, [creation])[1];
  return expected?.kind === 'grant_agent_channel' &&
    canonicalJson(grant) === canonicalJson(expected);
}

function managementPreviewTarget(operation: ManagementOperation): string {
  if (operation.kind === 'create_agent') return `agent:${operation.agent.id}`;
  if (operation.kind === 'disconnect_connection') return `connection:${operation.agentId}:${operation.connectionId}`;
  if (operation.kind === 'remove_website_login') return `website_login:${operation.agentId}:${operation.loginId}`;
  if (operation.kind === 'update_agent' || operation.kind === 'delete_agent' ||
      operation.kind === 'archive_agent' || operation.kind === 'restore_agent' ||
      operation.kind === 'update_agent_memory' ||
      operation.kind === 'set_agent_image_model') return `agent:${operation.agentId}`;
  if (operation.kind === 'set_workspace_model') return `workspace_model:${operation.role}`;
  if (operation.kind === 'put_channel') {
    return `channel:${channelKey(operation.channel.workspaceId, operation.channel.channelId)}`;
  }
  if (operation.kind === 'grant_agent_channel' || operation.kind === 'revoke_agent_channel') {
    const agentId = operation.kind === 'grant_agent_channel'
      ? operation.agentId ?? operation.agentClientRef ?? 'unresolved'
      : operation.agentId;
    return `channel_grant:${grantKey(
      operation.workspaceId,
      operation.channelId,
      agentId,
    )}`;
  }
  if (operation.kind === 'update_member') return `membership:${operation.membershipId}`;
  if (operation.kind === 'admin_change') return `workspace:${operation.change.kind}`;
  if (operation.kind === 'remove_provider_credential') return `provider:${operation.providerId}`;
  if (isRoutineOperation(operation)) {
    return `routine:${operation.routineId ?? `${operation.workspaceId}:${'channelId' in operation ? operation.channelId : 'current_dm_thread'}`}`;
  }
  return operation.target.kind === 'provider_credential'
    ? `provider:${operation.target.providerId}`
    : `agent:${operation.target.agentId ?? operation.target.agentClientRef ?? 'unresolved'}`;
}

function routinePreview(
  routine: RoutineDefinition,
  agentName?: string,
  channelLabel?: string,
): Record<string, unknown> {
  return {
    name: routine.name,
    ...(agentName ? { ownerAgent: agentName } : {}),
    description: routine.description,
    taskText: routine.taskText,
    schedule: routine.triggerKind === 'once'
      ? `Once at ${formatRoutineLocalDateTime(routine.scheduleInput)}`
      : routine.scheduleInput,
    timezone: routine.timezone,
    destination: routine.destination.kind === 'direct_thread'
      ? 'Current DM thread'
      : channelDestination(Boolean(routine.destination.threadTs), channelLabel),
    delivery: routine.outputPolicy === 'post_on_change' ? 'Only when results change' : 'Always post',
  };
}

function routineOperationPreview(
  operation: Extract<ManagementOperation, { kind: 'save_routine' }>,
  agentName: string | undefined,
  existing: RoutineDefinition | undefined,
  channelLabel: string | undefined,
): Record<string, unknown> {
  const direct = operation.destination?.kind === 'current_dm_thread' ||
    operation.destination?.kind === 'initiator_dm' ||
    existing?.destination.kind === 'direct_thread';
  return {
    name: operation.name,
    ...(agentName ? { ownerAgent: agentName } : {}),
    description: operation.description,
    taskText: operation.taskText,
    schedule: operation.schedule.kind === 'preserve'
      ? existing ? routinePreview(existing).schedule : 'Unchanged schedule'
      : operation.schedule.kind === 'once'
      ? `Once at ${formatRoutineLocalDateTime(operation.schedule.localDateTime)}`
      : operation.schedule.kind === 'in'
        ? `Once, ${operation.schedule.minutes} minute${operation.schedule.minutes === 1 ? '' : 's'} from now`
        : operation.schedule.expression,
    timezone: operation.timezone,
    destination: operation.destination?.kind === 'initiator_dm'
      ? 'A new thread in your DM'
      : direct
      ? 'Current DM thread'
      : channelDestination(
          operation.destination?.kind === 'current_channel_thread' || Boolean(existing?.destination.threadTs),
          channelLabel,
        ),
    delivery: operation.outputPolicy === 'post_on_change' ? 'Only when results change' : 'Always post',
  };
}

/** The first message of a DM schedule's thread, which its Agent posts. */
function scheduleThreadOpening(name: string): string {
  return `I'll post *${escapeSlackControlCharacters(name)}* in this thread when it runs.`;
}

/** Where a Channel routine posts, by the Channel's name; never its Slack ID. */
function channelDestination(savedThread: boolean, channelLabel: string | undefined): string {
  const channel = channelLabel ? `#${channelLabel.replace(/^#/, '')}` : 'a Slack Channel';
  return `${savedThread ? 'Saved thread in' : 'New messages in'} ${channel}`;
}

/**
 * One stored proposal row holds the operations and the preview together
 * (management_change_set_proposals), and a Durable Object SQLite row is capped
 * at 2 MB. 1.5 MiB leaves room for the result written on completion.
 */
const MAX_CHANGE_SET_PROPOSAL_BYTES = 1536 * 1024;

function boundedChangeSetPreview(
  preview: ManagementChangeSetRecordPreview,
  operations: readonly ManagementOperation[],
  skillSourceUrl: string | undefined,
): ManagementChangeSetRecordPreview {
  const stored = Buffer.byteLength(JSON.stringify(operations), 'utf8')
    + Buffer.byteLength(JSON.stringify(preview), 'utf8');
  if (stored > MAX_CHANGE_SET_PROPOSAL_BYTES) {
    throw new ManagementError(
      'invalid_request',
      'The reviewed change diff is too large. Split it into smaller proposals.',
    );
  }
  if (!changeSetAccessFits(preview, SLACK_PRESENTATION_DIALECT, skillSourceUrl) ||
      !changeSetAccessFits(preview, MARKDOWN_PRESENTATION_DIALECT, skillSourceUrl)) {
    throw new ManagementError(
      'invalid_request',
      'The access this proposal grants is too long to show in one preview. Split it into smaller proposals.',
    );
  }
  return preview;
}

function changeSetPreparedItem(
  proposal: ManagementChangeSetProposalRecord,
  operation: ManagementOperation,
): ManagementPreparedItem {
  const change = proposal.preview.changes.find(({ itemId }) => itemId === operation.itemId);
  if (!change || change.operationKind !== operation.kind) {
    throw new ManagementError('proposal_stale', 'The reviewed change preview is unavailable.');
  }
  const agentId = preparedAgentId(operation);
  const creatingChange = agentId
    ? proposal.preview.changes.find((candidate) =>
        candidate.operationKind === 'create_agent' &&
        candidate.target === `agent:${agentId}` &&
        operation.dependsOn?.includes(candidate.itemId))
    : undefined;
  const creationIncarnation = isRecord(creatingChange?.after) &&
      typeof creatingChange.after.credentialIncarnation === 'string'
    ? creatingChange.after.credentialIncarnation
    : undefined;
  const agentCredentialIncarnation = change.agentCredentialIncarnation ?? creationIncarnation;
  return {
    itemId: operation.itemId,
    operation,
    ...(agentCredentialIncarnation ? { agentCredentialIncarnation } : {}),
    ...('before' in change ? { before: change.before } : {}),
    ...('after' in change ? { intendedAfter: change.after } : {}),
  };
}

function canExecuteImmediately(operation: ManagementOperation): boolean {
  return operation.kind === 'create_agent' ||
    (operation.kind === 'update_agent' && operation.patch.enabled !== false) ||
    operation.kind === 'put_channel' || operation.kind === 'grant_agent_channel' ||
    operation.kind === 'revoke_agent_channel' || operation.kind === 'update_agent_memory' ||
    operation.kind === 'save_routine' || operation.kind === 'control_routine' ||
    operation.kind === 'run_routine' || operation.kind === 'set_workspace_model' ||
    operation.kind === 'set_agent_image_model';
}

function agentImageInverse(prepared: ManagementPreparedItem): AgentImageInverse | undefined {
  return prepared.inverse?.kind === 'set_agent_image_model' ? prepared.inverse : undefined;
}

function invalidatesChangeSetProposal(error: unknown): boolean {
  return error instanceof ChickpeaHandoffRequired || error instanceof ManagementError;
}

function publicChangeSetProposal(
  proposal: ManagementChangeSetProposalRecord,
): ProposeWorkspaceChangesResult {
  const preview = publicChangeSetPreview(proposal.preview);
  return {
    proposalId: proposal.proposalId,
    status: 'pending',
    digest: proposal.digest,
    guide: {
      version: AGENT_AUTHORING_GUIDE_VERSION,
      uri: AGENT_AUTHORING_GUIDE_URI,
      digest: AGENT_AUTHORING_GUIDE_DIGEST,
    },
    preview,
    presentation: {
      slack: formatSlackChangeSetProposal(preview),
      markdown: formatMarkdownChangeSetProposal(preview),
    },
  };
}

function publicChangeSetPreview(
  preview: ManagementChangeSetRecordPreview,
): ManagementChangeSetPreview {
  return {
    summary: preview.summary,
    ...(preview.publicDocRead ? { publicDocRead: true } : {}),
    changes: preview.changes.map((change) => ({
      itemId: change.itemId,
      operationKind: change.operationKind,
      target: change.target,
      ...('before' in change ? { before: scrubPrivatePreviewValue(change.before) } : {}),
      ...('after' in change ? { after: scrubPrivatePreviewValue(change.after) } : {}),
      ...(change.statement ? { statement: change.statement } : {}),
    })),
    missingSetup: preview.missingSetup.map((setup) => ({ ...setup })),
  };
}

function scrubPrivatePreviewValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubPrivatePreviewValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, nested]) =>
    key === 'credentialIncarnation' || key === 'credentialRef'
      ? []
      : [[key, scrubPrivatePreviewValue(nested)]]));
}

function capabilityDigest(capability: string): string {
  return createHash('sha256').update(capability).digest('base64url');
}

function agentLabel(agent: Pick<CustomAgentConfig, 'name' | 'slackPresence'>): ManagementAgentLabel {
  const handle = agent.slackPresence?.normalizedHandle || agent.slackPresence?.requestedHandle;
  return handle ? { name: agent.name, handle } : { name: agent.name };
}

function providerRevision(source: ManagedProviderSource): number {
  if (source === 'stored') return 1;
  if (source === 'env') return 2;
  return 0;
}

function memoryMutation(memory: AgentMemory, inverse?: ManagementOperation): ImmediateMutation {
  return {
    changed: [{ kind: 'memory', id: memory.agentId, revision: memory.revision }],
    ...(inverse ? { inverse } : {}),
    resultingRevisions: { [`memory:${memory.agentId}`]: memory.revision },
  };
}

/** A reissued setup is the link the person asked for, never the form again. */
function linkSetupTarget({ form: _form, ...target }: ManagementSetupTarget): ManagementSetupTarget {
  return target;
}

/**
 * A connection's key page and Add key form check a new key before it replaces
 * a working one, and save nothing when it fails (completeFormAction). So does
 * a client-credentials app's page: a new secret replaces the working one only
 * once its token reads the API. A person's sign-in on the same action
 * replaces its working sign-in when it starts (replacementKind's `signsIn`).
 */
function checksKeyBeforeReplacing(action: ManagementSetupRecord['action']): boolean {
  return action === 'api_credential' || action === 'mcp_credentials' || action === 'api_oauth_custom';
}

/**
 * A custom API sign-in's setup: its own action, so Google's page never
 * writes a Google app over its record (U8-1 follow-up 1). Its page takes the
 * person's app: for client credentials, Chickpea gets the token with it; for
 * an authorization code, the person then signs in with it.
 */
function customSignInSetupTarget(
  account: ConnectionAccount,
  target: Omit<ManagementSetupTarget, 'provider'>,
  checkPath: string | undefined,
): { action: 'api_oauth_custom'; target: ManagementSetupTarget; scopes: string[]; signsIn?: true } {
  const { policy } = account;
  if (policy.kind !== 'api') throw new ManagementError('invalid_request', 'Only a custom API signs in with its own OAuth server.');
  return {
    action: 'api_oauth_custom',
    target: {
      ...target,
      provider: policy.presetId ?? account.label,
      formFields: ['clientId', 'clientSecret'],
      ...(checkPath === undefined ? {} : { checkPath }),
    },
    scopes: [...policy.oauthScopes ?? []],
    ...(customSignInGrant(policy) === 'authorization_code' ? { signsIn: true as const } : {}),
  };
}

/**
 * How a setup replaces a working credential: a key page checks the new key
 * first; a step-up sign-in keeps the current sign-in until the new one lands
 * (setup-routes.ts `keepsSignInUntilDone`), and is reviewed unless a refusal
 * the server sent named what it adds; anything else replaces it outright.
 */
function replacementKind(
  { action, stepUp, signsIn }: { action: ManagementSetupRecord['action']; stepUp?: 'challenged' | 'unchallenged'; signsIn?: true },
): 'checked_key' | 'scope_step_up' | 'unchallenged_scope_step_up' | 'credential' {
  if (signsIn) return 'credential';
  if (checksKeyBeforeReplacing(action)) return 'checked_key';
  if (action !== 'mcp_oauth' || stepUp === undefined) return 'credential';
  return stepUp === 'challenged' ? 'scope_step_up' : 'unchallenged_scope_step_up';
}

/**
 * The Add key card names the Agent of the thread and is posted under its
 * reply, so it asks only for that Agent's own connection keys; a setup for
 * another Agent's connection keeps its link. So does a server whose URL is
 * its secret: the person pastes that URL only on Chickpea's page.
 */
function asksKeyInSlackForm(
  actor: LiveManagementActor,
  { action, target }: Pick<ManagementSetupRecord, 'action' | 'target'>,
): boolean {
  const { origin } = actor;
  return origin.kind === 'slack' && Boolean(origin.agentId) && origin.agentId === target.agentId &&
    (origin.conversationKind === 'channel' || origin.conversationKind === 'im') &&
    (action === 'api_credential' || action === 'mcp_credentials') && !target.formFields?.includes('server_url');
}

export function deferredSetupOf(
  operation: Extract<ManagementOperation, { kind: 'request_setup' }>,
  { record, delivery }: IssuedSetup,
): ManagementDeferredSetup {
  const { itemId } = operation;
  const label = record.target.targetLabel;
  const named = 'connectionId' in operation.target ? { connectionId: operation.target.connectionId } : {};
  return delivery.kind === 'link'
    ? { kind: 'issued', itemId, label, setupUrl: delivery.url, ...named }
    : { kind: 'form', itemId, label, ...named };
}

function setupDelivery({ record, delivery }: IssuedSetup): Pick<ManagementItemOutcome, 'setupUrl' | 'instruction'> {
  return delivery.kind === 'link'
    ? { setupUrl: delivery.url, ...setupWakeInstruction(record) }
    : { instruction: delivery.instruction };
}

/**
 * A setup link whose completion wakes this Agent (setupWakeAgent) says it
 * will carry on by itself, never that the person should come back. Any other
 * connection link, such as one a coding agent asked for over MCP, says to
 * wait for the person before testing: until then there is no key to test.
 */
function setupWakeInstruction(setup: ManagementSetupRecord): { instruction?: string } {
  if (setupWakeAgent(setup)) {
    return { instruction: 'Give the person this link. When they finish it, Chickpea starts your next turn in this thread with a note saying so, and you test the connection with a real read and carry on with their request. Tell them you will continue as soon as they finish; do not ask them to message you or ask again when they are done.' };
  }
  return isConnectionSetup(setup)
    ? { instruction: 'Give the person this link. Test the connection only after they finish it: get_operation with this setupOperationId reports status completed.' }
    : {};
}

const SETUP_LINK_ON_APPROVAL = 'The person gets this setup with the receipt when they approve the change set: an Add key button for a key asked for in Slack, else a setup link. Tell them it follows their approval, and do not prepare it yourself.';
const CHANGE_AFTER_APPROVAL = 'This change conflicts with the pending change set. Make it in a new request after the person approves that one.';
const SAVED_KEY_INSTRUCTION = 'The key is saved and the connection is ready. Tell the person the connection name, where its requests go (sendsKeyTo), what it may do (allowedMethods), and that a test request with the key worked. Then make one real read with connection_request, such as a short list, and show a brief sample; when connection_request is not available in this turn, say they can ask for one in their next message. Never repeat the key.';
const SAVED_MCP_KEY_INSTRUCTION = 'The key is saved and the connection is ready: Chickpea listed the server\'s tools with it. Tell the person the connection name, where its key goes (sendsKeyTo), and the tools it gave you, from check.tools in a short list (check.toolsTotal counts them all). You can use them from the person\'s next message, not in this turn, so offer to try one then. Never repeat the key.';

const SLACK_SETUP_APPROVAL_UNAVAILABLE = 'Replacing saved credentials needs an approval Slack cannot collect for a setup link. Ask the person to replace them from Admin.';

const STEP_UP_NEEDS_OWN_APPROVAL = 'This sign-in link adds a permission no refusal from the server named, so the person approves it on its own card, apart from other changes. Send this request_setup again, alone in its call, after the other changes are settled.';

/**
 * A later operation a change set can't hold: a setup request, whose link the
 * approval issues, and an edit of an Agent the set itself creates, whose
 * revision exists only once the set applies.
 */
function waitingOnApproval(operation: ManagementOperation): ManagementItemOutcome | undefined {
  if (operation.kind === 'request_setup') {
    return waitingOutcome(operation, 'setup_after_approval', SETUP_LINK_ON_APPROVAL);
  }
  if (editsAgentCreatedLater(operation)) {
    return waitingOutcome(operation, 'revision_conflict', CHANGE_AFTER_APPROVAL);
  }
  return undefined;
}

/** An operation a Slack change set leaves for after the person's approval. */
function waitingOutcome(
  operation: ManagementOperation,
  code: string,
  instruction: string,
): ManagementItemOutcome {
  return { itemId: operation.itemId, operationKind: operation.kind, disposition: 'skipped', code, instruction };
}

/**
 * A Slack turn no message of the person's started: another Agent's ask, which
 * carries no requester text (every person's turn carries their message, even
 * an empty one, and a file alone is read as the host's request to inspect
 * it), or Chickpea's note that a setup finished or that the person approved
 * the Agent's change. Its writes wait for the person. The Slack seams decide
 * with this same check, on the origin `slackManagementOrigin` gives the
 * service.
 */
export function startedWithoutPerson(actor: Pick<ManagementActorContext, 'origin'>): boolean {
  return actor.origin.kind === 'slack' &&
    (actor.origin.requestText === undefined || actor.origin.requestTextSource === 'setup' ||
      actor.origin.requestTextSource === 'approval');
}

export function slackManagementOrigin(
  signal: SlackManagementIdentity,
): Extract<ManagementOrigin, { kind: 'slack' }> {
  // A scheduled run answers no message and nobody typed its request.
  if ('origin' in signal) {
    return {
      kind: 'slack',
      workspaceId: signal.workspaceId,
      channelId: signal.channelId,
      threadTs: signal.threadTs,
      conversationKind: signal.conversationKind,
      agentId: signal.agentId,
    };
  }
  return {
    kind: 'slack',
    workspaceId: signal.workspaceId,
    channelId: signal.channelId,
    threadTs: signal.threadTs,
    messageTs: signal.messageTs,
    eventId: signal.eventId,
    ...(signal.requesterText === undefined ? {} : { requestText: signal.requesterText }),
    ...(signal.requesterTextSource ? { requestTextSource: signal.requesterTextSource } : {}),
    ...(signal.conversationKind ? { conversationKind: signal.conversationKind } : {}),
    ...(signal.publicDocRead ? { publicDocRead: true } : {}),
    ...(signal.attachmentFileIds ? { attachmentFileIds: signal.attachmentFileIds } : {}),
    agentId: signal.agentId,
  };
}

function routineMutation(routine: RoutineDefinition): ImmediateMutation {
  return {
    changed: [{ kind: 'routine', id: routine.id, revision: routine.version }],
    resultingRevisions: { [`routine:${routine.id}`]: routine.version },
  };
}

async function queueAppliedPrivateDmRoutineAcknowledgement(
  management: ManagementStore,
  actor: LiveManagementActor,
  operations: ManagementOperation[],
  result: ManagementApplyResult,
  at: number,
): Promise<void> {
  const origin = actor.origin;
  if (origin.kind !== 'slack' || origin.conversationKind !== 'im') return;
  const appliedRoutineItems = new Set(result.outcomes
    .filter(({ operationKind, disposition }) =>
      operationKind === 'save_routine' && disposition === 'applied')
    .map(({ itemId }) => itemId));
  if (!operations.some(({ kind, itemId }) =>
    kind === 'save_routine' && appliedRoutineItems.has(itemId))) return;
  if (!origin.messageTs) {
    console.warn(
      '[chickpea:management] private schedule acknowledgement skipped: origin message coordinate missing',
    );
    return;
  }

  const coordinateDigest = createHash('sha256')
    .update(`${result.operationId}\0${origin.workspaceId}\0${origin.channelId}\0${origin.messageTs}`)
    .digest('hex')
    .slice(0, 32);
  try {
    await management.putOutbox({
      outboxId: `routine_ack_${coordinateDigest}`,
      operationId: result.operationId,
      destination: {
        kind: 'reaction',
        workspaceId: origin.workspaceId,
        channelId: origin.channelId,
        messageTs: origin.messageTs,
      },
      receipt: { kind: 'routine_saved_reaction', emojiName: 'white_check_mark' },
      status: 'pending',
      attempts: 0,
      nextAttemptAt: at,
      createdAt: at,
      updatedAt: at,
    });
  } catch {
    // The schedule is already durably saved. Keep that result truthful while
    // leaving a safe operational signal for the acknowledgement failure.
    console.error('[chickpea] Failed to queue private schedule acknowledgement');
  }
}

/** Markdown readers want the literal characters, not Slack mrkdwn escapes. */
function plainPresentationText(value: string): string {
  return value;
}

type PresentationEscape = (value: string) => string;

function formatSkillImportReceipt(
  metadata: { name: string; replacedExisting: boolean; omittedPaths?: string[]; warnings?: string[] },
  agentName: string,
  undoAvailable: boolean,
  enabled: boolean,
  escape: PresentationEscape,
): string {
  const partial = Boolean(metadata.omittedPaths?.length || metadata.warnings?.length);
  const headline = partial
    ? `Instructions ${metadata.replacedExisting ? 'replaced' : 'imported'} for skill \`${escape(metadata.name)}\``
    : `${metadata.replacedExisting ? 'Replaced' : 'Installed'} skill \`${escape(metadata.name)}\``;
  const state = enabled ? 'It’s active from the next message.' : 'It’s still turned off. Turn it on in Admin to use it.';
  return `${headline} on ${escape(agentName)}. ${state}${formatSkillImportDisclosures(metadata, escape)}${undoAvailable ? ' You can undo this change.' : ''}`;
}

function skillImportReceiptPresentation(
  metadata: { name: string; replacedExisting: boolean; omittedPaths?: string[]; warnings?: string[] },
  agentName: string,
  undoAvailable: boolean,
  enabled: boolean,
): ManagementPresentation {
  return {
    slack: formatSkillImportReceipt(
      metadata,
      agentName,
      undoAvailable,
      enabled,
      escapeSlackControlCharacters,
    ),
    markdown: formatSkillImportReceipt(
      metadata,
      agentName,
      undoAvailable,
      enabled,
      plainPresentationText,
    ),
  };
}

function skillAlreadyInstalledPresentation(
  skillName: string,
  agentName: string,
  partial: boolean,
  metadata: { omittedPaths?: string[]; warnings?: string[] },
  enabled: boolean,
): ManagementPresentation {
  const text = (escape: PresentationEscape) =>
    `${partial ? 'Instructions for skill' : 'Skill'} \`${escape(skillName)}\` ${
      partial ? 'are' : 'is'
    } already installed on ${
      escape(agentName)
    }.${enabled ? '' : ' It’s turned off. Turn it on in Admin to use it.'} No changes were made.${formatSkillImportDisclosures(metadata, escape)}`;
  return {
    slack: text(escapeSlackControlCharacters),
    markdown: text(plainPresentationText),
  };
}

function duplicateAgentIdentityText(
  projected: ReadonlyArray<{ name: string; handle: string }>,
  escape: PresentationEscape,
): string {
  return projected.length === 1
    ? `An editable Agent already matches this identity: ${
      escape(projected[0]!.name)
    } (@${projected[0]!.handle}). Ask whether to use it or create a distinct Agent.`
    : `${projected.length} editable Agents already match this identity. Ask which existing Agent to use or whether to create a distinct Agent.`;
}

function formatSkillImportDisclosures(
  metadata: { omittedPaths?: string[]; warnings?: string[] },
  escape: PresentationEscape,
): string {
  const omitted = metadata.omittedPaths?.length
    ? ` Supporting files omitted: ${escape(describeSkillPaths(metadata.omittedPaths))}.` : '';
  const warnings = metadata.warnings?.length ? ` ${escape(metadata.warnings.join(' '))}` : '';
  return `${omitted}${warnings}`;
}

function skillImportMetadata(
  skill: SkillResolution['skills'][number],
  replacedExisting: boolean,
) {
  return {
    sourceUrl: skill.sourceUrl,
    path: skill.path,
    name: skill.name,
    description: skill.description,
    replacedExisting,
    ...(skill.inspection ? { omittedPaths: skill.inspection.auxiliaryPaths, warnings: skill.inspection.warnings } : {}),
  };
}

interface ReversibleSkillChange {
  kind: 'enable' | 'disable' | 'remove';
  name: string;
}

function reversibleLocalSkillChange(
  current: CustomAgentConfig,
  patch: ManagementAgentPatch,
): ReversibleSkillChange | undefined {
  const fields = Object.keys(patch);
  if (fields.length !== 1 || fields[0] !== 'skills' || !patch.skills) return undefined;
  const before = current.skills;
  const after = patch.skills;

  if (before.length === after.length) {
    const changedIndexes = before.flatMap((skill, index) =>
      canonicalJson(skill) === canonicalJson(after[index]) ? [] : [index]);
    if (changedIndexes.length !== 1) return undefined;
    const index = changedIndexes[0]!;
    const previous = before[index]!;
    const next = after[index]!;
    if (previous.enabled === next.enabled ||
        canonicalJson({ ...previous, enabled: next.enabled }) !== canonicalJson(next)) {
      return undefined;
    }
    return { kind: next.enabled ? 'enable' : 'disable', name: next.name };
  }

  if (before.length !== after.length + 1) return undefined;
  for (let removedIndex = 0; removedIndex < before.length; removedIndex += 1) {
    const retained = before.filter((_, index) => index !== removedIndex);
    if (canonicalJson(retained) === canonicalJson(after)) {
      return { kind: 'remove', name: before[removedIndex]!.name };
    }
  }
  return undefined;
}

function skillActionChange(
  agent: CustomAgentConfig,
  action: ManageAgentSkillAction,
  skillName: string,
):
  | { kind: 'change'; operation: Extract<ManagementOperation, { kind: 'update_agent' }> }
  | { kind: 'missing' | 'already_set' } {
  const skillIndex = agent.skills.findIndex(({ name }) => name === skillName);
  if (skillIndex < 0) return { kind: 'missing' };
  if (action !== 'remove' && agent.skills[skillIndex]!.enabled === (action === 'enable')) {
    return { kind: 'already_set' };
  }
  const skills = action === 'remove'
    ? agent.skills.filter((_, index) => index !== skillIndex)
    : agent.skills.map((skill, index) => index === skillIndex ? { ...skill, enabled: action === 'enable' } : skill);
  return {
    kind: 'change',
    operation: {
      itemId: `skill-${action}`,
      kind: 'update_agent',
      agentId: agent.id,
      expectedRevision: agent.revision,
      patch: { skills },
    },
  };
}

function explicitRequesterSkillChange(
  requestText: string | undefined,
  systemSlackRoute: boolean,
  change: ReversibleSkillChange,
  context: {
    targetAgentName: string;
    installedSkillNames: readonly string[];
    editableAgentNames: readonly string[];
  },
): boolean {
  if (!requestText) return false;
  const request = normalizedRequesterText(requestText.replace(/\r?\n/g, ';'));
  const actionText = maskExactWord(
    maskExactWord(request, change.name),
    context.targetAgentName,
  );
  const mutations = actionText.match(
    /\b(?:enable|disable|remove|delete|uninstall|turn on|turn off)\b/g,
  ) ?? [];
  if (mutations.length !== 1 ||
      /\b(?:actually\s+no|i\s+disagree|changed my mind|never mind|nevermind)\b/.test(request)) {
    return false;
  }
  const clauses = [...request.matchAll(/([^.!?;,\n]+)([.!?;,\n]+|$)/g)]
    .map((match) => ({ text: match[1]!.trim(), terminator: match[2] ?? '' }))
    .filter(({ text }) => Boolean(text));
  const commandClauses = clauses.filter(({ text }) =>
    !/^(?:hi|hello|hey|please|thanks|thank you|ty|cheers|appreciate it|much appreciated|that(?:'s| is) all)$/.test(text));
  if (commandClauses.length !== 1) return false;
  const action = change.kind === 'enable'
    ? /\b(?:enable|turn on)\b/
    : change.kind === 'disable'
    ? /\b(?:disable|turn off)\b/
    : /\b(?:remove|delete|uninstall)\b/;
  return commandClauses.some(({ text: clause, terminator }) => {
    const match = action.exec(clause);
    if (!match) return false;
    const skill = wordMatch(clause, change.name);
    if (!skill || skill.index <= match.index || !uniquelyNamesValue(
      clause,
      change.name,
      context.installedSkillNames,
    )) return false;
    const prefix = clause.slice(0, match.index).trim();
    const between = clause.slice(match.index + match[0].length, skill.index).trim();
    const suffix = clause.slice(skill.index + skill[0].length).trim();
    const politeRequest = /^(?:(?:please|kindly)\s+)?(?:can|could|would|will)\s+you(?:\s+please)?(?:\s+just)?$/.test(prefix);
    const politeImperative = /^(?:please|kindly)(?:\s+just)?$/.test(prefix);
    const explicitCommand = /^(?:|just)$/.test(prefix) || politeImperative ||
      politeRequest ||
      /^(?:i\s+(?:want|need)\s+you\s+to|i(?:'d|\s+would)\s+like\s+you\s+to)$/.test(prefix) ||
      /^(?:(?:please|kindly)\s+)?go\s+ahead\s+and$/.test(prefix);
    const targetNamed = systemSlackRoute
      ? uniquelyNamesValue(
          clause,
          context.targetAgentName,
          context.editableAgentNames,
        )
      : true;
    return explicitCommand && (!terminator.includes('?') || politeRequest || politeImperative) &&
      targetNamed && /^(?:|the|my)$/.test(between) &&
      exactSkillChangeSuffix(suffix, context.targetAgentName, systemSlackRoute);
  });
}

function exactSkillChangeSuffix(
  suffix: string,
  targetAgentName: string,
  targetRequired: boolean,
): boolean {
  const escapedTarget = targetAgentName.toLowerCase()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const courtesyTail = '(?:\\s+(?:please|now|right now|for me))*';
  const spacedSuffix = suffix ? ` ${suffix}` : '';
  if (targetRequired) {
    return new RegExp(
      `^(?:\\s+skill)?\\s+(?:from|on|for)\\s+${escapedTarget}${courtesyTail}$`,
    ).test(spacedSuffix);
  }
  return new RegExp(
    `^(?:\\s+skill)?(?:\\s+(?:from|on|for)\\s+${escapedTarget})?${courtesyTail}$`,
  ).test(spacedSuffix);
}

function slackCommandAddress(
  installation: Pick<WorkspaceInstallation, 'botUserId'> | undefined,
  agent: Pick<CustomAgentConfig, 'slackPresence'> | undefined,
): SlackCommandAddress {
  // An Agent with its own live Slack app is mentioned as that app's bot.
  const botUserId = agentAppIsLive(agent?.slackPresence)
    ? agent.slackPresence.app.botUserId
    : installation?.botUserId;
  return {
    ...(botUserId ? { botUserId } : {}),
    ...(agent?.slackPresence?.userGroupId ? { agentUserGroupId: agent.slackPresence.userGroupId } : {}),
  };
}

/**
 * The person's Slack message without the routed Agent's leading mention, when
 * the message is addressed to that Agent. A message that mentions anyone else
 * is addressed to them, so no explicit-command check reads it, and text with
 * any requestTextSource is the host's, such as a click's, never one the person typed.
 */
function requestAddressedHere(actor: LiveManagementActor): string | undefined {
  const { origin } = actor;
  if (origin.kind !== 'slack' || !origin.requestText || origin.requestTextSource !== undefined) {
    return undefined;
  }
  return addressedRequestText(origin.requestText, actor.commandAddress);
}

/** A person's message without the routed Agent's leading mention; undefined when it mentions anyone else. */
export function addressedRequestText(text: string, address: LiveManagementActor['commandAddress']): string | undefined {
  const stripped = stripResolvedSlackCommandAddress(text, address);
  return /<[@!][^>]*>/.test(stripped) ? undefined : stripped;
}

function requesterExplicitlyRequestsUndo(requestText: string | undefined): boolean {
  if (!requestText) return false;
  return normalizedRequesterText(requestText)
    .split(/(?:[.!?;,\n]|\b(?:and|then|but)\b)+/)
    .some((clause) => /^(?:please )?undo\b/.test(clause.trim()));
}

/** An authenticated MCP call is the person's typed command; Slack proves it from their message. */
function assertExplicitSkillImportRequest(
  actor: LiveManagementActor,
  input: ImportSkillInput,
): void {
  if (actor.origin.kind === 'mcp') return;
  const requestText = requestAddressedHere(actor);
  if (!requestText || !requesterTextContainsExactSource(requestText, input.source)) {
    throw new ManagementError(
      'invalid_request',
      'Immediate skill import requires the exact GitHub source in a message the requester typed to this Agent. No change was made.',
    );
  }
}

function explicitSkillReplacementRequest(
  requestText: string | undefined,
  skill: SkillResolution['skills'][number],
): boolean {
  if (!requestText) return false;
  const expected = normalizedRequesterText(`replace ${skill.name} from ${skill.sourceUrl}`);
  return normalizedRequesterText(requestText).includes(expected);
}

function normalizedRequesterText(value: string): string {
  return value
    .replace(/<((?:https?:\/\/)[^>|]+)(?:\|[^>]*)?>/gi, '$1')
    .replace(/&amp;/gi, '&')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function requesterTextContainsExactSource(requestText: string, source: string): boolean {
  const text = normalizedRequesterText(requestText);
  const expected = normalizedRequesterText(source);
  if (!expected) return false;
  for (let offset = text.indexOf(expected); offset >= 0;
    offset = text.indexOf(expected, offset + 1)) {
    const before = offset === 0 ? '' : text[offset - 1]!;
    const afterOffset = offset + expected.length;
    const after = afterOffset === text.length ? '' : text[afterOffset]!;
    const beforeBoundary = before === '' || /[\s([{'"`]/.test(before);
    const afterBoundary = after === '' || /[\s)\]},'"`.!;:]/.test(after);
    if (beforeBoundary && afterBoundary) return true;
  }
  return false;
}

/** Characters a key can continue with, so a key found among them is only part of a longer token. */
const KEY_CHARACTER = /[A-Za-z0-9_\-+/=]/;

/** Whether `key` appears whole in the requester's text, exactly as typed. */
function requesterTextContainsExactKey(requestText: string, key: string): boolean {
  const text = requestText.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) {
    if (!KEY_CHARACTER.test(text[at - 1] ?? '') && !KEY_CHARACTER.test(text[at + key.length] ?? '')) return true;
  }
  return false;
}

/**
 * A key the requester typed whole in their current message, for a connection
 * they approved: one token, in a message that names no host outside the
 * approved connection. A phrase is no key, and a message about another
 * service's URL is about another service's key.
 */
export function keyTypedForApprovedConnection(
  requestText: string,
  key: string,
  approved: { allowedHosts: readonly string[] },
): boolean {
  if (/\s/.test(key) || !requesterTextContainsExactKey(requestText, key)) return false;
  const typed = requesterTypedUrls(requestText);
  // A URL the parser drops (one with a user part, or a bad port) still names somewhere else.
  const written = requestText.replace(/<(https?:\/\/[^>|\s]+)(?:\|[^>]*)?>/gi, ' $1 ').match(/https?:\/\//gi)?.length ?? 0;
  return typed.length === written && typed.every((url) =>
    approved.allowedHosts.some((host) => host.toLowerCase() === url.host));
}

/** Why a key pasted in Slack may not go to these URLs on the strength of the current message alone. */
interface PastedKeyRefusal {
  reason: 'key_not_typed' | 'urls_not_typed';
  /** The URLs the requester did not type. */
  untyped: readonly string[];
}

/**
 * A key from Slack goes only where the requester typed it to go: the key
 * whole, and every URL it is sent to, in their own current message to this
 * Agent. Undefined when the message admits it.
 */
function slackPastedKeyRefusal(
  actor: LiveManagementActor,
  urls: readonly string[],
  key: string,
): PastedKeyRefusal | undefined {
  const requestText = requestAddressedHere(actor);
  if (!requestText || !requesterTextContainsExactKey(requestText, key)) return { reason: 'key_not_typed', untyped: [] };
  const typed = requesterTypedUrls(requestText);
  const untyped = urls.filter((url) => !typedUrlsCover(typed, url));
  return untyped.length > 0 ? { reason: 'urls_not_typed', untyped } : undefined;
}

/** The approval window admits a key from the proposing message for an API connection only (keyFromApprovedConnection). */
const APPROVED_PROPOSAL_KEY = ', or, when they approved this connection in this conversation in the last 30 minutes, in the message that proposed it';

type PastedKeyRefusalText = (untyped: readonly string[], kind?: KeyedConnection['policy']['kind']) => string;

const SAVE_KEY_REFUSALS: Record<PastedKeyRefusal['reason'], PastedKeyRefusalText> = {
  key_not_typed: (_untyped, kind = 'api') => `Nothing was saved: save_connection_key takes only a key the requester typed in their own current message to this Agent${kind === 'api' ? APPROVED_PROPOSAL_KEY : ''}. Ask for the key with request_setup instead, and never ask anyone to paste a key in chat.`,
  urls_not_typed: (untyped) => `Nothing was saved: this connection sends its key to ${untyped.join(', ')}, which the requester did not type in the same message as the key. Ask for the key with request_setup instead, which shows the person where the key goes.`,
};

const TRY_KEY_REFUSALS: Record<PastedKeyRefusal['reason'], PastedKeyRefusalText> = {
  key_not_typed: (_untyped, kind = 'api') => `Nothing was sent: try_connection takes only a key the requester typed in their own current message to this Agent${kind === 'api' ? APPROVED_PROPOSAL_KEY : ''}. Never use a key from someone else's message, and never ask anyone to paste a key in chat.`,
  urls_not_typed: (untyped, kind = 'api') => kind === 'mcp'
    ? `Nothing was sent: the key would go to ${untyped.join(', ')}, which the requester did not type in the same message as the key. Ask for the key with request_setup instead, which shows the person where the key goes.`
    : `Nothing was sent: the key would go to ${untyped.join(', ')}, which the requester did not type in the same message as the key. Narrow the draft to the hosts and paths they typed and try again. Only if the API lives outside them, add the connection with update_agent so the person approves where the key goes, then try it with connectionId after they approve.`,
};

/**
 * An HTTP Basic user-id cannot hold a colon (RFC 7617), so a service would
 * split a `user:pass` key sent as the username and reject it.
 */
const BASIC_USERNAME_COLON_REFUSAL = {
  try: 'Nothing was sent: authShape basic_username sends the key as an HTTP Basic username, which cannot hold a colon. If the key is a username and password, ask for the key with request_setup instead.',
  save: 'Nothing was saved: authShape basic_username saves the key as an HTTP Basic username, which cannot hold a colon. If the key is a username and password, ask for the key with request_setup instead.',
} as const;

/** What an admitted try sends, short of who asked and, for an API, the path. */
type TrialAdmission =
  | Pick<ApiConnectionTrialRequest, 'scope' | 'authShape' | 'credential'> & { kind?: never }
  | Pick<McpConnectionTrialRequest, 'kind' | 'credential'>;

const NO_SAVED_KEY_TO_TRY = 'Nothing was sent: this connection has no saved key yet. Try the key the person gave you with key, or ask for the key with request_setup.';

/** One of an Agent's connections that takes a key, by its Agent connection id. */
interface KeyedConnection {
  connectionId: string;
  entry: AgentConnectionEntry;
  policy: ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy;
}

/** Where a connection sends its key: an API's URL prefixes, or an MCP server's URL without its query. */
function keyDestinations(policy: KeyedConnection['policy']): string[] {
  return policy.kind === 'api' ? connectionUrlPrefixes(policy) : [mcpServerAddress(policy.url)];
}

function keyHosts(policy: KeyedConnection['policy']): string[] {
  if (policy.kind === 'api') return [...policy.allowedHosts];
  return URL.canParse(policy.url) ? [new URL(policy.url).host] : [];
}

/** An API's key is checked at a read path; an MCP server's by listing its tools, so it takes none. */
function requirePathFor(policy: KeyedConnection['policy'], path: string | undefined): void {
  if (policy.kind === 'api' && path === undefined) throw new ManagementError('invalid_request', API_PATH_REQUIRED);
  if (policy.kind === 'mcp' && path !== undefined) {
    throw new ManagementError(
      'invalid_request',
      'Nothing was sent: path applies only to API connections. Chickpea checks an MCP server\'s key by listing its tools; call it again without path.',
    );
  }
}

/**
 * Reasons an MCP key failed that a key form can't fix: the server wants a
 * sign-in, or the connection's URL, transport or server is wrong. The
 * refusal gives the reason's next step instead of asking for another key.
 */
const MCP_KEY_FORM_WONT_HELP: ReadonlySet<ConnectionReasonCode> = new Set([
  'needs_sign_in', 'path_not_found', 'not_mcp', 'blocked_url', 'tool_name_collision',
]);

/** save_connection_key without a key: the saved key that isn't in use was checked again and still doesn't work. */
function savedKeyStillUnused(check: RefusedConnectionKeyCheck): string {
  const where = 'server' in check ? check.server : check.url;
  const answer = check.status === undefined ? '' : ` ${where} answered HTTP ${check.status}.`;
  const reason = check.reason ? `${check.reason.summary} Next step: ${check.reason.nextStep}` : check.detail;
  return `Nothing changed: Chickpea checked the saved key again, and it still isn't in use.${answer} ${reason} Never ask the person to paste a key in chat.`;
}

/**
 * The scope a draft describes, held to the rules a saved API connection
 * meets. basic_username always sends `Authorization: Basic `.
 */
function draftScope(draft: ConnectionDraft, keySending?: KeySending): ApiConnectionTrialRequest['scope'] {
  if (!keySending && (draft.authShape === 'query' || draft.queryParam !== undefined)) return queryDraftScope(draft);
  const problem = apiConnectionsWriteProblem([{
    id: 'draft',
    allowedHosts: draft.allowedHosts,
    pathPrefixes: draft.pathPrefixes,
    headerName: draft.headerName,
    headerValuePrefix: draft.headerValuePrefix,
    allowedMethods: ['GET'],
    enabled: true,
    ...(keySending ? { keySending } : {}),
  }]);
  if (problem) {
    throw new ManagementError('invalid_request', `Nothing was sent: ${problem.replace(/^Connection draft /, 'the draft ').replace(/\.$/, '')}.`);
  }
  const urls = { allowedHosts: [...draft.allowedHosts], pathPrefixes: [...draft.pathPrefixes] };
  if (draft.authShape !== 'basic_username') {
    return {
      ...urls,
      headerName: draft.headerName,
      ...(draft.headerValuePrefix === undefined ? {} : { headerValuePrefix: draft.headerValuePrefix }),
    };
  }
  if (draft.headerName.toLowerCase() !== 'authorization') {
    throw new ManagementError('invalid_request', 'Nothing was sent: authShape basic_username sends the Authorization header, so set headerName to Authorization.');
  }
  return { ...urls, headerName: 'Authorization', headerValuePrefix: BASIC_PREFIX };
}

/** save_connection_key or try_connection on a connection that gets its token with an OAuth app. */
const APP_SECRET_REFUSAL = 'That\'s an app secret: enter it on the setup page, not here. Nothing was sent or saved: this connection gets its token with an OAuth app\'s client ID and secret, so ask for them with request_setup, which gives the person a setup link. Never repeat the secret.';

/** A draft whose key goes in its queryParam, held to a saved keyQueryParam connection's rules. */
function queryDraftScope({ authShape, queryParam, ...draft }: ConnectionDraft): ApiConnectionTrialRequest['scope'] {
  if (authShape !== 'query' || queryParam === undefined) {
    throw new ManagementError('invalid_request', 'Nothing was sent: authShape query and queryParam go together. Pass both to send the key as that query parameter.');
  }
  // The write rules hold the parameter to a saved one's: never a name that looks like a key.
  const keySending = queryKeySending(queryParam);
  const { headerValuePrefix: _prefix, ...unprefixed } = draft;
  return { ...draftScope({ ...unprefixed, headerName: 'Authorization' }, keySending), keySending };
}

/** Where a setup's key goes, as its page names it: the header, the query parameter, or each key part's. */
function apiKeyScope(policy: ConnectionAccountApiPolicy): string {
  const parts = keyPartsOf(policy);
  if (parts) return parts.map((part) => isHeaderPart(part) ? `header:${part.header}` : `query:${part.query}`).join(', ');
  const queryParam = keyQueryParamOf(policy);
  return queryParam === undefined ? `header:${policy.headerName}` : `query:${queryParam}`;
}

/** A key pasted in chat is one value, so a connection with key parts takes them on Chickpea's form, which asks for each. */
function refusePastedKeyForParts(policy: KeyedConnection['policy'], key: string | undefined, verb: 'saved' | 'sent'): void {
  const parts = key === undefined ? undefined : keyPartsOf(policy);
  if (!parts) return;
  throw new ManagementError(
    'invalid_request',
    `Nothing was ${verb}: this connection sends ${parts.length} values together (${parts.map(({ label }) => label).join(', ')}), and a key in chat is one value. Ask for them with request_setup: its form asks for each.`,
  );
}

/** authShape query fits only a connection whose key goes in its query. */
function refuseQueryAuthShapeFor(policy: KeyedConnection['policy'], authShape: ConnectionAuthShape | undefined): void {
  if (authShape === 'query' && keyQueryParamOf(policy) === undefined) {
    throw new ManagementError(
      'invalid_request',
      'Nothing was saved: authShape query needs a connection whose key goes in a query parameter (keyQueryParam). Change the connection first.',
    );
  }
}

const BASIC_PREFIX = 'Basic ';

function sendsBasicCredentials(policy: ApiConnectionScope): boolean {
  return policy.headerName.toLowerCase() === 'authorization' && policy.headerValuePrefix === BASIC_PREFIX;
}

/**
 * Whether saving `after` over `before` adds a link the requester did not
 * type in this Slack message to this Agent. A click's text, a message
 * addressed to someone else, or another door vouches for none; the policy
 * reviews the result in Slack only.
 */
function addsUntypedInstructionLink(actor: LiveManagementActor, before: string, after: string): boolean {
  const requestText = requestAddressedHere(actor);
  return addedInstructionLinks(before, after, requestText ? requesterTypedUrls(requestText) : []).length > 0;
}

/** A typed URL covers `url` when it has the same origin and `url`'s path sits inside the typed path. */
function typedUrlsCover(typed: readonly URL[], url: string): boolean {
  return typed.some((entry) => matchesEgressPrefix(url, entry.href));
}

/**
 * Slack: whether every API connection and MCP server the patch adds or
 * changes is new to the Agent, needs a key (an API key, or an MCP bearer
 * token), and sends only to URLs the requester typed in this message to
 * this Agent. Such a connection starts pending with no key, so it reaches
 * nothing until one is saved.
 */
function newKeyedConnectionsTypedByRequester(
  actor: LiveManagementActor,
  agent: CustomAgentConfig,
  patch: ManagementAgentPatch,
): boolean {
  const requestText = requestAddressedHere(actor);
  if (!requestText) return false;
  const apis = changedConnections(agent.apiConnections, patch.apiConnections, managementApiConnection);
  const servers = changedConnections(agent.mcpServers, patch.mcpServers, managementMcpConnection);
  const isNew = (stored: readonly { id: string }[]) => ({ id }: { id: string }) =>
    !stored.some((connection) => connection.id === id);
  if (apis.length + servers.length === 0 ||
      !apis.every(isNew(agent.apiConnections)) || !servers.every(isNew(agent.mcpServers)) ||
      apis.some(({ authMode }) => authMode === 'oauth') || servers.some(({ authMode }) => authMode !== 'bearer')) {
    return false;
  }
  const typed = requesterTypedUrls(requestText);
  return [...apis.map(connectionUrlPrefixes), ...servers.map(({ url }) => [url])]
    .every((urls) => urls.length > 0 && urls.every((url) => typedUrlsCover(typed, url)));
}

/** The written connections that are new or differ from the stored connection with their id. */
function changedConnections<T extends { id: string }>(
  stored: readonly T[],
  written: readonly T[] | undefined,
  project: (connection: T) => T,
): T[] {
  return (written ?? []).filter((connection) => {
    const prior = stored.find(({ id }) => id === connection.id);
    return !prior || canonicalJson(project(prior)) !== canonicalJson(project(connection));
  });
}

function wordMatch(text: string, value: string): RegExpExecArray | undefined {
  const escaped = value.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9-])${escaped}(?:$|[^a-z0-9-])`).exec(text) ?? undefined;
}

function uniquelyNamesValue(
  text: string,
  target: string,
  candidates: readonly string[],
): boolean {
  const matches = [...new Set([...candidates, target].map((value) => value.toLowerCase()))]
    .flatMap((value) => exactWordRanges(text, value).map((range) => ({ value, ...range })));
  const maximal = matches.filter((candidate) => !matches.some((other) =>
    other.value !== candidate.value &&
    other.start <= candidate.start &&
    other.end >= candidate.end &&
    (other.start < candidate.start || other.end > candidate.end)));
  return maximal.length === 1 && maximal[0]!.value === target.toLowerCase();
}

function exactWordRanges(text: string, value: string): Array<{ start: number; end: number }> {
  const escaped = value.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches: Array<{ start: number; end: number }> = [];
  const pattern = new RegExp(`(^|[^a-z0-9-])(${escaped})(?=$|[^a-z0-9-])`, 'g');
  for (const match of text.matchAll(pattern)) {
    const start = match.index + match[1]!.length;
    matches.push({ start, end: start + match[2]!.length });
  }
  return matches;
}

function maskExactWord(text: string, value: string | undefined): string {
  if (!value) return text;
  const escaped = value.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(
    new RegExp(`(^|[^a-z0-9-])${escaped}(?=$|[^a-z0-9-])`, 'g'),
    '$1<target>',
  );
}

function skillImportOperationId(
  actor: LiveManagementActor,
  input: ImportSkillInput,
): string {
  const digest = createHash('sha256').update(canonicalJson({
    organizationId: actor.organizationId,
    actorUserId: actor.userId,
    originKey: managementActorOriginKey(actor),
    agentId: input.agentId ?? actor.actingAgentId ?? null,
    idempotencyKey: input.idempotencyKey,
    source: input.source,
    skillName: input.skillName ?? null,
    replaceExisting: input.replaceExisting === true,
  })).digest('hex').slice(0, 32);
  return `management_skill_import_${digest}`;
}

/** Each file by name and SHA-256, so the ID does not canonicalize megabytes of content. */
function skillUploadOperationId(
  actor: LiveManagementActor,
  input: { agentId: string; idempotencyKey: string; replaceExisting: boolean; files: readonly UploadedSkillFile[] },
): string {
  const digest = createHash('sha256').update(canonicalJson({
    organizationId: actor.organizationId,
    actorUserId: actor.userId,
    originKey: managementActorOriginKey(actor),
    agentId: input.agentId,
    idempotencyKey: input.idempotencyKey,
    files: input.files.map(({ name, bytes }) => ({
      name,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })),
    replaceExisting: input.replaceExisting,
  })).digest('hex').slice(0, 32);
  return `management_skill_upload_${digest}`;
}

/** A skill edit's request ID: the key, the skill and the edits themselves, which a retry sends again whatever the text is by then. */
function skillEditOperationId(
  actor: LiveManagementActor,
  input: { agentId: string; idempotencyKey: string; edit: SkillTextEdit },
): string {
  const digest = createHash('sha256').update(canonicalJson({
    organizationId: actor.organizationId,
    actorUserId: actor.userId,
    originKey: managementActorOriginKey(actor),
    agentId: input.agentId,
    idempotencyKey: input.idempotencyKey,
    skill: input.edit.skill,
    edits: input.edit.edits.map(({ find, replace }) => ({ find, replace })),
  })).digest('hex').slice(0, 32);
  return `management_skill_edit_${digest}`;
}

/**
 * A skill with new text, as Admin's editor leaves it: on or off as it was,
 * an imported one keeping the record of where its first copy came from, and
 * a built-in suggestion's ID gone, so Admin shows the text as the person's own.
 */
function replacedSkill(existing: SkillConfig, instructions: string): SkillConfig {
  return {
    name: existing.name,
    description: existing.description,
    instructions,
    enabled: existing.enabled,
    ...(existing.importSource ? { importSource: existing.importSource } : {}),
  };
}

/**
 * The proof import_skill's Slack door rests on, applied to files: the
 * person's own message to this Agent, whose attachments the host listed.
 */
function slackSkillUploadFileIds(
  actor: LiveManagementActor,
  origin: Extract<ManagementOrigin, { kind: 'slack' }>,
  input: UploadSkillsInput,
): readonly string[] {
  if (startedWithoutPerson(actor)) {
    throw new ManagementError('invalid_request', 'Skill files install only from a person\'s own message. Ask the person to attach the files to a message to this Agent. No change was made.');
  }
  if (input.files !== undefined || input.replaceExisting !== undefined || input.edit !== undefined) {
    throw new ManagementError('invalid_request', 'In Slack, upload_skills reads the files attached to the person\'s message and takes no file content, edits or replaceExisting. No change was made.');
  }
  const addressed = requestAddressedHere(actor);
  if (addressed === undefined && origin.requestText?.trim()) {
    throw new ManagementError('invalid_request', 'The message with the skill files must be addressed only to this Agent. No change was made.');
  }
  if (!addressed?.trim()) {
    throw new ManagementError('invalid_request', 'The message with the skill files says nothing. Ask the person to say what to do with the attached files. No change was made.');
  }
  const fileIds = origin.attachmentFileIds;
  if (!fileIds?.length) {
    throw new ManagementError('invalid_request', `Attach up to ${MAX_SLACK_ATTACHMENTS} SKILL.md, .zip or .skill files to the message that asks to add them. For more, put them in one .zip. No change was made.`);
  }
  return fileIds;
}

function decodeUploadFiles(files: readonly UploadSkillsFile[]): UploadedSkillFile[] {
  if (files.length === 0) {
    throw new ManagementError('invalid_request', 'Send at least one file to upload. No change was made.');
  }
  return files.map((file): UploadedSkillFile => {
    if ((file.text === undefined) === (file.base64 === undefined)) {
      throw new ManagementError('invalid_request', `${file.name} must carry text or base64, not both. No change was made.`);
    }
    if (file.text !== undefined) return { name: file.name, bytes: new TextEncoder().encode(file.text) };
    try {
      return { name: file.name, bytes: base64ToBytes(file.base64!) };
    } catch {
      throw new ManagementError('invalid_request', `${file.name} is not valid base64. No change was made.`);
    }
  });
}

/** Files that could not be read lead the issues, so the receipt names them first. */
async function resolveSkillUpload(
  files: readonly UploadedSkillFile[],
  readIssues: readonly SkillUploadIssue[],
): Promise<SkillUploadResolution> {
  try {
    const resolution = await resolveUploadedSkills(files);
    return { ...resolution, issues: [...readIssues, ...resolution.issues] };
  } catch (error) {
    if (!(error instanceof SkillUploadError)) throw error;
    throw new ManagementError('invalid_request', `${error.message} No change was made.`);
  }
}

type SkillUploadPlan = Pick<UploadSkillsResult, 'added' | 'replaced' | 'unchanged' | 'conflicts' | 'issues'> & {
  skills: SkillConfig[];
};

function planSkillUpload(
  current: readonly SkillConfig[],
  resolution: SkillUploadResolution,
  replaceExisting: boolean,
): SkillUploadPlan {
  const plan: SkillUploadPlan = {
    skills: [...current], added: [], replaced: [], unchanged: [], conflicts: [], issues: resolution.issues,
  };
  for (const candidate of resolution.skills) {
    const uploaded: SkillConfig = {
      name: candidate.name,
      description: candidate.description,
      instructions: candidate.instructions,
      enabled: true,
    };
    const index = plan.skills.findIndex(({ name }) => name === candidate.name);
    const existing = plan.skills[index];
    const disposition = !existing
      ? 'added'
      : existing.description === uploaded.description && existing.instructions === uploaded.instructions
        ? 'unchanged'
        : replaceExisting ? 'replaced' : 'conflicts';
    const keptOff = (disposition === 'unchanged' || disposition === 'replaced') && existing?.enabled === false;
    plan[disposition].push({
      ...uploadedSkillReceipt(candidate),
      ...(keptOff ? { disabled: true as const } : {}),
    });
    if (disposition === 'added') plan.skills.push(uploaded);
    // New text edits the skill in place, as Admin's editor does: it stays on or
    // off, and an imported skill keeps the record of where its first copy came
    // from. A built-in suggestion's ID goes, so Admin shows the new text as the
    // person's own skill rather than as that suggestion.
    if (disposition === 'replaced' && existing) {
      plan.skills[index] = { ...replacedSkill(existing, uploaded.instructions), description: uploaded.description };
    }
  }
  return plan;
}

function uploadedSkillReceipt({ name, path, inspection }: UploadedSkillCandidate): UploadedSkillReceipt {
  const omittedPaths = [...inspection.scriptPaths, ...inspection.auxiliaryPaths, ...inspection.unknownPaths];
  return {
    name,
    path,
    ...(omittedPaths.length ? { omittedPaths } : {}),
    ...(inspection.warnings.length ? { warnings: inspection.warnings } : {}),
  };
}

function skillUploadResult(
  plan: SkillUploadPlan,
  agentName: string,
  application: UploadSkillsApplication,
  links: ManagementResultLinks | undefined,
  slack: boolean,
): UploadSkillsResult {
  const { skills: _skills, ...receipt } = plan;
  const conflictNames = plan.conflicts.map(({ name }) => name).join(', ');
  const them = plan.conflicts.length === 1 ? 'it' : 'them';
  return {
    ...application,
    ...receipt,
    ...(plan.conflicts.length
      ? {
          instruction: slack
            ? `${conflictNames} ${plan.conflicts.length === 1 ? 'was' : 'were'} left unchanged because the person's message did not ask to replace ${them}. Show presentation.slack, which tells the person how to replace ${them}.`
            : `${conflictNames} already ${plan.conflicts.length === 1 ? 'exists' : 'exist'} on the Agent with different content. If the person wants ${them} replaced, upload the same files again with replaceExisting true and a new idempotencyKey.`,
        }
      : {}),
    presentation: {
      slack: formatSkillUploadReceipt(plan, agentName, application, escapeSlackControlCharacters, slack),
      markdown: formatSkillUploadReceipt(plan, agentName, application, plainPresentationText, slack),
    },
    ...(links ? { links } : {}),
  };
}

const SKILL_UPLOAD_ISSUES_SHOWN = 10;

function formatSkillUploadReceipt(
  plan: SkillUploadPlan,
  agentName: string,
  application: UploadSkillsApplication,
  escape: PresentationEscape,
  slack: boolean,
): string {
  const names = (skills: UploadedSkillReceipt[]) => skills.map(({ name }) => `\`${escape(name)}\``).join(', ');
  const count = (skills: UploadedSkillReceipt[]) => `${skills.length} skill${skills.length === 1 ? '' : 's'}`;
  const agent = escape(agentName);
  const lines: string[] = [];
  if (!plan.added.length && !plan.replaced.length && !plan.unchanged.length && !plan.conflicts.length) {
    lines.push('No skills were found in the upload.');
  }
  if (plan.added.length) lines.push(`Added ${count(plan.added)} to ${agent}: ${names(plan.added)}.`);
  if (plan.replaced.length) lines.push(`Replaced ${count(plan.replaced)} on ${agent}: ${names(plan.replaced)}.`);
  if (plan.unchanged.length) lines.push(`Already installed with the same content: ${names(plan.unchanged)}.`);
  const off = [...plan.replaced, ...plan.unchanged].filter(({ disabled }) => disabled);
  if (off.length) lines.push(`Still turned off: ${names(off)}. Turn ${off.length === 1 ? 'it' : 'them'} on in Admin to use ${off.length === 1 ? 'it' : 'them'}.`);
  if (plan.conflicts.length) {
    lines.push(`Left unchanged because ${agent} already has a skill with the same name and different content: ${names(plan.conflicts)}.`);
    if (slack) {
      const them = plan.conflicts.length === 1 ? 'it' : 'them';
      lines.push(`To replace ${them}, send the files again in a message that asks to replace ${them}.`);
    }
  }
  for (const skill of [...plan.added, ...plan.replaced]) {
    const notes = [
      ...(skill.omittedPaths ? [`Only its instructions were installed; supporting files omitted: ${escape(describeSkillPaths(skill.omittedPaths))}.`] : []),
      ...(skill.warnings ?? []).map(escape),
    ];
    if (notes.length) lines.push(`\`${escape(skill.name)}\`: ${notes.join(' ')}`);
  }
  for (const issue of plan.issues.slice(0, SKILL_UPLOAD_ISSUES_SHOWN)) {
    lines.push(`Left out ${escape(issue.path)}: ${escape(issue.message)}`);
  }
  if (plan.issues.length > SKILL_UPLOAD_ISSUES_SHOWN) {
    const more = plan.issues.length - SKILL_UPLOAD_ISSUES_SHOWN;
    lines.push(more === 1 ? '1 more file was left out.' : `${more} more files were left out.`);
  }
  if (application.status === 'unchanged') lines.push('No changes were made.');
  else {
    const live = plan.added.length + plan.replaced.filter(({ disabled }) => !disabled).length;
    const ending = [
      ...live ? [`${live === 1 ? 'The skill is' : 'The skills are'} active from the next message.`] : [],
      ...application.undoAvailable ? ['You can undo this change.'] : [],
    ];
    if (ending.length) lines.push(ending.join(' '));
  }
  return lines.join('\n');
}

function skillActionOperationId(
  actor: LiveManagementActor,
  input: ManageAgentSkillInput,
  agentId: string,
): string {
  const digest = createHash('sha256').update(canonicalJson({
    organizationId: actor.organizationId,
    actorUserId: actor.userId,
    originKey: managementActorOriginKey(actor),
    agentId,
    idempotencyKey: input.idempotencyKey,
    action: input.action,
    skillName: input.skillName,
  })).digest('hex').slice(0, 32);
  return `management_skill_action_${digest}`;
}

function managedSkillActionResult(
  operationId: string,
  metadata: NonNullable<ManagementApplyResult['receiptMetadata']>['skillAction'],
  undoAvailable: boolean,
  links?: ManagementResultLinks,
): ManageAgentSkillResult {
  if (!metadata) {
    throw new ManagementError('invalid_state', 'The skill change receipt is unavailable.');
  }
  const verb = metadata.action === 'enable'
    ? 'Enabled'
    : metadata.action === 'disable'
    ? 'Disabled'
    : 'Removed';
  const preposition = metadata.action === 'remove' ? 'from' : 'on';
  const text = (escape: PresentationEscape) =>
    `${verb} skill \`${escape(metadata.name)}\` ${preposition} ${
      escape(metadata.agentName)
    }. The change takes effect from the next message.${
      undoAvailable ? ' You can undo this change.' : ''
    }`;
  return {
    status: 'updated',
    action: metadata.action,
    skillName: metadata.name,
    operationId,
    activation: 'next_turn',
    undoAvailable,
    presentation: {
      slack: text(escapeSlackControlCharacters),
      markdown: text(plainPresentationText),
    },
    ...(links ? { links } : {}),
  };
}

function unchangedSkillActionResult(
  action: ManageAgentSkillInput['action'],
  skillName: string,
  agentName: string,
  reason: 'missing' | 'already_set',
): ManageAgentSkillResult {
  const state = action === 'enable' ? 'enabled' : 'disabled';
  const text = (escape: PresentationEscape) => reason === 'missing'
    ? `Skill \`${escape(skillName)}\` is not installed on ${escape(agentName)}. No changes were made.`
    : `Skill \`${escape(skillName)}\` is already ${state} on ${escape(agentName)}. No changes were made.`;
  return {
    status: 'unchanged',
    action,
    skillName,
    undoAvailable: false,
    presentation: {
      slack: text(escapeSlackControlCharacters),
      markdown: text(plainPresentationText),
    },
  };
}

function singleChangedSkill(
  before: readonly SkillConfig[],
  after: readonly SkillConfig[],
): SkillConfig | undefined {
  const previous = new Map(before.map((skill) => [skill.name, skill]));
  const changed = after.filter((skill) =>
    canonicalJson(previous.get(skill.name)) !== canonicalJson(skill));
  const removed = before.filter((skill) => !after.some(({ name }) => name === skill.name));
  return changed.length === 1 && removed.length === 0 ? changed[0] : undefined;
}

function withoutSetupCapabilities(result: ManagementApplyResult): ManagementApplyResult {
  const { links: _links, ...durable } = result;
  return {
    ...durable,
    outcomes: result.outcomes.map(({
      setupUrl: _setupUrl,
      links: _outcomeLinks,
      ...outcome
    }) => outcome),
  };
}

function withoutSetupCapabilitiesFromProgress(
  progress: ManagementRequestProgress,
): ManagementRequestProgress {
  return {
    ...progress,
    outcomes: progress.outcomes.map(({
      setupUrl: _setupUrl,
      links: _outcomeLinks,
      ...outcome
    }) => outcome),
  };
}

function channelKey(workspaceId: string, channelId: string): string {
  return `${workspaceId}/${channelId}`;
}

function grantKey(workspaceId: string, channelId: string, agentId: string): string {
  return `${workspaceId}/${channelId}/${agentId}`;
}

function parseGrantKey(key: string): [string, string, string] {
  const parts = key.split('/');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new ManagementError('invalid_request', 'Invalid Channel grant revision target.');
  }
  return parts as [string, string, string];
}

function parseChannelKey(key: string): [string, string] {
  const separator = key.indexOf('/');
  if (separator <= 0 || separator === key.length - 1) {
    throw new ManagementError('invalid_request', 'Invalid Channel revision target.');
  }
  return [key.slice(0, separator), key.slice(separator + 1)];
}

function objectRevisionKey(ref: ManagementObjectRef): string {
  return `${ref.kind}:${ref.id}`;
}

function membershipRevision(membership: Membership): number {
  let hash = 2_166_136_261;
  for (const character of `${membership.id}:${membership.role}:${membership.status}:${membership.updatedAt}`) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

/**
 * Why Slack did not open or post in a DM schedule's DM, as a content-free
 * code, and whether trying again can help: only when the cause can pass by
 * itself. A permanent one is the Slack connection's when Chickpea cannot
 * use the installation or Slack no longer honors its token.
 */
function scheduleDmFailure(error: unknown): { reasonCode: string; retryable: boolean; connectionBroken: boolean } {
  if (error instanceof SlackInstallationUnavailableError) {
    return { reasonCode: error.reasonCode, retryable: error.retryable, connectionBroken: !error.retryable };
  }
  const code = slackPlatformErrorCode(error);
  if (!code) return { reasonCode: 'unknown', retryable: true, connectionBroken: false };
  // The shared gateway says itself whether its failure can pass: unreachable,
  // rate-limited and 5xx carry codes of its own that Slack's list does not name.
  const retryable = isTransientSlackApiError(code) || (error instanceof SlackTransportError && error.retryable);
  return { reasonCode: code, retryable, connectionBroken: !retryable && SLACK_CONNECTION_BROKEN.has(code) };
}

/** The refusal of a DM schedule Slack would not open or post in: retryable only when a retry can work. */
function scheduleDmRefusal(warning: string, error: unknown): ManagementError {
  const failure = scheduleDmFailure(error);
  console.warn(`[chickpea:management] ${warning}`, JSON.stringify({
    errorName: error instanceof Error ? error.name : 'unknown',
    reasonCode: failure.reasonCode,
    retryable: failure.retryable,
  }));
  if (failure.retryable) return new ManagementError('slack_unavailable', SCHEDULE_DM_UNAVAILABLE);
  return new ManagementError('slack_refused', failure.connectionBroken ? SCHEDULE_SLACK_DISCONNECTED : SCHEDULE_DM_REFUSED);
}

function isExpectedMutationError(error: unknown): boolean {
  return error instanceof ManagementError ||
    error instanceof AgentPresenceError ||
    error instanceof UnknownAgentError ||
    error instanceof AgentExistsError ||
    error instanceof AgentRevisionConflictError ||
    error instanceof ChannelRevisionConflictError ||
    error instanceof AgentStillReferencedError;
}

type UnappliedReason = Pick<ManagementItemOutcome, 'code' | 'instruction'>;

/** The code clients branch on and, for the model, why the item did not apply. */
function mutationFailure(error: unknown): UnappliedReason {
  // These messages are written for people and carry no internal identifiers;
  // the config errors below name Agent IDs, so they get a fixed explanation.
  if (error instanceof ManagementError || error instanceof AgentPresenceError) {
    return { code: error.code, instruction: error.message };
  }
  if (error instanceof AgentRevisionConflictError || error instanceof ChannelRevisionConflictError) {
    return unappliedReason('revision_conflict');
  }
  if (error instanceof UnknownAgentError) return unappliedReason('not_found');
  if (error instanceof AgentExistsError) return unappliedReason('already_exists');
  if (error instanceof AgentStillReferencedError) return unappliedReason('still_referenced');
  return unappliedReason('operation_failed');
}

const UNAPPLIED_INSTRUCTIONS: Readonly<Record<string, string>> = {
  dependency_not_applied: 'A change in this call that this one depends on did not apply, so this one was not attempted.',
  proposal_stale: 'This reviewed change went out of date, so nothing in it applied. Inspect again and send a new change.',
  owner_required: 'Only a workspace Owner can make this change.',
  operational_access_required: 'The person’s Chickpea role or this Agent’s edit policy does not allow this change.',
  revision_conflict: 'This changed after it was inspected. Inspect again and resend the change.',
  not_found: 'The Agent no longer exists. Inspect the workspace again.',
  already_exists: 'An Agent with this ID already exists. Inspect the workspace before choosing another ID.',
  still_referenced: archiveBeforeDeleting('this Agent'),
  operation_failed: 'The change did not apply. Inspect again before retrying.',
  skill_missing: 'The Agent has no skill with this name, so nothing changed. Inspect the Agent to see its skills.',
  skill_already_set: 'The skill was already enabled or disabled as asked, so nothing changed.',
  skill_upload_unchanged: 'The upload added and replaced no skill, so nothing changed. Show the receipt in presentation.slack.',
};

function unappliedReason(code: string): UnappliedReason {
  const instruction = UNAPPLIED_INSTRUCTIONS[code];
  return instruction ? { code, instruction } : { code };
}

/** Why the policy refused an item; for a Channel, who can turn Chickpea on or off there. */
function policyRefusal(
  operation: ManagementOperation,
  reason: 'owner_required' | 'operational_access_required',
): UnappliedReason {
  if (operation.kind !== 'put_channel' || reason !== 'operational_access_required') {
    return unappliedReason(reason);
  }
  // Only a Channel that is off refuses a member a change that leaves it on.
  return {
    code: reason,
    instruction: operation.channel.lifecycle === 'active'
      ? 'Chickpea is off in this Channel, and only a workspace Owner or Admin can turn it back on or change it. Ask one of them to do it.'
      : 'Only a workspace Owner or Admin can turn Chickpea off in a Channel or change one where it is off. Ask one of them to do it.',
  };
}
