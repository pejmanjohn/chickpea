import type { ThreadRunnerJobStore } from './thread-runner-jobs.ts';
import {
  logWebTurnNotRunnable,
  webTurnSupport,
  WEB_CONVERSATION_SUPPORT_RETRY_MS,
  type WebTurnSupport,
} from './web-conversation-support.ts';

type WebJob = Parameters<typeof webTurnSupport>[0];

/**
 * A thread runner's own check of a turn the state store handed it. The store
 * already withholds a web turn from a runner below the level it needs
 * (runnerBeginView); this covers a store from before that. An awaited job
 * keeps its place in its thread with no attempt spent, and an abandoned one
 * ends as an error the runner records in the state store.
 */
export function holdWebTurn(
  jobs: ThreadRunnerJobStore,
  id: string,
  job: WebJob,
  now: number,
  level?: number,
): WebTurnSupport {
  const support = webTurnSupport(job, now, level);
  if (support === 'awaited') jobs.settle(id, 'admitted', now, now + WEB_CONVERSATION_SUPPORT_RETRY_MS);
  if (support === 'abandoned') {
    jobs.settleTerminal(id, 'error', now);
    logWebTurnNotRunnable();
  }
  return support;
}

/** True when the runner leaves a settled web turn's Slack interaction cleanup alone: owed while it waits, then dropped. */
export function holdWebCleanup(
  jobs: ThreadRunnerJobStore,
  record: { id: string; cleanupAttempts: number },
  job: WebJob,
  now: number,
  level?: number,
): boolean {
  const support = webTurnSupport(job, now, level);
  if (support === 'supported') return false;
  jobs.scheduleCleanup(
    record.id,
    support === 'awaited' ? now + WEB_CONVERSATION_SUPPORT_RETRY_MS : undefined,
    record.cleanupAttempts,
  );
  return true;
}
