import { savedSubscription } from './fixtures/engine-binding.ts';
import { scheduleKit } from './helpers/funded-schedule.ts';
import { ADMIN, AGENT, CREATOR } from './helpers/agent-recipe-setup.ts';
import { enroll, routeForEnrollment, fixtureKeyring, workspaceIdentity } from './fixtures/engine-binding.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { SqliteConfigStore } from '../src/config/store.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import {
  handleRoutineSlackRequest as handleRoutineSlackRequestImpl,
  parseRoutineCommand,
  routineResponseVisibility,
} from '../src/routines/commands.ts';
import { normalizeRoutineSchedule } from '../src/routines/schedule.ts';
import { routineDestinationBindingDigest } from '../src/routines/ids.ts';
import type { RoutineCapability } from '../src/routines/scheduler-adapter.ts';
import { RoutineService } from '../src/routines/service.ts';
import { agentRoutineDeletion, SqliteRoutineStore } from '../src/routines/store.ts';
import type { RoutineDefinition, RoutineStore } from '../src/routines/types.ts';
import { SLACK_MENTION_BREAK } from '../src/slack/message-format.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { withEnv } from './helpers/env.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const NOW = Date.UTC(2026, 6, 27, 12);
const enabled: RoutineCapability = {
  target: 'cloudflare', available: true, enabled: true, reason: 'enabled',
};
const assignment: ResolvedAssignment = {
  workspaceId: 'T_TEST',
  channelId: 'C_TEST',
  agentId: 'agent_test',
  agent: {
    id: 'agent_test', kind: 'user', revision: 1, name: 'Test Agent', instructions: 'Test.',
    enabled: true, lifecycle: 'active', creatorMembershipId: 'membership_test',
    editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  },
  model: 'openai/gpt-5.6',
  modelAttribution: { source: 'workspace_default', providerId: 'openai', workspaceDefaultRevision: 1 },
};

function turn(text: string, eventId = `Ev_${Math.random().toString(36).slice(2)}`): NormalizedSlackTurn {
  return {
    workspaceId: 'T_TEST', channelId: 'C_TEST', eventId, text, userId: 'U_MEMBER',
    actorMembershipId: 'membership_test',
    messageTs: '1785000000.000100', threadTs: '1785000000.000100',
    source: 'app_mention', contextMode: 'channel_history',
  };
}

async function handleRoutineSlackRequest(
  requestTurn: NormalizedSlackTurn,
  store: RoutineStore,
  dependencies: Partial<Parameters<typeof handleRoutineSlackRequestImpl>[2]> = {},
): Promise<string | undefined> {
  return handleRoutineSlackRequestImpl(requestTurn, undefined, {
    store,
    capability: enabled,
    now: () => NOW,
    canManageChannel: async () => true,
    isActiveActor: async () => true,
    assignment,
    bindAuthority: async ({ routine }) => ({
      scheduleId: routine.id,
      agentId: assignment.agentId,
      workspaceId: routine.workspaceId,
      channelId: routine.channelId,
      destinationKind: 'channel',
      destinationBindingDigest: null,
      createdByMembershipId: 'membership_test',
      runsAsMembershipId: 'membership_test',
      authorityReceiptId: 'schedule_authority_test',
      requiredConnectionAccountIds: [],
      state: 'active',
      revision: 1,
      createdAt: NOW,
      updatedAt: NOW,
    }),
    resolveAuthority: async (routine) => ({
      reference: {
        scheduleId: routine.id,
        agentId: assignment.agentId,
        workspaceId: routine.workspaceId,
        channelId: routine.channelId,
        destinationKind: 'channel',
        destinationBindingDigest: null,
        createdByMembershipId: 'membership_test',
        runsAsMembershipId: 'membership_test',
        authorityReceiptId: 'schedule_authority_test',
        requiredConnectionAccountIds: [],
        state: 'active',
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW,
      },
      agent: assignment.agent,
      agentGrants: [],
      assignment: assignment as ResolvedAssignment & {
        model: string;
        modelAttribution: NonNullable<ResolvedAssignment['modelAttribution']>;
      },
      actorSlackUserId: 'U_MEMBER',
      actorRole: 'member',
      effectiveConnections: [],
    }),
    ...dependencies,
  });
}

async function seedRoutine(store: RoutineStore, name = 'Support steward'): Promise<RoutineDefinition> {
  const projection = normalizeRoutineSchedule('0 9 * * 1-5', 'UTC', NOW);
  return new RoutineService(store).save({
    action: 'create',
    actorId: 'U_MEMBER',
    workspaceId: 'T_TEST',
    channelId: 'C_TEST',
    definition: {
      name,
      description: 'Posts the support summary.',
      taskText: 'Post the support summary.',
      triggerKind: 'schedule',
      scheduleInput: '0 9 * * 1-5',
      scheduleJson: projection.scheduleJson,
      timezone: 'UTC',
      outputPolicy: 'post',
      authorityMode: 'live_channel_v1',
    },
    nextRunAt: projection.nextRunAt,
    projectedDailyStarts: projection.projectedDailyStarts,
    reservations: projection.reservations,
  }, 'routine:test:seed:support-steward', 'system');
}

test('exact Routine commands parse without model interpretation', () => {
  assert.deepEqual(parseRoutineCommand('!routines'), { kind: 'list' });
  assert.deepEqual(parseRoutineCommand('<@UBOT> !routines <#C_OTHER|ops>', {
    botUserId: 'UBOT',
  }), {
    kind: 'list', channelMention: '<#C_OTHER|ops>',
  });
  assert.deepEqual(parseRoutineCommand('<@UBOT>: !routines help', {
    botUserId: 'UBOT',
  }), { kind: 'help' });
  assert.deepEqual(
    parseRoutineCommand('<!subteam^S012345|@sprout>: !routines help', {
      agentUserGroupId: 'S012345',
    }),
    { kind: 'help' },
  );
  assert.equal(parseRoutineCommand('<@U_TEAMMATE>: !routines help', {
    botUserId: 'UBOT',
  }), undefined);
  assert.equal(parseRoutineCommand('<!subteam^S999999|@oncall>: !routines help', {
    agentUserGroupId: 'S012345',
  }), undefined);
  assert.deepEqual(parseRoutineCommand('!routines pause routine_one'), {
    kind: 'control', action: 'pause', routineId: 'routine_one',
  });
  assert.deepEqual(parseRoutineCommand('!routines confirm abcdef'), {
    kind: 'confirm', token: 'abcdef',
  });
  assert.deepEqual(parseRoutineCommand('!routines nonsense'), { kind: 'invalid' });
  assert.equal(parseRoutineCommand('Every weekday at 9 AM, post the support summary.'), undefined);
});

// Defect caught: a command addressed to a moving Agent's released group, which still answers until Slack turns it
// off, not parsed, so it reaches the Agent as an ordinary message.
test("a Routine command addressed to a released user group that still answers is the Agent's command", async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const assignment = (answers: boolean) => ({
      agent: {
        id: 'agent_moving', slackPresence: {
          kind: 'agent_app', requestedHandle: 'moving', normalizedHandle: 'moving', desiredState: 'active', health: 'healthy',
          avatar: { kind: 'generated', revision: 1, seed: 'moving' },
          app: {
            state: 'active', at: 1, app: { appId: 'A0MOVING', clientId: '1.client' }, icon: 'agent_avatar', botUserId: 'UMOVINGBOT',
            installedAt: 1, installedBy: 'U1',
          },
          released: { userGroupId: 'S0MOVING', answers },
        },
      },
    }) as unknown as ResolvedAssignment;
    const help = (answers: boolean) =>
      handleRoutineSlackRequest(turn('<!subteam^S0MOVING|@moving> !routines help'), store, { assignment: assignment(answers) });
    assert.match(await help(true) ?? '', /routines/i);
    assert.equal(await help(false), undefined, 'a group Slack turned off addresses nothing');
  } finally {
    store.close();
  }
});

test('the Routine command handler cannot interpret or persist natural language', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    let membershipChecks = 0;
    const response = await handleRoutineSlackRequestImpl(
      turn('Every weekday at 9 AM, post the support summary.', 'Ev_natural_language'),
      undefined,
      {
        store,
        isActiveActor: async () => { membershipChecks += 1; return true; },
      },
    );
    assert.equal(response, undefined);
    assert.equal(membershipChecks, 0);
    assert.equal((await store.listRoutines('T_TEST', 'C_TEST')).length, 0);
  } finally {
    store.close();
  }
});

test('only a cross-channel Routine list is requester-only', () => {
  assert.equal(routineResponseVisibility('!routines', 'C_TEST'), 'channel');
  assert.equal(routineResponseVisibility('!routines <#C_TEST|current>', 'C_TEST'), 'channel');
  assert.equal(routineResponseVisibility('!routines <#C_OTHER|private>', 'C_TEST'), 'requester');
  assert.equal(routineResponseVisibility('!routines show routine_one', 'C_TEST'), 'channel');
});

test('read-only exact commands do not open process-global identity state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-routine-command-identity-'));
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  try {
    await withEnv({ SLACK_STATE_DB_PATH: dir }, async () => {
      const dependencies = {
        store,
        config,
        capability: enabled,
        canManageChannel: async () => true,
        isActiveActor: async () => true,
      };
      assert.match(
        await handleRoutineSlackRequestImpl(turn('!routines help'), undefined, dependencies) ?? '',
        /Routine controls/,
      );
      assert.match(
        await handleRoutineSlackRequestImpl(turn('!routines'), undefined, dependencies) ?? '',
        /Scheduled work for/,
      );
    });
  } finally {
    config.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inactive identities are denied exact controls but natural language remains outside this lane', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const denied = await handleRoutineSlackRequestImpl(turn('!routines'), undefined, {
      store,
      isActiveActor: async () => false,
    });
    assert.equal(denied, 'Only an active Chickpea member can manage schedules.');
    const natural = await handleRoutineSlackRequestImpl(
      turn('Every weekday at 9 AM, post the support summary.'),
      undefined,
      { store, isActiveActor: async () => false },
    );
    assert.equal(natural, undefined);
  } finally {
    store.close();
  }
});

test('exact ID controls remain authorized, idempotent, and confirmation-bound', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const routine = await seedRoutine(store);
    assert.match(await handleRoutineSlackRequest(turn('!routines'), store) ?? '', new RegExp(routine.id));
    assert.match(
      await handleRoutineSlackRequest(turn(`!routines show ${routine.id}`), store) ?? '',
      /Support steward/,
    );
    assert.match(
      await handleRoutineSlackRequest(turn(`!routines pause ${routine.id}`, 'Ev_pause'), store) ?? '',
      /Routine paused/,
    );
    assert.match(
      await handleRoutineSlackRequest(turn(`!routines resume ${routine.id}`, 'Ev_resume'), store) ?? '',
      /Routine resumed/,
    );
    const runText = await handleRoutineSlackRequest(
      turn(`!routines run ${routine.id}`, 'Ev_run'), store,
    );
    assert.match(runText ?? '', /Routine queued/);
    const replay = await handleRoutineSlackRequest(
      turn(`!routines run ${routine.id}`, 'Ev_run'), store,
    );
    assert.equal(replay, runText);
    assert.equal((await store.listRuns({ routineId: routine.id })).length, 1);

    const deletion = await handleRoutineSlackRequest(
      turn(`!routines delete ${routine.id}`, 'Ev_delete'), store,
    );
    assert.match(deletion ?? '', /Delete routine/);
    assert.equal((await store.getRoutine(routine.id))?.deletedAt, null);
    const token = deletion?.match(/!routines confirm ([A-Za-z0-9._-]+)/)?.[1];
    assert.ok(token);
    assert.match(
      await handleRoutineSlackRequest(turn(`!routines confirm ${token}`, 'Ev_confirm'), store) ?? '',
      /Routine deleted/,
    );
    assert.notEqual((await store.getRoutine(routine.id))?.deletedAt, null);
  } finally {
    store.close();
  }
});

test('exact commands reauthorize the current Channel and hide unauthorized IDs', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const routine = await seedRoutine(store);
    const denied = await handleRoutineSlackRequest(
      turn(`!routines show ${routine.id}`),
      store,
      { canManageChannel: async () => false },
    );
    assert.equal(denied, 'That routine or channel was not found or is unavailable.');
  } finally {
    store.close();
  }
});

test('exact DM commands need no deployment flag and stay scoped across threads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-direct-routine-commands-'));
  const path = join(dir, 'state.db');
  const store = new SqliteRoutineStore(path, () => NOW);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  try {
    const supportAgent = await config.createAgent({
      id: 'agent_direct_support', name: 'Direct support', instructions: 'Help.', enabled: true,
      lifecycle: 'active', creatorMembershipId: 'membership_test',
      editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [],
      repositories: [],
    });
    const salesAgent = await config.createAgent({
      id: 'agent_direct_sales', name: 'Direct sales', instructions: 'Help.', enabled: true,
      lifecycle: 'active', creatorMembershipId: 'membership_test',
      editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [],
      repositories: [],
    });
    const chickpeaAgent = await config.materializeChickpeaAgent();
    const directAssignment = (agent: typeof supportAgent): ResolvedAssignment => ({
      workspaceId: 'T_TEST', channelId: 'D_TEST', agentId: agent.id, agent,
      model: 'openai/gpt-5.6',
      modelAttribution: { source: 'workspace_default', providerId: 'openai', workspaceDefaultRevision: 1 },
    });
    const supportAssignment = directAssignment(supportAgent);
    const salesAssignment = directAssignment(salesAgent);
    const chickpeaAssignment: ResolvedAssignment = {
      ...directAssignment(supportAgent), agentId: chickpeaAgent.id, agent: chickpeaAgent,
    };
    const projection = normalizeRoutineSchedule('0 9 * * 1-5', 'UTC', NOW);
    const destination = {
      kind: 'direct_thread' as const, conversationId: 'D_TEST', threadTs: '100.1',
      ownerMembershipId: 'membership_test',
    };
    const pending = await new RoutineService(store).save({
      action: 'create', actorId: 'U_MEMBER', workspaceId: 'T_TEST', channelId: 'D_TEST',
      destination,
      definition: {
        name: 'Private steward', description: 'Private summary.', taskText: 'Summarize privately.',
        triggerKind: 'schedule', scheduleInput: '0 9 * * 1-5',
        scheduleJson: projection.scheduleJson, timezone: 'UTC', outputPolicy: 'post',
        authorityMode: 'live_direct_member_v1',
      },
      nextRunAt: projection.nextRunAt, projectedDailyStarts: projection.projectedDailyStarts,
      reservations: projection.reservations, sourceVisibility: 'private',
    }, 'routine:test:seed:direct', 'system');
    type AuthorityBinder = NonNullable<NonNullable<
      Parameters<typeof handleRoutineSlackRequestImpl>[2]
    >['bindAuthority']>;
    const bind: AuthorityBinder = async ({ routine, assignment: ownerAssignment }) => {
      const digest = routineDestinationBindingDigest(
        routine.id,
        routine.workspaceId,
        routine.destination as Extract<RoutineDefinition['destination'], { kind: 'direct_thread' }>,
      );
      return config.putAgentScheduleReference({
        boundRoutineVersion: routine.authorityBindingVersion ?? routine.version,
        scheduleId: routine.id, agentId: ownerAssignment.agentId,
        workspaceId: routine.workspaceId, channelId: routine.channelId,
        destinationKind: 'direct_thread', destinationBindingDigest: digest,
        createdByMembershipId: 'membership_test', runsAsMembershipId: 'membership_test',
        authorityReceiptId: `receipt_${routine.id}`, requiredConnectionAccountIds: [], state: 'active',
      }, undefined, 'system');
    };
    const reference = await bind({
      routine: pending,
      assignment: supportAssignment,
      actorMembershipId: 'membership_test',
      env: undefined,
    });
    const routine = await store.activateDirectRoutine({
      routineId: pending.id, expectedVersion: pending.version,
      expectedReferenceRevision: reference.revision,
      destinationBindingDigest: reference.destinationBindingDigest!,
    }, 'system');
    let eventSequence = 0;
    const directTurn = (
      text: string,
      threadTs: string,
      channelId = 'D_TEST',
      channelType = 'im',
    ): NormalizedSlackTurn => ({
      workspaceId: 'T_TEST', channelId, eventId: `Ev_DIRECT_${++eventSequence}`,
      text, userId: 'U_MEMBER', actorMembershipId: 'membership_test',
      messageTs: `${threadTs}2`, threadTs, source: 'dm_message', channelType,
      contextMode: 'dm_history',
    });
    const resolveAuthority = async (target: RoutineDefinition) => ({
      reference: (await config.getAgentScheduleReference(target.id))!,
      agent: supportAgent,
      agentGrants: [],
      assignment: supportAssignment as ResolvedAssignment & {
        model: string;
        modelAttribution: NonNullable<ResolvedAssignment['modelAttribution']>;
      },
      actorSlackUserId: 'U_MEMBER', actorRole: 'member' as const, effectiveConnections: [],
    });
    const handle = (
      requestTurn: NormalizedSlackTurn,
      currentAssignment: ResolvedAssignment,
      extra: Partial<Parameters<typeof handleRoutineSlackRequestImpl>[2]> = {},
    ) => handleRoutineSlackRequestImpl(requestTurn, undefined, {
      store, config, capability: enabled, now: () => NOW,
      canManageChannel: async () => { throw new Error('DM commands must not authorize as Channels'); },
      isActiveActor: async () => true, assignment: currentAssignment,
      bindAuthority: bind,
      checkAuthority: async () => ({ current: undefined, destinationBindingDigest: null }),
      resolveAuthority, ...extra,
    });

    assert.match(await handle(directTurn('!routines', '200.1'), supportAssignment) ?? '',
      /Scheduled work in this DM/);
    assert.match(await handle(
      directTurn(`!routines show ${routine.id}`, '200.1'), supportAssignment,
    ) ?? '', /Private steward/);
    assert.match(await handle(
      directTurn(`!routines show ${routine.id}`, '200.1'), salesAssignment,
    ) ?? '', /Mention @Chickpea/);
    assert.match(await handle(
      directTurn(`!routines show ${routine.id}`, '200.1'), chickpeaAssignment,
    ) ?? '', /Private steward/);
    assert.equal(await handle(
      directTurn(`!routines show ${routine.id}`, '200.1', 'D_OTHER'), supportAssignment,
    ), 'That routine or channel was not found or is unavailable.');
    assert.equal(await handle(
      { ...directTurn('<@UBOT> !routines', '200.1', 'C_GROUP_DM', 'mpim'), source: 'app_mention' },
      supportAssignment,
    ), undefined, 'no routine command runs in a group DM');

    assert.match(await handle(
      directTurn(`!routines run ${routine.id}`, '210.1'), chickpeaAssignment,
    ) ?? '', /Routine queued/);
    assert.equal((await store.listRuns({ routineId: routine.id })).length, 1);
    assert.match(await handle(
      directTurn(`!routines clone ${routine.id}`, '220.1'), supportAssignment,
    ) ?? '', /Routine created/);
    const copy = (await store.listRoutines('T_TEST', 'D_TEST'))
      .find(({ id }) => id !== routine.id)!;
    assert.deepEqual(copy.destination, {
      kind: 'direct_thread', conversationId: 'D_TEST', threadTs: '220.1',
      ownerMembershipId: 'membership_test',
    });
    assert.equal(copy.state, 'active');
    assert.equal((await config.getAgentScheduleReference(copy.id))?.agentId, supportAgent.id);

    assert.match(await handle(
      directTurn(`!routines clone ${routine.id}`, '300.1'), chickpeaAssignment,
    ) ?? '', /Routine created/);
    const chickpeaCopy = (await store.listRoutines('T_TEST', 'D_TEST'))
      .find(({ destination }) =>
        destination.kind === 'direct_thread' && destination.threadTs === '300.1')!;
    assert.equal(chickpeaCopy.state, 'active');
    assert.equal(
      (await config.getAgentScheduleReference(chickpeaCopy.id))?.agentId,
      supportAgent.id,
    );

    assert.match(await handle(
      directTurn(`!routines pause ${routine.id}`, '400.1'), supportAssignment,
    ) ?? '', /Routine paused/);
  } finally {
    config.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unsupported deployments report capability state without disclosing Routine IDs', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  const unavailable: RoutineCapability = {
    target: 'node', available: false, enabled: false, reason: 'unsupported_target',
  };
  try {
    assert.match(
      await handleRoutineSlackRequest(turn('!routines'), store, { capability: unavailable }) ?? '',
      /Scheduling is unavailable on this deployment/,
    );
    assert.equal(
      await handleRoutineSlackRequest(turn('!routines show routine_secret'), store, {
        capability: unavailable,
      }),
      'That routine or channel was not found or is unavailable.',
    );
  } finally {
    store.close();
  }
});

test('pre-upgrade schedule edit confirmations require a fresh request without changing the schedule', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const routine = await seedRoutine(store);
    const confirmation = await new RoutineService(store).createConfirmation({
      action: 'delete', routineId: routine.id, expectedVersion: routine.version,
      actorId: 'U_MEMBER', workspaceId: 'T_TEST', channelId: 'C_TEST',
    });
    // Current APIs only issue deletion receipts. Supply the historical persisted
    // edit shape at the store-read seam, then exercise the real command handler.
    const legacyStore = new Proxy(store, { get(target, key, receiver) {
      if (key === 'getConfirmation') return async (tokenHash: string) => {
        const saved = await target.getConfirmation(tokenHash);
        return saved ? { ...saved, draft: { action: 'edit', routineId: routine.id,
          expectedVersion: routine.version, definition: { ...routine, taskText: 'Change the old task.' },
          nextRunAt: routine.nextRunAt, projectedDailyStarts: routine.projectedDailyStarts,
          reservations: routine.reservationWindows } } : undefined;
      };
      return Reflect.get(target, key, receiver);
    } });
    const reply = await handleRoutineSlackRequest(turn(`!routines confirm ${confirmation.token}`), legacyStore);
    assert.match(reply ?? '', /older schedule confirmation cannot be applied/);
    assert.equal((await store.getRoutine(routine.id))!.version, routine.version);
    assert.equal((await store.getRoutine(routine.id))!.taskText, routine.taskText);
  } finally { store.close(); }
});

test('a clone whose required connection the member no longer holds writes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-clone-connection-'));
  const path = join(dir, 'state.db');
  const store = new SqliteRoutineStore(path, () => NOW);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const identity = new SqliteIdentityStore(':memory:');
  try {
    const owner = await createSlackOwner(identity, { teamId: 'T_TEST', userId: 'U_MEMBER', suffix: 'clone_connection' });
    const agent = await config.createAgent({
      id: 'agent_clone', name: 'Clone Agent', instructions: 'Help.', enabled: true, lifecycle: 'active',
      creatorMembershipId: owner.membership.id, editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    await config.putAgentChannelGrant({
      workspaceId: 'T_TEST', channelId: 'C_TEST', agentId: agent.id,
      status: 'active', createdByMembershipId: owner.membership.id,
    }, undefined, 'system');
    const account = await config.putConnectionAccount({
      id: 'connection_crm', workspaceId: 'T_TEST', ownerKind: 'team', createdByMembershipId: owner.membership.id,
      providerId: 'test-provider', label: 'CRM', secretRefId: 'secret_crm', lifecycle: 'ready',
      policy: {
        kind: 'api', allowedHosts: ['api.example.test'], pathPrefixes: ['/'],
        headerName: 'Authorization', allowedMethods: ['GET'], authMode: 'credential',
      },
    }, undefined, 'system');
    const source = await seedRoutine(store);
    await config.putAgentScheduleReference({
      scheduleId: source.id, agentId: agent.id, workspaceId: 'T_TEST', channelId: 'C_TEST',
      destinationKind: 'channel', destinationBindingDigest: null,
      createdByMembershipId: owner.membership.id, runsAsMembershipId: owner.membership.id,
      authorityReceiptId: 'schedule_authority_clone', requiredConnectionAccountIds: [account.id],
      boundRoutineVersion: source.version, state: 'active',
    }, undefined, 'system');
    const channelAssignment: ResolvedAssignment = {
      workspaceId: 'T_TEST', channelId: 'C_TEST', agentId: agent.id, agent,
    };
    const clone = (eventId: string) => handleRoutineSlackRequestImpl(
      { ...turn(`!routines clone ${source.id}`, eventId), userId: owner.binding.slackUserId, actorMembershipId: owner.membership.id },
      undefined,
      {
        store, config, identity, capability: enabled, now: () => NOW,
        canManageChannel: async () => true, assignment: channelAssignment,
      },
    );

    const refused = await clone('Ev_CLONE_REFUSED');
    assert.doesNotMatch(refused ?? '', /Routine created/);
    assert.deepEqual((await store.listRoutines('T_TEST', 'C_TEST')).map(({ id }) => id), [source.id],
      'a refused clone leaves no routine behind');
    assert.deepEqual((await config.listAgentScheduleReferences(agent.id)).map(({ scheduleId }) => scheduleId), [source.id]);

    await config.putAgentConnectionBinding({
      agentId: agent.id, connectionAccountId: account.id, providerId: account.providerId,
      allowedCapabilities: [], enabled: true,
    }, 'system');
    assert.match(await clone('Ev_CLONE_ACCEPTED') ?? '', /Routine created/);
    const copies = (await store.listRoutines('T_TEST', 'C_TEST')).filter(({ id }) => id !== source.id);
    assert.equal(copies.length, 1);
    assert.equal(copies[0]!.state, 'active');
    assert.deepEqual((await config.getAgentScheduleReference(copies[0]!.id))?.requiredConnectionAccountIds, [account.id]);
  } finally {
    identity.close();
    config.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a disabled routine shows no next run in the exact list and detail', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const routine = await seedRoutine(store);
    assert.match(
      await handleRoutineSlackRequest(turn(`!routines disable ${routine.id}`, 'Ev_disable'), store) ?? '',
      /Routine disabled/,
    );
    assert.match(await handleRoutineSlackRequest(turn('!routines'), store) ?? '', /\*\*Next:\*\* None/);
    assert.match(
      await handleRoutineSlackRequest(turn(`!routines show ${routine.id}`), store) ?? '',
      /\*\*Next occurrence:\*\* none/,
    );
  } finally {
    store.close();
  }
});

test('a saved request reads a user-group mention as the group\'s name', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  try {
    await config.createAgent({
      id: 'agent_support', name: 'Support', instructions: 'Help.', enabled: true, lifecycle: 'active',
      creatorMembershipId: 'membership_test', editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'healthy',
        userGroupId: 'S0SUPPORT', avatar: { kind: 'generated', seed: 'support', revision: 1 },
      },
    });
    const projection = normalizeRoutineSchedule('0 9 * * 1-5', 'UTC', NOW);
    const routine = await new RoutineService(store).save({
      action: 'create',
      actorId: 'U_MEMBER',
      workspaceId: 'T_TEST',
      channelId: 'C_TEST',
      definition: {
        name: 'Support digest', description: 'Posts the digest.', taskText: 'Post the digest.',
        triggerKind: 'schedule', scheduleInput: '0 9 * * 1-5', scheduleJson: projection.scheduleJson,
        timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1',
      },
      nextRunAt: projection.nextRunAt,
      projectedDailyStarts: projection.projectedDailyStarts,
      reservations: projection.reservations,
      provenance: {
        sourceKind: 'slack_request',
        requestText: '<!subteam^S0SUPPORT>  every weekday post the digest and ask <!subteam^S0OPS|@ops> or <!subteam^S0GONE>',
        eventId: 'channel_0123456789abcdef0123456789abcdef',
        messageTs: '1785000000.000100',
        threadTs: '1785000000.000100',
        authoritySource: 'current_request',
      },
    }, 'routine:test:seed:support-digest', 'system');
    const detail = await handleRoutineSlackRequest(turn(`!routines show ${routine.id}`), store, { config }) ?? '';
    const name = (handle: string) => `@${SLACK_MENTION_BREAK}${handle}`;
    assert.ok(detail.includes(
      `**Source request:** ${name('support')}  every weekday post the digest and ask ${name('ops')} or ${name('user-group')}\n`,
    ), detail);
    assert.doesNotMatch(detail, /subteam/);
  } finally {
    config.close();
    store.close();
  }
});

for (const action of ['clone', 'run', 'resume']) {
  test('a shared ' + action + ' refusal names no member or payment source', async t => {
    const f = await scheduleKit();
    t.after(() => f.db.close());
    const routine = await f.add();
    const agent = await f.config.getAgent(AGENT);
    await enroll(f.config, AGENT);
    const control = t.mock.method(f.routines, 'control');
    const text = await handleRoutineSlackRequest({
      ...turn(`!routines ${action} ${routine.id}`), workspaceId: routine.workspaceId, channelId: routine.channelId,
      actorMembershipId: f.actor.actorId,
    }, f.routines, {
      config: f.config, identity: f.dependencies.identity,
      assignment: { ...assignment, agentId: AGENT, agent, workspaceId: routine.workspaceId, channelId: routine.channelId },
      canManageChannel: async () => false,
      checkAuthority: async () => { throw new Error('unexpected clone'); },
      resolveAuthority: async () => { throw new Error('unexpected resolution'); },
    });
    assert.equal(control.mock.callCount(), 0);
    assert.equal(text, 'That routine or channel was not found or is unavailable.');
    assert.equal(f.allRoutines().length, 1);
    assert.deepEqual(await f.routines.listRuns(), []);
  });
}

for (const runsAs of [CREATOR, ADMIN]) test(runsAs === CREATOR
  ? 'exact commands clone and run a Channel schedule as its creator'
  : 'a creator can clone a teammate schedule without pausing the original', async t => {
  const f = await scheduleKit();
  t.after(() => f.db.close());
  t.after(routeForEnrollment(AGENT, f.actor.actorId));
  t.mock.method(Date, 'now', () => NOW);
  await f.join();
  const { id, workspaceId, channelId } = await f.add('routine_source', runsAs);
  t.after(fixtureKeyring());
  await workspaceIdentity(f.config, workspaceId);
  await f.config.ensureWorkspaceInstallation({ workspaceId, transportMode: 'direct', botUserId: 'UBOT', runtimeContract: 'chickpea-v1' });
  await enroll(f.config, AGENT, 'anthropic/claude-sonnet-4-6');
  const agent = await f.config.getAgent(AGENT);
  const command = (action: string) => handleRoutineSlackRequestImpl({
    ...turn('!routines ' + action + ' ' + id), workspaceId, channelId, userId: 'U0CREATOR',
    actorMembershipId: f.actor.actorId,
  }, undefined, {
    store: f.routines, config: f.config, identity: f.dependencies.identity, capability: enabled,
    assignment: { ...assignment, agent, agentId: AGENT, workspaceId, channelId },
    now: () => NOW, canManageChannel: async () => true,
    installationContext: { client: { conversations: { info: async () => ({ ok: true,
      channel: { id: channelId, team_id: workspaceId, is_member: true } }) } } } as never,
  });
  const cloned = await command('clone');
  const copy = (await f.routines.listRoutines()).find(routine => routine.id !== id);
  assert.ok(copy, cloned ?? 'Missing clone reply');
  assert.equal((await f.config.getAgentScheduleReference(copy.id))?.runsAsMembershipId, f.actor.actorId);
  if (runsAs === ADMIN) {
    const { runs } = await f.routines.claimDueSchedules({ now: copy.nextRunAt!, limit: 2, owner: 'timer' });
    assert.deepEqual(runs.map(r => r.routineId), [copy.id]);
    assert.equal(runs[0]!.status, 'queued');
    assert.equal((await f.routines.getRoutine(id))?.state, 'active');
    assert.equal((await f.config.getAgentScheduleReference(id))?.runsAsMembershipId, ADMIN);
    return;
  }
  const manual = await command('run');
  assert.equal((await f.routines.listRuns({ routineId: id })).length, 1, manual ?? 'Missing run reply');
  assert.ok(savedSubscription(f.config));
});

for (const engine of ['claude-code', 'codex'] as const) test(engine + ' lets a teammate run, clone and resume under ordinary Channel permissions', async t => {
  const f = await scheduleKit();
  t.after(() => f.db.close());
  t.after(routeForEnrollment(AGENT, CREATOR, engine));
  await f.join();
  const { id, workspaceId, channelId } = await f.add();
  t.after(fixtureKeyring());
  t.mock.method(Date, 'now', () => NOW);
  await workspaceIdentity(f.config, workspaceId);
  await f.config.ensureWorkspaceInstallation({ workspaceId, transportMode: 'direct', botUserId: 'UBOT', runtimeContract: 'chickpea-v1' });
  await enroll(f.config, AGENT, engine === 'codex' ? 'openai/gpt-6.1-terra' : undefined, engine);
  const agent = await f.config.getAgent(AGENT);
  const control = t.mock.method(f.routines, 'control');
  for (const action of ['run', 'clone', 'resume']) {
    if (action === 'resume') {
      await f.routines.control({ ...f.actor, routineId: id, expectedVersion: 1,
        action: 'pause', idempotencyKey: 'pause:creator' }, { kind: 'member', membershipId: CREATOR });
      control.mock.resetCalls();
    }
    const reply = await handleRoutineSlackRequestImpl({
      ...turn('!routines ' + action + ' ' + id), workspaceId, channelId, userId: 'U0ADMIN', actorMembershipId: ADMIN,
    }, undefined, {
      store: f.routines, config: f.config, identity: f.dependencies.identity, capability: enabled,
      assignment: { ...assignment, agent, agentId: AGENT, workspaceId, channelId },
      now: () => NOW, canManageChannel: async () => true,
      installationContext: { client: { conversations: { info: async () => ({ ok: true,
        channel: { id: channelId, team_id: workspaceId, is_member: true } }) } } } as never,
    });
    if (action === 'run') {
      const job = f.db.get('SELECT engine_run_json FROM routine_runs WHERE routine_id = ?', id);
      assert.ok(job, reply ?? 'Run was not queued');
      const marker = JSON.parse(String(job.engine_run_json));
      assert.deepEqual([marker.requesterMembershipId, marker.runsAsMembershipId], [ADMIN, CREATOR]);
    } else if (action === 'clone') {
      const copy = (await f.routines.listRoutines()).find(r => r.id !== id);
      assert.ok(copy, reply ?? 'Clone was not saved');
      assert.equal((await f.config.getAgentScheduleReference(copy.id))?.runsAsMembershipId, ADMIN);
    } else {
      assert.equal(control.mock.callCount(), 1);
      assert.equal((await f.routines.getRoutine(id))?.state, 'active');
    }
  }
});
