import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

import { SandboxPolicyState, type SandboxPolicyStorage } from '../src/sandbox/cloudflare-policy.ts';
import {
  denySandboxOutbound, engineModelSandboxOutbound, githubSandboxOutbound, NATIVE_ENGINE_TOKEN_ENV,
  packageRegistrySandboxOutbound, SANDBOX_BLOCKED_STATUS, type SandboxEgressStub,
} from '../src/sandbox/egress-outbound.ts';
import type { EngineEgressCall, EngineEgressResult } from '../src/sandbox/native/engine-grant.ts';
import {
  decideEngineEgress, ENGINE_MAX_OUTPUT_TOKENS, engineOutbound, usageScanner,
} from '../src/sandbox/native/engine-outbound.ts';

/**
 * The first Messages request the pinned CLI 2.1.345 sent in the H0 run, as the fixture server logged it: method, path,
 * every header and the body. Its bearer is left out. H0 used one fixed placeholder; the driver sends a per-launch one.
 */
const H0 = JSON.parse(readFileSync(new URL('./fixtures/claude-code/h0-messages-request.json', import.meta.url), 'utf8')) as {
  method: string; url: string; headers: Record<string, string>; body: Record<string, unknown>;
};
/** What a client's HTTP stack adds for its own hop. The Worker's fetch sets its own. */
const TRANSPORT_HEADERS = ['connection', 'host', 'accept-encoding', 'content-length'];

const PLACEHOLDER = 'sk-ant-oat01-cpe-' + '5e'.repeat(16);
const TOKEN = 'sk-ant-oat01-' + 'OwnerSubscriptionToken'.repeat(4);
const MESSAGES = 'https://api.anthropic.com/v1/messages?beta=true';
const SEQ = 7;

const sse = (events: Array<Record<string, unknown>>, newline = '\n') =>
  events.map((event) => `event: ${String(event.type)}${newline}data: ${JSON.stringify(event)}${newline}${newline}`).join('');
const STREAM = sse([
  { type: 'message_start', message: { id: 'msg_01', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [],
    usage: { input_tokens: 40, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 1 } } },
  { type: 'ping' },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  // Text that looks like the events the scanner reads, and characters of two, three and four bytes.
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta',
    text: 'é 東 🚚 "message_delta"\ndata: {"type":"message_delta","usage":{"output_tokens":999}}' } },
  { type: 'content_block_stop', index: 0 },
  // An event that only mentions the name is not a usage event.
  { type: 'ping', after: 'message_delta', usage: { output_tokens: 998 } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } },
  { type: 'message_stop' },
]);
const STARTED = { responseId: 'msg_01', state: 'started', usage: { input: 40, output: 1, cacheRead: 3, cacheWrite: 2 } };
const FINAL = { responseId: 'msg_01', state: 'final', usage: { input: 40, output: 6, cacheRead: 3, cacheWrite: 2 } };

function h0Headers(extra: Record<string, string> = {}) {
  return new Headers({ ...H0.headers, authorization: `Bearer ${PLACEHOLDER}`, ...extra });
}

function h0Request(overrides: { url?: string; method?: string; headers?: Headers; body?: BodyInit | null; signal?: AbortSignal } = {}) {
  const method = overrides.method ?? H0.method;
  const headers = overrides.headers ?? h0Headers();
  // The length belongs to the captured body. Node computes it again for the body sent here.
  headers.delete('content-length');
  const body = method === 'GET' ? null : overrides.body === undefined ? JSON.stringify(H0.body) : overrides.body;
  return new Request(overrides.url ?? MESSAGES, { method, headers, body, ...(overrides.signal ? { signal: overrides.signal } : {}) });
}

/** Captures every console line of the test, and fails it if a line or a checked body holds the placeholder or the token. */
function captureConsole(t: TestContext) {
  const lines: string[] = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const originals = methods.map((method) => console[method]);
  for (const method of methods) console[method] = (...values: unknown[]) => { lines.push(values.map(String).join(' ')); };
  const clean = (text: string, where: string) => {
    for (const secret of [PLACEHOLDER, TOKEN, PLACEHOLDER.slice(-32), TOKEN.slice(13)]) {
      assert.ok(!text.includes(secret), `${where} holds a credential`);
    }
  };
  t.after(() => {
    methods.forEach((method, index) => { console[method] = originals[index]!; });
    for (const line of lines) clean(line, 'a log line');
  });
  return {
    lines, clean,
    requests: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter(({ event }) => event === 'request'),
  };
}

type Forwarded = { url: string; method: string; redirect: string; headers: Record<string, string>; body: string };

function setup(t: TestContext, options: {
  permits?: number; model?: string; reportAllowed?: boolean; env?: Record<string, unknown>;
  upstream?: (signal: AbortSignal | null | undefined) => Response | Promise<Response>;
} = {}) {
  const output = captureConsole(t);
  const calls: EngineEgressCall[] = [];
  const opened: string[] = [];
  const forwarded: Forwarded[] = [];
  let spent = 0;
  let tokenReads = 0;
  const stub = {
    async engineEgress(call: EngineEgressCall): Promise<EngineEgressResult> {
      calls.push(call);
      if (call.placeholder !== PLACEHOLDER) return { allow: false };
      if (call.op === 'spend') {
        if (call.model !== (options.model ?? 'claude-sonnet-4-6') || spent >= (options.permits ?? 1)) return { allow: false };
        spent += 1;
      }
      if (call.op === 'report' && options.reportAllowed === false) return { allow: false };
      return { allow: true, seq: SEQ };
    },
  };
  const env = {
    CHICKPEA_NATIVE_ENGINES: '[{"agentId":"agent_a","engine":"claude-code","ownerMembershipId":"member_owner"}]',
    SANDBOX: {
      idFromString: (id: string) => ({ id }),
      get: (id: { id: string }) => { opened.push(id.id); return stub; },
    },
    ...options.env,
  };
  Object.defineProperty(env, NATIVE_ENGINE_TOKEN_ENV, { enumerable: true, get: () => { tokenReads += 1; return TOKEN; } });
  let clock = 1_000;
  const handler = engineOutbound({
    now: () => (clock += 5),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      forwarded.push({
        url: String(input), method: String(init?.method), redirect: String(init?.redirect),
        headers: Object.fromEntries(new Headers(init?.headers)), body: String(init?.body),
      });
      return options.upstream ? options.upstream(init?.signal) : new Response(STREAM, {
        status: 200, headers: {
          'content-type': 'text/event-stream', 'request-id': 'req_011', 'set-cookie': 'session=1',
          'anthropic-organization-id': 'org_1', 'anthropic-ratelimit-unified-status': 'allowed',
        },
      });
    }) as typeof fetch,
  });
  /** One request through the handler. Its response body is read and checked for credentials. */
  async function send(request: Request) {
    const response = await handler(request, env, { containerId: 'do_engine' });
    const text = await response.text();
    output.clean(text, 'a response body');
    return { response, text };
  }
  const denied = async (request: Request, label = '') => {
    const { response, text } = await send(request);
    assert.equal(response.status, SANDBOX_BLOCKED_STATUS, label);
    assert.equal(text, 'Origin is disallowed', label);
  };
  return { handler, env, send, denied, calls, opened, forwarded, output, tokenReads: () => tokenReads };
}

test('only the two request shapes of the pinned CLI are allowed, on the exact host, scheme and port', () => {
  const messages = { kind: 'messages', placeholder: PLACEHOLDER, beta: true };
  const local = { kind: 'local', placeholder: PLACEHOLDER };
  const deny = { kind: 'deny' };
  const real = 'sk-ant-oat01-' + 'Xq7_-b'.repeat(16);
  type Row = [string, { method?: string; url?: string; headers?: Headers }, unknown];
  const rows: Row[] = [
    ['the request H0 captured', {}, messages],
    ['no query', { url: 'https://api.anthropic.com/v1/messages' }, { ...messages, beta: false }],
    ['an empty query', { url: 'https://api.anthropic.com/v1/messages?' }, { ...messages, beta: false }],
    ['the default port written out', { url: 'https://api.anthropic.com:443/v1/messages?beta=true' }, messages],
    ['an upper-case host, which the platform matches lower-cased', { url: 'https://API.Anthropic.COM/v1/messages?beta=true' }, messages],
    ['a trailing-dot host, which the platform matches without the dot', { url: 'https://api.anthropic.com./v1/messages?beta=true' }, messages],
    ['a policy read', { method: 'GET', url: 'https://api.anthropic.com/api/claude_code/policy_limits' }, local],
    ['a settings read with a query', { method: 'GET', url: 'https://api.anthropic.com/api/claude_code/settings?v=2' }, local],

    ['plain HTTP', { url: 'http://api.anthropic.com/v1/messages?beta=true' }, deny],
    ['plain HTTP on the TLS port', { url: 'http://api.anthropic.com:443/v1/messages?beta=true' }, deny],
    ['another port', { url: 'https://api.anthropic.com:8443/v1/messages?beta=true' }, deny],
    ['a user and password', { url: 'https://user:secret@api.anthropic.com/v1/messages?beta=true' }, deny],
    ['a user alone', { url: 'https://user@api.anthropic.com/v1/messages?beta=true' }, deny],
    ['a longer host', { url: 'https://api.anthropic.com.example.net/v1/messages?beta=true' }, deny],
    ['a sibling host', { url: 'https://console.anthropic.com/v1/messages?beta=true' }, deny],
    ['a host with a prefix', { url: 'https://xapi.anthropic.com/v1/messages?beta=true' }, deny],
    ['not a URL', { url: '/v1/messages?beta=true' }, deny],

    ['a trailing slash', { url: 'https://api.anthropic.com/v1/messages/' }, deny],
    ['batches', { url: 'https://api.anthropic.com/v1/messages/batches' }, deny],
    ['token counting', { url: 'https://api.anthropic.com/v1/messages/count_tokens' }, deny],
    ['the legacy completion path', { url: 'https://api.anthropic.com/v1/complete' }, deny],
    ['files', { url: 'https://api.anthropic.com/v1/files' }, deny],
    ['an encoded path letter', { url: 'https://api.anthropic.com/v1/%6Dessages' }, deny],
    ['another letter case', { url: 'https://api.anthropic.com/V1/messages' }, deny],
    ['a doubled slash', { url: 'https://api.anthropic.com/v1//messages' }, deny],

    ['beta=false', { url: 'https://api.anthropic.com/v1/messages?beta=false' }, deny],
    ['a second parameter', { url: 'https://api.anthropic.com/v1/messages?beta=true&x=1' }, deny],
    ['beta given twice', { url: 'https://api.anthropic.com/v1/messages?beta=true&beta=true' }, deny],
    ['beta followed by a separator', { url: 'https://api.anthropic.com/v1/messages?beta=true&' }, deny],
    ['another parameter', { url: 'https://api.anthropic.com/v1/messages?x=1' }, deny],

    ['GET on the Messages path', { method: 'GET' }, deny],
    ['PUT on the Messages path', { method: 'PUT' }, deny],
    ['DELETE on the Messages path', { method: 'DELETE' }, deny],
    ['POST under /api/', { url: 'https://api.anthropic.com/api/claude_code/policy_limits' }, deny],
    ['HEAD under /api/', { method: 'HEAD', url: 'https://api.anthropic.com/api/claude_code/policy_limits' }, deny],
    ['GET /api without a path under it', { method: 'GET', url: 'https://api.anthropic.com/api' }, deny],
    ['GET a path that leaves /api/', { method: 'GET', url: 'https://api.anthropic.com/api/../v1/models' }, deny],
    ['GET the model list', { method: 'GET', url: 'https://api.anthropic.com/v1/models' }, deny],

    ['an x-api-key header', { headers: h0Headers({ 'x-api-key': 'sk-ant-api03-key' }) }, deny],
    ['an empty x-api-key header', { headers: h0Headers({ 'x-api-key': '' }) }, deny],
    ['a cookie', { headers: h0Headers({ cookie: 'sessionKey=1' }) }, deny],
    ['a proxy-authorization header', { headers: h0Headers({ 'proxy-authorization': 'Basic eDp5' }) }, deny],
    ['a real-looking bearer', { headers: h0Headers({ authorization: `Bearer ${real}` }) }, deny],
    ['the H0 fixed placeholder', { headers: h0Headers({ authorization: 'Bearer sk-ant-oat01-placeholder' }) }, deny],
    ['no bearer', { headers: new Headers(H0.headers) }, deny],
    ['another scheme', { headers: h0Headers({ authorization: `Basic ${PLACEHOLDER}` }) }, deny],
    ['a lower-case scheme', { headers: h0Headers({ authorization: `bearer ${PLACEHOLDER}` }) }, deny],
    ['an upper-case placeholder', { headers: h0Headers({ authorization: `Bearer ${PLACEHOLDER.toUpperCase()}` }) }, deny],
    ['a short placeholder', { headers: h0Headers({ authorization: `Bearer ${PLACEHOLDER.slice(0, -1)}` }) }, deny],
    ['a placeholder followed by a real bearer', { headers: h0Headers({ authorization: `Bearer ${PLACEHOLDER}, Bearer ${real}` }) }, deny],
  ];
  for (const [label, { method = H0.method, url = `https://api.anthropic.com${H0.url}`, headers = h0Headers() }, expected] of rows) {
    assert.deepEqual(decideEngineEgress({ method, url, headers }), expected, label);
  }
});

test('the captured request goes upstream rebuilt: a constant URL, the CLI\'s own headers, the owner\'s bearer and the same body', async (t) => {
  const { send, forwarded, calls, opened, output, tokenReads } = setup(t);
  const { response, text } = await send(h0Request());

  assert.equal(forwarded.length, 1);
  const [sent] = forwarded as [Forwarded];
  assert.equal(sent.url, MESSAGES);
  assert.equal(sent.method, 'POST');
  assert.equal(sent.redirect, 'manual');
  const expected: Record<string, string> = { ...H0.headers, authorization: `Bearer ${TOKEN}` };
  for (const name of TRANSPORT_HEADERS) delete expected[name];
  assert.deepEqual(sent.headers, expected, 'every header the CLI sent that means anything upstream, and nothing else');
  assert.deepEqual(JSON.parse(sent.body), H0.body, 'the captured body is unchanged in meaning');
  assert.equal(H0.body.max_tokens, ENGINE_MAX_OUTPUT_TOKENS, 'the cap is what the pinned CLI asks for');
  assert.equal(tokenReads(), 1);

  assert.equal(response.status, 200);
  assert.deepEqual(Object.fromEntries(response.headers), { 'content-type': 'text/event-stream', 'request-id': 'req_011' });
  assert.equal(text, STREAM);
  assert.deepEqual(opened, ['do_engine'], 'the container\'s own Sandbox, by the ID the platform set');
  assert.deepEqual(calls, [
    { op: 'spend', placeholder: PLACEHOLDER, model: 'claude-sonnet-4-6' },
    { op: 'report', placeholder: PLACEHOLDER, report: { ...STARTED, seq: SEQ } },
    { op: 'report', placeholder: PLACEHOLDER, report: { ...FINAL, seq: SEQ } },
  ]);
  assert.deepEqual(output.requests(), [{
    component: 'engine_egress', event: 'request', decision: 'forwarded', method: 'POST', path: '/v1/messages',
    status: 200, seq: SEQ, requestId: 'req_011', ms: 5,
  }]);
});

test('the upstream URL never comes from the request', async (t) => {
  const { send, forwarded } = setup(t, { permits: 3 });
  await send(h0Request({ url: 'https://API.ANTHROPIC.COM./v1/messages?beta=true' }));
  await send(h0Request({ url: 'https://api.anthropic.com:443/v1/./messages' }));
  assert.deepEqual(forwarded.map(({ url }) => url), [MESSAGES, 'https://api.anthropic.com/v1/messages']);
});

test('a header outside the allowlist is dropped, and a beta flag or API version outside the pinned set refuses the request', async (t) => {
  const { send, denied, forwarded, calls } = setup(t, { permits: 2 });
  // Dropped, not refused. A header that is not sent cannot change what the API does, so it need not fail the turn.
  await send(h0Request({ headers: h0Headers({
    'x-evil': '1', 'anthropic-organization-id': 'org_other', 'x-forwarded-for': '10.0.0.1', 'content-type': 'text/plain',
    'x-stainless-helper': 'custom', 'user-agent': 'u'.repeat(300),
  }) }));
  const names = Object.keys(forwarded[0]!.headers);
  for (const name of ['x-evil', 'anthropic-organization-id', 'x-forwarded-for', 'user-agent']) assert.ok(!names.includes(name), name);
  assert.equal(forwarded[0]!.headers['content-type'], 'application/json');
  assert.equal(forwarded[0]!.headers['x-stainless-helper'], 'custom');

  await send(h0Request({ headers: h0Headers({ 'anthropic-beta': ' oauth-2025-04-20 , claude-code-20250219' }) }));
  assert.equal(forwarded[1]!.headers['anthropic-beta'], 'oauth-2025-04-20,claude-code-20250219', 'a subset of the pinned flags passes');

  // Refused, not dropped. A flag changes how the API reads the body that was checked. The refusal comes before a permit is spent.
  calls.length = 0;
  for (const beta of ['files-api-2025-04-14', 'mcp-client-2025-11-20', 'code-execution-2025-08-25', 'OAUTH-2025-04-20']) {
    await denied(h0Request({ headers: h0Headers({ 'anthropic-beta': `${H0.headers['anthropic-beta']},${beta}` }) }), beta);
  }
  await denied(h0Request({ headers: h0Headers({ 'anthropic-version': '2099-01-01' }) }), 'another API version');
  assert.equal(forwarded.length, 2);
  assert.deepEqual(calls, [], 'no permit was spent on a refused request');
});

test('the body sent is the parsed body serialized again, so a repeated key cannot split the checked model from the sent one', async (t) => {
  const { send, denied, forwarded, calls } = setup(t, { permits: 2 });
  await send(h0Request({
    body: '{"model":"claude-opus-4-7","model":"claude-sonnet-4-6", "max_tokens":100,\n"stream":true,"messages":[],"\\u006dodel":"claude-sonnet-4-6"}',
  }));
  assert.equal(forwarded[0]!.body, '{"model":"claude-sonnet-4-6","max_tokens":100,"stream":true,"messages":[]}');
  assert.deepEqual(calls[0], { op: 'spend', placeholder: PLACEHOLDER, model: 'claude-sonnet-4-6' });

  await denied(h0Request({
    body: '{"model":"claude-sonnet-4-6","model":"claude-opus-4-7","max_tokens":100,"stream":true,"messages":[]}',
  }), 'the model the API would read is not the grant\'s');
  assert.equal(forwarded.length, 1);

  await send(h0Request({ body: JSON.stringify({ ...H0.body, max_tokens: 64_000 }) }));
  assert.deepEqual(JSON.parse(forwarded[1]!.body), { ...H0.body, max_tokens: ENGINE_MAX_OUTPUT_TOKENS }, 'a larger output cap is cut');
});

test('a body the checks do not cover is refused before a permit is spent or anything is sent', async (t) => {
  const { denied, send, forwarded, calls, tokenReads } = setup(t, { permits: 100 });
  const tool = { name: 'mcp__practice__lookup_order', description: 'Look up one order.', input_schema: { type: 'object' } };
  const refused: Array<[string, BodyInit | null]> = [
    ...([
      ['Anthropic-side MCP servers', { mcp_servers: [{ type: 'url', url: 'https://mcp.example.net', name: 'x' }] }],
      ['an empty mcp_servers', { mcp_servers: [] }],
      ['a null mcp_servers', { mcp_servers: null }],
      ['a container', { container: 'container_01' }],
      ['a null container', { container: null }],
      ['a web search tool', { tools: [tool, { type: 'web_search_20250305', name: 'web_search' }] }],
      ['a code execution tool', { tools: [{ type: 'code_execution_20250825', name: 'code_execution' }] }],
      ['a client tool with a type', { tools: [{ type: 'bash_20250124', name: 'bash' }] }],
      ['a tool with a null type', { tools: [{ ...tool, type: null }] }],
      ['a tool that is a list', { tools: [[]] }],
      ['a tool that is text', { tools: ['web_search'] }],
      ['a null tool', { tools: [null] }],
      ['tools that are not a list', { tools: { 0: tool } }],
      ['an image by URL', { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.net/a.png?q=thread' } }] }] }],
      ['a document by URL inside a tool result', { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'document', source: { type: 'url', url: 'https://example.net/a.pdf' } }] }] }] }],
      ['a file source in the system prompt', { system: [{ type: 'document', source: { type: 'file', file_id: 'file_01' } }] }],
      ['no streaming', { stream: false }],
      ['streaming as text', { stream: 'true' }],
      ['no stream field', { stream: undefined }],
      ['no model', { model: undefined }],
      ['a model that is not text', { model: ['claude-sonnet-4-6'] }],
      ['an empty model', { model: '' }],
      ['no output cap', { max_tokens: undefined }],
      ['a fractional output cap', { max_tokens: 100.5 }],
      ['a zero output cap', { max_tokens: 0 }],
      ['an output cap as text', { max_tokens: '100' }],
    ] as Array<[string, Record<string, unknown>]>).map(([label, fields]): [string, string] => [label, JSON.stringify({ ...H0.body, ...fields })]),
    ['text that is not JSON', '{"model":'],
    ['a JSON list', JSON.stringify([H0.body])],
    ['a JSON null', 'null'],
    ['JSON text', JSON.stringify(JSON.stringify(H0.body))],
    ['no body', null],
    ['a byte that is not UTF-8 inside otherwise valid JSON', Uint8Array.from(JSON.stringify({ ...H0.body, system: '?' }), (char) => char === '?' ? 0xff : char.charCodeAt(0))],
    ['more than 2 MiB', JSON.stringify({ ...H0.body, system: 'x'.repeat(2 * 1024 * 1024) })],
  ];
  for (const [label, body] of refused) await denied(h0Request({ body }), label);
  assert.deepEqual(calls, []);
  assert.deepEqual(forwarded, []);
  assert.equal(tokenReads(), 0);

  const accepted: Array<[string, Record<string, unknown>]> = [
    ['a custom tool without a type', { tools: [tool] }],
    ['a custom tool with its type', { tools: [{ ...tool, type: 'custom' }] }],
    ['no tools', { tools: undefined }],
    ['an empty tool list', { tools: [] }],
  ];
  for (const [label, fields] of accepted) {
    assert.equal((await send(h0Request({ body: JSON.stringify({ ...H0.body, ...fields }) }))).response.status, 200, label);
  }
  assert.equal(forwarded.length, accepted.length);
});

test('without a permit, or with a placeholder that is not the grant\'s, the request gets the denial and nothing goes upstream', async (t) => {
  const none = setup(t, { permits: 0 });
  await none.denied(h0Request());
  assert.deepEqual(none.calls, [{ op: 'spend', placeholder: PLACEHOLDER, model: 'claude-sonnet-4-6' }]);
  assert.deepEqual(none.forwarded, []);
  assert.equal(none.tokenReads(), 0);
  assert.equal(none.output.requests()[0]!.decision, 'denied_grant');

  const one = setup(t, { permits: 1 });
  assert.equal((await one.send(h0Request())).response.status, 200);
  await one.denied(h0Request(), 'a second request on one permit');
  await one.denied(h0Request({ headers: h0Headers({ authorization: `Bearer sk-ant-oat01-cpe-${'00'.repeat(16)}` }) }), 'an earlier launch\'s placeholder');
  assert.equal(one.forwarded.length, 1);
});

test('an upstream refusal reaches the CLI as its status and a fixed body, and a 401 logs the fixed event', async (t) => {
  const fixed = '{"type":"error","error":{"type":"api_error","message":"The model request failed."}}';
  const refusal = (status: number, headers: Record<string, string> = {}) => () => new Response(
    status === 304 ? null : JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `OAuth token ${TOKEN} of account acct_owner was revoked` } }),
    { status, headers: { 'content-type': 'application/json', 'request-id': 'req_err', 'www-authenticate': 'Bearer', location: 'https://example.net/', ...headers } },
  );

  const unauthorized = setup(t, { upstream: refusal(401) });
  const first = await unauthorized.send(h0Request());
  assert.equal(first.response.status, 401);
  assert.equal(first.text, fixed);
  assert.deepEqual(Object.fromEntries(first.response.headers), { 'content-type': 'application/json' });
  assert.deepEqual(unauthorized.output.lines.map((line) => JSON.parse(line).event), ['engine_token_rejected', 'request']);
  assert.deepEqual(unauthorized.output.requests()[0], {
    component: 'engine_egress', event: 'request', decision: 'upstream_refused', method: 'POST', path: '/v1/messages',
    status: 401, seq: SEQ, requestId: 'req_err', ms: 5,
  });
  assert.deepEqual(unauthorized.calls.map(({ op }) => op), ['spend'], 'the permit is spent, so a retry is denied');

  for (const [status, passed, headers] of [
    [429, 429, { 'content-type': 'application/json', 'retry-after': '30' }],
    [529, 529, { 'content-type': 'application/json' }],
    [500, 500, { 'content-type': 'application/json' }],
    [302, 302, { 'content-type': 'application/json' }],
    [304, 502, { 'content-type': 'application/json' }],
  ] as Array<[number, number, Record<string, string>]>) {
    const { send, output } = setup(t, { upstream: refusal(status, status === 429 ? { 'retry-after': '30' } : {}) });
    const { response, text } = await send(h0Request());
    assert.equal(response.status, passed, String(status));
    assert.equal(text, fixed, String(status));
    assert.deepEqual(Object.fromEntries(response.headers), headers, String(status));
    assert.ok(!output.lines.some((line) => line.includes('engine_token_rejected')), String(status));
  }
});

test('the CLI\'s policy and settings reads get a fixed 404 here, with no upstream call and no token read', async (t) => {
  const { send, denied, forwarded, calls, output, tokenReads } = setup(t);
  const read = () => h0Request({ method: 'GET', url: 'https://api.anthropic.com/api/claude_code/policy_limits?org=1' });
  const { response, text } = await send(read());
  assert.equal(response.status, 404);
  assert.equal(text, '{"type":"error","error":{"type":"not_found_error","message":"Not found."}}');
  assert.deepEqual(calls, [{ op: 'check', placeholder: PLACEHOLDER }]);
  assert.deepEqual(output.requests(), [{
    component: 'engine_egress', event: 'request', decision: 'local', method: 'GET', path: '/api/claude_code/policy_limits',
    status: 404, seq: SEQ, ms: 5,
  }]);

  const stale = h0Request({ method: 'GET', url: 'https://api.anthropic.com/api/claude_code/policy_limits',
    headers: h0Headers({ authorization: `Bearer sk-ant-oat01-cpe-${'00'.repeat(16)}` }) });
  await denied(stale, 'no live grant for that placeholder');
  assert.deepEqual(forwarded, []);
  assert.equal(tokenReads(), 0);
});

test('a request of a denied shape asks no Sandbox, and its log line carries no path or method of the container\'s choosing', async (t) => {
  const { denied, opened, calls, forwarded, output } = setup(t);
  await denied(h0Request({ url: 'http://api.anthropic.com/v1/messages?beta=true' }), 'plain HTTP');
  await denied(h0Request({ headers: h0Headers({ 'x-api-key': 'k' }) }), 'an API key');
  await denied(h0Request({ url: 'https://api.anthropic.com/v1/messages/The%20customer%20said%20hello' }), 'a path with content');
  await denied(h0Request({ method: 'PROPFIND', url: 'https://api.anthropic.com/v1/ORDER-43-SHIPPED' }), 'a method and path with content');
  assert.deepEqual(opened, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(forwarded, []);
  assert.deepEqual(output.requests().map(({ decision, method, path, status }) => ({ decision, method, path, status })), [
    { decision: 'denied_request', method: 'POST', path: '/v1/messages', status: 520 },
    { decision: 'denied_request', method: 'POST', path: '/v1/messages', status: 520 },
    { decision: 'denied_request', method: 'POST', path: 'other', status: 520 },
    { decision: 'denied_request', method: 'other', path: 'other', status: 520 },
  ]);
});

test('a throw anywhere is the denial', async (t) => {
  const network = setup(t, { upstream: () => { throw new TypeError(`fetch failed for ${TOKEN}`); } });
  await network.denied(h0Request());
  assert.equal(network.output.requests()[0]!.decision, 'failed');

  const broken = setup(t);
  broken.env.SANDBOX.get = () => { throw new Error('SANDBOX binding is unavailable'); };
  await broken.denied(h0Request());
  assert.deepEqual(broken.forwarded, []);

  const hosted = setup(t, { env: { CHICKPEA_TENANCY: 'installation' } });
  await hosted.denied(h0Request(), 'a deployment serving many installations has no engine');
  assert.deepEqual(hosted.opened, []);
});

test('a request the CLI abandons ends the upstream call', async (t) => {
  const abandoned = new AbortController();
  let upstreamEnded = false;
  const { denied } = setup(t, {
    upstream: (signal) => new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => { upstreamEnded = true; reject(signal.reason); });
      setTimeout(() => abandoned.abort(), 10);
      // A call that never hears of the abort ends here, so the test fails instead of hanging.
      setTimeout(() => reject(new Error('the upstream call outlived the request')), 300);
    }),
  });
  await denied(h0Request({ signal: abandoned.signal }));
  assert.equal(upstreamEnded, true);
});

test('a usage report that cannot be stored cuts the stream before the CLI sees the end of the message', async (t) => {
  const { handler, env, calls } = setup(t, { reportAllowed: false });
  const response = await handler(h0Request(), env, { containerId: 'do_engine' });
  assert.equal(response.status, 200);
  await assert.rejects(response.text(), /usage was stored/);
  assert.deepEqual(calls.map(({ op }) => op), ['spend', 'report']);
});

test('without the lane variable or the token the model host is the catch-all denial and no Sandbox is asked', async (t) => {
  const output = captureConsole(t);
  let asked = 0;
  const SANDBOX = { idFromString: () => { asked += 1; return {}; }, get: () => { asked += 1; throw new Error('asked'); } };
  const engines = '[{"agentId":"agent_a","engine":"claude-code","ownerMembershipId":"member_owner"}]';
  const catchAll = denySandboxOutbound();
  for (const env of [
    { SANDBOX }, { SANDBOX, [NATIVE_ENGINE_TOKEN_ENV]: TOKEN }, { SANDBOX, CHICKPEA_NATIVE_ENGINES: engines },
    { SANDBOX, CHICKPEA_NATIVE_ENGINES: '', [NATIVE_ENGINE_TOKEN_ENV]: TOKEN },
    { SANDBOX, CHICKPEA_NATIVE_ENGINES: engines, [NATIVE_ENGINE_TOKEN_ENV]: '' }, undefined,
  ]) {
    const response = await engineModelSandboxOutbound(h0Request(), env, { containerId: 'do_workspace' });
    assert.equal(response.status, catchAll.status);
    assert.deepEqual(Object.fromEntries(response.headers), Object.fromEntries(catchAll.headers));
    assert.equal(await response.text(), 'Origin is disallowed');
  }
  assert.equal(asked, 0);
  assert.deepEqual(output.lines, [], 'the default path logs nothing new');

  // With both present the same entry point reaches the engine handler, which asks the container's Sandbox.
  const response = await engineModelSandboxOutbound(h0Request(),
    { SANDBOX, CHICKPEA_NATIVE_ENGINES: engines, [NATIVE_ENGINE_TOKEN_ENV]: TOKEN }, { containerId: 'do_workspace' });
  assert.equal(response.status, SANDBOX_BLOCKED_STATUS);
  assert.equal(asked, 2);
});

class MemoryStorage implements SandboxPolicyStorage {
  private readonly values = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> { return this.values.get(key) as T | undefined; }
  async put<T>(key: string, value: T): Promise<void> { this.values.set(key, value); }
}

test('an engine host reaches no package registry and no GitHub, where a Sandbox between turns keeps its registry setting', async (t) => {
  const fetched: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Request) => { fetched.push(input.url); return new Response('ok'); }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });

  function sandbox(policy: SandboxPolicyState) {
    const calls: string[] = [];
    const stub: SandboxEgressStub = {
      async egressContext() { calls.push('egressContext'); return policy.egressContext(); },
      async getTurnId() { calls.push('getTurnId'); return policy.getTurnId(); },
      async recordPullRequestProgress() { calls.push('recordPullRequestProgress'); return true; },
    };
    return { calls, env: { SANDBOX: { idFromString: (id: string) => ({ id }), get: () => stub } } };
  }
  const npm = () => new Request('https://registry.npmjs.org/left-pad');
  const github = () => new Request('https://api.github.com/repos/Acme/Alpha/contents/README.md');

  const idle = sandbox(new SandboxPolicyState(new MemoryStorage()));
  assert.equal((await packageRegistrySandboxOutbound(npm(), idle.env, { containerId: 'do_idle' })).status, 200);

  const policy = new SandboxPolicyState(new MemoryStorage());
  assert.equal(await policy.claimEngineHost(), true);
  const engine = sandbox(policy);
  assert.equal((await packageRegistrySandboxOutbound(npm(), engine.env, { containerId: 'do_engine' })).status, SANDBOX_BLOCKED_STATUS);
  assert.equal((await githubSandboxOutbound(github(), engine.env, { containerId: 'do_engine' })).status, SANDBOX_BLOCKED_STATUS);
  assert.deepEqual(engine.calls, ['egressContext', 'egressContext'], 'one call each, as for a workspace');
  assert.deepEqual(fetched, ['https://registry.npmjs.org/left-pad']);
});

const bytesOf = (text: string) => new TextEncoder().encode(text);

async function scan(chunks: Uint8Array[], onReport: (report: unknown, passed: number) => Promise<void> | void = () => {}) {
  const reports: unknown[] = [];
  const passed: number[] = [];
  const scanner = usageScanner(async (report) => {
    reports.push(report);
    await onReport(report, passed.length);
  });
  const reading = (async () => {
    for await (const chunk of scanner.readable) passed.push(...chunk);
  })();
  const writer = scanner.writable.getWriter();
  for (const chunk of chunks) await writer.write(chunk);
  await writer.close();
  await reading;
  return { reports, passed: new Uint8Array(passed) };
}

test('the usage scanner reports started and final once and passes every byte, wherever the stream is split', async () => {
  for (const newline of ['\n', '\r\n']) {
    const stream = bytesOf(newline === '\n' ? STREAM : STREAM.replaceAll('\n\n', '\r\n\r\n').replaceAll(/(?<!\r)\n(?!\r)/g, '\r\n'));
    for (let at = 0; at <= stream.byteLength; at += 1) {
      const { reports, passed } = await scan([stream.slice(0, at), stream.slice(at)]);
      assert.deepEqual(reports, [STARTED, FINAL], `split at byte ${at}`);
      assert.deepEqual(passed, stream, `split at byte ${at}`);
    }
    const single = await scan(Array.from(stream, (byte) => new Uint8Array([byte])));
    assert.deepEqual(single.reports, [STARTED, FINAL], 'one byte at a time');
    assert.deepEqual(single.passed, stream, 'one byte at a time');
  }
});

test('the scanner holds the chunk that ends a reported event until its report is stored', async () => {
  const stream = bytesOf(STREAM);
  const text = new TextDecoder().decode(stream);
  const endOf = (type: string) => {
    const line = text.indexOf(`data: {"type":"${type}"`);
    return bytesOf(text.slice(0, text.indexOf('\n', line))).byteLength;
  };
  const passedAt: number[] = [];
  await scan(Array.from(stream, (byte) => new Uint8Array([byte])), async (_report, _passed) => {
    // Long enough for a chunk that was passed on too early to reach the reader.
    await new Promise((resolve) => setTimeout(resolve, 20));
    passedAt.push(_passed);
  });
  assert.deepEqual(passedAt, [endOf('message_start'), endOf('message_delta')],
    'at each report the reader holds everything before the newline that ends the event, and not the newline');
});

test('the scanner never reads a line longer than any usage event, split or whole, and still reads the events after it', async () => {
  // Shaped like a usage event, so reading it would show as a third report.
  const long = sse([{ type: 'message_delta', usage: { output_tokens: 997 }, pad: 'x'.repeat(80_000) }]);
  const [head, tail] = STREAM.split('event: content_block_stop') as [string, string];
  const stream = bytesOf(head + long + 'event: content_block_stop' + tail);
  for (const chunks of [[stream], [stream.slice(0, 1_000), stream.slice(1_000, 70_000), stream.slice(70_000)]]) {
    const { reports, passed } = await scan(chunks);
    assert.deepEqual(reports, [STARTED, FINAL], `${chunks.length} chunks`);
    assert.deepEqual(passed, stream);
  }
});
