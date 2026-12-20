import type { EngineLinkCall } from './engine-contract.ts';

// Older companions reject extra projection keys, but ignore a trailing RPC
// argument or an unknown field on the spare forwarding envelope.
export function splitThinkingBudget(call: EngineLinkCall): { call: EngineLinkCall; maxThinkingTokens?: number } {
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
