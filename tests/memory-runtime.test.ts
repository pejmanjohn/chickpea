import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { WebClient } from '@slack/web-api';

import {
  closeNodeStateStores,
  getConfigStore,
  getMemoryStateStore,
} from '../src/config/state-backend.ts';
import { CHICKPEA_AGENT_ID } from '../src/config/agent-id.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { createDemoStarterAgent } from '../src/config/seed.ts';
import { prepareMemoryTurn } from '../src/memory/runtime.ts';
import { StateStoreDisconnectedError } from '../src/config/cf-state-proxies.ts';
import { resolveAgentRoute } from '../src/slack/agent-routing.ts';
import { AgentUserGroupLookupLimiter } from '../src/slack/agent-presence/reconciler.ts';
import { SlackTransportError } from '../src/slack/transport/types.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';

test('an explicit base-app management mention stays memoryless without a default-Agent Channel grant', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-management-memory-'));
  const statePath = join(directory, 'state.sqlite');
  const previousStatePath = process.env.SLACK_STATE_DB_PATH;
  process.env.SLACK_STATE_DB_PATH = statePath;
  closeNodeStateStores();
  try {
    const config = getConfigStore();
    const agent = await config.createAgent(createDemoStarterAgent());
    const installation = await config.ensureWorkspaceInstallation({
      workspaceId: 'T_MANAGEMENT',
      teamId: 'T_MANAGEMENT',
      transportMode: 'direct',
      runtimeContract: 'legacy',
      defaultAgentId: agent.id,
      botUserId: 'U_CHICKPEA',
    });
    await config.updateWorkspaceInstallation('T_MANAGEMENT', {
      health: 'healthy',
    }, installation.revision);
    await getMemoryStateStore().putAgentMemory({
      agentId: agent.id,
      body: 'Private default-Agent memory must not enter this Channel.',
      expectedRevision: 0,
    }, 'system');

    const turn: NormalizedSlackTurn = {
      workspaceId: 'T_MANAGEMENT',
      channelId: 'C_AGENT_ONLY',
      eventId: 'Ev-management',
      text: '<@U_CHICKPEA> create an Agent',
      userId: 'U_MEMBER',
      messageTs: '100.1',
      threadTs: '100.1',
      source: 'app_mention',
      channelType: 'channel',
      contextMode: 'channel_history',
    };
    const assignment: ResolvedAssignment = {
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      agentId: agent.id,
      agent,
      interactionMode: 'workspace_management',
    };
    const client = {
      auth: { test: async () => ({ user_id: 'U_CHICKPEA' }) },
      conversations: {
        info: async () => ({
          channel: {
            id: turn.channelId,
            context_team_id: turn.workspaceId,
            is_member: true,
          },
        }),
        members: async () => ({ members: [turn.userId, 'U_CHICKPEA'] }),
      },
      users: {
        info: async () => ({ user: { id: turn.userId, team_id: turn.workspaceId } }),
      },
    } as unknown as WebClient;

    const prepared = await prepareMemoryTurn({
      turn,
      assignment,
      client,
      botUserId: 'U_CHICKPEA',
      platformEnv: undefined,
    });
    assert.equal(prepared.promptBlock, undefined);
    assert.deepEqual(prepared.selection, { entries: [] });
    assert.match(prepared.conversationKey, /:workspace-management$/);
    assert.equal(await prepared.validateLease(), true);

    const { interactionMode: _interactionMode, ...ordinaryAssignment } = assignment;
    const recovered = await prepareMemoryTurn({
      turn,
      assignment: ordinaryAssignment,
      client,
      botUserId: 'U_CHICKPEA',
      platformEnv: undefined,
    });
    assert.equal(recovered.promptBlock, undefined);
    assert.deepEqual(recovered.selection, { entries: [] });
    assert.match(recovered.conversationKey, /:workspace-management$/);
    assert.equal(await recovered.validateLease(), true);

    const ordinary = await prepareMemoryTurn({
      turn: { ...turn, text: 'synthetic work without a base-bot mention' },
      assignment: ordinaryAssignment,
      client,
      botUserId: 'U_CHICKPEA',
      platformEnv: undefined,
    });
    assert.equal(ordinary.promptBlock, undefined);
    assert.equal(await ordinary.validateLease(), false);
  } finally {
    closeNodeStateStores();
    if (previousStatePath === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = previousStatePath;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an activated Chickpea management mention stays memoryless with a valid delivery lease', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-activated-management-memory-'));
  const statePath = join(directory, 'state.sqlite');
  const previousStatePath = process.env.SLACK_STATE_DB_PATH;
  process.env.SLACK_STATE_DB_PATH = statePath;
  closeNodeStateStores();
  try {
    const config = getConfigStore();
    const userAgent = await config.createAgent(createDemoStarterAgent());
    const installed = await config.ensureWorkspaceInstallation({
      workspaceId: 'T_ACTIVATED',
      teamId: 'T_ACTIVATED',
      transportMode: 'direct',
      runtimeContract: 'legacy',
      defaultAgentId: userAgent.id,
      botUserId: 'U_CHICKPEA',
    });
    const healthy = await config.updateWorkspaceInstallation('T_ACTIVATED', {
      health: 'healthy',
    }, installed.revision);
    const workspaceDefault = await config.putWorkspaceModelDefault({
      workspaceId: 'T_ACTIVATED',
      modelId: 'local-stub/activated-management',
      provenance: 'admin_selected',
    }, 1);
    await config.activateChickpeaCutover({
      workspaceId: 'T_ACTIVATED',
      expectedInstallationRevision: healthy.revision,
      expectedDefaultRevision: workspaceDefault.revision,
      defaultReady: true,
    });
    await getMemoryStateStore().putAgentMemory({
      agentId: userAgent.id,
      body: 'Private user-Agent memory must not enter Chickpea management.',
      expectedRevision: 0,
    }, 'system');

    const turn: NormalizedSlackTurn = {
      workspaceId: 'T_ACTIVATED',
      channelId: 'C_AGENT_ONLY',
      eventId: 'Ev-activated-management',
      text: '<@U_CHICKPEA> help',
      userId: 'U_MEMBER',
      messageTs: '200.1',
      threadTs: '200.1',
      source: 'app_mention',
      channelType: 'channel',
      contextMode: 'channel_history',
    };
    const routed = await resolveAgentRoute({
      turn,
      surface: 'channel',
      actor: { channelMember: true, fullMember: true },
      config,
    });
    assert.equal(routed.kind, 'routed');
    if (routed.kind !== 'routed') return;
    assert.equal(routed.assignment.agentId, 'agent_chickpea');

    const client = {
      auth: { test: async () => ({ user_id: 'U_CHICKPEA' }) },
      conversations: {
        info: async () => ({
          channel: {
            id: turn.channelId,
            context_team_id: turn.workspaceId,
            is_member: true,
          },
        }),
        members: async () => ({ members: [turn.userId, 'U_CHICKPEA'] }),
      },
      users: {
        info: async () => ({ user: { id: turn.userId, team_id: turn.workspaceId } }),
      },
    } as unknown as WebClient;
    const prepared = await prepareMemoryTurn({
      turn,
      assignment: routed.assignment,
      client,
      botUserId: 'U_CHICKPEA',
      platformEnv: undefined,
    });
    assert.equal(prepared.promptBlock, undefined);
    assert.deepEqual(prepared.selection, { entries: [] });
    assert.match(prepared.conversationKey, /:workspace-management$/);
    assert.equal(await prepared.validateLease(), true);

    const replyTurn: NormalizedSlackTurn = {
      ...turn,
      eventId: 'Ev-activated-management-reply',
      text: 'call it Ads Helper instead',
      messageTs: '200.2',
      source: 'implicit_thread_reply',
      contextMode: 'thread',
    };
    const replyRoute = await resolveAgentRoute({
      turn: replyTurn,
      surface: 'channel',
      actor: { channelMember: true, fullMember: true },
      config,
    });
    assert.equal(replyRoute.kind, 'routed');
    if (replyRoute.kind !== 'routed') return;
    assert.equal(replyRoute.source, 'thread_owner');
    assert.equal(replyRoute.assignment.interactionMode, 'workspace_management');
    const preparedReply = await prepareMemoryTurn({
      turn: replyTurn,
      assignment: replyRoute.assignment,
      client,
      botUserId: 'U_CHICKPEA',
      platformEnv: undefined,
    });
    assert.equal(preparedReply.promptBlock, undefined);
    assert.deepEqual(preparedReply.selection, { entries: [] });
    assert.match(preparedReply.conversationKey, /:workspace-management$/);
    assert.equal(await preparedReply.validateLease(), true);
  } finally {
    closeNodeStateStores();
    if (previousStatePath === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = previousStatePath;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a stale Slack group mapping from an interrupted create repairs into the Agent memory path', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-agent-memory-repair-'));
  const statePath = join(directory, 'state.sqlite');
  const previousStatePath = process.env.SLACK_STATE_DB_PATH;
  process.env.SLACK_STATE_DB_PATH = statePath;
  closeNodeStateStores();
  try {
    const config = getConfigStore();
    const agent = await config.createAgent({
      id: 'agent_support', name: 'Support', description: 'Answers support questions',
      instructions: 'Help customers.', enabled: true, lifecycle: 'needs_attention',
      creatorMembershipId: 'membership_owner', editPolicy: 'creator_and_admins',
      model: 'local-stub/support', skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active',
        health: 'needs_attention', userGroupId: 'SOLD', errorCode: 'user_group_create_ambiguous',
        pendingCreate: {
          name: 'Support', handle: 'support', description: 'Answers support questions', startedAt: 1_800_000_000_000,
        },
        avatar: { kind: 'generated', revision: 1, seed: 'support' },
      },
    });
    await config.createAgent(createDemoStarterAgent());
    const installation = await config.ensureWorkspaceInstallation({
      workspaceId: 'T_REPAIR', teamId: 'T_REPAIR', transportMode: 'direct', runtimeContract: 'legacy',
      defaultAgentId: 'agent_default', botUserId: 'U_CHICKPEA',
    });
    await config.updateWorkspaceInstallation(
      'T_REPAIR', { health: 'healthy' }, installation.revision,
    );
    await config.putAgentChannelGrant({
      workspaceId: 'T_REPAIR', channelId: 'C_SUPPORT', agentId: agent.id,
      status: 'active', createdByMembershipId: 'membership_owner',
      channelLabel: 'support', channelIsPrivate: false,
    }, undefined, 'system');
    await getMemoryStateStore().putAgentMemory({
      agentId: agent.id,
      body: 'QA memory canary: use the blue response.',
      expectedRevision: 0,
    }, 'system');
    const turn: NormalizedSlackTurn = {
      workspaceId: 'T_REPAIR', channelId: 'C_SUPPORT', eventId: 'Ev-repair',
      text: '<!subteam^SREPAIRED|@forged-label> answer', userId: 'U_MEMBER',
      messageTs: '100.1', threadTs: '100.1', source: 'agent_mention',
      channelType: 'channel', contextMode: 'channel_history',
    };
    const routed = await resolveAgentRoute({
      turn,
      surface: 'channel',
      actor: { channelMember: true, fullMember: true },
      config,
      transport: {
        lookupUserGroup: async () => ({
          id: 'SREPAIRED', name: 'Support', handle: 'support',
          description: 'Answers support questions', disabled: false,
          updatedAt: 1_800_000_000,
        }),
      },
      userGroupLookupLimiter: new AgentUserGroupLookupLimiter(),
    });
    assert.equal(routed.kind, 'routed');
    if (routed.kind !== 'routed') return;
    assert.equal(routed.assignment.agentId, agent.id);

    const client = {
      auth: { test: async () => ({ user_id: 'U_CHICKPEA' }) },
      conversations: {
        info: async () => ({
          channel: { id: turn.channelId, context_team_id: turn.workspaceId, is_member: true },
        }),
        members: async () => ({ members: [turn.userId, 'U_CHICKPEA'] }),
      },
      users: {
        info: async () => ({ user: { id: turn.userId, team_id: turn.workspaceId } }),
      },
    } as unknown as WebClient;
    const prepared = await prepareMemoryTurn({
      turn, assignment: routed.assignment, client,
      botUserId: 'U_CHICKPEA', platformEnv: undefined,
    });
    assert.match(prepared.promptBlock ?? '', /QA memory canary: use the blue response\./);
    assert.ok(prepared.selection);
    assert.deepEqual(prepared.footerItems, []);
    assert.equal(prepared.selection.entries[0]?.entry.agentId, agent.id);
    assert.equal((await config.getAgent(agent.id)).slackPresence?.userGroupId, 'SREPAIRED');
    assert.equal(await prepared.validateLease(), true);
    // Amber LT4: a state store being replaced is not an invalid lease. It
    // throws so the turn retries; it never becomes a failure notice.
    // The Node facade forwards writes to its store: shadow getAgent, then delete it.
    const reset = new StateStoreDisconnectedError(
      Object.assign(new Error('Durable Object reset because its code was updated.'), { retryable: true }),
    );
    config.getAgent = async () => { throw reset; };
    try {
      await assert.rejects(prepared.validateLease(), (error: unknown) => error === reset);
      config.getAgent = async () => { throw new Error('unknown agent'); };
      assert.equal(await prepared.validateLease(), false, 'a real lookup failure still rejects the lease');
      // A merely retryable error is not a free store-disconnect retry, but it
      // still decides nothing about the lease: it throws into the executor's
      // bounded retries instead of rejecting the lease (a failure notice).
      const transient = Object.assign(new Error('Network connection lost.'), { retryable: true });
      config.getAgent = async () => { throw transient; };
      await assert.rejects(prepared.validateLease(), (error: unknown) => error === transient);
    } finally {
      Reflect.deleteProperty(config, 'getAgent');
    }
    await getMemoryStateStore().putAgentMemory({ agentId: agent.id, expectedRevision: 1, body: '' }, 'system');
    assert.equal(await prepared.validateLease(), true, 'a forget never holds back the reply');
    await getMemoryStateStore().putAgentMemory({ agentId: agent.id, expectedRevision: 2, body: 'Second write.' }, 'system');
    assert.equal(await prepared.validateLease(), true, "another writer's save never holds back the reply");
    // Another Agent's active grant in the same Channel is not this Agent's.
    await config.putAgentChannelGrant({
      workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: 'agent_default',
      status: 'active', createdByMembershipId: 'membership_owner',
      channelLabel: 'support', channelIsPrivate: false,
    }, undefined, 'system');
    await config.putAgentChannelGrant({
      workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: agent.id,
      status: 'needs_attention', createdByMembershipId: 'membership_owner',
      channelLabel: 'support', channelIsPrivate: false,
    }, undefined, 'system');
    assert.equal(await prepared.validateLease(), false, 'a Channel grant no longer active ends the lease');

  } finally {
    closeNodeStateStores();
    if (previousStatePath === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = previousStatePath;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an explicit Chickpea mention inside a DM keeps a valid delivery lease', async () => {
  // Cobalt 2026-09-04: "@Chickpea archive the Brief agent" typed in a DM
  // thread normalized to `app_mention`, was recovered as a workspace-management
  // turn, and that lease validator rejects every im conversation. The rejected
  // lease left the relay job pending, so the alarm re-armed every couple of
  // seconds behind a permanent "Thinking…" status.
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-dm-management-memory-'));
  const statePath = join(directory, 'state.sqlite');
  const previousStatePath = process.env.SLACK_STATE_DB_PATH;
  process.env.SLACK_STATE_DB_PATH = statePath;
  closeNodeStateStores();
  try {
    const config = getConfigStore();
    const userAgent = await config.createAgent(createDemoStarterAgent());
    const installed = await config.ensureWorkspaceInstallation({
      workspaceId: 'T_DM_MANAGEMENT',
      teamId: 'T_DM_MANAGEMENT',
      transportMode: 'direct',
      runtimeContract: 'legacy',
      defaultAgentId: userAgent.id,
      botUserId: 'U_CHICKPEA',
    });
    const healthy = await config.updateWorkspaceInstallation('T_DM_MANAGEMENT', {
      health: 'healthy',
    }, installed.revision);
    const workspaceDefault = await config.putWorkspaceModelDefault({
      workspaceId: 'T_DM_MANAGEMENT',
      modelId: 'local-stub/dm-management',
      provenance: 'admin_selected',
    }, 1);
    await config.activateChickpeaCutover({
      workspaceId: 'T_DM_MANAGEMENT',
      expectedInstallationRevision: healthy.revision,
      expectedDefaultRevision: workspaceDefault.revision,
      defaultReady: true,
    });

    const turn: NormalizedSlackTurn = {
      workspaceId: 'T_DM_MANAGEMENT',
      channelId: 'D_MANAGEMENT',
      eventId: 'Ev-dm-management',
      // The live message duplicated its own sentence; the leading mention is
      // what steers the recovery branch either way.
      text: '<@U_CHICKPEA> archive the Brief agent. <@U_CHICKPEA> archive the Brief agent.',
      userId: 'U_MEMBER',
      messageTs: '300.5',
      threadTs: '300.1',
      source: 'app_mention',
      channelType: 'im',
      contextMode: 'thread',
    };
    const routed = await resolveAgentRoute({
      turn,
      surface: 'direct',
      actor: { channelMember: true, fullMember: true },
      config,
    });
    assert.equal(routed.kind, 'routed');
    if (routed.kind !== 'routed') return;
    assert.equal(routed.assignment.agentId, CHICKPEA_AGENT_ID);
    // A DM never carries the workspace-management interaction marker.
    assert.equal(routed.assignment.interactionMode, undefined);

    const client = {
      auth: { test: async () => ({ user_id: 'U_CHICKPEA' }) },
      conversations: {
        info: async () => ({
          channel: {
            id: turn.channelId,
            context_team_id: turn.workspaceId,
            is_im: true,
            is_member: true,
          },
        }),
        members: async () => ({ members: [turn.userId, 'U_CHICKPEA'] }),
      },
      users: {
        info: async () => ({ user: { id: turn.userId, team_id: turn.workspaceId } }),
      },
    } as unknown as WebClient;
    const prepared = await prepareMemoryTurn({
      turn,
      assignment: routed.assignment,
      client,
      botUserId: 'U_CHICKPEA',
      platformEnv: undefined,
    });
    assert.doesNotMatch(prepared.conversationKey, /:workspace-management$/);
    assert.equal(await prepared.validateLease(), true);
    const memory = await getMemoryStateStore().getAgentMemory(routed.assignment.agentId);
    await getMemoryStateStore().putAgentMemory({
      agentId: routed.assignment.agentId, expectedRevision: memory.revision, body: 'Saved by another run.',
    }, 'system');
    assert.equal(await prepared.validateLease(), true, "another writer's save never holds back a DM reply");
    const live = await config.getWorkspaceInstallation(turn.workspaceId);
    await config.updateWorkspaceInstallation(turn.workspaceId, { health: 'revoked' }, live!.revision);
    assert.equal(await prepared.validateLease(), false, 'a revoked installation ends the lease');
  } finally {
    closeNodeStateStores();
    if (previousStatePath === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = previousStatePath;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a rate-limited Slack lease check retries the attempt instead of rejecting the lease', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-agent-memory-rate-limit-'));
  const previousStatePath = process.env.SLACK_STATE_DB_PATH;
  process.env.SLACK_STATE_DB_PATH = join(directory, 'state.sqlite');
  closeNodeStateStores();
  try {
    const config = getConfigStore();
    const agent = await config.createAgent({
      id: 'agent_support', name: 'Support', description: 'Answers support questions',
      instructions: 'Help customers.', enabled: true, lifecycle: 'active',
      creatorMembershipId: 'membership_owner', editPolicy: 'creator_and_admins',
      model: 'local-stub/support', skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active',
        health: 'healthy', userGroupId: 'SSUPPORT',
        avatar: { kind: 'generated', revision: 1, seed: 'support' },
      },
    });
    const installation = await config.ensureWorkspaceInstallation({
      workspaceId: 'T_LIMIT', teamId: 'T_LIMIT', transportMode: 'direct', runtimeContract: 'legacy',
      defaultAgentId: agent.id, botUserId: 'U_CHICKPEA',
    });
    await config.updateWorkspaceInstallation('T_LIMIT', { health: 'healthy' }, installation.revision);
    await config.putAgentChannelGrant({
      workspaceId: 'T_LIMIT', channelId: 'C_SUPPORT', agentId: agent.id,
      status: 'active', createdByMembershipId: 'membership_owner',
      channelLabel: 'support', channelIsPrivate: false,
    }, undefined, 'system');
    const turn: NormalizedSlackTurn = {
      workspaceId: 'T_LIMIT', channelId: 'C_SUPPORT', eventId: 'Ev-limit',
      text: '<!subteam^SSUPPORT|@support> answer', userId: 'U_MEMBER',
      messageTs: '100.1', threadTs: '100.1', source: 'agent_mention',
      channelType: 'channel', contextMode: 'channel_history',
    };
    let failure: 'none' | 'rate_limited' | 'not_found' = 'none';
    const client = {
      auth: { test: async () => ({ user_id: 'U_CHICKPEA' }) },
      conversations: {
        info: async () => {
          if (failure === 'rate_limited') {
            throw new SlackTransportError('conversations.info', 'gateway_rate_limited', {
              retryable: true, effectOutcome: 'failed', retryAfterMs: 7_000,
            });
          }
          if (failure === 'not_found') {
            throw Object.assign(new Error('An API error occurred: channel_not_found'), {
              code: 'slack_webapi_platform_error', data: { ok: false, error: 'channel_not_found' },
            });
          }
          return { channel: { id: turn.channelId, context_team_id: turn.workspaceId, is_member: true } };
        },
        members: async () => ({ members: [turn.userId, 'U_CHICKPEA'] }),
      },
      users: {
        info: async () => ({ user: { id: turn.userId, team_id: turn.workspaceId } }),
      },
    } as unknown as WebClient;
    const prepared = await prepareMemoryTurn({
      turn,
      assignment: { workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: agent.id, agent },
      client,
      botUserId: 'U_CHICKPEA',
      platformEnv: undefined,
    });
    assert.equal(prepared.ownerBound, true);
    assert.equal(await prepared.validateLease(), true);

    failure = 'rate_limited';
    await assert.rejects(
      prepared.validateLease(),
      (error: unknown) => error instanceof SlackTransportError && error.retryable &&
        error.code === 'gateway_rate_limited' && error.retryAfterMs === 7_000,
      'a rate limit is not evidence that the lease was revoked',
    );

    failure = 'not_found';
    assert.equal(await prepared.validateLease(), false, 'a Slack "no" still rejects the lease');

    failure = 'none';
    assert.equal(await prepared.validateLease(), true, 'the retried attempt delivers its answer');

    // Preparing memory: a transient outage retries the attempt, while a real
    // error still quarantines (whose lease check then fails closed).
    const failingState = (error: Error) => new Proxy({}, {
      get: () => async () => { throw error; },
    }) as never;
    const prepareWith = (error: Error) => prepareMemoryTurn({
      turn,
      assignment: { workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: agent.id, agent },
      client,
      botUserId: 'U_CHICKPEA',
      platformEnv: undefined,
      dependencies: { state: failingState(error) },
    });
    const rateLimited = new SlackTransportError('users.info', 'gateway_rate_limited', { retryable: true });
    await assert.rejects(prepareWith(rateLimited), (error: unknown) => error === rateLimited);
    const disconnected = Object.assign(new Error('Durable Object reset'), { retryable: true });
    await assert.rejects(prepareWith(disconnected), (error: unknown) => error === disconnected);
    const quarantined = await prepareWith(new Error('corrupt memory row'));
    assert.match(quarantined.conversationKey, /:memory-q-/);
    assert.equal(await quarantined.validateLease(), false);
  } finally {
    closeNodeStateStores();
    if (previousStatePath === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = previousStatePath;
    rmSync(directory, { recursive: true, force: true });
  }
});

// Defect caught: a Channel reply's lease asks Slack only after its store reads
// return, one more round before the reply.
test("a Channel lease asks Slack beside its store reads, and the store's answer still decides first", async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-agent-memory-lease-round-'));
  const previousStatePath = process.env.SLACK_STATE_DB_PATH;
  process.env.SLACK_STATE_DB_PATH = join(directory, 'state.sqlite');
  closeNodeStateStores();
  try {
    const config = getConfigStore();
    const agent = await config.createAgent({
      id: 'agent_round', name: 'Round', description: 'Answers', instructions: '', enabled: true,
      lifecycle: 'active', creatorMembershipId: 'membership_owner', editPolicy: 'creator_and_admins',
      model: 'local-stub/round', skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'round', normalizedHandle: 'round', desiredState: 'active',
        health: 'healthy', userGroupId: 'SROUND',
        avatar: { kind: 'generated', revision: 1, seed: 'round' },
      },
    });
    const installation = await config.ensureWorkspaceInstallation({
      workspaceId: 'T_ROUND', teamId: 'T_ROUND', transportMode: 'direct', runtimeContract: 'legacy',
      defaultAgentId: agent.id, botUserId: 'U_CHICKPEA',
    });
    await config.updateWorkspaceInstallation('T_ROUND', { health: 'healthy' }, installation.revision);
    await config.putAgentChannelGrant({
      workspaceId: 'T_ROUND', channelId: 'C_ROUND', agentId: agent.id,
      status: 'active', createdByMembershipId: 'membership_owner',
      channelLabel: 'round', channelIsPrivate: false,
    }, undefined, 'system');
    const turn: NormalizedSlackTurn = {
      workspaceId: 'T_ROUND', channelId: 'C_ROUND', eventId: 'Ev-round',
      text: '<!subteam^SROUND|@round> answer', userId: 'U_MEMBER',
      messageTs: '200.1', threadTs: '200.1', source: 'agent_mention',
      channelType: 'channel', contextMode: 'channel_history',
    };
    const slackCalls: string[] = [];
    let rateLimited = false;
    let botInChannel = true;
    let members = [turn.userId, 'U_CHICKPEA'];
    const client = {
      auth: { test: async () => ({ user_id: 'U_CHICKPEA' }) },
      conversations: {
        info: async () => {
          slackCalls.push('conversations.info');
          if (rateLimited) {
            throw new SlackTransportError('conversations.info', 'gateway_rate_limited', { retryable: true });
          }
          return { channel: { id: turn.channelId, context_team_id: turn.workspaceId, is_member: botInChannel } };
        },
        members: async () => {
          slackCalls.push('conversations.members');
          return { members };
        },
      },
      users: {
        info: async () => {
          slackCalls.push('users.info');
          return { user: { id: turn.userId, team_id: turn.workspaceId } };
        },
      },
    } as unknown as WebClient;
    let agentRead: Promise<void> | undefined;
    const heldConfig = new Proxy(config, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property !== 'getAgent' || typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          await agentRead;
          return (value as (...values: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const prepared = await prepareMemoryTurn({
      turn,
      assignment: { workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: agent.id, agent },
      client,
      botUserId: 'U_CHICKPEA',
      platformEnv: undefined,
      dependencies: { config: heldConfig },
    });
    let answerAgentRead!: () => void;
    agentRead = new Promise((resolve) => { answerAgentRead = resolve; });
    const lease = prepared.validateLease();
    for (let pass = 0; pass < 5; pass += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(slackCalls.sort(), ['conversations.info', 'conversations.members', 'users.info'],
      'Slack is asked while the Agent read is still out');
    answerAgentRead();
    agentRead = undefined;
    assert.equal(await lease, true);

    await getMemoryStateStore().putAgentMemory({ agentId: agent.id, expectedRevision: 0, body: 'Changed mid-run.' }, 'system');
    assert.equal(await prepared.validateLease(), true, 'a changed memory never ends the lease');
    members = [turn.userId];
    assert.equal(await prepared.validateLease(), false, 'the bot missing from the member list ends the lease');
    members = [turn.userId, 'U_CHICKPEA'];
    botInChannel = false;
    assert.equal(await prepared.validateLease(), false, 'Slack no longer showing the bot in the Channel ends the lease');
    botInChannel = true;
    assert.equal(await prepared.validateLease(), true);
    const live = await config.getAgent(agent.id);
    await config.updateAgent(agent.id, { enabled: false }, live.revision, 'system');
    rateLimited = true;
    assert.equal(await prepared.validateLease(), false, 'a disabled Agent ends the lease, whatever Slack says');
  } finally {
    closeNodeStateStores();
    if (previousStatePath === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = previousStatePath;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an Agent answering in a group DM keeps memory as in a DM, while Slack still calls it that group DM', async () => {
  // Amber 2026-10-25: "@Chickpea" in a group DM was admitted, then every run
  // died at delivery with memory_delivery_lease_rejected, because both lease
  // validators refused any group DM.
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-group-dm-memory-'));
  const previousStatePath = process.env.SLACK_STATE_DB_PATH;
  process.env.SLACK_STATE_DB_PATH = join(directory, 'state.sqlite');
  closeNodeStateStores();
  try {
    const config = getConfigStore();
    const helper = await config.createAgent({
      id: 'agent_helper', name: 'Helper', description: 'Helps', instructions: '', enabled: true,
      lifecycle: 'active', creatorMembershipId: 'membership_owner', editPolicy: 'creator_and_admins',
      model: 'local-stub/helper', skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'helper', normalizedHandle: 'helper', desiredState: 'active',
        health: 'healthy', userGroupId: 'SHELPER',
        avatar: { kind: 'generated', revision: 1, seed: 'helper' },
      },
    });
    const installed = await config.ensureWorkspaceInstallation({
      workspaceId: 'T_GROUP', teamId: 'T_GROUP', transportMode: 'direct', runtimeContract: 'legacy',
      defaultAgentId: helper.id, botUserId: 'U_CHICKPEA',
    });
    const healthy = await config.updateWorkspaceInstallation('T_GROUP', { health: 'healthy' }, installed.revision);
    const workspaceDefault = await config.putWorkspaceModelDefault({
      workspaceId: 'T_GROUP', modelId: 'local-stub/group', provenance: 'admin_selected',
    }, 1);
    await config.activateChickpeaCutover({
      workspaceId: 'T_GROUP', expectedInstallationRevision: healthy.revision,
      expectedDefaultRevision: workspaceDefault.revision, defaultReady: true,
    });

    let conversation: Record<string, unknown> = {
      id: 'C0GROUPDM', context_team_id: 'T_GROUP', is_mpim: true, is_private: true, is_member: true,
    };
    let members = ['U_MEMBER', 'U_OTHER', 'U_CHICKPEA'];
    const client = {
      auth: { test: async () => ({ user_id: 'U_CHICKPEA' }) },
      conversations: {
        info: async () => ({ channel: conversation }),
        members: async () => ({ members }),
      },
      users: { info: async () => ({ user: { id: 'U_MEMBER', team_id: 'T_GROUP' } }) },
    } as unknown as WebClient;

    for (const text of ['<@U_CHICKPEA> what did we decide?', '<!subteam^SHELPER|@helper> what did we decide?']) {
      const turn: NormalizedSlackTurn = {
        workspaceId: 'T_GROUP', channelId: 'C0GROUPDM', eventId: `Ev-${text.length}`, text,
        userId: 'U_MEMBER', messageTs: '400.1', threadTs: '400.1',
        source: text.startsWith('<@') ? 'app_mention' : 'agent_mention',
        channelType: 'mpim', contextMode: 'channel_history',
      };
      const routed = await resolveAgentRoute({
        turn,
        surface: 'direct',
        actor: { channelMember: false, fullMember: true },
        config,
        authorizeUserAgent: async () => ({ status: 'allowed', audience: 'creator_only' }),
      });
      assert.equal(routed.kind, 'routed', text);
      if (routed.kind !== 'routed') return;
      assert.equal(routed.assignment.interactionMode, undefined, 'a group DM is no workspace-management thread');

      conversation = { ...conversation, is_archived: false, is_mpim: true };
      members = ['U_MEMBER', 'U_OTHER', 'U_CHICKPEA'];
      const prepared = await prepareMemoryTurn({
        turn, assignment: routed.assignment, client, botUserId: 'U_CHICKPEA', platformEnv: undefined,
      });
      assert.doesNotMatch(prepared.conversationKey, /:workspace-management$|:memory-q-/);
      assert.equal(await prepared.validateLease(), true, `no Channel grant is needed: ${text}`);

      conversation = { ...conversation, is_archived: true };
      assert.equal(await prepared.validateLease(), false, 'an archived group DM ends the lease');
      conversation = { ...conversation, is_archived: false, is_mpim: false };
      assert.equal(await prepared.validateLease(), false, 'a conversation Slack no longer calls a group DM ends it');
      conversation = { ...conversation, is_mpim: true };
      members = ['U_OTHER', 'U_CHICKPEA'];
      assert.equal(await prepared.validateLease(), false, 'an asker no longer in it ends it');
    }
  } finally {
    closeNodeStateStores();
    if (previousStatePath === undefined) delete process.env.SLACK_STATE_DB_PATH;
    else process.env.SLACK_STATE_DB_PATH = previousStatePath;
    rmSync(directory, { recursive: true, force: true });
  }
});
