import { opaqueId } from '../src/work/opaque-id.ts';
import { claudeSource, codexSource } from './fixtures/workspace-source.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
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
    const source = engine === 'codex' ? codexSource : claudeSource;
    const host = engineHost(undefined, turn.turnJobId, { sandbox: {
      async engineLink(call) {
        if (call.op === 'render') return { ok: true, jpeg: data, seq: call.seq, pageBoot: stale ? randomUUID() : boot };
        return { ok: true, sourceVersion: 1, bindingDigest: source.bindingDigest, spent: 0, media: true, ...(capable ? { pageBoot: boot } : {}) };
      },
    } });
    assert.ok(host.authorizeSource!(source));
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
  const handle = engineDaemon({ key, boot, execution, async render(_pdf, _page, _pages, _signal, report) {
    runs++;
    report({ outcome: 'ok', ms: 4, bytes: jpeg.length });
    return jpeg.slice();
  } });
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
  assert.equal(result.headers.get('x-chickpea-page-result'), 'outcome=ok;ms=4;bytes=' + jpeg.length);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), jpeg);
  assert.equal((await send()).ok, false);
  assert.equal(runs, 1);
});

test('the renderer proof names the one check that failed and never a status value', async () => {
  const { proofFailure, verify, ProofFailure } = await import('../src/sandbox/native/pdf-renderer.ts');
  const ids = '65534 65534 65534 65534';
  const zero = '0000000000000000';
  const lines = (fields: Record<string, string | undefined>) =>
    Object.entries(fields).filter(([, value]) => value !== undefined).map(([name, value]) => name + ':\t' + value).join('\n');
  const helper = { Name: 'pdf-page', Uid: ids, Gid: ids, Groups: '', NoNewPrivs: '1',
    CapInh: zero, CapPrm: zero, CapEff: zero, CapBnd: zero, CapAmb: zero, Seccomp: '2', Seccomp_filters: '3' };
  const daemon = { Name: 'node', Uid: '0 0 0 0', CapInh: zero, Seccomp: '2', Seccomp_filters: '2' };
  const check = (child: Record<string, string | undefined>, parent: Record<string, string | undefined> = daemon) =>
    proofFailure(lines(child), lines(parent));
  assert.equal(check(helper), undefined);
  verify(lines(helper), lines(daemon));
  // A runtime that starts root with inheritable capabilities: a uid change alone leaves CapInh set.
  const failures: [Record<string, string | undefined>, string][] = [
    [{ Uid: '65534 0 65534 65534' }, 'Uid'], [{ Gid: '0 0 0 0' }, 'Gid'], [{ Groups: '65534' }, 'Groups'],
    [{ NoNewPrivs: '0' }, 'NoNewPrivs'], [{ CapInh: '00000000a80425fb' }, 'CapInh'], [{ CapPrm: '0000000000000001' }, 'CapPrm'],
    [{ CapEff: '0000000000000001' }, 'CapEff'], [{ CapBnd: '000001ffffffffff' }, 'CapBnd'], [{ CapAmb: '0000000000000400' }, 'CapAmb'],
    [{ CapAmb: undefined }, 'CapAmb'], [{ Seccomp: '0' }, 'seccomp_mode'], [{ Seccomp: undefined }, 'seccomp_mode'],
    [{ Seccomp_filters: '2' }, 'filters_count'], [{ Seccomp_filters: '4' }, 'filters_count'], [{ Seccomp_filters: 'x' }, 'filters_count'],
    [{ Seccomp_filters: undefined }, 'filters_absent'],
  ];
  for (const [change, word] of failures) {
    assert.equal(check({ ...helper, ...change }), word, JSON.stringify(change));
    assert.throws(() => verify(lines({ ...helper, ...change }), lines(daemon)),
      (error: unknown) => error instanceof ProofFailure && error.check === word && !error.message.includes(String(Object.values(change)[0])));
  }
  // A duplicated line is not one answer.
  assert.equal(proofFailure(lines(helper) + '\nCapInh:\t' + zero, lines(daemon)), 'CapInh');
  assert.equal(proofFailure(lines(helper) + '\nSeccomp:\t2', lines(daemon)), 'seccomp_mode');
  // A repeated count line is not absence: the mode pair may stand in only for a file with no such line.
  const twice = lines({ ...helper, Seccomp_filters: undefined }) + '\nSeccomp_filters:\t1\nSeccomp_filters:\t1';
  assert.equal(proofFailure(twice, lines({ ...daemon, Seccomp_filters: undefined, Seccomp: '0' })), 'filters_count');
  assert.equal(proofFailure(lines({ ...helper, Seccomp_filters: undefined }),
    lines({ ...daemon, Seccomp_filters: undefined, Seccomp: '0' }) + '\nSeccomp_filters:\t0\nSeccomp_filters:\t0'), 'filters_count');
  // The count line on one side only proves nothing.
  assert.equal(check(helper, { ...daemon, Seccomp_filters: undefined }), 'filters_absent');
  assert.equal(check(helper, { ...daemon, Seccomp_filters: undefined, Seccomp: '0' }), 'filters_absent');
  // Without the count line on both, only a daemon with no filter at all lets the helper's mode 2 prove its own filter.
  const old = { ...helper, Seccomp_filters: undefined };
  assert.equal(check(old, { ...daemon, Seccomp_filters: undefined, Seccomp: '0' }), undefined);
  assert.equal(check(old, { ...daemon, Seccomp_filters: undefined, Seccomp: '2' }), 'filters_absent');
  assert.equal(check(old, { ...daemon, Seccomp_filters: undefined, Seccomp: undefined }), 'filters_absent');
  assert.equal(check({ ...old, Seccomp: '0' }, { ...daemon, Seccomp_filters: undefined, Seccomp: '0' }), 'seccomp_mode');
  assert.equal(check({ ...old, CapInh: '0000000000000400' }, { ...daemon, Seccomp_filters: undefined, Seccomp: '0' }), 'CapInh');
  // With the count line on both, a daemon without filters still needs exactly one.
  assert.equal(check({ ...helper, Seccomp_filters: '1' }, { ...daemon, Seccomp: '0', Seccomp_filters: '0' }), undefined);
  assert.equal(check({ ...helper, Seccomp_filters: '2' }, { ...daemon, Seccomp: '0', Seccomp_filters: '0' }), 'filters_count');
});

test('a file read is named by one fixed word, and a missing call refuses instead of throwing', async t => {
  const { readRequest, EngineState } = await import('../src/sandbox/native/engine-container.ts');
  assert.equal(readRequest({ file: 'F1' }), 'other');
  assert.equal(readRequest({ file: 'F1', page: 2 }), 'page');
  assert.equal(readRequest({ file: 'F1', page: 2, offset: 0 }), 'page_with_offset');
  assert.equal(readRequest({ file: 'F1', page: 2, view: true }), 'page_with_view');
  assert.equal(readRequest({ file: 'F1', page: '2' }), 'page_invalid');
  const { setup } = await import('./fixtures/engine-container.ts');
  const state = new EngineState(setup(t).deps);
  for (const missing of [null, undefined]) {
    assert.deepEqual(await state.link(missing as never), { ok: false, reason: 'unavailable' });
  }
});

test('renderer verifies before input, reaps the group and emits only bounded status fields', async t => {
  const { spawn } = await import('node:child_process');
  const { renderPage, ProofFailure } = await import('../src/sandbox/native/pdf-renderer.ts');
  const logs = t.mock.method(console, 'info', () => {});
  const signals = t.mock.method(process, 'kill');
  const modes = {
    success: 'ok', denied: 'unproven', inherited: 'unproven', abort: 'stopped', timeout: 'timeout', excess: 'invalid',
    death: 'signal', malformed: 'bad_output', wrong: 'invalid', nonzero: 'invalid', blank: 'blank',
    trap: 'refused_call', range: 'refused_call', short: 'refused_call', flood: 'refused_call',
    reported: 'invalid', memory: 'no_memory', setup: 'no_ready',
  };
  const codes: Record<string, number> = { nonzero: 1, setup: 13, blank: 78, memory: 79 };
  for (const [mode, outcome] of Object.entries(modes)) {
    let pid = 0, proved = false, early = false;
    let reported: unknown;
    const controller = new AbortController();
    let input: import('node:stream').Writable | null = null;
    const launch: NonNullable<Parameters<typeof renderPage>[4]> = (path, args, options) => {
      assert.equal(path, '/opt/chickpea/engine/pdf-page');
      assert.deepEqual(args, ['2', '2', String(process.pid)]);
      assert.deepEqual(options.env, {});
      assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore', 'pipe']);
      assert.equal(options.detached, true);
      const child = spawn(process.execPath, ['-e', `
        const fs = require('node:fs');
        const mode = process.argv[1];
        if (mode === 'setup') process.exit(13);
        fs.writeSync(3, mode === 'wrong' ? 'X' : 'R');
        process.stdin.resume();
        process.stdin.on('end', () => {
          if (mode === 'timeout' || mode === 'abort') return setInterval(() => {}, 1000);
          if (mode === 'death') return process.kill(process.pid, 'SIGKILL');
          if (mode === 'blank') return process.exit(78);
          if (mode === 'memory') return process.exit(79);
          if (mode === 'reported') fs.writeSync(3, Buffer.from([42, 1, 0, 0]));
          if (mode === 'flood') {
            const report = Buffer.alloc(64);
            report.writeUInt32LE(4095);
            fs.writeSync(3, report);
            return process.exit(77);
          }
          if (['trap', 'range', 'short'].includes(mode)) {
            fs.writeSync(3, Buffer.from([42, mode === 'range' ? 16 : 1]));
            if (mode !== 'short') fs.writeSync(3, Buffer.alloc(2));
            return process.exit(77);
          }
          if (mode === 'excess') {
            process.stdout.write(Buffer.alloc(8388609));
            return setInterval(() => {}, 1000);
          }
          if (mode === 'nonzero') process.exitCode = 1;
          process.stdout.write(mode === 'malformed' ? 'invalid' : Buffer.from(process.argv[2], 'base64'));
        });`, mode, Buffer.from(jpeg).toString('base64')], options);
      pid = child.pid!;
      input = child.stdin;
      return child;
    };
    logs.mock.resetCalls();
    const result = await renderPage(pdf, 2, 2, controller.signal, launch, () => {
      early = !!input?.writableEnded;
      if (mode === 'denied') throw new Error('proof failed');
      if (mode === 'inherited') throw new ProofFailure('CapInh');
      if (mode === 'abort') setImmediate(() => controller.abort());
      proved = true;
    }, mode === 'timeout' ? 500 : 3000, result => { reported = result; });
    assert.equal(early, false);
    assert.equal(proved, !['wrong', 'denied', 'inherited', 'setup'].includes(mode));
    if (mode === 'success') assert.deepEqual(Uint8Array.from(result!), jpeg);
    else assert.equal(result, undefined, mode);
    if (['timeout', 'abort', 'excess'].includes(mode)) {
      assert.ok(signals.mock.calls.some(({ arguments: [id, sig] }) => id === -pid && sig === 'SIGKILL'));
    }
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    assert.equal(logs.mock.callCount(), 1);
    const line = JSON.parse(String(logs.mock.calls[0]!.arguments[0]));
    assert.ok(Number.isSafeInteger(line.ms) && line.ms >= 0);
    assert.ok(Number.isSafeInteger(line.bytes) && line.bytes >= 0);
    if (result) assert.equal(line.bytes, jpeg.length);
    const code = outcome === 'refused_call' ? 77 : codes[mode];
    const { event: _event, ...fields } = line;
    assert.deepEqual(reported, fields, mode);
    assert.deepEqual(line, { event: 'chickpea.native_engine.page_render', outcome, ms: line.ms, bytes: line.bytes,
      ...(code ? { code } : {}), ...(mode === 'trap' ? { nr: 298 } : mode === 'flood' ? { nr: 4095 } : {}),
      ...(mode === 'inherited' ? { proof: 'CapInh' } : {}) }, mode);
  }
});

async function pendingPage(t: TestContext, render: NonNullable<DaemonOptions['render']>) {
  const boot = randomUUID(), key = randomUUID(), job = jobFor();
  const handle = engineDaemon({ key, boot, render, execution: async () => ({
    ...await execution(),
    async execute(current, permit) {
      await permit();
      const read = () => current.reads[0]!.call({ file: 'file:1', page: 2 });
      await read();
      return read();
    },
  }) });
  const post = async (message: object) => {
    const { body } = await handle({ method: 'POST', path: '/link', key, body: JSON.stringify({ v: ENGINE_DAEMON_PROTOCOL, ...message }) });
    assert.ok(body?.ok && 'reply' in body);
    return body.reply;
  };
  const prepared = await post({ kind: 'prepare', launch: { placeholder: placeholder({}), maxModelRequests: 8 }, engine: job.harness });
  const send = (command: object) => post({ kind: 'command', holdMs: 0, request: { job, command } });
  await post({ kind: 'claim', nonce: (prepared as { nonce: string }).nonce, firstPermit: 1, request: { job, command } });
  t.after(async () => { await send({ kind: 'stop' }); });
  const page = (seq: number, bytes = pdf.slice(), id = job.submissionId) => handle({
    method: 'POST', path: '/page', key, body: [boot, id, 1, seq, 2, 2].join('/'), pdf: bytes,
  });
  return { send, page, handle, boot, key, job };
}

test('the daemon checks the binding before reading the body and clears its copy after rejection', async t => {
  const { PracticeWorker } = await import('../src/sandbox/native/practice-worker.ts');
  const claimed = t.mock.method(PracticeWorker.prototype, 'claimPage');
  const { handle, key, boot, job, page } = await pendingPage(t, async () => pdf.slice());
  let consumed = false;
  for (const body of [[boot, randomUUID(), 1, 2, 2, 2], [boot, job.submissionId, 1, 3, 2, 2]]) {
    const response = await handle({ method: 'POST', key, path: '/page', body: body.join('/'),
      pdf: async () => { consumed = true; throw new Error('unexpected body read'); } });
    assert.equal(response.status, 409);
  }
  assert.equal(consumed, false);
  assert.equal(claimed.mock.callCount(), 1);
  const bytes = pdf.slice();
  assert.equal((await page(2, bytes)).status, 422);
  assert.ok(bytes.every(n => n === 0));
});

test('daemon Stop cannot acknowledge cleanup before the renderer closes', async t => {
  const closed = Promise.withResolvers<void>();
  const began = Promise.withResolvers<AbortSignal>();
  const { send, page } = await pendingPage(t, async (_pdf, _page, _count, signal) => {
    began.resolve(signal);
    await closed.promise;
    return jpeg.slice();
  });
  const rendering = page(2);
  const signal = await began.promise;
  let done = false;
  const stop = send({ kind: 'stop' }).then(reply => { done = true; return reply; });
  await tick();
  try {
    assert.ok(signal.aborted);
    assert.equal(done, false);
  } finally { closed.resolve(); }
  assert.equal((await rendering).status, 422);
  assert.deepEqual((await stop as { progress: object }).progress, { kind: 'stopped' });
});

test('returning a tool result aborts its page and the next read must wait for close', async t => {
  const closed = Promise.withResolvers<void>();
  let active: AbortSignal | undefined;
  const { send, page } = await pendingPage(t, async (_pdf, _page, _count, signal) => {
    active = signal;
    await closed.promise;
    return jpeg.slice();
  });
  const rendering = page(2);
  await send({ kind: 'result', seq: 2, output: 'cancelled' });
  await tick();
  try {
    assert.ok(active?.aborted);
    const next = page(3);
    closed.resolve();
    assert.equal((await next).status, 409);
    assert.equal((await rendering).status, 422);
    assert.equal((await page(3)).status, 200);
  } finally { closed.resolve(); }
});

test('companion Stop interrupts a held page fetch before the serial queue advances', async t => {
  const f = await active(t, async () => jpeg.slice());
  const started = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const port = f.container.api.getTcpPort(4319);
  f.container.api.getTcpPort = () => ({ async fetch(request) {
    if (!request.url.endsWith('/page')) return port.fetch(request);
    started.resolve(request.signal);
    await release.promise;
    return new Response(null, { status: 422 });
  } });
  const rendering = f.link(f.call);
  const signal = await started.promise;
  const stop = f.progress(f.call.job, { kind: 'stop' });
  await tick();
  const aborted = signal.aborted;
  release.resolve();
  await Promise.all([stop, rendering]);
  assert.ok(aborted);
});

test('the connection wrapper passes only the PDF member to the current read and no thinking argument', async t => {
  const logs = t.mock.method(console, 'info', () => {});
  const boot = randomUUID();
  const received: unknown[][] = [];
  const host = engineHost({
    CHICKPEA_NATIVE_ENGINES: '[]',
    ENGINE: { idFromName: String, get: () => ({
      async engineLink(...args: [import('../src/sandbox/native/engine-contract.ts').EngineLinkCall, number?]) {
        received.push(args);
        const [call] = args;
        return call.op === 'render'
          ? { ok: true, pageBoot: boot, seq: received.length === 2 ? 42 : call.seq, jpeg }
          : { ok: true, sourceVersion: 1, bindingDigest: claudeSource.bindingDigest, spent: 0, media: true, pageBoot: boot };
      },
    }) },
  }, turn.turnJobId);
  assert.ok(host.authorizeSource!(claudeSource));
  const link = host.open(turn);
  await link.exchange({ job: link.job, command: { ...command, turn: { ...command.turn, maxThinkingTokens: 2048 } } });
  assert.equal(received[0]![1], 2048);
  const archive = new Uint8Array(pdf.length + 16);
  archive.set(pdf, 8);
  const member = archive.subarray(8, -8);
  assert.ok(link.renderPage);
  assert.equal(await link.renderPage(2, member, 2, 2), undefined);
  assert.deepEqual(await link.renderPage(2, member, 2, 2), jpeg);
  assert.equal(await link.renderPage(2, jpeg, 2, 2), undefined);
  assert.deepEqual(logs.mock.calls.map(({ arguments: [line] }) => line), [['refused', 'mismatch'], ['unsupported', 'host']]
    .map(([outcome, reason]) => ({ event: 'chickpea.native_engine.page_render', process: 'main', outcome, reason,
      flueSubmissionRef: opaqueId('fluesubmission', turn.flueSubmissionId) })));
  assert.deepEqual(received[2], [{ op: 'render', deploymentId: claudeSource.installationId, job: link.job, boot, seq: 2, page: 2, pages: 2, pdf }]);
  assert.equal((received[2]![0] as { pdf: Uint8Array }).pdf.buffer.byteLength, pdf.length);
  const stopping = link.exchange({ job: link.job, command: { kind: 'stop' } });
  assert.equal(link.renderPage, undefined);
  await stopping;
});

test('only a matching unexpired file read can claim a page at the worker', async t => {
  const { PracticeWorker } = await import('../src/sandbox/native/practice-worker.ts');
  for (const name of ['lookup', 'read_slack_file']) {
    const job = jobFor();
    const worker = new PracticeWorker(job, await execution(), { firstPermit: async () => {} });
    t.after(async () => { await worker.receive({ job, command: { kind: 'stop' } }); });
    await worker.receive({ job, command: { ...command, turn: { ...command.turn, reads: [{ ...command.turn.reads[0], name }] } } });
    await tick();
    const claim = (page: number) => worker.claimPage(job.submissionId, 1, 2, page);
    assert.equal(claim(1), undefined);
    const now = t.mock.method(Date, 'now', () => job.expiresAt);
    try { assert.equal(claim(2), undefined); } finally { now.mock.restore(); }
    assert.equal(!!claim(2), name === 'read_slack_file');
  }
});

test('the companion checks page count, session, occurrence and consumption before sending the PDF', async t => {
  const { engineSandboxId, occurrenceId, occurrenceRef } = await import('../src/sandbox/native/engine-config.ts');
  const { engineLinkCall } = await import('../src/sandbox/native/engine-contract.ts');
  const { is } = await import('valibot');
  const f = await active(t, async () => jpeg.slice());
  assert.ok(is(engineLinkCall, f.call));
  assert.ok(!is(engineLinkCall, { ...f.call, pages: 1 }));
  const grant = f.grant()!;
  const before = f.container.calls.fetched;
  grant.session = 'stopping';
  assert.equal((await f.link(f.call)).ok, false);
  grant.session = 'open';
  const previous = grant.turn.turnJobId;
  grant.turn.turnJobId = occurrenceRef(occurrenceId('test'));
  grant.job.hostId = engineSandboxId(grant.turn.turnJobId);
  assert.equal((await f.link({ ...f.call, job: { ...grant.job } })).ok, false);
  grant.turn.turnJobId = previous;
  grant.job.hostId = f.call.job.hostId;
  assert.equal(f.container.calls.fetched, before);
  assert.ok((await f.link(f.call)).ok);
  assert.equal((await f.link(f.call)).ok, false);
  assert.equal(f.container.calls.fetched, before + 1);
});

test('page JPEG checks reject malformed quantization, foreign segments, a second frame and excess bytes', async () => {
  const { pageJpeg } = await import('../src/sandbox/native/pdf-page.ts');
  const image = Buffer.from(jpeg);
  const frame = image.indexOf(Buffer.from([255, 192]));
  const table = image.indexOf(Buffer.from([255, 219]));
  assert.ok(pageJpeg(image));
  const insert = (at: number, bytes: Uint8Array) => Buffer.concat([image.subarray(0, at), bytes, image.subarray(at)]);
  assert.ok(!pageJpeg(insert(table, Buffer.from([255, 219, 0, 2]))));
  assert.ok(!pageJpeg(insert(table, Buffer.from([255, 225, 0, 2]))));
  assert.ok(!pageJpeg(insert(frame, image.subarray(frame, frame + 19))));
  for (const n of [MAX_ENGINE_IMAGE_BYTES, MAX_ENGINE_IMAGE_BYTES + 1]) {
    assert.equal(pageJpeg(insert(image.length - 2, Buffer.alloc(n - image.length))), n === MAX_ENGINE_IMAGE_BYTES);
  }
});

test('the daemon sends a refused render its bounded result without a picture', async () => {
  const pageResult = 'outcome=no_memory;ms=12;bytes=0;code=79';
  await using server = serveEngineDaemon(async () => ({ status: 422, pageResult }), 0);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const response = await fetch('http://127.0.0.1:' + address.port + '/page', {
    method: 'POST', headers: { [header]: 'binding', 'content-type': 'application/pdf' }, body: pdf });
  assert.equal(response.status, 422);
  assert.equal(response.headers.get('x-chickpea-page-result'), pageResult);
  assert.equal((await response.arrayBuffer()).byteLength, 0);
});

const helperLine = (calls: { arguments: unknown[] }[]) => calls.map(({ arguments: [line] }) => line as Record<string, unknown>)
  .filter(line => line?.event === 'chickpea.native_engine.page_render' && line.process === 'companion');

test('the helper result reaches the companion line and nothing else', async t => {
  const { formatPageResult } = await import('../src/sandbox/native/pdf-page.ts');
  const cases = [
    [{ outcome: 'ok', ms: 31, bytes: jpeg.length }, { helperOutcome: 'ok', helperMs: 31, helperBytes: jpeg.length }],
    [{ outcome: 'refused_call', ms: 9, bytes: 0, code: 77, nr: 29 },
      { helperOutcome: 'refused_call', helperMs: 9, helperBytes: 0, helperCode: 77, helperNr: 29 }],
    [{ outcome: 'no_memory', ms: 12, bytes: 0, code: 79 }, { helperOutcome: 'no_memory', helperMs: 12, helperBytes: 0, helperCode: 79 }],
    [{ outcome: 'blank', ms: 11, bytes: 0, code: 78 }, { helperOutcome: 'blank', helperMs: 11, helperBytes: 0, helperCode: 78 }],
    [{ outcome: 'no_ready', ms: 2, bytes: 0, code: 14 }, { helperOutcome: 'no_ready', helperMs: 2, helperBytes: 0, helperCode: 14 }],
    [{ outcome: 'timeout', ms: 6001, bytes: 0 }, { helperOutcome: 'timeout', helperMs: 6001, helperBytes: 0 }],
    [{ outcome: 'unproven', ms: 120, bytes: 0, proof: 'CapInh' }, { helperOutcome: 'unproven', helperMs: 120, helperBytes: 0, helperProof: 'CapInh' }],
    [{ outcome: 'unproven', ms: 120, bytes: 0, proof: 'filters_absent' },
      { helperOutcome: 'unproven', helperMs: 120, helperBytes: 0, helperProof: 'filters_absent' }],
    [{ outcome: 'unproven', ms: 120, bytes: 0 }, { helperOutcome: 'unproven', helperMs: 120, helperBytes: 0 }],
    [undefined, {}],
  ] as const;
  for (const [report, expected] of cases) {
    const f = await active(t, async (_pdf, _page, _pages, _signal, send) => {
      if (report) send(report);
      return report?.outcome === 'ok' ? jpeg.slice() : undefined;
    });
    const logs = t.mock.method(console, 'info', () => {});
    const result = await f.link(f.call);
    logs.mock.restore();
    if (report) assert.ok(formatPageResult(report));
    const [line] = helperLine(logs.mock.calls);
    const fields = Object.fromEntries(Object.entries(line!).filter(([name]) => name.startsWith('helper')));
    assert.deepEqual(fields, expected, report?.outcome ?? 'older daemon');
    assert.deepEqual(Object.keys(result), result.ok ? ['ok', 'pageBoot', 'seq', 'jpeg'] : ['ok', 'reason']);
  }
});

test('a hostile helper result logs only the fixed fallback', async t => {
  const hostile = [
    'outcome=bogus;ms=1;bytes=0', 'outcome=ok;ms=1;bytes=99999999999', 'outcome=ok;ms=x;bytes=0', 'outcome=ok;ms=1;bytes=0;note=hi',
    'outcome=ok;ms=1;bytes=0 trailing', 'outcome=no_memory;ms=1;bytes=0;nr=5', 'outcome=ok;ms=1;bytes=0;ms=2', 'outcome=ok;ms=1;bytes=20000000',
    'outcome=refused_call;ms=1;bytes=0;nr=4096', 'outcome=blank;ms=1;bytes=0;code=256', 'outcome=ok;ms=1', 'outcome=ok;ms=1;bytes=0;' + 'x'.repeat(120),
    'outcome=ok;ms=1;bytes=0;proof=CapInh', 'outcome=ok;ms=1;bytes=0;proof=Seccomp_later', 'outcome=unproven;ms=1;bytes=0;proof=CapInh;proof=Uid', 'outcome=unproven;ms=1;bytes=0;proof=Cap-Inh',
    'outcome=unproven;ms=1;bytes=0;proof=' + 'A'.repeat(17), 'outcome=unproven;ms=1;bytes=0;proof=0000000000000400',
  ];
  for (const pageResult of hostile) {
    const f = await active(t, async () => jpeg.slice());
    f.container.state.pageResult = pageResult;
    const logs = t.mock.method(console, 'info', () => {});
    const result = await f.link(f.call);
    logs.mock.restore();
    const [line] = helperLine(logs.mock.calls);
    assert.deepEqual(Object.entries(line!).filter(([name]) => name.startsWith('helper')), [['helperOutcome', 'unreadable']], pageResult);
    assert.ok(result.ok);
    assert.deepEqual(Object.keys(result), ['ok', 'pageBoot', 'seq', 'jpeg']);
  }
});

test('the proof word survives the header round trip and an unknown word is left out', async () => {
  const { formatPageResult, parsePageResult, PROOF_CHECKS } = await import('../src/sandbox/native/pdf-page.ts');
  for (const proof of PROOF_CHECKS) {
    const header = formatPageResult({ outcome: 'unproven', ms: 106, bytes: 0, proof });
    assert.equal(header, 'outcome=unproven;ms=106;bytes=0;proof=' + proof);
    assert.deepEqual(parsePageResult(header!), { outcome: 'unproven', ms: 106, bytes: 0, proof });
  }
  assert.equal(formatPageResult({ outcome: 'ok', ms: 1, bytes: 0, proof: 'CapInh' }), undefined);
  assert.equal(formatPageResult({ outcome: 'unproven', ms: 1, bytes: 0, proof: 'CapInh: 00000400' as never }), undefined);
  assert.deepEqual(parsePageResult('outcome=unproven;ms=1;bytes=0;proof=Seccomp_later'), { outcome: 'unproven', ms: 1, bytes: 0 });
});

test('every render the companion refuses before its handler leaves one companion line', async t => {
  const f = await active(t, async () => jpeg.slice());
  const logs = t.mock.method(console, 'info', () => {});
  const lines = () => helperLine(logs.mock.calls).map(({ outcome, reason }) => [outcome, reason]);
  for (const bad of [{ page: 2.5 }, { pages: 101 }, { path: '/tmp/foreign' }]) {
    logs.mock.resetCalls();
    assert.equal((await f.link({ ...f.call, ...bad } as typeof f.call)).ok, false);
    assert.deepEqual(lines(), [['refused', 'invalid']], JSON.stringify(bad));
  }
  // A rebuilt object asks the daemon again first. A failure there is not silent either.
  f.restart();
  const read = t.mock.method(f.deps.store, 'read', async () => { throw new Error('storage'); }, { times: 1 });
  logs.mock.resetCalls();
  assert.equal((await f.link(f.call)).ok, false);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(lines(), [['refused', 'recover']]);
  // A render that reaches the handler still logs exactly once.
  logs.mock.resetCalls();
  assert.equal((await f.link({ ...f.call, seq: f.call.seq + 1 })).ok, false);
  assert.deepEqual(lines(), [['refused', 'read']]);
});
