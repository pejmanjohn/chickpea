import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import * as v from 'valibot';

import { createArtifactReceiptAccumulator, parseSlackArtifactReceipts, selectDeliverableArtifacts, SlackArtifactReceiptSchema,
  type SlackArtifactReceipt, type SlackArtifactReceipts } from '../src/slack/artifact-receipts.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import { runNodeScheduledDuties } from '../src/routines/node-duties.ts';
import { buildArtifactToolsInstruction, WEB_CHAT_FILES_INSTRUCTION } from '../src/sandbox/artifact-tool.ts';
import { stageArtifactWithReceipt } from '../src/slack/artifact-staging.ts';
import { FILE_DELIVERY_DATA_NAME, resolveFileDeliveryText } from '../src/slack/file-delivery-completion.ts';
import { resultFromAgentReply } from '../src/slack/flue-dispatch.ts';
import { formatSlackFileSummary, slackFileSummaries } from '../src/slack/message-text.ts';
import type { SlackFileTransport } from '../src/slack/file-transport.ts';
import { renderSlackReplyPart } from '../src/slack/reply-continuations.ts';
import { webConversationRefusal } from '../src/slack/web-conversation-id.ts';
import { createWebConversationClient } from '../src/slack/web-conversation-client.ts';
import { createWebFileTransport } from '../src/slack/web-file-transport.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { buildTagStateStores } from '../src/state/tag-state-stores.ts';
import type { StateDb } from '../src/state/state-db.ts';
import { displayMessage } from '../src/web-chat/display-model.ts';
import {
  WEB_CHAT_FILE_CHUNK_BYTES, WEB_CHAT_FILE_MAX_BYTES, WEB_CHAT_FILES_MAX_BYTES, WEB_CHAT_STORE_FILES_MAX_BYTES, webChatFileBytes, webChatFileChunks,
} from '../src/web-chat/file-chunks.ts';
import {
  WEB_CHAT_CHUNK_OVERHEAD_BYTES, WEB_CHAT_FILE_OVERHEAD_BYTES, WEB_CHAT_STORE_MAX_FILES, webChatFileCharge,
} from '../src/web-chat/files.ts';
import {
  drainUnsharedWebChatFiles, sweepUnsharedWebChatFiles, WEB_CHAT_STAGED_TTL_MS, WEB_CHAT_SWEEP_BATCHES, WEB_CHAT_SWEEP_FILES,
} from '../src/web-chat/file-sweep.ts';
import { webChatSealer } from '../src/web-chat/handles.ts';
import { isWebChatRequest } from '../src/web-chat/links.ts';
import { retireWebConversationsOf } from '../src/web-chat/retire.ts';
import { WEB_CHAT_SCHEMA } from '../src/web-chat/schema.ts';
import { WebChatStoreLogic } from '../src/web-chat/store.ts';
import type { WebChatFileRef, WebChatStore } from '../src/web-chat/types.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';

const TEAM = 'T1';
const BOT = 'UBOT';
const ADA = { workspaceId: TEAM, agentId: 'agent_planner', membershipId: 'mem_ada', slackUserId: 'UADA' };
const GRACE = { ...ADA, membershipId: 'mem_grace', slackUserId: 'UGRACE' };
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const FOOTER = { agentName: 'Planner', modelLabel: undefined, agentId: 'agent_planner', publicUrl: undefined, memoryItems: undefined };

const backends: ReadonlyArray<[string, () => StateDb]> = [
  ['Durable Object SQLite', () => new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage())],
  ['Node SQLite', () => openStateDb(':memory:')],
];

/** The size of a stored file that counts for exactly `charge`. */
function sizeCharged(charge: number): number {
  for (let chunks = 1; chunks <= 4096; chunks += 1) {
    const size = charge - WEB_CHAT_FILE_OVERHEAD_BYTES - chunks * WEB_CHAT_CHUNK_OVERHEAD_BYTES;
    if (Math.ceil(size / WEB_CHAT_FILE_CHUNK_BYTES) === chunks) return size;
  }
  throw new Error(`no file is charged ${charge}`);
}

function harness(db: StateDb) {
  const clock = { at: 1_800_000_000_000 };
  const logic = new WebChatStoreLogic(db, () => clock.at);
  const store: WebChatStore = { execute: async (request) => logic.execute(request), panel: async (request) => logic.panel(request) };
  const stage = (channelId: string, name: string, bytes: Uint8Array) =>
    logic.execute({ op: 'stage_file', workspaceId: TEAM, channelId, name, chunks: webChatFileChunks(bytes) });
  const kept = (channelId: string, name: string, bytes: Uint8Array): WebChatFileRef => {
    const response = stage(channelId, name, bytes);
    assert.ok(response.ok && response.file, JSON.stringify(response));
    return response.file;
  };
  const post = (channelId: string, text: string, fileIds: string[], extra: object = {}) => {
    const response = logic.execute({ op: 'post', workspaceId: TEAM, channelId, botUserId: BOT, text, fileIds, ...extra });
    assert.ok(response.ok && response.message, JSON.stringify(response));
    return response.message;
  };
  const read = (channelId: string, fileId: string, viewerSlackUserId = ADA.slackUserId) => {
    const response = logic.panel({ op: 'file', workspaceId: TEAM, channelId, viewerSlackUserId, fileId });
    return response.ok && response.op === 'file' ? response.file : response;
  };
  const rows = (table: string) => Number(db.get(`SELECT COUNT(*) AS n FROM ${table}`)!.n);
  return { logic, store, stage, kept, post, read, rows, clock, db };
}

for (const [backend, open] of backends) {
  // Defect caught: a file's bytes changed by their storage, or a file read before its reply shared it.
  test(`${backend}: a staged file is kept in bounded chunks, read back whole, and seen only once a message shares it`, () => {
    const { logic, kept, post, read, db } = harness(open());
    const { channelId } = logic.open(ADA);
    const bytes = Uint8Array.from({ length: WEB_CHAT_FILE_CHUNK_BYTES * 2 + 7 }, (_, index) => (index * 31) % 251);
    const revision = logic.open(ADA).revision;
    const file = kept(channelId, '  quarterly.bin ', bytes);

    assert.match(file.id, new RegExp(`^${channelId}\\.file\\.[a-z2-7]{26}$`));
    assert.deepEqual({ ...file, id: '' }, { id: '', name: 'quarterly.bin', type: 'application/octet-stream', size: bytes.byteLength });
    assert.equal(logic.open(ADA).revision, revision, 'a staged file changes nothing a reader sees');
    assert.equal(read(channelId, file.id), undefined, 'nobody reads a file no message shares');
    assert.deepEqual(
      db.all('SELECT LENGTH(bytes) AS n FROM web_chat_file_chunks ORDER BY seq').map((row) => Number(row.n) <= WEB_CHAT_FILE_CHUNK_BYTES / 3 * 4 + 4),
      [true, true, true],
    );

    const message = post(channelId, 'Here it is.', [file.id, 'Dweb_aaaaaaaaaaaaaaaa.file.unknown', file.id]);
    assert.deepEqual(message.files, [file], 'the message names the file once, and an id the conversation does not hold is left out');
    const stored = read(channelId, file.id);
    assert.ok(stored && 'chunks' in stored);
    assert.deepEqual([...webChatFileBytes(stored.chunks, stored.size)!], [...bytes]);
    assert.deepEqual([webChatFileBytes(stored.chunks, stored.size - 1), webChatFileBytes(stored.chunks, stored.size + 1)], [undefined, undefined],
      'chunks that are not the recorded size decode to nothing, so a download is one buffer of that size');
    assert.deepEqual(logic.execute({ op: 'message', workspaceId: TEAM, channelId, ts: message.ts }),
      { ok: true, conversation: logic.open(ADA), message }, 'and the stored message keeps its files');
  });

  // Defect caught: a file's type taken from the name the Agent chose, so a script served as an image.
  test(`${backend}: a file's type is read from its bytes, never from its name`, () => {
    const { logic, kept } = harness(open());
    const { channelId } = logic.open(ADA);
    const html = new TextEncoder().encode('<script>alert(1)</script>');
    assert.deepEqual(
      [kept(channelId, 'chart.txt', PNG).type, kept(channelId, 'chart.png', html).type, kept(channelId, 'a.pdf', new TextEncoder().encode('%PDF-1.7')).type],
      ['image/png', 'text/plain', 'application/pdf'],
    );
  });

  // Defect caught: one conversation filling the state store, or a failed turn's files filling the conversation for good.
  test(`${backend}: a file over the limit and a conversation that is full are refused, and a file no message came to share is dropped after a day`, () => {
    const { logic, stage, kept, post, rows, clock, db } = harness(open());
    const { channelId } = logic.open(ADA);
    const chunk = webChatFileChunks(new Uint8Array(WEB_CHAT_FILE_CHUNK_BYTES))[0]!;
    const over = Array.from({ length: WEB_CHAT_FILE_MAX_BYTES / WEB_CHAT_FILE_CHUNK_BYTES }, () => chunk);
    const execute = (name: unknown, chunks: unknown) =>
      logic.execute({ op: 'stage_file', workspaceId: TEAM, channelId, name, chunks } as never);
    assert.deepEqual(execute('big.bin', [...over, 'AA==']), { ok: false, error: 'file_too_large' });
    for (const [name, chunks] of [
      ['', ['AA==']], ['a\nb', ['AA==']], ['x'.repeat(257), ['AA==']], ['empty', []], ['text', ['not base64']], ['blank', ['']],
      ['wide', [webChatFileChunks(new Uint8Array(WEB_CHAT_FILE_CHUNK_BYTES + 3)).join('')]], ['object', [{}]], [7, ['AA==']],
      ['short', ['AA==', 'AA==']],
    ] as const) {
      assert.deepEqual(execute(name, chunks), { ok: false, error: 'invalid_arguments' }, JSON.stringify(name));
    }
    assert.equal(rows('web_chat_files'), 0, 'a refused file keeps nothing');

    const shared = kept(channelId, 'kept.txt', new TextEncoder().encode('kept'));
    post(channelId, 'Kept.', [shared.id]);
    kept(channelId, 'orphan.txt', new TextEncoder().encode('orphan'));
    db.run('UPDATE web_chat_files SET size = ? WHERE file_id = ?', sizeCharged(WEB_CHAT_FILES_MAX_BYTES - webChatFileCharge(6)), shared.id);
    assert.deepEqual(stage(channelId, 'one-more.txt', new TextEncoder().encode('x')), { ok: false, error: 'files_full' });
    clock.at += 24 * 60 * 60_000 + 1;
    const next = stage(channelId, 'one-more.txt', new TextEncoder().encode('123456'));
    assert.equal(next.ok, true, 'the orphan went, and its room with it');
    assert.deepEqual(db.all('SELECT name FROM web_chat_files ORDER BY name').map((row) => row.name), ['kept.txt', 'one-more.txt']);
    assert.equal(rows('web_chat_file_chunks'), 2);
  });

  // Defect caught: a file outliving its conversation, or served to someone who cannot see its message.
  test(`${backend}: files go with their message and with their conversation, and a retired generation takes none`, () => {
    const { logic, stage, kept, post, read, rows, db } = harness(open());
    const { channelId } = logic.open(ADA);
    const other = logic.open(GRACE).channelId;
    const [first, second, whisper, theirs] = [
      kept(channelId, 'first.txt', PNG), kept(channelId, 'second.txt', PNG), kept(channelId, 'whisper.txt', PNG), kept(other, 'theirs.txt', PNG),
    ];
    const reply = post(channelId, 'One.', [first!.id, theirs!.id]);
    post(channelId, 'Two.', [second!.id]);
    post(channelId, 'Only you.', [whisper!.id], { ephemeralRecipient: ADA.slackUserId });
    post(other, 'Theirs.', [theirs!.id, first!.id]);
    assert.deepEqual(reply.files, [first], 'another conversation\'s file is not this one\'s to share');
    assert.equal('files' in post(channelId, 'One, again.', [first!.id]), false, 'a file goes with one message: a later one naming it shares nothing');
    assert.equal(read(channelId, theirs!.id), undefined);
    assert.equal(read(other, first!.id, GRACE.slackUserId), undefined);
    assert.ok(read(channelId, whisper!.id), 'an ephemeral message\'s file is its recipient\'s');
    assert.equal(read(channelId, whisper!.id, 'UOTHER'), undefined, 'and nobody else\'s');

    assert.equal(logic.execute({ op: 'delete', workspaceId: TEAM, channelId, botUserId: 'UOTHERBOT', ts: reply.ts }).ok, false);
    assert.ok(read(channelId, first!.id), 'a delete that was refused deleted no file');
    assert.equal(logic.execute({ op: 'delete', workspaceId: TEAM, channelId, botUserId: BOT, ts: reply.ts }).ok, true);
    assert.equal(read(channelId, first!.id), undefined);
    assert.deepEqual(db.all('SELECT name FROM web_chat_files WHERE channel_id = ? ORDER BY name', channelId).map((row) => row.name),
      ['second.txt', 'whisper.txt']);

    const next = logic.restart(TEAM, channelId)!;
    assert.deepEqual([rows('web_chat_files'), rows('web_chat_file_chunks')], [1, 1], 'New chat deleted the conversation\'s files and no other\'s');
    assert.deepEqual(stage(channelId, 'late.txt', PNG), { ok: false, error: 'channel_not_found' }, 'the tombstone refuses a late file');
    assert.deepEqual(logic.panel({ op: 'file', workspaceId: TEAM, channelId, viewerSlackUserId: ADA.slackUserId, fileId: second!.id }),
      { ok: false, error: 'conversation_replaced' });
    assert.equal(read(next.channelId, second!.id), undefined, 'the next generation holds none of them');

    kept(next.channelId, 'again.txt', PNG);
    db.transaction(() => retireWebConversationsOf(db, { membershipId: ADA.membershipId }, 1));
    db.transaction(() => retireWebConversationsOf(db, { agentId: GRACE.agentId }, 1));
    assert.deepEqual([rows('web_chat_files'), rows('web_chat_file_chunks')], [0, 0], 'member removal and Agent deletion delete them too');
  });

  // Defect caught: many conversations' files filling the state store that every other record shares.
  test(`${backend}: every conversation's files together stop at the store's ceiling, and other writes go on`, () => {
    const { logic, stage, kept, post, db } = harness(open());
    const ada = logic.open(ADA).channelId;
    const grace = logic.open(GRACE).channelId;
    const first = kept(ada, 'ada.txt', new TextEncoder().encode('ada'));
    post(ada, 'Ada\'s.', [first.id]);
    db.run('UPDATE web_chat_files SET size = ? WHERE file_id = ?', sizeCharged(WEB_CHAT_STORE_FILES_MAX_BYTES - webChatFileCharge(6)), first.id);

    assert.deepEqual(stage(grace, 'seven.txt', new TextEncoder().encode('1234567')), { ok: false, error: 'store_files_full' },
      'another conversation, itself nearly empty, is refused by the total and not as a full chat');
    assert.equal(db.all('SELECT 1 FROM web_chat_files').length, 1, 'and nothing of the refused file is kept');
    assert.equal(stage(grace, 'six.txt', new TextEncoder().encode('123456')).ok, true, 'a file that fits under the ceiling is kept');
    assert.equal(logic.execute({ op: 'post', workspaceId: TEAM, channelId: grace, botUserId: BOT, text: 'Still here.' }).ok, true,
      'a message is still stored');
    assert.ok(logic.open({ ...ADA, membershipId: 'mem_linus', slackUserId: 'ULINUS' }).channelId, 'and a conversation still starts');

    assert.deepEqual(stage(grace, 'one.txt', new TextEncoder().encode('1')), { ok: false, error: 'store_files_full' });
    logic.restart(TEAM, ada);
    assert.equal(stage(grace, 'one.txt', new TextEncoder().encode('1')).ok, true, 'New chat in a conversation with files frees room for all');
  });

  // Defect caught: one-byte files, charged a byte each, filling the store with rows its byte ceiling never counted, and
  // a backlog of unshared files leaving 25 a minute.
  test(`${backend}: a small file is charged for its rows, a store keeps a bounded number of files, and a delete and the sweep give the room back`, () => {
    const { logic, stage, kept, post, rows, clock, db } = harness(open());
    const ada = logic.open(ADA).channelId;
    const grace = logic.open(GRACE).channelId;
    const one = new Uint8Array(1);
    const fill = (channelId: string, count: number, messageTs: string | null) => db.transaction(() => {
      for (let n = 0; n < count; n += 1) {
        db.run(
          `INSERT INTO web_chat_files (workspace_id, channel_id, file_id, name, type, size, message_ts, created_at)
           VALUES (?, ?, ?, 'one.bin', 'application/octet-stream', 1, ?, ?)`,
          TEAM, channelId, `${channelId}.file.fill${n}`, messageTs, clock.at,
        );
      }
    });
    const full = { ok: false, error: 'files_full' };
    const storeFull = { ok: false, error: 'store_files_full' };

    for (let n = 0; n < 40; n += 1) kept(ada, `${n}.bin`, one);
    assert.deepEqual([rows('web_chat_files'), rows('web_chat_file_chunks')], [40, 40]);
    fill(ada, Math.floor(WEB_CHAT_FILES_MAX_BYTES / webChatFileCharge(1)) - 41, '1.000001');
    const last = kept(ada, 'last.bin', one);
    assert.deepEqual(stage(ada, 'over.bin', one), full, 'a conversation of one-byte files is full long before its bytes are');
    const message = post(ada, 'Last.', [last.id]);
    assert.deepEqual(stage(ada, 'over.bin', one), full, 'a shared file is charged as a staged one is');
    assert.equal(logic.execute({ op: 'delete', workspaceId: TEAM, channelId: ada, botUserId: BOT, ts: message.ts }).ok, true);
    assert.equal(stage(ada, 'again.bin', one).ok, true, 'a deleted message\'s file gives its room back');

    fill('Dweb_cccccccccccccccc', WEB_CHAT_STORE_MAX_FILES - rows('web_chat_files') - 1, null);
    kept(grace, 'cap.bin', one);
    assert.equal(rows('web_chat_files'), WEB_CHAT_STORE_MAX_FILES);
    assert.deepEqual(stage(grace, 'over.bin', one), storeFull, 'the store keeps no more files than its count, however small they are');
    assert.match(String(db.get('EXPLAIN QUERY PLAN SELECT COUNT(*), SUM(size) FROM web_chat_files')?.detail), /COVERING INDEX idx_web_chat_files_usage/,
      'and counts them from an index, not from the rows');

    clock.at += WEB_CHAT_STAGED_TTL_MS + 1;
    let time = 0;
    assert.equal(drainUnsharedWebChatFiles(db, clock.at, () => (time += 1_000) - 1_000), 2 * WEB_CHAT_SWEEP_FILES, 'a run stops starting batches when its time is up');
    assert.equal(logic.sweepFiles(clock.at), WEB_CHAT_SWEEP_BATCHES * WEB_CHAT_SWEEP_FILES, 'and otherwise makes many batches, and no more than its bound');
    assert.equal(rows('web_chat_files'), WEB_CHAT_STORE_MAX_FILES - (WEB_CHAT_SWEEP_BATCHES + 2) * WEB_CHAT_SWEEP_FILES);
    assert.equal(stage(grace, 'after.bin', one).ok, true, 'the sweep gives room back too');
    logic.restart(TEAM, ada);
    assert.equal(stage(logic.open(ADA).channelId, 'new.bin', one).ok, true);
    assert.equal(Number(db.get('SELECT COUNT(*) AS n FROM web_chat_files WHERE channel_id = ?', ada)!.n), 0, 'as New chat does');
  });

  // Defect caught: a failed turn's file kept for good in a conversation that never stages again.
  test(`${backend}: the sweep drops a file no message shared within a day from an idle conversation, and nothing else`, () => {
    const { logic, kept, post, rows, clock, db } = harness(open());
    const { channelId } = logic.open(ADA);
    const idle = logic.open(GRACE).channelId;
    const shared = kept(channelId, 'shared.txt', new TextEncoder().encode('shared'));
    post(channelId, 'Shared.', [shared.id]);
    kept(idle, 'orphan-1.txt', new Uint8Array(WEB_CHAT_FILE_CHUNK_BYTES + 1));
    clock.at += 1;
    kept(idle, 'orphan-2.txt', new TextEncoder().encode('orphan'));
    assert.match(String(db.get(`SELECT sql FROM sqlite_master WHERE name = 'idx_web_chat_files_unshared'`)?.sql), /created_at.*WHERE message_ts IS NULL/s);

    clock.at += WEB_CHAT_STAGED_TTL_MS;
    assert.equal(logic.sweepFiles(clock.at - 1), 0, 'a file a day old to the millisecond stays');
    clock.at += 60_000;
    kept(channelId, 'recent.txt', new TextEncoder().encode('recent'));
    assert.equal(sweepUnsharedWebChatFiles(db, clock.at, 1), 1, 'a sweep is bounded, and takes the oldest first');
    assert.deepEqual(db.all('SELECT name FROM web_chat_files ORDER BY name').map((row) => row.name), ['orphan-2.txt', 'recent.txt', 'shared.txt']);
    assert.equal(rows('web_chat_file_chunks'), 3, 'its bytes went with it');
    assert.equal(logic.sweepFiles(clock.at), 1);
    assert.equal(logic.sweepFiles(clock.at), 0);
    assert.deepEqual(db.all('SELECT name FROM web_chat_files ORDER BY name').map((row) => row.name), ['recent.txt', 'shared.txt'],
      'the shared file and the recent one stay, however old the shared one grows');
    assert.equal(rows('web_chat_file_chunks'), 2);
  });
}

// Defect caught: an upgraded Node store, whose files tables are made only when a chat first opens, half-retiring a conversation.
test('a database from before files retires an Agent\'s conversations whole, and its sweep finds nothing', () => {
  const db = openStateDb(':memory:');
  for (const statement of WEB_CHAT_SCHEMA.filter((sql) => !sql.includes('web_chat_file'))) db.exec(statement);
  db.run(`INSERT INTO web_chat_conversations (workspace_id, channel_id, id, generation, agent_id, membership_id, slack_user_id, created_at, updated_at)
          VALUES ('T1', 'Dweb_abcdefghijklmnop', 'c1', 1, 'agent_planner', 'mem_ada', 'UADA', 1, 1)`);
  db.run(`INSERT INTO web_chat_messages (workspace_id, channel_id, ts, revision, author, text, created_at, updated_at)
          VALUES ('T1', 'Dweb_abcdefghijklmnop', '1.000001', 1, 'UADA', 'hello', 1, 1)`);
  db.run(`INSERT INTO web_chat_answers (workspace_id, membership_id, agent_id, action, idempotency_key, answer_json, created_at)
          VALUES ('T1', 'mem_ada', 'agent_planner', 'new', 'k1', '{}', 1)`);
  const count = (table: string, where = '1 = 1') => Number(db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)!.n);

  assert.equal(sweepUnsharedWebChatFiles(db, 1_800_000_000_000), 0);
  assert.equal(db.transaction(() => retireWebConversationsOf(db, { agentId: 'agent_planner' }, 5)), 1);
  assert.deepEqual(
    [count('web_chat_conversations', 'retired_at IS NULL'), count('web_chat_tombstones'), count('web_chat_messages'), count('web_chat_answers')],
    [0, 1, 0, 0], 'the conversation is retired, its messages deleted and its answers cleared',
  );
});

// Defect caught: the periodic sweep wired to neither runtime, so only a later stage ever dropped an orphan.
test('the state store\'s maintenance and Node\'s scheduled duties both run the sweep', async () => {
  const db = openStateDb(':memory:');
  const stores = buildTagStateStores(db, {} as PlatformEnv, { gatewayLeaseOwner: 'web-chat-files-test' });
  const logic = await stores.webChat();
  const { channelId } = logic.open(ADA);
  const staged = () => logic.execute({ op: 'stage_file', workspaceId: TEAM, channelId, name: 'orphan.txt', chunks: webChatFileChunks(PNG) });
  for (let n = 0; n <= WEB_CHAT_SWEEP_FILES; n += 1) assert.equal(staged().ok, true);
  assert.equal(stores.sweepWebChatFiles(Date.now() + WEB_CHAT_STAGED_TTL_MS + 1), WEB_CHAT_SWEEP_FILES + 1, 'in as many batches as the backlog needs');
  const worker = await readFile(new URL('../src/cloudflare.ts', import.meta.url), 'utf8');
  const maintainWork = worker.slice(worker.indexOf('async maintainWork(at: number)')).split('\n  }\n')[0]!;
  assert.equal(maintainWork.includes('stores.sweepWebChatFiles(at);'), true, 'the state Durable Object sweeps in maintainWork, each scheduled minute');

  const swept: number[] = [];
  const idle = async () => undefined as never;
  await runNodeScheduledDuties({ scheduledTime: 1_000, owner: 'node:test' }, {
    routines: { nextScheduleActionDueAt: async () => undefined } as never, management: {} as never, settings: {} as never, config: {} as never,
    board: { purgeExpiredBodies: idle } as never, work: { purgeContent: idle } as never,
    reconcileReceipts: async () => 0, runHeartbeat: idle, purgeImages: async () => undefined, maintainWebsiteLogins: idle,
    keepAliveSchedule: {}, keepCredentialsAlive: idle,
    webChat: { execute: idle, sweepFiles: async (at) => swept.push(at) },
  });
  assert.deepEqual(swept, [1_000]);
});

// Defect caught: a store from before files answering a file request with no file, read as a file that was kept.
test('the web file transport reads a store that kept no file as a refusal, and refuses an oversized stream unread', async () => {
  const { logic, store } = harness(openStateDb(':memory:'));
  const { channelId } = logic.open(ADA);
  const before: WebChatStore = { execute: async (request) => request.op === 'stage_file' ? { ok: false, error: 'channel_not_found' } : store.execute(request) };
  assert.deepEqual(await createWebFileTransport({ workspaceId: TEAM, channelId, store: before }).keep({ filename: 'a.txt', bytes: PNG }),
    { refused: 'channel_not_found' });
  const answersNothing: WebChatStore = { execute: async () => ({ ok: true, conversation: logic.open(ADA) }) };
  assert.deepEqual(await createWebFileTransport({ workspaceId: TEAM, channelId, store: answersNothing }).keep({ filename: 'a.txt', bytes: PNG }),
    { refused: 'channel_not_found' });
  const transport = createWebFileTransport({ workspaceId: TEAM, channelId, store });
  assert.deepEqual(await transport.keep({ filename: 'big.bin', bytes: { stream: new ReadableStream(), byteLength: WEB_CHAT_FILE_MAX_BYTES + 1 } }),
    { refused: 'file_too_large' }, 'an oversized stream is refused before it is read');
  const streamed = await transport.keep({ filename: 'clip.png', bytes: { stream: new Response(PNG).body!, byteLength: PNG.byteLength } });
  assert.deepEqual('refused' in streamed ? streamed : [streamed.type, streamed.size], ['image/png', PNG.byteLength]);
});

// Defect caught: a recording longer than its declared length buffered whole, past the cap, before anything refused it.
test('a streamed file is read to its declared length and no further, and one that is not that length is never staged', async () => {
  const { logic, store, rows } = harness(openStateDb(':memory:'));
  const { channelId } = logic.open(ADA);
  const transport = createWebFileTransport({ workspaceId: TEAM, channelId, store });
  let pulled = 0;
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(1024));
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  assert.deepEqual(await transport.keep({ filename: 'long.mp4', bytes: { stream: endless, byteLength: 4096 } }), { refused: 'length_mismatch' });
  assert.deepEqual([pulled, cancelled], [5, true], 'the read stops at the first chunk past the declared length');
  assert.deepEqual(await transport.keep({ filename: 'short.mp4', bytes: { stream: new Response(PNG).body!, byteLength: PNG.byteLength + 1 } }),
    { refused: 'length_mismatch' });
  assert.equal(rows('web_chat_files'), 0);

  const web = { workspaceId: TEAM, agentId: 'agent_planner', channelId };
  assert.deepEqual(
    await stageArtifactWithReceipt({
      transport, destination: web, artifact: { kind: 'file', filename: 'short.mp4', bytes: { stream: new Response(PNG).body!, byteLength: PNG.byteLength + 1 } },
      accumulator: createArtifactReceiptAccumulator(() => undefined), writeReceipts: () => undefined,
    }),
    { attached: false, reason: 'unavailable', detail: 'private_stage_failed' },
  );
});

// Defect caught: a web chat's Agent told its files are unavailable "through this Slack connection", or that New chat frees a full store.
test('what a web chat\'s Agent is told about a file it could not attach names the chat, and a Slack turn\'s words are as they were', async () => {
  const { logic, store, db, kept } = harness(openStateDb(':memory:'));
  const { channelId } = logic.open(ADA);
  const held = kept(channelId, 'held.txt', PNG);
  db.run('UPDATE web_chat_files SET size = ? WHERE file_id = ?', WEB_CHAT_STORE_FILES_MAX_BYTES, held.id);
  db.run('UPDATE web_chat_files SET channel_id = ? WHERE file_id = ?', 'Dweb_bbbbbbbbbbbbbbbb', held.id);
  const full = staging({ workspaceId: TEAM, agentId: 'agent_planner', channelId });
  assert.deepEqual(await full.stage(createWebFileTransport({ workspaceId: TEAM, channelId, store })),
    { attached: false, reason: 'unavailable', detail: 'workspace_files_full' });
  assert.match(WEB_CHAT_FILES_INSTRUCTION, /detail is workspace_files_full, .*cannot be attached in a web chat for now/);

  for (const options of [{ imageTool: true, canEdit: true }, { imageTool: false, canEdit: false }]) {
    const slack = buildArtifactToolsInstruction(options);
    const web = buildArtifactToolsInstruction({ ...options, webChat: true });
    assert.match(slack, /temporarily unavailable through this Slack connection and include the content in the reply/);
    assert.equal(web, slack.replace('through this Slack connection', 'in this chat'));
    assert.doesNotMatch(web, /Slack connection/);
  }
  const unchecked = [{ unresolved: true, files: [] }];
  assert.match(resolveFileDeliveryText('Done.', unchecked), /The sandbox paths are not accessible from Slack\.$/);
  assert.match(resolveFileDeliveryText('Done.', unchecked, true), /The sandbox paths are not accessible from this chat\.$/);
  const reply = { submissionId: 's1', text: 'Done.', data: { [FILE_DELIVERY_DATA_NAME]: unchecked } } as unknown as Parameters<typeof resultFromAgentReply>[0];
  assert.match(resultFromAgentReply(reply, null).text, /not accessible from Slack\.$/);
  assert.match(resultFromAgentReply(reply, null, undefined, true).text, /not accessible from this chat\.$/, 'a web turn\'s reply is reduced with the web wording');
});

function staging(destination: SlackArtifactReceipt['destination']) {
  let receipts: SlackArtifactReceipts = { schemaVersion: 1, receipts: [] };
  const written: SlackArtifactReceipts[] = [];
  return {
    written,
    stage: (transport: Parameters<typeof stageArtifactWithReceipt>[0]['transport'], bytes: Uint8Array = PNG) => stageArtifactWithReceipt({
      transport, destination, artifact: { kind: 'image', filename: 'chart.png', title: 'Pipeline', bytes },
      accumulator: createArtifactReceiptAccumulator((update) => { receipts = update(receipts); }),
      writeReceipts: (list) => { written.push(list); },
      now: () => 1_800_000_000_000,
    }),
  };
}

const slackTransport = (calls: string[]): SlackFileTransport => ({
  maxBytes: 1_000,
  stagePrivate: async (input) => {
    calls.push(input.filename);
    return { fileId: 'F0CHART001', permalink: 'https://acme.slack.com/files/U0BOT00001/F0CHART001/chart.png', byteLength: input.bytes.byteLength };
  },
  stage: async () => { throw new Error('unused'); },
  complete: async () => { throw new Error('unused'); },
  resolveShare: async () => { throw new Error('unused'); },
});

// Defect caught: a web conversation's file uploaded to Slack, or a Slack reply's file kept in a web conversation.
test('a web destination stages through the web file transport alone, a Slack destination through Slack alone', async () => {
  const { logic, store, rows } = harness(openStateDb(':memory:'));
  const { channelId } = logic.open(ADA);
  const web = { workspaceId: TEAM, agentId: 'agent_planner', channelId, threadTs: '1800000000.000001' };
  const dm = { ...web, channelId: 'D0ADA00001' };
  const uploads: string[] = [];
  const webTransport = createWebFileTransport({ workspaceId: TEAM, channelId, store });

  const toSlack = staging(web);
  assert.deepEqual(await toSlack.stage(slackTransport(uploads)), { attached: false, reason: 'unavailable', detail: 'transport_unsupported' });
  const toWeb = staging(dm);
  assert.deepEqual(await toWeb.stage(webTransport), { attached: false, reason: 'unavailable', detail: 'transport_unsupported' });
  assert.deepEqual([uploads, rows('web_chat_files'), toSlack.written, toWeb.written], [[], 0, [], []], 'neither upload happened');

  const inWeb = staging(web);
  assert.deepEqual(await inWeb.stage(webTransport), { attached: true, byteLength: PNG.byteLength }, 'no permalink: the file has no link');
  const [receipt] = inWeb.written.at(-1)!.receipts;
  assert.deepEqual(receipt, {
    schemaVersion: 3, fileId: receipt!.fileId, mimeType: 'image/png', filename: 'chart.png', title: 'Pipeline', kind: 'image',
    byteLength: PNG.byteLength, stagedAt: 1_800_000_000_000, completedAt: 1_800_000_000_000, destination: web,
  });
  assert.equal('permalink' in receipt!, false);
  assert.deepEqual(parseSlackArtifactReceipts([inWeb.written.at(-1)]), [receipt], 'the reply\'s data part reads back');
  assert.deepEqual(selectDeliverableArtifacts([receipt!], web), [receipt]);
  assert.deepEqual(selectDeliverableArtifacts([receipt!], { ...web, channelId: 'Dweb_aaaaaaaaaaaaaaaa' }), [], 'only to its own conversation');

  const inSlack = staging(dm);
  assert.deepEqual(await inSlack.stage(slackTransport(uploads)), {
    attached: true, byteLength: PNG.byteLength, permalink: 'https://acme.slack.com/files/U0BOT00001/F0CHART001/chart.png',
  }, 'a Slack DM\'s file is staged as before');
  assert.deepEqual([uploads, inSlack.written.at(-1)!.receipts[0]!.schemaVersion, rows('web_chat_files')], [['chart.png'], 2, 1]);
});

// Defect caught: a receipt that names a file of another conversation, or a Slack file, accepted as a web file receipt.
test('a web file receipt names a file of its own web conversation and nothing of Slack', () => {
  const receipt = {
    schemaVersion: 3, fileId: `Dweb_abcdefghijklmnop.file.${'a'.repeat(26)}`, mimeType: 'text/plain', filename: 'a.txt', kind: 'file',
    byteLength: 4, stagedAt: 1, completedAt: 2, destination: { workspaceId: TEAM, agentId: 'agent_planner', channelId: 'Dweb_abcdefghijklmnop' },
  };
  assert.equal(v.is(SlackArtifactReceiptSchema, receipt), true);
  for (const [what, changed] of Object.entries({
    'another conversation\'s file': { fileId: `Dweb_bbbbbbbbbbbbbbbb.file.${'a'.repeat(26)}` },
    'a Slack file id': { fileId: 'F0CHART001' },
    'a Slack destination': { destination: { ...receipt.destination, channelId: 'D0ADA00001' } },
    'a permalink': { permalink: 'https://acme.slack.com/files/U0BOT00001/F0CHART001/a.txt' },
    'no type': { mimeType: undefined },
  })) {
    assert.equal(v.is(SlackArtifactReceiptSchema, { ...receipt, ...changed }), false, what);
  }
  assert.equal(v.is(SlackArtifactReceiptSchema, {
    schemaVersion: 2, fileId: receipt.fileId, permalink: 'https://acme.slack.com/files/U0BOT00001/F0CHART001/a.txt', filename: 'a.txt', kind: 'file',
    byteLength: 4, stagedAt: 1, completedAt: 2, destination: { ...receipt.destination, channelId: 'D0ADA00001' },
  }), false, 'a Slack artifact receipt takes no web file id');
});

// Defect caught: a web reply rendered with a dead Slack link, or a Slack reply's rendering changed by web files.
test('a reply\'s closing names its web files to the web conversation client, and renders a Slack file as it did', async () => {
  const { logic, store, kept } = harness(openStateDb(':memory:'));
  const { channelId } = logic.open(ADA);
  const file = kept(channelId, 'chart.png', PNG);
  const destination = { workspaceId: TEAM, agentId: 'agent_planner', channelId };
  const webReceipt = v.parse(SlackArtifactReceiptSchema, {
    schemaVersion: 3, fileId: file.id, mimeType: file.type, filename: file.name, kind: 'image', byteLength: file.size, stagedAt: 1, completedAt: 2,
    destination,
  }) as Extract<SlackArtifactReceipt, { schemaVersion: 3 }>;
  const slackReceipt = v.parse(SlackArtifactReceiptSchema, {
    schemaVersion: 2, fileId: 'F0CHART001', permalink: 'https://acme.slack.com/files/U0BOT00001/F0CHART001/chart.png', filename: 'chart.png',
    kind: 'image', byteLength: 12, stagedAt: 1, completedAt: 2, destination: { ...destination, channelId: 'D0ADA00001' },
  }) as Extract<SlackArtifactReceipt, { schemaVersion: 2 }>;

  const plain = renderSlackReplyPart('The chart.', 'markdown', { footer: FOOTER });
  const web = renderSlackReplyPart('The chart.', 'markdown', { footer: FOOTER, files: [webReceipt] });
  assert.deepEqual(web, { ...plain, web_files: [file.id] }, 'the reply as it renders with no file, and its files\' ids');
  const slack = renderSlackReplyPart('The chart.', 'markdown', { footer: FOOTER, files: [slackReceipt] });
  assert.match(JSON.stringify(slack.blocks), /<https:\/\/acme\.slack\.com\/files\/U0BOT00001\/F0CHART001\/chart\.png\|chart\.png>/);
  assert.deepEqual([slack.unfurl_links, slack.unfurl_media, 'web_files' in slack], [true, true, false]);

  assert.equal(webConversationRefusal({ channel: 'D0ADA00001', ...web }), 'web_conversation_reference', 'the wire guard refuses the ids at Slack\'s door');
  const sent: string[] = [];
  const client = createWebConversationClient({
    workspaceId: TEAM, channelId, botUserId: BOT, store,
    slack: new Proxy({}, { get: (_target, method) => () => { sent.push(String(method)); } }) as never,
  });
  const posted = await client.chat.postMessage({ channel: channelId, ...web } as never);
  const message = logic.execute({ op: 'message', workspaceId: TEAM, channelId, ts: String(posted.ts) });
  assert.deepEqual(message.ok && message.message?.files, [file]);
  const history = await client.conversations.history({ channel: channelId });
  assert.deepEqual((history.messages as Array<{ ts?: string; files?: unknown }>).find(({ ts }) => ts === posted.ts)?.files,
    [{ name: 'chart.png', mimetype: 'image/png', size: PNG.byteLength }], 'a later turn\'s history names the reply\'s files, with no id');
  assert.deepEqual(slackFileSummaries([{ name: 'chart.png', mimetype: 'image/png', size: PNG.byteLength }]).map(formatSlackFileSummary), ['chart.png (image/png, 12 B)']);
  await assert.rejects(client.files.getUploadURLExternal({ filename: 'chart.png', length: 12 }), /channel_not_found/, 'the client still takes no file call');
  assert.deepEqual(sent, []);
});

// Defect caught: a file's id, or a type the panel must not show inline, reaching the browser.
test('the display model projects a message\'s files, marks only the safe image types, and a token opens in its own generation alone', async () => {
  const names = { user: () => undefined, channel: () => undefined, group: () => undefined };
  const files = [
    { id: 'Dweb_abcdefghijklmnop.file.one', name: 'chart.png', type: 'image/png', size: 12 },
    { id: 'Dweb_abcdefghijklmnop.file.two', name: 'logo.svg', type: 'image/svg+xml', size: 30 },
    { id: 'Dweb_abcdefghijklmnop.file.three', name: 'page.html', type: 'text/html; charset=utf-8', size: 5 },
    { id: 7, name: 'no-id', type: 'text/plain', size: 1 }, { id: 'x', name: 'no-size', type: 'text/plain' }, 'text', null,
  ];
  const display = displayMessage({ from: 'agent', text: 'Here.', files }, { names });
  assert.deepEqual(display.files, [
    { name: 'chart.png', type: 'image/png', size: 12, token: 'Dweb_abcdefghijklmnop.file.one', image: true },
    { name: 'logo.svg', type: 'image/svg+xml', size: 30, token: 'Dweb_abcdefghijklmnop.file.two' },
    { name: 'page.html', type: 'application/octet-stream', size: 5, token: 'Dweb_abcdefghijklmnop.file.three' },
  ]);
  assert.equal('files' in displayMessage({ from: 'agent', text: 'Here.' }, { names }), false);

  const secret = 's'.repeat(64);
  const mine = await webChatSealer(secret, 'Dweb_abcdefghijklmnop');
  const token = await mine.seal('file', 'Dweb_abcdefghijklmnop.file.one');
  assert.match(token, /^[0-9a-f]+$/);
  assert.equal(await mine.open('file', token), 'Dweb_abcdefghijklmnop.file.one');
  assert.equal(await mine.open('control', token), undefined, 'a file token is no control token');
  assert.equal(await mine.open('file', await mine.seal('message', 'Dweb_abcdefghijklmnop.file.one')), undefined);
  assert.equal(await (await webChatSealer(secret, 'Dweb_bbbbbbbbbbbbbbbb')).open('file', token), undefined, 'nor a token of another generation');

  assert.equal(isWebChatRequest('GET', `/admin/api/agents/agent_planner/chat/files/${token}`), true);
  assert.equal(isWebChatRequest('HEAD', `/admin/api/agents/agent_planner/chat/files/${token}`), true);
  for (const [method, path] of [
    ['POST', `/admin/api/agents/agent_planner/chat/files/${token}`], ['GET', '/admin/api/agents/agent_planner/chat/files/'],
    ['GET', `/admin/api/agents/agent_planner/chat/files/${token}/more`], ['GET', '/admin/api/agents/agent_planner/chat/files/Dweb_a.file.b'],
  ] as const) {
    assert.equal(isWebChatRequest(method, path), false, `${method} ${path}`);
  }
});
