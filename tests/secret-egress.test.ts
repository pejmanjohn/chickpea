/**
 * D3-3: the secret egress Worker. On Chickpea Cloud (and the Amber and Cobalt
 * lanes) the guarded MCP fetch's last hop is a service binding to an egress
 * script with telemetry off, so a URL that holds a secret in its path never
 * lands in the main Worker's fetch spans. Every check stays in the main
 * Worker; the egress only sends. Without the binding nothing changes.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMcpConnection } from '@flue/runtime';
import ts from 'typescript';

import { saveConnectionAccountSecret } from '../src/config/connector-secrets.ts';
import { McpBlockedUrlError } from '../src/config/mcp-errors.ts';
import { createMcpGuardedFetch, type McpGuardedFetchOptions } from '../src/config/mcp-url.ts';
import { resolveRuntimePlanMcpConnections } from '../src/config/profile-mcp.ts';
import { getConfigStore, getIdentityStore, getSettingsStore } from '../src/config/state-backend.ts';
import type { ConnectionAccountMcpPolicy } from '../src/config/types.ts';
import { createSecretEgressFetch } from '../src/secret-egress/client.ts';
import {
  SECRET_EGRESS_BINDING,
  SECRET_EGRESS_FAILURES,
  secretEgressFailureIn,
  secretEgressFailureMessage,
  type SecretEgressBinding,
  type SecretEgressInit,
  type SecretEgressSession,
} from '../src/secret-egress/contract.ts';
import { SecretEgressFailed, sendThroughEgress } from '../src/secret-egress/pipe.ts';
import { withEnv } from './helpers/env.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = 'https://mcp.example.com/';
const PATH_SECRET = 'srv_9f8e7d6c5b4a3f2e1d0c';
const PATH_URL = `https://mcp.example.com/s/${PATH_SECRET}/mcp`;

const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A SECRET_EGRESS binding as the main Worker sees it. Each call's arguments
 * are structured-cloned and each error is rebuilt from its name and message,
 * as a service binding does, so anything that can't cross one fails here too.
 */
function fakeEgress(answer: (url: string, init: SecretEgressInit) => Response | Promise<Response>) {
  const log = { opened: 0, disposed: 0, sent: [] as Array<{ url: string; init: SecretEgressInit }> };
  const binding: SecretEgressBinding = {
    async open() {
      log.opened += 1;
      const session: SecretEgressSession & Disposable = {
        async send(url, init) {
          const crossed = structuredClone({ url, init });
          log.sent.push(crossed);
          try {
            return await answer(crossed.url, crossed.init);
          } catch (error) {
            throw Object.assign(new Error((error as Error).message), { name: (error as Error).name });
          }
        },
        [Symbol.dispose]() { log.disposed += 1; },
      };
      return session;
    },
  };
  return { binding, log };
}

/** An upstream body that hands out chunks only when asked, and says when it was cancelled. */
function upstreamStream(chunks: string[]) {
  const state = { pulled: 0, cancelled: false as boolean | string };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[state.pulled++];
      if (chunk === undefined) return new Promise(() => undefined); // an open stream: waits for more
      controller.enqueue(new TextEncoder().encode(chunk));
    },
    cancel(reason) { state.cancelled = String(reason ?? true); },
  });
  return { stream, state };
}

function assertNoSecret(value: unknown, label: string): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const form of [PATH_URL, `/s/${PATH_SECRET}/mcp`, PATH_SECRET, encodeURIComponent(PATH_URL)]) {
    assert.ok(!text.includes(form), `${label} holds the secret URL: ${form}`);
  }
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return [error.name, error.message, String(error.stack), JSON.stringify(Object.entries(error)), errorText(error.cause)].join(' ');
}

// ---------------------------------------------------------------------------
// The pinned interface

/** Each method of a class in a source file, as `name(params): returns`. */
function classMethods(file: string, className: string): Record<string, { params: string[]; returns: string }> {
  const source = ts.createSourceFile(file, readFileSync(path.join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true);
  const found = source.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === className);
  assert.ok(found, `${file} declares ${className}`);
  return Object.fromEntries(found.members.filter(ts.isMethodDeclaration).map((method) => [
    method.name.getText(source),
    { params: method.parameters.map((param) => `${param.name.getText(source)}: ${param.type?.getText(source)}`), returns: method.type?.getText(source) ?? '' },
  ]));
}

// Defect caught: a method, field or failure renamed or dropped while an older main Worker still calls it, or Core declaring the binding.
test('the egress interface is the one contracts/secret-egress.json pins', () => {
  const contract = JSON.parse(readFileSync(path.join(ROOT, 'contracts/secret-egress.json'), 'utf8'));
  assert.equal(contract.binding, SECRET_EGRESS_BINDING);
  assert.deepEqual(classMethods('src/secret-egress/worker.ts', contract.entrypoint.class), contract.entrypoint.methods);
  assert.deepEqual(classMethods('src/secret-egress/worker.ts', contract.session.class), contract.session.methods);
  const worker = readFileSync(path.join(ROOT, 'src/secret-egress/worker.ts'), 'utf8');
  assert.match(worker, new RegExp(`export default class ${contract.entrypoint.class} extends WorkerEntrypoint`));

  const source = ts.createSourceFile('contract.ts', readFileSync(path.join(ROOT, 'src/secret-egress/contract.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
  const init = source.statements.find((node): node is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(node) && node.name.text === 'SecretEgressInit');
  assert.deepEqual(Object.fromEntries(init!.members.filter(ts.isPropertySignature).map((member) =>
    [`${member.name.getText(source)}${member.questionToken ? '?' : ''}`, member.type?.getText(source)])), contract.init);

  assert.deepEqual([...SECRET_EGRESS_FAILURES], contract.failures);
  for (const failure of SECRET_EGRESS_FAILURES) {
    const message = secretEgressFailureMessage(failure);
    assert.equal(message, contract.failureMessage.replace('<failure>', failure));
    assert.equal(secretEgressFailureIn(message), failure);
  }
  assert.equal(secretEgressFailureIn('egress_fetch_failed:nope'), 'other', 'a class a newer egress adds is still its own answer');
  assert.equal(secretEgressFailureIn(`fetch failed: ${PATH_URL}`), undefined);

  // Self-hosted Core keeps the direct fetch: its own config binds no egress.
  const wrangler = ts.parseConfigFileTextToJson('wrangler.jsonc', readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8')).config;
  assert.equal(wrangler.services, undefined);
  assert.ok(!JSON.stringify(wrangler).includes(SECRET_EGRESS_BINDING));
});

// ---------------------------------------------------------------------------
// The egress itself

// Defect caught: the egress following a redirect the guard must judge, changing the request, or refusing nothing.
test('the egress sends exactly the request it is given, never follows a redirect, and sends only https', async () => {
  const seen: Request[] = [];
  const upstream = (async (request: Request) => {
    seen.push(request);
    return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.net/' } });
  }) as typeof fetch;
  const body = new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"tools/list"}').buffer;
  const answer = await sendThroughEgress(PATH_URL, { method: 'POST', headers: [['content-type', 'application/json'], ['x-key', 'k']], body }, upstream);
  assert.equal(answer.status, 302, 'the redirect comes back to the guard');
  assert.equal(answer.headers.get('location'), 'https://elsewhere.example.net/');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, PATH_URL);
  assert.equal(seen[0]!.method, 'POST');
  assert.equal(seen[0]!.redirect, 'manual');
  assert.equal(seen[0]!.headers.get('x-key'), 'k');
  assert.equal(await seen[0]!.text(), '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');

  for (const [url, init, failure] of [
    ['http://mcp.example.com/s/x/mcp', { method: 'GET', headers: [] }, 'scheme'],
    ['https://mcp.example.com:99999/', { method: 'GET', headers: [] }, 'invalid'],
    [PATH_URL, { method: 'GET', headers: 'x' }, 'invalid'],
    [PATH_URL, { method: 'GET', headers: [['a']] }, 'invalid'],
    [PATH_URL, { method: 'GET', headers: [], body: 'text' }, 'invalid'],
    [42, { method: 'GET', headers: [] }, 'invalid'],
  ] as const) {
    await assert.rejects(sendThroughEgress(url, init, upstream), (error: unknown) => {
      assert.ok(error instanceof SecretEgressFailed);
      assert.equal(error.message, `egress_fetch_failed:${failure}`);
      return true;
    }, String(url));
  }
  assert.equal(seen.length, 1, 'nothing refused was sent');
});

// Defect caught: the runtime's message (which can name the URL) crossing the binding and titling a Workers Issue.
test('a thrown fetch failure leaves the egress as its class alone, never the URL, message or cause', async () => {
  for (const [thrown, failure] of [
    [new TypeError(`DNS lookup failed for ${PATH_URL}`), 'dns'],
    [new Error(`TLS handshake failed: ${PATH_URL}`), 'tls'],
    [new Error(`Request to ${PATH_URL} timed out`), 'timeout'],
    [Object.assign(new TypeError(`fetch failed: ${PATH_URL}`), { cause: new Error(PATH_URL), url: PATH_URL }), 'other'],
  ] as const) {
    const error = await sendThroughEgress(PATH_URL, { method: 'GET', headers: [] }, (async () => { throw thrown; }) as typeof fetch)
      .then(() => assert.fail('it failed'), (caught: unknown) => caught as Error);
    assert.equal(error.message, `egress_fetch_failed:${failure}`);
    assert.equal(error.cause, undefined);
    assert.deepEqual(Object.entries(error), [['name', 'SecretEgressFailed']], 'no own property but its fixed name');
    assertNoSecret(errorText(error), `the ${failure} failure`);
  }
});

// ---------------------------------------------------------------------------
// The main Worker's side

// Defect caught: a binding call per request (the 32-call limit), or a request changed on its way through.
test('one session carries a client\'s requests, and each arrives as it was sent', async () => {
  const egress = fakeEgress((url, init) => Response.json({ url, method: init.method }));
  const send = createSecretEgressFetch(egress.binding);
  for (let index = 0; index < 40; index += 1) {
    const response = await send(new Request(PATH_URL, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-n': String(index) }, body: `{"n":${index}}`,
    }));
    assert.deepEqual(await response.json(), { url: PATH_URL, method: 'POST' });
  }
  assert.equal(egress.log.opened, 1, 'one session for forty requests');
  assert.equal(egress.log.sent.length, 40);
  const last = egress.log.sent.at(-1)!;
  assert.equal(last.url, PATH_URL);
  assert.deepEqual(last.init.headers, [['content-type', 'application/json'], ['x-n', '39']]);
  assert.equal(new TextDecoder().decode(last.init.body), '{"n":39}');
  const get = await send(new Request(PATH_URL));
  await get.body?.cancel();
  assert.equal(egress.log.sent.at(-1)!.init.body, undefined, 'a GET carries no body');
});

// Defect caught: a session held forever, or a broken one handed out again.
test('a session closes once idle, and one that failed is never used again', async () => {
  const egress = fakeEgress(() => new Response('ok'));
  const send = createSecretEgressFetch(egress.binding, 5);
  await (await send(new Request(PATH_URL))).text();
  await (await send(new Request(PATH_URL))).text();
  assert.equal(egress.log.opened, 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(egress.log.disposed, 1, 'closed after it sat idle');
  await (await send(new Request(PATH_URL))).text();
  assert.equal(egress.log.opened, 2, 'the next request opens another');

  let broken = true;
  const flaky = fakeEgress(() => {
    if (broken) throw new Error(`RPC session disconnected while sending to ${PATH_URL}`);
    return new Response('ok');
  });
  const viaFlaky = createSecretEgressFetch(flaky.binding);
  const failure = await viaFlaky(new Request(PATH_URL)).then(() => assert.fail('it failed'), (error: unknown) => error as Error);
  assert.ok(failure instanceof TypeError, 'read as "no answer arrived", as fetch\'s own failure is');
  assert.equal(failure.message, 'egress_fetch_failed:unavailable');
  assertNoSecret(errorText(failure), 'the session failure');
  assert.equal(flaky.log.opened, 1, 'a session that broke mid-call is not retried: the request may have gone out');
  await nextTick();
  assert.equal(flaky.log.disposed, 1, 'the failed session is closed');
  broken = false;
  assert.equal(await (await viaFlaky(new Request(PATH_URL))).text(), 'ok');
  assert.equal(flaky.log.opened, 2, 'and a new one carries the next request');
});

// Defect caught: a guarded fetch kept for the isolate failing every second request, because workerd ends a session
// with the request that opened it (measured: evidence/D3-3/stub-lifetime).
test('a session from a request that has ended is replaced, and the request goes out once', async () => {
  const sent: number[] = [];
  let opened = 0;
  let disposeRefused = 0;
  const binding: SecretEgressBinding = {
    async open() {
      const session = ++opened;
      return {
        async send(url: string) {
          if (session === 1 && sent.length > 0) {
            throw new Error('Cannot perform I/O on behalf of a different request. I/O objects (such as streams, request/response bodies, and others) created in the context of one request handler cannot be accessed from a different request\'s handler. (I/O type: Client)');
          }
          sent.push(session);
          return new Response(`ok ${url === PATH_URL}`);
        },
        [Symbol.dispose]() {
          if (session === 1) { disposeRefused += 1; throw new Error('Cannot perform I/O on behalf of a different request.'); }
        },
      } as SecretEgressSession & Disposable;
    },
  };
  const send = createSecretEgressFetch(binding);
  assert.equal(await (await send(new Request(PATH_URL))).text(), 'ok true');
  assert.equal(await (await send(new Request(PATH_URL))).text(), 'ok true', 'the later request works');
  assert.deepEqual(sent, [1, 2], 'each request went out once, the later one on a new session');
  assert.equal(opened, 2);
  await nextTick();
  assert.equal(disposeRefused, 1, 'the ended session was let go, and its refusal to close went nowhere');
  assert.equal(await (await send(new Request(PATH_URL))).text(), 'ok true');
  assert.deepEqual(sent, [1, 2, 2], 'and the new session carries what follows');
});

// Defect caught: a request its caller gave up on sent anyway by the retry, on a session nothing then releases.
test('a request aborted before the ended session refuses it is not sent on a new one', async () => {
  const sent: number[] = [];
  let opened = 0;
  let refuse: (() => void) | undefined;
  const binding: SecretEgressBinding = {
    async open() {
      const session = ++opened;
      return {
        send() {
          if (session > 1 || sent.length === 0) {
            sent.push(session);
            return Promise.resolve(new Response('ok'));
          }
          return new Promise<Response>((_resolve, reject) => {
            refuse = () => reject(new Error('Cannot perform I/O on behalf of a different request. (I/O type: Client)'));
          });
        },
      };
    },
  };
  const send = createSecretEgressFetch(binding);
  assert.equal(await (await send(new Request(PATH_URL))).text(), 'ok');
  const controller = new AbortController();
  const aborted = send(new Request(PATH_URL, { signal: controller.signal }));
  await nextTick();
  controller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  refuse?.();
  await nextTick();
  assert.deepEqual(sent, [1], 'nothing went out for the aborted request');
  assert.equal(opened, 1);
});

// Defect caught: the egress's own failure class lost, or anything beyond it passed on.
test('the egress\'s failure arrives as its fixed message alone, and keeps the session', async () => {
  const egress = fakeEgress((url, init) => sendThroughEgress(url, init, (async () => {
    throw new TypeError(`getaddrinfo ENOTFOUND: DNS lookup for ${PATH_URL}`);
  }) as typeof fetch));
  const send = createSecretEgressFetch(egress.binding);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const error = await send(new Request(PATH_URL)).then(() => assert.fail('it failed'), (caught: unknown) => caught as Error);
    assert.ok(error instanceof TypeError);
    assert.equal(error.message, 'egress_fetch_failed:dns');
    assert.equal(error.cause, undefined);
    assertNoSecret(errorText(error), 'the failure');
  }
  assert.equal(egress.log.opened, 1, 'an upstream failure is not the session\'s');
});

// Defect caught: a class a newer egress adds read as a dead session, or a session whose stream broke handed out again.
test('a failure class this Worker does not know keeps the session, and a body that breaks drops it', async () => {
  const newer = fakeEgress(() => { throw new Error('egress_fetch_failed:ratelimited'); });
  const viaNewer = createSecretEgressFetch(newer.binding);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(viaNewer(new Request(PATH_URL)), { name: 'TypeError', message: 'egress_fetch_failed:other' });
  }
  assert.equal(newer.log.opened, 1, 'the egress answered, so its session stands');

  let breakBody = true;
  const egress = fakeEgress(() => breakBody
    ? new Response(new ReadableStream({ pull() { throw new Error(`session lost while reading ${PATH_URL}`); } }))
    : new Response('ok'));
  const send = createSecretEgressFetch(egress.binding);
  const broken = await (await send(new Request(PATH_URL))).text().then(() => assert.fail('it failed'), (error: unknown) => error as Error);
  assert.equal(broken.message, 'egress_fetch_failed:other');
  assertNoSecret(errorText(broken), 'the body failure');
  breakBody = false;
  assert.equal(await (await send(new Request(PATH_URL))).text(), 'ok');
  assert.equal(egress.log.opened, 2, 'the next request opened another session');
});

// Defect caught: a stream buffered until it ends, or one the client drops left running upstream.
test('an event stream streams, and cancelling it ends the upstream request', async () => {
  const upstream = upstreamStream(['event: endpoint\ndata: /messages?session=1\n\n', 'event: message\ndata: {}\n\n']);
  const egress = fakeEgress(() => new Response(upstream.stream, { headers: { 'content-type': 'text/event-stream' } }));
  const send = createSecretEgressFetch(egress.binding, 5);
  const response = await send(new Request(PATH_URL, { headers: { accept: 'text/event-stream' } }));
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), 'event: endpoint\ndata: /messages?session=1\n\n', 'the first event arrives while the stream is open');
  const second = await reader.read();
  assert.match(new TextDecoder().decode(second.value), /^event: message/);
  await reader.cancel('client closed');
  assert.equal(upstream.state.cancelled, 'client closed', 'the upstream request ended');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(egress.log.disposed, 1, 'the session closes once the stream is gone');
});

// Defect caught: the request's AbortSignal, which can't cross the binding, ignored, so an aborted stream runs on upstream.
test('an abort ends the request: before the answer it stops the wait, and mid-stream it ends the body upstream', async () => {
  const live = upstreamStream(['data: one\n\n']);
  const egress = fakeEgress(() => new Response(live.stream));
  const send = createSecretEgressFetch(egress.binding);
  const controller = new AbortController();
  const response = await send(new Request(PATH_URL, { signal: controller.signal }));
  const reader = response.body!.getReader();
  await reader.read();
  const pending = reader.read();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await nextTick();
  assert.ok(live.state.cancelled, 'the upstream body was cancelled');

  let answer!: (response: Response) => void;
  const late = upstreamStream([]);
  const slow = fakeEgress(() => new Promise<Response>((resolve) => { answer = resolve; }));
  const viaSlow = createSecretEgressFetch(slow.binding);
  const waiting = new AbortController();
  const request = viaSlow(new Request(PATH_URL, { signal: waiting.signal }));
  await nextTick();
  waiting.abort(new DOMException('gave up', 'TimeoutError'));
  await assert.rejects(request, { name: 'TimeoutError' });
  answer(new Response(late.stream));
  await nextTick();
  await nextTick();
  assert.ok(late.state.cancelled, 'the answer that came after the abort was cancelled');

  const already = new AbortController();
  already.abort();
  await assert.rejects(viaSlow(new Request(PATH_URL, { signal: already.signal })), { name: 'AbortError' });
});

// ---------------------------------------------------------------------------
// The guarded fetch's last hop

// Defect caught: the binding bypassed, or the guard's checks moved into (or skipped for) the egress.
test('with the binding, the guarded fetch never fetches itself, and still judges the origin and every redirect', async (t) => {
  const direct = t.mock.method(globalThis, 'fetch', async () => { throw new Error('the main Worker fetched directly'); });
  const hops: Record<string, Response> = {
    [PATH_URL]: new Response(null, { status: 307, headers: { location: '/s/next/mcp' } }),
    'https://mcp.example.com/s/next/mcp': new Response(null, { status: 302, headers: { location: 'https://evil.example.net/' } }),
  };
  const egress = fakeEgress((url) => hops[url] ?? new Response('missing', { status: 404 }));
  const guarded = createMcpGuardedFetch({ cloudflare: true, secretEgress: egress.binding, allowedOrigin: PUBLIC });
  await assert.rejects(guarded(PATH_URL, { method: 'POST', body: '{}' }), (error: unknown) => {
    assert.ok(error instanceof McpBlockedUrlError);
    assert.match(error.message, /Cross-origin redirects/);
    return true;
  });
  assert.deepEqual(egress.log.sent.map(({ url }) => url), [PATH_URL, 'https://mcp.example.com/s/next/mcp'], 'the same-origin hop was followed, the other refused unsent');
  assert.equal(egress.log.sent[1]!.init.method, 'POST', 'a 307 keeps its method');
  await assert.rejects(guarded('https://other.example.com/mcp'), McpBlockedUrlError, 'the origin pin holds');
  await assert.rejects(guarded('http://mcp.example.com/mcp'), McpBlockedUrlError);
  assert.equal(egress.log.sent.length, 2, 'nothing refused reached the egress');
  assert.equal(egress.log.opened, 1, 'one session for the guarded fetch\'s requests');
  assert.equal(direct.mock.callCount(), 0);
});

// Defect caught: a deployment without the binding (self-hosted Core) changing how its requests leave.
test('without the binding, the global fetch gets exactly the request it got before', async (t) => {
  const reference: Request[] = [];
  const before = createMcpGuardedFetch({
    cloudflare: true, allowedOrigin: PUBLIC,
    fetch: (async (request: Request) => { reference.push(request); return new Response('ok'); }) as typeof fetch,
  });
  await before(PATH_URL, { method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body: '{"id":1}' });

  const direct: unknown[][] = [];
  t.mock.method(globalThis, 'fetch', async (...args: unknown[]) => { direct.push(args); return new Response('ok'); });
  for (const options of [{}, { secretEgress: null }] satisfies McpGuardedFetchOptions[]) {
    direct.length = 0;
    const after = createMcpGuardedFetch({ ...options, cloudflare: true, allowedOrigin: PUBLIC });
    assert.equal(await (await after(PATH_URL, {
      method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body: '{"id":1}',
    })).text(), 'ok');
    assert.equal(direct.length, 1);
    assert.equal(direct[0]!.length, 1, 'one argument, as before');
    const [sent] = direct[0] as [Request];
    const [expected] = reference;
    assert.ok(sent instanceof Request);
    assert.equal(sent.url, expected!.url);
    assert.equal(sent.method, expected!.method);
    assert.equal(sent.redirect, expected!.redirect);
    assert.deepEqual([...sent.headers], [...expected!.headers]);
    assert.equal(await sent.clone().text(), await expected!.clone().text());
  }
});

// ---------------------------------------------------------------------------
// A server whose URL is its secret (U6b-5), end to end

async function withServerUrlTurn(
  t: TestContext,
  createGuardedFetch: (options?: McpGuardedFetchOptions) => typeof fetch,
  run: (definition: () => ReturnType<typeof resolveRuntimePlanMcpConnections>[number]) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'd3-3-egress-'));
  try {
    await withEnv({ SLACK_STATE_DB_PATH: join(directory, 'state.db'), CHICKPEA_AUTH_DB_PATH: join(directory, 'auth.db') }, async () => {
      const config = getConfigStore();
      const identity = getIdentityStore();
      const policy: ConnectionAccountMcpPolicy = {
        kind: 'mcp', url: PUBLIC, transport: 'streamable-http', authMode: 'bearer', headerNames: [],
        keySending: { kind: 'server_url' }, discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
      };
      const account = { id: 'connection_url', secretRefId: 'connection_url', workspaceId: 'T_URL', providerId: 'url', label: 'URL MCP', ownerKind: 'team', lifecycle: 'ready', policy };
      const binding = { agentId: 'agent_url', connectionAccountId: account.id, providerId: 'url', enabled: true, allowedCapabilities: [] };
      t.mock.method(identity, 'getOrganization', async () => ({ id: 'org', slackTeamId: 'T_URL' }) as never);
      t.mock.method(identity, 'getMembership', async () => ({ id: 'member', userId: 'user', organizationId: 'org', status: 'active' }) as never);
      t.mock.method(identity, 'getMembershipAccessOverlay', async () => null as never);
      t.mock.method(identity, 'getUser', async () => ({ id: 'user', slackTeamId: 'T_URL', slackUserId: 'U_URL' }) as never);
      t.mock.method(identity, 'resolveSlackIdentity', async () => ({ user: { id: 'user' }, membership: { id: 'member' }, binding: { membershipId: 'member' } }) as never);
      t.mock.method(config, 'listConnectionAccounts', async () => [account] as never);
      t.mock.method(config, 'listAgentConnectionBindings', async () => [binding] as never);
      await saveConnectionAccountSecret(account as never, PATH_URL, undefined, getSettingsStore(), 'system');
      await run(() => resolveRuntimePlanMcpConnections('agent_url', [{
        id: account.id, url: PUBLIC, transport: 'streamable-http', authMode: 'bearer', headerNames: [], allowedTools: ['search'], optional: true,
      }], undefined, { workspaceId: 'T_URL', actorMembershipId: 'member' }, {
        onCredentialRejected: async () => undefined,
        createGuardedFetch,
      })[0]!);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** A Streamable HTTP MCP server, as the egress reaches it. */
async function mcpAnswer(init: SecretEgressInit): Promise<Response> {
  const rpc = init.method === 'POST' ? JSON.parse(new TextDecoder().decode(init.body)) as { id?: number; method?: string } : undefined;
  if (!rpc) return new Response(null, { status: 405 });
  if (rpc.id === undefined) return new Response(null, { status: 202 });
  const result = rpc.method === 'initialize'
    ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } }
    : rpc.method === 'tools/list' ? { tools: [{ name: 'search', inputSchema: { type: 'object' } }] } : {};
  return Response.json({ jsonrpc: '2.0', id: rpc.id, result });
}

function captureLogs(t: TestContext): unknown[] {
  const lines: unknown[] = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    t.mock.method(console, level, (...args: unknown[]) => { lines.push(args.map((arg) => arg instanceof Error ? errorText(arg) : arg)); });
  }
  return lines;
}

// Defect caught: a secret server URL leaving through the main Worker's own fetch, where its span records the path.
test('a turn on a secret-URL server sends every request through the egress, and the main Worker never fetches it', async (t) => {
  const direct = t.mock.method(globalThis, 'fetch', async () => { throw new Error('the main Worker fetched directly'); });
  const logs = captureLogs(t);
  const egress = fakeEgress((_url, init) => mcpAnswer(init));
  await withServerUrlTurn(t, (options) => createMcpGuardedFetch({ ...options, cloudflare: true, secretEgress: egress.binding }), async (definition) => {
    const resolved = definition();
    assert.equal(String(resolved.url), PUBLIC, 'the client is given the public URL');
    const connection = await createMcpConnection(resolved);
    await connection.close();
  });
  assert.ok(egress.log.sent.length >= 2, 'the transport connected and listed');
  for (const { url, init } of egress.log.sent) {
    assert.equal(url, PATH_URL, 'every request went to the secret URL, through the egress');
    assert.ok(!init.headers.some(([name]) => name === 'authorization'), 'and the URL went in no header');
  }
  assert.equal(direct.mock.callCount(), 0, 'the main Worker fetched nothing itself');
  assertNoSecret(logs, 'the main Worker\'s logs');
});

// Defect caught: the URL in a failed request's error, which reaches the turn's result, its logs and a Workers Issue title.
test('a failing secret-URL server surfaces only the fixed error, in the turn\'s result and its logs', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('the main Worker fetched directly'); });
  const logs = captureLogs(t);
  const egress = fakeEgress((url, init) => sendThroughEgress(url, init, (async (request: Request) => {
    throw new TypeError(`Network connection lost: ${request.url}`);
  }) as typeof fetch));
  let refused: unknown;
  await withServerUrlTurn(t, (options) => createMcpGuardedFetch({ ...options, cloudflare: true, secretEgress: egress.binding }), async (definition) => {
    refused = await createMcpConnection(definition()).then(() => assert.fail('the server never answered'), (error: unknown) => error);
  });
  assert.ok(egress.log.sent.length >= 1, 'the request reached the egress');
  assert.match(errorText(refused), /egress_fetch_failed:other/);
  assertNoSecret(errorText(refused), 'the turn\'s error');
  assertNoSecret(logs, 'the main Worker\'s logs');
});
