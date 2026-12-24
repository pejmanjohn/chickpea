import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slackHarnessStream } from '../src/agents/slack-harness-stream.ts';

const model = { api: 'fixture-api', id: 'fixture-model', provider: 'fixture-provider' };
const usage = {
  input: 13, output: 4, reasoning: 2, cacheRead: 7, cacheWrite: 0, totalTokens: 24,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const signal = new AbortController().signal;
const report = { responseId: 'resp_1', usage };
const tool = { kind: 'tool', callId: 'call_1', name: 'orders', args: { id: '42', docks: ['Montréal'] } } as const;

async function collect<T>(stream: AsyncIterable<T>) {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

test('Flue gets one complete tool call with its original id, arguments and provider usage', async () => {
  const stream = slackHarnessStream(model, signal, async (_append, record) => {
    record(report);
    return tool;
  });
  const events = await collect(stream);
  assert.deepEqual(events.map((event) => event.type), ['start', 'toolcall_start', 'toolcall_delta', 'toolcall_end', 'done']);
  assert.deepEqual(events.filter((event) => event.type === 'toolcall_delta').map((event) => JSON.parse(event.delta)), [tool.args]);
  const message = await stream.result();
  assert.deepEqual(message.content, [{ type: 'toolCall', id: tool.callId, name: tool.name, arguments: tool.args }]);
  assert.equal(message.stopReason, 'toolUse');
  assert.deepEqual(message.usage, usage);
  assert.equal(message.responseId, report.responseId);
  assert.deepEqual([message.api, message.provider, message.model], [model.api, model.provider, model.id]);
});

test('the native answer emits only new text and finishes with its reported usage', async () => {
  for (const early of [[], ['East ', 'dock'], ['East dock.']]) {
    const stream = slackHarnessStream(model, signal, async (append, record) => {
      for (const part of early) append(part);
      record(report);
      return { kind: 'answer', text: 'East dock.' };
    });
    const events = await collect(stream);
    const pieces = [...early, 'East dock.'.slice(early.join('').length)].filter(Boolean);
    assert.deepEqual(events.map((event) => event.type), ['start', 'text_start', ...pieces.map(() => 'text_delta'), 'text_end', 'done']);
    assert.deepEqual(events.filter((event) => event.type === 'text_delta').map((event) => event.delta), pieces);
    const message = await stream.result();
    assert.equal(message.stopReason, 'stop');
    assert.deepEqual(message.content, [{ type: 'text', text: 'East dock.' }]);
    assert.deepEqual(message.usage, usage);
  }
});

test('an empty final answer is invalid even without a prefix', async () => {
  const stream = slackHarnessStream(model, signal, async (_append, record) => {
    record(report);
    return { kind: 'answer', text: '' };
  });
  assert.match((await stream.result()).errorMessage!, /engine_final_text_invalid/);
});

test('Stop, a changed prefix or a late tool never complete an answer or expose private diagnostics', async () => {
  for (const mode of ['stop', 'mismatch', 'tool', 'loss']) {
    const abort = new AbortController();
    const stream = slackHarnessStream(model, abort.signal, async (append, record) => {
      append('East');
      if (mode === 'loss') throw new Error('private worker detail');
      record(report);
      if (mode === 'stop') abort.abort();
      if (mode === 'tool') return tool;
      return { kind: 'answer', text: mode === 'stop' ? 'East dock.' : 'West dock.' };
    });
    const events = await collect(stream);
    assert.deepEqual(events.map((event) => event.type), ['start', 'text_start', 'text_delta', 'error']);
    assert.ok(!JSON.stringify(events).includes('private worker detail'));
    const message = await stream.result();
    assert.equal(message.stopReason, mode === 'stop' ? 'aborted' : 'error');
    if (mode === 'mismatch') assert.match(message.errorMessage!, /engine_final_text_invalid/);
    assert.deepEqual(message.content, [{ type: 'text', text: 'East' }]);
    assert.equal(message.usage.totalTokens, mode === 'loss' ? 0 : usage.totalTokens);
    assert.equal(message.responseId, mode === 'loss' ? undefined : report.responseId);
  }
});

test('a missing or duplicate receipt or a value JSON would rewrite never becomes a Flue tool call', async () => {
  for (const mode of ['missing', 'duplicate', 'invalid']) {
    const stream = slackHarnessStream(model, signal, async (_append, record) => {
      if (mode !== 'missing') record(report);
      if (mode === 'duplicate') record({ ...report, responseId: 'resp_2' });
      return mode === 'invalid' ? { ...tool, args: { count: NaN } } : tool;
    });
    assert.deepEqual((await collect(stream)).map((event) => event.type), ['start', 'error']);
    assert.match((await stream.result()).errorMessage!, new RegExp(mode === 'invalid' ? 'engine_tool_invalid' : 'engine_usage_' + mode));
    assert.equal((await stream.result()).responseId, mode === 'missing' ? undefined : report.responseId);
  }
});

test('only a subsequent tool call may complete without a report and it carries no usage or response id', async () => {
  for (const step of [tool, { kind: 'answer', text: 'Done' } as const]) {
    const message = await slackHarnessStream(model, signal, async () => step).result();
    assert.equal(message.stopReason, 'error', step.kind);
    assert.deepEqual(message.content, []);
  }
  const message = await slackHarnessStream(model, signal, async () => ({ ...tool, afterTool: true })).result();
  assert.equal(message.stopReason, 'toolUse');
  assert.deepEqual(message.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: usage.cost });
  assert.equal(message.responseId, undefined);
});
