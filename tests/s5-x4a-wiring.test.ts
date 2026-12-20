import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { prepareExecution } from '../src/sandbox/native/daemon.ts';
import { engineHost } from '../src/sandbox/native/engine-host.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import { readProgress } from '../src/sandbox/native/practice-worker.ts';
import { fixtureLauncher } from './fixtures/claude-code/launcher.ts';
import { base, binding, body as captured, endpoint, headers, defaultBody as body } from './fixtures/codex/request.ts';
import { jobFor, setup, startCommand, turn } from './fixtures/engine-container.ts';

const owner = 'a'.repeat(64);
const messages = JSON.parse(readFileSync(new URL('./fixtures/claude-code/h0-messages-request.json', import.meta.url), 'utf8'));
const codex = { ...turn, engine: 'codex' as const, apiModel: binding.model };
const responses = (placeholder: string) => new Request(endpoint, {
  method: 'POST', body: JSON.stringify(body), headers: { ...headers, authorization: 'Bearer ' + placeholder },
});
const anthropic = (placeholder: string) => new Request('https://api.anthropic.com' + messages.url, {
  method: 'POST', body: JSON.stringify(messages.body), headers: { ...messages.headers, authorization: 'Bearer ' + placeholder },
});
const sse = (event: object) => 'data: ' + JSON.stringify(event) + '\n\n';

for (const engine of ['claude-code', 'codex'] as const) {
  const isCodex = engine === 'codex';
  const ref = isCodex ? codex : turn;
  // The pinned app-server serializes word as just { type: 'string' }.
  const mounted = isCodex ? [{ ...binding.tools[0]!, inputSchema: {
    type: 'object', properties: { word: { type: 'string', minLength: 1, maxLength: 64 } },
  } }] : binding.tools;
  const command = { kind: 'start' as const, turn: { ...startCommand.turn, reads: mounted } };
  const job = (expiresAt?: number) => ({ ...jobFor(expiresAt), harness: engine,
    model: (isCodex ? 'openai/' : 'anthropic/') + ref.apiModel });

  test(engine + ' parks, claims, calls a tool, accounts twice and revokes on terminal erase', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'engine-wiring-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const binary = join(dir, 'fake');
    const home = join(dir, 'home');
    const log = join(dir, 'report');
    const fake = join(import.meta.dirname, 'fixtures', isCodex ? 'codex/app-server.mjs' : 'claude-code/fake-cli.mjs');
    const f = setup(t, (launch, entry) => prepareExecution({
      ...launch, ...fixtureLauncher, binary, home, sweep: () => true, fixtureMessagesUrl: url,
      uid: process.getuid!(), gid: process.getgid!(), caFile: '/fixture',
    }, entry));
    const sent: number[] = [];
    const reads: number[] = [];
    const env = {
      ENGINE: { idFromString: (id: string) => id, get: () => ({ engineEgress: f.egress }) },
      CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
      get NATIVE_ENGINE_CODEX_AUTH() {
        reads.push(f.grant()!.spent);
        return JSON.stringify({ accessToken: 'fixture-token', accountId: 'fixture-account' });
      },
      NATIVE_ENGINE_CLAUDE_TOKEN: 'fixture-token',
    };
    const handler = engineOutbound({ now: Date.now, async fetch(input, init) {
      const request = new Request(input, init);
      assert.equal(request.headers.get('authorization'), 'Bearer fixture-token');
      assert.equal(request.redirect, 'manual');
      assert.equal(request.headers.get('chatgpt-account-id'), isCodex ? 'fixture-account' : null);
      assert.equal(f.storage.synced, true);
      if (request.method === 'GET') {
        assert.equal(request.url, base + models);
        assert.equal(f.grant()!.spent, 0);
        return Response.json({ models: [{ slug: binding.model }] });
      }
      sent.push(f.grant()!.spent);
      return new Response(isCodex ? sse({ type: 'response.completed', response: { id: 'resp', status: 'completed',
        usage: { input_tokens: 12, input_tokens_details: { cached_tokens: 2 }, output_tokens: 3, total_tokens: 15 } } }) :
        sse({ type: 'message_start', message: { id: 'msg', usage: { input_tokens: 10, cache_read_input_tokens: 2 } } }) +
        sse({ type: 'message_delta', usage: { output_tokens: 3 } }));
    } });
    const send = (request: Request) => handler(request, env, { containerId: owner, engine });
    const model = isCodex ? responses : anthropic;
    async function startup(path: string, placeholder: string) {
      const response = await send(new Request(base + path, { headers: { ...headers, authorization: 'Bearer ' + placeholder } }));
      assert.equal(response.status, 404);
      assert.deepEqual(reads, []);
    }
    const models = 'codex/models?client_version=0.179.0';
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { placeholder } = JSON.parse(raw);
      if (isCodex && !sent.length) {
        assert.equal(f.grant()!.permittedSeq, 1);
        const catalog = await send(new Request(base + models, { headers: { ...headers, authorization: 'Bearer ' + placeholder } }));
        assert.deepEqual(await catalog.json(), { models: [{ slug: binding.model }] });
        assert.equal(f.grant()!.spent, 0);
      }
      const response = await send(model(placeholder));
      res.writeHead(response.status).end(await response.text());
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = 'http://127.0.0.1:' + address.port;
    writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${fake}' ${isCodex ? 'intercept' : 'observe'} '${log}' ${isCodex ? url : ''} "$@"\n`,
      { mode: 0o755 });
    const host = engineHost(undefined, ref.turnJobId, { sandbox: { engineLink: f.link } });
    assert.ok((await host.prepare(ref)).ok);
    const placeholder = f.container.launches[0]!.placeholder;
    if (isCodex) {
      for (const path of [models, 'wham/accounts/check', 'wham/accounts/check']) await startup(path, placeholder);
    }
    assert.equal((await send(model(placeholder))).status, 520);
    assert.deepEqual(sent, []);
    const link = host.open(ref);
    assert.equal(link.job.harness, engine);
    const poll = async () => {
      for (let i = 0; i < 10; i++) {
        const p = readProgress(link.job, await link.exchange({ job: link.job, command: { kind: 'poll' } }));
        if (p.kind !== 'running' && p.kind !== 'stopping') return p;
      }
      throw new Error('No progress.');
    };
    await link.exchange({ job: link.job, command });
    assert.equal((await send((isCodex ? anthropic : responses)(placeholder))).status, 520);
    const tool = await poll();
    assert.ok(tool.kind === 'read' && tool.name === 'echo');
    assert.deepEqual(host.takeReport()?.usage, { input: 10, output: 3, cacheRead: 2, cacheWrite: 0 });
    await link.exchange({ job: link.job, command: { kind: 'result', seq: tool.seq, output: 'OK' } });
    const permit = await poll();
    assert.ok(permit.kind === 'model');
    await link.exchange({ job: link.job, command: { kind: 'permit', seq: permit.seq } });
    const answer = await poll();
    assert.equal(f.grant()?.session, 'stopping');
    if (isCodex) {
      const ended = await send(new Request(base + models, { headers: { ...headers, authorization: 'Bearer ' + placeholder } }));
      assert.equal(ended.status, 520);
    }
    assert.equal((await send(model(placeholder))).status, 520);
    assert.equal(host.takeReport()?.seq, permit.seq);
    await link.exchange({ job: link.job, command: { kind: 'erase' } }, true);
    assert.equal(existsSync(home), false);
    assert.equal(f.grant(), undefined);
    assert.ok(await host.release());
    assert.deepEqual(answer, { kind: 'answer', text: isCodex ? 'OK' : 'Order 43: OK' });
    assert.deepEqual(sent, [1, 2]);
    assert.deepEqual(reads, isCodex ? [0, 1, 2] : []);
    assert.doesNotMatch(readFileSync(log, 'utf8'), /fixture-token|fixture-account/);
  });

  test(engine + ' binds the effective effort and refuses a mismatched request before spending', async t => {
    const f = setup(t);
    f.container.state.holdTools = true;
    const settings = isCodex ? {} : { effort: 'xhigh' as const, maxOutputTokens: 128_000 };
    const start = { ...command, turn: { ...command.turn, ...settings } };
    assert.ok((await f.claimAndPermit({ op: 'claim', turn: ref, request: { job: job(), command: start } })).ok);
    const placeholder = f.grant()!.placeholder;
    const check = await f.egress({ op: 'check', ...(isCodex ? { acceptsCodexOperator: true } : {}), placeholder });
    assert.ok(check.allow);
    assert.equal((isCodex ? check.binding : check.claude)?.effort, isCodex ? 'medium' : 'xhigh');
    let sent = false;
    const send = engineOutbound({ now: Date.now, async fetch() { sent = true; return new Response(); } });
    const mismatch = isCodex ? new Request(responses(placeholder), { body: JSON.stringify(captured) }) : anthropic(placeholder);
    const response = await send(mismatch, {
      ENGINE: { idFromString: (id: string) => id, get: () => ({ engineEgress: f.egress }) },
      CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
      NATIVE_ENGINE_CODEX_AUTH: JSON.stringify({ accessToken: 'fixture-token', accountId: 'fixture-account' }),
      NATIVE_ENGINE_CLAUDE_TOKEN: 'fixture-token',
    }, { containerId: owner, engine });
    assert.equal(response.status, 520);
    assert.equal(sent, false);
    assert.equal(f.grant()!.spent, 0);
  });

  test(engine + ' keeps cumulative limits through Stop, erase, restore and alarm cleanup', async t => {
    const f = setup(t);
    f.container.state.holdTools = true;
    assert.ok((await f.link({ op: 'prepare', engine, turn: ref, readyBy: f.clock.now + 15_000 })).ok);
    const first = job();
    let previous = first;
    const restore = [{ name: 'echo', args: {}, output: 'restored', callId: 'completed' }];
    for (let i = 0; i < 4; i++) {
      const current = i ? job(first.expiresAt) : first;
      if (i) {
        await f.progress(previous, { kind: 'stop' });
        await f.progress(previous, { kind: 'erase' });
      }
      const result = await f.claimAndPermit({ op: 'claim', turn: ref, request: { job: current, command },
        ...(i ? { replaces: previous.submissionId, restore } : {}) });
      assert.ok(result.ok);
      if (i) assert.deepEqual(f.container.launches.at(-1)?.restore, restore);
      const placeholder = f.grant()!.placeholder;
      for (let n = 0; n < (i === 3 ? 31 : 1); n++) {
        const seq = 2 * n + 1;
        if (n) await f.progress(current, { kind: 'permit', seq });
        assert.equal((await f.egress({ op: 'spend', ...(isCodex ? { acceptsCodexOperator: true } : {}), placeholder, seq, model: ref.apiModel })).allow, true);
      }
      previous = current;
    }
    assert.equal(f.grant()?.spent, 34);
    assert.equal(f.grant()?.launches, 4);
    f.grant()!.spent = 65_535;
    const send = engineOutbound({ now: Date.now, async fetch() {
      forwarded++;
      assert.equal(f.grant()?.spent, 65_536);
      return new Response('', { status: 400 });
    } });
    let forwarded = 0;
    for (const seq of [63, 65]) {
      await f.progress(previous, { kind: 'permit', seq });
      await send((isCodex ? responses : anthropic)(f.grant()!.placeholder), {
        ENGINE: { idFromString: (id: string) => id, get: () => ({ engineEgress: f.egress }) },
        CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
        NATIVE_ENGINE_CODEX_AUTH: JSON.stringify({ accessToken: 'fixture-token', accountId: 'fixture-account' }),
        NATIVE_ENGINE_CLAUDE_TOKEN: 'fixture-token',
      }, { containerId: owner, engine });
      assert.equal(forwarded, 1);
    }
    assert.equal(f.grant()?.spent, 65_536);
    f.clock.now = f.storage.alarm!;
    await f.alarm();
    assert.equal(f.container.state.running, false);
    assert.equal(f.grant(), undefined);
  });
}

test('Codex refuses a changed catalog, a stale upload, a cross-engine replacement and replay after a 401', async t => {
  const f = setup(t);
  f.container.state.holdTools = true;
  const job = { ...jobFor(), harness: 'codex', model: 'openai/' + binding.model };
  const command = { kind: 'start' as const, turn: { ...startCommand.turn, reads: binding.tools } };
  assert.ok((await f.claimAndPermit({ op: 'claim', turn: codex, request: { job, command } })).ok);
  const placeholder = f.grant()!.placeholder;
  const checked = Promise.withResolvers<void>();
  let reads = 0;
  let posts = 0;
  const logs = t.mock.method(console, 'log', () => {});
  const env = {
    ENGINE: { idFromString: (id: string) => id, get: () => ({ engineEgress: f.egress }) },
    CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
    get NATIVE_ENGINE_CODEX_AUTH() {
      reads++;
      return JSON.stringify({ accessToken: 'rejected-credential', accountId: 'rejected-account' });
    },
  };
  const send = engineOutbound({ now: Date.now, async fetch() {
    posts++;
    return Response.json({ error: { type: 'authentication_error', message: 'rejected-credential' } }, { status: 401, headers: { 'request-id': 'rejected-account' } });
  } });
  const props = { containerId: owner, engine: 'codex' };
  const request = responses(placeholder);
  assert.equal((await send(new Request(request, { body: JSON.stringify({ ...body, tools: [] }) }), env, props)).status, 520);
  assert.equal(JSON.parse(String(logs.mock.calls.at(-1)!.arguments[0])).reason, 'tools');
  // Never strip constraints from untrusted wire schemas to make them match.
  const extra = { ...body.tools[0]!, parameters: { type: 'object', properties: { word: { type: 'string', maxLength: 1 } } } };
  assert.equal((await send(new Request(request, { body: JSON.stringify({ ...body, tools: [extra] }) }), env, props)).status, 520);
  let release!: () => void;
  const slow = responses(placeholder);
  t.mock.method(slow.body!, 'getReader', () => {
    checked.resolve();
    return new ReadableStream({ start(controller) {
      release = () => { controller.enqueue(new TextEncoder().encode(JSON.stringify(body))); controller.close(); };
    } }).getReader();
  });
  const pending = send(slow, env, props);
  await checked.promise;
  await f.progress(job, { kind: 'permit', seq: 3 });
  release();
  assert.equal((await pending).status, 520);
  assert.equal(f.grant()?.spent, 0);
  assert.equal(reads, 0);
  const refused = await send(responses(placeholder), env, props);
  assert.equal(refused.status, 401);
  const log = JSON.parse(String(logs.mock.calls.at(-1)!.arguments[0]));
  assert.equal(log.errorType, 'authentication_error');
  assert.doesNotMatch(JSON.stringify(log), /rejected-credential/);
  assert.equal(f.grant()?.report?.state, 'unknown');
  assert.doesNotMatch(await refused.text(), /rejected/);
  assert.equal(refused.headers.get('request-id'), null);
  assert.equal((await send(responses(placeholder), env, props)).status, 520);
  assert.deepEqual([reads, posts, f.grant()?.spent], [1, 1, 1]);
  await f.progress(job, { kind: 'stop' });
  await f.progress(job, { kind: 'erase' });
  assert.equal((await f.link({ op: 'claim', turn, replaces: job.submissionId,
    request: { job: jobFor(job.expiresAt), command: startCommand } })).ok, false);
  assert.equal(f.container.launches.length, 1);
});

test('Codex replacement holds restored history until a fresh permit, then injects the completed call', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-replacement-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(import.meta.dirname, 'fixtures/codex/app-server.mjs');
  const binary = join(dir, 'fake');
  const log = join(dir, 'frames');
  const home = join(dir, 'home');
  writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${fake}' tool '${log}' "$@"\n`, { mode: 0o755 });
  const f = setup(t, (launch, entry) => prepareExecution({
    ...launch, ...fixtureLauncher, binary, home, sweep: () => true, uid: process.getuid!(), gid: process.getgid!(), caFile: '/fixture',
  }, entry));
  const host = engineHost(undefined, codex.turnJobId, { sandbox: { engineLink: f.link } });
  const command = { kind: 'start' as const, turn: { ...startCommand.turn, reads: binding.tools } };
  assert.ok((await host.prepare(codex)).ok);
  const first = host.open(codex);
  await first.exchange({ job: first.job, command });
  assert.equal((await f.progress(first.job, { kind: 'poll' })).kind, 'read');
  await f.progress(first.job, { kind: 'stop' });
  await f.progress(first.job, { kind: 'erase' });
  const next = host.open(codex, first.job.expiresAt);
  next.restore!([{ name: 'echo', callId: 'completed', args: {}, output: 'RESTORED' }]);
  const proof = readProgress(next.job, await next.exchange({ job: next.job, command }));
  assert.deepEqual(proof, { kind: 'model', seq: 1 });
  assert.doesNotMatch(readFileSync(log, 'utf8'), /RESTORED/);
  await next.exchange({ job: next.job, command: { kind: 'permit', seq: 1 } });
  assert.equal((await f.progress(next.job, { kind: 'poll' })).kind, 'read');
  assert.match(readFileSync(log, 'utf8'), /thread\/inject_items.*RESTORED/);
  await f.progress(next.job, { kind: 'stop' });
  await f.progress(next.job, { kind: 'erase' });
  assert.ok(await host.release());
});

for (const end of ['failed', 'stop', 'disconnect', 'incomplete'] as const) {
  test('Codex ' + end + ' settles the spent permit even with a pending tool', { timeout: 3000 }, async t => {
    const created = Promise.withResolvers<void>();
    const f = setup(t, async () => ({
      async execute(input, permit) {
        await permit();
        await created.promise;
        return input.reads[0]!.call({}, 'pending');
      },
      async stop() { return true; },
      async erase() {},
    }));
    const job = { ...jobFor(), harness: 'codex', model: 'openai/' + binding.model };
    const command = { kind: 'start' as const, turn: { ...startCommand.turn, reads: binding.tools } };
    assert.ok((await f.claimAndPermit({ op: 'claim', turn: codex, request: { job, command } })).ok);
    const placeholder = f.grant()!.placeholder;
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const writer = stream.writable.getWriter();
    const handler = engineOutbound({ now: Date.now, async fetch() { return new Response(stream.readable); } });
    const env = {
      ENGINE: { idFromString: (id: string) => id, get: () => ({ engineEgress: f.egress }) },
      CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
      NATIVE_ENGINE_CODEX_AUTH: JSON.stringify({ accessToken: 'fixture-token', accountId: 'fixture-account' }),
    };
    const response = await handler(responses(placeholder), env, { containerId: owner, engine: 'codex' });
    const reader = response.body!.getReader();
    const emit = async (event: object) => {
      await writer.write(new TextEncoder().encode(sse(event)));
      await reader.read();
    };
    await emit({ type: 'response.created', response: { id: 'resp' } });
    assert.equal(f.grant()?.report?.state, 'started');
    assert.equal(f.grant()?.report?.responseId, 'resp');
    created.resolve();
    const poll = f.link({ op: 'exchange', request: { job, command: { kind: 'poll' } } });
    if (end === 'stop') {
      await f.progress(job, { kind: 'stop' });
      await reader.cancel();
    } else if (end === 'disconnect') {
      await writer.abort();
      await assert.rejects(reader.read());
    } else {
      await emit({ type: 'response.' + end, response: { id: 'resp', status: end,
        usage: { input_tokens: 12, input_tokens_details: { cached_tokens: 2 }, output_tokens: 3, total_tokens: 15 } } });
      await writer.close();
    }
    const result = await poll;
    if (end !== 'stop') assert.ok(result.ok && readProgress(job, result.reply).kind === 'read');
    assert.equal(f.grant()?.report?.state, end === 'incomplete' ? 'final' : 'unknown');
    assert.equal(f.grant()?.report?.responseId, 'resp');
    assert.equal(f.grant()?.spent, 1);
  });
}

test('off-route Codex traffic does not reach the grant', async () => {
  let lookups = 0;
  const env = {
    ENGINE: { idFromString() { lookups++; throw new Error(); } },
    CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    NATIVE_ENGINE_CODEX_AUTH: 'unused',
  };
  const send = engineOutbound({ now: Date.now, async fetch() { throw new Error(); } });
  for (const url of [endpoint + '?extra', 'https://other.invalid/']) {
    const result = await send(new Request(url, { headers, method: 'POST' }), env, { engine: 'codex', containerId: owner });
    assert.equal(result.status, 520);
  }
  assert.equal(lookups, 0);
});

test('Codex startup during activation stays local until the grant sync completes', async t => {
  const f = setup(t);
  f.container.state.holdTools = true;
  const job = { ...jobFor(), harness: 'codex', model: 'openai/' + binding.model };
  const command = { kind: 'start' as const, turn: { ...startCommand.turn, reads: binding.tools } };
  const env = {
    ENGINE: { idFromString: String, get: () => ({ engineEgress: f.egress }) },
    CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
    get NATIVE_ENGINE_CODEX_AUTH() { return assert.fail('credential before verification'); },
  };
  const send = engineOutbound({ now: Date.now, async fetch() { return assert.fail('forwarded before verification'); } });
  const props = { containerId: owner, engine: 'codex' };
  const sync = f.storage.sync.bind(f.storage);
  const statuses: number[] = [];
  const paths = ['codex/models?client_version=0.179.0', 'wham/accounts/check', 'wham/settings/user'];
  f.storage.sync = async () => {
    const grant = f.grant();
    if (!statuses.length && grant?.permittedSeq === 1) {
      const { placeholder } = grant;
      for (const path of paths) {
        const request = new Request(base + path, { headers: { ...headers, authorization: 'Bearer ' + placeholder } });
        statuses.push((await send(request, env, props)).status);
      }
      statuses.push((await send(responses(placeholder), env, props)).status);
      statuses.push((await send(new Request(base + paths[0], { headers }), env, props)).status);
    }
    await sync();
  };
  assert.ok((await f.claimAndPermit({ op: 'claim', turn: codex, request: { job, command } })).ok);
  assert.deepEqual(statuses, [404, 404, 404, 520, 520]);
  assert.equal(f.grant()!.spent, 0);
  assert.equal((await f.egress({ op: 'check', acceptsCodexOperator: true, placeholder: f.grant()!.placeholder })).allow, true);
});

test('Codex catalog refresh during a tool stays local across eviction without reopening the permit', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const logs = t.mock.method(console, 'log', () => {});
  const f = setup(t);
  const job = { ...jobFor(), harness: 'codex', model: 'openai/' + binding.model };
  const command = { kind: 'start' as const, turn: { ...startCommand.turn, reads: binding.tools } };
  assert.ok((await f.claimAndPermit({ op: 'claim', turn: codex, request: { job, command } })).ok);
  const { placeholder } = f.grant()!;
  assert.ok((await f.egress({ op: 'spend', acceptsCodexOperator: true, placeholder, model: binding.model, seq: 1 })).allow);
  const usage = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 };
  assert.ok((await f.egress({ op: 'report', placeholder, report: { seq: 1, responseId: 'resp', state: 'final', usage } })).allow);
  const tool = await f.progress(job, { kind: 'poll' });
  assert.equal(tool.kind, 'read');
  const grant = structuredClone(f.grant());
  let reads = 0;
  let forwards = 0;
  const env = {
    ENGINE: { idFromString: String, get: () => ({ engineEgress: f.egress }) },
    CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
    get NATIVE_ENGINE_CODEX_AUTH() {
      reads++;
      return JSON.stringify({ accessToken: 'fixture-token', accountId: 'fixture-account' });
    },
  };
  const handler = engineOutbound({ now: Date.now, async fetch() {
    forwards++;
    return Response.json({ models: [{ slug: binding.model }] });
  } });
  const send = (request: Request) => handler(request, env, { containerId: owner, engine: 'codex' });
  const refresh = (token = placeholder) => send(new Request(base + 'codex/models?client_version=0.179.0', {
    headers: { ...headers, accept: '*/*', authorization: 'Bearer ' + token },
  }));
  const warm = await refresh();
  f.restart();
  const cold = await refresh();
  assert.deepEqual([warm.status, cold.status], [404, 404]);
  assert.deepEqual(logs.mock.calls.map(call => JSON.parse(String(call.arguments[0])).decision), ['local', 'local']);
  assert.equal(warnings.mock.callCount(), 0);
  assert.equal((await send(responses(placeholder))).status, 520);
  assert.equal((await refresh(binding.placeholder)).status, 520);
  assert.deepEqual([reads, forwards], [0, 0]);
  assert.deepEqual(f.grant(), grant);
  assert.equal((await f.progress(job, { kind: 'poll' })).kind, 'read');
  assert.equal((await send(responses(placeholder))).status, 520);
  assert.deepEqual([reads, forwards], [0, 0]);
});

for (const [reason, mode] of Object.entries({
  missing: { CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on' }, absent: {}, invalid: { CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'yes' },
  ring: { CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: 'fixture' },
  selector: { CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_ENGINE_MEMBER_KEY_ID: 'fixture' },
  slot: { CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on', CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE: 'fixture' },
})) test('Codex refuses a mismatched companion after count, including list access: ' + reason, async t => {
  const f = setup(t);
  const job = { ...jobFor(), harness: 'codex', model: 'openai/' + binding.model };
  const command = { kind: 'start' as const, turn: { ...startCommand.turn, reads: binding.tools } };
  assert.ok((await f.claimAndPermit({ op: 'claim', turn: codex, request: { job, command } })).ok);
  const { placeholder } = f.grant()!;
  let reads = 0, sends = 0;
  const env = { ...mode, ENGINE: { idFromString: String, get: () => ({ engineEgress: f.egress }) },
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(f.deps.until),
    get NATIVE_ENGINE_CODEX_AUTH() { reads++; return JSON.stringify({ accessToken: 'fixture', accountId: 'fixture' }); } };
  if (reason === 'missing') Reflect.deleteProperty(env, 'NATIVE_ENGINE_CODEX_AUTH');
  const handler = engineOutbound({ now: Date.now, async fetch() { sends++; return Response.json({ models: [] }); } });
  const send = (request: Request) => handler(request, env, { containerId: owner, engine: 'codex' });
  const list = await send(new Request(base + 'codex/models?client_version=0.179.0', {
    headers: { ...headers, authorization: 'Bearer ' + placeholder },
  }));
  assert.deepEqual([f.grant()?.spent, f.grant()?.report], [0, undefined]);
  const post = await send(responses(placeholder));
  assert.deepEqual(f.grant()?.report, { seq: 1, state: 'unknown', responseId: '',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  assert.deepEqual([list.status, post.status, reads, sends, f.grant()?.spent], [520, 520, 0, 0, 1]);
});

test('a stored Codex grant from before the operator switch cannot authorize a list or model request', async t => {
  const f = setup(t);
  const job = { ...jobFor(), harness: 'codex', model: 'openai/' + binding.model };
  const command = { kind: 'start' as const, turn: { ...startCommand.turn, reads: binding.tools } };
  assert.ok((await f.claimAndPermit({ op: 'claim', turn: codex, request: { job, command } })).ok);
  const grant = f.grant()!;
  Reflect.deleteProperty(grant, 'codexOperator');
  assert.equal((await f.egress({ op: 'check', acceptsCodexOperator: true, placeholder: grant.placeholder })).allow, false);
  assert.equal((await f.egress({ op: 'spend', acceptsCodexOperator: true, placeholder: grant.placeholder, model: binding.model, seq: 1 })).allow, false);
  assert.equal(f.grant()?.spent, 0);
});
