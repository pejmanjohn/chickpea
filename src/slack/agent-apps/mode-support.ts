import type { PlatformEnv } from '../../config/state-backend.ts';
import { tagStateStub } from '../../config/state-rpc.ts';

/**
 * Whether the installation's state store, which applies every change made
 * through Chickpea in Slack, runs code that knows the mode. A deploy leaves it
 * on the code before for minutes, and code from before the mode refuses the
 * question; a store that cannot be asked counts as not yet. Node has no state
 * store binding and one process.
 */
export async function stateStoreKnowsMode(env: PlatformEnv | undefined): Promise<boolean> {
  if (!env?.TAG_STATE) return true;
  try {
    return (await tagStateStub(env).threadRunnerTurn({ kind: 'knowsAgentAppsMode' })).ok;
  } catch {
    return false;
  }
}
