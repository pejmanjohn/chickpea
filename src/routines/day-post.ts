/**
 * Where a scheduled post goes on its report date, loaded when a run posts:
 * the day's thread, the saved destination, or nowhere when nothing changed
 * or an earlier uncertain attempt cannot be read back from Slack.
 */
import type { WebClient } from '@slack/web-api';

import {
  isSlackRateLimitError,
  slackRetryAfterMs,
  UNGATED_SLACK_READS,
} from '../slack/read-budget.ts';
import { PACED_SLACK_READ_LIMIT } from '../slack/web-client-context.ts';
import { SCHEDULED_POST_EVENT_TYPE, type ClaimedRoutineMessageInput } from './delivery.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import type { RoutineDefinition, RoutineReportDateDelivery, RoutineRun, RoutineStore } from './types.ts';

const READ_BACK_MARGIN_MS = 60_000;
const READ_BACK_MAX_PAGES = 2;
const READ_BACK_PAGE_LIMIT = 200;

export type RoutinePostPlace =
  | { kind: 'post'; dayThreadTs?: string }
  | { kind: 'unchanged' }
  | { kind: 'unconfirmed' };

/**
 * Decided under the delivery claim, so no other run of the routine changes
 * the report date meanwhile. The first post of the day goes to the top
 * level; a later one replies in its thread, or is `unchanged` when its change
 * key matches the day's latest. An earlier attempt whose outcome is unknown
 * is read back first, and `unconfirmed` when Slack cannot say. A saved
 * thread takes every post as before, after the same read-back.
 */
export async function placeRoutinePost(
  input: ClaimedRoutineMessageInput,
  client: WebClient,
  reportDate: string,
): Promise<RoutinePostPlace> {
  const { routine, run, store } = input;
  const now = input.now ?? Date.now;
  const savedThreadTs = routine.destination.threadTs;
  const day = await store.listReportDateDeliveries({
    routineId: routine.id, channelId: routine.channelId, scheduledFor: run.scheduledFor,
  });
  const posted: RoutineReportDateDelivery[] = [];
  for (const entry of day) {
    if (entry.runId === run.id) continue;
    if (entry.deliveryStatus === 'delivered') {
      posted.push(entry);
      continue;
    }
    // It posted where this run would have then: the saved thread, the day's thread, or the top level.
    const threadTs = savedThreadTs ?? posted[0]?.deliveryMessageTs ?? undefined;
    const found = await readBackScheduledPost(client, input, entry, reportDate, threadTs);
    if (found === 'unavailable') return { kind: 'unconfirmed' };
    if (found === 'absent') {
      await store.reconcileDelivery({ occurrenceId: entry.runId, at: now(), outcome: 'failed' });
      continue;
    }
    await store.reconcileDelivery({
      occurrenceId: entry.runId, at: now(), outcome: 'delivered', channelId: routine.channelId, messageTs: found,
    });
    posted.push({ ...entry, deliveryStatus: 'delivered', deliveryMessageTs: found });
  }
  if (savedThreadTs) return { kind: 'post' };
  const latestChangeKey = posted.findLast((entry) => entry.changeKeyHash !== null)?.changeKeyHash;
  if (input.changeKeyHash !== null && input.changeKeyHash === latestChangeKey) return { kind: 'unchanged' };
  const dayThreadTs = posted[0]?.deliveryMessageTs;
  return dayThreadTs ? { kind: 'post', dayThreadTs } : { kind: 'post' };
}

/**
 * Whether the earlier attempt `entry` reached Slack: its post's ts, found by
 * the metadata every scheduled post carries, from a bot this run speaks as,
 * within the attempt's lease and a minute either side. At most two pages;
 * `unavailable` when Slack cannot be read or the window is not covered.
 */
async function readBackScheduledPost(
  client: WebClient,
  input: ClaimedRoutineMessageInput,
  entry: RoutineReportDateDelivery,
  reportDate: string,
  threadTs: string | undefined,
): Promise<string | 'absent' | 'unavailable'> {
  const method = threadTs ? 'conversations.replies' : 'conversations.history';
  let pages = 0;
  let messages = 0;
  const settle = <T extends string>(found: T): T => {
    const outcome = found === 'absent' || found === 'unavailable' ? found : 'found';
    console.info('[chickpea] scheduled post read back', JSON.stringify({ method, outcome, pages, messages }));
    return found;
  };
  if (entry.deliveryLeaseUntil === null) return settle('unavailable');
  const gate = input.readGate?.() ?? UNGATED_SLACK_READS;
  const bots = new Set([input.access.botUserId, ...(input.access.siblingBots?.siblingBotUserIds ?? [])]);
  const window = {
    channel: input.routine.channelId,
    oldest: slackTs(entry.deliveryLeaseUntil - ROUTINE_LIMITS.deliveryLeaseMs - READ_BACK_MARGIN_MS),
    latest: slackTs(entry.deliveryLeaseUntil + READ_BACK_MARGIN_MS),
    inclusive: true,
    include_all_metadata: true,
    limit: gate.gated ? PACED_SLACK_READ_LIMIT : READ_BACK_PAGE_LIMIT,
  };
  let cursor: string | undefined;
  while (pages < READ_BACK_MAX_PAGES) {
    if (!(await gate.reserve(method)).ok) return settle('unavailable');
    pages += 1;
    let response: { ok?: boolean; messages?: unknown[]; has_more?: boolean; response_metadata?: { next_cursor?: string } };
    try {
      const page = { ...window, ...(cursor ? { cursor } : {}) };
      response = threadTs
        ? await client.conversations.replies({ ...page, ts: threadTs })
        : await client.conversations.history(page);
    } catch (error) {
      if (isSlackRateLimitError(error)) await gate.rateLimited(method, slackRetryAfterMs(error));
      return settle('unavailable');
    }
    if (!response.ok) return settle('unavailable');
    const rows = response.messages ?? [];
    messages += rows.length;
    const match = rows.find((row) => isScheduledPost(row, bots, {
      schedule_id: input.routine.id, run_id: entry.runId, report_date: reportDate,
    }));
    const ts = match && (match as { ts?: unknown }).ts;
    if (typeof ts === 'string' && ts) return settle(ts);
    cursor = response.response_metadata?.next_cursor || undefined;
    if (!response.has_more || !cursor) return settle('absent');
  }
  return settle('unavailable');
}

function isScheduledPost(row: unknown, bots: ReadonlySet<string>, payload: Record<string, string>): boolean {
  if (!row || typeof row !== 'object') return false;
  const message = row as { user?: unknown; metadata?: { event_type?: unknown; event_payload?: Record<string, unknown> } };
  return typeof message.user === 'string' && bots.has(message.user) &&
    message.metadata?.event_type === SCHEDULED_POST_EVENT_TYPE &&
    Object.entries(payload).every(([key, value]) => message.metadata?.event_payload?.[key] === value);
}

function slackTs(ms: number): string {
  return (ms / 1_000).toFixed(6);
}

/**
 * Whether the run's report date already has its top-level post, which this
 * result would reply under. A hint for the prompt only: delivery decides
 * again under its claim. Unreadable, it says nothing.
 */
export async function reportDatePostExists(store: RoutineStore, run: RoutineRun, routine: RoutineDefinition): Promise<boolean> {
  if (routine.destination.kind !== 'channel' || routine.destination.threadTs) return false;
  try {
    return (await store.listReportDateDeliveries({
      routineId: routine.id, channelId: routine.channelId, scheduledFor: run.scheduledFor,
    })).some((entry) => entry.runId !== run.id && entry.deliveryStatus === 'delivered');
  } catch {
    return false;
  }
}
