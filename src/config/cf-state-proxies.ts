import type { ModelConnection, Vendor } from './model-routing.ts';
import {
  AgentConnectionCredentialConflictError,
  AgentRevisionConflictError,
  AgentExistsError,
  AgentStillAssignedError,
  AgentStillReferencedError,
  ChannelRevisionConflictError,
  ConnectionAccountAlreadyBoundError,
  ConnectionAccountRevisionConflictError,
  ManagedRemoteAccountAlreadyUsedError,
  ManagedSignInGroupConflictError,
  ModelRoleRevisionConflictError,
  ReservedAgentIdentityError,
  UnknownAgentError,
  WorkspaceModelDefaultRevisionConflictError,
} from './errors.ts';
import type { UiSurfaceRpcRequest } from '../slack/ui/surface-store.ts';
import type {
  PracticeRunsQuery,
  TestRunQuery,
  TestRunReplayQuery,
  TestRunStartRequest,
  TestRunStepQuery,
  TestRunStore,
} from '../management/test-run-types.ts';
import type {
  CredentialSettingsPatch,
  CredentialSettingsPatchStore,
  EncryptedCredentialWrite,
  EncryptedCredentialCensusStore,
  EncryptedCredentialListingStore,
  ModelCredentialStore,
  PublishModelCredentialInput,
  ReplaceEncryptedCredentialRevisionInput,
  RewrapModelCredentialInput,
  SettingsPatch,
  SettingsStore,
} from './settings-store.ts';
import type { AgentSnapshotStore } from './snapshot-store.ts';
import type { AgentIdentityField } from './agent-id.ts';
import type { AuditEvent, AuditEventFilter } from '../audit/types.ts';
import type {
  StateRpcResult,
  TagStateRpc,
  TurnPullRequestProgress,
} from './state-rpc.ts';
import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import type { UsagePersistenceEvent } from '../usage/runtime-recorder.ts';
import type { ModelRequestRecord, StoredModelRequestRecord } from '../usage/model-requests.ts';
import type { SlackInteractionIntent } from '../slack/interaction-intent.ts';
import type { SlackReadMethod, SlackRunPresentation } from '../slack/run-presentations.ts';
import type {
  ThreadRunnerTurnKind,
  ThreadRunnerTurnOp,
  ThreadRunnerTurnResult,
} from '../slack/thread-runner-rpc.ts';
import type { TurnExecutionPorts } from '../slack/turn-executor.ts';
import { BUILD_WEB_CONVERSATION_LEVEL } from '../slack/web-conversation-support.ts';
import type { TurnFoldRequest } from '../slack/turn-job-types.ts';

type RunnerTurnJobsPort = TurnExecutionPorts['turnJobs'];
import type {
  AdoptionInventorySummary,
  AgentCreationFence,
  AgentModelRolePatch,
  ConfigAgentPatch,
  ConfigStore,
  OAuthReauthorizationTarget,
  ApiCredentialTarget,
} from './store.ts';
import type {
  ActivateChickpeaCutoverInput,
  AgentCreateInput,
  AgentChannelGrant,
  AgentChannelGrantInput,
  AgentModelRole,
  AgentModelRoleInput,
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
  NonChatModelRole,
  WorkspaceModelDefault,
  WorkspaceModelDefaultInput,
  WorkspaceModelRole,
  WorkspaceModelRoleInput,
  WorkspaceInstallation,
  WorkspaceInstallationPatch,
} from './types.ts';
import { IdentityStateError } from '../identity/errors.ts';
import { timedStateRpc } from '../observability/runtime-latency.ts';
import { turnReads } from './turn-reads.ts';
import { isSandboxDisconnect } from '../sandbox/reconnect.ts';
import { type AgentAppBot, agentAppBots } from '../slack/agent-app-bots.ts';
import { withStoreFallback } from './store-fallback.ts';
import type {
  WebChatPanelRequest, WebChatPanelResponse, WebChatRequest, WebChatResponse, WebRetirementRequest, WebRetirementResponse, WebChatStore,
} from '../web-chat/types.ts';
import { BoardError, BoardStoreUpdatingError, type BoardErrorCode } from '../board/errors.ts';
import type {
  AnswerBoardTaskInput,
  AskBoardTaskInput,
  BoardExecuteRequest,
  BoardExecuteResponse,
  BoardStore,
  BoardTaskId,
  ClaimBoardTaskInput,
  ClaimNextBoardTaskInput,
  CompleteBoardTaskInput,
  CreateBoardTaskInput,
  FailBoardAskPostInput,
  ListBoardEventsInput,
  ListBoardTasksInput,
  RecordBoardOutboxDeliveryInput,
  RecordBoardOutboxRetryInput,
  UpdateBoardTaskInput,
} from '../board/types.ts';
import {
  ManagementError,
  type ManagementRpcRequest,
  type ManagementRpcResponse,
  type StaleChangeSetProposalOptions,
} from '../management/types.ts';
import type { ManagementStore } from '../management/store.ts';
import type {
  AdvanceAuthOperationInput,
  ActivateInvitationInput,
  ActivateFirstOwnerInput,
  AdmitSlackLoginInput,
  AdmitSlackOidcAttemptInput,
  BeginSlackAppCreationInput,
  BeginSlackCredentialRotationInput,
  BindSlackLoginBrowserIdentityInput,
  BindSlackMemberBrowserIdentityInput,
  AuthOperationKind,
  ClaimOwnerInput,
  ConsumeAuthOperationInput,
  ConsumeInvitationInput,
  CreateBrowserSessionRecordInput,
  CreateAuthOperationInput,
  CreateInvitationInput,
  CreateOwnerClaimInput,
  CreatePersonalTokenRecordInput,
  CreateSlackOAuthAttemptInput,
  CreateSlackOidcAttemptInput,
  CreateSlackRecoverySessionInput,
  AcquireSlackOAuthAttemptInput,
  AcquireSlackRecoveryOAuthInput,
  EnsureOrganizationInput,
  EnsureAuthControlInput,
  EnsureSlackCredentialControlInput,
  IdentityRpcRequest,
  IdentityRpcResponse,
  IdentityStore,
  RecordIdentityAuthAuditInput,
  RecordSlackAppCreationSuccessInput,
  PromoteSlackCredentialRevisionInput,
  PromoteSlackRecoveryCandidateInput,
  RewrapSlackCredentialRevisionInput,
  ResendInvitationInput,
  SetMembershipAccessOverlayInput,
  SlackSetupTransitionInput,
  ReserveSlackSetupTransactionInput,
  FailSlackAppCreationInput,
  MarkSlackSetupApprovalPendingInput,
  MarkSlackOAuthApprovalPendingInput,
  RecordSlackBotInstallationCandidateInput,
  RecordSharedSlackInstallationInput,
  RecordSlackEventsProofInput,
  RecordSlackRecoveryCandidateInput,
  PromoteSlackBotInstallationInput,
  ProvisionSlackMemberInput,
  FailSlackBotInstallationInput,
  SettleSlackOAuthAttemptInput,
  SettleSlackOidcAttemptInput,
  AcquireSlackOidcAttemptInput,
  StageSlackCredentialRevisionInput,
  StageSlackRecoveryAppCredentialsInput,
  StartSlackRecoveryOAuthInput,
  TombstoneSlackCredentialRevisionInput,
  UpdateMembershipAuthorityInput,
  UpdateSlackRecoveryManifestInput,
  UpdateAuthControlInput,
  UpdateOrganizationAuthInput,
} from '../identity/types.ts';
import type {
  SlackCanonicalAdmissionInput,
  SlackWebTurnAdmissionRequest,
  SlackWebTurnAdmissionResponse,
  SlackDeliveryNote,
  SlackDirectDelivery,
  SlackDirectDeliveryAdmission,
  SlackFrontDeskHandoffNote,
  SlackStateStore,
} from '../slack/claim-store.ts';
import type { SlackMessageEdit } from '../slack/edits.ts';
import type { SlackRunSpeaker } from '../slack/installation-execution.ts';
import {
  SlackPresentationStateError,
  type SlackPresentationStateErrorCode,
  type SlackPresentationTransitionInput,
} from '../slack/run-presentations.ts';
import {
  WorkStateError,
  type BindingId,
  type ClaimNextInteractiveRunInput,
  type AdmitShadowRunInput,
  type CreateRunExecutionInput,
  type CreateWorkGraphInput,
  type EffectiveConfigRevisionId,
  type LedgerContentRef,
  type ListWorkRunsInput,
  type PutLedgerContentInput,
  type PrepareRunInput,
  type QuarantineRunInput,
  type ReleaseRunLeaseInput,
  type RecordRunResponseInput,
  type RecordWorkActionInput,
  type RequireRunRecoveryInput,
  type RenewRunLeaseInput,
  type MarkRunExecutionInvokedInput,
  type SettleRunExecutionInput,
  type StartRunDeliveryInput,
  type FinalizeRunDeliveryInput,
  type SettleRunWithoutDeliveryInput,
  type RunExecutionId,
  type RunExecutionRouteInput,
  type RunId,
  type SafeEffectiveConfigInput,
  type WorkId,
  type WorkRpcRequest,
  type WorkRpcResponse,
  type WorkStore,
} from '../work/types.ts';
import {
  MemoryStateError,
  type AgentMemory,
  type MemoryRpcRequest,
  type MemoryRpcResponse,
  type MemoryStateStore,
  type PutAgentMemoryInput,
} from '../memory/types.ts';
import {
  UsageStateError,
  type AdmitUsageOperationInput,
  type ConnectorUsageRecord,
  type ConnectorQuotaReservation,
  type ConnectorUsageSummary,
  type ConnectorUsageSummaryQuery,
  type ModelCredentialRecord,
  type PutModelCredentialInput,
  type RecordConnectorUsageInput,
  type ReleaseConnectorQuotaInput,
  type ReserveConnectorQuotaInput,
  type RecordUsageTerminalInput,
  type UsageActivityAttribution,
  type UsageActivityQuery,
  type UsageOperation,
  type UsageOperationDetail,
  type UsageOperationPage,
  type UsageQuery,
  type UsageRetentionResult,
  type PutRunStepsInput,
  type RunStepsRecord,
  type UsageRetentionStatus,
  type UsageRpcRequest,
  type UsageRpcResponse,
  type UsageStore,
  type UsageSummary,
} from '../usage/index.ts';
import type { InstallationWorkspaceObject } from '../state/object-inventory.ts';
import {
  RoutineStateError,
  type ActivateDirectRoutineInput,
  type BeginRoutineOccurrenceInput,
  type CancelRoutineConfirmationInput,
  type ClaimRoutineRecoveryDeliveryInput,
  type ClaimRoutineScheduleActionInput,
  type ClaimRoutineScheduleActionResult,
  type ClaimRoutineDeliveryInput,
  type ClaimDueRoutinesInput,
  type ConfirmRoutineInput,
  type ControlRoutineInput,
  type CreateRoutineOccurrenceInput,
  type DeferRoutineRecoveryDeliveryInput,
  type DeferRoutineScheduleActionInput,
  type MarkRoutineScheduleActionReceiptQueuedInput,
  type PutRoutineConfirmationInput,
  type ReserveRoutineScheduleActionInput,
  type PrepareRoutineAgentDispatchInput,
  type RecordRoutineAgentReceiptInput,
  type RecordRoutineAgentSettlementInput,
  type RecordRoutineDeliveryInput,
  type RecordRoutineRecoveryDeliveryInput,
  type RoutineAdmissionAttempt,
  type RoutineAgentDispatchEnvelope,
  type RoutineAdminPage,
  type RoutineAdminPageInput,
  type RoutineConfirmation,
  type RoutineDefinition,
  type RoutineDueClaimBatch,
  type RoutineRevision,
  type RoutineRecoveryDelivery,
  type RoutineScheduleAction,
  type RoutineRpcRequest,
  type RoutineRpcResponse,
  type RoutineRun,
  type RoutineRunFilter,
  type RoutineMaintenanceResult,
  type RoutineStore,
  type SaveRoutineInput,
  type ResolveRoutineAdmissionInput,
  type StartRoutineAdmissionInput,
  type SettleRoutineScheduleActionInput,
  type TransitionRoutineRunInput,
} from '../routines/types.ts';
import type {
  ListRoutineReportDateDeliveriesInput,
  ReconcileRoutineDeliveryInput,
  RecordRoutineDeliveryPostInput,
  ReleaseRoutineDeliveryInput,
  RoutineDayPostRpcRequest,
  RoutineDayPostRpcResponse,
  RoutineDeliveryClaim,
  RoutineReportDateDelivery,
} from '../routines/day-post-types.ts';
import type {
  RecipeRoutineActivation,
  RecipeRoutineRelease,
  RecipeRoutineRpcRequest,
  RecipeRoutineRpcResponse,
  RecipeRoutineSave,
  RecipeRoutineStep,
  ReleaseRecipeRoutinesInput,
  SaveRecipeRoutineInactiveInput,
} from '../routines/recipe-types.ts';
import type { EnqueueEventOutcome, EnqueueRoutineEventInput, EventClaim, KeptEventSource, RoutineEventContent, RoutineEventRpcRequest, RoutineEventRpcResponse, RoutineEventSourceInput, SaveEventSecretInput } from '../routines/event-types.ts';
import type { AgentPendingSetupRead, AgentPendingSetupWrite, StoredAgentPendingSetup } from './agent-pending-setup.ts';
import type {
  AgentRecipeCreateKey,
  AgentRecipeCreateRecord,
  AgentRecipeCreateResult,
  ConfigRecipeRpcRequest,
  ConfigRecipeRpcResponse,
  CreateAgentFromRecipeInput,
} from './agent-recipe-store.ts';
import type {
  RoutineRecoveryRpcRequest,
  RoutineRecoveryRpcResponse,
  RoutineRecoveryStore,
} from '../routines/recovery-types.ts';

/**
 * Cloudflare backends for the four public store interfaces: thin async proxies
 * that forward every call to the TagStateStore Durable Object (which runs the
 * SAME target-neutral store logic the node backend runs — see src/cloudflare.ts)
 * and re-throw domain failures as the typed errors from src/config/errors.ts,
 * so consumers cannot tell the two backends apart.
 *
 * No Cloudflare imports here: the stub is purely structural (state-rpc.ts), so
 * this module compiles and bundles inert on the node lane.
 */

/**
 * Await one TagStateStore RPC and unwrap its envelope, timing it at this class
 * boundary (sampled `state_rpc` log). Callers pass the promise from a direct
 * `stub.<method>(...)` call: the stub itself is never wrapped or proxied,
 * because workerd RPC stubs and D1 handles are host objects.
 */
async function rpc<T>(
  method: string,
  pending: Promise<StateRpcResult<T>>,
  op?: string,
): Promise<T> {
  return unwrap(await sentRpc(method, pending, op));
}

function sentRpc<T>(
  method: string,
  pending: Promise<StateRpcResult<T>>,
  op?: string,
): Promise<StateRpcResult<T>> {
  turnReads()?.sent(method, op);
  return timedStateRpc(method, pending, op);
}

/**
 * Where a Cf store's calls go: one stub, or {@link FreshTagStateStubs}. A stub
 * whose Durable Object instance was replaced (every code update replaces the
 * state store) fails every later call on it, so a long-lived holder (a thread
 * runner's turn, the agent's model interceptor) needs a stub per call.
 */
export type TagStateStubSource = TagStateRpc | FreshTagStateStubs;

/**
 * Mint a stub for each call. A call that fails with a disconnect is replayed
 * once on a new stub only when replaying it cannot change the outcome (see
 * {@link replaySafeStateRpc}); any other call, and a second disconnect,
 * surfaces as {@link StateStoreDisconnectedError}. The stub itself is never
 * wrapped.
 */
export class FreshTagStateStubs {
  constructor(readonly mint: () => TagStateRpc) {}
}

/** Direct RPC methods whose replay is harmless: reads, and writes shown idempotent. */
const REPLAY_SAFE_STATE_METHODS = new Set([
  // Reads.
  'configGetAgent', 'configGetAgentConnectionBindingForAccount', 'configGetAgentFirstAsk', 'configGetAgentModelRole',
  'configGetAgentReferences', 'configGetAgentScheduleReference', 'configGetAgentThreadRoute',
  'configGetChannel', 'configGetWorkspaceInstallation', 'configGetWorkspaceModelDefault',
  'configGetWorkspaceModelRole', 'configListAgentChannelGrants', 'configListAgentConnectionBindings',
  'configListAgentAppBots', 'configListAgentScheduleReferences', 'configListAgents', 'configListChannels',
  'configListConnectionAccounts', 'configListRecentSlackAgentReplies', 'configListRecentSlackPublicContext',
  'configListSlackPublicContext',
  'configListUserAgents', 'configListWorkspaceInstallations', 'configPreflightChickpeaCutover',
  'configSummarizeAdoptionInventory', 'encryptedCredentialCensus', 'encryptedCredentialGet', 'encryptedCredentialList',
  'modelCredentialRead',
  'runtimeDrainStatus', 'settingGet',
  'settingGetMany', 'slackAgentBindingGet', 'slackFlueObservationMatch',
  'slackInstallationPendingDeliveryCount', 'slackPresentationGet',
  'slackPresentationLatestThreadGeneration', 'slackPresentationRepairList', 'slackPresentationSummary',
  'slackProposalApprovalTurns', 'slackLatestAgentTurn', 'slackOwnBotRun', 'slackTypedMessage', 'slackTurnEnvelopeGet', 'slackTurnRecoveryList', 'snapshotGet',
  'snapshotListLiveRootsByAgent', 'threadActiveWorkGet', 'threadHas',
  // Idempotent writes: a keyed set or delete, first-write-wins, or version-gated.
  'threadActiveWorkSet', // the flag for one generation, set to a value
  'slackWorkspaceObjectRecord', // an insert that ignores a name already recorded
  'settingSet', 'settingDelete', // keyed upsert / delete
  'snapshotPutIfAbsent', // first write wins
  'slackFlueReceiptRecord', 'slackFlueSettlementRecord', // an equal checkpoint returns the saved one
  'slackTurnStopFinish', // the first stop ending stands and is returned again
  'slackTurnFold', // a cycle's claim is returned again until a later call confirms it
  'slackTurnAdmitEdit', // a replay finds the committed edit row and reports it already admitted
  'slackTurnDirectThreads', 'slackTurnReadThrough', 'slackRunFacts', // reads (a DM lookup keys old rows idempotently)
  'slackPresentationTransition', // compare-and-swap on the projection version
  // A keyed admission returns the stored run on a repeat; a read runs at most one idempotent settle step.
  'testRunStart', 'testRunReplay', 'testRunObserve',
  'testRunList', 'testRunStepResult', // reads
  // The same instance and submission get the same answer: a repeat finds the submission it bound.
  'testRunModelAccessBind',
  // Version-fenced; a replay finds exactly what the committed call wrote and succeeds.
  'modelCredentialPublish', 'modelCredentialRewrap',
]);

/** Kinds sent through a store's `*Execute` RPC. */
const EXECUTE_STATE_METHODS = new Set([
  'identityExecute', 'managementExecute', 'memoryExecute', 'routinesExecute', 'routinesDayPost', 'routinesRecovery', 'usageExecute',
  'configRecipe', 'routinesRecipe', 'routinesEvents',
  'workExecute', 'uiSurfaceExecute', 'boardExecute',
]);
const READ_EXECUTE_KIND = /^(get|list|find|count|has|latest|next)_/;
const REPLAY_SAFE_EXECUTE_KINDS = new Set([
  'summarize', 'retention_status', 'export_summary',
  'put_agent_memory', // gated on the expected revision
  // A routine observer's lease: the same owner claims, renews or releases it again.
  'claim_running_observation', 'renew_running_observation', 'release_running_observation',
  'mark_operator_incident_reported', // gated on the reported revision
  // Interactive surfaces: write-once inserts and status moves out of `open`.
  // A claim is not: a replay would tell the claimer it lost.
  'put_surface', 'bind_surface_message', 'close_surface', 'resolve_surface', 'supersede_surfaces',
  'open_surface', 'settle_surface',
  // Sets one card's outcome, with its time, to the same value again.
  'set_card_outcome',
  // A run's steps row: the first write wins, so a replay finds it and changes nothing.
  'put_run_steps',
]);

/**
 * Whether a call that failed on a disconnect may be sent again. Anything not
 * shown harmless to repeat (usage rows, ledger inserts, claims, admissions)
 * is not: its caller sees {@link StateStoreDisconnectedError}, which a turn
 * retries from its checkpoints.
 */
export function replaySafeStateRpc(method: string, op?: string): boolean {
  if (EXECUTE_STATE_METHODS.has(method)) {
    return op !== undefined && (READ_EXECUTE_KIND.test(op) || REPLAY_SAFE_EXECUTE_KINDS.has(op));
  }
  return REPLAY_SAFE_STATE_METHODS.has(method);
}

/** Each engine gate samples state once. Never batch, memoize or retry this call. */
export async function engineAuthorityVia(stub: TagStateRpc, request: import('./engine-authority.ts').EngineAuthorityRequest) {
  const result = await sentRpc('engineAuthority', stub.engineAuthority(request, true));
  if (result?.ok !== true || Object.keys(result).length !== 2) return 'turn_ended';
  const { value } = result;
  if (request.hosted) return typeof value === 'object' && value?.kind === 'hosted' && value.v === 1 &&
    request.hosted.nonce && value.nonce === request.hosted.nonce ? value.decision : 'turn_ended';
  return typeof value === 'string' || value?.kind === 'workspace' ? value : 'turn_ended';
}

async function rpcVia<T>(
  source: TagStateStubSource,
  method: string,
  call: (stub: TagStateRpc) => Promise<StateRpcResult<T>>,
  op?: string,
): Promise<T> {
  return unwrap(await rpcResultVia(source, method, call, op));
}

async function rpcResultVia<T>(
  source: TagStateStubSource,
  method: string,
  call: (stub: TagStateRpc) => Promise<StateRpcResult<T>>,
  op?: string,
): Promise<StateRpcResult<T>> {
  if (!(source instanceof FreshTagStateStubs)) return sentRpc(method, call(source), op);
  try {
    return await sentRpc(method, call(source.mint()), op);
  } catch (error) {
    if (!isSandboxDisconnect(error)) throw error;
    if (!replaySafeStateRpc(method, op)) throw new StateStoreDisconnectedError(error);
  }
  try {
    return await sentRpc(method, call(source.mint()), op);
  } catch (error) {
    if (isSandboxDisconnect(error)) throw new StateStoreDisconnectedError(error);
    throw error;
  }
}

/** A read the turn's batch may answer; `args` are the stub call's own. */
async function readVia<T>(
  source: TagStateStubSource,
  method: string,
  args: readonly unknown[],
  call: (stub: TagStateRpc) => Promise<StateRpcResult<T>>,
  op?: string,
): Promise<T> {
  const send = () => rpcResultVia(source, method, call, op);
  const reads = turnReads();
  return unwrap(await (reads ? reads.read(method, args, send) : send()));
}

/**
 * Unwrap an RPC envelope: return the value or re-throw the domain error the DO
 * classified. Unknown codes degrade to a plain Error with the DO's message —
 * fail loudly, never silently coerce a failure into a value.
 */
function unwrap<T>(result: StateRpcResult<T>): T {
  if (result.ok) {
    return result.value;
  }
  const { code, message, details } = result.error;
  switch (code) {
    case 'unknown_agent':
      throw new UnknownAgentError(details?.agentId ?? 'unknown');
    case 'agent_exists':
      throw new AgentExistsError(details?.agentId ?? 'unknown');
    case 'agent_revision_conflict':
      throw new AgentRevisionConflictError(
        details?.agentId ?? 'unknown',
        Number(details?.expectedRevision ?? 0),
        Number(details?.actualRevision ?? 0),
      );
    case 'agent_connection_credential_conflict':
      throw new AgentConnectionCredentialConflictError(
        details?.agentId ?? 'unknown',
        details?.lane === 'api' ? 'api' : 'mcp',
        details?.connectionId ?? 'unknown',
      );
    case 'reserved_agent_identity':
      throw new ReservedAgentIdentityError(
        (details?.field ?? 'id') as AgentIdentityField,
      );
    case 'workspace_model_default_revision_conflict':
      throw new WorkspaceModelDefaultRevisionConflictError(
        details?.workspaceId ?? 'unknown',
        Number(details?.expectedRevision ?? 0),
        Number(details?.actualRevision ?? 0),
      );
    case 'model_role_revision_conflict':
      throw new ModelRoleRevisionConflictError(
        (details?.scope === 'agent' ? 'agent' : 'workspace'),
        details?.targetId ?? 'unknown',
        details?.role ?? 'unknown',
        Number(details?.expectedRevision ?? 0),
        Number(details?.actualRevision ?? 0),
      );
    case 'agent_still_assigned':
      throw new AgentStillAssignedError(details?.agentId ?? 'unknown', details?.keys ?? '');
    case 'agent_still_referenced':
      throw new AgentStillReferencedError(
        details?.agentId ?? 'unknown',
        details?.references ?? '',
      );
    case 'channel_revision_conflict':
      throw new ChannelRevisionConflictError(
        details?.workspaceId ?? 'unknown',
        details?.channelId ?? 'unknown',
        Number(details?.expectedRevision ?? 0),
        Number(details?.actualRevision ?? 0),
      );
    case 'connection_account_revision_conflict':
      throw new ConnectionAccountRevisionConflictError(
        details?.accountId ?? 'unknown',
        Number(details?.expectedRevision ?? 0),
        Number(details?.actualRevision ?? 0),
      );
    case 'connection_account_already_bound':
      throw new ConnectionAccountAlreadyBoundError(
        details?.accountId ?? 'unknown',
        details?.agentId ?? 'unknown',
      );
    case 'managed_remote_account_already_used':
      throw new ManagedRemoteAccountAlreadyUsedError(
        details?.adapterId ?? 'unknown',
        details?.accountRef ?? 'unknown',
      );
    case 'managed_sign_in_group_conflict':
      throw new ManagedSignInGroupConflictError(
        details?.adapterId ?? 'unknown',
        details?.accountRef ?? 'unknown',
      );
    case 'identity': {
      const identityDetails = { ...(details ?? {}) };
      const identityCode = identityDetails.identityCode ?? 'identity_invalid';
      delete identityDetails.identityCode;
      throw new IdentityStateError(
        identityCode as ConstructorParameters<typeof IdentityStateError>[0],
        message,
        identityDetails,
      );
    }
    case 'management': {
      const managementCode = details?.managementCode ?? 'invalid_request';
      throw new ManagementError(
        managementCode as ConstructorParameters<typeof ManagementError>[0],
        message,
      );
    }
    case 'memory': {
      const memoryCode = details?.memoryCode ?? 'memory_state_error';
      const memoryDetails = { ...(details ?? {}) };
      delete memoryDetails.memoryCode;
      throw new MemoryStateError(memoryCode, message, memoryDetails);
    }
    case 'routine': {
      const routineDetails = { ...(details ?? {}) };
      const routineCode = routineDetails.routineCode ?? 'routine_state_error';
      delete routineDetails.routineCode;
      throw new RoutineStateError(routineCode, message, routineDetails);
    }
    case 'usage': {
      const usageDetails = { ...(details ?? {}) };
      const usageCode = usageDetails.usageCode ?? 'usage_state_error';
      delete usageDetails.usageCode;
      throw new UsageStateError(usageCode, message, usageDetails);
    }
    case 'work': {
      const workDetails = { ...(details ?? {}) };
      const workCode = workDetails.workCode ?? 'work_state_error';
      delete workDetails.workCode;
      throw new WorkStateError(workCode, message, workDetails);
    }
    case 'board': {
      const boardDetails = { ...(details ?? {}) };
      const boardCode = (boardDetails.boardCode ?? 'board_state_error') as BoardErrorCode;
      delete boardDetails.boardCode;
      throw new BoardError(boardCode, message, boardDetails);
    }
    case 'slack_presentation':
      throw new SlackPresentationStateError(
        (details?.presentationCode ?? 'invalid_input') as SlackPresentationStateErrorCode,
        message,
      );
    default:
      throw new Error(message);
  }
}

export class CfIdentityStore implements IdentityStore {
  constructor(private readonly stub: TagStateStubSource) {}

  async ensureAuthControl(input: EnsureAuthControlInput = {}) {
    const response = await this.execute({ kind: 'ensure_auth_control', input });
    if (response.kind !== 'auth_control' || !response.control) throw unexpectedIdentityResponse();
    return response.control;
  }
  async getAuthControl(installationId?: string) {
    const response = await this.execute({
      kind: 'get_auth_control',
      ...(installationId === undefined ? {} : { installationId }),
    });
    if (response.kind !== 'auth_control') throw unexpectedIdentityResponse();
    return orUndefined(response.control);
  }
  async updateAuthControl(input: UpdateAuthControlInput) {
    const response = await this.execute({ kind: 'update_auth_control', input });
    if (response.kind !== 'auth_control' || !response.control) throw unexpectedIdentityResponse();
    return response.control;
  }
  async ensureSlackCredentialControl(input: EnsureSlackCredentialControlInput) {
    const response = await this.execute({ kind: 'ensure_slack_credential_control', input });
    if (response.kind !== 'slack_credential_control' || !response.control) {
      throw unexpectedIdentityResponse();
    }
    return response.control;
  }
  async getSlackCredentialControl(installationId?: string) {
    const response = await this.execute({
      kind: 'get_slack_credential_control',
      ...(installationId === undefined ? {} : { installationId }),
    });
    if (response.kind !== 'slack_credential_control') throw unexpectedIdentityResponse();
    return orUndefined(response.control);
  }
  async beginSlackCredentialRotation(input: BeginSlackCredentialRotationInput) {
    const response = await this.execute({ kind: 'begin_slack_credential_rotation', input });
    if (response.kind !== 'slack_credential_control' || !response.control) {
      throw unexpectedIdentityResponse();
    }
    return response.control;
  }
  async stageSlackCredentialRevision(input: StageSlackCredentialRevisionInput) {
    const response = await this.execute({ kind: 'stage_slack_credential_revision', input });
    if (response.kind !== 'slack_credential_revision' || !response.revision) {
      throw unexpectedIdentityResponse();
    }
    return response.revision;
  }
  async getActiveSlackCredentialRevision(identityId: string) {
    const response = await this.execute({ kind: 'get_active_slack_credential_revision', identityId });
    if (response.kind !== 'slack_credential_revision') throw unexpectedIdentityResponse();
    return orUndefined(response.revision);
  }
  async getSlackCredentialRevision(identityId: string, revision: string) {
    const response = await this.execute({ kind: 'get_slack_credential_revision', identityId, revision });
    if (response.kind !== 'slack_credential_revision') throw unexpectedIdentityResponse();
    return orUndefined(response.revision);
  }
  async hasSlackCredentialHistory(identityId: string) {
    const response = await this.execute({ kind: 'has_slack_credential_history', identityId });
    if (response.kind !== 'slack_credential_presence') throw unexpectedIdentityResponse();
    return response.present;
  }
  async listLiveSlackCredentialRevisions() {
    const response = await this.execute({ kind: 'list_live_slack_credential_revisions' });
    if (response.kind !== 'slack_credential_revisions') throw unexpectedIdentityResponse();
    return response.revisions;
  }
  async promoteSlackCredentialRevision(input: PromoteSlackCredentialRevisionInput) {
    const response = await this.execute({ kind: 'promote_slack_credential_revision', input });
    if (response.kind !== 'slack_credential_revision' || !response.revision) {
      throw unexpectedIdentityResponse();
    }
    return response.revision;
  }
  async tombstoneSlackCredentialRevision(input: TombstoneSlackCredentialRevisionInput) {
    const response = await this.execute({ kind: 'tombstone_slack_credential_revision', input });
    if (response.kind !== 'slack_credential_revision' || !response.revision) {
      throw unexpectedIdentityResponse();
    }
    return response.revision;
  }
  async rewrapSlackCredentialRevision(input: RewrapSlackCredentialRevisionInput) {
    const response = await this.execute({ kind: 'rewrap_slack_credential_revision', input });
    if (response.kind !== 'slack_credential_revision' || !response.revision) {
      throw unexpectedIdentityResponse();
    }
    return response.revision;
  }
  async countLiveSlackCredentialRevisionsByKey(keyId: string, expectedRotationEpoch: number) {
    const response = await this.execute({
      kind: 'count_live_slack_credential_revisions_by_key', keyId, expectedRotationEpoch,
    });
    if (response.kind !== 'slack_credential_count') throw unexpectedIdentityResponse();
    return response.count;
  }
  async sweepSlackIdentityRetention(at: number, candidateMaxAgeMs: number) {
    const response = await this.execute({ kind: 'sweep_slack_identity_retention', at, candidateMaxAgeMs });
    if (response.kind !== 'slack_credential_retention') throw unexpectedIdentityResponse();
    return response.result;
  }
  async createSlackRecoverySession(input: CreateSlackRecoverySessionInput) {
    const response = await this.execute({ kind: 'create_slack_recovery_session', input });
    if (response.kind !== 'slack_recovery_session' || !response.session) throw unexpectedIdentityResponse();
    return response.session;
  }
  async getSlackRecoverySession(recoveryId: string) {
    const response = await this.execute({ kind: 'get_slack_recovery_session', recoveryId });
    if (response.kind !== 'slack_recovery_session') throw unexpectedIdentityResponse();
    return orUndefined(response.session);
  }
  async getWaitingSlackRecoverySession() {
    const response = await this.execute({ kind: 'get_waiting_slack_recovery_session' });
    if (response.kind !== 'slack_recovery_session') throw unexpectedIdentityResponse();
    return orUndefined(response.session);
  }
  async stageSlackRecoveryAppCredentials(input: StageSlackRecoveryAppCredentialsInput) {
    const response = await this.execute({ kind: 'stage_slack_recovery_app_credentials', input });
    if (response.kind !== 'slack_recovery_session' || !response.session) throw unexpectedIdentityResponse();
    return response.session;
  }
  async startSlackRecoveryOAuth(input: StartSlackRecoveryOAuthInput) {
    const response = await this.execute({ kind: 'start_slack_recovery_oauth', input });
    if (response.kind !== 'slack_recovery_session' || !response.session) throw unexpectedIdentityResponse();
    return response.session;
  }
  async updateSlackRecoveryManifest(input: UpdateSlackRecoveryManifestInput) {
    const response = await this.execute({ kind: 'update_slack_recovery_manifest', input });
    if (response.kind !== 'slack_recovery_session' || !response.session) throw unexpectedIdentityResponse();
    return response.session;
  }
  async acquireSlackRecoveryOAuth(input: AcquireSlackRecoveryOAuthInput) {
    const response = await this.execute({ kind: 'acquire_slack_recovery_oauth', input });
    if (response.kind !== 'slack_recovery_session' || !response.session) throw unexpectedIdentityResponse();
    return response.session;
  }
  async recordSlackRecoveryCandidate(input: RecordSlackRecoveryCandidateInput) {
    const response = await this.execute({ kind: 'record_slack_recovery_candidate', input });
    if (response.kind !== 'slack_recovery_session' || !response.session) throw unexpectedIdentityResponse();
    return response.session;
  }
  async promoteSlackRecoveryCandidate(input: PromoteSlackRecoveryCandidateInput) {
    const response = await this.execute({ kind: 'promote_slack_recovery_candidate', input });
    if (response.kind !== 'slack_recovery_session' || !response.session) throw unexpectedIdentityResponse();
    return response.session;
  }
  async reserveSlackSetupTransaction(input: ReserveSlackSetupTransactionInput) {
    const response = await this.execute({ kind: 'reserve_slack_setup_transaction', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) throw unexpectedIdentityResponse();
    return response.transaction;
  }
  async getSlackSetupTransaction(setupId: string) {
    const response = await this.execute({ kind: 'get_slack_setup_transaction', setupId });
    if (response.kind !== 'slack_setup_transaction') throw unexpectedIdentityResponse();
    return orUndefined(response.transaction);
  }
  async findSlackSetupTransaction(locatorHash: string) {
    const response = await this.execute({ kind: 'find_slack_setup_transaction', locatorHash });
    if (response.kind !== 'slack_setup_transaction') throw unexpectedIdentityResponse();
    return orUndefined(response.transaction);
  }
  async beginSlackAppCreation(input: BeginSlackAppCreationInput) {
    const response = await this.execute({ kind: 'begin_slack_app_creation', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) throw unexpectedIdentityResponse();
    return response.transaction;
  }
  async failSlackAppCreation(input: FailSlackAppCreationInput) {
    const response = await this.execute({ kind: 'fail_slack_app_creation', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) throw unexpectedIdentityResponse();
    return response.transaction;
  }
  async recordSlackAppCreationSuccess(input: RecordSlackAppCreationSuccessInput) {
    const response = await this.execute({ kind: 'record_slack_app_creation_success', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) throw unexpectedIdentityResponse();
    return response.transaction;
  }
  async restartSlackAppCreation(input: SlackSetupTransitionInput) {
    const response = await this.execute({ kind: 'restart_slack_app_creation', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) throw unexpectedIdentityResponse();
    return response.transaction;
  }
  async markSlackSetupApprovalPending(input: MarkSlackSetupApprovalPendingInput) {
    const response = await this.execute({ kind: 'mark_slack_setup_approval_pending', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) throw unexpectedIdentityResponse();
    return response.transaction;
  }
  async resumeSlackSetupAfterApproval(input: SlackSetupTransitionInput) {
    const response = await this.execute({ kind: 'resume_slack_setup_after_approval', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) throw unexpectedIdentityResponse();
    return response.transaction;
  }
  async createSlackOAuthAttempt(input: CreateSlackOAuthAttemptInput) {
    const response = await this.execute({ kind: 'create_slack_oauth_attempt', input });
    if (response.kind !== 'slack_oauth_attempt' || !response.attempt) throw unexpectedIdentityResponse();
    return response.attempt;
  }
  async getSlackOAuthAttempt(attemptId: string) {
    const response = await this.execute({ kind: 'get_slack_oauth_attempt', attemptId });
    if (response.kind !== 'slack_oauth_attempt') throw unexpectedIdentityResponse();
    return orUndefined(response.attempt);
  }
  async acquireSlackOAuthAttempt(input: AcquireSlackOAuthAttemptInput) {
    const response = await this.execute({ kind: 'acquire_slack_oauth_attempt', input });
    if (response.kind !== 'slack_oauth_attempt' || !response.attempt) throw unexpectedIdentityResponse();
    return response.attempt;
  }
  async settleSlackOAuthAttempt(input: SettleSlackOAuthAttemptInput) {
    const response = await this.execute({ kind: 'settle_slack_oauth_attempt', input });
    if (response.kind !== 'slack_oauth_attempt' || !response.attempt) throw unexpectedIdentityResponse();
    return response.attempt;
  }
  async markSlackOAuthApprovalPending(input: MarkSlackOAuthApprovalPendingInput) {
    const response = await this.execute({ kind: 'mark_slack_oauth_approval_pending', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) throw unexpectedIdentityResponse();
    return response.transaction;
  }
  async recordSlackBotInstallationCandidate(input: RecordSlackBotInstallationCandidateInput) {
    const response = await this.execute({ kind: 'record_slack_bot_installation_candidate', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) throw unexpectedIdentityResponse();
    return response.transaction;
  }
  async getSlackEventsProof(candidateRevision: string) {
    const response = await this.execute({ kind: 'get_slack_events_proof', candidateRevision });
    if (response.kind !== 'slack_events_proof') throw unexpectedIdentityResponse();
    return orUndefined(response.proof);
  }
  async recordSlackEventsProof(input: RecordSlackEventsProofInput) {
    const response = await this.execute({ kind: 'record_slack_events_proof', input });
    if (response.kind !== 'slack_events_proof' || !response.proof) throw unexpectedIdentityResponse();
    return response.proof;
  }
  async promoteSlackBotInstallation(input: PromoteSlackBotInstallationInput) {
    const response = await this.execute({ kind: 'promote_slack_bot_installation', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) throw unexpectedIdentityResponse();
    return response.transaction;
  }
  async recordSharedSlackInstallation(input: RecordSharedSlackInstallationInput) {
    const response = await this.execute({ kind: 'record_shared_slack_installation', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) {
      throw unexpectedIdentityResponse();
    }
    return response.transaction;
  }
  async failSlackBotInstallation(input: FailSlackBotInstallationInput) {
    const response = await this.execute({ kind: 'fail_slack_bot_installation', input });
    if (response.kind !== 'slack_setup_transaction' || !response.transaction) throw unexpectedIdentityResponse();
    return response.transaction;
  }
  async createSlackOidcAttempt(input: CreateSlackOidcAttemptInput) {
    const response = await this.execute({ kind: 'create_slack_oidc_attempt', input });
    if (response.kind !== 'slack_oidc_attempt' || !response.attempt) throw unexpectedIdentityResponse();
    return response.attempt;
  }
  async getSlackOidcAttempt(attemptId: string) {
    const response = await this.execute({ kind: 'get_slack_oidc_attempt', attemptId });
    if (response.kind !== 'slack_oidc_attempt') throw unexpectedIdentityResponse();
    return orUndefined(response.attempt);
  }
  async acquireSlackOidcAttempt(input: AcquireSlackOidcAttemptInput) {
    const response = await this.execute({ kind: 'acquire_slack_oidc_attempt', input });
    if (response.kind !== 'slack_oidc_attempt' || !response.attempt) throw unexpectedIdentityResponse();
    return response.attempt;
  }
  async admitSlackOidcAttempt(input: AdmitSlackOidcAttemptInput) {
    const response = await this.execute({ kind: 'admit_slack_oidc_attempt', input });
    if (response.kind !== 'auth_operation' || !response.operation) throw unexpectedIdentityResponse();
    return response.operation;
  }
  async settleSlackOidcAttempt(input: SettleSlackOidcAttemptInput) {
    const response = await this.execute({ kind: 'settle_slack_oidc_attempt', input });
    if (response.kind !== 'slack_oidc_attempt' || !response.attempt) throw unexpectedIdentityResponse();
    return response.attempt;
  }
  async admitSlackLogin(input: AdmitSlackLoginInput) {
    const response = await this.execute({ kind: 'admit_slack_login', input });
    if (response.kind !== 'auth_operation' || !response.operation) throw unexpectedIdentityResponse();
    return response.operation;
  }
  async createAuthOperation(input: CreateAuthOperationInput) {
    const response = await this.execute({ kind: 'create_auth_operation', input });
    if (response.kind !== 'auth_operation' || !response.operation) throw unexpectedIdentityResponse();
    return response.operation;
  }
  async reservePendingAuthOperation(input: CreateAuthOperationInput) {
    const response = await this.execute({ kind: 'reserve_pending_auth_operation', input });
    if (response.kind !== 'auth_operation_reservation') throw unexpectedIdentityResponse();
    return { operation: response.operation, created: response.created };
  }
  async reserveInstallerOwner(input: CreateAuthOperationInput) {
    const response = await this.execute({ kind: 'reserve_installer_owner', input });
    if (response.kind !== 'auth_operation' || !response.operation) throw unexpectedIdentityResponse();
    return response.operation;
  }
  async getAuthOperation(operationId: string) {
    const response = await this.execute({ kind: 'get_auth_operation', operationId });
    if (response.kind !== 'auth_operation') throw unexpectedIdentityResponse();
    return orUndefined(response.operation);
  }
  async findAuthOperation(kind: AuthOperationKind, capabilityHash: string) {
    const response = await this.execute({
      kind: 'find_auth_operation', operationKind: kind, capabilityHash,
    });
    if (response.kind !== 'auth_operation') throw unexpectedIdentityResponse();
    return orUndefined(response.operation);
  }
  async listAuthOperations(kind?: AuthOperationKind, organizationId?: string) {
    const response = await this.execute({
      kind: 'list_auth_operations',
      ...(kind === undefined ? {} : { operationKind: kind }),
      ...(organizationId === undefined ? {} : { organizationId }),
    });
    if (response.kind !== 'auth_operations') throw unexpectedIdentityResponse();
    return response.operations;
  }
  async advanceAuthOperation(input: AdvanceAuthOperationInput) {
    const response = await this.execute({ kind: 'advance_auth_operation', input });
    if (response.kind !== 'auth_operation' || !response.operation) throw unexpectedIdentityResponse();
    return response.operation;
  }
  async consumeAuthOperation(input: ConsumeAuthOperationInput) {
    const response = await this.execute({ kind: 'consume_auth_operation', input });
    if (response.kind !== 'auth_operation' || !response.operation) throw unexpectedIdentityResponse();
    return response.operation;
  }
  async revokeAuthOperation(operationId: string) {
    const response = await this.execute({ kind: 'revoke_auth_operation', operationId });
    if (response.kind !== 'auth_operation' || !response.operation) throw unexpectedIdentityResponse();
    return response.operation;
  }
  async getMembershipAccessOverlay(membershipId: string) {
    const response = await this.execute({ kind: 'get_membership_access_overlay', membershipId });
    if (response.kind !== 'membership_access_overlay') throw unexpectedIdentityResponse();
    return orUndefined(response.overlay);
  }
  async setMembershipAccessOverlay(input: SetMembershipAccessOverlayInput) {
    const response = await this.execute({ kind: 'set_membership_access_overlay', input });
    if (response.kind !== 'membership_access_overlay' || !response.overlay) {
      throw unexpectedIdentityResponse();
    }
    return response.overlay;
  }
  async ensureOrganization(input: EnsureOrganizationInput) {
    const response = await this.execute({ kind: 'ensure_organization', input });
    if (response.kind !== 'organization' || !response.organization) throw unexpectedIdentityResponse();
    return response.organization;
  }
  async getOrganization() {
    const response = await this.execute({ kind: 'get_organization' });
    if (response.kind !== 'organization') throw unexpectedIdentityResponse();
    return orUndefined(response.organization);
  }
  async createOwnerClaim(input: CreateOwnerClaimInput) {
    const response = await this.execute({ kind: 'create_owner_claim', input });
    if (response.kind !== 'owner_claim' || !response.ownerClaim) throw unexpectedIdentityResponse();
    return response.ownerClaim;
  }
  async getOwnerClaim() {
    const response = await this.execute({ kind: 'get_owner_claim' });
    if (response.kind !== 'owner_claim') throw unexpectedIdentityResponse();
    return orUndefined(response.ownerClaim);
  }
  async claimOwner(input: ClaimOwnerInput) {
    const response = await this.execute({ kind: 'claim_owner', input });
    if (response.kind !== 'identity_resolution' || !response.resolution) throw unexpectedIdentityResponse();
    return response.resolution;
  }
  async activateFirstOwner(input: ActivateFirstOwnerInput) {
    const response = await this.execute({ kind: 'activate_first_owner', input });
    if (response.kind !== 'identity_resolution' || !response.resolution) throw unexpectedIdentityResponse();
    return response.resolution;
  }
  async activateInvitation(input: ActivateInvitationInput) {
    const response = await this.execute({ kind: 'activate_invitation', input });
    if (response.kind !== 'identity_resolution' || !response.resolution) throw unexpectedIdentityResponse();
    return response.resolution;
  }
  async provisionSlackMember(input: ProvisionSlackMemberInput) {
    const response = await this.execute({ kind: 'provision_slack_member', input });
    if (response.kind !== 'slack_member_provisioning') throw unexpectedIdentityResponse();
    return response.result;
  }
  async bindSlackMemberBrowserIdentity(input: BindSlackMemberBrowserIdentityInput) {
    const response = await this.execute({ kind: 'bind_slack_member_browser_identity', input });
    if (response.kind !== 'identity_resolution' || !response.resolution) {
      throw unexpectedIdentityResponse();
    }
    return response.resolution;
  }
  async bindSlackLoginBrowserIdentity(input: BindSlackLoginBrowserIdentityInput) {
    const response = await this.execute({ kind: 'bind_slack_login_browser_identity', input });
    if (response.kind !== 'identity_resolution' || !response.resolution) {
      throw unexpectedIdentityResponse();
    }
    return response.resolution;
  }
  async resolveSlackIdentity(slackTeamId: string, slackUserId: string, organizationId?: string) {
    const response = await this.execute({
      kind: 'resolve_slack_identity', slackTeamId, slackUserId,
      ...(organizationId === undefined ? {} : { organizationId }),
    });
    if (response.kind !== 'identity_resolution') throw unexpectedIdentityResponse();
    return orUndefined(response.resolution);
  }
  async resolveBetterAuthIdentity(betterAuthUserId: string, organizationId?: string) {
    const response = await this.execute({
      kind: 'resolve_better_auth_identity', betterAuthUserId,
      ...(organizationId === undefined ? {} : { organizationId }),
    });
    if (response.kind !== 'identity_resolution') throw unexpectedIdentityResponse();
    return orUndefined(response.resolution);
  }
  async resolveBetterAuthPrincipal(betterAuthUserId: string) {
    const response = await this.execute({ kind: 'resolve_better_auth_principal', betterAuthUserId });
    if (response.kind !== 'better_auth_principal') throw unexpectedIdentityResponse();
    return orUndefined(response.principal);
  }
  async listExternalIdentities() {
    const response = await this.execute({ kind: 'list_external_identities' });
    if (response.kind !== 'external_identities') throw unexpectedIdentityResponse();
    return response.externalIdentities;
  }
  async listMemberships() {
    const response = await this.execute({ kind: 'list_memberships' });
    if (response.kind !== 'memberships') throw unexpectedIdentityResponse();
    return response.memberships;
  }
  async getUser(userId: string) {
    const response = await this.execute({ kind: 'get_user', userId });
    if (response.kind !== 'user') throw unexpectedIdentityResponse();
    return orUndefined(response.user);
  }
  async getMembership(membershipId: string) {
    const response = await this.execute({ kind: 'get_membership', membershipId });
    if (response.kind !== 'membership') throw unexpectedIdentityResponse();
    return orUndefined(response.membership);
  }
  async getMembershipForUser(userId: string, organizationId?: string) {
    const response = await this.execute({
      kind: 'get_membership_for_user', userId,
      ...(organizationId === undefined ? {} : { organizationId }),
    });
    if (response.kind !== 'memberships') throw unexpectedIdentityResponse();
    return response.memberships[0];
  }
  async updateMembershipAuthority(input: UpdateMembershipAuthorityInput) {
    const response = await this.execute({ kind: 'update_membership_authority', input });
    if (response.kind !== 'membership_authority_mutation') throw unexpectedIdentityResponse();
    return response.result;
  }
  async createInvitation(input: CreateInvitationInput) {
    const response = await this.execute({ kind: 'create_invitation', input });
    if (response.kind !== 'invitation') throw unexpectedIdentityResponse();
    return response.invitation;
  }
  async findInvitation(locatorHash: string) {
    const response = await this.execute({ kind: 'find_invitation', locatorHash });
    if (response.kind === 'invitations') return response.invitations[0];
    if (response.kind !== 'invitation') throw unexpectedIdentityResponse();
    return response.invitation;
  }
  async resendInvitation(input: ResendInvitationInput) {
    const response = await this.execute({ kind: 'resend_invitation', input });
    if (response.kind !== 'invitation') throw unexpectedIdentityResponse();
    return response.invitation;
  }
  async revokeInvitation(invitationId: string) {
    const response = await this.execute({ kind: 'revoke_invitation', invitationId });
    if (response.kind !== 'invitation') throw unexpectedIdentityResponse();
    return response.invitation;
  }
  async consumeInvitation(input: ConsumeInvitationInput) {
    const response = await this.execute({ kind: 'consume_invitation', input });
    if (response.kind !== 'identity_resolution' || !response.resolution) throw unexpectedIdentityResponse();
    return response.resolution;
  }
  async listInvitations() {
    const response = await this.execute({ kind: 'list_invitations' });
    if (response.kind !== 'invitations') throw unexpectedIdentityResponse();
    return response.invitations;
  }
  async createPersonalToken(input: CreatePersonalTokenRecordInput) {
    const response = await this.execute({ kind: 'create_personal_token', input });
    if (response.kind !== 'personal_token') throw unexpectedIdentityResponse();
    return response.personalToken;
  }
  async rotatePersonalToken(input: CreatePersonalTokenRecordInput) {
    const response = await this.execute({ kind: 'rotate_personal_token', input });
    if (response.kind !== 'personal_token_rotation') throw unexpectedIdentityResponse();
    return response.result;
  }
  async findPersonalTokens(prefix: string) {
    const response = await this.execute({ kind: 'find_personal_tokens', prefix });
    if (response.kind !== 'personal_tokens') throw unexpectedIdentityResponse();
    return response.personalTokens;
  }
  async getPersonalToken(tokenId: string) {
    const response = await this.execute({ kind: 'get_personal_token', tokenId });
    if (response.kind !== 'personal_tokens') throw unexpectedIdentityResponse();
    return response.personalTokens[0];
  }
  async revokePersonalToken(tokenId: string) {
    const response = await this.execute({ kind: 'revoke_personal_token', tokenId });
    if (response.kind !== 'personal_token') throw unexpectedIdentityResponse();
    return response.personalToken;
  }
  async touchPersonalToken(tokenId: string) {
    const response = await this.execute({ kind: 'touch_personal_token', tokenId });
    if (response.kind !== 'personal_token') throw unexpectedIdentityResponse();
    return response.personalToken;
  }
  async createBrowserSession(input: CreateBrowserSessionRecordInput) {
    const response = await this.execute({ kind: 'create_browser_session', input });
    if (response.kind !== 'browser_session') throw unexpectedIdentityResponse();
    return response.browserSession;
  }
  async findBrowserSessions(prefix: string) {
    const response = await this.execute({ kind: 'find_browser_sessions', prefix });
    if (response.kind !== 'browser_sessions') throw unexpectedIdentityResponse();
    return response.browserSessions;
  }
  async revokeBrowserSession(sessionId: string) {
    const response = await this.execute({ kind: 'revoke_browser_session', sessionId });
    if (response.kind !== 'browser_session') throw unexpectedIdentityResponse();
    return response.browserSession;
  }
  async updateOrganizationAuth(input: UpdateOrganizationAuthInput) {
    const response = await this.execute({ kind: 'update_organization_auth', input });
    if (response.kind !== 'organization' || !response.organization) throw unexpectedIdentityResponse();
    return response.organization;
  }
  async getAuthRateLimit(bucket: string, keyHash: string) {
    const response = await this.execute({ kind: 'get_auth_rate_limit', bucket, keyHash });
    if (response.kind !== 'auth_rate_limit') throw unexpectedIdentityResponse();
    return orUndefined(response.state);
  }
  async recordAuthRateFailure(bucket: string, keyHash: string, windowStart: number) {
    const response = await this.execute({ kind: 'record_auth_rate_failure', bucket, keyHash, windowStart });
    if (response.kind !== 'auth_rate_limit' || !response.state) throw unexpectedIdentityResponse();
    return response.state;
  }
  async clearAuthRateLimit(bucket: string, keyHash: string) {
    const response = await this.execute({ kind: 'clear_auth_rate_limit', bucket, keyHash });
    if (response.kind !== 'ok') throw unexpectedIdentityResponse();
  }
  async recordAuthAudit(input: RecordIdentityAuthAuditInput) {
    const response = await this.execute({ kind: 'record_identity_auth_audit', input });
    if (response.kind !== 'ok') throw unexpectedIdentityResponse();
  }
  async exportSummary() {
    const response = await this.execute({ kind: 'export_summary' });
    if (response.kind !== 'identity_export') throw unexpectedIdentityResponse();
    return response.summary;
  }
  async listAuditEvents(limit?: number) {
    const response = await this.execute({
      kind: 'list_identity_audit_events', ...(limit === undefined ? {} : { limit }),
    });
    if (response.kind !== 'audit_events') throw unexpectedIdentityResponse();
    return response.events;
  }
  private async execute(request: IdentityRpcRequest): Promise<IdentityRpcResponse> {
    return rpcVia(this.stub,'identityExecute', (stub) => stub.identityExecute(request), request.kind);
  }
}

/** `null` travels the wire; consumers expect `undefined` for "no row". */
function orUndefined<T>(value: T | null): T | undefined {
  return value === null ? undefined : value;
}

export class CfManagementStore implements ManagementStore {
  constructor(private readonly stub: TagStateStubSource) {}

  async execute(request: ManagementRpcRequest): Promise<ManagementRpcResponse> {
    return rpcVia(this.stub,'managementExecute', (stub) => stub.managementExecute(request), request.kind);
  }

  async reserveRequest(input: Parameters<ManagementStore['reserveRequest']>[0]) {
    const response = await this.execute({ kind: 'reserve_request', input });
    if (response.kind !== 'request_reservation') throw unexpectedManagementResponse();
    return { request: response.request, created: response.created };
  }

  async getRequest(operationId: string) {
    const response = await this.execute({ kind: 'get_request', operationId });
    if (response.kind !== 'request') throw unexpectedManagementResponse();
    return orUndefined(response.request);
  }

  async markRequestApplying(operationId: string, at: number) {
    const response = await this.execute({ kind: 'mark_request_applying', operationId, at });
    if (response.kind !== 'request' || !response.request) throw unexpectedManagementResponse();
    return response.request;
  }

  async failRequest(operationId: string, at: number) {
    const response = await this.execute({ kind: 'fail_request', operationId, at });
    if (response.kind !== 'request' || !response.request) throw unexpectedManagementResponse();
    return response.request;
  }

  async saveRequestProgress(
    operationId: string,
    progress: Parameters<ManagementStore['saveRequestProgress']>[1],
    at: number,
  ) {
    const response = await this.execute({ kind: 'save_request_progress', operationId, progress, at });
    if (response.kind !== 'request' || !response.request) throw unexpectedManagementResponse();
    return response.request;
  }

  async completeRequest(
    operationId: string,
    result: Parameters<ManagementStore['completeRequest']>[1],
    at: number,
  ) {
    const response = await this.execute({ kind: 'complete_request', operationId, result, at });
    if (response.kind !== 'request' || !response.request) throw unexpectedManagementResponse();
    return response.request;
  }

  async putChangeSetProposal(input: Parameters<ManagementStore['putChangeSetProposal']>[0]) {
    const response = await this.execute({ kind: 'put_change_set_proposal', input });
    if (response.kind !== 'change_set_proposal' || !response.proposal) {
      throw unexpectedManagementResponse();
    }
    return response.proposal;
  }

  async getChangeSetProposal(proposalId: string) {
    const response = await this.execute({ kind: 'get_change_set_proposal', proposalId });
    if (response.kind !== 'change_set_proposal') throw unexpectedManagementResponse();
    return orUndefined(response.proposal);
  }

  async getActiveChangeSetProposal(
    input: Parameters<ManagementStore['getActiveChangeSetProposal']>[0],
  ) {
    const response = await this.execute({ kind: 'get_active_change_set_proposal', input });
    if (response.kind !== 'change_set_proposal') throw unexpectedManagementResponse();
    return orUndefined(response.proposal);
  }

  async findConnectionApproval(
    input: Parameters<ManagementStore['findConnectionApproval']>[0],
  ) {
    const response = await this.execute({ kind: 'find_connection_approval', input });
    if (response.kind !== 'change_set_proposal') throw unexpectedManagementResponse();
    return orUndefined(response.proposal);
  }

  async claimChangeSetProposal(
    input: Parameters<ManagementStore['claimChangeSetProposal']>[0],
  ) {
    const response = await this.execute({ kind: 'claim_change_set_proposal', input });
    if (response.kind !== 'change_set_proposal' || !response.proposal) {
      throw unexpectedManagementResponse();
    }
    return response.proposal;
  }

  async claimWebChangeSetProposal(
    input: Parameters<NonNullable<ManagementStore['claimWebChangeSetProposal']>>[0],
  ) {
    const response = await this.execute({ kind: 'claim_web_change_set_proposal', input });
    // A store from before the request answers nothing for it: the proposal stays unclaimed.
    if (response?.kind !== 'change_set_proposal' || !response.proposal) {
      throw unexpectedManagementResponse();
    }
    return response.proposal;
  }

  async reclaimChangeSetProposal(
    input: Parameters<ManagementStore['reclaimChangeSetProposal']>[0],
  ) {
    const response = await this.execute({ kind: 'reclaim_change_set_proposal', input });
    if (response.kind !== 'change_set_proposal' || !response.proposal) {
      throw unexpectedManagementResponse();
    }
    return response.proposal;
  }

  async saveChangeSetProposalProgress(
    proposalId: string,
    result: Parameters<ManagementStore['saveChangeSetProposalProgress']>[1],
    expectedUpdatedAt: number,
    at: number,
  ) {
    const response = await this.execute({
      kind: 'save_change_set_proposal_progress', proposalId, result, expectedUpdatedAt, at,
    });
    if (response.kind !== 'change_set_proposal' || !response.proposal) {
      throw unexpectedManagementResponse();
    }
    return response.proposal;
  }

  async completeChangeSetProposal(
    proposalId: string,
    result: Parameters<ManagementStore['completeChangeSetProposal']>[1],
    at: number,
    expectedUpdatedAt?: number,
  ) {
    const response = await this.execute({
      kind: 'complete_change_set_proposal',
      proposalId,
      result,
      at,
      ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
    });
    if (response.kind !== 'change_set_proposal' || !response.proposal) {
      throw unexpectedManagementResponse();
    }
    return response.proposal;
  }

  async markChangeSetProposalStale(proposalId: string, at: number, options?: StaleChangeSetProposalOptions) {
    const response = await this.execute({
      kind: 'mark_change_set_proposal_stale',
      proposalId,
      at,
      ...options?.from ? { from: options.from } : {},
    });
    if (response.kind !== 'change_set_proposal' || !response.proposal) {
      throw unexpectedManagementResponse();
    }
    return response.proposal;
  }

  async putUndo(record: Parameters<ManagementStore['putUndo']>[0]) {
    const response = await this.execute({ kind: 'put_undo', record });
    if (response.kind !== 'undo' || !response.undo) throw unexpectedManagementResponse();
    return response.undo;
  }

  async getUndo(operationId: string) {
    const response = await this.execute({ kind: 'get_undo', operationId });
    if (response.kind !== 'undo') throw unexpectedManagementResponse();
    return orUndefined(response.undo);
  }

  async consumeUndo(operationId: string, at: number, consumedBy?: string) {
    const response = await this.execute({ kind: 'consume_undo', operationId, at, ...(consumedBy ? { consumedBy } : {}) });
    if (response.kind !== 'undo' || !response.undo) throw unexpectedManagementResponse();
    return response.undo;
  }

  async putSetup(input: Parameters<ManagementStore['putSetup']>[0]) {
    const response = await this.execute({ kind: 'put_setup', input });
    if (response.kind !== 'setup' || !response.setup) throw unexpectedManagementResponse();
    return response.setup;
  }

  async claimAgentCreationWelcome(
    input: Parameters<ManagementStore['claimAgentCreationWelcome']>[0],
  ) {
    const response = await this.execute({ kind: 'claim_agent_creation_welcome', input });
    if (response.kind !== 'agent_creation_welcome_claim') {
      throw unexpectedManagementResponse();
    }
    return response.result;
  }

  async getSetup(setupOperationId: string, at?: number) {
    const response = await this.execute({
      kind: 'get_setup',
      setupOperationId,
      ...(at === undefined ? {} : { at }),
    });
    if (response.kind !== 'setup') throw unexpectedManagementResponse();
    return orUndefined(response.setup);
  }

  async exchangeSetup(input: Parameters<ManagementStore['exchangeSetup']>[0]) {
    const response = await this.execute({ kind: 'exchange_setup', input });
    if (response.kind !== 'setup' || !response.setup) throw unexpectedManagementResponse();
    return response.setup;
  }

  async authorizeSetup(input: Parameters<ManagementStore['authorizeSetup']>[0]) {
    const response = await this.execute({ kind: 'authorize_setup', input });
    if (response.kind !== 'setup' || !response.setup) throw unexpectedManagementResponse();
    return response.setup;
  }

  async failSetup(
    setupOperationId: string,
    browserSessionDigest: string,
    failureCode: string,
    at: number,
  ) {
    const response = await this.execute({
      kind: 'fail_setup', setupOperationId, browserSessionDigest, failureCode, at,
    });
    if (response.kind !== 'setup' || !response.setup) throw unexpectedManagementResponse();
    return response.setup;
  }

  async completeSetup(input: Parameters<ManagementStore['completeSetup']>[0]) {
    const response = await this.execute({ kind: 'complete_setup', input });
    if (response.kind !== 'setup' || !response.setup) throw unexpectedManagementResponse();
    return response.setup;
  }

  async revokeSetup(input: Parameters<ManagementStore['revokeSetup']>[0]) {
    const response = await this.execute({ kind: 'revoke_setup', input });
    if (response.kind !== 'setup' || !response.setup) throw unexpectedManagementResponse();
    return response.setup;
  }

  async putPrivateChannelSetupIntent(
    input: Parameters<ManagementStore['putPrivateChannelSetupIntent']>[0],
  ) {
    const response = await this.execute({ kind: 'put_private_channel_setup', input });
    if (response.kind !== 'private_channel_setup' || !response.intent) {
      throw unexpectedManagementResponse();
    }
    return response.intent;
  }

  async getPrivateChannelSetupIntent(setupId: string) {
    const response = await this.execute({ kind: 'get_private_channel_setup', setupId });
    if (response.kind !== 'private_channel_setup') throw unexpectedManagementResponse();
    return orUndefined(response.intent);
  }

  async claimPrivateChannelSetupIntent(
    input: Parameters<ManagementStore['claimPrivateChannelSetupIntent']>[0],
  ) {
    const response = await this.execute({ kind: 'claim_private_channel_setup', input });
    if (response.kind !== 'private_channel_setup_claim') throw unexpectedManagementResponse();
    return response.result;
  }

  async completePrivateChannelSetupIntent(
    input: Parameters<ManagementStore['completePrivateChannelSetupIntent']>[0],
  ) {
    const response = await this.execute({ kind: 'complete_private_channel_setup', input });
    if (response.kind !== 'private_channel_setup' || !response.intent) {
      throw unexpectedManagementResponse();
    }
    return response.intent;
  }

  async requirePrivateChannelSetupRecovery(
    input: Parameters<ManagementStore['requirePrivateChannelSetupRecovery']>[0],
  ) {
    const response = await this.execute({ kind: 'require_private_channel_setup_recovery', input });
    if (response.kind !== 'private_channel_setup' || !response.intent) {
      throw unexpectedManagementResponse();
    }
    return response.intent;
  }

  async putOutbox(record: Parameters<ManagementStore['putOutbox']>[0]) {
    const response = await this.execute({ kind: 'put_outbox', record });
    if (response.kind !== 'outbox' || !response.outbox) throw unexpectedManagementResponse();
    return response.outbox;
  }

  async claimIntroduction(input: Parameters<ManagementStore['claimIntroduction']>[0]) {
    const response = await this.execute({ kind: 'claim_introduction', input });
    if (response.kind !== 'introduction_claim') throw unexpectedManagementResponse();
    return response.result;
  }

  async queueOwedAgentWelcome(input: Parameters<ManagementStore['queueOwedAgentWelcome']>[0]) {
    const response = await this.execute({ kind: 'queue_owed_agent_welcome', input });
    if (response.kind !== 'owed_agent_welcome') throw unexpectedManagementResponse();
    return response.result;
  }

  async getOutboxForOperation(operationId: string) {
    const response = await this.execute({ kind: 'get_outbox_for_operation', operationId });
    if (response.kind !== 'outbox') throw unexpectedManagementResponse();
    return orUndefined(response.outbox);
  }

  async claimDueOutbox(at: number, limit: number, leaseUntil: number) {
    const response = await this.execute({ kind: 'claim_due_outbox', at, limit, leaseUntil });
    if (response.kind !== 'outbox_batch') throw unexpectedManagementResponse();
    return response.outbox;
  }

  async settleOutbox(input: Parameters<ManagementStore['settleOutbox']>[0]) {
    const response = await this.execute({ kind: 'settle_outbox', ...input });
    if (response.kind !== 'outbox' || !response.outbox) throw unexpectedManagementResponse();
    return response.outbox;
  }

  async cleanupRetention(at: number, limit = 250) {
    const response = await this.execute({ kind: 'cleanup_retention', at, limit });
    if (response.kind !== 'retention') throw unexpectedManagementResponse();
    return response.deleted;
  }
}

export class CfConfigStore implements ConfigStore {
  constructor(private readonly stub: TagStateStubSource, _engineEnv?: Record<string, unknown>) {}

  async listAgents(): Promise<CustomAgentConfig[]> {
    return rpcVia(this.stub,'configListAgents', (stub) => stub.configListAgents());
  }

  async listUserAgents(): Promise<CustomAgentConfig[]> {
    return rpcVia(this.stub,'configListUserAgents', (stub) => stub.configListUserAgents());
  }

  /** Older stores list all Agents. */
  async listAgentAppBots(): Promise<AgentAppBot[]> {
    return rpcVia(this.stub, 'configListAgentAppBots', (stub) => withStoreFallback(
      'configListAgentAppBots',
      () => stub.configListAgentAppBots(),
      async () => ({ ok: true, value: agentAppBots(await this.listAgents()) }),
    ));
  }

  async getModelConnections() {
    const { readSelectionBatch } = await import('./model-selection-rpc.ts');
    const vendors = ['anthropic', 'openai'] as const;
    const reads = vendors.map(vendor => ({ method: 'configModelConnection', args: [vendor] }));
    const results = await rpcVia(this.stub, 'stateReadBatch', async stub =>
      ({ ok: true, value: await readSelectionBatch(stub, reads) }));
    const answers: Partial<Record<Vendor, ModelConnection>> = {};
    vendors.forEach((vendor, i) => {
      const result = results[i];
      if (result?.ok) answers[vendor] = result.value as ModelConnection;
    });
    return answers;
  }

  async getModelConnection(vendor: Vendor): Promise<ModelConnection> {
    return readVia(this.stub, 'configModelConnection', [vendor], stub => withStoreFallback(
      'configModelConnection',
      () => stub.configModelConnection(vendor),
      async (reason, error) => {
        // Only an owner that predates the method takes the settings path. The
        // settings alone cannot say a subscription is usable, so any other
        // rejection keeps the caller's reconnect and retry.
        if (reason !== 'method_missing') throw error;
        const { selectionFromSettings, selectionKeys } = await import('./model-selection-rpc.ts');
        const result = await rpcResultVia(this.stub, 'settingGetMany', fresh => fresh.settingGetMany(selectionKeys(vendor)));
        return selectionFromSettings(vendor, result);
      },
    ));
  }

  async getAgent(agentId: string): Promise<CustomAgentConfig> {
    return readVia(this.stub, 'configGetAgent', [agentId], (stub) => stub.configGetAgent(agentId));
  }

  async getAgentFirstAsk(agentId: string): Promise<string | null> {
    return rpcVia(this.stub, 'configGetAgentFirstAsk', (stub) => stub.configGetAgentFirstAsk(agentId));
  }

  // Agent recipes. No fallback: a store on older code rejects configRecipe, and nothing runs.
  private async recipe<K extends ConfigRecipeRpcResponse['kind']>(
    request: ConfigRecipeRpcRequest,
    kind: K,
  ): Promise<Extract<ConfigRecipeRpcResponse, { kind: K }>> {
    const response = await rpcVia(this.stub, 'configRecipe', (stub) => stub.configRecipe(request), request.kind);
    if (response?.kind !== kind) throw new Error('Unexpected config recipe RPC response');
    return response as Extract<ConfigRecipeRpcResponse, { kind: K }>;
  }

  async getAgentPendingSetup(agentId: string): Promise<AgentPendingSetupRead> {
    return (await this.recipe({ kind: 'get_pending_setup', agentId }, 'pending_setup')).read;
  }

  async updateAgentPendingSetup(
    agentId: string,
    pendingSetup: StoredAgentPendingSetup | null,
    expectedRevision: number,
  ): Promise<AgentPendingSetupWrite> {
    return (await this.recipe(
      { kind: 'update_pending_setup', agentId, pendingSetup, expectedRevision }, 'pending_setup_write',
    )).write;
  }

  async getAgentRecipeCreate(key: AgentRecipeCreateKey): Promise<AgentRecipeCreateRecord | null> {
    return (await this.recipe({ kind: 'get_create', key }, 'create')).record;
  }

  async createAgentFromRecipe(input: CreateAgentFromRecipeInput): Promise<AgentRecipeCreateResult> {
    return (await this.recipe({ kind: 'create_agent', input }, 'created')).result;
  }

  async materializeChickpeaAgent(): Promise<CustomAgentConfig> {
    return rpcVia(this.stub,'configMaterializeChickpeaAgent', (stub) => stub.configMaterializeChickpeaAgent());
  }

  async createAgent(
    agent: AgentCreateInput,
    creationFence?: AgentCreationFence,
    firstAsk?: string,
  ): Promise<CustomAgentConfig> {
    return rpcVia(
      this.stub,
      'configCreateAgent',
      (stub) => stub.configCreateAgent(agent, creationFence, firstAsk),
    );
  }

  async updateAgent(agentId: string, patch: ConfigAgentPatch, expectedRevision?: number): Promise<CustomAgentConfig> {
    return rpcVia(this.stub,
      'configUpdateAgent',
      (stub) => stub.configUpdateAgent(agentId, patch, expectedRevision),
    );
  }

  async markOAuthReauthorizationRequired(target: OAuthReauthorizationTarget): Promise<boolean> {
    return rpcVia(this.stub,
      'configMarkOAuthReauthorizationRequired',
      (stub) => stub.configMarkOAuthReauthorizationRequired(target),
    );
  }

  async markApiCredentialReady(target: ApiCredentialTarget): Promise<boolean> {
    return rpcVia(this.stub,
      'configMarkApiCredentialReady',
      (stub) => stub.configMarkApiCredentialReady(target),
    );
  }

  async deleteAgent(
    agentId: string,
    expectedRevision?: number,
    expectedCredentialIncarnation?: string,
  ): Promise<boolean> {
    return rpcVia(this.stub,'configDeleteAgent', (stub) =>
      stub.configDeleteAgent(agentId, expectedRevision, expectedCredentialIncarnation));
  }

  async deleteAgentWithMemory(
    agentId: string,
    idempotencyKey: string,
    expectedRevision: number,
    expectedCredentialIncarnation: string,
  ): Promise<boolean> {
    return rpcVia(this.stub,
      'configDeleteAgentWithMemory',
      (stub) => stub.configDeleteAgentWithMemory(
        agentId,
        idempotencyKey,
        expectedRevision,
        expectedCredentialIncarnation,
      ),
    );
  }

  async archiveAgent(
    agentId: string,
    options?: {
      replacementDefaultAgentId?: string;
      expectedRevision?: number;
      expectedCredentialIncarnation?: string;
    },
  ): Promise<CustomAgentConfig> {
    return rpcVia(this.stub,'configArchiveAgent', (stub) => stub.configArchiveAgent(agentId, options));
  }

  async restoreAgent(
    agentId: string,
    expectedRevision?: number,
    expectedCredentialIncarnation?: string,
  ): Promise<CustomAgentConfig> {
    return rpcVia(this.stub,'configRestoreAgent', (stub) =>
      stub.configRestoreAgent(agentId, expectedRevision, expectedCredentialIncarnation));
  }

  async ensureWorkspaceInstallation(
    input: EnsureWorkspaceInstallationInput,
  ): Promise<WorkspaceInstallation> {
    return rpcVia(this.stub,
      'configEnsureWorkspaceInstallation',
      (stub) => stub.configEnsureWorkspaceInstallation(input),
    );
  }

  async retainGatewayInstallation(input: import('./store.ts').RetainGatewayInstallationInput): Promise<boolean> {
    return rpcVia(this.stub,
      'configRetainGatewayInstallation',
      (stub) => stub.configRetainGatewayInstallation(input),
    );
  }

  async refreshGatewayClaimSetup(input: import('./store.ts').RefreshGatewayClaimSetupInput): Promise<boolean> {
    return rpcVia(this.stub,
      'configRefreshGatewayClaimSetup',
      (stub) => stub.configRefreshGatewayClaimSetup(input),
    );
  }

  async getWorkspaceInstallation(workspaceId: string): Promise<WorkspaceInstallation | undefined> {
    return orUndefined(await readVia(this.stub,
      'configGetWorkspaceInstallation',
      [workspaceId],
      (stub) => stub.configGetWorkspaceInstallation(workspaceId),
    ));
  }

  async listWorkspaceInstallations(): Promise<WorkspaceInstallation[]> {
    return rpcVia(this.stub,
      'configListWorkspaceInstallations',
      (stub) => stub.configListWorkspaceInstallations(),
    );
  }

  async updateWorkspaceInstallation(
    workspaceId: string,
    patch: WorkspaceInstallationPatch,
    expectedRevision?: number,
  ): Promise<WorkspaceInstallation> {
    return rpcVia(this.stub,
      'configUpdateWorkspaceInstallation',
      (stub) => stub.configUpdateWorkspaceInstallation(workspaceId, patch, expectedRevision),
    );
  }

  async setWorkspaceDefaultAgent(
    workspaceId: string,
    agentId: string,
    expectedRevision?: number,
  ): Promise<WorkspaceInstallation> {
    return rpcVia(this.stub,
      'configSetWorkspaceDefaultAgent',
      (stub) => stub.configSetWorkspaceDefaultAgent(workspaceId, agentId, expectedRevision),
    );
  }

  async getWorkspaceModelDefault(
    workspaceId: string,
  ): Promise<WorkspaceModelDefault | undefined> {
    return orUndefined(await rpcVia(this.stub,
      'configGetWorkspaceModelDefault',
      (stub) => stub.configGetWorkspaceModelDefault(workspaceId),
    ));
  }

  async putWorkspaceModelDefault(
    input: WorkspaceModelDefaultInput,
    expectedRevision?: number,
  ): Promise<WorkspaceModelDefault> {
    return rpcVia(this.stub,
      'configPutWorkspaceModelDefault',
      (stub) => stub.configPutWorkspaceModelDefault(input, expectedRevision),
    );
  }

  async getWorkspaceModelRole(
    workspaceId: string,
    role: NonChatModelRole,
  ): Promise<WorkspaceModelRole | undefined> {
    return orUndefined(await readVia(this.stub,
      'configGetWorkspaceModelRole',
      [workspaceId, role],
      (stub) => stub.configGetWorkspaceModelRole(workspaceId, role),
    ));
  }

  async putWorkspaceModelRole(
    input: WorkspaceModelRoleInput,
    expectedRevision?: number,
  ): Promise<WorkspaceModelRole> {
    return rpcVia(this.stub,
      'configPutWorkspaceModelRole',
      (stub) => stub.configPutWorkspaceModelRole(input, expectedRevision),
    );
  }

  async getAgentModelRole(
    agentId: string,
    role: NonChatModelRole,
  ): Promise<AgentModelRole | undefined> {
    return orUndefined(await readVia(this.stub,
      'configGetAgentModelRole',
      [agentId, role],
      (stub) => stub.configGetAgentModelRole(agentId, role),
    ));
  }

  async putAgentModelRole(
    input: AgentModelRoleInput,
    expectedRevision?: number,
  ): Promise<AgentModelRole> {
    return rpcVia(this.stub,
      'configPutAgentModelRole',
      (stub) => stub.configPutAgentModelRole(input, expectedRevision),
    );
  }

  async updateAgentWithModelRoles(
    agentId: string,
    patch: ConfigAgentPatch,
    roles: readonly AgentModelRolePatch[],
    expectedRevision?: number,
  ): Promise<CustomAgentConfig> {
    return rpcVia(this.stub,
      'configUpdateAgentWithModelRoles',
      (stub) => stub.configUpdateAgentWithModelRoles(agentId, patch, roles, expectedRevision),
    );
  }

  async prepareChickpeaCutover(
    input: PrepareChickpeaCutoverInput,
  ): Promise<ChickpeaCutoverPreflight> {
    return rpcVia(this.stub,'configPrepareChickpeaCutover', (stub) => stub.configPrepareChickpeaCutover(input));
  }

  async preflightChickpeaCutover(workspaceId: string): Promise<ChickpeaCutoverPreflight> {
    return rpcVia(this.stub,
      'configPreflightChickpeaCutover',
      (stub) => stub.configPreflightChickpeaCutover(workspaceId),
    );
  }

  async activateChickpeaCutover(
    input: ActivateChickpeaCutoverInput,
  ): Promise<ChickpeaCutoverActivation> {
    return rpcVia(this.stub,
      'configActivateChickpeaCutover',
      (stub) => stub.configActivateChickpeaCutover(input),
    );
  }

  async rollbackChickpeaCutover(
    input: RollbackChickpeaCutoverInput,
  ): Promise<ChickpeaCutoverPreflight> {
    return rpcVia(this.stub,
      'configRollbackChickpeaCutover',
      (stub) => stub.configRollbackChickpeaCutover(input),
    );
  }

  async listAgentChannelGrants(
    workspaceId?: string,
    channelId?: string,
  ): Promise<AgentChannelGrant[]> {
    return readVia(this.stub,
      'configListAgentChannelGrants',
      [workspaceId, channelId],
      (stub) => stub.configListAgentChannelGrants(workspaceId, channelId),
    );
  }

  async putAgentChannelGrant(
    input: AgentChannelGrantInput,
    expectedRevision?: number,
  ): Promise<AgentChannelGrant> {
    return rpcVia(this.stub,
      'configPutAgentChannelGrant',
      (stub) => stub.configPutAgentChannelGrant(input, expectedRevision),
    );
  }

  async deleteAgentChannelGrant(
    workspaceId: string,
    channelId: string,
    agentId: string,
  ): Promise<boolean> {
    return rpcVia(this.stub,
      'configDeleteAgentChannelGrant',
      (stub) => stub.configDeleteAgentChannelGrant(workspaceId, channelId, agentId),
    );
  }

  async getAgentThreadRoute(
    workspaceId: string,
    channelId: string,
    threadTs: string,
  ): Promise<AgentThreadRoute | undefined> {
    return orUndefined(
      await rpcVia(this.stub,
        'configGetAgentThreadRoute',
        (stub) => stub.configGetAgentThreadRoute(workspaceId, channelId, threadTs),
      ),
    );
  }

  async putAgentThreadRoute(
    input: AgentThreadRouteInput,
    expectedRevision?: number,
  ): Promise<AgentThreadRoute> {
    return rpcVia(this.stub,
      'configPutAgentThreadRoute',
      (stub) => stub.configPutAgentThreadRoute(input, expectedRevision),
    );
  }

  async deleteAgentThreadRoute(
    workspaceId: string,
    channelId: string,
    threadTs: string,
  ): Promise<boolean> {
    return rpcVia(this.stub,
      'configDeleteAgentThreadRoute',
      (stub) => stub.configDeleteAgentThreadRoute(workspaceId, channelId, threadTs),
    );
  }

  async listSlackPublicContext(
    workspaceId: string,
    channelId: string,
    rootTs: string,
  ): Promise<SlackPublicContextEntry[]> {
    return readVia(this.stub,
      'configListSlackPublicContext',
      [workspaceId, channelId, rootTs],
      (stub) => stub.configListSlackPublicContext(workspaceId, channelId, rootTs),
    );
  }

  async listRecentSlackPublicContext(
    input: RecentSlackPublicContextInput,
  ): Promise<SlackPublicContextEntry[]> {
    return rpcVia(this.stub,
      'configListRecentSlackPublicContext',
      (stub) => stub.configListRecentSlackPublicContext(input),
    );
  }

  async listRecentSlackAgentReplies(
    input: RecentSlackAgentRepliesInput,
  ): Promise<RecentSlackAgentReply[]> {
    return rpcVia(this.stub,
      'configListRecentSlackAgentReplies',
      (stub) => stub.configListRecentSlackAgentReplies(input),
    );
  }

  async putSlackPublicContext(
    input: SlackPublicContextEntryInput,
  ): Promise<SlackPublicContextEntry> {
    return rpcVia(this.stub,'configPutSlackPublicContext', (stub) => stub.configPutSlackPublicContext(input));
  }

  async seedSlackPublicContext(inputs: SlackPublicContextEntryInput[]): Promise<number> {
    return rpcVia(this.stub,'configSeedSlackPublicContext', (stub) => stub.configSeedSlackPublicContext(inputs));
  }

  async deleteSlackPublicContextMessage(
    workspaceId: string,
    channelId: string,
    rootTs: string,
    messageTs: string,
  ): Promise<boolean> {
    return rpcVia(this.stub,
      'configDeleteSlackPublicContextMessage',
      (stub) => stub.configDeleteSlackPublicContextMessage(workspaceId, channelId, rootTs, messageTs),
    );
  }

  async deleteSlackPublicContextRoot(
    workspaceId: string,
    channelId: string,
    rootTs: string,
  ): Promise<number> {
    return rpcVia(this.stub,
      'configDeleteSlackPublicContextRoot',
      (stub) => stub.configDeleteSlackPublicContextRoot(workspaceId, channelId, rootTs),
    );
  }

  async listConnectionAccounts(workspaceId: string): Promise<ConnectionAccount[]> {
    return readVia(this.stub,
      'configListConnectionAccounts',
      [workspaceId],
      (stub) => stub.configListConnectionAccounts(workspaceId),
    );
  }

  async putConnectionAccount(
    input: ConnectionAccountInput,
    expectedRevision?: number,
  ): Promise<ConnectionAccount> {
    return rpcVia(this.stub,
      'configPutConnectionAccount',
      (stub) => stub.configPutConnectionAccount(input, expectedRevision),
    );
  }

  async createAgentOwnedConnection(
    input: AgentOwnedConnectionInput,
  ): Promise<AgentOwnedConnection> {
    return rpcVia(this.stub,
      'configCreateAgentOwnedConnection',
      (stub) => stub.configCreateAgentOwnedConnection(input),
    );
  }

  async beginUnusedDisconnect(id: string, revision: number): Promise<ConnectionAccount | undefined> {
    return (await rpcVia(this.stub, 'configBeginUnusedDisconnect', (stub) =>
      withStoreFallback<StateRpcResult<ConnectionAccount | null>>(
        'configBeginUnusedDisconnect',
        () => stub.configBeginUnusedDisconnect(id, revision),
        async () => ({ ok: true, value: null }),
      ))) ?? undefined;
  }

  async finishUnusedDisconnect(id: string, revision: number, lifecycle: ConnectionAccount['lifecycle']): Promise<ConnectionAccount> {
    return rpcVia(this.stub, 'configFinishUnusedDisconnect', (stub) => stub.configFinishUnusedDisconnect(id, revision, lifecycle));
  }

  async saveManagedSelection(
    account: ConnectionAccount, expected: AgentConnectionBinding, next: AgentConnectionBindingInput,
  ): Promise<AgentOwnedConnection | undefined> {
    return (await rpcVia(this.stub,
      'configSaveManagedSelection',
      (stub) => withStoreFallback<StateRpcResult<AgentOwnedConnection | null>>(
        'configSaveManagedSelection',
        () => stub.configSaveManagedSelection(account, expected, next),
        // An older store cannot commit both limits atomically. Ask the caller to refresh.
        async () => ({ ok: true, value: null }),
      ),
    )) ?? undefined;
  }

  async applySignInGroup(change: SignInGroupChange): Promise<ConnectionAccount[]> {
    return rpcVia(this.stub,
      'configApplySignInGroup',
      (stub) => stub.configApplySignInGroup(change),
    );
  }

  async releaseSignInReference(input: {
    connectionAccountId: string;
    expectedRevision: number;
  }): Promise<SignInReferenceRelease> {
    return rpcVia(this.stub,
      'configReleaseSignInReference',
      (stub) => stub.configReleaseSignInReference(input),
    );
  }

  async listAgentConnectionBindings(agentId: string): Promise<AgentConnectionBinding[]> {
    return readVia(this.stub,
      'configListAgentConnectionBindings',
      [agentId],
      (stub) => stub.configListAgentConnectionBindings(agentId),
    );
  }

  async getAgentConnectionBindingForAccount(
    connectionAccountId: string,
  ): Promise<AgentConnectionBinding | undefined> {
    return orUndefined(await rpcVia(this.stub,
      'configGetAgentConnectionBindingForAccount',
      (stub) => stub.configGetAgentConnectionBindingForAccount(connectionAccountId),
    ));
  }

  async putAgentConnectionBinding(
    input: AgentConnectionBindingInput,
  ): Promise<AgentConnectionBinding> {
    return rpcVia(this.stub,
      'configPutAgentConnectionBinding',
      (stub) => stub.configPutAgentConnectionBinding(input),
    );
  }

  async putAgentConnectionBindingIfUnchanged(
    expected: AgentConnectionBinding,
    next: AgentConnectionBindingInput,
    expectedAccountRevision?: number,
  ): Promise<AgentConnectionBinding | undefined> {
    return orUndefined(await rpcVia(this.stub,
      'configPutAgentConnectionBindingIfUnchanged',
      (stub) => stub.configPutAgentConnectionBindingIfUnchanged(expected, next, expectedAccountRevision),
    ));
  }

  async listAgentScheduleReferences(agentId: string): Promise<AgentScheduleReference[]> {
    return (await rpcVia(this.stub,
      'configListAgentScheduleReferences',
      (stub) => stub.configListAgentScheduleReferences(agentId),
    ))
      .map(withScheduleReferenceDestination);
  }

  async summarizeAdoptionInventory(): Promise<AdoptionInventorySummary> {
    return rpcVia(this.stub,
      'configSummarizeAdoptionInventory',
      (stub) => stub.configSummarizeAdoptionInventory(),
    );
  }

  async getAgentScheduleReference(scheduleId: string): Promise<AgentScheduleReference | undefined> {
    const reference = orUndefined(await rpcVia(this.stub,
      'configGetAgentScheduleReference',
      (stub) => stub.configGetAgentScheduleReference(scheduleId),
    ));
    return reference ? withScheduleReferenceDestination(reference) : undefined;
  }

  async putAgentScheduleReference(
    input: AgentScheduleReferenceInput,
    expectedRevision?: number,
  ): Promise<AgentScheduleReference> {
    return withScheduleReferenceDestination(
      await rpcVia(this.stub,
        'configPutAgentScheduleReference',
        (stub) => stub.configPutAgentScheduleReference(input, expectedRevision),
      ),
    );
  }

  async retireAgentScheduleReference(scheduleId: string): Promise<boolean> {
    return rpcVia(this.stub,
      'configRetireAgentScheduleReference',
      (stub) => stub.configRetireAgentScheduleReference(scheduleId),
    );
  }

  async listChannels(): Promise<ChannelConfig[]> {
    return rpcVia(this.stub,'configListChannels', (stub) => stub.configListChannels());
  }

  async getChannel(workspaceId: string, channelId: string): Promise<ChannelConfig | undefined> {
    return orUndefined(await rpcVia(this.stub,
      'configGetChannel',
      (stub) => stub.configGetChannel(workspaceId, channelId),
    ));
  }

  async putChannel(channel: ChannelConfig, expectedRevision?: number): Promise<ChannelConfig> {
    return rpcVia(this.stub,'configPutChannel', (stub) => stub.configPutChannel(channel, expectedRevision));
  }

  async refreshChannelLabel(workspaceId: string, channelId: string, label: string): Promise<boolean> {
    return rpcVia(this.stub,
      'configRefreshChannelLabel',
      (stub) => stub.configRefreshChannelLabel(workspaceId, channelId, label),
    );
  }

  async getAgentReferences(agentId: string): Promise<AgentReferenceSummary> {
    return rpcVia(this.stub,'configGetAgentReferences', (stub) => stub.configGetAgentReferences(agentId));
  }
}

export class CfAgentSnapshotStore implements AgentSnapshotStore {
  constructor(private readonly stub: TagStateStubSource) {}

  async get(threadKey: string): Promise<AgentSnapshot | undefined> {
    return orUndefined(await rpcVia(this.stub,'snapshotGet', (stub) => stub.snapshotGet(threadKey)));
  }

  async putIfAbsent(threadKey: string, snapshot: AgentSnapshot): Promise<AgentSnapshot> {
    return rpcVia(this.stub,'snapshotPutIfAbsent', (stub) => stub.snapshotPutIfAbsent(threadKey, snapshot));
  }

  async replace(threadKey: string, snapshot: AgentSnapshot): Promise<AgentSnapshot> {
    return rpcVia(this.stub,'snapshotReplace', (stub) => stub.snapshotReplace(threadKey, snapshot));
  }

  async listLiveRootsByAgent(agentId: string): Promise<AgentSnapshotRootReference[]> {
    return rpcVia(this.stub,
      'snapshotListLiveRootsByAgent',
      (stub) => stub.snapshotListLiveRootsByAgent(agentId),
    );
  }
}

export class CfSlackStateStore implements SlackStateStore {
  constructor(private readonly stub: TagStateStubSource) {}

  async claim(key: string): Promise<boolean> {
    return rpcVia(this.stub,'claim', (stub) => stub.claim(key));
  }

  async release(key: string): Promise<void> {
    await rpcVia(this.stub,'release', (stub) => stub.release(key));
  }

  async start(key: string): Promise<void> {
    await rpcVia(this.stub,'threadStart', (stub) => stub.threadStart(key));
  }

  async has(key: string): Promise<boolean> {
    return rpcVia(this.stub,'threadHas', (stub) => stub.threadHas(key));
  }

  async isActiveWork(key: string) {
    return rpcVia(this.stub,'threadActiveWorkGet', (stub) => stub.threadActiveWorkGet(key));
  }

  async setActiveWork(key: string, generation: string, active: boolean) {
    await rpcVia(this.stub,'threadActiveWorkSet', (stub) => stub.threadActiveWorkSet(key, generation, active));
  }

  async admitCanonical(input: SlackCanonicalAdmissionInput) {
    return rpcVia(this.stub,'admitSlackTurn', (stub) => stub.admitSlackTurn(input));
  }

  /** A store that lacks the method, or cannot be reached, admits nothing into a web conversation. */
  async admitWebTurn(request: SlackWebTurnAdmissionRequest): Promise<SlackWebTurnAdmissionResponse> {
    return rpcVia(this.stub, 'webChatAdmit', (stub) => withStoreFallback<StateRpcResult<SlackWebTurnAdmissionResponse>>(
      'webChatAdmit',
      () => stub.webChatAdmit(request),
      async () => ({ ok: true, value: { ok: false, error: 'unsupported' } }),
    ));
  }

  async retireWebChat(request: WebRetirementRequest): Promise<WebRetirementResponse> {
    return rpcVia(this.stub, 'webChatRetire', (stub) => withStoreFallback<StateRpcResult<WebRetirementResponse>>(
      'webChatRetire',
      () => stub.webChatRetire(request),
      async () => ({ ok: true, value: { op: 'unsupported' } }),
    ));
  }

  async noteDelivery(note: SlackDeliveryNote) {
    await rpcVia(this.stub, 'noteSlackDelivery', (stub) => stub.noteSlackDelivery(note));
  }

  /** Never replayed: on a store that cannot take the call, the Worker's own admission is the replay. */
  async admitDelivery(delivery: SlackDirectDelivery): Promise<SlackDirectDeliveryAdmission> {
    return rpcVia(this.stub, 'admitSlackDelivery', (stub) => withStoreFallback<StateRpcResult<SlackDirectDeliveryAdmission>>(
      'admitSlackDelivery',
      () => stub.admitSlackDelivery(delivery),
      async (reason) => ({ ok: true, value: { outcome: 'fallback', reason } }),
    ));
  }

  async noteFrontDeskHandoff(note: SlackFrontDeskHandoffNote) {
    await rpcVia(this.stub, 'noteFrontDeskHandoff', (stub) => stub.noteFrontDeskHandoff(note));
  }

  async admitEdit(edit: SlackMessageEdit) {
    return rpcVia(this.stub, 'slackTurnAdmitEdit', (stub) => stub.slackTurnAdmitEdit(edit));
  }

  async steerTurn(...args: Parameters<NonNullable<SlackStateStore['steerTurn']>>) {
    return rpcVia(this.stub, 'slackTurnSteer', (stub) => stub.slackTurnSteer(...args));
  }

  async finishTurnStop(...args: Parameters<NonNullable<SlackStateStore['finishTurnStop']>>) {
    return orUndefined(await rpcVia(this.stub,
      'slackTurnStopFinish',
      (stub) => stub.slackTurnStopFinish(...args),
    ));
  }

  async foldTurn(request: TurnFoldRequest) {
    return rpcVia(this.stub, 'slackTurnFold', (stub) => stub.slackTurnFold(request));
  }

  async turnReadThrough(headId: string) {
    return orUndefined(await rpcVia(this.stub, 'slackTurnReadThrough', (stub) => stub.slackTurnReadThrough(headId)));
  }

  /** One TurnJob as a runner reads it (a mid-run 👀 checks its row after adding). */
  async turnJobView(id: string) {
    return rpcVia(this.stub, 'threadRunnerTurn', (stub) => stub.threadRunnerTurn({ kind: 'view', id }), 'view');
  }

  async runningDirectThreads(...args: Parameters<NonNullable<SlackStateStore['runningDirectThreads']>>) {
    return rpcVia(this.stub, 'slackTurnDirectThreads', (stub) => stub.slackTurnDirectThreads(...args));
  }

  async runFacts(turnJobId: string) {
    return orUndefined(await rpcVia(this.stub, 'slackRunFacts', (stub) => stub.slackRunFacts(turnJobId)));
  }

  async executeUiSurface(request: UiSurfaceRpcRequest) {
    return rpcVia(this.stub, 'uiSurfaceExecute', (stub) => stub.uiSurfaceExecute(request), request.kind);
  }

  async resumeTurnAfterOAuth(originalTaskId: string, continuationId: string) {
    return rpcVia(this.stub,
      'resumeTurnAfterOAuth',
      (stub) => stub.resumeTurnAfterOAuth(originalTaskId, continuationId),
    );
  }

  async pinAgentBinding(
    input: Parameters<SlackStateStore['pinAgentBinding']>[0],
    expected?: Parameters<SlackStateStore['pinAgentBinding']>[1],
  ) {
    return rpcVia(this.stub,'slackAgentBindingPin', (stub) => stub.slackAgentBindingPin(input, expected));
  }

  async getAgentBinding(continuityKey: string) {
    return orUndefined(await readVia(this.stub,
      'slackAgentBindingGet', [continuityKey],
      (stub) => stub.slackAgentBindingGet(continuityKey),
    ));
  }

  async prepareFlueDispatch(
    id: string,
    message: string,
    observation: Parameters<TagStateRpc['slackFlueDispatchPrepare']>[2],
    threadImages?: Parameters<TagStateRpc['slackFlueDispatchPrepare']>[3],
    admittedListIds?: Parameters<TagStateRpc['slackFlueDispatchPrepare']>[4],
    turnEnvelope?: Parameters<TagStateRpc['slackFlueDispatchPrepare']>[5],
    threadFileIds?: Parameters<TagStateRpc['slackFlueDispatchPrepare']>[6],
    workspaceChangeTools?: Parameters<TagStateRpc['slackFlueDispatchPrepare']>[7],
  ) {
    return rpcVia(this.stub,
      'slackFlueDispatchPrepare',
      (stub) => stub.slackFlueDispatchPrepare(
        id, message, observation, threadImages, admittedListIds, turnEnvelope, threadFileIds, workspaceChangeTools,
      ),
    );
  }

  async getTurnEnvelope(id: string) {
    return orUndefined(await rpcVia(this.stub,'slackTurnEnvelopeGet', (stub) => stub.slackTurnEnvelopeGet(id)));
  }

  /** A store on code from before slackOwnBotRun names no run: the installation's bot repairs it, as before. */
  async ownBotRun(id: string) {
    return orUndefined(await rpcVia(this.stub, 'slackOwnBotRun', (stub) => withStoreFallback<StateRpcResult<SlackRunSpeaker | null>>(
      'slackOwnBotRun',
      () => stub.slackOwnBotRun(id),
      async () => ({ ok: true, value: null }),
    )));
  }

  async recordWorkspaceObject(object: InstallationWorkspaceObject) {
    await rpcVia(this.stub, 'slackWorkspaceObjectRecord', (stub) => stub.slackWorkspaceObjectRecord(object));
  }

  async reconcileFlueExistingInstance(id: string, uid: string) {
    return rpcVia(this.stub,
      'slackFlueExistingInstanceReconcile',
      (stub) => stub.slackFlueExistingInstanceReconcile(id, uid),
    );
  }

  async recordFlueReceipt(
    id: string,
    receipt: Parameters<TagStateRpc['slackFlueReceiptRecord']>[1],
  ) {
    return rpcVia(this.stub,'slackFlueReceiptRecord', (stub) => stub.slackFlueReceiptRecord(id, receipt));
  }

  async recordFlueSettlement(
    id: string,
    settlement: Parameters<TagStateRpc['slackFlueSettlementRecord']>[1],
  ) {
    return rpcVia(this.stub,
      'slackFlueSettlementRecord',
      (stub) => stub.slackFlueSettlementRecord(id, settlement),
    );
  }

  async matchFlueObservation(instanceId: string, submissionId?: string) {
    return orUndefined(
      await rpcVia(this.stub,
        'slackFlueObservationMatch',
        (stub) => stub.slackFlueObservationMatch(instanceId, submissionId ),
      ),
    );
  }

  /** A live test run's plan for the submission asking, which the first to ask binds. */
  async bindTestRunModelAccess(instanceId: string, submissionId: string) {
    return orUndefined(await rpcVia(this.stub,
      'testRunModelAccessBind',
      (stub) => stub.testRunModelAccessBind(instanceId, submissionId),
    ));
  }

  async markTurnRecoveryRequired(id: string, reason: string): Promise<void> {
    await rpcVia(this.stub,'slackTurnRecoveryRequired', (stub) => stub.slackTurnRecoveryRequired(id, reason));
  }

  async listTurnRecoveryRequired(limit = 50) {
    return rpcVia(this.stub,'slackTurnRecoveryList', (stub) => stub.slackTurnRecoveryList(limit));
  }

  async retrySlackInstallationRecovery(workspaceId: string) {
    return rpcVia(this.stub,
      'slackInstallationRecoveryRetry',
      (stub) => stub.slackInstallationRecoveryRetry(workspaceId),
    );
  }

  async resolveTurnRecoveryRequired(id: string) {
    return rpcVia(this.stub,'slackTurnRecoveryResolve', (stub) => stub.slackTurnRecoveryResolve(id));
  }

  async runtimeDrainCounts() {
    const status = await rpcVia(this.stub,'runtimeDrainStatus', (stub) => stub.runtimeDrainStatus());
    return {
      pendingLegacyTurnJobs: status.categories.pendingLegacyTurnJobs,
      pendingLedgerTurnJobs: status.categories.pendingLedgerTurnJobs,
      pendingSlackInteractionCleanups: status.categories.pendingSlackInteractionCleanups,
      recoveryRequiredTurnJobs: status.categories.recoveryRequiredTurnJobs,
    };
  }

  async countPendingDeliveriesForWorkspace(workspaceId: string) {
    return rpcVia(this.stub,
      'slackInstallationPendingDeliveryCount',
      (stub) => stub.slackInstallationPendingDeliveryCount(workspaceId),
    );
  }

  async recordSlackInteractionProgress(
    id: string,
    patch: Parameters<TagStateRpc['slackInteractionProgressRecord']>[1],
  ): Promise<void> {
    await rpcVia(this.stub,
      'slackInteractionProgressRecord',
      (stub) => stub.slackInteractionProgressRecord(id, patch),
    );
  }

  async getRunPresentation(runId: string) {
    return orUndefined(await rpcVia(this.stub,'slackPresentationGet', (stub) => stub.slackPresentationGet(runId)));
  }

  async listProposalApprovalTurns(input: Parameters<TagStateRpc['slackProposalApprovalTurns']>[0]) {
    return rpcVia(this.stub,'slackProposalApprovalTurns', (stub) => stub.slackProposalApprovalTurns(input));
  }

  async latestAgentTurnMessageTs(input: Parameters<TagStateRpc['slackLatestAgentTurn']>[0]) {
    return orUndefined(await rpcVia(this.stub, 'slackLatestAgentTurn', (stub) => stub.slackLatestAgentTurn(input)));
  }

  async typedSlackMessage(input: Parameters<TagStateRpc['slackTypedMessage']>[0]) {
    return orUndefined(await rpcVia(this.stub, 'slackTypedMessage', (stub) => stub.slackTypedMessage(input)));
  }

  async getLatestThreadSessionGeneration(
    root: Parameters<TagStateRpc['slackPresentationLatestThreadGeneration']>[0],
  ) {
    return orUndefined(await rpcVia(this.stub,
      'slackPresentationLatestThreadGeneration',
      (stub) => stub.slackPresentationLatestThreadGeneration(root),
    ));
  }

  async transitionRunPresentation(input: SlackPresentationTransitionInput) {
    return rpcVia(this.stub,'slackPresentationTransition', (stub) => stub.slackPresentationTransition(input));
  }

  async reserveSlackAppend(workspaceId: string) {
    return rpcVia(this.stub,
      'slackPresentationReserveAppend',
      (stub) => stub.slackPresentationReserveAppend(workspaceId),
    );
  }

  async slackAppendCooldownUntil(workspaceId: string) {
    return orUndefined(await rpcVia(this.stub,
      'slackPresentationAppendCooldown',
      (stub) => stub.slackPresentationAppendCooldown(workspaceId),
    ));
  }

  async applySlackAppendCooldown(workspaceId: string, retryAfterMs: number) {
    return rpcVia(this.stub,
      'slackPresentationApplyCooldown',
      (stub) => stub.slackPresentationApplyCooldown(workspaceId, retryAfterMs),
    );
  }

  async reserveSlackActivityStatus(workspaceId: string) {
    return rpcVia(this.stub,
      'slackPresentationReserveActivityStatus',
      (stub) => stub.slackPresentationReserveActivityStatus(workspaceId),
    );
  }

  async applySlackActivityStatusCooldown(workspaceId: string, retryAfterMs: number) {
    return rpcVia(this.stub,
      'slackPresentationApplyActivityStatusCooldown',
      (stub) => stub.slackPresentationApplyActivityStatusCooldown(workspaceId, retryAfterMs),
    );
  }

  async reserveSlackRead(workspaceId: string, method: SlackReadMethod) {
    return rpcVia(this.stub,
      'slackReserveRead',
      (stub) => stub.slackReserveRead(workspaceId, method),
    );
  }

  async applySlackReadCooldown(workspaceId: string, method: SlackReadMethod, retryAfterMs: number) {
    return rpcVia(this.stub,
      'slackApplyReadCooldown',
      (stub) => stub.slackApplyReadCooldown(workspaceId, method, retryAfterMs),
    );
  }

  async listRunPresentationsForRepair(limit = 50) {
    return rpcVia(this.stub,'slackPresentationRepairList', (stub) => stub.slackPresentationRepairList(limit));
  }

  async maintainRunPresentations(limit = 100) {
    return rpcVia(this.stub,'slackPresentationMaintain', (stub) => stub.slackPresentationMaintain(limit));
  }

  async summarizeRunPresentations(workspaceId: string) {
    return rpcVia(this.stub,'slackPresentationSummary', (stub) => stub.slackPresentationSummary(workspaceId));
  }
}

/**
 * The state store unreachable from a thread runner even on a fresh stub: the
 * instance was replaced (a code update, a platform restart) and its successor
 * did not answer yet. Nothing about the turn is decided; the runner retries.
 */
export class StateStoreDisconnectedError extends Error {
  readonly retryable = true;

  constructor(cause: unknown) {
    super('The state store was unreachable while it restarted.', { cause });
    this.name = 'StateStoreDisconnectedError';
  }
}

/**
 * Whether `error` (or a cause of it) is a store call lost to a state-store
 * restart. Narrower than `isSandboxDisconnect`: a Slack, gateway, or Sandbox
 * error that is merely `retryable` is not one, and keeps its bounded retries.
 */
export function isStateStoreDisconnect(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth += 1) {
    if (current instanceof StateStoreDisconnectedError) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The state store a SlackThreadRunner talks to. Every call goes to a freshly
 * minted stub: a stub whose Durable Object instance was replaced fails every
 * later call, and the singleton is replaced on each code update. Every
 * operation here but the Slack budget bookings is safe to replay (reads,
 * first-write-wins or convergent writes, version-gated snapshots), so a call
 * that fails on a disconnect is
 * replayed once on a new stub; a second disconnect surfaces as
 * {@link StateStoreDisconnectedError}. Bounded calls per turn, plus one
 * storage-free `servingVersion` call every 5 s while a turn runs (the code
 * update check in thread-runner-loop.ts); each is timed like any call here
 * (the sampled `state_rpc` record, op `servingVersion`).
 */
export class CfTurnJobsForRunner implements RunnerTurnJobsPort {
  constructor(private readonly mintStub: () => TagStateRpc) {}

  private async call<T>(run: (stub: TagStateRpc) => Promise<T>): Promise<T> {
    try {
      return await run(this.mintStub());
    } catch (error) {
      if (!isSandboxDisconnect(error)) throw error;
    }
    try {
      return await run(this.mintStub());
    } catch (error) {
      if (isSandboxDisconnect(error)) throw new StateStoreDisconnectedError(error);
      throw error;
    }
  }

  private slack<T>(run: (store: CfSlackStateStore) => Promise<T>): Promise<T> {
    return this.call((stub) => run(new CfSlackStateStore(stub)));
  }

  /**
   * One attempt, never replayed: a budget booking is a write, and a replay
   * after a lost reply would book a second slot. The lost slot is simply
   * unused (wasted for the workspace); the caller paces from its own copy on
   * the disconnect, which may allow that thread one extra append.
   */
  private async once<T>(run: (store: CfSlackStateStore) => Promise<T>): Promise<T> {
    try {
      return await run(new CfSlackStateStore(this.mintStub()));
    } catch (error) {
      if (isSandboxDisconnect(error)) throw new StateStoreDisconnectedError(error);
      throw error;
    }
  }

  op<K extends ThreadRunnerTurnKind>(input: ThreadRunnerTurnOp<K>): Promise<ThreadRunnerTurnResult<K>> {
    return this.call((stub) => rpc('threadRunnerTurn', stub.threadRunnerTurn(input), input.kind));
  }

  /** A read the turn's batch may answer (turn-read-batch.ts). */
  private async read<K extends ThreadRunnerTurnKind>(input: ThreadRunnerTurnOp<K>): Promise<ThreadRunnerTurnResult<K>> {
    const reads = turnReads();
    if (!reads) return this.op(input);
    return unwrap(await reads.read('threadRunnerTurn', [input], () =>
      this.call((stub) => sentRpc('threadRunnerTurn', stub.threadRunnerTurn(input), input.kind))));
  }

  view(id: string) {
    return this.op({ kind: 'view', id });
  }

  /** The row plus what the turn reads before its first Slack status, in one call. */
  begin(id: string, checkReads = false) {
    return this.op({ kind: 'begin', id, nativeTurns: true, openingFence: true, ...(checkReads ? { checkReads } : {}), webConversationLevel: BUILD_WEB_CONVERSATION_LEVEL });
  }

  /** The Worker version the state store serves; reads no storage. */
  async servingVersion(): Promise<string | undefined> {
    return (await this.op({ kind: 'servingVersion' })) ?? undefined;
  }

  async recordAttempt(id: string, attempts: number) {
    await this.op({ kind: 'recordAttempt', id, attempts });
  }

  /** A retained turn's run when its Agent app's own bot spoke it, so the runner's repair edits with that bot. */
  ownBotRun(id: string) {
    return this.slack((store) => store.ownBotRun(id));
  }

  markRecoveryRequired(id: string, reason: string) {
    return this.slack((store) => store.markTurnRecoveryRequired(id, reason));
  }

  prepareFlueDispatch(
    ...args: Parameters<CfSlackStateStore['prepareFlueDispatch']>
  ) {
    return this.slack((store) => store.prepareFlueDispatch(...args));
  }

  reconcileFlueExistingInstance(id: string, uid: string) {
    return this.slack((store) => store.reconcileFlueExistingInstance(id, uid));
  }

  recordFlueReceipt(...args: Parameters<CfSlackStateStore['recordFlueReceipt']>) {
    return this.slack((store) => store.recordFlueReceipt(...args));
  }

  recordFlueSettlement(...args: Parameters<CfSlackStateStore['recordFlueSettlement']>) {
    return this.slack((store) => store.recordFlueSettlement(...args));
  }

  async recordPullRequest(id: string, pullRequest: TurnPullRequestProgress) {
    return orUndefined(await this.op({ kind: 'recordPullRequest', id, pullRequest }));
  }

  freezeRuntimePlan(id: string, candidate: RuntimePlanV2) {
    return this.op({ kind: 'freezeRuntimePlan', id, candidate });
  }

  async getBoundRuntimePlan(
    continuityKey: string,
    beforeMessageTs: string,
    actorMembershipId: string,
    agentId: string,
  ) {
    return orUndefined(await this.read({
      kind: 'getBoundRuntimePlan',
      continuityKey,
      beforeMessageTs,
      actorMembershipId,
      agentId,
    }));
  }

  async getThreadContinuation(continuityKey: string, instanceId: string, beforeMessageTs: string) {
    return orUndefined(await this.op({
      kind: 'getThreadContinuation',
      continuityKey,
      instanceId,
      beforeMessageTs,
    }));
  }

  fold(request: TurnFoldRequest) {
    return this.op({ kind: 'fold', request });
  }

  async recordUsagePersistence(id: string, event: UsagePersistenceEvent) {
    return orUndefined(await this.op({ kind: 'recordUsagePersistence', id, event }));
  }

  async recordInteractionIntent(id: string, intent: SlackInteractionIntent) {
    return orUndefined(await this.op({ kind: 'recordInteractionIntent', id, intent }));
  }

  async recordSlackInteractionProgress(
    id: string,
    patch: Parameters<TagStateRpc['slackInteractionProgressRecord']>[1],
  ) {
    await this.slack((store) => store.recordSlackInteractionProgress(id, patch));
    return undefined;
  }

  async markDelivered(id: string) {
    return (await this.op({ kind: 'markDelivered', id })) ?? [];
  }

  async markError(id: string) {
    await this.op({ kind: 'markError', id });
  }

  /** The stopped ending's drop or release of the held rows; the first ending stands. */
  finishStop(headId: string, outcome: 'dropped' | 'released') {
    return this.slack((store) => store.finishTurnStop(headId, outcome));
  }

  async markCodingActiveWork(key: string, generation: string) {
    await this.op({ kind: 'markCodingActiveWork', key, generation });
  }

  isCodingActiveWork(key: string, generation: string) {
    return this.op({ kind: 'isCodingActiveWork', key, generation });
  }

  setActiveWork(key: string, generation: string, active: boolean) {
    return this.slack((store) => store.setActiveWork(key, generation, active));
  }

  release(key: string) {
    return this.slack((store) => store.release(key));
  }

  /** One attempt, never replayed: a wake lost to a disconnect costs nothing a second wake would recover. */
  noteFrontDeskHandoff(note: SlackFrontDeskHandoffNote) {
    return this.once((store) => store.noteFrontDeskHandoff(note));
  }

  matchFlueObservation(instanceId: string, submissionId?: string) {
    return this.slack((store) => store.matchFlueObservation(instanceId, submissionId ));
  }

  getLatestThreadSessionGeneration(
    root: Parameters<CfSlackStateStore['getLatestThreadSessionGeneration']>[0],
  ) {
    return this.slack((store) => store.getLatestThreadSessionGeneration(root));
  }

  putSlackPublicContext(input: SlackPublicContextEntryInput) {
    return this.call((stub) => new CfConfigStore(stub).putSlackPublicContext(input));
  }

  putPresentation(presentation: SlackRunPresentation) {
    return this.op({ kind: 'putPresentation', presentation });
  }

  // The workspace's Slack budgets: shared by every thread runner, so booked
  // here rather than in the runner's own SQLite (runnerPresentationState).

  reserveSlackAppend(workspaceId: string) {
    return this.once((store) => store.reserveSlackAppend(workspaceId));
  }

  /** A read: replay-safe. */
  slackAppendCooldownUntil(workspaceId: string) {
    return this.slack((store) => store.slackAppendCooldownUntil(workspaceId));
  }

  /** Convergent (the later of the running and the new cooldown end): replay-safe. */
  applySlackAppendCooldown(workspaceId: string, retryAfterMs: number) {
    return this.slack((store) => store.applySlackAppendCooldown(workspaceId, retryAfterMs));
  }

  reserveSlackActivityStatus(workspaceId: string) {
    return this.once((store) => store.reserveSlackActivityStatus(workspaceId));
  }

  /** Convergent, like the append cooldown: replay-safe. */
  applySlackActivityStatusCooldown(workspaceId: string, retryAfterMs: number) {
    return this.slack((store) => store.applySlackActivityStatusCooldown(workspaceId, retryAfterMs));
  }
}

export class CfSettingsStore
implements SettingsStore, EncryptedCredentialListingStore, EncryptedCredentialCensusStore, ModelCredentialStore,
  CredentialSettingsPatchStore {
  constructor(private readonly stub: TagStateStubSource) {}

  async getSetting(key: string): Promise<string | undefined> {
    return orUndefined(await readVia(this.stub, 'settingGet', [key], (stub) => stub.settingGet(key)));
  }

  async getSettings(keys: readonly string[]): Promise<(string | undefined)[]> {
    return (await readVia(this.stub, 'settingGetMany', [keys], (stub) => stub.settingGetMany(keys))).map(orUndefined);
  }

  async setSetting(key: string, value: string): Promise<void> {
    await rpcVia(this.stub,'settingSet', (stub) => stub.settingSet(key, value));
  }

  async deleteSetting(key: string): Promise<void> {
    await rpcVia(this.stub,'settingDelete', (stub) => stub.settingDelete(key));
  }

  async applySettingsPatch(patch: SettingsPatch): Promise<boolean> {
    return rpcVia(this.stub,'settingApplyPatch', (stub) => stub.settingApplyPatch(patch));
  }

  async mergeSettingStringSet(key: string, values: readonly string[]): Promise<string[]> {
    return rpcVia(this.stub,'settingMergeStringSet', (stub) => stub.settingMergeStringSet(key, values));
  }

  async getEncryptedCredentialRevision(key: string) {
    return orUndefined(await rpcVia(this.stub,'encryptedCredentialGet', (stub) => stub.encryptedCredentialGet(key)));
  }

  async replaceEncryptedCredentialRevision(input: ReplaceEncryptedCredentialRevisionInput) {
    return orUndefined(await rpcVia(this.stub,
      'encryptedCredentialReplace',
      (stub) => stub.encryptedCredentialReplace(input),
    ));
  }

  async censusEncryptedCredentialRevisions() {
    return rpcVia(this.stub, 'encryptedCredentialCensus', (stub) => stub.encryptedCredentialCensus());
  }

  async listEncryptedCredentialRevisions(prefix: string) {
    return rpcVia(this.stub, 'encryptedCredentialList', (stub) => stub.encryptedCredentialList(prefix));
  }

  async deleteEncryptedCredentialRevision(key: string, expectedRevision: string) {
    return rpcVia(this.stub,
      'encryptedCredentialDelete',
      (stub) => stub.encryptedCredentialDelete(key, expectedRevision),
    );
  }

  /** A store on code from before encryptedCredentialPatch gets the patch as its own compare-and-set calls. */
  async applyCredentialSettingsPatch(patch: CredentialSettingsPatch) {
    return rpcVia(this.stub, 'encryptedCredentialPatch', (stub) => withStoreFallback(
      'encryptedCredentialPatch',
      () => stub.encryptedCredentialPatch(patch),
      async (reason) => {
        // Only a store without the method ran nothing. One that dropped the
        // call may have committed it, so it fails as any other write does.
        if (reason !== 'method_missing') throw new StateStoreDisconnectedError(reason);
        return { ok: true, value: await this.applyCredentialSettingsPatchInSteps(patch) };
      },
    ));
  }

  /**
   * For the minutes a deploy holds a store on older code. Fences are checked
   * first and each encrypted write or delete is fenced on its revision. A put
   * lands before the settings patch retires the plaintext row, so a failure
   * between them leaves the new value, which wins on read. The settings rows
   * and encrypted rows are no longer written as one: a fence lost after the
   * first step can answer `false` over a partial write.
   */
  private async applyCredentialSettingsPatchInSteps(patch: CredentialSettingsPatch): Promise<boolean> {
    const expected = new Map((patch.expectedCredentials ?? []).map(({ key, revision }) => [key, revision]));
    for (const [key, revision] of expected) {
      if (((await this.getEncryptedCredentialRevision(key))?.revision ?? null) !== revision) return false;
    }
    const settingsFences = [...(patch.expected ? [patch.expected] : []), ...(patch.expectedAll ?? [])];
    const current = await this.getSettings(settingsFences.map(({ key }) => key));
    if (settingsFences.some((fence, index) => (current[index] ?? null) !== fence.value)) return false;
    for (const put of patch.putCredentials ?? []) {
      if (!await this.putCredentialInSteps(put, expected)) return false;
    }
    const settings: SettingsPatch = {
      ...(patch.expected ? { expected: patch.expected } : {}),
      ...(patch.expectedAll?.length ? { expectedAll: patch.expectedAll } : {}),
      ...(patch.set?.length ? { set: patch.set } : {}),
      ...(patch.delete?.length ? { delete: patch.delete } : {}),
    };
    if (Object.keys(settings).length > 0 && !await this.applySettingsPatch(settings)) return false;
    for (const key of patch.deleteCredentials ?? []) {
      if (!await this.deleteCredentialInSteps(key, expected)) return false;
    }
    return true;
  }

  /** Fenced: on the revision the patch expects. Unfenced: on the current one, again after a lost race. */
  private async putCredentialInSteps(
    put: EncryptedCredentialWrite,
    expected: ReadonlyMap<string, string | null>,
  ): Promise<boolean> {
    const fenced = expected.has(put.key);
    for (let attempt = 0; attempt < (fenced ? 1 : 3); attempt += 1) {
      const expectedRevision = fenced
        ? expected.get(put.key) ?? null
        : (await this.getEncryptedCredentialRevision(put.key))?.revision ?? null;
      if (await this.replaceEncryptedCredentialRevision({ ...put, expectedRevision })) return true;
    }
    return false;
  }

  private async deleteCredentialInSteps(key: string, expected: ReadonlyMap<string, string | null>): Promise<boolean> {
    if (expected.has(key)) {
      const revision = expected.get(key) ?? null;
      return revision === null || await this.deleteEncryptedCredentialRevision(key, revision);
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const row = await this.getEncryptedCredentialRevision(key);
      if (!row || await this.deleteEncryptedCredentialRevision(key, row.revision)) return true;
    }
    return false;
  }

  async readModelCredential(providerId: string) {
    return orUndefined(await readVia(this.stub, 'modelCredentialRead', [providerId], (stub) => stub.modelCredentialRead(providerId)));
  }

  async publishModelCredential(input: PublishModelCredentialInput) {
    return rpcVia(this.stub, 'modelCredentialPublish', (stub) => stub.modelCredentialPublish(input));
  }

  async rewrapModelCredential(input: RewrapModelCredentialInput) {
    return rpcVia(this.stub, 'modelCredentialRewrap', (stub) => stub.modelCredentialRewrap(input));
  }
}

export class CfMemoryStateStore implements MemoryStateStore {
  constructor(private readonly stub: TagStateStubSource) {}

  async getAgentMemory(agentId: string): Promise<AgentMemory> {
    const request: MemoryRpcRequest = { kind: 'get_agent_memory', agentId };
    const response = await readVia(this.stub, 'memoryExecute', [request], (stub) => stub.memoryExecute(request), request.kind);
    return response.memory;
  }

  async putAgentMemory(input: PutAgentMemoryInput): Promise<AgentMemory> {
    const response = await this.execute({ kind: 'put_agent_memory', input });
    return response.memory;
  }

  private async execute(request: MemoryRpcRequest): Promise<MemoryRpcResponse> {
    return rpcVia(this.stub,'memoryExecute', (stub) => stub.memoryExecute(request), request.kind);
  }
}

/** Its recovery methods are defined on its prototype, each sent as the snake_case request kind of its name. */
export interface CfRoutineStore extends RoutineRecoveryStore {}
type RecoveryRead = (response: Record<string, unknown>) => unknown;
const outcome: RecoveryRead = (r) => r.outcome;
const run: RecoveryRead = (r) => r.run;
/** Each recovery method's argument field, response kind, reading, and the previous build's answer. */
const ROUTINE_RECOVERY_METHODS: Record<keyof RoutineRecoveryStore, [string, RoutineRecoveryRpcResponse['kind'], RecoveryRead, RoutineRecoveryRpcResponse?]> = {
  claimRunningObservation: ['input', 'observation', outcome, { kind: 'observation', outcome: 'claimed' }],
  renewRunningObservation: ['input', 'observation', outcome, { kind: 'observation', outcome: 'claimed' }],
  releaseRunningObservation: ['input', 'released', () => undefined, { kind: 'released' }],
  claimNoticeDelivery: ['input', 'notice_claim', outcome, { kind: 'notice_claim', outcome: 'superseded' }],
  recordNoticeDelivery: ['input', 'run', run],
  resetUnpostedDelivery: ['input', 'run', run],
  recordRecoveryEvent: ['input', 'recovery_event', ({ event, incident }) => incident ? { event, incident } : { event }],
  recordOperatorIncident: ['input', 'operator_incident', (r) => r.incident ?? Promise.reject(unexpectedRoutineResponse())],
  listUnreportedOperatorIncidents: ['limit', 'operator_incidents', (r) => r.incidents, { kind: 'operator_incidents', incidents: [] }],
  markOperatorIncidentReported: ['input', 'operator_incident', (r) => orUndefined(r.incident)],
  listRecoveryEvents: ['input', 'recovery_events', (r) => r.events, { kind: 'recovery_events', events: [] }],
  settleExpiredRuns: ['at', 'settled', (r) => r.count, { kind: 'settled', count: 0 }],
};

export class CfRoutineStore implements RoutineStore {
  constructor(private readonly stub: TagStateStubSource) {}

  async reserveScheduleAction(
    input: ReserveRoutineScheduleActionInput,
  ): Promise<RoutineScheduleAction> {
    const response = await this.execute({ kind: 'reserve_schedule_action', input });
    if (response.kind !== 'schedule_action' || !response.action) throw unexpectedRoutineResponse();
    return response.action;
  }
  async getScheduleAction(actionId: string): Promise<RoutineScheduleAction | undefined> {
    const response = await this.execute({ kind: 'get_schedule_action', actionId });
    if (response.kind !== 'schedule_action') throw unexpectedRoutineResponse();
    return orUndefined(response.action);
  }
  async claimScheduleAction(
    input: ClaimRoutineScheduleActionInput,
  ): Promise<ClaimRoutineScheduleActionResult> {
    const response = await this.execute({ kind: 'claim_schedule_action', input });
    if (response.kind !== 'schedule_action_claim') throw unexpectedRoutineResponse();
    return response.claim;
  }
  async claimDueScheduleActions(input: {
    owner: string;
    at: number;
    leaseUntil: number;
    limit: number;
  }): Promise<RoutineScheduleAction[]> {
    const response = await this.execute({ kind: 'claim_due_schedule_actions', input });
    if (response.kind !== 'schedule_actions') throw unexpectedRoutineResponse();
    return response.actions;
  }

  async nextScheduleActionDueAt(): Promise<number | undefined> {
    const response = await this.execute({ kind: 'next_schedule_action_due_at' });
    if (response.kind !== 'schedule_action_due_at') throw unexpectedRoutineResponse();
    return response.dueAt ?? undefined;
  }

  async listScheduleActionsNeedingReceipts(limit: number): Promise<RoutineScheduleAction[]> {
    const response = await this.execute({ kind: 'list_schedule_actions_needing_receipts', limit });
    if (response.kind !== 'schedule_actions') throw unexpectedRoutineResponse();
    return response.actions;
  }

  async markScheduleActionReceiptQueued(
    input: MarkRoutineScheduleActionReceiptQueuedInput,
  ): Promise<RoutineScheduleAction> {
    const response = await this.execute({ kind: 'mark_schedule_action_receipt_queued', input });
    if (response.kind !== 'schedule_action' || !response.action) throw unexpectedRoutineResponse();
    return response.action;
  }
  async deferScheduleAction(
    input: DeferRoutineScheduleActionInput,
  ): Promise<RoutineScheduleAction> {
    const response = await this.execute({ kind: 'defer_schedule_action', input });
    if (response.kind !== 'schedule_action' || !response.action) throw unexpectedRoutineResponse();
    return response.action;
  }
  async settleScheduleAction(
    input: SettleRoutineScheduleActionInput,
  ): Promise<RoutineScheduleAction> {
    const response = await this.execute({ kind: 'settle_schedule_action', input });
    if (response.kind !== 'schedule_action' || !response.action) throw unexpectedRoutineResponse();
    return response.action;
  }

  async putConfirmation(input: PutRoutineConfirmationInput): Promise<RoutineConfirmation> {
    const response = await this.execute({ kind: 'put_confirmation', input });
    if (response.kind !== 'confirmation' || !response.confirmation) throw unexpectedRoutineResponse();
    return response.confirmation;
  }
  async getConfirmation(tokenHash: string): Promise<RoutineConfirmation | undefined> {
    const response = await this.execute({ kind: 'get_confirmation', tokenHash });
    if (response.kind !== 'confirmation') throw unexpectedRoutineResponse();
    return orUndefined(response.confirmation);
  }
  async cancelConfirmation(input: CancelRoutineConfirmationInput): Promise<boolean> {
    const response = await this.execute({ kind: 'cancel_confirmation', input });
    if (response.kind !== 'boolean') throw unexpectedRoutineResponse();
    return response.value;
  }
  async confirm(input: ConfirmRoutineInput): Promise<RoutineDefinition> {
    return this.requiredRoutine(await this.execute({ kind: 'confirm', input }));
  }
  async save(input: SaveRoutineInput): Promise<RoutineDefinition> {
    return this.requiredRoutine(await this.execute({ kind: 'save', input }));
  }
  async activateDirectRoutine(input: ActivateDirectRoutineInput): Promise<RoutineDefinition> {
    return this.requiredRoutine(await this.execute({ kind: 'activate_direct_routine', input }));
  }
  async purgeConfirmations(): Promise<number> {
    const response = await this.execute({ kind: 'purge_confirmations' });
    if (response.kind !== 'purged') throw unexpectedRoutineResponse();
    return response.count;
  }
  async cleanupRetention(): Promise<RoutineMaintenanceResult> {
    const response = await this.execute({ kind: 'cleanup_retention' });
    if (response.kind !== 'maintenance') throw unexpectedRoutineResponse();
    return response.result;
  }
  async getRoutine(routineId: string): Promise<RoutineDefinition | undefined> {
    const response = await this.execute({ kind: 'get_routine', routineId });
    if (response.kind !== 'routine') throw unexpectedRoutineResponse();
    return response.routine ? withRoutineDestination(response.routine) : undefined;
  }
  async getRoutineOrTrigger(routineId: string): Promise<RoutineDefinition | undefined> {
    const response = await this.execute({ kind: 'get_routine', routineId, triggers: true });
    if (response.kind !== 'routine') throw unexpectedRoutineResponse();
    return response.routine ? withRoutineDestination(response.routine) : undefined;
  }
  async getRoutineByWorkId(workId: string): Promise<RoutineDefinition | undefined> {
    const response = await this.execute({ kind: 'get_routine_by_work', workId });
    if (response.kind !== 'routine') throw unexpectedRoutineResponse();
    return response.routine ? withRoutineDestination(response.routine) : undefined;
  }
  async listRoutines(workspaceId?: string, channelId?: string): Promise<RoutineDefinition[]> {
    const response = await this.execute({
      kind: 'list_routines',
      ...(workspaceId ? { workspaceId } : {}),
      ...(channelId ? { channelId } : {}),
    });
    if (response.kind !== 'routines') throw unexpectedRoutineResponse();
    return response.routines.map(withRoutineDestination);
  }
  async listAdminRoutinePage(input: RoutineAdminPageInput): Promise<RoutineAdminPage> {
    const response = await this.execute({ kind: 'list_admin_routine_page', input });
    if (response.kind !== 'admin_routine_page') throw unexpectedRoutineResponse();
    return {
      ...response.page,
      routines: response.page.routines.map(withRoutineDestination),
    };
  }
  async listRevisions(routineId: string): Promise<RoutineRevision[]> {
    const response = await this.execute({ kind: 'list_revisions', routineId });
    if (response.kind !== 'revisions') throw unexpectedRoutineResponse();
    return response.revisions;
  }
  async control(input: ControlRoutineInput, editor?: 'system'): Promise<RoutineDefinition> {
    return this.requiredRoutine(await this.execute({ kind: 'control', input, ...(editor ? { editor } : {}) }));
  }
  async createOccurrence(input: CreateRoutineOccurrenceInput): Promise<RoutineRun> {
    if (input.requesterMembershipId === undefined) return this.requiredRun(await this.execute({ kind: 'create_occurrence', input }));
    const result = await this.execute({ kind: 'engine_run_now', v: 2, input });
    if (result?.kind !== 'engine_run_now' || result.v !== 2 || !result.run) {
      const { SCHEDULE_AGENT_NOT_AVAILABLE } = await import('./store.ts');
      throw new RoutineStateError('routine_action_unavailable', SCHEDULE_AGENT_NOT_AVAILABLE);
    }
    return result.run;
  }
  async getRun(occurrenceId: string): Promise<RoutineRun | undefined> {
    const response = await this.execute({ kind: 'get_run', occurrenceId });
    if (response.kind !== 'run') throw unexpectedRoutineResponse();
    return orUndefined(response.run);
  }
  async listRuns(filter: RoutineRunFilter = {}): Promise<RoutineRun[]> {
    const response = await this.execute({ kind: 'list_runs', filter });
    if (response.kind !== 'runs') throw unexpectedRoutineResponse();
    return response.runs;
  }
  async countAdmittingOrRunningOccurrences(): Promise<number> {
    const response = await this.execute({ kind: 'count_admitting_or_running_occurrences' });
    if (response.kind !== 'count') throw unexpectedRoutineResponse();
    return response.count;
  }
  async markDueNow(routineId: string, now: number): Promise<RoutineDefinition | undefined> {
    const response = await this.execute({ kind: 'mark_due_now', routineId, now });
    if (response.kind !== 'routine') throw unexpectedRoutineResponse();
    return response.routine ?? undefined;
  }
  async claimDueSchedules(input: ClaimDueRoutinesInput): Promise<RoutineDueClaimBatch> {
    const response = await this.execute({ kind: 'claim_due_schedules', input });
    if (response.kind !== 'due_claims') throw unexpectedRoutineResponse();
    return response.batch;
  }
  async startAdmissionAttempt(input: StartRoutineAdmissionInput): Promise<RoutineAdmissionAttempt> {
    const response = await this.execute({ kind: 'start_admission', input });
    if (response.kind !== 'admission') throw unexpectedRoutineResponse();
    return response.admission;
  }
  async recordAdmissionReceipt(
    occurrenceId: string,
    attempt: number,
    flueRunId: string,
    receiptAt: number,
  ): Promise<RoutineAdmissionAttempt> {
    const response = await this.execute({
      kind: 'record_admission_receipt', occurrenceId, attempt, flueRunId, receiptAt,
    });
    if (response.kind !== 'admission') throw unexpectedRoutineResponse();
    return response.admission;
  }
  async resolveAdmission(input: ResolveRoutineAdmissionInput): Promise<RoutineRun> {
    return this.requiredRun(await this.execute({ kind: 'resolve_admission', input }));
  }
  async beginOccurrence(input: BeginRoutineOccurrenceInput): Promise<'started' | 'superseded'> {
    const response = await this.execute({ kind: 'begin_occurrence', input });
    if (response.kind !== 'begin') throw unexpectedRoutineResponse();
    return response.outcome;
  }
  async prepareAgentDispatch(
    input: PrepareRoutineAgentDispatchInput,
  ): Promise<'started' | 'superseded'> {
    const response = await this.execute({ kind: 'prepare_agent_dispatch', input });
    if (response.kind !== 'begin') throw unexpectedRoutineResponse();
    return response.outcome;
  }
  async findRunningAgentDispatch(
    instanceId: string,
  ): Promise<RoutineAgentDispatchEnvelope | undefined> {
    const response = await this.execute({ kind: 'find_running_agent_dispatch', instanceId });
    if (response.kind !== 'agent_dispatch') throw unexpectedRoutineResponse();
    return orUndefined(response.envelope);
  }
  async recordAgentReceipt(
    input: RecordRoutineAgentReceiptInput,
  ): Promise<RoutineAdmissionAttempt> {
    const response = await this.execute({ kind: 'record_agent_receipt', input });
    if (response.kind !== 'admission') throw unexpectedRoutineResponse();
    return response.admission;
  }
  async recordAgentSettlement(input: RecordRoutineAgentSettlementInput): Promise<RoutineRun> {
    return this.requiredRun(await this.execute({ kind: 'record_agent_settlement', input }));
  }
  async transitionRun(input: TransitionRoutineRunInput): Promise<RoutineRun> {
    return this.requiredRun(await this.execute({ kind: 'transition_run', input }));
  }
  async claimDelivery(input: ClaimRoutineDeliveryInput): Promise<RoutineDeliveryClaim> {
    // Its own kind, so a store still on a build without report dates answers
    // nothing and claims nothing, rather than claiming without the same-day check.
    const response = await this.execute({ kind: 'claim_report_date_delivery', input });
    if (response?.kind !== 'delivery_claim') throw unexpectedRoutineResponse();
    return response.outcome;
  }
  async recordDelivery(input: RecordRoutineDeliveryInput): Promise<RoutineRun> {
    return this.requiredRun(await this.execute({ kind: 'record_delivery', input }));
  }
  async listReportDateDeliveries(input: ListRoutineReportDateDeliveriesInput): Promise<RoutineReportDateDelivery[]> {
    const response = await this.dayPost({ kind: 'list_report_date_deliveries', input });
    if (response?.kind !== 'report_date_deliveries') throw unexpectedRoutineResponse();
    return response.deliveries;
  }
  async reconcileDelivery(input: ReconcileRoutineDeliveryInput): Promise<RoutineRun> {
    return this.requiredRun(await this.dayPost({ kind: 'reconcile_delivery', input }));
  }
  async releaseDelivery(input: ReleaseRoutineDeliveryInput): Promise<RoutineRun> {
    return this.requiredRun(await this.dayPost({ kind: 'release_delivery', input }));
  }
  // No fallback: a store on older code rejects it, and the post it records reads back as unknown.
  async recordDeliveryPost(input: RecordRoutineDeliveryPostInput): Promise<RoutineRun> {
    return this.requiredRun(await this.dayPost({ kind: 'record_delivery_post', input }));
  }
  async getRecoveryDelivery(
    occurrenceId: string,
  ): Promise<RoutineRecoveryDelivery | undefined> {
    const response = await this.execute({ kind: 'get_recovery_delivery', occurrenceId });
    if (response.kind !== 'recovery_delivery') throw unexpectedRoutineResponse();
    return orUndefined(response.delivery);
  }
  async listPendingRecoveryDeliveries(limit = 25): Promise<RoutineRecoveryDelivery[]> {
    const response = await this.execute({ kind: 'list_pending_recovery_deliveries', limit });
    if (response.kind !== 'recovery_deliveries') throw unexpectedRoutineResponse();
    return response.deliveries;
  }
  async claimRecoveryDelivery(
    input: ClaimRoutineRecoveryDeliveryInput,
  ): Promise<'claimed' | 'superseded'> {
    const response = await this.execute({ kind: 'claim_recovery_delivery', input });
    if (response.kind !== 'recovery_delivery_claim') throw unexpectedRoutineResponse();
    return response.outcome;
  }
  async deferRecoveryDelivery(
    input: DeferRoutineRecoveryDeliveryInput,
  ): Promise<RoutineRecoveryDelivery> {
    const response = await this.execute({ kind: 'defer_recovery_delivery', input });
    if (response.kind !== 'recovery_delivery' || !response.delivery) {
      throw unexpectedRoutineResponse();
    }
    return response.delivery;
  }
  async recordRecoveryDelivery(
    input: RecordRoutineRecoveryDeliveryInput,
  ): Promise<RoutineRecoveryDelivery> {
    const response = await this.execute({ kind: 'record_recovery_delivery', input });
    if (response.kind !== 'recovery_delivery' || !response.delivery) {
      throw unexpectedRoutineResponse();
    }
    return response.delivery;
  }
  async listAdmissions(occurrenceId: string): Promise<RoutineAdmissionAttempt[]> {
    const response = await this.execute({ kind: 'list_admissions', occurrenceId });
    if (response.kind !== 'admissions') throw unexpectedRoutineResponse();
    return response.admissions;
  }
  async listAuditEvents(filter: AuditEventFilter = {}): Promise<AuditEvent[]> {
    const response = await this.execute({ kind: 'list_audit_events', filter });
    if (response.kind !== 'audit_events') throw unexpectedRoutineResponse();
    return response.events;
  }

  static {
    for (const [name, [field, response, read, fallback]] of Object.entries(ROUTINE_RECOVERY_METHODS)) {
      const kind = name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
      Object.defineProperty(CfRoutineStore.prototype, name, {
        async value(this: CfRoutineStore, value: unknown) {
          return read(await this.recovery({ kind, [field]: value } as RoutineRecoveryRpcRequest, response, fallback));
        },
      });
    }
  }

  private async execute(request: RoutineRpcRequest): Promise<RoutineRpcResponse> {
    return rpcVia(this.stub,'routinesExecute', (stub) => stub.routinesExecute(request, 1), request.kind);
  }
  /** `fallback` answers only for a store whose code lacks routinesRecovery; otherwise a failed call throws. */
  private async recovery(
    request: RoutineRecoveryRpcRequest,
    kind: RoutineRecoveryRpcResponse['kind'],
    fallback?: RoutineRecoveryRpcResponse,
  ): Promise<RoutineRecoveryRpcResponse> {
    const response = await rpcVia(this.stub, 'routinesRecovery', (stub) => {
      let failure: unknown;
      return withStoreFallback<StateRpcResult<RoutineRecoveryRpcResponse>>(
        'routinesRecovery',
        async () => {
          try {
            return await stub.routinesRecovery(request, 1);
          } catch (error) {
            failure = error;
            throw error;
          }
        },
        async (reason) => {
          // Keep a dropped call's own error, so it replays or reads as a disconnect.
          if (reason !== 'method_missing') throw failure;
          if (!fallback) throw new Error(`The routine store could not answer ${request.kind}.`);
          return { ok: true, value: fallback };
        },
      );
    }, request.kind);
    if (response?.kind !== kind) throw unexpectedRoutineResponse();
    return response;
  }
  private async dayPost(request: RoutineDayPostRpcRequest): Promise<RoutineDayPostRpcResponse> {
    return rpcVia(this.stub, 'routinesDayPost', (stub) => stub.routinesDayPost(request, 1), request.kind);
  }

  // The event inbox. During a deploy an older store has none, so a claim finds nothing.
  private async events<K extends RoutineEventRpcResponse['kind']>(
    request: RoutineEventRpcRequest, kind: K, older?: Extract<RoutineEventRpcResponse, { kind: K }>,
  ): Promise<Extract<RoutineEventRpcResponse, { kind: K }>> {
    const response = await rpcVia(this.stub, 'routinesEvents', (stub) => withStoreFallback<StateRpcResult<RoutineEventRpcResponse>>(
      'routinesEvents', () => stub.routinesEvents(request),
      async (reason, error) => {
        if (reason === 'method_missing' && older) return { ok: true, value: older };
        throw error;
      }), request.kind);
    if (response?.kind !== kind) throw unexpectedRoutineResponse();
    return response as Extract<RoutineEventRpcResponse, { kind: K }>;
  }
  async saveEventTrigger(input: SaveRoutineInput, source: RoutineEventSourceInput): Promise<RoutineDefinition> {
    return (await this.events({ kind: 'save_event_trigger', input, source }, 'saved_event_trigger')).routine;
  }
  async getEventSource(routineId: string): Promise<KeptEventSource | undefined> {
    return (await this.events({ kind: 'get_event_source', routineId }, 'event_source')).source ?? undefined;
  }
  async saveEventSecret(input: SaveEventSecretInput): Promise<boolean> {
    return (await this.events({ kind: 'save_event_secret', input }, 'saved_event_secret')).saved;
  }
  async noteEventSourceHeard(routineId: string, secretRevision: string): Promise<void> {
    await this.events({ kind: 'note_event_source_heard', routineId, secretRevision }, 'noted_event_source_heard');
  }
  async enqueueEvent(input: EnqueueRoutineEventInput): Promise<EnqueueEventOutcome> {
    return (await this.events({ kind: 'enqueue_event', input }, 'enqueued')).outcome;
  }
  async claimDueEvents(now: number): Promise<EventClaim> {
    return (await this.events({ kind: 'claim_due_events', now }, 'claimed_events',
      { kind: 'claimed_events', claim: { started: [], active: 0 } })).claim;
  }
  async occurrenceEvents(occurrenceId: string): Promise<RoutineEventContent[]> {
    return (await this.events({ kind: 'get_occurrence_events', occurrenceId }, 'occurrence_events')).events;
  }

  // A recipe's start. No fallback: a store on older code rejects routinesRecipe, and no routine is saved active.
  private async recipe<K extends RecipeRoutineRpcResponse['kind']>(
    request: RecipeRoutineRpcRequest,
    kind: K,
  ): Promise<Extract<RecipeRoutineRpcResponse, { kind: K }>> {
    const response = await rpcVia(this.stub, 'routinesRecipe', (stub) => stub.routinesRecipe(request), request.kind);
    if (response?.kind !== kind) throw unexpectedRoutineResponse();
    return response as Extract<RecipeRoutineRpcResponse, { kind: K }>;
  }
  async saveRecipeRoutineInactive(input: SaveRecipeRoutineInactiveInput): Promise<RecipeRoutineSave> {
    return (await this.recipe({ kind: 'save_inactive', input }, 'saved')).result;
  }
  async activateRecipeRoutine(input: RecipeRoutineStep): Promise<RecipeRoutineActivation> {
    return (await this.recipe({ kind: 'activate', input }, 'activated')).result;
  }
  async releaseRecipeRoutines(input: ReleaseRecipeRoutinesInput): Promise<RecipeRoutineRelease> {
    return (await this.recipe({ kind: 'release', input }, 'released')).result;
  }
  private requiredRoutine(response: RoutineRpcResponse): RoutineDefinition {
    if (response.kind !== 'routine' || !response.routine) throw unexpectedRoutineResponse();
    return withRoutineDestination(response.routine);
  }
  private requiredRun(response: RoutineRpcResponse | RoutineDayPostRpcResponse): RoutineRun {
    if (response.kind !== 'run' || !response.run) throw unexpectedRoutineResponse();
    return response.run;
  }
}

export class CfUsageStore implements UsageStore {
  constructor(private readonly stub: TagStateStubSource) {}

  async admitOperation(input: AdmitUsageOperationInput): Promise<UsageOperation> {
    const response = await this.execute({ kind: 'admit_operation', input });
    if (response.kind !== 'operation') throw unexpectedUsageResponse();
    return response.operation;
  }

  async recordTerminal(input: RecordUsageTerminalInput): Promise<UsageOperationDetail> {
    const response = await this.execute({ kind: 'record_terminal', input });
    if (response.kind !== 'detail' || !response.detail) throw unexpectedUsageResponse();
    return response.detail;
  }

  async recordConnectorUsage(input: RecordConnectorUsageInput): Promise<ConnectorUsageRecord> {
    const response = await this.execute({ kind: 'record_connector_usage', input });
    if (response.kind !== 'connector_usage') throw unexpectedUsageResponse();
    return response.usage;
  }

  async recordModelRequest(record: ModelRequestRecord): Promise<StoredModelRequestRecord> {
    const response = await this.execute({ kind: 'record_model_request', record });
    if (response.kind !== 'model_request' || !response.record) throw unexpectedUsageResponse();
    return response.record;
  }

  async getModelRequest(requestId: string): Promise<StoredModelRequestRecord | undefined> {
    const response = await this.execute({ kind: 'get_model_request', requestId });
    if (response.kind !== 'model_request') throw unexpectedUsageResponse();
    return orUndefined(response.record);
  }

  async reserveConnectorQuota(
    input: ReserveConnectorQuotaInput,
  ): Promise<ConnectorQuotaReservation> {
    const response = await this.execute({ kind: 'reserve_connector_quota', input });
    if (response.kind !== 'connector_quota') throw unexpectedUsageResponse();
    return response.reservation;
  }

  async releaseConnectorQuota(input: ReleaseConnectorQuotaInput): Promise<boolean> {
    const response = await this.execute({ kind: 'release_connector_quota', input });
    if (response.kind !== 'connector_quota_released') throw unexpectedUsageResponse();
    return response.released;
  }

  async summarizeConnectorUsage(
    query: ConnectorUsageSummaryQuery,
  ): Promise<ConnectorUsageSummary> {
    const response = await this.execute({ kind: 'summarize_connector_usage', query });
    if (response.kind !== 'connector_usage_summary') throw unexpectedUsageResponse();
    return response.summary;
  }

  async getOperation(operationId: string): Promise<UsageOperationDetail | undefined> {
    const response = await this.execute({ kind: 'get_operation', operationId });
    if (response.kind !== 'detail') throw unexpectedUsageResponse();
    return orUndefined(response.detail);
  }

  async getOperationByRunId(runId: string): Promise<UsageOperationDetail | undefined> {
    const response = await this.execute({ kind: 'get_operation_by_run', runId });
    if (response.kind !== 'detail') throw unexpectedUsageResponse();
    return orUndefined(response.detail);
  }

  /**
   * A held old store answers neither run-steps kind: its switch returns no
   * response. The row is then dropped, and the run reads as not kept
   * (docs/design/run-steps.md, Storage).
   */
  async putRunSteps(input: PutRunStepsInput): Promise<boolean> {
    const response = await this.execute({ kind: 'put_run_steps', input }) as UsageRpcResponse | undefined;
    return response?.kind === 'run_steps_written' ? response.written : false;
  }

  async getRunSteps(operationId: string): Promise<RunStepsRecord | undefined> {
    const response = await this.execute({ kind: 'get_run_steps', operationId }) as UsageRpcResponse | undefined;
    return response?.kind === 'run_steps' ? response.steps ?? undefined : undefined;
  }

  async listOperations(query: UsageQuery): Promise<UsageOperationPage> {
    const response = await this.execute({ kind: 'list_operations', query });
    if (response.kind !== 'operation_page') throw unexpectedUsageResponse();
    return response.page;
  }

  async summarize(query: UsageQuery): Promise<UsageSummary> {
    const response = await this.execute({ kind: 'summarize', query });
    if (response.kind !== 'summary') throw unexpectedUsageResponse();
    return response.summary;
  }

  async listActivityAttributions(query: UsageActivityQuery): Promise<UsageActivityAttribution[]> {
    const response = await this.execute({ kind: 'list_activity_attributions', query });
    if (response.kind !== 'activity_attributions') throw unexpectedUsageResponse();
    return response.attributions;
  }

  async putCredential(input: PutModelCredentialInput): Promise<ModelCredentialRecord> {
    const response = await this.execute({ kind: 'put_credential', input });
    if (response.kind !== 'credential') throw unexpectedUsageResponse();
    return response.credential;
  }

  async retireCredential(
    credentialRefId: string,
    version: number,
    retiredAt: number,
  ): Promise<ModelCredentialRecord> {
    const response = await this.execute({
      kind: 'retire_credential',
      credentialRefId,
      version,
      retiredAt,
    });
    if (response.kind !== 'credential') throw unexpectedUsageResponse();
    return response.credential;
  }

  async listCredentials(providerId?: string): Promise<ModelCredentialRecord[]> {
    const response = await this.execute({
      kind: 'list_credentials',
      ...(providerId ? { providerId } : {}),
    });
    if (response.kind !== 'credentials') throw unexpectedUsageResponse();
    return response.credentials;
  }

  async cleanupRetention(at?: number): Promise<UsageRetentionResult> {
    const response = await this.execute({
      kind: 'cleanup_retention',
      ...(at === undefined ? {} : { at }),
    });
    if (response.kind !== 'retention') throw unexpectedUsageResponse();
    return response.result;
  }

  async getRetentionStatus(): Promise<UsageRetentionStatus> {
    const response = await this.execute({ kind: 'retention_status' });
    if (response.kind !== 'retention_status') throw unexpectedUsageResponse();
    return response.status;
  }

  async listUsageAuditEvents(limit?: number): Promise<AuditEvent[]> {
    const response = await this.execute({
      kind: 'list_usage_audit_events',
      ...(limit === undefined ? {} : { limit }),
    });
    if (response.kind !== 'audit_events') throw unexpectedUsageResponse();
    return response.events;
  }

  private async execute(request: UsageRpcRequest): Promise<UsageRpcResponse> {
    return rpcVia(this.stub,'usageExecute', (stub) => stub.usageExecute(request), request.kind);
  }
}

export class CfWorkStore implements WorkStore {
  constructor(private readonly stub: TagStateStubSource) {}

  async putConfigRevision(input: SafeEffectiveConfigInput, createdAt?: number) {
    const response = await this.execute({
      kind: 'put_config_revision',
      input,
      ...(createdAt === undefined ? {} : { createdAt }),
    });
    if (response.kind !== 'config_revision' || !response.revision) {
      throw unexpectedWorkResponse();
    }
    return response.revision;
  }

  async getConfigRevision(revisionId: EffectiveConfigRevisionId) {
    const response = await this.execute({ kind: 'get_config_revision', revisionId });
    if (response.kind !== 'config_revision') throw unexpectedWorkResponse();
    return orUndefined(response.revision);
  }

  async putContent(input: PutLedgerContentInput) {
    const response = await this.execute({ kind: 'put_content', input });
    if (response.kind !== 'content' || !response.content) throw unexpectedWorkResponse();
    return response.content;
  }

  async getContent(ref: LedgerContentRef, at?: number) {
    const response = await this.execute({
      kind: 'get_content',
      ref,
      ...(at === undefined ? {} : { at }),
    });
    if (response.kind !== 'content') throw unexpectedWorkResponse();
    return orUndefined(response.content);
  }

  async purgeContent(at?: number, limit?: number) {
    const response = await this.execute({
      kind: 'purge_content',
      ...(at === undefined ? {} : { at }),
      ...(limit === undefined ? {} : { limit }),
    });
    if (response.kind !== 'purge') throw unexpectedWorkResponse();
    return response.result;
  }

  async createGraph(input: CreateWorkGraphInput) {
    const response = await this.execute({ kind: 'create_graph', input });
    if (response.kind !== 'graph') throw unexpectedWorkResponse();
    return { work: response.work, binding: response.binding, run: response.run };
  }

  async admitShadowRun(input: AdmitShadowRunInput) {
    const response = await this.execute({ kind: 'admit_shadow_run', input });
    if (response.kind !== 'shadow_admission') throw unexpectedWorkResponse();
    return response.admission;
  }

  async getWork(workId: WorkId) {
    const response = await this.execute({ kind: 'get_work', workId });
    if (response.kind !== 'work') throw unexpectedWorkResponse();
    return orUndefined(response.work);
  }

  async getBinding(bindingId: BindingId) {
    const request: WorkRpcRequest = { kind: 'get_binding', bindingId };
    const response = await readVia(this.stub, 'workExecute', [request], (stub) => stub.workExecute(request), request.kind);
    if (response.kind !== 'binding') throw unexpectedWorkResponse();
    return orUndefined(response.binding);
  }

  async getRun(runId: RunId) {
    const request: WorkRpcRequest = { kind: 'get_run', runId };
    const response = await readVia(this.stub, 'workExecute', [request], (stub) => stub.workExecute(request), request.kind);
    if (response.kind !== 'run') throw unexpectedWorkResponse();
    return orUndefined(response.run);
  }

  async getRunVisibilities(runIds: RunId[]) {
    const response = await this.execute({ kind: 'get_run_visibilities', runIds });
    if (response.kind !== 'run_visibilities') throw unexpectedWorkResponse();
    return response.visibilities;
  }

  async claimNextInteractiveRun(input: ClaimNextInteractiveRunInput) {
    const response = await this.execute({ kind: 'claim_next_interactive_run', input });
    if (response.kind !== 'run_claim') throw unexpectedWorkResponse();
    return orUndefined(response.claim);
  }

  async renewRunLease(input: RenewRunLeaseInput) {
    const response = await this.execute({ kind: 'renew_run_lease', input });
    if (response.kind !== 'run' || !response.run) throw unexpectedWorkResponse();
    return response.run;
  }

  async releaseRunLease(input: ReleaseRunLeaseInput) {
    const response = await this.execute({ kind: 'release_run_lease', input });
    if (response.kind !== 'run' || !response.run) throw unexpectedWorkResponse();
    return response.run;
  }

  async listRuns(input: ListWorkRunsInput) {
    const response = await this.execute({ kind: 'list_runs', input });
    if (response.kind !== 'run_page') throw unexpectedWorkResponse();
    return response.page;
  }

  async countExecutingRuns() {
    const response = await this.execute({ kind: 'count_executing_runs' });
    if (response.kind !== 'count') throw unexpectedWorkResponse();
    return response.count;
  }

  async latestRunExecution(runId: RunId) {
    const response = await this.execute({ kind: 'latest_run_execution', runId });
    if (response.kind !== 'execution') throw unexpectedWorkResponse();
    return response.execution ?? undefined;
  }

  async listRunExecutions(runId: RunId, limit?: number) {
    const response = await this.execute({
      kind: 'list_run_executions',
      runId,
      ...(limit === undefined ? {} : { limit }),
    });
    if (response.kind !== 'executions') throw unexpectedWorkResponse();
    return response.executions;
  }

  async createRunExecution(input: CreateRunExecutionInput) {
    const response = await this.execute({ kind: 'create_execution', input });
    if (response.kind !== 'execution' || !response.execution) {
      throw unexpectedWorkResponse();
    }
    return response.execution;
  }

  async recordRunExecutionRoute(input: RunExecutionRouteInput) {
    const response = await this.execute({ kind: 'record_execution_route', input });
    if (response.kind !== 'execution' || !response.execution) {
      throw unexpectedWorkResponse();
    }
    return response.execution;
  }

  async prepareRunInput(input: PrepareRunInput) {
    const response = await this.execute({ kind: 'prepare_run_input', input });
    if (response.kind !== 'run' || !response.run) throw unexpectedWorkResponse();
    return response.run;
  }

  async markRunExecutionInvoked(input: MarkRunExecutionInvokedInput) {
    const response = await this.execute({ kind: 'mark_execution_invoked', input });
    if (response.kind !== 'execution' || !response.execution) {
      throw unexpectedWorkResponse();
    }
    return response.execution;
  }

  async settleRunExecution(input: SettleRunExecutionInput) {
    const response = await this.execute({ kind: 'settle_execution', input });
    if (response.kind !== 'execution' || !response.execution) {
      throw unexpectedWorkResponse();
    }
    return response.execution;
  }

  async recordRunResponse(input: RecordRunResponseInput) {
    const response = await this.execute({ kind: 'record_run_response', input });
    if (response.kind !== 'run' || !response.run) throw unexpectedWorkResponse();
    return response.run;
  }

  async startRunDelivery(input: StartRunDeliveryInput) {
    const response = await this.execute({ kind: 'start_run_delivery', input });
    if (response.kind !== 'run' || !response.run) throw unexpectedWorkResponse();
    return response.run;
  }

  async finalizeRunDelivery(input: FinalizeRunDeliveryInput) {
    const response = await this.execute({ kind: 'finalize_run_delivery', input });
    if (response.kind !== 'run' || !response.run) throw unexpectedWorkResponse();
    return response.run;
  }

  async settleRunWithoutDelivery(input: SettleRunWithoutDeliveryInput) {
    const response = await this.execute({ kind: 'settle_run_without_delivery', input });
    if (response.kind !== 'run' || !response.run) throw unexpectedWorkResponse();
    return response.run;
  }

  async recordWorkAction(input: RecordWorkActionInput) {
    const response = await this.execute({ kind: 'record_work_action', input });
    if (response.kind !== 'audit_events' || response.events.length !== 1) {
      throw unexpectedWorkResponse();
    }
    return response.events[0]!;
  }

  async getRunExecution(executionId: RunExecutionId) {
    const response = await this.execute({ kind: 'get_execution', executionId });
    if (response.kind !== 'execution') throw unexpectedWorkResponse();
    return orUndefined(response.execution);
  }

  async requireRecovery(input: RequireRunRecoveryInput) {
    const response = await this.execute({ kind: 'require_recovery', input });
    if (response.kind !== 'run' || !response.run) throw unexpectedWorkResponse();
    return response.run;
  }

  async quarantineRun(input: QuarantineRunInput) {
    const response = await this.execute({ kind: 'quarantine_run', input });
    if (response.kind !== 'run' || !response.run) throw unexpectedWorkResponse();
    return response.run;
  }

  async listAuditEvents(runId: RunId, limit?: number) {
    const response = await this.execute({
      kind: 'list_audit_events',
      runId,
      ...(limit === undefined ? {} : { limit }),
    });
    if (response.kind !== 'audit_events') throw unexpectedWorkResponse();
    return response.events;
  }

  async verifyIntegrity() {
    const response = await this.execute({ kind: 'verify_integrity' });
    if (response.kind !== 'integrity') throw unexpectedWorkResponse();
    return response.report;
  }

  private async execute(request: WorkRpcRequest): Promise<WorkRpcResponse> {
    return rpcVia(this.stub,'workExecute', (stub) => stub.workExecute(request), request.kind);
  }
}

function unexpectedManagementResponse(): Error {
  return new Error('Unexpected management state RPC response');
}

function unexpectedIdentityResponse(): Error {
  return new Error('Unexpected identity state response');
}

function unexpectedRoutineResponse(): Error {
  return new Error('Unexpected routine state response');
}

function unexpectedUsageResponse(): Error {
  return new Error('Unexpected usage state response');
}

function unexpectedWorkResponse(): Error {
  return new Error('Unexpected Work state response');
}

function withRoutineDestination(routine: RoutineDefinition): RoutineDefinition {
  if ((routine as Partial<RoutineDefinition>).destination) return routine;
  return {
    ...routine,
    destination: { kind: 'channel', channelId: routine.channelId },
  };
}

function withScheduleReferenceDestination(
  reference: AgentScheduleReference,
): AgentScheduleReference {
  return {
    ...reference,
    destinationKind: reference.destinationKind ?? 'channel',
    destinationBindingDigest: reference.destinationBindingDigest ?? null,
  };
}

/** The state store's test runs, through its RPC (management/test-runs.ts). */
export class CfTestRunStore implements TestRunStore {
  constructor(private readonly stub: TagStateStubSource) {}

  start(request: TestRunStartRequest) {
    return rpcVia(this.stub, 'testRunStart', (stub) => stub.testRunStart(request));
  }

  async replay(query: TestRunReplayQuery) {
    return orUndefined(await rpcVia(this.stub, 'testRunReplay', (stub) => stub.testRunReplay(query)));
  }

  async observe(query: TestRunQuery) {
    return orUndefined(await rpcVia(this.stub, 'testRunObserve', (stub) => stub.testRunObserve(query)));
  }

  list(query: PracticeRunsQuery) {
    return rpcVia(this.stub, 'testRunList', (stub) => stub.testRunList(query));
  }

  async stepResult(query: TestRunStepQuery) {
    return orUndefined(await rpcVia(this.stub, 'testRunStepResult', (stub) => stub.testRunStepResult(query)));
  }
}

/**
 * The Work Board over the state store's `boardExecute`. A store still on code
 * from before the board ran nothing, so the caller reports a temporary
 * `updating` refusal; a dropped call may have committed, so it fails as any
 * other disconnected write does (a read replays first, by its `get_`/`list_`
 * kind).
 */
export class CfBoardStore implements BoardStore {
  constructor(private readonly stub: TagStateStubSource) {}

  async getTask(organizationId: string, taskId: BoardTaskId, at: number) {
    const response = await this.execute({ kind: 'get_task', organizationId, taskId, at });
    if (response.kind !== 'task') throw unexpectedBoardResponse();
    return orUndefined(response.task);
  }

  async listTasks(input: ListBoardTasksInput) {
    const response = await this.execute({ kind: 'list_tasks', input });
    if (response.kind !== 'task_page') throw unexpectedBoardResponse();
    return response.page;
  }

  async listMessages(organizationId: string, taskId: BoardTaskId, limit?: number, afterSeq?: number) {
    const response = await this.execute({
      kind: 'list_messages',
      organizationId,
      taskId,
      ...(limit === undefined ? {} : { limit }),
      ...(afterSeq === undefined ? {} : { afterSeq }),
    });
    if (response.kind !== 'messages') throw unexpectedBoardResponse();
    return response.messages;
  }

  async listEvents(input: ListBoardEventsInput) {
    const response = await this.execute({ kind: 'list_events', input });
    if (response.kind !== 'events') throw unexpectedBoardResponse();
    return response.events;
  }

  async nextOutboxDueAt() {
    const response = await this.execute({ kind: 'get_next_outbox_due_at' });
    if (response.kind !== 'due_at') throw unexpectedBoardResponse();
    return orUndefined(response.dueAt);
  }

  async listDueOutbox(at: number, limit?: number) {
    const response = await this.execute({ kind: 'list_due_outbox', at, ...(limit === undefined ? {} : { limit }) });
    if (response.kind !== 'outbox') throw unexpectedBoardResponse();
    return response.deliveries;
  }

  async recordOutboxDelivery(input: RecordBoardOutboxDeliveryInput) {
    const response = await this.execute({ kind: 'record_outbox_delivery', input });
    if (response.kind !== 'count') throw unexpectedBoardResponse();
    return response.count;
  }

  async recordOutboxRetry(input: RecordBoardOutboxRetryInput) {
    const response = await this.execute({ kind: 'record_outbox_retry', input });
    if (response.kind !== 'count') throw unexpectedBoardResponse();
    return response.count;
  }

  async createTask(input: CreateBoardTaskInput) {
    return this.mutation({ kind: 'create_task', input });
  }

  async claimTask(input: ClaimBoardTaskInput) {
    return this.mutation({ kind: 'claim_task', input });
  }

  async claimNextTask(input: ClaimNextBoardTaskInput) {
    const response = await this.execute({ kind: 'claim_next_task', input });
    if (response.kind !== 'claim_next') throw unexpectedBoardResponse();
    return orUndefined(response.result);
  }

  async updateTask(input: UpdateBoardTaskInput) {
    return this.mutation({ kind: 'update_task', input });
  }

  async askTask(input: AskBoardTaskInput) {
    return this.mutation({ kind: 'ask_task', input });
  }

  async answerTask(input: AnswerBoardTaskInput) {
    return this.mutation({ kind: 'answer_task', input });
  }

  async completeTask(input: CompleteBoardTaskInput) {
    return this.mutation({ kind: 'complete_task', input });
  }

  async failAskPost(input: FailBoardAskPostInput) {
    return this.mutation({ kind: 'fail_ask_post', input });
  }

  async cancelPendingOutbox(at: number) {
    const response = await this.execute({ kind: 'cancel_pending_outbox', at });
    if (response.kind !== 'count') throw unexpectedBoardResponse();
    return response.count;
  }

  async purgeExpiredBodies(at: number, retentionDays?: number) {
    const response = await this.execute({
      kind: 'purge_expired_bodies',
      at,
      ...(retentionDays === undefined ? {} : { retentionDays }),
    });
    if (response.kind !== 'purge') throw unexpectedBoardResponse();
    return response.result;
  }

  private async mutation(request: BoardExecuteRequest) {
    const response = await this.execute(request);
    if (response.kind !== 'mutation') throw unexpectedBoardResponse();
    return response.result;
  }

  private async execute(request: BoardExecuteRequest): Promise<BoardExecuteResponse> {
    try {
      return await rpcVia(this.stub, 'boardExecute', (stub) => withStoreFallback(
        'boardExecute',
        () => stub.boardExecute(request),
        async (reason) => {
          if (reason === 'method_missing') throw new BoardStoreUpdatingError();
          throw new StateStoreDisconnectedError(reason);
        },
      ), request.kind);
    } catch (error) {
      // A store on older board code ran nothing for a kind it does not know.
      if (error instanceof BoardError && error.code === 'board_unknown_operation') throw new BoardStoreUpdatingError();
      throw error;
    }
  }
}

/**
 * Web conversations over the state RPC. The web conversation client never
 * falls back to Slack. A store that lacks the method refuses as a generation
 * that is gone does. One that cannot be reached, or did not answer, says so
 * with the code Slack gives for an outage, so the caller retries and a write
 * whose reply was lost is not read as refused.
 */
export class CfWebChatStore implements WebChatStore {
  constructor(private readonly stub: TagStateStubSource) {}

  async execute(request: WebChatRequest): Promise<WebChatResponse> {
    const unavailable: WebChatResponse = { ok: false, error: 'service_unavailable' };
    const result = await rpcResultVia(this.stub, 'webChatExecute', (stub) => withStoreFallback(
      'webChatExecute',
      () => stub.webChatExecute(request),
      async (reason) => ({
        ok: true as const,
        value: reason === 'method_missing' ? { ok: false as const, error: 'channel_not_found' } : unavailable,
      }),
    ), request.op).catch(() => undefined);
    return result?.ok ? result.value : unavailable;
  }

  /** A store that lacks the method serves no chat route; one that cannot be reached says so, and the route may be asked again. */
  async panel(request: WebChatPanelRequest): Promise<WebChatPanelResponse> {
    const unavailable: WebChatPanelResponse = { ok: false, error: 'unavailable' };
    const result = await rpcResultVia(this.stub, 'webChatPanel', (stub) => withStoreFallback(
      'webChatPanel',
      () => stub.webChatPanel(request),
      async (reason) => ({
        ok: true as const,
        value: reason === 'method_missing' ? { ok: false as const, error: 'unsupported' as const } : unavailable,
      }),
    ), request.op).catch(() => undefined);
    return result?.ok ? result.value : unavailable;
  }
}

function unexpectedBoardResponse(): Error {
  return new Error('Unexpected Work Board state response');
}
