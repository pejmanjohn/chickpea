import type { EngineTurnRef } from './engine-contract.ts';
import { engineBound, enginesConfigured, engineEnrolled } from '../../config/installation-admission.ts';
import { installationScopeOfObjectName, requireInstallationScope } from '../../config/installation-scope.ts';
import { codexOperatorEnabled } from '../../config/agent-funding-read.ts';
import { codexPayment, splitThinkingBudget } from './engine-link-budget.ts';
import type { EngineSandbox } from './engine-host.ts';
import type { EngineSandboxId } from './engine-config.ts';

/** Mint a stub in this invocation. Speculative prepare never reconnects. */
export function connectEngine(env: unknown, id: EngineSandboxId, active?: EngineTurnRef): EngineSandbox {
  if (!engineBound(env)) throw new Error('Engine unavailable.');
  const installationId = requireInstallationScope(env)?.installationId;
  if (installationScopeOfObjectName(id)?.installationId !== installationId) throw new Error('Engine unavailable.');
  const stub = env.ENGINE.get(env.ENGINE.idFromName(id));
  return { async engineLink(input) {
    if (input.installationId !== undefined && input.installationId !== installationId ||
        installationId && (input.deploymentId !== undefined ||
        'member' in input && input.member && input.member.scope.installationId !== installationId)) {
      return { ok: false, reason: 'no_grant' };
    }
    if (input.op === 'prepare' || input.op === 'claim' ||
        input.op === 'exchange' && ['start', 'permit', 'result'].includes(input.request.command.kind)) {
      const turn = input.op === 'exchange' ? active : input.turn;
      if (installationId ? !turn || !engineEnrolled(env, { ...turn, engine: turn.engine ?? 'claude-code' }) : !enginesConfigured(env)) {
        return { ok: false, reason: 'no_grant' };
      }
    }
    const { call, maxThinkingTokens, member, deploymentId } = splitThinkingBudget(installationId ? { ...input, installationId } : input);
    const operator = codexPayment(call);
    if (operator && !codexOperatorEnabled(env)) return { ok: false, reason: 'no_grant' };
    const result = await (deploymentId ? stub.engineLink(call, maxThinkingTokens, member, deploymentId) :
      member ? stub.engineLink(call, maxThinkingTokens, member) :
      maxThinkingTokens === undefined ? stub.engineLink(call) : stub.engineLink(call, maxThinkingTokens));
    if (result.ok && result.installationId !== installationId) return { ok: false, reason: 'unavailable' };
    if (operator && result.ok && result.codexOperator !== true) return { ok: false, reason: 'unavailable' };
    if (member && result.ok && result.member !== true) return { ok: false, reason: 'unavailable' };
    if (input.op !== 'render' && result.ok && result.report?.refusal?.kind === 'rejected') {
      const { tagStateStub } = await import('../../config/state-rpc.ts');
      const owner = input.op === 'exchange' ? input.request.job.fundingId : input.turn.ownerMembershipId;
      const saved = await tagStateStub(env).engineRejected(owner, result.report.refusal.id);
      if (!saved.ok) throw new Error('Engine authority unavailable.');
    }
    return result;
  } };
}
