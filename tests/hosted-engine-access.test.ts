import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { confirmClaudeEnrollment, configureWorkspaceSubscriptionEnrollment, resetInstallationAdmissionForTests,
  workspaceSubscriptionEnabled, engineEnrolled } from '../src/config/installation-admission.ts';
import { configurePlatformFunding, resetPlatformFundingForTests, type PlatformFundingPort } from '../src/config/platform-funding.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';

const scoped = (installationId: string) => scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId });
const a = scoped('fixture_a');
function clock(t: TestContext) {
  const time = { now: 0 };
  const options = { now: () => time.now };
  resetInstallationAdmissionForTests(options);
  resetPlatformFundingForTests(options);
  t.after(() => { resetInstallationAdmissionForTests(); resetPlatformFundingForTests(); });
  return time;
}

test('enrollment ages a positive answer from read start and rejects late success even before the timer fires', async t => {
  const time = clock(t);
  for (const elapsed of [2999, 3000]) {
    time.now = 0;
    configureWorkspaceSubscriptionEnrollment(async () => { time.now = elapsed; return true; });
    assert.equal(await workspaceSubscriptionEnabled(a, 'anthropic'), elapsed < 3000);
    time.now = 30_000;
    assert.equal(engineEnrolled(a, { engine: 'claude-code' }), false);
  }
});

test('retirement reads are isolated by installation and cannot authorize later retirements or turns', async t => {
  clock(t);
  const b = scoped('fixture_b');
  let enrolled = true;
  const read = t.mock.fn(async (id: string) => enrolled && id === 'fixture_a');
  configureWorkspaceSubscriptionEnrollment(read);
  assert.deepEqual(await Promise.all([confirmClaudeEnrollment(a), confirmClaudeEnrollment(b)]), [true, false]);
  assert.equal(engineEnrolled(a, { engine: 'claude-code' }), false);
  enrolled = false;
  assert.equal(await confirmClaudeEnrollment(a), false);
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), ['fixture_a', 'fixture_b', 'fixture_a']);
});

test('a clock correction during a late retirement read cannot hide the elapsed deadline', async t => {
  const time = clock(t);
  configureWorkspaceSubscriptionEnrollment(async () => { time.now = 3000; return true; });
  time.now = 3000;
  assert.ok(await workspaceSubscriptionEnabled(a, 'anthropic'));
  time.now = 0;
  assert.equal(await confirmClaudeEnrollment(a), false);
});

test('a clock before the read start makes both positive answers unusable', async t => {
  const time = clock(t);
  const { subscriptionRunFunded: funded, subscriptionFundingCurrent: current } = await import('../src/config/platform-funding.ts');
  configureWorkspaceSubscriptionEnrollment(async () => true);
  configurePlatformFunding({ funding: async () => 'customer' } as unknown as PlatformFundingPort);
  time.now = 100;
  assert.ok(await workspaceSubscriptionEnabled(a, 'anthropic'));
  assert.ok(await funded(a));
  time.now--;
  assert.equal(engineEnrolled(a, { engine: 'claude-code' }), false);
  assert.equal(current(a), false);
});

test('expired enrollment and funding cannot reappear when the clock steps back', async t => {
  const time = clock(t);
  const { subscriptionRunFunded: funded, subscriptionFundingCurrent: current } = await import('../src/config/platform-funding.ts');
  let enrollment = 0, funding = 0;
  configureWorkspaceSubscriptionEnrollment(async () => ++enrollment === 1);
  configurePlatformFunding({ funding: async () => ++funding === 1 ? 'customer' : 'platform' } as unknown as PlatformFundingPort);
  const read = () => Promise.all([workspaceSubscriptionEnabled(a, 'anthropic'), funded(a)]);
  const cached = () => [engineEnrolled(a, { engine: 'claude-code' }), current(a)];
  assert.deepEqual(await read(), [true, true]);
  time.now = 30_000;
  assert.deepEqual(cached(), [false, false]);
  time.now = 10_000;
  assert.deepEqual(cached(), [false, false]);
  assert.deepEqual([enrollment, funding], [1, 1]);
  assert.deepEqual(await read(), [false, false]);
  assert.deepEqual([enrollment, funding], [2, 2]);
});

test('strict run funding coalesces by installation, expires from read start and never reuses a replaced port', async t => {
  const time = clock(t);
  const { subscriptionRunFunded: funded, subscriptionFundingCurrent: current } = await import('../src/config/platform-funding.ts');
  const b = scoped('fixture_b');
  const calls: string[] = [];
  const gate = Promise.withResolvers<'customer'>();
  configurePlatformFunding({ funding: async (id: string) => {
    calls.push(id);
    return id === 'fixture_a' ? gate.promise : 'platform';
  } } as unknown as PlatformFundingPort);
  const pending = Promise.all([funded(a), funded(scoped('fixture_a')), funded(b)]);
  time.now = 1999;
  gate.resolve('customer');
  assert.deepEqual(await pending, [true, true, false]);
  time.now = 29_999;
  assert.equal(await funded(a), true);
  assert.equal(current(a), true);
  assert.equal(await funded(b), false);
  assert.deepEqual(calls, ['fixture_a', 'fixture_b']);
  time.now++;
  assert.equal(current(a), false);
  const stale = funded(a);
  configurePlatformFunding({ funding: async () => 'platform' } as unknown as PlatformFundingPort);
  assert.equal(await stale, false);
  assert.equal(await funded(a), false);
});

for (const kind of ['definite', 'malformed', 'rejected', 'timeout', 'late success'] as const) {
  test('both host decisions coalesce and retry after the right interval for ' + kind, async t => {
    const time = clock(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { subscriptionRunFunded } = await import('../src/config/platform-funding.ts');
    for (const setting of ['enrollment', 'funding']) {
      const enrollment = setting === 'enrollment';
      const budget = enrollment ? 3000 : 2000;
      const block = Promise.withResolvers<boolean>();
      let calls = 0;
      const host = async () => {
        if (++calls > 1) return true;
        if (kind === 'rejected') throw new Error('unavailable');
        if (kind === 'timeout') return block.promise;
        if (kind === 'malformed') return 'invalid';
        if (kind === 'late success') { time.now += budget; return true; }
        return false;
      };
      configureWorkspaceSubscriptionEnrollment(host as () => Promise<boolean>);
      configurePlatformFunding({ funding: async () => {
        const answer = await host();
        return answer === true ? 'customer' : answer === false ? 'platform' : answer;
      } } as unknown as PlatformFundingPort);
      const read = () => enrollment ? workspaceSubscriptionEnabled(a, 'anthropic') : subscriptionRunFunded(a);
      const pair = () => Promise.all([read(), read()]);
      const first = pair();
      if (kind === 'timeout') {
        await Promise.resolve();
        time.now += budget;
        t.mock.timers.tick(budget);
      }
      assert.deepEqual(await first, [false, false], setting);
      block.resolve(true);
      time.now += kind === 'definite' ? 29_999 : 4_999;
      assert.deepEqual(await pair(), [false, false], setting);
      assert.equal(calls, 1);
      time.now++;
      assert.deepEqual(await pair(), [true, true], setting);
      assert.equal(calls, 2);
    }
  });
}

test('missing, failed, late, malformed and platform funding never default to customer', async t => {
  const time = clock(t);
  const { subscriptionRunFunded: funded, subscriptionFundingCurrent: current } = await import('../src/config/platform-funding.ts');
  assert.equal(await funded(a), false);
  for (const funding of [async () => undefined, async () => true, async () => 'platform', async () => { throw Error(); },
    async () => { time.now += 2000; return 'customer'; }]) {
    configurePlatformFunding({ funding } as unknown as PlatformFundingPort);
    assert.equal(await funded(a), false);
    assert.equal(current(a), false);
  }
});
