import { isDeepStrictEqual as same } from 'node:util';
import { requireInstallationScope } from '../config/installation-scope.ts';
import { outsideTurnReads } from '../config/turn-reads.ts';
import { memoryConversationMatches, type MemoryScopeSlack } from '../memory/scope.ts';
import { sha256HexNode } from '../security/digest.ts';
import type { StateDb } from '../state/state-db.ts';
import { UsageStoreLogic } from '../usage/store.ts';
import { opaqueId } from '../work/opaque-id.ts';
import { WorkStoreLogic } from '../work/store.ts';
import { SlackStateLogic } from './claim-store.ts';
import { localSlackPublicUrl } from './credentials.ts';
import type { SlackRunPresentationV3 } from './run-presentations.ts';
import { slackAgentThreadKey, slackConversationKind } from './thread-key.ts';
import { TurnJobStoreLogic } from './turn-jobs.ts';
import { classifySlackUserForAdmission } from './user-classification.ts';
import { parseSlackDeliveryRef, type PersistedSlackDeliveryReceipt } from './web-client-presenter.ts';
import { commitTogether, completeReply, observeReply, plainReply, requireCommit, type Publication } from './workspace-reply.ts';
import { acknowledgeIntent, projectPost, stageIntent } from './workspace-slack-presentation.ts';

interface SlackPublication extends Publication {
  leaseOwner: string;
  /** The owner supplies the original bot and Agent grant, including for
   * the main app. It binds these fresh reads and the single post to that
   * same live credential generation, and rejects any reissued grant. */
  channel?: Readonly<{ reader: MemoryScopeSlack; botUserId: string; grantRevision: number }>;
  /** A single attempt using the original verified Slack app and speaker.
   * The host must bind this exact port and destination to its grant, ensure
   * a current deadline, and never retry a possibly successful call. */
  post(renderedPayload: string): Promise<PersistedSlackDeliveryReceipt>;
}

type Job = NonNullable<ReturnType<TurnJobStoreLogic['heldWorkspaceTurn']>>;

const channelReadMs = 10_000;

// This is the last async step before the claim. A slow or incomplete
// lookup never starts another attempt. Finding both IDs in an incomplete
// list is enough, just as it is on the ordinary delivery lease.
async function channelAccess(
  reader: MemoryScopeSlack, turn: Job['turn'], botUserId: string, privateChannel: boolean, now: () => number,
) {
  const start = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), channelReadMs);
    });
    const result = await Promise.race([timeout, Promise.all([
      reader.conversation(turn.channelId), reader.user(turn.userId), reader.members(turn.channelId),
    ])]);
    const elapsed = now() - start;
    if (!result || !Number.isSafeInteger(elapsed) || elapsed < 0 || elapsed >= channelReadMs) return false;
    const [conversation, actor, members] = result;
    const { facts } = conversation;
    return facts?.teamId === turn.workspaceId && facts.private === privateChannel &&
      !facts.shared && !facts.externallyShared && !facts.organizationShared && !facts.pendingShared &&
      actor.user?.id === turn.userId && classifySlackUserForAdmission(actor.user, turn.workspaceId, botUserId) === 'eligible_human' &&
      memoryConversationMatches(turn, botUserId, false, conversation, actor, members);
  } finally {
    clearTimeout(timer);
  }
}

// No folds or Stops, including a member that points to this head. Hold
// when another job already has work or newer activity on the same thread.
function queue(db: StateDb, job: Job, presentation: SlackRunPresentationV3) {
  const row = db.get('SELECT * FROM turn_jobs WHERE id = ? AND run_id = ?', job.id, job.runId);
  requireCommit(row && typeof row.thread_key === 'string' && row.thread_key && row.stop_notice_at === null &&
    row.status === 'recovery_required' && row.delivered === 0 && row.attempts === 1 &&
    row.fold_json === null && row.stop_json === null && typeof row.progress_json === 'string');
  const progress = JSON.parse(row.progress_json);
  requireCommit(progress && typeof progress === 'object' && !Array.isArray(progress));
  const { slackInteraction, interactionIntent, usageTelemetry: _, ...other } = progress;
  // An early decision is part of the admitted turn. A late decision lives
  // in progress. Neither can override the other or change a frozen plan.
  const admitted = job.turn.interactionIntent;
  requireCommit(same(other, {}) &&
    (admitted === undefined || interactionIntent === undefined || same(admitted, interactionIntent)));
  const intent = admitted === undefined ? interactionIntent : admitted;
  requireCommit(presentation.plan
    ? same(intent, {
      disposition: 'work', reason: 'substantive_request', checklist: presentation.plan.tasks.map(task => task.title),
    })
    : plainReply(intent));
  if (slackInteraction !== undefined) {
    const ack = slackInteraction?.acknowledgment;
    requireCommit(ack && same(slackInteraction, { acknowledgment: ack }) &&
      ack.channelId === job.turn.channelId && ack.messageTs === job.turn.messageTs);
  }
  requireCommit(!db.get(
    `SELECT 1 FROM turn_jobs WHERE id <> ? AND
       (json_extract(fold_json, '$.headId') = ? OR json_extract(stop_json, '$.headId') = ?
        OR (thread_key = ? AND (delivered = 0 OR enqueued_at >= ?))) LIMIT 1`,
    job.id, job.id, job.id, row.thread_key, Number(row.enqueued_at)));
  return row;
}

// A reply received during the post does not undo a confirmed delivery.
// Finish only this original job. A new Stop, fold or other queue decision
// still owns its row. Permit cleanup of the original reaction in flight.
function canFinish(db: StateDb, job: Job, original: ReturnType<typeof queue>) {
  const row = db.get(
    `SELECT * FROM turn_jobs WHERE id = ? AND run_id = ? AND NOT EXISTS (
       SELECT 1 FROM turn_jobs WHERE id <> ? AND
         (json_extract(fold_json, '$.headId') = ? OR json_extract(stop_json, '$.headId') = ?)
     )`, job.id, job.runId, job.id, job.id, job.id);
  if (!row) return false;
  if (same(row, original)) return true;
  if (!same({ ...row, progress_json: original.progress_json }, { ...original }) ||
      typeof row.progress_json !== 'string') return false;
  const progress = JSON.parse(String(original.progress_json));
  const ack = progress.slackInteraction?.acknowledgment;
  if (ack?.cleanup !== 'pending') return false;
  ack.cleanup = 'done';
  try {
    return same(JSON.parse(row.progress_json), progress);
  } catch {
    return false;
  }
}

/**
 * Local owner only. A first post after the previous writer retired. Keep
 * the job held until a confirmed Slack coordinate is recorded. No catch
 * here distinguishes an unsent post from a lost response. Core handles
 * context and completion notifications. The caller must not repeat them.
 * A confirmed receipt may coexist with a held job if a Stop or fold arrived
 * during the post. Such a reply gets context only.
 */
export function publishHeldWorkspaceSlackReply(request: SlackPublication): Promise<'delivered' | undefined> {
  return outsideTurnReads(async () => {
    try {
      const input = { ...request, binding: structuredClone(request.binding) };
      const { stores, runId, publicationHost, binding, env, now = Date.now, completedAt,
        leaseOwner, post, consumeInTransaction } = input;
      const scope = requireInstallationScope(env);
      if (!scope || !publicationHost || typeof publicationHost.currentInTransaction !== 'function' ||
          typeof post !== 'function' || typeof consumeInTransaction !== 'function' || !leaseOwner ||
          binding.uploads.length || !Number.isSafeInteger(completedAt)) return;
      const { work, usage, presentations, config, turnJobs } = stores;
      const { db } = config;
      const presentation = presentations.get(runId);
      const job = turnJobs.heldWorkspaceTurn(runId);
      const measured = usage.getOperationByRunId(runId);
      if (presentation?.schemaVersion !== 3 || !job ||
          measured?.operation.status !== 'completed' || measured.operation.operationId !== job.id ||
          measured.measurements.length !== 1 || usage.getRunSteps(job.id)) return;
      const measurement = measured.measurements[0];
      if (!measurement || completedAt > measurement.observedAt) return;
      const { channelId, workspaceId } = job.turn;
      const installation = config.getWorkspaceInstallation(workspaceId);
      if (!installation?.botUserId) return;
      const originalQueue = queue(db, job, presentation);
      const resolveUrl = () => input.publicUrl !== undefined ? input.publicUrl ?? undefined : localSlackPublicUrl(env, stores.settings);
      const publicUrl = resolveUrl();
      const observed = await observeReply(input, 'slack_reply');
      if (!observed || observed.access || !same(observed.original.job, job)) return;
      const { run, attempt, binding: workBinding } = observed.original;
      const { sourceVisibility: sensitivity } = workBinding;
      if (sensitivity === 'unknown' || completedAt < attempt.startedAt || run.authorityEpoch !== 1 ||
          presentation.bindingId !== run.bindingId || presentation.workBindingGeneration !== workBinding.generation) return;
      const { target, receipt } = observed.binding;
      const operationId = 'terminal_' + sha256HexNode(runId + ':first-post').slice(0, 24);
      const render = projectPost(job, presentation, observed.text, operationId, { ...scope, publicUrl });
      const { method, approvedOutput, renderedPayload } = render;
      const digest = sha256HexNode(JSON.stringify(render));
      const attemptId = opaqueId('delivery', runId + ':2:persisted');
      const unchanged = () => same(queue(db, job, presentation), originalQueue) &&
        same(config.getWorkspaceInstallation(workspaceId), installation) &&
        same(usage.getOperationByRunId(runId), measured) && !usage.getRunSteps(job.id);

      if (slackConversationKind(job.turn) !== 'im') {
        const { channel } = observed.original;
        const grant = input.channel;
        if (!channel || !grant || grant.botUserId !== channel.botUserId || grant.grantRevision !== channel.grantRevision ||
            !await channelAccess(grant.reader, job.turn, channel.botUserId, sensitivity === 'private', now)) return;
      }

      const pending = commitTogether(db, tx => {
        const at = now();
        requireCommit(Number.isSafeInteger(at) && at >= measurement.observedAt && unchanged() &&
          request.stores === stores && request.env === env && request.runId === runId &&
          request.completedAt === completedAt && request.publicationHost === publicationHost &&
          request.post === post && request.channel === input.channel && request.consumeInTransaction === consumeInTransaction &&
          request.leaseOwner === leaseOwner && request.publicUrl === input.publicUrl && resolveUrl() === publicUrl &&
          same(request.binding, binding) && same(presentations.get(runId), presentation));
        requireCommit(new UsageStoreLogic(tx, () => at).reconcileWorkspaceTurn(
          observed.admission, observed.terminal, observed.current) === 'existing');
        requireCommit(consumeInTransaction(target, receipt, digest, completedAt) === true);
        const retention = env.TAG_RUN_BODY_RETENTION_DAYS;
        const writer = new WorkStoreLogic(tx, {
          now: () => at, env: { TAG_RUN_BODY_RETENTION_DAYS: typeof retention === 'string' ? retention : undefined },
        });
        const { id: executionId, fencingToken } = attempt;
        const prior = attempt.modelInvocationStatus === 'settled';
        const execution = prior ? attempt : writer.settleRunExecution({
          executionId, fencingToken, outcome: 'succeeded', modelInvocationStatus: 'settled',
          rawSettlementStatus: 'whole_turn_succeeded', finishedAt: completedAt,
          rawSettlementRef: opaqueId('settlement', executionId + ':whole_turn_succeeded'),
        });
        // The original writer may have settled Work after sealing the
        // result. The host grant binds the seal. Preserve both timestamps.
        requireCommit(execution.finishedAt !== null && execution.finishedAt >= completedAt && execution.finishedAt <= at);
        const expected = prior ? run : { ...run, updatedAt: completedAt };
        let staged: SlackRunPresentationV3 | undefined;
        const claim = writer.claimHeldWorkspaceDelivery({
          response: { runId, executionId, fencingToken, sensitivity, approvedOutput, renderedPayload, recordedAt: at },
          lease: { authorityEpoch: run.authorityEpoch, ownerId: leaseOwner, claimedAt: at, leaseDurationMs: 60_000 },
          attemptId,
        }, (held, settled) => same(held, expected) && same(settled, execution) &&
          same(writer.getBinding(held.bindingId), workBinding) && unchanged() &&
          same(presentations.get(runId), presentation), leased => {
          staged = stageIntent(tx, presentation, operationId, leased, at);
          return true;
        });
        requireCommit(claim && staged && claim.run.deliveryMethod === method && unchanged() &&
          same(presentations.get(runId), staged) && claim.run.policyApprovedOutputRef && claim.run.renderedPayloadRef &&
          writer.getContent(claim.run.policyApprovedOutputRef, at)?.body === approvedOutput &&
          writer.getContent(claim.run.renderedPayloadRef, at)?.body === renderedPayload);
        return { claim, staged, execution };
      });

      // No await between confirmation of this claim and the one post.
      const { claim, staged, execution } = pending;
      const stillPending = () => same(work.getRun(runId), claim.run) && same(presentations.get(runId), staged) &&
        same(work.listRunExecutions(runId, 2), [execution]);
      const sending = now();
      requireCommit(stillPending() && unchanged() && Number.isSafeInteger(sending) && sending >= claim.run.updatedAt &&
        claim.leaseUntil - sending > 15_000 && claim.run.renderedPayloadRef);
      const body = work.getContent(claim.run.renderedPayloadRef, sending)?.body;
      requireCommit(body === renderedPayload);
      const result = await post(body);
      const coordinate = parseSlackDeliveryRef(result.deliveryRef);
      requireCommit(coordinate && coordinate.channelId === channelId && result.method === method &&
        result.deliveryRef === 'slack:' + channelId + ':' + coordinate.messageTs);
      const outcome = commitTogether(db, tx => {
        const at = now();
        requireCommit(Number.isSafeInteger(at) && at >= sending && at < claim.leaseUntil && stillPending());
        acknowledgeIntent(tx, staged, operationId, coordinate.messageTs, at);
        const final = new WorkStoreLogic(tx, { now: () => at }).finalizeRunDelivery({
          runId, fencingToken: claim.fencingToken, attemptId, outcome: 'delivered', terminalDisposition: 'succeeded',
          deliveryRef: result.deliveryRef, finalizedAt: at,
        });
        requireCommit(final.deliveryStatus === 'delivered' && final.status === 'settled' &&
          final.deliveryRef === result.deliveryRef);
        // The receipt belongs to the lease. Newer thread activity, usage
        // or installation updates cannot invalidate the confirmed coordinate.
        if (!canFinish(tx, job, originalQueue)) return;
        requireCommit(new TurnJobStoreLogic(tx, () => at).markDelivered(job.id).length === 0);
        new SlackStateLogic(tx, () => at).setActiveWork(slackAgentThreadKey(job.turn, job.assignment), job.id, false);
        const row = tx.get('SELECT status, delivered, attempts FROM turn_jobs WHERE id = ? AND run_id = ?', job.id, runId);
        requireCommit(row?.status === 'done' && row.delivered === 1 && row.attempts === 1);
        return 'delivered' as const;
      });
      await completeReply({
        config, job, env, approvedOutput, messageTs: coordinate.messageTs,
        released: outcome === 'delivered', productTelemetry: input.productTelemetry,
      });
      return outcome;
    } catch {
      return;
    }
  });
}
