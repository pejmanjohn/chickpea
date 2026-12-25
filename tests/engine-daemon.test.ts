import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';

import { EngineTiming } from '../src/sandbox/native/engine-timing.ts';
import { engineDaemon, runsAs, serveEngineDaemon, sweepEngineUser, type DaemonOutput } from '../src/sandbox/native/daemon.ts';
import { ENGINE_DAEMON_PROTOCOL, ENGINE_KEY_HEADER, EXIT_TIMING_HEADER, type EngineLaunch } from '../src/sandbox/native/daemon-protocol.ts';
import { MAX_ENGINE_LINK_BYTES, MAX_ENGINE_MEDIA_LINK_BYTES, readProgress, type WorkerExecution } from '../src/sandbox/native/practice-worker.ts';
import { privatePreview } from './fixtures/engine-media.ts';

const key = 'k'.repeat(40);
const launch = { placeholder: 'sk-ant-oat01-cpe-' + '0f'.repeat(16), maxModelRequests: 65_536 };
const turn = { instructions: 'Read only.', message: 'Order?', reads: [{ name: 'lookup', description: 'Lookup', inputSchema: {} }] };

test('the daemon blocks wildcard binds and Linux loopback binds on both IP families', async () => {
  await using daemon = serveEngineDaemon(async () => ({ status: 404 }), 0);
  await once(daemon, 'listening');
  const address = daemon.address();
  assert.ok(address && typeof address === 'object');
  for (const host of ['0.0.0.0', '::', ...(process.platform === 'linux' ? ['127.0.0.1', '::1'] : [])]) {
    await using other = createServer();
    other.listen({ host, port: address.port, ipv6Only: host === '::' });
    await assert.rejects(once(other, 'listening'), { code: 'EADDRINUSE' });
  }
});

function jobFor() {
  return {
    hostId: 'engine_a', harness: 'claude-code', model: 'anthropic/claude-sonnet-4-6', fundingId: 'owner',
    instanceId: 'instance', submissionId: randomUUID(), generation: 1, expiresAt: Date.now() + 90_000,
  };
}
type Job = ReturnType<typeof jobFor>;

function setup(preparation?: string, gates?: { model: Promise<void>; prefix: Promise<void>; answer: Promise<void> }) {
  const launches: EngineLaunch[] = [];
  const lists: string[][] = [];
  const counts = { stop: 0, erase: 0 };
  const handle = engineDaemon({
    boot: 'boot-1', key, ...(preparation ? { preparation } : {}),
    async execution(input): Promise<WorkerExecution> {
      launches.push(input);
      return {
        async verifyParked() { return 0; },
        async execute(running, permit) {
          await permit();
          await new Promise((resolve) => setTimeout(resolve, 80));
          const output = await running.reads[0]!.call({ order: '43' }, 'toolu_1');
          if (gates) await gates.model;
          await permit();
          if (gates) {
            await gates.prefix;
            running.onAnswerDelta?.('Order');
            await gates.answer;
          }
          return 'Order 43: ' + output;
        },
        retool(reads) { lists.push(reads.map(({ name }) => name)); },
        async stop() { counts.stop++; return true; },
        async erase() { counts.erase++; },
      };
    },
  });
  async function post(body: unknown, presented: string | undefined = key) {
    return handle({ method: 'POST', path: '/link', key: presented, body: JSON.stringify(body) });
  }
  let lastNonce: string | undefined;
  let lastJob: string | undefined;
  async function send(job: Job, command: Record<string, unknown>, holdMs = 0) {
    if (command.kind === 'start' && lastJob !== job.submissionId) {
      const { body } = await post({ v: ENGINE_DAEMON_PROTOCOL, kind: 'prepare', engine: job.harness, launch });
      assert.ok(body && 'boot' in body);
      if (!body.ok) return body as { ok: boolean; boot: string; reply?: unknown; error?: string };
      assert.ok('reply' in body);
      lastNonce = (body.reply as { nonce: string }).nonce;
      lastJob = job.submissionId;
    }
    const message = command.kind === 'start'
      ? { v: ENGINE_DAEMON_PROTOCOL, kind: 'claim', firstPermit: 1, nonce: lastNonce, request: { job, command } }
      : { v: ENGINE_DAEMON_PROTOCOL, kind: 'command', holdMs, request: { job, command } };
    const output = await post(message);
    assert.equal(output.status, 200);
    return output.body as { ok: boolean; boot: string; reply?: unknown; error?: string };
  }
  async function progress(job: Job, command: Record<string, unknown>, holdMs = 0) {
    const reply = await send(job, command, holdMs);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return readProgress(job, reply.reply);
  }
  return { handle, post, send, progress, launches, counts, lists };
}

const start = { kind: 'start', turn };
const poll = { kind: 'poll' };

test('health names the boot and protocol, and the link refuses a missing or wrong key before any launch', async () => {
  const { handle, post, launches } = setup();
  assert.deepEqual(await handle({ method: 'GET', path: '/health', key: undefined, body: '' }),
    { status: 200, body: { ok: true, boot: 'boot-1', protocol: 6 } });
  const message = { v: ENGINE_DAEMON_PROTOCOL, kind: 'prepare', engine: 'claude-code', launch };
  const missing = await handle({ method: 'POST', path: '/link', key: undefined, body: JSON.stringify(message) });
  const refused: DaemonOutput[] = [missing, await post(message, key + 'x'), await post(message, '')];
  assert.deepEqual(refused.map(({ status, body }) => [status, body]), [[401, undefined], [401, undefined], [401, undefined]]);
  assert.equal((await handle({ method: 'GET', path: '/link', key, body: '' })).status, 405);
  assert.equal((await handle({ method: 'POST', path: '/other', key, body: '' })).status, 404);
  assert.equal(launches.length, 0);
});

test('one turn runs start, held poll, read, result and answer through the daemon, then erases', async () => {
  const { progress, send, launches, counts } = setup();
  const job = jobFor();
  assert.deepEqual(await progress(job, start), { kind: 'running' });
  assert.deepEqual(launches, [launch]);
  assert.equal((await send(job, { kind: 'permit', seq: 1 })).error, 'invalid');

  let began = Date.now();
  assert.deepEqual(await progress(job, poll, 2000), { kind: 'read', seq: 2, name: 'lookup', args: { order: '43' }, callId: 'toolu_1' });
  const held = Date.now() - began;
  assert.ok(held >= 40 && held < 1000, `poll held until the read appeared (${held} ms)`);

  began = Date.now();
  assert.equal((await progress(job, poll, 2000)).kind, 'read');
  assert.ok(Date.now() - began < 500, 'replayed read');
  await progress(job, { kind: 'result', seq: 2, output: 'shipped' });
  assert.deepEqual(await progress(job, poll, 2000), { kind: 'model', seq: 3 });
  began = Date.now();
  assert.equal((await progress(job, poll, 2000)).kind, 'model');
  assert.ok(Date.now() - began < 500, 'replayed model request');
  await progress(job, { kind: 'permit', seq: 3 });
  assert.deepEqual(await progress(job, poll, 2000), { kind: 'answer', text: 'Order 43: shipped' });

  began = Date.now();
  assert.deepEqual(await progress(job, poll, 150), { kind: 'answer', text: 'Order 43: shipped' });
  assert.ok(Date.now() - began < 100, 'a replayed answer is ready immediately');

  began = Date.now();
  assert.deepEqual(await progress(job, poll, 0), { kind: 'answer', text: 'Order 43: shipped' });
  assert.ok(Date.now() - began < 100, 'a poll without a hold returns at once');

  assert.deepEqual(await progress(job, { kind: 'erase' }), { kind: 'erased' });
  assert.deepEqual(counts, { stop: 1, erase: 1 });
});

test('a second submission is busy while the first runs, foreign to its commands, and replaces it once stopped', async () => {
  const { send, progress, launches, counts } = setup();
  const first = jobFor();
  const second = jobFor();
  assert.deepEqual(await progress(first, start), { kind: 'running' });

  const busy = await send(second, start);
  assert.deepEqual(busy, { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'busy' });
  assert.deepEqual(await send(second, poll), { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'foreign' });
  assert.equal(launches.length, 1);
  assert.deepEqual(await progress(first, poll), { kind: 'running' });

  assert.equal((await send(first, start)).error, 'foreign', 'a consumed nonce cannot release input twice');
  assert.equal(launches.length, 1);

  assert.deepEqual(await progress(first, { kind: 'stop' }), { kind: 'stopped' });
  assert.deepEqual(await progress(second, start), { kind: 'running' });
  assert.equal(launches.length, 2);
  assert.deepEqual(counts, { stop: 1, erase: 1 }, 'the stopped session was erased before the new one launched');
  assert.deepEqual(await send(first, poll), { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'foreign' });
  await progress(second, { kind: 'stop' });
});

test('stop during a read ends the turn and erase follows', async () => {
  const { progress, counts } = setup();
  const job = jobFor();
  await progress(job, start);
  assert.equal((await progress(job, poll, 2000)).kind, 'read');
  assert.deepEqual(await progress(job, { kind: 'stop' }), { kind: 'stopped' });
  assert.deepEqual(await progress(job, { kind: 'erase' }), { kind: 'erased' });
  assert.deepEqual(counts, { stop: 1, erase: 1 });
});

test('a malformed or misdirected link request is invalid and launches nothing', async () => {
  const { handle, send, launches } = setup();
  assert.deepEqual((await handle({ method: 'POST', path: '/link', key, body: '{' })).body,
    { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'invalid' });
  assert.deepEqual(await send({ ...jobFor(), harness: 'codex' }, start), { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'invalid' });
  const job = jobFor();
  await send(job, start);
  assert.deepEqual(await send(job, { kind: 'result', seq: 1, output: 'x' }), { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'invalid' },
    'a result for a model request is refused by the worker');
  assert.equal(launches.length, 1);
  await send(job, { kind: 'stop' });
});

test('a start with restored calls is busy during a launch and reaches the execution after erase', async () => {
  const { post, progress, launches } = setup();
  const first = jobFor();
  const second = jobFor();
  const restore = [{ name: 'save', callId: 'toolu_save', args: { note: 'order' }, output: 'refused', error: true }];
  const fileCheck = { previousAnswer: 'Unable to save.', continuation: 'Finish file delivery.' };
  const replacement = () => post({
    v: ENGINE_DAEMON_PROTOCOL, kind: 'restore', engine: 'claude-code', launch: { ...launch, restore, fileCheck }, request: { job: second, command: start },
  });
  await progress(first, start);
  assert.deepEqual((await replacement()).body, { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'busy' });
  assert.equal(launches.length, 1);
  await progress(first, { kind: 'stop' });
  assert.deepEqual((await replacement()).body, { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'busy' });
  assert.deepEqual(await progress(first, { kind: 'erase' }), { kind: 'erased' });
  const { body } = await replacement();
  assert.ok(body?.ok && 'reply' in body, JSON.stringify(body));
  const { nonce, kind } = body.reply as { nonce: string; kind: string };
  assert.equal(kind, 'verified');
  const claimed = await post({ v: ENGINE_DAEMON_PROTOCOL, kind: 'claim', nonce, firstPermit: 1 });
  assert.ok(claimed.body?.ok && 'reply' in claimed.body);
  assert.deepEqual(readProgress(second, claimed.body.reply), { kind: 'running' });
  assert.deepEqual(launches, [launch, { ...launch, restore, fileCheck }]);
  await progress(second, { kind: 'stop' });
});

test('the daemon refuses a protocol 2 start without launching', async () => {
  const { post, launches } = setup();
  const reply = await post({ v: 2, kind: 'start', launch, request: { job: jobFor(), command: start } });
  assert.deepEqual(reply.body, { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'invalid' });
  assert.equal(launches.length, 0);
});

test('a larger result and an empty result reach the execution with new tools', async () => {
  for (const output of ['', 'x'.repeat(180_000)]) {
    const { progress, send, lists } = setup();
    const job = jobFor();
    await progress(job, start);
    assert.equal((await progress(job, poll, 2000)).kind, 'read');
    const result = { kind: 'result', seq: 2, output, reads: [{ name: 'save', description: 'Save', inputSchema: {} }] };
    assert.equal((await send(job, { ...result, output: 'x'.repeat(2 * 1024 * 1024 - 64 * 1024 + 1) })).error, 'invalid');
    assert.deepEqual(lists, []);
    await progress(job, result);
    assert.deepEqual(lists, [['save']]);
    assert.deepEqual(await progress(job, poll, 2000), { kind: 'model', seq: 3 });
    await progress(job, { kind: 'permit', seq: 3 });
    assert.deepEqual(await progress(job, poll, 2000), { kind: 'answer', text: 'Order 43: ' + output });
  }
});

test('the daemon stops a launch at 160 minutes even if its job lasts longer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { progress } = setup();
  const job = { ...jobFor(), expiresAt: Date.now() + 9_700_000 };
  await progress(job, start);
  t.mock.timers.tick(9_599_999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await progress(job, poll)).kind, 'read');
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await progress(job, poll)).kind, 'stopped');
});

test('the sweep rejects unsafe identities before signalling anything', () => {
  const signals: string[][] = [];
  const sweep = (platform: NodeJS.Platform, daemonUid: number, uid: number) =>
    sweepEngineUser(platform, daemonUid, uid, () => ['12'], (pids) => signals.push(pids));
  assert.throws(() => sweep('darwin', 0, 1000), /Linux/);
  assert.throws(() => sweep('linux', 501, 1000), /root daemon/);
  assert.throws(() => sweep('linux', 0, 0), /root engine/);
  assert.throws(() => sweep('linux', 501, 501), /daemon user/);
  assert.deepEqual(signals, []);
});

test('the sweep counts a process of the engine user that can still run, and never a zombie or another user\'s process', () => {
  const status = (state: string, uid: number) => `Name:\tsleep\nState:\t${state}\nTgid:\t52\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nGid:\t${uid}\n`;
  assert.equal(runsAs(status('S (sleeping)', 1000), 1000), true);
  assert.equal(runsAs(status('R (running)', 1000), 1000), true);
  assert.equal(runsAs(status('T (stopped)', 1000), 1000), true, 'a stopped process can be continued');
  assert.equal(runsAs(status('Z (zombie)', 1000), 1000), false, 'a zombie cannot be killed, so counting it would refuse every later launch');
  assert.equal(runsAs(status('S (sleeping)', 0), 1000), false);
  assert.equal(runsAs(status('S (sleeping)', 10000), 1000), false);
  assert.throws(() => runsAs('Name:\tsleep\nState:\tS (sleeping)\n', 1000), /Missing process owner/);
});

test('a sweep checks again after signalling and refuses persistent survivors in bounded attempts', () => {
  const scans = [['12'], undefined, ['13'], []];
  const signals: string[][] = [];
  const signal = (pids: string[]) => signals.push(pids);
  assert.equal(sweepEngineUser('linux', 0, 1000, () => scans.shift(), signal), true);
  assert.deepEqual(signals, [['12'], ['13']]);
  assert.equal(sweepEngineUser('linux', 0, 1000, () => ['14'], signal), false);
  assert.ok(signals.length < 100);
});

test('a near-limit terminal reply keeps the answer and returns the timing snapshot on erase', async () => {
  const timing = new EngineTiming();
  for (let i = 0; i < 64; i++) timing.start('cli', 'permit_wait')();
  const job = jobFor();
  const text = '界'.repeat(174_550);
  const handle = engineDaemon({
    boot: 'boot-1', key, timing,
    execution: async () => ({ async verifyParked() { return 0; }, async execute(_turn, permit) { await permit(); return text; }, async stop() { return true; }, async erase() {} }),
  });
  const prepared = await handle({ method: 'POST', path: '/link', key,
    body: JSON.stringify({ v: ENGINE_DAEMON_PROTOCOL, kind: 'prepare', engine: 'claude-code', launch }) });
  assert.ok(prepared.body?.ok && 'reply' in prepared.body);
  const { nonce } = prepared.body.reply as { nonce: string };
  const send = async (command: typeof start | typeof poll) => {
    const body = JSON.stringify({ v: ENGINE_DAEMON_PROTOCOL, request: { job, command },
      ...(command.kind === 'start' ? { kind: 'claim', nonce, firstPermit: 1 } : { kind: 'command', holdMs: 0 }) });
    const { body: reply } = await handle({ method: 'POST', path: '/link', key, body });
    assert.ok(reply?.ok && 'reply' in reply);
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 512 * 1024);
    return reply;
  };
  await send(start);
  await new Promise(resolve => setImmediate(resolve));
  const answer = await send(poll);
  assert.equal(answer.timing, undefined);
  assert.deepEqual(readProgress(job, answer.reply), { kind: 'answer', text });
  assert.deepEqual((await send({ kind: 'erase' })).timing, timing.snapshot());
});

test('a stopped answer stays stopped on subsequent observation', async () => {
  const { progress } = setup();
  const job = jobFor();
  await progress(job, start);
  await progress(job, poll, 2000);
  await progress(job, { kind: 'result', seq: 2, output: 'shipped' });
  await progress(job, { kind: 'permit', seq: 3 });
  assert.equal((await progress(job, poll, 2000)).kind, 'answer');
  assert.equal((await progress(job, { kind: 'stop' })).kind, 'stopped');
  assert.equal((await progress(job, poll)).kind, 'stopped');
});

test('boot prepares once before any command and only a matching keyed prepare collects the proof', async () => {
  const message = { v: ENGINE_DAEMON_PROTOCOL, kind: 'prepare', engine: 'claude-code', launch };
  assert.throws(() => setup(JSON.stringify({ ...message, turn })));
  const { launches, post } = setup(JSON.stringify(message));
  await Promise.resolve();
  assert.deepEqual(launches, [launch]);
  assert.equal((await post(message, 'wrong')).status, 401);
  for (const changed of [{ blank: true }, { maxModelRequests: 3 }, { placeholder: launch.placeholder.replace('0f', '1a') }]) {
    assert.equal((await post({ ...message, launch: { ...launch, ...changed } })).body?.ok, false);
  }
  const { body } = await post(message);
  assert.ok(body?.ok && 'reply' in body);
  assert.equal((body.reply as { kind: string }).kind, 'verified');
  assert.deepEqual(launches, [launch]);
});

test('a held poll wakes on a read without a timer tick', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { progress } = setup();
  const job = jobFor();
  await progress(job, start);
  const reading = progress(job, poll, 2000);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(80);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await Promise.race([reading.then(reply => reply.kind), new Promise(resolve => setImmediate(resolve))]), 'read');
  await progress(job, { kind: 'stop' });
});

test('a held poll wakes for the next model request, prefix and answer without ticking the clock', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const model = Promise.withResolvers<void>();
  const prefix = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const { progress } = setup(undefined, { model: model.promise, prefix: prefix.promise, answer: answer.promise });
  const job = jobFor();
  async function observe(resume: () => void) {
    const reading = progress(job, poll, 2000);
    await new Promise(resolve => setImmediate(resolve));
    resume();
    return Promise.race([reading, new Promise(resolve => setImmediate(resolve))]);
  }
  await progress(job, start);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(80);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await progress(job, poll)).kind, 'read');
  await progress(job, { kind: 'result', seq: 2, output: 'done' });
  assert.deepEqual(await observe(model.resolve), { kind: 'model', seq: 3 });
  await progress(job, { kind: 'permit', seq: 3, streamAnswer: true });
  assert.deepEqual(await observe(prefix.resolve), { kind: 'running', prefix: { seq: 3, text: 'Order' } });
  assert.deepEqual(await observe(answer.resolve), { kind: 'answer', text: 'Order 43: done' });
  assert.equal(Date.now(), 1080);
});

test('boot pins the driver across later preparations even with valid foreign placeholders', async () => {
  const claude = { v: ENGINE_DAEMON_PROTOCOL, kind: 'prepare', engine: 'claude-code', launch };
  const codex = { ...claude, engine: 'codex', launch: { ...launch, placeholder: 'cpe-codex-' + 'a'.repeat(32) } };
  for (const [initial, other] of [[claude, codex], [codex, claude]] as const) {
    const { post, launches } = setup(JSON.stringify(initial));
    assert.ok((await post(initial)).body?.ok);
    const result = await post(other);
    assert.deepEqual(result.body, { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'invalid' });
    assert.deepEqual(launches, [initial.launch]);
  }
});

test('only a matching boot may park a blank and only its keyed, unused nonce proves life', async () => {
  const message = { v: ENGINE_DAEMON_PROTOCOL, kind: 'prepare', engine: 'claude-code', launch: { ...launch, blank: true } };
  assert.equal((await setup().post(message)).body?.ok, false);
  const { post } = setup(JSON.stringify(message));
  assert.equal((await post({ ...message, launch })).body?.ok, false);
  const { body } = await post(message);
  assert.ok(body?.ok && 'reply' in body);
  const { nonce } = body.reply as { nonce: string };
  const probe = { v: ENGINE_DAEMON_PROTOCOL, kind: 'probe', nonce };
  assert.equal((await post(probe, 'wrong')).status, 401);
  for (const changed of [{ nonce: randomUUID() }, { request: { job: jobFor(), command: start } }]) {
    assert.equal((await post({ ...probe, ...changed })).body?.ok, false);
  }
  assert.deepEqual((await post(probe)).body, { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: true, reply: { kind: 'alive', nonce, ageMs: 0 } });
  const job = jobFor();
  assert.ok((await post({ v: ENGINE_DAEMON_PROTOCOL, kind: 'claim', nonce, firstPermit: 1, request: { job, command: start } })).body?.ok);
  assert.equal((await post(probe)).body?.ok, false);
  await post({ v: ENGINE_DAEMON_PROTOCOL, kind: 'command', holdMs: 0, request: { job, command: { kind: 'stop' } } });
});

test('a malformed preview never appears in a daemon validation error', async () => {
  const { send } = setup();
  const { bytes, output, check } = privatePreview('toolu_1');
  const reply = await send(jobFor(), { kind: 'result', seq: 2, output, images: [{ mediaType: 'image/png', bytes: bytes + '!' }] });
  check({ errors: [JSON.stringify(reply)] });
  assert.deepEqual(reply, { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'invalid' });
});

test('the daemon HTTP reader reserves the larger body limit for picture results', async () => {
  await using server = serveEngineDaemon(setup().handle, 0);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const post = (body: string) => fetch('http://127.0.0.1:' + address.port + '/link', {
    method: 'POST', headers: { [ENGINE_KEY_HEADER]: key }, body,
  });
  const message = (command: object) => JSON.stringify({
    v: ENGINE_DAEMON_PROTOCOL, kind: 'command', holdMs: 0, request: { job: jobFor(), command },
  });
  const data = Buffer.alloc(8 * 1024 * 1024);
  data.set([255, 216, 255]);
  const images = [{ mediaType: 'image/jpeg', bytes: data.toString('base64') }];
  const body = message({ kind: 'result', seq: 2, output: '\u0000'.repeat(1024 * 1024), images });
  assert.equal(MAX_ENGINE_LINK_BYTES, 16 * 1024 * 1024);
  assert.ok(Buffer.byteLength(body) > MAX_ENGINE_LINK_BYTES);
  // The request must make it through parsing to the missing-session check.
  const response = await post(body);
  assert.equal(response.headers.get('x-chickpea-image-bytes'), String(data.length));
  assert.ok(response.headers.has('x-chickpea-codex-image-bytes'));
  assert.equal(response.headers.get('x-chickpea-thread-history'), '1');
  assert.deepEqual(await response.json(), { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot-1', ok: false, error: 'foreign' });
  assert.equal((await post(message(poll).padEnd(MAX_ENGINE_LINK_BYTES + 1))).status, 413);
  assert.equal((await post(body.padEnd(MAX_ENGINE_MEDIA_LINK_BYTES + 1))).status, 413);
});

test('v6 HTTP readers keep their original timing and strict reply when the image adds exit observations', async () => {
  const timing = new EngineTiming();
  timing.driverFailure('codex_protocol', 'process');
  const old = timing.snapshot();
  timing.processExit(1, null, 'before_output');
  const reply = { job: jobFor(), progress: { kind: 'stopped' } };
  const body = { v: ENGINE_DAEMON_PROTOCOL, boot: 'boot', ok: true, reply, timing: timing.snapshot() } as const;
  await using daemon = serveEngineDaemon(async () => ({ status: 200, body }), 0);
  await once(daemon, 'listening');
  const address = daemon.address();
  assert.ok(address && typeof address === 'object');
  for (const current of [false, true]) {
    const response: Response = await fetch('http://127.0.0.1:' + address.port + '/link', {
      method: 'POST', headers: current ? { [EXIT_TIMING_HEADER]: '1' } : {},
    });
    assert.deepEqual(await response.json(), { ...body, timing: current ? body.timing : old });
  }
});
