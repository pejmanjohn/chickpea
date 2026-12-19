// DO_NOT_TRACK=1 npm run verify:host -- --shared -- node --import tsx scripts/probe-private-placement.mjs
// On macOS, append --claude /path/to/claude to include a sandboxed Claude Code 2.1.335 turn.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { start } from '@flue/runtime/node';
import { ChickpeaTestTurn } from '../src/agents/test-turn.ts';
import { getMemoryStateStore } from '../src/config/state-backend.ts';
import { TEST_RUN_VISIBLE_MS } from '../src/management/test-runs.ts';
import { PracticeModelProxy } from '../src/state/practice-model-proxy.ts';
import { PracticePlacement } from '../src/state/practice-placement.ts';
import { TEST_RUN_FORCED_ERASE_MS } from '../src/state/test-run-lifecycle.ts';
import { hostedInstallation } from '../tests/helpers/installation-objects.ts';
import { assertNoPracticeKey, changePracticePolicy, practiceKeyGeneration, usePracticeKey } from '../tests/helpers/practice-account.ts';
import { CODEX_CONTEXT_DIGEST, NATIVE_READ, ORDER_READ, practiceAuthorized, privateQuestion } from '../tests/helpers/private-practice.ts';
import { event, finalAnswer, stream, tokens } from '../tests/helpers/practice-responses.ts';
import { installStubMcpServer } from '../tests/helpers/stub-mcp-server.ts';
import { AGENT, MCP_TOOLS, MCP_URL, MODEL, WORKSPACE, withTestRunLane } from '../tests/helpers/test-run-lane.ts';
import { prepareCodex } from './fixtures/coding-workers/offline-codex.mjs';
import { codexEndpoint, engine, firstAnswer, outboundHost, shipping } from './fixtures/coding-workers/outbound-practice.mjs';
import { containers, eraseContainers, stopContainers } from './fixtures/coding-workers/private-codex.mjs';
import { claudeEngine, secondOrder, withClaude } from './fixtures/coding-workers/private-claude.mjs';
import { deviceOrder } from './fixtures/coding-workers/private-device.mjs';
import { flueTurn } from './fixtures/coding-workers/private-flue.mjs';
import { raw } from './fixtures/coding-workers/private-orders.mjs';

const claude = process.argv[2] === '--claude' ? process.argv[3] : undefined;
if (process.argv[2] === '--claude') assert.ok(claude, 'Pass the local Claude Code binary');
const root = mkdtempSync('/tmp/chickpea-placement-');
let device;
const pi = fauxProvider({ models: [{ id: 'test-run' }], tokensPerSecond: 100_000 });
const installationId = 'inst_placement';
const jobs = new Set();
const events = ['launch', 'request', 'request', 'exit', 'erase'];
let readAttempts = 0;

function verifiedCodex(installation, tasks, turn) {
  const { db, stores } = installation;
  const managed = [];
  const requests = [];
  const proxy = new PracticeModelProxy(db, {
    installationId, testRuns: stores.testRuns, usage: stores.usage, authorize: practiceAuthorized,
    waitUntil: (work) => tasks.push(work), codexContextDigest: CODEX_CONTEXT_DIGEST,
    async provider(requestId, wire) {
      const request = JSON.parse(wire);
      assertNoPracticeKey(request);
      assert.ok(!wire.includes(secondOrder));
      if (device) assert.ok(!wire.includes(device.reference) && !wire.includes(device.notes));
      assert.ok(!requests.includes(requestId));
      const n = requests.push(requestId);
      assert.ok(n <= 2);
      assert.equal(request.model, 'gpt-5.4');
      assert.deepEqual(request.tools.map((tool) => tool.name), [NATIVE_READ]);
      const question = request.input[3].content[0].text;
      assert.ok(question.includes('> ' + firstAnswer));
      assert.ok(question.endsWith(turn.question));
      if (n === 1) {
        assert.ok(!wire.includes(raw));
        turn.inspect?.(JSON.stringify(request.input));
      } else {
        const result = request.input.at(-1);
        assert.equal(result.type, 'function_call_output');
        assert.equal(result.call_id, 'call_order');
        assert.equal(result.output, raw);
      }
      const item = n === 1 ? { type: 'function_call', name: NATIVE_READ, id: 'fc_order', call_id: 'call_order',
        arguments: JSON.stringify({ order: '42' }) } : finalAnswer(turn.answer);
      const id = 'resp_placement_' + requestId;
      const frame = (type, fields) => 'data: ' + JSON.stringify({ type, ...fields }) + '\n\n';
      return stream(frame('response.created', { response: { id, status: 'in_progress' } }) +
        frame('response.output_item.added', { item, output_index: 0 }) +
        frame('response.output_item.done', { item, output_index: 0 }) + event(tokens, id, [item]));
    },
  });
  let endpoint;
  return {
    managedModel: proxy,
    check(submissionId) {
      assert.deepEqual(managed, events);
      const reports = proxy.report(submissionId);
      assert.deepEqual(reports.map(({ seq }) => seq), [1, 3]);
      assert.deepEqual(reports.map(({ receipt }) => receipt.requestId), requests);
      assert.deepEqual(reports.map(({ outcome }) => outcome), ['recorded', 'recorded']);
    },
    async managed(message) {
      const { job, command } = message;
      if (command.kind === 'start') {
        assert.equal(endpoint, undefined);
        endpoint = codexEndpoint(installation.mount, job.hostId, (name) => {
          if (events.includes(name)) managed.push(name);
        }, {
          async proxy(body, seq, write) {
            const response = await proxy.forward(job, seq, new Request('https://practice.invalid/model', {
              method: 'POST', body: JSON.stringify(body),
            }));
            assert.equal(response.status, 200);
            write({ seq, httpStatus: response.status });
            for await (const chunk of response.body) write({ seq, chunk: Buffer.from(chunk).toString('base64') });
            write({ seq, done: true });
          },
        });
      }
      return endpoint(message);
    },
  };
}

async function exercise(lane, mount, mcp, onRead) {
  const installation = hostedInstallation(installationId);
  const { db, env, stores } = installation;
  const owner = { installationId, workspaceId: WORKSPACE, actorMembershipId: lane.actorMembershipId };
  const tasks = [];
  const credits = [];
  const cloud = new Map();
  function checkCleanup() {
    for (const table of ['practice_routes', 'practice_hosts', 'native_practice_jobs', 'native_practice_links', 'native_practice_reads']) {
      assert.equal(db.get('SELECT 1 FROM ' + table), undefined);
    }
    for (const id of jobs) assert.deepEqual(containers(id), []);
    assert.equal(cloud.size, 0);
    assert.equal(readAttempts, mcp.calls.length);
  }
  let offset = 0;
  const open = (verified = { managed: async () => assert.fail('Unexpected managed work') }) => new PracticePlacement(db, {
    now: () => Date.now() + offset,
    stores: () => stores, platformEnv: env, armAlarm: async (at) => installation.storage.setAlarm(at),
  }, {
    engine, authorize: practiceAuthorized, waitUntil: (work) => tasks.push(work),
    async creditBack(job) { credits.push(job.submissionId); },
    ...verified,
    flue: {
      async dispatch(id, sent) {
        const submissionId = randomUUID();
        assert.ok(!cloud.has(id));
        assert.ok(await practiceAuthorized(sent.initialData.runtimePlan, sent.initialData.memoryBlock));
        assert.ok(stores.testRuns.bindModelAccess(id, submissionId)?.runtimePlan);
        const completion = flueTurn(id, sent, AbortSignal.timeout(30_000));
        cloud.set(id, completion);
        tasks.push(completion);
        return { submissionId };
      },
      async settlement(id) { return cloud.get(id); },
      async erase(id) { assert.ok(cloud.delete(id)); },
      async abort() { assert.fail('Unexpected Flue abort'); },
      async creditBack() { assert.fail('Unexpected Flue credit'); },
    },
  });
  let placement = open();
  let practiceId;
  async function run(question, choice, expected, pending = 0, beforeSettlement) {
    const native = choice?.kind === 'paired' && claude ? claudeEngine : engine;
    const request = await privateQuestion(installation, lane, choice ? native.model : MODEL, question, practiceId);
    const { testRunId } = request.run;
    assert.equal((await placement.start(request, choice)).kind, 'admitted');
    const { submissionId } = stores.testRuns.get(testRunId);
    assert.ok(submissionId);
    if (choice) jobs.add(submissionId);
    while (tasks.length) await Promise.all(tasks.splice(0));
    await beforeSettlement?.(submissionId);
    assert.equal((await placement.lifecycle.pass()).unerased, pending);
    const row = stores.testRuns.get(testRunId);
    assert.equal(row.result?.reply, expected);
    if (expected) assert.ok(row.erasedAt);
    if (practiceId) assert.equal(row.practiceId, practiceId);
    practiceId = row.practiceId;
    assertNoPracticeKey(row);
    const stored = JSON.stringify(row);
    assert.ok(!stored.includes(raw));
    assert.ok(!stored.includes(secondOrder));
    if (device) {
      assert.ok(!stored.includes(device.notes));
      assert.equal(stored.includes(device.reference), row.turn === 1);
    }
    assert.equal((await placement.start(request)).kind, 'replayed');
    return row;
  }
  async function managedTurn(turn) {
    const verified = verifiedCodex({ db, stores, mount }, tasks, turn);
    placement = open(verified);
    const row = await run(turn.question, { kind: 'managed' }, turn.beforeRelease ? undefined : turn.answer, 0,
      async (submissionId) => {
        if (!turn.beforeRelease) return;
        const saved = db.get("SELECT answer FROM native_practice_jobs WHERE submissionId = ? AND state = 'ready'", submissionId);
        assert.equal(JSON.parse(saved.answer).reply, turn.answer);
        await turn.beforeRelease();
        placement = open(verified);
        await placement.recover();
      });
    verified.check(row.submissionId);
    assert.ok(row.erasedAt);
    const [usage] = stores.usage.getOperation(row.usageOperationId).measurements;
    assert.equal(usage.totalTokens, turn.beforeRelease ? null : 48);
    return row;
  }
  async function cloudTurn(question, answer, { previous = true, pending, inspect } = {}) {
    const before = pi.state.callCount;
    pi.setResponses([(context) => {
      const prompt = JSON.stringify(context);
      assertNoPracticeKey(prompt);
      assert.ok(!prompt.includes(raw));
      inspect?.(prompt);
      if (previous) {
        assert.ok(prompt.includes(shipping));
        assert.ok(prompt.includes('Read: Orders MCP (lookup_order, ok)'));
      }
      return fauxAssistantMessage(answer);
    }]);
    const row = await run(question, undefined, answer, pending);
    assert.equal(pi.state.callCount, before + 1);
    return row;
  }
  await usePracticeKey('first');
  const memory = getMemoryStateStore();
  const oldMemory = 'Use shipping calendar 137.';
  const newMemory = 'Use shipping calendar 284.';
  let opened;
  if (device) {
    await memory.putAgentMemory({ agentId: AGENT.id, body: oldMemory, expectedRevision: 0 }, 'system');
    pi.setResponses([
      fauxAssistantMessage([fauxToolCall(ORDER_READ, { order: 'recent' })], { stopReason: 'toolUse' }),
      (context) => {
        const result = context.messages.at(-1);
        assert.equal(result.role, 'toolResult');
        assert.ok(JSON.stringify(result.content).includes(device.reference));
        assert.ok(!JSON.stringify(context).includes(device.notes));
        return fauxAssistantMessage(firstAnswer);
      },
    ]);
    opened = await run('Which order?', undefined, firstAnswer);
    assert.deepEqual(opened.result.read, ['Orders MCP']);
    assert.equal(opened.result.steps.length, 1);
    assert.deepEqual(mcp.calls, [MCP_TOOLS.read]);
    console.log('PASS Pi recovered the original device receipt after child loss, one source read and one tool call');
  } else await cloudTurn('Which order?', firstAnswer, { previous: false });
  assert.equal(db.get('SELECT 1 FROM practice_hosts'), undefined);
  await managedTurn({
    question: 'When will it ship?', answer: shipping,
    inspect(prompt) { if (claude) assert.ok(prompt.includes(oldMemory)); },
  });
  assert.equal(pi.state.callCount, device ? 2 : 1);
  if (claude) {
    await memory.putAgentMemory({ agentId: AGENT.id, body: newMemory, expectedRevision: 1 }, 'system');
    const answer = 'Order 43 is ready on Thursday.';
    const question = 'What about the next order, 43?';
    placement = open({ engine: claudeEngine, managed: async () => assert.fail('Unexpected managed work') });
    const row = await withClaude(claude, placement, owner, {
      answer,
      inspect(prompt) {
        for (const value of [newMemory, firstAnswer, shipping, question, 'Read: Orders MCP (lookup_order, ok)']) {
          assert.ok(prompt.includes(value), value);
        }
        assert.ok(!prompt.includes(oldMemory));
        assert.equal(prompt.split('Read: Orders MCP (lookup_order, ok)').length - 1, 2);
        assert.ok(!prompt.includes(device.reference) && !prompt.includes(device.notes));
      },
    }, (choice) => run(question, choice, answer));
    assert.equal(row.turn, 3);
    assert.deepEqual(row.result.read, ['Orders MCP']);
    assert.deepEqual(mcp.calls, Array(3).fill(MCP_TOOLS.read));
    console.log('PASS Claude Code followed Pi and managed Codex with current memory, one host read and two permits');
    const withdrawn = 'Look up the second order once more.';
    let revoked = 0;
    const stopped = await withClaude(claude, placement, owner, {
      inspect(prompt) {
        assert.ok(prompt.includes(answer));
        assert.ok(prompt.includes(withdrawn));
        assert.ok(!prompt.includes(device.reference) && !prompt.includes(device.notes));
      },
      async beforeRead() {
        await changePracticePolicy({ toolPolicies: { [MCP_TOOLS.read]: { effect: 'write' } } });
        revoked++;
      },
    }, (choice) => run(withdrawn, choice, undefined));
    assert.equal(revoked, 1);
    assert.equal(stopped.failure, 'failed');
    assert.ok(stopped.erasedAt);
    assert.equal(readAttempts, 3);
    assert.deepEqual(mcp.calls, Array(3).fill(MCP_TOOLS.read));
    assert.deepEqual(credits, [stopped.submissionId]);
    await changePracticePolicy({ toolPolicies: { [MCP_TOOLS.read]: { effect: 'read' }, [MCP_TOOLS.write]: { effect: 'write' } } });
    console.log('PASS a revoked read stopped Claude Code with no new order lookup, result or second permit');
    const inspect = (prompt) => {
      assert.ok(prompt.includes(answer));
      assert.ok(prompt.includes(question));
      assert.ok(prompt.includes(newMemory));
      assert.ok(!prompt.includes(oldMemory));
      assert.ok(!prompt.includes(secondOrder));
      assert.ok(!prompt.includes(device.reference) && !prompt.includes(device.notes));
      assert.ok(!prompt.includes(withdrawn));
      assert.equal(prompt.split('Turn 3. They asked:').length, 2);
      assert.ok(!prompt.includes('Turn 4. They asked:'));
    };
    await managedTurn({ question: 'Check the original again.', answer: 'Tuesday remains correct.', inspect });
    placement = open();
    await cloudTurn('Summarize both orders.', 'Tuesday and Thursday.', { inspect });
    assert.deepEqual(mcp.calls, Array(4).fill(MCP_TOOLS.read));
    assert.deepEqual(credits, [stopped.submissionId]);
    assert.equal(pi.state.callCount, 3);
    checkCleanup();
    const expires = opened.settledAt + TEST_RUN_VISIBLE_MS;
    stores.testRuns.eraseExpired(expires - 1);
    const visible = stores.testRuns.read(opened, expires - 1);
    assert.ok(visible.result.steps[0].result.data.includes(device.reference));
    assert.equal(stores.testRuns.read({ ...opened, actorMembershipId: 'other_member' }, expires - 1), undefined);
    assert.equal(stores.testRuns.read(opened, expires), undefined);
    stores.testRuns.eraseExpired(expires);
    assert.equal(stores.testRuns.get(opened.testRunId), undefined);
    console.log('PASS fresh Codex and Pi quoted the Claude reply without the raw result or old memory');
    return;
  }
  placement = open();
  await cloudTurn('Summarize the order.', 'Tuesday shipping.');
  assert.deepEqual(mcp.calls, [MCP_TOOLS.read]);
  assert.equal(db.get('SELECT 1 FROM practice_hosts'), undefined);
  console.log('PASS Pi to verified managed Codex to Pi, two provider receipts, one order read and zero pairings');

  const paired = await outboundHost(mount, join(root, 'optional.sock'), placement, owner);
  try {
    const choice = { kind: 'paired', hostId: paired.hostId };
    const other = await privateQuestion(installation, { ...lane, actorMembershipId: 'other_member' },
      engine.model, 'Can I use this computer?', practiceId);
    await assert.rejects(placement.start(other, choice), /unavailable/);
    assert.equal((await placement.start(other)).kind, 'ended');
    assert.deepEqual(paired.commands, []);
    paired.beforeRead(async () => {
      placement = open();
      await paired.connect(placement);
      assert.equal((await placement.lifecycle.pass()).unerased, 1);
      await placement.recover();
    });
    await run('Check that order again.', choice, shipping);
    assert.equal(paired.commands.filter((kind) => kind === 'attach').length, 1);
    assert.equal(paired.commands.filter((kind) => kind === 'start').length, 1);
    assert.deepEqual(credits, []);
    assert.equal(pi.state.callCount, 2);
    assert.deepEqual(mcp.calls, [MCP_TOOLS.read, MCP_TOOLS.read]);
  } finally {
    await paired.close();
  }
  assert.deepEqual(paired.events, events);
  console.log('PASS a fresh coordinator polled first, then reattached to the live paired worker with one launch and one read');
  await cloudTurn('How should I plan?', 'Plan for Tuesday.');
  console.log('PASS only the owner selected the outbound worker and the next turn ran on Pi after it closed');

  const withdrawn = 'Is the Wednesday exception available?';
  const withheld = 'Wednesday exception approved.';
  const summary = 'Read: Orders MCP (lookup_order, ok)';
  await memory.putAgentMemory({ agentId: AGENT.id, body: oldMemory, expectedRevision: 0 }, 'system');
  const stale = await managedTurn({
    question: withdrawn, answer: withheld,
    inspect(prompt) { assert.ok(prompt.includes(oldMemory)); },
    beforeRelease: () => memory.putAgentMemory({ agentId: AGENT.id, body: newMemory, expectedRevision: 1 }, 'system'),
  });
  assert.equal(stale.turn, 6);
  assert.equal(stale.failure, 'failed');
  assert.deepEqual(credits, [stale.submissionId]);
  assert.equal(pi.state.callCount, 3);
  assert.deepEqual(mcp.calls, Array(3).fill(MCP_TOOLS.read));
  console.log('PASS memory changed after the sixth answer was saved, recovery withheld it and credited once');

  function checkHistory(prompt, reads) {
    for (const absent of [withdrawn, withheld, oldMemory, raw]) assert.ok(!prompt.includes(absent));
    for (const present of [newMemory, firstAnswer, shipping, 'Plan for Tuesday.']) assert.ok(prompt.includes(present));
    assert.equal(prompt.split(summary).length - 1, reads);
  }
  const confirmed = 'Keep the confirmed date.';
  const revised = 'Order 42 remains scheduled for Tuesday.';
  await cloudTurn('What date can we rely on?', confirmed, { inspect: (prompt) => checkHistory(prompt, 2) });
  const resumed = await managedTurn({
    question: 'Double-check the current date.', answer: revised,
    inspect(prompt) {
      checkHistory(prompt, 2);
      assert.ok(prompt.includes('> ' + confirmed));
    },
  });
  assert.equal(resumed.turn, 8);
  assert.deepEqual(credits, [stale.submissionId]);
  assert.deepEqual(mcp.calls, Array(4).fill(MCP_TOOLS.read));
  console.log('PASS Pi and fresh Codex both received current memory and only the two earlier confirmed read summaries');

  const offline = await outboundHost(mount, join(root, 'offline.sock'), placement, owner);
  try {
    onRead(async () => {
      await offline.drop();
    });
    const failed = await run('Check one last time.', { kind: 'paired', hostId: offline.hostId }, undefined, 1);
    assert.equal(failed.failure, 'failed');
    assert.equal(failed.erasedAt, null);
    const owed = [stale.submissionId, failed.submissionId];
    assert.deepEqual(credits, owed);
    assert.deepEqual(offline.events, ['launch', 'request']);
    assert.equal(offline.commands.filter((kind) => kind === 'permit').length, 1);
    assert.ok(!offline.commands.includes('result'));
    assert.equal(containers(failed.submissionId).length, 2);
    assert.equal(pi.state.callCount, 4);
    placement = open();
    const last = await cloudTurn('What was the last confirmed answer?', 'Tuesday was confirmed.', {
      pending: 1,
      inspect(prompt) {
        checkHistory(prompt, 3);
        assert.ok(prompt.includes(revised));
        assert.ok(!prompt.includes('Check one last time.'));
      },
    });
    assert.equal(last.turn, 10);
    assert.equal(placement.hosts.active(offline.hostId, failed.instanceId), false);
    console.log('PASS a socket drop withdrew the host and withheld the read and second permit while the next cloud turn finished');
    offset = TEST_RUN_FORCED_ERASE_MS + 1;
    for (let i = 0; i < 2; i++) {
      assert.equal((await placement.lifecycle.pass()).unerased, 1);
      assert.equal(stores.testRuns.get(failed.testRunId).erasedAt, null);
      assert.equal(containers(failed.submissionId).length, 2);
      assert.deepEqual(credits, owed);
    }
    console.log('PASS forced cleanup retained the disconnected job and both containers pending confirmation');
    const before = offline.commands.length;
    await offline.connect(placement);
    assert.equal((await placement.lifecycle.pass()).erased, 1);
    assert.deepEqual(offline.commands.slice(before), ['stop', 'erase']);
    assert.ok(stores.testRuns.get(failed.testRunId).erasedAt);
    assert.deepEqual(credits, owed);
  } finally {
    await offline.close();
  }
  assert.deepEqual(offline.events, ['launch', 'request', 'exit', 'erase']);
  assert.deepEqual(mcp.calls, Array(5).fill(MCP_TOOLS.read));
  checkCleanup();
  console.log('PASS the revoked worker reconnected only for stop and erase, with one simulated credit and no remaining jobs');
}

try {
  if (claude) device = deviceOrder(root);
  process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = join(root, 'keyring.json');
  const mount = prepareCodex(root, process.argv[claude ? 4 : 2]);
  let onRead;
  const mcp = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS), {
    inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] },
    async onRequest(method, auth) {
      if (method === 'tools/call') {
        readAttempts++;
        assert.equal(practiceKeyGeneration(auth), 'first');
        await onRead?.();
      }
    },
    answer(args) {
      if (device && args.order === 'recent') return device.read(args);
      if (claude && args.order === '43') return secondOrder;
      assert.equal(args.order, '42');
      return raw;
    },
  });
  try {
    await withTestRunLane(async (lane) => {
      const runtime = await start({ agents: [{ agent: ChickpeaTestTurn, name: ChickpeaTestTurn.agentName }], providers: [pi.provider] });
      try { await exercise(lane, mount, mcp, (callback) => { onRead = callback; }); } finally { await runtime.stop(); }
    }, join(root, 'authority.db'));
  } finally {
    mcp.restore();
  }
} finally {
  for (const id of jobs) {
    if (containers(id).length && stopContainers(id)) eraseContainers(id);
  }
  rmSync(root, { recursive: true, force: true });
}
