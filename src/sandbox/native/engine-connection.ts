import { deploymentServesManyInstallations } from '../../config/installation-scope.ts';
import { splitThinkingBudget } from './engine-link-budget.ts';
import type { EngineSandbox } from './engine-host.ts';
import { nativeEnginesConfigured, type EngineSandboxId } from './engine-config.ts';

function engineStub(env: unknown, id: EngineSandboxId) {
  if (!nativeEnginesConfigured(env) || deploymentServesManyInstallations(env)) throw new Error('Engine unavailable.');
  return env.ENGINE.get(env.ENGINE.idFromName(id));
}

/** Mint a stub in this invocation. Speculative prepare never reconnects. */
export function connectEngine(env: unknown, id: EngineSandboxId): EngineSandbox {
  const stub = engineStub(env, id);
  return { async engineLink(input) {
    const { call, maxThinkingTokens, member } = splitThinkingBudget(input);
    const result = await (member ? stub.engineLink(call, maxThinkingTokens, member) :
      maxThinkingTokens === undefined ? stub.engineLink(call) : stub.engineLink(call, maxThinkingTokens));
    if (member && result.ok && result.member !== true) return { ok: false, reason: 'unavailable' };
    if (input.op !== 'render' && result.ok && result.report?.refusal?.kind === 'rejected') {
      const { tagStateStub } = await import('../../config/state-rpc.ts');
      const owner = input.op === 'exchange' ? input.request.job.fundingId : input.turn.ownerMembershipId;
      const saved = await tagStateStub(env as Record<string, unknown>).engineRejected(owner, result.report.refusal.id);
      if (!saved.ok) throw new Error('Engine authority unavailable.');
    }
    return result;
  } };
}
