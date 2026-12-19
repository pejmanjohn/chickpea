import type { NormalizedSlackTurn } from '../slack/types.ts';
import {
  stripResolvedSlackCommandAddress,
  type SlackCommandAddress,
} from '../slack/command-address.ts';
import { isRoutineSlackTurn } from './slack-context.ts';

export type RoutineCommand =
  | { kind: 'list'; channelMention?: string }
  | { kind: 'help' }
  | { kind: 'show'; routineId: string }
  | { kind: 'confirm'; token: string }
  | { kind: 'cancel'; token: string }
  | { kind: 'control'; action: 'pause' | 'resume' | 'disable'; routineId: string }
  | { kind: 'run'; routineId: string }
  | { kind: 'clone'; routineId: string }
  | { kind: 'delete'; routineId: string }
  | { kind: 'invalid' };

const OPAQUE = '[A-Za-z0-9_-]{1,200}';
const TOKEN = '[A-Za-z0-9._-]{4,512}';

export function parseRoutineCommand(
  rawText: string,
  address: SlackCommandAddress = {},
): RoutineCommand | undefined {
  const text = stripResolvedSlackCommandAddress(rawText, address).trim();
  if (/^!routines?\s*$/i.test(text)) return { kind: 'list' };
  if (/^!routines?\s+help\s*$/i.test(text)) return { kind: 'help' };
  let match = text.match(/^!routines?\s+(<#[^>]+>)\s*$/i);
  if (match) return { kind: 'list', channelMention: match[1]! };
  match = text.match(new RegExp(`^!routines?\\s+show\\s+(${OPAQUE})\\s*$`, 'i'));
  if (match) return { kind: 'show', routineId: match[1]! };
  match = text.match(new RegExp(`^!routines?\\s+(confirm|cancel)\\s+(${TOKEN})\\s*$`, 'i'));
  if (match) return { kind: match[1]!.toLowerCase() as 'confirm' | 'cancel', token: match[2]! };
  match = text.match(new RegExp(`^!routines?\\s+(pause|resume|disable)\\s+(${OPAQUE})\\s*$`, 'i'));
  if (match) {
    return {
      kind: 'control',
      action: match[1]!.toLowerCase() as 'pause' | 'resume' | 'disable',
      routineId: match[2]!,
    };
  }
  match = text.match(new RegExp(`^!routines?\\s+(run|clone|delete)\\s+(${OPAQUE})\\s*$`, 'i'));
  if (match) return { kind: match[1]!.toLowerCase() as 'run' | 'clone' | 'delete', routineId: match[2]! };
  if (/^!routines?\b/i.test(text)) return { kind: 'invalid' };
  return undefined;
}

/** The complete deterministic routing boundary: an admitted Channel turn plus an exact command. */
export function shouldHandleRoutineCommandTurn(
  turn: NormalizedSlackTurn,
  address: SlackCommandAddress = {},
): boolean {
  return isRoutineSlackTurn(turn) && Boolean(parseRoutineCommand(turn.text, address));
}
