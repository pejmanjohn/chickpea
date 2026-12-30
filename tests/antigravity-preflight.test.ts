import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeToolName } from '../src/agents/native-tool-name.ts';
import { isolatedAntigravityRunner, prepareIsolatedAntigravityRunner } from '../src/sandbox/antigravity/isolated-runner.ts';
import { runIsolatedAntigravityTurn } from '../src/sandbox/antigravity/isolated-turn.ts';
import type { ApprovedReadCatalog } from '../src/sandbox/antigravity/read-catalog.ts';
import { prepareReadSession, sessionCatalog } from '../src/sandbox/antigravity/read-session.ts';
import { MAX_READS } from '../src/sandbox/antigravity/read-catalog.ts';
import { peer } from './helpers/antigravity-peer.ts';

type Tools = ApprovedReadCatalog['tools'];
const target = { key: 'a'.repeat(64), digest: 'b'.repeat(64), runnerId: 'runner', profileGeneration: 'g1', fence: 1 };
const tool = { name: 'lookup', description: 'Read the calendar 🌱.', inputSchema: { type: 'object', description: '' } };
const limit = 512 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const descriptor = (tools: Tools) => bytes({ version: 1, id: '0'.repeat(36), context: true, tools });
const listing = (tools: Tools) => bytes(tools.map((item, index) => ({
  ...item, name: nativeToolName(item.name, index, /^(mcp__|cp_)/),
  annotations: { readOnlyHint: true, destructiveHint: false },
})));

test('the isolated runner checks both catalog limits before claiming a launch', async () => {
  const events: string[] = [];
  const check = async () => { events.push('check'); return true; };
  const build = (tools: Tools) => isolatedAntigravityRunner({
    target, signal: AbortSignal.timeout(10_000), current: check, authorized: check,
    async claim() { events.push('claim'); return true; },
    catalog: {
      tools,
      prepare() { events.push('prepare'); return undefined; },
      reviewWithoutRead(text) { events.push('review'); return text === 'ok 🌱'; },
    },
    execute(request, access) {
      events.push('dispatch');
      assert.deepEqual(request.descriptor.tools, tools);
      return runIsolatedAntigravityTurn(request, {
        ...access, async launch() { events.push('launch'); return peer('context').channel; },
      });
    },
  });
  const refuse = (tools: Tools, reason: string) => assert.throws(() => build(tools), /unavailable/i, reason);
  const full = Array.from({ length: 128 }, (_, i) => ({ ...structuredClone(tool), name: 'mcp__calendar_' + i }));
  refuse([...full, tool], '129 tools');
  refuse([tool, tool], 'duplicate name');
  refuse([{ ...tool, description: '  ' }], 'blank description');
  refuse([{ ...tool, inputSchema: { type: 'array' } }], 'non-object schema');
  refuse([{ ...tool, inputSchema: { type: 'object', properties: { toolSummary: { type: 'string' } } } }], 'reserved field');

  // The shorter alias leaves room in the listing even when the descriptor overflows.
  const long = [{ ...structuredClone(tool), name: 'x'.repeat(256) }];
  long[0]!.inputSchema.description = 'x'.repeat(limit + 1 - descriptor(long));
  assert.equal(descriptor(long), limit + 1);
  assert(listing(long) < limit);
  refuse(long, 'descriptor');

  // A one-byte change crosses only the aliased, annotated listing limit.
  full[0]!.inputSchema.description = 'x'.repeat(limit - listing(full));
  const over = structuredClone(full);
  over[0]!.inputSchema.description += 'x';
  assert.equal(listing(over), limit + 1);
  assert(descriptor(over) < limit);
  refuse(over, 'listing');
  assert.deepEqual(events, []);

  assert.equal(listing(full), limit);
  const runner = build(full);
  assert.deepEqual(events, []);
  const receipt = await runner.start(target, 'Acknowledge the calendar.');
  assert.equal((await runner.observe(target, receipt)).text, 'ok 🌱');
  assert.deepEqual(events.filter(event => event !== 'check'), ['claim', 'dispatch', 'launch', 'review']);
});

test('the runner uses the declarations and initial reviewer it checked before claim', async () => {
  const tools = [structuredClone(tool)];
  const catalog: ApprovedReadCatalog = {
    tools, prepare: () => undefined, reviewWithoutRead: text => text === 'ok 🌱',
  };
  const runner = isolatedAntigravityRunner({
    target, signal: AbortSignal.timeout(10_000), current: async () => true, authorized: async () => true,
    catalog,
    async claim() {
      tools[0]!.inputSchema.type = 'array';
      tools.length = 0;
      catalog.reviewWithoutRead = () => false;
      return true;
    },
    execute(request, access) {
      assert.deepEqual(request.descriptor.tools, [tool]);
      return runIsolatedAntigravityTurn(request, { ...access, async launch() { return peer('context').channel; } });
    },
  });
  const receipt = await runner.start(target, 'Acknowledge the calendar.');
  assert.equal((await runner.observe(target, receipt)).text, 'ok 🌱');
});

test('a prepared session opens once and original callbacks still consult live state', async t => {
  let available = true;
  const source: ApprovedReadCatalog = {
    tools: [tool],
    prepare() {
      assert.equal(this, source);
      return async () => ({ output: 'Friday', reviewReply: text => available && text === 'Friday' });
    },
  };
  const access = { signal: AbortSignal.timeout(10_000), authorize: async () => true };
  const open = prepareReadSession(source);
  source.prepare = () => assert.fail('The assignment already captured its callback.');
  const owner = open(access);
  t.after(() => owner.close());
  assert.throws(() => open(access), /unavailable/);
  const guest = sessionCatalog(owner.descriptor, owner.exchange);
  const read = guest.prepare(tool.name, {}, { callId: 'read', remainingAfter: MAX_READS - 1 });
  assert(read);
  const result = await read(access.signal);
  assert(result.reviewReply);
  available = false;
  await assert.rejects(async () => result.reviewReply!('Friday', access.signal), /unavailable/);
  assert(!owner.approved('Friday'));
});

test('the owner can bind exactly the session the guest will see before the first launch', async () => {
  for (const allowed of [true, false]) {
    const events: string[] = [];
    const prepare = (): ReturnType<typeof prepareIsolatedAntigravityRunner> => prepareIsolatedAntigravityRunner({
      target, signal: AbortSignal.timeout(10_000),
      current: async () => true,
      async authorized() { events.push('check'); return true; },
      catalog: { tools: [tool], prepare: () => undefined, reviewWithoutRead: text => text === 'ok 🌱' },
      async claim(_target, _message, receipt) {
        assert.notEqual(receipt.receiptId, prepared.sessionId);
        events.push('claim');
        return allowed;
      },
      execute(request, access) {
        events.push('dispatch');
        assert.equal(request.descriptor.id, prepared.sessionId);
        return runIsolatedAntigravityTurn(request, { ...access, async launch() { return peer('context').channel; } });
      },
    });
    const prepared = prepare();
    assert(Object.isFrozen(prepared));
    assert.notEqual(prepared.sessionId, prepare().sessionId);
    assert.deepEqual(events, []);
    const start = () => prepared.runner.start(target, 'Check the calendar.');
    if (allowed) {
      const receipt = await start();
      assert.equal((await prepared.runner.observe(target, receipt)).text, 'ok 🌱');
      assert.deepEqual(events.slice(0, 3), ['claim', 'check', 'dispatch']);
    } else {
      await assert.rejects(start);
      assert.deepEqual(events, ['claim']);
    }
    await assert.rejects(start);
    assert.equal(events.filter(event => event === 'claim').length, 1);
    assert.equal(events.filter(event => event === 'dispatch').length, Number(allowed));
  }
});
