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
  assert(bridge.accepts('context'));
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
    assert(bridge.accepts(id));
    assert(!bridge.accepts('context'));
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
