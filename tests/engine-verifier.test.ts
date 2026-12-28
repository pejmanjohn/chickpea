import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error The verifier runs inside the offline Docker fixture.
import { explain, unknownEvent } from '../scripts/fixtures/engine-refusal.mjs';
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
});
