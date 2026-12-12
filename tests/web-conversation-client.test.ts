import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import type { WebClient } from '@slack/web-api';

import { CfWebChatStore } from '../src/config/cf-state-proxies.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import type { GatewayDeploymentClient } from '../src/slack/gateway/client.ts';
import { isGatewaySlackWebClient } from '../src/slack/gateway/web-client.ts';
import {
  cacheSlackInstallationExecutionContexts,
  resetIdentityVerificationsForTests,
  resolveSlackInstallationExecutionContext,
  type SlackInstallationExecutionContext,
  type SlackRunSpeaker,
} from '../src/slack/installation-execution.ts';
import { isRetryableDependencyFailure, SlackTransportError, type SlackTransport } from '../src/slack/transport/types.ts';
import { bindWebConversation, withWebConversationBinding } from '../src/slack/web-conversation-binding.ts';
import {
  ANSWERED_METHODS,
  createWebConversationClient,
  createWebConversationTransport,
  PASSED_THROUGH,
} from '../src/slack/web-conversation-client.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { localWebChatStore } from '../src/state/tag-state-stores.ts';
import { createSlackWebClient } from '../src/slack/web-client.ts';
import { WEB_CHAT_TRIGGER_TTL_MS, WebChatStoreLogic } from '../src/web-chat/store.ts';
import type { WebChatConversation, WebChatResponse, WebChatStore } from '../src/web-chat/types.ts';

const TEAM = 'T1';
const BOT = 'UBOT';
const ADA = { workspaceId: TEAM, agentId: 'agent_planner', membershipId: 'mem_ada', slackUserId: 'UADA' };
const GRACE = { ...ADA, membershipId: 'mem_grace', slackUserId: 'UGRACE' };

type Args = Record<string, unknown>;
type Api = (args?: Args) => Promise<Record<string, any>>;

/** A real client's stand-in: it records every call that reaches it and answers `ok`. */
function recordingSlack(name = 'installation') {
  const calls: Array<{ method: string; args: unknown }> = [];
  const method = (path: string): unknown => new Proxy(async (args?: unknown) => {
    calls.push({ method: path, args });
    return { ok: true, from: name, method: path };
  }, { get: (_target, key) => typeof key === 'string' && key !== 'then' ? method(`${path}.${key}`) : undefined });
  const client = new Proxy({}, {
    get: (_target, key) => typeof key === 'string' && key !== 'then' ? method(key) : undefined,
  }) as WebClient;
  return { client, calls };
}

let fetches = 0;
const realFetch = globalThis.fetch;
beforeEach(() => {
  fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error('a web conversation test reached the network');
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A trigger shaped as the store's are, which no store issued. */
function forgedTrigger(channelId: string): string {
  return `${channelId}.trigger.${crypto.randomUUID()}`;
}

function harness() {
  const clock = { at: 1_800_000_000_000 };
  const logic = new WebChatStoreLogic(openStateDb(':memory:'), () => clock.at, 1);
  const requests: string[] = [];
  const store: WebChatStore = {
    execute: async (request) => {
      requests.push(request.op);
      return logic.execute(request);
    },
  };
  const slack = recordingSlack();
  const bound = (conversation: Pick<WebChatConversation, 'channelId'>, botUserId = BOT, real = slack.client) =>
    createWebConversationClient({ workspaceId: TEAM, channelId: conversation.channelId, botUserId, store, slack: real });
  const say = (conversation: WebChatConversation, text: string) =>
    (logic.appendPersonMessage({ workspaceId: TEAM, channelId: conversation.channelId, clientMessageId: text.replace(/[^A-Za-z0-9._-]/g, '_'), text }) as
      Extract<WebChatResponse, { ok: true }>).message!.ts;
  const seen = (conversation: WebChatConversation, viewerSlackUserId = conversation.slackUserId) =>
    (logic.read({ workspaceId: TEAM, channelId: conversation.channelId, viewerSlackUserId }) as Extract<WebChatResponse, { ok: true }>);
  const trigger = (conversation: Pick<WebChatConversation, 'channelId'>) => logic.issueTrigger(TEAM, conversation.channelId)!;
  return { logic, store, requests, slack, bound, say, seen, trigger, clock };
}

/** The call is refused as Slack refuses, and nothing left the process: no real client call, no fetch. */
async function refused(h: ReturnType<typeof harness>, call: () => Promise<unknown>, error = 'channel_not_found', label = error) {
  const before = h.slack.calls.length;
  await assert.rejects(call, (thrown: unknown) => {
    const { code, data } = thrown as { code?: string; data?: { ok?: boolean; error?: string } };
    assert.deepEqual({ code, ok: data?.ok, error: data?.error }, { code: 'slack_webapi_platform_error', ok: false, error }, label);
    return true;
  }, label);
  assert.equal(h.slack.calls.length, before, `${label} reached the real client`);
  assert.equal(fetches, 0, `${label} reached the network`);
}

function api(client: WebClient, method: string): Api {
  return method.split('.').reduce<any>((target, part) => target[part], client) as Api;
}

test('chat methods write the conversation and answer as Slack does', async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const { channelId: channel } = conversation;
  const client = h.bound(conversation);
  const root = h.say(conversation, 'What is next?');

  const posted = await client.chat.postMessage({
    channel, thread_ts: root, text: 'Planning.', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Planning.' } }],
    username: 'Planner', icon_url: 'https://chickpea.test/a.png',
  });
  assert.deepEqual(posted, {
    ok: true,
    channel,
    ts: '1800000000.000001',
    message: {
      type: 'message', ts: '1800000000.000001', user: BOT, text: 'Planning.', thread_ts: root,
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Planning.' } }], username: 'Planner',
    },
  });
  const updated = await client.chat.update({ channel, ts: posted.ts!, text: 'Planned.' });
  assert.deepEqual({ ok: updated.ok, channel: updated.channel, ts: updated.ts, text: updated.text },
    { ok: true, channel, ts: posted.ts, text: 'Planned.' });

  const ephemeral = await client.chat.postEphemeral({ channel, user: 'UADA', thread_ts: root, text: 'Only *you* can press this.', mrkdwn: false } as never);
  assert.deepEqual(ephemeral, { ok: true, message_ts: '1800000000.000002' });
  await refused(h, () => client.chat.postEphemeral({ channel, user: 'UGRACE', text: 'no' }), 'user_not_in_channel');

  assert.deepEqual(await client.chat.delete({ channel, ts: posted.ts! }), { ok: true, channel, ts: posted.ts });
  await refused(h, () => client.chat.update({ channel, ts: posted.ts!, text: 'x' }), 'message_not_found');
  await refused(h, () => client.chat.update({ channel, ts: root, text: 'x' }), 'cant_update_message');
  await refused(h, () => client.chat.postMessage({ channel, thread_ts: '1.000001', text: 'x' }), 'thread_not_found');

  const stored = h.seen(conversation);
  assert.deepEqual(
    stored.messages!.map(({ text, author, ephemeralRecipient, deletedAt }) => [text, author, ephemeralRecipient, deletedAt !== undefined]),
    [['What is next?', 'UADA', undefined, false], ['', BOT, undefined, true], ['Only *you* can press this.', BOT, 'UADA', false]],
  );
  assert.deepEqual(stored.messages!.map(({ mrkdwn }) => mrkdwn), [undefined, undefined, false]);
  assert.equal(stored.conversation.revision, 5, 'a person message, a post, an update, an ephemeral and a delete');
  assert.deepEqual(h.seen(conversation, 'UGRACE').messages!.map(({ text }) => text), ['What is next?', '']);
  assert.deepEqual(h.slack.calls, []);
  assert.equal(fetches, 0);
});

test('a stream starts, appends and stops in the store', async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const { channelId: channel } = conversation;
  const client = h.bound(conversation);
  const root = h.say(conversation, 'go');

  const started = await client.chat.startStream({ channel, thread_ts: root, markdown_text: 'One', recipient_user_id: 'UADA', recipient_team_id: TEAM });
  assert.deepEqual(started, { ok: true, channel, ts: '1800000000.000001' });
  const coordinate = { channel, ts: started.ts! };
  assert.deepEqual(await client.chat.appendStream({ ...coordinate, markdown_text: ', two' }), { ok: true, ...coordinate });
  await api(client, 'chat.appendStream')({ ...coordinate, chunks: [{ type: 'task_update', id: 't1', status: 'complete' }] });
  const stopped = await api(client, 'chat.stopStream')({ ...coordinate, markdown_text: ', three.', blocks: [{ type: 'context', elements: [] }] });
  assert.deepEqual(stopped, {
    ok: true,
    ...coordinate,
    message: {
      type: 'message', ts: started.ts, user: BOT, text: 'One, two, three.', thread_ts: root, blocks: [{ type: 'context', elements: [] }],
    },
  });
  await refused(h, () => client.chat.appendStream({ ...coordinate, markdown_text: 'late' }), 'message_not_in_streaming_state');
  await refused(h, () => client.chat.stopStream(coordinate), 'message_not_in_streaming_state');

  const message = h.seen(conversation).messages!.find(({ ts }) => ts === started.ts)!;
  assert.deepEqual(message.stream, {
    state: 'stopped',
    chunks: [
      { type: 'markdown_text', text: 'One' }, { type: 'markdown_text', text: ', two' },
      { type: 'task_update', id: 't1', status: 'complete' }, { type: 'markdown_text', text: ', three.' },
    ],
  });
  assert.equal(message.revision, 5, 'each append is a write');
});

test('status, reactions, reads and modals are answered from the store', async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const { channelId: channel } = conversation;
  const client = h.bound(conversation);
  const root = h.say(conversation, 'm0');
  const coordinate = { channel_id: channel, thread_ts: root };

  assert.deepEqual(await client.assistant.threads.setStatus({ ...coordinate, status: 'Reading', loading_messages: ['Reading…'] }), { ok: true });
  assert.deepEqual(h.seen(conversation).conversation.statusLine,
    { method: 'assistant.threads.setStatus', status: 'Reading', loading_messages: ['Reading…'] });
  await client.assistant.threads.setStatus({ ...coordinate, status: '' });
  assert.equal(h.seen(conversation).conversation.statusLine, undefined);
  assert.deepEqual(await client.apiCall('agents.sessions.setStatus', { ...coordinate, status: 'processing', initiator_user_id: 'UADA' }), { ok: true });
  assert.deepEqual(h.seen(conversation).conversation.statusLine,
    { method: 'agents.sessions.setStatus', status: 'processing', initiator_user_id: 'UADA' });
  const beforeTitle = h.seen(conversation).conversation.revision;
  assert.deepEqual(await client.assistant.threads.setTitle({ ...coordinate, title: 'Plans' }), { ok: true });
  assert.equal(h.seen(conversation).conversation.revision, beforeTitle, 'a web conversation keeps no title');

  assert.deepEqual(await client.reactions.add({ channel, timestamp: root, name: 'eyes' }), { ok: true });
  await refused(h, () => client.reactions.add({ channel, timestamp: root, name: 'eyes' }), 'already_reacted');
  assert.deepEqual(await client.reactions.get({ channel, timestamp: root }), {
    ok: true,
    type: 'message',
    channel,
    message: { type: 'message', ts: root, user: 'UADA', text: 'm0', client_msg_id: 'm0', reactions: [{ name: 'eyes', users: [BOT], count: 1 }] },
  });
  assert.deepEqual(await client.reactions.remove({ channel, timestamp: root, name: 'eyes' }), { ok: true });
  await refused(h, () => client.reactions.remove({ channel, timestamp: root, name: 'eyes' }), 'no_reaction');

  const stamps = [root];
  for (const text of ['m1', 'm2', 'm3']) stamps.push((await client.chat.postMessage({ channel, thread_ts: root, text })).ts!);
  await client.chat.postEphemeral({ channel, user: 'UADA', thread_ts: root, text: 'hidden' });
  const first = await client.conversations.replies({ channel, ts: root, limit: 2 });
  assert.deepEqual(
    { ok: first.ok, texts: first.messages!.map(({ text }) => text), threads: first.messages!.map(({ thread_ts }) => thread_ts), has_more: first.has_more },
    { ok: true, texts: ['m0', 'm1'], threads: [root, root], has_more: true },
  );
  const cursor = first.response_metadata!.next_cursor!;
  const rest = await client.conversations.replies({ channel, ts: root, limit: 2, cursor });
  assert.deepEqual({ texts: rest.messages!.map(({ text }) => text), has_more: rest.has_more, metadata: rest.response_metadata },
    { texts: ['m2', 'm3'], has_more: false, metadata: undefined });
  const history = await client.conversations.history({ channel });
  assert.deepEqual(history.messages!.map(({ text, reply_count, latest_reply }) => ({ text, reply_count, latest_reply })),
    [{ text: 'm0', reply_count: 3, latest_reply: stamps[3] }]);
  await refused(h, () => client.conversations.replies({ channel, ts: '1.000001' }), 'thread_not_found');

  assert.deepEqual(await client.conversations.info({ channel }), {
    ok: true,
    channel: { id: channel, created: 1_800_000_000, is_im: true, is_org_shared: false, is_archived: false, user: 'UADA' },
  });
  assert.deepEqual(await client.conversations.members({ channel }),
    { ok: true, members: ['UADA', BOT], response_metadata: { next_cursor: '' } });

  const view = { type: 'modal' as const, title: { type: 'plain_text' as const, text: 'Key' }, blocks: [] };
  const opened = await client.views.open({ trigger_id: h.trigger(conversation), view });
  assert.deepEqual({ ...opened.view, id: undefined, hash: undefined }, { ...view, id: undefined, hash: undefined });
  const viewId = opened.view!.id!;
  assert.deepEqual(h.seen(conversation).conversation.openModal, { id: viewId, hash: opened.view!.hash, view });
  const redrawn = await client.views.update({ view_id: viewId, view: { ...view, blocks: [{ type: 'divider' }] } });
  assert.equal(redrawn.view!.id, viewId);
  assert.deepEqual((h.seen(conversation).conversation.openModal!.view as typeof view).blocks, [{ type: 'divider' }]);
  await refused(h, () => client.views.update({ view_id: `${channel}.view.999`, view }), 'not_found');

  assert.deepEqual(h.slack.calls, []);
  assert.equal(fetches, 0);
});

/** Arguments that name `channel` wherever a method takes its conversation, and nothing else of note. */
function argsFor(method: string, channel: string, ts: string): Args {
  if (method === 'views.open' || method === 'views.push') return { trigger_id: forgedTrigger(channel), view: { type: 'modal' } };
  if (method === 'views.update') return { view_id: `${channel}.view.1`, view: { type: 'modal' } };
  if (method.startsWith('assistant.') || method.startsWith('agents.')) {
    return { channel_id: channel, thread_ts: ts, status: 'Working', title: 'Plans' };
  }
  return { channel, ts, timestamp: ts, thread_ts: ts, text: 'hello', markdown_text: 'hello', name: 'eyes', user: 'UADA' };
}

test('every answered method refuses another conversation, a retired generation and a real channel, and sends nothing', async () => {
  const h = harness();
  const mine = h.logic.open(ADA);
  const theirs = h.logic.open(GRACE);
  const root = h.say(mine, 'hi');
  const theirRoot = h.say(theirs, 'hi');
  const client = h.bound(mine);
  assert.equal(ANSWERED_METHODS.length, 20);

  const before = JSON.stringify(h.seen(theirs));
  for (const method of ANSWERED_METHODS) {
    await refused(h, () => api(client, method)(argsFor(method, theirs.channelId, theirRoot)),
      method.startsWith('views.') ? 'web_conversation_reference' : 'channel_not_found', `${method} on another web conversation`);
    await refused(h, () => client.apiCall(method, argsFor(method, theirs.channelId, theirRoot)),
      method.startsWith('views.') ? 'web_conversation_reference' : 'channel_not_found', `apiCall ${method} on another web conversation`);
  }
  assert.equal(JSON.stringify(h.seen(theirs)), before, 'the other conversation is unchanged');
  assert.deepEqual(h.requests, [], 'a call that names another conversation never reaches the store');

  const real = ['conversations.info', 'conversations.replies', 'conversations.history'];
  for (const method of ANSWERED_METHODS.filter((name) => !real.includes(name))) {
    const args = method.startsWith('views.')
      ? { trigger_id: '1234.5678.abcd', view_id: 'V0123ABC', view: { type: 'modal' } }
      : argsFor(method, 'C0REAL', '1700000000.000100');
    await refused(h, () => api(client, method)(args), 'channel_not_found', `${method} on a real channel`);
  }

  const next = h.logic.restart(TEAM, mine.channelId)!;
  for (const method of ANSWERED_METHODS) {
    await refused(h, () => api(client, method)(argsFor(method, mine.channelId, root)), 'channel_not_found', `${method} on a retired generation`);
  }
  assert.deepEqual(h.seen(next).messages, [], 'the next generation is untouched by the retired one’s client');
  await refused(h, () => h.bound(next).chat.postMessage({ channel: mine.channelId, text: 'back' }), 'channel_not_found');
  await refused(h, () => h.bound({ channelId: 'Dweb_aaaaaaaaaaaaaaaa' }).chat.postMessage({ channel: 'Dweb_aaaaaaaaaaaaaaaa', text: 'x' }));
});

test('a method outside the allowlist is refused whether or not it carries a web id', async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const { channelId: channel } = conversation;
  const client = h.bound(conversation);
  const refusedCalls: Array<[string, Args]> = [
    ['conversations.open', { users: 'UADA' }],
    ['conversations.join', { channel: 'C0REAL' }],
    ['conversations.create', { name: 'plans' }],
    ['conversations.invite', { channel: 'C0REAL', users: 'UADA' }],
    ['conversations.members', { channel: 'C0REAL' }],
    ['conversations.list', {}],
    ['conversations.open', { channel }],
    ['chat.postMessage', { channel: 'UADA', text: 'a DM' }],
    ['chat.postMessage', { text: 'no channel' }],
    ['chat.scheduleMessage', { channel, text: 'later', post_at: 1 }],
    ['chat.getPermalink', { channel, message_ts: '1.000001' }],
    ['chat.unfurl', { channel, ts: '1.000001', unfurls: {} }],
    ['pins.add', { channel, timestamp: '1.000001' }],
    ['files.getUploadURLExternal', { filename: 'a.png', length: 3 }],
    ['files.completeUploadExternal', { files: [{ id: 'F1' }], channel_id: channel }],
    ['files.completeUploadExternal', { files: [{ id: 'F1' }] }],
    ['files.info', { file: 'F1' }],
    ['files.delete', { file: 'F1' }],
    ['files.uploadV2', { channel_id: channel, file: 'bytes', filename: 'a.txt' }],
    ['filesUploadV2', { channel_id: channel, file: 'bytes', filename: 'a.txt' }],
    ['filesUploadV2', { file: 'bytes', filename: 'a.txt' }],
    ['canvases.create', { title: 'Plan' }],
    ['slackLists.items.create', { list_id: 'F1' }],
    ['users.list', {}],
    ['users.conversations', { user: 'UADA' }],
    ['users.lookupByEmail', { email: 'ada@chickpea.test' }],
    ['usergroups.create', { name: 'planners' }],
    ['usergroups.users.update', { usergroup: 'S1', users: 'UADA' }],
    ['views.publish', { user_id: 'UADA', view: { type: 'home' } }],
    ['assistant.threads.setSuggestedPrompts', { channel_id: channel, thread_ts: '1.000001', prompts: [] }],
    ['admin.conversations.archive', { channel_id: 'C0REAL' }],
    ['https://slack.com/api/chat.postMessage', { channel: 'C0REAL', text: 'x' }],
    ['constructor', {}],
  ];
  await refused(h, () => client.apiCall('toString', {}), 'channel_not_found', 'apiCall toString');
  for (const [method, args] of refusedCalls) {
    await refused(h, () => api(client, method)(args), 'channel_not_found', method);
    await refused(h, () => client.apiCall(method, args), 'channel_not_found', `apiCall ${method}`);
  }
  await refused(h, () => client.apiCall('files.info'), 'channel_not_found', 'a call with no arguments');
  await refused(h, () => client.filesUploadV2({ channel_id: 'C0REAL', file: 'bytes', filename: 'a.txt' }), 'channel_not_found', 'filesUploadV2');

  const other = h.logic.open(GRACE).channelId;
  await refused(h, () => client.canvases.create({ title: `Notes for ${other}` } as never), 'web_conversation_reference');
  await refused(h, () => client.users.info({ user: other }), 'channel_not_found', 'a web id as a person');
  await refused(h, () => api(client, 'users.info')({ user: 'UADA', include_locale: other }), 'web_conversation_reference');
  await refused(h, () => client.conversations.history({ channel: 'C0REAL', cursor: channel }), 'web_conversation_reference');
  await refused(h, () => client.views.push({ trigger_id: h.trigger({ channelId: other }), view: { type: 'modal' } as never }), 'web_conversation_reference');
  await refused(h, () => client.views.open({ trigger_id: `x${h.trigger(conversation)}`, view: { type: 'modal' } as never }), 'web_conversation_reference');
  await refused(h, () => client.views.open({ trigger_id: `${channel}.${other}.trigger`, view: { type: 'modal' } as never }), 'web_conversation_reference');
  assert.deepEqual(h.requests, [], 'no refused call reaches the store');
  assert.equal((client as unknown as { token?: unknown }).token, undefined);
  assert.equal((client as unknown as { then?: unknown }).then, undefined);
});

test('the client and its methods answer no key a caller reads to inspect, await, serialize or rebind them', () => {
  const h = harness();
  const client = h.bound(h.logic.open(ADA)) as unknown as Record<string | symbol, unknown>;
  const keys = ['then', 'toJSON', 'toString', 'valueOf', 'bind', 'call', 'apply', Symbol.toPrimitive, Symbol.iterator, Symbol.asyncIterator];
  for (const target of [client, client.chat, (client.chat as typeof client).postMessage, (client.users as typeof client).profile] as Array<typeof client>) {
    for (const key of keys) assert.equal(target[key], undefined, String(key));
  }
  assert.equal(JSON.stringify({ client }), '{"client":{}}');
  assert.equal(typeof (client.chat as typeof client).postMessage, 'function');
});

test('the allowlisted reads pass through to the real client with their arguments', async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const client = h.bound(conversation);
  const allowed: Array<[string, Args | undefined]> = [
    ['users.info', { user: 'UADA' }],
    ['users.profile.get', { user: 'UADA' }],
    ['team.info', {}],
    ['auth.test', undefined],
    ['bots.info', { bot: 'B1' }],
    ['usergroups.list', { include_disabled: true }],
    ['usergroups.users.list', { usergroup: 'S1' }],
    ['emoji.list', {}],
    ['conversations.info', { channel: 'C0REAL' }],
    ['conversations.replies', { channel: 'C0REAL', ts: '1700000000.000100' }],
    ['conversations.history', { channel: 'C0REAL', limit: 5 }],
  ];
  assert.deepEqual(allowed.map(([method]) => method).sort(), [...PASSED_THROUGH].sort(), 'the table covers the allowlist');
  for (const [method, args] of allowed) {
    assert.deepEqual(await api(client, method)(args), { ok: true, from: 'installation', method });
    assert.deepEqual(await client.apiCall(method, args), { ok: true, from: 'installation', method });
  }
  assert.deepEqual(h.slack.calls, allowed.flatMap(([method, args]) => [{ method, args: args ?? {} }, { method, args: args ?? {} }]));
  assert.deepEqual(h.requests, allowed.flatMap(() => ['describe', 'describe']), 'each read first asks the store that the generation is live');
});

test('a client bound to a retired or never minted generation reads nothing from Slack', async () => {
  const h = harness();
  const retired = h.logic.open(ADA);
  h.logic.restart(TEAM, retired.channelId);
  const reads: Array<[string, Args | undefined]> = [
    ['users.info', { user: 'UADA' }],
    ['users.profile.get', { user: 'UADA' }],
    ['auth.test', undefined],
    ['conversations.info', { channel: 'C0REAL' }],
    ['conversations.replies', { channel: 'C0REAL', ts: '1700000000.000100' }],
    ['conversations.history', { channel: 'C0REAL', limit: 5 }],
  ];
  for (const [label, dead] of [['retired', retired], ['never minted', { channelId: 'Dweb_aaaaaaaaaaaaaaaa' }]] as const) {
    const client = h.bound(dead);
    for (const [method, args] of reads) {
      await refused(h, () => api(client, method)(args), 'channel_not_found', `${method} from a ${label} generation`);
      await refused(h, () => client.apiCall(method, args), 'channel_not_found', `apiCall ${method} from a ${label} generation`);
    }
  }

  const live = h.logic.open(ADA);
  const down = createWebConversationClient({
    workspaceId: TEAM, channelId: live.channelId, botUserId: BOT, slack: h.slack.client,
    store: new CfWebChatStore({ webChatExecute: () => Promise.reject(new Error('Network connection lost.')) } as unknown as TagStateRpc),
  });
  await refused(h, () => down.users.info({ user: 'UADA' }), 'service_unavailable', 'a read while the store is unreachable');
  assert.deepEqual(h.slack.calls, []);
});

test('a real Slack client behind the binding sends the allowed reads and no write', async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const sent: Array<{ url: string; authorization: string | null; body: string }> = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    sent.push({ url: request.url, authorization: request.headers.get('authorization'), body: await request.text() });
    return Response.json({ ok: true, profile: { display_name: 'Ada' }, user: { id: 'UADA' } });
  };
  const bound = await bindWebConversation(
    { client: createSlackWebClient('xoxb-installation'), botUserId: BOT, botToken: 'xoxb-installation' },
    TEAM, conversation.channelId, () => h.store,
  );
  assert.equal('botToken' in bound, false);

  assert.deepEqual((await bound.client.users.profile.get({ user: 'UADA' })).profile, { display_name: 'Ada' });
  assert.equal((await bound.client.users.info({ user: 'UADA' })).user!.id, 'UADA');
  assert.deepEqual(sent.map(({ url, authorization }) => [new URL(url).pathname, authorization]), [
    ['/api/users.profile.get', 'Bearer xoxb-installation'],
    ['/api/users.info', 'Bearer xoxb-installation'],
  ]);
  assert.ok(sent.every(({ body }) => new URLSearchParams(body).get('user') === 'UADA'));

  const writes: Array<() => Promise<unknown>> = [
    () => bound.client.chat.postMessage({ channel: 'C0REAL', text: 'out' }),
    () => bound.client.users.profile.set({ profile: { status_text: 'x' } }),
    () => bound.client.conversations.open({ users: 'UADA' }),
    () => bound.client.apiCall('chat.postMessage', { channel: 'C0REAL', text: 'out' }),
  ];
  for (const write of writes) {
    await assert.rejects(write, (error: unknown) => (error as { data?: { error?: string } }).data?.error === 'channel_not_found');
  }
  await bound.client.chat.postMessage({ channel: conversation.channelId, text: 'stored' });
  assert.equal(sent.length, 2, 'no write, and no stored post, reached Slack');
  assert.deepEqual(h.seen(conversation).messages!.map(({ text }) => text), ['stored']);
});

test('a post repeated with one idempotency key is stored once and answers its first message', async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const { channelId } = conversation;
  const root = h.say(conversation, 'hi');
  const client = h.bound(conversation);
  const transport = createWebConversationTransport(client, 'direct');

  const first = await transport.postMessage({ channelId, threadTs: root, text: 'Once', idempotencyKey: 'op-1' });
  const again = await transport.postMessage({ channelId, threadTs: root, text: 'Once', idempotencyKey: 'op-1' });
  assert.deepEqual(again, first);
  await transport.postMessage({ channelId, threadTs: root, text: 'Another', idempotencyKey: 'op-2' });
  assert.deepEqual(h.seen(conversation).messages!.map(({ text }) => text), ['hi', 'Once', 'Another']);

  const receipt = await client.chat.postMessage({ channel: channelId, thread_ts: root, text: 'Receipt', client_msg_id: 'outbox_1' } as never);
  assert.equal((receipt.message as { client_msg_id?: string }).client_msg_id, 'outbox_1', 'the reply echoes the id');
  const replayed = await client.chat.postMessage({ channel: channelId, thread_ts: root, text: 'Receipt', client_msg_id: 'outbox_1' } as never);
  assert.deepEqual(replayed, receipt);
  const replies = await client.conversations.replies({ channel: channelId, ts: root });
  assert.deepEqual(replies.messages!.filter(({ text }) => text === 'Receipt').map((message) => (message as { client_msg_id?: string }).client_msg_id),
    ['outbox_1'], 'a reader that reconciles by the id finds one message');
});

test('a trigger the store issued opens one modal once, and a stale hash does not redraw it', async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const client = h.bound(conversation);
  const view = { type: 'modal' as const, title: { type: 'plain_text' as const, text: 'Key' }, blocks: [] };

  await refused(h, () => client.views.open({ trigger_id: forgedTrigger(conversation.channelId), view }), 'expired_trigger_id', 'a trigger no store issued');
  const trigger = h.trigger(conversation);
  const opened = await client.views.open({ trigger_id: trigger, view });
  await refused(h, () => client.views.open({ trigger_id: trigger, view }), 'expired_trigger_id', 'a trigger used twice');
  const late = h.trigger(conversation);
  h.clock.at += WEB_CHAT_TRIGGER_TTL_MS;
  await refused(h, () => client.views.open({ trigger_id: late, view }), 'expired_trigger_id', 'an expired trigger');
  assert.equal(h.seen(conversation).conversation.openModal!.id, opened.view!.id, 'no refused open replaced the modal');

  const viewId = opened.view!.id!;
  const redrawn = await client.views.update({ view_id: viewId, hash: opened.view!.hash!, view: { ...view, blocks: [{ type: 'divider' }] } });
  await refused(h, () => client.views.update({ view_id: viewId, hash: opened.view!.hash!, view }), 'hash_conflict');
  assert.deepEqual(h.seen(conversation).conversation.openModal, { id: viewId, hash: redrawn.view!.hash, view: { ...view, blocks: [{ type: 'divider' }] } });

  const next = { ...view, title: { type: 'plain_text' as const, text: 'Confirm' } };
  await refused(h, () => client.views.push({ trigger_id: trigger, view: next }), 'expired_trigger_id', 'a push with a spent trigger');
  const pushed = await client.views.push({ trigger_id: h.trigger(conversation), view: next });
  assert.notEqual(pushed.view!.id, viewId, 'a pushed view is another view');
  assert.deepEqual(h.seen(conversation).conversation.openModal, { id: pushed.view!.id, hash: pushed.view!.hash, view: next }, 'and takes the open modal\'s place');
  await refused(h, () => client.views.update({ view_id: viewId, view }), 'not_found', 'the view under it is gone');

  const { workspaceId, channelId } = conversation;
  assert.deepEqual(h.logic.execute({ op: 'close_modal', workspaceId, channelId, viewId: pushed.view!.id!, hash: 'stale' }), { ok: false, error: 'hash_conflict' });
  assert.equal(h.logic.execute({ op: 'close_modal', workspaceId, channelId, viewId: pushed.view!.id! }).ok, true);
  assert.equal(h.seen(conversation).conversation.openModal, undefined);
  await refused(h, () => client.views.push({ trigger_id: h.trigger(conversation), view: next }), 'not_found', 'a push with no modal open');
});

test('the transport follows the same rules', async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const { channelId } = conversation;
  const root = h.say(conversation, 'hi');
  const transport = createWebConversationTransport(h.bound(conversation), 'gateway');
  assert.equal(transport.mode, 'gateway');

  const posted = await transport.postMessage({ channelId, threadTs: root, text: 'From the transport', persona: { name: 'Planner' } });
  assert.deepEqual(posted, { channelId, ts: '1800000000.000001' });
  assert.deepEqual(h.seen(conversation).messages!.map(({ text, senderName }) => [text, senderName]),
    [['hi', undefined], ['From the transport', 'Planner']]);
  await assert.rejects(() => transport.lookupChannel(channelId), (error: unknown) =>
    error instanceof SlackTransportError && error.code === 'invalid_response', 'a DM has no Channel policy facts, in Slack or here');
  assert.equal(await transport.channelHasMember(channelId, 'UADA'), true);
  assert.equal(await transport.channelHasMember(channelId, 'UGRACE'), false);
  assert.deepEqual(h.slack.calls, []);

  const other = h.logic.open(GRACE).channelId;
  const refusals: Array<[string, (transport: SlackTransport) => Promise<unknown>]> = [
    ['chat.postMessage', (t) => t.postMessage({ channelId: 'C0REAL', text: 'x' })],
    ['chat.postMessage', (t) => t.postMessage({ channelId: other, text: 'x' })],
    ['conversations.info', (t) => t.lookupChannel(other)],
    ['conversations.members', (t) => t.channelHasMember('C0REAL', 'UADA')],
    ['conversations.open', (t) => t.openDirectConversation('UADA')],
    ['conversations.join', (t) => t.joinPublicChannel('C0REAL')],
    ['conversations.list', (t) => t.listChannels()],
    ['users.conversations', (t) => t.listMemberChannels('UADA')],
    ['usergroups.create', (t) => t.createUserGroup({ name: 'planners', handle: 'planners' })],
    ['usergroups.update', (t) => t.updateUserGroup('S1', { name: 'x' })],
    ['usergroups.disable', (t) => t.disableUserGroup('S1')],
    ['usergroups.enable', (t) => t.enableUserGroup('S1')],
    ['views.publish', (t) => t.publishAppHome({ userId: 'UADA', view: { type: 'home', blocks: [] } })],
  ];
  for (const [operation, call] of refusals) {
    await assert.rejects(() => call(transport), (error: unknown) =>
      error instanceof SlackTransportError && error.operation === operation && error.code === 'channel_not_found', operation);
  }
  assert.deepEqual(h.slack.calls, []);
  assert.equal(fetches, 0);

  await transport.lookupMember('UADA').catch(() => undefined);
  await transport.listUserGroups();
  assert.deepEqual(h.slack.calls.map(({ method }) => method), ['users.info', 'usergroups.list']);
});

test('a state store that lacks the method refuses, one that fails or is unreachable asks for a retry, and no fallback calls Slack', async () => {
  const request = { workspaceId: TEAM, channelId: 'Dweb_aaaaaaaaaaaaaaaa', botUserId: BOT, op: 'post', text: 'x' } as const;
  const stubs: Array<[string, Partial<TagStateRpc>, string]> = [
    ['an older store', { webChatExecute: () => Promise.reject(new TypeError('The RPC receiver does not implement the method "webChatExecute".')) }, 'channel_not_found'],
    ['a store with no such method', {}, 'channel_not_found'],
    ['a disconnected store', { webChatExecute: () => Promise.reject(new Error('Network connection lost.')) }, 'service_unavailable'],
    ['a store that rejected', { webChatExecute: () => Promise.reject(new Error('internal error')) }, 'service_unavailable'],
    ['a store whose init failed', { webChatExecute: async () => ({ ok: false, error: { code: 'internal', message: 'state store unavailable' } }) }, 'service_unavailable'],
  ];
  for (const [label, stub, error] of stubs) {
    const store = new CfWebChatStore(stub as TagStateRpc);
    assert.deepEqual(await store.execute(request), { ok: false, error }, label);
    const slack = recordingSlack();
    const client = createWebConversationClient({ workspaceId: TEAM, channelId: request.channelId, botUserId: BOT, store, slack: slack.client });
    await assert.rejects(() => client.chat.postMessage({ channel: request.channelId, text: 'x' }),
      (thrown: unknown) => (thrown as { data?: { error?: string } }).data?.error === error, label);
    assert.deepEqual(slack.calls, [], label);
  }
  assert.equal(fetches, 0);
  assert.equal(isRetryableDependencyFailure(new SlackTransportError('chat.postMessage', 'service_unavailable')), true,
    'the transport reads an unreachable store as worth another try');
  assert.equal(isRetryableDependencyFailure(new SlackTransportError('chat.postMessage', 'channel_not_found')), false);

  const logic = new WebChatStoreLogic(openStateDb(':memory:'), Date.now, 1);
  const { channelId } = logic.open(ADA);
  const answering = new CfWebChatStore({
    webChatExecute: async (sent: Parameters<TagStateRpc['webChatExecute']>[0]) => ({ ok: true, value: logic.execute(sent) }),
  } as TagStateRpc);
  assert.equal((await answering.execute({ ...request, channelId })).ok, true, 'an answering store is not refused');
  assert.equal((await localWebChatStore({ webChat: async () => logic }).execute({ ...request, channelId })).ok, true);
});

test('a state store from before the chat routes serves none, and one that fails or is unreachable asks for a retry', async () => {
  const open = { op: 'open', person: ADA } as const;
  const stubs: Array<[string, Partial<TagStateRpc>, string]> = [
    ['an older store', { webChatPanel: () => Promise.reject(new TypeError('The RPC receiver does not implement the method "webChatPanel".')) }, 'unsupported'],
    ['a store with no such method', {}, 'unsupported'],
    ['a disconnected store', { webChatPanel: () => Promise.reject(new Error('Network connection lost.')) }, 'unavailable'],
    ['a store whose init failed', { webChatPanel: async () => ({ ok: false, error: { code: 'internal', message: 'state store unavailable' } }) }, 'unavailable'],
  ];
  for (const [label, stub, error] of stubs) {
    assert.deepEqual(await new CfWebChatStore(stub as TagStateRpc).panel(open), { ok: false, error }, label);
  }
  const logic = new WebChatStoreLogic(openStateDb(':memory:'), Date.now, 1);
  const answering = new CfWebChatStore({
    webChatPanel: async (sent: Parameters<TagStateRpc['webChatPanel']>[0]) => ({ ok: true, value: logic.panel(sent) }),
  } as TagStateRpc);
  const answered = await answering.panel(open);
  assert.ok(answered.ok && answered.op === 'open');
  assert.deepEqual(await localWebChatStore({ webChat: async () => logic }).panel!(open), answered, 'the store\'s own port opens the same conversation');
});

function context(botUserId: string, client: WebClient, extra: Partial<SlackInstallationExecutionContext> = {}): SlackInstallationExecutionContext {
  return { workspaceId: TEAM, transportMode: 'direct', sharedAppReads: false, botUserId, client, ...extra };
}

test('a cached context never carries a binding to another person, generation or channel', async () => {
  const h = harness();
  const ada = h.logic.open(ADA);
  const grace = h.logic.open(GRACE);
  h.say(ada, 'from ada');
  h.say(grace, 'from grace');
  let resolutions = 0;
  const cached = context(BOT, h.slack.client, { botToken: 'xoxb-installation' });
  const resolve = withWebConversationBinding(
    cacheSlackInstallationExecutionContexts(async () => {
      resolutions += 1;
      return cached;
    }),
    () => h.store,
  );

  const forAda = await resolve(TEAM, undefined, ada.channelId);
  const forGrace = await resolve(TEAM, undefined, grace.channelId);
  const forSlack = await resolve(TEAM, undefined, 'D0REALDM');
  const unknown = await resolve(TEAM, undefined, null);
  assert.equal(resolutions, 1, 'the installation resolved once for all four');
  assert.equal(forSlack, cached, 'a Slack conversation gets the cached context itself');
  assert.equal(unknown, cached, 'a caller that names no conversation keeps the real client');
  assert.deepEqual({ client: cached.client === h.slack.client, botToken: cached.botToken }, { client: true, botToken: 'xoxb-installation' });
  for (const bound of [forAda, forGrace]) {
    assert.notEqual(bound.client, h.slack.client);
    assert.equal('botToken' in bound, false, 'a bound context holds no token');
    assert.deepEqual({ workspaceId: bound.workspaceId, botUserId: bound.botUserId, transportMode: bound.transportMode },
      { workspaceId: TEAM, botUserId: BOT, transportMode: 'direct' });
  }

  await forAda.client.chat.postMessage({ channel: ada.channelId, text: 'to ada' });
  await forGrace.client.chat.postMessage({ channel: grace.channelId, text: 'to grace' });
  await refused(h, () => forAda.client.chat.postMessage({ channel: grace.channelId, text: 'leak' }));
  await refused(h, () => forGrace.client.conversations.replies({ channel: ada.channelId, ts: '1800000000.000000' }));
  assert.deepEqual(h.seen(ada).messages!.map(({ text }) => text), ['from ada', 'to ada']);
  assert.deepEqual(h.seen(grace).messages!.map(({ text }) => text), ['from grace', 'to grace']);

  const next = h.logic.restart(TEAM, ada.channelId)!;
  const forNext = await resolve(TEAM, undefined, next.channelId);
  await refused(h, () => forAda.client.chat.postMessage({ channel: ada.channelId, text: 'late' }));
  await refused(h, () => forAda.client.chat.postMessage({ channel: next.channelId, text: 'late' }));
  await refused(h, () => forNext.client.chat.postMessage({ channel: ada.channelId, text: 'back' }));
  await forNext.client.chat.postMessage({ channel: next.channelId, text: 'fresh' });
  assert.deepEqual(h.seen(next).messages!.map(({ text }) => text), ['fresh']);
  assert.equal(resolutions, 1);
  assert.equal(fetches, 0);
});

test("an Agent app's own bot is wrapped as the installation's bot is, and never replaces the binding", async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const root = h.say(conversation, 'hi');
  const appBot = recordingSlack('agent app');
  const seenChannels: unknown[] = [];
  const resolve = withWebConversationBinding(async (_workspaceId, run?: SlackRunSpeaker, channelId?: string) => {
    seenChannels.push(channelId);
    return run?.speaker?.kind === 'own_bot'
      ? context('UAPPBOT', appBot.client, { botToken: 'xoxb-agent-app', displayName: 'Planner' })
      : context(BOT, h.slack.client, { botToken: 'xoxb-installation' });
  }, () => h.store);
  const run: SlackRunSpeaker = { agentId: ADA.agentId, speaker: { kind: 'own_bot', botUserId: 'UAPPBOT' } };

  const own = await resolve(TEAM, run, conversation.channelId);
  assert.deepEqual(seenChannels, [undefined], 'speaker selection never sees the conversation');
  assert.deepEqual({ botUserId: own.botUserId, displayName: own.displayName, token: 'botToken' in own },
    { botUserId: 'UAPPBOT', displayName: 'Planner', token: false });
  const posted = await own.client.chat.postMessage({ channel: conversation.channelId, thread_ts: root, text: 'As the app' });
  assert.equal(posted.message!.user, 'UAPPBOT');
  await refused(h, () => own.client.chat.postMessage({ channel: 'D0APPDM', text: 'out' }));
  await refused(h, () => own.client.files.getUploadURLExternal({ filename: 'a.png', length: 3 }));
  assert.deepEqual(appBot.calls, [], 'no write reached the app’s bot');

  const installation = await resolve(TEAM, { agentId: ADA.agentId }, conversation.channelId);
  await refused(h, () => installation.client.chat.update({ channel: conversation.channelId, ts: posted.ts!, text: 'x' }), 'cant_update_message');
  await own.client.chat.update({ channel: conversation.channelId, ts: posted.ts!, text: 'As the app, edited' });

  await own.client.users.info({ user: 'UADA' });
  assert.deepEqual(appBot.calls.map(({ method }) => method), ['users.info'], 'an allowed read uses the bot the run speaks as');
  assert.deepEqual(h.slack.calls, []);
});

test('binding wraps a transport with the client, and leaves a Slack conversation alone', async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const realTransport = { mode: 'gateway' } as SlackTransport;
  const execution = { client: h.slack.client, transport: realTransport, botUserId: BOT, stores: 'kept' };
  for (const channelId of ['C0REAL', 'D0REALDM', undefined, null, `x${conversation.channelId}`, conversation.channelId.toUpperCase()]) {
    assert.equal(await bindWebConversation(execution, TEAM, channelId, () => assert.fail('no store is read')), execution);
  }
  await assert.rejects(
    () => bindWebConversation({ client: h.slack.client, botUserId: undefined }, TEAM, conversation.channelId, () => h.store),
    /bot user id/, 'a context that does not know its bot binds no web conversation',
  );
  const bound = await bindWebConversation(execution, TEAM, conversation.channelId, () => h.store);
  assert.deepEqual({ stores: bound.stores, botUserId: bound.botUserId, mode: bound.transport.mode }, { stores: 'kept', botUserId: BOT, mode: 'gateway' });
  assert.notEqual(bound.transport, realTransport);
  const posted = await bound.transport.postMessage({ channelId: conversation.channelId, text: 'via the bound transport' });
  await bound.client.chat.update({ channel: conversation.channelId, ts: posted.ts, text: 'one conversation, one client' });
  assert.deepEqual(h.seen(conversation).messages!.map(({ text }) => text), ['one conversation, one client']);
  assert.deepEqual(h.slack.calls, []);
});

test('the installation resolver binds the conversation it is given, and only that', async () => {
  const h = harness();
  const conversation = h.logic.open(ADA);
  const operations: string[] = [];
  const gatewayClient = {
    workspaceId: TEAM,
    loadBinding: async () => ({ workspaceId: TEAM, bindingId: 'bind_1', botUserId: BOT }),
    call: async (operation: string) => {
      operations.push(operation);
      return operation === 'auth.test' ? { user_id: BOT, team_id: TEAM } : { user: { id: 'UADA' } };
    },
  } as unknown as GatewayDeploymentClient;
  const options = {
    config: {
      getWorkspaceInstallation: async () => ({
        workspaceId: TEAM, transportMode: 'gateway' as const, gatewayBindingId: 'bind_1', botUserId: BOT, health: 'healthy',
      }) as never,
    },
    settings: {} as never,
    gatewayClient,
    webChat: h.store,
  };
  resetIdentityVerificationsForTests();
  try {
    const bound = await resolveSlackInstallationExecutionContext(TEAM, undefined, { ...options, conversation: conversation.channelId });
    assert.deepEqual({ mode: bound.transportMode, botUserId: bound.botUserId, gateway: isGatewaySlackWebClient(bound.client) },
      { mode: 'gateway', botUserId: BOT, gateway: false });
    await bound.client.chat.postMessage({ channel: conversation.channelId, text: 'through the resolver' });
    await assert.rejects(() => bound.client.chat.postMessage({ channel: 'C0REAL', text: 'out' }),
      (error: unknown) => (error as { data?: { error?: string } }).data?.error === 'channel_not_found');
    await assert.rejects(() => bound.client.conversations.open({ users: 'UADA' }));
    assert.deepEqual(h.seen(conversation).messages!.map(({ text }) => text), ['through the resolver']);
    assert.deepEqual(operations, ['auth.test'], 'only the identity check reached the gateway');
    await bound.client.users.info({ user: 'UADA' });
    assert.deepEqual(operations, ['auth.test', 'users.info'], 'an allowed read goes through the gateway');

    for (const named of [{}, { conversation: 'D0REALDM' }]) {
      const real = await resolveSlackInstallationExecutionContext(TEAM, undefined, { ...options, ...named });
      assert.equal(isGatewaySlackWebClient(real.client), true);
    }
  } finally {
    resetIdentityVerificationsForTests();
  }
  assert.equal(fetches, 0);
});
