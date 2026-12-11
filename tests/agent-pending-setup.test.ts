/**
 * Starting the schedules that wait on an Agent a recipe created
 * (docs/design/agent-recipes.md, "Setup that waits on the Agent"): the checks
 * a start makes, the fenced activation, reconcile, cancel, and the serialized
 * changes, with the archive and the delete.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  AgentPendingSetupError,
  cancelAgentPendingSetupStart,
  changeAgentPendingSetup,
  readAgentPendingSetupView,
  startAgentPendingSetup,
  type AgentPendingSetupDependencies,
  type AgentPendingSetupRefusal,
} from '../src/management/agent-pending-setup.ts';
import { RoutineStateError } from '../src/routines/types.ts';
import {
  ADMIN, AGENT, BYSTANDER, CHANNEL, CREATOR, HOUR, OTHER_CHANNEL, SERVICE, START, WORKSPACE,
  recipeKit, waitingSetup, type RecipeKit,
} from './helpers/agent-recipe-setup.ts';

const creator = { membershipId: CREATOR };
const WEEKLY = 'Weekly report';
const CHANGES = 'Change watch';

const refuses = (code: AgentPendingSetupRefusal) => (error: unknown) =>
  error instanceof AgentPendingSetupError && error.code === code;

/** Every live routine as `name:state:channel`, so a duplicate or a stray shows. */
function live(kit: RecipeKit): string[] {
  return kit.routineLogic.listRoutines(WORKSPACE)
    .filter((routine) => routine.deletedAt === null)
    .map((routine) => `${routine.name}:${routine.state}:${routine.channelId}`)
    .sort();
}

function waitingKeys(kit: RecipeKit): string[] {
  const stored = kit.stored();
  return stored ? (JSON.parse(stored) as { schedules: Array<{ key: string }> }).schedules.map(({ key }) => key) : [];
}

function unresolved(kit: RecipeKit): { id: string; schedules: Array<{ key: string; scheduleId: string }> } | undefined {
  const stored = kit.stored();
  return stored ? JSON.parse(stored).activation : undefined;
}

/** A waiting entry never has a live schedule behind it, and no schedule has two live routines. */
function assertNoneBehindAWaitingEntry(kit: RecipeKit): void {
  const routines = kit.routineLogic.listRoutines(WORKSPACE).filter((routine) => routine.deletedAt === null);
  const names = new Map([['weekly', WEEKLY], ['changes', CHANGES]]);
  for (const key of waitingKeys(kit)) {
    assert.deepEqual(routines.filter((routine) => routine.name === names.get(key) && routine.state === 'active'), [], `${key} waits and is live`);
  }
  for (const name of names.values()) {
    assert.ok(routines.filter((routine) => routine.name === name).length <= 1, `${name} has more than one routine`);
  }
  // Nothing is due while it is not active.
  assert.deepEqual(routines.filter((routine) => routine.state !== 'active' && routine.nextRunAt !== null), []);
}

function claimed(kit: RecipeKit, now: number): string[] {
  kit.at(now);
  return kit.routineLogic.claimDueSchedules({ now, owner: 'test', limit: 25 }).runs.map(({ routineId }) => routineId);
}

/** Dependencies whose start throws at a step, as a worker that died there. */
function crashingAt(kit: RecipeKit, step: 'recorded' | 'saved', key?: string): AgentPendingSetupDependencies {
  return {
    ...kit.dependencies,
    betweenSteps: (reached, scheduleKey) => {
      if (reached === step && (key === undefined || scheduleKey === key)) throw new Error('worker stopped');
    },
  };
}

/** Dependencies whose start waits at a step until it is released. */
function stallingAt(kit: RecipeKit, step: 'recorded' | 'saved', key?: string) {
  let release!: () => void;
  let arrive!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const arrived = new Promise<void>((resolve) => { arrive = resolve; });
  let stalled = false;
  const dependencies: AgentPendingSetupDependencies = {
    ...kit.dependencies,
    betweenSteps: async (reached, scheduleKey) => {
      if (stalled || reached !== step || (key !== undefined && scheduleKey !== key)) return;
      stalled = true;
      arrive();
      await released;
    },
  };
  return { dependencies, arrived, release };
}

/** An Agent a recipe created, in its Channel, with its account connected. */
async function readyKit(options: { connected?: boolean; joined?: boolean } = {}): Promise<RecipeKit> {
  const kit = recipeKit();
  await kit.create();
  if (options.joined !== false) await kit.join();
  if (options.connected !== false) await kit.connect();
  return kit;
}

const start = (kit: RecipeKit, dependencies = kit.dependencies) => startAgentPendingSetup(dependencies, AGENT, creator);

// Waiting.

test('nothing runs and nothing is saved while a schedule waits, and joining a Channel starts none', async () => {
  const kit = recipeKit();
  await kit.create();
  assert.deepEqual(live(kit), []);
  await kit.join();
  await kit.join(OTHER_CHANNEL);
  await kit.connect();
  assert.deepEqual(live(kit), []);
  assert.deepEqual(kit.references(), []);
  assert.deepEqual(claimed(kit, START + 30 * 24 * HOUR), []);
  assert.deepEqual(waitingKeys(kit), ['weekly', 'changes']);
});

// A start.

test('the creator\'s start makes each waiting schedule one live Channel routine that runs as the creator', async () => {
  const kit = await readyKit();
  const result = await start(kit);
  assert.deepEqual(result.started, ['weekly', 'changes']);
  // No schedule waits and the account is connected, so the record is cleared.
  assert.equal(result.pendingSetup, null);
  assert.equal(kit.stored(), null);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`, `${WEEKLY}:active:${CHANNEL}`]);

  const routines = kit.routineLogic.listRoutines(WORKSPACE);
  const weekly = routines.find(({ name }) => name === WEEKLY)!;
  const changes = routines.find(({ name }) => name === CHANGES)!;
  assert.equal(weekly.destination.kind, 'channel');
  assert.equal(weekly.taskText, 'Post the weekly report.');
  assert.equal(weekly.scheduleInput, '0 9 * * 1');
  assert.equal(weekly.timezone, 'UTC');
  assert.equal(weekly.outputPolicy, 'post');
  assert.equal(changes.outputPolicy, 'post_on_change');
  assert.equal(weekly.creatorUserId, 'user_recipe_creator');
  assert.ok(weekly.nextRunAt! > START);
  const references = new Map(kit.references().map((reference) => [reference.scheduleId, reference]));
  for (const routine of [weekly, changes]) {
    const reference = references.get(routine.id)!;
    assert.equal(reference.state, 'active');
    assert.equal(reference.agentId, AGENT);
    assert.equal(reference.channelId, CHANNEL);
    assert.equal(reference.destinationKind, 'channel');
    assert.equal(reference.createdByMembershipId, CREATOR);
    assert.equal(reference.runsAsMembershipId, CREATOR);
    assert.equal(reference.boundRoutineVersion, routine.version);
  }
  assert.deepEqual(references.get(weekly.id)!.requiredConnectionAccountIds, ['connection_recipe_linear']);
  assert.deepEqual(references.get(changes.id)!.requiredConnectionAccountIds, []);
  assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM routine_pending_authority')?.count), 0);

  // The scheduler now claims them, as it does any schedule.
  assert.deepEqual(claimed(kit, changes.nextRunAt!), [changes.id]);
  // A second press finds nothing waiting and makes nothing.
  assert.deepEqual(await start(kit), { started: [], pendingSetup: null });
  assert.equal(kit.routineLogic.listRoutines(WORKSPACE).length, 2);
});

test('a schedule whose account is not connected stays waiting, and the record says which account it needs', async () => {
  const kit = await readyKit({ connected: false });
  const first = await start(kit);
  assert.deepEqual(first.started, ['changes']);
  assert.deepEqual(first.pendingSetup?.schedules.map(({ key, needs }) => [key, needs]),
    [['weekly', [{ service: SERVICE, state: 'not_connected' }]]]);
  assert.deepEqual(first.pendingSetup?.services, [{ service: SERVICE, required: true, state: 'not_connected' }]);
  assert.equal(first.pendingSetup?.starting, false);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
  assertNoneBehindAWaitingEntry(kit);

  // Two connections of the service: the schedule still waits, because no account is ever chosen for the member.
  await kit.connect('connection_recipe_linear_a');
  await kit.connect('connection_recipe_linear_b');
  const ambiguous = await start(kit);
  assert.deepEqual(ambiguous.started, []);
  assert.deepEqual(ambiguous.pendingSetup?.schedules[0]?.needs, [{ service: SERVICE, state: 'ambiguous' }]);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
});

test('once the account is connected, the next start makes the schedule that waited on it', async () => {
  const kit = await readyKit({ connected: false });
  await start(kit);
  await kit.connect();
  const second = await start(kit);
  assert.deepEqual(second.started, ['weekly']);
  assert.equal(second.pendingSetup, null);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`, `${WEEKLY}:active:${CHANNEL}`]);
});

test('a waiting schedule never falls back to a DM', async () => {
  const kit = recipeKit();
  const { channelId: _noChannel, ...withoutChannel } = waitingSetup();
  await kit.create(withoutChannel);
  await kit.connect();
  await assert.rejects(() => start(kit), refuses('channel_unavailable'));
  assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE), []);
});

// Who may start, and where.

test('only the Agent\'s creator reads, starts or changes the record, while their membership is active', async () => {
  const kit = await readyKit();
  const stored = kit.stored();
  // An Admin may edit any Agent, and still does not start another member's schedules.
  for (const membershipId of [ADMIN, BYSTANDER, 'membership_unknown']) {
    const actor = { membershipId };
    await assert.rejects(() => readAgentPendingSetupView(kit.dependencies, AGENT, actor), refuses('forbidden'));
    await assert.rejects(() => startAgentPendingSetup(kit.dependencies, AGENT, actor), refuses('forbidden'));
    await assert.rejects(() => changeAgentPendingSetup(kit.dependencies, AGENT, actor, { kind: 'dismiss' }), refuses('forbidden'));
  }
  kit.people.get(CREATOR)!.status = 'suspended';
  await assert.rejects(() => start(kit), refuses('forbidden'));
  await assert.rejects(() => readAgentPendingSetupView(kit.dependencies, AGENT, creator), refuses('forbidden'));
  assert.equal(kit.stored(), stored);
  assert.deepEqual(live(kit), []);
  await assert.rejects(() => startAgentPendingSetup(kit.dependencies, 'agent_missing', creator), refuses('not_found'));
});

test('a start is refused, and writes nothing, unless the Agent answers in the Channel and the creator may post there', async () => {
  const cases: Array<[AgentPendingSetupRefusal, (kit: RecipeKit) => Promise<unknown> | void]> = [
    ['agent_not_in_channel', (kit) => kit.config.deleteAgentChannelGrant(WORKSPACE, CHANNEL, AGENT)],
    ['agent_unavailable', (kit) => kit.config.updateAgent(AGENT, { enabled: false })],
    ['channel_unavailable', (kit) => { kit.views.set(`${CHANNEL}:U0CREATOR`, 'hidden'); }],
    ['slack_unavailable', (kit) => { kit.views.set(CHANNEL, 'unavailable'); }],
    ['channel_unavailable', async (kit) => {
      const channel = (await kit.config.getChannel(WORKSPACE, CHANNEL))!;
      await kit.config.putChannel({ ...channel, lifecycle: 'archived' });
    }],
  ];
  for (const [code, arrange] of cases) {
    const kit = await readyKit();
    await arrange(kit);
    const stored = kit.stored();
    await assert.rejects(() => start(kit), refuses(code), code);
    assert.equal(kit.stored(), stored, code);
    assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE), [], code);
  }
  const kit = await readyKit();
  await assert.rejects(
    () => start(kit, { ...kit.dependencies, schedulingAvailable: () => false }),
    refuses('scheduling_unavailable'),
  );
  assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE), []);
});

test('the Channel is checked with Slack on every start, for the creator', async () => {
  const kit = await readyKit({ connected: false });
  await start(kit);
  const reads = kit.slack.reads;
  await kit.connect();
  kit.views.set(`${CHANNEL}:U0CREATOR`, 'hidden');
  await assert.rejects(() => start(kit), refuses('channel_unavailable'));
  assert.ok(kit.slack.reads > reads);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
});

// The inactive routine: the probe, on the routine a start really saves.

test('the routine a start saves is in pending_authority with a Channel destination, and never runs until its last step', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  assert.deepEqual(live(kit), [`${WEEKLY}:pending_authority:${CHANNEL}`]);
  const waiting = kit.routineLogic.listRoutines(WORKSPACE)[0]!;
  assert.equal(waiting.destination.kind, 'channel');
  assert.equal(waiting.nextRunAt, null);
  assert.equal(kit.references()[0]!.state, 'active');
  assertNoneBehindAWaitingEntry(kit);

  for (const now of [START + HOUR, START + 8 * 24 * HOUR, START + 400 * 24 * HOUR]) assert.deepEqual(claimed(kit, now), []);
  const stateRefusal = (code: string) => (error: unknown) => error instanceof RoutineStateError && error.code === code;
  for (const triggerSource of ['schedule', 'run_now'] as const) {
    assert.throws(() => kit.routineLogic.createOccurrence({
      runId: `rrun_${triggerSource}`,
      idempotencyKey: `occurrence:${triggerSource}`,
      routineId: waiting.id,
      routineVersion: waiting.version,
      scheduledFor: START + HOUR,
      triggerSource,
      requestedBy: triggerSource === 'run_now' ? 'user_recipe_creator' : null,
      queuedAt: START + HOUR,
      deadlineAt: START + 2 * HOUR,
    }), stateRefusal('routine_state_ineligible'));
  }
  kit.routineLogic.markDueNow(waiting.id, START);
  assert.equal(kit.routineLogic.getRoutine(waiting.id)!.nextRunAt, null);
  const control = (action: 'resume' | 'disable', version: number) => kit.routineLogic.control({
    routineId: waiting.id, expectedVersion: version, action, actorId: 'user_recipe_creator', actorClass: 'member',
    idempotencyKey: `control:${action}:${version}`,
  });
  assert.throws(() => control('resume', waiting.version), stateRefusal('routine_transition_invalid'));
  // Turning it off and on again is not a way around its start.
  const disabled = control('disable', waiting.version);
  assert.throws(() => control('resume', disabled.version), stateRefusal('routine_transition_invalid'));
  assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM routine_runs')?.count), 0);

  // The start cannot finish a routine someone turned off: it is released, and the schedule waits again.
  kit.at(START);
  const view = await readAgentPendingSetupView(kit.dependencies, AGENT, creator);
  assert.deepEqual(view?.schedules.map(({ key }) => key), ['weekly']);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
  assert.deepEqual(kit.references().map(({ scheduleId }) => scheduleId),
    kit.routineLogic.listRoutines(WORKSPACE).filter(({ deletedAt }) => deletedAt === null).map(({ id }) => id));
});

test('a schedule that starts long after its routine was saved runs next after the start, not at a time already past', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  const later = START + 21 * 24 * HOUR;
  kit.at(later);
  await start(kit);
  for (const routine of kit.routineLogic.listRoutines(WORKSPACE)) {
    assert.equal(routine.state, 'active');
    assert.ok(routine.nextRunAt! > later, routine.name);
  }
  assert.deepEqual(claimed(kit, later), []);
});

// A start that stops part way.

for (const [stopped, expectBefore] of [
  ['recorded', []],
  ['saved', [`${CHANGES}:pending_authority:${CHANNEL}`]],
] as const) {
  const stoppedKit = async () => {
    // `weekly` has no account yet, so the start holds `changes` alone.
    const kit = await readyKit({ connected: false });
    await assert.rejects(() => start(kit, crashingAt(kit, stopped)), /worker stopped/);
    assert.deepEqual(live(kit), expectBefore);
    assert.deepEqual(unresolved(kit)?.schedules.map(({ key }) => key), ['changes']);
    assertNoneBehindAWaitingEntry(kit);
    assert.deepEqual(claimed(kit, START + 3 * 24 * HOUR), []);
    kit.at(START);
    return kit;
  };

  test(`a start stopped after "${stopped}": pressing again finishes it with one routine`, async () => {
    const kit = await stoppedKit();
    const again = await start(kit);
    assert.deepEqual(again.started, ['changes']);
    assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
    assert.equal(unresolved(kit), undefined);
    assertNoneBehindAWaitingEntry(kit);
    await start(kit);
    assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
  });

  test(`a start stopped after "${stopped}": a read finishes it`, async () => {
    const kit = await stoppedKit();
    const view = await readAgentPendingSetupView(kit.dependencies, AGENT, creator);
    assert.deepEqual(view?.schedules.map(({ key }) => key), ['weekly']);
    assert.equal(view?.starting, false);
    assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
    assertNoneBehindAWaitingEntry(kit);
  });

  test(`a start stopped after "${stopped}": choosing another Channel moves only what still waits`, async () => {
    const kit = await stoppedKit();
    await kit.join(OTHER_CHANNEL);
    const changed = await changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'channel', channelId: OTHER_CHANNEL });
    // The start had frozen the first Channel: its schedule went live there and keeps where it posts.
    assert.deepEqual(changed.startedBeforeChange, ['changes']);
    assert.equal(changed.pendingSetup?.channel?.id, OTHER_CHANNEL);
    assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
    await kit.connect();
    assert.deepEqual((await start(kit)).started, ['weekly']);
    assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`, `${WEEKLY}:active:${OTHER_CHANNEL}`]);
    assertNoneBehindAWaitingEntry(kit);
  });

  test(`a start stopped after "${stopped}": removing a schedule applies only to one that still waits`, async () => {
    const kit = await stoppedKit();
    // Reconcile made it live first, so it is an ordinary schedule now and is not removed here.
    await assert.rejects(
      () => changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'remove_schedule', key: 'changes' }),
      refuses('not_found'),
    );
    assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
    const removed = await changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'remove_schedule', key: 'weekly' });
    assert.deepEqual(removed.pendingSetup?.schedules, []);
    await kit.connect();
    assert.deepEqual(await start(kit), { started: [], pendingSetup: null });
    assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
  });

  test(`a start stopped after "${stopped}": cancelling leaves nothing behind, and the schedule waits again`, async () => {
    const kit = await stoppedKit();
    const cancelled = await cancelAgentPendingSetupStart(kit.dependencies, AGENT);
    assert.equal(cancelled.pendingSetup?.activation, undefined);
    assert.deepEqual(cancelled.pendingSetup?.schedules.map(({ key }) => key), ['weekly', 'changes']);
    assert.deepEqual(live(kit), []);
    assert.deepEqual(kit.references(), []);
    assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM routine_pending_authority')?.count), 0);
    // Cancelling again changes nothing.
    assert.deepEqual(await cancelAgentPendingSetupStart(kit.dependencies, AGENT), cancelled);
    // The next start is a new one, with a routine of its own.
    assert.deepEqual((await start(kit)).started, ['changes']);
    assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
  });
}

test('a start whose check now fails is released: its inactive routine goes and its schedule waits', async () => {
  const arrangements: Array<[string, (kit: RecipeKit) => Promise<unknown> | void]> = [
    ['the Agent left the Channel', (kit) => kit.config.deleteAgentChannelGrant(WORKSPACE, CHANNEL, AGENT)],
    ['the Agent was turned off', (kit) => kit.config.updateAgent(AGENT, { enabled: false })],
    ['the creator may no longer post there', (kit) => { kit.views.set(`${CHANNEL}:U0CREATOR`, 'hidden'); }],
  ];
  for (const [why, arrange] of arrangements) {
    const kit = await readyKit();
    await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
    await arrange(kit);
    const view = await readAgentPendingSetupView(kit.dependencies, AGENT, creator);
    assert.deepEqual(view?.schedules.map(({ key }) => key), ['weekly', 'changes'], why);
    assert.equal(view?.starting, false, why);
    assert.deepEqual(live(kit), [], why);
    assert.deepEqual(kit.references(), [], why);
  }
});

test('a start whose frozen account stopped being usable releases that schedule and finishes the rest', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  const binding = (await kit.config.listAgentConnectionBindings(AGENT))[0]!;
  await kit.config.putAgentConnectionBinding({ ...binding, enabled: false });
  const view = await readAgentPendingSetupView(kit.dependencies, AGENT, creator);
  assert.deepEqual(view?.schedules.map(({ key, needs }) => [key, needs]), [['weekly', [{ service: SERVICE, state: 'not_connected' }]]]);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
  assert.deepEqual(kit.references().map(({ channelId, state }) => [channelId, state]), [[CHANNEL, 'active']]);
  assertNoneBehindAWaitingEntry(kit);
});

test('when Slack cannot confirm the Channel, an unresolved start stays as it is and no change is made behind it', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  kit.views.set(CHANNEL, 'unavailable');
  const view = await readAgentPendingSetupView(kit.dependencies, AGENT, creator);
  assert.equal(view?.starting, true);
  assert.deepEqual(live(kit), [`${WEEKLY}:pending_authority:${CHANNEL}`]);
  // Each change is refused while the start remains.
  for (const change of [
    { kind: 'channel', channelId: OTHER_CHANNEL }, { kind: 'remove_schedule', key: 'weekly' }, { kind: 'dismiss' },
  ] as const) {
    await assert.rejects(() => changeAgentPendingSetup(kit.dependencies, AGENT, creator, change), refuses('conflict'));
  }
  assert.deepEqual((await start(kit)).started, []);
  assert.deepEqual(live(kit), [`${WEEKLY}:pending_authority:${CHANNEL}`]);

  kit.views.delete(CHANNEL);
  assert.deepEqual((await start(kit)).started, ['weekly', 'changes']);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`, `${WEEKLY}:active:${CHANNEL}`]);
});

// The fence.

test('a worker that stalled between steps and wakes after its start was cancelled and replaced leaves nothing behind', async () => {
  const kit = await readyKit();
  await kit.join(OTHER_CHANNEL);
  // The first worker saves `weekly` inactive in the first Channel, then stalls before activating it.
  const stalled = stallingAt(kit, 'saved', 'weekly');
  const first = start(kit, stalled.dependencies);
  await stalled.arrived;
  const firstStart = unresolved(kit)!;
  assert.deepEqual(live(kit), [`${WEEKLY}:pending_authority:${CHANNEL}`]);

  // Its start is cancelled, the creator chooses another Channel, and a second start finishes there.
  await cancelAgentPendingSetupStart(kit.dependencies, AGENT);
  assert.deepEqual(live(kit), []);
  await changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'channel', channelId: OTHER_CHANNEL });
  assert.deepEqual((await start(kit)).started, ['weekly', 'changes']);
  const finished = [`${CHANGES}:active:${OTHER_CHANNEL}`, `${WEEKLY}:active:${OTHER_CHANNEL}`];
  assert.deepEqual(live(kit), finished);
  const references = kit.references();

  // The stalled worker wakes with the first start's frozen values.
  stalled.release();
  const late = await first;
  assert.deepEqual(late.pendingSetup, null);
  assert.deepEqual(live(kit), finished, 'exactly one routine for each schedule, where the second start put it');
  assert.deepEqual(kit.references(), references);
  assert.equal(kit.stored(), null);
  assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM routine_pending_authority')?.count), 0);
  // No routine of the first start survives, and none of them ever posts to the first Channel.
  for (const { scheduleId } of firstStart.schedules) {
    const routine = kit.routineLogic.getRoutine(scheduleId);
    assert.ok(!routine || routine.deletedAt !== null, scheduleId);
    assert.equal(await kit.config.getAgentScheduleReference(scheduleId), undefined);
  }
  assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE, CHANNEL).filter(({ deletedAt }) => deletedAt === null), []);
});

test('each step of a start that was cancelled or replaced is refused by the store and writes nothing', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  const stale = unresolved(kit)!;
  const weekly = stale.schedules.find(({ key }) => key === 'weekly')!;
  const changes = stale.schedules.find(({ key }) => key === 'changes')!;
  await cancelAgentPendingSetupStart(kit.dependencies, AGENT);
  // A second start is recorded and stops before it saves anything.
  await assert.rejects(() => start(kit, crashingAt(kit, 'recorded')), /worker stopped/);
  const current = unresolved(kit)!;
  assert.notEqual(current.id, stale.id);
  const before = { stored: kit.stored(), routines: kit.routineLogic.listRoutines(WORKSPACE), references: kit.references() };
  const unchanged = () => {
    assert.equal(kit.stored(), before.stored);
    assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE), before.routines);
    assert.deepEqual(kit.references(), before.references);
  };

  const fence = { agentId: AGENT, activationId: stale.id };
  for (const { key, scheduleId } of [weekly, changes]) {
    const step = { ...fence, scheduleKey: key, routineId: scheduleId };
    assert.deepEqual(await kit.routines.saveRecipeRoutineInactive({ ...step, workspaceId: WORKSPACE, actorUserId: 'user_recipe_creator' }), { outcome: 'fenced' });
    assert.deepEqual(await kit.routines.activateRecipeRoutine(step), { outcome: 'fenced' });
    unchanged();
  }
  assert.deepEqual(await kit.routines.releaseRecipeRoutines(fence), { outcome: 'fenced' });
  assert.deepEqual(await kit.routines.releaseRecipeRoutines({ ...fence, scheduleKeys: ['weekly'] }), { outcome: 'fenced' });
  unchanged();

  // The current start's ID with the old start's routine, or with a schedule it does not list, is fenced too.
  const mixed = { agentId: AGENT, activationId: current.id, scheduleKey: 'weekly', routineId: weekly.scheduleId };
  assert.deepEqual(await kit.routines.saveRecipeRoutineInactive({ ...mixed, workspaceId: WORKSPACE, actorUserId: 'user_recipe_creator' }), { outcome: 'fenced' });
  assert.deepEqual(await kit.routines.activateRecipeRoutine(mixed), { outcome: 'fenced' });
  assert.deepEqual(
    await kit.routines.activateRecipeRoutine({ ...mixed, scheduleKey: 'missing', routineId: current.schedules[0]!.scheduleId }),
    { outcome: 'fenced' },
  );
  unchanged();

  // The current start then finishes with its own routines.
  assert.deepEqual((await start(kit)).started, ['weekly', 'changes']);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`, `${WEEKLY}:active:${CHANNEL}`]);
  assert.deepEqual(kit.references().map(({ scheduleId }) => scheduleId).sort(), current.schedules.map(({ scheduleId }) => scheduleId).sort());
});

test('activating before the routine is saved, or for an Agent that is gone, writes nothing', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'recorded')), /worker stopped/);
  const started = unresolved(kit)!;
  const step = { agentId: AGENT, activationId: started.id, scheduleKey: 'changes', routineId: started.schedules.find(({ key }) => key === 'changes')!.scheduleId };
  assert.deepEqual(await kit.routines.activateRecipeRoutine(step), { outcome: 'refused', reason: 'routine_authority_binding_invalid' });
  assert.deepEqual(live(kit), []);
  assert.deepEqual(await kit.routines.activateRecipeRoutine({ ...step, agentId: 'agent_missing' }), { outcome: 'fenced' });
  assert.deepEqual(await kit.routines.releaseRecipeRoutines({ agentId: 'agent_missing', activationId: started.id }), { outcome: 'fenced' });
});

test('two starts at once make one routine for each schedule', async () => {
  const kit = await readyKit();
  const [left, right] = await Promise.all([start(kit), start(kit)]);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`, `${WEEKLY}:active:${CHANNEL}`]);
  assert.equal(kit.routineLogic.listRoutines(WORKSPACE).length, 2);
  assert.equal(left.pendingSetup, null);
  assert.equal(right.pendingSetup, null);
  assert.equal(kit.references().length, 2);
});

test('a second start that arrives while the first is stalled helps finish it instead of making its own', async () => {
  const kit = await readyKit();
  const stalled = stallingAt(kit, 'recorded');
  const first = start(kit, stalled.dependencies);
  await stalled.arrived;
  const firstStart = unresolved(kit)!;
  const second = await start(kit);
  assert.deepEqual(second.started, ['weekly', 'changes']);
  assert.deepEqual(kit.references().map(({ scheduleId }) => scheduleId).sort(), firstStart.schedules.map(({ scheduleId }) => scheduleId).sort());
  stalled.release();
  await first;
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`, `${WEEKLY}:active:${CHANNEL}`]);
  assert.equal(kit.routineLogic.listRoutines(WORKSPACE).length, 2);
});

test('a start that loses its write to an edit of the Agent starts nothing and says so, and the next press starts', async () => {
  const kit = await readyKit();
  let edited = false;
  // Someone renames the Agent between this start's read and its write.
  const updateAgentPendingSetup: RecipeKit['config']['updateAgentPendingSetup'] = async (agentId, pendingSetup, expectedRevision) => {
    if (!edited) {
      edited = true;
      await kit.config.updateAgent(AGENT, { name: 'Weekly Reporter' });
    }
    return kit.config.updateAgentPendingSetup(agentId, pendingSetup, expectedRevision);
  };
  const dependencies: AgentPendingSetupDependencies = {
    ...kit.dependencies,
    config: Object.create(kit.config, { updateAgentPendingSetup: { value: updateAgentPendingSetup } }) as RecipeKit['config'],
  };
  await assert.rejects(() => start(kit, dependencies), refuses('conflict'));
  assert.deepEqual(live(kit), []);
  assert.equal(unresolved(kit), undefined);
  assert.deepEqual(waitingKeys(kit), ['weekly', 'changes']);
  assert.deepEqual((await start(kit, dependencies)).started, ['weekly', 'changes']);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`, `${WEEKLY}:active:${CHANNEL}`]);
});

test('a start and a change of Channel at once: one write wins, and no routine posts where the record no longer names', async () => {
  const kit = await readyKit({ connected: false });
  await kit.join(OTHER_CHANNEL);
  const results = await Promise.allSettled([
    start(kit),
    changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'channel', channelId: OTHER_CHANNEL }),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') assert.ok(refuses('conflict')(result.reason), String(result.reason));
  }
  assertNoneBehindAWaitingEntry(kit);
  assert.equal(unresolved(kit), undefined);
  const channelNow = (JSON.parse(kit.stored()!) as { channelId: string }).channelId;
  // `changes` either started where the record pointed when its start was recorded, or it still waits.
  const routines = live(kit);
  assert.ok(routines.length <= 1);
  await kit.connect();
  await start(kit);
  const after = live(kit);
  assert.equal(after.length, 2);
  assert.ok(after.includes(`${WEEKLY}:active:${channelNow}`), after.join(', '));
  for (const routine of routines) assert.ok(after.includes(routine));
});

// Changes.

test('the creator chooses another Channel only where Slack shows it to them, and removes or dismisses what waits', async () => {
  const kit = await readyKit({ connected: false });
  kit.views.set(`${OTHER_CHANNEL}:U0CREATOR`, 'hidden');
  await assert.rejects(
    () => changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'channel', channelId: OTHER_CHANNEL }),
    refuses('channel_unavailable'),
  );
  kit.views.set(`${OTHER_CHANNEL}:U0CREATOR`, 'unavailable');
  await assert.rejects(
    () => changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'channel', channelId: OTHER_CHANNEL }),
    refuses('slack_unavailable'),
  );
  kit.views.delete(`${OTHER_CHANNEL}:U0CREATOR`);
  const moved = await changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'channel', channelId: OTHER_CHANNEL });
  assert.deepEqual(moved.startedBeforeChange, []);
  assert.deepEqual(moved.pendingSetup?.channel, { id: OTHER_CHANNEL, agentAnswers: false, creatorMayPost: true });
  // The Agent is not in the new Channel yet, so nothing starts there.
  await assert.rejects(() => start(kit), refuses('agent_not_in_channel'));

  const dismissed = await changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'dismiss' });
  assert.deepEqual(dismissed.pendingSetup?.services, []);
  assert.deepEqual(dismissed.pendingSetup?.schedules.map(({ key }) => key), ['weekly', 'changes']);
  await changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'remove_schedule', key: 'weekly' });
  await assert.rejects(
    () => changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'remove_schedule', key: 'weekly' }),
    refuses('not_found'),
  );
  // The last waiting schedule removed, with the accounts dismissed: the record is cleared.
  const cleared = await changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'remove_schedule', key: 'changes' });
  assert.equal(cleared.pendingSetup, null);
  assert.equal(kit.stored(), null);
  assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE), []);
  await assert.rejects(() => changeAgentPendingSetup(kit.dependencies, AGENT, creator, { kind: 'dismiss' }), refuses('not_found'));
});

test('the record reads with the state of each item, and names a Channel only when Slack shows it to the creator', async () => {
  const kit = await readyKit({ connected: false });
  const view = await readAgentPendingSetupView(kit.dependencies, AGENT, creator);
  assert.deepEqual(view, {
    agentRevision: 1,
    channel: { id: CHANNEL, label: CHANNEL.toLowerCase(), agentAnswers: true, creatorMayPost: true },
    services: [{ service: SERVICE, required: true, state: 'not_connected' }],
    schedules: [
      { key: 'weekly', name: WEEKLY, task: 'Post the weekly report.', cron: '0 9 * * 1', timezone: 'UTC', post: 'always', needs: [{ service: SERVICE, state: 'not_connected' }] },
      { key: 'changes', name: CHANGES, task: 'Post when the totals change.', cron: '30 14 * * *', timezone: 'UTC', post: 'when_changed', needs: [] },
    ],
    starting: false,
  });
  // A read starts nothing.
  assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE), []);
  kit.views.set(`${CHANNEL}:U0CREATOR`, 'hidden');
  assert.deepEqual((await readAgentPendingSetupView(kit.dependencies, AGENT, creator))?.channel,
    { id: CHANNEL, agentAnswers: true, creatorMayPost: false });
  kit.views.set(`${CHANNEL}:U0CREATOR`, 'unavailable');
  assert.deepEqual((await readAgentPendingSetupView(kit.dependencies, AGENT, creator))?.channel, { id: CHANNEL, agentAnswers: true });
});

test('when no schedule waits and every listed account is connected, the record is cleared', async () => {
  const kit = recipeKit();
  await kit.create(waitingSetup({ schedules: [] }));
  assert.deepEqual((await readAgentPendingSetupView(kit.dependencies, AGENT, creator))?.services,
    [{ service: SERVICE, required: true, state: 'not_connected' }]);
  assert.ok(kit.stored());
  await kit.connect();
  assert.equal(await readAgentPendingSetupView(kit.dependencies, AGENT, creator), null);
  assert.equal(kit.stored(), null);
});

// Archive and delete.

test('archiving cancels an unresolved start: its inactive routines go, and a restore brings back nothing and starts nothing', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  const inactive = kit.routineLogic.listRoutines(WORKSPACE)[0]!;
  assert.equal(inactive.state, 'pending_authority');

  const archived = await kit.config.archiveAgent(AGENT);
  assert.equal(archived.lifecycle, 'archived');
  assert.equal(kit.stored(), null);
  assert.deepEqual(live(kit), []);
  assert.ok(kit.routineLogic.getRoutine(inactive.id)!.deletedAt !== null);
  assert.deepEqual(kit.references(), []);
  assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM routine_pending_authority')?.count), 0);
  const snapshot = kit.db.get('SELECT paused_schedule_ids_json FROM config_agent_archive_snapshots WHERE agent_id = ?', AGENT);
  assert.equal(snapshot?.paused_schedule_ids_json, '[]');
  // A step of the cancelled start that wakes now writes nothing.
  assert.deepEqual(await kit.routines.activateRecipeRoutine({
    agentId: AGENT, activationId: 'activation_test_1', scheduleKey: 'weekly', routineId: inactive.id,
  }), { outcome: 'fenced' });

  await kit.config.restoreAgent(AGENT);
  assert.equal(kit.stored(), null);
  assert.deepEqual(live(kit), []);
  assert.deepEqual(kit.references(), []);
  assert.deepEqual(await start(kit), { started: [], pendingSetup: null });
  assert.deepEqual(claimed(kit, START + 30 * 24 * HOUR), []);
  assert.deepEqual(live(kit), []);
});

test('archiving keeps a schedule that already started as an ordinary paused one, and clears what waited', async () => {
  const kit = await readyKit({ connected: false });
  assert.deepEqual((await start(kit)).started, ['changes']);
  await kit.config.archiveAgent(AGENT);
  assert.equal(kit.stored(), null);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
  assert.deepEqual(kit.references().map(({ state }) => state), ['paused']);
  await kit.config.restoreAgent(AGENT);
  assert.deepEqual(kit.references().map(({ state }) => state), ['active']);
  assert.equal(kit.stored(), null);
  await kit.connect();
  assert.deepEqual(await start(kit), { started: [], pendingSetup: null });
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
});

test('deleting the Agent removes the record and every routine of an unresolved start, and leaves Create\'s replay row', async () => {
  const kit = await readyKit({ connected: false });
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'changes')), /worker stopped/);
  const started = unresolved(kit)!;
  assert.deepEqual(live(kit), [`${CHANGES}:pending_authority:${CHANNEL}`]);

  await kit.config.deleteAgentChannelGrant(WORKSPACE, CHANNEL, AGENT);
  const agent = await kit.config.getAgent(AGENT);
  assert.equal(await kit.config.deleteAgentWithMemory(AGENT, 'delete_recipe_agent', agent.revision, agent.credentialIncarnation!), true);
  assert.deepEqual(live(kit), []);
  assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM config_agent_schedule_references')?.count), 0);
  assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM config_agents WHERE id = ?', AGENT)?.count), 0);
  // A step of the deleted Agent's start that wakes now writes nothing.
  const step = { agentId: AGENT, activationId: started.id, scheduleKey: 'changes', routineId: started.schedules[0]!.scheduleId };
  assert.deepEqual(await kit.routines.saveRecipeRoutineInactive({ ...step, workspaceId: WORKSPACE, actorUserId: 'user_recipe_creator' }), { outcome: 'fenced' });
  assert.deepEqual(await kit.routines.activateRecipeRoutine(step), { outcome: 'fenced' });
  assert.deepEqual(claimed(kit, START + 30 * 24 * HOUR), []);

  const repeat = await kit.create();
  assert.equal(repeat.outcome, 'replayed');
  assert.equal(repeat.record.exists, false);
  assert.deepEqual(await kit.config.listUserAgents(), []);
});
