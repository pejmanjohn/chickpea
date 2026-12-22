import {
  parseFavorites,
  PROVIDER_FAVORITES_SETTING_KEYS,
  uniqueNonEmptyStrings,
  WORKERS_AI_DEFAULT_FAVORITES,
  WORKERS_AI_ENABLED_SETTING_KEY,
} from './provider-models.ts';
import type { SettingsStore } from './settings-store.ts';

/** Read the editable preferences without seeding defaults. The save compares both settings in one transaction. */
export async function providerPreferences(id: keyof typeof PROVIDER_FAVORITES_SETTING_KEYS, store: SettingsStore) {
  const key = PROVIDER_FAVORITES_SETTING_KEYS[id];
  const raw = await store.getSetting(key);
  const workers = id === 'workers-ai';
  const enabled = workers ? await store.getSetting(WORKERS_AI_ENABLED_SETTING_KEY) : undefined;
  const expected = [
    { key, value: raw ?? null },
    ...(workers ? [{ key: WORKERS_AI_ENABLED_SETTING_KEY, value: enabled ?? null }] : []),
  ];
  return {
    expected,
    favorites: raw ? parseFavorites(raw) : workers ? [...WORKERS_AI_DEFAULT_FAVORITES] : [],
    ...(workers ? { enabled: enabled !== 'false' } : {}),
    save: (change: { favorites?: string[] | undefined; enabled?: boolean | undefined }) =>
      store.applySettingsPatch({
        expectedAll: expected,
        set: [
          ...(change.favorites ? [{ key, value: JSON.stringify(uniqueNonEmptyStrings(change.favorites)) }] : []),
          ...(workers && change.enabled !== undefined
            ? [{ key: WORKERS_AI_ENABLED_SETTING_KEY, value: String(change.enabled) }] : []),
        ],
      }),
  };
}
