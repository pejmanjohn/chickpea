import assert from 'node:assert/strict';
import { test } from 'node:test';
import { practiceToolsDigest } from '../src/state/linked-practice-driver.ts';
import { practiceModelRequest } from '../src/state/practice-model-request.ts';
import { body, message } from './helpers/practice-responses.ts';

const lookup = {
  name: 'orders', description: 'Find an order',
  inputSchema: { type: 'object', properties: { order: { type: 'string', pattern: '^[0-9]+$', minLength: 1 } } },
};
const other = { ...lookup, name: 'status' };
const slackTools = [lookup, other];
const tools = slackTools.map(({ name, description }) => ({
  type: 'function', name, description, strict: false, parameters: { type: 'object', properties: { order: { type: 'string' } } },
}));
const input = [message('user', 'When does order 44 ship?')];
const request = (definitions: unknown[]) => new Request('http://127.0.0.1/model', {
  method: 'POST', body: JSON.stringify({ ...body, input, tools: definitions }),
});

test('the provider gets the original Slack schemas even when Codex omits constraints or supplies other parameters', async () => {
  const substituted = [{ ...tools[0], parameters: { type: 'object', description: 'foreign definition' } }, tools[1]];
  const first = await practiceModelRequest(request(tools), { slackTools });
  const second = await practiceModelRequest(request(substituted), { slackTools });
  assert.ok(typeof first === 'object');
  assert.deepEqual(second, first);
  assert.equal(first.toolsDigest, practiceToolsDigest(slackTools));
  assert.deepEqual(JSON.parse(first.wire).tools[0].parameters, lookup.inputSchema);
  assert.equal(first.requestBytes, Buffer.byteLength(first.wire));
  const original = await practiceModelRequest(request(tools));
  assert.ok(typeof original === 'object');
  assert.notEqual(original.toolsDigest, first.toolsDigest);
  assert.deepEqual(JSON.parse(original.wire).tools, tools);
});

test('a different Slack roster or a schema that exceeds the wire limit is refused', async () => {
  const [a, b] = tools;
  for (const definitions of [
    [a], [a, b, a], [b, a], [a, a], [{ ...a, name: 'other' }, b], [{ ...a, description: 'Changed' }, b],
    [{ type: 'web_search' }, b],
  ]) {
    assert.equal(await practiceModelRequest(request(definitions), { slackTools }), 'settings');
  }
  const oversized = { ...lookup, inputSchema: { type: 'object', description: '注'.repeat(90_000) } };
  assert.equal(await practiceModelRequest(request(tools), { slackTools: [oversized, other] }), 'bytes');
});
