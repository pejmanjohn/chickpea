/**
 * Journeys at Try exactly as v0.1.46 stored them, at each position of its two
 * optional steps (Slack apps, then Connect GitHub). This code no longer offers
 * either step; every one of these must still read and land on Connect agent.
 */
function v0146Journey(steps: { slackAppsStepAt?: number; githubStepAt?: number }): string {
  return JSON.stringify({
    version: 2,
    state: 'active',
    startedAt: 100,
    agentId: 'agent_chickpea',
    selectedWorkspaceId: 'T123',
    selectedProviderId: 'anthropic',
    selectedModelId: 'anthropic/claude-sonnet-5',
    trySlackUserId: 'U123',
    tryStartedAt: 300,
    ...steps,
  });
}

export const V0146_JOURNEYS = {
  'Slack apps step only': v0146Journey({ slackAppsStepAt: 310 }),
  'both step fields': v0146Journey({ slackAppsStepAt: 310, githubStepAt: 320 }),
  neither: v0146Journey({}),
  'a lone githubStepAt': v0146Journey({ githubStepAt: 320 }),
};

