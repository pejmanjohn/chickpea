import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import type { DriverLaunch, DriverTurn } from '../src/sandbox/native/engine-driver.ts';
import { engineEntry } from '../src/sandbox/native/engine-registry.ts';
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

test('a parked CLI has no private data and a single claim waits for its permit before any model POST', async t => {
  using fake = fixture();
  let posts = 0;
  const server = createServer((req, res) => {
    assert.equal(req.method, 'POST');
    posts++;
    res.end('ok');
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const fixtureMessagesUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const parked = await claude.driver.prepare({ ...fake.launch, fixtureMessagesUrl });
  assert.equal(parked.state, 'parked');
  assert.deepEqual(fake.report().control, ['initialize']);
  assert.doesNotMatch(JSON.stringify(fake.report()), /private |lookup|sonnet/);
  assert.equal(posts, 0);
  const permit = Promise.withResolvers<number>();
  const run = parked.claim({ ...turn, requestPermit: () => permit.promise });
  assert.equal(parked.state, 'claimed');
  assert.throws(() => parked.claim(turn), /consumed/);
  assert.throws(() => parked.dispose(), /claimed/);
  await fake.until('mcp_status');
  await wait(50);
  assert.equal(fake.report().stdin, undefined);
  assert.equal(posts, 0);
  permit.resolve(1);
  assert.equal(await run.result, 'Order 43: sent');
  assert.equal(posts, 2);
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

test('a refused model at claim cannot reach the bridge or submit the user prompt', async () => {
  using fake = fixture('refused');
  const parked = await claude.driver.prepare(fake.launch);
  const run = parked.claim(turn);
  await assert.rejects(run.result, /option_not_applied/);
  assert.equal(fake.report().stdin, undefined);
  assert.deepEqual(fake.report().mcp, []);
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
