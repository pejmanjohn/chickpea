/**
 * The host-owned shape of a due routine occurrence as the runtime sees it.
 *
 * A scheduled occurrence has no Slack message of its own. When Chickpea
 * assembles its prompt it stamps the saved due time as a synthetic Slack
 * message coordinate, and the same due time travels on the schedule signal as
 * a host-owned attribute. Admission code compares the two so the terminal
 * current-request envelope inside the signal body provably belongs to this
 * occurrence, mirroring the actor/message cross-check on Slack signals.
 *
 * Keep this module free of runtime imports: it is imported by both the routine prompt
 * and the current-request admission policy.
 */

import type { SlackSpeaker } from '../slack/speaker.ts';

export const ROUTINE_SCHEDULE_SIGNAL_TYPE = 'schedule';

/** An event trigger's saved schedule: it has none, and nothing parses this as one. */
export const EVENT_TRIGGER_SCHEDULE = { scheduleInput: 'On an event', scheduleJson: '{"version":1,"kind":"event"}' } as const;

/** Host signal attributes every schedule occurrence must carry to be admitted. */
export const ROUTINE_SCHEDULE_SIGNAL_IDENTITY_ATTRIBUTES = [
  'routineId',
  'occurrenceId',
  'workspaceId',
  'conversationId',
  'ownerAgentId',
] as const;

/** The longest value a schedule signal attribute may carry; the store refuses an envelope with a longer one. */
export const ROUTINE_SCHEDULE_SIGNAL_ATTRIBUTE_MAX_LENGTH = 256;

/** The key an occurrence's Slack write ledgers, receipts and current speaker are kept under. */
export function routineOccurrenceRunKey(occurrenceId: string): string {
  return `occurrence:${occurrenceId}`;
}

/**
 * The setting naming the bot an occurrence speaks as now, when a later
 * attempt's runtime access chose another bot than its envelope names.
 */
export const ROUTINE_SPEAKER_SETTING_PREFIX = 'slack_run_speaker.v1:';

export function routineSpeakerSettingKey(runKey: string): string {
  return `${ROUTINE_SPEAKER_SETTING_PREFIX}${runKey}`;
}

/** An occurrence's speaker as that setting holds it: an Agent app's bot, or Chickpea's. */
export function serializeRoutineSpeaker(speaker: SlackSpeaker | undefined): string {
  return JSON.stringify(speaker?.kind === 'own_bot'
    ? { kind: 'own_bot', botUserId: speaker.botUserId }
    : { kind: 'chickpea_as_agent' });
}

/** The speaker the setting holds. A malformed value throws: the caller must not guess the bot. */
export function parseRoutineSpeaker(value: string): SlackSpeaker {
  const parsed: unknown = JSON.parse(value);
  if (parsed && typeof parsed === 'object') {
    const { kind, botUserId } = parsed as { kind?: unknown; botUserId?: unknown };
    if (kind === 'chickpea_as_agent') return { kind };
    if (kind === 'own_bot' && typeof botUserId === 'string' && /^[UWB][A-Z0-9]{2,30}$/.test(botUserId)) {
      return { kind, botUserId };
    }
  }
  throw new Error("The scheduled run's speaker is unreadable.");
}

/** The synthetic Slack message timestamp for an occurrence due at `scheduledFor` (ms). */
export function scheduleSignalMessageTs(scheduledFor: number): string {
  return `${Math.floor(scheduledFor / 1_000)}.${String(scheduledFor % 1_000).padStart(3, '0')}000`;
}

/**
 * Recover the synthetic message timestamp from the signal's `scheduledFor`
 * attribute, which the host serializes as a decimal millisecond string.
 */
export function scheduleSignalMessageTsFromAttribute(value: string | undefined): string | undefined {
  if (value === undefined || !/^\d{1,15}$/.test(value)) return undefined;
  const scheduledFor = Number(value);
  if (!Number.isSafeInteger(scheduledFor) || scheduledFor < 0) return undefined;
  return scheduleSignalMessageTs(scheduledFor);
}
