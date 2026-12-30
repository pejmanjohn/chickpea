import { isDeepStrictEqual as same } from 'node:util';
import { outsideTurnReads } from '../config/turn-reads.ts';
import { sha256HexNode } from '../security/digest.ts';
import type { StateDb } from '../state/state-db.ts';
import { UsageStoreLogic } from '../usage/store.ts';
import { WebChatStoreLogic } from '../web-chat/store.ts';
import { opaqueId } from '../work/opaque-id.ts';
import { WorkStoreLogic } from '../work/store.ts';
import { SlackStateLogic } from './claim-store.ts';
import { localSlackPublicUrl } from './credentials.ts';
import { SlackRunPresentationStoreLogic } from './run-presentations.ts';
import { slackAgentThreadKey } from './thread-key.ts';
import { TurnJobStoreLogic } from './turn-jobs.ts';
import { observeHeldWorkspaceTurn, type WorkspaceTurnRecovery } from './workspace-turn-usage.ts';
import { renderAnswer, writeAnswer } from './workspace-web-presentation.ts';

interface Publication extends Omit<WorkspaceTurnRecovery, 'host' | 'currentInTransaction'> {
  /** Fresh publication permission. Observation alone cannot release the answer. */
  publicationHost: WorkspaceTurnRecovery['host'] & Pick<WorkspaceTurnRecovery, 'currentInTransaction'>;
  /** The ordinary runner's explicit override, including null to omit the link. */
  publicUrl?: string | null;
  /** Time the owner sealed the successful result, bound to the grant. */
  completedAt: number;
  /**
   * Separate authority for a first reply. The host above must already
   * require the original writer to have retired, the sealed revision and
   * exact context-only launch to match, the chat fee to be confirmed and
   * no task, credit, outstanding tool or other effect to remain.
   *
   * Consume once on this installation database. Bind the verified answer
   * and render to that grant, its original chat and presentation revisions,
   * bot, footer settings and current deadline. Check Stop, including owner
   * revocation independent of the queue. No external work or nested commit.
   */
  consumeInTransaction(
    target: Publication['binding']['target'], receipt: Publication['binding']['receipt'], renderDigest: string,
    completedAt: number,
  ): boolean;
}

function requireCommit(value: unknown): asserts value {
  if (!value) throw new Error('Web Chat publication was not confirmed.');
}

// Borrow the installation transaction for the existing synchronous store
// methods. They have no independent commit or rollback here. Any failure,
// even if a store catches it, must abort the outer transaction.
function commitTogether(db: StateDb, commit: (tx: StateDb) => void) {
  db.transaction(() => {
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
      borrow(() => commit(tx));
      requireCommit(open);
    } finally {
      open = false;
    }
  });
}

const firstExecution = [
  'work.execution_created', 'work.execution_invoked', 'work.execution_route_recorded', 'work.input_prepared', 'work.run_admitted',
];
const delivered = [...firstExecution, 'work.execution_settled', 'work.response_recorded',
  'work.delivery_started', 'work.delivery_delivered'].sort();

/**
 * Local owner only. Deliver an already measured result in a single
 * installation transaction. There is no runner, payment or remote send.
 * Only 'delivered' permits ordinary post-commit notification. Undefined
 * includes a lost commit acknowledgement. Inspect durable state in that
 * case, never start another operation to discover the first one's outcome.
 */
export function publishHeldWorkspaceWebReply(request: Publication): Promise<'delivered' | undefined> {
  return outsideTurnReads(async () => {
    try {
      const input = { ...request, binding: structuredClone(request.binding) };
      const { stores, runId, publicationHost: host, binding, env, now = Date.now, consumeInTransaction, completedAt } = input;
      if (!host || typeof host.currentInTransaction !== 'function') return;
      if (typeof consumeInTransaction !== 'function' || binding.tools.length || binding.uploads.length ||
          binding.memoryEpoch !== 1 || !input.slack || !Number.isSafeInteger(completedAt)) return;
      const { config, work, usage, presentations } = stores;
      const db = config.db;
      const resolveUrl = () => input.publicUrl !== undefined ? input.publicUrl ?? undefined : localSlackPublicUrl(env, stores.settings);
      const publicUrl = resolveUrl();
      const presentation = presentations.get(runId);
      if (presentation?.schemaVersion !== 3 || presentation.runFencingToken !== 0) return;
      const { workspaceId, channelId } = presentation.root;
      const installation = config.getWorkspaceInstallation(workspaceId);
      const botUserId = installation?.botUserId;
      const measured = usage.getOperationByRunId(runId);
      if (!botUserId || measured?.operation.status !== 'completed' || measured.measurements.length !== 1) return;
      const measurement = measured.measurements[0];
      if (!measurement || completedAt > measurement.observedAt) return;
      const chat = await stores.webChat();
      const conversation = chat.live(workspaceId, channelId);
      if (!conversation) return;

      // Only this grant can retain the text during verification. The usage
      // reader itself remains metadata-only and verifies the same completion.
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
      }, 'web_reply');
      if (!observed?.access || !text) return;
      const { job, run, attempt, binding: workBinding } = observed.original;
      if (attempt.modelInvocationStatus !== 'invoked' || completedAt < attempt.startedAt || job.turn.interactionIntent ||
          job.id !== measured.operation.operationId || presentation.bindingId !== run.bindingId ||
          presentation.workBindingGeneration !== workBinding.generation) return;
      const render = renderAnswer(job, presentation, text, publicUrl);
      const { method, approvedOutput, renderedPayload } = render;
      const digest = sha256HexNode(renderedPayload);
      const { target, receipt } = observed.binding;

      commitTogether(db, tx => {
        const at = now();
        requireCommit(Number.isSafeInteger(at) && at >= measurement.observedAt &&
          request.stores === stores && request.runId === runId && request.publicationHost === host &&
          request.env === env && request.publicUrl === input.publicUrl && resolveUrl() === publicUrl &&
          request.consumeInTransaction === consumeInTransaction && request.completedAt === completedAt &&
          same(request.binding, binding) && same(config.getWorkspaceInstallation(workspaceId), installation) &&
          same(chat.live(workspaceId, channelId), conversation) && same(presentations.get(runId), presentation) &&
          presentations.getLatestThreadSessionGeneration(presentation.root) === presentation.sessionGeneration &&
          same(usage.getOperationByRunId(runId), measured) && !usage.getRunSteps(job.id) &&
          same(work.listAuditEvents(runId).map(event => event.eventType).sort(), firstExecution));
        // The queue records the ordinary reply decision separately from
        // the original send. An action or Slack artifact needs its own ending.
        const pending = tx.get('SELECT progress_json, stop_notice_at FROM turn_jobs WHERE id = ?', job.id);
        requireCommit(pending?.stop_notice_at === null && typeof pending.progress_json === 'string');
        const progress = JSON.parse(pending.progress_json);
        requireCommit(progress && typeof progress === 'object' && !Array.isArray(progress));
        const { usageTelemetry: _, interactionIntent, ...other } = progress;
        requireCommit(same(other, {}) && (interactionIntent === undefined ||
          same(interactionIntent, { disposition: 'reply', reason: 'substantive_request' }) ||
          same(interactionIntent, { disposition: 'reply', reason: 'classifier_fallback' })));
        // The completed operation above must match. No insertion, timestamp
        // change, fallback or repricing is accepted on this path.
        const check = new UsageStoreLogic(tx, now);
        requireCommit(check.reconcileWorkspaceTurn(observed.admission, observed.terminal, observed.current) === 'existing');
        requireCommit(consumeInTransaction(target, receipt, digest, completedAt) === true);

        const retention = env.TAG_RUN_BODY_RETENTION_DAYS;
        const writer = new WorkStoreLogic(tx, {
          now, env: { TAG_RUN_BODY_RETENTION_DAYS: typeof retention === 'string' ? retention : undefined },
        });
        const { fencingToken, id: executionId } = attempt;
        const settled = writer.settleRunExecution({
          executionId, fencingToken, outcome: 'succeeded', modelInvocationStatus: 'settled',
          rawSettlementStatus: 'whole_turn_succeeded', finishedAt: completedAt,
          rawSettlementRef: opaqueId('settlement', executionId + ':whole_turn_succeeded'),
        });
        requireCommit(settled.outcome === 'succeeded' && settled.finishedAt === completedAt);
        const response = writer.recordRunResponse({
          runId, executionId, fencingToken, sensitivity: 'private', approvedOutput, renderedPayload, recordedAt: at,
        });
        requireCommit(response.policyApprovedOutputRef && response.renderedPayloadRef &&
          writer.getContent(response.policyApprovedOutputRef, at)?.body === approvedOutput &&
          writer.getContent(response.renderedPayloadRef, at)?.body === renderedPayload);
        const attemptId = opaqueId('delivery', executionId + ':' + method);
        requireCommit(writer.claimRunDelivery({ runId, fencingToken, method, attemptId, startedAt: at },
          current => current.deliveryStatus === 'not_ready' && current.deliveryAttemptId === null && same(current, response)));

        const ts = writeAnswer({
          chat: new WebChatStoreLogic(tx, () => at), presentations: new SlackRunPresentationStoreLogic(tx, () => at),
          job, presentation, render, botUserId, publicUrl,
        });
        const deliveryRef = 'slack:' + channelId + ':' + ts;
        const final = writer.finalizeRunDelivery({
          runId, fencingToken, attemptId, outcome: 'delivered', terminalDisposition: 'succeeded', deliveryRef, finalizedAt: at,
        });
        requireCommit(final.status === 'settled' && final.deliveryStatus === 'delivered' && final.deliveryRef === deliveryRef);
        requireCommit(new TurnJobStoreLogic(tx, () => at).markDelivered(job.id).length === 0);
        new SlackStateLogic(tx, () => at).setActiveWork(slackAgentThreadKey(job.turn, job.assignment), job.id, false);
        const row = tx.get('SELECT status, delivered FROM turn_jobs WHERE id = ? AND run_id = ?', job.id, runId);
        requireCommit(row?.status === 'done' && row.delivered === 1 &&
          same(work.listAuditEvents(runId).map(event => event.eventType).sort(), delivered) &&
          same(usage.getOperationByRunId(runId), measured));
      });
      return 'delivered' as const;
    } catch {
      // Neither a callback failure nor a failed commit confirms delivery.
      return;
    }
  });
}
