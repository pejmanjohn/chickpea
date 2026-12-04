import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ONBOARDING_SETUP_KEY,
  readOnboardingSetup,
  recordOnboardingMilestone,
} from '../src/config/onboarding-setup.ts';
import { ONBOARDING_JOURNEY_KEY } from '../src/config/onboarding-state.ts';
import { SqliteSettingsStore, type SettingsPatch } from '../src/config/settings-store.ts';

test('the setup key is its own, apart from the journey Admin writes', () => {
  assert.equal(ONBOARDING_SETUP_KEY, 'onboarding.setup.v1');
  assert.notEqual(ONBOARDING_SETUP_KEY, ONBOARDING_JOURNEY_KEY);
});

test('an absent, unreadable, or other-version value reads as empty', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  assert.deepEqual(await readOnboardingSetup(settings), { version: 1 });
  for (const stored of ['not json', '[]', 'null', '{"version":2,"draftedAt":5}', '{"draftedAt":5}']) {
    await settings.setSetting(ONBOARDING_SETUP_KEY, stored);
    assert.deepEqual(await readOnboardingSetup(settings), { version: 1 }, stored);
  }
  await settings.setSetting(ONBOARDING_SETUP_KEY, '{"version":1,"draftedAt":"soon","practicedAt":-1,"proposal":"x"}');
  assert.deepEqual(await readOnboardingSetup(settings), { version: 1 }, 'fields that are not times are dropped');
  for (const teammateAgentId of [7, '', 'Agent One', '../x', 'a'.repeat(129)]) {
    await settings.setSetting(ONBOARDING_SETUP_KEY, JSON.stringify({ version: 1, draftedAt: 5, teammateAgentId }));
    assert.deepEqual(await readOnboardingSetup(settings), { version: 1, draftedAt: 5 }, `teammate ${String(teammateAgentId)} is not an Agent ID`);
  }
  settings.close();
});

test('a value stored before teammates were recorded reads as it did', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  await settings.setSetting(ONBOARDING_SETUP_KEY, '{"version":1,"draftedAt":1000,"practicedAt":3000}');
  assert.deepEqual(await readOnboardingSetup(settings), { version: 1, draftedAt: 1_000, practicedAt: 3_000 });
  await recordOnboardingMilestone(settings, { kind: 'created', agentId: 'agent_orders' });
  assert.deepEqual(await readOnboardingSetup(settings), {
    version: 1, draftedAt: 1_000, practicedAt: 3_000, teammateAgentId: 'agent_orders',
  });
  settings.close();
});

test('the first teammate created is kept, and only an Agent ID is stored for it', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  await assert.rejects(recordOnboardingMilestone(settings, { kind: 'created', agentId: 'Not An ID' }), /teammate ID is invalid/);
  assert.equal(await settings.getSetting(ONBOARDING_SETUP_KEY), undefined);
  await recordOnboardingMilestone(settings, { kind: 'created', agentId: 'agent_first' }, 1_000);
  await recordOnboardingMilestone(settings, { kind: 'created', agentId: 'agent_second' }, 2_000);
  assert.equal(await settings.getSetting(ONBOARDING_SETUP_KEY), '{"version":1,"teammateAgentId":"agent_first"}');
  settings.close();
});

test('each milestone is set once and stores a time and nothing else', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  await recordOnboardingMilestone(settings, { kind: 'drafted' }, 1_000);
  await recordOnboardingMilestone(settings, { kind: 'drafted' }, 2_000);
  await recordOnboardingMilestone(settings, { kind: 'practiced' }, 3_000);
  await recordOnboardingMilestone(settings, { kind: 'practiced' }, 4_000);
  assert.deepEqual(await readOnboardingSetup(settings), { version: 1, draftedAt: 1_000, practicedAt: 3_000 });
  assert.equal(await settings.getSetting(ONBOARDING_SETUP_KEY), '{"version":1,"draftedAt":1000,"practicedAt":3000}');
  settings.close();
});

test('an unreadable value is replaced by the first milestone', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  await settings.setSetting(ONBOARDING_SETUP_KEY, 'garbage');
  await recordOnboardingMilestone(settings, { kind: 'practiced' }, 7_000);
  assert.deepEqual(await readOnboardingSetup(settings), { version: 1, practicedAt: 7_000 });
  settings.close();
});

test('a lost race rereads once, then stops without throwing', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  let patches = 0;
  const losing = Object.assign(Object.create(settings), {
    applySettingsPatch: async (_patch: SettingsPatch) => {
      patches += 1;
      return false;
    },
  }) as SqliteSettingsStore;
  await recordOnboardingMilestone(losing, { kind: 'drafted' }, 1_000);
  assert.equal(patches, 2, 'one write, one reread and write, then it stops');
  assert.equal(await settings.getSetting(ONBOARDING_SETUP_KEY), undefined);

  // The race is lost to another writer of the same milestone: the reread sees it and writes nothing.
  let raced = false;
  const racing = Object.assign(Object.create(settings), {
    applySettingsPatch: async (patch: SettingsPatch) => {
      if (!raced) {
        raced = true;
        await settings.setSetting(ONBOARDING_SETUP_KEY, '{"version":1,"draftedAt":500}');
        return false;
      }
      return settings.applySettingsPatch(patch);
    },
  }) as SqliteSettingsStore;
  await recordOnboardingMilestone(racing, { kind: 'drafted' }, 1_000);
  assert.deepEqual(await readOnboardingSetup(settings), { version: 1, draftedAt: 500 });
  settings.close();
});
