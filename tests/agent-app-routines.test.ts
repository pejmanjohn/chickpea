import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { AgentInstanceHandle, AgentReply, DeliveredMessage } from '@flue/runtime';
import type { WebClient } from '@slack/web-api';

import type { ResolvedRoutineAuthority } from '../src/routines/agent-authority.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteConfigStore } from '../src/config/store.ts';
import { deliverRoutineRecoveryNotice, deliverRoutineResult } from '../src/routines/delivery.ts';
import { ROUTINE_RESULT_DATA_NAME } from '../src/agents/routine-execution.ts';
import { parseRoutineExecutionInitialData } from '../src/agents/routine-execution-data.ts';
import { closeNodeStateStores } from '../src/config/state-backend.ts';
import { resolveSlackRunPrincipal, runSpeaker } from '../src/slack/run-principal.ts';
import { withEnv } from './helpers/env.ts';
import { executeRoutineOccurrence } from '../src/routines/execution.ts';
import { routineDestinationBindingDigest } from '../src/routines/ids.ts';
import { prepareRoutinePrompt } from '../src/routines/prompt.ts';
import {
  resolveRoutineRuntimeAccess,
  routineAccessMatches,
  RoutineAgentAppUnavailableError,
  RoutineRuntimeError,
  type RoutineRuntimeAccess,
} from '../src/routines/runtime.ts';
import { agentRoutineDeletion, SqliteRoutineStore } from '../src/routines/store.ts';
import type { RoutineDefinition, RoutineDestination, RoutineRun, RoutineStore } from '../src/routines/types.ts';
import type { AgentAppLifecycle, AgentSlackPresence, AttachedAgentApp, CustomAgentConfig } from '../src/config/types.ts';
import { type AgentSlackAppsHost, configureAgentSlackApps } from '../src/slack/agent-apps/host.ts';
import {
  type SlackInstallationExecutionContext,
  SlackInstallationUnavailableError,
  type SlackRunSpeaker,
} from '../src/slack/installation-execution.ts';
import { SlackTransportError } from '../src/slack/transport/types.ts';

const TEAM = 'T_TEST';
const CHICKPEA_BOT = 'UBOT';
const AGENT_BOT = 'UAGENTBOT';
const OWNER = 'U_OWNER';
const CHANNEL = 'C_TEST';
const CHICKPEA_DM = 'D_CHICKPEA';
const AGENT_DM = 'D_AGENT';
const NOW = 1_780_000_000_000;
const HOST: AgentSlackAppsHost = {
  requestUrls: () => ({ events: 'https://cloud.test/e', interactions: 'https://cloud.test/i' }),
  redirectUri: 'https://cloud.test/slack/agent-apps/callback',
  allowUrl: (agentId) => `https://cloud.test/slack/agent-apps/allow/${agentId}`,
  addUrl: (agentId) => `https://cloud.test/slack/agent-apps/add/${agentId}`,
};
const LIVE: AgentAppLifecycle = {
  state: 'active', at: NOW, app: { appId: 'A0AGENT1', clientId: '1.client' }, icon: 'agent_avatar',
  botUserId: AGENT_BOT, installedAt: NOW, installedBy: OWNER,
};
const GROUP: AgentSlackPresence = {
  requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'healthy',
  avatar: { kind: 'generated', revision: 1, seed: 'support' }, userGroupId: 'SSUPPORT',
};
function appPresence(app: AgentAppLifecycle = LIVE): AgentSlackPresence {
  return {
    kind: 'agent_app', requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'healthy',
    avatar: { kind: 'generated', revision: 1, seed: 'support' }, app, released: { userGroupId: 'SSUPPORT' },
  };
}
function agent(presence: AgentSlackPresence, instructions = 'Help.'): CustomAgentConfig {
  return {
    id: 'agent_support', kind: 'user', revision: 1, name: 'Support', instructions, enabled: true,
    lifecycle: 'active', editPolicy: 'creator_and_admins', configurationGeneration: 1, slackPresence: presence,
    creatorMembershipId: 'membership_owner', model: 'anthropic/claude-sonnet-4-6',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  };
}

function routineFor(destination: RoutineDestination): RoutineDefinition {
  const direct = destination.kind === 'direct_thread';
  return {
    id: direct ? 'routine_direct' : 'routine_channel', workspaceId: TEAM,
    channelId: direct ? destination.conversationId : destination.channelId, creatorUserId: OWNER, destination,
    name: 'Standup', description: '', taskText: 'Summarize.', triggerKind: 'schedule',
    scheduleInput: '0 * * * *', scheduleJson: '{"version":1,"kind":"cron","expression":"0 * * * *"}',
    timezone: 'UTC', outputPolicy: 'post', authorityMode: direct ? 'live_direct_member_v1' : 'live_channel_v1',
    state: 'active', version: 1, nextRunAt: 1, lastScheduledAt: null, lastFinishedAt: null,
    consecutiveFailures: 0, lastChangeKeyHash: null, projectedDailyStarts: 24,
    reservationWindows: [{ windowStart: 1, count: 1 }], createdAt: 1, createdBy: OWNER,
    updatedAt: 1, updatedBy: OWNER, pausedAt: null, pausedBy: null, pausedReason: null,
    disabledAt: null, disabledBy: null, disabledReason: null, deletedAt: null, deletedBy: null,
  };
}
const channelRoutine = routineFor({ kind: 'channel', channelId: CHANNEL });
const directDestination = (conversationId: string) => ({
  kind: 'direct_thread' as const, conversationId, threadTs: '1787853827.722389', ownerMembershipId: 'membership_owner',
});
function runOf(routine: RoutineDefinition): RoutineRun {
  return {
    id: `rrun_${routine.id}`, idempotencyKey: 'slot', routineId: routine.id, routineVersion: 1,
    scheduledFor: 1, triggerSource: 'schedule', requestedBy: null, status: 'admitting',
    failureClass: null, publicError: null, admissionOwner: 'heartbeat', admissionLeaseUntil: 2,
    flueRunId: null, queuedAt: 1, admittedAt: 1, startedAt: null, finishedAt: null,
    resolvedAccessHash: null, resolvedAgentId: null, resolvedAuthorityReceiptId: null,
    resolvedRunsAsMembershipId: null, model: null, inputTokens: null, providerAuthRoute: null,
    outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costEstimate: null,
    costUnit: null, deadlineAt: 9_999_999_999_999, sandboxSessionId: null, toolCallCount: 0,
    deliveryStatus: 'none', deliveryLeaseUntil: null, deliveryChannelId: null,
    deliveryMessageTs: null, changeKeyHash: null, baselineChangeKeyHash: null,
    suppressedAsNoOp: false, skipReason: null, missedSlotCount: 0, firstMissedAt: null,
    lastMissedAt: null, traceId: null,
    revision: {
      name: routine.name, description: routine.description, taskText: routine.taskText,
      triggerKind: 'schedule', scheduleInput: routine.scheduleInput, scheduleJson: routine.scheduleJson,
      timezone: 'UTC', outputPolicy: 'post', authorityMode: routine.authorityMode,
    },
    revisionHash: 'a'.repeat(64),
  };
}
function authorityFor(routine: RoutineDefinition, presence: AgentSlackPresence, instructions?: string): ResolvedRoutineAuthority {
  const direct = routine.destination.kind === 'direct_thread';
  const config = agent(presence, instructions);
  return {
    reference: {
      scheduleId: routine.id, agentId: config.id, workspaceId: TEAM, channelId: routine.channelId,
      destinationKind: routine.destination.kind,
      destinationBindingDigest: routine.destination.kind === 'direct_thread'
        ? routineDestinationBindingDigest(routine.id, TEAM, routine.destination)
        : null,
      createdByMembershipId: 'membership_owner', runsAsMembershipId: 'membership_owner',
      authorityReceiptId: 'receipt_owner', requiredConnectionAccountIds: [], state: 'active',
      revision: 1, createdAt: 1, updatedAt: 1,
    },
    agent: config,
    agentGrants: direct ? [] : [{
      workspaceId: TEAM, channelId: CHANNEL, agentId: config.id, status: 'active',
      createdByMembershipId: 'membership_owner', channelLabel: 'standup', channelIsPrivate: false,
      createdAt: 1, updatedAt: 1,
    }] as never,
    assignment: {
      workspaceId: TEAM, channelId: routine.channelId, agentId: config.id, agent: config,
      model: 'anthropic/claude-sonnet-4-6', modelAttribution: { source: 'pinned', providerId: 'anthropic', catalogRevision: 'rev2' },
    },
    actorSlackUserId: OWNER,
    actorRole: 'member',
    effectiveConnections: [],
  };
}

const slackError = (error: string) =>
  Object.assign(new Error(error), { code: 'slack_webapi_platform_error', data: { ok: false, error } });

interface Post { bot: string; payload: Record<string, unknown> }

/** The Channel's earlier messages: one by the Agent app's bot, one by Chickpea's bot under the Agent's name, one by a person. */
const HISTORY = [
  { ts: '1779990300.000100', user: OWNER, text: 'Thanks, both.' },
  {
    ts: '1779990200.000100', user: CHICKPEA_BOT, bot_id: 'B_CHICKPEA', app_id: 'A_CHICKPEA', username: 'Support',
    text: 'Earlier post by Chickpea for the Agent.',
  },
  {
    ts: '1779990100.000100', user: AGENT_BOT, bot_id: 'B_AGENT', app_id: 'A0AGENT1',
    bot_profile: { app_id: 'A0AGENT1', name: 'Support' }, text: 'Earlier standup post.',
  },
];

const rateLimited = () => Object.assign(new Error('rate limited'), { code: 'slack_webapi_rate_limited_error', retryAfter: 30 });

/**
 * One bot's Slack, as Slack answers that bot: it opens only its own DM, lists
 * members and reads history only of Channels it is in, and an Agent app's
 * token (no chat:write.customize, no im:read) refuses a persona and any DM's
 * conversations.info.
 */
function botClient(input: {
  botUserId: string;
  dm: string;
  channels: readonly string[];
  calls: string[];
  posts: Post[];
  appToken: boolean;
  infoUnanswered?: () => boolean;
  history?: readonly unknown[] | undefined;
}): WebClient {
  const record = (method: string) => input.calls.push(`${input.botUserId}:${method}`);
  return {
    chat: {
      postMessage: async (payload: Record<string, unknown>) => {
        record('chat.postMessage');
        if (input.appToken && ('username' in payload || 'icon_url' in payload)) throw slackError('missing_scope');
        if (payload.channel !== input.dm && !input.channels.includes(String(payload.channel))) throw slackError('not_in_channel');
        input.posts.push({ bot: input.botUserId, payload });
        return { ok: true, channel: payload.channel, ts: `1785000000.${String(input.posts.length).padStart(6, '0')}` };
      },
    },
    users: {
      info: async ({ user }: { user: string }) => {
        record('users.info');
        return {
          ok: true,
          user: {
            id: user, team_id: TEAM, deleted: false, is_bot: false, is_app_user: false,
            is_restricted: false, is_ultra_restricted: false, is_stranger: false,
          },
        };
      },
    },
    conversations: {
      open: async ({ users }: { users: string }) => {
        record('conversations.open');
        if (users !== OWNER) throw slackError('user_not_found');
        return { ok: true, channel: { id: input.dm, is_im: true } };
      },
      info: async ({ channel }: { channel: string }) => {
        record('conversations.info');
        if (input.infoUnanswered?.()) throw rateLimited();
        if (channel.startsWith('D') && input.appToken) throw slackError('missing_scope');
        if (channel === input.dm) return { ok: true, channel: { id: channel, is_im: true, is_member: true } };
        if (channel.startsWith('D')) throw slackError('channel_not_found');
        return {
          ok: true,
          channel: {
            id: channel, name: 'standup', team_id: TEAM, is_member: input.channels.includes(channel),
            is_private: false, is_archived: false, is_frozen: false, is_shared: false, is_ext_shared: false,
            is_org_shared: false, is_im: false, is_mpim: false,
          },
        };
      },
      members: async ({ channel }: { channel: string }) => {
        record('conversations.members');
        if (!input.channels.includes(channel)) {
          throw slackError('not_in_channel');
        }
        return { ok: true, members: [OWNER, input.botUserId], response_metadata: { next_cursor: '' } };
      },
      history: async ({ channel }: { channel: string }) => {
        record('conversations.history');
        if (!input.channels.includes(channel)) throw slackError('not_in_channel');
        return { ok: true, messages: input.history ?? HISTORY, has_more: false, response_metadata: { next_cursor: '' } };
      },
    },
  } as unknown as WebClient;
}

interface Slack {
  calls: string[];
  posts: Post[];
  chickpea: SlackInstallationExecutionContext;
  app: SlackInstallationExecutionContext;
  resolver: (workspaceId: string, run?: SlackRunSpeaker) => Promise<SlackInstallationExecutionContext>;
  /** isAgentAppDm on this Slack: the app's token opens its DM with the person, or Slack does not answer. */
  agentAppDm: (env: unknown, input: { agentId: string; appId: string; userId: string; channelId: string }) => Promise<boolean>;
}
function slack(input: {
  chickpeaChannels?: readonly string[];
  appChannels?: readonly string[];
  /** False: the Agent's app is not live. */
  appResolves?: boolean;
  /** The app's context cannot be built, for a reason other than the app not being live, this many times. */
  appContextUnanswered?: number;
  /** Slack does not answer the app's token's conversations.info this many times. */
  appInfoUnanswered?: number;
  /** Slack does not answer the app's token's conversations.open. */
  appUnanswered?: boolean;
  /** The Channel's earlier messages, as either bot reads them. */
  history?: readonly unknown[];
} = {}): Slack {
  let contextFailures = input.appContextUnanswered ?? 0;
  let infoFailures = input.appInfoUnanswered ?? 0;
  const calls: string[] = [];
  const posts: Post[] = [];
  const chickpea: SlackInstallationExecutionContext = {
    workspaceId: TEAM, transportMode: 'gateway', sharedAppReads: false, botUserId: CHICKPEA_BOT,
    client: botClient({
      botUserId: CHICKPEA_BOT, dm: CHICKPEA_DM, channels: input.chickpeaChannels ?? [CHANNEL], calls, posts, appToken: false,
      history: input.history,
    }),
  };
  const app: SlackInstallationExecutionContext = {
    workspaceId: TEAM, transportMode: 'gateway', sharedAppReads: false, botUserId: AGENT_BOT,
    client: botClient({
      botUserId: AGENT_BOT, dm: AGENT_DM, channels: input.appChannels ?? [], calls, posts, appToken: true,
      infoUnanswered: () => infoFailures-- > 0,
      history: input.history,
    }),
  };
  return {
    calls, posts, chickpea, app,
    resolver: async (_workspaceId, run) => {
      if (run?.speaker?.kind !== 'own_bot') return chickpea;
      if (input.appResolves === false) {
        throw new SlackInstallationUnavailableError(TEAM, 'agent_app_unavailable', { retryable: false });
      }
      if (contextFailures-- > 0) throw new Error('app record unreadable');
      return app;
    },
    agentAppDm: async (_env, { agentId, appId, userId, channelId }) => {
      // The real lookup reads this Agent's stored app by these IDs; a wrong one is "not the app's DM".
      assert.deepEqual({ agentId, appId }, { agentId: 'agent_support', appId: 'A0AGENT1' });
      if (input.appUnanswered) {
        throw new SlackTransportError('conversations.open', 'ratelimited', { retryable: true, effectOutcome: 'failed' });
      }
      const opened = await app.client.conversations.open({ users: userId });
      return (opened.channel as { id?: string }).id === channelId;
    },
  };
}

function withHost(t: TestContext): void {
  configureAgentSlackApps(HOST);
  t.after(() => configureAgentSlackApps(undefined));
}

function accessDependencies(
  presence: AgentSlackPresence,
  slackFake: Slack,
  grants?: ResolvedRoutineAuthority['agentGrants'],
  instructions?: string,
) {
  return {
    authority: async (routine: RoutineDefinition) => ({
      ...authorityFor(routine, presence, instructions),
      ...(grants ? { agentGrants: grants } : {}),
    }),
    installationExecution: slackFake.resolver,
    agentAppDm: slackFake.agentAppDm,
  };
}

async function access(
  routine: RoutineDefinition,
  presence: AgentSlackPresence,
  slackFake: Slack,
  grants?: ResolvedRoutineAuthority['agentGrants'],
) {
  return resolveRoutineRuntimeAccess(runOf(routine), routine, undefined, accessDependencies(presence, slackFake, grants));
}


const directRoutine = (conversationId: string) => routineFor(directDestination(conversationId));
const appCalls = (slackFake: Slack) => slackFake.calls.filter((call) => call.startsWith(`${AGENT_BOT}:`));

test('every schedule stored before an Agent could speak as its own app keeps its digest and access hash', async (t) => {
  withHost(t);
  const direct = directRoutine(CHICKPEA_DM);
  // Values from Core before this change, for the same stored schedules and the same Slack.
  assert.equal(
    routineDestinationBindingDigest(direct.id, TEAM, directDestination(CHICKPEA_DM)),
    '426442a88349422a994b77f5495c156e8ef89ee77d1dcbd69d07f26c910a49da',
  );
  const channelGroup = await access(channelRoutine, GROUP, slack());
  assert.ok(routineAccessMatches(channelGroup, '0ba9bfa9cc874d09ed26ae9b10860af2aeb41d90e3851b29deeca852742a3955', 'rev2'));
  const channelApp = await access(channelRoutine, appPresence(), slack({ appChannels: [] }));
  assert.equal(channelApp.accessHash, '148b233f3a4e4380346bf1316eb83a4cb94581e425b4c266f60811c70581e41b');
  assert.equal(channelGroup.accessHash, channelApp.accessHash, 'the hash does not say whether a user group or an app holds the handle');
  const channelOwnBot = await access(channelRoutine, appPresence(), slack({ appChannels: [CHANNEL] }));
  assert.equal(channelOwnBot.botUserId, AGENT_BOT);
  assert.equal(channelOwnBot.accessHash, channelApp.accessHash, "the hash names Chickpea's bot, whichever bot speaks");
  assert.equal(
    channelApp.legacyAccessHashForCatalogRevision?.('rev1'),
    '7318f3c3f01b11b3979a77330ca84aecfbce4482aaa5d2fd082998e5036597ed',
  );
  const directGroup = await access(direct, GROUP, slack());
  assert.ok(routineAccessMatches(directGroup, 'aee510f17fbacc826d025aa69674501bd9e90b8a340c0c92513db944bed863a4', 'rev2'));
  const directApp = await access(direct, appPresence(), slack());
  assert.equal(directApp.accessHash, 'cb1a62f679ec412fcae99429284ebb574dcb617dd87a168f74ec88fb7096c4ea');
  assert.equal(
    directApp.legacyAccessHashForCatalogRevision?.('rev1'),
    '34e45d9ac0ddb05eabb32c4fa9317685dbaaf37c901d56af46e2e3c8cf556832',
  );
});

test('a Channel schedule of an Agent with a live app runs as its bot where that bot is in the Channel', async (t) => {
  withHost(t);
  const inChannel = slack({ appChannels: [CHANNEL] });
  const own = await access(channelRoutine, appPresence(), inChannel);
  assert.equal(own.botUserId, AGENT_BOT);
  assert.equal(own.client, inChannel.app.client);
  assert.deepEqual(own.speaker, { kind: 'own_bot', botUserId: AGENT_BOT });
  assert.ok(!inChannel.calls.some((call) => call.startsWith(`${CHICKPEA_BOT}:`)), 'Chickpea\'s bot is not asked');

  const notInChannel = slack({ appChannels: [] });
  const chickpea = await access(channelRoutine, appPresence(), notInChannel);
  assert.equal(chickpea.botUserId, CHICKPEA_BOT);
  assert.equal(chickpea.client, notInChannel.chickpea.client);
  assert.equal(chickpea.speaker, undefined);

  const unreadable = slack({ appChannels: [CHANNEL], appResolves: false });
  assert.equal((await access(channelRoutine, appPresence(), unreadable)).botUserId, CHICKPEA_BOT);
});

/** A post as Slack takes it: an Agent app's token has no chat:write.customize, so it refuses a persona. */
function postingClient(posts: Array<Record<string, unknown>>, appToken: boolean): WebClient {
  return {
    conversations: { open: async () => ({ ok: true, channel: { id: AGENT_DM, is_im: true } }) },
    chat: {
      postMessage: async (payload: Record<string, unknown>) => {
        if (appToken && ('username' in payload || 'icon_url' in payload)) {
          throw Object.assign(new Error('missing_scope'), { code: 'slack_webapi_platform_error', data: { ok: false, error: 'missing_scope' } });
        }
        posts.push(payload);
        return { ok: true, channel: payload.channel, ts: '1785000000.000100' };
      },
    },
  } as unknown as WebClient;
}

function deliveryStore(): RoutineStore {
  return {
    claimDelivery: async () => 'claimed',
    listReportDateDeliveries: async () => [],
    recordDelivery: async () => ({}),
    claimRecoveryDelivery: async () => 'claimed',
    getRecoveryDelivery: async () => ({ failureClass: 'consecutive_failures' }),
    recordRecoveryDelivery: async () => ({}),
  } as unknown as RoutineStore;
}

test('a scheduled post on an Agent app\'s token carries no persona; Chickpea\'s carries the Agent\'s', async (t) => {
  withHost(t);
  const deliver = async (resolved: RoutineRuntimeAccess, routine: RoutineDefinition, appToken: boolean) => {
    const posts: Array<Record<string, unknown>> = [];
    const client = postingClient(posts, appToken);
    const run = runOf(routine);
    await deliverRoutineResult({ store: deliveryStore(), run, routine, access: resolved, message: 'Done.', changeKeyHash: 'b'.repeat(64) }, client);
    assert.equal(await deliverRoutineRecoveryNotice({ store: deliveryStore(), run, routine, access: resolved }, client), 'accepted');
    assert.equal(posts.length, 2, 'the result and the pause notice both post');
    return posts;
  };
  const own = await access(channelRoutine, appPresence(), slack({ appChannels: [CHANNEL] }));
  for (const post of await deliver(own, channelRoutine, true)) {
    assert.ok(!('username' in post) && !('icon_url' in post));
  }
  const ownDm = await access(directRoutine(AGENT_DM), appPresence(), slack());
  for (const post of await deliver(ownDm, directRoutine(AGENT_DM), true)) {
    assert.ok(!('username' in post) && !('icon_url' in post));
  }
  const chickpea = await access(channelRoutine, appPresence(), slack({ appChannels: [] }));
  const [result, notice] = await deliver(chickpea, channelRoutine, false);
  assert.equal(result?.username, 'Support');
  assert.equal(notice?.username, 'Chickpea');
});

test('a schedule in Chickpea\'s DM runs as Chickpea under the Agent\'s name, app or not', async (t) => {
  withHost(t);
  for (const presence of [appPresence(), GROUP]) {
    const fake = slack();
    const resolved = await access(directRoutine(CHICKPEA_DM), presence, fake);
    assert.equal(resolved.botUserId, CHICKPEA_BOT);
    assert.equal(resolved.client, fake.chickpea.client);
    assert.equal(resolved.speaker, undefined);
    assert.deepEqual(appCalls(fake), []);
  }
});

test('a schedule made in the Agent\'s own DM runs as the Agent app\'s bot', async (t) => {
  withHost(t);
  const fake = slack();
  const resolved = await access(directRoutine(AGENT_DM), appPresence(), fake);
  assert.equal(resolved.botUserId, AGENT_BOT);
  assert.equal(resolved.client, fake.app.client);
  assert.deepEqual(resolved.speaker, { kind: 'own_bot', botUserId: AGENT_BOT });
  assert.deepEqual(appCalls(fake), [`${AGENT_BOT}:conversations.open`], "the app's token only opens its DM with the person");
});

test('a user-group Agent\'s schedules never ask an Agent app', async (t) => {
  withHost(t);
  for (const routine of [channelRoutine, directRoutine(CHICKPEA_DM)]) {
    const fake = slack({ appChannels: [CHANNEL] });
    const resolved = await access(routine, GROUP, fake);
    assert.equal(resolved.botUserId, CHICKPEA_BOT);
    assert.deepEqual(appCalls(fake), []);
  }
});

test('a schedule in the Agent\'s own DM skips while its app is not live, stays on, and runs once it is', async (t) => {
  withHost(t);
  const removed: AgentAppLifecycle = {
    state: 'needs_attention', at: NOW, startedBy: OWNER, reason: 'app_removed', resume: 'icon_set',
    app: { appId: 'A0AGENT1', clientId: '1.client' },
  };
  await assert.rejects(access(directRoutine(AGENT_DM), appPresence(removed), slack()), RoutineAgentAppUnavailableError);
  await assert.rejects(
    access(directRoutine(AGENT_DM), appPresence(), slack({ appResolves: false })),
    RoutineAgentAppUnavailableError,
  );

  const dir = mkdtempSync(join(tmpdir(), 'chickpea-agent-dm-schedule-'));
  const path = join(dir, 'state.db');
  const store = new SqliteRoutineStore(path, () => NOW);
  const configStore = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  t.after(() => {
    configStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const destination = directDestination(AGENT_DM);
  await configStore.createAgent(agent(appPresence(removed)));
  const saved = await store.save({
    actorId: OWNER, actorClass: 'member', workspaceId: TEAM, channelId: AGENT_DM, destination,
    draft: {
      action: 'create', routineId: 'routine_agent_dm',
      definition: {
        name: 'Standup', description: '', taskText: 'Summarize.', triggerKind: 'schedule', scheduleInput: '0 * * * *',
        scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 * * * *' }),
        timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_direct_member_v1',
      },
      nextRunAt: NOW, projectedDailyStarts: 1, reservations: [{ windowStart: NOW, count: 1 }],
    },
    idempotencyKey: 'create:agent-dm', sourceVisibility: 'private',
  }, 'system');
  const digest = routineDestinationBindingDigest(saved.id, TEAM, destination);
  const reference = await configStore.putAgentScheduleReference({
    boundRoutineVersion: saved.authorityBindingVersion ?? saved.version, scheduleId: saved.id,
    agentId: 'agent_support', workspaceId: TEAM, channelId: AGENT_DM, destinationKind: 'direct_thread',
    destinationBindingDigest: digest, createdByMembershipId: 'membership_owner', runsAsMembershipId: 'membership_owner',
    authorityReceiptId: 'receipt_owner', requiredConnectionAccountIds: [], state: 'active',
  }, undefined, 'system');
  const routine = await store.activateDirectRoutine({
    routineId: saved.id, expectedVersion: saved.version, expectedReferenceRevision: reference.revision, destinationBindingDigest: digest,
  }, 'system');
  const occurrence = async (suffix: string, scheduledFor: number) => {
    const run = await store.createOccurrence({
      runId: `rrun_${suffix}`, idempotencyKey: `run:${suffix}`, routineId: routine.id, routineVersion: routine.version,
      scheduledFor, triggerSource: 'schedule', queuedAt: NOW, deadlineAt: NOW + 60_000,
    });
    const attempt = await store.startAdmissionAttempt({
      occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
    });
    return { run, attempt };
  };

  const away = await occurrence('away', NOW);
  const outcome = await executeRoutineOccurrence({ env: {}, store, occurrenceId: away.run.id, attempt: away.attempt.attempt }, {
    now: () => NOW + 1,
    usageRecordingEnabled: false,
    resolveAccess: (run, current) => resolveRoutineRuntimeAccess(run, current, undefined, accessDependencies(appPresence(removed), slack())),
  });
  assert.equal(outcome, 'completed');
  const skipped = await store.getRun(away.run.id);
  assert.equal(skipped?.status, 'skipped');
  assert.equal(skipped?.skipReason, 'agent_app_unavailable');
  const after = await store.getRoutine(routine.id);
  assert.equal(after?.state, 'active', 'the schedule stays on');
  assert.equal(after?.disabledReason, null);
  assert.equal(after?.pausedReason, null);

  const back = await occurrence('back', NOW + 3_600_000);
  const live = await resolveRoutineRuntimeAccess(
    (await store.getRun(back.run.id))!, after!, undefined, accessDependencies(appPresence(), slack()),
  );
  assert.deepEqual(live.speaker, { kind: 'own_bot', botUserId: AGENT_BOT });
});

test('without the Agent-app port a schedule never speaks as an Agent app', async () => {
  const fake = slack({ appChannels: [CHANNEL] });
  assert.equal((await access(channelRoutine, appPresence(), fake)).botUserId, CHICKPEA_BOT);
  assert.deepEqual(appCalls(fake), []);
});

test("without the Agent-app port a schedule in the Agent's own DM is skipped, never turned off", async () => {
  const fake = slack();
  await assert.rejects(access(directRoutine(AGENT_DM), appPresence(), fake), RoutineAgentAppUnavailableError);
  assert.deepEqual(appCalls(fake), []);
});

test('a DM schedule neither bot can open stays ineligible, app or not', async (t) => {
  withHost(t);
  const ineligible = (error: unknown) => error instanceof RoutineRuntimeError &&
    !(error instanceof RoutineAgentAppUnavailableError) && error.failureClass === 'channel_ineligible';
  const fake = slack();
  await assert.rejects(access(directRoutine('D_ELSEWHERE'), appPresence(), fake), ineligible);
  assert.deepEqual(appCalls(fake), [`${AGENT_BOT}:conversations.open`], "the app's DM with the person is another DM");
  await assert.rejects(access(directRoutine(AGENT_DM), GROUP, slack()), ineligible);
});

/**
 * A scheduled Channel routine in a file store, run by the real executor and
 * the real prompt against an Agent that answers with one message.
 */
async function storedChannelSchedule(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-schedule-speaker-'));
  const store = new SqliteRoutineStore(join(dir, 'state.db'), () => NOW);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await store.save({
    actorId: OWNER, actorClass: 'member', workspaceId: TEAM, channelId: CHANNEL,
    draft: {
      action: 'create', routineId: 'routine_channel',
      definition: {
        name: 'Standup', description: '', taskText: 'Summarize.', triggerKind: 'schedule', scheduleInput: '0 * * * *',
        scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 * * * *' }),
        timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1',
      },
      nextRunAt: NOW, projectedDailyStarts: 1, reservations: [{ windowStart: NOW, count: 1 }],
    },
    idempotencyKey: 'create:channel',
  }, 'system');
  let slot = 0;
  const reply = (text: string): AgentReply => ({
    submissionId: 'submission_test', uid: 'uid_test', text,
    data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message: text }] },
  });
  /** An Agent run that answers, or whose reader stops mid-run so the occurrence resumes and reattaches later. */
  const handle = (answer: Answer, dispatches: Dispatches): AgentInstanceHandle => ({
    id: 'routineagent_test',
    async dispatch(request) {
      dispatches.count += 1;
      dispatches.requests?.push(request as { message: DeliveredMessage; initialData: unknown });
      return { submissionId: 'submission_test', acceptedAt: new Date(NOW).toISOString(), uid: 'uid_test' };
    },
    async read() {
      if (answer === 'interrupted') throw new DOMException('reader stopped', 'AbortError');
      answer.whileRunning?.();
      return reply(answer.text);
    },
    async abort() {},
  });
  const start = async () => {
    slot += 1;
    const run = await store.createOccurrence({
      runId: `rrun_slot${slot}`, idempotencyKey: `run:slot${slot}`, routineId: 'routine_channel', routineVersion: 1,
      scheduledFor: NOW + slot * 3_600_000, triggerSource: 'schedule', queuedAt: NOW, deadlineAt: NOW + 60_000,
    });
    const attempt = await store.startAdmissionAttempt({
      occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
    });
    return { id: run.id, attempt: attempt.attempt };
  };
  const execute = (
    occurrence: { id: string; attempt: number },
    presence: AgentSlackPresence,
    slackFake: Slack,
    answer: Answer,
    dispatches: Dispatches = { count: 0 },
    /** The Agent's saved instructions, and the access hash an older Core stored at dispatch. */
    edit: { instructions?: string; dispatchedAccessHash?: string } = {},
  ) => executeRoutineOccurrence({ env: {}, store, occurrenceId: occurrence.id, attempt: occurrence.attempt }, {
    now: () => NOW + 1,
    usageRecordingEnabled: false,
    resolveCredential: async () => null,
    resolveAccess: async (run, current) => {
      const resolved = await resolveRoutineRuntimeAccess(
        run, current, undefined, accessDependencies(presence, slackFake, undefined, edit.instructions),
      );
      return edit.dispatchedAccessHash ? { ...resolved, accessHash: edit.dispatchedAccessHash } : resolved;
    },
    resolveModel: async () => ({ model: 'anthropic/claude-sonnet-4-6' }),
    codingWorkspaceConfigured: async () => false,
    preparePrompt: (run, routine, resolved, _env, client) => prepareRoutinePrompt(run, routine, resolved, undefined, client, {
      contextStore: { listSlackPublicContext: () => [], listRecentSlackPublicContext: () => [] },
      prepareMemory: async () => ({
        conversationKey: 'schedule', memoryEpoch: 1, selection: { entries: [] }, footerItems: [],
        visibilityBarrierAt: null, ownerBound: true, validateLease: async () => true, confirmInjection: async () => true,
      }),
    }),
    prepareMemoryLease: async () => async () => true,
    handle: handle(answer, dispatches),
  });
  return { store, start, execute };
}

/** What the Agent run does: answers (after something changes while it runs), or is interrupted. */
type Answer = { text: string; whileRunning?: () => void } | 'interrupted';

/** How many times the occurrence was dispatched to its Agent, and with what. */
interface Dispatches {
  count: number;
  requests?: Array<{ message: DeliveredMessage; initialData: unknown }>;
}

async function assertStillOn(store: SqliteRoutineStore) {
  const routine = await store.getRoutine('routine_channel');
  assert.equal(routine?.state, 'active', 'the schedule stays on');
  assert.equal(routine?.disabledReason, null);
  assert.equal(routine?.pausedReason, null);
  assert.equal(routine?.consecutiveFailures, 0);
}

const removedApp: AttachedAgentApp = {
  state: 'needs_attention', at: NOW, startedBy: OWNER, reason: 'app_removed', resume: 'icon_set',
  app: { appId: 'A0AGENT1', clientId: '1.client' },
};

/** The posts after the first, as [bot, text], each checked for the persona its token allows. */
function laterPosts(fake: Slack): Array<[string, unknown]> {
  const posts = fake.posts.slice(1);
  for (const post of posts) {
    if (post.bot === AGENT_BOT) assert.ok(!('username' in post.payload) && !('icon_url' in post.payload));
    else assert.equal(post.payload.username, 'Support', "Chickpea's bot posts under the Agent's name");
  }
  return posts.map((post) => [post.bot, post.payload.text]);
}

test("a Channel schedule keeps running when its Agent gets its own app, and posts as the app's bot once that bot is in the Channel", async (t) => {
  withHost(t);
  const appChannels: string[] = [];
  const fake = slack({ appChannels });
  const { store, start, execute } = await storedChannelSchedule(t);

  const first = await start();
  assert.equal(await execute(first, GROUP, fake, { text: 'First.' }), 'completed');
  assert.equal(fake.posts.at(-1)?.bot, CHICKPEA_BOT);

  // The Agent's app is live; the next run starts before its bot joins the Channel, and is still running when it does.
  const second = await start();
  const dispatches = { count: 0 };
  assert.equal(await execute(second, appPresence(), fake, 'interrupted', dispatches), 'resumable');
  appChannels.push(CHANNEL);
  assert.equal(await execute(second, appPresence(), fake, { text: 'Second.' }, dispatches), 'completed');
  assert.equal(dispatches.count, 1, 'the run reattaches rather than starting over');
  assert.equal((await store.getRun(second.id))?.status, 'succeeded');
  await assertStillOn(store);

  const third = await start();
  assert.equal(await execute(third, appPresence(), fake, { text: 'Third.' }), 'completed');
  await assertStillOn(store);
  assert.deepEqual(laterPosts(fake), [[AGENT_BOT, 'Second.'], [AGENT_BOT, 'Third.']]);
});

test("a run that reattaches once its Agent's own bot is in the Channel makes its Slack writes as that bot", async (t) => {
  withHost(t);
  const appChannels: string[] = [];
  const fake = slack({ appChannels });
  await withEnv({ TAG_DB_PATH: ':memory:', SLACK_STATE_DB_PATH: ':memory:' }, async () => {
    closeNodeStateStores();
    t.after(() => closeNodeStateStores());
    const { start, execute } = await storedChannelSchedule(t);
    const occurrence = await start();
    const dispatches: Dispatches = { count: 0, requests: [] };
    // The first attempt speaks as Chickpea's bot: the Agent's own bot is not in the Channel yet.
    assert.equal(await execute(occurrence, appPresence(), fake, 'interrupted', dispatches), 'resumable');
    const [dispatched] = dispatches.requests!;
    const principal = resolveSlackRunPrincipal(dispatched!.message, parseRoutineExecutionInitialData(dispatched!.initialData).runtimePlan);
    assert.equal(principal?.origin, 'schedule');
    assert.deepEqual(await runSpeaker(undefined, principal!), { kind: 'chickpea_as_agent' });
    // The Agent's bot joins; the reattached attempt speaks as it, and so does every Slack write the run makes after.
    appChannels.push(CHANNEL);
    assert.equal(await execute(occurrence, appPresence(), fake, 'interrupted', dispatches), 'resumable');
    assert.equal(dispatches.count, 1, 'the run reattaches rather than starting over');
    assert.deepEqual(await runSpeaker(undefined, principal!), { kind: 'own_bot', botUserId: AGENT_BOT });
  });
});

test("a Channel schedule keeps running when its Agent's app is removed, and posts as Chickpea under the Agent's name", async (t) => {
  withHost(t);
  const fake = slack({ appChannels: [CHANNEL] });
  const { store, start, execute } = await storedChannelSchedule(t);

  const first = await start();
  assert.equal(await execute(first, appPresence(), fake, { text: 'First.' }), 'completed');
  assert.equal(fake.posts.at(-1)?.bot, AGENT_BOT);

  // The next run starts as the app's bot, and is still running when the app is removed.
  const second = await start();
  const dispatches = { count: 0 };
  assert.equal(await execute(second, appPresence(), fake, 'interrupted', dispatches), 'resumable');
  assert.equal(await execute(second, appPresence(removedApp), fake, { text: 'Second.' }, dispatches), 'completed');
  assert.equal(dispatches.count, 1, 'the run reattaches rather than starting over');
  assert.equal((await store.getRun(second.id))?.status, 'succeeded');
  await assertStillOn(store);

  const third = await start();
  assert.equal(await execute(third, appPresence(removedApp), fake, { text: 'Third.' }), 'completed');
  await assertStillOn(store);
  assert.deepEqual(laterPosts(fake), [[CHICKPEA_BOT, 'Second.'], [CHICKPEA_BOT, 'Third.']]);
});

for (const [move, from, to] of [
  ['from its user group to its app', GROUP, appPresence()],
  ['from its app back to its user group', appPresence(), GROUP],
] as const) {
  test(`a run in flight while its Agent's handle moves ${move} finishes, posts, and its schedule stays on`, async (t) => {
    withHost(t);
    // The app's bot is not in the Channel, so it has posted nothing there.
    const fake = slack({ appChannels: [], history: HISTORY.filter((row) => row.user !== AGENT_BOT) });
    const { store, start, execute } = await storedChannelSchedule(t);
    const run = await start();
    const dispatches = { count: 0 };
    assert.equal(await execute(run, from, fake, 'interrupted', dispatches), 'resumable');
    assert.equal(await execute(run, to, fake, { text: 'Done.' }, dispatches), 'completed');
    assert.equal(dispatches.count, 1, 'the run reattaches rather than starting over');
    const settled = await store.getRun(run.id);
    assert.equal(settled?.status, 'succeeded', `the run finishes: ${settled?.publicError ?? ''}`);
    await assertStillOn(store);
    assert.deepEqual(fake.posts.map((post) => [post.bot, post.payload.text]), [[CHICKPEA_BOT, 'Done.']]);
  });
}

test("a run in flight while its Agent's instructions are edited still fails, and its schedule is turned off", async (t) => {
  withHost(t);
  const fake = slack({ appChannels: [] });
  const { store, start, execute } = await storedChannelSchedule(t);
  const run = await start();
  const dispatches = { count: 0 };
  assert.equal(await execute(run, GROUP, fake, 'interrupted', dispatches), 'resumable');
  assert.equal(
    await execute(run, GROUP, fake, { text: 'Done.' }, dispatches, { instructions: 'Help, and file a ticket.' }),
    'completed',
  );
  const failed = await store.getRun(run.id);
  assert.deepEqual(
    [failed?.status, failed?.failureClass, failed?.publicError],
    ['failed', 'access_denied', 'Channel access changed while the routine was running.'],
  );
  const routine = await store.getRoutine('routine_channel');
  assert.deepEqual([routine?.state, routine?.disabledReason], ['disabled', 'access_denied']);
  assert.equal(fake.posts.some((post) => post.payload.text === 'Done.'), false, 'the result never posts');
});

test('a run dispatched by Core before this change re-enters with nothing changed and still matches', async (t) => {
  withHost(t);
  const fake = slack({ appChannels: [] });
  const { store, start, execute } = await storedChannelSchedule(t);
  const run = await start();
  const dispatches = { count: 0 };
  // The access hash Core computed before this change for this Channel schedule of a user-group Agent.
  const dispatchedAccessHash = '0ba9bfa9cc874d09ed26ae9b10860af2aeb41d90e3851b29deeca852742a3955';
  assert.equal(await execute(run, GROUP, fake, 'interrupted', dispatches, { dispatchedAccessHash }), 'resumable');
  assert.equal((await store.getRun(run.id))?.resolvedAccessHash, dispatchedAccessHash);
  assert.equal(await execute(run, GROUP, fake, { text: 'Done.' }, dispatches), 'completed');
  const settled = await store.getRun(run.id);
  assert.equal(settled?.status, 'succeeded', `the run finishes: ${settled?.publicError ?? ''}`);
  await assertStillOn(store);
});

/** The Channel's history with the app's bot's earlier post carrying no app_id. */
const HISTORY_WITHOUT_APP_ID = HISTORY.map((row) => {
  if (row.user !== AGENT_BOT) return row;
  const { app_id: _appId, bot_profile: _profile, ...rest } = row;
  return rest;
});

test("the Agent app's bot's earlier post with no app_id reads the same to the Agent's own bot and to Chickpea's", async (t) => {
  withHost(t);
  const rendered = async (fake: Slack) => {
    const resolved = await access(channelRoutine, appPresence(), fake);
    const { prompt } = await prepareRoutinePrompt({ ...runOf(channelRoutine), scheduledFor: NOW }, channelRoutine, resolved, undefined, resolved.client, {
      contextStore: { listSlackPublicContext: () => [], listRecentSlackPublicContext: () => [] },
      prepareMemory: async () => ({
        conversationKey: 'schedule', memoryEpoch: 1, selection: { entries: [] }, footerItems: [],
        visibilityBarrierAt: null, ownerBound: true, validateLease: async () => true, confirmInjection: async () => true,
      }),
    });
    return { speaker: resolved.speaker, line: prompt.split('\n').find((line) => line.includes('Earlier standup post.')) };
  };
  const own = await rendered(slack({ appChannels: [CHANNEL], history: HISTORY_WITHOUT_APP_ID }));
  const chickpea = await rendered(slack({ appChannels: [], history: HISTORY_WITHOUT_APP_ID }));
  assert.deepEqual(own.speaker, { kind: 'own_bot', botUserId: AGENT_BOT });
  assert.equal(chickpea.speaker, undefined);
  assert.match(own.line ?? '', /role=agent/);
  assert.equal(chickpea.line, own.line);
});

test("a run that crosses its Agent's app bot joining the Channel is not turned off by that bot's earlier post with no app_id", async (t) => {
  withHost(t);
  const appChannels: string[] = [];
  const fake = slack({ appChannels, history: HISTORY_WITHOUT_APP_ID });
  const { store, start, execute } = await storedChannelSchedule(t);

  const run = await start();
  const dispatches = { count: 0 };
  assert.equal(await execute(run, appPresence(), fake, 'interrupted', dispatches), 'resumable');
  appChannels.push(CHANNEL);
  assert.equal(await execute(run, appPresence(), fake, { text: 'Joined.' }, dispatches), 'completed');
  assert.equal(dispatches.count, 1, 'the run reattaches rather than starting over');
  assert.equal((await store.getRun(run.id))?.status, 'succeeded');
  await assertStillOn(store);
  assert.deepEqual(fake.posts.map((post) => [post.bot, post.payload.text]), [[AGENT_BOT, 'Joined.']]);
});

test("a schedule in the Agent's own DM skips when Slack does not say whether the DM is the app's", async (t) => {
  withHost(t);
  await assert.rejects(
    access(directRoutine(AGENT_DM), appPresence(), slack({ appUnanswered: true })),
    RoutineAgentAppUnavailableError,
  );
});

test("a schedule in the Agent's own DM reads the Agent's Channels through Chickpea's bot as well as the app's", async (t) => {
  withHost(t);
  // The Agent is placed in a Channel Chickpea's bot is in and its own bot is not.
  const grants = authorityFor(channelRoutine, appPresence()).agentGrants;
  const resolved = await access(directRoutine(AGENT_DM), appPresence(), slack({ appChannels: [] }), grants);
  assert.deepEqual(resolved.speaker, { kind: 'own_bot', botUserId: AGENT_BOT });
});

test("a Channel only the Agent's bot is in is not turned off when the app's side does not answer once", async (t) => {
  withHost(t);
  const rateLimitedFailure = (error: unknown) => error instanceof RoutineRuntimeError &&
    error.failureClass === 'slack_rate_limited';
  // Chickpea's bot is not in the Channel; the Agent's bot is.
  await assert.rejects(
    access(channelRoutine, appPresence(), slack({ chickpeaChannels: [], appChannels: [CHANNEL], appContextUnanswered: 1 })),
    rateLimitedFailure,
    "the app's context could not be built",
  );
  await assert.rejects(
    access(channelRoutine, appPresence(), slack({ chickpeaChannels: [], appChannels: [CHANNEL], appInfoUnanswered: 1 })),
    rateLimitedFailure,
    "Slack did not answer the app's token",
  );
  const ineligible = (error: unknown) => error instanceof RoutineRuntimeError && error.failureClass === 'channel_ineligible';
  await assert.rejects(
    access(channelRoutine, appPresence(), slack({ chickpeaChannels: [], appChannels: [] })),
    ineligible,
    "Slack said the app's bot is not in it either",
  );
  await assert.rejects(
    access(channelRoutine, appPresence(), slack({ chickpeaChannels: [], appChannels: [CHANNEL], appResolves: false })),
    ineligible,
    "the app is not live, so only Chickpea's bot could post",
  );
});

test("a run whose app token Slack does not answer once waits for the next heartbeat, then posts, without turning off a Channel only the Agent's bot is in", async (t) => {
  withHost(t);
  const fake = slack({ chickpeaChannels: [], appChannels: [CHANNEL], appInfoUnanswered: 1 });
  const { store, start, execute } = await storedChannelSchedule(t);
  const first = await start();
  assert.equal(await execute(first, appPresence(), fake, { text: 'First.' }), 'resumable');
  assert.equal((await store.getRun(first.id))?.status, 'admitting', 'nothing failed');
  const routine = await store.getRoutine('routine_channel');
  assert.equal(routine?.state, 'active', 'the schedule stays on');
  assert.equal(routine?.disabledReason, null);
  assert.equal(routine?.consecutiveFailures, 0, 'an outage never counts toward a pause');
  assert.equal(fake.posts.length, 0, 'nothing posts');

  assert.equal(await execute(first, appPresence(), fake, { text: 'First.' }), 'completed');
  assert.equal((await store.getRun(first.id))?.status, 'succeeded');
  assert.deepEqual(fake.posts.map((post) => [post.bot, post.payload.text]), [[AGENT_BOT, 'First.']]);
});

test("a result the Agent's bot can no longer post, because it left the Channel mid-run, posts as Chickpea under the Agent's name", async (t) => {
  withHost(t);
  const appChannels = [CHANNEL];
  const fake = slack({ appChannels });
  const { store, start, execute } = await storedChannelSchedule(t);
  const run = await start();
  const leave = () => appChannels.splice(0);
  assert.equal(await execute(run, appPresence(), fake, { text: 'Done.', whileRunning: leave }), 'completed');
  assert.equal((await store.getRun(run.id))?.status, 'succeeded');
  await assertStillOn(store);
  assert.deepEqual(
    fake.calls.filter((call) => call.endsWith('chat.postMessage')),
    [`${CHICKPEA_BOT}:chat.postMessage`],
    "the post speaks as live access checked just before it, so the departed bot is never tried",
  );
  assert.deepEqual(fake.posts.map((post) => [post.bot, post.payload.text, post.payload.username]), [[CHICKPEA_BOT, 'Done.', 'Support']]);
});

test("a one-time schedule in the Agent's own DM waits for its app until its deadline rather than being used up", async (t) => {
  withHost(t);
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-agent-dm-once-'));
  const path = join(dir, 'state.db');
  const store = new SqliteRoutineStore(path, () => NOW);
  const configStore = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  t.after(() => {
    configStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const destination = directDestination(AGENT_DM);
  await configStore.createAgent(agent(appPresence(removedApp)));
  const saved = await store.save({
    actorId: OWNER, actorClass: 'member', workspaceId: TEAM, channelId: AGENT_DM, destination,
    draft: {
      action: 'create', routineId: 'routine_agent_dm_once',
      definition: {
        name: 'Reminder', description: '', taskText: 'Remind me.', triggerKind: 'once', scheduleInput: '2026-07-27T11:00',
        scheduleJson: JSON.stringify({ version: 1, kind: 'once', localDateTime: '2026-07-27T11:00', at: NOW }),
        timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_direct_member_v1',
      },
      nextRunAt: NOW, projectedDailyStarts: 0, reservations: [{ windowStart: NOW, count: 1 }],
    },
    idempotencyKey: 'create:agent-dm-once', sourceVisibility: 'private',
  }, 'system');
  const digest = routineDestinationBindingDigest(saved.id, TEAM, destination);
  const reference = await configStore.putAgentScheduleReference({
    boundRoutineVersion: saved.authorityBindingVersion ?? saved.version, scheduleId: saved.id,
    agentId: 'agent_support', workspaceId: TEAM, channelId: AGENT_DM, destinationKind: 'direct_thread',
    destinationBindingDigest: digest, createdByMembershipId: 'membership_owner', runsAsMembershipId: 'membership_owner',
    authorityReceiptId: 'receipt_owner', requiredConnectionAccountIds: [], state: 'active',
  }, undefined, 'system');
  const routine = await store.activateDirectRoutine({
    routineId: saved.id, expectedVersion: saved.version, expectedReferenceRevision: reference.revision, destinationBindingDigest: digest,
  }, 'system');
  const run = await store.createOccurrence({
    runId: 'rrun_once', idempotencyKey: 'run:once', routineId: routine.id, routineVersion: routine.version,
    scheduledFor: NOW, triggerSource: 'once', queuedAt: NOW, deadlineAt: NOW + 60_000,
  });
  const attempt = await store.startAdmissionAttempt({
    occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
  });
  const execute = (at: number) => executeRoutineOccurrence({ env: {}, store, occurrenceId: run.id, attempt: attempt.attempt }, {
    now: () => at,
    usageRecordingEnabled: false,
    resolveAccess: (current, saved) => resolveRoutineRuntimeAccess(current, saved, undefined, accessDependencies(appPresence(removedApp), slack())),
  });

  assert.equal(await execute(NOW + 1), 'resumable', 'the app is away: the reminder waits for the next heartbeat');
  assert.equal((await store.getRun(run.id))?.status, 'admitting');
  assert.equal((await store.getRoutine(routine.id))?.state, 'active');

  assert.equal(await execute(NOW + 60_001), 'completed', 'past its deadline it is skipped as before');
  assert.equal((await store.getRun(run.id))?.skipReason, 'agent_app_unavailable');
});

/** The prompt line a schedule run renders for the Agent app's bot's earlier post. */
async function earlierAppPostLine(presence: AgentSlackPresence, fake: Slack): Promise<string | undefined> {
  const resolved = await access(channelRoutine, presence, fake);
  const { prompt } = await prepareRoutinePrompt({ ...runOf(channelRoutine), scheduledFor: NOW }, channelRoutine, resolved, undefined, resolved.client, {
    contextStore: { listSlackPublicContext: () => [], listRecentSlackPublicContext: () => [] },
    prepareMemory: async () => ({
      conversationKey: 'schedule', memoryEpoch: 1, selection: { entries: [] }, footerItems: [],
      visibilityBarrierAt: null, ownerBound: true, validateLease: async () => true, confirmInjection: async () => true,
    }),
  });
  return prompt.split('\n').find((line) => line.includes('Earlier standup post.'));
}

test("after its app is removed and its user group holds the handle again, a schedule reads the app's bot's earlier posts as the Agent's own", async (t) => {
  withHost(t);
  const line = await earlierAppPostLine({ ...GROUP, app: removedApp }, slack());
  assert.match(line ?? '', /role=agent/);
});

test("while a removed app is still being uninstalled beside its user group, a schedule reads that bot's earlier posts as the Agent's own, app_id or not", async (t) => {
  withHost(t);
  const uninstalling: AttachedAgentApp = {
    state: 'uninstalling', at: NOW, startedBy: OWNER, app: { appId: 'A0AGENT1', clientId: '1.client' },
    botUserId: AGENT_BOT, next: 'delete',
  };
  const line = await earlierAppPostLine({ ...GROUP, app: uninstalling }, slack({ history: HISTORY_WITHOUT_APP_ID }));
  assert.match(line ?? '', /role=agent/);
});

test("an Agent with no app reads another app's bot's posts as an app's, and one with a live app reads its bot's as its own, as before", async (t) => {
  withHost(t);
  assert.match(await earlierAppPostLine(GROUP, slack()) ?? '', /role=app/);
  assert.match(await earlierAppPostLine(appPresence(), slack()) ?? '', /role=agent/);
  assert.match(await earlierAppPostLine(appPresence(), slack({ history: HISTORY_WITHOUT_APP_ID })) ?? '', /role=agent/);
});
