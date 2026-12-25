import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import * as v from 'valibot';
import { emitDriverFailure, emitProcessExit, emitDaemonTiming, EngineTiming, type EngineTrace } from '../src/sandbox/native/engine-timing.ts';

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

test('v6 timing stays numeric for old companions and the old Codex phase and reason indices still decode', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const info = t.mock.method(console, 'info', () => {});
  const oldFailure = [100, 0, 1038, 4, 16, 0]; // protocol, process
  emitDriverFailure(refs, oldFailure);
  emitProcessExit(refs, oldFailure);
  assert.deepEqual(warn.mock.calls[0]!.arguments, [
    { event: 'chickpea.codex.failure', ...refs, errorCode: 'codex_protocol', reason: 'process' },
  ]);
  assert.equal(info.mock.calls.length, 0);
  const timing = new EngineTiming();
  timing.driverFailure('codex_protocol', 'process');
  assert.equal(timing.snapshot()[2], 1038);
  timing.driverFailure('claude_status', 'catalog');
  timing.processExit(1, null, 'before_request');
  const legacy = v.strictObject({ v: v.literal(6), boot: v.string(), ok: v.literal(true), reply: v.unknown(),
    timing: v.exactOptional(v.pipe(v.array(v.number()), v.maxLength(258))) });
  const reply = { progress: { kind: 'stopped' } };
  const body = v.parse(legacy, { v: 6, boot: 'boot', ok: true, reply, timing: timing.snapshot() });
  assert.deepEqual(body.reply, reply);
  assert.equal(body.timing![6], 1044);
  const corrupt = body.timing!.slice();
  corrupt[corrupt.length - 1] = 999;
  emitProcessExit(refs, corrupt);
  emitDriverFailure(refs, corrupt);
  assert.equal(warn.mock.calls.length, 1);
  assert.equal(info.mock.calls.length, 0);
});

test('a replacement keeps the boot trace but cannot inherit a prior failure after companion eviction', t => {
  const timing = new EngineTiming();
  timing.start('boot', 'listening')();
  timing.driverFailure('claude_result', 'error_result');
  timing.processExit(1, null, 'during_request');
  timing.beginDriver();
  const warn = t.mock.method(console, 'warn', () => {});
  const info = t.mock.method(console, 'info', () => {});
  const data = timing.snapshot();
  assert.equal(emitDriverFailure(refs, data), undefined);
  assert.equal(emitProcessExit(refs, data), undefined);
  assert.equal(warn.mock.calls.length, 0);
  assert.equal(info.mock.calls.length, 0);
  emitDaemonTiming(refs, data);
  assert.deepEqual(info.mock.calls[0]!.arguments[0].spans.map((s: { phase: string }) => s.phase), ['listening']);
});
