import type { PlatformEnv } from '../config/state-backend.ts';
import type { ParsedWorkspaceInvocation } from '../slack/workspace-invocation-command.ts';
import { workspaceInvocationHost, workspaceRecoveryHost } from '../slack/workspace-turn-host.ts';
import type { RunId } from '../work/types.ts';
import type { TagStateStores } from './tag-state-stores.ts';

/** One instance per installation state owner. Recovery retains the lifetime
 * of its receipt. Invocation claims live only for their own RPC. */
export function createWorkspaceTurnRecovery(
  activeStores: () => TagStateStores | undefined, waitUntil: (task: Promise<unknown>) => void,
) {
  const recovering = new Set<string>();
  const claims = new Map<string, number>();

  // Let the installation transaction elect the winner. All competitors
  // block restore and same-run recovery, including during the lazy import.
  async function claim(
    env: PlatformEnv, command: ParsedWorkspaceInvocation, available: () => boolean,
  ): Promise<boolean> {
    const { runId } = command;
    const installed = workspaceInvocationHost();
    if (!installed || recovering.has(runId) || !available()) return false;
    const stores = activeStores();
    if (!stores) return false;
    const ownerCurrent = () => available() && activeStores() === stores && installed.current();
    claims.set(runId, (claims.get(runId) ?? 0) + 1);
    try {
      const runtime = await import('../slack/workspace-invocation.ts');
      if (!ownerCurrent()) return false;
      const won = await runtime.claimRegisteredInvocation({ env, stores, ownerCurrent }, installed.host, command);
      return won === true && ownerCurrent();
    } catch {
      // A lost result cannot grant a launch or authorize another attempt.
      return false;
    } finally {
      const remaining = claims.get(runId)! - 1;
      if (remaining) claims.set(runId, remaining);
      else claims.delete(runId);
    }
  }

  async function recover(env: PlatformEnv, runId: string): Promise<boolean> {
    const installed = workspaceRecoveryHost();
    if (!installed || typeof runId !== 'string' || !/^run_[0-9a-f]{40}$/.test(runId) ||
        recovering.has(runId) || claims.has(runId)) return false;
    const stores = activeStores();
    if (!stores) return false;
    const ownerCurrent = () => installed.current() && activeStores() === stores;
    recovering.add(runId);
    let retained = false;
    const task = import('../slack/workspace-recovery.ts')
      .then(runtime => retained && runtime.recoverRegisteredTurn({ env, stores, runId: runId as RunId, ownerCurrent }, installed.host))
      .catch(() => false)
      .finally(() => recovering.delete(runId));
    try {
      waitUntil(task);
      retained = true;
    } catch {
      // Without a lifetime for the receipt, never start the operation.
      return false;
    }
    return task;
  }
  return { claim, recover, pending: () => recovering.size > 0 || claims.size > 0 };
}
