import type { ConnectionRequest, ConnectionResult } from './workspace-connection.ts';
import type { ModelConnection, Vendor } from './model-routing.ts';
import type { EngineAuthorityReply, EngineAuthorityRequest, OccurrenceAuthority } from './engine-authority.ts';
import type {
  PracticeRunListing,
  PracticeRunsQuery,
  TestRunQuery,
  TestRunReplayQuery,
  TestRunStartRequest,
  TestRunStartResult,
  TestRunStepQuery,
  TestRunStepResult,
  TestRunView,
} from '../management/test-run-types.ts';
import type {
  CredentialSettingsPatch,
  EncryptedCredentialCensusRow,
  EncryptedCredentialRevision,
  ModelCredentialRecord,
  PublishModelCredentialInput,
  RewrapModelCredentialInput,
  ReplaceEncryptedCredentialRevisionInput,
  SettingsPatch,
} from './settings-store.ts';
import type {
  AdoptionInventorySummary,
  AgentCreationFence,
  RetainGatewayInstallationInput,
  RefreshGatewayClaimSetupInput,
  AgentModelRolePatch,
  ConfigAgentPatch,
  OAuthReauthorizationTarget,
  ApiCredentialTarget,
} from './store.ts';
import type {
  ActivateChickpeaCutoverInput,
  AgentCreateInput,
  AgentChannelGrant,
  AgentChannelGrantInput,
  AgentConnectionBinding,
  AgentConnectionBindingInput,
  AgentOwnedConnection,
  AgentOwnedConnectionInput,
  SignInGroupChange,
  SignInReferenceRelease,
  AgentScheduleReference,
  AgentScheduleReferenceInput,
  AgentSnapshot,
  AgentSnapshotRootReference,
  AgentReferenceSummary,
  AgentThreadRoute,
  AgentThreadRouteInput,
  ChannelConfig,
  ChickpeaCutoverActivation,
  ChickpeaCutoverPreflight,
  CustomAgentConfig,
  ConnectionAccount,
  ConnectionAccountInput,
  EnsureWorkspaceInstallationInput,
  PrepareChickpeaCutoverInput,
  RollbackChickpeaCutoverInput,
  SlackPublicContextEntry,
  SlackPublicContextEntryInput,
  RecentSlackAgentRepliesInput,
  RecentSlackAgentReply,
  RecentSlackPublicContextInput,
  AgentModelRole,
  AgentModelRoleInput,
  NonChatModelRole,
  WorkspaceModelDefault,
  WorkspaceModelDefaultInput,
  WorkspaceModelRole,
  WorkspaceModelRoleInput,
  WorkspaceInstallation,
  WorkspaceInstallationPatch,
} from './types.ts';
import type { MemoryRpcRequest, MemoryRpcResponse } from '../memory/types.ts';
import type { RoutineRpcRequest, RoutineRpcResponse } from '../routines/types.ts';
import type { RoutineDayPostRpcRequest, RoutineDayPostRpcResponse } from '../routines/day-post-types.ts';
import type { RecipeRoutineRpcRequest, RecipeRoutineRpcResponse } from '../routines/recipe-types.ts';
import type { RoutineEventRpcRequest, RoutineEventRpcResponse } from '../routines/event-types.ts';
import type { ConfigRecipeRpcRequest, ConfigRecipeRpcResponse } from './agent-recipe-store.ts';
import type { RoutineRecoveryRpcRequest, RoutineRecoveryRpcResponse } from '../routines/recovery-types.ts';
import type { UsageRpcRequest, UsageRpcResponse } from '../usage/types.ts';
import type { WorkRpcRequest, WorkRpcResponse } from '../work/types.ts';
import type { BoardExecuteRequest, BoardExecuteResponse } from '../board/types.ts';
import type {
  WebChatPanelRequest, WebChatPanelResponse, WebChatRequest, WebChatResponse, WebRetirementRequest, WebRetirementResponse,
} from '../web-chat/types.ts';
import type { IdentityRpcRequest, IdentityRpcResponse } from '../identity/types.ts';
import type { ManagementRpcRequest, ManagementRpcResponse } from '../management/types.ts';
import type { UiSurfaceRpcRequest, UiSurfaceRpcResponse } from '../slack/ui/surface-store.ts';
import type { SlackManagementIdentity } from '../management/slack-tools.ts';
import type {
  HostSlackManagementApprovalResult,
  SlackManagementApprovalRpcRequest,
} from '../management/slack-approval.ts';
import type {
  SlackLatestAgentTurnQuery,
  SlackMessageQuery,
  SlackProposalApprovalQuery,
  SlackProposalApprovalTurn,
  SlackTypedMessage,
} from '../slack/turn-jobs.ts';
import type {
  ThreadRunnerTurnKind,
  ThreadRunnerTurnOp,
  ThreadRunnerTurnResult,
} from '../slack/thread-runner-rpc.ts';
import type {
  SlackScheduleActionOutcome,
  SlackScheduleActionRpcRequest,
} from '../management/slack-schedule-actions.ts';
import type {
  WorkspaceManagementToolArguments,
  WorkspaceManagementToolName,
  WorkspaceManagementToolResult,
} from '../management/tool-adapter.ts';
import type {
  SlackCanonicalAdmissionInput,
  SlackWebTurnAdmissionRequest,
  SlackWebTurnAdmissionResponse,
  SlackCanonicalAdmissionResult,
  SlackDeliveryNote,
  SlackEditAdmission,
  SlackFrontDeskHandoffNote,
  SlackDirectDelivery,
  SlackDirectDeliveryResult,
} from '../slack/claim-store.ts';
import type { SlackMessageEdit } from '../slack/edits.ts';
import type { AgentAppBot } from '../slack/agent-app-bots.ts';
import type { SlackRunSpeaker } from '../slack/installation-execution.ts';
import type {
  FlueDispatchEnvelopeV1,
  FlueDispatchReceiptV1,
  FlueObservationTarget,
  FlueSettlementCheckpointV1,
  FlueTurnObservationV1,
  SlackAgentBinding,
  SlackAgentBindingExpectation,
  TurnDirectThreadQuery,
  TurnFoldClaim,
  TurnFoldRequest,
  TurnJob,
  TurnSteeringDecision,
  TurnSteeringRequest,
  TurnStopFinish,
} from '../slack/turn-job-types.ts';
import type { SlackRunFactsView } from '../slack/status-registry.ts';
import type { ReceiptReaction, SlackInteractionIntent } from '../slack/interaction-intent.ts';
import type { ThreadImageRecord } from '../slack/thread-images.ts';
import type { TurnEnvelopeV1 } from '../agents/turn-envelope.ts';
import type { InstallationWorkspaceObject } from '../state/object-inventory.ts';
import type { GatewayInboxDrainCounts } from '../slack/gateway/inbox.ts';
import type { GatewayAdmissionResult, GatewayInboundDelivery } from '../slack/gateway/protocol.ts';
import type {
  SlackAppendBooking,
  SlackAppendReservation,
  SlackReadMethod,
  SlackPresentationTransitionInput,
  SlackPresentationTransitionResult,
  SlackRunPresentation,
  SlackPresentationSummary,
  SlackPresentationRoot,
} from '../slack/run-presentations.ts';
import type { TypedActivityStatus } from '../activity/status.ts';
import { deploymentTenancy, installationObjectName } from './installation-scope.ts';
import type { StateRead } from './turn-reads.ts';
import type { InstallationIdentity } from '../identity/installation-binding.ts';

export type { TurnJob } from '../slack/turn-job-types.ts';

/**
 * Wire contract between the Cloudflare store proxies and the TagStateStore
 * Durable Object (src/cloudflare.ts). Lives in a target-neutral module so BOTH
 * sides compile against the one definition — the DO implements it, the proxies
 * consume it, and a drift between them is a type error instead of a runtime
 * RPC surprise.
 *
 * Every method returns an explicit `{ok}` envelope rather than throwing across
 * the RPC boundary: workerd serializes thrown errors down to a bare
 * message-only Error, which would force the proxies to re-classify domain
 * errors by matching message text (the exact fragility src/config/errors.ts
 * exists to prevent). The envelope carries a stable machine `code` plus the
 * constructor args, so the proxy re-throws the SAME typed errors the node
 * backend throws and route boundaries stay `instanceof`-based on both targets.
 *
 * Args and returns are JSON-clonable; `undefined` results travel as `null`
 * (structured clone would carry `undefined`, but keeping the wire shape plain
 * JSON keeps it dumpable/loggable and independent of clone semantics).
 */

export type StateRpcErrorCode =
  | 'unknown_agent'
  | 'agent_exists'
  | 'agent_revision_conflict'
  | 'agent_connection_credential_conflict'
  | 'reserved_agent_identity'
  | 'workspace_model_default_revision_conflict'
  | 'model_role_revision_conflict'
  | 'agent_still_assigned'
  | 'agent_still_referenced'
  | 'channel_revision_conflict'
  | 'connection_account_already_bound'
  | 'connection_account_revision_conflict'
  | 'managed_remote_account_already_used'
  | 'managed_sign_in_group_conflict'
  | 'identity'
  | 'management'
  | 'memory'
  | 'routine'
  | 'usage'
  | 'work'
  | 'board'
  | 'slack_presentation'
  | 'internal';

interface StateRpcError {
  code: StateRpcErrorCode;
  /** Human-readable failure text (safe to log; never shown to Slack users). */
  message: string;
  /** Typed-error constructor args, keyed per code (e.g. agentId, keys). */
  details?: Record<string, string>;
}

export type StateRpcResult<T> = { ok: true; value: T } | { ok: false; error: StateRpcError };

export interface SlackRuntimeDrainCounts {
  pendingLegacyTurnJobs: number;
  pendingLedgerTurnJobs: number;
  pendingSlackInteractionCleanups: number;
  recoveryRequiredTurnJobs: number;
}

export interface SlackTurnRecoveryItem {
  id: string;
  executionAuthority: 'legacy' | 'ledger';
  reason: string;
  enqueuedAt: number;
}

type RuntimeDrainCategories = SlackRuntimeDrainCounts & GatewayInboxDrainCounts & {
  executingRuns: number;
  admittingOrRunningRoutineOccurrences: number;
};

export interface RuntimeDrainStatus {
  drained: boolean;
  categories: RuntimeDrainCategories;
}

/** One trusted Slack management invocation. On Cloudflare this crosses into
 * the state owner once, then runs against its local stores instead of issuing
 * one Durable Object RPC for every service read and write. */
export interface SlackWorkspaceManagementRpcRequest {
  /** A scheduled or practice run's identity reaches only the calls the host admits without a Slack message. */
  signal: SlackManagementIdentity;
  name: WorkspaceManagementToolName;
  args: WorkspaceManagementToolArguments[WorkspaceManagementToolName];
}

export function buildRuntimeDrainStatus(
  categories: RuntimeDrainCategories,
): RuntimeDrainStatus {
  return {
    drained: Object.values(categories).every((count) => count === 0),
    categories,
  };
}

/**
 * A queued Slack turn, handed from the events handler to the state Durable
 * Object so its `alarm()` can run the turn AFTER the events ack — the Cloudflare
 * turn-horizon fix. On Cloudflare a turn driven inside the events invocation's
 * `waitUntil` is cancelled ~30s after the response, killing any longer model
 * turn; a DO alarm handler gets the platform's 15-minute wall-time budget
 * instead, so the alarm relay is what lets a slow keyless turn finish and
 * deliver. Every field is JSON-clonable (the whole job crosses the RPC boundary
 * and is persisted as JSON): `turn` is the normalized turn, `assignment` is the
 * SAME resolved assignment/snapshot the handler already computed (re-resolving
 * in the alarm could drift), and `id` is the idempotency key (the message
 * claim key) so a duplicate enqueue is ignored.
 */
export interface TurnPullRequestProgress {
  number: number;
  url: string;
  repository: string;
  branch?: string;
}

export interface SlackInteractionProgress {
  /**
   * The turn's one reaction receipt, on the message it names: `created` says
   * Chickpea added it, so only then is it ever removed (`reactions.remove`
   * is not scoped to the code path that added it).
   */
  acknowledgment?: {
    channelId: string;
    messageTs: string;
    name: string;
    created: boolean;
    cleanup: 'pending' | 'done';
    /**
     * A receipt admission recorded (KTD9): `seen_mid_run` is the 👀 on a
     * message posted while its thread's run was in progress. Absent for a
     * turn's own work acknowledgment.
     */
    reaction?: ReceiptReaction;
    /**
     * A run has read the message, so its 👀 becomes 👍 (`read`): `owed`
     * once the state store records the read, `done` once the 👍 replaced it
     * (`name` then names the 👍). While owed, a removal takes off both
     * emoji, since a swap may have added the 👍 before recording it.
     */
    read?: 'owed' | 'done';
  };
  checklist?: {
    channelId: string;
    threadTs: string;
    messageTs: string;
    cleanup: 'pending' | 'done';
    terminal?: 'success' | 'error';
    supersededByNative?: boolean;
  };
}

export type SlackInteractionProgressPatch = Partial<SlackInteractionProgress>;

export interface TurnProgress {
  interactionIntent?: SlackInteractionIntent;
  slackInteraction?: SlackInteractionProgress;
  pullRequest?: TurnPullRequestProgress;
  usageTelemetry?: {
    executionId: string;
    admission?: 'recorded' | 'timed_out' | 'failed';
    terminal?: 'recorded' | 'timed_out' | 'failed';
    repair?: 'recorded' | 'timed_out' | 'failed';
  };
}

/**
 * Flat RPC surface of the state Durable Object stub: all four store domains
 * (config, snapshots, slack claims/threads, settings), one method per
 * operation, promise-returning as seen from the caller side of the stub.
 */
export interface TagStateRpc {
  workspaceManagementInvoke(
    request: SlackWorkspaceManagementRpcRequest,
  ): Promise<WorkspaceManagementToolResult>;
  slackScheduleActionInvoke(
    request: SlackScheduleActionRpcRequest,
  ): Promise<SlackScheduleActionOutcome>;
  /** Apply one approved management proposal from a Slack turn. Never replayed. */
  slackManagementApprovalInvoke(
    request: SlackManagementApprovalRpcRequest,
  ): Promise<HostSlackManagementApprovalResult>;
  // -- identity and organization authorization ----------------------------
  identityExecute(request: IdentityRpcRequest): Promise<StateRpcResult<IdentityRpcResponse>>;
  // -- requester-bound workspace management ledger -----------------------
  managementExecute(
    request: ManagementRpcRequest,
  ): Promise<StateRpcResult<ManagementRpcResponse>>;
  // -- durable interactive Slack surfaces ----------------------------------
  uiSurfaceExecute(request: UiSurfaceRpcRequest): Promise<StateRpcResult<UiSurfaceRpcResponse>>;
  // -- config: agents ------------------------------------------------------
  configListAgents(): Promise<StateRpcResult<CustomAgentConfig[]>>;
  configListUserAgents(): Promise<StateRpcResult<CustomAgentConfig[]>>;
  /** Added after configListAgents: a store on older code lacks it (CfConfigStore.listAgentAppBots). */
  configListAgentAppBots(): Promise<StateRpcResult<AgentAppBot[]>>;
  configModelConnection(vendor: Vendor): Promise<StateRpcResult<ModelConnection>>;
  configGetAgent(agentId: string): Promise<StateRpcResult<CustomAgentConfig>>;
  configGetAgentFirstAsk(agentId: string): Promise<StateRpcResult<string | null>>;
  configMaterializeChickpeaAgent(): Promise<StateRpcResult<CustomAgentConfig>>;
  configCreateAgent(
    agent: AgentCreateInput,
    creationFence?: AgentCreationFence,
    firstAsk?: string,
  ): Promise<StateRpcResult<CustomAgentConfig>>;
  configUpdateAgent(
    agentId: string,
    patch: ConfigAgentPatch,
    expectedRevision?: number,
  ): Promise<StateRpcResult<CustomAgentConfig>>;
  configMarkOAuthReauthorizationRequired(
    target: OAuthReauthorizationTarget,
  ): Promise<StateRpcResult<boolean>>;
  configMarkApiCredentialReady(target: ApiCredentialTarget): Promise<StateRpcResult<boolean>>;
  configDeleteAgent(
    agentId: string,
    expectedRevision?: number,
    expectedCredentialIncarnation?: string,
  ): Promise<StateRpcResult<boolean>>;
  configArchiveAgent(
    agentId: string,
    options?: {
      replacementDefaultAgentId?: string;
      expectedRevision?: number;
      expectedCredentialIncarnation?: string;
    },
  ): Promise<StateRpcResult<CustomAgentConfig>>;
  configRestoreAgent(
    agentId: string,
    expectedRevision?: number,
    expectedCredentialIncarnation?: string,
  ): Promise<StateRpcResult<CustomAgentConfig>>;
  configEnsureWorkspaceInstallation(
    input: EnsureWorkspaceInstallationInput,
  ): Promise<StateRpcResult<WorkspaceInstallation>>;
  configRetainGatewayInstallation(input: RetainGatewayInstallationInput): Promise<StateRpcResult<boolean>>;
  configRefreshGatewayClaimSetup(input: RefreshGatewayClaimSetupInput): Promise<StateRpcResult<boolean>>;
  configGetWorkspaceInstallation(
    workspaceId: string,
  ): Promise<StateRpcResult<WorkspaceInstallation | null>>;
  configListWorkspaceInstallations(): Promise<StateRpcResult<WorkspaceInstallation[]>>;
  configUpdateWorkspaceInstallation(
    workspaceId: string,
    patch: WorkspaceInstallationPatch,
    expectedRevision?: number,
  ): Promise<StateRpcResult<WorkspaceInstallation>>;
  configSetWorkspaceDefaultAgent(
    workspaceId: string,
    agentId: string,
    expectedRevision?: number,
  ): Promise<StateRpcResult<WorkspaceInstallation>>;
  configGetWorkspaceModelDefault(
    workspaceId: string,
  ): Promise<StateRpcResult<WorkspaceModelDefault | null>>;
  configPutWorkspaceModelDefault(
    input: WorkspaceModelDefaultInput,
    expectedRevision?: number,
  ): Promise<StateRpcResult<WorkspaceModelDefault>>;
  configGetWorkspaceModelRole(
    workspaceId: string,
    role: NonChatModelRole,
  ): Promise<StateRpcResult<WorkspaceModelRole | null>>;
  configPutWorkspaceModelRole(
    input: WorkspaceModelRoleInput,
    expectedRevision?: number,
  ): Promise<StateRpcResult<WorkspaceModelRole>>;
  configGetAgentModelRole(
    agentId: string,
    role: NonChatModelRole,
  ): Promise<StateRpcResult<AgentModelRole | null>>;
  configPutAgentModelRole(
    input: AgentModelRoleInput,
    expectedRevision?: number,
  ): Promise<StateRpcResult<AgentModelRole>>;
  configUpdateAgentWithModelRoles(
    agentId: string,
    patch: ConfigAgentPatch,
    roles: readonly AgentModelRolePatch[],
    expectedRevision?: number,
  ): Promise<StateRpcResult<CustomAgentConfig>>;
  configPrepareChickpeaCutover(
    input: PrepareChickpeaCutoverInput,
  ): Promise<StateRpcResult<ChickpeaCutoverPreflight>>;
  configPreflightChickpeaCutover(
    workspaceId: string,
  ): Promise<StateRpcResult<ChickpeaCutoverPreflight>>;
  configActivateChickpeaCutover(
    input: ActivateChickpeaCutoverInput,
  ): Promise<StateRpcResult<ChickpeaCutoverActivation>>;
  configRollbackChickpeaCutover(
    input: RollbackChickpeaCutoverInput,
  ): Promise<StateRpcResult<ChickpeaCutoverPreflight>>;
  configListAgentChannelGrants(
    workspaceId?: string,
    channelId?: string,
  ): Promise<StateRpcResult<AgentChannelGrant[]>>;
  configPutAgentChannelGrant(
    input: AgentChannelGrantInput,
    expectedRevision?: number,
  ): Promise<StateRpcResult<AgentChannelGrant>>;
  configDeleteAgentChannelGrant(
    workspaceId: string,
    channelId: string,
    agentId: string,
  ): Promise<StateRpcResult<boolean>>;
  configGetAgentThreadRoute(
    workspaceId: string,
    channelId: string,
    threadTs: string,
  ): Promise<StateRpcResult<AgentThreadRoute | null>>;
  configPutAgentThreadRoute(
    input: AgentThreadRouteInput,
    expectedRevision?: number,
  ): Promise<StateRpcResult<AgentThreadRoute>>;
  configDeleteAgentThreadRoute(
    workspaceId: string,
    channelId: string,
    threadTs: string,
  ): Promise<StateRpcResult<boolean>>;
  configListSlackPublicContext(
    workspaceId: string,
    channelId: string,
    rootTs: string,
  ): Promise<StateRpcResult<SlackPublicContextEntry[]>>;
  configListRecentSlackPublicContext(
    input: RecentSlackPublicContextInput,
  ): Promise<StateRpcResult<SlackPublicContextEntry[]>>;
  configListRecentSlackAgentReplies(
    input: RecentSlackAgentRepliesInput,
  ): Promise<StateRpcResult<RecentSlackAgentReply[]>>;
  configPutSlackPublicContext(
    input: SlackPublicContextEntryInput,
  ): Promise<StateRpcResult<SlackPublicContextEntry>>;
  configSeedSlackPublicContext(
    inputs: SlackPublicContextEntryInput[],
  ): Promise<StateRpcResult<number>>;
  configDeleteSlackPublicContextMessage(
    workspaceId: string,
    channelId: string,
    rootTs: string,
    messageTs: string,
  ): Promise<StateRpcResult<boolean>>;
  configDeleteSlackPublicContextRoot(
    workspaceId: string,
    channelId: string,
    rootTs: string,
  ): Promise<StateRpcResult<number>>;
  configListConnectionAccounts(
    workspaceId: string,
  ): Promise<StateRpcResult<ConnectionAccount[]>>;
  configPutConnectionAccount(
    input: ConnectionAccountInput,
    expectedRevision?: number,
  ): Promise<StateRpcResult<ConnectionAccount>>;
  configCreateAgentOwnedConnection(
    input: AgentOwnedConnectionInput,
  ): Promise<StateRpcResult<AgentOwnedConnection>>;
  configBeginUnusedDisconnect(id: string, revision: number): Promise<StateRpcResult<ConnectionAccount | null>>;
  configFinishUnusedDisconnect(id: string, revision: number, lifecycle: ConnectionAccount['lifecycle']): Promise<StateRpcResult<ConnectionAccount>>;
  configSaveManagedSelection(
    account: ConnectionAccount, expected: AgentConnectionBinding, next: AgentConnectionBindingInput,
  ): Promise<StateRpcResult<AgentOwnedConnection | null>>;
  configApplySignInGroup(
    change: SignInGroupChange,
  ): Promise<StateRpcResult<ConnectionAccount[]>>;
  configReleaseSignInReference(input: {
    connectionAccountId: string;
    expectedRevision: number;
  }): Promise<StateRpcResult<SignInReferenceRelease>>;
  configListAgentConnectionBindings(
    agentId: string,
  ): Promise<StateRpcResult<AgentConnectionBinding[]>>;
  configGetAgentConnectionBindingForAccount(
    connectionAccountId: string,
  ): Promise<StateRpcResult<AgentConnectionBinding | null>>;
  configPutAgentConnectionBinding(
    input: AgentConnectionBindingInput,
  ): Promise<StateRpcResult<AgentConnectionBinding>>;
  configPutAgentConnectionBindingIfUnchanged(
    expected: AgentConnectionBinding,
    next: AgentConnectionBindingInput,
    expectedAccountRevision?: number,
  ): Promise<StateRpcResult<AgentConnectionBinding | null>>;
  configListAgentScheduleReferences(
    agentId: string,
  ): Promise<StateRpcResult<AgentScheduleReference[]>>;
  configSummarizeAdoptionInventory(): Promise<StateRpcResult<AdoptionInventorySummary>>;
  configGetAgentScheduleReference(
    scheduleId: string,
  ): Promise<StateRpcResult<AgentScheduleReference | null>>;
  configPutAgentScheduleReference(
    input: AgentScheduleReferenceInput,
    expectedRevision?: number,
  ): Promise<StateRpcResult<AgentScheduleReference>>;
  configRetireAgentScheduleReference(
    scheduleId: string,
  ): Promise<StateRpcResult<boolean>>;
  configListChannels(): Promise<StateRpcResult<ChannelConfig[]>>;
  configGetChannel(
    workspaceId: string,
    channelId: string,
  ): Promise<StateRpcResult<ChannelConfig | null>>;
  configPutChannel(
    channel: ChannelConfig,
    expectedRevision?: number,
  ): Promise<StateRpcResult<ChannelConfig>>;
  configRefreshChannelLabel(
    workspaceId: string,
    channelId: string,
    label: string,
  ): Promise<StateRpcResult<boolean>>;
  configGetAgentReferences(agentId: string): Promise<StateRpcResult<AgentReferenceSummary>>;
  // -- agent snapshots -----------------------------------------------------
  snapshotGet(threadKey: string): Promise<StateRpcResult<AgentSnapshot | null>>;
  snapshotPutIfAbsent(
    threadKey: string,
    snapshot: AgentSnapshot,
  ): Promise<StateRpcResult<AgentSnapshot>>;
  snapshotReplace(
    threadKey: string,
    snapshot: AgentSnapshot,
  ): Promise<StateRpcResult<AgentSnapshot>>;
  snapshotListLiveRootsByAgent(
    agentId: string,
  ): Promise<StateRpcResult<AgentSnapshotRootReference[]>>;
  // -- slack claims + thread registry --------------------------------------
  claim(key: string): Promise<StateRpcResult<boolean>>;
  release(key: string): Promise<StateRpcResult<null>>;
  threadStart(key: string): Promise<StateRpcResult<null>>;
  threadHas(key: string): Promise<StateRpcResult<boolean>>;
  threadActiveWorkGet(key: string): Promise<StateRpcResult<boolean>>;
  threadActiveWorkSet(
    key: string,
    generation: string,
    active: boolean,
  ): Promise<StateRpcResult<null>>;
  admitSlackTurn(
    input: SlackCanonicalAdmissionInput,
  ): Promise<StateRpcResult<SlackCanonicalAdmissionResult>>;
  /** A person's edit of a message whose turn is queued or running (SlackStateLogic.admitEdit). */
  slackTurnAdmitEdit(edit: SlackMessageEdit): Promise<StateRpcResult<SlackEditAdmission>>;
  slackAgentBindingPin(
    input: SlackAgentBinding,
    expected?: SlackAgentBindingExpectation,
  ): Promise<StateRpcResult<SlackAgentBinding>>;
  slackAgentBindingGet(
    continuityKey: string,
  ): Promise<StateRpcResult<SlackAgentBinding | null>>;
  slackFlueDispatchPrepare(
    id: string,
    message: string,
    observation: FlueTurnObservationV1,
    /** Additive and optional: an older host simply omits the inventory. */
    threadImages?: readonly ThreadImageRecord[],
    /** Additive and optional: host-admitted List ids for this exact turn. */
    admittedListIds?: readonly string[],
    /** Additive and optional: the per-turn settings envelope to freeze. */
    turnEnvelope?: TurnEnvelopeV1,
    threadFileIds?: readonly string[],
    /** Additive and optional: an older store ignores it, and the turn's first request stays lean. */
    workspaceChangeTools?: boolean,
  ): Promise<StateRpcResult<FlueDispatchEnvelopeV1>>;
  /** The settings envelope frozen with a turn's dispatch; the Agent reads it once per turn. */
  slackTurnEnvelopeGet(id: string): Promise<StateRpcResult<TurnEnvelopeV1 | null>>;
  /**
   * A retained turn's run when its stored speaker is its Agent app's own bot,
   * so a thread runner's repair edits with that bot; null for any other turn.
   * Added after the runner's repair: a store on older code lacks it
   * (CfSlackStateStore.ownBotRun).
   */
  slackOwnBotRun(id: string): Promise<StateRpcResult<SlackRunSpeaker | null>>;
  /**
   * Record a coding workspace's Sandbox or coding worker in the object
   * inventory before its opener addresses it. Idempotent; a store serving
   * no installation of many records nothing.
   */
  slackWorkspaceObjectRecord(object: InstallationWorkspaceObject): Promise<StateRpcResult<null>>;
  slackFlueExistingInstanceReconcile(
    id: string,
    uid: string,
  ): Promise<StateRpcResult<FlueDispatchEnvelopeV1>>;
  slackFlueReceiptRecord(
    id: string,
    receipt: FlueDispatchReceiptV1,
  ): Promise<StateRpcResult<FlueDispatchReceiptV1>>;
  slackFlueSettlementRecord(
    id: string,
    settlement: FlueSettlementCheckpointV1,
  ): Promise<StateRpcResult<FlueSettlementCheckpointV1>>;
  engineStart(request: import('./engine-authority.ts').EngineStart, scoped?: true): Promise<StateRpcResult<Awaited<ReturnType<typeof import('./engine-source.ts').authorizeEarlySource>>>>;
  engineScope(engine: import('../sandbox/native/engine-spec.ts').EngineId): Promise<StateRpcResult<{ installation: string; connection: string } | null>>;
  engineRenew(id: string): Promise<StateRpcResult<boolean>>;
  engineRejected(engine: import('../sandbox/native/engine-spec.ts').EngineId, id: string, proof?: string): Promise<StateRpcResult<boolean>>;
  pictureAuthority(request: import('./engine-authority.ts').PictureAuthority):
    Promise<StateRpcResult<import('../sandbox/native/engine-source-contract.ts').PictureSource | null>>;
  engineAuthority(request: EngineAuthorityRequest | OccurrenceAuthority, scoped?: true): Promise<StateRpcResult<EngineAuthorityReply>>;
  slackFlueObservationMatch(
    instanceId: string,
    submissionId?: string,
  ): Promise<StateRpcResult<FlueObservationTarget | null>>;
  /** A live test run's plan for its instance, binding its first submission (TestRunStoreLogic.bindModelAccess). */
  testRunModelAccessBind(
    instanceId: string,
    submissionId: string,
  ): Promise<StateRpcResult<{ runtimePlan: unknown } | null>>;
  /** Admission and dispatch of one test run, in the state store (state/test-run-lifecycle.ts). */
  testRunStart(request: TestRunStartRequest): Promise<StateRpcResult<TestRunStartResult>>;
  testRunReplay(query: TestRunReplayQuery): Promise<StateRpcResult<TestRunView | null>>;
  testRunObserve(query: TestRunQuery): Promise<StateRpcResult<TestRunView | null>>;
  /** The caller's practice runs of one Agent from the last hour, read only (TestRunStoreLogic.list). */
  testRunList(query: PracticeRunsQuery): Promise<StateRpcResult<PracticeRunListing[]>>;
  /** What the store kept of one step's cut result, read only (TestRunStoreLogic.stepResult). */
  testRunStepResult(query: TestRunStepQuery): Promise<StateRpcResult<TestRunStepResult | null>>;
  slackTurnRecoveryRequired(id: string, reason: string): Promise<StateRpcResult<null>>;
  slackTurnRecoveryList(limit: number): Promise<StateRpcResult<SlackTurnRecoveryItem[]>>;
  slackInstallationRecoveryRetry(workspaceId: string): Promise<StateRpcResult<number>>;
  slackTurnRecoveryResolve(id: string): Promise<StateRpcResult<boolean>>;
  slackInstallationPendingDeliveryCount(workspaceId: string): Promise<StateRpcResult<number>>;
  slackInteractionProgressRecord(
    id: string,
    patch: SlackInteractionProgressPatch,
  ): Promise<StateRpcResult<null>>;
  slackPresentationGet(
    runId: string,
  ): Promise<StateRpcResult<SlackRunPresentation | null>>;
  slackProposalApprovalTurns(
    input: SlackProposalApprovalQuery,
  ): Promise<StateRpcResult<SlackProposalApprovalTurn[]>>;
  slackLatestAgentTurn(
    input: SlackLatestAgentTurnQuery,
  ): Promise<StateRpcResult<string | null>>;
  slackTypedMessage(
    input: SlackMessageQuery,
  ): Promise<StateRpcResult<SlackTypedMessage | null>>;
  slackPresentationLatestThreadGeneration(
    root: Pick<SlackPresentationRoot, 'workspaceId' | 'channelId' | 'threadTs'>,
  ): Promise<StateRpcResult<number | null>>;
  slackPresentationTransition(
    input: SlackPresentationTransitionInput,
  ): Promise<StateRpcResult<SlackPresentationTransitionResult>>;
  slackPresentationReserveAppend(
    workspaceId: string,
  ): Promise<StateRpcResult<SlackAppendBooking>>;
  slackPresentationAppendCooldown(
    workspaceId: string,
  ): Promise<StateRpcResult<number | null>>;
  slackPresentationApplyCooldown(
    workspaceId: string,
    retryAfterMs: number,
  ): Promise<StateRpcResult<{ cooldownUntil: number; budgetVersion: number }>>;
  slackPresentationReserveActivityStatus(
    workspaceId: string,
  ): Promise<StateRpcResult<SlackAppendReservation>>;
  slackPresentationApplyActivityStatusCooldown(
    workspaceId: string,
    retryAfterMs: number,
  ): Promise<StateRpcResult<{ cooldownUntil: number; budgetVersion: number }>>;
  slackReserveRead(
    workspaceId: string,
    method: SlackReadMethod,
  ): Promise<StateRpcResult<SlackAppendReservation>>;
  slackApplyReadCooldown(
    workspaceId: string,
    method: SlackReadMethod,
    retryAfterMs: number,
  ): Promise<StateRpcResult<{ cooldownUntil: number; budgetVersion: number }>>;
  slackPresentationRepairList(
    limit: number,
  ): Promise<StateRpcResult<SlackRunPresentation[]>>;
  slackPresentationMaintain(
    limit: number,
  ): Promise<StateRpcResult<{ finalizedPurged: number; expiredTombstoned: number }>>;
  slackPresentationSummary(
    workspaceId: string,
  ): Promise<StateRpcResult<SlackPresentationSummary>>;
  // -- operator settings ---------------------------------------------------
  settingGet(key: string): Promise<StateRpcResult<string | null>>;
  settingGetMany(keys: readonly string[]): Promise<StateRpcResult<(string | null)[]>>;
  settingSet(key: string, value: string): Promise<StateRpcResult<null>>;
  settingDelete(key: string): Promise<StateRpcResult<null>>;
  settingApplyPatch(patch: SettingsPatch): Promise<StateRpcResult<boolean>>;
  settingMergeStringSet(
    key: string,
    values: readonly string[],
  ): Promise<StateRpcResult<string[]>>;
  workspaceConnection(request: ConnectionRequest): Promise<StateRpcResult<ConnectionResult>>;
  encryptedCredentialGet(
    key: string,
  ): Promise<StateRpcResult<EncryptedCredentialRevision | null>>;
  encryptedCredentialReplace(
    input: ReplaceEncryptedCredentialRevisionInput,
  ): Promise<StateRpcResult<EncryptedCredentialRevision | null>>;
  encryptedCredentialDelete(
    key: string,
    expectedRevision: string,
  ): Promise<StateRpcResult<boolean>>;
  /** Settings and encrypted revisions, fenced and written in one transaction. */
  encryptedCredentialPatch(patch: CredentialSettingsPatch): Promise<StateRpcResult<boolean>>;
  /** Encrypted revisions per class and key ID; no value is read. */
  encryptedCredentialCensus(): Promise<StateRpcResult<EncryptedCredentialCensusRow[]>>;
  /** The revisions whose key starts with `prefix`, compared literally. */
  encryptedCredentialList(prefix: string): Promise<StateRpcResult<EncryptedCredentialRevision[]>>;
  modelCredentialRead(providerId: string): Promise<StateRpcResult<ModelCredentialRecord | null>>;
  /** Version-fenced: metadata and envelope publish (or the envelope goes) in one transaction. */
  modelCredentialPublish(input: PublishModelCredentialInput): Promise<StateRpcResult<boolean>>;
  /** Version- and key-fenced re-encryption of the current envelope; the version stays. */
  modelCredentialRewrap(input: RewrapModelCredentialInput): Promise<StateRpcResult<boolean>>;
  // -- memory + generic audit envelope ------------------------------------
  memoryExecute(request: MemoryRpcRequest): Promise<StateRpcResult<MemoryRpcResponse>>;
  configDeleteAgentWithMemory(
    agentId: string,
    idempotencyKey: string,
    expectedRevision: number,
    expectedCredentialIncarnation: string,
  ): Promise<StateRpcResult<boolean>>;
  // -- routines + scheduled-work audit ------------------------------------
  routinesExecute(request: RoutineRpcRequest, engineSchedules?: 1): Promise<StateRpcResult<RoutineRpcResponse>>;
  routinesDayPost(request: RoutineDayPostRpcRequest, engineSchedules?: 1): Promise<StateRpcResult<RoutineDayPostRpcResponse>>;
  /**
   * Agent recipes: Create's replay record and the setup that waits on an
   * Agent (configRecipe), and the fenced start of its schedules
   * (routinesRecipe). Added after routinesDayPost, and called with no
   * fallback: a store on older code rejects the call, and nothing runs.
   */
  configRecipe(request: ConfigRecipeRpcRequest): Promise<StateRpcResult<ConfigRecipeRpcResponse>>;
  routinesRecipe(request: RecipeRoutineRpcRequest): Promise<StateRpcResult<RecipeRoutineRpcResponse>>;
  /** The event inbox. A store on older code has no events: a claim finds none, and a request that would leave one fails. */
  routinesEvents(request: RoutineEventRpcRequest): Promise<StateRpcResult<RoutineEventRpcResponse>>;
  routinesRecovery(request: RoutineRecoveryRpcRequest, engineSchedules?: 1): Promise<StateRpcResult<RoutineRecoveryRpcResponse>>;
  // -- usage observability ------------------------------------------------
  usageExecute(request: UsageRpcRequest): Promise<StateRpcResult<UsageRpcResponse>>;
  // -- canonical Work ledger ----------------------------------------------
  workExecute(request: WorkRpcRequest): Promise<StateRpcResult<WorkRpcResponse>>;
  // -- Work Board ---------------------------------------------------------
  boardExecute(request: BoardExecuteRequest): Promise<StateRpcResult<BoardExecuteResponse>>;

  // -- Web conversations --------------------------------------------------
  webChatExecute(request: WebChatRequest): Promise<StateRpcResult<WebChatResponse>>;
  /** Admits work into a web conversation (WebChatStoreLogic.admitTurn). A store from before it admits none. */
  webChatAdmit(request: SlackWebTurnAdmissionRequest): Promise<StateRpcResult<SlackWebTurnAdmissionResponse>>;
  /** New chat (WebChatStoreLogic.retirement). */
  webChatRetire(request: WebRetirementRequest): Promise<StateRpcResult<WebRetirementResponse>>;
  /** What Admin's chat routes ask (WebChatStoreLogic.panel). A store from before it serves no route. */
  webChatPanel(request: WebChatPanelRequest): Promise<StateRpcResult<WebChatPanelResponse>>;
  runtimeDrainStatus(): Promise<StateRpcResult<RuntimeDrainStatus>>;
  maintainWork(at: number): Promise<StateRpcResult<null>>;
  // -- turn relay (Cloudflare turn-horizon fix) ----------------------------
  /**
   * Persist a turn job and arm the alarm so `alarm()` runs it past the events
   * ack. Resolves only after the write + `setAlarm` are durable, so the caller
   * can ack Slack knowing the turn survives regardless of the events
   * invocation's fate. Idempotent by `job.id` (a duplicate enqueue is ignored).
   */
  enqueueTurn(job: TurnJob): Promise<StateRpcResult<null>>;
  /**
   * Decide a matched stop or check-in (or report a plain message) against the
   * thread's undelivered rows in one transaction (KTD1); `enqueue` is written
   * in that transaction when the thread has nothing to steer. A new stop is
   * offered to its runner at once and stays in the retrying stop outbox until
   * the runner acknowledges it.
   */
  slackTurnSteer(
    request: TurnSteeringRequest,
    enqueue?: TurnJob,
  ): Promise<StateRpcResult<TurnSteeringDecision>>;
  /** The stopped ending drops (or, on a completion race, releases) the held rows; null without a stop. */
  slackTurnStopFinish(
    headId: string,
    outcome: 'dropped' | 'released',
  ): Promise<StateRpcResult<TurnStopFinish | null>>;
  /**
   * Claim a head's follow-ups for its Agent (TurnJobStoreLogic.fold): a late
   * fold from the Agent's would-stop. Only a head its thread runner runs
   * takes any; a repeat returns the same rows.
   */
  slackTurnFold(request: TurnFoldRequest): Promise<StateRpcResult<TurnFoldClaim>>;
  /** The newest message a head's run has read, for the Slack reading tools; null for an unknown row. */
  slackTurnReadThrough(headId: string): Promise<StateRpcResult<string | null>>;
  /** The sender's DM threads with an undelivered run (at most two), for a top-level stop or check-in. */
  slackTurnDirectThreads(query: TurnDirectThreadQuery): Promise<StateRpcResult<string[]>>;
  /**
   * Run facts of a turn this store's alarm executor runs, from its in-memory
   * status registry, for a check-in; null when it has none.
   */
  slackRunFacts(turnJobId: string): Promise<StateRpcResult<SlackRunFactsView | null>>;
  /**
   * Transactionally accept a normalized shared-gateway delivery and arm the
   * state alarm before returning a receipt to the authenticated session.
   */
  receiveGatewayHttp(input: {body: string; signature: string; url: string}): Promise<{status: number; body: unknown}>;
  admitGatewayDelivery(
    delivery: GatewayInboundDelivery,
  ): Promise<StateRpcResult<GatewayAdmissionResult>>;
  /**
   * The direct path's receipt (SlackStateStore.noteDelivery): wake the runner
   * the delivery's turn will be handed to, keep its receipt time, and verify
   * the installation's identity while the Worker admits the delivery.
   */
  noteSlackDelivery(note: SlackDeliveryNote): Promise<StateRpcResult<null>>;
  /**
   * The direct path's admission in one call (CHICKPEA_SLACK_ADMISSION=store):
   * the store admits a verified delivery on its own stores. A store on older
   * code lacks it; the Worker then admits as before (CfSlackStateStore.admitDelivery).
   */
  admitSlackDelivery(delivery: SlackDirectDelivery): Promise<StateRpcResult<SlackDirectDeliveryResult>>;
  /**
   * A thread runner's note that Chickpea's run decided a front desk hand-off
   * (SlackStateStore.noteFrontDeskHandoff): wake the runner the takeover turn
   * will be handed to and keep the decision time as that turn's receipt.
   */
  noteFrontDeskHandoff(note: SlackFrontDeskHandoffNote): Promise<StateRpcResult<null>>;
  /** Clone a completed authorization-link turn into one idempotent resume turn. */
  resumeTurnAfterOAuth(
    originalTaskId: string,
    continuationId: string,
  ): Promise<StateRpcResult<boolean>>;
  // -- status relay (Cloudflare cross-isolate activity narration) -----------
  /**
   * Forward safe activity observed inside the agent DO isolate to the status
   * registry living in this DO's isolate (where the alarm runs the turn). The
   * opaque generation fences delayed RPCs from later turns on the same thread.
   * Best-effort: a miss/closed turn or ambiguous concurrent-turn match is a
   * success, never an error. Only canonical sanitized activity crosses this seam.
   */
  observedStatus(
    instanceId: string,
    submissionId: string,
    status: TypedActivityStatus,
  ): Promise<StateRpcResult<null>>;
  // -- thread runner (the default turn executor) ---------------------------
  /**
   * One per-turn operation from the SlackThreadRunner executing that turn
   * (see src/slack/thread-runner-rpc.ts). Bounded calls per turn, none per poll.
   */
  threadRunnerTurn<K extends ThreadRunnerTurnKind>(
    op: ThreadRunnerTurnOp<K>,
  ): Promise<StateRpcResult<ThreadRunnerTurnResult<K>>>;
  /** Reads in one round trip, each answered as its own RPC would (null: not batched). */
  stateReadBatch(reads: readonly StateRead[]): Promise<Array<StateRpcResult<unknown> | null>>;
  /** Provisioning on a multi-installation host (installation-binding.ts). */
  bindInstallation(identity: InstallationIdentity): Promise<StateRpcResult<InstallationIdentity>>;
}

/**
 * Minimal structural view of the `env.TAG_STATE` Durable Object namespace
 * binding — just enough to obtain the singleton stub. Declared here (not via
 * workers-types) so the node lane compiles without Cloudflare's global types.
 */
interface TagStateNamespace {
  getByName(name: string, options?: { locationHint: TagStateLocationHint }): TagStateRpc;
}

export const TAG_STATE_LOCATION_HINT_VARIABLE = 'TAG_STATE_LOCATION_HINT';

/** Cloudflare's documented Durable Object location hints. */
export const TAG_STATE_LOCATION_HINTS = Object.freeze([
  'wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me',
] as const);

export type TagStateLocationHint = (typeof TAG_STATE_LOCATION_HINTS)[number];

/**
 * Where Cloudflare should create a state store that does not exist yet.
 * Cloudflare applies a hint only when it creates the object; an existing store
 * never moves. A value outside the documented list throws rather than being
 * ignored, because ignoring it would place every new store near its first
 * caller for good.
 */
export function tagStateLocationHint(env: Record<string, unknown> | undefined): TagStateLocationHint | undefined {
  const configured = env?.[TAG_STATE_LOCATION_HINT_VARIABLE];
  if (configured === undefined || configured === '') return undefined;
  if (!(TAG_STATE_LOCATION_HINTS as readonly unknown[]).includes(configured)) {
    throw new Error(`${TAG_STATE_LOCATION_HINT_VARIABLE} must be one of ${TAG_STATE_LOCATION_HINTS.join(', ')}, or unset.`);
  }
  return configured as TagStateLocationHint;
}

/**
 * The one state DO instance. ALL app state lives in a single named instance:
 * a singleton is what makes claim dedupe race-free (single-threaded DO) and
 * keeps every domain in one SQLite file, exactly like the node lane's
 * one-file state DB.
 */
export const TAG_STATE_INSTANCE = 'singleton';

export function tagStateInstanceName(env: Record<string, unknown> | undefined): string {
  const configured = env?.TAG_STATE_INSTANCE_NAME;
  if (configured !== undefined && deploymentTenancy(env) === 'installation') {
    // Each installation's store is named after it; a fixed name would merge them.
    throw new Error('TAG_STATE_INSTANCE_NAME cannot be set with installation tenancy.');
  }
  if (configured === undefined) return installationObjectName(env, TAG_STATE_INSTANCE);
  if (typeof configured !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(configured)) {
    throw new Error('TAG_STATE_INSTANCE_NAME must be a bounded Durable Object name.');
  }
  return configured;
}

/** Resolve the singleton state-DO stub from the worker/agent platform env. */
export function tagStateStub(env: Record<string, unknown> | undefined): TagStateRpc {
  if (!env) {
    throw new Error(
      'Cloudflare state backend requires the platform env (route handlers pass c.env; ' +
        'the agent passes getCloudflareContext().env)',
    );
  }
  const namespace = (env as { TAG_STATE?: TagStateNamespace }).TAG_STATE;
  if (!namespace || typeof namespace.getByName !== 'function') {
    throw new Error(
      'TAG_STATE Durable Object binding is missing — check wrangler.jsonc durable_objects.bindings',
    );
  }
  const name = tagStateInstanceName(env);
  const locationHint = tagStateLocationHint(env);
  if (!locationHint) return namespace.getByName(name);
  return namespace.getByName(name, { locationHint });
}
