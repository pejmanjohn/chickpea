/** The event inbox's shapes (docs/design/event-triggers.md), imported only as types so Worker startup never loads its code. */
import type { EventFilter } from '../events/filter.ts';
import type { EventScheme } from '../events/schemes.ts';
import type { EncryptedCredentialWrite } from '../config/settings-store.ts';
import type { RoutineDefinition, RoutineRun, SaveRoutineInput } from './types.ts';

/** `inactive`: the trigger is paused or gone, and nothing was kept. `full`: too many already wait. */
export type EnqueueEventOutcome = 'queued' | 'duplicate' | 'inactive' | 'full';

/** Where a trigger's events come from, and which it takes. Its secret is kept apart (eventSourceSecretKey). */
export interface RoutineEventSource {
  routineId: string;
  scheme: EventScheme;
  filter: EventFilter;
  /** Events with one value here are handled together. */
  correlationPath?: string;
}

export type RoutineEventSourceInput = Omit<RoutineEventSource, 'routineId'>;

/** A source as the store reads it back. */
export type KeptEventSource = RoutineEventSource & {
  /** Null until its sender's secret is kept. */
  secretRevision: string | null;
  /** Its sender has signed a request with this secret, so both ends are set up. Missing from an older store. */
  heard?: boolean;
};

export interface SaveEventSecretInput {
  routineId: string;
  /** Encrypted by the caller, for `eventSourceSecretKey`. */
  secret: EncryptedCredentialWrite;
  /** The secret it replaces, or null for the first. */
  replaces: string | null;
}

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
  /**
   * `save` for a trigger, with where its events come from. A repeat of a save made before changes neither, and an
   * edit keeps the sender, whose secret it has.
   */
  saveEventTrigger(input: SaveRoutineInput, source: RoutineEventSourceInput): Promise<RoutineDefinition>;
  getEventSource(routineId: string): Promise<KeptEventSource | undefined>;
  /** False, and nothing changed, when the secret is no longer the one it replaces. Refused for a trigger that is gone. */
  saveEventSecret(input: SaveEventSecretInput): Promise<boolean>;
  /**
   * Keeps what the trigger's sender offered as its secret, encrypted for `eventSourceOfferKey`. False, and nothing
   * kept, while there is one already, once the trigger has a secret, and for a sender that offers none.
   */
  keepEventOffer(routineId: string, offer: EncryptedCredentialWrite): Promise<boolean>;
  /** A request signed with the secret of this revision came. */
  noteEventSourceHeard(routineId: string, secretRevision: string): Promise<void>;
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
  | { kind: 'save_event_trigger'; input: SaveRoutineInput; source: RoutineEventSourceInput }
  | { kind: 'get_event_source'; routineId: string }
  | { kind: 'save_event_secret'; input: SaveEventSecretInput }
  | { kind: 'keep_event_offer'; routineId: string; offer: EncryptedCredentialWrite }
  | { kind: 'note_event_source_heard'; routineId: string; secretRevision: string }
  | { kind: 'enqueue_event'; input: EnqueueRoutineEventInput }
  | { kind: 'claim_due_events'; now: number }
  | { kind: 'get_occurrence_events'; occurrenceId: string };

export type RoutineEventRpcResponse =
  | { kind: 'saved_event_trigger'; routine: RoutineDefinition }
  | { kind: 'event_source'; source: KeptEventSource | null }
  | { kind: 'saved_event_secret'; saved: boolean }
  | { kind: 'kept_event_offer'; kept: boolean }
  | { kind: 'noted_event_source_heard' }
  | { kind: 'enqueued'; outcome: EnqueueEventOutcome }
  | { kind: 'claimed_events'; claim: EventClaim }
  | { kind: 'occurrence_events'; events: RoutineEventContent[] };
