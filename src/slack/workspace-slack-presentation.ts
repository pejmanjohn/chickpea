import { isDeepStrictEqual as same } from 'node:util';

import type { InstallationScope } from '../config/installation-scope.ts';
import { agentAppIsLive } from '../config/types.ts';
import type { StateDb } from '../state/state-db.ts';
import type { InteractiveRunClaim } from '../work/types.ts';
import { agentAvatarUrlForPresentation } from './agent-presence/avatar-assets.ts';
import { slackSessionGenerationFromTimestamp } from './claim-store.ts';
import type { readHeldWorkspaceJob } from './held-workspace-turn.ts';
import { canonicalSlackReplyText, replyFooterModelLabel, slackMarkdownPartFits } from './message-format.ts';
import { renderSlackReplyPart, slackReplyParts } from './reply-continuations.ts';
import {
  SlackRunPresentationStoreLogic, type SlackPresentationMutation, type SlackRunPresentationV3,
} from './run-presentations.ts';
import { resolvedAssignmentModel, turnReplySender } from './run-turn.ts';
import { slackConversationKind } from './thread-key.ts';
import { slackTimestampUnits } from './timestamp.ts';
import { slackClientMessageId } from './transport/message-id.ts';
import { validSlackTs } from './types.ts';
import { isWebConversationId } from './web-conversation-id.ts';

type Job = NonNullable<ReturnType<typeof readHeldWorkspaceJob>>;
type Presentation = SlackRunPresentationV3;

function requireState(ok: unknown): asserts ok {
  if (!ok) throw new Error('Slack reply could not be finalized.');
}

/** Render the approved checkpoint for the speaker chosen at admission.
 * The owner supplies the checked installation and its ordinary public URL. */
export function projectWorkspaceAnswer(
  job: Job, presentation: Presentation, text: string,
  { publicUrl, installationId }: InstallationScope & { publicUrl: string | undefined },
) {
  const { id, runId, turn, assignment } = job;
  const { workspaceId, channelId, threadTs, userId, messageTs, speaker } = turn;
  const { agent } = assignment;
  const { owner } = presentation;
  requireState(installationId && runId && runId === presentation.runId &&
    id === presentation.turnJobId && id === `msg:${channelId}:${messageTs}` &&
    workspaceId === assignment.workspaceId && channelId === assignment.channelId &&
    !isWebConversationId(channelId) && slackConversationKind(turn) !== 'mpim' &&
    validSlackTs(threadTs) && validSlackTs(messageTs) && userId && turn.actorMembershipId &&
    !turn.attachments?.length && !turn.attachmentIntake && !assignment.interactionMode && !assignment.threadGuest &&
    assignment.runtimeContract === 'chickpea-v1' && assignment.workspaceTurnKey && assignment.agentId === agent.id &&
    presentation.schemaVersion === 3 && same(presentation.compatibility, { sourceSchemaVersion: 3 }) &&
    presentation.sessionGeneration === slackSessionGenerationFromTimestamp(messageTs) &&
    same(presentation.root, { workspaceId, channelId, threadTs, requesterUserId: userId }) &&
    !presentation.continuations && !presentation.midRunReplies);
  // Only an untouched plan has no terminal task chunks to publish.
  requireState(!presentation.plan || presentation.plan.tasks.every(
    task => task.status === 'pending' && task.outcome === undefined && task.detail === undefined));

  if (speaker?.kind === 'own_bot') {
    requireState(agentAppIsLive(agent.slackPresence) && agent.slackPresence.app.botUserId === speaker.botUserId &&
      same(owner, { kind: 'agent_app', agentName: agent.name }));
  } else {
    // Chickpea can speak for an Agent with a live app in the main DM or
    // in a channel. Compare the frozen persona without choosing a bot again.
    const revision = agent.slackPresence?.avatar.revision;
    const avatarUrl = agentAvatarUrlForPresentation(agent, publicUrl, installationId);
    requireState(speaker?.kind === 'chickpea_as_agent' && !assignment.inAgentAppDm && avatarUrl &&
      revision !== undefined && Number.isSafeInteger(revision) && revision > 0 &&
      same(owner, { kind: 'selected_agent', persona: { name: agent.name, avatarUrl, avatarRevision: revision } }));
  }
  const sender = turnReplySender(assignment, owner, undefined);
  const modelLabel = replyFooterModelLabel({ agentModel: resolvedAssignmentModel(assignment), codingWorkerRan: false });
  requireState(modelLabel && typeof text === 'string' && text.trim() && text.length <= 16_384 &&
    Buffer.byteLength(JSON.stringify(text)) <= 48_000);
  // One unmodified Markdown part, with the same accessibility text and
  // Configure destination as the ordinary final presenter.
  const approvedOutput = canonicalSlackReplyText(text, 'markdown');
  requireState(approvedOutput === text && slackMarkdownPartFits(approvedOutput) &&
    same(slackReplyParts(approvedOutput, 'markdown'), [approvedOutput]));
  const footer = { agentName: sender.agentName, agentId: agent.id, modelLabel, publicUrl };
  return { sender, approvedOutput, footer };
}

export function projectPost(
  job: Job, presentation: Presentation, text: string, operationId: string,
  scope: InstallationScope & { publicUrl: string | undefined },
) {
  requireState(operationId.trim());
  const { sender, approvedOutput, footer } = projectWorkspaceAnswer(job, presentation, text, scope);
  const { channelId, threadTs } = job.turn;
  const { owner } = presentation;
  const rendered = renderSlackReplyPart(approvedOutput, 'markdown', { footer });
  requireState(rendered.text && rendered.blocks?.length === 2 &&
    same(rendered.blocks[0], { type: 'markdown', text: approvedOutput }) && rendered.blocks[1]?.type === 'context');
  const method = 'slack_chat_post_message' as const;
  const payload = {
    channel: channelId, thread_ts: threadTs, ...rendered,
    client_msg_id: slackClientMessageId(operationId),
    ...(owner.kind === 'selected_agent' ? { username: sender.agentName, icon_url: sender.agentAvatarUrl } : {}),
  };
  return { method, approvedOutput, renderedPayload: JSON.stringify({ method, payload }) };
}

// Both writes use the caller's synchronous installation transaction. Every
// refusal must roll back the accompanying Work and queue changes.
function currentStore(tx: StateDb, p: Presentation, fence: number, at: number) {
  requireState(tx.schema === 'attach' && p.schemaVersion === 3 && same(p.compatibility, { sourceSchemaVersion: 3 }) &&
    Number.isSafeInteger(at) && at >= p.updatedAt && p.updatedAt >= p.createdAt && fence === 2);
  const store = new SlackRunPresentationStoreLogic(tx, () => at);
  requireState(same(store.get(p.runId), p));
  const row = tx.get(
    `SELECT p.created_at, p.updated_at, p.finalized_at, p.hard_expires_at
     FROM slack_run_presentations p JOIN runs r ON r.id = p.run_id JOIN bindings b ON b.id = r.binding_id
     WHERE r.id = ? AND r.execution_authority = 'ledger' AND r.fencing_token = ?
       AND b.id = ? AND b.generation = ?`,
    p.runId, fence, p.bindingId, p.workBindingGeneration,
  );
  requireState(row && row.created_at === p.createdAt && row.updated_at === p.updatedAt &&
    row.finalized_at === null && Number.isSafeInteger(row.hard_expires_at) && Number(row.hard_expires_at) > at);
  return store;
}

function move(
  store: SlackRunPresentationStoreLogic, before: Presentation, mutation: SlackPresentationMutation,
  change: Partial<Presentation>, at: number,
): Presentation {
  const result = store.transition({
    runId: before.runId, workBindingGeneration: before.workBindingGeneration, runFencingToken: before.runFencingToken,
    expectedProjectionVersion: before.projectionVersion, expectedStreamState: before.stream.state, mutation,
  });
  const expected = { ...before, ...change, projectionVersion: before.projectionVersion + 1, updatedAt: at };
  requireState(result.outcome === 'applied' && result.presentation.schemaVersion === 3 &&
    same(result.presentation, expected) && same(store.get(before.runId), expected));
  return result.presentation;
}

const stagedPost = {
  state: 'fallback', acknowledgedByteLength: 0, slackAppendCursor: 0, presentationOutcome: 'terminal_only',
} as const;

function intent(operationId: string, certainty: 'pending' | 'acknowledged') {
  return { state: 'intended', result: 'answer', operation: { operationId, certainty } } as const;
}

/** Called after acquiring the first delivery lease and before claiming its post. */
export function stageIntent(
  tx: StateDb, presentation: Presentation, operationId: string, claim: Readonly<InteractiveRunClaim>, at: number,
): Presentation {
  const { fencingToken: fence, leaseOwner, leaseUntil, run } = claim;
  requireState(claim.phase === 'delivery' && run.id === presentation.runId && run.bindingId === presentation.bindingId &&
    run.fencingToken === fence && run.leaseOwner === leaseOwner && run.leaseUntil === leaseUntil && leaseUntil > at &&
    run.authorityEpoch === 1 && run.status === 'response_ready' && run.deliveryStatus === 'not_ready' &&
    run.deliveryAttemptId === null);
  const store = currentStore(tx, presentation, fence, at);
  const advanced = move(store, presentation, { kind: 'advance_run_fence', runFencingToken: fence }, {
    runFencingToken: fence,
  }, at);
  const pending = move(store, advanced, { kind: 'record_terminal_delivery_intent', operationId, result: 'answer' }, {
    terminalDelivery: intent(operationId, 'pending'), lifecyclePhase: 'terminal_intended', repairRequired: true,
  }, at);
  // The store validates the original opening status, lack of progressive
  // effects, current thread generation and lease against this exact intent.
  const staged = store.stageWorkspacePost({
    original: presentation, operationId, runFencingToken: fence, leaseOwner, leaseUntil, authorityEpoch: run.authorityEpoch,
  });
  const expected = { ...pending, stream: stagedPost, projectionVersion: pending.projectionVersion + 1 };
  requireState(same(staged, expected) && same(store.get(presentation.runId), expected));
  return staged;
}

/** Record only the confirmed post. A newer thread session can own cleanup. */
export function acknowledgeIntent(
  tx: StateDb, staged: Presentation, operationId: string, messageTs: string, at: number,
): Presentation {
  const store = currentStore(tx, staged, staged.runFencingToken, at);
  requireState(staged.lifecyclePhase === 'terminal_intended' && staged.repairRequired &&
    same(staged.stream, stagedPost) && same(staged.terminalDelivery, intent(operationId, 'pending')) &&
    same(staged.cleanup, { state: 'not_required' }));
  const units = slackTimestampUnits(messageTs);
  requireState(validSlackTs(messageTs) && units !== null && units > BigInt(staged.sessionGeneration));
  // The store checks that the coordinate belongs to no other run.
  const delivered = move(store, staged, { kind: 'mark_artifact_delivered', messageTs, outcome: 'fallback' }, {
    stream: { ...staged.stream, state: 'artifact_delivered', messageTs, presentationOutcome: 'fallback' },
  }, at);
  return move(store, delivered, { kind: 'record_terminal_delivery_receipt', operationId, certainty: 'acknowledged' }, {
    terminalDelivery: intent(operationId, 'acknowledged'),
  }, at);
}
