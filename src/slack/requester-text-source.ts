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
