import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeNodeStateStores, getWebChatStore, resolveStores } from '../src/config/state-backend.ts';

import { isWebConversationId } from '../src/slack/web-conversation-id.ts';
import { purgeSettledConversation, STATE_STORE_CONVERSATION_PURGES } from '../src/state/conversation-purge.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { StateDb } from '../src/state/state-db.ts';
import { WEB_CHAT_TRIGGER_TTL_MS, WebChatStoreLogic } from '../src/web-chat/store.ts';
import type { WebChatRequest, WebChatResponse } from '../src/web-chat/types.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';

const TEAM = 'T1';
const BOT = 'UBOT';
const ADA = { workspaceId: TEAM, agentId: 'agent_planner', membershipId: 'mem_ada', slackUserId: 'UADA' };
const GRACE = { ...ADA, membershipId: 'mem_grace', slackUserId: 'UGRACE' };
const REFUSED = { ok: false, error: 'channel_not_found' };

const backends: ReadonlyArray<[string, () => StateDb]> = [
  ['Durable Object SQLite', () => new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage())],
  ['Node SQLite', () => openStateDb(':memory:')],
];

type Op = WebChatRequest extends infer R ? R extends unknown ? Omit<R, 'workspaceId' | 'channelId' | 'botUserId'> : never : never;

function harness(db: StateDb, clock = { at: 1_800_000_000_000 }) {
  const store = new WebChatStoreLogic(db, () => clock.at);
  const run = (channelId: string, op: Op, botUserId = BOT) =>
    store.execute({ workspaceId: TEAM, channelId, botUserId, ...op } as WebChatRequest);
  const ok = (channelId: string, op: Op, botUserId = BOT) => {
    const response = run(channelId, op, botUserId);
    assert.equal(response.ok, true, JSON.stringify(response));
    return response as Extract<WebChatResponse, { ok: true }>;
  };
  const say = (channelId: string, text: string, clientMessageId = text) =>
    store.appendPersonMessage({ workspaceId: TEAM, channelId, clientMessageId, text }) as
      Extract<WebChatResponse, { ok: true }> & { duplicate?: true };
  const trigger = (channelId: string) => store.issueTrigger(TEAM, channelId)!;
  return { store, run, ok, say, trigger, clock, db };
}

const WEB_TABLES = ['web_chat_conversations', 'web_chat_messages', 'web_chat_tombstones', 'web_chat_triggers'];

function rows(db: StateDb, table: string, channelId: string): number {
  return Number(db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE channel_id = ?`, channelId)!.n);
}

for (const [backend, open] of backends) {
  test(`${backend}: one live conversation per person and Agent, each generation on a fresh channel id`, () => {
    const { store, run, say } = harness(open());
    const first = store.open(ADA);
    assert.ok(isWebConversationId(first.channelId));
    assert.match(first.channelId, /^Dweb_[a-z2-7]{16}$/);
    assert.deepEqual(
      { generation: first.generation, revision: first.revision, slackUserId: first.slackUserId },
      { generation: 1, revision: 0, slackUserId: 'UADA' },
    );
    assert.deepEqual(store.open(ADA), first, 'a second open returns the live conversation');
    const other = store.open(GRACE);
    assert.notEqual(other.channelId, first.channelId);
    assert.notEqual(other.id, first.id);

    say(first.channelId, 'hello');
    const next = store.restart(TEAM, first.channelId)!;
    assert.deepEqual(
      { id: next.id, generation: next.generation, revision: next.revision, rootTs: next.rootTs },
      { id: first.id, generation: 2, revision: 0, rootTs: undefined },
    );
    assert.notEqual(next.channelId, first.channelId);
    assert.deepEqual(store.open(ADA).channelId, next.channelId);
    assert.deepEqual(store.tombstones(TEAM), [first.channelId]);

    assert.deepEqual(run(first.channelId, { op: 'describe' }), REFUSED);
    assert.deepEqual(run(first.channelId, { op: 'post', text: 'late' }), REFUSED);
    assert.deepEqual(say(first.channelId, 'late'), REFUSED);
    assert.equal(store.restart(TEAM, first.channelId), undefined, 'a retired generation does not restart');
    assert.equal(store.retire(TEAM, first.channelId), false);
    assert.deepEqual(run('Dweb_aaaaaaaaaaaaaaaa', { op: 'describe' }), REFUSED);
    assert.deepEqual(
      store.execute({ workspaceId: 'T2', channelId: next.channelId, op: 'describe' }), REFUSED,
      'another workspace does not reach the conversation',
    );

    assert.equal(store.retire(TEAM, other.channelId), true);
    assert.deepEqual(run(other.channelId, { op: 'describe' }), REFUSED);
    assert.equal(store.open(GRACE).generation, 1, 'a conversation opened after a retirement starts over');
  });

  test(`${backend}: ts values are Slack-shaped and strictly increase, whatever the clock does`, () => {
    const { store, ok, say, clock } = harness(open());
    const { channelId } = store.open(ADA);
    const stamps = [say(channelId, 'one').message!.ts];
    const root = stamps[0]!;
    stamps.push(ok(channelId, { op: 'post', text: 'same millisecond', threadTs: root }).message!.ts);
    clock.at -= 60_000;
    stamps.push(ok(channelId, { op: 'post', text: 'clock went back', threadTs: root }).message!.ts);
    stamps.push(ok(channelId, { op: 'post', text: 'ephemeral', ephemeralRecipient: 'UADA' }).message!.ts);
    clock.at += 120_000;
    stamps.push(say(channelId, 'two').message!.ts);
    for (const ts of stamps) assert.match(ts, /^\d{10}\.\d{6}$/);
    assert.deepEqual(stamps, [...new Set(stamps)].sort());
    assert.deepEqual(stamps.slice(0, 3), ['1800000000.000000', '1800000000.000001', '1800000000.000002']);
    assert.equal(stamps[4], '1800000060.000000');
    assert.equal(store.open(ADA).rootTs, root, 'the first message is the thread root');
  });

  test(`${backend}: every write bumps the revision by one, and a read or a refusal by none`, () => {
    const { store, run, ok, say, trigger } = harness(open());
    const { channelId } = store.open(ADA);
    const revision = () => store.open(ADA).revision;
    const root = say(channelId, 'hi').message!.ts;
    assert.equal(revision(), 1);
    assert.deepEqual({ duplicate: say(channelId, 'hi').duplicate, revision: revision() }, { duplicate: true, revision: 1 });

    const writes: Op[] = [
      { op: 'post', text: 'reply', threadTs: root, clientMessageId: 'retry-1' },
      { op: 'set_status', status: { status: 'Thinking' } },
      { op: 'react', ts: root, name: 'eyes' },
      { op: 'open_modal', triggerId: trigger(channelId), view: { type: 'modal' } },
    ];
    for (const [index, op] of writes.entries()) {
      const response = ok(channelId, op);
      assert.equal(response.conversation.revision, index + 2, op.op);
      if (response.message) assert.equal(response.message.revision, index + 2, 'a message carries the revision that wrote it');
    }
    const settled = revision();
    const refusals: Op[] = [
      { op: 'describe' },
      { op: 'message', ts: root },
      { op: 'messages', limit: 10 },
      { op: 'react', ts: root, name: 'eyes' },
      { op: 'update', ts: root, text: 'not the bot’s' },
      { op: 'update', ts: '1.000001', text: 'missing' },
      { op: 'post', text: 'no thread', threadTs: '1.000001' },
      { op: 'update_modal', view: {}, viewId: 'Vother' },
      { op: 'open_modal', view: {}, triggerId: `${channelId}.trigger.never-issued` },
      { op: 'post', text: 'reply', threadTs: root, clientMessageId: 'retry-1' },
    ];
    for (const op of refusals) run(channelId, op);
    assert.equal(revision(), settled);
  });

  test(`${backend}: a bot changes only its own messages, and a delete is reported to readers`, () => {
    const { store, run, ok, say } = harness(open());
    const { channelId } = store.open(ADA);
    const root = say(channelId, 'question').message!.ts;
    const reply = ok(channelId, {
      op: 'post', text: 'answer', threadTs: root, blocks: [{ type: 'section' }], senderName: 'Planner', senderAvatar: 'https://a/p.png',
    }).message!;
    assert.deepEqual(
      { author: reply.author, threadTs: reply.threadTs, blocks: reply.blocks, senderName: reply.senderName, senderAvatar: reply.senderAvatar },
      { author: BOT, threadTs: root, blocks: [{ type: 'section' }], senderName: 'Planner', senderAvatar: 'https://a/p.png' },
    );
    assert.equal(ok(channelId, { op: 'post', text: 'nested', threadTs: reply.ts }).message!.threadTs, root, 'a reply to a reply joins the root');

    assert.deepEqual(run(channelId, { op: 'update', ts: root, text: 'x' }), { ok: false, error: 'cant_update_message' });
    assert.deepEqual(run(channelId, { op: 'delete', ts: root }), { ok: false, error: 'cant_delete_message' });
    assert.deepEqual(run(channelId, { op: 'update', ts: reply.ts, text: 'x' }, 'UOTHERBOT'), { ok: false, error: 'cant_update_message' });

    const edited = ok(channelId, { op: 'update', ts: reply.ts, text: 'better answer' }).message!;
    assert.deepEqual({ text: edited.text, blocks: edited.blocks }, { text: 'better answer', blocks: [{ type: 'section' }] });
    const since = edited.revision;
    ok(channelId, { op: 'delete', ts: reply.ts });
    assert.deepEqual(run(channelId, { op: 'message', ts: reply.ts }), { ok: false, error: 'message_not_found' });
    assert.deepEqual(run(channelId, { op: 'update', ts: reply.ts, text: 'again' }), { ok: false, error: 'message_not_found' });
    const changed = store.read({ workspaceId: TEAM, channelId, viewerSlackUserId: 'UADA', since }) as Extract<WebChatResponse, { ok: true }>;
    assert.deepEqual(changed.messages!.map(({ ts, text, blocks, deletedAt }) => ({ ts, text, blocks, deleted: deletedAt !== undefined })),
      [{ ts: reply.ts, text: '', blocks: undefined, deleted: true }]);
  });

  test(`${backend}: a stream appends its chunks and text until it stops`, () => {
    const { store, run, ok, say } = harness(open());
    const { channelId } = store.open(ADA);
    const root = say(channelId, 'go').message!.ts;
    const started = ok(channelId, { op: 'post', text: 'Hel', threadTs: root, stream: [{ type: 'markdown_text', text: 'Hel' }] }).message!;
    assert.deepEqual(started.stream, { state: 'streaming', chunks: [{ type: 'markdown_text', text: 'Hel' }] });
    ok(channelId, { op: 'append_stream', ts: started.ts, text: 'lo', chunks: [{ type: 'markdown_text', text: 'lo' }, { type: 'task_update', id: 't1' }] });
    const stopped = ok(channelId, {
      op: 'append_stream', ts: started.ts, text: '!', chunks: [{ type: 'markdown_text', text: '!' }], stop: { blocks: [{ type: 'context' }] },
    }).message!;
    assert.deepEqual(
      { text: stopped.text, stream: stopped.stream, blocks: stopped.blocks },
      {
        text: 'Hello!',
        stream: {
          state: 'stopped',
          chunks: [
            { type: 'markdown_text', text: 'Hel' }, { type: 'markdown_text', text: 'lo' }, { type: 'task_update', id: 't1' },
            { type: 'markdown_text', text: '!' },
          ],
        },
        blocks: [{ type: 'context' }],
      },
    );
    const late = { ok: false, error: 'message_not_in_streaming_state' };
    assert.deepEqual(run(channelId, { op: 'append_stream', ts: started.ts, text: 'x', chunks: [] }), late);
    assert.deepEqual(run(channelId, { op: 'append_stream', ts: started.ts, text: '', chunks: [], stop: {} }), late);
    assert.deepEqual(run(channelId, { op: 'append_stream', ts: root, text: 'x', chunks: [] }), { ok: false, error: 'cant_update_message' });
  });

  test(`${backend}: an ephemeral message is seen by its recipient alone`, () => {
    const { store, run, ok, say } = harness(open());
    const { channelId } = store.open(ADA);
    const root = say(channelId, 'press').message!.ts;
    assert.deepEqual(run(channelId, { op: 'post', text: 'no', ephemeralRecipient: 'UGRACE' }), { ok: false, error: 'user_not_in_channel' });
    const note = ok(channelId, { op: 'post', text: 'only you', threadTs: root, ephemeralRecipient: 'UADA' }).message!;
    const seenBy = (viewerSlackUserId: string) =>
      (store.read({ workspaceId: TEAM, channelId, viewerSlackUserId }) as Extract<WebChatResponse, { ok: true }>)
        .messages!.map(({ text }) => text);
    assert.deepEqual(seenBy('UADA'), ['press', 'only you']);
    assert.deepEqual(seenBy('UGRACE'), ['press']);
    assert.deepEqual(ok(channelId, { op: 'messages', threadTs: root, limit: 10 }).messages!.map(({ text }) => text), ['press']);
    for (const op of [
      { op: 'message', ts: note.ts }, { op: 'update', ts: note.ts, text: 'x' }, { op: 'react', ts: note.ts, name: 'eyes' },
    ] satisfies Op[]) assert.deepEqual(run(channelId, op), { ok: false, error: 'message_not_found' });
  });

  test(`${backend}: reactions add and remove per bot`, () => {
    const { store, run, ok, say } = harness(open());
    const { channelId } = store.open(ADA);
    const ts = say(channelId, 'look').message!.ts;
    ok(channelId, { op: 'react', ts, name: 'eyes' });
    assert.deepEqual(run(channelId, { op: 'react', ts, name: 'eyes' }), { ok: false, error: 'already_reacted' });
    ok(channelId, { op: 'react', ts, name: 'eyes' }, 'UAPPBOT');
    ok(channelId, { op: 'react', ts, name: 'tada' });
    assert.deepEqual(ok(channelId, { op: 'message', ts }).message!.reactions,
      [{ name: 'eyes', users: [BOT, 'UAPPBOT'] }, { name: 'tada', users: [BOT] }]);
    ok(channelId, { op: 'react', ts, name: 'tada', remove: true });
    ok(channelId, { op: 'react', ts, name: 'eyes', remove: true });
    assert.deepEqual(run(channelId, { op: 'react', ts, name: 'eyes', remove: true }), { ok: false, error: 'no_reaction' });
    assert.deepEqual(ok(channelId, { op: 'message', ts }).message!.reactions, [{ name: 'eyes', users: ['UAPPBOT'] }]);
    assert.deepEqual(run(channelId, { op: 'react', ts: '1.000001', name: 'eyes' }), { ok: false, error: 'message_not_found' });
  });

  test(`${backend}: replies page oldest first and top-level messages newest first`, () => {
    const { store, run, ok, say } = harness(open());
    const { channelId } = store.open(ADA);
    const root = say(channelId, 'm0').message!.ts;
    const stamps = [root, ...[1, 2, 3, 4].map((n) => ok(channelId, { op: 'post', text: `m${n}`, threadTs: root }).message!.ts)];
    ok(channelId, { op: 'delete', ts: stamps[2]! });
    const aside = ok(channelId, { op: 'post', text: 'aside' }).message!.ts;

    const texts = (response: WebChatResponse) => (response as Extract<WebChatResponse, { ok: true }>).messages!.map(({ text }) => text);
    const first = ok(channelId, { op: 'messages', threadTs: root, limit: 2 });
    assert.deepEqual(texts(first), ['m0', 'm1']);
    assert.equal(first.nextCursor, stamps[1]);
    const second = ok(channelId, { op: 'messages', threadTs: root, limit: 2, cursor: first.nextCursor! });
    assert.deepEqual({ texts: texts(second), nextCursor: second.nextCursor }, { texts: ['m3', 'm4'], nextCursor: undefined });
    assert.deepEqual(texts(run(channelId, { op: 'messages', threadTs: root, limit: 10, oldest: stamps[1]!, latest: stamps[4]! })), ['m3']);
    assert.deepEqual(
      texts(run(channelId, { op: 'messages', threadTs: root, limit: 10, oldest: stamps[1]!, latest: stamps[4]!, inclusive: true })),
      ['m1', 'm3', 'm4'],
    );
    assert.deepEqual(run(channelId, { op: 'messages', threadTs: stamps[2]!, limit: 10 }), { ok: false, error: 'thread_not_found' });

    const top = ok(channelId, { op: 'messages', limit: 1 });
    assert.deepEqual({ texts: texts(top), nextCursor: top.nextCursor }, { texts: ['aside'], nextCursor: aside });
    const older = ok(channelId, { op: 'messages', limit: 1, cursor: aside });
    assert.deepEqual(
      older.messages!.map(({ text, replyCount, latestReply }) => ({ text, replyCount, latestReply })),
      [{ text: 'm0', replyCount: 3, latestReply: stamps[4] }],
    );
    assert.equal(older.nextCursor, undefined);
  });

  test(`${backend}: a bot's repeated client message id answers its first message, apart from the person's ids`, () => {
    const { store, ok, say } = harness(open());
    const { channelId } = store.open(ADA);
    const root = say(channelId, 'question', 'shared-id').message!;
    const first = ok(channelId, { op: 'post', text: 'answer', threadTs: root.ts, clientMessageId: 'shared-id' });
    assert.notEqual(first.message!.ts, root.ts, 'the person sent the same id, and the bot still posts');
    assert.equal(first.message!.clientMessageId, 'shared-id');
    const repeat = ok(channelId, { op: 'post', text: 'answer, sent again', threadTs: root.ts, clientMessageId: 'shared-id' });
    assert.deepEqual(repeat.message, first.message, 'the repeat answers the message stored first');
    assert.equal(repeat.conversation.revision, first.conversation.revision, 'and writes nothing');
    assert.equal(say(channelId, 'question again', 'shared-id').message!.ts, root.ts, 'the person’s repeat is still the person’s message');
    const other = ok(channelId, { op: 'post', text: 'from the app', clientMessageId: 'shared-id' }, 'UAPPBOT');
    assert.notEqual(other.message!.ts, first.message!.ts, 'another bot’s ids are its own');
    assert.deepEqual(ok(channelId, { op: 'messages', threadTs: root.ts, limit: 10 }).messages!.map(({ text }) => text), ['question', 'answer']);
  });

  test(`${backend}: messages keep their order when the clock gains a digit`, () => {
    const { store, ok, say, clock } = harness(open(), { at: 9_999_999_000 });
    const { channelId } = store.open(ADA);
    const root = say(channelId, 'm0').message!.ts;
    clock.at = 10_000_000_000;
    const stamps = [root, ...['m1', 'm2'].map((text) => ok(channelId, { op: 'post', text, threadTs: root }).message!.ts)];
    clock.at = 9_999_999_000;
    stamps.push(ok(channelId, { op: 'post', text: 'm3', threadTs: root }).message!.ts);
    assert.deepEqual(stamps, [...new Set(stamps)].sort(), 'each ts sorts after the ones before it');
    assert.deepEqual(stamps.map(Number), [...stamps.map(Number)].sort((a, b) => a - b));
    const thread = ok(channelId, { op: 'messages', threadTs: root, limit: 10 }).messages!;
    assert.deepEqual(thread.map(({ text }) => text), ['m0', 'm1', 'm2', 'm3']);
    assert.deepEqual(ok(channelId, { op: 'messages', threadTs: root, limit: 10, oldest: stamps[1]! }).messages!.map(({ text }) => text), ['m2', 'm3']);
    assert.equal(ok(channelId, { op: 'messages', limit: 10 }).messages![0]!.latestReply, stamps[3]);
  });

  test(`${backend}: a trigger opens one modal, once, until it expires`, () => {
    const { store, run, ok, trigger, clock, db } = harness(open());
    const { channelId } = store.open(ADA);
    const other = store.open(GRACE).channelId;
    const expired = { ok: false, error: 'expired_trigger_id' };
    const spent = trigger(channelId);
    assert.ok(spent.startsWith(`${channelId}.trigger.`));
    ok(channelId, { op: 'open_modal', triggerId: spent, view: {} });
    assert.deepEqual(run(channelId, { op: 'open_modal', triggerId: spent, view: {} }), expired, 'a trigger opens once');
    assert.deepEqual(run(channelId, { op: 'open_modal', triggerId: `${channelId}.trigger.${crypto.randomUUID()}`, view: {} }), expired, 'never issued');
    assert.deepEqual(run(channelId, { op: 'open_modal', triggerId: trigger(other), view: {} }), expired, 'issued to another conversation');

    const late = trigger(channelId);
    const kept = trigger(channelId);
    clock.at += WEB_CHAT_TRIGGER_TTL_MS;
    assert.deepEqual(run(channelId, { op: 'open_modal', triggerId: late, view: {} }), expired, 'at its expiry');
    clock.at -= 1;
    ok(channelId, { op: 'open_modal', triggerId: kept, view: {} });
    trigger(channelId);
    assert.equal(rows(db, 'web_chat_triggers', channelId), 1, 'a spent trigger is gone');
    clock.at += WEB_CHAT_TRIGGER_TTL_MS;
    trigger(channelId);
    assert.equal(rows(db, 'web_chat_triggers', channelId), 1, 'issuing drops the expired ones');

    store.retire(TEAM, channelId);
    assert.equal(store.issueTrigger(TEAM, channelId), undefined, 'a retired generation issues none');
  });

  test(`${backend}: a conversation holds one open modal and its status line`, () => {
    const { store, run, ok, trigger } = harness(open());
    const { channelId } = store.open(ADA);
    const opened = ok(channelId, { op: 'open_modal', triggerId: trigger(channelId), view: { title: 'Key' } }).modal!;
    assert.ok(opened.id.startsWith(`${channelId}.view.`));
    assert.deepEqual(run(channelId, { op: 'update_modal', view: {}, viewId: `${channelId}.view.99` }), { ok: false, error: 'not_found' });
    const redrawn = ok(channelId, { op: 'update_modal', view: { title: 'Key', error: true }, viewId: opened.id, hash: opened.hash });
    assert.equal(redrawn.modal!.id, opened.id);
    assert.notEqual(redrawn.modal!.hash, opened.hash);
    assert.deepEqual(redrawn.conversation.openModal, redrawn.modal);
    assert.deepEqual(run(channelId, { op: 'update_modal', view: { title: 'Stale' }, viewId: opened.id, hash: opened.hash }),
      { ok: false, error: 'hash_conflict' }, 'a hash from before the last redraw');
    assert.deepEqual(store.open(ADA).openModal, redrawn.modal, 'a refused redraw changes nothing');
    assert.equal(ok(channelId, { op: 'update_modal', view: { title: 'Key' }, viewId: opened.id }).modal!.id, opened.id, 'no hash, no check');

    assert.deepEqual(ok(channelId, { op: 'set_status', status: { status: 'Reading' } }).conversation.statusLine, { status: 'Reading' });
    assert.equal(ok(channelId, { op: 'set_status', status: null }).conversation.statusLine, undefined);
    assert.equal(store.open(ADA).statusLine, undefined);
  });

  test(`${backend}: the purge deletes only the purged conversation's rows`, () => {
    const { store, ok, say, trigger, db } = harness(open());
    const kept = store.open(GRACE);
    const first = store.open(ADA);
    for (const { channelId } of [kept, first]) {
      const root = say(channelId, 'hello').message!.ts;
      ok(channelId, { op: 'post', text: 'hi', threadTs: root });
      trigger(channelId);
    }
    const next = store.restart(TEAM, first.channelId)!;
    say(next.channelId, 'again');
    const web = STATE_STORE_CONVERSATION_PURGES.filter(({ tables }) => tables.some((table) => table.startsWith('web_chat_')));
    assert.deepEqual(web.flatMap(({ tables }) => tables).sort(), WEB_TABLES);

    assert.deepEqual(purgeSettledConversation(db, web, { workspaceId: 'T2', channelId: first.channelId }), { outcome: 'purged', rows: 0 });
    assert.deepEqual(purgeSettledConversation(db, web, { workspaceId: TEAM, channelId: first.channelId }), { outcome: 'purged', rows: 5 });
    assert.deepEqual(purgeSettledConversation(db, web, { workspaceId: TEAM, channelId: first.channelId }), { outcome: 'purged', rows: 0 });
    for (const table of WEB_TABLES) assert.equal(rows(db, table, first.channelId), 0, table);
    assert.equal(rows(db, 'web_chat_triggers', kept.channelId), 1, 'another conversation keeps its trigger');
    assert.deepEqual(store.tombstones(TEAM), []);
    assert.deepEqual(
      [kept, next].map(({ channelId }) => [rows(db, 'web_chat_conversations', channelId), rows(db, 'web_chat_messages', channelId)]),
      [[1, 2], [1, 1]],
    );
    assert.equal(store.open(ADA).channelId, next.channelId);
  });
}

test('Node SQLite and Durable Object SQLite answer one conversation alike', () => {
  const transcripts = backends.map(([, open]) => {
    const { store, run, say, trigger } = harness(open());
    const first = store.open(ADA);
    const names = new Map<string, string>();
    const named = (id: string) => names.get(id) ?? names.set(id, `name_${names.size}`).get(id)!;
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value, (_key, item: unknown) =>
      typeof item === 'string' ? item.replace(/Dweb_[a-z2-7]{16}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, named) : item)) as unknown;
    const root = say(first.channelId, 'question').message!.ts;
    const steps: unknown[] = [
      first,
      run(first.channelId, { op: 'post', text: 'answer', threadTs: root, blocks: [{ type: 'section' }], stream: [{ type: 'markdown_text', text: 'answer' }] }),
      run(first.channelId, { op: 'post', text: 'only you', ephemeralRecipient: 'UADA' }),
      run(first.channelId, { op: 'react', ts: root, name: 'eyes' }),
      run(first.channelId, { op: 'set_status', status: { status: 'Thinking', loading_messages: ['a', 'b'] } }),
      run(first.channelId, { op: 'open_modal', triggerId: trigger(first.channelId), view: { type: 'modal', blocks: [] } }),
      run(first.channelId, { op: 'messages', threadTs: root, limit: 1 }),
      run(first.channelId, { op: 'messages', limit: 5 }),
      run(first.channelId, { op: 'delete', ts: root }),
      store.read({ workspaceId: TEAM, channelId: first.channelId, viewerSlackUserId: 'UADA' }),
      store.restart(TEAM, first.channelId),
      run(first.channelId, { op: 'describe' }),
      store.tombstones(TEAM),
    ];
    return steps.map(plain);
  });
  assert.deepEqual(transcripts[0], transcripts[1]);
  assert.equal(transcripts[0]!.length, 13);
});

test("Node's store port reads and writes the state database the other stores use", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-web-chat-'));
  const before = process.env.SLACK_STATE_DB_PATH;
  process.env.SLACK_STATE_DB_PATH = join(dir, 'state.db');
  try {
    const db = openStateDb(process.env.SLACK_STATE_DB_PATH);
    const { channelId } = new WebChatStoreLogic(db).open(ADA);
    db.close();
    const store = getWebChatStore();
    assert.equal(resolveStores().webChat, store);
    const posted = await store.execute({ workspaceId: TEAM, channelId, botUserId: BOT, op: 'post', text: 'hello' });
    assert.equal(posted.ok && posted.message?.text, 'hello');
    assert.deepEqual(await store.execute({ workspaceId: TEAM, channelId: 'Dweb_aaaaaaaaaaaaaaaa', op: 'describe' }), REFUSED);
  } finally {
    closeNodeStateStores();
    if (before === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
