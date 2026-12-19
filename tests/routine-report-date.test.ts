import assert from 'node:assert/strict';
import { test } from 'node:test';

import { WebClient } from '@slack/web-api';

import { prepareRoutineDayPost, ROUTINE_DAY_POST_INSTRUCTION, type RoutineReadBack } from '../src/routines/day-post.ts';
import {
  deliverRoutineFailureNotice,
  deliverRoutineResult,
  type RoutineThreadRecord,
} from '../src/routines/delivery.ts';
import { hashRoutineValue } from '../src/routines/ids.ts';
import { ROUTINE_LIMITS } from '../src/routines/limits.ts';
import { routineReportDate, routineReportDay } from '../src/routines/report-date.ts';
import { RoutineRuntimeError, type RoutineRuntimeAccess } from '../src/routines/runtime.ts';
import { SqliteRoutineStore } from '../src/routines/store.ts';
import type {
  RoutineAgentSettlementV1,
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
/** Chickpea's app: a post it makes under an Agent's name comes back from Slack with no user. */
const APP = 'A_CHICKPEA';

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
  assert.equal((await h.prepare(correction)).instruction, ROUTINE_DAY_POST_INSTRUCTION, 'its prompt says it replies under the day\'s post');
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

test('a schedule that runs several times a day posts each slot at the top level, as before', async () => {
  const h = await harness();
  const morning = await h.run();
  await h.deliver(morning, 'Morning digest', 'k1');
  await h.settle(morning, 'succeeded');

  h.at(MORNING + 7 * HOUR);
  const afternoon = await h.run();
  assert.equal((await h.prepare(afternoon)).instruction, undefined, 'its prompt is the one it always had');
  await h.deliver(afternoon, 'Afternoon digest', 'k1');
  assert.deepEqual(h.slack.posts().map((post) => post.thread_ts), [undefined, undefined],
    'another slot posts at the top level, even with an unchanged change key');
});

test('a run now before the day\'s scheduled run posts at the top level, and so does the scheduled run', async () => {
  const h = await harness();
  h.at(MORNING - HOUR);
  const trial = await h.run('run_now');
  await h.deliver(trial, 'Daily brief, a trial', 'k1');
  await h.settle(trial, 'succeeded');

  h.at(MORNING);
  const scheduled = await h.run();
  assert.equal((await h.prepare(scheduled)).instruction, undefined, 'its prompt is the one it always had');
  await h.deliver(scheduled, 'Daily brief', 'k1');
  assert.deepEqual(h.slack.posts().map((post) => post.thread_ts), [undefined, undefined],
    'the scheduled brief is not hidden under the trial, as before');
});

test('a post made under an Agent\'s name that reached Slack becomes the day\'s post, and the next run replies under it', async () => {
  const h = await harness();
  const first = await h.run();
  h.slack.failNextPost('landed');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown');
  const landed = h.slack.messages()[0]!;
  assert.deepEqual([landed.user, landed.subtype, landed.app_id], [undefined, 'bot_message', APP],
    'Slack keeps a post under the Agent\'s name without its user');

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

test('a post the Agent\'s own bot made is matched by its user', async () => {
  const h = await harness();
  const own: RoutineRuntimeAccess = { ...ACCESS, speaker: { kind: 'own_bot', botUserId: BOT } };
  const first = await h.run();
  h.slack.failNextPost('landed');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1', { access: own }), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown');
  const landed = h.slack.messages()[0]!;
  assert.equal(landed.user, BOT);

  h.at(MORNING + HOUR);
  const retry = await h.run('run_now');
  await h.deliver(retry, 'Daily brief, rerun', 'k2', { access: own });
  assert.equal(h.slack.posts()[1]?.thread_ts, landed.ts);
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

test('a read-back adopts only a post this installation made', async () => {
  const h = await harness();
  const first = await h.run();
  h.slack.failNextPost('lost');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown');
  const metadata = {
    event_type: 'chickpea_scheduled_post',
    event_payload: { schedule_id: h.routine.id, run_id: first.id, report_date: '2026-12-01' },
  };
  h.slack.seed({ subtype: 'bot_message', bot_id: 'B_OTHER', app_id: 'A_OTHER', text: 'Another app', metadata });
  h.slack.seed({ user: 'U_OTHER', app_id: APP, text: 'A person, whatever its app says', metadata });
  h.slack.seed({ subtype: 'bot_message', app_id: APP, bot_profile: { app_id: 'A_OTHER' }, text: 'Two apps', metadata });

  h.at(MORNING + HOUR);
  const retry = await h.run('run_now');
  await h.deliver(retry, 'Daily brief, rerun', 'k1');
  assert.equal(h.slack.posts()[0]?.thread_ts, undefined, 'no other author\'s message is the day\'s post');
  assert.equal((await h.store.getRun(first.id))?.deliveryStatus, 'failed');
});

test('without its app known, a post under an Agent\'s name cannot be told apart, so the rerun posts nothing', async () => {
  const h = await harness();
  const first = await h.run();
  h.slack.failNextPost('landed');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown');

  h.at(MORNING + HOUR);
  const retry = await h.run('run_now');
  const unnamed = { ...THREAD_RECORD, getWorkspaceInstallation: async () => ({ runtimeContract: 'legacy' }) } as unknown as RoutineThreadRecord;
  await assert.rejects(h.deliver(retry, 'Daily brief, rerun', 'k2', { threadRecord: unnamed }), isReadBackUnavailable);
  assert.equal(h.slack.posts().length, 1);
  assert.equal((await h.store.getRun(first.id))?.deliveryStatus, 'unknown');
});

test('a read-back that fails, or cannot cover the attempt, posts nothing and leaves later runs nothing to settle', async () => {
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
    const settled: unknown[] = [];
    const workLifecycle = {
      beforeDelivery: async () => assert.fail('nothing is attempted'),
      settleWithoutDelivery: async (input: unknown) => { settled.push(input); },
    } as unknown as ShadowWorkLifecycle;
    if (failure === 'error') h.slack.failReads();
    await assert.rejects(
      h.deliver(retry, 'Daily brief, rerun', 'k2', failure === 'uncovered' ? { workLifecycle, readBack: readBack(PACED) } : { workLifecycle }),
      isReadBackUnavailable,
    );
    assert.equal(h.slack.posts().length, 1, `${failure}: nothing more is posted`);
    assert.deepEqual(settled, [{ terminalDisposition: 'failed', safeFailureCode: 'delivery_readback_unavailable' }]);
    assert.equal((await h.store.getRun(retry.id))?.deliveryStatus, 'none', 'it posted nothing, so its claim is released');
    assert.equal((await h.store.getRun(first.id))?.deliveryStatus, 'unknown', 'the earlier attempt stays uncertain');
    if (failure === 'uncovered') {
      assert.deepEqual(h.slack.reads().map((read) => read.args.limit), ['15', '15'], 'two paced pages, no more');
    }
  }
});

test('runs that could not read back owe later runs nothing, so the first with a read to spare posts', async () => {
  // A lost attempt is the one that tells: every attempt after it must be settled before the top-level post.
  for (const outcome of ['landed', 'lost'] as const) {
    const h = await harness();
    const first = await h.run();
    h.slack.failNextPost(outcome);
    await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
    await h.settle(first, 'failed', 'delivery_unknown');
    const landed = h.slack.messages()[0];

    const spent: SlackReadGate = { gated: true, reserve: async () => ({ ok: false, retryAt: 0 }), rateLimited: async () => {} };
    for (const hours of [1, 2]) {
      h.at(MORNING + hours * HOUR);
      const refused = await h.run('run_now');
      await assert.rejects(h.deliver(refused, 'Daily brief, rerun', 'k2', { readBack: readBack(spent) }), isReadBackUnavailable);
      await h.settle(refused, 'failed', 'delivery_unknown');
    }

    h.at(MORNING + 3 * HOUR);
    let left = 1;
    const oneRead: SlackReadGate = {
      gated: true, reserve: async () => (left-- > 0 ? { ok: true } : { ok: false, retryAt: 0 }), rateLimited: async () => {},
    };
    const third = await h.run('run_now');
    await h.deliver(third, 'Daily brief, rerun', 'k2', { readBack: readBack(oneRead) });
    assert.equal(h.slack.posts().at(-1)?.thread_ts, landed?.ts,
      `${outcome}: it settles the one attempt that may have posted, and posts under it or in its place`);
    assert.equal(h.slack.reads().length, 1);
  }
});

test('a run whose post is unknown, or that posted nothing, fails without pausing its schedule', async () => {
  const h = await harness();
  const refused = await h.run('run_now');
  await h.settle(refused, 'failed', 'delivery_unknown');
  assert.equal((await h.store.getRoutine(h.routine.id))?.state, 'active');
  assert.equal(await h.store.getRecoveryDelivery(refused.id), undefined, 'and no paused notice is queued');

  h.at(MORNING + HOUR);
  const uncertain = await h.run('run_now');
  h.slack.failNextPost('lost');
  await assert.rejects(h.deliver(uncertain, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(uncertain, 'failed', 'delivery_unknown');
  // Without an external write that may have happened, the next run is safe: it reads the post back.
  assert.equal((await h.store.getRoutine(h.routine.id))?.state, 'active', 'a post that may have landed does not pause it');
});

test('an earlier attempt is not proven absent while its post could still land', async () => {
  const h = await harness();
  const first = await h.run();
  h.slack.failNextPost('lost');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown');

  h.at(MORNING + 20_000);
  const early = await h.run('run_now');
  await assert.rejects(h.deliver(early, 'Daily brief, rerun', 'k1'), isReadBackUnavailable);
  assert.deepEqual([h.slack.posts().length, h.slack.reads().length], [0, 0], 'nothing is read or posted yet');
  await h.settle(early, 'failed', 'delivery_unknown');

  h.at(MORNING + 2 * 60_000);
  const later = await h.run('run_now');
  await h.deliver(later, 'Daily brief, rerun', 'k1');
  assert.deepEqual(h.slack.posts().map((post) => post.thread_ts), [undefined]);
  assert.equal(h.slack.reads().length, 1);
});

test('the run\'s own context read settles an earlier attempt when it covers it, with no second read', async () => {
  for (const outcome of ['landed', 'lost'] as const) {
    const h = await harness();
    const first = await h.run();
    h.slack.failNextPost(outcome);
    await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
    await h.settle(first, 'failed', 'delivery_unknown');

    h.at(MORNING + HOUR);
    const rerun = await h.run('run_now');
    const dayPost = await h.prepare(rerun);
    assert.ok(dayPost.contextClient, `${outcome}: the context read records what it sees`);
    // The context read: the destination's last day, up to this run's due time, through the recording client.
    await dayPost.contextClient.conversations.history({
      channel: CHANNEL, latest: slackTs(MORNING + HOUR), oldest: slackTs(MORNING + HOUR - 24 * HOUR), inclusive: true, limit: 16,
    });
    assert.equal(h.slack.reads()[0]?.args.include_all_metadata, 'true');

    await h.deliver(rerun, 'Daily brief, rerun', 'k2', { readBack: dayPost });
    assert.equal(h.slack.reads().length, 1, `${outcome}: only the context read`);
    assert.equal((await h.store.getRun(first.id))?.deliveryStatus, outcome === 'landed' ? 'delivered' : 'failed');
    assert.equal(h.slack.posts().at(-1)?.thread_ts, outcome === 'landed' ? h.slack.messages()[0]?.ts : undefined);
  }
});

test('a context read that does not cover the attempt leaves it to one bounded read', async () => {
  for (const shortfall of ['ends too early', 'stops too late'] as const) {
    const h = await harness();
    const first = await h.run();
    h.slack.failNextPost('lost');
    await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
    await h.settle(first, 'failed', 'delivery_unknown');
    for (const minutes of [30, 31]) {
      h.at(MORNING + minutes * 60_000);
      h.slack.seed({ user: 'U_OTHER', text: `Chatter at ${minutes}` });
    }

    h.at(MORNING + HOUR);
    const rerun = await h.run('run_now');
    const dayPost = await h.prepare(rerun);
    await dayPost.contextClient!.conversations.history(shortfall === 'ends too early'
      ? { channel: CHANNEL, latest: slackTs(MORNING + 60_000), oldest: slackTs(MORNING - HOUR), limit: 16 }
      : { channel: CHANNEL, latest: slackTs(MORNING + HOUR), oldest: slackTs(MORNING - HOUR), limit: 1 });
    await h.deliver(rerun, 'Daily brief, rerun', 'k2', { readBack: dayPost });
    assert.equal(h.slack.reads().length, 2, `${shortfall}: one more read`);
    assert.equal((await h.store.getRun(first.id))?.deliveryStatus, 'failed');
  }
});

test('a refused context read proves nothing, so the attempt is read back', async () => {
  const h = await harness();
  const first = await h.run();
  h.slack.failNextPost('landed');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown');

  h.at(MORNING + HOUR);
  const rerun = await h.run('run_now');
  // A client that answers Slack's refusal instead of throwing it.
  const refusing = { conversations: { history: async () => ({ ok: false, error: 'internal_error' }) } } as unknown as WebClient;
  const dayPost = await h.prepare(rerun, undefined, refusing);
  await dayPost.contextClient!.conversations.history({
    channel: CHANNEL, latest: slackTs(MORNING + HOUR), oldest: slackTs(MORNING + HOUR - 24 * HOUR), inclusive: true, limit: 16,
  });
  await h.deliver(rerun, 'Daily brief, rerun', 'k2', { readBack: dayPost });
  assert.equal(h.slack.posts().at(-1)?.thread_ts, h.slack.messages()[0]?.ts, 'it replies under the post that landed');
  assert.equal(h.slack.reads().length, 1, 'one bounded read');
});

test('a context read covers only what Slack held when it was sent', async () => {
  const h = await harness();
  const first = await h.run();
  h.slack.failNextPost('lost');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown');

  h.at(MORNING + 90_000);
  const rerun = await h.run('run_now');
  const dayPost = await h.prepare(rerun);
  await dayPost.contextClient!.conversations.history({
    channel: CHANNEL, latest: slackTs(MORNING + HOUR), oldest: slackTs(MORNING - HOUR), inclusive: true, limit: 16,
  });
  // The attempt's post lands after that read, inside the attempt's window.
  h.at(MORNING + 100_000);
  h.slack.seed({
    subtype: 'bot_message', bot_id: 'B_CHICKPEA', app_id: APP, text: 'Daily brief',
    metadata: { event_type: 'chickpea_scheduled_post', event_payload: { schedule_id: h.routine.id, run_id: first.id, report_date: '2026-12-01' } },
  });

  h.at(MORNING + 150_000);
  await h.deliver(rerun, 'Daily brief, rerun', 'k2', { readBack: dayPost });
  assert.equal(h.slack.posts().at(-1)?.thread_ts, h.slack.messages()[0]?.ts, 'it replies under the post that landed');
  assert.equal((await h.store.getRun(first.id))?.deliveryStatus, 'delivered');
});

test('a run now after today\'s post was deleted replies under the next post of the day, or posts at the top level', async () => {
  const h = await harness();
  const first = await h.run();
  const top = await h.deliver(first, 'Daily brief', 'k1');
  await h.settle(first, 'succeeded');
  h.slack.remove(top!.messageTs);

  h.at(MORNING + HOUR);
  const rerun = await h.run('run_now');
  const receipt = await h.deliver(rerun, 'Corrected brief', 'k2');
  assert.deepEqual(h.slack.attempts().map((post) => post.thread_ts), [undefined, top!.messageTs, undefined],
    'Slack refuses the reply, so the same claim posts at the top level');
  assert.equal((await h.store.getRun(rerun.id))?.deliveryStatus, 'delivered');
  assert.equal(receipt?.messageTs, h.slack.messages().at(-1)?.ts);
  await h.settle(rerun, 'succeeded');
  assert.equal((await h.store.getRoutine(h.routine.id))?.state, 'active');

  h.at(MORNING + 2 * HOUR);
  const again = await h.run('run_now');
  await h.deliver(again, 'Second correction', 'k3');
  assert.equal(h.slack.posts().at(-1)?.thread_ts, receipt?.messageTs, 'the next post of the day takes the reply');
});

test('a result never replies under a notice, and a notice replies under the day\'s result unless the schedule stopped', async () => {
  const h = await harness();
  const failed = await h.run();
  await h.settle(failed, 'failed', 'tool_failed');
  await h.notice(failed);
  assert.equal(h.slack.posts()[0]?.thread_ts, undefined, 'with no result today, the notice posts at the top level');

  h.at(MORNING + HOUR);
  const rerun = await h.run('run_now');
  assert.equal((await h.prepare(rerun)).instruction, undefined, 'a notice is no brief to correct');
  const brief = await h.deliver(rerun, 'Daily brief', 'k1');
  assert.equal(h.slack.posts()[1]?.thread_ts, undefined, 'the brief is not hidden under the notice');
  await h.settle(rerun, 'succeeded');

  h.at(MORNING + 2 * HOUR);
  const second = await h.run('run_now');
  await h.settle(second, 'failed', 'tool_failed');
  await h.notice(second);
  assert.equal(h.slack.posts()[2]?.thread_ts, brief?.messageTs, 'a later run\'s failure replies under the brief');

  h.at(MORNING + 3 * HOUR);
  const third = await h.run('run_now');
  await h.settle(third, 'failed', 'tool_failed');
  await h.notice(third, { ...h.routine, state: 'paused' });
  assert.equal(h.slack.posts()[3]?.thread_ts, undefined, 'a notice that the schedule stopped stays at the top level');
});

test('a run that failed after its result settled, before posting it, leaves only a notice, never the day\'s post', async () => {
  for (const notice of ['delivered', 'uncertain'] as const) {
    const h = await harness();
    const failed = await h.run();
    await h.complete(failed);
    await h.settle(failed, 'failed', 'tool_failed');
    if (notice === 'uncertain') h.slack.failNextPost('landed');
    await h.notice(failed).catch(() => undefined);
    assert.equal(h.slack.posts()[0]?.thread_ts, undefined);

    h.at(MORNING + HOUR);
    const rerun = await h.run('run_now');
    assert.equal((await h.prepare(rerun)).instruction, undefined, `${notice}: a notice is no brief to correct`);
    await h.deliver(rerun, 'Daily brief', 'k1');
    assert.equal(h.slack.posts()[1]?.thread_ts, undefined, `${notice}: the brief is not hidden under the notice`);
    assert.equal(h.slack.reads().length, 0, `${notice}: a notice is not read back`);
  }
});

test('a resumed run\'s prompt keeps the line its dispatched prompt carried', async () => {
  const h = await harness();
  const first = await h.run();
  await h.deliver(first, 'Daily brief', 'k1');
  await h.settle(first, 'succeeded');

  h.at(MORNING + HOUR);
  const rerun = await h.run('run_now');
  assert.equal((await h.prepare(rerun)).instruction, ROUTINE_DAY_POST_INSTRUCTION);
  assert.equal((await h.prepare(rerun, `Instructions.\n\nContext.\n${ROUTINE_DAY_POST_INSTRUCTION}`)).instruction, undefined,
    'dispatched without it, before the day had its post: a resume still says nothing');
  assert.equal((await h.prepare(rerun, `Instructions.\n${ROUTINE_DAY_POST_INSTRUCTION}\n\nContext.`)).instruction,
    ROUTINE_DAY_POST_INSTRUCTION);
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

test('the first run after local midnight starts a new top-level post', async () => {
  const h = await harness();
  h.at(Date.UTC(2026, 11, 2, 7, 30));
  const lateEvening = await h.run();
  await h.deliver(lateEvening, 'Evening brief', 'k1');
  await h.settle(lateEvening, 'succeeded');

  h.at(Date.UTC(2026, 11, 2, 8, 30));
  const nextDay = await h.run('run_now');
  await h.deliver(nextDay, 'Morning brief', 'k1');
  const posts = h.slack.posts();
  assert.deepEqual(posts.map((post) => post.thread_ts), [undefined, undefined]);
  assert.deepEqual(posts.map((post) => JSON.parse(post.metadata ?? '{}').event_payload.report_date), ['2026-12-01', '2026-12-02']);
});

test('a notice in flight never holds back a result of its report date, and the result does not reply under it', async () => {
  const h = await harness();
  const failed = await h.run();
  await h.settle(failed, 'failed', 'tool_failed');
  const release = h.slack.holdNextPost();
  const notice = h.notice(failed);
  await h.slack.posting();

  // The notice holds its own receipt, not the report date's result claim.
  h.at(MORNING + 1_000);
  const rerun = await h.run('run_now');
  await h.deliver(rerun, 'Daily brief', 'k1');
  assert.equal((await h.store.getRun(rerun.id))?.deliveryStatus, 'delivered');
  assert.equal((await h.store.getRun(failed.id))?.noticeDeliveryStatus, 'leased');

  release();
  await notice;
  assert.equal((await h.store.getRun(failed.id))?.deliveryStatus, 'none', "the notice never took the failed run's result columns");
  assert.deepEqual(h.slack.posts().map((post) => post.thread_ts), [undefined, undefined]);
});

test('a saved thread takes every post of the day as before', async () => {
  const saved = '1796000000.000100';
  const h = await harness({ kind: 'channel', channelId: CHANNEL, threadTs: saved });
  h.slack.seed({ user: 'U_MEMBER', text: 'Post the brief here', ts: saved });
  const first = await h.run();
  h.slack.failNextPost('lost');
  await assert.rejects(h.deliver(first, 'Daily brief', 'k1'), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown');
  h.at(MORNING + HOUR);
  const second = await h.run('run_now');
  await h.deliver(second, 'Daily brief', 'k1');
  await h.settle(second, 'succeeded');
  h.at(MORNING + 2 * HOUR);
  const third = await h.run('run_now');
  assert.equal((await h.prepare(third)).instruction, undefined);
  await h.deliver(third, 'Daily brief', 'k1');
  assert.deepEqual(h.slack.posts().map((post) => post.thread_ts), [saved, saved], 'same change key, still posted');
  assert.equal(h.slack.reads().length, 0, 'a saved thread reads nothing back');
});

test('the delivery claim is busy only while another run of the same report date holds a lease', async () => {
  const h = await harness();
  const day = (at: number) => { const { from, to } = routineReportDay(PACIFIC, at); return { from, to }; };
  const lease = { at: MORNING, leaseUntil: MORNING + ROUTINE_LIMITS.deliveryLeaseMs };
  const first = await h.run();
  await h.complete(first);
  assert.equal(await h.store.claimDelivery({ occurrenceId: first.id, ...lease, reportDay: day(MORNING) }), 'claimed');
  await h.settle(first, 'failed', 'delivery_unknown');

  h.at(MORNING + HOUR);
  const sameDay = await h.run('run_now');
  assert.equal(await h.store.claimDelivery({ occurrenceId: sameDay.id, ...lease, reportDay: day(MORNING + HOUR) }), 'busy');
  await h.settle(sameDay, 'failed', 'tool_failed');

  h.at(Date.UTC(2026, 11, 2, 9));
  const nextDay = await h.run('run_now');
  assert.equal(await h.store.claimDelivery({ occurrenceId: nextDay.id, ...lease, reportDay: day(Date.UTC(2026, 11, 2, 9)) }), 'claimed');

  const legacy = await (h.store as unknown as { execute(request: RoutineRpcRequest): Promise<RoutineRpcResponse> })
    .execute({ kind: 'claim_delivery', input: { occurrenceId: sameDay.id, ...lease } });
  assert.deepEqual(legacy, { kind: 'delivery_claim', outcome: 'claimed' }, 'a Worker on the earlier build claims as it did, beside a live lease');
  await h.store.recordDelivery({ occurrenceId: first.id, outcome: 'unknown', at: MORNING + 1 });
  assert.equal((await h.store.getRun(first.id))?.deliveryLeaseUntil, lease.leaseUntil, 'an unknown outcome keeps its window');
  assert.deepEqual(
    (await h.store.listReportDateDeliveries({ routineId: h.routine.id, channelId: CHANNEL, day: day(MORNING) }))
      .map((entry) => [entry.runId, entry.deliveryStatus, entry.deliveryLeaseUntil, entry.triggerSource]),
    [[first.id, 'unknown', lease.leaseUntil, 'schedule']],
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

/** The installation's record, which names its app. */
const THREAD_RECORD = {
  getWorkspaceInstallation: async () => ({ appId: APP, runtimeContract: 'legacy' }),
  putSlackPublicContext: async () => {},
  putAgentThreadRoute: async () => {},
} as unknown as RoutineThreadRecord;

const PACED: SlackReadGate = { gated: true, reserve: async () => ({ ok: true }), rateLimited: async () => {} };

function readBack(gate: SlackReadGate): RoutineReadBack {
  return { contextReads: [], gate: () => gate };
}

function slackTs(ms: number): string {
  return (ms / 1_000).toFixed(6);
}

function isDeliveryUnknown(error: unknown): boolean {
  return error instanceof RoutineRuntimeError && error.failureClass === 'delivery_unknown';
}

function isReadBackUnavailable(error: unknown): boolean {
  return isDeliveryUnknown(error) && (error as RoutineRuntimeError).publicError ===
    "Chickpea could not confirm whether today's earlier post from this schedule reached Slack, so it did not post this result.";
}

function completedSettlement(at: number, moreMessages?: readonly string[]): RoutineAgentSettlementV1 {
  return {
    schemaVersion: 1, outcome: 'completed', settledAt: at,
    result: {
      status: 'succeeded', message: 'Daily brief', changeKeyHash: null, suppressedAsNoOp: false, toolCallCount: 0,
      ...(moreMessages?.length ? { moreMessages: [...moreMessages] } : {}),
      usage: {
        requestedModel: 'openai/test', returnedModel: null, inputTokens: 1, outputTokens: 1, totalTokens: 2,
        cacheReadTokens: 0, cacheWriteTokens: 0, completeness: 'complete',
      },
    },
  } as RoutineAgentSettlementV1;
}

test('a same-day run now replies under the first of an earlier run\'s several posts', async () => {
  const h = await harness();
  const findings = await h.run();
  await h.deliver(findings, 'Finding one', 'k1', { moreMessages: ['Finding two', 'Finding three'] });
  await h.settle(findings, 'succeeded');
  const [first] = h.slack.messages();
  assert.deepEqual(h.slack.posts().map((post) => post.thread_ts), [undefined, undefined, undefined]);

  h.at(MORNING + 2 * HOUR);
  const correction = await h.run('run_now');
  assert.equal((await h.prepare(correction)).instruction, ROUTINE_DAY_POST_INSTRUCTION);
  await h.deliver(correction, 'Correction one', 'k2', { moreMessages: ['Correction two'] });
  assert.deepEqual(h.slack.posts().slice(3).map((post) => post.thread_ts), [first!.ts, first!.ts],
    'each of its posts is a separate reply in that thread');
  assert.deepEqual(h.slack.posts().slice(3).map((post) => JSON.parse(post.metadata!).event_payload.post), [undefined, '1']);
});

test('a run whose claim lapsed after its first post posts the rest where the first went, without placing them again', async () => {
  const h = await harness();
  const brief = await h.run();
  const top = await h.deliver(brief, 'Daily brief', 'k1');
  await h.settle(brief, 'succeeded');

  h.at(MORNING + HOUR);
  const findings = await h.run('run_now');
  const more = { moreMessages: ['Finding two', 'Finding three'] };
  await assert.rejects(h.deliver(findings, 'Finding one', 'k2', {
    ...more,
    // The wait before its second post outlasts the claim, which is given back with the first recorded.
    sleep: async () => h.at(h.now() + ROUTINE_LIMITS.deliveryLeaseMs),
  }), (error: unknown) => error instanceof Error && error.name === 'RoutineDeliveryDeferredError');
  let run = (await h.store.getRun(findings.id))!;
  assert.deepEqual([run.deliveryStatus, run.deliveryPosts?.posted.length, run.deliveryPosts?.threadTs], ['none', 1, top?.messageTs]);
  const before = h.slack.posts().length;

  h.at(h.now() + 60_000);
  await h.deliver(findings, 'Finding one', 'k2', more);
  assert.deepEqual(h.slack.posts().slice(before).map((post) => [post.text?.split('\n')[0], post.thread_ts]),
    [['Finding two', top?.messageTs], ['Finding three', top?.messageTs]]);
  assert.equal(h.slack.reads().length, 0, 'a resumed claim reads nothing back');
  run = (await h.store.getRun(findings.id))!;
  assert.deepEqual([run.deliveryStatus, run.deliveryPosts?.posted.length, run.deliveryAttempts], ['delivered', 3, 0]);
});

test('the store keeps a run\'s posts in order: a repeated write changes nothing, a skipped one is refused, and the last delivers', async () => {
  const h = await harness();
  const run = await h.run();
  await h.complete(run, ['Two', 'Three']);
  const day = routineReportDay(PACIFIC, MORNING);
  const ts = ['1796400000.000100', '1796400001.000100', '1796400002.000100'];
  const post = (index: number, messageTs = ts[index]!) => h.store.recordDeliveryPost({
    occurrenceId: run.id, at: MORNING, index, channelId: CHANNEL, messageTs, changeKeyHash: hashRoutineValue('k1'),
  });
  const refused = (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'routine_delivery_superseded';
  assert.equal(await h.store.claimDelivery({ occurrenceId: run.id, at: MORNING, leaseUntil: MORNING + 60_000, reportDay: day }), 'claimed');
  let current = await post(0);
  assert.deepEqual([current.deliveryStatus, current.deliveryPosts?.posted, current.deliveryAttempts], ['leased', [ts[0]], 1],
    'the claim posting the next post is that post\'s first attempt');
  assert.deepEqual(await post(0), current, 'a write repeated after a lost answer changes nothing');
  await assert.rejects(post(2), refused, 'a post is never recorded ahead of the one before it');
  await post(1);
  const listed = await h.store.listReportDateDeliveries({ routineId: h.routine.id, channelId: CHANNEL, day });
  assert.deepEqual(listed.map(({ deliveryStatus, deliveryMessageTs }) => [deliveryStatus, deliveryMessageTs]), [['delivered', ts[0]]],
    'its first post is the day\'s post while the rest are still going');

  await h.store.recordDelivery({ occurrenceId: run.id, outcome: 'unknown', at: MORNING, failureClass: 'delivery_unknown' });
  await assert.rejects(post(2), refused, 'a post in doubt is settled by its read back, not recorded blind');
  current = await h.store.reconcileDelivery({ occurrenceId: run.id, at: MORNING, outcome: 'delivered', channelId: CHANNEL, messageTs: ts[2]! });
  assert.deepEqual([current.deliveryStatus, current.deliveryMessageTs, current.deliveryPosts?.posted], ['delivered', ts[0], ts]);
});

test('a post a read back settled twice is kept once, and the run still posts the one after it', async () => {
  const h = await harness();
  const run = await h.run();
  await h.complete(run, ['Two', 'Three']);
  const day = routineReportDay(PACIFIC, MORNING);
  const ts = ['1796400000.000100', '1796400001.000100', '1796400002.000100'];
  const claim = () => h.store.claimDelivery({ occurrenceId: run.id, at: MORNING, leaseUntil: MORNING + 60_000, reportDay: day });
  const found = (messageTs: string) => h.store.reconcileDelivery({ occurrenceId: run.id, at: MORNING, outcome: 'delivered', channelId: CHANNEL, messageTs });
  await claim();
  await h.store.recordDeliveryPost({ occurrenceId: run.id, at: MORNING, index: 0, channelId: CHANNEL, messageTs: ts[0]!, changeKeyHash: null });
  await h.store.recordDelivery({ occurrenceId: run.id, outcome: 'unknown', at: MORNING, failureClass: 'delivery_unknown' });
  assert.equal((await found(ts[1]!)).deliveryStatus, 'none', 'the first attempt to read it back settles it');
  assert.equal(await claim(), 'claimed');
  const again = await found(ts[1]!);
  assert.deepEqual([again.deliveryStatus, again.deliveryPosts?.posted], ['leased', ts.slice(0, 2)], 'the overlapping attempt changes nothing');
  await assert.rejects(found(ts[2]!), (error: unknown) => (error as { code?: string }).code === 'routine_delivery_superseded',
    'a post the claim may be posting is never settled from a read back');
  const done = await h.store.recordDeliveryPost({ occurrenceId: run.id, at: MORNING, index: 2, channelId: CHANNEL, messageTs: ts[2]!, changeKeyHash: null });
  assert.deepEqual([done.deliveryStatus, done.deliveryPosts?.posted], ['delivered', ts]);
});

test('a run that stopped partway keeps no change key, so a same-day run with the same result still posts', async () => {
  const h = await harness();
  const partial = await h.run();
  await h.store.recordAgentSettlement({ occurrenceId: partial.id, settlement: {
    ...completedSettlement(MORNING, ['Finding two', 'Finding three']),
    result: { ...(completedSettlement(MORNING, ['Finding two', 'Finding three']) as { result: object }).result, changeKeyHash: hashRoutineValue('k1') },
  } as RoutineAgentSettlementV1 });
  await assert.rejects(h.deliver(partial, 'Finding one', 'k1', {
    moreMessages: ['Finding two', 'Finding three'],
    sleep: async () => h.at(h.now() + ROUTINE_LIMITS.deliveryLeaseMs),
  }), (error: unknown) => error instanceof Error && error.name === 'RoutineDeliveryDeferredError');
  await h.settle(partial, 'failed', 'internal_error', 'k1');
  const listed = await h.store.listReportDateDeliveries({ routineId: h.routine.id, channelId: CHANNEL, day: routineReportDay(PACIFIC, MORNING) });
  assert.deepEqual(listed.map(({ deliveryStatus, changeKeyHash }) => [deliveryStatus, changeKeyHash]), [['delivered', null]]);
  assert.equal((await h.store.getRoutine(h.routine.id))?.lastChangeKeyHash, null);

  h.at(MORNING + HOUR);
  const rerun = await h.run('run_now');
  const before = h.slack.posts().length;
  assert.ok(await h.deliver(rerun, 'Finding one', 'k1'), 'the same result posts again rather than lose the findings that never went out');
  assert.equal(h.slack.posts()[before]?.thread_ts, h.slack.messages()[0]?.ts, 'under the first post, as the day\'s post');
});

test('a post whose record answered with an error but was kept is not posted again: the rest follow', async () => {
  const h = await harness();
  const run = await h.run();
  const lostAnswer = new Proxy(h.store, {
    get(target, key, receiver) {
      if (key !== 'recordDeliveryPost') return Reflect.get(target, key, receiver);
      return async (input: Parameters<typeof target.recordDeliveryPost>[0]) => {
        await target.recordDeliveryPost(input);
        if (input.index === 1) throw new Error('the store answered after it wrote');
        return target.getRun(input.occurrenceId);
      };
    },
  });
  await h.deliver(run, 'Finding one', 'k1', { moreMessages: ['Finding two', 'Finding three'], store: lostAnswer });
  assert.deepEqual(h.slack.posts().map((post) => post.text?.split('\n')[0]), ['Finding one', 'Finding two', 'Finding three']);
  assert.equal((await h.store.getRun(run.id))?.deliveryStatus, 'delivered');
});

test('a result that matches an earlier post still posts when a run that stopped partway came after it', async () => {
  const h = await harness();
  const full = await h.run();
  await h.deliver(full, 'Daily brief', 'k1');
  await h.settle(full, 'succeeded', undefined, 'k1');

  h.at(MORNING + HOUR);
  const partial = await h.run('run_now');
  await assert.rejects(h.deliver(partial, 'Finding one', 'k2', {
    moreMessages: ['Finding two'],
    sleep: async () => h.at(h.now() + ROUTINE_LIMITS.deliveryLeaseMs),
  }), (error: unknown) => error instanceof Error && error.name === 'RoutineDeliveryDeferredError');
  await h.settle(partial, 'failed', 'internal_error', 'k2');

  h.at(MORNING + 2 * HOUR);
  const again = await h.run('run_now');
  assert.ok(await h.deliver(again, 'Daily brief', 'k1'), 'the latest result is the partial one, which nothing matches');
});

test('a run now that finds an earlier run\'s first post, with the rest never sent, posts its own result', async () => {
  const h = await harness();
  const first = await h.run();
  h.slack.failNextPost('landed');
  await assert.rejects(h.deliver(first, 'Finding one', 'k1', { moreMessages: ['Finding two', 'Finding three'] }), isDeliveryUnknown);
  await h.settle(first, 'failed', 'delivery_unknown', 'k1');
  const landed = h.slack.messages()[0]!;

  h.at(MORNING + HOUR);
  const retry = await h.run('run_now');
  assert.ok(await h.deliver(retry, 'Finding one', 'k1'), 'the same key does not match a run that posted 1 of its 3');
  assert.equal(h.slack.posts().at(-1)?.thread_ts, landed.ts, 'under the post it found, the day\'s post');
  assert.equal((await h.store.getRun(first.id))?.deliveryPosts?.posted.length, 1);
});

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
  }, 'system');
  const slack = fakeSlack(() => clock);
  let runs = 0;
  /** A result run's settlement, which delivery finds it by, as the run's execution records before it posts. */
  const complete = async (run: RoutineRun, moreMessages?: readonly string[]) => {
    if ((await store.getRun(run.id))?.flueAgentSettlement) return;
    await store.recordAgentSettlement({ occurrenceId: run.id, settlement: completedSettlement(clock, moreMessages) });
  };
  return {
    store, routine, slack, complete,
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
      const admission = await store.startAdmissionAttempt({
        occurrenceId: runId, owner: 'test', invokeStartedAt: clock, leaseUntil: clock + 30_000,
      });
      await store.prepareAgentDispatch({
        occurrenceId: runId, attempt: admission.attempt, startedAt: clock,
        envelope: { schemaVersion: 1, attemptId: admission.attemptId, instanceId: `inst_${runId}`,
          idempotencyKey: admission.attemptId, message: 'Run the saved task.', initialData: null },
        resolvedAccessHash: 'a'.repeat(64), resolvedAgentId: 'agent_default',
        resolvedAuthorityReceiptId: 'receipt_brief', resolvedRunsAsMembershipId: 'membership_member',
        model: 'openai/test', traceId: runId,
      });
      return (await store.getRun(runId))!;
    },
    async deliver(run: RoutineRun, message: string, changeKey: string, extra: Partial<Parameters<typeof deliverRoutineResult>[0]> = {}) {
      await complete(run, extra.moreMessages);
      return deliverRoutineResult({
        store, run: (await store.getRun(run.id))!, routine, access: ACCESS, message, changeKeyHash: hashRoutineValue(changeKey),
        now: () => clock, sleep: async () => {}, threadRecord: THREAD_RECORD, ...extra,
      }, slack.client);
    },
    async notice(run: RoutineRun, at: RoutineDefinition = routine) {
      return deliverRoutineFailureNotice({
        store, run: (await store.getRun(run.id))!, routine: at, access: ACCESS, publicError: 'A tool failed.',
        threadRecord: THREAD_RECORD, now: () => clock,
      }, slack.client);
    },
    prepare(run: RoutineRun, dispatchedPrompt?: string, client: WebClient = slack.client) {
      return prepareRoutineDayPost({
        env: {}, store, run, routine, access: { ...ACCESS, client }, now: () => clock,
        ...(dispatchedPrompt === undefined ? {} : { dispatchedPrompt }),
      });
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
  text: string;
  user?: string;
  subtype?: string;
  bot_id?: string;
  app_id?: string;
  bot_profile?: { app_id: string };
  username?: string;
  thread_ts?: string;
  metadata?: unknown;
}

/**
 * Slack as a scheduled post meets it: a post under an Agent's name comes
 * back as a `bot_message` with no user, a reply needs a top-level message
 * that still exists, and history returns message metadata only when asked.
 */
function fakeSlack(clock: () => number) {
  let messages: FakeMessage[] = [];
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
          channel: args.channel!, ts: nextTs(), text: args.text ?? '',
          ...(args.username
            ? { subtype: 'bot_message', bot_id: 'B_CHICKPEA', app_id: APP, username: args.username }
            : { user: BOT, bot_id: 'B_CHICKPEA', app_id: APP }),
          ...(args.thread_ts ? { thread_ts: args.thread_ts } : {}),
          ...(args.metadata ? { metadata: JSON.parse(args.metadata) } : {}),
        };
        messages.push(message);
        posts.push(args);
        if (outcome === 'landed') throw new Error('socket closed after send');
        return json({ ok: true, channel: message.channel, ts: message.ts });
      }
      if (method === 'conversations.history') {
        if (readsFail) return json({ ok: false, error: 'internal_error' });
        const oldest = Number(args.oldest ?? 0);
        const latest = Number(args.latest ?? Number.POSITIVE_INFINITY);
        const rows = messages.filter((message) => message.channel === args.channel && !message.thread_ts &&
          Number(message.ts) >= oldest && Number(message.ts) <= latest).reverse();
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
    /** Every post the routine attempted, in order. */
    attempts: () => calls.filter((call) => call.method === 'chat.postMessage').map((call) => call.args),
    reads: () => calls.filter((call) => call.method.startsWith('conversations.')),
    failNextPost(outcome: 'landed' | 'lost') { nextPost = outcome; },
    failReads() { readsFail = true; },
    /** Someone deleted the message: a reply to it is refused. */
    remove(ts: string) { messages = messages.filter((message) => message.ts !== ts); },
    seed(message: Omit<FakeMessage, 'channel' | 'ts'> & { ts?: string }) {
      messages.push({ ...message, channel: CHANNEL, ts: message.ts ?? nextTs() });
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
