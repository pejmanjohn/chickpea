import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeNodeStateStores, getWebChatStore, resolveStores } from '../src/config/state-backend.ts';

import { isWebConversationId } from '../src/slack/web-conversation-id.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { StateDb } from '../src/state/state-db.ts';
import { retireWebConversationsOf, webConversationIsLive, webConversationIsRetired } from '../src/web-chat/retire.ts';
import { WEB_CHAT_RESERVATION_TTL_MS, WEB_CHAT_TRIGGER_TTL_MS, WEB_SEND_JUDGING_MS, WebChatStoreLogic } from '../src/web-chat/store.ts';
import type { WebChatAuthority, WebChatRequest, WebChatResponse, WebRetirementResponse, WebTurnStop } from '../src/web-chat/types.ts';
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

/** A store at this build's own level, on either backend. */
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

/** The rows the chat rule's authority is read from, as the identity and config stores keep them in the same database. */
function authorityTables(db: StateDb): StateDb {
  for (const statement of [
    'CREATE TABLE identity_memberships (membership_id TEXT PRIMARY KEY, organization_id TEXT, role TEXT, status TEXT)',
    'CREATE TABLE identity_membership_access_overlays (membership_id TEXT PRIMARY KEY, organization_id TEXT, access_status TEXT)',
    'CREATE TABLE identity_slack_bindings (slack_team_id TEXT, slack_user_id TEXT, membership_id TEXT)',
    'CREATE TABLE config_agents (id TEXT PRIMARY KEY, revision INTEGER)',
    'CREATE TABLE config_agent_channel_grants (workspace_id TEXT, agent_id TEXT, channel_id TEXT, status TEXT, revision INTEGER)',
    "INSERT INTO identity_memberships VALUES ('mem_ada', 'org', 'owner', 'active')",
    "INSERT INTO identity_membership_access_overlays VALUES ('mem_ada', 'org', 'active')",
    "INSERT INTO identity_slack_bindings VALUES ('T1', 'UADA', 'mem_ada')",
    "INSERT INTO config_agents VALUES ('agent_planner', 3)",
    "INSERT INTO config_agent_channel_grants VALUES ('T1', 'agent_planner', 'C1', 'active', 1)",
  ]) db.exec(statement);
  return db;
}

/** Change sets waiting in a web conversation, as the management store keeps them in the same database. */
function changeSets(db: StateDb, channelId: string, ...proposalIds: string[]) {
  db.exec('CREATE TABLE management_change_set_proposals (proposal_id TEXT PRIMARY KEY, actor_membership_id TEXT, approval_scope_key TEXT, status TEXT, updated_at INTEGER)');
  for (const id of proposalIds) {
    db.run("INSERT INTO management_change_set_proposals VALUES (?, 'mem_ada', ?, 'pending', 1)", id, `slack:${TEAM}:${channelId}:dm:agent:agent_planner`);
  }
  return {
    set: (id: string, status: string) => { db.run('UPDATE management_change_set_proposals SET status = ? WHERE proposal_id = ?', status, id); },
    status: (id: string) => db.get('SELECT status FROM management_change_set_proposals WHERE proposal_id = ?', id)?.status,
  };
}

function rows(db: StateDb, table: string, channelId: string): number {
  return Number(db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE channel_id = ?`, channelId)!.n);
}

for (const [backend, open] of backends) {
  test(`${backend}: the chat routes read what one viewer sees, by page and by revision, and learn once that the Agent changed`, () => {
    const { store, ok, say, db } = harness(authorityTables(open()));
    const { channelId } = store.open(ADA);
    const read = (extra: { since?: number; before?: string; limit?: number } = {}) => {
      const answer = store.panel({ op: 'read', workspaceId: TEAM, channelId, viewerSlackUserId: 'UADA', limit: 2, ...extra });
      assert.ok(answer.ok && answer.op === 'read', JSON.stringify(answer));
      return { ...answer, texts: answer.messages.map(({ text }) => text) };
    };
    say(channelId, 'one');
    const two = ok(channelId, { op: 'post', text: 'two' }).message!;
    ok(channelId, { op: 'post', text: 'for Ada only', ephemeralRecipient: 'UADA' });
    const start = read({ limit: 5 });
    assert.deepEqual([start.texts, start.older, start.agentChanged], [['one', 'two', 'for Ada only'], undefined, false]);
    const { texts: _texts, ...shown } = start;
    assert.deepEqual(
      store.panel({ op: 'read', workspaceId: TEAM, channelId, viewerSlackUserId: 'UGRACE', limit: 5 }),
      { ...shown, messages: start.messages.slice(0, 2) },
      'another viewer is shown no message sent to Ada alone',
    );

    const latest = read();
    assert.deepEqual([latest.texts, latest.older], [['two', 'for Ada only'], two.ts]);
    const older = read({ before: latest.older! });
    assert.deepEqual([older.texts, older.older], [['one'], undefined]);

    ok(channelId, { op: 'delete', ts: two.ts });
    const since = read({ since: start.conversation.revision });
    assert.deepEqual(since.messages.map(({ ts, deletedAt }) => [ts, deletedAt !== undefined]), [[two.ts, true]]);
    assert.deepEqual(read({ limit: 5 }).texts, ['one', 'for Ada only'], 'a page holds no deleted message');

    assert.equal(since.agentChanged, false);
    db.run('UPDATE config_agents SET revision = 4');
    const changed = read({ since: since.conversation.revision });
    assert.deepEqual([changed.agentChanged, changed.conversation.revision, changed.texts], [true, since.conversation.revision + 1, []]);
    assert.equal(read({ since: changed.conversation.revision }).agentChanged, false);
    assert.equal(read({ since: start.conversation.revision }).agentChanged, true);
    assert.equal(read().agentChanged, false, 'a first read has nothing to compare');

    assert.deepEqual(
      store.panel({ op: 'read', workspaceId: TEAM, channelId: 'Dweb_aaaaaaaaaaaaaaaa', viewerSlackUserId: 'UADA', limit: 2 }),
      { ok: false, error: 'conversation_replaced' },
    );
  });

  test(`${backend}: a read by revision holds a page of changes at most; more than that is the latest page and what was deleted`, () => {
    const { store, ok } = harness(open());
    const { channelId } = store.open(ADA);
    const read = (since: number) => {
      const answer = store.panel({ op: 'read', workspaceId: TEAM, channelId, viewerSlackUserId: 'UADA', limit: 3, since });
      assert.ok(answer.ok && answer.op === 'read', JSON.stringify(answer));
      return answer;
    };
    const posted = ['one', 'two', 'three', 'four', 'five'].map((text) => ok(channelId, { op: 'post', text }).message!);
    ok(channelId, { op: 'delete', ts: posted[0]!.ts });

    const delta = read(3);
    assert.deepEqual([delta.messages.map(({ text }) => text), delta.resync, delta.older], [['', 'four', 'five'], undefined, undefined]);
    const resync = read(0);
    assert.deepEqual(
      [resync.messages.map(({ text, deletedAt }) => deletedAt === undefined ? text : 'deleted'), resync.resync, resync.older],
      [['deleted', 'three', 'four', 'five'], true, posted[2]!.ts],
    );
  });

  test(`${backend}: a message is read as its viewer sees it, and one touched counts as changed`, () => {
    const { store, ok } = harness(open());
    const { channelId } = store.open(ADA);
    const mine = ok(channelId, { op: 'post', text: 'for Ada only', ephemeralRecipient: 'UADA' }).message!;
    const message = (viewerSlackUserId: string, extra: { ts?: string; touch?: true } = {}) => {
      const answer = store.panel({ op: 'message', workspaceId: TEAM, channelId, viewerSlackUserId, ts: mine.ts, ...extra });
      assert.ok(answer.ok && answer.op === 'message', JSON.stringify(answer));
      return answer;
    };
    assert.deepEqual(message('UADA').message, mine);
    assert.equal(message('UGRACE').message, undefined, 'nobody else sees it');
    assert.equal(message('UADA', { ts: '1.000001' }).message, undefined);

    const touched = message('UADA', { touch: true });
    assert.deepEqual(
      [touched.conversation.revision, touched.message],
      [mine.revision + 1, { ...mine, revision: mine.revision + 1 }],
    );
    const since = store.panel({ op: 'read', workspaceId: TEAM, channelId, viewerSlackUserId: 'UADA', limit: 5, since: mine.revision });
    assert.ok(since.ok && since.op === 'read');
    assert.deepEqual(since.messages.map(({ ts }) => ts), [mine.ts], 'the next read by revision holds it');
    assert.equal(message('UGRACE', { touch: true }).conversation.revision, mine.revision + 1, 'a message the viewer does not see is not touched');
    const gone = ok(channelId, { op: 'post', text: 'gone' }).message!;
    ok(channelId, { op: 'delete', ts: gone.ts });
    assert.equal(message('UADA', { ts: gone.ts }).message, undefined, 'a deleted message is none');
  });

  test(`${backend}: a key is reserved for one request on any action, answers only that request again, and is forgotten after its day`, () => {
    const { store, clock } = harness(open());
    const answer = (extra: object = {}) => store.panel({
      op: 'answer', person: ADA, action: 'press', key: 'k1', fingerprint: 'f1', owner: 'first', ...extra,
    } as Parameters<typeof store.panel>[0]);
    const state = (extra: object = {}) => {
      const { ok: _ok, op: _op, ...rest } = answer(extra) as { ok: true; op: 'answer' };
      return rest;
    };
    assert.deepEqual(state(), { state: 'reserved' });
    assert.deepEqual(state({ owner: 'second' }), { state: 'pending' }, 'a second request with the key waits for the first');
    assert.deepEqual(state({ fingerprint: 'f2' }), { state: 'mismatch' }, 'the key names one request');
    assert.deepEqual(state({ fingerprint: 'f2', answer: '{"revision":9}' }), { state: 'mismatch' }, 'another request keeps no answer under it');
    for (const action of ['stop', 'new']) {
      assert.deepEqual(state({ action, fingerprint: `f-${action}`, owner: 'other' }), { state: 'mismatch' }, `the key is not ${action}'s too`);
    }
    for (const other of [{ key: 'k2' }, { person: GRACE }, { person: { ...ADA, agentId: 'agent_other' } }]) {
      assert.deepEqual(state(other), { state: 'reserved' }, JSON.stringify(other));
    }

    assert.deepEqual(state({ release: true }), { state: 'reserved' }, 'a refused action gives its key back');
    assert.deepEqual(state({ owner: 'second' }), { state: 'reserved' }, 'and the next request decides again');
    assert.deepEqual(state({ owner: 'second', answer: '{"revision":1}' }), { state: 'answered', answer: '{"revision":1}' });
    assert.deepEqual(state({ owner: 'second', answer: '{"revision":2}' }), { state: 'answered', answer: '{"revision":1}' }, 'the first answer stays');
    assert.deepEqual(state({ owner: 'second', release: true }), { state: 'answered', answer: '{"revision":1}' }, 'an answer is not released');
    assert.deepEqual(state({ fingerprint: 'f2' }), { state: 'mismatch' });

    clock.at += 24 * 60 * 60_000 + 1;
    assert.deepEqual(state(), { state: 'reserved' }, 'an answer past its day is not read again');

    assert.deepEqual(state({ key: 'k9' }), { state: 'reserved' });
    clock.at += 60_001;
    assert.deepEqual(state({ key: 'k9' }), { state: 'reserved' }, 'a reservation that never answered is given up');
  });

  test(`${backend}: only the request that holds a reservation gives it back or answers under it`, () => {
    const { store, clock } = harness(open());
    const state = (owner: string, extra: object = {}) => {
      const { ok: _ok, op: _op, ...rest } = store.panel({
        op: 'answer', person: ADA, action: 'press', key: 'k1', fingerprint: 'f1', owner, ...extra,
      }) as { ok: true; op: 'answer' };
      return rest;
    };
    assert.deepEqual(state('early'), { state: 'reserved' });
    clock.at += 60_001;
    assert.deepEqual(state('late'), { state: 'reserved' }, 'a reservation that ran out goes to the next identical request');

    assert.deepEqual(state('early', { release: true }), { state: 'pending' }, 'the earlier request releases nothing');
    assert.deepEqual(state('third'), { state: 'pending' }, 'so the key is still held');
    assert.deepEqual(state('early', { answer: '{"by":"early"}' }), { state: 'pending' }, 'and it answers nothing');
    assert.deepEqual(state('late', { answer: '{"by":"late"}' }), { state: 'answered', answer: '{"by":"late"}' });
    assert.deepEqual(state('early', { answer: '{"by":"early"}' }), { state: 'answered', answer: '{"by":"late"}' });
  });

  test(`${backend}: a Stop binds its reservation to the turn it stopped, once, and the key is kept a day from its first reservation`, () => {
    const { store, clock, ok } = harness(open());
    const { channelId } = store.open(ADA);
    ok(channelId, { op: 'post', text: 'A long answer' });
    const state = (owner: string, extra: object = {}) => {
      const { ok: _ok, op: _op, ...rest } = store.panel({
        op: 'answer', person: ADA, action: 'stop', key: 'k1', fingerprint: 'f1', owner, ...extra,
      }) as { ok: true; op: 'answer' };
      return rest;
    };
    const asked: string[] = [];
    const stop = (owner: string, key = 'k1') => {
      const { decision: _decision, ...rest } = store.retirement({
        op: 'stop', workspaceId: TEAM, channelId, membershipId: ADA.membershipId, threadKey: `${TEAM}:${channelId}:dm`,
        reservation: { key, fingerprint: 'f1', owner },
      }, () => {
        asked.push(owner);
        return { outcome: 'stopped', stop: { headId: `turn-${asked.length}`, created: true } } as ReturnType<WebTurnStop>;
      }) as Extract<WebRetirementResponse, { op: 'stop' }>;
      return rest;
    };
    assert.deepEqual(state('first'), { state: 'reserved' });
    assert.deepEqual(stop('second'), { op: 'stop' }, 'a request that does not hold the key stops nothing');
    assert.deepEqual(stop('first'), { op: 'stop', target: 'turn-1' });
    assert.deepEqual(stop('first'), { op: 'stop', target: 'turn-1' }, 'asked again, it stops nothing more');
    state('first', { release: true });
    assert.deepEqual(state('second'), { state: 'reserved', target: 'turn-1' }, 'handed back, with what the first was bound to');
    assert.deepEqual(stop('second'), { op: 'stop', target: 'turn-1' }, 'and a repeat stops no other turn');
    assert.deepEqual(asked, ['first']);
    assert.deepEqual(state('third'), { state: 'pending' });

    clock.at += 24 * 60 * 60_000 - 1_000;
    assert.deepEqual(state('third'), { state: 'reserved', target: 'turn-1' }, 'run out, the same');
    assert.deepEqual(state('second', { release: true }), { state: 'pending' }, 'the request it was taken from hands nothing back');
    assert.deepEqual(state('third', { answer: '{}' }), { state: 'answered', answer: '{}' });
    clock.at += 1_001;
    assert.deepEqual(state('fourth', { fingerprint: 'f2' }), { state: 'reserved' }, 'forgotten a day after its first reservation, whoever held it since');

    assert.deepEqual(state('fifth', { key: 'k2' }), { state: 'reserved' });
    const none = store.retirement({
      op: 'stop', workspaceId: TEAM, channelId, membershipId: ADA.membershipId, threadKey: `${TEAM}:${channelId}:dm`,
      reservation: { key: 'k2', fingerprint: 'f1', owner: 'fifth' },
    }, () => ({ outcome: 'enqueue', undelivered: false }));
    assert.deepEqual(none, { op: 'stop', decision: { outcome: 'enqueue', undelivered: false }, target: 'none' }, 'a thread with no turn binds the key to none');
    assert.deepEqual(stop('fifth', 'k2'), { op: 'stop', target: 'none' });
    assert.deepEqual(asked, ['first'], 'so its repeat stops no turn that starts later');
  });

  test(`${backend}: an Agent's deletion and a member's removal drop their first answers; New chat keeps its own`, () => {
    const db = open();
    const { store } = harness(db);
    const keep = (person: typeof ADA, key: string) => {
      const request = { op: 'answer' as const, person, action: 'new' as const, key, fingerprint: 'f', owner: 'request' };
      store.panel(request);
      store.panel({ ...request, answer: '{}' });
    };
    const kept = () => db.all('SELECT membership_id, agent_id FROM web_chat_answers ORDER BY membership_id, agent_id')
      .map((row) => `${String(row.membership_id)}:${String(row.agent_id)}`);
    const other = { ...ADA, agentId: 'agent_other' };
    for (const person of [ADA, GRACE, other]) {
      store.open(person);
      keep(person, 'k1');
    }
    store.restart(TEAM, store.open(ADA).channelId);
    assert.equal(kept().length, 3, 'New chat keeps the answer its retry reads');

    db.transaction(() => retireWebConversationsOf(db, { agentId: 'agent_other' }, 5));
    assert.deepEqual(kept(), ['mem_ada:agent_planner', 'mem_grace:agent_planner']);
    db.transaction(() => retireWebConversationsOf(db, { membershipId: 'mem_ada' }, 6));
    assert.deepEqual(kept(), ['mem_grace:agent_planner']);
  });

  test(`${backend}: a store below the level a web turn needs serves no chat route`, () => {
    const db = open();
    const { channelId } = new WebChatStoreLogic(db, Date.now, 1).open(ADA);
    const store = new WebChatStoreLogic(db, Date.now, 0);
    for (const request of [
      { op: 'open', person: ADA },
      { op: 'read', workspaceId: TEAM, channelId, viewerSlackUserId: 'UADA', limit: 5 },
      { op: 'answer', person: ADA, action: 'new', key: 'k1', fingerprint: 'f1', owner: 'request' },
    ] as const) {
      assert.deepEqual(store.panel(request), { ok: false, error: 'unsupported' }, request.op);
    }
  });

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
      { op: 'close_modal', viewId: 'Vother' },
      { op: 'open_modal', view: {}, triggerId: `${channelId}.trigger.never-issued` },
      { op: 'push_modal', view: {}, triggerId: `${channelId}.trigger.never-issued` },
      { op: 'issue_trigger' },
      { op: 'post', text: 'reply', threadTs: root, clientMessageId: 'retry-1' },
    ];
    for (const op of refusals) run(channelId, op);
    const { id: viewId, hash } = store.open(ADA).openModal!;
    const claim = ok(channelId, { op: 'claim_modal', viewId, hash }).modal!.claim!.id;
    ok(channelId, { op: 'release_modal', viewId, claim });
    assert.equal(revision(), settled, 'a claim and its release are no write a reader sees');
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

    const pushed = ok(channelId, { op: 'push_modal', triggerId: ok(channelId, { op: 'issue_trigger' }).triggerId!, view: { title: 'Confirm' } }).modal!;
    assert.notEqual(pushed.id, opened.id, 'a pushed view takes the open modal\'s place under its own id');
    assert.deepEqual(store.open(ADA).openModal, pushed);
    assert.deepEqual(run(channelId, { op: 'close_modal', viewId: opened.id }), { ok: false, error: 'not_found' }, 'the view under it is gone');
    assert.deepEqual(run(channelId, { op: 'close_modal', viewId: pushed.id, hash: opened.hash }), { ok: false, error: 'hash_conflict' });
    assert.deepEqual(store.open(ADA).openModal, pushed, 'a refused close closes nothing');
    const closed = ok(channelId, { op: 'close_modal', viewId: pushed.id, hash: pushed.hash }).conversation;
    assert.deepEqual([closed.openModal, closed.revision], [undefined, Number(pushed.hash) + 1], 'a close is a write the next read learns of');
    assert.deepEqual(run(channelId, { op: 'push_modal', triggerId: trigger(channelId), view: {} }), { ok: false, error: 'not_found' }, 'no modal to push onto');
    const again = ok(channelId, { op: 'open_modal', triggerId: trigger(channelId), view: { title: 'Key' } }).modal!;
    assert.equal(Number(again.hash) > Number(pushed.hash), true, 'a modal opened again has a later revision');
    assert.notEqual(again.id, opened.id);

    assert.deepEqual(ok(channelId, { op: 'set_status', status: { status: 'Reading' } }).conversation.statusLine, { status: 'Reading' });
    assert.equal(ok(channelId, { op: 'set_status', status: null }).conversation.statusLine, undefined);
    assert.equal(store.open(ADA).statusLine, undefined);
  });

  // Defect caught: a submit that read the modal open reached its handler after a dismiss or another submit had taken it.
  test(`${backend}: one submit claims the open modal as drawn, and only its claim settles it`, () => {
    const { store, run, ok, trigger, clock } = harness(open());
    const { channelId } = store.open(ADA);
    const view = { title: 'Key' };
    const opened = ok(channelId, { op: 'open_modal', triggerId: trigger(channelId), view }).modal!;
    const at = { viewId: opened.id, hash: opened.hash };
    const claimed = { ok: false, error: 'modal_claimed' };
    const gone = { ok: false, error: 'not_found' };

    assert.deepEqual(run(channelId, { op: 'claim_modal', viewId: opened.id, hash: '0' }), { ok: false, error: 'hash_conflict' }, 'not as it was drawn');
    assert.deepEqual(run(channelId, { op: 'claim_modal', viewId: 'Vother', hash: opened.hash }), gone);
    const first = ok(channelId, { op: 'claim_modal', ...at });
    const claim = first.modal!.claim!.id;
    assert.ok(first.triggerId?.startsWith(`${channelId}.trigger.`), 'the claim carries the submit\'s trigger');
    assert.deepEqual(run(channelId, { op: 'claim_modal', ...at }), claimed, 'a second submit');
    assert.deepEqual(run(channelId, { op: 'close_modal', ...at }), claimed, 'a dismiss');
    assert.deepEqual(run(channelId, { op: 'close_modal', ...at, claim: 'another' }), gone, 'a claim that is not the holder\'s');
    assert.deepEqual(run(channelId, { op: 'push_modal', triggerId: trigger(channelId), view, claim: 'another' }), gone);
    assert.deepEqual(store.open(ADA).openModal, { ...opened, claim: first.modal!.claim }, 'every refusal leaves the modal held');

    ok(channelId, { op: 'release_modal', viewId: opened.id, claim });
    assert.deepEqual(store.open(ADA).openModal, opened, 'a released modal is as it was opened');
    assert.deepEqual(run(channelId, { op: 'close_modal', ...at, claim }), gone, 'a released claim settles nothing');

    const late = ok(channelId, { op: 'claim_modal', ...at }).modal!.claim!;
    clock.at += WEB_CHAT_RESERVATION_TTL_MS;
    const next = ok(channelId, { op: 'claim_modal', ...at }).modal!.claim!;
    assert.notEqual(next.id, late.id, 'a claim its holder left is taken once it lapses');
    assert.deepEqual(run(channelId, { op: 'close_modal', ...at, claim: late.id }), gone, 'and the first holder closes nothing');

    const redrawn = ok(channelId, { op: 'update_modal', viewId: opened.id, view }).modal!;
    assert.equal(redrawn.claim, undefined, 'a redraw is a new drawing, which no submit holds');
    assert.deepEqual(run(channelId, { op: 'close_modal', viewId: opened.id, claim: next.id }), gone);
    const held = ok(channelId, { op: 'claim_modal', viewId: redrawn.id, hash: redrawn.hash }).modal!.claim!.id;
    assert.equal(ok(channelId, { op: 'close_modal', viewId: redrawn.id, hash: redrawn.hash, claim: held }).conversation.openModal, undefined);

    const again = ok(channelId, { op: 'open_modal', triggerId: trigger(channelId), view }).modal!;
    ok(channelId, { op: 'claim_modal', viewId: again.id, hash: again.hash });
    assert.equal(store.retire(TEAM, channelId), true);
    assert.deepEqual(run(channelId, { op: 'claim_modal', viewId: again.id, hash: again.hash }), REFUSED, 'New chat leaves nothing to claim');
  });

  test(`${backend}: retiring a generation deletes its conversation in the caller's transaction and keeps its tombstone`, () => {
    const { store, ok, say, trigger, db } = harness(open());
    const kept = store.open(GRACE);
    const first = store.open(ADA);
    const other = store.open({ ...ADA, agentId: 'agent_other' });
    for (const { channelId } of [kept, first, other]) {
      const root = say(channelId, 'hello').message!.ts;
      ok(channelId, { op: 'post', text: 'hi', threadTs: root });
      ok(channelId, { op: 'set_status', status: { status: 'Thinking' } });
      ok(channelId, { op: 'open_modal', triggerId: trigger(channelId), view: { type: 'modal', blocks: [] } });
      trigger(channelId);
    }
    const content = (channelId: string) => [
      rows(db, 'web_chat_messages', channelId), rows(db, 'web_chat_triggers', channelId), rows(db, 'web_chat_tombstones', channelId),
      ...Object.values(db.get(
        'SELECT retired_at IS NOT NULL AS retired, open_modal_json IS NOT NULL AS modal, status_line_json IS NOT NULL AS status FROM web_chat_conversations WHERE channel_id = ?',
        channelId,
      )!).map(Number),
    ];
    const LIVE = [2, 1, 0, 0, 1, 1];
    const RETIRED = [0, 0, 1, 1, 0, 0];

    assert.throws(() => db.transaction(() => {
      assert.equal(retireWebConversationsOf(db, { membershipId: ADA.membershipId }, 5), 2);
      assert.deepEqual(content(first.channelId), RETIRED);
      throw new Error('the removal failed');
    }), /the removal failed/);
    assert.deepEqual([first, other, kept].map(({ channelId }) => content(channelId)), [LIVE, LIVE, LIVE], 'rolled back with its caller');

    const next = store.restart(TEAM, first.channelId, 'UADA2')!;
    assert.deepEqual({ generation: next.generation, slackUserId: next.slackUserId }, { generation: 2, slackUserId: 'UADA2' },
      'the next generation is the Slack user the person is linked to now');
    assert.deepEqual([first, other, kept].map(({ channelId }) => content(channelId)), [RETIRED, LIVE, LIVE]);
    say(next.channelId, 'again');
    assert.equal(db.transaction(() => retireWebConversationsOf(db, { agentId: 'agent_other' }, 6)), 1);
    assert.equal(db.transaction(() => retireWebConversationsOf(db, { agentId: 'agent_other' }, 7)), 0, 'a retired generation is not retired again');
    assert.deepEqual([other, kept].map(({ channelId }) => content(channelId)), [RETIRED, LIVE]);
    assert.equal(db.transaction(() => retireWebConversationsOf(db, { membershipId: ADA.membershipId }, 8)), 1);
    assert.deepEqual([next, kept].map(({ channelId }) => content(channelId)), [RETIRED, LIVE]);
    assert.deepEqual(store.tombstones(TEAM).sort(), [first.channelId, other.channelId, next.channelId].sort(), 'tombstones are kept');
    assert.deepEqual(
      [first, other, next].map(({ channelId }) => [webConversationIsRetired(db, TEAM, channelId), webConversationIsLive(db, TEAM, channelId)]),
      [[true, false], [true, false], [true, false]],
    );
    assert.deepEqual([webConversationIsRetired(db, TEAM, kept.channelId), webConversationIsLive(db, TEAM, kept.channelId)], [false, true]);
    assert.deepEqual([webConversationIsRetired(db, 'T2', first.channelId), webConversationIsLive(db, 'T2', kept.channelId)], [false, false]);
  });

  test(`${backend}: a database that holds no web conversations retires none and has no live or retired one`, () => {
    const db = open();
    assert.equal(retireWebConversationsOf(db, { agentId: 'agent_planner' }, 1), 0);
    assert.deepEqual([webConversationIsRetired(db, TEAM, 'Dweb_aaaaaaaaaaaaaaaa'), webConversationIsLive(db, TEAM, 'Dweb_aaaaaaaaaaaaaaaa')], [false, false]);
  });

  test(`${backend}: admission compares the authority the chat rule read, for a send and for any other turn`, () => {
    const { store, db } = harness(authorityTables(open()));
    const { channelId } = store.open(ADA);
    const admitted: string[] = [];
    const admit = (
      ts: string,
      extra: { send?: { clientMessageId: string; text: string }; authority?: WebChatAuthority; root?: string; userId?: string } = {},
    ) =>
      store.admitTurn({
        kind: 'admit',
        authority: extra.authority ?? store.authority(ADA),
        ...(extra.send ? { send: extra.send } : {}),
        admission: { turnJob: { turn: { workspaceId: TEAM, channelId, userId: extra.userId ?? 'UADA', messageTs: ts, threadTs: extra.root ?? ts } } },
      }, () => (admitted.push(ts), { claimed: true }));
    const refusal = (response: ReturnType<typeof admit>) => response.ok ? 'admitted' : response.error;
    const prepared = store.admitTurn({ kind: 'prepare', workspaceId: TEAM, channelId, person: ADA, clientMessageId: 'm1', text: 'hello' }, () => ({ claimed: true }));
    assert.ok(prepared.ok && prepared.kind === 'prepared' && !prepared.earlier);
    const root = prepared.ts;
    assert.equal(rows(db, 'web_chat_messages', channelId), 0, 'preparing writes nothing');

    const sent = admit(root, { send: { clientMessageId: 'm1', text: 'hello' } });
    assert.deepEqual([sent.ok && sent.kind === 'admitted' && sent.stored, rows(db, 'web_chat_messages', channelId)], [true, 1]);
    const again = admit(root, { send: { clientMessageId: 'm1', text: 'hello' } });
    assert.deepEqual(
      [again.ok && again.kind === 'admitted' && again.stored, again.ok && again.kind === 'admitted' && again.result.claimed,
        rows(db, 'web_chat_messages', channelId), admitted.length],
      [true, false, 1, 1], 'an admitted send is stored once and admitted once: its repeat is not handed to admission');
    assert.equal(refusal(admit('1900000000.000001', { send: { clientMessageId: 'm1', text: 'hello' }, root })), 'ts_conflict');
    assert.equal(refusal(admit(root, { send: { clientMessageId: 'm1', text: 'other words' } })), 'duplicate_message');
    assert.equal(refusal(admit('1900000000.000002', { send: { clientMessageId: 'has space', text: 'x' }, root })), 'invalid_message');
    assert.equal(refusal(admit('1700000000.000001', { send: { clientMessageId: 'm2', text: 'early' }, root })), 'ts_conflict');
    for (const clientMessageId of ['', 'a:b', 'x'.repeat(129)]) {
      assert.deepEqual(store.admitTurn({ kind: 'prepare', workspaceId: TEAM, channelId, person: ADA, clientMessageId, text: 'x' }, () => ({ claimed: true })),
        { ok: false, error: 'invalid_message' });
      assert.deepEqual(store.appendPersonMessage({ workspaceId: TEAM, channelId, clientMessageId, text: 'x' }), { ok: false, error: 'invalid_arguments' });
    }
    assert.equal(refusal(admit('1900000000.000003', { root })), 'admitted', 'a press, a wake or a follow-up');
    assert.equal(refusal(admit('1900000000.000004', { root, userId: 'UGRACE' })), 'conversation_replaced', 'only the conversation\'s person');
    assert.equal(admitted.length, 2);

    const read = store.authority(ADA);
    const changes: ReadonlyArray<[string, string, string]> = [
      ['a demotion', "UPDATE identity_memberships SET role = 'member'", "UPDATE identity_memberships SET role = 'owner'"],
      ['a removal', "UPDATE identity_memberships SET status = 'removed'", "UPDATE identity_memberships SET status = 'active'"],
      ['a suspension', "UPDATE identity_membership_access_overlays SET access_status = 'suspended'", "UPDATE identity_membership_access_overlays SET access_status = 'active'"],
      ['a changed Slack link', "UPDATE identity_slack_bindings SET membership_id = 'mem_other'", "UPDATE identity_slack_bindings SET membership_id = 'mem_ada'"],
      ['an Agent edit', 'UPDATE config_agents SET revision = revision + 1', 'UPDATE config_agents SET revision = revision - 1'],
      ['a Channel grant', "UPDATE config_agent_channel_grants SET status = 'removed'", "UPDATE config_agent_channel_grants SET status = 'active'"],
    ];
    for (const [label, change, undo] of changes) {
      db.run(change);
      for (const send of [undefined, { clientMessageId: 'm9', text: 'late' }]) {
        assert.equal(refusal(admit('1900000000.000009', { authority: read, root, ...(send ? { send } : {}) })), 'authority_changed', label);
      }
      assert.deepEqual(store.execute({ op: 'describe', workspaceId: TEAM, channelId, authority: read }), { ok: false, error: 'authority_changed' }, label);
      assert.deepEqual(store.execute({
        op: 'upload', workspaceId: TEAM, channelId, authority: read, viewerSlackUserId: ADA.slackUserId,
        name: 'note.txt', chunks: ['QQ=='], uploadId: 'a'.repeat(32),
      }), { ok: false, error: 'authority_changed' }, label);
      db.run(undo);
      assert.equal(store.execute({ op: 'describe', workspaceId: TEAM, channelId, authority: read }).ok, true, label);
    }
    db.run('DELETE FROM config_agents');
    assert.equal(refusal(admit('1900000000.000009', { root })), 'authority_changed', 'an Agent that is gone matches nothing, not even its own reading');
    assert.equal(refusal(admit('1900000000.000009', { root, authority: undefined as never })), 'authority_changed');
    assert.deepEqual([admitted.length, rows(db, 'web_chat_messages', channelId)], [2, 1], 'a refused admission queues and stores nothing');

    store.restart(TEAM, channelId);
    assert.equal(refusal(admit('1900000000.000010', { root })), 'conversation_replaced');
  });

  // Defects caught: a prepare without the rule's authority answering the conversation, or that an id was sent
  // with other text; a repeat admitted while another call still read the send's words; and an admitted send
  // admitted again once its claims were gone.
  test(`${backend}: a send is held while its words are read, admitted once, and answered only under a verified authority`, () => {
    const { store, db, clock } = harness(authorityTables(open()));
    const { channelId } = store.open(ADA);
    const authority = store.authority(ADA);
    const admitted: string[] = [];
    const send = { clientMessageId: 'm1', text: 'no, leave it' };
    const prepare = (text: string, verified = false) => store.admitTurn(
      { kind: 'prepare', workspaceId: TEAM, channelId, person: ADA, clientMessageId: 'm1', text, ...(verified ? { authority } : {}) },
      () => ({ claimed: true }),
    );
    const first = prepare(send.text);
    assert.ok(first.ok && first.kind === 'prepared');
    assert.deepEqual(Object.keys(first).sort(), ['kind', 'ok', 'ts'], 'no conversation is answered before the rule');
    const turn = { workspaceId: TEAM, channelId, userId: 'UADA', messageTs: first.ts, threadTs: first.ts };
    changeSets(db, channelId, 'set_a');
    const hold = (judging: string) =>
      store.admitTurn({ kind: 'store', turn, authority, send, judging, proposalId: 'set_a' }, () => ({ claimed: true }));
    const admit = (judging?: string) => store.admitTurn(
      { kind: 'admit', authority, send, admission: { turnJob: { id: 'turn_m1', turn } }, ...(judging ? { judging } : {}) },
      () => (admitted.push('m1'), { claimed: true }),
    );
    const record = () => JSON.parse(String(db.get('SELECT send_json FROM web_chat_messages WHERE channel_id = ?', channelId)?.send_json)) as object;

    assert.deepEqual(hold('first'), { ok: true, kind: 'stored', conversation: store.open(ADA), admitted: false, answers: true });
    assert.deepEqual(record(), { judging: { by: 'first', until: clock.at + WEB_SEND_JUDGING_MS, proposalId: 'set_a' } });
    assert.deepEqual([hold('retry'), admit('retry'), admit()].map((response) => !response.ok && response.error), ['judging', 'judging', 'judging'],
      'a repeat neither reads the words a second time nor admits the send without that reading');
    assert.equal(hold('first').ok, true, 'the holder may ask again');
    assert.deepEqual([admitted, rows(db, 'web_chat_messages', channelId)], [[], 1]);

    clock.at += WEB_SEND_JUDGING_MS;
    assert.equal(hold('retry').ok, true, 'a holder that never came back loses the message to the retry');
    assert.deepEqual([hold('first'), admit('first')].map((response) => !response.ok && response.error), ['judging', 'judging']);

    // The retry's hold lapses too: what the first call judged under its replaced hold is still not admitted.
    clock.at += WEB_SEND_JUDGING_MS;
    const superseded = admit('first');
    assert.deepEqual([!superseded.ok && superseded.error, admitted], ['judging', []], 'a superseded judge never commits');
    assert.equal(hold('third').ok, true, 'a fresh retry takes the lapsed hold');
    const replaced = admit('retry');
    assert.equal(!replaced.ok && replaced.error, 'judging', 'and supersedes the call before it');
    clock.at += WEB_SEND_JUDGING_MS;
    assert.equal(hold('retry').ok, true);
    const taken = admit('retry');
    assert.ok(taken.ok && taken.kind === 'admitted' && taken.result.claimed && taken.stored);
    assert.deepEqual(record(), { admitted: { at: clock.at, turnId: 'turn_m1' } });

    clock.at += 7 * 24 * 60 * 60_000;
    const stored = hold('later');
    assert.ok(stored.ok && stored.kind === 'stored' && stored.admitted, 'its words are read no more');
    const again = admit('later');
    assert.ok(again.ok && again.kind === 'admitted' && !again.result.claimed && again.stored);
    assert.deepEqual(admitted, ['m1'], 'however old its admission, a repeat is handed to no admission');

    const repeat = prepare('other words');
    assert.deepEqual(repeat, { ok: true, kind: 'prepared', ts: first.ts, rootTs: first.ts }, 'nothing is said of the text it was sent with');
    assert.deepEqual(prepare('other words', true), { ok: false, error: 'duplicate_message' });
    const verified = prepare(send.text, true);
    assert.ok(verified.ok && verified.kind === 'prepared' && verified.conversation && verified.earlier?.text === send.text);
    db.run("UPDATE identity_memberships SET role = 'member'");
    assert.deepEqual(prepare('other words', true), { ok: false, error: 'authority_changed' }, 'nor under an authority that changed');
  });

  // Defect caught: a send left stored when its admission failed, recovered after its hold lapsed, read against
  // whatever change set waited by then, and approving or declining one its words were never an answer to.
  test(`${backend}: a recovered send answers only the change set its first reading named, while that set waits`, () => {
    const { store, db, clock } = harness(authorityTables(open()));
    const { channelId } = store.open(ADA);
    const authority = store.authority(ADA);
    const sets = changeSets(db, channelId, 'set_a', 'set_b');
    let root: string | undefined;
    /** A send stored and held by a first call that read it against set_a, whose admission never came, recovered after the hold lapsed. */
    const recovered = (clientMessageId: string) => {
      const send = { clientMessageId, text: 'no, leave it' };
      const prepared = store.admitTurn({ kind: 'prepare', workspaceId: TEAM, channelId, person: ADA, clientMessageId, text: send.text }, () => ({ claimed: true }));
      assert.ok(prepared.ok && prepared.kind === 'prepared');
      root ??= prepared.ts;
      const turn = { workspaceId: TEAM, channelId, userId: 'UADA', messageTs: prepared.ts, threadTs: root };
      const hold = (judging: string, proposalId: string) => {
        const held = store.admitTurn({ kind: 'store', turn, authority, send, judging, proposalId }, () => ({ claimed: true }));
        assert.ok(held.ok && held.kind === 'stored');
        return held.answers;
      };
      assert.equal(hold('first', 'set_a'), true);
      clock.at += WEB_SEND_JUDGING_MS;
      const admit = (answer: { approve?: string; decline?: string }) => store.admitTurn({
        kind: 'admit', authority, send, judging: 'retry',
        admission: { turnJob: { id: `turn_${clientMessageId}`, turn: { ...turn, ...(answer.approve ? { managementApprovalProposalId: answer.approve } : {}) } } },
        ...(answer.decline ? { declinedProposalId: answer.decline } : {}),
      }, () => ({ claimed: true }));
      const named = () => (JSON.parse(String(
        db.get('SELECT send_json FROM web_chat_messages WHERE channel_id = ? AND client_message_id = ?', channelId, clientMessageId)?.send_json,
      )) as { judging?: { proposalId?: string }; admitted?: { proposal?: object } });
      return { hold, admit, named };
    };

    // The set it was read against still waits: the retry reads it against that set, and its decline retires it.
    const same = recovered('m1');
    assert.equal(same.hold('retry', 'set_a'), true);
    const applied = same.admit({ decline: 'set_a' });
    assert.ok(applied.ok && applied.kind === 'admitted' && applied.declined);
    assert.deepEqual([sets.status('set_a'), sets.status('set_b')], ['stale', 'pending']);
    sets.set('set_a', 'pending');

    // Another set waits by then: the words are not read against it, and no admission of them answers it.
    const newer = recovered('m2');
    assert.equal(newer.hold('retry', 'set_b'), false, 'read as conversation');
    assert.equal(newer.named().judging?.proposalId, 'set_a', 'the message keeps what its first reading named');
    const approval = newer.admit({ approve: 'set_b' });
    assert.equal(!approval.ok && approval.error, 'judging', 'an approval of another set admits nothing');
    const conversation = newer.admit({ decline: 'set_b' });
    assert.ok(conversation.ok && conversation.kind === 'admitted' && conversation.result.claimed && !conversation.declined);
    assert.deepEqual([sets.status('set_a'), sets.status('set_b')], ['pending', 'pending']);
    assert.deepEqual(newer.named().admitted?.proposal, { id: 'set_b', decision: 'decline', declined: false });

    // Its own set no longer waits: the words are read as conversation.
    const gone = recovered('m3');
    sets.set('set_a', 'applying');
    assert.equal(gone.hold('retry', 'set_a'), false);
    const ordinary = gone.admit({});
    assert.ok(ordinary.ok && ordinary.kind === 'admitted' && ordinary.result.claimed && !ordinary.declined);
    assert.deepEqual([sets.status('set_a'), sets.status('set_b')], ['applying', 'pending']);
  });

  test(`${backend}: a store below the level a web turn needs starts no generation and admits nothing`, () => {
    const db = authorityTables(open());
    const { channelId } = new WebChatStoreLogic(db, Date.now, 1).open(ADA);
    const store = new WebChatStoreLogic(db, Date.now, 0);
    assert.throws(() => store.open(GRACE), /starts no web conversation/);
    assert.equal(store.open(ADA).channelId, channelId, 'a conversation a later build started is still read');
    assert.equal(store.restart(TEAM, channelId), undefined);
    assert.deepEqual(store.retirement({ op: 'restart', workspaceId: TEAM, channelId, slackUserId: 'UADA' }), { op: 'restart' });
    assert.deepEqual(store.retirement({ op: 'scan' } as never), { op: 'unsupported' });
    const admit = () => assert.fail('nothing is admitted');
    assert.deepEqual(store.admitTurn({ kind: 'prepare', workspaceId: TEAM, channelId, person: ADA, clientMessageId: 'm1', text: 'x' }, admit),
      { ok: false, error: 'unsupported' });
    assert.deepEqual(store.admitTurn({
      kind: 'admit', authority: store.authority(ADA),
      admission: { turnJob: { turn: { workspaceId: TEAM, channelId, userId: 'UADA', messageTs: '1900000000.000001', threadTs: '1900000000.000001' } } },
    }, admit), { ok: false, error: 'unsupported' });
    assert.equal(store.execute({ op: 'describe', workspaceId: TEAM, channelId }).ok, true);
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
    const { channelId } = new WebChatStoreLogic(db, Date.now, 1).open(ADA);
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
