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

type Summary = Readonly<{
  presentationDigest: string;
  operationId: string;
  renderDigest: string;
  terminalSuffixBytes: number;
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

function terminalId(runId: string) {
  return 'terminal_' + sha256HexNode(runId + ':answer:1').slice(0, 24);
}

function usableCoordinate(ts: string | undefined, { root, sessionGeneration }: SlackRunPresentationV3): ts is string {
  if (!validSlackTs(ts)) return false;
  const coordinate = slackSessionGenerationFromTimestamp(ts);
  const rootTs = slackTimestampUnits(root.threadTs);
  return coordinate > sessionGeneration && rootTs !== null && BigInt(coordinate) > rootTs;
}

/** Derive the same one-part stream as the ordinary terminal presenter.
 * Each owner uses its own original job, presentation and approved answer. */
export function projectWorkspaceStream({ job, original: p, text, installationId, publicUrl }: Answer) {
  const { turn, assignment } = job;
  const { approvedOutput, footer } = projectWorkspaceAnswer(job, p, text, { installationId, publicUrl });
  const dm = slackConversationKind(turn) === 'im';
  const operationId = terminalId(p.runId);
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
 * Keep the original job, approved text and both Slack payloads with the
 * installation. Only the summary is data for the runner. A fresh claim
 * must compare the entire summary and win the original durable attempt.
 */
export function prepareWorkspaceSlackStream(input: Omit<FirstStream, 'presentations'>) {
  const { current, claim, start, stop, confirm } = input;
  requireCommit([current, claim, start, stop, confirm].every(port => typeof port === 'function'));
  const original = structuredClone(input.original);
  const { runId, projectionVersion, sessionGeneration, root } = original;
  const render = projectWorkspaceStream({ ...input, original });
  const { operationId } = render;
  const renderDigest = sha256HexNode(render.renderedPayload);
  const summary: Summary = Object.freeze({
    presentationDigest: sha256HexNode(JSON.stringify(original)), operationId, renderDigest,
    terminalSuffixBytes: Buffer.byteLength(render.approvedOutput),
  });
  const intent = Object.freeze({ runId, operationId, projectionVersion, sessionGeneration, renderDigest });
  let phase: 'new' | 'claimed' | 'started' | 'stopped' | 'spent' = 'new';
  let coordinate: string | undefined;
  return {
    summary,
    async claim(request: Intent, proposed: Summary) {
      if (phase !== 'new') return false;
      phase = 'spent';
      if (!same(request, intent) || !same(proposed, summary) || current() !== true ||
          await claim(intent) !== true || current() !== true) return false;
      phase = 'claimed';
      return true;
    },
    async start() {
      if (phase !== 'claimed') return;
      phase = 'spent';
      if (current() !== true) return;
      const ts = await start(render.start);
      if (!usableCoordinate(ts, original)) return;
      coordinate = ts;
      phase = 'started';
      return ts;
    },
    // A later Stop can withhold a start, but cannot retract a visible
    // stream. Only its actual timestamp can close it and confirm delivery.
    async stop(ts: string) {
      if (phase !== 'started' || ts !== coordinate) return false;
      phase = 'spent';
      if (await stop({ channel: root.channelId, ts, ...render.stop }) !== true) return false;
      phase = 'stopped';
      return true;
    },
    async confirm(request: Intent, ts: string) {
      if (phase !== 'stopped' || !same(request, intent) || ts !== coordinate) return false;
      phase = 'spent';
      return await confirm(intent, ts) === true;
    },
  };
}

type PreparedStream = ReturnType<typeof prepareWorkspaceSlackStream> &
  Pick<FirstStream, 'original' | 'presentations' | 'current'>;

/** Combined owners use the very same render and V3 transitions. */
export async function deliverWorkspaceSlackStream(input: FirstStream): Promise<'delivered' | 'held'> {
  try {
    const { original, presentations, current } = input;
    return await deliverPreparedWorkspaceSlackStream({
      ...prepareWorkspaceSlackStream(input), original, presentations, current,
    });
  } catch {
    return 'held';
  }
}

/**
 * Original thread runner only. Reuse V3 terminal transitions but give the
 * runner just two transport calls. Even a definite rejection cannot enter
 * the ordinary presenter's fallback or repair flow. A hold never grants a
 * second attempt. The installation's receipt is authoritative across loss.
 */
export async function deliverPreparedWorkspaceSlackStream(input: PreparedStream): Promise<'delivered' | 'held'> {
  try {
    const { presentations, current, claim, confirm, start, stop } = input;
    if (![current, claim, confirm, start, stop].every(port => typeof port === 'function')) return 'held';
    const original = structuredClone(input.original);
    const { runId, sessionGeneration, projectionVersion, root, workBindingGeneration, runFencingToken } = original;
    const { operationId, renderDigest, terminalSuffixBytes } = input.summary;
    const summary = Object.freeze({
      presentationDigest: sha256HexNode(JSON.stringify(original)), operationId, renderDigest, terminalSuffixBytes,
    });
    requireCommit(same(input.summary, summary) && operationId === terminalId(runId) &&
      typeof renderDigest === 'string' && /^[0-9a-f]{64}$/.test(renderDigest) &&
      Number.isSafeInteger(terminalSuffixBytes) && terminalSuffixBytes > 0 && terminalSuffixBytes <= 48_000 &&
      runFencingToken === 0 && allowsFirstWorkspacePost(original, operationId));
    const intent = Object.freeze({ runId, operationId, sessionGeneration, projectionVersion, renderDigest });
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
    if (!eligible() || await claim(intent, summary) !== true || !eligible()) return 'held';

    let messageTs: string | undefined;
    try {
      messageTs = await start();
      requireCommit(usableCoordinate(messageTs, original));
    } catch {
      return unknown();
    }
    // A Stop after dispatch cannot retract the already visible answer.
    // Seal only its own coordinate, even if another session now owns status.
    resume();
    advance({ kind: 'stream_started', messageTs, flue: terminalFlueIdentity(local) });
    advance({ kind: 'close_stream', outcome: 'terminal_only', terminalSuffixBytes });
    advance({ kind: 'mark_finalizing' });
    try {
      requireCommit(await stop(messageTs) === true);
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
