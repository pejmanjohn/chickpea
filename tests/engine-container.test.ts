import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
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
  assert.equal(calls.timeout, 660_000);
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
    v: 5, kind: 'prepare', engine: 'claude-code', launch: { placeholder: launches[0]!.placeholder, maxModelRequests: 32 },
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
    t.mock.timers.enable({ apis: ['setTimeout'] });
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
    model: job.model, agentId: turn.agentId, actorMembershipId: turn.ownerMembershipId,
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

const preview = { mediaType: 'image/png' as const, bytes: 'iVBORw0KGgo=' };

test('only the outstanding daemon read with its own call ID can accept images', async t => {
  for (const callId of [undefined, 'toolu_1']) {
    const f = setup(t, async () => ({
      async execute(turn, permit) {
        await permit();
        return turn.reads[0]!.call({}, callId);
      },
      async stop() { return true; }, async erase() {},
    }));
    const { job } = await f.started();
    assert.equal((await f.progress(job, { kind: 'poll' })).kind, 'read');
    const sent = f.container.calls.posted.length;
    const seq = callId ? 3 : 2;
    const command = { kind: 'result' as const, seq, output: 'receipt', images: [preview] };
    assert.deepEqual(await f.link({ op: 'exchange', request: { job, command } }), { ok: false, reason: 'no_grant' });
    assert.equal(f.storage.media, undefined);
    assert.equal(f.container.calls.posted.length, sent);
    await f.progress(job, { kind: 'result', seq: 2, output: 'text' });
    assert.deepEqual(await f.progress(job, { kind: 'poll' }), { kind: 'answer', text: 'text' });
  }
});

test('a synced media fence precedes delivery and prevents reattachment to a surviving launch', async t => {
  const f = setup(t);
  const { job, placeholder } = await f.started();
  await f.progress(job, { kind: 'poll' });
  let fenced = false;
  f.container.state.beforeFetch = async body => {
    if (body.includes(preview.bytes)) fenced = f.storage.media === true && f.storage.synced;
  };
  const command = { kind: 'result' as const, seq: 2, output: 'receipt', images: [preview] };
  await f.progress(job, command);
  assert.ok(fenced);
  assert.equal((await f.link({ op: 'exchange', request: { job, command } })).ok, false);
  await f.progress(job, { kind: 'permit', seq: 3 });
  assert.equal((await f.egress({ op: 'spend', placeholder, model: turn.apiModel, seq: 3 })).allow, false);
  assert.equal(f.grant()?.spent, 0);
  f.restart();
  assert.equal((await f.egress({ op: 'check', placeholder })).allow, false);
  assert.equal((await f.egress({ op: 'spend', placeholder, model: turn.apiModel, seq: 3, images: [] })).allow, false);
  const posted = f.container.calls.posted.length;
  assert.deepEqual(await f.link({ op: 'exchange', request: { job, command: { kind: 'attach' } } }), { ok: false, reason: 'lost' });
  assert.equal(f.container.calls.posted.length, posted);
  assert.equal(f.container.calls.killed, 1);
  assert.equal(f.grant(), undefined);
});

test('replacement clears media authority even when it keeps the boot and reuses a call ID', async t => {
  const f = setup(t);
  const { job } = await f.started();
  await f.progress(job, { kind: 'poll' });
  await f.progress(job, { kind: 'result', seq: 2, output: 'receipt', images: [preview] });
  const next = await f.replaced(job);
  assert.equal(f.storage.media, false);
  f.restart();
  await f.progress(next.job, { kind: 'attach' });
  const spend = { op: 'spend' as const, placeholder: next.placeholder, model: turn.apiModel, seq: 1 };
  const digest = createHash('sha256').update(preview.bytes, 'base64').digest('hex');
  assert.equal((await f.egress({ ...spend, images: [{ callId: 'toolu_1', digests: [digest] }] })).allow, false);
  assert.equal((await f.egress(spend)).allow, true);
});

test('a batch requires every newly delivered result in order on the same unspent permit', async t => {
  const f = setup(t, async () => ({
    async execute(turn, permit) {
      await permit();
      for (const id of ['a', 'b']) {
        await turn.reads[0]!.callWithImages!({}, id);
        await permit();
      }
      return 'finished';
    },
    async stop() { return true; }, async erase() {},
  }));
  const { job, placeholder } = await f.started();
  for (const seq of [2, 4]) {
    assert.equal((await f.progress(job, { kind: 'poll' })).kind, 'read');
    await f.progress(job, { kind: 'result', output: 'receipt', seq, images: [preview] });
    assert.deepEqual(await f.progress(job, { kind: 'poll' }), { kind: 'model', seq: seq + 1 });
    await f.progress(job, { kind: 'permit', seq: seq + 1 });
  }
  const digest = createHash('sha256').update(preview.bytes, 'base64').digest('hex');
  const spend = (seq: number, ...ids: string[]) => f.egress({
    op: 'spend', placeholder, model: turn.apiModel, seq, images: ids.map(callId => ({ callId, digests: [digest] })),
  });
  assert.equal((await spend(3, 'a', 'b')).allow, false);
  for (const ids of [['a'], ['b'], ['b', 'a'], ['a', 'a']]) assert.equal((await spend(5, ...ids)).allow, false);
  assert.equal(f.grant()?.spent, 0);
  assert.equal((await spend(5, 'a', 'b')).allow, true);
  assert.equal((await spend(5, 'a', 'b')).allow, false);
  assert.equal(f.grant()?.spent, 1);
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
