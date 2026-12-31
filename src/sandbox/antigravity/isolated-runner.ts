import * as v from 'valibot';
import { sha256HexNode } from '../../security/digest.ts';
import { parseWholeTurnAnswer, type WholeTurnRunner } from '../../slack/whole-turn-driver.ts';
import { AntigravityCleanupFailure, boundedCleanup } from './acp.ts';
import { assignedRunner, type AntigravityAssignment } from './assignment.ts';
import type { ApprovedReadCatalog } from './read-catalog.ts';
import { prepareReadSession, type createReadSession } from './read-session.ts';
import { ASSIGNMENT_STOP_MS } from './turn-limits.ts';

export interface IsolatedTurnRequest {
  message: string;
  descriptor: ReturnType<typeof createReadSession>['descriptor'];
}

export interface IsolatedTurnAccess {
  signal: AbortSignal;
  authorize(): Promise<boolean>;
  exchange(message: unknown, signal: AbortSignal): Promise<unknown>;
}

interface IsolatedAssignment extends AntigravityAssignment {
  catalog: ApprovedReadCatalog;
  /** One authenticated connection bound to this assignment. Send only the
   * request, preserving JSON order. Bound frames before decoding. Never
   * retry. Forward each guest authorize call to this host's authorize,
   * separately from the begin, read and review exchanges. Cancel on loss
   * and resolve only after confirmed teardown. Quarantine an unconfirmed
   * runtime and report AntigravityCleanupFailure. */
  execute(request: IsolatedTurnRequest, access: IsolatedTurnAccess): Promise<unknown>;
}

const begin = v.strictObject({ version: v.literal(1), kind: v.literal('begin'), digest: v.string() });

function unavailable(): never {
  throw new Error('Isolated Antigravity execution unavailable.');
}

/** The host owns the one durable claim and the receipt. Detaching a
 * listener must not detach the tools or permit another launch. */
export function isolatedAntigravityRunner(assignment: IsolatedAssignment): WholeTurnRunner {
  return prepareIsolatedAntigravityRunner(assignment).runner;
}

/** The installation can bind the checked session to its invocation before
 * the first guest frame. The identifier grants no access. Only start can
 * claim the assignment, and only a current assignment may open the session. */
export function prepareIsolatedAntigravityRunner(assignment: IsolatedAssignment) {
  const openSession = prepareReadSession(assignment.catalog);
  const runner = assignedRunner(assignment, async (message, lifetime, current) => {
    const closed = new AbortController();
    const signal = AbortSignal.any([lifetime, closed.signal]);
    const revoke = () => closed.abort();
    // The host budget includes provisioning and startup.
    const deadline = setTimeout(revoke, 120_000);
    async function authorize() {
      if (!signal.aborted && await current().catch(() => false) && !signal.aborted) return true;
      revoke();
      return false;
    }

    async function execute() {
      if (!await authorize()) return unavailable();
      const session = openSession({ signal, authorize });
      const { descriptor } = session;
      const digest = sha256HexNode(JSON.stringify([message, descriptor]));
      let state: 'ready' | 'starting' | 'running' = 'ready';

      async function exchange(value: unknown, aborted: AbortSignal) {
        if (signal.aborted || aborted.aborted) return unavailable();
        aborted.addEventListener('abort', revoke, { once: true });
        try {
          if (state === 'ready') {
            // Consume the only start before waiting for live authority.
            state = 'starting';
            const first = v.safeParse(begin, value);
            if (!first.success || first.output.digest !== digest || !await authorize()) return unavailable();
            state = 'running';
            return true;
          }
          if (state !== 'running') return unavailable();
          return await session.exchange(value);
        } catch {
          revoke();
          return unavailable();
        } finally {
          aborted.removeEventListener('abort', revoke);
        }
      }

      try {
        const report = await assignment.execute({ message, descriptor }, { signal, authorize, exchange });
        const answer = parseWholeTurnAnswer(report);
        // ACP supplies terminal counts, but no backend model receipt.
        // Preserve the reported usage without treating it as a price.
        if (answer.returnedModel !== null) return unavailable();
        if (!session.approved(answer.text) || !await authorize() || !session.approved(answer.text)) return unavailable();
        return answer;
      } finally {
        session.close();
      }
    }

    try {
      // Leave the supervisor the same six-second cleanup window as Stop.
      return await boundedCleanup(execute(), 120_000 + ASSIGNMENT_STOP_MS);
    } catch (error) {
      if (error instanceof AntigravityCleanupFailure) throw error;
      return unavailable();
    } finally {
      clearTimeout(deadline);
      revoke();
    }
  });
  return Object.freeze({
    runner: { ...runner, settleOnAlarmYield: true as const },
    sessionId: openSession.sessionId,
  });
}
