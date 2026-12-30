import { NamedError } from '../core-error.ts';
import type { AuditEvent } from '../audit/types.ts';
import type { ProviderAuthRoute } from '../config/runtime-model.ts';

declare const workIdBrand: unique symbol;
declare const bindingIdBrand: unique symbol;
declare const runIdBrand: unique symbol;
declare const runExecutionIdBrand: unique symbol;
declare const configRevisionIdBrand: unique symbol;
declare const ledgerContentRefBrand: unique symbol;

export type WorkId = string & { readonly [workIdBrand]: true };
export type BindingId = string & { readonly [bindingIdBrand]: true };
export type RunId = string & { readonly [runIdBrand]: true };
export type RunExecutionId = string & { readonly [runExecutionIdBrand]: true };
export type EffectiveConfigRevisionId = string & { readonly [configRevisionIdBrand]: true };
export type LedgerContentRef = string & { readonly [ledgerContentRefBrand]: true };

export type WorkKind = 'conversation' | 'routine' | 'web_admin';
type WorkLifecycle = 'open' | 'closed' | 'expired';
type WorkSensitivity = 'public' | 'private';
export type BindingAdapterKind = 'slack' | 'routine' | 'web_admin' | 'conformance';
type BindingLifecycle = 'active' | 'closed' | 'expired';
export type SourceVisibility = 'public' | 'private' | 'unknown';
export type BindingConfigMode = 'frozen_on_open' | 'resolve_each_run';
export type RunKind = 'interactive' | 'routine' | 'operator';
type RunStatus =
  | 'admitted'
  | 'queued'
  | 'preparing_input'
  | 'input_ready'
  | 'executing'
  | 'response_ready'
  | 'settled'
  | 'recovery_required';
export type RunDisposition =
  | 'succeeded'
  | 'no_op'
  | 'failed'
  | 'skipped'
  | 'cancelled'
  | 'superseded'
  | 'quarantined';
type RunDeliveryStatus =
  | 'not_ready'
  | 'pending'
  | 'delivered'
  | 'failed'
  | 'unknown'
  | 'not_applicable';
export type RunExecutionAuthority = 'legacy' | 'ledger';
export type RunCoordinatorKind = 'interactive' | 'flue_workflow';
export type ActorTrustTier = 'member' | 'operator' | 'system' | 'unknown';
type RunExecutionOutcome =
  | 'pending'
  | 'not_submitted'
  | 'succeeded'
  | 'failed'
  | 'ambiguous';
type ModelInvocationStatus = 'not_invoked' | 'ready' | 'invoked' | 'settled';
export type ContentSensitivity = 'public' | 'private';

export interface WorkRecord {
  id: WorkId;
  kind: WorkKind;
  lifecycle: WorkLifecycle;
  maximumSensitivity: WorkSensitivity;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}

export interface BindingRecord {
  id: BindingId;
  workId: WorkId;
  adapterKind: BindingAdapterKind;
  externalAccountId: string;
  externalConversationId: string;
  generation: number;
  lifecycle: BindingLifecycle;
  sourceVisibility: SourceVisibility;
  configMode: BindingConfigMode;
  pinnedConfigRevisionId: EffectiveConfigRevisionId | null;
  orderingKey: string;
  createdAt: number;
  expiredAt: number | null;
}

export interface RunRecord {
  id: RunId;
  workId: WorkId;
  bindingId: BindingId;
  kind: RunKind;
  admissionSequence: number;
  triggerKind: string;
  triggerRef: string;
  dedupeKey: string;
  actorRef: string | null;
  actorTrustTier: ActorTrustTier;
  sourceContextWatermark: string | null;
  triggerContentRef: LedgerContentRef | null;
  preparedInputRef: LedgerContentRef | null;
  configRevisionId: EffectiveConfigRevisionId;
  effectiveCapabilityDigest: string;
  executionAuthority: RunExecutionAuthority;
  coordinatorKind: RunCoordinatorKind;
  authorityEpoch: number;
  policyApprovedOutputRef: LedgerContentRef | null;
  renderedPayloadRef: LedgerContentRef | null;
  status: RunStatus;
  terminalDisposition: RunDisposition | null;
  deliveryStatus: RunDeliveryStatus;
  deliveryMethod: string | null;
  deliveryAttemptId: string | null;
  deliveryRef: string | null;
  deliveryFinalizedAt: number | null;
  leaseOwner: string | null;
  leaseUntil: number | null;
  fencingToken: number;
  safeFailureCode: string | null;
  recoveryResolutionKind: 'authoritative_reconciliation' | 'quarantine' | null;
  recoveryAdminCredentialId: string | null;
  recoveryOperatorLabel: string | null;
  recoveryAuthOrigin: string | null;
  recoveryReasonCode: string | null;
  recoveryRequestId: string | null;
  recoveryResolvedAt: number | null;
  createdAt: number;
  updatedAt: number;
  settledAt: number | null;
}

export interface RunExecutionRecord {
  id: RunExecutionId;
  runId: RunId;
  attemptNumber: number;
  fencingToken: number;
  executorKind: 'agent' | 'workflow';
  agentName: string;
  flueInstanceRef: string | null;
  flueSubmissionRef: string | null;
  canonicalModel: string;
  providerAuthRoute: ProviderAuthRoute | null;
  catalogSource: string | null;
  catalogRevision: string | null;
  catalogDigest: string | null;
  compiledProfile: string | null;
  modelCredentialRef: string | null;
  modelCredentialVersion: number | null;
  modelInvocationStatus: ModelInvocationStatus;
  startedAt: number;
  finishedAt: number | null;
  rawSettlementRef: string | null;
  rawSettlementStatus: string | null;
  outcome: RunExecutionOutcome;
  safeDisagreementCode: string | null;
  safeFailureCode: string | null;
}

export interface EffectiveConfigRevision {
  id: EffectiveConfigRevisionId;
  canonicalJson: string;
  digest: string;
  schemaVersion: 1;
  createdAt: number;
}

export interface SafeEffectiveConfigInput {
  schemaVersion: 1;
  profileId: string;
  /** A model repair reply has no model and permits zero attempts. */
  configuredModel: string | null;
  snapshotDigest: string;
  capabilityDigest: string;
  skillNames: string[];
  connectionIds: string[];
  repositoryIds: string[];
  memoryMode: 'disabled' | 'public' | 'private' | 'mixed';
  ceilings: {
    maxModelAttempts: number;
    maxToolCalls: number;
    maxActionAttempts: number;
    timeoutMs: number;
  };
}

export interface LedgerContentRecord {
  ref: LedgerContentRef;
  schemaVersion: 1;
  sensitivity: ContentSensitivity;
  expiresAt: number;
  body: string | null;
  byteSize: number;
  createdAt: number;
  purgedAt: number | null;
}

export interface PutLedgerContentInput {
  sensitivity: ContentSensitivity;
  body: string;
  createdAt?: number;
}

export interface CreateWorkInput {
  id: WorkId;
  kind: WorkKind;
  maximumSensitivity: WorkSensitivity;
  createdAt: number;
}

export interface CreateBindingInput {
  id: BindingId;
  workId: WorkId;
  adapterKind: BindingAdapterKind;
  externalAccountId: string;
  externalConversationId: string;
  generation: number;
  sourceVisibility: SourceVisibility;
  configMode: BindingConfigMode;
  pinnedConfigRevisionId?: EffectiveConfigRevisionId | null;
  orderingKey: string;
  createdAt: number;
}

export interface AdmitRunInput {
  id: RunId;
  workId: WorkId;
  bindingId: BindingId;
  kind: RunKind;
  admissionSequence: number;
  triggerKind: string;
  triggerRef: string;
  dedupeKey: string;
  actorRef?: string | null;
  actorTrustTier: ActorTrustTier;
  sourceContextWatermark?: string | null;
  triggerContentRef?: LedgerContentRef | null;
  configRevisionId: EffectiveConfigRevisionId;
  effectiveCapabilityDigest: string;
  executionAuthority: RunExecutionAuthority;
  coordinatorKind: RunCoordinatorKind;
  authorityEpoch: number;
  createdAt: number;
}

export interface CreateWorkGraphInput {
  work: CreateWorkInput;
  binding: CreateBindingInput;
  run: AdmitRunInput;
  auditEventId: string;
  auditIdempotencyKey: string;
}

/**
 * Target-neutral composite admission used by channel and schedule adapters.
 * Adapter code prepares opaque external identities and a safe configuration;
 * the Work store owns revision dedupe, Binding reuse, content retention, Run
 * sequencing, and the initial audit event in one database transaction.
 */
export interface AdmitShadowRunInput {
  work: CreateWorkInput;
  binding: CreateBindingInput;
  run: Omit<AdmitRunInput, 'admissionSequence' | 'triggerContentRef' | 'configRevisionId'>;
  safeConfig: SafeEffectiveConfigInput;
  triggerContent?: {
    sensitivity: ContentSensitivity;
    body: string;
  } | null;
  auditEventId: string;
  auditIdempotencyKey: string;
}

export interface ShadowRunAdmission {
  work: WorkRecord;
  binding: BindingRecord;
  run: RunRecord;
  replayed: boolean;
}

export interface ClaimNextInteractiveRunInput {
  ownerId: string;
  authorityEpoch: number;
  leaseDurationMs: number;
  claimedAt: number;
}

export interface InteractiveRunClaim {
  work: WorkRecord;
  binding: BindingRecord;
  run: RunRecord;
  phase: 'execute' | 'delivery';
  fencingToken: number;
  leaseOwner: string;
  leaseUntil: number;
}

export interface RenewRunLeaseInput {
  runId: RunId;
  ownerId: string;
  fencingToken: number;
  leaseDurationMs: number;
  renewedAt: number;
}

export interface ReleaseRunLeaseInput {
  runId: RunId;
  ownerId: string;
  fencingToken: number;
  outcome: 'requeue' | 'settled' | 'recovery_required';
  terminalDisposition?: Extract<RunDisposition, 'skipped' | 'cancelled' | 'superseded'>;
  reasonCode: string;
  releasedAt: number;
}

interface WorkRunCursor {
  createdAt: number;
  runId: RunId;
}

export interface ListWorkRunsInput {
  limit?: number;
  cursor?: WorkRunCursor | null;
  kind?: RunKind | null;
  status?: RunStatus | null;
  workId?: WorkId | null;
  bindingId?: BindingId | null;
}

export interface WorkRunListItem {
  work: WorkRecord;
  binding: BindingRecord;
  run: RunRecord;
}

export interface WorkRunPage {
  items: WorkRunListItem[];
  nextCursor: WorkRunCursor | null;
}

export interface EnsureWorkBindingInput {
  work: CreateWorkInput;
  binding: CreateBindingInput;
}

export interface CreateRunExecutionInput {
  id: RunExecutionId;
  runId: RunId;
  attemptNumber: number;
  fencingToken: number;
  executorKind: 'agent' | 'workflow';
  agentName: string;
  canonicalModel: string;
  flueInstanceRef?: string | null;
  startedAt: number;
}

export interface RunExecutionRouteInput {
  executionId: RunExecutionId;
  recordedAt: number;
  providerAuthRoute?: ProviderAuthRoute | null;
  catalogSource?: string | null;
  catalogRevision?: string | null;
  catalogDigest?: string | null;
  compiledProfile?: string | null;
  modelCredentialRef?: string | null;
  modelCredentialVersion?: number | null;
}

/** Only the transaction that stored this input can affirm its creation.
 * The receipt is never part of a persisted Run or a later getRun. */
export type PreparedRun = RunRecord & { preparedNow?: true };

export interface PrepareRunInput {
  runId: RunId;
  sensitivity: ContentSensitivity;
  body: string;
  preparedAt: number;
}

export interface MarkRunExecutionInvokedInput {
  executionId: RunExecutionId;
  fencingToken: number;
  invokedAt: number;
}

export interface SettleRunExecutionInput {
  executionId: RunExecutionId;
  fencingToken: number;
  outcome: Exclude<RunExecutionOutcome, 'pending'>;
  modelInvocationStatus: Exclude<ModelInvocationStatus, 'ready'>;
  rawSettlementRef?: string | null;
  rawSettlementStatus?: string | null;
  safeDisagreementCode?: string | null;
  safeFailureCode?: string | null;
  flueSubmissionRef?: string | null;
  finishedAt: number;
}

export interface RecordRunResponseInput {
  runId: RunId;
  executionId?: RunExecutionId | null;
  fencingToken: number;
  sensitivity: ContentSensitivity;
  approvedOutput: string;
  renderedPayload: string;
  recordedAt: number;
}

export interface StartRunDeliveryInput {
  runId: RunId;
  fencingToken: number;
  method: string;
  attemptId: string;
  startedAt: number;
}

export interface FinalizeRunDeliveryInput {
  runId: RunId;
  fencingToken: number;
  attemptId: string;
  outcome: 'delivered' | 'failed' | 'unknown';
  deliveryRef?: string | null;
  terminalDisposition?: RunDisposition | null;
  safeFailureCode?: string | null;
  finalizedAt: number;
}

export interface SettleRunWithoutDeliveryInput {
  runId: RunId;
  fencingToken: number;
  terminalDisposition: 'no_op' | 'failed' | 'skipped' | 'cancelled' | 'superseded';
  safeFailureCode?: string | null;
  settledAt: number;
}

/**
 * A Run its executor settles without delivery: one that never started
 * (WorkStoreLogic.settleUnstartedRun) or one stopped after it prepared its
 * input (WorkStoreLogic.settleInterruptedRun).
 */
export interface SettleUnstartedRunInput {
  runId: RunId;
  terminalDisposition: Extract<RunDisposition, 'skipped' | 'cancelled' | 'superseded'>;
  safeFailureCode?: string | null;
  settledAt: number;
}

export interface RecordWorkActionInput {
  eventId: string;
  idempotencyKey: string;
  runId: RunId;
  runExecutionId: RunExecutionId;
  fencingToken: number;
  actionAttemptId: string;
  actionClass: string;
  targetKind: string;
  flueCorrelation: string;
  status: 'denied' | 'started' | 'succeeded' | 'failed' | 'unknown';
  reasonCode?: string | null;
  createdAt: number;
}

export interface QuarantineRunInput {
  runId: RunId;
  adminCredentialId: string;
  operatorLabel: string;
  authOrigin: string;
  safeReasonCode: 'effect_reconciled_externally' | 'delivery_reconciled_externally' | 'accepted_unknown';
  requestId: string;
  idempotencyKey: string;
  resolvedAt: number;
}

export interface RequireRunRecoveryInput {
  runId: RunId;
  safeFailureCode: string;
  at: number;
  auditEventId: string;
  auditIdempotencyKey: string;
}

export interface WorkIntegrityReport {
  foreignKeysEnabled: boolean;
  foreignKeyViolationCount: number;
  invariantViolationCount: number;
}

export interface WorkPurgeResult {
  purgedCount: number;
  remainingExpiredCount: number;
}

export interface RunVisibilityRecord {
  runId: RunId;
  public: boolean;
}

export type WorkRpcRequest =
  | { kind: 'put_config_revision'; input: SafeEffectiveConfigInput; createdAt?: number }
  | { kind: 'get_config_revision'; revisionId: EffectiveConfigRevisionId }
  | { kind: 'put_content'; input: PutLedgerContentInput }
  | { kind: 'get_content'; ref: LedgerContentRef; at?: number }
  | { kind: 'purge_content'; at?: number; limit?: number }
  | { kind: 'create_graph'; input: CreateWorkGraphInput }
  | { kind: 'admit_shadow_run'; input: AdmitShadowRunInput }
  | { kind: 'get_work'; workId: WorkId }
  | { kind: 'get_binding'; bindingId: BindingId }
  | { kind: 'get_run'; runId: RunId }
  | { kind: 'get_run_visibilities'; runIds: RunId[] }
  | { kind: 'claim_next_interactive_run'; input: ClaimNextInteractiveRunInput }
  | { kind: 'renew_run_lease'; input: RenewRunLeaseInput }
  | { kind: 'release_run_lease'; input: ReleaseRunLeaseInput }
  | { kind: 'list_runs'; input: ListWorkRunsInput }
  | { kind: 'latest_run_execution'; runId: RunId }
  | { kind: 'list_run_executions'; runId: RunId; limit?: number }
  | { kind: 'create_execution'; input: CreateRunExecutionInput }
  | { kind: 'record_execution_route'; input: RunExecutionRouteInput }
  | { kind: 'prepare_run_input'; input: PrepareRunInput }
  | { kind: 'mark_execution_invoked'; input: MarkRunExecutionInvokedInput }
  | { kind: 'settle_execution'; input: SettleRunExecutionInput }
  | { kind: 'record_run_response'; input: RecordRunResponseInput }
  | { kind: 'start_run_delivery'; input: StartRunDeliveryInput }
  | { kind: 'finalize_run_delivery'; input: FinalizeRunDeliveryInput }
  | { kind: 'settle_run_without_delivery'; input: SettleRunWithoutDeliveryInput }
  | { kind: 'record_work_action'; input: RecordWorkActionInput }
  | { kind: 'get_execution'; executionId: RunExecutionId }
  | { kind: 'require_recovery'; input: RequireRunRecoveryInput }
  | { kind: 'quarantine_run'; input: QuarantineRunInput }
  | { kind: 'list_audit_events'; runId: RunId; limit?: number }
  | { kind: 'count_executing_runs' }
  | { kind: 'verify_integrity' };

export type WorkRpcResponse =
  | { kind: 'config_revision'; revision: EffectiveConfigRevision | null }
  | { kind: 'content'; content: LedgerContentRecord | null }
  | { kind: 'purge'; result: WorkPurgeResult }
  | { kind: 'graph'; work: WorkRecord; binding: BindingRecord; run: RunRecord }
  | { kind: 'shadow_admission'; admission: ShadowRunAdmission }
  | { kind: 'work'; work: WorkRecord | null }
  | { kind: 'binding'; binding: BindingRecord | null }
  | { kind: 'run'; run: RunRecord | null; preparedNow?: true }
  | { kind: 'run_visibilities'; visibilities: RunVisibilityRecord[] }
  | { kind: 'run_claim'; claim: InteractiveRunClaim | null }
  | { kind: 'run_page'; page: WorkRunPage }
  | { kind: 'execution'; execution: RunExecutionRecord | null }
  | { kind: 'executions'; executions: RunExecutionRecord[] }
  | { kind: 'count'; count: number }
  | { kind: 'audit_events'; events: AuditEvent[] }
  | { kind: 'integrity'; report: WorkIntegrityReport };

export interface WorkStore {
  putConfigRevision(input: SafeEffectiveConfigInput, createdAt?: number): Promise<EffectiveConfigRevision>;
  getConfigRevision(id: EffectiveConfigRevisionId): Promise<EffectiveConfigRevision | undefined>;
  putContent(input: PutLedgerContentInput): Promise<LedgerContentRecord>;
  getContent(ref: LedgerContentRef, at?: number): Promise<LedgerContentRecord | undefined>;
  purgeContent(at?: number, limit?: number): Promise<WorkPurgeResult>;
  createGraph(input: CreateWorkGraphInput): Promise<{
    work: WorkRecord;
    binding: BindingRecord;
    run: RunRecord;
  }>;
  admitShadowRun(input: AdmitShadowRunInput): Promise<ShadowRunAdmission>;
  getWork(id: WorkId): Promise<WorkRecord | undefined>;
  getBinding(id: BindingId): Promise<BindingRecord | undefined>;
  getRun(id: RunId): Promise<RunRecord | undefined>;
  getRunVisibilities(ids: RunId[]): Promise<RunVisibilityRecord[]>;
  claimNextInteractiveRun(input: ClaimNextInteractiveRunInput): Promise<InteractiveRunClaim | undefined>;
  renewRunLease(input: RenewRunLeaseInput): Promise<RunRecord>;
  releaseRunLease(input: ReleaseRunLeaseInput): Promise<RunRecord>;
  listRuns(input: ListWorkRunsInput): Promise<WorkRunPage>;
  countExecutingRuns(): Promise<number>;
  latestRunExecution(runId: RunId): Promise<RunExecutionRecord | undefined>;
  listRunExecutions(runId: RunId, limit?: number): Promise<RunExecutionRecord[]>;
  createRunExecution(input: CreateRunExecutionInput): Promise<RunExecutionRecord>;
  recordRunExecutionRoute(input: RunExecutionRouteInput): Promise<RunExecutionRecord>;
  prepareRunInput(input: PrepareRunInput): Promise<PreparedRun>;
  markRunExecutionInvoked(input: MarkRunExecutionInvokedInput): Promise<RunExecutionRecord>;
  settleRunExecution(input: SettleRunExecutionInput): Promise<RunExecutionRecord>;
  recordRunResponse(input: RecordRunResponseInput): Promise<RunRecord>;
  startRunDelivery(input: StartRunDeliveryInput): Promise<RunRecord>;
  finalizeRunDelivery(input: FinalizeRunDeliveryInput): Promise<RunRecord>;
  settleRunWithoutDelivery(input: SettleRunWithoutDeliveryInput): Promise<RunRecord>;
  recordWorkAction(input: RecordWorkActionInput): Promise<AuditEvent>;
  getRunExecution(id: RunExecutionId): Promise<RunExecutionRecord | undefined>;
  requireRecovery(input: RequireRunRecoveryInput): Promise<RunRecord>;
  quarantineRun(input: QuarantineRunInput): Promise<RunRecord>;
  listAuditEvents(runId: RunId, limit?: number): Promise<AuditEvent[]>;
  verifyIntegrity(): Promise<WorkIntegrityReport>;
  close?(): void;
}

export class WorkStateError extends NamedError {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, string> = {},
  ) {
    super(message);
  }
}
