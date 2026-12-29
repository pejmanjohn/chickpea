import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AntigravityTurnFailure } from '../src/sandbox/antigravity/acp.ts';
import { openReadCatalog, type ApprovedReadCatalog } from '../src/sandbox/antigravity/read-bridge.ts';
import { peer, permission, post, valid } from './helpers/antigravity-peer.ts';

const shipment = {
  name: 'get_shipment', description: 'Look up the shipment for an order.',
  inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'], additionalProperties: false },
};
const access = () => ({ signal: AbortSignal.timeout(10_000), authorize: async () => true });

type Review = NonNullable<ApprovedReadCatalog['reviewWithoutRead']>;

function delayedReview(t: TestContext) {
  const entered = Promise.withResolvers<AbortSignal>();
  const decision = Promise.withResolvers<boolean>();
  const seen: string[] = [];
  const review: Review = (text, signal) => {
    seen.push(text);
    entered.resolve(signal);
    return decision.promise;
  };
  t.after(() => decision.resolve(false));
  return { review, seen, decide: decision.resolve, entered: entered.promise };
}

function reviewingCatalog(mode: 'context' | 'single', review: Review): ApprovedReadCatalog {
  if (mode === 'context') return { tools: [shipment], reviewWithoutRead: review, prepare: () => undefined };
  return {
    tools: [shipment],
    prepare: () => async () => ({ output: '{"date":"2031-09-06","code":"Q73"}', reviewReply: review }),
  };
}

for (const mode of ['context', 'single'] as const) {
  test('the terminal answer waits for asynchronous host review after ' +
      (mode === 'context' ? 'a context-only turn' : 'a completed read'), { timeout: 5_000 }, async t => {
    const gate = delayedReview(t);
    const bridge = await openReadCatalog(reviewingCatalog(mode, gate.review), access());
    const local = peer(mode, bridge);
    const answer = mode === 'context' ? 'ok 🌱' : '2031-09-06 Q73';
    const turn = local.run();
    const signal = await gate.entered;
    // Let the current event loop turn finish while approval is withheld.
    assert.equal(await Promise.race([turn, setImmediate('waiting')]), 'waiting');
    assert(!signal.aborted);
    assert.deepEqual(gate.seen, [answer]);
    assert.equal(local.replies.length, mode === 'context' ? 0 : 1);
    gate.decide(true);
    assert.equal((await turn).text, answer);
    assert.deepEqual(gate.seen, [answer]);
    assert.equal(local.events.at(-1), 'close');
  });
}

test('a declined, non-boolean or rejected asynchronous review cannot release a reply', async () => {
  for (const decision of [false, 1, 'error'] as const) {
    const bridge = await openReadCatalog(reviewingCatalog('context', async () => {
      if (decision === 'error') throw new Error('private review details');
      return decision as boolean;
    }), access());
    await assert.rejects(peer('context', bridge).run(), { kind: 'terminal', message: 'Antigravity turn unavailable.' });
  }
});

test('approval must still have host authority after the reviewer finishes', { timeout: 5_000 }, async t => {
  const gate = delayedReview(t);
  let active = true;
  let checkedAfterLoss = false;
  const bridge = await openReadCatalog(reviewingCatalog('context', gate.review), {
    ...access(),
    async authorize() {
      if (!active) checkedAfterLoss = true;
      return active;
    },
  });
  const turn = peer('context', bridge).run();
  await gate.entered;
  active = false;
  gate.decide(true);
  await assert.rejects(turn, { kind: 'terminal', message: 'Antigravity turn unavailable.' });
  assert(checkedAfterLoss);
});

test('a cancelled review cannot release an answer even when the host later approves', { timeout: 5_000 }, async t => {
  const gate = delayedReview(t);
  const lifetime = new AbortController();
  const bridge = await openReadCatalog(reviewingCatalog('context', gate.review), {
    ...access(), signal: lifetime.signal,
  });
  t.after(() => bridge.close());
  const result = bridge.verifyReply('Ready');
  const signal = await gate.entered;
  assert(!signal.aborted);
  lifetime.abort();
  assert(signal.aborted);
  gate.decide(true);
  assert.equal(await result, false);
});

test('ACP Stop closes the turn while a read reviewer is still waiting', { timeout: 5_000 }, async t => {
  const gate = delayedReview(t);
  const bridge = await openReadCatalog(reviewingCatalog('single', gate.review), access());
  const local = peer('single', bridge);
  const turn = local.run();
  const signal = await gate.entered;
  assert(!signal.aborted);
  // No decision arrives before cleanup. The reviewer ignores cancellation.
  local.controller.abort();
  await assert.rejects(turn, error => error instanceof AntigravityTurnFailure && error.kind === 'cancelled');
  assert(signal.aborted);
  assert.equal(bridge.released(), false);
  assert.equal(local.events.at(-1), 'close');
  assert.equal(local.events.filter(event => event === 'session/prompt').length, 1);
});

test('a newer read invalidates an in-flight decision even with the same reviewer and text', { timeout: 5_000 }, async t => {
  const gate = delayedReview(t);
  const bridge = await openReadCatalog(reviewingCatalog('single', gate.review), access());
  t.after(() => bridge.close());
  async function read(id: string) {
    assert.equal(bridge.permission(permission(id), id), 'single');
    const response = await post(bridge, valid);
    assert.equal(response.status, 200);
    await response.text();
    assert(bridge.complete(id));
  }
  await read('first');
  const old = bridge.verifyReply('2031-09-06 Q73');
  await gate.entered;
  await read('second');
  gate.decide(true);
  assert.equal(await old, false);
  assert.equal(await bridge.verifyReply('2031-09-06 Q73'), true);
  assert.deepEqual(gate.seen, ['2031-09-06 Q73', '2031-09-06 Q73']);
});
