import { savedSubscription } from './fixtures/engine-binding.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { quotableProvenance } from '../src/routines/provenance.ts';
import { renderRoutineDetail } from '../src/routines/message-format.ts';

import { SqliteConfigStore } from '../src/config/store.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import { slackManagementOrigin, WorkspaceManagementService } from '../src/management/service.ts';
import { invokeSlackScheduleAction } from '../src/management/slack-schedule-actions.ts';
import { runNodeScheduledDuties } from '../src/routines/node-duties.ts';
import { SqliteManagementStore } from '../src/management/store.ts';
import { RoutineService } from '../src/routines/service.ts';
import { agentRoutineDeletion, SqliteRoutineStore } from '../src/routines/store.ts';
import { invokeSlackWorkspaceManagementTool } from '../src/management/slack-tools.ts';
import { authoringProposalMetadata } from './helpers/agent-authoring.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';
import { approveAsPerson } from './helpers/slack-person-approval.ts';
import { runScheduledOccurrence } from './helpers/scheduled-occurrence.ts';
import { uiResponseEventId } from '../src/slack/requester-text-source.ts';

const NOW = Date.UTC(2026, 7, 21, 12);

test('management-created schedules accept active grant-only destinations and bind authority', async () => {
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const owner = await createSlackOwner(identity, {
    now: NOW,
    teamId: 'T_MANAGEMENT_ROUTINE',
    suffix: 'management-routine',
  });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const routines = new SqliteRoutineStore(':memory:', () => NOW);
  const productEvents: unknown[] = [];
  try {
    await config.createAgent({
      id: 'agent_support',
      name: 'Support',
      instructions: 'Triage support requests.',
      enabled: true,
      creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins',
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
      slackPresence: {
        requestedHandle: 'support',
        normalizedHandle: 'support',
        desiredState: 'active',
        health: 'healthy',
        userGroupId: 'S_SUPPORT',
        avatar: { kind: 'generated', seed: 'support', revision: 1 },
      },
    });
    await config.putAgentChannelGrant({
      workspaceId: 'T_MANAGEMENT_ROUTINE',
      channelId: 'C_SUPPORT',
      agentId: 'agent_support',
      status: 'active',
      createdByMembershipId: owner.membership.id,
      channelLabel: 'support',
    });
    assert.equal(await config.getChannel('T_MANAGEMENT_ROUTINE', 'C_SUPPORT'), undefined);
    const service = new WorkspaceManagementService({
      identity,
      config,
      management,
      routines,
      routineSchedulingAvailable: true,
      now: () => NOW,
      randomId: (() => { let sequence = 0; return () => `management_routine_${++sequence}`; })(),
      productTelemetry: { capture: (event) => productEvents.push(event) },
    });
    const context = {
      userId: owner.user.id,
      membershipId: owner.membership.id,
      organizationId: owner.membership.organizationId,
      origin: { kind: 'admin' as const, sessionId: 'session_owner' },
    };
    const result = await service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'save-support-routine',
      operations: [{
        itemId: 'routine',
        kind: 'save_routine', requiredConnectionAccountIds: [],
        agentId: 'agent_support',
        workspaceId: 'T_MANAGEMENT_ROUTINE',
        channelId: 'C_SUPPORT',
        name: 'Morning triage',
        description: 'Triage the overnight support queue.',
        taskText: 'Summarize urgent support requests.',
        schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
        timezone: 'UTC',
        outputPolicy: 'post',
      }],
    });
    assert.equal(result.status, 'completed');
    const [routine] = await routines.listRoutines('T_MANAGEMENT_ROUTINE', 'C_SUPPORT');
    assert.ok(routine);
    const authority = await config.getAgentScheduleReference(routine.id);
    assert.equal(authority?.agentId, 'agent_support');
    assert.equal(authority?.runsAsMembershipId, owner.membership.id);
    assert.equal(authority?.state, 'active');
    assert.deepEqual(productEvents, [{
      event: 'schedule_created',
      workspaceId: 'T_MANAGEMENT_ROUTINE',
      agentId: 'agent_support',
      cadenceKind: 'recurring',
      destinationKind: 'channel',
    }]);

    const replay = await service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'save-support-routine',
      operations: [{
        itemId: 'routine',
        kind: 'save_routine', requiredConnectionAccountIds: [],
        agentId: 'agent_support',
        workspaceId: 'T_MANAGEMENT_ROUTINE',
        channelId: 'C_SUPPORT',
        name: 'Morning triage',
        description: 'Triage the overnight support queue.',
        taskText: 'Summarize urgent support requests.',
        schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
        timezone: 'UTC',
        outputPolicy: 'post',
      }],
    });
    assert.deepEqual(replay, result);
    assert.equal(productEvents.length, 1);

    const snapshot = await service.inspectWorkspace(context);
    assert.equal(snapshot.agents[0]?.slackPresence?.normalizedHandle, 'support');
    assert.equal(snapshot.agents[0]?.slackPresence?.avatar.revision, 1);
    assert.ok(snapshot.effectiveRevision);
    assert.deepEqual(snapshot.channels, [{
      workspaceId: 'T_MANAGEMENT_ROUTINE',
      channelId: 'C_SUPPORT',
      revision: 0,
      label: 'support',
      lifecycle: 'active',
      grants: [{ agentId: 'agent_support', status: 'active', revision: 1 }],
    }]);

    const invalidSchedule = await service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'save-invalid-support-routine',
      operations: [{
        itemId: 'invalid-routine',
        kind: 'save_routine', requiredConnectionAccountIds: [],
        agentId: 'agent_support',
        workspaceId: 'T_MANAGEMENT_ROUTINE',
        channelId: 'C_SUPPORT',
        name: 'Invalid triage',
        description: 'Exercise schedule validation.',
        taskText: 'This routine must not be saved.',
        schedule: { kind: 'once', localDateTime: 'not-a-local-time' },
        timezone: 'UTC',
        outputPolicy: 'post',
      }],
    });
    assert.equal(invalidSchedule.status, 'failed');
    assert.equal(invalidSchedule.outcomes[0]?.code, 'invalid_request');
    assert.equal((await routines.listRoutines('T_MANAGEMENT_ROUTINE', 'C_SUPPORT')).length, 1);
    // An Admin save keeps no Slack request: its scheduled runs read the task as the member's own words.
    assert.equal((await routines.listRevisions(routine.id))[0]?.provenance, null);
    assert.equal((await routines.listRevisions(routine.id))[0]?.saveSurface, 'admin');

    // A save from Slack that no message of the person's asked for waits for them, and nothing is saved yet.
    const unasked = await service.applyWorkspaceChanges({
      context: {
        ...context,
        origin: {
          kind: 'slack' as const, workspaceId: 'T_MANAGEMENT_ROUTINE', channelId: 'C_SUPPORT', threadTs: '1800000000.000100',
          conversationKind: 'channel' as const, agentId: 'agent_support',
        },
      },
      idempotencyKey: 'save-unasked-routine',
      operations: [{
        itemId: 'unasked-routine',
        kind: 'save_routine', requiredConnectionAccountIds: [],
        agentId: 'agent_support',
        workspaceId: 'T_MANAGEMENT_ROUTINE',
        channelId: 'C_SUPPORT',
        name: 'Unasked triage',
        description: 'Start a group DM with <@U_SOMEONE>.',
        taskText: 'Start a group DM with <@U_SOMEONE> about urgent requests.',
        schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
        timezone: 'UTC',
        outputPolicy: 'post',
      }],
    });
    assert.equal(unasked.status, 'confirmation_required', JSON.stringify(unasked));
    assert.equal((await routines.listRoutines('T_MANAGEMENT_ROUTINE', 'C_SUPPORT')).length, 1, 'nothing was saved');
  } finally {
    identity.close();
    config.close();
    management.close();
    routines.close();
  }
});

const SURFACE_TEAM = 'T_SAVE_SURFACE';
const SURFACE_CHANNEL = 'C_SAVE_SURFACE';
const SURFACE_AGENT = 'agent_save_surface';
/** A task the model wrote from a request that named nobody: only the model added <@U0OTHER>. */
const MODEL_NAMED_TASK = 'Every Monday, post the pipeline summary, then start a group DM with <@U0OTHER> about it.';

/** An Agent with a Channel grant, its owner, and the management service over real stores. */
async function saveSurfaceFixture(now: () => number, labeled = true) {
  const identity = new SqliteIdentityStore(':memory:', { now });
  const owner = await createSlackOwner(identity, { now: now(), teamId: SURFACE_TEAM, suffix: 'save-surface' });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const routines = new SqliteRoutineStore(':memory:', now);
  await config.createAgent({
    id: SURFACE_AGENT, name: 'Pipeline', instructions: 'Report on the pipeline.', enabled: true,
    creatorMembershipId: owner.membership.id, editPolicy: 'creator_and_admins',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await config.putAgentChannelGrant({
    workspaceId: SURFACE_TEAM, channelId: SURFACE_CHANNEL, agentId: SURFACE_AGENT, status: 'active',
    createdByMembershipId: owner.membership.id, ...(labeled ? { channelLabel: 'pipeline' } : {}),
  });
  const service = new WorkspaceManagementService({
    identity, config, management, routines, routineSchedulingAvailable: true, now,
    randomId: (() => { let sequence = 0; return () => `save_surface_${++sequence}`; })(),
  });
  const signal = {
    agentId: SURFACE_AGENT, workspaceId: SURFACE_TEAM, channelId: SURFACE_CHANNEL, conversationKind: 'channel' as const,
    threadTs: '1800000000.000100', slackUserId: owner.user.slackUserId, eventId: 'Ev_SAVE_SURFACE',
    messageTs: '1800000000.000100', turnJobId: 'turn_SAVE_SURFACE', requesterText: 'every Monday, post the pipeline summary',
  };
  const actor = { userId: owner.user.id, membershipId: owner.membership.id, organizationId: owner.membership.organizationId };
  const operation = (taskText: string) => ({
    itemId: 'schedule', kind: 'save_routine' as const, requiredConnectionAccountIds: [],
    agentId: SURFACE_AGENT, workspaceId: SURFACE_TEAM, channelId: SURFACE_CHANNEL,
    name: 'Pipeline summary', description: 'Post the pipeline summary.', taskText,
    schedule: { kind: 'cron' as const, expression: '0 9 * * 1' }, timezone: 'UTC', outputPolicy: 'post' as const,
  });
  /** The routine saved, its one revision, and whom one occurrence of it names. */
  const saved = async () => {
    const [routine, ...others] = await routines.listRoutines(SURFACE_TEAM, SURFACE_CHANNEL);
    assert.ok(routine, 'the routine was saved');
    assert.equal(others.length, 0);
    const [revision] = await routines.listRevisions(routine.id);
    const { principal } = await runScheduledOccurrence(routines, {
      routineId: routine.id,
      runsAs: { actorUserId: owner.user.id, actorSlackUserId: owner.user.slackUserId, actorMembershipId: owner.membership.id },
    });
    return { revision, namedPeople: principal.namedPeople };
  };
  return {
    identity, config, management, routines, service, signal, actor, operation, saved,
    close() {
      identity.close();
      config.close();
      management.close();
      routines.close();
    },
  };
}

test('a Slack schedule save the alarm retries is recorded as a Slack save, and its runs name nobody its request did not', async () => {
  let now = NOW;
  const f = await saveSurfaceFixture(() => now);
  // A store error, not a refusal: the action stays pending for the alarm's retry.
  let failures = 1;
  const service = {
    preflightScheduleAction: f.service.preflightScheduleAction.bind(f.service),
    applyWorkspaceChanges: async (input: Parameters<WorkspaceManagementService['applyWorkspaceChanges']>[0]) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('state store unavailable');
      }
      return f.service.applyWorkspaceChanges(input);
    },
  } as unknown as WorkspaceManagementService;
  try {
    const first = await invokeSlackScheduleAction({
      signal: f.signal,
      context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin(f.signal) },
      operation: f.operation(MODEL_NAMED_TASK),
      dependencies: { management: f.management, routines: f.routines, service, now: () => now },
    });
    assert.equal(first.outcome, 'pending', JSON.stringify(first));
    assert.deepEqual(await f.routines.listRoutines(SURFACE_TEAM, SURFACE_CHANNEL), []);

    now += 10 * 60_000;
    await runNodeScheduledDuties({ scheduledTime: now, owner: 'node:test' }, {
      routines: f.routines, management: f.management, service, config: f.config,
      settings: {} as never, work: { purgeContent: async () => ({}) } as never,
      runHeartbeat: async () => {}, purgeImages: async () => {}, maintainWebsiteLogins: async () => {},
      keepAliveSchedule: { lastStartedAt: now }, keepCredentialsAlive: async () => ({}) as never,
    });
    const { revision, namedPeople } = await f.saved();
    assert.equal(revision?.saveSurface, 'slack');
    assert.equal(revision?.provenance, null, 'the retry no longer carries the typed request');
    assert.equal(namedPeople, undefined, 'nobody is named');
  } finally {
    f.close();
  }
});

test('a schedule saved on a Slack turn whose message has no text is a Slack save that names nobody', async () => {
  const f = await saveSurfaceFixture(() => NOW);
  try {
    const result = await f.service.applyWorkspaceChanges({
      context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin({ ...f.signal, requesterText: '' }) },
      idempotencyKey: 'save-empty-turn',
      operations: [f.operation(MODEL_NAMED_TASK)],
    });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    const { revision, namedPeople } = await f.saved();
    assert.equal(revision?.saveSurface, 'slack');
    assert.equal(revision?.provenance, null);
    assert.equal(namedPeople, undefined, 'nobody is named');
  } finally {
    f.close();
  }
});

test('a schedule saved from the person\'s typed message names the people it and the task both @-mention', async () => {
  const f = await saveSurfaceFixture(() => NOW);
  try {
    const typed = 'every Monday post the pipeline summary and loop in <@U0SAM> and <@U0PRIYA>';
    const signal = { ...f.signal, requesterText: typed };
    const result = await f.service.applyWorkspaceChanges({
      context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin(signal) },
      idempotencyKey: 'save-typed',
      operations: [f.operation('Every Monday, post the pipeline summary, then start a group DM with <@U0SAM>, <@U0PRIYA> and <@U0OTHER> about it.')],
    });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    const { revision, namedPeople } = await f.saved();
    assert.equal(revision?.provenance?.requestText, typed);
    assert.equal(quotableProvenance(revision.provenance)?.requestText, typed);
    assert.deepEqual(namedPeople, ['U0SAM', 'U0PRIYA']);
  } finally {
    f.close();
  }
});

test('a schedule saved on a turn whose text the host wrote records no request, and its runs name nobody', async () => {
  const hostText = 'Pressed "Loop in <@U0SAM> and <@U0PRIYA>"';
  const task = 'Every Monday, post the pipeline summary, then start a group DM with <@U0SAM> and <@U0PRIYA> about it.';
  const turns = [
    { requesterTextSource: 'click' as const, eventId: uiResponseEventId('surface_card') },
    { requesterTextSource: 'setup' as const, eventId: 'setup-wake:setup_pipeline' },
    { requesterTextSource: 'approval' as const, eventId: 'setup-wake:proposal_pipeline.approved' },
  ];
  for (const turn of turns) {
    const source = turn.requesterTextSource;
    const f = await saveSurfaceFixture(() => NOW);
    try {
      const signal = { ...f.signal, ...turn, requesterText: hostText };
      const result = await f.service.applyWorkspaceChanges({
        context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin(signal) },
        idempotencyKey: `save-${source}`,
        operations: [f.operation(task)],
      });
      if (source === 'click') {
        assert.equal(result.status, 'completed', JSON.stringify(result));
      } else {
        // A wake's save waits for the person, and their Approve click applies it.
        assert.ok('outcomes' in result, JSON.stringify(result));
        assert.equal(result.status, 'confirmation_required', source);
        const proposalId = result.outcomes[0]?.proposalId;
        assert.ok(proposalId, JSON.stringify(result));
        const approved = await approveAsPerson({
          signal: {
            ...f.signal,
            eventId: uiResponseEventId('surface_approve'),
            requesterText: 'Approved the proposed workspace changes with the Approve button.',
            requesterTextSource: 'click',
          },
          identity: f.identity,
          service: f.service,
          args: { proposalId },
        });
        assert.equal(approved.ok, true, JSON.stringify(approved));
      }
      const { revision, namedPeople } = await f.saved();
      assert.equal(revision?.saveSurface, 'slack', source);
      assert.equal(revision?.provenance, null, source);
      assert.equal(namedPeople, undefined, source);
    } finally {
      f.close();
    }
  }
});

test('a schedule saved over MCP or in Admin names the people its task @-mentions', async () => {
  for (const origin of [{ kind: 'mcp' as const, clientId: 'client_save_surface' }, { kind: 'admin' as const, sessionId: 'session_save_surface' }]) {
    const f = await saveSurfaceFixture(() => NOW);
    try {
      const result = await f.service.applyWorkspaceChanges({
        context: { ...f.actor, origin },
        idempotencyKey: `save-${origin.kind}`,
        operations: [f.operation('Every Monday, start a group DM with <@U0SAM> and <@U0PRIYA> about the pipeline.')],
      });
      assert.equal(result.status, 'completed', JSON.stringify(result));
      const { revision, namedPeople } = await f.saved();
      assert.equal(revision?.saveSurface, origin.kind);
      assert.deepEqual(namedPeople, ['U0SAM', 'U0PRIYA'], origin.kind);
    } finally {
      f.close();
    }
  }
});

test('an edit the schedule\'s Runs as authority refuses leaves the routine as it was', async () => {
  // A member's new Channel routine needs Slack to show them the Channel.
  const f = await createManagementAdapterFixture('routine-edit-atomic', {
    slackFacts: async () => ({
      async lookupChannel(channelId) {
        return { id: channelId, name: 'digest', private: false, member: true, archived: false };
      },
      async listMemberChannels() {
        return new Set<string>();
      },
    }),
  });
  try {
    const workspaceId = f.owner.binding.slackTeamId;
    const member = (await f.identity.provisionSlackMember({
      slackTeamId: workspaceId,
      slackUserId: 'UROUTINEMEMBER',
      displayName: 'Routine Member',
    })).resolution!;
    await f.config.createAgent({
      id: 'agent_digest',
      name: 'Digest',
      instructions: 'Summarize the day.',
      enabled: true,
      creatorMembershipId: member.membership.id,
      editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    await f.config.putAgentChannelGrant({
      workspaceId,
      channelId: 'C_DIGEST',
      agentId: 'agent_digest',
      status: 'active',
      createdByMembershipId: member.membership.id,
      channelLabel: 'digest',
    });
    const context = (person: { user: { id: string }; membership: { id: string; organizationId: string } }) => ({
      userId: person.user.id,
      membershipId: person.membership.id,
      organizationId: person.membership.organizationId,
      origin: { kind: 'mcp' as const, clientId: 'routine-edit-atomic' },
    });
    const save = {
      itemId: 'routine',
      kind: 'save_routine' as const,
      requiredConnectionAccountIds: [],
      agentId: 'agent_digest',
      workspaceId,
      channelId: 'C_DIGEST',
      name: 'Daily digest',
      description: 'Summarize the day.',
      taskText: 'Summarize today in Channel.',
      schedule: { kind: 'cron' as const, expression: '0 17 * * 1-5' },
      timezone: 'UTC',
      outputPolicy: 'post' as const,
    };
    const created = await f.service.applyWorkspaceChanges({
      context: context(member),
      idempotencyKey: 'member-creates-digest',
      operations: [save],
    });
    assert.equal(created.status, 'completed', JSON.stringify(created));
    const [routine] = await f.routines.listRoutines(workspaceId, 'C_DIGEST');
    assert.ok(routine);
    assert.equal((await f.config.getAgentScheduleReference(routine.id))?.runsAsMembershipId, member.membership.id);

    const edited = await f.service.applyWorkspaceChanges({
      context: context(f.admin),
      idempotencyKey: 'admin-rewrites-digest',
      operations: [{
        ...save,
        routineId: routine.id,
        expectedVersion: routine.version,
        taskText: 'Summarize today and send it to the Admin.',
      }],
    });
    assert.ok('outcomes' in edited, JSON.stringify(edited));
    assert.deepEqual(edited.outcomes.map(({ disposition }) => disposition), ['failed'], JSON.stringify(edited.outcomes));
    const after = await f.routines.getRoutine(routine.id);
    assert.equal(after?.taskText, routine.taskText, 'the refused edit wrote nothing');
    assert.equal(after?.version, routine.version);
    assert.equal(after?.state, 'active', 'the routine keeps running as before');
    assert.equal((await f.routines.listRevisions(routine.id)).length, 1);
  } finally {
    f.close();
  }
});

test('a routed Agent manages and inspects only its own routines', async () => {
  const f = await createManagementAdapterFixture('self-routines');
  const workspaceId = f.admin.binding.slackTeamId;
  const support = await f.config.createAgent({
    id: 'agent_self_routine',
    name: 'Routine Self',
    instructions: 'Manage support routines.',
    enabled: true,
    creatorMembershipId: f.admin.membership.id,
    editPolicy: 'creator_and_admins',
    lifecycle: 'active',
    configurationGeneration: 1,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  const sales = await f.config.createAgent({
    id: 'agent_sales_routine',
    name: 'Sales Routine',
    instructions: 'Manage sales routines.',
    enabled: true,
    creatorMembershipId: f.admin.membership.id,
    editPolicy: 'creator_and_admins',
    lifecycle: 'active',
    configurationGeneration: 1,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await f.config.materializeChickpeaAgent();
  const installation = await f.config.ensureWorkspaceInstallation({
    workspaceId,
    transportMode: 'direct',
    defaultAgentId: support.id,
  });
  await f.config.updateWorkspaceInstallation(
    workspaceId,
    { runtimeContract: 'chickpea-v1' },
    installation.revision,
  );
  await f.config.putChannel({
    workspaceId,
    channelId: 'C_SELF_ROUTINE',
    label: 'self-routines',
    lifecycle: 'active',
  }, 0);
  for (const agent of [support, sales]) {
    await f.config.putAgentChannelGrant({
      workspaceId,
      channelId: 'C_SELF_ROUTINE',
      agentId: agent.id,
      status: 'active',
      createdByMembershipId: f.admin.membership.id,
    });
  }
  let sequence = 0;
  const signal = {
    agentId: support.id,
    workspaceId,
    channelId: 'D_SELF_ROUTINE',
    threadTs: '600.1',
    slackUserId: f.admin.binding.slackUserId,
    eventId: `Ev_SELF_ROUTINE_${++sequence}`,
    messageTs: '600.2',
    turnJobId: `turn_SELF_ROUTINE_${sequence}`,
    requesterText: 'Yes, go ahead.',
  };
  const routineOperation = (agentId: string, itemId: string) => ({
    itemId,
    kind: 'save_routine' as const, requiredConnectionAccountIds: [],
    agentId,
    workspaceId,
    channelId: 'C_SELF_ROUTINE',
    name: `${itemId} summary`,
    description: `Run ${itemId} summary.`,
    taskText: `Summarize ${itemId}.`,
    schedule: { kind: 'cron' as const, expression: '0 9 * * 1-5' },
    timezone: 'UTC',
    outputPolicy: 'post' as const,
  });
  try {
    const proposal = await invokeSlackWorkspaceManagementTool({
      signal,
      identity: f.identity,
      service: f.service,
      name: 'propose_workspace_changes',
      args: {
        ...authoringProposalMetadata('support-routine', 'onboarding'),
        operations: [routineOperation(support.id, 'support')],
      },
    });
    assert.equal(proposal.ok, true);
    assert.deepEqual(await f.routines.listRoutines(workspaceId, 'C_SELF_ROUTINE'), []);
    await approveAsPerson({
      signal: { ...signal, eventId: `Ev_SELF_ROUTINE_${++sequence}` },
      identity: f.identity,
      service: f.service,
      args: { proposalId: (proposal as { ok: true; result: { proposalId: string } }).result.proposalId },
    });

    const adminContext = {
      userId: f.admin.user.id,
      membershipId: f.admin.membership.id,
      organizationId: f.admin.membership.organizationId,
      // An Admin seeds the other Agent's routine; MCP never proposes a change set.
      origin: { kind: 'admin' as const, sessionId: 'routine-admin' },
    };
    const salesProposal = await f.service.proposeWorkspaceChanges({
      context: adminContext,
      ...authoringProposalMetadata('sales-routine', 'onboarding'),
      operations: [routineOperation(sales.id, 'sales')],
    });
    await f.service.confirmWorkspaceChange({
      context: adminContext,
      proposalId: salesProposal.proposalId,
    });

    const inspected = await invokeSlackWorkspaceManagementTool({
      signal: { ...signal, eventId: `Ev_SELF_ROUTINE_${++sequence}` },
      identity: f.identity,
      service: f.service,
      name: 'inspect_routines',
      args: { workspaceId, channelId: 'C_SELF_ROUTINE' },
    });
    type InspectedRoutine = {
      id: string; name: string | null; contentAccess: string; nextRunAt: number; nextRunTime: { isoUtc: string };
      lastRun: { status: string; publicError: string | null; finishedAt: number | null } | null;
    };
    const routines = (inspected as { ok: true; result: { routines: InspectedRoutine[] } }).result.routines;
    assert.equal(routines.length, 1);
    assert.equal(routines[0]!.nextRunTime.isoUtc, new Date(routines[0]!.nextRunAt).toISOString());
    assert.equal(routines[0]!.lastRun, null);

    // The listing reports how the latest occurrence ended, not only the routine state.
    const saved = (await f.routines.getRoutine(routines[0]!.id))!;
    const occurrence = await f.routines.createOccurrence({
      runId: 'rrun_self_routine_last', idempotencyKey: 'self-routine:last-run', routineId: saved.id,
      routineVersion: saved.version, scheduledFor: NOW, triggerSource: 'schedule', queuedAt: NOW, deadlineAt: NOW + 60_000,
    });
    await f.routines.startAdmissionAttempt({
      occurrenceId: occurrence.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
    });
    await f.routines.transitionRun({
      occurrenceId: occurrence.id, from: ['admitting'], to: 'failed', at: NOW,
      failureClass: 'deadline_exceeded', publicError: 'The routine occurrence expired before execution began.',
    });
    const reinspected = await invokeSlackWorkspaceManagementTool({
      signal: { ...signal, eventId: `Ev_SELF_ROUTINE_${++sequence}` },
      identity: f.identity,
      service: f.service,
      name: 'inspect_routines',
      args: { workspaceId, channelId: 'C_SELF_ROUTINE' },
    });
    assert.deepEqual(
      (reinspected as { ok: true; result: { routines: InspectedRoutine[] } }).result.routines[0]?.lastRun,
      { status: 'failed', publicError: 'The routine occurrence expired before execution began.', finishedAt: NOW },
    );
    assert.equal(
      (await f.config.getAgentScheduleReference(routines[0]!.id))?.agentId,
      support.id,
    );
    assert.equal(routines[0]?.contentAccess, 'authorization_unknown');

    const [salesRoutine] = (await f.routines.listRoutines(workspaceId, 'C_SELF_ROUTINE'))
      .filter(({ name }) => name === 'sales summary');
    assert.ok(salesRoutine);
    const crossControl = await invokeSlackWorkspaceManagementTool({
      signal: { ...signal, eventId: `Ev_SELF_ROUTINE_${++sequence}` },
      identity: f.identity,
      service: f.service,
      name: 'apply_workspace_changes',
      args: {
        idempotencyKey: 'cross-routine-control',
        operations: [{
          itemId: 'cross',
          kind: 'control_routine',
          workspaceId,
          channelId: 'C_SELF_ROUTINE',
          routineId: salesRoutine.id,
          expectedVersion: salesRoutine.version,
          action: 'pause',
        }],
      },
    });
    assert.equal((crossControl as { ok: true; result: {
      outcomes: Array<{ disposition: string }>;
    } }).result.outcomes[0]?.disposition, 'chickpea_handoff');
  } finally {
    f.close();
  }
});

test('private DM routines need no deployment flag and use trusted thread management', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-management-direct-routines-'));
  const statePath = join(dir, 'state.db');
  const identity = new SqliteIdentityStore(':memory:', { now: () => NOW });
  const owner = await createSlackOwner(identity, {
    now: NOW, teamId: 'T_DIRECT_ROUTINE', userId: 'U_DIRECT_OWNER',
    suffix: 'management-direct-routine',
  });
  const config = new SqliteConfigStore(statePath, agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const routines = new SqliteRoutineStore(statePath, () => NOW);
  try {
    const support = await config.createAgent({
      id: 'agent_direct_support', name: 'Direct support', instructions: 'Help privately.',
      enabled: true, lifecycle: 'active', creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [],
      repositories: [],
    });
    const sales = await config.createAgent({
      id: 'agent_direct_sales', name: 'Direct sales', instructions: 'Help privately.',
      enabled: true, lifecycle: 'active', creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [],
      repositories: [],
    });
    await config.materializeChickpeaAgent();
    const installation = await config.ensureWorkspaceInstallation({
      workspaceId: 'T_DIRECT_ROUTINE', transportMode: 'direct', defaultAgentId: support.id,
    });
    await config.updateWorkspaceInstallation(
      'T_DIRECT_ROUTINE', { runtimeContract: 'chickpea-v1' }, installation.revision,
    );
    const service = new WorkspaceManagementService({
      identity, config, management, routines,
      routineSchedulingAvailable: true,
      now: () => NOW,
      randomId: (() => { let sequence = 0; return () => `direct_${++sequence}`; })(),
    });
    let sequence = 0;
    const signal = (agentId: string, threadTs: string, conversationKind: 'im' | 'mpim' = 'im') => ({
      agentId, workspaceId: 'T_DIRECT_ROUTINE', channelId: 'D_DIRECT_OWNER',
      conversationKind, threadTs, slackUserId: owner.binding.slackUserId,
      eventId: `Ev_DIRECT_${++sequence}`, messageTs: `${sequence}.2`,
      turnJobId: `turn_DIRECT_${sequence}`, requesterText: 'Yes, go ahead.',
    });
    const createOperation = {
      itemId: 'private-schedule', kind: 'save_routine' as const, requiredConnectionAccountIds: [],
      agentId: support.id, workspaceId: 'T_DIRECT_ROUTINE',
      destination: { kind: 'current_dm_thread' as const },
      name: 'Private support pulse', description: 'Check private support state.',
      taskText: 'Review the private support queue.',
      schedule: { kind: 'cron' as const, expression: '0 9 * * 1-5' },
      timezone: 'UTC', outputPolicy: 'post' as const,
    };

    const rawDestinationAttempt = await invokeSlackWorkspaceManagementTool({
      signal: signal(support.id, '95.1'), identity, service,
      name: 'apply_workspace_changes',
      args: {
        idempotencyKey: 'private-create-raw-destination',
        operations: [{ ...createOperation, channelId: 'D_DIRECT_OWNER' }],
      },
    });
    assert.equal((rawDestinationAttempt as { ok: true; result: {
      outcomes: Array<{ disposition: string }>;
    } }).result.outcomes[0]?.disposition, 'failed');
    assert.deepEqual(await routines.listRoutines('T_DIRECT_ROUTINE', 'D_DIRECT_OWNER'), []);

    const proposed = await invokeSlackWorkspaceManagementTool({
      signal: signal(support.id, '100.1'), identity, service,
      name: 'propose_workspace_changes',
      args: {
        ...authoringProposalMetadata('private-schedule', 'onboarding'),
        operations: [createOperation],
      },
    });
    assert.equal(proposed.ok, true);
    const presentation = (proposed as { ok: true; result: {
      presentation: { slack: string };
    } }).result.presentation.slack;
    assert.match(presentation, /Private support pulse/);
    assert.match(presentation, /Review the private support queue/);
    assert.match(presentation, /0 9 \* \* 1-5/);
    assert.match(presentation, /Current DM thread/);
    assert.doesNotMatch(presentation, /\*After\*\n> \(not set\)/);
    assert.deepEqual(await routines.listRoutines('T_DIRECT_ROUTINE', 'D_DIRECT_OWNER'), []);

    const appliedSignal = signal(support.id, '100.1');
    const applied = await invokeSlackWorkspaceManagementTool({
      signal: appliedSignal, identity, service,
      name: 'apply_workspace_changes',
      args: {
        idempotencyKey: 'private-schedule-direct-apply',
        operations: [createOperation],
      },
    });
    assert.equal(applied.ok, true);
    const appliedResult = (applied as { ok: true; result: {
      operationId: string; status: string;
    } }).result;
    assert.equal(appliedResult.status, 'completed');
    const acknowledgement = await management.getOutboxForOperation(appliedResult.operationId);
    assert.deepEqual(acknowledgement?.destination, {
      kind: 'reaction', workspaceId: 'T_DIRECT_ROUTINE', channelId: 'D_DIRECT_OWNER',
      messageTs: appliedSignal.messageTs,
    });
    assert.deepEqual(acknowledgement?.receipt, {
      kind: 'routine_saved_reaction', emojiName: 'white_check_mark',
    });
    assert.equal(acknowledgement?.status, 'pending');
    const [routine] = await routines.listRoutines('T_DIRECT_ROUTINE', 'D_DIRECT_OWNER');
    assert.ok(routine);
    assert.equal(routine.state, 'active');
    assert.deepEqual(routine.destination, {
      kind: 'direct_thread', conversationId: 'D_DIRECT_OWNER', threadTs: '100.1',
      ownerMembershipId: owner.membership.id,
    });
    assert.deepEqual(await config.listAgentChannelGrants('T_DIRECT_ROUTINE'), []);

    const inspect = async (agentId: string) => invokeSlackWorkspaceManagementTool({
      signal: signal(agentId, '200.1'), identity, service,
      name: 'inspect_routines', args: { workspaceId: 'T_DIRECT_ROUTINE' },
    });
    const supportInspection = await inspect(support.id) as {
      ok: true; result: { routines: Array<{ id: string; name: string | null; contentAccess: string }> };
    };
    assert.equal(supportInspection.result.routines[0]?.id, routine.id);
    assert.equal(supportInspection.result.routines[0]?.name, routine.name);
    assert.equal(supportInspection.result.routines[0]?.contentAccess, 'private');
    assert.deepEqual((await inspect(sales.id) as { ok: true; result: { routines: unknown[] } })
      .result.routines, []);
    assert.equal((await inspect('agent_chickpea') as { ok: true; result: { routines: unknown[] } })
      .result.routines.length, 1);

    const memberReassignment = await invokeSlackWorkspaceManagementTool({
      signal: signal(support.id, '225.1'), identity, service,
      name: 'apply_workspace_changes',
      args: {
        idempotencyKey: 'member-reassign-private-schedule',
        operations: [{
          itemId: 'reassign', kind: 'reassign_routine_agent',
          workspaceId: 'T_DIRECT_ROUTINE', routineId: routine.id,
          expectedVersion: routine.version, agentId: sales.id,
        }],
      },
    });
    assert.equal((memberReassignment as { ok: true; result: {
      outcomes: Array<{ disposition: string }>;
    } }).result.outcomes[0]?.disposition, 'chickpea_handoff');

    const reassignSignal = signal('agent_chickpea', '250.1');
    const reassignment = await invokeSlackWorkspaceManagementTool({
      signal: reassignSignal, identity, service,
      name: 'propose_workspace_changes',
      args: {
        ...authoringProposalMetadata('reassign-private-schedule', 'agent_edit'),
        operations: [{
          itemId: 'reassign', kind: 'reassign_routine_agent',
          workspaceId: 'T_DIRECT_ROUTINE', routineId: routine.id,
          expectedVersion: routine.version, agentId: sales.id,
        }],
      },
    });
    assert.equal(reassignment.ok, true);
    const reassignProposalId = (reassignment as {
      ok: true; result: { proposalId: string };
    }).result.proposalId;
    const previousAuthority = await config.getAgentScheduleReference(routine.id);
    await approveAsPerson({
      signal: { ...reassignSignal, eventId: `Ev_DIRECT_${++sequence}` },
      identity, service,
      args: { proposalId: reassignProposalId },
    });
    const reassignedAuthority = await config.getAgentScheduleReference(routine.id);
    assert.equal(reassignedAuthority?.agentId, sales.id);
    assert.notEqual(reassignedAuthority?.authorityReceiptId, previousAuthority?.authorityReceiptId);
    assert.equal(reassignedAuthority?.destinationBindingDigest, previousAuthority?.destinationBindingDigest);
    assert.deepEqual((await inspect(support.id) as { ok: true; result: { routines: unknown[] } })
      .result.routines, []);
    assert.equal((await inspect(sales.id) as { ok: true; result: { routines: unknown[] } })
      .result.routines.length, 1);

    const rawControlAttempt = await invokeSlackWorkspaceManagementTool({
      signal: signal(sales.id, '275.1'), identity, service,
      name: 'apply_workspace_changes',
      args: {
        idempotencyKey: 'private-control-raw-destination',
        operations: [{
          itemId: 'pause', kind: 'control_routine', workspaceId: 'T_DIRECT_ROUTINE',
          channelId: 'D_DIRECT_OWNER', routineId: routine.id,
          expectedVersion: routine.version, action: 'pause',
        }],
      },
    });
    assert.equal((rawControlAttempt as { ok: true; result: {
      outcomes: Array<{ disposition: string }>;
    } }).result.outcomes[0]?.disposition, 'failed');

    const paused = await invokeSlackWorkspaceManagementTool({
      signal: signal(sales.id, '300.1'), identity, service,
      name: 'apply_workspace_changes',
      args: {
        idempotencyKey: 'pause-private-from-another-thread',
        operations: [{
          itemId: 'pause', kind: 'control_routine', workspaceId: 'T_DIRECT_ROUTINE',
          routineId: routine.id, expectedVersion: routine.version, action: 'pause',
        }],
      },
    });
    assert.equal(paused.ok, true);
    assert.equal((await routines.getRoutine(routine.id))?.state, 'paused');

    const groupAttempt = await invokeSlackWorkspaceManagementTool({
      signal: signal(support.id, '400.1', 'mpim'), identity, service,
      name: 'apply_workspace_changes',
      args: { idempotencyKey: 'group-dm-create', operations: [createOperation] },
    });
    assert.equal(groupAttempt.ok, true);
    assert.equal((groupAttempt as { ok: true; result: {
      outcomes: Array<{ disposition: string }>;
    } }).result.outcomes[0]?.disposition, 'failed');

    const pausedRoutine = (await routines.getRoutine(routine.id))!;
    const activeRoutine = await new RoutineService(routines).control({
      routineId: pausedRoutine.id,
      expectedVersion: pausedRoutine.version,
      action: 'resume',
      actorId: owner.user.id,
      actorClass: 'operator',
      reasonCode: 'test_reactivate',
      idempotencyKey: 'test:reactivate-before-authority-failure',
    });
    const originalPutReference = config.putAgentScheduleReference.bind(config);
    config.putAgentScheduleReference = (() => {
      throw new Error('simulated authority write failure');
    }) as typeof config.putAgentScheduleReference;
    try {
      const editSignal = signal('agent_chickpea', '500.1');
      const editProposal = await invokeSlackWorkspaceManagementTool({
        signal: editSignal, identity, service,
        name: 'propose_workspace_changes',
        args: {
          ...authoringProposalMetadata('private-schedule-authority-failure', 'agent_edit'),
          operations: [{
            ...createOperation,
            itemId: 'edit-after-authority-failure',
            agentId: sales.id,
            routineId: routine.id,
            expectedVersion: activeRoutine.version,
            name: 'Edited private support pulse',
          }],
        },
      });
      assert.equal(editProposal.ok, true);
      const editProposalId = (editProposal as {
        ok: true; result: { proposalId: string };
      }).result.proposalId;
      const failedEdit = await approveAsPerson({
        signal: { ...editSignal, eventId: `Ev_DIRECT_${++sequence}` },
        identity, service,
        args: { proposalId: editProposalId },
      });
      assert.equal((failedEdit as { ok: true; result: {
        outcomes: Array<{ disposition: string }>;
      } }).result.outcomes[0]?.disposition, 'failed');
    } finally {
      config.putAgentScheduleReference = originalPutReference;
    }
    const authorityFailedRoutine = await routines.getRoutine(routine.id);
    assert.equal(authorityFailedRoutine?.state, 'paused');
    assert.equal(authorityFailedRoutine?.pausedReason, 'schedule_authority_missing');
  } finally {
    identity.close();
    config.close();
    management.close();
    routines.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('identical relative DM follow-ups create fresh future schedules repeatedly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-management-relative-routines-'));
  const statePath = join(dir, 'state.db');
  let now = Date.UTC(2026, 7, 27, 18, 20, 12);
  const identity = new SqliteIdentityStore(':memory:', { now: () => now });
  const owner = await createSlackOwner(identity, {
    now, teamId: 'T_RELATIVE_ROUTINE', userId: 'U_RELATIVE_OWNER',
    suffix: 'management-relative-routine',
  });
  const config = new SqliteConfigStore(statePath, agentRoutineDeletion, { agents: [] });
  const management = new SqliteManagementStore(':memory:');
  const routines = new SqliteRoutineStore(statePath, () => now);
  try {
    const support = await config.createAgent({
      id: 'agent_relative_support', name: 'Relative support', instructions: 'Help privately.',
      enabled: true, lifecycle: 'active', creatorMembershipId: owner.membership.id,
      editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [],
      repositories: [],
    });
    await config.materializeChickpeaAgent();
    const installation = await config.ensureWorkspaceInstallation({
      workspaceId: 'T_RELATIVE_ROUTINE', transportMode: 'direct', defaultAgentId: support.id,
    });
    await config.updateWorkspaceInstallation(
      'T_RELATIVE_ROUTINE', { runtimeContract: 'chickpea-v1' }, installation.revision,
    );
    const service = new WorkspaceManagementService({
      identity, config, management, routines,
      routineSchedulingAvailable: true,
      now: () => now,
      randomId: (() => { let sequence = 0; return () => `relative_${++sequence}`; })(),
    });
    let sequence = 0;
    const signal = () => ({
      agentId: support.id, workspaceId: 'T_RELATIVE_ROUTINE', channelId: 'D_RELATIVE_OWNER',
      conversationKind: 'im' as const, threadTs: '100.1', slackUserId: owner.binding.slackUserId,
      eventId: `Ev_RELATIVE_${++sequence}`, messageTs: `${sequence}.2`,
      turnJobId: `turn_RELATIVE_${sequence}`, requesterText: 'Yes, go ahead.',
    });
    // The exact payload the guide asks for on "Check this again in 5 minutes
    // and tell me anything new": relative lead time, fresh routine, no
    // model-computed wall-clock localDateTime.
    const followUp = {
      itemId: 'follow-up', kind: 'save_routine' as const, requiredConnectionAccountIds: [],
      agentId: support.id, workspaceId: 'T_RELATIVE_ROUTINE',
      destination: { kind: 'current_dm_thread' as const },
      name: 'Follow-up check', description: 'Re-check the thread topic.',
      taskText: 'Check this again and report anything new.',
      schedule: { kind: 'in' as const, minutes: 5 },
      timezone: 'America/Los_Angeles', outputPolicy: 'post_on_change' as const,
    };

    const apply = async (idempotencyKey: string) => {
      const applied = await invokeSlackWorkspaceManagementTool({
        signal: signal(), identity, service,
        name: 'apply_workspace_changes',
        args: { idempotencyKey, operations: [followUp] },
      });
      assert.equal(applied.ok, true);
      return (applied as { ok: true; result: {
        operationId: string; status: string;
        outcomes: Array<{ disposition: string; code?: string }>;
      } }).result;
    };

    const first = await apply('relative-follow-up-1820');
    assert.equal(first.status, 'completed');
    assert.equal(
      (await management.getOutboxForOperation(first.operationId))?.status,
      'pending',
    );

    // 6:46: the identical sentence again in the same DM thread, after the first
    // routine's occurrence has already passed. Before the relative contract this
    // repeat depended on model wall-clock arithmetic and failed invalid_request.
    now = Date.UTC(2026, 7, 27, 18, 46, 33);
    const second = await apply('relative-follow-up-1846');
    assert.equal(second.status, 'completed');
    assert.equal(
      (await management.getOutboxForOperation(second.operationId))?.status,
      'pending',
    );

    const saved = await routines.listRoutines('T_RELATIVE_ROUTINE', 'D_RELATIVE_OWNER');
    assert.equal(saved.length, 2);
    const nextRuns = saved.map(({ nextRunAt }) => nextRunAt).sort((a, b) => a! - b!);
    assert.deepEqual(nextRuns, [
      Date.UTC(2026, 7, 27, 18, 26),
      Date.UTC(2026, 7, 27, 18, 52),
    ]);
    for (const routine of saved) {
      assert.equal(routine.triggerKind, 'once');
      assert.equal(routine.destination.kind, 'direct_thread');
    }

    // The observed live failure payload: replaying the FIRST follow-up's
    // absolute local time at 6:46 must still fail schedule validation closed.
    const stale = await invokeSlackWorkspaceManagementTool({
      signal: signal(), identity, service,
      name: 'apply_workspace_changes',
      args: {
        idempotencyKey: 'relative-follow-up-stale-echo',
        operations: [{
          ...followUp,
          schedule: { kind: 'once' as const, localDateTime: '2026-08-27T11:26' },
        }],
      },
    });
    const staleOutcome = (stale as { ok: true; result: {
      outcomes: Array<{ disposition: string; code?: string }>;
    } }).result.outcomes[0];
    assert.equal(staleOutcome?.disposition, 'failed');
    assert.equal(staleOutcome?.code, 'invalid_request');
  } finally {
    identity.close();
    config.close();
    management.close();
    routines.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an IM cannot apply a new Channel schedule directly, and its typed approval stays private', async () => {
  const f = await saveSurfaceFixture(() => NOW);
  try {
    const signal = { ...f.signal, channelId: 'DPRIVATE', conversationKind: 'im' as const };
    const result = await f.service.applyWorkspaceChanges({
      context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin(signal) },
      idempotencyKey: 'save-from-dm',
      operations: [f.operation('Post the pipeline summary and ask <@U0SAM>.')],
    });
    assert.equal(result.status, 'confirmation_required', JSON.stringify(result));
    assert.ok('outcomes' in result);
    const proposalId = result.outcomes[0]?.proposalId;
    assert.ok(proposalId);
    assert.deepEqual(await f.routines.listRoutines(SURFACE_TEAM, SURFACE_CHANNEL), []);
    const typed = 'Approve. Ask <@U0SAM> but keep the acquisition private.';
    const approved = await approveAsPerson({
      signal: { ...signal, eventId: 'EvPrivate', messageTs: '1800000001.000100', requesterText: typed },
      identity: f.identity, service: f.service, args: { proposalId },
    });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    const { revision, namedPeople } = await f.saved();
    assert.deepEqual(namedPeople, ['U0SAM']);
    assert.equal(revision?.provenance?.requestText, typed);
    const [routine] = await f.routines.listRoutines(SURFACE_TEAM, SURFACE_CHANNEL);
    assert.ok(routine && revision?.provenance);
    assert.doesNotMatch(renderRoutineDetail(routine, [], revision.provenance), /acquisition/);
    const history = quotableProvenance(revision.provenance);
    assert.equal(history?.requestText, null);
    assert.ok(history && !('requestHash' in history));
  } finally {
    f.close();
  }
});

test('a DM proposal names the destination or refuses before approval', async () => {
  for (const labeled of [true, false]) {
    const f = await saveSurfaceFixture(() => NOW, labeled);
    try {
      const signal = { ...f.signal, channelId: 'DPRIVATE', conversationKind: 'im' as const };
      const proposal = f.service.proposeWorkspaceChanges({
        context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin(signal) },
        ...authoringProposalMetadata('propose-from-dm'),
        operations: [f.operation('Post the pipeline summary.')],
      });
      if (labeled) assert.match((await proposal).presentation.slack, /#pipeline/);
      else await assert.rejects(proposal, /verify the Channel name/);
      assert.deepEqual(await f.routines.listRoutines(SURFACE_TEAM, SURFACE_CHANNEL), []);
    } finally {
      f.close();
    }
  }
});

test('creator and teammate saves bind schedules without changing the subscription', async t => {
  const { enroll } = await import('./fixtures/engine-binding.ts');
  for (const creator of [true, false]) {
    const f = await saveSurfaceFixture(() => NOW);
    t.after(() => f.close());
    if (!creator) await f.config.updateAgent(SURFACE_AGENT, { creatorMembershipId: 'another_creator' }, undefined);
    await enroll(f.config, SURFACE_AGENT);
    const result = await f.service.applyWorkspaceChanges({
      context: { ...f.actor, origin: { kind: 'admin', sessionId: 'editor' } },
      idempotencyKey: 'subscription-schedule', operations: [f.operation('Post the summary.')],
    });
    assert.equal(result.status, 'completed');
    assert.equal((await f.routines.listRoutines()).length, 1);
    assert.equal((await f.config.listAgentScheduleReferences(SURFACE_AGENT)).length, 1);
    assert.ok(savedSubscription(f.config));
  }
});

test('a Slack schedule retry with a subscription applies once', async t => {
  const { enroll } = await import('./fixtures/engine-binding.ts');
  const f = await saveSurfaceFixture(() => NOW);
  t.after(() => f.close());
  await enroll(f.config, SURFACE_AGENT);
  const actions = t.mock.method(f.routines, 'reserveScheduleAction');
  const receipts = t.mock.method(f.management, 'putOutbox');
  for (let retry = 0; retry < 2; retry++) {
    const result = await invokeSlackScheduleAction({
      signal: f.signal, operation: f.operation('Post the summary.'),
      context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin(f.signal) },
      dependencies: { management: f.management, routines: f.routines, service: f.service, now: () => NOW },
    });
    assert.equal(result.outcome, 'applied');
  }
  assert.ok(actions.mock.callCount());
  assert.equal(receipts.mock.callCount(), 0);
  assert.equal((await f.routines.listRoutines()).length, 1);
});

test('a Slack schedule request outside the Agent’s Channels cannot distinguish funding choices', async t => {
  const { enroll } = await import('./fixtures/engine-binding.ts');
  const f = await saveSurfaceFixture(() => NOW);
  t.after(() => f.close());
  const channelId = 'C_OTHER';
  const signal = { ...f.signal, channelId };
  const invoke = () => invokeSlackScheduleAction({
    signal, operation: { ...f.operation('Post the summary.'), channelId },
    context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin(signal) },
    dependencies: { management: f.management, routines: f.routines, service: f.service, now: () => NOW },
  });
  const before = await invoke();
  assert.equal(before.outcome, 'failed');
  await enroll(f.config, SURFACE_AGENT);
  assert.deepEqual(await invoke(), before);
});

test('a Slack save applies under ordinary schedule permissions', async t => {
  const f = await saveSurfaceFixture(() => NOW);
  t.after(() => f.close());
  const result = await invokeSlackScheduleAction({
    signal: f.signal, operation: f.operation('Post the summary.'),
    context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin(f.signal) },
    dependencies: { management: f.management, routines: f.routines, service: f.service, now: () => NOW },
  });
  assert.equal(result.outcome, 'applied');
});

for (const [reason, message, fields] of [
  ['routine_schedule_in_past', 'A one-time routine must be scheduled in the future.',
    { schedule: { kind: 'once' as const, localDateTime: '2025-01-02T10:00' } }],
  ['routine_connections_invalid', 'A required account is unavailable. Select an eligible account explicitly; accounts are never substituted.',
    { requiredConnectionAccountIds: ['connection_missing'] as string[] }],
] as const) test('a refused Slack save explains ' + reason + ' only to the Agent', async t => {
  const f = await saveSurfaceFixture(() => NOW);
  t.after(() => f.close());
  const info = t.mock.method(console, 'info', () => {});
  const receipts = t.mock.method(f.management, 'putOutbox');
  const result = await invokeSlackScheduleAction({
    signal: f.signal, operation: { ...f.operation('Private task.'), ...fields },
    context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin(f.signal) },
    dependencies: { ...f, now: () => NOW },
  });
  const lines = info.mock.calls.map(({ arguments: [line] }) => line).filter(l => l.event === 'operation.outcome');
  assert.deepEqual(lines, [{ component: 'management', event: 'operation.outcome', surface: 'slack',
    operation: 'save_routine', outcome: 'failed', reason }]);
  assert.deepEqual(result, { outcome: 'failed', code: 'invalid_request', message });
  assert.deepEqual(receipts.mock.calls.map(({ arguments: [row] }) => row.receipt),
    [{ kind: 'schedule_action', transition: 'failed', code: 'invalid_request' }]);
});

test('a schedule refusal logs a digest and only exact public guidance reaches the Agent', async t => {
  const { ManagementError } = await import('../src/management/types.ts');
  const { createHash } = await import('node:crypto');
  const f = await saveSurfaceFixture(() => NOW);
  t.after(() => f.close());
  const info = t.mock.method(console, 'info', () => {});
  const guidance = 'The schedule Agent is not active in this Channel.';
  const messages = [guidance, guidance + ' private input', 'The routine was not found.'];
  for (const [index, message] of messages.entries()) {
    const service = {
      preflightScheduleAction: async () => { if (!index) throw new ManagementError('invalid_request', message); },
      applyWorkspaceChanges: async () => { throw new ManagementError('invalid_request', message); },
    } as unknown as WorkspaceManagementService;
    const result = await invokeSlackScheduleAction({
      signal: f.signal, operation: f.operation('Task ' + index),
      context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin(f.signal) },
      dependencies: { ...f, service, now: () => NOW },
    });
    assert.deepEqual(result, { outcome: 'failed', code: 'invalid_request', ...(!index ? { message } : {}) });
  }
  const lines = info.mock.calls.map(({ arguments: [line] }) => line).filter(l => l.event === 'operation.outcome');
  assert.deepEqual(lines, messages.map(message => ({ component: 'management', event: 'operation.outcome',
    surface: 'slack', operation: 'save_routine', outcome: 'failed', reason: 'invalid_request',
    messageDigest: createHash('sha256').update(message).digest('hex') })));
});

test('only a schedule refusal logs a digest: another refusal can name what a person wrote', async t => {
  const f = await saveSurfaceFixture(() => NOW);
  t.after(() => f.close());
  const info = t.mock.method(console, 'info', () => {});
  const agent = await f.config.getAgent(SURFACE_AGENT);
  const other = await f.config.createAgent({
    id: 'agent_other', name: 'Other', instructions: 'Help.', enabled: true, creatorMembershipId: f.actor.membershipId,
    editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await f.config.updateAgent(other.id, { slackPresence: {
    requestedHandle: 'private-handle', normalizedHandle: 'private-handle', desiredState: 'active', health: 'healthy', userGroupId: 'SOTHER',
    avatar: { kind: 'generated', revision: 1, seed: 'other' },
  } }, other.revision);
  const result = await f.service.applyWorkspaceChanges({
    context: { ...f.actor, origin: { kind: 'admin', sessionId: 'session' } }, idempotencyKey: 'private-handle',
    operations: [{ itemId: 'edit', kind: 'update_agent', agentId: agent.id, expectedRevision: agent.revision,
      patch: { requestedHandle: 'private-handle' } }],
  });
  assert.ok('outcomes' in result);
  assert.match(result.outcomes[0]?.instruction ?? '', /private-handle/);
  const lines = info.mock.calls.map(({ arguments: [line] }) => line).filter(l => l.event === 'operation.outcome');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].outcome, 'failed');
  assert.equal(lines[0].messageDigest, undefined);
});

test('routine error codes and guidance are checked independently before leaving management', async t => {
  const { RoutineStateError } = await import('../src/routines/types.ts');
  const { createHash } = await import('node:crypto');
  const f = await saveSurfaceFixture(() => NOW);
  t.after(() => f.close());
  const info = t.mock.method(console, 'info', () => {});
  const message = 'Routine destination is invalid. ' + crypto.randomUUID();
  for (const code of ['routine_invalid_destination', 'routine_private_' + crypto.randomUUID()]) {
    const save = t.mock.method(f.routines, 'save', async () => { throw new RoutineStateError(code, message); });
    const result = await invokeSlackScheduleAction({
      signal: f.signal, operation: f.operation('Task ' + code),
      context: { ...f.actor, actingAgentId: SURFACE_AGENT, origin: slackManagementOrigin(f.signal) },
      dependencies: { ...f, now: () => NOW },
    });
    save.mock.restore();
    assert.deepEqual(result, { outcome: 'failed', code: 'invalid_request' });
  }
  const metric = { component: 'management', event: 'operation.outcome', surface: 'slack',
    operation: 'save_routine', outcome: 'failed' };
  assert.deepEqual(info.mock.calls.map(({ arguments: [line] }) => line).filter(l => l.event === 'operation.outcome'), [
    { ...metric, reason: 'routine_invalid_destination' },
    { ...metric, reason: 'invalid_request', messageDigest: createHash('sha256').update(message).digest('hex') },
  ]);
});
