import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { JpegEncoder } from 'image-in-browser/lib/src/formats/jpeg-encoder.js';
import { MemoryImage } from 'image-in-browser/lib/src/image/image.js';
import { engineDaemon, serveEngineDaemon, type DaemonOptions } from '../src/sandbox/native/daemon.ts';
import { ENGINE_DAEMON_PROTOCOL, ENGINE_KEY_HEADER } from '../src/sandbox/native/daemon-protocol.ts';
import { placeholder } from '../src/sandbox/native/engine-grant.ts';
import { engineHost } from '../src/sandbox/native/engine-host.ts';
import { MAX_ENGINE_IMAGE_BYTES, readProgress, type WorkerExecution } from '../src/sandbox/native/practice-worker.ts';
import { jobFor, setup, startCommand, turn } from './fixtures/engine-container.ts';
import { makeTextPdf } from './helpers/pdf.ts';

const header = 'x-chickpea-pdf-page';
const pdf = Uint8Array.from(makeTextPdf(['', 'two']));
const jpeg = new JpegEncoder(80).encode({ image: new MemoryImage({ width: 8, height: 8, numChannels: 3 }) });
const command = { ...startCommand, turn: { ...startCommand.turn, reads: [{ ...startCommand.turn.reads[0]!, name: 'read_slack_file' }] } };
const execution = async (): Promise<WorkerExecution> => ({
  async verifyParked() { return 0; },
  async execute(current, permit) {
    await permit();
    return current.reads[0]!.call({ file: 'file:1', page: 2 });
  },
  async stop() { return true; },
  async erase() {},
});

async function active(t: TestContext, render: DaemonOptions['render']) {
  const f = setup(t, execution);
  f.container.state.render = render;
  const job = jobFor();
  const claim = await f.link({ op: 'claim', turn, request: { job, command } });
  assert.ok(claim.ok && claim.pageBoot);
  let progress = readProgress(job, claim.reply);
  if (progress.kind === 'model') progress = await f.progress(job, { kind: 'permit', seq: 1 });
  while (progress.kind === 'running') progress = await f.progress(job, { kind: 'poll' });
  assert.ok(progress.kind === 'read');
  return { ...f, call: { op: 'render' as const, job, boot: claim.pageBoot, seq: progress.seq, page: 2, pages: 2, pdf } };
}

test('only one matching page of the active read can render, without changing the grant or storing the PDF', async t => {
  let runs = 0;
  const f = await active(t, async (bytes, page, pages) => {
    assert.equal(bytes.length, MAX_ENGINE_IMAGE_BYTES);
    assert.deepEqual(bytes.slice(0, pdf.length), pdf);
    assert.deepEqual([page, pages], [2, 2]);
    runs++;
    return jpeg.slice();
  });
  const { call } = f;
  const before = structuredClone(f.storage.value);
  for (const bad of [
    { seq: 1 }, { seq: 4 }, { page: 1 }, { page: 0 }, { page: 2.5 }, { page: '2' }, { pages: 101 },
    { boot: randomUUID() }, { consumer: randomUUID() }, { job: jobFor() }, { job: { ...call.job, generation: 2 } }, { job: { ...call.job, fundingId: 'else' } },
    { pdf: new Uint8Array(MAX_ENGINE_IMAGE_BYTES + 1) }, { pdf: jpeg }, { path: '/tmp/foreign' },
  ]) assert.equal((await f.link({ ...call, ...bad } as typeof call)).ok, false);
  const padded = new Uint8Array(MAX_ENGINE_IMAGE_BYTES);
  padded.set(pdf);
  const result = await f.link({ ...call, pdf: padded });
  assert.ok(result.ok);
  assert.deepEqual(result.jpeg, jpeg);
  assert.equal((await f.link(call)).ok, false);
  assert.deepEqual(f.storage.value, before);
  f.restart();
  assert.equal((await f.link(call)).ok, false);
  await f.progress(call.job, { kind: 'poll' });
  assert.equal((await f.link(call)).ok, false);
  assert.equal(runs, 1);
});

test('Stop interrupts a render and waits for cleanup before the session can be erased', async t => {
  const began = Promise.withResolvers<void>();
  const cleaned = Promise.withResolvers<void>();
  const f = await active(t, async (_bytes, _page, _pages, signal) => {
    began.resolve();
    await once(signal, 'abort');
    cleaned.resolve();
    return jpeg.slice();
  });
  const result = f.link(f.call);
  await began.promise;
  await f.progress(f.call.job, { kind: 'stop' });
  await cleaned.promise;
  assert.equal((await result).ok, false);
  assert.equal((await f.progress(f.call.job, { kind: 'erase' })).kind, 'erased');
  assert.equal((await f.link(f.call)).ok, false);
});

test('a render never accepts a changed daemon, invalid JPEG, oversized stream or lost child', async t => {
  for (const fault of ['death', 'boot', 'large', 'signature', 'truncated', 'duplicate', 'table', 'dimensions', 'revoked']) {
    const f = await active(t, async () => { throw new Error('lost child'); });
    let cancelled = false;
    if (fault !== 'death') f.container.api.getTcpPort = () => ({ async fetch(req) {
      const binding = req.headers.get(header)!;
      const data = Buffer.from(jpeg);
      if (fault === 'revoked') f.deps.allowed = () => false;
      if (fault === 'table') data.fill(0, data.indexOf(Buffer.from([255, 196])) + 5, data.indexOf(Buffer.from([255, 196])) + 21);
      if (fault === 'dimensions') data.writeUInt16BE(65535, data.indexOf(Buffer.from([255, 192])) + 5);
      return new Response(fault === 'signature' ? pdf : fault === 'truncated' ? jpeg.slice(0, -1) :
        fault === 'duplicate' ? Buffer.concat([jpeg, jpeg]) : fault !== 'large' ? data : new ReadableStream({
          pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
          cancel() { cancelled = true; },
        }), { headers: { 'content-type': 'image/jpeg', [header]: fault === 'boot' ? randomUUID() : binding } });
    } });
    assert.equal((await f.link(f.call)).ok, false, fault);
    if (fault === 'large') assert.ok(cancelled);
  }
});

test('the host negotiates pages afresh, checks reply identity and JPEG, and clears support on Stop', async () => {
  const boot = randomUUID();
  let capable = false;
  let data: Uint8Array = pdf;
  let stale = false;
  for (const engine of ['claude-code', 'codex'] as const) {
    capable = false;
    const host = engineHost(undefined, turn.turnJobId, { sandbox: {
      async engineLink(call) {
        if (call.op === 'render') return { ok: true, jpeg: data, seq: call.seq, pageBoot: stale ? randomUUID() : boot };
        return { ok: true, spent: 0, media: true, ...(capable ? { pageBoot: boot } : {}) };
      },
    } });
    const open = async () => {
      const link = host.open({ ...turn, engine });
      await link.exchange({ job: link.job, command });
      return link;
    };
    assert.equal((await open()).renderPage, undefined);
    capable = true;
    const link = await open();
    assert.ok(link.renderPage);
    data = pdf;
    assert.equal(await link.renderPage(2, pdf, 2, 2), undefined);
    data = jpeg;
    stale = true;
    assert.equal(await link.renderPage(2, pdf, 2, 2), undefined);
    stale = false;
    assert.deepEqual(await link.renderPage(2, pdf, 2, 2), jpeg);
    await link.exchange({ job: link.job, command: { kind: 'stop' } });
    assert.equal(link.renderPage, undefined);
  }
});

test('a keyed binary page needs a live claim and exact boot, generation, page and sequence', async t => {
  const key = 'a'.repeat(64);
  const boot = randomUUID();
  const job = jobFor();
  let runs = 0;
  const handle = engineDaemon({ key, boot, execution, async render() { runs++; return jpeg.slice(); } });
  await using server = serveEngineDaemon(handle, 0);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  const binding = [boot, job.submissionId, 1, 2, 2, 2].join('/');
  const send = (id = binding, secret = key, body = pdf) => fetch(url + '/page', {
    method: 'POST', headers: { [header]: id, [ENGINE_KEY_HEADER]: secret, 'content-type': 'application/pdf' }, body,
  });
  async function post(message: object) {
    const response = await fetch(url + '/link', { method: 'POST', headers: { [ENGINE_KEY_HEADER]: key },
      body: JSON.stringify({ v: ENGINE_DAEMON_PROTOCOL, ...message }) });
    assert.equal(response.headers.get(header), '1');
    return await response.json() as { ok: boolean; reply: { nonce: string } };
  }
  const launch = { placeholder: placeholder({}), maxModelRequests: 8 };
  const prepared = await post({ kind: 'prepare', launch, engine: job.harness });
  assert.equal((await send()).ok, false);
  const stop = () => handle({ method: 'POST', key, path: '/link', body: JSON.stringify({ v: ENGINE_DAEMON_PROTOCOL,
    kind: 'command', holdMs: 0, request: { job, command: { kind: 'stop' } } }) });
  t.after(async () => { await stop(); });
  assert.ok((await post({ kind: 'claim', nonce: prepared.reply.nonce, firstPermit: 1, request: { job, command } })).ok);
  assert.equal((await send(binding, 'wrong')).status, 401);
  for (const bad of [binding.replace(boot, randomUUID()), binding.replace(job.submissionId, randomUUID()),
    binding.replace('/1/', '/2/'), binding.replace('/2/', '/3/'), binding + '-bad']) assert.equal((await send(bad)).ok, false);
  assert.equal((await send(binding, key, new Uint8Array(MAX_ENGINE_IMAGE_BYTES + 1))).status, 413);
  const result = await send();
  assert.equal(result.headers.get(header), binding);
  assert.equal(result.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), jpeg);
  assert.equal((await send()).ok, false);
  assert.equal(runs, 1);
});

test('renderer verifies before input, reaps success, abort, timeout, excessive output and death', async t => {
  const { spawn } = await import('node:child_process');
  for (const mode of ['success', 'denied', 'abort', 'timeout', 'excess', 'death', 'malformed']) {
    let pid = 0, proved = false;
    const controller = new AbortController();
    const launch: NonNullable<Parameters<typeof import('../src/sandbox/native/pdf-renderer.ts').renderPage>[4]> = (path, args, options) => {
      assert.equal(path, '/opt/chickpea/engine/pdf-page');
      assert.deepEqual(args, ['2', '2', String(process.pid)]);
      assert.deepEqual(options.env, {});
      assert.equal(options.detached, true);
      const child = spawn(process.execPath, ['-e', `
        const fs = require('node:fs');
        fs.writeSync(3, 'R');
        fs.closeSync(3);
        process.stdin.resume();
        process.stdin.on('end', () => {
          const mode = process.argv[1];
          if (mode === 'timeout' || mode === 'abort') return setInterval(() => {}, 1000);
          if (mode === 'death') return process.kill(process.pid, 'SIGKILL');
          if (mode === 'excess') return process.stdout.write(Buffer.alloc(8388609));
          process.stdout.write(mode === 'malformed' ? 'invalid' : Buffer.from(process.argv[2], 'base64'));
        });`, mode, Buffer.from(jpeg).toString('base64')], options);
      pid = child.pid!;
      return child;
    };
    const f = await active(t, async (bytes, page, count, signal) => {
      const { renderPage } = await import('../src/sandbox/native/pdf-renderer.ts');
      return renderPage(bytes, page, count, AbortSignal.any([signal, controller.signal]), launch, () => {
        proved = true;
        if (mode === 'denied') throw new Error('proof failed');
        if (mode === 'abort') setImmediate(() => controller.abort());
      }, mode === 'timeout' ? 500 : 3000);
    });
    const result = await f.link(f.call);
    assert.ok(proved);
    assert.equal(result.ok, mode === 'success');
    if (result.ok) assert.deepEqual(result.jpeg, jpeg);
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
  }
});
