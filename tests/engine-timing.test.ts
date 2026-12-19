import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { emitDaemonTiming, EngineTiming, type EngineTrace } from '../src/sandbox/native/engine-timing.ts';

const refs = { turnRef: 'turn_' + '1'.repeat(24), launchRef: randomUUID() };

test('a trace caps completed spans, counts overflow once per span and flushes once', t => {
  const logs: EngineTrace[] = [];
  t.mock.method(console, 'info', (record: EngineTrace) => logs.push(record));
  const timing = new EngineTiming();
  for (let i = 0; i < 100; i++) {
    const end = timing.start('link', 'poll');
    end();
    end('error');
  }
  timing.flush('main', refs);
  timing.flush('main', refs);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.spans.length, 64);
  assert.equal(logs[0]!.dropped, 36);
  for (const span of logs[0]!.spans) {
    assert.deepEqual(Object.keys(span).sort(), ['endMs', 'name', 'outcome', 'phase', 'startMs']);
    assert.equal(span.outcome, 'ok');
  }
});

test('daemon timing crosses the link as numbers only and unknown phases are never logged', async t => {
  const logs: EngineTrace[] = [];
  t.mock.method(console, 'info', (record: EngineTrace) => logs.push(record));
  const timing = new EngineTiming(true);
  const listening = timing.start('boot', 'listening', 0);
  await timing.measure('boot', 'ca_trust', async () => {});
  listening();
  const snapshot = timing.snapshot();
  assert.ok(snapshot.every(Number.isFinite));
  emitDaemonTiming(refs, snapshot);
  emitDaemonTiming(refs, [1, 0, 400, 1, 2, 0]);
  emitDaemonTiming(refs, [1, 0, 1, 1, 2, NaN]);
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0]!.spans.map(s => s.phase), ['ca_trust', 'listening']);
  assert.equal(logs[0]!.spans[1]!.startMs, 0);
});

test('a broken log sink cannot reject an operation', async t => {
  t.mock.method(console, 'info', () => { throw new Error('unavailable'); });
  const timing = new EngineTiming();
  assert.equal(await timing.measure('boot', 'reserve', async () => 5), 5);
  timing.flush('companion', refs);
});
