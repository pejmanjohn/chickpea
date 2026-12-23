/**
 * Where a scheduled post goes on its report date, loaded when a run is
 * prepared or posts: under today's post, at the top level or in the saved
 * thread, or nowhere when nothing changed or an earlier attempt that may
 * have posted cannot be settled.
 */
import type { WebClient } from '@slack/web-api';

import { getSlackStateStore, type PlatformEnv } from '../config/state-backend.ts';
import {
  createSlackReadGate,
  isSlackRateLimitError,
  sharesSlackAppReadBudget,
  slackRetryAfterMs,
  UNGATED_SLACK_READS,
  type SlackReadGate,
} from '../slack/read-budget.ts';
import { PACED_SLACK_READ_LIMIT } from '../slack/web-client-context.ts';
import type { RoutineReportDateDelivery } from './day-post-types.ts';
import { RoutineDeliveryBusyError, routinePostSteps, type ClaimedRoutineMessageInput } from './delivery.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import { routineReportDay } from './report-date.ts';
import { RoutineRuntimeError, type RoutineRuntimeAccess } from './runtime.ts';
import { routinePostCount, type RoutineDefinition, type RoutineRun, type RoutineStore } from './types.ts';

export const ROUTINE_DAY_POST_INSTRUCTION =
  "Today's post from this schedule already exists in this channel. Chickpea posts this result as a reply in its thread, so write only what changed since then or the requested correction.";
export const ROUTINE_FOLLOW_UP_INSTRUCTION =
  'An earlier event about the same thing already has a post in this channel. Chickpea posts this result as a reply in its thread, so write only what this event adds.';
const READ_BACK_UNAVAILABLE_ERROR =
  "Chickpea could not confirm whether today's earlier post from this schedule reached Slack, so it did not post this result.";
const SCHEDULED_POST_EVENT_TYPE = 'chickpea_scheduled_post';
const READ_BACK_MARGIN_MS = 60_000;
/** An attempt's last try starts within one rate-limit wait (30 s) and times out after 10 s. */
const READ_BACK_SETTLE_MS = 60_000;
/** A run's later post may start any time before its lease ends, and every try stops there. */
const LATER_POST_SETTLE_MS = 20_000;
const READ_BACK_MAX_PAGES = 2;
const READ_BACK_PAGE_LIMIT = 200;

/** One `conversations.history` read of the destination, as a run's context read made it. */
export interface SlackHistoryObservation {
  /** When it was sent, in ms. */
  at: number;
  oldest?: string;
  latest?: string;
  /** Slack returned every message between `oldest` and `latest`. */
  complete: boolean;
  messages: readonly unknown[];
}

/** How a run settles an earlier post of its report date whose outcome is unknown. */
export interface RoutineReadBack {
  /** The destination's history as the run's own context read saw it. */
  contextReads: readonly SlackHistoryObservation[];
  /** The workspace's Slack read budget, for one bounded read when those do not cover the attempt. */
  gate: () => SlackReadGate;
}

export interface RoutineDayPostPreparation extends RoutineReadBack {
  /** The prompt's line when the result will reply under today's post. */
  instruction?: string;
  /** The client the context read goes through, when it should record what it sees. */
  contextClient?: WebClient;
}

export interface RoutinePostPlace {
  claimedAt: number;
  /** Today's posts this one replies under, earliest first; empty for the top level or the saved thread. */
  dayThreads: readonly string[];
  /** The run's posts Slack already confirmed: this claim posts the rest, where the first went. */
  posted: number;
  metadata: {
    event_type: string;
    /** `notice` marks a notice, which never settles whether the run's result posted. */
    event_payload: { schedule_id: string; run_id: string; report_date: string; notice?: string };
  };
}

type ReportDay = ReturnType<typeof routineReportDay>;

/** Another attempt of this run holds, or has finished, its delivery: this one posts nothing. */
export class RoutineDeliverySupersededError extends Error {
  constructor() {
    super('Another attempt of this run holds its delivery.');
    this.name = 'RoutineDeliverySupersededError';
  }
}

/**
 * Prepares a run's prompt for its report date. The line saying the result
 * replies under today's post is said once: a resumed run keeps what its
 * dispatched prompt said, so the prompt it rebuilds still matches. When an
 * earlier attempt may have posted, the context read also records what it
 * sees, so delivery can settle that attempt without another read.
 */
export async function prepareRoutineDayPost(input: {
  env: PlatformEnv | undefined;
  store: Pick<RoutineStore, 'listReportDateDeliveries'>;
  run: RoutineRun;
  routine: RoutineDefinition;
  access: RoutineRuntimeAccess;
  dispatchedPrompt?: string;
  now: () => number;
}): Promise<RoutineDayPostPreparation> {
  const { env, run, routine, access } = input;
  // An event run reads no Slack, and its store chose its thread when it started, so there is nothing to look up.
  if (run.triggerSource === 'event') {
    return { contextReads: [], gate: () => UNGATED_SLACK_READS, ...(run.deliveryThreadTs ? { instruction: ROUTINE_FOLLOW_UP_INSTRUCTION } : {}) };
  }
  const contextReads: SlackHistoryObservation[] = [];
  const gate = () => createSlackReadGate({
    state: getSlackStateStore(env),
    workspaceId: routine.workspaceId,
    gated: sharesSlackAppReadBudget({ env, client: access.client }),
  });
  const results = await dayResults(input.store, run, routine, routineReportDay(routine.timezone, run.scheduledFor))
    .catch(() => []);
  const replies = results.some(({ deliveryStatus }) => deliveryStatus === 'delivered');
  const instructed = input.dispatchedPrompt === undefined
    ? replies
    // The instructions end at the prompt's first blank line.
    : input.dispatchedPrompt.split('\n\n', 1)[0]!.split('\n').includes(ROUTINE_DAY_POST_INSTRUCTION);
  const unsettled = !replies && results.length > 0;
  return {
    contextReads,
    gate,
    ...(instructed ? { instruction: ROUTINE_DAY_POST_INSTRUCTION } : {}),
    ...(unsettled && access.client
      ? { contextClient: recordingHistory(access.client, routine.channelId, contextReads, input.now) }
      : {}),
  };
}

/**
 * Claims the run's one delivery and decides where it goes. `busy` while
 * another run of the report date holds its claim. Undefined, with the claim
 * released, when the result matches the latest post it would reply under.
 * When an earlier attempt that may have posted cannot be settled, the claim
 * is released and the run fails having posted nothing, so no later run has
 * it to settle.
 */
export async function claimRoutinePost(
  input: ClaimedRoutineMessageInput,
  client: WebClient,
): Promise<RoutinePostPlace | undefined> {
  const day = routineReportDay(input.routine.timezone, input.run.scheduledFor);
  const claimedAt = (input.now ?? Date.now)();
  if (input.notice) return claimRoutineNotice(input, client, day, claimedAt);
  const leaseUntil = claimedAt + ROUTINE_LIMITS.deliveryLeaseMs;
  const claimed = await input.store.claimDelivery({
    occurrenceId: input.run.id,
    at: claimedAt,
    leaseUntil,
    reportDay: { from: day.from, to: day.to },
    ...(input.routine.destination.threadTs ? { threadTs: input.routine.destination.threadTs } : {}),
  });
  if (claimed === 'busy') throw new RoutineDeliveryBusyError();
  if (claimed !== 'claimed') {
    // An overlapping attempt holds or finished the delivery: a race, not a post whose outcome went unknown.
    const current = await input.store.getRun(input.run.id).catch(() => undefined);
    if (current?.deliveryStatus === 'leased' || current?.deliveryStatus === 'delivered') {
      throw new RoutineDeliverySupersededError();
    }
    throw new RoutineRuntimeError(
      'delivery_unknown',
      'The routine result already has a delivery attempt that requires inspection.',
    );
  }
  // Placing the post reads Slack and the store; past its lease the claim may be another attempt's, so only this claim is given back.
  const release = () => input.store.releaseDelivery({ occurrenceId: input.run.id, leaseUntil });
  const metadata = {
    event_type: SCHEDULED_POST_EVENT_TYPE,
    event_payload: { schedule_id: input.routine.id, run_id: input.run.id, report_date: day.reportDate },
  };
  // A run that already posted some of its posts posts the rest where its first went, and settles nothing again.
  // Read under the claim, which no other attempt can move.
  let posts: RoutineRun['deliveryPosts'];
  try {
    posts = input.morePosts?.length ? (await input.store.getRun(input.run.id))?.deliveryPosts : undefined;
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
  if (posts?.posted.length) {
    const saved = input.routine.destination.threadTs;
    return {
      claimedAt,
      dayThreads: posts.threadTs && posts.threadTs !== saved ? [posts.threadTs] : [],
      posted: posts.posted.length,
      metadata,
    };
  }
  let dayThreads: string[] | 'unchanged' | 'unconfirmed';
  try {
    dayThreads = await placeRoutinePost(input, client, day);
  } catch (error) {
    // Nothing was posted: a later attempt claims again instead of waiting out the lease.
    await release().catch(() => undefined);
    throw error;
  }
  if (dayThreads === 'unchanged') {
    await release();
    return undefined;
  }
  if (dayThreads === 'unconfirmed') {
    await release();
    await input.workLifecycle?.settleWithoutDelivery({
      terminalDisposition: 'failed',
      safeFailureCode: 'delivery_readback_unavailable',
    });
    throw new RoutineRuntimeError('delivery_unknown', READ_BACK_UNAVAILABLE_ERROR);
  }
  return { claimedAt, dayThreads, posted: 0, metadata };
}

/**
 * The occurrence's one notice, under its own receipt: undefined, posting
 * nothing, once the occurrence has one. It replies under the day's results
 * as `placeRoutinePost` decides, and settles nothing it finds there.
 */
async function claimRoutineNotice(
  input: ClaimedRoutineMessageInput,
  client: WebClient,
  day: ReportDay,
  claimedAt: number,
): Promise<RoutinePostPlace | undefined> {
  const claimed = await input.store.claimNoticeDelivery({
    occurrenceId: input.run.id,
    at: claimedAt,
    leaseUntil: claimedAt + ROUTINE_LIMITS.deliveryLeaseMs,
    kind: input.noticeKind ?? (input.notice === 'stopped' ? 'stopped' : 'task_failed'),
  });
  if (claimed !== 'claimed') return undefined;
  let dayThreads: string[] | 'unchanged' | 'unconfirmed';
  try {
    dayThreads = await placeRoutinePost(input, client, day);
  } catch {
    dayThreads = [];
  }
  return {
    claimedAt,
    dayThreads: Array.isArray(dayThreads) ? dayThreads : [],
    posted: 0,
    metadata: {
      event_type: SCHEDULED_POST_EVENT_TYPE,
      event_payload: {
        schedule_id: input.routine.id, run_id: input.run.id, report_date: day.reportDate,
        notice: input.noticeKind ?? 'notice',
      },
    },
  };
}

/**
 * Decided under the delivery claim. A result replies under the day's
 * earliest result it may follow (a run now follows any, a scheduled run its
 * own slot's), or is `unchanged` when its change key matches the latest of
 * them. With none delivered, each earlier attempt that may have posted is
 * settled first, and the run posts nothing when one cannot be. A failure
 * notice replies under the same results and settles nothing; a notice that
 * the schedule stopped, and a saved thread's post, go where they always did.
 */
async function placeRoutinePost(
  input: ClaimedRoutineMessageInput,
  client: WebClient,
  day: ReportDay,
): Promise<string[] | 'unchanged' | 'unconfirmed'> {
  const { routine, run, store } = input;
  const now = input.now ?? Date.now;
  if (input.notice === 'stopped') return [];
  if (run.triggerSource === 'event') return run.deliveryThreadTs ? [run.deliveryThreadTs] : [];
  const results = await dayResults(store, run, routine, day);
  const posted = results.filter(({ deliveryStatus }) => deliveryStatus === 'delivered');
  for (const entry of posted.length || input.notice ? [] : results) {
    const found = await readBackScheduledPost(input, client, entry, day.reportDate);
    if (found === 'unavailable') return 'unconfirmed';
    if (found === 'absent') {
      // An earlier run still inside its window posts again itself: only its delivery returns to none.
      const earlier = await store.getRun(entry.runId);
      const reset = earlier?.status === 'running' &&
        await store.resetUnpostedDelivery({ occurrenceId: entry.runId, at: now() }).then(() => true, () => false);
      if (!reset) await store.reconcileDelivery({ occurrenceId: entry.runId, at: now(), outcome: 'failed' });
      continue;
    }
    const settled = await store.reconcileDelivery({
      occurrenceId: entry.runId, at: now(), outcome: 'delivered', channelId: routine.channelId, messageTs: found.messageTs,
    });
    // A run with several posts that is still short of them is partial, as the listing would say.
    const partial = (settled.deliveryPosts?.posted.length ?? 1) < routinePostCount(settled);
    posted.push({
      ...entry, deliveryStatus: 'delivered', deliveryMessageTs: found.messageTs,
      ...(partial ? { changeKeyHash: null, partial: true as const } : {}),
    });
    break;
  }
  // A partial run's result is the latest and carries no key, so nothing matches it.
  const latest = posted.findLast((entry) => entry.changeKeyHash !== null || entry.partial);
  if (!input.notice && input.changeKeyHash !== null && input.changeKeyHash === latest?.changeKeyHash) return 'unchanged';
  return posted.flatMap(({ deliveryMessageTs }) => deliveryMessageTs ? [deliveryMessageTs] : []);
}

/**
 * The report date's results `run` would reply under, in run order: any of
 * the day's for a run now, else those of its own slot, so a schedule that
 * runs several times a day posts each slot at the top level. None for a
 * saved thread or a DM, which take every post. A preview reads them too
 * (management/mcp-v5/schedule-preview.ts).
 */
export async function dayResults(
  store: Pick<RoutineStore, 'listReportDateDeliveries'>,
  run: Pick<RoutineRun, 'id' | 'triggerSource' | 'scheduledFor'>,
  routine: RoutineDefinition,
  day: ReportDay,
): Promise<RoutineReportDateDelivery[]> {
  if (routine.destination.threadTs) return [];
  return (await store.listReportDateDeliveries({
    routineId: routine.id, channelId: routine.channelId, day: { from: day.from, to: day.to },
  })).filter((entry) => entry.runId !== run.id &&
    (run.triggerSource === 'run_now' || entry.scheduledFor === run.scheduledFor));
}

/** A run's own post found in Slack, and today's post it replied under, if it did. */
export interface RoutineFoundPost {
  messageTs: string;
  stepBlockIds?: string[];
  dayThreadTs?: string;
}

/**
 * Whether this run's own result reached Slack after its delivery's outcome
 * went unknown (a lost acknowledgement, an expired lease): its post,
 * `absent` once a complete read after the settle window shows none, or
 * `unavailable`. A result for a saved thread is looked for in that thread;
 * one that may have replied under today's post, in those threads and then
 * the channel's top level, where it lands when such a thread is gone.
 */
export async function readBackOwnPost(
  input: ReadBackInput,
  client: WebClient,
): Promise<RoutineFoundPost | 'absent' | 'unavailable'> {
  const day = routineReportDay(input.routine.timezone, input.run.scheduledFor);
  /** An event run replies where the last one about the same thing did, or at the top level if that thread is gone. */
  const follows = input.run.triggerSource === 'event' ? input.run.deliveryThreadTs : undefined;
  const saved = follows ? undefined : input.run.deliveryThreadTs ?? input.routine.destination.threadTs;
  // Of a run with several posts, the one in doubt, where its first went.
  const posts = input.run.deliveryPosts;
  const post = posts?.posted.length ?? 0;
  let threads: string[] = [];
  let topLevel = true;
  if (posts && post) {
    threads = posts.threadTs ? [posts.threadTs] : [];
    topLevel = !saved;
  } else if (saved) {
    threads = [saved];
    topLevel = false;
  } else if (follows) {
    threads = [follows];
  } else {
    const results = await dayResults(input.store, input.run, input.routine, day).catch(() => undefined);
    if (!results) return 'unavailable';
    threads = results.flatMap(({ deliveryStatus, deliveryMessageTs }) =>
      deliveryStatus === 'delivered' && deliveryMessageTs ? [deliveryMessageTs] : []);
  }
  const found = await readBackScheduledPost(input, client, {
    runId: input.run.id,
    triggerSource: input.run.triggerSource,
    scheduledFor: input.run.scheduledFor,
    deliveryStatus: 'unknown',
    deliveryMessageTs: null,
    deliveryLeaseUntil: input.run.deliveryLeaseUntil,
    changeKeyHash: null,
  }, day.reportDate, { threads, topLevel }, post);
  if (typeof found === 'string') return found;
  // Found under one of today's posts; a saved thread is the routine's own destination.
  const { thread, ...postFound } = found;
  return !saved && thread ? { ...postFound, dayThreadTs: thread } : postFound;
}

/**
 * Whether the attempt `entry` reached Slack: its post's ts (and the thread
 * it was read in, when it replied under one), found by the metadata every
 * scheduled post carries and posted as this run's installation posts,
 * within the attempt's claim window and a minute either side. The run's own
 * context read settles the channel's top level when it covers that window;
 * otherwise one read of at most two pages of each place the post may be.
 * Absence counts only once the attempt's post could no longer land and every
 * read was complete; anything else is `unavailable`.
 */
async function readBackScheduledPost(
  input: ReadBackInput,
  client: WebClient,
  entry: RoutineReportDateDelivery,
  reportDate: string,
  places: { threads: readonly string[]; topLevel: boolean } = { threads: [], topLevel: true },
  /** Which of the run's posts: 0, the first, carries no number. */
  post = 0,
): Promise<(RoutineFoundPost & { thread?: string }) | 'absent' | 'unavailable'> {
  const now = input.now ?? Date.now;
  let source: 'context' | 'history' | 'replies' = 'context';
  let pages = 0;
  let messages = 0;
  const settle = <T extends { messageTs: string } | 'absent' | 'unavailable'>(found: T): T => {
    const outcome = typeof found === 'string' ? found : 'found';
    console.info('[chickpea] scheduled post read back', JSON.stringify({ source, outcome, pages, messages }));
    return found;
  };
  if (entry.deliveryLeaseUntil === null) return settle('unavailable');
  const claimedAt = entry.deliveryLeaseUntil - ROUTINE_LIMITS.deliveryLeaseMs;
  const from = claimedAt - READ_BACK_MARGIN_MS;
  const to = entry.deliveryLeaseUntil + READ_BACK_MARGIN_MS;
  const settledAt = post ? entry.deliveryLeaseUntil + LATER_POST_SETTLE_MS : claimedAt + READ_BACK_SETTLE_MS;
  const settled = (at: number) => at >= settledAt;
  const self = await postingIdentity(input);
  const payload: ScheduledPostPayload = {
    schedule_id: input.routine.id, run_id: entry.runId, report_date: reportDate, ...(post ? { post: String(post) } : {}),
  };

  // The context read saw the top level only.
  const reads = places.topLevel ? input.readBack?.contextReads ?? [] : [];
  messages = reads.reduce((count, read) => count + read.messages.length, 0);
  const seen = scheduledPostIn(reads.flatMap((read) => read.messages), self, payload);
  if (seen !== undefined) return settle(seen);
  const topLevelRead = reads.some((read) => settled(read.at) && covers(read, from, to));
  if (topLevelRead && !places.threads.length) return settle('absent');
  if (!settled(now())) return settle('unavailable');

  messages = 0;
  const gate = input.readBack?.gate() ?? UNGATED_SLACK_READS;
  const limit = gate.gated ? PACED_SLACK_READ_LIMIT : READ_BACK_PAGE_LIMIT;
  const window = { channel: input.routine.channelId, oldest: slackTs(from), latest: slackTs(to), inclusive: true, include_all_metadata: true, limit };
  const read = async (method: 'conversations.history' | 'conversations.replies', thread?: string): Promise<RoutineFoundPost | 'absent' | 'unavailable'> => {
    let cursor: string | undefined;
    for (let page = 0; page < READ_BACK_MAX_PAGES; page += 1) {
      if (!(await gate.reserve(method)).ok) return 'unavailable' as const;
      pages += 1;
      let response: Awaited<ReturnType<WebClient['conversations']['history']>>;
      try {
        response = method === 'conversations.replies'
          ? await client.conversations.replies({ ...window, ts: thread!, ...(cursor ? { cursor } : {}) })
          : await client.conversations.history({ ...window, ...(cursor ? { cursor } : {}) });
      } catch (error) {
        if (isSlackRateLimitError(error)) await gate.rateLimited(method, slackRetryAfterMs(error));
        return 'unavailable' as const;
      }
      if (!response.ok) return 'unavailable' as const;
      const rows = response.messages ?? [];
      messages += rows.length;
      const found = scheduledPostIn(rows, self, payload);
      if (found !== undefined) return found;
      cursor = response.response_metadata?.next_cursor || undefined;
      if (!response.has_more || !cursor) return 'absent' as const;
    }
    return 'unavailable' as const;
  };
  let complete = true;
  for (const thread of places.threads) {
    source = 'replies';
    const found = await read('conversations.replies', thread);
    if (found === 'unavailable') complete = false;
    else if (found !== 'absent') return settle({ ...found, thread });
  }
  if (places.topLevel && !topLevelRead) {
    source = 'history';
    const found = await read('conversations.history');
    if (found === 'unavailable') complete = false;
    else if (found !== 'absent') return settle(found);
  }
  return settle(complete ? 'absent' : 'unavailable');
}

interface PostingIdentity {
  bots: ReadonlySet<string>;
  apps: ReadonlySet<string>;
  /** The installation's own app is known, so a post without a user can be told apart. */
  appKnown: boolean;
}

/** What a read back needs of a run's delivery. */
type ReadBackInput = Pick<ClaimedRoutineMessageInput, 'store' | 'run' | 'routine' | 'access' | 'threadRecord' | 'readBack' | 'now'>;

/** The bots and apps whose posts are this run's installation's, as inbound admission knows them. */
async function postingIdentity(input: ReadBackInput): Promise<PostingIdentity> {
  const installation = await input.threadRecord?.getWorkspaceInstallation(input.routine.workspaceId)
    .catch(() => undefined);
  const siblings = input.access.siblingBots;
  return {
    bots: new Set([input.access.botUserId, ...(siblings?.siblingBotUserIds ?? [])]),
    apps: new Set([...(installation?.appId ? [installation.appId] : []), ...(siblings?.siblingAppIds ?? [])]),
    appKnown: Boolean(installation?.appId),
  };
}

/** A scheduled post's metadata: a run's later posts carry their number, from 1. */
interface ScheduledPostPayload {
  schedule_id: string;
  run_id: string;
  report_date: string;
  post?: string;
}

interface SlackHistoryRow {
  blocks?: unknown;
  ts?: unknown;
  user?: unknown;
  app_id?: unknown;
  bot_profile?: { app_id?: unknown };
  metadata?: { event_type?: unknown; event_payload?: Record<string, unknown> };
}

/**
 * The ts of the scheduled post carrying `payload` among `rows`;
 * `unavailable` when one carries it but whose it is cannot be told.
 */
function scheduledPostIn(
  rows: readonly unknown[],
  self: PostingIdentity,
  payload: ScheduledPostPayload,
): RoutineFoundPost | 'unavailable' | undefined {
  let undetermined = false;
  for (const row of rows) {
    const message = (row ?? {}) as SlackHistoryRow;
    if (typeof message.ts !== 'string' || !message.ts ||
        message.metadata?.event_type !== SCHEDULED_POST_EVENT_TYPE ||
        message.metadata.event_payload?.notice !== undefined ||
        message.metadata.event_payload?.post !== payload.post ||
        !Object.entries(payload).every(([key, value]) => message.metadata?.event_payload?.[key] === value)) continue;
    const ours = postedBy(message, self);
    if (ours) return { messageTs: message.ts, ...routinePostSteps(message.blocks) };
    if (ours === undefined) undetermined = true;
  }
  return undetermined ? 'unavailable' : undefined;
}

/**
 * Authorship as inbound admission decides it: `user` alone when the post
 * has one; without it, a post under an Agent's name, every app field must
 * name one of the installation's apps.
 */
function postedBy(message: SlackHistoryRow, self: PostingIdentity): boolean | undefined {
  if (message.user !== undefined) return typeof message.user === 'string' && self.bots.has(message.user);
  const apps = [message.app_id, message.bot_profile?.app_id].filter((id) => id !== undefined);
  if (!apps.length) return false;
  if (apps.every((id) => typeof id === 'string' && self.apps.has(id))) return true;
  return self.appKnown ? false : undefined;
}

/** Whether a history read returned every top-level message from `from` to `to` (ms), as of when it was sent. */
function covers(read: SlackHistoryObservation, from: number, to: number): boolean {
  if (Math.min(read.at, read.latest === undefined ? Infinity : Number(read.latest) * 1_000) < to) return false;
  if (read.complete) return read.oldest === undefined || Number(read.oldest) * 1_000 <= from;
  // Newest first: rows reaching back past `from` hold everything after it.
  return Math.min(...read.messages.map((row) => Number((row as SlackHistoryRow | null)?.ts) * 1_000)) <= from;
}

/**
 * The client a run's context read goes through: a read of the destination
 * also asks Slack for message metadata, which the prompt never shows, and
 * keeps what it returned.
 */
function recordingHistory(
  client: WebClient,
  channel: string,
  reads: SlackHistoryObservation[],
  now: () => number,
): WebClient {
  const conversations = new Proxy(client.conversations, {
    get(target, key, receiver) {
      if (key !== 'history') return Reflect.get(target, key, receiver);
      return async (args: Parameters<WebClient['conversations']['history']>[0]) => {
        if (args.channel !== channel) return target.history(args);
        const at = now();
        const response = await target.history({ ...args, include_all_metadata: true });
        // A refusal is a read that did not happen, never an empty channel.
        if (response.ok) reads.push({
          at,
          ...(args.oldest ? { oldest: args.oldest } : {}),
          ...(args.latest ? { latest: args.latest } : {}),
          complete: !response.has_more && !response.response_metadata?.next_cursor,
          messages: response.messages ?? [],
        });
        return response;
      };
    },
  });
  return new Proxy(client, {
    get: (target, key, receiver) => key === 'conversations' ? conversations : Reflect.get(target, key, receiver),
  });
}

function slackTs(ms: number): string {
  return (ms / 1_000).toFixed(6);
}
