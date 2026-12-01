/**
 * Who wrote a turn's requester text when the person did not type it: the
 * host's description of a click or form answer, Chickpea's note that a
 * connection setup finished, or Chickpea's note that the person approved
 * the Agent's change. No check that needs the person's own typed words
 * reads text with a source. A note's turn runs without the person
 * (startedWithoutPerson): its writes wait for them. An approval's note may
 * still use a key the person pasted in the message that proposed the
 * connection they approved, as their next message could.
 */
export type RequesterTextSource = 'click' | 'setup' | 'approval';

const SOURCES: ReadonlySet<unknown> = new Set<RequesterTextSource>(['click', 'setup', 'approval']);

export function isRequesterTextSource(value: unknown): value is RequesterTextSource {
  return SOURCES.has(value);
}

/**
 * The event a click or form answer becomes carries this prefix, which the
 * host stamps on it. A routine saved from such a turn recorded the host's
 * text as its request, so a stored request with it names nobody. A Slack
 * event ID that happens to start with it is read the same way, which fails
 * closed.
 */
const UI_RESPONSE_EVENT_ID_PREFIX = 'EvUI';

export function uiResponseEventId(surfaceId: string, card?: number): string {
  return `${UI_RESPONSE_EVENT_ID_PREFIX}${surfaceId}${card === undefined ? '' : `c${card}`}`;
}

export function isUiResponseEventId(eventId: string): boolean {
  return eventId.startsWith(UI_RESPONSE_EVENT_ID_PREFIX);
}
