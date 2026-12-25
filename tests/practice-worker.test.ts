import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import {
  MAX_ENGINE_RESULT_LENGTH, PracticeWorker, readProgress, ToolFailure, type LinkRequest, type WorkerExecution,
} from '../src/sandbox/native/practice-worker.ts';

const job = {
  hostId: 'desktop-a', harness: 'codex', model: 'openai/gpt-5.4', fundingId: 'fixture',
  instanceId: 'test', submissionId: randomUUID(), generation: 1, expiresAt: Date.now() + 90_000,
};
const start = { kind: 'start', turn: { instructions: 'Read only.', message: 'Order?',
  reads: [{ name: 'lookup', description: 'Lookup', inputSchema: {} }] } } as const;
const poll = { kind: 'poll' } as const;

function setup(
  execute: WorkerExecution['execute'],
  stop: WorkerExecution['stop'] = async () => true,
  options: { retool?: WorkerExecution['retool']; limits?: ConstructorParameters<typeof PracticeWorker>[2] } = {},
) {
  const { retool, limits } = options;
  const worker = new PracticeWorker(job, { execute, stop, async erase() {}, ...(retool ? { retool } : {}) }, limits);
  async function send(command: unknown, owner = job) {
    return readProgress(owner, await worker.receive({ job: owner, command }));
  }
  return { send, worker };
}

test('the worker holds each model or read for a matching receipt across coordinator changes', async () => {
  const events: string[] = [];
  const read = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const { send, worker } = setup(async (turn, permit) => {
    events.push('launch');
    assert.equal(await permit(), 1);
    events.push('request');
    const output = turn.reads[0]!.call({ order: '42' });
    read.resolve();
    events.push(await output);
    return 'Tuesday';
  }, async () => { finished.resolve(); return true; });
  const first = await send(start);
  assert.deepEqual(first, { kind: 'model', seq: 1 });
  assert.deepEqual(await send(start), first);
  const next = { ...job, generation: 2 };
  assert.deepEqual(await send({ kind: 'attach' }, next), { kind: 'attached' });
  for (const command of [poll, { kind: 'permit', seq: 1 }, { kind: 'stop' }, { kind: 'erase' }]) {
    await assert.rejects(send(command), /Foreign/);
  }
  assert.deepEqual(await send(poll, next), first);
  assert.deepEqual(events, ['launch']);
  await send({ kind: 'permit', seq: 1 }, next);
  await read.promise;
  const pending = { kind: 'read', seq: 2, name: 'lookup', args: { order: '42' } };
  assert.deepEqual(await send({ kind: 'permit', seq: 1 }, next), pending);
  await assert.rejects(send({ kind: 'permit', seq: 2 }, next), /Wrong/);
  assert.deepEqual(await send(poll, next), pending);
  const delivered: LinkRequest['command'] = { kind: 'result', seq: 2, output: 'received' };
  await send(delivered, next);
  await finished.promise;
  await send(delivered, next);
  assert.deepEqual(await send(poll, next), { kind: 'answer', text: 'Tuesday' });
  assert.deepEqual(events, ['launch', 'request', 'received']);
  assert.throws(() => readProgress(job, { job: next, progress: first }), { reason: 'engine_reply_foreign' });
  await assert.rejects(worker.receive({ job: next, command: { ...start, runtimePlan: {} } }));
  for (const key of ['fundingId', 'instanceId', 'harness', 'model', 'hostId', 'submissionId']) {
    await assert.rejects(send(poll, { ...next, [key]: randomUUID() }), /Foreign/);
  }
  assert.equal((await send({ kind: 'erase' }, next)).kind, 'erased');
  assert.equal((await send(start, next)).kind, 'erased');
  assert.deepEqual(events, ['launch', 'request', 'received']);
});

test('a steer receipt between the host poll and its tool result survives until reported on a read', async () => {
  let received: (() => void) | undefined;
  const { send } = setup(async (turn, permit) => {
    const read = () => turn.reads[0]!.call({});
    await permit();
    await read();
    await permit(async (_, acknowledge) => { received = acknowledge; });
    await read();
    await permit();
    await read();
    await permit();
    return 'Done';
  }, undefined, { limits: { media: true } });
  const respond = async (command: unknown) => {
    await send(command);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await send(start);
  await respond({ kind: 'permit', seq: 1 });
  await respond({ kind: 'result', seq: 2, output: 'first' });
  await respond({ kind: 'permit', seq: 3, followUp: 'Check the other depot.' });
  assert.deepEqual(await send(poll), { kind: 'read', seq: 4, name: 'lookup', args: {} });
  assert.ok(received);
  received();
  await respond({ kind: 'result', seq: 4, output: 'second' });
  await respond({ kind: 'permit', seq: 5 });
  const reported = await send(poll);
  assert.deepEqual(await send(poll), reported);
  await respond({ kind: 'result', seq: 6, output: 'third' });
  await respond({ kind: 'permit', seq: 7 });
  assert.deepEqual(await send(poll), { kind: 'answer', text: 'Done' });
  assert.deepEqual(reported, { kind: 'read', seq: 6, name: 'lookup', args: {}, received: 3 });
});

test('an explicit answer permit exposes a bounded prefix and leaves the full final answer intact', async () => {
  for (const stream of [false, true]) {
    const paragraph = 'a'.repeat(16_383);
    const final = paragraph + '📦 ready.';
    const first = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const { send } = setup(async (turn, permit) => {
      turn.onAnswerDelta!('before permission');
      await permit();
      turn.onAnswerDelta!(paragraph + '📦');
      turn.onAnswerDelta!(' ready.');
      first.resolve();
      await release.promise;
      return final;
    }, async () => { stopped.resolve(); return true; });
    await send(start);
    await send({ kind: 'permit', seq: 1, ...(stream ? { streamAnswer: true } : {}) });
    await first.promise;
    const current = await send(poll);
    release.resolve();
    await stopped.promise;
    assert.deepEqual(await send(poll), { kind: 'answer', text: final });
    assert.equal(current.kind, 'running');
    assert.deepEqual(current.prefix, stream ? { seq: 1, text: paragraph } : undefined);
  }
});

test('a missing launch cannot be filled by a late start after a poll, cancellation or expiry', async () => {
  let launches = 0;
  for (const command of [poll, { kind: 'stop' }, start]) {
    const { send } = setup(async () => { launches++; return 'late'; });
    const owner = command === start ? { ...job, expiresAt: Date.now() - 1 } : job;
    assert.deepEqual(await send(command, owner), { kind: 'stopped' });
    assert.deepEqual(await send(start, owner), { kind: 'stopped' });
  }
  assert.equal(launches, 0);
});

test('an offline worker expires without a second permit and waits for confirmed exit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let requests = 0;
  let stopped = false;
  const { send } = setup(async (_, permit) => {
    if (await permit()) requests++;
    return 'late';
  }, async () => stopped);
  assert.equal((await send(start)).kind, 'model');
  t.mock.timers.tick(90_000);
  assert.equal((await send({ kind: 'permit', seq: 1 })).kind, 'stopping');
  assert.equal((await send({ kind: 'erase' })).kind, 'stopping');
  stopped = true;
  assert.equal((await send(poll)).kind, 'stopped');
  assert.equal(requests, 0);
});

test('an answer survives an unconfirmed stop without accepting a late answer after cancellation', async () => {
  for (const cancelled of [false, true]) {
    const text = Promise.withResolvers<string>();
    const stopped = Promise.withResolvers<void>();
    let attempts = 0;
    const { send } = setup(() => text.promise, async () => {
      if (++attempts === 1) {
        stopped.resolve();
        return false;
      }
      return true;
    });
    await send(start);
    if (cancelled) await send({ kind: 'stop' });
    text.resolve('Tuesday');
    await stopped.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await send(poll), cancelled ? { kind: 'stopped' } : { kind: 'answer', text: 'Tuesday' });
    assert.equal(attempts, 2);
  }
});

test('an expired worker retries shutdown even if no coordinator reconnects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const { send } = setup(async (_, permit) => {
    await permit();
    return 'too late';
  }, async () => ++attempts === 2);
  await send(start);
  t.mock.timers.tick(90_000);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(2000);
  assert.equal(attempts, 2);
  assert.equal((await send(poll)).kind, 'stopped');
});

test('a missing shutdown acknowledgement cannot keep the worker from retrying', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const { send } = setup(async (_, permit) => {
    await permit();
    return 'too late';
  }, async () => ++attempts === 1 ? new Promise<boolean>(() => {}) : true);
  await send(start);
  t.mock.timers.tick(90_000);
  t.mock.timers.tick(10_000);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(2000);
  assert.equal(attempts, 2);
  assert.equal((await send(poll)).kind, 'stopped');
});

/** A launch that takes its permit, calls its first tool and hands the settled call to the test. */
function oneCall(options: Parameters<typeof setup>[2] = {}) {
  const called = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<PromiseSettledResult<string>>();
  const next = Promise.withResolvers<(tools: Parameters<NonNullable<WorkerExecution['retool']>>[0]) => Promise<string>>();
  const { send } = setup(async (turn, permit) => {
    await permit();
    const output = turn.reads[0]!.call({ order: '42' });
    called.resolve();
    const [outcome] = await Promise.allSettled([output]);
    settled.resolve(outcome!);
    return (await next.promise)(turn.reads);
  }, undefined, options);
  const pending = { kind: 'read', seq: 2, name: 'lookup', args: { order: '42' } };
  async function untilCalled() {
    await send(start);
    await send({ kind: 'permit', seq: 1 });
    await called.promise;
  }
  return { send, untilCalled, settled: settled.promise, pending, proceed: next.resolve };
}

test('an error result rejects the call with ToolFailure and its text, and the launch goes on', async () => {
  const { send, untilCalled, settled, proceed } = oneCall();
  await untilCalled();
  const refused = { kind: 'result', seq: 2, output: 'The policy refused this lookup.', error: true };
  await send(refused);
  const outcome = await settled;
  assert.equal(outcome.status, 'rejected');
  const failure: unknown = outcome.status === 'rejected' ? outcome.reason : undefined;
  assert.ok(failure instanceof ToolFailure);
  assert.equal(failure.output, 'The policy refused this lookup.');
  assert.doesNotMatch(failure.message, /policy|lookup/i, 'a log that prints the message prints no tool text');

  proceed(async () => 'The lookup was refused.');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await send(refused), { kind: 'answer', text: 'The lookup was refused.' }, 'a replayed error result changes nothing');
});

test('a result with a tool list reaches retool before the call returns, and a call to a new tool is a read', async () => {
  const events: string[] = [];
  let retooled: Parameters<NonNullable<WorkerExecution['retool']>>[0] = [];
  const { send, untilCalled, settled, proceed } = oneCall({
    retool(reads) {
      events.push('retool');
      retooled = reads;
    },
  });
  await untilCalled();
  const change = { name: 'propose_change', description: 'Propose a change', inputSchema: { type: 'object' } };
  const activated = { kind: 'result', seq: 2, output: 'Skill active.', reads: [start.turn.reads[0], change] };
  await send(activated);
  events.push((await settled).status);
  assert.deepEqual(events, ['retool', 'fulfilled']);
  assert.deepEqual(retooled.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), activated.reads);

  const proposed = Promise.withResolvers<void>();
  proceed(async () => {
    const output = retooled[1]!.call({ title: 'Rename' }, 'toolu_2');
    proposed.resolve();
    return output;
  });
  await proposed.promise;
  assert.deepEqual(await send(activated),
    { kind: 'read', seq: 3, name: 'propose_change', args: { title: 'Rename' }, callId: 'toolu_2' });
  assert.deepEqual(events, ['retool', 'fulfilled'], 'the replayed result did not change the tools again');
});

test('a worker whose execution cannot change tools refuses a result that carries a tool list', async () => {
  const { send, untilCalled, settled, pending } = oneCall();
  await untilCalled();
  const result = { kind: 'result', seq: 2, output: 'Skill active.' };
  await assert.rejects(send({ ...result, reads: start.turn.reads }), /Unsupported practice result/);
  assert.deepEqual(await send(poll), pending, 'the refused result did not answer the call');
  await send(result);
  assert.deepEqual(await settled, { status: 'fulfilled', value: 'Skill active.' });
});

test('a worker takes a result of 32,000 units unless it is built for more, and never over the schema bound', async () => {
  assert.equal(MAX_ENGINE_RESULT_LENGTH, 2 * 1024 * 1024 - 64 * 1024);
  for (const [maxResultLength, most] of [[undefined, 32_000], [MAX_ENGINE_RESULT_LENGTH, 2 * 1024 * 1024 - 64 * 1024]] as const) {
    const { send, untilCalled, settled, pending } = oneCall({ limits: { ...(maxResultLength ? { maxResultLength } : {}) } });
    await untilCalled();
    await assert.rejects(send({ kind: 'result', seq: 2, output: '語'.repeat(most + 1) }));
    assert.deepEqual(await send(poll), pending, `${most + 1} units did not answer the call`);
    await send({ kind: 'result', seq: 2, output: '語'.repeat(most) });
    assert.deepEqual(await settled, { status: 'fulfilled', value: '語'.repeat(most) });
  }
});

test('a launch ends after 90 seconds unless the worker is built with a longer limit, and then at the job expiry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const limits of [undefined, { maxLaunchMs: 600_000 }]) {
    const owner = { ...job, submissionId: randomUUID(), expiresAt: Date.now() + 200_000 };
    const { send } = setup(async (_, permit) => {
      await permit();
      return 'late';
    }, undefined, { limits });
    assert.equal((await send(start, owner)).kind, 'model');
    t.mock.timers.tick(90_000);
    assert.equal((await send(poll, owner)).kind, limits ? 'model' : 'stopped');
    t.mock.timers.tick(110_000);
    assert.equal((await send(poll, owner)).kind, 'stopped', 'the job expiry ends a launch whatever limit the worker has');
  }
});

test('read progress accepts an omitted id or 1 to 128 letters, digits, underscores and hyphens', () => {
  const read = { kind: 'read', seq: 2, name: 'lookup', args: {} };
  assert.deepEqual(readProgress(job, { job, progress: read }), read);
  for (const callId of ['a', 'toolu_Ab9-x', '_-01aZ'.padEnd(128, 'X')]) {
    const progress = { ...read, callId };
    assert.deepEqual(readProgress(job, { job, progress }), progress);
  }
});

test('read progress refuses a malformed or overlong container call id', () => {
  for (const callId of ['toolu_bad.id', 'a:b', 'a b', 'https://example.com', 'x\n', 'á', '', 'a'.repeat(129)]) {
    const progress = { kind: 'read', seq: 2, name: 'lookup', args: {}, callId };
    assert.throws(() => readProgress(job, { job, progress }), JSON.stringify(callId));
  }
});

test('a terminal answer cannot exceed 1 Mi UTF-16 code units', () => {
  const answer = (size: number) => readProgress(job, { job, progress: { kind: 'answer', text: 'x'.repeat(size) } });
  assert.equal(answer(1024 * 1024).kind, 'answer');
  assert.throws(() => answer(1024 * 1024 + 1));
});
