import { isDeepStrictEqual as same } from 'node:util';
import { reportInteractiveDelivery } from '../config/hosted-activity.ts';
import { installationScopeOf } from '../config/installation-scope.ts';
import type { StateDb } from '../state/state-db.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import { recordDeliveredSlackAgentMessage } from './public-context.ts';
import { observeHeldWorkspaceTurn, type WorkspaceTurnRecovery } from './workspace-turn-usage.ts';

export interface Publication extends Omit<WorkspaceTurnRecovery, 'host' | 'currentInTransaction'> {
  productTelemetry?: ProductTelemetryCapture;
  /** Fresh publication permission. Observation alone cannot release the answer. */
  publicationHost: WorkspaceTurnRecovery['host'] & Pick<WorkspaceTurnRecovery, 'currentInTransaction'>;
  /** The ordinary runner's explicit override, including null to omit the link. */
  publicUrl?: string | null;
  /** Time the owner sealed the successful result, bound to the grant. */
  completedAt: number;
  /**
   * Consume once on this installation database. The owner verifies original
   * writer retirement, sealed revision, present read and delivery permissions,
   * original fees and no pending effects, including credit. Bind the approved
   * render, presentation and footer, completion time, deadline and Stop.
   * Synchronous only. No external work or nested commit.
   */
  consumeInTransaction(
    target: Publication['binding']['target'], receipt: Publication['binding']['receipt'], renderDigest: string,
    completedAt: number,
  ): boolean;
}

type HeldJob = NonNullable<ReturnType<Publication['stores']['turnJobs']['heldWorkspaceTurn']>>;

// Call synchronously on return from the receipt commit. The local context
// store writes before the first await. Keep it outside that transaction so
// a deleted Agent or retired conversation cannot undo confirmed delivery.
// Only single-part plain replies without files or cards reach this path.
export async function completeReply(
  { config, job, messageTs, approvedOutput, released, env, productTelemetry }: {
    config: Publication['stores']['config'];
    job: HeldJob;
    messageTs: string;
    approvedOutput: string;
    released: boolean;
    env: Publication['env'];
    productTelemetry: ProductTelemetryCapture | undefined;
  },
) {
  const { turn, assignment } = job;
  try {
    await recordDeliveredSlackAgentMessage(config, turn, assignment, { messageTs, text: approvedOutput });
  } catch { /* A lost thread record is never grounds to repeat the post. */ }
  // A late Stop or fold can keep the job held after the message is visible.
  if (!released) return;
  try {
    productTelemetry?.capture({
      event: 'run_completed', workspaceId: turn.workspaceId, agentId: assignment.agentId,
      triggerKind: 'interactive', outcome: 'succeeded',
    });
  } catch { /* Product telemetry is independent of hosted activity. */ }
  try {
    const scope = installationScopeOf(env);
    if (scope) await reportInteractiveDelivery(scope.installationId);
  } catch { /* The job and delivery are already final. */ }
}

export function plainReply(intent: unknown) {
  return intent === undefined ||
    same(intent, { disposition: 'reply', reason: 'substantive_request' }) ||
    same(intent, { disposition: 'reply', reason: 'classifier_fallback' });
}

export function requireCommit(value: unknown): asserts value {
  if (!value) throw new Error('Reply publication was not confirmed.');
}

// Borrow the installation transaction for the existing synchronous store
// methods. They have no independent commit or rollback here. Any failure,
// even if a store catches it, must abort the outer transaction.
export function commitTogether<R>(db: StateDb, commit: (tx: StateDb) => R): R {
  return db.transaction(() => {
    let open = true;
    function borrow<T>(fn: () => T): T {
      requireCommit(open);
      try {
        const result = fn();
        requireCommit(!result || typeof result !== 'object' || !('then' in result) || typeof result.then !== 'function');
        return result;
      } catch (error) {
        open = false;
        throw error;
      }
    }
    const tx: StateDb = {
      schema: 'attach',
      get: (...args) => borrow(() => db.get(...args)),
      all: (...args) => borrow(() => db.all(...args)),
      run: (...args) => borrow(() => db.run(...args)),
      exec: sql => borrow(() => db.exec(sql)),
      transaction: borrow,
    };
    try {
      const result = borrow(() => commit(tx));
      requireCommit(open);
      return result;
    } finally {
      open = false;
    }
  });
}

// Only retain answer text when the publication grant covers the same
// settlement as the ordinary metadata-only observation.
export async function observeReply(input: Publication, purpose: 'web_reply' | 'slack_reply') {
  const host = input.publicationHost;
  let text: string | undefined;
  const observed = await observeHeldWorkspaceTurn({
    ...input,
    currentInTransaction: (target, receipt) => host.currentInTransaction(target, receipt),
    host: {
      current: target => host.current(target),
      async readSettlement(target) {
        const saved = structuredClone(await host.readSettlement(target));
        text = saved?.answer.text;
        return saved;
      },
    },
  }, purpose);
  if (observed && text) return { ...observed, text };
}
