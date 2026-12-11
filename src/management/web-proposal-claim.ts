import {
  BUILD_WEB_CONVERSATION_LEVEL,
  refuseWebProposal,
  WEB_TURN_NEEDS_LEVEL,
  webProposalConversation,
} from '../slack/web-conversation-support.ts';
import type { ManagementStore } from './store.ts';

type Claims = {
  claim: ManagementStore['claimChangeSetProposal'];
  reclaim: ManagementStore['reclaimChangeSetProposal'];
};

/**
 * How a proposal is claimed. One made in a web conversation goes through the
 * store's web claim, which checks the conversation's generation in the
 * claim's transaction; a build below the level a web turn needs, or a store
 * without that claim, applies none and refuses before anything is claimed.
 * Any other proposal is claimed as before.
 */
export function claimsWebProposal(
  store: Pick<ManagementStore, 'claimChangeSetProposal' | 'reclaimChangeSetProposal' | 'claimWebChangeSetProposal'>,
  origin: Parameters<typeof webProposalConversation>[0],
  approvalScopeKey: string | undefined,
  buildLevel = BUILD_WEB_CONVERSATION_LEVEL,
): Claims {
  const conversation = webProposalConversation(origin, approvalScopeKey);
  if (!conversation) {
    return {
      claim: (input) => store.claimChangeSetProposal(input),
      reclaim: (input) => store.reclaimChangeSetProposal(input),
    };
  }
  if (buildLevel < WEB_TURN_NEEDS_LEVEL) refuseWebProposal('this build applies none');
  if (!store.claimWebChangeSetProposal) refuseWebProposal('this store claims none');
  const claim = (input: Parameters<Claims['reclaim']>[0] | Parameters<Claims['claim']>[0]) =>
    store.claimWebChangeSetProposal!({ conversation, claim: input });
  return { claim, reclaim: claim };
}
