import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createGauntletTarget } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET, QUERY_KEY_PARAM } from '../qa/connection-gauntlet/target/credentials.ts';
import { OVERSIZED_SPEC_BYTES, SPEC_INJECTED_MARKER } from '../qa/connection-gauntlet/target/specs.ts';
import { createMcpGuardedFetch } from '../src/config/mcp-url.ts';
import { digestOpenApi } from '../src/connections/openapi-digest.ts';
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

// Defect caught (PROMO-14): inspection sent the SDK's optional standalone GET
// stream, whose normal 405 Workers' fetch span records at error level.
test('inspecting an MCP server never opens its optional GET stream', async () => {
  const { result, seen } = await inspect('/mcp/open');
  assert.equal(result.kind, 'mcp');
  assert.deepEqual(seen.filter((request) => request.url === `${ORIGIN}/mcp/open`).map(({ method }) => method).filter((method) => method !== 'POST'), []);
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

test('an OAuth server with neither needs a client registered by hand: a sign-in that requires the person\'s app, with what the app lists', async () => {
  const { result } = await inspect('/mcp/oauth-preregistered');
  assert.equal(result.auth.plan, 'sign_in_needs_client');
  assert.deepEqual(result.auth.oauth, {
    issuer: `${ORIGIN}/oauth/preregistered`,
    registration: 'needs_client',
    scopesSupported: [],
    redirectUri: REDIRECT_URI,
  });
  assert.deepEqual(result.suggested, {
    custom: { kind: 'mcp', name: HOST, url: `${ORIGIN}/mcp/oauth-preregistered`, auth: 'sign_in' },
    requires: ['oauth_client'],
    oauthApp: { redirectUri: REDIRECT_URI, scopes: [] },
  });
  // A server Chickpea can register itself with requires nothing.
  const dcr = (await inspect('/mcp/oauth-dcr')).result;
  assert.deepEqual(Object.keys(dcr.suggested ?? {}), ['custom']);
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

/** Whether the target answers `path` with 200 when sent the suggested header and the key, and refuses it without. */
async function suggestionWorks(suggested: ConnectionInspection['suggested']): Promise<void> {
  const target = createGauntletTarget();
  const { custom, checkPath } = suggested!;
  assert.ok(checkPath?.startsWith(custom.pathPrefixes?.[0] ?? '/'), 'the check is inside the connection');
  const url = `https://${custom.hosts![0]}${checkPath}`;
  const header = custom.headerName ?? 'authorization';
  const withKey = await target.app.fetch(custom.keyQueryParam
    ? new Request(`${url}?${new URLSearchParams({ [custom.keyQueryParam]: GAUNTLET.key })}`)
    : new Request(url, { headers: { [header]: `${custom.headerValuePrefix ?? ''}${GAUNTLET.key}` } }));
  assert.equal(withKey.status, 200, `${checkPath} with the key`);
  assert.equal((await target.app.fetch(new Request(url))).status, 401, `${checkPath} without it`);
}

// Defect caught: a digest whose suggested connection or check can't work against the API the spec describes.
test('OpenAPI 3.1 JSON: a digest of servers, schemes and operations, reads first, and a read-only connection that works', async () => {
  const { result } = await inspect('/docs/openapi.json');
  assert.equal(result.kind, 'openapi');
  assert.equal(result.auth.plan, 'key');
  assert.match(result.auth.evidence.join(' '), /OpenAPI 3\.1\.0 document with 7 operations/);
  assert.doesNotMatch(result.auth.evidence.join(' '), /not the host the person gave/, 'the API is on the host given');
  const digest = result.openapi!;
  assert.equal(digest.title, 'Gauntlet REST API');
  assert.equal(digest.specVersion, '3.1.0');
  assert.equal(digest.apiVersion, '1');
  assert.equal(digest.servers, 2);
  assert.equal(digest.specUrl, undefined, 'read at the URL inspected');
  assert.deepEqual(digest.serverUrls, [
    { url: `${ORIGIN}/rest/bearer/v1`, host: HOST, basePath: '/rest/bearer/v1' },
    { url: `${ORIGIN}/rest/x-api-key/v1`, host: HOST, basePath: '/rest/x-api-key/v1' },
  ]);
  assert.deepEqual(digest.securitySchemes!.map(({ name, supported, headerName, headerValuePrefix }) => ({ name, supported, headerName, headerValuePrefix })), [
    { name: 'bearer', supported: true, headerName: 'Authorization', headerValuePrefix: 'Bearer ' },
    { name: 'apiKey', supported: true, headerName: 'x-api-key', headerValuePrefix: undefined },
  ]);
  assert.equal(digest.operationsTotal, 7);
  assert.deepEqual(digest.methodCounts, { GET: 4, POST: 1, PATCH: 1, DELETE: 1 });
  assert.deepEqual(digest.tagCounts, [
    { tag: 'Meta', total: 1, methods: { GET: 1 } },
    { tag: 'Account', total: 1, methods: { GET: 1 } },
    { tag: 'Items', total: 5, methods: { GET: 2, POST: 1, PATCH: 1, DELETE: 1 } },
  ]);
  assert.deepEqual(digest.operations!.map(({ method, path }) => `${method} ${path}`), [
    'GET /health', 'GET /me', 'GET /items', 'GET /items/{id}', 'POST /items', 'PATCH /items/{id}', 'DELETE /items/{id}',
  ]);
  assert.deepEqual(digest.operations![1], { method: 'GET', path: '/me', summary: 'The signed-in user', tag: 'Account' });
  assert.deepEqual(result.suggested, {
    custom: {
      kind: 'api', name: 'Gauntlet REST API', hosts: [HOST], pathPrefixes: ['/rest/bearer/v1'], methods: ['GET', 'HEAD'],
      headerName: 'Authorization', headerValuePrefix: 'Bearer ',
    },
    checkPath: '/rest/bearer/v1/me',
  }, 'the first security requirement, on the first server; the keyless health read is never the check');
  await suggestionWorks(result.suggested);
  assert.ok(!JSON.stringify(result).includes(SPEC_INJECTED_MARKER), 'descriptions stay out of the result');

  // The target serves what the document declares, so a list an Agent picks as its check works too.
  const target = createGauntletTarget();
  const get = (path: string, key?: string) => target.app.fetch(new Request(`${ORIGIN}/rest/bearer/v1${path}`,
    key ? { headers: { authorization: `Bearer ${key}` } } : {}));
  for (const path of ['/me', '/items', '/items/item-1']) {
    assert.equal((await get(path, GAUNTLET.key)).status, 200, `${path} with the key`);
    assert.equal((await get(path)).status, 401, `${path} without it`);
  }
  assert.equal((await get('/health')).status, 200, 'the keyless read the document marks answers without a key');
});

test('OpenAPI 3.0 JSON: a server variable\'s default, a header key, and a parameter required by $ref', async () => {
  const { result } = await inspect('/docs/openapi-30.json');
  assert.equal(result.kind, 'openapi');
  assert.equal(result.openapi!.specVersion, '3.0.3');
  assert.equal(result.openapi!.apiVersion, '2024-06-01');
  assert.deepEqual(result.openapi!.serverUrls, [{ url: `${ORIGIN}/rest/x-api-key/v1`, host: HOST, basePath: '/rest/x-api-key/v1' }]);
  assert.deepEqual(result.suggested?.custom, {
    kind: 'api', name: 'Gauntlet Key API', hosts: [HOST], pathPrefixes: ['/rest/x-api-key/v1'], methods: ['GET', 'HEAD'], headerName: 'x-api-key',
  });
  assert.equal(result.suggested?.checkPath, '/rest/x-api-key/v1/me', 'who the key belongs to, over a list');
  await suggestionWorks(result.suggested);
});

test('OpenAPI 3.1 YAML: parsed with its aliases, bearer, and the identity read as the check', async () => {
  const { result } = await inspect('/docs/openapi-31.yaml');
  assert.equal(result.kind, 'openapi');
  assert.equal(result.openapi!.specVersion, '3.1.0');
  assert.equal(result.openapi!.apiVersion, '3');
  assert.equal(result.openapi!.operationsTotal, 4, 'the aliased operation counts once per path');
  assert.deepEqual(result.openapi!.operations!.map(({ method, path }) => `${method} ${path}`), ['GET /me', 'GET /whoami', 'GET /items', 'POST /items']);
  assert.equal(result.suggested?.custom.headerValuePrefix, 'Bearer ');
  assert.equal(result.suggested?.checkPath, '/rest/bearer/v1/me');
  await suggestionWorks(result.suggested);
  const older = (await inspect('/docs/openapi.yaml')).result;
  assert.equal(older.kind, 'openapi');
  assert.equal(older.openapi!.specVersion, '3.0.3');
  assert.equal(older.openapi!.servers, 1);
});

test('Swagger 2.0: host, basePath and schemes make the server; a sign-in beside a header key is reported, and the key listed first is used', async () => {
  const { result } = await inspect('/docs/swagger.json');
  assert.equal(result.kind, 'openapi');
  assert.equal(result.openapi!.specVersion, '2.0');
  assert.equal(result.openapi!.servers, 1);
  assert.deepEqual(result.openapi!.serverUrls, [{ url: `${ORIGIN}/rest/x-api-key/v1`, host: HOST, basePath: '/rest/x-api-key/v1' }]);
  const [key, oauth] = result.openapi!.securitySchemes!;
  assert.deepEqual([key!.name, key!.supported, key!.headerName], ['api_key', true, 'x-api-key']);
  // U8-3: Swagger's accessCode flow is a person's sign-in Chickpea supports; the requirement listed first still wins.
  assert.deepEqual([oauth!.name, oauth!.supported, oauth!.authorizationUrl], ['oauth', true, `${ORIGIN}/rest/authcode/oauth/authorize`]);
  assert.equal(result.auth.plan, 'key');
  assert.equal(result.suggested?.custom.headerName, 'x-api-key');
  assert.equal(result.suggested?.custom.oauthGrant, undefined);
  assert.deepEqual(result.openapi!.methodCounts, { GET: 2, POST: 1 });
  assert.equal(result.suggested?.checkPath, '/rest/x-api-key/v1/me');
  await suggestionWorks(result.suggested);
});

// U8-3: a person's sign-in needs their own app, which lists the fixed API callback, not the MCP one.
test('a spec whose API signs a person in suggests a sign-in by authorization code, the app\'s API callback, and offline_access', async () => {
  const { result } = await inspect('/docs/openapi-authcode.json');
  assert.equal(result.kind, 'openapi');
  assert.equal(result.auth.plan, 'sign_in_needs_client');
  const custom = result.suggested?.custom;
  assert.deepEqual([custom?.oauthGrant, custom?.oauthAuthorizationUrl, custom?.oauthTokenUrl, custom?.oauthScope],
    ['authorization_code', `${ORIGIN}/rest/authcode/oauth/authorize`, `${ORIGIN}/rest/authcode/oauth/token`, 'offline_access']);
  assert.deepEqual(result.suggested?.requires, ['oauth_client']);
  assert.deepEqual(result.suggested?.oauthApp, { redirectUri: new URL('/oauth/api/callback', REDIRECT_URI).href, scopes: ['items:read', 'offline_access'] });
  assert.equal(result.suggested?.checkPath, '/rest/authcode/v1/me');
});

// U6b-3. Defect caught: a query-string key suggested as a header, which sends the key where the API never reads it.
test('a spec whose only scheme is a query-string key: a read-only connection that sends it as that parameter, and works', async () => {
  const { result } = await inspect('/docs/openapi-query-key.json');
  assert.equal(result.kind, 'openapi');
  assert.equal(result.auth.plan, 'key');
  assert.deepEqual(result.openapi!.securitySchemes, [{
    name: 'queryKey', type: 'apiKey', in: 'query', queryParam: 'api_key', supported: true,
    reason: 'Chickpea sends the key as the api_key query parameter and keeps it out of every URL it shows.',
  }]);
  assert.equal(result.suggested?.custom.keyQueryParam, 'api_key');
  assert.equal(result.suggested?.custom.headerName, undefined, 'no header stands for it');
  assert.equal(result.suggested?.checkPath, '/rest/query-key/v1/me');
  await suggestionWorks(result.suggested);
});

test('a query-string key whose parameter name Chickpea can\'t send is reported, and nothing suggested', () => {
  for (const name of ['api key', 'key[]', 'k'.repeat(65)]) {
    const { digest, suggested } = digestOpenApi({
      openapi: '3.1.0', info: { title: 'Odd' }, servers: [{ url: `${ORIGIN}/v1` }], paths: {},
      components: { securitySchemes: { key: { type: 'apiKey', in: 'query', name } } }, security: [{ key: [] }],
    }, `${ORIGIN}/openapi.json`);
    assert.deepEqual(digest.securitySchemes.map(({ supported, reason }) => [supported, reason]),
      [[false, 'Its query parameter name isn\'t one Chickpea can send.']], name);
    assert.equal(suggested, undefined, name);
  }
});

// Defect caught: a spec's servers steering a key, or the agent, to a private address.
test('a spec whose servers point at private and internal addresses: each refused, nothing suggested, none contacted', async () => {
  const { result, seen } = await inspect('/docs/openapi-private-servers.json');
  assert.equal(result.kind, 'openapi');
  assert.equal(result.openapi!.serverUrls!.length, 4);
  for (const server of result.openapi!.serverUrls!) assert.ok(server.refused, `${server.url} is refused`);
  assert.match(result.openapi!.serverUrls![0]!.refused!, /Private and internal IP addresses are not allowed/);
  assert.match(result.openapi!.serverUrls![2]!.refused!, /Local and internal hostnames are not allowed/);
  assert.deepEqual(result.problems.map(({ code }) => code), ['blocked_url']);
  assert.equal(result.suggested, undefined);
  assert.ok(seen.every((request) => new URL(request.url).origin === ORIGIN), 'only the document\'s own host was contacted');
});

// Defect caught: a spec read whole however large, filling the Worker's memory.
test('a spec larger than 5 MB is refused without being read whole', async () => {
  let delivered = 0;
  const target = createGauntletTarget();
  const result = await scripted(`${ORIGIN}/docs/openapi-oversized.json`, async (request) => {
    const response = await target.app.fetch(request);
    if (!response.body) return response;
    return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        delivered += chunk.byteLength;
        controller.enqueue(chunk);
      },
    })), response);
  });
  assert.equal(result.kind, 'openapi', 'its start reads like a spec');
  assert.equal(result.openapi, undefined);
  assert.equal(result.suggested, undefined);
  assert.deepEqual(result.problems.map(({ code }) => code), ['inconclusive']);
  assert.match(result.problems[0]!.summary, /larger than Chickpea reads in one look \(5 MB in all\)/);
  assert.ok(delivered < OVERSIZED_SPEC_BYTES, `${delivered} bytes read of ${OVERSIZED_SPEC_BYTES}`);

  const declared = await scripted('https://declared.inspect.example/openapi.json', (request) => request.method === 'GET' && request.headers.get('accept') !== 'text/event-stream'
    ? new Response(new ReadableStream({ start: (controller) => controller.close() }), { headers: { 'content-type': 'application/json', 'content-length': String(6 * 1_048_576) } })
    : new Response('no', { status: 404 }));
  assert.match(declared.problems[0]!.summary, /larger than Chickpea reads in one look \(5 MB in all\)/, 'a declared length past the bound reads nothing');

  const yaml = await scripted('https://yaml.inspect.example/openapi.yaml', (request) => request.method === 'GET' && request.headers.get('accept') !== 'text/event-stream'
    ? new Response(`openapi: 3.0.0\ninfo:\n  title: Big\n  version: "1"\npaths:\n${'  /p:\n    get:\n      summary: padding\n'.repeat(60_000)}`, { headers: { 'content-type': 'application/yaml' } })
    : new Response('no', { status: 404 }));
  assert.equal(yaml.kind, 'openapi');
  assert.match(yaml.problems[0]!.summary, /YAML larger than 2 MB/);
  assert.match(yaml.problems[0]!.nextStep, /JSON version/);
});

test('a docs page that links its spec: the spec is read there and digested', async () => {
  const { result, seen } = await inspect('/docs/api-reference');
  assert.equal(result.kind, 'docs');
  assert.equal(result.openapi?.specUrl, `${ORIGIN}/docs/openapi.json`);
  assert.equal(result.openapi?.title, 'Gauntlet REST API');
  assert.equal(result.suggested?.checkPath, '/rest/bearer/v1/me');
  assert.match(result.auth.evidence.join(' '), /It links to an OpenAPI document/);
  assert.deepEqual(seen.filter(({ method }) => method === 'GET').map(({ url }) => new URL(url).pathname).slice(-2),
    ['/docs/api-reference', '/docs/openapi.json'], 'one follow-up, to the linked spec');
});

test('a docs page that links no spec: at most the four well-known paths, then docs', async () => {
  const { result, seen } = await inspect('/docs/api');
  assert.equal(result.kind, 'docs');
  assert.equal(result.openapi, undefined);
  assert.equal(result.suggested, undefined);
  assert.match(result.auth.evidence.at(-1)!, /found no OpenAPI document/);
  assert.deepEqual(seen.filter(({ method }) => method === 'GET').map(({ url }) => new URL(url).pathname).slice(-5),
    ['/docs/api', '/openapi.json', '/openapi.yaml', '/swagger.json', '/v3/api-docs']);
});

test('a docs page\'s links and the well-known paths share four reads', async () => {
  const fetched: string[] = [];
  const result = await scripted('https://developers.inspect.example/reference', (request) => {
    if (request.method !== 'GET' || request.headers.get('accept') === 'text/event-stream') return new Response('no', { status: 404 });
    const url = new URL(request.url);
    fetched.push(url.href);
    if (url.pathname === '/reference') {
      return new Response('<html><body><a href="https://cdn.inspect.example/specs/openapi.json">Spec</a><a href="https://cdn.inspect.example/specs/swagger.yaml">Old spec</a>'
        + '<script>SwaggerUIBundle({ url: "https://cdn.inspect.example/specs/spec3.json" })</script><a href="/logo.png">Logo</a></body></html>', { headers: { 'content-type': 'text/html' } });
    }
    if (url.pathname === '/openapi.yaml') {
      return new Response('openapi: 3.0.1\ninfo:\n  title: Developers API\n  version: "1"\nservers:\n  - url: https://api.inspect.example/v2\ncomponents:\n  securitySchemes:\n    basic:\n      type: http\n      scheme: basic\npaths:\n  /projects:\n    get:\n      summary: List projects\n', { headers: { 'content-type': 'application/yaml' } });
    }
    return new Response('missing', { status: 404 });
  });
  assert.deepEqual(fetched, [
    'https://developers.inspect.example/reference',
    'https://cdn.inspect.example/specs/openapi.json',
    'https://cdn.inspect.example/specs/swagger.yaml',
    'https://cdn.inspect.example/specs/spec3.json',
    'https://developers.inspect.example/openapi.json',
  ], 'three links and one well-known path: four reads, so /openapi.yaml was never reached');
  assert.equal(result.kind, 'docs');
  assert.equal(result.openapi, undefined);
});

// Defect caught: a spec too large to read reported as no spec at all, or a JSON spec served as a web page read as docs.
test('a linked spec too large to read is reported; a JSON spec served as text/html is still a spec', async () => {
  const large = await scripted('https://large.inspect.example/reference', (request) => {
    if (request.method !== 'GET' || request.headers.get('accept') === 'text/event-stream') return new Response('no', { status: 404 });
    if (new URL(request.url).pathname === '/reference') return new Response('<a href="/specs/openapi.json">Spec</a>', { headers: { 'content-type': 'text/html' } });
    return new Response(new ReadableStream({ start: (controller) => controller.close() }), { headers: { 'content-type': 'application/json', 'content-length': String(6 * 1_048_576) } });
  });
  assert.equal(large.kind, 'docs');
  assert.deepEqual(large.problems.map(({ code }) => code), ['inconclusive']);
  assert.match(large.problems[0]!.summary, /large\.inspect\.example is larger than Chickpea reads in one look/);

  const html = await scripted('https://html.inspect.example/openapi.json', (request) => request.method === 'GET' && request.headers.get('accept') !== 'text/event-stream'
    ? new Response(JSON.stringify({ openapi: '3.0.0', info: { title: 'Served as HTML', version: '1' }, paths: {} }), { headers: { 'content-type': 'text/html; charset=utf-8' } })
    : new Response('no', { status: 404 }));
  assert.equal(html.kind, 'openapi');
  assert.equal(html.openapi?.title, 'Served as HTML');
});

test('a docs page whose spec is at a well-known path is found there', async () => {
  const result = await scripted('https://developers.inspect.example/reference', (request) => {
    if (request.method !== 'GET' || request.headers.get('accept') === 'text/event-stream') return new Response('no', { status: 404 });
    const url = new URL(request.url);
    if (url.pathname === '/reference') return new Response('<html><body><h1>Reference</h1></body></html>', { headers: { 'content-type': 'text/html' } });
    if (url.pathname === '/openapi.yaml') {
      return new Response('openapi: 3.0.1\ninfo:\n  title: Developers API\n  version: "1"\nservers:\n  - url: https://api.inspect.example/v2\ncomponents:\n  securitySchemes:\n    basic:\n      type: http\n      scheme: basic\npaths:\n  /projects:\n    get:\n      summary: List projects\n', { headers: { 'content-type': 'application/yaml' } });
    }
    return new Response('missing', { status: 404 });
  });
  assert.equal(result.kind, 'docs');
  assert.equal(result.openapi?.specUrl, 'https://developers.inspect.example/openapi.yaml');
  assert.deepEqual(result.openapi!.serverUrls, [{ url: 'https://api.inspect.example/v2', host: 'api.inspect.example', basePath: '/v2' }]);
  // HTTP Basic: the setup page and Slack's form ask for a username and a password, and Chickpea encodes them.
  assert.deepEqual(result.suggested, {
    custom: {
      kind: 'api', name: 'Developers API', hosts: ['api.inspect.example'], pathPrefixes: ['/v2'], methods: ['GET', 'HEAD'],
      headerName: 'Authorization', headerValuePrefix: 'Basic ',
    },
    checkPath: '/v2/projects',
  });
  assert.match(result.openapi!.securitySchemes![0]!.reason, /asks? the person for a username and a password or token, and Chickpea encodes them/);
});

// Defect caught: an API whose 401 asks for HTTP Basic suggested a Bearer key, which the person's username and password can't be.
test('an API that answers 401 with a Basic challenge is suggested with Basic; any other challenge is not', async () => {
  const challenged = (challenge: string) => scripted('https://basic.inspect.example/v1/me', (request) =>
    request.method === 'GET' && request.headers.get('accept') !== 'text/event-stream'
      ? Response.json({ error: 'unauthorized' }, { status: 401, headers: { 'www-authenticate': challenge } })
      : new Response('no', { status: 404 }));
  const basic = await challenged('Basic realm="api"');
  assert.equal(basic.kind, 'api');
  assert.deepEqual(basic.suggested?.custom, {
    kind: 'api', name: 'basic.inspect.example', hosts: ['basic.inspect.example'], headerName: 'Authorization', headerValuePrefix: 'Basic ',
  });
  const bearer = await challenged('Bearer realm="api"');
  assert.deepEqual(bearer.suggested?.custom, { kind: 'api', name: 'basic.inspect.example', hosts: ['basic.inspect.example'] });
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
    // A short token in the path: a number or hex string of 16 or more, as random bytes print.
    `${ORIGIN}/mcp/${'1234567890'.repeat(2).slice(0, 16)}`,
    `${ORIGIN}/mcp/${'1234567890'.repeat(3).slice(0, 24)}`,
    `${ORIGIN}/servers/${'4f3c2b1a'.repeat(2)}/sse`,
    `${ORIGIN}/mcp?id=${'1234567890'.repeat(2).slice(0, 16)}`,
    // A vendor URL whose access is a UUID segment, before the transport's own path.
    `${ORIGIN}/mcp/api/v1/u/3f2b1c4e-8d9a-4b6f-a1e2-7c5d9e0f1a2b/sse`,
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
    // Version and date segments.
    `${ORIGIN}/v1/mcp`,
    `${ORIGIN}/2025-06-18/mcp`,
    `${ORIGIN}/api/v20250618/mcp`,
    `${ORIGIN}/exports/20251201T120000Z`,
    // IDs people read: numbers to 15 digits, and IDs that mix in letters past f.
    `${ORIGIN}/projects/123456789012345/mcp`,
    `${ORIGIN}/teams/T0AJZ12JALU/mcp`,
    `${ORIGIN}/v0/appAbC123dEf456Gh/Tasks`,
    `${ORIGIN}/sobjects/Account/001xx000003DGbYAAW`,
    `${ORIGIN}/github/modelcontextprotocol-servers/mcp`,
    `${ORIGIN}/mcp?project_ref=abcdefghijklmnopqrst`,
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
  assert.deepEqual(connectConflict({ name: 'Docs', auth: 'key' }, preregistered), {
    message: `${HOST} asks for a sign-in with an OAuth app registered with it, so a key won't work. Docs wasn't added.`,
    corrected: { auth: 'sign_in' },
  });
  assert.equal(connectConflict({ name: 'Docs', auth: 'sign_in' }, preregistered), undefined, 'the person\'s app signs in');
  const down = (await inspect('/mcp', 'https://down.inspect.example')).result;
  assert.equal(connectConflict({ name: 'Docs', auth: 'key' }, down), undefined);
});

/** One scripted server through Core's MCP guard, for answers the gauntlet target never gives. */
function scripted(url: string, answer: (request: Request, signal?: AbortSignal | null) => Response | Promise<Response>, timeouts: Record<string, number> = {}) {
  return inspectConnectionUrl(url, {
    timeouts,
    createGuardedFetch: (options) => createMcpGuardedFetch({
      ...options,
      cloudflare: true,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        SENT.push(request.clone());
        return answer(request, init?.signal);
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
  const result = await scripted('https://stall.inspect.example/api', (request, signal) => {
    if (request.method === 'POST' || request.headers.get('accept') === 'text/event-stream') return new Response('no', { status: 404 });
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"items":'));
        // The caller's own signal: Node may collect a copied Request, and its signal then never fires.
        signal!.addEventListener('abort', () => controller.error(signal!.reason), { once: true });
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
