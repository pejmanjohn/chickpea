import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AntigravityCleanupFailure } from '../src/sandbox/antigravity/acp.ts';
import { isolatedAntigravityRunner } from '../src/sandbox/antigravity/isolated-runner.ts';
import { runIsolatedAntigravityTurn } from '../src/sandbox/antigravity/isolated-turn.ts';
import { peer } from './helpers/antigravity-peer.ts';

type Assignment = Parameters<typeof isolatedAntigravityRunner>[0];
const message = 'When is lunch?';
const target = { key: 'a'.repeat(64), digest: 'b'.repeat(64), runnerId: 'local', profileGeneration: '1', fence: 1 };
const tool = { name: 'get_shipment', description: 'Look up an order.', inputSchema: { type: 'object' } };
const report = { text: 'ok 🌱', returnedModel: null, usage: null };

function fixture(execute: Assignment['execute']) {
  const events: string[] = [];
  const state = { current: 1, active: true, accepted: true };
  const controller = new AbortController();
  const runner = isolatedAntigravityRunner({
    target, signal: controller.signal,
    async current(subject) { return subject.fence === state.current; },
    async authorized() { return state.active; },
    async claim(subject, text, receipt) {
      assert.deepEqual(subject, target);
      assert.equal(text, message);
      assert.equal(receipt.key, target.key);
      events.push('claim');
      return state.accepted;
    },
    catalog: {
      tools: [tool],
      prepare() { return assert.fail('Unexpected read.'); },
      reviewWithoutRead(text) {
        events.push('review');
        return text === report.text;
      },
    },
    execute(request, access) {
      events.push('execute');
      assert.deepEqual(Object.keys(request).sort(), ['descriptor', 'message']);
      assert.equal(request.message, message);
      assert.deepEqual(request.descriptor.tools, [tool]);
      return execute(request, access);
    },
  });
  return { runner, state, events, controller };
}

test('an observer can leave and reattach to the same receipt while the isolated runtime finishes', async () => {
  const launched = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const local = peer('context');
  const { runner, events, state } = fixture(async (request, access) => {
    const answer = await runIsolatedAntigravityTurn(request, {
      ...access, async launch() { launched.resolve(); return local.channel; },
    });
    await finish.promise;
    assert(!access.signal.aborted);
    return answer;
  });
  const receipt = await runner.start(target, message);
  await launched.promise;
  const observer = new AbortController();
  const waiting = runner.observe(target, receipt, observer.signal);
  observer.abort();
  await assert.rejects(waiting);
  const takeover = { ...target, fence: ++state.current };
  await assert.rejects(runner.lookup(target));
  await assert.rejects(runner.stop(target));
  assert.deepEqual(await runner.lookup(takeover), receipt);
  await assert.rejects(runner.observe(takeover, { ...receipt, receiptId: 'other' }));
  await assert.rejects(runner.start(takeover, message));
  finish.resolve();
  const result = await runner.observe(takeover, receipt);
  assert.equal(result.text, report.text);
  result.text = 'other';
  assert.equal((await runner.observe(takeover, receipt)).text, report.text);
  assert.deepEqual(events, ['claim', 'execute', 'review']);
  assert.equal(local.events.filter(name => name === 'session/prompt').length, 1);
});

test('a refused assignment never reaches the transport and cannot be offered again', async () => {
  const { runner, state, events } = fixture(async () => assert.fail());
  state.accepted = false;
  await assert.rejects(runner.start(target, message));
  state.accepted = true;
  await assert.rejects(runner.start(target, message));
  assert.equal(await runner.lookup(target), undefined);
  assert.deepEqual(events, ['claim']);
});

test('a different prompt or declaration cannot launch and duplicate dispatch cannot launch twice', async () => {
  for (const change of ['prompt', 'declaration', 'duplicate']) {
    const local = peer('context');
    let starts = 0;
    const { runner, events } = fixture(async (request, access) => {
      const guest = { ...access, async launch() { starts++; return local.channel; } };
      if (change === 'prompt') request.message += '!';
      if (change === 'declaration') request.descriptor.tools[0]!.description = 'Different request';
      if (change !== 'duplicate') return runIsolatedAntigravityTurn(request, guest);
      const answer = await runIsolatedAntigravityTurn(request, guest);
      await assert.rejects(runIsolatedAntigravityTurn(request, guest));
      return answer;
    });
    const receipt = await runner.start(target, message);
    await assert.rejects(runner.observe(target, receipt));
    assert.equal(starts, change === 'duplicate' ? 1 : 0);
    assert.equal(events.filter(event => event === 'execute').length, 1);
  }
});

test('a missing review, changed report, lost authority or interrupted connection cannot yield an answer or retry', async () => {
  for (const fault of ['unreviewed', 'text', 'model', 'usage', 'extra', 'disconnect', 'revocation']) {
    const { runner, state, events } = fixture(async (request, access) => {
      if (fault === 'unreviewed') return report;
      const value = await runIsolatedAntigravityTurn(request, {
        ...access, async launch() { return peer('context').channel; },
      });
      if (fault === 'disconnect') throw new Error('Private process error');
      if (fault === 'revocation') state.active = false;
      if (fault === 'text') return { ...value, text: value.text + ' ' };
      if (fault === 'model') return { ...value, returnedModel: 'unexpected' };
      if (fault === 'usage') return { ...value, usage: { ...value.usage, totalTokens: -1 } };
      if (fault === 'extra') return { ...value, debug: 'diagnostic' };
      return value;
    });
    const receipt = await runner.start(target, message);
    await assert.rejects(runner.observe(target, receipt), { message: 'Isolated Antigravity execution unavailable.' });
    assert.deepEqual(await runner.lookup(target), receipt);
    await assert.rejects(runner.observe(target, receipt));
    await assert.rejects(runner.start(target, message));
    assert.deepEqual(events, fault === 'unreviewed' ? ['claim', 'execute'] : ['claim', 'execute', 'review']);
  }
});

test('the runner closes the execution connection once and distinguishes unconfirmed cleanup on Stop', async () => {
  const opened = Promise.withResolvers<void>();
  const { runner } = fixture(async (_, access) => {
    opened.resolve();
    await new Promise<void>(resolve => access.signal.addEventListener('abort', () => resolve(), { once: true }));
    throw new AntigravityCleanupFailure();
  });
  const receipt = await runner.start(target, message);
  await opened.promise;
  await assert.rejects(runner.stop(target), AntigravityCleanupFailure);
  await assert.rejects(runner.observe(target, receipt));
});
