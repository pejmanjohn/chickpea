import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { combineReads } from '../src/sandbox/antigravity/combine-reads.ts';
import { MAX_READS, type ApprovedReadCatalog } from '../src/sandbox/antigravity/read-catalog.ts';
import { createReadSession } from '../src/sandbox/antigravity/read-session.ts';

const discover = 'discover_managed_reads', invoke = 'invoke_managed_read';
const calendar = 'google_calendar_list_events', thread = 'slack_thread_replies';
const args = { day: 'Friday' }, answer = 'Meet at noon.';
const allow = async () => true;
const unavailable = /Read session unavailable/;

function fixture(t: TestContext, options: {
  context?: boolean; veto?: string; pending?: string; stale?: boolean; revoke?: boolean; padding?: number;
} = {}) {
  const calls: unknown[] = [], reviews: unknown[] = [], votes: string[] = [], pages: string[][] = [];
  let live = true;
  function family(names: string[], source: string): ApprovedReadCatalog {
    return {
      tools: names.map(name => ({
        name, description: 'List Friday events',
        inputSchema: { type: 'object', properties: { day: { type: 'string', description: 'x'.repeat(options.padding ?? 0) } } },
      })),
      prepare(name, input, call) {
        return async () => {
          calls.push({ name, input, ...call });
          const output = source + ' result';
          if (options.pending === source) return { output, more: true };
          return { output, reviewReply(text) {
            votes.push(source);
            return text === answer && options.veto !== source;
          } };
        };
      },
    };
  }
  // All nine names match the exact query. Alphabetical order alone would
  // leave the requested operation off the first page.
  const managed = family([...Array.from({ length: 8 }, (_, i) => 'a' + i + '_' + calendar), calendar], 'managed');
  const catalog = combineReads({
    groups: [family([thread], 'slack')], authorized: async () => live,
    discovery: {
      catalog: managed, toolkits: ['googlecalendar'], toolkitFor: () => 'googlecalendar',
      async declarationsCurrent(names, signal) {
        pages.push([...names]);
        if (options.revoke) live = false;
        return !options.stale && !signal.aborted;
      },
    },
    async review({ reads, text }) {
      reviews.push({ reads, text });
      return text === answer && options.veto !== 'host';
    },
    ...(options.context && { reviewWithoutRead(text: string) { votes.push('context'); return text === answer; } }),
  });
  const session = createReadSession(catalog, { signal: new AbortController().signal, authorize: allow });
  t.after(session.close);
  assert.deepEqual(session.descriptor.tools.map(tool => tool.name).sort(), [discover, invoke, thread].sort());
  assert.match(session.descriptor.tools.find(tool => tool.name === discover)!.description, /googlecalendar/);
  let sequence = 0;
  const header = () => ({ version: 1, id: session.descriptor.id, sequence: ++sequence });
  async function read(name: string, input: Record<string, unknown> = {}) {
    const address = header();
    const result = await session.exchange({ ...address, kind: 'read', name, args: input, callId: 'r' + address.sequence });
    assert(result.kind === 'result');
    return result;
  }
  async function search(query = calendar, cursor?: number) {
    const result = await read(discover, cursor === undefined ? { query } : { query, cursor });
    assert(result.output.length <= 16_384);
    return { next: result.next, page: JSON.parse(result.output) };
  }
  return {
    calls, reviews, votes, pages, tools: managed.tools, search, read, approved: session.approved,
    run: () => read(invoke, { name: calendar, args }),
    reply: (text = answer) => session.exchange({ ...header(), kind: 'review', text }),
  };
}

test('search promotes exact names and pages complete declarations in normalized query order', async t => {
  const f = fixture(t);
  const first = await f.search(calendar.toUpperCase());
  const expected = [f.tools[8]!, ...f.tools.slice(0, 7)];
  assert.deepEqual(first.page, { tools: expected, more: true, nextCursor: 8 });
  const second = await f.search(' ' + calendar + ' ', first.page.nextCursor);
  assert.deepEqual(second.page, { tools: [f.tools[7]], more: false });
  assert.deepEqual(f.pages, [expected.map(tool => tool.name), [f.tools[7]!.name]]);
  assert.equal((await f.search('googlecalendar')).page.tools.length, 8);
  assert.deepEqual((await f.search('missing')).page, { tools: [], more: false });
  assert.deepEqual(f.calls, []);
});

test('large schemas move to the next page intact or fail to mount if too large', async t => {
  const f = fixture(t, { padding: 8500 });
  const first = await f.search();
  assert.deepEqual(first.page, { tools: [f.tools[8]], more: true, nextCursor: 1 });
  assert.deepEqual((await f.search(calendar, 1)).page.tools, [f.tools[0]]);
  assert.throws(() => fixture(t, { padding: 16_384 }), /unavailable/i);
});

test('only a delivered page grants invocation and its cursor belongs to that query', async t => {
  for (const step of ['before', 'unseen', 'other query', 'stale cursor']) {
    const f = fixture(t);
    if (step !== 'before') await f.search('Friday events');
    if (step === 'stale cursor') await f.search('Friday events', 8);
    if (step === 'other query') await assert.rejects(f.search(calendar, 8), unavailable);
    else if (step === 'stale cursor') await assert.rejects(f.search('Friday events', 8), unavailable);
    else await assert.rejects(f.run(), unavailable);
    assert.deepEqual(f.calls, []);
  }
});

test('a stale selection or a revoked turn withholds the page before release', async t => {
  for (const options of [{ stale: true }, { revoke: true }]) {
    const f = fixture(t, options);
    await assert.rejects(f.search(), unavailable);
    assert(f.pages[0]?.includes(calendar));
    assert.deepEqual(f.calls, []);
  }
});

test('search preserves explicit host context but cannot grant a reply on its own', async t => {
  for (const context of [false, true]) {
    const f = fixture(t, { context });
    assert.equal((await f.search()).next, context ? 'either' : 'read');
    await f.search('missing');
    if (context) await f.reply();
    else await assert.rejects(f.reply(), unavailable);
    assert.equal(f.approved(answer), context);
    assert.deepEqual(f.votes, context ? ['context'] : []);
    assert.deepEqual([f.calls, f.reviews], [[], []]);
  }
  const f = fixture(t, { context: true });
  await f.search();
  await assert.rejects(f.reply('Another answer.'), unavailable);
  assert.deepEqual(f.votes, ['context']);
});

test('an empty search allows Slack and further exploration never forces a managed task', async t => {
  const f = fixture(t);
  await f.search('missing');
  await f.read(thread);
  assert.equal((await f.search()).next, 'either');
  await f.reply();
  assert.deepEqual(f.calls, [{ name: thread, input: {}, callId: 'r2', remainingAfter: MAX_READS - 2 }]);
  assert.deepEqual(f.reviews, [{ text: answer, reads: [{ name: thread, callId: 'r2', output: 'slack result' }] }]);
});

test('each source can veto the answer and combined review sees only ordered canonical evidence', async t => {
  for (const veto of ['none', 'slack', 'managed', 'host']) {
    const f = fixture(t, { veto, context: true });
    await f.read(thread);
    await f.search();
    await f.run();
    await f.search('missing');
    assert.deepEqual(f.calls[1], { name: calendar, input: args, callId: 'r3', remainingAfter: MAX_READS - 3 });
    if (veto === 'none') await f.reply();
    else await assert.rejects(f.reply(), unavailable);
    assert.equal(f.approved(answer), veto === 'none');
    if (veto === 'slack' || veto === 'managed') assert(f.votes.includes(veto));
    else assert.deepEqual(f.reviews, [{ text: answer, reads: [
      { name: thread, callId: 'r1', output: 'slack result' },
      { name: calendar, callId: 'r3', output: 'managed result' },
    ] }]);
  }
});

test('discovery cannot interrupt a required continuation from either family', async t => {
  for (const pending of ['slack', 'managed']) {
    const f = fixture(t, { pending });
    await f.search();
    const result = pending === 'slack' ? await f.read(thread) : await f.run();
    assert.equal(result.next, 'read');
    await assert.rejects(f.search(), unavailable);
    assert.equal(f.pages.length, 1);
  }
});

test('the last slot allows an invocation or a search that preserves an existing review', async t => {
  for (const last of ['invoke', 'search', 'no evidence']) {
    const f = fixture(t);
    if (last === 'search') await f.read(thread);
    for (let i = last === 'search' ? 1 : 0; i < MAX_READS - 1; i++) await f.search();
    if (last === 'no evidence') {
      await assert.rejects(f.search(), unavailable);
      assert.deepEqual(f.calls, []);
    } else {
      const result = last === 'invoke' ? await f.run() : await f.search();
      assert.equal(result.next, 'reply');
      if (last === 'invoke') assert.deepEqual(f.calls, [
        { name: calendar, input: args, callId: 'r' + MAX_READS, remainingAfter: 0 },
      ]);
      await f.reply();
      assert(f.approved(answer));
    }
  }
});

test('empty managed selections leave ordinary readers intact and a family cannot mount twice', async () => {
  const tool = { name: thread, description: 'Read a thread', inputSchema: { type: 'object' } };
  const group = { tools: [tool], prepare: () => undefined };
  const policy = { groups: [group], authorized: allow, review: allow };
  const discovery = { catalog: { ...group, tools: [] }, toolkits: [], declarationsCurrent: allow };
  assert.deepEqual(combineReads({ ...policy, discovery }).tools, group.tools);
  assert.throws(() => combineReads({ ...policy, discovery: { ...discovery, catalog: group } }), /unavailable/i);
  const toolkits = Array.from({ length: 150 }, (_, i) => 'service' + i);
  const many = combineReads({
    ...policy, groups: [], discovery: { ...discovery, catalog: group, toolkits },
  });
  const hint = many.tools.find(t => t.name === discover)!.description;
  assert(hint.length <= 1024 && hint.includes('service0'));
});
