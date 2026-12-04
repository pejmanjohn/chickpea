/**
 * Operator incidents in the routine store: one row per occurrence that ended
 * on a platform fault or an uncertain external write, and one per routine and
 * UTC day of repeated recoveries. Rows hold ids, enum codes, counts and times;
 * never a message, prompt, task, name or tool payload.
 */
import type { StateDb } from '../state/state-db.ts';
import type { RoutineOperatorIncident, RoutineOperatorIncidentKind } from './recovery-types.ts';

const CODE = /^[a-z][a-z0-9_]{0,63}$/;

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
  if (!CODE.test(fields.kind) || codes.some((code) => code !== null && !CODE.test(code)) ||
      !fields.effectCategories.every((category) => CODE.test(category)) ||
      ![fields.confirmedWrites, fields.uncertainWrites, fields.at].every((value) => Number.isSafeInteger(value) && value >= 0)) {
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
       attempt_count = attempt_count + 1, revision = revision + 1, last_seen_at = excluded.last_seen_at`,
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
