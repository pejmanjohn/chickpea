import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

import { runNativePracticeTurn, type PracticeHost, type PrivateTurn } from '../src/agents/native-practice.ts';
import { deriveRuntimePlanInstanceId } from '../src/agents/runtime-plan.ts';
import { getConfigStore, getMemoryStateStore } from '../src/config/state-backend.ts';
import { executeCodexPracticeTurn } from '../src/sandbox/native/codex.ts';
import { ADVISORY_MEMORY_FINAL_CHECK } from '../src/slack/web-client-context.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { NATIVE_READ, privateQuestion } from './helpers/private-practice.ts';
import { installStubMcpServer } from './helpers/stub-mcp-server.ts';
import { AGENT, MCP_ACCOUNT, MCP_TOOLS, MCP_URL, withTestRunLane, WORKSPACE } from './helpers/test-run-lane.ts';

async function scenario(run: (fixture: ReturnType<typeof fixtureFor>) => Promise<void>) {
  const server = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS));
  try {
    await withTestRunLane(async (lane) => {
      await getMemoryStateStore().putAgentMemory({ agentId: AGENT.id, body: 'Order cut-off is noon.', expectedRevision: 0 }, 'system');
      const request = await privateQuestion(hostedInstallation('inst_native'), lane, 'openai/gpt-5.4', 'Order 42?');
      await run(fixtureFor(request, server.calls));
    });
  } finally {
    server.restore();
  }
}

function fixtureFor({ run, initialData }: Awaited<ReturnType<typeof privateQuestion>>, calls: string[]) {
  const id = deriveRuntimePlanInstanceId(initialData.runtimePlan);
  const dispatch = { initialData, message: run.question, idempotencyKey: run.testRunId };
  const stopped = new AbortController();
  const host: PracticeHost = {
    authorize: async () => true,
    execute: async (_turn: PrivateTurn): Promise<string> => { throw new Error('Unexpected launch'); },
    endExecution: async () => true,
  };
  const ask = () => runNativePracticeTurn(id, dispatch, host, stopped.signal);
  return { id, host, dispatch, ask, stopped, calls };
}

test('a private turn receives the Agent, fenced memory and one read, with no connection details or reusable handle', () =>
  scenario(async ({ ask, host, calls }) => {
    let held: PrivateTurn | undefined;
    host.execute = async (turn) => {
      held = turn;
      assert.ok(turn.instructions.includes(AGENT.instructions));
      assert.ok(turn.instructions.includes('<agent_memory>'));
      assert.ok(turn.instructions.includes('Order cut-off is noon.'));
      assert.ok(turn.instructions.includes(ADVISORY_MEMORY_FINAL_CHECK));
      assert.ok(!turn.instructions.includes('Order 42?'));
      assert.equal(turn.message, 'Order 42?');
      assert.deepEqual(turn.reads.map(({ name }) => name), [NATIVE_READ]);
      assert.ok(!JSON.stringify(turn).includes(MCP_URL));
      const read = turn.reads[0]!;
      await assert.rejects(read.call({ unexpected: true }), /Invalid practice tool input/);
      assert.equal(await read.call({}), 'stub answer');
      return 'Order ships today.';
    };
    const result = await ask();
    assert.ok(result.kind === 'answered');
    assert.equal(result.reply, 'Order ships today.');
    assert.deepEqual(result.read, ['Orders MCP']);
    assert.equal(result.steps[0]?.tool, 'lookup_order');
    assert.ok(held);
    await assert.rejects(held.reads[0]!.call({}), /abort/i);
    assert.deepEqual(calls, ['lookup_order']);
  }));

test('a revoked read never reaches the MCP server even after discovery', () =>
  scenario(async ({ ask, host, calls }) => {
    host.execute = async ({ reads }) => {
      const config = getConfigStore();
      const account = (await config.listConnectionAccounts(WORKSPACE)).find(({ id }) => id === MCP_ACCOUNT);
      assert.ok(account?.policy.kind === 'mcp');
      await config.putConnectionAccount({
        ...account, policy: { ...account.policy, toolPolicies: { lookup_order: { effect: 'write' } } },
      }, account.revision, 'system');
      return reads[0]!.call({});
    };
    await assert.rejects(ask(), /policy changed/);
    assert.deepEqual(calls, []);
  }));

test('a cancelled turn cannot read or publish a late answer', () =>
  scenario(async ({ ask, host, calls, stopped }) => {
    let ended = false;
    host.execute = async ({ reads }) => {
      stopped.abort();
      await assert.rejects(reads[0]!.call({}), /abort/i);
      return 'late answer';
    };
    host.endExecution = async () => ended = true;
    await assert.rejects(ask(), /abort/i);
    assert.equal(ended, true);
    assert.deepEqual(calls, []);
  }));

test('a reply needs both confirmed exit and current permission', () =>
  scenario(async ({ ask, host }) => {
    host.execute = async () => 'withhold this';
    host.endExecution = async () => false;
    await assert.rejects(ask(), /exit unconfirmed/);
    host.endExecution = async () => {
      host.authorize = async () => false;
      return true;
    };
    await assert.rejects(ask(), /answer unavailable/);
  }));

test('wrong instance, unsupported surface and expired grant all fail before launch', () =>
  scenario(async ({ ask, host, dispatch, stopped, id }) => {
    await assert.rejects(runNativePracticeTurn(id + '_other', dispatch, host, stopped.signal), /Unsupported/);
    await assert.rejects(runNativePracticeTurn(id, {
      ...dispatch, initialData: { ...dispatch.initialData, slack: { userId: 'U123' } },
    }, host, stopped.signal), /Unsupported/);
    host.authorize = async () => false;
    await assert.rejects(ask(), /no longer authorized/);
  }));

function appServer(events: object[], expectedToolLimit?: number) {
  return spawn(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { createInterface } from 'node:readline';
    const send = (message) => console.log(JSON.stringify(message));
    createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: {} });
      if (method === 'thread/start') {
        assert.equal(params.config.tool_output_token_limit, ${expectedToolLimit});
        send({ id, result: { thread: { id: 'thread' } } });
      }
      if (method !== 'turn/start') return;
      send({ id, result: { turn: { id: 'turn' } } });
      for (const event of JSON.parse(process.argv[1])) send(event);
      send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } });
    });
  `, JSON.stringify(events)]);
}

const ids = { threadId: 'thread', turnId: 'turn' };
const read = { id: 80, method: 'item/tool/call', params: { ...ids, tool: NATIVE_READ, callId: 'call', arguments: {} } };
const item = (type: string, phase?: string) => ({
  method: 'item/completed', params: { ...ids, item: { type, phase, text: 'answer' } },
});
const answer = item('agentMessage', 'final_answer');

test('Codex reserves room for full read results only when the coordinator checks exact history', async () => {
  const turn: PrivateTurn = {
    signal: AbortSignal.timeout(10_000), message: 'Orders?', model: 'openai/gpt-5.4', instructions: 'Read only.',
    effort: undefined, reads: [],
  };
  assert.equal(await executeCodexPracticeTurn(appServer([answer]), '/workspace', turn), 'answer');
  assert.equal(await executeCodexPracticeTurn(appServer([answer], 32_000), '/workspace',
    { ...turn, exactReadHistory: true }), 'answer');
});

test('Codex forwards deltas only for the current final-answer item', async () => {
  const parts: string[] = [];
  const turn: PrivateTurn = {
    signal: AbortSignal.timeout(10_000), message: 'Orders?', model: 'openai/gpt-5.4', instructions: 'Read only.',
    effort: undefined, reads: [], onAnswerDelta: (text) => parts.push(text),
  };
  const began = (id: string, phase: string) => ({
    method: 'item/started', params: { ...ids, item: { type: 'agentMessage', id, phase } },
  });
  const delta = (itemId: string, text: string, turnId = ids.turnId) => ({
    method: 'item/agentMessage/delta', params: { ...ids, turnId, itemId, delta: text },
  });
  const events = [
    began('draft', 'commentary'), delta('draft', 'draft text'), began('final', 'final_answer'),
    delta('draft', 'late commentary'), delta('final', 'different turn', 'other'), delta('final', 'ans'),
    delta('final', 'wer'), { ...answer, params: { ...ids, item: { ...answer.params.item, id: 'final' } } },
    delta('final', 'after completion'),
  ];
  assert.equal(await executeCodexPracticeTurn(appServer(events), '/workspace', turn), 'answer');
  assert.deepEqual(parts, ['ans', 'wer']);
});

test('Codex rejects foreign, forged and interactive requests even when a final answer follows', async () => {
  const turn: PrivateTurn = {
    signal: AbortSignal.timeout(10_000), message: 'Orders?', model: 'openai/gpt-5.4', instructions: 'Read only.',
    effort: undefined, reads: [{ name: NATIVE_READ, description: 'Read', inputSchema: {}, async call() {
      calls++;
      return 'private';
    } }],
  };
  let calls = 0;
  const execute = (...events: object[]) => executeCodexPracticeTurn(appServer(events), '/workspace', turn);
  assert.equal(await execute(answer), 'answer');
  for (const event of [
    { ...read, params: { ...read.params, threadId: 'other' } },
    { ...read, params: { ...read.params, turnId: 'other' } },
    { ...read, params: { ...read.params, tool: 'refund_order' } },
    { ...read, params: { ...read.params, namespace: 'other' } },
    { ...read, method: 'item/tool/requestUserInput' },
    { ...read, method: 'item/commandExecution/requestApproval' },
    item('commandExecution'), item('fileChange'), item('webSearch'),
  ]) await assert.rejects(execute(event, answer), /did not complete/);
  assert.equal(calls, 0);
  await assert.rejects(execute(item('agentMessage', 'commentary')), /did not complete/);
  await assert.rejects(execute(read, { ...read, id: 81 }, answer), /did not complete/);
  assert.equal(calls, 1);
});
