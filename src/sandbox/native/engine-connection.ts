import { deploymentServesManyInstallations } from '../../config/installation-scope.ts';
import { nativeEnginesConfigured, type EngineSandboxId } from './engine-config.ts';

/** Mint a stub in this invocation. Speculative prepare never reconnects. */
export function connectEngine(env: unknown, id: EngineSandboxId) {
  if (!nativeEnginesConfigured(env) || deploymentServesManyInstallations(env)) throw new Error('Engine unavailable.');
  return env.ENGINE.get(env.ENGINE.idFromName(id));
}
