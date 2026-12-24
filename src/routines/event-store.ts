/**
 * The event inbox: what a request may leave, and how the heartbeat turns it
 * into runs. Loaded on first use (cloudflare.ts routinesEvents,
 * RoutineStoreLogic).
 */
import { randomUUID } from 'node:crypto';

import * as v from 'valibot';

import { connectionSecretCredentialKey, eventSourceOfferKey, eventSourceSecretKey } from '../config/connection-secret-keys.ts';
import { SettingsStoreLogic, type EncryptedCredentialWrite } from '../config/settings-store.ts';
import { eventFilterSchema, eventPathSchema } from '../events/filter.ts';
import { EVENT_SCHEMES, offersSecret } from '../events/schemes.ts';
import type {
  EnqueueEventOutcome,
  EnqueueRoutineEventInput,
  EventClaim,
  KeptEventSource,
  RoutineEventContent,
  RoutineEventRpcRequest,
  RoutineEventRpcResponse,
  RoutineEventSource,
  RoutineEventSourceInput,
  SaveEventSecretInput,
} from './event-types.ts';
import { dailyLimitNoticeId, hashRoutineValue, isOpaqueRoutineId } from './ids.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import { EVENT_TYPE } from './event-payload.ts';
import { dropWaitingEvents, isOccurrenceCapacityError, type RoutineStoreLogic } from './store.ts';
import { RoutineStateError, type RoutineDefinition, type RoutineRun, type SaveRoutineInput } from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1_000;
/** What an event run's envelope keeps in place of its prompt once the event's text is deleted. */
const DELETED_PROMPT = 'The event text was deleted.';

export function executeEventRequest(store: RoutineStoreLogic, request: RoutineEventRpcRequest): RoutineEventRpcResponse {
  switch (request.kind) {
    case 'save_event_trigger': return { kind: 'saved_event_trigger', routine: saveEventTrigger(store, request.input, request.source) };
    case 'save_event_secret': return { kind: 'saved_event_secret', saved: saveEventSecret(store, request.input) };
    case 'keep_event_offer': return { kind: 'kept_event_offer', kept: keepEventOffer(store, request.routineId, request.offer) };
    case 'get_event_source': return { kind: 'event_source', source: getEventSource(store, request.routineId) ?? null };
    case 'note_event_source_heard': noteEventSourceHeard(store, request.routineId, request.secretRevision); return { kind: 'noted_event_source_heard' };
    case 'enqueue_event': return { kind: 'enqueued', outcome: enqueueEvent(store, request.input) };
    case 'claim_due_events': return { kind: 'claimed_events', claim: claimDueEvents(store, request.now) };
    case 'get_occurrence_events': return { kind: 'occurrence_events', events: occurrenceEvents(store, request.occurrenceId) };
  }
}

export function saveEventTrigger(store: RoutineStoreLogic, input: SaveRoutineInput, given: RoutineEventSourceInput): RoutineDefinition {
  const filter = v.parse(eventFilterSchema, given.filter);
  const path = v.parse(v.optional(eventPathSchema), given.correlationPath);
  if (!EVENT_SCHEMES.includes(given.scheme) || input.draft.definition.triggerKind !== 'event') {
    throw new RoutineStateError('routine_event_invalid', 'That is not an event trigger.');
  }
  return store.save(input, ({ id }) => {
    store.db.run(
      `INSERT INTO routine_event_sources (routine_id, scheme, filter_json, correlation_path) VALUES (?, ?, ?, ?)
       ON CONFLICT(routine_id) DO UPDATE SET filter_json = excluded.filter_json, correlation_path = excluded.correlation_path`,
      id, given.scheme, JSON.stringify(filter), path ?? null);
  });
}

/**
 * One transaction, so that a secret is never kept for a trigger deleted
 * meanwhile, and of two requests to replace one only the first does.
 */
export function saveEventSecret(store: RoutineStoreLogic, { routineId, secret, replaces }: SaveEventSecretInput): boolean {
  if (secret.key !== secretKey(routineId)) throw new RoutineStateError('routine_event_invalid', 'That secret is for something else.');
  const settings = new SettingsStoreLogic(store.db);
  return store.db.transaction(() => {
    const routine = store.getRoutineOrTrigger(routineId);
    if (!routine || routine.deletedAt !== null || !getEventSource(store, routineId)) {
      throw new RoutineStateError('routine_not_found', 'Routine was not found.');
    }
    if (!settings.replaceEncryptedCredentialRevisionInTransaction({ ...secret, expectedRevision: replaces })) return false;
    const offered = settings.getEncryptedCredentialRevision(offerKey(routineId));
    if (offered) settings.deleteEncryptedCredentialRevision(offerKey(routineId), offered.revision);
    return true;
  });
}

/**
 * One transaction, so that no offer is kept beside a secret, or for a trigger deleted meanwhile. The first one stays:
 * its owner may have taken it to the sender, and would say yes to a stranger's that had come in its place.
 */
export function keepEventOffer(store: RoutineStoreLogic, routineId: string, offer: EncryptedCredentialWrite): boolean {
  if (offer.key !== offerKey(routineId)) throw new RoutineStateError('routine_event_invalid', 'That offer is for something else.');
  const settings = new SettingsStoreLogic(store.db);
  return store.db.transaction(() => {
    const source = getEventSource(store, routineId);
    if (!source || source.secretRevision !== null || !offersSecret(source.scheme)) return false;
    return settings.replaceEncryptedCredentialRevisionInTransaction({ ...offer, expectedRevision: null }) !== undefined;
  });
}

const secretKey = (routineId: string) => connectionSecretCredentialKey(eventSourceSecretKey(routineId));
const offerKey = (routineId: string) => connectionSecretCredentialKey(eventSourceOfferKey(routineId));

export function getEventSource(store: RoutineStoreLogic, routineId: string): KeptEventSource | undefined {
  const row = store.db.get('SELECT * FROM routine_event_sources WHERE routine_id = ?', routineId);
  const secretRevision = new SettingsStoreLogic(store.db).getEncryptedCredentialRevision(secretKey(routineId))?.revision ?? null;
  return row && {
    routineId, scheme: row.scheme as RoutineEventSource['scheme'],
    filter: JSON.parse(String(row.filter_json)) as RoutineEventSource['filter'],
    ...(row.correlation_path === null ? {} : { correlationPath: String(row.correlation_path) }),
    secretRevision,
    heard: secretRevision !== null && row.heard_revision === secretRevision,
  };
}

/**
 * Kept by the secret it signed with, so that replacing a secret needs no second write to forget it. A request that
 * was signed with an older one, and ends after it was replaced, changes nothing.
 */
export function noteEventSourceHeard(store: RoutineStoreLogic, routineId: string, secretRevision: string): void {
  store.db.transaction(() => {
    if (getEventSource(store, routineId)?.secretRevision !== secretRevision) return;
    store.db.run('UPDATE routine_event_sources SET heard_revision = ? WHERE routine_id = ?', secretRevision, routineId);
  });
}

export function enqueueEvent(store: RoutineStoreLogic, input: EnqueueRoutineEventInput): EnqueueEventOutcome {
  if (!isOpaqueRoutineId(input.routineId) || !Number.isSafeInteger(input.receivedAt) ||
      !input.dedupeKey || !EVENT_TYPE.test(input.eventType) ||
      (input.correlationHash !== undefined && !/^[a-f0-9]{64}$/.test(input.correlationHash)) ||
      new TextEncoder().encode(input.body).byteLength > ROUTINE_LIMITS.maxEventBodyBytes) {
    throw new RoutineStateError('routine_event_invalid', 'The event cannot be kept.');
  }
  const { db } = store;
  // The sender may choose its key, so the row keeps no text of theirs once its body goes.
  const key = hashRoutineValue(`routine-event\0${input.dedupeKey}`);
  return db.transaction(() => {
    const routine = store.getRoutineOrTrigger(input.routineId);
    if (!routine || routine.triggerKind !== 'event' || !runnable(store, routine)) return 'inactive';
    if (db.get('SELECT 1 FROM routine_events WHERE routine_id = ? AND dedupe_key = ?', routine.id, key)) return 'duplicate';
    const waiting = Number(db.get(
      "SELECT COUNT(*) AS count FROM routine_events WHERE routine_id = ? AND status = 'pending'", routine.id)?.count ?? 0);
    if (waiting >= ROUTINE_LIMITS.waitingEventsPerTrigger) return 'full';
    db.run(
      `INSERT INTO routine_events (id, routine_id, dedupe_key, event_type, received_at, status, body, correlation_hash)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      // New each time: a run is keyed by its first event, and outlives the key that keeps repeats out.
      `revent_${randomUUID().replaceAll('-', '')}`,
      routine.id, key, input.eventType, input.receivedAt, input.body, input.correlationHash ?? null,
    );
    return 'queued';
  });
}

export function claimDueEvents(store: RoutineStoreLogic, now: number): EventClaim {
  const { db } = store;
  return db.transaction(() => {
    deleteKeptText(store, now);
    db.run("UPDATE routine_events SET status = 'dropped', body = NULL, event_type = '' WHERE status = 'pending' AND received_at <= ?",
      now - ROUTINE_LIMITS.waitingEventTtlMs);
    const runs: RoutineRun[] = [];
    const waiting = db.all(
      `SELECT routine_id, MIN(received_at) AS first FROM routine_events WHERE status = 'pending'
       GROUP BY routine_id ORDER BY first, routine_id`);
    for (const { routine_id: id } of waiting) {
      const routine = store.getRoutineOrTrigger(String(id));
      if (!routine || !runnable(store, routine)) {
        dropWaitingEvents(db, String(id));
        continue;
      }
      // Its owner may still reconnect what broke, or finish an edit that was cut off, so its events wait.
      if (!store.currentEngineBinding(routine)) continue;
      if (db.get("SELECT 1 FROM routine_runs WHERE routine_id = ? AND status IN ('queued', 'admitting', 'running')", routine.id)) continue;
      // At its limit, its events wait for an earlier run to be a day old.
      const starts = startsInLastDay(store, routine.id, now);
      if (starts >= ROUTINE_LIMITS.eventStartsPerTriggerPerDay) continue;
      const events = nextBatch(store, routine.id);
      try {
        const run = startRun(store, routine, events, now);
        if (starts + 1 === ROUTINE_LIMITS.eventStartsPerTriggerPerDay) reserveDailyLimitNotice(store, run, now);
        runs.push(run);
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
  store.db.run('UPDATE routine_runs SET delivery_thread_ts = ? WHERE id = ?', threadToFollow(store, routine.id, events[0]!), run.id);
  store.db.run(
    `UPDATE routine_events SET status = 'started', occurrence_id = ? WHERE id IN (${events.map(() => '?').join(', ')})`,
    run.id, ...events);
  return store.getRun(run.id)!;
}

/**
 * The thread of the last run about the same thing, while that run's events
 * are remembered, or null when it has none. A trigger's runs go one at a
 * time, so that run has ended, and keepSubjectThread left where its first
 * post went. One that posted nothing hands on the thread it would have used.
 */
function threadToFollow({ db }: RoutineStoreLogic, routineId: string, event: string): string | null {
  const last = db.get(
    `SELECT r.delivery_thread_ts AS thread FROM routine_events e JOIN routine_runs r ON r.id = e.occurrence_id
     WHERE e.routine_id = ? AND e.correlation_hash = (SELECT correlation_hash FROM routine_events WHERE id = ?)
     ORDER BY r.rowid DESC LIMIT 1`, routineId, event);
  return last?.thread ? String(last.thread) : null;
}

const startsInLastDay = (store: RoutineStoreLogic, routineId: string, now: number) => Number(store.db.get(
  `SELECT COUNT(*) AS count FROM routine_runs
   WHERE routine_id = ? AND trigger_source = 'event' AND skip_reason IS NULL AND queued_at > ?`, routineId, now - DAY_MS)?.count ?? 0);

/** Archiving an Agent pauses its references and leaves its routines active, so both are read. */
function runnable(store: RoutineStoreLogic, routine: RoutineDefinition): boolean {
  const authority = store.config.getAgentScheduleReference(routine.id)?.state;
  return routine.deletedAt === null && routine.state === 'active' && authority !== 'paused' && authority !== 'archived';
}

/** Once a day at most: a steady stream reaches the limit again with every start. */
function reserveDailyLimitNotice(store: RoutineStoreLogic, run: RoutineRun, now: number): void {
  if (store.db.get(
    `SELECT 1 FROM routine_runs r JOIN routine_recovery_deliveries d ON d.occurrence_id = ? || r.id
     WHERE r.routine_id = ? AND r.queued_at > ?`, dailyLimitNoticeId(''), run.routineId, now - DAY_MS)) return;
  store.db.run(
    `INSERT INTO routine_recovery_deliveries (occurrence_id, claimed_at, status, message_ts, failure_class, updated_at)
     VALUES (?, 0, 'pending', NULL, 'event_daily_limit', ?)`, dailyLimitNoticeId(run.id), now);
}

export function occurrenceEvents(store: RoutineStoreLogic, occurrenceId: string): RoutineEventContent[] {
  const rows = store.db.all(
    'SELECT event_type, received_at, body FROM routine_events WHERE occurrence_id = ? ORDER BY received_at, id', occurrenceId);
  // Some of a batch would read as all of it.
  if (rows.some(({ body }) => body === null)) return [];
  return rows.map((row) => ({ eventType: String(row.event_type), receivedAt: Number(row.received_at), body: String(row.body) }));
}

/** A run's text stays while the run can still reattach, retry its post or be read back. */
function deleteKeptText({ db }: RoutineStoreLogic, now: number): void {
  const ended = db.all(
    `SELECT DISTINCT e.occurrence_id AS id FROM routine_events e LEFT JOIN routine_runs r ON r.id = e.occurrence_id
     WHERE e.status = 'started' AND e.body IS NOT NULL
       AND (r.id IS NULL OR (r.finished_at <= ? AND r.status NOT IN ('queued', 'admitting', 'running')))`,
    now - ROUTINE_LIMITS.eventTextRetentionMs);
  for (const { id } of ended) {
    db.run("UPDATE routine_events SET body = NULL, event_type = '' WHERE occurrence_id = ?", String(id));
    db.run(
      `UPDATE routine_runs SET flue_agent_envelope_json = json_set(flue_agent_envelope_json, '$.message.body', ?)
       WHERE id = ? AND flue_agent_envelope_json IS NOT NULL`, DELETED_PROMPT, String(id));
  }
  db.run("DELETE FROM routine_events WHERE status <> 'pending' AND body IS NULL AND received_at <= ?",
    now - ROUTINE_LIMITS.eventKeyRetentionMs);
  // By its run's start, which nothing moves: a notice that could not be posted is no news a day later.
  db.run(
    `DELETE FROM routine_recovery_deliveries WHERE failure_class = 'event_daily_limit'
       AND NOT EXISTS (SELECT 1 FROM routine_runs r WHERE occurrence_id = ? || r.id AND r.queued_at > ?)`,
    dailyLimitNoticeId(''), now - DAY_MS);
}

