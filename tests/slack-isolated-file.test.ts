import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayPath, MAX_LISTED_ARCHIVE_ENTRIES } from '../src/slack/archive-attachments.ts';
import type { GatewayAttachmentClient, GatewayAttachmentRead } from '../src/slack/gateway/client.ts';
import { createIsolatedFileReader, FILE_PAGE_CHARACTERS } from '../src/slack/slack-file-tool.ts';
import { fileHandleIds } from '../src/slack/thread-files.ts';
import { makeTextPdf } from './helpers/pdf.ts';
import { buildZip, type ZipFixtureEntry } from './helpers/zip.ts';

const signal = new AbortController().signal;
const first = 'F0FIRST0001', second = 'F0SECOND001', third = 'F0THIRD0001';
const file = 'file:1', path = 'guide/notes.md';

function text(fileId: string, content: string): GatewayAttachmentRead {
  return {
    fileId, filename: 'notes.md', representation: 'text_original', contentType: 'text/markdown',
    bytes: new TextEncoder().encode(content),
  };
}

function zip(entries: ZipFixtureEntry[]): GatewayAttachmentRead {
  return {
    fileId: first, filename: 'guide.zip', representation: 'zip_original', contentType: 'application/zip',
    bytes: buildZip(entries),
  };
}

function fixture(files: Record<string, GatewayAttachmentRead>) {
  const calls: string[] = [];
  const client: GatewayAttachmentClient = {
    async readAttachment(id, _limit, active, accept) {
      active?.throwIfAborted();
      assert.deepEqual(accept, ['text_original', 'pdf_original', 'slack_pdf_conversion', 'zip_original']);
      calls.push(id);
      const source = files[id];
      assert(source);
      return source;
    },
  };
  const open = () => createIsolatedFileReader({ fileIds: fileHandleIds(Object.keys(files), []), client: async () => client });
  return { open, calls };
}

test('a continuation needs the original open file, even between readers of the same handle and ID', async () => {
  const files = {
    [first]: text(first, 'a'.repeat(FILE_PAGE_CHARACTERS - 1) + '🌱 end'),
    [second]: text(second, 'other'), [third]: text(third, 'last'),
  };
  const { open, calls } = fixture(files);
  const read = open();
  await assert.rejects(read({ file, offset: 1 }, signal));
  await assert.rejects(read({ file: first }, signal));
  assert.deepEqual(calls, []);
  const page = await read({ file }, signal);
  assert.equal(page.listedPaths, undefined);
  const offset = FILE_PAGE_CHARACTERS - 1;
  assert.equal(JSON.parse(page.raw).nextOffset, offset);
  files[first] = text(first, 'New contents');
  const next = open();
  await assert.rejects(next({ file, offset }, signal));
  assert.equal(JSON.parse((await next({ file }, signal)).raw).text, 'New contents');
  assert.equal(JSON.parse((await read({ file, offset }, signal)).raw).text, '🌱 end');
  await read({ file: 'file:2' }, signal);
  await read({ file: 'file:3' }, signal);
  assert.equal(read.canRead(file), true);
  await assert.rejects(read({ file, offset }, signal));
  assert.deepEqual(calls, [first, first, second, third]);
});

test('only exact unambiguous displayed zip paths are offered, and the reader owns its original bytes', async () => {
  const long = 'x'.repeat(260) + '.txt';
  const formatted = 'show\u200bcase.md';
  const source = zip([
    { path, content: 'Crew briefing' },
    { path: long, content: 'Long name' },
    { path: formatted, content: 'Hidden character' },
    { path: displayPath(formatted), content: 'Literal replacement' },
    { path: 'repeat.md', content: 'First copy' },
    { path: 'repeat.md', content: 'Second copy' },
    { path: 'readme.txt', content: 'Welcome' },
  ]);
  const { open, calls } = fixture({ [first]: source });
  const read = open();
  await assert.rejects(read({ file, path }, signal));
  assert.deepEqual(calls, []);
  const { raw, listedPaths } = await read({ file }, signal);
  const listing: string = JSON.parse(raw).listing;
  assert(listing.includes(path) && listing.includes(displayPath(long)) && !listing.includes('Crew briefing'));
  assert.deepEqual(listedPaths, [path, 'readme.txt']);
  assert(Object.isFrozen(listedPaths));
  for (const other of [long, displayPath(long), formatted, displayPath(formatted), 'repeat.md', 'notes.md']) {
    await assert.rejects(read({ file, path: other }, signal));
  }
  source.bytes.fill(0);
  const member = await read({ file, path }, signal);
  assert.deepEqual(JSON.parse(member.raw), {
    ok: true, file, path, kind: 'text', name: 'guide.zip', text: 'Crew briefing',
  });
  assert.equal(member.listedPaths, undefined);
  assert.deepEqual(calls, [first]);
});

test('a literal ellipsis path and its matching shortened display name are both withheld in either order', async () => {
  const prefix = 'x'.repeat(255);
  const literal = prefix + '…', long = prefix + 'extra.md';
  assert.equal(displayPath(long), literal);
  for (const names of [[literal, long], [long, literal]]) {
    const read = fixture({ [first]: zip([...names, path].map(name => ({ path: name, content: 'Meeting notes' }))) }).open();
    const { listedPaths, raw } = await read({ file }, signal);
    assert.equal(JSON.parse(raw).listing.split(literal).length - 1, 2);
    assert.deepEqual(listedPaths, [path]);
    for (const name of names) await assert.rejects(read({ file, path: name }, signal));
  }
});

test('members past the listing limit cannot be opened by guessing the original path', async () => {
  const entries = Array.from({ length: MAX_LISTED_ARCHIVE_ENTRIES + 1 }, (_, index) => ({
    path: 'entry-' + index + '.txt', content: 'File ' + index, method: 0,
  }));
  const read = fixture({ [first]: zip(entries) }).open();
  const { listedPaths } = await read({ file }, signal);
  assert.deepEqual(listedPaths, entries.slice(0, MAX_LISTED_ARCHIVE_ENTRIES).map(entry => entry.path));
  await assert.rejects(read({ file, path: entries.at(-1)!.path }, signal));
});

test('an evicted listing cannot be reopened over a replacement archive with the same paths', async () => {
  const files = { [first]: zip([{ path, content: 'Original' }]), [second]: text(second, 'B'), [third]: text(third, 'C') };
  const { open, calls } = fixture(files);
  const read = open();
  assert.equal(read.canRead(first), false);
  assert.equal(read.canRead('file:4'), false);
  assert.equal(read.canRead(file), true);
  assert.deepEqual((await read({ file }, signal)).listedPaths, [path]);
  await read({ file: 'file:2' }, signal);
  assert.equal(read.canRead(file), true);
  await read({ file: 'file:3' }, signal);
  files[first] = zip([{ path, content: 'Replacement' }]);
  assert.equal(read.canRead(file), false);
  await assert.rejects(read({ file, path }, signal));
  assert.equal(read.canRead(file), false);
  await assert.rejects(read({ file }, signal));
  assert.deepEqual(calls, [first, second, third]);
  const fresh = open();
  assert.equal(fresh.canRead(file), true);
  await fresh({ file }, signal);
  assert.equal(JSON.parse((await fresh({ file, path }, signal)).raw).text, 'Replacement');
});

test('the isolated reader keeps PDF text, Office conversion notes and ordinary download refusals', async () => {
  const pdf: GatewayAttachmentRead = {
    fileId: first, filename: 'agenda.pdf', representation: 'pdf_original', contentType: 'application/pdf',
    bytes: makeTextPdf(['Morning', 'Evening']),
  };
  const read = fixture({
    [first]: pdf,
    [second]: { ...pdf, fileId: second, filename: 'agenda.docx', representation: 'slack_pdf_conversion' },
    [third]: text(first, 'Wrong file'),
  }).open();
  const pages = '--- Page 1 of 2 ---\nMorning\n--- Page 2 of 2 ---\nEvening';
  assert.deepEqual(JSON.parse((await read({ file }, signal)).raw), {
    ok: true, file, kind: 'pdf', name: 'agenda.pdf', text: pages,
  });
  assert.deepEqual(JSON.parse((await read({ file: 'file:2' }, signal)).raw), {
    ok: true, file: 'file:2', kind: 'document', name: 'agenda.docx', text: pages,
    note: "This is the text of Slack's PDF copy of the file, so layout and formulas may be missing.",
  });
  const result = JSON.parse((await read({ file: 'file:3' }, signal)).raw);
  assert.equal(result.ok, false);
  assert.match(result.error, /could not download/);
});

test('an aborted read requests nothing and an unexpected picture never reaches the response', async () => {
  const { open, calls } = fixture({ [first]: {
    fileId: first, filename: 'picture.png', contentType: 'image/png', representation: 'image_original',
    bytes: Uint8Array.of(137, 80, 78, 71),
  } });
  const read = open();
  await assert.rejects(read({ file }, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(calls, []);
  const { raw, listedPaths } = await read({ file }, signal);
  assert.equal(listedPaths, undefined);
  assert.equal(JSON.parse(raw).ok, false);
  assert.deepEqual(calls, [first]);
});
