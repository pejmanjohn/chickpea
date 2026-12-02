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
  triggerSource: 'schedule' | 'once' | 'run_now';
  scheduledFor: number;
  deliveryStatus: 'delivered' | 'unknown';
  deliveryMessageTs: string | null;
  /** On an `unknown` attempt, its lease's end: its claim was one lease before. */
  deliveryLeaseUntil: number | null;
  changeKeyHash: string | null;
}

/** What a later run read back in Slack for an `unknown` attempt. */
export interface ReconcileRoutineDeliveryInput {
  occurrenceId: string;
  at: number;
  outcome: 'delivered' | 'failed';
  channelId?: string;
  messageTs?: string;
}

export interface ReleaseRoutineDeliveryInput {
  occurrenceId: string;
}

/** The store's report-date methods, which load their side on first use (day-post-store.ts). */
export interface RoutineDayPostStore {
  listReportDateDeliveries(input: ListRoutineReportDateDeliveriesInput): Promise<RoutineReportDateDelivery[]>;
  reconcileDelivery(input: ReconcileRoutineDeliveryInput): Promise<RoutineRun>;
  releaseDelivery(input: ReleaseRoutineDeliveryInput): Promise<RoutineRun>;
}

/** Sent through the state store's `routinesDayPost`, not `routinesExecute`. */
export type RoutineDayPostRpcRequest =
  | { kind: 'list_report_date_deliveries'; input: ListRoutineReportDateDeliveriesInput }
  | { kind: 'reconcile_delivery'; input: ReconcileRoutineDeliveryInput }
  | { kind: 'release_delivery'; input: ReleaseRoutineDeliveryInput };

export type RoutineDayPostRpcResponse =
  | { kind: 'report_date_deliveries'; deliveries: RoutineReportDateDelivery[] }
  | { kind: 'run'; run: RoutineRun };
