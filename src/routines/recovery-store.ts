/**
 * The routine store's recovery side: the one observer of a dispatched run,
 * the occurrence's one customer notice, a result delivery proven unposted,
 * and content-free recovery events and operator incidents. Loaded on first
 * use (cloudflare.ts routinesRecovery, RoutineStoreLogic).
 */
import { isOpaqueRoutineId } from './ids.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import { deliveryRecoveryDeadlineAt, SUBSCRIPTION_BUSY } from './recovery-window.ts';
import {
  emitRoutineOperatorIncidentTelemetry,
  isRoutineTime,
  readOperatorIncident,
  ROUTINE_CUSTOMER_BLOCKERS,
  rowToOperatorIncident,
  upsertOperatorIncident,
} from './operator-incidents.ts';
import type {
  ClaimRoutineNoticeDeliveryInput,
  ClaimRoutineObservationInput,
  ListRoutineRecoveryEventsInput,
  MarkRoutineOperatorIncidentReportedInput,
  RecordRoutineNoticeDeliveryInput,
  RecordRoutineOperatorIncidentInput,
  RecordRoutineRecoveryEventInput,
  RecordedRoutineRecovery,
  ReleaseRoutineObservationInput,
  ResetRoutineDeliveryInput,
  RoutineNoticeKind,
  RoutineObservationClaim,
  RoutineOperatorIncident,
  RoutineRecoveryEvent,
  RoutineRecoveryRpcRequest,
  RoutineRecoveryRpcResponse,
} from './recovery-types.ts';
import { routineOccurrenceRunKey } from './schedule-signal.ts';
import { planWritesOutsideLedgers, runLedgerKeys, runLedgerWrites } from './side-effect-ledgers.ts';
import { requireOrdinaryRun, type RoutineStoreLogic } from './store.ts';
import { RoutineStateError, type RoutineRun } from './types.ts';

type RecoveryStore = Pick<RoutineStoreLogic, 'db' | 'getRun'>;
type BackstopStore = Pick<RoutineStoreLogic, 'db' | 'getRun' | 'getRoutineOrTrigger' | 'transitionRun'>;

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const SLACK_TS = /^\d{1,20}\.\d{1,12}$/;
const NOTICE_KINDS = new Set<RoutineNoticeKind>(['missed', 'uncertain_delivery', 'blocked', 'uncertain_effect', 'task_failed', 'stopped']);
const STAGES = new Set(['access', 'memory_lease', 'delivery', 'readback', 'observation']);
const OUTCOMES = new Set(['deferred', 'reconciled', 'retried', 'recovered', 'failed']);
const INCIDENT_KINDS = new Set(['delivery_failed_after_recovery', 'platform_fault_paused', 'uncertain_external_effect']);
const DAY_MS = 24 * 60 * 60 * 1_000;

export function executeRecoveryRequest(store: BackstopStore, request: RoutineRecoveryRpcRequest, engineSchedules?: 1): RoutineRecoveryRpcResponse {
  if (engineSchedules !== 1 && 'input' in request && 'occurrenceId' in request.input && request.input.occurrenceId &&
      request.kind !== 'list_recovery_events') requireOrdinaryRun(store.db, request.input.occurrenceId);
  switch (request.kind) {
    case 'settle_expired_runs':
      return { kind: 'settled', count: settleExpiredRuns(store, request.at, engineSchedules === 1) };
    case 'claim_running_observation':
    case 'renew_running_observation':
      return { kind: 'observation', outcome: claimRunningObservation(store, request.input) };
    case 'release_running_observation':
      releaseRunningObservation(store, request.input);
      return { kind: 'released' };
    case 'claim_notice_delivery':
      return { kind: 'notice_claim', outcome: claimNoticeDelivery(store, request.input) };
    case 'record_notice_delivery':
      return { kind: 'run', run: recordNoticeDelivery(store, request.input) };
    case 'reset_unposted_delivery':
      return { kind: 'run', run: resetUnpostedDelivery(store, request.input) };
    case 'record_recovery_event': {
      const { event, incident } = recordRecoveryEvent(store, request.input);
      return { kind: 'recovery_event', event, ...(incident ? { incident } : {}) };
    }
    case 'record_operator_incident':
      return { kind: 'operator_incident', incident: recordOperatorIncident(store, request.input) };
    case 'list_unreported_operator_incidents':
      return { kind: 'operator_incidents', incidents: listUnreportedOperatorIncidents(store, request.limit) };
    case 'mark_operator_incident_reported':
      return { kind: 'operator_incident', incident: markOperatorIncidentReported(store, request.input) ?? null };
    case 'list_recovery_events':
      return { kind: 'recovery_events', events: listRecoveryEvents(store, request.input) };
  }
}

/**
 * Claim, or renew, the one heartbeat that reads a dispatched run. `held`
 * while another observer's lease is live; the same owner always renews.
 */
export function claimRunningObservation(store: RecoveryStore, input: ClaimRoutineObservationInput): RoutineObservationClaim {
  if (!isOpaqueRoutineId(input.occurrenceId) || !CODE_OWNER.test(input.owner) ||
      !Number.isSafeInteger(input.at) || !Number.isSafeInteger(input.leaseUntil) ||
      input.leaseUntil <= input.at || input.leaseUntil > input.at + ROUTINE_LIMITS.observationLeaseMs) {
    throw invalid('routine_observation_invalid', 'Routine observation claim is invalid.');
  }
  return store.db.transaction(() => {
    const run = required(store.getRun(input.occurrenceId));
    if (run.status !== 'running') return 'superseded';
    if (run.observationOwner && run.observationOwner !== input.owner && (run.observationLeaseUntil ?? 0) > input.at) {
      return 'held';
    }
    return store.db.run(
      `UPDATE routine_runs SET observation_owner = ?, observation_lease_until = ?
       WHERE id = ? AND status = 'running' AND json_extract(engine_run_json, '$.stopPending') IS NULL`,
      input.owner, input.leaseUntil, run.id,
    ).changes ? 'claimed' : 'superseded';
  });
}

export const renewRunningObservation = claimRunningObservation;

export function releaseRunningObservation(store: RecoveryStore, input: ReleaseRoutineObservationInput): void {
  if (!isOpaqueRoutineId(input.occurrenceId) || !CODE_OWNER.test(input.owner)) {
    throw invalid('routine_observation_invalid', 'Routine observation release is invalid.');
  }
  store.db.run(
    `UPDATE routine_runs SET observation_owner = NULL, observation_lease_until = NULL
     WHERE id = ? AND observation_owner = ?`,
    input.occurrenceId, input.owner,
  );
}

const CODE_OWNER = /^[A-Za-z0-9_:.-]{1,200}$/;

/**
 * Claim the occurrence's one notice. A run whose older build already posted
 * a notice through its result columns has it: a failed run that never
 * settled a result, or settled a failure, used those columns for its notice.
 */
export function claimNoticeDelivery(store: RecoveryStore, input: ClaimRoutineNoticeDeliveryInput): 'claimed' | 'superseded' {
  if (!isOpaqueRoutineId(input.occurrenceId) || !Number.isSafeInteger(input.at) ||
      !Number.isSafeInteger(input.leaseUntil) || input.leaseUntil <= input.at ||
      input.leaseUntil > input.at + ROUTINE_LIMITS.deliveryLeaseMs || !NOTICE_KINDS.has(input.kind)) {
    throw invalid('routine_delivery_invalid', 'Routine notice claim is invalid.');
  }
  return store.db.transaction(() => {
    const run = required(store.getRun(input.occurrenceId));
    if ((run.noticeDeliveryStatus ?? 'none') !== 'none') return 'superseded';
    if (run.status === 'failed' && run.deliveryStatus !== 'none' && run.flueAgentSettlement?.outcome !== 'completed') {
      return 'superseded';
    }
    store.db.run(
      `UPDATE routine_runs SET notice_delivery_status = 'leased', notice_delivery_lease_until = ?, notice_kind = ?
       WHERE id = ? AND notice_delivery_status = 'none'
         AND json_extract(engine_run_json, '$.stopPending') IS NULL
         AND (engine_run_json IS NULL OR status != 'skipped')`,
      input.leaseUntil, input.kind, run.id,
    );
    return store.getRun(run.id)?.noticeDeliveryStatus === 'leased' ? 'claimed' : 'superseded';
  });
}

export function recordNoticeDelivery(store: RecoveryStore, input: RecordRoutineNoticeDeliveryInput): RoutineRun {
  if (!isOpaqueRoutineId(input.occurrenceId) || !Number.isSafeInteger(input.at) ||
      !['delivered', 'unknown', 'failed'].includes(input.outcome) ||
      (input.channelId !== undefined && !isOpaqueRoutineId(input.channelId)) ||
      (input.messageTs !== undefined && !SLACK_TS.test(input.messageTs)) ||
      (input.outcome === 'delivered') !== Boolean(input.channelId && input.messageTs)) {
    throw invalid('routine_delivery_invalid', 'Routine notice result is invalid.');
  }
  return store.db.transaction(() => {
    const run = required(store.getRun(input.occurrenceId));
    if (run.noticeDeliveryStatus === input.outcome && run.noticeDeliveryMessageTs === (input.messageTs ?? null)) return run;
    if (run.noticeDeliveryStatus !== 'leased') {
      throw invalid('routine_delivery_superseded', 'Routine notice was superseded.');
    }
    store.db.run(
      `UPDATE routine_runs SET notice_delivery_status = ?,
         notice_delivery_lease_until = CASE WHEN ? = 'unknown' THEN notice_delivery_lease_until END,
         notice_delivery_channel_id = ?, notice_delivery_message_ts = ?
       WHERE id = ? AND notice_delivery_status = 'leased'`,
      input.outcome, input.outcome, input.channelId ?? null, input.messageTs ?? null, run.id,
    );
    return required(store.getRun(run.id));
  });
}

/**
 * Return a running result's delivery to `none` once its post is proven not to
 * have happened (read back absent, or refused before Slack took it), while it
 * has claims left. Only delivery is retried: the model and its tools never.
 */
export function resetUnpostedDelivery(store: RecoveryStore, input: ResetRoutineDeliveryInput): RoutineRun {
  if (!isOpaqueRoutineId(input.occurrenceId) || !Number.isSafeInteger(input.at)) {
    throw invalid('routine_delivery_invalid', 'Routine delivery reset is invalid.');
  }
  return store.db.transaction(() => {
    const run = required(store.getRun(input.occurrenceId));
    if (run.status === 'running' && run.deliveryStatus === 'none') return run;
    if (run.status !== 'running' || !['unknown', 'failed'].includes(run.deliveryStatus) ||
        (run.deliveryAttempts ?? 0) >= ROUTINE_LIMITS.maxDeliveryAttempts) {
      throw invalid('routine_delivery_superseded', 'Routine delivery cannot be retried.');
    }
    store.db.run(
      `UPDATE routine_runs SET delivery_status = 'none', delivery_lease_until = NULL,
         delivery_channel_id = NULL, delivery_message_ts = NULL, failure_class = NULL
       WHERE id = ? AND status = 'running' AND delivery_status IN ('unknown', 'failed')`,
      run.id,
    );
    return required(store.getRun(run.id));
  });
}

/**
 * Record one recovery step. A `recovered` occurrence that makes this routine's
 * third (ROUTINE_LIMITS.repeatedRecoveryThreshold) within a day also opens or
 * updates the routine's repeated-recoveries incident for that UTC day.
 */
export function recordRecoveryEvent(store: RecoveryStore, input: RecordRoutineRecoveryEventInput): RecordedRoutineRecovery {
  if (!isOpaqueRoutineId(input.occurrenceId) || !isOpaqueRoutineId(input.routineId) ||
      !STAGES.has(input.stage) || !OUTCOMES.has(input.outcome) || !CODE.test(input.reason) ||
      !isRoutineTime(input.at)) {
    throw invalid('routine_recovery_event_invalid', 'Routine recovery event is invalid.');
  }
  return store.db.transaction(() => {
    const id = `revt_${crypto.randomUUID().replaceAll('-', '')}`;
    store.db.run(
      `INSERT INTO routine_recovery_events (id, occurrence_id, routine_id, stage, reason, outcome, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, input.occurrenceId, input.routineId, input.stage, input.reason, input.outcome, input.at,
    );
    let incident: RoutineOperatorIncident | undefined;
    if (input.outcome === 'recovered') {
      const recovered = Number(store.db.get(
        `SELECT COUNT(DISTINCT occurrence_id) AS count FROM routine_recovery_events
         WHERE routine_id = ? AND outcome = 'recovered' AND created_at > ? AND created_at <= ?`,
        input.routineId, input.at - DAY_MS, input.at,
      )?.count ?? 0);
      if (recovered >= ROUTINE_LIMITS.repeatedRecoveryThreshold) {
        incident = upsertOperatorIncident(store.db, {
          incidentKey: `repeat:${input.routineId}:${new Date(input.at).toISOString().slice(0, 10)}`,
          kind: 'repeated_recoveries',
          routineId: input.routineId,
          occurrenceId: input.occurrenceId,
          failedStage: input.stage,
          resultStatus: null,
          deliveryStatus: null,
          confirmedWrites: 0,
          uncertainWrites: 0,
          effectCategories: [],
          scheduleState: null,
          nextRecoveryStep: 'investigate_recoveries',
          at: input.at,
        });
      }
    }
    const event: RoutineRecoveryEvent = {
      id, occurrenceId: input.occurrenceId, routineId: input.routineId,
      stage: input.stage, reason: input.reason, outcome: input.outcome, createdAt: input.at,
    };
    return incident ? { event, incident } : { event };
  });
}

export function recordOperatorIncident(store: RecoveryStore, input: RecordRoutineOperatorIncidentInput): RoutineOperatorIncident {
  if (!isOpaqueRoutineId(input.occurrenceId) || !isOpaqueRoutineId(input.routineId) || !INCIDENT_KINDS.has(input.kind)) {
    throw invalid('routine_incident_invalid', 'Routine operator incident is invalid.');
  }
  return store.db.transaction(() => upsertOperatorIncident(store.db, {
    incidentKey: `occ:${input.occurrenceId}`,
    kind: input.kind,
    routineId: input.routineId,
    occurrenceId: input.occurrenceId,
    failedStage: input.failedStage,
    resultStatus: input.resultStatus,
    deliveryStatus: input.deliveryStatus,
    confirmedWrites: input.confirmedWrites,
    uncertainWrites: input.uncertainWrites,
    effectCategories: input.effectCategories,
    scheduleState: input.scheduleState,
    nextRecoveryStep: input.nextRecoveryStep,
    at: input.at,
  }));
}

/** Incidents changed since they were last reported, oldest change first. */
export function listUnreportedOperatorIncidents(store: RecoveryStore, limit = 25): RoutineOperatorIncident[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw invalid('routine_incident_invalid', 'Routine operator incident query is invalid.');
  }
  return store.db.all(
    `SELECT * FROM routine_operator_incidents
     WHERE reported_revision IS NULL OR reported_revision < revision
     ORDER BY last_seen_at, incident_key LIMIT ?`,
    limit,
  ).map(rowToOperatorIncident);
}

export function markOperatorIncidentReported(
  store: RecoveryStore,
  input: MarkRoutineOperatorIncidentReportedInput,
): RoutineOperatorIncident | undefined {
  if (typeof input.incidentKey !== 'string' || input.incidentKey.length < 1 || input.incidentKey.length > 300 ||
      !Number.isSafeInteger(input.revision) || input.revision < 1 || !isRoutineTime(input.at)) {
    throw invalid('routine_incident_invalid', 'Routine operator incident report is invalid.');
  }
  store.db.run(
    `UPDATE routine_operator_incidents SET reported_at = ?, reported_revision = ?
     WHERE incident_key = ? AND revision >= ? AND (reported_revision IS NULL OR reported_revision < ?)`,
    input.at, input.revision, input.incidentKey, input.revision, input.revision,
  );
  return readOperatorIncident(store.db, input.incidentKey);
}

export function listRecoveryEvents(store: RecoveryStore, input: ListRoutineRecoveryEventsInput = {}): RoutineRecoveryEvent[] {
  const limit = input.limit ?? 100;
  if ((input.routineId !== undefined && !isOpaqueRoutineId(input.routineId)) ||
      (input.occurrenceId !== undefined && !isOpaqueRoutineId(input.occurrenceId)) ||
      (input.since !== undefined && !Number.isSafeInteger(input.since)) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw invalid('routine_recovery_event_invalid', 'Routine recovery event query is invalid.');
  }
  return store.db.all(
    `SELECT * FROM routine_recovery_events
     WHERE (? IS NULL OR routine_id = ?) AND (? IS NULL OR occurrence_id = ?) AND created_at >= ?
     ORDER BY created_at, rowid LIMIT ?`,
    input.routineId ?? null, input.routineId ?? null,
    input.occurrenceId ?? null, input.occurrenceId ?? null,
    input.since ?? 0, limit,
  ).map((row) => ({
    id: String(row.id),
    occurrenceId: String(row.occurrence_id),
    routineId: String(row.routine_id),
    stage: String(row.stage) as RoutineRecoveryEvent['stage'],
    reason: String(row.reason),
    outcome: String(row.outcome) as RoutineRecoveryEvent['outcome'],
    createdAt: Number(row.created_at),
  }));
}

/**
 * The heartbeat's backstop for running occurrences no observer settled. Each
 * waits until one delivery lease after its recovery window, so an observer
 * always gets the first chance to post its one notice. A saved result that
 * was delivered succeeds; otherwise the run fails without a notice, and,
 * unless the customer clears its cause, its operator incident (stored and
 * logged) says none was sent. Returns how many it settled.
 */
export function settleExpiredRuns(store: BackstopStore, at: number, engines = true): number {
  if (!Number.isSafeInteger(at)) throw invalid('routine_maintenance_invalid', 'Routine maintenance time is invalid.');
  const candidates = store.db.all(
    `SELECT id FROM routine_runs WHERE status = 'running' AND deadline_at + ? < ?
       ${engines ? '' : 'AND engine_run_json IS NULL'}
       AND json_extract(engine_run_json, '$.stopPending') IS NULL ORDER BY deadline_at, id LIMIT 100`,
    ROUTINE_LIMITS.deliveryLeaseMs, at,
  );
  let settled = 0;
  for (const row of candidates) {
    if (settleExpiredRun(store, String(row.id), at)) settled += 1;
  }
  return settled;
}

function settleExpiredRun(store: BackstopStore, occurrenceId: string, at: number): boolean {
  const run = store.getRun(occurrenceId);
  if (!run || run.status !== 'running' ||
      at < deliveryRecoveryDeadlineAt(run) + ROUTINE_LIMITS.deliveryLeaseMs) return false;
  const settlement = run.flueAgentSettlement;
  if (settlement?.outcome === 'completed' && run.deliveryStatus === 'delivered') {
    store.transitionRun({ occurrenceId, from: ['running'], to: 'succeeded', at });
    return true;
  }
  const refusal = !settlement && store.db.get(
    `SELECT json_extract(engine_run_json, '$.refusal.kind') AS kind FROM routine_runs
     WHERE id = ? AND json_extract(engine_run_json, '$.v') IN (1, 2)
       AND json_extract(engine_run_json, '$.refusal.v') = 1`, run.id)?.kind;
  // A settlement an older store saved keeps its summary only in its JSON.
  const effects = run.sideEffects ?? settlement?.sideEffects;
  const uncertain = settlement ? (effects?.uncertainWrites ?? 0) > 0 : refusal !== 'capacity' && unsettledWritesUncertain(store, run);
  const failure = settlement?.outcome === 'completed'
    ? { failureClass: 'delivery_unknown' as const, publicError: 'Chickpea finished this run but could not confirm its Slack post, and did not post it again.' }
    : settlement
      ? { failureClass: settlement.failureClass, publicError: settlement.publicError }
      : uncertain
        ? { failureClass: 'unknown_external_outcome' as const, publicError: 'The routine stopped after an external change Chickpea could not confirm.' }
        : refusal === 'capacity' ? SUBSCRIPTION_BUSY
        : refusal === 'plan_limit'
          ? { failureClass: 'spend_limited' as const, publicError: 'The routine could not complete safely.' }
          : { failureClass: 'deadline_exceeded' as const, publicError: 'The routine did not finish before its deadline.' };
  const failed = store.transitionRun({ occurrenceId, from: ['running'], to: 'failed', at, ...failure }, undefined, 'backstop');
  // A blocker the customer clears is not Chickpea's to investigate.
  if (ROUTINE_CUSTOMER_BLOCKERS.has(failure.failureClass)) return true;
  const incident = upsertOperatorIncident(store.db, {
    incidentKey: `occ:${run.id}`,
    kind: uncertain || failure.failureClass === 'unknown_external_outcome' ? 'uncertain_external_effect' : 'delivery_failed_after_recovery',
    routineId: run.routineId,
    occurrenceId: run.id,
    failedStage: settlement ? 'delivery' : 'execution',
    resultStatus: failure.failureClass,
    deliveryStatus: failed.deliveryStatus,
    confirmedWrites: effects?.confirmedWrites ?? 0,
    uncertainWrites: effects?.uncertainWrites ?? (uncertain ? 1 : 0),
    effectCategories: effects?.categories ?? [],
    scheduleState: store.getRoutineOrTrigger(run.routineId)?.state ?? 'deleted',
    nextRecoveryStep: 'notice_not_sent',
    at,
  });
  emitRoutineOperatorIncidentTelemetry(incident);
  return true;
}

/**
 * Whether an occurrence that never settled may have changed something: a
 * Slack write its ledgers hold as unconfirmed, or a write tool its plan
 * mounted outside them. A connector capability counts as a write here.
 */
export function unsettledWritesUncertain(store: BackstopStore, run: RoutineRun): boolean {
  const plan = (run.flueAgentEnvelope?.initialData as { runtimePlan?: unknown } | undefined)?.runtimePlan;
  if (planWritesOutsideLedgers(plan, () => true)) return true;
  if (!store.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'")) return false;
  const keys = runLedgerKeys(routineOccurrenceRunKey(run.id));
  const rows = new Map(store.db.all(
    'SELECT key, value FROM app_settings WHERE key IN (?, ?, ?)', keys.list, keys.groupDm, keys.channel,
  ).map((row) => [String(row.key), String(row.value)]));
  return runLedgerWrites({ list: rows.get(keys.list), groupDm: rows.get(keys.groupDm), channel: rows.get(keys.channel) })
    .some(({ state }) => state === 'uncertain');
}

function invalid(code: string, message: string): RoutineStateError {
  return new RoutineStateError(code, message);
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new RoutineStateError('routine_not_found', 'Routine occurrence was not found.');
  return value;
}
