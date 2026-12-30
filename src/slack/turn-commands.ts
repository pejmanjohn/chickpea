import { parseAddressedMemoryCommand, parseMemoryCommand } from '../memory/commands.ts';
import { shouldHandleRoutineCommandTurn } from '../routines/command-routing.ts';
import { isLaterCoAddressedTurn } from './agent-asks.ts';
import { type SlackCommandAddress } from './command-address.ts';
import type { NormalizedSlackTurn } from './types.ts';

/**
 * Only a person's message can be a memory or schedule command: an ask's text
 * is the asking Agent's, a setup's wake is Chickpea's note, and a message
 * that mentioned several Agents is one command, for the first.
 */
export function slackTurnTypedByPerson(
  turn: Pick<NormalizedSlackTurn, 'agentAsk' | 'setupWake' | 'coAddressed'>,
): boolean {
  return !turn.agentAsk && !turn.setupWake && !isLaterCoAddressedTurn(turn);
}

/**
 * Classify a person's message the same way at admission and preparation.
 * A pinned workspace turn needs a definite answer before it can skip its
 * own driver. The unresolved memory candidate alone names no recipient.
 * Keep the conservative pre-pass for other routes and unresolved bots.
 */
export function isSlackMemoryCommand(
  text: string, address: SlackCommandAddress, workspaceTurnKey?: string, installationBotUserId?: string,
): boolean {
  return Boolean(workspaceTurnKey !== undefined && address.botUserId
    ? parseAddressedMemoryCommand(text, address, installationBotUserId)
    : parseMemoryCommand(text));
}

/**
 * A turn the host answers without the Agent: a management approval, or an
 * exact memory or routine command a person typed. It freezes no plan.
 */
export function isDeterministicSlackCommand(
  turn: NormalizedSlackTurn, address: SlackCommandAddress, memoryCommand?: boolean,
): boolean {
  return Boolean(turn.managementApprovalProposalId) ||
    (slackTurnTypedByPerson(turn) &&
      ((memoryCommand ?? isSlackMemoryCommand(turn.text, address)) || shouldHandleRoutineCommandTurn(turn, address)));
}
