import assert from 'node:assert/strict';
import { test } from 'node:test';

import { WebClient } from '@slack/web-api';

import {
  deliverRoutineFailureNotice,
  deliverRoutineResult,
  RoutineDeliveryBusyError,
} from '../src/routines/delivery.ts';
import { hashRoutineValue } from '../src/routines/ids.ts';
import { ROUTINE_LIMITS } from '../src/routines/limits.ts';
import { routineReportDate, routineReportDay } from '../src/routines/report-date.ts';
import { RoutineRuntimeError, type RoutineRuntimeAccess } from '../src/routines/runtime.ts';
import { SqliteRoutineStore } from '../src/routines/store.ts';
import type {
  RoutineDefinition,
  RoutineDestination,
  RoutineRpcRequest,
  RoutineRpcResponse,
  RoutineRun,
} from '../src/routines/types.ts';
import type { SlackReadGate } from '../src/slack/read-budget.ts';
import type { ShadowWorkLifecycle } from '../src/work/lifecycle.ts';

const PACIFIC = 'America/Los_Angeles';
/** 9:00 on 2026-12-01 in Los Angeles (PST, UTC-8). */
const MORNING = Date.UTC(2026, 11, 1, 17, 0);
const HOUR = 60 * 60 * 1_000;
const CHANNEL = 'C_TEST';
const BOT = 'UBOT';

test('a report date is the local date of the due time in the schedule\'s time zone', () => {
  const lateEvening = Date.UTC(2026, 11, 2, 7, 30);
  const afterMidnight = Date.UTC(2026, 11, 2, 8, 30);
  assert.equal(new Date(lateEvening).toISOString().slice(0, 10), '2026-12-02', 'UTC has already turned the date');
  assert.equal(routineReportDate(PACIFIC, lateEvening), '2026-12-01', '23:30 Pacific');
  assert.equal(routineReportDate(PACIFIC, afterMidnight), '2026-12-02', '00:30 Pacific');
  assert.equal(routineReportDate('UTC', lateEvening), '2026-12-02');
  assert.deepEqual(routineReportDay(PACIFIC, lateEvening), {
    reportDate: '2026-12-01', from: Date.UTC(2026, 11, 1, 8), to: Date.UTC(2026, 11, 2, 8),
  });
});

test('a report day spans 23 or 25 hours on a clock change', () => {
  const springForward = routineReportDay(PACIFIC, Date.UTC(2026, 2, 8, 20));
  assert.deepEqual(springForward, {
    reportDate: '2026-03-08', from: Date.UTC(2026, 2, 8, 8), to: Date.UTC(2026, 2, 9, 7),
  });
  assert.equal(springForward.to - springForward.from, 23 * HOUR);
  assert.equal(routineReportDate(PACIFIC, Date.UTC(2026, 2, 9, 6, 30)), '2026-03-08', '23:30 PDT');
  assert.equal(routineReportDate(PACIFIC, Date.UTC(2026, 2, 9, 7, 30)), '2026-03-09', '00:30 PDT');

  const fallBack = routineReportDay(PACIFIC, Date.UTC(2026, 10, 1, 20));
  assert.deepEqual(fallBack, {
    reportDate: '2026-11-01', from: Date.UTC(2026, 10, 1, 7), to: Date.UTC(2026, 10, 2, 8),
  });
  assert.equal(fallBack.to - fallBack.from, 25 * HOUR);
});

test('the first run of the day posts at the top level, carrying the schedule, run and report date', async () => {
  const h = await harness();
  const run = await h.run();
  const receipt = await h.deliver(run, 'Daily brief', 'k1');
  const [post] = h.slack.posts();
  assert.equal(post?.thread_ts, undefined);
  assert.deepEqual(JSON.parse(post?.metadata ?? '{}'), {
    event_type: 'chickpea_scheduled_post',
    event_payload: { schedule_id: h.routine.id, run_id: run.id, report_date: '2026-12-01' },
  });
  assert.equal(receipt?.messageTs, h.slack.messages()[0]?.ts);
  assert.equal(h.slack.reads().length, 0, 'a day with nothing uncertain reads nothing back');
});

test('a same-day run now replies in the day\'s thread, and posts nothing when its change key is unchanged', async () => {
  const h = await harness();
  const first = await h.run();
  const top = await h.deliver(first, 'Daily brief', 'k1');
  await h.settle(first, 'succeeded');

  h.at(MORNING + 2 * HOUR);
  const correction = await h.run('run_now');
  await h.deliver(correction, 'Corrected summary', 'k2');
  await h.settle(correction, 'succeeded');
  assert.equal(h.slack.posts()[1]?.thread_ts, top?.messageTs, 'the correction stays in the day\'s thread');

  h.at(MORNING + 3 * HOUR);
  const same = await h.run('run_now');
  assert.equal(await h.deliver(same, 'Corrected summary again', 'k2'), undefined);
  assert.equal(h.slack.posts().length, 2, 'an unchanged result posts nothing');
  assert.equal((await h.store.getRun(same.id))?.deliveryStatus, 'none', 'its claim is released');
  assert.equal(h.slack.messages().filter((message) => !message.thread_ts).length, 1);
});

test('an uncertain post that reached Slack becomes the day\'s post, and the next run replies under it', async () => {
  const h = await harness();
  const first = await h.run();
  h.slack.failNextPost('landed');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown');
  const landed = h.slack.messages()[0]!;

  h.at(MORNING + HOUR);
  const retry = await h.run('run_now');
  await h.deliver(retry, 'Daily brief, rerun', 'k2');
  assert.equal(h.slack.posts()[1]?.thread_ts, landed.ts);
  assert.equal(h.slack.messages().filter((message) => !message.thread_ts).length, 1, 'no second top-level post');
  const adopted = await h.store.getRun(first.id);
  assert.deepEqual([adopted?.deliveryStatus, adopted?.deliveryMessageTs], ['delivered', landed.ts]);
  assert.equal((await h.store.getRoutine(h.routine.id))?.lastChangeKeyHash, hashRoutineValue('k2'));
  const [read] = h.slack.reads();
  assert.equal(read?.method, 'conversations.history');
  assert.equal(read?.args.include_all_metadata, 'true');
  assert.equal(Number(read?.args.oldest), (MORNING - 60_000) / 1_000, 'from a minute before the claim');
  assert.equal(Number(read?.args.latest), (MORNING + ROUTINE_LIMITS.deliveryLeaseMs + 60_000) / 1_000, 'to a minute after its lease');
});

test('an adopted post with the same change key leaves the rerun nothing to post', async () => {
  const h = await harness();
  const first = await h.run();
  h.slack.failNextPost('landed');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown', 'k1');

  h.at(MORNING + HOUR);
  const retry = await h.run('run_now');
  assert.equal(await h.deliver(retry, 'Daily brief, rerun', 'k1'), undefined);
  assert.equal(h.slack.posts().length, 1);
  assert.equal((await h.store.getRun(first.id))?.deliveryStatus, 'delivered');
  assert.equal((await h.store.getRoutine(h.routine.id))?.lastChangeKeyHash, hashRoutineValue('k1'), 'as its delivery would have');
});

test('an uncertain post that never reached Slack leaves the day to the next run\'s one top-level post', async () => {
  const h = await harness();
  const first = await h.run();
  h.slack.failNextPost('lost');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown');

  h.at(MORNING + HOUR);
  const retry = await h.run('run_now');
  await h.deliver(retry, 'Daily brief, rerun', 'k1');
  const [post] = h.slack.posts();
  assert.equal(post?.thread_ts, undefined);
  assert.equal(h.slack.messages().length, 1);
  assert.equal((await h.store.getRun(first.id))?.deliveryStatus, 'failed', 'Slack showed it was never posted');

  h.at(MORNING + 2 * HOUR);
  await h.settle(retry, 'succeeded');
  const third = await h.run('run_now');
  await h.deliver(third, 'Later', 'k3');
  assert.equal(h.slack.reads().length, 1, 'a settled attempt is not read back again');
});

test('a read-back adopts only a post from the bot that posts for the schedule', async () => {
  const h = await harness();
  const first = await h.run();
  h.slack.failNextPost('lost');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown');
  h.slack.seed({
    user: 'U_OTHER', text: 'Looks like the brief',
    metadata: {
      event_type: 'chickpea_scheduled_post',
      event_payload: { schedule_id: h.routine.id, run_id: first.id, report_date: '2026-12-01' },
    },
  });

  h.at(MORNING + HOUR);
  const retry = await h.run('run_now');
  await h.deliver(retry, 'Daily brief, rerun', 'k1');
  assert.equal(h.slack.posts()[0]?.thread_ts, undefined, 'another user\'s message is not the day\'s post');
  assert.equal((await h.store.getRun(first.id))?.deliveryStatus, 'failed');
});

test('a read-back that fails, or cannot cover the attempt, posts nothing and records unknown again', async () => {
  for (const failure of ['error', 'uncovered'] as const) {
    const h = await harness();
    const first = await h.run();
    h.slack.failNextPost('landed');
    await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
    await h.settle(first, 'failed', 'delivery_unknown');
    // Others' messages in the attempt's window, more than two paced pages hold.
    for (let index = 0; index < 40; index += 1) h.slack.seed({ user: 'U_OTHER', text: `chatter ${index}` });

    h.at(MORNING + HOUR);
    const retry = await h.run('run_now');
    const outcomes: Array<{ outcome: string; safeFailureCode?: string }> = [];
    const workLifecycle = {
      beforeDelivery: async () => 'delivery_attempt',
      afterDelivery: async (input: { outcome: string; safeFailureCode?: string }) => { outcomes.push(input); },
    } as unknown as ShadowWorkLifecycle;
    if (failure === 'error') h.slack.failReads();
    await assert.rejects(
      h.deliver(retry, 'Daily brief, rerun', 'k2', failure === 'uncovered' ? { workLifecycle, readGate: () => PACED } : { workLifecycle }),
      (error: unknown) => error instanceof RoutineRuntimeError && error.failureClass === 'delivery_unknown' &&
        error.publicError === "Chickpea could not confirm whether today's earlier post from this schedule reached Slack, so it did not post this result.",
    );
    assert.equal(h.slack.posts().length, 1, `${failure}: nothing more is posted`);
    assert.deepEqual(outcomes, [{ attemptId: 'delivery_attempt', outcome: 'unknown', safeFailureCode: 'delivery_readback_unavailable' }]);
    assert.equal((await h.store.getRun(retry.id))?.deliveryStatus, 'unknown');
    assert.equal((await h.store.getRun(first.id))?.deliveryStatus, 'unknown', 'the earlier attempt stays uncertain');
    if (failure === 'uncovered') {
      assert.deepEqual(h.slack.reads().map((read) => read.args.limit), ['15', '15'], 'two paced pages, no more');
    }
  }
});

test('the first run after local midnight starts a new top-level post', async () => {
  const h = await harness();
  h.at(Date.UTC(2026, 11, 2, 7, 30));
  const lateEvening = await h.run();
  await h.deliver(lateEvening, 'Evening brief', 'k1');
  await h.settle(lateEvening, 'succeeded');

  h.at(Date.UTC(2026, 11, 2, 8, 30));
  const nextDay = await h.run();
  await h.deliver(nextDay, 'Morning brief', 'k1');
  const posts = h.slack.posts();
  assert.deepEqual(posts.map((post) => post.thread_ts), [undefined, undefined]);
  assert.deepEqual(posts.map((post) => JSON.parse(post.metadata ?? '{}').event_payload.report_date), ['2026-12-01', '2026-12-02']);
});

test('a schedule whose channel changes posts at the top level of the new channel', async () => {
  const h = await harness();
  const first = await h.run();
  await h.deliver(first, 'Daily brief', 'k1');
  await h.settle(first, 'succeeded');

  h.at(MORNING + HOUR);
  const moved: RoutineDefinition = { ...h.routine, channelId: 'C_OTHER', destination: { kind: 'channel', channelId: 'C_OTHER' } };
  const second = await h.run('run_now');
  await h.deliver(second, 'Daily brief', 'k1', { routine: moved });
  const [, post] = h.slack.posts();
  assert.deepEqual([post?.channel, post?.thread_ts], ['C_OTHER', undefined]);
});

test('overlapping runs of one report date make one top-level post', async () => {
  const h = await harness();
  const failed = await h.run();
  await h.settle(failed, 'failed', 'tool_failed');
  const release = h.slack.holdNextPost();
  const notice = deliverRoutineFailureNotice({
    store: h.store, run: (await h.store.getRun(failed.id))!, routine: h.routine, access: ACCESS,
    publicError: 'A tool failed.', now: () => h.now(),
  }, h.slack.client);
  await h.slack.posting();

  h.at(MORNING + 1_000);
  const rerun = await h.run('run_now');
  await assert.rejects(h.deliver(rerun, 'Daily brief', 'k1'), (error: unknown) => error instanceof RoutineDeliveryBusyError);
  assert.equal((await h.store.getRun(rerun.id))?.deliveryStatus, 'none', 'the refused run claims nothing');

  release();
  const top = await notice;
  await h.deliver(rerun, 'Daily brief', 'k1');
  assert.equal(h.slack.posts().at(-1)?.thread_ts, top?.messageTs);
  assert.equal(h.slack.messages().filter((message) => !message.thread_ts).length, 1);
});

test('a saved thread takes every post of the day as before', async () => {
  const saved = '1796000000.000100';
  const h = await harness({ kind: 'channel', channelId: CHANNEL, threadTs: saved });
  h.slack.seed({ user: 'U_MEMBER', text: 'Post the brief here', ts: saved });
  const first = await h.run();
  await h.deliver(first, 'Daily brief', 'k1');
  await h.settle(first, 'succeeded');
  h.at(MORNING + HOUR);
  const second = await h.run('run_now');
  await h.deliver(second, 'Daily brief', 'k1');
  assert.deepEqual(h.slack.posts().map((post) => post.thread_ts), [saved, saved], 'same change key, still posted');
});

test('the delivery claim is busy only while another run of the same report date holds a lease', async () => {
  const h = await harness();
  const first = await h.run();
  await h.settle(first, 'failed', 'tool_failed');
  const lease = { at: MORNING, leaseUntil: MORNING + ROUTINE_LIMITS.deliveryLeaseMs };
  assert.equal(await h.store.claimDelivery({ occurrenceId: first.id, ...lease }), 'claimed');

  h.at(MORNING + HOUR);
  const sameDay = await h.run('run_now');
  assert.equal(await h.store.claimDelivery({ occurrenceId: sameDay.id, ...lease }), 'busy');
  await h.settle(sameDay, 'failed', 'tool_failed');

  h.at(Date.UTC(2026, 11, 2, 9));
  const nextDay = await h.run('run_now');
  assert.equal(await h.store.claimDelivery({ occurrenceId: nextDay.id, ...lease }), 'claimed');

  const legacy = await (h.store as unknown as { execute(request: RoutineRpcRequest): Promise<RoutineRpcResponse> })
    .execute({ kind: 'claim_delivery', input: { occurrenceId: sameDay.id, ...lease } });
  assert.deepEqual(legacy, { kind: 'delivery_claim', outcome: 'claimed' }, 'a Worker on the earlier build claims as it did, beside a live lease');
  await h.store.recordDelivery({ occurrenceId: first.id, outcome: 'unknown', at: MORNING + 1 });
  assert.equal((await h.store.getRun(first.id))?.deliveryLeaseUntil, lease.leaseUntil, 'an unknown outcome keeps its window');
  assert.deepEqual(
    (await h.store.listReportDateDeliveries({ routineId: h.routine.id, channelId: CHANNEL, scheduledFor: MORNING }))
      .map((entry) => [entry.runId, entry.deliveryStatus, entry.deliveryLeaseUntil]),
    [[first.id, 'unknown', lease.leaseUntil]],
  );
  await assert.rejects(
    h.store.reconcileDelivery({ occurrenceId: nextDay.id, at: MORNING, outcome: 'failed' }),
    /superseded/, 'only an unknown outcome is reconciled',
  );
  assert.equal((await h.store.releaseDelivery({ occurrenceId: nextDay.id })).deliveryStatus, 'none');
});

const ACCESS: RoutineRuntimeAccess = {
  config: {
    agentId: 'agent_default',
    model: 'anthropic/claude-sonnet-4',
    agent: { id: 'agent_default', name: 'Default' },
  } as never,
  accessHash: 'a'.repeat(64),
  botToken: 'xoxb-test',
  botUserId: BOT,
};

const PACED: SlackReadGate = { gated: true, reserve: async () => ({ ok: true }), rateLimited: async () => {} };

function isDeliveryUnknown(error: unknown): boolean {
  return error instanceof RoutineRuntimeError && error.failureClass === 'delivery_unknown';
}

/** One daily schedule in Los Angeles over the real store, posting to a Slack fake. */
async function harness(destination?: RoutineDestination) {
  let clock = MORNING;
  const store = new SqliteRoutineStore(':memory:', () => clock);
  const routine = await store.save({
    actorId: 'U_MEMBER', actorClass: 'member', workspaceId: 'T_TEST', channelId: CHANNEL,
    ...(destination ? { destination } : {}),
    draft: {
      action: 'create', routineId: 'routine_daily_brief',
      definition: {
        name: 'Daily brief', description: '', taskText: 'Summarize yesterday.',
        triggerKind: 'schedule', scheduleInput: 'Every day at 9am',
        scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 9 * * *' }),
        timezone: PACIFIC, outputPolicy: 'post', authorityMode: 'live_channel_v1',
      },
      nextRunAt: MORNING, projectedDailyStarts: 1, reservations: [{ windowStart: MORNING, count: 1 }],
    },
    idempotencyKey: 'create:daily-brief',
  });
  const slack = fakeSlack(() => clock);
  let runs = 0;
  return {
    store, routine, slack,
    now: () => clock,
    at(ms: number) { clock = ms; },
    async run(triggerSource: 'schedule' | 'run_now' = 'schedule'): Promise<RoutineRun> {
      runs += 1;
      const runId = `rrun_brief_${runs}`;
      await store.createOccurrence({
        runId, idempotencyKey: `run:${runId}`, routineId: routine.id, routineVersion: routine.version,
        scheduledFor: clock, triggerSource, queuedAt: clock, deadlineAt: clock + ROUTINE_LIMITS.occurrenceDeadlineMs,
        ...(triggerSource === 'run_now' ? { requestedBy: 'U_MEMBER' } : {}),
      });
      await store.startAdmissionAttempt({ occurrenceId: runId, owner: 'test', invokeStartedAt: clock, leaseUntil: clock + 30_000 });
      await store.beginOccurrence({ occurrenceId: runId, flueRunId: `flue_${runId}`, startedAt: clock });
      return (await store.getRun(runId))!;
    },
    deliver(run: RoutineRun, message: string, changeKey: string, extra: Partial<Parameters<typeof deliverRoutineResult>[0]> = {}) {
      return deliverRoutineResult({
        store, run, routine, access: ACCESS, message, changeKeyHash: hashRoutineValue(changeKey), now: () => clock, ...extra,
      }, slack.client);
    },
    async settle(run: RoutineRun, to: 'succeeded' | 'failed', failureClass?: RoutineRun['failureClass'], changeKey?: string) {
      await store.transitionRun({
        occurrenceId: run.id, from: ['running'], to, at: clock,
        ...(failureClass ? { failureClass, publicError: 'The run did not finish.' } : {}),
        ...(changeKey ? { changeKeyHash: hashRoutineValue(changeKey) } : {}),
      });
    },
  };
}

interface FakeMessage {
  channel: string;
  ts: string;
  user: string;
  text: string;
  thread_ts?: string;
  metadata?: unknown;
}

/**
 * Slack as a scheduled post meets it: a reply needs a thread that exists, and
 * history returns message metadata only when asked to include it.
 */
function fakeSlack(clock: () => number) {
  const messages: FakeMessage[] = [];
  const calls: Array<{ method: string; args: Record<string, string> }> = [];
  /** The arguments of each post that made a message, whatever Slack answered. */
  const posts: Array<Record<string, string>> = [];
  let nextPost: 'landed' | 'lost' | undefined;
  let held: Promise<void> | undefined;
  let heldStarted: (() => void) | undefined;
  let readsFail = false;
  let lastMicros = 0;
  const nextTs = () => {
    lastMicros = Math.max(lastMicros + 1, clock() * 1_000);
    return (lastMicros / 1_000_000).toFixed(6);
  };
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async (url, init) => {
      const method = new URL(String(url)).pathname.split('/').pop()!;
      const args = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
      calls.push({ method, args });
      if (method === 'chat.postMessage') {
        if (held) {
          const wait = held;
          held = undefined;
          heldStarted?.();
          await wait;
        }
        if (args.thread_ts && !messages.some((message) =>
          message.channel === args.channel && message.ts === args.thread_ts && !message.thread_ts)) {
          return json({ ok: false, error: 'thread_not_found' });
        }
        const outcome = nextPost;
        nextPost = undefined;
        if (outcome === 'lost') throw new Error('socket closed before send');
        const message: FakeMessage = {
          channel: args.channel!, ts: nextTs(), user: BOT, text: args.text ?? '',
          ...(args.thread_ts ? { thread_ts: args.thread_ts } : {}),
          ...(args.metadata ? { metadata: JSON.parse(args.metadata) } : {}),
        };
        messages.push(message);
        posts.push(args);
        if (outcome === 'landed') throw new Error('socket closed after send');
        return json({ ok: true, channel: message.channel, ts: message.ts });
      }
      if (method === 'conversations.history' || method === 'conversations.replies') {
        if (readsFail) return json({ ok: false, error: 'internal_error' });
        const oldest = Number(args.oldest ?? 0);
        const latest = Number(args.latest ?? Number.POSITIVE_INFINITY);
        const inWindow = (message: FakeMessage) => Number(message.ts) >= oldest && Number(message.ts) <= latest;
        const inChannel = messages.filter((message) => message.channel === args.channel);
        let rows: FakeMessage[];
        if (method === 'conversations.history') {
          rows = inChannel.filter((message) => !message.thread_ts && inWindow(message)).reverse();
        } else {
          const parent = inChannel.find((message) => message.ts === args.ts && !message.thread_ts);
          if (!parent) return json({ ok: false, error: 'thread_not_found' });
          rows = [parent, ...inChannel.filter((message) => message.thread_ts === args.ts && inWindow(message))];
        }
        const start = Number(args.cursor ?? 0);
        const limit = Number(args.limit ?? 100);
        const more = start + limit < rows.length;
        return json({
          ok: true,
          messages: rows.slice(start, start + limit).map(({ metadata, channel: _channel, ...message }) =>
            args.include_all_metadata === 'true' && metadata ? { ...message, metadata } : message),
          has_more: more,
          ...(more ? { response_metadata: { next_cursor: String(start + limit) } } : {}),
        });
      }
      return json({ ok: false, error: 'unknown_method' });
    },
  });
  return {
    client,
    messages: () => messages,
    posts: () => posts,
    reads: () => calls.filter((call) => call.method.startsWith('conversations.')),
    failNextPost(outcome: 'landed' | 'lost') { nextPost = outcome; },
    failReads() { readsFail = true; },
    seed(message: { user: string; text: string; ts?: string; metadata?: unknown }) {
      messages.push({
        channel: CHANNEL, ts: message.ts ?? nextTs(), user: message.user, text: message.text,
        ...(message.metadata ? { metadata: message.metadata } : {}),
      });
    },
    /** The next post waits for the returned release; `posting()` settles once it has started. */
    holdNextPost(): () => void {
      let release!: () => void;
      held = new Promise((resolve) => { release = resolve; });
      return release;
    },
    posting(): Promise<void> {
      return new Promise((resolve) => { heldStarted = resolve; });
    },
  };
}
