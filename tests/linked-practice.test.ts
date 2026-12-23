import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PracticeWorker, type LinkRequest } from '../src/sandbox/native/practice-worker.ts';
import { linkedPracticeDriver } from '../src/state/linked-practice-driver.ts';
import { NativePracticePort } from '../src/state/native-practice-port.ts';
import { TestRunLifecycle } from '../src/state/test-run-lifecycle.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { NATIVE_READ, practiceAuthorized, privateQuestion } from './helpers/private-practice.ts';
import { installStubMcpServer } from './helpers/stub-mcp-server.ts';
import { MCP_TOOLS, MCP_URL, withTestRunLane } from './helpers/test-run-lane.ts';

const route = { hostId: 'desktop-a', harness: 'codex', model: 'openai/gpt-5.4', fundingId: 'fixture' };

async function fixture(run: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>, output = 'stub answer') {
  const mcp = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS), {
    inputSchema: { type: 'object', properties: {} }, answer: () => output,
  });
  try {
    await withTestRunLane(async (lane) => run(await setup(lane)));
    assert.deepEqual(mcp.calls, [MCP_TOOLS.read]);
  } finally {
    mcp.restore();
  }
}

async function setup(lane: Parameters<typeof privateQuestion>[1]) {
  const installation = hostedInstallation('inst_link');
  const { db, env, stores } = installation;
  const request = await privateQuestion(installation, lane, route.model, 'Order 42?');
  const row = () => stores.testRuns.get(request.run.testRunId)!;
  const events: string[] = [];
  const worker = new PracticeWorker(route, {
    async execute(turn, permit) {
      events.push('launch');
      if (await permit()) events.push('first');
      assert.equal(turn.reads[0]!.name, NATIVE_READ);
      assert.equal(await turn.reads[0]!.call({}), 'stub answer');
      if (await permit()) events.push('second');
      return 'Tuesday';
    },
    async stop() { events.push('exit'); return true; },
    async erase() { events.push('erase'); },
  });

  const deliver = async (message: LinkRequest) => {
    if (message.command.kind === 'start') {
      assert.equal(message.command.turn.exactReadHistory, undefined);
      assert.equal(db.get('SELECT readHistory FROM native_practice_jobs')?.readHistory, null);
    }
    const wire = JSON.stringify(message);
    for (const field of [MCP_URL, 'runtimePlan', 'actorMembershipId', 'memoryBlock', 'planJson', 'digest']) {
      assert.ok(!wire.includes(field));
    }
    return worker.receive(JSON.parse(wire));
  };
  function open(exchange: (message: LinkRequest) => Promise<unknown> = deliver, hostId = route.hostId,
    removed: (job: LinkRequest['job']) => Promise<boolean> = async () => false) {
    const tasks: Promise<void>[] = [];
    const driver = linkedPracticeDriver(db, {
      route: { ...route, hostId }, exchange, removed, authorize: practiceAuthorized,
      async creditBack(job) { events.push('refund-' + job.submissionId); },
      waitUntil(work) { tasks.push(work); },
    });
    const port = new NativePracticePort(db, stores.testRuns, driver);
    const lifecycle = new TestRunLifecycle({
      stores: () => stores, port: async () => port, armAlarm: async () => {}, platformEnv: env,
    });
    return { port, lifecycle, tasks };
  }
  return { open, row, events, db, request, deliver };
}

test('lost launch, permit, read and erase receipts converge without duplicate effects', () =>
  fixture(async ({ open, deliver, row, request, events, db }) => {
    const lost = new Set(['start', 'permit', 'result', 'erase']);
    const { lifecycle, tasks } = open(async (message) => {
      if (message.command.kind === 'stop') return undefined;
      if (message.command.kind === 'result' && lost.delete('result')) return undefined;
      const response = await deliver(message);
      return lost.delete(message.command.kind) ? undefined : response;
    });
    await lifecycle.start(request);
    await Promise.all(tasks);
    assert.equal((await lifecycle.pass()).unerased, 1);
    assert.equal(row().result?.reply, 'Tuesday');
    assert.equal((await open().lifecycle.pass()).erased, 1);
    assert.deepEqual([...lost], []);
    assert.deepEqual(events, ['launch', 'first', 'second', 'exit', 'erase']);
    assert.equal(db.get('SELECT 1 FROM native_practice_reads'), undefined);
    assert.equal(db.get('SELECT 1 FROM native_practice_links'), undefined);
  }));

for (const delivered of [true, false]) {
  test(`reattaching after a read ${delivered ? 'continues after delivery' : 'withholds a lost result'} and fences the first coordinator`, () =>
    fixture(async ({ open, deliver, row, request, events, db }) => {
      const pause = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const first = open(async (message) => {
        if (message.command.kind !== 'result') return deliver(message);
        if (delivered) await deliver(message);
        pause.resolve();
        await resume.promise;
        return undefined;
      });
      await first.lifecycle.start(request);
      await pause.promise;
      const { instanceId, submissionId } = row();
      assert.ok(submissionId);
      assert.ok(!JSON.stringify(db.all('SELECT * FROM native_practice_reads')).includes('stub answer'));
      await assert.rejects(open(deliver, 'desktop-b').port.reattach(instanceId, submissionId, 1), /route changed/);
      const commands: string[] = [];
      const replacement = open(async (message) => {
        commands.push(message.command.kind);
        if (commands.length === 1) return undefined;
        return deliver(message);
      });
      assert.ok(await replacement.port.reattach(instanceId, submissionId, 1));
      assert.equal(await replacement.port.reattach(instanceId, submissionId, 1), false);
      await Promise.all(replacement.tasks);
      assert.deepEqual(commands.slice(0, 3), ['attach', 'attach', 'poll']);
      resume.resolve();
      await Promise.all(first.tasks);
      assert.equal((await replacement.lifecycle.pass()).erased, 1);
      assert.equal(row().result?.reply, delivered ? 'Tuesday' : undefined);
      if (delivered) {
        assert.deepEqual(row().result?.steps, [{ kind: 'tool', service: 'Orders MCP', tool: MCP_TOOLS.read, outcome: 'ok' }]);
        assert.deepEqual(events, ['launch', 'first', 'second', 'exit', 'erase']);
      } else {
        assert.equal(row().failure, 'failed');
        assert.deepEqual(events, ['launch', 'first', 'exit', 'refund-' + submissionId, 'erase']);
      }
    }));
}

test('offline cancellation withholds the reply and holds cleanup until the worker confirms exit', () =>
  fixture(async ({ open, deliver, row, request, events }) => {
    const disconnected = Promise.withResolvers<void>();
    let offline = false;
    const first = open(async (message) => {
      if (message.command.kind === 'result') {
        offline = true;
        disconnected.resolve();
      }
      return offline ? undefined : deliver(message);
    });
    await first.lifecycle.start(request);
    await disconnected.promise;
    assert.equal((await first.lifecycle.pass('cancel')).unerased, 1);
    assert.equal(row().failure, 'cancelled');
    await Promise.all(first.tasks);
    assert.deepEqual(events, ['launch', 'first']);
    assert.equal((await open().lifecycle.pass()).erased, 1);
    assert.equal(row().result?.reply, undefined);
    assert.deepEqual(events, ['launch', 'first', 'exit', 'erase']);
  }));

for (const [kind, output] of [['empty', ''], ['oversized', '語'.repeat(32_001)]] as const) {
  test(`an ${kind} MCP result ends the private turn without a second model request`, () =>
    fixture(async ({ open, deliver, row, request, events }) => {
      const messages: string[] = [];
      const { lifecycle, tasks } = open(async (message) => {
        messages.push(message.command.kind);
        return deliver(message);
      });
      await lifecycle.start(request);
      await Promise.all(tasks);
      assert.equal((await lifecycle.pass()).erased, 1);
      assert.equal(row().failure, 'failed');
      assert.equal(row().result?.reply, undefined);
      assert.ok(!messages.includes('result'));
      assert.deepEqual(events, ['launch', 'first', 'exit', 'refund-' + row().submissionId, 'erase']);
    }, output));
}

test('a missed poll and a failed removal check leave the live worker in charge', () =>
  fixture(async ({ open, deliver, row, request, events }) => {
    let dropped = false;
    let checks = 0;
    const { lifecycle, tasks } = open(async (message) => {
      const reply = await deliver(message);
      if (!dropped && message.command.kind === 'result') {
        dropped = true;
        return undefined;
      }
      return reply;
    }, route.hostId, async () => {
      if (++checks === 1) throw new Error('Observer offline.');
      return false;
    });
    await lifecycle.start(request);
    await Promise.all(tasks);
    assert.equal((await lifecycle.pass()).erased, 1);
    assert.equal(row().result?.reply, 'Tuesday');
    assert.deepEqual(events, ['launch', 'first', 'second', 'exit', 'erase']);
  }));

test('a live coordinator stops polling once the original supervisor confirms removal', () =>
  fixture(async ({ open, deliver, row, request, events }) => {
    let disconnected = false;
    let misses = 0;
    const { lifecycle, tasks } = open(async (message) => {
      if (!disconnected) {
        const reply = await deliver(message);
        if (message.command.kind === 'result') disconnected = true;
        return reply;
      }
      if (++misses === 2) {
        await deliver({ job: message.job, command: { kind: 'stop' } });
        await deliver({ job: message.job, command: { kind: 'erase' } });
      }
      if (misses > 2) throw new Error('Still polling a removed worker.');
      return undefined;
    }, route.hostId, async (job) => misses >= 2 && job.hostId === route.hostId && job.submissionId === row().submissionId);
    await lifecycle.start(request);
    await Promise.all(tasks);
    assert.equal(misses, 2);
    assert.equal((await lifecycle.pass()).erased, 1);
    assert.equal(row().failure, 'failed');
    assert.equal(row().result?.reply, undefined);
    assert.deepEqual(events, ['launch', 'first', 'exit', 'erase', 'refund-' + row().submissionId]);
  }));

test('losing the worker while the coordinator lives holds cleanup until independent removal', () =>
  fixture(async ({ open, deliver, row, request, events }) => {
    const lost = Promise.withResolvers<void>();
    let dead: LinkRequest['job'] | undefined;
    let removed = false;
    const { lifecycle, port, tasks } = open(async (message) => {
      if (message.command.kind === 'result') {
        dead = message.job;
        lost.resolve();
      }
      return dead ? undefined : deliver(message);
    }, route.hostId, async (job) => removed && job.hostId === route.hostId && job.submissionId === row().submissionId);
    await lifecycle.start(request);
    await lost.promise;
    const { instanceId, submissionId } = row();
    assert.ok(submissionId);
    await port.recover(instanceId, submissionId);
    await Promise.all(tasks);
    assert.equal((await lifecycle.pass()).unerased, 1);
    assert.equal(row().status, 'running');
    assert.deepEqual(events, ['launch', 'first']);
    assert.ok(dead);
    await deliver({ job: dead, command: { kind: 'stop' } });
    await deliver({ job: dead, command: { kind: 'erase' } });
    removed = true;
    assert.equal((await lifecycle.pass()).erased, 1);
    assert.equal(row().result?.reply, undefined);
    assert.deepEqual(events, ['launch', 'first', 'exit', 'erase', 'refund-' + submissionId]);
  }));
