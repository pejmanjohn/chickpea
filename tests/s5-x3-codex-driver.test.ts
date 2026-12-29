import { CODEX_VERSION } from '../src/sandbox/native/engine-spec.ts';
import assert from 'node:assert/strict';
import { spawn, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate, setTimeout as wait } from 'node:timers/promises';

import { engineSettings } from '../src/agents/engine-settings.ts';
import { CODEX_BINARY, codexDriver, type CodexTurn } from '../src/sandbox/native/codex-driver.ts';
import { EngineTiming, emitDriverFailure, emitDaemonTiming, emitProcessExit } from '../src/sandbox/native/engine-timing.ts';
import { DROP, SETPRIV } from '../src/sandbox/native/engine-bootstrap.ts';
import type { DriverLaunch } from '../src/sandbox/native/engine-driver.ts';
import { engineEntry } from '../src/sandbox/native/engine-registry.ts';
import { setup, jobFor, startCommand, turn } from './fixtures/engine-container.ts';
import { prepareExecution } from '../src/sandbox/native/daemon.ts';
import { ToolFailure } from '../src/sandbox/native/practice-worker.ts';

const echo = { name: 'echo', description: 'Return a word', inputSchema: { type: 'object' } };
const restore = [{ name: 'echo', callId: 'old', args: { original: true }, output: 'previous' }];
function fixture(mode = 'answer') {
  const dir = mkdtempSync(join(tmpdir(), 'codex-fixture-'));
  const home = join(dir, 'home');
  const log = join(dir, 'frames');
  const frames = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const methods = () => frames().map(m => m.method);
  const events: string[] = [];
  let permits = 0;
  const turn: CodexTurn = {
    model: 'openai/gpt-5.5', effort: undefined, instructions: 'private', message: 'input', signal: new AbortController().signal,
    requestPermit: async () => { events.push('permit'); return ++permits; },
    onAnswerDelta: delta => events.push(delta),
    reads: [{ ...echo, async call(args, callId) {
      events.push('start ' + callId);
      await wait(10);
      events.push('end ' + callId);
      return 'result ' + args.n;
    } }],
  };
  const launch: DriverLaunch = {
    home, uid: process.getuid!(), gid: process.getgid!(), caFile: '/fixture-ca',
    placeholder: 'fabricated', maxModelRequests: 4, binary: CODEX_BINARY, sweep: () => true, verify: async () => {},
    spawn: ((command: string, args: string[], options: SpawnOptionsWithoutStdio) => {
      assert.equal(command, SETPRIV);
      assert.deepEqual(args, [...DROP, CODEX_BINARY, 'app-server', '--listen', 'stdio://']);
      assert.equal(options.detached, true);
      assert.equal(options.cwd, join(home, 'work'));
      assert.deepEqual(options.env, {
        HOME: home, TMPDIR: join(home, 'tmp'), CODEX_HOME: join(home, 'cfg'), CODEX_CA_CERTIFICATE: '/fixture-ca',
        PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
      });
      return spawn(process.execPath, [join(import.meta.dirname, 'fixtures/codex/app-server.mjs'), mode, log], options);
    }) as typeof spawn,
  };
  return {
    home, launch, frames, methods, turn, events,
    async until(value: string) {
      const deadline = Date.now() + 5000;
      while (!methods().includes(value) && !events.includes(value)) {
        assert.ok(Date.now() < deadline, 'waiting for ' + value);
        await wait(10);
      }
    },
    [Symbol.dispose]() { rmSync(dir, { recursive: true, force: true }); },
  };
}

test('registry selects Codex and denies explicitly disabled entries', () => {
  assert.equal(engineEntry('codex').driver, codexDriver);
  assert.throws(() => engineEntry('codex', { codex: {
    binary: CODEX_BINARY, version: CODEX_VERSION, placeholder: 'codex-chatgpt', driver: codexDriver, enabled: false,
  } }));
});

test('private synthetic home, parked with only initialize, disposed once', async () => {
  using f = fixture();
  const p = await codexDriver.prepare(f.launch);
  await f.until('initialized');
  assert.equal(p.state, 'parked');
  assert.deepEqual(f.methods(), ['initialize', 'initialized']);
  assert.equal(statSync(f.home).mode & 0o777, 0o700);
  const auth = join(f.home, 'cfg/auth.json');
  assert.equal(statSync(auth).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(auth, 'utf8')).tokens.access_token, 'fabricated');
  const config = readFileSync(join(f.home, 'cfg/config.toml'), 'utf8');
  assert.match(config, /^\[features\]\n[^\[]*^statsig_gates=false$/m);
  for (const setting of ['shell_tool=false', 'supports_websockets=false', 'request_max_retries=0',
    'stream_max_retries=0', 'tool_output_token_limit=2031616', 'requires_openai_auth=true']) assert.ok(config.includes(setting));
  await Promise.all([p.dispose(), p.dispose()]);
  assert.equal(p.state, 'disposed');
  assert.throws(() => p.claim(f.turn));
  assert.ok(!existsSync(f.home));
});

test('one claim binds the isolated catalog and releases text after the permit', async () => {
  using f = fixture();
  const p = await codexDriver.prepare(f.launch);
  const gate = Promise.withResolvers<number>();
  f.turn.requestPermit = () => { f.events.push('permit'); return gate.promise; };
  const run = p.claim(f.turn);
  assert.throws(() => p.claim(f.turn));
  assert.throws(() => p.dispose());
  await f.until('permit');
  assert.deepEqual(f.methods(), ['initialize', 'initialized', 'thread/start']);
  assert.deepEqual(f.frames()[2].params, {
    cwd: join(f.home, 'work'), model: 'gpt-5.5', ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
    baseInstructions: 'private', developerInstructions: '', isolatedDynamicTools: true, environments: [],
    dynamicTools: [{ ...echo, type: 'function', deferLoading: false }],
  });
  gate.resolve(1);
  assert.equal(await run.result, 'OK');
  assert.deepEqual(f.events, ['permit', 'OK']);
  assert.deepEqual(f.frames()[3].params, { threadId: 'thread', effort: 'medium', input: [{ type: 'text', text: 'input' }] });
  await run.erase();
  assert.ok(!existsSync(f.home));
  for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
    using next = fixture();
    const run = (await codexDriver.prepare(next.launch)).claim({ ...next.turn, effort });
    assert.equal(await run.result, 'OK');
    assert.equal(next.frames()[3].params.effort, effort);
    await run.erase();
  }
});

for (const mode of ['tool', 'double']) test('one continuation permit for ' + (mode === 'double' ? 'each queued tool' : mode), async () => {
  using f = fixture(mode);
  const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
  assert.equal(await run.result, 'OK');
  assert.deepEqual(f.events, ['permit', 'start call_0', 'end call_0',
    ...(mode === 'double' ? ['permit', 'start call_1', 'end call_1'] : []), 'permit', 'OK']);
  assert.deepEqual(f.frames().slice(4), (mode === 'double' ? [0, 1] : [0]).map(id => ({
    id, result: { success: true, contentItems: [{ type: 'inputText', text: 'result ' + id }] },
  })));
  await run.erase();
});

for (const failure of ['stop', 'permit', 'tool_call', 'permit_limit']) {
  test('a queued Codex batch releases no further result after ' + failure, async t => {
    using f = fixture(failure === 'permit_limit' ? 'batch-limit' : 'batch');
    const timing = new EngineTiming();
    const warn = t.mock.method(console, 'warn', () => {});
    const ac = new AbortController();
    const reads: number[] = [];
    let permits = 0;
    const run = (await codexDriver.prepare({ ...f.launch, timing, maxModelRequests: 2 })).claim({
      ...f.turn, signal: ac.signal,
      reads: [{ ...echo, async call(args) {
        reads.push(Number(args.n));
        if (args.n === 2 && failure === 'tool_call') throw new Error('private tool detail');
        return String(args.n);
      } }],
      async requestPermit() {
        if (++permits === 3) {
          if (failure === 'stop') ac.abort();
          if (failure === 'permit') throw new Error('private refusal');
        }
        return permits;
      },
    });
    await assert.rejects(run.result);
    await run.erase();
    const drained = failure === 'permit_limit';
    assert.deepEqual(reads, drained ? [3, 2, 1, 4] : [3, 2]);
    assert.deepEqual(f.frames().filter(m => m.result).map(m => m.id), drained ? [3, 2, 1] : [3]);
    assert.equal(permits, drained ? 4 : failure === 'tool_call' ? 2 : 3);
    const refs = { turnRef: 'turn_' + 'a'.repeat(24), launchRef: '11111111-1111-4111-b111-111111111111' };
    emitDriverFailure(refs, timing.snapshot());
    assert.deepEqual(warn.mock.calls.map(c => c.arguments[0]), failure === 'stop' ? [] : [
      { event: 'chickpea.codex.failure', ...refs, errorCode: 'codex_protocol', reason: failure },
    ]);
  });
}

test('a tool failure is returned with its call identity and error status', async () => {
  using f = fixture('tool');
  f.turn.reads = [{ ...echo, async call() { throw new ToolFailure('unavailable'); } }];
  const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
  assert.equal(await run.result, 'OK');
  assert.deepEqual(f.frames()[4], { id: 0, result: { success: false, contentItems: [{ type: 'inputText', text: 'unavailable' }] } });
  await run.erase();
});

test('restores confirmed history before asking to continue', async () => {
  using f = fixture();
  f.turn.restore = restore;
  const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
  assert.equal(await run.result, 'OK');
  const [, , , inject, start] = f.frames();
  assert.equal(inject.method, 'thread/inject_items');
  assert.deepEqual(inject.params.items, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'input' }] },
    { type: 'function_call', name: 'echo', arguments: '{"original":true}', call_id: 'old' },
    { type: 'function_call_output', output: 'previous', call_id: 'old' },
  ]);
  assert.match(start.params.input[0].text, /^Continue/);
  await run.erase();
});

test('restored calls are announced under another turn, and are neither a violation nor a rejected call', async () => {
  using f = fixture();
  const rejected: unknown[] = [];
  f.turn.restore = [...restore, { ...restore[0]!, callId: 'withdrawn', name: 'tool_no_longer_mounted' }];
  f.turn.rejectedTool = async (...call) => { rejected.push(call); };
  const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
  assert.equal(await run.result, 'OK');
  assert.equal(f.frames().find(m => m.method === 'thread/start')?.params.experimentalRawEvents, true);
  assert.deepEqual(rejected, []);
  await run.erase();
});

test('turn/started may arrive before the turn/start reply', async () => {
  using f = fixture('early-start');
  const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
  assert.equal(await run.result, 'OK');
  assert.deepEqual(f.events, ['permit', 'OK']);
  await run.erase();
});

for (const mode of ['approval', 'undeclared', 'built-in', 'wrong-turn', 'early-mismatch', 'duplicate', 'unknown-id', 'failed', 'defaults']) {
  test('refuses ' + mode, async () => {
    using f = fixture(mode);
    const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
    await assert.rejects(run.result);
    assert.ok(!f.frames().some(m => m.result));
    await run.erase();
  });
}

test('oversized and malformed output fails before granting continuation', async () => {
  using valid = fixture('tool');
  const page = 'x'.repeat(180_000);
  valid.turn.reads = [{ ...echo, call: async () => page }];
  const accepted = (await codexDriver.prepare(valid.launch)).claim(valid.turn);
  assert.equal(await accepted.result, 'OK');
  assert.equal(valid.frames()[4].result.contentItems[0].text, page);
  await accepted.erase();
  for (const text of ['x'.repeat(2 * 1024 * 1024 - 64 * 1024 + 1), '\ud800']) {
    using f = fixture('tool');
    f.turn.reads = [{ ...echo, call: async () => text }];
    const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
    await assert.rejects(run.result, /tool result/);
    assert.deepEqual(f.events, ['permit']);
    await run.erase();
  }
});

test('failed privilege proof sends nothing and erases the new home', async () => {
  using f = fixture();
  f.launch.verify = async () => { throw new Error('unsafe'); };
  await assert.rejects(codexDriver.prepare(f.launch), /unsafe/);
  assert.deepEqual(f.frames(), []);
  assert.ok(!existsSync(f.home));
});

test('claim rechecks privileges before thread instructions', async () => {
  using f = fixture();
  const p = await codexDriver.prepare(f.launch);
  f.launch.verify = async () => { throw new Error('unsafe'); };
  const run = p.claim(f.turn);
  await assert.rejects(run.result, /unsafe/);
  assert.ok(!f.methods().includes('thread/start'));
  await run.erase();
});

test('abort while initializing and while parked', async () => {
  for (const mode of ['hold-initialize', 'answer']) {
    using f = fixture(mode);
    const ac = new AbortController();
    const pending = codexDriver.prepare({ ...f.launch, signal: ac.signal });
    if (mode === 'answer') {
      const p = await pending;
      ac.abort();
      assert.equal(p.state, 'disposed');
      await p.dispose();
    } else {
      await f.until('initialize');
      ac.abort();
      await assert.rejects(pending);
    }
    assert.ok(!existsSync(f.home));
  }
});

for (const stage of ['thread/start', 'thread/inject_items', 'permit', 'turn/start', 'tool', 'completion', 'hang']) {
  test('stop at ' + stage, async () => {
    const mode = ['tool', 'hang'].includes(stage) ? stage : 'hold-' + stage;
    using f = fixture(mode);
    if (stage === 'thread/inject_items') f.turn.restore = restore;
    if (stage === 'permit') f.turn.requestPermit = () => { f.events.push('permit'); return new Promise(() => {}); };
    if (stage === 'tool') f.turn.reads = [{ ...echo, call() { f.events.push('tool'); return new Promise(() => {}); } }];
    const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
    const rejected = assert.rejects(run.result);
    await f.until(stage === 'completion' ? 'OK' : stage === 'hang' ? 'turn/start' : stage);
    if (stage === 'hang') await wait(50);
    assert.equal(await run.stop(), true);
    await rejected;
    if (['completion', 'tool', 'hang'].includes(stage)) assert.ok(f.methods().includes('turn/interrupt'));
    await run.erase();
    assert.ok(!existsSync(f.home));
  });
}

test('abort a blocked privilege proof without sending initialize', async () => {
  using f = fixture();
  const ac = new AbortController();
  const pending = codexDriver.prepare({ ...f.launch, signal: ac.signal, verify: () => new Promise(() => {}) });
  ac.abort();
  await assert.rejects(pending);
  assert.deepEqual(f.frames(), []);
  assert.ok(!existsSync(f.home));
});

test('abort the second permit without releasing the result or running another call', async () => {
  using f = fixture('tool');
  const ac = new AbortController();
  f.turn.signal = ac.signal;
  let n = 0;
  f.turn.requestPermit = async () => {
    if (++n === 1) return n;
    f.events.push('continuation');
    return new Promise<number>(() => {});
  };
  const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
  await f.until('continuation');
  ac.abort();
  await assert.rejects(run.result);
  assert.ok(f.methods().includes('turn/interrupt'));
  assert.ok(!f.frames().some(frame => frame.result));
  await run.erase();
});

test('request ceiling prevents releasing a further model request', async () => {
  using f = fixture('tool');
  const run = (await codexDriver.prepare({ ...f.launch, maxModelRequests: 1 })).claim(f.turn);
  await assert.rejects(run.result);
  assert.deepEqual(f.events, ['permit', 'start call_0', 'end call_0']);
  assert.ok(!f.frames().some(frame => frame.result));
  await run.erase();
});

test('a relaunch cannot inject an active turn larger than the pinned pre-turn compaction limit', async () => {
  for (const [model, fits, released] of [
    ['openai/gpt-6-astra', false, false], ['openai/gpt-6.2-sol', true, false],
    ['openai/gpt-6.1-sol', true, true], ['openai/gpt-6.1-terra', true, true], ['openai/gpt-6-astra', false, true],
  ] as const) {
    using f = fixture();
    const timing = new EngineTiming();
    f.turn.restore = [{ ...restore[0]!, output: '文'.repeat(320_000) }];
    const run = (await codexDriver.prepare({ ...f.launch, timing })).claim({
      ...f.turn, model, ...(!released && engineSettings({ model }, 'codex')), instructions: 'a'.repeat(20_000),
    });
    if (fits) assert.equal(await run.result, 'OK');
    else {
      await assert.rejects(run.result);
      const refs = { turnRef: 'turn_' + 'a'.repeat(24), launchRef: '11111111-1111-4111-b111-111111111111' };
      assert.equal(emitDriverFailure(refs, timing.snapshot()), 'codex_context');
    }
    assert.equal(f.methods().includes('thread/inject_items'), fits);
    assert.equal(f.methods().includes('turn/start'), fits);
    await run.erase();
  }
});

test('a changed dynamic catalog requires a new launch', async () => {
  using f = fixture('hold-completion');
  const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
  await f.until('OK');
  run.retool(f.turn.reads);
  assert.throws(() => run.retool([]), /restored launch/);
  await assert.rejects(run.result);
  await run.erase();
});

test('unknown notifications abort with only a closed category', async t => {
  using f = fixture('unexpected');
  const warn = t.mock.method(console, 'warn', () => {});
  const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
  await assert.rejects(run.result);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[{ event: 'chickpea.codex.unknown_notification', kind: 'account' }]]);
  await run.erase();
});

test('only a pooled Codex launch survives the prediction timer and rechecks its child', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  using f = fixture();
  const ordinary = await codexDriver.prepare(f.launch);
  t.mock.timers.tick(15_000);
  assert.equal(ordinary.state, 'disposed');
  await ordinary.dispose();
  using pool = fixture();
  const proofs: number[] = [];
  const blank = await codexDriver.prepare({ ...pool.launch, blank: true, async verify(pid) { proofs.push(pid); } });
  await pool.until('initialized');
  t.mock.timers.tick(300_000);
  assert.equal(await blank.verifyParked(), 300_000);
  assert.deepEqual(pool.methods(), ['initialize', 'initialized']);
  assert.equal(proofs.length, 2);
  const run = blank.claim(pool.turn);
  assert.equal(await run.result, 'OK');
  assert.ok(proofs.length >= 4);
  assert.equal(new Set(proofs).size, 1);
  await run.erase();
});

for (const [mode, reason, site, method] of [
  ['thread-error', 'codex_invalid_request', 'rpc_error'], ['turn-error', 'codex_model', 'error_event'],
  ['stream-error', 'codex_connection', 'error_event'], ['completion-error', 'codex_auth', 'turn_error'],
  ['private-error', 'codex_turn', 'error_event'], ['early-mismatch', 'codex_protocol', 'start_reply'],
  ['warning', 'codex_warning', 'warning', 'warning'],
  ['approval', 'codex_protocol', 'refused', 'item/commandExecution/requestApproval'],
  ['undeclared', 'codex_protocol', 'tool', 'item/tool/call'],
  ['built-in', 'codex_protocol', 'item_type', 'item/started'],
  ['patch', 'codex_protocol', 'item_type', 'item/completed'],
  ['wrong-turn', 'codex_protocol', 'turn', 'item/started'],
  ['foreign-info', 'codex_protocol', 'turn', 'model/verification'],
  ['foreign-thread', 'codex_protocol', 'thread', 'thread/name/updated'],
  ['rerouted', 'codex_protocol', 'refused', 'model/rerouted'],
  ['unexpected', 'codex_protocol', 'unknown', 'other'],
  ['wrong-envelope', 'codex_protocol', 'envelope', 'skills/changed'],
  ['hidden', 'codex_protocol', 'moderation', 'turn/moderationMetadata'],
  ['missing-phase', 'codex_protocol', 'answer', 'turn/completed'],
] as const) test('reports a fixed reason for ' + mode + ' without CLI prose', async t => {
  using f = fixture(mode);
  const timing = new EngineTiming();
  const warn = t.mock.method(console, 'warn', () => {});
  const run = (await codexDriver.prepare({ ...f.launch, timing })).claim(f.turn);
  await assert.rejects(run.result, error => error instanceof Error && !error.message.includes('sensitive'));
  const info = t.mock.method(console, 'info', () => {});
  const refs = { turnRef: 'turn_' + 'a'.repeat(24), launchRef: '11111111-1111-4111-b111-111111111111' };
  emitDaemonTiming(refs, timing.snapshot());
  emitDriverFailure(refs, timing.snapshot());
  const detail = { reason: site, ...(method ? { method } : {}) };
  assert.deepEqual(warn.mock.calls.at(-1)!.arguments, [{ event: 'chickpea.codex.failure', ...refs, errorCode: reason, ...detail }]);
  const span = info.mock.calls[0]!.arguments[0].spans.find((s: { phase: string }) => s.phase === reason);
  assert.equal(span.outcome, 'error');
  assert.equal(span.reason, site);
  assert.equal(span.method, method);
  assert.doesNotMatch(JSON.stringify([warn.mock.calls, info.mock.calls].flat().map(c => c.arguments)), /sensitive|private-string/);
  await run.erase();
});

test('the pinned missing Code Mode host warning leaves isolated tools available', async () => {
  using f = fixture('isolated-warning');
  const run = (await codexDriver.prepare(f.launch)).claim({ ...f.turn, model: 'openai/gpt-6.1-terra' });
  assert.equal(await run.result, 'OK');
  assert.equal(f.frames()[2].params.model, 'gpt-6.1-terra');
  await run.erase();
});

test('every server method in the pinned app-server has one policy', async () => {
  const pin = engineEntry('codex').version;
  const { request, notification } = JSON.parse(readFileSync(
    join(import.meta.dirname, 'fixtures/codex/server-methods-' + pin + '.json'), 'utf8'));
  const { codexMethods }: { codexMethods: Record<string, string> } = await import('../src/sandbox/native/codex-driver.ts');
  assert.deepEqual(Object.keys(codexMethods ?? {}), [...request, ...notification]);
  for (const name of request) assert.equal(codexMethods[name], name === 'item/tool/call' ? 'used' : 'refused');
  for (const name of notification) assert.ok(['used', 'ignored', 'thread', 'turn', 'refused'].includes(codexMethods[name]!));
});

for (const mode of ['metadata', 'startup']) {
  test('informational ' + mode + ' leaves only the declared answer and original permit', async () => {
    using f = fixture(mode);
    const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
    assert.equal(await run.result, 'OK');
    assert.deepEqual(f.events, ['permit', 'OK']);
    await run.erase();
  });
}

test('a missing usage breakdown cannot signal that the tool batch drained', async () => {
  using f = fixture('usage-shape');
  const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
  await assert.rejects(run.result);
  await run.erase();
});

test('the completed item cannot release an answer marked for blocking', async () => {
  using f = fixture('blocked');
  const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
  await assert.rejects(run.result);
  await run.erase();
});

for (const mode of ['init-error', 'unexpected']) {
  test('the companion reports one ' + mode + ' failure even when the daemon trace fills', async t => {
    using f = fixture(mode);
    const timing = new EngineTiming();
    for (let i = 0; i < 64; i++) timing.start('cli', 'spawn')();
    const warn = t.mock.method(console, 'warn', () => {});
    const info = t.mock.method(console, 'info', () => {});
    const engine = setup(t, (launch, entry) => prepareExecution({ ...f.launch, ...launch, timing }, entry), timing);
    const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
    const ready = await engine.link({ op: 'prepare', turn: ref, engine: 'codex', readyBy: Date.now() + 15_000 });
    if (mode === 'init-error') assert.equal(ready.ok, false);
    else {
      const job = { ...jobFor(), harness: 'codex', fundingId: 'openai/', model: f.turn.model };
      assert.ok((await engine.claimAndPermit({ op: 'claim', turn: ref, request: { job, command: startCommand } })).ok);
      let progress;
      do { progress = await engine.progress(job, { kind: 'poll' }); }
      while (progress.kind === 'running' || progress.kind === 'stopping');
      assert.equal(progress.kind, 'stopped');
      await engine.progress(job, { kind: 'erase' });
      assert.ok((await engine.link({ op: 'release', turn: ref, first: job, opened: [job.submissionId] })).ok);
      await setImmediate();
    }
    const reason = mode === 'init-error' ? 'rpc_error' : 'unknown';
    const failures = warn.mock.calls.map(c => c.arguments[0]).filter(e => e.event === 'chickpea.codex.failure');
    assert.deepEqual(failures.map(e => e.reason), [reason]);
    assert.ok(info.mock.calls.some(c => c.arguments[0].process === 'daemon' &&
      c.arguments[0].spans.some((s: { reason?: string }) => s.reason === reason)));
  });
}

for (const cold of [false, true]) {
  test('prior work waits for permission and stays outside live Codex calls on ' + (cold ? 'restore' : 'claim'), async () => {
    using f = fixture();
    f.turn.history = { omitted: 4, items: [
      { role: 'user', text: 'Prior request' },
      { role: 'tools', calls: [{ name: 'withdrawn', args: { key: 42 }, output: 'private page', error: false }] },
      { role: 'assistant', text: 'Prior answer' },
    ] };
    if (cold) f.turn.restore = [{ ...restore[0]!, callId: 'cp_history_1' }];
    const gate = Promise.withResolvers<number>();
    f.turn.requestPermit = () => { f.events.push('permit'); return gate.promise; };
    const run = (await codexDriver.prepare(f.launch)).claim(f.turn);
    await f.until('permit');
    assert.doesNotMatch(JSON.stringify(f.frames()), /private page|withdrawn/);
    gate.resolve(1);
    assert.equal(await run.result, 'OK');
    await run.erase();
    assert.deepEqual(f.events, ['permit', 'OK']);
    const items = f.frames().find(m => m.method === 'thread/inject_items')?.params.items;
    assert.match(items?.[0].content[0].text ?? '', /4 earlier exchanges omitted/);
    assert.equal(items[1].content[0].text, 'Prior request');
    assert.equal(items[2].name, 'withdrawn');
    assert.equal(items[2].arguments, '{"key":42}');
    assert.deepEqual(items[3], { type: 'function_call_output', call_id: items[2].call_id, output: 'private page' });
    assert.equal(items[4].content[0].text, 'Prior answer');
    if (cold) {
      assert.equal(items[5].content[0].text, f.turn.message);
      assert.notEqual(items[6].call_id, items[2].call_id);
      assert.equal(items[7].output, 'previous');
    } else assert.equal(f.frames().at(-1).params.input[0].text, f.turn.message);
  });
}

for (const missing of [false, true]) {
  test('Codex reports a failed launch before destroy ' + (missing ? 'without daemon timing' : 'with the trace'), async t => {
    using f = fixture('stream-error');
    const timing = new EngineTiming();
    const warn = t.mock.method(console, 'warn', () => {});
    const info = t.mock.method(console, 'info', () => {});
    const engine = setup(t, (launch, entry) => prepareExecution({ ...f.launch, ...launch, timing }, entry), missing ? undefined : timing);
    const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
    const job = { ...jobFor(), harness: 'codex', fundingId: 'openai/', model: f.turn.model };
    const failures = () => warn.mock.calls.map(c => c.arguments[0]).filter(e => e.event === 'chickpea.codex.failure');
    const traces = () => info.mock.calls.map(c => c.arguments[0]).filter(e => e.process === 'daemon');
    assert.ok((await engine.claimAndPermit({ op: 'claim', turn: ref, request: { job, command: startCommand } })).ok);
    let p;
    do { p = await engine.progress(job, { kind: 'poll' }); } while (p.kind === 'running' || p.kind === 'stopping');
    assert.equal(p.kind, 'stopped');
    assert.equal(engine.container.calls.killed, 0);
    assert.deepEqual(failures().map(e => [e.launchRef, e.errorCode, e.reason]), [
      [job.submissionId, 'codex_connection', missing ? 'daemon_unavailable' : 'error_event'],
    ]);
    if (!missing) assert.ok(traces().some(e => e.launchRef === job.submissionId &&
      e.spans.some((s: { reason?: string }) => s.reason === 'error_event')));
    await engine.progress(job, { kind: 'erase' });
    assert.ok((await engine.link({ op: 'release', turn: ref, first: job, opened: [job.submissionId] })).ok);
    await setImmediate();
    assert.equal(failures().length, 1);
    assert.equal(traces().length, missing ? 0 : 1);
  });
}

test('Codex distinguishes losing the daemon from asking it to stop', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'info', () => {});
  for (const lost of [false, true]) {
    const engine = setup(t);
    engine.container.state.holdTools = true;
    const ref = { ...turn, engine: 'codex' as const, apiModel: 'gpt-5.5' };
    const job = { ...jobFor(), harness: 'codex', fundingId: 'openai/', model: 'openai/gpt-5.5' };
    assert.ok((await engine.claimAndPermit({ op: 'claim', turn: ref, request: { job, command: startCommand } })).ok);
    if (lost) {
      engine.container.state.running = false;
      const result = await engine.link({ op: 'exchange', request: { job, command: { kind: 'poll' } } });
      assert.equal(result.ok, false);
    } else {
      await engine.progress(job, { kind: 'stop' });
      await engine.progress(job, { kind: 'erase' });
    }
    const failures = warn.mock.calls.map(c => c.arguments[0]).filter(e => e.event === 'chickpea.codex.failure');
    assert.deepEqual(failures.map(e => [e.launchRef, e.reason]), lost ? [[job.submissionId, 'daemon_unavailable']] : []);
  }
});

for (const [mode, exitClass, stage] of [
  ['kill-before-output', 'sigkill', 'before_output'],
  ['term-during-request', 'sigterm', 'during_request'],
  ['answer', 'zero', 'after_answer'],
]) test('Codex exit during ' + mode + ' survives a full trace', async t => {
  using f = fixture(mode);
  const timing = new EngineTiming();
  for (let i = 0; i < 64; i++) timing.start('cli', 'spawn')();
  const info = t.mock.method(console, 'info', () => {});
  const result = codexDriver.prepare({ ...f.launch, timing }).then(p => p.claim(f.turn).result);
  if (mode === 'answer') assert.equal(await result, 'OK');
  else await assert.rejects(result);
  const refs = { turnRef: 'turn_' + 'a'.repeat(24), launchRef: '11111111-1111-4111-b111-111111111111' };
  const data = timing.snapshot();
  assert.ok(data.length <= 258 && data.every(Number.isFinite));
  emitProcessExit(refs, data);
  emitProcessExit(refs, data, data);
  assert.deepEqual(info.mock.calls.map(c => c.arguments[0]), [
    { event: 'chickpea.native_engine.cli_exit', ...refs, exitClass, stage },
  ]);
});
