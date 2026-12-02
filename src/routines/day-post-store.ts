/**
 * The routine store's side of a report date's posts: listed, settled from
 * what a later run read back, or released with nothing posted. Loaded on
 * first use (cloudflare.ts routinesDayPost, RoutineStoreLogic).
 */
import type {
  ListRoutineReportDateDeliveriesInput,
  ReconcileRoutineDeliveryInput,
  ReleaseRoutineDeliveryInput,
  RoutineDayPostRpcRequest,
  RoutineDayPostRpcResponse,
  RoutineReportDateDelivery,
} from './day-post-types.ts';
import { isOpaqueRoutineId } from './ids.ts';
import { isReportDay, type RoutineStoreLogic } from './store.ts';
import { RoutineStateError, type RoutineRun } from './types.ts';

type DayPostStore = Pick<RoutineStoreLogic, 'db' | 'getRun' | 'appendRunAudit'>;

export function executeDayPostRequest(store: DayPostStore, request: RoutineDayPostRpcRequest): RoutineDayPostRpcResponse {
  switch (request.kind) {
    case 'list_report_date_deliveries':
      return { kind: 'report_date_deliveries', deliveries: listReportDateDeliveries(store, request.input) };
    case 'reconcile_delivery':
      return { kind: 'run', run: reconcileDelivery(store, request.input) };
    case 'release_delivery':
      return { kind: 'run', run: releaseDelivery(store, request.input) };
  }
}

/**
 * The results posted to `channelId` on the report day, and result attempts
 * whose outcome is unknown, in run order. A result comes from a completed
 * settlement, and a failed run's only when it failed over that result's
 * post: one that failed before posting it posted only its notice.
 */
export function listReportDateDeliveries(
  store: DayPostStore,
  input: ListRoutineReportDateDeliveriesInput,
): RoutineReportDateDelivery[] {
  if (!isOpaqueRoutineId(input.routineId) || !isOpaqueRoutineId(input.channelId) || !isReportDay(input.day)) {
    throw invalid('routine_delivery_invalid', 'Routine delivery query is invalid.');
  }
  return store.db.all(
    `SELECT id, trigger_source, scheduled_for, delivery_status, delivery_message_ts, delivery_lease_until, change_key_hash
     FROM routine_runs
     WHERE routine_id = ? AND scheduled_for >= ? AND scheduled_for < ?
       AND ((delivery_status = 'delivered' AND delivery_channel_id = ?) OR delivery_status = 'unknown')
       AND json_extract(flue_agent_settlement_json, '$.outcome') = 'completed'
       AND (status != 'failed' OR failure_class IN ('delivery_unknown', 'unknown_external_outcome'))
     ORDER BY queued_at, id`,
    input.routineId, input.day.from, input.day.to, input.channelId,
  ).map((row) => ({
    runId: String(row.id),
    triggerSource: String(row.trigger_source) as RoutineReportDateDelivery['triggerSource'],
    scheduledFor: Number(row.scheduled_for),
    deliveryStatus: row.delivery_status === 'delivered' ? 'delivered' : 'unknown',
    deliveryMessageTs: row.delivery_message_ts === null ? null : String(row.delivery_message_ts),
    deliveryLeaseUntil: row.delivery_lease_until === null ? null : Number(row.delivery_lease_until),
    changeKeyHash: row.change_key_hash === null ? null : String(row.change_key_hash),
  }));
}

/** Settle an `unknown` attempt from what a later run read back in Slack. */
export function reconcileDelivery(store: DayPostStore, input: ReconcileRoutineDeliveryInput): RoutineRun {
  if (
    !isOpaqueRoutineId(input.occurrenceId) ||
    !Number.isSafeInteger(input.at) ||
    !['delivered', 'failed'].includes(input.outcome) ||
    (input.outcome === 'delivered') !== Boolean(input.channelId && input.messageTs) ||
    (input.channelId !== undefined && !isOpaqueRoutineId(input.channelId)) ||
    (input.messageTs !== undefined && !/^\d{1,20}\.\d{1,12}$/.test(input.messageTs))
  ) {
    throw invalid('routine_delivery_invalid', 'Routine delivery result is invalid.');
  }
  return store.db.transaction(() => {
    const run = required(store.getRun(input.occurrenceId), 'Routine occurrence was not found.');
    if (run.deliveryStatus === input.outcome && run.deliveryMessageTs === (input.messageTs ?? null)) return run;
    if (run.deliveryStatus !== 'unknown') {
      throw invalid('routine_delivery_superseded', 'Routine delivery was superseded.');
    }
    store.db.run(
      `UPDATE routine_runs SET delivery_status = ?, delivery_lease_until = NULL,
         delivery_channel_id = COALESCE(?, delivery_channel_id), delivery_message_ts = ?
       WHERE id = ? AND delivery_status = 'unknown'`,
      input.outcome,
      input.channelId ?? null,
      input.messageTs ?? null,
      run.id,
    );
    // As a delivery does, unless a run after it has delivered since.
    if (input.outcome === 'delivered' && run.changeKeyHash) {
      store.db.run(
        `UPDATE routines SET last_change_key_hash = ? WHERE id = ? AND deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM routine_runs WHERE routine_id = ? AND scheduled_for >= ?
               AND queued_at > ? AND delivery_status = 'delivered')`,
        run.changeKeyHash, run.routineId, run.routineId, run.scheduledFor, run.queuedAt,
      );
    }
    const updated = required(store.getRun(run.id), 'Routine occurrence was not readable after delivery.');
    store.appendRunAudit(
      'routine.delivery_reconciled',
      updated,
      `routine:delivery:${run.id}:reconciled`,
      input.at,
      input.outcome,
    );
    return updated;
  });
}

/** End a claim with nothing posted, as for a same-day result that changed nothing. */
export function releaseDelivery(store: DayPostStore, input: ReleaseRoutineDeliveryInput): RoutineRun {
  if (!isOpaqueRoutineId(input.occurrenceId)) {
    throw invalid('routine_delivery_invalid', 'Routine delivery release is invalid.');
  }
  return store.db.transaction(() => {
    const run = required(store.getRun(input.occurrenceId), 'Routine occurrence was not found.');
    if (run.deliveryStatus === 'none') return run;
    if (run.deliveryStatus !== 'leased') {
      throw invalid('routine_delivery_superseded', 'Routine delivery was superseded.');
    }
    store.db.run(
      `UPDATE routine_runs SET delivery_status = 'none', delivery_lease_until = NULL
       WHERE id = ? AND delivery_status = 'leased'`,
      run.id,
    );
    return required(store.getRun(run.id), 'Routine occurrence was not readable after release.');
  });
}

function invalid(code: string, message: string): RoutineStateError {
  return new RoutineStateError(code, message);
}

function required<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message);
  return value;
}
