// DO_NOT_TRACK=1 npm run verify:host -- --shared -- node --import tsx scripts/probe-private-recovery.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { getConfigStore, getMemoryStateStore } from '../src/config/state-backend.ts';
import { NativePracticePort } from '../src/state/native-practice-port.ts';
import { TestRunLifecycle } from '../src/state/test-run-lifecycle.ts';
import { FakeObjectStorage, hostedInstallation } from '../tests/helpers/installation-objects.ts';
import { NATIVE_READ, practiceAuthorized, privateQuestion } from '../tests/helpers/private-practice.ts';
import { installStubMcpServer } from '../tests/helpers/stub-mcp-server.ts';
import { AGENT, MCP_ACCOUNT, MCP_TOOLS, MCP_URL, WORKSPACE, withTestRunLane } from '../tests/helpers/test-run-lane.ts';
import { docker, prepareCodex } from './fixtures/coding-workers/offline-codex.mjs';
import { codexHost, containers, eraseContainers, stopContainers } from './fixtures/coding-workers/private-codex.mjs';

const route = { hostId: docker('info', '--format', '{{.ID}}'), harness: 'codex', model: 'openai/gpt-5.4', fundingId: 'fixture-owner' };
const reply = 'It ships on Tuesday.';
const memoryText = 'Use the December shipping calendar.';
const cases = [
  { point: 'accepted', requests: 0 },
  { point: 'before-create', requests: 0 },
  { point: 'request', requests: 1 },
  { point: 'stopping', requests: 1 },
  { point: 'cancel', requests: 1 },
  { point: 'interrupted-cancel', requests: 1 },
  { point: 'read', requests: 2, refundCrash: true },
  { point: 'answer', requests: 2 },
  { point: 'sealed', requests: 2, recoverAnswer: true },
  { point: 'memory-changed', requests: 2 },
  { point: 'read-revoked', requests: 2 },
  { point: 'settled', requests: 2, recoverAnswer: true },
];

function ledger(dir) {
  const evidence = new DatabaseSync(join(dir, 'observer.db'));
  evidence.exec(`CREATE TABLE IF NOT EXISTS events (event TEXT, job TEXT);
    CREATE TABLE IF NOT EXISTS funding (job TEXT PRIMARY KEY, payer TEXT NOT NULL, refunded INTEGER DEFAULT 0)`);
  return evidence;
}

async function host(dir, phase, point, binaryMount) {
  const evidence = ledger(dir);
  const event = (name, job) => evidence.prepare('INSERT INTO events VALUES (?, ?)').run(name, job);
  function crash(name, id) {
    event('crash-' + name, id);
    process.kill(process.pid, 'SIGKILL');
  }
  const file = join(dir, 'authority.db');
  process.env.SLACK_STATE_DB_PATH = file;
  process.env.TAG_DB_PATH = ':memory:';
  process.env.CHICKPEA_AUTH_DB_PATH = ':memory:';
  delete process.env.CHICKPEA_TENANCY;
  const storage = new FakeObjectStorage(undefined, new DatabaseSync(join(dir, 'installation.db')));
  const installation = hostedInstallation('inst_host_recovery', {}, storage);
  const { stores, env, db } = installation;
  db.exec('CREATE TABLE IF NOT EXISTS docker_starts (job TEXT PRIMARY KEY, container TEXT NOT NULL)');
  const { testRuns } = stores;
  const secretField = 'internal-' + randomUUID();
  let work;
  const driver = {
    route,
    authorize: practiceAuthorized,
    waitUntil(promise) {
      work = promise;
      if (point === 'accepted') crash(point, testRuns.unerased()[0].submissionId);
    },
    async execute(job, turn, mayRequest) {
      const id = job.submissionId;
      if (point === 'before-create') crash(point, id);
      assert.equal(phase, 'start');
      assert.equal(job.harness, 'codex');
      const host = codexHost(binaryMount, mayRequest, (body, n) => {
        event('request', id);
        assert.equal(body.model, 'gpt-5.4');
        if (n === 1) {
          assert.ok(JSON.stringify(body).includes(memoryText));
          evidence.prepare('INSERT INTO funding(job, payer) VALUES (?, ?)').run(id, job.fundingId);
          if (['request', 'stopping', 'cancel', 'interrupted-cancel'].includes(point)) crash(point, id);
          return { type: 'function_call', name: NATIVE_READ, id: 'fc_read', call_id: 'call_read',
            arguments: JSON.stringify({ order: '42' }) };
        }
        assert.equal(n, 2);
        assert.ok(JSON.stringify(body.input.find((part) => part.type === 'function_call_output')).includes(secretField));
        if (point === 'read') crash(point, id);
        return { type: 'message', role: 'assistant', phase: 'final_answer', id: 'msg_answer',
          content: [{ type: 'output_text', text: reply }] };
      }, id, { beforeStart(container) {
        db.run('INSERT INTO docker_starts VALUES (?, ?)', id, container);
        event('launch', id);
      } });
      const text = await host.execute(turn);
      assert.equal(text, reply);
      if (point === 'answer') crash(point, id);
      return text;
    },
    async endExecution({ submissionId }) {
      const start = db.get('SELECT container FROM docker_starts WHERE job = ?', submissionId);
      const ids = containers(submissionId);
      if (!start && !ids.length) return true;
      if (start && !ids.includes(start.container)) return false;
      const stopped = stopContainers(submissionId);
      if (phase === 'lose-stop' || phase === 'lose-cancel') {
        assert.ok(stopped);
        assert.equal(db.get('SELECT state FROM native_practice_jobs').state, 'stopping');
        crash('stop', submissionId);
      }
      if (stopped) event('confirmed', submissionId);
      return stopped;
    },
    async creditBack({ submissionId, fundingId }) {
      const refunded = evidence.prepare('UPDATE funding SET refunded = 1 WHERE job = ? AND payer = ? AND refunded = 0')
        .run(submissionId, fundingId);
      if (refunded.changes) event('credit', submissionId);
      if (phase === 'lose-credit') crash('credit', submissionId);
    },
    async erase({ submissionId }) {
      if (phase === 'start' && point === 'settled') crash(point, submissionId);
      eraseContainers(submissionId);
      db.run('DELETE FROM docker_starts WHERE job = ?', submissionId);
    },
  };
  const port = new NativePracticePort(db, testRuns, driver);
  const lifecycle = new TestRunLifecycle({ stores: () => stores, platformEnv: env,
    port: async () => port, armAlarm: async (at) => storage.setAlarm(at) });
  if (phase === 'start') {
    await withTestRunLane(async (lane) => {
      const mcp = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS), {
        inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] },
        answer(args) {
          assert.equal(args.order, '42');
          event('read', testRuns.unerased()[0].submissionId);
          return secretField;
        },
      });
      await getMemoryStateStore().putAgentMemory({ agentId: AGENT.id, body: memoryText, expectedRevision: 0 }, 'system');
      const request = await privateQuestion(installation, lane, route.model, 'Order 42?');
      assert.equal((await lifecycle.start(request)).kind, 'admitted');
      await work;
      const job = db.get('SELECT * FROM native_practice_jobs');
      assert.equal(job.state, 'ready');
      assert.deepEqual(mcp.calls, [MCP_TOOLS.read]);
      assert.ok(!JSON.stringify(job).includes(secretField));
      assert.ok(!JSON.stringify(job).includes(memoryText));
      if (['sealed', 'memory-changed', 'read-revoked'].includes(point)) crash(point, job.submissionId);
      await lifecycle.pass();
      assert.fail('Did not crash at ' + point);
    }, file);
  }

  const [run] = testRuns.unerased();
  const { instanceId, submissionId, testRunId } = run;
  const job = db.get('SELECT * FROM native_practice_jobs');
  assert.equal(job.submissionId, submissionId);
  assert.equal(job.instanceId, instanceId);
  for (const [key, value] of Object.entries(route)) assert.equal(job[key], value);
  if (point === 'memory-changed') {
    await getMemoryStateStore().putAgentMemory({ agentId: AGENT.id, body: 'The calendar changed.', expectedRevision: 1 }, 'system');
  }
  if (point === 'read-revoked') {
    const config = getConfigStore();
    const account = (await config.listConnectionAccounts(WORKSPACE)).find(({ id }) => id === MCP_ACCOUNT);
    await config.putConnectionAccount({
      ...account, policy: { ...account.policy, toolPolicies: { lookup_order: { effect: 'write' } } },
    }, account.revision, 'system');
  }
  const cancel = point === 'cancel' || phase === 'lose-cancel';
  if (!cancel) {
    await port.recover(instanceId, submissionId);
    await port.recover(instanceId, submissionId);
  }
  assert.deepEqual(await lifecycle.pass(cancel ? 'cancel' : 'due'), { erased: 1, unerased: 0 });
  assert.deepEqual(await lifecycle.pass(), { erased: 0, unerased: 0 });
  const final = testRuns.get(testRunId);
  const expected = cases.find((scenario) => scenario.point === point).recoverAnswer;
  assert.equal(final.status, expected ? 'answered' : 'failed');
  const cancelled = point === 'cancel' || point === 'interrupted-cancel';
  if (cancelled) assert.equal(final.failure, 'cancelled');
  assert.equal(final.result?.reply, expected ? reply : undefined);
  if (expected) assert.deepEqual(final.result.steps, [
    { kind: 'tool', service: 'Orders MCP', tool: MCP_TOOLS.read, outcome: 'ok' },
  ]);
  const again = { ...final, practiceId: null };
  assert.equal((await lifecycle.replay(again)).status, final.status);
  assert.equal(await lifecycle.replay({ ...again, actorMembershipId: 'other' }), undefined);
  const usage = stores.usage.getOperation(final.usageOperationId);
  assert.equal(usage.operation.status, expected ? 'completed' : cancelled ? 'interrupted' : 'failed');
  assert.deepEqual(usage.measurements.map((measurement) => measurement.billingRunId), [submissionId]);
  assert.equal(testRuns.bindModelAccess(instanceId, submissionId)?.runtimePlan, undefined);
  assert.equal(db.get('SELECT 1 FROM native_practice_jobs'), undefined);
  assert.equal(db.get('SELECT 1 FROM docker_starts'), undefined);
  assert.deepEqual(containers(submissionId), []);
  storage.database.close();
  evidence.close();
}

function exercise(root, mount, { point, requests, refundCrash, recoverAnswer }) {
  const dir = join(root, point);
  mkdirSync(dir);
  const evidence = ledger(dir);
  const seen = (name) => evidence.prepare('SELECT job FROM events WHERE event = ?').all(name).map(({ job }) => job);
  const invoke = (phase) => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url),
      '--host', dir, phase, point, mount], { stdio: 'inherit', timeout: 60_000, killSignal: 'SIGKILL' });
    if (result.error) throw result.error;
    if (phase === 'recover') assert.equal(result.status, 0);
    else assert.equal(result.signal, 'SIGKILL');
  };
  try {
    invoke('start');
    const [id] = seen('crash-' + point);
    assert.ok(id, 'Host stopped at the requested boundary');
    if (requests === 0) assert.deepEqual(containers(id), []);
    if (['request', 'stopping', 'cancel', 'interrupted-cancel', 'read', 'answer'].includes(point)) {
      assert.ok(containers(id).some((container) => docker('inspect', '-f', '{{.State.Running}}', container) === 'true'));
    }
    if (point === 'stopping' || point === 'interrupted-cancel') {
      invoke(point === 'stopping' ? 'lose-stop' : 'lose-cancel');
      assert.deepEqual(seen('crash-stop'), [id]);
      assert.ok(containers(id).length);
    }
    if (refundCrash) {
      invoke('lose-credit');
      assert.deepEqual(seen('crash-credit'), [id]);
    }
    invoke('recover');
    assert.deepEqual(seen('launch'), requests ? [id] : []);
    assert.deepEqual(seen('request'), Array(requests).fill(id));
    assert.deepEqual(seen('read'), requests === 2 ? [id] : []);
    assert.deepEqual(seen('confirmed'), requests ? [id] : []);
    const refunded = requests > 0 && !recoverAnswer && !['cancel', 'interrupted-cancel'].includes(point);
    assert.deepEqual(seen('credit'), refunded ? [id] : []);
    const funding = evidence.prepare('SELECT * FROM funding').all().map((row) => ({ ...row }));
    assert.deepEqual(funding, requests ? [{ job: id, payer: route.fundingId, refunded: Number(refunded) }] : []);
    const outcome = point === 'settled' ? 'already committed' : recoverAnswer ? 'recovered' : 'withheld';
    console.log('PASS', point, outcome,
      { launches: seen('launch').length, requests, reads: seen('read').length, debits: funding.length, credits: seen('credit').length });
  } finally {
    for (const id of seen('launch')) if (stopContainers(id)) eraseContainers(id);
    evidence.close();
  }
}

if (process.argv[2] === '--host') {
  await host(...process.argv.slice(3));
} else {
  const root = mkdtempSync(join(tmpdir(), 'chickpea-recovery-'));
  try {
    const mount = prepareCodex(root, process.argv[2]);
    for (const scenario of cases) exercise(root, mount, scenario);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
