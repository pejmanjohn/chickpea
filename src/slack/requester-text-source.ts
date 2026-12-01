/**
 * Who wrote a turn's requester text when the person did not type it: the
 * host's description of a click or form answer, Chickpea's note that a
 * connection setup finished, or Chickpea's note that the person approved
 * the Agent's change. No check that needs the person's own typed words
 * reads text with a source. A setup's note starts a turn without the person
 * (startedWithoutPerson); a click or an approval is the person's own act.
 */
export type RequesterTextSource = 'click' | 'setup' | 'approval';

const SOURCES: ReadonlySet<unknown> = new Set<RequesterTextSource>(['click', 'setup', 'approval']);

export function isRequesterTextSource(value: unknown): value is RequesterTextSource {
  return SOURCES.has(value);
}
