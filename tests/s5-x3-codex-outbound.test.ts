import assert from 'node:assert/strict';
import { test } from 'node:test';

import { codexUsageScanner, decideCodexEgress, type CodexUsage } from '../src/sandbox/native/codex-outbound.ts';

const base = 'https://chatgpt.com/backend-api/';
const endpoint = base + 'codex/responses';
const session = '11111111-1111-4111-b111-111111111111';
const turn = '22222222-2222-4222-b222-222222222222';
const install = '33333333-3333-4333-a333-333333333333';
const placeholder = 'cpe-codex-' + 'a'.repeat(32);
const model = 'gpt-5.5';
const effort = 'low';
const inputSchema = { type: 'object', properties: { word: { type: 'string' } } };
const binding = { model, effort, placeholder, tools: [{ name: 'echo', description: 'Echo', inputSchema }] };
const headers = {
  'content-type': 'application/json', accept: 'text/event-stream', originator: 'chickpea',
  authorization: 'Bearer ' + placeholder, 'chatgpt-account-id': 'synthetic-account',
  'user-agent': 'chickpea/0.179.0 (Debian 13.0.0; x86_64) unknown (chickpea; 1)',
  'x-ignored': 'sensitive', 'x-codex-beta-features': 'untrusted',
};
const meta = {
  installation_id: install, session_id: session, thread_id: session, agent_name: '/root', turn_id: turn,
  window_id: session + ':0', window_number: 0, context_window_id: turn, request_kind: 'turn',
  history_initialization: 'new', root_turn_id: turn, sandbox: 'seccomp', sandbox_mode: 'read-only',
  auto_review_enabled: false, node_repl_auto_review_required: false, node_repl_disabled: false,
  turn_started_at_unix_ms: 123, analytics_enabled: false, model, reasoning_effort: effort,
};
const tool = { type: 'function', name: 'echo', description: 'Echo', strict: false,
  parameters: { properties: inputSchema.properties, type: 'object' } };
const message = { type: 'message', id: 'msg_1', role: 'user', content: [{ type: 'input_text', text: 'Explain https://example.org' }] };
const body = {
  model, stream: true, store: false, input: [
    message, { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'echo', arguments: '{}' },
    { type: 'function_call_output', id: 'fco_1', call_id: 'call_1', output: 'echoed' },
  ],
  tools: [tool], tool_choice: 'auto', parallel_tool_calls: true, reasoning: { effort },
  include: ['reasoning.encrypted_content'], prompt_cache_key: session, text: { verbosity: 'low' },
  client_metadata: {
    originator: 'chickpea', 'x-codex-installation-id': install, 'x-codex-window-id': session + ':0',
    'x-codex-turn-metadata': JSON.stringify(meta), session_id: session, thread_id: session, turn_id: turn, root_turn_id: turn,
  },
};
const decide = (patch: object = {}, extra: Record<string, string> = {}, url = endpoint) => decideCodexEgress(
  new Request(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ ...body, ...patch }) }), binding,
);

test('only the three stock startup GETs receive a local 404', async () => {
  for (const path of ['codex/models?client_version=0.179.0', 'wham/accounts/check', 'wham/settings/user']) {
    assert.deepEqual(await decideCodexEgress(new Request(base + path, { headers }), binding), { kind: 'local', status: 404, placeholder });
  }
  for (const path of ['codex/models', 'codex/models?client_version=0.179.1', 'wham/settings/user?', 'wham/accounts/check/x', 'codex/responses']) {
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

test('wrong target, launch, identity, compression, upgrade or ambient credential is refused', async () => {
  for (const url of [endpoint + '?x', endpoint + '/', endpoint.replace('https:', 'http:'), endpoint.replace('.com', '.com:8443'),
    endpoint.replace('chatgpt', 'other'), 'https://auth.openai.com/oauth/token']) assert.equal((await decide({}, {}, url)).kind, 'deny');
  for (const key of ['cookie', 'proxy-authorization', 'x-api-key', 'connection', 'upgrade', 'sec-websocket-key',
    'content-encoding', 'authorization', 'chatgpt-account-id', 'user-agent', 'originator', 'content-type', 'accept']) {
    assert.equal((await decide({}, { [key]: 'upgrade' })).kind, 'deny', key);
  }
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
  for (const bytes of ['{', new Uint8Array([255]), '{"field":1e999}', '['.repeat(129) + ']'.repeat(129), 'x'.repeat(2097153)]) {
    const decision = await decideCodexEgress(new Request(endpoint, { method: 'POST', headers, body: bytes }), binding);
    assert.deepEqual(decision, { kind: 'deny', reason: bytes.length > 2097152 ? 'body_size' : 'body_syntax' });
  }
});

const usage = { input_tokens: 12, input_tokens_details: { cached_tokens: 2 }, output_tokens: 3, total_tokens: 15 };
const completed = (counts: object, text = '') => JSON.stringify({
  type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: counts, text },
});
const final = { state: 'final', responseId: 'resp_1', usage: { input: 10, output: 3, cacheRead: 2, cacheWrite: 0 } };
async function scan(data: string, width = 7) {
  const reports: CodexUsage[] = [];
  const bytes = new TextEncoder().encode(data);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += width) controller.enqueue(bytes.slice(i, i + width));
      controller.close();
    },
  });
  const passed = stream.pipeThrough(codexUsageScanner(async report => { reports.push(report); }));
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
