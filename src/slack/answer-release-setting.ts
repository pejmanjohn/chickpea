import type { PlatformEnv } from '../config/state-backend.ts';
import { isWebConversationId } from './web-conversation-id.ts';

/**
 * Slack defaults to `host`. The host streams an Agent's answer once a model
 * step holds enough settled text and has made no tool call so far
 * (src/slack/host-release-relay.ts). Set `declared` to require the model's
 * successful `stream_answer` declaration before streaming. Unrecognized
 * values keep that same declaration requirement.
 */
export const ANSWER_RELEASE_VARIABLE = 'CHICKPEA_SLACK_ANSWER_RELEASE';

/** The hold: settled characters a step must reach before its text is released. */
export const ANSWER_RELEASE_CHARS_VARIABLE = 'CHICKPEA_SLACK_ANSWER_RELEASE_CHARS';

/** The hold when ANSWER_RELEASE_CHARS_VARIABLE is unset. */
export const DEFAULT_ANSWER_RELEASE_CHARS = 120;
export const MIN_ANSWER_RELEASE_CHARS = 100;
export const MAX_ANSWER_RELEASE_CHARS = 4_000;

export interface AnswerReleaseSetting {
  holdChars: number;
}

/** Why a hold was refused: not a whole number, or one outside the range. */
type RefusedHold = 'not_whole_number' | 'out_of_range';

function readHold(value: unknown): number | RefusedHold {
  if (value === undefined || value === '') return DEFAULT_ANSWER_RELEASE_CHARS;
  const digits = typeof value === 'number' ? String(value) : value;
  if (typeof digits !== 'string' || !/^[0-9]+$/.test(digits)) return 'not_whole_number';
  const chars = Number(digits);
  return chars >= MIN_ANSWER_RELEASE_CHARS && chars <= MAX_ANSWER_RELEASE_CHARS ? chars : 'out_of_range';
}

/**
 * The hold an ANSWER_RELEASE_CHARS_VARIABLE value sets. Unset or empty is the
 * default. Throws for anything but a whole number from MIN_ANSWER_RELEASE_CHARS
 * to MAX_ANSWER_RELEASE_CHARS. The native engine deploy guard also checks
 * this range. A refused hold reaching the Worker turns host release off.
 */
export function parseAnswerReleaseChars(value: unknown): number {
  const hold = readHold(value);
  if (typeof hold === 'number') return hold;
  throw new Error(
    `${ANSWER_RELEASE_CHARS_VARIABLE} must be a whole number of characters from ` +
    `${MIN_ANSWER_RELEASE_CHARS} to ${MAX_ANSWER_RELEASE_CHARS}, or unset for ${DEFAULT_ANSWER_RELEASE_CHARS}.`,
  );
}

let refusedHoldLogged = false;

/**
 * Host release as this deployment's env sets it; undefined when it is off. A
 * hold the parser refuses turns it off rather than guess a value, and the
 * first refusal in an isolate logs why, without the value.
 */
export function answerReleaseSetting(env: PlatformEnv | undefined, channelId?: string): AnswerReleaseSetting | undefined {
  const value = env?.[ANSWER_RELEASE_VARIABLE];
  // Web chat shares the Slack turn path but keeps its declaration default.
  if (value === undefined) {
    if (isWebConversationId(channelId)) return undefined;
  } else if (typeof value !== 'string' || value.trim().toLowerCase() !== 'host') {
    return undefined;
  }
  const hold = readHold(env?.[ANSWER_RELEASE_CHARS_VARIABLE]);
  if (typeof hold === 'number') return { holdChars: hold };
  if (!refusedHoldLogged) {
    refusedHoldLogged = true;
    console.warn({ component: 'slack', event: 'answer_release_hold_refused', reason: hold });
  }
  return undefined;
}

export function resetAnswerReleaseWarningForTests(): void {
  refusedHoldLogged = false;
}
