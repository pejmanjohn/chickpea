import { opaqueId } from '../src/work/admission.ts';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { opaqueTurnRef } from '../src/observability/runtime-latency.ts';
import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import { connectEngine } from '../src/sandbox/native/engine-connection.ts';
import { engineHost } from '../src/sandbox/native/engine-host.ts';
import type { EngineLinkCall, EngineLinkResult } from '../src/sandbox/native/engine-contract.ts';
import { sourceGeneration } from '../src/sandbox/native/engine-source-contract.ts';
import { jobFor, setup, scopedCall, startCommand, turn } from './fixtures/engine-container.ts';
import { availableOwner } from './fixtures/engine-storage.ts';
import { claudeSource, transport } from './fixtures/workspace-source.ts';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'cloudflare:workers') return next(specifier, context);
    const source = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' +
      'export class WorkerEntrypoint extends DurableObject {}';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
});
const { NativeEngine } = await import('../src/sandbox/native/engine-worker.ts').finally(() => hooks.deregister());
const address = engineSandboxId(turn.turnJobId);
const turnRef = opaqueTurnRef(address);
const message = 'private failure detail';
const token = 'synthetic credential sentinel';
const prepare = { op: 'prepare', engine: 'claude-code', turn, readyBy: Date.now() + 15_000 } as const;
const scope = async () => ({ ok: true, value: { installation: claudeSource.installationId, connection: sourceGeneration(claudeSource) } });
function environment(engineLink: (call: EngineLinkCall) => Promise<EngineLinkResult>, engineScope = scope) {
  return {
    ...transport, CHICKPEA_TENANCY: 'standalone', CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'claude-code' }]),
    CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    TAG_STATE: { getByName: () => ({ engineScope }) },
    ENGINE: { idFromName: (name: string) => name, get: () => ({ engineLink }) },
  };
}

function capture(t: TestContext) {
  const rows: Record<string, unknown>[] = [];
  const lines: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    t.mock.method(console, method, (...args: unknown[]) => {
      const row = args[0] as Record<string, unknown>;
      lines.push(JSON.stringify(args));
      if ([main.event, entry.event, exit.event].includes(String(row?.event))) {
        rows.push(row);
      }
    });
  }
  t.after(() => {
    const logs = lines.join();
    for (const secret of [message, token, address, turn.turnJobId, turn.flueSubmissionId, startCommand.turn.message,
      claudeSource.installationId, claudeSource.workspaceId, claudeSource.ref, claudeSource.proof, claudeSource.bindingDigest,
      claudeSource.accessEnvelope.ciphertext, claudeSource.accessEnvelope.nonce]) assert.equal(logs.includes(secret), false);
  });
  return (expected: Record<string, unknown>[], ref = turnRef) => {
    assert.equal(rows.length, expected.length);
    for (const [index, fields] of expected.entries()) {
      const row = rows[index]!;
      if (fields.event !== 'chickpea.native_engine.link_entry') {
        assert.ok(typeof row.elapsedMs === 'number' && row.elapsedMs >= 0 && Number.isFinite(row.elapsedMs));
        fields.elapsedMs = row.elapsedMs;
      }
      assert.ok(!JSON.stringify(row).includes(token));
      const joined = ['claim', 'prepare', 'probe'].includes(String(fields.operation));
      assert.deepEqual(row, { turnRef: ref, ...(joined && { flueSubmissionRef: opaqueId('fluesubmission', turn.flueSubmissionId) }), ...fields });
    }
    rows.length = 0;
  };
}

const main = { event: 'chickpea.native_engine.link_attempt', process: 'main', attempt: 1, stub: 'fresh', stage: 'rpc' };
const entry = { event: 'chickpea.native_engine.link_entry', process: 'companion' };
const exit = { event: 'chickpea.native_engine.link_exit', process: 'companion' };

for (const [errorClass, properties] of Object.entries({
  overloaded: { overloaded: true, retryable: true }, retryable_disconnect: { retryable: true },
  abort: { name: 'AbortError', retryable: true }, other: { name: token },
})) test('a rejected claim logs only its class on every real stub attempt — ' + errorClass, async t => {
  const check = capture(t);
  const failure = Object.assign(new Error(message), properties, { token, source: claudeSource });
  const env = environment(async () => { throw failure; });
  const host = engineHost(env, turn.turnJobId);
  host.authorizeSource!(claudeSource);
  const link = host.open(turn);
  await assert.rejects(link.exchange({ job: link.job, command: startCommand }));
  check(Array.from({ length: errorClass === 'retryable_disconnect' ? 3 : 1 }, (_, i) =>
    ({ ...main, operation: 'claim', attempt: i + 1, outcome: 'threw', errorClass })));
});

test('a failed scope read, probe, reused stub and unknown refusal are distinct and bounded', async t => {
  const check = capture(t);
  const failure = new Error(message);
  const link = connectEngine(environment(async () => assert.fail(), async () => { throw failure; }), address);
  await assert.rejects(link.engineLink(prepare), error => error === failure);
  check([{ ...main, stage: 'scope', operation: 'prepare', outcome: 'threw', errorClass: 'other' }]);
  const stub = connectEngine(environment(async call => call.op === 'prepare'
    ? { ok: true } : { ok: false, reason: token as never }), address);
  await stub.engineLink({ ...prepare, probe: true });
  await stub.engineLink({ op: 'exchange', request: { job: jobFor(), command: { kind: 'poll' } } });
  check([{ ...main, operation: 'probe', outcome: 'returned' },
    { ...main, operation: 'poll', stub: 'reused', outcome: 'refused', reason: 'unavailable' }]);
});

for (const stage of ['verify', 'route', 'pop', 'take', 'boot']) {
  test('companion logs entry before verification and the last stage — ' + stage, async t => {
    const check = capture(t);
    const { storage, container } = setup(t);
    const ctx = { id: { name: address, toString: () => address }, storage, container: container.api,
      exports: { EngineOutbound: () => ({}) }, waitUntil: () => {} };
    const owner = { ...availableOwner, async pop() { throw new Error(message); },
      async claim(...args: Parameters<typeof availableOwner.claim>) {
        if (stage === 'take') throw new Error(message);
        return availableOwner.claim(...args);
      } };
    const env = { ...environment(call => worker.engineLink(call)), ENGINE_OWNER: { getByName: () => owner } };
    if (stage === 'pop') Object.assign(env.ENGINE, { getByName: () => assert.fail() });
    const worker: InstanceType<typeof NativeEngine> = new NativeEngine(ctx as never, env as never);
    if (stage === 'verify') {
      const call = scopedCall({ op: 'claim', turn, request: { job: jobFor(), command: startCommand } });
      assert.ok(call.op === 'claim' && call.source);
      call.source.proof = token;
      assert.equal((await worker.engineLink(call)).ok, false);
      check([{ ...entry, operation: 'claim' }, { ...exit, operation: 'claim', stage, outcome: 'refused', reason: 'no_grant' }]);
      return;
    }
    const probe = stage === 'route';
    const operation = probe ? 'probe' : 'prepare';
    const result = await connectEngine(env, address).engineLink({ ...prepare, ...(probe && { probe: true as const }) });
    assert.equal(result.ok, stage === 'boot');
    const outcome = stage === 'boot' ? { outcome: 'returned' } :
      { outcome: 'refused', reason: probe ? 'no_grant' : 'unavailable' };
    check([{ ...entry, operation }, { ...exit, operation, stage, ...(stage === 'take' && { takeAttempt: 2 }), ...(stage === 'boot' && { takeAttempt: 1 }), ...outcome },
      { ...main, operation, ...outcome }]);
  });
}

test('a hosted cleanup correlates across an unnamed wake without logging a request coordinate', async t => {
  const check = capture(t);
  const { storage, container } = setup(t);
  const installationId = claudeSource.installationId;
  const name = engineSandboxId(turn.turnJobId, installationId);
  const id = { toString: () => 'opaque-object-address' };
  const ENGINE = { idFromName: () => id, get: () => ({
    id, engineLink: (call: EngineLinkCall) => worker.engineLink(call),
  }) };
  const env = { ...transport, ENGINE, CHICKPEA_TENANCY: 'installation',
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'claude-code' }]), CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000) };
  storage.kv.set('chickpea.engine.installation.v1', installationId);
  const worker: InstanceType<typeof NativeEngine> = new NativeEngine({ id, storage, container: container.api } as never, env as never);
  const link = connectEngine(scopeInstallationEnv(env, { installationId }), name);
  const result = await link.engineLink({ op: 'exchange', installationId,
    request: { job: { ...jobFor(), hostId: name }, command: { kind: 'stop' } } });
  const outcome = result.ok ? { outcome: 'returned' } : { outcome: 'refused', reason: result.reason };
  check([{ ...entry, operation: 'stop' }, { ...exit, operation: 'stop', stage: 'route', ...outcome },
    { ...main, operation: 'stop', ...outcome }], opaqueTurnRef(String(id)));
});

test('an unavailable logging sink cannot change a refusal or a thrown value', async t => {
  const failure = new Error(message);
  t.mock.method(console, 'log', () => { throw failure; });
  const result = { ok: false, reason: 'busy' } as const;
  const link = connectEngine(environment(async () => result), address);
  assert.equal(await link.engineLink(prepare), result);
  const rejection = new Error(token);
  const other = connectEngine(environment(async () => { throw rejection; }), address);
  await assert.rejects(other.engineLink(prepare), error => error === rejection);
});

test('refusal labels are checked on the exact value logged, even on a malformed reply', async t => {
  const check = capture(t);
  let reads = 0;
  const link = connectEngine(environment(async () => ({
    ok: false, get reason() { return ++reads === 1 ? 'busy' as const : token as never; },
  })), address);
  const job = jobFor();
  await link.engineLink({ op: 'exchange', request: { job, command: { kind: token as never } } } as EngineLinkCall);
  check([{ ...main, operation: 'unknown', outcome: 'refused', reason: 'busy' }]);
});

test('a companion verification exception is recorded and its synchronous throw carries only the class', t => {
  const check = capture(t);
  const { storage, container } = setup(t);
  const failure = Object.assign(new Error(message), { overloaded: true });
  const env = environment(async () => assert.fail());
  const worker = new NativeEngine({ id: address, storage, container: container.api } as never, env as never);
  const call = scopedCall({ op: 'claim', turn, request: { job: jobFor(), command: startCommand } });
  Object.defineProperty(call, 'source', { get() { throw failure; } });
  assert.throws(() => worker.engineLink(call), (error: Error & { overloaded?: boolean }) =>
    error.message === 'Companion overloaded.' && error.overloaded === true && !error.cause);
  check([{ ...entry, operation: 'claim' }, { ...exit, operation: 'claim', stage: 'verify', outcome: 'threw', errorClass: 'overloaded' }]);
});

test('one submission joins both Workers without logging any model or transport content', async t => {
  const lines: Record<string, unknown>[] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    t.mock.method(console, level, (...args: Record<string, unknown>[]) => lines.push(...args));
  }
  const { storage, container } = setup(t, async () => ({
    async execute(run, permit) {
      await permit();
      await run.reads[0]!.call({ argument: 'canary_argument' }, 'call');
      return 'canary_answer';
    },
    async stop() { return true; }, async erase() {},
  }));
  const ctx = { id: { name: address, toString: () => address }, storage, container: container.api,
    exports: { EngineOutbound: () => ({}) }, waitUntil: () => {} };
  const env = { ...environment(call => worker.engineLink(call)), ENGINE_OWNER: { getByName: () => availableOwner } };
  const worker: InstanceType<typeof NativeEngine> = new NativeEngine(ctx as never, env as never);
  const link = connectEngine(env, address, turn);
  const job = jobFor();
  const claim = scopedCall({ op: 'claim', turn, request: { job, command: { kind: 'start', turn: {
    ...startCommand.turn, message: 'canary_prompt https://canary.invalid', reads: [{ ...startCommand.turn.reads[0]!, name: 'canary_model_name' }],
  } } } });
  assert.ok((await link.engineLink(claim)).ok);
  const exchange = (command: Extract<EngineLinkCall, { op: 'exchange' }>['request']['command']) =>
    link.engineLink(scopedCall({ op: 'exchange', request: { job, command } }));
  await exchange({ kind: 'permit', seq: 1 });
  const read = await exchange({ kind: 'poll' });
  assert.match(JSON.stringify(read), /canary_argument/);
  await exchange({ kind: 'result', seq: 2, output: 'canary_result' });
  assert.match(JSON.stringify(await exchange({ kind: 'poll' })), /canary_answer/);
  await assert.rejects(connectEngine(environment(async () => { throw new Error('canary_error'); }), address, turn).engineLink(claim));
  assert.doesNotMatch(JSON.stringify(lines), /canary|https?:\/\//);
  const links = lines.filter(line => [entry.event, exit.event, main.event].includes(String(line.event)));
  assert.deepEqual(new Set(links.map(line => line.process)), new Set(['main', 'companion']));
  assert.deepEqual(new Set(links.map(line => line.flueSubmissionRef)), new Set([opaqueId('fluesubmission', turn.flueSubmissionId)]));
});

test('the companion forwards only canonical opaque submission references', async t => {
  const { traceCompanionLink } = await import('../src/sandbox/native/engine-link-log.ts');
  const log = t.mock.method(console, 'log', () => {});
  const valid = opaqueId('fluesubmission', turn.flueSubmissionId);
  for (const ref of [valid, valid + 'a', valid.slice(0, -1), valid.replace('_', '_Z').slice(0, -1), 'x' + valid, valid + '\n']) {
    log.mock.resetCalls();
    await traceCompanionLink(turnRef, { op: 'exchange', request: { job: jobFor(), command: { kind: 'poll' } } },
      async () => ({ ok: true }), ref);
    assert.deepEqual(log.mock.calls.map(call => call.arguments[0].flueSubmissionRef),
      ref === valid ? [valid, valid] : [undefined, undefined]);
  }
});
