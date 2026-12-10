import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AgentChannelGrant, AgentUnplacedDmAccess, CustomAgentConfig } from '../src/config/types.ts';
import {
  listPrivatelyUsableAgents,
  resolvePrivateAgentAccess,
  resolvePrivateAgentAudience,
  resolveTurnAgentAccess,
  type PrivateAgentActor,
} from '../src/slack/agent-access.ts';
import { agentAppPlacementFacts } from '../src/slack/agent-apps/index.ts';
import {
  SlackTransportError,
  type SlackChannel,
  type SlackTransport,
} from '../src/slack/transport/types.ts';

function agent(
  id: string,
  patch: Partial<CustomAgentConfig> = {},
): CustomAgentConfig {
  return {
    id,
    kind: 'user',
    revision: 1,
    name: id,
    instructions: '',
    enabled: true,
    lifecycle: 'active',
    creatorMembershipId: `creator_${id}`,
    editPolicy: 'creator_and_admins',
    skills: [],
    mcpServers: [],
    apiConnections: [],
    repositories: [],
    ...patch,
  };
}

function grant(
  agentId: string,
  channelId: string,
  patch: Partial<AgentChannelGrant> = {},
): AgentChannelGrant {
  return {
    workspaceId: 'T1',
    channelId,
    agentId,
    revision: 1,
    status: 'active',
    createdByMembershipId: 'creator',
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

function channel(
  id: string,
  patch: Partial<SlackChannel> = {},
): SlackChannel {
  return {
    id,
    name: id.toLowerCase(),
    private: false,
    member: true,
    archived: false,
    ...patch,
  };
}

function transport(input: {
  channels?: Record<string, SlackChannel | Error | undefined>;
  memberChannels?: ReadonlySet<string> | Error;
  directory?: { channels: SlackChannel[]; truncated: boolean } | Error;
  calls?: string[];
} = {}): Pick<SlackTransport, 'lookupChannel' | 'listChannels' | 'listMemberChannels'> {
  return {
    async lookupChannel(channelId) {
      input.calls?.push(`lookup:${channelId}`);
      const result = input.channels?.[channelId];
      if (result instanceof Error) throw result;
      if (!result) throw new Error('channel unavailable');
      return result;
    },
    async listChannels() {
      input.calls?.push('directory');
      if (input.directory instanceof Error) throw input.directory;
      return input.directory ?? { channels: [], truncated: false };
    },
    async listMemberChannels() {
      input.calls?.push('member-channels');
      if (input.memberChannels instanceof Error) throw input.memberChannels;
      return input.memberChannels ?? new Set<string>();
    },
  };
}

const fullMember = {
  fullMember: true,
  membershipId: 'member_1',
  slackUserId: 'U1',
};

test('a verified public placement allows any full workspace member', async () => {
  const selected = agent('public');
  const result = await resolvePrivateAgentAccess({
    agent: selected,
    workspaceId: 'T1',
    grants: [grant(selected.id, 'C_PUBLIC')],
    actor: fullMember,
    transport: transport({ channels: { C_PUBLIC: channel('C_PUBLIC') } }),
  });

  assert.deepEqual(result, { status: 'allowed', audience: 'workspace_members' });
});

test('private-only access is the union of current placed-Channel membership', async () => {
  const selected = agent('private');
  const grants = [grant(selected.id, 'C_ONE'), grant(selected.id, 'C_TWO')];
  const slack = transport({
    channels: {
      C_ONE: channel('C_ONE', { private: true }),
      C_TWO: channel('C_TWO', { private: true }),
    },
    memberChannels: new Set(['C_TWO']),
  });

  assert.deepEqual(await resolvePrivateAgentAccess({
    agent: selected,
    workspaceId: 'T1',
    grants,
    actor: fullMember,
    transport: slack,
  }), { status: 'allowed', audience: 'private_channel_members' });

  assert.deepEqual(await resolvePrivateAgentAccess({
    agent: selected,
    workspaceId: 'T1',
    grants,
    actor: { ...fullMember, slackUserId: 'U2' },
    transport: transport({
      channels: {
        C_ONE: channel('C_ONE', { private: true }),
        C_TWO: channel('C_TWO', { private: true }),
      },
      memberChannels: new Set(),
    }),
  }), { status: 'denied', audience: 'private_channel_members' });
});

test('with no Channel, the creator may DM an Agent, and Owners and Admins only when it is open to them', async () => {
  const askers = {
    creator: { ...fullMember, membershipId: 'creator', role: 'member' },
    owner: { ...fullMember, membershipId: 'owner', role: 'owner' },
    admin: { ...fullMember, membershipId: 'admin', role: 'admin' },
    member: { ...fullMember, membershipId: 'member', role: 'member' },
    'admin who is no full member': { ...fullMember, fullMember: false, membershipId: 'admin', role: 'admin' },
    'creator who is no full member': { ...fullMember, fullMember: false, membershipId: 'creator', role: 'member' },
    'asker without a role': { ...fullMember, membershipId: 'admin' },
  } satisfies Record<string, PrivateAgentActor>;
  const allowed: Record<'absent' | AgentUnplacedDmAccess, ReadonlyArray<keyof typeof askers>> = {
    absent: ['creator'],
    creator_only: ['creator'],
    creator_and_admins: ['creator', 'owner', 'admin'],
  };
  for (const [setting, expected] of Object.entries(allowed) as Array<[keyof typeof allowed, readonly string[]]>) {
    const selected = agent('unplaced', {
      creatorMembershipId: 'creator',
      ...(setting === 'absent' ? {} : { unplacedDmAccess: setting }),
    });
    const audience = setting === 'absent' ? 'creator_only' : setting;
    assert.equal(await resolvePrivateAgentAudience({ agent: selected, workspaceId: 'T1', grants: [] }), audience);
    for (const [asker, actor] of Object.entries(askers)) {
      assert.deepEqual(await resolvePrivateAgentAccess({
        agent: selected, workspaceId: 'T1', grants: [], actor, transport: transport(),
      }), { status: expected.includes(asker) ? 'allowed' : 'denied', audience }, `${asker} under ${setting}`);
    }
  }
});

test('an Agent without a creator answers no one in a DM while it is in no Channel', async () => {
  const { creatorMembershipId: _creator, ...creatorless } = agent('fixtures');
  for (const actor of [
    { ...fullMember, membershipId: 'owner', role: 'owner' },
    { ...fullMember, membershipId: '', role: 'member' },
  ] satisfies PrivateAgentActor[]) {
    assert.deepEqual(await resolvePrivateAgentAccess({
      agent: creatorless, workspaceId: 'T1', grants: [], actor, transport: transport(),
    }), { status: 'denied', audience: 'creator_only' });
  }
});

test('a creator outside every placed private Channel is denied', async () => {
  const selected = agent('private', { creatorMembershipId: 'creator' });
  assert.deepEqual(await resolvePrivateAgentAccess({
    agent: selected,
    workspaceId: 'T1',
    grants: [grant(selected.id, 'C_PRIVATE')],
    actor: { ...fullMember, membershipId: 'creator' },
    transport: transport({
      channels: { C_PRIVATE: channel('C_PRIVATE', { private: true }) },
      memberChannels: new Set(),
    }),
  }), { status: 'denied', audience: 'private_channel_members' });
});

test('unknown or unusable active placements fail closed without creator fallback', async () => {
  const selected = agent('uncertain', { creatorMembershipId: 'creator' });
  for (const fact of [
    undefined,
    channel('C1', { archived: true }),
    channel('C1', { member: false }),
  ]) {
    assert.deepEqual(await resolvePrivateAgentAccess({
      agent: selected,
      workspaceId: 'T1',
      grants: [grant(selected.id, 'C1')],
      actor: { ...fullMember, membershipId: 'creator' },
      transport: transport({ channels: { C1: fact } }),
    }), { status: 'unavailable', audience: 'unavailable' });
  }
});

test("an app Agent's placement counts where its own bot or Chickpea's is in the Channel, and fails closed where neither is", async () => {
  const selected = agent('app', { creatorMembershipId: 'creator' });
  const access = (grants: AgentChannelGrant[], own: ReturnType<typeof transport>, chickpea: ReturnType<typeof transport>) =>
    resolvePrivateAgentAccess({ agent: selected, workspaceId: 'T1', grants, actor: fullMember, transport: agentAppPlacementFacts(own, chickpea) });
  const notInPrivate = new SlackTransportError('conversations.info', 'channel_not_found');

  const ownCalls: string[] = [];
  const chickpeaCalls: string[] = [];
  assert.deepEqual(await access(
    [grant(selected.id, 'C_PUBLIC')],
    transport({ calls: ownCalls, channels: { C_PUBLIC: channel('C_PUBLIC', { member: false }) } }),
    transport({ calls: chickpeaCalls, channels: { C_PUBLIC: channel('C_PUBLIC') } }),
  ), { status: 'allowed', audience: 'workspace_members' }, "a grant made while Chickpea's bot was the Agent's voice");
  assert.deepEqual([ownCalls, chickpeaCalls], [['lookup:C_PUBLIC'], ['lookup:C_PUBLIC']]);

  chickpeaCalls.length = 0;
  assert.deepEqual(await access(
    [grant(selected.id, 'C_PUBLIC')],
    transport({ channels: { C_PUBLIC: channel('C_PUBLIC') } }),
    transport({ calls: chickpeaCalls, channels: { C_PUBLIC: channel('C_PUBLIC', { member: false }) } }),
  ), { status: 'allowed', audience: 'workspace_members' }, "a Channel Slack's own Add put only the app's bot in");
  assert.deepEqual(chickpeaCalls, [], "Chickpea's bot is read only where the app's bot is not in the Channel");

  assert.deepEqual(await access(
    [grant(selected.id, 'C_PRIVATE')],
    transport({ channels: { C_PRIVATE: notInPrivate }, memberChannels: new Set(['C_PUBLIC']) }),
    transport({ channels: { C_PRIVATE: channel('C_PRIVATE', { private: true }) }, memberChannels: new Set(['C_PRIVATE']) }),
  ), { status: 'allowed', audience: 'private_channel_members' }, "a private Channel only Chickpea's bot sees, with the person in it");

  assert.deepEqual(await access(
    [grant(selected.id, 'C_PRIVATE')],
    transport({ channels: { C_PRIVATE: channel('C_PRIVATE', { private: true }) }, memberChannels: new Set(['C_PRIVATE']) }),
    transport({ channels: { C_PRIVATE: notInPrivate }, memberChannels: new Error('Slack unavailable') }),
  ), { status: 'unavailable', audience: 'unavailable' }, "a person's Channels that one bot cannot list are unknown");

  for (const [own, chickpea] of [
    [channel('C1', { member: false }), channel('C1', { member: false })],
    [notInPrivate, notInPrivate],
    [channel('C1', { archived: true }), new Error('Slack unavailable')],
  ] as const) {
    assert.deepEqual(await resolvePrivateAgentAccess({
      agent: selected, workspaceId: 'T1', grants: [grant(selected.id, 'C1')], actor: { ...fullMember, membershipId: 'creator' },
      transport: agentAppPlacementFacts(transport({ channels: { C1: own } }), transport({ channels: { C1: chickpea } })),
    }), { status: 'unavailable', audience: 'unavailable' }, 'a placement neither bot is in fails closed, the creator too');
  }
});

test('a verified public placement still grants access when another placement is unknown', async () => {
  const selected = agent('mixed');
  const calls: string[] = [];
  assert.deepEqual(await resolvePrivateAgentAccess({
    agent: selected,
    workspaceId: 'T1',
    grants: [grant(selected.id, 'C_PUBLIC'), grant(selected.id, 'C_UNKNOWN')],
    actor: fullMember,
    transport: transport({
      calls,
      channels: { C_PUBLIC: channel('C_PUBLIC'), C_UNKNOWN: undefined },
      memberChannels: new Error('must not be needed for public access'),
    }),
  }), { status: 'allowed', audience: 'workspace_members' });
  assert.deepEqual(calls.sort(), ['lookup:C_PUBLIC', 'lookup:C_UNKNOWN']);
});

test('a verified private placement grants its current member when another placement is unknown', async () => {
  const selected = agent('mixed-private-unknown');
  const grants = [
    grant(selected.id, 'C_PRIVATE'),
    grant(selected.id, 'C_UNKNOWN'),
  ];
  const channels = {
    C_PRIVATE: channel('C_PRIVATE', { private: true }),
    C_UNKNOWN: new Error('Slack unavailable'),
  };
  assert.deepEqual(await resolvePrivateAgentAccess({
    agent: selected,
    workspaceId: 'T1',
    grants,
    actor: fullMember,
    transport: transport({
      channels,
      memberChannels: new Set(['C_PRIVATE']),
    }),
  }), { status: 'allowed', audience: 'private_channel_members' });

  assert.equal(await resolvePrivateAgentAudience({
    agent: selected,
    workspaceId: 'T1',
    grants,
    transport: transport({ channels }),
  }), 'unavailable');
});

test('an unknown active placement keeps a verified private-channel nonmember unavailable', async () => {
  const selected = agent('mixed-private-unknown-nonmember');
  assert.deepEqual(await resolvePrivateAgentAccess({
    agent: selected,
    workspaceId: 'T1',
    grants: [
      grant(selected.id, 'C_PRIVATE'),
      grant(selected.id, 'C_UNKNOWN'),
    ],
    actor: fullMember,
    transport: transport({
      channels: {
        C_PRIVATE: channel('C_PRIVATE', { private: true }),
        C_UNKNOWN: new Error('Slack unavailable'),
      },
      memberChannels: new Set(),
    }),
  }), { status: 'unavailable', audience: 'unavailable' });
});

test('private membership uncertainty is unavailable, while audience projection stays categorical', async () => {
  const selected = agent('private');
  const grants = [grant(selected.id, 'C_PRIVATE')];
  const channels = { C_PRIVATE: channel('C_PRIVATE', { private: true }) };

  assert.deepEqual(await resolvePrivateAgentAccess({
    agent: selected,
    workspaceId: 'T1',
    grants,
    actor: fullMember,
    transport: transport({ channels, memberChannels: new Error('unavailable') }),
  }), { status: 'unavailable', audience: 'unavailable' });

  assert.equal(await resolvePrivateAgentAudience({
    agent: selected,
    workspaceId: 'T1',
    grants,
    transport: transport({ channels }),
  }), 'private_channel_members');
});

test('directory access filters workspace, grant, and Agent lifecycle state', async () => {
  const active = agent('active');
  const disabled = agent('disabled', { enabled: false });
  const draft = agent('draft', { lifecycle: 'draft' });
  const calls: string[] = [];
  const visible = await listPrivatelyUsableAgents({
    agents: [disabled, active, draft],
    workspaceId: 'T1',
    grants: [
      grant(active.id, 'C_PUBLIC'),
      grant(active.id, 'C_OTHER', { workspaceId: 'T2' }),
      grant(disabled.id, 'C_DISABLED'),
      grant(draft.id, 'C_DRAFT'),
      grant(active.id, 'C_PENDING', { status: 'pending' }),
    ],
    actor: fullMember,
    transport: transport({ calls, channels: { C_PUBLIC: channel('C_PUBLIC') } }),
  });

  assert.deepEqual(visible, {
    agents: [active],
    incomplete: false,
    visibleChannels: new Map([[active.id, 'C_PUBLIC']]),
  });
  assert.deepEqual(calls, ['lookup:C_PUBLIC']);
  assert.equal(await resolvePrivateAgentAudience({
    agent: disabled,
    workspaceId: 'T1',
    grants: [],
    transport: transport(),
  }), 'unavailable');
});

test('the directory lists an Agent open to Owners and Admins for an Admin, and not for a Member', async () => {
  const open = agent('open', { creatorMembershipId: 'creator', unplacedDmAccess: 'creator_and_admins' });
  const closed = agent('closed', { creatorMembershipId: 'creator' });
  const listed = async (role: PrivateAgentActor['role']) => (await listPrivatelyUsableAgents({
    agents: [open, closed],
    workspaceId: 'T1',
    grants: [],
    actor: { ...fullMember, ...(role ? { role } : {}) },
    transport: transport(),
  })).agents.map(({ id }) => id);
  assert.deepEqual(await listed('admin'), ['open']);
  assert.deepEqual(await listed('owner'), ['open']);
  assert.deepEqual(await listed('member'), []);
  assert.deepEqual(await listed(undefined), []);
});

test('an Admin\'s directory lists teammates\' open Agents in no Channel after the ones they reach otherwise', async () => {
  const admin = { ...fullMember, role: 'admin' as const };
  const teammates = agent('a_teammate_draft', { creatorMembershipId: 'creator', unplacedDmAccess: 'creator_and_admins' });
  const own = agent('b_own_draft', { creatorMembershipId: admin.membershipId, unplacedDmAccess: 'creator_and_admins' });
  const published = agent('c_published');
  const listed = await listPrivatelyUsableAgents({
    agents: [teammates, own, published],
    workspaceId: 'T1',
    grants: [grant(published.id, 'C_PUBLIC')],
    actor: admin,
    transport: transport({ channels: { C_PUBLIC: channel('C_PUBLIC') } }),
  });
  assert.deepEqual(listed.agents.map(({ id }) => id), ['b_own_draft', 'c_published', 'a_teammate_draft']);
});

test('directory access excludes guests and Slack Connect actors without reading Slack facts', async () => {
  const calls: string[] = [];
  for (const actor of [
    { fullMember: false, slackUserId: 'U_GUEST' },
    { fullMember: false, slackUserId: 'U_CONNECT' },
  ]) {
    assert.deepEqual(await listPrivatelyUsableAgents({
      agents: [agent('public')],
      workspaceId: 'T1',
      grants: [grant('public', 'C_PUBLIC')],
      actor,
      transport: transport({
        calls,
        channels: { C_PUBLIC: channel('C_PUBLIC') },
      }),
    }), { agents: [], incomplete: false, visibleChannels: new Map() });
  }
  assert.deepEqual(calls, []);
});

test('directory fact collection deduplicates Channel lookups and member traversal', async () => {
  const alpha = agent('alpha');
  const beta = agent('beta');
  const calls: string[] = [];
  const visible = await listPrivatelyUsableAgents({
    agents: [beta, alpha],
    workspaceId: 'T1',
    grants: [grant(alpha.id, 'C_SHARED'), grant(beta.id, 'C_SHARED')],
    actor: fullMember,
    transport: transport({
      calls,
      channels: { C_SHARED: channel('C_SHARED', { private: true }) },
      memberChannels: new Set(['C_SHARED']),
    }),
  });

  assert.deepEqual(visible.agents.map(({ id }) => id), [alpha.id, beta.id]);
  assert.deepEqual(calls, ['lookup:C_SHARED', 'member-channels']);
});

test('large directories use one bounded traversal and target only unresolved grants', async () => {
  const agents = Array.from({ length: 8 }, (_, index) => agent(`agent_${index}`));
  const grants = agents.map((item, index) => grant(item.id, `C${index}`));
  const calls: string[] = [];
  const directoryChannels = grants.slice(0, 7).map(({ channelId }) => channel(channelId));
  const visible = await listPrivatelyUsableAgents({
    agents,
    workspaceId: 'T1',
    grants,
    actor: fullMember,
    transport: transport({
      calls,
      directory: { channels: directoryChannels, truncated: true },
      channels: { C7: channel('C7') },
    }),
  });

  assert.equal(visible.agents.length, 8);
  assert.deepEqual(calls, ['directory', 'lookup:C7']);
});

test('a directory says it is incomplete when Slack could not confirm an Agent the person may use', async () => {
  const shown = agent('shown');
  const unconfirmed = agent('unconfirmed');
  const elsewhere = agent('elsewhere');
  const listed = await listPrivatelyUsableAgents({
    agents: [shown, unconfirmed, elsewhere],
    workspaceId: 'T1',
    grants: [grant(shown.id, 'C_PUBLIC'), grant(unconfirmed.id, 'C_DOWN'), grant(elsewhere.id, 'C_SECRET')],
    actor: fullMember,
    transport: transport({
      channels: {
        C_PUBLIC: channel('C_PUBLIC'),
        C_DOWN: new SlackTransportError('conversations.info', 'ratelimited'),
        C_SECRET: channel('C_SECRET', { private: true }),
      },
      memberChannels: new Set(),
    }),
  });
  assert.deepEqual(listed, { agents: [shown], incomplete: true, visibleChannels: new Map([[shown.id, 'C_PUBLIC']]) });

  // An Agent the person is denied is left out without making the list incomplete.
  const denied = await listPrivatelyUsableAgents({
    agents: [shown, elsewhere],
    workspaceId: 'T1',
    grants: [grant(shown.id, 'C_PUBLIC'), grant(elsewhere.id, 'C_SECRET')],
    actor: fullMember,
    transport: transport({
      channels: { C_PUBLIC: channel('C_PUBLIC'), C_SECRET: channel('C_SECRET', { private: true }) },
      memberChannels: new Set(),
    }),
  });
  assert.deepEqual(denied, { agents: [shown], incomplete: false, visibleChannels: new Map([[shown.id, 'C_PUBLIC']]) });
});

test('each usable Agent names one Channel the person can see, from the facts already read', async () => {
  const mixed = agent('mixed');
  const memberPrivate = agent('member_private');
  const creatorOnly = agent('creator_only', { creatorMembershipId: fullMember.membershipId });
  const outsiderPrivate = agent('outsider_private');
  const calls: string[] = [];
  const listed = await listPrivatelyUsableAgents({
    agents: [mixed, memberPrivate, creatorOnly, outsiderPrivate],
    workspaceId: 'T1',
    grants: [
      // Private first, so the public Channel wins by rule, not by order.
      grant(mixed.id, 'C_SECRET'),
      grant(mixed.id, 'C_PUBLIC'),
      grant(memberPrivate.id, 'C_SECRET'),
      grant(memberPrivate.id, 'C_TEAM'),
      grant(outsiderPrivate.id, 'C_SECRET'),
    ],
    actor: fullMember,
    transport: transport({
      calls,
      channels: {
        C_PUBLIC: channel('C_PUBLIC'),
        C_SECRET: channel('C_SECRET', { private: true }),
        C_TEAM: channel('C_TEAM', { private: true }),
      },
      memberChannels: new Set(['C_TEAM']),
    }),
  });

  assert.deepEqual(listed.agents.map(({ id }) => id), [creatorOnly.id, memberPrivate.id, mixed.id]);
  assert.deepEqual(listed.visibleChannels, new Map([
    [memberPrivate.id, 'C_TEAM'],
    [mixed.id, 'C_PUBLIC'],
  ]), 'a public Channel first, else a private one the person is in; never a private one they are not in');
  assert.deepEqual(
    calls.sort(),
    ['lookup:C_PUBLIC', 'lookup:C_SECRET', 'lookup:C_TEAM', 'member-channels'],
    'no Slack call beyond the ones access already makes',
  );
});

// Defect caught: Chickpea's welcome linking a Channel the person may not be
// able to open: an archived one, one Chickpea left, or one Slack cannot read.
test('an Agent never names an archived Channel, one Chickpea left, or one Slack cannot read', async () => {
  const archivedFirst = agent('archived_first');
  const leftPublic = agent('left_public');
  const unreadable = agent('unreadable');
  const listed = await listPrivatelyUsableAgents({
    agents: [archivedFirst, leftPublic, unreadable],
    workspaceId: 'T1',
    grants: [
      grant(archivedFirst.id, 'C_ARCHIVED'),
      grant(archivedFirst.id, 'C_PUBLIC'),
      grant(leftPublic.id, 'C_LEFT'),
      grant(leftPublic.id, 'C_TEAM'),
      grant(unreadable.id, 'C_GONE'),
      grant(unreadable.id, 'C_PUBLIC'),
    ],
    actor: fullMember,
    transport: transport({
      channels: {
        C_ARCHIVED: channel('C_ARCHIVED', { archived: true }),
        C_PUBLIC: channel('C_PUBLIC'),
        C_LEFT: channel('C_LEFT', { member: false }),
        C_TEAM: channel('C_TEAM', { private: true }),
      },
      // The person is still in the archived Channel and the one Chickpea left.
      memberChannels: new Set(['C_ARCHIVED', 'C_LEFT', 'C_TEAM']),
    }),
  });

  assert.deepEqual(listed.agents.map(({ id }) => id), [archivedFirst.id, leftPublic.id, unreadable.id]);
  assert.deepEqual(listed.visibleChannels, new Map([
    [archivedFirst.id, 'C_PUBLIC'],
    [leftPublic.id, 'C_TEAM'],
    [unreadable.id, 'C_PUBLIC'],
  ]));
});

test('a public Agent names its Channel without reading the person\'s Channels', async () => {
  const shown = agent('shown');
  const calls: string[] = [];
  const listed = await listPrivatelyUsableAgents({
    agents: [shown],
    workspaceId: 'T1',
    grants: [grant(shown.id, 'C_PUBLIC')],
    actor: fullMember,
    transport: transport({ calls, channels: { C_PUBLIC: channel('C_PUBLIC') } }),
  });
  assert.deepEqual(listed.visibleChannels, new Map([[shown.id, 'C_PUBLIC']]));
  assert.deepEqual(calls, ['lookup:C_PUBLIC']);
});

test('Slack fact failures emit sanitized unavailable diagnostics', async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...values: unknown[]) => {
    warnings.push(values.map(String).join(' '));
  });
  const selected = agent('private');
  const grants = [grant(selected.id, 'C_PRIVATE')];

  await resolvePrivateAgentAccess({
    agent: selected,
    workspaceId: 'T1',
    grants,
    actor: fullMember,
    transport: transport({
      channels: {
        C_PRIVATE: new SlackTransportError('conversations.info', 'ratelimited'),
      },
    }),
  });
  await resolvePrivateAgentAccess({
    agent: selected,
    workspaceId: 'T1',
    grants,
    actor: fullMember,
    transport: transport({
      channels: { C_PRIVATE: channel('C_PRIVATE', { private: true }) },
      memberChannels: new SlackTransportError('users.conversations', 'service_unavailable'),
    }),
  });
  const directoryAgents = Array.from({ length: 8 }, (_, index) => agent(`directory_${index}`));
  const directoryGrants = directoryAgents.map((item, index) => grant(item.id, `C${index}`));
  await listPrivatelyUsableAgents({
    agents: directoryAgents,
    workspaceId: 'T1',
    grants: directoryGrants,
    actor: fullMember,
    transport: transport({
      directory: new SlackTransportError('conversations.list', 'request_timeout'),
      channels: Object.fromEntries(directoryGrants.map(({ channelId }) => [
        channelId,
        channel(channelId),
      ])),
    }),
  });

  assert.match(warnings.join('\n'), /placement facts unavailable \(conversations\.info:ratelimited\)/);
  assert.match(
    warnings.join('\n'),
    /member-channels facts unavailable \(users\.conversations:service_unavailable\)/,
  );
  assert.match(
    warnings.join('\n'),
    /directory facts unavailable \(conversations\.list:request_timeout\)/,
  );
  assert.doesNotMatch(warnings.join('\n'), /C_PRIVATE|U1|member_1/);
});

for (const failure of ['placement', 'membership'] as const) {
  test(`unexpected ${failure} errors do not expose private text in diagnostics`, async (t) => {
    const warnings: string[] = [];
    t.mock.method(console, 'warn', (...values: unknown[]) => {
      warnings.push(values.map(String).join(' '));
    });
    const selected = agent('private');
    const privateError = new Error('C_PRIVATE U1 member_1 private conversation content');
    const result = await resolvePrivateAgentAccess({
      agent: selected,
      workspaceId: 'T1',
      grants: [grant(selected.id, 'C_PRIVATE')],
      actor: fullMember,
      transport: transport({
        channels: {
          C_PRIVATE: failure === 'placement'
            ? privateError
            : channel('C_PRIVATE', { private: true }),
        },
        memberChannels: privateError,
      }),
    });

    assert.deepEqual(result, { status: 'unavailable', audience: 'unavailable' });
    assert.doesNotMatch(warnings.join('\n'), /C_PRIVATE|U1|member_1|private conversation content/);
  });
}

test('in a group DM only an Agent every workspace member may use answers, whoever asks', async () => {
  const creator = { ...fullMember, membershipId: 'creator' };
  const workspaceWide = agent('public');
  const publicPlacement = {
    grants: [grant(workspaceWide.id, 'C_PUBLIC')],
    transport: transport({ channels: { C_PUBLIC: channel('C_PUBLIC') } }),
  };
  assert.deepEqual(await resolveTurnAgentAccess({
    agent: workspaceWide, workspaceId: 'T1', actor: creator, conversation: 'mpim', ...publicPlacement,
  }), { status: 'allowed', audience: 'workspace_members' });
  assert.deepEqual(await resolveTurnAgentAccess({
    agent: workspaceWide, workspaceId: 'T1', actor: { ...creator, fullMember: false }, conversation: 'mpim', ...publicPlacement,
  }), { status: 'denied', audience: 'workspace_members' }, 'the asker must still be a full member');

  // Its creator, or a member of its private Channel, may use it privately,
  // but the group DM's other people may not: it does not answer there.
  const creatorOnly = agent('unplaced', { creatorMembershipId: 'creator' });
  assert.deepEqual(await resolveTurnAgentAccess({
    agent: creatorOnly, workspaceId: 'T1', grants: [], actor: creator, transport: transport(), conversation: 'im',
  }), { status: 'allowed', audience: 'creator_only' });
  assert.deepEqual(await resolveTurnAgentAccess({
    agent: creatorOnly, workspaceId: 'T1', grants: [], actor: creator, transport: transport(), conversation: 'mpim',
  }), { status: 'denied', audience: 'creator_only' });
  const openToAdmins = agent('open', { creatorMembershipId: 'creator', unplacedDmAccess: 'creator_and_admins' });
  const admin = { ...fullMember, membershipId: 'admin', role: 'admin' } as const;
  assert.deepEqual(await resolveTurnAgentAccess({
    agent: openToAdmins, workspaceId: 'T1', grants: [], actor: admin, transport: transport(), conversation: 'im',
  }), { status: 'allowed', audience: 'creator_and_admins' });
  for (const actor of [admin, creator]) {
    assert.deepEqual(await resolveTurnAgentAccess({
      agent: openToAdmins, workspaceId: 'T1', grants: [], actor, transport: transport(), conversation: 'mpim',
    }), { status: 'denied', audience: 'creator_and_admins' });
  }

  const privateOnly = agent('private');
  const calls: string[] = [];
  assert.deepEqual(await resolveTurnAgentAccess({
    agent: privateOnly,
    workspaceId: 'T1',
    grants: [grant(privateOnly.id, 'C_PRIVATE')],
    actor: creator,
    transport: transport({
      channels: { C_PRIVATE: channel('C_PRIVATE', { private: true }) },
      memberChannels: new Set(['C_PRIVATE']),
      calls,
    }),
    conversation: 'mpim',
  }), { status: 'denied', audience: 'private_channel_members' });
  assert.deepEqual(calls, ['lookup:C_PRIVATE'], 'whose private Channels the asker is in does not matter here');

  // A placement Slack cannot vouch for right now is not a refusal under the group DM rule.
  assert.deepEqual(await resolveTurnAgentAccess({
    agent: workspaceWide, workspaceId: 'T1', actor: creator, conversation: 'mpim',
    grants: [grant(workspaceWide.id, 'C_PUBLIC')], transport: transport(),
  }), { status: 'unavailable', audience: 'unavailable' });
});
