import { canEditAgent } from '../auth/permissions.ts';
import { UnknownAgentError } from '../config/errors.ts';
import type { ConfigStore } from '../config/store.ts';
import type { IdentityStore } from '../identity/types.ts';
import { type PrivateAgentPlacementFacts, resolvePrivateAgentAccess } from '../slack/agent-access.ts';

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
  const { access, mayEdit } = await evaluate(input);
  return mayEdit ? access : 'denied';
}

async function evaluate(input: WebChatAccessInput): Promise<{ access: WebChatAccess; mayEdit: boolean }> {
  const membership = await input.identity.getMembership(input.membershipId);
  if (membership?.status !== 'active') return { access: 'denied', mayEdit: false };
  const agent = await input.config.getAgent(input.agentId).catch((error: unknown) => {
    if (error instanceof UnknownAgentError) return undefined;
    throw error;
  });
  if (!agent) return { access: 'denied', mayEdit: false };
  const { status } = await resolvePrivateAgentAccess({
    agent,
    workspaceId: input.workspaceId,
    grants: await input.config.listAgentChannelGrants(input.workspaceId),
    actor: { fullMember: true, membershipId: membership.id, role: membership.role, slackUserId: input.slackUserId },
    transport: input.placementFacts,
  });
  return { access: status, mayEdit: canEditAgent({ role: membership.role, membershipId: membership.id }, agent) };
}
