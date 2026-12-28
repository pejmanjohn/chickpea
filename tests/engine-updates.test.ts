import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// @ts-expect-error Executable helpers are JavaScript.
import { candidate } from '../scripts/update-engines.mjs';
// @ts-expect-error Executable helpers are JavaScript.
import { checkedPins, generatedEngines } from '../scripts/lib/engine-pins.mjs';

test('Claude follows stable only, including when the tag moves backwards', () => {
  const registry = { 'dist-tags': { stable: '2.1.9', latest: '2.1.11' }, versions: { '2.1.9': {}, '2.1.11': {} } };
  for (const pinned of ['2.1.8', '2.1.9', '2.1.10']) {
    assert.deepEqual(candidate('claude-code', pinned, registry), { pinned, candidate: '2.1.9', due: pinned === '2.1.8' });
  }
  assert.throws(() => candidate('claude-code', '2.1.8', { ...registry, 'dist-tags': { stable: '2.1.12-beta' } }));
});

test('Codex uses numeric release order and an inclusive 24-hour cutoff, ignoring alpha and platform packages', () => {
  const now = Date.parse('2026-01-03T00:00Z');
  const time = { '0.10.0': '2026-01-02T00:00Z', '0.11.0': '2026-01-02T00:00:00.001Z',
    '0.9.1': '2026-01-01', '0.12.0-alpha.1': '2026-01-01', '0.11.0-linux-x64': '2026-01-01' };
  const versions = Object.fromEntries(Object.keys(time).map(v => [v, {}]));
  assert.deepEqual(candidate('codex', '0.9.1', { versions, time }, now), { pinned: '0.9.1', candidate: '0.10.0', due: true });
  assert.equal(candidate('codex', '0.11.0', { versions, time }, now).due, false);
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
