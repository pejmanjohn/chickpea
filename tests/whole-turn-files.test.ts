import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { MAX_READS } from '../src/sandbox/antigravity/read-catalog.ts';
import { createReadSession, sessionCatalog } from '../src/sandbox/antigravity/read-session.ts';
import { isRecord } from '../src/security/content-validation.ts';
import { displayPath } from '../src/slack/archive-attachments.ts';
import { MAX_SLACK_ATTACHMENTS } from '../src/slack/attachment-file-ids.ts';
import type { GatewayAttachmentClient, GatewayAttachmentRead } from '../src/slack/gateway/client.ts';
import { FILE_PAGE_CHARACTERS, type ReadSlackFileResult } from '../src/slack/slack-file-tool.ts';
import { MAX_THREAD_FILES, READ_SLACK_FILE_TOOL_NAME as tool } from '../src/slack/thread-files.ts';
import { FILE_INCOMPLETE_REPLY, fileInventory, wholeTurnFileReaders } from '../src/slack/whole-turn-files.ts';
import { qualifiesAsTask } from '../src/usage/run-fees.ts';
import { buildZip, type ZipFixtureEntry } from './helpers/zip.ts';

type Policy = Parameters<typeof wholeTurnFileReaders>[0];
type Turn = Parameters<typeof fileInventory>[0];
const channelId = 'CMUSEUM01';
const a = 'F0DOME001', b = 'F0DOME002', c = 'F0DOME003';
const file = 'file:1';
const answer = 'The dome opens at noon.';
const signal = new AbortController().signal;
const allow = async () => true;

function uploads(...ids: string[]): Turn {
  return { channelId, attachments: ids.map(fileId => ({ fileId })), attachmentIntake: { status: 'ok', count: ids.length } };
}

function text(fileId: string, content: string): GatewayAttachmentRead {
  return {
    fileId, filename: 'hours.txt', contentType: 'text/plain', representation: 'text_original',
    bytes: new TextEncoder().encode(content),
  };
}

function archive(entries: ZipFixtureEntry[]): GatewayAttachmentRead {
  return { fileId: a, filename: 'map.zip', contentType: 'application/zip', representation: 'zip_original', bytes: buildZip(entries) };
}

function fixture(files: GatewayAttachmentRead[], overrides: Partial<Policy> = {}) {
  const downloads: string[] = [], admitted: string[] = [];
  const screens: Parameters<Policy['screen']>[0][] = [];
  const reviews: Parameters<Policy['review']>[0][] = [];
  const client: GatewayAttachmentClient = {
    async readAttachment(id, _limit, active) {
      active?.throwIfAborted();
      downloads.push(id);
      const source = files.find(entry => entry.fileId === id);
      assert(source);
      return source;
    },
  };
  const catalog = wholeTurnFileReaders({
    fileIds: fileInventory({ channelId }, files.map(entry => entry.fileId)).ids,
    client: async () => client, authorized: allow, confirmInventory: allow,
    async execute(call) { admitted.push(call.fileId); return call.read(); },
    async screen(call) { screens.push(call); return true; },
    async review(input) { reviews.push(input); return true; },
    ...overrides,
  });
  let sequence = 0;
  function prepare(args: Record<string, unknown>, remainingAfter = MAX_READS - sequence - 1) {
    return catalog.prepare(tool, args, { callId: 'open-' + sequence, remainingAfter });
  }
  async function read(args: Record<string, unknown>, remainingAfter?: number) {
    const run = prepare(args, remainingAfter);
    assert(run);
    sequence++;
    const result = await run(signal);
    assert(result.output.length <= 16_384);
    return { result, value: JSON.parse(result.output) as ReadSlackFileResult };
  }
  return { catalog, downloads, admitted, screens, reviews, prepare, read };
}

test('thread order determines handles, including an upload already present in the thread', () => {
  const turn = uploads(a, c);
  const previous = [b, a];
  const inventory = fileInventory(turn, previous);
  previous.reverse();
  turn.attachments![0]!.fileId = b;
  assert.deepEqual(inventory, { ids: [b, a, c], uploads: ['file:2', 'file:3'] });
  assert(Object.isFrozen(inventory.ids) && Object.isFrozen(inventory.uploads));
  assert.deepEqual(fileInventory({ channelId }, [a]), { ids: [a], uploads: [] });
  assert.deepEqual(fixture([]).catalog.tools, []);
});

test('a restored prompt or inconsistent attachment intake cannot supply a file inventory', () => {
  const unavailable = { message: 'File read unavailable.' };
  const ids = Array.from({ length: MAX_THREAD_FILES + 1 }, (_, i) => 'F0GALLERY' + i);
  for (const order of [undefined, [a, a], ids, ['hours.txt']]) {
    assert.throws(() => fileInventory(uploads(b), order), unavailable);
  }
  const rejected: Turn[] = [
    uploads(a, a), uploads('file:1'), uploads(...ids.slice(0, MAX_SLACK_ATTACHMENTS + 1)),
    { channelId, attachments: [{ fileId: a }] },
    { channelId, attachmentIntake: { status: 'ok', count: 0 } },
    { channelId, attachmentIntake: { status: 'ok', count: 1 } },
    { ...uploads(a), attachmentIntake: { status: 'ok', count: 2 } },
    { ...uploads(a), attachmentIntake: { status: 'too_many', count: 1 } },
    { ...uploads(a), attachmentIntake: { status: 'invalid_metadata', count: 1 } },
  ];
  for (const turn of rejected) assert.throws(() => fileInventory(turn, [b]), unavailable);
});

test('Web Chat admits uploads from this conversation only, and Slack never admits a web upload', () => {
  const web = 'Dweb_abcdefghijklmnop';
  const suffix = '.upload.' + '5'.repeat(32);
  const local = web + suffix;
  const here = { ...uploads(local), channelId: web };
  assert.deepEqual(fileInventory(here, [local]), { ids: [local], uploads: [file] });
  for (const wrong of [a, 'Dweb_ponmlkjihgfedcba' + suffix, local + '0', web + '.file.' + 'b'.repeat(26)]) {
    assert.throws(() => fileInventory({ ...uploads(wrong), channelId: web }, []));
    assert.throws(() => fileInventory(here, [wrong]));
  }
  assert.throws(() => fileInventory(uploads(local), []));
  assert.throws(() => fileInventory({ channelId }, [local]));
});

test('only advertised handles can be prepared, with no access to file IDs, pictures or arbitrary offsets', () => {
  const f = fixture([text(a, answer)]);
  assert.deepEqual(f.catalog.tools.map(entry => entry.name), [tool]);
  const { properties } = f.catalog.tools[0]!.inputSchema;
  assert(isRecord(properties) && isRecord(properties.file));
  assert.deepEqual(properties.file.enum, [file]);
  assert.doesNotMatch(JSON.stringify(f.catalog.tools), /F0DOME|hours\.txt|opens at noon/);
  for (const args of [
    {}, { file: a }, { file: 'hours.txt' }, { file: 'file:01' }, { file: 'file:2' }, { file: [file] },
    { file, view: true }, { file, page: 1 }, { file, path: 'hours.txt' }, { file, offset: '0' },
    { file, offset: 1 }, { file, offset: -1 }, { file, offset: 0.5 }, { file, extra: true },
  ]) assert.equal(f.prepare(args), undefined);
  assert(f.prepare({ file }));
  assert.deepEqual([f.admitted, f.downloads, f.screens], [[], [], []]);
});

test('same-name files keep their original IDs through admission, screening and one combined answer', async () => {
  const f = fixture([text(a, 'Noon'), text(b, 'Five')], { fileIds: fileInventory(uploads(a), [b]).ids });
  const args: { file: string } = { file };
  const run = f.catalog.prepare(tool, args, { callId: 'before-edit', remainingAfter: MAX_READS - 1 });
  assert(run);
  args.file = 'file:2';
  const first = await run(signal);
  const second = await f.read(args, MAX_READS - 2);
  assert.equal(JSON.parse(first.output).text, 'Five');
  assert.deepEqual(second.value, { ok: true, file: 'file:2', name: 'hours.txt', kind: 'text', text: 'Noon' });
  assert(first.reviewReply);
  assert.equal(await first.reviewReply(answer, signal), false);
  assert(second.result.reviewReply && await second.result.reviewReply(answer, signal));
  assert.deepEqual(f.downloads, [b, a]);
  assert.deepEqual(f.admitted, [b, a]);
  const evidence = [{ fileId: b, args: { file }, output: first.output }, { fileId: a, args, output: second.result.output }];
  assert.deepEqual(f.screens.map(({ fileId, args, raw }) => ({ fileId, args, output: raw })), evidence);
  assert.deepEqual(f.reviews.map(review => review.reads), [evidence]);
  assert.equal(qualifiesAsTask({ kind: 'interactive', repositoryShell: false },
    { kind: 'tool', toolName: tool, descriptor: undefined }), false);
});

test('whole JSON pages preserve escaped text and Unicode across the ordinary reader page boundary', async () => {
  const source = '🌙'.repeat(12_000) + '\n"\\\t'.repeat(2_500) + '🌞'.repeat(11_000) + ' end';
  assert(source.length > FILE_PAGE_CHARACTERS);
  const f = fixture([text(a, source), text(b, 'Other')]);
  let received = '';
  for (;;) {
    const offset = received.length;
    const { result, value } = await f.read(offset ? { file, offset } : { file });
    assert(value.ok && 'text' in value && value.text.length && value.text.isWellFormed());
    const page = f.screens.at(-1)!;
    assert.equal(page.output, result.output);
    assert.equal(JSON.parse(page.raw).text, source.slice(offset, offset + FILE_PAGE_CHARACTERS));
    received += value.text;
    if (value.nextOffset === undefined) {
      assert(result.reviewReply && await result.reviewReply(answer, signal));
      break;
    }
    assert.equal(value.nextOffset, received.length);
    assert(result.more && !result.reviewReply);
    assert.equal(f.prepare({ file }), undefined);
    assert.equal(f.prepare({ file, offset: received.length + 1 }), undefined);
    assert.equal(f.prepare({ file: 'file:2', offset: received.length }), undefined);
  }
  assert.equal(received, source);
  assert.deepEqual(f.downloads, [a]);
  assert.deepEqual(f.reviews[0]?.reads.map(read => read.output), f.screens.map(page => page.output));
});

test('only an exact path from this screened archive listing can start or continue a member read', async () => {
  const path = 'exhibits/hours.txt', other = 'exhibits/closures.txt';
  const long = 'z'.repeat(265) + '.txt';
  const content = 'Dome ' + '🪐'.repeat(9_000);
  const zip = archive([{ path, content, method: 0 }, { path: other, content: 'None' }, { path: long, content: 'Long' }]);
  const f = fixture([zip, { ...zip, fileId: b }]);
  assert.equal(f.prepare({ file, path }), undefined);
  const listing = await f.read({ file });
  assert(listing.value.ok && 'listing' in listing.value && listing.value.listing.includes(path));
  assert(!listing.value.listing.includes('🪐'));
  for (const guess of ['hours.txt', long, displayPath(long)]) assert.equal(f.prepare({ file, path: guess }), undefined);
  assert.equal(f.prepare({ file: 'file:2', path }), undefined);
  const first = await f.read({ file, path });
  assert(first.result.more && first.value.ok && 'text' in first.value && first.value.nextOffset);
  const offset = first.value.nextOffset;
  assert.equal(f.prepare({ file, offset }), undefined);
  assert.equal(f.prepare({ file, path: other, offset }), undefined);
  const last = await f.read({ file, path, offset });
  assert(last.value.ok && 'text' in last.value && !last.value.nextOffset);
  assert.equal(first.value.text + last.value.text, content);
  assert(last.result.reviewReply && await last.result.reviewReply(answer, signal));
  assert.deepEqual(f.reviews[0]?.reads.map(read => read.args), [{ file }, { file, path }, { file, path, offset }]);
  assert.deepEqual(f.downloads, [a]);
});

test('an evicted zip produces a reviewed incomplete answer through the real session', async t => {
  for (const args of [{ file }, { file, path: 'hall.txt' }]) {
    const f = fixture([archive([{ path: 'hall.txt', content: answer }]), text(b, 'B'), text(c, 'C')]);
    const session = createReadSession(f.catalog, { signal, authorize: allow });
    t.after(session.close);
    const guest = sessionCatalog(session.descriptor, session.exchange);
    let sequence = 0;
    async function invoke(input: Record<string, unknown>) {
      const execute = guest.prepare(tool, input, { callId: 'read-' + (++sequence), remainingAfter: MAX_READS - sequence });
      assert(execute);
      return execute(signal);
    }
    await invoke({ file });
    await invoke({ file: 'file:2' });
    await invoke({ file: 'file:3' });
    const result = await invoke(args);
    assert.equal(JSON.parse(result.output).error, FILE_INCOMPLETE_REPLY);
    assert(result.replyOnly && result.reviewReply && await result.reviewReply(FILE_INCOMPLETE_REPLY, signal));
    assert(session.approved(FILE_INCOMPLETE_REPLY));
    assert.deepEqual(f.downloads, [a, b, c]);
    assert.equal(f.reviews[0]?.reads.length, 4);
  }
});

test('a reader cannot release a rewritten or declined archive listing or prepare its members', async () => {
  const path = 'show.txt';
  for (const rewrite of [false, true]) {
    const f = fixture([archive([{ path, content: answer }])], rewrite
      ? { execute: async ({ read }) => (await read()) + ' ' }
      : { screen: async () => false });
    await assert.rejects(f.read({ file }));
    assert.equal(f.prepare({ file, path }), undefined);
    assert.deepEqual(f.downloads, [a]);
    assert.deepEqual(f.reviews, []);
  }
});

test('a withdrawn inventory prevents starting a read or returning a newly screened result', async () => {
  for (const deniedInitially of [true, false]) {
    let current = !deniedInitially;
    const f = fixture([text(a, answer)], {
      confirmInventory: async () => current,
      async screen() { current = false; return true; },
    });
    await assert.rejects(f.read({ file }));
    assert.deepEqual(f.admitted, deniedInitially ? [] : [a]);
    assert.deepEqual(f.downloads, f.admitted);
    assert.deepEqual(f.reviews, []);
  }
});

test('a changed grant blocks even a cached continuation, and a new turn starts with no earlier pages', async () => {
  let grant = [a, b];
  const f = fixture([text(a, 'x'.repeat(18_000)), text(b, 'Other')], {
    confirmInventory: async ids => isDeepStrictEqual(ids, grant),
  });
  const { result, value } = await f.read({ file });
  assert(result.more && value.ok && 'text' in value && value.nextOffset);
  const offset = value.nextOffset;
  grant = [b, a];
  await assert.rejects(f.read({ file, offset }));
  assert.deepEqual(f.admitted, [a]);
  assert.deepEqual(f.reviews, []);
  const fresh = fixture([text(a, answer)]);
  assert.equal(fresh.prepare({ file, offset }), undefined);
  assert.equal(JSON.parse((await fresh.read({ file })).result.output).text, answer);
  assert.deepEqual(fresh.downloads, [a]);
});

test('losing the ordered grant or live access during answer review withholds the reply', async t => {
  for (const loss of ['inventory', 'access', 'review']) {
    let reviewed = false;
    const f = fixture([text(a, answer)], {
      authorized: async () => !reviewed || loss !== 'access',
      confirmInventory: async () => !reviewed || loss !== 'inventory',
      async review() { reviewed = true; return loss !== 'review'; },
    });
    const host = createReadSession(f.catalog, { signal, authorize: allow });
    t.after(host.close);
    const guest = sessionCatalog(host.descriptor, host.exchange);
    const run = guest.prepare(tool, { file }, { callId: 'hours', remainingAfter: MAX_READS - 1 });
    assert(run);
    const { reviewReply } = await run(signal);
    assert(reviewReply);
    await assert.rejects(async () => reviewReply(answer, signal), /Read session unavailable/);
    assert(reviewed && !host.approved(answer));
  }
});

test('an oversized listing or an unfinished last read allows only the host-approved incomplete reply', async () => {
  const largeZip = archive(Array.from({ length: 100 }, (_, i) => ({ path: 'x'.repeat(170) + i + '.md', method: 0 })));
  for (const source of [largeZip, text(a, 'z'.repeat(35_000))]) {
    for (const [proposed, accepted] of [[answer, true], [FILE_INCOMPLETE_REPLY, false], [FILE_INCOMPLETE_REPLY, true]] as const) {
      const seen: string[] = [];
      const f = fixture([source], { async review({ text }) { seen.push(text); return accepted; } });
      let page = await f.read({ file }, source === largeZip ? MAX_READS - 1 : 1);
      if (source !== largeZip) {
        assert(page.result.more && page.value.ok && 'text' in page.value && page.value.nextOffset);
        page = await f.read({ file, offset: page.value.nextOffset }, 0);
      }
      const { result, value } = page;
      assert.deepEqual(value, { ok: false, error: FILE_INCOMPLETE_REPLY });
      assert(result.replyOnly && result.reviewReply);
      assert.equal(f.screens.at(-1)?.output, result.output);
      assert(f.screens.at(-1)!.raw.length > 16_384);
      assert.equal(await result.reviewReply(proposed, signal), proposed === FILE_INCOMPLETE_REPLY && accepted);
      assert.deepEqual(seen, proposed === FILE_INCOMPLETE_REPLY ? [proposed] : []);
    }
  }
});
