import type { ConfigStore } from '../config/store.ts';
import type { IdentityStore } from '../identity/types.ts';
import type { PrivateAgentPlacementFacts } from '../slack/agent-access.ts';
import { type WebChatAccess, resolveWebChatDmAccess } from './access.ts';
import type { WebChatStore } from './types.ts';

/**
 * Whether a web turn may still run, asked again where it is dispatched,
 * repaired or reattached: its conversation's generation is live, the turn is
 * that conversation's person's, their membership is active, and they may
 * still DM its Agent. `denied` ends the turn; `unavailable`, from a store or
 * Slack that could not answer, leaves it to be asked again.
 */
export async function authorizeWebTurn(input: {
  turn: { workspaceId: string; channelId: string; userId: string };
  store: WebChatStore;
  identity: Pick<IdentityStore, 'getMembership'>;
  config: Pick<ConfigStore, 'getAgent' | 'listAgentChannelGrants'>;
  placementFacts: PrivateAgentPlacementFacts;
}): Promise<WebChatAccess> {
  const { turn } = input;
  const described = await input.store.execute({ op: 'describe', workspaceId: turn.workspaceId, channelId: turn.channelId });
  if (!described.ok) return described.error === 'channel_not_found' ? 'denied' : 'unavailable';
  const { conversation } = described;
  if (conversation.slackUserId !== turn.userId) return 'denied';
  try {
    return await resolveWebChatDmAccess({
      workspaceId: turn.workspaceId,
      agentId: conversation.agentId,
      membershipId: conversation.membershipId,
      slackUserId: conversation.slackUserId,
      identity: input.identity,
      config: input.config,
      placementFacts: input.placementFacts,
    });
  } catch {
    return 'unavailable';
  }
}
