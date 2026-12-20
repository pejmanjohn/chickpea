import type { EngineLinkCall, EngineMember } from './engine-contract.ts';

// Older companions reject extra projection keys, but ignore a trailing RPC
// argument or an unknown field on the spare forwarding envelope.
export function splitThinkingBudget(input: EngineLinkCall): { call: EngineLinkCall; maxThinkingTokens?: number; member?: EngineMember } {
  if (input.op !== 'claim' && input.op !== 'exchange') return { call: input };
  const { member, ...rest } = input;
  // Unlike a budget, a payer cannot be ignored. An old peer must reject
  // the projection before a parked claim can spend its first permit.
  const call = member ? Object.assign(rest, { requiresMember: true }) : input;
  const extra = member ? { member } : {};
  if (call.op !== 'claim') return { call, ...extra };
  const { command } = call.request;
  const { maxThinkingTokens, ...turn } = command.turn;
  if (maxThinkingTokens === undefined) return { call, ...extra };
  return { call: { ...call, request: { ...call.request, command: { ...command, turn } } }, maxThinkingTokens, ...extra };
}

// Rejoin before strict validation, routing and launch hashing at each hop.
export function joinThinkingBudget(input: EngineLinkCall, maxThinkingTokens?: number, member?: EngineMember): EngineLinkCall {
  let call = input;
  if (member) {
    if (!input || !('requiresMember' in input) || input.requiresMember !== true ||
        (input.op !== 'claim' && input.op !== 'exchange')) throw new Error('Invalid engine link.');
    const { requiresMember: _, ...rest } = input;
    call = { ...rest, member };
  }
  if (maxThinkingTokens === undefined || call?.op !== 'claim' || !call.request?.command?.turn) return call;
  const { command } = call.request;
  return { ...call, request: { ...call.request, command: { ...command, turn: { ...command.turn, maxThinkingTokens } } } };
}
