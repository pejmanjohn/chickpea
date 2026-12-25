import { claudeTelemetry } from './claude-timing.ts';
import { appServerTelemetry } from './codex-timing.ts';
import { engineSpec } from './engine-spec.ts';

// Append only. Phase indices belong to the wire. Reason and method indices
// are local to the codec that owns each failure phase.
export const codecs = { appServer: appServerTelemetry, sdk: claudeTelemetry };
export type Telemetry = typeof codecs[keyof typeof codecs];
export type Failure = Telemetry['phases'][number];
export type Reason = Telemetry['reasons'][number];
export type Method = Telemetry['methods'][number];
export const failurePhases = Object.values(codecs).flatMap(codec => [...codec.phases]);

export function telemetry(engine: unknown) {
  const key = engineSpec(engine)?.failureTelemetry;
  return key ? codecs[key] : undefined;
}

const byPhase = new Map<string, Telemetry>(Object.values(codecs).flatMap(codec =>
  codec.phases.map(phase => [phase, codec] as const)));

export function codecFor(phase: string | undefined) {
  return phase === undefined ? undefined : byPhase.get(phase);
}
