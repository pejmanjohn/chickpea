import { agentObjectEnv } from '../agents/turn-input.ts';
import { getSlackStateStore, type PlatformEnv } from '../config/state-backend.ts';
import { coreErrorKind } from '../core-error.ts';
import { errorFrames, knownErrorKind } from '../observability/error-facts.ts';

// Diagnostics cannot hold up settlement on a disconnected state store.
async function recorded(read: () => Promise<boolean>) {
  const timeout = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => timeout.resolve(false), 1000);
  try { return await Promise.race([read(), timeout.promise]); }
  finally { clearTimeout(timer); }
}

export function stoppedJob(id: string, env?: PlatformEnv) {
  return recorded(async () => (await getSlackStateStore(env).turnJobView?.(id))?.job?.stop?.role === 'stopped');
}

export function stoppedSubmission(instance?: string, submission?: string) {
  return recorded(async () => {
    if (!instance || !submission) return false;
    const store = getSlackStateStore(agentObjectEnv() as PlatformEnv | undefined);
    const target = await store.matchFlueObservation?.(instance, submission);
    if (!target) return false;
    const job = (await store.turnJobView?.(target.turnJobId))?.job;
    return job?.dispatchReceipt?.submissionId === submission && job.stop?.role === 'stopped';
  });
}

interface FailureDiagnostic {
  kind: string;
  status?: number;
  frames: { fileRef: string; line: number; column: number }[];
}

/** Local operator logs only: no error prose, paths, payloads, or credentials. */
export function failureDiagnostics(error: unknown): FailureDiagnostic[] {
  const causes: FailureDiagnostic[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current && causes.length < 4 && !seen.has(current)) {
    seen.add(current);
    if (!(current instanceof Error)) {
      causes.push({ kind: 'non_error', frames: [] });
      break;
    }
    const status: unknown = Object.getOwnPropertyDescriptor(current, 'status')?.value;
    causes.push({
      kind: coreErrorKind(current) ?? (knownErrorKind(current.name) ? current.name : 'unknown'),
      ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
        ? { status } : {}),
      frames: errorFrames(current),
    });
    current = Object.getOwnPropertyDescriptor(current, 'cause')?.value;
  }
  return causes;
}
