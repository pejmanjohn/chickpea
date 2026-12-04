import assert from 'node:assert/strict';
import { test } from 'node:test';

import { environmentOnboardingResponse } from '../src/admin/environment-onboarding.ts';
import {
  beginOnboardingJourney,
  completeOnboardingJourney,
  ONBOARDING_JOURNEY_KEY,
  readOnboardingJourney,
  selectOnboardingProvider,
  startOnboardingTry,
} from '../src/config/onboarding-state.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';

const SEED_TOKEN = 'S'.repeat(43);
const NOW = Date.UTC(2026, 11, 4, 7);
const laneEnv = { CHICKPEA_ENV_TARGET: 'cobalt', CHICKPEA_ENV_SEED_TOKEN: SEED_TOKEN } as unknown as PlatformEnv;

async function completedLane(): Promise<SqliteSettingsStore> {
  const settings = new SqliteSettingsStore(':memory:');
  const begun = await beginOnboardingJourney(settings, 100);
  const provider = await selectOnboardingProvider(settings, {
    expectedRevision: begun.revision, workspaceId: 'T123', providerId: 'openai',
  });
  const trying = await startOnboardingTry(settings, {
    expectedRevision: provider.revision, agentId: 'agent_default', modelId: 'openai/gpt-6.1-terra',
    slackUserId: 'U123', tryStartedAt: 300,
  });
  await completeOnboardingJourney(settings, trying.revision, 400);
  await settings.setSetting('onboarding.setup.v1', '{"version":1,"draftedAt":350}');
  return settings;
}

function call(settings: SqliteSettingsStore, {
  env = laneEnv, authorization = `Bearer ${SEED_TOKEN}`, body = '{"restart":"after_model"}',
}: { env?: PlatformEnv; authorization?: string; body?: string } = {}) {
  return environmentOnboardingResponse({ authorization, env, readBody: async () => body, settings, now: () => NOW });
}

test('the onboarding restart answers only the lane seed token on a QA target', async () => {
  const settings = await completedLane();
  const before = await settings.getSetting(ONBOARDING_JOURNEY_KEY);
  for (const response of [
    await call(settings, { authorization: `Bearer ${'W'.repeat(43)}` }),
    await call(settings, { authorization: 'Basic abc' }),
    await call(settings, { env: { CHICKPEA_ENV_SEED_TOKEN: SEED_TOKEN } as unknown as PlatformEnv }),
  ]) {
    assert.equal(response.status, 404);
    assert.equal(await response.text(), '{}');
  }
  assert.equal(await settings.getSetting(ONBOARDING_JOURNEY_KEY), before);
});

test('a restart starts an active journey after the model step and clears setup milestones', async () => {
  const settings = await completedLane();
  const earlier = (await readOnboardingJourney(settings))!.journey;
  const response = await call(settings);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    schemaVersion: 'chickpea-environment-onboarding/v1', target: 'cobalt', restartedAt: NOW,
  });
  const journey = (await readOnboardingJourney(settings))?.journey;
  assert.deepEqual(journey, {
    version: 2,
    state: 'active',
    startedAt: NOW,
    agentId: 'agent_default',
    selectedWorkspaceId: 'T123',
    selectedProviderId: 'openai',
    selectedModelId: 'openai/gpt-6.1-terra',
    trySlackUserId: 'U123',
    tryStartedAt: NOW,
    // Step fields an earlier journey settled are settled again at the restart.
    ...(earlier.slackAppsStepAt !== undefined ? { slackAppsStepAt: NOW } : {}),
    ...(earlier.githubStepAt !== undefined ? { githubStepAt: NOW } : {}),
  });
  assert.equal(await settings.getSetting('onboarding.setup.v1'), undefined);
});

test('a restart refuses a lane whose journey never reached Try, and a malformed request', async () => {
  const fresh = new SqliteSettingsStore(':memory:');
  assert.equal((await call(fresh)).status, 409);
  await beginOnboardingJourney(fresh, 100);
  const refused = await call(fresh);
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: 'onboarding_not_restartable' });

  const settings = await completedLane();
  for (const body of ['', 'not json', '{}', '{"restart":"start"}']) {
    assert.equal((await call(settings, { body })).status, 400);
  }
  assert.equal((await readOnboardingJourney(settings))?.journey.state, 'complete');
});
