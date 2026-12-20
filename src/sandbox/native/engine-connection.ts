import { deploymentServesManyInstallations } from '../../config/installation-scope.ts';
import { splitThinkingBudget } from './engine-link-budget.ts';
import type { EngineSandbox } from './engine-host.ts';
import { nativeEnginesConfigured, type EngineSandboxId } from './engine-config.ts';

/** Mint a stub in this invocation. Speculative prepare never reconnects. */
export function connectEngine(env: unknown, id: EngineSandboxId): EngineSandbox {
  if (!nativeEnginesConfigured(env) || deploymentServesManyInstallations(env)) throw new Error('Engine unavailable.');
  const stub = env.ENGINE.get(env.ENGINE.idFromName(id));
  return { engineLink(input) {
    const { call, maxThinkingTokens } = splitThinkingBudget(input);
    return maxThinkingTokens === undefined ? stub.engineLink(call) : stub.engineLink(call, maxThinkingTokens);
  } };
}
