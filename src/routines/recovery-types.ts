/**
 * The routine store's recovery shapes: the one observer of a dispatched run,
 * the occurrence's one customer notice, and content-free recovery events and
 * operator incidents. Imported only as types so Worker startup never loads
 * them (recovery-store.ts holds the store side).
 */
import type { RoutineRun } from './types.ts';

/** What a run's tool calls changed outside Chickpea, counted without their content. */
export interface RoutineSideEffectSummary {
  confirmedWrites: number;
  uncertainWrites: number;
  /** Sorted effect categories: `slack_list`, `slack_group_dm`, `slack_channel`, `mcp`, `connector`, `other`, `unobserved`. */
  categories: string[];
  /** The categories of the uncertain writes, present only when there are some. */
  uncertainCategories?: string[];
}

export type RoutineNoticeDeliveryStatus = 'none' | 'leased' | 'delivered' | 'unknown' | 'failed';

/** Why the occurrence's one notice was posted. */
export type RoutineNoticeKind =
  | 'missed'
  | 'uncertain_delivery'
  | 'blocked'
  | 'uncertain_effect'
  | 'task_failed'
  | 'stopped';

export interface ClaimRoutineObservationInput {
  occurrenceId: string;
  owner: string;
  at: number;
  leaseUntil: number;
}

/** `held` while another observer's lease is live; `superseded` once the run is not running. */
export type RoutineObservationClaim = 'claimed' | 'held' | 'superseded';

export interface ReleaseRoutineObservationInput {
  occurrenceId: string;
  owner: string;
}

export interface ClaimRoutineNoticeDeliveryInput {
  occurrenceId: string;
  at: number;
  leaseUntil: number;
  kind: RoutineNoticeKind;
}

export interface RecordRoutineNoticeDeliveryInput {
  occurrenceId: string;
  outcome: 'delivered' | 'unknown' | 'failed';
  at: number;
  channelId?: string;
  messageTs?: string;
}

/** Return a result delivery proven unposted to `none`, for one more claim. */
export interface ResetRoutineDeliveryInput {
  occurrenceId: string;
  at: number;
}

export type RoutineRecoveryStage = 'access' | 'memory_lease' | 'delivery' | 'readback' | 'observation';
export type RoutineRecoveryOutcome = 'deferred' | 'reconciled' | 'retried' | 'recovered' | 'failed';

export interface RecordRoutineRecoveryEventInput {
  occurrenceId: string;
  routineId: string;
  stage: RoutineRecoveryStage;
  /** A stable code such as `slack_rate_limited` or `ack_lost`, never error text. */
  reason: string;
  outcome: RoutineRecoveryOutcome;
  at: number;
}

/** A recorded step, and the repeated-recoveries incident it opened or updated, if any. */
export interface RecordedRoutineRecovery {
  event: RoutineRecoveryEvent;
  incident?: RoutineOperatorIncident;
}

export interface RoutineRecoveryEvent {
  id: string;
  occurrenceId: string;
  routineId: string;
  stage: RoutineRecoveryStage;
  reason: string;
  outcome: RoutineRecoveryOutcome;
  createdAt: number;
}

export type RoutineOperatorIncidentKind =
  | 'delivery_failed_after_recovery'
  | 'platform_fault_paused'
  | 'uncertain_external_effect'
  | 'repeated_recoveries'
  | 'run_failed';

/** One operator incident: ids, codes, counts and times only. */
export interface RoutineOperatorIncident {
  /** A per-occurrence key, or a daily key for repeated recoveries or a run failure cause. */
  incidentKey: string;
  kind: RoutineOperatorIncidentKind;
  routineId: string;
  /** For run_failed this is the latest opaque runRef. */
  occurrenceId: string | null;
  failedStage: string | null;
  /** For run_failed this is the closed run failure cause. */
  resultStatus: string | null;
  deliveryStatus: string | null;
  confirmedWrites: number;
  uncertainWrites: number;
  effectCategories: string[];
  scheduleState: string | null;
  nextRecoveryStep: string | null;
  attemptCount: number;
  revision: number;
  firstSeenAt: number;
  lastSeenAt: number;
  reportedAt: number | null;
  reportedRevision: number | null;
}

/** One occurrence's incident; every retry of it updates the same row. */
export interface RecordRoutineOperatorIncidentInput {
  kind: Exclude<RoutineOperatorIncidentKind, 'repeated_recoveries' | 'run_failed'>;
  routineId: string;
  occurrenceId: string;
  failedStage: string;
  resultStatus: string;
  deliveryStatus: string;
  confirmedWrites: number;
  uncertainWrites: number;
  effectCategories: string[];
  scheduleState: string;
  nextRecoveryStep: string;
  at: number;
}

export interface MarkRoutineOperatorIncidentReportedInput {
  incidentKey: string;
  /** The revision the report carried: a later change is reported again. */
  revision: number;
  at: number;
}

export interface ListRoutineRecoveryEventsInput {
  routineId?: string;
  occurrenceId?: string;
  since?: number;
  limit?: number;
}

/** The store's recovery methods, which load their side on first use (recovery-store.ts). */
export interface RoutineRecoveryStore {
  claimRunningObservation(input: ClaimRoutineObservationInput): Promise<RoutineObservationClaim>;
  renewRunningObservation(input: ClaimRoutineObservationInput): Promise<RoutineObservationClaim>;
  releaseRunningObservation(input: ReleaseRoutineObservationInput): Promise<void>;
  claimNoticeDelivery(input: ClaimRoutineNoticeDeliveryInput): Promise<'claimed' | 'superseded'>;
  recordNoticeDelivery(input: RecordRoutineNoticeDeliveryInput): Promise<RoutineRun>;
  resetUnpostedDelivery(input: ResetRoutineDeliveryInput): Promise<RoutineRun>;
  recordRecoveryEvent(input: RecordRoutineRecoveryEventInput): Promise<RecordedRoutineRecovery>;
  recordOperatorIncident(input: RecordRoutineOperatorIncidentInput): Promise<RoutineOperatorIncident>;
  listUnreportedOperatorIncidents(limit?: number): Promise<RoutineOperatorIncident[]>;
  markOperatorIncidentReported(input: MarkRoutineOperatorIncidentReportedInput): Promise<RoutineOperatorIncident | undefined>;
  listRecoveryEvents(input?: ListRoutineRecoveryEventsInput): Promise<RoutineRecoveryEvent[]>;
  /** Settle running occurrences past their recovery window that no heartbeat settled; returns how many. */
  settleExpiredRuns(at: number): Promise<number>;
}

/** Sent through the state store's `routinesRecovery`, not `routinesExecute`. */
export type RoutineRecoveryRpcRequest =
  | { kind: 'claim_running_observation'; input: ClaimRoutineObservationInput }
  | { kind: 'renew_running_observation'; input: ClaimRoutineObservationInput }
  | { kind: 'release_running_observation'; input: ReleaseRoutineObservationInput }
  | { kind: 'claim_notice_delivery'; input: ClaimRoutineNoticeDeliveryInput }
  | { kind: 'record_notice_delivery'; input: RecordRoutineNoticeDeliveryInput }
  | { kind: 'reset_unposted_delivery'; input: ResetRoutineDeliveryInput }
  | { kind: 'record_recovery_event'; input: RecordRoutineRecoveryEventInput }
  | { kind: 'record_operator_incident'; input: RecordRoutineOperatorIncidentInput }
  | { kind: 'list_unreported_operator_incidents'; limit: number }
  | { kind: 'mark_operator_incident_reported'; input: MarkRoutineOperatorIncidentReportedInput }
  | { kind: 'list_recovery_events'; input: ListRoutineRecoveryEventsInput }
  | { kind: 'settle_expired_runs'; at: number };

export type RoutineRecoveryRpcResponse =
  | { kind: 'observation'; outcome: RoutineObservationClaim }
  | { kind: 'released' }
  | { kind: 'notice_claim'; outcome: 'claimed' | 'superseded' }
  | { kind: 'run'; run: RoutineRun }
  | { kind: 'recovery_event'; event: RoutineRecoveryEvent; incident?: RoutineOperatorIncident }
  | { kind: 'operator_incident'; incident: RoutineOperatorIncident | null }
  | { kind: 'operator_incidents'; incidents: RoutineOperatorIncident[] }
  | { kind: 'recovery_events'; events: RoutineRecoveryEvent[] }
  | { kind: 'settled'; count: number };
