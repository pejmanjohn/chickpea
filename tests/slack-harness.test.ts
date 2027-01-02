import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import timers from 'node:timers/promises';
import { fauxAssistantMessage, fauxToolCall, type Message, type ToolResultMessage, type UserMessage } from '@earendil-works/pi-ai';

import { toolBoundaries } from '../src/slack/tool-boundary.ts';
import { textFile, uploadMessages } from './helpers/engine-uploads.ts';
import { SlackHarnessTurn, slackHarnessPrompt, type CompletedSlackTool, type SlackHarnessLink } from '../src/agents/slack-harness.ts';
import { agentMemoryPromptBlock } from '../src/memory/runtime.ts';
import { promptMemoryText } from '../src/slack/web-client-context.ts';
import { CHICKPEA_SLACK_AGENT_NAME } from '../src/agents/names.ts';
import { bindCurrentRequestConversation, memoryToolPolicyInterceptor, serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import type { RestoredFileCheck } from '../src/sandbox/native/daemon-protocol.ts';
import { specs } from '../src/sandbox/native/engine-spec.ts';
import { PracticeWorker, type LinkProgress, type LinkRequest } from '../src/sandbox/native/practice-worker.ts';
import { SLACK_STREAM_ANSWER_ACKNOWLEDGEMENT } from '../src/slack/presentation-intent.ts';

const turnJobId = 'msg:C1:123.000001';
const codexModel = 'openai/gpt-6-astra';
const codexBudget = (272_000 * 0.9 - 128_000) * 3 - 16_384;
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
const read: Extract<LinkProgress, { kind: 'read' }> = { kind: 'read', seq: 2, name: 'lookup', callId: 'call', args: { order: '42' } };
const call = (order = '42') => fauxAssistantMessage(fauxToolCall(tool.name, { order }, { id: 'call' }), { stopReason: 'toolUse' });

function harness(
  progress: (LinkProgress | Promise<LinkProgress> | (() => LinkProgress))[],
  authorize: ConstructorParameters<typeof SlackHarnessTurn>[0]['authorize'] = async () => true,
  stop = (): LinkProgress => ({ kind: 'stopped' }),
  tools: ConstructorParameters<typeof SlackHarnessTurn>[0]['tools'] = [{ name: tool.name, alias: 'lookup' }],
  capabilities: Pick<SlackHarnessLink, 'failure' | 'rejectedTool' | 'media' | 'renderPage' | 'maxImageBytes' | 'maxResultLength' | 'retool' | 'firstPermit' | 'followUp'> = {},
  reserved?: RegExp,
  fileCheckMode: boolean | 'workspace' = false,
  host = false,
  history = false,
  overrides: Partial<ConstructorParameters<typeof SlackHarnessTurn>[0]> = {},
) {
  const sent: LinkRequest['command'][] = [];
  const reasons: (string | undefined)[] = [];
  const restores: (readonly CompletedSlackTool[])[] = [];
  const checks: (RestoredFileCheck | undefined)[] = [];
  const turn = new SlackHarnessTurn({
    turnJobId, tools, authorize, history, freshFileCheck: fileCheckMode === true, exportOnlyRepair: fileCheckMode === 'workspace',
    hostRelease: () => host && { holdChars: 120 }, ...(reserved ? { reserved } : {}),
    open(expiresAt, reason) {
      reasons.push(reason);
      return {
        ...capabilities,
        job: { hostId: 'host', harness: capabilities.media ? 'claude-code' : 'codex', instanceId: 'thread', submissionId: randomUUID(),
          generation: 1, fundingId: 'offline', expiresAt: expiresAt ?? Date.now() + 30_000,
          model: capabilities.media ? 'anthropic/claude-sonnet-5' : codexModel },
        restore(completed, check) { restores.push(completed); checks.push(check); },
        async exchange({ job, command }) {
          sent.push(command);
          if (command.kind === 'stop') return { job, progress: stop() };
          if (command.kind === 'erase') return { job, progress: { kind: 'erased' } };
          const next = progress.shift();
          return { job, progress: typeof next === 'function' ? next() : await next };
        },
      };
    },
    ...overrides,
  });
  return { turn, sent, restores, reasons, checks };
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
  for (const end of [user('unframed'), request('another', 'other')]) {
    assert.throws(() => slackHarnessPrompt([...messages, end], turnJobId), { reason: 'engine_turn_missing' });
  }
  const malformed = user('<slack_message turnJobId="' + turnJobId + '">bad');
  assert.throws(() => slackHarnessPrompt([...messages, malformed], turnJobId), { reason: 'engine_turn_invalid' });
});

test('attachment evidence needs its original Slack message and the host-bound conversation', async () => {
  const signal = (channel = 'C1', userId = 'U1') => user(
    `<slack_attachment_context type="slack.attachment_context" turnJobId="${turnJobId}" workspaceId="T1" channelId="${channel}" threadTs="123.000001" slackUserId="${userId}" messageTs="123.000001">\n` +
    'The file is blue.\n' + serializeCurrentRequestEnvelope('What color?', false, userId, '123.000001', { schemaVersion: 2 }) +
    '\n</slack_attachment_context>');
  const prompt = (...items: Message[]) => slackHarnessPrompt([system, ...items], turnJobId);
  assert.throws(() => prompt(question, signal()), { reason: 'engine_turn_invalid' });
  await memoryToolPolicyInterceptor(
    { type: 'agent', operationId: 'upload', operationKind: 'prompt' },
    { agentName: CHICKPEA_SLACK_AGENT_NAME, submissionId: 'upload' }, async () => {
      bindCurrentRequestConversation({ workspaceId: 'T1', channelId: 'C1', threadTs: '123.000001' });
      assert.equal(prompt(question, signal()).message, question.content + '\n\n' + signal().content);
      assert.throws(() => prompt(signal()), { reason: 'engine_turn_missing' });
      assert.throws(() => prompt(question, signal('C2')), { reason: 'engine_turn_invalid' });
      assert.throws(() => prompt(question, signal('C1', 'U2')), { reason: 'engine_turn_invalid' });
      assert.throws(() => prompt(question, signal(), signal()), { reason: 'engine_turn_invalid' });
      assert.throws(() => prompt(request('Other', 'other'), signal()), { reason: 'engine_turn_missing' });
    },
  );
});

function fileCheck(body = 'What color?', channel = 'C1', memoryInfluenced = false) {
  return user(
    `<slack_file_delivery_check type="slack.file_delivery_check" turnJobId="${turnJobId}" workspaceId="T1" channelId="${channel}" boundThreadTs="123.000001" originalType="slack.message" slackUserId="U1" messageTs="123.000001">\n` +
    'Check the files.\n' + serializeCurrentRequestEnvelope(body, memoryInfluenced, 'U1', '123.000001', { schemaVersion: 2 }) +
    '\n</slack_file_delivery_check>');
}

function withConversation(run: () => Promise<void>) {
  return memoryToolPolicyInterceptor(
    { type: 'agent', operationId: 'export', operationKind: 'prompt' },
    { agentName: CHICKPEA_SLACK_AGENT_NAME, submissionId: 'export' }, async () => {
      bindCurrentRequestConversation({ workspaceId: 'T1', channelId: 'C1', threadTs: '123.000001' });
      await run();
    },
  );
}

test('a file check resumes only its answered request, once, with its calls, answer and current mounted tools', async () => {
  const toolsAdded = ['write', 'glob', 'complete_file_delivery', 'bash', 'mcp__orders'].map((name) => ({ ...tool, name }));
  const messages = [{ ...system, toolsAdded }, question];
  const write = { path: 'report.txt', content: 'earlier body' };
  const reply = fauxAssistantMessage(fauxToolCall('write', write, { id: 'call' }), { stopReason: 'toolUse' });
  const written = [...messages, reply, { ...result, toolName: 'write' }];
  const draft = [...written, fauxAssistantMessage('unposted draft')];
  const resuming = [...draft, fileCheck()];
  const { turn, sent, restores, reasons, checks } = harness([
    { kind: 'model', seq: 1 }, { ...read, name: 'write', args: write },
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'unposted draft' },
    { kind: 'model', seq: 1 }, { kind: 'answer', text: 'checked' },
  ], undefined, undefined, 'mounted', {}, /^cp_/);
  await assert.rejects(turn.step(resuming, signal), { reason: 'engine_file_check_invalid' });
  await withConversation(async () => {
    assert.throws(() => slackHarnessPrompt([question, fileCheck('What color?', 'C1', true)], turnJobId), { reason: 'engine_file_check_mismatch' });
    await assert.rejects(turn.step(resuming, signal), { reason: 'engine_file_check_unexpected' });
    assert.equal(sent.length, 0);
    await turn.step(messages, signal);
    await assert.rejects(turn.step(resuming, signal), { reason: 'engine_file_check_unexpected' });
    await turn.step(written, signal);
    for (const [invalid, reason] of [
      [[...draft, fileCheck('What color?', 'C2')], 'engine_file_check_invalid'],
      [[...draft, fileCheck('What color?', 'C1', true)], 'engine_file_check_mismatch'],
      [[...resuming, fileCheck()], 'engine_file_check_invalid'],
      [[messages[0]!, request('Different question'), reply, result, fileCheck()], 'engine_file_check_unexpected'],
    ] as const) {
      await assert.rejects(turn.step([...invalid], signal), { reason });
    }
    assert.deepEqual(await turn.step(resuming, signal), { kind: 'answer', text: 'checked' });
    await assert.rejects(turn.step(resuming, signal), { reason: 'engine_file_check_unexpected' });
    await turn.close();
  });
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'result', 'permit', 'erase', 'start', 'permit', 'erase']);
  assert.ok(sent[5]?.kind === 'start');
  assert.deepEqual(sent[5].turn.reads.map(({ name }) => name), toolsAdded.map(({ name }) => name));
  assert.equal(sent[5].turn.message, question.content);
  assert.deepEqual(restores, [[{ name: 'write', callId: 'call', args: write, output: 'blue' }]]);
  assert.deepEqual(checks, [{ previousAnswer: 'unposted draft', continuation: fileCheck().content }]);
  assert.deepEqual(reasons, [undefined, 'file_check']);
});

test('a file check keeps more than 64 calls, including unmounted tools, and up to a million answer units', async () => {
  await withConversation(async () => {
    for (const [count, size] of [[64, 128_000], [65, 1], [1, 128_001], [1, 1024 * 1024]] as const) {
      const progress: LinkProgress[] = [];
      const { turn, sent, restores, checks } = harness(progress, undefined, undefined, 'mounted');
      const messages: Message[] = [system, question];
      for (let i = 0; i < count; i++) {
        const id = 'call_' + i;
        progress.push({ kind: 'model', seq: 2 * i + 1 }, { ...read, name: tool.name, seq: 2 * i + 2, callId: id });
        await turn.step(messages, signal);
        messages.push(fauxAssistantMessage(fauxToolCall(tool.name, { order: '42' }, { id }), { stopReason: 'toolUse' }),
          { ...result, toolCallId: id, isError: i === 0 });
      }
      const text = '文'.repeat(size);
      progress.push({ kind: 'model', seq: 2 * count + 1 }, { kind: 'answer', text },
        { kind: 'model', seq: 1 }, { kind: 'answer', text: 'done' });
      await turn.step(messages, signal);
      messages.push(fauxAssistantMessage(text), { role: 'system', timestamp: 1, content: '',
        toolsRemoved: [{ name: tool.name }], toolsAdded: [{ ...tool, name: 'bash' }] }, fileCheck());
      const next = turn.step(messages, signal);
      assert.deepEqual(await next, { kind: 'answer', text: 'done' });
      assert.deepEqual(checks, [{ previousAnswer: text, continuation: fileCheck().content }]);
      assert.deepEqual(restores[0], Array.from({ length: count }, (_, i): CompletedSlackTool => ({
        name: tool.name, callId: 'call_' + i, args: read.args, output: 'blue', ...(i === 0 ? { error: true } : {}),
      })));
      const start = sent.findLast(({ kind }) => kind === 'start');
      assert.ok(start?.kind === 'start');
      assert.deepEqual(start.turn.reads.map(({ name }) => name), ['bash']);
      await turn.close();
    }
  });
});

test('a workspace file check restores completed commands but presents only export tools before Flue rerenders', async () => {
  const { turn, sent, restores } = harness([
    { kind: 'model', seq: 1 }, { ...read, name: 'workspace_exec', args: { command: 'make' } },
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'draft' },
    { kind: 'model', seq: 1 }, { kind: 'answer', text: 'done' },
  ], undefined, undefined, 'mounted', {}, undefined, 'workspace');
  const toolsAdded = ['workspace_exec', 'bash', 'post_artifact', 'complete_file_delivery'].map(name => ({ ...tool, name }));
  const messages: Message[] = [{ ...system, toolsAdded }, question];
  await turn.step(messages, signal);
  messages.push(fauxAssistantMessage(fauxToolCall('workspace_exec', { command: 'make' }, { id: 'call' }),
    { stopReason: 'toolUse' }), { ...result, toolName: 'workspace_exec' });
  await turn.step(messages, signal);
  await withConversation(async () => {
    await turn.step([...messages, fauxAssistantMessage('draft'), fileCheck()], signal);
  });
  await turn.close();
  const start = sent.findLast(command => command.kind === 'start');
  assert.deepEqual(start?.turn.reads.map(t => t.name), ['post_artifact', 'complete_file_delivery']);
  assert.equal(restores[0]?.[0]?.name, 'workspace_exec');
});

test('the Codex lab can still start a fresh export without the transcript', async () => {
  const { turn, sent, restores } = harness([
    { kind: 'model', seq: 1 }, { ...read, name: tool.name },
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'draft' },
    { kind: 'model', seq: 1 }, { kind: 'answer', text: 'done' },
  ], undefined, undefined, 'mounted', {}, undefined, true);
  const messages = [{ ...system, toolsAdded: [tool, { ...tool, name: 'glob' }] }, question];
  await turn.step(messages, signal);
  await turn.step([...messages, call(), result], signal);
  await withConversation(async () => {
    await turn.step([...messages, call(), result, fauxAssistantMessage('draft'), fileCheck()], signal);
  });
  const start = sent[5];
  assert.ok(start?.kind === 'start');
  assert.deepEqual(start.turn.reads.map(({ name }) => name), ['glob']);
  assert.equal(start.turn.message, question.content + '\n\n' + fileCheck().content);
  assert.deepEqual(restores, []);
  await turn.close();
});

test('a worker gets only an approved tool and the result of its own call', async () => {
  const { turn, sent } = harness([{ kind: 'model', seq: 1 }, read, { kind: 'model', seq: 3 }, { kind: 'answer', text: 'Blue' }]);
  const messages = [{ ...system, toolsAdded: [tool, { ...tool, name: 'write' }] }, question];
  assert.deepEqual(await turn.step(messages, signal), { kind: 'tool', name: 'orders', args: { order: '42' }, callId: 'call' });
  assert.deepEqual(await turn.step([...messages, call(), result], signal), { kind: 'answer', text: 'Blue' });
  await assert.rejects(turn.step(messages, signal), { reason: 'engine_follow_up_expected' });
  await turn.close();
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'result', 'permit', 'erase']);
  assert.ok(sent[0]?.kind === 'start');
  assert.deepEqual(sent[0].turn.reads, [{ name: 'lookup', description: tool.description, inputSchema: tool.parameters }]);
  assert.deepEqual(sent[2], { kind: 'result', seq: 2, output: 'blue' });
});

test('a Slack step can spend only one permit and the next step must earn a new one', async () => {
  const first = { kind: 'model', seq: 1 } as const;
  const duplicate = harness([first, { kind: 'model', seq: 2 }]);
  await assert.rejects(duplicate.turn.step([system, question], signal), { reason: 'engine_second_request' });
  assert.equal(duplicate.sent.filter((command) => command.kind === 'permit').length, 1);
  await duplicate.turn.close();
  for (const next of [{ kind: 'answer', text: 'Wrong' } as const, { ...read, seq: 3, callId: 'another' }]) {
    const { turn } = harness([first, read, next]);
    await turn.step([system, question], signal);
    await assert.rejects(turn.step([system, question, call(), result], signal), { reason: next.kind === 'answer' ? 'engine_answer_unpermitted' : 'engine_tool_no_permit' });
    await turn.close();
  }
});

async function streamingTurn(events: Parameters<typeof harness>[0], authorize: Parameters<typeof harness>[1], host = false) {
  const name = 'stream_answer';
  const messages = [{ ...system, toolsAdded: [{ ...tool, name }] }, question];
  const { turn } = harness([
    { kind: 'model', seq: 1 }, { ...read, name, args: {} }, { kind: 'model', seq: 3 }, ...events,
  ], authorize, undefined, 'mounted', {}, undefined, false, host);
  assert.equal((await turn.step(messages, signal)).kind, 'tool');
  const reply = fauxAssistantMessage(fauxToolCall(name, {}, { id: 'call' }), { stopReason: 'toolUse' });
  const history: Message[] = [...messages, reply, { ...result, toolName: name,
    content: [{ type: 'text', text: JSON.stringify(SLACK_STREAM_ANSWER_ACKNOWLEDGEMENT) }] }];
  return (append: (delta: string) => void, abort = signal) => turn.step(history, abort, append);
}

const piece = (length: number): LinkProgress => ({ kind: 'running', prefix: { seq: 3, text: 'x'.repeat(length) } });

test('a hundred pieces per second need four prefix checks and a separate immediate answer check', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const checks: number[] = [];
  const released: number[][] = [];
  const answer = { kind: 'answer' as const, text: 'x'.repeat(101) };
  const run = await streamingTurn([...Array.from({ length: 100 }, (_, i) => () => {
    t.mock.timers.tick(10);
    return piece(i + 1);
  }), answer], async (phase) => {
    if (phase === 'prefix' || phase === 'answer') checks.push(Date.now());
    return true;
  });
  assert.deepEqual(await run(delta => released.push([Date.now(), delta.length])), answer);
  assert.deepEqual(checks, [1090, 1340, 1590, 1840, 2000]);
  assert.deepEqual(released, [[1090, 9], [1340, 25], [1590, 25], [1840, 25]]);
});

test('revocation during a held poll suppresses the pending prefix at the next window', { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const pending = Promise.withResolvers<LinkProgress>();
  const checks: number[] = [];
  const parts: string[] = [];
  const polling = Promise.withResolvers<void>();
  const run = await streamingTurn([piece(1), () => { polling.resolve(); return piece(2); }, pending.promise], async (phase) => {
    if (phase === 'prefix') checks.push(Date.now());
    return Date.now() < 1080;
  });
  const result = assert.rejects(run(delta => parts.push(delta)), { reason: 'engine_access_ended' });
  await polling.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(80);
  await result;
  assert.deepEqual(checks, [1080]);
  assert.deepEqual(parts, []);
  pending.resolve(piece(3));
});

test('Stop during a batch authorization suppresses all held text', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const abort = new AbortController();
  const parts: string[] = [];
  const run = await streamingTurn([piece(1), piece(2), () => {
    t.mock.timers.tick(250);
    return piece(3);
  }], async (phase) => {
    if (phase === 'prefix' && Date.now() >= 1250) abort.abort();
    return true;
  });
  await assert.rejects(run(delta => parts.push(delta), abort.signal), { name: 'AbortError' });
  assert.deepEqual(parts, []);
});

test('only an acknowledged declaration releases new text from its own authorized permit', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const waits: number[] = [];
  t.mock.method(timers, 'setTimeout', async (ms: number) => { waits.push(ms); });
  const name = 'stream_answer';
  const messages = [{ ...system, toolsAdded: [{ ...tool, name }] }, question];
  const reply = fauxAssistantMessage(fauxToolCall(name, {}, { id: 'call' }), { stopReason: 'toolUse' });
  const prefix = (text: string, seq = 3): LinkProgress => ({ kind: 'running', prefix: { seq, text } });
  const full = { kind: 'answer', text: 'Blue and green.' } as const;
  const cases: Record<string, LinkProgress[]> = {
    repeated: [{ kind: 'running' }, prefix('Blue '), prefix('Blue '), prefix('Blue and'), full],
    beforeText: [{ ...read, seq: 4, callId: 'other', name }],
    failed: [prefix('Blue '), full],
    changed: [prefix('Blue '), prefix('Red'), full],
    foreign: [prefix('Blue ', 1), full],
    mismatch: [prefix('Blue '), { kind: 'answer', text: 'Red' }],
    retry: [prefix('Blue '), { kind: 'model', seq: 4 }],
    tool: [prefix('Blue '), { ...read, seq: 4, callId: 'other', name }],
    refused: [prefix('Blue '), full],
    revoked: [prefix('Blue '), prefix('Blue and'), full],
  };
  for (const [scenario, events] of Object.entries(cases)) {
    waits.length = 0;
    const parts: string[] = [];
    const { turn, sent } = harness([
      { kind: 'model', seq: 1 }, { ...read, name, args: {} }, { kind: 'model', seq: 3 }, ...events,
    ], async () => scenario !== 'revoked' || !parts.length, undefined, 'mounted');
    assert.equal((await turn.step(messages, signal)).kind, 'tool');
    const text = scenario === 'refused' ? 'Not available' : SLACK_STREAM_ANSWER_ACKNOWLEDGEMENT;
    const outcome = turn.step([...messages, reply, { ...result, toolName: name, isError: scenario === 'failed',
      content: [{ type: 'text', text: JSON.stringify(text) }] }], signal, (delta) => parts.push(delta));
    const refused = scenario === 'refused' || scenario === 'failed';
    if (scenario === 'repeated') {
      assert.deepEqual(await outcome, full);
      assert.deepEqual(waits, [25, 25]);
    } else if (scenario === 'beforeText') {
      assert.deepEqual(await outcome, { kind: 'tool', name, callId: 'other', args: read.args, afterTool: true });
    } else await assert.rejects(outcome, { reason:
      scenario === 'mismatch' ? 'engine_answer_diverged' : scenario === 'revoked' ? 'engine_access_ended'
        : scenario === 'retry' || scenario === 'tool' ? 'engine_prefix_interrupted' : 'engine_answer_prefix' }, scenario);
    assert.deepEqual(parts, scenario === 'repeated' ? ['Blue '] :
      scenario === 'foreign' || refused || scenario === 'beforeText' ? [] : ['Blue '], scenario);
    assert.deepEqual(sent.filter(({ kind }) => kind === 'permit'), [
      { kind: 'permit', seq: 1 }, { kind: 'permit', seq: 3, ...(refused ? {} : { streamAnswer: true }) },
    ]);
    await turn.close();
  }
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

test('the same mounted catalog uses each native engine’s tool names at the 64-character limit', async () => {
  const full = 'a'.repeat(64);
  const names = ['mcp__shop__lookup_order', 'cp_0_mcp__shop__lookup_order', full, full + 'x', full + 'y', 'order.info'];
  const messages = [{ ...system, toolsAdded: names.map(name => ({ ...tool, name })) }, question];
  for (const engine of ['codex', 'claude-code'] as const) {
    const alias = engine === 'codex' ? 'cp_0_mcp__shop__lookup_order' : names[0]!;
    const { turn, sent } = harness([
      { kind: 'model', seq: 1 }, { ...read, name: alias },
    ], undefined, undefined, 'mounted', { media: engine === 'claude-code' }, specs[engine].reserved);
    try {
      const step = await turn.step(messages, signal);
      assert.ok(step.kind === 'tool');
      assert.equal(step.name, names[0]);
      assert.ok(sent[0]?.kind === 'start');
      assert.deepEqual(sent[0].turn.reads.map(t => t.name), [
        alias, 'cp_1_cp_0_mcp__shop__lookup_order', full, 'cp_3_' + 'a'.repeat(59), 'cp_4_' + 'a'.repeat(59), 'cp_5_order_info',
      ]);
    } finally { await turn.close(); }
  }
});

const rejectedRead = { ...read, name: 'cp_rejected_tool', args: {} };
const rejectedCall = (id: string) => fauxAssistantMessage(fauxToolCall(rejectedRead.name, {}, { id }), { stopReason: 'toolUse' });

test('a rejected batch shares one permit and leaves the queued follow-up for a real tool', async () => {
  const { turn, sent } = harness([{ kind: 'model', seq: 1 }, rejectedRead,
    { ...rejectedRead, seq: 3, callId: 'next' }, { kind: 'model', seq: 4 }, { kind: 'answer', text: 'Done' }],
    undefined, undefined, undefined, { followUp: true });
  const messages: Message[] = [system, question];
  const pending = { headId: turnJobId, ids: ['later'], text: 'Next question', async received() {} };
  const boundary = { pending, running: 0, workEnded: false, answerText: '', pulling: Promise.resolve() };
  await toolBoundaries.run(boundary, async () => {
    for (const id of ['call', 'next']) {
      const step = await turn.step(messages, signal);
      assert.ok(step.kind === 'tool');
      assert.equal(step.callId, id);
      assert.equal(step.name, rejectedRead.name);
      messages.push(rejectedCall(id),
        { ...result, toolName: step.name, toolCallId: id, isError: true });
    }
    assert.deepEqual(await turn.step(messages, signal), { kind: 'answer', text: 'Done' });
  });
  assert.deepEqual(sent.map(c => c.kind), ['start', 'permit', 'result', 'result', 'permit']);
  assert.deepEqual(sent.at(-1), { kind: 'permit', seq: 4 });
  assert.equal(boundary.pending, pending);
  await turn.close();
});

test('a rejection needs a permit, must fail and cannot authorize a real tool', async () => {
  const unpermitted = harness([{ ...rejectedRead, seq: 1 }]);
  await assert.rejects(unpermitted.turn.step([system, question], signal), { reason: 'engine_tool_no_permit' });
  await unpermitted.turn.close();
  for (const success of [true, false]) {
    const { turn } = harness([{ kind: 'model', seq: 1 }, rejectedRead, { ...read, seq: 3, callId: 'next' }]);
    await turn.step([system, question], signal);
    await assert.rejects(turn.step([system, question, rejectedCall('call'),
      { ...result, toolName: rejectedRead.name, isError: !success }], signal),
      { reason: success ? 'engine_result_mismatch' : 'engine_tool_no_permit' });
    await turn.close();
  }
});

test('a selected tool needs a unique binding before launch', async () => {
  const binding = { name: tool.name, alias: 'lookup' };
  for (const tools of [[{ ...binding, name: 'missing' }], [{ ...binding, alias: '' }], [binding, binding]]) {
    const { turn, sent } = harness([], undefined, undefined, tools);
    await assert.rejects(turn.step([system, question], signal), { reason: 'engine_tool_binding_invalid' });
    assert.deepEqual(sent, []);
  }
});

test('a worker cannot invoke a tool absent from the selected set', async () => {
  const { turn, sent } = harness([{ kind: 'model', seq: 1 }, { ...read, name: 'write' }]);
  await assert.rejects(turn.step([{ ...system, toolsAdded: [tool, { ...tool, name: 'write' }] }, question], signal), { reason: 'engine_tool_not_bound' });
  await turn.close();
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'stop', 'erase']);
});

test('a worker cannot invoke a tool when the rejected name is mounted', async () => {
  const { turn, sent } = harness([{ kind: 'model', seq: 1 }, rejectedRead]);
  await assert.rejects(turn.step([{ ...system, toolsAdded: [tool, { ...tool, name: 'cp_rejected_tool' }] }, question], signal), { reason: 'engine_tool_placeholder_mounted' });
  await turn.close();
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'stop', 'erase']);
});

const withheld = "This call completed earlier in this turn and must not be repeated (arguments and output withheld because the Agent's memory was replaced).";
const failed = "This call failed earlier in this turn and must not be repeated (arguments and output withheld because the Agent's memory was replaced).";

async function replacingSave(posts: number, prior: Message[] = [], upload = false) {
  const previous = 'Private old memory.';
  const block = promptMemoryText(agentMemoryPromptBlock(previous)!).replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const names = ['post_message', 'inspect_memory', 'update_agent_memory'];
  const messages: Message[] = [
    ...prior,
    { role: 'system', timestamp: 0, content: 'Answer in Slack.', toolsAdded: names.map((name) => ({ ...tool, name })) },
    request(block),
  ];
  const progress: LinkProgress[] = [];
  const current = { agentId: 'a', revision: 0, body: previous };
  const setup = harness(progress, async phase => {
    assert.equal(typeof phase, 'string');
    return true;
  }, undefined, 'mounted', {}, undefined, false, false, !!prior.length);
  if (upload) {
    messages.pop();
    messages.push(...await uploadMessages(setup.turn, ['FNOTE001', 'FNOTE002'], async id =>
      textFile(id, id === 'FNOTE001' ? previous : 'Unaffected excerpt.'), { body: promptMemoryText(agentMemoryPromptBlock(previous)!) }));
  }
  const step = () => setup.turn.step(messages, signal);
  const management = (value: unknown) => JSON.stringify(JSON.stringify({ ok: true, result: value }));
  const receipt = management({ operationId: 'op', status: 'completed', outcomes: [{
    operationKind: 'update_agent_memory', disposition: 'applied', changed: [{ kind: 'memory', id: 'a', revision: 1 }],
  }] });
  let seq = 0;
  async function finish(name: string, id: string, args: Record<string, string | number>, text: string, isError = false) {
    progress.push({ kind: 'model', seq: ++seq }, { kind: 'read', seq: ++seq, name, callId: id, args });
    assert.equal((await step()).kind, 'tool');
    messages.push(fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: 'toolUse' }),
      { ...result, toolName: name, toolCallId: id, isError, content: [{ type: 'text', text }] });
  }
  for (let i = 0; i < posts; i++) {
    await finish('post_message', 'post' + i, { text: 'Private argument' }, 'Private output ' + previous, i === 1);
  }
  await finish('inspect_memory', 'inspect', { agentId: 'a' }, management(current));
  const args = { expectedRevision: 0, body: 'New note.' };
  await finish('update_agent_memory', 'save', args, receipt);
  seq = 0;
  return {
    ...setup, args,
    async checkFiles() {
      messages.push(fauxAssistantMessage('Saved.'), fileCheck(block));
      progress.push({ kind: 'model', seq: 1 }, { kind: 'answer', text: 'done' });
      await withConversation(async () => { await step(); });
    },
    answer() {
      progress.push({ kind: 'model', seq: ++seq }, { kind: 'answer', text: 'Saved.' });
      return step();
    },
  };
}

test('replacing memory restores earlier posts, failures and inspections without their arguments or output', async () => {
  const { turn, sent, restores, checks, args, answer, checkFiles } = await replacingSave(2);
  await answer();
  assert.deepEqual(restores, [[
    { name: 'post_message', callId: 'post0', args: {}, output: withheld },
    { name: 'post_message', callId: 'post1', args: {}, output: failed, error: true },
    { name: 'inspect_memory', callId: 'inspect', args: {}, output: withheld },
    { name: 'update_agent_memory', callId: 'save', args, output: JSON.stringify({ operationId: 'op', revision: 1 }) },
  ]]);
  assert.equal(checks.length, 1);
  assert.equal(checks[0], undefined);
  await checkFiles();
  assert.deepEqual(restores[1], restores[0]);
  assert.equal(checks[1]?.previousAnswer, 'Saved.');
  const starts = sent.filter(({ kind }) => kind === 'start');
  assert.equal(starts.length, 3);
  assert.deepEqual(starts[2], starts[1]);
  assert.match(JSON.stringify(starts[1]), /New note/);
  assert.doesNotMatch(JSON.stringify([starts[1], restores, checks]), /Private old memory|Private argument|Private output/);
  await turn.close();
});

test('the replacement history retains a 65th call including the save', async () => {
  const full = await replacingSave(62);
  await full.answer();
  assert.equal(full.restores[0]!.length, 64);
  await full.turn.close();
  const overflow = await replacingSave(63);
  await overflow.answer();
  assert.equal(overflow.restores[0]!.length, 65);
  await overflow.turn.close();
});

test('only a matching applied save replaces the prompt, without sending the body to authority', async () => {
  for (const mode of ['saved', 'replace', 'other Agent', 'wrong revision', 'conflict', 'malformed', 'other tool']) {
    const own = { agentId: 'a', revision: 1, body: 'Keep the note.' };
    const current = { agentId: 'a', revision: 0, body: mode === 'saved' ? '' : 'Old note.' };
    const block = agentMemoryPromptBlock(current.body);
    const original = block ? request(promptMemoryText(block).replaceAll('<', '&lt;').replaceAll('>', '&gt;')) : question;
    const inspect = mode === 'other tool' ? 'lookup' : 'inspect_memory';
    const inspectArgs = { agentId: 'a' };
    const saveArgs = { expectedRevision: 0, body: own.body };
    const write = 'update_agent_memory';
    const { turn, sent, reasons, restores } = harness([
      { kind: 'model', seq: 1 }, { kind: 'read', seq: 2, name: inspect, callId: 'read', args: inspectArgs },
      { kind: 'model', seq: 3 }, { kind: 'read', seq: 4, name: write, callId: 'save', args: saveArgs },
      { kind: 'model', seq: mode === 'replace' ? 1 : 5 }, { kind: 'answer', text: 'Saved.' },
    ], async phase => { assert.equal(typeof phase, 'string'); return true; }, undefined, 'mounted');
    const messages: Message[] = [{ ...system, toolsAdded: [inspect, write].map((name) => ({ ...tool, name })) }, original];
    const finish = (name: string, id: string, args: typeof inspectArgs | typeof saveArgs, value: unknown) => {
      const text = value === null ? 'invalid' : JSON.stringify(JSON.stringify({ ok: true, result: value }));
      messages.push(fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: 'toolUse' }),
        { ...result, toolName: name, toolCallId: id, content: [{ type: 'text', text }] });
    };
    await turn.step(messages, signal);
    finish(inspect, 'read', inspectArgs, current);
    await turn.step(messages, signal);
    finish(write, 'save', saveArgs, mode === 'malformed' ? null : {
      operationId: 'operation', status: 'completed', outcomes: [{
        operationKind: write, disposition: mode === 'conflict' ? 'conflict' : 'applied',
        changed: [{ kind: 'memory', id: mode === 'other Agent' ? 'b' : 'a', revision: mode === 'wrong revision' ? 2 : 1 }],
      }],
    });
    const next = turn.step(messages, signal);
    if (mode === 'replace') {
      assert.deepEqual(await next, { kind: 'answer', text: 'Saved.' });
      assert.deepEqual(reasons, [undefined, 'memory']);
      assert.deepEqual(restores, [[
        { name: inspect, callId: 'read', args: {}, output: withheld },
        { name: write, callId: 'save', args: saveArgs, output: JSON.stringify({ operationId: 'operation', revision: 1 }) },
      ]]);
      assert.deepEqual(sent.slice(4).map(({ kind }) => kind), ['stop', 'erase', 'start', 'permit']);
      await turn.close();
      continue;
    }
    assert.deepEqual(await next, { kind: 'answer', text: 'Saved.' });
    assert.deepEqual(restores, []);
    await turn.close();
    assert.deepEqual(sent.slice(4).map(({ kind }) => kind),
      ['result', 'permit', 'erase']);
  }
});

test('a mounted Slack page over the link limit reaches the replacement intact', async () => {
  for (const size of [32_000, 32_001]) {
    const output = '文'.repeat(size);
    const { turn, sent, restores, reasons } = harness([
      { kind: 'model', seq: 1 }, { ...read, name: 'orders' },
      { kind: 'model', seq: size === 32_000 ? 3 : 1 }, { kind: 'answer', text: 'Blue' },
    ], undefined, undefined, 'mounted');
    await turn.step([system, question], signal);
    const step = turn.step([system, question, call(), { ...result, content: [{ type: 'text', text: output }] }], signal);
    assert.deepEqual(await step, { kind: 'answer', text: 'Blue' });
    await turn.close();
    assert.deepEqual(reasons, size === 32_000 ? [undefined] : [undefined, 'result']);
    if (size === 32_000) {
      assert.deepEqual(sent[2], { kind: 'result', seq: 2, output });
      assert.deepEqual(restores, []);
    } else {
      assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'stop', 'erase', 'start', 'permit', 'erase']);
      assert.deepEqual(restores, [[{ name: 'orders', callId: 'call', args: read.args, output }]]);
    }
  }
});

test('native restore retains pages beyond 1 MiB and marks old results when their history exceeds 2 MiB', async () => {
  for (const bytes of [600_000, 1_200_000]) {
    const { turn, restores } = harness([
      { kind: 'model', seq: 1 }, { ...read, name: tool.name },
      { kind: 'model', seq: 3 }, { ...read, name: tool.name, seq: 4, callId: 'second' },
      { kind: 'model', seq: 5 }, { kind: 'answer', text: 'draft' },
      { kind: 'model', seq: 1 }, { kind: 'answer', text: 'done' },
    ], undefined, undefined, 'mounted', { maxResultLength: 2 * 1024 * 1024 - 64 * 1024 });
    const page = { ...result, content: [{ type: 'text' as const, text: 'x'.repeat(bytes) }] };
    const messages: Message[] = [system, question];
    await turn.step(messages, signal);
    messages.push(call(), page);
    await turn.step(messages, signal);
    messages.push(fauxAssistantMessage(fauxToolCall(tool.name, { order: '42' }, { id: 'second' }), { stopReason: 'toolUse' }),
      { ...page, toolCallId: 'second' });
    await turn.step(messages, signal);
    await withConversation(async () => {
      await turn.step([...messages, fauxAssistantMessage('draft'), fileCheck()], signal);
    });
    const [first, last] = restores[0]!;
    assert.equal(last!.output.length, bytes);
    if (bytes === 600_000) assert.equal(first!.output.length, bytes);
    else assert.match(first!.output, /completed earlier.*must not be repeated/);
    await turn.close();
  }
});

test('the retained history limit counts UTF-8 bytes across replacements', async () => {
  const { turn, sent, restores } = harness([
    { kind: 'model', seq: 1 }, { ...read, name: 'orders' },
    { kind: 'model', seq: 1 }, { ...read, name: 'orders', callId: 'second' },
  ], undefined, undefined, 'mounted');
  const page: ToolResultMessage = { ...result, content: [{ type: 'text', text: '文'.repeat(180_000) }] };
  const first = [system, question, call(), page];
  const second = fauxAssistantMessage(fauxToolCall('orders', { order: '42' }, { id: 'second' }), { stopReason: 'toolUse' });
  await turn.step([system, question], signal);
  await turn.step(first, signal);
  await assert.rejects(turn.step([...first, second, { ...page, toolCallId: 'second' }], signal), { reason: 'engine_tool_history_limit' });
  await turn.close();
  assert.equal(restores.length, 1);
  assert.equal(sent.filter(({ kind }) => kind === 'start').length, 2);
});

test('a skill can add a tool mid-turn only after the previous worker exits and the result matches', async () => {
  for (const mode of ['ok', 'no access', 'changed result', 'wrong model', 'late', 'no exit', 'revoked', 'restore failed', 'no restore']) {
    const commands: string[] = [];
    let restored: readonly CompletedSlackTool[] | undefined;
    const events: LinkProgress[] = [
      { kind: 'model', seq: 1 }, { ...read, name: 'orders' }, { kind: 'stopped' }, { kind: 'erased' },
      { kind: 'model', seq: 1 }, { ...read, seq: 2, name: 'describe', callId: 'more' }, { kind: 'stopped' }, { kind: 'erased' },
    ];
    let authorized = true;
    const turn = new SlackHarnessTurn({
      turnJobId, tools: 'mounted', authorize: async () => authorized,
      open(expiresAt, reason) {
        assert.equal(reason, expiresAt ? 'tools' : undefined);
        if (expiresAt) assert.deepEqual(commands, ['start', 'permit', 'stop', 'erase']);
        if (expiresAt && mode === 'revoked') authorized = false;
        return {
          job: { hostId: 'host', harness: 'codex', instanceId: 'thread', submissionId: randomUUID(), generation: 1,
            fundingId: 'offline', model: expiresAt && mode === 'wrong model' ? 'openai/gpt-6-sol' : codexModel,
            expiresAt: expiresAt ? expiresAt + (mode === 'late' ? 1 : 0) : Date.now() + 30_000 },
          ...(mode !== 'no restore' && { restore(completed: readonly CompletedSlackTool[]) {
            if (mode === 'restore failed') throw new Error('Slack restore failed.');
            restored = completed;
          } }),
          async exchange({ job, command }) {
            commands.push(command.kind);
            if (mode === 'no exit' && command.kind === 'stop') throw new Error('No exit');
            if (expiresAt && mode !== 'ok') {
              return { job, progress: { kind: command.kind === 'stop' ? 'stopped' : 'erased' } };
            }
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
      if (mode === 'no exit' || mode === 'restore failed') await assert.rejects(next, /No exit|Slack/);
      else await assert.rejects(next, { reason: mode === 'no restore' ? 'engine_restore_unavailable' :
        mode === 'wrong model' || mode === 'late' ? 'engine_replacement_invalid' :
        mode === 'changed result' ? 'engine_result_mismatch' : 'engine_access_ended' });
      assert.equal(commands.filter((command) => command === 'start').length, 1);
      assert.equal(restored, undefined);
      if (mode !== 'no exit') await turn.close();
      if (mode === 'revoked' || mode === 'restore failed') {
        assert.deepEqual(commands.slice(4), ['stop', 'erase']);
      }
    }
  }
});

test('a matching error reaches the worker and the turn continues to its answer', async () => {
  const { turn, sent } = harness([
    { kind: 'model', seq: 1 }, { ...read, name: tool.name }, { kind: 'model', seq: 3 }, { kind: 'answer', text: 'Denied.' },
  ], undefined, undefined, 'mounted');
  await turn.step([system, question], signal);
  const failure = { ...result, isError: true, content: [{ type: 'text' as const, text: 'Refused' }] };
  await assert.rejects(turn.step([system, question, call(), { ...failure, toolCallId: 'other' }], signal), { reason: 'engine_result_mismatch' });
  assert.deepEqual(await turn.step([system, question, call(), failure], signal), { kind: 'answer', text: 'Denied.' });
  assert.deepEqual(sent[2], { kind: 'result', seq: 2, output: 'Refused', error: true });
  await turn.close();
});

test('a mismatched or withdrawn read never goes to the worker', async () => {
  for (const change of [ { toolName: 'other' }, { toolCallId: 'other' }, { content: [] }, undefined]) {
    const { turn, sent } = harness([{ kind: 'model', seq: 1 }, read]);
    await turn.step([system, question], signal);
    const active = change ? system : { ...system, toolsAdded: [] };
    await assert.rejects(turn.step([active, question, call(), { ...result, ...change }], signal), { reason: change?.content ? 'engine_text_part' : 'engine_result_mismatch' });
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
    await assert.rejects(turn.step([system, ...history, result], signal), {
      reason: history[0] === question ? 'engine_result_mismatch' :
        String(history[0]?.content).includes('Other thread') ? 'engine_turn_missing' : 'engine_request_changed',
    });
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
  assert.equal(two.reason.reason, 'engine_concurrent_step');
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
  await assert.rejects(turn.step([system, question], signal), { reason: 'engine_session_ended' });
  await turn.close();
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'stop', 'erase']);
});

test('Slack cleanup waits for a confirmed worker exit before erasing an interrupted read', async () => {
  const route = { hostId: 'host', harness: 'codex', fundingId: 'offline', model: codexModel };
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
  await assert.rejects(turn.close(), { reason: 'engine_session_ended' });
  assert.deepEqual(sent.map(({ kind }) => kind), ['start', 'permit', 'stop']);
});

test('a retool link takes new tools with the result and can call them under their mounted names', async () => {
  const name = 'mcp__orders__lookup';
  const update: Message = { role: 'system', timestamp: 1, content: '', toolsAdded: [{ ...tool, name }] };
  const { turn, sent, reasons } = harness([
    { kind: 'model', seq: 1 }, { ...read, name: tool.name },
    { kind: 'model', seq: 3 }, { ...read, seq: 4, name, callId: 'more' },
  ], undefined, undefined, 'mounted', { retool: true }, /^cp_/);
  await turn.step([system, question], signal);
  const next = await turn.step([system, question, call(), result, update], signal);
  assert.deepEqual(next, { kind: 'tool', name, callId: 'more', args: read.args, afterTool: true });
  assert.deepEqual(sent[2], { kind: 'result', seq: 2, output: 'blue',
    reads: [tool.name, name].map((name) => ({ name, description: tool.description, inputSchema: tool.parameters })) });
  assert.deepEqual(reasons, [undefined]);
  await turn.close();
});

for (const engine of ['codex', 'claude-code']) {
  test(engine + ' tool results keep multipart text, empty output and image markers without raw bytes', async () => {
    const image = { type: 'image' as const, data: 'private', mimeType: 'image/png' };
    const text = (text: string) => ({ type: 'text' as const, text });
    for (const [content, output] of [
      [[], engine === 'codex' ? '(no tool output)' : ''],
      [[text('')], engine === 'codex' ? '(no tool output)' : ''],
      [[image], '(see attached image)'],
      [[text('left'), image, text('right')], 'left\nright'],
      [[text('x'.repeat(180_000))], 'x'.repeat(180_000)],
      [[text('broken\ud800')], 'broken�'],
    ] as [ToolResultMessage['content'], string][]) {
      const { turn, sent } = harness([{ kind: 'model', seq: 1 }, { ...read, name: tool.name },
        { kind: 'model', seq: 3 }, { kind: 'answer', text: 'Done' }], undefined, undefined, 'mounted',
      { media: engine === 'claude-code', maxResultLength: 2 * 1024 * 1024 - 64 * 1024 });
      await turn.step([system, question], signal);
      await turn.step([system, question, call(), { ...result, content }], signal);
      assert.deepEqual(sent[2], { kind: 'result', seq: 2, output });
      await turn.close();
    }
  });
}

test('the native bridge keeps a useful prefix and a truncation notice at its byte ceiling', async () => {
  const { turn, sent } = harness([{ kind: 'model', seq: 1 }, { ...read, name: tool.name },
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'Done' }], undefined, undefined, 'mounted',
  { maxResultLength: 2 * 1024 * 1024 - 64 * 1024 });
  await turn.step([system, question], signal);
  const text = 'start' + '\0'.repeat(2_100_000);
  await turn.step([system, question, call(), { ...result, content: [{ type: 'text', text }] }], signal);
  const response = sent[2];
  assert.ok(response?.kind === 'result' && !response.error);
  assert.ok(response.output.startsWith('start') && response.output.endsWith('truncated]'));
  assert.ok(Buffer.byteLength(JSON.stringify(response.output)) <= 2 * 1024 * 1024 - 64 * 1024);
  await turn.close();
});

test('a link with a result limit gets a full page or marked prefix without a relaunch', async () => {
  for (const size of [50_000, 128_000, 128_001]) {
    const output = '文'.repeat(size);
    const { turn, sent, reasons } = harness([
      { kind: 'model', seq: 1 }, { ...read, name: tool.name },
      { kind: 'model', seq: 3 }, { kind: 'answer', text: 'Done' },
    ], undefined, undefined, 'mounted', { maxResultLength: 128_000 });
    await turn.step([system, question], signal);
    await turn.step([system, question, call(), { ...result, content: [{ type: 'text', text: output }] }], signal);
    assert.deepEqual(reasons, [undefined]);
    const command = sent[2];
    assert.ok(command?.kind === 'result');
    if (size > 128_000) {
      assert.equal(command.error, undefined);
      assert.ok(command.output.startsWith('文') && command.output.endsWith('truncated]'));
      assert.ok(command.output.length <= 128_000);
    } else assert.deepEqual(command, { kind: 'result', seq: 2, output });
    await turn.close();
  }
});

test('host spends its first check on a whole word, before answer authorization, without a declaration', async () => {
  const word = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<boolean>();
  const parts: string[] = [];
  const checks: string[] = [];
  const { turn, sent } = harness([
    { kind: 'model', seq: 1 },
    ...['B', 'Blu', 'Blue '].map(text => ({ kind: 'running' as const, prefix: { seq: 1, text } })),
    { kind: 'answer', text: 'Blue sky.' },
  ], async (phase) => {
    checks.push(phase);
    if (phase === 'answer') { word.resolve(); return finish.promise; }
    return true;
  }, undefined, undefined, {}, undefined, false, true);
  const step = turn.step([system, question], signal, delta => parts.push(delta));
  await Promise.race([word.promise, step]);
  assert.deepEqual(parts, ['Blue ']);
  assert.equal(checks.filter(phase => phase === 'prefix').length, 1);
  assert.deepEqual(sent[1], { kind: 'permit', seq: 1, streamAnswer: true });
  finish.resolve(true);
  assert.deepEqual(await step, { kind: 'answer', text: 'Blue sky.' });
  await turn.close();
});

for (const mode of ['disabled', 'refused', 'stop', 'foreign', 'mismatch', 'duplicate permit'] as const) {
  test('host prefix cannot release new bytes after ' + mode, async () => {
    const parts: string[] = [];
    const abort = new AbortController();
    const { turn } = harness([
      { kind: 'model', seq: 1 },
      { kind: 'running', prefix: { seq: mode === 'foreign' ? 2 : 1, text: 'Blue ' } },
      ...(mode === 'duplicate permit' ? [{ kind: 'model' as const, seq: 2 }] : []),
      { kind: 'answer', text: 'Red sky.' },
    ], async (phase) => {
      if (phase !== 'prefix') return true;
      if (mode === 'stop') abort.abort();
      return mode !== 'refused';
    }, undefined, undefined, {}, undefined, false, mode !== 'disabled');
    await assert.rejects(turn.step([system, question], abort.signal, delta => parts.push(delta)));
    assert.deepEqual(parts, mode === 'mismatch' || mode === 'duplicate permit' ? ['Blue '] : []);
    await turn.close();
  });
}

test('a declared host step refuses a tool after showing a checked prefix', async () => {
  const run = await streamingTurn([
    { kind: 'running', prefix: { seq: 3, text: 'Blue ' } },
    { ...read, seq: 4, callId: 'other', name: 'stream_answer', args: {} },
  ], undefined, true);
  const parts: string[] = [];
  await assert.rejects(run(delta => parts.push(delta)), { reason: 'engine_prefix_interrupted' });
  assert.deepEqual(parts, ['Blue ']);
});

test('a host tool result must preserve the exact preamble shown before its call', async () => {
  const { turn, sent } = harness([
    { kind: 'model', seq: 1 }, { kind: 'running', prefix: { seq: 1, text: 'Checking ' } }, read,
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'Done.' },
  ], undefined, undefined, undefined, {}, undefined, false, true);
  const parts: string[] = [];
  const step = await turn.step([system, question], signal, delta => parts.push(delta));
  assert.deepEqual(parts, ['Checking ']);
  assert.ok(step.kind === 'tool' && step.preamble === parts[0]);
  const reply = call();
  reply.content.unshift({ type: 'text', text: 'Changed ' });
  await assert.rejects(turn.step([system, question, reply, result], signal), { reason: 'engine_result_mismatch' });
  assert.equal(sent.some(command => command.kind === 'result'), false);
  reply.content[0] = { type: 'text', text: 'Checking ' };
  assert.deepEqual(await turn.step([system, question, reply, result], signal), { kind: 'answer', text: 'Done.' });
  await turn.close();
});

test('file repair disables host snapshots on both the inline start and the explicit permit', async () => {
  const messages = [{ ...system, toolsAdded: [tool, { ...tool, name: 'glob' }] }, question];
  const { turn, sent } = harness([
    { kind: 'model', seq: 1 }, { ...read, name: tool.name },
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'draft' },
    { kind: 'model', seq: 1 }, { kind: 'answer', text: 'checked' },
  ], undefined, undefined, 'mounted', { firstPermit: true }, undefined, false, true);
  const append = () => assert.fail('no repair prefix');
  await turn.step(messages, signal, append);
  await turn.step([...messages, call(), result], signal, append);
  await withConversation(async () => {
    await turn.step([...messages, call(), result, fauxAssistantMessage('draft'), fileCheck()], signal, append);
  });
  assert.deepEqual(sent.flatMap(c => c.kind === 'start' || c.kind === 'permit' ? [c.streamAnswer] : []),
    [true, true, true, undefined, undefined]);
  await turn.close();
});

test('a declared prefix still gets checked and delivered if first-word loading fails', async () => {
  const checks: string[] = [];
  const parts: string[] = [];
  const run = await streamingTurn([piece(1), { kind: 'answer', text: 'xyz' }], async (phase) => {
    checks.push(phase);
    return true;
  });
  let refused = false;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.endsWith('/first-word.ts')) {
        refused = true;
        throw new Error('helper unavailable');
      }
      return next(specifier, context);
    },
  });
  try {
    assert.deepEqual(await run(delta => parts.push(delta)), { kind: 'answer', text: 'xyz' });
    assert.ok(refused);
    assert.deepEqual(parts, ['x']);
    assert.equal(checks.filter(phase => phase === 'prefix').length, 1);
  } finally { hooks.deregister(); }
});

test('a restored declaration alone cannot enable an inline start without host release', async () => {
  const name = 'stream_answer';
  const messages = [{ ...system, toolsAdded: [{ ...tool, name }] }, question];
  const { turn, sent } = harness([
    { kind: 'model', seq: 1 }, { ...read, name, args: {} },
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'draft' },
    { kind: 'answer', text: 'checked' },
  ], undefined, undefined, 'mounted', { firstPermit: true });
  const reply = fauxAssistantMessage(fauxToolCall(name, {}, { id: 'call' }), { stopReason: 'toolUse' });
  const history: Message[] = [...messages, reply, { ...result, toolName: name,
    content: [{ type: 'text', text: JSON.stringify(SLACK_STREAM_ANSWER_ACKNOWLEDGEMENT) }] }];
  const append = () => assert.fail('no prefix expected');
  await turn.step(messages, signal, append);
  await turn.step(history, signal, append);
  // Deliberately bypass the usual policy exclusion of file checks after a declaration.
  await withConversation(async () => {
    await turn.step([...history, fauxAssistantMessage('draft'), fileCheck()], signal, append);
  });
  assert.deepEqual(sent.flatMap(c => c.kind === 'start' || c.kind === 'permit' ? [c.streamAnswer] : []),
    [undefined, undefined, true, undefined]);
  await turn.close();
});

const hostPrefix = (text: string): LinkProgress => ({ kind: 'running', prefix: { seq: 1, text } });
const paragraph = 'Café '.repeat(25);

test('a bound host prefix waits for the hold and live authority, then checks suffixes 250 ms apart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  await withConversation(async () => {
    const checks: number[] = [];
    const emitted: string[] = [];
    const permission = Promise.withResolvers<boolean>();
    const checking = Promise.withResolvers<void>();
    const { turn } = harness([
      { kind: 'model', seq: 1 }, hostPrefix('Café '),
      () => { t.mock.timers.tick(300); return hostPrefix(paragraph); },
      () => { t.mock.timers.tick(249); return hostPrefix(paragraph + 'one '); },
      () => { t.mock.timers.tick(1); return hostPrefix(paragraph + 'one two '); },
      { kind: 'answer', text: paragraph + 'one two three' },
    ], async (phase) => {
      if (phase !== 'prefix') return true;
      checks.push(Date.now());
      checking.resolve();
      return permission.promise;
    }, undefined, undefined, {}, undefined, false, true);
    const step = turn.step([system, question], signal, delta => emitted.push(delta));
    await Promise.race([checking.promise, step]);
    assert.deepEqual(checks, [1300]);
    assert.deepEqual(emitted, []);
    permission.resolve(true);
    assert.equal((await step).kind, 'answer');
    assert.deepEqual(checks, [1300, 1550]);
    assert.deepEqual(emitted, [paragraph, 'one two ']);
    await turn.close();
  });
});

test('a short host prefix yields to tool work or a final and a checked prefix stays bound to its tool', () =>
  withConversation(async () => {
    for (const end of ['tool', 'answer', 'late tool']) {
      const parts: string[] = [];
      const checks: string[] = [];
      const { turn } = harness([
        { kind: 'model', seq: 1 }, hostPrefix('Café '),
        ...(end === 'late tool' ? [hostPrefix(paragraph)] : []),
        end === 'answer' ? { kind: 'answer', text: 'Café noir.' } : read,
      ], async (phase) => { checks.push(phase); return true; }, undefined, undefined, {}, undefined, false, true);
      const step = await turn.step([system, question], signal, delta => parts.push(delta));
      assert.deepEqual(parts, end === 'late tool' ? [paragraph] : []);
      assert.equal(checks.includes('prefix'), end === 'late tool');
      if (end === 'answer') assert.deepEqual(step, { kind: 'answer', text: 'Café noir.' });
      else assert.ok(step.kind === 'tool' && step.preamble === parts[0]);
      await turn.close();
    }
  }));

test('a held host prefix never escapes refusal, Stop or a superseding model request', () =>
  withConversation(async () => {
    for (const mode of ['refused', 'stop', 'model']) {
      const abort = new AbortController();
      const checks: string[] = [];
      const { turn } = harness([
        { kind: 'model', seq: 1 }, hostPrefix('Café '),
        mode === 'model' ? { kind: 'model', seq: 2 } : hostPrefix(paragraph),
      ], async (phase) => {
        if (phase !== 'prefix') return true;
        checks.push(phase);
        if (mode === 'stop') abort.abort();
        return mode !== 'refused';
      }, undefined, undefined, {}, undefined, false, true);
      const emitted: string[] = [];
      await assert.rejects(turn.step([system, question], abort.signal, delta => emitted.push(delta)),
        mode === 'stop' ? { name: 'AbortError' } : { reason: mode === 'model' ? 'engine_second_request' : 'engine_access_ended' });
      assert.deepEqual(checks, mode === 'model' ? [] : ['prefix']);
      assert.deepEqual(emitted, []);
      await turn.close();
    }
  }));

test('a pending engine poll still checks a stalled host batch at its deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  await withConversation(async () => {
    const poll = Promise.withResolvers<LinkProgress>();
    const polling = Promise.withResolvers<void>();
    const checks: number[] = [];
    const emitted: string[] = [];
    const { turn } = harness([
      { kind: 'model', seq: 1 }, () => { polling.resolve(); return hostPrefix('Café '); }, poll.promise,
    ], async (phase) => {
      if (phase === 'prefix') checks.push(Date.now());
      return true;
    }, undefined, undefined, {}, undefined, false, true);
    const step = turn.step([system, question], signal, delta => emitted.push(delta));
    await polling.promise;
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1499);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(checks, []);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(checks, [2500]);
    assert.deepEqual(emitted, ['Café ']);
    poll.resolve({ kind: 'answer', text: 'Café noir.' });
    await step;
    await turn.close();
  });
});

test('a native preamble delays the next step until the writer can flush, even during a held poll', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  await withConversation(async () => {
    const poll = Promise.withResolvers<LinkProgress>();
    const polling = Promise.withResolvers<void>();
    const checks: number[] = [];
    const emitted: string[] = [];
    const { turn } = harness([
      { kind: 'model', seq: 1 }, hostPrefix(paragraph), read,
      { kind: 'model', seq: 3 }, () => {
        polling.resolve();
        return { kind: 'running', prefix: { seq: 3, text: paragraph } };
      }, poll.promise,
    ], async (phase) => {
      if (phase === 'prefix') checks.push(Date.now());
      return true;
    }, undefined, undefined, {}, undefined, false, true);
    const first = await turn.step([system, question], signal, delta => emitted.push(delta));
    assert.ok(first.kind === 'tool' && first.preamble === paragraph);
    const reply = call();
    reply.content.unshift({ type: 'text', text: first.preamble });
    t.mock.timers.tick(300);
    const next = turn.step([system, question, reply, result], signal, delta => emitted.push(delta));
    await polling.promise;
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(699);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(checks, [1000]);
    assert.deepEqual(emitted, [paragraph]);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(checks, [1000, 2000]);
    assert.deepEqual(emitted, [paragraph, paragraph]);
    poll.resolve({ kind: 'answer', text: paragraph });
    await next;
    await turn.close();
  });
});

const fileRead = { ...read, name: 'read_slack_file', args: { file: 'file:1', view: true } };
const pictureMessages: Message[] = [{ ...system, toolsAdded: [{ ...tool, name: fileRead.name }] }, question];
const receipt = 'Picture 1 (PNG) is attached to this result.';
const picture = { mediaType: 'image/png' as const, bytes: 'iVBORw0KGgo=' };
function returned(id: string, text = receipt): Message[] {
  return [
    fauxAssistantMessage(fauxToolCall(fileRead.name, fileRead.args, { id }), { stopReason: 'toolUse' }),
    { ...result, toolName: fileRead.name, toolCallId: id, content: [{ type: 'text', text }] },
  ];
}

test('only the pending read gets a picture, once, and a replacement can read it again', () => withConversation(async () => {
  const { turn, sent, restores } = harness([
    { kind: 'model', seq: 1 }, fileRead,
    { kind: 'model', seq: 3 }, { ...fileRead, seq: 4, callId: 'plain' },
    { kind: 'model', seq: 5 }, { kind: 'answer', text: 'draft' },
    { kind: 'model', seq: 1 }, { ...fileRead, callId: 'again' },
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'done' },
  ], undefined, undefined, 'mounted', { media: true });
  await turn.step(pictureMessages, signal);
  assert.equal(turn.attachPicture('other', picture, receipt), 'unavailable');
  assert.equal(turn.attachPicture('call', picture, receipt), 'attached');
  const first = [...pictureMessages, ...returned('call')];
  await turn.step(first, signal);
  assert.equal(turn.attachPicture('call', picture, receipt), 'unavailable');
  const draft = [...first, ...returned('plain')];
  await turn.step(draft, signal);
  const resumed = [...draft, fauxAssistantMessage('draft'), fileCheck()];
  await turn.step(resumed, signal);
  assert.equal(restores[0]?.length, 2);
  assert.ok(JSON.stringify(restores).includes(receipt));
  assert.ok(!JSON.stringify([...restores, ...sent.filter(c => c.kind === 'start')]).includes(picture.bytes));
  assert.equal(turn.attachPicture('again', picture, receipt), 'attached');
  assert.deepEqual(await turn.step([...resumed, ...returned('again')], signal), { kind: 'answer', text: 'done' });
  assert.deepEqual(sent.filter(c => c.kind === 'result').map(c => 'images' in c && c.images), [[picture], false, [picture]]);
  await turn.close();
}));

test('a physical page stays with its pending read and its replay charge survives a relaunch', t => withConversation(async () => {
  const logs = t.mock.method(console, 'info', () => {});
  const args = { file: 'file:1', page: 2 };
  const page = { ...fileRead, args };
  const receipt = 'map.pdf, page 2 of 3 (JPEG) is attached to this result.';
  const data = new Uint8Array(100);
  const sequences: number[] = [];
  const { turn, sent, restores } = harness([
    { kind: 'model', seq: 1 }, page,
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'draft' },
    { kind: 'model', seq: 1 }, { ...page, callId: 'again' },
  ], undefined, undefined, 'mounted', {
    media: true, maxImageBytes: 8388608,
    async renderPage(seq) { sequences.push(seq); return data; },
  });
  await turn.step(pictureMessages, signal);
  const receiver = turn.pictureReceiver;
  assert.ok(receiver?.renderPage);
  assert.equal(await receiver.renderPage('other', data, 2, 3), undefined);
  assert.equal(await receiver.renderPage('call', data, 1, 3), undefined);
  assert.equal(await receiver.renderPage('call', data, 2, 3), data);
  assert.deepEqual(logs.mock.calls.map(({ arguments: [line] }) => line), Array(2).fill(
    { event: 'chickpea.native_engine.page_render', process: 'main', outcome: 'unsupported', reason: 'pending' }));
  const jpeg = { mediaType: 'image/jpeg' as const, bytes: 'a'.repeat(680000) };
  assert.equal(receiver.attach('call', jpeg, receipt), 'attached');
  const first = [...pictureMessages, fauxAssistantMessage(fauxToolCall(page.name, args, { id: 'call' }), { stopReason: 'toolUse' }),
    { ...result, toolName: page.name, content: [{ type: 'text' as const, text: JSON.stringify(receipt) }] }];
  await turn.step(first, signal);
  await turn.step([...first, fauxAssistantMessage('draft'), fileCheck()], signal);
  assert.equal(await receiver.renderPage('call', data, 2, 3), undefined);
  assert.deepEqual(sequences, [2]);
  assert.deepEqual(restores[0], [{ name: page.name, args, callId: 'call', output: JSON.stringify(receipt) }]);
  assert.deepEqual(sent.filter(c => c.kind === 'result').map(c => 'images' in c && c.images), [[jpeg]]);
  assert.equal(turn.pictureReceiver!.attach('again', jpeg, 'r'.repeat(5300000)), 'full');
  await turn.close();
}));

test('Stop drops the buffered picture before cleanup, including a failed cleanup', async () => {
  const { turn, sent } = harness([{ kind: 'model', seq: 1 }, fileRead], undefined, () => ({ kind: 'running' }),
    'mounted', { media: true });
  await turn.step(pictureMessages, signal);
  assert.equal(turn.attachPicture('call', picture, receipt), 'attached');
  await assert.rejects(turn.close(), { reason: 'engine_stop_unconfirmed' });
  assert.equal(turn.attachPicture('call', picture, receipt), 'unavailable');
  assert.ok(!JSON.stringify(turn).includes(picture.bytes));
  assert.deepEqual(sent.map(c => c.kind), ['start', 'permit', 'stop']);
});

test('an error drops the picture and a receipt alone cannot restore it', async () => {
  const { turn, sent } = harness([
    { kind: 'model', seq: 1 }, fileRead, { kind: 'model', seq: 3 }, { kind: 'answer', text: 'done' },
  ], undefined, undefined, 'mounted', { media: true });
  await turn.step(pictureMessages, signal);
  assert.equal(turn.attachPicture('call', picture, receipt), 'attached');
  const [request, response] = returned('call');
  assert.ok(request && response?.role === 'toolResult');
  await turn.step([...pictureMessages, request, { ...response, isError: true }], signal);
  const command = sent.find(c => c.kind === 'result');
  assert.ok(command?.error && !('images' in command));
  await turn.close();
});

test('picture admission charges small originals exactly and reserves converted sizes plus completed text', async () => {
  // Eight 768 KiB estimates leave 349,856 bytes. A 225,000-byte picture fits
  // as 300,000 base64 bytes unless an earlier text result used that space.
  // Seven large reads and a 300,000-byte read leave room for the last
  // pass-through size. One more original byte costs the conversion estimate.
  const maximum = { ...picture, bytes: Buffer.alloc(8 * 1024 * 1024).toString('base64') };
  for (const [eighthBytes, textBytes, lastBytes, expected] of [
    [8 * 1024 * 1024, 10_000, 225_000, 'attached'],
    [8 * 1024 * 1024, 100_000, 225_000, 'full'],
    [300_000, 10_000, 512_000, 'attached'],
    [300_000, 10_000, 512_001, 'full'],
  ] as const) {
    const events: LinkProgress[] = [];
    for (let i = 0; i < 10; i++) events.push(
      { kind: 'model', seq: 2 * i + 1 }, { ...fileRead, seq: 2 * i + 2, callId: 'file_' + i },
    );
    events.push({ kind: 'model', seq: 21 }, { kind: 'answer', text: 'done' });
    const { turn, sent } = harness(events, undefined, undefined, 'mounted', { media: true, maxResultLength: 128_000 });
    const messages = [...pictureMessages];
    const eighth = { ...picture, bytes: Buffer.alloc(eighthBytes).toString('base64') };
    await turn.step(messages, signal);
    for (let i = 0; i < 10; i++) {
      const id = 'file_' + i;
      let text = receipt;
      if (i < 8) assert.equal(turn.attachPicture(id, i < 7 ? maximum : eighth, receipt), 'attached');
      else if (i === 8) text = 'x'.repeat(textBytes);
      else {
        const last = { ...picture, bytes: Buffer.alloc(lastBytes).toString('base64') };
        assert.equal(turn.attachPicture(id, last, receipt), expected);
        if (expected === 'full') text = 'full';
      }
      messages.push(...returned(id, text));
      const step = await turn.step(messages, signal);
      if (i === 9) assert.deepEqual(step, { kind: 'answer', text: 'done' });
    }
    assert.equal(sent.filter(c => 'images' in c).length, expected === 'attached' ? 9 : 8);
    await turn.close();
  }
});

test('a save drops the withdrawn prefix and keeps unaffected earlier work through file repair', async () => {
  const { turn, sent, restores, answer, checkFiles } = await replacingSave(1, [
    request('Old', 'old'), fauxAssistantMessage('Private old memory.'),
    request('Recent', 'recent'), call(), result,
  ]);
  await answer();
  await checkFiles();
  const starts = sent.filter(command => command.kind === 'start');
  assert.equal(starts.length, 3);
  assert.match(JSON.stringify(starts[0]!.turn.history ?? {}), /Private old memory/);
  for (const start of starts.slice(1)) {
    assert.equal(start.turn.history?.omitted, 1);
    assert.match(JSON.stringify(start.turn.history), /blue/);
    assert.doesNotMatch(JSON.stringify(start), /Private old memory/);
  }
  assert.deepEqual(starts[1], starts[2]);
  for (const calls of restores) assert.deepEqual(calls.map(c => c.callId), ['post0', 'inspect', 'save']);
  await turn.close();
});

test('refreshing the catalog preserves prior calls separately from the new job', async () => {
  const old = [request('Past order', 'old'), call(), result];
  const { turn, sent, restores } = harness([
    { kind: 'model', seq: 1 }, { ...read, name: 'orders' },
    { kind: 'model', seq: 1 }, { kind: 'answer', text: 'Done.' },
  ], undefined, undefined, 'mounted', {}, undefined, false, false, true);
  await turn.step([...old, system, question], signal);
  const update: Message = { role: 'system', timestamp: 1, content: '', toolsAdded: [{ ...tool, name: 'describe' }] };
  await turn.step([...old, system, question, call(), result, update], signal);
  const starts = sent.filter(command => command.kind === 'start');
  assert.equal(starts.length, 2);
  assert.match(JSON.stringify(starts[0]!.turn.history ?? {}), /blue/);
  assert.deepEqual(starts[0]!.turn.history, starts[1]!.turn.history);
  assert.deepEqual(restores.map(calls => calls.map(c => c.callId)), [['call']]);
  await turn.close();
});

test('a file preview survives memory replacement and file repair without reviving withdrawn lines', async () => {
  await withConversation(async () => {
    const { turn, sent, restores, answer, checkFiles } = await replacingSave(1, [
      request('Old', 'old'), fauxAssistantMessage('Private old memory.'),
      request('Recent', 'recent'), call(), result,
    ], true);
    await answer();
    await checkFiles();
    const starts = sent.filter(command => command.kind === 'start');
    assert.equal(starts.length, 3);
    for (const { turn } of starts) assert.match(turn.message, /Unaffected excerpt/);
    assert.equal(starts[0]!.turn.message.match(/Private old memory/g)?.length, 2);
    for (const start of starts.slice(1)) {
      assert.match(start.turn.message, /New note/);
      assert.doesNotMatch(JSON.stringify(start), /Private old memory/);
      assert.match(JSON.stringify(start.turn.history), /blue/);
    }
    assert.doesNotMatch(JSON.stringify(restores), /Unaffected excerpt|Private old memory/);
    await turn.close();
  });
});

test('only the bound upload pair gets excerpts and a later correction stays last across catalog refresh', async () => {
  await withConversation(async () => {
    for (const altered of ['none', 'listing', 'request', 'job']) {
      const { turn, sent } = harness([
        { kind: 'model', seq: 1 }, { ...read, name: 'orders' },
        { kind: 'model', seq: 1 }, { kind: 'answer', text: 'Done.' },
      ], undefined, undefined, 'mounted');
      let reads = 0;
      const pair = await uploadMessages(turn, ['FNOTE001'], async id => {
        reads++;
        return textFile(id, 'First dispatch detail.');
      });
      if (altered !== 'none') {
        const index = altered === 'listing' ? 1 : 0;
        const content = pair[index]!.content;
        const raw = typeof content === 'string' ? content : content[0]!.type === 'text' ? content[0]!.text : '';
        pair[index] = user(altered === 'job' ? raw.replace(turnJobId, 'earlier')
          : altered === 'listing' ? raw.replace('Upload 1', 'Another upload') : raw.replace('FNOTE001', 'FNOTE002'));
      }
      const messages: Message[] = [system, ...pair, request('Actually, summarize only.')];
      if (altered === 'job') {
        await assert.rejects(turn.step(messages, signal), { reason: 'engine_turn_missing' });
        assert.equal(reads, 0);
        continue;
      }
      await turn.step(messages, signal);
      const update: Message = { role: 'system', timestamp: 1, content: '', toolsAdded: [{ ...tool, name: 'describe' }] };
      await turn.step([...messages, call(), result, update], signal);
      const starts = sent.filter(command => command.kind === 'start');
      assert.equal(starts.length, 2);
      for (const { turn } of starts) {
        assert.equal(turn.message.match(/First dispatch detail/g)?.length ?? 0, altered === 'none' ? 1 : 0);
        assert.ok(turn.message.endsWith(String(messages.at(-1)!.content)));
      }
      assert.equal(reads, altered === 'none' ? 1 : 0);
      await turn.close();
    }
  });
});

test('escaped excerpts fit before active history, shrink beside the catalog and yield to the listing at the edge', async () => {
  await withConversation(async () => {
    for (const room of [70_000, 6000, 80]) {
      const { turn, sent } = harness([{ kind: 'model', seq: 1 }, { kind: 'answer', text: 'OK' }],
        undefined, undefined, 'mounted', {}, undefined, false, false, true);
      const pair = await uploadMessages(turn, ['FNOTE001'], async id => textFile(id, 'bluebird ' + '🪶"\n'.repeat(12000)));
      const prior = [request('old', 'old'), fauxAssistantMessage('x'.repeat(80_000)), request('recent', 'recent'), call(), result];
      const canonical = slackHarnessPrompt([system, ...pair], turnJobId);
      const projected = { ...canonical, reads: [{ name: tool.name, description: '', inputSchema: tool.parameters }], exactReadHistory: true };
      const budget = codexBudget - 128;
      const padding = budget - Buffer.byteLength(JSON.stringify(projected)) - room;
      const mounted = { ...system, toolsAdded: [{ ...tool, description: 'x'.repeat(padding) }] };
      await turn.step([...prior, mounted, ...pair], signal);
      assert.ok(sent[0]?.kind === 'start');
      const { history, ...start } = sent[0].turn;
      if (room === 80) assert.equal(start.message, canonical.message);
      else {
        assert.match(start.message, /bluebird/);
        const count = start.message.match(/🪶/gu)?.length ?? 0;
        assert.ok(room === 6000 ? count > 100 && count < 1000 : count > 1000);
        assert.ok(Buffer.byteLength(JSON.stringify(sent[0].turn)) <= budget);
        assert.match(start.message, /"truncated":true/);
      }
      assert.equal(history?.omitted, room === 70_000 ? 1 : 2);
      assert.doesNotMatch(JSON.stringify(history), /bluebird/);
      if (room === 70_000) assert.match(JSON.stringify(history), /blue/);
      await turn.close();
    }
  });
});

test('catalog replacement budgets the actual escaped replay before reapplying the file preview', async () => {
  await withConversation(async () => {
    const { turn, sent, restores } = harness([
      { kind: 'model', seq: 1 }, { ...read, name: 'orders' },
      { kind: 'model', seq: 1 }, { kind: 'answer', text: 'Done.' },
    ], undefined, undefined, 'mounted', { maxResultLength: 2_031_616 });
    const pair = await uploadMessages(turn, ['FNOTE001'], async id => textFile(id, 'A useful fact.'));
    const messages = [system, ...pair];
    const canonical = slackHarnessPrompt(messages, turnJobId);
    await turn.step(messages, signal);
    assert.ok(sent[0]?.kind === 'start');
    assert.match(sent[0].turn.message, /A useful fact/);
    const added = { ...tool, name: 'describe' };
    const update: Message = { role: 'system', timestamp: 1, content: '', toolsAdded: [added] };
    const next = { ...sent[0].turn, message: canonical.message, reads: [...sent[0].turn.reads,
      { name: added.name, description: added.description, inputSchema: added.parameters }] };
    const empty = [{ name: 'orders', callId: 'call', args: read.args, output: '' }];
    const room = codexBudget - 2 * 128 - 256 - 2
      - Buffer.byteLength(JSON.stringify(next)) - Buffer.byteLength(JSON.stringify(empty));
    const output = '"'.repeat(Math.floor((room - 80) / 2));
    await turn.step([...messages, call(), { ...result, content: [{ type: 'text', text: output }] }, update], signal);
    const starts = sent.filter(command => command.kind === 'start');
    assert.equal(starts[1]!.turn.message, canonical.message);
    assert.equal(restores[0]![0]!.output, output);
    await turn.close();
  });
});

test('a correction after the first draft keeps the original upload in place without a second download', async () => {
  await withConversation(async () => {
    const { turn, sent } = harness([
      { kind: 'model', seq: 1 }, { kind: 'answer', text: 'Draft.' },
      { kind: 'model', seq: 1 }, { kind: 'answer', text: 'Revised.' },
    ], undefined, undefined, 'mounted');
    let reads = 0;
    const pair = await uploadMessages(turn, ['FNOTE001'], async id => {
      reads++;
      return textFile(id, 'The price is $12.');
    });
    const late = request('Actually, just the price.');
    await turn.step([system, ...pair], signal);
    await turn.step([system, ...pair, fauxAssistantMessage('Draft.'), late], signal);
    const starts = sent.filter(command => command.kind === 'start');
    assert.equal(starts.length, 2);
    assert.match(starts[1]!.turn.message, /The price is \$12/);
    assert.equal(starts[1]!.turn.message, starts[0]!.turn.message + '\n\n' + late.content);
    assert.equal(reads, 1);
    await turn.close();
  });
});

test('a page cannot return after its pending read is closed or start after expiry', async t => {
  const waiting = Promise.withResolvers<Uint8Array>();
  let calls = 0;
  const { turn } = harness([{ kind: 'model', seq: 1 }, { ...fileRead, args: { file: 'file:1', page: 2 } }],
    undefined, undefined, 'mounted', { media: true, maxImageBytes: 8388608,
      renderPage() { return ++calls === 1 ? waiting.promise : Promise.resolve(undefined); } });
  await turn.step(pictureMessages, signal);
  const render = turn.pictureReceiver!.renderPage!;
  const bytes = new Uint8Array(1);
  const later = render('call', bytes, 2, 3);
  const now = t.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
  try { assert.equal(await render('call', bytes, 2, 3), undefined); }
  finally { now.mock.restore(); }
  await turn.close();
  waiting.resolve(bytes);
  assert.equal(await later, undefined);
  assert.equal(await render('call', bytes, 2, 3), undefined);
  assert.equal(calls, 1);
});

for (const [name, check, expected] of [
  ['mcp__chickpea__lookup', 'not_bound', 'orders'], ['Bash', 'not_bound', 'Bash'],
  ['private_model_name', 'not_bound', 'unknown'], ['lookup', 'no_permit', 'orders'],
  ['lookup', 'duplicate_call', 'orders'], ['cp_rejected_tool', 'placeholder_mounted', 'Read'],
  ['cp_rejected_tool', 'unknown', 'unknown'], ['cp_rejected_tool', 'cli', 'unknown'], ['cp_rejected_tool', 'cli', 'orders'],
] as const) test('only an identified tool can be named on rejection ' + check + ' ' + expected, async t => {
  const lines: Record<string, unknown>[] = [];
  for (const level of ['warn', 'info', 'log', 'error'] as const) t.mock.method(console, level, (...args: unknown[]) => lines.push(...args as Record<string, unknown>[]));
  const before = check === 'no_permit' ? [] : [{ kind: 'model' as const, seq: 1 }];
  if (check === 'duplicate_call') before.push({ kind: 'model', seq: 3 });
  const { turn } = harness([
    ...before.slice(0, 1), ...(check === 'duplicate_call' ? [read, ...before.slice(1)] : []),
    { ...read, name, args: name === rejectedRead.name ? {} : { secret: 'private_argument' },
      seq: check === 'duplicate_call' ? 4 : before.length + 1 },
  ], undefined, undefined, undefined, { rejectedTool: check === 'placeholder_mounted' ? -2 : expected === 'orders' ? 1 : check === 'cli' ? 0 : undefined });
  const messages: Message[] = [check === 'placeholder_mounted' ? { ...system, toolsAdded: [tool, { ...tool, name }] } : system,
    request('private_prompt https://private.invalid')];
  if (check === 'duplicate_call') {
    await turn.step(messages, signal);
    messages.push(call(), result);
  }
  if (check === 'cli' || check === 'unknown') assert.deepEqual(await turn.step(messages, signal), { kind: 'tool', name, args: {}, callId: 'call' });
  else await assert.rejects(turn.step(messages, signal), { reason: 'engine_tool_' + check });
  await turn.close();
  assert.doesNotMatch(JSON.stringify(lines), /private_|private\.invalid/);
  assert.deepEqual(lines.filter(line => line.event === 'chickpea.native_engine.tool_rejected')
    .map(line => [line.check, line.tool]), [[check, expected]]);
});

for (const [reason, messages] of [
  ['engine_request_missing', [system]], ['engine_turn_missing', [user('unframed')]],
  ['engine_text_part', [{ ...question, content: [] }]],
  ['engine_turn_invalid', [user(`<slack_message turnJobId="${turnJobId}">invalid`)]],
  ['engine_file_check_invalid', [fileCheck(), question]],
] as const) test('prompt rejects ' + reason, () => {
  assert.throws(() => slackHarnessPrompt([...messages] as Message[], turnJobId), { reason });
});

for (const [reason, progress] of [
  ['engine_worker_stopped', { kind: 'stopped' }],
  ['engine_sequence', { kind: 'model', seq: 2 }],
  ['engine_answer_unpermitted', { kind: 'answer', text: 'private_answer' }],
  ['engine_answer_prefix', { kind: 'running', prefix: { seq: 1, text: 'private_answer' } }],
  ['engine_follow_up_receipt', { ...read, seq: 1, received: 1 }],
  ['engine_reply_invalid', { kind: 'model', seq: -1 }],
] as const) test('link progress rejects ' + reason, async () => {
  const { turn } = harness([progress]);
  await assert.rejects(turn.step([system, question], signal), { reason });
  await turn.close();
});

for (const reason of ['engine_summary_state', 'engine_summary_limit', 'engine_tool_in_summary'] as const) {
  test('summary rejects ' + reason, async () => {
    const compaction = { harness: 'codex', model: 'openai/gpt-5.5' };
    const { turn } = harness([{ kind: 'model', seq: 1 }, rejectedRead], undefined, undefined, 'mounted',
      {}, undefined, false, false, false, reason === 'engine_summary_state' ? {} : { compaction });
    await assert.rejects(turn.step([], signal, undefined, {
      instructions: 'summarize', message: 'text', reads: [], maxOutputTokens: reason === 'engine_summary_limit' ? 2_000_000 : 100,
    }), { reason });
    await turn.close();
  });
}

for (const reason of ['engine_routine_result', 'engine_routine_access'] as const) {
  test('terminal result rejects ' + reason, async () => {
    const name = 'submit_routine_result';
    const { turn } = harness([{ kind: 'model', seq: 1 }, { ...read, name }], async phase => phase !== 'answer', undefined, 'mounted');
    await turn.step([{ ...system, toolsAdded: [{ ...tool, name }] }, question], signal);
    await assert.rejects(turn.finishRoutine(read.args, reason === 'engine_routine_access' ? 'call' : 'wrong', () => turn.close()), { reason });
  });
}

for (const code of [-1000, -1001, undefined]) test('blank or compacted continuation can still answer with code ' + code, async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { turn } = harness([{ kind: 'model', seq: 1 }, rejectedRead,
    { kind: 'model', seq: 3 }, { kind: 'answer', text: 'Done' }], undefined, undefined, undefined, { rejectedTool: code });
  await turn.step([system, question], signal);
  assert.deepEqual(await turn.step([system, question, rejectedCall('call'),
    { ...result, toolName: rejectedRead.name, isError: true }], signal), { kind: 'answer', text: 'Done' });
  assert.deepEqual(warn.mock.calls.map(({ arguments: [line] }) => [line.event, line.check, line.tool]), [
    code === undefined ? ['chickpea.native_engine.tool_rejected', 'unknown', 'unknown']
      : ['chickpea.native_engine.' + (code === -1001 ? 'compacted' : 'blank_reply'), undefined, undefined],
  ]);
  await turn.close();
});

test('the harness refines only an unexpected stop from the active link', async () => {
  const { turn } = harness([{ kind: 'stopped' }], undefined, undefined, undefined, { failure: 'codex_connection' });
  await assert.rejects(turn.step([system, question], signal), { reason: 'codex_connection' });
  await turn.close();
});
