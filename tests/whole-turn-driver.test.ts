import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import {
  createWholeTurnDriver, WholeTurnFailure, wholeTurnHost, wholeTurnTarget,
  type WholeTurnAnswer, type WholeTurnInput, type WholeTurnJournal,
  type WholeTurnReceipt, type WholeTurnRunner, type WholeTurnTarget,
} from '../src/slack/whole-turn-driver.ts';

function request(): WholeTurnInput {
  return {
    route: {
      version: 1, executor: 'antigravity-acp', payer: 'member-subscription', surface: 'direct_message',
      installationId: 'install', workspaceId: 'workspace', memberId: 'member', agentId: 'agent', agentRevision: 'a1',
      profileRef: 'profile', profileGeneration: 'g1', runnerId: 'runner', policyRevision: 'p1', catalogRevision: 'c1',
      model: 'gemini-4-neon', effort: 'low',
    },
    execution: { runId: 'run', executionId: 'execution', fence: 1 },
    message: 'private question', conversationKey: 'dm', turnId: 'turn', requestedModel: 'gemini-4-neon',
  };
}

test('the original private DM pilot retains its own prompt limit', () => {
  wholeTurnTarget({ ...request(), message: 'x'.repeat(64_000) });
  assert.throws(() => wholeTurnTarget({ ...request(), message: 'x'.repeat(64_001) }), { kind: 'invalid' });
});

function receipt({ key, digest, runnerId, profileGeneration }: WholeTurnTarget): WholeTurnReceipt {
  return { key, digest, runnerId, profileGeneration, receiptId: 'receipt' };
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE records (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const read = db.prepare('SELECT body FROM records WHERE id=?');
  const save = db.prepare('INSERT OR REPLACE INTO records VALUES (?, ?)');
  const active = {
    fence: 1, linked: true,
    duringLookup: async () => {},
    identity: { target: wholeTurnTarget(request()), actorId: 'member', ownerId: 'member', conversationKey: 'dm', turnId: 'turn', route: request().route },
  };
  const events: string[] = [];
  const journal: WholeTurnJournal = {
    async edit(target, change) {
      assert.equal(target.fence, active.fence, 'stale execution');
      const admitted = { ...active.identity.target, fence: active.fence };
      if (target.key !== admitted.key || target.digest !== admitted.digest ||
          target.runnerId !== admitted.runnerId || target.profileGeneration !== admitted.profileGeneration) {
        throw new Error('authority conflict');
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = read.get(target.key);
        const { entry, result } = change(row ? JSON.parse(String(row.body)) : undefined);
        if (entry) save.run(target.key, JSON.stringify(entry));
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const terminal: WholeTurnAnswer = {
    text: 'answer', returnedModel: null, usage: { inputTokens: 4, outputTokens: null, totalTokens: null },
  };
  const runner: WholeTurnRunner = {
    async start(target) { events.push('start'); return receipt(target); },
    async lookup(target) { events.push('lookup'); return receipt(target); },
    async observe() { events.push('observe'); return terminal; },
    async stop() { events.push('stop'); },
  };
  const host = () => wholeTurnHost(journal, async target => {
    const live = active.linked && target.fence === active.fence
      ? { ...active.identity, target: { ...active.identity.target, fence: active.fence } }
      : undefined;
    await active.duringLookup();
    return live;
  });
  // Each invocation gets a fresh coordinator. Only SQLite and the host survive.
  const driver = () => createWholeTurnDriver(host(), runner);
  return { driver, runner, terminal, active, events, host, read, save };
}

test('a lost acknowledgement reattaches under the new fence and terminal replay touches no runner', async t => {
  const f = fixture(t);
  const input = request();
  const first = wholeTurnTarget(input);
  f.runner.start = async () => { f.events.push('sent'); throw new Error('ack lost'); };
  await assert.rejects(f.driver().execute(input), { message: 'Whole-turn runner unavailable.' });
  assert(!String(f.read.get(first.key)?.body).includes(input.message));
  input.execution.fence = ++f.active.fence;
  assert.equal(wholeTurnTarget(input).key, first.key);
  await assert.rejects(f.driver().stop(first), /stale execution/);
  const answer = await f.driver().execute(input);
  assert.deepEqual(f.events, ['sent', 'lookup', 'observe']);
  assert.equal(answer.usageCompleteness, 'partial');
  assert.equal(answer.returnedModel, null);
  assert.equal(answer.reportedUsage?.outputTokens, null);
  assert(!('flueSubmissionRef' in answer));
  assert.deepEqual(await f.driver().execute(input), answer);
  assert.deepEqual(f.events, ['sent', 'lookup', 'observe']);
  f.active.linked = false;
  await assert.rejects(f.driver().execute(input), /authority/);
});

test('an unknown lookup, conflicting input or unsupported record cannot start again', async t => {
  const f = fixture(t);
  const input = request();
  const key = wholeTurnTarget(input).key;
  await f.host().claim(wholeTurnTarget(input), async () => {});
  f.runner.lookup = async () => { f.events.push('unknown'); return undefined; };
  await assert.rejects(f.driver().execute(input), /unknown/);
  await assert.rejects(f.driver().execute({ ...input, message: 'changed' }), /conflict/);
  f.save.run(key, JSON.stringify({ version: 77, checkpoint: { kind: 'reserved' } }));
  await assert.rejects(f.driver().execute(input), /Invalid whole-turn record/);
  assert.deepEqual(f.events, ['unknown']);
});

test('a second observer racing an outstanding send cannot submit again', async t => {
  const f = fixture(t);
  const input = request();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.runner.start = async target => {
    f.events.push('start');
    started.resolve();
    await release.promise;
    return receipt(target);
  };
  f.runner.lookup = async () => undefined;
  const first = f.driver().execute(input);
  await started.promise;
  await assert.rejects(f.driver().execute(input), /unknown/);
  release.resolve();
  assert.equal((await first).text, 'answer');
  assert.deepEqual(f.events, ['start', 'observe']);
});

test('a stopped key refuses a late receipt, result and any later start', async t => {
  for (const phase of ['before', 'sending', 'reading']) {
    const f = fixture(t);
    const input = request();
    const stop = () => f.driver().stop(wholeTurnTarget(input));
    if (phase === 'before') await stop();
    if (phase === 'sending') f.runner.start = async target => { f.events.push('start'); await stop(); return receipt(target); };
    if (phase === 'reading') f.runner.observe = async () => { await stop(); return f.terminal; };
    await assert.rejects(f.driver().execute(input), { kind: 'stopped' });
    await assert.rejects(f.driver().execute(input), /stopped/);
    assert.equal(f.events.at(-1), 'stop');
    assert.equal(f.events.filter(e => e === 'start').length, phase === 'before' ? 0 : 1);
  }
});

test('detaching an observer preserves the receipt without stopping the turn', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  const observe = f.runner.observe;
  f.runner.observe = async () => { controller.abort(); return f.terminal; };
  await assert.rejects(f.driver().execute({ ...request(), observationSignal: controller.signal }), { name: 'AbortError' });
  f.runner.observe = observe;
  await f.driver().execute(request());
  assert.deepEqual(f.events, ['start', 'observe']);
});

test('current ownership, actor, route, audience and execution must agree before any runner access', async t => {
  for (const change of [
    { actorId: 'admin' }, { ownerId: 'other' }, { conversationKey: 'other' }, { turnId: 'other' },
    ...['installationId', 'workspaceId', 'memberId', 'agentRevision', 'profileGeneration', 'profileRef',
      'catalogRevision', 'policyRevision', 'runnerId'].map(key => ({ route: { ...request().route, [key]: 'other' } })),
  ]) {
    const f = fixture(t);
    Object.assign(f.active.identity, change);
    await assert.rejects(f.driver().execute(request()), /authority/);
    assert.deepEqual(f.events, []);
  }
  const f = fixture(t);
  for (const patch of [{ payer: 'platform-credit' }, { surface: 'channel_thread' }, { executor: 'flue' },
    { version: 2 }, { model: 'unknown' }, { token: 'forbidden' }, { profileRef: '' }]) {
    const input = request();
    Object.assign(input.route, patch);
    await assert.rejects(f.driver().execute(input), /Invalid whole-turn record/);
  }
  await assert.rejects(f.driver().execute({ ...request(), dispatchAllowed: async () => false }), /refused/);
  assert.deepEqual(f.events, []);
});

test('a foreign receipt and late revocation cannot disclose an answer', async t => {
  for (const key of ['runnerId', 'key', 'digest', 'profileGeneration']) {
    const f = fixture(t);
    f.runner.start = async target => ({ ...receipt(target), [key]: 'b'.repeat(64) });
    await assert.rejects(f.driver().execute(request()), /mismatch/);
    assert.deepEqual(f.events, []);
  }
  const f = fixture(t);
  f.runner.observe = async () => { f.active.linked = false; return f.terminal; };
  await assert.rejects(f.driver().execute({ ...request(), onSettlementObserved: () => assert.fail() }), /authority/);
  assert(!String(f.read.get(wholeTurnTarget(request()).key)?.body).includes('answer'));
});

test('reject blank, oversized, model-switched and unrelated terminal data', async t => {
  for (const patch of [{ text: ' ' }, { text: 'x'.repeat(16_385) }, { returnedModel: 'other' },
    { usage: { inputTokens: -1, outputTokens: 0, totalTokens: null } }, { toolCall: 'hidden' }]) {
    const f = fixture(t);
    Object.assign(f.terminal, patch);
    await assert.rejects(f.driver().execute(request()), /Invalid whole-turn record/);
    await assert.rejects(f.driver().execute(request()), { kind: 'settlement_refused' });
    assert.deepEqual(f.events, ['start', 'observe']);
  }
});

test('the host binds the original input before claiming, including the installation and execution', async t => {
  const f = fixture(t);
  const input = request();
  const original = wholeTurnTarget(input);
  for (const changed of [
    { ...input, message: 'different' },
    { ...input, execution: { ...input.execution, runId: 'different' } },
    { ...input, execution: { ...input.execution, executionId: 'different' } },
    { ...input, route: { ...input.route, installationId: 'different' } },
  ]) {
    const other = wholeTurnTarget(changed);
    if (input.message === changed.message) assert.notEqual(other.key, original.key);
    assert.notEqual(other.digest, original.digest);
    await assert.rejects(f.driver().execute(changed), /authority/);
    assert.equal(f.read.get(other.key), undefined);
  }
  assert.deepEqual(f.events, []);
});

test('a Stop during the final authority read withholds both a fresh and a replayed settlement', async t => {
  for (const replay of [false, true]) {
    const f = fixture(t);
    const input = request();
    if (replay) await f.driver().execute(input);
    const host = f.host();
    let claimed = false;
    const claim = host.claim;
    host.claim = async (target, prepare) => {
      claimed = true;
      return claim(target, prepare);
    };
    f.active.duringLookup = async () => {
      const target = wholeTurnTarget(input);
      if (claimed && String(f.read.get(target.key)?.body).includes('"settled"')) await f.driver().stop(target);
    };
    const driver = createWholeTurnDriver(host, f.runner);
    await assert.rejects(driver.execute({ ...input, onSettlementObserved: () => assert.fail() }), /stopped/);
    assert.deepEqual(f.events, ['start', 'observe', 'stop']);
  }
});

test('a corrupt saved receipt cannot be repaired by a new observation', async t => {
  const f = fixture(t);
  const input = request();
  const target = wholeTurnTarget(input);
  await f.driver().execute(input);
  const row = JSON.parse(String(f.read.get(target.key)?.body));
  row.checkpoint.receipt.profileGeneration = 'different';
  f.save.run(target.key, JSON.stringify(row));
  await assert.rejects(f.driver().execute(input), /mismatch/);
  assert.deepEqual(f.events, ['start', 'observe']);
});

test('terminal usage preserves cache counts, never infers missing counts and omits empty usage', async t => {
  const f = fixture(t);
  f.terminal.usage = { inputTokens: 9, outputTokens: 2, totalTokens: 16, cacheReadTokens: 5, cacheWriteTokens: null };
  const input = request();
  const first = await f.driver().execute(input);
  assert.equal(first.usageCompleteness, 'complete');
  assert.deepEqual(first.reportedUsage, f.terminal.usage);
  first.reportedUsage!.inputTokens = 88;
  assert.deepEqual((await f.driver().execute(input)).reportedUsage, f.terminal.usage);
  for (const count of [null, 0]) {
    const empty = fixture(t);
    empty.terminal.usage = { inputTokens: count, outputTokens: count, totalTokens: count };
    const value = await empty.driver().execute(input);
    assert.equal(value.reportedUsage, null);
    assert.equal(value.usageCompleteness, 'not_reported');
  }
});

test('cache counts alone survive replay without claiming aggregate usage', async t => {
  for (const cache of [{ cacheReadTokens: 7 }, { cacheWriteTokens: 5 }]) {
    const f = fixture(t);
    f.terminal.usage = { inputTokens: null, outputTokens: null, totalTokens: null, ...cache };
    const input = request();
    const first = await f.driver().execute(input);
    assert.equal(first.usageCompleteness, 'not_reported');
    assert.deepEqual(first.reportedUsage, f.terminal.usage);
    assert.deepEqual(await f.driver().execute(input), first);
    assert.deepEqual(f.events, ['start', 'observe']);
  }
});

test('a reported zero counts as a known field alongside positive cache usage', async t => {
  for (const rest of [null, 0]) {
    const f = fixture(t);
    f.terminal.usage = { inputTokens: 0, outputTokens: rest, totalTokens: rest, cacheReadTokens: 7 };
    const answer = await f.driver().execute(request());
    assert.equal(answer.usageCompleteness, rest === null ? 'partial' : 'complete');
    assert.deepEqual(answer.reportedUsage, f.terminal.usage);
  }
});

test('Stop is bound to the admitted input even before claim, and can retry after a transport failure', async t => {
  const f = fixture(t);
  const target = wholeTurnTarget(request());
  await assert.rejects(f.driver().stop({ ...target, digest: 'a'.repeat(64) }), /conflict/);
  assert.equal(f.read.get(target.key), undefined);
  assert.deepEqual(f.events, []);
  const stop = f.runner.stop;
  f.runner.stop = async () => { throw new Error('sensitive diagnostic'); };
  await assert.rejects(f.driver().stop(target), { message: 'Whole-turn runner unavailable.' });
  await assert.rejects(f.driver().execute(request()), /stopped/);
  f.runner.stop = stop;
  await f.driver().stop(target);
  assert.deepEqual(f.events, ['stop']);
});

test('the request and callbacks are captured before the first authority lookup', async t => {
  const f = fixture(t);
  const input = request();
  input.onDispatchSent = () => f.events.push('dispatched');
  input.onObservationStarted = () => f.events.push('attached');
  input.onSettlementObserved = result => {
    f.events.push('settled');
    result.reportedUsage!.inputTokens = 1000;
  };
  f.runner.start = async target => {
    assert.equal(target.digest, wholeTurnTarget(request()).digest);
    return receipt(target);
  };
  const flight = f.driver().execute(input);
  input.message = 'changed after admission';
  input.route.memberId = 'other';
  input.onDispatchSent = () => assert.fail();
  assert.equal((await flight).reportedUsage?.inputTokens, 4);
  assert.deepEqual(f.events, ['dispatched', 'attached', 'observe', 'settled']);
});

test('an unstaged dispatch or early observation yield is retryable without an uncertain send', async t => {
  for (const reason of ['unstaged', 'yield']) {
    const f = fixture(t);
    const controller = new AbortController();
    const input = request();
    const attempt = f.driver().execute({
      ...input, observationSignal: controller.signal,
      dispatchAllowed: async () => {
        if (reason === 'yield') controller.abort();
        return reason !== 'unstaged';
      },
    });
    await assert.rejects(attempt, reason === 'yield' ? { name: 'AbortError' } : { kind: 'refused' });
    assert.equal(f.read.get(wholeTurnTarget(input).key), undefined);
    assert.deepEqual(f.events, []);
    const answer = await f.driver().execute(input);
    assert.deepEqual(await f.driver().execute({ ...input, dispatchAllowed: async () => assert.fail() }), answer);
    assert.deepEqual(f.events, ['start', 'observe']);
  }
});

test('driver and host independently reject altered input even with a permissive journal', async t => {
  const f = fixture(t);
  let previous: unknown;
  const journal: WholeTurnJournal = {
    async edit(_target, apply) {
      const { entry, result } = apply(previous);
      if (entry) previous = entry;
      return result;
    },
  };
  const host = wholeTurnHost(journal, async () => f.active.identity);
  const driver = createWholeTurnDriver(host, f.runner);
  const changed = { ...request(), message: 'substitution' };
  await assert.rejects(driver.execute(changed), { kind: 'authority' });
  assert.equal(previous, undefined);
  await host.claim(wholeTurnTarget(request()), async () => {});
  await assert.rejects(host.claim(wholeTurnTarget(changed), async () => assert.fail()), { kind: 'conflict' });
  assert.deepEqual(f.events, []);
});

test('concurrent receipt and settlement writes converge only on identical data', async t => {
  const f = fixture(t);
  const host = f.host();
  const target = wholeTurnTarget(request());
  const accepted = receipt(target);
  const foreign = { ...accepted, receiptId: 'different' };
  await host.claim(target, async () => {});
  await host.recordReceipt(target, accepted);
  await host.recordReceipt(target, accepted);
  await assert.rejects(host.recordReceipt(target, foreign), { kind: 'receipt_refused' });
  await assert.rejects(host.settle(target, foreign, f.terminal), { kind: 'settlement_refused' });
  await host.settle(target, accepted, f.terminal);
  await host.settle(target, accepted, f.terminal);
  await assert.rejects(host.settle(target, accepted, { ...f.terminal, text: 'other' }), { kind: 'settlement_refused' });
  await host.revoke(target);
  await host.revoke(target);
  const row = JSON.parse(String(f.read.get(target.key)?.body));
  assert.deepEqual(row.checkpoint, { kind: 'stopped', receipt: accepted });
  await assert.rejects(f.driver().execute(request()), { kind: 'stopped' });
});

test('a competing reservation or Stop wins while the first observer checks admission', async t => {
  const f = fixture(t);
  const input = request();
  const result = await f.driver().execute({ ...input, dispatchAllowed: async () => {
    await f.driver().execute(input);
    return true;
  } });
  assert.equal(result.text, 'answer');
  assert.deepEqual(f.events, ['start', 'observe']);

  const g = fixture(t);
  const target = wholeTurnTarget(input);
  await assert.rejects(g.host().claim(target, () => g.driver().stop(target)), { kind: 'stopped' });
  assert.deepEqual(g.events, ['stop']);
});

test('an injected host cannot skip the admission guard on a new reservation', async t => {
  const f = fixture(t);
  const host = f.host();
  host.claim = async () => ({ kind: 'reserved' });
  await assert.rejects(createWholeTurnDriver(host, f.runner).execute(request()), { kind: 'refused' });
  assert.deepEqual(f.events, []);
});

test('only canonical bounded text reaches settlement, callbacks and replay', async t => {
  const f = fixture(t);
  const marker = 'xoxb-' + 'a'.repeat(24);
  f.terminal.text = '  first\r\n' + marker + ' & second  ';
  const expected = 'first\n[credential redacted] & second';
  const host = f.host();
  const settle = host.settle;
  host.settle = async (target, value, answer) => {
    assert.equal(answer.text, expected);
    await settle(target, value, answer);
  };
  const observed: string[] = [];
  const input = request();
  const first = await createWholeTurnDriver(host, f.runner).execute({
    ...input, onSettlementObserved: result => observed.push(result.text),
  });
  assert.equal(first.text, expected);
  assert.deepEqual(observed, [expected]);
  assert(!String(f.read.get(wholeTurnTarget(input).key)?.body).includes(marker));
  assert.deepEqual(await f.driver().execute(input), first);
  assert.deepEqual(f.events, ['start', 'observe']);
});

test('the 4000 character budget applies after escaping and before recording success', async t => {
  const f = fixture(t);
  f.terminal.text = '&'.repeat(800);
  assert.equal((await f.driver().execute(request())).text, f.terminal.text);
  const g = fixture(t);
  const input = request();
  g.terminal.text = '&'.repeat(800) + 'x';
  await assert.rejects(g.driver().execute({ ...input, onSettlementObserved: () => assert.fail() }), { kind: 'unsupported' });
  const target = wholeTurnTarget(input);
  const saved = JSON.parse(String(g.read.get(target.key)?.body));
  assert.deepEqual(saved.checkpoint, { kind: 'rejected', receipt: receipt(target) });
  g.terminal.text = 'A changed answer';
  await assert.rejects(g.driver().execute(input), { kind: 'settlement_refused' });
  await assert.rejects(g.host().settle(target, receipt(target), g.terminal), { kind: 'settlement_refused' });
  assert.deepEqual(g.events, ['start', 'observe']);
});

test('a terminal refusal is receipt-bound, fenced, idempotent and subordinate to Stop', async t => {
  const f = fixture(t);
  const host = f.host();
  const target = wholeTurnTarget(request());
  const value = receipt(target);
  await host.claim(target, async () => {});
  await assert.rejects(host.reject(target, value), { kind: 'settlement_refused' });
  await host.recordReceipt(target, value);
  await assert.rejects(host.reject(target, { ...value, receiptId: 'other' }), { kind: 'settlement_refused' });
  await assert.rejects(host.reject({ ...target, fence: 2 }, value), /stale execution/);
  await host.reject(target, value);
  await host.reject(target, value);
  await assert.rejects(host.claim(target, async () => assert.fail()), { kind: 'settlement_refused' });
  await host.revoke(target);
  await assert.rejects(host.reject(target, value), { kind: 'stopped' });
  await assert.rejects(f.driver().execute(request()), { kind: 'stopped' });
});

test('a late observer with malformed terminal data cannot erase a winning settlement', async t => {
  const f = fixture(t);
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const slow = createWholeTurnDriver(f.host(), {
    ...f.runner, async observe() {
      waiting.resolve();
      await release.promise;
      return { ...f.terminal, text: ' ' };
    },
  }).execute(request());
  await waiting.promise;
  const accepted = await f.driver().execute(request());
  release.resolve();
  await assert.rejects(slow, { kind: 'settlement_refused' });
  assert.deepEqual(await f.driver().execute(request()), accepted);
  assert.deepEqual(f.events, ['start', 'observe']);
});

test('failure to record rejection keeps the original receipt and never authorizes another launch', async t => {
  const f = fixture(t);
  f.terminal.text = 'x'.repeat(4_001);
  const host = f.host();
  host.reject = async () => { throw new Error('journal unavailable'); };
  await assert.rejects(createWholeTurnDriver(host, f.runner).execute(request()), { kind: 'unavailable' });
  host.reject = async () => {
    throw Object.assign(new WholeTurnFailure('settlement_refused'), { message: 'private storage error' });
  };
  await assert.rejects(createWholeTurnDriver(host, f.runner).execute(request()),
    { kind: 'settlement_refused', message: 'Whole-turn settlement refused.' });
  await assert.rejects(f.driver().execute(request()), { kind: 'unsupported' });
  await assert.rejects(f.driver().execute(request()), { kind: 'settlement_refused' });
  assert.deepEqual(f.events, ['start', 'observe', 'observe', 'observe']);
});

test('replay refuses an unapproved body without reattaching and Stop still works', async t => {
  const f = fixture(t);
  const target = wholeTurnTarget(request());
  await f.driver().execute(request());
  const saved = JSON.parse(String(f.read.get(target.key)?.body));
  saved.checkpoint.answer.text = '  not canonical  ';
  f.save.run(target.key, JSON.stringify(saved));
  await assert.rejects(f.driver().execute(request()), { kind: 'settlement_refused' });
  await f.driver().stop(target);
  assert.equal(JSON.parse(String(f.read.get(target.key)?.body)).checkpoint.kind, 'stopped');
  assert.deepEqual(f.events, ['start', 'observe', 'stop']);
});

test('detachment or lost authority before the terminal write leaves the original receipt running', async t => {
  for (const valid of [true, false]) {
    for (const fault of ['detached', 'detached during authorization', 'lost authority']) {
      const f = fixture(t);
      const input = request();
      const controller = new AbortController();
      const observe = f.runner.observe;
      if (!valid) f.terminal.text = '&'.repeat(801);
      f.runner.observe = async (...args) => {
        if (fault === 'detached') controller.abort();
        if (fault === 'detached during authorization') f.active.duringLookup = async () => controller.abort();
        if (fault === 'lost authority') f.active.linked = false;
        return observe(...args);
      };
      await assert.rejects(f.driver().execute({ ...input, observationSignal: controller.signal }),
        fault === 'lost authority' ? { kind: 'authority' } : { name: 'AbortError' });
      const target = wholeTurnTarget(input);
      const saved = JSON.parse(String(f.read.get(target.key)?.body));
      assert.deepEqual(saved.checkpoint, { kind: 'running', receipt: receipt(target) });
      f.active.linked = true;
      f.active.duringLookup = async () => {};
      f.runner.observe = observe;
      if (valid) assert.equal((await f.driver().execute(input)).text, f.terminal.text);
      else await assert.rejects(f.driver().execute(input), { kind: 'unsupported' });
      assert.deepEqual(f.events, ['start', 'observe', 'observe']);
    }
  }
});

test('reading an absent or stopped completion never creates a reservation', async t => {
  const f = fixture(t);
  const target = wholeTurnTarget(request());
  const host = f.host();
  assert.equal(await host.readSettlement(target), undefined);
  assert.equal(f.read.get(target.key), undefined);
  await host.revoke(target);
  const stopped = f.read.get(target.key);
  await assert.rejects(host.readSettlement(target), { kind: 'stopped' });
  assert.deepEqual(f.read.get(target.key), stopped);
  assert.deepEqual(f.events, []);
});

test('the private pilot still executes and reattaches without workspace confirmation', async t => {
  const f = fixture(t);
  const host = f.host();
  const read = t.mock.method(host, 'readSettlement', async () => assert.fail('unexpected workspace lookup'));
  const pilot = createWholeTurnDriver(host, f.runner);
  assert.deepEqual(await pilot.execute(request()), await pilot.execute(request()));
  assert.deepEqual(f.events, ['start', 'observe']);
  assert.equal(read.mock.callCount(), 0);
});
