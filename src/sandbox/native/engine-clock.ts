export const clock = () => globalThis.performance?.now() ?? Date.now();

/** Capture the start before loading the trace recorder at handoff. */
export function engineTimingOrigin() {
  return { origin: clock(), anchorMs: Date.now() };
}
