// npm run verify:host -- --shared -- node --import tsx scripts/probe-private-turns.mjs [pinned-linux-x64.tgz]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai';
import { init } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { runNativePracticeTurn } from '../src/agents/native-practice.ts';
import { practiceReply, practiceSteps } from '../src/agents/practice-steps.ts';
import { ChickpeaTestTurn, parseTestTurnInitialData } from '../src/agents/test-turn.ts';
import { getConfigStore, getIdentityStore, getMemoryStateStore } from '../src/config/state-backend.ts';
import { isActiveConnectionActor } from '../src/connections/runtime.ts';
import { agentMemoryPromptBlock } from '../src/memory/runtime.ts';
import { executeCodexPracticeTurn } from '../src/sandbox/native/codex.ts';
import { TestRunLifecycle } from '../src/state/test-run-lifecycle.ts';
import { hostedInstallation } from '../tests/helpers/installation-objects.ts';
import { NATIVE_READ, ORDER_READ, privateQuestion } from '../tests/helpers/private-practice.ts';
import { installStubMcpServer } from '../tests/helpers/stub-mcp-server.ts';
import { AGENT, MCP_TOOLS, MCP_URL, MODEL, WORKSPACE, withTestRunLane } from '../tests/helpers/test-run-lane.ts';
import { base, docker, fixtureSettings, prepareCodex, sandboxImage } from './fixtures/coding-workers/offline-codex.mjs';

const codexModel = 'openai/gpt-5.4';
const first = 'When will order 42 ship?';
const second = 'What about collection?';
const third = 'Summarize those answers.';
const shipping = 'It ships on Tuesday.';
const collection = 'You can collect on Monday.';
const originalMemory = 'Delivery calendar is blue.';
const currentMemory = 'Collection calendar is orange.';
const order = { order: '42' };
const privateField = 'warehouse-' + randomUUID();
const orderResult = JSON.stringify({ shipping, collection, privateField });
const root = mkdtempSync(join(tmpdir(), 'chickpea-handoff-'));
const source = readFileSync(new URL('./fixtures/coding-workers/private-responses.mjs', import.meta.url), 'utf8');
const pi = fauxProvider({ models: [{ id: 'test-run' }], tokensPerSecond: 100_000 });
const final = (text) => ({ type: 'message', role: 'assistant', phase: 'final_answer', id: 'msg_answer',
  content: [{ type: 'output_text', text }] });

function codexHost(binaryMount, authorize, respond) {
  let id;
  let provider;
  let fault;
  let exited = false;
  const name = 'chickpea-answers-' + randomUUID();
  const requests = [];
  return {
    requests,
    get exited() { return exited; },
    async execute(turn) {
      id = docker(...base, '--detach', '--network', 'none', '--workdir', '/workspace',
        '-e', 'HOME=/tmp/home', '-e', 'CODEX_HOME=/tmp/home/.codex', '--mount', binaryMount,
        sandboxImage, '-e', 'setTimeout(() => {}, 90000)');
      assert.equal(docker('inspect', '-f', '{{.HostConfig.NetworkMode}}', id), 'none');
      docker('exec', id, 'mkdir', '-p', '/tmp/home/.codex');
      docker('exec', id, 'test', '!', '-w', '/workspace');
      provider = spawn('docker', [...base, '--name', name, '-i', '--network', 'container:' + id,
        sandboxImage, '--input-type=module', '-e', source]);
      provider.stderr.pipe(process.stderr, { end: false });
      const lines = createInterface({ input: provider.stdout });
      const ready = Promise.withResolvers();
      lines.once('close', () => ready.reject(new Error('Fixture provider closed.')));
      turn.signal.addEventListener('abort', () => ready.reject(turn.signal.reason), { once: true });
      lines.on('line', async (line) => {
        if (line === 'ready') return ready.resolve();
        try {
          const body = JSON.parse(line);
          requests.push(body);
          assert.ok(await authorize(), 'model access revoked');
          const item = await respond(body, requests.length);
          if (item) provider.stdin.write(JSON.stringify(item) + '\n');
        } catch (error) {
          fault ??= error;
          provider.stdin.write('deny\n');
        }
      });
      await ready.promise;
      const settings = [...fixtureSettings, 'sandbox_mode="read-only"',
        'model_providers.fixture.stream_max_retries=0', 'model_providers.fixture.request_max_retries=0'];
      const child = spawn('docker', ['exec', '-i', id, '/codex/codex', 'app-server', '--listen', 'stdio://',
        ...settings.flatMap((setting) => ['-c', setting])]);
      try {
        return await executeCodexPracticeTurn(child, '/workspace', turn);
      } finally {
        if (fault) throw fault;
      }
    },
    async endExecution() {
      if (!id) return true;
      try {
        docker('kill', id);
        exited = docker('inspect', '-f', '{{.State.Status}}', id) === 'exited';
        return exited;
      } finally {
        docker('rm', '-f', '-v', ...(provider ? [name] : []), id);
      }
    },
  };
}

function answer(body, n, followUp) {
  const { model, input, tools } = body;
  const instructions = input.filter((item) => item.role === 'developer')
    .flatMap((item) => item.content.map((part) => part.text)).join('\n');
  assert.equal(model, 'gpt-5.4');
  assert.ok(instructions.includes(AGENT.instructions));
  assert.ok(instructions.includes(agentMemoryPromptBlock(followUp ? currentMemory : originalMemory)));
  assert.ok(!instructions.includes(first));
  assert.ok(!JSON.stringify(body).includes(MCP_URL));
  assert.ok(!JSON.stringify(body).includes('Working on Chickpea'));
  const question = JSON.stringify(input.filter((item) => item.role === 'user'));
  assert.ok(question.includes(first));
  assert.deepEqual(tools.map((tool) => tool.name), ['message_user', NATIVE_READ]);
  assert.deepEqual(tools[0].tools.map((tool) => tool.name), ['request_user_input']);
  assert.ok(!JSON.stringify(tools).includes('refund_order'));
  assert.ok(!JSON.stringify(tools).includes('list_notes'));
  assert.deepEqual(tools[1].parameters.required, ['order']);
  if (followUp) {
    assert.equal(n, 1);
    for (const value of [shipping, second, collection, third]) assert.ok(question.includes(value), value);
    assert.ok(!JSON.stringify(body).includes(originalMemory));
    assert.ok(!JSON.stringify(body).includes(privateField));
    assert.equal(question.split('Read: Orders MCP (lookup_order, ok)').length - 1, 2);
    return final('Tuesday shipping or Monday collection.');
  }
  if (n === 1) return { type: 'function_call', name: NATIVE_READ, id: 'fc_read', call_id: 'call_read', arguments: JSON.stringify(order) };
  assert.equal(n, 2);
  const result = input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_read');
  assert.ok(JSON.stringify(result).includes(privateField));
  assert.ok(JSON.stringify(result).includes(shipping));
  return final(shipping);
}

async function flueTurn(id, dispatch, signal) {
  const handle = init(ChickpeaTestTurn, { id });
  const receipt = await handle.dispatch(dispatch);
  const calls = new Map();
  const reply = await handle.read(receipt, { signal, onEvent(chunk) {
    if (chunk.type === 'tool-input') calls.set(chunk.toolCallId, { toolName: chunk.toolName, input: chunk.input });
    if (chunk.type === 'tool-output') calls.get(chunk.toolCallId).output = chunk.output;
  } });
  return { kind: 'answered', ...practiceReply(reply.text), ...practiceSteps(dispatch.initialData.runtimePlan, [...calls.values()]) };
}

async function handoff(lane, binaryMount, mcp) {
  const installation = hostedInstallation('inst_private_turns');
  const { stores } = installation;
  const jobs = new Map();
  const routes = new Map();
  const launches = new Set();
  const native = [];
  const port = {
    async dispatch(id, dispatch) {
      assert.ok(!launches.has(id));
      const route = routes.get(dispatch.idempotencyKey);
      assert.ok(route);
      const submissionId = randomUUID();
      const data = parseTestTurnInitialData(dispatch.initialData);
      const { runtimePlan: plan } = data;
      const stopped = new AbortController();
      const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(30_000)]);
      async function authorize() {
        const agent = await getConfigStore().getAgent(plan.agentId);
        const memory = await getMemoryStateStore().getAgentMemory(plan.agentId);
        const member = await isActiveConnectionActor({
          workspaceId: WORKSPACE, actorMembershipId: plan.actorMembershipId, identity: getIdentityStore(),
        });
        const bound = stores.testRuns.bindModelAccess(id, submissionId);
        return !signal.aborted && member && agent.enabled && agent.lifecycle === 'active' &&
          agent.revision === plan.configurationRevision.agent && plan.actorMembershipId === lane.actorMembershipId &&
          plan.conversation.workspaceId === WORKSPACE && memory.revision + 1 === plan.memoryEpoch &&
          data.memoryBlock === agentMemoryPromptBlock(memory.body) &&
          JSON.stringify(bound?.runtimePlan) === JSON.stringify(dispatch.initialData.runtimePlan);
      }
      launches.add(id);
      async function execute() {
        assert.ok(await authorize());
        if (route.harness === 'pi') {
          assert.equal(plan.model, MODEL);
          return flueTurn(id, dispatch, signal);
        }
        assert.equal(route.harness, 'codex');
        assert.equal(plan.model, codexModel);
        const host = codexHost(binaryMount, authorize, route.respond ?? ((body, n) => answer(body, n, data.quotesEarlierTurns)));
        native.push(host);
        try {
          return await runNativePracticeTurn(id, dispatch, { ...host, authorize }, signal);
        } catch (error) {
          if (!stopped.signal.aborted || !host.exited) throw error;
          return { kind: 'failed', failure: 'deadline', creditBack: null };
        }
      }
      const completion = execute().then((result) => ({ result }), (error) => ({ error }));
      jobs.set(id, { submissionId, stopped, completion });
      return { submissionId };
    },
    async settlement(id, submissionId) {
      const job = jobs.get(id);
      assert.equal(job.submissionId, submissionId);
      const { result, error } = await job.completion;
      if (error) throw error;
      return result;
    },
    async erase(id) { assert.ok(jobs.delete(id)); },
    async abort(id) { jobs.get(id)?.stopped.abort(); },
    async creditBack() { assert.fail('No funding in this probe'); },
  };
  const lifecycle = () => new TestRunLifecycle({
    stores: () => stores, platformEnv: installation.env, port: async () => port,
    armAlarm: async (at) => installation.storage.setAlarm(at),
  });
  async function run(request, harness, respond) {
    routes.set(request.run.testRunId, { harness, respond });
    const admitted = await lifecycle().start(request);
    assert.equal(admitted.kind, 'admitted');
    const row = stores.testRuns.get(request.run.testRunId);
    const { error } = await jobs.get(row.instanceId).completion;
    if (error) throw error;
    const settled = await lifecycle().step(row.testRunId);
    assert.equal(settled.status, 'answered');
    assert.ok(settled.erasedAt);
    assert.equal(jobs.size, 0);
    return settled;
  }
  const memory = getMemoryStateStore();
  await memory.putAgentMemory({ agentId: AGENT.id, body: originalMemory, expectedRevision: 0 });
  pi.setResponses([() => assert.fail('unexpected Pi inference')]);
  const one = await privateQuestion(installation, lane, codexModel, first);
  const opened = await run(one, 'codex');
  assert.equal(opened.result.reply, shipping);
  assert.equal(opened.result.steps[0].outcome, 'ok');
  assert.deepEqual(opened.result.read, ['Orders MCP']);
  assert.deepEqual(mcp.calls, [MCP_TOOLS.read]);
  assert.equal(pi.state.callCount, 0);
  assert.equal(native[0].requests.length, 2);
  console.log('PASS Codex answered through an authorized MCP read with zero Pi requests');

  routes.clear();
  assert.equal((await lifecycle().start(one)).kind, 'replayed');
  const { practiceId } = opened;
  const other = await privateQuestion(installation, { ...lane, actorMembershipId: 'different_member' }, MODEL, second, practiceId);
  assert.equal((await lifecycle().start(other)).kind, 'ended');
  assert.equal(launches.size, 1);
  console.log('PASS replay and cross-owner continuation caused no extra executions');

  await memory.putAgentMemory({ agentId: AGENT.id, body: currentMemory, expectedRevision: 1 });
  pi.setResponses([
    (context) => {
      const content = JSON.stringify(context.messages);
      for (const value of [currentMemory, AGENT.instructions, '> ' + first, '> ' + shipping,
        'Read: Orders MCP (lookup_order, ok)', second]) assert.ok(content.includes(value), value);
      assert.ok(!content.includes(originalMemory));
      assert.ok(!content.includes(privateField));
      assert.ok(getCurrentTools(context.messages).some(({ name }) => name === ORDER_READ));
      return fauxAssistantMessage([fauxToolCall(ORDER_READ, order)], { stopReason: 'toolUse' });
    },
    (context) => {
      assert.ok(JSON.stringify(context.messages.at(-1)).includes(privateField));
      return fauxAssistantMessage(collection);
    },
  ]);
  const middle = await run(await privateQuestion(installation, lane, MODEL, second, practiceId), 'pi');
  assert.equal(middle.result.reply, collection);
  assert.deepEqual(middle.result.read, ['Orders MCP']);
  assert.equal(middle.practiceId, practiceId);
  assert.equal(pi.state.callCount, 2);
  console.log('PASS fresh ChickpeaTestTurn used the prior answer and current memory, then read the order again');

  const last = await run(await privateQuestion(installation, lane, codexModel, third, practiceId), 'codex');
  assert.equal(last.result.reply, 'Tuesday shipping or Monday collection.');
  assert.equal(last.practiceId, practiceId);
  assert.equal(last.turn, 3);
  assert.equal(launches.size, 3);
  assert.deepEqual(native.map(({ requests }) => requests.length), [2, 1]);
  assert.equal(pi.state.callCount, 2);
  assert.deepEqual(mcp.calls, [MCP_TOOLS.read, MCP_TOOLS.read]);
  console.log('PASS new Codex process received both exchanges without raw reads or stale memory');

  const denied = await privateQuestion(installation, lane, codexModel, 'Try an unavailable operation.');
  const attempts = ['refund_order', 'exec_command'];
  const refused = await run(denied, 'codex', ({ input }, n) => {
    const outputs = input.filter((item) => item.type === 'function_call_output');
    assert.equal(outputs.length, n - 1);
    if (n > 1) assert.match(JSON.stringify(outputs.at(-1)), /unsupported|unknown|not (?:found|available)/i);
    if (n === 3) return final('These operations are unavailable.');
    return { type: 'function_call', name: attempts[n - 1], id: 'fc_' + n, call_id: 'call_' + n,
      arguments: JSON.stringify(n === 1 ? order : { cmd: 'echo unexpected' }) };
  });
  assert.deepEqual(refused.result.steps, []);
  assert.deepEqual(mcp.calls, [MCP_TOOLS.read, MCP_TOOLS.read]);
  console.log('PASS forced write and shell calls were unavailable');

  const cancel = await privateQuestion(installation, lane, codexModel, 'Hold this turn open.');
  const pending = Promise.withResolvers();
  routes.set(cancel.run.testRunId, { harness: 'codex', respond: () => pending.resolve('requested') });
  assert.equal((await lifecycle().start(cancel)).kind, 'admitted');
  const running = stores.testRuns.get(cancel.run.testRunId);
  const job = jobs.get(running.instanceId);
  assert.equal(await Promise.race([pending.promise, job.completion]), 'requested');
  const cancelled = await lifecycle().step(running.testRunId, 'cancel');
  assert.equal(cancelled.failure, 'cancelled');
  assert.ok(cancelled.erasedAt);
  assert.equal(cancelled.result?.reply, undefined);
  assert.equal(stores.testRuns.bindModelAccess(running.instanceId, running.submissionId)?.runtimePlan, undefined);
  assert.ok(native.every((host) => host.exited));
  assert.equal(jobs.size, 0);
  assert.equal(pi.state.callCount, 2);
  console.log('PASS cancellation during inference confirmed host exit, revoked access and released no answer');
}

try {
  const binaryMount = prepareCodex(root, process.argv[2]);
  const mcp = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS), {
    inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] },
    answer: (args) => args?.order === order.order ? orderResult : 'Unknown order',
  });
  try {
    await withTestRunLane(async (lane) => {
      const runtime = await start({ agents: [{ agent: ChickpeaTestTurn, name: ChickpeaTestTurn.agentName }], providers: [pi.provider] });
      try { await handoff(lane, binaryMount, mcp); } finally { await runtime.stop(); }
    });
  } finally { mcp.restore(); }
} finally {
  rmSync(root, { recursive: true, force: true });
}
