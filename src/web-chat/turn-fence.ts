import type { SlackTurnAdmission, SlackWebAdmission } from '../channels/slack-admission-contract.ts';
import type { SlackTransport } from '../slack/transport/types.ts';
import { type WebChatAccess, type WebChatAccessInput, decideWebChatAccess } from './access.ts';
import type { WebChatStore } from './types.ts';

/**
 * The chat rule for an admission into a web conversation: a send, a press, a
 * modal submit, a setup wake or a follow-up. Slack is asked through the
 * installation's own transport, since the conversation's answers for no real
 * Channel. True leaves the authority the rule read on `web`, with the means
 * to decide it again; false leaves the refusal.
 */
export async function authorizeWebAdmission(
  admission: Pick<SlackTurnAdmission, 'turn' | 'stores' | 'execution' | 'webAgentId'>,
  web: SlackWebAdmission,
  installationTransport: SlackTransport,
): Promise<boolean> {
  const { turn, stores } = admission;
  const { conversation } = web;
  if (!conversation || conversation.agentId !== admission.webAgentId) {
    web.refusal = 'conversation_replaced';
    return false;
  }
  web.authorize = async () => {
    const decision = await decideWebChatAccess({
      workspaceId: turn.workspaceId,
      agentId: conversation.agentId,
      membershipId: conversation.membershipId,
      slackUserId: turn.userId,
      identity: stores.identity,
      config: stores.config,
      slackMember: (slackUserId) => installationTransport.lookupMember(slackUserId),
      placementFacts: admission.execution?.placementFacts ?? installationTransport,
    }).catch(() => undefined);
    if (decision?.access === 'allowed') {
      web.authority = decision.authority;
      delete web.refusal;
      return true;
    }
    web.refusal = decision?.access === 'denied' ? 'chat_unavailable' : 'unavailable';
    return false;
  };
  if (await web.authorize()) return true;
  console.warn(`[chickpea] web conversation admission refused (${web.refusal})`);
  return false;
}

/**
 * Whether a web turn may still run, asked again where it is dispatched,
 * repaired or reattached, and before its text is classified: its
 * conversation's generation is live, the turn is that conversation's
 * person's, and they pass the whole chat rule now. The store then checks, with
 * the generation, that the authority the rule read is unchanged. `denied`
 * ends the turn; `unavailable`, from a store or Slack that could not answer
 * or an authority that changed meanwhile, leaves it to be asked again.
 */
export async function authorizeWebTurn(input: {
  turn: { workspaceId: string; channelId: string; userId: string; actorMembershipId?: string };
  store: WebChatStore;
} & Pick<WebChatAccessInput, 'identity' | 'config' | 'slackMember' | 'placementFacts'>): Promise<WebChatAccess> {
  const { turn, store } = input;
  const target = { op: 'describe' as const, workspaceId: turn.workspaceId, channelId: turn.channelId };
  const refusal = (error: string): WebChatAccess => error === 'channel_not_found' ? 'denied' : 'unavailable';
  try {
    const described = await store.execute(target);
    if (!described.ok) return refusal(described.error);
    const { conversation } = described;
    if (conversation.slackUserId !== turn.userId) return 'denied';
    if (turn.actorMembershipId !== undefined && turn.actorMembershipId !== conversation.membershipId) return 'denied';
    const decision = await decideWebChatAccess({
      workspaceId: turn.workspaceId,
      agentId: conversation.agentId,
      membershipId: conversation.membershipId,
      slackUserId: conversation.slackUserId,
      identity: input.identity,
      config: input.config,
      slackMember: input.slackMember,
      placementFacts: input.placementFacts,
    });
    if (decision.access !== 'allowed') return decision.access;
    const unchanged = await store.execute({ ...target, authority: decision.authority });
    return unchanged.ok ? 'allowed' : refusal(unchanged.error);
  } catch {
    return 'unavailable';
  }
}
