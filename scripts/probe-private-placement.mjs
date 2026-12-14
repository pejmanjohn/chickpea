// DO_NOT_TRACK=1 npm run verify:host -- --shared -- node --import tsx scripts/probe-private-placement.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { start } from '@flue/runtime/node';
import { ChickpeaTestTurn } from '../src/agents/test-turn.ts';
import { PracticeModelProxy } from '../src/state/practice-model-proxy.ts';
import { PracticePlacement } from '../src/state/practice-placement.ts';
import { TEST_RUN_FORCED_ERASE_MS } from '../src/state/test-run-lifecycle.ts';
import { hostedInstallation } from '../tests/helpers/installation-objects.ts';
import { assertNoPracticeKey, practiceKeyGeneration, usePracticeKey } from '../tests/helpers/practice-account.ts';
import { CODEX_CONTEXT_DIGEST, NATIVE_READ, practiceAuthorized, privateQuestion } from '../tests/helpers/private-practice.ts';
import { event, finalAnswer, stream, tokens } from '../tests/helpers/practice-responses.ts';
import { installStubMcpServer } from '../tests/helpers/stub-mcp-server.ts';
import { MCP_TOOLS, MCP_URL, MODEL, WORKSPACE, withTestRunLane } from '../tests/helpers/test-run-lane.ts';
import { prepareCodex } from './fixtures/coding-workers/offline-codex.mjs';
import { codexEndpoint, engine, firstAnswer, outboundHost, shipping } from './fixtures/coding-workers/outbound-practice.mjs';
import { containers, eraseContainers, stopContainers } from './fixtures/coding-workers/private-codex.mjs';
import { flueTurn } from './fixtures/coding-workers/private-flue.mjs';
import { raw } from './fixtures/coding-workers/private-orders.mjs';

const root = mkdtempSync('/tmp/chickpea-placement-');
const pi = fauxProvider({ models: [{ id: 'test-run' }], tokensPerSecond: 100_000 });
const installationId = 'inst_placement';
const jobs = new Set();
const events = ['launch', 'request', 'request', 'exit', 'erase'];

function verifiedCodex(installation, tasks, managed, requests) {
  const { db, stores } = installation;
  const proxy = new PracticeModelProxy(db, {
    installationId, testRuns: stores.testRuns, usage: stores.usage, authorize: practiceAuthorized,
    waitUntil: (work) => tasks.push(work), codexContextDigest: CODEX_CONTEXT_DIGEST,
    async provider(requestId, wire) {
      const request = JSON.parse(wire);
      assertNoPracticeKey(request);
      assert.ok(!requests.includes(requestId));
      const n = requests.push(requestId);
      assert.ok(n <= 2);
      assert.equal(request.model, 'gpt-5.4');
      assert.deepEqual(request.tools.map((tool) => tool.name), [NATIVE_READ]);
      const question = request.input[3].content[0].text;
      assert.ok(question.includes('> ' + firstAnswer));
      assert.ok(question.endsWith('When will it ship?'));
      if (n === 1) assert.ok(!wire.includes(raw));
      else {
        const result = request.input.at(-1);
        assert.equal(result.type, 'function_call_output');
        assert.equal(result.call_id, 'call_order');
        assert.equal(result.output, raw);
      }
      const item = n === 1 ? { type: 'function_call', name: NATIVE_READ, id: 'fc_order', call_id: 'call_order',
        arguments: JSON.stringify({ order: '42' }) } : finalAnswer(shipping);
      const id = 'resp_placement_' + n;
      const frame = (type, fields) => 'data: ' + JSON.stringify({ type, ...fields }) + '\n\n';
      return stream(frame('response.created', { response: { id, status: 'in_progress' } }) +
        frame('response.output_item.added', { item, output_index: 0 }) +
        frame('response.output_item.done', { item, output_index: 0 }) + event(tokens, id, [item]));
    },
  });
  let endpoint;
  return {
    managedModel: proxy,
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
  const managed = [];
  const requests = [];
  const verified = verifiedCodex({ db, stores, mount }, tasks, managed, requests);
  let offset = 0;
  const open = () => new PracticePlacement(db, {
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
  async function run(question, choice, expected, pending = 0) {
    const request = await privateQuestion(installation, lane, choice ? engine.model : MODEL, question, practiceId);
    const { testRunId } = request.run;
    assert.equal((await placement.start(request, choice)).kind, 'admitted');
    const { submissionId } = stores.testRuns.get(testRunId);
    assert.ok(submissionId);
    if (choice) jobs.add(submissionId);
    while (tasks.length) await Promise.all(tasks.splice(0));
    assert.equal((await placement.lifecycle.pass()).unerased, pending);
    const row = stores.testRuns.get(testRunId);
    assert.equal(row.result?.reply, expected);
    if (expected) assert.ok(row.erasedAt);
    if (practiceId) assert.equal(row.practiceId, practiceId);
    practiceId = row.practiceId;
    assertNoPracticeKey(row);
    assert.ok(!JSON.stringify(row).includes(raw));
    assert.equal((await placement.start(request)).kind, 'replayed');
    return row;
  }
  async function cloudTurn(question, answer, previous, pending) {
    const before = pi.state.callCount;
    pi.setResponses([(context) => {
      const prompt = JSON.stringify(context.messages);
      assertNoPracticeKey(prompt);
      assert.ok(!prompt.includes(raw));
      if (previous) {
        assert.ok(prompt.includes(shipping));
        assert.ok(prompt.includes('Read: Orders MCP (lookup_order, ok)'));
      }
      return fauxAssistantMessage(answer);
    }]);
    await run(question, undefined, answer, pending);
    assert.equal(pi.state.callCount, before + 1);
  }
  await usePracticeKey('first');
  await cloudTurn('Which order?', firstAnswer);
  assert.equal(db.get('SELECT 1 FROM practice_hosts'), undefined);
  const checked = await run('When will it ship?', { kind: 'managed' }, shipping);
  assert.deepEqual(managed, events);
  const reports = verified.managedModel.report(checked.submissionId);
  assert.deepEqual(reports.map(({ seq }) => seq), [1, 3]);
  assert.deepEqual(reports.map(({ receipt }) => receipt.requestId), requests);
  assert.deepEqual(reports.map(({ outcome }) => outcome), ['recorded', 'recorded']);
  assert.equal(stores.usage.getOperation(checked.usageOperationId).measurements[0].totalTokens, 48);
  assert.equal(pi.state.callCount, 1);
  placement = open();
  await cloudTurn('Summarize the order.', 'Tuesday shipping.', true);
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
  await cloudTurn('How should I plan?', 'Plan for Tuesday.', true);
  console.log('PASS only the owner selected the outbound worker and the next turn ran on Pi after it closed');

  const offline = await outboundHost(mount, join(root, 'offline.sock'), placement, owner);
  try {
    onRead(async () => {
      await offline.drop();
    });
    const failed = await run('Check one last time.', { kind: 'paired', hostId: offline.hostId }, undefined, 1);
    assert.equal(failed.failure, 'failed');
    assert.equal(failed.erasedAt, null);
    assert.deepEqual(credits, [failed.submissionId]);
    assert.deepEqual(offline.events, ['launch', 'request']);
    assert.equal(offline.commands.filter((kind) => kind === 'permit').length, 1);
    assert.ok(!offline.commands.includes('result'));
    assert.equal(containers(failed.submissionId).length, 2);
    assert.equal(pi.state.callCount, 3);
    placement = open();
    await cloudTurn('What was the last confirmed answer?', 'Tuesday was confirmed.', true, 1);
    assert.equal(placement.hosts.active(offline.hostId, failed.instanceId), false);
    console.log('PASS a socket drop withdrew the host and withheld the read and second permit while the next cloud turn finished');
    offset = TEST_RUN_FORCED_ERASE_MS + 1;
    for (let i = 0; i < 2; i++) {
      assert.equal((await placement.lifecycle.pass()).unerased, 1);
      assert.equal(stores.testRuns.get(failed.testRunId).erasedAt, null);
      assert.equal(containers(failed.submissionId).length, 2);
      assert.deepEqual(credits, [failed.submissionId]);
    }
    console.log('PASS forced cleanup retained the disconnected job and both containers pending confirmation');
    const before = offline.commands.length;
    await offline.connect(placement);
    assert.equal((await placement.lifecycle.pass()).erased, 1);
    assert.deepEqual(offline.commands.slice(before), ['stop', 'erase']);
    assert.ok(stores.testRuns.get(failed.testRunId).erasedAt);
    assert.deepEqual(credits, [failed.submissionId]);
  } finally {
    await offline.close();
  }
  assert.deepEqual(offline.events, ['launch', 'request', 'exit', 'erase']);
  assert.deepEqual(mcp.calls, [MCP_TOOLS.read, MCP_TOOLS.read, MCP_TOOLS.read]);
  for (const table of ['practice_routes', 'practice_hosts', 'native_practice_jobs', 'native_practice_links', 'native_practice_reads']) {
    assert.equal(db.get('SELECT 1 FROM ' + table), undefined);
  }
  for (const id of jobs) assert.deepEqual(containers(id), []);
  assert.equal(cloud.size, 0);
  console.log('PASS the revoked worker reconnected only for stop and erase, with one simulated credit and no remaining jobs');
}

try {
  process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = join(root, 'keyring.json');
  const mount = prepareCodex(root, process.argv[2]);
  let onRead;
  const mcp = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS), {
    inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] },
    async onRequest(method, auth) {
      if (method === 'tools/call') {
        assert.equal(practiceKeyGeneration(auth), 'first');
        await onRead?.();
      }
    },
    answer(args) { assert.equal(args.order, '42'); return raw; },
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
