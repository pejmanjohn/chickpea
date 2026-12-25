import { opaqueId } from '../src/work/opaque-id.ts';
import { installation, claudeSource, workspaceSource } from './fixtures/workspace-source.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { engineOwnerCap, engineOwnerId, engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import type { EngineLinkCall, EngineRecord, OwnerRpc } from '../src/sandbox/native/engine-contract.ts';
import { engineHost } from '../src/sandbox/native/engine-host.ts';
import { jobFor, setup, startCommand, turn } from './fixtures/engine-container.ts';
import { EngineMemory } from './fixtures/engine-storage.ts';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'cloudflare:workers') return next(specifier, context);
    const source = 'export class DurableObject { constructor(ctx) { this.ctx = ctx; } }';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
});
const { EngineOwner } = await import('../src/sandbox/native/engine-owner.ts').finally(() => hooks.deregister());

function counter(storage = new EngineMemory()) {
  let tail = Promise.resolve();
  const ctx = {
    storage,
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const result = tail.then(fn);
      tail = result.then(() => {}, () => {});
      return result;
    },
  };
  return { storage, rpc: new EngineOwner(ctx as never, {}) };
}

function lane(t: TestContext, cap = 2) {
  const owners = new Map<string, ReturnType<typeof counter>>();
  function owner(id: string) {
    if (!owners.has(id)) owners.set(id, counter());
    return owners.get(id)!;
  }
  function instance(id: string, agentId = turn.agentId, workspace = installation) {
    const fixture = setup(t);
    const target = { ...turn, turnJobId: id, instanceId: 'thread-' + id, agentId, installation: workspace };
    const ref = engineSandboxId(id);
    const job = { ...jobFor(), hostId: ref, instanceId: target.instanceId };
    fixture.deps.owner = name => owner(name).rpc;
    fixture.deps.cap = () => cap;
    const start = async () => {
      if (!fixture.sources.has(workspace)) fixture.sources.set(workspace,
        workspace === installation ? claudeSource : await workspaceSource('anthropic', workspace));
      return fixture.claimAndPermit({ op: 'claim', turn: target, request: { job, command: startCommand } });
    };
    const release = () => fixture.link({ op: 'release', first: job, turn: target, opened: [job.submissionId] });
    return { ...fixture, target, ref, job, start, release };
  }
  return { instance, owner, owners };
}

const full = { ok: false, reason: 'capacity' };

test('owner uses a bounded cap, promotes the same epoch and collects abandoned claims', async t => {
  assert.equal(engineOwnerCap(undefined), 32);
  assert.equal(engineOwnerCap('32'), 32);
  for (const bad of [0, '', '01', '0', '1.2', '33', '1e2', '-1']) assert.throws(() => engineOwnerCap(bad));
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { rpc, storage } = counter();
  const ref = engineSandboxId('first');
  const epoch = randomUUID();
  assert.deepEqual(await rpc.claim(ref, 2000, 1, epoch), { ok: true, expiresAt: 2000 });
  assert.ok(storage.synced);
  assert.deepEqual(storage.value, new Map([[ref, { epoch, expiresAt: 2000 }]]));
  assert.deepEqual(await rpc.claim(ref, 3000, 1, epoch), { ok: true, expiresAt: 3000 });
  const restored = counter(storage).rpc;
  assert.deepEqual(await restored.claim(ref, 1500, 1, randomUUID()), { ok: true, expiresAt: 1500 });
  assert.equal(storage.alarm, 1500);
  t.mock.timers.setTime(1499);
  await storage.fire(() => restored.alarm());
  assert.deepEqual(await restored.claim(engineSandboxId('other'), 4000, 1, randomUUID()), full);
  t.mock.timers.setTime(1500);
  await storage.fire(() => restored.alarm());
  assert.equal(storage.value, undefined);
  assert.equal(storage.alarm, null);
  await restored.release(ref, epoch);
  assert.equal(storage.value, undefined);
});

test('the default admits a fifth simultaneous thread without reclaiming another creator turn', async t => {
  const { instance, owners } = lane(t, engineOwnerCap(undefined));
  const threads = Array.from({ length: 5 }, (_, i) => instance('concurrent-' + i));
  assert.ok((await Promise.all(threads.map(thread => thread.start()))).every(result => result.ok));
  assert.equal(owners.size, 1);
  assert.equal(new Set(threads.map(thread => thread.grant()!.placeholder)).size, 5);
  for (const thread of threads) {
    assert.equal(thread.container.calls.killed, 0);
    assert.ok((await thread.egress({ op: 'spend', model: turn.apiModel, placeholder: thread.grant()!.placeholder })).allow);
    await thread.release();
  }
});

test('same Agent runs two independent threads, limits one installation across Agents independently of another and holds through destroy', async t => {
  const { instance, owners } = lane(t);
  const a = instance('a');
  const b = instance('b');
  const c = instance('c', 'another-agent');
  const d = instance('d', 'third-agent', 'other-installation');
  const logs = t.mock.method(console, 'info', () => {});
  const accepted = await Promise.all([a.start(), b.start(), d.start()]);
  assert.ok(accepted.every(result => result.ok));
  assert.equal(owners.size, 2);
  assert.notEqual(a.ref, b.ref);
  assert.notEqual(a.container.calls.started[0]!.labels.epoch, b.container.calls.started[0]!.labels.epoch);
  assert.notEqual(a.grant()!.placeholder, b.grant()!.placeholder);
  assert.deepEqual(await c.start(), full);
  assert.equal(c.container.calls.started.length, 0);
  assert.ok((await a.start()).ok);
  assert.equal(a.container.launches.length, 1);
  for (const [item, other, input] of [[a, b, 1], [b, a, 2]] as const) {
    const spend = { op: 'spend' as const, model: turn.apiModel, placeholder: item.grant()!.placeholder };
    assert.deepEqual(await other.egress(spend), { allow: false });
    assert.deepEqual(await item.egress(spend), { allow: true, seq: 1 });
    assert.ok((await item.egress({ op: 'report', placeholder: spend.placeholder, report: {
      seq: 1, responseId: 'msg-' + input, state: 'final', usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
    } })).allow);
  }
  assert.equal(a.grant()!.report!.usage.input, 1);
  assert.equal(b.grant()!.report!.usage.input, 2);
  const destroy = a.container.api.destroy;
  a.container.api.destroy = async () => {};
  assert.ok((await a.release()).ok);
  await setImmediate();
  assert.equal(a.container.api.running, true);
  assert.deepEqual(await c.start(), full);
  a.container.api.destroy = destroy;
  a.clock.now = a.storage.alarm!;
  await a.alarm();
  assert.equal((await a.deps.store.read()).phase, 'retired');
  assert.equal((await a.start()).ok, false);
  assert.ok((await c.start()).ok);
  assert.equal(b.grant()!.spent, 1);
  assert.ok((await b.release()).ok);
  await setImmediate();
  for (const item of [a, b]) {
    assert.equal(logs.mock.calls.filter(({ arguments: [e] }) =>
      e.process === 'companion' && e.launchRef === item.job.submissionId).length, 1);
  }
});

test('a lost claim reply retries the same ref and lost release frees capacity only at expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { instance, owner } = lane(t, 1);
  const a = instance('a');
  const { rpc, storage } = owner(engineOwnerId('synthetic_installation'));
  const attempts: string[] = [];
  a.deps.owner = (): OwnerRpc => ({
    async claim(...args) {
      attempts.push(args[0]);
      const result = await rpc.claim(...args);
      if (attempts.length === 1) throw new Error('Lost reply');
      return result;
    },
    async release() { throw new Error('Lost release'); },
  });
  assert.ok((await a.start()).ok);
  assert.deepEqual(attempts, [a.ref, a.ref]);
  assert.deepEqual(storage.value, new Map([[a.ref, { epoch: a.container.calls.started[0]!.labels.epoch, expiresAt: a.job.expiresAt + 60_000 }]]));
  assert.ok((await a.release()).ok);
  await setImmediate();
  assert.equal((await a.deps.store.read()).phase, 'retired');
  t.mock.timers.setTime(a.job.expiresAt + 59_999);
  assert.deepEqual(await instance('b').start(), full);
  t.mock.timers.setTime(a.job.expiresAt + 60_000);
  assert.ok((await instance('c').start()).ok);
});

test('destruction after owner expiry logs only a fixed warning and still retries', async t => {
  const { instance } = lane(t, 1);
  const a = instance('a');
  assert.ok((await a.start()).ok);
  const logs = t.mock.method(console, 'warn', () => {});
  a.container.api.destroy = async () => { throw new Error('failed'); };
  a.clock.now = a.job.expiresAt + 60_000;
  await a.alarm();
  assert.deepEqual(logs.mock.calls[0]!.arguments, [{ event: 'chickpea.native_engine.destroy_past_claim_expiry',
    flueSubmissionRef: opaqueId('fluesubmission', a.target.flueSubmissionId) }]);
  assert.equal(a.storage.alarm, a.clock.now + 5000);
  assert.equal((await a.deps.store.read()).phase, 'closing');
});

test('fresh main hosts recompute a stable turn address across retries, relaunch and Stop', async () => {
  const names: string[] = [];
  const calls: string[] = [];
  const env = {
    CHICKPEA_NATIVE_ENGINES: '[]',
    ENGINE: {
      idFromName(name: string) { names.push(name); return name; },
      get(name: string) {
        assert.equal(name, engineSandboxId(turn.turnJobId));
        return { async engineLink(call: EngineLinkCall) {
          calls.push(call.op === 'exchange' ? call.request.command.kind : call.op);
          assert.ok(call.op !== 'prepare');
          const job = call.op === 'release' ? call.first : call.op === 'render' ? call.job : call.request.job;
          assert.equal(job.hostId, name);
          if (call.op === 'render') throw Object.assign(new Error('Lost reply'), { retryable: true });
          return { ok: true, sourceVersion: 1, sourceRevision: claudeSource.revision, bindingDigest: claudeSource.bindingDigest, spent: 0, media: true, pageBoot: randomUUID() };
        } };
      },
    },
  };
  for (const command of [startCommand, { kind: 'permit', seq: 1 }, { kind: 'result', seq: 2, output: 'ok' },
    { kind: 'poll' }, { kind: 'erase' }, { kind: 'stop' }] as const) {
    const host = engineHost(env, turn.turnJobId);
    host.authorizeSource!(claudeSource);
    const link = host.open(turn);
    if (command.kind === 'permit') await link.exchange({ job: link.job, command: startCommand });
    await link.exchange({ job: link.job, command });
  }
  const fresh = engineHost(env, turn.turnJobId);
  fresh.authorizeSource!(claudeSource);
  fresh.open(turn);
  const replacement = fresh.open(turn);
  await replacement.exchange({ job: replacement.job, command: startCommand });
  assert.ok(replacement.renderPage);
  assert.equal(await replacement.renderPage(2, new TextEncoder().encode('%PDF-1.7'), 1, 1), undefined);
  await fresh.release();
  assert.deepEqual(calls, ['claim', 'claim', 'permit', 'result', 'poll', 'erase', 'stop', 'claim', 'render', 'release']);
  assert.ok(names.length >= 7);
  assert.deepEqual([...new Set(names)], [engineSandboxId(turn.turnJobId)]);
  assert.notEqual(engineOwnerId('payer', 'x'), engineOwnerId('payer', 'y'));
});

test('alarm alone closes abandoned starting, active and closing slots and collects the fence', async t => {
  for (const phase of ['binding', 'active', 'closing']) {
    const a = lane(t).instance(phase);
    let starting: unknown;
    const start = a.container.api.start;
    a.container.api.start = options => { starting = structuredClone(a.storage.value); start(options); };
    assert.ok((await a.start()).ok);
    const placeholder = a.grant()!.placeholder;
    if (phase === 'binding') a.storage.value = starting;
    if (phase === 'closing') {
      a.container.api.destroy = async () => {};
      await a.release();
      await setImmediate();
      a.container.api.destroy = async () => { a.container.state.running = false; };
    }
    const slot = await a.deps.store.read();
    assert.equal(slot.phase, phase);
    a.restart();
    assert.deepEqual(await a.egress({ op: 'check', placeholder }), { allow: false });
    a.clock.now = slot.phase === 'binding' ? slot.readyBy : a.storage.alarm!;
    await a.alarm();
    assert.equal(a.container.api.running, false);
    assert.deepEqual(await a.deps.store.read(), {
      phase: 'retired', firstId: a.job.submissionId, collectAt: a.job.expiresAt + 60_000,
    });
    assert.equal(a.storage.alarm, a.job.expiresAt + 60_000);
    assert.equal((await a.start()).ok, false);
    assert.equal((await a.link({ op: 'exchange', request: { job: a.job, command: { kind: 'permit', seq: 1 } } })).ok, false);
    assert.deepEqual(await a.egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: false });
    a.clock.now = a.job.expiresAt + 59_999;
    await a.alarm();
    assert.ok(a.storage.value);
    a.clock.now++;
    await a.alarm();
    await a.alarm();
    assert.equal(a.storage.value, undefined);
    assert.equal(a.storage.alarm, null);
    assert.deepEqual(await a.start(), { ok: false, reason: 'expired' });
    assert.equal(a.container.calls.started.length, 1);
  }
});

test('a live v1 Agent slot is cleanup only, including retries after eviction', async t => {
  const f = setup(t);
  const { placeholder } = await f.started();
  const current = (f.storage.value as EngineRecord).slot;
  assert.equal(current.phase, 'active');
  const { claim: _, ...old } = current;
  old.grant.job.hostId = old.grant.first.hostId = 'engine_' + 'a'.repeat(40);
  f.storage.legacy = { version: 1, slot: old };
  f.storage.value = undefined;
  f.restart();
  assert.deepEqual(await f.egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: false });
  const destroy = f.container.api.destroy;
  f.container.api.destroy = async () => {};
  await f.alarm();
  assert.equal(f.storage.alarm, f.clock.now + 5000);
  assert.ok(f.storage.legacy);
  f.restart();
  f.container.api.destroy = destroy;
  f.clock.now += 5000;
  await f.alarm();
  assert.equal(f.container.calls.killed, 1);
  assert.equal(f.storage.legacy, undefined);
  assert.equal(f.storage.value, undefined);
  assert.equal(f.storage.alarm, null);
});

test('simultaneous claims cannot all observe the last free place', async t => {
  const { instance } = lane(t, 1);
  const a = instance('first');
  const b = instance('second', 'another-agent');
  const results = await Promise.all([a.start(), b.start()]);
  assert.deepEqual(results.filter(result => !result.ok), [full]);
  assert.equal(a.container.calls.started.length + b.container.calls.started.length, 1);
});

test('release while the owner reply is pending wins before boot and gives back the claim', async t => {
  const { instance, owner } = lane(t, 1);
  const a = instance('first');
  const { rpc, storage } = owner(engineOwnerId('synthetic_installation'));
  const claimed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  a.deps.owner = () => ({
    async claim(...args) {
      const result = await rpc.claim(...args);
      claimed.resolve();
      await resume.promise;
      return result;
    },
    release: (...args) => rpc.release(...args),
  });
  const pending = a.start();
  await claimed.promise;
  assert.ok((await a.release()).ok);
  resume.resolve();
  assert.deepEqual(await pending, { ok: false, reason: 'no_grant' });
  assert.equal(a.container.calls.started.length, 0);
  assert.equal((await a.deps.store.read()).phase, 'retired');
  assert.equal(storage.value, undefined);
  assert.equal(storage.alarm, null);
  assert.ok((await instance('second').start()).ok);
});

test('a verified container cannot spend against a different recorded epoch', async t => {
  const a = lane(t).instance('epoch');
  assert.ok((await a.start()).ok);
  const slot = (a.storage.value as EngineRecord).slot;
  assert.equal(slot.phase, 'active');
  slot.epoch = randomUUID();
  const placeholder = slot.grant.placeholder;
  assert.deepEqual(await a.egress({ op: 'spend', placeholder, model: turn.apiModel }), { allow: false });
  assert.equal(a.grant()!.spent, 0);
});

test('clock tolerance does not extend the turn grant or its owner claim', async t => {
  const { instance, owner } = lane(t);
  const a = instance('deadline');
  a.deps.until = a.clock.now + 12_000_000;
  a.job.expiresAt = a.clock.now + 9_605_000;
  assert.ok((await a.start()).ok);
  assert.equal(a.grant()!.expiresAt, a.clock.now + 9_600_000);
  assert.equal(owner(engineOwnerId('synthetic_installation')).storage.alarm, a.clock.now + 9_660_000);
  a.clock.now += 9_600_000;
  await a.alarm();
  assert.equal(a.container.calls.killed, 1);
});

test('owner refuses far-future claims and a stale release cannot remove a successor', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { rpc, storage } = counter();
  const ref = engineSandboxId('one');
  const earlier = randomUUID();
  const later = randomUUID();
  assert.deepEqual(await rpc.claim(ref, Date.now() + 9_665_001, 1, earlier), full);
  assert.ok((await rpc.claim(ref, Date.now() + 9_665_000, 1, earlier)).ok);
  assert.equal(storage.alarm, Date.now() + 9_665_000);
  assert.ok((await rpc.claim(ref, 661_000, 1, later)).ok);
  await counter(storage).rpc.release(ref, earlier);
  assert.deepEqual(await rpc.claim(engineSandboxId('two'), 76_000, 1, randomUUID()), full);
  assert.equal(storage.alarm, 661_000);
  await rpc.release(ref, later);
  assert.equal(storage.value, undefined);
});

test('prepare holds only 75 seconds and promotion covers the whole grant at capacity', async t => {
  const { instance, owner } = lane(t, 1);
  const a = instance('prepare');
  const { storage } = owner(engineOwnerId('synthetic_installation'));
  const readyBy = a.clock.now + 15_000;
  assert.ok((await a.link({ op: 'prepare', turn: a.target, engine: 'claude-code', readyBy })).ok);
  assert.equal(storage.alarm, readyBy + 60_000);
  assert.deepEqual(await instance('other').start(), full);
  assert.ok((await a.start()).ok);
  assert.equal(storage.alarm, a.job.expiresAt + 60_000);
  assert.equal(a.grant()!.expiresAt, a.job.expiresAt);
});

test('a lost release cannot shorten delayed demand or lose the speculative launch charge', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { instance, owner } = lane(t, 1);
  const a = instance('delayed');
  const { rpc } = owner(engineOwnerId('synthetic_installation'));
  let attempts = 0;
  a.deps.owner = () => ({
    claim: (...args) => rpc.claim(...args),
    async release() { attempts++; throw new Error('unreachable'); },
  });
  assert.ok((await a.link({ op: 'prepare', turn: a.target, engine: 'claude-code', readyBy: a.clock.now + 15_000 })).ok);
  t.mock.timers.tick(16_000);
  a.clock.now = Date.now();
  await a.alarm();
  assert.equal(attempts, 2);
  assert.equal(a.storage.alarm, a.deps.until);
  const cold = await a.deps.store.read();
  assert.equal(cold.phase, 'cold');
  assert.deepEqual(cold.turn, { turnJobId: a.target.turnJobId });
  a.job.expiresAt = Date.now() + 600_000;
  assert.ok((await a.start()).ok);
  assert.equal(a.grant()!.expiresAt, a.job.expiresAt);
  assert.equal(a.grant()!.launches, 2);
});
