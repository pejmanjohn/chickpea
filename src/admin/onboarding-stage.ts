import type { OnboardingJourney } from '../config/onboarding-state.ts';

export type OnboardingStage =
  | 'connect_slack'
  | 'choose_provider'
  | 'choose_model'
  | 'connect_agent'
  | 'agent_setup'
  | 'try'
  | 'complete';

/**
 * Where onboarding stands, from the journey and three facts the route reads
 * for the signed-in viewer. Never `slack_apps` or `connect_github`: a
 * journey stored at either retired step lands on Connect agent. An Owner who
 * skipped stays on Try even if an app connects later; the back link is how
 * they change their mind.
 */
export function onboardingStage(input: {
  journey: OnboardingJourney;
  slackConnected: boolean;
  /** hasShownOnboardingReply, or the teammate's reply: either completes onboarding. */
  replied: boolean;
  /** The viewer has a connected coding agent. */
  agentConnected: boolean;
}): OnboardingStage {
  const { journey } = input;
  if (journey.state === 'complete') return 'complete';
  if (!input.slackConnected) return 'connect_slack';
  if (!onboardingTryStarted(journey)) return journey.selectedProviderId ? 'choose_model' : 'choose_provider';
  if (input.replied) return 'complete';
  if (journey.connectAgentSkippedAt !== undefined) return 'try';
  return input.agentConnected ? 'agent_setup' : 'connect_agent';
}

/**
 * The model step is done: Try started in the person's DM. A journey that
 * reached a Channel Try before provider selection existed still chooses a
 * provider first, as it always has.
 */
export function onboardingTryStarted(journey: OnboardingJourney): journey is OnboardingJourney & {
  selectedWorkspaceId: string;
  selectedProviderId: NonNullable<OnboardingJourney['selectedProviderId']>;
  selectedModelId: string;
  trySlackUserId: string;
  tryStartedAt: number;
} {
  return Boolean(journey.selectedWorkspaceId && journey.selectedProviderId &&
    journey.selectedModelId && journey.trySlackUserId && journey.tryStartedAt);
}
