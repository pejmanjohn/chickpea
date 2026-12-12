import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as v from 'valibot';

import { createArtifactReceiptAccumulator, parseSlackArtifactReceipts, selectDeliverableArtifacts, SlackArtifactReceiptSchema,
  type SlackArtifactReceipt, type SlackArtifactReceipts } from '../src/slack/artifact-receipts.ts';
import { stageArtifactWithReceipt } from '../src/slack/artifact-staging.ts';
import type { SlackFileTransport } from '../src/slack/file-transport.ts';
import { renderSlackReplyPart } from '../src/slack/reply-continuations.ts';
import { webConversationRefusal } from '../src/slack/web-conversation-id.ts';
import { createWebConversationClient } from '../src/slack/web-conversation-client.ts';
import { createWebFileTransport } from '../src/slack/web-file-transport.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { StateDb } from '../src/state/state-db.ts';
import { displayMessage } from '../src/web-chat/display-model.ts';
import {
  WEB_CHAT_FILE_CHUNK_BYTES, WEB_CHAT_FILE_MAX_BYTES, WEB_CHAT_FILES_MAX_BYTES, webChatFileBytes, webChatFileChunks,
} from '../src/web-chat/file-chunks.ts';
import { webChatSealer } from '../src/web-chat/handles.ts';
import { isWebChatRequest } from '../src/web-chat/links.ts';
import { retireWebConversationsOf } from '../src/web-chat/retire.ts';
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
    assert.deepEqual([...webChatFileBytes(stored.chunks)], [...bytes]);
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
    ] as const) {
      assert.deepEqual(execute(name, chunks), { ok: false, error: 'invalid_arguments' }, JSON.stringify(name));
    }
    assert.equal(rows('web_chat_files'), 0, 'a refused file keeps nothing');

    const shared = kept(channelId, 'kept.txt', new TextEncoder().encode('kept'));
    post(channelId, 'Kept.', [shared.id]);
    kept(channelId, 'orphan.txt', new TextEncoder().encode('orphan'));
    db.run('UPDATE web_chat_files SET size = ? WHERE file_id = ?', WEB_CHAT_FILES_MAX_BYTES - 6, shared.id);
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
}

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
