import { isRecord } from '../security/content-validation.ts';
import { isAgentId } from './agent-id.ts';
import type { SettingsStore } from './settings-store.ts';

/**
 * Milestones the Owner's coding agent reaches during onboarding, for the
 * onboarding tab's setup companion: the time of each, and the ID of the
 * teammate it created. Nothing else: no proposal, question, answer or
 * service. The Agent ID is the one link from the journey to the Agent it
 * made, since Agent rows keep no creation time; it names an Agent in this
 * same workspace and is not personal data. The key is separate from the
 * journey, which Admin alone writes and compares whole, so a draft landing
 * while the Owner presses Skip never fails that press.
 */
export const ONBOARDING_SETUP_KEY = 'onboarding.setup.v1';

export type OnboardingMilestone =
  | { kind: 'drafted' }
  | { kind: 'practiced' }
  | { kind: 'created'; agentId: string };

export interface OnboardingSetup {
  version: 1;
  draftedAt?: number;
  practicedAt?: number;
  /** The first Agent the Owner created during the journey. */
  teammateAgentId?: string;
}

/** Absent or unreadable reads as empty: the companion is guidance only, never an error. */
export async function readOnboardingSetup(settings: SettingsStore): Promise<OnboardingSetup> {
  return parseOnboardingSetup(await settings.getSetting(ONBOARDING_SETUP_KEY));
}

/**
 * Set once, so a second teammate never displaces the first. Compares its own
 * key; a lost race rereads once and stops.
 */
export async function recordOnboardingMilestone(
  settings: SettingsStore,
  milestone: OnboardingMilestone,
  at: number = Date.now(),
): Promise<void> {
  const [field, value] = milestoneField(milestone, at);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = await settings.getSetting(ONBOARDING_SETUP_KEY);
    const current = parseOnboardingSetup(raw);
    if (current[field] !== undefined) return;
    const written = await settings.applySettingsPatch({
      expected: { key: ONBOARDING_SETUP_KEY, value: raw ?? null },
      set: [{ key: ONBOARDING_SETUP_KEY, value: JSON.stringify({ ...current, [field]: value }) }],
    });
    if (written) return;
  }
}

function milestoneField(
  milestone: OnboardingMilestone,
  at: number,
): ['draftedAt' | 'practicedAt', number] | ['teammateAgentId', string] {
  if (milestone.kind === 'created') {
    if (!isAgentId(milestone.agentId)) throw new Error('Onboarding teammate ID is invalid.');
    return ['teammateAgentId', milestone.agentId];
  }
  if (!isTime(at)) throw new Error('Onboarding milestone time is invalid.');
  return [milestone.kind === 'drafted' ? 'draftedAt' : 'practicedAt', at];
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
    ...(typeof value.teammateAgentId === 'string' && isAgentId(value.teammateAgentId)
      ? { teammateAgentId: value.teammateAgentId }
      : {}),
  };
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
