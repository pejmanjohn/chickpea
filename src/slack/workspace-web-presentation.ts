import { isDeepStrictEqual as same } from 'node:util';

import { CHICKPEA_AGENT_NAME } from '../config/agent-id.ts';
import { sha256HexNode } from '../security/digest.ts';
import type { WebChatStoreLogic } from '../web-chat/store.ts';
import type { WebChatConversation, WebChatRequest } from '../web-chat/types.ts';
import { streamStartPayload, terminalFlueIdentity } from './agent-view-presentation.ts';
import {
  canonicalSlackReplyText, renderSlackReplyFooterBlock, replyFooterModelLabel, slackMarkdownPartFits,
} from './message-format.ts';
import { slackReplyParts } from './reply-continuations.ts';
import type {
  SlackPresentationMutation, SlackRunPresentationStoreLogic, SlackRunPresentationV3,
} from './run-presentations.ts';
import { slackTimestampUnits } from './timestamp.ts';
import { isWebConversationId } from './web-conversation-id.ts';

type Job = NonNullable<ReturnType<WebChatStoreLogic['heldWorkspaceTurnInTransaction']>>;
type Presentation = SlackRunPresentationV3;

function requireState(ok: unknown): asserts ok {
  if (!ok) throw new Error('Web Chat reply could not be finalized.');
}

/** Only the first delivery of a held Web send with an acknowledged assistant status. */
function project(job: Job, p: Presentation, text: string, publicUrl: string | undefined) {
  const { turn, assignment } = job;
  const { workspaceId, channelId, threadTs, userId, messageTs } = turn;
  const persona = p.owner.kind === 'selected_agent' ? p.owner.persona : undefined;
  requireState(isWebConversationId(channelId) && turn.source === 'dm_message' && turn.channelType === 'im' &&
    userId && turn.actorMembershipId && !turn.attachments?.length && !turn.attachmentIntake &&
    assignment.runtimeContract === 'chickpea-v1' && assignment.workspaceTurnKey &&
    p.runId === job.runId && p.turnJobId === job.id && p.schemaVersion === 3 &&
    p.compatibility.sourceSchemaVersion === 3 && (persona || same(p.owner, { kind: 'chickpea' })) &&
    same(p.root, { workspaceId, channelId, threadTs, requesterUserId: userId }) &&
    Number.isSafeInteger(p.sessionGeneration) && BigInt(p.sessionGeneration) === slackTimestampUnits(messageTs));

  requireState((p.lifecyclePhase === 'admitted' || p.lifecyclePhase === 'active') &&
    same(p.stream, { state: 'absent', acknowledgedByteLength: 0, slackAppendCursor: 0 }) &&
    p.terminalDelivery.state === 'none' && p.cleanup.state === 'not_required' &&
    p.progressiveEligibility.status === 'pending' && p.progressiveIntent.status === 'unresolved' &&
    !p.repairRequired && !p.repair && !p.plan && !p.continuations && !p.midRunReplies && !p.title &&
    p.agentSession.desired === 'processing' && p.agentSession.acknowledged === 'processing' &&
    p.agentSession.operation?.certainty === 'acknowledged' && !p.agentSession.disposition &&
    p.activityProjection.surface === 'assistant_status' && p.activityProjection.state === 'visible' &&
    p.currentActivity?.generation === p.sessionGeneration && p.currentActivity.operation.certainty === 'acknowledged');

  // A checkpoint can only be delivered unchanged as a single Markdown part.
  const approvedOutput = canonicalSlackReplyText(text, 'markdown');
  requireState(approvedOutput === text && approvedOutput.trim() && slackMarkdownPartFits(approvedOutput) &&
    same(slackReplyParts(approvedOutput, 'markdown'), [approvedOutput]));
  const modelLabel = replyFooterModelLabel({ agentModel: assignment.model, codingWorkerRan: false });
  requireState(modelLabel);
  const footer = renderSlackReplyFooterBlock({
    agentId: assignment.agent.id, agentName: persona?.name ?? CHICKPEA_AGENT_NAME, modelLabel, publicUrl,
  });
  const method = 'slack_chat_stream' as const;
  const start = streamStartPayload(p, { markdownText: approvedOutput });
  const chunks = [{ type: 'markdown_text', text: approvedOutput }];
  const identity = persona ? { username: persona.name, icon_url: persona.avatarUrl } : {};
  requireState(same(start, {
    channel: channelId, thread_ts: threadTs, recipient_user_id: userId, recipient_team_id: workspaceId, chunks, ...identity,
  }));
  const stop = { blocks: [footer] };
  const renderedPayload = JSON.stringify({ method, start, stop, terminalTaskStatus: 'complete' });
  const sender = persona ? { senderName: persona.name, senderAvatar: persona.avatarUrl } : {};
  return { render: { method, approvedOutput, renderedPayload }, chunks, stop, sender, identity };
}

export function renderAnswer(job: Job, presentation: Presentation, text: string, publicUrl: string | undefined) {
  return project(job, presentation, text, publicUrl).render;
}

function readThread(chat: WebChatStoreLogic, job: Job): WebChatConversation {
  const { workspaceId, channelId, threadTs, messageTs, userId, actorMembershipId, eventId } = job.turn;
  function readSend(ts: string) {
    const result = chat.execute({ workspaceId, channelId, op: 'message', ts });
    requireState(result.ok);
    const { message, conversation } = result;
    requireState(message && message.ts === ts && message.author === userId && message.clientMessageId &&
      message.deletedAt === undefined && message.ephemeralRecipient === undefined && !message.files?.length &&
      message.threadTs === (ts === threadTs ? undefined : threadTs));
    return { message, conversation };
  }
  const { message, conversation } = readSend(messageTs);
  requireState(eventId === `web:${channelId}:${message.clientMessageId}` &&
    conversation.workspaceId === workspaceId && conversation.channelId === channelId &&
    conversation.rootTs === threadTs && conversation.agentId === job.assignment.agentId &&
    conversation.membershipId === actorMembershipId && conversation.slackUserId === userId &&
    !conversation.retiredAt && !conversation.openModal);
  if (messageTs !== threadTs) requireState(same(readSend(threadTs).conversation, conversation));
  const status = conversation.statusLine;
  requireState(status && typeof status === 'object' && 'method' in status && 'status' in status &&
    status.method === 'assistant.threads.setStatus' && typeof status.status === 'string' && status.status.trim());
  return conversation;
}

// Use the presenter's first-attempt operation IDs for this run.
function operation(prefix: 'terminal' | 'session' | 'cleanup', runId: string, action: string) {
  return `${prefix}_${sha256HexNode(`${runId}:${action}:1`).slice(0, 24)}`;
}

/**
 * The caller owns the exclusive delivery claim and the single installation
 * transaction around both stores. Any refusal must abort that transaction.
 */
export function writeAnswer({ chat, presentations, job, presentation, render, botUserId, publicUrl }: {
  chat: WebChatStoreLogic;
  presentations: SlackRunPresentationStoreLogic;
  job: Job;
  presentation: Presentation;
  render: ReturnType<typeof renderAnswer>;
  botUserId: string;
  publicUrl: string | undefined;
}): string {
  const { runId, root, sessionGeneration, workBindingGeneration, runFencingToken } = presentation;
  const { workspaceId, channelId, threadTs, requesterUserId } = root;
  const target = { workspaceId, channelId };
  const expected = project(job, presentation, render.approvedOutput, publicUrl);
  requireState(same(render, expected.render) && botUserId && botUserId !== requesterUserId &&
    same(presentations.get(runId), presentation) &&
    presentations.getLatestThreadSessionGeneration(root) === sessionGeneration);

  let current = presentation;
  function move(mutation: SlackPresentationMutation) {
    const result = presentations.transition({
      runId, workBindingGeneration, runFencingToken, mutation,
      expectedProjectionVersion: current.projectionVersion, expectedStreamState: current.stream.state,
    });
    requireState(result.outcome === 'applied' && result.presentation.schemaVersion === 3);
    const next = result.presentation;
    requireState(next.projectionVersion === current.projectionVersion + 1 && next.runId === runId &&
      next.turnJobId === job.id && next.bindingId === presentation.bindingId && next.runFencingToken === runFencingToken &&
      next.workBindingGeneration === workBindingGeneration && next.sessionGeneration === sessionGeneration &&
      same(next.root, root) && same(next.owner, presentation.owner));
    current = next;
    return next;
  }

  let conversation = readThread(chat, job);
  function change(request: Extract<WebChatRequest, { op: 'post' | 'append_stream' | 'set_status' }>) {
    const result = chat.execute(request);
    requireState(result.ok);
    const { updatedAt: _before, revision, statusLine, ...stable } = conversation;
    const { updatedAt: _after, revision: changed, statusLine: recorded, ...destination } = result.conversation;
    requireState(same(destination, stable) && changed === revision + 1 &&
      same(recorded, request.op === 'set_status' ? request.status ?? undefined : statusLine));
    conversation = result.conversation;
    return result.message;
  }

  const terminal = operation('terminal', runId, 'answer');
  move({ kind: 'record_terminal_delivery_intent', operationId: terminal, result: 'answer' });
  move({ kind: 'stream_start_intent' });
  const { chunks, stop, sender, identity } = expected;
  const { approvedOutput } = expected.render;
  const inserted = change({ ...target, op: 'post', botUserId, threadTs, text: approvedOutput, stream: chunks, ...sender });
  requireState(inserted && same(inserted, {
    ts: inserted.ts, threadTs, author: botUserId, text: approvedOutput, reactions: [], ...sender,
    revision: conversation.revision, createdAt: conversation.updatedAt, updatedAt: conversation.updatedAt,
    stream: { state: 'streaming', chunks },
  }));
  const { ts } = inserted;
  const units = slackTimestampUnits(ts);
  requireState(units !== null && units > BigInt(sessionGeneration));

  const flue = terminalFlueIdentity(presentation);
  move({ kind: 'stream_started', messageTs: ts, flue });
  const terminalSuffixBytes = Buffer.byteLength(approvedOutput);
  move({ kind: 'close_stream', outcome: 'terminal_only', terminalSuffixBytes });
  move({ kind: 'mark_finalizing' });
  const stopped = change({ ...target, op: 'append_stream', botUserId, ts, text: '', chunks: [], stop });
  requireState(stopped && same(stopped, {
    ...inserted, revision: conversation.revision, updatedAt: conversation.updatedAt,
    stream: { state: 'stopped', chunks }, blocks: stop.blocks,
  }));
  move({ kind: 'mark_artifact_delivered', outcome: 'terminal_only' });
  move({ kind: 'record_terminal_delivery_receipt', operationId: terminal, certainty: 'acknowledged' });

  requireState(presentations.getLatestThreadSessionGeneration(root) === sessionGeneration);
  const session = operation('session', runId, 'active');
  move({ kind: 'set_agent_session_desired', desired: 'active', operationId: session });
  change({ ...target, op: 'set_status', status: {
    method: 'agents.sessions.setStatus', status: 'active', initiator_user_id: requesterUserId, ...identity,
  } });
  move({ kind: 'record_agent_session_receipt', operationId: session, certainty: 'acknowledged', acknowledged: 'active' });

  const cleanup = operation('cleanup', runId, 'activity');
  move({ kind: 'record_cleanup_intent', operationId: cleanup, target: 'activity' });
  change({ ...target, op: 'set_status', status: null });
  move({ kind: 'record_cleanup_receipt', operationId: cleanup, certainty: 'acknowledged' });
  move({ kind: 'set_lifecycle_phase', phase: 'settled' });
  const finalized = move({ kind: 'mark_finalized' });
  requireState(finalized.lifecyclePhase === 'settled' && !finalized.repairRequired &&
    same(finalized.stream, { state: 'finalized', acknowledgedByteLength: 0, slackAppendCursor: 0,
      messageTs: ts, flue, terminalSuffixBytes, presentationOutcome: 'terminal_only' }) &&
    same(finalized.terminalDelivery, { state: 'intended', result: 'answer',
      operation: { operationId: terminal, certainty: 'acknowledged' } }) &&
    same(finalized.agentSession, { desired: 'active', acknowledged: 'active',
      operation: { operationId: session, certainty: 'acknowledged' } }) &&
    same(finalized.cleanup, { state: 'required', target: 'activity',
      operation: { operationId: cleanup, certainty: 'acknowledged' } }) &&
    same(finalized.activityProjection, { surface: 'assistant_status', state: 'cleared' }) &&
    same(presentations.get(runId), finalized));
  const saved = chat.execute({ ...target, op: 'message', ts });
  requireState(saved.ok && same(saved.message, stopped) && same(saved.conversation, conversation) &&
    saved.conversation.statusLine === undefined);
  return ts;
}
