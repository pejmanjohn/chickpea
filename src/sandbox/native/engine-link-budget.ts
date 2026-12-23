import type { EngineLinkCall } from './engine-contract.ts';

// Only the historic thinking budget travels separately. Authority always
// remains inside the strict projection, including across a spare relay.
export function splitThinkingBudget(input: EngineLinkCall): { call: EngineLinkCall; maxThinkingTokens?: number } {
  const call = input;
  if (call.op !== 'claim') return { call };
  const { command } = call.request;
  const { maxThinkingTokens, ...turn } = command.turn;
  if (maxThinkingTokens === undefined) return { call };
  return { call: { ...call, request: { ...call.request, command: { ...command, turn } } }, maxThinkingTokens };
}

// Rejoin before strict validation, routing and launch hashing at each hop.
export function joinThinkingBudget(call: EngineLinkCall, maxThinkingTokens?: number): EngineLinkCall {
  if (maxThinkingTokens === undefined || call?.op !== 'claim' || !call.request?.command?.turn) return call;
  const { command } = call.request;
  return { ...call, request: { ...call.request, command: { ...command, turn: { ...command.turn, maxThinkingTokens } } } };
}
