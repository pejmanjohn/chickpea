import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, type AssistantMessageEvent } from '@earendil-works/pi-ai';
import type { FlueEventContext, FlueObservation } from '@flue/runtime';
import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME, CHICKPEA_SLACK_AGENT_NAME, CHICKPEA_TEST_TURN_AGENT_NAME } from '../src/agents/names.ts';
import { modelAccessRequest, withDeploymentLane } from '../src/config/model-access.ts';
import { bindCurrentRequestConversation, memoryToolPolicyInterceptor, serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { answerReleasePoint } from '../src/slack/answer-release.ts';
import { streamableSlackMarkdownPrefix } from '../src/slack/message-format.ts';
import { observePresentationToolPolicy, presentationToolPolicyInterceptor } from '../src/slack/presentation-tool-policy.ts';

const operation = { type: 'agent', operationId: 'batch', operationKind: 'prompt' } as const;
const context = { agentName: CHICKPEA_SLACK_AGENT_NAME, instanceId: 'instance_batch', submissionId: 'submission_batch' };
const host = { CHICKPEA_SLACK_ANSWER_RELEASE: 'host', CHICKPEA_SLACK_ANSWER_RELEASE_CHARS: '120' };
const model = fauxProvider().getModel();

function copy() {
  const source = createAssistantMessageEventStream();
  const abort = new AbortController();
  const stream = modelAccessRequest(model.provider, model, { signal: abort.signal }).send(() => source);
  const events: AssistantMessageEvent[] = [];
  const collect = (async () => { for await (const event of stream) events.push(event); })();
  let text = '';
  const partial = () => {
    const message = fauxAssistantMessage(text);
    return { ...message, usage: { ...message.usage, output: text.length, totalTokens: text.length } };
  };
  const delta = (piece: string, contentIndex = 2) => {
    text += piece;
    const event = { type: 'text_delta', delta: piece, contentIndex, partial: partial() } as const;
    source.push(event);
    return event;
  };
  const end = () => {
    const event = { type: 'text_end', contentIndex: 2, content: text, partial: partial() } as const;
    source.push(event);
    return event;
  };
  async function finish(reason: 'stop' | 'aborted' | 'error' = 'stop') {
    const message = { ...partial(), stopReason: reason, responseId: 'fixture_report' };
    if (reason === 'stop') source.push({ type: 'done', reason, message });
    else source.push({ type: 'error', reason, error: message });
    source.end();
    await collect;
    const result = await stream.result();
    assert.deepEqual(result.usage, message.usage);
    assert.equal(result.responseId, message.responseId);
    return { result, message };
  }
  return { abort, source, events, delta, end, finish };
}

function reply(run: (batch: ReturnType<typeof copy>) => Promise<void>, options: {
  channelId?: string; agentName?: string; env?: Record<string, string>; offered?: boolean;
} = {}) {
  const scope = { ...context, agentName: options.agentName ?? context.agentName };
  const env = options.env ?? host;
  return memoryToolPolicyInterceptor(operation, scope, () => presentationToolPolicyInterceptor(operation, scope, async () => {
    bindCurrentRequestConversation({ workspaceId: 'T1', channelId: options.channelId ?? 'C1', threadTs: '123.000001' });
    const content = serializeCurrentRequestEnvelope('Explain.', false, 'U1', '123.000001',
      { schemaVersion: 2, progressiveStreamingOffered: options.offered ?? true });
    observePresentationToolPolicy({
      type: 'turn_request', purpose: 'agent', request: { input: { messages: [{ role: 'user', content }] } },
    } as unknown as FlueObservation, scope as unknown as FlueEventContext);
    await withDeploymentLane(env, 'batch', 'reply', () => run(copy()));
  }));
}

test('a bound Slack step uses the settled, redacted length but keeps the raw bytes, latest partial and usage', () =>
  reply(async b => {
    const raw = 'Café ' + 'ADMIN_TOKEN=' + 'x'.repeat(150) + '\n';
    b.delta('Caf');
    b.delta(raw.slice(3));
    assert.ok(!streamableSlackMarkdownPrefix(raw).includes('xxxxxxxx'));
    assert.equal(answerReleasePoint(raw, 120), undefined);
    const open = '[unfinished ' + 'link label '.repeat(13);
    b.delta(open);
    await setImmediate();
    assert.deepEqual(b.events, []);
    const boundary = '](https://example.org) ';
    const last = b.delta(boundary);
    const first = raw + open + boundary;
    assert.ok(answerReleasePoint(first, 120));
    await setImmediate();
    assert.deepEqual(b.events, [{ ...last, delta: first }]);
    const tail = [b.delta('La'), b.delta('ter.'), b.end()];
    const { message, result } = await b.finish();
    assert.deepEqual(b.events, [{ ...last, delta: first }, ...tail, { type: 'done', reason: 'stop', message }]);
    assert.equal(result, message);
  }));

test('a split surrogate at the boundary waits for the complete word', () => reply(async b => {
  const opening = 'word '.repeat(23) + 'abc';
  b.delta(opening);
  b.delta('\uD83C');
  await setImmediate();
  assert.deepEqual(b.events, []);
  const last = b.delta('\uDF4A ');
  await setImmediate();
  assert.deepEqual(b.events, [{ ...last, delta: opening + '🍊 ' }]);
  await b.finish();
}));

test('block end, another index and a tool end a short batch in order, and later blocks pass through', async () => {
  for (const boundary of ['end', 'index', 'tool', 'late tool']) {
    await reply(async b => {
      const opening = boundary === 'late tool' ? 'word '.repeat(30) : 'short reply.';
      b.delta('A ');
      const last = b.delta(opening);
      await setImmediate();
      assert.equal(b.events.length, boundary === 'late tool' ? 1 : 0);
      const tool = { type: 'toolcall_start', contentIndex: 3, partial: last.partial } as const;
      const next = boundary === 'end' ? b.end() : boundary === 'index' ? b.delta('another', 3) : tool;
      if (next === tool) b.source.push(tool);
      const tail = [b.delta('new', 4), b.delta(' bytes', 4)];
      const { result, message } = await b.finish();
      assert.deepEqual(b.events, [{ ...last, delta: 'A ' + last.delta }, next, ...tail, { type: 'done', reason: 'stop', message }]);
      assert.equal(result, message);
    });
  }
});

test('after a tool in the same step the first word still passes immediately', () => reply(async b => {
  const tool = { type: 'toolcall_start', contentIndex: 0, partial: fauxAssistantMessage('') } as const;
  b.source.push(tool);
  b.delta('Fi');
  const last = b.delta('rst ');
  await setImmediate();
  assert.deepEqual(b.events, [tool, { ...last, delta: 'First ' }]);
  await b.finish();
}));

test('4,096 units or bytes force the first batch even without settled text', async () => {
  for (const piece of ['x'.repeat(4096), 'é'.repeat(2048)]) {
    await reply(async b => {
      b.delta(piece.slice(0, -1));
      await setImmediate();
      assert.deepEqual(b.events, []);
      const last = b.delta(piece.slice(-1));
      await setImmediate();
      assert.deepEqual(b.events, [{ ...last, delta: piece }]);
      await b.finish();
    });
  }
});

test('a quiet provider cannot hold a host fragment indefinitely', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await reply(async b => {
    const held = b.delta('First ');
    await setImmediate();
    t.mock.timers.tick(1499);
    await setImmediate();
    assert.deepEqual(b.events, []);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.deepEqual(b.events, [held]);
    await b.finish();
  });
});

test('abort and provider error discard a held host word and keep interrupted usage', async () => {
  for (const reason of ['aborted', 'error'] as const) {
    await reply(async b => {
      b.delta('First ');
      b.delta('second ');
      await setImmediate();
      if (reason === 'aborted') b.abort.abort();
      const { result, message } = await b.finish(reason);
      assert.equal(result, message);
      assert.deepEqual(b.events, [{ type: 'error', reason, error: result }]);
    });
  }
});

test('a recent reasoning end defers a ready batch but cannot defer the cap, block end or interruption', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const action of ['wait', 'cap', 'end', 'aborted', 'error'] as const) {
    await reply(async b => {
      const thought = { type: 'thinking_end', contentIndex: 1, content: 'Plan.', partial: fauxAssistantMessage('') } as const;
      b.source.push(thought);
      await setImmediate();
      t.mock.timers.tick(300);
      const ready = b.delta('word '.repeat(25));
      await setImmediate();
      t.mock.timers.tick(699);
      const tail = b.delta(action === 'cap' ? 'x'.repeat(4096 - ready.delta.length) : 'later ');
      await setImmediate();
      const joined = { ...tail, delta: ready.delta + tail.delta };
      assert.deepEqual(b.events, action === 'cap' ? [thought, joined] : [thought]);
      if (action === 'aborted' || action === 'error') {
        if (action === 'aborted') b.abort.abort();
        const { message } = await b.finish(action);
        t.mock.timers.tick(1);
        assert.deepEqual(b.events, [thought, { type: 'error', reason: action, error: message }]);
        return;
      }
      const end = action === 'end' ? [b.end()] : [];
      if (action === 'wait') t.mock.timers.tick(1);
      await setImmediate();
      assert.deepEqual(b.events, [thought, joined, ...end]);
      await b.finish();
    });
  }
});

test('unset and explicit host release batch the same first 120 settled Slack characters', async () => {
  for (const env of [{}, { CHICKPEA_SLACK_ANSWER_RELEASE: 'host' }] as Record<string, string>[]) {
    await reply(async b => {
      const opening = 'word '.repeat(23) + 'ready';
      b.delta(opening);
      await setImmediate();
      assert.deepEqual(b.events, [], 'the last word has not settled');
      const last = b.delta(' ');
      await setImmediate();
      assert.deepEqual(b.events, [{ ...last, delta: opening + last.delta }]);
      await b.finish();
    }, { env });
  }
});

test('declared preserves the original events until a declaration, then batches just the first word', async () => {
  for (const declared of [false, true]) {
    await reply(async b => {
      if (declared) {
        await presentationToolPolicyInterceptor(
          { type: 'tool', toolName: 'stream_answer', toolCallId: 'declare' }, context, async () => 'noted',
        );
      }
      const first = b.delta('Fi');
      const second = b.delta('rst ');
      const tail = [b.delta('word '), b.delta('later'), b.end()];
      const { message } = await b.finish();
      const prefix = declared ? [{ ...second, delta: 'First ' }] : [first, second];
      assert.deepEqual(b.events, [...prefix, ...tail, { type: 'done', reason: 'stop', message }]);
    }, { env: { CHICKPEA_SLACK_ANSWER_RELEASE: 'declared' } });
  }
});

test('web chat retains the original undeclared event stream with the Slack default', () =>
  reply(async b => {
    const events = [b.delta('Fi'), b.delta('rst '), b.delta('later'), b.end()];
    const { message } = await b.finish();
    assert.deepEqual(b.events, [...events, { type: 'done', reason: 'stop', message }]);
  }, { channelId: 'Dweb_aaaaaaaaaaaaaaaa', env: {} }));

test('web, practice, disabled and unoffered steps retain their own event boundaries', async () => {
  for (const options of [{ channelId: 'Dweb_aaaaaaaaaaaaaaaa' }, { agentName: CHICKPEA_TEST_TURN_AGENT_NAME },
    { agentName: CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME }, { env: { CHICKPEA_SLACK_ANSWER_RELEASE: 'declared' } }, { offered: false }]) {
    await reply(async b => {
      const one = b.delta('Fi');
      const two = b.delta('rst ');
      const tail = b.delta('later');
      const { message } = await b.finish();
      const legacy = 'channelId' in options || options.agentName === CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME;
      const prefix = legacy ? [{ ...two, delta: 'First ' }] : [one, two];
      assert.deepEqual(b.events, [...prefix, tail, { type: 'done', reason: 'stop', message }]);
    }, options);
  }
});
