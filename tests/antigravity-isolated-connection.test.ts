import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AntigravityCleanupFailure } from '../src/sandbox/antigravity/acp.ts';
import { executeIsolatedTurn } from '../src/sandbox/antigravity/isolated-connection.ts';
import { createIsolatedEndpoint } from '../src/sandbox/antigravity/isolated-endpoint.ts';
import { isolatedAntigravityRunner } from '../src/sandbox/antigravity/isolated-runner.ts';
import type { ReadBridge } from '../src/sandbox/antigravity/read-bridge.ts';
import { peer, post } from './helpers/antigravity-peer.ts';

const target = { key: 'a'.repeat(64), digest: 'b'.repeat(64), runnerId: 'runner', profileGeneration: 'g1', fence: 1 };
const question = 'When does the replacement for P-481 arrive?';
const tool = { name: 'get_shipment', description: 'Find the delivery date.', inputSchema: { type: 'object' } };

function fixture(
  mode: 'context' | 'follow' | 'withdraw' | 'wait' | 'cleanup' | 'rpc', duringRead?: () => Promise<void>,
) {
  const local = peer(mode === 'cleanup' ? 'context' : mode);
  const events: string[] = [], replies: string[] = [], callbacks: string[] = [];
  if (mode === 'cleanup') {
    const close = local.channel.close;
    local.channel.close = async () => { await close(); throw new Error('Synthetic cleanup failure'); };
  }
  // Separate lifetimes. Only connection teardown can carry Stop to the guest.
  const endpoint = createIsolatedEndpoint({
    signal: AbortSignal.timeout(10_000),
    async launch() { events.push('launch'); return local.channel; },
  });
  const runner = isolatedAntigravityRunner({
    target, signal: AbortSignal.timeout(10_000),
    async claim(_, message) { events.push('claim'); return message === question; },
    current: async () => true,
    async authorized() {
      if (mode !== 'withdraw' || !local.events.includes('session/new')) return true;
      events.push('denied');
      return false;
    },
    catalog: {
      tools: [tool],
      reviewWithoutRead(text) { events.push('review'); return text === 'ok 🌱'; },
      prepare(name, { order }) {
        if (name !== tool.name || (order !== 'P-481' && order !== 'R-663')) return;
        return async () => {
          events.push(order);
          if (order === 'P-481') {
            await duringRead?.();
            return { output: '{"replacement":"R-663"}', more: true };
          }
          return {
            output: '{"date":"2031-09-06","code":"Q73"}',
            reviewReply(text) { events.push('review'); return text === '2031-09-06 Q73'; },
          };
        };
      },
    },
    execute(request, access) {
      return executeIsolatedTurn(request, {
        signal: access.signal,
        authorize() { callbacks.push('authorize'); return access.authorize(); },
        exchange(message, signal) { callbacks.push('exchange'); return access.exchange(message, signal); },
      }, {
        async send(frame, signal) {
          signal.throwIfAborted();
          const reply = await endpoint.receive(frame);
          replies.push(JSON.parse(new TextDecoder().decode(reply)).kind);
          return reply;
        },
        async close() {
          events.push('closing');
          await endpoint.close();
          // Make a missing await observable even when ACP already closed.
          await setImmediate();
          events.push('closed');
        },
      });
    },
  });
  async function run() {
    const receipt = await runner.start(target, question);
    return runner.observe(target, receipt);
  }
  return { local, events, replies, callbacks, run, runner };
}

test('each guest check reaches the host and a reviewed reply waits for teardown', async () => {
  for (const mode of ['context', 'follow'] as const) {
    const f = fixture(mode);
    const orders = mode === 'follow' ? ['P-481', 'R-663'] : [];
    assert.deepEqual(await f.run(), {
      text: mode === 'follow' ? '2031-09-06 Q73' : 'ok 🌱', returnedModel: null,
      usage: { inputTokens: 10, outputTokens: 8, totalTokens: 21, cacheReadTokens: 3, cacheWriteTokens: null },
    });
    assert.deepEqual(f.events, ['claim', 'launch', ...orders, 'review', 'closing', 'closed']);
    assert.equal(f.callbacks[0], 'authorize');
    assert.deepEqual(f.replies, [...f.callbacks.slice(1), 'complete']);
    assert(f.callbacks.includes('authorize'));
    assert.equal(f.callbacks.filter(kind => kind === 'exchange').length, orders.length + 2);
    assert.deepEqual(f.local.events.filter(e => e === 'session/prompt' || e === 'close'), ['session/prompt', 'close']);
  }
});

test('overlapping MCP checks wait for the host read and each gets its own authorization', async () => {
  let server: ReadBridge['server'];
  const checks: Promise<number>[] = [];
  let before = 0, waiting = 0;
  const f = fixture('follow', async () => {
    before = f.callbacks.length;
    // Hold the read until the actual loopback server has consumed both bodies.
    const arrived = Promise.withResolvers<void>();
    const responses: ServerResponse[] = [];
    const requests = channel('http.server.request.start');
    const observe = (message: unknown) => {
      const { request, response } = message as { request: IncomingMessage; response: ServerResponse };
      if (request.url === new URL(server.url).pathname) request.once('end', () => {
        if (responses.push(response) === 2) arrived.resolve();
      });
    };
    requests.subscribe(observe);
    try {
      for (const method of ['ping', 'tools/list']) {
        checks.push(post({ server }, {}, method).then(async reply => {
          await reply.text();
          return reply.status;
        }).catch(() => 0));
      }
      await Promise.race([arrived.promise, ...checks]);
      await setImmediate();
      waiting = responses.filter(response => !response.headersSent).length;
      assert.equal(f.callbacks.length, before);
    } finally { requests.unsubscribe(observe); }
  });
  const write = f.local.channel.write;
  f.local.channel.write = line => {
    const frame = JSON.parse(line);
    if (frame.method === 'session/new') server = frame.params.mcpServers[0];
    write(line);
  };
  assert.equal((await f.run()).text, '2031-09-06 Q73');
  assert.equal(waiting, 2);
  assert.deepEqual(await Promise.all(checks), [200, 200]);
  // Both checks, release of the first read, then permission and access for the second.
  assert.deepEqual(f.callbacks.slice(before, f.callbacks.indexOf('exchange', before)), Array(5).fill('authorize'));
  assert.deepEqual(f.events, ['claim', 'launch', 'P-481', 'R-663', 'review', 'closing', 'closed']);
});

test('an ACP error returns a failed guest response and closes without publishing', async () => {
  const f = fixture('rpc');
  await assert.rejects(f.run(), { message: 'Isolated Antigravity execution unavailable.' });
  assert.equal(f.replies.at(-1), 'failed');
  assert.deepEqual(f.events, ['claim', 'launch', 'closing', 'closed']);
  assert.deepEqual(f.local.events.slice(-2), ['session/prompt', 'close']);
});

test('withdrawal after session creation reaches the guest before the prompt', async () => {
  const f = fixture('withdraw');
  await assert.rejects(f.run());
  assert.deepEqual(f.events, ['claim', 'launch', 'denied', 'closing', 'closed']);
  assert(f.local.events.includes('session/new'));
  assert(!f.local.events.includes('session/prompt'));
  assert.equal(f.local.events.at(-1), 'close');
});

test('Stop interrupts a pending connection and discards the late ACP reply', async () => {
  const f = fixture('wait');
  const pending = f.run();
  await Promise.race([f.local.prompted, pending.then(() => assert.fail('Unexpected reply before Stop.'))]);
  const rejected = assert.rejects(pending);
  await f.runner.stop(target);
  await rejected;
  assert.deepEqual(f.local.events.slice(-2), ['session/cancel', 'close']);
  assert.deepEqual(f.events, ['claim', 'launch', 'closing', 'closed']);
});

test('guest cleanup failure withholds the reviewed answer and reaches the host as a cleanup failure', async () => {
  const f = fixture('cleanup');
  await assert.rejects(f.run(), AntigravityCleanupFailure);
  assert.equal(f.replies.at(-1), 'cleanup_failed');
  assert.deepEqual(f.events.filter(e => e !== 'closed'), ['claim', 'launch', 'review', 'closing']);
  assert.equal(f.local.events.at(-1), 'close');
});
