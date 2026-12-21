import { engineSpec } from './engine-spec.ts';
import type { EngineLinkCall, EngineMember } from './engine-contract.ts';

export function requiresPayer(input: EngineLinkCall) {
  return input?.installationId === undefined && (input?.op === 'claim' ||
    input?.op === 'exchange' && input.request?.command?.kind === 'permit') && !!engineSpec(input.request?.job?.harness)?.explicitPayer;
}

// Older companions reject extra projection keys, but ignore a trailing RPC
// argument or an unknown field on the spare forwarding envelope.
export function splitThinkingBudget(input: EngineLinkCall): { call: EngineLinkCall; maxThinkingTokens?: number; member?: EngineMember; deploymentId?: string } {
  // Only standalone can tolerate an older peer. Hosted scope stays in the strict projection.
  if (input.deploymentId !== undefined) {
    const { deploymentId, ...rest } = input;
    return { ...splitThinkingBudget(rest), deploymentId };
  }
  if (input.op !== 'claim' && input.op !== 'exchange') return { call: input };
  const { member, ...rest } = input;
  // Unlike a budget, a payer cannot be ignored. An old peer must reject
  // the projection before a parked claim can spend its first permit.
  const call = member ? Object.assign(rest, { requiresMember: true }) :
    requiresPayer(input) ? Object.assign(rest, { requiresCodexOperator: true }) : input;
  const extra = member ? { member } : {};
  if (call.op !== 'claim') return { call, ...extra };
  const { command } = call.request;
  const { maxThinkingTokens, ...turn } = command.turn;
  if (maxThinkingTokens === undefined) return { call, ...extra };
  return { call: { ...call, request: { ...call.request, command: { ...command, turn } } }, maxThinkingTokens, ...extra };
}

// Rejoin before strict validation, routing and launch hashing at each hop.
export function joinThinkingBudget(input: EngineLinkCall, maxThinkingTokens?: number, member?: EngineMember, deploymentId?: string): EngineLinkCall {
  if (deploymentId !== undefined) input = { ...input, deploymentId };
  if (input && 'member' in input) throw new Error('Invalid engine link.');
  if (requiresPayer(input) && !member) {
    if (!('requiresCodexOperator' in input) || input.requiresCodexOperator !== true || 'requiresMember' in input) throw new Error('Invalid engine link.');
    const { requiresCodexOperator: _, ...rest } = input;
    input = rest;
  }
  let call = input;
  if (member) {
    if (!input || 'requiresCodexOperator' in input || !('requiresMember' in input) || input.requiresMember !== true ||
        (input.op !== 'claim' && input.op !== 'exchange')) throw new Error('Invalid engine link.');
    if (member.scope.engine !== input.request?.job?.harness || member.scope.membershipId !== input.request?.job?.fundingId ||
        engineSpec(member.scope.engine)?.explicitPayer && (!requiresPayer(input) || member.scope.installationId !== deploymentId)) {
      throw new Error('Invalid engine member.');
    }
    const { requiresMember: _, ...rest } = input;
    call = { ...rest, member };
  }
  if (maxThinkingTokens === undefined || call?.op !== 'claim' || !call.request?.command?.turn) return call;
  const { command } = call.request;
  return { ...call, request: { ...call.request, command: { ...command, turn: { ...command.turn, maxThinkingTokens } } } };
}
