import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { engineHost } from '../src/sandbox/native/engine-host.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import type { EngineLinkCall } from '../src/sandbox/native/engine-contract.ts';
import type { EngineTrace } from '../src/sandbox/native/engine-timing.ts';
import { setup, jobFor, turn, startCommand } from './fixtures/engine-container.ts';

function fixture(t: TestContext) {
  const f = setup(t);
  const held = new Set<string>();
  const events: string[] = [];
  f.deps.owner = () => ({
    async claim(ref, expiresAt) {
      assert.ok(!held.size || held.has(ref));
      held.add(ref);
      events.push('take');
      return { ok: true, expiresAt };
    },
    async release(ref) {
      assert.equal(f.container.api.running, false);
      assert.ok(held.delete(ref));
      events.push('release');
    },
  });
  const prepare = () => f.link({ op: 'prepare', turn, readyBy: f.clock.now + 15_000, engine: 'claude-code' });
  const claim = (job = jobFor()) => f.claimAndPermit({ op: 'claim', turn, request: { job, command: startCommand } });
  const release = (first = jobFor()) => f.link({ op: 'release', turn, first, opened: [first.submissionId] });
  const spend = (placeholder = f.container.launches.at(-1)!.placeholder) =>
    f.egress({ op: 'spend', placeholder, model: turn.apiModel });
  const phase = async () => (await f.deps.store.read()).phase;
  const wire = () => f.container.calls.posted.map(item => item.kind).filter(Boolean);
  function pauseProof() {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.container.state.verify = async () => { entered.resolve(); await resume.promise; };
    return { entered: entered.promise, resume: resume.resolve };
  }
  return { ...f, held, events, prepare, claim, release, spend, phase, wire, pauseProof };
}

for (const warm of [false, true]) {
  const path = warm ? 'parked' : 'cold';
  test(path + ' claim commits once before input, with a separate permit only after cold proof', async t => {
    const f = fixture(t);
    const traces: EngineTrace[] = [];
    t.mock.method(console, 'info', (trace: EngineTrace) => traces.push(trace));
    const calls: string[] = [];
    const host = engineHost(undefined, turn.turnJobId, { sandbox: {
      engineLink(call) { calls.push(call.op); return f.link(call); },
    } });
    if (warm) {
      assert.ok((await host.prepare(turn)).ok);
      const slot = await f.deps.store.read();
      assert.equal(slot.phase, 'parked');
      assert.equal('grant' in slot, false);
      assert.equal((await f.spend()).allow, false);
      assert.deepEqual(f.container.inputs, []);
      assert.doesNotMatch(JSON.stringify(f.container.calls.posted), /Order|Read only|lookup|member_owner|sonnet/);
    }
    const link = host.open(turn);
    const sync = f.storage.sync.bind(f.storage);
    let fenced = false;
    f.storage.sync = async () => {
      if (!fenced && f.grant()?.permittedSeq === 1) {
        fenced = true;
        assert.deepEqual(await f.spend(), { allow: false });
        assert.deepEqual(f.container.inputs, []);
      }
      await sync();
    };
    await link.exchange({ job: link.job, command: startCommand });
    if (!warm) {
      assert.equal(f.grant()?.permittedSeq, 0);
      assert.deepEqual(f.container.inputs, []);
      await link.exchange({ job: link.job, command: { kind: 'permit', seq: 1 } });
    }
    assert.ok(fenced);
    assert.deepEqual(f.container.inputs, [startCommand.turn.message]);
    assert.deepEqual(calls, warm ? ['prepare', 'claim'] : ['claim', 'exchange']);
    assert.deepEqual(f.wire(), warm ? ['prepare', 'probe', 'claim'] : ['prepare', 'claim']);
    assert.equal(f.grant()?.launches, 1);
    assert.deepEqual(await f.spend(), { allow: true, seq: 1 });
    assert.deepEqual(await f.spend(), { allow: false });
    assert.ok(await host.release());
    await setImmediate();
    const trace = traces.find(item => item.process === 'companion')!;
    assert.equal(trace.launchRef, link.job.submissionId);
    if (warm) {
      const prepared = trace.spans.find(span => span.phase === 'prepare_to_parked')!;
      assert.equal(prepared.startMs, 0);
      assert.ok(prepared.endMs >= trace.spans.find(span => span.phase === 'parked_verified')!.endMs);
      for (const phase of ['prepare_ingress', 'owner_promotion', 'idle_promotion', 'claim_encode']) assert.ok(trace.spans.some(span => span.phase === phase));
    }
    for (const name of ['prepare_requested', 'parked_verified', 'claim_received', 'claim_to_first_request']) {
      assert.ok(trace.spans.some(span => span.phase === name), name);
    }
  });

  test(path + ' launch limits survive two replacements and 32 spends', async t => {
    const f = fixture(t);
    if (warm) assert.ok((await f.prepare()).ok);
    f.container.state.holdTools = true;
    const first = await f.started();
    assert.ok((await f.spend()).allow);
    const second = await f.replaced(first.job);
    assert.ok((await f.spend()).allow);
    const third = await f.replaced(second.job);
    for (let i = 0; i < 31; i++) {
      if (i) await f.progress(third.job, { kind: 'permit', seq: 2 * i + 1 });
      assert.equal((await f.spend()).allow, i < 30);
    }
    assert.equal(f.grant()?.spent, 32);
    await f.progress(third.job, { kind: 'stop' });
    await f.progress(third.job, { kind: 'erase' });
    assert.deepEqual(await f.link({ op: 'claim', turn, replaces: third.job.submissionId,
      request: { job: jobFor(first.job.expiresAt), command: startCommand } }), { ok: false, reason: 'launch_limit' });
    assert.equal(f.container.launches.length, 3);
  });
}

test('a demand during boot wins before expiry and joins the single launch', async t => {
  const f = fixture(t);
  const pause = f.pauseProof();
  const preparing = f.prepare();
  await pause.entered;
  assert.equal(await f.phase(), 'preparing');
  f.clock.now += 14_999;
  const claim = f.claim();
  await setImmediate();
  assert.equal(await f.phase(), 'binding');
  assert.equal(f.grant()?.permittedSeq, 0);
  f.clock.now++;
  await f.alarm();
  assert.equal(f.container.calls.killed, 0);
  pause.resume();
  assert.ok((await preparing).ok);
  assert.ok((await claim).ok);
  assert.deepEqual(f.events, ['take', 'take']);
  assert.deepEqual(f.wire(), ['prepare', 'claim']);
  assert.equal(f.grant()?.launches, 1);
});

test('at expiry a racing claim waits for positive absence, charges the spare and starts cold', async t => {
  for (const alarmFirst of [true, false]) {
    const f = fixture(t);
    await f.prepare();
    const old = f.container.launches[0]!.placeholder;
    f.clock.now += 15_000;
    const destroy = f.container.api.destroy;
    const pending = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.container.api.destroy = async () => { pending.resolve(); await resume.promise; await destroy(); };
    const race = alarmFirst ? [f.alarm(), f.claim()] as const : [f.claim(), f.alarm()] as const;
    await pending.promise;
    assert.equal(await f.phase(), 'draining');
    assert.equal(f.container.calls.started.length, 1);
    assert.deepEqual(f.events, ['take']);
    resume.resolve();
    const results = await Promise.all(race);
    assert.ok(results[alarmFirst ? 1 : 0]?.ok);
    assert.equal(f.container.calls.killed, 1);
    assert.equal(f.container.calls.started.length, 2);
    assert.deepEqual(f.events, ['take', 'take']);
    assert.equal(f.grant()?.launches, 2);
    assert.deepEqual(await f.spend(old), { allow: false });
    assert.deepEqual(f.wire(), ['prepare', 'prepare', 'claim']);
  }
});

test('duplicate prepare never extends expiry, competing claims deliver once and later prepare is refused', async t => {
  const f = fixture(t);
  await Promise.all([f.prepare(), f.prepare()]);
  const deadline = f.storage.alarm;
  f.clock.now += 200;
  assert.ok((await f.prepare()).ok);
  assert.equal(f.storage.alarm, deadline);
  const jobs = [jobFor(), jobFor()];
  const results = await Promise.all(jobs.map(job => f.claim(job)));
  assert.equal(results.filter(r => r.ok).length, 1);
  const winner = jobs[results.findIndex(r => r.ok)]!;
  await f.claim(winner);
  assert.equal((await f.prepare()).ok, false);
  assert.deepEqual(f.container.inputs, [startCommand.turn.message]);
  assert.deepEqual(f.wire(), ['prepare', 'probe', 'claim']);
  assert.equal(f.container.calls.started.length, 1);
});

for (const phase of ['preparing', 'parked', 'binding', 'active']) {
  test('Stop fences ' + phase + ' before waiting for cleanup', async t => {
    const f = fixture(t);
    const first = jobFor();
    const pause = f.pauseProof();
    const demand = phase === 'binding' || phase === 'active';
    const operation = demand ? f.claim(first) : f.prepare();
    await pause.entered;
    if (phase === 'parked' || phase === 'active') { pause.resume(); await operation; }
    assert.equal(await f.phase(), phase);
    assert.ok((await f.release(first)).ok);
    assert.deepEqual(await f.spend(), { allow: false });
    pause.resume();
    await operation;
    await setImmediate();
    assert.equal(await f.phase(), 'retired');
    assert.equal(f.container.calls.killed, 1);
    assert.equal(f.held.size, 0);
    assert.equal((await f.claim(first)).ok, false);
    assert.equal(f.container.inputs.length, phase === 'active' ? 1 : 0);
  });
}

test('failed privilege proof sends no private bytes and destroys the instance', async t => {
  for (const warm of [false, true]) {
    const f = fixture(t);
    f.container.state.verify = async () => { throw new Error('unsafe'); };
    assert.equal((await (warm ? f.prepare() : f.claim())).ok, false);
    assert.equal(f.container.calls.killed, 1);
    assert.deepEqual(f.wire(), ['prepare']);
    assert.doesNotMatch(JSON.stringify(f.container.calls.posted), /Order|Read only|lookup|member_owner|sonnet/);
    assert.equal(f.held.size, 0);
    assert.equal(f.grant(), undefined);
    assert.deepEqual(f.container.inputs, []);
  }
});

test('alarm alone retires an abandoned spare after exactly 15 seconds and releases the owner', async t => {
  const f = fixture(t);
  await f.prepare();
  f.restart();
  assert.equal(f.storage.alarm, f.clock.now + 15_000);
  f.clock.now += 14_999;
  await f.alarm();
  assert.equal(f.held.size, 1);
  f.clock.now++;
  await f.alarm();
  await f.alarm();
  assert.equal(f.held.size, 0);
  assert.equal(f.container.calls.killed, 1);
  assert.equal(await f.phase(), 'cold');
  assert.equal((await f.prepare()).ok, false);
  f.restart();
  assert.ok((await f.claim()).ok);
  assert.equal(f.grant()?.launches, 2);
});

test('evicted pending states cannot replay input, and an unclaimed orphan must drain before adoption', async t => {
  for (const phase of ['preparing', 'parked', 'binding', 'active', 'draining']) {
    const f = fixture(t);
    const first = jobFor();
    const pause = f.pauseProof();
    const demand = phase === 'binding' || phase === 'active';
    const operation = demand ? f.claim(first) : f.prepare();
    await pause.entered;
    if (phase !== 'preparing' && phase !== 'binding') { pause.resume(); await operation; }
    if (phase === 'draining') {
      f.clock.now += 15_000;
      const destroy = f.container.api.destroy;
      f.container.api.destroy = async () => {};
      await f.alarm();
      f.container.api.destroy = destroy;
    }
    assert.equal(await f.phase(), phase);
    f.restart();
    assert.deepEqual(await f.spend(), { allow: false });
    if (phase === 'binding' || phase === 'preparing') {
      f.clock.now = f.storage.alarm!;
      await f.alarm();
      pause.resume();
      await operation;
      assert.deepEqual(f.container.inputs, []);
    }
    const result = await f.claim(first);
    assert.equal(result.ok, phase !== 'binding');
    assert.equal(f.container.inputs.length, phase === 'binding' ? 0 : 1);
    assert.equal(f.container.calls.started.length, demand ? 1 : 2);
  }
});

for (const warm of [false, true]) test('no early POST reaches the credential or upstream during ' +
    (warm ? 'boot and parking' : 'cold verification'), async t => {
  const f = fixture(t);
  const pause = f.pauseProof();
  const pending = warm ? f.prepare() : f.claim();
  await pause.entered;
  const placeholder = f.container.launches[0]!.placeholder;
  const request = JSON.parse(readFileSync(new URL('./fixtures/claude-code/h0-messages-request.json', import.meta.url), 'utf8'));
  let reads = 0;
  let forwards = 0;
  const send = engineOutbound({ now: Date.now, fetch: async () => { forwards++; return new Response(null); } });
  const post = () => send(new Request('https://api.anthropic.com/v1/messages?beta=true', {
    method: 'POST', headers: { ...request.headers, authorization: 'Bearer ' + placeholder }, body: JSON.stringify(request.body),
  }), {
    CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000), CHICKPEA_TENANCY: 'standalone',
    ENGINE: { idFromString: (id: string) => id, get: () => ({ engineEgress: f.egress }) },
    get NATIVE_ENGINE_CLAUDE_TOKEN() { reads++; return 'fixture'; },
  }, { containerId: 'a'.repeat(64) });
  assert.equal((await post()).status, 520);
  assert.equal(reads + forwards, 0);
  pause.resume();
  assert.ok((await pending).ok);
  if (warm) {
    assert.equal((await post()).status, 520);
    assert.equal(reads + forwards, 0);
    assert.ok((await f.claim()).ok);
  }
  assert.equal((await post()).status, 200);
  assert.equal(reads, 1);
  assert.equal(forwards, 1);
});

test('unknown and mismatched engines never reserve or start', async t => {
  const f = fixture(t);
  for (const engine of ['codex', 'unknown', 'constructor']) {
    assert.equal((await f.link({ op: 'prepare', turn, engine, readyBy: f.clock.now + 15_000 } as EngineLinkCall)).ok, false);
    assert.equal((await f.claim({ ...jobFor(), harness: engine })).ok, false);
  }
  assert.deepEqual(f.events, []);
  assert.equal(f.container.calls.started.length, 0);
});

test('an eviction between permit commit and claim delivery cannot revive credit on an empty daemon', async t => {
  const f = fixture(t);
  await f.prepare();
  const job = jobFor();
  const committed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const sync = f.storage.sync.bind(f.storage);
  f.storage.sync = async () => {
    await sync();
    if (await f.phase() === 'active') { committed.resolve(); await resume.promise; }
  };
  const claim = f.claim(job);
  await committed.promise;
  f.restart();
  assert.equal((await f.claim(job)).ok, false);
  assert.deepEqual(await f.spend(), { allow: false });
  resume.resolve();
  assert.equal((await claim).ok, false);
  assert.equal(f.container.calls.killed, 1);
  assert.deepEqual(f.container.inputs, []);
});

test('Stop interrupts the binding before a queued exchange can release any input', async t => {
  const f = fixture(t);
  const pause = f.pauseProof();
  const job = jobFor();
  const collecting = Promise.withResolvers<void>();
  f.container.state.beforeFetch = async body => {
    if (JSON.parse(body).kind === 'prepare') collecting.resolve();
  };
  const claim = f.claim(job);
  await Promise.all([pause.entered, collecting.promise]);
  const stopped = f.link({ op: 'exchange', request: { job, command: { kind: 'stop' } } });
  await setImmediate();
  assert.equal(await f.phase(), 'closing');
  pause.resume();
  await stopped;
  assert.equal((await claim).ok, false);
  assert.deepEqual(f.container.inputs, []);
  assert.equal(f.held.size, 0);
});

test('a slow upload cannot spend the next step’s permit', async t => {
  const f = fixture(t);
  f.container.state.holdTools = true;
  const { job, placeholder } = await f.started();
  const check = await f.egress({ op: 'check', placeholder });
  assert.ok(check.allow);
  await f.progress(job, { kind: 'permit', seq: 3 });
  assert.deepEqual(await f.egress({ op: 'spend', placeholder, model: turn.apiModel, seq: check.seq }), { allow: false });
  assert.deepEqual(await f.spend(), { allow: true, seq: 3 });
});

test('a failed destroy blocks the cold fallback even when the container claims it stopped', async t => {
  const f = fixture(t);
  await f.prepare();
  f.clock.now += 15_000;
  const inspect = f.container.api.inspect;
  const old = await inspect();
  f.container.api.inspect = async () => old;
  assert.deepEqual(await f.claim(), { ok: false, reason: 'busy' });
  assert.deepEqual(f.events, ['take']);
  assert.equal(f.container.calls.started.length, 1);
  assert.equal(await f.phase(), 'draining');
  f.container.api.inspect = inspect;
  f.restart();
  f.clock.now += 5_000;
  await f.alarm();
  const second = await f.started();
  const third = await f.replaced(second.job);
  assert.equal(f.grant()?.launches, 3);
  assert.deepEqual(await f.link({ op: 'claim', turn, replaces: third.job.submissionId,
    request: { job: jobFor(third.job.expiresAt), command: startCommand } }), { ok: false, reason: 'launch_limit' });
});

test('a slow SDK claim returns acceptance before initialization and releases input exactly once', { timeout: 3000 }, async t => {
  const f = fixture(t);
  await f.prepare();
  const initialized = Promise.withResolvers<void>();
  f.container.state.initialize = () => initialized.promise;
  try {
    const begin = Date.now();
    const first = jobFor();
    assert.ok((await f.claim(first)).ok);
    assert.ok(Date.now() - begin < 500);
    assert.equal(f.grant()!.permittedSeq, 1);
    assert.deepEqual(f.container.inputs, []);
    initialized.resolve();
    assert.equal((await f.progress(first, { kind: 'poll' })).kind, 'read');
    assert.deepEqual(f.container.inputs, [startCommand.turn.message]);
  } finally { initialized.resolve(); }
});

test('a dropped claim acknowledgement recovers the exact session without a second input', async t => {
  const f = fixture(t);
  const port = f.container.api.getTcpPort;
  f.container.api.getTcpPort = number => ({ async fetch(request) {
    const response = await port(number).fetch(request);
    if (f.container.calls.posted.at(-1)?.kind === 'claim') throw new Error('lost acknowledgement');
    return response;
  } });
  assert.ok((await f.claim()).ok);
  assert.equal(f.wire().filter(kind => kind === 'claim').length, 1);
  assert.deepEqual(f.container.inputs, [startCommand.turn.message]);
});

test('a delayed cold claim before collection beats alarm jitter without resetting the charge', async t => {
  const f = fixture(t);
  await f.prepare();
  f.clock.now += 15_000;
  await f.alarm();
  await f.deps.store.change(record => {
    assert.equal(record.slot.phase, 'cold');
    record.slot.collectAt = f.clock.now - 1; // A shorter legacy collection bound.
  });
  assert.ok((await f.claim()).ok);
  assert.equal(f.grant()?.launches, 2);
});

test('a claim joining a slow boot has separate image and proof windows and no inline permit', async t => {
  const f = fixture(t);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let probes = 0;
  const inspect = f.container.api.inspect;
  f.container.api.inspect = async () => {
    const info = await inspect();
    if (!info || probes++ > 0) return info;
    started.resolve();
    await resume.promise;
    return { ...info, image: '' };
  };
  const preparing = f.prepare();
  await started.promise;
  f.clock.now += 14_000;
  const job = jobFor(f.clock.now + 300_000);
  const opening = f.link({ op: 'claim', turn, request: { job, command: startCommand } });
  await setImmediate();
  f.clock.now += 6000;
  f.container.state.verify = async () => { f.clock.now += 12_000; };
  resume.resolve();
  assert.ok((await preparing).ok);
  const result = await opening;
  assert.ok(result.ok);
  assert.equal(result.found, 'booting');
  assert.equal(f.grant()?.permittedSeq, 0);
  assert.deepEqual(f.container.inputs, []);
  await f.progress(job, { kind: 'permit', seq: 1 });
  assert.equal(f.container.calls.started.length, 1);
  assert.equal(f.container.inputs.length, 1);
});

test('a failed joined proof drains and allows just one charged cold fallback', async t => {
  const f = fixture(t);
  const paused = f.pauseProof();
  const verify = f.container.state.verify;
  f.container.state.verify = async () => {
    await verify();
    f.container.state.verify = async () => {};
    throw new Error('bad proof');
  };
  const preparing = f.prepare();
  await paused.entered;
  const opening = f.claim();
  await setImmediate();
  paused.resume();
  assert.equal((await preparing).ok, false);
  assert.ok((await opening).ok);
  assert.equal(f.container.calls.killed, 1);
  assert.equal(f.grant()?.launches, 2);
  assert.deepEqual(f.container.inputs, [startCommand.turn.message]);
});

test('relaunch and restore both wait for fresh permit one after proof', async t => {
  const f = fixture(t);
  let { job } = await f.started();
  for (const restore of [[], [{ name: 'lookup', args: {}, callId: 'first', output: 'ok' }]]) {
    await f.progress(job, { kind: 'stop' });
    await f.progress(job, { kind: 'erase' });
    const count = f.container.inputs.length;
    const replaces = job.submissionId;
    job = jobFor(job.expiresAt);
    const call = { op: 'claim' as const, turn, request: { job, command: startCommand }, replaces, restore };
    for (let i = 0; i < 2; i++) {
      const result = await f.link(call);
      assert.ok(result.ok);
      assert.deepEqual(result.reply, { job, progress: { kind: 'model', seq: 1 } });
      assert.equal(f.grant()?.permittedSeq, 0);
      assert.equal(f.container.inputs.length, count);
      assert.equal((await f.spend()).allow, false);
    }
    await f.progress(job, { kind: 'permit', seq: 1 });
    assert.equal(f.container.inputs.length, count + 1);
  }
});

test('a long host tool fits the claimed inactivity limit while an unused spare stays short', async t => {
  const f = fixture(t);
  await f.prepare();
  assert.ok(f.container.calls.timeout <= 30_000);
  const job = jobFor(f.clock.now + 600_000);
  assert.ok((await f.claim(job)).ok);
  assert.ok(f.container.calls.timeout >= 605_000);
  assert.equal((await f.progress(job, { kind: 'poll' })).kind, 'read');
  f.clock.now += 310_000;
  if (f.container.calls.timeout <= 310_000) f.container.state.running = false;
  assert.equal((await f.progress(job, { kind: 'result', seq: 2, output: 'done' })).kind, 'running');
});

test('terminal Stop outlasts an early discard and retires a drifted spare by job', async t => {
  for (const prepared of [false, true]) {
    const f = fixture(t);
    const first = jobFor();
    if (prepared) await f.prepare();
    else await f.link({ op: 'release', turn, first, opened: [first.submissionId], unclaimedOnly: true });
    const drifted = { ...turn, agentId: 'replacement' };
    assert.ok((await f.link({ op: 'release', turn: drifted, first, opened: [first.submissionId] })).ok);
    await setImmediate();
    f.clock.now += 15_001;
    await f.alarm();
    assert.equal(await f.phase(), 'retired');
    assert.ok(f.storage.alarm! >= first.expiresAt + 60_000);
    assert.equal((await f.claim(first)).ok, false);
  }
});

test('Stop and destroy interrupt an outstanding poll without waiting for its timeout', { timeout: 3000 }, async t => {
  for (const release of [false, true]) {
    const f = fixture(t);
    const { job } = await f.started();
    const entered = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    f.container.state.beforeFetch = async body => {
      if (JSON.parse(body).request?.command.kind === 'poll') {
        entered.resolve();
        await blocked.promise;
      }
    };
    const poll = f.link({ op: 'exchange', request: { job, command: { kind: 'poll' } } });
    await entered.promise;
    const began = Date.now();
    try {
      if (release) await f.release(job);
      else assert.equal((await f.progress(job, { kind: 'stop' })).kind, 'stopped');
      assert.equal((await poll).ok, false);
      await setImmediate();
      if (release) assert.equal(f.container.calls.killed, 1);
      assert.ok(Date.now() - began < 500);
    } finally { blocked.resolve(); }
  }
});

test('eviction admits usage for a spent request only and holds its read for final usage', async t => {
  const f = fixture(t);
  const { job, placeholder } = await f.started();
  assert.ok((await f.spend()).allow);
  f.restart();
  const usage = { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 };
  const report = { seq: 1, state: 'started' as const, responseId: 'msg', usage };
  assert.equal((await f.egress({ op: 'check', placeholder })).allow, false);
  assert.equal((await f.egress({ op: 'report', placeholder, report: { ...report, seq: 2 } })).allow, false);
  assert.ok((await f.egress({ op: 'report', placeholder, report })).allow);
  const reading = f.progress(job, { kind: 'poll' });
  await setImmediate();
  assert.equal(await Promise.race([reading, 'held']), 'held');
  const final = { ...report, state: 'final' as const, usage: { ...usage, output: 20 } };
  assert.ok((await f.egress({ op: 'report', placeholder, report: final })).allow);
  assert.equal((await reading).kind, 'read');
  const replay = await f.link({ op: 'claim', turn, request: { job, command: startCommand } });
  assert.ok(replay.ok);
  assert.deepEqual(replay.report, final);
  assert.equal((await f.progress(job, { kind: 'poll' })).kind, 'read');
});

test('slow proof returns a receipt and observation never runs a second preparation', async t => {
  const f = fixture(t);
  const pause = f.pauseProof();
  const prepared = f.prepare();
  await pause.entered;
  const observed = Promise.withResolvers<void>();
  f.container.state.beforeFetch = async body => {
    if (JSON.parse(body).kind === 'observe') observed.resolve();
  };
  try {
    await Promise.race([observed.promise, new Promise<void>(resolve => setTimeout(resolve, 500))]);
    assert.ok(f.wire().includes('observe'));
  } finally { pause.resume(); }
  assert.ok((await prepared).ok);
  assert.equal(f.container.launches.length, 1);
  assert.equal(await f.phase(), 'parked');
});

test('a failed reservation write returns capacity before starting any container', async t => {
  const f = fixture(t);
  t.mock.method(f.deps.store, 'change', async () => { throw new Error('write failed'); });
  assert.equal((await f.prepare()).ok, false);
  assert.deepEqual(f.events, ['take', 'release']);
  assert.equal(f.container.calls.started.length, 0);
});

test('Stop while owner RPC is pending prevents a second acquisition attempt', async t => {
  const f = fixture(t);
  let attempts = 0;
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<never>();
  f.deps.owner = () => ({
    async claim() { attempts++; started.resolve(); return response.promise; },
    async release() {},
  });
  const preparing = f.prepare();
  await started.promise;
  await f.release();
  response.reject(new Error('unreachable'));
  assert.equal((await preparing).ok, false);
  assert.equal(attempts, 1);
  assert.equal(await f.phase(), 'retired');
});

test('a hung daemon fetch observes the request deadline and cannot supply late proof', async t => {
  const f = fixture(t);
  const blocked = Promise.withResolvers<void>();
  f.container.state.beforeFetch = async body => {
    if (JSON.parse(body).kind === 'prepare') await blocked.promise;
  };
  const timeout = setTimeout(blocked.resolve, 500);
  try {
    const started = Date.now();
    assert.equal((await f.claim(jobFor(f.clock.now + 80))).ok, false);
    assert.ok(Date.now() - started < 400);
    assert.equal(f.container.inputs.length, 0);
    assert.equal(f.container.calls.killed, 1);
  } finally { clearTimeout(timeout); blocked.resolve(); }
});

test('a claim queued behind owner acquisition waits for permit one after proof', async t => {
  const f = fixture(t);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const owner = f.deps.owner('');
  f.deps.owner = () => ({ ...owner, async claim(...args) {
    entered.resolve();
    await resume.promise;
    return owner.claim(...args);
  } });
  const preparing = f.prepare();
  await entered.promise;
  const job = jobFor();
  const opening = f.link({ op: 'claim', turn, request: { job, command: startCommand } });
  await setImmediate();
  assert.equal(await f.phase(), 'absent');
  resume.resolve();
  assert.ok((await preparing).ok);
  const result = await opening;
  assert.ok(result.ok);
  assert.equal(f.grant()?.permittedSeq, 0);
  assert.deepEqual(f.container.inputs, []);
  assert.deepEqual(f.wire(), ['prepare', 'probe']);
  assert.equal((await f.spend()).allow, false);
  await f.progress(job, { kind: 'permit', seq: 1 });
  assert.deepEqual(f.container.inputs, [startCommand.turn.message]);
});

test('a short owner extension refuses a parked claim before permit or input', async t => {
  const f = fixture(t);
  await f.prepare();
  const owner = f.deps.owner('');
  f.deps.owner = () => ({ ...owner, async claim(_, expiresAt) { return { ok: true, expiresAt: expiresAt - 1 }; } });
  assert.equal((await f.claim()).ok, false);
  assert.deepEqual(f.container.inputs, []);
  assert.deepEqual(f.wire(), ['prepare', 'probe']);
  assert.equal((await f.spend()).allow, false);
  assert.deepEqual(f.events, ['take', 'release']);
});

test('a drained spare charges delayed demand until the deployment cutoff and clears there', async t => {
  for (const claim of [false, true]) {
    const f = fixture(t);
    await f.prepare();
    f.clock.now += 15_000;
    await f.alarm();
    assert.equal(f.storage.alarm, f.deps.until);
    f.clock.now = f.deps.until - 1000;
    await f.alarm();
    assert.equal(await f.phase(), 'cold');
    if (claim) {
      assert.ok((await f.claim(jobFor(f.clock.now + 600_000))).ok);
      assert.equal(f.grant()?.launches, 2);
    } else {
      f.clock.now = f.deps.until;
      await f.alarm();
      assert.equal(f.storage.value, undefined);
      assert.equal(f.storage.alarm, null);
      assert.equal((await f.claim(jobFor(f.clock.now + 600_000))).ok, false);
    }
  }
});

test('Stop during a speculative drain releases the seat even with a waiting demand', async t => {
  const f = fixture(t);
  await f.prepare();
  const job = jobFor();
  const destroy = f.container.api.destroy;
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.container.api.destroy = async () => { entered.resolve(); await resume.promise; await destroy(); };
  f.clock.now += 15_000;
  const demand = f.claim(job);
  await entered.promise;
  assert.ok((await f.release(job)).ok);
  resume.resolve();
  assert.equal((await demand).ok, false);
  assert.equal(await f.phase(), 'retired');
  assert.deepEqual(f.events, ['take', 'release']);
  assert.deepEqual(f.container.inputs, []);
});

test('Stop interrupts a read waiting for final usage', { timeout: 1500 }, async t => {
  const f = fixture(t);
  const { job } = await f.started();
  assert.ok((await f.spend()).allow);
  const reading = f.link({ op: 'exchange', request: { job, command: { kind: 'poll' } } });
  await setImmediate();
  assert.equal(await Promise.race([reading, 'held']), 'held');
  assert.equal((await f.progress(job, { kind: 'stop' })).kind, 'stopped');
  assert.equal((await reading).ok, false);
});
