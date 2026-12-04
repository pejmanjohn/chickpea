import assert from 'node:assert/strict';
import { test } from 'node:test';

import { onboardingStage, type OnboardingStage } from '../src/admin/onboarding-stage.ts';
import { parseOnboardingJourney, type OnboardingJourney } from '../src/config/onboarding-state.ts';
import { V0146_JOURNEYS } from './helpers/onboarding-journeys.ts';

const STARTED: OnboardingJourney = { version: 2, state: 'active', startedAt: 100 };
const PROVIDER: OnboardingJourney = { ...STARTED, selectedWorkspaceId: 'T123', selectedProviderId: 'anthropic' };
const AT_TRY: OnboardingJourney = {
  ...PROVIDER,
  agentId: 'agent_chickpea',
  selectedModelId: 'anthropic/claude-sonnet-5',
  trySlackUserId: 'U123',
  tryStartedAt: 300,
  slackAppsStepAt: 300,
  githubStepAt: 300,
};
const SKIPPED: OnboardingJourney = { ...AT_TRY, connectAgentSkippedAt: 400 };
const COMPLETE: OnboardingJourney = { ...AT_TRY, state: 'complete', completedAt: 500 };

const FACTS = { slackConnected: true, replied: false, agentConnected: false };

test('the stage table, in order', () => {
  const cases: Array<[string, OnboardingJourney, Partial<typeof FACTS>, OnboardingStage]> = [
    ['complete wins over everything', COMPLETE, { slackConnected: false }, 'complete'],
    ['no Slack', AT_TRY, { slackConnected: false }, 'connect_slack'],
    ['no provider yet', STARTED, {}, 'choose_provider'],
    ['provider, no model', PROVIDER, {}, 'choose_model'],
    ['a reply completes it', AT_TRY, { replied: true }, 'complete'],
    ['a reply completes a skipped journey too', SKIPPED, { replied: true }, 'complete'],
    ['skipped stays on Try', SKIPPED, {}, 'try'],
    ['skipped stays on Try with a connected app', SKIPPED, { agentConnected: true }, 'try'],
    ['a connected app sets up the agent', AT_TRY, { agentConnected: true }, 'agent_setup'],
    ['otherwise Connect agent', AT_TRY, {}, 'connect_agent'],
  ];
  for (const [name, journey, facts, stage] of cases) {
    assert.equal(onboardingStage({ journey, ...FACTS, ...facts }), stage, name);
  }
});

test('a journey v0.1.46 stored at any retired step lands on Connect agent', () => {
  for (const [name, stored] of Object.entries(V0146_JOURNEYS)) {
    assert.equal(onboardingStage({ journey: parseOnboardingJourney(stored), ...FACTS }), 'connect_agent', name);
  }
});

test('a journey that reached a Channel Try before provider selection still chooses a provider', () => {
  const legacy = parseOnboardingJourney(JSON.stringify({
    version: 2, state: 'active', startedAt: 100, agentId: 'agent_default', selectedWorkspaceId: 'T123',
    selectedChannelId: 'C456', selectedChannelName: 'general', tryStartedAt: 300,
  }));
  assert.equal(onboardingStage({ journey: legacy, ...FACTS, agentConnected: true }), 'choose_provider');
});

test('the retired stages never come back', () => {
  const journeys = [STARTED, PROVIDER, AT_TRY, SKIPPED, COMPLETE, ...Object.values(V0146_JOURNEYS).map(parseOnboardingJourney)];
  for (const journey of journeys) {
    for (const slackConnected of [true, false]) {
      for (const replied of [true, false]) {
        for (const agentConnected of [true, false]) {
          const stage = onboardingStage({ journey, slackConnected, replied, agentConnected });
          assert.ok(!['slack_apps', 'connect_github'].includes(stage), stage);
        }
      }
    }
  }
});
