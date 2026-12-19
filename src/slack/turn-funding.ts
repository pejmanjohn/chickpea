import { forbidsOrdinaryCredentials } from '../config/model-access.ts';
import type { TurnPayer } from './turn-payer.ts';
import { classifySlackInteraction, classifySlackManagementApproval, resolveImmediateSlackInteractionIntent } from './interaction-intent.ts';
import type { ConfigStore } from '../config/store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';

export async function jobFunding(env: PlatformEnv | undefined, { agentId }: ResolvedAssignment, config?: ConfigStore) {
  const store = config ?? (await import('../config/state-backend.ts')).getConfigStore(env);
  return store.getAgentFunding(agentId);
}

export function fundedAssignment(assignment: ResolvedAssignment, model: string) {
  const { modelCredential, ...rest } = assignment;
  return { ...rest, model, modelAttribution: { source: 'pinned' as const, providerId: model.split('/')[0]! } };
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
    approve: async () => ({ approval: 'other', failed: false }),
  };
}

export async function mayJudgeReplacement(config: Pick<ConfigStore, 'getAgentFunding'>, agentId: string) {
  return !forbidsOrdinaryCredentials({ funding: await config.getAgentFunding(agentId) }, 'intent');
}
