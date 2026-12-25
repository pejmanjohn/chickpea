import { NamedError } from '../core-error.ts';
import type { SlackArtifactReceipt } from '../slack/artifact-receipts.ts';
import type { SlackTablePresentation } from '../slack/table-presentation.ts';
import type { InteractiveSurfaceSpec } from '../slack/ui/interactive-tools.ts';
import type { DisplaySurfaceSpec } from '../slack/ui/surface.ts';
import type { AuditEvent, AuditEventFilter } from '../audit/types.ts';
import type { ProviderAuthRoute } from '../config/runtime-model.ts';
import type { SourceVisibility } from '../work/types.ts';
import type { RoutineDayPostStore, RoutineDeliveryClaim, RoutineReportDay } from './day-post-types.ts';
import type { RoutineEventStore } from './event-types.ts';
import type { RoutineRecipeStore } from './recipe-types.ts';
import type {
  RoutineNoticeDeliveryStatus,
  RoutineNoticeKind,
  RoutineRecoveryStore,
  RoutineSideEffectSummary,
} from './recovery-types.ts';

export const SCHEDULE_UNAVAILABLE = 'schedule_unavailable';

export type RoutineState = 'pending_authority' | 'active' | 'paused' | 'disabled' | 'completed';
/** `event`: started by an outside event, never by the clock (docs/design/event-triggers.md). */
type RoutineTriggerKind = 'schedule' | 'once' | 'event';
export type RoutineOutputPolicy = 'post' | 'post_on_change';
type RoutineAuthorityMode = 'live_channel_v1' | 'live_direct_member_v1';
export type RoutineDestination =
  | { kind: 'channel'; channelId: string; threadTs?: string }
  | {
      kind: 'direct_thread';
      conversationId: string;
      threadTs: string;
      ownerMembershipId: string;
    };
type RoutineActorClass = 'member' | 'operator' | 'system';
type RoutineControlAction = 'pause' | 'resume' | 'disable';
export type RoutineRunStatus =
  | 'queued'
  | 'admitting'
  | 'running'
  | 'succeeded'
  | 'no_op'
  | 'failed'
  | 'skipped'
  | 'cancelled'
  | 'superseded';
/** What started a run: its routine's own trigger kind, or a person. */
type RoutineTriggerSource = RoutineTriggerKind | 'run_now';
type RoutineAdmissionStatus =
  | 'attempting'
  | 'attached'
  | 'superseded'
  | 'unknown'
  | 'failed';

export type RoutineFailureClass =
  | 'creator_ineligible'
  | 'channel_ineligible'
  | 'assignment_missing'
  | 'access_denied'
  | 'credential_unavailable'
  | 'policy_denied'
  | 'capacity_limited'
  | 'spend_limited'
  | 'schedule_invalid'
  | 'admission_unknown'
  | 'workflow_interrupted'
  | 'deadline_exceeded'
  | 'tool_failed'
  | 'unknown_external_outcome'
  | 'result_invalid'
  | 'slack_rate_limited'
  | 'direct_thread_unavailable'
  | 'channel_destination_unavailable'
  | 'delivery_unknown'
  | 'internal_error';

export interface RoutineDefinitionContent {
  name: string;
  description: string;
  taskText: string;
  triggerKind: RoutineTriggerKind;
  scheduleInput: string;
  scheduleJson: string;
  timezone: string;
  outputPolicy: RoutineOutputPolicy;
  authorityMode: RoutineAuthorityMode;
}

export interface RoutineScheduleReservation {
  windowStart: number;
  count: number;
}

export interface RoutineDefinition extends RoutineDefinitionContent {
  id: string;
  /** Canonical Work links are present only on dual-written rows. */
  workId?: string | null;
  bindingId?: string | null;
  workspaceId: string;
  channelId: string;
  destination: RoutineDestination;
  creatorUserId: string;
  state: RoutineState;
  version: number;
  /** Last saved definition revision; controls do not change its authority binding. */
  authorityBindingVersion?: number;
  nextRunAt: number | null;
  lastScheduledAt: number | null;
  lastFinishedAt: number | null;
  consecutiveFailures: number;
  lastChangeKeyHash: string | null;
  projectedDailyStarts: number;
  reservationWindows: RoutineScheduleReservation[];
  createdAt: number;
  createdBy: string | null;
  updatedAt: number;
  updatedBy: string | null;
  pausedAt: number | null;
  pausedBy: string | null;
  pausedReason: string | null;
  disabledAt: number | null;
  disabledBy: string | null;
  disabledReason: string | null;
  deletedAt: number | null;
  deletedBy: string | null;
}

export interface RoutineRevision {
  routineId: string;
  version: number;
  definition: RoutineDefinitionContent | null;
  definitionHash: string;
  actorId: string | null;
  actorClass: RoutineActorClass;
  confirmationId: string | null;
  provenance: RoutineRequestProvenance | null;
  /** Where the save was made. Absent on a control, and on a save made before saves recorded it. */
  saveSurface?: RoutineSaveSurface;
  createdAt: number;
}

/**
 * Where a person saved a routine: in Slack (a turn of theirs, or a retry of
 * it), over the management MCP, or in Admin. A scheduled run reads from it
 * whom the member named.
 */
export type RoutineSaveSurface = 'slack' | 'mcp' | 'admin';

type RoutineRequestSourceKind = 'slack_request' | 'slack_clone';
type RoutineAuthoritySource = 'current_request' | 'previous_revision' | 'cloned_revision';

export interface RoutineRequestProvenanceInput {
  sourceKind: RoutineRequestSourceKind;
  requestText: string;
  eventId: string;
  messageTs: string;
  threadTs: string;
  authoritySource: RoutineAuthoritySource;
  sourceRoutineId?: string | null;
  sourceRoutineVersion?: number | null;
}

export type RoutineRequestProvenance = Omit<
  RoutineRequestProvenanceInput,
  'requestText' | 'sourceRoutineId' | 'sourceRoutineVersion'
> & {
  requestHash: string;
  sourceRoutineId: string | null;
  sourceRoutineVersion: number | null;
  definitionHash: string;
  requestText: string | null;
};

export type RoutineConfirmationDraft =
  | {
      action: 'create';
      routineId: string;
      definition: RoutineDefinitionContent;
      /** Null exactly for an event trigger, which also reserves no starts. */
      nextRunAt: number | null;
      projectedDailyStarts: number;
      reservations: RoutineScheduleReservation[];
    }
  | {
      action: 'edit';
      routineId: string;
      expectedVersion: number;
      definition: RoutineDefinitionContent;
      /** Null exactly for an event trigger, which also reserves no starts. */
      nextRunAt: number | null;
      projectedDailyStarts: number;
      reservations: RoutineScheduleReservation[];
    }
  | { action: 'delete'; routineId: string; expectedVersion: number };

export interface RoutineConfirmation {
  id: string;
  tokenHash: string;
  actorId: string;
  actorClass: RoutineActorClass;
  workspaceId: string;
  channelId: string;
  draft: RoutineConfirmationDraft;
  baseVersion: number | null;
  previewHash: string;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
}

export interface PutRoutineConfirmationInput {
  confirmationId: string;
  tokenHash: string;
  actorId: string;
  actorClass: RoutineActorClass;
  workspaceId: string;
  channelId: string;
  draft: RoutineConfirmationDraft;
  previewHash: string;
}

export interface CancelRoutineConfirmationInput {
  tokenHash: string;
  actorId: string;
  workspaceId: string;
  channelId: string;
}

export interface ConfirmRoutineInput {
  tokenHash: string;
  actorId: string;
  workspaceId: string;
  channelId: string;
  previewHash: string;
  idempotencyKey: string;
}

export interface SaveRoutineInput {
  actorId: string;
  actorClass: RoutineActorClass;
  workspaceId: string;
  channelId: string;
  /** Omitted legacy callers retain the existing Channel destination. */
  destination?: RoutineDestination;
  draft: Exclude<RoutineConfirmationDraft, { action: 'delete' }>;
  provenance?: RoutineRequestProvenanceInput | null;
  /** Omitted, the revision records none, and its scheduled runs name nobody. */
  saveSurface?: RoutineSaveSurface;
  idempotencyKey: string;
  /** Resolved at Slack creation time; omitted callers fail closed to unknown. */
  sourceVisibility?: SourceVisibility;
}

export interface ActivateDirectRoutineInput {
  routineId: string;
  expectedVersion: number;
  expectedReferenceRevision: number;
  destinationBindingDigest: string;
}

type RoutineRecoveryDeliveryStatus =
  | 'pending'
  | 'accepted'
  | 'definitive_failure'
  | 'unknown';

export interface RoutineRecoveryDelivery {
  occurrenceId: string;
  claimedAt: number | null;
  status: RoutineRecoveryDeliveryStatus;
  messageTs: string | null;
  failureClass:
    | 'direct_thread_unavailable'
    | 'consecutive_failures'
    | 'unknown_external_outcome'
    | 'delivery_unknown'
    | 'event_daily_limit';
  updatedAt: number;
}

export interface ClaimRoutineRecoveryDeliveryInput {
  occurrenceId: string;
  at: number;
}

export interface DeferRoutineRecoveryDeliveryInput {
  occurrenceId: string;
  at: number;
}

export interface RecordRoutineRecoveryDeliveryInput {
  occurrenceId: string;
  outcome: Exclude<RoutineRecoveryDeliveryStatus, 'pending'>;
  at: number;
  messageTs?: string;
}

export interface ControlRoutineInput {
  routineId: string;
  expectedVersion: number;
  action: RoutineControlAction;
  actorId: string;
  actorClass: RoutineActorClass;
  reasonCode?: string;
  idempotencyKey: string;
}

export interface RoutineRun {
  id: string;
  /** Canonical Run link is absent on historical/legacy occurrences. */
  canonicalRunId?: string | null;
  idempotencyKey: string;
  routineId: string;
  routineVersion: number;
  scheduledFor: number;
  triggerSource: RoutineTriggerSource;
  requestedBy: string | null;
  status: RoutineRunStatus;
  failureClass: RoutineFailureClass | null;
  publicError: string | null;
  admissionOwner: string | null;
  admissionLeaseUntil: number | null;
  flueRunId: string | null;
  /** Historical Flue workflow id above remains read-only for legacy rows. */
  flueAgentEnvelope?: RoutineAgentDispatchEnvelope | null;
  flueAgentSettlement?: RoutineAgentSettlementV1 | null;
  queuedAt: number;
  admittedAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  resolvedAccessHash: string | null;
  resolvedAgentId: string | null;
  /** Immutable authority receipt captured for this admitted run. */
  resolvedAuthorityReceiptId: string | null;
  /** Immutable canonical actor captured for this admitted run. */
  resolvedRunsAsMembershipId: string | null;
  model: string | null;
  providerAuthRoute: ProviderAuthRoute | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costEstimate: number | null;
  costUnit: string | null;
  /** Present on dual-written rows; absent on older fixture/consumer shapes. */
  usageLedgerOperationId?: string | null;
  usageProvenance?: 'usage_ledger' | 'legacy_routine';
  usageCompleteness?: 'complete' | 'partial' | 'not_reported' | null;
  deadlineAt: number;
  sandboxSessionId: string | null;
  toolCallCount: number;
  deliveryStatus: 'none' | 'leased' | 'delivered' | 'unknown' | 'failed';
  deliveryLeaseUntil: number | null;
  deliveryChannelId: string | null;
  deliveryMessageTs: string | null;
  changeKeyHash: string | null;
  baselineChangeKeyHash: string | null;
  suppressedAsNoOp: boolean;
  skipReason: string | null;
  missedSlotCount: number;
  firstMissedAt: number | null;
  lastMissedAt: number | null;
  traceId: string | null;
  revision: RoutineDefinitionContent | null;
  revisionHash: string;
  // Recovery state (recovery-types.ts); absent on rows an older store returned.
  observationOwner?: string | null;
  observationLeaseUntil?: number | null;
  sideEffects?: RoutineSideEffectSummary | null;
  /** The one notice; `delivery*` is the result's. */
  noticeDeliveryStatus?: RoutineNoticeDeliveryStatus;
  noticeDeliveryLeaseUntil?: number | null;
  noticeDeliveryChannelId?: string | null;
  noticeDeliveryMessageTs?: string | null;
  noticeKind?: RoutineNoticeKind | null;
  deliveryAttempts?: number;
  deliveryThreadTs?: string | null;
  /** A run with more than one post: those Slack confirmed so far. Absent for one post. */
  deliveryPosts?: RoutineDeliveryPosts;
}

/**
 * The posts of a run with several, in order. Posts go one at a time, so only
 * the post at `posted.length` can be in doubt.
 */
export interface RoutineDeliveryPosts {
  channelId: string;
  /** The thread the first post went in; every later post goes there too. */
  threadTs?: string;
  posted: string[];
}

/** How many posts a run's settled result makes: its message and each of its more messages. */
export function routinePostCount(run: Pick<RoutineRun, 'flueAgentSettlement'>): number {
  const settlement = run.flueAgentSettlement;
  return 1 + (settlement?.outcome === 'completed' ? settlement.result.moreMessages?.length ?? 0 : 0);
}

export interface CreateRoutineOccurrenceInput {
  runId: string;
  idempotencyKey: string;
  routineId: string;
  routineVersion: number;
  scheduledFor: number;
  triggerSource: RoutineTriggerSource;
  requestedBy?: string | null;
  requesterMembershipId?: string;
  queuedAt: number;
  deadlineAt: number;
  skipReason?: string | null;
  missedSlotCount?: number;
  firstMissedAt?: number | null;
  lastMissedAt?: number | null;
}

export interface RoutineAdmissionAttempt {
  /** Projected by listAdmissions so a marked run can never fall back to workspace credentials. */
  engine?: 1;
  occurrenceId: string;
  attempt: number;
  attemptId: string;
  flueRunId: string | null;
  flueAgentReceipt: RoutineAgentReceiptV1 | null;
  invokeStartedAt: number;
  receiptAt: number | null;
  visibleAt: number | null;
  status: RoutineAdmissionStatus;
  safeError: string | null;
}

interface RoutineAgentDispatchEnvelopeV1 {
  schemaVersion: 1;
  attemptId: string;
  instanceId: string;
  idempotencyKey: string;
  message: string;
  initialData: unknown;
}

interface RoutineScheduleSignalV2 {
  kind: 'signal';
  type: 'schedule';
  body: string;
  attributes: {
    routineId: string;
    occurrenceId: string;
    workspaceId: string;
    conversationId: string;
    destinationKind: 'channel' | 'direct_thread';
    ownerAgentId: string;
    ownerMembershipId: string;
    threadTs: string;
    triggerSource: RoutineTriggerSource;
    scheduledFor: string;
    /** The Slack member the saved task runs as; absent on envelopes queued before it was stamped. */
    actorSlackUserId?: string;
    /**
     * The occurrence's start in milliseconds, which bounds its reads of the
     * destination. Its presence marks an envelope that carries the run's
     * Slack principal; older envelopes run without Slack tools.
     */
    startedAt?: string;
    /** Serialized Slack List IDs the host admitted for this occurrence. */
    admittedListIds?: string;
    /** The Agent app bot the occurrence speaks as; absent means Chickpea's bot. */
    speakerBotUserId?: string;
    /** The routine's timezone. */
    requesterTimezone?: string;
    /**
     * Serialized Slack user IDs the runs-as member named when they saved the
     * task, which a group DM or new channel may include. Absent when no
     * request of theirs names anyone.
     */
    namedPeople?: string;
  };
}

export interface RoutineAgentDispatchEnvelopeV2 {
  schemaVersion: 2;
  attemptId: string;
  instanceId: string;
  idempotencyKey: string;
  message: RoutineScheduleSignalV2;
  initialData: unknown;
}

export type RoutineAgentDispatchEnvelope =
  | RoutineAgentDispatchEnvelopeV1
  | RoutineAgentDispatchEnvelopeV2;

export interface RoutineAgentReceiptV1 {
  submissionId: string;
  acceptedAt: string;
  uid?: string;
  deduplicated?: true;
}

export interface RoutineAgentUsageV1 {
  requestedModel: string;
  returnedModel: { provider: string; id: string } | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  /** The part of `cacheWriteTokens` written for one hour; present only when non-zero. */
  cacheWrite1hTokens?: number;
  totalTokens: number | null;
  completeness: 'complete' | 'partial' | 'not_reported';
}

interface RoutineAgentCompletedResultV1 {
  status: 'succeeded' | 'no_op';
  message: string;
  /** Each posted on its own after `message`; earlier builds never write it. */
  moreMessages?: string[];
  changeKeyHash: string | null;
  suppressedAsNoOp: boolean;
  toolCallCount: number;
  usage: RoutineAgentUsageV1;
  /** Host-staged files to publish with the result; never model-authored. */
  artifacts?: SlackArtifactReceipt[];
  /** Added with scheduled posts' cards and buttons; earlier builds never write it. */
  components?: RoutineResultComponentsV1;
  /**
   * Each later post's components, aligned with `moreMessages`: entry i goes
   * with post i + 2, null for one with none, with no trailing null. Absent
   * when no later post has any. Earlier builds never write it, and post
   * later posts as text.
   */
  moreComponents?: Array<RoutineResultComponentsV1 | null>;
  completeness?: 'complete' | 'partial';
}

/**
 * What a scheduled post carries beside its text: the run's own component
 * calls, validated under the tools' rules when the run settled. Their
 * surfaces are recorded only once the post exists.
 */
export interface RoutineResultComponentsV1 {
  /** Cards, charts and details, in call order; they ride in the post. */
  display?: DisplaySurfaceSpec[];
  table?: SlackTablePresentation;
  /** An ask_user, offer_actions or request_form, posted under the post. */
  interactive?: InteractiveSurfaceSpec;
}

export type RoutineAgentSettlementV1 =
  | {
      schemaVersion: 1;
      outcome: 'completed';
      settledAt: number;
      result: RoutineAgentCompletedResultV1;
      sideEffects?: RoutineSideEffectSummary;
    }
  | {
      schemaVersion: 1;
      outcome: 'failed' | 'aborted';
      settledAt: number;
      failureClass: RoutineFailureClass;
      publicError: string;
      toolCallCount: number;
      usage: RoutineAgentUsageV1 | null;
      sideEffects?: RoutineSideEffectSummary;
    };

export interface StartRoutineAdmissionInput {
  occurrenceId: string;
  owner: string;
  leaseUntil: number;
  invokeStartedAt: number;
}

export interface ClaimDueRoutinesInput {
  now: number;
  owner: string;
  limit: number;
}

export interface RoutineDueClaimBatch {
  runs: RoutineRun[];
  scannedCount: number;
  deferredCount: number;
}

export interface RoutineMaintenanceResult {
  confirmationsPurged: number;
  reservationsPurged: number;
  scheduleActionsDeleted: number;
  recoveryNoticesReconciled: number;
  deliveryLeasesReconciled: number;
  deadlineRunsReconciled: number;
  runsDeleted: number;
  auditEventsDeleted: number;
}

export interface ResolveRoutineAdmissionInput {
  occurrenceId: string;
  attempt: number;
  outcome: 'absent' | 'unknown';
  at: number;
  safeError?: string | null;
}

export interface BeginRoutineOccurrenceInput {
  occurrenceId: string;
  flueRunId: string;
  startedAt: number;
  resolvedAccessHash?: string;
  resolvedAgentId?: string;
  model?: string;
  providerAuthRoute?: ProviderAuthRoute;
  traceId?: string;
}

export interface PrepareRoutineAgentDispatchInput {
  occurrenceId: string;
  attempt: number;
  startedAt: number;
  envelope: RoutineAgentDispatchEnvelope;
  resolvedAccessHash: string;
  resolvedAgentId: string;
  resolvedAuthorityReceiptId: string;
  resolvedRunsAsMembershipId: string;
  model: string;
  providerAuthRoute?: ProviderAuthRoute;
  traceId: string;
}

export interface RecordRoutineAgentReceiptInput {
  occurrenceId: string;
  attempt: number;
  receipt: RoutineAgentReceiptV1;
  at: number;
}

export interface RecordRoutineAgentSettlementInput {
  occurrenceId: string;
  settlement: RoutineAgentSettlementV1;
}

export interface TransitionRoutineRunInput {
  /** Transient diagnostic for the winning transition only. Never part of the stored settlement. */
  diagnostic?: import('../observability/run-failure.ts').RunFailure;
  occurrenceId: string;
  from: readonly RoutineRunStatus[];
  to: RoutineRunStatus;
  at: number;
  failureClass?: RoutineFailureClass | null;
  publicError?: string | null;
  skipReason?: string | null;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costEstimate?: number;
  costUnit?: string;
  usageLedgerOperationId?: string;
  usageProvenance?: 'usage_ledger' | 'legacy_routine';
  usageCompleteness?: 'complete' | 'partial' | 'not_reported';
  toolCallCount?: number;
  changeKeyHash?: string | null;
  suppressedAsNoOp?: boolean;
}

export interface ClaimRoutineDeliveryInput {
  occurrenceId: string;
  at: number;
  leaseUntil: number;
  /** `busy` while another run of the routine holds a lease within this day. */
  reportDay?: RoutineReportDay;
  threadTs?: string;
}

export interface RecordRoutineDeliveryInput {
  occurrenceId: string;
  outcome: 'delivered' | 'unknown' | 'failed';
  at: number;
  failureClass?: RoutineDeliveryFailureClass;
  channelId?: string;
  messageTs?: string;
  /** The thread the post went in, if it is a reply. An event run's store keeps it for the next about the same thing. */
  threadTs?: string;
  changeKeyHash?: string | null;
}

export type RoutineDeliveryFailureClass = Extract<RoutineFailureClass,
  'direct_thread_unavailable' | 'channel_destination_unavailable' | 'slack_rate_limited' | 'result_invalid' |
  'delivery_unknown'>;

export interface RoutineRunFilter {
  routineId?: string;
  statuses?: readonly RoutineRunStatus[];
  limit?: number;
  before?: number;
}

/** Bounded operator-facing query. This intentionally differs from Slack's listRoutines. */
export interface RoutineAdminPageInput {
  workspaceId?: string;
  channelId?: string;
  destinationKind?: RoutineDestination['kind'];
  state?: RoutineState | 'current' | 'all' | 'deleted';
  runStatus?: RoutineRunStatus;
  cursor?: number;
  limit: number;
}

export interface RoutineAdminPage {
  routines: RoutineDefinition[];
  nextCursor: number | null;
}

type RoutineScheduleActionStatus = 'pending' | 'applied' | 'failed';

export type RoutineScheduleActionResult =
  | {
      outcome: 'applied';
      effect: 'saved' | 'controlled' | 'run_queued';
      routineId: string;
      routineVersion?: number;
      deliveryDestination?: 'channel' | 'channel_thread' | 'direct_thread';
      nextRunTime?: { isoUtc: string; local: string; display: string; timezone: string } | null;
      safeState?: 'active' | 'paused' | 'disabled' | 'pending_authority';
    }
  | {
      outcome: 'failed';
      code: string;
      /** Fixed host-authored validation guidance; never arbitrary exception text. */
      message?: string;
      routineId?: string;
      safeState?: 'paused' | 'disabled' | 'pending_authority';
    };

export interface RoutineScheduleAction {
  actionId: string;
  actionDigest: string;
  /** Private management-request ledger entry containing the bounded command payload. */
  requestOperationId: string;
  workspaceId: string;
  actorUserId: string;
  actorMembershipId: string;
  agentId: string;
  conversationKind: 'channel' | 'im';
  channelId: string;
  threadTs: string;
  messageTs: string;
  status: RoutineScheduleActionStatus;
  leaseOwner: string | null;
  leaseUntil: number | null;
  attempts: number;
  nextAttemptAt: number;
  result: RoutineScheduleActionResult | null;
  pendingReceiptQueuedAt: number | null;
  terminalReceiptQueuedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ReserveRoutineScheduleActionInput {
  actionId: string;
  actionDigest: string;
  requestOperationId: string;
  workspaceId: string;
  actorUserId: string;
  actorMembershipId: string;
  agentId: string;
  conversationKind: 'channel' | 'im';
  channelId: string;
  threadTs: string;
  messageTs: string;
  at: number;
}

export interface ClaimRoutineScheduleActionInput {
  actionId: string;
  owner: string;
  at: number;
  leaseUntil: number;
}

export type ClaimRoutineScheduleActionResult =
  | { outcome: 'claimed'; action: RoutineScheduleAction }
  | { outcome: 'pending'; action: RoutineScheduleAction }
  | { outcome: 'terminal'; action: RoutineScheduleAction };

export interface SettleRoutineScheduleActionInput {
  actionId: string;
  owner: string;
  expectedAttempt: number;
  result: RoutineScheduleActionResult;
  at: number;
}

export interface DeferRoutineScheduleActionInput {
  actionId: string;
  owner: string;
  expectedAttempt: number;
  nextAttemptAt: number;
  at: number;
}

export interface MarkRoutineScheduleActionReceiptQueuedInput {
  actionId: string;
  phase: 'pending' | 'terminal';
  at: number;
}

export interface RoutineStore extends RoutineDayPostStore, RoutineRecoveryStore, RoutineRecipeStore, RoutineEventStore {
  reserveScheduleAction(input: ReserveRoutineScheduleActionInput): Promise<RoutineScheduleAction>;
  getScheduleAction(actionId: string): Promise<RoutineScheduleAction | undefined>;
  claimScheduleAction(input: ClaimRoutineScheduleActionInput): Promise<ClaimRoutineScheduleActionResult>;
  claimDueScheduleActions(input: {
    owner: string;
    at: number;
    leaseUntil: number;
    limit: number;
  }): Promise<RoutineScheduleAction[]>;
  nextScheduleActionDueAt(): Promise<number | undefined>;
  listScheduleActionsNeedingReceipts(limit: number): Promise<RoutineScheduleAction[]>;
  markScheduleActionReceiptQueued(
    input: MarkRoutineScheduleActionReceiptQueuedInput,
  ): Promise<RoutineScheduleAction>;
  deferScheduleAction(input: DeferRoutineScheduleActionInput): Promise<RoutineScheduleAction>;
  settleScheduleAction(input: SettleRoutineScheduleActionInput): Promise<RoutineScheduleAction>;
  putConfirmation(input: PutRoutineConfirmationInput): Promise<RoutineConfirmation>;
  getConfirmation(tokenHash: string): Promise<RoutineConfirmation | undefined>;
  cancelConfirmation(input: CancelRoutineConfirmationInput): Promise<boolean>;
  confirm(input: ConfirmRoutineInput): Promise<RoutineDefinition>;
  save(input: SaveRoutineInput): Promise<RoutineDefinition>;
  activateDirectRoutine(input: ActivateDirectRoutineInput): Promise<RoutineDefinition>;
  purgeConfirmations(): Promise<number>;
  cleanupRetention(): Promise<RoutineMaintenanceResult>;
  /**
   * A schedule by its ID. An event trigger's ID names no schedule: what a
   * person may do to one, such as run it now or take it over, is not decided
   * for a run that reads what strangers wrote.
   */
  getRoutine(routineId: string): Promise<RoutineDefinition | undefined>;
  /** Either kind, for the code that runs, posts or settles a routine's run. */
  getRoutineOrTrigger(routineId: string): Promise<RoutineDefinition | undefined>;
  /** QA lanes only: make one active routine due at `now`, for the next heartbeat to claim. */
  markDueNow(routineId: string, now: number): Promise<RoutineDefinition | undefined>;
  getRoutineByWorkId(workId: string): Promise<RoutineDefinition | undefined>;
  listRoutines(workspaceId?: string, channelId?: string): Promise<RoutineDefinition[]>;
  listAdminRoutinePage(input: RoutineAdminPageInput): Promise<RoutineAdminPage>;
  listRevisions(routineId: string): Promise<RoutineRevision[]>;
  control(input: ControlRoutineInput, editor?: 'system'): Promise<RoutineDefinition>;
  createOccurrence(input: CreateRoutineOccurrenceInput): Promise<RoutineRun>;
  getRun(occurrenceId: string): Promise<RoutineRun | undefined>;
  listRuns(filter?: RoutineRunFilter): Promise<RoutineRun[]>;
  countAdmittingOrRunningOccurrences(): Promise<number>;
  claimDueSchedules(input: ClaimDueRoutinesInput): Promise<RoutineDueClaimBatch>;
  startAdmissionAttempt(input: StartRoutineAdmissionInput): Promise<RoutineAdmissionAttempt>;
  recordAdmissionReceipt(
    occurrenceId: string,
    attempt: number,
    flueRunId: string,
    receiptAt: number,
  ): Promise<RoutineAdmissionAttempt>;
  resolveAdmission(input: ResolveRoutineAdmissionInput): Promise<RoutineRun>;
  beginOccurrence(input: BeginRoutineOccurrenceInput): Promise<'started' | 'superseded'>;
  prepareAgentDispatch(input: PrepareRoutineAgentDispatchInput): Promise<'started' | 'superseded'>;
  /** The persisted dispatch of the running occurrence whose agent instance this is. */
  findRunningAgentDispatch(instanceId: string): Promise<RoutineAgentDispatchEnvelope | undefined>;
  recordAgentReceipt(input: RecordRoutineAgentReceiptInput): Promise<RoutineAdmissionAttempt>;
  recordAgentSettlement(input: RecordRoutineAgentSettlementInput): Promise<RoutineRun>;
  transitionRun(input: TransitionRoutineRunInput): Promise<RoutineRun>;
  claimDelivery(input: ClaimRoutineDeliveryInput): Promise<RoutineDeliveryClaim>;
  recordDelivery(input: RecordRoutineDeliveryInput): Promise<RoutineRun>;
  getRecoveryDelivery(occurrenceId: string): Promise<RoutineRecoveryDelivery | undefined>;
  listPendingRecoveryDeliveries(limit?: number): Promise<RoutineRecoveryDelivery[]>;
  claimRecoveryDelivery(
    input: ClaimRoutineRecoveryDeliveryInput,
  ): Promise<'claimed' | 'superseded'>;
  deferRecoveryDelivery(
    input: DeferRoutineRecoveryDeliveryInput,
  ): Promise<RoutineRecoveryDelivery>;
  recordRecoveryDelivery(
    input: RecordRoutineRecoveryDeliveryInput,
  ): Promise<RoutineRecoveryDelivery>;
  listAdmissions(occurrenceId: string): Promise<RoutineAdmissionAttempt[]>;
  listAuditEvents(filter?: AuditEventFilter): Promise<AuditEvent[]>;
}

export class RoutineStateError extends NamedError {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, string> = {},
  ) {
    super(message);
  }
}

export type RoutineRpcRequest =
  | { kind: 'engine_run_now'; v: 2; input: CreateRoutineOccurrenceInput }
  | { kind: 'engine_prepare'; v: 2; input: PrepareRoutineAgentDispatchInput }
  | { kind: 'drain_engine_stops'; v: 1 }
  | import('./engine-report.ts').ReportRequest
  | import('./engine-execution.ts').ExecutionLookup
  | { kind: 'reserve_schedule_action'; input: ReserveRoutineScheduleActionInput }
  | { kind: 'get_schedule_action'; actionId: string }
  | { kind: 'claim_schedule_action'; input: ClaimRoutineScheduleActionInput }
  | {
      kind: 'claim_due_schedule_actions';
      input: { owner: string; at: number; leaseUntil: number; limit: number };
    }
  | { kind: 'next_schedule_action_due_at' }
  | { kind: 'list_schedule_actions_needing_receipts'; limit: number }
  | {
      kind: 'mark_schedule_action_receipt_queued';
      input: MarkRoutineScheduleActionReceiptQueuedInput;
    }
  | { kind: 'defer_schedule_action'; input: DeferRoutineScheduleActionInput }
  | { kind: 'settle_schedule_action'; input: SettleRoutineScheduleActionInput }
  | { kind: 'put_confirmation'; input: PutRoutineConfirmationInput }
  | { kind: 'get_confirmation'; tokenHash: string }
  | { kind: 'cancel_confirmation'; input: CancelRoutineConfirmationInput }
  | { kind: 'confirm'; input: ConfirmRoutineInput }
  | { kind: 'save'; input: SaveRoutineInput }
  | { kind: 'activate_direct_routine'; input: ActivateDirectRoutineInput }
  | { kind: 'purge_confirmations' }
  | { kind: 'cleanup_retention' }
  /** `triggers`: an event trigger too. An older store ignores it, and holds none. */
  | { kind: 'get_routine'; routineId: string; triggers?: true }
  | { kind: 'mark_due_now'; routineId: string; now: number }
  | { kind: 'get_routine_by_work'; workId: string }
  | { kind: 'list_routines'; workspaceId?: string; channelId?: string }
  | { kind: 'list_admin_routine_page'; input: RoutineAdminPageInput }
  | { kind: 'list_revisions'; routineId: string }
  | { kind: 'control'; input: ControlRoutineInput; editor?: 'system' }
  | { kind: 'create_occurrence'; input: CreateRoutineOccurrenceInput }
  | { kind: 'get_run'; occurrenceId: string }
  | { kind: 'list_runs'; filter: RoutineRunFilter }
  | { kind: 'claim_due_schedules'; input: ClaimDueRoutinesInput }
  | { kind: 'start_admission'; input: StartRoutineAdmissionInput }
  | {
      kind: 'record_admission_receipt';
      occurrenceId: string;
      attempt: number;
      flueRunId: string;
      receiptAt: number;
    }
  | { kind: 'resolve_admission'; input: ResolveRoutineAdmissionInput }
  | { kind: 'begin_occurrence'; input: BeginRoutineOccurrenceInput }
  | { kind: 'prepare_agent_dispatch'; input: PrepareRoutineAgentDispatchInput }
  | { kind: 'find_running_agent_dispatch'; instanceId: string }
  | { kind: 'record_agent_receipt'; input: RecordRoutineAgentReceiptInput }
  | { kind: 'record_agent_settlement'; input: RecordRoutineAgentSettlementInput }
  | { kind: 'transition_run'; input: TransitionRoutineRunInput }
  | { kind: 'claim_delivery'; input: ClaimRoutineDeliveryInput }
  | { kind: 'claim_report_date_delivery'; input: ClaimRoutineDeliveryInput }
  | { kind: 'record_delivery'; input: RecordRoutineDeliveryInput }
  | { kind: 'get_recovery_delivery'; occurrenceId: string }
  | { kind: 'list_pending_recovery_deliveries'; limit: number }
  | { kind: 'claim_recovery_delivery'; input: ClaimRoutineRecoveryDeliveryInput }
  | { kind: 'defer_recovery_delivery'; input: DeferRoutineRecoveryDeliveryInput }
  | { kind: 'record_recovery_delivery'; input: RecordRoutineRecoveryDeliveryInput }
  | { kind: 'list_admissions'; occurrenceId: string }
  | { kind: 'count_admitting_or_running_occurrences' }
  | { kind: 'list_audit_events'; filter: AuditEventFilter };

export type RoutineRpcResponse =
  | { kind: 'engine_run_now'; v: 2; run: RoutineRun }
  | { kind: 'engine_prepare'; v: 2; outcome: 'started' | 'superseded' }
  | { kind: 'engine_stops'; v: 1 }
  | import('./engine-report.ts').ReportReply
  | import('./engine-execution.ts').ExecutionReply
  | { kind: 'schedule_action'; action: RoutineScheduleAction | null }
  | { kind: 'schedule_action_claim'; claim: ClaimRoutineScheduleActionResult }
  | { kind: 'schedule_actions'; actions: RoutineScheduleAction[] }
  | { kind: 'schedule_action_due_at'; dueAt: number | null }
  | { kind: 'confirmation'; confirmation: RoutineConfirmation | null }
  | { kind: 'routine'; routine: RoutineDefinition | null }
  | { kind: 'routines'; routines: RoutineDefinition[] }
  | { kind: 'admin_routine_page'; page: RoutineAdminPage }
  | { kind: 'revisions'; revisions: RoutineRevision[] }
  | { kind: 'run'; run: RoutineRun | null }
  | { kind: 'runs'; runs: RoutineRun[] }
  | { kind: 'due_claims'; batch: RoutineDueClaimBatch }
  | { kind: 'admission'; admission: RoutineAdmissionAttempt }
  | { kind: 'admissions'; admissions: RoutineAdmissionAttempt[] }
  | { kind: 'begin'; outcome: 'started' | 'superseded' }
  | { kind: 'agent_dispatch'; envelope: RoutineAgentDispatchEnvelope | null }
  | { kind: 'delivery_claim'; outcome: 'claimed' | 'superseded' | 'busy' }
  | { kind: 'recovery_delivery'; delivery: RoutineRecoveryDelivery | null }
  | { kind: 'recovery_deliveries'; deliveries: RoutineRecoveryDelivery[] }
  | { kind: 'recovery_delivery_claim'; outcome: 'claimed' | 'superseded' }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'purged'; count: number }
  | { kind: 'count'; count: number }
  | { kind: 'maintenance'; result: RoutineMaintenanceResult }
  | { kind: 'audit_events'; events: AuditEvent[] };
