import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall, type Message, type ToolResultMessage, type UserMessage } from '@earendil-works/pi-ai';

import { SlackHarnessTurn, slackHarnessPrompt, type CompletedSlackTool } from '../src/agents/slack-harness.ts';
import { CHICKPEA_SLACK_AGENT_NAME } from '../src/agents/names.ts';
import { bindCurrentRequestConversation, memoryToolPolicyInterceptor, serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { PracticeWorker, type LinkProgress, type LinkRequest } from '../src/sandbox/native/practice-worker.ts';

const turnJobId = 'msg:C1:123.000001';
const signal = new AbortController().signal;
const tool = { name: 'orders', description: 'Look up an order', parameters: { type: 'object' } };
const system: Message = { role: 'system', timestamp: 0, content: 'Answer in Slack.', toolsAdded: [tool] };
const user = (content: string): UserMessage => ({ role: 'user', content, timestamp: 0 });
function request(body: string, id = turnJobId) {
  const envelope = serializeCurrentRequestEnvelope(body, false, 'U1', '123.000001', { schemaVersion: 2 });
  return user(`<slack_message type="slack.message" turnJobId="${id}" slackUserId="U1" messageTs="123.000001">\n${body}\n${envelope}\n</slack_message>`);
}
const question = request('What color?');
const result: ToolResultMessage = {
  role: 'toolResult', toolName: tool.name, toolCallId: 'call', isError: false, timestamp: 0,
  content: [{ type: 'text', text: 'blue' }],
};
const read: LinkProgress = { kind: 'read', seq: 2, name: 'lookup', callId: 'call', args: { order: '42' } };
const call = (order = '42') => fauxAssistantMessage(fauxToolCall(tool.name, { order }, { id: 'call' }), { stopReason: 'toolUse' });

function harness(
  progress: (LinkProgress | Promise<LinkProgress>)[],
  authorize = async () => true,
  stop = (): LinkProgress => ({ kind: 'stopped' }),
  tools: ConstructorParameters<typeof SlackHarnessTurn>[0]['tools'] = [{ name: tool.name, alias: 'lookup' }],
) {
  const sent: LinkRequest['command'][] = [];
  const turn = new SlackHarnessTurn({
    turnJobId, tools, authorize,
    open: () => ({
      job: { hostId: 'host', harness: 'codex', instanceId: 'thread', submissionId: randomUUID(),
        generation: 1, fundingId: 'offline', model: 'fixture', expiresAt: Date.now() + 30_000 },
      async exchange({ job, command }) {
        sent.push(command);
        if (command.kind === 'stop') return { job, progress: stop() };
        if (command.kind === 'erase') return { job, progress: { kind: 'erased' } };
        return { job, progress: await progress.shift() };
      },
    }),
  });
  return { turn, sent };
}

test('Slack signals survive Flue roster changes without carrying prior tool results into a new launch', () => {
  const notices = [
    user('<signal type="instructions">\nSystem instructions updated.\n</signal>'),
    user('<signal type="resources" resource="tool">\nA tool was removed.\n</signal>'),
  ];
  const late = request('Actually, which size?');
  const messages = [system, request('Another conversation', 'other'), question, result, late, ...notices];
  assert.deepEqual(slackHarnessPrompt(messages, turnJobId), {
    instructions: system.content, message: question.content + '\n\n' + late.content,
  });
  for (const end of [user('unframed'), request('another', 'other'), user('<slack_message turnJobId="' + turnJobId + '">bad')]) {
    assert.throws(() => slackHarnessPrompt([...messages, end], turnJobId), /Slack turn/);
  }
});

test('attachment evidence needs its original Slack message and the host-bound conversation', async () => {
  const signal = (channel = 'C1', userId = 'U1') => user(
    `<slack_attachment_context type="slack.attachment_context" turnJobId="${turnJobId}" workspaceId="T1" channelId="${channel}" threadTs="123.000001" slackUserId="${userId}" messageTs="123.000001">\n` +
    'The file is blue.\n' + serializeCurrentRequestEnvelope('What color?', false, userId, '123.000001', { schemaVersion: 2 }) +
    '\n</slack_attachment_context>');
  const prompt = (...items: Message[]) => slackHarnessPrompt([system, ...items], turnJobId);
  assert.throws(() => prompt(question, signal()), /Slack turn/);
  await memoryToolPolicyInterceptor(
    { type: 'agent', operationId: 'upload', operationKind: 'prompt' },
    { agentName: CHICKPEA_SLACK_AGENT_NAME, submissionId: 'upload' }, async () => {
      bindCurrentRequestConversation({ workspaceId: 'T1', channelId: 'C1', threadTs: '123.000001' });
      assert.equal(prompt(question, signal()).message, question.content + '\n\n' + signal().content);
      assert.throws(() => prompt(signal()), /Slack turn/);
      assert.throws(() => prompt(question, signal('C2')), /Slack turn/);
      assert.throws(() => prompt(question, signal('C1', 'U2')), /Slack turn/);
      assert.throws(() => prompt(question, signal(), signal()), /Slack turn/);
      assert.throws(() => prompt(request('Other', 'other'), signal()), /Slack turn/);
    },
  );
});

test('a worker gets only an approved tool and the result of its own call', async () => {
  const { turn, sent } = harness([{ kind: 'model', seq: 1 }, read, { kind: 'model', seq: 3 }, { kind: 'answer', text: 'Blue' }]);
  const messages = [{ ...system, toolsAdded: [tool, { ...tool, name: 'write' }] }, question];
  assert.deepEqual(await turn.step(messages, signal), { kind: 'tool', name: 'orders', args: { order: '42' }, callId: 'call' });
  assert.deepEqual(await turn.step([...messages, call(), result], signal), { kind: 'answer', text: 'Blue' });
  await assert.rejects(turn.step(messages, signal), /new Slack follow-up/);
  await turn.close();
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'result', 'permit', 'erase']);
  assert.ok(sent[0]?.kind === 'start');
  assert.deepEqual(sent[0].turn.reads, [{ name: 'lookup', description: tool.description, inputSchema: tool.parameters }]);
  assert.deepEqual(sent[2], { kind: 'result', seq: 2, output: 'blue' });
});

test('a mounted tool keeps its Flue name across reserved names, collisions and truncation', async () => {
  const names = ['mcp__shop__get', 'cp_0_mcp__shop__get', 'message_user', 'ask_user', 'a'.repeat(70), 'a'.repeat(71), 'a.b'];
  const messages = [{ ...system, toolsAdded: names.map((name) => ({ ...tool, name })) }, question];
  const { turn, sent } = harness([
    { kind: 'model', seq: 1 }, { ...read, name: 'cp_0_mcp__shop__get' },
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'Blue' },
  ], undefined, undefined, 'mounted');
  const event = await turn.step(messages, signal);
  assert.deepEqual(event, { kind: 'tool', name: names[0], args: { order: '42' }, callId: 'call' });
  assert.ok(sent[0]?.kind === 'start');
  const aliases = sent[0].turn.reads.map(({ name }) => name);
  assert.equal(new Set(aliases).size, names.length);
  assert.equal(aliases[3], 'ask_user');
  for (const alias of aliases) assert.match(alias, /^(?!mcp__|message_user$)[a-zA-Z0-9_-]{1,64}$/);
  const reply = fauxAssistantMessage(fauxToolCall(names[0]!, { order: '42' }, { id: 'call' }), { stopReason: 'toolUse' });
  await turn.step([...messages, reply, { ...result, toolName: names[0]! }], signal);
  await turn.close();
  assert.deepEqual(sent[2], { kind: 'result', seq: 2, output: 'blue' });
});

test('a worker cannot invoke a tool absent from the selected set', async () => {
  const { turn, sent } = harness([{ kind: 'model', seq: 1 }, { ...read, name: 'write' }]);
  await assert.rejects(turn.step([{ ...system, toolsAdded: [tool, { ...tool, name: 'write' }] }, question], signal), /Unexpected Slack tool/);
  await turn.close();
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'stop', 'erase']);
});

test('a skill can add a tool mid-turn only after the previous worker exits and the result matches', async () => {
  for (const mode of ['ok', 'no access', 'changed result', 'wrong model', 'late', 'no exit']) {
    const commands: string[] = [];
    let restored: readonly CompletedSlackTool[] | undefined;
    const events: LinkProgress[] = [
      { kind: 'model', seq: 1 }, { ...read, name: 'orders' }, { kind: 'stopped' }, { kind: 'erased' },
      { kind: 'model', seq: 1 }, { ...read, seq: 2, name: 'describe', callId: 'more' }, { kind: 'stopped' }, { kind: 'erased' },
    ];
    let authorized = true;
    const turn = new SlackHarnessTurn({
      turnJobId, tools: 'mounted', authorize: async () => authorized,
      open(expiresAt) {
        if (expiresAt) assert.deepEqual(commands, ['start', 'permit', 'stop', 'erase']);
        return {
          job: { hostId: 'host', harness: 'codex', instanceId: 'thread', submissionId: randomUUID(), generation: 1,
            fundingId: 'offline', model: expiresAt && mode === 'wrong model' ? 'other' : 'fixture',
            expiresAt: expiresAt ? expiresAt + (mode === 'late' ? 1 : 0) : Date.now() + 30_000 },
          restore(completed) { restored = completed; },
          async exchange({ job, command }) {
            commands.push(command.kind);
            if (mode === 'no exit' && command.kind === 'stop') throw new Error('No exit');
            return { job, progress: events.shift() };
          },
        };
      },
    });
    await turn.step([system, question], signal);
    authorized = mode !== 'no access';
    const update: Message = { role: 'system', timestamp: 1, content: '', toolsAdded: [{ ...tool, name: 'describe' }] };
    const next = turn.step([system, question, call(), mode === 'changed result' ? { ...result, toolCallId: 'wrong' } : result,
      update, user('<signal type="resources" resource="tool">\nNew tools available.\n</signal>')], signal);
    if (mode === 'ok') {
      assert.deepEqual(await next, { kind: 'tool', name: 'describe', callId: 'more', args: { order: '42' } });
      assert.deepEqual(restored, [{ name: 'orders', callId: 'call', args: { order: '42' }, output: 'blue' }]);
      await turn.close();
    } else {
      await assert.rejects(next, /No exit|Slack/);
      assert.equal(commands.filter((command) => command === 'start').length, 1);
      assert.equal(restored, undefined);
      if (mode !== 'no exit') await turn.close();
    }
  }
});

test('a failed, mismatched or withdrawn read never goes to the worker', async () => {
  for (const change of [{ isError: true }, { toolName: 'other' }, { toolCallId: 'other' }, { content: [] }, undefined]) {
    const { turn, sent } = harness([{ kind: 'model', seq: 1 }, read]);
    await turn.step([system, question], signal);
    const active = change ? system : { ...system, toolsAdded: [] };
    await assert.rejects(turn.step([active, question, call(), { ...result, ...change }], signal), /Slack tool|text part/);
    await turn.close();
    assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'stop', 'erase']);
  }
});

test('a matching tool ID alone does not bind a different Slack request or different arguments', async () => {
  for (const history of [
    [request('Other thread', 'other'), call()],
    [request('Different request'), call()],
    [question, call('43')],
    [question],
  ]) {
    const { turn, sent } = harness([{ kind: 'model', seq: 1 }, read, { kind: 'answer', text: 'Wrong order' }]);
    await turn.step([system, question], signal);
    await assert.rejects(turn.step([system, ...history, result], signal), /Slack/);
    await turn.close();
    assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'stop', 'erase']);
  }
});

test('two simultaneous steps cannot launch two workers or share a permit', async () => {
  const { turn, sent } = harness([{ kind: 'model', seq: 1 }, { kind: 'answer', text: 'Blue' }]);
  const first = turn.step([system, question], signal);
  const second = turn.step([system, question], signal);
  const [one, two] = await Promise.allSettled([first, second]);
  assert.equal(one.status, 'fulfilled');
  assert.equal(two.status, 'rejected');
  await turn.close();
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'erase']);
});

test('Stop releases a blocked worker exchange before its late model request', { timeout: 1000 }, async () => {
  const abort = new AbortController();
  const delayed = Promise.withResolvers<LinkProgress>();
  const { turn, sent } = harness([delayed.promise]);
  const waiting = turn.step([system, question], abort.signal);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent.map(({ kind }) => kind), ['start']);
  abort.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await turn.close();
  delayed.resolve({ kind: 'model', seq: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'stop', 'erase']);
});

test('an answer arriving after the worker lease is unusable', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  let checks = 0;
  const { turn, sent } = harness([{ kind: 'model', seq: 1 }, { kind: 'answer', text: 'Late' }], async () => {
    if (++checks === 3) t.mock.timers.tick(30_000);
    return true;
  });
  await assert.rejects(turn.step([system, question], signal), /expired/);
  await turn.close();
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'stop', 'erase']);
});

test('Slack cleanup waits for a confirmed worker exit before erasing an interrupted read', async () => {
  const route = { hostId: 'host', harness: 'codex', fundingId: 'offline', model: 'fixture' };
  const events: string[] = [];
  const worker = new PracticeWorker(route, {
    async execute(turn, permit) {
      await permit();
      return turn.reads[0]!.call({ order: '42' }, 'call');
    },
    async stop() {
      events.push('stop');
      return events.length > 1;
    },
    async erase() { events.push('erase'); },
  });
  const turn = new SlackHarnessTurn({
    turnJobId, tools: [{ name: tool.name, alias: 'lookup' }], authorize: async () => true,
    open: () => ({
      job: { ...route, instanceId: 'thread', submissionId: randomUUID(), generation: 1, expiresAt: Date.now() + 30_000 },
      exchange: (request) => worker.receive(request),
    }),
  });
  assert.equal((await turn.step([system, question], signal)).kind, 'tool');
  await turn.close();
  assert.deepEqual(events, ['stop', 'stop', 'erase']);
});

test('a worker that stays in stopping cannot extend cleanup or be marked erased', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const { turn, sent } = harness([{ kind: 'model', seq: 1 }, read], undefined, () => {
    assert.equal(sent.length, 3);
    t.mock.timers.tick(6000);
    return { kind: 'stopping' };
  });
  await turn.step([system, question], signal);
  await assert.rejects(turn.close(), /expired/);
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'stop']);
});
