import { canEditAgent } from '../auth/permissions.ts';
import { UnknownAgentError } from '../config/errors.ts';
import type { ConfigStore } from '../config/store.ts';
import type { IdentityStore } from '../identity/types.ts';
import { type PrivateAgentPlacementFacts, resolvePrivateAgentAccess } from '../slack/agent-access.ts';
import type { SlackMember } from '../slack/transport/types.ts';
import { classifySlackUserForAdmission } from '../slack/user-classification.ts';
import { type WebChatAuthorityFacts, webChatAuthority, webChatMembershipIsActive } from './authority.ts';
import type { WebChatAuthority } from './types.ts';

/**
 * `unavailable` when Slack could not answer for the person or the Agent's
 * Channels: the caller retries, and never reads it as allowed. A store that cannot be read
 * throws, which a caller treats the same way.
 */
export type WebChatAccess = 'allowed' | 'denied' | 'unavailable';

export interface WebChatAccessInput {
  workspaceId: string;
  agentId: string;
  membershipId: string;
  slackUserId: string;
  identity: Pick<IdentityStore, 'getMembership' | 'getMembershipAccessOverlay' | 'resolveSlackIdentity'>;
  /** Slack's record of the person now, as ingress reads it; throws when Slack does not answer. */
  slackMember: (slackUserId: string) => Promise<SlackMember>;
  config: Pick<ConfigStore, 'getAgent' | 'listAgentChannelGrants'>;
  /** The installation's own Slack facts. A web conversation's client answers for no real Channel. */
  placementFacts: PrivateAgentPlacementFacts;
}

/**
 * A decision, with the local authority it read. Work is admitted, and a turn
 * dispatched, only while the store still reads the same.
 */
export interface WebChatAccessDecision {
  access: WebChatAccess;
  authority: WebChatAuthority;
}

/**
 * Whether the person may DM the Agent in Slack now, by the facts a Slack DM's
 * admission checks, read here without provisioning anyone: Slack's record of
 * the person is a full member of this workspace, that Slack user is linked to
 * this membership, the membership is active and not suspended, then the
 * Agent's DM setting and Channel placement. A guest, a deactivated or
 * suspended member, a mismatched pair, or an Agent that is gone, is denied.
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
  const linked = await input.identity.resolveSlackIdentity(input.workspaceId, input.slackUserId);
  const overlay = membership && await input.identity.getMembershipAccessOverlay(membership.id);
  const agent = await input.config.getAgent(input.agentId).catch((error: unknown) => {
    if (error instanceof UnknownAgentError) return undefined;
    throw error;
  });
  const grants = await input.config.listAgentChannelGrants(input.workspaceId);
  const facts: WebChatAuthorityFacts = {
    membershipId: input.membershipId,
    slackUserId: input.slackUserId,
    membership,
    overlay,
    linkedMembershipId: linked?.membership.id,
    agentId: input.agentId,
    agentRevision: agent?.revision,
    grants: grants.filter((grant) => grant.agentId === input.agentId)
      .map(({ channelId, status, revision }) => ({ channelId, status, revision: revision ?? 0 })),
  };
  const authority = webChatAuthority(facts);
  // An Agent that is off, a draft or archived answers nobody: that is a refusal, not Slack failing to answer.
  if (!membership || !webChatMembershipIsActive(facts) || !agent || !agent.enabled ||
      agent.lifecycle === 'draft' || agent.lifecycle === 'archived') {
    return { access: 'denied', mayEdit: false, authority };
  }
  const mayEdit = canEditAgent({ role: membership.role, membershipId: membership.id }, agent);
  const actor = async () => {
    let member: SlackMember;
    try {
      member = await input.slackMember(input.slackUserId);
    } catch {
      return undefined;
    }
    // No bot signs in to Admin, so the classifier is given none to tell apart from other bots.
    const fullMember = classifySlackUserForAdmission({ ...member, teamId: member.teamId }, input.workspaceId, '') === 'eligible_human';
    return { fullMember, membershipId: membership.id, role: membership.role, slackUserId: input.slackUserId };
  };
  const { status } = await resolvePrivateAgentAccess({
    agent,
    workspaceId: input.workspaceId,
    grants,
    actor: actor(),
    transport: input.placementFacts,
  });
  return { access: status, mayEdit, authority };
}
