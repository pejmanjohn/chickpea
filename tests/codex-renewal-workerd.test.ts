import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import type { RenewalStore } from './fixtures/codex/renewal-worker.ts';
// @ts-expect-error Executable helpers are JavaScript, shared with the verifiers.
import { reserveVerificationPort } from '../scripts/lib/verification-ports.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
type Snapshot = Awaited<ReturnType<RenewalStore['read']>>;
type Start = Awaited<ReturnType<RenewalStore['start']>>;

function answer(response: ServerResponse) {
  const claims = { exp: Math.floor(Date.now() / 1000) + 172800,
    'https://api.openai.com/auth': { chatgpt_account_id: 'fabricated_account' } };
  response.end(JSON.stringify({ refresh_token: 'fabricated_replacement',
    access_token: 'fabricated.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.unsigned' }));
}

async function probe(t: TestContext, hosted = false) {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-renewal-'));
  const port = await reserveVerificationPort();
  const issuerPort = await reserveVerificationPort();
  const origin = 'http://127.0.0.1:' + port;
  const config = join(dir, 'wrangler.json');
  const date = readFileSync(join(root, 'wrangler.jsonc'), 'utf8').match(/"compatibility_date"\s*:\s*"([^"]+)"/)?.[1];
  assert.ok(date);
  writeFileSync(config, JSON.stringify({
    name: 'chickpea-renewal', main: join(root, 'tests/fixtures/codex/renewal-worker.ts'),
    compatibility_date: date, compatibility_flags: ['nodejs_compat'], vars: { ISSUER_PORT: issuerPort, HOSTED: hosted },
    durable_objects: { bindings: [{ name: 'STORE', class_name: 'RenewalStore' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['RenewalStore'] }],
  }));

  let worker: ChildProcess | undefined;
  let output = '';
  // A private process group includes Wrangler's CLI child, esbuild and workerd.
  // Signal the entire group synchronously in the HTTP request callback.
  function kill() {
    if (worker?.pid && worker.exitCode === null && worker.signalCode === null) process.kill(-worker.pid, 'SIGKILL');
  }
  const posts: number[] = [];
  let onPost = (_response: ServerResponse) => {};
  const issuer = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/token') return response.writeHead(400).end();
    posts.push(Date.now());
    onPost(response);
    request.resume();
  });
  t.after(async () => {
    kill();
    issuer.closeAllConnections();
    issuer.close();
    if (worker && worker.exitCode === null && worker.signalCode === null) await once(worker, 'exit');
    rmSync(dir, { recursive: true, force: true });
  });
  issuer.listen(issuerPort, '127.0.0.1');
  await once(issuer, 'listening');

  async function boot() {
    t.signal.throwIfAborted();
    output = '';
    worker = spawn(join(root, 'node_modules/.bin/wrangler'), ['dev', '--local', '--config', config,
      '--persist-to', join(dir, 'state'), '--port', String(port), '--inspector-port', '0'], {
      cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true',
        CLOUDFLARE_CF_FETCH_ENABLED: 'false' },
    });
    worker.stdout!.on('data', chunk => { output += chunk; });
    worker.stderr!.on('data', chunk => { output += chunk; });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && worker.exitCode === null && worker.signalCode === null) {
      const response = await fetch(origin, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
      if (response && await response.text() === 'ready') return;
      await delay(100, undefined, { signal: t.signal });
    }
    throw new Error('Worker failed to start: ' + output);
  }
  await boot();

  let id = 0;
  async function call<T>(path: string, abort?: AbortController): Promise<T> {
    const response = await fetch(origin + '/' + path + '?id=' + id, { signal: abort?.signal ?? AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(await response.text() + output);
    if (!abort) return await response.json() as T;
    const reader = response.body!.getReader();
    abort.abort();
    await assert.rejects(reader.read(), { name: 'AbortError' });
    return JSON.parse(response.headers.get('x-start')!);
  }
  const read = () => call<Snapshot>('read');
  const start = (path = 'held') => call<Start>(path, path === 'abort' || path === 'drop' ? new AbortController() : undefined);
  async function seed() {
    id++;
    posts.length = 0;
    const before = await call<Snapshot>('seed');
    assert.equal(before.active.lease, undefined);
    assert.equal(before.active.lastAttempt, undefined);
    return before;
  }
  async function crash() {
    const before = await seed();
    const closed = once(worker!, 'close');
    onPost = kill;
    const sent = Date.now();
    await assert.rejects(start());
    assert.equal(posts.length, 1, output);
    assert.deepEqual(await closed, [null, 'SIGKILL']);
    onPost = answer;
    await boot();
    const after = await read();
    const { lastAttempt, lease: operation } = after.active;
    assert.ok(operation?.id);
    assert.ok(lastAttempt && lastAttempt >= sent && lastAttempt <= posts[0]!);
    assert.equal(operation.deadline, lastAttempt + 45_000);
    assert.equal(operation.generation, before.active.generation);
    assert.equal(operation.revision, before.active.revision);
    assert.deepEqual(after.revisions, []);
    assert.deepEqual(after.access, before.access);
    assert.deepEqual(after.refresh, before.refresh);
    t.diagnostic(JSON.stringify({ trial: id, postMs: posts[0]! - lastAttempt, recoveredMs: Date.now() - lastAttempt }));
    return { after, lastAttempt, operation };
  }
  return { seed, read, start, crash, posts, respond(fn: typeof onPost) { onPost = fn; } };
}

function rotated(before: Snapshot, after: Snapshot) {
  assert.ok(after.active.revision);
  assert.notEqual(after.active.revision, before.active.revision);
  assert.equal(after.active.generation, before.active.generation);
  assert.equal(after.active.lease, undefined);
  assert.deepEqual(after.revisions, [after.active.revision]);
  for (const name of ['access', 'refresh'] as const) {
    assert.equal(before[name].revision, before.active.revision);
    assert.equal(after[name].revision, after.active.revision);
    assert.notEqual(after[name].seal, before[name].seal);
  }
}

async function until(read: () => Promise<Snapshot>, ready: (state: Snapshot) => boolean) {
  const deadline = Date.now() + 5000;
  let state = await read();
  while (!ready(state) && Date.now() < deadline) {
    await delay(50);
    state = await read();
  }
  return state;
}

// The long gap is the longest a deployed attempt can outlive its start: the
// 45 s attempt bound less the 13 s a Slack start waits. Nothing touches the
// object meanwhile. 'abort' is the deployed shape, with the caller gone.
for (const [mode, gap] of [['held', 250], ['abort', 32_000], ['plain', 32_000], ['drop', 32_000]] as const) {
  test(`an issuer reply ${gap} ms after the claim gate in workerd: ${mode}`, { timeout: 90_000 }, async t => {
    const p = await probe(t);
    const before = await p.seed();
    let pending: ServerResponse | undefined;
    p.respond(response => { pending = response; });
    const result = await p.start(mode);
    assert.equal(result.decision, 'workspace');
    assert.equal(result.revision, before.active.revision);
    assert.ok(result.elapsed >= 950 && result.elapsed < 3000, 'wait for the gate and retain the claim');
    assert.ok(pending);
    await delay(gap, undefined, { signal: t.signal });
    const reply = Date.now();
    answer(pending);
    // Give the renewal time to commit without a new invocation keeping the object busy.
    await delay(250);
    const after = await until(p.read, state => !state.active.lease);
    t.diagnostic(JSON.stringify({ mode, gap, decision: result.decision, gateMs: result.elapsed, replyMs: reply - result.began,
      observedMs: Date.now() - result.began, posts: p.posts.length, changed: after.active.revision !== before.active.revision,
      cleared: !after.active.lease }));
    assert.equal(p.posts.length, 1);
    rotated(before, after);
  });
}

test('a kill at POST arrival preserves the elected operation in ten fresh objects', { timeout: 120_000 }, async t => {
  const p = await probe(t);
  for (let i = 0; i < 10; i++) await p.crash();
});

test('after a crash the record alone gates starts and allows one paced retry', { timeout: 120_000 }, async t => {
  const p = await probe(t);
  const { after, lastAttempt, operation } = await p.crash();
  const early = await p.start();
  assert.ok(early.began + early.elapsed < operation.deadline + 5000);
  assert.equal(early.decision, 'workspace');
  assert.equal(early.revision, after.active.revision);
  assert.equal(p.posts.length, 1);
  assert.deepEqual((await p.read()).active, after.active);
  // Exercise the pacing interval after the stranded operation's grace has ended.
  await delay(lastAttempt + 55_000 - Date.now(), undefined, { signal: t.signal });
  const paced = await p.start();
  assert.ok(paced.began >= operation.deadline + 5000 && paced.began < lastAttempt + 60_000);
  assert.equal(paced.decision, 'workspace');
  assert.equal(paced.revision, after.active.revision);
  assert.equal(p.posts.length, 1);
  await delay(lastAttempt + 65_000 - Date.now(), undefined, { signal: t.signal });
  const late = await p.start();
  const renewed = await p.read();
  t.diagnostic(JSON.stringify({ earlyMs: early.began - lastAttempt, waitedMs: early.elapsed,
    pacedMs: paced.began - lastAttempt, retryMs: late.began - lastAttempt, renewedMs: late.elapsed, posts: p.posts.length }));
  assert.ok(late.began >= lastAttempt + 60_000);
  assert.equal(p.posts.length, 2);
  assert.ok(p.posts[1]! >= late.began);
  assert.ok(renewed.active.lastAttempt! >= late.began);
  assert.equal(late.decision, 'workspace');
  assert.equal(late.revision, renewed.active.revision);
  rotated(after, renewed);
});

for (const hosted of [false, true]) test('32 overlapping starts in one workerd object share a single renewal, hosted=' + hosted,
  { timeout: 60_000 }, async t => {
  const p = await probe(t, hosted);
  const before = await p.seed();
  let pending: ServerResponse | undefined;
  p.respond(response => { pending = response; });
  const starts = Promise.all(Array.from({ length: 32 }, () => p.start('join')));
  const waiting = await until(p.read, state => state.starts === 32 && !!pending);
  assert.equal(waiting.starts, 32);
  assert.ok(waiting.active.lease);
  assert.ok(pending);
  answer(pending);
  const decisions = await starts;
  const after = await p.read();
  const revisions = new Set(decisions.map(result => result.revision));
  t.diagnostic(JSON.stringify({ starts: waiting.starts, posts: p.posts.length, revisions: after.revisions.length,
    longestMs: Math.max(...decisions.map(result => result.elapsed)) }));
  assert.equal(p.posts.length, 1);
  assert.ok(decisions.every(result => result.decision === 'workspace'));
  assert.deepEqual(revisions, new Set([after.active.revision]));
  rotated(before, after);
});
