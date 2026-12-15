import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { PracticeWorker, readProgress, type LinkRequest, type WorkerExecution } from '../src/sandbox/native/practice-worker.ts';

const job = {
  hostId: 'desktop-a', harness: 'codex', model: 'openai/gpt-5.4', fundingId: 'fixture',
  instanceId: 'test', submissionId: randomUUID(), generation: 1, expiresAt: Date.now() + 90_000,
};
const start = { kind: 'start', turn: { instructions: 'Read only.', message: 'Order?',
  reads: [{ name: 'lookup', description: 'Lookup', inputSchema: {} }] } } as const;
const poll = { kind: 'poll' } as const;

function setup(execute: WorkerExecution['execute'], stop: WorkerExecution['stop'] = async () => true) {
  const worker = new PracticeWorker(job, { execute, stop, async erase() {} });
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
  assert.throws(() => readProgress(job, { job: next, progress: first }), /Foreign/);
  await assert.rejects(worker.receive({ job: next, command: { ...start, runtimePlan: {} } }));
  for (const key of ['fundingId', 'instanceId', 'harness', 'model', 'hostId', 'submissionId']) {
    await assert.rejects(send(poll, { ...next, [key]: randomUUID() }), /Foreign/);
  }
  assert.equal((await send({ kind: 'erase' }, next)).kind, 'erased');
  assert.equal((await send(start, next)).kind, 'erased');
  assert.deepEqual(events, ['launch', 'request', 'received']);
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
