import { resumeWorkspaceTurn } from './workspace-turn-host.ts';
import { TurnFailureLog } from './turn-failure.ts';
import { modelProblems } from '../observability/run-failure.ts';
import { errorFacts, errorKind, knownErrorKind } from '../observability/error-facts.ts';
import { retiredPlan } from '../config/retired-model.ts';
import { resolveAgentModel as fallbackAgentModel, workspacePictureCapability } from '../config/model-policy.ts';
import { planAllowsConnectionFileUpload } from '../connections/file-upload-tool.ts';
import { conversationThreadImageInventory } from './thread-images.ts';
import { canViewSlackPictures, retainThreadFiles, threadFileManifest } from './thread-files.ts';
import type { ConversationStreamChunk } from '@flue/runtime';
import type { RoutineSideEffectTracker } from '../routines/side-effects.ts';
import type { WebClient } from '@slack/web-api';

import {
  deriveRuntimePlanInstanceId,
  runtimePlanUsesPersonalAccess,
  type RuntimePlanV2,
} from '../agents/runtime-plan.ts';
import { compileAgentRunPlan, resolveAgentRunPlanParts } from '../agents/run-plan-resolution.ts';
import { agentTeammateHandles } from '../config/effective-config.ts';
import { slackTenantInstructions } from '../agents/shared-prefix-layout.ts';
import { CHICKPEA_AGENT_NAME } from '../config/agent-id.ts';
import { turnReads } from '../config/turn-reads.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import {
  getConfigStore,
  getIdentityStore,
  getManagementStore,
  getSettingsStore,
  getSlackStateStore,
  getUsageStore,
  getWorkStore,
  type AppStores,
} from '../config/state-backend.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { ConfigStore } from '../config/store.ts';
import {
  abandonTurnSurfaces,
  deliverAgentChoiceSurface,
  deliverHostApprovalSurfaces,
  deliverInteractiveSurfaces,
  findHostApprovals,
  markDisplaySurfacesDelivered,
  prepareDisplaySurfaces,
  renderDisplayComponents,
} from './ui/host-surfaces.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { installationRefusesWork } from '../config/installation-admission.ts';
import {
  InstallationContextError,
  installationOwnershipOf,
} from '../config/installation-scope.ts';
import type { PlatformFundingRefusal } from '../config/platform-funding.ts';
import type { TurnEnvelopeV1 } from '../agents/turn-envelope.ts';
import { wakeSlackAgentObject } from '../agents/turn-input.ts';
import type { AdmissionAgentWake } from './admission-agent-wake.ts';
import { admissionStatusFresh } from './admission-mark.ts';
import {
  compileFrontDeskPlan,
  decideFrontDesk,
  readFrontDeskMessage,
  renderFrontDeskBlock,
  type SlackFrontDeskHandoffRequest,
} from './front-desk.ts';
import { runGrantsWebsiteLogins } from '../browser/capability.ts';
import type {
  SlackInteractionProgress,
  SlackInteractionProgressPatch,
} from '../config/state-rpc.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import {
  resolveProviderAuthRoute,
  RuntimeModelReadinessError,
  safeRuntimeModelRouteEvidence,
} from '../config/runtime-model.ts';
import { parseMemoryCommand } from '../memory/commands.ts';
import { handleMemoryCommand, prepareMemoryTurn } from '../memory/runtime.ts';
import { promptMemory } from '../memory/thread-memory.ts';
import { shouldHandleRoutineCommandTurn } from '../routines/command-routing.ts';
import { replyFooterModelLabel } from './message-format.ts';
import { createMidRunReplyHandler } from './midrun-reply.ts';
import { isSandboxDisconnect } from '../sandbox/reconnect.ts';
import { releaseAdmission } from './engine-admission.ts';
import { isStateStoreDisconnect } from '../config/cf-state-proxies.ts';
import {
  agentFailureText,
  AgentObservationYield,
  AgentReplyReadInterrupted,
  AgentRunAborted,
  StateStoreUnavailable,
  AgentPromptFailure,
  flueTurnDriver,
  type SlackFlueDispatchState,
} from './flue-dispatch.ts';
import type { AgentDispatchResult } from './turn-driver.ts';
import { resolveSlackCredentials, resolveSlackPublicUrl } from './credentials.ts';
import { agentAvatarInstallation, agentAvatarUrlForPresentation } from './agent-presence/avatar-assets.ts';
import type { SlackStatusUpdate } from './replies.ts';
import { activityStatus, initialActivityStatus } from '../activity/status.ts';
import { abandonTerminalSlackPresentationBestEffort } from './presentation-repair.ts';
import { defaultSlackStatusRegistry, type SlackStatusRegistry } from './status-registry.ts';
import { createCodingTaskProgress } from './coding-task-progress.ts';
import {
  creditBackFailedRun,
  creditBackReason,
  hostedRun,
  planFunding,
  withCreditedBack,
  type SlackFailureKind,
} from '../usage/run-settlement.ts';
import { currentMessageOnlyContext, turnRequestTs, type SlackTurnContext } from './thread-context.ts';
import {
  runReviewError,
  slackRunReviewConversation,
  startRunReview,
  type RunReviewEnding,
  type RunReviewSession,
} from '../review/capture.ts';
import type { RunReviewOutcome } from '../review/record.ts';
import { CHICKPEA_SLACK_AGENT_BINDING, readAgentHistoryBounded } from './bounded-agent-observation.ts';
import { collectAdmittedSlackListIds } from './lists/admission.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import { conversationThreadTs, slackAgentContinuityKey, slackAgentThreadKey, slackConversationKind, slackTurnSurface } from './thread-key.ts';
import { slackTimestampMs } from './timestamp.ts';
import {
  assembleRetainedSlackContext, formatSlackPublicHandoff, type SlackPublicDelivery, type SlackPublicHandoffMessage,
} from './public-context.ts';
import type { NormalizedSlackTurn } from './types.ts';
import {
  isAgentAskSilentReply,
  isHandedBackTurn,
  personRequestText,
} from './agent-asks.ts';
import { isDeterministicSlackCommand, isSlackMemoryCommand, slackTurnTypedByPerson } from './turn-commands.ts';
import {
  effectiveTurnSlackInstallationId,
  resolveSlackInstallationExecutionContext,
  SlackInstallationUnavailableError,
  webTurnSubject,
  type SlackInstallationExecutionContext,
} from './installation-execution.ts';
import type {
  FlueSettlementCheckpointV1,
  FrozenRuntimePlanDecision,
  SlackThreadContinuation,
  TurnFoldClaim,
  TurnFoldRequest,
  TurnPreviousStop,
  TurnReadReceipt,
} from './turn-job-types.ts';
import { slackContextSinceWatermark, threadContinuityNote } from './thread-continuity.ts';
import { hydrateTurnSlackContext } from './turn-context-reads.ts';
import {
  foldActivityStatus,
  foldedInformationOnly,
  foldedRequestText,
  type FoldedMessage,
} from './follow-ups.ts';
import { agentAppSiblings, agentSlackAddress, listAgentAppBots } from './agent-app-bots.ts';
import { createSlackReadGate, sharesSlackAppReadBudget } from './read-budget.ts';
import { resolveSlackContextNames } from './context-names.ts';
import type { FlueDispatchReceiptV1 } from './turn-job-types.ts';
import type { SlackProgressiveReadRelay } from './progressive-relay.ts';
import {
  TurnLatencyTracker,
  type TurnWork,
  type TurnFirstWrite,
  type TurnLatencyContext,
} from '../observability/runtime-latency.ts';
import {
  decideProgressiveEligibility,
  type ProgressiveEligibilityDecision,
} from './progressive-eligibility.ts';
import {
  progressiveStreamingModeForReason,
  type SlackPresentationOwner,
} from './run-presentations.ts';
import { slackProgressiveStreamingEnabled } from './progressive-ops-flag.ts';
import { answerReleaseSetting } from './answer-release-setting.ts';
import type { HostReleaseRecord } from './host-release-relay.ts';
import { slackSemanticActivityStatusEnabled } from './semantic-status-flag.ts';
import {
  assembleSlackPrompt,
  renderSlackSelfMention,
} from './web-client-context.ts';
import {
  agentFailureTextIn,
  SANDBOX_UNAVAILABLE_FALLBACK_NOTICE,
  WebClientPresenter,
  type SlackDeliveryObserver,
  slackDeliveryFailureOutcome,
  slackStopNoteText,
  type SlackReactionReceipt,
  type SlackStopNoteFacts,
  removeSlackReceipt,
  swapReceiptForRead,
} from './web-client-presenter.ts';
import type { SlackTablePresentation } from './table-presentation.ts';
import type { SlackArtifactReceipt } from './artifact-receipts.ts';
import {
  InteractiveUsageRecorder,
  InteractionUsageRecorder,
  interactionReportedUsage,
  usageRuntimeRecordingEnabled,
  type UsagePersistenceEvent,
} from '../usage/runtime-recorder.ts';
import type { UsageStore } from '../usage/types.ts';
import { opaqueId } from '../work/admission.ts';
import { createWorkExecutionLifecycle } from '../work/executor.ts';
import type { ShadowWorkLifecycle } from '../work/lifecycle.ts';
import type { RunExecutionAuthority, WorkStore } from '../work/types.ts';
import {
  judgeGuaranteedInteraction,
  startClefCalls,
  type ClefCalls,
  type SlackInteractionClassification,
  type SlackInteractionIntent,
  type SlackInteractionIntentContext,
} from './interaction-intent.ts';
import {
  AGENT_VIEW_STREAM_AGE_CHECK_MS,
  SlackAgentViewPresentation,
  type SlackPresentationStatePort,
} from './agent-view-presentation.ts';
import { createSlackWebClient } from './web-client.ts';
import { selectConnectionsForRequest } from '../connections/runtime.ts';
import { createLiveWorkspaceManagementService } from '../management/live-service.ts';
import type { SetupWakeRequest } from '../management/receipts.ts';
import {
  executeHostSlackManagementApproval,
  type HostSlackManagementApprovalResult,
  type SlackManagementApprovalDependencies,
  type SlackManagementApprovalInvoke,
} from '../management/slack-approval.ts';
import { resolveSlackManagementActor } from '../management/slack-tools.ts';

export { createSlackWebClient } from './web-client.ts';

/**
 * The turn lifecycle, factored out of the Slack channel so BOTH the node detach
 * path and the Cloudflare turn-relay DO alarm run the exact same code.
 *
 * On node the channel calls `runTurn` inline (floating promise past the ack —
 * node has no waitUntil horizon). On Cloudflare the events handler enqueues the
 * turn into the state Durable Object and the DO's `alarm()` calls `runTurn`
 * there, with the platform's 15-minute wall-time budget instead of the events
 * invocation's ~30s waitUntil cancellation — the whole reason the relay exists.
 * The alarm injects a Slack client it resolved from ITS local settings store
 * (avoiding a Durable Object calling itself over RPC), which is the one reason
 * `runTurn` accepts a client override; everything else is behavior-identical.
 */

export function resolvedAssignmentModel(assignment: ResolvedAssignment): string | undefined {
  if (assignment.model) return assignment.model;
  if (assignment.runtimeContract === 'chickpea-v1') return undefined;
  try {
    return fallbackAgentModel(assignment.agent);
  } catch {
    return undefined;
  }
}

/**
 * Lazily-constructed outbound Slack client, keyed by the bot token from the
 * one active encrypted credential revision. Resolving at first use keeps the
 * Cloudflare build from binding a token at import time and — because the cache
 * is token-keyed — makes a promoted revision take effect on the next event
 * instead of pinning the first-seen token for the isolate's lifetime.
 */
let cachedClient: { botToken: string | undefined; client: WebClient } | undefined;
export async function getClient(env: PlatformEnv | undefined): Promise<WebClient> {
  const { botToken } = await resolveSlackCredentials(env);
  if (!cachedClient || cachedClient.botToken !== botToken) {
    cachedClient = { botToken, client: createSlackWebClient(botToken) };
  }
  return cachedClient.client;
}

export interface RunTurnOptions {
  engineBackground?(task: Promise<void>): void;
  /**
   * Slack client to use instead of the module-cached one. The relay alarm
   * passes a client it resolved from the state DO's local settings store, so
   * the DO never has to RPC into itself to resolve the bot token.
   */
  client?: WebClient;
  /** Current non-secret identity execution context resolved by the relay. */
  installationContext?: SlackInstallationExecutionContext;
  /** Focused-test override for proving replay and delivery lifecycle behavior. */
  agentPrompt?: typeof flueTurnDriver.execute;
  /** Focused seam; production wakes the thread's agent object on Cloudflare only. */
  wakeAgentObject?: (instanceId: string) => Promise<void>;
  /**
   * The wake the state store sent the thread's Agent object as it handed
   * this turn to its runner. The freeze sends no second wake to the instance
   * it named, and the turn's lead counts from this one.
   */
  admissionAgentWake?: AdmissionAgentWake;
  /** Adapter-owned dispatch/read checkpoints restored by the relay. */
  flueDispatch?: SlackFlueDispatchState;
  /** Durable turn key forwarded to the sandbox for cap/idempotency state. */
  turnId?: string;
  /** Recorded result from an earlier attempt; skips the agent entirely. */
  replayText?: string;
  /**
   * Takes the requester's messages queued behind this turn as part of its
   * request (TurnJobStoreLogic.fold). Repeatable: a retry gets the same ones.
   */
  claimFold?: (request: Extract<TurnFoldRequest, { phase: 'start' }>) => TurnFoldClaim | Promise<TurnFoldClaim>;
  /** Persist a follow-up row's receipt once its 👀 became 👍 (see TurnFoldClaim `receipts`). */
  recordFollowUpProgress?: (turnJobId: string, patch: SlackInteractionProgressPatch) => void | Promise<void>;
  /** Recovery replays can be a durable failure rather than a successful answer. */
  replayTerminalResult?: 'answer' | 'failure';
  /** Persist sandbox side effects before the final Slack delivery can fail. */
  beforeDelivery?: (input?: {
    /** Whether the Agent opened a coding workspace; undefined when unknown. */
    codingWorkspaceOpened?: boolean;
  }) => Promise<string | undefined>;
  /**
   * Persist terminal delivery before post-delivery workspace teardown begins.
   * `stopped`: the stopped ending delivered its stop note (KTD3).
   */
  onDelivered?: (outcome?: 'succeeded' | 'no_op' | 'failed' | 'stopped') => void | Promise<void>;
  /**
   * The stopped ending of a turn a person stopped (KTD3). An aborted
   * settlement ends with it instead of the failure text or a replayed
   * pull-request answer; with `beforeDispatch`, the turn never dispatched and
   * ends with it at once, with no classification, memory, plan or model call.
   */
  stopEnding?: SlackStopEnding;
  /** The thread's previous run was stopped: the prompt says so, and by whom. */
  previousStop?: Pick<TurnPreviousStop, 'stopperUserId'>;
  /** A durable outbox now owns the terminal; keep the TurnJob open until it settles. */
  onDeferredTerminal?: () => void | Promise<void>;
  /** Record a confirmed Slack-visible final for future owner handoffs. */
  onPublicMessageDelivered?: (input: SlackPublicDelivery) => void | Promise<void>;
  /**
   * The front desk handed the person's message to one Agent, and its line is
   * about to be delivered. The executor admits the takeover once the line is
   * recorded as delivered.
   */
  onFrontDeskHandoff?: (request: SlackFrontDeskHandoffRequest) => void;
  /** Stable ID for one actual model invocation; persistence retries reuse it. */
  usageExecutionId?: string;
  /** Observational canonical Run correlation; legacy remains authoritative. */
  runId?: string;
  /** Durable relay attempt used as the canonical RunExecution fence. */
  runAttempt?: number;
  engineRunnerAttempt?: number;
  registerEngineStop?: import('../agents/early-submission.ts').FirstStartFacts['register'];
  /**
   * Ends observation of an already-dispatched reply without settling it. The
   * turn then rejects with AgentObservationYield, leaving its receipt, active
   * work, acknowledgment, and workspace turn for the reattaching attempt.
   */
  observationSignal?: AbortSignal;
  /** Synchronous Stop check at the progressive Slack write boundary. */
  locallyStopped?: () => boolean;
  /** Check the latest stored Stop independently of observer cancellation. */
  workspaceStopRecorded?: () => Promise<boolean>;
  /** The durable receipt exists and this attempt is now only observing. */
  onObservationStarted?: () => void;
  /** Explicit lease fence for a ledger-authoritative attempt. */
  runFencingToken?: number;
  /** Immutable authority selected at admission. Missing means legacy. */
  executionAuthority?: RunExecutionAuthority;
  /** Opaque Flue continuity identity, independent of Slack/memory coordinates. */
  continuityKey?: string;
  /** First-write-wins decision restored from a prior durable attempt. */
  runtimePlanDecision?: FrozenRuntimePlanDecision;
  /** Trusted routing context from the bound, previously dispatched TurnJob. */
  getBoundRuntimePlan?: (
    continuityKey: string,
    beforeMessageTs: string,
    actorMembershipId: string,
    agentId: string,
  ) => RuntimePlanV2 | undefined | Promise<RuntimePlanV2 | undefined>;
  /**
   * The thread instance's previous admitted turn, when this turn continues its
   * transcript: its prompt then carries only newer Slack rows.
   */
  getThreadContinuation?: (
    continuityKey: string,
    instanceId: string,
    beforeMessageTs: string,
  ) => SlackThreadContinuation | undefined | Promise<SlackThreadContinuation | undefined>;
  /** Persist the first complete plan before the agent dispatch boundary. */
  onRuntimePlan?: (
    candidate: RuntimePlanV2,
  ) => FrozenRuntimePlanDecision | Promise<FrozenRuntimePlanDecision>;
  /** Local override avoids a Durable Object calling its own Work RPC. */
  workStore?: WorkStore;
  /** Local override avoids a Durable Object calling its own settings RPC. */
  settingsStore?: SettingsStore;
  /** A thread runner's `begin` read, which answers a hosted run review's first read of its key. */
  runReviewSettings?: SettingsStore;
  /**
   * The public URL the executor already resolved (null: none is configured),
   * so the turn does not read it again. Absent, the turn resolves it.
   */
  publicUrl?: string | null;
  /** Local override avoids a Durable Object calling its own Usage RPC. */
  usageStore?: UsageStore;
  /** Local state ports when the turn already runs inside their owning DO. */
  appStores?: AppStores;
  /** Lazily resolved local management runtime when the turn runs inside its owning DO. */
  managementApproval?: SlackManagementApprovalDependencies |
    (() => SlackManagementApprovalDependencies);
  /**
   * Applies an approved proposal in the state owner over one RPC. A thread
   * runner supplies this instead of `managementApproval`: it holds no local
   * management runtime, and the state store stays the only management writer.
   */
  invokeManagementApproval?: SlackManagementApprovalInvoke;
  /**
   * Queues the Agent's next turn in this thread after an approval that
   * changed its connections (admitSetupWake). Without it, the approval's
   * receipt stands alone and the person's next message carries on.
   */
  admitSetupWake?: (request: SetupWakeRequest) => Promise<'queued' | 'refused'>;
  /** Test/rollout override; otherwise USAGE_RUNTIME_RECORDING controls capture. */
  usageRecordingEnabled?: boolean;
  /** Test override, bounded to the product's 250 ms maximum. */
  usageWriteBudgetMs?: number;
  /** Durable turn-job denominator hook for persistence coverage. */
  onUsagePersistence?: (event: UsagePersistenceEvent) => void;
  /** Persist the first validated explicit-turn decision before Slack effects. */
  onInteractionIntent?: (intent: SlackInteractionIntent) => void | Promise<void>;
  /**
   * The Agent delegated its first coding task this response (`workspace_task`).
   * Such a turn can run far longer than an ordinary one.
   */
  onCodingTaskStarted?: () => void | Promise<void>;
  /**
   * An earlier attempt of this turn already delegated a coding task, so a
   * reattached observation may start from the quiet-worker poll cadence.
   */
  codingTaskStarted?: boolean;
  /** Adapter artifacts restored from a prior relay attempt. */
  interactionProgress?: SlackInteractionProgress;
  /** Persist adapter coordinates before any later model or delivery work. */
  onInteractionProgress?: (
    patch: SlackInteractionProgressPatch,
  ) => void | Promise<void>;
  /** Adapter seam; absent means terminal-only delivery. */
  prepareProgressiveRelay?: (input: {
    runId: string;
    runFencingToken: number;
    instanceId: string;
    receipt: FlueDispatchReceiptV1;
    eligibility: ProgressiveEligibilityDecision;
  }) => Promise<SlackProgressiveReadRelay | undefined>;
  /** True only when the adapter serializes roots in this Flue conversation. */
  progressiveAttributionProven?: boolean;
  /** Canonical presentation writer; absent keeps the legacy terminal path. */
  presentationState?: SlackPresentationStatePort;
  /**
   * Where the turn registers its live Slack status, so observed activity for
   * it can be routed there. Defaults to this isolate's registry.
   */
  statusRegistry?: SlackStatusRegistry;
  /**
   * Relay context for the content-free `turn_latency` log. Present only when a
   * durable relay runs the turn; absent emits nothing.
   */
  turnLatency?: TurnLatencyContext;
  /** Shared with the relay that decides whether a thrown attempt is terminal. */
  failureLog?: TurnFailureLog;
  /** Set by `runTurn` itself when `turnLatency` is present. */
  onSlackWrite?: (surface: TurnFirstWrite) => void;
  /** Set by `runTurn` itself when `turnLatency` is present: Slack acknowledged streamed answer text. */
  onAnswerTextStreamed?: () => void;
  /** Set by `runTurn` itself when `turnLatency` is present: Slack acknowledged the final's text. */
  onAnswerVisible?: () => void;
  answerMarks?: import('./answer-marks.ts').AnswerMarks;
  /** Set by `runTurn` itself when `turnLatency` is present: Slack acknowledged native task card rows on the reply's stream. */
  onTaskCardStreamed?: () => void;
  /** Set by `runTurn` itself when `turnLatency` is present: what the host answer release did. */
  onHostRelease?: (record: HostReleaseRecord) => void;
  /**
   * Set by `runTurn` itself when `turnLatency` is present: every chunk the
   * reply's observation reads, beside the dispatched submission. Must not throw.
   */
  onConversationChunk?: (chunk: ConversationStreamChunk, submissionId: string) => void;
  /** Set by `runTurn` itself when `turnLatency` is present: the follow-ups the prompt frames as information only. */
  onFollowUpsInformed?: (count: number) => void;
  /** Set by `runTurn` itself when `turnLatency` is present: a 👀 on a message the turn read became 👍. */
  onRead?: () => void;
  /** Set by `runTurn` itself when `turnLatency` is present: the Agent posted a reply mid-run. */
  onMidRunReply?: () => void;
  /** Set by `runTurn` itself when `turnLatency` is present: how long staging the turn's input took. */
  onAgentStaged?: (ms: number) => void;
  /** Set by `runTurn` itself when `turnLatency` is present: Slack answered the thread title's call after `ms`. */
  onTitle?: (ms: number) => void;
  /**
   * The judgment's Clef calls, started on the turn's head text before its
   * fold (startEarlyJudgment). Its judgment adopts them when the fold left
   * the request as they read it, and otherwise asks Clef again.
   */
  earlyJudgment?: ClefCalls;
  /** Set by `runTurn` itself when `turnLatency` is present: the turn's first dispatch is being sent. */
  onDispatchSent?: () => void;
  /** Set by `runTurn` itself when `turnLatency` is present: the model work its observation saw. */
  onTurnWork?: (work: TurnWork) => void;
  /** Set by `runTurn` itself when `turnLatency` is present: a read of the reply stalled and a fresh one joined it. */
  onStalledRead?: () => void;
  /**
   * Set by `runTurn` itself when `turnLatency` is present: the turn's Agent
   * object was woken, by the freeze now or by admission (`admissionSentAt`).
   */
  onAgentWake?: (admissionSentAt?: number) => void;
}

/** How a stopped turn ends (see RunTurnOptions.stopEnding). */
export interface SlackStopEnding {
  /** The stopped turn never dispatched: nothing ran, so it ends at once. */
  beforeDispatch?: boolean;
  /**
   * Ends the stop in the state store, dropping and counting the rows it
   * held, before any Slack delivery, and returns what the stop note says.
   * Undefined when the turn carries no stop: an aborted settlement is then
   * an ordinary Agent failure. Repeatable: a replay reads the first ending.
   */
  finish(): Promise<SlackStopNoteFacts | undefined>;
  /**
   * An earlier attempt admitted this turn's usage operation before the stop
   * refused its dispatch; `beforeDispatch` then records it interrupted.
   */
  usageAdmitted?: boolean;
}

export const WORKSPACE_DEFAULT_MODEL_REPAIR_TEXT =
  'The Workspace default model needs attention. An owner or admin can repair it in Settings → Model providers.';

export const PINNED_MODEL_REPAIR_TEXT =
  "This Agent's AI model isn't available right now. If this keeps happening, an owner or admin can check its provider in Settings → Model providers, or choose another model for this Agent.";

/** Use the frozen policy source. Older turns may have no source we can name. */
function modelRepairReplyText(attribution: ResolvedAssignment['modelAttribution']): string | undefined {
  if (attribution?.source === 'workspace_default') return WORKSPACE_DEFAULT_MODEL_REPAIR_TEXT;
  if (attribution?.source === 'pinned') return PINNED_MODEL_REPAIR_TEXT;
}

function resolveManagementApprovalDependencies(
  configured: SlackManagementApprovalDependencies |
    (() => SlackManagementApprovalDependencies) |
    undefined,
  fallback: () => SlackManagementApprovalDependencies,
): SlackManagementApprovalDependencies {
  if (typeof configured === 'function') return configured();
  return configured ?? fallback();
}

/**
 * Full Slack turn lifecycle:
 *   1. set best-effort native Assistant status when the capability is enabled,
 *   2. hydrate the bounded Slack context per contextMode,
 *   3. prompt the durable agent through Flue 2 dispatch/read with the
 *      trigger text + hydrated (bot-filtered) context rows,
 *   4. stream the final (fallback to a markdown post), and clear status.
 * An agent/provider/workspace failure is delivered as category-specific static
 * copy (no internal error text ever reaches Slack) and the turn still
 * completes. `runTurn` throws only on a genuine delivery failure or when
 * reconciliation explicitly requires recovery. Callers release claims for a
 * retryable delivery failure and retain them for recovery-required Runs.
 *
 * With `options.turnLatency`, each attempt also emits one `turn_latency` log
 * (admission to first acknowledged Slack write and to final) when it returns
 * or throws. Logging never changes the outcome.
 */
export async function runTurn(
  turn: NormalizedSlackTurn,
  assignment: ResolvedAssignment,
  platformEnv: PlatformEnv | undefined,
  options: RunTurnOptions = {},
): Promise<void> {
  const plan = options.runtimePlanDecision?.runtimePlan;
  if (plan?.runtimeModelRoute?.source === 'native_engine' && plan.actorMembershipId !== turn.actorMembershipId &&
      options.replayText === undefined && !options.flueDispatch?.flueSettlement && !options.stopEnding) {
    await options.onDelivered?.('no_op');
    return;
  }
  // A replay delivers a recorded answer and a turn stopped before its
  // dispatch reads nothing more: neither takes follow-ups.
  const claim = options.claimFold && options.turnId && options.replayText === undefined &&
      options.stopEnding?.beforeDispatch !== true
    ? await options.claimFold({ phase: 'start', headId: options.turnId })
    : undefined;
  // An edit of the head that joined before its prompt froze: the run reads only the newest text.
  const head = claim?.headText === undefined ? turn : { ...turn, text: claim.headText };
  const followUps = claim?.messages ?? [];
  const receipts = claim?.receipts ?? [];
  if (!options.turnLatency) return runTurnAttempt(head, assignment, platformEnv, options, followUps, receipts);
  const timeline = options.turnLatency.timeline ?? new (await import('../observability/turn-timeline.ts')).TurnTimeline();
  timeline.directMessage = slackConversationKind(turn) === 'im';
  const tracker = new TurnLatencyTracker({ ...options.turnLatency, timeline }, {
    ...(options.turnId ? { turnJobId: options.turnId } : {}),
    ...(options.runId ? { runId: options.runId } : {}),
    ...(options.runAttempt === undefined ? {} : { attempt: options.runAttempt }),
    model: resolvedAssignmentModel(assignment),
  });
  tracker.markFolded(followUps.length);
  // Loaded at a turn's first use, so the shadow stays out of what a Worker
  // loads at startup. A turn whose load fails runs without one.
  const holdChars = answerReleaseSetting(platformEnv, turn.channelId)?.holdChars;
  const answerRelease = await import('./answer-release.ts')
    .then(({ AnswerReleaseShadow }) => new AnswerReleaseShadow(Date.now, holdChars), () => undefined);
  if (answerRelease) tracker.answerMarks = answerRelease.marks;
  const { onDelivered, onDeferredTerminal } = options;
  let stopped = false;
  try {
    await tracker.observeStateRpcs(() => runTurnAttempt(head, assignment, platformEnv, {
      ...options,
      ...(answerRelease ? { answerMarks: answerRelease.marks } : {}),
      turnLatency: { ...options.turnLatency!, timeline },
      onSlackWrite: (surface) => tracker.markSlackWrite(surface),
      onAnswerTextStreamed: () => { timeline.mark('slackAck'); tracker.markStreamedAnswerText(); },
      onAnswerVisible: () => { timeline.mark('slackAck'); tracker.markAnswerVisible(); },
      onTaskCardStreamed: () => tracker.markTaskCardStreamed(),
      onHostRelease: (record) => tracker.markHostRelease(record),
      onConversationChunk: (chunk, submissionId) => answerRelease?.onEvent(chunk, submissionId),
      onFollowUpsInformed: (count) => tracker.markFoldedInformed(count),
      onRead: () => tracker.markRead(),
      onMidRunReply: () => tracker.markMidRunReply(),
      onAgentStaged: (ms) => { timeline.mark('stageReturn'); tracker.markAgentStage(ms); },
      onTitle: (ms) => { timeline.mark('titleDone'); tracker.markTitle(ms); },
      onAgentWake: (admissionSentAt) => tracker.markAgentWake(admissionSentAt),
      onDispatchSent: () => { timeline.mark('dispatchSend'); tracker.markModelStart(); },
      onTurnWork: (work) => tracker.markWork(work),
      onStalledRead: () => tracker.markStalledRead(),
      onDelivered: async (outcome) => {
        tracker.markFinal('delivered');
        if (outcome === 'stopped') stopped = true;
        await onDelivered?.(outcome);
      },
      ...(onDeferredTerminal
        ? {
            onDeferredTerminal: async () => {
              tracker.markFinal('deferred');
              await onDeferredTerminal();
            },
          }
        : {}),
    }, followUps, receipts));
    tracker.emit(stopped ? 'stopped' : 'returned', answerRelease?.record());
  } catch (error) {
    const kind = errorFacts(error).kind;
    tracker.emit('threw', answerRelease?.record(), attemptEndReason(error), knownErrorKind(kind) ? kind : 'unknown');
    throw error;
  }
}

/** Why an attempt ended without a final, as a log token. */
export function attemptEndReason(error: unknown): string {
  if (error instanceof AgentObservationYield) return 'observation_yield';
  if (error instanceof StateStoreUnavailable) return 'state_store_unavailable';
  if (error instanceof AgentReplyReadInterrupted) return 'reply_read_interrupted';
  if (error instanceof AgentPromptFailure) return error.recoveryRequired ? 'recovery_required' : 'agent_failure';
  return 'other';
}

/**
 * Start the Clef calls of a turn's judgment on its head's text, before its
 * fold. They write nothing and leave no usage record, so a judgment that
 * cannot adopt them drops them at no one's cost. The model classifier is a
 * provider call on the Agent's model and starts only where the judgment
 * meters it. Only a turn that may judge starts the calls: one with no
 * recorded basis, a model to run, and no command the host answers. A
 * routine command is told apart without the bot's address here, so any
 * `!routine` holds them back.
 */
export function startEarlyJudgment(
  turn: NormalizedSlackTurn,
  assignment: ResolvedAssignment,
  env: PlatformEnv | undefined,
): ClefCalls | undefined {
  if (turn.interactionIntent || turn.managementApprovalProposalId || assignment.modelUnavailable) return undefined;
  if (assignment.runtimeContract === 'chickpea-v1' && !resolvedAssignmentModel(assignment)) return undefined;
  if (slackTurnTypedByPerson(turn) && (parseMemoryCommand(turn.text) || /!routines?\b/i.test(turn.text))) {
    return undefined;
  }
  return startClefCalls(guaranteedInteractionContext(turn, assignment, turn.text), env);
}

/** What a turn's judgment reads, for `text`: the request as the turn frames it. */
function guaranteedInteractionContext(
  turn: NormalizedSlackTurn,
  assignment: ResolvedAssignment,
  text: string,
): SlackInteractionIntentContext & { guaranteed: true } {
  return {
    workspaceId: turn.workspaceId,
    channelId: turn.channelId,
    eventId: turn.eventId,
    text,
    source: turn.source,
    guaranteed: true,
    ...(turn.activeWorkAtAdmission === undefined
      ? {}
      : { activeWork: turn.activeWorkAtAdmission }),
    profileInstructions:
      'instructions' in assignment && typeof assignment.instructions === 'string'
        ? assignment.instructions
        : assignment.agent.instructions,
    requestedModel: resolvedAssignmentModel(assignment) ?? null,
  };
}

async function runTurnAttempt(
  turn: NormalizedSlackTurn,
  assignment: ResolvedAssignment,
  platformEnv: PlatformEnv | undefined,
  options: RunTurnOptions,
  followUps: readonly FoldedMessage[],
  receipts: readonly TurnReadReceipt[],
): Promise<void> {
  const timeline = options.turnLatency?.timeline;
  const failureLog = options.failureLog ?? new TurnFailureLog({
    turn, id: options.turnId ?? `msg:${turn.channelId}:${turn.messageTs}`,
    ...(options.runId && { runId: options.runId }), attempts: (options.runAttempt ?? 1) - 1,
    ...(options.runtimePlanDecision && { runtimePlan: options.runtimePlanDecision.runtimePlan }),
  }, options.flueDispatch);
  // The person's words across the request's messages, for every reader that
  // weighs what was asked rather than which message asked it.
  const requestText = followUps.length > 0 ? foldedRequestText(turn, followUps) : turn.text;
  const turnWorkspaceId = effectiveTurnSlackInstallationId(turn);
  const installationContext = options.installationContext ?? (
    options.client
      ? undefined
      : await resolveSlackInstallationExecutionContext(turnWorkspaceId, platformEnv, {
          ...(options.settingsStore ? { settings: options.settingsStore } : {}),
          conversation: turn.channelId,
        })
  );
  if (installationContext && installationContext.workspaceId !== turnWorkspaceId) {
    throw new SlackInstallationUnavailableError(turnWorkspaceId, 'execution_workspace_mismatch');
  }
  const client = installationContext?.client ?? options.client ?? (await getClient(platformEnv));
  const sharedAppReads = installationContext
    ? installationContext.sharedAppReads
    : sharesSlackAppReadBudget({ env: platformEnv, client });
  // A frozen assignment (from a thread snapshot) carries its model; otherwise
  // resolve it from the agent via policy.
  const resolvedModel = resolvedAssignmentModel(assignment);
  // A stored assignment may predate the cause. Only log a recognized value.
  const modelProblem = modelProblems.find(cause => cause === assignment.modelProblem);
  const localOnly = assignment.modelUnavailable || assignment.modelRoute?.payer === 'workspace-subscription' ||
    options.runtimePlanDecision?.runtimePlan.runtimeModelRoute?.source === 'native_engine';
  const discardPrediction = async () => {
    if (!options.turnId || !platformEnv?.ENGINE) return;
    const task = releaseAdmission(platformEnv, {
      id: options.turnId, turn, assignment,
      ...(options.runtimePlanDecision ? { runtimePlan: options.runtimePlanDecision.runtimePlan } : {}),
      ...(options.flueDispatch?.dispatchEnvelope ? { dispatchEnvelope: options.flueDispatch.dispatchEnvelope } : {}),
      earlyEngine: options.flueDispatch?.earlyEngine,
    }).catch(() => undefined);
    if (options.engineBackground) options.engineBackground(task);
    else await task;
  };
  const ledgerAuthority = options.executionAuthority === 'ledger';
  const commandAddress = {
    botUserId: installationContext?.botUserId,
    ...agentSlackAddress(assignment.agent),
  };
  const settingsStore = options.settingsStore ?? options.appStores?.settings;
  // env (SLACK_TAG_PUBLIC_URL) → stored slack.publicUrl (the origin the admin
  // pinned): on a button deploy nobody sets the env var, so without the stored
  // fallback the footer's "Configure" link would be dead.
  // Independent reads: in a thread runner the presentation is local and the
  // public URL comes from the runner's `begin` round trip.
  const [publicUrl, frozenPresentation] = await Promise.all([
    options.publicUrl !== undefined
      ? options.publicUrl ?? undefined
      : resolveSlackPublicUrl(platformEnv, settingsStore),
    options.presentationState && options.runId
      ? options.presentationState.getRunPresentation(options.runId)
      : undefined,
  ]);
  if (localOnly && (await import('../agents/engine-route.ts')).failureDelivered(frozenPresentation)) {
    try { await options.onDelivered?.('failed'); }
    finally { if (!options.replayTerminalResult) await failureLog.posted(); }
    return;
  }
  const agentAvatarUrl = agentAvatarUrlForPresentation(
    assignment.agent, publicUrl, agentAvatarInstallation(platformEnv),
  );
  const visibleOwner: SlackPresentationOwner | undefined =
    frozenPresentation?.schemaVersion === 3 ? frozenPresentation.owner : undefined;
  // The Agent's model until the reply shows a coding worker ran; then the
  // label also names the coding model (see `codingModel` below).
  const footerModelLabel = replyFooterModelLabel({
    agentModel: resolvedModel,
    codingWorkerRan: false,
  });
  const {
    agentName: visibleAgentName,
    agentAvatarUrl: visibleAgentAvatarUrl,
  } = turnReplySender(assignment, visibleOwner, agentAvatarUrl);
  // Once the Chickpea contract is active, the frozen Workspace default is the
  // only fallback for an unpinned Agent. Never reintroduce SLACK_TAG_MODEL (or
  // another implicit provider default) after admission failed to freeze one.
  // A web send uses the durable presentation below, including when no model was chosen.
  const webRepair = isWebConversationId(turn.channelId) && !turn.managementApprovalProposalId ? modelProblem : undefined;
  if (
    assignment.runtimeContract === 'chickpea-v1' && !resolvedModel &&
    !turn.managementApprovalProposalId && !webRepair
  ) {
    await discardPrediction();
    const repairPresenter = new WebClientPresenter(client, {
      channelId: turn.channelId,
      threadTs: turn.threadTs,
      agentName: visibleAgentName,
      ...(visibleAgentAvatarUrl ? { agentAvatarUrl: visibleAgentAvatarUrl } : {}),
      ...(visibleOwner ? { visibleOwner } : {}),
      agentId: assignment.agent.id,
      publicUrl,
      userId: turn.userId,
      workspaceId: turn.workspaceId,
      modelRepair: true,
    }, undefined, {
      deliverySafety: options.executionAuthority === 'ledger' ? 'ledger' : 'legacy',
      ...(options.onPublicMessageDelivered
        ? { onPublicDelivery: options.onPublicMessageDelivered }
        : {}),
    });
    const repairText = modelRepairReplyText(assignment.modelAttribution) ?? WORKSPACE_DEFAULT_MODEL_REPAIR_TEXT;
    await repairPresenter.deliverFinal(failureFinalText(turn, repairText), 'plain_text', 'error');
    try { await options.onDelivered?.(); }
    finally {
      if (!options.replayTerminalResult) failureLog.end({ stage: 'prepare', cause: modelProblem ?? 'model_connection_missing' }, 'posted');
    }
    await repairPresenter.markCanonicalPresentationFinalized();
    return;
  }
  // Exact `!routines` controls stay deterministic. All natural-language
  // schedule creation and editing reaches the interactive Flue Agent, where
  // agent-authoring decides placement and uses management proposals.
  // An ask's text is the asking Agent's message: only a person's message can
  // be a memory or schedule command. Admission refuses those for an ask too
  // (typedByPerson in processSlackEvent); this is the runtime's own gate. A
  // message that mentioned several Agents is one command, for the first. A
  // setup's wake is Chickpea's note.
  const typedByPerson = slackTurnTypedByPerson(turn);
  // The thread's own Agent, handed a teammate's answer: it may end the turn
  // silently, so its reply never streams before it is known.
  const handedBack = isHandedBackTurn(turn, assignment);
  if (typedByPerson && shouldHandleRoutineCommandTurn(turn, commandAddress)) {
    const { handleRoutineSlackRequest, routineResponseVisibility } = await import('../routines/commands.ts');
    const routineText = await handleRoutineSlackRequest(turn, platformEnv, {
      ...(installationContext ? { installationContext } : {}),
      assignment,
      ...(options.appStores
        ? {
            store: options.appStores.routines,
            config: options.appStores.config,
            identity: options.appStores.identity,
          }
        : {}),
    });
    if (routineText !== undefined) {
      await discardPrediction();
      const routinePresenter = new WebClientPresenter(client, {
        channelId: turn.channelId,
        threadTs: turn.threadTs,
        agentName: visibleAgentName,
        ...(visibleAgentAvatarUrl
          ? { agentAvatarUrl: visibleAgentAvatarUrl }
          : {}),
        ...(visibleOwner ? { visibleOwner } : {}),
        agentId: assignment.agent.id,
        ...(footerModelLabel === undefined ? {} : { modelLabel: footerModelLabel }),
        publicUrl,
        userId: turn.userId,
        workspaceId: turn.workspaceId,
      }, undefined, {
        ...(options.onPublicMessageDelivered
          ? { onPublicDelivery: options.onPublicMessageDelivered }
          : {}),
      });
      if (routineResponseVisibility(turn.text, turn.channelId, commandAddress) === 'requester') {
        await routinePresenter.deliverRequesterOnly(routineText, 'markdown');
      } else {
        await routinePresenter.deliverFinal(routineText, 'markdown');
      }
      await options.onDelivered?.();
      return;
    }
  }
  const memoryCommand = typedByPerson && isSlackMemoryCommand(
    turn.text, commandAddress, assignment.workspaceTurnKey, installationContext?.installationBotUserId,
  );
  const deterministicCommand = isDeterministicSlackCommand(turn, commandAddress, memoryCommand);
  // Delivery-only recovery replays the exact persisted answer. It must not
  // re-resolve current Agent memory (which could both block recovery
  // on a changed lease and unnecessarily touch live state).
  // A stopped turn that never dispatched ends without reading anything more,
  // and a replayed abort delivers only its stop note: neither needs memory.
  const stoppedBeforeDispatch = options.stopEnding?.beforeDispatch === true;
  const abortedReplay = options.stopEnding !== undefined &&
    options.flueDispatch?.flueSettlement?.outcome === 'aborted';
  // Local commands have no harness receipt. A long memory response can
  // still use the ordinary continuation messages on a subscription Agent.
  const hostCommand = Boolean(memoryCommand || turn.managementApprovalProposalId);
  const skipMemory = Boolean(webRepair) || hostCommand ||
    options.replayText !== undefined || stoppedBeforeDispatch || abortedReplay;
  let onNativeStarted = async (): Promise<void> => {};
  // A reply mentions its teammates live; each mention asks that Agent.
  const liveAgentHandles = assignment.workspaceTurnKey === undefined ? agentTeammateHandles(assignment) : undefined;
  const answerRelease = answerReleaseSetting(platformEnv, turn.channelId);
  const agentViewPresentation = options.presentationState && options.runId
    ? new SlackAgentViewPresentation({
        client,
        ...(assignment.workspaceTurnKey !== undefined && !hostCommand && { singleMessageOnly: true as const }),
        ...(liveAgentHandles ? { liveAgentHandles } : {}),
        state: options.presentationState,
        readGate: createSlackReadGate({
          state: options.appStores?.slackState ?? getSlackStateStore(platformEnv),
          workspaceId: turn.workspaceId,
          gated: sharedAppReads,
        }),
        runId: options.runId,
        runFencingToken: options.runFencingToken ?? 0,
        footer: {
          agentName: visibleAgentName,
          ...(footerModelLabel === undefined ? {} : { modelLabel: footerModelLabel }),
          agentId: assignment.agent.id,
          ...(publicUrl ? { publicUrl } : {}),
          // Set once the turn's memory is prepared, before any delivery.
          memoryItems: undefined,
        },
        cancelled: () => options.locallyStopped?.() === true,
        ...(answerRelease ? { attemptSignal: options.observationSignal } : {}),
        onNativeStarted: () => onNativeStarted(),
        ...(options.onSlackWrite
          ? { onStreamStarted: () => options.onSlackWrite?.('stream') }
          : {}),
        ...(options.onAnswerTextStreamed
          ? { onAnswerTextStreamed: options.onAnswerTextStreamed }
          : {}),
        ...(options.answerMarks ? { answerMarks: options.answerMarks } : {}),
        ...(timeline ? { timeline } : {}),
        ...(options.onAnswerVisible ? { onAnswerVisible: options.onAnswerVisible } : {}),
        ...(options.onTaskCardStreamed
          ? { onTaskCardStreamed: options.onTaskCardStreamed }
          : {}),
        ...(options.onTitle ? { onTitle: options.onTitle } : {}),
        ...(answerRelease ? { answerRelease } : {}),
        ...(options.onHostRelease ? { onHostRelease: options.onHostRelease } : {}),
      })
    : undefined;
  // A delegated coding task's progress shows in the working indicator.
  const codingProgress = createCodingTaskProgress();
  // The Work lifecycle is created after the first status (it reads the state
  // store); the presenter reaches it only when it delivers, which is later.
  let deliveryLifecycle: ShadowWorkLifecycle | undefined;
  /** The stopped ending is delivering its note: the Run settles cancelled. */
  let stoppedEnding = false;
  /** The turn is taking the stopped ending: whatever interrupts it is retried, never a failure. */
  let stopping = false;
  /**
   * The thread context of each message the reply posted, recorded in order
   * beside the rest of the turn and awaited before the turn is marked
   * delivered, so the thread's next turn reads it.
   */
  let publicDeliveries: Promise<void> = Promise.resolve();
  const recordPublicDelivery = options.onPublicMessageDelivered;
  const deliveryObserver: SlackDeliveryObserver = {
    beforeDelivery: async (input) => deliveryLifecycle?.beforeDelivery(input),
    afterDelivery: async (input) => {
      await deliveryLifecycle?.afterDelivery(
        stoppedEnding && input.outcome === 'delivered'
          ? { ...input, terminalDisposition: 'cancelled' }
          : input,
      );
    },
  };
  const presenter = new WebClientPresenter(client, {
    channelId: turn.channelId,
    threadTs: turn.threadTs,
    agentName: visibleAgentName,
    ...(visibleAgentAvatarUrl
      ? { agentAvatarUrl: visibleAgentAvatarUrl }
      : {}),
    ...(visibleOwner ? { visibleOwner } : {}),
    agentId: assignment.agent.id,
    ...(footerModelLabel === undefined ? {} : { modelLabel: footerModelLabel }),
    publicUrl,
    userId: turn.userId,
    workspaceId: turn.workspaceId,
  }, deliveryObserver, {
    deliverySafety: ledgerAuthority ? 'ledger' : 'legacy',
    statusDisplay: (update) => codingProgress.display(update),
    ...(liveAgentHandles ? { liveAgentHandles } : {}),
    ...(agentViewPresentation ? { agentViewPresentation } : {}),
    ...(frozenPresentation?.schemaVersion === 3
      ? { activityProjection: frozenPresentation.activityProjection }
      : {}),
    ...(frozenPresentation?.schemaVersion === 3 &&
        frozenPresentation.currentActivity?.operation.certainty === 'unknown'
      ? { activityMayBeVisible: true }
      : {}),
    ...(frozenPresentation?.schemaVersion === 3 &&
        options.presentationState?.reserveSlackActivityStatus &&
        options.presentationState.applySlackActivityStatusCooldown
      ? {
          activityStatusCoordinator: {
            reserve: async () => options.presentationState!.reserveSlackActivityStatus!(
              frozenPresentation.root.workspaceId,
            ),
            applyCooldown: async (retryAfterMs: number) =>
              options.presentationState!.applySlackActivityStatusCooldown!(
                frozenPresentation.root.workspaceId,
                retryAfterMs,
              ),
          },
        }
      : {}),
    ...(recordPublicDelivery
      ? {
          onPublicDelivery: (delivery: SlackPublicDelivery) => {
            publicDeliveries = publicDeliveries
              .then(() => recordPublicDelivery(delivery))
              .catch(() => console.warn('[chickpea] Slack public-context recording failed'));
          },
        }
      : {}),
    ...(options.answerMarks ? { answerMarks: options.answerMarks } : {}),
    ...(timeline ? { timeline } : {}),
    ...(options.onAnswerVisible ? { onAnswerVisible: options.onAnswerVisible } : {}),
  });
  const statusGeneration = options.turnId ?? `msg:${turn.channelId}:${turn.messageTs}`;
  const semanticActivityEnabled = frozenPresentation?.schemaVersion === 3
    ? frozenPresentation.currentActivity !== undefined
    : slackSemanticActivityStatusEnabled(platformEnv);
  const admittedVisibleStatus = frozenPresentation?.schemaVersion === 3 &&
      frozenPresentation.activityProjection.surface === 'assistant_status' &&
      frozenPresentation.activityProjection.state === 'visible' &&
      frozenPresentation.currentActivity?.operation.certainty === 'acknowledged'
    ? activityStatus(
        frozenPresentation.currentActivity.kind,
        frozenPresentation.currentActivity.action,
        frozenPresentation.currentActivity.object,
        frozenPresentation.currentActivity.family,
        frozenPresentation.currentActivity.phase,
      )
    : undefined;
  // Slack shows a custom assistant status only while the Agent Session is not
  // in native `processing`; the native indicator otherwise takes precedence.
  // A non-empty assistant status itself moves the session to processing, so
  // the custom status carries the session once it shows. Slack's native stop
  // control is absent while custom text shows, so a run that goes quiet (no
  // progress for five minutes) shows native processing again
  // (`showNativeIndicator`), and its next progress hands over again. Settle
  // below stays on agents.sessions.
  const semanticStatusCarriesSession = () => semanticActivityEnabled &&
    presenter.preferredActivitySurface() === 'assistant_status' &&
    !presenter.activityReceipt().unavailable;
  const pendingOpening = options.presentationState?.openingSettled;
  // Dispatch can overlap either opening. A pending admission send already
  // owns the surface, so only an unclaimed opening needs a runner write.
  const runnerOpening = !!pendingOpening || (options.turnLatency?.executor === 'runner' &&
    frozenPresentation?.schemaVersion === 3 && frozenPresentation.owner.kind !== 'agent_app' &&
    frozenPresentation.currentActivity?.operation.certainty === 'pending' &&
    frozenPresentation.activityProjection.surface === 'unselected' && semanticStatusCarriesSession());
  const admissionCarriesSession = (runnerOpening || admittedVisibleStatus !== undefined) &&
    frozenPresentation?.schemaVersion === 3 && frozenPresentation.agentSession.operation === undefined;
  /** Native processing shows and has not yet been handed to the custom status. */
  let nativeHeld = false;
  /** Native processing was handed to the custom status. */
  let nativeReleased = admissionCarriesSession;
  /**
   * The turn's status registration: while native processing is held, it
   * sends it again before Slack's hour runs out, and it stops at the
   * terminal (KTD6).
   */
  let nativeKeepalive: ReturnType<SlackStatusRegistry['registerTurn']> | undefined;
  // Turn start (in `beginVisibleWork`): Slack's native indicator first, the
  // fast write (about 0.4 s, against about 2 s for the custom status and its
  // bookkeeping); the custom status then replaces it (see
  // `handOverToCustomStatus`). A retry whose custom status is known visible
  // already carries the session and starts nothing: a native start would hide
  // that text. Otherwise the native start is made at most once per attempt:
  // one that fails is not retried, and the custom status (or its settle) is
  // what the turn shows instead.
  let nativeStart: Promise<void> | undefined;
  const startNativeIndicator = (): Promise<void> => {
    if (admittedVisibleStatus !== undefined || !agentViewPresentation) return Promise.resolve();
    const issued = Promise.withResolvers<void>();
    // True also for a retry whose earlier attempt started native processing
    // and stopped before its custom write, so that write hands over too. A
    // start whose outcome is unknown returns false: its custom writes do not
    // hand over, and may stay hidden until the turn settles (cosmetic).
    nativeStart = agentViewPresentation.beginAgentSessionProcessing(() => issued.resolve()).then((held) => {
      nativeHeld = held;
      if (held) options.onSlackWrite?.('agent_session');
    });
    nativeStart.catch(() => undefined);
    return Promise.race([issued.promise, nativeStart]);
  };
  /**
   * Hand the working indicator from native `processing` to the custom status
   * about to be written. Slack acknowledges a custom status written while the
   * session is in native processing but does not render it (seen live on
   * Violet, #198), so the session leaves native processing first; the custom
   * status then moves it back to processing, carried by the custom text.
   * Runs before each native-surface custom write made while native shows.
   */
  const handOverToCustomStatus = async (): Promise<void> => {
    if (!nativeHeld || !agentViewPresentation) return;
    // A keepalive in flight lands first, so the release is Slack's last word.
    await nativeKeepalive?.releaseNative();
    nativeHeld = false;
    nativeReleased = await agentViewPresentation.releaseNativeProcessing();
  };
  const showNativeAgain = async (): Promise<boolean> => agentViewPresentation !== undefined && (
    await agentViewPresentation.reassertNativeProcessing() ||
    (admissionCarriesSession && await agentViewPresentation.beginAgentSessionProcessing()));
  // Nothing custom is (or can be) visible after a hand-over: show Slack's
  // native indicator again. The next custom write hands over again.
  const beginNativeSessionFallback = async (): Promise<void> => {
    if (!nativeReleased || !agentViewPresentation) return;
    nativeReleased = false;
    if (await showNativeAgain()) {
      nativeHeld = true;
      nativeKeepalive?.holdNative(true);
      options.onSlackWrite?.('agent_session');
    }
  };
  const activityPresenter = {
    async setStatus(update: SlackStatusUpdate): Promise<boolean> {
      if (!semanticActivityEnabled) return false;
      if (pendingOpening) await pendingOpening;
      let activityWrite: Awaited<ReturnType<SlackAgentViewPresentation['beginActivity']>>;
      try {
        activityWrite = await agentViewPresentation?.beginActivity(
          update,
          presenter.preferredActivitySurface(),
        );
      } catch {
        // No Slack effect may precede its durable intent.
        return false;
      }
      if (frozenPresentation?.schemaVersion === 3 && !activityWrite) return false;
      if (activityWrite?.surface === 'assistant_status' && semanticStatusCarriesSession()) {
        await handOverToCustomStatus();
      }
      const succeeded = await presenter.setStatus(update, activityWrite);
      if (succeeded) options.onSlackWrite?.('activity_status');
      try {
        const receipt = presenter.activityReceipt();
        await agentViewPresentation?.recordActivityReceipt(
          activityWrite?.operationId,
          receipt.certainty,
          receipt.messageTs,
          receipt.unavailable,
        );
      } catch {
        // Slack may already have accepted the activity. Keep the presenter's
        // one-message coordinate and let durable repair reconcile the receipt.
        return false;
      }
      // Nothing custom is (or can be) visible: show Slack's native indicator.
      if (!succeeded && (!semanticStatusCarriesSession() ||
          !presenter.assistantStatusVisible())) {
        await beginNativeSessionFallback();
      }
      return succeeded;
    },
    refreshRetryable(): boolean {
      // A failed reservation or refresh preparation leaves the shown status
      // valid; a latched Slack rejection does not.
      return semanticStatusCarriesSession() && presenter.assistantStatusVisible();
    },
    async refreshStatus(update: SlackStatusUpdate): Promise<boolean> {
      if (!semanticActivityEnabled) return false;
      // Without a V3 activity record there is nothing to validate against:
      // reassert the phrase exactly as a fresh write would.
      let succeeded: boolean;
      // A refresh that brings the phrase back after a quiet stretch hands
      // over from native processing first, like any custom write.
      let handedOver = false;
      if (frozenPresentation?.schemaVersion !== 3) {
        handedOver = nativeHeld && semanticStatusCarriesSession();
        if (handedOver) await handOverToCustomStatus();
        succeeded = await presenter.setStatus(update);
      } else {
        if (!agentViewPresentation) return false;
        const durable = await agentViewPresentation.prepareActivityRefresh(update);
        if (!durable) return false;
        handedOver = nativeHeld && semanticStatusCarriesSession();
        if (handedOver) await handOverToCustomStatus();
        succeeded = await presenter.setStatus(update, durable);
      }
      if (succeeded) options.onSlackWrite?.('activity_status');
      // The quiet stretch let the custom status lapse: show native again.
      else if (handedOver) await beginNativeSessionFallback();
      return succeeded;
    },
    /**
     * The run went quiet: the status registry stopped refreshing the custom
     * status, so show Slack's native indicator, which carries the Stop
     * button. The next custom write hands over again (`handOverToCustomStatus`).
     */
    async showNativeIndicator(): Promise<boolean> {
      if (nativeHeld) return true;
      if (!(await showNativeAgain())) return false;
      nativeHeld = true;
      nativeReleased = false;
      nativeKeepalive?.holdNative(true);
      options.onSlackWrite?.('agent_session');
      return true;
    },
    /**
     * Native processing shows: send it again before Slack drops the session
     * (and its Stop button) at the hour (KTD6). It stays held, so the next
     * custom write releases it first (`handOverToCustomStatus`).
     */
    async keepNativeIndicator(): Promise<boolean> {
      if (!nativeHeld || !agentViewPresentation) return false;
      if (!(await agentViewPresentation.reassertNativeProcessing())) return false;
      nativeHeld = true;
      nativeReleased = false;
      options.onSlackWrite?.('agent_session');
      return true;
    },
  };
  const statusRegistry = options.statusRegistry ?? defaultSlackStatusRegistry;
  // A selected surface journals the first attempt, even across a lost receipt.
  const openingClaimed = options.turnLatency?.executor === 'runner' &&
    frozenPresentation?.schemaVersion === 3 && frozenPresentation.currentActivity !== undefined &&
    frozenPresentation.activityProjection.surface !== 'unselected';
  // A restart can lose the in-memory hand-off mark before attempt one.
  // The opening cannot be older than its presentation. Later attempts
  // still refresh immediately when they have no mark.
  const openingAt = options.turnLatency?.admissionStatusAt ??
    (options.runAttempt === 1 && options.turnLatency?.executor === 'runner'
      ? frozenPresentation?.createdAt : undefined);
  let admissionStatusAttempted = openingClaimed;
  /** Settles once the admitted activity's custom status landed or failed; none: settled. */
  let admittedStatusShown: Promise<unknown> = pendingOpening ?? Promise.resolve();
  /**
   * The turn's first Slack writes, which need only the client and the frozen
   * presentation: the native indicator, then the admitted pending activity as
   * the custom status, which takes over from it (the hand-over runs inside
   * that custom write).
   */
  const registerStatusTurn = (statusInstanceId: string) => {
    const registration = statusRegistry.registerTurn(statusInstanceId, activityPresenter, {
      generation: statusGeneration,
      ...(agentViewPresentation
        ? {
            midRunReply: createMidRunReplyHandler({
              presentation: agentViewPresentation,
              post: async (text) => {
                if (pendingOpening) await pendingOpening;
                return presenter.postMidRunReply(text);
              },
              onPosted: () => {
                options.onSlackWrite?.('midrun_reply');
                options.onMidRunReply?.();
              },
            }),
          }
        : {}),
      ...(frozenPresentation?.schemaVersion === 3
        ? {
            sessionGeneration: frozenPresentation.sessionGeneration,
            ownershipKey: [
              frozenPresentation.root.workspaceId,
              frozenPresentation.root.channelId,
              frozenPresentation.root.threadTs,
            ].join(':'),
            ...(admittedVisibleStatus ? { initialAppliedStatus: admittedVisibleStatus } : {}),
            // A stopped turn ends at once: nothing is refreshed, only cleared.
            // One the state store showed at this attempt's hand-off is fresh
            // enough for the registry's ordinary refresh.
            ...(admittedVisibleStatus && !stoppedBeforeDispatch &&
                !admissionStatusFresh(openingAt)
              ? { refreshInitialStatus: true }
              : {}),
          }
        : {}),
    });
    nativeKeepalive = registration;
    return registration;
  };
  const showAdmittedStatus = async (statusInstanceId: string) => {
    await nativeStart;
    const registered = registerStatusTurn(statusInstanceId);
    // Native processing shows from the start (sent now, or by an earlier
    // attempt): keep it alive until a custom status takes over.
    if (nativeHeld) registered.holdNative(false);
    if (!openingClaimed && frozenPresentation?.schemaVersion === 3 &&
        frozenPresentation.currentActivity?.operation.certainty === 'pending') {
      admissionStatusAttempted = true;
      const admitted = frozenPresentation.currentActivity;
      // Not awaited here: the turn reads while Slack takes it, and its first
      // visible write after those reads waits for it (`openingStatusShown`).
      admittedStatusShown = registered.setStatus(activityStatus(
        admitted.kind,
        admitted.action,
        admitted.object,
        admitted.family,
        admitted.phase,
      )).then(async shown => {
        // A refused intent never reached the presenter or its fallback.
        if (!shown && runnerOpening && !presenter.assistantStatusVisible()) await beginNativeSessionFallback();
      }).catch(() => {
        // The durable pending receipt remains repairable; status is cosmetic.
        console.warn('[chickpea] admitted Slack activity projection failed');
        return false;
      });
    }
    return registered;
  };
  const beginVisibleWork = async (statusInstanceId: string) => {
    await startNativeIndicator();
    return showAdmittedStatus(statusInstanceId);
  };
  // A frozen V3 presentation issues Slack's native indicator before the turn
  // reads anything else (classification, memory, plan, Work lifecycle): in a
  // thread runner each of those is a round trip to the state store. Those
  // reads start once the native call is issued, not acknowledged; the status
  // turn waits for the acknowledgement, hands the session over and issues the
  // admitted activity as the custom status, and is awaited where it is first
  // used. What it shows is the admission's own pending activity, whatever the
  // turn decides later. Observed activity is routed by the Agent instance,
  // known once the plan is frozen; nothing is observed before dispatch.
  // A stopped turn that never dispatched shows nothing new: its status turn
  // only lets the stopped ending clear what an earlier attempt showed.
  const earlyStatusInstanceId = options.runtimePlanDecision?.instanceId ??
    options.continuityKey ??
    slackAgentThreadKey(turn, assignment);
  let earlyStatusWork:
    | ReturnType<typeof showAdmittedStatus>
    | ReturnType<typeof registerStatusTurn>
    | undefined;
  if (frozenPresentation?.schemaVersion === 3) {
    if (stoppedBeforeDispatch) {
      earlyStatusWork = registerStatusTurn(earlyStatusInstanceId);
    } else {
      if (!runnerOpening) await startNativeIndicator();
      earlyStatusWork = showAdmittedStatus(earlyStatusInstanceId);
    }
  }
  // Once the plan is frozen it is durable and names the thread's Agent
  // instance, which may then be addressed: waking it lets its activation
  // overlap the rest of this preparation instead of delaying its staging. A
  // turn already judged react_only never stages. A failed wake is ignored:
  // staging activates the object itself. Admission's wake of the same
  // instance came first, so it stands, and is the one the lead counts from.
  const wakeAgentObject = (instanceId: string): void => {
    if (turn.interactionIntent?.disposition === 'react_only') return;
    if (options.admissionAgentWake?.instanceId === instanceId) {
      options.onAgentWake?.(options.admissionAgentWake.sentAt);
      return;
    }
    const wake = options.wakeAgentObject ?? (isCloudflareTarget()
      ? (id: string) => wakeSlackAgentObject(platformEnv, CHICKPEA_SLACK_AGENT_BINDING, id, options.turnId)
      : undefined);
    if (!wake) return;
    options.onAgentWake?.();
    void Promise.resolve().then(() => wake(instanceId)).catch(() => undefined);
  };
  // A failed chat check also withdraws permission for a generic repair.
  // A later check must not revive this attempt on a changed conversation.
  let chatWithdrawn = false;
  const confirmWorkspaceChat: NonNullable<SlackInstallationExecutionContext['confirmWebTurn']> = async expected => {
    if (chatWithdrawn) return false;
    try {
      if (expected?.actorMembershipId && await installationContext?.confirmWebTurn?.(expected) === true) {
        return !chatWithdrawn;
      }
    } catch { /* an unavailable chat cannot receive a reply */ }
    chatWithdrawn = true;
    return false;
  };
  const checkWorkspaceNotice = async () => {
    if (assignment.workspaceTurnKey === undefined || !isWebConversationId(turn.channelId)) return;
    if (!await confirmWorkspaceChat(webTurnSubject(turn, assignment.agentId))) {
      throw new AgentPromptFailure('agent', 500, true);
    }
  };
  const prepareTurn = async () => {
    const memory = skipMemory
      ? undefined
      : prepareMemoryTurn({
          turn,
          assignment,
          platformEnv,
          client,
          ...(installationContext
            ? { botToken: installationContext.botToken, botUserId: installationContext.botUserId }
            : {}),
          ...(options.appStores
            ? {
                dependencies: {
                  config: options.appStores.config,
                  identity: options.appStores.identity,
                  state: options.appStores.memory,
                },
              }
            : {}),
        });
    // The plan's reads do not need the memory; only its compilation does.
    // `Promise.all` below reports a memory failure; the epoch derived from it
    // is only awaited once the plan's reads finish, so mark it handled here or
    // an early memory rejection would be unhandled meanwhile. If the freeze
    // fails first, memory preparation finishes in the background unused:
    // harmless, because nothing is persisted without the epoch.
    const memoryEpoch = memory?.then((value) => {
      timeline?.mark('memory');
      return value.memoryEpoch;
    });
    memoryEpoch?.catch(() => undefined);
    const held = options.runtimePlanDecision?.runtimePlan;
    // A held Slack plan cannot move into a web chat, or a web plan out of its owner's chat.
    const wrongChat = held?.installation && held.modelRoute?.payer === 'workspace-subscription' &&
      (isWebConversationId(turn.channelId) || isWebConversationId(held.conversation.channelId)) &&
      (held.conversation.channelId !== turn.channelId || held.conversation.workspaceId !== turn.workspaceId ||
        !held.actorMembershipId || held.actorMembershipId !== turn.actorMembershipId || held.agentId !== assignment.agentId);
    const checkHeldRoute = async () => {
      if (!held || skipMemory || options.flueDispatch?.flueSettlement) return;
      if (wrongChat || retiredPlan(held) || (!held.modelRoute && held.runtimeModelRoute?.source === 'native_engine')) {
        return { modelRepairText: agentFailureTextIn(turn.channelId) };
      }
      if (!assignment.modelUnavailable) {
        if (!held.modelRoute && !/^(anthropic|openai)\//.test(held.model)) return;
        const { resolveModelRoute } = await import('../config/model-routing.ts');
        if (held.modelRoute?.payer === 'workspace-subscription') {
          const { loadEngineModels } = await import('../model-catalog/refresh.ts');
          await loadEngineModels(settingsStore ?? getSettingsStore(platformEnv), platformEnv);
        }
        const route = await resolveModelRoute(held.model, options.appStores?.config ?? getConfigStore(platformEnv),
          platformEnv, held.modelRoute, undefined, turn);
        if (route && (held.modelRoute || route.harness === 'standard')) return;
      }
      return {
        modelRepairText: modelRepairReplyText(held.modelAttribution ?? assignment.modelAttribution) ?? agentFailureTextIn(turn.channelId),
      };
    };
    // A workspace session has no Flue incarnation, continuation or envelope.
    // Keep its plan separate, including on a mixed-version or interrupted job.
    const pinned = assignment.workspaceTurnKey !== undefined;
    let workspace: Awaited<ReturnType<typeof resumeWorkspaceTurn>> | undefined;
    if (pinned && !skipMemory && platformEnv && memoryEpoch && options.runId && options.turnId &&
        !held && !options.flueDispatch?.dispatchEnvelope && !options.flueDispatch?.dispatchReceipt &&
        !options.flueDispatch?.flueSettlement) {
      const stopped = async () => options.locallyStopped?.() === true || await options.workspaceStopRecorded?.() === true;
      workspace = await resumeWorkspaceTurn({
        env: platformEnv, assignment, turn, memoryEpoch: await memoryEpoch,
        confirmWebTurn: confirmWorkspaceChat,
      }, stopped).catch(() => undefined);
      if (chatWithdrawn) throw new AgentPromptFailure('agent', 500, true);
    }
    const [preparedMemory, frozen] = await Promise.all([
      memory,
      pinned && !skipMemory
        ? workspace ? undefined : { modelRepairText: agentFailureTextIn(turn.channelId) }
        : !options.runtimePlanDecision && memoryEpoch && resolvedModel
        ? freezeRuntimePlanForTurn({
            turn,
            requestText,
            assignment,
            platformEnv,
            memoryEpoch,
            ...(settingsStore ? { settingsStore } : {}),
            ...(options.appStores?.config ? { configStore: options.appStores.config } : {}),
            ...(options.onRuntimePlan ? { persist: options.onRuntimePlan } : {}),
            ...(options.getBoundRuntimePlan
              ? { getBoundRuntimePlan: options.getBoundRuntimePlan }
              : {}),
          }).then((frozen) => {
            timeline?.mark('planFreeze');
            wakeAgentObject(frozen.decision.instanceId);
            return frozen;
          }).catch(async (error: unknown) => {
            // A model that needs repair ends the turn with its reply, below;
            // a retry could not change that.
            if (error instanceof (await import('../agents/engine-route.ts')).EngineReplyRefused) {
              return { modelRepairText: agentFailureTextIn(turn.channelId) };
            }
            if (!(error instanceof RuntimeModelReadinessError) || error.transient) throw error;
            const modelRepairText = modelRepairReplyText(assignment.modelAttribution);
            if (modelRepairText) return { modelRepairText, modelRepairError: error };
            if (error instanceof (await import('../config/installation-model-access.ts')).ModelRouteUnavailableError) {
              return { modelRepairText: agentFailureTextIn(turn.channelId) };
            }
            throw error;
          })
        : webRepair
          ? { modelRepairText: modelRepairReplyText(assignment.modelAttribution) ?? WORKSPACE_DEFAULT_MODEL_REPAIR_TEXT }
          : checkHeldRoute(),
    ]);
    const conversationKey = preparedMemory?.conversationKey ?? slackAgentThreadKey(turn, assignment);
    const agentConversationKey = options.continuityKey ?? conversationKey;
    if (frozen && 'modelRepairText' in frozen) {
      return {
        preparedMemory,
        conversationKey,
        agentConversationKey,
        workspace: undefined,
        runtimePlanDecision: undefined,
        sandboxUnavailableFallback: false,
        workLifecycle: undefined,
        modelRepairText: frozen.modelRepairText,
        modelRepairError: 'modelRepairError' in frozen ? frozen.modelRepairError : undefined,
      };
    }
    const runtimePlanDecision = frozen?.decision ?? options.runtimePlanDecision;
    const sandboxUnavailableFallback = frozen?.unavailableFallback ?? false;
    const workLifecycle = options.runId && options.replayText === undefined && resolvedModel &&
        !stoppedBeforeDispatch
      ? await createSlackShadowLifecycle({
          runId: options.runId,
          attemptNumber: options.runAttempt ?? 1,
          ...(options.runFencingToken === undefined
            ? {}
            : { fencingToken: options.runFencingToken }),
          assignment,
          canonicalModel: resolvedModel,
          // Only a frozen plan names a Flue instance, and only its recording
          // store freezes one. A turn without one (an approval, a memory
          // command) runs in the host and references none: a reference
          // made up from its thread key would name an object that never
          // existed, which a census counts as residue it cannot erase.
          ...(runtimePlanDecision
            ? { flueInstanceRef: opaqueId('flueinstance', runtimePlanDecision.instanceId) }
            : {}),
          subscription: pinned || runtimePlanDecision?.runtimePlan.runtimeModelRoute?.source === 'native_engine',
          platformEnv,
          ...(options.workStore ? { workStore: options.workStore } : {}),
          ...(settingsStore ? { settingsStore } : {}),
          mode: ledgerAuthority ? 'enforce' : 'observe',
          resumeSettled: !ledgerAuthority && options.flueDispatch?.flueSettlement !== undefined,
        })
      : undefined;
    return {
      preparedMemory,
      conversationKey,
      agentConversationKey,
      workspace,
      runtimePlanDecision,
      sandboxUnavailableFallback,
      workLifecycle,
      modelRepairText: undefined,
      modelRepairError: undefined,
    };
  };
  let earlyStatusTurn: ReturnType<typeof registerStatusTurn> | undefined;
  let prepared: Awaited<ReturnType<typeof prepareTurn>>;
  // The judgment and the memory → plan → Work lifecycle chain read
  // independent state; each chain keeps its own writes in order. A retry
  // restores its recorded basis on `turn.interactionIntent` and judges nothing.
  const judgment = deterministicCommand || turn.interactionIntent || stoppedBeforeDispatch
    ? undefined
    : judgeGuaranteedInteraction(guaranteedInteractionContext(turn, assignment, requestText), {
        localOnly: !!localOnly,
        // A queued turn's admission route may predate a connection change. Use the runner's batch.
        env: platformEnv,
        ...(settingsStore ? { settings: settingsStore } : {}),
        ...(options.turnId ? { turnJobId: options.turnId } : {}),
        ...(options.earlyJudgment ? { early: options.earlyJudgment } : {}),
        record: async (intent) => {
          turn.interactionIntent = intent;
          await options.onInteractionIntent?.(intent);
        },
        meter: (classification) => recordExplicitInteractionClassifierUsage({
          turn,
          assignment,
          classification,
          requestedModel: resolvedModel ?? null,
          platformEnv,
          options,
        }),
      });
  if (timeline && judgment) {
    void judgment.managementLikely.then(() => timeline.mark('managementJudgment'), () => undefined);
    void judgment.basis.then(() => timeline.mark('judgmentBasis'), () => undefined);
    void judgment.settled.then(trace => { timeline.awaitedClassifier = trace.recordedBy === 'model'; });
  }
  const preparing = prepareTurn();
  const turnConfig = () => options.appStores?.config ?? getConfigStore(platformEnv);
  /** The Add key card for setups this turn issued; never fails the delivered reply. */
  const deliverTurnKeyCard = async () => {
    try {
      const { deliverHostKeyCard } = await import('./key-form.ts');
      await deliverHostKeyCard({
        turn,
        assignment,
        turnJobId: options.turnId ?? `msg:${turn.channelId}:${turn.messageTs}`,
        state: options.appStores?.slackState ?? getSlackStateStore(platformEnv),
        management: options.appStores?.management ?? getManagementStore(platformEnv),
        config: turnConfig(),
        messenger: { post: (rendered) => presenter.postSurfaceMessage(rendered) },
      });
    } catch {
      console.warn('[chickpea] Slack Add key card was not posted');
    }
  };
  /**
   * An approval's receipt, once the turn that carries on from it is queued
   * when it has one: that turn tests the changed connections or takes their
   * next setup step, so the receipt leaves those to it. Queued before the
   * receipt posts, it runs after this turn in the thread's queue.
   */
  const deliverApprovalReceipt = async (approval: Extract<HostSlackManagementApprovalResult, { kind: 'message' }>) => {
    const { continuation } = approval;
    const continued = continuation && options.admitSetupWake &&
        await options.admitSetupWake(continuation.wake).catch(() => {
          console.warn('[chickpea:management] the turn after an approval was not queued; its receipt stands alone');
          return 'refused' as const;
        }) === 'queued'
      ? continuation
      : undefined;
    await statusTurn.prepareFinal();
    await presenter.deliverFinal(continued?.text ?? approval.text, 'markdown');
    if (!continued?.withholdKeyCard) await deliverTurnKeyCard();
  };
  /** The thread record is Chickpea's contract's, and only when no hand-off's context stands in. */
  const threadRecordFor = (frozenHandoff: readonly SlackPublicHandoffMessage[]) =>
    assignment.runtimeContract === 'chickpea-v1' && frozenHandoff.length === 0 ? turnConfig() : undefined;
  const readThread = async (threadRecord: ReturnType<typeof turnConfig> | undefined) => hydrateTurnSlackContext({
    ...(timeline ? { timeline } : {}),
    client,
    turn,
    ...(installationContext ? { botUserId: installationContext.botUserId } : {}),
    ...await siblingAgents(assignment, installationContext, turnConfig(), turn.workspaceId),
    sharedAppReads,
    state: options.appStores?.slackState ?? getSlackStateStore(platformEnv),
    ...(threadRecord ? { record: threadRecord } : {}),
    followUps,
  }).then(context => {
    timeline?.mark('history');
    return context;
  });
  // The thread's messages wait for neither the memory nor the plan: only a
  // hand-off's context, which comes from the assignment, can stand in for
  // them. A turn that may dispatch reads them beside its preparation, once
  // the native indicator is issued; one that then does not (judged
  // react_only, a model to repair) drops what it read.
  const earlyThreadRead = !stoppedBeforeDispatch && !deterministicCommand &&
      turn.interactionIntent?.disposition !== 'react_only' && !assignment.handoffContext?.length &&
      !options.runtimePlanDecision?.runtimePlan.handoffContext?.length
    ? readThread(threadRecordFor([]))
    : undefined;
  const earlyThreadReadSettled = earlyThreadRead?.catch(() => undefined);
  try {
    const [visible, preparation] = await Promise.allSettled([
      earlyStatusWork,
      preparing,
    ]);
    if (visible.status === 'rejected') throw visible.reason;
    earlyStatusTurn = visible.value;
    if (preparation.status === 'rejected') throw preparation.reason;
    prepared = preparation.value;
  } catch (error) {
    // Only the status turn is open yet. Like any failed V3 attempt, it keeps
    // the admitted activity visible for the next attempt.
    await admittedStatusShown;
    earlyStatusTurn?.close();
    await judgment?.settled;
    await earlyThreadReadSettled;
    throw error;
  }
  const {
    preparedMemory,
    agentConversationKey,
    workspace,
    runtimePlanDecision,
    sandboxUnavailableFallback,
    workLifecycle,
    modelRepairText,
  } = prepared;
  deliveryLifecycle = workLifecycle;
  if (runtimePlanDecision) failureLog.plan = runtimePlanDecision.runtimePlan;
  const engineRoute = runtimePlanDecision?.runtimePlan.runtimeModelRoute;
  const reviewRunId = options.runId ?? options.turnId;
  // Asked now so the answer overlaps the context reads; awaited where the Agent is prompted.
  const reviewStarting = reviewRunId !== undefined && runtimePlanDecision &&
      options.replayText === undefined && !stoppedBeforeDispatch
    ? startRunReview(platformEnv, {
        surface: RUN_REVIEW_SURFACES[slackConversationKind(turn)],
        // Fails closed: a Channel or group DM is copied only once admission read it unshared.
        sharedChannel: slackConversationKind(turn) === 'im'
          ? turn.sharedChannel === true
          : turn.sharedChannel !== false,
        grantsWebsiteLogins: runGrantsWebsiteLogins(runtimePlanDecision.runtimePlan, assignment.agent.websiteLogins),
        ...(runtimePlanDecision.runtimePlan.websiteLogins
          ? { planWebsiteLogins: runtimePlanDecision.runtimePlan.websiteLogins }
          : {}),
        ...(options.turnId ? { turnJobId: options.turnId } : {}),
        settings: () => settingsStore ?? getSettingsStore(platformEnv),
        ...(options.runReviewSettings ? { prefetched: options.runReviewSettings } : {}),
      })
    : undefined;
  if (preparedMemory) presenter.setMemoryFooterItems(preparedMemory.footerItems);
  agentViewPresentation?.setFooterMemoryItems(preparedMemory?.footerItems);
  const statusInstanceId = runtimePlanDecision?.instanceId ?? agentConversationKey;
  earlyStatusTurn?.rebind(statusInstanceId);
  const statusTurn = earlyStatusTurn ?? (stoppedBeforeDispatch
    ? registerStatusTurn(statusInstanceId)
    : await beginVisibleWork(statusInstanceId));
  // A reattached turn showed it on its first attempt.
  const readingFollowUps = followUps.length > 0 && !options.flueDispatch?.dispatchReceipt;
  // The turn's opening status writes, in order: the admitted activity, then
  // the follow-ups it reads. The lease check, the context read and the
  // judgment overlap them. The registry serializes status updates and the clear.
  const openingStatusShown = readingFollowUps
    ? admittedStatusShown.then(() =>
        statusTurn.setStatus(foldActivityStatus(followUps, 'start')).catch(() => false))
    : admittedStatusShown;
  let joinTitle: (() => Promise<void>) | undefined;
  // Once per turn; a failed hint never holds back the task's progress.
  let codingTaskSignalled = false;
  const signalCodingTaskStarted = async () => {
    if (codingTaskSignalled || !options.onCodingTaskStarted) return;
    codingTaskSignalled = true;
    try {
      await options.onCodingTaskStarted();
    } catch (error) {
      console.warn(
        `[chickpea] coding active-work hint skipped: ${errorKind(error)}`,
      );
    }
  };
  let terminalStatusFinished = false;
  let yielded = false;
  /** Labels the model sent after a Clef `work` basis, adopted while the run is under way. */
  let latePlan: Promise<void> | undefined;
  const finishStatus = async (result: 'answer' | 'failure'): Promise<void> => {
    // Close the sink first. Agent observations are relayed best-effort from a
    // different Cloudflare isolate and may still arrive after settlement
    // resolves; removing this generation makes its late relays no-ops even if
    // another turn has already registered under the same conversation key.
    // The normal clear is awaited so it reaches Slack before the Worker turn
    // settles. If an active status write lands after it, the registry issues a
    // second best-effort clear without blocking the final response.
    // A custom status write landing after the session settles would move the
    // session back to processing (a non-empty assistant status carries it),
    // so let the one write that may be in flight land first.
    await statusTurn.drain();
    await agentViewPresentation?.settleAgentSession(result);
    await statusTurn.finish(async (late) => {
      if (frozenPresentation?.schemaVersion !== 3 || !agentViewPresentation) {
        await presenter.clearStatus(late);
        return;
      }
      const cleanup = await agentViewPresentation.prepareActivityCleanup();
      if (cleanup.kind === 'already_cleared') {
        // An in-flight native write may have landed after the acknowledged
        // durable cleanup. Re-clear the transport without rewriting receipts.
        if (late && cleanup.surface === 'assistant_status') {
          await presenter.clearStatus(true);
        }
        return;
      }
      if (cleanup.kind !== 'prepared') return;
      const certainty = await presenter.clearStatus(late);
      await agentViewPresentation.recordActivityCleanupReceipt(
        cleanup.operationId,
        certainty,
      );
    });
    await agentViewPresentation?.settleLifecycle();
    terminalStatusFinished = true;
  };
  /**
   * The run's write steps, from its own stream (docs/design/run-steps.md).
   * The tracker's module loads at the turn's first use, as the routine path
   * loads it, so Worker startup does not; a turn whose load fails keeps no
   * steps. A replayed settlement has no stream: its steps are read once from
   * the settled history, from when the turn starts, and dropped if the read
   * fails or is not back when the terminal is written.
   */
  let stepsTracker: RoutineSideEffectTracker | undefined;
  const stepsModule = import('../routines/side-effects.ts').catch(() => undefined);
  const replaying = options.flueDispatch?.flueSettlement !== undefined;
  const replayReceipt = replaying ? options.flueDispatch?.dispatchReceipt : undefined;
  const replayInstanceId = options.flueDispatch?.dispatchEnvelope?.instanceId;
  /** The run's settled history, read at most once for its steps and its review copy. */
  let historyRead: ReturnType<typeof readAgentHistoryBounded> | undefined;
  const readHistory = replayInstanceId === undefined
    ? undefined
    : () => (historyRead ??= readAgentHistoryBounded(platformEnv, replayInstanceId, RUN_REVIEW_HISTORY_MESSAGES));
  if (replayReceipt && readHistory && runtimePlanDecision) {
    const { runtimePlan } = runtimePlanDecision;
    void Promise.all([stepsModule, readHistory()])
      .then(([tracking, snapshot]) => {
        if (!tracking || !snapshot) return;
        const tracker = new tracking.RoutineSideEffectTracker(replayReceipt.submissionId, runtimePlan);
        tracker.observeHistory(snapshot);
        stepsTracker = tracker;
      })
      .catch(() => undefined);
  }
  let workspaceUsagePending = false;
  let workspaceBillingRunId: string | undefined;
  let usageRecorder: InteractiveUsageRecorder | undefined;
  /** The answer's usage terminal, written while the reply is delivered. */
  let usageRecording: Promise<void> | undefined;
  const usageRecordingEnabled = options.usageRecordingEnabled ??
    usageRuntimeRecordingEnabled(platformEnv);
  const openUsageRecorder = async (): Promise<void> => {
    usageRecorder = new InteractiveUsageRecorder({
      turn,
      assignment,
      requestedModel: resolvedModel ?? null,
      ...(workspace ? { engine: 'antigravity' as const } : engineRoute?.source === 'native_engine' ? { engine: engineRoute.engine } : {}),
      operationId: statusGeneration,
      executionId: workspace ? `exec:${statusGeneration}:antigravity` : options.usageExecutionId ?? `exec:${statusGeneration}:1`,
      store: options.usageStore ?? options.appStores?.usage ?? getUsageStore(platformEnv),
      ...(options.flueDispatch?.flueSettlement
        ? { replaySettlementAt: options.flueDispatch.flueSettlement.settledAt } : {}),
      billingRunId: () => workspace ? workspaceBillingRunId :
        options.flueDispatch?.dispatchReceipt?.submissionId ?? options.flueDispatch?.earlySubmissionId,
      runSteps: () => stepsTracker?.steps(),
      ...(options.runId ? { runId: options.runId } : {}),
      ...(platformEnv ? { platformEnv } : {}),
      ...(options.usageWriteBudgetMs === undefined
        ? {}
        : { writeBudgetMs: options.usageWriteBudgetMs }),
      ...(options.onUsagePersistence
        ? { onPersistence: options.onUsagePersistence }
        : {}),
    });
    await usageRecorder.admit();
  };
  let interactionProgress: SlackInteractionProgress = {
    ...options.interactionProgress,
  };
  let workAcknowledgment: SlackReactionReceipt | undefined =
    interactionProgress.acknowledgment
      ? {
          name: interactionProgress.acknowledgment.name,
          created: interactionProgress.acknowledgment.created,
        }
      : undefined;
  let workChecklistTs = interactionProgress.checklist?.messageTs;
  const triggerCoordinate = {
    channelId: turn.channelId,
    messageTs: turn.reactionTargetTs ?? turn.messageTs,
  };
  const recordInteractionProgress = async (
    patch: SlackInteractionProgressPatch,
  ): Promise<void> => {
    interactionProgress = {
      ...interactionProgress,
      ...(patch.acknowledgment
        ? {
            acknowledgment: {
              ...interactionProgress.acknowledgment,
              ...patch.acknowledgment,
            },
          }
        : {}),
      ...(patch.checklist
        ? {
            checklist: {
              ...interactionProgress.checklist,
              ...patch.checklist,
            },
          }
        : {}),
    };
    await options.onInteractionProgress?.(patch);
  };
  /**
   * Remove the turn's receipt: its work acknowledgment, or the 👀 admission
   * added because the message arrived mid-run (KTD9). Only a receipt recorded
   * as Chickpea's own is removed, and only on the message it names, because
   * `reactions.remove` is not scoped to the code path that added it.
   */
  const removeWorkAcknowledgment = async (): Promise<void> => {
    const persisted = interactionProgress.acknowledgment;
    if (!workAcknowledgment?.created || !persisted || persisted.cleanup === 'done') return;
    try {
      await removeSlackReceipt(client, persisted);
      workAcknowledgment = undefined;
      await recordInteractionProgress({
        acknowledgment: { ...persisted, created: true, cleanup: 'done' },
      });
    } catch {
      console.warn('[chickpea] Slack work acknowledgment cleanup failed');
    }
  };
  /**
   * The run reads these messages now, so each 👀 becomes 👍; the state
   * store recorded each swap owed when it gave them to this turn. The head's
   * receipt is this turn's own; a member's is recorded on its row, whose
   * settlement or stop removes it. The swaps run at once, so the model is
   * called two Slack round trips later however many messages the turn read.
   * Best effort: a swap that fails stays owed, and the removal takes off
   * both emoji.
   */
  const swapReadReceipts = async (read: readonly TurnReadReceipt[]): Promise<void> => {
    await Promise.all(read.map(async ({ turnJobId, receipt }) => {
      const own = turnJobId === options.turnId;
      if (!own && !options.recordFollowUpProgress) return;
      if (own && interactionProgress.acknowledgment) {
        interactionProgress = {
          ...interactionProgress,
          acknowledgment: { ...interactionProgress.acknowledgment, read: 'owed' },
        };
      }
      try {
        const acknowledgment = await swapReceiptForRead(client, receipt);
        options.onSlackWrite?.('reaction');
        options.onRead?.();
        if (own) {
          workAcknowledgment = { name: acknowledgment.name, created: true };
          await recordInteractionProgress({ acknowledgment });
        } else {
          await options.recordFollowUpProgress?.(turnJobId, { acknowledgment });
        }
      } catch {
        console.warn('[chickpea] a mid-run reaction was not swapped for a read one');
      }
    }));
  };
  /**
   * A reaction answer that is the receipt's own emoji on the receipt's own
   * message (the classifier's `seen` on a message admission gave 👀) is the
   * turn's output now: the finish keeps it instead of removing the answer.
   */
  const keepAcknowledgmentAsAnswer = async (
    delivered: SlackReactionReceipt,
    coordinate: { channelId: string; messageTs: string },
  ): Promise<void> => {
    const persisted = interactionProgress.acknowledgment;
    if (!workAcknowledgment?.created || !persisted || persisted.cleanup === 'done' ||
        persisted.name !== delivered.name || persisted.channelId !== coordinate.channelId ||
        persisted.messageTs !== coordinate.messageTs) return;
    workAcknowledgment = undefined;
    await recordInteractionProgress({ acknowledgment: { ...persisted, cleanup: 'done' } });
  };
  /** What a hosted run review copies, filled in as the turn learns it. */
  const review: SlackRunReview = readHistory ? { readHistory } : {};
  const finishReview = async (outcome: RunReviewOutcome | undefined): Promise<void> => {
    if (review.session && outcome && reviewRunId !== undefined) {
      await review.session.finish(
        slackRunReviewEnding(turn, reviewRunId, assignment.agent.id, options, platformEnv, review, outcome),
      );
    }
  };
  /**
   * `reviewOutcome` differs from `outcome` only for the two Agent endings
   * that report none to `onDelivered`; the copy is made last, after every
   * Slack write.
   */
  const finishDelivery = async (
    outcome?: 'succeeded' | 'no_op' | 'failed' | 'stopped',
    reviewOutcome: RunReviewOutcome | undefined = outcome,
    onFailure?: () => void | Promise<void>,
  ): Promise<void> => {
    await usageRecording;
    await publicDeliveries;
    // Delivery gets its durable tombstone before the best-effort repair so a
    // slow reporting backend can never make Slack retry already-delivered work.
    // A rejected tombstone cannot undo a posted failure or replace its original cause.
    try { await options.onDelivered?.(outcome); }
    finally {
      // Only the relay knows whether replaying its recovery notice ends the attempt.
      if (!options.replayTerminalResult && onFailure) await onFailure();
    }
    await presenter.markCanonicalPresentationFinalized();
    await usageRecorder?.repairAfterDelivery();
    const intent = turn.interactionIntent;
    const checklist = intent?.disposition === 'work' ? intent.checklist : undefined;
    if (workChecklistTs && checklist &&
        !interactionProgress.checklist?.supersededByNative) {
      try {
        await presenter.updateWorkChecklist(workChecklistTs, checklist, true);
        const checklistProgress = interactionProgress.checklist;
        if (checklistProgress) {
          await recordInteractionProgress({
            checklist: { ...checklistProgress, cleanup: 'done' },
          });
        }
      } catch {
        console.warn('[chickpea] Slack work checklist finalization failed');
      }
    }
    await removeWorkAcknowledgment();
    await finishReview(reviewOutcome);
  };
  onNativeStarted = async (): Promise<void> => {
    if (!workChecklistTs || !interactionProgress.checklist ||
        interactionProgress.checklist.cleanup === 'done') return;
    const checklist = {
      ...interactionProgress.checklist,
      supersededByNative: true,
    };
    await recordInteractionProgress({ checklist });
    try {
      await presenter.deleteWorkChecklist(workChecklistTs);
      await recordInteractionProgress({ checklist: { ...checklist, cleanup: 'done' } });
      workChecklistTs = undefined;
    } catch {
      console.warn('[chickpea] legacy checklist cleanup will retry after native start');
    }
  };

  /**
   * The stopped ending (KTD3): one stop note, posted as the thread's Agent
   * like a final (sealing an open stream after its partial answer), then the
   * Agent Session settles `active`, the status clears and Chickpea's 👀
   * receipt goes, through the ordinary delivery finish. No failure text, and
   * no replayed pull-request answer: what already happened is in the note.
   */
  const endStopped = async (facts: SlackStopNoteFacts, alreadySettled = false): Promise<void> => {
    stoppedEnding = true;
    await agentViewPresentation?.recordExecutionStopped().catch(() => {
      console.warn('[chickpea] stopped Slack plan rows could not be recorded');
    });
    if (!alreadySettled) {
      await workLifecycle?.settleExecution({
        outcome: 'failed',
        rawStatus: workspace ? 'whole_turn_stopped' : 'flue_stopped',
        safeFailureCode: 'run_stopped',
      });
      await usageRecorder?.recordStopped();
    }
    await statusTurn.prepareFinal();
    const midRunReplies = await agentViewPresentation?.midRunReplies().catch(() => undefined) ?? [];
    await presenter.deliverFinal(
      slackStopNoteText({ ...facts, repliesPosted: midRunReplies.filter((reply) => reply.posted).length }),
      'markdown',
      'complete',
      undefined,
      undefined,
      { stopped: true },
    );
    await finishStatus('answer');
    await finishDelivery('stopped');
  };

  const dispatchExpected = modelRepairText === undefined && !turn.managementApprovalProposalId &&
    !memoryCommand && turn.interactionIntent?.disposition !== 'react_only';
  if (!dispatchExpected || engineRoute?.source !== 'native_engine' || runtimePlanDecision?.runtimePlan.agentId !== assignment.agentId ||
      runtimePlanDecision.runtimePlan.model !== resolvedModel) await discardPrediction();
  const turnEnvelope = !workspace && dispatchExpected && options.replayText === undefined &&
      !stoppedBeforeDispatch && !options.flueDispatch?.dispatchEnvelope
    ? turnEnvelopeBuilder(runtimePlanDecision?.runtimePlan, settingsStore, options.appStores?.config, platformEnv, timeline)
    : {};
  const readTurnContext = async () => {
    const native = engineRoute?.source === 'native_engine';
    const history = native && platformEnv && runtimePlanDecision && dispatchExpected && !stoppedBeforeDispatch &&
      options.turnId && options.replayText === undefined &&
      turnRequestTs(turn) !== runtimePlanDecision.runtimePlan.conversation.threadTs &&
      await (await import('./early-engine.ts')).readsHistory(platformEnv, runtimePlanDecision.runtimePlan,
        options.turnId, runtimePlanDecision.instanceId);
    const continuationRead = native && !history ? undefined : readThreadContinuation(options, runtimePlanDecision, turn);
    // A hand-off's context stands in for the thread's messages only while the
    // transcript holds no earlier turn of the thread; without one, the
    // messages are read (or were, beside the preparation) without waiting
    // for the continuation.
    const handoff = runtimePlanDecision?.runtimePlan.handoffContext ?? assignment.handoffContext ?? [];
    const frozenHandoff = handoff.length > 0 && !(await continuationRead) ? handoff : [];
    const threadRecord = threadRecordFor(frozenHandoff);
    const hydratedContext = frozenHandoff.length > 0
      ? currentMessageOnlyContext(turn)
      : await (earlyThreadRead ?? readThread(threadRecord));
    timeline?.mark('history');
    const context = await resolveSlackContextNames(
      client,
      turn.workspaceId,
      await assembleRetainedSlackContext(hydratedContext, turn, {
        followUps,
        visibilityBarrierAt: preparedMemory?.visibilityBarrierAt ?? null,
        ...(threadRecord ? { store: threadRecord, agentId: assignment.agentId } : {}),
      }),
      Date.now,
      timeline,
    );
    timeline?.mark('names');
    const continuation = await continuationRead;
    const promptContext = continuation
      ? slackContextSinceWatermark(context, continuation.messageTs, assignment.agentId)
      : context;
    // A frozen plan's turn carries the memory only when the thread's
    // transcript lacks it; without a plan, every prompt carries it.
    const placement = runtimePlanDecision
      ? promptMemory({
          block: preparedMemory?.promptBlock,
          memoryEpoch: runtimePlanDecision.runtimePlan.memoryEpoch,
          previous: continuation,
        })
      : preparedMemory?.promptBlock
        ? { placement: 'prompt' as const, replacesEarlier: false }
        : { placement: 'none' as const };
    // The replay contains no old memory blocks, including unchanged ones.
    const memory = native && preparedMemory?.promptBlock
      ? { placement: 'prompt' as const, replacesEarlier: placement.placement === 'prompt' && placement.replacesEarlier }
      : placement;
    const continuityNote = continuation && runtimePlanDecision
      ? threadContinuityNote({
          previous: continuation,
          plan: runtimePlanDecision.runtimePlan,
          turn,
          sharedThread: slackConversationKind(turn) !== 'im',
          memory: memory.placement,
        })
      : undefined;
    return { frozenHandoff, context, promptContext, continuityNote, memory, history };
  };

  // 1. Visible work: set best-effort native status. A rejection degrades to
  //    Agent Session lifecycle only and never creates a progress message.
  try {
    if (stoppedBeforeDispatch) {
      await openingStatusShown;
      // The stop refused this turn's dispatch: nothing ran, so it ends now.
      stopping = true;
      const facts = await options.stopEnding!.finish();
      // The executor saw a stop record; without one nothing may run here.
      if (!facts) throw new Error('A stopped turn lost its stop record.');
      if (options.stopEnding!.usageAdmitted && usageRecordingEnabled) await openUsageRecorder();
      await endStopped(facts);
      return;
    }
    // Owner-native memory is authorized live, independently of the frozen
    // config snapshot. Fence every visible Slack effect as well as model/tool
    // execution when the selected owner lease has already gone stale.
    const leaseCheck = preparedMemory?.ownerBound ? preparedMemory.validateLease() : undefined;
    void leaseCheck?.then(() => timeline?.mark('memoryLease'), () => undefined);
    const contextRead = dispatchExpected ? readTurnContext() : undefined;
    const contextReadSettled = contextRead?.catch(() => undefined);
    // A click's or form's text is host-authored, and an ask or a later
    // co-addressed turn joins a thread a person's message already titled.
    const personTypedText = typedByPerson && !turn.uiResponse;
    // The title is a visible write: it waits for the lease and the opening
    // status, but not for the basis. Its Slack call goes once those are in;
    // `setTitle` records it after the basis, where it always has.
    const titleSent = personTypedText && frozenPresentation && modelRepairText === undefined
      ? Promise.all([leaseCheck, openingStatusShown]).then(
          ([held]) => (preparedMemory?.ownerBound && !held
            ? undefined
            : agentViewPresentation?.sendTitle(turn.text, frozenPresentation)),
          () => undefined,
        )
      : undefined;
    // Nothing below acts before the basis is recorded; a retry restores it and
    // never judges again.
    const intent = await judgment?.basis ?? turn.interactionIntent;
    if (dispatchExpected && intent?.disposition === 'react_only') await discardPrediction();
    timeline?.mark('judgmentBasis');
    const leaseHeld = await leaseCheck;
    timeline?.mark('memoryLease');
    const overlapOpening = runnerOpening && dispatchExpected && options.replayText === undefined &&
      intent?.disposition !== 'react_only' && (!preparedMemory?.ownerBound || leaseHeld);
    if (!overlapOpening) await openingStatusShown;
    if (preparedMemory?.ownerBound && !leaseHeld) {
      // Fail closed, never silently: the durable relay only retires a turn job
      // once delivery is tombstoned, so an early `return` here left the job
      // pending and the alarm re-armed forever behind a live "Thinking…"
      // status. Mirror the post-run lease fence: one sanitized final, the
      // status cleared, and a terminal delivery outcome.
      logMemoryLeaseFailure('before_run', assignment.agentId, preparedMemory.quarantined === true);
      await statusTurn.prepareFinal();
      await checkWorkspaceNotice();
      await presenter.deliverFinal(failureFinalText(turn, agentFailureTextIn(turn.channelId)), 'plain_text', 'error');
      await finishStatus('failure');
      await finishDelivery('failed', 'failed', () => failureLog.end({ stage: 'authorization', cause: 'access_denied' }, 'posted'));
      await contextReadSettled;
      return;
    }
    // The turn's model cannot run until Model providers is repaired: say so
    // once, as the thread's Agent, with nothing dispatched.
    if (modelRepairText !== undefined) {
      if (modelRepairText === WORKSPACE_DEFAULT_MODEL_REPAIR_TEXT) {
        presenter.setFooterModelRepair();
        agentViewPresentation?.setFooterModelRepair();
      }
      await statusTurn.prepareFinal();
      await checkWorkspaceNotice();
      await presenter.deliverFinal(failureFinalText(turn, modelRepairText), 'plain_text', 'error');
      await finishStatus('failure');
      await finishDelivery('failed', 'failed', () => prepared.modelRepairError
        ? failureLog.failed(prepared.modelRepairError, 'posted', 'prepare')
        : failureLog.end({ stage: 'prepare', cause: webRepair ?? 'model_route_unavailable' }, 'posted'));
      return;
    }
    // The network call is already chained behind status and lease. Record
    // its result once, outside concurrent edits to the presentation row.
    if (personTypedText && agentViewPresentation) {
      let recorded: Promise<void> | undefined;
      joinTitle = () => recorded ??= Promise.resolve(titleSent)
        .then(sent => agentViewPresentation.setTitle(turn.text, sent))
        .catch(() => { console.warn('[chickpea] Slack Agent View title could not be recorded'); });
    }
    if (!dispatchExpected || options.replayText !== undefined) await joinTitle?.();
    if (turn.managementApprovalProposalId && options.replayText === undefined &&
        options.invokeManagementApproval && !options.managementApproval) {
      const persisted = await workLifecycle?.prepareExecution('Slack management approval');
      void persisted;
      const approval = await options.invokeManagementApproval({
        turn,
        assignment,
        turnJobId: options.turnId ?? `msg:${turn.channelId}:${turn.messageTs}`,
        proposalId: turn.managementApprovalProposalId,
        ...(agentViewPresentation && options.runId ? { presentationRunId: options.runId } : {}),
        ...(publicUrl ? { publicUrl } : {}),
      });
      if (approval.kind === 'agent_welcome_queued' && agentViewPresentation && options.runId) {
        // The state owner queued the welcome; this executor owns the run's
        // presentation, so it records the deferred terminal intent here.
        await agentViewPresentation.prepareDeferredTerminalDelivery('answer').catch(() => {
          console.warn('[chickpea:management] deferred terminal intent will be recovered on delivery');
        });
      }
      await workLifecycle?.settleExecution({
        outcome: 'succeeded',
        rawStatus: 'host_management_approval_succeeded',
        modelInvoked: false,
      });
      if (approval.kind === 'message') await deliverApprovalReceipt(approval);
      await finishStatus('answer');
      await finishDelivery();
      return;
    }
    if (turn.managementApprovalProposalId && options.replayText === undefined) {
      const dependencies = resolveManagementApprovalDependencies(options.managementApproval, () => {
        if (isCloudflareTarget()) {
          throw new Error('Cloudflare Slack approvals require the local management runtime');
        }
        const identity = options.appStores?.identity ?? getIdentityStore(platformEnv);
        const config = options.appStores?.config ?? getConfigStore(platformEnv);
        const management = options.appStores?.management ?? getManagementStore(platformEnv);
        return {
          identity,
          config,
          management,
          service: createLiveWorkspaceManagementService(platformEnv, {
            identity,
            ...(settingsStore ? { settings: settingsStore } : {}),
            ...(options.usageStore ? { usage: options.usageStore } : {}),
            overrides: {
              identity,
              config,
              management,
              ...(publicUrl ? { setupBaseUrl: publicUrl } : {}),
              ...(options.appStores
                ? {
                    memory: options.appStores.memory,
                    routines: options.appStores.routines,
                    work: options.appStores.work,
                  }
                : {}),
            },
          }),
          ...(publicUrl ? { publicUrl } : {}),
        };
      });
      const approvalDependencies = dependencies.publicUrl || !publicUrl
        ? dependencies
        : { ...dependencies, publicUrl };
      const persisted = await workLifecycle?.prepareExecution('Slack management approval');
      void persisted;
      const approval = await executeHostSlackManagementApproval({
        turn,
        assignment,
        turnJobId: options.turnId ?? `msg:${turn.channelId}:${turn.messageTs}`,
        proposalId: turn.managementApprovalProposalId,
        dependencies: approvalDependencies,
        ...(agentViewPresentation && options.runId
          ? {
              presentationRunId: options.runId,
              prepareAgentWelcomeTerminal: async () => {
                await agentViewPresentation.prepareDeferredTerminalDelivery('answer');
              },
            }
          : {}),
      });
      await workLifecycle?.settleExecution({
        outcome: 'succeeded',
        rawStatus: 'host_management_approval_succeeded',
        modelInvoked: false,
      });
      if (approval.kind === 'message') await deliverApprovalReceipt(approval);
      await finishStatus('answer');
      await finishDelivery();
      return;
    }
    if (memoryCommand) {
      const handled = await handleMemoryCommand({
        turn,
        assignment,
        platformEnv,
        client,
        presenter,
        ...(installationContext?.installationBotUserId ? { installationBotUserId: installationContext.installationBotUserId } : {}),
        ...(installationContext
          ? { botToken: installationContext.botToken, botUserId: installationContext.botUserId }
          : {}),
        ...(options.appStores
          ? {
              dependencies: {
                config: options.appStores.config,
                identity: options.appStores.identity,
                state: options.appStores.memory,
              },
            }
          : {}),
      });
      if (handled) {
        await finishDelivery();
        return;
      }
    }
    if (intent?.disposition === 'react_only') {
      await joinTitle?.();
      const prepared = await workLifecycle?.prepareExecution(
        `Slack reaction response: ${intent.reaction}`,
      );
      await workLifecycle?.settleExecution({
        outcome: 'succeeded',
        rawStatus: 'adapter_reaction_only',
        modelInvoked: false,
      });
      // Reading the persisted input is the ledger fence; its content is not
      // user-visible and the semantic reaction remains the approved output.
      void prepared;
      if (frozenPresentation?.schemaVersion === 3 && agentViewPresentation &&
          !(await agentViewPresentation.prepareDeferredTerminalDelivery('answer'))) {
        throw new Error('Slack reaction delivery requires reconciliation.');
      }
      const reactionCoordinate = resolveReactionCoordinate(turn, intent.target);
      let delivered: SlackReactionReceipt;
      try {
        delivered = await presenter.deliverReaction(intent.reaction, reactionCoordinate);
      } catch (error) {
        await agentViewPresentation?.recordTerminalDeliveryReceipt(slackDeliveryFailureOutcome(error));
        throw error;
      }
      await keepAcknowledgmentAsAnswer(delivered, reactionCoordinate);
      // The reaction is the terminal output. V3 cleanup requires its receipt,
      // just as it does for a written answer.
      await agentViewPresentation?.recordTerminalDeliveryReceipt('acknowledged');
      await finishStatus('answer');
      await finishDelivery();
      return;
    }
    // A local handler may have declined an unresolved address. A pinned
    // job without a prepared workspace driver must never enter Flue.
    if (assignment.workspaceTurnKey !== undefined && !workspace && options.replayText === undefined) {
      throw new AgentPromptFailure('agent');
    }
    if (usageRecordingEnabled && options.replayText === undefined) await openUsageRecorder();
    timeline?.mark('usageAdmission');
    const working = intent?.disposition === 'work';
    // Empty for a `work` basis Clef decided: its labels can only come late.
    const workChecklist = intent?.disposition === 'work' && intent.checklist.length > 0 ? intent.checklist : undefined;
    // A substantive @-mention is classified late (above), AFTER Work admission
    // froze the presentation without a plan — whereas ambient and obvious-work
    // turns carry their plan from admission. Attach the late-classified work
    // plan now so the presenter opens a native task card and supersedes the
    // interim checklist below through onNativeStarted, exactly as the ambient
    // path does. adoptLatePlan no-ops when native tasks are off, a plan is
    // already frozen (ambient/obvious-work), or any Slack effect has begun;
    // delivery-only replay skips it so recovery never opens a fresh card.
    if (workChecklist && options.replayText === undefined) {
      await agentViewPresentation?.adoptLatePlan(workChecklist).catch(() => {
        console.warn('[chickpea] Slack late native plan attachment failed');
      });
    }
    // Labels owed after a Clef `work` basis. The store refuses them
    // once a stream or a terminal
    // delivery began, and the reply then stands without a plan.
    latePlan = judgment?.lateChecklist.then(async (labels) => {
      if (!labels) return;
      await agentViewPresentation?.adoptLatePlan(labels).catch(() => {
        console.warn('[chickpea] Slack late native plan attachment failed');
      });
    });
    // The eyes reaction is a lightweight receipt on the user's root message,
    // distinct from the native activity status. Persist whether this run
    // created it so terminal cleanup never removes a pre-existing reaction.
    // It follows the disposition, so a Clef `work` basis gets it at once.
    if (working && !interactionProgress.acknowledgment) {
      try {
        workAcknowledgment = await presenter.addSemanticReaction(
          'work_ack',
          triggerCoordinate,
        );
      } catch {
        console.warn('[chickpea] Slack work acknowledgment failed');
      }
      if (workAcknowledgment?.created) options.onSlackWrite?.('reaction');
      if (workAcknowledgment) {
        await recordInteractionProgress({
          acknowledgment: {
            channelId: triggerCoordinate.channelId,
            messageTs: triggerCoordinate.messageTs,
            name: workAcknowledgment.name,
            created: workAcknowledgment.created,
            cleanup: workAcknowledgment.created ? 'pending' : 'done',
          },
        });
      }
    }
    const initialStatus = frozenPresentation?.schemaVersion === 3 &&
        frozenPresentation.currentActivity
      ? activityStatus(
          frozenPresentation.currentActivity.kind,
          frozenPresentation.currentActivity.action,
          frozenPresentation.currentActivity.object,
          frozenPresentation.currentActivity.family,
          frozenPresentation.currentActivity.phase,
        )
      : initialActivityStatus(workChecklist, turn.text);
    if (semanticActivityEnabled && !admittedVisibleStatus && !admissionStatusAttempted && !readingFollowUps) {
      await statusTurn.setStatus(initialStatus);
    }

    const { frozenHandoff, context, promptContext, continuityNote, memory, history } =
      await (contextRead ?? readTurnContext());
    review.context = promptContext;
    // A frozen plan reaches the render with the turn's staged input, so the
    // memory is staged there too: the thread's Agent object adds it to its
    // instructions while the thread's context lacks it (thread-memory.ts).
    const memoryRendered = runtimePlanDecision !== undefined;
    const admittedListIds = runtimePlanDecision
      ? collectAdmittedSlackListIds({
          workspaceId: turn.workspaceId,
          currentText: requestText,
          activeRootTs: turn.threadTs,
          contextMessages: context.messages,
          instructions: runtimePlanDecision.runtimePlan.instructions,
          memoryPromptBlock: preparedMemory?.promptBlock,
          agentId: assignment.agentId,
        })
      : [];
    // Started with the judgment and bounded by it; the Agent's first render mounts the change tools on it.
    const workspaceChangeTools = runtimePlanDecision !== undefined &&
      (turn.managementProposalPending === true || await (judgment?.managementLikely ?? false));
    timeline?.mark('managementJudgment');
    const handoffBlock = formatSlackPublicHandoff(frozenHandoff);
    const progressiveRelayFactory = options.prepareProgressiveRelay ??
      (agentViewPresentation
        ? (input: Parameters<NonNullable<RunTurnOptions['prepareProgressiveRelay']>>[0]) =>
            agentViewPresentation.prepareReceipt(input)
        : undefined);
    let frozenProgressiveEligibility: ProgressiveEligibilityDecision | undefined;
    let currentRequestPolicyVersion: 1 | 2 = 2;
    if (
      options.replayText === undefined &&
      progressiveRelayFactory &&
      options.runId &&
      runtimePlanDecision
    ) {
      const candidate = decideProgressiveEligibility({
        runtimePlan: runtimePlanDecision.runtimePlan,
        operationsEnabled: slackProgressiveStreamingEnabled(platformEnv),
        recoveryRequired: false,
        concurrentAttributionProven: options.progressiveAttributionProven === true,
        replacementCapable: handedBack,
      });
      if (agentViewPresentation) {
        const frozen = await agentViewPresentation.freezeProgressiveEligibility(candidate);
        frozenProgressiveEligibility = {
          allowed: frozen.allowed,
          reason: frozen.reason,
        };
        currentRequestPolicyVersion = frozen.presentationSchemaVersion === 1 ? 1 : 2;
      } else {
        frozenProgressiveEligibility = candidate;
      }
    }
    timeline?.mark('presentationEligibility');
    const offeredEligibility =
      currentRequestPolicyVersion === 2 && frozenProgressiveEligibility?.allowed === true
        ? frozenProgressiveEligibility
        : undefined;
    // The host fetch is the only place these records exist; the dispatch
    // envelope is the only channel that reaches the Agent object. Only a plan
    // that can use them gets them: one whose image role resolved, or one that
    // can send a conversation image to a connection.
    const threadImages = context.images?.length && runtimePlanDecision &&
      (runtimePlanDecision.runtimePlan.imageCapability?.filled === true ||
        planAllowsConnectionFileUpload(runtimePlanDecision.runtimePlan))
      ? context.images
      : undefined;
    const threadImageManifest = threadImages && runtimePlanDecision
      ? conversationThreadImageInventory(runtimePlanDecision.runtimePlan.conversation, threadImages).manifest
      : '';
    const listed = (context.images?.length || context.files?.length) && canViewSlackPictures(runtimePlanDecision?.runtimePlan)
      ? (await import('./upload-listing.ts')).pictureFiles(context, turn)
      : undefined;
    const threadFiles = listed?.files ?? retainThreadFiles(context.files ?? []);
    const fileManifest = threadFileManifest(threadFiles, turn.messageTs, !!listed);
    const workspaceFileIds = workspace && threadFiles.map(file => file.id);
    const listedImages = threadImages ?? listed?.images;
    // The store decides the same when the plan freezes, which is after it
    // took these messages (TurnJobStoreLogic.decideStartFoldRoles).
    const usesPersonalAccess = runtimePlanDecision === undefined ||
      runtimePlanUsesPersonalAccess(runtimePlanDecision.runtimePlan);
    const requestFollowUps = followUps.map(({ informationOnly: _provisional, ...message }): FoldedMessage =>
      foldedInformationOnly(message.userId, turn.userId, usesPersonalAccess)
        ? { ...message, informationOnly: true as const }
        : message);
    options.onFollowUpsInformed?.(requestFollowUps.filter((message) => message.informationOnly).length);
    // An information-only member keeps its 👀: its own turn reads it next.
    await swapReadReceipts(receipts.filter(({ turnJobId }) =>
      !requestFollowUps.some((message) => message.informationOnly && message.turnJobId === turnJobId)));
    const promptFrontDesk = runtimePlanDecision?.runtimePlan.frontDesk;
    const prompt = assembleSlackPrompt(turn, promptContext, {
      followUps: requestFollowUps,
      ...(workspace && { wholeTurn: true }),
      ...(promptFrontDesk && assignment.frontDesk
        ? { frontDeskBlock: renderFrontDeskBlock(assignment.frontDesk, Date.now()) }
        : {}),
      ...(handoffBlock ? { handoffBlock } : {}),
      ...(preparedMemory?.promptBlock && memory.placement === 'prompt'
        ? { memoryBlock: preparedMemory.promptBlock, memoryReplacesEarlier: memory.replacesEarlier }
        : {}),
      ...(continuityNote ? { continuityNote } : {}),
      memorySelected: (preparedMemory?.selection?.entries.length ?? 0) > 0,
      currentRequestPolicyVersion,
      progressiveStreamingOffered: offeredEligibility !== undefined,
      ...(offeredEligibility
        ? { progressiveStreamingMode: progressiveStreamingModeForReason(offeredEligibility.reason) }
        : {}),
      ...(options.previousStop
        ? { previousRunStopped: { stopperUserId: options.previousStop.stopperUserId } }
        : {}),
      // The thread's own Agent reads a teammate's message as its answer; a
      // guest reads it as a question.
      ...(turn.agentAsk ? { askedAsThreadOwner: assignment.threadGuest !== true } : {}),
      ...(threadImageManifest ? { threadImageManifest } : {}),
      ...(fileManifest ? { threadFileManifest: fileManifest } : {}),
      ...(installationContext
        ? {
            slackApp: {
              botUserId: installationContext.botUserId,
              ...(installationContext.displayName
                ? { displayName: installationContext.displayName }
                : {}),
            },
          }
        : {}),
    });
    timeline?.mark('promptAssembled');
    // Usage names the execution only once it exists. A creation queued behind
    // a slow Work store links when it lands; usage recorded before then names
    // none, never one that may not exist.
    const originalFiles: { threadFileIds?: string[]; contextComplete?: true } = {};
    const executionPrepared = workLifecycle
      ? workLifecycle.prepareExecution(prompt, () => {
          if (workspaceFileIds) {
            originalFiles.threadFileIds = workspaceFileIds;
            // An empty retained list can also mean a partial read or a file
            // type this runner cannot open. Check before filtering by type.
            if (!frozenHandoff.length && !context.truncated && !context.degradations.length &&
                !context.files?.length && !context.images?.length && !context.messages.some(row => row.files?.length)) {
              originalFiles.contextComplete = true;
            }
          }
        }).then((persisted) => {
          workLifecycle.whenExecutionRecorded((executionId) => {
            usageRecorder?.linkRunExecution(executionId);
          });
          return persisted;
        })
      : undefined;
    executionPrepared?.catch(() => undefined);
    const executionPrompt = (ledgerAuthority ? await executionPrepared : undefined) ?? prompt;

    // 3 + 4. Prompt the durable agent, then deliver the final — with clearStatus
    //    in a finally so a status that was actually set is cleared even if
    //    delivery throws (old-lane parity: the clear happened in a finally; keeps
    //    S03/S15/S16 green). clearStatus is a no-op when no status was set. A
    //    failures surface as bounded dispatch/read outcomes; we deliver only
    //    category-specific static copy (no envelope text reaches Slack).
    // The model status is cosmetic: resolving it must never abort the turn.
    // If the model is unresolvable (misconfig), skip the status and let the
    // durable agent's own resolution fail, so the prompt's catch below still
    // delivers a sanitized failure final (not silence + a Slack
    // retry loop from the claims being released on an uncaught throw).
    let text: string;
    let agentResult: AgentDispatchResult | undefined;
    let earlyLeaseCheck: Promise<boolean> | undefined;
    let settledLeaseCheck: Promise<boolean> | undefined;
    // A settled answer replayed from its checkpoint carries no display
    // components; they are read back from the turn's stored surfaces.
    const settledBeforePrompt = options.flueDispatch?.flueSettlement?.outcome === 'completed';
    const surfaceState = options.appStores?.slackState ?? getSlackStateStore(platformEnv);
    const surfaceTurnJobId = options.turnId ?? `msg:${turn.channelId}:${turn.messageTs}`;
    const readDisplaySurfaces = (
      fresh: NonNullable<AgentDispatchResult['displayComponents']> = agentResult?.displayComponents ?? [],
    ) => prepareDisplaySurfaces({
      state: surfaceState,
      turn,
      agentId: assignment.agent.id,
      turnJobId: surfaceTurnJobId,
      ...(settledBeforePrompt ? {} : { fresh }),
    }).catch(() => {
      console.warn('[chickpea] display components were not stored; the answer posts without them');
      return [];
    });
    let earlyDisplaySurfaces: ReturnType<typeof readDisplaySurfaces> | undefined;
    let tablePresentation: SlackTablePresentation | undefined =
      options.flueDispatch?.flueSettlement?.outcome === 'completed'
        ? options.flueDispatch.flueSettlement.result.tablePresentations?.[0]
        : undefined;
    let artifacts: SlackArtifactReceipt[] | undefined =
      options.flueDispatch?.flueSettlement?.outcome === 'completed'
        ? options.flueDispatch.flueSettlement.result.artifacts
        : undefined;
    if (options.replayText !== undefined) {
      text = options.replayText;
    } else {
      try {
        if (!workspace && !options.agentPrompt && !options.flueDispatch) {
          throw new Error('Durable Flue dispatch state is unavailable.');
        }
        let prepareProgressiveRelay:
          | NonNullable<Parameters<typeof flueTurnDriver.execute>[0]['prepareProgressiveRelay']>
          | undefined;
        if (
          progressiveRelayFactory &&
          options.runId &&
          frozenProgressiveEligibility
        ) {
          prepareProgressiveRelay = async ({ instanceId, receipt }) => {
            if (pendingOpening) await pendingOpening;
            return progressiveRelayFactory({
              runId: options.runId!,
              runFencingToken: options.runFencingToken ?? 0,
              instanceId,
              receipt,
              eligibility: frozenProgressiveEligibility,
            });
          };
        }
        // A burst of milestone records (a reattached read replays them all)
        // publishes once, after it settles, for the state it left.
        let codingProgressScheduled = false;
        const publishCodingProgress = () => {
          if (codingProgressScheduled) return;
          codingProgressScheduled = true;
          setTimeout(() => {
            codingProgressScheduled = false;
            const status = codingProgress.takeStatus();
            if (status) void statusTurn.setStatus(status).catch(() => false);
          }, 0);
        };
        // A stream that outlives Slack's few-minute window is closed before
        // Slack can seal it; its answer then posts as a fresh message.
        const streamAgeChecks = agentViewPresentation
          ? watchAgentViewStreamAge(agentViewPresentation)
          : undefined;
        review.session = await reviewStarting;
        const reviewSession = review.session;
        const stepsTracking = await stepsModule;
        try {
          // Start the lease check beside settlement, whichever driver owns it.
          const onSettlementObserved = (settled: AgentDispatchResult) => {
            if (!plainAnswer(settled)) return;
            if (preparedMemory) {
              settledLeaseCheck = preparedMemory.validateLease();
              settledLeaseCheck.catch(() => undefined);
            }
            if (!handedBack && options.replayTerminalResult === undefined) {
              earlyDisplaySurfaces = readDisplaySurfaces(settled.displayComponents ?? []);
            }
          };
          if (workspace) {
            // Even an observational Work lane needs a recorded execution
            // before the host can claim a subscription launch.
            if (!await executionPrepared || !workLifecycle?.hasExecution || !options.runId) {
              throw new AgentPromptFailure('agent');
            }
            let dispatched = false;
            agentResult = await workspace.execute({
              message: executionPrompt, turnId: statusGeneration,
              // A restored prompt can have identical labels in a different
              // file order. Never reconstruct its handles from a new fetch.
              ...originalFiles,
              execution: { runId: options.runId, executionId: workLifecycle.executionId, fence: workLifecycle.fencingToken },
              ...(options.observationSignal && { observationSignal: options.observationSignal }),
              onDispatchSent() {
                dispatched = true;
                workspaceUsagePending = true;
                options.onDispatchSent?.();
              },
              onAnswerRejected() { workspaceUsagePending = false; },
              onObservationStarted() {
                workspaceBillingRunId = options.runId;
                options.onObservationStarted?.();
              },
              onSettlementObserved,
            }).catch(async error => {
              const stopped = await workspace.stopIfRequested().catch(() => {
                throw new AgentPromptFailure('agent', 500, true);
              });
              if (stopped) {
                workspaceUsagePending = false;
                if (options.stopEnding) throw new AgentRunAborted();
                throw new AgentPromptFailure('agent', 500, true);
              }
              if (dispatched || chatWithdrawn) throw new AgentPromptFailure('agent', 500, true);
              throw error;
            });
            workspaceBillingRunId = options.runId;
          } else agentResult = await (options.agentPrompt ?? flueTurnDriver.execute)({
            message: executionPrompt,
            state: options.flueDispatch!,
            ...(engineRoute?.source === 'native_engine' ? { firstStart: {
              history: !!history,
              ...(options.registerEngineStop ? { register: options.registerEngineStop } : {}),
              runner: options.engineRunnerAttempt !== undefined, attempt: options.engineRunnerAttempt ?? 0,
              person: personTypedText && !isWebConversationId(turn.channelId) && !turn.reaction && !turn.approvedBrowserActionId,
              command: deterministicCommand, recovery: !!options.runtimePlanDecision || options.replayText !== undefined,
              stopped: () => options.locallyStopped?.() === true || options.observationSignal?.aborted === true,
            } } : {}),
            turnId: statusGeneration,
            conversationKey: agentConversationKey,
            requestedModel: resolvedModel ?? null,
            ...(runtimePlanDecision
              ? { runtimePlan: runtimePlanDecision.runtimePlan }
              : {}),
            ...(memoryRendered && preparedMemory?.promptBlock
              ? { memoryBlock: preparedMemory.promptBlock }
              : {}),
            ...(listedImages?.length ? { threadImages: listedImages } : {}),
            ...(threadFiles.length ? { threadFileIds: threadFiles.map(({ id }) => id) } : {}),
            ...(admittedListIds.length ? { admittedListIds } : {}),
            ...(workspaceChangeTools ? { workspaceChangeTools } : {}),
            ...turnEnvelope,
            ...(platformEnv ? { env: platformEnv } : {}),
            ...(executionPrepared ? { executionPrepared } : {}),
            ...(workLifecycle && options.runId
              ? {
                  workCorrelation: {
                    runId: options.runId,
                    runExecutionId: workLifecycle.executionId,
                    mode: ledgerAuthority ? 'enforce' : 'observe',
                  },
                }
              : {}),
            ...(prepareProgressiveRelay ? { prepareProgressiveRelay } : {}),
            ...(options.observationSignal ? { observationSignal: options.observationSignal } : {}),
            ...(options.onObservationStarted
              ? { onObservationStarted: options.onObservationStarted }
              : {}),
            ...(timeline ? { timeline } : {}),
            ...(options.onAgentStaged ? { onAgentStaged: options.onAgentStaged } : {}),
            ...(options.onDispatchSent ? { onDispatchSent: options.onDispatchSent } : {}),
            ...(isWebConversationId(turn.channelId)
              ? { dispatchAllowed: async () => await options.installationContext?.confirmWebTurn?.() === true }
              : {}),
            onTurnWork: work => {
              failureLog.work = work;
              options.onTurnWork?.(work);
            },
            ...(options.onStalledRead ? { onStalledRead: options.onStalledRead } : {}),
            onSettlementObserved,
            ...(options.codingTaskStarted ? { codingTaskStarted: true } : {}),
            onConversationChunk: (chunk, submissionId) => {
              options.onConversationChunk?.(chunk, submissionId);
              reviewSession?.ingest(chunk, submissionId);
              // A replayed settlement's steps come from its history, above. The
              // tracker never decides the turn: a chunk it cannot read is skipped.
              if (stepsTracking && !replaying) {
                try {
                  stepsTracker ??= new stepsTracking.RoutineSideEffectTracker(submissionId, runtimePlanDecision?.runtimePlan);
                  stepsTracker.observe(chunk);
                } catch {
                  // Its steps row may then be incomplete; the usage terminal and the reply are not.
                }
              }
            },
            onWorkspaceMilestone: async (record) => {
              await signalCodingTaskStarted();
              codingProgress.apply(record);
              // Progress by its position in the reply: a replay is not.
              statusTurn.progress({ kind: 'milestone', sequence: codingProgress.applied() });
              publishCodingProgress();
            },
          });
        } finally {
          await streamAgeChecks?.stop();
          await openingStatusShown;
          await joinTitle?.();
          await executionPrepared?.catch(() => undefined);
        }
        text = sandboxUnavailableFallback
          ? `${SANDBOX_UNAVAILABLE_FALLBACK_NOTICE}\n\n${agentResult.text}`
          : agentResult.text;
        tablePresentation = agentResult.tablePresentations?.[0];
        artifacts = agentResult.artifacts;
        review.model = agentResult.returnedModel;
        if (agentResult.codingModel) {
          const codingFooterLabel = replyFooterModelLabel({
            agentModel: resolvedModel,
            codingModel: agentResult.codingModel,
            codingWorkerRan: true,
          });
          presenter.setFooterModelLabel(codingFooterLabel);
          agentViewPresentation?.setFooterModelLabel(codingFooterLabel);
        }
        const settling = workLifecycle?.settleExecution({
          outcome: 'succeeded',
          rawStatus: workspace ? 'whole_turn_succeeded' : 'flue_succeeded',
          ...(agentResult.flueSubmissionRef
            ? { flueSubmissionRef: agentResult.flueSubmissionRef }
            : {}),
        });
        // Bounded and never decides the reply: recorded beside it, and
        // awaited before the turn is marked delivered.
        usageRecording = usageRecorder?.recordSuccess(agentResult).catch(() => {
          console.warn('[usage] terminal persistence failed; the reply is delivered');
        });
        const plain = plainAnswer(agentResult);
        if (preparedMemory && plain) {
          earlyLeaseCheck = settledLeaseCheck ?? preparedMemory.validateLease();
          earlyLeaseCheck.catch(() => undefined);
        }
        if (!handedBack && plain && options.replayTerminalResult === undefined) {
          earlyDisplaySurfaces ??= readDisplaySurfaces();
        }
        await settling;
      } catch (err) {
        // A Flue identity or idempotency conflict is not an ordinary model
        // failure. Its TurnJob already entered recovery_required and must not
        // emit a Slack final or reach an onDelivered tombstone.
        if (err instanceof AgentPromptFailure && (err.recoveryRequired || err.retryable)) {
          throw err;
        }
        // The executing Durable Object (or one it reached) is being replaced:
        // nothing about the turn is decided. Retry and reattach, never a final.
        // A settled Flue failure is an AgentPromptFailure and is final as is.
        if (!(err instanceof AgentPromptFailure) && isSandboxDisconnect(err)) {
          throw new StateStoreUnavailable();
        }
        review.error = err;
        // A stop's abort took effect (live or replayed): the stopped ending,
        // never the failure text or a replayed pull-request answer.
        if (options.stopEnding && (err instanceof AgentRunAborted || options.locallyStopped?.())) {
          stopping = true;
          const facts = await options.stopEnding.finish();
          if (facts) {
            await endStopped(facts);
            return;
          }
          if (workspace) throw new AgentPromptFailure('agent', 500, true);
          stopping = false;
        }
        await agentViewPresentation?.recordExecutionFailure(
          'agent execution stopped before the active milestone finished.',
        );
        const modelNotInvoked = workspace?.refusedBeforeConnect(err) || agentFailureBeforeModelInvocation(err);
        await workLifecycle?.settleExecution({
          outcome: modelNotInvoked ? 'not_submitted' : 'failed',
          rawStatus: modelNotInvoked ? 'model_not_invoked' : workspace ? 'whole_turn_failed' : 'flue_failed',
          safeFailureCode: agentFailureSafeCode(err),
        });
        await usageRecorder?.recordFailure();
        if (await installationRefusesWork(platformEnv)) {
          await statusTurn.prepareFinal();
          // A partial answer already streamed stays as shown, ended rather than left streaming.
          await agentViewPresentation?.sealStreamWithoutReply().catch(() => {
            console.warn('[chickpea] Slack stream of a refused turn could not be ended; Slack seals an idle stream itself');
          });
          if (options.runId) {
            await abandonTerminalSlackPresentationBestEffort({
              runId: options.runId,
              state: options.presentationState,
              client,
            });
          }
          await finishStatus('failure');
          await finishDelivery('failed', 'failed', () => failureLog.failed(err, 'not_posted', 'model'));
          return;
        }
        const recoveredText = await options.beforeDelivery?.();
        if (recoveredText) {
          await preparedMemory?.confirmInjection();
          await statusTurn.prepareFinal();
          await presenter.deliverFinal(
            installationContext
              ? renderSlackSelfMention(recoveredText, installationContext.botUserId)
              : recoveredText,
            'markdown',
          );
          await finishStatus('answer');
          review.answer = recoveredText;
          await finishDelivery(undefined, 'succeeded');
          return;
        }
        const refusal = fundingRefusal(err);
        const replies = refusal ? await import('./funding-refusal-reply.ts').catch(() => undefined) : undefined;
        const refusalReply = refusal
          ? await replies?.fundingRefusalReply({
              env: platformEnv,
              identity: options.appStores?.identity ?? getIdentityStore(platformEnv),
              workspaceId: turnWorkspaceId,
              userId: turn.userId,
              refusal,
              ...(publicUrl ? { publicUrl } : {}),
            })
          : undefined;
        const failureText = withCreditedBack(agentFailureText(err, agentFailureTextIn(turn.channelId)), await creditBackFailedRun(
          hostedRun(platformEnv, options.flueDispatch?.dispatchReceipt?.submissionId),
          creditBackReason(
            slackFailureKind(err, options.flueDispatch?.flueSettlement),
            {
              funding: planFunding(runtimePlanDecision?.runtimePlan),
              toolCallCount: err instanceof AgentPromptFailure ? err.toolCallCount : undefined,
            },
          ),
        ));
        await statusTurn.prepareFinal();
        await checkWorkspaceNotice();
        const shownText = failureFinalText(turn, failureText);
        // A plain_text final drops its text when it carries blocks, and escapes a
        // daily limit's <!date> token; neither text has other markdown syntax.
        await (refusal
          ? presenter.deliverFinal(shownText, 'markdown', 'error',
            refusalReply ? { components: refusalReply.components } : undefined)
          : presenter.deliverFinal(shownText, 'plain_text', 'error'));
        if (refusalReply?.ownerNote) await presenter.deliverPrivateNote(refusalReply.ownerNote);
        await finishStatus('failure');
        await finishDelivery('failed', 'failed', () => failureLog.failed(err, 'posted', 'model'));
        return;
      }
    }
    if (agentResult?.agentCreationTerminal) {
      const terminal = agentResult.agentCreationTerminal;
      const dependencies = resolveManagementApprovalDependencies(options.managementApproval, () => {
        const identity = options.appStores?.identity ?? getIdentityStore(platformEnv);
        const config = options.appStores?.config ?? getConfigStore(platformEnv);
        const management = options.appStores?.management ?? getManagementStore(platformEnv);
        return {
          identity,
          config,
          management,
          service: createLiveWorkspaceManagementService(platformEnv, {
            identity,
            ...(settingsStore ? { settings: settingsStore } : {}),
            ...(options.usageStore ? { usage: options.usageStore } : {}),
            overrides: {
              identity,
              config,
              management,
              ...(publicUrl ? { setupBaseUrl: publicUrl } : {}),
              ...(options.appStores
                ? {
                    memory: options.appStores.memory,
                    routines: options.appStores.routines,
                    work: options.appStores.work,
                  }
                : {}),
            },
          }),
        };
      });
      const turnJobId = options.turnId ?? `msg:${turn.channelId}:${turn.messageTs}`;
      const requesterText = personRequestText(turn);
      const signal = {
        agentId: assignment.agent.id,
        workspaceId: turn.workspaceId,
        channelId: turn.channelId,
        threadTs: conversationThreadTs(turn, assignment.runtimeContract),
        conversationKind: slackConversationKind(turn),
        slackUserId: turn.userId,
        eventId: turn.eventId,
        messageTs: turn.messageTs,
        turnJobId,
        ...(requesterText === undefined ? {} : { requesterText }),
        ...(turn.requesterTimezone ? { requesterTimezone: turn.requesterTimezone } : {}),
      } as const;
      const actor = await resolveSlackManagementActor(signal, dependencies.identity);
      await preparedMemory?.confirmInjection();
      if (agentViewPresentation && options.runId) {
        await agentViewPresentation.prepareDeferredTerminalDelivery('answer');
      }
      const finalized = await dependencies.service.finalizeSlackAgentCreationWelcome({
        context: actor,
        operationId: terminal.operationId,
        creationItemId: terminal.creationItemId,
        agentId: terminal.agentId,
        connectorMentions: terminal.connectorMentions,
        ...(terminal.pendingProposalId
          ? { pendingProposalId: terminal.pendingProposalId }
          : {}),
        followOnNotices: terminal.followOnNotices,
        turnJobId,
        ...(agentViewPresentation && options.runId
          ? { presentationRunId: options.runId }
          : {}),
      });
      if (!finalized.created &&
          (finalized.outbox.status === 'delivered' || finalized.outbox.status === 'failed')) {
        await finishStatus(finalized.outbox.status === 'delivered' ? 'answer' : 'failure');
        await finishDelivery(undefined, finalized.outbox.status === 'delivered' ? 'succeeded' : 'failed',
          finalized.outbox.status === 'failed'
            ? () => failureLog.end({ stage: 'delivery', cause: 'delivery_failed' }, 'unknown') : undefined);
        return;
      }
      await options.onDeferredTerminal?.();
      await removeWorkAcknowledgment();
      // The receipt drain posts the welcome from another worker, which holds
      // none of this copy; the run ended when it queued the welcome.
      await finishReview('succeeded');
      return;
    }
    // Nothing is posted, and the turn ends like a reaction-only one.
    const endWithoutReply = async (): Promise<void> => {
      if (frozenPresentation?.schemaVersion === 3 && agentViewPresentation &&
          !(await agentViewPresentation.prepareDeferredTerminalDelivery('answer'))) {
        throw new Error('Slack silent reply requires reconciliation.');
      }
      await abandonTurnSurfaces(
        options.appStores?.slackState ?? getSlackStateStore(platformEnv),
        options.turnId ?? `msg:${turn.channelId}:${turn.messageTs}`,
        turn.channelId,
      ).catch(() => undefined);
      await workLifecycle?.settleWithoutDelivery({ terminalDisposition: 'no_op' });
      await agentViewPresentation?.recordTerminalDeliveryReceipt('acknowledged');
      await finishStatus('answer');
      await finishDelivery('no_op');
    };
    const frontDeskPlan = runtimePlanDecision?.runtimePlan.frontDesk;
    const frontDeskDecision = agentResult?.frontDeskHandoff && frontDeskPlan
      ? decideFrontDesk(agentResult.frontDeskHandoff, frontDeskPlan, await readFrontDeskMessage(turnConfig(), turn))
      : undefined;
    if (frontDeskDecision) {
      await preparedMemory?.confirmInjection();
      if (frontDeskDecision.kind === 'deleted') {
        await endWithoutReply();
        return;
      }
      if (frontDeskDecision.kind === 'handoff') {
        // Known before the line is posted: the executor wakes the Agent's
        // runner on it now, and admits the takeover once the line is settled.
        options.onFrontDeskHandoff?.({
          turn,
          fromAgentId: assignment.agentId,
          agentId: frontDeskDecision.option.agentId,
          agentName: frontDeskDecision.option.name,
        });
      }
      // The host's line, never the model's draft.
      review.answer = frontDeskDecision.line;
      await statusTurn.prepareFinal();
      await presenter.deliverFinal(frontDeskDecision.line, 'plain_text', 'complete');
      const turnJobId = options.turnId ?? `msg:${turn.channelId}:${turn.messageTs}`;
      if (frontDeskDecision.kind === 'card') {
        await deliverAgentChoiceSurface({
          turn,
          assignment,
          turnJobId,
          state: options.appStores?.slackState ?? getSlackStateStore(platformEnv),
          messenger: {
            post: (rendered) => presenter.postSurfaceMessage(rendered),
            update: (messageTs, rendered) => presenter.updateSurfaceMessage(messageTs, rendered),
          },
          options: frontDeskDecision.options,
        }).catch(() => {
          console.warn('[chickpea] Slack Agent choice buttons were not posted');
        });
      }
      await finishStatus('answer');
      await finishDelivery('succeeded');
      return;
    }
    const recoveredText = await options.beforeDelivery?.(
      agentResult?.codingWorkspaceOpened === undefined
        ? undefined
        : { codingWorkspaceOpened: agentResult.codingWorkspaceOpened },
    );
    // Confirmation only prevents reinjecting the same selection into this
    // transcript. A concurrent turn can legitimately advance the epoch before
    // this one finishes; that bookkeeping race must not discard a completed,
    // lease-valid answer.
    await preparedMemory?.confirmInjection();
    const leaseValid = await (earlyLeaseCheck ?? preparedMemory?.validateLease()) ?? true;
    if (preparedMemory?.ownerBound && !leaseValid && !recoveredText) {
      logMemoryLeaseFailure('after_run', assignment.agentId, preparedMemory.quarantined === true);
      await statusTurn.prepareFinal();
      await checkWorkspaceNotice();
      await presenter.deliverFinal(failureFinalText(turn, agentFailureTextIn(turn.channelId)), 'plain_text', 'error');
      await finishStatus('failure');
      await finishDelivery('failed', 'failed', () => failureLog.end({ stage: 'authorization', cause: 'access_denied' }, 'posted'));
      return;
    }
    // Access ended: only a coding turn's recovered notice still posts, never the draft.
    if (!leaseValid && recoveredText) text = recoveredText;
    if (installationContext && !workspace) {
      text = renderSlackSelfMention(text, installationContext.botUserId);
    }
    review.answer = text;
    // Teammates' answers already completed the request: nothing is posted, and
    // the turn ends like a reaction-only one. Anything else still delivers.
    const silentEnding = handedBack && options.replayTerminalResult === undefined &&
      isAgentAskSilentReply(text) && recoveredText === undefined && leaseValid &&
      !artifacts?.length && !tablePresentation &&
      !agentResult?.displayComponents?.length && !workChecklistTs;
    if (silentEnding) {
      await endWithoutReply();
      return;
    }
    const terminalResult = options.replayTerminalResult ?? 'answer';
    await statusTurn.prepareFinal();
    // Files publish only with the model's own lease-valid answer. A recovered
    // or replaced text never adopts staged files.
    const deliverableArtifacts = recoveredText === undefined && leaseValid && terminalResult === 'answer'
      ? artifacts
      : undefined;
    // Components travel only with the model's own lease-valid answer.
    const ownAnswer = terminalResult === 'answer' && recoveredText === undefined && leaseValid;
    const displaySurfaces = ownAnswer ? await (earlyDisplaySurfaces ?? readDisplaySurfaces()) : [];
    const displayComponents = renderDisplayComponents(displaySurfaces);
    const approvalTurn = {
      turn,
      assignment,
      ...(settingsStore ? { settings: settingsStore } : {}),
      identity: options.appStores?.identity ?? getIdentityStore(platformEnv),
      management: options.appStores?.management ?? getManagementStore(platformEnv),
    };
    // Looked up while the reply is delivered; its card still posts after it.
    const approvals = terminalResult === 'answer' && surfaceState.executeUiSurface
      ? findHostApprovals(approvalTurn).catch(() => [])
      : undefined;
    if (workspace) {
      if (await workspace.stopIfRequested()) {
        stopping = true;
        const facts = await options.stopEnding?.finish();
        if (!facts) throw new AgentPromptFailure('agent', 500, true);
        await endStopped(facts, true);
        return;
      }
      // A completed model call with an unconfirmed result stays held.
      // Never substitute a failure message or retry the execution.
      await workspace.confirmDelivery().catch(() => {
        throw new AgentPromptFailure('agent', 500, true);
      });
    }
    await presenter.deliverFinal(
      text,
      'markdown',
      terminalResult === 'failure' ? 'error' : 'complete',
      displayComponents
        ? { ...(tablePresentation ? { table: tablePresentation } : {}), components: displayComponents }
        : tablePresentation,
      deliverableArtifacts,
    );
    if (displaySurfaces.length) {
      await markDisplaySurfacesDelivered(surfaceState, displaySurfaces).catch(() => undefined);
    }
    if (terminalResult === 'answer') {
      const surfaceMessenger = {
        post: (rendered: { text: string; blocks: Array<Record<string, unknown>> }) =>
          presenter.postSurfaceMessage(rendered),
        update: (messageTs: string, rendered: { text: string; blocks: Array<Record<string, unknown>> }) =>
          presenter.updateSurfaceMessage(messageTs, rendered),
      };
      await (ownAnswer
        ? deliverInteractiveSurfaces({
            turn,
            agentId: assignment.agent.id,
            turnJobId: surfaceTurnJobId,
            state: surfaceState,
            messenger: surfaceMessenger,
            answerText: text,
          })
        : abandonTurnSurfaces(surfaceState, surfaceTurnJobId, turn.channelId)
      ).catch(() => {
        console.warn('[chickpea] Slack reply buttons were not posted');
      });
      // An approval this turn is holding gets host buttons under the reply.
      // A failure here never undoes the delivered answer; typed approval works.
      await deliverHostApprovalSurfaces({
        ...approvalTurn,
        ...(approvals ? { approvals } : {}),
        turnJobId: options.turnId ?? `msg:${turn.channelId}:${turn.messageTs}`,
        state: options.appStores?.slackState ?? getSlackStateStore(platformEnv),
        messenger: {
          post: (rendered) => presenter.postSurfaceMessage(rendered),
          update: (messageTs, rendered) => presenter.updateSurfaceMessage(messageTs, rendered),
        },
      }).catch(() => {
        console.warn('[chickpea] Slack approval buttons were not posted');
      });
      // Only a turn whose tools could have asked for a key looks for its card.
      if (agentResult?.keySetupToolRan !== false) await deliverTurnKeyCard();
    }
    // Clear after the final reaches Slack. A custom Agent persona does not
    // reliably trigger Slack's automatic app-status cleanup, and clearing
    // before delivery can leave the custom status visible after the reply.
    await finishStatus(terminalResult);
    await finishDelivery(
      options.replayText === undefined
        ? terminalResult === 'failure' ? 'failed' : 'succeeded'
        : undefined,
    );
  } catch (caught) {
    await joinTitle?.();
    // A runner whose state store is being replaced retries the turn the same
    // way it reattaches after a yield: the Agent is still working. That
    // includes a store call anywhere in the turn (a memory lease check after
    // the answer, say) failing because its Durable Object is being replaced.
    const err = !(caught instanceof AgentPromptFailure) && isStateStoreDisconnect(caught)
      ? new StateStoreUnavailable()
      : caught;
    if (err instanceof AgentObservationYield || err instanceof StateStoreUnavailable) yielded = true;
    // A workspace runner can lose the acknowledgement of a sealed answer.
    // Keep the original admission open for reconciliation. A failed terminal
    // would conflict with the usage recorded alongside that answer.
    const pendingWorkspace = workspaceUsagePending && err instanceof AgentPromptFailure && err.recoveryRequired;
    if (!stopping && !pendingWorkspace && !(err instanceof AgentPromptFailure && err.retryable)) {
      await usageRecorder?.recordFailure();
    }
    throw err;
  } finally {
    try {
      // An attempt that ended before its opening status writes landed leaves none in flight.
      await openingStatusShown;
      await joinTitle?.();
      await usageRecording;
      await publicDeliveries;
      // A yielded turn is still running: it ends nothing a reattaching attempt
      // needs (its status and acknowledgment), the same as an attempt the
      // platform killed mid-observation.
      if (yielded) {
        if (!terminalStatusFinished) statusTurn.close();
      } else {
        // A V3 retry/recovery attempt keeps its acknowledged activity visible.
        // Legacy presentations retain their prior best-effort finally cleanup.
        if (!terminalStatusFinished) {
          if (frozenPresentation?.schemaVersion === 3) {
            statusTurn.close();
          } else {
            await statusTurn.finish(async () => { await presenter.clearStatus(); });
          }
        }
        await removeWorkAcknowledgment();
      }
      // After a Clef basis the classifier is still answering for its late labels
      // and its usage record; both land here, within the classifier's own bound.
      await latePlan;
      await judgment?.settled;
      // A thread read the turn did not use (it did not dispatch) ends here too.
      await earlyThreadReadSettled;
      // Work writes queued behind a slow Work store are recorded now, within a
      // bound. The reply and its cleanup are done, so the user waits for none of
      // them. A yielded turn waits too: work left running after the alarm
      // returns may never land, and the attempt that reattaches needs the
      // execution this one opened.
      await deliveryLifecycle?.settled();
    } finally {
      // An alarm may finish before a carried job. Keep this attempt's
      // observation through its own usage and Work cleanup, even on a yield.
      workspace?.release();
    }
  }
}

/**
 * Check the Agent View stream's age while the turn waits on its agent: at
 * once (a reattached turn may hold an old stream) and every
 * AGENT_VIEW_STREAM_AGE_CHECK_MS. Checks never overlap and never throw.
 */
function watchAgentViewStreamAge(
  presentation: Pick<SlackAgentViewPresentation, 'retireAgedStream'>,
): { stop(): Promise<void> } {
  let running: Promise<unknown> = presentation.retireAgedStream();
  const timer = setInterval(() => {
    running = running.then(() => presentation.retireAgedStream());
  }, AGENT_VIEW_STREAM_AGE_CHECK_MS);
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}

/** Repair only adapter-owned, already-delivered Slack artifacts. The answer
 * tombstone remains authoritative, so this path can never re-enter the model
 * or post another final. */
export async function repairSlackInteractionProgress(
  turn: NormalizedSlackTurn,
  assignment: ResolvedAssignment,
  progress: SlackInteractionProgress,
  client: WebClient,
  onProgress: (patch: SlackInteractionProgressPatch) => void | Promise<void>,
): Promise<void> {
  const presenter = new WebClientPresenter(client, {
    channelId: turn.channelId,
    threadTs: turn.threadTs,
    agentName: assignment.agent.name,
    agentId: assignment.agent.id,
    modelLabel: resolvedAssignmentModel(assignment),
    userId: turn.userId,
    workspaceId: turn.workspaceId,
  });
  const checklistProgress = progress.checklist;
  if (checklistProgress?.cleanup === 'pending') {
    if (checklistProgress.supersededByNative) {
      await presenter.deleteWorkChecklist(checklistProgress.messageTs);
    } else {
      const intent = turn.interactionIntent;
      if (intent?.disposition === 'work') {
        await presenter.updateWorkChecklist(
          checklistProgress.messageTs,
          intent.checklist,
          checklistProgress.terminal === 'error' ? 'failed' : true,
        );
      }
    }
    await onProgress({
      checklist: { ...checklistProgress, cleanup: 'done' },
    });
  }
  const acknowledgment = progress.acknowledgment;
  if (acknowledgment?.created && acknowledgment.cleanup === 'pending') {
    await removeSlackReceipt(client, acknowledgment);
    await onProgress({
      acknowledgment: { ...acknowledgment, cleanup: 'done' },
    });
  }
}

async function recordExplicitInteractionClassifierUsage(input: {
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  classification: SlackInteractionClassification;
  requestedModel: string | null;
  platformEnv: PlatformEnv | undefined;
  options: RunTurnOptions;
}): Promise<void> {
  const enabled = input.options.usageRecordingEnabled ??
    usageRuntimeRecordingEnabled(input.platformEnv);
  if (!enabled) return;
  // Deterministic edge rules invoke no provider and therefore create no usage.
  if (!input.classification.result && !input.classification.failed) return;
  const direct = slackTurnSurface(input.turn) === 'direct';
  const operationId =
    `classification:${input.turn.workspaceId}:${input.turn.channelId}:${input.turn.eventId}`;
  const recorder = new InteractionUsageRecorder({
    operationId,
    executionId: `classification-exec:${input.turn.eventId}`,
    startedAt: slackTimestampMs(input.turn.messageTs) ?? Date.now(),
    workspaceId: input.turn.workspaceId,
    channelId: input.turn.channelId,
    channelLabel: direct
      ? 'Direct message'
      : input.assignment.channelLabel ?? input.turn.channelId,
    conversationKind: direct ? 'direct_message' : 'named_channel',
    agentId: input.assignment.agentId,
    agentLabel: input.assignment.agent.name,
    requestedModel: input.requestedModel,
    requesterMembershipId: input.turn.actorMembershipId ?? null,
    executionPrincipalId: input.assignment.agentId,
    ...(input.assignment.modelAttribution
      ? { modelAttribution: input.assignment.modelAttribution }
      : {}),
    credentialRefId: input.assignment.modelCredential?.credentialRefId ?? null,
    credentialVersion: input.assignment.modelCredential?.version ?? null,
    store: input.options.usageStore ?? getUsageStore(input.platformEnv),
    ...(input.options.runId ? { runId: input.options.runId } : {}),
    ...(input.platformEnv ? { platformEnv: input.platformEnv } : {}),
    ...(input.options.usageWriteBudgetMs === undefined
      ? {}
      : { writeBudgetMs: input.options.usageWriteBudgetMs }),
    ...(input.options.onUsagePersistence
      ? { onPersistence: input.options.onUsagePersistence }
      : {}),
  });
  await recorder.admit();
  const usage = interactionReportedUsage(input.classification.result?.reportedUsage);
  await recorder.recordTerminal({
    status: input.classification.failed ? 'failed' : 'completed',
    usage,
    returnedModel: input.classification.result?.returnedModel ?? null,
    unknownReason: input.classification.failed
      ? 'provider_request_unknown'
      : 'usage_not_reported',
  });
  await recorder.repairAfterTerminal();
}

function resolveReactionCoordinate(
  turn: NormalizedSlackTurn,
  target: 'trigger' | 'thread_root' | 'latest_user',
): { channelId: string; messageTs: string } {
  if (target === 'thread_root') {
    return { channelId: turn.channelId, messageTs: turn.threadTs };
  }
  return {
    channelId: turn.channelId,
    messageTs: turn.reactionTargetTs ?? turn.messageTs,
  };
}

async function createSlackShadowLifecycle(input: {
  runId: string;
  attemptNumber: number;
  fencingToken?: number;
  assignment: ResolvedAssignment;
  canonicalModel: string;
  /** Absent for a turn the host answers without a Flue instance. */
  flueInstanceRef?: string;
  /** The subscription pays, so the run names no catalog route and no key. */
  subscription: boolean;
  platformEnv: PlatformEnv | undefined;
  workStore?: WorkStore;
  settingsStore?: SettingsStore;
  mode: 'observe' | 'enforce';
  resumeSettled?: boolean;
}): Promise<ShadowWorkLifecycle | undefined> {
  try {
    const store = input.workStore ?? getWorkStore(input.platformEnv);
    const routeEvidence = input.subscription ? {} : safeRuntimeModelRouteEvidence(
      input.canonicalModel,
      await resolveProviderAuthRoute(input.canonicalModel, input.settingsStore ?? getSettingsStore(input.platformEnv)),
      input.assignment.modelCredential,
      input.platformEnv,
    );
    // Awaited here so a rejection reaches the catch: in observe mode a resume
    // whose execution was never created (its first attempt hit a slow store)
    // continues without the shadow lifecycle instead of failing every attempt.
    return await createWorkExecutionLifecycle(store, {
      runId: input.runId,
      attemptNumber: input.attemptNumber,
      ...(input.fencingToken === undefined ? {} : { fencingToken: input.fencingToken }),
      executorKind: 'agent',
      agentName: input.assignment.agent.id,
      canonicalModel: input.canonicalModel,
      ...(input.flueInstanceRef ? { flueInstanceRef: input.flueInstanceRef } : {}),
      routeEvidence,
      ...(input.resumeSettled ? { resumeSettled: true } : {}),
    }, {
      mode: input.mode,
      // The turn awaits the queue once its reply and cleanup are done.
      queueReplyStages: true,
    });
  } catch (error) {
    if (input.mode === 'enforce') throw error;
    console.warn('[work] shadow lifecycle initialization failed; legacy execution will continue');
    return undefined;
  }
}

interface SlackRunReview {
  session?: RunReviewSession | undefined;
  context?: SlackTurnContext;
  answer?: string;
  error?: unknown;
  model?: AgentDispatchResult['returnedModel'];
  /** The turn's one read of its settled history, shared with its steps. */
  readHistory?: () => ReturnType<typeof readAgentHistoryBounded>;
}

const RUN_REVIEW_SURFACES = {
  channel: 'channel',
  im: 'dm',
  mpim: 'group_dm',
} as const satisfies Record<ReturnType<typeof slackConversationKind>, string>;

// A settled response folds into one history message, so the newest few hold it.
const RUN_REVIEW_HISTORY_MESSAGES = 20;

function slackRunReviewEnding(
  turn: NormalizedSlackTurn,
  runId: string,
  agentId: string,
  options: RunTurnOptions,
  platformEnv: PlatformEnv | undefined,
  review: SlackRunReview,
  outcome: RunReviewOutcome,
): RunReviewEnding {
  const receipt = options.flueDispatch?.dispatchReceipt;
  const instanceId = options.flueDispatch?.dispatchEnvelope?.instanceId;
  const latency = options.turnLatency;
  const model = review.model;
  return {
    runId,
    agentId,
    ...(model ? { model: model.id.includes('/') ? model.id : `${model.provider}/${model.id}` } : {}),
    ...slackRunReviewConversation(turn, review.context),
    ...(review.answer === undefined ? {} : { answer: review.answer }),
    outcome,
    ...(review.error === undefined ? {} : { error: runReviewError(review.error) }),
    ...(latency?.receivedAt === undefined ? {} : { receivedAt: latency.receivedAt }),
    ...(latency?.admittedAt === undefined ? {} : { admittedAt: latency.admittedAt }),
    // A settlement saved by an earlier attempt is replayed without observing
    // its stream; its steps are read back once, from the settled history.
    ...(receipt && instanceId
      ? {
          history: {
            submissionId: receipt.submissionId,
            read: review.readHistory ?? (() => readAgentHistoryBounded(platformEnv, instanceId, RUN_REVIEW_HISTORY_MESSAGES)),
          },
        }
      : {}),
  };
}

function slackFailureKind(error: unknown, settlement: FlueSettlementCheckpointV1 | undefined): SlackFailureKind {
  if (settlement && settlement.outcome !== 'completed') return settlement.failureKind;
  return error instanceof AgentPromptFailure ? error.kind : 'agent';
}

function fundingRefusal(error: unknown): PlatformFundingRefusal | undefined {
  if (!(error instanceof AgentPromptFailure)) return undefined;
  return error.kind === 'credits-exhausted' ? error.outOfUsage ?? { kind: 'credits_exhausted' } : error.dailyLimit;
}

function agentFailureSafeCode(error: unknown): string {
  if (!(error instanceof AgentPromptFailure)) return 'agent_failed';
  switch (error.kind) {
    case 'provider': return 'provider_failed';
    case 'invalid-output': return 'invalid_model_output';
    case 'openai-subscription-reconnect': return 'subscription_reconnect';
    case 'openai-subscription-quota': return 'subscription_quota';
    case 'openai-subscription-policy': return 'subscription_policy';
    case 'credits-exhausted': return 'credits_exhausted';
    case 'daily-limit': return 'daily_limit';
    default: return 'agent_failed';
  }
}

function agentFailureBeforeModelInvocation(error: unknown): boolean {
  if (!(error instanceof AgentPromptFailure)) return false;
  return [
    'openai-subscription-reconnect',
    'openai-subscription-policy',
  ].includes(error.kind);
}

/**
 * On Cloudflare the Agent runs in its own Durable Object, where every settings
 * read is an RPC back into the state object. Freeze what its tools read so
 * they do not call back per tool: local reads in the state object, RPCs like
 * every other read in a thread runner, started here so they overlap the
 * context read.
 */
function turnEnvelopeBuilder(
  plan: RuntimePlanV2 | undefined,
  settings: SettingsStore | undefined,
  config: AppStores['config'] | undefined,
  env: PlatformEnv | undefined,
  timeline?: TurnLatencyContext['timeline'],
): { buildTurnEnvelope?: () => Promise<TurnEnvelopeV1 | undefined> } {
  if (!plan || !isCloudflareTarget()) return {};
  const building = import('./turn-envelope-builder.ts').then(({ buildTurnEnvelope }) => buildTurnEnvelope({
    plan,
    settings: settings ?? getSettingsStore(env),
    config: config ?? getConfigStore(env),
    ...(env ? { env } : {}),
  })).then(envelope => {
    timeline?.mark('envelopeReady');
    return envelope;
  });
  building.catch(() => undefined);
  return { buildTurnEnvelope: () => building };
}

/**
 * The thread instance's previous turn, if this turn continues its transcript.
 * A failed read degrades to a full bounded context: repeating rows the
 * transcript holds is harmless; omitting ones it lacks is not. A native
 * engine starts fresh each turn. It can use the same watermark only
 * after both the Agent and its blank process confirm transcript support.
 */
async function readThreadContinuation(
  options: Pick<RunTurnOptions, 'getThreadContinuation' | 'replayText'>,
  decision: FrozenRuntimePlanDecision | undefined,
  turn: NormalizedSlackTurn,
): Promise<SlackThreadContinuation | undefined> {
  if (
    !decision || !options.getThreadContinuation || options.replayText !== undefined
  ) return undefined;
  try {
    return await options.getThreadContinuation(
      decision.runtimePlan.conversation.continuityKey,
      decision.instanceId,
      turnRequestTs(turn),
    );
  } catch {
    console.warn('[chickpea] thread continuation read failed; sending the full bounded context');
    return undefined;
  }
}

export async function freezeRuntimePlanForTurn(input: {
  turn: NormalizedSlackTurn;
  /** What the person asked across the request's messages; the turn's own text by default. */
  requestText?: string;
  assignment: ResolvedAssignment;
  platformEnv: PlatformEnv | undefined;
  settingsStore?: SettingsStore;
  configStore?: ReturnType<typeof getConfigStore>;
  /** Only compilation needs it, so every read below runs while it resolves. */
  memoryEpoch: Promise<number>;
  persist?: (candidate: RuntimePlanV2) => FrozenRuntimePlanDecision | Promise<FrozenRuntimePlanDecision>;
  getBoundRuntimePlan?: RunTurnOptions['getBoundRuntimePlan'];
  resolveRunPlan?: typeof resolveAgentRunPlanParts;
}): Promise<{
  decision: FrozenRuntimePlanDecision;
  unavailableFallback: boolean;
}> {
  const installation = installationOwnershipOf(input.platformEnv);
  // A hosted plan names a Flue instance of its installation, which must be
  // in the installation's object inventory before anything addresses it:
  // only the store that records it (TurnJobStore.freezeRuntimePlan) may
  // freeze one. Standalone keeps no inventory.
  if (installation && !input.persist) {
    throw new InstallationContextError(
      'installation_context_invalid',
      'A hosted turn must record its runtime plan before using it.',
    );
  }
  const configStore = input.configStore ?? getConfigStore(input.platformEnv);
  const canonicalModel = resolvedAssignmentModel(input.assignment);
  if (!canonicalModel) {
    throw new Error('Runtime plan compilation requires a frozen model.');
  }
  const { routeAssignment, freezeToolSelections, assignmentForPlan, workspaceVendor } = await import('../config/model-routing.ts');
  // Keep the OpenAI view already read for routing or tool selection. A null
  // frozen choice alone cannot distinguish a subscription from a missing key.
  let openai: import('../config/model-routing.ts').ModelConnection | undefined;
  const choices: Pick<ConfigStore, 'getModelConnection'> = {
    async getModelConnection(vendor, env) {
      const view = await configStore.getModelConnection(vendor, env);
      if (vendor === 'openai') openai = view;
      return view;
    },
  };
  // The runner may be cold even though admission saw a published model.
  // These settings are in the turn's existing state-read batch.
  if (input.assignment.modelRoute?.payer === 'workspace-subscription') {
    const { loadEngineModels } = await import('../model-catalog/refresh.ts');
    await loadEngineModels(input.settingsStore ?? getSettingsStore(input.platformEnv), input.platformEnv);
  }
  const assignment = await routeAssignment({ ...input.assignment, model: canonicalModel }, choices, input.platformEnv,
    input.assignment.modelRoute ? input.turn : undefined);
  const route = assignment.modelRoute;
  if (!route || assignment.modelUnavailable) {
    throw (await import('../config/installation-model-access.ts')).providerSetupRequired(canonicalModel.split('/')[0]!, true);
  }
  const engine = route.harness !== 'standard' ? {
    resolvedModel: (await import('../agents/engine-route.ts')).engineRuntimeModel({ engine: route.harness }, canonicalModel),
  } : undefined;
  const selections = !engine && await turnReads()?.hasModelSelections?.()
    ? await freezeToolSelections(choices, input.platformEnv) : undefined;
  const imageSelection = openai;
  const [parts, previous] = await Promise.all([
    (input.resolveRunPlan ?? resolveAgentRunPlanParts)({
      assignment,
      model: canonicalModel,
      ...(selections ? { toolSelections: selections } : {}),
      workspaceId: input.turn.workspaceId,
      ...(input.turn.actorMembershipId
        ? { connections: { actorMembershipId: input.turn.actorMembershipId, config: configStore } }
        : {}),
      env: input.platformEnv,
      settings: input.settingsStore ?? getSettingsStore(input.platformEnv),
      roles: configStore,
      ...(imageSelection && { imageSelection: async () => imageSelection }),
      ...engine,
    }),
    input.turn.actorMembershipId
      ? input.getBoundRuntimePlan?.(
          opaqueId('agent', slackAgentContinuityKey(input.turn, input.assignment)), turnRequestTs(input.turn),
          input.turn.actorMembershipId, input.assignment.agentId,
        )
      : undefined,
  ]);
  const sameActorThread = previous && input.turn.actorMembershipId &&
    previous.actorMembershipId === input.turn.actorMembershipId &&
    previous.agentId === input.assignment.agentId &&
    previous.ownerIncarnation === (input.assignment.ownerIncarnation ?? 1) &&
    previous.conversation.workspaceId === input.turn.workspaceId &&
    previous.conversation.channelId === input.turn.channelId &&
    previous.conversation.threadTs === input.turn.threadTs;
  const frontDesk = compileFrontDeskPlan(input.turn, input.assignment);
  const toolSelections = !engine && (parts.imageCapability.filled || parts.codingWorkspace || parts.directCodingWorkspace)
    ? selections ?? await freezeToolSelections(choices, input.platformEnv) : undefined;
  // Without a batch, tool choices arrive after role resolution. A native
  // OpenAI reply also has a selection, even though it freezes no tool keys.
  if (!selections && parts.imageCapability.filled && openai?.method === 'subscription') {
    const { pictureCompanion, usablePictureSubscription } = await import('../images/provider.ts');
    if (pictureCompanion(input.platformEnv) && await usablePictureSubscription(openai, input.platformEnv)) {
      parts.imageCapability = workspacePictureCapability();
    }
  }
  const admitted = await assignmentForPlan(assignment, configStore, input.platformEnv, selections ?? toolSelections);
  const candidate = compileAgentRunPlan({ ...parts, assignment: admitted }, {
    ...(admitted.modelRoute && toolSelections ? { toolSelections } : {}),
    ...(installation ? { installation } : {}),
    turn: input.turn,
    // The constant guidance opens the agent's system prompt in code
    // (shared-prefix.ts); the plan carries only what names this Agent.
    instructions: slackTenantInstructions(input.assignment),
    memoryEpoch: await input.memoryEpoch,
    request: selectConnectionsForRequest({
      connections: parts.connections,
      requestText: input.requestText ?? input.turn.text,
      ...(sameActorThread && previous.connectionSelections ? { previousSelections: previous.connectionSelections } : {}),
    }),
    ...(frontDesk ? { frontDesk } : {}),
  });
  if (installation && route.payer === 'workspace-subscription') {
    const { warmRefusal, routeRefusal } = await import('../config/hosted-engine.ts');
    if (!input.platformEnv || !workspaceVendor(route.provider) ||
        await warmRefusal(input.platformEnv, route.provider) || routeRefusal(input.platformEnv, candidate)) {
      throw new (await import('../agents/engine-route.ts')).EngineReplyRefused();
    }
  }
  const decision = input.persist
    ? await input.persist(candidate)
      : {
        runtimePlan: candidate,
        instanceId: deriveRuntimePlanInstanceId(candidate),
      };
  if (
    decision.runtimePlan.conversation.continuityKey !==
    candidate.conversation.continuityKey
  ) {
    throw new Error('Frozen RuntimePlanV2 belongs to another Slack conversation.');
  }
  const { hasImplicitKeys, rememberImplicitKeys } = await import('../agents/turn-selections.ts');
  if (!admitted.modelRoute && decision.runtimePlan.harnessRevision === candidate.harnessRevision) {
    rememberImplicitKeys(decision.runtimePlan);
  } else if (hasImplicitKeys(decision.runtimePlan)) {
    // A store may reuse another admission's object. Leave that turn's mark alone.
    return { decision: { ...decision, runtimePlan: { ...decision.runtimePlan } }, unavailableFallback: parts.sandboxUnavailableFallback };
  }
  return { decision, unavailableFallback: parts.sandboxUnavailableFallback };
}

/** An answer whose delivery no Agent creation or hand-off decides: the lease alone fences it. */
function plainAnswer(result: AgentDispatchResult): boolean {
  return !result.agentCreationTerminal && !result.frontDeskHandoff;
}

/**
 * The operator's line for a turn whose memory lease ends it in the generic
 * failure notice; the notice itself says nothing more (see
 * docs/runbooks/runtime-observability.md). A quarantined turn's lease always
 * fails, so it says the memory was quarantined instead.
 */
function logMemoryLeaseFailure(stage: 'before_run' | 'after_run', agentId: string, quarantined: boolean): void {
  const reason = quarantined ? 'memory_quarantined' : 'memory_delivery_lease_rejected';
  console.warn({ event: 'chickpea.turn.agent_failure', reason, stage, agentId });
}

/**
 * The other bots whose posts in this turn's context are Agents' replies:
 * teammates' own apps and, with the Agent-app port, every bot this
 * installation answers as other than the one reading, and every Agent app,
 * removed ones too, by its app ID.
 */
async function siblingAgents(
  assignment: Pick<ResolvedAssignment, 'teammates'>,
  reader: Pick<SlackInstallationExecutionContext, 'botUserId' | 'agentApps'> | undefined,
  config: Pick<ConfigStore, 'listAgentAppBots' | 'getWorkspaceInstallation'>,
  workspaceId: string,
): Promise<{ siblingBotUserIds: string[]; siblingAppIds: string[] }> {
  const readerBotUserId = reader?.botUserId;
  const teammates = (assignment.teammates ?? []).flatMap((teammate) => 'botUserId' in teammate ? [teammate.botUserId] : []);
  const appBots = await listAgentAppBots(config, reader);
  const apps = agentAppSiblings(appBots);
  const installationBot = appBots.length ? (await config.getWorkspaceInstallation(workspaceId))?.botUserId : undefined;
  const bots = new Set([...teammates, ...(installationBot ? [installationBot] : []), ...apps.siblingBotUserIds]);
  if (readerBotUserId) bots.delete(readerBotUserId);
  return { siblingBotUserIds: [...bots], siblingAppIds: apps.siblingAppIds };
}

/**
 * Who a turn's replies come from (docs/runbooks/slack-message-identity.md):
 * the owner its run froze at admission, or the Agent itself for a turn with
 * no frozen presentation. A `chickpea` owner posts as the installation's
 * bot: no custom name or avatar reaches Slack, and its footer names Chickpea.
 */
export function turnReplySender(
  assignment: ResolvedAssignment,
  visibleOwner: SlackPresentationOwner | undefined,
  agentAvatarUrl: string | undefined,
): { agentName: string; agentAvatarUrl?: string } {
  if (visibleOwner?.kind === 'selected_agent') {
    return { agentName: visibleOwner.persona.name, agentAvatarUrl: visibleOwner.persona.avatarUrl };
  }
  if (visibleOwner?.kind === 'agent_app') return { agentName: visibleOwner.agentName };
  if (visibleOwner?.kind === 'chickpea') return { agentName: CHICKPEA_AGENT_NAME };
  return { agentName: assignment.agent.name, ...(agentAvatarUrl ? { agentAvatarUrl } : {}) };
}

/**
 * Deliver ONLY the sanitized generic failure final — the relay alarm's
 * last-ditch on the terminal attempt, when `runTurn` itself kept throwing (a
 * genuine delivery failure, not an agent execution failure, which runTurn
 * already surfaces as a categorized final and returns). Best-effort: the caller swallows
 * its errors (if Slack is the thing that is failing, this post fails too).
 * It posts under the same sender as the turn's replies: `presentation` names
 * the run whose frozen owner decides it, and the settings store whose pinned
 * public URL the replies' footer and avatar use.
 */
export async function deliverAgentFailureFinal(
  turn: NormalizedSlackTurn,
  assignment: ResolvedAssignment,
  client: WebClient,
  platformEnv?: PlatformEnv,
  onPublicMessageDelivered?: RunTurnOptions['onPublicMessageDelivered'],
  presentation?: {
    state?: Pick<SlackPresentationStatePort, 'getRunPresentation'>;
    runId?: string;
    settingsStore?: SettingsStore;
  },
): Promise<void> {
  const resolvedModel = resolvedAssignmentModel(assignment);
  const state = presentation?.state;
  const runId = presentation?.runId;
  const [publicUrl, frozenPresentation] = await Promise.all([
    resolveSlackPublicUrl(platformEnv, presentation?.settingsStore),
    state && runId
      ? (async () => state.getRunPresentation(runId))().catch(() => {
          // The notice still posts, under the sender a turn without one uses.
          console.warn('[chickpea] failure final could not read its run presentation');
          return undefined;
        })
      : undefined,
  ]);
  const visibleOwner = frozenPresentation?.schemaVersion === 3 ? frozenPresentation.owner : undefined;
  const sender = turnReplySender(
    assignment,
    visibleOwner,
    agentAvatarUrlForPresentation(assignment.agent, publicUrl, agentAvatarInstallation(platformEnv)),
  );
  const presenter = new WebClientPresenter(client, {
    channelId: turn.channelId,
    threadTs: turn.threadTs,
    ...sender,
    ...(visibleOwner ? { visibleOwner } : {}),
    agentId: assignment.agent.id,
    modelLabel: resolvedModel,
    publicUrl,
    userId: turn.userId,
    workspaceId: turn.workspaceId,
  }, undefined, {
    ...(onPublicMessageDelivered
      ? { onPublicDelivery: onPublicMessageDelivered }
      : {}),
  });
  await presenter.deliverFinal(failureFinalText(turn, agentFailureTextIn(turn.channelId)), 'plain_text');
}

/** A setup's wake that fails before it replies still tells the person the setup finished. */
function failureFinalText(turn: Pick<NormalizedSlackTurn, 'setupWake'>, text: string): string {
  return turn.setupWake ? `${turn.setupWake.notice}\n\n${text}` : text;
}
