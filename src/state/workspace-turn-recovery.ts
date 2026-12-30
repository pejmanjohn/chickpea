import type { PlatformEnv } from '../config/state-backend.ts';
import { workspaceRecoveryHost } from '../slack/workspace-turn-host.ts';
import type { RunId } from '../work/types.ts';
import type { TagStateStores } from './tag-state-stores.ts';

/** One instance per installation state owner. A dropped RPC must not
 * abandon an in-flight receipt. A second caller never joins its outcome. */
export function createWorkspaceTurnRecovery(
  activeStores: () => TagStateStores | undefined, waitUntil: (task: Promise<unknown>) => void,
) {
  const pending = new Set<string>();
  async function recover(env: PlatformEnv, runId: string): Promise<boolean> {
    const installed = workspaceRecoveryHost();
    if (!installed || typeof runId !== 'string' || !/^run_[0-9a-f]{40}$/.test(runId) || pending.has(runId)) return false;
    const stores = activeStores();
    if (!stores) return false;
    const ownerCurrent = () => installed.current() && activeStores() === stores;
    pending.add(runId);
    let retained = false;
    const task = import('../slack/workspace-recovery.ts')
      .then(runtime => retained && runtime.recoverRegisteredTurn({ env, stores, runId: runId as RunId, ownerCurrent }, installed.host))
      .catch(() => false)
      .finally(() => pending.delete(runId));
    try {
      waitUntil(task);
      retained = true;
    } catch {
      // Without a lifetime for the receipt, never start the operation.
      return false;
    }
    return task;
  }
  return { recover, pending: () => pending.size > 0 };
}
