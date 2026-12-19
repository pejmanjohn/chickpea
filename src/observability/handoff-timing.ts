import { emitRuntimeLatency, opaqueTurnRef, type RuntimeLatencySink } from './runtime-latency.ts';

const stages = [
  'ready', 'claim', 'claimed', 'delivery', 'binding', 'normalized', 'conversation', 'routed', 'principal',
  'decision', 'transaction', 'committed', 'enqueue', 'enqueued', 'completed', 'dispatch', 'assigned', 'reads', 'bundled',
] as const;
export type AdmissionTimes = Partial<Record<typeof stages[number], number>> & { bundleOversize?: boolean };

type Call = 'runner_wake' | 'agent_wake' | 'engine_prepare' | 'runner_admit' | 'storage_sync';

/** Caller clocks are sampled inline. Loading this module never holds a send or a return. */
export function returned(id: string, method: Call, sentAt: number, returnedAt: number, ok: boolean,
  alarmAt?: number, times?: AdmissionTimes, bundled?: boolean) {
  const offsets: Record<string, number> = {};
  if (alarmAt !== undefined && times) {
    for (const stage of stages) {
      const at = times[stage];
      if (at !== undefined) offsets[stage + 'Ms'] = at - alarmAt;
    }
  }
  emitRuntimeLatency('handoff_call', {
    turnRef: opaqueTurnRef(id), method, sentAt, returnedAt, ok, alarmAt, bundled,
    bundleOversize: times?.bundleOversize, durationMs: returnedAt - sentAt, ...offsets,
  });
}

export function entered(id: string, method: Call, enteredAt: number, constructedAt: number,
  objectFirst: boolean, isolateFirst: boolean, sink?: RuntimeLatencySink) {
  emitRuntimeLatency('handoff_entry', {
    turnRef: opaqueTurnRef(id), method, enteredAt, constructedAt, objectFirst, isolateFirst,
  }, sink);
}
