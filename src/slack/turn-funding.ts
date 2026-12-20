import { forbidsOrdinaryCredentials } from '../config/model-access.ts';
import { stripResolvedSlackCommandAddress, type SlackCommandAddress } from './command-address.ts';
import type { NormalizedSlackTurn } from './types.ts';
import type { TurnPayer } from './turn-payer.ts';
import {
  classifySlackInteraction, classifySlackManagementApproval, resolveImmediateSlackInteractionIntent, type SlackManagementApproval,
} from './interaction-intent.ts';
import type { ConfigStore } from '../config/store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';

export async function jobFunding(env: PlatformEnv | undefined, { agentId }: ResolvedAssignment, config?: ConfigStore) {
  const store = config ?? (await import('../config/state-backend.ts')).getConfigStore(env);
  return store.getAgentFunding(agentId);
}

export async function resolveFundedAssignment(assignment: ResolvedAssignment, model: string,
  store: Pick<ConfigStore, 'getWorkspaceInstallation' | 'getWorkspaceModelDefault'>, contract = assignment.runtimeContract) {
  if (assignment.agent.model) return fundedAssignment(assignment, model);
  const runtime = contract ?? (await store.getWorkspaceInstallation(assignment.workspaceId))?.runtimeContract;
  const workspace = runtime === 'chickpea-v1' ? await store.getWorkspaceModelDefault(assignment.workspaceId) : undefined;
  return fundedAssignment(assignment, model, workspace?.modelId ? { ...workspace, model: workspace.modelId } : {});
}

export function fundedAssignment(assignment: ResolvedAssignment, model: string,
  inherited: Pick<ResolvedAssignment, 'model' | 'effort'> = assignment) {
  const { modelCredential, effort: previous, ...rest } = assignment;
  const pair = assignment.agent.model ? { model: assignment.agent.model, effort: assignment.agent.modelEffort } : inherited;
  const effort = pair.model === model ? pair.effort : undefined;
  return { ...rest, model, ...(effort ? { effort } : {}), modelAttribution: { source: 'pinned' as const, providerId: model.split('/')[0]! } };
}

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
export function admissionJudges(payer: TurnPayer | undefined): {
  localOnly: boolean;
  classify: typeof classifySlackInteraction;
  approve: typeof classifySlackManagementApproval;
} {
  if (!forbidsOrdinaryCredentials({ payer }, 'intent')) {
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

export async function mayJudgeReplacement(config: Pick<ConfigStore, 'getAgentFunding'>, agentId: string) {
  return !forbidsOrdinaryCredentials({ funding: await config.getAgentFunding(agentId) }, 'intent');
}
