import type { WebClient } from '@slack/web-api';

import { monthlyHoursText } from '../slack/agent-failure.ts';
import { canonicalSlackReplyText, escapeSlackControlCharacters } from '../slack/message-format.ts';
import { dailyLimitScopeOfText } from '../slack/web-client-presenter.ts';
import type { ShadowWorkLifecycle } from '../work/lifecycle.ts';
import {
  deliverRoutineSlackMessage,
  formatScheduledTime,
  recordRoutinePost,
  routineNotice,
  routineSlackClient,
  type RoutineDeliveryReceipt,
  type RoutineThreadRecord,
} from './delivery.ts';
import type { RoutineRuntimeAccess } from './runtime.ts';
import { TASK_LIMITS } from './task-limit.ts';
import type { RoutineDefinition, RoutineRun, RoutineStore } from './types.ts';

/**
 * The one notice for each pause of a routine that is out of usage: the
 * pause's first skipped run posts it, each later skipped run posts nothing,
 * and the next run that succeeds edits it (closeRoutinePauseNotice).
 * Undefined when the pause already has its notice.
 */
export async function deliverRoutinePauseNotice(
  input: {
    store: RoutineStore;
    run: RoutineRun;
    routine: RoutineDefinition;
    access: RoutineRuntimeAccess;
    workLifecycle?: ShadowWorkLifecycle;
    threadRecord?: RoutineThreadRecord;
    now?: () => number;
    sleep?: (delayMs: number) => Promise<void>;
  },
): Promise<RoutineDeliveryReceipt | undefined> {
  const [previous] = await pauseSkips(input.store, input.run, 1);
  // Inside a pause only the run whose notice was posted, or may have been,
  // leaves the runs after it silent (`none`); a notice Slack refused posts again.
  if (previous && pauseNoticeOf(previous).status !== 'failed') return undefined;
  const at = formatRoutineTime(input.run.scheduledFor, input.routine.timezone);
  const name = escapeSlackControlCharacters(input.routine.name);
  // "Run now" leaves a one-time routine waiting for its own time, as the store settles it.
  const once = input.run.triggerSource === 'once' && input.routine.triggerKind === 'once';
  const [why, until] = pauseReason(input.run.publicError);
  const missed = `It didn't run at ${at} because ${why}`;
  const resume = input.run.triggerSource === 'event' ? 'It takes new events again' : 'It runs again on schedule';
  const text = once
    ? `⚠️ **${name}**\n\n${missed} You can set it up again${until ? ' ' + until : '.'}`
    : [
        `⏸️ **${name} is paused**\n\n${missed}`,
        until && `${resume} ${until}`,
        "Until then I'll skip runs without posting again.",
      ].filter(Boolean).join(' ');
  return deliverRoutineSlackMessage(
    {
      ...input, changeKeyHash: null, approvedOutput: canonicalSlackReplyText(text, 'markdown'),
      notice: 'stopped', noticeKind: 'stopped',
    },
    routineNotice(text, input.routine, input.run, input.access),
    routineSlackClient(input.access),
  );
}

function pauseReason(publicError: string | null): readonly [cause: string, until?: string] {
  // Read only our own fixed text back from the settlement.
  const task = TASK_LIMITS.find(limit => limit.publicError === publicError);
  if (task) return [task.publicError.replace(/^This /, 'this ') + ' I can still chat.', task.until];
  if (/^This workspace's (Claude|ChatGPT) subscription has reached its usage limit\. It works again when the limit resets\.$/.test(publicError ?? '')) {
    return [publicError!.replace(/^This /, 'this ')];
  }
  const hours = Number(/^This workspace has used its ([1-9]\d*) hours /.exec(publicError ?? '')?.[1]);
  if (Number.isSafeInteger(hours) && publicError === monthlyHoursText(hours, 'run')) {
    return [publicError.replace(/^This /, 'this ')];
  }
  return PAUSE_REASONS[dailyLimitScopeOfText(publicError) ?? 'usage'];
}

const PAUSE_REASONS = {
  usage: ['this workspace is out of usage.', 'once usage is added.'],
  workspace: ["this workspace reached today's free trial limit.", 'after the limit resets.'],
  fleet: ['Chickpea has paused free trial usage for now.', 'once trials resume.'],
} as const;

/**
 * Edits the pause's notice once `run`, the next run after it, succeeds, and
 * its thread's record with it. Best effort: a later run never retries it.
 */
export async function closeRoutinePauseNotice(
  input: {
    store: RoutineStore;
    run: RoutineRun;
    routine: RoutineDefinition;
    access: RoutineRuntimeAccess;
    threadRecord?: RoutineThreadRecord;
  },
): Promise<void> {
  const skipped = await pauseSkips(input.store, input.run);
  const notice = skipped.map(pauseNoticeOf).findLast(({ status }) => status === 'delivered');
  if (!notice?.channelId || !notice.messageTs) return;
  const client = routineSlackClient(input.access);
  const runs = skipped.length === 1 ? '1 run' : `${skipped.length} runs`;
  const text = [
    `▶️ **${escapeSlackControlCharacters(input.routine.name)} is back on**`,
    '',
    `It skipped ${runs} and ran again ${formatScheduledTime(input.run.scheduledFor, input.routine.timezone)}.`,
  ].join('\n');
  const rendered = routineNotice(text, input.routine, input.run, input.access);
  await client.chat.update({
    channel: notice.channelId,
    ts: notice.messageTs,
    text: rendered.text,
    ...(rendered.blocks ? { blocks: rendered.blocks } : {}),
  } as unknown as Parameters<WebClient['chat']['update']>[0]);
  await recordRoutinePost(input.threadRecord, input.routine, input.access.config.agentId, {
    channelId: notice.channelId,
    messageTs: notice.messageTs,
    text: canonicalSlackReplyText(text, 'markdown'),
  });
}

/**
 * A skipped run's pause notice. It has its own columns; a run an earlier
 * build failed posted its notice through its result columns, which are read
 * when its notice columns are empty.
 */
function pauseNoticeOf(run: RoutineRun): { status: string; channelId: string | null; messageTs: string | null } {
  return run.noticeDeliveryStatus && run.noticeDeliveryStatus !== 'none'
    ? { status: run.noticeDeliveryStatus, channelId: run.noticeDeliveryChannelId ?? null, messageTs: run.noticeDeliveryMessageTs ?? null }
    : { status: run.deliveryStatus, channelId: run.deliveryChannelId, messageTs: run.deliveryMessageTs };
}

/**
 * The failed `spend_limited` runs before `run` in its routine's current
 * pause, newest first, up to `most`. A run that succeeded, or failed for
 * another reason, ends a pause; one that never ran (skipped, cancelled) does
 * not. A short page answers the common case, a run with no pause before it.
 */
async function pauseSkips(store: RoutineStore, run: RoutineRun, most = PAUSE_SCAN_LIMIT): Promise<RoutineRun[]> {
  let skipped: RoutineRun[] = [];
  for (const limit of [10, PAUSE_SCAN_LIMIT]) {
    const runs = await store.listRuns({ routineId: run.routineId, limit });
    const index = runs.findIndex((other) => other.id === run.id);
    skipped = [];
    if (index < 0) {
      if (runs.length < limit) return [];
      continue;
    }
    for (const other of runs.slice(index + 1)) {
      if (other.status === 'failed' && other.failureClass === 'spend_limited') {
        skipped.push(other);
        if (skipped.length >= most) return skipped;
      } else if (other.status === 'succeeded' || other.status === 'no_op' || other.status === 'failed') {
        return skipped;
      }
    }
    if (runs.length < limit) return skipped;
  }
  return skipped;
}

const PAUSE_SCAN_LIMIT = 500;

function formatRoutineTime(timestamp: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    }).format(timestamp);
  } catch {
    return new Date(timestamp).toISOString();
  }
}
