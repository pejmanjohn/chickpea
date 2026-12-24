import { opaqueId } from '../src/work/admission.ts';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

import { connectEngine } from '../src/sandbox/native/engine-connection.ts';
import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import type { EngineLinkCall, EngineRpc } from '../src/sandbox/native/engine-contract.ts';
import { jobFor, setup, startCommand, turn } from './fixtures/engine-container.ts';
import { transport } from './fixtures/workspace-source.ts';
import { scopedCall } from './fixtures/engine-container.ts';
import { availableOwner, EngineMemory } from './fixtures/engine-storage.ts';
import { reachable } from './helpers/import-graph.ts';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'cloudflare:workers') return next(specifier, context);
    const source = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' +
      'export class WorkerEntrypoint extends DurableObject {}';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
});
const { NativeEngine, EngineOwner, EngineOutbound, default: worker } = await import('../src/sandbox/native/engine-worker.ts');
hooks.deregister();

test('the companion exposes only the engine, denial, picture and spare RPCs and alarm, no public service or Sandbox SDK', () => {
  assert.deepEqual(Object.getOwnPropertyNames(NativeEngine.prototype).sort(), ['alarm', 'constructor', 'engineEgress', 'engineLink', 'picture', 'recordDenied', 'spare']);
  assert.equal(worker.fetch().status, 404);
  const graph = reachable(['src/sandbox/native/engine-worker.ts'], true);
  for (const dependency of ['@cloudflare/sandbox', 'src/work/admission.ts', 'node:sqlite', 'node:child_process']) {
    assert.equal(graph.get(dependency), undefined);
  }
});

test('both intercepts reach the owning object and deny spoofed hosts, tenancy and a mismatched namespace', async t => {
  const { container, storage } = setup(t);
  const owner = 'a'.repeat(64);
  let objectId = owner;
  let tokenReads = 0;
  const opened: string[] = [];
  const env = {
    ...transport, CHICKPEA_TENANCY: 'standalone',
    CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'claude-code' }]),
    get NATIVE_ENGINE_CLAUDE_TOKEN() { tokenReads++; return 'sk-ant-oat01-cpe-' + 'b'.repeat(32); },
    ENGINE_OWNER: { getByName: () => availableOwner },
    ENGINE: {
      idFromName: () => objectId,
      idFromString: (id: string) => id,
      get(id: string) { opened.push(id); return rpc; },
    },
  };
  const ctx = {
    id: owner, container: container.api, storage,
    exports: { EngineOutbound({ props }: { props: unknown }) {
      assert.deepEqual(props, { containerId: owner, engine: 'claude-code' });
      return Reflect.construct(EngineOutbound, [{ props }, env]);
    } },
  };
  const rpc: EngineRpc = new NativeEngine(ctx as never, env as never);
  const job = jobFor();
  const call = scopedCall({ op: 'claim', turn, request: { job, command: startCommand } });
  env.CHICKPEA_TENANCY = 'installation';
  assert.equal((await rpc.engineLink(call)).ok, false);
  env.CHICKPEA_TENANCY = 'standalone';
  objectId = 'b'.repeat(64);
  assert.equal((await rpc.engineLink(call)).ok, false);
  assert.equal(container.calls.started.length, 0);
  objectId = owner;
  assert.ok((await rpc.engineLink(call)).ok);
  const headers = { authorization: 'Bearer ' + container.launches[0]!.placeholder, 'x-container-id': 'b'.repeat(64) };
  const http = container.calls.http[0]! as unknown as InstanceType<typeof EngineOutbound>;
  const https = container.calls.https[0]! as unknown as InstanceType<typeof EngineOutbound>;
  assert.equal((await http.fetch(new Request('http://api.anthropic.com/api/settings', { headers }))).status, 520);
  assert.equal((await https.fetch(new Request('https://api.github.com/api/settings', { headers }))).status, 520);
  assert.equal((await https.fetch(new Request('https://api.anthropic.com/api/settings', { headers }))).status, 404);
  assert.deepEqual(opened, [owner, owner, owner]);
  assert.equal(tokenReads, 0);
});

test('a legacy companion sees a strict claim while a current companion persists the Claude budget', async t => {
  const f = setup(t);
  const owner = 'a'.repeat(64);
  const ref = { ...turn, apiModel: 'claude-catalog-unknown' };
  const job = { ...jobFor(), model: 'anthropic/' + ref.apiModel };
  const strict = { ...startCommand.turn, effort: 'low' as const, maxOutputTokens: 64_000 };
  const claim = { op: 'claim' as const, turn: ref, request: { job, command: {
    kind: 'start' as const, turn: { ...strict, maxThinkingTokens: 2048 },
  } } };
  const legacy = { async engineLink(call: EngineLinkCall) {
    assert.equal(call.op, 'claim');
    assert.deepEqual(call.request.command.turn, strict);
    return { ok: true as const };
  } };
  let target: Pick<EngineRpc, 'engineLink'> = legacy;
  const env = {
    ...transport, CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'claude-code' }]),
    ENGINE_OWNER: { getByName: () => availableOwner },
    ENGINE: { idFromName: () => owner, get: () => target },
  };
  const send = () => connectEngine(env, engineSandboxId(turn.turnJobId)).engineLink(scopedCall(claim));
  assert.equal((await send()).ok, false);
  target = new NativeEngine({ id: owner, container: f.container.api, storage: f.storage,
    exports: { EngineOutbound: () => ({}) } } as never, env as never);
  assert.ok((await send()).ok);
  assert.ok((await target.engineLink(scopedCall({ op: 'exchange', request: { job, command: { kind: 'permit', seq: 1 } } }))).ok);
  const slot = await f.deps.store.read();
  assert.equal(slot.phase, 'active');
  assert.deepEqual(slot.grant.claude, { effort: 'low', maxOutputTokens: 64_000, maxThinkingTokens: 2048 });
  assert.equal((await target.engineLink(scopedCall({ ...claim, request: { job, command: { kind: 'start', turn: strict } } }))).ok, false,
    'the same launch cannot lose the budget on retry');
});

test('cold boot sets the claimed idle timeout', async t => {
  const f = setup(t);
  await f.started(jobFor(f.clock.now + 600_000));
  assert.equal(f.container.calls.timeout, 9_660_000);
});

test('Worker reconstruction restores the claimed idle timeout', async t => {
  const f = setup(t);
  await f.started(jobFor(f.clock.now + 600_000));
  f.container.calls.timeout = 0;
  let restored: Promise<void> | undefined;
  const ctx = {
    id: 'test', container: f.container.api, storage: f.storage,
    blockConcurrencyWhile(run: () => Promise<void>) { restored = run(); },
  };
  const rpc = new NativeEngine(ctx as never, { CHICKPEA_NATIVE_ENGINES: '[]' } as never);
  await restored;
  const log = t.mock.method(console, 'log', () => {});
  await rpc.engineLink({ op: 'exchange', request: { job: jobFor(), command: { kind: 'poll' } } });
  assert.equal(log.mock.calls[0]!.arguments[0].flueSubmissionRef, opaqueId('fluesubmission', turn.flueSubmissionId));
  assert.equal(f.container.calls.timeout, 9_660_000);
});

test('the engine validates its instance before reserving and starts the selected shape', async t => {
  const logs = t.mock.method(console, 'info', () => {});
  for (const shape of [undefined, 'standard-1', 'standard-2', 'standard-4', 'custom-4-2', '', 'lite', 'constructor']) {
    const { container, storage } = setup(t);
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil: (task: Promise<unknown>) => tasks.push(task), id: 'instance', container: container.api, storage, exports: { EngineOutbound: () => ({}) } };
    const env = {
      CHICKPEA_ENGINE_INSTANCE: shape, CHICKPEA_TENANCY: 'standalone',
      CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
      CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'claude-code' }]),
      ENGINE_OWNER: { getByName: () => availableOwner }, ENGINE: { idFromName: () => ctx.id },
    };
    const create = () => new NativeEngine(ctx as never, env as never);
    if (shape !== undefined && ['', 'lite', 'constructor'].includes(shape)) {
      assert.throws(create, /Invalid engine instance/);
      assert.equal(container.calls.started.length, 0);
      continue;
    }
    const engine = create();
    assert.ok((await engine.engineLink(scopedCall({ op: 'prepare', turn, readyBy: Date.now() + 15_000, engine: 'claude-code' }))).ok);
    assert.deepEqual(container.calls.started[0]?.instance,
      shape === 'custom-4-2' ? { vcpu: 4, memoryMib: 2048, diskMb: 4000 } : shape ?? 'standard-1');
    const first = jobFor();
    assert.ok((await engine.engineLink(scopedCall({ op: 'release', turn, first, opened: [first.submissionId] }))).ok);
    await Promise.all(tasks);
    const trace = logs.mock.calls.at(-1)!.arguments[0];
    assert.equal(trace.process, 'companion');
    assert.equal(trace.spans.find((span: { phase: string }) => span.phase === 'container_start').instance, shape ?? 'standard-1');
  }
});

test('the companion requires a known matching route and Codex binding before boot, without loading its value', async t => {
  const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
  const owner = 'c'.repeat(64);
  let reads = 0;
  for (const [engine, supplied] of [['unknown', true], ['claude-code', true], ['codex', false], ['codex', true]] as const) {
    const f = setup(t);
    const env = {
      ...transport, CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
      CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine }]),
      ENGINE_OWNER: { getByName: () => availableOwner },
      ENGINE: { idFromName: () => owner, idFromString: (id: string) => id, get: () => rpc },
    };
    if (supplied) Object.defineProperty(env, 'NATIVE_ENGINE_CODEX_AUTH', { get() { reads++; throw new Error(); } });
    const ctx = { id: owner, container: f.container.api, storage: f.storage,
      exports: { EngineOutbound({ props }: { props: unknown }) {
        assert.deepEqual(props, { engine: 'codex', containerId: owner });
        return Reflect.construct(EngineOutbound, [{ props }, env]);
      } } };
    const rpc: EngineRpc = new NativeEngine(ctx as never, env as never);
    if (!supplied) Reflect.deleteProperty(env, 'CHICKPEA_ENGINE_TRANSPORT_KEY');
    const prepare = await rpc.engineLink(scopedCall({ op: 'prepare', engine: 'codex', turn: ref, readyBy: Date.now() + 15_000 }));
    const job = { ...jobFor(), harness: 'codex', fundingId: 'openai/', model: 'openai/gpt-5.5' };
    const claim = await connectEngine(env, engineSandboxId(ref.turnJobId)).engineLink(scopedCall({ op: 'claim', turn: ref, request: { job, command: startCommand } }));
    if (engine !== 'codex') {
      assert.deepEqual(prepare, { ok: false, reason: 'no_grant' });
      assert.deepEqual(claim, { ok: false, reason: 'no_grant' });
      assert.equal(f.container.calls.started.length, 0);
      assert.equal(f.storage.writes, 0);
      continue;
    }
    if (!supplied) {
      assert.ok(prepare.ok && !claim.ok);
      assert.equal(f.grant(), undefined);
      continue;
    }
    assert.ok(prepare.ok && claim.ok);
    const handler = f.container.calls.https[0] as unknown as InstanceType<typeof EngineOutbound>;
    const headers = { authorization: 'Bearer ' + f.grant()!.placeholder, 'chatgpt-account-id': 'synthetic-account' };
    assert.equal((await handler.fetch(new Request('https://chatgpt.com/backend-api/wham/accounts/check', { headers }))).status, 404);
    assert.equal((await handler.fetch(new Request('https://api.anthropic.com/api/settings', { headers }))).status, 520);
    assert.equal(f.grant()?.spent, 0);
  }
  assert.equal(reads, 0);
});

test('a Codex refusal before lookup can be joined to the launch without trusting the request', async t => {
  const { container, storage } = setup(t);
  const warn = t.mock.method(console, 'warn', () => {});
  const info = t.mock.method(console, 'info', () => {});
  const owner = 'a'.repeat(64);
  const env = {
    ...transport, CHICKPEA_TENANCY: 'standalone',
    CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'codex' }]),
    NATIVE_ENGINE_CODEX_AUTH: 'unused',
    ENGINE_OWNER: { getByName: () => availableOwner },
    ENGINE: { idFromName: () => owner, idFromString: String, get: () => rpc },
  };
  const ctx = {
    id: owner, container: container.api, storage,
    exports: { EngineOutbound: ({ props }: { props: unknown }) => Reflect.construct(EngineOutbound, [{ props }, env]) },
  };
  const rpc = new NativeEngine(ctx as never, env as never);
  const job = { ...jobFor(), harness: 'codex', fundingId: 'openai/', model: 'openai/gpt-5.5' };
  const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
  assert.ok((await connectEngine(env, engineSandboxId(ref.turnJobId)).engineLink(scopedCall({ op: 'claim', turn: ref, request: { job, command: startCommand } }))).ok);
  const https = container.calls.https[0]! as unknown as InstanceType<typeof EngineOutbound>;
  assert.equal((await https.fetch(new Request('https://private.invalid/secret'))).status, 520);
  const launch = info.mock.calls.map(c => c.arguments[0]).find(e => e.event === 'chickpea.codex.launch');
  const flueSubmissionRef = opaqueId('fluesubmission', ref.flueSubmissionId);
  assert.equal(launch?.flueSubmissionRef, flueSubmissionRef);
  assert.equal(launch?.launchRef, job.submissionId);
  assert.match(launch.turnRef, /^turn_[a-f0-9]{24}$/);
  assert.match(launch.containerRef, /^container_[a-f0-9]{24}$/);
  assert.deepEqual(warn.mock.calls.at(-1)?.arguments, [{
    event: 'chickpea.codex.failure', flueSubmissionRef, containerRef: launch.containerRef, errorCode: 'codex_egress', reason: 'denied_request', path: 'other',
  }]);
});

test('standalone Codex cannot grant an old main a claim or a permit, or accept an old companion reply', async t => {
  const f = setup(t);
  const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
  const job = { ...jobFor(), harness: 'codex', fundingId: 'openai/', model: 'openai/' + ref.apiModel };
  const claim = { op: 'claim' as const, turn: ref, request: { job, command: startCommand } };
  const permit = { op: 'exchange' as const, request: { job, command: { kind: 'permit' as const, seq: 1 } } };
  const id = 'a'.repeat(64);
  let peer: Pick<EngineRpc, 'engineLink'>;
  const env = {
    ...transport, CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: ref.engine }]),
    ENGINE: { idFromName: () => id, get: () => peer }, ENGINE_OWNER: { getByName: () => availableOwner },
    get NATIVE_ENGINE_CODEX_AUTH() { return assert.fail('read before spend'); },
  };
  const current = new NativeEngine({ id, container: f.container.api, storage: f.storage,
    exports: { EngineOutbound: () => ({}) } } as never, env as never);
  peer = current;
  const link = connectEngine(env, engineSandboxId(ref.turnJobId));
  assert.ok(!(await current.engineLink(claim)).ok);
  assert.ok(!(await current.engineLink(permit)).ok);
  assert.ok(!(await link.engineLink(claim)).ok);
  assert.equal(f.container.calls.started.length, 0);
  const scoped = scopedCall(claim);
  const key = env.CHICKPEA_ENGINE_TRANSPORT_KEY;
  env.CHICKPEA_ENGINE_TRANSPORT_KEY = Buffer.alloc(32, 8).toString('base64url');
  assert.ok(!(await link.engineLink(scoped)).ok);
  assert.equal(f.container.calls.started.length, 0);
  env.CHICKPEA_ENGINE_TRANSPORT_KEY = key;
  assert.ok((await link.engineLink(scoped)).ok);
  assert.ok(!(await current.engineLink(permit)).ok);
  assert.ok((await link.engineLink(scopedCall(permit))).ok);
  const before = f.grant()!.spent;
  const placeholder = f.grant()!.placeholder;
  assert.ok(!(await current.engineEgress({ op: 'spend', placeholder, model: ref.apiModel, seq: 1 } as never)).allow);
  assert.equal(f.grant()!.spent, before);
  peer = { async engineLink() { return { ok: true }; } };
  const old = connectEngine(env, engineSandboxId(ref.turnJobId));
  assert.ok(!(await old.engineLink(scoped)).ok);
  assert.ok(!(await old.engineLink(scopedCall(permit))).ok);
});

test('companion boundaries discard raw exceptions, including storage, alarm and validation failures', async t => {
  const raw = 'private_prompt private_answer private_arguments private_result private_tool private.pdf private_person private_key private_token private_header https://invalid.test/?private_query private_error';
  const logs = (['log', 'info', 'warn', 'error'] as const).map(level => t.mock.method(console, level, () => {}));
  const fail = () => { throw Object.assign(new Error(raw), { name: raw, cause: raw }); };
  const safe = (error: Error) => error.message === 'Companion failed.' && !error.cause && !String(error.stack).includes('private_');
  let gate!: Promise<unknown>;
  const ctx = { id: { name: 'picture/v1/test' }, storage: { get: fail }, blockConcurrencyWhile: (work: () => Promise<unknown>) => gate = work() };
  const env = { CHICKPEA_TENANCY: 'standalone' };
  const owner = new EngineOwner(ctx as never, env);
  assert.throws(() => owner.pop(raw, raw, 'codex', 1), safe);
  assert.throws(() => owner.inspectSlot(raw as never), safe);
  assert.throws(() => owner.release(raw, raw), safe);
  await assert.rejects(owner.claim(raw, 1, 1, raw), safe);
  await assert.rejects(owner.alarm(), safe);
  await assert.rejects(gate, safe);
  assert.throws(() => new EngineOwner({ get storage() { return fail(); } } as never, env), safe);
  assert.throws(() => new NativeEngine({ id: { toString: fail } } as never, env as never), safe);
  const engine = new NativeEngine(ctx as never, env as never);
  await assert.rejects(engine.alarm(), safe);
  const rpc = new NativeEngine({ id: raw, storage: ctx.storage } as never, env as never);
  await assert.rejects(rpc.spare({ get op() { return fail(); } } as never), safe);
  await assert.rejects(rpc.engineEgress({ get installationId() { return fail(); } } as never), safe);
  const outbound = Reflect.construct(EngineOutbound, [{ get props() { return fail(); } }, env]);
  await assert.rejects(async () => outbound.fetch(new Request('https://invalid.test/?private_query')), safe);
  assert.doesNotMatch(JSON.stringify(logs.flatMap(log => log.mock.calls.map(call => call.arguments))), /private_/);
});

test('restore rejects with a fixed error and a failed background vacancy probe leaves the retry armed', async () => {
  const fail = async () => { throw new Error('private_runtime_error'); };
  const storage = new EngineMemory();
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    id: 'test', storage, container: { running: true, setInactivityTimeout: fail },
    blockConcurrencyWhile(run: () => Promise<void>) {
      const task = run();
      tasks.push(task);
      return task;
    },
    waitUntil(task: Promise<unknown>) { tasks.push(task); },
  };
  new NativeEngine(ctx as never, { CHICKPEA_NATIVE_ENGINES: '[]' } as never);
  await assert.rejects(tasks.shift()!, /^Error: Companion failed\.$/);
  storage.value = new Map([[engineSandboxId('test'), { epoch: crypto.randomUUID(), expiresAt: 1 }]]);
  const owner = new EngineOwner(ctx as never, { ENGINE: { getByName: () => ({ spare: fail }) } });
  await owner.alarm();
  assert.equal(tasks.length, 2);
  await Promise.all(tasks);
  assert.ok(storage.alarm);
});

test('EngineOutbound.fetch never writes a console line, even if delivery stalls or throws', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: unknown[] = [];
  for (const key of Object.keys(console)) {
    if (typeof Reflect.get(console, key) === 'function' && !key.startsWith('_')) {
      t.mock.method(console, key as 'log', (...args: unknown[]) => { calls.push(args); });
    }
  }
  const props = { engine: 'codex', containerId: 'a'.repeat(64) };
  const background: Promise<unknown>[] = [];
  let sent = 0;
  const env = {
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60000),
    ENGINE: { idFromString: String, get: () => ({ recordDenied() {
      if (++sent === 1) throw new Error('delivery failed');
      return new Promise(() => {});
    } }) },
  };
  const entry = Reflect.construct(EngineOutbound, [{ props, waitUntil: (p: Promise<unknown>) => background.push(p) }, env]);
  for (let i = 0; i < 2; i++) assert.equal((await entry.fetch(new Request('https://private.invalid/private'))).status, 520);
  assert.deepEqual(calls, []);
  assert.equal(sent, 2);
  assert.equal(background.length, 1);
  t.mock.timers.tick(10_000);
  assert.equal(await Promise.race([
    Promise.all(background).then(() => 'settled'), new Promise(resolve => setImmediate(resolve, 'pending')),
  ]), 'settled');
  assert.deepEqual(calls, []);
});

test('the object validates split and coalesced log records and ignores extra fields and forged traces', async t => {
  const logs = t.mock.method(console, 'log', () => {});
  const traces = t.mock.method(console, 'info', () => {});
  const { outboundSink } = await import('../src/sandbox/native/outbound-log.ts');
  const refs = { turnRef: 'turn_' + 'b'.repeat(24), launchRef: crypto.randomUUID() };
  const writer = outboundSink('claude-code', 'a'.repeat(64), refs).getWriter();
  const encode = (s: string) => new TextEncoder().encode(s);
  const line = { method: 'GET', path: 'other', ms: 1, status: 520, decision: 'denied_request' };
  const first = JSON.stringify({ ...line, url: 'private', errorCode: 'private', errorParam: 'private' });
  const second = JSON.stringify({ spans: [], dropped: 0, anchorMs: 1, launchRef: 'private' });
  await writer.write(encode(first.slice(0, 10)));
  await writer.write(encode(first.slice(10) + '\n' + second + '\n' + first + '\n'));
  await writer.close();
  assert.equal(logs.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(String(logs.mock.calls[0]!.arguments[0])), { component: 'engine_egress', event: 'request', ...line });
  assert.deepEqual(traces.mock.calls[0]!.arguments, [{ event: 'chickpea.native_engine.trace', process: 'outbound',
    ...refs, spans: [], dropped: 0, anchorMs: 1 }]);
});

test('recordDenied requires the owning installation even on a wake by ID', async t => {
  const logs = t.mock.method(console, 'log', () => {});
  const storage = new EngineMemory();
  storage.kv.set('chickpea.engine.installation.v1', 'one');
  const rpc = new NativeEngine({ id: 'a'.repeat(64), storage } as never, {
    CHICKPEA_TENANCY: 'installation', CHICKPEA_NATIVE_ENGINES: '[]',
  } as never);
  const line = { method: 'GET', path: 'other', ms: 1, status: 520, decision: 'denied_request' };
  await rpc.recordDenied('claude-code', line, 'two');
  await rpc.recordDenied('claude-code', line);
  assert.equal(logs.mock.callCount(), 0);
  await rpc.recordDenied('claude-code', line, 'one');
  assert.equal(logs.mock.callCount(), 1);
});

test('the object replaces an unlisted path in both request and failure logs', async t => {
  const logs = t.mock.method(console, 'log', () => {});
  const failures = t.mock.method(console, 'warn', () => {});
  const { recordOutbound } = await import('../src/sandbox/native/outbound-log.ts');
  recordOutbound('codex', 'a'.repeat(64), {
    method: 'GET', path: '/private', ms: 1, status: 520, decision: 'denied_request',
  });
  assert.equal(JSON.parse(logs.mock.calls[0]!.arguments[0]).path, 'other');
  assert.equal(failures.mock.calls[0]!.arguments[0].path, 'other');
});

test('unknown labels and bad numbers affect only their own fields', async t => {
  const logs = t.mock.method(console, 'log', () => {});
  const { recordOutbound } = await import('../src/sandbox/native/outbound-log.ts');
  recordOutbound('claude-code', 'a'.repeat(64), {
    method: 'POST', path: '/v1/messages', decision: 'upstream_refused', status: 429, ms: -1, seq: Infinity,
    modelCount: 'private', errorType: 'private', planRefusal: 'private', limits: { status: 'private', 'overage-in-use': 'true' },
  });
  assert.deepEqual(JSON.parse(logs.mock.calls[0]!.arguments[0]), {
    component: 'engine_egress', event: 'request', method: 'POST', path: '/v1/messages', decision: 'upstream_refused',
    status: 429, errorType: 'other', planRefusal: 'other', limits: { status: 'other', 'overage-in-use': 'true' },
  });
});

test('a bad provider span field leaves the other trace fields intact', async t => {
  const traces = t.mock.method(console, 'info', () => {});
  const { recordOutbound } = await import('../src/sandbox/native/outbound-log.ts');
  const refs = { turnRef: 'turn_' + 'b'.repeat(24), launchRef: crypto.randomUUID() };
  recordOutbound('claude-code', 'a'.repeat(64), {
    anchorMs: 10, dropped: 0, spans: [{ name: 'provider', phase: 'private', outcome: 'ok', startMs: 1, endMs: -1 }],
  }, refs);
  assert.deepEqual(JSON.parse(JSON.stringify(traces.mock.calls[0]!.arguments[0])).spans, [
    { name: 'provider', phase: 'other', outcome: 'ok', startMs: 1 },
  ]);
});
