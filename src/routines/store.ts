import { queueFailureIncident, type IncidentOwner } from './operator-incidents.ts';
import type { OccurrenceRefusal } from './engine-report.ts';
import { emitRunFailed, emitStorageFailure, type RunFailure } from '../observability/run-failure.ts';
import { readConnectionInTransaction } from '../config/workspace-connection-record.ts';
import { matchesConnection, routingEnv, workspaceVendor } from '../config/model-routing.ts';
import { engineEnv } from '../config/installation-admission.ts';
import { IdentityStoreLogic } from '../identity/store.ts';
import { type EncryptedCredentialWrite, SettingsStoreLogic } from '../config/settings-store.ts';
import type { RoutineExecutionInitialData } from '../agents/routine-execution-data.ts';
import { AuditStoreLogic } from '../audit/store.ts';
import { parseSlackArtifactReceipts } from '../slack/artifact-receipts.ts';
import type { AuditEvent, AuditEventFilter } from '../audit/types.ts';
import { ConfigStoreLogic, SCHEDULE_AGENT_NOT_AVAILABLE, type AgentRoutineDeletion } from '../config/store.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import { promisify } from '../state/async-facade.ts';
import { openStateDb, resolveStateDbPath } from '../state/node-state-db.ts';
import { addColumnIfMissing, installLedgerLinks } from '../state/schema-links.ts';
import { schemaInstallRequired, type SqlParam, type StateDb } from '../state/state-db.ts';
import type { InstallationObjectRecorder } from '../state/object-inventory.ts';
import {
  dailyLimitNoticeId,
  hashRoutineValue,
  isEventTriggerId,
  isOpaqueRoutineId,
  noticeRunId,
  recipeRoutineActivationDigest,
  recipeRoutineId,
  routineAuditId,
  routineDestinationBindingDigest,
  scheduledOccurrenceKey,
} from './ids.ts';
import { splitInstallationObjectName } from '../config/installation-scope.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import type { RoutineRecoveryStore, RoutineSideEffectSummary } from './recovery-types.ts';
import type {
  RecipeRoutineActivation,
  RecipeRoutineRelease,
  RecipeRoutineSave,
  RecipeRoutineStep,
  ReleaseRecipeRoutinesInput,
  SaveRecipeRoutineInactiveInput,
} from './recipe-types.ts';
import { connectionSecretCredentialKey, eventSourceOfferKey, eventSourceSecretKey } from '../config/connection-secret-keys.ts';
import type { EnqueueEventOutcome, EnqueueRoutineEventInput, EventClaim, KeptEventSource, RoutineEventContent, RoutineEventSourceInput, SaveEventSecretInput } from './event-types.ts';
import type {
  ListRoutineReportDateDeliveriesInput,
  ReconcileRoutineDeliveryInput,
  RecordRoutineDeliveryPostInput,
  ReleaseRoutineDeliveryInput,
  RoutineDeliveryClaim,
  RoutineReportDateDelivery,
  RoutineReportDay,
} from './day-post-types.ts';
import {
  ROUTINE_SCHEDULE_SIGNAL_ATTRIBUTE_MAX_LENGTH,
  ROUTINE_SPEAKER_SETTING_PREFIX,
  routineOccurrenceRunKey,
} from './schedule-signal.ts';
import { RUN_RECEIPT_KEY_PREFIXES } from '../slack/run-receipt-keys.ts';
import {
  assertRoutineTaskBoundToPrevious,
  validateRoutineRequestProvenanceInput,
} from './provenance.ts';
import {
  nextRoutineOccurrence,
  normalizeRoutineSchedule,
  parseRoutineSchedule,
  projectRoutineReservationWindows,
} from './schedule.ts';
import {
  RoutineStateError,
  SCHEDULE_UNAVAILABLE,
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
  type PutRoutineConfirmationInput,
  type DeferRoutineScheduleActionInput,
  type MarkRoutineScheduleActionReceiptQueuedInput,
  type PrepareRoutineAgentDispatchInput,
  type RecordRoutineAgentReceiptInput,
  type RecordRoutineAgentSettlementInput,
  type RecordRoutineDeliveryInput,
  type RecordRoutineRecoveryDeliveryInput,
  type RoutineAdmissionAttempt,
  type RoutineAgentDispatchEnvelope,
  type RoutineAdminPage,
  type RoutineAdminPageInput,
  type RoutineAgentUsageV1,
  type RoutineConfirmation,
  type RoutineConfirmationDraft,
  type RoutineDefinition,
  type RoutineDefinitionContent,
  type RoutineDeliveryPosts,
  type RoutineDestination,
  type RoutineDueClaimBatch,
  type RoutineMaintenanceResult,
  type RoutineRevision,
  type RoutineRequestProvenance,
  type RoutineSaveSurface,
  type RoutineRequestProvenanceInput,
  type RoutineRecoveryDelivery,
  type RoutineRpcRequest,
  type RoutineRpcResponse,
  type RoutineRun,
  type RoutineRunFilter,
  type RoutineRunStatus,
  type RoutineScheduleReservation,
  type RoutineScheduleAction,
  type RoutineScheduleActionResult,
  type RoutineStore,
  type SaveRoutineInput,
  type ReserveRoutineScheduleActionInput,
  type ResolveRoutineAdmissionInput,
  type StartRoutineAdmissionInput,
  type SettleRoutineScheduleActionInput,
  type TransitionRoutineRunInput,
} from './types.ts';
import {
  validatePublicRoutineError,
  validateRoutineDefinition,
  validateRoutineDestination,
  validateRoutineScope,
} from './validation.ts';
import { opaqueId, safeConfigForAssignment } from '../work/admission.ts';
import { prepareSubmitRun } from '../work/submit-run.ts';
import { WorkStoreLogic } from '../work/store.ts';
import type {
  BindingId,
  SourceVisibility,
  WorkId,
} from '../work/types.ts';

interface RoutineRow {
  id: string;
  work_id?: string | null;
  binding_id?: string | null;
  source_visibility?: SourceVisibility;
  workspace_id: string;
  channel_id: string;
  destination_kind?: string;
  direct_thread_ts?: string | null;
  channel_thread_ts?: string | null;
  direct_owner_membership_id?: string | null;
  creator_user_id: string;
  name: string;
  description: string;
  task_text: string;
  trigger_kind: RoutineDefinition['triggerKind'];
  schedule_input: string;
  schedule_json: string;
  timezone: string;
  output_policy: RoutineDefinition['outputPolicy'];
  authority_mode: RoutineDefinition['authorityMode'];
  state: RoutineDefinition['state'];
  version: number;
  authority_binding_version: number | null;
  next_run_at: number | null;
  last_scheduled_at: number | null;
  last_finished_at: number | null;
  consecutive_failures: number;
  last_change_key_hash: string | null;
  projected_daily_starts: number;
  reservation_windows_json: string;
  created_at: number;
  created_by: string | null;
  updated_at: number;
  updated_by: string | null;
  paused_at: number | null;
  paused_by: string | null;
  paused_reason: string | null;
  disabled_at: number | null;
  disabled_by: string | null;
  disabled_reason: string | null;
  deleted_at: number | null;
  deleted_by: string | null;
}

interface PendingAuthorityRow {
  routine_id: string;
  routine_version: number;
  destination_binding_digest: string;
  next_run_at: number;
  projected_daily_starts: number;
  reservation_windows_json: string;
  created_at: number;
}

interface RecoveryDeliveryRow {
  occurrence_id: string;
  claimed_at: number;
  status: RoutineRecoveryDelivery['status'];
  message_ts: string | null;
  failure_class: RoutineRecoveryDelivery['failureClass'];
  updated_at: number;
}

interface ScheduleActionRow {
  action_id: string;
  action_digest: string;
  request_operation_id: string;
  workspace_id: string;
  actor_user_id: string;
  actor_membership_id: string;
  agent_id: string;
  conversation_kind: RoutineScheduleAction['conversationKind'];
  channel_id: string;
  thread_ts: string;
  message_ts: string;
  status: RoutineScheduleAction['status'];
  lease_owner: string | null;
  lease_until: number | null;
  attempts: number;
  next_attempt_at: number;
  result_json: string | null;
  pending_receipt_queued_at: number | null;
  terminal_receipt_queued_at: number | null;
  created_at: number;
  updated_at: number;
}

interface ConfirmationRow {
  id: string;
  token_hash: string;
  actor_id: string;
  actor_class: RoutineConfirmation['actorClass'];
  workspace_id: string;
  channel_id: string;
  draft_json: string;
  base_version: number | null;
  preview_hash: string;
  created_at: number;
  expires_at: number;
  consumed_at: number | null;
}

interface RevisionRow {
  routine_id: string;
  version: number;
  definition_json: string | null;
  definition_hash: string;
  actor_id: string | null;
  actor_class: RoutineRevision['actorClass'];
  confirmation_id: string | null;
  created_at: number;
  save_surface?: RoutineSaveSurface | null;
  provenance_source_kind?: RoutineRequestProvenance['sourceKind'] | null;
  provenance_request_text?: string | null;
  provenance_request_hash?: string | null;
  provenance_event_id?: string | null;
  provenance_message_ts?: string | null;
  provenance_thread_ts?: string | null;
  provenance_authority_source?: RoutineRequestProvenance['authoritySource'] | null;
  provenance_source_routine_id?: string | null;
  provenance_source_routine_version?: number | null;
  provenance_definition_hash?: string | null;
}

export type EngineRun = {
  v: 1 | 2;
  agentId: string;
  runsAsMembershipId: string;
  requesterMembershipId?: string;
  refusal?: { v: 1; kind: import('./engine-report.ts').OccurrenceRefusal; unspent?: true };
} & (
  | { firstJobId?: never; stopPending?: never }
  | { firstJobId: string; stopPending?: true }
);

interface RunRow {
  engine_run_json: string | null;
  id: string;
  canonical_run_id?: string | null;
  idempotency_key: string;
  routine_id: string;
  routine_version: number;
  scheduled_for: number;
  trigger_source: RoutineRun['triggerSource'];
  requested_by: string | null;
  status: RoutineRunStatus;
  failure_class: RoutineRun['failureClass'];
  public_error: string | null;
  admission_owner: string | null;
  admission_lease_until: number | null;
  flue_run_id: string | null;
  flue_agent_envelope_json: string | null;
  flue_agent_settlement_json: string | null;
  queued_at: number;
  admitted_at: number | null;
  started_at: number | null;
  finished_at: number | null;
  resolved_access_hash: string | null;
  resolved_agent_id: string | null;
  resolved_authority_receipt_id: string | null;
  resolved_runs_as_membership_id: string | null;
  model: string | null;
  provider_auth_route: RoutineRun['providerAuthRoute'];
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_estimate: number | null;
  cost_unit: string | null;
  usage_ledger_operation_id: string | null;
  usage_provenance: 'usage_ledger' | 'legacy_routine';
  usage_completeness: 'complete' | 'partial' | 'not_reported' | null;
  deadline_at: number;
  sandbox_session_id: string | null;
  tool_call_count: number;
  delivery_status: RoutineRun['deliveryStatus'];
  delivery_lease_until: number | null;
  delivery_channel_id: string | null;
  delivery_message_ts: string | null;
  change_key_hash: string | null;
  baseline_change_key_hash: string | null;
  suppressed_as_no_op: number;
  skip_reason: string | null;
  missed_slot_count: number;
  first_missed_at: number | null;
  last_missed_at: number | null;
  trace_id: string | null;
  revision_json: string | null;
  revision_hash: string;
  observation_owner?: string | null; observation_lease_until?: number | null; side_effects_json?: string | null;
  notice_delivery_status?: NonNullable<RoutineRun['noticeDeliveryStatus']> | null; notice_kind?: RoutineRun['noticeKind'];
  notice_delivery_lease_until?: number | null; notice_delivery_channel_id?: string | null;
  notice_delivery_message_ts?: string | null; delivery_attempts?: number | null; delivery_thread_ts?: string | null;
  delivery_posts_json?: string | null;
}

interface AdmissionRow {
  occurrence_id: string;
  attempt: number;
  attempt_id: string;
  flue_run_id: string | null;
  flue_agent_receipt_json: string | null;
  invoke_started_at: number;
  receipt_at: number | null;
  visible_at: number | null;
  status: RoutineAdmissionAttempt['status'];
  safe_error: string | null;
}

const TERMINAL_RUN_STATUSES = new Set<RoutineRunStatus>([
  'succeeded',
  'no_op',
  'failed',
  'skipped',
  'cancelled',
  'superseded',
]);
// Pause after three in a row. A rate limit, a missed deadline or an unconfirmed post never pauses.
const ATTRIBUTABLE_FAILURES = new Set<RoutineRun['failureClass']>([
  'credential_unavailable',
  'policy_denied',
  'tool_failed',
  'result_invalid',
]);
/** Leaves out a Channel routine a recipe's start staged and has not activated (recipe-store.ts): nobody lists it. */
const NOT_STAGED_SQL = `NOT (COALESCE(destination_kind, 'channel') = 'channel' AND EXISTS (
  SELECT 1 FROM routine_pending_authority WHERE routine_pending_authority.routine_id = routines.id
))`;

/** Event triggers are not schedules: no schedule list shows one. */
const NOT_EVENT_TRIGGER_SQL = "trigger_kind <> 'event'";

const ACCESS_FAILURES = new Set<RoutineRun['failureClass']>([
  'creator_ineligible',
  'channel_ineligible',
  'assignment_missing',
  'access_denied',
]);

function scheduleUnavailable(): never {
  throw routineError('routine_action_unavailable', SCHEDULE_AGENT_NOT_AVAILABLE);
}

export function requireOrdinaryRun(db: StateDb, id: string) {
  if (db.get('SELECT 1 FROM routine_runs WHERE id = ? AND engine_run_json IS NOT NULL', noticeRunId(id))) scheduleUnavailable();
}

/** Target-neutral routine state logic used by Node SQLite and TagStateStore. */
export class RoutineStoreLogic {
  private readonly audit: AuditStoreLogic;
  private readonly work: WorkStoreLogic;
  /** Shares this store's database, so one transaction covers a routine and its Agent's rows. */
  readonly config: ConfigStoreLogic;

  constructor(
    readonly db: StateDb,
    readonly now: () => number = Date.now,
    /** Records each attempt's Flue instance on a store serving one installation of many. */
    private readonly objects?: InstallationObjectRecorder,
    private readonly afterEngineStop?: () => void,
  ) {
    this.audit = new AuditStoreLogic(db);
    if (schemaInstallRequired(db)) this.initializeSchema();
    this.config = new ConfigStoreLogic(db, agentRoutineDeletion);
    this.work = new WorkStoreLogic(db, { now });
  }

  execute(request: Exclude<RoutineRpcRequest, { kind: 'engine_execution' | 'engine_report' | 'drain_engine_stops' }>, engineSchedules?: 1): RoutineRpcResponse {
    const engines = engineSchedules === 1;
    if (!engines && request.kind !== 'engine_prepare') {
      if ('input' in request && 'occurrenceId' in request.input) requireOrdinaryRun(this.db, request.input.occurrenceId);
      if (request.kind === 'record_admission_receipt') requireOrdinaryRun(this.db, request.occurrenceId);
    }
    switch (request.kind) {
      case 'reserve_schedule_action':
        return { kind: 'schedule_action', action: this.reserveScheduleAction(request.input) };
      case 'get_schedule_action':
        return { kind: 'schedule_action', action: this.getScheduleAction(request.actionId) ?? null };
      case 'claim_schedule_action':
        return { kind: 'schedule_action_claim', claim: this.claimScheduleAction(request.input) };
      case 'claim_due_schedule_actions':
        return { kind: 'schedule_actions', actions: this.claimDueScheduleActions(request.input) };
      case 'next_schedule_action_due_at':
        return { kind: 'schedule_action_due_at', dueAt: this.nextScheduleActionDueAt() ?? null };
      case 'list_schedule_actions_needing_receipts':
        return {
          kind: 'schedule_actions',
          actions: this.listScheduleActionsNeedingReceipts(request.limit),
        };
      case 'mark_schedule_action_receipt_queued':
        return {
          kind: 'schedule_action',
          action: this.markScheduleActionReceiptQueued(request.input),
        };
      case 'defer_schedule_action':
        return { kind: 'schedule_action', action: this.deferScheduleAction(request.input) };
      case 'settle_schedule_action':
        return { kind: 'schedule_action', action: this.settleScheduleAction(request.input) };
      case 'put_confirmation':
        return { kind: 'confirmation', confirmation: this.putConfirmation(request.input) };
      case 'get_confirmation':
        return { kind: 'confirmation', confirmation: this.getConfirmation(request.tokenHash) ?? null };
      case 'cancel_confirmation':
        return { kind: 'boolean', value: this.cancelConfirmation(request.input) };
      case 'confirm':
        return { kind: 'routine', routine: this.confirm(request.input) };
      case 'save':
        return { kind: 'routine', routine: this.save(request.input) };
      case 'activate_direct_routine':
        return { kind: 'routine', routine: this.activateDirectRoutine(request.input) };
      case 'purge_confirmations':
        return { kind: 'purged', count: this.purgeConfirmations() };
      case 'cleanup_retention':
        return { kind: 'maintenance', result: this.cleanupRetention() };
      case 'get_routine':
        return { kind: 'routine', routine: (request.triggers
          ? this.getRoutineOrTrigger(request.routineId) : this.getRoutine(request.routineId)) ?? null };
      case 'mark_due_now':
        return { kind: 'routine', routine: this.markDueNow(request.routineId, request.now) ?? null };
      case 'get_routine_by_work':
        return { kind: 'routine', routine: this.getRoutineByWorkId(request.workId) ?? null };
      case 'list_routines':
        return {
          kind: 'routines',
          routines: this.listRoutines(request.workspaceId, request.channelId),
        };
      case 'list_admin_routine_page':
        return { kind: 'admin_routine_page', page: this.listAdminRoutinePage(request.input) };
      case 'list_revisions':
        return { kind: 'revisions', revisions: this.listRevisions(request.routineId) };
      case 'control':
        return { kind: 'routine', routine: this.control(request.input, request.editor) };
      case 'engine_run_now':
        if (!engines || request.v !== 2 || !request.input.requesterMembershipId) scheduleUnavailable();
        return { kind: 'engine_run_now', v: 2, run: this.createOccurrence(request.input) };
      case 'create_occurrence':
        if (request.input.requesterMembershipId !== undefined) scheduleUnavailable();
        return { kind: 'run', run: this.createOccurrence(request.input) };
      case 'get_run':
        return { kind: 'run', run: this.getRun(request.occurrenceId) ?? null };
      case 'list_runs':
        return { kind: 'runs', runs: this.listRuns(request.filter, engines) };
      case 'claim_due_schedules':
        return { kind: 'due_claims', batch: this.claimDueSchedules(request.input) };
      case 'start_admission':
        return { kind: 'admission', admission: this.startAdmissionAttempt(request.input) };
      case 'record_admission_receipt':
        return {
          kind: 'admission',
          admission: this.recordAdmissionReceipt(
            request.occurrenceId,
            request.attempt,
            request.flueRunId,
            request.receiptAt,
          ),
        };
      case 'resolve_admission':
        return { kind: 'run', run: this.resolveAdmission(request.input) };
      case 'begin_occurrence':
        return { kind: 'begin', outcome: this.beginOccurrence(request.input) };
      case 'engine_prepare':
        if (request.v !== 2) scheduleUnavailable();
        return { kind: 'engine_prepare', v: 2, outcome: this.prepareAgentDispatch(request.input, true) };
      case 'prepare_agent_dispatch':
        return { kind: 'begin', outcome: this.prepareAgentDispatch(request.input) };
      case 'find_running_agent_dispatch':
        return {
          kind: 'agent_dispatch',
          envelope: this.findRunningAgentDispatch(request.instanceId) ?? null,
        };
      case 'record_agent_receipt':
        return { kind: 'admission', admission: this.recordAgentReceipt(request.input) };
      case 'record_agent_settlement':
        return { kind: 'run', run: this.recordAgentSettlement(request.input) };
      case 'transition_run':
        return { kind: 'run', run: this.transitionRun(request.input) };
      case 'claim_delivery':
      case 'claim_report_date_delivery':
        return { kind: 'delivery_claim', outcome: this.claimDelivery(request.input) };
      case 'record_delivery':
        return { kind: 'run', run: this.recordDelivery(request.input) };
      case 'get_recovery_delivery':
        return {
          kind: 'recovery_delivery',
          delivery: this.getRecoveryDelivery(request.occurrenceId) ?? null,
        };
      case 'list_pending_recovery_deliveries':
        return {
          kind: 'recovery_deliveries',
          deliveries: this.listPendingRecoveryDeliveries(request.limit, engines),
        };
      case 'claim_recovery_delivery':
        return {
          kind: 'recovery_delivery_claim',
          outcome: this.claimRecoveryDelivery(request.input),
        };
      case 'defer_recovery_delivery':
        return {
          kind: 'recovery_delivery',
          delivery: this.deferRecoveryDelivery(request.input),
        };
      case 'record_recovery_delivery':
        return {
          kind: 'recovery_delivery',
          delivery: this.recordRecoveryDelivery(request.input),
        };
      case 'list_admissions':
        return { kind: 'admissions', admissions: this.listAdmissions(request.occurrenceId, engines) };
      case 'count_admitting_or_running_occurrences':
        return { kind: 'count', count: this.countAdmittingOrRunningOccurrences() };
      case 'list_audit_events':
        return { kind: 'audit_events', events: this.listAuditEvents(request.filter) };
    }
  }

  reserveScheduleAction(input: ReserveRoutineScheduleActionInput): RoutineScheduleAction {
    validateScheduleActionAdmission(input);
    return this.db.transaction(() => {
      const existing = this.getScheduleAction(input.actionId);
      if (existing) {
        if (!sameScheduleActionAdmission(existing, input)) throw scheduleActionConflict();
        return existing;
      }
      this.db.run(
        `INSERT INTO routine_schedule_actions (
          action_id, action_digest, request_operation_id, workspace_id, actor_user_id, actor_membership_id,
          agent_id, conversation_kind, channel_id, thread_ts, message_ts, status,
          lease_owner, lease_until, attempts, next_attempt_at, result_json,
          pending_receipt_queued_at, terminal_receipt_queued_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, 0, ?, NULL, NULL, NULL, ?, ?)`,
        input.actionId,
        input.actionDigest,
        input.requestOperationId,
        input.workspaceId,
        input.actorUserId,
        input.actorMembershipId,
        input.agentId,
        input.conversationKind,
        input.channelId,
        input.threadTs,
        input.messageTs,
        input.at,
        input.at,
        input.at,
      );
      return required(this.getScheduleAction(input.actionId), 'Schedule action was not readable.');
    });
  }

  getScheduleAction(actionId: string): RoutineScheduleAction | undefined {
    validateScheduleActionId(actionId);
    const row = this.db.get(
      'SELECT * FROM routine_schedule_actions WHERE action_id = ?',
      actionId,
    );
    return row ? rowToScheduleAction(row as unknown as ScheduleActionRow) : undefined;
  }

  claimScheduleAction(input: ClaimRoutineScheduleActionInput): ClaimRoutineScheduleActionResult {
    validateScheduleActionClaim(input);
    return this.db.transaction(() => {
      const current = required(
        this.getScheduleAction(input.actionId),
        'Schedule action was not found.',
      );
      if (current.status !== 'pending') return { outcome: 'terminal', action: current };
      if (current.nextAttemptAt > input.at || (current.leaseUntil ?? 0) > input.at) {
        return { outcome: 'pending', action: current };
      }
      this.db.run(
        `UPDATE routine_schedule_actions
         SET lease_owner = ?, lease_until = ?, attempts = attempts + 1, updated_at = ?
         WHERE action_id = ? AND status = 'pending'
           AND next_attempt_at <= ? AND (lease_until IS NULL OR lease_until <= ?)`,
        input.owner,
        input.leaseUntil,
        input.at,
        input.actionId,
        input.at,
        input.at,
      );
      const claimed = required(this.getScheduleAction(input.actionId), 'Schedule action was not readable.');
      return claimed.leaseOwner === input.owner && claimed.leaseUntil === input.leaseUntil
        ? { outcome: 'claimed', action: claimed }
        : { outcome: 'pending', action: claimed };
    });
  }

  claimDueScheduleActions(input: {
    owner: string;
    at: number;
    leaseUntil: number;
    limit: number;
  }): RoutineScheduleAction[] {
    validateScheduleActionLease(input);
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) {
      throw routineError('routine_schedule_action_invalid', 'Schedule action claim limit is invalid.');
    }
    const due = this.db.all(
      `SELECT action_id FROM routine_schedule_actions
       WHERE status = 'pending' AND next_attempt_at <= ?
         AND (lease_until IS NULL OR lease_until <= ?)
       ORDER BY next_attempt_at, created_at, action_id LIMIT ?`,
      input.at,
      input.at,
      input.limit,
    ) as Array<{ action_id: string }>;
    const claimed: RoutineScheduleAction[] = [];
    for (const row of due) {
      // Each individual claim is transactional and rechecks eligibility. Keeping
      // the scan outside that transaction works on both node:sqlite and the
      // Cloudflare state adapter, neither of which supports nested transactions.
      const result = this.claimScheduleAction({
        actionId: row.action_id,
        owner: input.owner,
        at: input.at,
        leaseUntil: input.leaseUntil,
      });
      if (result.outcome === 'claimed') claimed.push(result.action);
    }
    return claimed;
  }

  nextScheduleActionDueAt(): number | undefined {
    const row = this.db.get(
      `SELECT MIN(
         CASE
           WHEN lease_until IS NOT NULL AND lease_until > next_attempt_at THEN lease_until
           ELSE next_attempt_at
         END
       ) AS due_at
       FROM routine_schedule_actions WHERE status = 'pending'`,
    ) as unknown as { due_at: number | null } | undefined;
    return row?.due_at === null || row?.due_at === undefined ? undefined : Number(row.due_at);
  }

  listScheduleActionsNeedingReceipts(limit: number): RoutineScheduleAction[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw routineError('routine_schedule_action_invalid', 'Schedule action receipt limit is invalid.');
    }
    return (this.db.all(
      `SELECT * FROM routine_schedule_actions
       WHERE (status = 'pending' AND attempts > 0 AND pending_receipt_queued_at IS NULL)
          OR (status IN ('applied', 'failed') AND terminal_receipt_queued_at IS NULL)
       ORDER BY updated_at, action_id LIMIT ?`,
      limit,
    ) as unknown as ScheduleActionRow[]).map(rowToScheduleAction);
  }

  markScheduleActionReceiptQueued(
    input: MarkRoutineScheduleActionReceiptQueuedInput,
  ): RoutineScheduleAction {
    validateScheduleActionId(input.actionId);
    if (!Number.isSafeInteger(input.at) || input.at < 0) {
      throw routineError('routine_schedule_action_invalid', 'Schedule action receipt time is invalid.');
    }
    const current = required(this.getScheduleAction(input.actionId), 'Schedule action was not found.');
    if (input.phase === 'pending') {
      if (current.status !== 'pending' || current.attempts < 1) throw scheduleActionConflict();
      this.db.run(
        `UPDATE routine_schedule_actions SET pending_receipt_queued_at = COALESCE(
           pending_receipt_queued_at, ?
         ), updated_at = ? WHERE action_id = ?`,
        input.at,
        input.at,
        input.actionId,
      );
    } else {
      if (current.status === 'pending') throw scheduleActionConflict();
      this.db.run(
        `UPDATE routine_schedule_actions SET terminal_receipt_queued_at = COALESCE(
           terminal_receipt_queued_at, ?
         ), updated_at = ? WHERE action_id = ?`,
        input.at,
        input.at,
        input.actionId,
      );
    }
    return required(this.getScheduleAction(input.actionId), 'Schedule action was not readable.');
  }

  deferScheduleAction(input: DeferRoutineScheduleActionInput): RoutineScheduleAction {
    validateScheduleActionSettlement(input);
    if (!Number.isSafeInteger(input.nextAttemptAt) || input.nextAttemptAt <= input.at) {
      throw routineError('routine_schedule_action_invalid', 'Schedule action retry time is invalid.');
    }
    return this.db.transaction(() => {
      const current = required(this.getScheduleAction(input.actionId), 'Schedule action was not found.');
      if (current.status !== 'pending') return current;
      requireScheduleActionLease(current, input.owner, input.expectedAttempt);
      this.db.run(
        `UPDATE routine_schedule_actions
         SET lease_owner = NULL, lease_until = NULL, next_attempt_at = ?, updated_at = ?
         WHERE action_id = ? AND status = 'pending' AND lease_owner = ? AND attempts = ?`,
        input.nextAttemptAt,
        input.at,
        input.actionId,
        input.owner,
        input.expectedAttempt,
      );
      return required(this.getScheduleAction(input.actionId), 'Schedule action was not readable.');
    });
  }

  settleScheduleAction(input: SettleRoutineScheduleActionInput): RoutineScheduleAction {
    validateScheduleActionSettlement(input);
    const result = validateScheduleActionResult(input.result);
    return this.db.transaction(() => {
      const current = required(this.getScheduleAction(input.actionId), 'Schedule action was not found.');
      if (current.status !== 'pending') {
        if (sameJson(current.result, result)) return current;
        throw scheduleActionConflict();
      }
      requireScheduleActionLease(current, input.owner, input.expectedAttempt);
      this.db.run(
        `UPDATE routine_schedule_actions
         SET status = ?, lease_owner = NULL, lease_until = NULL, result_json = ?, updated_at = ?
         WHERE action_id = ? AND status = 'pending' AND lease_owner = ? AND attempts = ?`,
        result.outcome === 'applied' ? 'applied' : 'failed',
        JSON.stringify(result),
        input.at,
        input.actionId,
        input.owner,
        input.expectedAttempt,
      );
      return required(this.getScheduleAction(input.actionId), 'Schedule action was not readable.');
    });
  }

  putConfirmation(input: PutRoutineConfirmationInput): RoutineConfirmation {
    validateRoutineScope(input.workspaceId, input.channelId, input.actorId);
    validateConfirmationInput(input);
    const now = this.now();
    const draft = validateDraft(input.draft);
    this.db.run(
      `INSERT INTO routine_confirmations (
        id, token_hash, actor_id, actor_class, workspace_id, channel_id,
        draft_json, base_version, preview_hash, created_at, expires_at, consumed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      input.confirmationId,
      input.tokenHash,
      input.actorId,
      input.actorClass,
      input.workspaceId,
      input.channelId,
      JSON.stringify(draft),
      draft.action === 'create' ? null : draft.expectedVersion,
      input.previewHash,
      now,
      now + ROUTINE_LIMITS.confirmationTtlMs,
    );
    return required(this.getConfirmation(input.tokenHash), 'Routine confirmation was not readable.');
  }

  getConfirmation(tokenHash: string): RoutineConfirmation | undefined {
    const row = this.db.get(
      'SELECT * FROM routine_confirmations WHERE token_hash = ?',
      tokenHash,
    );
    return row ? rowToConfirmation(row as unknown as ConfirmationRow) : undefined;
  }

  cancelConfirmation(input: CancelRoutineConfirmationInput): boolean {
    validateRoutineScope(input.workspaceId, input.channelId, input.actorId);
    if (!/^[a-f0-9]{64}$/.test(input.tokenHash)) {
      throw routineError('routine_confirmation_invalid', 'Routine confirmation is invalid.');
    }
    return this.db.transaction(() => {
      const at = this.now();
      const confirmation = this.getConfirmation(input.tokenHash);
      if (
        !confirmation ||
        confirmation.actorId !== input.actorId ||
        confirmation.workspaceId !== input.workspaceId ||
        confirmation.channelId !== input.channelId ||
        confirmation.consumedAt !== null ||
        confirmation.expiresAt < at
      ) {
        return false;
      }
      this.db.run(
        'UPDATE routine_confirmations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL',
        at,
        confirmation.id,
      );
      return true;
    });
  }

  /** The reference that lets the routine run as it is saved now. */
  currentEngineBinding(routine: RoutineDefinition) {
    const ref = this.config.getAgentScheduleReference(routine.id);
    if (ref?.state !== 'active') return;
    if (routine.authorityBindingVersion === undefined) {
      if (ref.boundRoutineVersion !== undefined && ref.boundRoutineVersion > routine.version) return;
    } else if (ref.boundRoutineVersion !== routine.authorityBindingVersion) return;
    return ref;
  }


  /** `also` runs in the same transaction, for a save that was not made before. */
  save(input: SaveRoutineInput, also?: (saved: RoutineDefinition) => void): RoutineDefinition {
    validateRoutineScope(input.workspaceId, input.channelId, input.actorId);
    assertIdempotencyKey(input.idempotencyKey);
    if (!['member', 'operator', 'system'].includes(input.actorClass)) {
      throw routineError('routine_save_invalid', 'Routine save is invalid.');
    }
    if (
      input.sourceVisibility !== undefined &&
      !['public', 'private', 'unknown'].includes(input.sourceVisibility)
    ) {
      throw routineError('routine_save_invalid', 'Routine source visibility is invalid.');
    }
    if (input.saveSurface !== undefined && !['slack', 'mcp', 'admin'].includes(input.saveSurface)) {
      throw routineError('routine_save_invalid', 'Routine save surface is invalid.');
    }
    const draft = validateDraft(input.draft);
    if (draft.action === 'delete') {
      throw routineError('routine_confirmation_required', 'Routine deletion requires confirmation.');
    }
    return this.db.transaction(() => {
      const replay = this.audit.findByIdempotencyKey(input.idempotencyKey);
      if (replay?.subjectId) {
        return required(this.getRoutineOrTrigger(replay.subjectId), 'Saved routine replay was unavailable.');
      }
      const saved = this.applySavedDraft(draft, input, null, this.now());
      also?.(saved);
      return saved;
    });
  }

  activateDirectRoutine(input: ActivateDirectRoutineInput): RoutineDefinition {
    if (
      !isOpaqueRoutineId(input.routineId) ||
      !Number.isSafeInteger(input.expectedVersion) ||
      input.expectedVersion < 1 ||
      !Number.isSafeInteger(input.expectedReferenceRevision) ||
      input.expectedReferenceRevision < 1 ||
      !/^[a-f0-9]{64}$/.test(input.destinationBindingDigest)
    ) {
      throw routineError('routine_authority_binding_invalid', 'Routine authority binding is invalid.');
    }
    return this.db.transaction(() => {
      const routine = this.requiredMutableRoutine(input.routineId, input.expectedVersion);
      if (routine.destination.kind !== 'direct_thread') {
        throw routineError('routine_authority_binding_invalid', 'Routine authority binding is invalid.');
      }
      const canonicalDigest = routineDestinationBindingDigest(
        routine.id,
        routine.workspaceId,
        routine.destination,
      );
      const reference = this.config.getAgentScheduleReference(routine.id);
      if (
        canonicalDigest !== input.destinationBindingDigest ||
        !reference ||
        reference.revision !== input.expectedReferenceRevision ||
        reference.workspaceId !== routine.workspaceId ||
        reference.channelId !== routine.destination.conversationId ||
        reference.createdByMembershipId !== routine.destination.ownerMembershipId ||
        reference.destinationKind !== 'direct_thread' ||
        reference.destinationBindingDigest !== canonicalDigest ||
        reference.state !== 'active'
      ) {
        throw routineError('routine_authority_binding_invalid', 'Routine authority binding is invalid.');
      }
      const pending = this.db.get(
        'SELECT * FROM routine_pending_authority WHERE routine_id = ?',
        routine.id,
      ) as unknown as PendingAuthorityRow | undefined;
      if (routine.state === 'active' && !pending) return routine;
      if (
        routine.state !== 'pending_authority' ||
        !pending ||
        pending.routine_version !== routine.version ||
        pending.destination_binding_digest !== canonicalDigest
      ) {
        throw routineError('routine_authority_binding_invalid', 'Routine authority binding is invalid.');
      }
      const reservations = JSON.parse(
        pending.reservation_windows_json,
      ) as RoutineScheduleReservation[];
      this.assertCapacity(
        routine.workspaceId,
        routine.channelId,
        routine.triggerKind,
        pending.projected_daily_starts,
        reservations,
        routine.id,
      );
      const at = this.now();
      this.db.run(
        `UPDATE routines SET state = 'active', next_run_at = ?, projected_daily_starts = ?,
           reservation_windows_json = ?, updated_at = ?
         WHERE id = ? AND version = ? AND state = 'pending_authority'`,
        pending.next_run_at,
        pending.projected_daily_starts,
        pending.reservation_windows_json,
        at,
        routine.id,
        routine.version,
      );
      this.replaceReservations(routine.id, reservations);
      this.db.run('DELETE FROM routine_pending_authority WHERE routine_id = ?', routine.id);
      const active = required(this.getRoutineOrTrigger(routine.id), 'Activated routine was not readable.');
      this.appendRoutineAudit(
        `routine:activate:${routine.id}:${routine.version}:${reference.revision}`,
        'routine.activated',
        active,
        null,
        'system',
        definitionHash(routine),
        definitionHash(active),
        at,
      );
      return active;
    });
  }

  confirm(input: ConfirmRoutineInput): RoutineDefinition {
    validateRoutineScope(input.workspaceId, input.channelId, input.actorId);
    assertIdempotencyKey(input.idempotencyKey);
    return this.db.transaction(() => {
      const confirmation = this.getConfirmation(input.tokenHash);
      if (!confirmation) throw confirmationError();
      if (
        confirmation.actorId !== input.actorId ||
        confirmation.workspaceId !== input.workspaceId ||
        confirmation.channelId !== input.channelId ||
        confirmation.previewHash !== input.previewHash
      ) {
        throw confirmationError();
      }
      const replay = this.audit.findByIdempotencyKey(input.idempotencyKey);
      if (replay?.subjectId) {
        return required(this.getRoutineOrTrigger(replay.subjectId), 'Confirmed routine replay was unavailable.');
      }
      if (confirmation.consumedAt !== null) {
        throw routineError('routine_confirmation_consumed', 'Routine confirmation was already used.');
      }
      if (confirmation.expiresAt < this.now()) {
        throw routineError('routine_confirmation_expired', 'Routine confirmation expired.');
      }
      const at = this.now();
      const draft = confirmation.draft;
      let routine: RoutineDefinition;
      if (draft.action !== 'delete') {
        routine = this.applySavedDraft(
          draft,
          {
            actorId: input.actorId,
            actorClass: confirmation.actorClass,
            workspaceId: input.workspaceId,
            channelId: input.channelId,
            idempotencyKey: input.idempotencyKey,
          },
          confirmation.id,
          at,
        );
      } else {
        const current = this.requiredMutableRoutine(draft.routineId, draft.expectedVersion);
        if (current.workspaceId !== input.workspaceId || current.channelId !== input.channelId) {
          throw confirmationError();
        }
        this.db.run(
          `DELETE FROM routine_confirmations
           WHERE json_extract(draft_json, '$.routineId') = ? AND id <> ?`,
          current.id,
          confirmation.id,
        );
        this.db.run(
          `UPDATE routine_confirmations SET draft_json = ? WHERE id = ?`,
          JSON.stringify({ action: 'delete', routineId: current.id, expectedVersion: current.version }),
          confirmation.id,
        );
        this.config.retireAgentScheduleReference(current.id);
        routine = this.tombstoneRoutine(current, {
          actorId: input.actorId,
          actorClass: confirmation.actorClass,
          confirmationId: confirmation.id,
          idempotencyKey: input.idempotencyKey,
          at,
        });
      }
      this.db.run(
        'UPDATE routine_confirmations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL',
        at,
        confirmation.id,
      );
      return routine;
    });
  }

  private applySavedDraft(
    draft: Exclude<RoutineConfirmationDraft, { action: 'delete' }>,
    input: Pick<
      SaveRoutineInput,
      | 'actorId'
      | 'actorClass'
      | 'workspaceId'
      | 'channelId'
      | 'destination'
      | 'idempotencyKey'
      | 'provenance'
      | 'saveSurface'
      | 'sourceVisibility'
    >,
    confirmationId: string | null,
    at: number,
  ): RoutineDefinition {
    if (draft.action === 'create') {
      if (this.getRoutineOrTrigger(draft.routineId)) {
        throw routineError('routine_exists', 'Routine already exists.');
      }
      const destination = validateRoutineDestination(input.destination, input.channelId);
      assertDestinationAuthority(destination, draft.definition.authorityMode);
      if (destination.kind === 'direct_thread' && input.sourceVisibility === 'public') {
        throw routineError('routine_invalid_destination', 'A direct routine must remain private.');
      }
      const sourceVisibility = destination.kind === 'direct_thread'
        ? 'private'
        : (input.sourceVisibility ?? 'unknown');
      this.assertCapacity(
        input.workspaceId,
        input.channelId,
        draft.definition.triggerKind,
        draft.projectedDailyStarts,
        draft.reservations,
      );
      const definition = validateRoutineDefinition(draft.definition);
      this.insertRoutine({
        id: draft.routineId,
        workspaceId: input.workspaceId,
        channelId: input.channelId,
        destination,
        creatorUserId: input.actorId,
        definition,
        nextRunAt: draft.nextRunAt,
        projectedDailyStarts: draft.projectedDailyStarts,
        reservations: draft.reservations,
        actorId: input.actorId,
        at,
        sourceVisibility,
      });
      this.ensureRoutineWorkBinding(
        draft.routineId,
        input.workspaceId,
        input.channelId,
        sourceVisibility,
        at,
      );
      if (destination.kind === 'channel') {
        this.replaceReservations(draft.routineId, draft.reservations);
      } else if (draft.nextRunAt === null) {
        throw routineError('routine_invalid_destination', 'An event trigger posts in a Channel.');
      } else {
        this.insertPendingAuthority(
          draft.routineId,
          1,
          routineDestinationBindingDigest(draft.routineId, input.workspaceId, destination),
          draft.nextRunAt,
          draft.projectedDailyStarts,
          draft.reservations,
          at,
        );
      }
      this.insertRevision(
        draft.routineId,
        1,
        definition,
        input.actorId,
        input.actorClass,
        confirmationId,
        at,
        input.saveSurface,
      );
      this.insertRequestProvenance(
        draft.routineId,
        1,
        definition,
        input.provenance ?? null,
        null,
      );
      const routine = required(this.getRoutineOrTrigger(draft.routineId), 'Routine was not readable after create.');
      this.appendRoutineAudit(
        input.idempotencyKey,
        'routine.created',
        routine,
        input.actorId,
        input.actorClass,
        null,
        definitionHash(definition),
        at,
      );
      return routine;
    }

    const current = this.requiredMutableRoutine(draft.routineId, draft.expectedVersion);
    if (current.workspaceId !== input.workspaceId || current.channelId !== input.channelId) {
      throw routineError('routine_not_found', 'Routine was not found.');
    }
    if (current.state === 'pending_authority') {
      throw routineError(
        'routine_authority_pending',
        'Routine authority must be repaired before editing this schedule.',
      );
    }
    const requestedDestination = input.destination
      ? validateRoutineDestination(input.destination, input.channelId)
      : current.destination;
    if (!sameRoutineDestination(current.destination, requestedDestination)) {
      throw routineError('routine_invalid_destination', 'A routine destination is immutable.');
    }
    assertDestinationAuthority(current.destination, draft.definition.authorityMode);
    if (
      current.triggerKind === 'once' &&
      Number(
        this.db.get(
          `SELECT COUNT(*) AS count FROM routine_runs
           WHERE routine_id = ? AND status IN ('queued', 'admitting', 'running')`,
          current.id,
        )?.count ?? 0,
      ) > 0
    ) {
      throw routineError(
        'routine_run_conflict',
        'Wait for the active one-time occurrence to finish before editing it.',
      );
    }
    const definition = validateRoutineDefinition(draft.definition);
    if (current.state === 'active' || current.state === 'completed') {
      this.assertCapacity(
        current.workspaceId,
        current.channelId,
        draft.definition.triggerKind,
        draft.projectedDailyStarts,
        draft.reservations,
        current.id,
      );
    }
    const nextVersion = current.version + 1;
    const nextState = current.state === 'completed' ? 'active' : current.state;
    this.db.run(
      `UPDATE routines SET name = ?, description = ?, task_text = ?, trigger_kind = ?,
         schedule_input = ?, schedule_json = ?, timezone = ?, output_policy = ?,
         authority_mode = ?, state = ?, version = ?, authority_binding_version = ?, next_run_at = ?, projected_daily_starts = ?,
         reservation_windows_json = ?, updated_at = ?, updated_by = ?
       WHERE id = ? AND version = ? AND deleted_at IS NULL`,
      definition.name,
      definition.description,
      definition.taskText,
      definition.triggerKind,
      definition.scheduleInput,
      definition.scheduleJson,
      definition.timezone,
      definition.outputPolicy,
      definition.authorityMode,
      nextState,
      nextVersion,
      nextVersion,
      draft.nextRunAt,
      draft.projectedDailyStarts,
      JSON.stringify(draft.reservations),
      at,
      input.actorId,
      current.id,
      current.version,
    );
    if (nextState === 'active') this.replaceReservations(current.id, draft.reservations);
    this.insertRevision(
      current.id,
      nextVersion,
      definition,
      input.actorId,
      input.actorClass,
      confirmationId,
      at,
      input.saveSurface,
    );
    this.insertRequestProvenance(
      current.id,
      nextVersion,
      definition,
      input.provenance ?? null,
      current,
    );
    const routine = required(this.getRoutineOrTrigger(current.id), 'Routine was not readable after edit.');
    this.appendRoutineAudit(
      input.idempotencyKey,
      'routine.edited',
      routine,
      input.actorId,
      input.actorClass,
      definitionHash(current),
      definitionHash(definition),
      at,
    );
    return routine;
  }

  purgeConfirmations(): number {
    const cutoff = this.now() - ROUTINE_LIMITS.confirmationPurgeDelayMs;
    return this.db.run(
      `DELETE FROM routine_confirmations
       WHERE (consumed_at IS NOT NULL AND consumed_at < ?) OR expires_at < ?`,
      cutoff,
      cutoff,
    ).changes;
  }

  /**
   * What a scheduled run kept under its run key (Slack write ledgers and
   * receipts, and the speaker a later attempt recorded) goes with the run.
   * An isolated store without the settings table has none.
   */
  private deleteExpiredRunSettings(retentionCutoff: number): void {
    // Idle maintenance stops at one indexed lookup: reading sqlite_master scans the whole schema.
    if (!this.db.get(
      `SELECT 1 FROM routine_runs
       WHERE status IN ('succeeded', 'no_op', 'failed', 'skipped', 'cancelled', 'superseded')
         AND finished_at IS NOT NULL AND finished_at < ?
       LIMIT 1`,
      retentionCutoff,
    )) return;
    if (!this.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'")) return;
    const prefixes = [...RUN_RECEIPT_KEY_PREFIXES, ROUTINE_SPEAKER_SETTING_PREFIX]
      .map((prefix) => `${prefix}${routineOccurrenceRunKey('')}`);
    const keys = prefixes.map(() => `SELECT ? || id FROM routine_runs
       WHERE status IN ('succeeded', 'no_op', 'failed', 'skipped', 'cancelled', 'superseded')
         AND finished_at IS NOT NULL AND finished_at < ?`).join(' UNION ALL ');
    this.db.run(
      `DELETE FROM app_settings WHERE key IN (${keys})`,
      ...prefixes.flatMap((prefix) => [prefix, retentionCutoff]),
    );
  }

  cleanupRetention(): RoutineMaintenanceResult {
    const at = this.now();
    const retentionCutoff = at - ROUTINE_LIMITS.metadataRetentionMs;
    const confirmationsPurged = this.purgeConfirmations();
    const reservationsPurged = this.db.run(
      'DELETE FROM routine_schedule_reservations WHERE window_start < ?',
      at - 15 * 60 * 1_000,
    ).changes;
    const scheduleActionsDeleted = this.db.run(
      `DELETE FROM routine_schedule_actions
       WHERE status IN ('applied', 'failed')
         AND terminal_receipt_queued_at IS NOT NULL
         AND updated_at < ?`,
      at - ROUTINE_LIMITS.scheduleActionRetentionMs,
    ).changes;
    const recoveryNoticesReconciled = this.db.run(
      `UPDATE routine_recovery_deliveries
       SET status = 'unknown', updated_at = ?
       WHERE status = 'pending' AND claimed_at > 0 AND claimed_at < ?`,
      at,
      at - ROUTINE_LIMITS.recoveryDeliveryUnknownAfterMs,
    ).changes;

    let deliveryLeasesReconciled = 0;
    const staleDeliveries = this.db.all(
      `SELECT id FROM routine_runs
       WHERE delivery_status = 'leased' AND delivery_lease_until IS NOT NULL
         AND delivery_lease_until <= ?`,
      at,
    );
    for (const row of staleDeliveries) {
      const occurrenceId = String(row.id);
      const run = this.getRun(occurrenceId);
      if (!run) continue;
      // Its lease's end stays for the run's read back; a failed run's was an older build's notice.
      this.recordDelivery({ occurrenceId, outcome: 'unknown', at });
      deliveryLeasesReconciled += 1;
    }
    this.db.run(
      `UPDATE routine_runs SET notice_delivery_status = 'unknown'
       WHERE notice_delivery_status = 'leased' AND notice_delivery_lease_until IS NOT NULL
         AND notice_delivery_lease_until <= ?`,
      at,
    );

    let deadlineRunsReconciled = 0;
    // Admission settles an expired queued one-time occurrence; settleExpiredRuns a running one.
    const expiredRuns = this.db.all(
      `SELECT id, status FROM routine_runs
       WHERE (
         status = 'queued' AND deadline_at < ? AND trigger_source != 'once'
       ) OR (
         status = 'admitting' AND deadline_at + ? < ?
           AND (admission_lease_until IS NULL OR admission_lease_until <= ?)
       )
       ORDER BY deadline_at, id`,
      at,
      ROUTINE_LIMITS.admissionGraceMs,
      at,
      at,
    );
    for (const row of expiredRuns) {
      const occurrenceId = String(row.id);
      const status = String(row.status) as RoutineRunStatus;
      const current = this.getRun(occurrenceId);
      if (!current || current.status !== status) continue;
      if (status === 'queued') {
        this.transitionRun({
          occurrenceId,
          from: ['queued'],
          to: 'skipped',
          at,
          failureClass: 'capacity_limited',
          publicError: 'Routine admission expired before execution began.',
        });
      } else if (status === 'admitting') {
        this.transitionRun({
          occurrenceId,
          from: ['admitting'],
          to: 'failed',
          at,
          failureClass: 'admission_unknown',
          publicError: 'Routine admission did not reach a safely reconcilable state.',
        }, undefined, 'store');
      }
      deadlineRunsReconciled += 1;
    }

    this.deleteExpiredRunSettings(retentionCutoff);
    this.db.run(
      `DELETE FROM routine_run_admissions
       WHERE occurrence_id IN (
         SELECT id FROM routine_runs
         WHERE status IN ('succeeded', 'no_op', 'failed', 'skipped', 'cancelled', 'superseded')
           AND finished_at IS NOT NULL AND finished_at < ?
       )`,
      retentionCutoff,
    );
    this.db.run(
      `DELETE FROM routine_recovery_deliveries
       WHERE occurrence_id IN (
         SELECT id FROM routine_runs
         WHERE status IN ('succeeded', 'no_op', 'failed', 'skipped', 'cancelled', 'superseded')
           AND finished_at IS NOT NULL AND finished_at < ?
       )`,
      retentionCutoff,
    );
    const runsDeleted = this.db.run(
      `DELETE FROM routine_runs
       WHERE status IN ('succeeded', 'no_op', 'failed', 'skipped', 'cancelled', 'superseded')
         AND finished_at IS NOT NULL AND finished_at < ?`,
      retentionCutoff,
    ).changes;
    const auditEventsDeleted = this.audit.deleteBefore('scheduled_work', retentionCutoff);
    this.db.run('DELETE FROM routine_recovery_events WHERE created_at < ?', at - ROUTINE_LIMITS.recoveryEventRetentionMs);
    this.db.run('DELETE FROM routine_operator_incidents WHERE last_seen_at < ?', at - ROUTINE_LIMITS.operatorIncidentRetentionMs);
    return {
      confirmationsPurged,
      reservationsPurged,
      scheduleActionsDeleted,
      recoveryNoticesReconciled,
      deliveryLeasesReconciled,
      deadlineRunsReconciled,
      runsDeleted,
      auditEventsDeleted,
    };
  }

  getRoutine(routineId: string): RoutineDefinition | undefined {
    const routine = this.getRoutineOrTrigger(routineId);
    return routine?.triggerKind === 'event' ? undefined : routine;
  }

  getRoutineOrTrigger(routineId: string): RoutineDefinition | undefined {
    const row = this.db.get('SELECT * FROM routines WHERE id = ?', routineId);
    return row ? rowToRoutine(row as unknown as RoutineRow) : undefined;
  }

  markDueNow(routineId: string, now: number): RoutineDefinition | undefined {
    if (!isOpaqueRoutineId(routineId) || !Number.isSafeInteger(now)) {
      throw routineError('routine_invalid_id', 'Routine identifier is invalid.');
    }
    this.db.run(
      `UPDATE routines SET next_run_at = ?
         WHERE id = ? AND state = 'active' AND deleted_at IS NULL AND next_run_at IS NOT NULL`,
      now,
      routineId,
    );
    return this.getRoutine(routineId);
  }

  getRoutineByWorkId(workId: string): RoutineDefinition | undefined {
    if (!isOpaqueRoutineId(workId)) {
      throw routineError('routine_invalid_id', 'Routine identifier is invalid.');
    }
    const row = this.db.get('SELECT * FROM routines WHERE work_id = ?', workId);
    return row ? rowToRoutine(row as unknown as RoutineRow) : undefined;
  }

  listRoutines(workspaceId?: string, channelId?: string): RoutineDefinition[] {
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (workspaceId) {
      clauses.push('workspace_id = ?');
      params.push(workspaceId);
    }
    if (channelId) {
      clauses.push('channel_id = ?');
      params.push(channelId);
    }
    clauses.push(NOT_STAGED_SQL, NOT_EVENT_TRIGGER_SQL);
    return this.db
      .all(`SELECT * FROM routines WHERE ${clauses.join(' AND ')} ORDER BY created_at, id`, ...params)
      .map((row) => rowToRoutine(row as unknown as RoutineRow));
  }

  listAdminRoutinePage(input: RoutineAdminPageInput): RoutineAdminPage {
    validateAdminPageInput(input);
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (input.workspaceId) {
      clauses.push('workspace_id = ?');
      params.push(input.workspaceId);
    }
    if (input.channelId) {
      clauses.push('channel_id = ?');
      params.push(input.channelId);
    }
    if (input.destinationKind) {
      clauses.push('destination_kind = ?');
      params.push(input.destinationKind);
    }
    if (input.state === 'deleted') {
      clauses.push('deleted_at IS NOT NULL');
    } else if (input.state === 'current') {
      clauses.push("deleted_at IS NULL AND state IN ('active', 'paused')");
    } else if (input.state === 'all') {
      clauses.push('deleted_at IS NULL');
    } else if (input.state) {
      clauses.push('deleted_at IS NULL AND state = ?');
      params.push(input.state);
    }
    if (input.runStatus) {
      clauses.push(
        `EXISTS (
          SELECT 1 FROM routine_runs
          WHERE routine_runs.routine_id = routines.id AND routine_runs.status = ?
        )`,
      );
      params.push(input.runStatus);
    }
    clauses.push(NOT_STAGED_SQL, NOT_EVENT_TRIGGER_SQL);
    const cursor = input.cursor ?? 0;
    const where = `WHERE ${clauses.join(' AND ')}`;
    const rows = this.db.all(
      `SELECT * FROM routines ${where}
       ORDER BY
         CASE
           WHEN deleted_at IS NOT NULL THEN 4
           WHEN state = 'active' THEN 0
           WHEN state = 'paused' THEN 1
           WHEN state = 'completed' THEN 2
           ELSE 3
         END,
         CASE WHEN state = 'active' AND next_run_at IS NULL THEN 1 ELSE 0 END,
         CASE WHEN state = 'active' THEN next_run_at END,
         CASE WHEN state <> 'active' THEN updated_at END DESC,
         id
       LIMIT ? OFFSET ?`,
      ...params,
      input.limit + 1,
      cursor,
    );
    const hasNext = rows.length > input.limit;
    return {
      routines: rows.slice(0, input.limit).map((row) => rowToRoutine(row as unknown as RoutineRow)),
      nextCursor: hasNext ? cursor + input.limit : null,
    };
  }

  listRevisions(routineId: string): RoutineRevision[] {
    return this.db
      .all(
        `SELECT r.*,
                p.source_kind AS provenance_source_kind,
                p.request_text AS provenance_request_text,
                p.request_hash AS provenance_request_hash,
                p.event_id AS provenance_event_id,
                p.message_ts AS provenance_message_ts,
                p.thread_ts AS provenance_thread_ts,
                p.authority_source AS provenance_authority_source,
                p.source_routine_id AS provenance_source_routine_id,
                p.source_routine_version AS provenance_source_routine_version,
                p.definition_hash AS provenance_definition_hash
         FROM routine_revisions r
         LEFT JOIN routine_request_provenance p
           ON p.routine_id = r.routine_id AND p.version = r.version
         WHERE r.routine_id = ? ORDER BY r.version`,
        routineId,
      )
      .map((row) => rowToRevision(row as unknown as RevisionRow));
  }

  control(input: ControlRoutineInput, editor?: 'system'): RoutineDefinition {
    if (!isOpaqueRoutineId(input.routineId) || !isOpaqueRoutineId(input.actorId)) {
      throw routineError('routine_control_invalid', 'Routine control is invalid.');
    }
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw routineError('routine_control_invalid', 'Routine control is invalid.');
    }
    assertIdempotencyKey(input.idempotencyKey);
    let stopped = false;
    const result = this.saveRuns(saved => {
      const replay = this.audit.findByIdempotencyKey(input.idempotencyKey);
      if (replay?.subjectId) {
        return required(this.getRoutineOrTrigger(replay.subjectId), 'Routine control replay was unavailable.');
      }
      const routine = this.requiredMutableRoutine(input.routineId, input.expectedVersion);
      const target = targetState(input.action);
      const at = this.now();
      if (input.action !== 'resume') {
        // A manual run can start on a paused schedule. Resume cannot undo this run's Stop.
        stopped = this.db.run(
          `UPDATE routine_runs SET engine_run_json = json_set(engine_run_json, '$.stopPending', json('true'))
           WHERE routine_id = ? AND status = 'running' AND json_extract(engine_run_json, '$.v') IN (1, 2)`,
          routine.id,
        ).changes > 0;
        if (routine.state === target) this.cancelQueuedOccurrences(saved, routine.id, input.action, at, 'engine');
      }
      if (routine.state === target) return routine;
      // On resume too: whatever paused it, what arrived before then is not run after.
      if (routine.triggerKind === 'event') dropWaitingEvents(this.db, routine.id);
      if (routine.state === 'pending_authority' && input.action !== 'disable') {
        throw routineError('routine_transition_invalid', 'Routine state transition is invalid.');
      }
      // A Channel routine that never became active stays that way: only its
      // start's last step makes it active, so a disable is never resumed.
      if (input.action === 'resume' && routine.destination.kind === 'channel' && this.db.get(
        'SELECT 1 AS waiting FROM routine_pending_authority WHERE routine_id = ?', routine.id)) {
        throw routineError('routine_transition_invalid', 'Routine state transition is invalid.');
      }
      if (
        (input.action === 'pause' && routine.state !== 'active') ||
        (input.action === 'disable' && (routine.state === 'disabled' || routine.state === 'completed')) ||
        (input.action === 'resume' && routine.state === 'active')
      ) {
        throw routineError('routine_transition_invalid', 'Routine state transition is invalid.');
      }
      let nextRunAt = routine.nextRunAt;
      let projectedDailyStarts = routine.projectedDailyStarts;
      let reservationWindows = routine.reservationWindows;
      if (input.action === 'resume') {
        const schedule = routine.triggerKind === 'event' ? undefined : parseRoutineSchedule(routine.scheduleJson);
        if (!schedule) {
          nextRunAt = null;
          projectedDailyStarts = 0;
          reservationWindows = [];
        } else if (schedule.kind === 'once') {
          if (schedule.at <= at) {
            throw routineError(
              'routine_one_time_elapsed',
              'That one-time schedule has passed. Edit it to a new future time.',
            );
          }
          nextRunAt = schedule.at;
          projectedDailyStarts = 0;
          reservationWindows = [{ windowStart: schedule.at, count: 1 }];
        } else {
          const projection = normalizeRoutineSchedule(schedule.expression, routine.timezone, at);
          nextRunAt = projection.nextRunAt;
          projectedDailyStarts = projection.projectedDailyStarts;
          reservationWindows = projection.reservations;
        }
        this.assertCapacity(
          routine.workspaceId,
          routine.channelId,
          routine.triggerKind,
          projectedDailyStarts,
          reservationWindows,
          routine.id,
        );
        this.replaceReservations(routine.id, reservationWindows);
      } else {
        this.db.run('DELETE FROM routine_schedule_reservations WHERE routine_id = ?', routine.id);
      }
      const nextVersion = routine.version + 1;
      this.db.run(
        `UPDATE routines SET state = ?, version = ?, updated_at = ?, updated_by = ?,
           paused_at = ?, paused_by = ?, paused_reason = ?, disabled_at = ?,
           disabled_by = ?, disabled_reason = ?,
           consecutive_failures = CASE WHEN ? THEN 0 ELSE consecutive_failures END,
           next_run_at = ?, projected_daily_starts = ?, reservation_windows_json = ?
         WHERE id = ? AND version = ?`,
        target,
        nextVersion,
        at,
        input.actorId,
        target === 'paused' ? at : null,
        target === 'paused' ? input.actorId : null,
        target === 'paused' ? (input.reasonCode ?? 'member_pause') : null,
        target === 'disabled' ? at : null,
        target === 'disabled' ? input.actorId : null,
        target === 'disabled' ? (input.reasonCode ?? 'member_disable') : null,
        input.action === 'resume' ? 1 : 0,
        nextRunAt,
        projectedDailyStarts,
        JSON.stringify(reservationWindows),
        routine.id,
        routine.version,
      );
      this.insertRevision(
        routine.id,
        nextVersion,
        definitionContent(routine),
        input.actorId,
        input.actorClass,
        null,
        at,
      );
      this.copyRequestProvenance(routine.id, routine.version, nextVersion, definitionContent(routine));
      if (input.action !== 'resume') {
        // The executor still has to settle the admission that found the missing assignment.
        this.cancelQueuedOccurrences(saved, routine.id, input.action, at,
          editor === 'system' && input.reasonCode === 'assignment_missing' ? 'queued' : 'all');
      }
      const updated = required(this.getRoutineOrTrigger(routine.id), 'Routine was not readable after control.');
      this.appendRoutineAudit(
        input.idempotencyKey,
        `routine.${input.action}`,
        updated,
        input.actorId,
        input.actorClass,
        definitionHash(routine),
        definitionHash(updated),
        at,
        input.reasonCode,
      );
      return updated;
    });
    if (stopped) this.afterEngineStop?.();
    return result;
  }

  // Publish only new endings, and only after the transaction (including a
  // whole batch of due schedules) commits. A replay returns the old row.
  private saveRuns<T>(
    write: (saved: (run: RoutineRun, refusal?: OccurrenceRefusal) => void) => T,
    occurrenceId?: string,
    diagnostic?: RunFailure,
    incidentOwner: IncidentOwner = 'store',
  ): T {
    const endings: { run: RoutineRun; refusal: OccurrenceRefusal | undefined }[] = [];
    let result: T;
    try {
      result = this.db.transaction(() => write((run, refusal) => {
        if (run.status === 'failed' || run.status === 'skipped' ||
            run.status === 'cancelled' || run.status === 'superseded') endings.push({ run, refusal });
      }));
    } catch (error) {
      const first = endings[0]?.run;
      const id = first?.canonicalRunId ?? first?.id ?? occurrenceId;
      if (id && !(error instanceof RoutineStateError)) emitStorageFailure(id, error);
      throw error;
    }
    for (const { run, refusal } of endings) {
      const signal = emitRunFailed(run, () => this.listAdmissions(run.id), diagnostic, refusal);
      if (signal) queueFailureIncident(this, run, signal, incidentOwner);
    }
    return result;
  }

  createOccurrence(input: CreateRoutineOccurrenceInput): RoutineRun {
    validateOccurrenceInput(input);
    return this.saveRuns(saved => {
      let engine: EngineRun | null = null;
      if (input.requesterMembershipId !== undefined) {
        const routine = this.requiredMutableRoutine(input.routineId, input.routineVersion);
        const ref = this.currentEngineBinding(routine);
        if (input.triggerSource !== 'run_now' || !ref || !input.requesterMembershipId) scheduleUnavailable();
        engine = { v: 2, agentId: ref.agentId, runsAsMembershipId: ref.runsAsMembershipId,
          requesterMembershipId: input.requesterMembershipId };
      }
      return this.insertOccurrence(input, engine, saved);
    });
  }

  /** Inside the caller's transaction. */
  insertOccurrence(input: CreateRoutineOccurrenceInput, engine: EngineRun | null, saved?: (run: RoutineRun) => void): RoutineRun {
      const replay = this.runByIdempotencyKey(input.idempotencyKey);
      if (replay) {
        if (engine && input.triggerSource === 'run_now' &&
            (replay.routineId !== input.routineId || replay.routineVersion !== input.routineVersion ||
            replay.requestedBy !== input.requestedBy || replay.triggerSource !== 'run_now' ||
            this.dispatchRun(replay.id).engine?.requesterMembershipId !== input.requesterMembershipId)) scheduleUnavailable();
        return replay;
      }
      const routine = this.requiredMutableRoutine(input.routineId, input.routineVersion);
      if (
        (input.triggerSource !== 'run_now' &&
          (routine.state !== 'active' || routine.triggerKind !== input.triggerSource)) ||
        (input.triggerSource === 'run_now' && (
          routine.state === 'pending_authority' ||
          routine.state === 'disabled' ||
          routine.state === 'completed' ||
          routine.triggerKind !== 'schedule'
        ))
      ) {
        throw routineError('routine_state_ineligible', 'Routine cannot create this occurrence.');
      }
      const revision = this.getRevision(routine.id, input.routineVersion);
      if (!revision?.definition) {
        throw routineError('routine_revision_not_found', 'Routine revision is unavailable.');
      }
      const status: RoutineRunStatus = input.skipReason ? 'skipped' : 'queued';
      if (status === 'queued') this.assertOccurrenceCapacity(input);
      const finishedAt = status === 'skipped' ? input.queuedAt : null;
      try {
        this.db.run(
          `INSERT INTO routine_runs (
            id, idempotency_key, routine_id, routine_version, scheduled_for,
            trigger_source, requested_by, status, failure_class, public_error,
            admission_owner, admission_lease_until, flue_run_id, queued_at,
            admitted_at, started_at, finished_at, resolved_access_hash,
            resolved_agent_id, model, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, cost_estimate, cost_unit,
            deadline_at, sandbox_session_id, tool_call_count, delivery_status,
            delivery_lease_until, delivery_channel_id, delivery_message_ts,
            change_key_hash, baseline_change_key_hash, suppressed_as_no_op,
            skip_reason, missed_slot_count, first_missed_at, last_missed_at,
            trace_id, revision_json, revision_hash, engine_run_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?,
                    NULL, NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
                    NULL, NULL, ?, NULL, 0, 'none', NULL, NULL, NULL, NULL,
                    ?, 0, ?, ?, ?, ?, NULL, ?, ?, ?)`,
          input.runId,
          input.idempotencyKey,
          input.routineId,
          input.routineVersion,
          input.scheduledFor,
          input.triggerSource,
          input.requestedBy ?? null,
          status,
          input.queuedAt,
          finishedAt,
          input.deadlineAt,
          routine.lastChangeKeyHash,
          input.skipReason ?? null,
          input.missedSlotCount ?? 0,
          input.firstMissedAt ?? null,
          input.lastMissedAt ?? null,
          JSON.stringify(revision.definition),
          revision.definitionHash,
          engine ? JSON.stringify(engine) : null,
        );
      } catch (error) {
        const afterConflict = this.runByIdempotencyKey(input.idempotencyKey);
        if (afterConflict) return afterConflict;
        if (isConstraintViolation(error)) {
          throw routineError('routine_run_conflict', 'Routine already has an active occurrence.');
        }
        throw error;
      }
      const run = required(this.getRun(input.runId), 'Routine occurrence was not readable.');
      this.appendRunAudit('routine.occurrence_created', run, input.idempotencyKey, input.queuedAt);
      this.tryAdmitCanonicalOccurrence(run, routine);
      const linked = required(this.getRun(input.runId), 'Routine occurrence was not readable after linking.');
      saved?.(linked);
      return linked;
  }

  private runRow(id: string) {
    return this.db.get(`${this.routineRunProjection()} WHERE rr.id = ?`, id) as unknown as RunRow | undefined;
  }

  getRun(occurrenceId: string): RoutineRun | undefined {
    const row = this.runRow(occurrenceId);
    return row && rowToRun(row);
  }

  private dispatchRun(id: string) {
    const row = requireExisting(this.runRow(id), 'Routine occurrence was not found.');
    const engine = row.engine_run_json === null ? null : JSON.parse(row.engine_run_json) as EngineRun;
    if (row.engine_run_json !== null && engine?.v !== 1 && engine?.v !== 2) {
      throw routineError('routine_admission_conflict', 'Routine agent envelope conflicts.');
    }
    return { run: rowToRun(row), engine };
  }

  listRuns(filter: RoutineRunFilter = {}, engines = true): RoutineRun[] {
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (filter.routineId) {
      clauses.push('routine_id = ?');
      params.push(filter.routineId);
    }
    if (filter.statuses?.length) {
      if (!engines && !filter.routineId) clauses.push('engine_run_json IS NULL');
      clauses.push(`status IN (${filter.statuses.map(() => '?').join(',')})`);
      params.push(...filter.statuses);
    }
    if (filter.before) {
      clauses.push('scheduled_for < ?');
      params.push(filter.before);
    }
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .all(
        `${this.routineRunProjection()} ${where}
         ORDER BY scheduled_for DESC, id DESC LIMIT ?`,
        ...params,
        limit,
      )
      .map((row) => rowToRun(row as unknown as RunRow));
  }

  /**
   * An operator stops every occurrence that has not finished, as after
   * restoring an installation's objects: each queued, admitting or running
   * occurrence is skipped with `reason` (no notice, nothing delivered), and
   * every recovery notice still pending is closed unsent. Returns how many;
   * the Flue instance of each skipped attempt that was dispatched and not
   * settled, for the caller to abort; and each skipped running occurrence as
   * it was, with the attempt it prepared, for the caller to settle what that
   * attempt opened (its Work execution and usage). Safe to repeat.
   */
  cancelPendingWork(
    at: number,
    reason: Pick<TransitionRoutineRunInput, 'failureClass' | 'publicError' | 'skipReason'>,
  ): {
    runs: number;
    notices: number;
    dispatched: Array<{ instanceId: string; uid?: string }>;
    prepared: Array<{ run: RoutineRun; admission: RoutineAdmissionAttempt }>;
  } {
    const dispatched: Array<{ instanceId: string; uid?: string }> = [];
    const prepared: Array<{ run: RoutineRun; admission: RoutineAdmissionAttempt }> = [];
    let runs = 0;
    for (const row of this.db.all(
      "SELECT id FROM routine_runs WHERE status IN ('queued', 'admitting', 'running') ORDER BY queued_at, id",
    )) {
      const run = this.getRun(String(row.id));
      if (!run || !['queued', 'admitting', 'running'].includes(run.status)) continue;
      const admissions = this.listAdmissions(run.id);
      if (run.flueAgentEnvelope && !run.flueAgentSettlement) {
        const receipt = admissions.map((admission) => admission.flueAgentReceipt)
          .filter((candidate) => candidate !== null).at(-1);
        if (receipt) {
          dispatched.push({ instanceId: run.flueAgentEnvelope.instanceId, ...(receipt.uid ? { uid: receipt.uid } : {}) });
        }
      }
      // A running occurrence's preparing attempt, the one its envelope names
      // (else its latest), opened its Work execution and usage. One admitting
      // is only skipped, as routine execution skips a refused one.
      const envelopeAttempt = run.flueAgentEnvelope?.attemptId;
      const admission = admissions.find((candidate) => candidate.attemptId === envelopeAttempt) ?? admissions.at(-1);
      if (run.status === 'running' && admission) prepared.push({ run, admission });
      // Each occurrence is its own transaction: a retry finishes what one interrupted.
      this.transitionRun({ occurrenceId: run.id, from: [run.status], to: 'skipped', at, ...reason });
      runs += 1;
    }
    const notices = this.db.run(
      "UPDATE routine_recovery_deliveries SET status = 'unknown', updated_at = ? WHERE status = 'pending'",
      at,
    ).changes;
    return { runs, notices, dispatched, prepared };
  }

  countAdmittingOrRunningOccurrences(): number {
    return Number(
      this.db.get(
        "SELECT COUNT(*) AS count FROM routine_runs WHERE status IN ('admitting', 'running')",
      )?.count ?? 0,
    );
  }

  claimDueSchedules(input: ClaimDueRoutinesInput): RoutineDueClaimBatch {
    validateDueClaimInput(input);
    return this.saveRuns(saved => {
      const limit = Math.min(input.limit, ROUTINE_LIMITS.dueClaimsPerHeartbeat);
      const candidates = this.db.all(
        `SELECT * FROM routines
         WHERE state = 'active' AND deleted_at IS NULL AND next_run_at <= ?
         ORDER BY next_run_at, id LIMIT ?`, input.now, limit);
      const runs: RoutineRun[] = [];
      let deferredCount = 0;
      // Check the same active rows we count for capacity. A personal or unreadable
      // marker must not consume a slot, cause an overlap or reach admission.
      const active = this.db.get(
        `SELECT COUNT(*) FILTER (WHERE trigger_source <> 'event') AS count,
           group_concat(id) FILTER (WHERE status = 'queued' AND engine_run_json IS NOT NULL
             AND CASE WHEN json_valid(engine_run_json) THEN json_extract(engine_run_json, '$.v') IS NOT 2 ELSE 1 END
           ) AS obsolete
         FROM routine_runs WHERE status IN ('queued', 'admitting', 'running')`,
      );
      let activeCount = Number(active?.count ?? 0);
      // Opaque occurrence IDs cannot contain commas.
      if (typeof active?.obsolete === 'string') {
        for (const id of active.obsolete.split(',')) {
          const changed = this.db.run(
            `UPDATE routine_runs SET status = 'cancelled', finished_at = ?,
               admission_owner = NULL, admission_lease_until = NULL WHERE id = ? AND status = 'queued'`,
            input.now, id,
          ).changes;
          activeCount -= changed;
          if (changed) {
            try {
              const cancelled = this.getRun(id);
              if (cancelled) saved(cancelled);
            } catch { /* A malformed obsolete row must still release its slot. */ }
          }
        }
      }
      for (const candidate of candidates) {
        const routine = rowToRoutine(candidate as unknown as RoutineRow);
        const due = this.dueSlots(routine, input.now);
        if (!due) continue;
        const activeForRoutine = Number(
          this.db.get(
            `SELECT COUNT(*) AS count FROM routine_runs
             WHERE routine_id = ? AND status IN ('queued', 'admitting', 'running')`,
            routine.id,
          )?.count ?? 0,
        ) > 0;
        const age = input.now - due.latest;
        let skipReason: string | undefined;
        if (due.count > 1) skipReason = 'missed_schedule';
        else if (activeForRoutine) skipReason = 'overlap';
        // A missed one-time occurrence is queued with its expired deadline, so
        // execution records it failed and posts the failure notice.
        else if (age > ROUTINE_LIMITS.admissionGraceMs && routine.triggerKind !== 'once') {
          skipReason = 'admission_grace_expired';
        }
        else if (activeCount >= ROUTINE_LIMITS.concurrentDeploymentRuns) {
          deferredCount += 1;
          continue;
        }
        const slotKey = scheduledOccurrenceKey(routine.id, due.latest);
        let run: RoutineRun;
        try {
          run = this.insertOccurrence({
            runId: `rrun_${slotKey.slice(0, 32)}`,
            idempotencyKey: `routine:slot:${slotKey}`,
            routineId: routine.id,
            routineVersion: routine.version,
            scheduledFor: due.latest,
            triggerSource: routine.triggerKind === 'once' ? 'once' : 'schedule',
            queuedAt: input.now,
            deadlineAt: due.latest + ROUTINE_LIMITS.admissionGraceMs,
            ...(skipReason ? { skipReason } : {}),
            ...(due.count > 1
              ? {
                  missedSlotCount: due.count,
                  firstMissedAt: due.first,
                  lastMissedAt: due.latest,
                }
              : {}),
          }, null, saved);
        } catch (error) {
          if (isOccurrenceCapacityError(error)) {
            deferredCount += 1;
            continue;
          }
          throw error;
        }
        const oneTime = routine.triggerKind === 'once';
        const reservationWindows = oneTime
          ? []
          : projectRoutineReservationWindows(routine.scheduleJson, routine.timezone, due.latest);
        this.db.run(
          `UPDATE routines SET next_run_at = ?, last_scheduled_at = ?,
             reservation_windows_json = ? WHERE id = ? AND version = ?`,
          due.next,
          due.latest,
          JSON.stringify(reservationWindows),
          routine.id,
          routine.version,
        );
        this.replaceReservations(routine.id, reservationWindows);
        if (oneTime && run.status === 'skipped') {
          this.completeOneTimeRoutine(run.routineId, run.id, input.now, 'skipped');
        }
        runs.push(run);
        if (!skipReason) activeCount += 1;
      }
      return { runs, scannedCount: candidates.length, deferredCount };
    });
  }

  startAdmissionAttempt(input: StartRoutineAdmissionInput): RoutineAdmissionAttempt {
    if (
      !isOpaqueRoutineId(input.occurrenceId) ||
      typeof input.owner !== 'string' ||
      input.owner.length < 1 ||
      input.owner.length > 200 ||
      !Number.isSafeInteger(input.leaseUntil) ||
      !Number.isSafeInteger(input.invokeStartedAt)
    ) {
      throw routineError('routine_admission_invalid', 'Routine admission is invalid.');
    }
    return this.db.transaction(() => {
      const run = requireExisting(this.getRun(input.occurrenceId), 'Routine occurrence was not found.');
      if (run.status !== 'queued' && run.status !== 'admitting') {
        throw routineError('routine_run_transition_invalid', 'Routine occurrence cannot be admitted.');
      }
      if (
        run.status === 'admitting' &&
        (run.flueRunId !== null || (run.admissionLeaseUntil ?? 0) > input.invokeStartedAt)
      ) {
        throw routineError('routine_admission_leased', 'Routine admission is already in progress.');
      }
      const row = this.db.get(
        `SELECT COALESCE(MAX(attempt), 0) AS attempt
         FROM routine_run_admissions WHERE occurrence_id = ?`,
        input.occurrenceId,
      );
      const attempt = Number(row?.attempt ?? 0) + 1;
      this.db.run(
        `UPDATE routine_runs SET status = 'admitting', admission_owner = ?,
           admission_lease_until = ? WHERE id = ?`,
        input.owner,
        input.leaseUntil,
        input.occurrenceId,
      );
      this.db.run(
        `INSERT INTO routine_run_admissions (
          occurrence_id, attempt, attempt_id, flue_run_id, flue_agent_receipt_json,
          invoke_started_at, receipt_at, visible_at, status, safe_error
        ) VALUES (?, ?, ?, NULL, NULL, ?, NULL, NULL, 'attempting', NULL)`,
        input.occurrenceId,
        attempt,
        routineAttemptId(input.occurrenceId, attempt),
        input.invokeStartedAt,
      );
      return required(this.getAdmission(input.occurrenceId, attempt), 'Routine admission attempt was not readable.');
    });
  }

  recordAdmissionReceipt(
    occurrenceId: string,
    attempt: number,
    flueRunId: string,
    receiptAt: number,
  ): RoutineAdmissionAttempt {
    if (
      !isOpaqueRoutineId(occurrenceId) ||
      !Number.isSafeInteger(attempt) ||
      attempt < 1 ||
      !isOpaqueRoutineId(flueRunId) ||
      !Number.isSafeInteger(receiptAt)
    ) {
      throw routineError('routine_admission_invalid', 'Routine admission is invalid.');
    }
    return this.db.transaction(() => {
      const admission = requireExisting(this.getAdmission(occurrenceId, attempt), 'Routine admission attempt was not found.');
      if (admission.flueRunId && admission.flueRunId !== flueRunId) {
        throw routineError('routine_admission_conflict', 'Routine admission receipt conflicts.');
      }
      try {
        this.db.run(
          `UPDATE routine_run_admissions SET flue_run_id = ?, receipt_at = ?,
             visible_at = ?, status = 'attached' WHERE occurrence_id = ? AND attempt = ?`,
          flueRunId,
          receiptAt,
          receiptAt,
          occurrenceId,
          attempt,
        );
        this.db.run(
          `UPDATE routine_runs SET flue_run_id = COALESCE(flue_run_id, ?), admitted_at = ?
           WHERE id = ?`,
          flueRunId,
          receiptAt,
          occurrenceId,
        );
      } catch (error) {
        if (isConstraintViolation(error)) {
          throw routineError('routine_flue_run_conflict', 'Flue run is already linked.');
        }
        throw error;
      }
      return required(this.getAdmission(occurrenceId, attempt), 'Routine admission receipt was not readable.');
    });
  }

  resolveAdmission(input: ResolveRoutineAdmissionInput): RoutineRun {
    if (
      !isOpaqueRoutineId(input.occurrenceId) ||
      !Number.isSafeInteger(input.at) ||
      !Number.isSafeInteger(input.attempt) ||
      input.attempt < 1 ||
      !['absent', 'unknown'].includes(input.outcome)
    ) {
      throw routineError('routine_admission_invalid', 'Routine admission is invalid.');
    }
    const safeError = validatePublicRoutineError(input.safeError);
    return this.saveRuns(saved => {
      const admission = requireExisting(
        this.getAdmission(input.occurrenceId, input.attempt),
        'Routine admission attempt was not found.',
      );
      const run = requireExisting(this.getRun(input.occurrenceId), 'Routine occurrence was not found.');
      if (admission.status !== 'attempting' || run.status !== 'admitting') {
        throw routineError('routine_admission_conflict', 'Routine admission already resolved.');
      }
      this.db.run(
        `UPDATE routine_run_admissions SET status = ?, visible_at = ?, safe_error = ?
         WHERE occurrence_id = ? AND attempt = ? AND status = 'attempting'`,
        input.outcome === 'absent' ? 'failed' : 'unknown',
        input.at,
        safeError,
        input.occurrenceId,
        input.attempt,
      );
      if (input.outcome === 'absent') {
        this.db.run(
          `UPDATE routine_runs SET status = 'queued', admission_owner = NULL,
             admission_lease_until = NULL WHERE id = ? AND status = 'admitting'`,
          input.occurrenceId,
        );
      } else {
        this.db.run(
          `UPDATE routine_runs SET status = 'failed', failure_class = 'admission_unknown',
             public_error = ?, finished_at = ?, admission_owner = NULL,
             admission_lease_until = NULL WHERE id = ? AND status = 'admitting'`,
          safeError,
          input.at,
          input.occurrenceId,
        );
        this.applyRoutineOutcome(run, 'failed', 'admission_unknown', input.at);
      }
      const updated = required(this.getRun(input.occurrenceId), 'Routine occurrence was not readable.');
      this.appendRunAudit(
        input.outcome === 'absent'
          ? 'routine.admission_absent'
          : 'routine.occurrence_failed',
        updated,
        `routine:admission:${input.occurrenceId}:${input.attempt}:${input.outcome}`,
        input.at,
        input.outcome === 'unknown' ? 'admission_unknown' : 'proven_absence',
      );
      saved(updated);
      return updated;
    }, input.outcome === 'unknown' ? input.occurrenceId : undefined);
  }

  beginOccurrence(input: BeginRoutineOccurrenceInput): 'started' | 'superseded' {
    if (
      !isOpaqueRoutineId(input.occurrenceId) ||
      !isOpaqueRoutineId(input.flueRunId) ||
      !Number.isSafeInteger(input.startedAt) ||
      (input.resolvedAccessHash !== undefined && !/^[a-f0-9]{64}$/.test(input.resolvedAccessHash)) ||
      (input.resolvedAgentId !== undefined && !isOpaqueRoutineId(input.resolvedAgentId)) ||
      (input.model !== undefined && (!input.model || input.model.length > 500)) ||
      (input.providerAuthRoute !== undefined &&
        !['openai_api_key', 'openai_subscription'].includes(input.providerAuthRoute)) ||
      (input.traceId !== undefined && !isOpaqueRoutineId(input.traceId))
    ) {
      throw routineError('routine_admission_invalid', 'Routine admission is invalid.');
    }
    return this.saveRuns(saved => {
      const { run, engine } = this.dispatchRun(input.occurrenceId);
      // The older executor cannot narrow an event run.
      if (engine || run.triggerSource === 'event') return 'superseded';
      if (run.status === 'running' && run.flueRunId === input.flueRunId) return 'started';
      if (run.status !== 'admitting' || (run.flueRunId && run.flueRunId !== input.flueRunId)) {
        this.markAdmissionSuperseded(input.occurrenceId, input.flueRunId, input.startedAt);
        return 'superseded';
      }
      const routine = this.getRoutineOrTrigger(run.routineId);
      if (
        run.triggerSource !== 'run_now' &&
        (!routine || routine.deletedAt !== null || routine.state !== 'active')
      ) {
        this.db.run(
          `UPDATE routine_runs SET status = 'superseded', finished_at = COALESCE(finished_at, ?),
             admission_owner = NULL, admission_lease_until = NULL
           WHERE id = ? AND status = 'admitting'`,
          input.startedAt,
          run.id,
        );
        this.markAdmissionSuperseded(input.occurrenceId, input.flueRunId, input.startedAt);
        const superseded = required(this.getRun(run.id), 'Routine occurrence was not readable.');
        saved(superseded);
        this.appendRunAudit(
          'routine.occurrence_superseded',
          superseded,
          `routine:begin-superseded:${input.occurrenceId}:${input.flueRunId}`,
          input.startedAt,
          'routine_ineligible',
        );
        return 'superseded';
      }
      try {
        this.db.run(
          `UPDATE routine_runs SET status = 'running', flue_run_id = ?, admitted_at = COALESCE(admitted_at, ?),
             started_at = ?, resolved_access_hash = ?, resolved_agent_id = ?, model = ?,
             provider_auth_route = ?, trace_id = ?,
             admission_owner = NULL, admission_lease_until = NULL
           WHERE id = ? AND status = 'admitting'`,
          input.flueRunId,
          input.startedAt,
          input.startedAt,
          input.resolvedAccessHash ?? null,
          input.resolvedAgentId ?? null,
          input.model ?? null,
          input.providerAuthRoute ?? null,
          input.traceId ?? null,
          input.occurrenceId,
        );
      } catch (error) {
        if (isConstraintViolation(error)) {
          this.markAdmissionSuperseded(input.occurrenceId, input.flueRunId, input.startedAt);
          return 'superseded';
        }
        throw error;
      }
      const linked = this.db.run(
        `UPDATE routine_run_admissions SET flue_run_id = ?, receipt_at = COALESCE(receipt_at, ?),
           visible_at = COALESCE(visible_at, ?), status = 'attached'
         WHERE occurrence_id = ? AND attempt = (
           SELECT MAX(attempt) FROM routine_run_admissions
           WHERE occurrence_id = ? AND (flue_run_id IS NULL OR flue_run_id = ?)
         )`,
        input.flueRunId,
        input.startedAt,
        input.startedAt,
        input.occurrenceId,
        input.occurrenceId,
        input.flueRunId,
      ).changes;
      if (linked === 0) {
        const nextAttempt = this.nextAdmissionNumber(input.occurrenceId);
        this.db.run(
          `INSERT INTO routine_run_admissions (
            occurrence_id, attempt, attempt_id, flue_run_id, flue_agent_receipt_json,
            invoke_started_at, receipt_at, visible_at, status, safe_error
          ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'attached', NULL)`,
          input.occurrenceId,
          nextAttempt,
          routineAttemptId(input.occurrenceId, nextAttempt),
          input.flueRunId,
          input.startedAt,
          input.startedAt,
          input.startedAt,
        );
      }
      const started = required(this.getRun(input.occurrenceId), 'Routine occurrence was not readable.');
      this.appendRunAudit(
        'routine.occurrence_started',
        started,
        `routine:begin:${input.occurrenceId}:${input.flueRunId}`,
        input.startedAt,
      );
      return 'started';
    });
  }

  findRunningAgentDispatch(instanceId: string): RoutineAgentDispatchEnvelope | undefined {
    if (typeof instanceId !== 'string' || instanceId.length === 0 || instanceId.length > 256) {
      return undefined;
    }
    // Running occurrences are few, and the status index bounds the scan.
    const rows = this.db.all(
      `SELECT flue_agent_envelope_json FROM routine_runs
       WHERE status = 'running' AND engine_run_json IS NULL AND flue_agent_envelope_json IS NOT NULL
         AND json_extract(flue_agent_envelope_json, '$.instanceId') = ?
       LIMIT 2`,
      instanceId,
    );
    if (rows.length !== 1) return undefined;
    return JSON.parse(String(rows[0]!.flue_agent_envelope_json)) as RoutineAgentDispatchEnvelope;
  }

  prepareAgentDispatch(input: PrepareRoutineAgentDispatchInput, requireEngine = false): 'started' | 'superseded' {
    validateAgentDispatchInput(input);
    return this.saveRuns(saved => {
      let { run, engine } = this.dispatchRun(input.occurrenceId);
      const admission = requireExisting(
        this.getAdmission(input.occurrenceId, input.attempt),
        'Routine admission attempt was not found.',
      );
      if (admission.attemptId !== input.envelope.attemptId) {
        throw routineError('routine_admission_conflict', 'Routine attempt identity conflicts.');
      }
      if (requireEngine) {
        const current = this.getRoutineOrTrigger(run.routineId);
        const ref = current && this.currentEngineBinding(current);
        if (!ref || ref.authorityReceiptId !== input.resolvedAuthorityReceiptId ||
            ref.agentId !== input.resolvedAgentId || ref.runsAsMembershipId !== input.resolvedRunsAsMembershipId) scheduleUnavailable();
        engine ??= { v: 2, agentId: ref.agentId, runsAsMembershipId: ref.runsAsMembershipId };
      }
      if (engine && (engine.v !== 2 || engine.stopPending || engine.agentId !== input.resolvedAgentId ||
          engine.runsAsMembershipId !== input.resolvedRunsAsMembershipId || input.envelope.schemaVersion !== 2 ||
          (input.envelope.initialData as RoutineExecutionInitialData | null)
            ?.runtimePlan?.runtimeModelRoute?.source !== 'native_engine')) return 'superseded';
      if (run.status === 'running') {
        // Two observers may have built a fresh envelope with different start times.
        // Only a reattachment reads the persisted winner and reuses its dispatch.
        if (sameJson(run.flueAgentEnvelope, input.envelope)) return 'started';
        if (requireEngine) return 'superseded';
        throw routineError('routine_admission_conflict', 'Routine agent envelope conflicts.');
      }
      if (engine && (engine.firstJobId || admission.status !== 'attempting')) return 'superseded';
      if (run.status !== 'admitting' || run.flueRunId !== null) {
        this.db.run(
          `UPDATE routine_run_admissions SET status = 'superseded', visible_at = COALESCE(visible_at, ?)
           WHERE occurrence_id = ? AND attempt = ? AND status = 'attempting'`,
          input.startedAt,
          input.occurrenceId,
          input.attempt,
        );
        return 'superseded';
      }
      const routine = this.getRoutineOrTrigger(run.routineId);
      // A build that does not read events cannot say how many its prompt holds.
      if (run.triggerSource === 'event' && (input.envelope.schemaVersion !== 2 ||
          (input.envelope.initialData as RoutineExecutionInitialData).events !== Number(this.db.get(
            'SELECT COUNT(*) AS count FROM routine_events WHERE occurrence_id = ?', run.id)?.count))) {
        throw routineError('routine_admission_conflict', 'An event run needs its events in its narrowed envelope.');
      }
      if (input.envelope.schemaVersion === 2 && (!routine ||
          input.envelope.message.attributes.routineId !== run.routineId ||
          input.envelope.message.attributes.occurrenceId !== run.id ||
          input.envelope.message.attributes.workspaceId !== routine.workspaceId ||
          input.envelope.message.attributes.conversationId !== routine.channelId ||
          input.envelope.message.attributes.destinationKind !== routine.destination.kind ||
          input.envelope.message.attributes.ownerAgentId !== input.resolvedAgentId ||
          input.envelope.message.attributes.ownerMembershipId !== input.resolvedRunsAsMembershipId ||
          input.envelope.message.attributes.threadTs !== (
            routine.destination.threadTs ?? ''
          ) ||
          input.envelope.message.attributes.triggerSource !== run.triggerSource ||
          input.envelope.message.attributes.scheduledFor !== String(run.scheduledFor))) {
        throw routineError('routine_admission_conflict', 'Routine schedule signal conflicts.');
      }
      if (
        run.triggerSource !== 'run_now' &&
        (!routine || routine.deletedAt !== null || routine.state !== 'active')
      ) {
        this.db.run(
          `UPDATE routine_runs SET status = 'superseded', finished_at = COALESCE(finished_at, ?),
             admission_owner = NULL, admission_lease_until = NULL
           WHERE id = ? AND status = 'admitting'`,
          input.startedAt,
          run.id,
        );
        this.db.run(
          `UPDATE routine_run_admissions SET status = 'superseded', visible_at = ?
           WHERE occurrence_id = ? AND attempt = ?`,
          input.startedAt,
          input.occurrenceId,
          input.attempt,
        );
        saved({ ...run, status: 'superseded', finishedAt: input.startedAt });
        return 'superseded';
      }
      const plan = (input.envelope.initialData as RoutineExecutionInitialData | null)?.runtimePlan;
      if (!!engine !== (plan?.runtimeModelRoute?.source === 'native_engine') ||
          (engine && (!requireEngine || plan?.modelRoute?.payer !== 'workspace-subscription'))) scheduleUnavailable();
      if (engine) {
        const route = plan?.modelRoute;
        if (!route || !workspaceVendor(route.provider) || !matchesConnection(route, readConnectionInTransaction({
          db: this.db, env: routingEnv(engineEnv(this.db)) ?? process.env,
          settings: new SettingsStoreLogic(this.db), identity: new IdentityStoreLogic(this.db),
        }, route.provider))) scheduleUnavailable();
      }
      // Before the envelope: once it is saved, the attempt's instance may be addressed.
      this.objects?.recordAgentInstance('routine_agent', input.envelope.instanceId);
      this.db.run(
        `UPDATE routine_runs SET status = 'running', started_at = ?,
           resolved_access_hash = ?, resolved_agent_id = ?,
           resolved_authority_receipt_id = ?, resolved_runs_as_membership_id = ?, model = ?,
           provider_auth_route = ?, trace_id = ?, flue_agent_envelope_json = ?, engine_run_json = ?,
           admission_owner = NULL, admission_lease_until = NULL
         WHERE id = ? AND status = 'admitting'`,
        input.startedAt,
        input.resolvedAccessHash,
        input.resolvedAgentId,
        input.resolvedAuthorityReceiptId,
        input.resolvedRunsAsMembershipId,
        input.model,
        input.providerAuthRoute ?? null,
        input.traceId,
        JSON.stringify(input.envelope),
        engine ? JSON.stringify({ ...engine, firstJobId: crypto.randomUUID() }) : null,
        input.occurrenceId,
      );
      const started = required(this.getRun(input.occurrenceId), 'Routine occurrence was not readable.');
      this.appendRunAudit(
        'routine.occurrence_started',
        started,
        `routine:agent-begin:${input.envelope.attemptId}`,
        input.startedAt,
      );
      return 'started';
    });
  }

  recordAgentReceipt(input: RecordRoutineAgentReceiptInput): RoutineAdmissionAttempt {
    validateAgentReceiptInput(input);
    return this.db.transaction(() => {
      const { run, engine } = this.dispatchRun(input.occurrenceId);
      const admission = requireExisting(
        this.getAdmission(input.occurrenceId, input.attempt),
        'Routine admission attempt was not found.',
      );
      if (engine?.stopPending || run.status !== 'running' || run.flueAgentEnvelope?.attemptId !== admission.attemptId) {
        throw routineError('routine_admission_conflict', 'Routine agent receipt was superseded.');
      }
      if (admission.flueAgentReceipt) {
        if (sameJson(admission.flueAgentReceipt, input.receipt)) return admission;
        throw routineError('routine_admission_conflict', 'Routine agent receipt conflicts.');
      }
      this.db.run(
        `UPDATE routine_run_admissions SET flue_agent_receipt_json = ?, receipt_at = ?,
           visible_at = ?, status = 'attached'
         WHERE occurrence_id = ? AND attempt = ? AND flue_agent_receipt_json IS NULL`,
        JSON.stringify(input.receipt),
        input.at,
        input.at,
        input.occurrenceId,
        input.attempt,
      );
      this.db.run(
        'UPDATE routine_runs SET admitted_at = COALESCE(admitted_at, ?) WHERE id = ?',
        input.at,
        input.occurrenceId,
      );
      return required(
        this.getAdmission(input.occurrenceId, input.attempt),
        'Routine agent receipt was not readable.',
      );
    });
  }

  /** The first saved settlement stands; an older build's differing one still conflicts. */
  recordAgentSettlement(input: RecordRoutineAgentSettlementInput): RoutineRun {
    validateAgentSettlement(input.settlement);
    return this.saveRuns(() => {
      const { run, engine } = this.dispatchRun(input.occurrenceId);
      if (engine?.stopPending || (engine && run.status !== 'running')) {
        throw routineError('routine_run_transition_invalid', 'Routine agent settlement was superseded.');
      }
      if (run.flueAgentSettlement) {
        if (sameJson(run.flueAgentSettlement, input.settlement) || input.settlement.sideEffects !== undefined) return run;
        throw routineError('routine_run_settlement_conflict', 'Routine agent settlement conflicts.');
      }
      if (run.status !== 'running' || !run.flueAgentEnvelope) {
        throw routineError('routine_run_transition_invalid', 'Routine agent settlement was superseded.');
      }
      this.db.run(
        `UPDATE routine_runs SET flue_agent_settlement_json = ?, side_effects_json = ?
         WHERE id = ? AND status = 'running' AND flue_agent_settlement_json IS NULL`,
        JSON.stringify(input.settlement),
        input.settlement.sideEffects ? JSON.stringify(input.settlement.sideEffects) : null,
        input.occurrenceId,
      );
      return required(this.getRun(input.occurrenceId), 'Routine agent settlement was not readable.');
    }, input.occurrenceId);
  }

  transitionRun(
    input: TransitionRoutineRunInput, stoppedJob?: string,
    incidentOwner: IncidentOwner = 'observer',
  ): RoutineRun {
    if (
      !isOpaqueRoutineId(input.occurrenceId) ||
      !Number.isSafeInteger(input.at) ||
      !Array.isArray(input.from) ||
      input.from.length < 1 ||
      !validResultMetadata(input)
    ) {
      throw routineError('routine_run_transition_invalid', 'Routine occurrence transition is invalid.');
    }
    return this.saveRuns(saved => {
      const { run, engine } = this.dispatchRun(input.occurrenceId);
      if (run.status === input.to) return run;
      if (engine?.stopPending || stoppedJob) {
        if (!stoppedJob || !engine?.stopPending || engine.firstJobId !== stoppedJob || input.to !== 'skipped') {
          throw routineError('routine_run_transition_invalid', 'Routine occurrence transition is invalid.');
        }
        this.db.run("UPDATE routine_runs SET engine_run_json = json_remove(engine_run_json, '$.stopPending') WHERE id = ?", run.id);
      }
      if (!input.from.includes(run.status) || !validTransition(run.status, input.to)) {
        throw routineError('routine_run_transition_invalid', 'Routine occurrence transition is invalid.');
      }
      if (input.failureClass === 'direct_thread_unavailable') {
        const routine = this.getRoutineOrTrigger(run.routineId);
        if (!routine || routine.destination.kind !== 'direct_thread' || input.to !== 'failed') {
          throw routineError('routine_run_transition_invalid', 'Routine occurrence transition is invalid.');
        }
      }
      const publicError = validatePublicRoutineError(input.publicError);
      const skipReason = validateRoutineSkipReason(input.skipReason);
      const finishedAt = TERMINAL_RUN_STATUSES.has(input.to) ? input.at : null;
      this.db.run(
        `UPDATE routine_runs SET status = ?, failure_class = ?, public_error = ?, skip_reason = COALESCE(?, skip_reason),
           finished_at = COALESCE(?, finished_at), admission_owner = NULL,
           admission_lease_until = NULL, model = COALESCE(?, model),
           input_tokens = COALESCE(?, input_tokens), output_tokens = COALESCE(?, output_tokens),
           cache_read_tokens = COALESCE(?, cache_read_tokens),
           cache_write_tokens = COALESCE(?, cache_write_tokens),
           cost_estimate = COALESCE(?, cost_estimate), cost_unit = COALESCE(?, cost_unit),
           usage_ledger_operation_id = COALESCE(?, usage_ledger_operation_id),
           usage_provenance = COALESCE(?, usage_provenance),
           usage_completeness = COALESCE(?, usage_completeness),
           tool_call_count = COALESCE(?, tool_call_count),
           change_key_hash = COALESCE(?, change_key_hash),
           suppressed_as_no_op = COALESCE(?, suppressed_as_no_op)
         WHERE id = ? AND status = ?`,
        input.to,
        input.failureClass ?? null,
        publicError,
        skipReason,
        finishedAt,
        input.model ?? null,
        input.inputTokens ?? null,
        input.outputTokens ?? null,
        input.cacheReadTokens ?? null,
        input.cacheWriteTokens ?? null,
        input.costEstimate ?? null,
        input.costUnit ?? null,
        input.usageLedgerOperationId ?? null,
        input.usageProvenance ?? null,
        input.usageCompleteness ?? null,
        input.toolCallCount ?? null,
        input.changeKeyHash ?? null,
        input.suppressedAsNoOp === undefined ? null : (input.suppressedAsNoOp ? 1 : 0),
        run.id,
        run.status,
      );
      if (stoppedJob) {
        // The member's control stands, even for a one-shot.
        if (input.failureClass === 'unknown_external_outcome') this.pauseRoutineForUnknownOutcome(run, input.failureClass, input.at);
        this.db.run('UPDATE routines SET last_finished_at = ? WHERE id = ?', input.at, run.routineId);
      } else if (finishedAt !== null) this.applyRoutineOutcome(run, input.to, input.failureClass ?? null, input.at);
      const updated = required(this.getRun(run.id), 'Routine occurrence was not readable after transition.');
      this.appendRunAudit(
        `routine.occurrence_${input.to}`,
        updated,
        `routine:transition:${run.id}:${input.to}`,
        input.at,
        input.failureClass,
      );
      // A recovering observer can still have the engine's durable report.
      saved(updated, !input.diagnostic && input.to === 'failed' && updated.flueAgentSettlement?.outcome !== 'completed'
        && engine?.refusal?.v === 1 ? engine.refusal.kind : undefined);
      return updated;
    }, input.occurrenceId, stoppedJob ? { cause: 'engine_stopped', stage: 'model' } : input.diagnostic, incidentOwner);
  }

  /** `busy` while another run of the routine holds a lease within `reportDay`. */
  claimDelivery(input: ClaimRoutineDeliveryInput): RoutineDeliveryClaim {
    if (
      !isOpaqueRoutineId(input.occurrenceId) ||
      !Number.isSafeInteger(input.at) ||
      !Number.isSafeInteger(input.leaseUntil) ||
      input.leaseUntil <= input.at ||
      input.leaseUntil > input.at + ROUTINE_LIMITS.deliveryLeaseMs ||
      (input.reportDay !== undefined && !isReportDay(input.reportDay)) ||
      (input.threadTs !== undefined && !/^\d{1,20}\.\d{1,12}$/.test(input.threadTs))
    ) {
      throw routineError('routine_delivery_invalid', 'Routine delivery claim is invalid.');
    }
    return this.db.transaction(() => {
      const { run, engine } = this.dispatchRun(input.occurrenceId);
      if (engine?.stopPending || !['running', 'failed'].includes(run.status) || run.deliveryStatus !== 'none') return 'superseded';
      const day = input.reportDay;
      if (day && this.db.get(
        `SELECT 1 AS leased FROM routine_runs
         WHERE routine_id = ? AND scheduled_for >= ? AND scheduled_for < ? AND id != ?
           AND delivery_status = 'leased' LIMIT 1`,
        run.routineId, day.from, day.to, run.id,
      )) return 'busy';
      this.db.run(
        `UPDATE routine_runs SET delivery_status = 'leased', delivery_lease_until = ?,
           delivery_attempts = delivery_attempts + 1, delivery_thread_ts = COALESCE(?, delivery_thread_ts)
         WHERE id = ? AND status IN ('running', 'failed') AND delivery_status = 'none'`,
        input.leaseUntil,
        input.threadTs ?? null,
        run.id,
      );
      return this.getRun(run.id)?.deliveryStatus === 'leased' ? 'claimed' : 'superseded';
    });
  }

  recordDelivery(input: RecordRoutineDeliveryInput): RoutineRun {
    if (
      !isOpaqueRoutineId(input.occurrenceId) ||
      !Number.isSafeInteger(input.at) ||
      !['delivered', 'unknown', 'failed'].includes(input.outcome) ||
      (input.failureClass !== undefined &&
        (!['direct_thread_unavailable', 'channel_destination_unavailable', 'slack_rate_limited', 'result_invalid',
          'delivery_unknown'].includes(input.failureClass) ||
          input.outcome !== (input.failureClass === 'delivery_unknown' ? 'unknown' : 'failed'))) ||
      (input.channelId !== undefined && !isOpaqueRoutineId(input.channelId)) ||
      (input.messageTs !== undefined && !/^\d{1,20}\.\d{1,12}$/.test(input.messageTs)) ||
      (input.threadTs !== undefined && !/^\d{1,20}\.\d{1,12}$/.test(input.threadTs)) ||
      (input.changeKeyHash !== undefined &&
        input.changeKeyHash !== null &&
        !/^[a-f0-9]{64}$/.test(input.changeKeyHash)) ||
      (input.outcome === 'delivered' && (!input.channelId || !input.messageTs))
    ) {
      throw routineError('routine_delivery_invalid', 'Routine delivery result is invalid.');
    }
    return this.db.transaction(() => {
      const run = requireExisting(this.getRun(input.occurrenceId), 'Routine occurrence was not found.');
      if (!['running', 'failed'].includes(run.status) || run.deliveryStatus !== 'leased') {
        throw routineError('routine_delivery_superseded', 'Routine delivery was superseded.');
      }
      if (input.failureClass === 'direct_thread_unavailable') {
        const routine = this.getRoutineOrTrigger(run.routineId);
        if (!routine || routine.destination.kind !== 'direct_thread') {
          throw routineError('routine_delivery_invalid', 'Routine delivery result is invalid.');
        }
      }
      // An unknown outcome keeps its lease's end, the window a later run reads Slack back over.
      this.db.run(
        `UPDATE routine_runs SET delivery_status = ?,
           delivery_lease_until = CASE WHEN ? = 'unknown' THEN delivery_lease_until END,
           delivery_channel_id = ?, delivery_message_ts = ?,
           failure_class = CASE WHEN status = 'running' THEN ? ELSE failure_class END,
           change_key_hash = COALESCE(?, change_key_hash) WHERE id = ?`,
        input.outcome,
        input.outcome,
        input.channelId ?? null,
        input.messageTs ?? null,
        input.failureClass ?? (input.outcome === 'unknown' ? 'delivery_unknown' : null),
        input.changeKeyHash ?? null,
        run.id,
      );
      if (input.outcome === 'delivered') keepSubjectThread(this.db, run, input.messageTs!, input.threadTs);
      if (input.outcome === 'delivered' && input.changeKeyHash) {
        this.db.run(
          'UPDATE routines SET last_change_key_hash = ? WHERE id = ? AND deleted_at IS NULL',
          input.changeKeyHash,
          run.routineId,
        );
      }
      if (run.status === 'failed' && input.failureClass === 'direct_thread_unavailable') {
        this.pauseRoutineForDirectThreadFailure(run, input.at);
      }
      const updated = required(this.getRun(run.id), 'Routine occurrence was not readable after delivery.');
      this.appendRunAudit(
        `routine.delivery_${input.outcome}`,
        updated,
        `routine:delivery:${run.id}:${input.outcome}`,
        input.at,
      );
      return updated;
    });
  }

  /** Loaded on first use (day-post-store.ts). */
  async listReportDateDeliveries(input: ListRoutineReportDateDeliveriesInput): Promise<RoutineReportDateDelivery[]> {
    return (await import('./day-post-store.ts')).listReportDateDeliveries(this, input);
  }

  async reconcileDelivery(input: ReconcileRoutineDeliveryInput): Promise<RoutineRun> {
    return (await import('./day-post-store.ts')).reconcileDelivery(this, input);
  }

  async releaseDelivery(input: ReleaseRoutineDeliveryInput): Promise<RoutineRun> {
    return (await import('./day-post-store.ts')).releaseDelivery(this, input);
  }

  async recordDeliveryPost(input: RecordRoutineDeliveryPostInput): Promise<RoutineRun> {
    return (await import('./day-post-store.ts')).recordDeliveryPost(this, input);
  }

  getRecoveryDelivery(occurrenceId: string): RoutineRecoveryDelivery | undefined {
    if (!isOpaqueRoutineId(occurrenceId)) {
      throw routineError('routine_recovery_delivery_invalid', 'Routine recovery delivery is invalid.');
    }
    const row = this.db.get(
      'SELECT * FROM routine_recovery_deliveries WHERE occurrence_id = ?',
      occurrenceId,
    );
    return row ? rowToRecoveryDelivery(row as unknown as RecoveryDeliveryRow) : undefined;
  }

  listPendingRecoveryDeliveries(limit = 25, engines = true): RoutineRecoveryDelivery[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw routineError('routine_recovery_delivery_invalid', 'Routine recovery delivery is invalid.');
    }
    return this.db.all(
      `SELECT * FROM routine_recovery_deliveries
       WHERE status = 'pending' AND claimed_at = 0
         ${engines ? '' : `AND NOT EXISTS (SELECT 1 FROM routine_runs WHERE engine_run_json IS NOT NULL
           AND occurrence_id IN (id, '${dailyLimitNoticeId('')}' || id))`}
       ORDER BY updated_at ASC, occurrence_id ASC LIMIT ?`,
      limit,
    ).map((row) => rowToRecoveryDelivery(row as unknown as RecoveryDeliveryRow));
  }

  claimRecoveryDelivery(
    input: ClaimRoutineRecoveryDeliveryInput,
  ): 'claimed' | 'superseded' {
    if (!isOpaqueRoutineId(input.occurrenceId) ||
        !Number.isSafeInteger(input.at) || input.at <= 0) {
      throw routineError('routine_recovery_delivery_invalid', 'Routine recovery delivery is invalid.');
    }
    return this.db.transaction(() => {
      const current = required(
        this.getRecoveryDelivery(input.occurrenceId),
        'Routine recovery delivery was not found.',
      );
      if (current.status !== 'pending' || current.claimedAt !== null) return 'superseded';
      this.db.run(
        `UPDATE routine_recovery_deliveries SET claimed_at = ?, updated_at = ?
         WHERE occurrence_id = ? AND status = 'pending' AND claimed_at = 0`,
        input.at,
        input.at,
        input.occurrenceId,
      );
      return this.getRecoveryDelivery(input.occurrenceId)?.claimedAt === input.at
        ? 'claimed'
        : 'superseded';
    });
  }

  deferRecoveryDelivery(
    input: DeferRoutineRecoveryDeliveryInput,
  ): RoutineRecoveryDelivery {
    if (!isOpaqueRoutineId(input.occurrenceId) ||
        !Number.isSafeInteger(input.at) || input.at <= 0) {
      throw routineError('routine_recovery_delivery_invalid', 'Routine recovery delivery is invalid.');
    }
    this.db.run(
      `UPDATE routine_recovery_deliveries SET updated_at = ?
       WHERE occurrence_id = ? AND status = 'pending' AND claimed_at = 0`,
      input.at,
      input.occurrenceId,
    );
    return required(
      this.getRecoveryDelivery(input.occurrenceId),
      'Routine recovery delivery was not found.',
    );
  }

  recordRecoveryDelivery(input: RecordRoutineRecoveryDeliveryInput): RoutineRecoveryDelivery {
    if (
      !isOpaqueRoutineId(input.occurrenceId) ||
      !Number.isSafeInteger(input.at) ||
      !['accepted', 'definitive_failure', 'unknown'].includes(input.outcome) ||
      (input.messageTs !== undefined && !/^\d{1,20}\.\d{1,12}$/.test(input.messageTs)) ||
      (input.outcome === 'accepted' && !input.messageTs) ||
      (input.outcome !== 'accepted' && input.messageTs !== undefined)
    ) {
      throw routineError('routine_recovery_delivery_invalid', 'Routine recovery delivery is invalid.');
    }
    return this.db.transaction(() => {
      const current = required(
        this.getRecoveryDelivery(input.occurrenceId),
        'Routine recovery delivery was not found.',
      );
      if (current.claimedAt === null) {
        throw routineError(
          'routine_recovery_delivery_superseded',
          'Routine recovery delivery was not claimed.',
        );
      }
      if (current.status !== 'pending') {
        if (current.status === input.outcome && current.messageTs === (input.messageTs ?? null)) {
          return current;
        }
        throw routineError(
          'routine_recovery_delivery_superseded',
          'Routine recovery delivery was superseded.',
        );
      }
      this.db.run(
        `UPDATE routine_recovery_deliveries
         SET status = ?, message_ts = ?, updated_at = ?
         WHERE occurrence_id = ? AND status = 'pending'`,
        input.outcome,
        input.outcome === 'accepted' ? input.messageTs! : null,
        input.at,
        input.occurrenceId,
      );
      return required(
        this.getRecoveryDelivery(input.occurrenceId),
        'Routine recovery delivery was not readable.',
      );
    });
  }

  listAdmissions(occurrenceId: string, engines = true): RoutineAdmissionAttempt[] {
    return this.db
      .all(
        `SELECT a.*, r.engine_run_json IS NOT NULL AS marked FROM routine_run_admissions a
         JOIN routine_runs r ON r.id = a.occurrence_id WHERE occurrence_id = ?
           ${engines ? '' : 'AND r.engine_run_json IS NULL'} ORDER BY attempt`,
        occurrenceId,
      )
      .map((row) => ({ ...rowToAdmission(row as unknown as AdmissionRow), ...(row.marked ? { engine: 1 as const } : {}) }));
  }

  private getRevision(routineId: string, version: number): RoutineRevision | undefined {
    const row = this.db.get(
      `SELECT * FROM routine_revisions WHERE routine_id = ? AND version = ?`,
      routineId,
      version,
    );
    return row ? rowToRevision(row as unknown as RevisionRow) : undefined;
  }

  private getAdmission(
    occurrenceId: string,
    attempt: number,
  ): RoutineAdmissionAttempt | undefined {
    const row = this.db.get(
      `SELECT * FROM routine_run_admissions WHERE occurrence_id = ? AND attempt = ?`,
      occurrenceId,
      attempt,
    );
    return row ? rowToAdmission(row as unknown as AdmissionRow) : undefined;
  }

  listAuditEvents(filter: AuditEventFilter = {}): AuditEvent[] {
    return this.audit.list({ ...filter, domain: 'scheduled_work' });
  }

  private initializeSchema(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routines (
        id TEXT PRIMARY KEY, work_id TEXT, binding_id TEXT,
        source_visibility TEXT NOT NULL DEFAULT 'unknown',
        workspace_id TEXT NOT NULL, channel_id TEXT NOT NULL,
        destination_kind TEXT NOT NULL DEFAULT 'channel',
        direct_thread_ts TEXT, direct_owner_membership_id TEXT,
        channel_thread_ts TEXT,
        creator_user_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
        task_text TEXT NOT NULL, trigger_kind TEXT NOT NULL, schedule_input TEXT NOT NULL,
        schedule_json TEXT NOT NULL, timezone TEXT NOT NULL, output_policy TEXT NOT NULL,
        authority_mode TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL,
        next_run_at INTEGER, last_scheduled_at INTEGER, last_finished_at INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0, last_change_key_hash TEXT,
        projected_daily_starts INTEGER NOT NULL, reservation_windows_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, created_by TEXT, updated_at INTEGER NOT NULL,
        updated_by TEXT, paused_at INTEGER, paused_by TEXT, paused_reason TEXT,
        disabled_at INTEGER, disabled_by TEXT, disabled_reason TEXT,
        deleted_at INTEGER, deleted_by TEXT
      )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routines_due_idx
       ON routines (state, next_run_at, id)`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routines_scope_idx
       ON routines (workspace_id, channel_id, state, created_at)`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routines_work_idx
       ON routines (work_id)`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_revisions (
        routine_id TEXT NOT NULL, version INTEGER NOT NULL, definition_json TEXT,
        definition_hash TEXT NOT NULL, actor_id TEXT, actor_class TEXT NOT NULL,
        confirmation_id TEXT, created_at INTEGER NOT NULL,
        PRIMARY KEY (routine_id, version)
      )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_request_provenance (
        routine_id TEXT NOT NULL, version INTEGER NOT NULL, source_kind TEXT NOT NULL,
        request_text TEXT, request_hash TEXT NOT NULL, event_id TEXT NOT NULL,
        message_ts TEXT NOT NULL, thread_ts TEXT NOT NULL, authority_source TEXT NOT NULL,
        source_routine_id TEXT, source_routine_version INTEGER, definition_hash TEXT NOT NULL,
        PRIMARY KEY (routine_id, version)
      )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_confirmations (
        id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, actor_id TEXT NOT NULL,
        actor_class TEXT NOT NULL, workspace_id TEXT NOT NULL, channel_id TEXT NOT NULL,
        draft_json TEXT NOT NULL, base_version INTEGER, preview_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER
      )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_confirmations_expiry_idx
       ON routine_confirmations (expires_at, consumed_at)`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_confirmations_consumed_idx
       ON routine_confirmations (consumed_at) WHERE consumed_at IS NOT NULL`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_schedule_actions (
        action_id TEXT PRIMARY KEY,
        action_digest TEXT NOT NULL,
        request_operation_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        actor_membership_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        conversation_kind TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        message_ts TEXT NOT NULL,
        status TEXT NOT NULL,
        lease_owner TEXT,
        lease_until INTEGER,
        attempts INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        result_json TEXT,
        pending_receipt_queued_at INTEGER,
        terminal_receipt_queued_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    this.ensureScheduleActionColumns();
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_schedule_actions_due_idx
       ON routine_schedule_actions (status, next_attempt_at, lease_until, created_at)`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_schedule_actions_pending_receipt_idx
       ON routine_schedule_actions (updated_at, action_id)
       WHERE status = 'pending' AND attempts > 0 AND pending_receipt_queued_at IS NULL`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_schedule_actions_terminal_receipt_idx
       ON routine_schedule_actions (updated_at, action_id)
       WHERE status IN ('applied', 'failed') AND terminal_receipt_queued_at IS NULL`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_schedule_actions_retention_idx
       ON routine_schedule_actions (updated_at, action_id)
       WHERE status IN ('applied', 'failed') AND terminal_receipt_queued_at IS NOT NULL`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_schedule_reservations (
        routine_id TEXT NOT NULL, window_start INTEGER NOT NULL, reserved_count INTEGER NOT NULL,
        PRIMARY KEY (routine_id, window_start)
      )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_schedule_reservations_window_idx
       ON routine_schedule_reservations (window_start, routine_id)`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_runs (
        id TEXT PRIMARY KEY, canonical_run_id TEXT, idempotency_key TEXT NOT NULL UNIQUE, routine_id TEXT NOT NULL,
        routine_version INTEGER NOT NULL, scheduled_for INTEGER NOT NULL,
        trigger_source TEXT NOT NULL, requested_by TEXT, status TEXT NOT NULL,
        failure_class TEXT, public_error TEXT, admission_owner TEXT,
        admission_lease_until INTEGER, flue_run_id TEXT UNIQUE,
        flue_agent_envelope_json TEXT, flue_agent_settlement_json TEXT,
        queued_at INTEGER NOT NULL,
        admitted_at INTEGER, started_at INTEGER, finished_at INTEGER,
        resolved_access_hash TEXT, resolved_agent_id TEXT,
        resolved_authority_receipt_id TEXT, resolved_runs_as_membership_id TEXT, model TEXT,
        provider_auth_route TEXT,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
        cache_write_tokens INTEGER, cost_estimate REAL, cost_unit TEXT,
        usage_ledger_operation_id TEXT,
        usage_provenance TEXT NOT NULL DEFAULT 'legacy_routine', usage_completeness TEXT,
        deadline_at INTEGER NOT NULL, sandbox_session_id TEXT, tool_call_count INTEGER NOT NULL,
        delivery_status TEXT NOT NULL, delivery_lease_until INTEGER,
        delivery_channel_id TEXT, delivery_message_ts TEXT, change_key_hash TEXT,
        baseline_change_key_hash TEXT, suppressed_as_no_op INTEGER NOT NULL,
        skip_reason TEXT, missed_slot_count INTEGER NOT NULL, first_missed_at INTEGER,
        last_missed_at INTEGER, trace_id TEXT, revision_json TEXT, revision_hash TEXT NOT NULL
      )`,
    );
    for (const [name, definition] of [
      ['usage_ledger_operation_id', 'TEXT'],
      ['usage_provenance', "TEXT NOT NULL DEFAULT 'legacy_routine'"],
      ['usage_completeness', 'TEXT'],
      ['engine_run_json', 'TEXT'],
      ['flue_agent_envelope_json', 'TEXT'],
      ['flue_agent_settlement_json', 'TEXT'],
      ['resolved_authority_receipt_id', 'TEXT'],
      ['resolved_runs_as_membership_id', 'TEXT'],
      ['provider_auth_route', 'TEXT'],
      ['observation_owner', 'TEXT'], ['observation_lease_until', 'INTEGER'], ['side_effects_json', 'TEXT'],
      ['notice_delivery_status', "TEXT NOT NULL DEFAULT 'none'"], ['notice_delivery_lease_until', 'INTEGER'],
      ['notice_delivery_channel_id', 'TEXT'], ['notice_delivery_message_ts', 'TEXT'], ['notice_kind', 'TEXT'],
      ['delivery_attempts', 'INTEGER NOT NULL DEFAULT 0'], ['delivery_thread_ts', 'TEXT'],
      ['delivery_posts_json', 'TEXT'],
    ] as const) {
      addColumnIfMissing(this.db, 'routine_runs', name, definition);
    }
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_recovery_events (
        id TEXT PRIMARY KEY, occurrence_id TEXT NOT NULL, routine_id TEXT NOT NULL,
        stage TEXT NOT NULL, reason TEXT NOT NULL, outcome TEXT NOT NULL, created_at INTEGER NOT NULL
      )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_recovery_events_routine_idx
       ON routine_recovery_events (routine_id, created_at)`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_recovery_events_occurrence_idx
       ON routine_recovery_events (occurrence_id, created_at)`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_recovery_events_created_idx
       ON routine_recovery_events (created_at)`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_operator_incidents (
        incident_key TEXT PRIMARY KEY, kind TEXT NOT NULL, routine_id TEXT NOT NULL, occurrence_id TEXT,
        failed_stage TEXT, result_status TEXT, delivery_status TEXT,
        confirmed_writes INTEGER NOT NULL DEFAULT 0, uncertain_writes INTEGER NOT NULL DEFAULT 0,
        effect_categories_json TEXT NOT NULL DEFAULT '[]', schedule_state TEXT, next_recovery_step TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
        first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
        reported_at INTEGER, reported_revision INTEGER
      )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_operator_incidents_seen_idx
       ON routine_operator_incidents (last_seen_at, incident_key)`,
    );
    // The host reads unreported incidents every minute; reported history stays out of that read.
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_operator_incidents_unreported_idx
       ON routine_operator_incidents (last_seen_at, incident_key)
       WHERE reported_revision IS NULL OR reported_revision < revision`,
    );
    addColumnIfMissing(this.db, 'routine_revisions', 'save_surface', 'TEXT');
    for (const [name, definition] of [
      ['authority_binding_version', 'INTEGER'],
      ['source_visibility', "TEXT NOT NULL DEFAULT 'unknown'"],
      ['destination_kind', "TEXT NOT NULL DEFAULT 'channel'"],
      ['direct_thread_ts', 'TEXT'],
      ['channel_thread_ts', 'TEXT'],
      ['direct_owner_membership_id', 'TEXT'],
    ] as const) {
      addColumnIfMissing(this.db, 'routines', name, definition);
    }
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_pending_authority (
        routine_id TEXT PRIMARY KEY,
        routine_version INTEGER NOT NULL,
        destination_binding_digest TEXT NOT NULL,
        next_run_at INTEGER NOT NULL,
        projected_daily_starts INTEGER NOT NULL,
        reservation_windows_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_recovery_deliveries (
        occurrence_id TEXT PRIMARY KEY,
        claimed_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        message_ts TEXT,
        failure_class TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_recovery_deliveries_pending_idx
       ON routine_recovery_deliveries (updated_at, occurrence_id)
       WHERE status = 'pending' AND claimed_at = 0`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_recovery_deliveries_stale_claim_idx
       ON routine_recovery_deliveries (claimed_at, occurrence_id)
       WHERE status = 'pending' AND claimed_at > 0`,
    );
    // The pointers into the Work ledger (routines.work_id/binding_id,
    // routine_runs.canonical_run_id) are installed by whichever store gets here
    // first — see installLedgerLinks. The tables above must already exist.
    installLedgerLinks(this.db);
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS routine_runs_schedule_slot_unique
       ON routine_runs (routine_id, scheduled_for) WHERE trigger_source = 'schedule'`,
    );
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS routine_runs_once_slot_unique
       ON routine_runs (routine_id, scheduled_for) WHERE trigger_source = 'once'`,
    );
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS routine_runs_one_active
       ON routine_runs (routine_id) WHERE status IN ('queued', 'admitting', 'running')`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_runs_history_idx
       ON routine_runs (routine_id, scheduled_for DESC, id DESC)`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_runs_start_capacity_idx
       ON routine_runs (queued_at) WHERE skip_reason IS NULL`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_runs_delivery_lease_idx
       ON routine_runs (delivery_lease_until, id)
       WHERE delivery_status = 'leased' AND delivery_lease_until IS NOT NULL`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_runs_notice_lease_idx
       ON routine_runs (notice_delivery_lease_until, id)
       WHERE notice_delivery_status = 'leased' AND notice_delivery_lease_until IS NOT NULL`,
    );
    // Status seeks bound recovery to active runs; finished_at bounds retention
    // without revisiting the rest of the terminal history on every heartbeat.
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS routine_runs_status_finished_idx
       ON routine_runs (status, finished_at, id)`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_run_admissions (
        occurrence_id TEXT NOT NULL, attempt INTEGER NOT NULL, attempt_id TEXT NOT NULL UNIQUE,
        flue_run_id TEXT UNIQUE, flue_agent_receipt_json TEXT,
        invoke_started_at INTEGER NOT NULL, receipt_at INTEGER, visible_at INTEGER,
        status TEXT NOT NULL, safe_error TEXT,
        PRIMARY KEY (occurrence_id, attempt)
      )`,
    );
    const admissionColumns = this.db.all('PRAGMA table_info(routine_run_admissions)');
    if (!admissionColumns.some((column) => column.name === 'attempt_id')) {
      this.db.exec('ALTER TABLE routine_run_admissions ADD COLUMN attempt_id TEXT');
      const rows = this.db.all('SELECT occurrence_id, attempt FROM routine_run_admissions');
      for (const row of rows) {
        this.db.run(
          'UPDATE routine_run_admissions SET attempt_id = ? WHERE occurrence_id = ? AND attempt = ?',
          routineAttemptId(String(row.occurrence_id), Number(row.attempt)),
          String(row.occurrence_id),
          Number(row.attempt),
        );
      }
    }
    if (!admissionColumns.some((column) => column.name === 'flue_agent_receipt_json')) {
      this.db.exec('ALTER TABLE routine_run_admissions ADD COLUMN flue_agent_receipt_json TEXT');
    }
    this.db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS routine_run_admissions_attempt_id_unique ON routine_run_admissions (attempt_id)',
    );
    // Where a trigger's events come from, and the inbox they wait in (event-store.ts).
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_event_sources (
        routine_id TEXT PRIMARY KEY, scheme TEXT NOT NULL, filter_json TEXT NOT NULL, correlation_path TEXT
      )`,
    );
    addColumnIfMissing(this.db, 'routine_event_sources', 'heard_revision', 'TEXT');
    // `body` goes long before its row, which keeps a repeated delivery out.
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS routine_events (
        id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, dedupe_key TEXT NOT NULL,
        event_type TEXT NOT NULL, received_at INTEGER NOT NULL, status TEXT NOT NULL,
        occurrence_id TEXT, body TEXT, correlation_hash TEXT
      )`,
    );
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS routine_events_dedupe ON routine_events (routine_id, dedupe_key)');
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS routine_events_pending ON routine_events (routine_id, received_at) WHERE status = 'pending'",
    );
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS routine_events_occurrence ON routine_events (occurrence_id) WHERE occurrence_id IS NOT NULL',
    );
  }

  private ensureScheduleActionColumns(): void {
    const columns = new Set((this.db.all(
      'PRAGMA table_info(routine_schedule_actions)',
    ) as Array<{ name: string }>).map(({ name }) => name));
    if (!columns.has('request_operation_id')) {
      this.db.exec(
        "ALTER TABLE routine_schedule_actions ADD COLUMN request_operation_id TEXT NOT NULL DEFAULT 'management_legacy_schedule_action'",
      );
    }
    const legacyActions = this.db.all(
      "SELECT action_id FROM routine_schedule_actions WHERE request_operation_id = 'management_legacy_schedule_action'",
    ) as Array<{ action_id: string }>;
    for (const { action_id: actionId } of legacyActions) {
      if (!/^rsaction_[A-Za-z0-9_-]{1,180}$/.test(actionId)) continue;
      this.db.run(
        'UPDATE routine_schedule_actions SET request_operation_id = ? WHERE action_id = ?',
        `management_${actionId}`,
        actionId,
      );
    }
    if (!columns.has('pending_receipt_queued_at')) {
      this.db.exec(
        'ALTER TABLE routine_schedule_actions ADD COLUMN pending_receipt_queued_at INTEGER',
      );
      this.db.run(
        `UPDATE routine_schedule_actions SET pending_receipt_queued_at = updated_at
         WHERE attempts > 0`,
      );
    }
    if (!columns.has('terminal_receipt_queued_at')) {
      this.db.exec(
        'ALTER TABLE routine_schedule_actions ADD COLUMN terminal_receipt_queued_at INTEGER',
      );
      this.db.run(
        `UPDATE routine_schedule_actions SET terminal_receipt_queued_at = updated_at
         WHERE status IN ('applied', 'failed')`,
      );
    }
    for (const { action_id: actionId } of legacyActions) {
      this.db.run(
        `UPDATE routine_schedule_actions
         SET pending_receipt_queued_at = CASE
               WHEN attempts > 0 THEN COALESCE(pending_receipt_queued_at, updated_at)
               ELSE pending_receipt_queued_at
             END,
             terminal_receipt_queued_at = CASE
               WHEN status IN ('applied', 'failed')
                 THEN COALESCE(terminal_receipt_queued_at, updated_at)
               ELSE terminal_receipt_queued_at
             END
         WHERE action_id = ?`,
        actionId,
      );
    }
  }

  insertRoutine(input: {
    id: string;
    workspaceId: string;
    channelId: string;
    destination: RoutineDestination;
    creatorUserId: string;
    definition: RoutineDefinitionContent;
    nextRunAt: number | null;
    projectedDailyStarts: number;
    reservations: RoutineScheduleReservation[];
    actorId: string;
    at: number;
    sourceVisibility: SourceVisibility;
    /** A recipe's Channel routine, which waits for its start's last step (recipe-store.ts). */
    waiting?: boolean;
  }): void {
    const d = input.definition;
    const direct = input.destination.kind === 'direct_thread' || input.waiting === true;
    this.db.run(
      `INSERT INTO routines (
        id, source_visibility, workspace_id, channel_id, destination_kind,
        direct_thread_ts, direct_owner_membership_id, channel_thread_ts,
        creator_user_id, name, description, task_text,
        trigger_kind, schedule_input, schedule_json, timezone, output_policy,
        authority_mode, state, version, authority_binding_version, next_run_at, last_scheduled_at,
        last_finished_at, consecutive_failures, last_change_key_hash,
        projected_daily_starts, reservation_windows_json, created_at, created_by,
        updated_at, updated_by, paused_at, paused_by, paused_reason, disabled_at,
        disabled_by, disabled_reason, deleted_at, deleted_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, NULL,
                NULL, 0, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL,
                NULL, NULL, NULL)`,
      input.id,
      input.sourceVisibility,
      input.workspaceId,
      input.channelId,
      input.destination.kind,
      input.destination.kind === 'direct_thread' ? input.destination.threadTs : null,
      input.destination.kind === 'direct_thread' ? input.destination.ownerMembershipId : null,
      input.destination.kind === 'channel' ? input.destination.threadTs ?? null : null,
      input.creatorUserId,
      d.name,
      d.description,
      d.taskText,
      d.triggerKind,
      d.scheduleInput,
      d.scheduleJson,
      d.timezone,
      d.outputPolicy,
      d.authorityMode,
      direct ? 'pending_authority' : 'active',
      direct ? null : input.nextRunAt,
      direct ? 0 : input.projectedDailyStarts,
      JSON.stringify(direct ? [] : input.reservations),
      input.at,
      input.actorId,
      input.at,
      input.actorId,
    );
  }

  insertPendingAuthority(
    routineId: string,
    routineVersion: number,
    destinationBindingDigest: string,
    nextRunAt: number,
    projectedDailyStarts: number,
    reservations: RoutineScheduleReservation[],
    createdAt: number,
  ): void {
    this.db.run(
      `INSERT INTO routine_pending_authority (
        routine_id, routine_version, destination_binding_digest, next_run_at,
        projected_daily_starts, reservation_windows_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      routineId,
      routineVersion,
      destinationBindingDigest,
      nextRunAt,
      projectedDailyStarts,
      JSON.stringify(reservations),
      createdAt,
    );
  }

  ensureRoutineWorkBinding(
    routineId: string,
    workspaceId: string,
    channelId: string,
    sourceVisibility: SourceVisibility,
    createdAt: number,
  ): void {
    const workId = opaqueId('work', `routine:${routineId}`) as WorkId;
    const bindingId = opaqueId('binding', `routine:${routineId}`) as BindingId;
    this.work.ensureWorkBindingInTransaction({
      work: {
        id: workId,
        kind: 'routine',
        maximumSensitivity: sourceVisibility === 'public' ? 'public' : 'private',
        createdAt,
      },
      binding: {
        id: bindingId,
        workId,
        adapterKind: 'routine',
        externalAccountId: opaqueId('account', `slack:${workspaceId}`),
        externalConversationId: opaqueId(
          'conversation',
          `routine:${workspaceId}:${channelId}:${routineId}`,
        ),
        generation: 1,
        sourceVisibility,
        configMode: 'resolve_each_run',
        orderingKey: opaqueId('ordering', `routine:${routineId}`),
        createdAt,
      },
    });
    this.db.run(
      `UPDATE routines SET work_id = ?, binding_id = ?, source_visibility = ?
       WHERE id = ? AND work_id IS NULL AND binding_id IS NULL`,
      workId,
      bindingId,
      sourceVisibility,
      routineId,
    );
  }

  private tryAdmitCanonicalOccurrence(run: RoutineRun, routine: RoutineDefinition): void {
    if (!routine.workId || !routine.bindingId) return;
    const reference = this.config.getAgentScheduleReference(routine.id);
    if (!reference || reference.workspaceId !== routine.workspaceId ||
        reference.channelId !== routine.channelId || reference.state !== 'active') return;
    let assignment: ResolvedAssignment;
    try {
      const agent = this.config.getAgent(reference.agentId);
      if (!agent.enabled || (routine.destination.kind === 'direct_thread' && agent.kind !== 'user')) return;
      const channel = routine.destination.kind === 'channel'
        ? this.config.getChannel(routine.workspaceId, routine.channelId)
        : undefined;
      if (routine.destination.kind === 'channel') {
        const grant = this.config.listAgentChannelGrants(routine.workspaceId, routine.channelId)
          .find((candidate) => candidate.agentId === reference.agentId && candidate.status === 'active');
        if (!grant || channel?.lifecycle === 'archived') return;
      }
      assignment = {
        workspaceId: routine.workspaceId,
        channelId: routine.channelId,
        agentId: agent.id,
        ...(channel?.label ? { channelLabel: channel.label } : {}),
        agent,
      };
    } catch {
      return;
    }
    const visibility = this.routineSourceVisibility(routine.id);
    let safeConfig;
    try {
      safeConfig = safeConfigForAssignment(
        assignment,
        visibility === 'public' ? 'public' : 'private',
      );
    } catch {
      return;
    }
    const canonicalRunId = opaqueId('run', `routine:${run.id}`);
    const admission = prepareSubmitRun({
      work: {
        id: routine.workId,
        kind: 'routine',
        createdAt: routine.createdAt,
      },
      binding: {
        id: routine.bindingId,
        adapterKind: 'routine',
        externalAccountId: opaqueId('account', `slack:${routine.workspaceId}`),
        externalConversationId: opaqueId(
          'conversation',
          `routine:${routine.workspaceId}:${routine.channelId}:${routine.id}`,
        ),
        generation: 1,
        sourceVisibility: visibility,
        configMode: 'resolve_each_run',
        orderingKey: opaqueId('ordering', `routine:${routine.id}`),
        createdAt: routine.createdAt,
      },
      trigger: {
        runId: canonicalRunId,
        runKind: 'routine',
        kind: `routine_${run.triggerSource}`,
        ref: opaqueId('trigger', `routine:${run.id}`),
        dedupeKey: opaqueId('dedupe', `routine:${run.idempotencyKey}`),
        body: null,
        createdAt: run.queuedAt,
      },
      actor: {
        ref: run.requestedBy
          ? opaqueId('actor', `slack:${routine.workspaceId}:${run.requestedBy}`)
          : opaqueId('actor', `routine:${routine.id}:system`),
        trustTier: run.requestedBy ? 'member' : 'system',
      },
      sourceContextWatermark: opaqueId(
        'watermark',
        `routine:${routine.id}:${run.routineVersion}:${run.scheduledFor}`,
      ),
      safeConfig,
      execution: {
        authority: 'legacy',
        coordinatorKind: 'flue_workflow',
        authorityEpoch: 1,
      },
      audit: {
        eventId: opaqueId('audit', `admit:routine:${run.id}`),
        idempotencyKey: opaqueId('auditkey', `admit:routine:${run.id}`),
      },
    });
    const admitted = this.work.admitShadowRunInTransaction(admission);
    this.db.run(
      `UPDATE routine_runs SET canonical_run_id = ?
       WHERE id = ? AND canonical_run_id IS NULL`,
      admitted.run.id,
      run.id,
    );
  }

  private routineSourceVisibility(routineId: string): SourceVisibility {
    const value = this.db.get('SELECT source_visibility FROM routines WHERE id = ?', routineId)
      ?.source_visibility;
    return value === 'public' || value === 'private' ? value : 'unknown';
  }

  dropAgentEvents(agentId: string): void {
    for (const { scheduleId } of this.config.listAgentScheduleReferences(agentId)) {
      if (isEventTriggerId(scheduleId)) dropWaitingEvents(this.db, scheduleId);
    }
  }

  /**
   * Deletes the live routines of an Agent that is itself being deleted. It runs
   * inside the caller's transaction, and the caller then removes the Agent's
   * schedule references, so no live routine is left without one.
   */
  deleteAgentRoutines(agentId: string): void {
    const at = this.now();
    for (const { scheduleId } of this.config.listAgentScheduleReferences(agentId)) {
      const current = this.getRoutineOrTrigger(scheduleId);
      if (!current || current.deletedAt !== null) continue;
      this.db.run(
        `DELETE FROM routine_confirmations WHERE json_extract(draft_json, '$.routineId') = ?`,
        current.id,
      );
      this.tombstoneRoutine(current, {
        actorId: null,
        actorClass: 'system',
        confirmationId: null,
        idempotencyKey: `routine:agent-deleted:${agentId}:${current.id}`,
        at,
      });
    }
  }

  /**
   * Removes a routine a recipe's start staged and never activated, in the
   * caller's transaction: only while its pending row holds that start's digest
   * and no other Agent holds a reference to it. The pending row decides, not
   * the state, so a disable changes nothing. It held no task and never ran,
   * so its rows go and no tombstone is left.
   */
  deleteStagedRecipeRoutine(routineId: string, digest: string, agentId: string): boolean {
    const current = this.getRoutineOrTrigger(routineId);
    const reference = this.config.getAgentScheduleReference(routineId);
    if (!current || current.deletedAt !== null || current.destination.kind !== 'channel' ||
        (reference && reference.agentId !== agentId) || this.db.get(
          'SELECT destination_binding_digest AS digest FROM routine_pending_authority WHERE routine_id = ?', routineId,
        )?.digest !== digest) return false;
    if (this.db.get('SELECT 1 AS ran FROM routine_runs WHERE routine_id = ? LIMIT 1', routineId)) {
      // Only a store on older code could have run it: its runs keep their routine, as a deleted one.
      this.tombstoneRoutine(current, {
        actorId: null, actorClass: 'system', confirmationId: null,
        idempotencyKey: `routine:recipe-released:${routineId}`, at: this.now(),
      });
    } else {
      for (const table of ['revisions', 'request_provenance', 'schedule_reservations']) {
        this.db.run(`DELETE FROM routine_${table} WHERE routine_id = ?`, routineId);
      }
      this.db.run('DELETE FROM routines WHERE id = ?', routineId);
    }
    this.db.run('DELETE FROM routine_pending_authority WHERE routine_id = ?', routineId);
    this.db.run('DELETE FROM config_agent_schedule_references WHERE schedule_id = ? AND agent_id = ?', routineId, agentId);
    return true;
  }

  /** For an archive, a restore or a delete: removes what the Agent's unresolved start staged, by the IDs derived here. */
  deleteAgentWaitingRoutines(agentId: string): string[] {
    const row = this.db.get('SELECT credential_incarnation, pending_setup_json FROM config_agents WHERE id = ?', agentId);
    let start: { id?: unknown; channelId?: unknown; schedules?: unknown } | undefined;
    try {
      start = JSON.parse(String(row?.pending_setup_json ?? 'null'))?.activation;
    } catch {
      return [];
    }
    if (typeof start?.id !== 'string' || typeof start.channelId !== 'string' || !Array.isArray(start.schedules)) return [];
    const deleted: string[] = [];
    for (const entry of start.schedules as Array<{ key?: unknown } | null>) {
      const routineId = recipeRoutineId(agentId, String(row!.credential_incarnation), start.id, String(entry?.key));
      const workspaceId = this.getRoutineOrTrigger(routineId)?.workspaceId;
      if (workspaceId !== undefined && this.deleteStagedRecipeRoutine(routineId, recipeRoutineActivationDigest(
        routineId, agentId, start.id, String(entry?.key), workspaceId, start.channelId,
      ), agentId)) deleted.push(routineId);
    }
    return deleted;
  }

  // The recipe side loads on first use (recipe-store.ts), as day posts do.
  async saveRecipeRoutineInactive(input: SaveRecipeRoutineInactiveInput): Promise<RecipeRoutineSave> {
    return (await import('./recipe-store.ts')).saveRecipeRoutineInactive(this, input);
  }

  async activateRecipeRoutine(input: RecipeRoutineStep): Promise<RecipeRoutineActivation> {
    return (await import('./recipe-store.ts')).activateRecipeRoutine(this, input);
  }

  // Event sources and the inbox, loaded on first use as the recipe methods are.
  async saveEventTrigger(input: SaveRoutineInput, source: RoutineEventSourceInput): Promise<RoutineDefinition> {
    return (await import('./event-store.ts')).saveEventTrigger(this, input, source);
  }

  async getEventSource(routineId: string): Promise<KeptEventSource | undefined> {
    return (await import('./event-store.ts')).getEventSource(this, routineId);
  }

  async saveEventSecret(input: SaveEventSecretInput): Promise<boolean> {
    return (await import('./event-store.ts')).saveEventSecret(this, input);
  }

  async keepEventOffer(routineId: string, offer: EncryptedCredentialWrite): Promise<boolean> {
    return (await import('./event-store.ts')).keepEventOffer(this, routineId, offer);
  }

  async noteEventSourceHeard(routineId: string, secretRevision: string): Promise<void> {
    (await import('./event-store.ts')).noteEventSourceHeard(this, routineId, secretRevision);
  }

  async enqueueEvent(input: EnqueueRoutineEventInput): Promise<EnqueueEventOutcome> {
    return (await import('./event-store.ts')).enqueueEvent(this, input);
  }

  async claimDueEvents(now: number): Promise<EventClaim> {
    return (await import('./event-store.ts')).claimDueEvents(this, now);
  }

  async occurrenceEvents(occurrenceId: string): Promise<RoutineEventContent[]> {
    return (await import('./event-store.ts')).occurrenceEvents(this, occurrenceId);
  }

  async releaseRecipeRoutines(input: ReleaseRecipeRoutinesInput): Promise<RecipeRoutineRelease> {
    return (await import('./recipe-store.ts')).releaseRecipeRoutines(this, input);
  }

  /** Scrubs the saved body and future schedule; body-free revisions, runs and audit stay. */
  private tombstoneRoutine(
    current: RoutineDefinition,
    by: {
      actorId: string | null;
      actorClass: RoutineRevision['actorClass'];
      confirmationId: string | null;
      idempotencyKey: string;
      at: number;
    },
  ): RoutineDefinition {
    const nextVersion = current.version + 1;
    const beforeHash = definitionHash(current);
    if (current.triggerKind === 'event') {
      // Opening the settings store makes its tables where this database has none yet.
      new SettingsStoreLogic(this.db);
      this.db.run('DELETE FROM app_encrypted_credential_revisions WHERE credential_key IN (?, ?)',
        ...[eventSourceSecretKey, eventSourceOfferKey].map((keyOf) => connectionSecretCredentialKey(keyOf(current.id))));
      this.db.run('DELETE FROM routine_event_sources WHERE routine_id = ?', current.id);
      dropWaitingEvents(this.db, current.id);
    }
    this.db.run(
      `UPDATE routines SET name = '', description = '', task_text = '', schedule_input = '',
         schedule_json = '{}', timezone = '', reservation_windows_json = '[]',
         next_run_at = NULL, projected_daily_starts = 0, version = ?, updated_at = ?,
         updated_by = ?, deleted_at = ?, deleted_by = ? WHERE id = ?`,
      nextVersion,
      by.at,
      by.actorId,
      by.at,
      by.actorId,
      current.id,
    );
    this.db.run('DELETE FROM routine_schedule_reservations WHERE routine_id = ?', current.id);
    this.db.run('UPDATE routine_revisions SET definition_json = NULL WHERE routine_id = ?', current.id);
    this.db.run('UPDATE routine_request_provenance SET request_text = NULL WHERE routine_id = ?', current.id);
    this.db.run('UPDATE routine_runs SET revision_json = NULL WHERE routine_id = ?', current.id);
    this.insertRevision(
      current.id,
      nextVersion,
      null,
      by.actorId,
      by.actorClass,
      by.confirmationId,
      by.at,
      undefined,
      beforeHash,
    );
    const routine = required(this.getRoutineOrTrigger(current.id), 'Routine tombstone was not readable.');
    this.appendRoutineAudit(
      by.idempotencyKey,
      'routine.deleted',
      routine,
      by.actorId,
      by.actorClass,
      beforeHash,
      null,
      by.at,
    );
    return routine;
  }

  private requiredMutableRoutine(routineId: string, expectedVersion: number): RoutineDefinition {
    const routine = this.getRoutineOrTrigger(routineId);
    if (!routine || routine.deletedAt !== null) {
      throw routineError('routine_not_found', 'Routine was not found.');
    }
    if (routine.version !== expectedVersion) {
      throw routineError('routine_version_conflict', 'Routine changed. Refresh and try again.', {
        routineId,
        currentVersion: String(routine.version),
      });
    }
    return routine;
  }

  private dueSlots(
    routine: RoutineDefinition,
    now: number,
  ): { first: number; latest: number; next: number | null; count: number } | null {
    if (routine.nextRunAt === null || routine.nextRunAt > now) return null;
    try {
      const first = routine.nextRunAt;
      if (routine.triggerKind === 'once') {
        return { first, latest: first, next: null, count: 1 };
      }
      let latest = first;
      let count = 1;
      let next = nextRoutineOccurrence(routine.scheduleJson, routine.timezone, latest);
      while (next <= now) {
        latest = next;
        count += 1;
        next = nextRoutineOccurrence(routine.scheduleJson, routine.timezone, latest);
      }
      return { first, latest, next, count };
    } catch {
      const at = now;
      this.db.run(
        `UPDATE routines SET state = 'paused', paused_at = ?, paused_by = NULL,
           paused_reason = 'schedule_invalid', updated_at = ? WHERE id = ? AND version = ?`,
        at,
        at,
        routine.id,
        routine.version,
      );
      this.db.run('DELETE FROM routine_schedule_reservations WHERE routine_id = ?', routine.id);
      const paused = required(this.getRoutineOrTrigger(routine.id), 'Invalid routine schedule was not paused.');
      this.appendRoutineAudit(
        `routine:schedule-invalid:${routine.id}:${routine.version}`,
        'routine.auto_paused',
        paused,
        null,
        'system',
        definitionHash(routine),
        definitionHash(paused),
        at,
        'schedule_invalid',
      );
      return null;
    }
  }

  assertCapacity(
    workspaceId: string,
    channelId: string,
    triggerKind: RoutineDefinition['triggerKind'],
    projectedDailyStarts: number,
    reservations: RoutineScheduleReservation[],
    excludingRoutineId?: string,
  ): void {
    validateReservationInput(projectedDailyStarts, reservations, triggerKind);
    const event = triggerKind === 'event';
    const exclusion = ` AND trigger_kind ${event ? '=' : '<>'} 'event'${excludingRoutineId ? ' AND id <> ?' : ''}`;
    const params: SqlParam[] = excludingRoutineId ? [excludingRoutineId] : [];
    const deployment = Number(
      this.db.get(
        `SELECT COUNT(*) AS count FROM routines
         WHERE state = 'active' AND deleted_at IS NULL${exclusion}`,
        ...params,
      )?.count ?? 0,
    );
    if (deployment >= (event ? ROUTINE_LIMITS.activeEventTriggers : ROUTINE_LIMITS.activeDeployment)) {
      throw routineError('routine_active_limit', 'This deployment has reached its active routine limit.');
    }
    const channelParams: SqlParam[] = [workspaceId, channelId, ...params];
    const channel = Number(
      this.db.get(
        `SELECT COUNT(*) AS count FROM routines
         WHERE workspace_id = ? AND channel_id = ? AND state = 'active'
           AND deleted_at IS NULL${exclusion}`,
        ...channelParams,
      )?.count ?? 0,
    );
    if (channel >= (event ? ROUTINE_LIMITS.activeEventTriggersPerChannel : ROUTINE_LIMITS.activeChannel)) {
      throw routineError('routine_channel_limit', 'This channel has reached its active routine limit.');
    }
    if (event) return;
    const projected = Number(
      this.db.get(
        `SELECT COALESCE(SUM(projected_daily_starts), 0) AS count FROM routines
         WHERE state = 'active' AND deleted_at IS NULL${exclusion}`,
        ...params,
      )?.count ?? 0,
    );
    if (projected + projectedDailyStarts > ROUTINE_LIMITS.scheduledStartsPerDay) {
      throw routineError('routine_scheduled_capacity', 'This schedule exceeds deployment capacity.');
    }
    this.assertRollingClusterCapacity(reservations, excludingRoutineId);
  }

  private assertRollingClusterCapacity(
    reservations: readonly RoutineScheduleReservation[],
    excludingRoutineId?: string,
  ): void {
    const width = 15 * 60 * 1_000;
    const first = Math.min(...reservations.map(({ windowStart }) => windowStart));
    const last = Math.max(...reservations.map(({ windowStart }) => windowStart));
    const rows = this.db.all(
      `SELECT window_start, SUM(reserved_count) AS count
       FROM routine_schedule_reservations
       WHERE window_start > ? AND window_start < ?${excludingRoutineId ? ' AND routine_id <> ?' : ''}
       GROUP BY window_start`,
      first - width,
      last + width,
      ...(excludingRoutineId ? [excludingRoutineId] : []),
    );
    const totals = new Map<number, number>();
    for (const row of rows) totals.set(Number(row.window_start), Number(row.count));
    for (const reservation of reservations) {
      totals.set(
        reservation.windowStart,
        (totals.get(reservation.windowStart) ?? 0) + reservation.count,
      );
    }
    const points = [...totals].sort(([left], [right]) => left - right);
    let left = 0;
    let count = 0;
    for (let right = 0; right < points.length; right += 1) {
      count += points[right]![1];
      while (points[right]![0] - points[left]![0] >= width) {
        count -= points[left]![1];
        left += 1;
      }
      if (count > ROUTINE_LIMITS.startsPerRollingFifteenMinutes) {
        throw routineError('routine_cluster_capacity', 'Too many routines run near that time.');
      }
    }
  }

  replaceReservations(
    routineId: string,
    reservations: RoutineScheduleReservation[],
  ): void {
    this.db.run('DELETE FROM routine_schedule_reservations WHERE routine_id = ?', routineId);
    if (reservations.length === 0) return;
    this.db.run(
      `INSERT INTO routine_schedule_reservations (routine_id, window_start, reserved_count)
       SELECT ?,
              CAST(json_extract(value, '$.windowStart') AS INTEGER),
              CAST(json_extract(value, '$.count') AS INTEGER)
       FROM json_each(?)`,
      routineId,
      JSON.stringify(reservations),
    );
  }

  private assertOccurrenceCapacity(input: CreateRoutineOccurrenceInput): void {
    const rollingDayStart = input.queuedAt - 24 * 60 * 60 * 1_000;
    const rollingClusterStart = input.queuedAt - 15 * 60 * 1_000;
    const event = input.triggerSource === 'event';
    // Events and schedules each count only their own runs.
    const own = `trigger_source ${event ? '=' : '<>'} 'event'`;
    const active = Number(
      this.db.get(
        `SELECT COUNT(*) AS count FROM routine_runs
         WHERE status IN ('queued', 'admitting', 'running') AND ${own}`,
      )?.count ?? 0,
    );
    if (active >= (event ? ROUTINE_LIMITS.concurrentEventRuns : ROUTINE_LIMITS.concurrentDeploymentRuns)) {
      throw routineError(
        'routine_concurrent_capacity',
        'This deployment has reached its active routine run limit.',
      );
    }
    const clusteredStarts = Number(
      this.db.get(
        `SELECT COUNT(*) AS count FROM routine_runs
         WHERE queued_at > ? AND queued_at <= ? AND skip_reason IS NULL AND ${own}`,
        rollingClusterStart,
        input.queuedAt,
      )?.count ?? 0,
    );
    if (clusteredStarts >= (event
      ? ROUTINE_LIMITS.eventStartsPerRollingFifteenMinutes
      : ROUTINE_LIMITS.startsPerRollingFifteenMinutes)) {
      throw routineError(
        'routine_cluster_capacity',
        'This deployment has reached its rolling routine start-rate limit.',
      );
    }
    if (event) return;
    const totalStarts = Number(
      this.db.get(
        `SELECT COUNT(*) AS count FROM routine_runs
         WHERE queued_at > ? AND queued_at <= ? AND skip_reason IS NULL AND ${own}`,
        rollingDayStart,
        input.queuedAt,
      )?.count ?? 0,
    );
    if (totalStarts >= ROUTINE_LIMITS.totalStartsRollingDay) {
      throw routineError(
        'routine_total_start_limit',
        'This deployment has reached its rolling routine start limit.',
      );
    }
    if (input.triggerSource !== 'run_now') return;
    const runNowStarts = Number(
      this.db.get(
        `SELECT COUNT(*) AS count FROM routine_runs
         WHERE trigger_source = 'run_now' AND queued_at > ? AND queued_at <= ?`,
        rollingDayStart,
        input.queuedAt,
      )?.count ?? 0,
    );
    if (runNowStarts >= ROUTINE_LIMITS.runNowStartsPerDay) {
      throw routineError(
        'routine_run_now_limit',
        'This deployment has reached its rolling run-now limit.',
      );
    }
  }

  insertRevision(
    routineId: string,
    version: number,
    definition: RoutineDefinitionContent | null,
    actorId: string | null,
    actorClass: RoutineRevision['actorClass'],
    confirmationId: string | null,
    createdAt: number,
    /** A save's, from its input; a control and a deletion record none. */
    saveSurface?: RoutineSaveSurface,
    preservedHash?: string,
  ): void {
    this.db.run(
      `INSERT INTO routine_revisions (
        routine_id, version, definition_json, definition_hash, actor_id,
        actor_class, confirmation_id, created_at, save_surface
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      routineId,
      version,
      definition ? JSON.stringify(definition) : null,
      definition ? definitionHash(definition) : (preservedHash ?? hashRoutineValue('deleted')),
      actorId,
      actorClass,
      confirmationId,
      createdAt,
      saveSurface ?? null,
    );
  }

  private insertRequestProvenance(
    routineId: string,
    version: number,
    definition: RoutineDefinitionContent,
    raw: RoutineRequestProvenanceInput | null,
    previous: RoutineDefinition | null,
  ): void {
    if (!raw) return;
    const provenance = validateRoutineRequestProvenanceInput(raw);
    if (provenance.authoritySource === 'current_request') {
      if (provenance.sourceKind !== 'slack_request' || provenance.sourceRoutineId != null) {
        throw routineError('routine_provenance_invalid', 'Routine request provenance is invalid.');
      }
      // Request text is authenticated audit evidence; the task may be an Agent interpretation.
    } else if (provenance.authoritySource === 'previous_revision') {
      if (
        !previous ||
        provenance.sourceKind !== 'slack_request' ||
        provenance.sourceRoutineId !== previous.id ||
        provenance.sourceRoutineVersion !== previous.version
      ) {
        throw routineError('routine_provenance_invalid', 'Routine request provenance is invalid.');
      }
      assertRoutineTaskBoundToPrevious(
        definition.taskText,
        previous.taskText,
        provenance.requestText,
      );
    } else {
      if (
        previous !== null ||
        provenance.sourceKind !== 'slack_clone' ||
        provenance.sourceRoutineId == null ||
        provenance.sourceRoutineVersion == null
      ) {
        throw routineError('routine_provenance_invalid', 'Routine request provenance is invalid.');
      }
      const source = this.getRevision(
        provenance.sourceRoutineId,
        provenance.sourceRoutineVersion,
      );
      if (!source?.definition || source.definition.taskText !== definition.taskText) {
        throw routineError('routine_provenance_invalid', 'Routine clone provenance is invalid.');
      }
    }
    const definitionDigest = definitionHash(definition);
    this.db.run(
      `INSERT INTO routine_request_provenance (
        routine_id, version, source_kind, request_text, request_hash, event_id,
        message_ts, thread_ts, authority_source, source_routine_id,
        source_routine_version, definition_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      routineId,
      version,
      provenance.sourceKind,
      provenance.requestText,
      hashRoutineValue(provenance.requestText),
      provenance.eventId,
      provenance.messageTs,
      provenance.threadTs,
      provenance.authoritySource,
      provenance.sourceRoutineId ?? null,
      provenance.sourceRoutineVersion ?? null,
      definitionDigest,
    );
  }

  /**
   * Controls do not receive a new Slack request. Keep the prior authority
   * evidence visible on their revision, but bind it to this revision's
   * definition hash so the detail view remains internally consistent.
   */
  private copyRequestProvenance(
    routineId: string,
    fromVersion: number,
    toVersion: number,
    definition: RoutineDefinitionContent,
  ): void {
    this.db.run(
      `INSERT INTO routine_request_provenance (
         routine_id, version, source_kind, request_text, request_hash, event_id,
         message_ts, thread_ts, authority_source, source_routine_id,
         source_routine_version, definition_hash
       )
       SELECT routine_id, ?, source_kind, request_text, request_hash, event_id,
              message_ts, thread_ts, authority_source, source_routine_id,
              source_routine_version, ?
       FROM routine_request_provenance
       WHERE routine_id = ? AND version = ?`,
      toVersion,
      definitionHash(definition),
      routineId,
      fromVersion,
    );
  }

  /** Member controls leave ordinary manual requests alone. An Agent hold must cancel those too. */
  private cancelQueuedOccurrences(
    saved: (run: RoutineRun) => void,
    routineId: string,
    action: 'pause' | 'disable' | typeof SCHEDULE_UNAVAILABLE,
    at: number,
    scope: 'engine' | 'queued' | 'all' = 'all',
  ): void {
    const engineStatuses = scope === 'queued' ? "status = 'queued'" : "status IN ('queued', 'admitting')";
    const queuedFilter = action === SCHEDULE_UNAVAILABLE ? "status = 'queued'"
      : `((${engineStatuses} AND engine_run_json IS NOT NULL)
         ${scope === 'engine' ? '' : "OR (status = 'queued' AND trigger_source <> 'run_now')"})`;
    const queued = this.db.all(
      `SELECT * FROM routine_runs
       WHERE routine_id = ? AND ${queuedFilter}`,
      routineId,
    ).map((row) => rowToRun(row as unknown as RunRow));
    if (queued.length === 0) return;
    this.db.run(
      `UPDATE routine_runs SET status = 'cancelled', finished_at = ?,
         admission_owner = NULL, admission_lease_until = NULL
       WHERE routine_id = ? AND ${queuedFilter}`,
      at,
      routineId,
    );
    for (const run of queued) {
      const cancelled = required(this.getRun(run.id), 'Cancelled routine occurrence was not readable.');
      saved(cancelled);
      this.appendRunAudit(
        'routine.occurrence_cancelled',
        cancelled,
        `routine:control-cancel:${action}:${run.id}`,
        at,
        action === SCHEDULE_UNAVAILABLE ? action : `routine_${action}`,
      );
    }
  }

  appendRoutineAudit(
    idempotencyKey: string,
    eventType: string,
    routine: RoutineDefinition,
    actorId: string | null,
    actorClass: string,
    beforeHash: string | null,
    afterHash: string | null,
    createdAt: number,
    reasonCode?: string,
  ): void {
    this.audit.append({
      eventId: routineAuditId(idempotencyKey),
      domain: 'scheduled_work',
      eventType,
      outcome: 'success',
      actorClass,
      actorId,
      workspaceId: routine.workspaceId,
      channelId: routine.channelId,
      subjectId: routine.id,
      subjectVersion: routine.version,
      createdAt,
      reasonCode: reasonCode ?? null,
      beforeHash,
      afterHash,
      metadataJson: JSON.stringify({ state: routine.state }),
      idempotencyKey,
    });
  }

  appendRunAudit(
    eventType: string,
    run: RoutineRun,
    idempotencyKey: string,
    createdAt: number,
    reasonCode?: string | null,
  ): void {
    const routine = required(this.getRoutineOrTrigger(run.routineId), 'Routine for occurrence was not found.');
    this.audit.append({
      eventId: routineAuditId(idempotencyKey),
      domain: 'scheduled_work',
      eventType,
      outcome: run.status === 'failed' ? 'failure' : 'success',
      actorClass: run.triggerSource === 'run_now' ? 'member' : 'system',
      actorId: run.requestedBy,
      workspaceId: routine.workspaceId,
      channelId: routine.channelId,
      subjectId: run.id,
      subjectVersion: run.routineVersion,
      createdAt,
      reasonCode: reasonCode ?? null,
      metadataJson: JSON.stringify({
        routineId: run.routineId,
        status: run.status,
        triggerSource: run.triggerSource,
        ...(run.providerAuthRoute ? { providerAuthRoute: run.providerAuthRoute } : {}),
      }),
      idempotencyKey,
    });
  }

  private applyRoutineOutcome(
    run: RoutineRun,
    status: RoutineRunStatus,
    failureClass: RoutineRun['failureClass'],
    at: number,
  ): void {
    const routineId = run.routineId;
    const routine = this.getRoutineOrTrigger(routineId);
    if (!routine || routine.deletedAt !== null) return;
    if (failureClass === 'channel_destination_unavailable') {
      this.db.run(
        `UPDATE routines SET state = 'paused', paused_at = ?, paused_by = NULL,
           paused_reason = ?, next_run_at = NULL, projected_daily_starts = 0,
           reservation_windows_json = '[]', last_finished_at = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
        at, failureClass, at, at, routineId,
      );
      this.db.run('DELETE FROM routine_schedule_reservations WHERE routine_id = ?', routineId);
      const paused = required(this.getRoutineOrTrigger(routineId), 'Paused routine was not readable.');
      this.appendRoutineAudit(`routine:auto-pause:${run.id}:${failureClass}`, 'routine.auto_paused',
        paused, null, 'system', definitionHash(routine), definitionHash(paused), at, failureClass);
      // The unavailable channel cannot receive a recovery notice. Its saved status
      // remains available through the existing schedule management views.
      return;
    }
    if (failureClass === 'direct_thread_unavailable') {
      this.pauseRoutineForDirectThreadFailure(run, at);
      return;
    }
    if (run.triggerSource === 'once' && routine.triggerKind === 'once') {
      this.completeOneTimeRoutine(run.routineId, run.id, at, status);
      return;
    }
    if (status === 'succeeded' || status === 'no_op') {
      this.db.run(
        `UPDATE routines SET consecutive_failures = 0, last_finished_at = ? WHERE id = ?`,
        at,
        routineId,
      );
      return;
    }
    if (status !== 'failed' || !failureClass) {
      this.db.run('UPDATE routines SET last_finished_at = ? WHERE id = ?', at, routineId);
      return;
    }
    if (ACCESS_FAILURES.has(failureClass)) {
      this.db.run(
        `UPDATE routines SET state = 'disabled', disabled_at = ?, disabled_by = NULL,
           disabled_reason = ?, last_finished_at = ? WHERE id = ?`,
        at,
        failureClass,
        at,
        routineId,
      );
      this.db.run('DELETE FROM routine_schedule_reservations WHERE routine_id = ?', routineId);
      const disabled = required(this.getRoutineOrTrigger(routineId), 'Auto-disabled routine was not readable.');
      this.appendRoutineAudit(
        `routine:auto-disable:${run.id}:${failureClass}`,
        'routine.auto_disabled',
        disabled,
        null,
        'system',
        definitionHash(routine),
        definitionHash(disabled),
        at,
        failureClass,
      );
      return;
    }
    // Only an external write that may or may not have happened makes the
    // next run unsafe. An unconfirmed post alone leaves the schedule on.
    const effects = run.sideEffects ?? run.flueAgentSettlement?.sideEffects;
    if (failureClass === 'unknown_external_outcome' ||
        (failureClass === 'delivery_unknown' && (effects?.uncertainWrites ?? 0) > 0)) {
      this.pauseRoutineForUnknownOutcome(run, failureClass, at);
      return;
    }
    if (ATTRIBUTABLE_FAILURES.has(failureClass)) {
      const failures = routine.consecutiveFailures + 1;
      const pause = failures >= 3;
      this.db.run(
        `UPDATE routines SET consecutive_failures = ?, last_finished_at = ?,
           state = CASE WHEN ? THEN 'paused' ELSE state END,
           paused_at = CASE WHEN ? THEN ? ELSE paused_at END,
           paused_reason = CASE WHEN ? THEN 'consecutive_failures' ELSE paused_reason END
         WHERE id = ?`,
        failures,
        at,
        pause ? 1 : 0,
        pause ? 1 : 0,
        at,
        pause ? 1 : 0,
        routineId,
      );
      if (pause) {
        this.db.run('DELETE FROM routine_schedule_reservations WHERE routine_id = ?', routineId);
        this.reservePauseNotice(run, routine, 'consecutive_failures', at);
        const paused = required(this.getRoutineOrTrigger(routineId), 'Auto-paused routine was not readable.');
        this.appendRoutineAudit(
          `routine:auto-pause:${run.id}:consecutive_failures`,
          'routine.auto_paused',
          paused,
          null,
          'system',
          definitionHash(routine),
          definitionHash(paused),
          at,
          'consecutive_failures',
        );
      }
      return;
    }
    this.db.run('UPDATE routines SET last_finished_at = ? WHERE id = ?', at, routineId);
  }

  private pauseRoutineForDirectThreadFailure(run: RoutineRun, at: number): void {
    const routine = required(this.getRoutineOrTrigger(run.routineId), 'Routine was not found.');
    if (routine.destination.kind !== 'direct_thread' || routine.deletedAt !== null) {
      throw routineError('routine_run_transition_invalid', 'Routine occurrence transition is invalid.');
    }
    this.db.run(
      `UPDATE routines SET state = 'paused', paused_at = ?, paused_by = NULL,
         paused_reason = 'direct_thread_unavailable', next_run_at = NULL,
         projected_daily_starts = 0, reservation_windows_json = '[]',
         last_finished_at = ?, updated_at = ?
       WHERE id = ? AND deleted_at IS NULL`,
      at,
      at,
      at,
      routine.id,
    );
    this.db.run('DELETE FROM routine_schedule_reservations WHERE routine_id = ?', routine.id);
    this.db.run(
      `INSERT INTO routine_recovery_deliveries (
        occurrence_id, claimed_at, status, message_ts, failure_class, updated_at
      ) VALUES (?, ?, 'pending', NULL, 'direct_thread_unavailable', ?)
      ON CONFLICT(occurrence_id) DO NOTHING`,
      run.id,
      0,
      at,
    );
    const paused = required(this.getRoutineOrTrigger(routine.id), 'Paused routine was not readable.');
    this.appendRoutineAudit(
      `routine:auto-pause:${run.id}:direct_thread_unavailable`,
      'routine.auto_paused',
      paused,
      null,
      'system',
      definitionHash(routine),
      definitionHash(paused),
      at,
      'direct_thread_unavailable',
    );
  }

  private completeOneTimeRoutine(routineId: string, auditKey: string, at: number, outcome: RoutineRunStatus): void {
    const routine = this.getRoutineOrTrigger(routineId);
    if (!routine || routine.deletedAt !== null || routine.triggerKind !== 'once') return;
    this.db.run(
      `UPDATE routines SET state = 'completed', next_run_at = NULL,
         reservation_windows_json = '[]', projected_daily_starts = 0,
         last_finished_at = ?, updated_at = ? WHERE id = ?`,
      at,
      at,
      routine.id,
    );
    this.db.run('DELETE FROM routine_schedule_reservations WHERE routine_id = ?', routine.id);
    const completed = required(this.getRoutineOrTrigger(routine.id), 'Completed one-time routine was not readable.');
    this.appendRoutineAudit(
      `routine:completed:${auditKey}`,
      'routine.completed',
      completed,
      null,
      'system',
      definitionHash(routine),
      definitionHash(completed),
      at,
      outcome,
    );
  }

  private pauseRoutineForUnknownOutcome(
    run: RoutineRun,
    reason: 'unknown_external_outcome' | 'delivery_unknown',
    at: number,
  ): void {
    const routine = this.getRoutineOrTrigger(run.routineId);
    if (!routine || routine.deletedAt !== null || routine.state === 'disabled') return;
    this.db.run(
      `UPDATE routines SET state = 'paused', paused_at = ?, paused_by = NULL,
         paused_reason = ?, last_finished_at = ? WHERE id = ?`,
      at,
      reason,
      at,
      run.routineId,
    );
    this.db.run('DELETE FROM routine_schedule_reservations WHERE routine_id = ?', run.routineId);
    this.reservePauseNotice(run, routine, reason, at);
    const paused = required(this.getRoutineOrTrigger(run.routineId), 'Unknown-outcome routine was not readable.');
    if (routine.state !== 'paused' || routine.pausedReason !== reason) {
      this.appendRoutineAudit(
        `routine:auto-pause:${run.id}:${reason}`,
        'routine.auto_paused',
        paused,
        null,
        'system',
        definitionHash(routine),
        definitionHash(paused),
        at,
        reason,
      );
    }
  }

  private reservePauseNotice(
    run: RoutineRun,
    routine: RoutineDefinition,
    failureClass: RoutineRecoveryDelivery['failureClass'],
    at: number,
  ): void {
    if (routine.triggerKind === 'once') return;
    this.db.run(
      `INSERT INTO routine_recovery_deliveries (
        occurrence_id, claimed_at, status, message_ts, failure_class, updated_at
      ) VALUES (?, ?, 'pending', NULL, ?, ?)
      ON CONFLICT(occurrence_id) DO NOTHING`,
      run.id,
      0,
      failureClass,
      at,
    );
  }

  private runByIdempotencyKey(idempotencyKey: string): RoutineRun | undefined {
    const row = this.db.get(
      `${this.routineRunProjection()} WHERE rr.idempotency_key = ?`,
      idempotencyKey,
    );
    return row ? rowToRun(row as unknown as RunRow) : undefined;
  }

  private routineRunProjection(): string {
    // Construction installs the nested Work store, including run_executions.
    // Attach mode requires that same completed schema, so no per-read probe
    // is needed. sqlite_master probes otherwise scan the entire schema.
    return `SELECT rr.*,
      COALESCE((
        SELECT execution.provider_auth_route
        FROM run_executions execution
        WHERE execution.run_id = rr.canonical_run_id
          AND execution.provider_auth_route IS NOT NULL
        ORDER BY execution.attempt_number DESC
        LIMIT 1
      ), rr.provider_auth_route) AS provider_auth_route
      FROM routine_runs rr`;
  }

  private nextAdmissionNumber(occurrenceId: string): number {
    return Number(
      this.db.get(
        `SELECT COALESCE(MAX(attempt), 0) AS attempt
         FROM routine_run_admissions WHERE occurrence_id = ?`,
        occurrenceId,
      )?.attempt ?? 0,
    ) + 1;
  }

  private markAdmissionSuperseded(
    occurrenceId: string,
    flueRunId: string,
    at: number,
  ): void {
    const existing = this.db.get(
      `SELECT attempt FROM routine_run_admissions
       WHERE occurrence_id = ? AND flue_run_id = ?`,
      occurrenceId,
      flueRunId,
    );
    if (existing) {
      this.db.run(
        `UPDATE routine_run_admissions SET status = 'superseded', visible_at = COALESCE(visible_at, ?)
         WHERE occurrence_id = ? AND flue_run_id = ?`,
        at,
        occurrenceId,
        flueRunId,
      );
      return;
    }
    const attempt = this.nextAdmissionNumber(occurrenceId);
    this.db.run(
      `INSERT INTO routine_run_admissions (
        occurrence_id, attempt, attempt_id, flue_run_id, flue_agent_receipt_json,
        invoke_started_at, receipt_at, visible_at, status, safe_error
      ) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?, 'superseded', NULL)`,
      occurrenceId,
      attempt,
      routineAttemptId(occurrenceId, attempt),
      flueRunId,
      at,
      at,
    );
  }
}

/** Deletes an Agent's live routines for ConfigStoreLogic, which cannot import this module. */
/** Recovery methods load their side on first use (recovery-store.ts), as cloudflare.ts routinesRecovery does. */
export interface RoutineStoreLogic extends RoutineRecoveryStore {}
const RECOVERY_METHODS: Record<keyof RoutineRecoveryStore, true> = {
  claimRunningObservation: true, renewRunningObservation: true, releaseRunningObservation: true,
  claimNoticeDelivery: true, recordNoticeDelivery: true, resetUnpostedDelivery: true, recordRecoveryEvent: true,
  recordOperatorIncident: true, listUnreportedOperatorIncidents: true, markOperatorIncidentReported: true,
  listRecoveryEvents: true, settleExpiredRuns: true,
};
for (const name of Object.keys(RECOVERY_METHODS)) {
  Object.defineProperty(RoutineStoreLogic.prototype, name, {
    async value(this: RoutineStoreLogic, ...args: unknown[]) {
      const side = await import('./recovery-store.ts') as unknown as Record<string, (...a: unknown[]) => unknown>;
      return side[name]!(this, ...args);
    },
  });
}

export const agentRoutineDeletion = (db: StateDb): AgentRoutineDeletion => new RoutineStoreLogic(db);

/** Node backend: target-neutral routine logic over node:sqlite. */
export interface SqliteRoutineStore extends RoutineStore {
  close(): void;
}

export class SqliteRoutineStore {
  constructor(path: string = resolveStateDbPath(), now: () => number = Date.now) {
    const db = openStateDb(path);
    db.exec('PRAGMA secure_delete = ON');
    // The Proxy facade drops the `implements` compile check, so this typed
    // binding is the conformance assertion that keeps it: a logic method that
    // stops matching RoutineStore fails typecheck here.
    const _conforms: RoutineStore = promisify(new RoutineStoreLogic(db, now), {
      close: () => db.close(),
    });
    return _conforms as unknown as SqliteRoutineStore;
  }
}

export function isReportDay(day: RoutineReportDay): boolean {
  return Number.isSafeInteger(day?.from) && Number.isSafeInteger(day?.to) && day.from < day.to;
}

function validateConfirmationInput(input: PutRoutineConfirmationInput): void {
  if (
    !/^[A-Za-z0-9_-]{1,200}$/.test(input.confirmationId) ||
    !/^[a-f0-9]{64}$/.test(input.tokenHash) ||
    !/^[a-f0-9]{64}$/.test(input.previewHash) ||
    !['member', 'operator'].includes(input.actorClass)
  ) {
    throw routineError('routine_confirmation_invalid', 'Routine confirmation is invalid.');
  }
}

function validateDraft(draft: RoutineConfirmationDraft): RoutineConfirmationDraft {
  if (!isOpaqueRoutineId(draft.routineId)) {
    throw routineError('routine_confirmation_invalid', 'Routine confirmation is invalid.');
  }
  if (draft.action === 'delete') {
    if (!Number.isSafeInteger(draft.expectedVersion) || draft.expectedVersion < 1) {
      throw routineError('routine_confirmation_invalid', 'Routine confirmation is invalid.');
    }
    return draft;
  }
  const definition = validateRoutineDefinition(draft.definition);
  if (definition.triggerKind === 'event'
    ? draft.nextRunAt !== null
    : draft.nextRunAt === null || !Number.isSafeInteger(draft.nextRunAt) || draft.nextRunAt < 0) {
    throw routineError('routine_confirmation_invalid', 'Routine next occurrence is invalid.');
  }
  if ((definition.triggerKind === 'event') !== isEventTriggerId(draft.routineId)) {
    throw routineError('routine_trigger_kind_fixed', 'A schedule and an event trigger cannot become each other.');
  }
  validateReservationInput(
    draft.projectedDailyStarts,
    draft.reservations,
    definition.triggerKind,
  );
  if (draft.action === 'edit' && (!Number.isSafeInteger(draft.expectedVersion) || draft.expectedVersion < 1)) {
    throw routineError('routine_confirmation_invalid', 'Routine confirmation is invalid.');
  }
  return { ...draft, definition };
}

function validateOccurrenceInput(input: CreateRoutineOccurrenceInput): void {
  if (
    !isOpaqueRoutineId(input.runId) ||
    !isOpaqueRoutineId(input.routineId) ||
    (input.requestedBy !== undefined &&
      input.requestedBy !== null &&
      !isOpaqueRoutineId(input.requestedBy)) ||
    !Number.isSafeInteger(input.routineVersion) ||
    input.routineVersion < 1 ||
    !Number.isSafeInteger(input.scheduledFor) ||
    !Number.isSafeInteger(input.queuedAt) ||
    !Number.isSafeInteger(input.deadlineAt) ||
    input.deadlineAt <= input.queuedAt
  ) {
    throw routineError('routine_occurrence_invalid', 'Routine occurrence is invalid.');
  }
  assertIdempotencyKey(input.idempotencyKey);
  if (
    (input.triggerSource === 'run_now') !== Boolean(input.requestedBy)
  ) {
    throw routineError('routine_occurrence_invalid', 'Routine occurrence is invalid.');
  }
}

function validateDueClaimInput(input: ClaimDueRoutinesInput): void {
  if (
    !Number.isSafeInteger(input.now) ||
    input.now < 0 ||
    typeof input.owner !== 'string' ||
    !/^[A-Za-z0-9_.:-]{1,200}$/.test(input.owner) ||
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > ROUTINE_LIMITS.dueClaimsPerHeartbeat
  ) {
    throw routineError('routine_due_claim_invalid', 'Routine heartbeat claim is invalid.');
  }
}

function validateAdminPageInput(input: RoutineAdminPageInput): void {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 100 ||
    (input.cursor !== undefined && (!Number.isSafeInteger(input.cursor) || input.cursor < 0 || input.cursor > 100_000)) ||
    (input.workspaceId !== undefined && !isOpaqueRoutineId(input.workspaceId)) ||
    (input.channelId !== undefined && !isOpaqueRoutineId(input.channelId)) ||
    (input.destinationKind !== undefined &&
      !['channel', 'direct_thread'].includes(input.destinationKind)) ||
    (input.state !== undefined && !['active', 'paused', 'disabled', 'completed', 'current', 'all', 'deleted'].includes(input.state)) ||
    (input.runStatus !== undefined && ![
      'queued', 'admitting', 'running', 'succeeded', 'no_op', 'failed', 'skipped', 'cancelled', 'superseded',
    ].includes(input.runStatus))
  ) {
    throw routineError('routine_invalid_filter', 'Routine filter is invalid.');
  }
}

function routineAttemptId(occurrenceId: string, attempt: number): string {
  return opaqueId('routineattempt', `${occurrenceId}:${attempt}`);
}

function validateAgentDispatchInput(input: PrepareRoutineAgentDispatchInput): void {
  const envelope = input.envelope;
  let encoded = '';
  try {
    encoded = JSON.stringify(envelope);
  } catch {
    // Rejected below with the same public state error as any other malformed envelope.
  }
  if (
    !isOpaqueRoutineId(input.occurrenceId) ||
    !Number.isSafeInteger(input.attempt) || input.attempt < 1 ||
    !Number.isSafeInteger(input.startedAt) ||
    !/^[a-f0-9]{64}$/.test(input.resolvedAccessHash) ||
    !isOpaqueRoutineId(input.resolvedAgentId) ||
    !isOpaqueRoutineId(input.resolvedAuthorityReceiptId) ||
    !isOpaqueRoutineId(input.resolvedRunsAsMembershipId) ||
    !input.model || input.model.length > 500 ||
    (input.providerAuthRoute !== undefined &&
      !['openai_api_key', 'openai_subscription'].includes(input.providerAuthRoute)) ||
    !isOpaqueRoutineId(input.traceId) ||
    !validRoutineAgentEnvelope(envelope) ||
    !isOpaqueRoutineId(envelope.attemptId) ||
    typeof envelope.instanceId !== 'string' ||
    !isOpaqueRoutineId(splitInstallationObjectName(envelope.instanceId).name) ||
    envelope.idempotencyKey !== envelope.attemptId ||
    encoded.length < 1 || encoded.length > 500_000
  ) {
    throw routineError('routine_admission_invalid', 'Routine agent admission is invalid.');
  }
}

function validRoutineAgentEnvelope(
  envelope: PrepareRoutineAgentDispatchInput['envelope'],
): boolean {
  if (envelope.schemaVersion === 1) {
    return typeof envelope.message === 'string' && envelope.message.length > 0;
  }
  const message = envelope.message;
  const attributes = message.attributes;
  return message.kind === 'signal' && message.type === 'schedule' &&
    typeof message.body === 'string' && message.body.length > 0 &&
    ['channel', 'direct_thread'].includes(attributes.destinationKind) &&
    ['schedule', 'once', 'run_now', 'event'].includes(attributes.triggerSource) &&
    // Only a run frozen as an event run is narrowed to what one may use.
    (attributes.triggerSource === 'event') ===
      ((envelope.initialData as RoutineExecutionInitialData | null)?.events !== undefined) &&
    /^\d{1,16}$/.test(attributes.scheduledFor) &&
    Object.values(attributes).every((value) =>
      typeof value === 'string' && value.length <= ROUTINE_SCHEDULE_SIGNAL_ATTRIBUTE_MAX_LENGTH);
}

function validateAgentReceiptInput(input: RecordRoutineAgentReceiptInput): void {
  const receipt = input.receipt;
  if (
    !isOpaqueRoutineId(input.occurrenceId) ||
    !Number.isSafeInteger(input.attempt) || input.attempt < 1 ||
    !Number.isSafeInteger(input.at) ||
    !boundedReceiptValue(receipt.submissionId) ||
    !boundedReceiptValue(receipt.acceptedAt) ||
    (receipt.uid !== undefined && !boundedReceiptValue(receipt.uid)) ||
    (receipt.deduplicated !== undefined && receipt.deduplicated !== true)
  ) {
    throw routineError('routine_admission_invalid', 'Routine agent receipt is invalid.');
  }
}

function validateAgentSettlement(settlement: RecordRoutineAgentSettlementInput['settlement']): void {
  const result = settlement.outcome === 'completed' ? settlement.result : undefined;
  const usage = settlement.outcome === 'completed' ? settlement.result.usage : settlement.usage;
  if (
    settlement.schemaVersion !== 1 ||
    !Number.isSafeInteger(settlement.settledAt) ||
    (result !== undefined && (
      !['succeeded', 'no_op'].includes(result.status) ||
      typeof result.message !== 'string' || result.message.length > 16_000 ||
      (result.moreMessages !== undefined && (
        !Array.isArray(result.moreMessages) || result.moreMessages.length >= ROUTINE_LIMITS.maxPostsPerRun ||
        !result.moreMessages.every((text) => typeof text === 'string' && text.length > 0 && text.length <= 16_000))) ||
      (result.changeKeyHash !== null && !/^[a-f0-9]{64}$/.test(result.changeKeyHash)) ||
      typeof result.suppressedAsNoOp !== 'boolean' ||
      !Number.isSafeInteger(result.toolCallCount) || result.toolCallCount < 0 ||
      !validArtifactReceipts(result.artifacts) ||
      (result.completeness !== undefined && !['complete', 'partial'].includes(result.completeness))
    )) ||
    (settlement.sideEffects !== undefined && !validSideEffects(settlement.sideEffects)) ||
    (settlement.outcome !== 'completed' && (
      !settlement.failureClass ||
      !validatePublicRoutineError(settlement.publicError) ||
      !Number.isSafeInteger(settlement.toolCallCount) || settlement.toolCallCount < 0
    )) ||
    (usage !== null && usage !== undefined && !validAgentUsage(usage))
  ) {
    throw routineError('routine_run_transition_invalid', 'Routine agent settlement is invalid.');
  }
}

/**
 * The reader drops receipts whose kind this build does not know and duplicates
 * of a file already listed, so a shorter parsed list is expected; anything
 * structurally malformed still throws and fails the settlement closed.
 */
function validArtifactReceipts(value: unknown): boolean {
  if (value === undefined) return true;
  try {
    return Array.isArray(value) && parseSlackArtifactReceipts([value]).length <= value.length;
  } catch {
    return false;
  }
}

function validSideEffects(effects: RoutineSideEffectSummary): boolean {
  const codes = (values: unknown) => Array.isArray(values) && values.length <= 16 &&
    values.every((category) => typeof category === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(category));
  return [effects.confirmedWrites, effects.uncertainWrites].every((value) => Number.isSafeInteger(value) && value >= 0) &&
    codes(effects.categories) && (effects.uncertainCategories === undefined || codes(effects.uncertainCategories));
}

function validAgentUsage(usage: RoutineAgentUsageV1): boolean {
  const tokens = [usage.inputTokens, usage.outputTokens, usage.totalTokens];
  return typeof usage.requestedModel === 'string' && usage.requestedModel.length > 0 &&
    usage.requestedModel.length <= 500 &&
    tokens.every((value) => value === null || (Number.isSafeInteger(value) && value >= 0)) &&
    ['complete', 'partial', 'not_reported'].includes(usage.completeness) &&
    (usage.returnedModel === null || (
      boundedReceiptValue(usage.returnedModel.provider) && boundedReceiptValue(usage.returnedModel.id)
    ));
}

function boundedReceiptValue(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function validResultMetadata(input: TransitionRoutineRunInput): boolean {
  const integerValues = [
    input.inputTokens,
    input.outputTokens,
    input.cacheReadTokens,
    input.cacheWriteTokens,
    input.toolCallCount,
  ];
  if (
    integerValues.some(
      (value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0),
    ) ||
    (input.costEstimate !== undefined &&
      (!Number.isFinite(input.costEstimate) || input.costEstimate < 0)) ||
    (input.model !== undefined && (!input.model || input.model.length > 500)) ||
    (input.costUnit !== undefined && (!input.costUnit || input.costUnit.length > 40)) ||
    (input.usageLedgerOperationId !== undefined && !isOpaqueRoutineId(input.usageLedgerOperationId)) ||
    (input.usageProvenance !== undefined &&
      !['usage_ledger', 'legacy_routine'].includes(input.usageProvenance)) ||
    (input.usageCompleteness !== undefined &&
      !['complete', 'partial', 'not_reported'].includes(input.usageCompleteness)) ||
    (input.changeKeyHash !== undefined &&
      input.changeKeyHash !== null &&
      !/^[a-f0-9]{64}$/.test(input.changeKeyHash))
  ) {
    return false;
  }
  return true;
}

function assertIdempotencyKey(value: string): void {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 512 ||
    !/^[A-Za-z0-9_.:-]+$/.test(value)
  ) {
    throw routineError('routine_idempotency_invalid', 'Routine idempotency key is invalid.');
  }
}

function validateReservationInput(
  projectedDailyStarts: number,
  reservations: RoutineScheduleReservation[],
  triggerKind: RoutineDefinition['triggerKind'],
): void {
  if (triggerKind === 'event') {
    if (projectedDailyStarts === 0 && Array.isArray(reservations) && reservations.length === 0) return;
    throw routineError('routine_reservation_invalid', 'Routine capacity reservation is invalid.');
  }
  const validStartProjection = triggerKind === 'once'
    ? projectedDailyStarts === 0
    : projectedDailyStarts >= 1 &&
      projectedDailyStarts <= ROUTINE_LIMITS.scheduledStartsPerRoutinePerDay;
  if (
    !Number.isSafeInteger(projectedDailyStarts) ||
    !validStartProjection ||
    !Array.isArray(reservations) ||
    reservations.length < 1
  ) {
    throw routineError('routine_reservation_invalid', 'Routine capacity reservation is invalid.');
  }
  const seen = new Set<number>();
  for (const reservation of reservations) {
    if (
      !Number.isSafeInteger(reservation.windowStart) ||
      reservation.windowStart < 0 ||
      !Number.isSafeInteger(reservation.count) ||
      reservation.count < 1 ||
      reservation.count > ROUTINE_LIMITS.startsPerRollingFifteenMinutes ||
      seen.has(reservation.windowStart)
    ) {
      throw routineError('routine_reservation_invalid', 'Routine capacity reservation is invalid.');
    }
    seen.add(reservation.windowStart);
  }
}

function rowToRoutine(row: RoutineRow): RoutineDefinition {
  const destination = routineDestinationFromRow(row);
  return {
    id: row.id,
    ...(row.work_id ? { workId: row.work_id } : {}),
    ...(row.binding_id ? { bindingId: row.binding_id } : {}),
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    destination,
    creatorUserId: row.creator_user_id,
    name: row.name,
    description: row.description,
    taskText: row.task_text,
    triggerKind: row.trigger_kind,
    scheduleInput: row.schedule_input,
    scheduleJson: row.schedule_json,
    timezone: row.timezone,
    outputPolicy: row.output_policy,
    authorityMode: row.authority_mode,
    state: row.state,
    version: row.version,
    ...(row.authority_binding_version == null ? {} : { authorityBindingVersion: row.authority_binding_version }),
    nextRunAt: row.next_run_at,
    lastScheduledAt: row.last_scheduled_at,
    lastFinishedAt: row.last_finished_at,
    consecutiveFailures: row.consecutive_failures,
    lastChangeKeyHash: row.last_change_key_hash,
    projectedDailyStarts: row.projected_daily_starts,
    reservationWindows: JSON.parse(row.reservation_windows_json) as RoutineScheduleReservation[],
    createdAt: row.created_at,
    createdBy: row.created_by,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    pausedAt: row.paused_at,
    pausedBy: row.paused_by,
    pausedReason: row.paused_reason,
    disabledAt: row.disabled_at,
    disabledBy: row.disabled_by,
    disabledReason: row.disabled_reason,
    deletedAt: row.deleted_at,
    deletedBy: row.deleted_by,
  };
}

function routineDestinationFromRow(row: RoutineRow): RoutineDestination {
  if ((row.destination_kind ?? 'channel') === 'channel') {
    return {
      kind: 'channel', channelId: row.channel_id,
      ...(row.channel_thread_ts ? { threadTs: row.channel_thread_ts } : {}),
    };
  }
  if (
    row.destination_kind !== 'direct_thread' ||
    !row.direct_thread_ts ||
    !row.direct_owner_membership_id
  ) {
    throw routineError('routine_invalid_destination', 'Routine destination is incomplete.');
  }
  return {
    kind: 'direct_thread',
    conversationId: row.channel_id,
    threadTs: row.direct_thread_ts,
    ownerMembershipId: row.direct_owner_membership_id,
  };
}

function rowToConfirmation(row: ConfirmationRow): RoutineConfirmation {
  const draft = JSON.parse(row.draft_json) as RoutineConfirmationDraft;
  return {
    id: row.id,
    tokenHash: row.token_hash,
    actorId: row.actor_id,
    actorClass: row.actor_class,
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    draft,
    baseVersion: row.base_version,
    previewHash: row.preview_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
  };
}

function rowToRevision(row: RevisionRow): RoutineRevision {
  const provenance = row.provenance_source_kind && row.provenance_request_hash &&
    row.provenance_event_id && row.provenance_message_ts && row.provenance_thread_ts &&
    row.provenance_authority_source && row.provenance_definition_hash
    ? {
        sourceKind: row.provenance_source_kind,
        requestText: row.provenance_request_text ?? null,
        requestHash: row.provenance_request_hash,
        eventId: row.provenance_event_id,
        messageTs: row.provenance_message_ts,
        threadTs: row.provenance_thread_ts,
        authoritySource: row.provenance_authority_source,
        sourceRoutineId: row.provenance_source_routine_id ?? null,
        sourceRoutineVersion: row.provenance_source_routine_version ?? null,
        definitionHash: row.provenance_definition_hash,
      }
    : null;
  return {
    routineId: row.routine_id,
    version: row.version,
    definition: row.definition_json ? JSON.parse(row.definition_json) as RoutineDefinitionContent : null,
    definitionHash: row.definition_hash,
    actorId: row.actor_id,
    actorClass: row.actor_class,
    confirmationId: row.confirmation_id,
    provenance,
    ...(row.save_surface ? { saveSurface: row.save_surface } : {}),
    createdAt: row.created_at,
  };
}

function rowToRun(row: RunRow): RoutineRun {
  const posts = row.delivery_posts_json ? JSON.parse(row.delivery_posts_json) as RoutineDeliveryPosts : undefined;
  return {
    id: row.id,
    ...(row.canonical_run_id ? { canonicalRunId: row.canonical_run_id } : {}),
    idempotencyKey: row.idempotency_key,
    routineId: row.routine_id,
    routineVersion: row.routine_version,
    scheduledFor: row.scheduled_for,
    triggerSource: row.trigger_source,
    requestedBy: row.requested_by,
    status: row.status,
    failureClass: row.failure_class,
    publicError: row.public_error,
    admissionOwner: row.admission_owner,
    admissionLeaseUntil: row.admission_lease_until,
    flueRunId: row.flue_run_id,
    flueAgentEnvelope: row.flue_agent_envelope_json
      ? JSON.parse(row.flue_agent_envelope_json) as Exclude<
          RoutineRun['flueAgentEnvelope'], null | undefined
        >
      : null,
    flueAgentSettlement: row.flue_agent_settlement_json
      ? JSON.parse(row.flue_agent_settlement_json) as Exclude<
          RoutineRun['flueAgentSettlement'], null | undefined
        >
      : null,
    queuedAt: row.queued_at,
    admittedAt: row.admitted_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    resolvedAccessHash: row.resolved_access_hash,
    resolvedAgentId: row.resolved_agent_id,
    resolvedAuthorityReceiptId: row.resolved_authority_receipt_id,
    resolvedRunsAsMembershipId: row.resolved_runs_as_membership_id,
    model: row.model,
    providerAuthRoute: row.provider_auth_route,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    costEstimate: row.cost_estimate,
    costUnit: row.cost_unit,
    usageLedgerOperationId: row.usage_ledger_operation_id,
    usageProvenance: row.usage_provenance,
    usageCompleteness: row.usage_completeness,
    deadlineAt: row.deadline_at,
    sandboxSessionId: row.sandbox_session_id,
    toolCallCount: row.tool_call_count,
    deliveryStatus: row.delivery_status,
    deliveryLeaseUntil: row.delivery_lease_until,
    deliveryChannelId: row.delivery_channel_id ?? posts?.channelId ?? null,
    // A run with several posts shows its first once it is in Slack, whatever became of the rest.
    deliveryMessageTs: row.delivery_message_ts ?? posts?.posted[0] ?? null,
    changeKeyHash: row.change_key_hash,
    baselineChangeKeyHash: row.baseline_change_key_hash,
    suppressedAsNoOp: row.suppressed_as_no_op === 1,
    skipReason: row.skip_reason,
    missedSlotCount: row.missed_slot_count,
    firstMissedAt: row.first_missed_at,
    lastMissedAt: row.last_missed_at,
    traceId: row.trace_id,
    revision: row.revision_json ? JSON.parse(row.revision_json) as RoutineDefinitionContent : null,
    revisionHash: row.revision_hash,
    observationOwner: row.observation_owner ?? null, observationLeaseUntil: row.observation_lease_until ?? null,
    sideEffects: row.side_effects_json ? JSON.parse(row.side_effects_json) as RoutineSideEffectSummary : null,
    noticeDeliveryStatus: row.notice_delivery_status ?? 'none', noticeKind: row.notice_kind ?? null,
    noticeDeliveryLeaseUntil: row.notice_delivery_lease_until ?? null,
    noticeDeliveryChannelId: row.notice_delivery_channel_id ?? null,
    noticeDeliveryMessageTs: row.notice_delivery_message_ts ?? null,
    deliveryAttempts: row.delivery_attempts ?? 0, deliveryThreadTs: row.delivery_thread_ts ?? null,
    ...(posts ? { deliveryPosts: posts } : {}),
  };
}

function rowToAdmission(row: AdmissionRow): RoutineAdmissionAttempt {
  return {
    occurrenceId: row.occurrence_id,
    attempt: row.attempt,
    attemptId: row.attempt_id ?? routineAttemptId(row.occurrence_id, row.attempt),
    flueRunId: row.flue_run_id,
    flueAgentReceipt: row.flue_agent_receipt_json
      ? JSON.parse(row.flue_agent_receipt_json) as RoutineAdmissionAttempt['flueAgentReceipt']
      : null,
    invokeStartedAt: row.invoke_started_at,
    receiptAt: row.receipt_at,
    visibleAt: row.visible_at,
    status: row.status,
    safeError: row.safe_error,
  };
}

function rowToRecoveryDelivery(row: RecoveryDeliveryRow): RoutineRecoveryDelivery {
  return {
    occurrenceId: row.occurrence_id,
    claimedAt: row.claimed_at > 0 ? row.claimed_at : null,
    status: row.status,
    messageTs: row.message_ts,
    failureClass: row.failure_class,
    updatedAt: row.updated_at,
  };
}

function rowToScheduleAction(row: ScheduleActionRow): RoutineScheduleAction {
  const result = row.result_json
    ? validateScheduleActionResult(JSON.parse(row.result_json) as RoutineScheduleActionResult)
    : null;
  if (!['pending', 'applied', 'failed'].includes(row.status) ||
      !['channel', 'im'].includes(row.conversation_kind) ||
      !Number.isSafeInteger(row.attempts) || row.attempts < 0 ||
      !Number.isSafeInteger(row.next_attempt_at) ||
      !Number.isSafeInteger(row.created_at) || !Number.isSafeInteger(row.updated_at)) {
    throw routineError('routine_schedule_action_invalid', 'Schedule action state is invalid.');
  }
  if ((row.status === 'pending') !== (result === null)) {
    throw routineError('routine_schedule_action_invalid', 'Schedule action result is invalid.');
  }
  return {
    actionId: row.action_id,
    actionDigest: row.action_digest,
    requestOperationId: row.request_operation_id,
    workspaceId: row.workspace_id,
    actorUserId: row.actor_user_id,
    actorMembershipId: row.actor_membership_id,
    agentId: row.agent_id,
    conversationKind: row.conversation_kind,
    channelId: row.channel_id,
    threadTs: row.thread_ts,
    messageTs: row.message_ts,
    status: row.status,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    result,
    pendingReceiptQueuedAt: row.pending_receipt_queued_at,
    terminalReceiptQueuedAt: row.terminal_receipt_queued_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateScheduleActionId(actionId: string): void {
  if (!/^rsaction_[A-Za-z0-9_-]{1,180}$/.test(actionId)) {
    throw routineError('routine_schedule_action_invalid', 'Schedule action ID is invalid.');
  }
}

function validateScheduleActionAdmission(input: ReserveRoutineScheduleActionInput): void {
  validateScheduleActionId(input.actionId);
  if (!/^[a-f0-9]{64}$/.test(input.actionDigest) ||
      !['channel', 'im'].includes(input.conversationKind) ||
      !Number.isSafeInteger(input.at) || input.at < 0) {
    throw routineError('routine_schedule_action_invalid', 'Schedule action admission is invalid.');
  }
  for (const value of [
    input.requestOperationId,
    input.workspaceId,
    input.actorUserId,
    input.actorMembershipId,
    input.agentId,
    input.channelId,
    input.threadTs,
    input.messageTs,
  ]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(value)) {
      throw routineError('routine_schedule_action_invalid', 'Schedule action origin is invalid.');
    }
  }
}

function validateScheduleActionClaim(input: ClaimRoutineScheduleActionInput): void {
  validateScheduleActionId(input.actionId);
  validateScheduleActionLease(input);
}

function validateScheduleActionLease(input: {
  owner: string;
  at: number;
  leaseUntil: number;
}): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(input.owner) ||
      !Number.isSafeInteger(input.at) || input.at < 0 ||
      !Number.isSafeInteger(input.leaseUntil) || input.leaseUntil <= input.at) {
    throw routineError('routine_schedule_action_invalid', 'Schedule action claim is invalid.');
  }
}

function validateScheduleActionSettlement(input: {
  actionId: string;
  owner: string;
  expectedAttempt: number;
  at: number;
}): void {
  validateScheduleActionId(input.actionId);
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(input.owner) ||
      !Number.isSafeInteger(input.expectedAttempt) || input.expectedAttempt < 1 ||
      !Number.isSafeInteger(input.at) || input.at < 0) {
    throw routineError('routine_schedule_action_invalid', 'Schedule action settlement is invalid.');
  }
}

function validateScheduleActionResult(
  result: RoutineScheduleActionResult,
): RoutineScheduleActionResult {
  if (!result || typeof result !== 'object') throw scheduleActionConflict();
  if (result.outcome === 'applied') {
    if (!['saved', 'controlled', 'run_queued'].includes(result.effect) ||
        !isOpaqueRoutineId(result.routineId) ||
        (result.routineVersion !== undefined &&
          (!Number.isSafeInteger(result.routineVersion) || result.routineVersion < 1)) ||
        (result.safeState !== undefined &&
          !['active', 'paused', 'disabled', 'pending_authority'].includes(result.safeState))) {
      throw scheduleActionConflict();
    }
    return result;
  }
  if (result.outcome !== 'failed' || !/^[a-z0-9_]{1,80}$/.test(result.code) ||
      (result.routineId !== undefined && !isOpaqueRoutineId(result.routineId)) ||
      (result.safeState !== undefined &&
        !['paused', 'disabled', 'pending_authority'].includes(result.safeState))) {
    throw scheduleActionConflict();
  }
  return result;
}

function sameScheduleActionAdmission(
  action: RoutineScheduleAction,
  input: ReserveRoutineScheduleActionInput,
): boolean {
  return action.actionId === input.actionId &&
    action.actionDigest === input.actionDigest &&
    action.requestOperationId === input.requestOperationId &&
    action.workspaceId === input.workspaceId &&
    action.actorUserId === input.actorUserId &&
    action.actorMembershipId === input.actorMembershipId &&
    action.agentId === input.agentId &&
    action.conversationKind === input.conversationKind &&
    action.channelId === input.channelId &&
    action.threadTs === input.threadTs &&
    action.messageTs === input.messageTs;
}

function requireScheduleActionLease(
  action: RoutineScheduleAction,
  owner: string,
  expectedAttempt: number,
): void {
  if (action.leaseOwner !== owner || action.attempts !== expectedAttempt) {
    throw scheduleActionConflict();
  }
}

function scheduleActionConflict(): RoutineStateError {
  return routineError(
    'routine_schedule_action_conflict',
    'Schedule action conflicts with an existing durable result.',
  );
}

export function definitionHash(definition: RoutineDefinitionContent): string;
export function definitionHash(definition: RoutineDefinition): string;
export function definitionHash(definition: RoutineDefinitionContent | RoutineDefinition): string {
  return hashRoutineValue(JSON.stringify(definitionContent(definition)));
}

function definitionContent(
  definition: RoutineDefinitionContent | RoutineDefinition,
): RoutineDefinitionContent {
  return {
    name: definition.name,
    description: definition.description,
    taskText: definition.taskText,
    triggerKind: definition.triggerKind,
    scheduleInput: definition.scheduleInput,
    scheduleJson: definition.scheduleJson,
    timezone: definition.timezone,
    outputPolicy: definition.outputPolicy,
    authorityMode: definition.authorityMode,
  };
}

function assertDestinationAuthority(
  destination: RoutineDestination,
  authorityMode: RoutineDefinition['authorityMode'],
): void {
  const expected = destination.kind === 'direct_thread'
    ? 'live_direct_member_v1'
    : 'live_channel_v1';
  if (authorityMode !== expected) {
    throw routineError('routine_invalid_destination', 'Routine authority does not match its destination.');
  }
}

function sameRoutineDestination(left: RoutineDestination, right: RoutineDestination): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'channel' && right.kind === 'channel') {
    return left.channelId === right.channelId && left.threadTs === right.threadTs;
  }
  return left.kind === 'direct_thread' && right.kind === 'direct_thread' &&
    left.conversationId === right.conversationId &&
    left.threadTs === right.threadTs &&
    left.ownerMembershipId === right.ownerMembershipId;
}

function targetState(action: ControlRoutineInput['action']): RoutineDefinition['state'] {
  if (action === 'pause') return 'paused';
  if (action === 'disable') return 'disabled';
  return 'active';
}

function validTransition(from: RoutineRunStatus, to: RoutineRunStatus): boolean {
  const allowed: Record<RoutineRunStatus, readonly RoutineRunStatus[]> = {
    queued: ['admitting', 'skipped', 'cancelled'],
    admitting: ['running', 'failed', 'skipped', 'superseded', 'cancelled'],
    // `skipped`: an installation's admission refused the occurrence.
    running: ['succeeded', 'no_op', 'failed', 'skipped'],
    succeeded: [],
    no_op: [],
    failed: [],
    skipped: [],
    cancelled: [],
    superseded: [],
  };
  return allowed[from].includes(to);
}

function validateRoutineSkipReason(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (!/^[a-z0-9_]{1,80}$/.test(value)) {
    throw routineError('routine_run_transition_invalid', 'Routine skip reason is invalid.');
  }
  return value;
}

function confirmationError(): RoutineStateError {
  return routineError('routine_confirmation_invalid', 'Routine confirmation is invalid.');
}

function routineError(
  code: string,
  message: string,
  details: Record<string, string> = {},
): RoutineStateError {
  return new RoutineStateError(code, message, details);
}

// Another observer can lose the race to claim a run or attempt. A missing
// row after our own write, by contrast, still fails the storage check below.
function requireExisting<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw routineError('routine_not_found', message);
  return value;
}

function required<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message);
  return value;
}

function isConstraintViolation(error: unknown): boolean {
  return error instanceof Error && /constraint|unique/i.test(error.message);
}

/** Once an event run's first post is in Slack, its thread is where that post went, whatever was chosen before. */
export function keepSubjectThread(db: StateDb, run: RoutineRun, messageTs: string, threadTs: string | undefined): void {
  if (run.triggerSource === 'event') db.run('UPDATE routine_runs SET delivery_thread_ts = ? WHERE id = ?', threadTs ?? messageTs, run.id);
}

/** Drops a trigger's waiting events with all that their sender wrote. */
export function dropWaitingEvents(db: StateDb, routineId: string): void {
  db.run("UPDATE routine_events SET status = 'dropped', body = NULL, event_type = '' WHERE routine_id = ? AND status = 'pending'", routineId);
}

export function isOccurrenceCapacityError(error: unknown): boolean {
  return error instanceof RoutineStateError && (
    error.code === 'routine_concurrent_capacity' ||
    error.code === 'routine_total_start_limit' ||
    error.code === 'routine_cluster_capacity'
  );
}
