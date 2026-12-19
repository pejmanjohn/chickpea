import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import { claudeCodeExecution, ClaudeSdkError } from '../src/sandbox/native/claude-code.ts';
import type { DriverLaunch, DriverTurn } from '../src/sandbox/native/engine-driver.ts';
import { engineEntry } from '../src/sandbox/native/engine-registry.ts';
import { EngineTiming } from '../src/sandbox/native/engine-timing.ts';
import { fixtureLauncher } from './fixtures/claude-code/launcher.ts';

const claude = engineEntry('claude-code');
const turn: DriverTurn = {
  model: 'anthropic/claude-sonnet-4-6', effort: undefined, instructions: 'private system', message: 'private input',
  signal: new AbortController().signal, requestPermit: async () => 1,
  reads: [{ name: 'lookup', description: 'private tool', inputSchema: { type: 'object' }, call: async () => 'sent' }],
};

function fixture(mode = 'observe') {
  const dir = mkdtempSync(join(tmpdir(), 'driver-'));
  const binary = join(dir, 'claude');
  const path = join(dir, 'report');
  const fake = join(import.meta.dirname, 'fixtures/claude-code/fake-cli.mjs');
  writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${fake}' '${mode}' '${path}' "$@"\n`, { mode: 0o755 });
  const launch: DriverLaunch = {
    ...fixtureLauncher, binary, home: join(dir, 'home'), uid: process.getuid!(), gid: process.getgid!(),
    placeholder: 'fabricated', caFile: '/etc/ssl/cert.pem', sweep: () => true, maxModelRequests: 4,
  };
  const report = () => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  return {
    launch, report,
    async until(control: string) {
      const deadline = Date.now() + 5000;
      while (!report()?.control.includes(control)) {
        assert.ok(Date.now() < deadline, 'waiting for ' + control);
        await wait(10);
      }
    },
    [Symbol.dispose]() { rmSync(dir, { force: true, recursive: true }); },
  };
}

test('only enabled entries dispatch and a second driver requires no change to lookup', async () => {
  const second = {
    binary: '/inert', version: '0', placeholder: 'codex-chatgpt' as const,
    driver: { id: 'codex' as const, async prepare(): Promise<never> { throw new Error('inert'); } },
  };
  const table = { 'claude-code': claude, codex: second };
  assert.equal(engineEntry('claude-code', table), claude);
  await assert.rejects(engineEntry('codex', table).driver.prepare({} as DriverLaunch), /inert/);
  for (const id of ['codex', 'unknown', 'constructor', '__proto__']) assert.throws(() => engineEntry(id), /Unknown/);
  assert.throws(() => engineEntry('codex', { codex: claude }), /Unknown/);
});

test('the fixture rejects early POSTs and the driver requests permission only after checking the catalog', async t => {
  using fake = fixture('early-post');
  const attempts: string[] = [];
  let permitted = false;
  const server = createServer(async (req, res) => {
    assert.equal(req.method, 'POST');
    let body = '';
    for await (const chunk of req) body += chunk;
    attempts.push((permitted ? 'accepted ' : 'denied ') + (JSON.parse(body).phase ?? 'model'));
    res.writeHead(permitted ? 200 : 403).end('ok');
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const fixtureMessagesUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const parked = await claude.driver.prepare({ ...fake.launch, fixtureMessagesUrl });
  assert.equal(parked.state, 'parked');
  assert.deepEqual(fake.report().control, ['initialize']);
  assert.doesNotMatch(JSON.stringify(fake.report()), /private |lookup|sonnet/);
  assert.deepEqual(attempts, ['denied initialize']);
  const permit = Promise.withResolvers<number>();
  const waiting = Promise.withResolvers<void>();
  const run = parked.claim({ ...turn, async requestPermit() {
    assert.equal(fake.report().control.at(-1), 'mcp_status');
    waiting.resolve();
    const sequence = await permit.promise;
    permitted = true;
    return sequence;
  } });
  assert.equal(parked.state, 'claimed');
  assert.throws(() => parked.claim(turn), /consumed/);
  assert.throws(() => parked.dispose(), /claimed/);
  await Promise.race([waiting.promise, run.result]);
  assert.equal(fake.report().stdin, undefined);
  assert.deepEqual(attempts, ['denied initialize', 'denied claim_session']);
  permit.resolve(1);
  assert.equal(await run.result, 'Order 43: sent');
  assert.deepEqual(attempts, ['denied initialize', 'denied claim_session', 'accepted model', 'accepted model']);
  assert.equal(fake.report().stdin, turn.message);
  await run.erase();
});

test('dispose is idempotent, erases the parked home and prevents claim', async () => {
  using fake = fixture();
  const parked = await claude.driver.prepare(fake.launch);
  await Promise.all([parked.dispose(), parked.dispose()]);
  assert.equal(parked.state, 'disposed');
  assert.throws(() => parked.claim(turn), /consumed/);
  assert.equal(existsSync(fake.launch.home), false);
  assert.deepEqual(fake.report().control, ['initialize']);
});

test('failed verification sends no private data and cleans up the parked process', async () => {
  using fake = fixture();
  await assert.rejects(claude.driver.prepare({ ...fake.launch, async verify() { throw new Error('Unverified'); } }), /Unverified/);
  assert.deepEqual(fake.report().control, ['initialize']);
  assert.doesNotMatch(JSON.stringify(fake.report()), /private |lookup|sonnet/);
  assert.equal(existsSync(fake.launch.home), false);
});

test('a wrong catalog withholds the input and does not request a permit', async () => {
  using fake = fixture('wrong-tools');
  const parked = await claude.driver.prepare(fake.launch);
  let permits = 0;
  const run = parked.claim({ ...turn, requestPermit: async () => ++permits });
  await assert.rejects(run.result, /catalog/);
  assert.equal(permits, 0);
  assert.equal(fake.report().stdin, undefined);
  await run.erase();
});

for (const stage of ['claim_session', 'mcp_status']) {
  test('stop during ' + stage + ' interrupts without releasing input', async () => {
    using fake = fixture(stage === 'claim_session' ? 'hang-claim' : 'observe');
    const parked = await claude.driver.prepare(fake.launch);
    const run = parked.claim({ ...turn, requestPermit: () => new Promise(() => {}) });
    const failed = assert.rejects(run.result);
    await fake.until(stage);
    assert.ok(await run.stop());
    await failed;
    assert.ok(fake.report().control.includes('interrupt'));
    assert.equal(fake.report().stdin, undefined);
    await run.erase();
  });
}

test('abort during verification closes and erases the unclaimed process', async () => {
  using fake = fixture();
  const controller = new AbortController();
  const verifying = Promise.withResolvers<void>();
  const prepared = claude.driver.prepare({
    ...fake.launch, signal: controller.signal,
    verify() { verifying.resolve(); return new Promise(() => {}); },
  });
  await verifying.promise;
  controller.abort();
  await assert.rejects(prepared);
  assert.equal(existsSync(fake.launch.home), false);
  assert.deepEqual(fake.report().control, ['initialize']);
});

test('stop on a text delta still has an open SDK interrupt channel', async () => {
  using fake = fixture('interrupt');
  const parked = await claude.driver.prepare(fake.launch);
  const delta = Promise.withResolvers<string>();
  const run = parked.claim({ ...turn, onAnswerDelta: delta.resolve });
  const failed = assert.rejects(run.result);
  assert.equal(await delta.promise, 'waiting');
  await run.stop();
  await failed;
  assert.ok(fake.report().control.includes('interrupt'));
  await run.erase();
});

test('a refused model at claim sees only the empty bridge and cannot submit the user prompt', async () => {
  using fake = fixture('refused');
  const parked = await claude.driver.prepare(fake.launch);
  const run = parked.claim(turn);
  await assert.rejects(run.result, error => {
    assert.ok(error instanceof ClaudeSdkError);
    assert.equal(error.code, 'refused');
    assert.match(error.message, /option_not_applied/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.equal(fake.report().stdin, undefined);
  assert.deepEqual(fake.report().listed, []);
  await run.erase();
});

test('a denied permit closes the claimed CLI before input', async () => {
  using fake = fixture();
  const parked = await claude.driver.prepare(fake.launch);
  const run = parked.claim({ ...turn, async requestPermit() { throw new Error('denied'); } });
  await assert.rejects(run.result, /denied/);
  assert.equal(fake.report().stdin, undefined);
  await run.erase();
});

test('a restore or a foreign executable cannot enter prepare', async () => {
  using fake = fixture();
  const replacement = { ...fake.launch, restore: [] };
  await assert.rejects(claude.driver.prepare(replacement), /cold launch/);
  const { spawn: _spawn, ...foreign } = fake.launch;
  await assert.rejects(claude.driver.prepare(foreign), /executable/);
  assert.equal(fake.report(), undefined);
});

test('changing a schema while awaiting permission invalidates the served catalog', async () => {
  using fake = fixture();
  const parked = await claude.driver.prepare(fake.launch);
  const inputSchema = { type: 'object' };
  const run = parked.claim({
    ...turn, reads: [{ ...turn.reads[0]!, inputSchema }],
    async requestPermit() { inputSchema.type = 'string'; return 1; },
  });
  await assert.rejects(run.result, /catalog changed/);
  assert.equal(fake.report().stdin, undefined);
  await run.erase();
});

test('a failed cleanup does not replace the original proof error', async () => {
  using fake = fixture();
  let sweeps = 0;
  const proof = new Error('Unverified');
  await assert.rejects(claude.driver.prepare({
    ...fake.launch, sweep: () => ++sweeps === 1, async verify() { throw proof; },
  }), error => error === proof);
  assert.equal(sweeps, 2);
});

test('a parked process that exits cannot be claimed', async () => {
  using fake = fixture();
  const parked = await claude.driver.prepare(fake.launch);
  process.kill(fake.report().pid, 'SIGKILL');
  const deadline = Date.now() + 2000;
  while (parked.state === 'parked' && Date.now() < deadline) await wait(5);
  assert.equal(parked.state, 'disposed');
  assert.throws(() => parked.claim(turn), /consumed/);
  await parked.dispose();
});

test('child exit during status does not wait for the catalog deadline', async () => {
  using fake = fixture('exit-status');
  const parked = await claude.driver.prepare(fake.launch);
  const run = parked.claim(turn);
  await assert.rejects(run.result, error => error instanceof ClaudeSdkError && error.code === 'exited');
  assert.equal(fake.report().stdin, undefined);
  await run.erase();
});

for (const [stage, mode] of [
  ['startup', 'hang-initialize'], ['claim', 'hang-claim'], ['attach', 'hang-mcp_set_servers'],
  ['status', 'hang-mcp_status'], ['initialize', 'hang-initialize'],
] as const) {
  test('a silent CLI times out at ' + stage + ' and is dead before rejection', async t => {
    using fake = fixture(mode);
    // Run the actual timers at a shorter interval, including the SDK startup timer.
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number, ...args: unknown[]) =>
      schedule(fn, ms >= 4500 && ms <= 60000 ? 500 : ms, ...args));
    const execution = claudeCodeExecution({
      ...fake.launch, ...(stage === 'initialize' ? {
        restore: [{ name: 'lookup', callId: 'toolu_1', args: {}, output: 'private result' }],
      } : {}),
    });
    await assert.rejects(execution.execute(turn, turn.requestPermit), error => {
      assert.ok(error instanceof ClaudeSdkError, String(error));
      assert.equal(error.stage, stage);
      assert.equal(error.code, 'timeout');
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    const report = fake.report();
    assert.throws(() => process.kill(report.pid, 0), { code: 'ESRCH' });
    assert.equal(report.stdin, undefined);
    if (stage === 'startup') assert.deepEqual(report.mcp, []);
    if (stage === 'claim') assert.deepEqual(report.listed, []);
    assert.equal(existsSync(fake.launch.home + '-restore'), false);
    await execution.erase();
  });
}

test('a turn outlasts every driver deadline while its result is pending and ends on Stop', async t => {
  using fake = fixture('hang-result');
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number, ...args: unknown[]) =>
    schedule(fn, ms >= 4500 && ms <= 60000 ? 500 : ms, ...args));
  const execution = claudeCodeExecution({ ...fake.launch });
  const outcome = execution.execute(turn, turn.requestPermit).then(() => 'answered', () => 'ended');
  // Four times the shortened deadline: a tool the host runs can take minutes.
  const waited = new Promise<string>(resolve => { schedule(() => resolve('running'), 2000); });
  assert.equal(await Promise.race([outcome, waited]), 'running');
  assert.doesNotThrow(() => process.kill(fake.report().pid, 0));
  await execution.stop();
  assert.equal(await outcome, 'ended');
  assert.throws(() => process.kill(fake.report().pid, 0), { code: 'ESRCH' });
  await execution.erase();
});

test('abort just after proof cannot return a parked handle', async t => {
  using fake = fixture();
  const timing = new EngineTiming();
  const start = timing.start.bind(timing);
  const controller = new AbortController();
  t.mock.method(timing, 'start', (...args: Parameters<EngineTiming['start']>) => {
    if (args[1] === 'prepared') controller.abort();
    return start(...args);
  });
  await assert.rejects(claude.driver.prepare({ ...fake.launch, timing, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(existsSync(fake.launch.home), false);
  assert.throws(() => process.kill(fake.report().pid, 0), { code: 'ESRCH' });
});

test('empty discovery denies an early call and refreshes without a second attachment', async () => {
  using fake = fixture('early-call');
  const parked = await claude.driver.prepare(fake.launch);
  const report = fake.report();
  assert.deepEqual(report.parked, []);
  assert.equal(report.early.result.isError, true);
  assert.equal(report.stdin, undefined);
  const run = parked.claim(turn);
  assert.equal(await run.result, 'Order 43: sent');
  assert.equal(fake.report().notifications, 1);
  assert.deepEqual(fake.report().listed, ['lookup']);
  assert.ok(!fake.report().control.includes('mcp_set_servers'));
  await run.erase();
});

for (const mode of ['no-refresh', 'stale-tools']) {
  test(mode + ' requires independent attachment and exact confirmation before input', async () => {
    using fake = fixture(mode);
    const parked = await claude.driver.prepare(fake.launch);
    let permits = 0;
    const run = parked.claim({ ...turn, requestPermit: async () => ++permits });
    if (mode === 'stale-tools') {
      await assert.rejects(run.result, /catalog/);
      assert.equal(permits, 0);
      assert.equal(fake.report().stdin, undefined);
    } else {
      assert.equal(await run.result, 'Order 43: sent');
      assert.equal(fake.report().stdin, turn.message);
    }
    assert.ok(fake.report().control.includes('mcp_set_servers'));
    assert.equal(fake.report().mcp.filter((item: { method: string }) => item.method === 'initialize').length, 2);
    await run.erase();
  });
}

test('a schema changed after refresh cannot pass the final check even with matching names', async () => {
  using fake = fixture();
  const parked = await claude.driver.prepare(fake.launch);
  const inputSchema = { type: 'object' };
  const run = parked.claim({ ...turn, reads: [{ ...turn.reads[0]!, inputSchema }], async requestPermit() {
    inputSchema.type = 'string';
    return 1;
  } });
  await assert.rejects(run.result, /catalog changed/);
  assert.equal(fake.report().stdin, undefined);
  await run.erase();
});
