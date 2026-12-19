import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, type StreamFunction } from '@earendil-works/pi-ai';
import { init, useModel, useTool, type ConversationStreamChunk, type FlueEventContext, type FlueObservation } from '@flue/runtime';
import { agentStreamPath, handleAgentConversationRead, type ConversationStreamStore } from '@flue/runtime/internal';
import { sqlite, start } from '@flue/runtime/node';
import { CHICKPEA_SLACK_AGENT_NAME as agentName } from '../src/agents/names.ts';
import { SlackHarnessTurn } from '../src/agents/slack-harness.ts';
import { slackHarnessStream } from '../src/agents/slack-harness-stream.ts';
import { bindCurrentRequestConversation, memoryToolPolicyInterceptor, serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import type { LinkProgress } from '../src/sandbox/native/practice-worker.ts';
import { batchAnswer } from '../src/slack/answer-batch.ts';
import { HostReleaseRelay } from '../src/slack/host-release-relay.ts';
import { hostAnswerRelease, observePresentationToolPolicy, presentationToolPolicyInterceptor } from '../src/slack/presentation-tool-policy.ts';
import { withBatchTurn } from './helpers/slack-batch.ts';

function Probe() {
  useModel('faux/pace');
  useTool({ name: 'lookup', description: 'Synthetic lookup', run: () => ({ output: 'found' }) });
  return 'Answer in prose.';
}

const word = 'orange ';
const report = { responseId: 'fixture', usage: fauxAssistantMessage('').usage };
const envelope = serializeCurrentRequestEnvelope('Explain.', false, 'U1', '123.000001',
  { schemaVersion: 2, progressiveStreamingOffered: true });
const content = '<slack_message type="slack.message" turnJobId="job" slackUserId="U1" messageTs="123.000001">\nExplain.\n' + envelope + '\n</slack_message>';

async function measure(t: TestContext, route: 'ordinary' | 'engine', prior: 'none' | 'tool' | 'narrated', holdChars: number) {
  const env = { CHICKPEA_SLACK_ANSWER_RELEASE: 'host', CHICKPEA_SLACK_ANSWER_RELEASE_CHARS: String(holdChars) };
  const faux = fauxProvider({ models: [{ id: 'pace' }] });
  const model = faux.getModel();
  const source = createAssistantMessageEventStream();
  const ready = Promise.withResolvers<void>();
  let poll = Promise.withResolvers<LinkProgress>();
  const harness = new SlackHarnessTurn({
    turnJobId: 'job', tools: [], hostRelease: () => hostAnswerRelease(env),
    authorize: async () => true,
    open: () => ({
      firstPermit: true,
      job: { hostId: 'local', harness: 'test', instanceId: 'instance', submissionId: randomUUID(),
        generation: 1, fundingId: 'offline', model: 'pace', expiresAt: Date.now() + 30_000 },
      async exchange({ job, command }) {
        if (command.kind === 'erase') return { job, progress: { kind: 'erased' } };
        ready.resolve();
        const progress = await poll.promise;
        poll = Promise.withResolvers<LinkProgress>();
        return { job, progress };
      },
    }),
  });
  let tool = prior !== 'none';
  const signal = new AbortController().signal;
  const stream: StreamFunction = () => {
    if (tool) {
      tool = false;
      return slackHarnessStream(model, signal, async (append, record) => {
        record(report);
        const preamble = prior === 'narrated' ? 'Checking. ' : '';
        append(preamble);
        return { kind: 'tool', name: 'lookup', callId: 'lookup_1', args: {}, preamble };
      });
    }
    if (route === 'engine') return slackHarnessStream(model, signal, async (append, record) => {
      record(report);
      return harness.step([{ role: 'user', content, timestamp: 0 }], signal, append);
    });
    const target = createAssistantMessageEventStream();
    void batchAnswer(source, target, error => { throw error; }, env, signal);
    source.push({ type: 'start', partial: fauxAssistantMessage('') });
    source.push({ type: 'text_start', contentIndex: 0, partial: fauxAssistantMessage('') });
    ready.resolve();
    return target;
  };
  const provider = new Proxy(faux.provider, {
    get(target, key) {
      if (key === 'stream' || key === 'streamSimple') return stream;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const db = sqlite();
  let store!: ConversationStreamStore;
  const flue = await start({ agents: [{ agent: Probe, name: agentName }], providers: [provider], db: {
    ...db, async connect() {
      const stores = await db.connect();
      store = stores.conversationStreamStore;
      return stores;
    },
  } });
  const handle = init(Probe, { id: 'pace' });
  const path = agentStreamPath(agentName, handle.id);
  const context = { agentName, instanceId: handle.id, submissionId: 'fixture' };
  const operation = { type: 'agent', operationKind: 'prompt', operationId: 'fixture' } as const;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const receipt = await memoryToolPolicyInterceptor(operation, context, () =>
      presentationToolPolicyInterceptor(operation, context, async () => {
        bindCurrentRequestConversation({ workspaceId: 'T1', channelId: 'C1', threadTs: '123.000001' });
        observePresentationToolPolicy({
          type: 'turn_request', purpose: 'agent', request: { input: { messages: [{ role: 'user', content: envelope }] } },
        } as unknown as FlueObservation, context as unknown as FlueEventContext);
        return handle.dispatch('Explain.');
      }));
    await ready.promise;
    let offset = '-1';
    let first: number | undefined;
    let released: number | undefined;
    let elapsed = 0;
    let tools = 0;
    const initial = { status: 'unresolved' } as const;
    const relay = new HostReleaseRelay({
      submissionId: receipt.submissionId, holdChars, initial,
      modelIntent: { initial, async transition() {} },
      async append() {}, async invalidate() { assert.fail(); }, async retire() { assert.fail(); },
      report(outcome) { if (outcome.outcome === 'released') released = elapsed; },
    });
    async function read() {
      await setImmediate();
      const response = await handleAgentConversationRead({ store, path,
        request: new Request('http://localhost/?view=updates&offset=' + offset) });
      assert.ok(response.ok);
      offset = response.headers.get('Stream-Next-Offset')!;
      for (const chunk of (await response.json() as ConversationStreamChunk[]).slice(1)) {
        if (chunk.type === 'tool-output') tools++;
        if (chunk.type === 'message-delta' && chunk.kind === 'text' && elapsed) first ??= elapsed;
        relay.onEvent(chunk);
      }
    }
    await read();
    assert.equal(tools, prior === 'none' ? 0 : 1);
    let text = '';
    for (elapsed = 10; elapsed <= 2600 && released === undefined; elapsed += 10) {
      t.mock.timers.tick(10);
      if (elapsed % 20 === 0) {
        text += word;
        if (route === 'engine') poll.resolve({ kind: 'running', prefix: { seq: 1, text } });
        else source.push({ type: 'text_delta', contentIndex: 0, delta: word, partial: fauxAssistantMessage(text) });
      }
      await read();
    }
    if (route === 'engine') poll.resolve({ kind: 'answer', text });
    else {
      const partial = fauxAssistantMessage(text);
      source.push({ type: 'text_end', contentIndex: 0, content: text, partial });
      source.push({ type: 'done', reason: 'stop', message: partial });
      source.end();
    }
    await setImmediate();
    t.mock.timers.reset();
    assert.equal((await handle.read(receipt)).text, (prior === 'narrated' ? 'Checking. \n\n' : '') + text);
    await relay.closeAndDrain();
    if (route === 'engine') await harness.close();
    t.diagnostic(JSON.stringify({ route, prior, holdChars, first, released }));
    return { first, released };
  } finally {
    t.mock.timers.reset();
    await flue.stop();
  }
}

for (const route of ['ordinary', 'engine'] as const) {
  for (const prior of ['none', 'tool', 'narrated'] as const) {
    for (const hold of [120, 400]) {
      test(`Flue updates at 350 units/s: ${route}, prior ${prior}, hold ${hold}`, { timeout: 5000 }, async t => {
        const result = await withBatchTurn(() => measure(t, route, prior, hold));
        const crossing = 20 * Math.ceil(hold / word.length);
        const expected = prior === 'narrated' && crossing < 1000 ? crossing + 1000 : crossing;
        assert.deepEqual(result, { first: expected, released: expected });
      });
    }
  }
}
