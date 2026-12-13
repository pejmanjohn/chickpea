import { opaqueId } from '../work/admission.ts';
import type { CodingTaskStopOutcome } from './coding-task-stop.ts';
import type { CodingWorkerBinding } from './coding-worker-binding.ts';
import type { CodingWorkerClient } from './coding-worker-client.ts';

export interface NativeCodingWorker {
  authorize(binding: CodingWorkerBinding, hostTurnId: string): Promise<boolean>;
  client: CodingWorkerClient;
  /** A native instance owns exactly one job, even before its receipt arrives. */
  stop(instanceId: string, signal: AbortSignal): Promise<CodingTaskStopOutcome>;
}

export interface NativeWorkerRouting {
  select(binding: CodingWorkerBinding): string | undefined;
  drivers: ReadonlyMap<string, NativeCodingWorker>;
}

const PREFIX = 'native:';

export function nativeInstanceId(driver: string, bindingId: string, hostTurnId: string, taskKey: string): string {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(driver)) throw new Error('Invalid coding worker driver.');
  return PREFIX + driver + ':' + opaqueId('job', JSON.stringify([bindingId, hostTurnId, taskKey]));
}

export function nativeDriver(instanceId: string): string | undefined {
  return instanceId.startsWith(PREFIX) ? instanceId.slice(PREFIX.length).split(':')[0] : undefined;
}
