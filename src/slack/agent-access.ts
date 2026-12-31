import { errorFacts } from '../observability/error-facts.ts';
import {
  unplacedDmAccessOf,
  type AgentChannelGrant,
  type AgentUnplacedDmAccess,
  type CustomAgentConfig,
} from '../config/types.ts';
import type { OrganizationRole } from '../identity/types.ts';
import type { SlackConversationKind } from './thread-key.ts';
import {
  SlackTransportError,
  type SlackChannel,
  type SlackTransport,
} from './transport/types.ts';

export type PrivateAgentAudience =
  | 'workspace_members'
  | 'private_channel_members'
  | AgentUnplacedDmAccess
  | 'unavailable';

export type PrivateAgentAccessResult = {
  status: 'allowed' | 'denied' | 'unavailable';
  audience: PrivateAgentAudience;
};

export interface PrivateAgentActor {
  fullMember: boolean;
  membershipId?: string;
  role?: OrganizationRole;
  slackUserId?: string;
}

/** The Slack facts one Agent's access is decided from: its placed Channels, and the person's. */
export type PrivateAgentPlacementFacts = Pick<SlackTransport, 'lookupChannel' | 'listMemberChannels'>;

/**
 * Whether Slack shows a person a Channel: `shown` for a public one, or a
 * private one they are in; `unavailable` when Slack could not answer.
 */
export type MemberChannelView = 'shown' | 'hidden' | 'unavailable';

// A Web turn uses the selected Agent's live app only for placement. Open it
// at the first Channel lookup and share it only within this access decision.
export type AgentPlacementSource = PrivateAgentPlacementFacts | ((agent: CustomAgentConfig) => Promise<PrivateAgentPlacementFacts>);

function placementFactsFor(agent: CustomAgentConfig, source: AgentPlacementSource): PrivateAgentPlacementFacts {
  if (typeof source !== 'function') return source;
  let pending: Promise<PrivateAgentPlacementFacts> | undefined;
  const resolve = () => pending ??= source(agent);
  return {
    lookupChannel: async id => (await resolve()).lookupChannel(id),
    listMemberChannels: async id => (await resolve()).listMemberChannels(id),
  };
}

interface PrivateAgentAccessInput<Actor = PrivateAgentActor> {
  agent: CustomAgentConfig;
  workspaceId: string;
  grants: readonly AgentChannelGrant[];
  actor: Actor;
  transport: AgentPlacementSource;
}

interface PrivateAgentAudienceInput {
  agent: CustomAgentConfig;
  workspaceId: string;
  grants: readonly AgentChannelGrant[];
  transport?: AgentPlacementSource;
}

interface PrivateAgentDirectoryInput {
  agents: readonly CustomAgentConfig[];
  workspaceId: string;
  grants: readonly AgentChannelGrant[];
  actor: PrivateAgentActor;
  /** Without a Channel directory, every placed Channel is read with its own lookup. */
  transport: PrivateAgentPlacementFacts & Partial<Pick<SlackTransport, 'listChannels'>>;
}

interface PlacementState {
  activeGrantCount: number;
  verifiedPublicChannelIds: ReadonlySet<string>;
  verifiedPrivateChannelIds: ReadonlySet<string>;
  unavailable: boolean;
}

const DIRECTORY_CROSSOVER = 8;

/** Resolve one selected user-created Agent without inspecting unrelated Agents. */
export async function resolvePrivateAgentAccess(
  input: PrivateAgentAccessInput<PrivateAgentActor | Promise<PrivateAgentActor | undefined>>,
): Promise<PrivateAgentAccessResult> {
  const grants = activeAgentGrants(input);
  const transport = placementFactsFor(input.agent, input.transport);
  // Web Chat can check the person and the Agent's Channels together.
  // Only an eligible person may need a lookup of their private Channels.
  const [actor, facts] = await Promise.all([
    input.actor,
    collectTargetedFacts(grants.map(({ channelId }) => channelId), transport),
  ]);
  if (!actor) return { status: 'unavailable', audience: 'unavailable' };
  const placement = placementState(grants, facts);
  const memberChannels = actor.fullMember && actor.slackUserId &&
      placement.verifiedPublicChannelIds.size === 0 && placement.verifiedPrivateChannelIds.size > 0
    ? await listMemberChannels(transport, actor.slackUserId)
    : undefined;
  return evaluateAccess(input.agent, actor, placement, memberChannels);
}

/** Slack's view of these Channels for one person, read the way Agent placement is. */
export async function memberChannelViews(
  channelIds: readonly string[],
  slackUserId: string,
  transport: PrivateAgentPlacementFacts,
): Promise<ReadonlyMap<string, MemberChannelView>> {
  const facts = await collectTargetedFacts(channelIds, transport);
  const memberChannels = [...facts.values()].some((channel) => channel?.private)
    ? await listMemberChannels(transport, slackUserId)
    : undefined;
  return new Map(channelIds.map((channelId) => {
    const channel = facts.get(channelId);
    if (!channel) return [channelId, 'unavailable'];
    if (channel.archived) return [channelId, 'hidden'];
    if (!channel.private) return [channelId, 'shown'];
    if (!memberChannels) return [channelId, 'unavailable'];
    return [channelId, channel.member && memberChannels.has(channelId) ? 'shown' : 'hidden'];
  }));
}

/**
 * Private use of one user Agent for one turn. A group DM's answer reaches
 * everyone in it, and nothing records who may use an Agent there, so only an
 * Agent every workspace member may use answers in one. Elsewhere the asker's
 * own private use decides.
 */
export async function resolveTurnAgentAccess(
  input: PrivateAgentAccessInput & { conversation: SlackConversationKind },
): Promise<PrivateAgentAccessResult> {
  if (input.conversation !== 'mpim') return resolvePrivateAgentAccess(input);
  const audience = await resolvePrivateAgentAudience(input);
  const status = audience === 'unavailable'
    ? 'unavailable'
    : audience === 'workspace_members' && input.actor.fullMember ? 'allowed' : 'denied';
  return { status, audience };
}

/** Whether an Agent answers in group DMs, by the rule resolveTurnAgentAccess applies to each turn. */
export type GroupDmEligibility = 'eligible' | 'not_eligible' | 'unknown';

export async function resolveGroupDmEligibility(
  input: PrivateAgentAudienceInput,
): Promise<GroupDmEligibility> {
  if (!agentIsEligible(input.agent)) return 'not_eligible';
  const audience = await resolvePrivateAgentAudience(input);
  if (audience === 'workspace_members') return 'eligible';
  return audience === 'unavailable' ? 'unknown' : 'not_eligible';
}

/** Derive the non-sensitive audience explanation used by Agent Admin. */
export async function resolvePrivateAgentAudience(
  input: PrivateAgentAudienceInput,
): Promise<PrivateAgentAudience> {
  if (!agentIsEligible(input.agent)) return 'unavailable';
  const grants = activeAgentGrants(input);
  if (grants.length === 0) return unplacedDmAccessOf(input.agent);
  if (!input.transport) return 'unavailable';
  const transport = placementFactsFor(input.agent, input.transport);
  const facts = await collectTargetedFacts(grants.map(({ channelId }) => channelId), transport);
  return audienceForPlacement(placementState(grants, facts));
}

/**
 * The Agents one person may use, from one fact snapshot for this interaction.
 * `incomplete`: Slack could not confirm some Agent's placement or the
 * person's Channels, so an Agent they may use can be missing.
 */
export interface PrivatelyUsableAgents {
  agents: CustomAgentConfig[];
  incomplete: boolean;
  /**
   * Agent id to one Channel it answers in that this person can see: a public
   * one, else a private one they are in. Absent for an Agent placed in none.
   */
  visibleChannels: ReadonlyMap<string, string>;
}

/** Resolve the App Home directory with one fact snapshot for this interaction. */
export async function listPrivatelyUsableAgents(
  input: PrivateAgentDirectoryInput,
): Promise<PrivatelyUsableAgents> {
  if (!input.actor.fullMember) return { agents: [], incomplete: false, visibleChannels: new Map() };
  const agents = input.agents
    .filter(agentIsEligible)
    .sort((left, right) => left.name.localeCompare(right.name));
  const agentIds = new Set(agents.map(({ id }) => id));
  const grants = input.grants.filter((grant) =>
    grant.workspaceId === input.workspaceId &&
    grant.status === 'active' &&
    agentIds.has(grant.agentId)
  );
  const grantsByAgent = new Map<string, AgentChannelGrant[]>();
  for (const grant of grants) {
    const agentGrants = grantsByAgent.get(grant.agentId) ?? [];
    agentGrants.push(grant);
    grantsByAgent.set(grant.agentId, agentGrants);
  }
  const facts = await collectDirectoryFacts(grants, input.transport);
  const placements = new Map<string, PlacementState>();
  for (const agent of agents) {
    placements.set(agent.id, placementState(
      grantsByAgent.get(agent.id) ?? [],
      facts,
    ));
  }

  const privateMembershipNeeded = [...placements.values()].some((placement) =>
    placement.verifiedPublicChannelIds.size === 0 && placement.verifiedPrivateChannelIds.size > 0
  );
  const memberChannels = privateMembershipNeeded && input.actor.slackUserId
    ? await listMemberChannels(input.transport, input.actor.slackUserId)
    : undefined;

  const usable: CustomAgentConfig[] = [];
  // Owners and Admins reach every open Agent still in no Channel. Listed last,
  // teammates' unfinished Agents never push published ones out of a capped directory.
  const reachedAsOwnerOrAdmin: CustomAgentConfig[] = [];
  const visibleChannels = new Map<string, string>();
  let incomplete = false;
  for (const agent of agents) {
    const placement = placements.get(agent.id)!;
    const { status } = evaluateAccess(agent, input.actor, placement, memberChannels);
    if (status === 'allowed') {
      const asOwnerOrAdmin = placement.activeGrantCount === 0 && agent.creatorMembershipId !== input.actor.membershipId;
      (asOwnerOrAdmin ? reachedAsOwnerOrAdmin : usable).push(agent);
      const channelId = visibleChannelId(placement, memberChannels);
      if (channelId) visibleChannels.set(agent.id, channelId);
    } else if (status === 'unavailable') incomplete = true;
  }
  return { agents: [...usable, ...reachedAsOwnerOrAdmin], incomplete, visibleChannels };
}

/** From facts already read: a verified public Channel, else a verified private one the person is in. */
function visibleChannelId(
  placement: PlacementState,
  memberChannels: ReadonlySet<string> | undefined,
): string | undefined {
  const [publicChannelId] = placement.verifiedPublicChannelIds;
  return publicChannelId ??
    [...placement.verifiedPrivateChannelIds].find((channelId) => memberChannels?.has(channelId));
}

function activeAgentGrants(input: {
  agent: CustomAgentConfig;
  workspaceId: string;
  grants: readonly AgentChannelGrant[];
}): AgentChannelGrant[] {
  if (!agentIsEligible(input.agent)) return [];
  return input.grants.filter((grant) =>
    grant.workspaceId === input.workspaceId &&
    grant.agentId === input.agent.id &&
    grant.status === 'active'
  );
}

function agentIsEligible(agent: CustomAgentConfig): boolean {
  return agent.kind === 'user' && agent.enabled &&
    agent.lifecycle !== 'draft' && agent.lifecycle !== 'archived';
}

async function collectTargetedFacts(
  channelIds: readonly string[],
  transport: Pick<SlackTransport, 'lookupChannel'>,
): Promise<ReadonlyMap<string, SlackChannel | undefined>> {
  const facts = new Map<string, SlackChannel | undefined>();
  let firstFailure: unknown;
  let failed = false;
  await Promise.all([...new Set(channelIds)].map(
    async (channelId) => {
      try {
        const channel = await transport.lookupChannel(channelId);
        facts.set(channelId, channel.id === channelId ? channel : undefined);
      } catch (error) {
        if (!failed) firstFailure = error;
        failed = true;
        facts.set(channelId, undefined);
      }
    },
  ));
  if (failed) logUnavailableFacts('placement', firstFailure);
  return facts;
}

async function collectDirectoryFacts(
  grants: readonly AgentChannelGrant[],
  transport: PrivateAgentDirectoryInput['transport'],
): Promise<ReadonlyMap<string, SlackChannel | undefined>> {
  const channelIds = [...new Set(grants.map(({ channelId }) => channelId))];
  if (channelIds.length < DIRECTORY_CROSSOVER || !transport.listChannels) {
    return collectTargetedFacts(channelIds, transport);
  }

  const wanted = new Set(channelIds);
  const facts = new Map<string, SlackChannel | undefined>();
  try {
    const directory = await transport.listChannels();
    for (const channel of directory.channels) {
      if (wanted.has(channel.id)) facts.set(channel.id, channel);
    }
  } catch (error) {
    logUnavailableFacts('directory', error);
    // Targeted lookups below recover any placement Slack can still verify.
  }

  const targeted = await collectTargetedFacts(
    channelIds.filter((channelId) => !facts.has(channelId)),
    transport,
  );
  for (const [channelId, channel] of targeted) facts.set(channelId, channel);
  return facts;
}

function placementState(
  grants: readonly AgentChannelGrant[],
  facts: ReadonlyMap<string, SlackChannel | undefined>,
): PlacementState {
  const verifiedPublicChannelIds = new Set<string>();
  const verifiedPrivateChannelIds = new Set<string>();
  let unavailable = false;
  for (const grant of grants) {
    const channel = facts.get(grant.channelId);
    if (!channel || channel.archived || !channel.member) {
      unavailable = true;
      continue;
    }
    if (channel.private) verifiedPrivateChannelIds.add(channel.id);
    else verifiedPublicChannelIds.add(channel.id);
  }
  return {
    activeGrantCount: grants.length,
    verifiedPublicChannelIds,
    verifiedPrivateChannelIds,
    unavailable,
  };
}

function audienceForPlacement(placement: PlacementState): PrivateAgentAudience {
  if (placement.verifiedPublicChannelIds.size > 0) return 'workspace_members';
  if (placement.unavailable) return 'unavailable';
  if (placement.verifiedPrivateChannelIds.size > 0) return 'private_channel_members';
  return 'unavailable';
}

/** The person's Channels, or undefined when Slack could not list them. */
async function listMemberChannels(
  transport: Pick<SlackTransport, 'listMemberChannels'>,
  slackUserId: string,
): Promise<ReadonlySet<string> | undefined> {
  try {
    return await transport.listMemberChannels(slackUserId);
  } catch (error) {
    logUnavailableFacts('member-channels', error);
    return undefined;
  }
}

function evaluateAccess(
  agent: CustomAgentConfig,
  actor: PrivateAgentActor,
  placement: PlacementState,
  memberChannels: ReadonlySet<string> | undefined,
): PrivateAgentAccessResult {
  if (!agentIsEligible(agent)) return { status: 'unavailable', audience: 'unavailable' };
  if (placement.verifiedPublicChannelIds.size > 0) {
    return {
      status: actor.fullMember ? 'allowed' : 'denied',
      audience: 'workspace_members',
    };
  }
  if (placement.verifiedPrivateChannelIds.size > 0) {
    if (!memberChannels) {
      return { status: 'unavailable', audience: 'unavailable' };
    }
    const isMember = [...placement.verifiedPrivateChannelIds].some((channelId) =>
      memberChannels.has(channelId)
    );
    if (actor.fullMember && isMember) {
      return { status: 'allowed', audience: 'private_channel_members' };
    }
    if (placement.unavailable) {
      return { status: 'unavailable', audience: 'unavailable' };
    }
    return { status: 'denied', audience: 'private_channel_members' };
  }
  if (placement.activeGrantCount === 0) {
    return {
      status: mayDmUnplacedAgent(agent, actor) ? 'allowed' : 'denied',
      audience: unplacedDmAccessOf(agent),
    };
  }
  return { status: 'unavailable', audience: 'unavailable' };
}

/** Whether a person may DM a user Agent that has no active Channel grant. A missing role is no Owner or Admin. */
export function mayDmUnplacedAgent(
  agent: Pick<CustomAgentConfig, 'creatorMembershipId' | 'unplacedDmAccess'>,
  actor: Pick<PrivateAgentActor, 'fullMember' | 'membershipId' | 'role'>,
): boolean {
  if (!actor.fullMember) return false;
  if (agent.creatorMembershipId && agent.creatorMembershipId === actor.membershipId) return true;
  return unplacedDmAccessOf(agent) === 'creator_and_admins' &&
    (actor.role === 'owner' || actor.role === 'admin');
}

export function logUnavailableFacts(
  category: 'placement' | 'directory' | 'member-channels' | 'transport',
  error: unknown,
): void {
  const facts = errorFacts(error);
  const reason = error instanceof SlackTransportError
    ? `${facts.operation ?? 'unknown'}:${facts.slackErrorCode ?? 'unknown'}`
    : 'unexpected_error';
  console.warn(`[chickpea] Agent private-use ${category} facts unavailable (${reason})`);
}
