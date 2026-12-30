import { isDeepStrictEqual as same } from 'node:util';
import { requireInstallationScope } from '../config/installation-scope.ts';
import { outsideTurnReads } from '../config/turn-reads.ts';
import { sha256HexNode } from '../security/digest.ts';
import { UsageStoreLogic } from '../usage/store.ts';
import { WebChatStoreLogic } from '../web-chat/store.ts';
import { opaqueId } from '../work/opaque-id.ts';
import { WorkStoreLogic } from '../work/store.ts';
import { agentAvatarUrlForPresentation } from './agent-presence/avatar-assets.ts';
import { selectSlackPresentationOwner, SlackStateLogic } from './claim-store.ts';
import { localSlackPublicUrl } from './credentials.ts';
import { SlackRunPresentationStoreLogic } from './run-presentations.ts';
import { slackAgentThreadKey } from './thread-key.ts';
import { TurnJobStoreLogic } from './turn-jobs.ts';
import { commitTogether, completeReply, observeReply, plainReply, requireCommit, type Publication } from './workspace-reply.ts';
import { renderAnswer, writeAnswer } from './workspace-web-presentation.ts';

const firstExecution = [
  'work.execution_created', 'work.execution_invoked', 'work.execution_route_recorded', 'work.input_prepared', 'work.run_admitted',
];
const delivered = [...firstExecution, 'work.execution_settled', 'work.response_recorded',
  'work.delivery_started', 'work.delivery_delivered'].sort();

export interface WebReplyReads {
  /** Only the owner can attest to successful reads of this same Web Chat
   * thread. Verify the original manifest, results, channel and root, then
   * recheck every source message and permission in consumeInTransaction. */
  reads?: 'original_thread';
}

// The prompt can be identical for different declarations. Check the
// complete saved schema before asking for permission to release the reply.
export async function webReplyCatalog(tools: Publication['binding']['tools']) {
  if (same(tools, [])) return true;
  if (!Array.isArray(tools) || tools.length !== 1 || tools[0]?.name !== 'read_slack_thread') return false;
  const { wholeTurnThreadDeclaration } = await import('./whole-turn-readers.ts');
  return same(tools, [wholeTurnThreadDeclaration()]);
}

/**
 * Local owner only. The grant must bind the exact launch, chat generation,
 * revisions and confirmed chat fee. Only context or verified original thread
 * reads are eligible, without any task, credit, other tool or pending effect.
 * Deliver and record the measured result in one installation transaction.
 * There is no runner, payment or remote send.
 * Core handles context and completion notifications. The caller must not
 * repeat them. Undefined includes a lost commit acknowledgement. Inspect
 * durable state without starting another operation to discover the outcome.
 */
export function publishHeldWorkspaceWebReply(request: Publication & WebReplyReads): Promise<'delivered' | undefined> {
  return outsideTurnReads(async () => {
    try {
      const input = { ...request, binding: structuredClone(request.binding) };
      const { stores, runId, publicationHost: host, binding, env, now = Date.now, consumeInTransaction, completedAt } = input;
      if (!host || typeof host.currentInTransaction !== 'function') return;
      if (typeof consumeInTransaction !== 'function' || binding.uploads.length || !input.slack ||
          !Number.isSafeInteger(completedAt) || !await webReplyCatalog(binding.tools) ||
          input.reads !== (binding.tools.length ? 'original_thread' : undefined)) return;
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

      const observed = await observeReply(input, 'web_reply');
      if (!observed?.access) return;
      const { text } = observed;
      const { job, run, attempt, binding: workBinding } = observed.original;
      if (attempt.modelInvocationStatus !== 'invoked' || completedAt < attempt.startedAt || job.turn.interactionIntent ||
          job.id !== measured.operation.operationId || presentation.bindingId !== run.bindingId ||
          presentation.workBindingGeneration !== workBinding.generation) return;
      // Match a frozen Agent to the identity available at admission. The
      // original Chickpea fallback must never acquire a new persona.
      const senderCurrent = () => {
        if (presentation.owner.kind === 'chickpea') return true;
        const scope = requireInstallationScope(env);
        const { agent } = job.assignment;
        const { speaker } = job.turn;
        if (!scope || speaker?.kind !== 'chickpea_as_agent' || presentation.owner.kind !== 'selected_agent') return false;
        const current = config.getAgent(agent.id);
        const avatarUrl = agentAvatarUrlForPresentation(agent, publicUrl, scope.installationId);
        if (!avatarUrl || !agent.slackPresence || current.name !== agent.name ||
            !same(current.slackPresence?.avatar, agent.slackPresence.avatar)) return false;
        return same(presentation.owner, selectSlackPresentationOwner({
          installationHealth: installation.health, agentId: agent.id, agentName: agent.name,
          speaker, conversationKind: 'im', slackPresence: agent.slackPresence, avatarUrl,
        }));
      };
      if (!senderCurrent()) return;
      const render = renderAnswer(job, presentation, text, publicUrl);
      const { method, approvedOutput, renderedPayload } = render;
      const digest = sha256HexNode(renderedPayload);
      const { target, receipt } = observed.binding;

      const messageTs = commitTogether(db, tx => {
        const at = now();
        requireCommit(Number.isSafeInteger(at) && at >= measurement.observedAt &&
          request.stores === stores && request.runId === runId && request.publicationHost === host &&
          request.env === env && request.publicUrl === input.publicUrl && resolveUrl() === publicUrl &&
          request.consumeInTransaction === consumeInTransaction && request.completedAt === completedAt &&
          request.reads === input.reads && same(request.binding, binding) &&
          same(config.getWorkspaceInstallation(workspaceId), installation) &&
          same(chat.live(workspaceId, channelId), conversation) && same(presentations.get(runId), presentation) &&
          senderCurrent() &&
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
        requireCommit(same(other, {}) && plainReply(interactionIntent));
        // The completed operation above must match. No insertion, timestamp
        // change, fallback or repricing is accepted on this path.
        const check = new UsageStoreLogic(tx, now);
        requireCommit(check.reconcileWorkspaceTurn(observed.admission, observed.terminal, observed.current) === 'existing');
        requireCommit(consumeInTransaction(target, receipt, digest, completedAt) === true && request.reads === input.reads);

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
        return ts;
      });
      await completeReply({
        config, job, env, approvedOutput, messageTs, released: true, productTelemetry: input.productTelemetry,
      });
      return 'delivered' as const;
    } catch {
      // A failed commit or a lost acknowledgement cannot confirm delivery.
      return;
    }
  });
}
