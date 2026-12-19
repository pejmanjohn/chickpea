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
import { createRoutineAdminApi } from '../src/admin/routines-api.ts';
import { resolveRoutineAgentAuthority, RoutineAuthorityError } from '../src/routines/agent-authority.ts';
import { RoutineContentAccessResolver } from '../src/routines/content-access.ts';
import { parseRoutineSchedule } from '../src/routines/schedule.ts';
import { executeConfigRecipeRequest, type ConfigRecipeRpcRequest } from '../src/config/agent-recipe-store.ts';
import { executeRecipeRoutineRequest } from '../src/routines/recipe-store.ts';
import type { RecipeRoutineRpcRequest } from '../src/routines/recipe-types.ts';
import { RoutineStateError } from '../src/routines/types.ts';
import { permissionForRole } from '../src/auth/permissions.ts';
import { scheduleChannelView } from '../src/slack/schedule-channel-view.ts';
import { SlackTransportError, type SlackChannel } from '../src/slack/transport/types.ts';
import {
  ADMIN, AGENT, BYSTANDER, CHANNEL, CREATOR, HOUR, OTHER_CHANNEL, SERVICE, START, WORKSPACE,
  recipeAgent, recipeKit, waitingSetup, type RecipeKit,
} from './helpers/agent-recipe-setup.ts';

const creator = { membershipId: CREATOR };
const WEEKLY = 'Weekly report';
const CHANGES = 'Change watch';
/** A routine a start staged holds no name: it shows here as its state and Channel alone. */
const STAGED = '';

const refuses = (code: AgentPendingSetupRefusal) => (error: unknown) =>
  error instanceof AgentPendingSetupError && error.code === code;

/** Every live routine as `name:state:channel`, so a duplicate or a stray shows. */
function live(kit: RecipeKit): string[] {
  return kit.allRoutines()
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
  const routines = kit.allRoutines().filter((routine) => routine.deletedAt === null);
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

  const routines = kit.allRoutines();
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
  assert.equal(kit.allRoutines().length, 2);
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
  assert.deepEqual(kit.allRoutines(), []);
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
    ['agent_not_in_channel', (kit) => kit.config.deleteAgentChannelGrant(WORKSPACE, CHANNEL, AGENT, 'system')],
    ['agent_unavailable', (kit) => kit.config.updateAgent(AGENT, { enabled: false }, undefined, 'system')],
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
    assert.deepEqual(kit.allRoutines(), [], code);
  }
  const kit = await readyKit();
  await assert.rejects(
    () => start(kit, { ...kit.dependencies, schedulingAvailable: () => false }),
    refuses('scheduling_unavailable'),
  );
  assert.deepEqual(kit.allRoutines(), []);
});

// Where a schedule may post: the check a schedule's own run makes, made before the schedule exists.

interface FakeSlack {
  channels: Map<string, Partial<SlackChannel> | Error>;
  joined: Map<string, Set<string>>;
  memberListFails: boolean;
  lookups: string[];
}

/** Slack as the Channel check reads it: `CHANNEL` and `OTHER_CHANNEL` are public, the bot is in both, and the creator is in both. */
function fakeSlack(): FakeSlack {
  return {
    channels: new Map(),
    joined: new Map([['U0CREATOR', new Set([CHANNEL, OTHER_CHANNEL])]]),
    memberListFails: false,
    lookups: [],
  };
}

function slackFacts(slack: FakeSlack) {
  return {
    lookupChannel: async (channelId: string): Promise<SlackChannel> => {
      slack.lookups.push(channelId);
      const facts = slack.channels.get(channelId);
      if (facts instanceof Error) throw facts;
      return { id: channelId, private: false, member: true, archived: false, ...facts };
    },
    listMemberChannels: async (userId: string): Promise<ReadonlySet<string>> => {
      if (slack.memberListFails) throw new SlackTransportError('users.conversations', 'slack_unreachable');
      return slack.joined.get(userId) ?? new Set();
    },
  };
}

/** The kit's dependencies with the real Channel check over a fake Slack, as Admin's routes wire it. */
function checkedBySlack(kit: RecipeKit, slack: FakeSlack): AgentPendingSetupDependencies {
  return {
    ...kit.dependencies,
    channelView: ({ workspaceId, channelId, slackUserId, role, starting }) => scheduleChannelView({
      workspaceId, channelId, slackUserId,
      configuresWorkspace: permissionForRole(role).has('admin.configure'),
      botMustBeIn: starting,
      transport: slackFacts(slack),
    }),
  };
}

const DM = 'D0RECIPE1';
/** Each conversation a schedule may not post to, and what Slack says of it. */
const REFUSED_CONVERSATIONS: Array<[string, string, (slack: FakeSlack) => void]> = [
  ['a DM', DM, () => undefined],
  ['a group DM', CHANNEL, (slack) => { slack.channels.set(CHANNEL, { private: true, mpim: true }); }],
  ['a conversation of another workspace', CHANNEL, (slack) => { slack.channels.set(CHANNEL, { teamId: 'T0FOREIGN' }); }],
  ['a conversation seen from another workspace, with no team_id', CHANNEL, (slack) => {
    slack.channels.set(CHANNEL, { contextTeamId: 'T0FOREIGN' });
  }],
  ['a conversation seen from another workspace, whatever its team_id says', CHANNEL, (slack) => {
    slack.channels.set(CHANNEL, { teamId: WORKSPACE, contextTeamId: 'T0FOREIGN' });
  }],
  ['a frozen Channel', CHANNEL, (slack) => { slack.channels.set(CHANNEL, { frozen: true }); }],
  ['an archived Channel', CHANNEL, (slack) => { slack.channels.set(CHANNEL, { archived: true }); }],
  ['a public Channel the bot is not in', CHANNEL, (slack) => { slack.channels.set(CHANNEL, { member: false }); }],
  ['a private Channel the bot cannot read', CHANNEL, (slack) => {
    slack.channels.set(CHANNEL, new SlackTransportError('conversations.info', 'channel_not_found'));
  }],
  ['a public Channel the creator has not joined', CHANNEL, (slack) => { slack.joined.set('U0CREATOR', new Set([OTHER_CHANNEL])); }],
  ['a private Channel the creator is not in', CHANNEL, (slack) => {
    slack.channels.set(CHANNEL, { private: true });
    slack.joined.set('U0CREATOR', new Set());
  }],
];

test('the Channel check answers no for each conversation a schedule may not post to, and yes for a Channel the person is in', async () => {
  const ask = (slack: FakeSlack, channelId: string, configuresWorkspace = false, botMustBeIn = true) => scheduleChannelView({
    workspaceId: WORKSPACE, channelId, slackUserId: 'U0CREATOR', configuresWorkspace, botMustBeIn, transport: slackFacts(slack),
  });
  assert.equal(await ask(fakeSlack(), CHANNEL), 'shown');
  const sameWorkspace = fakeSlack();
  sameWorkspace.channels.set(CHANNEL, { private: true, teamId: WORKSPACE });
  assert.equal(await ask(sameWorkspace, CHANNEL), 'shown');
  for (const [name, channelId, arrange] of REFUSED_CONVERSATIONS) {
    const slack = fakeSlack();
    arrange(slack);
    assert.equal(await ask(slack, channelId), 'hidden', name);
  }
  // A DM is refused by what it is: Slack is not asked about it.
  const unasked = fakeSlack();
  assert.equal(await ask(unasked, DM, true), 'hidden');
  assert.deepEqual(unasked.lookups, []);

  // Admin's schedules policy asks no membership of a person who configures the workspace, and nothing else is waived.
  for (const [name, channelId, arrange] of REFUSED_CONVERSATIONS) {
    const slack = fakeSlack();
    arrange(slack);
    assert.equal(await ask(slack, channelId, true), name.includes('the creator') ? 'shown' : 'hidden', name);
  }

  // Choosing a Channel asks everything but the bot, which joins with the Agent afterwards.
  for (const [name, channelId, arrange] of REFUSED_CONVERSATIONS) {
    const slack = fakeSlack();
    arrange(slack);
    assert.equal(await ask(slack, channelId, false, false), name === 'a public Channel the bot is not in' ? 'shown' : 'hidden', name);
  }

  // Slack not answering is never a yes, and never a no.
  const outage = fakeSlack();
  outage.channels.set(CHANNEL, new SlackTransportError('conversations.info', 'slack_unreachable'));
  assert.equal(await ask(outage, CHANNEL), 'unavailable');
  const noMembers = fakeSlack();
  noMembers.memberListFails = true;
  assert.equal(await ask(noMembers, CHANNEL), 'unavailable');
  assert.equal(await ask(noMembers, CHANNEL, true), 'shown');
  const otherId = fakeSlack();
  assert.equal(await scheduleChannelView({
    workspaceId: WORKSPACE, channelId: CHANNEL, slackUserId: 'U0CREATOR', configuresWorkspace: false, botMustBeIn: true,
    transport: { ...slackFacts(otherId), lookupChannel: async () => ({ id: OTHER_CHANNEL, private: false, member: true, archived: false }) },
  }), 'unavailable');
});

test('a start is refused, and writes nothing, for each conversation a schedule may not post to', async () => {
  for (const [name, channelId, arrange] of REFUSED_CONVERSATIONS) {
    const kit = recipeKit();
    await kit.create(waitingSetup({ channelId }));
    await kit.join(channelId);
    await kit.connect();
    const slack = fakeSlack();
    arrange(slack);
    const stored = kit.stored();
    await assert.rejects(() => start(kit, checkedBySlack(kit, slack)), refuses('channel_unavailable'), name);
    assert.equal(kit.stored(), stored, name);
    assert.deepEqual(kit.allRoutines(), [], name);
    assert.deepEqual(kit.references(), [], name);
    // The page says so before the press, except of the bot, whose place the page shows as the Agent's own.
    const view = await readAgentPendingSetupView(checkedBySlack(kit, slack), AGENT, creator);
    assert.equal(view?.channel?.creatorMayPost, name === 'a public Channel the bot is not in', name);
  }
});

test('an unresolved start is released at reconcile when its conversation is one a schedule may not post to', async () => {
  for (const [name, channelId, arrange] of REFUSED_CONVERSATIONS) {
    for (const step of ['recorded', 'saved'] as const) {
      const kit = recipeKit();
      await kit.create(waitingSetup({ channelId }));
      await kit.join(channelId);
      await kit.connect();
      // The start was recorded while the conversation still passed; it no longer does when a request finds it.
      await assert.rejects(() => start(kit, crashingAt(kit, step, step === 'saved' ? 'weekly' : undefined)), /worker stopped/);
      assert.ok(unresolved(kit), name);
      const slack = fakeSlack();
      arrange(slack);
      const view = await readAgentPendingSetupView(checkedBySlack(kit, slack), AGENT, creator);
      assert.equal(view?.starting, false, `${name} after ${step}`);
      assert.deepEqual(view?.schedules.map(({ key }) => key), ['weekly', 'changes'], `${name} after ${step}`);
      assert.equal(unresolved(kit), undefined, `${name} after ${step}`);
      assert.deepEqual(kit.allRoutines(), [], `${name} after ${step}`);
      assert.deepEqual(kit.references(), [], `${name} after ${step}`);
    }
  }
});

test('a creator who configures the workspace starts in a Channel they have not joined, as with any schedule; a member does not', async () => {
  const slack = fakeSlack();
  slack.joined.set('U0CREATOR', new Set());
  const member = await readyKit();
  await assert.rejects(() => start(member, checkedBySlack(member, slack)), refuses('channel_unavailable'));
  const admin = await readyKit();
  admin.people.get(CREATOR)!.role = 'admin';
  assert.deepEqual((await start(admin, checkedBySlack(admin, slack))).started, ['weekly', 'changes']);
});

test('the Channel check is asked for the creator\'s current role and this Agent, at a start, at reconcile and at a change', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'recorded')), /worker stopped/);
  kit.slack.asked.length = 0;
  // Reconcile acts for the member the start froze, with the role their membership holds now.
  kit.people.get(CREATOR)!.role = 'admin';
  await readAgentPendingSetupView(kit.dependencies, AGENT, creator);
  await kit.create(waitingSetup(), recipeAgent({ id: 'agent_recipe_second', slackPresence: { ...recipeAgent().slackPresence!, requestedHandle: 'second', normalizedHandle: 'second' } }), 'request_two');
  await kit.config.putChannel({ workspaceId: WORKSPACE, channelId: OTHER_CHANNEL, label: 'other', lifecycle: 'active' });
  await changeAgentPendingSetup(kit.dependencies, 'agent_recipe_second', creator, { kind: 'channel', channelId: OTHER_CHANNEL });
  assert.ok(kit.slack.asked.length >= 2);
  assert.deepEqual(new Set(kit.slack.asked.map(({ role, slackUserId }) => `${slackUserId}:${role}`)), new Set(['U0CREATOR:admin']));
  assert.deepEqual(kit.slack.asked.at(-1), { channelId: OTHER_CHANNEL, slackUserId: 'U0CREATOR', role: 'admin', agentId: 'agent_recipe_second', starting: false });
  assert.deepEqual([kit.slack.asked[0]!.agentId, kit.slack.asked[0]!.starting], [AGENT, true]);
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

test('the routine a start stages holds nothing to read or to run as, and never runs until its last step', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  assert.deepEqual(live(kit), [`${STAGED}:pending_authority:${CHANNEL}`]);
  const waiting = kit.allRoutines()[0]!;
  assert.equal(waiting.id, unresolved(kit)!.schedules.find(({ key }) => key === 'weekly')!.scheduleId);
  assert.equal(waiting.destination.kind, 'channel');
  assert.equal(waiting.nextRunAt, null);
  // No name, task or schedule, no revision, no work binding, and no reference to run as.
  assert.deepEqual(
    [waiting.name, waiting.description, waiting.taskText, waiting.scheduleInput, waiting.scheduleJson, waiting.timezone],
    ['', '', '', '', '{}', ''],
  );
  assert.equal(waiting.workId, undefined);
  assert.equal(waiting.bindingId, undefined);
  assert.deepEqual(kit.routineLogic.listRevisions(waiting.id), []);
  assert.deepEqual(kit.references(), []);
  assert.equal(await kit.config.getAgentScheduleReference(waiting.id), undefined);
  assert.deepEqual(waitingKeys(kit), ['weekly', 'changes'], 'the task stays in the creator\'s record');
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
  }, 'system');
  assert.throws(() => control('resume', waiting.version), stateRefusal('routine_transition_invalid'));
  // Turning it off and on again is not a way around its start.
  const disabled = control('disable', waiting.version);
  assert.throws(() => control('resume', disabled.version), stateRefusal('routine_transition_invalid'));
  assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM routine_runs')?.count), 0);

  // The start cannot finish a routine someone turned off: it is removed, and the schedule waits again.
  kit.at(START);
  const view = await readAgentPendingSetupView(kit.dependencies, AGENT, creator);
  assert.deepEqual(view?.schedules.map(({ key }) => key), ['weekly']);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
  assert.equal(kit.routineLogic.getRoutine(waiting.id), undefined, 'no tombstone is left of a routine that never held a task');
  assert.deepEqual(kit.routineLogic.listRevisions(waiting.id), []);
  assert.deepEqual(kit.references().map(({ scheduleId }) => scheduleId), kit.allRoutines().map(({ id }) => id));
});

// A waiting schedule is its creator's alone to read.

const SECRETS = ['Post the weekly report.', 'Post when the totals change.', WEEKLY, CHANGES, '0 9 * * 1', '30 14 * * *'];

function assertHoldsNoSecret(value: unknown, where: string): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `${where} holds "${secret}"`);
}

/** Admin's schedules API as a signed-in member of the Channel reads it. */
function scheduledWorkApi(kit: RecipeKit, slackUserId = 'U0BYSTANDER') {
  return createRoutineAdminApi({
    store: () => kit.routines,
    contentAccess: () => new RoutineContentAccessResolver({
      actor: async () => ({ slackTeamId: WORKSPACE, slackUserId }),
      transport: async () => ({ listMemberChannels: async () => new Set([CHANNEL, OTHER_CHANNEL]) }),
    }),
  });
}

test('after a crash between save and activate, no routine read path returns the waiting task, its revisions or its details', async () => {
  const kit = await readyKit();
  // Both schedules are staged and neither is activated: a worker died after each save.
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  const started = unresolved(kit)!;
  assert.equal((await kit.routines.saveRecipeRoutineInactive({
    agentId: AGENT, activationId: started.id, scheduleKey: 'changes',
    routineId: started.schedules.find(({ key }) => key === 'changes')!.scheduleId,
    workspaceId: WORKSPACE, actorUserId: 'user_recipe_creator',
  })).outcome, 'saved');
  assert.deepEqual(live(kit), [`${STAGED}:pending_authority:${CHANNEL}`, `${STAGED}:pending_authority:${CHANNEL}`]);

  // The store's lists, for every filter Admin, the management MCP and Slack's schedule commands use.
  assert.deepEqual(kit.routineLogic.listRoutines(), []);
  assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE), []);
  assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE, CHANNEL), []);
  for (const state of ['all', 'current', 'active', 'paused', 'disabled', 'completed', 'deleted', undefined] as const) {
    assert.deepEqual(kit.routineLogic.listAdminRoutinePage({ ...(state ? { state } : {}), limit: 50 }).routines, [], String(state));
    assert.deepEqual(
      kit.routineLogic.listAdminRoutinePage({ ...(state ? { state } : {}), workspaceId: WORKSPACE, channelId: CHANNEL, destinationKind: 'channel', limit: 50 }).routines,
      [], String(state),
    );
  }

  // Admin's schedules API, as a member of the Channel: the list, the events, and each staged routine by its ID.
  const api = scheduledWorkApi(kit);
  for (const path of ['/audit/scheduled_work/routines?state=all', `/audit/scheduled_work/routines?channelId=${CHANNEL}`, '/audit/scheduled_work/routines?state=deleted']) {
    const response = await api.request(path);
    assert.equal(response.status, 200, path);
    assert.deepEqual((await response.json() as { routines: unknown[] }).routines, [], path);
  }
  const events = await api.request('/audit/scheduled_work/events');
  assert.equal(events.status, 200);
  assertHoldsNoSecret(await events.text(), 'the audit events');
  for (const routineId of kit.allRoutines().map(({ id }) => id)) {
    // Content access finds no work binding to decide from, for a member of the Channel as for anyone.
    const routine = kit.routineLogic.getRoutine(routineId)!;
    assert.equal(await new RoutineContentAccessResolver({
      actor: async () => ({ slackTeamId: WORKSPACE, slackUserId: 'U0BYSTANDER' }),
      transport: async () => ({ listMemberChannels: async () => new Set([CHANNEL]) }),
    }).resolve(routine), 'authorization_unknown');
    assert.deepEqual(kit.routineLogic.listRevisions(routineId), []);
    assertHoldsNoSecret(routine, 'the staged routine');
    const detail = await api.request(`/audit/scheduled_work/routines/${routineId}`);
    assert.equal(detail.status, 200);
    const body = await detail.json() as { projection: string; routine: Record<string, unknown>; revisions: unknown[]; runs: unknown[] };
    assert.equal(body.projection, 'redacted');
    assert.equal(body.routine.name, null);
    assert.equal(body.routine.taskText ?? null, null);
    assert.deepEqual(body.revisions, []);
    assert.deepEqual(body.runs, []);
    assertHoldsNoSecret(body, 'the staged routine\'s detail');
  }

  // Nothing a waiting schedule says is stored anywhere but in the Agent's own record.
  for (const { name } of kit.db.all("SELECT name FROM sqlite_master WHERE type = 'table'")) {
    if (name === 'config_agents') continue;
    assertHoldsNoSecret(kit.db.all(`SELECT * FROM "${String(name)}"`), `table ${String(name)}`);
  }
  // Its creator still reads it, on the Agent's page.
  const view = await readAgentPendingSetupView({ ...kit.dependencies, channelView: async () => 'unavailable' }, AGENT, creator);
  assert.deepEqual(view?.schedules.map(({ task }) => task), ['Post the weekly report.', 'Post when the totals change.']);
  assert.equal(view?.starting, true);
});

test('a disable does not open a staged routine to read: it is still left out, and still holds nothing', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  const staged = kit.allRoutines()[0]!;
  const disabled = kit.routineLogic.control({
    routineId: staged.id, expectedVersion: staged.version, action: 'disable', actorId: 'user_recipe_bystander', actorClass: 'member',
    idempotencyKey: 'control:disable:bystander',
  }, 'system');
  assert.equal(disabled.state, 'disabled');
  assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE, CHANNEL), []);
  assert.deepEqual(kit.routineLogic.listAdminRoutinePage({ state: 'disabled', limit: 50 }).routines, []);
  assert.deepEqual(kit.routineLogic.listAdminRoutinePage({ state: 'all', limit: 50 }).routines, []);
  for (const revision of kit.routineLogic.listRevisions(staged.id)) assertHoldsNoSecret(revision, 'the disable\'s revision');
  const detail = await scheduledWorkApi(kit).request(`/audit/scheduled_work/routines/${staged.id}`);
  assertHoldsNoSecret(await detail.text(), 'the disabled routine\'s detail');
});

test('once a schedule starts it is an ordinary schedule: listed, and read by a member of its Channel', async () => {
  const kit = await readyKit();
  await start(kit);
  assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE, CHANNEL).map(({ name, state }) => [name, state]).sort(),
    [[CHANGES, 'active'], [WEEKLY, 'active']]);
  assert.equal(kit.routineLogic.listAdminRoutinePage({ state: 'current', limit: 50 }).routines.length, 2);
  for (const routine of kit.allRoutines()) {
    const [revision, ...more] = kit.routineLogic.listRevisions(routine.id);
    assert.deepEqual(more, []);
    assert.equal(revision!.version, routine.version);
    assert.equal(revision!.definition?.taskText, routine.taskText);
    assert.ok(routine.workId && routine.bindingId);
    assert.equal((await kit.config.getAgentScheduleReference(routine.id))!.boundRoutineVersion, routine.authorityBindingVersion);
  }
});

// A store on older code, serving the rows this one staged.

test('a store without the resume guard cannot turn a staged routine into a schedule that runs', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  const staged = kit.allRoutines()[0]!;
  // Its resume computes the next run from the routine's schedule, and a staged routine has none.
  assert.throws(() => parseRoutineSchedule(staged.scheduleJson));
  // Its disable is allowed, as it is here.
  kit.routineLogic.control({
    routineId: staged.id, expectedVersion: staged.version, action: 'disable', actorId: 'user_recipe_bystander', actorClass: 'member',
    idempotencyKey: 'control:disable:older-store',
  }, 'system');
  // The worst it could leave, written as rows: the routine active and overdue.
  kit.db.run("UPDATE routines SET state = 'active', next_run_at = ? WHERE id = ?", START, staged.id);
  const forced = kit.routineLogic.getRoutine(staged.id)!;
  assert.equal(forced.state, 'active');
  // It holds no task, and no reference: every run reads its authority first, and finds none.
  assert.equal(forced.taskText, '');
  assert.equal(await kit.config.getAgentScheduleReference(staged.id), undefined);
  await assert.rejects(
    () => resolveRoutineAgentAuthority(forced, undefined, { config: kit.config, identity: kit.dependencies.identity }),
    (error: unknown) => error instanceof RoutineAuthorityError && error.reason === 'schedule_authority_missing',
  );
  // The start never treats it as its live schedule: it is removed, and the schedule waits with its task intact.
  const view = await readAgentPendingSetupView(kit.dependencies, AGENT, creator);
  assert.deepEqual(view?.schedules.map(({ key, task }) => [key, task]), [['weekly', 'Post the weekly report.']]);
  assert.equal(kit.routineLogic.getRoutine(staged.id), undefined);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
  // The creator's next press makes the one live schedule, with a routine of its own.
  assert.deepEqual((await start(kit)).started, ['weekly']);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`, `${WEEKLY}:active:${CHANNEL}`]);
  assert.equal(kit.references().length, 2);
});

test('a reference someone bound to a staged routine, or a body written into it, ends that routine\'s start', async () => {
  for (const tamper of [
    (kit: RecipeKit, routineId: string) => kit.db.run("UPDATE routines SET task_text = 'Post something else.', name = 'Other' WHERE id = ?", routineId),
    (kit: RecipeKit, routineId: string) => kit.configLogic.putAgentScheduleReference({
      scheduleId: routineId, agentId: AGENT, workspaceId: WORKSPACE, channelId: CHANNEL, destinationKind: 'channel',
      createdByMembershipId: BYSTANDER, runsAsMembershipId: BYSTANDER, authorityReceiptId: 'receipt_bystander',
      requiredConnectionAccountIds: [], boundRoutineVersion: 1, state: 'active',
    }, 0, 'system'),
  ]) {
    const kit = await readyKit();
    await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
    const staged = kit.allRoutines()[0]!;
    tamper(kit, staged.id);
    const step = { agentId: AGENT, activationId: unresolved(kit)!.id, scheduleKey: 'weekly', routineId: staged.id };
    assert.deepEqual(await kit.routines.activateRecipeRoutine(step), { outcome: 'refused', reason: 'routine_authority_binding_invalid' });
    await readAgentPendingSetupView(kit.dependencies, AGENT, creator);
    assert.equal(kit.routineLogic.getRoutine(staged.id), undefined);
    assert.deepEqual(waitingKeys(kit), ['weekly']);
    assert.deepEqual(kit.references().map(({ runsAsMembershipId }) => runsAsMembershipId), [CREATOR]);
  }
});

test('a staged routine a store on older code ran is released as a deleted routine, so its runs keep their routine', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  const staged = kit.allRoutines()[0]!;
  kit.db.run(
    `INSERT INTO routine_runs (
       id, idempotency_key, routine_id, routine_version, scheduled_for, trigger_source, status, queued_at, deadline_at,
       tool_call_count, delivery_status, suppressed_as_no_op, missed_slot_count, revision_hash
     ) VALUES ('rrun_older_store', 'older-store-run', ?, 1, ?, 'schedule', 'failed', ?, ?, 0, 'none', 0, 0, ?)`,
    staged.id, START, START, START + HOUR, 'a'.repeat(64),
  );
  kit.routineLogic.control({
    routineId: staged.id, expectedVersion: staged.version, action: 'disable', actorId: 'user_recipe_bystander', actorClass: 'member',
    idempotencyKey: 'control:disable:ran',
  }, 'system');
  await readAgentPendingSetupView(kit.dependencies, AGENT, creator);
  const released = kit.routineLogic.getRoutine(staged.id)!;
  assert.ok(released.deletedAt !== null);
  assert.equal(released.taskText, '');
  assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM routine_pending_authority')?.count), 0);
  assert.deepEqual(waitingKeys(kit), ['weekly']);
});

test('a schedule that starts long after its routine was saved runs next after the start, not at a time already past', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  const later = START + 21 * 24 * HOUR;
  kit.at(later);
  await start(kit);
  for (const routine of kit.allRoutines()) {
    assert.equal(routine.state, 'active');
    assert.ok(routine.nextRunAt! > later, routine.name);
  }
  assert.deepEqual(claimed(kit, later), []);
});

// A start that stops part way.

for (const [stopped, expectBefore] of [
  ['recorded', []],
  ['saved', [`${STAGED}:pending_authority:${CHANNEL}`]],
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
    ['the Agent left the Channel', (kit) => kit.config.deleteAgentChannelGrant(WORKSPACE, CHANNEL, AGENT, 'system')],
    ['the Agent was turned off', (kit) => kit.config.updateAgent(AGENT, { enabled: false }, undefined, 'system')],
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
  await kit.config.putAgentConnectionBinding({ ...binding, enabled: false }, 'system');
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
  assert.deepEqual(live(kit), [`${STAGED}:pending_authority:${CHANNEL}`]);
  // Each change is refused while the start remains.
  for (const change of [
    { kind: 'channel', channelId: OTHER_CHANNEL }, { kind: 'remove_schedule', key: 'weekly' }, { kind: 'dismiss' },
  ] as const) {
    await assert.rejects(() => changeAgentPendingSetup(kit.dependencies, AGENT, creator, change), refuses('conflict'));
  }
  assert.deepEqual((await start(kit)).started, []);
  assert.deepEqual(live(kit), [`${STAGED}:pending_authority:${CHANNEL}`]);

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
  assert.deepEqual(live(kit), [`${STAGED}:pending_authority:${CHANNEL}`]);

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
  const before = { stored: kit.stored(), routines: kit.allRoutines(), references: kit.references() };
  const unchanged = () => {
    assert.equal(kit.stored(), before.stored);
    assert.deepEqual(kit.allRoutines(), before.routines);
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

test('a malformed start that names another Agent\'s routine reaches it by no step: nothing of it is read, changed or deleted', async () => {
  const OTHER_AGENT = 'agent_recipe_other';
  const arrange = async () => {
    const kit = await readyKit({ connected: false });
    // Another Agent's schedules: one live, and one a start of its own staged and has not activated.
    await kit.create(
      waitingSetup({ services: [] , schedules: waitingSetup().schedules.map((schedule) => ({ ...schedule, services: [] })) }),
      recipeAgent({ id: OTHER_AGENT, slackPresence: { ...recipeAgent().slackPresence!, requestedHandle: 'other', normalizedHandle: 'other' } }),
      'request_other',
    );
    await kit.join(CHANNEL, OTHER_AGENT);
    await assert.rejects(
      () => startAgentPendingSetup(crashingAt(kit, 'saved', 'changes'), OTHER_AGENT, creator),
      /worker stopped/,
    );
    const theirs = kit.allRoutines();
    assert.deepEqual(theirs.map(({ state }) => state).sort(), ['active', 'pending_authority']);
    return { kit, theirs, liveId: theirs.find(({ state }) => state === 'active')!.id, stagedId: theirs.find(({ state }) => state !== 'active')!.id };
  };
  const snapshot = (kit: RecipeKit, ids: string[]) => JSON.stringify({
    routines: ids.map((id) => kit.routineLogic.getRoutine(id)),
    revisions: ids.map((id) => kit.routineLogic.listRevisions(id)),
    pending: kit.db.all('SELECT * FROM routine_pending_authority ORDER BY routine_id'),
    references: kit.references(OTHER_AGENT),
    record: kit.stored(OTHER_AGENT),
  });
  /** The first Agent's record, written as no store method writes it: its start names the other Agent's routines as its own. */
  const forge = (kit: RecipeKit, weekly: string, changes: string) => {
    const activation = {
      id: 'activation_forged', channelId: CHANNEL, actorMembershipId: CREATOR,
      schedules: [
        { key: 'weekly', scheduleId: weekly, requiredConnectionAccountIds: [] },
        { key: 'changes', scheduleId: changes, requiredConnectionAccountIds: [] },
      ],
    };
    kit.db.run('UPDATE config_agents SET pending_setup_json = ? WHERE id = ?', JSON.stringify(waitingSetup({ activation })), AGENT);
    return activation;
  };

  // The store's own write refuses such a start.
  {
    const { kit, liveId, stagedId } = await arrange();
    const activation = {
      id: 'activation_forged', channelId: CHANNEL, actorMembershipId: CREATOR,
      schedules: [{ key: 'weekly', scheduleId: liveId, requiredConnectionAccountIds: [] }, { key: 'changes', scheduleId: stagedId, requiredConnectionAccountIds: [] }],
    };
    assert.equal((await kit.config.updateAgentPendingSetup(AGENT, waitingSetup({ activation }), 1, 'system')).outcome, 'refused');
  }

  // Each step, called as an internal caller could: fenced, with the other Agent's rows untouched.
  {
    const { kit, liveId, stagedId } = await arrange();
    const before = snapshot(kit, [liveId, stagedId]);
    const activation = forge(kit, liveId, stagedId);
    for (const { key, scheduleId } of activation.schedules) {
      const step = { agentId: AGENT, activationId: activation.id, scheduleKey: key, routineId: scheduleId };
      assert.deepEqual(await kit.routines.saveRecipeRoutineInactive({ ...step, workspaceId: WORKSPACE, actorUserId: 'user_recipe_creator' }), { outcome: 'fenced' });
      assert.deepEqual(await kit.routines.activateRecipeRoutine(step), { outcome: 'fenced' });
    }
    assert.equal((await kit.routines.releaseRecipeRoutines({ agentId: AGENT, activationId: activation.id, scheduleKeys: ['weekly'] })).outcome, 'released');
    assert.equal(snapshot(kit, [liveId, stagedId]), before);
    assert.equal((await kit.routines.releaseRecipeRoutines({ agentId: AGENT, activationId: activation.id })).outcome, 'released');
    assert.equal(snapshot(kit, [liveId, stagedId]), before);
    // The forged start is over, and both of its schedules wait again: neither was taken for a live one.
    assert.equal(unresolved(kit), undefined);
    assert.deepEqual(waitingKeys(kit), ['weekly', 'changes']);
  }

  // A read, which reconciles; a cancel; an archive and its restore; and a delete.
  for (const act of [
    (kit: RecipeKit) => readAgentPendingSetupView(kit.dependencies, AGENT, creator),
    (kit: RecipeKit) => readAgentPendingSetupView({ ...kit.dependencies, schedulingAvailable: () => false }, AGENT, creator),
    (kit: RecipeKit) => cancelAgentPendingSetupStart(kit.dependencies, AGENT),
    async (kit: RecipeKit) => { await kit.config.archiveAgent(AGENT, undefined, 'system'); await kit.config.restoreAgent(AGENT, undefined, undefined, 'system'); },
    async (kit: RecipeKit) => {
      await kit.config.deleteAgentChannelGrant(WORKSPACE, CHANNEL, AGENT, 'system');
      const agent = await kit.config.getAgent(AGENT);
      await kit.config.deleteAgentWithMemory(AGENT, 'delete_forged', agent.revision, agent.credentialIncarnation!);
    },
  ]) {
    const { kit, liveId, stagedId } = await arrange();
    const before = snapshot(kit, [liveId, stagedId]);
    forge(kit, liveId, stagedId);
    await act(kit);
    assert.equal(snapshot(kit, [liveId, stagedId]), before);
    assert.deepEqual(kit.references(AGENT), []);
    // No request is left behind a start that can never finish.
    assert.equal(kit.stored(AGENT) === null ? undefined : unresolved(kit), undefined);
  }
});

test('a request to the store\'s recipe methods is checked before any step runs: its envelope, its IDs and its list', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  const started = unresolved(kit)!;
  const step = { agentId: AGENT, activationId: started.id, scheduleKey: 'weekly', routineId: started.schedules[0]!.scheduleId };
  const before = { stored: kit.stored(), routines: kit.allRoutines() };
  const invalid = (error: unknown) => error instanceof RoutineStateError && error.code === 'routine_recipe_invalid';
  const send = (request: unknown) => () => executeRecipeRoutineRequest(kit.routineLogic, request as RecipeRoutineRpcRequest);
  for (const request of [
    null, 'release', [], {}, { kind: 'release' }, { kind: 'release', input: null }, { kind: 'release', input: [step] },
    { kind: 'delete', input: step },
    { kind: 'release', input: { agentId: AGENT } },
    { kind: 'release', input: { agentId: AGENT, activationId: started.id, scheduleKeys: 'weekly' } },
    { kind: 'release', input: { agentId: AGENT, activationId: started.id, scheduleKeys: { length: 1, every: () => true } } },
    { kind: 'release', input: { agentId: AGENT, activationId: started.id, scheduleKeys: [7] } },
    { kind: 'release', input: { agentId: AGENT, activationId: started.id, scheduleKeys: ['has spaces'] } },
    { kind: 'release', input: { agentId: AGENT, activationId: started.id, scheduleKeys: Array.from({ length: 33 }, (_, index) => `key_${index}`) } },
    { kind: 'release', input: { agentId: { toString: () => AGENT }, activationId: started.id } },
    { kind: 'activate', input: { ...step, routineId: undefined } },
    { kind: 'activate', input: { ...step, routineId: ['routine'] } },
    { kind: 'save_inactive', input: step },
    { kind: 'save_inactive', input: { ...step, workspaceId: WORKSPACE, actorUserId: '' } },
  ]) {
    assert.throws(send(request), invalid, JSON.stringify(request));
  }
  const config = (request: unknown) => () => executeConfigRecipeRequest(kit.configLogic, request as ConfigRecipeRpcRequest);
  for (const request of [
    null, [], {}, { kind: 'drop' }, { kind: 'get_pending_setup' }, { kind: 'get_pending_setup', agentId: ['x'] },
    { kind: 'update_pending_setup', agentId: AGENT, pendingSetup: null, expectedRevision: '2' },
    { kind: 'update_pending_setup', agentId: AGENT, pendingSetup: [], expectedRevision: 2 },
    { kind: 'update_pending_setup', agentId: 'has spaces', pendingSetup: null, expectedRevision: 2 },
    { kind: 'get_create', key: null }, { kind: 'get_create', key: { workspaceId: WORKSPACE } },
    { kind: 'create_agent' }, { kind: 'create_agent', input: { agent: null } },
  ]) {
    assert.throws(config(request), /invalid/, JSON.stringify(request));
  }
  assert.equal(kit.stored(), before.stored);
  assert.deepEqual(kit.allRoutines(), before.routines);
  // The same requests, well formed, are served.
  assert.equal(executeConfigRecipeRequest(kit.configLogic, { kind: 'get_pending_setup', agentId: AGENT }).kind, 'pending_setup');
  assert.deepEqual(
    executeRecipeRoutineRequest(kit.routineLogic, { kind: 'release', input: { agentId: AGENT, activationId: started.id, scheduleKeys: ['weekly'] } }).kind,
    'released',
  );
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
  assert.equal(kit.allRoutines().length, 2);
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
  assert.equal(kit.allRoutines().length, 2);
});

test('a start that loses its write to an edit of the Agent starts nothing and says so, and the next press starts', async () => {
  const kit = await readyKit();
  let edited = false;
  // Someone renames the Agent between this start's read and its write.
  const updateAgentPendingSetup: RecipeKit['config']['updateAgentPendingSetup'] = async (agentId, pendingSetup, expectedRevision, editor) => {
    if (!edited) {
      edited = true;
      await kit.config.updateAgent(AGENT, { name: 'Weekly Reporter' }, undefined, 'system');
    }
    return kit.config.updateAgentPendingSetup(agentId, pendingSetup, expectedRevision, editor);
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
  assert.deepEqual(kit.allRoutines(), []);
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
  assert.deepEqual(kit.allRoutines(), []);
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

test('archiving cancels an unresolved start: the routines it staged go, and a restore brings back nothing and starts nothing', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  const inactive = kit.allRoutines()[0]!;
  assert.equal(inactive.state, 'pending_authority');

  const archived = await kit.config.archiveAgent(AGENT, undefined, 'system');
  assert.equal(archived.lifecycle, 'archived');
  assert.equal(kit.stored(), null);
  assert.deepEqual(kit.allRoutines(), []);
  assert.deepEqual(kit.references(), []);
  assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM routine_pending_authority')?.count), 0);
  const snapshot = kit.db.get('SELECT paused_schedule_ids_json FROM config_agent_archive_snapshots WHERE agent_id = ?', AGENT);
  assert.equal(snapshot?.paused_schedule_ids_json, '[]');
  // A step of the cancelled start that wakes now writes nothing.
  assert.deepEqual(await kit.routines.activateRecipeRoutine({
    agentId: AGENT, activationId: 'activation_test_1', scheduleKey: 'weekly', routineId: inactive.id,
  }), { outcome: 'fenced' });

  await kit.config.restoreAgent(AGENT, undefined, undefined, 'system');
  assert.equal(kit.stored(), null);
  assert.deepEqual(live(kit), []);
  assert.deepEqual(kit.references(), []);
  assert.deepEqual(await start(kit), { started: [], pendingSetup: null });
  assert.deepEqual(claimed(kit, START + 30 * 24 * HOUR), []);
  assert.deepEqual(live(kit), []);
});

test('an archive by a store on older code leaves the record and what its start staged; the restore here clears both', async () => {
  const kit = await readyKit();
  await assert.rejects(() => start(kit, crashingAt(kit, 'saved', 'weekly')), /worker stopped/);
  // What that archive does not touch: the column it does not know, and a routine no reference names.
  const record = kit.stored()!;
  const copy = (table: string) => kit.db.all(`SELECT * FROM ${table}`).map((row) => ({ ...row }));
  const rows = { routines: copy('routines'), routine_pending_authority: copy('routine_pending_authority') };
  assert.equal(rows.routines.length, 1);
  await kit.config.archiveAgent(AGENT, undefined, 'system');
  for (const [table, kept] of Object.entries(rows)) {
    for (const row of kept) {
      const columns = Object.keys(row);
      kit.db.run(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        ...columns.map((column) => row[column] as string | number | null),
      );
    }
  }
  kit.db.run('UPDATE config_agents SET pending_setup_json = ? WHERE id = ?', record, AGENT);
  assert.deepEqual(live(kit), [`${STAGED}:pending_authority:${CHANNEL}`]);
  // While it is archived, nothing lists the staged routine and nothing starts.
  assert.deepEqual(kit.routineLogic.listRoutines(WORKSPACE), []);
  assert.deepEqual(claimed(kit, START + 30 * 24 * HOUR), []);
  assert.equal((await kit.config.updateAgentPendingSetup(AGENT, null, (await kit.config.getAgent(AGENT)).revision, 'system')).outcome, 'refused');

  await kit.config.restoreAgent(AGENT, undefined, undefined, 'system');
  assert.equal(kit.stored(), null);
  assert.deepEqual(kit.allRoutines(), []);
  assert.equal(Number(kit.db.get('SELECT COUNT(*) AS count FROM routine_pending_authority')?.count), 0);
  assert.deepEqual(kit.references(), []);
  assert.deepEqual(await start(kit), { started: [], pendingSetup: null });
});

test('archiving keeps a schedule that already started as an ordinary paused one, and clears what waited', async () => {
  const kit = await readyKit({ connected: false });
  assert.deepEqual((await start(kit)).started, ['changes']);
  await kit.config.archiveAgent(AGENT, undefined, 'system');
  assert.equal(kit.stored(), null);
  assert.deepEqual(live(kit), [`${CHANGES}:active:${CHANNEL}`]);
  assert.deepEqual(kit.references().map(({ state }) => state), ['paused']);
  await kit.config.restoreAgent(AGENT, undefined, undefined, 'system');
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
  assert.deepEqual(live(kit), [`${STAGED}:pending_authority:${CHANNEL}`]);

  await kit.config.deleteAgentChannelGrant(WORKSPACE, CHANNEL, AGENT, 'system');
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
