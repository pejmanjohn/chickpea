import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { antigravityModel, type WorkspaceTurnRoute } from '../src/config/whole-turn-selection.ts';
import { AlarmTurnBudgetYield } from '../src/slack/alarm-turn-drain.ts';
import { protectedWholeTurnHost, type ProtectedTurnOwner, type ProtectedTurnSlot } from '../src/slack/protected-whole-turn.ts';
import { slackReplyParts } from '../src/slack/reply-continuations.ts';
import {
  createWholeTurnDriver, createWorkspaceTurnDriver, readWorkspaceTurnUsage, wholeTurnTarget, workspaceTurnTarget,
  type WholeTurnHost, type WholeTurnInput, type WholeTurnRunner, type WholeTurnTarget,
} from '../src/slack/whole-turn-driver.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { protectedFixture } from './helpers/protected-whole-turn.ts';

type WorkspaceInput = WholeTurnInput<WorkspaceTurnRoute>;
type Authority = NonNullable<Awaited<ReturnType<WholeTurnHost['current']>>>;

function fixture(t: TestContext) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const pilot = protectedFixture(db);
  const input: WorkspaceInput = {
    ...pilot.input, requestedModel: antigravityModel,
    route: {
      ...pilot.input.route, version: 2, payer: 'workspace-subscription', selectionRevision: 'selection',
      surface: 'channel_thread', channelId: 'C1', threadTs: '123.456',
    },
    conversationKey: 'thread',
  };

  // Share the pilot's test key and scripted observer. Each admitted job has
  // its own slot, independent of both the coordinator and live authority.
  const slots = new Map<string, ProtectedTurnSlot>();
  const live = new Map<string, Authority>();
  const owner: ProtectedTurnOwner = {
    keys: pilot.owner.keys,
    transaction(target, operation, change) {
      assert.equal(operation, 'execute');
      const slot = slots.get(target.key);
      assert(slot);
      const { result, checkpoint } = change(slot, pilot.flags.now);
      if (checkpoint) slots.set(target.key, { ...slot, revision: slot.revision + 1, checkpoint });
      return result;
    },
  };
  function admit(job: WholeTurnInput | WorkspaceInput, target: WholeTurnTarget) {
    assert(!slots.has(target.key));
    const { route, turnId, conversationKey } = job;
    const authority: Authority = {
      route: { ...route }, target, turnId, conversationKey, actorId: route.memberId,
      ...(route.version === 1 ? { ownerId: route.memberId } : {}),
    };
    live.set(target.key, authority);
    slots.set(target.key, {
      target, installationId: route.installationId, deadline: pilot.flags.now + 60_000,
      updatedAt: pilot.flags.now, revision: 1, checkpoint: { kind: 'fresh' }, keyGeneration: 1,
    });
    return authority;
  }
  const runner: WholeTurnRunner = {
    ...pilot.runner,
    async start({ fence: _fence, ...address }) {
      pilot.events.push('start');
      return { ...address, receiptId: crypto.randomUUID() };
    },
  };
  const host = () => protectedWholeTurnHost(owner, async target => live.get(target.key), 15_000);
  const driver = () => createWorkspaceTurnDriver(host(), runner);
  return { input, pilot, admit, slots, host, runner, driver, legacy: () => createWholeTurnDriver(host(), runner) };
}

test('the pilot and workspace drivers reject each other’s records and share a single execution reservation', async t => {
  for (const legacyFirst of [true, false]) {
    const f = fixture(t);
    const { pilot, input } = f;
    const dm: WorkspaceInput = {
      ...input, conversationKey: pilot.input.conversationKey,
      route: { ...input.route, surface: 'direct_message', channelId: 'D1' },
    };
    const target = workspaceTurnTarget(dm);
    assert.equal(target.key, pilot.target.key);
    assert.notEqual(target.digest, pilot.target.digest);
    // Check the runtime schemas even when the caller supplies the expected model name.
    const asPilot = { ...pilot.input, route: dm.route as unknown as WholeTurnInput['route'] };
    const asWorkspace = { ...dm, route: pilot.input.route as unknown as WorkspaceTurnRoute };
    assert.throws(() => wholeTurnTarget(asPilot), { kind: 'invalid' });
    assert.throws(() => workspaceTurnTarget(asWorkspace), { kind: 'invalid' });
    await assert.rejects(f.legacy().execute(asPilot), { kind: 'invalid' });
    await assert.rejects(f.driver().execute(asWorkspace), { kind: 'invalid' });

    if (legacyFirst) f.admit(pilot.input, pilot.target);
    else f.admit(dm, target);
    const legacy = () => f.legacy().execute(pilot.input);
    const workspace = () => f.driver().execute(dm);
    const [first, second] = legacyFirst ? [legacy, workspace] as const : [workspace, legacy] as const;
    const result = await first();
    await assert.rejects(second(), { kind: 'conflict' });
    assert.deepEqual(await first(), result);
    assert.deepEqual(pilot.events, ['start', 'observe']);
  }
});

test('two members can use the same workspace profile in separate jobs and replay only their own answer', async t => {
  const f = fixture(t);
  const first = f.input;
  const second: WorkspaceInput = {
    ...first, turnId: 'follow-up', message: 'synthetic follow-up', route: { ...first.route, memberId: 'teammate' },
    execution: { runId: 'another-run', executionId: 'another-execution', fence: 1 },
  };
  const a = workspaceTurnTarget(first);
  const b = workspaceTurnTarget(second);
  assert.notEqual(a.key, b.key);
  assert.equal(a.profileGeneration, b.profileGeneration);
  f.admit(first, a);
  f.admit(second, b);
  const settlements: string[] = [];
  for (const job of [first, second]) {
    job.onSettlementObserved = result => settlements.push(result.text);
    f.pilot.flags.answer = 'reply for ' + job.route.memberId;
    const result = await f.driver().execute(job);
    assert.equal(result.requestedModel, antigravityModel);
    assert.equal(result.reportedUsage?.totalTokens, 3);
    assert.equal(result.text, f.pilot.flags.answer);
    assert.deepEqual(await f.driver().execute(job), result);
  }
  assert.equal((await f.driver().execute(first)).text, 'reply for member');
  assert.deepEqual(settlements, ['reply for member', 'reply for teammate']);
  assert.deepEqual(f.pilot.events, ['start', 'observe', 'start', 'observe']);
  for (const slot of f.slots.values()) {
    assert.partialDeepStrictEqual(slot.checkpoint, { kind: 'sealed' });
    assert(!JSON.stringify(slot).includes('reply for'));
  }
});

test('a changed requester, selection or audience cannot reuse a workspace settlement', async t => {
  const f = fixture(t);
  const { input } = f;
  const target = workspaceTurnTarget(input);
  const live = f.admit(input, target);
  let confirm: (() => Promise<void>) | undefined;
  await createWorkspaceTurnDriver(f.host(), f.runner, check => { confirm = check; }).execute(input);
  assert(confirm);
  await confirm();
  const saved = structuredClone(f.slots.get(target.key));
  for (const patch of [
    { memberId: 'other' }, { selectionRevision: 'changed' }, { profileGeneration: 'changed' },
    { channelId: 'C2' }, { threadTs: '123.457' }, { surface: 'direct_message' }, { agentId: 'other' },
  ] as const) {
    const route = { ...input.route, ...patch };
    const changed = { ...input, route };
    const other = workspaceTurnTarget(changed);
    assert.equal(other.key, target.key);
    assert.notEqual(other.digest, target.digest);
    await assert.rejects(f.driver().execute(changed), { kind: 'conflict' });
    live.route = route;
    await assert.rejects(confirm(), { kind: 'authority' });
    await assert.rejects(f.driver().execute(input), { kind: 'authority' });
    live.route = input.route;
  }
  live.actorId = 'other';
  await assert.rejects(f.driver().execute(input), { kind: 'authority' });
  assert.deepEqual(f.slots.get(target.key), saved);
  assert.deepEqual(f.pilot.events, ['start', 'observe']);
});

test('workspace authority is checked again after dispatch approval and before saving a reply', async t => {
  const f = fixture(t);
  const { input } = f;
  const target = workspaceTurnTarget(input);
  const live = f.admit(input, target);
  await assert.rejects(f.driver().execute({
    ...input, dispatchAllowed: async () => { live.actorId = 'another'; return true; },
  }), { kind: 'authority' });
  assert.deepEqual(f.pilot.events, []);
  assert.deepEqual(f.slots.get(target.key)?.checkpoint, { kind: 'fresh' });

  live.actorId = input.route.memberId;
  await assert.rejects(f.driver().execute({
    ...input,
    onObservationStarted: () => { live.route = { ...input.route, selectionRevision: 'changed' }; },
    onSettlementObserved: () => assert.fail('a changed selection cannot publish'),
  }), { kind: 'authority' });
  assert.partialDeepStrictEqual(f.slots.get(target.key)?.checkpoint, { kind: 'running' });
  assert.deepEqual(f.pilot.events, ['start', 'observe']);
});

test('workspace completion reads never reserve, observe or change an unfinished or refused slot', async t => {
  const f = fixture(t);
  const target = workspaceTurnTarget(f.input);
  f.admit(f.input, target);
  const host = f.host();
  const { fence: _fence, ...address } = target;
  const receipt = { ...address, receiptId: 'receipt' };
  const absent = async () => {
    const before = structuredClone(f.slots.get(target.key));
    assert.equal(await host.readSettlement(target), undefined);
    const order: string[] = [];
    assert.equal(await readWorkspaceTurnUsage({
      current: subject => { order.push('current'); return host.current(subject); },
      readSettlement: subject => { order.push('read'); return host.readSettlement(subject); },
    }, f.input), undefined);
    assert.deepEqual(order, ['current', 'read', 'current']);
    assert.deepEqual(f.slots.get(target.key), before);
  };
  await absent();
  assert.deepEqual(await host.claim(target, async () => {}), { kind: 'reserved' });
  await absent();
  await host.recordReceipt(target, receipt);
  await absent();
  await host.reject(target, receipt);
  const rejected = structuredClone(f.slots);
  await assert.rejects(host.readSettlement(target), { kind: 'settlement_refused' });
  await assert.rejects(readWorkspaceTurnUsage(host, f.input), { kind: 'settlement_refused' });
  assert.deepEqual(f.slots, rejected);
  assert.deepEqual(f.pilot.events, []);
});

test('workspace usage reads return only the original model and counts, including an unreported settlement', async t => {
  for (const [usage, completeness] of [
    [{ inputTokens: 1, outputTokens: 2, totalTokens: 3 }, 'complete'],
    [{ inputTokens: 1, outputTokens: null, totalTokens: null, cacheReadTokens: 2 }, 'partial'],
    [null, 'not_reported'],
  ] as const) {
    const f = fixture(t);
    f.admit(f.input, workspaceTurnTarget(f.input));
    const observe = f.runner.observe;
    const returnedModel = usage && f.input.route.model;
    f.runner.observe = async (...args) => ({ ...await observe(...args), returnedModel, usage });
    const { text: _text, ...expected } = await f.driver().execute(f.input);
    assert.deepEqual(expected, {
      requestedModel: antigravityModel, returnedModel: returnedModel && { provider: 'google', id: returnedModel },
      reportedUsage: usage, usageCompleteness: completeness,
    });
    const before = structuredClone(f.slots);
    const { current, readSettlement } = f.host();
    const unexpected = t.mock.fn(() => assert.fail('usage lookup called an execution callback'));
    const input = {
      ...f.input, dispatchAllowed: async () => unexpected(), onDispatchSent: unexpected,
      onObservationStarted: unexpected, onSettlementObserved: unexpected,
    };
    const lookup = () => readWorkspaceTurnUsage({ current, readSettlement }, input);
    assert.deepEqual(await lookup(), expected);
    const ring = f.pilot.flags.ring;
    f.pilot.flags.ring = undefined;
    await assert.rejects(lookup(), { kind: 'unavailable' });
    f.pilot.flags.ring = ring;
    assert.deepEqual(await lookup(), expected);
    assert.equal(unexpected.mock.callCount(), 0);
    assert.deepEqual(f.slots, before);
    assert.deepEqual(f.pilot.events, ['start', 'observe']);
  }
});

test('workspace usage reads require live authority and an active observer on both sides of the read', async t => {
  const f = fixture(t);
  const live = f.admit(f.input, workspaceTurnTarget(f.input));
  await f.driver().execute(f.input);
  const before = structuredClone(f.slots);
  const host = f.host();
  const readSettlement = t.mock.fn(host.readSettlement);
  await assert.rejects(readWorkspaceTurnUsage({
    current: async () => undefined, readSettlement,
  }, f.input), { kind: 'authority' });
  await assert.rejects(readWorkspaceTurnUsage({
    current: async () => { throw new Error('internal detail'); }, readSettlement,
  }, f.input), { kind: 'unavailable', message: 'Whole-turn runner unavailable.' });
  await assert.rejects(readWorkspaceTurnUsage({ current: host.current, readSettlement }, {
    ...f.input, observationSignal: AbortSignal.abort(),
  }), { name: 'AbortError' });
  assert.equal(readSettlement.mock.callCount(), 0);
  for (const change of [
    { actorId: 'other' }, { turnId: 'other' }, { route: { ...f.input.route, selectionRevision: 'changed' } },
  ]) {
    let authority = live;
    const order: string[] = [];
    await assert.rejects(readWorkspaceTurnUsage({
      current: async () => { order.push('current'); return authority; },
      async readSettlement(subject) {
        order.push('read');
        const saved = await host.readSettlement(subject);
        authority = { ...live, ...change };
        return saved;
      },
    }, f.input), { kind: 'authority' });
    assert.deepEqual(order, ['current', 'read', 'current']);
  }
  const controller = new AbortController();
  await assert.rejects(readWorkspaceTurnUsage({
    current: host.current,
    async readSettlement(subject) {
      const saved = await host.readSettlement(subject);
      controller.abort();
      return saved;
    },
  }, { ...f.input, observationSignal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(f.slots, before);
  assert.deepEqual(f.pilot.events, ['start', 'observe']);
});

test('workspace usage reads reject mismatched receipts and noncanonical saved replies', async t => {
  const f = fixture(t);
  const target = workspaceTurnTarget(f.input);
  f.admit(f.input, target);
  await f.driver().execute(f.input);
  const before = structuredClone(f.slots);
  const { current, readSettlement } = f.host();
  const saved = await readSettlement(target);
  assert(saved);
  await assert.rejects(readWorkspaceTurnUsage({
    current, readSettlement: async () => ({ ...saved, receipt: { ...saved.receipt, runnerId: 'other' } }),
  }, f.input), { kind: 'receipt' });
  await assert.rejects(readWorkspaceTurnUsage({
    current, readSettlement: async () => ({ ...saved, answer: { ...saved.answer, text: '  not canonical  ' } }),
  }, f.input), { kind: 'settlement_refused' });
  assert.deepEqual(f.slots, before);
  assert.deepEqual(f.pilot.events, ['start', 'observe']);
});

test('original and reattached workspace answers require the same saved receipt, result and live grant', async t => {
  const f = fixture(t);
  const host = f.host();
  const target = workspaceTurnTarget(f.input);
  const live = f.admit(f.input, target);
  const checks: Array<() => Promise<void>> = [];
  const driver = createWorkspaceTurnDriver(host, f.runner, check => checks.push(check));
  const first = await driver.execute(f.input);
  assert.deepEqual(await driver.execute(f.input), first);
  assert.equal(checks.length, 2);
  const before = structuredClone(f.slots.get(target.key));
  const read = host.readSettlement.bind(host);
  for (const confirm of checks) {
    await confirm();
    const saved = await read(target);
    assert(saved);
    const { receipt, answer } = saved;
    for (const change of [
      undefined,
      { ...saved, receipt: { ...receipt, receiptId: 'other' } },
      { ...saved, answer: { ...answer, text: 'different' } },
      { ...saved, answer: { ...answer, returnedModel: 'gemini-4-neon' as const } },
      { ...saved, answer: { ...answer, usage: null } },
    ]) {
      host.readSettlement = async () => change;
      await assert.rejects(confirm(), { kind: 'settlement_refused' });
    }
    host.readSettlement = async subject => {
      const value = await read(subject);
      live.actorId = 'other';
      return value;
    };
    await assert.rejects(confirm(), { kind: 'authority' });
    live.actorId = f.input.route.memberId;
    host.readSettlement = read;
  }
  assert.deepEqual(f.slots.get(target.key), before);
  f.pilot.flags.now += 15_000;
  await assert.rejects(checks[0]!(), { kind: 'authority' });
  assert.deepEqual(f.pilot.events, ['start', 'observe']);
});

test('one full Markdown answer survives protected settlement, usage lookup, delivery and replay', async t => {
  const f = fixture(t);
  const target = workspaceTurnTarget(f.input);
  f.admit(f.input, target);
  const checks: Array<() => Promise<void>> = [];
  const execute = () => createWorkspaceTurnDriver(f.host(), f.runner, confirm => checks.push(confirm)).execute(f.input);
  const answer = '🌱' + '庭'.repeat(11_993) + '&';
  f.pilot.flags.answer = '  ' + answer + '\r\n';
  const { text, ...usage } = await execute();
  assert.equal(text, answer);
  assert.deepEqual(slackReplyParts(text, 'markdown'), [answer]);
  assert.deepEqual(await readWorkspaceTurnUsage(f.host(), f.input), usage);
  assert.deepEqual(await execute(), { text, ...usage });
  assert.equal(checks.length, 2);
  for (const confirm of checks) await confirm();
  assert.deepEqual(f.pilot.events, ['start', 'observe']);
});

test('workspace normalization is stable for the ordinary presenter and rechecked on observation', async t => {
  const f = fixture(t);
  const target = workspaceTurnTarget(f.input);
  f.admit(f.input, target);
  const host = f.host();
  const url = 'https://example.com/gardens';
  f.pilot.flags.answer = '**' + url + '**\r\n@here';
  const expected = url + '\n@\u2060here';
  const first = await f.driver().execute(f.input);
  assert.equal(first.text, expected);
  assert.deepEqual(await f.driver().execute(f.input), first);
  const saved = await host.readSettlement(target);
  assert(saved);
  // Even a short record valid as literal text has to be canonical Markdown.
  const changed = { ...saved, answer: { ...saved.answer, text: '**' + url + '**' } };
  await assert.rejects(readWorkspaceTurnUsage({
    current: host.current, readSettlement: async () => changed,
  }, f.input), { kind: 'settlement_refused' });
  await assert.rejects(createWorkspaceTurnDriver({
    ...host, claim: async () => changed,
  }, f.runner).execute(f.input), { kind: 'settlement_refused' });
  assert.deepEqual(f.pilot.events, ['start', 'observe']);
});

test('a workspace answer that cannot fit one message or its checkpoint is never shortened or retried', async t => {
  for (const text of [
    '&'.repeat(2_400) + 'x',
    '# Header\n' + 'x'.repeat(11_900),
    '# Heading\n'.repeat(41),
    'start' + '\u001f'.repeat(8_000),
  ]) {
    const f = fixture(t);
    const target = workspaceTurnTarget(f.input);
    f.admit(f.input, target);
    f.pilot.flags.answer = text;
    const execute = () => createWorkspaceTurnDriver(f.host(), f.runner, () => assert.fail()).execute({
      ...f.input, onSettlementObserved: () => assert.fail(),
    });
    await assert.rejects(execute(), { kind: 'unsupported' });
    assert.partialDeepStrictEqual(f.slots.get(target.key)?.checkpoint, { kind: 'rejected' });
    await assert.rejects(execute(), { kind: 'settlement_refused' });
    assert.deepEqual(f.pilot.events, ['start', 'observe']);
  }
});

test('a bounded original workspace execution can seal through an alarm yield without releasing the answer', async t => {
  for (const cut of ['receipt', 'observe', 'authority', 'cancel', 'ordinary', 'stop']) {
    const f = fixture(t);
    const signal = new AbortController();
    const target = workspaceTurnTarget(f.input);
    const live = f.admit(f.input, target);
    const host = f.host();
    const observe = f.runner.observe;
    const before = t.mock.fn();
    const observed = t.mock.fn();
    const reason = new AlarmTurnBudgetYield();
    let forwarded: boolean | undefined;
    const runner: WholeTurnRunner = {
      ...f.runner, ...(cut !== 'ordinary' && { settleOnAlarmYield: true as const }),
      async observe(...args) {
        if (cut !== 'receipt') signal.abort(cut === 'cancel' ? new Error('Cancelled') : reason);
        forwarded = args[2]?.aborted;
        if (cut === 'authority') live.actorId = 'different';
        if (cut === 'stop') f.slots.get(target.key)!.checkpoint = { kind: 'stopped' };
        return observe(...args);
      },
    };
    const driver = createWorkspaceTurnDriver(host, runner, before);
    const result = driver.execute({
      ...f.input, observationSignal: signal.signal,
      onDispatchSent() { if (cut === 'receipt') signal.abort(reason); },
      onSettlementObserved: observed,
    });
    await assert.rejects(result, error => {
      if (cut === 'stop' || cut === 'authority') {
        return error instanceof Error && 'kind' in error && error.kind === (cut === 'stop' ? 'stopped' : 'authority');
      }
      return error === signal.signal.reason;
    });
    assert.equal(forwarded, cut === 'cancel' || cut === 'ordinary', cut);
    assert.equal(observed.mock.callCount(), 0);
    assert.equal(before.mock.callCount(), 0);
    assert.deepEqual(f.pilot.events, ['start', 'observe']);
    if (cut === 'stop') {
      await assert.rejects(host.readSettlement(target), { kind: 'stopped' });
      continue;
    }
    const saved = await host.readSettlement(target);
    assert.equal(!!saved, cut === 'receipt' || cut === 'observe', cut);
  }
});

test('a reattached observer yields normally even on the isolated runner', async t => {
  const f = fixture(t);
  const host = f.host();
  const target = workspaceTurnTarget(f.input);
  f.admit(f.input, target);
  const signal = new AbortController();
  const reason = new AlarmTurnBudgetYield();
  const runner: WholeTurnRunner = {
    ...f.runner, settleOnAlarmYield: true,
    async observe(...args) {
      signal.abort(reason);
      return f.runner.observe(...args);
    },
  };
  const driver = createWorkspaceTurnDriver(host, runner);
  assert.equal((await host.claim(target, async () => {})).kind, 'reserved');
  await host.recordReceipt(target, await runner.start(target, f.input.message));
  await assert.rejects(driver.execute({ ...f.input, observationSignal: signal.signal }), error => error === reason);
  assert.equal(await host.readSettlement(target), undefined);
  assert.deepEqual(f.pilot.events, ['start', 'observe']);
});
