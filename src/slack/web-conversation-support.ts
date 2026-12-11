import type { SlackInteractionProgress, SlackInteractionProgressPatch } from '../config/state-rpc.ts';
import type { RunnerTurnJobView } from './turn-jobs.ts';
import { isWebConversationId } from './web-conversation-id.ts';

/**
 * A build's web conversation capability level. Each consumer compares its own
 * build's level, as it takes a turn up, with the level the turn needs; it
 * never trusts a report, which can be stale by then.
 *
 * - 0: runs nothing in a web conversation. A build from before the level, and
 *   an object that cannot be asked, count as 0.
 * - 1: runs a web turn to its end: the web conversation store, the
 *   authorization rerun before dispatch, and web delivery.
 *
 * Raise this build's level in the change that completes what the new level
 * names, never before.
 */
export const BUILD_WEB_CONVERSATION_LEVEL: number = 0;

/** The level a build needs to run, repair, or reattach a turn in a web conversation. */
export const WEB_TURN_NEEDS_LEVEL = 1;

/** How soon a consumer looks again at a web turn it left pending. */
export const WEB_CONVERSATION_SUPPORT_RETRY_MS = 5_000;

/**
 * How long a web turn waits, from its admission, for a build that can run it.
 * A deploy leaves an object on its old build for about five minutes and an
 * alarm ends within fifteen; a turn still waiting then has no such build
 * coming.
 */
export const WEB_CONVERSATION_SUPPORT_WAIT_MS = 15 * 60_000;

export const WEB_CONVERSATION_UNSUPPORTED_REASON = 'web_conversation_unsupported';

/** True for a conversation a build at `level` runs nothing in. */
export function webTurnAwaitsSupport(channelId: string, level = BUILD_WEB_CONVERSATION_LEVEL): boolean {
  return level < WEB_TURN_NEEDS_LEVEL && isWebConversationId(channelId);
}

/**
 * What a consumer at `level` does with a turn it is about to take up:
 * `supported` runs it; `awaited` leaves it as it is, with no attempt spent,
 * for a build that can; `abandoned` ends it as not runnable, because the wait
 * is over. A row with no admission time has waited its whole wait.
 */
export type WebTurnSupport = 'supported' | 'awaited' | 'abandoned';

export function webTurnSupport(
  job: { turn: { channelId: string }; enqueuedAt?: number },
  now: number,
  level = BUILD_WEB_CONVERSATION_LEVEL,
): WebTurnSupport {
  if (!webTurnAwaitsSupport(job.turn.channelId, level)) return 'supported';
  return now - (job.enqueuedAt ?? 0) < WEB_CONVERSATION_SUPPORT_WAIT_MS ? 'awaited' : 'abandoned';
}

/** The operator's line for a web turn ended as not runnable. It makes no Slack call. */
export function logWebTurnNotRunnable(): void {
  console.warn(
    `[chickpea] A web conversation turn ended as not runnable: no build that runs web turns took it up within ${WEB_CONVERSATION_SUPPORT_WAIT_MS / 60_000} minutes`,
  );
}

/**
 * The row a state store answers a runner's `begin` with. A runner declares
 * its level there (none declared reads as 0), and the store hands a web turn
 * to no runner below the level it needs: the call fails while the turn
 * waits, as it does when the store cannot be reached, so the runner keeps the
 * job and asks again. Once the wait is over the store ends the row, and the
 * runner settles its job from the ended row.
 */
export function runnerBeginView(
  turnJobs: { runnerView(id: string): RunnerTurnJobView; markError(id: string): void },
  id: string,
  runnerLevel: unknown,
  now: number,
): RunnerTurnJobView {
  const view = turnJobs.runnerView(id);
  if (view.status !== 'pending' || !view.job) return view;
  const level = typeof runnerLevel === 'number' && Number.isSafeInteger(runnerLevel) ? runnerLevel : 0;
  const support = webTurnSupport(view.job, now, level);
  if (support === 'supported') return view;
  if (support === 'awaited') throw new Error('This runner cannot run a turn in a web conversation.');
  turnJobs.markError(id);
  logWebTurnNotRunnable();
  return turnJobs.runnerView(id);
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
