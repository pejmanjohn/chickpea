import assert from 'node:assert/strict';
import { test } from 'node:test';

import { codingWorkerInstanceId, type CodingWorkerBinding } from '../src/sandbox/coding-worker-binding.ts';
import { nativeInstanceId } from '../src/sandbox/coding-worker-route.ts';
import { createNativeCodingWorker, type NativeOutcome, type NativeWorkerHost } from '../src/sandbox/native-coding-worker.ts';
import { codexUsage } from '../src/sandbox/native/codex.ts';
import { CodingWorkerFailedError, type CodingWorkerReceipt } from '../src/sandbox/workspace-task.ts';

const binding: CodingWorkerBinding = {
  schemaVersion: 2, workspaceId: 'workspace', agentId: 'agent', repositories: [],
  installation: { version: 1, installationId: 'inst_a' },
  codingModel: { model: 'openai/gpt-5.4', runtimeModel: 'openai/gpt-5.4' },
};
const request = { message: 'Fix it.', initialData: binding, idempotencyKey: 'workspace_task:one' };
const id = nativeInstanceId('codex', codingWorkerInstanceId(binding), 'turn', request.idempotencyKey);
const signal = new AbortController().signal;

function fixture(overrides: Partial<NativeWorkerHost> = {}) {
  const reserved = new Set<string>();
  const events: string[] = [];
  const result = Promise.withResolvers<NativeOutcome>();
  const host: NativeWorkerHost = {
    authorize: async () => true,
    async reserve(key) {
      if (reserved.has(key)) return false;
      reserved.add(key);
      return true;
    },
    async launch({ message }) {
      events.push(message);
      return {
        outcome: result.promise,
        async steer(text) { events.push(text); },
        async interrupt() { events.push('interrupt'); },
      };
    },
    ...overrides,
  };
  const worker = createNativeCodingWorker(host);
  const handle = worker.client.handle(id);
  const observe = (receipt: CodingWorkerReceipt, watch = signal) =>
    worker.client.observe({ instanceId: id, receipt, signal: watch, onProgress: () => {} });
  return { worker, handle, observe, result, events, host };
}

test('two dispatch attempts and a replayed correction each reach the native turn once', async () => {
  const { handle, observe, result, events } = fixture();
  const [receipt, replay] = await Promise.all([handle.dispatch(request), handle.dispatch(request)]);
  assert.deepEqual(receipt, replay);
  const pause = new AbortController();
  const first = observe(receipt, pause.signal);
  pause.abort(new Error('pause'));
  await assert.rejects(first, /pause/);
  await assert.rejects(observe({ ...receipt, uid: 'wrong' }), /Invalid/);
  await Promise.all([1, 2].map(() => handle.steer!(id, 'guidance:one', 'Use Node.')));
  const resumed = observe(replay);
  result.resolve({ state: 'completed', text: 'done' });
  assert.deepEqual(await resumed, { text: 'done' });
  await assert.rejects(handle.steer!(id, 'guidance:late', 'late'), /no longer/);
  assert.deepEqual(events, ['Fix it.', 'Use Node.']);
});

test('a lost supervisor cannot launch the same job again or confirm another process stopped', async () => {
  const { host, handle, events } = fixture();
  await handle.dispatch(request);
  const fresh = createNativeCodingWorker(host);
  await assert.rejects(fresh.client.handle(id).dispatch(request), /earlier/);
  assert.equal(await fresh.stop(id, signal), 'unconfirmed');
  assert.deepEqual(events, ['Fix it.']);
});

test('Stop before dispatch claims the job and prevents a delayed start', async () => {
  const { worker, handle, events } = fixture();
  assert.equal(await worker.stop(id, signal), 'not_dispatched');
  await assert.rejects(handle.dispatch(request), /earlier/);
  assert.deepEqual(events, []);
});

test('Stop during admission prevents launch and confirms no task ran', async () => {
  const admission = Promise.withResolvers<boolean>();
  const { worker, handle, events } = fixture({ reserve: () => admission.promise });
  const dispatch = handle.dispatch(request);
  const stopped = worker.stop(id, signal);
  admission.resolve(true);
  await assert.rejects(dispatch, /stopped/);
  assert.equal(await stopped, 'not_dispatched');
  assert.deepEqual(events, []);
});

test('an interrupt acknowledgment alone cannot settle a task or let a late reply through', async () => {
  const { worker, handle, observe, events, result } = fixture();
  const receipt = await handle.dispatch(request);
  const waiting = observe(receipt);
  const deadline = new AbortController();
  const stopping = worker.stop(id, deadline.signal);
  deadline.abort(new Error('no confirmation'));
  await assert.rejects(stopping, /no confirmation/);
  result.resolve({ state: 'completed', text: 'late' });
  await assert.rejects(waiting, CodingWorkerFailedError);
  assert.equal(await worker.stop(id, signal), 'finished');
  assert.deepEqual(events, ['Fix it.', 'interrupt']);
});

test('native usage is unknown without a complete host measurement', async () => {
  const totals = { inputTokens: 42, cachedInputTokens: 10, outputTokens: 5, totalTokens: 47 };
  const reportedUsage = codexUsage(totals);
  assert.deepEqual(reportedUsage, { input: 32, cacheRead: 10, cacheWrite: 0, output: 5, totalTokens: 47 });
  assert.equal(codexUsage({ ...totals, cachedInputTokens: 43 }), undefined);
  assert.equal(codexUsage({ ...totals, totalTokens: 48 }), undefined);
  assert.equal(codexUsage({ ...totals, inputTokens: -1 }), undefined);
  const { handle, observe, result } = fixture({ measuredUsage: async () => { throw new Error('receipt missing'); } });
  const receipt = await handle.dispatch(request);
  result.resolve({ state: 'completed', text: 'done', reportedUsage });
  assert.deepEqual(await observe(receipt), { text: 'done' });
});
