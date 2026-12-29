import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SLACK_READ_NOTICE } from '../src/slack/reading/service.ts';
import { fitCanvasPage } from '../src/slack/whole-turn-canvas-page.ts';

const limit = 16_384;
function ordinary(content: string, offset = 0, totalCharacters = offset + content.length) {
  const end = offset + content.length;
  return {
    status: 'read',
    canvas: { id: 'FGARDEN', title: 'Picnic 🥕', link: 'https://example.slack.com/docs/TDEMO/FGARDEN' },
    conversation: { id: 'CGARDEN', name: 'garden', kind: 'private_channel', current: false },
    content, offset, ...(end < totalCharacters ? { nextOffset: end } : {}), totalCharacters,
    notice: SLACK_READ_NOTICE,
  };
}

test('fitting pages pass through unchanged, including empty documents and ordinary continuations', () => {
  for (const page of [ordinary(''), ordinary('🌽', 7), ordinary('🌽', 7, 10)]) {
    const output = JSON.stringify(page);
    assert.deepEqual(fitCanvasPage(output, page.offset, output.length),
      page.nextOffset === undefined ? { output } : { output, nextOffset: page.nextOffset });
  }
});

test('a shortened final page preserves metadata and resumes at a complete character', () => {
  const source = 'a'.repeat(19_000);
  const cut = fitCanvasPage(JSON.stringify(ordinary(source)), 0, limit).nextOffset;
  assert(cut);
  const prefix = source.slice(0, cut - 1);
  const content = prefix + '🥕' + source.slice(cut + 1);
  const { output, nextOffset } = fitCanvasPage(JSON.stringify(ordinary(content)), 0, limit);
  assert.equal(output.length, limit - 1);
  assert.equal(nextOffset, prefix.length);
  assert.deepEqual(JSON.parse(output), ordinary(prefix, 0, content.length));
  const rest = JSON.stringify(ordinary(content.slice(nextOffset), nextOffset));
  assert.deepEqual(fitCanvasPage(rest, nextOffset, limit), { output: rest });
});

test('escaped JSON and continuation digits affect the limit while offsets count original UTF-16 units', () => {
  const prefix = '"\\\n\t🍋e\u0301';
  const original = JSON.stringify(ordinary(prefix + 'another paragraph', 94, 200));
  const expected = ordinary(prefix, 94, 200);
  const budget = JSON.stringify(expected).length;
  const result = fitCanvasPage(original, 94, budget);
  assert.equal(result.output.length, budget);
  assert.equal(result.nextOffset, 94 + prefix.length);
  assert.deepEqual(JSON.parse(result.output), expected);
});

test('the full notice, metadata and at least one whole character must fit on a partial page', () => {
  const content = '🍋' + 'a'.repeat(200);
  const raw = JSON.stringify(ordinary(content));
  const min = JSON.stringify(ordinary('🍋', 0, content.length)).length;
  assert.throws(() => fitCanvasPage(raw, 0, min - 1), /Unavailable/);
  assert.equal(fitCanvasPage(raw, 0, min).nextOffset, 2);
  for (const text of ['', '🍋']) {
    const page = JSON.stringify(ordinary(text));
    assert.throws(() => fitCanvasPage(page, 0, page.length - 1), /Unavailable/);
  }
});

test('rejects malformed, failed or inconsistent reads even when the original output fits', () => {
  const page = ordinary('abc');
  for (const invalid of [
    null, [], { ...page, status: 'not_read' }, { ...page, notice: '' },
    { ...page, canvas: null }, { ...page, canvas: { id: 'invalid' } },
    { ...page, conversation: {} }, { ...page, conversation: { ...page.conversation, kind: 'dm' } },
    { ...page, offset: 1 }, { ...page, content: 123 }, { ...page, content: 'ab\ud800' },
    { ...page, totalCharacters: 2 }, { ...page, totalCharacters: 4 },
    { ...page, nextOffset: 3 }, { ...page, totalCharacters: 4, nextOffset: 2 },
    ordinary('', 0, 5), ordinary('abc', 0, 4.5), ordinary('abc', 0, Number.MAX_SAFE_INTEGER + 1),
  ]) {
    assert.throws(() => fitCanvasPage(JSON.stringify(invalid), 0, limit), /Unavailable/);
  }
  assert.throws(() => fitCanvasPage('incomplete JSON', 0, limit), /Unavailable/);
  assert.throws(() => fitCanvasPage(JSON.stringify(ordinary('', 2)), 2, limit), /Unavailable/);
  for (const offset of [-1, 0.5]) {
    assert.throws(() => fitCanvasPage(JSON.stringify(ordinary('abc', offset, 6)), offset, limit), /Unavailable/);
  }
  for (const budget of [0, -1, 1024.5, NaN, Infinity]) {
    assert.throws(() => fitCanvasPage(JSON.stringify(page), 0, budget), /Unavailable/);
  }
});
