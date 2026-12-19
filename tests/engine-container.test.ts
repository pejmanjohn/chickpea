import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { setup, jobFor, turn, startCommand, type Job } from './fixtures/engine-container.ts';

const start = (job = jobFor()) => ({ op: 'start' as const, turn, request: { job, command: startCommand } });
const release = (first: Job) => ({ op: 'release' as const, first, turn, opened: [first.submissionId] });

test('a racing turn cannot enter during boot, and a completed release never reuses the container or key', async t => {
  const { link, container } = setup(t);
  const { calls, state } = container;
  const gate = Promise.withResolvers<void>();
  const probing = Promise.withResolvers<void>();
  state.beforeFetch = async () => { probing.resolve(); await gate.promise; };
  const first = start();
  const opening = link(first);
  await probing.promise;
  assert.deepEqual(await link(start()), { ok: false, reason: 'busy' });
  gate.resolve();
  assert.ok((await opening).ok);
  assert.equal(calls.started.length, 1);
  const options = calls.started[0]!;
  assert.equal(options.enableInternet, false);
  assert.equal(options.instance, 'standard-1');
  assert.deepEqual(Object.keys(options.env), ['CHICKPEA_ENGINE_KEY']);
  assert.equal(calls.timeout, 300_000);
  assert.equal(calls.http.length, 1);
  assert.equal(calls.https[0], calls.http[0]);
  assert.equal((await link(release(jobFor()))).ok, false);
  assert.equal(calls.killed, 0);
  assert.ok((await link(release(first.request.job))).ok);
  await setImmediate(); // Let the fixture's background destroy finish before replay.
  assert.equal(calls.killed, 1);
  assert.deepEqual(await link(start()), { ok: false, reason: 'no_grant' });
  assert.equal(calls.started.length, 1);
  await link(release(first.request.job));
  assert.equal(calls.killed, 1);
});

test('restart authenticates the surviving boot again and loses a dead or replaced daemon without another launch', async t => {
  for (const loss of ['death', 'changed boot']) {
    const { started, restart, container, link, progress } = setup(t);
    const { job } = await started();
    restart();
    await progress(job, { kind: 'attach' });
    assert.equal(container.calls.https.length, 2);
    if (loss === 'death') container.state.running = false;
    else container.rebootWithSameKey();
    restart();
    assert.deepEqual(await link({ op: 'exchange', request: { job, command: { kind: 'attach' } } }), { ok: false, reason: 'lost' });
    assert.equal(container.calls.started.length, 1);
    assert.equal((await link(start(job))).ok, false);
  }
});

test('a release before its still-valid start prevents an orphan container', async t => {
  const { link, clock, container } = setup(t);
  const delayed = start(jobFor(clock.now + 60_000));
  assert.deepEqual(await link(release(delayed.request.job)), { ok: true });
  assert.deepEqual(await link(delayed), { ok: false, reason: 'no_grant' });
  assert.equal(container.calls.started.length, 0);
});

test('an older or unrouted idle release cannot displace a newer cancellation', async t => {
  const { link, clock, container, deps } = setup(t);
  const cancelled = jobFor(clock.now + 60_000);
  assert.ok((await link(start(cancelled))).ok);
  assert.ok((await link(release(cancelled))).ok);
  await link(release(jobFor(clock.now + 30_000)));
  deps.allowed = () => false;
  assert.deepEqual(await link(release(jobFor(clock.now + 90_000))), { ok: false, reason: 'no_grant' });
  deps.allowed = () => true;
  assert.deepEqual(await link(start(cancelled)), { ok: false, reason: 'no_grant' });
  assert.equal(container.calls.started.length, 1);
  const later = jobFor(clock.now + 120_000);
  assert.equal((await link(release(later))).ok, false);
  assert.deepEqual(await link(start(later)), { ok: false, reason: 'no_grant' });
});

test('oversized streamed daemon replies are cancelled before the body is consumed', async t => {
  const { started, container, link } = setup(t);
  const { job } = await started();
  let cancelled = false;
  let chunks = 0;
  container.api.getTcpPort = () => ({ fetch: async () => new Response(new ReadableStream({
    pull(controller) {
      if (++chunks > 12) return controller.close();
      controller.enqueue(new Uint8Array(64 * 1024).fill(32));
    },
    cancel() { cancelled = true; },
  })) });
  const response = await link({ op: 'exchange', request: { job, command: { kind: 'attach' } } });
  assert.deepEqual(response, { ok: false, reason: 'lost' });
  assert.ok(cancelled);
  assert.equal(container.calls.killed, 1);
});

test('the cutoff bounds the alarm, invalidates unspent permits and tolerates release after expiry', async t => {
  const { deps, clock, storage, started, progress, link, alarm, container, egress } = setup(t);
  deps.until = clock.now + 1000;
  const { job, placeholder } = await started();
  await progress(job, { kind: 'permit', seq: 1 });
  assert.equal(storage.alarm, deps.until);
  await alarm();
  assert.equal(container.calls.killed, 0);
  clock.now = deps.until;
  assert.deepEqual(await egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: false });
  await alarm();
  assert.equal(container.calls.killed, 1);
  assert.equal(storage.alarm, job.expiresAt + 60_000);
  assert.ok((await link(release(job))).ok);
  assert.equal((await link(start())).ok, false);
  assert.equal(container.calls.started.length, 1);
});

test('unconfirmed destruction revokes authority and blocks reuse until cleanup confirms absence', async t => {
  const { started, link, container, storage, egress, restart, clock, alarm } = setup(t);
  const { job, placeholder } = await started();
  const destroy = container.api.destroy;
  container.api.destroy = async () => {};
  assert.equal((await link(release(job))).ok, true, 'release confirms durable revocation');
  await setImmediate();
  assert.ok(storage.alarm);
  assert.ok(!JSON.stringify(storage.value).includes(placeholder));
  assert.deepEqual(await egress({ op: 'check', placeholder }), { allow: false });
  restart();
  assert.deepEqual(await link(start()), { ok: false, reason: 'busy' });
  container.api.destroy = destroy;
  clock.now = storage.alarm;
  await alarm();
  assert.deepEqual(await link(start()), { ok: false, reason: 'no_grant' });
});

test('a failed intercept, wrong label or unauthenticated daemon cannot receive a turn', async t => {
  for (const fault of ['http', 'https', 'label', 'key', 'timeout']) {
    const { container, link } = setup(t);
    const fail = async () => { throw new Error(); };
    if (fault === 'http') container.api.interceptAllOutboundHttp = fail;
    if (fault === 'https') container.api.interceptOutboundHttps = fail;
    if (fault === 'label') container.api.inspect = async () => container.state.running ? { image: '', labels: {} } : null;
    if (fault === 'key') container.api.getTcpPort = () => ({ fetch: async () => new Response(null, { status: 401 }) });
    if (fault === 'timeout') container.api.getTcpPort = () => ({ fetch: fail });
    assert.equal((await link(start())).ok, false);
    assert.equal(container.launches.length, 0);
    assert.equal(container.calls.killed, 1);
  }
});

test('wrong route, generation, owner or job lifetime never starts an instance', async t => {
  const { link, deps, container, clock } = setup(t);
  for (const change of [{ hostId: 'other' }, { generation: 2 }, { fundingId: 'wrong' }, { expiresAt: clock.now + 605001 }]) {
    assert.equal((await link(start({ ...jobFor(), ...change }))).ok, false);
  }
  deps.allowed = () => false;
  assert.equal((await link(start())).ok, false);
  assert.equal(container.calls.started.length, 0);
});

test('a predecessor release cannot close a replacement and a turn release revokes before destroy', async t => {
  const { started, replaced, container, link, egress } = setup(t);
  const first = await started();
  const second = await replaced(first.job);
  assert.equal((await link(release(first.job))).ok, false);
  assert.equal(container.calls.killed, 0);
  const destroy = container.api.destroy;
  container.api.destroy = async () => {
    assert.deepEqual(await egress({ op: 'check', placeholder: second.placeholder }), { allow: false });
    await destroy();
  };
  const close = { ...release(first.job), opened: [first.job.submissionId, second.job.submissionId] };
  assert.ok((await link(close)).ok);
  assert.ok((await link(close)).ok);
  await setImmediate();
  assert.equal(container.calls.killed, 1);
});

test('a refused start flushes once without touching the container', async t => {
  const { link, deps, container } = setup(t);
  const logs = t.mock.method(console, 'info', () => {});
  deps.allowed = () => false;
  const call = start();
  assert.deepEqual(await link(call), { ok: false, reason: 'no_grant' });
  await link(release(call.request.job));
  assert.equal(container.calls.started.length, 0);
  assert.equal(logs.mock.callCount(), 1);
  const [record] = logs.mock.calls[0]!.arguments;
  assert.equal(record.process, 'companion');
  assert.equal(record.launchRef, call.request.job.submissionId);
  assert.equal(record.spans[0].outcome, 'refused');
});
