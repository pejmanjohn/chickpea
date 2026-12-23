import { linkReference, traceMainLink } from './engine-link-log.ts';
import { decodeEngine, engineSpec } from './engine-spec.ts';
import type { EngineTurnRef } from './engine-contract.ts';
import { engineBound, enginesConfigured } from '../../config/installation-admission.ts';
import { installationScopeOfObjectName, requireInstallationScope } from '../../config/installation-scope.ts';
import { splitThinkingBudget } from './engine-link-budget.ts';
import { sourceGeneration, validSource } from './engine-source-contract.ts';
import type { EngineSandbox } from './engine-host.ts';
import type { EngineSandboxId } from './engine-config.ts';

/** Mint a stub in this invocation. Speculative prepare never reconnects. */
export function connectEngine(env: unknown, id: EngineSandboxId, active?: EngineTurnRef): EngineSandbox {
  if (!engineBound(env)) throw new Error('Engine unavailable.');
  const installationId = requireInstallationScope(env)?.installationId;
  if (installationScopeOfObjectName(id)?.installationId !== installationId) throw new Error('Engine unavailable.');
  const stub = env.ENGINE.get(env.ENGINE.idFromName(id));
  const turnRef = linkReference(id, stub);
  let acknowledged: string | undefined;
  let used = false;
  return {
    engineLink(input) {
      const reused = used;
      used = true;
      return traceMainLink(turnRef, input, reused, async trace => {
        const deny = { ok: false, reason: 'no_grant' } as const;
        if (input.installationId !== undefined && input.installationId !== installationId ||
            installationId && input.deploymentId !== undefined && input.deploymentId !== installationId) return deny;
        const cleanup = input.op === 'release' || input.op === 'exchange' &&
          (input.request.command.kind === 'stop' || input.request.command.kind === 'erase');
        if (!cleanup && (installationId ? input.installationId !== installationId || input.deploymentId !== installationId ||
            (input.op !== 'claim' && input.op !== 'exchange') || input.request.job.hostId !== id ||
            !(await import('./engine-host.ts')).consumeHostedLink(input) : !enginesConfigured(env))) return deny;
        const source = 'source' in input ? input.source : undefined;
        if (input.op === 'prepare') {
          const { tagStateStub } = await import('../../config/state-rpc.ts');
          trace.stage = 'scope';
          const scope = await tagStateStub(env).engineScope(input.engine);
          if (!scope.ok || !scope.value || !scope.value.installation || !scope.value.connection) return deny;
          if (input.deploymentId !== undefined && input.deploymentId !== scope.value.installation ||
              input.turn.installation !== undefined && input.turn.installation !== scope.value.installation ||
              input.turn.connection !== undefined && input.turn.connection !== scope.value.connection) return deny;
          input = { ...input, turn: { ...input.turn, ...scope.value }, deploymentId: scope.value.installation };
        }
        if (input.op === 'claim' || input.op === 'exchange' && input.request.command.kind === 'permit') {
          if (!validSource(source) || source.installationId !== input.deploymentId ||
              engineSpec(input.request.job.harness)?.provider !== source.provider + '/' ||
              input.op === 'claim' && (input.turn.installation !== input.deploymentId ||
                input.turn.connection !== sourceGeneration(source))) return deny;
        }
        const { call, maxThinkingTokens } = splitThinkingBudget(installationId ? { ...input, installationId } : input);
        trace.stage = 'rpc';
        const result = await (maxThinkingTokens === undefined ? stub.engineLink(call) : stub.engineLink(call, maxThinkingTokens));
        if (!result.ok) return result;
        if (result.installationId !== installationId || source && (result.sourceVersion !== 1 ||
            result.bindingDigest !== source.bindingDigest)) return { ok: false, reason: 'unavailable' };
        const refusal = result.report?.refusal;
        const turn = 'turn' in input ? input.turn : active;
        if (installationId) {
          if (refusal?.v === 1 && refusal.kind === 'rejected' && refusal.proof && refusal.id !== acknowledged) {
            if (!turn) return deny;
            const { tagStateStub } = await import('../../config/state-rpc.ts');
            trace.stage = 'reply';
            const saved = await tagStateStub(env).engineRejected(decodeEngine(turn), refusal.id, refusal.proof);
            if (!saved.ok) throw new Error('Engine authority unavailable.');
            acknowledged = refusal.id;
          }
          return result;
        }
        const renewal = result.listRenewal ?? (refusal?.kind === 'renew' ? refusal.id : undefined);
        const digest = renewal ?? (refusal?.kind === 'rejected' ? refusal.id : undefined);
        if (input.op !== 'render' && digest && digest !== acknowledged) {
          if (!turn) return deny;
          const { tagStateStub } = await import('../../config/state-rpc.ts');
          const state = tagStateStub(env);
          trace.stage = 'reply';
          const saved = renewal ? await state.engineRenew(renewal) : await state.engineRejected(decodeEngine(turn), digest);
          if (!saved.ok) throw new Error('Engine authority unavailable.');
          acknowledged = digest;
        }
        return result;
      });
    },
  };
}
