/**
 * Operator incidents in the routine store: one row per occurrence that ended
 * on a platform fault or an uncertain external write, and one per routine and
 * UTC day of repeated recoveries or failures with the same cause.
 * Rows hold only ids, enum codes, counts and times.
 */
import type { RunFailureSignal } from '../observability/run-failure.ts';
import { runFailurePolicy } from '../observability/run-failure-policy.ts';
import { settlementFailureFacts } from '../slack/agent-failure-diagnostics.ts';
import type { StateDb } from '../state/state-db.ts';
import { isOpaqueRoutineId } from './ids.ts';
import type { RoutineOperatorIncident, RoutineOperatorIncidentKind } from './recovery-types.ts';
import type { RoutineStoreLogic } from './store.ts';
import type { RoutineDefinition, RoutineFailureClass, RoutineRun } from './types.ts';

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const INCIDENT_KEY = /^(occ:[A-Za-z0-9_-]{1,200}|(?:repeat:[A-Za-z0-9_-]{1,200}|failed:[A-Za-z0-9_-]{1,200}:[a-z][a-z0-9_]{0,63}):\d{4}-\d{2}-\d{2})$/;
/** The latest time a JavaScript Date holds; a later one throws in toISOString. */
export const MAX_ROUTINE_TIME_MS = 8_640_000_000_000_000;

/** Whether `at` is a time the store can keep and print. */
export function isRoutineTime(at: unknown): at is number {
  return Number.isSafeInteger(at) && (at as number) >= 0 && (at as number) <= MAX_ROUTINE_TIME_MS;
}

/**
 * Failures the customer clears (a revoked grant, connection or credential, an
 * unavailable destination, a spend limit). They open no operator incident.
 */
export const ROUTINE_CUSTOMER_BLOCKERS: ReadonlySet<RoutineFailureClass> = new Set<RoutineFailureClass>([
  'creator_ineligible', 'channel_ineligible', 'assignment_missing', 'access_denied', 'credential_unavailable',
  'channel_destination_unavailable', 'direct_thread_unavailable', 'spend_limited', 'capacity_limited',
]);

// The settlement also crosses RPC. Keep only the categories the tracker produces.
const EFFECTS = new Set(['slack_list', 'slack_channel', 'slack_group_dm', 'connector', 'mcp', 'unobserved', 'other']);

const PLATFORM_MISSES = new Set<RoutineFailureClass>([
  'deadline_exceeded', 'slack_rate_limited', 'delivery_unknown', 'internal_error',
  'workflow_interrupted', 'admission_unknown',
]);

/** The observer owns these incidents, including the failure that pauses a schedule. */
export function occurrenceIncidentKind(run: RoutineRun, routine?: RoutineDefinition) {
  const effects = run.sideEffects ?? run.flueAgentSettlement?.sideEffects;
  if (run.failureClass === 'unknown_external_outcome' || (effects?.uncertainWrites ?? 0) > 0) return 'uncertain_external_effect';
  if (run.failureClass && PLATFORM_MISSES.has(run.failureClass)) return 'delivery_failed_after_recovery';
  // A later pause while the observer posts its notice cannot add a second incident.
  if (routine?.state === 'paused' && (routine.pausedAt ?? 0) <= run.finishedAt!) return 'platform_fault_paused';
}

/** The backstop always reports its own failures. A store-only ending has no observer. */
export type IncidentOwner = 'store' | 'observer' | 'backstop';

/** Called once per committed ending. No RPC, observer retry or wait on the run path. */
export function queueFailureIncident(
  store: Pick<RoutineStoreLogic, 'db' | 'getRoutineOrTrigger'>,
  run: RoutineRun, signal: RunFailureSignal, owner: IncidentOwner,
) {
  const { cause, stage, runRef } = signal;
  if (owner === 'backstop' || !runFailurePolicy[cause].alert) return;
  if (run.status === 'skipped') {
    if (run.skipReason !== 'keyring_unavailable' && run.skipReason !== 'event_not_kept') return;
  } else if (run.status !== 'failed' || (run.failureClass && ROUTINE_CUSTOMER_BLOCKERS.has(run.failureClass))) return;
  queueMicrotask(() => {
    try {
      const routine = store.getRoutineOrTrigger(run.routineId);
      // Deleting a schedule ends its queued runs. Nothing went wrong.
      if (!routine || routine.deletedAt) return;
      if (owner === 'observer' && run.status === 'failed' && occurrenceIncidentKind(run, routine)) return;
      const at = run.finishedAt!;
      const day = new Date(at).toISOString().slice(0, 10);
      const effects = run.sideEffects ?? run.flueAgentSettlement?.sideEffects;
      const incident = upsertOperatorIncident(store.db, {
        incidentKey: `failed:${run.routineId}:${cause}:${day}`,
        kind: 'run_failed', routineId: run.routineId, occurrenceId: runRef,
        failedStage: stage, resultStatus: cause, deliveryStatus: run.deliveryStatus,
        confirmedWrites: effects?.confirmedWrites ?? 0, uncertainWrites: effects?.uncertainWrites ?? 0,
        effectCategories: effects?.categories.filter(c => EFFECTS.has(c)) ?? [],
        scheduleState: routine.state,
        nextRecoveryStep: null, at,
      });
      emitRoutineOperatorIncidentTelemetry(incident);
    } catch (error) {
      // The ending is already committed. An alert that was lost must still show.
      try {
        console.warn({ component: 'runtime', event: 'routine.operator_incident_lost', cause, stage, runRef,
          errorKind: settlementFailureFacts(error)[0]?.kind ?? 'unknown' });
      } catch { /* Logging cannot reach the run either. */ }
    }
  });
}

export interface OperatorIncidentFields {
  incidentKey: string;
  kind: RoutineOperatorIncidentKind;
  routineId: string;
  occurrenceId: string | null;
  failedStage: string | null;
  resultStatus: string | null;
  deliveryStatus: string | null;
  confirmedWrites: number;
  uncertainWrites: number;
  effectCategories: readonly string[];
  scheduleState: string | null;
  nextRecoveryStep: string | null;
  at: number;
}

/** Insert the incident, or count one more sighting of it; returns the row. */
export function upsertOperatorIncident(db: StateDb, fields: OperatorIncidentFields): RoutineOperatorIncident {
  const codes = [fields.failedStage, fields.resultStatus, fields.deliveryStatus, fields.scheduleState, fields.nextRecoveryStep];
  if (!INCIDENT_KEY.test(fields.incidentKey) || !isOpaqueRoutineId(fields.routineId) ||
      (fields.occurrenceId !== null && !isOpaqueRoutineId(fields.occurrenceId)) ||
      !CODE.test(fields.kind) || codes.some((code) => code !== null && !CODE.test(code)) ||
      !fields.effectCategories.every((category) => CODE.test(category)) ||
      ![fields.confirmedWrites, fields.uncertainWrites].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      !isRoutineTime(fields.at)) {
    throw new Error('Routine operator incident is invalid.');
  }
  db.run(
    `INSERT INTO routine_operator_incidents (
       incident_key, kind, routine_id, occurrence_id, failed_stage, result_status, delivery_status,
       confirmed_writes, uncertain_writes, effect_categories_json, schedule_state, next_recovery_step,
       attempt_count, revision, first_seen_at, last_seen_at, reported_at, reported_revision
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, NULL, NULL)
     ON CONFLICT(incident_key) DO UPDATE SET
       kind = excluded.kind, failed_stage = excluded.failed_stage, result_status = excluded.result_status,
       delivery_status = excluded.delivery_status, confirmed_writes = excluded.confirmed_writes,
       uncertain_writes = excluded.uncertain_writes, effect_categories_json = excluded.effect_categories_json,
       schedule_state = excluded.schedule_state, next_recovery_step = excluded.next_recovery_step,
       occurrence_id = CASE WHEN excluded.kind = 'run_failed' THEN excluded.occurrence_id ELSE occurrence_id END,
       attempt_count = attempt_count + 1, last_seen_at = excluded.last_seen_at,
       revision = revision + CASE WHEN excluded.kind <> 'run_failed' OR attempt_count + 1 IN (3, 10) THEN 1 ELSE 0 END`,
    fields.incidentKey, fields.kind, fields.routineId, fields.occurrenceId, fields.failedStage,
    fields.resultStatus, fields.deliveryStatus, fields.confirmedWrites, fields.uncertainWrites,
    JSON.stringify([...new Set(fields.effectCategories)].sort()), fields.scheduleState, fields.nextRecoveryStep,
    fields.at, fields.at,
  );
  return readOperatorIncident(db, fields.incidentKey)!;
}

export function readOperatorIncident(db: StateDb, incidentKey: string): RoutineOperatorIncident | undefined {
  const row = db.get('SELECT * FROM routine_operator_incidents WHERE incident_key = ?', incidentKey);
  return row ? rowToOperatorIncident(row) : undefined;
}

export function rowToOperatorIncident(row: Record<string, unknown>): RoutineOperatorIncident {
  const text = (value: unknown) => value === null || value === undefined ? null : String(value);
  const count = (value: unknown) => value === null || value === undefined ? null : Number(value);
  let categories: string[] = [];
  try {
    const parsed: unknown = JSON.parse(String(row.effect_categories_json ?? '[]'));
    if (Array.isArray(parsed)) categories = parsed.filter((value): value is string => typeof value === 'string');
  } catch {}
  return {
    incidentKey: String(row.incident_key),
    kind: String(row.kind) as RoutineOperatorIncidentKind,
    routineId: String(row.routine_id),
    occurrenceId: text(row.occurrence_id),
    failedStage: text(row.failed_stage),
    resultStatus: text(row.result_status),
    deliveryStatus: text(row.delivery_status),
    confirmedWrites: Number(row.confirmed_writes),
    uncertainWrites: Number(row.uncertain_writes),
    effectCategories: categories,
    scheduleState: text(row.schedule_state),
    nextRecoveryStep: text(row.next_recovery_step),
    attemptCount: Number(row.attempt_count),
    revision: Number(row.revision),
    firstSeenAt: Number(row.first_seen_at),
    lastSeenAt: Number(row.last_seen_at),
    reportedAt: count(row.reported_at),
    reportedRevision: count(row.reported_revision),
  };
}

/**
 * One body-free operator incident, logged as an error so a Workers deployment's
 * error view shows it even where no operator webhook drains the store.
 */
export function emitRoutineOperatorIncidentTelemetry(
  incident: RoutineOperatorIncident,
  sink: Pick<Console, 'error'> = console,
): void {
  try {
    sink.error({
      component: 'routines',
      event: 'routine.operator_incident',
      incidentKey: incident.incidentKey,
      kind: incident.kind,
      routineId: incident.routineId,
      occurrenceId: incident.occurrenceId,
      failedStage: incident.failedStage,
      resultStatus: incident.resultStatus,
      deliveryStatus: incident.deliveryStatus,
      confirmedWrites: incident.confirmedWrites,
      uncertainWrites: incident.uncertainWrites,
      effectCategories: incident.effectCategories,
      scheduleState: incident.scheduleState,
      nextRecoveryStep: incident.nextRecoveryStep,
      attemptCount: incident.attemptCount,
      revision: incident.revision,
    });
  } catch {
    // Observability is best effort and must never change scheduling behavior.
  }
}
