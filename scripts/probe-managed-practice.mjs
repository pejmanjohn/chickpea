import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';

import { scopedObjectName } from '../src/config/installation-scope.ts';
import { MCP_TOOLS, MCP_URL } from '../tests/helpers/test-run-lane.ts';
import { docker, prepareCodex } from './fixtures/coding-workers/offline-codex.mjs';
import { engine, shipping } from './fixtures/coding-workers/outbound-practice.mjs';
import { containers } from './fixtures/coding-workers/private-codex.mjs';
import { raw } from './fixtures/coding-workers/private-orders.mjs';

const cases = {
  'lost-read': { attempts: 1, permits: [1], statuses: [200], restart: true },
  restart: { attempts: 2, permits: [1, 3], statuses: [200, 200], restart: true, answered: true },
  baseline: { attempts: 2, permits: [1, 3], statuses: [200, 200], answered: true },
  retry: { attempts: 3, permits: [1, 3, 4], statuses: [200, 503, 200], answered: true },
  refused: { attempts: 2, permits: [1, 3], statuses: [200, 403] },
  revoked: { attempts: 3, permits: [1, 3], statuses: [200, 503] },
  loss: { attempts: 2, permits: [1, 3], statuses: [200] },
};

async function until(check, description) {
  const end = Date.now() + 35_000;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await pause(100);
  }
  throw new Error('Timed out waiting for ' + description);
}

function watchContainers(submissionId) {
  const created = [];
  const destroyed = [];
  const events = spawn('docker', ['events', '--since', '5s', '--filter', 'type=container',
    '--filter', 'label=chickpea.private-turn=' + submissionId, '--format', '{{.Action}} {{.Actor.ID}}']);
  const closed = once(events, 'close');
  createInterface({ input: events.stdout }).on('line', (line) => {
    const [action, id] = line.split(' ');
    if (action === 'create') created.push(id);
    if (action === 'destroy') destroyed.push(id);
  });
  return {
    created,
    async confirmRemoval() {
      await until(() => destroyed.length === 2, 'two Docker destroy events');
      assert.equal(created.length, 2);
      assert.deepEqual(destroyed.toSorted(), created.toSorted());
      for (const id of created) {
        const result = spawnSync('docker', ['container', 'inspect', id], { encoding: 'utf8', timeout: 5000 });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /No such (object|container)/i);
      }
      assert.deepEqual(containers(submissionId), []);
    },
    async close() {
      events.kill();
      await closed;
      const left = containers(submissionId);
      if (left.length) docker('rm', '-fv', ...left);
    },
  };
}

function service(mount, scenario) {
  const child = fork(new URL('./fixtures/coding-workers/managed-practice.mjs', import.meta.url), [mount, scenario], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DO_NOT_TRACK: '1' },
  });
  const exited = once(child, 'exit');
  const pending = new Map();
  const commands = [];
  const events = [];
  const debits = [];
  const credits = [];
  const rpc = [];
  const checks = [];
  const errors = [];
  const capture = (handler) => async (request) => {
    try {
      return await handler(request);
    } catch (error) {
      errors.push(error);
      return new Response(null, { status: 500 });
    }
  };
  let parked = false;
  const resume = Promise.withResolvers();
  let job;
  let ledger;
  let removed = false;
  child.on('message', ({ id, reply, event, value }) => {
    if (event) events.push({ event, value });
    else pending.get(id)?.(reply);
  });
  child.on('exit', () => {
    for (const finish of pending.values()) finish(undefined);
  });
  const worker = async (request) => {
    const message = await request.json();
    const { command } = message;
    if (!job) {
      assert.equal(command.kind, 'start');
      job = message.job;
      ledger = watchContainers(job.submissionId);
    }
    if (command.kind === 'attach') {
      assert.ok(cases[scenario].restart);
      assert.deepEqual(message.job, { ...job, generation: 2 });
      job = message.job;
    }
    assert.deepEqual(message.job, job);
    if (command.kind === 'permit' && command.seq === 1) debits.push(job.submissionId);
    const id = commands.push(command);
    const reply = child.connected && await new Promise((resolve) => {
      const timer = setTimeout(() => finish(undefined), 6000);
      function finish(value) {
        clearTimeout(timer);
        pending.delete(id);
        resolve(value);
      }
      pending.set(id, finish);
      child.send({ id, message }, (error) => { if (error) finish(undefined); });
    });
    const gate = scenario === 'revoked' ? 3 : scenario === 'restart' ? 2 : 0;
    if (!parked && gate && reply?.progress.kind === 'model' && seen('attempt').length === gate) {
      parked = true;
      await resume.promise;
    }
    return reply ? Response.json(reply) : new Response(null, { status: 503 });
  };
  const observer = async (request) => {
    const body = await request.json();
    if (new URL(request.url).pathname === '/credit') {
      assert.deepEqual(debits, [body.submissionId]);
      credits.push(body);
      return Response.json(true);
    }
    assert.equal(new URL(request.url).pathname, '/removed');
    assert.deepEqual(body, job);
    checks.push(removed);
    return Response.json(removed);
  };
  const orders = async (request) => {
    assert.equal(request.url, MCP_URL);
    assert.equal(request.method, 'POST');
    const { id, method, params } = await request.json();
    rpc.push(method);
    const reply = (result) => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'orders', version: '1' } });
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method === 'tools/list') return reply({ tools: Object.values(MCP_TOOLS).map((name) => ({
      name, inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] },
    })) });
    assert.equal(method, 'tools/call');
    assert.equal(params.name, MCP_TOOLS.read);
    assert.deepEqual(params.arguments, { order: '42' });
    if (scenario === 'lost-read') {
      parked = true;
      await resume.promise;
    }
    return reply({ content: [{ type: 'text', text: raw }] });
  };
  const seen = (kind) => events.filter(({ event }) => event === kind).map(({ value }) => value);
  return {
    worker: capture(worker), observer: capture(observer), orders: capture(orders),
    commands, debits, credits, rpc, checks, seen,
    assertHealthy() { if (errors.length) throw errors[0]; },
    async whileParked(action) {
      await until(() => parked, 'a pending read or model permit');
      await action();
      resume.resolve();
    },
    get job() { return job; },
    get ledger() { return ledger; },
    async loseWorker() {
      child.kill('SIGKILL');
      assert.deepEqual(await exited, [null, 'SIGKILL']);
      const previous = checks.length;
      docker('kill', ...ledger.created);
      await until(() => checks.slice(previous).includes(false), 'the coordinator to check for removal');
    },
    async remove() {
      docker('rm', '-v', ...ledger.created);
      await ledger.confirmRemoval();
      removed = true;
    },
    async close() {
      resume.resolve();
      if (child.connected) child.kill();
      await exited;
      await ledger?.close();
    },
  };
}

const result = await build({
  entryPoints: ['tests/fixtures/test-run/managed-worker.ts'],
  bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2024',
  conditions: ['workerd', 'worker', 'browser'], external: ['cloudflare:*', 'node:*'],
  alias: Object.fromEntries(builtinModules.filter((name) => !name.startsWith('node:')).map((name) => [name, 'node:' + name])),
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("/worker.mjs");' },
});
let current;
const mf = new Miniflare(convertV4MiniflareOptions({
  name: 'managed-practice', cf: false,
  modules: true, script: result.outputFiles[0].text,
  compatibilityDate: readFileSync('wrangler.jsonc', 'utf8').match(/"compatibility_date"\s*:\s*"([^"]+)"/)[1],
  compatibilityFlags: ['nodejs_compat'],
  bindings: { CHICKPEA_TENANCY: 'installation' },
  durableObjects: {
    STATE: { className: 'ManagedPractice', useSQLite: true },
    TAG_STATE: { className: 'AccountsWithoutAlarms', useSQLite: true },
  },
  serviceBindings: { WORKER: (request) => current.worker(request), OBSERVER: (request) => current.observer(request) },
  outboundService: (request) => current.orders(request),
}));

async function exercise(state, scenario, service) {
  const installationId = 'inst_' + scenario;
  const name = scopedObjectName({ installationId }, 'managed');
  let question;
  const call = async (path) => {
    const store = state.get(state.idFromName(name));
    const response = await store.fetch('https://practice.invalid/' + path + '?id=' + (question?.run.testRunId ?? ''),
      path === 'start' ? { method: 'POST', body: JSON.stringify(question) } : {});
    const body = await response.text();
    assert.ok(response.ok, body);
    return JSON.parse(body);
  };
  const setup = await call('setup');
  assert.equal(setup.runtime, 'Cloudflare-Workers');
  assert.equal(setup.installationId, installationId);
  question = setup.question;
  const admitted = await call('start');
  assert.equal(admitted.kind, 'admitted');
  const expected = cases[scenario];
  const { seen, commands, credits, rpc } = service;
  const sent = (kind) => commands.filter((command) => command.kind === kind);
  if (scenario === 'revoked') {
    await service.whileParked(async () => assert.equal(await call('disable'), false));
  }
  if (expected.restart) {
    await service.whileParked(async () => {
      assert.equal((await call('status')).reads.length, 1);
      await assert.rejects(call('restart'), /Restart managed coordinator/);
      await call('status');
      await until(() => sent('attach').length, 'a replacement coordinator');
    });
  }
  if (scenario === 'loss') {
    await until(() => seen('followUp').length && service.ledger.created.length === 2, 'read output at the provider');
    const { job, ledger } = service;
    const live = await call('status');
    assert.equal(live.status, 'running');
    assert.deepEqual(live.routes, [{ kind: 'managed', ...engine, hostId: job.hostId }]);
    assert.deepEqual(live.jobs, [{ state: 'running', submissionId: job.submissionId, expiresAt: job.expiresAt }]);
    assert.equal(live.reads.length, 1);
    assert.equal(sent('result').length, 1);
    assert.equal(sent('permit').length, 2);
    for (const id of ledger.created) assert.equal(docker('inspect', '-f', '{{.State.Running}}', id), 'true');
    await service.loseWorker();
    const held = await call('pass');
    assert.equal(held.status, 'running');
    assert.equal(held.erasedAt, null);
    assert.deepEqual(held.jobs, live.jobs);
    assert.deepEqual(credits, []);
    await service.remove();
  }
  const finished = await until(async () => {
    service.assertHealthy();
    const snapshot = await call(scenario === 'baseline' ? 'status' : 'pass');
    return snapshot.erasedAt && snapshot;
  }, 'managed settlement');
  const replay = await call('start');
  assert.equal(replay.kind, 'replayed');
  assert.equal(replay.run.runToken, admitted.run.runToken);
  assert.deepEqual(replay.run.result, finished.result);
  assert.deepEqual(await call('pass'), finished);
  const { job } = service;
  const { answered = false } = expected;
  assert.equal(finished.instanceId, job.instanceId);
  assert.equal(finished.submissionId, job.submissionId);
  assert.ok(finished.erasedAt < job.expiresAt);
  assert.equal(finished.status, answered ? 'answered' : 'failed');
  assert.equal(finished.failure, answered ? null : 'failed');
  assert.equal(finished.result?.reply, answered ? shipping : undefined);
  if (answered) {
    assert.deepEqual(finished.result.read, ['Orders MCP']);
    assert.deepEqual(finished.result.steps, [{ kind: 'tool', service: 'Orders MCP', tool: MCP_TOOLS.read, outcome: 'ok' }]);
  }
  assert.equal(finished.denied, scenario === 'revoked');
  assert.ok(!JSON.stringify(finished).includes(raw));
  assert.deepEqual(service.debits, [job.submissionId]);
  assert.deepEqual(credits, answered ? [] : [{ submissionId: job.submissionId, reason: 'evicted' }]);
  assert.equal(finished.result?.creditedBack ?? false, !answered);
  for (const key of ['routes', 'jobs', 'links', 'reads', 'paired']) assert.deepEqual(finished[key], []);
  const discovery = ['initialize', 'notifications/initialized', 'tools/list'];
  assert.deepEqual(rpc, [...discovery, 'tools/call', ...(expected.restart ? discovery : [])]);
  assert.equal(sent('attach').length, expected.restart ? 1 : 0);
  assert.equal(sent('start').length, 1);
  assert.equal(sent('result').length, scenario === 'lost-read' ? 0 : 1);
  assert.equal(seen('launch').length, 1);
  const statuses = seen('receipt').map(({ status }) => status);
  const permits = sent('permit').map(({ seq }) => seq);
  const attempts = seen('attempt');
  const tokens = seen('receipt').reduce((sum, receipt) => sum + (receipt.totalTokens ?? 0), 0);
  const codex = seen('usage').at(-1)?.totalTokens;
  assert.deepEqual(attempts, Array.from({ length: expected.attempts }, (_, index) => index + 1));
  assert.deepEqual(permits, expected.permits);
  assert.equal(seen('request').length, permits.length);
  assert.deepEqual(statuses, expected.statuses);
  assert.equal(seen('followUp').length, permits.length - 1);
  assert.equal(new Set(seen('followUp')).size, scenario === 'lost-read' ? 0 : 1);
  assert.equal(tokens, answered ? 48 : 24);
  if (scenario === 'lost-read') assert.deepEqual(seen('usage'), []);
  else assert.equal(codex, tokens);
  assert.equal(finished.measurements.length, 1);
  const [usage] = finished.measurements;
  assert.equal(usage.billingRunId, job.submissionId);
  assert.equal(usage.operationStatus, answered ? 'completed' : 'failed');
  assert.equal(usage.usageCompleteness, 'not_reported');
  assert.equal(usage.totalTokens, null);
  if (scenario === 'loss') assert.ok(service.checks.includes(true));
  else await service.ledger.confirmRemoval();
  service.assertHealthy();
  console.log('PASS', scenario, JSON.stringify({
    launches: seen('launch').length, reads: rpc.filter((method) => method === 'tools/call').length, attempts: attempts.length,
    permits: permits.length, statuses, tokens, codex: codex ?? null, ledger: usage.usageCompleteness,
    debits: service.debits.length, credits: credits.length,
    status: finished.status, containersRemoved: service.ledger.created.length,
  }));
}

const root = mkdtempSync('/tmp/chickpea-managed-');
try {
  const state = await mf.getDurableObjectNamespace('STATE');
  const mount = prepareCodex(root, process.argv[2]);
  for (const scenario of Object.keys(cases)) {
    current = service(mount, scenario);
    try { await exercise(state, scenario, current); } finally { await current.close(); }
  }
} finally {
  await mf.dispose();
  rmSync(root, { recursive: true, force: true });
}
