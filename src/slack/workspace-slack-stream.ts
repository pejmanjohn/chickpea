import { isDeepStrictEqual as same } from 'node:util';
import type { WebClient } from '@slack/web-api';

import { antigravityModel } from '../config/whole-turn-selection.ts';
import { sha256HexNode } from '../security/digest.ts';
import { streamStartPayload, terminalFlueIdentity } from './agent-view-presentation.ts';
import { slackSessionGenerationFromTimestamp } from './claim-store.ts';
import type { readRunnerWorkspaceJob } from './held-workspace-turn.ts';
import { renderSlackReplyFooterBlock } from './message-format.ts';
import {
  allowsFirstWorkspacePost, type SlackPresentationMutation, type SlackRunPresentationStoreLogic, type SlackRunPresentationV3,
} from './run-presentations.ts';
import { slackConversationKind } from './thread-key.ts';
import { slackTimestampUnits } from './timestamp.ts';
import { validSlackTs } from './types.ts';
import { plainReply, requireCommit } from './workspace-reply.ts';
import { projectWorkspaceAnswer } from './workspace-slack-presentation.ts';

interface Answer {
  job: NonNullable<ReturnType<typeof readRunnerWorkspaceJob>>['job'];
  original: SlackRunPresentationV3;
  text: string;
  installationId: string;
  publicUrl: string | undefined;
}

type Intent = Readonly<{
  runId: string;
  operationId: string;
  projectionVersion: number;
  sessionGeneration: number;
  renderDigest: string;
}>;

interface FirstStream extends Answer {
  presentations: SlackRunPresentationStoreLogic;
  /** Synchronous runner ownership, deadline, Stop and local grant check. */
  current(): boolean;
  /** Bound to one launch and receipt. The installation independently
   * reconstructs the render and checks the original actor, app, current
   * permissions, billing and session before consuming its first attempt.
   * Only a fresh commit may return true, never a previously saved decision. */
  claim(intent: Intent): Promise<boolean>;
  /** Record the same installation attempt and its confirmed coordinate. */
  confirm(intent: Intent, messageTs: string): Promise<boolean>;
  /** Single attempts on the original app. No retries, updates or fallback. */
  start(input: Parameters<WebClient['chat']['startStream']>[0]): Promise<string | undefined>;
  stop(input: Parameters<WebClient['chat']['stopStream']>[0]): Promise<boolean>;
}

/** Derive the same one-part stream as the ordinary terminal presenter.
 * Each owner uses its own original job, presentation and approved answer. */
export function projectWorkspaceStream({ job, original: p, text, installationId, publicUrl }: Answer) {
  const { turn, assignment } = job;
  const { approvedOutput, footer } = projectWorkspaceAnswer(job, p, text, { installationId, publicUrl });
  const dm = slackConversationKind(turn) === 'im';
  const operationId = 'terminal_' + sha256HexNode(p.runId + ':answer:1').slice(0, 24);
  requireCommit(p.runFencingToken === 0 && allowsFirstWorkspacePost(p, operationId));
  // An untouched suggested checklist produces no task chunks. It must
  // still be exactly the one admitted for this request.
  requireCommit(p.plan ? same(turn.interactionIntent, {
    disposition: 'work', reason: 'substantive_request', checklist: p.plan.tasks.map(task => task.title),
  }) : plainReply(turn.interactionIntent));
  requireCommit(assignment.model === antigravityModel && assignment.modelUnavailable === true &&
    typeof assignment.workspaceTurnKey === 'string' && /^workspace_turn_v1_[0-9a-f]{40}$/.test(assignment.workspaceTurnKey) &&
    assignment.modelRoute === undefined && assignment.modelCredential === undefined && assignment.modelProblem === undefined &&
    job.msgKey === job.id && job.evtKey === 'evt:' + turn.eventId && turn.eventId &&
    !turn.agentAsk && !turn.frontDesk && !turn.edit && !turn.setupWake &&
    !turn.uiResponse && !turn.reactionTargetTs && !turn.coAddressed && !turn.managementApprovalProposalId &&
    !turn.managementProposalPending && !turn.approvedBrowserActionId &&
    (dm ? turn.source === 'dm_message' && /^D[A-Z0-9]+$/.test(turn.channelId) :
      ['app_mention', 'agent_mention', 'implicit_thread_reply'].includes(turn.source) && /^[CG][A-Z0-9]+$/.test(turn.channelId)) &&
    !!assignment.inAgentAppDm === (dm && turn.speaker?.kind === 'own_bot') &&
    (!turn.dmBotUserId || turn.speaker?.kind === 'own_bot' && turn.dmBotUserId === turn.speaker.botUserId));
  const method = 'slack_chat_stream' as const;
  const start = streamStartPayload(p, { markdownText: approvedOutput });
  const stop = { blocks: [renderSlackReplyFooterBlock(footer)] };
  const renderedPayload = JSON.stringify({ method, start, stop, terminalTaskStatus: 'complete' });
  return { method, approvedOutput, renderedPayload, operationId, start, stop };
}

/**
 * Original thread runner only. Reuse V3 terminal transitions but give the
 * runner just two transport calls. Even a definite rejection cannot enter
 * the ordinary presenter's fallback or repair flow. A hold never grants a
 * second attempt. The installation's receipt is authoritative across loss.
 */
export async function deliverWorkspaceSlackStream(input: FirstStream): Promise<'delivered' | 'held'> {
  try {
    const { presentations, current, claim, confirm, start, stop } = input;
    if (![current, claim, confirm, start, stop].every(port => typeof port === 'function')) return 'held';
    const { start: open, stop: close, renderedPayload, approvedOutput, operationId } = projectWorkspaceStream(input);
    const original = structuredClone(input.original);
    const { runId, sessionGeneration, projectionVersion, root, workBindingGeneration, runFencingToken } = original;
    const intent = Object.freeze({
      runId, operationId, sessionGeneration, projectionVersion, renderDigest: sha256HexNode(renderedPayload),
    });
    let local = original;
    function eligible() {
      return current() === true && presentations.getLatestThreadSessionGeneration(root) === sessionGeneration &&
        same(presentations.get(runId), local);
    }
    function advance(mutation: SlackPresentationMutation) {
      requireCommit(same(presentations.get(runId), local));
      const result = presentations.transition({
        runId, workBindingGeneration, runFencingToken, expectedProjectionVersion: local.projectionVersion,
        expectedStreamState: local.stream.state, mutation,
      });
      requireCommit(result.outcome === 'applied' && result.presentation.schemaVersion === 3);
      local = result.presentation;
    }
    // A title or activity receipt may land while a transport call is in
    // flight. Keep that newer row, but only for this exact stream and
    // terminal. Before the first call the entire original must match.
    function resume() {
      const latest = presentations.get(runId);
      requireCommit(latest?.schemaVersion === 3 && latest.projectionVersion >= local.projectionVersion &&
        latest.runId === runId && latest.turnJobId === local.turnJobId && latest.bindingId === local.bindingId &&
        latest.workBindingGeneration === workBindingGeneration && latest.runFencingToken === runFencingToken &&
        latest.sessionGeneration === sessionGeneration && same(latest.root, root) && same(latest.owner, local.owner) &&
        same(latest.stream, local.stream) && same(latest.terminalDelivery, local.terminalDelivery) &&
        !latest.continuations && !latest.midRunReplies);
      local = latest;
    }
    function unknown() {
      resume();
      advance({ kind: 'mark_unknown', degradationReason: 'unknown_effect' });
      advance({ kind: 'record_terminal_delivery_receipt', operationId, certainty: 'unknown' });
      return 'held' as const;
    }

    if (!eligible()) return 'held';
    advance({ kind: 'record_terminal_delivery_intent', operationId, result: 'answer' });
    advance({ kind: 'stream_start_intent' });
    if (!eligible() || await claim(intent) !== true || !eligible()) return 'held';

    let messageTs: string | undefined;
    try {
      messageTs = await start(open);
      requireCommit(validSlackTs(messageTs));
      const coordinate = slackSessionGenerationFromTimestamp(messageTs);
      const rootTs = slackTimestampUnits(root.threadTs);
      requireCommit(coordinate > sessionGeneration && rootTs !== null && BigInt(coordinate) > rootTs);
    } catch {
      return unknown();
    }
    // A Stop after dispatch cannot retract the already visible answer.
    // Seal only its own coordinate, even if another session now owns status.
    resume();
    advance({ kind: 'stream_started', messageTs, flue: terminalFlueIdentity(local) });
    advance({ kind: 'close_stream', outcome: 'terminal_only', terminalSuffixBytes: Buffer.byteLength(approvedOutput) });
    advance({ kind: 'mark_finalizing' });
    try {
      requireCommit(await stop({ channel: root.channelId, ts: messageTs, ...close }) === true);
    } catch {
      return unknown();
    }
    resume();
    advance({ kind: 'mark_artifact_delivered', outcome: 'terminal_only' });
    advance({ kind: 'record_terminal_delivery_receipt', operationId, certainty: 'acknowledged' });
    return await confirm(intent, messageTs) === true ? 'delivered' : 'held';
  } catch {
    return 'held';
  }
}
