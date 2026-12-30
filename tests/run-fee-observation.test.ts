import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import {
  configurePlatformFunding, dailyLimitOf, outOfUsageOf, resetPlatformFundingForTests,
  type FeeOutcome, type PlatformFundingPort, type TaskAdmission,
} from '../src/config/platform-funding.ts';
import { createRunFees } from '../src/config/run-fee-state.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';

const reply = {
  installationId: 'inst_1', runKind: 'interactive', purpose: 'reply', runId: 'run_1', agentId: 'agent_1',
} as const;
type Fees = NonNullable<ReturnType<typeof createRunFees>>;
const exhausted = { kind: 'credits_exhausted' } as const;
const limit = { kind: 'daily_limit', scope: 'workspace', resumesAt: 1_800_000_000_000 } as const;

function funding(
  t: TestContext, overrides: Partial<Pick<PlatformFundingPort, 'admitTask' | 'postFee'>>,
  clock?: Parameters<typeof resetPlatformFundingForTests>[0],
) {
  resetPlatformFundingForTests(clock);
  const unexpected = t.mock.fn(async (): Promise<never> => assert.fail('unexpected funding call'));
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES,
    funding: unexpected, admit: unexpected, charge: unexpected, creditBack: unexpected, ...overrides,
  });
  t.after(() => {
    resetPlatformFundingForTests();
    assert.equal(unexpected.mock.callCount(), 0);
  });
  const events: unknown[][] = [];
  const observe = Object.freeze((...event: unknown[]) => { events.push(event); });
  return { events, observe, fees: createRunFees({ ...reply, observe })! };
}

function permission(fees: Fees) {
  return fees.requireTaskAdmitted().then(() => 'allowed', error => outOfUsageOf(error) ?? dailyLimitOf(error) ?? error);
}

test('chat keeps its own result and shared or cached task calls report each real ask once', async t => {
  const calls: string[] = [];
  const { fees, events, observe } = funding(t, {
    async admitTask() { calls.push('admission'); return 'admitted'; },
    async postFee({ tier }) { calls.push(tier); return { kind: 'posted' }; },
  });
  await fees.beforeRequest();
  fees.postChatFee();
  fees.postChatFee();
  assert.deepEqual(await fees.chatFee, { kind: 'posted' });
  assert.deepEqual(events, []);
  await Promise.all([fees.requireTaskAdmitted(), fees.requireTaskAdmitted()]);
  await fees.requireTaskAdmitted();
  await Promise.all([fees.postTaskFee(), fees.postTaskFee()]);
  await fees.postTaskFee();
  assert.deepEqual(calls, ['chat', 'admission', 'task']);
  assert.deepEqual(events, [['admission', 'admitted'], ['task', 'posted']]);

  assert.equal(createRunFees({ ...reply, purpose: 'intent', observe }), undefined);
  const scheduled = createRunFees({ ...reply, runKind: 'scheduled', observe })!;
  await scheduled.beforeRequest();
  await scheduled.postTaskFee();
  assert.deepEqual(calls.slice(3), ['admission', 'task']);
  assert.equal(events.length, 2);
});

test('the admission observer reports the host decision before fallback and preserves ordinary refusals', async t => {
  t.mock.method(console, 'warn', () => undefined);
  let answer: unknown;
  const { observe, events } = funding(t, {
    async admitTask() {
      if (answer instanceof Error) throw answer;
      return answer as TaskAdmission;
    },
  });
  for (const [raw, event, result] of [
    ['admitted', 'admitted', 'allowed'], ['refused', 'refused', exhausted], [limit, 'daily_limit', limit],
    [{ ...exhausted, cause: { kind: 'unknown' } }, 'credits_exhausted', exhausted],
    [{ ...limit, scope: 'unknown' }, 'malformed', 'allowed'],
    [{ ...limit, resumesAt: 0 }, 'malformed', 'allowed'],
    ['credits_exhausted', 'malformed', 'allowed'], [{ kind: 'refused' }, 'malformed', 'allowed'],
    [new Error('unavailable'), 'unanswered', 'allowed'],
  ] as const) {
    answer = raw;
    const control = createRunFees(reply)!;
    const fees = createRunFees({ ...reply, observe })!;
    assert.deepEqual(await permission(control), result);
    assert.deepEqual(await permission(fees), result);
    assert.deepEqual(await permission(fees), result);
    assert.deepEqual(events.splice(0), [['admission', event]]);
  }
});

test('pending, unanswered and final decisions are observed in order before each next poll', async t => {
  t.mock.method(console, 'warn', () => undefined);
  let now = 0;
  let asks = 0;
  const beforePoll: unknown[] = [];
  const { fees, events } = funding(t, {
    async admitTask() {
      if (++asks === 1) return 'pending';
      if (asks === 2) throw new Error('unavailable');
      return 'admitted';
    },
  }, { now: () => now, sleep: async ms => { beforePoll.push(events.at(-1)); now += ms; } });
  await Promise.all([fees.requireTaskAdmitted(), fees.requireTaskAdmitted()]);
  assert.equal(now, 2_000);
  assert.equal(asks, 3);
  assert.deepEqual(beforePoll, [['admission', 'pending'], ['admission', 'unanswered']]);
  assert.deepEqual(events, [...beforePoll, ['admission', 'admitted']]);
});

test('an expired pending admission still refuses without inventing a final host decision', async t => {
  let now = 0;
  const { fees, events } = funding(t, { admitTask: async () => 'pending' },
    { now: () => now, sleep: async ms => { now += ms; } });
  assert.deepEqual(await permission(fees), exhausted);
  assert.equal(now, 10_000);
  assert.deepEqual(events, Array(11).fill(['admission', 'pending']));
});

for (const kind of ['not_applicable', 'unknown']) {
  test('the port can return ' + kind + ' before the delayed budget timer fires', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let now = 0;
    const { fees, events } = funding(t, {
      async admitTask() { now += 2_001; return 'admitted'; },
      async postFee() { now += 2_001; return { kind } as FeeOutcome; },
    }, { now: () => now });
    // No timer callback ran while the port completed its work.
    for (const run of [createRunFees(reply)!, fees]) {
      await run.requireTaskAdmitted();
      await run.postTaskFee();
      await run.postTaskFee();
      await run.beforeRequest();
    }
    assert.equal(now, 8_004);
    assert.deepEqual(events, [['admission', 'admitted'], ['task', kind === 'unknown' ? 'malformed' : kind]]);
  });
}

test('timeouts admit the first task and leave a new post for later work, with no late observations', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'info', () => undefined);
  const admission = Promise.withResolvers<TaskAdmission>();
  const first = Promise.withResolvers<FeeOutcome>();
  let posts = 0;
  const { fees, events } = funding(t, {
    admitTask: () => admission.promise,
    postFee: () => ++posts === 1 ? first.promise : Promise.resolve<FeeOutcome>({ kind: 'duplicate' }),
  });
  const admitted = fees.requireTaskAdmitted();
  t.mock.timers.tick(2_000);
  await admitted;
  const shared = Promise.all([fees.postTaskFee(), fees.postTaskFee()]);
  t.mock.timers.tick(2_000);
  await shared;
  assert.equal(posts, 1);
  assert.deepEqual(events, [['admission', 'unanswered'], ['task', 'unanswered']]);
  await fees.requireTaskAdmitted();
  await fees.postTaskFee();
  admission.resolve('refused');
  first.resolve({ kind: 'posted' });
  await new Promise<void>(resolve => setImmediate(resolve));
  await fees.beforeRequest();
  await fees.postTaskFee();
  assert.equal(posts, 2);
  assert.deepEqual(events, [['admission', 'unanswered'], ['task', 'unanswered'], ['task', 'duplicate']]);
});

for (const failure of ['throws', 'rejects']) {
  test('a recorder that ' + failure + ' cannot undo an already recorded refusal', async t => {
    const cause = { kind: 'plan_used' } as const;
    let posts = 0;
    const { events } = funding(t, {
      async postFee() { posts++; return { kind: 'refused', cause }; },
    });
    let atDecision: unknown;
    const fees: Fees = createRunFees({ ...reply, observe(...event: unknown[]) {
      events.push(event);
      if (event[0] === 'task') {
        try { fees.throwIfRefused(); } catch (error) { atDecision = outOfUsageOf(error); }
      }
      if (failure === 'throws') throw new Error('recorder unavailable');
      return Promise.reject(new Error('recorder unavailable'));
    } })!;
    await fees.requireTaskAdmitted();
    await fees.postTaskFee();
    assert.deepEqual(atDecision, { ...exhausted, cause });
    await assert.rejects(fees.beforeRequest(), (error: unknown) => !!outOfUsageOf(error));
    await fees.postTaskFee();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(posts, 1);
    assert.deepEqual(events, [['admission', 'admitted'], ['task', 'refused']]);
  });
}
