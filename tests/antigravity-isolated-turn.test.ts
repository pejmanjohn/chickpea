import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isolatedAntigravityRunner } from '../src/sandbox/antigravity/isolated-runner.ts';
import { runIsolatedAntigravityTurn } from '../src/sandbox/antigravity/isolated-turn.ts';
import { MAX_PROMPT_JSON_BYTES } from '../src/sandbox/antigravity/turn-limits.ts';
import { createReadSession } from '../src/sandbox/antigravity/read-session.ts';
import { peer } from './helpers/antigravity-peer.ts';

const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const tool = { name: 'get_shipment', description: 'Find the delivery date.', inputSchema: { type: 'object' } };
const target = { key: 'a'.repeat(64), digest: 'b'.repeat(64), runnerId: 'runner', profileGeneration: 'g1', fence: 1 };
const question = 'When does the replacement for P-481 arrive?';
const answer = '2031-09-06 Q73';

function fixture(mode: string, questionText = question) {
  const local = peer(mode);
  const reads: string[] = [], reviews: string[] = [], prompts: string[] = [];
  const write = local.channel.write;
  local.channel.write = line => {
    const frame = JSON.parse(line);
    if (frame.method === 'session/prompt') prompts.push(frame.params.prompt[0].text);
    write(line);
  };
  const runner = isolatedAntigravityRunner({
    target, signal: AbortSignal.timeout(10_000),
    claim: async (_, message) => message === questionText,
    current: async () => true, authorized: async () => true,
    catalog: {
      tools: [tool],
      reviewWithoutRead(text) {
        reviews.push(text);
        return text === 'ok 🌱';
      },
      prepare(name, args) {
        if (name !== tool.name || args.order !== (reads.length ? 'R-663' : 'P-481')) return;
        return async () => {
          reads.push(String(args.order));
          if (reads.length === 1) return { output: '{"replacement":"R-663"}', more: true };
          return {
            output: '{"date":"2031-09-06","code":"Q73"}',
            async reviewReply(text) {
              reviews.push(text);
              return text === answer;
            },
          };
        };
      },
    },
    async execute(request, access) {
      const result = await runIsolatedAntigravityTurn(wire(request), {
        signal: access.signal, authorize: access.authorize,
        async exchange(message, signal) { return wire(await access.exchange(wire(message), signal)); },
        async launch() { return local.channel; },
      });
      return wire(result);
    },
  });
  async function run() {
    const receipt = await runner.start(target, questionText);
    return runner.observe(target, receipt);
  }
  return { local, reads, reviews, prompts, runner, run };
}

test('an isolated ACP prompt can follow a replacement or answer from context with host review', async () => {
  for (const mode of ['follow', 'context']) {
    const f = fixture(mode);
    const text = mode === 'context' ? 'ok 🌱' : answer;
    assert.deepEqual(await f.run(), {
      text, returnedModel: null,
      usage: { inputTokens: 10, outputTokens: 8, totalTokens: 21, cacheReadTokens: 3, cacheWriteTokens: null },
    });
    assert.deepEqual(f.prompts, [question]);
    assert.deepEqual(f.reads, mode === 'context' ? [] : ['P-481', 'R-663']);
    assert.deepEqual(f.local.replies.map(r => r.status), mode === 'context' ? [] : [200, 200]);
    assert.deepEqual(f.reviews, [text]);
    assert.equal(f.local.events.at(-1), 'close');
  }
});

test('an incomplete read or a rejected final answer closes the isolated channel without another prompt', async () => {
  for (const mode of ['early', 'hallucinated']) {
    const f = fixture(mode);
    await assert.rejects(f.run());
    assert.deepEqual(f.prompts, [question]);
    assert.deepEqual(f.reads, mode === 'early' ? ['P-481'] : ['P-481', 'R-663']);
    assert.deepEqual(f.reviews, mode === 'early' ? [] : ['different answer']);
    assert.equal(f.local.events.at(-1), 'close');
  }
});

test('an approved reply is withheld if the isolated channel fails to close cleanly', async () => {
  const f = fixture('context');
  const close = f.local.channel.close;
  f.local.channel.close = async () => {
    await close();
    throw new Error('Synthetic channel cleanup failed.');
  };
  await assert.rejects(f.run());
  assert.deepEqual(f.prompts, [question]);
  assert.deepEqual(f.reviews, ['ok 🌱']);
  assert.equal(f.local.events.at(-1), 'close');
});

test('Stop cancels a pending isolated prompt and discards the late reply before closing', async () => {
  const f = fixture('wait');
  const pending = f.run();
  await Promise.race([f.local.prompted, pending.then(() => assert.fail('Unexpected reply before Stop.'))]);
  const rejected = assert.rejects(pending);
  await f.runner.stop(target);
  await rejected;
  assert.deepEqual(f.local.events.slice(-2), ['session/cancel', 'close']);
  assert.deepEqual(f.prompts, [question]);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.reviews, []);
});

test('one long prompt reaches ACP intact and excess bytes are refused before a claim', async () => {
  const full = '🌱'.repeat((MAX_PROMPT_JSON_BYTES - 2) / 4);
  const f = fixture('context', full);
  assert.equal((await f.run()).text, 'ok 🌱');
  assert.deepEqual(f.prompts, [full]);

  const claims: string[] = [];
  const runner = isolatedAntigravityRunner({
    target, signal: AbortSignal.timeout(10_000), current: async () => true, authorized: async () => true,
    async claim() { claims.push('claimed'); return false; },
    catalog: { tools: [tool], prepare: () => undefined },
    execute: async () => assert.fail(),
  });
  await assert.rejects(runner.start(target, full + 'x'));
  assert.deepEqual(claims, []);
});

test('invalid requests and withdrawn authority cannot launch an isolated ACP channel', async t => {
  const owner = createReadSession({ tools: [tool], prepare: () => undefined }, {
    signal: AbortSignal.timeout(10_000), authorize: async () => true,
  });
  t.after(owner.close);
  const request = { message: question, descriptor: owner.descriptor };
  const launch = t.mock.fn(async () => assert.fail('Unexpected launch.'));
  const exchange = t.mock.fn(async () => assert.fail('Unexpected read.'));
  const access = { signal: AbortSignal.timeout(10_000), authorize: async () => true, launch, exchange };
  for (const invalid of [
    { ...request, message: ' ' }, { ...request, message: 'x'.repeat(MAX_PROMPT_JSON_BYTES - 1) },
    { ...request, message: '\u0001'.repeat(64_001) },
    { ...request, descriptor: { ...request.descriptor, tools: [] } },
  ]) await assert.rejects(runIsolatedAntigravityTurn(wire(invalid), access));
  await assert.rejects(runIsolatedAntigravityTurn(wire(request), { ...access, authorize: async () => false }));
  const controller = new AbortController();
  await assert.rejects(runIsolatedAntigravityTurn(wire(request), {
    ...access, signal: controller.signal, async authorize() { controller.abort(); return true; },
  }));
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(exchange.mock.callCount(), 0);
});
