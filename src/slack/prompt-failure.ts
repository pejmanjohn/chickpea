import { agentObjectEnv } from '../agents/turn-input.ts';
import { getSlackStateStore, type PlatformEnv } from '../config/state-backend.ts';
import { opaqueId } from '../work/admission.ts';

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
export function failureDiagnostics(error: unknown, ERROR_KINDS: Set<string>): FailureDiagnostic[] {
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
    const frames: FailureDiagnostic['frames'] = [];
    // Fingerprint basenames so operators can match the deployed bundle locally
    // without copying filesystem paths, function names, or arbitrary stack text.
    for (const line of (current.stack ?? '').slice(0, 16_384).split('\n').slice(1, 33)) {
      const match = /(?:^|[/\\( ])([^/\\():\s]+):(\d{1,9}):(\d{1,9})\)?$/.exec(line);
      if (match) frames.push({
        fileRef: opaqueId('errorfile', match[1]!),
        line: Number(match[2]),
        column: Number(match[3]),
      });
      if (frames.length === 4) break;
    }
    causes.push({
      kind: ERROR_KINDS.has(current.name) ? current.name : 'unknown',
      ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
        ? { status } : {}),
      frames,
    });
    current = Object.getOwnPropertyDescriptor(current, 'cause')?.value;
  }
  return causes;
}
