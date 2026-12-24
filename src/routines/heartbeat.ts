import { engineBound, standaloneEngineDeployment } from '../config/installation-admission.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { getRoutineStore } from '../config/state-backend.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import type { RoutineStore } from './types.ts';

/** Shared Cloudflare/Node routine heartbeat with the same claim and missed-slot policy. */
export async function runRoutineHeartbeat(input: {
  scheduledTime: number;
  owner: string;
  env: PlatformEnv;
  productTelemetry?: ProductTelemetryCapture;
  store?: RoutineStore;
}): Promise<void> {
  const store = input.store ?? getRoutineStore(input.env);
  // Cleanup must still reach a cold owner after its enrollment is withdrawn.
  if (input.env?.ENGINE && (standaloneEngineDeployment(input.env) || engineBound(input.env))) {
    try {
      await tagStateStub(input.env).routinesExecute({ kind: 'drain_engine_stops', v: 1 });
    } catch { /* Older stores have no drain. The next heartbeat retries. */ }
  }
  const { RoutineScheduler } = await import('./scheduler.ts');
  const admissions = await admissionController(store, input.env, input.productTelemetry);
  await new RoutineScheduler(store, admissions).heartbeat(input.scheduledTime, input.owner);
  const { drainRoutinePauseNotices } = await import('./delivery.ts');
  await drainRoutinePauseNotices({ store, env: input.env });
}

/** The events' minute (docs/design/event-triggers.md), beside the schedules' and never awaited by it. */
export async function runRoutineEventHeartbeat(input: {
  scheduledTime: number;
  env: PlatformEnv;
  store?: RoutineStore;
}): Promise<void> {
  const store = input.store ?? getRoutineStore(input.env);
  const { active } = await store.claimDueEvents(input.scheduledTime);
  if (active === 0) return;
  await (await admissionController(store, input.env)).process(input.scheduledTime, `events:${input.scheduledTime}`, 'events');
}

async function admissionController(store: RoutineStore, env: PlatformEnv, productTelemetry?: ProductTelemetryCapture) {
  const { executeRoutineOccurrence } = await import('./execution.ts');
  const { RoutineAdmissionController } = await import('./admission.ts');
  return new RoutineAdmissionController(store, {
    execute: (run, attempt) => executeRoutineOccurrence(
      { env, store, occurrenceId: run.id, attempt: attempt.attempt }, productTelemetry ? { productTelemetry } : {}),
  });
}
