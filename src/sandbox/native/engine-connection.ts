import { decodeEngine } from './engine-spec.ts';
import type { EngineTurnRef } from './engine-contract.ts';
import { engineBound, enginesConfigured, engineEnrolled } from '../../config/installation-admission.ts';
import { installationScopeOfObjectName, requireInstallationScope } from '../../config/installation-scope.ts';
import { codexMemberSelector, codexOperatorEnabled } from '../../config/agent-funding-read.ts';
import { codexPayment, splitThinkingBudget } from './engine-link-budget.ts';
import type { EngineSandbox } from './engine-host.ts';
import type { EngineSandboxId } from './engine-config.ts';

async function codexMemberAcknowledged(stub: EngineSandbox, owner: string, selector: string) {
  try { return await stub.codexMemberReady?.(owner, selector) === true; }
  catch { return false; }
}

/** Mint a stub in this invocation. Speculative prepare never reconnects. */
export function connectEngine(env: unknown, id: EngineSandboxId, active?: EngineTurnRef): EngineSandbox {
  if (!engineBound(env)) throw new Error('Engine unavailable.');
  const installationId = requireInstallationScope(env)?.installationId;
  if (installationScopeOfObjectName(id)?.installationId !== installationId) throw new Error('Engine unavailable.');
  const stub = env.ENGINE.get(env.ENGINE.idFromName(id));
  let acknowledged: string | undefined;
  return {
    async codexMemberReady(owner, selector) {
      return selector === codexMemberSelector(env) && codexMemberAcknowledged(stub, owner, selector);
    },
    async engineLink(input) {
      if (input.installationId !== undefined && input.installationId !== installationId ||
          installationId && (input.deploymentId !== undefined ||
          'member' in input && input.member && input.member.scope.installationId !== installationId)) {
        return { ok: false, reason: 'no_grant' };
      }
      if (input.op === 'prepare' || input.op === 'claim' ||
          input.op === 'exchange' && ['start', 'permit', 'result'].includes(input.request.command.kind)) {
        const turn = input.op === 'exchange' ? active : input.turn;
        if (installationId ? !turn || !engineEnrolled(env, { ...turn, engine: decodeEngine(turn) }) : !enginesConfigured(env)) {
          return { ok: false, reason: 'no_grant' };
        }
      }
      const { call, maxThinkingTokens, member, deploymentId } = splitThinkingBudget(installationId ? { ...input, installationId } : input);
      const operator = codexPayment(call) && !member;
      if (member?.scope.engine === 'codex' && !codexPayment(call)) return { ok: false, reason: 'no_grant' };
      if (member && codexPayment(call)) {
        if (member.scope.engine !== 'codex' || member.envelope.keyId !== codexMemberSelector(env) || member.scope.installationId !== deploymentId ||
            !('request' in call) || member.scope.membershipId !== call.request.job.fundingId ||
            call.op === 'claim' && !await codexMemberAcknowledged(stub, member.scope.membershipId, member.envelope.keyId)) return { ok: false, reason: 'no_grant' };
      }
      if (operator && !codexOperatorEnabled(env)) return { ok: false, reason: 'no_grant' };
      const result = await (deploymentId ? stub.engineLink(call, maxThinkingTokens, member, deploymentId) :
        member ? stub.engineLink(call, maxThinkingTokens, member) :
        maxThinkingTokens === undefined ? stub.engineLink(call) : stub.engineLink(call, maxThinkingTokens));
      if (result.ok && result.installationId !== installationId) return { ok: false, reason: 'unavailable' };
      if (operator && result.ok && (result.codexOperator !== true || result.member !== undefined)) return { ok: false, reason: 'unavailable' };
      if (member && result.ok && (result.member !== true || result.codexOperator !== undefined)) return { ok: false, reason: 'unavailable' };
      const rejected = result.ok && ((!installationId && codexMemberSelector(env) ? result.listRejected : undefined) ??
        (result.report?.refusal?.kind === 'rejected' ? result.report.refusal.id : undefined));
      if (input.op !== 'render' && rejected && rejected !== acknowledged) {
        const { tagStateStub } = await import('../../config/state-rpc.ts');
        const owner = input.op === 'exchange' ? input.request.job.fundingId : input.turn.ownerMembershipId;
        const saved = await tagStateStub(env).engineRejected(owner, rejected);
        if (!saved.ok) throw new Error('Engine authority unavailable.');
        acknowledged = rejected;
      }
      return result;
    },
  };
}
