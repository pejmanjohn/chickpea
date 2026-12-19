import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';

import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import type { CustomAgentConfig } from '../src/config/types.ts';
import {
  agentAvatarUrl,
  generatedAgentAvatarPng,
  readAgentAvatarAsset,
  uploadAgentAvatar,
} from '../src/slack/agent-presence/avatar-assets.ts';
import {
  AgentPresenceError,
  agentPresenceRecovery,
  classifyAgentPresenceError,
} from '../src/slack/agent-presence/errors.ts';
import {
  agentUserGroupName,
  alternativeAgentHandles,
  normalizeAgentHandle,
} from '../src/slack/agent-presence/handles.ts';
import { agentPresenceAnnouncements } from '../src/slack/agent-presence/announcements.ts';
import { type AgentAppPresenceHooks, AgentPresenceReconciler } from '../src/slack/agent-presence/reconciler.ts';
import { resolveAgentRoute } from '../src/slack/agent-routing.ts';
import { turnRequiresOwnedThread } from '../src/channels/slack.ts';
import {
  SlackTransportError,
  type SlackTransport,
  type SlackUserGroup,
} from '../src/slack/transport/types.ts';

const NOW = 1_800_000_000_000;
// Slack refuses a user group description over 140 characters with description_too_long
// (measured on a QA workspace, 2026-11-06; Slack's method docs give no number).
const SLACK_USER_GROUP_DESCRIPTION_LIMIT = 140;

test('Agent handles normalize predictably and suggest collision-free alternatives', () => {
  assert.equal(normalizeAgentHandle('  Support & Success!  '), 'support-success');
  assert.equal(normalizeAgentHandle('!!!'), 'agent');
  assert.deepEqual(
    alternativeAgentHandles('support', new Set(['support', 'support-2', 'support-4'])),
    ['support-team', 'support-3', 'support-5'],
  );
  assert.deepEqual(
    alternativeAgentHandles('support', new Set(['support', 'support-team'])),
    ['support-2', 'support-3', 'support-4'],
  );
  assert.deepEqual(
    alternativeAgentHandles('sales-team', new Set(['sales-team'])),
    ['sales-team-2', 'sales-team-3', 'sales-team-4'],
  );
  const long = 'a'.repeat(80);
  assert.ok(alternativeAgentHandles(long, new Set([long])).every((handle) => handle.length <= 80));
});

test('an Agent\'s user group takes its name unless another group already has it', () => {
  const group = (id: string, name: string, disabled = false): SlackUserGroup =>
    ({ id, name, handle: id.toLowerCase(), disabled });
  const help = group('S_HELP', 'Support');

  assert.equal(agentUserGroupName('Support', [group('S_OPS', 'Ops')]), 'Support');
  assert.equal(agentUserGroupName('Support', [help]), 'Support Agent');
  assert.equal(agentUserGroupName('Support', [group('S_HELP', '  support ')]), 'Support Agent',
    'names compare without case or surrounding spaces');
  assert.equal(agentUserGroupName('Support', [group('S_HELP', 'Support', true)]), 'Support Agent',
    'a deactivated group\'s name is avoided too');
  assert.equal(agentUserGroupName('Support', [group('S1', 'Support')], 'S1'), 'Support',
    'the Agent\'s own group never blocks its name');
  assert.equal(agentUserGroupName('Support', [help, group('S1', 'Support Agent')], 'S1'), 'Support Agent');
  assert.equal(
    agentUserGroupName('Support', [help, group('S_A', 'Support Agent'), group('S_2', 'Support 2')]),
    'Support 3',
  );
  assert.equal(agentUserGroupName('Sales Agent', [group('S_SALES', 'Sales Agent')]), 'Sales Agent 2');
});

test('Slack create-time handle collisions retain safe alternative suggestions', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  transport.createError = new SlackTransportError(
    'usergroups.create',
    'handle_already_exists',
  );
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    await assert.rejects(
      () => new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW }).publish({
        workspaceId: 'TACME',
        agentId: 'agent_support',
        channelId: 'C_SUPPORT',
        actorMembershipId: 'membership_ada',
        actorSlackUserId: 'UADA',
      }),
      (error: unknown) => error instanceof AgentPresenceError &&
        error.code === 'handle_collision' && error.suggestions[0] === 'support-team' &&
        error.message === 'That Slack handle is already in use.',
    );
  } finally {
    config.close();
  }
});

test('a handle collision keeps its suggestions only until the next outcome', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  transport.createError = new SlackTransportError('usergroups.create', 'handle_already_exists');
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    const publish = () => reconciler.publish({
      workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
    });
    const presence = async () => (await config.getAgent('agent_support')).slackPresence;

    await assert.rejects(publish, { code: 'handle_collision' });
    assert.deepEqual((await presence())?.handleSuggestions, ['support-team', 'support-2', 'support-3']);

    transport.actorIsMember = false;
    await assert.rejects(publish, { code: 'channel_membership_required' });
    assert.equal((await presence())?.errorCode, 'channel_membership_required');
    assert.equal(Object.hasOwn((await presence()) ?? {}, 'handleSuggestions'), false,
      'another failure must not keep the earlier collision suggestions');

    transport.actorIsMember = true;
    await assert.rejects(publish, { code: 'handle_collision' });
    assert.equal((await presence())?.handleSuggestions?.[0], 'support-team');

    transport.createError = undefined;
    await publish();
    const published = await presence();
    assert.equal(published?.health, 'healthy');
    assert.equal(Object.hasOwn(published ?? {}, 'handleSuggestions'), false,
      'a successful publish clears the collision suggestions');
  } finally {
    config.close();
  }
});

test('renaming a published Agent to a handle Slack already uses offers suggested handles', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    await reconciler.reconcile('agent_support');
    transport.groups.push(
      { id: 'S_OPS', name: 'Ops', handle: 'ops', disabled: false },
      { id: 'S_OPS_2', name: 'Ops two', handle: 'ops-2', disabled: false },
    );
    const published = await config.getAgent('agent_support');
    await config.updateAgent(published.id, {
      slackPresence: { ...published.slackPresence!, requestedHandle: 'ops', normalizedHandle: 'ops' },
    }, published.revision, 'system');

    await assert.rejects(
      () => reconciler.retry('agent_support'),
      (error: unknown) => error instanceof AgentPresenceError &&
        error.code === 'handle_collision' &&
        error.slackCode === 'handle_already_exists' &&
        error.message === 'That Slack handle is already in use.' &&
        error.suggestions.join() === 'ops-team,ops-3,ops-4',
    );
    const presence = (await config.getAgent('agent_support')).slackPresence;
    assert.equal(presence?.errorCode, 'handle_collision');
    assert.deepEqual(presence?.handleSuggestions, ['ops-team', 'ops-3', 'ops-4']);
    assert.equal(transport.groups[0]?.handle, 'support', 'the refused rename keeps the published handle');
  } finally {
    config.close();
  }
});

/** An Agent whose handle its own Slack app's bot holds; Slack keeps no group for it. */
async function appAgentHolding(config: SqliteConfigStore, id: string, handle: string): Promise<CustomAgentConfig> {
  const created = await config.createAgent(agent(id, 'Helpdesk', handle));
  return config.updateAgent(id, {
    slackPresence: {
      kind: 'agent_app', requestedHandle: handle, normalizedHandle: handle, desiredState: 'active', health: 'healthy',
      avatar: created.slackPresence!.avatar,
      app: {
        state: 'active', at: NOW, app: { appId: 'A_HELPDESK', clientId: '1.client' }, icon: 'agent_avatar',
        botUserId: 'U_HELPDESK_BOT', installedAt: NOW, installedBy: 'UADA',
      },
    },
  }, created.revision, 'system');
}

test("a handle another Agent's own app holds is taken: publishing asks Slack for nothing and offers handles no Slack group or Agent has, until that Agent is archived", async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    const holder = await appAgentHolding(config, 'agent_helpdesk', 'support');
    await config.createAgent(agent('agent_support_two', 'Support two', 'support-2'));
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    transport.groups.push({ id: 'S_TEAM', name: 'Support team', handle: 'support-team', disabled: false });
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });

    await assert.rejects(
      () => reconciler.retry('agent_support'),
      (error: unknown) => error instanceof AgentPresenceError && error.code === 'handle_collision' &&
        error.suggestions.join() === 'support-3,support-4,support-5',
    );
    assert.equal(transport.createCalls, 0, 'Slack is asked for nothing');
    assert.deepEqual((await config.getAgent('agent_support')).slackPresence?.handleSuggestions, ['support-3', 'support-4', 'support-5'],
      'no Slack group\'s handle, and no other Agent\'s');

    await config.updateAgent(holder.id, { lifecycle: 'archived' }, holder.revision, 'system');
    const published = await reconciler.retry('agent_support');
    assert.deepEqual(
      { handle: published.slackPresence?.normalizedHandle, health: published.slackPresence?.health },
      { handle: 'support', health: 'healthy' },
      'an archived Agent holds no handle',
    );
  } finally {
    config.close();
  }
});

test("retrying a published Agent onto a handle another Agent holds in Slack is refused before Slack, whichever kind holds it; one only stored is taken", async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await appAgentHolding(config, 'agent_helpdesk', 'helpdesk');
    await config.createAgent(agent('agent_billing', 'Billing', 'billing'));
    await config.createAgent(agent('agent_drafts', 'Drafts', 'drafts'));
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    await reconciler.reconcile('agent_billing');
    await reconciler.reconcile('agent_support');
    // Neither handle is a Slack group Support's retry would meet: only Chickpea's own rule can refuse them.
    transport.groups = transport.groups.filter((group) => group.handle !== 'billing');
    for (const taken of ['helpdesk', 'billing']) {
      const published = await config.getAgent('agent_support');
      await config.updateAgent(published.id, {
        slackPresence: { ...published.slackPresence!, requestedHandle: taken, normalizedHandle: taken },
      }, published.revision, 'system');
      await assert.rejects(() => reconciler.retry('agent_support'), { code: 'handle_collision' });
      assert.equal(transport.updateCalls, 0, `@${taken}: Slack is asked for nothing`);
      assert.equal(transport.groups.find((group) => group.id === published.slackPresence?.userGroupId)?.handle, 'support');
    }

    // Drafts stores @drafts but was never in Slack, so it holds nothing there.
    const published = await config.getAgent('agent_support');
    await config.updateAgent(published.id, {
      slackPresence: { ...published.slackPresence!, requestedHandle: 'drafts', normalizedHandle: 'drafts' },
    }, published.revision, 'system');
    await reconciler.retry('agent_support');
    assert.equal(transport.updateCalls, 1, 'Slack is asked');
    assert.equal(transport.groups.find((group) => group.id === published.slackPresence?.userGroupId)?.handle, 'drafts');
  } finally {
    config.close();
  }
});

test('Slack name and handle collisions each name their own fix', () => {
  const qa = agent('agent_qa', 'QA fixtures', 'qa-fixtures');

  const name = classifyAgentPresenceError(
    new SlackTransportError('usergroups.create', 'name_already_exists'),
  );
  assert.equal(name.code, 'name_collision');
  assert.equal(name.slackCode, 'name_already_exists');
  assert.equal(name.message, 'A Slack user group already has this Agent’s name. Retry picks a free name for its Slack group.');
  assert.deepEqual(agentPresenceRecovery(name, qa), {
    title: 'A Slack user group is already named “QA fixtures”',
    explanation: 'Press Retry and Chickpea will pick a free name for its Slack group.',
    steps: [],
    actionLabel: 'Retry',
  });

  const handle = classifyAgentPresenceError(
    new SlackTransportError('usergroups.create', 'handle_already_exists'),
  );
  assert.equal(handle.code, 'handle_collision');
  assert.equal(handle.slackCode, 'handle_already_exists');
  assert.equal(handle.message, 'That Slack handle is already in use.');
  const explanation = 'Slack handles are shared across the whole workspace, so a person or a ' +
    'Slack user group already uses this one. The Agent is saved.';
  assert.deepEqual(agentPresenceRecovery(handle, qa), {
    title: '@qa-fixtures is already in use',
    explanation,
    steps: ['Type another handle and save.'],
    actionLabel: 'Retry',
  });
  const saved = {
    ...qa,
    slackPresence: { ...qa.slackPresence!, handleSuggestions: ['qa-fixtures-team'] },
  };
  assert.deepEqual(agentPresenceRecovery(handle, saved), {
    title: '@qa-fixtures is already in use',
    explanation,
    steps: ['Choose a suggested handle below, or type another one and save.'],
    actionLabel: 'Retry',
    suggestions: ['qa-fixtures-team'],
  });
  assert.deepEqual(
    agentPresenceRecovery(
      new AgentPresenceError('handle_collision', 'taken', { suggestions: ['qa-fixtures-2'] }),
      saved,
    ).suggestions,
    ['qa-fixtures-2'],
    'suggestions on the error are newer than the saved ones',
  );
});

test('publishing verifies actor membership, joins a public Channel, and creates one alias', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support Triage', 'support'));
    const result = await new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW }).publish({
      workspaceId: 'TACME',
      agentId: 'agent_support',
      channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada',
      actorSlackUserId: 'UADA',
    });

    assert.equal(transport.joinCalls, 1);
    assert.equal(transport.createCalls, 1);
    assert.equal(result.grant.status, 'active');
    assert.equal(result.grant.createdByMembershipId, 'membership_ada');
    assert.equal(result.agent.slackPresence?.health, 'healthy');
    assert.equal(result.agent.slackPresence?.userGroupId, 'S1');
    assert.equal(result.agent.slackPresence?.observedAt, NOW);
    assert.deepEqual(await config.getChannel('TACME', 'C_SUPPORT'), {
      workspaceId: 'TACME',
      channelId: 'C_SUPPORT',
      revision: 1,
      label: 'support',
      lifecycle: 'active',
    });
  } finally {
    config.close();
  }
});

test('publishing into a renamed Channel refreshes its stored Channel and grant labels', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support Triage', 'support'));
    await config.createAgent(agent('agent_billing', 'Billing', 'billing'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    await reconciler.publish({
      workspaceId: 'TACME',
      agentId: 'agent_support',
      channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada',
      actorSlackUserId: 'UADA',
    });
    transport.channel = { ...transport.channel, name: 'support-renamed', member: true };
    await reconciler.publish({
      workspaceId: 'TACME',
      agentId: 'agent_billing',
      channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada',
      actorSlackUserId: 'UADA',
    });

    const channel = await config.getChannel('TACME', 'C_SUPPORT');
    assert.equal(channel?.label, 'support-renamed');
    assert.equal(channel?.revision, 1, 'a label refresh is not a Channel behavior change');
    assert.deepEqual(
      (await config.listAgentChannelGrants('TACME', 'C_SUPPORT'))
        .map(({ agentId, channelLabel }) => [agentId, channelLabel]),
      [['agent_billing', 'support-renamed'], ['agent_support', 'support-renamed']],
    );
  } finally {
    config.close();
  }
});

test('publishing a draft that is on activates it before enabling its Channel grant', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent({
      ...agent('agent_support', 'Support Triage', 'support'),
      lifecycle: 'draft',
    });

    const result = await new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW }).publish({
      workspaceId: 'TACME',
      agentId: 'agent_support',
      channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada',
      actorSlackUserId: 'UADA',
    });

    assert.equal(result.agent.enabled, true);
    assert.equal(result.agent.lifecycle, 'active');
    assert.equal(result.grant.status, 'active');
    assert.equal(transport.createCalls, 1);
  } finally {
    config.close();
  }
});

function isAgentOff(name: string) {
  return (error: unknown) => error instanceof AgentPresenceError && error.code === 'agent_off' &&
    error.message === `${name} is off. Turn it on first, then add it to the Channel.`;
}

test('reconciling or retrying an Agent a person turned off updates Slack and leaves it off', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    const published = await reconciler.reconcile('agent_support');
    assert.equal(published.enabled, true);
    const off = await config.updateAgent(published.id, { enabled: false }, published.revision, 'system');
    await config.updateAgent(off.id, { description: 'Triages support questions' }, off.revision, 'system');

    const reconciled = await reconciler.reconcile('agent_support');
    assert.deepEqual(
      [reconciled.enabled, reconciled.lifecycle, reconciled.slackPresence?.health],
      [false, 'active', 'healthy'],
    );
    assert.equal(transport.groups[0]?.description, 'Triages support questions');
    assert.equal((await reconciler.retry('agent_support')).enabled, false);
  } finally {
    config.close();
  }
});

test('adding an off Agent to a Channel is refused before any Slack work, and works once it is turned on', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent({ ...agent('agent_support', 'Support', 'support'), enabled: false });
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    const lookupChannel = transport.lookupChannel.bind(transport);
    let channelLookups = 0;
    transport.lookupChannel = async () => {
      channelLookups += 1;
      return lookupChannel();
    };
    const before = await config.getAgent('agent_support');

    await assert.rejects(reconciler.publish(PUBLISH_SUPPORT), isAgentOff('Support'));
    assert.deepEqual(await config.getAgent('agent_support'), before, 'nothing about the Agent changed');
    assert.deepEqual(await config.listAgentChannelGrants(), []);
    assert.equal(await config.getChannel('TACME', 'C_SUPPORT'), undefined);
    assert.deepEqual([channelLookups, transport.joinCalls, transport.createCalls], [0, 0, 0]);

    await config.updateAgent(before.id, { enabled: true }, before.revision, 'system');
    const { agent: joined, grant } = await reconciler.publish(PUBLISH_SUPPORT);
    assert.deepEqual([joined.enabled, grant.status, transport.createCalls], [true, 'active', 1]);
  } finally {
    config.close();
  }
});

test('an Agent turned off while Slack catches up stays off, and its Channel add waits', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    transport.onCreate = async () => {
      const current = await config.getAgent('agent_support');
      await config.updateAgent(current.id, { enabled: false }, current.revision, 'system');
    };

    await assert.rejects(
      new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW }).publish(PUBLISH_SUPPORT),
      isAgentOff('Support'),
    );
    const after = await config.getAgent('agent_support');
    assert.deepEqual([after.enabled, after.slackPresence?.health], [false, 'healthy']);
    assert.deepEqual((await config.listAgentChannelGrants()).map(({ status }) => status), ['pending']);
  } finally {
    config.close();
  }
});

test('publication fails closed when the actor is not a member or Chickpea needs a private invite', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const notMember = new FakeSlackTransport();
    notMember.actorIsMember = false;
    await assert.rejects(
      () => new AgentPresenceReconciler({ config, transport: notMember, announce: null }).publish({
        workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_PRIVATE',
        actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
      }),
      (error: unknown) => error instanceof AgentPresenceError &&
        error.code === 'channel_membership_required',
    );
    assert.equal((await config.listAgentChannelGrants()).length, 0);

    const privateChannel = new FakeSlackTransport();
    privateChannel.channel.private = true;
    privateChannel.channel.member = false;
    await assert.rejects(
      () => new AgentPresenceReconciler({ config, transport: privateChannel, announce: null }).publish({
        workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_PRIVATE',
        actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
      }),
      (error: unknown) => error instanceof AgentPresenceError &&
        error.code === 'private_channel_invite_required',
    );
    assert.equal((await config.listAgentChannelGrants())[0]?.status, 'pending');
    assert.equal((await config.getAgent('agent_support')).slackPresence?.health, 'needs_attention');
  } finally {
    config.close();
  }
});

test('a failed republish never downgrades an existing active Channel grant', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({
      workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
    });
    transport.channel.private = true;
    transport.channel.member = false;
    await assert.rejects(
      reconciler.publish({
        workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
        actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
      }),
      (error: unknown) => error instanceof AgentPresenceError &&
        error.code === 'private_channel_invite_required',
    );
    assert.equal((await config.listAgentChannelGrants())[0]?.status, 'active');
  } finally {
    config.close();
  }
});

test('Slack policy denial saves needs-attention state with the exact role recovery path', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  transport.createError = new SlackTransportError('usergroups.create', 'permission_denied');
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    await assert.rejects(
      () => new AgentPresenceReconciler({ config, transport, announce: null }).publish({
        workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
        actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
      }),
      (error: unknown) => error instanceof AgentPresenceError &&
        error.code === 'user_group_policy_denied',
    );
    const saved = await config.getAgent('agent_support');
    assert.equal(saved.lifecycle, 'needs_attention');
    assert.equal(saved.slackPresence?.errorCode, 'user_group_policy_denied');
    const recovery = agentPresenceRecovery(
      new AgentPresenceError('user_group_policy_denied', 'denied'),
      agent('agent_support', 'Support', 'support'),
    );
    assert.match(recovery.explanation, /Reconnecting Slack will not change/);
    assert.deepEqual(recovery.steps, [
      'Ask a Slack Workspace Owner or Admin to open Roles & permissions → Account types at slack.com/admin.',
      'Next to “Create and edit user groups,” choose … → Edit permission.',
      'Add Members, then Save.',
      'Come back here and select Retry.',
    ]);
  } finally {
    config.close();
  }
});

test('revoked or displaced shared-app authority gives reconnect, not generic Retry advice', () => {
  for (const slackCode of ['binding_reconnect_required', 'binding_mismatch']) {
    const classified = classifyAgentPresenceError(
      new SlackTransportError('usergroups.update', slackCode),
    );
    assert.equal(classified.code, 'slack_reconnect_required');
    const recovery = agentPresenceRecovery(classified, agent('agent_support', 'Support', 'support'));
    assert.equal(recovery.actionLabel, 'Reconnect Slack');
    assert.equal(recovery.actionKind, 'reconnect');
    assert.match(recovery.explanation, /current Slack Owner or Admin/);
    assert.match(recovery.note ?? '', /encrypted Slack authorization/);
  }
});

test('retry adopts an exact group after an ambiguous create and never creates a duplicate', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  transport.ambiguousCreate = true;
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    await assert.rejects(
      () => reconciler.publish({
        workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
        actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
      }),
      (error: unknown) => error instanceof AgentPresenceError &&
        error.code === 'user_group_create_ambiguous',
    );
    assert.equal(transport.groups.length, 1);
    assert.equal((await config.getAgent('agent_support')).slackPresence?.errorCode,
      'user_group_create_ambiguous');

    transport.ambiguousCreate = false;
    const recovered = await reconciler.reconcile('agent_support');
    assert.equal(recovered.slackPresence?.userGroupId, 'S1');
    assert.equal(recovered.slackPresence?.health, 'healthy');
    assert.equal(transport.createCalls, 1);
    assert.equal(transport.groups.length, 1);
  } finally {
    config.close();
  }
});

test('retry never adopts a foreign same-handle group after an ambiguous create', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  transport.ambiguousCreate = true;
  transport.ambiguousCreatePersistsGroup = false;
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    await assert.rejects(
      () => reconciler.publish({
        workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
        actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
      }),
      (error: unknown) => error instanceof AgentPresenceError &&
        error.code === 'user_group_create_ambiguous',
    );
    transport.groups.push({
      id: 'S_FOREIGN',
      name: 'Somebody else',
      handle: 'support',
      description: 'Not Chickpea\'s group',
      disabled: false,
      updatedAt: Math.floor(NOW / 1_000) + 1,
    });
    transport.ambiguousCreate = false;

    await assert.rejects(
      () => reconciler.reconcile('agent_support'),
      (error: unknown) => error instanceof AgentPresenceError &&
        error.code === 'user_group_create_ambiguous',
    );
    assert.equal((await config.getAgent('agent_support')).slackPresence?.userGroupId, undefined);
    assert.equal(transport.createCalls, 1);
  } finally {
    config.close();
  }
});

test('a handle edit racing Slack creation converges on one updated user group', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    transport.onCreate = async () => {
      const current = await config.getAgent('agent_support');
      await config.updateAgent(current.id, {
        name: 'Support Pro',
        slackPresence: {
          ...current.slackPresence!,
          requestedHandle: 'support-pro',
          normalizedHandle: 'support-pro',
        },
      }, current.revision, 'system');
    };
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    const reconciled = await reconciler.reconcile('agent_support');

    assert.equal(reconciled.name, 'Support Pro');
    assert.equal(reconciled.slackPresence?.normalizedHandle, 'support-pro');
    assert.equal(reconciled.slackPresence?.userGroupId, 'S1');
    assert.equal(transport.groups.length, 1);
    assert.equal(transport.groups[0]?.handle, 'support-pro');
  } finally {
    config.close();
  }
});

const LONG_DESCRIPTION = 'Answers questions about the support queue, drafts replies for the team, '
  + 'escalates urgent tickets to the on-call engineer, and keeps a running summary of open incidents '
  + 'so anyone joining the Channel can catch up quickly.';

function assertFittedUserGroupDescription(sent: string | undefined): void {
  assert.ok(sent !== undefined);
  assert.ok([...sent].length <= SLACK_USER_GROUP_DESCRIPTION_LIMIT, `${[...sent].length} characters`);
  assert.ok(sent.endsWith('…'));
  const kept = sent.slice(0, -1);
  assert.ok(LONG_DESCRIPTION.startsWith(kept));
  assert.match(LONG_DESCRIPTION.slice(kept.length), /^\s/, 'the cut falls between words');
}

test('a long Agent description is fitted to Slack\'s limit when its user group is created', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent({ ...agent('agent_support', 'Support', 'support'), description: LONG_DESCRIPTION });
    const reconciled = await new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW })
      .reconcile('agent_support');

    assert.equal(reconciled.slackPresence?.health, 'healthy');
    assert.equal(reconciled.description, LONG_DESCRIPTION, 'the Agent keeps its description as written');
    assertFittedUserGroupDescription(transport.groups[0]?.description);
  } finally {
    config.close();
  }
});

test('a long Agent description is fitted on update, and the fitted copy is not drift on later reconciles', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    const published = await reconciler.reconcile('agent_support');
    await config.updateAgent(published.id, { description: LONG_DESCRIPTION }, published.revision, 'system');

    const updated = await reconciler.reconcile('agent_support');
    assert.equal(updated.slackPresence?.health, 'healthy');
    assert.equal(transport.updateCalls, 1);
    assertFittedUserGroupDescription(transport.groups[0]?.description);

    await reconciler.reconcile('agent_support');
    assert.equal(transport.updateCalls, 1, 'an unchanged long description sends Slack no update');
  } finally {
    config.close();
  }
});

test('a description of wide characters is fitted by Slack\'s character count without splitting one', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    const fits = '🌱'.repeat(SLACK_USER_GROUP_DESCRIPTION_LIMIT);
    await config.createAgent({ ...agent('agent_support', 'Support', 'support'), description: fits });
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    const published = await reconciler.reconcile('agent_support');
    assert.equal(transport.groups[0]?.description, fits, 'a description at the limit is sent whole');

    await config.updateAgent(published.id, { description: `${fits}🌱` }, published.revision, 'system');
    await reconciler.reconcile('agent_support');
    const sent = transport.groups[0]?.description ?? '';
    assert.equal(sent, `${'🌱'.repeat(SLACK_USER_GROUP_DESCRIPTION_LIMIT - 1)}…`);
    assert.ok(sent.isWellFormed());
  } finally {
    config.close();
  }
});

test('retry adopts the group an interrupted create made with a fitted long description', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  transport.ambiguousCreate = true;
  try {
    await config.createAgent({ ...agent('agent_support', 'Support', 'support'), description: LONG_DESCRIPTION });
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    await assert.rejects(
      () => reconciler.publish({
        workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
        actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
      }),
      { code: 'user_group_create_ambiguous' },
    );

    transport.ambiguousCreate = false;
    const recovered = await reconciler.reconcile('agent_support');
    assert.equal(recovered.slackPresence?.userGroupId, 'S1');
    assert.equal(transport.createCalls, 1);
    assert.equal(transport.updateCalls, 0);
  } finally {
    config.close();
  }
});

test('an Agent named like another Slack user group publishes under a distinct group name until that name frees up', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  transport.groups.push({ id: 'S_HELP', name: 'Support', handle: 'help', disabled: false });
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    const created = await reconciler.reconcile('agent_support');
    const own = () => transport.groups.find((group) => group.id === created.slackPresence?.userGroupId);
    assert.equal(created.slackPresence?.health, 'healthy');
    assert.equal(created.name, 'Support');
    assert.deepEqual({ name: own()?.name, handle: own()?.handle }, { name: 'Support Agent', handle: 'support' });

    const again = await reconciler.reconcile('agent_support');
    assert.equal(again.slackPresence?.health, 'healthy');
    assert.equal(own()?.name, 'Support Agent', 'the distinct name holds while the other group keeps "Support"');

    transport.groups = transport.groups.filter((group) => group.id !== 'S_HELP');
    const freed = await reconciler.reconcile('agent_support');
    assert.equal(freed.slackPresence?.health, 'healthy');
    assert.deepEqual({ name: own()?.name, handle: own()?.handle }, { name: 'Support', handle: 'support' });
    assert.equal(transport.createCalls, 1);
  } finally {
    config.close();
  }
});

test('a user group that takes the Agent\'s name mid-create is a name collision, and Retry publishes around it', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  const listed = transport.listUserGroups.bind(transport);
  transport.listUserGroups = async () => {
    const seen = await listed();
    transport.groups.push({ id: 'S_HELP', name: 'Support', handle: 'help', disabled: false });
    transport.listUserGroups = listed;
    return seen;
  };
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    await assert.rejects(() => reconciler.retry('agent_support'), {
      code: 'name_collision', slackCode: 'name_already_exists',
    });
    const failed = (await config.getAgent('agent_support')).slackPresence;
    assert.deepEqual({ health: failed?.health, errorCode: failed?.errorCode },
      { health: 'needs_attention', errorCode: 'name_collision' });
    assert.equal(transport.groups.some((group) => group.handle === 'support'), false);

    const retried = await reconciler.retry('agent_support');
    const own = transport.groups.find((group) => group.id === retried.slackPresence?.userGroupId);
    assert.equal(retried.slackPresence?.health, 'healthy');
    assert.deepEqual({ name: own?.name, handle: own?.handle }, { name: 'Support Agent', handle: 'support' });
  } finally {
    config.close();
  }
});

test('archive disables the alias and removes grants; restore enables the same alias', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({
      workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
    });
    const archived = await reconciler.archive('agent_support', 'system');
    assert.equal(archived.lifecycle, 'archived');
    assert.equal(archived.slackPresence?.desiredState, 'disabled');
    assert.equal(transport.groups[0]?.disabled, true);
    assert.deepEqual(await config.listAgentChannelGrants(), []);

    const restored = await reconciler.restore('agent_support', 'system');
    assert.equal(restored.lifecycle, 'active');
    assert.equal(restored.slackPresence?.desiredState, 'active');
    assert.equal(transport.groups[0]?.disabled, false);
  } finally {
    config.close();
  }
});

test('restore is refused, asking Slack nothing, while another Agent in Slack took the handle, and makes the same Slack calls as before once it is free', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({
      workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
    });
    await reconciler.archive('agent_support', 'system');
    const helpdesk = await appAgentHolding(config, 'agent_helpdesk', 'support');
    const calls = () => ({ create: transport.createCalls, update: transport.updateCalls, enable: transport.enableCalls, disable: transport.disableCalls });
    const before = calls();

    await assert.rejects(() => reconciler.restore('agent_support', 'system'), (error: unknown) => {
      assert.ok(error instanceof AgentPresenceError);
      assert.equal(error.code, 'handle_collision');
      assert.equal(error.message, 'Another Agent in Slack uses @support. Rename or archive that Agent, then restore this one.');
      assert.deepEqual(error.suggestions, ['support-team', 'support-2', 'support-3']);
      return true;
    });
    assert.deepEqual(calls(), before, 'Slack is asked nothing');
    assert.equal((await config.getAgent('agent_support')).lifecycle, 'archived');
    assert.equal(transport.groups[0]?.disabled, true);

    await config.updateAgent(helpdesk.id, { lifecycle: 'archived' }, helpdesk.revision, 'system');
    const restored = await reconciler.restore('agent_support', 'system');
    assert.equal(restored.lifecycle, 'active');
    assert.deepEqual(calls(), { ...before, enable: before.enable + 1 }, 'one enable, as before');
    assert.equal(transport.groups[0]?.disabled, false);
  } finally {
    config.close();
  }
});

test('two Agents that store one handle and are not in Slack do not block each other: the first to publish takes it, the second is offered others', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    await config.createAgent(agent('agent_helper', 'Helper', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    const first = await reconciler.reconcile('agent_support');
    assert.equal(transport.createCalls, 1, 'Slack is asked');
    assert.equal(first.slackPresence?.health, 'healthy');
    assert.equal(transport.groups[0]?.handle, 'support');

    await assert.rejects(() => reconciler.reconcile('agent_helper'), (error: unknown) => {
      assert.ok(error instanceof AgentPresenceError);
      assert.equal(error.code, 'handle_collision');
      assert.deepEqual(error.suggestions, ['support-team', 'support-2', 'support-3']);
      return true;
    });
    assert.equal(transport.createCalls, 1, 'the second is refused before Slack');

    // An Agent whose own app is being made holds its handle from the start, with no user group yet.
    const making = await config.createAgent(agent('agent_billing', 'Billing', 'billing'));
    await config.updateAgent(making.id, {
      slackPresence: {
        ...making.slackPresence!,
        app: { state: 'creating', at: NOW, startedBy: 'UADA', manifestFingerprint: 'f1' },
      },
    }, making.revision, 'system');
    await config.createAgent(agent('agent_billing_two', 'Billing two', 'billing'));
    await assert.rejects(
      () => reconciler.reconcile('agent_billing_two'),
      (error: unknown) => error instanceof AgentPresenceError && error.code === 'handle_collision',
    );
    assert.equal(transport.createCalls, 1, 'refused before Slack');
  } finally {
    config.close();
  }
});

test('an Agent whose own group carries its handle retries and edits while a stale unpublished Agent stores the same handle', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null, now: () => NOW });
    await reconciler.reconcile('agent_support');
    // A creation that gave up on @support left this record behind.
    await config.createAgent(agent('agent_stale', 'Support draft', 'support'));
    // Someone turned the group off in Slack.
    transport.groups[0]!.disabled = true;

    const retried = await reconciler.retry('agent_support');
    assert.equal(retried.slackPresence?.health, 'healthy');
    assert.equal(transport.groups[0]?.disabled, false, 'Retry turns the group back on');

    const renamed = await config.updateAgent(retried.id, { name: 'Support desk' }, retried.revision, 'system');
    const edited = await reconciler.reconcile(renamed.id);
    assert.equal(edited.slackPresence?.health, 'healthy');
    assert.equal(transport.groups[0]?.name, 'Support desk');
    assert.equal(transport.groups[0]?.handle, 'support');

    // An Agent in Slack that shared @support before handles were kept unique does not block it either.
    await appAgentHolding(config, 'agent_helpdesk', 'support');
    transport.groups[0]!.disabled = true;
    assert.equal((await reconciler.retry('agent_support')).slackPresence?.health, 'healthy');
    assert.equal(transport.groups[0]?.disabled, false);
  } finally {
    config.close();
  }
});

test('failed Slack restore stays retryable with an active desired state', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({
      workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
    });
    await reconciler.archive('agent_support', 'system');
    transport.enableError = new SlackTransportError(
      'usergroups.enable',
      'slack_unreachable',
      { retryable: true },
    );

    await assert.rejects(() => reconciler.restore('agent_support', 'system'), AgentPresenceError);
    const failed = await config.getAgent('agent_support');
    assert.equal(failed.lifecycle, 'needs_attention');
    assert.equal(failed.slackPresence?.desiredState, 'active');
    assert.equal(failed.slackPresence?.health, 'needs_attention');

    transport.enableError = undefined;
    const recovered = await reconciler.retry('agent_support');
    assert.equal(recovered.lifecycle, 'active');
    assert.equal(recovered.slackPresence?.desiredState, 'active');
    assert.equal(transport.groups[0]?.disabled, false);
  } finally {
    config.close();
  }
});

// Defects caught: Retry renaming a group Slack has off, which Slack refuses as not found, before turning it on; a
// handle Slack refuses then leaving the group off, or showing a taken handle with nothing to offer instead.
test('Retry of a renamed Agent whose group is off turns it on first, then renames it, and a taken handle leaves it on', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({
      workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
    });
    await reconciler.archive('agent_support', 'system');
    transport.enableError = new SlackTransportError('usergroups.enable', 'slack_unreachable', { retryable: true });
    await assert.rejects(() => reconciler.restore('agent_support', 'system'), AgentPresenceError);
    transport.enableError = undefined;
    transport.groups.push({ id: 'S9', name: 'Desk team', handle: 'helpdesk', disabled: false });
    const renamed = async (name: string, handle: string) => {
      const current = await config.getAgent('agent_support');
      await config.updateAgent(current.id, {
        name, slackPresence: { ...current.slackPresence!, requestedHandle: handle, normalizedHandle: handle },
      }, current.revision, 'system');
    };

    await renamed('Helpdesk', 'helpdesk');
    await assert.rejects(() => reconciler.retry('agent_support'), { code: 'handle_collision' });
    assert.deepEqual(transport.groups[0] && [transport.groups[0].handle, transport.groups[0].disabled], ['support', false], 'on, under the handle it has');
    const refused = (await config.getAgent('agent_support')).slackPresence;
    assert.deepEqual([refused?.health, refused?.errorCode, refused?.handleSuggestions?.length! > 0], ['needs_attention', 'handle_collision', true]);

    await renamed('Helpdesk', 'helpdesk-2');
    const fixed = await reconciler.retry('agent_support');
    assert.deepEqual(transport.groups[0] && [transport.groups[0].name, transport.groups[0].handle, transport.groups[0].disabled], ['Helpdesk', 'helpdesk-2', false]);
    assert.deepEqual([fixed.slackPresence?.health, fixed.slackPresence?.errorCode], ['healthy', undefined]);
  } finally {
    config.close();
  }
});

test('Retry never resurrects an archived Agent or its Slack user group', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({
      workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA',
    });
    await reconciler.archive('agent_support', 'system');
    await assert.rejects(reconciler.retry('agent_support'), /Archived Agents cannot be retried/);
    const archived = await config.getAgent('agent_support');
    assert.equal(archived.lifecycle, 'archived');
    assert.equal(archived.enabled, false);
    assert.equal(transport.groups[0]?.disabled, true);
  } finally {
    config.close();
  }
});

test('uploaded avatars create immutable revisions while generated avatars vary by seed', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const png = pngWithTextMetadata();
    const firstUrl = agentAvatarUrl('https://chickpea.example', 'agent_support', 1);
    const updated = await uploadAgentAvatar({ editor: 'system',
      config, settings, agentId: 'agent_support', bytes: png,
      contentType: 'image/png', publicOrigin: 'https://chickpea.example',
    });
    assert.equal(updated.slackPresence?.avatar.revision, 2);
    assert.equal(updated.slackPresence?.avatar.url,
      'https://chickpea.example/assets/agents/agent_support/avatar/2');
    assert.equal(firstUrl, 'https://chickpea.example/assets/agents/agent_support/avatar/1');
    const stored = await readAgentAvatarAsset({
      settings, agentId: 'agent_support', revision: 2,
    });
    assert.equal(stored?.contentType, 'image/png');
    assert.notDeepEqual(stored?.bytes, png);
    assert.doesNotMatch(new TextDecoder().decode(stored?.bytes), /private-location/);
    const generatedA = await generatedAgentAvatarPng('agent-a');
    const generatedB = await generatedAgentAvatarPng('agent-b');
    assert.deepEqual(Array.from(generatedA.slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.notDeepEqual(generatedA, generatedB);
    const directGenerated = await readAgentAvatarAsset({
      settings, agentId: 'agent_support', revision: 1,
    });
    assert.equal(directGenerated?.contentType, 'image/png');
    assert.deepEqual(Array.from(directGenerated?.bytes.slice(0, 8) ?? []),
      [137, 80, 78, 71, 13, 10, 26, 10]);
  } finally {
    config.close();
    settings.close?.();
  }
});

test('uploaded avatars can publish through shared gateway storage before saving their public URL', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const png = pngWithTextMetadata();
    const published: unknown[] = [];
    const updated = await uploadAgentAvatar({ editor: 'system',
      config, settings, agentId: 'agent_support', bytes: png,
      contentType: 'image/png', publicOrigin: 'https://self-hosted.example',
      publish: async (input) => {
        published.push(input);
        return 'https://gateway.chickpea.test/avatars/binding/agent_support/rev_2.png';
      },
    });
    assert.equal(published.length, 1);
    const publication = published[0] as {
      agentId: string;
      revision: number;
      contentType: string;
      bytes: Uint8Array;
    };
    assert.equal(publication.agentId, 'agent_support');
    assert.equal(publication.revision, 2);
    assert.equal(publication.contentType, 'image/png');
    assert.notDeepEqual(publication.bytes, png);
    assert.doesNotMatch(new TextDecoder().decode(publication.bytes), /private-location/);
    assert.equal(updated.slackPresence?.avatar.url,
      'https://gateway.chickpea.test/avatars/binding/agent_support/rev_2.png');
    assert.deepEqual(
      (await readAgentAvatarAsset({ settings, agentId: 'agent_support', revision: 2 }))?.bytes,
      publication.bytes,
    );
  } finally {
    config.close();
    settings.close?.();
  }
});

test('concurrent avatar uploads reserve distinct immutable URLs', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const results = await Promise.allSettled([
      uploadAgentAvatar({ editor: 'system',
        config, settings, agentId: 'agent_support', bytes: pngWithTextMetadata([24, 92, 61, 255]),
        contentType: 'image/png', publicOrigin: 'https://chickpea.example',
      }),
      uploadAgentAvatar({ editor: 'system',
        config, settings, agentId: 'agent_support', bytes: pngWithTextMetadata([180, 30, 90, 255]),
        contentType: 'image/png', publicOrigin: 'https://chickpea.example',
      }),
    ]);
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
    assert.equal(results.filter(({ status }) => status === 'rejected').length, 1);
    const [revision2, revision3] = await Promise.all([
      readAgentAvatarAsset({ settings, agentId: 'agent_support', revision: 2 }),
      readAgentAvatarAsset({ settings, agentId: 'agent_support', revision: 3 }),
    ]);
    assert.ok(revision2);
    assert.ok(revision3);
    assert.notDeepEqual(revision2.bytes, revision3.bytes);
  } finally {
    config.close();
    settings.close?.();
  }
});

test('avatar upload rejects raster signatures that do not decode', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    await assert.rejects(
      () => uploadAgentAvatar({ editor: 'system',
        config,
        settings,
        agentId: 'agent_support',
        bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]),
        contentType: 'image/png',
        publicOrigin: 'https://chickpea.example',
      }),
      (error: unknown) => error instanceof Error && error.message === 'invalid_image',
    );
  } finally {
    config.close();
    settings.close?.();
  }
});

test('JPEG and WebP uploads keep their pixels but lose embedded metadata', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const secret = new TextEncoder().encode('private-location');
    const jpeg = concat(
      Uint8Array.from([0xff, 0xd8]),
      jpegSegment(0xe1, concat(new TextEncoder().encode('Exif\0\0'), secret)),
      jpegSegment(0xdb, Uint8Array.from([0, 1, 2, 3])),
      jpegSegment(0xc0, Uint8Array.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])),
      jpegSegment(0xc4, Uint8Array.from([0, 1])),
      jpegSegment(0xfe, secret),
      jpegSegment(0xda, Uint8Array.from([1, 1, 0, 0, 0x3f, 0])),
      Uint8Array.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]),
      Uint8Array.from([0xff, 0xd9]),
    );
    await uploadAgentAvatar({ editor: 'system',
      config, settings, agentId: 'agent_support', bytes: jpeg,
      contentType: 'image/jpeg', publicOrigin: 'https://chickpea.example',
    });
    const storedJpeg = await readAgentAvatarAsset({ settings, agentId: 'agent_support', revision: 2 });
    assert.equal(storedJpeg?.contentType, 'image/jpeg');
    assert.equal(findBytes(storedJpeg!.bytes, secret), -1);
    assert.ok(findBytes(storedJpeg!.bytes, Uint8Array.from([0xff, 0xc0])) > 0);
    assert.ok(findBytes(storedJpeg!.bytes, Uint8Array.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xd9])) > 0);

    const vp8x = Uint8Array.from([0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const webpBody = concat(
      riffChunk('VP8X', vp8x),
      riffChunk('EXIF', secret),
      riffChunk('VP8 ', Uint8Array.from([1, 2, 3, 4])),
    );
    const webp = concat(
      new TextEncoder().encode('RIFF'),
      uint32le(4 + webpBody.length),
      new TextEncoder().encode('WEBP'),
      webpBody,
    );
    await uploadAgentAvatar({ editor: 'system',
      config, settings, agentId: 'agent_support', bytes: webp,
      contentType: 'image/webp', publicOrigin: 'https://chickpea.example',
    });
    const storedWebp = await readAgentAvatarAsset({ settings, agentId: 'agent_support', revision: 3 });
    assert.equal(storedWebp?.contentType, 'image/webp');
    assert.equal(findBytes(storedWebp!.bytes, secret), -1);
    assert.equal(findBytes(storedWebp!.bytes, new TextEncoder().encode('EXIF')), -1);
    assert.equal(storedWebp!.bytes[20], 0, 'VP8X EXIF flag is cleared');
    assert.deepEqual(Array.from(storedWebp!.bytes.subarray(4, 8)), Array.from(uint32le(storedWebp!.bytes.length - 8)));
    assert.ok(findBytes(storedWebp!.bytes, Uint8Array.from([1, 2, 3, 4])) > 0);
  } finally {
    config.close();
    settings.close();
  }
});

function jpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const length = payload.length + 2;
  return concat(Uint8Array.from([0xff, marker, length >> 8, length & 0xff]), payload);
}

function riffChunk(type: string, payload: Uint8Array): Uint8Array {
  return concat(
    new TextEncoder().encode(type),
    uint32le(payload.length),
    payload,
    payload.length & 1 ? new Uint8Array(1) : new Uint8Array(),
  );
}

function uint32le(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

function onePixelPng(pixel: readonly number[]): Uint8Array {
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, 1);
  new DataView(header.buffer).setUint32(4, 1);
  header.set([8, 6, 0, 0, 0], 8);
  const chunk = (type: string, data: Uint8Array) => {
    const typeBytes = new TextEncoder().encode(type);
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set(typeBytes, 4);
    out.set(data, 8);
    new DataView(out.buffer).setUint32(8 + data.length, crc32(concat(typeBytes, data)));
    return out;
  };
  return concat(
    Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', new Uint8Array(deflateSync(Uint8Array.from([0, ...pixel])))),
    chunk('IEND', new Uint8Array()),
  );
}

function pngWithTextMetadata(pixel = [24, 92, 61, 255]): Uint8Array {
  const png = onePixelPng(pixel);
  const marker = Uint8Array.from([0x49, 0x45, 0x4e, 0x44]);
  const iendType = findBytes(png, marker);
  assert.ok(iendType >= 4);
  const chunkStart = iendType - 4;
  const payload = new TextEncoder().encode('location\0private-location');
  const type = new TextEncoder().encode('tEXt');
  const chunk = new Uint8Array(12 + payload.length);
  new DataView(chunk.buffer).setUint32(0, payload.length);
  chunk.set(type, 4);
  chunk.set(payload, 8);
  new DataView(chunk.buffer).setUint32(8 + payload.length, crc32(concat(type, payload)));
  return concat(png.subarray(0, chunkStart), chunk, png.subarray(chunkStart));
}

function findBytes(value: Uint8Array, needle: Uint8Array): number {
  for (let offset = 0; offset <= value.length - needle.length; offset += 1) {
    if (needle.every((byte, index) => value[offset + index] === byte)) return offset;
  }
  return -1;
}

function concat(...values: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(values.reduce((sum, value) => sum + value.length, 0));
  let offset = 0;
  for (const value of values) {
    output.set(value, offset);
    offset += value.length;
  }
  return output;
}

function crc32(value: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of value) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function announcing(
  transport: FakeSlackTransport,
  options: { welcomeOnJoin?: boolean; installationBot?: Pick<SlackTransport, 'lookupChannel'> } = {},
) {
  return agentPresenceAnnouncements({
    transport,
    installationBot: options.installationBot,
    welcomeOnJoin: async () => options.welcomeOnJoin ?? true,
    avatarUrl: (candidate) => `https://avatars.example/${candidate.id}.png`,
    management: { queueOwedAgentWelcome: async () => ({ outcome: 'none' }) },
  });
}

const PUBLISH_SUPPORT = {
  workspaceId: 'TACME',
  agentId: 'agent_support',
  channelId: 'C_SUPPORT',
  actorMembershipId: 'membership_ada',
  actorSlackUserId: 'UADA',
};

test('publishing into a public Channel posts one top-level welcome under the Agent with its live handle', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent({
      ...agent('agent_support', 'Support', 'help'),
      description: 'Answers support questions.',
    });
    const result = await new AgentPresenceReconciler({
      config, transport, announce: announcing(transport),
    }).publish(PUBLISH_SUPPORT);

    assert.equal(transport.posts.length, 1);
    const [post] = transport.posts;
    assert.equal(post!.channelId, 'C_SUPPORT');
    assert.equal(post!.threadTs, undefined);
    assert.deepEqual(post!.persona, { name: 'Support', avatarUrl: 'https://avatars.example/agent_support.png' });
    assert.match(post!.text, /^Hi, I’m \*Support\*\. Answers support questions\.\n\n/);
    assert.match(post!.text, /Mention <!subteam\^S1\|@help> to start a thread with me/);
    assert.ok(post!.text.endsWith('once I’m in a thread you can keep going there without the mention.'),
      "a user-group Agent hears its threads through Chickpea's bot, which posted the welcome");
    assert.equal(
      post!.idempotencyKey,
      `agent-channel-welcome:TACME:C_SUPPORT:agent_support:${result.grant.revision}`,
    );
  } finally {
    config.close();
  }
});

test('an unmentioned reply under an Agent\'s Channel welcome reaches that Agent, which reads the welcome as its own', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    const chickpea = await config.materializeChickpeaAgent();
    await config.ensureWorkspaceInstallation({
      workspaceId: 'TACME', transportMode: 'direct', defaultAgentId: chickpea.id, runtimeContract: 'chickpea-v1',
    });
    await config.createAgent(agent('agent_support', 'Support', 'help'));
    await new AgentPresenceReconciler({ config, transport, announce: announcing(transport) }).publish(PUBLISH_SUPPORT);
    const welcomeTs = '1800000000.000001';
    assert.equal(transport.posts.length, 1);

    const reply = {
      workspaceId: 'TACME', channelId: 'C_SUPPORT', eventId: 'Ev_REPLY', text: 'How are tickets trending this month?',
      userId: 'UADA', messageTs: '1800000000.000002', threadTs: welcomeTs,
      source: 'implicit_thread_reply', channelType: 'channel', contextMode: 'thread',
    } as const;
    assert.equal(turnRequiresOwnedThread(reply), true);
    assert.equal((await config.getAgentThreadRoute('TACME', 'C_SUPPORT', welcomeTs))?.agentId, 'agent_support',
      'the welcome thread is the Agent\'s, so the reply passes the owned-thread gate');
    const routed = await resolveAgentRoute({
      turn: reply,
      surface: 'channel',
      actor: { channelMember: true, fullMember: true },
      config,
      authorizeUserAgent: async () => ({ status: 'allowed', audience: 'workspace_members' }),
    });
    assert.equal(routed.kind, 'routed');
    if (routed.kind !== 'routed') return;
    assert.equal(routed.assignment.agentId, 'agent_support');
    assert.equal(routed.source, 'thread_owner');
    const record = await config.listSlackPublicContext('TACME', 'C_SUPPORT', welcomeTs);
    assert.deepEqual(record.map(({ role, agentId, messageTs }) => ({ role, agentId, messageTs })),
      [{ role: 'agent', agentId: 'agent_support', messageTs: welcomeTs }]);
    assert.match(record[0]!.text, /^Hi, I’m \*Support\*\./);
  } finally {
    config.close();
  }
});

test('a second Agent added to a Channel Chickpea already joined posts its own welcome', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  transport.channel.member = true;
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    await config.createAgent(agent('agent_sales', 'Sales', 'sales'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: announcing(transport) });
    await reconciler.publish(PUBLISH_SUPPORT);
    await reconciler.publish({ ...PUBLISH_SUPPORT, agentId: 'agent_sales' });

    assert.equal(transport.joinCalls, 0);
    assert.deepEqual(transport.posts.map((post) => post.persona?.name), ['Support', 'Sales']);
    assert.match(transport.posts[1]!.text, /<!subteam\^S2\|@sales>/);
  } finally {
    config.close();
  }
});

test('republishing an active grant, a private Channel, and welcome-off post no welcome', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: announcing(transport) });
    await reconciler.publish(PUBLISH_SUPPORT);
    await reconciler.publish(PUBLISH_SUPPORT);
    assert.equal(transport.posts.length, 1, 'an active grant republished announces nothing');

    const privateTransport = new FakeSlackTransport();
    privateTransport.channel = { id: 'C_PRIVATE', name: 'private-lab', private: true, member: true, archived: false };
    privateTransport.groups = transport.groups;
    const privateResult = await new AgentPresenceReconciler({
      config, transport: privateTransport, announce: announcing(privateTransport),
    }).publish({ ...PUBLISH_SUPPORT, channelId: 'C_PRIVATE' });
    assert.equal(privateResult.grant.status, 'active');
    assert.deepEqual(privateTransport.posts, [], 'a private Channel keeps its ephemeral confirmation only');

    const quiet = new FakeSlackTransport();
    quiet.channel = { id: 'C_QUIET', name: 'quiet', private: false, member: false, archived: false };
    quiet.groups = transport.groups;
    const quietResult = await new AgentPresenceReconciler({
      config, transport: quiet, announce: announcing(quiet, { welcomeOnJoin: false }),
    }).publish({ ...PUBLISH_SUPPORT, channelId: 'C_QUIET' });
    assert.equal(quietResult.grant.status, 'active');
    assert.deepEqual(quiet.posts, [], 'the welcome setting is honored');
  } finally {
    config.close();
  }
});

async function createAppAgent(config: SqliteConfigStore): Promise<void> {
  const created = await config.createAgent({ ...agent('agent_support', 'Support', 'help'), description: 'Answers support questions.' });
  await config.updateAgent(created.id, {
    slackPresence: {
      kind: 'agent_app', requestedHandle: 'help', normalizedHandle: 'help', desiredState: 'active', health: 'healthy',
      avatar: created.slackPresence!.avatar, released: { userGroupId: 'S1' },
      app: {
        state: 'active', at: 1, app: { appId: 'A0HELP', clientId: '1.client' }, icon: 'agent_avatar',
        botUserId: 'UHELPBOT', installedAt: 1, installedBy: 'UADA',
      },
    },
  }, created.revision, 'system');
}

/** The host's hooks for an app Agent whose bot, `bot`, is brought into every Channel. */
function bringingIn(bot: Pick<SlackTransport, 'postMessage'>): AgentAppPresenceHooks {
  return {
    async retire() { throw new Error('publish retires nothing'); },
    async bringBotIn() { return { placement: 'in_channel', transport: bot }; },
    ownAppMode: async () => false,
    follow: async () => undefined,
  };
}

test('an Agent with its own Slack app greets a public Channel only as its own bot once that bot is in, without a persona', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const chickpea = new FakeSlackTransport();
  chickpea.channel.member = true;
  const ownBot = new FakeSlackTransport();
  try {
    await createAppAgent(config);

    const withoutBot = await new AgentPresenceReconciler({
      config, transport: chickpea, announce: announcing(chickpea),
    }).publish(PUBLISH_SUPPORT);
    assert.equal(withoutBot.grant.status, 'active');
    assert.deepEqual(chickpea.posts, [], "with no bot of its own brought in, nothing greets: Chickpea's bot cannot post as the app");

    const result = await new AgentPresenceReconciler({
      config, transport: chickpea, announce: announcing(chickpea), agentApps: bringingIn(ownBot),
    }).publish({ ...PUBLISH_SUPPORT, channelId: 'C_OWN' });
    assert.deepEqual(chickpea.posts, []);
    assert.equal(ownBot.posts.length, 1);
    const [post] = ownBot.posts;
    assert.equal(post!.channelId, 'C_OWN');
    assert.equal(post!.persona, undefined, 'the app posts under its own name and icon');
    assert.match(post!.text, /^Hi, I’m \*Support\*\. Answers support questions\.\n\n/);
    assert.match(post!.text, /Mention <@UHELPBOT> to start a thread with me/);
    assert.equal(post!.idempotencyKey, `agent-channel-welcome:TACME:C_OWN:agent_support:${result.grant.revision}`);
  } finally {
    config.close();
  }
});

test("an app Agent's welcome promises unmentioned thread replies only where Chickpea's bot is known to be in the Channel", async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  transport.channel.member = true;
  const ownBot = new FakeSlackTransport();
  const chickpeaIn = (member: boolean): Pick<SlackTransport, 'lookupChannel'> => ({
    lookupChannel: async (id) => ({ id, private: false, member, archived: false }),
  });
  const cases: Array<[string, Pick<SlackTransport, 'lookupChannel'> | undefined, boolean]> = [
    ['C_IN', chickpeaIn(true), true],
    ['C_OUT', chickpeaIn(false), false],
    ['C_UNREAD', { lookupChannel: async () => { throw new SlackTransportError('conversations.info', 'ratelimited', { retryable: true }); } }, false],
    ['C_UNKNOWN', undefined, false],
  ];
  try {
    await createAppAgent(config);
    for (const [channelId, installationBot, promised] of cases) {
      await new AgentPresenceReconciler({
        config, transport, announce: announcing(transport, installationBot ? { installationBot } : {}), agentApps: bringingIn(ownBot),
      }).publish({ ...PUBLISH_SUPPORT, channelId });
      const text = ownBot.posts.find((post) => post.channelId === channelId)?.text ?? '';
      assert.equal(text.endsWith(promised
        ? 'I only join conversations that mention me, and once I’m in a thread you can keep going there without the mention.'
        : 'I only join conversations that mention me.'), true, `${channelId}: ${text}`);
    }
  } finally {
    config.close();
  }
});

test('a welcome Slack refuses never fails the publication', async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  transport.postError = new SlackTransportError('chat.postMessage', 'channel_not_found');
  try {
    await config.createAgent({
      ...agent('agent_support', 'Support', 'support'),
      description: 'A secret-looking description.',
    });
    const result = await new AgentPresenceReconciler({
      config, transport, announce: announcing(transport),
    }).publish(PUBLISH_SUPPORT);

    assert.equal(result.grant.status, 'active');
    assert.equal(result.agent.slackPresence?.health, 'healthy');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /announcement/);
    assert.doesNotMatch(warnings[0]!, /secret-looking/, 'the message text never reaches the log');
  } finally {
    config.close();
  }
});

function agent(id: string, name: string, handle: string): CustomAgentConfig {
  return {
    id,
    kind: 'user',
    revision: 1,
    name,
    instructions: `You are ${name}.`,
    enabled: true,
    lifecycle: 'active',
    editPolicy: 'creator_and_admins',
    configurationGeneration: 1,
    slackPresence: {
      requestedHandle: handle,
      normalizedHandle: handle,
      desiredState: 'unpublished',
      health: 'unpublished',
      avatar: { kind: 'generated', revision: 1, seed: id },
    },
    skills: [],
    mcpServers: [],
    apiConnections: [],
    repositories: [],
  };
}

class FakeSlackTransport implements SlackTransport {
  readonly mode = 'direct';
  actorIsMember = true;
  joinCalls = 0;
  createCalls = 0;
  updateCalls = 0;
  createError: Error | undefined;
  enableError: Error | undefined;
  disableError: Error | undefined;
  disableCalls = 0;
  enableCalls = 0;
  ambiguousCreate = false;
  ambiguousCreatePersistsGroup = true;
  onCreate?: () => Promise<void>;
  channel = { id: 'C_SUPPORT', name: 'support', private: false, member: false, archived: false };
  groups: SlackUserGroup[] = [];

  async lookupMember(): Promise<never> { throw new Error('unused'); }
  async lookupChannel() { return { ...this.channel }; }
  async listChannels() { return { channels: [{ ...this.channel }], truncated: false }; }
  async listMemberChannels(): Promise<ReadonlySet<string>> {
    return new Set(this.actorIsMember ? [this.channel.id] : []);
  }
  async channelHasMember() { return this.actorIsMember; }
  async openDirectConversation() {
    return { id: 'D_ACTOR', private: true, member: true, archived: false };
  }
  async joinPublicChannel() { this.joinCalls += 1; this.channel.member = true; return { ...this.channel }; }
  async lookupUserGroup(id: string) {
    const group = this.groups.find((candidate) => candidate.id === id);
    return group ? { ...group } : undefined;
  }
  async listUserGroups() { return this.groups.map((group) => ({ ...group })); }
  async createUserGroup(input: { name: string; handle: string; description?: string }) {
    this.createCalls += 1;
    this.refuseLongDescription('usergroups.create', input.description);
    // As Slack does, a disabled group keeps its handle.
    if (this.groups.some((group) => group.handle === input.handle)) {
      throw new SlackTransportError('usergroups.create', 'handle_already_exists');
    }
    if (this.nameTaken(input.name)) throw new SlackTransportError('usergroups.create', 'name_already_exists');
    const group: SlackUserGroup = {
      id: `S${this.groups.length + 1}`,
      name: input.name,
      handle: input.handle,
      ...(input.description ? { description: input.description } : {}),
      disabled: false,
      updatedAt: Math.floor(NOW / 1_000),
    };
    if (this.ambiguousCreate) {
      if (this.ambiguousCreatePersistsGroup) this.groups.push(group);
      throw new SlackTransportError('usergroups.create', 'slack_unreachable', { retryable: true });
    }
    if (this.createError) throw this.createError;
    this.groups.push(group);
    await this.onCreate?.();
    return { ...group };
  }
  async updateUserGroup(id: string, patch: Partial<SlackUserGroup>) {
    this.updateCalls += 1;
    this.refuseLongDescription('usergroups.update', patch.description);
    const group = this.requiredGroup(id);
    // As Slack was seen to answer: a disabled group is not found for an update, and keeps what it had.
    if (group.disabled) throw new SlackTransportError('usergroups.update', 'no_such_subteam');
    if (this.groups.some((other) => other.id !== id && other.handle === patch.handle)) {
      throw new SlackTransportError('usergroups.update', 'handle_already_exists');
    }
    if (patch.name !== undefined && this.nameTaken(patch.name, id)) {
      throw new SlackTransportError('usergroups.update', 'name_already_exists');
    }
    Object.assign(group, patch);
    return { ...group };
  }
  async disableUserGroup(id: string) {
    this.disableCalls += 1;
    if (this.disableError) throw this.disableError;
    const group = this.requiredGroup(id); group.disabled = true; return { ...group };
  }
  async enableUserGroup(id: string) {
    this.enableCalls += 1;
    if (this.enableError) throw this.enableError;
    const group = this.requiredGroup(id); group.disabled = false; return { ...group };
  }
  async publishAppHome(): Promise<never> { throw new Error('unused'); }
  posts: Array<Parameters<SlackTransport['postMessage']>[0]> = [];
  postError: Error | undefined;
  async postMessage(input: Parameters<SlackTransport['postMessage']>[0]) {
    if (this.postError) throw this.postError;
    this.posts.push(input);
    return { channelId: input.channelId, ts: `1800000000.${String(this.posts.length).padStart(6, '0')}` };
  }

  private refuseLongDescription(operation: string, description: string | undefined): void {
    if (description !== undefined && [...description].length > SLACK_USER_GROUP_DESCRIPTION_LIMIT) {
      throw new SlackTransportError(operation, 'description_too_long');
    }
  }

  private nameTaken(name: string, exceptId?: string): boolean {
    const key = name.trim().toLowerCase();
    return this.groups.some((group) => group.id !== exceptId && group.name.trim().toLowerCase() === key);
  }

  private requiredGroup(id: string): SlackUserGroup {
    const group = this.groups.find((candidate) => candidate.id === id);
    if (!group) throw new Error(`Unknown group ${id}`);
    return group;
  }
}


test('a workspace default Agent\'s denied archive takes its replacement now, so Retry can finish', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    await config.createAgent(agent('agent_backup', 'Backup', 'backup'));
    await config.ensureWorkspaceInstallation({
      workspaceId: 'TACME', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({ workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA' });
    await config.deleteAgentChannelGrant('TACME', 'C_SUPPORT', 'agent_support', 'system');
    transport.disableError = new SlackTransportError('usergroups.disable', 'permission_denied');
    await assert.rejects(
      () => reconciler.archive('agent_support', 'system', { replacementDefaultAgentId: 'agent_backup' }),
      (error: unknown) => error instanceof AgentPresenceError && error.code === 'user_group_policy_denied',
    );
    assert.equal((await config.getWorkspaceInstallation('TACME'))?.defaultAgentId, 'agent_backup');
    assert.equal((await config.getAgent('agent_support')).slackPresence?.errorCode, 'user_group_policy_denied');
    transport.groups[0]!.disabled = true; // An Owner deactivated it in Slack.
    const archived = await reconciler.retry('agent_support');
    assert.equal(archived.lifecycle, 'archived');
    assert.equal((await config.getWorkspaceInstallation('TACME'))?.defaultAgentId, 'agent_backup');
  } finally { config.close(); }
});

test('archive finishes when the Agent\'s user group no longer exists in Slack', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({ workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA' });
    await config.deleteAgentChannelGrant('TACME', 'C_SUPPORT', 'agent_support', 'system');
    transport.groups = [];
    transport.disableError = new SlackTransportError('usergroups.disable', 'no_such_subteam');
    const archived = await reconciler.archive('agent_support', 'system');
    assert.equal(archived.lifecycle, 'archived');
    assert.equal(archived.slackPresence?.errorCode, undefined);
  } finally { config.close(); }
});

test('archive takes only Slack\'s documented not-found code as proof a missing user group is gone', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({ workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA' });
    await config.deleteAgentChannelGrant('TACME', 'C_SUPPORT', 'agent_support', 'system');
    transport.groups = [];
    // Not a Slack code: the group may still be live, so archive does not finish.
    transport.disableError = new SlackTransportError('usergroups.disable', 'subteam_not_found');
    await assert.rejects(() => reconciler.archive('agent_support', 'system'), AgentPresenceError);
    const refused = await config.getAgent('agent_support');
    assert.notEqual(refused.lifecycle, 'archived');
    assert.equal(refused.slackPresence?.health, 'needs_attention');
    transport.disableError = new SlackTransportError('usergroups.disable', 'no_such_subteam');
    assert.equal((await reconciler.retry('agent_support')).lifecycle, 'archived');
  } finally { config.close(); }
});

test('archive refuses a not-found answer for a user group Slack still lists', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({ workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA' });
    await config.deleteAgentChannelGrant('TACME', 'C_SUPPORT', 'agent_support', 'system');
    assert.equal(transport.groups[0]?.disabled, false);
    for (const code of ['no_such_subteam', 'subteam_not_found']) {
      transport.disableError = new SlackTransportError('usergroups.disable', code);
      await assert.rejects(() => reconciler.archive('agent_support', 'system'), AgentPresenceError);
      const refused = await config.getAgent('agent_support');
      assert.notEqual(refused.lifecycle, 'archived', code);
      assert.equal(refused.slackPresence?.health, 'needs_attention', code);
    }
  } finally { config.close(); }
});

test('restore finishes when Slack says the handle is already enabled', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({ workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA' });
    await config.deleteAgentChannelGrant('TACME', 'C_SUPPORT', 'agent_support', 'system');
    assert.equal((await reconciler.archive('agent_support', 'system')).lifecycle, 'archived');
    // Someone re-enabled the group in Slack before the Agent was restored.
    transport.enableError = new SlackTransportError('usergroups.enable', 'already_enabled');
    const restored = await reconciler.restore('agent_support', 'system');
    assert.equal(restored.lifecycle, 'active');
    assert.equal(restored.slackPresence?.desiredState, 'active');
    assert.equal(restored.slackPresence?.health, 'healthy');
    assert.equal(restored.slackPresence?.errorCode, undefined);
  } finally { config.close(); }
});

test('a workspace default Agent keeps its default when marking it for archive fails', async () => {
  const store = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await store.createAgent(agent('agent_support', 'Support', 'support'));
    await store.createAgent(agent('agent_backup', 'Backup', 'backup'));
    await store.ensureWorkspaceInstallation({
      workspaceId: 'TACME', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    await new AgentPresenceReconciler({ config: store, transport, announce: null }).publish({ workspaceId: 'TACME',
      agentId: 'agent_support', channelId: 'C_SUPPORT', actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA' });
    const config = Object.create(store) as typeof store;
    config.updateAgent = async (agentId, patch, expectedRevision) => {
      if (patch.slackPresence?.desiredState === 'disabled') throw new Error('The Agent changed concurrently.');
      return store.updateAgent(agentId, patch, expectedRevision, 'system');
    };
    await assert.rejects(
      () => new AgentPresenceReconciler({ config, transport, announce: null })
        .archive('agent_support', 'system', { replacementDefaultAgentId: 'agent_backup' }),
      /changed concurrently/,
    );
    assert.equal((await store.getWorkspaceInstallation('TACME'))?.defaultAgentId, 'agent_support');
    assert.equal(transport.disableCalls, 0);
  } finally { store.close(); }
});

test('archive retry finishes when Slack says an Owner already deactivated the handle', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const transport = new FakeSlackTransport();
  try {
    await config.createAgent(agent('agent_support', 'Support', 'support'));
    const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
    await reconciler.publish({ workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
      actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA' });
    await config.deleteAgentChannelGrant('TACME', 'C_SUPPORT', 'agent_support', 'system');
    transport.disableError = new SlackTransportError('usergroups.disable', 'permission_denied');
    await assert.rejects(() => reconciler.archive('agent_support', 'system'), AgentPresenceError);
    // The Owner deactivated it in Slack, but the group list has not caught up.
    transport.disableError = new SlackTransportError('usergroups.disable', 'already_disabled');
    const archived = await reconciler.retry('agent_support');
    assert.equal(archived.lifecycle, 'archived');
    assert.equal(archived.slackPresence?.desiredState, 'disabled');
    assert.equal(archived.slackPresence?.health, 'healthy');
    assert.equal(archived.slackPresence?.errorCode, undefined);
    assert.equal(transport.enableCalls, 0);
  } finally { config.close(); }
});

for (const externallyDisabled of [false, true]) {
  test(`archive retry preserves disabled intent after Slack denial (already disabled: ${externallyDisabled})`, async () => {
    const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
    const transport = new FakeSlackTransport();
    try {
      await config.createAgent(agent('agent_support', 'Support', 'support'));
      const reconciler = new AgentPresenceReconciler({ config, transport, announce: null });
      await reconciler.publish({ workspaceId: 'TACME', agentId: 'agent_support', channelId: 'C_SUPPORT',
        actorMembershipId: 'membership_ada', actorSlackUserId: 'UADA' });
      await config.deleteAgentChannelGrant('TACME', 'C_SUPPORT', 'agent_support', 'system');
      assert.equal(transport.disableCalls, 0, 'removing the last grant does not disable Slack');
      transport.disableError = new SlackTransportError('usergroups.disable', 'permission_denied');
      await assert.rejects(() => reconciler.archive('agent_support', 'system'), AgentPresenceError);
      const failed = await config.getAgent('agent_support');
      assert.equal(failed.lifecycle, 'needs_attention');
      assert.equal(failed.slackPresence?.desiredState, 'disabled');
      assert.equal(failed.slackPresence?.errorDetail,
        'Slack did not allow Chickpea to deactivate the @support user group. ' +
          'The Agent is not archived until that user group is deactivated.');
      const recovery = agentPresenceRecovery(new AgentPresenceError('user_group_policy_denied', 'denied'), failed);
      assert.match(recovery.title, /archiving @support/);
      assert.match(recovery.explanation, /without reactivating/);
      assert.match(recovery.steps[0] ?? '', /deactivate the @support user group: in Slack, open Directories → User Groups, select @support/);
      assert.equal(recovery.adminUrl, undefined, 'the handle is deactivated in Slack itself, not its admin site');
      assert.doesNotMatch(recovery.steps.join(' '), /Add Members|create and edit/i);
      await assert.rejects(() => reconciler.retry('agent_support'), AgentPresenceError);
      assert.equal((await config.getAgent('agent_support')).slackPresence?.desiredState, 'disabled');
      assert.equal(transport.enableCalls, 0);
      if (externallyDisabled) transport.groups[0]!.disabled = true;
      else transport.disableError = undefined;
      const disableCalls = transport.disableCalls;
      const archived = await reconciler.retry('agent_support');
      assert.equal(archived.lifecycle, 'archived');
      assert.equal(archived.slackPresence?.desiredState, 'disabled');
      assert.equal(archived.slackPresence?.errorCode, undefined);
      assert.equal(transport.groups[0]?.disabled, true);
      assert.equal(transport.enableCalls, 0);
      assert.equal(transport.disableCalls, disableCalls + (externallyDisabled ? 0 : 1));
    } finally { config.close(); }
  });
}
