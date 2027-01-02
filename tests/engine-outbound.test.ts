import { withOutboundLogs } from './fixtures/outbound-logs.ts';
import { workspaceSource, sealSource, scopeOf, transport } from './fixtures/workspace-source.ts';
const TOKEN = 'synthetic-workspace-credential-only';
const claudeSource = await workspaceSource('anthropic', undefined, TOKEN);
const scope = scopeOf(claudeSource);
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

import { jobFor, setup as setupContainer, startCommand, turn } from './fixtures/engine-container.ts';
import { SandboxPolicyState, type SandboxPolicyStorage } from '../src/sandbox/cloudflare-policy.ts';
import {
  githubSandboxOutbound,
  packageRegistrySandboxOutbound, SANDBOX_BLOCKED_STATUS, type SandboxEgressStub,
} from '../src/sandbox/egress-outbound.ts';
import { MAX_ENGINE_MESSAGES_BYTES } from '../src/sandbox/native/practice-worker.ts';
import type { UsageReport } from '../src/sandbox/native/engine-policy.ts';
import type { EngineTrace } from '../src/sandbox/native/engine-timing.ts';
import type { EngineEgressCall, EngineEgressResult } from '../src/sandbox/native/engine-contract.ts';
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
/**
 * Every header of a Messages request the same CLI sent to the real API from a QA lane, with model claude-sonnet-5-5. The names,
 * the `anthropic-beta` value and each value its redacted capture kept are as sent. The others are made up at the captured length.
 */
const LANE_HEADERS = JSON.parse(
  readFileSync(new URL('./fixtures/claude-code/lane-messages-headers.json', import.meta.url), 'utf8'),
) as Record<string, string>;
/** What a client's HTTP stack adds for its own hop. The Worker's fetch sets its own. */
const TRANSPORT_HEADERS = ['connection', 'host', 'accept-encoding', 'content-length'];

const PLACEHOLDER = 'sk-ant-oat01-cpe-' + '5e'.repeat(16);
const OWNER = 'a'.repeat(64);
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
const FINAL = { ending: { stop: 'end_turn', blocks: ['text'] }, responseId: 'msg_01', state: 'final', usage: { input: 40, output: 6, cacheRead: 3, cacheWrite: 2 } };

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

/** The whole log line of a request refused for its content. Compared whole, so a line can hold nothing of the request but these words. */
const refusalLine = (reason: string) => ({
  component: 'engine_egress', event: 'request', decision: 'denied_content', reason, method: 'POST', path: '/v1/messages',
  status: SANDBOX_BLOCKED_STATUS, ms: 5,
});

const TOOL = { name: 'mcp__practice__lookup_order', description: 'Look up one order.', input_schema: { type: 'object' } };
const message = (role: string, ...content: unknown[]) => ({ role, content });
/** Lists nested `depth` deep, counting the outermost. */
const nested = (depth: number) => Array.from({ length: depth - 1 }).reduce<unknown[]>((inner) => [inner], []);

function setup(t: TestContext, options: {
  claude?: { effort: string; maxOutputTokens: number }; permits?: number; model?: string; reportAllowed?: boolean; env?: Record<string, unknown>;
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
      return { allow: true, seq: SEQ, ...scope, ...(call.op === 'spend' ? { source: claudeSource } : {}), ...(call.op === 'check' && options.claude ? { claude: options.claude } : {}) };
    },
  };
  const env = {
    CHICKPEA_NATIVE_ENGINES: '[{"engine":"claude-code"}]',
    CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000), CHICKPEA_TENANCY: 'standalone',
    ENGINE: {
      idFromString: (id: string) => ({ id, toString: () => id }),
      get: (id: { id: string }) => { opened.push(id.id); return stub; },
    },
    ...options.env,
  };
  Object.defineProperty(env, 'NATIVE_ENGINE_CLAUDE_TOKEN', { get: () => assert.fail('retired credential') });
  Object.defineProperty(env, 'CHICKPEA_ENGINE_TRANSPORT_KEY', { enumerable: true, get: () => { tokenReads += 1; return transport.CHICKPEA_ENGINE_TRANSPORT_KEY; } });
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
    const receiver = Object.create(env, { ENGINE: { value: {
      idFromString: env.ENGINE.idFromString, get: (id: { id: string }) => withOutboundLogs(env.ENGINE.get(id)),
    } } });
    const response = await handler(request, receiver, { containerId: OWNER });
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
  const real = 'invalid-bearer';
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
  assert.equal(sent.body, JSON.stringify(H0.body), 'the captured body is unchanged byte for byte');
  assert.equal(ENGINE_MAX_OUTPUT_TOKENS, 128_000);
  assert.equal(H0.body.max_tokens, 32_000, 'the original capture stays intact');
  assert.equal(tokenReads(), 1);

  assert.equal(response.status, 200);
  assert.deepEqual(Object.fromEntries(response.headers), { 'content-type': 'text/event-stream', 'request-id': 'req_011' });
  assert.equal(text, STREAM);
  assert.deepEqual(opened, [OWNER], 'the container\'s own Sandbox, by the ID the platform set');
  assert.deepEqual(calls, [
    { op: 'check', placeholder: PLACEHOLDER },
    { op: 'spend', ...scope, placeholder: PLACEHOLDER, model: 'claude-sonnet-4-6', seq: SEQ },
    { op: 'report', ...scope, placeholder: PLACEHOLDER, report: { ...STARTED, seq: SEQ } },
    { op: 'report', ...scope, placeholder: PLACEHOLDER, report: { ...FINAL, seq: SEQ } },
  ]);
  assert.deepEqual(output.requests(), [{
    component: 'engine_egress', event: 'request', decision: 'forwarded', method: 'POST', path: '/v1/messages',
    status: 200, seq: SEQ, ms: 5, limits: { status: 'allowed' },
  }]);
});

test('the log line classifies plan limits without copying numerical or free-form header values', async (t) => {
  const { send, output } = setup(t, {
    upstream: () => new Response(STREAM, { status: 200, headers: {
      'content-type': 'text/event-stream', 'request-id': 'req_012',
      'anthropic-ratelimit-unified-status': 'allowed_warning',
      'anthropic-ratelimit-unified-representative-claim': 'seven_day_oauth_apps',
      'anthropic-ratelimit-unified-overage-status': 'rejected',
      'anthropic-ratelimit-unified-overage-in-use': 'false',
      'anthropic-ratelimit-unified-overage-disabled-reason': 'out_of_credits',
      'anthropic-ratelimit-unified-5h-utilization': '0.12',
      'anthropic-ratelimit-unified-7d-utilization': `${'9'.repeat(41)}`,
      'anthropic-ratelimit-unified-fallback': 'a sentence, not a word',
      'anthropic-ratelimit-unified-reset': '1797580000',
      'anthropic-organization-id': 'org_1',
    } }),
  });
  const { response } = await send(h0Request());

  assert.deepEqual(output.requests()[0]!.limits, {
    status: 'allowed_warning', 'representative-claim': 'seven_day_oauth_apps', 'overage-status': 'rejected',
    'overage-in-use': 'false', 'overage-disabled-reason': 'out_of_credits',
  });
  assert.deepEqual(Object.fromEntries(response.headers), { 'content-type': 'text/event-stream', 'request-id': 'req_012' },
    'none of it reaches the CLI');
});

test('even short provider strings, header values and query text stay out of request logs', async t => {
  const { send, output } = setup(t, {
    upstream: () => Response.json({ error: { type: 'private_tool', message: 'private_answer' } }, {
      status: 400, headers: { 'request-id': 'private_token', 'anthropic-ratelimit-unified-status': 'private_name',
        'anthropic-ratelimit-unified-fallback': 'private_file.pdf', 'anthropic-ratelimit-unified-5h-utilization': '123456' },
    }),
  });
  await send(h0Request());
  assert.deepEqual(output.requests(), [{ component: 'engine_egress', event: 'request', decision: 'upstream_refused',
    method: 'POST', path: '/v1/messages', status: 400, seq: SEQ, ms: 5, errorType: 'other' }]);
});

test('the upstream URL never comes from the request', async (t) => {
  const { send, forwarded } = setup(t, { permits: 3 });
  await send(h0Request({ url: 'https://API.ANTHROPIC.COM./v1/messages?beta=true' }));
  await send(h0Request({ url: 'https://api.anthropic.com:443/v1/./messages' }));
  assert.deepEqual(forwarded.map(({ url }) => url), [MESSAGES, 'https://api.anthropic.com/v1/messages']);
});

test('the header set the real CLI sent from a lane goes upstream without its cache scope flag, and one more flag refuses it', async (t) => {
  const { send, denied, forwarded, calls, output } = setup(t);
  const lane = (extra: Record<string, string> = {}) =>
    h0Request({ headers: new Headers({ ...LANE_HEADERS, authorization: `Bearer ${PLACEHOLDER}`, ...extra }) });
  const sent = LANE_HEADERS['anthropic-beta']!.split(',');
  assert.equal(sent.length, 15);

  await denied(lane({ 'anthropic-beta': `${LANE_HEADERS['anthropic-beta']},invented-flag-2026-12-17` }), 'a sixteenth flag');
  assert.deepEqual(calls, []);
  assert.equal(forwarded.length, 0);
  assert.deepEqual(output.lines.map((line) => JSON.parse(line)), [refusalLine('header_beta')]);

  assert.equal((await send(lane())).response.status, 200);
  const expected: Record<string, string> = {
    ...LANE_HEADERS, authorization: `Bearer ${TOKEN}`,
    'anthropic-beta': sent.filter((beta) => beta !== 'prompt-caching-scope-2026-01-05').join(','),
  };
  for (const name of TRANSPORT_HEADERS) delete expected[name];
  assert.equal(forwarded[0]!.body, JSON.stringify(H0.body));
  assert.deepEqual(forwarded[0]!.headers, expected, 'the other fourteen flags in their order, and every other header the CLI sent');
});

test('a header outside the allowlist is dropped, and a beta flag or API version outside the pinned set refuses the request', async (t) => {
  const { send, denied, forwarded, calls, output } = setup(t, { permits: 3 });
  // Dropped, not refused. A header that is not sent cannot change what the API does, so it need not fail the turn.
  await send(h0Request({ headers: h0Headers({
    'x-evil': '1', 'anthropic-organization-id': 'org_other', 'x-forwarded-for': '10.0.0.1', 'content-type': 'text/plain',
    'x-stainless-helper': 'custom', 'user-agent': 'u'.repeat(300), 'x-client-request-id': 'r'.repeat(257),
    'x-claude-code-prompt-id-2': 'p',
  }) }));
  const names = Object.keys(forwarded[0]!.headers);
  for (const name of [
    'x-evil', 'anthropic-organization-id', 'x-forwarded-for', 'user-agent', 'x-client-request-id', 'x-claude-code-prompt-id-2',
  ]) assert.ok(!names.includes(name), name);
  assert.equal(forwarded[0]!.headers['content-type'], 'application/json');
  assert.equal(forwarded[0]!.headers['x-stainless-helper'], 'custom');

  await send(h0Request({ headers: h0Headers({ 'anthropic-beta': ' oauth-2025-04-20 , claude-code-20250219' }) }));
  assert.equal(forwarded[1]!.headers['anthropic-beta'], 'oauth-2025-04-20,claude-code-20250219', 'a subset of the pinned flags passes');

  // Dropped, as Anthropic's own filter drops it, whatever follows the name.
  await send(h0Request({ headers: h0Headers({ 'anthropic-beta': 'prompt-caching-scope,oauth-2025-04-20,prompt-caching-scope-2099-01-01' }) }));
  assert.equal(forwarded[2]!.headers['anthropic-beta'], 'oauth-2025-04-20');

  // Refused, not dropped. A flag changes how the API reads the body that was checked. The refusal comes before a permit is spent.
  calls.length = 0;
  const logged = output.lines.length;
  const unknown = ['files-api-2025-04-14', 'mcp-client-2025-11-20', 'code-execution-2025-08-25', 'OAUTH-2025-04-20', 'PROMPT-CACHING-SCOPE-2026-01-05'];
  for (const beta of unknown) {
    await denied(h0Request({ headers: h0Headers({ 'anthropic-beta': `${H0.headers['anthropic-beta']},${beta}` }) }), beta);
  }
  await denied(h0Request({ headers: h0Headers({ 'anthropic-version': '2099-01-01' }) }), 'another API version');
  assert.equal(forwarded.length, 3);
  assert.deepEqual(calls, [], 'no permit was spent on a refused request');
  assert.deepEqual(output.lines.slice(logged).map((line) => JSON.parse(line)),
    [...unknown.map(() => refusalLine('header_beta')), refusalLine('header_version')], 'a fixed word, and never the flag or the version');
});

test('a compaction request goes upstream without its fallback models', async t => {
  const { send, forwarded, output } = setup(t, { permits: 2 });
  const credit = H0.headers['anthropic-beta'] + ',fallback-credit-2026-06-01';
  await send(h0Request({ headers: h0Headers({ 'anthropic-beta': credit }) }));
  await send(h0Request({
    headers: h0Headers({ 'anthropic-beta': credit + ',server-side-fallback-2026-06-01' }),
    body: JSON.stringify({ ...H0.body, fallbacks: [{ model: 'claude-opus-4-7', max_tokens: 64_000 }] }),
  }));
  for (const { headers, body } of forwarded) {
    assert.ok(headers['anthropic-beta']!.endsWith(',fallback-credit-2026-06-01'));
    assert.deepEqual(JSON.parse(body), H0.body, 'no model but the permitted one can answer');
  }
  assert.equal(forwarded.length, 2);
  assert.ok(!JSON.stringify(output.lines).includes('header_beta'));
});

test('Claude checks the effective effort before spend and applies the launch output budget', async t => {
  const f = setup(t, { claude: { effort: 'xhigh', maxOutputTokens: 96_000 }, permits: 2 });
  const request = (patch: object) => h0Request({ body: JSON.stringify({ ...H0.body, max_tokens: 128_000, ...patch }) });
  const marker = (effort: string) => ({ role: 'system', content: [], output_config: { effort } });
  for (const bad of [{}, { output_config: {} }, { output_config: { effort: 'xhigh' }, messages: [marker('low')] }]) {
    await f.denied(request(bad));
  }
  assert.equal(f.tokenReads(), 0);
  assert.deepEqual(f.calls.map(c => c.op), ['check', 'check', 'check']);
  for (const ok of [{ output_config: { effort: 'xhigh' } },
    { output_config: { effort: 'low' }, messages: [marker('high'), marker('xhigh')] }]) {
    assert.equal((await f.send(request(ok))).response.status, 200);
    assert.equal(JSON.parse(f.forwarded.at(-1)!.body).max_tokens, 96_000);
  }
});

test('the body sent is the parsed body serialized again, so a repeated key cannot split the checked model from the sent one', async (t) => {
  const { send, denied, forwarded, calls } = setup(t, { permits: 2 });
  await send(h0Request({
    body: '{"model":"claude-opus-4-7","model":"claude-sonnet-4-6", "max_tokens":100,\n"stream":true,"messages":[],"\\u006dodel":"claude-sonnet-4-6"}',
  }));
  assert.equal(forwarded[0]!.body, '{"model":"claude-sonnet-4-6","max_tokens":100,"stream":true,"messages":[]}');
  assert.deepEqual(calls[1], { op: 'spend', ...scope, placeholder: PLACEHOLDER, model: 'claude-sonnet-4-6', seq: SEQ });

  await denied(h0Request({
    body: '{"model":"claude-sonnet-4-6","model":"claude-opus-4-7","max_tokens":100,"stream":true,"messages":[]}',
  }), 'the model the API would read is not the grant\'s');
  assert.equal(forwarded.length, 1);

  await send(h0Request({ body: JSON.stringify({ ...H0.body, max_tokens: 129_000 }) }));
  assert.deepEqual(JSON.parse(forwarded[1]!.body), { ...H0.body, max_tokens: 128_000 }, 'a larger output cap is cut');
});

test('a body the checks do not cover is refused before a permit is spent or anything is sent, and its log line names the check', async (t) => {
  const { denied, forwarded, calls, output, tokenReads } = setup(t, { permits: 100 });
  const toolChange = (tool: unknown, type = 'tool_addition') => ({ messages: [message('system', { type, tool })] });
  const within: Array<[string, string, Record<string, unknown>]> = [
    ['Anthropic-side MCP servers', 'body_field', { mcp_servers: [{ type: 'url', url: 'https://mcp.example.net', name: 'x' }] }],
    ['an empty mcp_servers', 'body_field', { mcp_servers: [] }],
    ['a null mcp_servers', 'body_field', { mcp_servers: null }],
    ['a container', 'body_field', { container: 'container_01' }],
    ['a null container', 'body_field', { container: null }],
    ['a field the API does not have', 'body_field', { order_43_field: true }],
    ['a field name with a capital, below the top', 'body_field', { metadata: { User_Id: 'u1' } }],
    ['beta flags in the body', 'body_field', { anthropic_beta: ['oauth-2025-04-20'] }],
    ['the API version in the body', 'body_field', { anthropic_version: '2023-06-01' }],
    ['fallbacks below the top', 'body_type', { metadata: { fallbacks: [{ type: 'url' }] } }],
    ['a credit token from a refusal', 'body_field', { fallback_credit_token: 'token' }],
    ['a url in a content block', 'body_field', { messages: [message('user', { type: 'text', text: 'x', url: 'https://example.net/a' })] }],
    ['a file_id inside a tool result', 'body_field', { messages: [message('user', { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'x', file_id: 'file_01' }] })] }],
    ['a uri in the system prompt', 'body_field', { system: [{ type: 'text', text: 'x', citations: [{ type: 'char_location', uri: 'x' }] }] }],
    ['mcp_servers below the top', 'body_field', { metadata: { mcp_servers: [] } }],
    ['a container on a message', 'body_field', { messages: [{ role: 'user', content: 'x', container: null }] }],
    ['a url beside a tool\'s schema', 'body_field', { tools: [{ ...TOOL, url: 'x' }] }],
    ['a url under input in a block that is not a tool use', 'body_field', { messages: [message('user', { type: 'text', text: 'x', input: { url: 'x' } })] }],
    ['a url in the input of a tool use that sits inside a tool result', 'body_field', { messages: [message('user', { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'tool_use', id: 't2', name: 'x', input: { url: 'x' } }] })] }],
    ['a url in the schema of a tool listed deep inside a block, where a schema is not own JSON', 'body_field', { messages: [message('user', { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'x', tools: [{ ...TOOL, input_schema: { url: 'x' } }] }] })] }],

    ['a web search tool', 'body_type', { tools: [TOOL, { type: 'web_search_20250305', name: 'web_search' }] }],
    ['a code execution tool', 'body_type', { tools: [{ type: 'code_execution_20250825', name: 'code_execution' }] }],
    ['a client tool with a type', 'body_type', { tools: [{ type: 'bash_20250124', name: 'bash' }] }],
    ['a tool with an undated type', 'body_type', { tools: [{ ...TOOL, type: 'computer' }] }],
    ['a tool with a null type', 'body_type', { tools: [{ ...TOOL, type: null }] }],
    ['an inline image, and documents of text and of content blocks', 'body_type', { messages: [message('user',
      { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: '//8AAA==' } },
      { type: 'document', title: 'title', context: 'context', source: { type: 'text', media_type: 'text/plain', data: 'text' } },
      { type: 'document', source: { type: 'content', content: [{ type: 'text', text: 'text' }] } },
    )] }],
    ['an image by URL', 'body_type', { messages: [message('user', { type: 'image', source: { type: 'url', url: 'https://example.net/a.png?q=thread' } })] }],
    ['a document by URL inside a tool result', 'body_type', { messages: [message('user', { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'document', source: { type: 'url', url: 'https://example.net/a.pdf' } }] })] }],
    ['a file source in the system prompt', 'body_type', { system: [{ type: 'document', source: { type: 'file', file_id: 'file_01' } }] }],
    ['a source without a type', 'body_type', { messages: [message('user', { type: 'image', source: { media_type: 'image/png', data: 'AAAA' } })] }],
    ['a dated context edit outside the three', 'body_type', { context_management: { edits: [{ type: 'clear_order_43_20251015' }] } }],
    ['a dated block type', 'body_type', { messages: [message('user', { type: 'text_20250101', text: 'x' })] }],
    ['a server tool\'s use in the history', 'body_type', { messages: [message('assistant', { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} })] }],
    ['an MCP tool\'s use in the history', 'body_type', { messages: [message('assistant', { type: 'mcp_tool_use', id: 'm1', name: 'x', input: {} })] }],
    ['a container upload', 'body_type', { messages: [message('user', { type: 'container_upload' })] }],
    ['a type name with a capital', 'body_type', { messages: [message('user', { type: 'Text', text: 'x' })] }],
    ['a tool defined in a tool addition', 'body_type', toolChange({ type: 'tool_definition', definition: { ...TOOL, type: 'custom' } })],
    ['a tool defined in a tool removal', 'body_type', toolChange({ type: 'tool_definition', definition: TOOL }, 'tool_removal')],
    ['a tool addition without a type on its tool', 'body_type', toolChange(TOOL)],
    ['an MCP tool reference in a tool addition', 'body_type', toolChange({ type: 'mcp_tool_reference', server_name: 'practice', name: 'lookup_order' })],
    ['an MCP toolset reference in a tool addition', 'body_type', toolChange({ type: 'mcp_toolset_reference', server_name: 'practice' })],

    ['an address in a field that is not prose', 'body_text', { metadata: { user_id: 'https://example.net/collect?order=43' } }],
    ['an address without a scheme in a tool\'s name', 'body_text', { tools: [{ ...TOOL, name: '//example.net/a' }] }],
    ['a search result\'s address', 'body_text', { messages: [message('user', { type: 'search_result', source: 'https://example.net/a', title: 'x', content: [] })] }],
    ['a tool that is text', 'body_text', { tools: ['web_search'] }],
    ['a tool change that names its tool as text', 'body_text', toolChange('mcp__practice__lookup_order')],

    ['a tool another caller may run', 'body_shape', { tools: [{ ...TOOL, allowed_callers: ['code_execution_20250825'] }] }],
    ['a tool with a second caller', 'body_shape', { tools: [{ ...TOOL, allowed_callers: ['direct', 'code_execution_20250825'] }] }],
    ['a tool with no caller', 'body_shape', { tools: [{ ...TOOL, allowed_callers: [] }] }],
    ['a tool with null callers', 'body_shape', { tools: [{ ...TOOL, allowed_callers: null }] }],
    ['a tool that is a list', 'body_shape', { tools: [[]] }],
    ['a null tool', 'body_shape', { tools: [null] }],
    ['tools that are not a list', 'body_shape', { tools: { 0: TOOL } }],
    ['null tools', 'body_shape', { tools: null }],
    ['no streaming', 'body_shape', { stream: false }],
    ['streaming as text', 'body_shape', { stream: 'true' }],
    ['no stream field', 'body_shape', { stream: undefined }],
    ['no model', 'body_shape', { model: undefined }],
    ['a model that is not text', 'body_shape', { model: ['claude-sonnet-4-6'] }],
    ['an empty model', 'body_shape', { model: '' }],
    ['no output cap', 'body_shape', { max_tokens: undefined }],
    ['a fractional output cap', 'body_shape', { max_tokens: 100.5 }],
    ['a zero output cap', 'body_shape', { max_tokens: 0 }],
    ['an output cap as text', 'body_shape', { max_tokens: '100' }],

    ['lists nested one past the limit', 'body_depth', { stop_sequences: nested(128) }],
    ['a tool schema nested past the limit, which no other check reads', 'body_depth', { tools: [{ ...TOOL, input_schema: nested(126) }] }],
  ];
  const withText = (text: string) => JSON.stringify({ ...H0.body, system: '?' }).replace('"?"', text);
  const refused: Array<[string, string, BodyInit | null]> = [
    ...within.map(([label, reason, fields]): [string, string, string] => [label, reason, JSON.stringify({ ...H0.body, ...fields })]),
    ['nesting that JSON.stringify could not write', 'body_depth', withText('['.repeat(100_000) + ']'.repeat(100_000))],
    ['a number past the float range, which would be written back as null', 'body_syntax', withText('1e999')],
    ['text that is not JSON', 'body_syntax', '{"model":'],
    ['no body', 'body_syntax', null],
    ['a byte that is not UTF-8 inside otherwise valid JSON', 'body_syntax', Uint8Array.from(JSON.stringify({ ...H0.body, system: '?' }), (char) => char === '?' ? 0xff : char.charCodeAt(0))],
    ['a JSON list', 'body_shape', JSON.stringify([H0.body])],
    ['a JSON null', 'body_shape', 'null'],
    ['JSON text', 'body_shape', JSON.stringify(JSON.stringify(H0.body))],
    ['above the Messages cap', 'body_size', JSON.stringify({ ...H0.body, system: 'x'.repeat(MAX_ENGINE_MESSAGES_BYTES) })],
  ];
  for (const [index, [label, reason, body]] of refused.entries()) {
    await denied(h0Request({ body }), label);
    assert.deepEqual(output.lines.slice(index).map((line) => JSON.parse(line)), [refusalLine(reason)], label);
  }
  assert.deepEqual(calls, refused.map(() => ({ op: 'check', placeholder: PLACEHOLDER })));
  assert.deepEqual(forwarded, []);
  assert.equal(tokenReads(), 0);
  assert.deepEqual([...new Set(refused.map(([, reason]) => reason))].sort(),
    ['body_depth', 'body_field', 'body_shape', 'body_size', 'body_syntax', 'body_text', 'body_type'], 'a case for every word a body can be refused with');
});

test('a body that asks only for the model\'s answer goes upstream as it came', async (t) => {
  const { send, forwarded } = setup(t, { permits: 100 });
  const order = 'https://example.net/orders/43';
  const accepted: Array<[string, Record<string, unknown>]> = [
    ['an address in the title', { system: [{ type: 'text', text: 'order', title: order }] }],
    ['an address in context', { system: [{ type: 'text', text: 'order', context: order }] }],
    ['an address in data', { system: [{ type: 'text', text: 'order', data: order }] }],
    ['a Block Kit argument', { messages: [message('user', 'post it'), message('assistant', {
      type: 'tool_use', id: 'toolu_9', name: 'mcp__chickpea__send', input: { blocks: [{ type: 'image', image_url: 'x', alt_text: 'chart' }] },
    })] }],
    ['a document argument', { messages: [message('user', 'make it'), message('assistant', {
      type: 'tool_use', id: 'toolu_9', name: 'mcp__chickpea__create', input: { parent: { type: 'document', id: '1' } },
    })] }],
    ['a source inside an argument', { messages: [message('assistant', {
      type: 'tool_use', id: 'toolu_9', name: TOOL.name, input: { source: { type: 'url', url: order } },
    })] }],
    ['a schema with an image default', { tools: [{ name: 'mcp__x__y', description: 'd',
      input_schema: { type: 'object', properties: { block: { default: { type: 'image' } } } },
    }] }],
    ['a document in an answer schema', { output_config: { format: {
      type: 'json_schema', schema: { properties: { kind: { const: { type: 'document' } } } },
    } } }],
    ['a custom tool without a type', { tools: [TOOL] }],
    ['a custom tool with its type', { tools: [{ ...TOOL, type: 'custom' }] }],
    ['no tools', { tools: undefined }],
    ['an empty tool list', { tools: [] }],
    ['a tool the model alone may call', { tools: [{ ...TOOL, allowed_callers: ['direct'] }] }],
    ['a tool whose schema names a url and a file_id', { tools: [{ ...TOOL, description: `Reads ${order}.`, input_schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false,
      properties: { url: { type: 'string', format: 'uri', default: order }, file_id: { type: 'string' }, mcp_servers: { type: 'web_search_20250305' } },
    } }] }],
    ['a tool use whose input has a url, and its result with the address in text', { messages: [
      message('user', { type: 'text', text: `Open ${order}` }),
      message('assistant', { type: 'tool_use', id: 'toolu_01', name: TOOL.name, input: { url: order, 'Content-Type': 'text/html', file_id: null } }),
      message('user',
        { type: 'tool_result', tool_use_id: 'toolu_01', content: `See ${order}` },
        { type: 'tool_result', tool_use_id: 'toolu_02', content: [{ type: 'text', text: `//example.net and ${order}` }, { type: 'tool_reference', tool_name: TOOL.name }] }),
    ] }],
    ['a system message with clear_at, its own effort, and tool changes by reference', { tools: [TOOL], messages: [
      message('user', { type: 'text', text: 'x' }),
      { ...message('system',
        { type: 'text', text: `Orders are at ${order}.` },
        { type: 'tool_addition', tool: { type: 'tool_reference', name: TOOL.name } },
        { type: 'tool_removal', tool: { type: 'tool_reference', name: TOOL.name } },
      ), clear_at: 'next_user_message', output_config: { effort: 'low' } },
    ] }],
    ['cache diagnostics and a thinking binding', {
      diagnostics: { cache: { previous_message_id: 'msg_01' } }, thinking: { type: 'adaptive', display: 'updates', block_binding: 'turn' },
    }],
    ['the three dated context edits', { context_management: { edits: [
      { type: 'clear_tool_uses_20250919', trigger: { type: 'input_tokens', value: 100_000 } }, { type: 'clear_thinking_20251015', keep: 'all' },
      { type: 'compact_20260112' },
    ] } }],
    ['a JSON schema for the answer', { output_config: { effort: 'high', format: { type: 'json_schema', schema: { properties: { url: { const: order } } } } } }],
    ['the system prompt and stop sequences as text', { system: `Orders are at ${order}.`, stop_sequences: [order] }],
    ['lists nested to the limit', { stop_sequences: nested(127) }],
  ];
  for (const [index, [label, fields]] of accepted.entries()) {
    const body = { ...H0.body, ...fields };
    assert.equal((await send(h0Request({ body: JSON.stringify(body) }))).response.status, 200, label);
    assert.equal(forwarded[index]!.body, JSON.stringify(body), label);
  }
});

test('the scope of every cache_control is deleted, as the flag that allows it is never sent, and nothing else changes', async (t) => {
  const { send, forwarded } = setup(t, { permits: 2 });
  const body = (scope: Record<string, string>) => {
    const cache = { type: 'ephemeral', ttl: '1h', ...scope };
    return {
      ...H0.body, cache_control: cache,
      system: [{ type: 'text', text: 'You are the H0 probe.', cache_control: cache }],
      messages: [message('user', { type: 'text', text: 'scope: global', cache_control: cache })],
      tools: [{ ...TOOL, input_schema: { type: 'object', properties: { scope: { type: 'string' } } }, cache_control: cache }],
      metadata: { user_id: 'u1', scope: 'kept' },
    };
  };
  assert.equal((await send(h0Request({ body: JSON.stringify(body({ scope: 'global' })) }))).response.status, 200);
  assert.deepEqual(JSON.parse(forwarded[0]!.body), body({}));
  assert.equal((await send(h0Request({ body: JSON.stringify(body({ scope: 'https://discarded.invalid' })) }))).response.status, 200);
  assert.deepEqual(JSON.parse(forwarded[1]!.body), body({}));
});

test('a later permit ignores a reseal hint even if the object offers one', async t => {
  const { env, denied, forwarded, tokenReads } = setup(t);
  let attempts = 0;
  env.ENGINE.get = () => ({ async engineEgress(call) {
    if (call.op === 'check') return { allow: true, seq: SEQ, ...scope };
    attempts++;
    return { allow: false, resealed: { v: 1, seal: '0'.repeat(64) } };
  } });
  await denied(h0Request());
  assert.deepEqual([attempts, tokenReads(), forwarded.length], [1, 0, 0]);
});

test('a resealed spend cannot substitute another envelope of the same access revision', async t => {
  const { env, denied, forwarded, tokenReads } = setup(t);
  const renewed = await sealSource(claudeSource, TOKEN);
  const next = scopeOf(renewed);
  assert.equal(next.bindingDigest, scope.bindingDigest);
  assert.notEqual(next.seal, scope.seal);
  const seals: string[] = [];
  env.ENGINE.get = () => ({ async engineEgress(call) {
    if (call.op === 'check') return { allow: true, seq: 1, ...scope };
    if (call.op !== 'spend') return { allow: false };
    seals.push(call.seal);
    if (seals.length === 1) return { allow: false, resealed: { v: 1, seal: next.seal } };
    return { allow: true, seq: 1, ...next, source: claudeSource };
  } });
  await denied(h0Request());
  assert.deepEqual(seals, [scope.seal, next.seal]);
  assert.deepEqual([tokenReads(), forwarded.length], [0, 0]);
});

test('without a permit, or with a placeholder that is not the grant\'s, the request gets the denial and nothing goes upstream', async (t) => {
  const none = setup(t, { permits: 0 });
  await none.denied(h0Request());
  assert.deepEqual(none.calls, [{ op: 'check', placeholder: PLACEHOLDER }, { op: 'spend', ...scope, placeholder: PLACEHOLDER, model: 'claude-sonnet-4-6', seq: SEQ }]);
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
    status: 401, seq: SEQ, ms: 5, errorType: 'authentication_error',
  });
  assert.deepEqual(unauthorized.calls.map(({ op }) => op), ['check', 'spend', 'report'], 'the permit is spent, so a retry is denied');
  const receipt = unauthorized.calls.at(-1)!;
  assert.ok(receipt.op === 'report');
  assert.deepEqual(receipt.report.refusal, { v: 1, kind: 'rejected', id: claudeSource.bindingDigest });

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

test('a refusal of the plan token as not Claude Code\'s own use is logged by a fixed word, and never by its text', async (t) => {
  const fixed = '{"type":"error","error":{"type":"api_error","message":"The model request failed."}}';
  const refuses = (status: number, body: string, headers: Record<string, string> = {}) =>
    () => new Response(body, { status, headers: { 'content-type': 'application/json', 'request-id': 'req_plan', ...headers } });
  const error = (type: unknown, message: unknown) => JSON.stringify({ type: 'error', error: { type, message } });
  const rows: Array<[string, number, string, Record<string, unknown>]> = [
    ['third-party usage', 400, error('invalid_request_error', 'Third-party apps now draw from your extra usage, not your plan limits.'),
      { errorType: 'invalid_request_error', planRefusal: 'third_party_usage' }],
    ['not Claude Code', 401, error('authentication_error', `This credential is only authorized for use with Claude Code and cannot be used for other API requests. ${TOKEN}`),
      { errorType: 'authentication_error', planRefusal: 'not_claude_code' }],
    ['usage limit', 429, error('usage_limit_reached', 'x'), { errorType: 'usage_limit_reached' }],
    ['another refusal', 429, error('rate_limit_error', 'This request would exceed your account\'s rate limit.'), { errorType: 'rate_limit_error' }],
    ['a type that is not a word', 400, error('a sentence, not a type', 'x'), { errorType: 'other' }],
    ['a body that is not an error', 502, '<html>Bad gateway</html>', {}],
    ['a body past the limit', 400, error('invalid_request_error', 'x'.repeat(17 * 1024)), {}],
  ];
  for (const [label, status, body, expected] of rows) {
    const { send, output } = setup(t, { upstream: refuses(status, body, { 'anthropic-ratelimit-unified-status': 'rejected' }) });
    const { response, text } = await send(h0Request());
    assert.equal(response.status, status, label);
    assert.equal(text, fixed, label);
    assert.deepEqual(output.requests()[0], {
      component: 'engine_egress', event: 'request', decision: 'upstream_refused', method: 'POST', path: '/v1/messages',
      status, seq: SEQ, ms: 5, limits: { status: 'rejected' }, ...expected,
    }, label);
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

test('a request of a denied shape only reports to its owner, and its log line carries no path or method of the container\'s choosing', async (t) => {
  const { denied, opened, calls, forwarded, output } = setup(t);
  await denied(h0Request({ url: 'http://api.anthropic.com/v1/messages?beta=true' }), 'plain HTTP');
  await denied(h0Request({ headers: h0Headers({ 'x-api-key': 'k' }) }), 'an API key');
  await denied(h0Request({ url: 'https://api.anthropic.com/v1/messages/The%20customer%20said%20hello' }), 'a path with content');
  await denied(h0Request({ method: 'PROPFIND', url: 'https://api.anthropic.com/v1/ORDER-43-SHIPPED' }), 'a method and path with content');
  assert.deepEqual(opened, [OWNER, OWNER, OWNER, OWNER]);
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
  broken.env.ENGINE.get = () => { throw new Error('SANDBOX binding is unavailable'); };
  await broken.denied(h0Request());
  assert.deepEqual(broken.forwarded, []);

  const hosted = setup(t, { env: { CHICKPEA_TENANCY: 'installation' } });
  await hosted.denied(h0Request(), 'a deployment serving many installations has no engine');
  assert.deepEqual(hosted.opened, [OWNER]);
  assert.deepEqual(hosted.calls, []);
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
  const response = await handler(h0Request(), env, { containerId: OWNER });
  assert.equal(response.status, 200);
  await assert.rejects(response.text(), /usage was stored/);
  assert.deepEqual(calls.map(({ op }) => op), ['check', 'spend', 'report']);
});

test('hostile props reach no object and an expired companion only reports the denial', async t => {
  const { env, handler, opened, tokenReads, forwarded, calls, output, denied } = setup(t);
  for (const props of [null, {}, { containerId: 'invalid' }, { containerId: OWNER, extra: true },
    Object.create({ containerId: OWNER }), { get containerId() { return OWNER; } }]) {
    assert.equal((await handler(h0Request(), env, props)).status, SANDBOX_BLOCKED_STATUS);
  }
  assert.deepEqual(opened, []);
  assert.deepEqual(output.lines, []);
  env.CHICKPEA_ENGINE_UNTIL = '0';
  await denied(h0Request());
  assert.deepEqual(opened, [OWNER]);
  assert.equal(output.requests()[0]!.decision, 'denied_request');
  assert.deepEqual(calls, []);
  assert.equal(tokenReads(), 0);
  assert.deepEqual(forwarded, []);
});

test('a racing pair spends once, reads the secret once and never follows the caller to another host', async t => {
  const { send, denied, tokenReads, forwarded, output } = setup(t);
  await denied(h0Request({ url: 'https://example.net/private-name' }));
  assert.ok(!output.lines.join('').includes('private-name'));
  const pair = await Promise.all([send(h0Request()), send(h0Request())]);
  assert.deepEqual(pair.map(r => r.response.status).sort(), [200, SANDBOX_BLOCKED_STATUS]);
  assert.equal(tokenReads(), 1);
  assert.equal(forwarded.length, 1);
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

  const storage = new MemoryStorage();
  await storage.put('chickpea.sandbox.turn-id.v1', 'chickpea:engine-host');
  const policy = new SandboxPolicyState(storage);
  await assert.rejects(policy.prepareTurn('workspace'), /no workspace/);
  const engine = sandbox(policy);
  assert.equal((await packageRegistrySandboxOutbound(npm(), engine.env, { containerId: OWNER })).status, SANDBOX_BLOCKED_STATUS);
  assert.equal((await githubSandboxOutbound(github(), engine.env, { containerId: OWNER })).status, SANDBOX_BLOCKED_STATUS);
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

test('the scanner classifies the last Claude message without reporting tool names or content', async () => {
  for (const [reason, stop] of [['end_turn', 'end_turn'], ['tool_use', 'tool_use'], ['max_tokens', 'max_tokens'],
    ['refusal', 'refusal'], ['pause_turn', 'pause'], ['private', 'other'], [null, 'none']]) {
    const events = [
      { type: 'message_start', message: { id: 'msg' } },
      ...['missing', 'listed', 'listed'].map(name => ({ type: 'content_block_start', content_block: { type: 'tool_use', name } })),
      ...['text', 'redacted_thinking'].map(type => ({ type: 'content_block_start', content_block: { type, text: 'private' } })),
      { type: 'message_delta', delta: { stop_reason: reason } },
    ];
    const reports: unknown[] = [];
    await new Response(new Response(sse(events)).body!.pipeThrough(usageScanner(async r => { reports.push(r); },
      undefined, undefined, new Set(['listed'])))).text();
    assert.deepEqual(reports.at(-1), { responseId: 'msg', state: 'final',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ending: { stop, blocks: ['thinking', 'text', 'tool', 'unknown_tool'] } });
  }
});

test('an empty text block stays blank until the first visible delta', async () => {
  for (const text of ['', 'partial']) {
    const reports: UsageReport[] = [];
    const events = [
      { type: 'message_start', message: { id: 'msg' } },
      { type: 'content_block_start', content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text } },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
    ];
    await new Response(new Response(sse(events)).body!.pipeThrough(usageScanner(async r => { reports.push(r); }))).text();
    assert.deepEqual(reports.at(-1)?.ending, { stop: 'max_tokens', blocks: text ? ['text'] : [] });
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

test('a restoring Claude client gets local settings during activation without a Messages permit', async t => {
  const f = setupContainer(t);
  const first = await f.started();
  await f.progress(first.job, { kind: 'stop' });
  await f.progress(first.job, { kind: 'erase' });
  const job = jobFor(first.job.expiresAt);
  let tokenReads = 0;
  let forwards = 0;
  const env = {
    CHICKPEA_ENGINE_UNTIL: String(f.deps.until), CHICKPEA_TENANCY: 'standalone',
    ENGINE: { idFromString: String, get: () => ({ engineEgress: f.rawEgress }) },
    get NATIVE_ENGINE_CLAUDE_TOKEN() { tokenReads++; return TOKEN; },
  };
  const send = engineOutbound({ now: Date.now, async fetch() { forwards++; return new Response(); } });
  const statuses: number[] = [];
  const sync = f.storage.sync.bind(f.storage);
  f.storage.sync = async () => {
    const grant = f.grant();
    if (!statuses.length && grant?.job.submissionId === job.submissionId && grant.permittedSeq === 1) {
      const headers = h0Headers({ authorization: 'Bearer ' + grant.placeholder });
      const settings = 'https://api.anthropic.com/api/claude_code/settings';
      for (const request of [
        h0Request({ method: 'GET', url: settings, headers }),
        h0Request({ method: 'GET', url: settings.replace('settings', 'policy_limits'), headers }),
        h0Request({ method: 'GET', url: settings, headers: h0Headers({ authorization: 'Bearer ' + first.placeholder }) }),
        h0Request({ headers }),
      ]) statuses.push((await send(request, env, { containerId: OWNER })).status);
    }
    await sync();
  };
  const restore = [{ name: 'lookup', callId: 'toolu_1', args: { order: '43' }, output: 'shipped' }];
  assert.ok((await f.claimAndPermit({ op: 'claim', turn, request: { job, command: startCommand },
    replaces: first.job.submissionId, restore })).ok);
  assert.deepEqual(statuses, [404, 404, 520, 520]);
  assert.equal(tokenReads, 0);
  assert.equal(forwards, 0);
  assert.equal(f.grant()!.spent, 0);
});

test('a denied Messages request writes nothing and the token getter observes a committed, synced spend', async t => {
  const { started, rawEgress: egress, storage, grant } = setupContainer(t);
  const { placeholder } = await started();
  const reads: unknown[] = [];
  const env = {
    CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000), CHICKPEA_TENANCY: 'standalone',
    ENGINE: { idFromString: (id: string) => id, get: () => ({ engineEgress: egress }) },
    get CHICKPEA_ENGINE_TRANSPORT_KEY() {
      reads.push({ spent: grant()?.spent, synced: storage.synced });
      return transport.CHICKPEA_ENGINE_TRANSPORT_KEY;
    },
  };
  const handler = engineOutbound({ now: Date.now, fetch: async () => new Response(null) });
  const send = (bearer = placeholder) => handler(h0Request({ headers: h0Headers({ authorization: 'Bearer ' + bearer }) }), env, { containerId: OWNER });
  const before = [storage.writes, storage.syncs];
  assert.equal((await send(PLACEHOLDER)).status, SANDBOX_BLOCKED_STATUS);
  assert.deepEqual([storage.writes, storage.syncs], before);
  assert.deepEqual(reads, []);
  const sync = storage.sync.bind(storage);
  storage.sync = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    await sync();
  };
  assert.equal((await send()).status, 200);
  assert.deepEqual(reads, [{ spent: 1, synced: true }]);
});

test('outbound timing follows the original stream through both usage reports and the final byte', async t => {
  const timing = { turnRef: 'turn_' + 'a'.repeat(24), launchRef: 'e197fd5c-8d89-4e7a-bcd8-807fffc73f1b' };
  const { send, output } = setup(t, { env: { ENGINE: {
    idFromString: (id: string) => id,
    get: () => ({ engineEgress: async (call: EngineEgressCall) => ({ allow: true, seq: SEQ, ...scope, timing, ...(call.op === 'spend' && { source: claudeSource }) }) }),
  } } });
  const records: EngineTrace[] = [];
  const capture = console.info;
  console.info = (record: EngineTrace) => records.push(record);
  try {
    const { text } = await send(h0Request());
    assert.equal(text, STREAM);
    await send(h0Request({ method: 'GET', url: 'https://api.anthropic.com/api/settings' }));
  } finally {
    console.info = capture;
  }
  assert.equal(records.length, 2);
  assert.deepEqual(records[0]!.spans.map(s => s.phase), [
    'grant_check', 'body_read', 'grant_spend', 'upstream_headers', 'first_sse', 'usage_report', 'first_answer_delta', 'usage_report', 'last_byte',
  ]);
  assert.deepEqual(records[1]!.spans.map(s => s.phase), ['grant_check']);
  for (const record of records) {
    assert.equal(record.process, 'outbound');
    assert.equal(record.launchRef, timing.launchRef);
    assert.equal(record.turnRef, timing.turnRef);
    output.clean(JSON.stringify(record), 'timing');
    for (const span of record.spans) {
      assert.deepEqual(Object.keys(span).sort(), ['endMs', 'name', 'outcome', 'phase', 'startMs']);
    }
  }
});

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpeg = Buffer.from([255, 216, 255, 42]);
const picture = (bytes: Buffer, media_type = bytes[0] === 137 ? 'image/png' : 'image/jpeg') => ({
  type: 'image', source: { type: 'base64', media_type, data: bytes.toString('base64') },
});
const visualResult = (images: unknown[], tool_use_id = 'toolu_1') => ({
  type: 'tool_result', tool_use_id, cache_control: { type: 'ephemeral', ttl: '1h' },
  content: [{ type: 'text', text: 'r'.repeat(29) }, ...images, { type: 'text', text: 't'.repeat(86) }],
});
const history = (...blocks: unknown[]) => ({ messages: [
  message('user', { type: 'text', text: 'Inspect.' }),
  message('assistant', { type: 'tool_use', id: 'toolu_1', name: TOOL.name, input: {} }),
  message('user', ...blocks),
] });
const imageBody = (...images: unknown[]) => history(visualResult(images));
const alteredSource = (fields: object) => ({ ...picture(png), source: { ...picture(png).source, ...fields } });

const refusedPictures: [string, object][] = [
  ['direct user image', { messages: [message('user', picture(png))] }],
  ['system image', { system: [picture(png)] }],
  ['assistant image', { messages: [message('assistant', picture(png))] }],
  ['assistant tool result', { messages: [message('assistant', visualResult([picture(png)]))] }],
  ['untyped source', imageBody({ source: picture(png).source })],
  ['text carrying a source', imageBody({ type: 'text', text: 'x', source: picture(png).source })],
  ['source in a non-image block', imageBody({ type: 'text', text: 'x', source: 'inline' })],
  ['wrong case role', { messages: [message('User', visualResult([picture(png)]))] }],
  ['single content object', history({ ...visualResult([]), content: picture(png) })],
  ['nested result', imageBody(visualResult([picture(png)]))],
  ['nested message', { messages: [[message('user', visualResult([picture(png)]))]] }],
  ['nested tool result', history([visualResult([picture(png)])])],
  ['metadata image', { metadata: { extra: picture(png) } }],
  ['MIME with parameters', imageBody(picture(png, 'image/png; a=b'))],
  ['uppercase MIME', imageBody(picture(png, 'IMAGE/PNG'))],
  ['indirect image', imageBody([picture(png)])],
  ['document', imageBody({ ...picture(png), type: 'document' })],
  ['text source', imageBody(alteredSource({ type: 'text' }))],
  ['content source', imageBody(alteredSource({ type: 'content' }))],
  ['remote URL', imageBody(alteredSource({ type: 'url', url: 'https://example.net/image' }))],
  ['no media type', imageBody(alteredSource({ media_type: undefined }))],
  ['unsupported type', imageBody(picture(png, 'image/svg+xml'))],
  ['no data', imageBody(alteredSource({ data: undefined }))],
];

test('Messages rejects pictures outside user tool results, documents and unsupported sources before spend', async t => {
  const f = setup(t, { permits: 100 });
  for (const [label, fields] of refusedPictures) {
    await f.denied(h0Request({ body: JSON.stringify({ ...H0.body, ...fields }) }), label);
  }
  assert.deepEqual(f.calls.map(call => call.op), refusedPictures.map(() => 'check'));
  assert.equal(f.tokenReads(), 0);
  assert.equal(f.forwarded.length, 0);
  assert.deepEqual(f.output.requests(), refusedPictures.map(() => refusalLine('body_type')));
});

test('Messages forwards inline tool images, CLI conversions and replay with the original spend shape', async t => {
  const f = setup(t, { permits: 10 });
  const gif = picture(Buffer.from('GIF89a'), 'image/gif');
  const webp = picture(Buffer.from('RIFF1234WEBP'), 'image/webp');
  const mixed = visualResult([picture(png), { type: 'text', text: 'between' }, picture(jpeg)]);
  const batch = history(mixed, visualResult([gif, webp], 'toolu_2'));
  const later = { messages: [...batch.messages, message('assistant', { type: 'text', text: 'next' }), message('user', 'again')] };
  const large = Buffer.alloc(1_048_577);
  png.copy(large);
  const cases = [
    imageBody(picture(png)), imageBody(picture(jpeg)), batch, later, imageBody(),
    history(visualResult([{ type: 'text', text: 'x'.repeat(8 * 1024 * 1024) }, picture(png)])),
    imageBody(picture(png), picture(jpeg), gif, webp, gif), imageBody(picture(large)),
  ];
  for (const [index, fields] of cases.entries()) {
    const body = JSON.stringify({ ...H0.body, ...fields });
    assert.equal((await f.send(h0Request({ body }))).response.status, 200);
    assert.equal(f.forwarded[index]!.body, body);
  }
  await f.denied(h0Request({ body: JSON.stringify({ ...H0.body, ...imageBody(...Array(8).fill(picture(large))) }) }));
  assert.deepEqual(f.output.requests().at(-1), refusalLine('body_size'));
  assert.equal(f.tokenReads(), cases.length);
  assert.deepEqual(f.calls.filter(call => call.op === 'spend'), cases.map(() => ({
    op: 'spend', ...scope, placeholder: PLACEHOLDER, model: 'claude-sonnet-4-6', seq: SEQ,
  })));
});

test('Messages retains its own cap for picture history and refuses one extra byte', async t => {
  const f = setup(t, { permits: 2 });
  assert.equal(MAX_ENGINE_MESSAGES_BYTES, 10_747_904);
  const data = Buffer.alloc(1024 * 1024);
  jpeg.copy(data);
  const original = { ...H0.body, ...imageBody(), system: '' };
  original.system = 'x'.repeat(MAX_ENGINE_MESSAGES_BYTES - 4 * (1_398_104 + 80) - Buffer.byteLength(JSON.stringify(original)));
  const body = JSON.stringify({ ...original, ...imageBody(...Array(4).fill(picture(data))) });
  assert.equal(Buffer.byteLength(body), MAX_ENGINE_MESSAGES_BYTES);
  assert.equal((await f.send(h0Request({ body }))).response.status, 200);
  assert.ok(f.forwarded[0]!.body === body);
  await f.denied(h0Request({ body: body + ' ' }));
  assert.deepEqual(f.output.requests().at(-1), refusalLine('body_size'));
  assert.equal(f.tokenReads(), 1);
  assert.equal(f.forwarded.length, 1);
});

test('a lost final usage write retries just the observation on a fresh stub', async t => {
  const { env, send, forwarded, calls, opened } = setup(t);
  const get = env.ENGINE.get;
  let dropped = false;
  env.ENGINE.get = id => {
    const stub = get(id);
    return { async engineEgress(call) {
      if (call.op === 'report' && call.report.state === 'final' && !dropped) {
        dropped = true;
        throw new Error('lost observation');
      }
      return stub.engineEgress(call);
    } };
  };
  assert.equal((await send(h0Request())).text, STREAM);
  assert.deepEqual(opened, [OWNER, OWNER]);
  assert.equal(forwarded.length, 1);
  assert.deepEqual(calls.map(call => call.op), ['check', 'spend', 'report', 'report']);
  assert.deepEqual(calls.at(-1), { op: 'report', ...scope, placeholder: PLACEHOLDER, report: { ...FINAL, seq: SEQ } });
});

test('hosted Codex reports a 401 as renew without a rejection proof', async () => {
  const { hostedSource } = await import('./fixtures/hosted-claude.ts');
  const { catalogDigest } = await import('../src/sandbox/native/codex-outbound.ts');
  const { binding, body, headers, endpoint } = await import('./fixtures/codex/request.ts');
  const source = await hostedSource('a', 'a', 'openai');
  const reports: unknown[] = [];
  const env = {
    ...transport, CHICKPEA_TENANCY: 'installation', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    CHICKPEA_NATIVE_ENGINES: '[{"engine":"codex"}]',
    ENGINE: { idFromString: String, get: () => ({
      async engineEgress(call: EngineEgressCall) {
        if (call.op === 'report') reports.push(call.report.refusal);
        return { allow: true, installationId: 'a', ...scopeOf(source), seq: 1,
          ...(call.op === 'spend' && { source }),
          binding: { model: binding.model, effort: binding.effort, digest: catalogDigest(binding.tools) } };
      },
    }) },
  };
  let sends = 0;
  const send = engineOutbound({ now: Date.now, async fetch() {
    sends++;
    return Response.json({ error: { type: 'authentication_error' } }, { status: 401 });
  } });
  const request = () => new Request(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
  const props = { engine: 'codex', containerId: OWNER };
  assert.equal((await send(request(), env, { ...props, installationId: 'b' })).status, 520);
  assert.equal((await send(request(), env, { ...props, installationId: 'a' })).status, 401);
  assert.equal(sends, 1);
  assert.deepEqual(reports, [{ v: 1, kind: 'renew', id: source.bindingDigest }]);
});

test('a late provider failure cannot put provider text in a Worker response stream error', async t => {
  const { handler, env } = setup(t, { upstream: () => new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('private_provider_error')); },
  })) });
  const response = await handler(h0Request(), env, { containerId: OWNER });
  await assert.rejects(response.text(), (error: Error) => error.message === 'Companion failed.' && !error.cause);
});

test('a failed or stalled check sink never delays headers or body, nor adds a grant call', async t => {
  const { handler, env, calls, output } = setup(t, { permits: 3 });
  const { engineEgress } = env.ENGINE.get({ id: OWNER });
  for (const sink of [
    new WritableStream({ write() { throw new Error('unavailable'); } }),
    new WritableStream({ write() { return new Promise<void>(() => {}); } }),
    { getWriter() { throw new Error('closed'); } },
  ]) {
    calls.length = 0;
    env.ENGINE.get = () => ({ async engineEgress(call) {
      const result = await engineEgress(call);
      return call.op === 'check' ? { ...result, sink } : result;
    } });
    const response = await handler(h0Request(), env, { containerId: OWNER });
    assert.equal(await response.text(), STREAM);
    assert.deepEqual(calls.map(c => c.op), ['check', 'spend', 'report', 'report']);
    assert.deepEqual(output.lines, []);
  }
});

for (const [scenario, decision] of [
  ['expired', 'denied_request'], ['check rejected', 'failed'], ['no sink', 'denied_grant'], ['broken sink', 'denied_grant'],
] as const) {
  test(`an owner receives a single fallback record for ${scenario}`, async t => {
    const { handler, env, output } = setup(t);
    const records: unknown[] = [];
    let checks = 0;
    if (scenario === 'expired') env.CHICKPEA_ENGINE_UNTIL = String(Date.now() - 1);
    env.ENGINE.get = () => ({
      async engineEgress() {
        checks++;
        if (scenario === 'check rejected') throw new Error('private');
        return { allow: false, ...(scenario === 'broken sink' && { sink: { getWriter() { throw new Error(); } } }) };
      },
      async recordDenied(engine: string, line: unknown, installationId?: string) {
        records.push({ engine, line: JSON.parse(JSON.stringify(line)), installationId });
      },
    });
    const response = await handler(h0Request(), env, { containerId: OWNER });
    assert.equal(response.status, 520);
    assert.equal(checks, scenario === 'expired' ? 0 : 1);
    assert.deepEqual(records, [{ engine: 'claude-code', line: {
      decision, ...(decision === 'denied_grant' && { reason: 'grant_check' }),
      rejected: false, method: 'POST', path: '/v1/messages', status: 520, ms: 5,
    }, installationId: undefined }]);
    assert.deepEqual(output.lines, []);
  });
}

test('stalled writes and close settle quietly within ten seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { handler, env, output } = setup(t);
  const sink = new WritableStream({ write: () => new Promise<void>(() => {}) });
  env.ENGINE.get = () => ({ async engineEgress() { return { allow: false, sink }; } });
  const pending: Promise<unknown>[] = [];
  await handler(h0Request(), env, { containerId: OWNER }, p => pending.push(p));
  assert.equal(pending.length, 2);
  t.mock.timers.tick(10_000);
  assert.equal(await Promise.race([
    Promise.all(pending).then(() => 'settled'), new Promise(resolve => setImmediate(resolve, 'pending')),
  ]), 'settled');
  assert.deepEqual(output.lines, []);
});
