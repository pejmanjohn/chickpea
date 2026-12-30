import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openReadCatalog } from '../src/sandbox/antigravity/read-bridge.ts';
import { UNGATED_SLACK_READS } from '../src/slack/read-budget.ts';
import { SlackReadingService } from '../src/slack/reading/service.ts';
import { SLACK_READ_TOOL_NAMES } from '../src/slack/reading/tools.ts';
import { wholeTurnReaders } from '../src/slack/whole-turn-readers.ts';
import { permission, post } from './helpers/antigravity-peer.ts';

const channel = 'CORDERS';
const ts = '1750000000.000100';
const call = { callId: 'first', remainingAfter: 11 };

test('only well-formed Slack reads can be prepared and preparation does no work', () => {
  const catalog = wholeTurnReaders({
    service() { return assert.fail('opened a service'); },
    execute() { return assert.fail('admitted a task'); },
  });
  assert.deepEqual(catalog.tools.map(tool => tool.name), [...SLACK_READ_TOOL_NAMES]);
  for (const { inputSchema } of catalog.tools) {
    assert.equal(inputSchema.type, 'object');
    assert.equal(inputSchema.additionalProperties, false);
    assert.equal(inputSchema.$schema, undefined);
  }
  for (const [name, args] of [
    ['post_message', { channel }], ['read_slack_channel', {}], ['read_slack_channel', { channel, limit: 101 }],
    ['read_slack_channel', { channel, limit: '10' }], ['read_slack_thread', { channel }],
    ['read_slack_thread', { channel, ts, link: 'https://example.slack.com/archives/CORDERS/p1750000000000100' }],
    ['read_slack_thread', { channel, ts, extra: true }], ['lookup_slack_user', { user: ' ' }],
    ['lookup_slack_user', { user: channel }],
  ] as const) {
    assert.equal(catalog.prepare(name, args, call), undefined, name);
  }
  assert(catalog.prepare('read_slack_channel', { channel, limit: 1 }, call));
  assert(catalog.prepare('read_slack_thread', { channel, ts }, call));
  assert(catalog.prepare('read_slack_channel', { channel: 'Dweb_abcdefghijklmnop' }, call));
  assert(catalog.prepare('lookup_slack_user', { user: '<@UREADER>' }, call));
});

test('each approved read keeps its host name and only screened output reaches the peer', async t => {
  const events: string[] = [];
  const catalog = wholeTurnReaders({
    async service() {
      events.push('service');
      return new SlackReadingService({
        gate: UNGATED_SLACK_READS,
        self: { botUserId: 'UBOT' },
        authority: {
          workspaceId: 'TDEMO', managementAgent: false, requesterSlackUserId: 'UREADER',
          current: { channelId: channel, threadTs: ts, messageTs: ts },
          async assertActive() { events.push('authority'); },
          async conversation(id) {
            return { id, name: 'orders', im: false, mpim: false, private: false, member: true, shared: false };
          },
          async isMember() { return true; }, async hasActiveGrant() { return true; },
        },
        client: {
          conversations: {
            async history() { events.push('history'); return { ok: true, messages: [] }; },
            async replies() { events.push('replies'); return { ok: true, messages: [] }; },
          },
          users: {
            async info({ user }: { user: string }) {
              events.push(user);
              return { ok: true, user: { id: user, team_id: 'TDEMO', profile: { display_name: 'Sample reader' } } };
            },
          },
        } as never,
      });
    },
    reviewWithoutRead: text => text === 'context',
    async execute({ name, callId, remainingAfter, signal, read }) {
      events.push([name, callId, remainingAfter].join('/'));
      assert(!signal.aborted);
      const raw = JSON.parse(await read());
      if (callId === '3') {
        // The candidate web chat was syntactically valid. It is not this service's current channel.
        assert.deepEqual([raw.status, raw.code], ['not_read', 'invalid_target']);
      } else {
        assert.equal(raw.status, 'ok');
      }
      if (name === 'lookup_slack_user') assert.equal(raw.user.id, 'UREADER');
      await assert.rejects(read(), /Unavailable Slack read/);
      return { output: 'screened ' + callId, reviewReply: text => text === callId };
    },
  });
  const bridge = await openReadCatalog(catalog, { authorize: async () => true, signal: AbortSignal.timeout(10_000) });
  t.after(() => bridge.close());
  assert(await bridge.verifyReply('context'));
  const cases = [
    ['read_slack_channel', { channel, limit: 1 }],
    ['read_slack_thread', { channel, ts }],
    ['lookup_slack_user', { user: ' <@UREADER> ' }],
    ['read_slack_channel', { channel: 'Dweb_abcdefghijklmnop' }],
  ] as const;
  for (const [index, [name, args]] of cases.entries()) {
    const id = String(index);
    const request = permission(id, name);
    const { rawInput } = request.toolCall;
    const toolCall = { ...request.toolCall, rawInput: { ...rawInput, Arguments: args } };
    const before = events.length;
    assert.equal(bridge.permission({ ...request, toolCall }, id), 'single');
    assert.equal(events.length, before);
    const response = await post(bridge, { name, arguments: args });
    assert.equal(response.status, 200);
    const payload = JSON.parse(await response.text());
    assert.deepEqual(payload.result.content, [{ type: 'text', text: 'screened ' + id }]);
    assert(bridge.complete(id));
    assert(await bridge.verifyReply(id));
    assert(!await bridge.verifyReply('context'));
  }
  assert.deepEqual(events, [
    'read_slack_channel/0/11', 'service', 'authority', 'history',
    'read_slack_thread/1/10', 'authority', 'replies',
    'lookup_slack_user/2/9', 'authority', 'UREADER',
    'read_slack_channel/3/8',
  ]);
});

test('the host can refuse before reading and a cancelled operation never reaches the host', async () => {
  let calls = 0;
  let deferred: (() => Promise<string>) | undefined;
  const catalog = wholeTurnReaders({
    service() { return assert.fail('opened a service'); },
    async execute({ read }) {
      calls++;
      deferred = read;
      return { output: 'unavailable', expectedReply: 'Cannot read this channel.' };
    },
  });
  const prepare = () => catalog.prepare('read_slack_channel', { channel }, call)!;
  await assert.rejects(prepare()(AbortSignal.abort()));
  assert.equal(calls, 0);
  const result = await prepare()(new AbortController().signal);
  assert.equal(result.output, 'unavailable');
  assert.equal(calls, 1);
  assert(deferred);
  await assert.rejects(deferred(), /Unavailable Slack read/);
});

function pageService(page: (request: { cursor?: string }) => unknown, channelId = channel) {
  return new SlackReadingService({
    gate: UNGATED_SLACK_READS,
    self: { botUserId: 'UBOT' },
    authority: {
      workspaceId: 'TDEMO', managementAgent: false, requesterSlackUserId: 'UREADER',
      current: { channelId, threadTs: ts, messageTs: '1750000060.000100' },
      async assertActive() {},
      async conversation() { return undefined; },
      async isMember() { return false; },
      async hasActiveGrant() { return false; },
    },
    client: { conversations: { history: page, replies: page } } as never,
  });
}

test('a failed Slack service open fails one call and the next successful open serves the rest', async () => {
  let attempts = 0;
  let reads = 0;
  const catalog = wholeTurnReaders({
    async service() {
      if (++attempts === 1) throw new Error('Unavailable fixture');
      return pageService(() => { reads++; return { ok: true, messages: [] }; });
    },
    async execute({ read }) { return { output: await read(), more: true }; },
  });
  async function request(callId: string) {
    const execute = catalog.prepare('read_slack_channel', { channel }, { ...call, callId });
    assert(execute);
    return JSON.parse((await execute(new AbortController().signal)).output);
  }
  const failed = await request('first');
  assert.deepEqual([failed.status, failed.code, attempts, reads], ['not_read', 'unavailable', 1, 0]);
  assert.equal((await request('second')).status, 'ok');
  assert.equal((await request('third')).status, 'ok');
  assert.deepEqual([attempts, reads], [2, 2]);
});

test('large channel and thread pages reach the bridge as partial JSON with all rows and a usable cursor', async t => {
  const long = '"🌱'.repeat(5_001);
  const author = { subtype: 'bot_message', bot_id: 'BFEED', username: 'Feed' };
  const cursors: Array<string | undefined> = [];
  const service = pageService(({ cursor }) => {
    cursors.push(cursor);
    return cursor ? { ok: true, messages: [] } : {
      ok: true, response_metadata: { next_cursor: 'page-two' },
      messages: [
        { ...author, ts, text: long },
        { ...author, ts: '1750000001.000100', thread_ts: ts, text: 'Short message' },
      ],
    };
  });
  // The same Slack page fits the ordinary reader without any shortening.
  const ordinary = await service.readThread({ target: { channelId: channel, ts } });
  assert.equal(ordinary.status, 'ok');
  assert(JSON.stringify(ordinary).length > 16_384);
  assert.equal((ordinary.messages as { text: string }[])[0]!.text, long);
  const bridge = await openReadCatalog(wholeTurnReaders({
    async service() { return service; },
    async execute({ read }) { return { output: await read(), more: true }; },
  }), { authorize: async () => true, signal: AbortSignal.timeout(10_000) });
  t.after(() => bridge.close());
  let count = 0;
  async function request(name: string, args: Record<string, unknown>) {
    const id = String(++count);
    const req = permission(id, name);
    const toolCall = { ...req.toolCall, rawInput: { ...req.toolCall.rawInput, Arguments: args } };
    assert.equal(bridge.permission({ ...req, toolCall }, id), 'single');
    const response = await post(bridge, { name, arguments: args });
    assert.equal(response.status, 200);
    const text: string = JSON.parse(await response.text()).result.content[0].text;
    assert(text.length <= 16_384);
    assert(bridge.complete(id));
    return JSON.parse(text);
  }
  for (const [name, args] of [['read_slack_channel', { channel }], ['read_slack_thread', { channel, ts }]] as const) {
    const page = await request(name, args);
    assert.deepEqual([page.status, page.partial, page.messages.length], ['partial', true, 2]);
    const [first, second] = page.messages;
    assert(first.truncated && first.text.endsWith('…') && first.text.isWellFormed());
    assert.deepEqual([second.text, second.truncated], ['Short message', undefined]);
    assert.equal(typeof page.nextCursor, 'string');
    const next = await request(name, { ...args, cursor: page.nextCursor });
    assert.deepEqual([next.status, next.partial, next.messages, next.nextCursor], ['ok', undefined, [], undefined]);
  }
  assert.deepEqual(cursors, [undefined, undefined, 'page-two', undefined, 'page-two']);
});

test('a page whose metadata alone exceeds the bridge budget returns a structured refusal', async () => {
  const files = Array.from({ length: 10 }, (_, i) => ({ name: 'file' + i + 'x'.repeat(50), filetype: 'pdf', size: 128 }));
  const messages = Array.from({ length: 20 }, (_, i) => ({
    subtype: 'bot_message', bot_id: 'BFEED', ts: `${1750000000 + i}.000100`, text: 'Files', files,
  }));
  const catalog = wholeTurnReaders({
    async service() { return pageService(() => ({ ok: true, messages })); },
    async execute({ read }) { return { output: await read(), more: true }; },
  });
  const execute = catalog.prepare('read_slack_channel', { channel }, call);
  assert(execute);
  const { output } = await execute(new AbortController().signal);
  assert(output.length <= 16_384);
  const result = JSON.parse(output);
  assert.deepEqual([result.status, result.code, result.messages], ['not_read', 'result_too_large', undefined]);
});

const web = 'Dweb_abcdefghijklmnop';
const otherWeb = 'Dweb_ponmlkjihgfedcba';
const webChatThread = { channelId: web, rootTs: ts };
const threadReader = 'read_slack_thread';

test('Web Chat offers only the standard thread reader and only for its own root', () => {
  const host = {
    service() { return assert.fail('opened a service'); },
    execute() { return assert.fail('admitted a task'); },
  };
  const ordinary = wholeTurnReaders(host);
  const scoped = wholeTurnReaders({ ...host, webChatThread });
  assert.deepEqual(ordinary.tools.map(tool => tool.name), [...SLACK_READ_TOOL_NAMES]);
  assert.deepEqual(scoped.tools, ordinary.tools.filter(tool => tool.name === threadReader));
  const link = 'https://example.slack.com/archives/CORDERS/p1750000000000100';
  assert(ordinary.prepare(threadReader, { link }, call));
  for (const args of [{}, { channel: web }, { ts }]) {
    assert.equal(ordinary.prepare(threadReader, args, call), undefined);
    assert(scoped.prepare(threadReader, args, call));
  }
  assert(scoped.prepare(threadReader, { channel: web, ts, cursor: 'next', limit: 100 }, call));
  for (const args of [
    { channel }, { channel: otherWeb, ts }, { ts: '1750000060.000100' }, { channel: web, ts: 'invalid' },
    { channel: null }, { ts: '' }, { link }, { channel: web, ts, link }, { extra: true },
    { cursor: ' ' }, { cursor: 'x'.repeat(1_025) }, { limit: 0 }, { limit: 101 }, { limit: '1' },
  ]) assert.equal(scoped.prepare(threadReader, args, call), undefined, JSON.stringify(args));
  assert.equal(scoped.prepare('read_slack_channel', { channel: web }, call), undefined);
  assert.equal(scoped.prepare('lookup_slack_user', { user: 'UREADER' }, call), undefined);
  for (const invalid of [
    { webChatThread: { channelId: channel, rootTs: ts } }, { webChatThread: { channelId: web, rootTs: '' } },
    { webChatThread, reviewWithoutRead: () => true }, { webChatThread, canvas: { workspaceId: 'TDEMO', service: host.service } },
  ]) assert.throws(() => wholeTurnReaders({ ...host, ...invalid }), /Unavailable Web Chat thread/);
});

test('Web Chat fills the original root lazily and keeps ordinary paging and failed reads', async () => {
  const events: unknown[] = [];
  const route = { ...webChatThread };
  const catalog = wholeTurnReaders({
    webChatThread: route,
    async service() {
      events.push('service');
      return pageService(request => {
        events.push(request);
        return { ok: true, messages: [], ...(!request.cursor ? { response_metadata: { next_cursor: 'second' } } : {}) };
      }, web);
    },
    async execute({ name, callId, read }) {
      events.push([name, callId]);
      return { output: await read(), more: true };
    },
  });
  route.channelId = otherWeb;
  route.rootTs = '1750000060.000100';
  async function request(callId: string, args: Record<string, unknown>) {
    const count = events.length;
    const execute = catalog.prepare(threadReader, args, { ...call, callId });
    assert(execute);
    assert.equal(events.length, count);
    return JSON.parse((await execute(new AbortController().signal)).output);
  }
  assert.equal(events.length, 0);
  const first = await request('first', { limit: 1 });
  assert.deepEqual([first.status, first.conversation, first.threadTs], ['ok', { id: web, kind: 'dm', current: true }, ts]);
  assert.equal(typeof first.nextCursor, 'string');
  const second = await request('next', { channel: web, ts, limit: 3, cursor: first.nextCursor });
  assert.equal(second.status, 'ok');
  const failure = await request('bad', { cursor: 'invalid' });
  assert.deepEqual([failure.status, failure.code], ['not_read', 'invalid_cursor']);
  assert.deepEqual(events, [
    [threadReader, 'first'], 'service', { channel: web, ts, limit: 1 },
    [threadReader, 'next'], { channel: web, ts, limit: 3, cursor: 'second' },
    [threadReader, 'bad'],
  ]);
});

test('only complete or partial results from this exact Web Chat thread reach screening', async () => {
  const conversation = { id: web, kind: 'dm', current: true };
  const screened: unknown[] = [];
  const service = pageService(() => assert.fail('unexpected page request'), web);
  const catalog = wholeTurnReaders({
    webChatThread,
    async service() { return service; },
    async execute({ read }) {
      screened.push(JSON.parse(await read()));
      return { output: 'screened', more: true };
    },
  });
  function run(result: Record<string, unknown>) {
    service.readThread = async () => result;
    const execute = catalog.prepare(threadReader, {}, call);
    assert(execute);
    return execute(new AbortController().signal);
  }
  for (const status of ['ok', 'partial']) {
    const page = { status, threadTs: ts, conversation, messages: [] };
    assert.equal((await run(page)).output, 'screened');
    for (const changed of [
      { threadTs: '1750000060.000100' }, { conversation: null }, { conversation: { ...conversation, id: otherWeb } },
      { conversation: { ...conversation, kind: 'channel' } }, { conversation: { ...conversation, current: false } },
      { conversation: { ...conversation, current: 'true' } },
    ]) await assert.rejects(run({ ...page, ...changed }), /Unavailable Web Chat thread/);
    assert.deepEqual(screened.splice(0), [page]);
  }
  await assert.rejects(run({ status: 'unknown', threadTs: ts, conversation }), /Unavailable Web Chat thread/);
  for (const extra of [{ messages: [{}] }, { conversation: null }, { threadTs: '' }]) {
    await assert.rejects(run({ status: 'not_read', ...extra }), /Unavailable Web Chat thread/);
  }
  assert.deepEqual(screened, []);
});
