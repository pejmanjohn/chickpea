import type { OnboardingMilestone } from '../../config/onboarding-setup.ts';
import { isRecord } from '../../security/content-validation.ts';
import type { FiveZeroDeps } from './reads.ts';

/**
 * Tools whose successful result marks an onboarding milestone, by name. Each
 * reads the parsed result and never changes it: the note is a side effect
 * after the tool succeeds, so no descriptor, schema or result moves.
 */
const MILESTONE_OF_RESULT: Readonly<Record<string, (result: unknown) => OnboardingMilestone | undefined>> = {
  propose_agent: (result) => isRecord(result) && isRecord(result.create) && result.create.tool === 'create_agent'
    ? { kind: 'drafted' }
    : undefined,
  create_agent: (result) => isRecord(result) && result.status === 'done' && isRecord(result.agent) &&
      typeof result.agent.agentId === 'string'
    ? { kind: 'created', agentId: result.agent.agentId }
    : undefined,
  practice_agent: answeredRun,
  get_practice_run: answeredRun,
};

function answeredRun(result: unknown): OnboardingMilestone | undefined {
  return isRecord(result) && result.status === 'answered' ? { kind: 'practiced' } : undefined;
}

export function onboardingMilestoneOf(tool: string, result: unknown): OnboardingMilestone | undefined {
  return Object.hasOwn(MILESTONE_OF_RESULT, tool) ? MILESTONE_OF_RESULT[tool]!(result) : undefined;
}

/** Awaited, because a Worker may drop a floating promise; any failure is swallowed so the tool's result stands. */
export async function noteOnboardingMilestone(deps: FiveZeroDeps, tool: string, result: unknown): Promise<void> {
  const milestone = onboardingMilestoneOf(tool, result);
  if (!milestone) return;
  try {
    await deps.service.noteOnboardingMilestone(await deps.context(), milestone);
  } catch {
    // The companion is guidance only.
  }
}
