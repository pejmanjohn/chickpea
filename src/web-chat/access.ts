import { canEditAgent } from '../auth/permissions.ts';
import { UnknownAgentError } from '../config/errors.ts';
import type { ConfigStore } from '../config/store.ts';
import type { IdentityStore } from '../identity/types.ts';
import { type PrivateAgentPlacementFacts, resolvePrivateAgentAccess } from '../slack/agent-access.ts';
import { webChatAuthority } from './authority.ts';
import type { WebChatAuthority } from './types.ts';

/**
 * `unavailable` when Slack could not answer for the Agent's Channels: the
 * caller retries, and never reads it as allowed. A store that cannot be read
 * throws, which a caller treats the same way.
 */
export type WebChatAccess = 'allowed' | 'denied' | 'unavailable';

export interface WebChatAccessInput {
  workspaceId: string;
  agentId: string;
  membershipId: string;
  slackUserId: string;
  identity: Pick<IdentityStore, 'getMembership'>;
  config: Pick<ConfigStore, 'getAgent' | 'listAgentChannelGrants'>;
  /** The installation's own Slack facts. A web conversation's client answers for no real Channel. */
  placementFacts: PrivateAgentPlacementFacts;
}

/** A decision, with the local authority it read: a send is admitted only while the store still reads the same. */
export interface WebChatAccessDecision {
  access: WebChatAccess;
  authority: WebChatAuthority;
}

/**
 * Whether the person may DM the Agent in Slack now, by the evaluation a Slack
 * DM's admission runs: an active full member, and the Agent's DM setting and
 * Channel placement. A removed member, or an Agent that is gone, is denied.
 */
export async function resolveWebChatDmAccess(input: WebChatAccessInput): Promise<WebChatAccess> {
  return (await evaluate(input)).access;
}

/**
 * The chat rule: the person may open the Agent in Admin, which today means
 * they may edit it, and may DM it in Slack.
 */
export async function resolveWebChatAccess(input: WebChatAccessInput): Promise<WebChatAccess> {
  return (await decideWebChatAccess(input)).access;
}

/** The chat rule, with the authority it was decided from. */
export async function decideWebChatAccess(input: WebChatAccessInput): Promise<WebChatAccessDecision> {
  const { access, mayEdit, authority } = await evaluate(input);
  return { access: mayEdit ? access : 'denied', authority };
}

async function evaluate(input: WebChatAccessInput): Promise<WebChatAccessDecision & { mayEdit: boolean }> {
  const membership = await input.identity.getMembership(input.membershipId);
  const agent = await input.config.getAgent(input.agentId).catch((error: unknown) => {
    if (error instanceof UnknownAgentError) return undefined;
    throw error;
  });
  const grants = (await input.config.listAgentChannelGrants(input.workspaceId));
  const authority = webChatAuthority({
    membershipId: input.membershipId,
    membership,
    agentId: input.agentId,
    agentRevision: agent?.revision,
    grants: grants.filter((grant) => grant.agentId === input.agentId)
      .map(({ channelId, status, revision }) => ({ channelId, status, revision: revision ?? 0 })),
  });
  // An Agent that is off, a draft or archived answers nobody: that is a refusal, not Slack failing to answer.
  if (membership?.status !== 'active' || !agent || !agent.enabled ||
      agent.lifecycle === 'draft' || agent.lifecycle === 'archived') {
    return { access: 'denied', mayEdit: false, authority };
  }
  const { status } = await resolvePrivateAgentAccess({
    agent,
    workspaceId: input.workspaceId,
    grants,
    actor: { fullMember: true, membershipId: membership.id, role: membership.role, slackUserId: input.slackUserId },
    transport: input.placementFacts,
  });
  return {
    access: status,
    mayEdit: canEditAgent({ role: membership.role, membershipId: membership.id }, agent),
    authority,
  };
}
