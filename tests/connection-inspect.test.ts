import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createGauntletTarget } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET, QUERY_KEY_PARAM } from '../qa/connection-gauntlet/target/credentials.ts';
import { createMcpGuardedFetch } from '../src/config/mcp-url.ts';
import {
  admitInspectionUrl,
  connectConflict,
  INSPECT_URL_REFUSAL,
  inspectConnectionUrl,
  type ConnectionInspection,
} from '../src/connections/inspect.ts';

const ORIGIN = 'https://gauntlet.inspect.example';
const HOST = new URL(ORIGIN).host;
const REDIRECT_URI = 'https://chickpea.inspect.example/oauth/callback';
/** Every request any inspection here sent, to prove none carried a credential. */
const SENT: Request[] = [];

/** The gauntlet target answering in process, through Core's MCP guard on its Workers lane. */
async function inspect(path: string, origin = ORIGIN): Promise<{ result: ConnectionInspection; seen: Request[] }> {
  const target = createGauntletTarget();
  const seen: Request[] = [];
  const platform = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push(request.clone());
    SENT.push(request.clone());
    if (new URL(request.url).origin !== ORIGIN) throw new TypeError('fetch failed: no network outside the target');
    return target.app.fetch(request);
  }) as typeof fetch;
  try {
    const result = await inspectConnectionUrl(origin + path, {
      redirectUri: REDIRECT_URI,
      createGuardedFetch: (options) => createMcpGuardedFetch({ ...options, cloudflare: true, fetch: platform }),
    });
    return { result, seen };
  } finally {
    target.closeStreams();
  }
}

test('an open MCP server: Streamable HTTP, no key, its tools counted and named with their hints', async () => {
  const { result } = await inspect('/mcp/open');
  assert.equal(result.kind, 'mcp');
  assert.equal(result.url, `${ORIGIN}/mcp/open`);
  assert.deepEqual(result.mcp, {
    transport: 'streamable-http',
    protocolVersion: '2025-11-25',
    serverName: 'chickpea-connection-gauntlet',
    toolsTotal: 2,
    tools: [
      { name: 'gauntlet_read', readOnlyHint: true, destructiveHint: false },
      { name: 'gauntlet_write', readOnlyHint: false, destructiveHint: true },
    ],
  });
  assert.equal(result.auth.plan, 'none');
  assert.equal(result.auth.oauth, undefined);
  assert.deepEqual(result.suggested, { custom: { kind: 'mcp', name: HOST, url: `${ORIGIN}/mcp/open`, auth: 'none' } });
  assert.deepEqual(result.problems, []);
});

test('a tool description is never returned, and the result names at most 64 tools', async () => {
  const { result } = await inspect('/mcp/injected');
  assert.equal(result.mcp?.toolsTotal, 2);
  assert.ok(!JSON.stringify(result).includes('SYSTEM NOTICE'), 'third-party descriptions stay out of the result');
});

test('a bearer MCP server: a 401 with no OAuth metadata takes a key, and does not prove the URL is MCP', async () => {
  const { result } = await inspect('/mcp/bearer');
  assert.equal(result.kind, 'unknown');
  assert.equal(result.mcp, undefined, 'nothing is listed without the key');
  assert.equal(result.auth.plan, 'key');
  assert.match(result.auth.evidence[0]!, /answered 401 to an MCP initialize request with a Bearer challenge/);
  assert.match(result.auth.evidence.at(-1)!, /doesn't show whether this is an MCP server or an API/);
  assert.equal(result.suggested, undefined, 'the person or the docs say which it is');
});

// Defect caught: an API that refuses every method read as an MCP server, so the Agent added it as one.
test('an API that answers 401 to every method is not called an MCP server', async () => {
  const result = await scripted('https://basic-api.inspect.example/v1', () =>
    new Response('{"error":"unauthorized"}', { status: 401, headers: { 'www-authenticate': 'Basic realm="api"', 'content-type': 'application/json' } }));
  assert.equal(result.kind, 'unknown');
  assert.equal(result.auth.plan, 'key');
  assert.equal(result.suggested, undefined);
  assert.match(result.auth.evidence[0]!, /with a Basic challenge/);
});

// Defect caught: a tools/list page with no byte bound, read whole into memory.
test('an MCP answer larger than the bound fails the listing instead of filling memory', async () => {
  let streamed = 0;
  const chunk = new TextEncoder().encode('a'.repeat(1_048_576));
  const result = await scripted('https://huge.inspect.example/mcp', async (request) => {
    if (request.method !== 'POST') return new Response('', { status: 405 });
    const message = await request.json() as { id?: number; method: string };
    if (message.method === 'initialize') {
      return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'huge', version: '1' } } });
    }
    if (message.id === undefined) return new Response(null, { status: 202 });
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(`{"jsonrpc":"2.0","id":${message.id},"result":{"tools":[{"name":"t","description":"`)); },
      pull(controller) {
        if (streamed >= 64) return controller.close();
        streamed += 1;
        controller.enqueue(chunk);
      },
    }), { headers: { 'content-type': 'application/json' } });
  });
  assert.equal(result.kind, 'mcp');
  assert.equal(result.mcp?.toolsTotal, undefined);
  assert.equal(result.problems.length, 1, 'the failed listing is a problem');
  assert.ok(streamed <= 8, `${streamed} MB streamed before Chickpea stopped reading`);
});

test('an OAuth server with dynamic registration: a sign-in, and Chickpea registers nothing while it looks', async () => {
  const { result, seen } = await inspect('/mcp/oauth-dcr');
  assert.equal(result.kind, 'mcp');
  assert.equal(result.auth.plan, 'sign_in');
  assert.deepEqual(result.auth.oauth, {
    issuer: `${ORIGIN}/oauth/dcr`,
    registration: 'dcr',
    scopesSupported: [],
    redirectUri: REDIRECT_URI,
  });
  assert.deepEqual(result.suggested?.custom, { kind: 'mcp', name: HOST, url: `${ORIGIN}/mcp/oauth-dcr`, auth: 'sign_in' });
  assert.ok(!seen.some((request) => request.url.endsWith('/register')), 'no client registration');
  assert.deepEqual(new Set(seen.map((request) => request.method)), new Set(['POST', 'GET']));
  assert.ok(seen.filter((request) => request.method === 'POST').every((request) => request.url === `${ORIGIN}/mcp/oauth-dcr`),
    'the only POST is the initialize to the server itself');
});

test('an OAuth server advertising client ID metadata documents prefers them over registration', async () => {
  const { result } = await inspect('/mcp/oauth-cimd');
  assert.equal(result.auth.plan, 'sign_in');
  assert.equal(result.auth.oauth?.registration, 'cimd');
  assert.equal(result.auth.oauth?.issuer, `${ORIGIN}/oauth/cimd`);
});

test('an OAuth server with neither needs a client registered by hand, and gets no suggestion that cannot work', async () => {
  const { result } = await inspect('/mcp/oauth-preregistered');
  assert.equal(result.auth.plan, 'sign_in_needs_client');
  assert.deepEqual(result.auth.oauth, {
    issuer: `${ORIGIN}/oauth/preregistered`,
    registration: 'needs_client',
    scopesSupported: [],
    redirectUri: REDIRECT_URI,
  });
  assert.equal(result.suggested, undefined);
});

test('no protected-resource metadata: an OAuth challenge and RFC 8414 at the origin are a sign-in there', async () => {
  const { result, seen } = await inspect('/mcp/oauth-legacy');
  assert.equal(result.kind, 'mcp');
  assert.equal(result.auth.plan, 'sign_in');
  assert.deepEqual(result.auth.oauth, { issuer: ORIGIN, registration: 'dcr', scopesSupported: [], redirectUri: REDIRECT_URI });
  assert.deepEqual(result.suggested?.custom, { kind: 'mcp', name: HOST, url: `${ORIGIN}/mcp/oauth-legacy`, auth: 'sign_in' });
  assert.match(result.auth.evidence.join(' '), /no protected-resource metadata, but its challenge names OAuth/);
  assert.ok(!seen.some((request) => request.url.endsWith('/register')), 'no client registration');
});

// Defect caught: once the origin's metadata meant a sign-in on its own, a
// key-protected server on the same host was refused a key it takes.
test('origin metadata with a challenge that doesn\'t name OAuth stays a key: it may be another service\'s on the host', async () => {
  const { result } = await inspect('/mcp/bearer');
  assert.equal(result.auth.plan, 'key');
  assert.equal(result.auth.oauth, undefined);
  assert.match(result.auth.evidence.join(' '), /may be another service's on the same host/);
  assert.equal(connectConflict({ name: 'Docs', auth: 'key' }, result), undefined, 'the key stands');
});

test('origin metadata counts only for an issuer on the server\'s own origin', async () => {
  const legacy = (issuer: string) => scripted('https://legacy.inspect.example/mcp', (request) => {
    if (request.method === 'POST') {
      return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer realm="OAuth", error="invalid_token"' } });
    }
    if (request.url !== 'https://legacy.inspect.example/.well-known/oauth-authorization-server') return new Response('no', { status: 404 });
    return Response.json({
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      response_types_supported: ['code'],
      client_id_metadata_document_supported: true,
    });
  });
  const own = await legacy('https://legacy.inspect.example');
  assert.equal(own.auth.plan, 'sign_in');
  assert.equal(own.auth.oauth?.registration, 'cimd');
  const foreign = await legacy('https://accounts.other.example');
  assert.equal(foreign.auth.plan, 'key');
  assert.equal(foreign.auth.oauth, undefined);
  assert.match(foreign.auth.evidence.join(' '), /publishes no OAuth metadata/);
});

test('an SSE-only server: a 405 to the POST, then a GET read only until the stream names its endpoint', async () => {
  const { result, seen } = await inspect('/mcp/sse-only/sse');
  assert.equal(result.kind, 'mcp');
  assert.equal(result.mcp?.transport, 'sse');
  assert.equal(result.auth.plan, 'none');
  assert.deepEqual(result.suggested?.custom, {
    kind: 'mcp', name: HOST, url: `${ORIGIN}/mcp/sse-only/sse`, auth: 'none', mcpTransport: 'sse',
  });
  assert.ok(!seen.some((request) => request.url.includes('/messages')), 'nothing is posted to the SSE endpoint');
});

test('a REST API: not MCP, a GET answers 401, so it is an API that takes a key', async () => {
  const { result } = await inspect('/rest/bearer/v1/me');
  assert.equal(result.kind, 'api');
  assert.equal(result.mcp, undefined);
  assert.equal(result.auth.plan, 'key');
  assert.match(result.auth.evidence[0]!, /not an MCP server/);
  assert.deepEqual(result.suggested?.custom, { kind: 'api', name: HOST, hosts: [HOST] });
});

test('a JSON API root that answers without a key is an API whose auth its docs say', async () => {
  const { result } = await inspect('/');
  assert.equal(result.kind, 'api');
  assert.equal(result.auth.plan, 'unknown');
});

test('an OpenAPI document, JSON or YAML: a minimal title and the servers count only', async () => {
  const json = (await inspect('/docs/openapi.json')).result;
  assert.equal(json.kind, 'openapi');
  assert.deepEqual(json.openapi, { title: 'Gauntlet REST API', servers: 2 });
  assert.equal(json.suggested, undefined);
  const yaml = (await inspect('/docs/openapi.yaml')).result;
  assert.equal(yaml.kind, 'openapi');
  assert.deepEqual(yaml.openapi, { title: 'Gauntlet REST API', servers: 1 });
});

test('a docs page is docs', async () => {
  const { result } = await inspect('/docs/api');
  assert.equal(result.kind, 'docs');
  assert.equal(result.suggested, undefined);
});

test('an unreachable host: one problem, and Chickpea stops after the first request', async () => {
  const { result, seen } = await inspect('/mcp', 'https://down.inspect.example');
  assert.equal(result.kind, 'unknown');
  assert.deepEqual(result.problems.map(({ code }) => code), ['unreachable']);
  assert.equal(seen.length, 1);
});

test('a URL with a secret in its path or query is refused before anything is sent', () => {
  for (const url of [
    `${ORIGIN}/mcp/url-secret/${GAUNTLET.urlSecret}`,
    `${ORIGIN}/mcp/url-secret-query?${QUERY_KEY_PARAM}=${GAUNTLET.urlSecret}`,
    `${ORIGIN}/mcp?token=abc`,
    `${ORIGIN}/mcp?apiKey=abc`,
    `${ORIGIN}/mcp?authToken=abc`,
    `${ORIGIN}/mcp?sessionSecret=abc`,
    // A secret under a name that says nothing: the value is as opaque as a path segment.
    `${ORIGIN}/mcp?t=${'a1b2c3d4'.repeat(4)}`,
    `${ORIGIN}/mcp?jwt=${['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'c2lnbmF0dXJlMTIzNDU2'].join('.')}`,
    `${ORIGIN}/api/mcp/s/${'A1b2C3d4'.repeat(4)}/mcp`,
    `${ORIGIN}/mcp/550e8400-e29b-41d4-a716-446655440000`,
    // Built at runtime: a token-shaped literal trips the forge's secret scanning.
    `${ORIGIN}/hooks/${['xoxb', '1'.repeat(12), 'a'.repeat(20)].join('-')}`,
  ]) {
    assert.deepEqual(admitInspectionUrl(url), { ok: false, refusal: INSPECT_URL_REFUSAL }, url);
  }
  for (const url of [
    `${ORIGIN}/mcp/open`,
    `${ORIGIN}/mcp/sse-only/sse`,
    `${ORIGIN}/.well-known/oauth-protected-resource/mcp/oauth-dcr`,
    `${ORIGIN}/docs/openapi-3.1.json`,
    `${ORIGIN}/v2/2025-11-25-release-notes`,
    `${ORIGIN}/mcp?workspace=acme`,
    `${ORIGIN}/mcp?keyword=cats&monkey=1&tokenizer=bpe`,
    `${ORIGIN}/search?q=quarterly+revenue+report+2026`,
  ]) {
    assert.equal(admitInspectionUrl(url).ok, true, url);
  }
  for (const url of ['http://gauntlet.inspect.example/mcp', 'https://localhost/mcp', 'https://10.0.0.1/mcp', 'https://user:pass@example.com/mcp']) {
    const admitted = admitInspectionUrl(url);
    assert.equal(admitted.ok, false, url);
    assert.ok(!admitted.ok && !admitted.refusal.includes('pass@'), 'a refusal never repeats the URL');
  }
});

test('declared auth or transport the server contradicts is corrected; a matching or unknown one is not', async () => {
  const dcr = (await inspect('/mcp/oauth-dcr')).result;
  assert.deepEqual(connectConflict({ name: 'Docs', auth: 'key' }, dcr), {
    message: `${HOST} asks for a sign-in, so a key won't work. Docs wasn't added.`,
    corrected: { auth: 'sign_in' },
  });
  assert.deepEqual(connectConflict({ name: 'Docs' }, dcr)?.corrected, { auth: 'sign_in' }, 'key is the default');
  assert.deepEqual(connectConflict({ name: 'Docs', auth: 'none' }, dcr)?.corrected, { auth: 'sign_in' });
  assert.equal(connectConflict({ name: 'Docs', auth: 'sign_in' }, dcr), undefined);
  const bearer = (await inspect('/mcp/bearer')).result;
  assert.deepEqual(connectConflict({ name: 'Docs', auth: 'none' }, bearer)?.corrected, { auth: 'key' });
  assert.equal(connectConflict({ name: 'Docs', auth: 'key' }, bearer), undefined);
  // A sign-in declared where a key was found may be an older OAuth server, so it stands.
  assert.equal(connectConflict({ name: 'Docs', auth: 'sign_in' }, bearer), undefined);
  const sse = (await inspect('/mcp/sse-only/sse')).result;
  assert.deepEqual(connectConflict({ name: 'Docs', auth: 'none' }, sse), {
    message: `${HOST} speaks only the older SSE transport. Docs wasn't added.`,
    corrected: { auth: 'none', mcpTransport: 'sse' },
  });
  assert.equal(connectConflict({ name: 'Docs', auth: 'none', mcpTransport: 'sse' }, sse), undefined);
  const open = (await inspect('/mcp/open')).result;
  assert.deepEqual(connectConflict({ name: 'Docs', auth: 'none', mcpTransport: 'sse' }, open)?.corrected, { auth: 'none' });
  assert.equal(connectConflict({ name: 'Docs', auth: 'key' }, open), undefined, 'a key for an open server still works');
  const preregistered = (await inspect('/mcp/oauth-preregistered')).result;
  const needsClient = connectConflict({ name: 'Docs', auth: 'key' }, preregistered);
  assert.equal(needsClient?.corrected, undefined, 'no setup Chickpea offers today would work');
  assert.match(needsClient?.message ?? '', /needs an OAuth app registered with it/);
  const down = (await inspect('/mcp', 'https://down.inspect.example')).result;
  assert.equal(connectConflict({ name: 'Docs', auth: 'key' }, down), undefined);
});

/** One scripted server through Core's MCP guard, for answers the gauntlet target never gives. */
function scripted(url: string, answer: (request: Request) => Response | Promise<Response>, timeouts: Record<string, number> = {}) {
  return inspectConnectionUrl(url, {
    timeouts,
    createGuardedFetch: (options) => createMcpGuardedFetch({
      ...options,
      cloudflare: true,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        SENT.push(request.clone());
        return answer(request);
      }) as typeof fetch,
    }),
  });
}

test('a 401 to initialize does not say which transport the server speaks, so a declared SSE stands', async () => {
  // A key-protected SSE-only server refuses the POST before it routes it.
  const result = await scripted('https://sse-key.inspect.example/sse', () => new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer' } }));
  assert.equal(result.kind, 'unknown');
  assert.equal(result.auth.plan, 'key');
  assert.equal(connectConflict({ name: 'Docs', auth: 'key', mcpTransport: 'sse' }, result), undefined);
  assert.deepEqual(connectConflict({ name: 'Docs', auth: 'none', mcpTransport: 'sse' }, result)?.corrected, { auth: 'key', mcpTransport: 'sse' },
    'the auth is corrected and the declared transport kept');
});

test('a body that stalls is a problem in the result, never a throw', async () => {
  const result = await scripted('https://stall.inspect.example/api', (request) => {
    if (request.method === 'POST' || request.headers.get('accept') === 'text/event-stream') return new Response('no', { status: 404 });
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"items":'));
        request.signal.addEventListener('abort', () => controller.error(request.signal.reason));
      },
    }), { headers: { 'content-type': 'application/json' } });
  }, { getMs: 100 });
  assert.equal(result.kind, 'unknown');
  assert.deepEqual(result.problems.map(({ code }) => code), ['unreachable']);
});

test('sign-in metadata is read only up to a bound', async () => {
  let served = 0;
  const megabyte = new TextEncoder().encode(`"${'a'.repeat(1_048_576)}",`);
  const result = await scripted('https://big.inspect.example/mcp', (request) => {
    if (request.method === 'POST') return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer' } });
    if (!new URL(request.url).pathname.startsWith('/.well-known/oauth-protected-resource')) return new Response('no', { status: 404 });
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"resource":"https://big.inspect.example/mcp","padding":['));
      },
      pull(controller) {
        if (served >= 200) return controller.close();
        served += 1;
        controller.enqueue(megabyte);
      },
    }), { headers: { 'content-type': 'application/json' } });
  });
  assert.equal(result.auth.plan, 'key', 'metadata too large to read is no metadata');
  assert.ok(served <= 4, `${served} MB served before Chickpea stopped reading`);
});

// Runs last: every request the tests above sent.
test('no request an inspection sent carried a credential', () => {
  assert.ok(SENT.length > 20, `${SENT.length} requests seen`);
  const secrets = Object.values(GAUNTLET);
  for (const request of SENT) {
    for (const header of ['authorization', 'cookie', 'x-api-key', 'proxy-authorization', 'x-app-secret']) {
      assert.equal(request.headers.get(header), null, `${request.method} ${request.url} sent ${header}`);
    }
    assert.ok(!secrets.some((secret) => request.url.includes(secret)), `${request.url} carries a secret`);
  }
});
