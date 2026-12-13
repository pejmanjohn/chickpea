// DO_NOT_TRACK=1 npm run verify:host -- --shared -- node --import tsx scripts/probe-private-link.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { json } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

import { connectionAccountSecretEnvVar } from '../src/config/connector-secrets.ts';
import { PracticeWorker } from '../src/sandbox/native/practice-worker.ts';
import { linkedPracticeDriver } from '../src/state/linked-practice-driver.ts';
import { NativePracticePort } from '../src/state/native-practice-port.ts';
import { TestRunLifecycle } from '../src/state/test-run-lifecycle.ts';
import { FakeObjectStorage, hostedInstallation } from '../tests/helpers/installation-objects.ts';
import { NATIVE_READ, practiceAuthorized, privateQuestion } from '../tests/helpers/private-practice.ts';
import { assertNoPracticeKey } from '../tests/helpers/practice-account.ts';
import { MCP_SECRET_REF, MCP_TOOLS, MCP_URL, withTestRunLane } from '../tests/helpers/test-run-lane.ts';
import { docker, prepareCodex } from './fixtures/coding-workers/offline-codex.mjs';
import { codexHost, containers, eraseContainers, stopContainers } from './fixtures/coding-workers/private-codex.mjs';
import { cases, orders, raw, revokeRead } from './fixtures/coding-workers/private-orders.mjs';

const reply = 'Order 42 ships on Tuesday.';
const route = (hostId) => ({ hostId, harness: 'codex', model: 'openai/gpt-5.4', fundingId: 'fixture-owner' });
const socketPath = (dir) => join(dir, 'worker.sock');

function checkWorkerData(value) {
  assertNoPracticeKey(value);
  for (const field of [MCP_URL, MCP_SECRET_REF, 'runtimePlan', 'actorMembershipId']) {
    assert.ok(!JSON.stringify(value).includes(field), 'Unexpected connection or account data');
  }
}

function observer(dir) {
  const db = new DatabaseSync(join(dir, 'observer.db'), { timeout: 5000 });
  db.exec('CREATE TABLE IF NOT EXISTS events (event TEXT, job TEXT)');
  return {
    add: (event, id) => db.prepare('INSERT INTO events VALUES (?, ?)').run(event, id),
    seen: (event) => db.prepare('SELECT job FROM events WHERE event = ? ORDER BY rowid').all(event).map(({ job }) => job),
    close: () => db.close(),
  };
}

function exchange(dir, message) {
  return new Promise((resolve, reject) => {
    const call = request({ socketPath: socketPath(dir), method: 'POST', agent: false }, (response) => {
      if (response.statusCode !== 200) return reject(new Error('Worker refused the command.'));
      json(response).then(resolve, reject);
    });
    call.setTimeout(8000, () => call.destroy());
    call.on('error', () => resolve(undefined));
    call.end(JSON.stringify(message));
  });
}

async function coordinator(dir, hostId, point, phase, cleanup) {
  const evidence = observer(dir);
  const file = join(dir, 'authority.db');
  process.env.SLACK_STATE_DB_PATH = file;
  process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = join(dir, 'keyring.json');
  delete process.env[connectionAccountSecretEnvVar(MCP_SECRET_REF)];
  process.env.TAG_DB_PATH = ':memory:';
  process.env.CHICKPEA_AUTH_DB_PATH = ':memory:';
  delete process.env.CHICKPEA_TENANCY;
  const storage = new FakeObjectStorage(undefined, new DatabaseSync(join(dir, 'installation.db')));
  const installation = hostedInstallation('inst_link', {}, storage);
  const { db, stores, env } = installation;
  const { testRuns } = stores;
  const tasks = [];
  const current = () => testRuns.unerased()[0];
  const crash = (job) => {
    evidence.add('crash', job.submissionId);
    process.kill(process.pid, 'SIGKILL');
  };
  let offline = false;
  const mcp = orders(point, phase, evidence, current);
  const tables = ['native_practice_jobs', 'native_practice_reads', 'native_practice_links'];
  function checkJournal() {
    const snapshot = [current(), ...tables.map((table) => db.all('SELECT * FROM ' + table))];
    assertNoPracticeKey(snapshot);
    assert.ok(!JSON.stringify(snapshot).includes(raw));
  }
  const driver = linkedPracticeDriver(db, {
    route: route(hostId), authorize: practiceAuthorized,
    removed: async (job) => cleanup?.confirmed(job) ?? false,
    waitUntil(work) { tasks.push(work); },
    async creditBack(job) {
      assert.equal(job.fundingId, 'fixture-owner');
      evidence.add('credit', job.submissionId);
    },
    async exchange(message) {
      const { job, command } = message;
      if (offline) return undefined;
      if (phase === 'start' && command.kind === 'result') {
        if (point === 'revoked-redelivery') {
          await revokeRead();
          evidence.add('withdrew', job.submissionId);
          return undefined;
        }
        if (point === 'lost-read') crash(job);
        if (point === 'cancel') {
          offline = true;
          assert.equal((await lifecycle.pass('cancel')).unerased, 1);
          assert.equal(current().failure, 'cancelled');
          crash(job);
        }
      }
      const response = await exchange(dir, message);
      if (phase === 'start' && response?.progress.kind === 'read') {
        if (point === 'parked-read') crash(job);
        await mcp.pending();
      }
      if (phase === 'start' && ['delivered-read', 'worker-loss'].includes(point) &&
          command.kind === 'result' && response) crash(job);
      if (phase === 'start' && ['offline-answer', 'revoked'].includes(point) &&
          command.kind === 'permit' && command.seq === 3 && response) crash(job);
      return response;
    },
  });
  const port = new NativePracticePort(db, testRuns, driver);
  const lifecycle = new TestRunLifecycle({
    stores: () => stores, platformEnv: env, port: async () => port, armAlarm: async (at) => storage.setAlarm(at),
  });
  async function settle() {
    const { testRunId, submissionId } = current();
    await Promise.all(tasks);
    checkJournal();
    assert.equal((await lifecycle.pass()).unerased, point === 'receipts' ? 1 : 0);
    if (point === 'receipts') assert.equal((await lifecycle.pass()).erased, 1);
    const final = testRuns.get(testRunId);
    const failed = cases[point].withheld;
    assert.equal(final.failure, failed ? point === 'cancel' ? 'cancelled' : 'failed' : null);
    assert.equal(final.result?.reply, failed ? undefined : reply);
    if (!failed) assert.deepEqual(final.result.steps, [
      { kind: 'tool', service: 'Orders MCP', tool: MCP_TOOLS.read, outcome: 'ok' },
    ]);
    const replay = await lifecycle.replay({ ...final, practiceId: null });
    assert.equal(replay.status, final.status);
    assert.equal(await lifecycle.replay({ ...final, practiceId: null, actorMembershipId: 'other' }), undefined);
    const usage = stores.usage.getOperation(final.usageOperationId);
    assert.deepEqual(usage.measurements.map((item) => item.billingRunId), [submissionId]);
    assert.equal(usage.operation.status, failed ? point === 'cancel' ? 'interrupted' : 'failed' : 'completed');
    for (const table of tables) {
      assert.equal(db.get('SELECT 1 FROM ' + table), undefined);
    }
    assertNoPracticeKey([final, replay, usage]);
    assert.ok(!JSON.stringify([final, replay]).includes(raw));
    evidence.add(failed ? 'withheld' : 'released', submissionId);
  }

  if (phase === 'start') {
    await withTestRunLane(async (lane) => {
      await mcp.open();
      const question = await privateQuestion(installation, lane, driver.route.model, 'Order 42?');
      assert.equal(question.initialData.runtimePlan.mcpConnections[0].authMode, 'bearer');
      assertNoPracticeKey(question);
      assert.equal((await lifecycle.start(question)).kind, 'admitted');
      assert.equal((await lifecycle.start(question)).kind, 'replayed');
      if (point === 'displaced') {
        await Promise.all(tasks);
        return;
      }
      await settle();
    }, file);
  } else {
    const { instanceId, submissionId } = current();
    const journal = db.get('SELECT * FROM native_practice_jobs');
    assert.equal(journal.submissionId, submissionId);
    assert.equal(journal.generation, 1);
    assert.equal(journal.state, point === 'cancel' ? 'stopping' : 'running');
    checkJournal();
    const foreign = new NativePracticePort(db, testRuns, { ...driver, route: route('other-host') });
    await assert.rejects(foreign.reattach(instanceId, submissionId, 1), /route changed/);
    await mcp.open();
    if (cleanup) {
      await port.recover(instanceId, submissionId);
      assert.equal((await lifecycle.pass()).unerased, 1);
      assert.equal(current().status, 'running');
      cleanup.remove();
      await port.recover(instanceId, submissionId);
    } else {
      assert.equal(await port.reattach(instanceId, submissionId, 1), point !== 'cancel');
    }
    assert.equal(await port.reattach(instanceId, submissionId, 1), false);
    await settle();
  }
  mcp.restore();
  evidence.close();
  storage.database.close();
}

async function exercise(root, binaryMount, point, hostId = randomUUID()) {
  const dir = join(root, point);
  mkdirSync(dir);
  const evidence = observer(dir);
  const { add, seen } = evidence;
  const scenario = cases[point];
  const offlineAnswer = ['offline-answer', 'revoked'].includes(point);
  const release = Promise.withResolvers();
  const exited = Promise.withResolvers();
  const displaced = Promise.withResolvers();
  const attached = Promise.withResolvers();
  const rejected = Promise.withResolvers();
  const dropped = new Set(point === 'receipts' ? ['start', 'permit', 'result', 'answer', 'erase'] :
    point === 'displaced' ? ['attach'] : []);
  let job;
  let host;
  let fault;
  let original;
  const worker = new PracticeWorker(route(hostId), {
    execute(turn, permit) {
      const { submissionId } = job;
      host = codexHost(binaryMount, permit, async (body, n) => {
        add('request', submissionId);
        assert.equal(body.model, 'gpt-5.4');
        if (n === 1) {
          const ids = containers(submissionId);
          assert.equal(ids.length, 2);
          for (const id of ids) {
            const { Config, Mounts } = JSON.parse(docker('inspect', '-f', '{{json .}}', id));
            checkWorkerData([Config, Mounts]);
          }
          checkWorkerData(body);
          add('debit', submissionId);
          return { type: 'function_call', name: NATIVE_READ, id: 'fc_read', call_id: 'call_read',
            arguments: JSON.stringify({ order: '42' }) };
        }
        assert.equal(n, 2);
        assert.ok(JSON.stringify(body.input.find((item) => item.type === 'function_call_output')).includes(raw));
        if (offlineAnswer) await release.promise;
        return { type: 'message', role: 'assistant', phase: 'final_answer', id: 'msg_answer',
          content: [{ type: 'output_text', text: reply }] };
      }, submissionId, { beforeStart(container) {
        add('launch', submissionId);
        add('container', container);
      } });
      return host.execute(turn);
    },
    async stop() {
      const confirmed = stopContainers(job.submissionId);
      if (confirmed) {
        add('exit', job.submissionId);
        exited.resolve();
      }
      return confirmed;
    },
    async erase() { eraseContainers(job.submissionId); },
  });
  const server = createServer(async (incoming, response) => {
    try {
      const message = await json(incoming);
      const { command } = message;
      job ??= message.job;
      assert.equal(message.job.submissionId, job.submissionId);
      assert.equal(message.job.hostId, hostId);
      checkWorkerData(message);
      if (command.kind === 'start') add('start', job.submissionId);
      if (['result', 'attach'].includes(command.kind) && dropped.delete(command.kind)) return response.destroy();
      if (point === 'displaced' && message.job.generation === 1 && command.kind === 'permit' && command.seq === 3) {
        original.kill('SIGSTOP');
        displaced.resolve();
        await attached.promise;
        original.kill('SIGCONT');
        await assert.rejects(worker.receive(message), /Foreign practice command/);
        add('rejected', job.submissionId);
        rejected.resolve();
        return response.writeHead(409).end();
      }
      const result = await worker.receive(message);
      checkWorkerData(result);
      if (command.kind === 'result') add('delivery', job.submissionId);
      if (point === 'displaced' && message.job.generation === 2 && command.kind === 'attach') {
        attached.resolve();
        await rejected.promise;
      }
      const kind = result.progress.kind === 'answer' ? 'answer' : command.kind;
      if (dropped.delete(kind)) return response.destroy();
      response.end(JSON.stringify(result));
    } catch (error) {
      fault ??= error;
      response.writeHead(409).end();
    }
  });
  async function invoke(phase, expectedCrash) {
    const proc = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url),
      '--coordinator', dir, hostId, point, phase], { stdio: 'inherit', timeout: 60_000, killSignal: 'SIGKILL' });
    if (phase === 'start') original = proc;
    const [code, signal] = await once(proc, 'exit');
    if (fault) throw fault;
    assert.deepEqual([code, signal], expectedCrash ? [null, 'SIGKILL'] : [0, null]);
  }
  try {
    server.listen(socketPath(dir));
    await once(server, 'listening');
    const start = invoke('start', !!scenario.crash);
    if (point === 'displaced') {
      await Promise.race([displaced.promise, start.then(() => assert.fail('Coordinator was never displaced.'))]);
      await Promise.all([start, invoke('replace', false)]);
      assert.deepEqual(seen('rejected'), [job.submissionId]);
    } else {
      await start;
    }
    const id = job.submissionId;
    if (scenario.crash) {
      assert.deepEqual(seen('crash'), [id]);
      assert.ok(containers(id).some((container) => docker('inspect', '-f', '{{.State.Running}}', container) === 'true'));
      if (point === 'worker-loss') {
        add('worker-loss', id);
        process.kill(process.pid, 'SIGKILL');
      }
      if (offlineAnswer) {
        release.resolve();
        await Promise.race([exited.promise, new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Worker exit unconfirmed.')), 30_000).unref())]);
        assert.equal((await worker.receive({ job, command: { kind: 'poll' } })).progress.kind, 'answer');
      }
      await invoke('replace', false);
    }
    assert.deepEqual([...dropped], []);
    for (const event of ['start', 'launch', 'debit', 'exit']) assert.deepEqual(seen(event), [id], event);
    assert.deepEqual(seen('rpc'), scenario.rpc);
    const requests = scenario.withheld && point !== 'revoked' ? 1 : 2;
    checkWorkerData(host.requests);
    assert.equal(host.requests.length, requests);
    assert.deepEqual(seen('delivery'), requests === 2 ? [id] : []);
    assert.deepEqual(seen('withdrew'), point === 'revoked-redelivery' ? [id] : []);
    assert.deepEqual(seen('read'), Array(scenario.reads ?? 1).fill(id));
    assert.deepEqual(seen('request'), Array(requests).fill(id));
    assert.deepEqual(seen('credit'), scenario.withheld && point !== 'cancel' ? [id] : []);
    assert.deepEqual(seen(scenario.withheld ? 'withheld' : 'released'), [id]);
    assert.deepEqual(containers(id), []);
    console.log('PASS', point, seen('released').length ? 'released' : 'withheld', seen('rpc').join(' '),
      { launches: seen('launch').length, requests, reads: seen('read').length, debits: seen('debit').length,
        credits: seen('credit').length });
  } finally {
    attached.resolve();
    rejected.resolve();
    server.close();
    release.resolve();
    for (const id of seen('launch')) if (stopContainers(id)) eraseContainers(id);
    evidence.close();
  }
}

async function loseWorker(root, mount) {
  const hostId = randomUUID();
  const dir = join(root, 'worker-loss');
  const engine = docker('info', '--format', '{{.ID}}');
  const proc = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url),
    '--worker-loss', root, mount, hostId], { stdio: 'inherit', timeout: 60_000, killSignal: 'SIGKILL' });
  const exited = await once(proc, 'exit');
  assert.deepEqual(exited, [null, 'SIGKILL']);
  const { seen, close } = observer(dir);
  const [id] = seen('launch');
  try {
    assert.deepEqual(seen('worker-loss'), [id]);
    assert.deepEqual(seen('crash'), [id]);
    assert.ok(containers(id).includes(seen('container')[0]));
    let removed = false;
    await coordinator(dir, hostId, 'worker-loss', 'replace', {
      confirmed: (job) => removed && job.hostId === hostId && job.submissionId === id,
      remove() {
        assert.equal(docker('info', '--format', '{{.ID}}'), engine);
        assert.ok(stopContainers(id));
        eraseContainers(id);
        assert.deepEqual(containers(id), []);
        removed = true;
      },
    });
    for (const event of ['launch', 'request', 'read', 'debit', 'credit', 'withheld']) {
      assert.deepEqual(seen(event), [id], event);
    }
    assert.deepEqual(seen('rpc'), cases['worker-loss'].rpc);
    console.log('PASS worker-loss withheld after supervisor cleanup', { launches: 1, requests: 1, reads: 1, debits: 1, credits: 1 });
  } finally {
    if (id && stopContainers(id)) eraseContainers(id);
    close();
  }
}

if (process.argv[2] === '--worker-loss') {
  await exercise(process.argv[3], process.argv[4], 'worker-loss', process.argv[5]);
} else if (process.argv[2] === '--coordinator') {
  await coordinator(...process.argv.slice(3));
} else {
  const root = mkdtempSync(join(tmpdir(), 'cp-link-'));
  try {
    const mount = prepareCodex(root, process.argv[2]);
    for (const point of Object.keys(cases)) if (point !== 'worker-loss') await exercise(root, mount, point);
    await loseWorker(root, mount);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
