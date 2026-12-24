/**
 * A scheduled run's recovery windows, shared by its observer, the heartbeat's
 * sweep and the store's backstop. Loaded on first use.
 */
import { ROUTINE_LIMITS } from './limits.ts';
import type { RoutineFailureClass, RoutineRun, RoutineStore } from './types.ts';

/**
 * Until when a run may still settle: its deadline, or for a saved result, at
 * least the delivery recovery window after it was saved.
 */
export function deliveryRecoveryDeadlineAt(run: { deadlineAt: number; flueAgentSettlement?: { settledAt: number } | null }): number {
  const settledAt = run.flueAgentSettlement?.settledAt;
  return settledAt === undefined
    ? run.deadlineAt
    : Math.max(run.deadlineAt, settledAt + ROUTINE_LIMITS.deliveryRecoveryWindowMs);
}

export const SUBSCRIPTION_BUSY = {
  failureClass: 'capacity_limited', publicError: "The workspace's subscription was busy, so this run was skipped.",
} as const;

/**
 * Failures the customer clears (a revoked grant, connection or credential, an
 * unavailable destination, a spend limit). They open no operator incident.
 */
export const ROUTINE_CUSTOMER_BLOCKERS: ReadonlySet<RoutineFailureClass> = new Set<RoutineFailureClass>([
  'creator_ineligible', 'channel_ineligible', 'assignment_missing', 'access_denied', 'credential_unavailable',
  'channel_destination_unavailable', 'direct_thread_unavailable', 'spend_limited', 'capacity_limited',
]);

/**
 * What a paused routine's recovery notice does for its failed `run`, decided
 * the same way by the run's own observer and by the heartbeat's sweep, so the
 * occurrence never gets two warnings. `settle`: the run's own notice reached
 * its destination, or may have. `wait`: that notice may still post, because
 * its lease is live or the run ended less than one delivery lease ago and its
 * observer has not claimed it yet. `post`: that notice failed, the destination
 * refused the result itself, or the run's observer never claimed its notice.
 */
export function recoveryNoticeAction(run: RoutineRun, now: number): 'settle' | 'wait' | 'post' {
  const status = run.noticeDeliveryStatus ?? 'none';
  if (status === 'delivered' || status === 'unknown') return 'settle';
  // A lease that ran out mid-post may have posted: it settles as unknown.
  if (status === 'leased') return (run.noticeDeliveryLeaseUntil ?? Infinity) > now ? 'wait' : 'settle';
  if (status === 'failed' || run.failureClass === 'channel_destination_unavailable' ||
      run.failureClass === 'direct_thread_unavailable') return 'post';
  return run.finishedAt !== null && now < run.finishedAt + ROUTINE_LIMITS.deliveryLeaseMs ? 'wait' : 'post';
}

/** Settle a pending recovery notice by the run's own notice, posting nothing. Whether this call settled it. */
export async function settleRecoveryNoticeByRunNotice(store: RoutineStore, run: RoutineRun, at: number): Promise<boolean> {
  if (await store.claimRecoveryDelivery({ occurrenceId: run.id, at }) !== 'claimed') return false;
  await store.recordRecoveryDelivery({
    occurrenceId: run.id,
    at,
    ...(run.noticeDeliveryStatus === 'delivered' && run.noticeDeliveryMessageTs
      ? { outcome: 'accepted' as const, messageTs: run.noticeDeliveryMessageTs }
      : { outcome: 'unknown' as const }),
  });
  return true;
}

/**
 * The heartbeat's sweep of one pending recovery notice by recoveryNoticeAction:
 * `post` when it should post, else whether it settled it (a notice that waits
 * moves to the back of the queue).
 */
export async function sweepRunNotice(store: RoutineStore, run: RoutineRun, at: number): Promise<boolean | 'post'> {
  const action = recoveryNoticeAction(run, at);
  if (action === 'post') return action;
  if (action === 'settle') return settleRecoveryNoticeByRunNotice(store, run, at).catch(() => false);
  await store.deferRecoveryDelivery({ occurrenceId: run.id, at }).catch(() => undefined);
  return false;
}
