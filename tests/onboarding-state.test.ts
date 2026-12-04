import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  beginOnboardingJourney,
  completeOnboardingJourney,
  ONBOARDING_JOURNEY_KEY,
  parseOnboardingJourney,
  readOnboardingJourney,
  selectOnboardingProvider,
  settleOnboardingConnectAgent,
  startOnboardingTry,
} from '../src/config/onboarding-state.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { V0146_JOURNEYS } from './helpers/onboarding-journeys.ts';

test('onboarding journey is resumable and completes monotonically', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  const begun = await beginOnboardingJourney(settings, 100);
  assert.equal((await beginOnboardingJourney(settings, 200)).revision, begun.revision);

  const providerSelected = await selectOnboardingProvider(settings, {
    expectedRevision: begun.revision,
    workspaceId: 'T123',
    providerId: 'anthropic',
  });
  assert.equal(providerSelected.journey.selectedWorkspaceId, 'T123');
  assert.equal(providerSelected.journey.selectedProviderId, 'anthropic');

  const trying = await startOnboardingTry(settings, {
    expectedRevision: providerSelected.revision,
    agentId: 'agent_chickpea',
    modelId: 'anthropic/claude-sonnet-5',
    slackUserId: 'U123',
    tryStartedAt: 300,
  });
  assert.equal(trying.journey.agentId, 'agent_chickpea');
  assert.equal(trying.journey.selectedModelId, 'anthropic/claude-sonnet-5');
  assert.equal(trying.journey.trySlackUserId, 'U123');
  const completed = await completeOnboardingJourney(settings, trying.revision, 400);
  assert.equal(completed.journey.state, 'complete');
  assert.equal((await readOnboardingJourney(settings))?.journey.completedAt, 400);
  assert.equal((await completeOnboardingJourney(settings, completed.revision, 500)).revision, completed.revision);
  settings.close();
});

test('onboarding journey rejects stale and malformed state', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  const begun = await beginOnboardingJourney(settings, 100);
  const providerSelected = await selectOnboardingProvider(settings, {
    expectedRevision: begun.revision,
    workspaceId: 'T123',
    providerId: 'openai',
  });
  const trying = await startOnboardingTry(settings, {
    expectedRevision: providerSelected.revision,
    agentId: 'agent_chickpea',
    modelId: 'openai/gpt-5.6-terra',
    slackUserId: 'U123',
    tryStartedAt: 300,
  });
  await assert.rejects(() => selectOnboardingProvider(settings, {
    expectedRevision: begun.revision,
    workspaceId: 'T123',
    providerId: 'anthropic',
  }), /concurrently/);
  assert.equal((await readOnboardingJourney(settings))?.revision, trying.revision);

  await settings.setSetting(ONBOARDING_JOURNEY_KEY, '{"version":1,"state":"complete"}');
  await assert.rejects(() => readOnboardingJourney(settings), /invalid/);
  assert.throws(() => parseOnboardingJourney('{}'), /invalid/);
  settings.close();
});

test('onboarding provider and model selections stay ordered and provider-scoped', () => {
  const workspace = {
    version: 2,
    state: 'active',
    startedAt: 100,
    selectedWorkspaceId: 'T123',
  };
  assert.throws(
    () => parseOnboardingJourney(JSON.stringify({
      version: 2,
      state: 'active',
      startedAt: 100,
      selectedProviderId: 'anthropic',
    })),
    /invalid/,
  );
  assert.throws(
    () => parseOnboardingJourney(JSON.stringify({
      ...workspace,
      agentId: 'agent_chickpea',
      selectedProviderId: 'anthropic',
      selectedModelId: 'openai/gpt-5.6-terra',
      trySlackUserId: 'U123',
      tryStartedAt: 300,
    })),
    /invalid/,
  );
  assert.equal(
    parseOnboardingJourney(JSON.stringify({
      ...workspace,
      agentId: 'agent_chickpea',
      selectedProviderId: 'cloudflare',
      selectedModelId: 'cloudflare/@cf/zai-org/glm-5.2',
      trySlackUserId: 'U123',
      tryStartedAt: 300,
    })).selectedModelId,
    'cloudflare/@cf/zai-org/glm-5.2',
  );
});

test('onboarding continues to read journeys that reached Try before provider selection existed', () => {
  const legacy = parseOnboardingJourney(JSON.stringify({
    version: 2,
    state: 'active',
    startedAt: 100,
    agentId: 'agent_default',
    selectedWorkspaceId: 'T123',
    selectedChannelId: 'C456',
    selectedChannelName: 'general',
    tryStartedAt: 300,
  }));
  assert.equal(legacy.tryStartedAt, 300);
  assert.equal(legacy.selectedProviderId, undefined);
});

test('onboarding v2 rejects the old application schema instead of dual-reading it', () => {
  assert.equal(ONBOARDING_JOURNEY_KEY, 'onboarding.journey.v2');
  assert.throws(
    () => parseOnboardingJourney('{"version":1,"state":"active","startedAt":100}'),
    /invalid/,
  );
});

test('a journey v0.1.46 stored at any old step position still reads, and keeps its stored text', async () => {
  for (const [name, stored] of Object.entries(V0146_JOURNEYS)) {
    const settings = new SqliteSettingsStore(':memory:');
    await settings.setSetting(ONBOARDING_JOURNEY_KEY, stored);
    const snapshot = await readOnboardingJourney(settings);
    assert.equal(snapshot?.revision, stored, name);
    assert.equal(snapshot?.journey.tryStartedAt, 300, name);
    assert.equal(snapshot?.journey.connectAgentSkippedAt, undefined, name);
    assert.equal(await settings.getSetting(ONBOARDING_JOURNEY_KEY), stored, `${name}: reading writes nothing`);
    settings.close();
  }
  assert.equal(parseOnboardingJourney(V0146_JOURNEYS['a lone githubStepAt']).slackAppsStepAt, 320, 'a lone githubStepAt reads as both');
});

async function journeyAtTry(settings: SqliteSettingsStore) {
  const begun = await beginOnboardingJourney(settings, 100);
  const providerSelected = await selectOnboardingProvider(settings, {
    expectedRevision: begun.revision,
    workspaceId: 'T123',
    providerId: 'anthropic',
  });
  return startOnboardingTry(settings, {
    expectedRevision: providerSelected.revision,
    agentId: 'agent_chickpea',
    modelId: 'anthropic/claude-sonnet-5',
    slackUserId: 'U123',
    tryStartedAt: 300,
  });
}

test('a journey this code starts at Try carries both retired step fields, for an older Worker in a canary', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  const trying = await journeyAtTry(settings);
  assert.equal(trying.journey.slackAppsStepAt, 300);
  assert.equal(trying.journey.githubStepAt, 300);
  const stored = JSON.parse((await settings.getSetting(ONBOARDING_JOURNEY_KEY))!);
  assert.equal(stored.slackAppsStepAt, 300);
  assert.equal(stored.githubStepAt, 300);
  settings.close();
});

test('Skip for now and Connect a coding agent instead record and clear one time, and round-trip', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  const trying = await journeyAtTry(settings);

  const skipped = await settleOnboardingConnectAgent(settings, trying.revision, { skipped: true, at: 400 });
  assert.equal(skipped.journey.connectAgentSkippedAt, 400);
  assert.equal((await readOnboardingJourney(settings))?.journey.connectAgentSkippedAt, 400, 'round-trips through storage');

  const again = await settleOnboardingConnectAgent(settings, skipped.revision, { skipped: true, at: 500 });
  assert.equal(again.revision, skipped.revision, 'a second Skip writes nothing');

  const back = await settleOnboardingConnectAgent(settings, skipped.revision, { skipped: false });
  assert.equal(back.journey.connectAgentSkippedAt, undefined);
  assert.equal((await readOnboardingJourney(settings))?.revision, back.revision);
  assert.equal((await settleOnboardingConnectAgent(settings, back.revision, { skipped: false })).revision, back.revision);

  await assert.rejects(
    () => settleOnboardingConnectAgent(settings, trying.revision, { skipped: true }),
    /concurrently/,
    'a stale revision is refused',
  );

  const completed = await completeOnboardingJourney(settings, back.revision, 600);
  assert.equal((await settleOnboardingConnectAgent(settings, completed.revision, { skipped: true })).revision, completed.revision,
    'a complete journey is left alone');
  settings.close();
});

test('Connect agent cannot be skipped before the model, and a new provider choice clears a Skip', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  const begun = await beginOnboardingJourney(settings, 100);
  await assert.rejects(() => settleOnboardingConnectAgent(settings, begun.revision, { skipped: true }), /before choosing a model/);
  assert.throws(
    () => parseOnboardingJourney(JSON.stringify({ ...JSON.parse(begun.revision), connectAgentSkippedAt: 400 })),
    /invalid/,
    'a Skip without Try is not a journey this code writes',
  );

  const trying = await startOnboardingTry(settings, {
    expectedRevision: (await selectOnboardingProvider(settings, {
      expectedRevision: begun.revision, workspaceId: 'T123', providerId: 'anthropic',
    })).revision,
    agentId: 'agent_chickpea',
    modelId: 'anthropic/claude-sonnet-5',
    slackUserId: 'U123',
    tryStartedAt: 300,
  });
  const skipped = await settleOnboardingConnectAgent(settings, trying.revision, { skipped: true, at: 400 });
  const reselected = await selectOnboardingProvider(settings, {
    expectedRevision: skipped.revision,
    workspaceId: 'T123',
    providerId: 'openai',
  });
  assert.equal(reselected.journey.connectAgentSkippedAt, undefined);
  assert.equal(reselected.journey.slackAppsStepAt, undefined);
  assert.equal(reselected.journey.githubStepAt, undefined);
  settings.close();
});
