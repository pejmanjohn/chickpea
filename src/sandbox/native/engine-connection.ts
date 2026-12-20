import { deploymentServesManyInstallations } from '../../config/installation-scope.ts';
import type { EngineSandbox } from './engine-host.ts';
import { nativeEnginesConfigured, type EngineSandboxId } from './engine-config.ts';

/** Mint a stub in this invocation. Speculative prepare never reconnects. */
export function connectEngine(env: unknown, id: EngineSandboxId): EngineSandbox {
  if (!nativeEnginesConfigured(env) || deploymentServesManyInstallations(env)) throw new Error('Engine unavailable.');
  const stub = env.ENGINE.get(env.ENGINE.idFromName(id));
  return { engineLink(call) {
    // Older companions reject extra projection keys but ignore a trailing RPC
    // argument. They keep strict effort matching without retrying the claim.
    if (call.op !== 'claim' || call.request.command.turn.maxThinkingTokens === undefined) return stub.engineLink(call);
    const { job, command } = call.request;
    const { maxThinkingTokens, ...turn } = command.turn;
    return stub.engineLink({ ...call, request: { job, command: { ...command, turn } } }, maxThinkingTokens);
  } };
}
