import type { TurnStopNotice } from './turn-job-types.ts';
import type { TurnJobStoreLogic } from './turn-jobs.ts';

export interface StopDelivery {
  turnJobs: Pick<TurnJobStoreLogic, 'listDueStopNotices' | 'acknowledgeStopNotice' | 'deferStopNotice'>;
  receiver(notice: TurnStopNotice): Promise<boolean>;
  now?: () => number;
  limit?: number;
}

/**
 * Deliver the stop notices due now (see TurnJobStoreLogic.listDueStopNotices),
 * side by side: a receiver answer of true acknowledges one; false or a
 * rejection leaves it owed with a backoff, the way an unconfirmed runner
 * hand-off is admitted again. Never throws for a single notice.
 */
export async function deliver(input: StopDelivery, notices: TurnStopNotice[], now: () => number) {
  const outcomes = await Promise.all(notices.map(async (notice) => {
    let acknowledged = false;
    try {
      acknowledged = await input.receiver(notice);
    } catch {
      // The runner is unreachable or refused; the outbox retries.
    }
    if (acknowledged) input.turnJobs.acknowledgeStopNotice(notice.turnJobId);
    else input.turnJobs.deferStopNotice(notice.turnJobId, now());
    return acknowledged;
  }));
  const acknowledged = outcomes.filter(Boolean).length;
  if (acknowledged < outcomes.length) {
    console.warn('[chickpea] stop notice delivery will retry', {
      deferred: outcomes.length - acknowledged,
    });
  }
  return { acknowledged, deferred: outcomes.length - acknowledged };
}
