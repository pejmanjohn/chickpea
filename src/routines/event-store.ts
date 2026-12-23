/**
 * The event inbox: what a request may leave, and how the heartbeat turns it
 * into runs. Loaded on first use (cloudflare.ts routinesEvents,
 * RoutineStoreLogic).
 */
import type {
  EnqueueEventOutcome,
  EnqueueRoutineEventInput,
  EventClaim,
  RoutineEventContent,
  RoutineEventRpcRequest,
  RoutineEventRpcResponse,
} from './event-types.ts';
import { hashRoutineValue, isOpaqueRoutineId } from './ids.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import { definitionHash, isOccurrenceCapacityError, type RoutineStoreLogic } from './store.ts';
import { RoutineStateError, type RoutineDefinition, type RoutineRun } from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1_000;
/** What an event run's envelope keeps in place of its prompt once the event's text is deleted. */
const DELETED_PROMPT = 'The event text was deleted.';

export function executeEventRequest(store: RoutineStoreLogic, request: RoutineEventRpcRequest): RoutineEventRpcResponse {
  switch (request.kind) {
    case 'enqueue_event': return { kind: 'enqueued', outcome: enqueueEvent(store, request.input) };
    case 'claim_due_events': return { kind: 'claimed_events', claim: claimDueEvents(store, request.now) };
    case 'get_occurrence_events': return { kind: 'occurrence_events', events: occurrenceEvents(store, request.occurrenceId) };
  }
}

export function enqueueEvent(store: RoutineStoreLogic, input: EnqueueRoutineEventInput): EnqueueEventOutcome {
  if (!isOpaqueRoutineId(input.routineId) || !Number.isSafeInteger(input.receivedAt) ||
      !bounded(input.dedupeKey, 200) || !bounded(input.eventType, 200) ||
      (input.correlationHash !== undefined && !/^[a-f0-9]{64}$/.test(input.correlationHash)) ||
      new TextEncoder().encode(input.body).byteLength > ROUTINE_LIMITS.maxEventBodyBytes) {
    throw new RoutineStateError('routine_event_invalid', 'The event cannot be kept.');
  }
  const { db } = store;
  return db.transaction(() => {
    const routine = store.getRoutineOrTrigger(input.routineId);
    if (!routine || routine.deletedAt !== null || routine.triggerKind !== 'event' || routine.state !== 'active') return 'inactive';
    if (db.get('SELECT 1 FROM routine_events WHERE routine_id = ? AND dedupe_key = ?', routine.id, input.dedupeKey)) return 'duplicate';
    const waiting = Number(db.get(
      "SELECT COUNT(*) AS count FROM routine_events WHERE routine_id = ? AND status = 'pending'", routine.id)?.count ?? 0);
    if (waiting >= ROUTINE_LIMITS.waitingEventsPerTrigger) return 'full';
    db.run(
      `INSERT INTO routine_events (id, routine_id, dedupe_key, event_type, received_at, status, body, correlation_hash)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      `revent_${hashRoutineValue(`routine-event\0${routine.id}\0${input.dedupeKey}`).slice(0, 32)}`,
      routine.id, input.dedupeKey, input.eventType, input.receivedAt, input.body, input.correlationHash ?? null,
    );
    return 'queued';
  });
}

export function claimDueEvents(store: RoutineStoreLogic, now: number): EventClaim {
  const { db } = store;
  return db.transaction(() => {
    deleteKeptText(store, now);
    db.run("UPDATE routine_events SET status = 'dropped', body = NULL WHERE status = 'pending' AND received_at <= ?",
      now - ROUTINE_LIMITS.waitingEventTtlMs);
    const runs: RoutineRun[] = [];
    const waiting = db.all(
      `SELECT routine_id, MIN(received_at) AS first FROM routine_events WHERE status = 'pending'
       GROUP BY routine_id ORDER BY first, routine_id`);
    for (const { routine_id: id } of waiting) {
      const routine = store.getRoutineOrTrigger(String(id));
      const authority = store.config.getAgentScheduleReference(String(id))?.state;
      // Archiving an Agent pauses its references and leaves its routines active.
      if (!routine || routine.deletedAt !== null || routine.state !== 'active' || authority === 'paused' || authority === 'archived') {
        dropWaiting(store, String(id));
        continue;
      }
      // Its owner may still reconnect what broke, so its events wait.
      if (authority !== 'active') continue;
      if (db.get("SELECT 1 FROM routine_runs WHERE routine_id = ? AND status IN ('queued', 'admitting', 'running')", routine.id)) continue;
      if (startsInLastDay(store, routine.id, now) >= ROUTINE_LIMITS.eventStartsPerTriggerPerDay) {
        pauseForDailyLimit(store, routine, now);
        continue;
      }
      const events = nextBatch(store, routine.id);
      try {
        runs.push(startRun(store, routine, events, now));
      } catch (error) {
        // The limits are the deployment's, so no other trigger could start either.
        if (isOccurrenceCapacityError(error)) break;
        throw error;
      }
    }
    const active = Number(db.get(
      "SELECT COUNT(*) AS count FROM routine_runs WHERE status IN ('queued', 'admitting', 'running') AND trigger_source = 'event'")?.count ?? 0);
    return { started: runs, active };
  });
}

/** The oldest waiting event, and those that share its correlation key, oldest first. */
function nextBatch(store: RoutineStoreLogic, routineId: string): string[] {
  const [oldest] = store.db.all(
    `SELECT id, correlation_hash FROM routine_events WHERE routine_id = ? AND status = 'pending'
     ORDER BY received_at, id LIMIT 1`, routineId);
  if (!oldest) return [];
  if (oldest.correlation_hash === null) return [String(oldest.id)];
  const related = store.db.all(
    `SELECT id, LENGTH(CAST(body AS BLOB)) AS size FROM routine_events
     WHERE routine_id = ? AND status = 'pending' AND correlation_hash = ? ORDER BY received_at, id LIMIT ?`,
    routineId, String(oldest.correlation_hash), ROUTINE_LIMITS.eventsPerRun);
  let size = 0;
  const batch: string[] = [];
  for (const row of related) {
    size += Number(row.size);
    if (batch.length && size > ROUTINE_LIMITS.maxEventBatchBytes) break;
    batch.push(String(row.id));
  }
  return batch;
}

function startRun(store: RoutineStoreLogic, routine: RoutineDefinition, events: readonly string[], now: number): RoutineRun {
  const key = hashRoutineValue(`routine-event-run\0${events[0]!}`);
  const run = store.insertOccurrence({
    runId: `rrun_${key.slice(0, 32)}`, idempotencyKey: `routine:event:${key}`,
    routineId: routine.id, routineVersion: routine.version, scheduledFor: now, triggerSource: 'event',
    queuedAt: now, deadlineAt: now + ROUTINE_LIMITS.occurrenceDeadlineMs,
  }, null);
  store.db.run(
    `UPDATE routine_events SET status = 'started', occurrence_id = ? WHERE id IN (${events.map(() => '?').join(', ')})`,
    run.id, ...events);
  return run;
}

const startsInLastDay = (store: RoutineStoreLogic, routineId: string, now: number) => Number(store.db.get(
  `SELECT COUNT(*) AS count FROM routine_runs
   WHERE routine_id = ? AND trigger_source = 'event' AND skip_reason IS NULL AND queued_at > ?`, routineId, now - DAY_MS)?.count ?? 0);

function dropWaiting(store: RoutineStoreLogic, routineId: string): void {
  store.db.run("UPDATE routine_events SET status = 'dropped', body = NULL WHERE routine_id = ? AND status = 'pending'", routineId);
}

/** Its last run carries the one notice, as a pause after failures does. */
function pauseForDailyLimit(store: RoutineStoreLogic, routine: RoutineDefinition, now: number): void {
  dropWaiting(store, routine.id);
  store.db.run(
    `UPDATE routines SET state = 'paused', paused_at = ?, paused_by = NULL, paused_reason = 'event_daily_limit', updated_at = ?
     WHERE id = ? AND version = ?`, now, now, routine.id, routine.version);
  const last = String(store.db.get(
    "SELECT id FROM routine_runs WHERE routine_id = ? AND trigger_source = 'event' ORDER BY queued_at DESC, id DESC LIMIT 1", routine.id)!.id);
  store.db.run(
    `INSERT INTO routine_recovery_deliveries (occurrence_id, claimed_at, status, message_ts, failure_class, updated_at)
     VALUES (?, 0, 'pending', NULL, 'event_daily_limit', ?) ON CONFLICT(occurrence_id) DO NOTHING`, last, now);
  const paused = store.getRoutineOrTrigger(routine.id)!;
  store.appendRoutineAudit(`routine:auto-pause:${last}:event_daily_limit`, 'routine.auto_paused', paused, null, 'system',
    definitionHash(routine), definitionHash(paused), now, 'event_daily_limit');
}

export function occurrenceEvents(store: RoutineStoreLogic, occurrenceId: string): RoutineEventContent[] {
  return store.db.all(
    `SELECT event_type, received_at, body FROM routine_events
     WHERE occurrence_id = ? AND body IS NOT NULL ORDER BY received_at, id`, occurrenceId,
  ).map((row) => ({ eventType: String(row.event_type), receivedAt: Number(row.received_at), body: String(row.body) }));
}

/** A run's text stays while the run can still reattach, retry its post or be read back. */
function deleteKeptText({ db }: RoutineStoreLogic, now: number): void {
  const ended = db.all(
    `SELECT DISTINCT e.occurrence_id AS id FROM routine_events e LEFT JOIN routine_runs r ON r.id = e.occurrence_id
     WHERE e.status = 'started' AND e.body IS NOT NULL
       AND (r.id IS NULL OR (r.finished_at <= ? AND r.status NOT IN ('queued', 'admitting', 'running')))`,
    now - ROUTINE_LIMITS.eventTextRetentionMs);
  for (const { id } of ended) {
    db.run('UPDATE routine_events SET body = NULL WHERE occurrence_id = ?', String(id));
    db.run(
      `UPDATE routine_runs SET flue_agent_envelope_json = json_set(flue_agent_envelope_json, '$.message.body', ?)
       WHERE id = ? AND flue_agent_envelope_json IS NOT NULL`, DELETED_PROMPT, String(id));
  }
  db.run("DELETE FROM routine_events WHERE status <> 'pending' AND body IS NULL AND received_at <= ?",
    now - ROUTINE_LIMITS.eventKeyRetentionMs);
}

const bounded = (value: unknown, max: number) => typeof value === 'string' && value.length > 0 && value.length <= max;
