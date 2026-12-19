import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAssistantMessageEventStream, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { forwardFirstWord } from '../src/slack/first-word.ts';
import { AnswerReleaseShadow } from '../src/slack/answer-release.ts';
import { TurnLatencyTracker } from '../src/observability/runtime-latency.ts';

function batch() {
  const source = createAssistantMessageEventStream();
  const target = createAssistantMessageEventStream();
  const abort = new AbortController();
  const done = forwardFirstWord(source, target, abort.signal);
  const parts: string[] = [];
  const collect = (async () => {
    for await (const event of target) if (event.type === 'text_delta') parts.push(event.delta);
  })();
  const delta = (text: string, contentIndex = 0) => source.push({
    type: 'text_delta', delta: text, contentIndex, partial: fauxAssistantMessage(text),
  });
  const finish = async (error = false) => {
    const message = fauxAssistantMessage('final');
    if (error) source.push({ type: 'error', reason: 'error', error: { ...message, stopReason: 'error' } });
    else source.push({ type: 'done', reason: 'stop', message });
    source.end();
    await Promise.all([done, collect]);
    assert.deepEqual((await target.result()).usage, message.usage);
  };
  return { source, delta, abort, parts, finish };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('the first contiguous word reaches Flue together, with no change to later bytes or block boundaries', async () => {
  const b = batch();
  for (const text of ['Ma', 'ñ', 'ana', ' ', 'a', 'gain']) b.delta(text);
  await tick();
  assert.deepEqual(b.parts, ['Mañana ', 'a', 'gain']);
  await b.finish();
  const separate = batch();
  separate.delta('first');
  separate.delta('second', 1);
  await separate.finish();
  assert.deepEqual(separate.parts, ['first', 'second']);
});

test('the first batch flushes on time, byte limit, or text end and drops held errors and aborts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['time', 'bytes', 'end', 'abort', 'error']) {
    const b = batch();
    const piece = mode === 'bytes' ? 'é'.repeat(2048) : 'frag';
    b.delta(piece);
    if (mode === 'end') b.source.push({ type: 'text_end', contentIndex: 0, content: piece, partial: fauxAssistantMessage(piece) });
    await tick();
    if (mode === 'abort') b.abort.abort();
    if (mode === 'time' || mode === 'abort') {
      t.mock.timers.tick(79);
      await tick();
      assert.deepEqual(b.parts, []);
      t.mock.timers.tick(1);
      await tick();
    }
    const expected = mode === 'error' || mode === 'abort' ? [] : [piece];
    assert.deepEqual(b.parts, expected, mode);
    await b.finish(mode === 'error' || mode === 'abort');
    assert.deepEqual(b.parts, expected, mode);
  }
});

test('turn timings retain the first ack across retirement and contain no raw text, ids or wall times', () => {
  let now = 10000;
  const shadow = new AnswerReleaseShadow(() => now, 120);
  const logs: unknown[] = [];
  const tracker = new TurnLatencyTracker({ admittedAt: now, lane: 'node', executor: 'node' }, {}, () => now,
    { info: record => logs.push(record) });
  tracker.answerMarks = shadow.marks;
  const emit = (body: object) => shadow.onEvent({
    ...body, messageId: 'private', position: { batch: ++now, index: 0 },
  } as Parameters<typeof shadow.onEvent>[0], 'private');
  emit({ type: 'message-started', submissionId: 'private' });
  emit({ type: 'message-delta', kind: 'text', delta: 'pri' });
  emit({ type: 'message-delta', kind: 'text', delta: 'vate ' });
  now++;
  shadow.marks.holdReached();
  now++;
  shadow.marks.send();
  now++;
  shadow.marks.ack();
  now++;
  shadow.marks.retire();
  shadow.marks.send();
  shadow.marks.ack();
  tracker.emit('returned');
  const log = logs[0] as Record<string, unknown>;
  assert.deepEqual([log.admissionToObservedAnswerDeltaMs, log.admissionToSafeWordMs, log.admissionToAnswerHoldMs,
    log.admissionToAnswerSendMs, log.admissionToAnswerAckMs, log.answerHoldChars, log.shownAnswerRetired],
  [2, 3, 4, 5, 6, 120, true]);
  assert.doesNotMatch(JSON.stringify(log), /private|1000\d/);
});

test('after first-word release even a late abort leaves the provider events intact', async () => {
  const b = batch();
  b.delta('First ');
  await tick();
  b.abort.abort();
  b.delta('se');
  b.delta('cond');
  await b.finish(true);
  assert.deepEqual(b.parts, ['First ', 'se', 'cond']);
});
