import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebClient } from '@slack/web-api';

import type { EffectiveSlackConfig } from '../src/config/effective-config.ts';
import type { AgentUnplacedDmAccess } from '../src/config/types.ts';
import type { OrganizationRole } from '../src/identity/types.ts';
import {
  RoutineAuthorityError,
  type ResolvedRoutineAuthority,
} from '../src/routines/agent-authority.ts';
import { routineDestinationBindingDigest } from '../src/routines/ids.ts';
import {
  resolveRoutineRuntimeAccess,
  RoutineRuntimeError,
} from '../src/routines/runtime.ts';
import type { RoutineDefinition, RoutineRun } from '../src/routines/types.ts';
import { slackConversationsInfo } from '../src/slack/credentials.ts';
import { SlackInstallationUnavailableError } from '../src/slack/installation-execution.ts';

const config: EffectiveSlackConfig = {
  workspaceId: 'T_TEST',
  channelId: 'C_TEST',
  agentId: 'agent_default',
  agent: {
    id: 'agent_default', kind: 'user', revision: 1, name: 'Chickpea', instructions: 'Be useful.', enabled: true,
    model: 'anthropic/claude-sonnet-4-6', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  },
  model: 'anthropic/claude-sonnet-4-6',
  provider: 'anthropic',
  modelAttribution: { source: 'pinned', providerId: 'anthropic' },
  instructions: 'Be useful.\nRuntime guardrail.',
};

const routine = {
  id: 'routine_test', workspaceId: 'T_TEST', channelId: 'C_TEST', creatorUserId: 'U_CREATOR',
  destination: { kind: 'channel', channelId: 'C_TEST' },
  name: 'Test', description: '', taskText: 'Do the work.', triggerKind: 'schedule',
  scheduleInput: '0 * * * *', scheduleJson: '{"version":1,"kind":"cron","expression":"0 * * * *"}',
  timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1', state: 'active',
  version: 1, nextRunAt: 1, lastScheduledAt: null, lastFinishedAt: null,
  consecutiveFailures: 0, lastChangeKeyHash: null, projectedDailyStarts: 24,
  reservationWindows: [{ windowStart: 1, count: 1 }], createdAt: 1, createdBy: 'U_CREATOR',
  updatedAt: 1, updatedBy: 'U_CREATOR', pausedAt: null, pausedBy: null, pausedReason: null,
  disabledAt: null, disabledBy: null, disabledReason: null, deletedAt: null, deletedBy: null,
} satisfies RoutineDefinition;

const run = {
  id: 'rrun_test', idempotencyKey: 'slot', routineId: routine.id, routineVersion: 1,
  scheduledFor: 1, triggerSource: 'schedule', requestedBy: null, status: 'admitting',
  failureClass: null, publicError: null, admissionOwner: 'heartbeat', admissionLeaseUntil: 2,
  flueRunId: 'run_test', queuedAt: 1, admittedAt: 1, startedAt: null, finishedAt: null,
  resolvedAccessHash: null, resolvedAgentId: null, resolvedAuthorityReceiptId: null,
  resolvedRunsAsMembershipId: null, model: null, inputTokens: null,
  providerAuthRoute: null,
  outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costEstimate: null,
  costUnit: null, deadlineAt: 9999999999999, sandboxSessionId: null, toolCallCount: 0,
  deliveryStatus: 'none', deliveryLeaseUntil: null, deliveryChannelId: null,
  deliveryMessageTs: null, changeKeyHash: null, baselineChangeKeyHash: null,
  suppressedAsNoOp: false, skipReason: null, missedSlotCount: 0, firstMissedAt: null,
  lastMissedAt: null, traceId: null,
  revision: {
    name: routine.name, description: routine.description, taskText: routine.taskText,
    triggerKind: 'schedule', scheduleInput: routine.scheduleInput, scheduleJson: routine.scheduleJson,
    timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1',
  },
  revisionHash: 'a'.repeat(64),
} satisfies RoutineRun;

const directRoutine = {
  ...routine,
  id: 'routine_direct_runtime',
  channelId: 'D_TEST',
  destination: {
    kind: 'direct_thread' as const,
    conversationId: 'D_TEST',
    threadTs: '1787853827.722389',
    ownerMembershipId: 'membership_direct',
  },
  authorityMode: 'live_direct_member_v1' as const,
} satisfies RoutineDefinition;

const directAuthority: ResolvedRoutineAuthority = {
  reference: {
    scheduleId: directRoutine.id,
    agentId: config.agentId,
    workspaceId: directRoutine.workspaceId,
    channelId: directRoutine.channelId,
    destinationKind: 'direct_thread',
    destinationBindingDigest: routineDestinationBindingDigest(
      directRoutine.id,
      directRoutine.workspaceId,
      directRoutine.destination,
    ),
    createdByMembershipId: directRoutine.destination.ownerMembershipId,
    runsAsMembershipId: directRoutine.destination.ownerMembershipId,
    authorityReceiptId: 'receipt_direct_runtime',
    requiredConnectionAccountIds: [],
    state: 'active',
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  },
  agent: { ...config.agent, creatorMembershipId: 'membership_direct' },
  agentGrants: [],
  assignment: {
    workspaceId: directRoutine.workspaceId,
    channelId: directRoutine.channelId,
    agentId: config.agentId,
    agent: config.agent,
    model: config.model,
    modelAttribution: config.modelAttribution!,
  },
  actorSlackUserId: 'U_DIRECT',
  actorRole: 'member',
  effectiveConnections: [],
};

function directClient(memberChannels: readonly string[]): WebClient {
  return {
    users: {
      info: async () => ({
        ok: true,
        user: {
          id: 'U_DIRECT', team_id: 'T_TEST', deleted: false, is_bot: false,
          is_app_user: false, is_restricted: false, is_ultra_restricted: false,
          is_stranger: false,
        },
      }),
      conversations: async () => ({
        ok: true,
        channels: memberChannels.map((id) => ({ id })),
        response_metadata: { next_cursor: '' },
      }),
    },
    conversations: {
      open: async () => ({ ok: true, channel: { id: 'D_TEST', is_im: true } }),
      info: async ({ channel }: { channel: string }) => ({
        ok: true,
        channel: { id: channel, is_private: true, is_member: true, is_archived: false },
      }),
    },
  } as unknown as WebClient;
}

function dependencies(overrides: Record<string, unknown> = {}) {
  return {
    credentials: async () => ({ botToken: 'xoxb-secret', signingSecret: undefined, botUserId: 'UBOT' }),
    authTest: async () => ({
      ok: true, error: undefined, teamId: 'T_TEST', teamName: 'Test', botName: 'Chickpea', botUserId: 'UBOT',
    }),
    conversation: async () => ({
      ok: true, error: undefined, retryAfterMs: undefined,
      channel: { id: 'C_TEST', name: 'test', isPrivate: false, isMember: true },
      facts: {
        id: 'C_TEST', name: 'test', private: false, archived: false, frozen: false,
        shared: false, externallyShared: false, organizationShared: false,
        pendingShared: false, member: true, teamId: 'T_TEST',
      },
    }),
    members: async () => ({
      ok: true, error: undefined, memberIds: ['U_CREATOR', 'UBOT'],
      nextCursor: undefined, retryAfterMs: undefined,
    }),
    config: async () => config,
    ...overrides,
  };
}

test('runtime access resolves current channel membership and hashes only non-secret policy', async () => {
  const access = await resolveRoutineRuntimeAccess(run, routine, undefined, dependencies());
  assert.equal(access.config.agentId, 'agent_default');
  assert.match(access.accessHash, /^[a-f0-9]{64}$/);
  assert.equal(access.botToken, 'xoxb-secret');
  assert.ok(!access.accessHash.includes('secret'));

  const changed = await resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
    config: async () => ({ ...config, model: 'openai/gpt-5', provider: 'openai' }),
  }));
  assert.notEqual(changed.accessHash, access.accessHash);
});

test('runtime access carries whether the routine Channel is shared beyond the workspace', async () => {
  const plain = await resolveRoutineRuntimeAccess(run, routine, undefined, dependencies());
  assert.equal(plain.channelShared, false);
  const facts = (await dependencies().conversation()).facts;
  for (const shared of ['shared', 'externallyShared', 'organizationShared'] as const) {
    const access = await resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
      conversation: async () => ({
        ok: true, error: undefined, retryAfterMs: undefined,
        channel: { id: 'C_TEST', name: 'test', isPrivate: false, isMember: true },
        facts: { ...facts, [shared]: true },
      }),
    }));
    assert.equal(access.channelShared, true, shared);
    assert.notEqual(access.accessHash, plain.accessHash, 'sharing still changes the access fence');
  }
  const pending = await resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
    conversation: async () => ({
      ok: true, error: undefined, retryAfterMs: undefined,
      channel: { id: 'C_TEST', name: 'test', isPrivate: false, isMember: true },
      facts: { ...facts, pendingShared: true },
    }),
  }));
  assert.equal(pending.channelShared, true, 'a pending Slack Connect share counts');
  assert.notEqual(pending.accessHash, plain.accessHash, 'and moves the access fence, so a run it lands on mid-run fails closed');
  // With no share pending the fence is what earlier builds stored, so runs in flight across a deploy still match.
  assert.equal(plain.accessHash, '0d6d1b9201d13e09485017af5ac3a22b493377a3f7a28726c55d90a5ae9816d6');
});

test('bot-token routine access counts either pending Slack Connect signal as shared', async (t) => {
  let raw: Record<string, unknown> = {};
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    ok: true,
    channel: {
      id: 'C_TEST', name: 'test', context_team_id: 'T_TEST', is_member: true, is_private: false,
      is_archived: false, is_frozen: false, is_shared: false, is_ext_shared: false, is_org_shared: false, ...raw,
    },
  }));
  const access = async (fields: Record<string, unknown>) => {
    raw = fields;
    return resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({ conversation: slackConversationsInfo }));
  };
  assert.equal((await access({})).channelShared, false);
  assert.equal((await access({ is_pending_ext_shared: true })).channelShared, true);
  assert.equal((await access({ pending_shared: ['T_PARTNER'] })).channelShared, true);
});

test('gateway routine access counts either pending Slack Connect signal as shared', async () => {
  const channel = {
    id: 'C_TEST', name: 'test', team_id: 'T_TEST', is_member: true, is_private: false, is_archived: false,
    is_frozen: false, is_shared: false, is_ext_shared: false, is_org_shared: false, is_im: false, is_mpim: false,
  };
  const access = (raw: Record<string, unknown>) => resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
    installationExecution: async (workspaceId: string) => ({
      workspaceId, transportMode: 'gateway', botUserId: 'UBOT',
      client: {
        conversations: {
          info: async () => ({ ok: true, channel: { ...channel, ...raw } }),
          members: async () => ({ ok: true, members: ['U_CREATOR', 'UBOT'], response_metadata: { next_cursor: '' } }),
        },
      } as unknown as WebClient,
    }),
  }));
  assert.equal((await access({})).channelShared, false);
  assert.equal((await access({ is_pending_ext_shared: true })).channelShared, true);
  assert.equal((await access({ pending_shared: ['T_PARTNER'] })).channelShared, true);
});

test('injected effective config fences credential attribution in stable and legacy routine hashes', async () => {
  const credential = (version: number): EffectiveSlackConfig['modelCredential'] => ({
    credentialRefId: 'credential_test', version, providerId: 'anthropic',
    sourceKind: 'stored', label: 'Test credential', scopeLabel: null, unknownRotation: false,
  });
  const resolve = (version: number) => resolveRoutineRuntimeAccess(
    run,
    routine,
    undefined,
    dependencies({ config: async () => ({ ...config, modelCredential: credential(version) }) }),
  );

  const beforeRotation = await resolve(1);
  const afterRotation = await resolve(2);

  assert.notEqual(afterRotation.accessHash, beforeRotation.accessHash);
  assert.notEqual(
    afterRotation.legacyAccessHashForCatalogRevision?.(undefined),
    beforeRotation.legacyAccessHashForCatalogRevision?.(undefined),
  );
});

test('direct runtime verifies the full Slack member and exact DM without Channel membership calls', async () => {
  const calls: string[] = [];
  const client = {
    users: {
      info: async () => {
        calls.push('users.info');
        return {
          ok: true,
          user: {
            id: 'U_DIRECT', team_id: 'T_TEST', deleted: false, is_bot: false,
            is_app_user: false, is_restricted: false, is_ultra_restricted: false,
            is_stranger: false,
          },
        };
      },
    },
    conversations: {
      open: async () => {
        calls.push('conversations.open');
        return { ok: true, channel: { id: 'D_TEST', is_im: true } };
      },
      info: async () => { throw new Error('direct authority must not call conversations.info'); },
      members: async () => { throw new Error('direct authority must not call conversations.members'); },
    },
  } as unknown as WebClient;
  const access = await resolveRoutineRuntimeAccess(
    { ...run, routineId: directRoutine.id, revision: { ...run.revision!, authorityMode: 'live_direct_member_v1' } },
    directRoutine,
    undefined,
    dependencies({
      authority: async () => directAuthority,
      installationExecution: async () => ({
        workspaceId: 'T_TEST', transportMode: 'gateway', botUserId: 'UBOT', client,
      }),
    }),
  );

  assert.deepEqual(calls, ['users.info', 'conversations.open']);
  assert.equal(access.actorSlackUserId, 'U_DIRECT');
  assert.equal(access.config.channelId, 'D_TEST');
  assert.match(access.accessHash, /^[a-f0-9]{64}$/);
});

test('direct runtime access ignores a catalog refresh after repeating the live DM checks', async () => {
  const calls: string[] = [];
  const client = {
    users: {
      info: async () => {
        calls.push('users.info');
        return {
          ok: true,
          user: {
            id: 'U_DIRECT', team_id: 'T_TEST', deleted: false, is_bot: false,
            is_app_user: false, is_restricted: false, is_ultra_restricted: false,
            is_stranger: false,
          },
        };
      },
    },
    conversations: {
      open: async () => {
        calls.push('conversations.open');
        return { ok: true, channel: { id: 'D_TEST', is_im: true } };
      },
    },
  } as unknown as WebClient;
  const access = async (
    catalogRevision: string,
    mutate: (authority: ResolvedRoutineAuthority) => ResolvedRoutineAuthority = (authority) => authority,
  ) => resolveRoutineRuntimeAccess(
    { ...run, routineId: directRoutine.id, revision: { ...run.revision!, authorityMode: 'live_direct_member_v1' } },
    directRoutine,
    undefined,
    dependencies({
      authority: async () => mutate({
        ...directAuthority,
        assignment: {
          ...directAuthority.assignment,
          modelAttribution: {
            source: 'workspace_default' as const,
            providerId: 'anthropic',
            workspaceDefaultRevision: 2,
            catalogRevision,
          },
        },
      }),
      installationExecution: async () => ({
        workspaceId: 'T_TEST', transportMode: 'gateway', botUserId: 'UBOT', client,
      }),
    }),
  );

  const beforeRefresh = await access('0');
  const afterRefresh = await access('1');

  assert.equal(afterRefresh.accessHash, beforeRefresh.accessHash);
  assert.equal(
    afterRefresh.legacyAccessHashForCatalogRevision?.('0'),
    beforeRefresh.legacyAccessHashForCatalogRevision?.('0'),
  );
  assert.notEqual(
    afterRefresh.legacyAccessHashForCatalogRevision?.('wrong-frozen-revision'),
    beforeRefresh.legacyAccessHashForCatalogRevision?.('0'),
  );

  const changes = [
    (authority: ResolvedRoutineAuthority): ResolvedRoutineAuthority => ({
      ...authority,
      assignment: {
        ...authority.assignment,
        model: 'anthropic/claude-opus-4-6',
        agent: { ...authority.assignment.agent, model: 'anthropic/claude-opus-4-6' },
      },
    }),
    (authority: ResolvedRoutineAuthority): ResolvedRoutineAuthority => ({
      ...authority,
      agent: { ...authority.agent, instructions: 'Changed private instructions.' },
      assignment: {
        ...authority.assignment,
        agent: { ...authority.assignment.agent, instructions: 'Changed private instructions.' },
      },
    }),
    (authority: ResolvedRoutineAuthority): ResolvedRoutineAuthority => ({
      ...authority,
      agent: {
        ...authority.agent,
        mcpServers: [{
          id: 'connection_changed', displayName: 'Changed connection',
          url: 'https://connections.invalid/mcp', transport: 'streamable-http',
          authMode: 'oauth', headerNames: [], enabled: true,
          lifecycleStatus: 'ready', statusText: 'Connected', discoveredTools: [],
          allowedTools: ['read'],
        }],
      },
      assignment: {
        ...authority.assignment,
        agent: {
          ...authority.assignment.agent,
          mcpServers: [{
            id: 'connection_changed', displayName: 'Changed connection',
            url: 'https://connections.invalid/mcp', transport: 'streamable-http',
            authMode: 'oauth', headerNames: [], enabled: true,
            lifecycleStatus: 'ready', statusText: 'Connected', discoveredTools: [],
            allowedTools: ['read'],
          }],
        },
      },
    }),
  ];
  for (const change of changes) {
    const changed = await access('1', change);
    assert.notEqual(changed.accessHash, beforeRefresh.accessHash);
    assert.notEqual(
      changed.legacyAccessHashForCatalogRevision?.('0'),
      beforeRefresh.legacyAccessHashForCatalogRevision?.('0'),
    );
  }
  assert.deepEqual(
    calls,
    Array.from({ length: 5 }, () => ['users.info', 'conversations.open']).flat(),
  );
});

test('direct runtime rejects ineligible Slack identities and a mismatched DM', async () => {
  const cases = [
    { label: 'guest', user: { is_restricted: true } },
    { label: 'deleted', user: { deleted: true } },
    { label: 'bot', user: { is_bot: true } },
    { label: 'foreign', user: { team_id: 'T_OTHER' } },
  ];
  for (const candidate of cases) {
    const client = {
      users: {
        info: async () => ({
          ok: true,
          user: {
            id: 'U_DIRECT', team_id: 'T_TEST', deleted: false, is_bot: false,
            is_app_user: false, is_restricted: false, is_ultra_restricted: false,
            is_stranger: false, ...candidate.user,
          },
        }),
      },
      conversations: { open: async () => ({ ok: true, channel: { id: 'D_TEST', is_im: true } }) },
    } as unknown as WebClient;
    await assert.rejects(
      resolveRoutineRuntimeAccess(
        { ...run, routineId: directRoutine.id, revision: { ...run.revision!, authorityMode: 'live_direct_member_v1' } },
        directRoutine,
        undefined,
        dependencies({
          authority: async () => directAuthority,
          installationExecution: async () => ({
            workspaceId: 'T_TEST', transportMode: 'gateway', botUserId: 'UBOT', client,
          }),
        }),
      ),
      (error: unknown) => error instanceof RoutineRuntimeError &&
        error.failureClass === 'creator_ineligible',
      candidate.label,
    );
  }

  const sparseConversationClient = {
    users: { info: async () => ({
      ok: true,
      user: {
        id: 'U_DIRECT', team_id: 'T_TEST', deleted: false, is_bot: false,
        is_app_user: false, is_restricted: false, is_ultra_restricted: false,
        is_stranger: false,
      },
    }) },
    conversations: { open: async () => ({ ok: true, channel: { id: 'D_TEST' } }) },
  } as unknown as WebClient;
  const sparseConversationAccess = await resolveRoutineRuntimeAccess(
    { ...run, routineId: directRoutine.id, revision: { ...run.revision!, authorityMode: 'live_direct_member_v1' } },
    directRoutine,
    undefined,
    dependencies({
      authority: async () => directAuthority,
      installationExecution: async () => ({
        workspaceId: 'T_TEST', transportMode: 'gateway', botUserId: 'UBOT', client: sparseConversationClient,
      }),
    }),
  );
  assert.equal(sparseConversationAccess.actorSlackUserId, 'U_DIRECT');

  for (const channel of [
    { id: 'D_OTHER', is_im: true },
    { id: 'D_TEST', is_im: false },
    { id: 'D_TEST', is_im: false, is_mpim: true },
  ]) {
    const mismatchClient = {
      users: { info: async () => ({
        ok: true,
        user: {
          id: 'U_DIRECT', team_id: 'T_TEST', deleted: false, is_bot: false,
          is_app_user: false, is_restricted: false, is_ultra_restricted: false,
          is_stranger: false,
        },
      }) },
      conversations: { open: async () => ({ ok: true, channel }) },
    } as unknown as WebClient;
    await assert.rejects(
      resolveRoutineRuntimeAccess(
        { ...run, routineId: directRoutine.id, revision: { ...run.revision!, authorityMode: 'live_direct_member_v1' } },
        directRoutine,
        undefined,
        dependencies({
          authority: async () => directAuthority,
          installationExecution: async () => ({
            workspaceId: 'T_TEST', transportMode: 'gateway', botUserId: 'UBOT', client: mismatchClient,
          }),
        }),
      ),
      (error: unknown) => error instanceof RoutineRuntimeError &&
        error.failureClass === 'channel_ineligible',
    );
  }
});

test('direct runtime refuses an Agent the owner can no longer use privately', async () => {
  const resolve = (authority: ResolvedRoutineAuthority, memberChannels: readonly string[]) =>
    resolveRoutineRuntimeAccess(
      { ...run, routineId: directRoutine.id, revision: { ...run.revision!, authorityMode: 'live_direct_member_v1' } },
      directRoutine,
      undefined,
      dependencies({
        authority: async () => authority,
        installationExecution: async () => ({
          workspaceId: 'T_TEST', transportMode: 'gateway', botUserId: 'UBOT',
          client: directClient(memberChannels),
        }),
      }),
    );
  const privateRoom = {
    workspaceId: 'T_TEST', channelId: 'G_ROOM', agentId: config.agentId, revision: 1,
    status: 'active' as const, createdByMembershipId: 'membership_other', createdAt: 1, updatedAt: 1,
  };
  const inRoom = { ...directAuthority, agentGrants: [privateRoom] };
  const rejected = (error: unknown) => error instanceof RoutineRuntimeError &&
    error.failureClass === 'access_denied';

  assert.equal((await resolve(inRoom, ['G_ROOM'])).actorSlackUserId, 'U_DIRECT');
  await assert.rejects(resolve(inRoom, []), rejected, 'left the private Channel');
  await assert.rejects(resolve({
    ...directAuthority,
    agent: { ...directAuthority.agent, creatorMembershipId: 'membership_other' },
  }, []), rejected, 'someone else\'s unplaced Agent');
});

test('a DM routine run as an Admin answers on another\'s unplaced Agent only when it is open to Owners and Admins', async () => {
  const resolve = (unplacedDmAccess: AgentUnplacedDmAccess, actorRole: OrganizationRole) =>
    resolveRoutineRuntimeAccess(
      { ...run, routineId: directRoutine.id, revision: { ...run.revision!, authorityMode: 'live_direct_member_v1' } },
      directRoutine,
      undefined,
      dependencies({
        authority: async () => ({
          ...directAuthority,
          agent: { ...directAuthority.agent, creatorMembershipId: 'membership_other', unplacedDmAccess },
          actorRole,
        }),
        installationExecution: async () => ({
          workspaceId: 'T_TEST', transportMode: 'gateway', botUserId: 'UBOT', client: directClient([]),
        }),
      }),
    );
  const rejected = (error: unknown) => error instanceof RoutineRuntimeError &&
    error.failureClass === 'access_denied';

  assert.equal((await resolve('creator_and_admins', 'admin')).actorSlackUserId, 'U_DIRECT');
  await assert.rejects(resolve('creator_only', 'admin'), rejected, 'limited to its creator');
  await assert.rejects(resolve('creator_and_admins', 'member'), rejected, 'a Member is no Admin');
});

test('runtime access resolves the one workspace Slack installation', async () => {
  const workspaceIds: string[] = [];
  const client = {} as WebClient;
  const dedicatedConfig = { ...config };
  const access = await resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
    config: async () => dedicatedConfig,
    installationExecution: async (workspaceId: string) => {
      workspaceIds.push(workspaceId);
      return {
        workspaceId,
        transportMode: 'direct',
        botToken: 'xoxb-finance',
        botUserId: 'UBOT',
        client,
      };
    },
  }));
  const changed = await resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
    config: async () => ({ ...dedicatedConfig }),
    installationExecution: async (workspaceId: string) => ({
      workspaceId,
      transportMode: 'direct',
      botToken: 'xoxb-legal', botUserId: 'UBOT', client,
    }),
  }));

  assert.deepEqual(workspaceIds, ['T_TEST']);
  assert.equal(access.botToken, 'xoxb-finance');
  assert.equal(access.accessHash, changed.accessHash);
});

test('production routine access shares the lifecycle-gated installation client', async () => {
  const client = {} as WebClient;
  const access = await resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
    installationExecution: async (workspaceId: string) => ({
      workspaceId,
      transportMode: 'direct',
      botToken: 'xoxb-current-finance',
      botUserId: 'UBOT',
      client,
    }),
  }));
  assert.equal(access.botToken, 'xoxb-current-finance');
  assert.equal(access.client, client);

  await assert.rejects(
    () => resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
      installationExecution: async () => {
        throw new SlackInstallationUnavailableError('T_TEST', 'installation_revoked');
      },
    })),
    (error: unknown) => error instanceof RoutineRuntimeError &&
      error.failureClass === 'credential_unavailable',
  );
});

test('shared-gateway routine access needs no local Slack token', async () => {
  const client = {
    conversations: {
      info: async () => ({
        ok: true,
        channel: {
          id: 'C_TEST', name: 'test', team_id: 'T_TEST', is_member: true,
          is_private: false, is_archived: false, is_frozen: false,
          is_shared: false, is_ext_shared: false, is_org_shared: false,
          is_pending_ext_shared: false, is_im: false, is_mpim: false,
        },
      }),
      members: async () => ({
        ok: true,
        members: ['U_CREATOR', 'UBOT'],
        response_metadata: { next_cursor: '' },
      }),
    },
  } as unknown as WebClient;
  const access = await resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
    installationExecution: async (workspaceId: string) => ({
      workspaceId,
      transportMode: 'gateway',
      botUserId: 'UBOT',
      client,
    }),
  }));
  assert.equal(access.botToken, undefined);
  assert.equal(access.client, client);
  assert.equal(access.botUserId, 'UBOT');
});

test('runtime access fails closed for creator removal, bot removal, and assignment removal', async () => {
  await assert.rejects(
    () => resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
      members: async () => ({
        ok: true, error: undefined, memberIds: ['UBOT'], nextCursor: undefined, retryAfterMs: undefined,
      }),
    })),
    (error: unknown) => error instanceof RoutineRuntimeError && error.failureClass === 'creator_ineligible',
  );
  await assert.rejects(
    () => resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
      conversation: async () => ({
        ok: true, error: undefined, retryAfterMs: undefined,
        channel: { id: 'C_TEST', name: 'test', isPrivate: false, isMember: false },
        facts: {
          id: 'C_TEST', name: 'test', private: false, archived: false, frozen: false,
          shared: false, externallyShared: false, organizationShared: false,
          pendingShared: false, member: false, teamId: 'T_TEST',
        },
      }),
    })),
    (error: unknown) => error instanceof RoutineRuntimeError && error.failureClass === 'channel_ineligible',
  );
  await assert.rejects(
    () => resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
      authority: async () => {
        throw new RoutineAuthorityError('schedule_authority_missing', 'gone');
      },
    })),
    (error: unknown) => error instanceof RoutineRuntimeError && error.failureClass === 'assignment_missing',
  );
});

test('membership pagination failures and missing Slack credentials never fall back', async () => {
  await assert.rejects(
    () => resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
      members: async () => ({
        ok: false, error: 'timeout', memberIds: [], nextCursor: undefined, retryAfterMs: undefined,
      }),
    })),
    (error: unknown) => error instanceof RoutineRuntimeError && error.failureClass === 'access_denied',
  );
  await assert.rejects(
    () => resolveRoutineRuntimeAccess(run, routine, undefined, dependencies({
      credentials: async () => ({ botToken: undefined, signingSecret: undefined, botUserId: undefined }),
    })),
    (error: unknown) => error instanceof RoutineRuntimeError && error.failureClass === 'credential_unavailable',
  );
});

// A routine's body can be rewritten by any channel member (commands.ts gates on
// channel membership alone), but the execution-time eligibility gate only ever
// checked creatorUserId. That let an editor who has since left the channel keep
// a rewritten task running under the original creator's standing eligibility.
// The author of the CURRENT definition must be eligible too.
test('runtime access fails closed when the last editor left the channel', async () => {
  const edited = { ...routine, updatedBy: 'U_EDITOR' } satisfies RoutineDefinition;

  await assert.rejects(
    () => resolveRoutineRuntimeAccess(run, edited, undefined, dependencies({
      // Creator is still present; the editor is not.
      members: async () => ({
        ok: true, error: undefined, memberIds: ['U_BOT', 'U_CREATOR'],
        nextCursor: undefined, retryAfterMs: undefined,
      }),
    })),
    (error: unknown) => error instanceof RoutineRuntimeError &&
      error.failureClass === 'creator_ineligible',
  );

  // Negative control: both present, so the routine still runs.
  const access = await resolveRoutineRuntimeAccess(run, edited, undefined, dependencies({
    members: async () => ({
      ok: true, error: undefined, memberIds: ['U_BOT', 'U_CREATOR', 'U_EDITOR'],
      nextCursor: undefined, retryAfterMs: undefined,
    }),
  }));
  assert.equal(typeof access.accessHash, 'string');
});

test('the editor identity is part of the routine access hash', async () => {
  const members = async () => ({
    ok: true as const, error: undefined, memberIds: ['U_BOT', 'U_CREATOR', 'U_EDITOR'],
    nextCursor: undefined, retryAfterMs: undefined,
  });
  const byCreator = await resolveRoutineRuntimeAccess(
    run, routine, undefined, dependencies({ members }),
  );
  const byEditor = await resolveRoutineRuntimeAccess(
    run,
    { ...routine, updatedBy: 'U_EDITOR' } satisfies RoutineDefinition,
    undefined,
    dependencies({ members }),
  );
  // A change of author is a change of authority and must invalidate any
  // decision cached against the previous hash.
  assert.notEqual(byCreator.accessHash, byEditor.accessHash);
});

const slackSdkOutages = {
  rateLimited: { code: 'slack_webapi_rate_limited_error', retryAfter: 30 },
  unreachable: { code: 'slack_webapi_request_error' },
  serverError: { code: 'slack_webapi_http_error', statusCode: 503 },
  slackInternalError: { code: 'slack_webapi_platform_error', data: { ok: false, error: 'internal_error' } },
};
const slackSdkRefusal = (error: string) => Object.assign(new Error(`Slack refused: ${error}`), {
  code: 'slack_webapi_platform_error', data: { ok: false, error },
});

async function runtimeFailure(access: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await access();
  } catch (error) {
    return error instanceof RoutineRuntimeError ? error.failureClass : undefined;
  }
  return undefined;
}

test('a direct run Slack cannot answer counts toward the pause; Slack refusing the person still disables', async () => {
  const user = {
    id: 'U_DIRECT', team_id: 'T_TEST', deleted: false, is_bot: false, is_app_user: false,
    is_restricted: false, is_ultra_restricted: false, is_stranger: false,
  };
  const directRun = (lookup: { user?: () => unknown; open?: () => unknown }) => runtimeFailure(() =>
    resolveRoutineRuntimeAccess(
      { ...run, routineId: directRoutine.id, revision: { ...run.revision!, authorityMode: 'live_direct_member_v1' } },
      directRoutine,
      undefined,
      dependencies({
        authority: async () => directAuthority,
        installationExecution: async () => ({
          workspaceId: 'T_TEST', transportMode: 'gateway', botUserId: 'UBOT',
          client: {
            users: { info: async () => lookup.user ? lookup.user() : { ok: true, user } },
            conversations: {
              open: async () => lookup.open ? lookup.open() : { ok: true, channel: { id: 'D_TEST', is_im: true } },
            },
          } as unknown as WebClient,
        }),
      }),
    ));
  for (const [label, outage] of Object.entries(slackSdkOutages)) {
    const thrown = () => { throw Object.assign(new Error(label), outage); };
    assert.equal(await directRun({ user: thrown }), 'slack_rate_limited', `users.info ${label}`);
    assert.equal(await directRun({ open: thrown }), 'slack_rate_limited', `conversations.open ${label}`);
  }
  assert.equal(await directRun({ user: () => { throw slackSdkRefusal('user_not_found'); } }), 'access_denied');
  assert.equal(await directRun({ open: () => { throw slackSdkRefusal('cannot_dm_bot'); } }), 'access_denied');
});

test('a Channel run Slack cannot answer counts toward the pause; Slack refusing access still disables', async () => {
  const channelRun = (overrides: Record<string, unknown>) => runtimeFailure(() =>
    resolveRoutineRuntimeAccess(run, routine, undefined, dependencies(overrides)));
  const conversationError = (error: string) => ({
    conversation: async () => ({ ok: false, error, channel: undefined, facts: undefined, retryAfterMs: undefined }),
  });
  const membersError = (error: string) => ({
    members: async () => ({ ok: false, error, memberIds: [], nextCursor: undefined, retryAfterMs: undefined }),
  });
  for (const outage of ['ratelimited', 'slack_network_error', 'slack_request_timeout', 'slack_http_503', 'internal_error']) {
    assert.equal(await channelRun(conversationError(outage)), 'slack_rate_limited', `conversations.info ${outage}`);
    assert.equal(await channelRun(membersError(outage)), 'slack_rate_limited', `conversations.members ${outage}`);
  }
  assert.equal(await channelRun(conversationError('missing_scope')), 'access_denied');
  assert.equal(await channelRun(conversationError('channel_not_found')), 'channel_ineligible');
  assert.equal(await channelRun(membersError('not_in_channel')), 'access_denied');

  const channel = {
    id: 'C_TEST', name: 'test', team_id: 'T_TEST', is_member: true, is_private: false, is_archived: false,
    is_frozen: false, is_shared: false, is_ext_shared: false, is_org_shared: false, is_im: false, is_mpim: false,
  };
  const gateway = (lookup: { info?: () => unknown; members?: () => unknown }) => ({
    installationExecution: async (workspaceId: string) => ({
      workspaceId, transportMode: 'gateway', botUserId: 'UBOT',
      client: {
        conversations: {
          info: async () => lookup.info ? lookup.info() : { ok: true, channel },
          members: async () => lookup.members
            ? lookup.members()
            : { ok: true, members: ['U_CREATOR', 'UBOT'], response_metadata: { next_cursor: '' } },
        },
      } as unknown as WebClient,
    }),
  });
  for (const [label, outage] of Object.entries(slackSdkOutages)) {
    const thrown = () => { throw Object.assign(new Error(label), outage); };
    assert.equal(await channelRun(gateway({ info: thrown })), 'slack_rate_limited', `gateway conversations.info ${label}`);
    assert.equal(await channelRun(gateway({ members: thrown })), 'slack_rate_limited', `gateway conversations.members ${label}`);
  }
  assert.equal(await channelRun(gateway({ info: () => { throw slackSdkRefusal('missing_scope'); } })), 'access_denied');
  assert.equal(await channelRun(gateway({ info: () => { throw slackSdkRefusal('channel_not_found'); } })), 'channel_ineligible');
  assert.equal(await channelRun(gateway({ members: () => { throw slackSdkRefusal('not_in_channel'); } })), 'access_denied');
});
