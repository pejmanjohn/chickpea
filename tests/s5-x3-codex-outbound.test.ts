import { CODEX_VERSION } from '../src/sandbox/native/engine-spec.ts';
import { withOutboundLogs } from './fixtures/outbound-logs.ts';
import { scopeOf, codexSource, transport, accessToken } from './fixtures/workspace-source.ts';
const scope = scopeOf(codexSource);
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { codexHistory } from '../src/sandbox/native/codex-history.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import { catalogDigest, codexUsageScanner, decideCodexEgress, type CodexUsage } from '../src/sandbox/native/codex-outbound.ts';

import { base, endpoint, turn, placeholder, model, binding, headers, meta, tool, message, body } from './fixtures/codex/request.ts';
const decide = (patch: object = {}, extra: Record<string, string> = {}, url = endpoint) => decideCodexEgress(
  new Request(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ ...body, ...patch }) }), binding,
);

test('only the three stock startup GETs receive a local 404 while parked', async () => {
  for (const path of ['codex/models?client_version=' + CODEX_VERSION, 'wham/accounts/check', 'wham/settings/user']) {
    assert.deepEqual(await decideCodexEgress(new Request(base + path, { headers }), { ...binding, model: '' }), { kind: 'local', status: 404, placeholder });
  }
  for (const path of ['codex/models', 'codex/models?client_version=' + CODEX_VERSION + '-rc.1', 'wham/settings/user?', 'wham/accounts/check/x', 'codex/responses']) {
    assert.equal((await decideCodexEgress(new Request(base + path, { headers }), binding)).kind, 'deny');
  }
});

test('the checked body survives the swap and untrusted headers do not', async () => {
  const checked = await decide();
  assert.equal(checked.kind, 'responses');
  assert.equal(checked.model, model);
  assert.equal(checked.placeholder, placeholder);
  const request = checked.rebuild({ accessToken: 'new-token', accountId: 'new-account' });
  assert.equal(request.url, endpoint);
  assert.equal(request.redirect, 'manual');
  assert.equal(request.method, 'POST');
  assert.deepEqual(await request.json(), body);
  assert.deepEqual(Object.fromEntries(request.headers), {
    authorization: 'Bearer new-token', 'chatgpt-account-id': 'new-account', accept: 'text/event-stream',
    'content-type': 'application/json', originator: 'chickpea', 'user-agent': headers['user-agent'],
  });
});

test('forwards only the Codex thread session and pinned response exclusions', async () => {
  const session = body.prompt_cache_key;
  const allowed = {
    'session-id': session,
    'x-codex-exclude': 'tools,usage.attribution',
    'x-codex-exclude-stream-fields': 'delta.sequence_number,reasoning.added.encrypted_content',
  };
  const checked = await decide({}, {
    ...allowed, 'thread-id': session, 'x-client-request-id': session, 'x-codex-beta-features': 'remote_compaction_v2',
    'x-codex-installation-id': meta.installation_id, 'x-codex-window-id': meta.window_id, version: CODEX_VERSION,
    'x-codex-turn-metadata': JSON.stringify(meta), 'x-codex-routing-hint': 'model=' + model,
  });
  assert.equal(checked.kind, 'responses');
  const request = checked.rebuild({ accessToken: 'new-token', accountId: 'new-account' });
  assert.deepEqual(Object.fromEntries(request.headers), {
    authorization: 'Bearer new-token', 'chatgpt-account-id': 'new-account', accept: 'text/event-stream',
    'content-type': 'application/json', originator: 'chickpea', 'user-agent': headers['user-agent'], ...allowed,
  });
});

test('drops malformed or unrelated Codex headers without rejecting the request', async () => {
  const session = body.prompt_cache_key;
  for (const value of ['', placeholder, 'synthetic-account', session + 'a', session.slice(1),
    session.replace('7111', '7222'), session + ', ' + session]) {
    const checked = await decide({}, {
      'session-id': value, 'x-codex-exclude': 'tools,usage', 'x-codex-exclude-stream-fields': 'delta.sequence_number,private',
    });
    assert.equal(checked.kind, 'responses');
    const request = checked.rebuild({ accessToken: 'new-token', accountId: 'new-account' });
    for (const name of ['session-id', 'x-codex-exclude', 'x-codex-exclude-stream-fields']) {
      assert.equal(request.headers.has(name), false, name);
    }
  }
});

test('matching metadata alone cannot opt a non-Codex UUID into cache affinity', async () => {
  const session = body.prompt_cache_key;
  for (const value of [session.toUpperCase(), session.replace('7111', '4111'), session.replace('b111', '7111')]) {
    const patch = JSON.parse(JSON.stringify(body).replaceAll(session, value));
    const checked = await decide(patch, { 'session-id': value, 'x-codex-exclude': 'tools,usage.attribution' });
    assert.equal(checked.kind, 'responses');
    const request = checked.rebuild({ accessToken: 'new-token', accountId: 'new-account' });
    assert.equal(request.headers.has('session-id'), false);
    assert.equal(request.headers.get('x-codex-exclude'), 'tools,usage.attribution');
  }
});

test('wrong target, launch, identity, compression, upgrade or ambient credential is refused', async () => {
  assert.deepEqual(await decide({}, {}, base + 'wham/statsig/bootstrap'), { kind: 'deny', reason: 'route' });
  for (const url of [endpoint + '?x', endpoint + '/', endpoint.replace('https:', 'http:'), endpoint.replace('.com', '.com:8443'),
    endpoint.replace('chatgpt', 'other'), 'https://auth.openai.com/oauth/token']) assert.equal((await decide({}, {}, url)).kind, 'deny');
  for (const key of ['cookie', 'proxy-authorization', 'x-api-key', 'connection', 'upgrade', 'sec-websocket-key',
    'content-encoding', 'authorization', 'chatgpt-account-id', 'user-agent', 'originator', 'content-type', 'accept']) {
    assert.equal((await decide({}, { 'session-id': body.prompt_cache_key, [key]: 'upgrade' })).kind, 'deny', key);
  }
});

test('Codex sampling metadata allows only a UUIDv4 and at most one supported predecessor', async () => {
  const sample = { sampling_request_id: '12345678-abcd-4abc-9abc-1234567890ab' };
  const ids = [32, 48, 50].map(length => 'resp_' + 'a'.repeat(length));
  const check = (fields: object) => decide({ client_metadata: {
    ...body.client_metadata, 'x-codex-turn-metadata': JSON.stringify({ ...meta, ...fields }),
  } });
  for (const fields of [sample, { predecessor_response_ids: [] }, { ...sample, predecessor_response_ids: [] },
    ...ids.map(id => ({ ...sample, predecessor_response_ids: [id] }))]) {
    assert.equal((await check(fields)).kind, 'responses');
  }
  for (const fields of [
    { sampling_request_id: 'bad' }, { sampling_request_id: body.prompt_cache_key },
    { sampling_request_id: sample.sampling_request_id.toUpperCase() }, { sampling_request_id: null },
    { ...sample, predecessor_response_ids: [], unexpected: true },
    ...[null, ids[0], [ids[0], ids[1]], ['resp_1'], [ids[1] + 'a'], ['resp_' + 'F'.repeat(32)],
      ['resp_' + 'g'.repeat(32)], ['item_' + 'a'.repeat(32)]].map(predecessor_response_ids => ({ predecessor_response_ids })),
  ]) assert.deepEqual(await check(fields), { kind: 'deny', reason: 'metadata' }, JSON.stringify(fields));
});

test('refuses model, effort, schema, metadata and top-level drift', async () => {
  for (const patch of [
    { model: 'other' }, { reasoning: { effort: 'max' } }, { stream: false }, { store: true }, { service_tier: 'priority' },
    { constructor: 'surprise' }, { ['__proto__']: {} }, { previous_response_id: 'resp_1' }, { tool_choice: 'required' },
    { tools: [] }, { tools: [tool, tool] }, { tools: [{ ...tool, name: 'other' }] }, { tools: [{ ...tool, strict: true }] },
    { tools: [{ ...tool, description: 'other' }] }, { tools: [{ ...tool, parameters: { type: 'object' } }] },
    { prompt_cache_key: turn }, { client_metadata: { ...body.client_metadata, session_id: turn } },
    { client_metadata: { ...body.client_metadata, 'x-codex-turn-metadata': JSON.stringify({ ...meta, url: 'bad' }) } },
    { input: [{ ...message, content: [{ type: 'input_text', text: placeholder }] }] },
  ]) assert.equal((await decide(patch)).kind, 'deny', JSON.stringify(patch));
});

test('hosted tools, files and remote inputs fail even inside a text or result item', async () => {
  for (const type of ['web_search', 'file_search', 'mcp', 'code_interpreter', 'image_generation']) {
    assert.equal((await decide({ tools: [{ ...tool, type }] })).kind, 'deny');
  }
  for (const content of [{ type: 'input_file', file_id: 'a' }, { type: 'input_image', image_url: 'https://example.org' },
    { type: 'input_text', text: 'a', url: 'https://example.org' }]) {
    assert.equal((await decide({ input: [{ ...message, content: [content] }] })).kind, 'deny');
    assert.equal((await decide({ input: [{ ...body.input[2], output: [content] }] })).kind, 'deny');
  }
});

test('bounded UTF-8, finite JSON and depth limits report fixed reasons', async () => {
  const history = { type: 'function_call_output', id: 'output', call_id: 'call', output: 'x'.repeat(3 * 1024 * 1024 - 4096) };
  assert.equal((await decide({ input: [message, history] })).kind, 'responses');
  for (const bytes of ['{', new Uint8Array([255]), '{"field":1e999}', '['.repeat(129) + ']'.repeat(129), 'x'.repeat(3 * 1024 * 1024 + 1)]) {
    const decision = await decideCodexEgress(new Request(endpoint, { method: 'POST', headers, body: bytes }), binding);
    assert.deepEqual(decision, { kind: 'deny', reason: bytes.length > 3 * 1024 * 1024 ? 'body_size' : 'body_syntax' });
  }
});

const usage = { input_tokens: 12, input_tokens_details: { cached_tokens: 2 }, output_tokens: 3, total_tokens: 15 };
const completed = (counts: object, text = '') => JSON.stringify({
  type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: counts, text },
});
const final = { ending: { stop: 'end_turn', blocks: [] }, state: 'final', responseId: 'resp_1', usage: { input: 10, output: 3, cacheRead: 2, cacheWrite: 0 } };
async function scan(data: string, width = 7, onText?: () => void, tools?: ReadonlySet<string>) {
  const reports: CodexUsage[] = [];
  const bytes = new TextEncoder().encode(data);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += width) controller.enqueue(bytes.slice(i, i + width));
      controller.close();
    },
  });
  const passed = stream.pipeThrough(codexUsageScanner(async report => { reports.push(report); }, undefined, onText, tools));
  assert.equal(await new Response(passed).text(), data);
  return reports;
}

test('passes through split UTF-8, CRLF, multiline and large SSE, accounting once', async () => {
  const large = completed(usage, '界'.repeat(100000)).replace(',"response"', ',\r\ndata: "response"');
  const event = 'event: response.completed\r\ndata: ' + large + '\r\n\r\n';
  assert.deepEqual(await scan(': comment\r\n\r\n' + event + event, 1023), [final]);
  assert.deepEqual(await scan('data: ' + completed(usage) + '\r\n\r\n', 1), [final]);
  assert.deepEqual(await scan('data: ' + 'x'.repeat(2097153) + '\n\ndata: ' + completed(usage) + '\n\n', 16384), [final]);
});

test('missing, interrupted or invalid usage stays unknown', async () => {
  for (const stream of ['', 'data: ' + completed(usage) + '\n', 'data: [DONE]\n\n', 'data: {"type":"response.created"}\n\n',
    ...[{}, { ...usage, total_tokens: 99 }, { ...usage, input_tokens_details: { cached_tokens: 13 } },
      { ...usage, output_tokens: -1 }].map(value => 'data: ' + completed(value) + '\n\n')]) {
    assert.deepEqual(await scan(stream), [{ state: 'unknown' }]);
  }
  const reports: CodexUsage[] = [];
  const stream = codexUsageScanner(async report => { reports.push(report); });
  await stream.readable.cancel();
  assert.deepEqual(reports, [{ state: 'unknown' }]);
});

test('creation, partial usage, failure and interruption settle once under the original identity', async () => {
  const created = 'data: {"type":"response.created","response":{"id":"resp_1"}}\n\n';
  const start = { state: 'started', responseId: 'resp_1' };
  for (const status of ['completed', 'incomplete']) {
    assert.deepEqual(await scan(created + 'data: ' + completed(usage).replaceAll('completed', status) + '\n\n'),
      [start, status === 'completed' ? final : { ...final, ending: { stop: 'other', blocks: [] } }]);
  }
  for (const tail of ['', '{"type":"response.failed"}', completed(usage).replace('resp_1', 'resp_2')]) {
    assert.deepEqual(await scan(created + 'data: ' + tail + '\n\n'), [start, { state: 'unknown' }]);
  }
});

test('only the first nonempty provider answer delta marks time, with split SSE and unchanged usage', async () => {
  let marks = 0;
  const event = (type: string, delta: string) => 'data: ' + JSON.stringify({ type, delta }) + '\n\n';
  const before = event('response.reasoning_text.delta', 'private') + event('response.output_text.delta', '');
  const after = event('response.output_text.delta', '界') + event('response.output_text.delta', 'next');
  const end = 'data: ' + completed(usage) + '\n\n';
  assert.deepEqual(await scan(before + end, 1, () => marks++), [final]);
  assert.equal(marks, 0);
  assert.deepEqual(await scan(before + after + end, 1, () => marks++), [{ ...final, ending: { stop: 'end_turn', blocks: ['text'] } }]);
  assert.equal(marks, 1);
});

test('classic function outputs allow only text or the pinned text and picture pair', async () => {
  const text = { type: 'input_text', text: 'receipt' };
  const image = { type: 'input_image', detail: 'original', image_url: 'data:image/png;base64,iVBORw0KGgo=' };
  assert.equal((await decide()).kind, 'responses');
  for (const output of [[], [text], [image], [image, text]]) {
    const input = [...body.input.slice(0, 2), { ...body.input[2], output }];
    assert.deepEqual(await decide({ input }), { kind: 'deny', reason: 'body_shape' });
  }
});

test('matches only the pinned wire projection of mounted Slack schemas', async () => {
  const mounted = {
    type: 'object', properties: {
      version: { const: 'v1' },
      pattern: { type: 'string', minLength: 1, maxLength: 20, pattern: '^a' },
      rows: { type: 'array', minItems: 1, maxItems: 2, items: { anyOf: [
        { type: 'integer', minimum: 1, maximum: 10 }, { type: 'string', minLength: 1 },
      ] } },
    }, required: ['version'], additionalProperties: false,
  };
  const expected = {
    ...mounted, properties: {
      version: { type: 'string', enum: ['v1'] }, pattern: { type: 'string' },
      rows: { type: 'array', minItems: 1, items: { anyOf: [{ type: 'integer' }, { type: 'string' }] } },
    },
  };
  const check = (parameters: object) => decideCodexEgress(new Request(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ ...body, tools: [{ ...tool, parameters }] }),
  }), { ...binding, tools: [{ ...binding.tools[0]!, inputSchema: mounted }] });
  assert.equal((await check(expected)).kind, 'responses');
  for (const changed of [mounted, { ...expected, required: [] }, { ...expected, maxLength: 2 },
    { ...expected, properties: { ...expected.properties, version: { type: 'string', enum: ['v2'] } } }]) {
    assert.deepEqual(await check(changed), { kind: 'deny', reason: 'tools' });
  }
});

test('Codex egress logs only fixed endpoint labels, with no data from unknown requests', async t => {
  const logs = t.mock.method(console, 'log', () => {});
  const env = {
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    get NATIVE_ENGINE_CODEX_AUTH() { return assert.fail('startup requested a credential'); },
    ENGINE: { idFromString: (id: string) => id, get: () => withOutboundLogs({
      async engineEgress({ op }: { op: string }) {
        assert.equal(op, 'check');
        return { allow: true, seq: 0 };
      },
    }) },
  };
  const send = engineOutbound({ now: () => 0, async fetch() { assert.fail('startup forwarded'); } });
  for (const [path, label] of [
    ['codex/models?client_version=' + CODEX_VERSION, 'models'], ['wham/accounts/check', 'accounts'],
    ['wham/settings/user', 'settings'], ['unlisted/private?query=sensitive', 'other'],
    ['codex/responses', 'responses'],
  ] as const) {
    const method = label === 'responses' ? 'POST' : 'GET';
    const request = new Request(base + path, { method, headers, ...(method === 'POST' ? { body: 'private' } : {}) });
    const result = await send(request, env, { engine: 'codex', containerId: 'a'.repeat(64) });
    const local = label !== 'other' && label !== 'responses';
    assert.equal(result.status, local ? 404 : 520);
    assert.deepEqual(JSON.parse(String(logs.mock.calls.at(-1)!.arguments[0])), {
      component: 'engine_egress', event: 'request', path: label, method, status: result.status, ms: 0,
      ...(label === 'responses' && { reason: 'grant_check' }),
      ...(local ? { decision: 'local', seq: 0 } : { decision: label === 'other' ? 'denied_request' : 'denied_grant' }),
    });
  }
});

test('Codex refusals log the safe code and parameter independently, never provider prose or identifiers', async t => {
  const logs = t.mock.method(console, 'log', () => {});
  const env = {
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    ...transport,
    ENGINE: { idFromString: String, get: () => withOutboundLogs({
      async engineEgress({ op }: { op: string }) { return { allow: true, ...scope, ...(op === 'spend' && { source: codexSource }), seq: 1, binding: { model, effort: binding.effort, digest: catalogDigest(binding.tools) } }; },
    }) },
  };
  const code = 'invalid_function_parameters';
  const param = 'tools[12].parameters';
  async function check(error: object, expected: object) {
    const send = engineOutbound({ now: () => 0, async fetch() {
      return Response.json({ error: { type: 'invalid_request_error', message: 'private', detail: 'private', ...error } },
        { status: 400, headers: { 'request-id': 'private' } });
    } });
    const response = await send(new Request(endpoint, { method: 'POST', headers, body: JSON.stringify(body) }),
      env, { engine: 'codex', containerId: 'a'.repeat(64) });
    assert.deepEqual(await response.json(), { type: 'error', error: { type: 'api_error', message: 'The model request failed.',
      ...('code' in error && error.code === 'context_length_exceeded' && { code: 'context_length_exceeded' }) } });
    assert.deepEqual(JSON.parse(String(logs.mock.calls.at(-1)!.arguments[0])), {
      component: 'engine_egress', event: 'request', decision: 'upstream_refused', path: 'responses', method: 'POST',
      status: 400, ms: 0, seq: 1, errorType: 'invalid_request_error', ...expected,
    });
  }
  await check({ code, param }, { errorCode: code, errorParam: param });
  await check({ code: 'context_length_exceeded' }, { errorCode: 'context_length_exceeded' });
  await check({ code: 'model_not_found' }, { errorCode: 'model_not_found' });
  for (const field of ['model', 'instructions', 'reasoning.effort', 'input[0].content[2].type',
    'session_id', 'tools.0.function.name', 'client_metadata.x-codex-turn-metadata']) {
    await check({ code: 'unsupported-value', param: field }, { errorCode: 'unsupported-value', errorParam: field });
  }
  const limit = 'invalid_'.repeat(9) + 'argument';
  await check({ code: limit, param: null }, {});
  for (const unsafe of [
    'private_tool', 'private', 'private_file', 'private_answer', null, {}, [code], 7, '', limit + 's', 'Bad', 'bad value', 'bad\n', 'bad/path', 'é', 'a@example.org',
    'example.org', 'api.example.test', '127.0.0.1', 'input[0].example.com', 'acct_owner', 'org-abc123',
    'input.127.0.0.1', 'tools[0].parameters.properties.private', 'bad_proj_owner', 'session-abc', 'xoxb-private',
    'input[2].user_123', 'req_abc', 'sk-test-token', 'u0abc123xy', 'abcdef0123456789',
    'input[0].a1234567-1234-4567-abcd-abcdef123456', '1234567890', 'a'.repeat(64),
  ]) {
    await check({ code: unsafe, param }, { errorParam: param });
    await check({ code, param: unsafe }, { errorCode: code });
  }
  await check({ code: null, param: null, message: 'Third-party apps now draw from your extra usage' }, {});
  await check({ type: 'private', code, param }, { errorType: 'other', errorCode: code, errorParam: param });
  await check({ code, param, message: 'x'.repeat(17 * 1024) }, { errorType: 'other' });
});

const modelsUrl = base + 'codex/models?client_version=' + CODEX_VERSION;

test('the stock pre-initialize catalog refresh stays local even if it arrives after permit', async () => {
  const startup = {
    originator: 'codex_cli_rs', accept: '*/*',
    'user-agent': 'codex_cli_rs/' + CODEX_VERSION + ' (Debian 13.0.0; x86_64) unknown',
  };
  const read = (extra = {}, url = modelsUrl) =>
    decideCodexEgress(new Request(url, { headers: { ...headers, ...startup, ...extra } }), binding);
  assert.deepEqual(await read(), { kind: 'local', status: 404, placeholder });
  for (const patch of [
    { originator: 'chickpea' }, { 'user-agent': headers['user-agent'] }, { 'user-agent': startup['user-agent'] + ' extra' },
    { authorization: 'Bearer private' }, { 'chatgpt-account-id': 'other' }, { cookie: 'private' },
    { 'content-length': '1' }, { accept: 'application/json' }, { 'if-none-match': 'private' },
  ]) assert.equal((await read(patch)).kind, 'deny');
  assert.equal((await read({}, modelsUrl + '&extra')).kind, 'deny');
  assert.equal((await decide({}, { ...startup, accept: 'text/event-stream' })).kind, 'deny');
});

test('only a verified Codex launch can read model metadata, without spending or disclosing either credential', async t => {
  const logs = t.mock.method(console, 'log', () => {});
  let reads = 0;
  let active = false;
  const env = {
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    get NATIVE_ENGINE_CODEX_AUTH() { return assert.fail('deployment credential read'); },
    get CHICKPEA_ENGINE_TRANSPORT_KEY() {
      reads++;
      return transport.CHICKPEA_ENGINE_TRANSPORT_KEY;
    },
    ENGINE: { idFromString: String, get: () => withOutboundLogs({
      async engineEgress(call: unknown) {
        if ((call as { op: string }).op === 'models') {
          assert.deepEqual(call, { op: 'models', seq: 1, placeholder, ...scope });
          return { allow: true, ...scope, source: codexSource, listEpoch: crypto.randomUUID(), seq: 1 };
        }
        assert.deepEqual(call, { op: 'check', placeholder });
        return active ? { allow: true, ...scope, seq: 1, binding: { model, effort: 'low', digest: catalogDigest(binding.tools) } }
          : { allow: true, seq: 0 };
      },
    }) },
  };
  const models = [{ slug: 'gpt-6.1-terra', visibility: 'list', priority: 4, description: 'private' },
    { slug: 'gpt-6.3-astra', visibility: 'list', priority: 1 }];
  let reply = Response.json({ models, private: 'private' }, { headers: { 'set-cookie': 'private' } });
  const handler = engineOutbound({ now: () => 0, async fetch(input, init) {
    const request = new Request(input, init);
    assert.equal(request.url, modelsUrl);
    assert.equal(request.method, 'GET');
    assert.equal(request.body, null);
    assert.equal(request.redirect, 'manual');
    assert.deepEqual(Object.fromEntries(request.headers), {
      accept: 'application/json', authorization: 'Bearer ' + accessToken, 'chatgpt-account-id': 'fixture-account',
      originator: 'chickpea', 'user-agent': headers['user-agent'],
    });
    return reply;
  } });
  const send = (extra = {}, url = modelsUrl) => handler(new Request(url, { headers: { ...headers, ...extra } }),
    env, { engine: 'codex', containerId: 'a'.repeat(64) });
  assert.equal((await send()).status, 404);
  active = true;
  for (const url of [modelsUrl + '&extra', modelsUrl.replace('https:', 'http:'), base + 'wham/accounts/check', base + 'wham/settings/user']) {
    assert.equal((await send({}, url)).status, url.includes('wham') ? 404 : 520);
  }
  for (const key of ['cookie', 'api-key', 'authorization', 'chatgpt-account-id', 'originator', 'user-agent', 'upgrade', 'content-length']) {
    assert.equal((await send({ [key]: 'private' })).status, 520);
  }
  assert.equal(reads, 0);
  const response = await send();
  assert.equal(response.status, 200);
  assert.equal(reads, 1);
  assert.deepEqual(await response.json(), { models });
  assert.equal(response.headers.has('set-cookie'), false);
  const record = JSON.parse(String(logs.mock.calls.at(-1)!.arguments[0]));
  assert.equal(record.modelCount, models.length);
  assert.equal(record.models, undefined);
  for (reply of [
    Response.redirect('https://example.invalid/private'), Response.json({ models }, { status: 401 }),
    Response.json({ models: [{ slug: 'gpt-6.1-terra', description: accessToken }] }),
    Response.json({ models: [{ slug: 'gpt-6.1-terra', description: 'fixture-account' }] }),
    Response.json({ models: [{ slug: 'private@example.invalid' }] }), new Response('private'),
    new Response('x'.repeat(2 * 1024 * 1024 + 1)),
  ]) {
    const result = await send();
    assert.ok(!result.ok);
    assert.doesNotMatch(await result.text(), /private|fixture/);
  }
  assert.doesNotMatch(JSON.stringify(logs.mock.calls.map(c => c.arguments)), /private|fixture|cpe-codex/);
});

function liteRequest() {
  const model = 'gpt-6.1-terra';
  const { tools, ...baseBody } = body;
  const namespace = { type: 'namespace', name: 'functions', description: '', tools };
  const added = { type: 'additional_tools', id: 'at_1', role: 'developer', tools: [namespace] };
  const lite = 'x-openai-internal-codex-responses-lite';
  const request = {
    ...baseBody, model, input: [added, message], parallel_tool_calls: false,
    reasoning: { effort: 'low', context: 'all_turns' },
    client_metadata: { ...body.client_metadata, 'x-codex-turn-metadata': JSON.stringify({
      ...meta, model, node_repl_auto_review_required: true,
    }) },
  };
  const check = (patch = {}, flag = 'true', digest = catalogDigest(binding.tools)) => decideCodexEgress(new Request(endpoint, {
    method: 'POST', headers: { ...headers, [lite]: flag }, body: JSON.stringify({ ...request, ...patch }),
  }), { ...binding, model, tools: digest });
  return { request, check, added, lite };
}

test('Responses Lite carries exactly the grant tools in the leading functions namespace', async () => {
  const { request, check, added, lite } = liteRequest();
  const { tools } = body;
  const namespace = added.tools[0]!;
  const checked = await check();
  assert.equal(checked.kind, 'responses');
  const rebuilt = checked.rebuild({ accessToken: 'fixture-token', accountId: 'fixture-account' });
  assert.equal(rebuilt.headers.get(lite), 'true');
  assert.deepEqual(await rebuilt.json(), request);
  assert.equal((await check({ input: [message] }, 'true', catalogDigest([]))).kind, 'responses');
  const call = { ...body.input[1], namespace: 'functions' };
  assert.equal((await check({ input: [added, message, call, body.input[2]] })).kind, 'responses');
  assert.equal((await check({ input: [added, message, { ...call, namespace: 'other' }] })).kind, 'deny');
  assert.equal((await check({}, 'false')).kind, 'deny');
  for (const change of [
    { tools }, { model: 'gpt-6.3-astra' }, { input: [message] }, { input: [added, added, message] },
    { input: [message, added] }, { service_tier: 'priority' }, { parallel_tool_calls: true },
    { reasoning: { effort: 'high', context: 'all_turns' } },
    ...[{ name: 'other' }, { tools: [] }, { tools: [tool, tool] }, { tools: [{ ...tool, type: 'web_search' }] },
      { tools: [{ ...tool, parameters: {} }] }].map(patch => ({ input: [{ ...added, tools: [{ ...namespace, ...patch }] }, message] })),
  ]) assert.equal((await check(change)).kind, 'deny');
});

for (const lite of [false, true]) test((lite ? 'Lite' : 'classic') + ' permits only an inline picture after a tool receipt', async () => {
  const { added, check, request } = liteRequest();
  const send = lite ? check : decide;
  const history = lite ? [added, message, { ...body.input[1], namespace: 'functions' }] : body.input.slice(0, 2);
  const text = { type: 'input_text', text: 'receipt' };
  const picture = (image_url: string) => ({ type: 'input_image', image_url, ...(lite ? {} : { detail: 'original' }) });
  const result = (output: unknown) => ({ ...body.input[2], output });
  const output = (parts: unknown[]) => send({ input: [...history, result(parts)] });
  const image = picture('data:image/png;base64,iVBORw0KGgo=');
  for (const url of [image.image_url, 'data:image/jpeg;base64,/9j/', 'data:image/gif;base64,R0lGODlh',
    'data:image/webp;base64,UklGRgAAAABXRUJQ']) {
    assert.equal((await output([text, picture(url)])).kind, 'responses');
  }
  for (const invalid of [
    { ...image, detail: lite ? 'original' : 'high' }, { ...image, file_id: 'x' }, { type: 'input_audio', audio_url: image.image_url },
    ...['https://example.org', 'data:text/plain;base64,iVBORw0KGgo=', 'data:image/svg+xml;base64,iVBORw0KGgo=',
      'data:image/png,iVBORw0KGgo=', 'data:image/png;base64,', image.image_url + '\n', image.image_url.slice(0, -2) + 'p=',
      'data:image/jpeg;base64,iVBORw0KGgo='].map(picture),
  ]) assert.equal((await output([text, invalid])).kind, 'deny');
  for (const parts of [[text, [image]], [image], [text], [image, text], [text, image, image], [{ ...text, image }, image]]) {
    assert.equal((await output(parts)).kind, 'deny');
  }
  for (const misplaced of [image, { ...message, content: [text, image] }, { ...body.input[1], image },
    { ...result('ok'), image }, { ...result([text, image]), error: true }]) {
    assert.equal((await send({ input: [...history, misplaced] })).kind, 'deny');
  }
  const receipt = { ...text, text: '界 "receipt"\n' + 'x'.repeat(2 * 1024 * 1024) };
  const items = [...history, result([receipt, image]), result('next'), result([text, image])];
  const decision = await send({ input: items });
  assert.equal(decision.kind, 'responses');
  const rebuilt = decision.rebuild({ accessToken: 'new-token', accountId: 'new-account' });
  assert.deepEqual((await rebuilt.json()).input, items);
  assert.deepEqual(await output([{ ...text, text: placeholder }, image]), { kind: 'deny', reason: 'placeholder' });
  const bytes = Buffer.alloc(8 * 1024 * 1024);
  bytes.set([255, 216, 255]);
  const large = picture('data:image/jpeg;base64,' + bytes.toString('base64'));
  const payload = { ...(lite ? request : body), input: [...history, result([text, large])] };
  const limit = 3 * 1024 * 1024 + 4 * Math.ceil(bytes.length / 3);
  const padding = 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(payload)));
  assert.equal((await output([{ ...text, text: text.text + padding }, large])).kind, 'responses');
  assert.deepEqual(await output([{ ...text, text: text.text + padding + 'x' }, large]), { kind: 'deny', reason: 'body_size' });
  assert.deepEqual(await send({ input: [...history, result('x'.repeat(3 * 1024 * 1024))] }), { kind: 'deny', reason: 'body_size' });
});

test('Lite replays a completed tool call with reasoning and commentary', async () => {
  const { added, check } = liteRequest();
  const call = { ...body.input[1], namespace: 'functions', status: 'completed' };
  const commentary = { type: 'message', role: 'assistant', phase: 'commentary', id: 'msg_1', status: 'completed',
    content: [{ type: 'output_text', text: 'Checking.', annotations: [], logprobs: [] }] };
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Check' }],
    encrypted_content: 'fixture', content: null };
  const replay = async (item: object, note: object = commentary, toolCall: object = call) =>
    (await check({ input: [added, message, item, note, toolCall, body.input[2]] })).kind;
  assert.equal(await replay(reasoning), 'responses');
  assert.equal(await replay({ ...reasoning, content: [{ type: 'reasoning_text', text: 'Check' }] }), 'responses');
  assert.equal(await replay({ ...reasoning, content: [{ type: 'input_image', image_url: 'remote' }] }), 'deny');
  assert.equal(await replay({ ...reasoning, content: [{ type: 'reasoning_text', text: '', extra: true }] }), 'deny');
  assert.equal(await replay(reasoning, { ...commentary, role: 'user' }), 'deny');
  assert.equal(await replay(reasoning, { ...commentary, content: [{ ...commentary.content[0], annotations: [{}] }] }), 'deny');
  assert.equal(await replay(reasoning, { ...commentary, status: 'failed' }), 'deny');
  assert.equal(await replay(reasoning, commentary, { ...call, status: 'in_progress' }), 'deny');
});

for (const lite of [false, true]) {
  test((lite ? 'Lite' : 'classic') + ' binds the changed catalog independently of injected and restored calls', async () => {
    const history = codexHistory({ omitted: 0, items: [
      { role: 'user', text: 'Earlier question' },
      { role: 'tools', calls: ['retired_tool', 'no longer valid'].map(name => ({ name, args: {}, output: 'Done', error: false })) },
      { role: 'assistant', text: 'Earlier reply' },
    ] }, new Set()).map((item, i) => ({ ...item, id: 'item_' + i }));
    const restored = [...history, ...body.input];
    const { added, check } = liteRequest();
    const send = (tools: object[], digest: string, input = restored) => lite
      ? check({ input: [{ ...added, tools: [{ ...added.tools[0], tools }] }, ...input] }, 'true', digest)
      : decideCodexEgress(new Request(endpoint, { method: 'POST', headers, body: JSON.stringify({ ...body, input, tools }) }),
        { ...binding, tools: digest });
    const first = catalogDigest(binding.tools);
    assert.equal((await send([tool], first, history)).kind, 'responses');

    const operation = { type: 'object', properties: { kind: { type: 'string', enum: ['a'.repeat(5100)] } } };
    const schema = (variant: object) => ({ type: 'object', properties: {
      operations: { type: 'array', items: { oneOf: [variant] }, minItems: 1 },
    }, required: ['operations'] });
    const name = 'apply_workspace_changes';
    const inputSchema = { ...schema(operation), description: 'Change settings' };
    const next = catalogDigest([...binding.tools, { name, description: tool.description, inputSchema }]);
    const compact = { ...tool, name, parameters: schema({}) };
    assert.equal((await send([tool, compact], next)).kind, 'responses');
    for (const tools of [[tool], [tool, compact, { ...tool, name: 'retired_tool' }],
      [tool, compact, { ...tool, name: 'historical_tool' }], [tool, compact, compact],
      [tool, { ...compact, parameters: inputSchema }], [tool, { ...compact, parameters: schema({ type: 'string' }) }],
      [tool, { ...compact, description: 'other' }]]) {
      assert.deepEqual(await send(tools, next), { kind: 'deny', reason: 'tools' });
    }
    assert.deepEqual(await send([tool, compact], first), { kind: 'deny', reason: 'tools' });
  });
}

test('pinned compaction measures normalized UTF-8 bytes and stops after the first sufficient pass', async () => {
  const child = { type: 'object', properties: { description: { type: 'string' } } };
  const base = { type: 'object', properties: { nested: { type: 'array', items: { anyOf: [child] } } } };
  const description = '界' + 'a'.repeat(5000 - Buffer.byteLength(JSON.stringify({ ...base, description: '界' })));
  const check = (inputSchema: object, parameters: object) => decideCodexEgress(new Request(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ ...body, tools: [{ ...tool, parameters }] }),
  }), { ...binding, tools: [{ ...binding.tools[0]!, inputSchema }] });
  const exact = { ...base, description };
  assert.equal((await check({ ...exact, maxLength: 123 }, exact)).kind, 'responses');
  const over = { ...base, description: description + 'a' };
  assert.equal((await check(over, base)).kind, 'responses');
  assert.deepEqual(await check(over, over), { kind: 'deny', reason: 'tools' });
  assert.deepEqual(await check(exact, base), { kind: 'deny', reason: 'tools' });
});

test('the pin discards large local definitions before pruning remaining compositions', async () => {
  const huge = { type: 'string', enum: ['x'.repeat(5100)] };
  const local = { $ref: '#/$defs/choice' };
  const schema = (choice: object) => ({ type: 'object', properties: { choice } });
  const withDefs = { ...schema({ anyOf: [local] }), $defs: { choice: huge } };
  const check = (inputSchema: object, parameters: object) => decideCodexEgress(new Request(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ ...body, tools: [{ ...tool, parameters }] }),
  }), { ...binding, tools: catalogDigest([{ ...binding.tools[0]!, inputSchema }]) });
  assert.equal((await check(withDefs, schema({ anyOf: [{}] }))).kind, 'responses');
  assert.deepEqual(await check(withDefs, schema({})), { kind: 'deny', reason: 'tools' });
  assert.equal((await check(schema({ anyOf: [huge] }), schema({}))).kind, 'responses');
});

test('Codex names local refusals through the object before any daemon reply', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const info = t.mock.method(console, 'info', () => {});
  const refs = { turnRef: 'turn_' + 'a'.repeat(24), launchRef: turn };
  let spent = 0;
  const env = {
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    get NATIVE_ENGINE_CODEX_AUTH() { return assert.fail('refusal read a credential'); },
    ENGINE: { idFromString: String, get: () => withOutboundLogs({
      async engineEgress({ op }: { op: string }) {
        if (op === 'spend') spent++;
        return { allow: true, seq: 1, timing: refs, binding: { model, effort: binding.effort, digest: catalogDigest(binding.tools) } };
      },
    }) },
  };
  const send = engineOutbound({ now: Date.now, async fetch() { return assert.fail('refusal forwarded'); } });
  for (const [patch, reason] of [
    [{ tools: [{ ...tool, name: 'unmounted_private' }] }, 'tools'],
    [{ private_field: 'sensitive' }, 'body_shape'],
  ] as const) {
    const request = new Request(endpoint, { method: 'POST', headers, body: JSON.stringify({ ...body, ...patch }) });
    assert.equal((await send(request, env, { engine: 'codex', containerId: 'a'.repeat(64) })).status, 520);
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments, [{
      event: 'chickpea.codex.failure', ...refs, errorCode: 'codex_egress', reason, path: 'responses',
    }]);
    assert.equal(info.mock.calls.at(-1)?.arguments[0].turnRef, refs.turnRef);
  }
  assert.equal(warn.mock.calls.length, 2);
  assert.equal(spent, 0);
});

test('a legacy or stripped Codex grant reply cannot trigger an operator read', async () => {
  for (const stripped of ['check', 'spend']) for (const invalid of [{}, { codexOperator: 'yes' }, { codexOperator: true, member: {} }]) {
    let reads = 0;
    const env = {
      CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
      CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on',
      get NATIVE_ENGINE_CODEX_AUTH() { reads++; return undefined; },
      ENGINE: { idFromString: String, get: () => ({
        async engineEgress({ op }: { op: string }) {
          return { allow: true, seq: 1, ...(op === stripped ? invalid : { ...scope, ...(op === 'spend' && { source: codexSource }) }),
            binding: { model, effort: binding.effort, digest: catalogDigest(binding.tools) } };
        },
      }) },
    };
    const send = engineOutbound({ now: Date.now, async fetch() { return assert.fail('sent'); } });
    const props = { engine: 'codex', containerId: 'a'.repeat(64) };
    if (stripped === 'check') await send(new Request(modelsUrl, { headers }), env, props);
    await send(new Request(endpoint, { method: 'POST', headers, body: JSON.stringify(body) }), env, props);
    assert.equal(reads, 0);
  }
});

test('Codex classifies completed calls against the checked catalog without recording names', async () => {
  const checked = await decide();
  assert.equal(checked.kind, 'responses');
  const data = ['echo', 'missing.tool'].map(name => 'data: ' + JSON.stringify({
    type: 'response.output_item.done', item: { type: 'function_call', name },
  }) + '\n\n').join('') + 'data: ' + completed(usage) + '\n\n';
  assert.deepEqual(await scan(data, 3, undefined, checked.tools),
    [{ ...final, ending: { stop: 'end_turn', blocks: ['tool', 'unknown_tool'] } }]);
});
