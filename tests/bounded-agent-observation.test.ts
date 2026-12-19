import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AgentInstanceNotFoundError, AgentRunError } from '@flue/runtime';

import {
  agentSubmissionSettledBounded,
  AgentObjectBindingUnavailableError,
  CHICKPEA_SLACK_AGENT_BINDING,
  createBoundedAgentReplyReader,
  createCloudflareBoundedAgentReplyReader,
  observeAgentSettlementBounded,
  type AgentUpdatesRoute,
} from '../src/slack/bounded-agent-observation.ts';
import { WORKSPACE_MILESTONE_DATA_NAME } from '../src/slack/coding-worker-run.ts';
import { createWorkspaceMilestoneRelay } from '../src/slack/workspace-milestone-relay.ts';
import { acrossStalledReads, cutAgentObject } from './helpers/cut-agent-object.ts';

/**
 * Pages use the real updates-view protocol: Flue prepends a
 * `stream-checkpoint` to every page, so an idle page is checkpoint-only with
 * an unchanged cursor, and a caught-up page carries `Stream-Up-To-Date`.
 */
const CHECKPOINT = { type: 'stream-checkpoint', incarnation: 1 };

interface Page {
  items?: unknown[];
  next?: string;
  upToDate?: boolean;
  status?: number;
  body?: unknown;
  snapshot?: unknown;
}

function fakeRoute(pages: Page[]) {
  const requests: URL[] = [];
  const route: AgentUpdatesRoute = async (request) => {
    requests.push(new URL(request.url));
    const page = pages.shift();
    if (!page) throw new Error('unexpected extra read');
    if (page.status && page.status !== 200) {
      return Response.json(page.body ?? {}, { status: page.status });
    }
    if (page.snapshot) return Response.json(page.snapshot);
    return Response.json([CHECKPOINT, ...(page.items ?? [])], {
      headers: {
        ...(page.next ? { 'Stream-Next-Offset': page.next } : {}),
        ...(page.upToDate ? { 'Stream-Up-To-Date': 'true' } : {}),
      },
    });
  };
  return { route, requests };
}

const TARGET = { agentName: 'chickpea-slack-v2', instanceId: 'agent_1', submissionId: 'sub_1' };

function settled(submissionId = 'sub_1', outcome = 'completed', error?: unknown) {
  return { type: 'submission-settled', submissionId, outcome, ...(error === undefined ? {} : { error }) };
}

function historyWithReply(submissionId: string, text: string) {
  return {
    v: 1,
    conversationId: 'conv_1',
    offset: '0_9',
    messages: [
      { id: 'm_user', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      { id: 'm_reply', role: 'assistant', submissionId, parts: [{ type: 'text', text }], metadata: { k: 'v' } },
    ],
    settlements: [{ submissionId, outcome: 'completed' }],
  };
}

const unusedHandle = {
  async read(): Promise<never> { throw new Error('Flue read() must not run after the observed settlement'); },
};

test('checkpoint-only idle pages with an unchanged cursor sleep between reads', async () => {
  // The reviewer's production-shape reproducer: two idle pages, then settlement.
  const { route, requests } = fakeRoute([
    { next: '0_7', upToDate: true },
    { next: '0_7', upToDate: true },
    { items: [settled()], next: '0_8' },
  ]);
  const sleeps: number[] = [];
  const settlement = await observeAgentSettlementBounded(route, TARGET, {
    pollIntervalMs: 250, sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.deepEqual(settlement, { outcome: 'completed' });
  assert.equal(requests.length, 3);
  assert.deepEqual(sleeps, [150, 150], 'every caught-up page without settlement waits');
  assert.deepEqual(requests.map((url) => url.searchParams.get('offset')), ['-1', '0_7', '0_7']);
});

test('idle pages sleep even when the route omits the up-to-date header', async () => {
  const { route } = fakeRoute([
    { next: '0_7' },
    { next: '0_7' },
    { items: [settled()], next: '0_8' },
  ]);
  const sleeps: number[] = [];
  await observeAgentSettlementBounded(route, TARGET, { sleep: async (ms) => { sleeps.push(ms); } });
  // The first read from -1 moves the cursor to the head; the second does not.
  assert.deepEqual(sleeps, [150]);
});

test('continuously arriving data never busy-loops and lagging pages drain at once', async () => {
  const delta = (text: string) => ({ type: 'message-delta', kind: 'text', delta: text });
  const { route, requests } = fakeRoute([
    { items: [delta('a')], next: '0_1', upToDate: true },
    { items: [delta('b')], next: '0_2', upToDate: true },
    { items: [delta('c')], next: '0_3' },
    { items: [delta('d')], next: '0_4' },
    { items: [delta('e'), settled()], next: '0_6', upToDate: true },
  ]);
  const sleeps: number[] = [];
  const events: string[] = [];
  await observeAgentSettlementBounded(route, {
    ...TARGET,
    onEvent: (chunk) => events.push((chunk as { type: string; delta?: string }).delta ?? chunk.type),
  }, { pollIntervalMs: 100, sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(requests.length, 5);
  for (const url of requests) {
    assert.equal(url.pathname, '/agents/chickpea-slack-v2/agent_1');
    assert.equal(url.searchParams.get('view'), 'updates');
    assert.equal(url.searchParams.has('live'), false, 'never a long-poll');
  }
  assert.deepEqual(sleeps, [100, 100], 'caught-up pages pace; lagging pages read again immediately');
  assert.deepEqual(events, ['a', 'b', 'c', 'd', 'e', 'submission-settled'], 'checkpoints are not events');
  assert.deepEqual(requests.map((url) => url.searchParams.get('offset')), ['-1', '0_1', '0_2', '0_3', '0_4']);
});

test('settlement is recognized only for the observed submission, in both projected forms', async () => {
  const other = await observeAgentSettlementBounded(fakeRoute([
    { items: [settled('sub_other')], next: '0_1', upToDate: true },
    { items: [settled('sub_1', 'failed')], next: '0_2' },
  ]).route, TARGET, { sleep: async () => {} });
  assert.deepEqual(other, { outcome: 'failed' });

  const failed = await observeAgentSettlementBounded(fakeRoute([
    { items: [{ ...settled('sub_1', 'failed'), error: { type: 'operation_failed' } }] },
  ]).route, TARGET, { sleep: async () => {} });
  assert.deepEqual(failed, { outcome: 'failed', error: { type: 'operation_failed' } });

  const reset = await observeAgentSettlementBounded(fakeRoute([
    { items: [{ type: 'conversation-reset', snapshot: { settlements: [{ submissionId: 'sub_1', outcome: 'aborted' }] } }] },
  ]).route, TARGET, { sleep: async () => {} });
  assert.deepEqual(reset, { outcome: 'aborted' });
});

test('a missing stream and an abort surface as errors without further reads', async () => {
  await assert.rejects(
    observeAgentSettlementBounded(fakeRoute([
      { status: 404, body: { error: { type: 'stream_not_found' } } },
    ]).route, TARGET, { sleep: async () => {} }),
    (error: unknown) => error instanceof AgentInstanceNotFoundError,
  );
  await assert.rejects(
    observeAgentSettlementBounded(fakeRoute([{ status: 503 }]).route, TARGET, { sleep: async () => {} }),
    { message: 'Bounded agent observation for "chickpea-slack-v2" failed with status 503.' },
  );

  const controller = new AbortController();
  const stop = new Error('stop');
  const { route, requests } = fakeRoute([{ next: '0_1', upToDate: true }, { next: '0_1', upToDate: true }]);
  await assert.rejects(
    observeAgentSettlementBounded(route, { ...TARGET, signal: controller.signal },
      { sleep: async () => { controller.abort(stop); } }),
    (error: unknown) => error === stop,
  );
  assert.equal(requests.length, 1);
});

test('the reply reader observes to settlement, then reads the history view once', async () => {
  const { route, requests } = fakeRoute([
    { next: '0_1', upToDate: true },
    { items: [{ type: 'message-delta', kind: 'text', delta: 'x' }, settled('sub_9')], next: '0_3' },
    { snapshot: historyWithReply('sub_9', 'final') },
  ]);
  const seen: string[] = [];
  const reader = createBoundedAgentReplyReader({
    agentName: 'chickpea-slack-v2',
    resolveRoute: (instanceId) => { assert.equal(instanceId, 'agent_9'); return route; },
    pollIntervalMs: 1,
    sleep: async () => {},
  });
  const reply = await reader({
    handle: unusedHandle, instanceId: 'agent_9',
    receipt: { submissionId: 'sub_9', acceptedAt: 'now', uid: 'uid' },
    onEvent: (chunk) => seen.push(chunk.type),
  });
  assert.deepEqual(reply, { text: 'final', data: {}, metadata: { k: 'v' }, uid: 'uid', submissionId: 'sub_9' },
    'the reply is Flue\'s shape: the snapshot\'s reply plus the receipt\'s uid and submission');
  assert.deepEqual(seen, ['message-delta', 'submission-settled']);
  assert.deepEqual(requests.map((url) => url.searchParams.get('view')), ['updates', 'updates', 'history'],
    'after the observed settlement only the history view is read, once, and nothing replays the updates');
  assert.equal(requests[2]?.searchParams.has('live'), false);
});

test('a settled failure is an AgentRunError with the settlement\'s cause, and reads no history', async () => {
  const { route, requests } = fakeRoute([
    { items: [settled('sub_f', 'failed', { message: 'provider refused' })], next: '0_2' },
  ]);
  const reader = createBoundedAgentReplyReader({ agentName: 'chickpea-slack-v2', resolveRoute: () => route });
  await assert.rejects(
    reader({
      handle: unusedHandle, instanceId: 'agent_f',
      receipt: { submissionId: 'sub_f', acceptedAt: 'now', uid: 'uid' },
      onEvent: () => {},
    }),
    (error: unknown) => error instanceof AgentRunError && error.outcome === 'failed' &&
      error.submissionId === 'sub_f' &&
      (error.cause as { message?: string } | undefined)?.message === 'provider refused',
  );
  assert.equal(requests.length, 1, 'a failed settlement needs no reply read');
});

test('the Cloudflare reader reaches the agent namespace binding and fails clearly without it', async () => {
  // Pinned to the binding Flue generates for the Slack agent (wrangler durable_objects).
  assert.equal(CHICKPEA_SLACK_AGENT_BINDING, 'FLUE_CHICKPEA_SLACK_V2_AGENT');
  assert.throws(() => createCloudflareBoundedAgentReplyReader({}), AgentObjectBindingUnavailableError);
  assert.throws(() => createCloudflareBoundedAgentReplyReader(undefined), AgentObjectBindingUnavailableError);
  assert.throws(
    () => createCloudflareBoundedAgentReplyReader({ FLUE_CHICKPEA_SLACK_V2_AGENT: { fetch() {} } }),
    AgentObjectBindingUnavailableError,
  );

  const { route, requests } = fakeRoute([
    { items: [settled('sub_c')], next: '0_1' },
    { snapshot: historyWithReply('sub_c', 'ok') },
  ]);
  const calls: string[] = [];
  const namespace = {
    idFromName: (name: string) => { calls.push(`idFromName:${name}`); return { name }; },
    get: (id: { name: string }) => { calls.push(`get:${id.name}`); return { fetch: route }; },
  };
  const reader = createCloudflareBoundedAgentReplyReader({ FLUE_CHICKPEA_SLACK_V2_AGENT: namespace });
  const reply = await reader({
    handle: unusedHandle,
    instanceId: 'agent_c',
    receipt: { submissionId: 'sub_c', acceptedAt: 'now', uid: 'uid' },
    onEvent: () => {},
  });
  assert.equal(reply.text, 'ok');
  assert.deepEqual(calls, ['idFromName:agent_c', 'get:agent_c'], 'one stub serves the observation and the reply read');
  assert.deepEqual(requests.map((url) => url.searchParams.has('live')), [false, false]);
});

/** A fake clock the fake sleep advances, so idle time is measured in sleeps. */
function fakeClock() {
  let time = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => time,
    sleep: async (ms: number) => { sleeps.push(ms); time += ms; },
  };
}

function idlePages(count: number, next = '0_2'): Page[] {
  return Array.from({ length: count }, () => ({ next, upToDate: true }));
}

function milestoneStart(messageId = 'msg_1') {
  return {
    type: 'data-part',
    messageId,
    name: WORKSPACE_MILESTONE_DATA_NAME,
    data: { schemaVersion: 1, toolCallId: 'call_1', milestone: 'changes', state: 'started' },
  };
}

test('adaptive polling backs off after 10 s of quiet following a milestone start, and caps', async () => {
  const relay = createWorkspaceMilestoneRelay('sub_1', async () => {});
  const { route, requests } = fakeRoute([
    { items: [{ type: 'message-started', submissionId: 'sub_1', messageId: 'msg_1' }, milestoneStart()], next: '0_2', upToDate: true },
    ...idlePages(33),
    { items: [settled()], next: '0_3' },
  ]);
  const clock = fakeClock();
  const settlement = await observeAgentSettlementBounded(route, {
    ...TARGET, onEvent: relay.onEvent, isIdleCandidate: relay.isIdleCandidate,
  }, { adaptive: {}, sleep: clock.sleep, now: clock.now });
  assert.deepEqual(settlement, { outcome: 'completed' });
  assert.equal(requests.length, 35);
  assert.deepEqual(clock.sleeps, [...Array(20).fill(150), ...Array(10).fill(750), 1500, 3000, 5000, 5000]);
  await relay.drain();
});

test('a delivered chunk ends the adaptive backoff and polls hot again', async () => {
  let hint = true;
  const delta = { type: 'message-delta', kind: 'text', delta: 'x' };
  const { route } = fakeRoute([
    { next: '0_1', upToDate: true },
    ...idlePages(31, '0_1'),
    { items: [delta], next: '0_2', upToDate: true },
    ...idlePages(2),
    { items: [settled()], next: '0_3' },
  ]);
  const clock = fakeClock();
  await observeAgentSettlementBounded(route, {
    ...TARGET,
    // The hint stays true across the chunk: the reset comes from the arrival itself.
    onEvent: () => { hint = true; },
    isIdleCandidate: () => hint,
  }, { adaptive: {}, sleep: clock.sleep, now: clock.now });
  assert.deepEqual(clock.sleeps, [...Array(20).fill(150), ...Array(10).fill(750), 1500, 3000, 150, 150, 150]);
});

test('without an idle hint, or with adaptive off, a quiet stream stays at the base interval', async () => {
  for (const variant of [
    { hint: undefined, adaptive: {} },
    { hint: () => false, adaptive: {} },
    { hint: () => true, adaptive: undefined },
  ]) {
    const { route } = fakeRoute([...idlePages(36), { items: [settled()], next: '0_3' }]);
    const clock = fakeClock();
    await observeAgentSettlementBounded(route, {
      ...TARGET, ...(variant.hint ? { isIdleCandidate: variant.hint } : {}),
    }, { ...(variant.adaptive ? { adaptive: variant.adaptive } : {}), sleep: clock.sleep, now: clock.now });
    assert.deepEqual(clock.sleeps, [...Array(20).fill(150), ...Array(16).fill(750)]);
  }
});

test('a delivered chunk polls at 150 ms until the stream has been quiet for 3 s, then at 750 ms', async () => {
  const delta = (text: string) => ({ type: 'message-delta', kind: 'text', delta: text });
  const { route } = fakeRoute([
    { items: [delta('a')], next: '0_1', upToDate: true },
    { next: '0_1', upToDate: true },
    { next: '0_1', upToDate: true },
    { items: [delta('b')], next: '0_2', upToDate: true },
    { items: [settled()], next: '0_3' },
  ]);
  const advances = [2_999, 1, 60_000];
  let time = 0;
  const sleeps: number[] = [];
  await observeAgentSettlementBounded(route, TARGET, {
    adaptive: {},
    now: () => time,
    sleep: async (ms) => { sleeps.push(ms); time += advances.shift() ?? 0; },
  });
  assert.deepEqual(sleeps, [150, 150, 750, 150]);
});

test('the milestone relay marks only a milestone start as the last chunk as an idle candidate', () => {
  const relay = createWorkspaceMilestoneRelay('sub_1', async () => {});
  assert.equal(relay.isIdleCandidate(), false);
  relay.onEvent({ type: 'message-started', submissionId: 'sub_1', messageId: 'msg_1' } as never);
  relay.onEvent(milestoneStart('msg_other') as never);
  assert.equal(relay.isIdleCandidate(), false, 'another submission\'s milestone is not ours');
  relay.onEvent(milestoneStart() as never);
  assert.equal(relay.isIdleCandidate(), true);
  relay.onEvent({ type: 'message-delta', kind: 'text', delta: 'x' } as never);
  assert.equal(relay.isIdleCandidate(), false);
  relay.onEvent({ ...milestoneStart(), data: { ...milestoneStart().data, state: 'completed' } } as never);
  assert.equal(relay.isIdleCandidate(), false);
});

test('an abort during a backed-off 5 s sleep throws its reason promptly', async () => {
  const controller = new AbortController();
  const yieldReason = new Error('yield');
  const { route, requests } = fakeRoute([{ next: '0_1', upToDate: true }]);
  let time = 0;
  const started = Date.now();
  setTimeout(() => controller.abort(yieldReason), 20);
  await assert.rejects(
    observeAgentSettlementBounded(route, { ...TARGET, signal: controller.signal, isIdleCandidate: () => true }, {
      // Quiet for long already and a steep factor: the first sleep is the 5 s ceiling, on a real timer.
      adaptive: { factor: 100 },
      now: () => (time += 60_000),
    }),
    (error: unknown) => error === yieldReason,
  );
  assert.ok(Date.now() - started < 1_000, 'the long sleep is abortable');
  assert.equal(requests.length, 1);
});

test('a reattached observation seeded as coding backs off after 10 s idle, then drops the seed on live output', async () => {
  const delta = (text: string) => ({ type: 'message-delta', kind: 'text', delta: text });
  const { route } = fakeRoute([
    // The replay catches up and ends on something other than the milestone start.
    { items: [delta('replayed')], next: '0_5' },
    { items: [delta('tail')], next: '0_6', upToDate: true },
    ...idlePages(32, '0_6'),
    // Live output after catching up: the cadence resets and the seed ends.
    { items: [delta('live')], next: '0_7', upToDate: true },
    ...idlePages(31, '0_7'),
    { items: [settled()], next: '0_8' },
  ]);
  const clock = fakeClock();
  await observeAgentSettlementBounded(route, {
    ...TARGET, isIdleCandidate: () => false, initialIdleCandidate: true,
  }, { adaptive: {}, sleep: clock.sleep, now: clock.now });
  assert.deepEqual(clock.sleeps, [
    ...Array(20).fill(150), ...Array(10).fill(750), 1500, 3000, 5000,
    ...Array(20).fill(150), ...Array(12).fill(750),
  ]);
});

/**
 * A route whose reads answer only when the test answers them. Like `fetch`, a
 * read rejects once its request is cancelled.
 */
function heldRoute() {
  const requests: Request[] = [];
  const answers: Array<(response: Response) => void> = [];
  const route: AgentUpdatesRoute = (request) => {
    requests.push(request);
    return new Promise((resolve, reject) => {
      answers.push(resolve);
      request.signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true });
    });
  };
  return { route, requests, answer: (index: number, response: Response) => answers[index]!(response) };
}

const settledPage = () => Response.json([CHECKPOINT, settled()], { headers: { 'Stream-Next-Offset': '0_2' } });

test('a read that does not answer is joined by one through a fresh route, and the first answer wins', async () => {
  const stuck = heldRoute();
  const { route: fresh, requests } = fakeRoute([{ items: [settled()], next: '0_2' }]);
  let stalls = 0;
  let reconnects = 0;
  const settlement = await observeAgentSettlementBounded(stuck.route, {
    ...TARGET, onStalledRead: () => { stalls += 1; },
  }, { stalledReadMs: 20, sleep: async () => {}, reconnect: () => { reconnects += 1; return fresh; } });
  assert.equal(settlement.outcome, 'completed');
  assert.deepEqual([stalls, reconnects], [1, 1]);
  assert.equal(requests[0]?.searchParams.get('offset'), '-1', 'the fresh read starts from the same offset');
  assert.equal(stuck.requests[0]?.signal.aborted, true, 'the stuck read is cancelled once another answers');
});

test('a slow read still wins after fresh reads joined it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = heldRoute();
  const stuck = heldRoute();
  let stalls = 0;
  const pending = observeAgentSettlementBounded(slow.route, {
    ...TARGET, onStalledRead: () => { stalls += 1; },
  }, { stalledReadMs: 40, sleep: async () => {}, reconnect: () => stuck.route });
  for (let joined = 1; joined <= 2; joined++) {
    t.mock.timers.tick(40);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stuck.requests.length, joined);
  }
  slow.answer(0, settledPage());
  const settlement = await pending;
  assert.equal(settlement.outcome, 'completed');
  assert.equal(stalls, 2);
  assert.deepEqual(stuck.requests.map((request) => request.signal.aborted), [true, true]);
});

test('at most three reads stay in flight, and the observation\'s abort ends them', async () => {
  const stuck = heldRoute();
  const controller = new AbortController();
  const yieldReason = new Error('yield');
  const observed = observeAgentSettlementBounded(stuck.route, { ...TARGET, signal: controller.signal },
    { stalledReadMs: 10 });
  while (stuck.requests.length < 4) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(stuck.requests.map((request) => request.signal.aborted), [true, false, false, false],
    'the fourth read cancels the oldest; without a reconnect each goes through the same route');
  controller.abort(yieldReason);
  await assert.rejects(observed, (error: unknown) => error === yieldReason);
  assert.ok(stuck.requests.every((request) => request.signal.aborted));
});

test('once a fresh route answers, later reads go through it', async () => {
  const stuck = heldRoute();
  const { route: fresh, requests } = fakeRoute([
    { next: '0_1', upToDate: true },
    { items: [settled()], next: '0_2' },
  ]);
  const settlement = await observeAgentSettlementBounded(stuck.route, TARGET,
    { stalledReadMs: 20, sleep: async () => {}, reconnect: () => fresh });
  assert.equal(settlement.outcome, 'completed');
  assert.deepEqual(requests.map((url) => url.searchParams.get('offset')), ['-1', '0_1']);
  assert.equal(stuck.requests.length, 1, 'the route that stalled is not read again');
});

// Defect caught: a fresh read that fails (the object is still being replaced)
// ending a read that would have answered, which spends an attempt of the turn.
test('a fresh read that fails leaves the slow read to answer', async () => {
  const slow = heldRoute();
  setTimeout(() => slow.answer(0, settledPage()), 100);
  let reconnects = 0;
  const settlement = await observeAgentSettlementBounded(slow.route, TARGET, {
    stalledReadMs: 30,
    sleep: async () => {},
    reconnect: () => {
      reconnects += 1;
      return async () => { throw new TypeError('Network connection lost'); };
    },
  });
  assert.equal(settlement.outcome, 'completed');
  assert.ok(reconnects >= 2, 'each stall still sends a fresh read');
});

test('a read fails once no read is left in flight, with the last failure', async () => {
  const lost = new TypeError('Network connection lost');
  const failing: AgentUpdatesRoute = () => new Promise((_, reject) => setTimeout(reject, 60, lost));
  await assert.rejects(observeAgentSettlementBounded(failing, TARGET, {
    stalledReadMs: 20,
    sleep: async () => {},
    reconnect: () => async () => { throw new Error('still being replaced'); },
  }), (error: unknown) => error === lost);
});

// Defect caught: the one-pass settlement read joining a stalled read through
// the stub that stalled, which a cut instance holds until the platform fails
// it minutes later.
test('the one-pass settlement read joins a stalled read through a new stub', async (t) => {
  const agentObject = cutAgentObject(() => settledPage());
  const settledNow = await acrossStalledReads(t, () => agentSubmissionSettledBounded(
    { [CHICKPEA_SLACK_AGENT_BINDING]: agentObject.namespace }, TARGET,
  ));
  assert.equal(settledNow, true);
  assert.equal(agentObject.stubs(), 2);
});

for (const kind of ['count', 'time', 'eligible text', 'denial', 'abort'] as const) {
  test('one ordered burst ends on ' + kind, async () => {
    let now = 0;
    let reads = 0;
    let active = false;
    const abort = new AbortController();
    const waits: number[] = [];
    const { route } = fakeRoute([...Array.from({ length: 78 }, () => ({ upToDate: true })), { items: [settled()] }]);
    const run = observeAgentSettlementBounded(async request => {
      assert.equal(active, false);
      active = true;
      reads++;
      await new Promise<void>(resolve => setImmediate(resolve));
      if (kind === 'time' && reads === 3) now += 3000;
      active = false;
      return route(request);
    }, {
      ...TARGET, signal: abort.signal,
      awaitingAnswer: () => reads > 1 && (!(kind === 'eligible text' || kind === 'denial') || reads < 4),
    }, {
      now: () => now,
      sleep: async ms => {
        waits.push(ms);
        if (kind !== 'count') now += ms;
        if (kind === 'abort' && ms === 40) abort.abort();
      },
    });
    if (kind === 'abort') {
      await assert.rejects(run, { name: 'AbortError' });
      assert.equal(reads, 2);
      return;
    }
    await run;
    assert.equal(waits[0], 150);
    assert.equal(waits.filter(ms => ms === 40).length, kind === 'count' ? 75 : kind === 'time' ? 1 : 2);
    assert.ok(waits.at(-1)! >= 150);
    assert.equal(reads, 79);
  });
}

test('a cold host step spends no burst reads before text and a new step gets its own bounded window', async () => {
  let now = 0;
  let reads = 0;
  const waits: number[] = [];
  const { route } = fakeRoute([...Array.from({ length: 156 }, () => ({ upToDate: true })), { items: [settled()] }]);
  await observeAgentSettlementBounded(async request => {
    if (++reads === 2) now += 7000;
    return route(request);
  }, {
    ...TARGET, awaitingAnswer: () => reads <= 2 ? false : reads <= 79 ? 1 : 2,
  }, {
    now: () => now,
    sleep: async ms => { waits.push(ms); now += ms; },
  });
  assert.deepEqual(waits.slice(0, 2), [150, 750]);
  for (const start of [2, 79]) {
    assert.deepEqual(waits.slice(start, start + 75), Array(75).fill(40));
    assert.deepEqual(waits.slice(start + 75, start + 77), [750, 750]);
  }
});
