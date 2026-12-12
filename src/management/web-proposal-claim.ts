import { BUILD_WEB_CONVERSATION_LEVEL, WEB_TURN_NEEDS_LEVEL } from '../slack/web-conversation-support.ts';
import type { ManagementStore } from './store.ts';

export interface ProposalClaims {
  claim: ManagementStore['claimChangeSetProposal'];
  reclaim: ManagementStore['reclaimChangeSetProposal'];
}

/**
 * How a proposal made in a web conversation is claimed: through the store's
 * web claim, which checks the conversation's generation in the claim's
 * transaction. A build below the level a web turn needs, or a store without
 * that claim, applies none and refuses before anything is claimed.
 */
export function webProposalClaims(
  store: Pick<ManagementStore, 'claimWebChangeSetProposal'>,
  conversation: { workspaceId: string; channelId: string },
  buildLevel = BUILD_WEB_CONVERSATION_LEVEL,
): ProposalClaims {
  if (buildLevel < WEB_TURN_NEEDS_LEVEL) refuseWebProposal('this build applies none');
  if (!store.claimWebChangeSetProposal) refuseWebProposal('this store claims none');
  const claim = (input: Parameters<ProposalClaims['reclaim']>[0] | Parameters<ProposalClaims['claim']>[0]) =>
    store.claimWebChangeSetProposal!({ conversation, claim: input });
  return { claim, reclaim: claim };
}

/**
 * Refuses a web conversation's proposal on a build or a store that applies
 * none. Not a ManagementError: nothing posts.
 */
function refuseWebProposal(reason: string): never {
  console.warn(`[chickpea] A management approval from a web conversation was refused: ${reason}`);
  throw new Error('This build cannot apply a change proposed in a web conversation.');
}
