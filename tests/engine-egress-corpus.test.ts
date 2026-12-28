import { CODEX_VERSION } from '../src/sandbox/native/engine-spec.ts';
import { recordOutbound } from '../src/sandbox/native/outbound-log.ts';
import { workspaceSource, transport, accessToken, scopeOf } from './fixtures/workspace-source.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { companion } from '../src/sandbox/native/engine-policies.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import type { EngineEgressCall } from '../src/sandbox/native/engine-contract.ts';
import { catalogDigest, decideCodexEgress } from '../src/sandbox/native/codex-outbound.ts';
import { MAX_ENGINE_MESSAGES_BYTES } from '../src/sandbox/native/practice-worker.ts';
import { base, endpoint, binding, headers, body, message, placeholder } from './fixtures/codex/request.ts';

const messages = 'https://api.anthropic.com/v1/messages?beta=true';
const list = base + 'codex/models?client_version=' + CODEX_VERSION;
const prompt = { model: 'fixture', stream: true, max_tokens: 150000, cache_control: { type: 'ephemeral', scope: 'shared' } };
const auth = { authorization: 'Bearer sk-ant-oat01-cpe-' + '1'.repeat(32),
  'anthropic-version': '2023-06-01', 'anthropic-beta': 'prompt-caching-scope,effort-2025-11-24',
  'x-stainless-test': 'fixture', 'x-private': 'drop' };
const { model, stream, store, tool_choice, include, prompt_cache_key, text, client_metadata, tools, parallel_tool_calls, reasoning } = body;
// The byte order after schema parsing is part of the request sent upstream.
const rebuilt = JSON.stringify({ model, stream, store, tool_choice, include, prompt_cache_key, text, client_metadata,
  input: [message, { type: 'function_call', id: 'fc_1', name: 'echo', arguments: '{}', call_id: 'call_1' }, body.input[2]],
  tools, parallel_tool_calls, reasoning });
const account = { authorization: 'Bearer ' + accessToken, 'chatgpt-account-id': 'fixture-account',
  'user-agent': headers['user-agent'], originator: 'chickpea' };
const requests = {
  messages: { url: messages, method: 'POST', redirect: 'manual',
    headers: { authorization: 'Bearer fixture', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'effort-2025-11-24,oauth-2025-04-20',
      'x-stainless-test': 'fixture', 'content-type': 'application/json' },
    body: JSON.stringify({ ...prompt, max_tokens: 128000, cache_control: { type: 'ephemeral' } }) },
  responses: { url: endpoint, method: 'POST', redirect: 'manual',
    headers: { ...account, 'content-type': 'application/json', accept: 'text/event-stream' }, body: rebuilt },
  models: { url: list, method: 'GET', redirect: 'manual', headers: { ...account, accept: 'application/json' }, body: '' },
};
const empty = { seq: 1, responseId: '', state: 'unknown', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const limit = { ...empty, refusal: { v: 1, kind: 'plan_limit' } };
const usage = { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 };
const final = { seq: 1, responseId: 'answer', state: 'final', usage: { ...usage, output: 2 } };
const sse = (...events: object[]) => events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
const counts = { input_tokens: 3, output_tokens: 2 };
const limits = { status: 'rejected', 'representative-claim': 'five_hour' };
const rate = { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-representative-claim': 'five_hour' };
const local = '{"type":"error","error":{"type":"not_found_error","message":"Not found."}}';
const errorBody = '{"type":"error","error":{"type":"api_error","message":"The model request failed."}}';
const json = { 'content-type': 'application/json' };
const events = { 'content-type': 'text/event-stream' };
const blocked = { 'content-type': 'text/plain;charset=UTF-8' };

interface Case {
  name: string;
  decision: string;
  reason?: string;
  get?: string;
  url?: string;
  extra?: Record<string, string>;
  raw?: string;
  patch?: object;
  gate?: 'parked' | 'spent' | 'payer' | 'list' | 'credential' | 'authority' | 'binding' | 'epoch';
  sent?: keyof typeof requests;
  status?: number;
  upstream?: string;
  error?: object;
  reports?: object[];
  log?: object;
  path?: string;
}
const common: Case[] = [
  { name: 'wrong host', url: 'https://invalid.example/v1/messages', path: '/v1/messages', decision: 'denied_request' },
  { name: 'wrong placeholder', extra: { authorization: 'Bearer invalid' }, decision: 'denied_request' },
  { name: 'missing permit', gate: 'parked', decision: 'denied_grant', reason: 'grant_check' },
  { name: 'spend refused', gate: 'spent', decision: 'denied_grant', reason: 'grant_spend' },
];
const claude: Case[] = [
  ...common,
  { name: 'ambient header', extra: { cookie: 'private' }, decision: 'denied_request' },
  { name: 'settings', get: 'https://api.anthropic.com/api/claude_code/policy_limits', path: '/api/claude_code/policy_limits',
    decision: 'local', gate: 'parked' },
  ...([
    { reason: 'header_version', extra: { 'anthropic-version': 'other' } },
    { reason: 'header_beta', extra: { 'anthropic-beta': 'other' } },
    { reason: 'body_size', raw: 'x'.repeat(MAX_ENGINE_MESSAGES_BYTES + 1) },
    { reason: 'body_syntax', raw: '{' },
    { reason: 'body_depth', raw: '['.repeat(130).replace('[', '{"messages":[') + ']'.repeat(130) + '}' },
    { reason: 'body_shape', patch: { stream: false } },
    { reason: 'body_field', patch: { url: 'private' } },
    { reason: 'body_type', patch: { tools: [{ type: 'file' }] } },
    { reason: 'body_text', patch: { tools: ['string'] } },
  ] satisfies Partial<Case>[]).map(input => ({ ...input, name: input.reason, decision: 'denied_content' })),
  { name: 'missing credential', gate: 'credential', decision: 'failed' },
  { name: 'stream', decision: 'forwarded', sent: 'messages',
    upstream: sse({ type: 'message_start', message: { id: 'answer', usage: { input_tokens: 3 } } },
      { type: 'message_delta', usage: counts }), reports: [{ ...final, state: 'started', usage }, { ...final, ending: { stop: 'none', blocks: [] } }] },
  { name: 'token rejected', decision: 'upstream_refused', sent: 'messages', status: 401,
    error: { type: 'authentication_error' }, log: { limits, errorType: 'authentication_error' } },
  { name: 'plan limit', decision: 'upstream_refused', sent: 'messages', status: 429,
    error: { type: 'rate_limit_error' }, log: { limits, errorType: 'rate_limit_error' }, reports: [limit] },
  ...['Third-party apps now draw from your extra usage', 'only authorized for use with Claude Code'].map((message, i) => ({
    name: 'plan exclusion ' + i, decision: 'upstream_refused', sent: 'messages' as const, status: 429,
    error: { type: 'rate_limit_error', message }, log: { limits, errorType: 'rate_limit_error', planRefusal: i ? 'not_claude_code' : 'third_party_usage' },
  })),
];
const codex: Case[] = [
  { name: 'missing seal', gate: 'authority', decision: 'denied_grant', reason: 'grant_authority' },
  { name: 'missing response binding', gate: 'binding', decision: 'denied_grant', reason: 'responses_binding' },
  { name: 'missing list epoch', gate: 'epoch', get: list, path: 'models', decision: 'denied_grant', reason: 'models_reservation' },
  ...common,
  { name: 'ambient header', extra: { cookie: 'private' }, decision: 'denied_request', reason: 'headers' },
  { name: 'account', extra: { 'chatgpt-account-id': 'other' }, decision: 'denied_request', reason: 'placeholder' },
  ...([
    { reason: 'body_size', raw: 'x'.repeat(3 * 1024 * 1024 + 1) },
    { reason: 'body_syntax', raw: '{' },
    { reason: 'body_shape', patch: { store: true } },
    { reason: 'tools', patch: { tools: [] } },
    { reason: 'metadata', patch: { prompt_cache_key: '22222222-2222-4222-b222-222222222222' } },
  ] satisfies Partial<Case>[]).map(input => ({ ...input, name: input.reason, decision: 'denied_request' })),
  { name: 'settings', get: base + 'wham/settings/user', path: 'settings', decision: 'local' },
  { name: 'accounts', get: base + 'wham/accounts/check', path: 'accounts', decision: 'local' },
  { name: 'parked catalog', get: list, path: 'models', gate: 'parked', decision: 'local' },
  { name: 'reserved catalog', get: list, path: 'models', gate: 'list', decision: 'local' },
  { name: 'catalog', get: list, path: 'models', decision: 'models', sent: 'models',
    upstream: '{"models":[{"slug":"gpt-5.5"}]}', log: { modelCount: 1 } },
  { name: 'payer mismatch', gate: 'payer', decision: 'denied_grant', reason: 'grant_source', reports: [empty] },
  { name: 'missing credential', gate: 'credential', decision: 'failed', reports: [empty] },
  { name: 'stream', decision: 'forwarded', sent: 'responses', reports: [{ ...final, ending: { stop: 'end_turn', blocks: [] } }],
    upstream: sse({ type: 'response.completed', response: { id: 'answer', status: 'completed',
      usage: { ...counts, total_tokens: 5, input_tokens_details: { cached_tokens: 0 } } } }) },
  { name: 'interrupted', decision: 'forwarded', sent: 'responses', upstream: 'data: [DONE]\n\n', reports: [empty] },
  { name: 'plan limit', decision: 'upstream_refused', sent: 'responses', status: 429,
    error: { type: 'usage_limit_reached' }, log: { errorType: 'other' }, reports: [limit] },
  { name: 'filtered refusal', decision: 'upstream_refused', sent: 'responses', status: 400,
    error: { type: 'invalid_request_error', code: 'unsupported', param: 'input[0].content' },
    log: { errorType: 'invalid_request_error', errorCode: 'unsupported', errorParam: 'input[0].content' }, reports: [empty] },
];

test('Codex rejects a route before parsing the body', async () => {
  assert.deepEqual(await decideCodexEgress(new Request(endpoint + '/', { method: 'POST', headers }), binding),
    { kind: 'deny', reason: 'route' });
});

for (const engine of ['claude-code', 'codex'] as const) {
  const responses = engine === 'codex';
  for (const c of responses ? codex : claude) test(engine + ' egress ' + c.name, async t => {
    // Separate invocations. Drain the outbound response before allowing
    // NativeEngine to process a single byte of its log stream.
    const records: unknown[] = [];
    const sink = new WritableStream<Uint8Array>({ write(chunk) { records.push(JSON.parse(new TextDecoder().decode(chunk))); } });
    const flueSubmissionRef = 'fluesubmission_' + 'b'.repeat(40);
    const timing = { flueSubmissionRef, turnRef: 'turn_' + 'a'.repeat(24), launchRef: crypto.randomUUID() };
    const logs: object[] = [];
    const sent: object[] = [];
    const calls: EngineEgressCall[] = [];
    const reads: string[] = [];
    const consoleCalls: unknown[] = [];
    for (const method of Object.keys(console)) {
      if (typeof Reflect.get(console, method) !== 'function' || method.startsWith('_')) continue;
      t.mock.method(console, method as 'log', (...args: unknown[]) => {
        consoleCalls.push(args);
        if (method === 'log') logs.push(JSON.parse(String(args[0])));
      });
    }
    const method = c.get ? 'GET' : 'POST';
    const request = new Request(c.get ?? c.url ?? (responses ? endpoint : messages), {
      method, headers: { ...responses ? headers : auth, ...c.extra },
      body: c.get ? null : c.raw ?? JSON.stringify({ ...responses ? body : prompt, ...c.patch }),
    });
    const source = await workspaceSource(responses ? 'openai' : 'anthropic');
    const seq = c.gate === 'parked' ? 0 : 1;
    const send = engineOutbound({ now: () => 1, async fetch(input, init) {
      const outgoing = new Request(input, init);
      sent.push({ url: outgoing.url, method: outgoing.method, headers: Object.fromEntries(outgoing.headers),
        redirect: outgoing.redirect, body: await outgoing.text() });
      return new Response(c.upstream ?? JSON.stringify({ error: c.error }), { status: c.status ?? 200,
        headers: { ...events, 'request-id': 'req', 'retry-after': '3', 'set-cookie': 'private', ...c.error ? rate : {} } });
    } });
    const response = await send(request, {
      CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60000),
      get NATIVE_ENGINE_CLAUDE_TOKEN() { reads.push('forbidden'); return 'forbidden'; },
      get NATIVE_ENGINE_CODEX_AUTH() { reads.push('forbidden'); return 'forbidden'; },
      get CHICKPEA_ENGINE_TRANSPORT_KEY() {
        assert.equal(calls.at(-1)?.op, c.get ? 'models' : 'spend');
        reads.push(responses ? 'responses' : 'messages');
        return c.gate === 'credential' ? '' : transport.CHICKPEA_ENGINE_TRANSPORT_KEY;
      },
      ENGINE: { idFromString: String, get: () => ({
        async recordDenied(_engine: string, record: unknown) { records.push(record); },
        async engineEgress(call: EngineEgressCall) {
          calls.push(call);
          if (c.gate === 'spent' && call.op === 'spend' || c.gate === 'list' && call.op === 'models') return { allow: false };
          return { allow: true, seq, timing, ...(call.op === 'check' && { sink }), occurrenceReport: 1, ...scopeOf(source),
            ...(call.op === 'models' ? { source, listEpoch: c.gate === 'epoch' ? undefined : crypto.randomUUID() } : {}),
            ...(call.op === 'spend' && c.gate !== 'payer' ? { source } : {}), ...c.gate === 'authority' ? { seal: undefined } : {}, ...responses && c.gate !== 'binding' ? {
            binding: { model, effort: binding.effort, digest: catalogDigest(binding.tools) },
          } : {} };
        },
      }) },
    }, { containerId: 'a'.repeat(64), engine });
    const status = c.status ?? (c.sent ? 200 : c.decision === 'local' ? 404 : 520);
    assert.equal(response.status, status);
    assert.equal(await response.text(), c.upstream ?? (status === 404 ? local : c.error ? errorBody : 'Origin is disallowed'));
    assert.deepEqual(Object.fromEntries(response.headers), status === 520 ? blocked :
      c.decision === 'forwarded' ? { ...events, ...responses ? {} : { 'request-id': 'req' } } :
      c.error && !responses ? { ...json, 'retry-after': '3' } : json);
    assert.deepEqual(sent, c.sent ? [requests[c.sent]] : []);
    assert.deepEqual(reads, c.sent || c.gate === 'credential' ? [responses ? 'responses' : 'messages'] : []);
    const reports = c.name === 'token rejected'
      ? [{ ...empty, refusal: { v: 1, kind: 'rejected', id: source.bindingDigest } }] : c.reports;
    assert.deepEqual(calls.flatMap(call => call.op === 'report' ? [call.report] : []), reports ?? []);
    if (c.sent || c.gate === 'payer') {
      assert.deepEqual(calls.filter(call => call.op !== 'report').map(call => call.op), ['check', c.get ? 'models' : 'spend']);
      assert.equal(calls[0]?.placeholder, responses ? placeholder : auth.authorization.slice(7));
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(consoleCalls, [], 'the intercepted request must be silent');
    for (const record of records) recordOutbound(engine, 'a'.repeat(64), record, timing);
    assert.deepEqual(logs, [{ flueSubmissionRef, component: 'engine_egress', event: 'request', decision: c.decision, method,
      path: c.path ?? (responses ? 'responses' : '/v1/messages'), status, ms: 0,
      ...c.reason ? { reason: c.reason } : {}, ...status !== 520 ? { seq } : {},
      ...c.log }]);
  });
}

// These two guards defend against a policy returning an incomplete decision.
// A normal Codex models request without a binding is answered locally.
for (const reason of ['models_binding', 'rejection_proof'] as const) test('incomplete policy ' + reason, async () => {
  const { hostedSource } = await import('./fixtures/hosted-claude.ts');
  const source = await hostedSource('a', 'a', 'openai');
  const local = reason === 'models_binding';
  const records: unknown[] = [];
  const send = engineOutbound({ now: () => 0, fetch }, { ...companion, codex: { ...companion.codex, policy: {
    ...companion.codex.policy,
    identify: () => ({ placeholder, local, async validate() {
      if (local) return { async read() { throw new Error('unexpected read'); } };
      return { model, async send() { return new Response(null, { status: 401 }); } };
    } }),
    async refusal() { return { fields: {}, rejected: true, exhausted: false }; },
  } } });
  const response = await send(new Request(endpoint), {
    ...transport, CHICKPEA_TENANCY: 'installation', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    CHICKPEA_NATIVE_ENGINES: '[{"engine":"codex"}]',
    ENGINE: { idFromString: String, get: () => ({
      async engineEgress(call: EngineEgressCall) {
        return { allow: true, installationId: 'a', ...scopeOf(source), seq: 1, ...(call.op === 'spend' && { source }) };
      },
      async recordDenied(_engine: string, record: unknown) { records.push(record); },
    }) },
  }, { containerId: 'a'.repeat(64), engine: 'codex', installationId: 'a' });
  assert.equal(response.status, 520);
  assert.equal(records.length, 1);
  assert.equal(Reflect.get(records[0] as object, 'reason'), reason);
});
