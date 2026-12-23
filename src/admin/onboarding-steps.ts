import { platformBilling } from '../config/platform-billing.ts';

export type OnboardingStepId = 'slack' | 'provider' | 'model' | 'agent' | 'try';

export interface OnboardingStep {
  id: OnboardingStepId;
  label: string;
  /** Under the label until the step is done. */
  note?: string;
}

/**
 * On Chickpea's models the bar is the three steps the sign-in and Add to
 * Slack pages show; with a provider and a model to choose, five.
 */
export function onboardingSteps(input: {
  selfHosted: boolean;
  onChickpeaModels: boolean;
}): OnboardingStep[] {
  return [
    { id: 'slack', label: input.selfHosted ? 'Connect Slack' : 'Add to Slack' },
    ...(input.onChickpeaModels ? [] : [
      { id: 'provider', label: 'Choose provider' },
      { id: 'model', label: 'Choose model' },
    ] as const),
    { id: 'agent', label: 'Connect agent', note: 'Optional' },
    { id: 'try', label: 'First teammate' },
  ];
}

const STAGE_STEPS: Readonly<Record<string, OnboardingStepId>> = {
  connect_slack: 'slack', choose_provider: 'provider', choose_model: 'model', connect_agent: 'agent', agent_setup: 'try', try: 'try',
};
const CHICKPEA_MODELS_STAGE_STEPS: Readonly<Record<string, OnboardingStepId>> = {
  ...STAGE_STEPS, choose_provider: 'slack', choose_model: 'slack',
};

/** The current step's index; `steps.length` once the journey is complete. Admin's script keeps the same table. */
export function onboardingStepIndex(steps: readonly OnboardingStep[], stage: unknown, onChickpeaModels: boolean): number {
  if (stage === 'complete') return steps.length;
  const table = onChickpeaModels ? CHICKPEA_MODELS_STAGE_STEPS : STAGE_STEPS;
  const id = (typeof stage === 'string' ? table[stage] : undefined) ?? 'slack';
  const index = steps.findIndex((step) => step.id === id);
  return index >= 0 ? index : steps.length - 1;
}

/** The bar the host's sign-in and Add to Slack pages draw, before Admin opens. */
export async function hostedSignUpOnboardingSteps(platformModelsOffered = platformBilling() !== undefined): Promise<OnboardingStep[]> {
  return onboardingSteps({
    selfHosted: false,
    onChickpeaModels: platformModelsOffered,
  });
}
