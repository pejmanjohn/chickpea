import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { openReadCatalog, type ReadBridge } from '../src/sandbox/antigravity/read-bridge.ts';
import type { ApprovedReadCatalog } from '../src/sandbox/antigravity/read-catalog.ts';
import { createReadSession, sessionCatalog } from '../src/sandbox/antigravity/read-session.ts';
import { permission, post, valid } from './helpers/antigravity-peer.ts';

const tools = [{
  name: valid.name, description: 'Read a synthetic shipment.',
  inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] },
}];
const access = () => ({ signal: AbortSignal.timeout(10_000), authorize: async () => true });
const answer = 'The shipment arrives on Friday.';
type Mode = 'direct' | 'mirrored';

async function fixture(t: TestContext, mode: Mode, prepare: ApprovedReadCatalog['prepare']) {
  const catalog = { tools, prepare };
  const owner = mode === 'mirrored' ? createReadSession(catalog, access()) : undefined;
  const results: unknown[] = [];
  if (owner) t.after(() => owner.close());
  const mounted = owner ? sessionCatalog(owner.descriptor, async request => {
    const value = await owner.exchange(request);
    if (value.kind === 'result') results.push(value);
    return value;
  }) : catalog;
  const bridge = await openReadCatalog(mounted, access());
  t.after(() => bridge.close());
  return { bridge, owner, results };
}

async function read(bridge: ReadBridge, id: string) {
  assert(bridge.ready());
  assert.equal(bridge.permission(permission(id), id), 'single');
  const response = await post(bridge, valid);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).result.content, [{ type: 'text', text: id }]);
  assert(!bridge.released());
  assert(!await bridge.verifyReply(answer));
  assert(bridge.complete(id));
  assert(bridge.released());
}

for (const mode of ['direct', 'mirrored'] as const) {
  test(mode + ' bridge allows another ordinary read but requires final review after a reply-only result', async t => {
    for (const approved of [true, false]) {
      const calls: string[] = [], reviews: string[] = [];
      const { bridge, owner, results } = await fixture(t, mode, (_, __, { callId }) => {
        calls.push(callId);
        if (callId === 'first') return async () => ({
          output: callId, reviewReply: () => assert.fail('the earlier review was replaced'),
        });
        return async () => ({
          output: callId, replyOnly: true,
          async reviewReply(text, signal) {
            reviews.push(text);
            return !signal.aborted && approved;
          },
        });
      });
      await read(bridge, 'first');
      await read(bridge, 'last');
      assert(!bridge.ready());
      assert.equal(bridge.permission(permission('extra'), 'extra'), undefined);
      assert.deepEqual(calls, ['first', 'last']);
      assert.deepEqual(reviews, []);
      if (owner) {
        const header = { version: 1, id: owner.descriptor.id, kind: 'result' };
        assert.deepEqual(results, [
          { ...header, sequence: 1, output: 'first', next: 'either' },
          { ...header, sequence: 2, output: 'last', next: 'reply' },
        ]);
        assert(!owner.approved(answer));
      }
      const decision = bridge.verifyReply(answer);
      if (owner && !approved) await assert.rejects(decision, /Read session unavailable/);
      else assert.equal(await decision, approved);
      assert.deepEqual(reviews, [answer]);
      if (owner) assert.equal(owner.approved(answer), approved);
      assert(!bridge.ready());
    }
  });

  test(mode + ' bridge refuses ambiguous or malformed reply-only decisions without releasing output', async t => {
    const reviewReply = () => true;
    for (const decision of [
      { replyOnly: true }, { replyOnly: true, more: true }, { replyOnly: true, expectedReply: answer },
      { replyOnly: true, reviewReply, more: true }, { replyOnly: true, reviewReply, expectedReply: answer },
      { replyOnly: false, reviewReply }, { replyOnly: 'true', reviewReply },
    ]) {
      const { bridge, owner, results } = await fixture(t, mode, () => async () => ({ output: 'held', ...decision } as never));
      assert.equal(bridge.permission(permission(), 'call'), 'single');
      const response = await post(bridge, valid);
      assert.equal(response.status, 403);
      assert.equal(await response.text(), '');
      assert(!bridge.complete('call'));
      assert(!bridge.ready());
      assert(!await bridge.verifyReply(answer));
      if (owner) assert(!owner.approved(answer));
      assert.deepEqual(results, []);
    }
  });
}

test('the session owner independently refuses a later read after a reply-only result', async t => {
  const calls: string[] = [];
  const owner = createReadSession({
    tools,
    prepare: (_, __, { callId }) => {
      calls.push(callId);
      return async () => ({ output: 'Friday', replyOnly: true, reviewReply: () => true });
    },
  }, access());
  t.after(() => owner.close());
  const request = { version: 1, id: owner.descriptor.id, kind: 'read', name: valid.name, args: valid.arguments };
  await owner.exchange({ ...request, sequence: 1, callId: 'first' });
  await assert.rejects(owner.exchange({ ...request, sequence: 2, callId: 'extra' }), /Read session unavailable/);
  assert.deepEqual(calls, ['first']);
  assert(!owner.approved(answer));
});
