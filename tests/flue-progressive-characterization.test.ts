import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createAssistantMessageEventStream,
  type StreamFunction,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import {
  init,
  useDataWriter,
  useModel,
  useTool,
  type AgentInstanceHandle,
  type AgentReply,
  type ConversationStreamChunk,
  type DispatchReceipt,
} from '@flue/runtime';
import { start } from '@flue/runtime/node';
import * as v from 'valibot';

import {
  SLACK_STREAM_ANSWER_ACKNOWLEDGEMENT,
  SLACK_STREAM_ANSWER_TOOL_NAME,
} from '../src/slack/presentation-intent.ts';
import { forwardFirstWord } from '../src/slack/first-word.ts';
import { ReceiptScopedTextRelay } from '../src/slack/progressive-relay.ts';

const MODEL = 'faux/characterization';
let failStreamDeclaration = false;

function ProgressiveProbe() {
  useModel(MODEL);
  return 'Return the scripted synthetic response.';
}

function ToolProbe() {
  useModel(MODEL);
  useTool({
    name: 'lookup',
    description: 'Return one synthetic lookup result.',
    input: v.object({ query: v.string() }),
    output: v.string(),
    run: ({ data }) => ({ output: `synthetic:${data.query}` }),
  });
  return 'Use the scripted tool response.';
}

function StreamIntentProbe() {
  useModel(MODEL);
  useTool({
    name: SLACK_STREAM_ANSWER_TOOL_NAME,
    description: 'Declare progressive answer delivery before answer text.',
    output: v.string(),
    run: () => {
      if (failStreamDeclaration) throw new Error('synthetic declaration failure');
      return { output: SLACK_STREAM_ANSWER_ACKNOWLEDGEMENT };
    },
  });
  useTool({
    name: 'lookup',
    description: 'Return one synthetic lookup result.',
    output: v.string(),
    run: () => ({ output: 'synthetic lookup result' }),
  });
  useTool({
    name: 'failing_lookup',
    description: 'Fail one synthetic lookup.',
    output: v.string(),
    run: () => { throw new Error('synthetic lookup failure'); },
  });
  return 'Use stream_answer only before useful stable answer text.';
}

function StructuredProbe() {
  useModel(MODEL);
  const writeResult = useDataWriter('result', {
    schema: v.object({ answer: v.string() }),
  });
  useTool({
    name: 'submit_result',
    description: 'Submit one synthetic structured result.',
    input: v.object({ answer: v.string() }),
    output: v.string(),
    run: ({ data }) => {
      writeResult(data);
      return { output: 'recorded', terminate: true };
    },
  });
  return 'Submit the scripted structured result.';
}

interface TimedChunk {
  chunk: ConversationStreamChunk;
  atMs: number;
}

async function capture(
  handle: AgentInstanceHandle,
  receipt: DispatchReceipt,
): Promise<{ reply: AgentReply; events: TimedChunk[] }> {
  const startedAt = performance.now();
  const events: TimedChunk[] = [];
  const reply = await handle.read(receipt, {
    onEvent(chunk) {
      events.push({ chunk, atMs: performance.now() - startedAt });
    },
  });
  return { reply, events };
}

function messageIdsFor(events: readonly TimedChunk[], submissionId: string): string[] {
  return [
    ...new Set(events.flatMap(({ chunk }) =>
      chunk.type === 'message-started' && chunk.submissionId === submissionId
        ? [chunk.messageId]
        : []
    )),
  ];
}

function textEventsFor(
  events: readonly TimedChunk[],
  messageId: string,
): Array<TimedChunk & { chunk: Extract<ConversationStreamChunk, { type: 'message-delta' }> }> {
  return events.flatMap((event) =>
    event.chunk.type === 'message-delta' &&
      event.chunk.messageId === messageId &&
      event.chunk.kind === 'text'
      ? [event as TimedChunk & {
          chunk: Extract<ConversationStreamChunk, { type: 'message-delta' }>;
        }]
      : []
  );
}

function eventIdentity(events: readonly TimedChunk[]): unknown[] {
  return events.map(({ chunk }) => chunk);
}

test(
  'Flue preserves declaration, mixed-tool, failure, and replay ordering for the Slack relay',
  { timeout: 30_000 },
  async () => {
    const faux = fauxProvider({
      models: [{ id: 'characterization', reasoning: true }],
      tokensPerSecond: 100,
      tokenSize: { min: 3, max: 3 },
    });
    const flue = await start({
      agents: [{ agent: StreamIntentProbe, name: 'stream-intent-characterization' }],
      providers: [faux.provider],
    });
    try {
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall(SLACK_STREAM_ANSWER_TOOL_NAME, {})], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage('A long answer follows the declaration.'),
      ]);
      const toolFirst = init(StreamIntentProbe, { id: 'stream-tool-first' });
      const toolFirstReceipt = await toolFirst.dispatch('Explain this in depth.');
      const toolFirstRead = await capture(toolFirst, toolFirstReceipt);
      const toolFirstMessageIds = messageIdsFor(toolFirstRead.events, toolFirstReceipt.submissionId);
      const declarationInput = toolFirstRead.events.findIndex(({ chunk }) =>
        chunk.type === 'tool-input' && chunk.toolName === SLACK_STREAM_ANSWER_TOOL_NAME
      );
      const declarationCall = toolFirstRead.events[declarationInput]?.chunk;
      const declarationOutput = toolFirstRead.events.findIndex(({ chunk }) =>
        chunk.type === 'tool-output' && declarationCall?.type === 'tool-input' &&
        chunk.toolCallId === declarationCall.toolCallId
      );
      const answerText = toolFirstRead.events.findIndex(({ chunk }) =>
        chunk.type === 'message-delta' && chunk.kind === 'text'
      );
      assert.equal(toolFirstMessageIds.length, 1);
      assert.ok(declarationInput >= 0);
      assert.ok(declarationOutput > declarationInput);
      assert.ok(answerText > declarationOutput);
      assert.equal(toolFirstRead.reply.text, 'A long answer follows the declaration.');

      const callsAfterFirstRead = faux.state.callCount;
      const replay = await capture(toolFirst, toolFirstReceipt);
      assert.deepEqual(eventIdentity(replay.events), eventIdentity(toolFirstRead.events));
      assert.equal(faux.state.callCount, callsAfterFirstRead);

      faux.setResponses([fauxAssistantMessage('A short terminal answer.')]);
      const noTool = init(StreamIntentProbe, { id: 'stream-no-tool' });
      const noToolReceipt = await noTool.dispatch('Confirm this.');
      const noToolRead = await capture(noTool, noToolReceipt);
      assert.equal(noToolRead.events.some(({ chunk }) => chunk.type === 'tool-input'), false);

      faux.setResponses([
        fauxAssistantMessage([
          fauxText('Text appeared too early. '),
          fauxToolCall(SLACK_STREAM_ANSWER_TOOL_NAME, {}),
        ], { stopReason: 'toolUse' }),
        fauxAssistantMessage('The rest remains terminal.'),
      ]);
      const late = init(StreamIntentProbe, { id: 'stream-late' });
      const lateReceipt = await late.dispatch('Declare too late.');
      const lateRead = await capture(late, lateReceipt);
      assert.ok(lateRead.events.findIndex(({ chunk }) =>
        chunk.type === 'message-delta' && chunk.kind === 'text'
      ) < lateRead.events.findIndex(({ chunk }) =>
        chunk.type === 'tool-input' && chunk.toolName === SLACK_STREAM_ANSWER_TOOL_NAME
      ));

      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall(SLACK_STREAM_ANSWER_TOOL_NAME, {}),
          fauxToolCall('lookup', {}),
        ], { stopReason: 'toolUse' }),
        fauxAssistantMessage('Mixed-tool responses remain terminal.'),
      ]);
      const mixed = init(StreamIntentProbe, { id: 'stream-mixed' });
      const mixedReceipt = await mixed.dispatch('Use both tools.');
      const mixedRead = await capture(mixed, mixedReceipt);
      assert.deepEqual(
        mixedRead.events.flatMap(({ chunk }) =>
          chunk.type === 'tool-input' ? [chunk.toolName] : []
        ),
        [SLACK_STREAM_ANSWER_TOOL_NAME, 'lookup'],
      );

      failStreamDeclaration = true;
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall(SLACK_STREAM_ANSWER_TOOL_NAME, {})], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage('A failed declaration stays terminal.'),
      ]);
      const failed = init(StreamIntentProbe, { id: 'stream-failed' });
      const failedReceipt = await failed.dispatch('Fail the declaration.');
      const failedRead = await capture(failed, failedReceipt);
      const failedDeclaration = failedRead.events.find(({ chunk }) =>
        chunk.type === 'tool-input' && chunk.toolName === SLACK_STREAM_ANSWER_TOOL_NAME
      )?.chunk;
      assert.ok(failedRead.events.some(({ chunk }) =>
        chunk.type === 'tool-output-error' && failedDeclaration?.type === 'tool-input' &&
        chunk.toolCallId === failedDeclaration.toolCallId
      ));
    } finally {
      failStreamDeclaration = false;
      await flue.stop();
    }
  },
);

test(
  'Flue 2 receipt-scoped chunks expose a safe progressive subset and explicit terminal-only cases',
  { timeout: 30_000 },
  async () => {
    const faux = fauxProvider({
      models: [{ id: 'characterization', reasoning: true }],
      tokensPerSecond: 12,
      tokenSize: { min: 2, max: 2 },
    });
    const flue = await start({
      agents: [
        { agent: ProgressiveProbe, name: 'progressive-characterization' },
        { agent: ToolProbe, name: 'tool-characterization' },
        { agent: StructuredProbe, name: 'structured-characterization' },
      ],
      providers: [faux.provider],
    });

    try {
      const progressiveText = [
        'A synthetic delayed answer arrives in durable pieces.',
        '',
        '```ts',
        'const safe = true;',
        'console.log(safe);',
        '```',
        '',
        'The final sentence remains part of the same answer.',
      ].join('\n');
      faux.setResponses([fauxAssistantMessage(progressiveText)]);
      const progressive = init(ProgressiveProbe, { id: 'progressive-prefix' });
      const progressiveReceipt = await progressive.dispatch('produce synthetic text');
      const firstRead = await capture(progressive, progressiveReceipt);
      const messageIds = messageIdsFor(firstRead.events, progressiveReceipt.submissionId);
      assert.deepEqual(messageIds.length, 1);
      const textEvents = textEventsFor(firstRead.events, messageIds[0]!);
      assert.ok(textEvents.length > 1);
      assert.ok(new Set(textEvents.map(({ chunk }) => chunk.position.batch)).size > 1);

      let accumulated = '';
      for (const { chunk } of textEvents) {
        accumulated += chunk.delta;
        assert.ok(firstRead.reply.text.startsWith(accumulated));
      }
      assert.equal(accumulated, firstRead.reply.text);
      assert.equal(firstRead.reply.text, progressiveText);
      const completed = firstRead.events.find(({ chunk }) =>
        chunk.type === 'message-completed' && chunk.messageId === messageIds[0]
      );
      assert.ok(completed);
      assert.ok(
        completed.atMs - textEvents[0]!.atMs >= 500,
        'the first safe source chunk must leave a meaningful pre-completion relay window',
      );

      const providerCallsAfterFirstRead = faux.state.callCount;
      const replay = await capture(progressive, progressiveReceipt);
      assert.equal(replay.reply.text, firstRead.reply.text);
      assert.deepEqual(eventIdentity(replay.events), eventIdentity(firstRead.events));
      assert.equal(faux.state.callCount, providerCallsAfterFirstRead);

      faux.setResponses([
        fauxAssistantMessage('first sequential answer'),
        fauxAssistantMessage('second sequential answer'),
      ]);
      const sequential = init(ProgressiveProbe, { id: 'sequential-continuity' });
      const sequentialOne = await sequential.dispatch('first root');
      const sequentialOneRead = await capture(sequential, sequentialOne);
      const sequentialTwo = await sequential.dispatch('second root');
      const sequentialTwoRead = await capture(sequential, sequentialTwo);
      assert.equal(
        messageIdsFor(sequentialOneRead.events, sequentialOne.submissionId).length,
        1,
      );
      assert.equal(
        messageIdsFor(sequentialTwoRead.events, sequentialTwo.submissionId).length,
        1,
      );
      assert.equal(sequentialOneRead.reply.text, 'first sequential answer');
      assert.equal(sequentialTwoRead.reply.text, 'second sequential answer');

      faux.setResponses([
        fauxAssistantMessage(
          'A concurrent synthetic answer stays active long enough for the second root to join.',
        ),
      ]);
      const concurrent = init(ProgressiveProbe, { id: 'concurrent-continuity' });
      const hostReceipt = await concurrent.dispatch('host root');
      const joinedReceipt = await concurrent.dispatch('joined root');
      const [hostRead, joinedRead] = await Promise.all([
        capture(concurrent, hostReceipt),
        capture(concurrent, joinedReceipt),
      ]);
      assert.equal(hostRead.reply.text, joinedRead.reply.text);
      assert.equal(messageIdsFor(joinedRead.events, joinedReceipt.submissionId).length, 0);
      assert.equal(messageIdsFor(joinedRead.events, hostReceipt.submissionId).length, 1);
      const joinedSettlement = joinedRead.events.find(({ chunk }) =>
        chunk.type === 'submission-settled' &&
        chunk.submissionId === joinedReceipt.submissionId
      )?.chunk;
      assert.ok(joinedSettlement?.type === 'submission-settled');
      assert.equal(joinedSettlement.answeredBySubmissionId, hostReceipt.submissionId);

      faux.setResponses([
        fauxAssistantMessage([
          fauxThinking('synthetic private reasoning'),
          fauxText('public synthetic answer'),
        ]),
      ]);
      const reasoning = init(ProgressiveProbe, { id: 'reasoning-separation' });
      const reasoningReceipt = await reasoning.dispatch('separate reasoning');
      const reasoningRead = await capture(reasoning, reasoningReceipt);
      const reasoningMessageId = messageIdsFor(
        reasoningRead.events,
        reasoningReceipt.submissionId,
      )[0]!;
      assert.ok(reasoningRead.events.some(({ chunk }) =>
        chunk.type === 'message-delta' && chunk.kind === 'reasoning'
      ));
      assert.equal(
        textEventsFor(reasoningRead.events, reasoningMessageId)
          .map(({ chunk }) => chunk.delta)
          .join(''),
        reasoningRead.reply.text,
      );
      assert.doesNotMatch(reasoningRead.reply.text, /private reasoning/);

      faux.setResponses([
        fauxAssistantMessage(
          [fauxText('Synthetic pre-tool text. '), fauxToolCall('lookup', { query: 'account' })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('Synthetic final answer.'),
      ]);
      const tool = init(ToolProbe, { id: 'tool-pretext' });
      const toolReceipt = await tool.dispatch('use the synthetic tool');
      const toolRead = await capture(tool, toolReceipt);
      const toolMessageId = messageIdsFor(toolRead.events, toolReceipt.submissionId)[0]!;
      const rawToolText = textEventsFor(toolRead.events, toolMessageId)
        .map(({ chunk }) => chunk.delta)
        .join('');
      assert.ok(toolRead.events.some(({ chunk }) => chunk.type === 'tool-input'));
      assert.ok(toolRead.events.some(({ chunk }) => chunk.type === 'tool-output'));
      assert.notEqual(rawToolText, toolRead.reply.text);
      assert.equal(
        toolRead.reply.text,
        'Synthetic pre-tool text. \n\nSynthetic final answer.',
      );

      faux.setResponses([
        fauxAssistantMessage([fauxToolCall('submit_result', { answer: '42' })], {
          stopReason: 'toolUse',
        }),
      ]);
      const structured = init(StructuredProbe, { id: 'structured-only' });
      const structuredReceipt = await structured.dispatch('submit synthetic structure');
      const structuredRead = await capture(structured, structuredReceipt);
      assert.equal(structuredRead.reply.text, '');
      assert.deepEqual(structuredRead.reply.data, { result: [{ answer: '42' }] });
      assert.ok(structuredRead.events.some(({ chunk }) => chunk.type === 'data-part'));
      assert.equal(
        structuredRead.events.filter(({ chunk }) =>
          chunk.type === 'message-delta' && chunk.kind === 'text'
        ).length,
        0,
      );

      assert.ok(firstRead.events.some(({ chunk }) => chunk.type === 'conversation-reset'));
      assert.ok(firstRead.events.every(({ chunk }) =>
        Number.isInteger(chunk.position.batch) && Number.isInteger(chunk.position.index)
      ));
    } finally {
      await flue.stop();
    }
  },
);

test(
  'Flue orders tool work, a final-answer declaration, and the final step for the relay',
  { timeout: 30_000 },
  async () => {
    const faux = fauxProvider({
      models: [{ id: 'characterization', reasoning: true }],
      tokensPerSecond: 100,
      tokenSize: { min: 3, max: 3 },
    });
    const flue = await start({
      agents: [{ agent: StreamIntentProbe, name: 'stream-intent-characterization' }],
      providers: [faux.provider],
    });
    try {
      for (const toolName of ['lookup', 'failing_lookup']) {
        const answer = `## Findings\n\nThe ${toolName} step settled before this final answer.`;
        faux.setResponses([
          fauxAssistantMessage([fauxText('Checking first. '), fauxToolCall(toolName, {})], {
            stopReason: 'toolUse',
          }),
          fauxAssistantMessage([fauxToolCall(SLACK_STREAM_ANSWER_TOOL_NAME, {})], {
            stopReason: 'toolUse',
          }),
          fauxAssistantMessage(answer),
        ]);
        const handle = init(StreamIntentProbe, { id: `stream-final-${toolName}` });
        const receipt = await handle.dispatch('Look this up, then explain in depth.');
        const read = await capture(handle, receipt);

        const order = read.events.flatMap(({ chunk }) => {
          if (chunk.type === 'tool-input') return [`input:${chunk.toolName}`];
          if (chunk.type === 'tool-output') return ['output'];
          if (chunk.type === 'tool-output-error') return ['error'];
          if (chunk.type === 'message-started' && chunk.submissionId === receipt.submissionId) {
            return ['step'];
          }
          return [];
        });
        assert.deepEqual(order, [
          'step', `input:${toolName}`, toolName === 'lookup' ? 'output' : 'error',
          'step', `input:${SLACK_STREAM_ANSWER_TOOL_NAME}`, 'output',
          'step',
        ], toolName);
        assert.equal(messageIdsFor(read.events, receipt.submissionId).length, 1);

        // Replaying the read through a final-answer relay releases exactly
        // the final step, never the earlier narration.
        const appended: string[] = [];
        const intents: string[] = [];
        const relay = new ReceiptScopedTextRelay({
          submissionId: receipt.submissionId,
          mode: 'final_answer',
          modelIntent: {
            initial: { status: 'unresolved' },
            async transition(intent) { intents.push(intent.kind); },
          },
          async append(chunk) { appended.push(chunk.delta); },
          async invalidate(reason) { assert.fail(`unexpected invalidation: ${reason}`); },
        });
        for (const { chunk } of read.events) relay.onEvent(chunk);
        const summary = await relay.closeAndDrain();
        assert.deepEqual(intents, ['candidate', 'requested'], toolName);
        assert.equal(appended.join(''), answer, toolName);
        assert.equal(summary.targetMessageCompleted, true);
        assert.ok(read.reply.text.endsWith(answer), toolName);
      }
    } finally {
      await flue.stop();
    }
  },
);

test('Flue commits a split first word before a held tail and replays the same bytes', { timeout: 10_000 }, async () => {
  const faux = fauxProvider({ models: [{ id: 'characterization' }] });
  const resume = Promise.withResolvers<void>();
  const early = Promise.withResolvers<string>();
  const answer = 'Morning light.';
  const stream: StreamFunction = () => {
    const source = createAssistantMessageEventStream();
    const target = createAssistantMessageEventStream();
    void forwardFirstWord(source, target);
    void (async () => {
      let text = '';
      const partial = () => fauxAssistantMessage(text);
      source.push({ type: 'start', partial: partial() });
      source.push({ type: 'text_start', contentIndex: 0, partial: partial() });
      for (const delta of ['Mor', 'ning', ' ', 'light.']) {
        if (delta === 'light.') await resume.promise;
        text += delta;
        source.push({ type: 'text_delta', contentIndex: 0, delta, partial: partial() });
      }
      source.push({ type: 'text_end', contentIndex: 0, content: text, partial: partial() });
      source.push({ type: 'done', reason: 'stop', message: partial() });
      source.end();
    })();
    return target;
  };
  const provider = new Proxy(faux.provider, {
    get(target, key) {
      if (key === 'stream' || key === 'streamSimple') return stream;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const flue = await start({ agents: [{ agent: ProgressiveProbe, name: 'progressive-characterization' }], providers: [provider] });
  try {
    const handle = init(ProgressiveProbe, { id: 'first-word' });
    const receipt = await handle.dispatch('Show a word.');
    const reading = handle.read(receipt, { onEvent(chunk) {
      if (chunk.type === 'message-delta' && chunk.kind === 'text') early.resolve(chunk.delta);
    } });
    const timer = setTimeout(resume.resolve, 2000);
    try {
      assert.equal(await Promise.race([early.promise, resume.promise]), 'Morning ');
    } finally {
      clearTimeout(timer);
      resume.resolve();
    }
    assert.equal((await reading).text, answer);
    const replay = await capture(handle, receipt);
    assert.equal(replay.reply.text, answer);
    assert.equal(textEventsFor(replay.events, messageIdsFor(replay.events, receipt.submissionId)[0]!)
      .map(({ chunk }) => chunk.delta).join(''), answer);
  } finally {
    resume.resolve();
    await flue.stop();
  }
});
