import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AntigravityCleanupFailure } from '../src/sandbox/antigravity/acp.ts';
import { createIsolatedEndpoint } from '../src/sandbox/antigravity/isolated-endpoint.ts';
import { executeIsolatedTurn, type IsolatedConnection } from '../src/sandbox/antigravity/isolated-connection.ts';
import {
  MAX_CALLBACK_BYTES, MAX_DISPATCH_BYTES, MAX_TURN_FRAMES, readGuestFrame, readHostFrame,
  writeGuestFrame, writeHostFrame,
} from '../src/sandbox/antigravity/isolated-frames.ts';

const id = randomUUID();
const descriptor = {
  version: 1 as const, id, context: true,
  tools: [{ name: 'lookup', description: 'Find one order.', inputSchema: { type: 'object' } }],
};
const request = { message: 'Order 🌱', descriptor };
const access = {
  signal: new AbortController().signal,
  async authorize() { return true; },
  async exchange(): Promise<unknown> { assert.fail('Unexpected callback'); },
};
const bytes = (input: unknown) => Buffer.from(JSON.stringify(input));

test('the dispatch preserves the descriptor and binds the first request to its session', () => {
  const dispatch = writeHostFrame(id, 0, { kind: 'execute', request });
  const result = readHostFrame(dispatch, 0);
  assert.equal(result.kind, 'execute');
  assert.equal(JSON.stringify(result.request), JSON.stringify(request));
  const first = { version: 1, id, sequence: 0, kind: 'execute', request };
  for (const changed of [
    { ...first, version: 2 }, { ...first, id: randomUUID() }, { ...first, sequence: 1 },
    { ...first, request: { ...request, receipt: 'unexpected' } }, { ...first, extra: true },
    { ...first, kind: 'respond', value: true },
  ]) assert.throws(() => readHostFrame(bytes(changed), 0), /Invalid Antigravity frame/);
  assert.throws(() => readHostFrame(dispatch, 1));
  const follow = writeHostFrame(id, 1, { kind: 'respond', value: true });
  assert.equal(readHostFrame(follow, 1).kind, 'respond');
  assert.throws(() => readHostFrame(follow, 0));
  assert.throws(() => readHostFrame(follow, 2));
});

test('frame limits apply to encoded bytes on both ends before JSON parsing', () => {
  assert.throws(() => writeHostFrame(id, 1, { kind: 'respond', value: 'not a decision' }));
  assert.throws(() => writeGuestFrame(id, 1, { kind: 'exchange', message: false }));
  const large = '🌱'.repeat(MAX_CALLBACK_BYTES / 4);
  assert.throws(() => writeGuestFrame(id, 0, { kind: 'complete', answer: { text: large } }));
  assert.throws(() => writeHostFrame(id, 1, { kind: 'respond', value: { output: large } }));
  const dispatch = writeHostFrame(id, 0, { kind: 'execute', request });
  const reply = writeGuestFrame(id, 0, { kind: 'authorize' });
  const padded = (input: Uint8Array, count: number) => {
    const value = Buffer.alloc(count, ' ');
    value.set(input);
    return value;
  };
  assert.equal(readHostFrame(padded(dispatch, MAX_DISPATCH_BYTES), 0).id, id);
  assert.throws(() => readHostFrame(padded(dispatch, MAX_DISPATCH_BYTES + 1), 0));
  assert.equal(readGuestFrame(padded(reply, MAX_CALLBACK_BYTES), id, 0).kind, 'authorize');
  assert.throws(() => readGuestFrame(padded(reply, MAX_CALLBACK_BYTES + 1), id, 0));
  const invalid = Buffer.from(dispatch);
  invalid[invalid.indexOf('🌱')] = 0xff;
  assert.throws(() => readHostFrame(invalid, 0), /^Error: Invalid Antigravity frame\.$/);
});

test('a lost, mismatched, malformed or failed report closes the connection without another send', async () => {
  const metadata = { version: 1, id, sequence: 0, kind: 'authorize' };
  for (const reply of [
    null, Buffer.from('private'), bytes({ ...metadata, version: 2 }), bytes({ ...metadata, id: randomUUID() }),
    bytes({ ...metadata, sequence: 1 }), bytes({ ...metadata, extra: 'private' }), bytes({ ...metadata, kind: 'failed' }),
  ]) {
    const events: string[] = [];
    await assert.rejects(executeIsolatedTurn(request, access, {
      async send() {
        events.push('send');
        if (reply === null) throw new Error('private');
        return reply;
      },
      async close() { events.push('close'); },
    }), /^Error: Antigravity connection unavailable\.$/);
    assert.deepEqual(events, ['send', 'close']);
  }
});

test('each authorization needs a fresh decision and the caller cannot exceed the frame budget', async () => {
  let calls = 0, decisions = 0, closed = 0;
  await assert.rejects(executeIsolatedTurn(request, {
    ...access, async authorize() { decisions++; return true; },
  }, {
    async send(frame) {
      const command = readHostFrame(frame, calls);
      if (command.kind === 'respond') assert.equal(command.value, true);
      return writeGuestFrame(id, calls++, { kind: 'authorize' });
    },
    async close() { closed++; },
  }));
  assert.deepEqual([calls, decisions, closed], [MAX_TURN_FRAMES, MAX_TURN_FRAMES, 1]);
});

test('revocation closes a stalled send or callback and ignores a delayed response', async () => {
  for (const stage of ['send', 'authorize', 'exchange']) {
    const controller = new AbortController();
    const pending = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let sent = 0, closed = 0, called = 0;
    const result = executeIsolatedTurn(request, {
      ...access, signal: controller.signal,
      async exchange() {
        entered.resolve();
        await pending.promise;
        return true;
      },
      async authorize() {
        if (++called === 1) return true;
        entered.resolve();
        await pending.promise;
        return true;
      },
    }, {
      async send(_, signal) {
        assert.equal(signal, controller.signal);
        sent++;
        if (stage === 'send') { entered.resolve(); await pending.promise; }
        if (stage === 'exchange') return writeGuestFrame(id, 0, { kind: 'exchange', message: {} });
        return writeGuestFrame(id, 0, { kind: 'authorize' });
      },
      async close() { closed++; },
    });
    await entered.promise;
    controller.abort();
    await assert.rejects(result);
    pending.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([sent, closed, called], [1, 1, stage === 'authorize' ? 2 : 1]);
  }
});

test('unverified cleanup overrides a nominal result or a transport failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['reported', 'thrown', 'stalled']) {
    const closing = Promise.withResolvers<void>();
    const connection: IsolatedConnection = {
      async send() {
        if (mode === 'reported') return writeGuestFrame(id, 0, { kind: 'cleanup_failed' });
        if (mode === 'thrown') throw new Error('private');
        return writeGuestFrame(id, 0, { kind: 'complete', answer: {} });
      },
      async close() {
        closing.resolve();
        if (mode === 'thrown') throw new Error('private');
        if (mode === 'stalled') await new Promise(() => {});
      },
    };
    const result = executeIsolatedTurn(request, access, connection);
    await closing.promise;
    t.mock.timers.tick(5_500);
    await assert.rejects(result, AntigravityCleanupFailure);
  }
});

test('a withdrawn grant during provisioning prevents dispatch and still closes the connection', async () => {
  let sent = 0, closed = 0;
  await assert.rejects(executeIsolatedTurn(request, { ...access, async authorize() { return false; } }, {
    async send() { sent++; return Buffer.alloc(0); },
    async close() { closed++; },
  }));
  assert.deepEqual([sent, closed], [0, 1]);
});

test('overlap, repeated dispatch and unrelated responses retire the endpoint before launch', async () => {
  const dispatch = writeHostFrame(id, 0, { kind: 'execute', request });
  const response = (session: string) => writeHostFrame(session, 1, { kind: 'respond', value: true });
  for (const mode of ['overlap', 'duplicate', 'different', 'closed']) {
    let launches = 0;
    const endpoint = createIsolatedEndpoint({
      signal: AbortSignal.timeout(10_000),
      async launch() { launches++; throw new Error('Unexpected launch'); },
    });
    const pending = endpoint.receive(dispatch);
    if (mode === 'overlap') {
      await Promise.all([assert.rejects(pending), assert.rejects(endpoint.receive(dispatch))]);
    } else {
      assert.equal(readGuestFrame(await pending, id, 0).kind, 'authorize');
      if (mode === 'closed') await endpoint.close();
      else await assert.rejects(endpoint.receive(mode === 'duplicate' ? dispatch : response(randomUUID())));
    }
    await assert.rejects(endpoint.receive(response(id)));
    await assert.rejects(endpoint.receive(dispatch));
    await endpoint.close();
    assert.equal(launches, 0);
  }
});
