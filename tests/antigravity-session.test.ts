import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { MAX_READS, type ApprovedReadCatalog } from '../src/sandbox/antigravity/read-catalog.ts';
import { createReadSession, sessionCatalog } from '../src/sandbox/antigravity/read-session.ts';

const tool = {
  name: 'order_status', description: 'Read a synthetic order or parcel.',
  inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
};
type Review = NonNullable<ApprovedReadCatalog['reviewWithoutRead']>;
type Read = NonNullable<ReturnType<ApprovedReadCatalog['prepare']>>;
type Screen = (key: string, signal: AbortSignal) => ReturnType<Read>;
type Exchange = Parameters<typeof sessionCatalog>[1];
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const exact = 'The parcel arrives on Friday.';
const fixed: Screen = async () => ({ output: 'friday', expectedReply: exact });
const optional: Screen = async key => ({ output: key, reviewReply: text => text === 'Found ' + key });
const call = (sequence: number) => ({ callId: 'read-' + sequence, remainingAfter: MAX_READS - sequence });
const signal = new AbortController().signal;

function fixture(t: TestContext, screen: Screen = fixed, context?: Review) {
  const lifetime = new AbortController();
  const history: { key: string; callId: string; remainingAfter: number }[] = [];
  const requests: unknown[] = [], responses: unknown[] = [];
  const authority = { live: true };
  const owner = createReadSession({
    tools: [tool], ...(context && { reviewWithoutRead: context }),
    prepare(name, args, meta) {
      const { key } = args;
      if (name !== tool.name || Object.keys(args).length !== 1 || typeof key !== 'string' || !key.trim()) return;
      return async operation => {
        history.push({ key, ...meta });
        return screen(key, operation);
      };
    },
  }, { signal: lifetime.signal, authorize: async () => authority.live });
  t.after(() => owner.close());
  const descriptor = copy(owner.descriptor);
  const connect = (exchange: Exchange = request => owner.exchange(request)) =>
    sessionCatalog(copy(descriptor), async (request, abort) => {
      requests.push(copy(request));
      const response = copy(await exchange(copy(request), abort));
      responses.push(copy(response));
      return response;
    });
  const remote = connect();
  return { owner, remote, connect, descriptor, lifetime, history, requests, responses, authority };
}

function read(remote: ApprovedReadCatalog, key: string, sequence = 1) {
  const execute = remote.prepare(tool.name, { key }, call(sequence));
  assert(execute);
  return execute(signal);
}

// The runner may decline locally, or the owner may reject the exchange.
async function refused(operation: () => unknown) {
  const result = await Promise.resolve().then(operation).catch(() => false);
  assert(result === false || result === undefined);
}

test('a dependent lookup gets only screened output and the owner compares the final answer', async t => {
  const f = fixture(t, async (key, active) => key === 'order' ? { output: 'parcel-8', more: true as const } : fixed(key, active));
  assert.deepEqual(f.remote.tools, [tool]);
  assert.equal(f.remote.reviewWithoutRead, undefined);
  const first = await read(f.remote, 'order');
  assert.deepEqual(first, { output: 'parcel-8', more: true });
  assert.equal(f.owner.approved(exact), false);
  const result = await read(f.remote, first.output, 2);
  assert.equal(result.output, 'friday');
  assert.equal(result.expectedReply, undefined);
  assert(result.reviewReply);
  assert.equal(f.owner.approved(exact), false);
  assert.equal(await result.reviewReply(exact, signal), true);
  assert.deepEqual(f.history, [{ key: 'order', ...call(1) }, { key: 'parcel-8', ...call(2) }]);
  assert.equal(f.requests.length, 3);
  assert(!JSON.stringify([f.descriptor, f.responses]).includes(exact));
  assert.equal(f.owner.approved(exact), true);
  assert.equal(f.owner.approved(exact + ' '), false);
  f.owner.close();
  assert.equal(f.owner.approved(exact), false);
});

test('context alone requires an explicit owner review and approval expires with its lifetime', async t => {
  const f = fixture(t, fixed, async text => text === exact);
  assert(f.remote.reviewWithoutRead);
  assert.equal(f.owner.approved(exact), false);
  assert.equal(await f.remote.reviewWithoutRead(exact, signal), true);
  assert.equal(f.owner.approved(exact), true);
  assert.equal(f.history.length, 0);
  assert.equal(f.requests.length, 1);
  f.lifetime.abort();
  assert.equal(f.owner.approved(exact), false);
});

test('each new read retires context and older evidence, even if a stale callback is retained', async t => {
  const f = fixture(t, optional, () => true);
  const context = f.remote.reviewWithoutRead;
  const first = await read(f.remote, 'one');
  const second = await read(f.remote, 'two', 2);
  assert(context && first.reviewReply && second.reviewReply);
  await refused(() => context('context', signal));
  await refused(() => first.reviewReply!('Found one', signal));
  assert.equal(f.requests.length, 2);
  assert.equal(f.owner.approved('Found one'), false);
  assert.equal(await second.reviewReply('Found two', signal), true);
  assert.equal(f.owner.approved('Found two'), true);
});

test('a fixed answer permits no additional read and a different answer gets no approval', async t => {
  const f = fixture(t);
  const result = await read(f.remote, 'order');
  assert(result.reviewReply);
  await refused(() => f.remote.prepare(tool.name, { key: 'extra' }, call(2)));
  await refused(() => result.reviewReply!(exact + ' extra', signal));
  assert.equal(f.owner.approved(exact), false);
  assert.equal(f.owner.approved(exact + ' extra'), false);
  assert.equal(f.history.length, 1);
});

test('a prepared call snapshots its arguments and executes once', async t => {
  const f = fixture(t, optional);
  const args = { key: 'original' };
  const execute = f.remote.prepare(tool.name, args, call(1));
  assert(execute);
  args.key = 'changed';
  assert.equal(f.requests.length, 0);
  assert.equal((await execute(signal)).output, 'original');
  await refused(() => execute(signal));
  await refused(() => f.remote.prepare(tool.name, args, { ...call(2), callId: call(1).callId }));
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.history, [{ key: 'original', ...call(1) }]);
});

test('invalid arguments, absent authority and cancellation before dispatch perform no read', async t => {
  for (const reason of ['args', 'authority', 'cancel'] as const) {
    const f = fixture(t);
    const execute = f.remote.prepare(tool.name, { key: reason === 'args' ? '' : 'order' }, call(1));
    if (reason === 'authority') f.authority.live = false;
    await refused(() => execute?.(reason === 'cancel' ? AbortSignal.abort() : signal));
    assert.equal(f.history.length, 0);
    assert.equal(f.owner.approved(exact), false);
  }
});

test('a session cannot borrow another owner or use an unrecognized response', async t => {
  const a = fixture(t), b = fixture(t);
  assert.notEqual(a.descriptor.id, b.descriptor.id);
  await refused(() => read(a.connect(request => b.owner.exchange(request)), 'order'));
  assert.deepEqual([a.history.length, b.history.length], [0, 0]);
  for (const wrong of [{ id: a.descriptor.id }, { sequence: 2 }, { next: 'unknown' }]) {
    const f = fixture(t);
    const remote = f.connect(async request => ({ ...await f.owner.exchange(request), ...wrong }));
    await refused(() => read(remote, 'order'));
    assert.equal(f.history.length, 1);
    assert.equal(f.owner.approved(exact), false);
  }
  for (const f of [a, b]) assert.equal(f.owner.approved(exact), false);
});

test('the owner checks the submitted tool, order, argument budget and remaining allowance independently', async t => {
  for (const change of [
    { name: 'other' }, { sequence: 2 }, { remainingAfter: 99 },
    { args: { key: 'x'.repeat(32_769) } }, { args: { key: 'x'.repeat(131_073) } },
  ]) {
    const f = fixture(t);
    const remote = f.connect(request => f.owner.exchange(copy({ ...request as object, ...change })));
    await refused(() => read(remote, 'order'));
    assert.equal(f.history.length, 0);
    assert.equal(f.owner.approved(exact), false);
  }
});

test('tool validation receives the complete object and never an array', async t => {
  const f = fixture(t);
  const extra = f.remote.prepare(tool.name, { key: 'order', constructor: 'company' }, call(1));
  assert(extra);
  await refused(() => extra(signal));
  assert.equal(f.history.length, 0);
  assert.equal(f.requests.length, 1);
  const prepared: object[] = [];
  const { descriptor, exchange } = createReadSession({
    tools: [tool], prepare(_, args) { prepared.push(args); return; },
  }, { signal, authorize: async () => true });
  await refused(() => exchange({
    version: 1, id: descriptor.id, kind: 'read', name: tool.name, args: ['order'], sequence: 1, callId: 'first',
  }));
  assert.deepEqual(prepared, []);
});

test('an operation arriving after final review retires the approval and cannot run', async t => {
  const f = fixture(t, fixed, () => true);
  assert(await f.remote.reviewWithoutRead!(exact, signal));
  assert(f.owner.approved(exact));
  await refused(() => read(f.connect(), 'extra'));
  assert.equal(f.owner.approved(exact), false);
  assert.equal(f.history.length, 0);
});

test('loss of a read response does not cause a second send or a fallback answer', async t => {
  const f = fixture(t, optional, () => true);
  const remote = f.connect(async request => {
    await f.owner.exchange(request);
    throw new Error('Synthetic disconnect');
  });
  await refused(() => read(remote, 'order'));
  assert.deepEqual([f.requests.length, f.responses.length, f.history.length], [1, 0, 1]);
  assert.equal(f.owner.approved('Found order'), false);
  assert.equal(f.owner.approved('context'), false);
});

test('an overlapping request cannot start another operation or release the outstanding result', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = fixture(t, async (key, active) => {
    entered.resolve();
    await release.promise;
    return optional(key, active);
  });
  t.after(() => release.resolve());
  const pending = refused(() => read(f.remote, 'one'));
  await entered.promise;
  try {
    await refused(() => f.remote.prepare(tool.name, { key: 'two' }, call(2)));
    // A separate mirror of this descriptor cannot start a second owner operation.
    await refused(() => read(f.connect(), 'two'));
  } finally {
    release.resolve();
  }
  await pending;
  assert.deepEqual(f.history, [{ key: 'one', ...call(1) }]);
  assert.equal(f.owner.approved('Found one'), false);
});

test('authority is checked after a read and after asynchronous answer review', async t => {
  const reading = fixture(t, async (key, active) => {
    reading.authority.live = false;
    return fixed(key, active);
  });
  await refused(() => read(reading.remote, 'order'));
  assert.equal(reading.history.length, 1);
  assert.equal(reading.responses.length, 0);
  const reviewing = fixture(t, fixed, async () => {
    reviewing.authority.live = false;
    return true;
  });
  assert(reviewing.remote.reviewWithoutRead);
  await refused(() => reviewing.remote.reviewWithoutRead!(exact, signal));
  assert.equal(reviewing.owner.approved(exact), false);
});

test('the read allowance is owner-counted and the last read may still finish', async t => {
  const f = fixture(t, optional);
  await refused(() => f.remote.prepare(tool.name, { key: 'extra' }, { ...call(1), remainingAfter: MAX_READS }));
  await refused(() => f.remote.prepare('other', { key: 'extra' }, call(1)));
  let last: Awaited<ReturnType<Read>> | undefined;
  for (let i = 1; i <= MAX_READS; i++) last = await read(f.remote, String(i), i);
  assert.deepEqual(f.history.map(row => row.remainingAfter), Array.from({ length: MAX_READS }, (_, i) => MAX_READS - i - 1));
  await refused(() => f.remote.prepare(tool.name, { key: 'extra' }, call(MAX_READS + 1)));
  assert(last?.reviewReply);
  const text = 'Found ' + MAX_READS;
  assert.equal(await last.reviewReply(text, signal), true);
  assert.equal(f.owner.approved(text), true);
  assert.equal(f.history.length, MAX_READS);
});

test('the final read cannot require another call', async t => {
  const f = fixture(t, async () => ({ output: 'next', more: true as const }));
  for (let i = 1; i < MAX_READS; i++) assert.equal((await read(f.remote, String(i), i)).more, true);
  await refused(() => read(f.remote, 'last', MAX_READS));
  assert.equal(f.history.length, MAX_READS);
  assert.equal(f.responses.length, MAX_READS - 1);
  assert.equal(f.owner.approved('next'), false);
});

test('only a deliberate empty session can review without offering any tool', async t => {
  const reviews: string[] = [];
  const owner = createReadSession({
    contextOnly: true, tools: [], prepare() { assert.fail('No tool is available'); },
    reviewWithoutRead(text) { reviews.push(text); return text === exact; },
  }, { signal, authorize: async () => true });
  t.after(owner.close);
  const remote = sessionCatalog(copy(owner.descriptor), owner.exchange);
  assert.equal(remote.contextOnly, true);
  assert.deepEqual(remote.tools, []);
  assert.equal(remote.prepare(tool.name, { key: 'order' }, call(1)), undefined);
  assert.equal(owner.approved(exact), false);
  assert.equal(await remote.reviewWithoutRead!(exact, signal), true);
  assert.equal(await remote.reviewWithoutRead!(exact, signal), false);
  assert.deepEqual(reviews, [exact]);
  assert(owner.approved(exact));
  assert.equal(owner.approved(exact + ' '), false);
});

test('an empty session refuses even a direct read before reaching the catalog', async t => {
  const prepared = t.mock.fn(() => undefined);
  const owner = createReadSession({
    contextOnly: true, tools: [], prepare: prepared, reviewWithoutRead: () => true,
  }, { signal, authorize: async () => true });
  t.after(owner.close);
  const address = { version: 1, id: owner.descriptor.id, sequence: 1 };
  await assert.rejects(owner.exchange({ ...address, kind: 'read', callId: 'first', name: tool.name, args: {} }));
  assert.equal(prepared.mock.callCount(), 0);
  await assert.rejects(owner.exchange({ ...address, kind: 'review', text: exact }));
  assert.equal(owner.approved(exact), false);
});

test('both ends reject empty sessions without explicit review and mixed read modes', t => {
  const { descriptor } = fixture(t);
  const reviewWithoutRead = () => true;
  const invalid: ApprovedReadCatalog[] = [
    { tools: [], prepare: () => undefined },
    { tools: [], prepare: () => undefined, reviewWithoutRead },
    { tools: [], prepare: () => undefined, contextOnly: true },
    { tools: [], prepare: () => undefined, contextOnly: true, reviewWithoutRead: exact as unknown as Review },
    { tools: [tool], prepare: () => undefined, contextOnly: true, reviewWithoutRead },
  ];
  for (const catalog of invalid) {
    assert.throws(() => createReadSession(catalog, { signal, authorize: async () => true }), /unavailable/);
  }
  for (const shape of [
    { tools: [] }, { tools: [], context: true }, { tools: [], contextOnly: true },
    { tools: [], contextOnly: false, context: true }, { contextOnly: true, context: true },
  ]) {
    assert.throws(() => sessionCatalog({ ...descriptor, ...shape }, async () => undefined), /unavailable/);
  }
});
