import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { readProgress } from '../src/sandbox/native/practice-worker.ts';
import { EngineTiming } from '../src/sandbox/native/engine-timing.ts';
import { setup, jobFor, turn, startCommand, type Job } from './fixtures/engine-container.ts';

const start = (job = jobFor()) => ({ op: 'claim' as const, turn, request: { job, command: startCommand } });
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
  assert.deepEqual(Object.keys(options.env), ['CHICKPEA_ENGINE_KEY', 'CHICKPEA_ENGINE_PREPARE']);
  assert.equal(calls.timeout, 9_660_000);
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
    assert.deepEqual(await link({ op: 'exchange', request: { job, command: { kind: 'attach' } } }),
      { ok: false, reason: 'lost', ...(loss === 'death' && { failure: 'engine_container_gone' }) });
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

test('a multibyte answer above 512 KiB reaches the host and erases normally', async t => {
  const text = '界'.repeat(180_000);
  const f = setup(t, async () => ({
    async execute(_turn, permit) { await permit(); return text; },
    async stop() { return true; }, async erase() {},
  }));
  const job = jobFor();
  const response = await f.claimAndPermit(start(job));
  assert.ok(response.ok);
  let progress = readProgress(job, response.reply);
  while (progress.kind === 'running') progress = await f.progress(job, { kind: 'poll' });
  assert.deepEqual(progress, { kind: 'answer', text });
  assert.equal((await f.progress(job, { kind: 'erase' })).kind, 'erased');
  assert.ok((await f.link(release(job))).ok);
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
  const { deps, clock, storage, started, link, alarm, container, egress } = setup(t);
  deps.until = clock.now + 1000;
  const { job, placeholder } = await started();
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
    const started = fault === 'http' || fault === 'https' ? 0 : 1;
    assert.equal(container.launches.length, started);
    assert.equal(container.calls.started.length, started);
    assert.deepEqual(container.inputs, []);
    assert.equal(container.calls.killed, started);
  }
});

test('wrong route, generation, owner or job lifetime never starts an instance', async t => {
  const { link, deps, container, clock } = setup(t);
  for (const change of [{ hostId: 'other' }, { generation: 2 }, { fundingId: 'wrong' }, { expiresAt: clock.now + 9_605_001 }]) {
    assert.equal((await link(start({ ...jobFor(), ...change }))).ok, false);
  }
  deps.allowed = () => false;
  assert.equal((await link(start())).ok, false);
  assert.equal(container.calls.started.length, 0);
  deps.allowed = () => true;
  assert.ok((await link(start(jobFor(clock.now + 9_605_000)))).ok);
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

test('both intercepts precede launch, and proof and readiness overlap the idle timeout', async t => {
  const f = setup(t);
  const { api, state, calls, launches } = f.container;
  const http = Promise.withResolvers<void>();
  const https = Promise.withResolvers<void>();
  const idle = Promise.withResolvers<void>();
  const events: string[] = [];
  api.interceptAllOutboundHttp = async () => { events.push('http'); await http.promise; };
  api.interceptOutboundHttps = async () => { events.push('https'); await https.promise; };
  api.setInactivityTimeout = async () => { events.push('timeout'); await idle.promise; };
  state.verify = async () => { events.push('proof'); };
  state.beforeFetch = async body => { if (body === '{}') events.push('probe'); };
  const task = f.link({ op: 'prepare', turn, readyBy: f.clock.now + 15_000, engine: 'claude-code' });
  await setImmediate();
  assert.deepEqual(events.sort(), ['http', 'https']);
  http.resolve();
  await setImmediate();
  assert.equal(calls.started.length, 0);
  https.resolve();
  await setImmediate();
  assert.ok(events.includes('timeout') && events.includes('probe') && events.includes('proof'));
  assert.equal(launches.length, 1);
  assert.deepEqual(JSON.parse(calls.started[0]!.env.CHICKPEA_ENGINE_PREPARE), {
    v: 6, kind: 'prepare', engine: 'claude-code', launch: { placeholder: launches[0]!.placeholder, maxModelRequests: 65_536 },
  });
  assert.equal(calls.posted.some(msg => msg.kind === 'prepare'), false);
  idle.resolve();
  assert.ok((await task).ok);
  assert.equal(launches.length, 1);
});

test('owner and idle promotions overlap and both must finish before credit or input', async t => {
  const f = setup(t);
  assert.ok((await f.link({ op: 'prepare', turn, readyBy: f.clock.now + 15_000, engine: 'claude-code' })).ok);
  const held = Promise.withResolvers<void>();
  const idle = Promise.withResolvers<void>();
  const events: string[] = [];
  const owner = f.deps.owner('');
  f.deps.owner = () => ({ ...owner, async claim(...args) {
    events.push('owner');
    await held.promise;
    return owner.claim(...args);
  } });
  f.container.api.setInactivityTimeout = async () => { events.push('idle'); await idle.promise; };
  const sync = t.mock.method(EngineTiming.prototype, 'sync');
  const claiming = f.link(start());
  await setImmediate();
  assert.deepEqual(events.sort(), ['idle', 'owner']);
  assert.ok(sync.mock.calls.some(call => call.arguments[1] === 'claim_encode'));
  assert.equal(f.container.calls.posted.some(message => message.kind === 'claim'), false);
  held.resolve();
  await setImmediate();
  assert.equal(f.grant(), undefined);
  assert.deepEqual(f.container.inputs, []);
  idle.resolve();
  assert.ok((await claiming).ok);
  assert.equal(f.grant()?.permittedSeq, 1);
  assert.equal(f.container.inputs.length, 1);
});

test('readiness charges probe time against the retry interval', async t => {
  const f = setup(t);
  const waits: number[] = [];
  const wait = f.deps.wait;
  f.deps.wait = async ms => { waits.push(ms); await wait(ms); };
  let probes = 0;
  f.container.state.beforeFetch = async body => {
    if (body !== '{}' || ++probes > 2) return;
    f.clock.now += probes === 1 ? 70 : 150;
    throw new Error('not listening');
  };
  assert.ok((await f.link({ op: 'prepare', turn, engine: 'claude-code', readyBy: f.clock.now + 15_000 })).ok);
  assert.deepEqual(waits, [30]);
  assert.equal(probes, 3);
  assert.equal(f.container.launches.length, 1);
});

for (const method of ['interceptAllOutboundHttp', 'interceptOutboundHttps'] as const) {
  test(method + ' timeout fails boot and releases the queue without starting a container', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = setup(t);
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    f.container.api[method] = () => { started.resolve(); return held.promise; };
    const preparing = f.link({ op: 'prepare', turn, engine: 'claude-code', readyBy: f.clock.now + 15_000 });
    await started.promise;
    let settled = false;
    void preparing.then(() => { settled = true; });
    t.mock.timers.tick(4999);
    await setImmediate();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(settled, true);
    assert.deepEqual(await preparing, { ok: false, reason: 'lost' });
    await f.alarm();
    held.resolve();
    await setImmediate();
    assert.equal(f.container.calls.started.length, 0);
  });
}

test('terminal erase needs the release proof for the exact turn and a closed spend latch', async t => {
  const f = setup(t);
  const { job } = await f.started();
  const proof = { turn, first: job, opened: [job.submissionId] };
  const send = (release: typeof proof, kind: 'erase' | 'poll' = 'erase') =>
    f.link({ op: 'exchange', request: { job, command: { kind } }, release });
  assert.equal((await send(proof)).ok, false);
  assert.equal(f.grant()?.session, 'open');
  assert.equal((await f.progress(job, { kind: 'stop' })).kind, 'stopped');
  const count = f.container.calls.fetched;
  assert.equal((await send(proof, 'poll')).ok, false);
  assert.equal((await send({ ...proof, turn: { ...turn, flueSubmissionId: 'other' } })).ok, false);
  assert.equal((await send({ ...proof, first: jobFor() })).ok, false);
  assert.equal((await send({ ...proof, opened: [jobFor().submissionId] })).ok, false);
  assert.equal(f.container.calls.fetched, count);
  let atErase = 0;
  f.container.state.beforeFetch = async () => { atErase = f.storage.transactions; };
  const before = f.storage.transactions;
  const result = await send(proof);
  assert.equal(atErase, before, 'the stopped session needs no second stopping transaction');
  assert.ok(result.ok && result.released);
});

for (const attach of [false, true]) {
  test('intercept timeout during ' + (attach ? 'reattach' : 'cold claim') + ' frees the seat and fences late completion', async t => {
    // Mock clearTimeout cannot cancel a real worker deadline.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = setup(t);
    const claims = new Map<string, string>();
    f.deps.owner = () => ({
      async claim(ref, expiresAt, _cap, epoch) { claims.set(ref, epoch); return { ok: true, expiresAt }; },
      async release(ref, epoch) { assert.equal(claims.get(ref), epoch); claims.delete(ref); },
    });
    const job = jobFor();
    if (attach) {
      await f.started(job);
      f.restart();
    }
    const held = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const original = f.container.api.interceptOutboundHttps;
    f.container.api.interceptOutboundHttps = () => { waiting.resolve(); return held.promise; };
    const result = f.link(start(job));
    await waiting.promise;
    assert.equal(claims.size, 1);
    t.mock.timers.tick(5000);
    assert.deepEqual(await result, { ok: false, reason: 'lost' });
    assert.equal(claims.size, 0);
    assert.equal(f.container.state.running, false);
    const slot = await f.deps.store.read();
    assert.ok(slot.phase === 'retired');
    f.clock.now = slot.collectAt;
    await f.alarm();
    f.container.api.interceptOutboundHttps = original;
    await f.started(jobFor(f.clock.now + 60_000));
    held.resolve();
    await setImmediate();
    assert.equal(f.container.calls.started.length, attach ? 2 : 1);
    assert.equal(claims.size, 1);
  });
}

test('a Stop fence survives eviction and the owner alarm completes the abandoned exchange', async t => {
  const f = setup(t);
  const { job, placeholder } = await f.started();
  const slot = f.grant()!;
  assert.equal(slot.spent, 0);
  // Lose the request after the durable cancellation fence, before the
  // queued cleanup reads it. The alarm starts in a new object.
  const read = f.deps.store.read.bind(f.deps.store);
  const fault = t.mock.method(f.deps.store, 'read', async () => {
    if (f.grant()?.cancelAt) throw new Error('evicted');
    return read();
  });
  const stop = { ...release(job), stop: true as const };
  assert.equal((await f.link(stop)).ok, false);
  fault.mock.restore();
  assert.equal((await f.egress({ op: 'spend', placeholder, seq: 1, model: turn.apiModel })).allow, false);
  assert.equal(f.storage.alarm, f.grant()!.cancelAt);
  f.clock.now = f.storage.alarm!;
  f.restart();
  await f.alarm();
  await setImmediate();
  assert.equal(f.grant(), undefined);
  assert.equal(f.container.calls.killed, 1);
  assert.equal((await f.link(stop)).ok, true);
  const cleanup = f.container.calls.posted.map(m => (m.request as { command: { kind: string } } | undefined)?.command.kind)
    .filter(k => k === 'stop' || k === 'erase');
  assert.deepEqual(cleanup, ['stop', 'erase']);
});

for (const lost of ['stop', 'erase']) {
  test('the cancellation alarm retries a lost daemon ' + lost + ' reply with spend already fenced', async t => {
    const f = setup(t);
    const { job, placeholder } = await f.started();
    const port = f.container.api.getTcpPort(4319);
    let dropped = false;
    f.container.api.getTcpPort = () => ({
      async fetch(req) {
        const kind = JSON.parse(await req.clone().text()).request?.command?.kind;
        const response = await port.fetch(req);
        if (!dropped && kind === lost) {
          dropped = true;
          throw new Error('lost confirmation');
        }
        return response;
      },
    });
    assert.equal((await f.link({ ...release(job), stop: true })).ok, false);
    assert.ok(dropped && f.grant()?.cancelAt);
    assert.equal((await f.egress({ op: 'spend', placeholder, seq: 1, model: turn.apiModel })).allow, false);
    f.clock.now = f.storage.alarm!;
    await f.alarm();
    await setImmediate();
    assert.equal(f.grant(), undefined);
    assert.equal(f.container.calls.killed, 1);
    assert.equal((await f.progress(job, { kind: 'stop' })).kind, 'stopped');
    assert.equal((await f.progress(job, { kind: 'erase' })).kind, 'erased');
  });
}

test('the alarm destroys and retires a fenced grant when even the retry cannot confirm Stop', async t => {
  const f = setup(t);
  const { job } = await f.started();
  let attempts = 0;
  f.container.state.beforeFetch = async body => {
    if (JSON.parse(body).request?.command.kind === 'stop') {
      attempts++;
      throw new Error('daemon unreachable');
    }
  };
  assert.deepEqual(await f.link({ ...release(job), stop: true }), { ok: false, reason: 'lost' });
  assert.equal(f.container.calls.killed, 0);
  f.clock.now = f.storage.alarm!;
  await f.alarm();
  assert.equal(attempts, 2);
  assert.equal(f.container.calls.killed, 1);
  assert.equal((await f.deps.store.read()).phase, 'retired');
});

test('only an exact first-job Stop covers a relaunched turn', async t => {
  const f = setup(t);
  const { job } = await f.started();
  await f.replaced(job);
  assert.equal((await f.link(release(job))).ok, false);
  assert.equal((await f.link({ ...release({ ...job, expiresAt: job.expiresAt - 1 }), stop: true })).ok, false);
  assert.ok((await f.link({ ...release(job), stop: true })).ok);
  await setImmediate();
  assert.equal(f.container.calls.killed, 1);
});

test('an erased predecessor with a pending Stop cannot be replaced', async t => {
  const f = setup(t);
  const { job } = await f.started();
  await f.progress(job, { kind: 'stop' });
  await f.progress(job, { kind: 'erase' });
  await f.deps.store.change(({ slot }) => {
    assert.equal(slot.phase, 'active');
    slot.grant.cancelAt = f.clock.now + 5000;
  });
  assert.equal((await f.link({ ...start(jobFor(job.expiresAt)), replaces: job.submissionId })).ok, false);
  assert.equal(f.container.launches.length, 1);
});

test('early release retries the previous companion shape after a strict refusal', async t => {
  const { releaseEarly } = await import('../src/slack/early-engine.ts');
  const f = setup(t);
  const { job } = await f.started();
  const calls: boolean[] = [];
  const env = { CHICKPEA_NATIVE_ENGINES: '[]', ENGINE: { idFromName: String, get: () => ({
    engineLink(call: Parameters<typeof f.link>[0]) {
      calls.push('stop' in call);
      // The previous strict release schema had no stop key.
      if ('stop' in call) return { ok: false, reason: 'unavailable' };
      return f.link(call);
    },
  }) } };
  await releaseEarly(env as unknown as Parameters<typeof releaseEarly>[0], {
    model: job.model, agentId: turn.agentId, actorMembershipId: 'member_owner',
    runtimeModelRoute: { source: 'native_engine', engine: job.harness },
  } as Parameters<typeof releaseEarly>[1], {
    ...turn, submissionId: turn.flueSubmissionId, early: { executionId: job.submissionId, expiresAt: job.expiresAt },
  } as unknown as Parameters<typeof releaseEarly>[2], 'stop');
  await setImmediate();
  assert.deepEqual(calls, [true, false]);
  assert.equal(f.container.calls.killed, 1);
  assert.equal(f.grant(), undefined);
});

test('a daemon still stopping is polled to confirmation before release returns', async t => {
  const f = setup(t);
  const { job } = await f.started();
  const port = f.container.api.getTcpPort(4319);
  let stops = 0;
  f.container.api.getTcpPort = () => ({
    async fetch(req) {
      const kind = JSON.parse(await req.clone().text()).request?.command?.kind;
      const response = await port.fetch(req);
      if (kind !== 'stop' || ++stops !== 1) return response;
      const body = await response.json() as { reply: { progress: { kind: string } } };
      body.reply.progress.kind = 'stopping';
      return Response.json(body);
    },
  });
  assert.ok((await f.link({ ...release(job), stop: true })).ok);
  assert.equal(stops, 2);
  await setImmediate();
  assert.equal(f.container.calls.killed, 1);
});

test('a protocol four readiness reply blocks private input even with a matching boot and key', async t => {
  const f = setup(t);
  const port = f.container.api.getTcpPort.bind(f.container.api);
  f.container.api.getTcpPort = number => ({ async fetch(request) {
    const reply = await port(number).fetch(request);
    return Response.json({ ...await reply.json(), v: 4 });
  } });
  assert.equal((await f.link(start())).ok, false);
  assert.deepEqual(f.container.calls.posted, [{}]);
  assert.equal(f.container.inputs.length, 0);
  assert.equal(f.container.calls.killed, 1);
});

test('one 8 MiB picture fits beside a maximum text result and requires no call ID or picture record', async t => {
  const data = Buffer.alloc(8 * 1024 * 1024);
  data.set([255, 216, 255]);
  const images = [{ mediaType: 'image/jpeg' as const, bytes: data.toString('base64') }];
  const output = '\u0000'.repeat(128_000);
  let received = false;
  const f = setup(t, async () => ({
    async execute(run, permit) {
      await permit();
      const result = await run.reads[0]!.callWithImages!({});
      received = result.output === output && result.images?.length === 1 && result.images[0]!.bytes === images[0]!.bytes;
      await permit();
      return 'done';
    },
    async stop() { return true; }, async erase() {},
  }));
  const { job, placeholder } = await f.started();
  const read = await f.progress(job, { kind: 'poll' });
  assert.equal(read.kind, 'read');
  assert.equal(read.callId, undefined);
  const writes = f.storage.writes;
  await f.progress(job, { kind: 'result', seq: read.seq, output, images });
  assert.equal(f.storage.writes, writes);
  const model = await f.progress(job, { kind: 'poll' });
  assert.equal(model.kind, 'model');
  assert.ok(received);
  f.restart();
  await f.progress(job, { kind: 'attach' });
  await f.progress(job, { kind: 'permit', seq: model.seq });
  assert.equal((await f.egress({ op: 'spend', placeholder, model: turn.apiModel, seq: model.seq })).allow, true);
});

test('a lost daemon Stop proves cleanup only for the exact job after the alarm confirms absence', async t => {
  const f = setup(t);
  const { job, placeholder } = await f.started();
  const send = (target: Job, kind: 'stop' | 'erase') =>
    f.link({ op: 'exchange', request: { job: target, command: { kind } } });
  const inspect = f.container.api.inspect;
  const lingering = await inspect();
  assert.ok(lingering);
  f.container.api.inspect = async () => lingering;
  f.container.state.reachable = false;
  assert.equal((await send(job, 'stop')).ok, false);
  assert.equal((await f.deps.store.read()).phase, 'closing');
  assert.equal((await send(job, 'erase')).ok, false);
  assert.equal((await f.egress({ op: 'spend', placeholder, model: turn.apiModel })).allow, false);
  f.restart();
  f.container.api.inspect = inspect;
  f.clock.now = f.storage.alarm!;
  await f.alarm();
  assert.equal((await f.deps.store.read()).phase, 'retired');
  assert.equal((await send({ ...job, instanceId: 'other' }, 'erase')).ok, false);
  assert.equal((await f.progress(job, { kind: 'stop' })).kind, 'stopped');
  assert.equal((await f.progress(job, { kind: 'erase' })).kind, 'erased');
  assert.equal(f.container.calls.started.length, 1);
});

test('a retired engine keeps the interrupted report for its observer without certifying erase', async t => {
  const f = setup(t);
  const { job, placeholder } = await f.started();
  const report = { seq: 1, state: 'started' as const, responseId: 'msg',
    usage: { input: 14, output: 0, cacheWrite: 0, cacheRead: 2 } };
  assert.ok((await f.egress({ op: 'spend', placeholder, model: turn.apiModel })).allow);
  assert.ok((await f.egress({ op: 'report', placeholder, report })).allow);
  f.container.state.reachable = false;
  assert.equal((await f.link({ op: 'exchange', request: { job, command: { kind: 'poll' } } })).ok, false);
  f.restart();
  assert.equal((await f.deps.store.read()).phase, 'retired');
  const other = await f.link({ ...release(job), turn: { ...turn, flueSubmissionId: 'other' } });
  assert.ok(!other.ok || !other.report);
  const receipt = await f.link(release(job));
  assert.deepEqual(receipt, { ok: true, spent: 1, report });
  assert.deepEqual(await f.link(release(job)), receipt);
  assert.equal((await f.link({ op: 'exchange', request: { job, command: { kind: 'erase' } } })).ok, false);
});

test('stale absence cannot confirm cleanup without destroy and a fresh negative inspection', async t => {
  const f = setup(t);
  const { job } = await f.started();
  const { api, calls, state } = f.container;
  const live = await api.inspect();
  assert.ok(live);
  Object.defineProperty(api, 'running', { get: () => false });
  api.inspect = async () => calls.killed === 1 ? live : null;
  assert.equal(state.running, true);
  assert.equal(await api.inspect(), null);
  const stop = () => f.link({ op: 'exchange', request: { job, command: { kind: 'stop' } } });
  assert.deepEqual(await stop(), { ok: false, reason: 'lost', pendingCleanup: true });
  assert.equal(calls.killed, 1);
  assert.equal(state.running, false);
  assert.equal((await f.deps.store.read()).phase, 'closing');
  assert.equal((await stop()).ok, true);
  assert.equal(calls.killed, 2);
  assert.equal((await f.deps.store.read()).phase, 'retired');
});

test('an early model POST waits only for its own continuation', async t => {
  for (const scenario of ['own permit', 'wrong sequence', 'no rejection', 'unanswered read', 'real tool', 'Stop', 'spent changed', 'timeout', 'visible answer']) {
    await t.test(scenario, async t => {
      const f = setup(t, async () => ({
        async execute(run, permit) {
          await permit();
          if (scenario === 'real tool') await run.reads[0]!.call({}, 'lookup');
          else if (scenario !== 'no rejection') await run.rejectedTool!('retry', 'unknown');
          await permit();
          return 'done';
        },
        async stop() { return true; }, async erase() {},
      }));
      const { job, placeholder } = await f.started();
      const spend = () => f.egress({ op: 'spend', placeholder, model: turn.apiModel });
      assert.ok((await spend()).allow);
      assert.ok((await f.egress({ op: 'report', placeholder, report: {
        seq: 1, state: 'final', responseId: 'first', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        ending: { stop: 'end_turn', blocks: scenario === 'visible answer' ? ['text'] : [] },
      } })).allow);
      const check = () => f.rawEgress({ op: 'check', placeholder }, false);
      if (scenario === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
      const pending = () => setImmediate().then(() => 'pending' as const);
      const local = f.rawEgress({ op: 'check', placeholder }, true);
      assert.notEqual(await Promise.race([local, pending()]), 'pending');
      const held = check();
      if (scenario === 'visible answer') {
        assert.notEqual(await Promise.race([held, pending()]), 'pending');
        assert.equal((await spend()).allow, false);
        return;
      }
      assert.equal(await Promise.race([held, pending()]), 'pending');
      assert.deepEqual(await Promise.race([check(), pending()]), { allow: false }, 'a second POST cannot wait');
      if (scenario === 'timeout') {
        t.mock.timers.tick(14_999);
        assert.equal(await Promise.race([held, pending()]), 'pending');
        t.mock.timers.tick(1);
      } else if (scenario === 'Stop') {
        await f.progress(job, { kind: 'stop' });
      } else if (scenario === 'no rejection') {
        await f.progress(job, { kind: 'permit', seq: 2 });
      } else {
        const read = await f.progress(job, { kind: 'poll' });
        assert.equal(read.kind, 'read');
        if (scenario === 'unanswered read') {
          await f.progress(job, { kind: 'permit', seq: read.seq + 1 });
        } else if (scenario !== 'real tool') {
          await f.progress(job, { kind: 'result', seq: read.seq, error: true, output: 'Unavailable' });
          const model = await f.progress(job, { kind: 'poll' });
          assert.equal(model.kind, 'model');
          if (scenario === 'spent changed') f.grant()!.spent++;
          await f.progress(job, { kind: 'permit', seq: model.seq + Number(scenario === 'wrong sequence') });
          if (scenario === 'own permit') {
            const result = await held;
            assert.ok(result.allow && result.seq === model.seq);
            assert.ok((await spend()).allow);
            assert.equal((await spend()).allow, false);
            return;
          }
        }
      }
      assert.deepEqual(await Promise.race([held, pending()]), { allow: false });
    });
  }
});

for (const [name, code] of [['mcp__chickpea__lookup', 1], ['functions.lookup', 1], ['Bash', -1],
  ['private_model_tool', 0], ['https://private.invalid', 0], [-1001, -1001]] as const) {
  test('rejected tool crosses the daemon only as an index ' + name, async t => {
    const f = setup(t, async () => ({
      async execute(run, permit) {
        await permit();
        await run.rejectedTool!('retry', name);
        return 'private_answer';
      },
      async stop() { return true; }, async erase() {},
    }));
    const { job } = await f.started();
    const result = await f.link({ op: 'exchange', request: { job, command: { kind: 'poll' } } });
    assert.ok(result.ok);
    assert.equal(result.rejectedTool, code);
    if (typeof name === 'string') assert.equal(JSON.stringify(result).includes(name), false);
    assert.deepEqual(readProgress(job, result.reply), { kind: 'read', name: 'cp_rejected_tool', args: {}, callId: 'retry', seq: 2 });
    await f.progress(job, { kind: 'stop' });
  });
}

test('a daemon header cannot label an ordinary read as a rejected tool', async t => {
  const f = setup(t);
  const port = f.container.api.getTcpPort.bind(f.container.api);
  f.container.api.getTcpPort = number => {
    const target = port(number);
    return { async fetch(request: Request) {
      const response = await target.fetch(request);
      response.headers.set('x-chickpea-rejected-tool', '-1');
      return response;
    } } as typeof target;
  };
  const { job } = await f.started();
  const result = await f.link({ op: 'exchange', request: { job, command: { kind: 'poll' } } });
  assert.ok(result.ok);
  const progress = readProgress(job, result.reply);
  assert.ok(progress.kind === 'read' && progress.name === 'lookup');
  assert.equal(result.rejectedTool, undefined);
  await f.progress(job, { kind: 'stop' });
});

for (const [exitClass, monitor] of [
  ['zero', async () => {}],
  ['one', async () => { throw Object.assign(new Error('private'), { exitCode: 1 }); }],
  ['other', async () => { throw Object.assign(new Error('private'), { exitCode: 137 }); }],
  ['unknown', async () => { throw new Error('private OOM evicted deploy exit code: 1'); }],
  ['unknown', () => { throw new Error('private'); }],
] as const) test('a missing container reports only the monitor class ' + exitClass, async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { container, started, link, restart } = setup(t);
  const { job } = await started();
  container.api.monitor = monitor;
  container.state.running = false;
  restart();
  const result = await link({ op: 'exchange', request: { job, command: { kind: 'poll' } } });
  assert.ok(!result.ok && result.reason === 'lost' && result.failure === 'engine_container_gone');
  await setImmediate();
  const lines = warn.mock.calls.map(c => c.arguments[0]).filter(e => e.event === 'chickpea.native_engine.container_exit');
  assert.deepEqual(lines.map(e => e.exitClass), [exitClass]);
  assert.match(lines[0].flueSubmissionRef, /^fluesubmission_[a-f0-9]{40}$/);
  assert.doesNotMatch(JSON.stringify(lines), /private|OOM|evicted|deploy/);
});

test('a blank replacement keeps its exit line without inheriting a failure or suppressing daemon_unavailable', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const info = t.mock.method(console, 'info', () => {});
  const timing = new EngineTiming();
  const inherited: boolean[] = [];
  const f = setup(t, async () => ({
    async execute(_turn, permit) {
      inherited.push(timing.hasDriverObservation);
      await permit();
      if (inherited.length === 1) {
        timing.driverFailure('claude_result', 'error_result');
        timing.processExit(1, null, 'during_request');
        throw new Error('no answer');
      }
      timing.processExit(0, null, 'after_answer');
      return ' ';
    },
    async stop() { return true; }, async erase() {},
  }), timing);
  async function stopped(job: Job) {
    const result = await f.link({ op: 'exchange', request: { job, command: { kind: 'poll' } } });
    assert.ok(result.ok && readProgress(job, result.reply).kind === 'stopped');
    return result.failure;
  }
  const original = await f.started();
  assert.equal(await stopped(original.job), 'claude_result');
  const replacement = await f.replaced(original.job);
  assert.equal(await stopped(replacement.job), undefined);
  assert.deepEqual(inherited, [false, false], 'the daemon starts each driver with fresh observations');
  const failures = warn.mock.calls.map(c => c.arguments[0]).filter(e => e.event === 'chickpea.claude.failure');
  assert.deepEqual(failures.map(e => [e.launchRef, e.reason]), [
    [original.job.submissionId, 'error_result'], [replacement.job.submissionId, 'daemon_unavailable'],
  ]);
  const exits = info.mock.calls.map(c => c.arguments[0]).filter(e => e.event === 'chickpea.native_engine.cli_exit');
  assert.deepEqual(exits.map(e => [e.launchRef, e.exitClass]), [
    [original.job.submissionId, 'one'], [replacement.job.submissionId, 'zero'],
  ]);
});

test('an exit on the worker deadline reports daemon_unavailable and leaves the stop unclassified', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warn = t.mock.method(console, 'warn', () => {});
  const info = t.mock.method(console, 'info', () => {});
  const timing = new EngineTiming();
  const f = setup(t, async () => ({
    async execute(_turn, permit) { await permit(); return new Promise<string>(() => {}); },
    async stop() { timing.processExit(1, null, 'during_request'); return true; },
    async erase() {},
  }), timing);
  const { job } = await f.started();
  t.mock.timers.tick(300_000);
  await setImmediate();
  const result = await f.link({ op: 'exchange', request: { job, command: { kind: 'poll' } } });
  assert.ok(result.ok && readProgress(job, result.reply).kind === 'stopped');
  assert.equal(result.failure, undefined);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments[0]).filter(e => e.event === 'chickpea.claude.failure')
    .map(e => e.reason), ['daemon_unavailable']);
  assert.deepEqual(info.mock.calls.map(c => c.arguments[0]).filter(e => e.event === 'chickpea.native_engine.cli_exit')
    .map(e => e.exitClass), ['one']);
});

test('a pending monitor allows an answer, Stop and a lost reply before logging once at its deadline', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const monitor = t.mock.fn(() => new Promise<void>(() => {}));
  const answering = setup(t, async () => ({
    async execute(_turn, permit) { await permit(); return 'done'; },
    async stop() { return true; }, async erase() {},
  }));
  const stopping = setup(t);
  const lost = setup(t);
  for (const f of [answering, stopping, lost]) f.container.api.monitor = monitor;
  const answer = await answering.started();
  const stop = await stopping.started();
  const missing = await lost.started();
  assert.equal(monitor.mock.callCount(), 0);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  lost.container.state.running = false;
  const completed: string[] = [];
  const alarm = lost.alarm().then(() => completed.push('alarm'));
  await setImmediate();
  assert.equal(monitor.mock.callCount(), 1);
  const operations = Promise.all([
    alarm,
    answering.progress(answer.job, { kind: 'poll' }).then(reply => completed.push(reply.kind)),
    stopping.progress(stop.job, { kind: 'stop' }).then(reply => completed.push(reply.kind)),
    lost.link({ op: 'exchange', request: { job: missing.job, command: { kind: 'poll' } } })
      .then(reply => completed.push(reply.ok ? 'unexpected' : reply.reason)),
  ]);
  await setImmediate();
  assert.deepEqual(completed.sort(), ['alarm', 'answer', 'lost', 'stopped'], 'all replies before advancing the timer');
  await operations;
  assert.equal(monitor.mock.callCount(), 1);
  const exits = () => warn.mock.calls.map(c => c.arguments[0]).filter(e => e.event === 'chickpea.native_engine.container_exit');
  t.mock.timers.tick(999);
  await setImmediate();
  assert.equal(exits().length, 0);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(exits().map(e => e.exitClass), ['unknown']);
});

test('a parked spare idling out reports its exit once at info', async t => {
  const info = t.mock.method(console, 'info', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  const f = setup(t);
  assert.ok((await f.link({ op: 'prepare', turn, readyBy: f.clock.now + 15_000, engine: 'claude-code' })).ok);
  f.container.api.monitor = async () => {};
  f.container.state.running = false;
  await f.alarm();
  f.clock.now += 15_001;
  await f.alarm();
  await setImmediate();
  const event = 'chickpea.native_engine.container_exit';
  assert.deepEqual(info.mock.calls.map(c => c.arguments[0]).filter(e => e.event === event).map(e => e.exitClass), ['zero']);
  assert.equal(warn.mock.calls.filter(c => c.arguments[0].event === event).length, 0);
});
