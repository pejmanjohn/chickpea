import { runAttachmentClient } from '../src/slack/agent-apps/files.ts';
import { normalizeSlackAttachments } from '../src/slack/attachment-normalization.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { webChatFileChunks, WEB_CHAT_FILE_MAX_BYTES, WEB_CHAT_FILES_MAX_BYTES } from '../src/web-chat/file-chunks.ts';
import { webChatFileCharge } from '../src/web-chat/files.ts';
import { AGENT, opened, PRIVATE_AGENT, said, withLane, type Json, type Lane, type ModelTurn } from './helpers/web-chat-lane.ts';

const CSV = new TextEncoder().encode('deal,amount\nAcme,1200\n');
/** A PNG by its first bytes, which is all the store reads of it. */
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4]);
/** Every Slack method a file upload or a file share takes. */
const SLACK_FILE_CALL = /^files\./;

const count = (lane: Lane, table: string): number => Number(lane.db.get(`SELECT COUNT(*) AS n FROM ${table}`)!.n);

/** A turn that attaches a report and a generated image to its reply. */
async function attached(lane: Lane, conversation: string, report = 'pipeline report.csv'): Promise<Json> {
  lane.models.push(async (turn) => {
    const staged = [await turn.stageFile(report, CSV), await turn.stageFile('chart.png', PNG, 'image')];
    assert.deepEqual(staged.map((outcome) => outcome.attached), [true, true], JSON.stringify(staged));
    return { text: 'The report and its chart are attached.', data: turn.staged() };
  });
  return said(lane, conversation, 'Send me the pipeline report with a chart.');
}

// Defect caught: a web chat's file going to Slack, or its reply arriving with no file a person can open.
test('a file and an image the Agent attaches in web chat are kept, shown with the reply and downloaded from Admin', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    const read = await attached(lane, conversation);

    const reply = (read.messages as Json[]).at(-1)!;
    assert.match(JSON.stringify(reply.blocks), /The report and its chart are attached\./);
    assert.match(JSON.stringify(reply.blocks), /Sprout \| local-stub\/web-chat-e2e/, 'with the footer a Slack DM reply carries');
    const [report, chart] = reply.files as Json[];
    assert.deepEqual(
      (reply.files as Json[]).map(({ token: _token, ...file }) => file),
      [
        { name: 'pipeline report.csv', type: 'text/plain', size: CSV.byteLength },
        { name: 'chart.png', type: 'image/png', size: PNG.byteLength, image: true },
      ],
    );
    for (const file of [report!, chart!]) assert.match(file.token, /^[0-9a-f]{32,}$/, 'an opaque token');
    assert.doesNotMatch(JSON.stringify(read), /Dweb_|\.file\./, 'no file id or channel id reaches the browser');
    assert.doesNotMatch(JSON.stringify(reply.blocks), /slack\.com|files\//, 'and the reply links no Slack file');

    const csv = await lane.file('owner', report!.token);
    assert.equal(csv.status, 200);
    assert.deepEqual([...csv.bytes], [...CSV]);
    assert.deepEqual(
      ['content-type', 'content-disposition', 'x-content-type-options', 'content-security-policy', 'cache-control', 'content-length']
        .map((name) => csv.headers.get(name)),
      [
        'application/octet-stream', 'attachment; filename="pipeline report.csv"; filename*=UTF-8\'\'pipeline%20report.csv', 'nosniff',
        'sandbox', 'private, no-store', String(CSV.byteLength),
      ],
    );
    const png = await lane.file('owner', chart!.token);
    assert.deepEqual([png.status, png.headers.get('content-type'), [...png.bytes]], [200, 'image/png', [...PNG]]);
    assert.match(png.headers.get('content-disposition') ?? '', /^attachment; /, 'an image is a download too when it is opened by itself');
    assert.deepEqual([png.headers.get('x-content-type-options'), png.headers.get('content-security-policy')], ['nosniff', 'sandbox']);
    const head = await lane.file('owner', chart!.token, { method: 'HEAD' });
    assert.deepEqual([head.status, head.bytes.byteLength, head.headers.get('content-type')], [200, 0, 'image/png']);

    assert.deepEqual(lane.sentToSlack().filter((method) => SLACK_FILE_CALL.test(method)), [], 'no file call left for Slack');
    assert.doesNotMatch(JSON.stringify(lane.wire()), /pipeline report|chart\.png|\.file\./, 'and no Slack request names a file');
    assert.deepEqual([count(lane, 'web_chat_files'), count(lane, 'web_chat_file_chunks')], [2, 2]);
    assert.deepEqual(
      lane.db.all('SELECT message_ts FROM web_chat_files').map((row) => typeof row.message_ts),
      ['string', 'string'], 'each file belongs to the reply that shares it',
    );
  });
});

// Defect caught: a file's token opening for someone else, in another conversation, or after the chat was cleared.
test('a file is served only to its conversation\'s person, in the live generation, by a token a read gave', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    lane.models.push(() => 'Hello.');
    await said(lane, conversation, 'Hello.');
    const [report] = (await attached(lane, conversation, 'Q3 “plan” (v2)\'s.csv')).messages.at(-1).files as Json[];
    const served = await lane.file('owner', report!.token);
    assert.deepEqual([served.status, served.headers.get('content-disposition')], [
      200, 'attachment; filename="Q3 _plan_ (v2)\'s.csv"; filename*=UTF-8\'\'Q3%20%E2%80%9Cplan%E2%80%9D%20%28v2%29%27s.csv',
    ], 'a later reply in the thread shares its files too, under a name no header parser misreads');

    assert.equal((await lane.file('token', report!.token)).status, 403, 'a personal token is no browser session');
    await opened(lane, 'member');
    assert.equal((await lane.file('member', report!.token)).status, 404, 'another person, who may chat with the Agent too');
    await opened(lane, 'owner', PRIVATE_AGENT);
    assert.equal((await lane.file('owner', report!.token, { agent: PRIVATE_AGENT })).status, 404, 'the person\'s other conversation');
    assert.equal((await lane.file('member', report!.token, { agent: PRIVATE_AGENT })).status, 403, 'an Agent the person may not chat with');
    const forged = `${report!.token.slice(0, -2)}${report!.token.endsWith('00') ? '11' : '00'}`;
    for (const token of [forged, 'ab'.repeat(40), '0']) {
      assert.equal((await lane.file('owner', token)).status, 404, `a token no read gave: ${token.slice(0, 8)}`);
    }
    const fileId = String(lane.db.get('SELECT file_id FROM web_chat_files ORDER BY created_at, file_id')!.file_id);
    assert.equal((await lane.admin('owner', `/admin/api/agents/${AGENT}/chat/files/${encodeURIComponent(fileId)}`)).status, 404,
      'the file\'s own id opens nothing');

    const next = await lane.request('owner', '/new', { key: 'new-1', body: { conversation } });
    assert.equal(next.status, 200, JSON.stringify(next.body));
    assert.equal((await lane.file('owner', report!.token)).status, 404, 'New chat retired the generation its token was made in');
    assert.deepEqual([count(lane, 'web_chat_files'), count(lane, 'web_chat_file_chunks')], [0, 0], 'and deleted the files with the conversation');
  });
});

// Defect caught: a turn still running at New chat writing a file into the cleared conversation.
test('a file staged after New chat is refused, and nothing of it is kept', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    let working!: (turn: ModelTurn) => void;
    const started = new Promise<ModelTurn>((resolve) => { working = resolve; });
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    let late: Json | undefined;
    lane.models.push(async (turn) => {
      working(turn);
      await finished;
      return 'Too late.';
    });
    const sent = await lane.request('owner', '/messages', { key: 'late-1', body: { conversation, text: 'Make the report.' } });
    assert.equal(sent.status, 200);
    const turn = await started;
    const next = await lane.request('owner', '/new', { key: 'new-1', body: { conversation } });
    assert.equal(next.status, 200, JSON.stringify(next.body));
    late = await turn.stageFile('report.csv', CSV);
    finish();

    assert.deepEqual([late.attached, late.reason], [false, 'unavailable'], JSON.stringify(late));
    await lane.settled('owner', next.body.conversation);
    assert.deepEqual([count(lane, 'web_chat_files'), count(lane, 'web_chat_file_chunks')], [0, 0]);
    assert.deepEqual(lane.sentToSlack().filter((method) => SLACK_FILE_CALL.test(method)), []);
  });
});

// Defect caught: an oversized file failing the turn, or a full conversation refusing with nothing the Agent can say.
test('a file over the limit, and a file in a conversation that is full, are refused with a reason the Agent can relay', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    const outcomes: Json[] = [];
    lane.models.push(async (turn) => {
      outcomes.push(await turn.stageFile('huge.bin', new Uint8Array(WEB_CHAT_FILE_MAX_BYTES + 1)));
      const { workspaceId, channelId } = turn.plan.conversation;
      // The conversation already holds all of what its files may use but the room of one ten-byte file.
      let earlier = WEB_CHAT_FILES_MAX_BYTES;
      while (webChatFileCharge(earlier) + webChatFileCharge(10) > WEB_CHAT_FILES_MAX_BYTES) earlier -= 1;
      lane.db.run(
        `INSERT INTO web_chat_files (workspace_id, channel_id, file_id, name, type, size, created_at) VALUES (?, ?, ?, 'earlier.bin', 'application/octet-stream', ?, ?)`,
        workspaceId, channelId, `${channelId}.file.${'a'.repeat(26)}`, earlier, Date.now(),
      );
      outcomes.push(await turn.stageFile('report.csv', CSV));
      outcomes.push(await turn.stageFile('tiny.txt', new TextEncoder().encode('ten bytes.')));
      return { text: 'The report is too large to attach here.', data: turn.staged() };
    });
    const read = await said(lane, conversation, 'Attach everything.');

    assert.deepEqual(outcomes, [
      { attached: false, reason: 'too-large', maxBytes: WEB_CHAT_FILE_MAX_BYTES },
      { attached: false, reason: 'unavailable', detail: 'chat_files_full' },
      { attached: true, byteLength: 10 },
    ]);
    assert.match(JSON.stringify(read.messages.at(-1).blocks), /The report is too large to attach here\./, 'the turn still answers');
    assert.deepEqual((read.messages.at(-1).files as Json[]).map(({ name }) => name), ['tiny.txt'], 'with the one file that fit');
  });
});

// Defect caught: a download saved under a name its chip did not show, or one that carries the conversation's id.
test('a file downloads under the name its chip shows, which is the name as written without the conversation\'s id', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    let channelId = '';
    lane.models.push(async (turn) => {
      ({ channelId } = turn.plan.conversation);
      const staged = await turn.stageFile(`notes <@U0GRACE001> ${channelId}.txt`, CSV);
      assert.equal(staged.attached, true, JSON.stringify(staged));
      return { text: 'The notes are attached.', data: turn.staged() };
    });
    const read = await said(lane, conversation, 'Send me the notes.');

    const [notes] = read.messages.at(-1).files as Json[];
    assert.match(channelId, /^Dweb_/);
    assert.equal(notes!.name, 'notes <@U0GRACE001> this chat.txt');
    const disposition = (await lane.file('owner', notes!.token)).headers.get('content-disposition') ?? '';
    assert.equal(disposition, `attachment; filename="${notes!.name}"; filename*=UTF-8''${encodeURIComponent(notes!.name)}`);
  });
});

test('a person shares a file with the Agent once, only in the current web chat', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    const body = { conversation, name: 'figures.csv', chunks: webChatFileChunks(CSV) };
    const staged = await lane.request('owner', '/upload', { key: 'upload-1', body });
    assert.equal(staged.status, 200, JSON.stringify(staged.body));
    const { upload } = staged.body;
    assert.deepEqual((await lane.request('owner', '/upload', { key: 'upload-1', body })).body, staged.body);
    assert.equal(count(lane, 'web_chat_files'), 1);
    assert.match(upload, /^[a-f0-9]+$/);
    assert.equal((await lane.file('owner', upload)).status, 404);
    const send = { key: 'share-1', body: { conversation, text: 'Read this file.', upload } };
    const other = await opened(lane, 'member');
    assert.equal((await lane.request('member', '/messages', { ...send, body: { ...send.body, conversation: other } })).status, 400);
    let content = '';
    lane.models.push(async ({ plan, signal }) => {
      const result = await normalizeSlackAttachments({
        fileIds: signal.attachmentFileIds ?? [], gateway: runAttachmentClient(undefined, plan, undefined),
      });
      const file = result.attachments[0];
      content = file?.kind === 'text' ? file.text : JSON.stringify(result.failures);
      return 'I read your file.';
    });
    assert.equal((await lane.request('owner', '/messages', send)).status, 200);
    const read = await lane.settled('owner', conversation);
    assert.match(content, /Acme,1200/);
    const file = read.messages[0].files[0];
    assert.equal(file.name, body.name);
    assert.deepEqual([...(await lane.file('owner', file.token)).bytes], [...CSV]);
    assert.equal((await lane.request('owner', '/messages', send)).status, 200);
    assert.equal((await lane.request('owner', '/messages', { ...send, body: { conversation, text: send.body.text } })).status, 409);
    assert.equal((await lane.request('owner', '/messages', { ...send, key: 'another' })).status, 400);
    assert.equal((await lane.request('owner', '/new', { key: 'reset', body: { conversation } })).status, 200);
    assert.equal(count(lane, 'web_chat_files'), 0);
    assert.doesNotMatch(JSON.stringify(lane.wire()), /figures\.csv|Acme|\.upload\./);
    assert.deepEqual(lane.sentToSlack().filter((method) => SLACK_FILE_CALL.test(method)), []);
  });
});

test('a staged upload expires before the sweep and a full-sized file fits only the upload route', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    const body = { conversation, name: 'large.txt', chunks: webChatFileChunks(new Uint8Array(WEB_CHAT_FILE_MAX_BYTES).fill(65)) };
    const request = { key: 'large-upload', body };
    assert.equal((await lane.request('owner', '/messages', request)).status, 413);
    const staged = await lane.request('owner', '/upload', request);
    assert.equal(staged.status, 200, JSON.stringify(staged.body));
    assert.equal((await lane.request('owner', '/upload', {
      key: 'oversize', body: { ...body, chunks: [...body.chunks, 'QQ=='] },
    })).status, 400);
    lane.db.run('UPDATE web_chat_files SET created_at = 0');
    const response = await lane.request('owner', '/messages', {
      key: 'expired', body: { conversation, text: '', upload: staged.body.upload },
    });
    assert.equal(response.status, 400);
    assert.equal(count(lane, 'web_chat_messages'), 0);
  });
});
