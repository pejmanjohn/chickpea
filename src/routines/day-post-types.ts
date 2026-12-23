/** The routine store's shapes for one report date's posts, imported only as types so Worker startup never loads them. */
import type { RoutineRun } from './types.ts';

/** `busy`: another run of the routine on the same report date holds a delivery lease. */
export type RoutineDeliveryClaim = 'claimed' | 'superseded' | 'busy';

/** A report date's local day in its schedule's time zone, as UTC ms `[from, to)`. */
export interface RoutineReportDay {
  from: number;
  to: number;
}

export interface ListRoutineReportDateDeliveriesInput {
  routineId: string;
  channelId: string;
  day: RoutineReportDay;
}

/** A result a run of the report date posted, or may have posted. */
export interface RoutineReportDateDelivery {
  runId: string;
  triggerSource: 'schedule' | 'once' | 'run_now' | 'event';
  scheduledFor: number;
  deliveryStatus: 'delivered' | 'unknown';
  deliveryMessageTs: string | null;
  /** On an `unknown` attempt, its lease's end: its claim was one lease before. */
  deliveryLeaseUntil: number | null;
  changeKeyHash: string | null;
  /** A run with several posts that has not posted them all: no later result matches it. */
  partial?: true;
}

/**
 * What a run read back in Slack for an `unknown` attempt. Found on a run
 * with several posts, it is that run's post in doubt, which `messageTs` adds
 * to its posts (recordDeliveryPost).
 */
export interface ReconcileRoutineDeliveryInput {
  occurrenceId: string;
  at: number;
  outcome: 'delivered' | 'failed';
  channelId?: string;
  messageTs?: string;
  /** The thread it was found in, for a first post that replied in one. */
  threadTs?: string;
}

/** One post of a run with several, as Slack confirmed it under the run's delivery claim. */
export interface RecordRoutineDeliveryPostInput {
  occurrenceId: string;
  at: number;
  /** Its place among the run's posts, from 0: a write repeated after a lost answer changes nothing. */
  index: number;
  channelId: string;
  messageTs: string;
  /** The thread the run's first post went in, sent with that post. */
  threadTs?: string;
  changeKeyHash: string | null;
}

export interface ReleaseRoutineDeliveryInput {
  occurrenceId: string;
  /**
   * The lease of the claim giving itself back, so an attempt that outlived
   * it never releases a later attempt's claim. Absent, the current claim is
   * released; an older store ignores it and does the same.
   */
  leaseUntil?: number;
}

/** The store's report-date methods, which load their side on first use (day-post-store.ts). */
export interface RoutineDayPostStore {
  listReportDateDeliveries(input: ListRoutineReportDateDeliveriesInput): Promise<RoutineReportDateDelivery[]>;
  reconcileDelivery(input: ReconcileRoutineDeliveryInput): Promise<RoutineRun>;
  releaseDelivery(input: ReleaseRoutineDeliveryInput): Promise<RoutineRun>;
  recordDeliveryPost(input: RecordRoutineDeliveryPostInput): Promise<RoutineRun>;
}

/** Sent through the state store's `routinesDayPost`, not `routinesExecute`. */
export type RoutineDayPostRpcRequest =
  | { kind: 'list_report_date_deliveries'; input: ListRoutineReportDateDeliveriesInput }
  | { kind: 'reconcile_delivery'; input: ReconcileRoutineDeliveryInput }
  | { kind: 'release_delivery'; input: ReleaseRoutineDeliveryInput }
  | { kind: 'record_delivery_post'; input: RecordRoutineDeliveryPostInput };

export type RoutineDayPostRpcResponse =
  | { kind: 'report_date_deliveries'; deliveries: RoutineReportDateDelivery[] }
  | { kind: 'run'; run: RoutineRun };
