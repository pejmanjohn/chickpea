/**
 * A server that speaks only MCP 2026-07-28 refuses the initialize of
 * Chickpea's 2025-era client with HTTP 400 and JSON-RPC error -32022. Every
 * door must say that, not "Check the URL" or "not an MCP server". The server
 * here is the official server SDK in strict mode, on the gauntlet target.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createGauntletTarget } from '../qa/connection-gauntlet/target/app.ts';
import { mcpDebugText, mcpProtocolTooNew, readMcpHttpAnswer, safeMcpFailureText } from '../src/config/mcp-errors.ts';
import { discoverMcpTools } from '../src/config/mcp-test.ts';
import { createMcpGuardedFetch, type McpGuardedFetchOptions } from '../src/config/mcp-url.ts';
import { checkConnection } from '../src/connections/connection-check.ts';
import { mcpFailureReason } from '../src/connections/connection-reason.ts';
import { inspectConnectionUrl } from '../src/connections/inspect.ts';

const ORIGIN = 'https://gauntlet.too-new.example';
const HOST = new URL(ORIGIN).host;
const URL_ = `${ORIGIN}/mcp/modern-only`;
const SENTENCE = 'This server speaks only a newer MCP version that Chickpea can\'t use yet.';

/** Core's MCP guard on its Workers lane, with the gauntlet target answering in process. */
function targetNetwork() {
  const target = createGauntletTarget();
  const seen: string[] = [];
  const platform = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push(`${request.method} ${new URL(request.url).pathname}`);
    if (new URL(request.url).origin !== ORIGIN) throw new TypeError('fetch failed: no network outside the target');
    return target.app.fetch(request);
  }) as typeof fetch;
  const createGuardedFetch = (options: McpGuardedFetchOptions) =>
    createMcpGuardedFetch({ ...options, cloudflare: true, fetch: platform });
  return { createGuardedFetch, seen };
}

async function discoveryError(): Promise<unknown> {
  const { createGuardedFetch } = targetNetwork();
  const error = await discoverMcpTools(
    { id: 'modern', url: URL_, transport: 'streamable-http', headers: {} }, undefined, createGuardedFetch,
  ).then(() => undefined, (failure: unknown) => failure);
  assert.ok(error, 'discovery of a 2026-07-28-only server fails');
  return error;
}

test('discovery of a 2026-07-28-only server says it speaks a newer MCP version, with the next step', async () => {
  const error = await discoveryError();
  assert.equal(mcpProtocolTooNew(error), true);
  // The client still read the answer whose code Chickpea read from a copy.
  assert.match((error as Error).message, /-32022/);
  assert.equal(safeMcpFailureText(error), SENTENCE);
  const reason = mcpFailureReason(error, { host: HOST, sentCredential: false });
  assert.deepEqual(reason, {
    code: 'mcp_protocol_too_new',
    summary: `${HOST} speaks only a newer MCP version that Chickpea can't use yet.`,
    evidence: { host: HOST, status: 400 },
    nextStep: `${HOST} refused the MCP version Chickpea speaks because it speaks only a newer one. Tell the person Chickpea can't connect to this server yet. If the service's docs list an older MCP endpoint, suggest that one instead. A different key or sign-in won't help.`,
  });
  // The operator line names the protocol code and never the server's words.
  assert.equal(mcpDebugText(error), 'mcp_connection_failed: unsupported protocol version (MCP error -32022)');
});

test('a connection check against it, as Admin and the setup page run one, carries the same reason', async () => {
  const { createGuardedFetch } = targetNetwork();
  const check = await checkConnection(
    { kind: 'mcp', server: { id: 'modern', url: URL_, transport: 'streamable-http', headers: {} } },
    { discoverMcp: (server) => discoverMcpTools(server, undefined, createGuardedFetch) },
  );
  assert.ok(check.kind === 'inconclusive', check.kind);
  assert.equal(check.detail, SENTENCE);
  assert.equal(check.reason.summary, `${HOST} speaks only a newer MCP version that Chickpea can't use yet.`);
});

test('inspect_connection finds an MCP server that speaks only a newer version, not something that isn\'t MCP', async () => {
  const { createGuardedFetch, seen } = targetNetwork();
  const result = await inspectConnectionUrl(URL_, { createGuardedFetch });
  assert.equal(result.kind, 'mcp');
  assert.deepEqual(result.mcp, { transport: 'streamable-http', tools: [] });
  assert.equal(result.auth.plan, 'unknown');
  assert.doesNotMatch(result.auth.evidence.join(' '), /not an MCP server/);
  assert.match(result.auth.evidence.join(' '), /speaks only a newer MCP version/);
  assert.deepEqual(result.problems.map(({ code, summary }) => ({ code, summary })), [{
    code: 'mcp_protocol_too_new', summary: `${HOST} speaks only a newer MCP version that Chickpea can't use yet.`,
  }]);
  assert.match(result.problems[0]!.nextStep, /older MCP endpoint/);
  assert.equal(result.suggested, undefined, 'nothing Chickpea offers today connects it');
  // Its refusal settles it: no SSE stream and no plain GET follow.
  assert.deepEqual(seen, ['POST /mcp/modern-only']);
});

test('a 400 with any other JSON-RPC error, or with no JSON, reads as before', async () => {
  for (const body of [
    JSON.stringify({ jsonrpc: '2.0', id: 0, error: { code: -32600, message: 'Invalid Request' } }),
    'Bad request',
  ]) {
    const response = new Response(body, {
      status: 400, headers: { 'content-type': body.startsWith('{') ? 'application/json' : 'text/plain' },
    });
    const answer = await readMcpHttpAnswer(response);
    assert.equal(await response.text(), body, 'the client still reads the whole answer');
    assert.equal(answer.rpcErrorCode, body.startsWith('{') ? -32600 : undefined);
    const error = await discoverMcpTools(
      { id: 'plain', url: `${ORIGIN}/mcp`, transport: 'streamable-http', headers: {} }, undefined,
      (options) => createMcpGuardedFetch({ ...options, cloudflare: true, fetch: async () => new Response(body, {
        status: 400, headers: { 'content-type': body.startsWith('{') ? 'application/json' : 'text/plain' },
      }) }),
    ).then(() => undefined, (failure: unknown) => failure);
    assert.equal(mcpProtocolTooNew(error), false);
    assert.equal(safeMcpFailureText(error), 'Could not connect to this MCP server. Check the URL.');
  }
});

test('a 400 JSON answer longer than the bound, or one that stalls, never holds the answer back', async () => {
  const within = <T>(work: Promise<T>) => Promise.race([
    work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the answer was held back')), 2_000).unref()),
  ]);
  const json = { status: 400, headers: { 'content-type': 'application/json' } };
  // One chunk past the bound: the copy stops, and the client still reads all of it.
  const long = JSON.stringify({ jsonrpc: '2.0', id: 0, error: { code: -32600, message: 'x'.repeat(20_000) } });
  const response = new Response(long, json);
  assert.equal((await within(readMcpHttpAnswer(response))).status, 400);
  assert.equal(await response.text(), long);
  // Many chunks past the bound, never ending: only the first few are read.
  let chunks = 0;
  const endless = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      chunks += 1;
      controller.enqueue(new TextEncoder().encode(' '.repeat(1_024)));
    },
  }), json);
  assert.deepEqual(await within(readMcpHttpAnswer(endless)), { status: 400 });
  assert.ok(chunks < 16, `read ${chunks} chunks`);
  await endless.body!.cancel();
  // Discovery of such a server fails as before, not on a timeout.
  const error = await within(discoverMcpTools(
    { id: 'long', url: `${ORIGIN}/mcp`, transport: 'streamable-http', headers: {} }, undefined,
    (options) => createMcpGuardedFetch({ ...options, cloudflare: true, fetch: async () => new Response(long, json) }),
  ).then(() => undefined, (failure: unknown) => failure));
  assert.equal(safeMcpFailureText(error), 'Could not connect to this MCP server. Check the URL.');
});

test('the version error as a JSON-RPC error the client threw reads the same', () => {
  const error = Object.assign(new Error('MCP error -32022: Unsupported protocol version'), { name: 'McpError', code: -32022 });
  assert.equal(safeMcpFailureText(error), SENTENCE);
  assert.match(mcpFailureReason(error, { host: HOST }).summary, /speaks only a newer MCP version/);
  const other = Object.assign(new Error('MCP error -32603: Internal'), { name: 'McpError', code: -32603 });
  assert.equal(mcpProtocolTooNew(other), false);
});
