// DO_NOT_TRACK=1 npm run verify:host -- --shared -- node --import tsx scripts/probe-private-placement.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { start } from '@flue/runtime/node';
import { ChickpeaTestTurn } from '../src/agents/test-turn.ts';
import { PracticePlacement } from '../src/state/practice-placement.ts';
import { hostedInstallation } from '../tests/helpers/installation-objects.ts';
import { assertNoPracticeKey, practiceKeyGeneration, usePracticeKey } from '../tests/helpers/practice-account.ts';
import { practiceAuthorized, privateQuestion } from '../tests/helpers/private-practice.ts';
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

async function exercise(lane, mount, mcp, onRead) {
  const installation = hostedInstallation(installationId);
  const { db, env, stores } = installation;
  const owner = { installationId, workspaceId: WORKSPACE, actorMembershipId: lane.actorMembershipId };
  const tasks = [];
  const credits = [];
  const cloud = new Map();
  const managed = [];
  let endpoint;
  const open = () => new PracticePlacement(db, {
    stores: () => stores, platformEnv: env, armAlarm: async (at) => installation.storage.setAlarm(at),
  }, {
    engine, authorize: practiceAuthorized, waitUntil: (work) => tasks.push(work),
    async creditBack(job) { credits.push(job.submissionId); },
    async managed(message) {
      if (message.command.kind === 'start') {
        assert.equal(endpoint, undefined);
        endpoint = codexEndpoint(mount, message.job.hostId, (event) => managed.push(event));
      }
      return endpoint(message);
    },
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
  await run('When will it ship?', { kind: 'managed' }, shipping);
  assert.deepEqual(managed, events);
  assert.equal(pi.state.callCount, 1);
  placement = open();
  await cloudTurn('Summarize the order.', 'Tuesday shipping.', true);
  assert.deepEqual(mcp.calls, [MCP_TOOLS.read]);
  assert.equal(db.get('SELECT 1 FROM practice_hosts'), undefined);
  console.log('PASS cloud Pi, managed Codex and cloud Pi shared a conversation with zero pairings');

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
