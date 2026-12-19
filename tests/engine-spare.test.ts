import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { prepareExecution } from '../src/sandbox/native/daemon.ts';
import { engineOwnerId, engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import { type EngineRecord, type Prepare } from '../src/sandbox/native/engine-contract.ts';
import { QUIET, slotName, type Pool } from '../src/sandbox/native/engine-pool.ts';
import { fixtureLauncher } from './fixtures/claude-code/launcher.ts';
import { setup, jobFor, startCommand, turn } from './fixtures/engine-container.ts';
import { EngineMemory } from './fixtures/engine-storage.ts';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'cloudflare:workers') return next(specifier, context);
    const source = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' +
      'export class WorkerEntrypoint extends DurableObject {}';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
});
const { EngineOwner, EngineOutbound, NativeEngine } = await import('../src/sandbox/native/engine-worker.ts').finally(() => hooks.deregister());

const payer = engineOwnerId(turn.ownerMembershipId);
const id = (name: string) => createHash('sha256').update(name).digest('hex');
function lane(t: TestContext, execution?: Parameters<typeof setup>[1]) {
  const logs = t.mock.method(console, 'info', () => {});
  const storage = new EngineMemory();
  const tasks: Promise<unknown>[] = [];
  const waitUntil = (task: Promise<unknown>) => tasks.push(task);
  async function settle() { while (tasks.length) await Promise.all(tasks.splice(0)); }
  let tail = Promise.resolve();
  const ctx = {
    storage, waitUntil, id: payer,
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const result = tail.then(fn);
      tail = result.then(() => {}, () => {});
      return result;
    },
  };
  const fixtures = new Map<string, ReturnType<typeof setup>>();
  const engines = new Map<string, InstanceType<typeof NativeEngine>>();
  const env = {
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 3_600_000),
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([
      { agentId: turn.agentId, ownerMembershipId: turn.ownerMembershipId, engine: 'claude-code' },
      { agentId: 'agent_b', ownerMembershipId: turn.ownerMembershipId, engine: 'codex' },
    ]),
    get NATIVE_ENGINE_CODEX_AUTH(): string { throw new Error('Unexpected credential access'); },
    get NATIVE_ENGINE_CLAUDE_TOKEN(): string { throw new Error('Unexpected credential access'); },
    ENGINE_OWNER: { idFromName: (name: string) => name, getByName: (name: string) => { assert.equal(name, payer); return owner; } },
    ENGINE: { idFromName: id, idFromString: (s: string) => s, getByName: engine, get: (key: string) => engines.get(key)! },
  };
  let owner = new EngineOwner(ctx as never, env);
  function engine(name: string): InstanceType<typeof NativeEngine> {
    const key = id(name);
    if (!engines.has(key)) {
      if (!fixtures.has(name)) {
        fixtures.set(name, setup(t, name.startsWith('spare/') ? execution : undefined));
        if (name.startsWith('spare/')) execution = undefined;
      }
      const f = fixtures.get(name)!;
      const context = {
        id: key, storage: f.storage, container: f.container.api, waitUntil,
        blockConcurrencyWhile(fn: () => Promise<void>) { waitUntil(fn()); },
        exports: { EngineOutbound: ({ props }: { props: unknown }) => Reflect.construct(EngineOutbound, [{ props }, env]) },
      };
      engines.set(key, new NativeEngine(context as never, env as never));
    }
    return engines.get(key)!;
  }
  function job(key: string) {
    const ref = engineSandboxId(key);
    const first = { ...jobFor(), hostId: ref };
    const prepare: Prepare = { op: 'prepare', turn: { ...turn, turnJobId: key }, engine: 'claude-code', readyBy: Date.now() + 15_000 };
    return {
      first, ref, prepare, start: () => engine(ref).engineLink(prepare),
      claim: () => engine(ref).engineLink({ op: 'claim', turn: prepare.turn, request: { job: first, command: startCommand } }),
      release: () => engine(ref).engineLink({ op: 'release', turn: prepare.turn, first, opened: [first.submissionId] }),
    };
  }
  function pool() { return (storage.value as { pool: Pool })?.pool; }
  function spare() { return slotName(pool().slots[0]!.ticket); }
  return { logs, settle, fixtures, engine, storage, job, pool, spare, get owner() { return owner; },
    restart(name: string) { engines.delete(id(name)); owner = new EngineOwner(ctx as never, env); } };
}

test('miss promotes, hit skips promotion, bare outbound and forged bindings fail, replay cannot reroute', async t => {
  const l = lane(t);
  const calls = t.mock.method(l.owner, 'claim');
  const a = l.job('a');
  assert.ok((await a.start()).ok);
  await l.settle();
  assert.ok((await a.claim()).ok);
  assert.equal(calls.mock.callCount(), 2);
  const name = l.spare();
  const slot = l.fixtures.get(name)!;
  const stub = l.engine(name);
  assert.equal(slot.storage.value, undefined);
  const placeholder = slot.container.launches[0]!.placeholder;
  assert.deepEqual(await stub.engineEgress({ op: 'check', placeholder }), { allow: false });
  assert.deepEqual(await stub.engineEgress({ op: 'spend', placeholder, seq: 1, model: turn.apiModel }), { allow: false });
  const handler = slot.container.calls.https[0] as unknown as InstanceType<typeof EngineOutbound>;
  const headers = { authorization: 'Bearer ' + placeholder };
  assert.equal((await handler.fetch(new Request('https://api.anthropic.com/api/settings', { headers }))).status, 404);
  for (const h of [{}, headers]) {
    const request = new Request('https://api.anthropic.com/v1/messages', { method: 'POST', headers: h, body: '{}' });
    assert.equal((await handler.fetch(request)).status, 520);
  }
  const b = l.job('b');
  const fake = { ticket: l.pool().slots[0]!.ticket, ref: b.ref, readyBy: b.prepare.readyBy, expiresAt: Date.now() + 660_000 };
  assert.equal((await stub.spare({ op: 'forward', binding: fake, prepare: b.prepare, call: b.prepare })).ok, false);
  assert.ok((await b.start()).ok);
  assert.ok((await b.start()).ok);
  assert.equal(l.pool().bindings.size, 1);
  assert.equal((await l.owner.pop(payer, b.ref, 'claude-code', b.prepare.readyBy))?.ticket.id, fake.ticket.id);
  assert.equal(l.fixtures.get(b.ref)!.container.calls.started.length, 0);
  assert.ok((await b.claim()).ok);
  assert.equal(calls.mock.callCount(), 2);
  assert.equal(slot.container.calls.started.length, 1);
  assert.equal(slot.grant()!.permittedSeq, 1);
  l.restart(b.ref);
  assert.ok((await b.claim()).ok);
  assert.equal(slot.container.calls.posted.filter(c => c.kind === 'claim').length, 1);
  for (const job of [a, b]) assert.ok((await job.release()).ok);
  await l.settle();
  assert.equal(slot.container.calls.killed, 1);
  const spans = l.logs.mock.calls.flatMap(call => call.arguments[0]?.spans ?? []);
  for (const phase of ['spare_hit', 'spare_miss', 'owner_promotion']) assert.equal(spans.filter(s => s.phase === phase).length, 1);
  for (const phase of ['spare_bind', 'spare_refill']) assert.ok(spans.some(s => s.phase === phase && s.outcome === 'ok'));
  assert.ok(spans.some(s => s.phase === 'container_start' && s.instance === 'standard-1'));
  assert.ok((await b.release()).ok);
  assert.equal((await b.claim()).ok, false);
});

test('discard destroys a bound spare, lost pop reply recovers the one binding, quiet alarm removes supply', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const l = lane(t);
  const a = l.job('first');
  await a.start();
  await a.release();
  await l.settle();
  const slot = l.fixtures.get(l.spare())!;
  const b = l.job('second');
  const pop = l.owner.pop.bind(l.owner);
  t.mock.method(l.owner, 'pop', async (...args: Parameters<typeof pop>) => { await pop(...args); throw new Error('lost'); });
  assert.equal((await b.start()).ok, false);
  l.restart(b.ref);
  assert.ok((await b.start()).ok);
  assert.ok((await b.release()).ok);
  await l.settle();
  assert.equal(slot.container.calls.killed, 1);
  assert.equal(slot.container.inputs.length, 0);
  const spare = l.fixtures.get(l.spare())!;
  t.mock.timers.tick(QUIET);
  await l.owner.alarm();
  await l.settle();
  assert.equal(spare.container.calls.killed, 1);
  assert.equal(l.pool().slots.length, 0);
  await l.owner.alarm();
  await l.settle();
  assert.equal(spare.container.calls.killed, 1);
});

test('a fourth real turn preempts a blank only after confirmed destruction', async t => {
  const l = lane(t);
  const a = l.job('first');
  await a.start();
  await l.settle();
  const blank = l.fixtures.get(l.spare())!;
  for (const key of ['second', 'third', 'fourth']) assert.ok((await l.job(key).claim()).ok);
  await l.settle();
  assert.equal(blank.container.calls.killed, 1);
  assert.equal(l.pool().slots.length, 0);
  assert.deepEqual(await l.job('fifth').claim(), { ok: false, reason: 'capacity' });
});

test('seeded pop, replay, eviction, loss, expiry, demand and release retain unique seats', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const l = lane(t);
  const seen = new Map<string, string>();
  const reverse = new Map<string, string>();
  let seed = 0x5eed02;
  const random = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  const jobs = Array.from({ length: 45 }, (_, i) => l.job(String(i)));
  for (let step = 0; step < 320; step++) {
    const job = jobs[random(jobs.length)]!;
    if (!l.fixtures.has(job.ref)) job.prepare.readyBy = Date.now() + 15_000;
    switch (random(7)) {
      case 0: case 1: await job.start(); break;
      case 2: await job.release(); break;
      case 3: {
        const slot = l.pool()?.slots[0];
        if (slot && step % 2) l.restart(slotName(slot.ticket));
        l.restart(job.ref);
        break;
      }
      case 4: await job.claim(); break;
      case 5: t.mock.timers.tick(1000); break;
      case 6: await l.owner.alarm(); break;
    }
    await l.settle();
    for (const [name, f] of l.fixtures) {
      if (f.storage.alarm && f.storage.alarm <= Date.now()) await l.engine(name).alarm();
      if (name.startsWith('spare/') && !f.storage.value && f.container.api.running) {
        const placeholder = f.container.launches[0]!.placeholder;
        assert.equal((await l.engine(name).engineEgress({ op: 'spend', placeholder, seq: 1, model: turn.apiModel })).allow, false);
      }
    }
    await l.settle();
    assert.ok([...l.fixtures.values()].filter(f => f.container.api.running).length <= 4);
    const held = l.storage.value as { held?: Map<string, unknown> } | undefined;
    assert.ok((held?.held?.size ?? 0) + (l.pool()?.slots.length ?? 0) <= 4);
    for (const [ref, bound] of l.pool()?.bindings ?? []) {
      const slot = bound.ticket.id;
      assert.equal(seen.get(ref) ?? slot, slot);
      assert.equal(reverse.get(slot) ?? ref, ref);
      seen.set(ref, slot);
      reverse.set(slot, ref);
    }
  }
  assert.ok(seen.size > 0);
});

test('SDK loopback proof sends its first request after the parked blank is bound and permit one is synced', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'engine-spare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, 'claude');
  const fake = join(import.meta.dirname, 'fixtures/claude-code/fake-cli.mjs');
  writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${fake}' observe '${dir}/report' "$@"\n`, { mode: 0o755 });
  const request = Promise.withResolvers<number>();
  let count = 0;
  const server = createServer(async (req, res) => {
    const at = performance.now();
    count++;
    const body = await json(req) as { placeholder: string; model: string };
    const record = (fixture.storage.value as EngineRecord).slot;
    assert.ok(fixture.storage.synced && record.phase === 'active' && record.grant.permittedSeq === 1);
    const arrival = await l.engine(name).engineEgress({ op: 'check', placeholder: body.placeholder });
    assert.ok(arrival.allow && arrival.seq === 1);
    const spend = await l.engine(name).engineEgress({ op: 'spend', seq: arrival.seq, ...body });
    assert.ok(spend.allow && fixture.storage.synced);
    request.resolve(at);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const fixtureMessagesUrl = 'http://127.0.0.1:' + address.port;
  const l = lane(t, (launch, entry) => prepareExecution({
    ...launch, ...fixtureLauncher, binary, fixtureMessagesUrl, home: join(dir, 'home'), sweep: () => true,
    uid: process.getuid!(), gid: process.getgid!(), caFile: '/etc/ssl/cert.pem',
  }, entry));
  const a = l.job('seed');
  await a.start();
  await l.settle();
  const name = l.spare();
  const fixture = l.fixtures.get(name)!;
  assert.equal(l.pool().slots[0]!.phase, 'parked');
  assert.equal(count, 0);
  const b = l.job('sdk');
  const start = performance.now();
  assert.ok((await b.start()).ok);
  const bound = performance.now();
  assert.equal(count, 0);
  assert.ok((await b.claim()).ok);
  const at = await Promise.race([request.promise, wait(5000, 0, { ref: false })]);
  assert.ok(at > bound);
  assert.equal(count, 1);
  t.diagnostic(JSON.stringify({ bindMs: bound - start, bindToRequestMs: at - start, afterBindMs: at - bound }));
  await b.release();
  await a.release();
  await l.settle();
});

test('a miss during refill raises the target until the burst expires, wrong engine never pops', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const l = lane(t);
  const gate = Promise.withResolvers<void>();
  const inspect = l.owner.inspectSlot.bind(l.owner);
  t.mock.method(l.owner, 'inspectSlot', async (...args: Parameters<typeof inspect>) => {
    await gate.promise;
    return inspect(...args);
  });
  const pop = (key: string, engine: 'claude-code' | 'codex' = 'claude-code') =>
    l.owner.pop(payer, engineSandboxId(key), engine, Date.now() + 15_000);
  assert.equal(await pop('one'), null);
  assert.equal(await pop('two'), null);
  assert.equal(l.pool().slots.length, 2);
  gate.resolve();
  await l.settle();
  assert.ok(l.pool().slots.every(slot => slot.phase === 'parked'));
  t.mock.timers.tick(60_000);
  assert.ok(await pop('three'));
  await l.settle();
  assert.equal(l.pool().slots.length, 2);
  t.mock.timers.tick(QUIET - 60_000);
  await l.owner.alarm();
  await l.settle();
  assert.equal(l.pool().slots.length, 1);
  assert.equal(await pop('other', 'codex'), null);
  await l.settle();
  assert.equal(l.pool().bindings.has(engineSandboxId('other')), false);
  assert.throws(() => l.owner.pop(engineOwnerId('different'), engineSandboxId('other'), 'codex', Date.now() + 5000));
});

test('alarms remove orphan containers and replace missing or evicted blanks without trusting stale proof', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const l = lane(t);
  await l.job('seed').start();
  await l.settle();
  const lost = l.spare();
  l.fixtures.get(lost)!.container.state.running = false;
  t.mock.timers.tick(30_000);
  await l.owner.alarm();
  await l.settle();
  const replacement = l.spare();
  assert.notEqual(replacement, lost);
  l.restart(replacement);
  await l.engine(replacement).alarm();
  await l.settle();
  assert.equal(l.fixtures.get(replacement)!.container.api.running, false);
  t.mock.timers.tick(30_000);
  await l.owner.alarm();
  await l.settle();
  const orphan = l.spare();
  assert.notEqual(orphan, replacement);
  await l.storage.deleteAll();
  await l.engine(orphan).alarm();
  await l.engine(orphan).alarm();
  assert.equal(l.fixtures.get(orphan)!.container.calls.killed, 1);
});

test('failure to destroy a blank keeps its capacity until an alarm confirms absence', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const l = lane(t);
  await l.job('first').start();
  await l.settle();
  const blank = l.fixtures.get(l.spare())!;
  await l.job('second').claim();
  await l.job('third').claim();
  const destroy = blank.container.api.destroy;
  blank.container.api.destroy = async () => {};
  assert.deepEqual(await l.job('fourth').claim(), { ok: false, reason: 'capacity' });
  assert.equal(l.pool().slots[0]!.phase, 'dropping');
  blank.container.api.destroy = destroy;
  t.mock.timers.tick(5000);
  await l.owner.alarm();
  await l.settle();
  assert.equal(blank.container.calls.killed, 1);
  assert.ok((await l.job('fourth').claim()).ok);
  assert.equal([...l.fixtures.values()].filter(f => f.container.api.running).length, 4);
});

test('a real turn interrupts a still verifying refill at cap', async t => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const l = lane(t, async () => {
    entered.resolve();
    await gate.promise;
    throw new Error('late proof');
  });
  const a = l.job('first');
  await a.start();
  await entered.promise;
  const blank = l.fixtures.get(l.spare())!;
  await l.job('second').claim();
  await l.job('third').claim();
  try {
    assert.ok((await l.job('fourth').claim()).ok);
    assert.equal(blank.container.calls.killed, 1);
  } finally {
    gate.resolve();
    await l.settle();
  }
  assert.equal(blank.container.api.running, false);
  assert.equal(l.pool().slots.length, 0);
});

test('a Codex blank answers only local startup, binds a Codex grant and rejects a different payer', async t => {
  const l = lane(t);
  await l.owner.pop(payer, engineSandboxId('seed'), 'codex', Date.now() + 15_000);
  await l.settle();
  const name = l.spare();
  const f = l.fixtures.get(name)!;
  const placeholder = f.container.launches[0]!.placeholder;
  const handler = f.container.calls.https[0] as unknown as InstanceType<typeof EngineOutbound>;
  const headers = { authorization: 'Bearer ' + placeholder, 'chatgpt-account-id': 'synthetic-account' };
  assert.equal((await handler.fetch(new Request('https://chatgpt.com/backend-api/wham/accounts/check', { headers }))).status, 404);
  const req = new Request('https://chatgpt.com/backend-api/codex/responses', { method: 'POST', body: '{}', headers });
  assert.equal((await handler.fetch(req)).status, 520);
  const b = l.job('codex');
  const ref = { ...b.prepare.turn, engine: 'codex' as const, agentId: 'agent_b', apiModel: 'gpt-5.5' };
  const first = { ...b.first, harness: 'codex', model: 'openai/gpt-5.5' };
  const rpc = l.engine(b.ref);
  assert.ok((await rpc.engineLink({ ...b.prepare, turn: ref, engine: 'codex' })).ok);
  const claim = { op: 'claim' as const, turn: ref, request: { job: first, command: startCommand } };
  assert.equal((await rpc.engineLink({ ...claim, turn: { ...ref, ownerMembershipId: 'other' } })).ok, false);
  assert.equal(f.grant(), undefined);
  assert.ok((await rpc.engineLink(claim)).ok);
  assert.equal(f.grant()?.placeholder, placeholder);
  assert.equal(f.grant()?.turn.engine, 'codex');
  await rpc.engineLink({ op: 'release', first, turn: ref, opened: [first.submissionId] });
  await l.settle();
});

for (const first of ['runner', 'flue'] as const) {
  test('early spare accepts one consumer and one projection, first arrival ' + first, async t => {
    const l = lane(t);
    const seed = l.job('seed');
    assert.equal((await l.engine(seed.ref).engineLink({ ...seed.prepare, probe: true })).ok, false);
    await seed.start();
    await l.settle();
    assert.equal((await l.engine(seed.ref).engineLink({ ...seed.prepare, probe: true })).ok, false);
    const spare = l.spare();
    const b = l.job('early');
    await b.start();
    const link = l.engine(b.ref);
    assert.deepEqual(await link.engineLink({ ...b.prepare, probe: true }), { ok: true, found: 'parked' });
    const claim = { op: 'claim' as const, turn: b.prepare.turn, request: { job: b.first, command: startCommand },
      attachBy: Date.now() + 10_000 };
    const attach = { ...claim, consumer: crypto.randomUUID() };
    const fixture = l.fixtures.get(spare)!;
    assert.ok((await link.engineLink(first === 'runner' ? claim : attach)).ok);
    assert.equal(fixture.grant()?.consumer, first === 'runner' ? undefined : attach.consumer);
    assert.ok((await link.engineLink(first === 'runner' ? attach : claim)).ok);
    assert.equal(fixture.grant()?.consumer, attach.consumer);
    assert.equal(fixture.grant()?.permittedSeq, 1);
    assert.ok((await link.engineLink(attach)).ok);
    assert.equal((await link.engineLink({ ...attach, consumer: crypto.randomUUID() })).ok, false);
    const altered = { ...startCommand, turn: { ...startCommand.turn, message: 'Changed' } };
    assert.equal((await link.engineLink({ ...attach, request: { job: b.first, command: altered } })).ok, false);
    assert.equal(fixture.container.calls.posted.filter(c => c.kind === 'claim').length, 1);
    await b.release();
    await seed.release();
    await l.settle();
    assert.equal(fixture.container.calls.killed, 1);
  });
}

test('an unconsumed early grant expires at its attach deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const l = lane(t);
  await l.job('seed').start();
  await l.settle();
  const spare = l.spare();
  const b = l.job('early');
  await b.start();
  const attachBy = Date.now() + 1000;
  assert.ok((await l.engine(b.ref).engineLink({ op: 'claim', turn: b.prepare.turn,
    request: { job: b.first, command: startCommand }, attachBy })).ok);
  const f = l.fixtures.get(spare)!;
  t.mock.timers.tick(1000);
  await l.engine(spare).alarm();
  await l.settle();
  assert.equal(f.container.calls.killed, 1);
  assert.equal((await b.claim()).ok, false);
});

for (const stop of ['authorized', 'started', 'attached'] as const) {
  test('Stop fences both senders and late spend when ' + stop, async t => {
    const l = lane(t);
    const seed = l.job('seed');
    await seed.start();
    await l.settle();
    const spare = l.spare();
    const b = l.job('early-stop');
    await b.start();
    const link = l.engine(b.ref);
    const claim = { op: 'claim' as const, turn: b.prepare.turn, request: { job: b.first, command: startCommand },
      attachBy: Date.now() + 10_000 };
    const attach = { ...claim, consumer: crypto.randomUUID() };
    const fixture = l.fixtures.get(spare)!;
    const placeholder = fixture.container.launches[0]!.placeholder;
    if (stop !== 'authorized') assert.ok((await link.engineLink(claim)).ok);
    if (stop === 'attached') {
      assert.ok((await link.engineLink(attach)).ok);
      assert.ok((await link.engineLink({ op: 'release', first: b.first, opened: [b.first.submissionId],
        turn: b.prepare.turn, unattachedOnly: true })).ok);
      assert.equal(fixture.grant()?.consumer, attach.consumer, 'a late timer cannot revoke the attached grant');
    }
    assert.ok((await b.release()).ok);
    assert.equal((await link.engineLink(claim)).ok, false);
    assert.equal((await link.engineLink(attach)).ok, false);
    assert.equal((await l.engine(spare).engineEgress({ op: 'spend', placeholder, seq: 1, model: turn.apiModel })).allow, false);
    await seed.release();
    await l.settle();
    assert.equal(fixture.container.calls.posted.filter(c => c.kind === 'claim').length, Number(stop !== 'authorized'));
    assert.equal(fixture.container.calls.killed, 1);
  });
}

test('a lost verified spare cannot turn an early claim into a cold launch', async t => {
  const l = lane(t);
  await l.job('seed').start();
  await l.settle();
  const spare = l.spare();
  const b = l.job('lost');
  await b.start();
  const link = l.engine(b.ref);
  assert.deepEqual(await link.engineLink({ ...b.prepare, probe: true }), { ok: true, found: 'parked' });
  l.restart(spare);
  const f = l.fixtures.get(spare)!;
  for (const consumer of [undefined, crypto.randomUUID()]) {
    const result = await link.engineLink({ op: 'claim', turn: b.prepare.turn, attachBy: Date.now() + 10_000,
      request: { job: b.first, command: startCommand }, ...(consumer ? { consumer } : {}) });
    assert.equal(result.ok, false);
  }
  assert.equal(f.container.calls.posted.filter(c => c.kind === 'claim').length, 0);
  assert.equal(f.container.launches.length, 1);
  await b.release();
  await l.settle();
});

test('early progress and permits require an attached consumer and the engine caps the bound', async t => {
  const l = lane(t);
  await l.job('seed').start();
  await l.settle();
  const b = l.job('unattached');
  await b.start();
  const link = l.engine(b.ref);
  const claim = { op: 'claim' as const, turn: b.prepare.turn, request: { job: b.first, command: startCommand } };
  assert.equal((await link.engineLink({ ...claim, attachBy: Date.now() + 30_000 })).ok, false);
  assert.ok((await link.engineLink({ ...claim, attachBy: Date.now() + 10_000 })).ok);
  for (const command of [{ kind: 'poll' }, { kind: 'permit', seq: 2 }] as const) {
    assert.deepEqual(await link.engineLink({ op: 'exchange', request: { job: b.first, command } }),
      { ok: false, reason: 'no_grant' });
  }
  await b.release();
  await l.settle();
});

test('a fast stopping grant keeps the attach deadline even after its first reader arrives', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const l = lane(t);
  await l.job('seed').start();
  await l.settle();
  const spare = l.spare();
  const b = l.job('fast');
  await b.start();
  const link = l.engine(b.ref);
  const claim = { op: 'claim' as const, turn: b.prepare.turn, attachBy: Date.now() + 1000,
    request: { job: b.first, command: startCommand } };
  assert.ok((await link.engineLink(claim)).ok);
  assert.ok((await link.engineLink({ op: 'exchange', request: { job: b.first, command: { kind: 'stop' } } })).ok);
  assert.ok((await link.engineLink({ ...claim, consumer: crypto.randomUUID() })).ok);
  t.mock.timers.tick(1000);
  await l.engine(spare).alarm();
  await l.settle();
  assert.equal(l.fixtures.get(spare)!.container.calls.killed, 1);
});

test('the host stream flag changes the compared signal digest', async () => {
  const { commandDigests, compareSubmission } = await import('../src/agents/submission-digest.ts');
  const job = jobFor();
  assert.equal(compareSubmission(commandDigests(job, startCommand),
    commandDigests(job, { ...startCommand, streamAnswer: true })).mismatch, 'signals');
});
