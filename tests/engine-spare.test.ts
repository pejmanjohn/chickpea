import { opaqueId } from '../src/work/admission.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fauxAssistantMessage, fauxToolCall, type Message } from '@earendil-works/pi-ai';
import { engineSettings } from '../src/agents/engine-settings.ts';
import { SlackHarnessTurn, type SlackSubmission } from '../src/agents/slack-harness.ts';
import { commandDigests, submissionDigests } from '../src/agents/submission-digest.ts';
import { serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { ENGINE_TURN_MAX_MS } from '../src/sandbox/native/daemon-protocol.ts';
import { claudeSource, codexSource, scopeOf, transport } from './fixtures/workspace-source.ts';
import { scopedCall } from './fixtures/engine-container.ts';
import { sourceGeneration } from '../src/sandbox/native/engine-source-contract.ts';
import { connectEngine as connect } from '../src/sandbox/native/engine-connection.ts';
import { splitThinkingBudget, joinThinkingBudget } from '../src/sandbox/native/engine-link-budget.ts';
import { engineHost, occurrenceHost } from '../src/sandbox/native/engine-host.ts';
import { readProgress } from '../src/sandbox/native/practice-worker.ts';
import { prepareExecution, type DaemonOptions } from '../src/sandbox/native/daemon.ts';
import { engineOwnerId, engineSandboxId, occurrenceId, occurrenceRef } from '../src/sandbox/native/engine-config.ts';
import { type EngineLinkCall, type EngineRecord, type Prepare } from '../src/sandbox/native/engine-contract.ts';
import { QUIET, slotName, type Pool } from '../src/sandbox/native/engine-pool.ts';
import { fixtureLauncher } from './fixtures/claude-code/launcher.ts';
import { setup, jobFor, startCommand, turn } from './fixtures/engine-container.ts';
import { privatePreview } from './fixtures/engine-media.ts';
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

type Exchange = Extract<EngineLinkCall, { op: 'exchange' }>['request']['command'];
const payer = engineOwnerId('synthetic_installation');
const id = (name: string) => createHash('sha256').update(name).digest('hex');
function connectEngine(...args: Parameters<typeof connect>) {
  const rpc = connect(...args);
  return { engineLink: (call: EngineLinkCall) => rpc.engineLink(scopedCall(call)) };
}
async function engineScope(engine: string) {
  const source = engine === 'codex' ? codexSource : claudeSource;
  return { ok: true, value: { installation: source.installationId, connection: sourceGeneration(source) } };
}
const lane = engineLane.bind(null, 'claude-code');
const codexLane = engineLane.bind(null, 'codex');
function engineLane(mode: string, t: TestContext,
  execution?: Parameters<typeof setup>[1], executionRef?: string, history = false, render?: DaemonOptions['render']) {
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
    ...transport, TAG_STATE: { getByName: () => ({ engineScope }) }, CHICKPEA_ENGINE_OWNER_CAP: '4',
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 200_000_000),
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([
      { engine: 'claude-code' },
      { engine: 'codex' },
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
        const target = executionRef ? name === executionRef : name.startsWith('spare/');
        fixtures.set(name, setup(t, target ? execution : undefined));
        fixtures.get(name)!.container.state.history = history;
        fixtures.get(name)!.container.state.render = render;
        if (target) execution = undefined;
      }
      const f = fixtures.get(name)!;
      const context = {
        id: key, storage: f.storage, container: f.container.api, waitUntil,
        blockConcurrencyWhile(fn: () => Promise<void>) { waitUntil(fn()); },
        exports: { EngineOutbound: ({ props }: { props: unknown }) => Reflect.construct(EngineOutbound, [{ props }, env]) },
      };
      const obj = new NativeEngine(context as never, env as never);
      const send = obj.engineLink.bind(obj);
      obj.engineLink = (call, budget) => send(scopedCall(call), budget);
      engines.set(key, obj);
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
  function pool() { return (storage.value as { pools: Map<string, Pool> })?.pools?.get(mode === 'codex' ? 'openai/' : 'anthropic/')!; }
  function spare() { return slotName(pool().slots[0]!.ticket); }
  return { env, logs, settle, fixtures, engine, storage, job, pool, spare, get owner() { return owner; },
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
  assert.deepEqual(await stub.engineEgress({ op: 'spend', ...scopeOf(claudeSource), placeholder, seq: 1, model: turn.apiModel }), { allow: false });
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

test('seeded races, parked claims, active commands, crash, discard and expiry preserve unique live seats', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const l = lane(t);
  const seen = new Map<string, string>();
  const reverse = new Map<string, string>();
  let stuck: string | undefined;
  let seed = 0x5eed02;
  const random = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  const counts = { parked: 0, active: 0, stop: 0, permit: 0, crash: 0, discard: 0, release: 0, expire: 0, race: 0 };
  async function check() {
    await l.settle();
    const held = l.storage.value instanceof Map ? l.storage.value : (l.storage.value as { held: Map<string, unknown> } | undefined)?.held;
    const pool = l.pool();
    assert.ok((held?.size ?? 0) + (pool?.slots.length ?? 0) <= 4);
    for (const [ref, bound] of pool?.bindings ?? []) {
      assert.equal(bound.expiresAt, bound.readyBy + 9_660_000);
      const name = slotName(bound.ticket);
      assert.equal(seen.get(ref) ?? name, name);
      assert.equal(reverse.get(name) ?? ref, ref);
      seen.set(ref, name);
      reverse.set(name, ref);
    }
    const running = new Set<string>();
    let total = 0;
    let forgotten = 0;
    for (const [name, f] of l.fixtures) {
      if (!f.container.api.running) continue;
      total++;
      assert.ok(f.storage.alarm, 'running without an alarm');
      const slot = (f.storage.value as EngineRecord | undefined)?.slot;
      if (!slot) {
        if (!pool?.slots.some(s => slotName(s.ticket) === name)) {
          assert.equal(name, stuck);
          const route = f.storage.route as { kind: string; droppingAt: number };
          assert.equal(route.kind, 'blank');
          assert.ok(Date.now() - route.droppingAt >= 9_660_000);
          forgotten++;
        }
        const placeholder = f.container.launches[0]!.placeholder;
        assert.equal((await l.engine(name).engineEgress({ op: 'spend', ...scopeOf(claudeSource), placeholder, seq: 1, model: turn.apiModel })).allow, false);
        assert.deepEqual(f.container.inputs, []);
        continue;
      }
      assert.ok('claim' in slot);
      const ref = slot.claim.ref;
      assert.equal(seen.get(ref) ?? ref, name);
      assert.ok(held?.has(ref));
      assert.ok(!running.has(ref), 'two containers for one turn');
      running.add(ref);
      if (slot.phase === 'active') assert.equal(slot.grant.job.hostId, ref);
    }
    assert.ok(total <= 4 + forgotten);
  }
  async function advance(ms: number) {
    t.mock.timers.tick(ms);
    for (const [name, f] of l.fixtures) {
      if (f.storage.alarm && f.storage.alarm <= Date.now()) await f.storage.fire(() => l.engine(name).alarm());
    }
    await l.owner.alarm();
    await check();
  }
  for (let round = 0; round < 48; round++) {
    const jobs = Array.from({ length: 1 + random(3) }, (_, i) => l.job(round + '-' + i));
    if (jobs.length > 1) counts.race++;
    await Promise.all(jobs.map(job => job.start()));
    await check();
    for (const job of jobs) {
      if (random(6) === 0) {
        await l.engine(job.ref).engineLink({ op: 'release', unclaimedOnly: true, turn: job.prepare.turn,
          first: job.first, opened: [job.first.submissionId] });
        counts.discard++;
        await check();
        continue;
      }
      if (random(3) === 0) {
        l.restart(job.ref);
        counts.crash++;
      }
      const result = await job.claim();
      await check();
      if (result.ok) {
        if (result.found === 'parked' && seen.has(job.ref)) counts.parked++;
        const rpc = l.engine(job.ref);
        const exchange = (command: Exchange) => rpc.engineLink({ op: 'exchange', request: { job: job.first, command } });
        if (result.found === 'none') assert.ok((await exchange({ kind: 'permit', seq: 1 })).ok);
        const address = seen.get(job.ref) ?? job.ref;
        const f = l.fixtures.get(address)!;
        assert.equal((f.storage.value as EngineRecord).slot.phase, 'active');
        counts.active++;
        if (random(4) === 0) {
          l.restart(address);
          counts.crash++;
          await l.settle();
        }
        if (random(2)) {
          assert.ok((await exchange({ kind: 'result', seq: 2, output: 'ok' })).ok);
          assert.ok((await exchange({ kind: 'permit', seq: 3 })).ok);
          counts.permit++;
        } else {
          assert.ok((await exchange({ kind: 'stop' })).ok);
          counts.stop++;
        }
        await check();
      }
      if (round % 7 || random(2)) {
        await job.release();
        counts.release++;
        await check();
      }
    }
    if (round % 7 === 0) {
      await advance(9_680_000);
      assert.equal(l.pool()?.bindings.size ?? 0, 0);
      assert.equal(l.pool()?.slots.length ?? 0, 0);
      counts.expire++;
    } else await advance(random(60_001));
  }
  assert.ok(counts.parked >= 20 && counts.active >= 40);
  for (const count of Object.values(counts)) assert.ok(count >= 5);
  await advance(9_680_000);
  await l.owner.pop(payer, engineSandboxId('stuck-' + random(100)), 'claude-code', Date.now() + 15_000);
  await check();
  stuck = l.spare();
  const f = l.fixtures.get(stuck)!;
  const destroy = f.container.api.destroy;
  f.container.api.destroy = async () => {};
  await l.owner.inspectSlot(l.pool().slots[0]!.ticket, true);
  await check();
  await advance(9_660_000);
  assert.ok(f.container.api.running && !l.pool());
  f.container.api.destroy = destroy;
  await advance(60_000);
  assert.equal(f.container.api.running, false);
  t.diagnostic(JSON.stringify(counts));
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
    const spend = await l.engine(name).engineEgress({ op: 'spend', ...scopeOf(claudeSource), seq: arrival.seq, ...body });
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

test('provider pools share one installation limit across blanks and active turns', async t => {
  const l = lane(t);
  l.env.CHICKPEA_ENGINE_OWNER_CAP = '2';
  for (const engine of ['claude-code', 'codex'] as const) {
    assert.equal(await l.owner.pop(payer, engineSandboxId(engine), engine, Date.now() + 15_000), null);
    await l.settle();
  }
  const snapshot = () => l.storage.value as { pools: Map<string, Pool>; held: Map<string, unknown> };
  const slots = () => [...snapshot().pools.values()].flatMap(pool => pool.slots);
  assert.deepEqual(slots().map(slot => slot.ticket.provider).sort(), ['anthropic/', 'openai/']);
  for (const name of ['first', 'second', 'third']) {
    const result = await l.owner.claim(engineSandboxId(name), Date.now() + 15_000, 4, crypto.randomUUID());
    if (name === 'third') assert.deepEqual(result, { ok: false, reason: 'capacity' });
    else assert.ok(result.ok);
    await l.settle();
    assert.equal(snapshot().held.size + slots().length, 2);
  }
  assert.equal(snapshot().held.size, 2);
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
  l.fixtures.get(replacement)!.container.rebootWithSameKey();
  await l.engine(replacement).alarm();
  await l.settle();
  assert.equal(l.fixtures.get(replacement)!.container.api.running, false);
  assert.equal(l.pool().slots.length, 0);
  t.mock.timers.tick(60_000);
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

test('PDF capability must survive both hops of a spare claim', async t => {
  for (const older of ['relay', 'daemon', 'neither']) {
    const l = lane(t);
    await l.owner.pop(payer, engineSandboxId('seed'), 'claude-code', Date.now() + 15_000);
    await l.settle();
    const spare = l.engine(l.spare());
    const send = spare.spare.bind(spare);
    if (older !== 'daemon') l.fixtures.get(l.spare())!.container.state.render = async () => undefined;
    if (older === 'relay') t.mock.method(spare, 'spare', (action: Parameters<typeof send>[0]) => {
      if (action.op === 'forward') delete action.pdfPage;
      return send(action);
    });
    const job = l.job('pdf');
    assert.ok((await job.start()).ok);
    l.logs.mock.resetCalls();
    const claim = await job.claim();
    assert.ok(claim.ok && claim.media);
    assert.equal(!!claim.pageBoot, older === 'neither');
    // A lane tail cannot see main's lines. The companion says when a claim went back without pages.
    const withheld = l.logs.mock.calls.map(({ arguments: [line] }) => line as Record<string, unknown>)
      .filter(line => line?.event === 'chickpea.native_engine.page_offer');
    assert.deepEqual(withheld, older === 'neither' ? [] : [{ event: 'chickpea.native_engine.page_offer', process: 'companion',
      flueSubmissionRef: opaqueId('fluesubmission', job.prepare.turn.flueSubmissionId), outcome: 'withheld', reason: older }], older);
    await job.release();
    await l.settle();
  }
});

test('a Codex spare advertises pictures only through a relay that can send them', async t => {
  for (const older of [true, false]) {
    const l = codexLane(t);
    await l.owner.pop(payer, engineSandboxId('seed'), 'codex', Date.now() + 15_000);
    await l.settle();
    l.fixtures.get(l.spare())!.container.state.render = async () => undefined;
    const spare = l.engine(l.spare());
    const send = spare.spare.bind(spare);
    if (older) t.mock.method(spare, 'spare', (action: Parameters<typeof send>[0]) => {
      if (action.op === 'forward') delete action.codexMedia;
      return send(action);
    });
    const job = l.job('codex');
    const ref = { ...job.prepare.turn, engine: 'codex' as const, agentId: 'agent_b', apiModel: 'gpt-5.5' };
    const first = { ...job.first, harness: 'codex', fundingId: 'openai/', model: 'openai/gpt-5.5' };
    l.engine(job.ref);
    const rpc = connectEngine(l.env, job.ref);
    assert.ok((await rpc.engineLink({ ...job.prepare, turn: ref, engine: 'codex' })).ok);
    l.logs.mock.resetCalls();
    const claim = await rpc.engineLink({ op: 'claim', turn: ref, request: { job: first, command: startCommand } });
    assert.ok(claim.ok);
    assert.equal(claim.media, older ? undefined : true);
    assert.equal(claim.maxImageBytes, older ? undefined : 8 * 1024 * 1024);
    assert.equal(!!claim.pageBoot, !older);
    assert.deepEqual(l.logs.mock.calls.map(({ arguments: [line] }) => line as Record<string, unknown>)
      .filter(line => line?.event === 'chickpea.native_engine.page_offer').map(line => line.reason), older ? ['relay'] : []);
    await rpc.engineLink({ op: 'release', first, turn: ref, opened: [first.submissionId] });
    await l.settle();
  }
});

test('a Codex claim without the daemon picture limit says the page was withheld, not refused', async t => {
  for (const codexImages of [false, true]) {
    const l = codexLane(t);
    const job = l.job('codex-direct');
    const ref = { ...job.prepare.turn, engine: 'codex' as const, agentId: 'agent_b', apiModel: 'gpt-5.5' };
    const first = { ...job.first, harness: 'codex', fundingId: 'openai/', model: 'openai/gpt-5.5' };
    l.engine(job.ref);
    const rpc = connectEngine(l.env, job.ref);
    const { state } = l.fixtures.get(job.ref)!.container;
    state.render = async () => undefined;
    state.codexImages = codexImages;
    l.logs.mock.resetCalls();
    const claim = await rpc.engineLink({ op: 'claim', turn: ref, request: { job: first, command: startCommand } });
    assert.ok(claim.ok);
    assert.equal(!!claim.pageBoot, codexImages);
    assert.deepEqual(l.logs.mock.calls.map(({ arguments: [line] }) => line as Record<string, unknown>)
      .filter(line => line?.event === 'chickpea.native_engine.page_offer'),
    codexImages ? [] : [{ event: 'chickpea.native_engine.page_offer', process: 'companion', outcome: 'withheld',
      flueSubmissionRef: opaqueId('fluesubmission', ref.flueSubmissionId), reason: 'codex_images' }]);
    await rpc.engineLink({ op: 'release', first, turn: ref, opened: [first.submissionId] });
    await l.settle();
  }
});

test('a Codex blank answers only local startup, binds a Codex grant and rejects a different payer', async t => {
  const l = codexLane(t);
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
  const first = { ...b.first, harness: 'codex', fundingId: 'openai/', model: 'openai/gpt-5.5' };
  l.engine(b.ref);
  const rpc = connectEngine(l.env, b.ref);
  assert.ok((await rpc.engineLink({ ...b.prepare, turn: ref, engine: 'codex' })).ok);
  const claim = { op: 'claim' as const, turn: ref, request: { job: first, command: startCommand } };
  assert.equal((await rpc.engineLink({ ...claim, turn: { ...ref, installation: 'other' } })).ok, false);
  assert.equal(f.grant(), undefined);
  assert.ok((await rpc.engineLink(claim)).ok);
  assert.equal(f.grant()?.placeholder, placeholder);
  assert.equal(f.grant()?.turn.engine, 'codex');
  await rpc.engineLink({ op: 'release', first, turn: ref, opened: [first.submissionId] });
  await l.settle();
});

test('early start and reattachment keep the Claude budget outside both strict claim projections', async t => {
  const { stageAndStart } = await import('../src/slack/early-engine.ts');
  const l = lane(t);
  await l.job('seed').start();
  await l.settle();
  const spare = l.spare();
  const { ref, prepare } = l.job('early');
  const turn = { ...prepare.turn, apiModel: 'claude-haiku-4-5' };
  const model = 'anthropic/' + turn.apiModel;
  const settings = engineSettings({ model, effort: 'low' }, 'claude-code');
  const command = { ...startCommand, turn: { ...startCommand.turn, ...settings, exactReadHistory: true as const } };
  const { instructions, message: user, reads: tools } = command.turn;
  const body = { instructions, tools, user, signals: { harness: 'claude-code', model, ...settings } };
  const plan = { model, agentId: turn.agentId, actorMembershipId: 'member_owner', conversation: { surface: 'channel_thread' },
    runtimeModelRoute: { source: 'native_engine', engine: 'claude-code' } } as Parameters<typeof stageAndStart>[2];
  const input = {
    env: {
      ENGINE: l.env.ENGINE, CHICKPEA_NATIVE_ENGINES: l.env.CHICKPEA_NATIVE_ENGINES, CF_VERSION_METADATA: { id: 'build' },
      TAG_STATE: { getByName: () => ({
        engineScope, async engineStart({ early }: { early: unknown }) { return { ok: true, value: { early, source: claudeSource } }; },
      }) },
    },
    state: {}, firstStart: { runner: true, creator: true, person: true, attempt: 1, stopped: () => false },
  } as unknown as Parameters<typeof stageAndStart>[0];
  const staged = { turnJobId: turn.turnJobId, instanceId: turn.instanceId, submissionId: turn.flueSubmissionId,
    shadow: { reason: 'static_if_same_build', lastInputAt: Date.now(), renderMs: 1, digests: submissionDigests(body) },
  } as Parameters<typeof stageAndStart>[1];
  const relay = l.engine(ref);
  assert.ok((await relay.engineLink({ ...prepare, turn })).ok);
  const main = t.mock.method(relay, 'engineLink');
  const remote = t.mock.method(l.engine(spare), 'spare');
  await stageAndStart(input, staged, plan, body, true, async build => build,
    { attachBy: Date.now() + 10_000, expiresAt: Date.now() + 300_000 });
  input.pendingStart?.finish();
  assert.ok(staged.early);
  const start = main.mock.calls.find(c => c.arguments[0].op === 'claim');
  assert.ok((await start?.result)?.ok);
  const host = engineHost(l.env, turn.turnJobId);
  assert.ok(host.authorizeSource!(claudeSource));
  const link = host.open(turn, undefined, undefined, staged.early);
  await link.exchange({ job: link.job, command });
  const fixture = l.fixtures.get(spare)!;
  assert.ok(fixture.grant()?.consumer);
  assert.deepEqual(fixture.grant()?.claude, settings);
  assert.equal(fixture.container.calls.posted.filter(c => c.kind === 'claim').length, 1);
  for (const claims of [
    main.mock.calls.map(({ arguments: [call, maxThinkingTokens] }) => ({ call, maxThinkingTokens })),
    remote.mock.calls.flatMap(({ arguments: [action] }) => action.op === 'forward' ? [action] : []),
  ]) {
    const budgets = claims.flatMap(({ call, maxThinkingTokens }) => {
      if (call.op !== 'claim') return [];
      assert.ok(!('maxThinkingTokens' in call.request.command.turn));
      return [maxThinkingTokens];
    });
    assert.deepEqual(budgets, [2048, 2048]);
  }
  assert.ok(await host.release());
  await l.settle();
});

test('ordinary and scheduled tool-free starts and restores carry the Claude budget into execution', async t => {
  const apiModel = 'claude-haiku-4-5';
  const model = 'anthropic/' + apiModel;
  const settings: NonNullable<SlackSubmission['settings']> = engineSettings({ model, effort: 'low' }, 'claude-code');
  assert.equal(settings.maxThinkingTokens, 2048);
  for (const scheduled of [false, true]) {
    const id = occurrenceId('scheduled');
    const key = scheduled ? occurrenceRef(id) : turn.turnJobId;
    const ref = engineSandboxId(key);
    const seen: [number, number | undefined, boolean][] = [];
    const l = lane(t, async launch => ({
      async execute(running, permit) {
        await permit();
        seen.push([running.reads.length, running.maxThinkingTokens, !!launch.restore]);
        return 'Summary';
      },
      async stop() { return true; }, async erase() {},
    }), ref);
    const rpc = t.mock.method(l.engine(ref), 'engineLink');
    const expiresAt = Date.now() + 300_000;
    const host = engineHost(l.env, turn.turnJobId);
    assert.ok(host.authorizeSource!(claudeSource));
    const occurrence = occurrenceHost(l.env, { occurrenceId: id, instanceId: turn.instanceId, agentId: turn.agentId,
      engine: 'claude-code', model, runsAsMembershipId: 'member_owner', submissionId: turn.flueSubmissionId,
      firstJobId: crypto.randomUUID(), expiresAt });
    assert.ok(occurrence.authorizeSource!(claudeSource));
    for (const restore of [false, true]) {
      const link = scheduled ? occurrence.open() : host.open({ ...turn, apiModel }, expiresAt);
      if (restore) link.restore!([{ name: 'lookup', callId: 'lookup_1', args: {}, output: 'Ready' }]);
      const { job } = link;
      const command = { kind: 'start' as const, turn: { instructions: 'Summarize.', message: 'Notes', ...settings, reads: [] } };
      let progress = readProgress(job, await link.exchange({ job, command }));
      if (progress.kind === 'model') progress = readProgress(job, await link.exchange({ job, command: { kind: 'permit', seq: 1 } }));
      while (progress.kind === 'running') progress = readProgress(job, await link.exchange({ job, command: { kind: 'poll' } }));
      assert.deepEqual(progress, { kind: 'answer', text: 'Summary' });
      assert.deepEqual(l.fixtures.get(ref)!.grant()?.claude, settings);
      await link.exchange({ job, command: { kind: 'erase' } });
    }
    assert.deepEqual(seen, [[0, 2048, false], [0, 2048, true]]);
    for (const { arguments: [call, cap] } of rpc.mock.calls) if (call.op === 'claim') {
      assert.equal(cap, 2048);
      assert.ok(!('maxThinkingTokens' in call.request.command.turn));
    }
    assert.ok(await (scheduled ? occurrence : host).release());
    await l.settle();
  }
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
    assert.equal((await l.engine(spare).engineEgress({ op: 'spend', ...scopeOf(claudeSource), placeholder, seq: 1, model: turn.apiModel })).allow, false);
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

async function parked(t: TestContext) {
  const l = lane(t);
  await l.owner.pop(payer, engineSandboxId('seed'), 'claude-code', Date.now() + 15_000);
  await l.settle();
  const name = l.spare();
  assert.equal(l.fixtures.get(name)!.container.calls.timeout, 9_660_000);
  return { l, name, s: l.engine(name), f: l.fixtures.get(name)!, ticket: l.pool().slots[0]!.ticket, job: l.job('hit') };
}

for (const older of ['relay', 'spare', '1 MiB relay', '1 MiB spare']) {
  test('a spare launch respects the picture limit of an older ' + older, async t => {
    const { l, s, job } = await parked(t);
    const send = s.spare.bind(s);
    let marked = false;
    t.mock.method(s, 'spare', async (action: Parameters<typeof send>[0]) => {
      if (action.op !== 'forward') return send(action);
      if (action.call.op === 'claim') marked = action.media === true;
      if (older === 'relay') delete action.media;
      if (older.includes('relay')) delete action.maxImageBytes;
      const result = await send(action);
      // The old spare reads the nested call and has no media field in its reply.
      if (older === 'spare' && result.ok) delete result.media;
      if (older.includes('spare') && result.ok) delete result.maxImageBytes;
      return result;
    });
    assert.ok((await job.start()).ok);
    const result = await job.claim();
    assert.ok(marked && result.ok);
    assert.equal(result.media, older.startsWith('1 MiB') ? true : undefined);
    assert.equal(result.maxImageBytes, undefined);
    for (const command of [{ kind: 'poll' }, { kind: 'result', seq: 2, output: 'synthetic' }] as const) {
      assert.ok((await l.engine(job.ref).engineLink({ op: 'exchange', request: { job: job.first, command } })).ok);
    }
    assert.ok((await job.release()).ok);
    await l.settle();
  });
}

test('a spare relays images without copying them into errors, traces or durable rows', async t => {
  const { l, s, f, job } = await parked(t);
  const { images, output, bytes, check } = privatePreview('toolu_1');
  const logs: string[] = [];
  for (const level of ['log', 'warn', 'error', 'debug'] as const) {
    t.mock.method(console, level, (...args: unknown[]) => logs.push(JSON.stringify(args)));
  }
  assert.ok((await job.start()).ok);
  const rows: string[] = [];
  for (const store of [l.storage, l.fixtures.get(job.ref)!.storage, f.storage]) {
    const sync = store.sync.bind(store);
    store.sync = async () => {
      rows.push(JSON.stringify([store.value, store.route, store.legacy], (_, v) => v instanceof Map ? [...v] : v));
      await sync();
    };
  }
  const claim = await job.claim();
  assert.ok(claim.ok && claim.media);
  assert.equal(claim.maxImageBytes, 8 * 1024 * 1024);
  const relay = l.engine(job.ref);
  const exchange = (command: Exchange): EngineLinkCall => ({ op: 'exchange', request: { job: job.first, command } });
  const poll = await relay.engineLink(exchange({ kind: 'poll' }));
  assert.ok(poll.ok && readProgress(job.first, poll.reply).kind === 'read');
  const result = { kind: 'result' as const, seq: 2, output, images };
  const bad = exchange({ ...result, images: [{ mediaType: 'image/png', bytes: bytes + '!' }] });
  const errors = [
    await relay.engineLink(bad),
    await s.spare({ op: 'forward', media: true, binding: l.pool().bindings.get(job.ref)!, prepare: job.prepare, call: bad }),
  ];
  assert.deepEqual(errors, [{ ok: false, reason: 'unavailable' }, { ok: false, reason: 'no_grant' }]);
  assert.ok((await relay.engineLink(exchange(result))).ok);
  assert.equal(f.container.calls.posted.filter(m => JSON.stringify(m).includes(bytes)).length, 1);
  assert.ok((await job.release()).ok);
  await l.settle();
  logs.push(...l.logs.mock.calls.map(c => JSON.stringify(c.arguments)));
  assert.ok(rows.length && logs.some(line => line.includes('native_engine.trace')));
  check({ logs, rows, errors: errors.map(e => JSON.stringify(e)) });
});

for (const lost of ['request', 'reply']) {
  test('forward retries each dropped ' + lost + ' once on the same binding without repeating private delivery', async t => {
    const { l, name, s, f, job } = await parked(t);
    const pop = t.mock.method(l.owner, 'pop');
    const send = s.spare.bind(s);
    const attempts: string[] = [];
    t.mock.method(s, 'spare', async (action: Parameters<typeof send>[0]) => {
      if (action.op !== 'forward') return send(action);
      const kind = action.call.op === 'exchange' ? action.call.request.command.kind : action.call.op;
      attempts.push(kind);
      assert.equal(slotName(action.binding.ticket), name);
      if (action.retry) return send(action);
      if (lost === 'reply') assert.ok((await send(action)).ok);
      throw Object.assign(new Error('reset'), { retryable: true });
    });
    assert.ok((await job.start()).ok);
    assert.ok((await job.claim()).ok);
    for (const command of [{ kind: 'attach' }, { kind: 'poll' }, { kind: 'result', seq: 2, output: 'synthetic' },
      { kind: 'permit', seq: 3 }, { kind: 'stop' }, { kind: 'erase' }] as const) {
      const release = command.kind === 'erase' ? { turn: job.prepare.turn, first: job.first, opened: [job.first.submissionId] } : undefined;
      const result = await l.engine(job.ref).engineLink({ op: 'exchange', request: { job: job.first, command }, ...(release ? { release } : {}) });
      assert.ok(result.ok, JSON.stringify({ command, result }));
      if (release) assert.ok(result.released);
    }
    assert.ok((await job.release()).ok);
    await l.settle();
    assert.deepEqual(attempts, ['prepare', 'claim', 'attach', 'poll', 'result', 'permit', 'stop', 'erase', 'release'].flatMap(k => [k, k]));
    assert.equal(pop.mock.callCount(), 1);
    assert.equal(f.container.calls.started.length, 1);
    assert.equal(f.container.calls.posted.filter(m => m.kind === 'claim').length, 1);
    assert.equal(f.container.calls.posted.filter(m => JSON.stringify(m).includes('synthetic')).length, 1);
    assert.deepEqual(f.container.inputs, [startCommand.turn.message]);
  });
}

test('a second disconnect and overload are final, a replaced active object reattaches on a fresh stub', async t => {
  const { l, name, s, f, job } = await parked(t);
  assert.ok((await job.start()).ok && (await job.claim()).ok);
  const poll = () => l.engine(job.ref).engineLink({ op: 'exchange', request: { job: job.first, command: { kind: 'poll' } } });
  let overloaded = true;
  const calls = t.mock.method(s, 'spare', async () => {
    throw Object.assign(new Error('network connection lost'), { overloaded });
  });
  assert.equal((await poll()).ok, false);
  assert.equal(calls.mock.callCount(), 1);
  overloaded = false;
  assert.equal((await poll()).ok, false);
  assert.equal(calls.mock.callCount(), 3);
  calls.mock.mockImplementation(async () => {
    l.restart(name);
    throw new Error('Durable Object reset');
  });
  assert.ok((await poll()).ok);
  assert.equal(calls.mock.callCount(), 4);
  assert.equal(f.container.calls.started.length, 1);
  assert.deepEqual(f.container.inputs, [startCommand.turn.message]);
});

test('bound turn scope rejects another job, payer or engine even for unclaimed discard', async t => {
  const { l, s, f, job, ticket } = await parked(t);
  const binding = (await l.owner.pop(payer, job.ref, 'claude-code', job.prepare.readyBy))!;
  const forward = (prepare: Prepare, call: EngineLinkCall) =>
    s.spare({ op: 'forward', binding, prepare: scopedCall(prepare) as Prepare, call: scopedCall(call) });
  for (const wrong of [{ agentId: 'unconfigured' }, { installation: 'other' }, { turnJobId: 'other' }]) {
    const prepare = { ...job.prepare, turn: { ...job.prepare.turn, ...wrong } };
    assert.equal((await forward(prepare, job.prepare)).ok, false);
    assert.equal(f.storage.value, undefined);
  }
  assert.ok((await forward(job.prepare, job.prepare)).ok);
  const other = l.job('other');
  assert.deepEqual(await forward(job.prepare, { op: 'claim', turn: other.prepare.turn,
    request: { job: other.first, command: startCommand } }), { ok: false, reason: 'no_grant' });
  const wrong = { ...job.prepare.turn, installation: 'other' };
  assert.equal((await forward(job.prepare, { op: 'release', turn: wrong, first: { ...job.first, fundingId: 'other' },
    opened: [job.first.submissionId], unclaimedOnly: true })).ok, false);
  assert.equal((await s.spare({ op: 'drop', ticket })).ok, false);
  assert.equal((f.storage.value as EngineRecord).slot.phase, 'parked');
  assert.ok((await job.claim()).ok);
});

test('wrong address cannot pop or claim, and pop replies must match the prediction', async t => {
  const { l, ticket, job } = await parked(t);
  const rpc = l.engine(engineSandboxId('wrong'));
  const pop = t.mock.method(l.owner, 'pop');
  assert.equal((await rpc.engineLink(job.prepare)).ok, false);
  assert.equal(pop.mock.callCount(), 0);
  assert.equal((await rpc.engineLink({ op: 'claim', turn: job.prepare.turn,
    request: { job: job.first, command: startCommand } })).ok, false);
  const readyBy = job.prepare.readyBy;
  pop.mock.mockImplementation(async () => ({ ticket, ref: engineSandboxId('wrong'), readyBy, expiresAt: readyBy + 9_660_000 }));
  assert.equal((await job.start()).ok, false);
  assert.equal((l.fixtures.get(job.ref)!.storage.route as { kind: string }).kind, 'pending');
});

test('owner inspection is read only, a live blank refuses drop and local checks require its bearer', async t => {
  const { l, s, f, ticket } = await parked(t);
  const before = l.storage.syncs;
  assert.equal(await l.owner.inspectSlot(ticket), 'parked');
  assert.equal(l.storage.syncs, before);
  assert.equal((await s.spare({ op: 'drop', ticket })).ok, false);
  assert.ok(f.container.api.running);
  const placeholder = f.container.launches[0]!.placeholder;
  const wrong = placeholder.slice(0, -1) + (placeholder.endsWith('0') ? '1' : '0');
  assert.deepEqual(await s.engineEgress({ op: 'check', placeholder: wrong }, true), { allow: false });
});

test('an expired occupied seat waits for physical absence, including after a cold replacement at S', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, job, name, f } = await parked(t);
  assert.ok((await job.start()).ok);
  l.restart(name);
  assert.ok((await job.claim()).ok);
  await l.settle();
  assert.equal(f.container.calls.started.length, 2);
  t.mock.timers.tick(9_700_000);
  await l.owner.alarm();
  await l.settle();
  assert.ok((l.storage.value as { held: Map<string, unknown> })?.held?.has(job.ref));
  assert.equal(l.storage.alarm, Date.now() + 5000);
  t.mock.timers.tick(60_000);
  await l.owner.alarm();
  await l.settle();
  assert.equal(l.storage.alarm, Date.now() + 60_000);
  f.container.state.running = false;
  t.mock.timers.tick(60_000);
  await l.owner.alarm();
  await l.settle();
  assert.equal(l.storage.value, undefined);
});

test('lost pop or forward and expired blank still use one address for a late cold claim', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const fault of ['pop', 'forward']) {
    const { l, job, name, s, f } = await parked(t);
    if (fault === 'pop') {
      const pop = l.owner.pop.bind(l.owner);
      t.mock.method(l.owner, 'pop', async (...args: Parameters<typeof pop>) => { await pop(...args); throw new Error('lost'); });
    } else {
      const send = s.spare.bind(s);
      t.mock.method(s, 'spare', async (action: Parameters<typeof send>[0]) => {
        if (action.op === 'forward') throw new Error('lost');
        return send(action);
      });
    }
    assert.equal((await job.start()).ok, false);
    l.restart(job.ref);
    l.restart(name);
    t.mock.timers.tick(31_000);
    await l.engine(name).alarm();
    assert.equal(f.container.api.running, false);
    await l.engine(job.ref).alarm();
    assert.ok((await job.claim()).ok);
    assert.equal(f.grant()?.launches, 2);
    assert.equal(l.fixtures.get(job.ref)!.container.calls.started.length, 0);
    await job.release();
    await l.settle();
  }
});

test('stuck blank backs off, loses its seat at the inactivity bound and never becomes routable', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const warn = t.mock.method(console, 'warn', () => {});
  const { l, s, f, ticket, job } = await parked(t);
  f.container.api.destroy = async () => { throw new Error('synthetic'); };
  t.mock.timers.tick(QUIET);
  await l.owner.alarm();
  await l.settle();
  t.mock.timers.tick(60_000);
  await l.owner.alarm();
  await l.settle();
  assert.equal(l.storage.alarm, Date.now() + 60_000);
  assert.equal(f.storage.alarm, Date.now() + 60_000);
  t.mock.timers.tick(9_600_000);
  await l.owner.alarm();
  await l.settle();
  assert.equal(l.storage.value, undefined);
  assert.ok(f.container.api.running);
  assert.equal((await s.spare({ op: 'fill', ticket })).ok, false);
  assert.equal((await s.spare({ op: 'probe', ticket })).ok, false);
  assert.equal((await s.engineLink(job.prepare)).ok, false);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments[0].reason), ['destroy_unconfirmed', 'destroy_unconfirmed', 'blank_seat_expired']);
});

test('a pending pop times out and Stop can then resolve the same decision', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const l = lane(t);
  const entered = Promise.withResolvers<void>();
  t.mock.method(l.owner, 'pop', async () => {
    entered.resolve();
    return new Promise<null>(() => {});
  }, { times: 1 });
  const job = l.job('slow');
  const start = job.start();
  await entered.promise;
  const stop = job.release();
  t.mock.timers.tick(3000);
  assert.deepEqual(await start, { ok: false, reason: 'unavailable' });
  assert.ok((await stop).ok);
  assert.equal((l.fixtures.get(job.ref)!.storage.value as EngineRecord).slot.phase, 'retired');
  await l.settle();
});

test('a late fill cannot start after a drop races its first durable write', async t => {
  const l = lane(t);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const inspect = l.owner.inspectSlot.bind(l.owner);
  t.mock.method(l.owner, 'inspectSlot', async (...args: Parameters<typeof inspect>) => {
    const result = await inspect(...args);
    if (result === 'filling') { entered.resolve(); await gate.promise; }
    return result;
  });
  await l.owner.pop(payer, engineSandboxId('seed'), 'claude-code', Date.now() + 15_000);
  await entered.promise;
  const name = l.spare();
  const ticket = l.pool().slots[0]!.ticket;
  await l.owner.inspectSlot(ticket, true);
  await wait(0);
  gate.resolve();
  await l.settle();
  assert.equal(l.fixtures.get(name)!.container.calls.started.length, 0);
});

async function burst(t: TestContext) {
  const l = lane(t);
  const gate = Promise.withResolvers<void>();
  const inspect = l.owner.inspectSlot.bind(l.owner);
  t.mock.method(l.owner, 'inspectSlot', async (...args: Parameters<typeof inspect>) => {
    await gate.promise;
    return inspect(...args);
  });
  for (const key of ['one', 'two']) await l.owner.pop(payer, engineSandboxId(key), 'claude-code', Date.now() + 15_000);
  gate.resolve();
  await l.settle();
  assert.deepEqual(l.pool().slots.map(s => s.phase), ['parked', 'parked']);
  return l;
}

test('a demand retry reuses the dropping victim and leaves the other blank parked', async t => {
  const l = await burst(t);
  for (const key of ['third', 'fourth']) assert.ok((await l.job(key).claim()).ok);
  const blank = l.fixtures.get(l.spare())!;
  const other = l.pool().slots[1]!.ticket;
  const blocked = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const destroy = blank.container.api.destroy;
  blank.container.api.destroy = async () => { entered.resolve(); await blocked.promise; await destroy(); };
  const job = l.job('demand');
  const epoch = crypto.randomUUID();
  const take = () => l.owner.claim(job.ref, job.first.expiresAt, 4, epoch);
  const first = take();
  await Promise.race([entered.promise, first.then(() => assert.fail('demand bypassed the required drop'))]);
  const retry = take();
  await wait(0);
  try {
    assert.equal(await l.owner.inspectSlot(other), 'parked');
  } finally {
    blocked.resolve();
    await Promise.all([first, retry]);
    await l.settle();
  }
  assert.equal(l.fixtures.get(slotName(other))!.container.calls.killed, 0);
});

test('a refused local prediction collects at readyBy and a miss records both routing fences', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const l = lane(t);
  const job = l.job('refused');
  t.mock.method(l.owner, 'claim', async () => ({ ok: false as const, reason: 'capacity' as const }));
  const start = performance.now();
  assert.deepEqual(await job.start(), { ok: false, reason: 'capacity' });
  const storage = l.fixtures.get(job.ref)!.storage;
  t.diagnostic(JSON.stringify({ missMs: performance.now() - start, turnSyncs: storage.syncs }));
  assert.equal(storage.syncs, 2);
  assert.equal(storage.alarm, job.prepare.readyBy);
  t.mock.timers.tick(15_000);
  await l.engine(job.ref).alarm();
  assert.equal(storage.route, undefined);
  await l.settle();
});

test('failed reproof after eviction reports one parked lifetime and suppresses speculative refill for a minute', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, name } = await parked(t);
  l.restart(name);
  l.fixtures.get(name)!.container.rebootWithSameKey();
  t.mock.timers.tick(30_000);
  await l.owner.alarm();
  await l.settle();
  assert.deepEqual(l.logs.mock.calls.map(c => c.arguments[0]).filter(e => e.reason === 'evicted'), [
    { event: 'chickpea.native_engine.spare_park', engine: 'claude-code', reason: 'evicted', parkedMs: 30_000 },
  ]);
  assert.equal(l.pool().slots.length, 0);
  t.mock.timers.tick(59_999);
  await l.owner.alarm();
  await l.settle();
  assert.equal(l.pool().slots.length, 0);
  t.mock.timers.tick(1);
  await l.owner.alarm();
  await l.settle();
  assert.notEqual(l.spare(), name);
});

test('a never-forwarded hit cannot strand a seat or attach after failed destruction past its deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(console, 'warn', () => {});
  const { l, job, s, f } = await parked(t);
  const binding = (await l.owner.pop(payer, job.ref, 'claude-code', job.prepare.readyBy))!;
  await l.settle();
  f.container.api.destroy = async () => {};
  t.mock.timers.tick(9_675_000);
  await s.alarm();
  await l.settle();
  assert.equal(l.storage.value, undefined);
  assert.ok(f.container.api.running);
  assert.equal((await s.spare({ op: 'forward', binding, prepare: job.prepare, call: job.prepare })).ok, false);
  assert.equal(f.storage.value, undefined);
});

test('an occupied turn retries teardown at one minute after the first minute', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, s, f, job } = await parked(t);
  assert.ok((await job.start()).ok && (await job.claim()).ok);
  f.container.api.destroy = async () => {};
  await job.release();
  await l.settle();
  assert.equal(f.storage.alarm, Date.now() + 5000);
  t.mock.timers.tick(60_000);
  await s.alarm();
  assert.equal(f.storage.alarm, Date.now() + 60_000);
  assert.ok((l.storage.value as { held: Map<string, unknown> }).held.has(job.ref));
});

test('a terminal hit collects its relay at seat expiry while a discard preserves cold routing', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, job } = await parked(t);
  assert.ok((await job.start()).ok);
  await l.engine(job.ref).engineLink({ op: 'release', unclaimedOnly: true, turn: job.prepare.turn,
    first: job.first, opened: [job.first.submissionId] });
  await l.settle();
  const storage = l.fixtures.get(job.ref)!.storage;
  const expiry = l.pool().bindings.get(job.ref)!.expiresAt;
  assert.ok(storage.alarm! > expiry);
  assert.ok((await job.release()).ok);
  assert.equal(storage.alarm, expiry);
  t.mock.timers.tick(expiry - Date.now());
  await l.engine(job.ref).alarm();
  assert.equal(storage.route, undefined);
});

test('a stale hit drains at admission without a second speculative launch or lost launch charge', async t => {
  const { l, job, name, f } = await parked(t);
  const pop = l.owner.pop.bind(l.owner);
  t.mock.method(l.owner, 'pop', async (...args: Parameters<typeof pop>) => {
    const result = await pop(...args);
    l.restart(name);
    f.container.rebootWithSameKey();
    return result;
  });
  assert.equal((await job.start()).ok, false);
  await l.settle();
  assert.equal(f.container.calls.killed, 1);
  assert.equal(f.container.calls.started.length, 1);
  assert.equal((f.storage.value as EngineRecord).slot.phase, 'cold');
  assert.ok((await job.claim()).ok);
  assert.equal(f.grant()?.launches, 2);
  assert.equal(f.container.calls.started.length, 2);
});

test('a late cold reservation keeps its real address after the original pool binding is collected', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, job, f } = await parked(t);
  assert.ok((await job.start()).ok);
  assert.ok((await l.engine(job.ref).engineLink({ op: 'release', unclaimedOnly: true, turn: job.prepare.turn,
    first: job.first, opened: [job.first.submissionId] })).ok);
  await l.settle();
  t.mock.timers.tick(9_700_000);
  await l.owner.alarm();
  await l.settle();
  assert.equal(l.storage.value, undefined);
  const late = l.job('hit');
  assert.ok((await late.claim()).ok);
  t.mock.timers.tick(370_000);
  await l.owner.alarm();
  await l.settle();
  assert.ok(f.container.api.running);
  assert.ok(((await l.storage.get('claims')) as Map<string, unknown>).has(job.ref));
});

test('terminal erase replay after eviction requires the exact proof and never restarts a container', async t => {
  const { l, name, f, job } = await parked(t);
  assert.ok((await job.start()).ok && (await job.claim()).ok);
  const rpc = l.engine(job.ref);
  assert.ok((await rpc.engineLink({ op: 'exchange', request: { job: job.first, command: { kind: 'stop' } } })).ok);
  const erase = (opened: string[]) => rpc.engineLink({ op: 'exchange', request: { job: job.first, command: { kind: 'erase' } },
    release: { turn: job.prepare.turn, first: job.first, opened } });
  const result = await erase([job.first.submissionId]);
  assert.ok(result.ok && result.released);
  await l.settle();
  l.restart(name);
  assert.equal((await erase([crypto.randomUUID()])).ok, false);
  assert.deepEqual(await erase([job.first.submissionId]), result);
  assert.equal(f.container.calls.started.length, 1);
  assert.equal(f.container.api.running, false);
});

test('overlapping terminal erases return the same release receipt for one paid answer', async t => {
  const { l, f, job, s } = await parked(t);
  assert.ok((await job.start()).ok && (await job.claim()).ok);
  const rpc = l.engine(job.ref);
  const send = (command: Exchange) => rpc.engineLink({ op: 'exchange', request: { job: job.first, command } });
  const placeholder = f.grant()!.placeholder;
  assert.ok((await s.engineEgress({ op: 'spend', ...scopeOf(claudeSource), placeholder, seq: 1, model: turn.apiModel })).allow);
  assert.ok((await s.engineEgress({ op: 'report', ...scopeOf(claudeSource), placeholder, report: { seq: 1, state: 'final', responseId: 'fake',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } })).allow);
  assert.ok((await send({ kind: 'result', seq: 2, output: 'shipped' })).ok);
  assert.ok((await send({ kind: 'permit', seq: 3 })).ok);
  const answer = await send({ kind: 'poll' });
  assert.ok(answer.ok);
  assert.deepEqual(answer.reply, { job: job.first, progress: { kind: 'answer', text: 'Order 43: shipped' } });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let erases = 0;
  f.container.state.beforeFetch = async body => {
    if (JSON.parse(body).request?.command.kind !== 'erase') return;
    erases++;
    entered.resolve();
    await resume.promise;
  };
  const erase = () => rpc.engineLink({ op: 'exchange', request: { job: job.first, command: { kind: 'erase' } },
    release: { turn: job.prepare.turn, first: job.first, opened: [job.first.submissionId] } });
  const first = erase();
  await entered.promise;
  const retry = erase();
  await wait(0);
  resume.resolve();
  const [a, b] = await Promise.all([first, retry]);
  assert.ok(a.ok && a.released && a.spent === 1);
  assert.deepEqual(b, a);
  assert.deepEqual(await erase(), a);
  await l.settle();
  assert.equal(erases, 1);
  assert.equal(f.container.calls.killed, 1);
  assert.equal(f.container.inputs.length, 1);
});

test('a stuck drop cannot hide a disposable blank from the third real turn', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(console, 'warn', () => {});
  const { l, f, ticket } = await parked(t);
  f.container.api.destroy = async () => {};
  await l.owner.inspectSlot(ticket, true);
  await l.settle();
  t.mock.timers.tick(61_000);
  await l.owner.alarm();
  await l.settle();
  assert.deepEqual(l.pool().slots.map(s => s.phase), ['dropping', 'parked']);
  const disposable = l.fixtures.get(slotName(l.pool().slots[1]!.ticket))!;
  for (const key of ['one', 'two', 'three']) assert.ok((await l.job(key).claim()).ok, key);
  await l.settle();
  assert.equal(disposable.container.calls.killed, 1);
  assert.ok(f.container.api.running);
  assert.deepEqual(f.container.inputs, []);
  assert.equal(await l.owner.inspectSlot(ticket), null);
  assert.equal([...l.fixtures.values()].filter(x => x.container.api.running).length, 4);
});

test('a revoked turn returns its seat after the inactivity timeout and still retries destruction without authority', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const warn = t.mock.method(console, 'warn', () => {});
  const { l, f, job, name } = await parked(t);
  assert.ok((await job.start()).ok && (await job.claim()).ok);
  const placeholder = f.grant()!.placeholder;
  const destroy = f.container.api.destroy;
  f.container.api.destroy = async () => { throw new Error('failed'); };
  await job.release();
  await l.settle();
  const held = () => (l.storage.value as { held?: Map<string, unknown> } | undefined)?.held?.has(job.ref) ?? false;
  t.mock.timers.tick(9_600_000);
  await l.engine(name).alarm();
  await l.settle();
  assert.ok(held());
  l.restart(name);
  t.mock.timers.tick(60_000);
  const s = l.engine(name);
  await s.alarm();
  await l.settle();
  assert.equal(held(), false);
  assert.equal(f.storage.alarm, Date.now() + 60_000);
  assert.ok(f.container.api.running);
  assert.ok(warn.mock.calls.some(c => c.arguments[0].reason === 'revoked_seat_expired'));
  assert.equal((await s.engineEgress({ op: 'spend', ...scopeOf(claudeSource), placeholder, seq: 1, model: turn.apiModel })).allow, false);
  assert.equal((await s.engineEgress({ op: 'check', placeholder })).allow, false);
  assert.equal((await l.job('hit').claim()).ok, false);
  assert.equal(f.container.inputs.length, 1);
  for (const key of ['one', 'two', 'three', 'four']) assert.ok((await l.job(key).claim()).ok);
  assert.equal([...l.fixtures.values()].filter(x => x.container.api.running).length, 5);
  f.container.api.destroy = destroy;
  t.mock.timers.tick(60_000);
  await s.alarm();
  await l.settle();
  assert.equal(f.container.api.running, false);
  assert.equal((f.storage.value as EngineRecord).slot.phase, 'retired');
});

test('expired first bind is denied even while the owner still confirms the exact ticket', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, s, f, ticket, job } = await parked(t);
  const binding = (await l.owner.pop(payer, job.ref, 'claude-code', job.prepare.readyBy))!;
  await l.settle();
  t.mock.timers.tick(9_675_000);
  assert.deepEqual(await l.owner.inspectSlot(ticket), binding);
  assert.equal((await s.spare({ op: 'forward', binding, prepare: job.prepare, call: job.prepare })).ok, false);
  assert.equal(f.storage.value, undefined);
  assert.equal((f.storage.route as { kind: string }).kind, 'blank');
  await l.settle();
});

test('a late bind cannot write cold from another prepare even when the forwarded claim is valid', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, s, f, job } = await parked(t);
  const binding = (await l.owner.pop(payer, job.ref, 'claude-code', job.prepare.readyBy))!;
  t.mock.timers.tick(30_000);
  await s.alarm();
  await l.settle();
  assert.equal((f.storage.route as { kind: string }).kind, 'bound');
  for (const wrong of [{ turnJobId: 'other' }, { agentId: 'unconfigured' }]) {
    const result = await s.spare({ op: 'forward', binding,
      prepare: { ...job.prepare, turn: { ...job.prepare.turn, ...wrong } },
      call: { op: 'claim', turn: job.prepare.turn, request: { job: job.first, command: startCommand } } });
    assert.equal(result.ok, false);
    assert.equal(f.storage.value, undefined);
  }
});

test('recovered pop checks engine, payer and seat expiry before returning a stored binding', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, job } = await parked(t);
  const pop = () => l.owner.pop(payer, job.ref, 'claude-code', job.prepare.readyBy);
  const binding = (await pop())!;
  await l.settle();
  assert.equal(await l.owner.pop(payer, job.ref, 'codex', job.prepare.readyBy), null);
  const stored = l.pool().bindings.get(job.ref)!;
  stored.ticket.owner = engineOwnerId('other');
  await assert.rejects(pop(), /Wrong owner/);
  l.pool().bindings.set(job.ref, structuredClone(binding));
  assert.deepEqual(await pop(), binding);
  t.mock.timers.tick(9_675_000);
  assert.equal(await pop(), null);
  await l.settle();
});

test('pending routing bounds owner outage retries and stops polling a removed Agent', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const l = lane(t);
  const pop = t.mock.method(l.owner, 'pop', async () => { throw new Error('unreachable'); });
  const job = l.job('outage');
  assert.equal((await job.start()).ok, false);
  const storage = l.fixtures.get(job.ref)!.storage;
  t.mock.timers.tick(75_000);
  await l.engine(job.ref).alarm();
  assert.equal(storage.alarm, Date.now() + 60_000);
  l.env.CHICKPEA_NATIVE_ENGINES = '[]';
  l.restart(job.ref);
  await l.engine(job.ref).alarm();
  assert.equal(storage.alarm, job.prepare.readyBy + 9_660_000);
  t.mock.timers.tick(9_600_000);
  await l.engine(job.ref).alarm();
  assert.equal(storage.route, undefined);
  assert.equal(storage.alarm, null);
  assert.equal(pop.mock.callCount(), 2);
});

for (const early of [false, true]) {
  test('a relay reset polls before redelivery of an accepted tool result, early start ' + early, async t => {
    const { l, job, f } = await parked(t);
    assert.ok((await job.start()).ok);
    const rpc = (call: EngineLinkCall) => l.engine(job.ref).engineLink(call);
    const reader = early ? { consumer: crypto.randomUUID() } : {};
    assert.ok((await rpc({ op: 'claim', turn: job.prepare.turn, request: { job: job.first, command: startCommand },
      ...(early ? { ...reader, attachBy: Date.now() + 10_000 } : {}) })).ok);
    const result = (identity: { consumer?: string }) => rpc({ op: 'exchange', ...identity, request: { job: job.first,
      command: { kind: 'result', seq: 2, output: 'one-private-output' } } });
    assert.ok((await result(reader)).ok);
    l.restart(job.ref);
    if (early) {
      for (const foreign of [{}, { consumer: crypto.randomUUID() }]) {
        assert.deepEqual(await result(foreign), { ok: false, reason: 'no_grant' });
      }
    }
    assert.ok((await result(reader)).ok);
    assert.equal(f.container.calls.posted.filter(m => JSON.stringify(m).includes('one-private-output')).length, 1);
  });
}

test('reconstruction during blank teardown does not refresh the inactivity timer', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(console, 'warn', () => {});
  const { l, f, name, ticket } = await parked(t);
  f.container.api.destroy = async () => {};
  await l.owner.inspectSlot(ticket, true);
  await l.settle();
  const resets = t.mock.method(f.container.api, 'setInactivityTimeout');
  l.restart(name);
  await l.engine(name).alarm();
  await l.settle();
  assert.equal(resets.mock.callCount(), 0);
});

test('a lost terminal reply replays after completion across the job deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, job, f, s } = await parked(t);
  assert.ok((await job.start()).ok && (await job.claim()).ok);
  const rpc = l.engine(job.ref);
  assert.ok((await rpc.engineLink({ op: 'exchange', request: { job: job.first, command: { kind: 'stop' } } })).ok);
  const send = s.spare.bind(s);
  let replies = 0;
  t.mock.method(s, 'spare', async (action: Parameters<typeof send>[0]) => {
    const result = await send(action);
    if (action.op !== 'forward') return result;
    assert.ok(result.ok && result.released);
    if (++replies === 1) {
      await l.settle();
      assert.equal((f.storage.value as EngineRecord).slot.phase, 'retired');
      t.mock.timers.tick(job.first.expiresAt - Date.now());
      throw new Error('network connection lost');
    }
    return result;
  });
  const result = await rpc.engineLink({ op: 'exchange', request: { job: job.first, command: { kind: 'erase' } },
    release: { turn: job.prepare.turn, first: job.first, opened: [job.first.submissionId] } });
  assert.ok(result.ok && result.released);
  assert.equal(replies, 2);
  assert.equal(f.container.calls.killed, 1);
  assert.equal(f.container.calls.posted.filter(m => JSON.stringify(m).includes('"kind":"erase"')).length, 1);
});

test('demand can confirm a backed-off blank is already gone before the next cleanup alarm', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(console, 'warn', () => {});
  const { l, f, ticket } = await parked(t);
  for (const key of ['one', 'two', 'three']) assert.ok((await l.job(key).claim()).ok);
  f.container.api.destroy = async () => {};
  await l.owner.inspectSlot(ticket, true);
  await l.settle();
  t.mock.timers.tick(60_000);
  await l.owner.alarm();
  await l.settle();
  assert.equal(l.pool().slots[0]!.checkAt, Date.now() + 60_000);
  f.container.state.running = false;
  assert.ok((await l.job('four').claim()).ok);
  assert.equal(l.pool().slots.length, 0);
  assert.equal(f.container.calls.started.length, 1);
  assert.equal(f.container.inputs.length, 0);
});

test('the owner probe recovers a revoked seat even if destroy never answers the alarm queue', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, job, f } = await parked(t);
  assert.ok((await job.start()).ok && (await job.claim()).ok);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const returned = Promise.withResolvers<void>();
  t.mock.method(console, 'warn', (event: { reason?: string }) => {
    if (event.reason === 'revoked_seat_expired') returned.resolve();
  });
  f.container.api.destroy = async () => { entered.resolve(); await resume.promise; };
  assert.ok((await job.release()).ok);
  await entered.promise;
  try {
    t.mock.timers.tick(9_675_000);
    await l.owner.alarm();
    await Promise.race([returned.promise, wait(1000, undefined, { ref: false }).then(() => assert.fail('no expired release'))]);
    assert.ok(f.container.api.running);
    const state = await l.storage.get('claims') as { held?: Map<string, unknown> } | undefined;
    assert.ok(!state?.held?.has(job.ref));
  } finally {
    resume.resolve();
    await l.settle();
  }
  assert.equal((f.storage.value as EngineRecord).slot.phase, 'closing');
});

// Real daemon, driver, SDK and discard timer. Only the child executable and
// Linux identity check are fixtures. Container destruction ends the child.
function timedDriver(t: TestContext, mode: 'plain-text' | 'tool' | 'two-calls' = 'plain-text') {
  const dir = mkdtempSync(join(tmpdir(), 'engine-park-'));
  const binary = join(dir, 'claude');
  const fake = join(import.meta.dirname, 'fixtures/claude-code/fake-cli.mjs');
  const report = join(dir, 'report');
  writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${fake}' '${mode}' '${report}' "$@"\n`, { mode: 0o755 });
  const processes: Awaited<ReturnType<typeof prepareExecution>>[] = [];
  const verified: number[] = [];
  const execution: NonNullable<Parameters<typeof setup>[1]> = async (launch, entry) => {
    const handle = await prepareExecution({
      ...launch, ...fixtureLauncher, binary, home: join(dir, 'home-' + processes.length), sweep: () => true,
      uid: process.getuid!(), gid: process.getgid!(), caFile: '/etc/ssl/cert.pem',
      async verify(pid) { verified.push(pid); },
    }, entry);
    processes.push(handle);
    return handle;
  };
  t.after(async () => {
    for (const handle of processes) {
      await handle.stop();
      await handle.erase();
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    execution, processes, verified, report: () => JSON.parse(readFileSync(report, 'utf8')),
    async kill() {
      assert.equal(processes[0]!.disposed!(), false);
      process.kill(verified[0]!, 'SIGKILL');
      for (let i = 0; i < 200 && !processes[0]!.disposed!(); i++) await wait(5);
      assert.ok(processes[0]!.disposed!());
    },
  };
}

// The Slack integration stand-in addresses EngineState directly. Exercise the
// turn relay and the bound spare here. Both can be evicted while Flue owns
// the tool because no link request is outstanding during that wait.
for (const { label, seconds, large, ordinaryStart, idle, stop, keepRelay } of [
  { label: 'early start', seconds: [35] },
  { label: 'early start', seconds: [75] },
  { label: 'early start, only the spare reconstructed', seconds: [75], keepRelay: true },
  { label: 'a second tool', seconds: [75, 1] },
  { label: 'two long tools', seconds: [35, 75] },
  { label: 'silent MCP call', seconds: [400] },
  { label: 'large result near expiry', seconds: [9_599], large: true },
  { label: 'without early start', seconds: [75], ordinaryStart: true },
  { label: 'after the spare expires', seconds: [75], idle: true },
  { label: 'Stop during the tool', seconds: [75], stop: true },
]) {
  test(`engine recovery during a tool lasting ${seconds.join(' then ')} seconds, ${label}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const driver = timedDriver(t, seconds.length === 2 ? 'two-calls' : 'tool');
    const l = lane(t, driver.execution, idle ? engineSandboxId('slow') : undefined);
    await l.owner.pop(payer, engineSandboxId('seed'), 'claude-code', Date.now() + 15_000);
    await l.settle();
    if (idle) {
      const blank = l.fixtures.get(l.spare())!;
      t.mock.timers.tick(QUIET);
      await l.owner.alarm();
      await l.settle();
      assert.equal(blank.container.calls.killed, 1);
    }
    const { ref, prepare, start, first } = l.job('slow');
    const name = idle ? ref : l.spare();
    assert.ok((await start()).ok);
    await l.settle();
    const f = l.fixtures.get(name)!;
    const rpc = (call: EngineLinkCall) => l.engine(ref).engineLink(call);
    const { turnJobId } = prepare.turn;
    const host = engineHost(undefined, turnJobId, { sandbox: { engineLink: rpc } });
    assert.ok(host.authorizeSource!(claudeSource));

    const envelope = serializeCurrentRequestEnvelope('Lookup', false, 'U1', '123.000001', { schemaVersion: 2 });
    const message = `<slack_message type="slack.message" turnJobId="${turnJobId}" slackUserId="U1" messageTs="123.000001">\nLookup\n${envelope}\n</slack_message>`;
    const command = { ...startCommand, turn: { ...startCommand.turn, message, exactReadHistory: true as const } };
    const messages: Message[] = [
      { role: 'system', timestamp: 0, content: command.turn.instructions,
        toolsAdded: command.turn.reads.map(({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema })) },
      { role: 'user', timestamp: 0, content: message },
    ];
    // Mirror the runner's claim and its first spend before the host attaches.
    first.expiresAt = Date.now() + ENGINE_TURN_MAX_MS;
    const early = idle || ordinaryStart ? undefined : {
      executionId: first.submissionId, permit: 1 as const, expiresAt: first.expiresAt,
      attachBy: Date.now() + 10_000, lastInputAt: Date.now(), digests: commandDigests(first, command),
    };
    const release = { op: 'release' as const, turn: prepare.turn, first, opened: [first.submissionId] };
    const placeholder = f.container.launches[0]!.placeholder;
    const spend = () => l.engine(name).engineEgress({ op: 'spend', ...scopeOf(claudeSource), placeholder, seq: 1, model: turn.apiModel });
    if (early) {
      assert.ok((await rpc({ op: 'claim', turn: prepare.turn, request: { job: first, command }, attachBy: early.attachBy })).ok);
      assert.ok((await spend()).allow);
      assert.ok((await l.engine(name).engineEgress({ op: 'report', ...scopeOf(claudeSource), placeholder, report: {
        seq: 1, state: 'final', responseId: 'first', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      } })).allow);
    }

    let results = 0;
    const harness = new SlackHarnessTurn({
      turnJobId, tools: 'mounted', open: () => host.open(prepare.turn, undefined, undefined, early),
      async authorize(phase) {
        const fresh = scopedCall({ op: 'claim', turn: prepare.turn, request: { job: first, command } });
        assert.ok(fresh.op === 'claim' && host.authorizeSource!(fresh.source!));
        if (phase === 'result') results++;
        if (phase === 'answer') assert.equal((await spend()).allow, false, 'answer already fenced spend');
        return true;
      },
      cleanup: { terminal: () => true, release: () => host.release() },
    });
    const signal = new AbortController().signal;
    const output = large ? 'x'.repeat(50_000) : 'ready';
    for (const [index, duration] of seconds.entries()) {
      const step = await harness.step(messages, signal);
      assert.equal(step.kind, 'tool');
      assert.equal(host.takeReport()?.seq, early && index === 0 ? 1 : undefined);
      const { session, consumer } = f.grant()!;
      assert.equal(session, 'open');
      assert.equal((await spend()).allow, false, 'no unused credit during a tool');
      // The fake CLI has no idle watchdog. Model the pinned client's observed
      // silent-call cutoff unless the SDK registered a per-server timeout.
      let premature: Promise<void> | undefined;
      const watchdog = setTimeout(() => {
        premature = (async () => {
          assert.equal((await spend()).allow, false, 'no credit for an idle error continuation');
        })();
      }, driver.report().serverTimeout ?? 330_000);
      const end = Date.now() + duration * 1000;
      const tool = new Promise<string>(resolve => setTimeout(() => resolve(output), duration * 1000));
      if (early && index === 0) {
        t.mock.timers.tick(15_000);
        assert.ok((await rpc({ ...release, unattachedOnly: true })).ok);
      }
      if (duration > 1) {
        if (!keepRelay) l.restart(ref);
        if (name !== ref) l.restart(name);
      }
      if (stop) {
        t.mock.timers.tick(20_000);
        assert.ok(consumer);
        assert.ok((await rpc({ ...release, stop: true })).ok);
        await l.settle();
        assert.equal(f.container.calls.killed, 1);
        assert.equal(f.grant(), undefined);
        assert.equal((await spend()).allow, false);
        clearTimeout(watchdog);
        t.mock.timers.tick(end - Date.now());
        const late = await rpc({ op: 'exchange', consumer, request: { job: first,
          command: { kind: 'result', seq: 2, output: await tool } } });
        assert.equal(late.ok, false);
        break;
      }
      t.mock.timers.tick(end - Date.now());
      clearTimeout(watchdog);
      await premature;
      assert.equal(premature, undefined, 'client sent an idle error continuation before the tool returned');
      const args = { order: String(43 + index) };
      assert.deepEqual(step.args, args);
      messages.push(fauxAssistantMessage(fauxToolCall(step.name, args, { id: step.callId }), { stopReason: 'toolUse' }),
        { role: 'toolResult', toolName: step.name, toolCallId: step.callId, timestamp: Date.now(),
          isError: false, content: [{ type: 'text', text: await tool }] });
    }
    if (!stop) {
      const answer = await harness.step(messages, signal);
      assert.equal(answer.kind, 'answer');
      assert.ok(answer.text.endsWith(output));
      assert.equal(results, seconds.length);
      assert.deepEqual(driver.report().calls.map((c: { result: { content: { text: string }[] } }) => c.result.content[0]!.text),
        seconds.map(() => output));
    }
    await harness.close();
    assert.ok(await host.release());
    await l.settle();
    const commands = f.container.calls.posted.map(m => (m.request as { command: Exchange } | undefined)?.command.kind);
    assert.equal(f.container.calls.posted.filter(m => m.kind === 'claim').length, 1);
    assert.equal(commands.filter(k => k === 'result').length, stop ? 0 : seconds.length);
    assert.equal(commands.filter(k => k === 'stop').length, stop ? 1 : 0);
    assert.equal(commands.filter(k => k === 'erase').length, 1);
    assert.equal(f.container.calls.killed, 1);
    assert.equal(f.grant(), undefined);
    assert.equal((await spend()).allow, false);
  });
}

for (const age of [1, 16, 60, 290, 301, 'before bind', 'before claim', 'during claim'] as const) {
  test('real parked driver lifecycle at ' + age, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const driver = timedDriver(t);
    const l = lane(t, driver.execution);
    const seed = () => l.owner.pop(payer, engineSandboxId('seed'), 'claude-code', Date.now() + 15_000);
    assert.equal(await seed(), null);
    await l.settle();
    const name = l.spare();
    const f = l.fixtures.get(name)!;
    const destroy = f.container.api.destroy;
    f.container.api.destroy = async () => {
      await driver.processes.at(-1)!.stop();
      await driver.processes.at(-1)!.erase();
      await destroy();
    };
    const seconds = typeof age === 'number' ? age : 16;
    for (let i = 30; i <= seconds; i += 30) {
      t.mock.timers.tick(30_000);
      l.restart(name);
      await l.owner.alarm();
      await l.settle();
      if (i < 300) assert.equal(l.spare(), name);
    }
    t.mock.timers.tick(seconds % 30 * 1000);
    assert.equal(l.fixtures.size, 1);
    assert.equal(f.container.calls.started.length, 1);
    assert.deepEqual(driver.report().parked, []);
    assert.equal(driver.report().stdin, undefined);
    assert.equal(driver.report().systemPrompt, undefined);
    if (age === 'before bind') await driver.kill();
    const job = l.job('real');
    assert.ok((await job.start()).ok);
    await l.settle();
    if (age === 301 || age === 'before bind') {
      const reason = age === 301 ? 'expired' : 'proof_lost';
      assert.ok(l.logs.mock.calls.flatMap(c => c.arguments[0]?.spans ?? []).some(s => s.phase === 'spare_drop' && s.reason === reason));
      assert.ok(driver.processes[0]!.disposed!());
      assert.equal(f.container.calls.killed, 1);
      assert.equal(l.pool().bindings.has(job.ref), false);
      assert.equal(l.fixtures.get(job.ref)!.container.calls.started.length, 1);
      return;
    }
    assert.equal(slotName(l.pool().bindings.get(job.ref)!.ticket), name);
    const spans = l.logs.mock.calls.flatMap(c => c.arguments[0]?.spans ?? []);
    assert.ok(spans.some(s => s.phase === 'spare_age' && s.ageMs === seconds * 1000));
    assert.equal(driver.verified.length, 2 + Math.floor(seconds / 30));
    if (age === 'before claim') await driver.kill();
    if (age === 'during claim') f.container.state.beforeFetch = async body => {
      if (JSON.parse(body).kind !== 'claim') return;
      f.container.state.beforeFetch = undefined;
      await driver.kill();
    };
    let result = await job.claim();
    assert.ok(result.ok);
    const cold = typeof age === 'string';
    assert.equal(result.found, cold ? 'none' : 'parked');
    assert.equal(f.grant()?.launches, cold ? 2 : 1);
    for (let i = 0; i < 10; i++) {
      assert.ok(result.ok);
      const progress = readProgress(job.first, result.reply);
      if (progress.kind === 'answer') break;
      assert.ok(progress.kind === 'running' || progress.kind === 'model');
      const command = progress.kind === 'model' ? { kind: 'permit' as const, seq: progress.seq } : { kind: 'poll' as const };
      result = await l.engine(job.ref).engineLink({ op: 'exchange', request: { job: job.first, command } });
    }
    assert.ok(result.ok);
    assert.deepEqual(readProgress(job.first, result.reply), { kind: 'answer', text: 'OK' });
    assert.equal(new Set(driver.verified).size, cold ? 2 : 1);
    assert.ok((await job.release()).ok);
    await l.settle();
    if (cold) {
      const reason = age === 'during claim' ? 'gone' : 'proof_lost';
      assert.ok(l.logs.mock.calls.flatMap(c => c.arguments[0]?.spans ?? []).some(s => s.phase === 'claim_fallback' && s.reason === reason));
    }
  });
}

test('turn-specific Claude discard still fires at 15s and daemon loss charges a cold launch', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const driver = timedDriver(t);
  const f = setup(t, driver.execution);
  assert.ok((await f.link({ op: 'prepare', turn, engine: 'claude-code', readyBy: Date.now() + 15_000 })).ok);
  t.mock.timers.tick(15_000);
  assert.ok(driver.processes[0]!.disposed!());
  await driver.processes[0]!.erase();
  // Keep the companion clock behind the daemon to expose a stale parked record.
  const job = jobFor();
  assert.ok((await f.claimAndPermit({ op: 'claim', turn, request: { job, command: startCommand } })).ok);
  assert.equal(f.grant()?.launches, 2);
  assert.deepEqual(await f.progress(job, { kind: 'poll' }), { kind: 'answer', text: 'OK' });
});

test('demand after five quiet minutes cannot renew an expired blank ahead of its alarm', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, name, f } = await parked(t);
  t.mock.timers.tick(QUIET + 1);
  const late = l.job('late');
  assert.ok((await late.start()).ok);
  await l.settle();
  assert.equal(f.container.calls.killed, 1);
  assert.equal(l.pool().bindings.has(late.ref), false);
  assert.notEqual(l.spare(), name);
});

test('a probe cannot bind a sibling after its candidate loses the seat', async t => {
  const l = await burst(t);
  const s = l.engine(l.spare());
  const ticket = l.pool().slots[0]!.ticket;
  const sibling = l.pool().slots[1]!.ticket;
  const job = l.job('probe-race');
  const send = s.spare.bind(s);
  t.mock.method(s, 'spare', async (action: Parameters<typeof send>[0]) => {
    const result = await send(action);
    if (action.op === 'probe') await l.owner.inspectSlot(ticket, true);
    return result;
  });
  assert.ok((await job.start()).ok);
  await l.settle();
  assert.equal(await l.owner.inspectSlot(sibling), 'parked');
  assert.equal(l.pool().bindings.has(job.ref), false);
  assert.equal(l.fixtures.get(job.ref)!.container.calls.started.length, 1);
});

test('a lost heartbeat alone does not churn a blank but a bind without proof must miss', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { l, name, f } = await parked(t);
  f.container.state.reachable = false;
  l.restart(name);
  t.mock.timers.tick(30_000);
  await l.engine(name).alarm();
  await l.owner.alarm();
  await l.settle();
  assert.equal(l.spare(), name);
  assert.equal(f.container.calls.killed, 0);
  const job = l.job('unproved');
  assert.ok((await job.start()).ok);
  await l.settle();
  assert.equal(l.pool().bindings.has(job.ref), false);
  assert.equal(f.container.calls.killed, 1);
  assert.equal(f.container.inputs.length, 0);
});

test('a joined turn that loses its process awaiting permit one finishes on the charged cold launch', async t => {
  const driver = timedDriver(t);
  const f = setup(t, driver.execution);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.container.state.verify = async () => { entered.resolve(); await resume.promise; };
  const prepare = f.link({ op: 'prepare', turn, engine: 'claude-code', readyBy: Date.now() + 15_000 });
  await entered.promise;
  const job = jobFor();
  const claim = f.link({ op: 'claim', turn, request: { job, command: startCommand } });
  await wait(0);
  resume.resolve();
  assert.ok((await prepare).ok);
  const opened = await claim;
  assert.ok(opened.ok && opened.found === 'booting');
  await driver.kill();
  assert.equal((await f.progress(job, { kind: 'permit', seq: 1 })).kind, 'running');
  assert.equal(f.grant()?.launches, 2);
  assert.deepEqual(await f.progress(job, { kind: 'poll' }), { kind: 'answer', text: 'OK' });
});

for (const phase of ['poll', 'result', 'before attach', 'erase', 'consumer stop', 'consumer erase']) {
  test('exact early Stop joins cancellation and returns one cleanup receipt during ' + phase, async t => {
    const { l, f, job, s } = await parked(t);
    const rpc = l.engine(job.ref);
    assert.ok((await job.start()).ok);
    const claim = { op: 'claim' as const, turn: job.prepare.turn, request: { job: job.first, command: startCommand },
      attachBy: Date.now() + 10_000 };
    const consumer = crypto.randomUUID();
    assert.ok((await rpc.engineLink(claim)).ok);
    const placeholder = f.grant()!.placeholder;
    const spend = () => s.engineEgress({ op: 'spend', ...scopeOf(claudeSource), placeholder, seq: 1, model: turn.apiModel });
    assert.ok((await spend()).allow);
    const report = { seq: 1, state: 'started' as const, responseId: 'cut',
      usage: { input: 12, output: 1, cacheRead: 3, cacheWrite: 0 } };
    assert.ok((await s.engineEgress({ op: 'report', ...scopeOf(claudeSource), placeholder, report })).allow);
    if (phase !== 'before attach') assert.ok((await rpc.engineLink({ ...claim, consumer })).ok);
    const release = { turn: claim.turn, first: job.first, opened: [job.first.submissionId] };
    const cancel = () => rpc.engineLink({ op: 'release', ...release, stop: true });
    const send = (command: Exchange) => rpc.engineLink({ op: 'exchange', consumer, request: { job: job.first, command } });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const commands: string[] = [];
    f.container.state.beforeFetch = async body => {
      const kind = JSON.parse(body).request?.command.kind;
      commands.push(kind);
      if (kind === phase || 'consumer ' + kind === phase) { entered.resolve(); await resume.promise; }
    };
    if (phase === 'consumer erase') assert.ok((await send({ kind: 'stop' })).ok);
    const pending = phase === 'consumer stop' ? send({ kind: 'stop' }) :
      phase === 'consumer erase' ? send({ kind: 'erase' }) :
      phase === 'result' ? send({ kind: 'result', seq: 2, output: 'shipped' }) :
      phase === 'poll' ? send({ kind: 'poll' }) : cancel();
    if (phase !== 'before attach') await entered.promise;
    const first = cancel();
    const second = cancel();
    await wait(0);
    assert.equal((await s.engineEgress({ op: 'check', placeholder })).allow, false);
    const stop = phase === 'before attach' ? undefined : send({ kind: 'stop' });
    resume.resolve();
    const original = await pending;
    if (phase.startsWith('consumer')) assert.ok(original.ok);
    for (const result of await Promise.all([first, second])) {
      assert.ok(result.ok);
      if (phase === 'before attach') assert.equal(result.spent, 1);
    }
    if (stop) {
      const ack = await stop;
      assert.ok(ack.ok);
      assert.deepEqual(ack.report, report);
      assert.equal(readProgress(job.first, ack.reply).kind, 'stopped');
      const erased = await send({ kind: 'erase' });
      assert.ok(erased.ok && readProgress(job.first, erased.reply).kind === 'erased');
    }
    await l.settle();
    assert.deepEqual(commands.filter(k => k === 'stop' || k === 'erase'), ['stop', 'erase']);
    assert.equal(f.container.calls.killed, 1);
    assert.equal(f.grant(), undefined);
    assert.equal((await spend()).allow, false);
    assert.equal((await rpc.engineLink({ ...claim, consumer })).ok, false);
  });
}

for (const attached of [false, true]) {
  test('a durable Stop fence denies ' + (attached ? 'poll and result' : 'late attach') + ' before cleanup', async t => {
    const { l, f, job } = await parked(t);
    const rpc = l.engine(job.ref);
    assert.ok((await job.start()).ok);
    const claim = { op: 'claim' as const, turn: job.prepare.turn, request: { job: job.first, command: startCommand },
      attachBy: Date.now() + 10_000 };
    const consumer = crypto.randomUUID();
    assert.ok((await rpc.engineLink(claim)).ok);
    if (attached) assert.ok((await rpc.engineLink({ ...claim, consumer })).ok);
    const release = { op: 'release' as const, turn: claim.turn, first: job.first, opened: [job.first.submissionId], stop: true as const };
    f.container.state.beforeFetch = async () => { throw new Error('lost stop'); };
    assert.equal((await rpc.engineLink(release)).ok, false);
    assert.ok(f.grant()?.cancelAt);
    f.container.state.beforeFetch = undefined;
    const before = f.container.calls.fetched;
    if (attached) {
      for (const command of [{ kind: 'poll' }, { kind: 'result', seq: 2, output: 'ok' }] as const) {
        assert.deepEqual(await rpc.engineLink({ op: 'exchange', consumer, request: { job: job.first, command } }),
          { ok: false, reason: 'no_grant' });
      }
    } else assert.deepEqual(await rpc.engineLink({ ...claim, consumer }), { ok: false, reason: 'no_grant' });
    assert.equal(f.container.calls.fetched, before);
    assert.ok((await rpc.engineLink(release)).ok);
    await l.settle();
    if (attached) for (const kind of ['stop', 'erase'] as const) {
      const replay = (reader: string, first = job.first) =>
        rpc.engineLink({ op: 'exchange', consumer: reader, request: { job: first, command: { kind } } });
      assert.ok((await replay(consumer)).ok);
      assert.equal((await replay(crypto.randomUUID())).ok, false);
      assert.equal((await replay(consumer, { ...job.first, expiresAt: job.first.expiresAt - 1 })).ok, false);
    }
  });
}

test('a bound spare confirms history only through a current daemon and relay', async t => {
  for (const peer of ['daemon', 'relay', 'current']) {
    const l = lane(t, undefined, undefined, peer !== 'daemon');
    await l.owner.pop(payer, engineSandboxId('seed'), 'claude-code', Date.now() + 15_000);
    await l.settle();
    const name = l.spare();
    const spare = l.engine(name);
    const send = spare.spare.bind(spare);
    if (peer === 'relay') t.mock.method(spare, 'spare', (action: Parameters<typeof send>[0]) => {
      if (action.op === 'forward') Reflect.deleteProperty(action, 'history');
      return send(action);
    });
    const job = l.job('follow-up');
    const result = await job.start();
    assert.ok(result.ok);
    assert.equal(Reflect.get(result, 'history'), peer === 'current' ? true : undefined, peer);
    assert.equal(l.fixtures.get(name)!.grant(), undefined);
    await job.release();
    await l.settle();
  }
});

test('a page relay requires the existing binding and never attaches a spare for a render', async t => {
  const { SpareRouter } = await import('../src/sandbox/native/engine-spare.ts');
  const { EngineState } = await import('../src/sandbox/native/engine-container.ts');
  const { randomUUID } = await import('node:crypto');
  const l = lane(t);
  const { first, ref, prepare: input } = l.job('page-relay');
  const prepare = scopedCall(input) as Prepare;
  const binding = { ref, readyBy: prepare.readyBy, expiresAt: prepare.readyBy + 60_000,
    ticket: { owner: payer, id: randomUUID(), engine: 'claude-code' as const, provider: 'anthropic/' } };
  const call = { op: 'render' as const, deploymentId: claudeSource.installationId, job: first, boot: randomUUID(), seq: 2, page: 1, pages: 1,
    pdf: new TextEncoder().encode('%PDF-1.7') };
  const action = { op: 'forward' as const, pdfPage: true as const, prepare, binding, call };
  const { storage, deps } = setup(t);
  const state = new EngineState(deps);
  const link = t.mock.method(state, 'link', async () => ({ ok: true as const }));
  const router = new SpareRouter({ storage, owner: () => l.owner, engine: l.engine,
    here: () => true, eligible: () => true, configured: () => true }, deps, state);
  const logs = t.mock.method(console, 'info', () => {});
  const refused = () => logs.mock.calls.map(({ arguments: [line] }) => line as Record<string, unknown>)
    .filter(line => line?.event === 'chickpea.native_engine.page_render').map(line => [line.process, line.outcome, line.reason]);
  assert.equal((await router.spare(action)).ok, false);
  storage.route = { kind: 'bound', bound: binding };
  assert.equal((await router.spare({ op: 'forward', prepare, binding, call })).ok, false);
  assert.equal((await router.spare({ ...action, retry: true })).ok, false);
  assert.equal((await router.spare({ ...action, binding: { ...binding, ref: engineSandboxId('foreign') } })).ok, false);
  assert.equal((await router.spare({ ...action, call: { ...call, page: 0 } })).ok, false);
  assert.equal(link.mock.callCount(), 0);
  // One companion line for each refusal, since main's own lines do not reach a lane's tail.
  assert.deepEqual(refused(), Array(5).fill(['companion', 'refused', 'relay']));
  assert.ok((await router.spare(action)).ok);
  assert.equal(link.mock.callCount(), 1);
  assert.equal(storage.writes, 0);
});

test('a render never chooses a route or retries a disconnected spare', async t => {
  const { randomUUID } = await import('node:crypto');
  const l = lane(t);
  const job = l.job('page-router');
  const router = l.engine(job.ref);
  const storage = l.fixtures.get(job.ref)!.storage;
  const call = { op: 'render' as const, job: job.first, boot: randomUUID(), seq: 2, page: 1, pages: 1,
    pdf: new TextEncoder().encode('%PDF-1.7') };
  const pops = t.mock.method(l.owner, 'pop');
  const refused = () => l.logs.mock.calls.map(({ arguments: [line] }) => line as Record<string, unknown>)
    .filter(line => line?.event === 'chickpea.native_engine.page_render').map(line => [line.process, line.outcome, line.reason]);
  assert.equal((await router.engineLink(call)).ok, false);
  assert.deepEqual(refused(), [['companion', 'refused', 'state']]);
  assert.equal(storage.route, undefined);
  storage.route = { kind: 'pending', prepare: job.prepare };
  l.restart(job.ref);
  l.logs.mock.resetCalls();
  assert.equal((await l.engine(job.ref).engineLink(call)).ok, false);
  assert.deepEqual(refused(), [['companion', 'refused', 'route']]);
  assert.equal(pops.mock.callCount(), 0);
  assert.equal(storage.writes, 0);
  l.restart(job.ref);
  const ticket = { owner: payer, id: randomUUID(), engine: 'claude-code' as const };
  storage.route = { kind: 'remote', prepare: job.prepare,
    bound: { ticket, ref: job.ref, readyBy: job.prepare.readyBy, expiresAt: job.prepare.readyBy + 60_000 } };
  const forwarded = t.mock.method(l.engine(slotName(ticket)), 'spare', async () => {
    throw Object.assign(new Error('lost'), { retryable: true });
  });
  l.logs.mock.resetCalls();
  assert.equal((await l.engine(job.ref).engineLink(call)).ok, false);
  assert.deepEqual(refused(), [['companion', 'refused', 'relay']]);
  assert.equal(forwarded.mock.callCount(), 1);
  assert.deepEqual(forwarded.mock.calls[0]?.arguments[0], { op: 'forward', pdfPage: true, media: true,
    history: true, followUp: true, maxImageBytes: 8388608, binding: (storage.route as { bound: unknown }).bound,
    prepare: job.prepare, call: scopedCall(call) });
});

for (const engine of ['claude-code', 'codex'] as const) test(engine + ' workspace page render preserves authority across direct, spare and rebuilt engines', async t => {
  const source = engine === 'codex' ? codexSource : claudeSource;
  const { JpegEncoder } = await import('image-in-browser/lib/src/formats/jpeg-encoder.js');
  const { MemoryImage } = await import('image-in-browser/lib/src/image/image.js');
  const jpeg = new JpegEncoder(80).encode({ image: new MemoryImage({ width: 8, height: 8, numChannels: 3 }) });
  const command = { ...startCommand, turn: { ...startCommand.turn, reads: [{ ...startCommand.turn.reads[0]!, name: 'read_slack_file' }] } };
  const pdf = new TextEncoder().encode('%PDF-1.7 synthetic');
  // An early claim needs a full seat, so every early start is a spare hit.
  for (const path of ['cold', 'cold, rebuilt', 'spare', 'early spare', 'early spare, concurrent', 'early spare, attach rebuilt',
    'early spare, spare rebuilt', 'early spare, relay rebuilt']) {
    let renders = 0;
    const spare = path.includes('spare');
    const l = (engine === 'codex' ? codexLane : lane)(t, async () => ({
      async verifyParked() { return 0; },
      async execute(current, permit) {
        await permit();
        return current.reads[0]!.call({ file: 'file:1', page: 2 });
      },
      async stop() { return true; },
      async erase() {},
    }), spare ? undefined : engineSandboxId('page'), false, async () => { renders++; return jpeg.slice(); });
    if (spare) {
      await l.owner.pop(payer, engineSandboxId('seed'), engine, Date.now() + 15_000);
      await l.settle();
    }
    const { ref, prepare: claude, first: claudeJob } = l.job('page');
    const prepare = engine === 'codex'
      ? { ...claude, engine, turn: { ...claude.turn, engine, agentId: 'agent_b', apiModel: 'gpt-5.5' } } : claude;
    const first = engine === 'codex' ? { ...claudeJob, harness: engine, fundingId: 'openai/', model: 'openai/gpt-5.5' } : claudeJob;
    const name = spare ? l.spare() : ref;
    assert.ok((await l.engine(ref).engineLink(prepare)).ok);
    await l.settle();
    const rpc = () => connectEngine({
      CHICKPEA_NATIVE_ENGINES: l.env.CHICKPEA_NATIVE_ENGINES,
      ENGINE: { idFromName: id, get: () => l.engine(ref) } }, ref);
    const host = engineHost(undefined, prepare.turn.turnJobId, { sandbox: { engineLink: call => rpc().engineLink(call) } });
    assert.ok(host.authorizeSource!(source));
    first.expiresAt = Date.now() + ENGINE_TURN_MAX_MS;
    const early = path.startsWith('early') ? { executionId: first.submissionId, permit: 1 as const, expiresAt: first.expiresAt,
      attachBy: Date.now() + 10_000, lastInputAt: Date.now(), digests: commandDigests(first, command) } : undefined;
    // Dispatch does not wait for the early claim, so the attach can overtake it.
    const claimed = early && rpc().engineLink({ op: 'claim', source, turn: prepare.turn,
      request: { job: first, command }, attachBy: early.attachBy });
    if (claimed && !path.endsWith('concurrent')) assert.ok((await claimed).ok);
    // The early claim and the turn's attach can reach different isolates.
    if (path.endsWith('attach rebuilt')) l.restart(name);
    const link = host.open(prepare.turn, undefined, undefined, early);
    await link.exchange({ job: link.job, command });
    if (claimed) assert.ok((await claimed).ok, path);
    assert.ok(link.renderPage, path);
    const attached = l.logs.mock.calls.map(({ arguments: [line] }) => line as Record<string, unknown>)
      .filter(line => line?.event === 'chickpea.native_engine.early_attach');
    assert.deepEqual(attached.map(line => line.pages), early ? [true] : [], path);
    let progress = readProgress(link.job, await link.exchange({ job: link.job, command: { kind: 'permit', seq: 1 } }));
    while (progress.kind === 'running') progress = readProgress(link.job, await link.exchange({ job: link.job, command: { kind: 'poll' } }));
    assert.ok(progress.kind === 'read');
    // The pending read is named once with a fixed word, however often a poll reports it again.
    assert.equal(readProgress(link.job, await link.exchange({ job: link.job, command: { kind: 'poll' } })).kind, 'read');
    assert.deepEqual(l.logs.mock.calls.map(({ arguments: [line] }) => line as Record<string, unknown>)
      .filter(line => line?.event === 'chickpea.native_engine.page_read'),
    [{ event: 'chickpea.native_engine.page_read', process: 'companion', request: 'page',
      flueSubmissionRef: opaqueId('fluesubmission', prepare.turn.flueSubmissionId) }], path);
    const fixture = l.fixtures.get(name)!;
    const before = structuredClone(fixture.grant()!);
    assert.deepEqual(before.source, source);
    assert.equal(before.permittedSeq, 1);
    assert.equal(before.spent, 0);
    const posted = fixture.container.calls.posted;
    const offset = posted.length;
    // Flue owns the read while the PDF downloads. Either object can be rebuilt then.
    if (path.endsWith('spare rebuilt') || path === 'cold, rebuilt') l.restart(name);
    if (path.endsWith('relay rebuilt')) l.restart(ref);
    const main = t.mock.method(l.engine(ref), 'engineLink');
    const forwards = spare ? t.mock.method(l.engine(name), 'spare') : undefined;
    l.logs.mock.resetCalls();
    assert.equal(await link.renderPage(progress.seq + 1, pdf, 2, 2), undefined, path);
    assert.equal(await link.renderPage(progress.seq, pdf, 1, 2), undefined, path);
    assert.deepEqual(await link.renderPage(progress.seq, pdf, 2, 2), jpeg, path);
    assert.equal(renders, 1, path);
    assert.equal(main.mock.callCount(), 3);
    for (const { arguments: args } of main.mock.calls) {
      const [render] = args;
      assert.deepEqual(args.slice(1), []);
      assert.ok(render.op === 'render' && !('source' in render) && !('requiresMember' in render));
      assert.deepEqual(Object.keys(splitThinkingBudget(render)), ['call']);
      assert.ok(joinThinkingBudget(splitThinkingBudget(render).call) === render);
    }
    if (forwards) {
      assert.equal(forwards.mock.callCount(), 3);
      for (const { arguments: [forward] } of forwards.mock.calls) {
        assert.ok(forward.op === 'forward' && forward.call.op === 'render' && !('source' in forward) && !('source' in forward.call));
      }
    }
    const commands = posted.slice(offset).map(entry => (entry.request as { command?: { kind: string } })?.command?.kind);
    assert.equal(commands.filter(kind => kind === 'poll').length, path === 'cold, rebuilt' || path.endsWith('spare rebuilt') ? 1 : 0);
    assert.ok(!commands.includes('permit'));
    const after = fixture.grant()!;
    assert.deepEqual(after.source, before.source);
    assert.equal(after.permittedSeq, before.permittedSeq);
    assert.equal(after.closedSeq, before.closedSeq);
    assert.equal(after.spentSeq, before.spentSeq);
    assert.equal(after.spent, before.spent);
    assert.ok(!JSON.stringify([posted, l.logs.mock.calls]).includes(source.accessEnvelope.ciphertext));
    const lines = l.logs.mock.calls.map(({ arguments: [line] }) => line as Record<string, unknown>)
      .filter(line => line?.event === 'chickpea.native_engine.page_render');
    assert.deepEqual(lines.map(({ process, outcome, reason }) => [process, outcome, reason]), [
      ['companion', 'refused', 'read'], ['main', 'refused', 'no_grant'],
      ['companion', 'refused', 'read'], ['main', 'refused', 'no_grant'],
      ['companion', 'ok', undefined],
    ], path);
    await host.release();
    await l.settle();
  }
});

for (const strip of ['seal', 'acknowledgement']) test('Codex relay refuses a stripped ' + strip, async t => {
  const l = codexLane(t);
  await l.owner.pop(payer, engineSandboxId('seed'), 'codex', Date.now() + 15_000);
  await l.settle();
  const { ref, prepare, first } = l.job('workspace');
  const target = { ...prepare.turn, engine: 'codex' as const, agentId: 'agent_b', apiModel: 'gpt-5.5' };
  const relay = l.engine(ref);
  const spare = l.engine(l.spare());
  assert.ok((await relay.engineLink({ ...prepare, turn: target, engine: 'codex' })).ok);
  await l.settle();
  const forward = spare.spare.bind(spare);
  let calls = 0, acknowledged = false;
  spare.spare = async action => {
    if (action.op !== 'forward' || action.call.op !== 'claim') return forward(action);
    calls++;
    if (strip === 'seal') delete action.call.source;
    const result = await forward(action);
    if (strip === 'acknowledgement') {
      acknowledged = result.ok && result.sourceVersion === 1;
      if (result.ok) delete result.sourceVersion;
    }
    return result;
  };
  const job = { ...first, harness: 'codex', fundingId: 'openai/', model: 'openai/gpt-5.5' };
  // Inspect the relay's own answer before main can independently reject it.
  const projected = splitThinkingBudget({ op: 'claim', source: codexSource, deploymentId: codexSource.installationId,
    turn: target, request: { job, command: startCommand } });
  const result = await relay.engineLink(projected.call, projected.maxThinkingTokens);
  assert.equal(result.ok, false);
  assert.equal(calls, 1);
  assert.equal(acknowledged, strip === 'acknowledgement');
});

test('a blank checks startup scope before local egress and a stopped object checks vacancy scope', async t => {
  const { l, s, f } = await parked(t);
  const check = { op: 'check' as const, placeholder: f.container.launches[0]!.placeholder };
  assert.deepEqual(await s.engineEgress(check, true), { allow: true, seq: 0 });
  assert.equal((await s.engineEgress({ ...check, installationId: 'other' }, true)).allow, false);
  const stopped = l.engine(engineSandboxId('stopped'));
  assert.ok((await stopped.spare({ op: 'vacant' })).ok);
  assert.equal((await stopped.spare({ op: 'vacant', installationId: 'other' })).ok, false);
});
