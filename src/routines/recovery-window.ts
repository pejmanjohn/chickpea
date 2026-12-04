/** A scheduled run's recovery window, shared by its heartbeat and the store's backstop. Loaded on first use. */
import { ROUTINE_LIMITS } from './limits.ts';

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
