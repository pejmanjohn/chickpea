import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

// @ts-expect-error Executable helpers are JavaScript.
import { candidate, writeUpdate } from '../scripts/update-engines.mjs';
// @ts-expect-error Executable helpers are JavaScript.
import { checkedPins, generatedEngines, pinFile } from '../scripts/lib/engine-pins.mjs';

test('Claude follows stable only, including when the tag moves backwards', () => {
  const registry = { 'dist-tags': { stable: '2.1.9', latest: '2.1.11' }, versions: { '2.1.9': {}, '2.1.11': {} } };
  for (const pinned of ['2.1.8', '2.1.9', '2.1.10']) {
    assert.deepEqual(candidate('claude-code', pinned, registry), { pinned, candidate: '2.1.9', due: pinned === '2.1.8',
      ...(pinned === '2.1.10' && { status: 'older' }) });
  }
  assert.throws(() => candidate('claude-code', '2.1.8', { ...registry, 'dist-tags': { stable: '2.1.12-beta' } }));
});

test('Codex uses numeric release order and an inclusive 24-hour cutoff, ignoring alpha and platform packages', () => {
  const now = Date.parse('2026-01-03T00:00Z');
  const time = { '0.10.0': '2026-01-02T00:00Z', '0.11.0': '2026-01-02T00:00:00.001Z',
    '0.9.1': '2026-01-01', '0.12.0-alpha.1': '2026-01-01', '0.11.0-linux-x64': '2026-01-01' };
  const versions = Object.fromEntries(Object.keys(time).map(v => [v, {}]));
  assert.deepEqual(candidate('codex', '0.9.1', { versions, time }, now), { pinned: '0.9.1', candidate: '0.10.0', due: true });
  assert.equal(candidate('codex', '0.11.0', { versions, time }, now).status, 'older');
  assert.throws(() => candidate('codex', '0.9.1', { versions, time: {} }, now));
  assert.throws(() => candidate('codex', '0.9.1', { versions: {}, time }, now));
});

test('the current pins reproduce all generated literals and a new Codex pin changes only its own inputs', () => {
  const root = join(import.meta.dirname, '..');
  const pins = checkedPins(root);
  const next = { ...pins, codex: { version: '1.2.3', archive: 'a'.repeat(64), binary: 'b'.repeat(64) } };
  const generated = generatedEngines(root, next);
  for (const [file, contents] of Object.entries(generated)) {
    const before = readFileSync(join(root, file), 'utf8');
    const prefix = file.endsWith('driver.ts') ? 'chickpea/' : '';
    assert.equal(contents, before.replace(prefix + pins.codex.version, prefix + next.codex.version)
      .replace(pins.codex.archive, next.codex.archive).replace(pins.codex.binary, next.codex.binary));
  }
  assert.throws(() => generatedEngines(root, { ...pins, codex: { ...next.codex, version: '1.2.3-alpha' } }));
});

test('deprecated versions cannot become pins, even under the Claude stable tag', () => {
  const versions = { '1.0.1': {}, '1.0.2': { deprecated: 'withdrawn' } };
  const registry = { 'dist-tags': { stable: '1.0.2' }, versions, time: { '1.0.1': '2026-01-01', '1.0.2': '2026-01-02' } };
  assert.deepEqual(candidate('claude-code', '1.0.0', registry),
    { pinned: '1.0.0', candidate: '1.0.2', due: false, status: 'deprecated' });
  assert.equal(candidate('codex', '1.0.0', registry, Date.parse('2026-01-05')).candidate, '1.0.1');
});

test('an interrupted write cannot advance the pins before the last generated file', t => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-engine-update-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, pinFile);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'old');
  const files = { 'package.json': 'first', 'missing/lockfile': 'last' };
  const pins = { codex: { version: '1.0.0' } };
  assert.throws(() => writeUpdate(dir, files, pins), { code: 'ENOENT' });
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), 'first');
  assert.equal(readFileSync(path, 'utf8'), 'old');
  mkdirSync(join(dir, 'missing'));
  writeUpdate(dir, files, pins);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), pins);
});
