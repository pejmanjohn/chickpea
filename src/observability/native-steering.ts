import { opaqueTurnRef } from './runtime-latency.ts';
import { engineLog, submissionFields } from './engine-log.ts';

const reasons = ['no_tool', 'ended', 'unchecked', 'repair', 'interval', 'limit', 'framing',
  'not_claimed', 'no_permit', 'no_offer', 'store'] as const;

export interface NativeSteering {
  offered: boolean;
  attempted: string[];
  accepted: string[];
  reason: typeof reasons[number];
}

function valid(value: unknown): value is NativeSteering {
  if (!value || typeof value !== 'object') return false;
  const trace = value as NativeSteering;
  return typeof trace.offered === 'boolean' && reasons.includes(trace.reason) &&
    Array.isArray(trace.attempted) && Array.isArray(trace.accepted);
}

/** The runner knows even the messages the Agent never had a chance to claim. */
export function recordSteering(head: string, waiting: string[], initial: string[] | undefined,
  settled: { id: string }[], stopped: boolean, value: unknown, submissionId?: string) {
  const trace = valid(value) ? value : undefined;
  const joined = new Set(settled.map(row => row.id));
  const headRef = opaqueTurnRef(head);
  for (const id of new Set([...waiting, ...joined])) {
    if (initial?.includes(id)) continue;
    const turnRef = opaqueTurnRef(id)!;
    const delivered = joined.has(id);
    const accepted = delivered || (trace ? trace.accepted.includes(turnRef) : 'unknown');
    const attempted = accepted === true || (trace ? trace.attempted.includes(turnRef) : 'unknown');
    const offered = attempted === true || (trace?.offered ?? 'unknown');
    const reason = delivered ? 'received' : stopped ? 'stop' : !trace ? 'unknown' :
      accepted ? 'unsettled' : attempted ? 'unconfirmed' : trace.reason;
    engineLog('info', { ...submissionFields(submissionId),
      event: 'chickpea.native_engine.steering', headRef, turnRef,
      offered, attempted, accepted, outcome: delivered ? 'joined' : stopped ? 'stopped' : 'fallback', reason,
    });
  }
}
