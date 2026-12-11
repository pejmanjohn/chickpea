import type { SlackInteractionProgress, SlackInteractionProgressPatch } from '../config/state-rpc.ts';
import type { RunnerTurnJobView } from './turn-jobs.ts';
import { isWebConversationId, WEB_CONVERSATION_ID_GLOB } from './web-conversation-id.ts';

/**
 * A build's web conversation level. A consumer compares its own build's level
 * with the level a turn needs as it takes the turn up, never a report.
 *
 * - 0: runs nothing in a web conversation. A build from before the level, and
 *   an object that cannot be asked, count as 0.
 * - 1: runs a web turn to its end: the web conversation store, the
 *   authorization rerun before dispatch, and web delivery.
 *
 * Raise it in the change that completes what the new level names. Level 1
 * still waits for the transcript erase on Node and on a standalone
 * Cloudflare installation: the store methods, the authorization rerun and
 * the purge are in this build, but a build at level 1 may hold conversation
 * text, and a retired conversation is purged only after its transcript.
 */
export const BUILD_WEB_CONVERSATION_LEVEL: number = 0;

/** The level a build needs to run, repair, or reattach a turn in a web conversation. */
export const WEB_TURN_NEEDS_LEVEL = 1;

/** How soon a consumer looks again at a web turn it left pending. */
export const WEB_CONVERSATION_SUPPORT_RETRY_MS = 5_000;

/**
 * How long a web turn waits, from its admission, for a build that can run it.
 * A deploy leaves an object on its old build for about five minutes, and an
 * alarm ends within fifteen.
 */
export const WEB_CONVERSATION_SUPPORT_WAIT_MS = 15 * 60_000;

export const WEB_CONVERSATION_UNSUPPORTED_REASON = 'web_conversation_unsupported';

/**
 * How long a dispatched web turn may go without its Flue run settling before
 * it is ended as not runnable. No turn runs for a day. Once its conversation
 * is retired nothing it writes is kept, so it is ended as soon as a turn's
 * own time is over.
 */
export const WEB_TURN_SETTLEMENT_DEADLINE_MS = 24 * 60 * 60_000;
export const RETIRED_WEB_TURN_SETTLEMENT_DEADLINE_MS = 15 * 60_000;

/**
 * Why a web turn's preflight failed: its conversation was replaced, or its
 * person may no longer chat with its Agent. Final unless the preflight says
 * it may be asked again.
 */
export const WEB_TURN_REFUSED_REASON = 'web_conversation_refused';

/** True for the preflight's final refusal of a web turn, whichever module raised it. */
export function isWebTurnRefusal(error: unknown): boolean {
  const { reasonCode, retryable } = (error ?? {}) as { reasonCode?: unknown; retryable?: unknown };
  return reasonCode === WEB_TURN_REFUSED_REASON && retryable === false;
}

/** The operator's line for a web turn refused where it would have run. It makes no Slack call. */
export function logWebTurnRefused(): void {
  console.warn('[chickpea] A web conversation turn ended as not runnable: its conversation was replaced, or its person may no longer chat with its Agent');
}

/** True for a conversation a build at `level` runs nothing in. */
export function webTurnAwaitsSupport(channelId: string, level = BUILD_WEB_CONVERSATION_LEVEL): boolean {
  return level < WEB_TURN_NEEDS_LEVEL && isWebConversationId(channelId);
}

/**
 * What a consumer at `level` does with a turn: `supported` runs it, `awaited`
 * leaves it with no attempt spent, and `abandoned` ends it as not runnable
 * once the wait is over. A row with no admission time has waited.
 */
export type WebTurnSupport = 'supported' | 'awaited' | 'abandoned';

export function webTurnSupport(
  job: { turn: { channelId: string }; enqueuedAt?: number },
  now: number,
  level = BUILD_WEB_CONVERSATION_LEVEL,
): WebTurnSupport {
  if (!webTurnAwaitsSupport(job.turn.channelId, level)) return 'supported';
  return webWaitOpen(job, now) ? 'awaited' : 'abandoned';
}

/** A SQLite GLOB of the conversations this build runs nothing in. */
export const UNSUPPORTED_CHANNEL_GLOB = BUILD_WEB_CONVERSATION_LEVEL < WEB_TURN_NEEDS_LEVEL ? WEB_CONVERSATION_ID_GLOB : '';

/** True while a turn is within its wait. */
export function webWaitOpen(job: { enqueuedAt?: number }, now: number): boolean {
  return now - (job.enqueuedAt ?? 0) < WEB_CONVERSATION_SUPPORT_WAIT_MS;
}

/** The operator's line for a web turn ended as not runnable. It makes no Slack call. */
export function logWebTurnNotRunnable(): void {
  console.warn(
    `[chickpea] A web conversation turn ended as not runnable: no build that runs web turns took it up within ${WEB_CONVERSATION_SUPPORT_WAIT_MS / 60_000} minutes`,
  );
}

/**
 * The row a state store answers a runner's `begin` with. A web turn goes to
 * no runner while the runner or the store is below the level it needs. The
 * call fails while the turn waits, so the runner keeps the job and asks
 * again. Once the wait is over the store ends the row.
 */
export function runnerBeginView(
  turnJobs: { runnerView(id: string): RunnerTurnJobView; markError(id: string): void },
  id: string,
  runnerLevel: unknown,
  now: number,
  storeLevel = BUILD_WEB_CONVERSATION_LEVEL,
): RunnerTurnJobView {
  const level = Math.min(storeLevel, typeof runnerLevel === 'number' && Number.isSafeInteger(runnerLevel) ? runnerLevel : 0);
  const view = turnJobs.runnerView(id);
  if (view.status !== 'pending' || !view.job) return view;
  const support = webTurnSupport(view.job, now, level);
  if (support === 'supported') return view;
  if (support === 'awaited') throw new Error('This runner cannot run a turn in a web conversation.');
  turnJobs.markError(id);
  logWebTurnNotRunnable();
  return turnJobs.runnerView(id);
}

/**
 * The web conversation a proposal was made in, by its coordinates, never
 * typed text: the approver's own conversation, or the one the proposal's
 * approval scope names. Undefined for a proposal made anywhere else.
 */
export function webProposalConversation(
  origin: { kind: string; workspaceId?: string; channelId?: string },
  scopeKey: string | undefined,
): { workspaceId: string; channelId: string } | undefined {
  if (origin.kind === 'slack' && origin.workspaceId && isWebConversationId(origin.channelId)) {
    return { workspaceId: origin.workspaceId, channelId: origin.channelId };
  }
  const [door, workspaceId, channelId] = scopeKey?.split(':') ?? [];
  return door === 'slack' && workspaceId && isWebConversationId(channelId) ? { workspaceId, channelId } : undefined;
}

/**
 * Refuses a web conversation's proposal on a build or a store that applies
 * none. Not a ManagementError: nothing posts.
 */
export function refuseWebProposal(reason: string): never {
  console.warn(`[chickpea] A management approval from a web conversation was refused: ${reason}`);
  throw new Error('This build cannot apply a change proposed in a web conversation.');
}

/** Closes a Slack interaction cleanup no build will run, so no sweep lists it again. */
export function closedInteractionCleanup(progress: SlackInteractionProgress): SlackInteractionProgressPatch {
  return {
    ...(progress.checklist?.cleanup === 'pending'
      ? { checklist: { ...progress.checklist, cleanup: 'done' } }
      : {}),
    ...(progress.acknowledgment?.cleanup === 'pending'
      ? { acknowledgment: { ...progress.acknowledgment, cleanup: 'done' } }
      : {}),
  };
}
