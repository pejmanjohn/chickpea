import { isRecord } from '../security/content-validation.ts';
import type { SettingsStore } from './settings-store.ts';

/**
 * Milestones the Owner's coding agent reaches during onboarding, for the
 * onboarding tab's setup companion. Each is a time and nothing else: no
 * proposal, question, answer, service or ID. The key is separate from the
 * journey, which Admin alone writes and compares whole, so a draft landing
 * while the Owner presses Skip never fails that press.
 */
export const ONBOARDING_SETUP_KEY = 'onboarding.setup.v1';

export type OnboardingMilestone = 'drafted' | 'practiced';

export interface OnboardingSetup {
  version: 1;
  draftedAt?: number;
  practicedAt?: number;
}

const MILESTONE_FIELDS = {
  drafted: 'draftedAt',
  practiced: 'practicedAt',
} as const satisfies Record<OnboardingMilestone, keyof OnboardingSetup>;

/** Absent or unreadable reads as empty: the companion is guidance only, never an error. */
export async function readOnboardingSetup(settings: SettingsStore): Promise<OnboardingSetup> {
  return parseOnboardingSetup(await settings.getSetting(ONBOARDING_SETUP_KEY));
}

/** Set once. Compares its own key; a lost race rereads once and stops. */
export async function recordOnboardingMilestone(
  settings: SettingsStore,
  milestone: OnboardingMilestone,
  at: number = Date.now(),
): Promise<void> {
  if (!isTime(at)) throw new Error('Onboarding milestone time is invalid.');
  const field = MILESTONE_FIELDS[milestone];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = await settings.getSetting(ONBOARDING_SETUP_KEY);
    const current = parseOnboardingSetup(raw);
    if (current[field] !== undefined) return;
    const written = await settings.applySettingsPatch({
      expected: { key: ONBOARDING_SETUP_KEY, value: raw ?? null },
      set: [{ key: ONBOARDING_SETUP_KEY, value: JSON.stringify({ ...current, [field]: at }) }],
    });
    if (written) return;
  }
}

function parseOnboardingSetup(raw: string | undefined): OnboardingSetup {
  if (raw === undefined) return { version: 1 };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { version: 1 };
  }
  if (!isRecord(value) || value.version !== 1) return { version: 1 };
  return {
    version: 1,
    ...(isTime(value.draftedAt) ? { draftedAt: value.draftedAt } : {}),
    ...(isTime(value.practicedAt) ? { practicedAt: value.practicedAt } : {}),
  };
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
