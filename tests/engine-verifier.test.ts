import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get, type IncomingMessage } from 'node:http';
import { test } from 'node:test';
// @ts-expect-error The verifier runs inside the offline Docker fixture.
import { explain, unknownEvent } from '../scripts/fixtures/engine-refusal.mjs';
// @ts-expect-error The forward proxy runs inside the offline Docker fixture.
import { intercept } from '../scripts/fixtures/engine-proxy.mjs';
import { messagesPolicy } from '../src/sandbox/native/claude-outbound.ts';
import { responsesPolicy } from '../src/sandbox/native/codex-policy.ts';
import { binding, body, endpoint, headers, meta } from './fixtures/codex/request.ts';

test('CLI refusals identify header and field names without echoing values', async () => {
  const secret = 'never-print-this';
  const arrival = { ...binding, seq: 1, binding: { ...binding, digest: 'fixture' } };
  const request = (data: object, extra = {}) => new Request(endpoint, {
    method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(data),
  });
  const diagnose = (req: Request, reason: string) => explain(responsesPolicy, req, arrival, reason, binding.model, binding.effort);
  assert.equal(await diagnose(request(body, { cookie: secret }), 'headers'), 'header cookie');
  assert.equal(await diagnose(request(body, { 'user-agent': secret }), 'headers'), 'header user-agent');
  assert.equal(await diagnose(request({ ...body, additional: secret }), 'body_shape'), 'field additional');
  assert.equal(await diagnose(request({ ...body, client_metadata: { ...body.client_metadata,
    'x-codex-turn-metadata': JSON.stringify({ ...meta, extra: secret }),
  } }), 'metadata'), 'field client_metadata.x-codex-turn-metadata.extra');
  assert.equal(await diagnose(new Request(endpoint + '/new?value=' + secret), 'denied_request'), 'path /backend-api/codex/responses/new');
  const messages = request({ messages: [{ content: [{ type: 'text', file_id: secret }] }] });
  assert.equal(await explain(messagesPolicy, messages, { claude: {} }, 'body_field'), 'field messages.0.content.0.file_id');
  assert.equal(await explain(messagesPolicy, messages, {}, 'header_beta'), 'header anthropic-beta');
});

test('unknown CLI notifications, items and SDK subtypes report only their protocol name', () => {
  assert.equal(unknownEvent('codex', { method: 'turn/started' }), undefined);
  assert.equal(unknownEvent('codex', { method: 'turn/new', params: { text: 'private' } }), 'turn/new');
  assert.equal(unknownEvent('codex', { method: 'item/started', params: { item: { type: 'newItem' } } }), 'item/started/newItem');
  assert.equal(unknownEvent('claude-code', { type: 'system', subtype: 'init' }), undefined);
  assert.equal(unknownEvent('claude-code', { type: 'system', subtype: 'new', data: 'private' }), 'system/new');
  assert.equal(unknownEvent('claude-code', { type: 'stream_event', event: { type: 'new' } }), 'stream_event/new');
  assert.equal(unknownEvent('claude-code', { type: 'unknown with content' }), 'invalid');
  const stopped = { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' };
  assert.equal(unknownEvent('claude-code', stopped), 'result/error_during_execution');
  assert.equal(unknownEvent('claude-code', stopped, true), undefined);
  assert.equal(unknownEvent('claude-code', { ...stopped, terminal_reason: 'other' }, true), 'result/error_during_execution');
});

test('a new HTTP host and port reach the verifier and the refusal omits the query', async t => {
  const seen: string[] = [];
  const proxy = await intercept((request: Request, target: string) => {
    seen.push(request.url, target);
    return new Response(null, { status: 520 });
  }, (reason: string) => seen.push(reason));
  t.after(() => proxy.close());
  const path = 'http://new.example.invalid:8081/v2/submit?data=hidden';
  const [response] = await once(get(proxy.env.HTTP_PROXY, { path }), 'response') as [IncomingMessage];
  response.resume();
  assert.equal(response.statusCode, 520);
  assert.deepEqual(seen, [path, 'new.example.invalid:8081/v2/submit']);
});
