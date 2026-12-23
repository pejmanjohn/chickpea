import { CHICKPEA_SUBMISSION_DURABILITY } from '../../agents/submission-durability.ts';

// An early job starts at dispatch, before Flue accepts the submission.
export const ENGINE_TURN_MAX_MS = CHICKPEA_SUBMISSION_DURABILITY.timeoutMs + 5 * 60_000;

export const clock = () => globalThis.performance?.now() ?? Date.now();

/** Capture the start before loading the trace recorder at handoff. */
export function engineTimingOrigin() {
  return { origin: clock(), anchorMs: Date.now() };
}
