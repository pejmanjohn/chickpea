import {
  stripResolvedSlackCommandAddress,
  type SlackCommandAddress,
} from './command-address.ts';

/** A typed stop or check-in, which admission handles outside the thread's queue (KTD1). */
export type SlackSteeringCommand = 'stop' | 'check_in';

/**
 * English stop phrases that hard-stop a run when typed alone (R2), starting
 * from OpenClaw's standalone list. A bare "exit" or "esc" is left out: in a
 * coding thread it is as likely an answer as an instruction.
 */
const STOP_PHRASES = new Set([
  'stop', 'stop it', 'stop now', 'stop that', 'stop please', 'please stop', 'stop it please',
  'please stop it', 'stop running', 'stop working', 'stop run', 'stop the run', 'stop current run',
  'stop the current run', 'stop agent', 'stop the agent', 'stop action', 'stop current action',
  'cancel', 'cancel it', 'cancel that', 'cancel please', 'please cancel', 'abort', 'abort it',
  'halt', 'interrupt',
]);

/** The fixed check-in set (KTD8); other wordings reach the Agent in its queue. */
const CHECK_IN_PHRASES = new Set([
  'status', 'still working', 'are you still working', 'any update', 'any updates',
  "how's it going",
]);

const TRAILING_STEERING_PUNCTUATION = /[\s.!?…,;:'"“”)\]}]+$/u;

/**
 * A message that is only a stop phrase or a check-in: the whole message,
 * ignoring case, surrounding whitespace, a leading mention of the routed
 * Agent or base app (`address`), and trailing punctuation. Pure and
 * provider-free, so a stuck run is reached without a model. A plain "stop"
 * also answers a pending browser step (`slackBrowserActionReply`); admission
 * checks that first (R21).
 */
export function slackSteeringCommand(
  text: string,
  address: SlackCommandAddress = {},
): SlackSteeringCommand | undefined {
  const phrase = stripResolvedSlackCommandAddress(text, address)
    .toLowerCase()
    .replace(/[‘’ʼ`]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(TRAILING_STEERING_PUNCTUATION, '')
    .trim();
  if (STOP_PHRASES.has(phrase)) return 'stop';
  if (CHECK_IN_PHRASES.has(phrase)) return 'check_in';
  return undefined;
}
