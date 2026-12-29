import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { antigravityModel, type WorkspaceTurnRoute } from '../src/config/whole-turn-selection.ts';
import { protectedWholeTurnHost, type ProtectedTurnOwner, type ProtectedTurnSlot } from '../src/slack/protected-whole-turn.ts';
import {
  confirmWorkspaceReply, createWholeTurnDriver, createWorkspaceTurnDriver, wholeTurnTarget, workspaceTurnTarget,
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
  return { input, pilot, admit, slots, host, driver, legacy: () => createWholeTurnDriver(host(), runner) };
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
  await f.driver().execute(input);
  const confirm = confirmWorkspaceReply(f.host(), input);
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
