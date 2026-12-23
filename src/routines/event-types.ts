/** The event inbox's shapes (docs/design/event-triggers.md), imported only as types so Worker startup never loads its code. */
import type { RoutineRun } from './types.ts';

/** `inactive`: the trigger is paused or gone, and nothing was kept. `full`: too many already wait. */
export type EnqueueEventOutcome = 'queued' | 'duplicate' | 'inactive' | 'full';

export interface EnqueueRoutineEventInput {
  routineId: string;
  /** Names the event once per trigger. The endpoint takes it only from what the sender signed. */
  dedupeKey: string;
  eventType: string;
  receivedAt: number;
  /** From `trimEventPayload`: bounded, redacted, and safe to place in a prompt as it is. */
  body: string;
  /** Events with one key are handled together. Hashed: the key itself is the sender's text. */
  correlationHash?: string;
}

export interface EventClaim {
  started: RoutineRun[];
  /** Event runs not yet ended, the started ones included. With none, there is nothing to admit. */
  active: number;
}

export interface RoutineEventContent {
  eventType: string;
  receivedAt: number;
  body: string;
}

/** Loaded on first use (event-store.ts), as the recipe methods are. */
export interface RoutineEventStore {
  /** One transaction: the trigger is active, the event is new, and there is room. */
  enqueueEvent(input: EnqueueRoutineEventInput): Promise<EnqueueEventOutcome>;
  /**
   * The events' whole minute, in one call: deletes text kept long enough, then
   * turns waiting events into runs, one per trigger, within their own limits.
   */
  claimDueEvents(now: number): Promise<EventClaim>;
  /** Every event a run was started for, oldest first, or none once any text of theirs is deleted. */
  occurrenceEvents(occurrenceId: string): Promise<RoutineEventContent[]>;
}

export type RoutineEventRpcRequest =
  | { kind: 'enqueue_event'; input: EnqueueRoutineEventInput }
  | { kind: 'claim_due_events'; now: number }
  | { kind: 'get_occurrence_events'; occurrenceId: string };

export type RoutineEventRpcResponse =
  | { kind: 'enqueued'; outcome: EnqueueEventOutcome }
  | { kind: 'claimed_events'; claim: EventClaim }
  | { kind: 'occurrence_events'; events: RoutineEventContent[] };
