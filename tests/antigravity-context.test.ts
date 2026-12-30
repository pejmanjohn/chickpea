import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AntigravityCleanupFailure } from '../src/sandbox/antigravity/acp.ts';
import { isolatedAntigravityRunner } from '../src/sandbox/antigravity/isolated-runner.ts';
import { runIsolatedAntigravityTurn } from '../src/sandbox/antigravity/isolated-turn.ts';
import { peer } from './helpers/antigravity-peer.ts';

const target = { key: 'a'.repeat(64), digest: 'b'.repeat(64), runnerId: 'runner', profileGeneration: 'g1', fence: 1 };
const message = 'Acknowledge the plan.';
const answer = 'ok 🌱';
type Scenario = 'ok' | 'declined' | 'cleanup' | 'tool' | 'unreviewed' | 'changed'
  | 'before prompt' | 'before review' | 'during review' | 'after review';

function fixture(scenario: Scenario) {
  const local = peer('context');
  const events: string[] = [], reviews: string[] = [], exchanges: string[] = [];
  const servers: unknown[] = [], prompts: unknown[] = [];
  let live = true;
  const { write, close, stdout } = local.channel;
  local.channel.write = line => {
    const { method, params } = JSON.parse(line);
    if (method === 'session/new') {
      servers.push(params.mcpServers);
      if (scenario === 'before prompt') live = false;
    }
    if (method === 'session/prompt') {
      prompts.push(params.prompt);
      if (scenario === 'tool') {
        // Follow the unexpected call with the peer's usual valid terminal answer.
        assert(stdout instanceof PassThrough);
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', method: 'session/update', params: {
            sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'first' },
          },
        }) + '\n');
      }
    }
    write(line);
  };
  local.channel.close = async () => {
    await close();
    // Make review before completion of the asynchronous cleanup observable.
    await setImmediate();
    events.push('close');
    if (scenario === 'cleanup') throw new Error('Synthetic cleanup failure.');
    if (scenario === 'before review') live = false;
  };
  const runner = isolatedAntigravityRunner({
    target, signal: AbortSignal.timeout(10_000),
    async claim(_, text) { events.push('claim'); return text === message; },
    current: async () => true, authorized: async () => live,
    catalog: {
      contextOnly: true, tools: [],
      prepare() { events.push('prepare'); return undefined; },
      reviewWithoutRead(text, signal) {
        events.push('review');
        reviews.push(text);
        if (scenario === 'during review') live = false;
        return !signal.aborted && scenario !== 'declined' && text === answer;
      },
    },
    async execute(request, access) {
      events.push('dispatch');
      const { descriptor } = request;
      assert.deepEqual(descriptor, { version: 1, id: descriptor.id, contextOnly: true, context: true, tools: [] });
      if (scenario === 'unreviewed') {
        events.push('report');
        return { text: answer, returnedModel: null, usage: null };
      }
      const result = await runIsolatedAntigravityTurn(structuredClone(request), {
        ...access,
        async launch() { events.push('launch'); return local.channel; },
        async exchange(value, signal) {
          const { kind } = value as { kind: string };
          exchanges.push(kind);
          return access.exchange(value, signal);
        },
      });
      events.push('report');
      if (scenario === 'after review') live = false;
      return scenario === 'changed' ? { ...result, text: result.text + ' ' } : result;
    },
  });
  return { runner, events, exchanges, reviews, servers, prompts, local };
}

test('a context-only turn reviews the exact reply once after ACP closes, even with another observer', async () => {
  const f = fixture('ok');
  const receipt = await f.runner.start(target, message);
  const result = await f.runner.observe(target, receipt);
  assert.deepEqual(result, {
    text: answer, returnedModel: null,
    usage: { inputTokens: 10, outputTokens: 8, totalTokens: 21, cacheReadTokens: 3, cacheWriteTokens: null },
  });
  assert.deepEqual(await f.runner.lookup(target), receipt);
  assert.deepEqual(await f.runner.observe(target, receipt), result);
  await assert.rejects(f.runner.start(target, message));
  assert.deepEqual(f.servers, [[]]);
  assert.deepEqual(f.prompts, [[{ type: 'text', text: message }]]);
  assert.deepEqual(f.local.events, ['initialize', 'session/new', 'session/set_config_option', 'session/prompt', 'close']);
  assert.deepEqual(f.events, ['claim', 'dispatch', 'launch', 'close', 'review', 'report']);
  assert.deepEqual(f.exchanges, ['begin', 'review']);
  assert.deepEqual(f.reviews, [answer]);
});

for (const stage of ['before prompt', 'before review', 'during review', 'after review'] as const) {
  test('a context-only turn withholds the answer when authority changes ' + stage, async () => {
    const f = fixture(stage);
    const receipt = await f.runner.start(target, message);
    await assert.rejects(f.runner.observe(target, receipt));
    assert.deepEqual(f.servers, [[]]);
    assert.equal(f.prompts.length, stage === 'before prompt' ? 0 : 1);
    const reviewed = stage === 'during review' || stage === 'after review';
    assert.deepEqual(f.reviews, reviewed ? [answer] : []);
    assert.deepEqual(f.events, [
      'claim', 'dispatch', 'launch', 'close',
      ...(reviewed ? ['review'] : []), ...(stage === 'after review' ? ['report'] : []),
    ]);
  });
}

test('an ACP tool call with no tools mounted retires the turn before review', async () => {
  const f = fixture('tool');
  const receipt = await f.runner.start(target, message);
  await assert.rejects(f.runner.observe(target, receipt));
  assert.deepEqual(f.servers, [[]]);
  assert.deepEqual(f.local.events.slice(-2), ['session/prompt', 'close']);
  assert.deepEqual(f.exchanges, ['begin']);
  assert.deepEqual(f.events, ['claim', 'dispatch', 'launch', 'close']);
});

test('failed ACP cleanup reaches the host without a context-only review', async () => {
  const f = fixture('cleanup');
  const receipt = await f.runner.start(target, message);
  await assert.rejects(f.runner.observe(target, receipt), AntigravityCleanupFailure);
  assert.deepEqual(f.exchanges, ['begin']);
  assert.deepEqual(f.events, ['claim', 'dispatch', 'launch', 'close']);
});

for (const scenario of ['unreviewed', 'declined', 'changed'] as const) {
  test('a context-only report that was ' + scenario + ' stays unavailable on reattachment', async () => {
    const f = fixture(scenario);
    const receipt = await f.runner.start(target, message);
    await assert.rejects(f.runner.observe(target, receipt));
    assert.deepEqual(await f.runner.lookup(target), receipt);
    await assert.rejects(f.runner.observe(target, receipt));
    await assert.rejects(f.runner.start(target, message));
    assert.deepEqual(f.reviews, scenario === 'unreviewed' ? [] : [answer]);
    assert.deepEqual(f.events, [
      'claim', 'dispatch', ...(scenario === 'unreviewed' ? [] : ['launch', 'close', 'review']),
      ...(scenario === 'declined' ? [] : ['report']),
    ]);
  });
}

test('an accidental empty catalog fails before a launch grant can be claimed', t => {
  const claim = t.mock.fn(async () => true);
  const prepare = () => undefined, reviewWithoutRead = () => true;
  const tool = { name: 'status', description: 'Check the order.', inputSchema: { type: 'object' } };
  for (const catalog of [
    { tools: [], prepare }, { tools: [], prepare, reviewWithoutRead }, { tools: [], prepare, contextOnly: true },
    { tools: [tool], prepare, contextOnly: true, reviewWithoutRead },
  ] as const) {
    assert.throws(() => isolatedAntigravityRunner({
      target, signal: new AbortController().signal, claim, catalog, current: async () => true, authorized: async () => true,
      async execute() { assert.fail('Unexpected dispatch'); },
    }), /unavailable/);
  }
  assert.equal(claim.mock.callCount(), 0);
});
