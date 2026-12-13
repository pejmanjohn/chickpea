// npm run verify:host -- --shared -- node --import tsx scripts/probe-coding-workers.mjs [pinned-linux-x64.tgz]
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { init, sandboxFromDriver, useModel, useSandbox, useTool } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { codingWorkerInstanceId } from '../src/sandbox/coding-worker-binding.ts';
import { putStoredCodingTask, readStoredCodingTasks, settleStoredCodingTask } from '../src/sandbox/coding-task-record.ts';
import { stopCodingTasks } from '../src/sandbox/coding-task-stop.ts';
import { createNativeCodingWorker } from '../src/sandbox/native-coding-worker.ts';
import { startCodexTurn } from '../src/sandbox/native/codex.ts';
import {
  createProgressRelay, createWorkspaceTaskResumeTool, createWorkspaceTaskSteerTool,
  createWorkspaceTaskTool, emptyWorkspaceTaskResponseState,
} from '../src/sandbox/workspace-task.ts';

const commands = ['node add.test.cjs', "echo 'module.exports = (a, b) => a + b;' > add.cjs && node add.test.cjs"];
const root = mkdtempSync(join(tmpdir(), 'chickpea-workers-'));
const image = readFileSync('Dockerfile', 'utf8').match(/^FROM docker.io\/(cloudflare\/sandbox):[\d.]+(@sha256:[a-f0-9]+)/m);
const fixture = join(root, 'fixture');
const binary = 'package/vendor/x86_64-unknown-linux-musl/bin';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000 }).trim();

function prepare() {
  const archive = process.argv[2] ? resolve(process.argv[2]) : join(root, execFileSync('npm', [
    'pack', '--ignore-scripts', '--silent', '@openai/codex@0.177.1-linux-x64',
  ], { cwd: root, encoding: 'utf8' }).trim());
  assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'),
    '26b4b7fdce1219ec28debee321fa1472d18272c08a2ca1c8d041f81dd9c23eb1');
  execFileSync('tar', ['-xzf', archive, '-C', root, binary + '/codex']);
  mkdirSync(fixture);
  writeFileSync(join(fixture, 'commands.json'), JSON.stringify(commands));
  copyFileSync(new URL('./fixtures/coding-workers/responses.mjs', import.meta.url), join(fixture, 'responses.mjs'));
}

async function inSandbox(scenario, run) {
  const base = ['run', '--platform', 'linux/amd64', '--pull', 'never',
    '--memory=1600m', '--cpus=2', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--read-only', '--user', '1000:1000', '--tmpfs', '/tmp:rw,mode=1777', '--entrypoint', 'node'];
  const id = docker(...base, '--detach', '--network', 'none', '--volume', '/workspace',
    '--workdir', '/workspace', '-e', 'HOME=/tmp/home', '-e', 'CODEX_HOME=/tmp/home/.codex',
    '--mount', 'type=bind,source=' + join(root, binary) + ',target=/codex,readonly',
    image[1] + image[2], '-e', 'setTimeout(() => {}, 120000)');
  const exec = (...args) => docker('exec', id, ...args);
  const inspect = (...args) => docker(...base, '--rm', '--network', 'none', '--volumes-from', id + ':ro',
    '--workdir', '/workspace', image[1] + image[2], ...args);
  const exited = () => docker('inspect', '-f', '{{.State.Status}}', id) === 'exited';
  let server;
  const provider = (...args) => docker('exec', server, ...args);
  const waitFor = (name, target = provider) => target('sh', '-c',
    'for i in $(seq 1 100); do test -e "$1" && exit 0; sleep .1; done; exit 1', 'wait', '/tmp/' + name);
  try {
    assert.equal(docker('inspect', '-f', '{{.HostConfig.NetworkMode}}', id), 'none');
    docker('exec', '-u', '0', id, 'chmod', '777', '/workspace');
    exec('mkdir', '-p', '/tmp/home/.codex');
    exec('node', '-e', `
      const fs = require('node:fs');
      fs.writeFileSync('add.cjs', 'module.exports = (a, b) => a - b;\\n');
      fs.writeFileSync('add.test.cjs', "require('node:assert/strict').equal(require('./add.cjs')(4, 3), 7); console.log('addition passed');\\n");
    `);
    assert.equal(exec('node', '-p', "require('./add.cjs')(4,3)"), '1');
    if (scenario !== 'pi') {
      // Share loopback only. The worker cannot edit the simulated provider's meter.
      server = docker(...base, '--detach', '--network', 'container:' + id,
        '--mount', 'type=bind,source=' + fixture + ',target=/fixture,readonly',
        image[1] + image[2], '/fixture/responses.mjs', scenario);
      waitFor('ready');
      exec('test', '!', '-e', '/tmp/ready');
    }
    await run({ id, exec, provider, waitFor, inspect, exited });
    console.log('PASS', scenario);
  } catch (error) {
    if (server) console.error(docker('logs', server));
    throw error;
  } finally {
    docker('rm', '-f', '-v', ...(server ? [server] : []), id);
  }
}

const binding = {
  schemaVersion: 2, agentId: 'fixture', installation: { version: 1, installationId: 'inst_fixture' },
  workspaceId: 'sandbox_' + 'a'.repeat(40), repositories: [],
  codingModel: { model: 'openai/gpt-5.4', runtimeModel: 'openai/gpt-5.4', effort: 'medium' },
};

function appServer(container, input) {
  // Only the disposable, offline Docker fixture supplies the filesystem sandbox.
  const settings = [
    'model_provider="fixture"', 'model_providers.fixture.name="Fixture"',
    'model_providers.fixture.base_url="http://127.0.0.1:4317/v1"', 'model_providers.fixture.wire_api="responses"',
    'model_providers.fixture.requires_openai_auth=false', 'model_providers.fixture.supports_websockets=false',
    'analytics.enabled=false', 'approval_policy="never"', 'sandbox_mode="danger-full-access"',
  ];
  const process = spawn('docker', ['exec', '-i', container.id, '/codex/codex', 'app-server', '--listen', 'stdio://',
    ...settings.flatMap((setting) => ['-c', setting])]);
  return startCodexTurn(process, '/workspace', input);
}

function setup(container, selected) {
  const storage = new Map();
  const db = { get: async (key) => storage.get(key), put: async (key, value) => storage.set(key, structuredClone(value)) };
  const taskRecords = {
    put: (turn, record) => putStoredCodingTask(db, turn, record, Date.now()),
    list: (turn) => readStoredCodingTasks(db, turn),
    settle: (turn, key) => settleStoredCodingTask(db, turn, key, Date.now()),
  };
  const jobs = new Set();
  const reported = [];
  const driver = createNativeCodingWorker({
    authorize: async (target, turn) => target === binding && turn === 'turn',
    reserve: async (id) => {
      try {
        const name = createHash('sha256').update(container.id + id).digest('hex');
        writeFileSync(join(root, name), '', { flag: 'wx' });
      } catch (error) {
        if (error.code === 'EEXIST') return false;
        throw error;
      }
      jobs.add(id);
      return true;
    },
    async launch(input) {
      const run = await appServer(container, input);
      void run.outcome.then((result) => reported.push(result.reportedUsage));
      return run;
    },
    async endExecution() {
      if (!container.exited()) docker('kill', container.id);
      return container.exited();
    },
    async measuredUsage() {
      const ledger = JSON.parse(container.provider('cat', '/tmp/ledger'));
      assert.equal(new Set(ledger.map(({ id }) => id)).size, ledger.length);
      if (ledger.length !== Number(container.provider('cat', '/tmp/count'))) return undefined;
      const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
      for (const { usage } of ledger) {
        const cached = usage.input_tokens_details.cached_tokens;
        totals.input += usage.input_tokens - cached;
        totals.cacheRead += cached;
        totals.output += usage.output_tokens;
        totals.totalTokens += usage.total_tokens;
      }
      return totals;
    },
  });
  const statuses = [];
  const usage = [];
  const state = emptyWorkspaceTaskResponseState();
  const pi = (id) => init(PiWorker, { id });
  const options = {
    resolve: async () => ({
      id: binding.workspaceId, name: 'main', takeRestoreFailure: () => undefined,
      sandbox: async () => ({ exists: async () => container.exec('test', '-d', '/workspace') }),
      activatable: async () => ({ getTurnId: async () => 'turn' }),
    }),
    binding: () => binding, instanceId: codingWorkerInstanceId,
    client: {
      handle: (id) => pi(id),
      observe: ({ instanceId, receipt, onProgress, signal }) =>
        pi(instanceId).read(receipt, { signal, onEvent: createProgressRelay(receipt.submissionId, onProgress) }),
      settled: async () => false,
    },
    native: { select: () => selected, drivers: new Map([['codex', driver]]) },
    taskRecords, responseState: () => state, taskTimeoutMs: 30_000,
    publishProgress: (status) => statuses.push(status.text),
    onWorkerUsage: (record) => usage.push(record),
  };
  return { options, statuses, usage, jobs, reported };
}

const conversation = randomUUID();
const faux = fauxProvider({ models: [{ id: 'probe' }], tokensPerSecond: 100_000 });
let active;
function Coordinator() {
  useModel('faux/probe');
  useTool(createWorkspaceTaskTool(active.options));
  return 'Delegate the task and report the result.';
}
function PiWorker() {
  useModel('faux/probe');
  useSandbox({
    async createSandbox() {
      return sandboxFromDriver({
        async exists(path) {
          return spawnSync('docker', ['exec', active.id, 'test', '-e', path]).status === 0;
        },
        async exec(command) {
          const { status, stdout, stderr } = spawnSync('docker', ['exec', active.id, 'bash', '-c', command],
            { timeout: 10_000, encoding: 'utf8' });
          return { exitCode: status ?? 1, stdout, stderr };
        },
      }, '/workspace');
    },
  });
  return 'Fix the failing test in the workspace.';
}

const call = (name, input) => fauxAssistantMessage([fauxToolCall(name, input)], { stopReason: 'toolUse' });

async function paired(container, selected) {
  active = { ...setup(container, selected), id: container.id };
  const answers = [];
  const check = (next) => (context) => {
    answers.push(JSON.stringify(context.messages.at(-1)));
    return next;
  };
  faux.setResponses([
    call('workspace_task', { task: 'Fix addition.' }),
    ...(!selected ? [call('bash', { command: commands[0] }), check(call('bash', { command: commands[1] })),
      check(fauxAssistantMessage('Addition fixed.'))] : []),
    check(fauxAssistantMessage('Verified.')),
  ]);
  const coordinator = init(Coordinator, { id: conversation });
  const receipt = await coordinator.dispatch('Please fix the test. coordinator-only');
  const reply = await coordinator.read(receipt, { signal: AbortSignal.timeout(45_000) });
  assert.equal(reply.text, 'Verified.');
  assert.match(answers.at(-1), /Addition fixed/);
  if (!selected) {
    assert.match(answers[0], /ERR_ASSERTION/);
    assert.match(answers[1], /addition passed/);
  }
  assert.match(container.inspect('add.test.cjs'), /addition passed/);
  assert.equal(container.inspect('-p', "require('./add.cjs')(-8,3)"), '-5');
  assert.deepEqual(await active.options.taskRecords.list('turn'), []);
  assert.equal(active.jobs.size, selected ? 1 : 0);
  assert.ok(active.statuses.length > 0);
  assert.equal(active.usage.length, 1);
  assert.equal(active.usage[0].status, 'completed');
  if (selected) {
    assert.equal(container.provider('cat', '/tmp/count'), '3');
    assert.deepEqual(active.usage[0].usage, { input: 96, output: 15, cacheRead: 30, cacheWrite: 0, totalTokens: 141 });
  }
}

async function fault(container, scenario) {
  const { options, jobs, usage, reported } = setup(container, 'codex');
  const tools = async (factory, id, data) => {
    const { output } = await factory(options).run({
      toolCallId: id, data, step: { do: (_, operation) => operation() },
    });
    return output;
  };
  const startTask = () => tools(createWorkspaceTaskTool, 'task', { task: 'Fix addition.' });
  const resume = () => tools(createWorkspaceTaskResumeTool, 'resume', {});
  const records = options.taskRecords;
  const stop = () => stopCodingTasks({
    listTasks: () => records.list('turn'),
    settleTask: (key) => records.settle('turn', key),
    workers: { abort: () => assert.fail('wrong executor') }, native: options.native.drivers,
  }, { settlementWaitMs: 5_000 });
  if (scenario === 'retry' || scenario === 'rejected') {
    const answer = await startTask();
    if (scenario === 'retry') {
      assert.equal(answer.reply, 'Addition fixed.');
      assert.equal(container.provider('cat', '/tmp/count'), '4');
      assert.equal(usage[0].status, 'completed');
      assert.match(container.inspect('add.test.cjs'), /addition passed/);
    } else {
      assert.equal(answer.reason, 'worker_failed');
      assert.equal(usage[0].status, 'failed');
    }
    assert.equal(usage[0].usage, undefined);
    assert.equal(jobs.size, 1);
    assert.deepEqual(await records.list('turn'), []);
    return;
  }
  options.pendingMessages = async () => true;
  if (scenario === 'stop') {
    const put = records.put;
    records.put = async (turn, task) => {
      if (task.state === 'accepted') throw new Error('lost acknowledgment');
      return put(turn, task);
    };
  }
  assert.equal((await startTask()).running, true);
  container.waitFor('count');
  assert.equal(jobs.size, 1);
  const state = emptyWorkspaceTaskResponseState();
  options.responseState = () => state;
  options.native.select = () => undefined;
  options.pendingMessages = async () => false;
  if (scenario === 'steer') {
    const answer = await tools(createWorkspaceTaskSteerTool, 'steer', { guidance: 'Keep the export unchanged.' });
    assert.equal(answer.sent, true);
    container.provider('touch', '/tmp/release');
    assert.equal((await resume()).reply, 'Addition fixed.');
    assert.equal(container.provider('cat', '/tmp/guided'), 'yes');
    const calls = Number(container.provider('cat', '/tmp/count'));
    assert.ok(calls === 3 || calls === 4);
    assert.equal(usage[0].usage.totalTokens, calls * 47);
    console.log('Steering usage in tokens', { reported: reported[0].totalTokens, measured: usage[0].usage.totalTokens });
    assert.equal(jobs.size, 1);
    assert.deepEqual(await records.list('turn'), []);
  } else if (scenario === 'busy-stop') {
    container.waitFor('in-command', container.exec);
    const pid = container.exec('cat', '/tmp/in-command');
    assert.match(pid, /^\d+$/);
    container.exec('test', '-d', '/proc/' + pid);
    const report = await stop();
    assert.equal(report.tasks[0].outcome, 'stopped');
    assert.ok(container.exited(), 'a live shell must not outlast a confirmed Stop');
    assert.equal(container.inspect('-p', "require('node:fs').existsSync('late-write')"), 'false');
    assert.deepEqual(await records.list('turn'), []);
  } else if (scenario === 'stop') {
    assert.equal((await records.list('turn'))[0].state, 'dispatch_pending');
    const report = await stop();
    assert.equal(report.tasks[0].outcome, 'stopped');
    assert.equal(report.allSettled, true);
    assert.deepEqual(await records.list('turn'), []);
    assert.equal((await resume()).reason, 'no_task');
    assert.equal(container.inspect('-p', "require('./add.cjs')(4,3)"), '1');
  } else {
    const [record] = await records.list('turn');
    const fresh = setup(container, 'codex');
    const driver = fresh.options.native.drivers.get('codex');
    await assert.rejects(driver.client.handle(record.instanceId).dispatch({
      message: 'Fix addition.', idempotencyKey: record.taskKey, initialData: binding,
    }), /earlier native task/);
    assert.equal(fresh.jobs.size, 0);
    docker('kill', container.id);
    await assert.rejects(resume(), /settlement unknown/);
    assert.equal((await stop()).allSettled, false);
    assert.equal((await records.list('turn'))[0].state, 'accepted');
    assert.deepEqual(usage, []);
    assert.equal(jobs.size, 1);
  }
}

try {
  prepare();
  const runtime = await start({
    agents: [{ agent: Coordinator, name: 'Coordinator' }, { agent: PiWorker, name: 'PiWorker' }],
    providers: [faux.provider],
  });
  try {
    await inSandbox('pi', (container) => paired(container, undefined));
    await inSandbox('normal', (container) => paired(container, 'codex'));
    for (const scenario of ['steer', 'stop', 'busy-stop', 'container-loss', 'retry', 'rejected']) {
      await inSandbox(scenario, (container) => fault(container, scenario));
    }
  } finally {
    await runtime.stop();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
