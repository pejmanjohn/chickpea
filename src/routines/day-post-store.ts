/**
 * The routine store's side of a report date's posts: listed, settled from
 * what a later run read back, or released with nothing posted. Loaded on
 * first use (cloudflare.ts routinesDayPost, RoutineStoreLogic).
 */
import type {
  ListRoutineReportDateDeliveriesInput,
  ReconcileRoutineDeliveryInput,
  RecordRoutineDeliveryPostInput,
  ReleaseRoutineDeliveryInput,
  RoutineDayPostRpcRequest,
  RoutineDayPostRpcResponse,
  RoutineReportDateDelivery,
} from './day-post-types.ts';
import { isOpaqueRoutineId } from './ids.ts';
import { isReportDay, keepSubjectThread, requireOrdinaryRun, type RoutineStoreLogic } from './store.ts';
import { routinePostCount, RoutineStateError, type RoutineDeliveryPosts, type RoutineRun } from './types.ts';

type DayPostStore = Pick<RoutineStoreLogic, 'db' | 'getRun' | 'appendRunAudit'>;

export function executeDayPostRequest(store: DayPostStore, request: RoutineDayPostRpcRequest, engineSchedules?: 1): RoutineDayPostRpcResponse {
  if (engineSchedules !== 1 && 'occurrenceId' in request.input) requireOrdinaryRun(store.db, request.input.occurrenceId);
  switch (request.kind) {
    case 'list_report_date_deliveries':
      return { kind: 'report_date_deliveries', deliveries: listReportDateDeliveries(store, request.input) };
    case 'reconcile_delivery':
      return { kind: 'run', run: reconcileDelivery(store, request.input) };
    case 'release_delivery':
      return { kind: 'run', run: releaseDelivery(store, request.input) };
    case 'record_delivery_post':
      return { kind: 'run', run: recordDeliveryPost(store, request.input) };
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
    `SELECT id, trigger_source, scheduled_for, delivery_status, delivery_message_ts, delivery_lease_until, change_key_hash,
       delivery_posts_json, json_array_length(flue_agent_settlement_json, '$.result.moreMessages') AS more_posts
     FROM routine_runs
     WHERE routine_id = ? AND scheduled_for >= ? AND scheduled_for < ?
       AND ((delivery_status = 'delivered' AND delivery_channel_id = ?) OR delivery_status = 'unknown'
         OR delivery_posts_json IS NOT NULL)
       AND json_extract(flue_agent_settlement_json, '$.outcome') = 'completed'
       AND (status != 'failed' OR failure_class IN ('delivery_unknown', 'unknown_external_outcome')
         OR delivery_posts_json IS NOT NULL)
     ORDER BY queued_at, id`,
    input.routineId, input.day.from, input.day.to, input.channelId,
  ).flatMap((row) => {
    // A run with several posts is the day's post once its first is in Slack, whatever its later posts are doing.
    const posts = row.delivery_posts_json ? JSON.parse(String(row.delivery_posts_json)) as RoutineDeliveryPosts : undefined;
    if (posts && posts.channelId !== input.channelId) return [];
    const first = posts?.posted[0];
    // Until all its posts are in Slack, its result is not the day's latest: a run that repeats it still posts.
    const partial = posts !== undefined && posts.posted.length < 1 + Number(row.more_posts ?? 0);
    return [{
      runId: String(row.id),
      triggerSource: String(row.trigger_source) as RoutineReportDateDelivery['triggerSource'],
      scheduledFor: Number(row.scheduled_for),
      deliveryStatus: row.delivery_status === 'delivered' || first ? 'delivered' as const : 'unknown' as const,
      deliveryMessageTs: row.delivery_message_ts === null ? first ?? null : String(row.delivery_message_ts),
      deliveryLeaseUntil: row.delivery_lease_until === null ? null : Number(row.delivery_lease_until),
      changeKeyHash: row.change_key_hash === null || partial ? null : String(row.change_key_hash),
      ...(partial ? { partial: true as const } : {}),
    }];
  });
}

/** Settle an `unknown` attempt from what a later run read back in Slack. */
export function reconcileDelivery(store: DayPostStore, input: ReconcileRoutineDeliveryInput): RoutineRun {
  if (
    !isOpaqueRoutineId(input.occurrenceId) ||
    !Number.isSafeInteger(input.at) ||
    !['delivered', 'failed'].includes(input.outcome) ||
    (input.outcome === 'delivered') !== Boolean(input.channelId && input.messageTs) ||
    (input.channelId !== undefined && !isOpaqueRoutineId(input.channelId)) ||
    (input.messageTs !== undefined && !SLACK_TS.test(input.messageTs)) ||
    (input.threadTs !== undefined && !SLACK_TS.test(input.threadTs))
  ) {
    throw invalid('routine_delivery_invalid', 'Routine delivery result is invalid.');
  }
  return store.db.transaction(() => {
    const run = required(store.getRun(input.occurrenceId), 'Routine occurrence was not found.');
    if (input.outcome === 'delivered' && routinePostCount(run) > 1) {
      // A read back repeated after another attempt settled the same post changes nothing.
      if (run.deliveryPosts?.posted.includes(input.messageTs!)) return run;
      if (run.deliveryStatus !== 'unknown') throw invalid('routine_delivery_superseded', 'Routine delivery was superseded.');
      return appendDeliveryPost(store, run, {
        at: input.at, index: run.deliveryPosts?.posted.length ?? 0, channelId: input.channelId!, messageTs: input.messageTs!,
        ...(input.threadTs ? { threadTs: input.threadTs } : {}),
      });
    }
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
    if (input.outcome === 'delivered') keepSubjectThread(store.db, run, input.messageTs!, input.threadTs);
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

/** A run with several posts records each one Slack confirmed while it holds its delivery claim. */
export function recordDeliveryPost(store: DayPostStore, input: RecordRoutineDeliveryPostInput): RoutineRun {
  if (
    !isOpaqueRoutineId(input.occurrenceId) || !Number.isSafeInteger(input.at) ||
    !Number.isSafeInteger(input.index) || input.index < 0 ||
    !isOpaqueRoutineId(input.channelId) || !SLACK_TS.test(input.messageTs) ||
    (input.threadTs !== undefined && !SLACK_TS.test(input.threadTs)) ||
    (input.changeKeyHash !== null && !/^[a-f0-9]{64}$/.test(input.changeKeyHash))
  ) {
    throw invalid('routine_delivery_invalid', 'Routine delivery post is invalid.');
  }
  return store.db.transaction(() => {
    const run = required(store.getRun(input.occurrenceId), 'Routine occurrence was not found.');
    if (run.deliveryStatus === 'unknown') throw invalid('routine_delivery_superseded', 'Routine delivery was superseded.');
    return appendDeliveryPost(store, run, input);
  });
}

/**
 * Adds a post Slack confirmed to its run's posts: one posted under the
 * claim (`leased`), or the post in doubt that a read back found (`unknown`).
 * The last makes the run delivered, as one post does. A found post with more
 * to come returns the delivery to `none`, so the run claims again and posts
 * the rest; a run no longer running posts no more, so it ends delivered.
 * Only a run with every post in Slack keeps its change key. Each post
 * starts its own count of delivery attempts: under the claim, that claim is
 * the next post's first.
 */
function appendDeliveryPost(
  store: DayPostStore,
  run: RoutineRun,
  input: Omit<RecordRoutineDeliveryPostInput, 'occurrenceId' | 'changeKeyHash'> & { changeKeyHash?: string | null },
): RoutineRun {
  const total = routinePostCount(run);
  const posts: RoutineDeliveryPosts = run.deliveryPosts ??
    { channelId: input.channelId, ...(input.threadTs ? { threadTs: input.threadTs } : {}), posted: [] };
  if (posts.posted[input.index] === input.messageTs) return run;
  if (
    total < 2 || posts.posted.length !== input.index || input.index >= total ||
    posts.posted.includes(input.messageTs) || posts.channelId !== input.channelId ||
    !['running', 'failed'].includes(run.status) ||
    (run.deliveryStatus !== 'leased' && run.deliveryStatus !== 'unknown')
  ) {
    throw invalid('routine_delivery_superseded', 'Routine delivery was superseded.');
  }
  const posted = [...posts.posted, input.messageTs];
  const found = run.deliveryStatus === 'unknown';
  const complete = posted.length === total;
  const status = complete || (found && run.status !== 'running') ? 'delivered' : found ? 'none' : 'leased';
  const changeKeyHash = !complete ? null : input.changeKeyHash ??
    (run.flueAgentSettlement?.outcome === 'completed' ? run.flueAgentSettlement.result.changeKeyHash : null);
  store.db.run(
    `UPDATE routine_runs SET delivery_posts_json = ?, delivery_status = ?,
       delivery_lease_until = CASE WHEN ? = 'leased' THEN delivery_lease_until END,
       delivery_attempts = CASE WHEN ? = 'leased' THEN 1 ELSE 0 END,
       delivery_channel_id = ?, delivery_message_ts = ?,
       failure_class = CASE WHEN ? = 'none' AND status = 'running' THEN NULL ELSE failure_class END,
       change_key_hash = COALESCE(?, change_key_hash)
     WHERE id = ? AND delivery_status = ?`,
    JSON.stringify({ ...posts, posted }),
    status,
    status,
    status,
    posts.channelId,
    status === 'delivered' ? posted[0]! : null,
    status,
    changeKeyHash,
    run.id,
    run.deliveryStatus,
  );
  if (input.index === 0) keepSubjectThread(store.db, run, input.messageTs, input.threadTs);
  if (changeKeyHash) {
    store.db.run(
      `UPDATE routines SET last_change_key_hash = ? WHERE id = ? AND deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM routine_runs WHERE routine_id = ? AND scheduled_for >= ?
             AND queued_at > ? AND delivery_status = 'delivered')`,
      changeKeyHash, run.routineId, run.routineId, run.scheduledFor, run.queuedAt,
    );
  }
  const updated = required(store.getRun(run.id), 'Routine occurrence was not readable after delivery.');
  if (found) {
    store.appendRunAudit('routine.delivery_reconciled', updated, `routine:delivery:${run.id}:reconciled:${posted.length}`,
      input.at, 'delivered');
  } else if (status === 'delivered') {
    store.appendRunAudit('routine.delivery_delivered', updated, `routine:delivery:${run.id}:delivered`, input.at);
  }
  return updated;
}

/** End a claim with nothing posted, as for a same-day result that changed nothing. */
export function releaseDelivery(store: DayPostStore, input: ReleaseRoutineDeliveryInput): RoutineRun {
  if (!isOpaqueRoutineId(input.occurrenceId) || (input.leaseUntil !== undefined && !Number.isSafeInteger(input.leaseUntil))) {
    throw invalid('routine_delivery_invalid', 'Routine delivery release is invalid.');
  }
  return store.db.transaction(() => {
    const run = required(store.getRun(input.occurrenceId), 'Routine occurrence was not found.');
    if (run.deliveryStatus === 'none') return run;
    if (run.deliveryStatus !== 'leased') {
      throw invalid('routine_delivery_superseded', 'Routine delivery was superseded.');
    }
    if (input.leaseUntil !== undefined && run.deliveryLeaseUntil !== input.leaseUntil) return run;
    store.db.run(
      `UPDATE routine_runs SET delivery_status = 'none', delivery_lease_until = NULL
       WHERE id = ? AND delivery_status = 'leased'`,
      run.id,
    );
    return required(store.getRun(run.id), 'Routine occurrence was not readable after release.');
  });
}

const SLACK_TS = /^\d{1,20}\.\d{1,12}$/;

function invalid(code: string, message: string): RoutineStateError {
  return new RoutineStateError(code, message);
}

function required<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message);
  return value;
}
