import { stripResolvedSlackCommandAddress, type SlackCommandAddress } from './command-address.ts';
import type { NormalizedSlackTurn } from './types.ts';
import {
  classifySlackInteraction, classifySlackManagementApproval, resolveImmediateSlackInteractionIntent, type SlackManagementApproval,
} from './interaction-intent.ts';
// The routed group can address an approval just as it can a stop command.
// Keep the original message for storage and for an ordinary conversation turn.
export function approvalTurn(turn: NormalizedSlackTurn, address: SlackCommandAddress) {
  const text = stripResolvedSlackCommandAddress(turn.text, address);
  return text === turn.text ? turn : { ...turn, text };
}

// Called only after answersProposal has matched the requester's latest
// proposal. An exact approval works even later, before either judge runs.
// Match the whole reply. A condition, question or second request stays chat.
function latestProposalReply(text: string): SlackManagementApproval {
  const reply = text.trim().toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ');
  if (/^(?:yes|yep|yeah|ok|okay|sure|absolutely|agreed|approved|lgtm|👍|:\+1:)(?:,? please)?$/.test(reply)) return 'approve';
  if (/^(?:looks good|sounds good|perfect) (?:👍|:\+1:)$/.test(reply)) return 'approve';
  const action = reply.replace(/^(?:yes|yep|yeah|ok|okay|sure|looks good|sounds good|perfect)[,.]? (?:thanks,? |that's right,? )?/, '');
  if (/^(?:go ahead|go for it|ship it|do it|approved|make the change|apply (?:it|this|that|exactly that|(?:these|those|the) changes))$/.test(action)) return 'approve';
  if (/^(?:oui,? )?vas-y$/.test(reply)) return 'approve';
  if (/^(?:no|nope|no thanks|never mind|cancel|decline)$/.test(reply)) return 'decline';
  const refusal = reply.replace(/^(?:no thanks|no|nope|never mind),? /, '');
  if (/^(?:cancel (?:it|the change)|leave it(?: as is)?|do(?: not|n't) apply it|scrap it|not now|let's not do this|i changed my mind)$/.test(refusal)) return 'decline';
  return 'other';
}

/** Approval keywords are handled before this judge. An ambiguous answer grants nothing. */
export function admissionJudges(localOnly: boolean): {
  localOnly: boolean;
  classify: typeof classifySlackInteraction;
  approve: typeof classifySlackManagementApproval;
} {
  if (!localOnly) {
    return { localOnly: false, classify: classifySlackInteraction, approve: classifySlackManagementApproval };
  }
  return {
    localOnly: true,
    classify: async context => ({
      intent: resolveImmediateSlackInteractionIntent(context) ?? { disposition: 'ignore', reason: 'classifier_fallback' },
      failed: false,
    }),
    approve: async ({ text }) => ({ approval: latestProposalReply(text), failed: false }),
  };
}
