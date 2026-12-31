import { installationScopeOf } from '../config/installation-scope.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { InstallationBindingLogic } from '../identity/installation-binding.ts';
import type { ParsedWorkspaceInvocation } from '../slack/workspace-invocation-command.ts';
import { workspaceInvocationHost, workspaceRecoveryHost } from '../slack/workspace-turn-host.ts';
import type { RunId } from '../work/types.ts';
import { schemaInstallRequired, type StateDb } from './state-db.ts';
import type { TagStateStores } from './tag-state-stores.ts';

// Run only inside the state owner's schema transaction, before its version
// marker. No registration or table creation is required on standalone hosts.
export function installWorkspaceTurnSchema(db: StateDb, env: PlatformEnv) {
  if (!schemaInstallRequired(db) || !installationScopeOf(env)) return;
  const installed = workspaceInvocationHost();
  if (!installed?.host.installSchema) return;
  // The borrowed executor expires on return, including when a JavaScript
  // installer accidentally returns a promise or saves it for later use.
  let open = true;
  let result: unknown;
  try {
    result = installed.host.installSchema({
      schema: 'install',
      exec(sql) {
        if (!open) throw new Error('Workspace schema installation has ended.');
        db.exec(sql);
      },
    });
  } finally {
    open = false;
  }
  if (result !== undefined || !installed.current()) {
    if (result instanceof Promise) void result.catch(() => {});
    throw new Error('Workspace schema installation did not complete synchronously.');
  }
}

/** One instance per installation state owner. Recovery retains the lifetime
 * of its receipt. Invocation claims live only for their own RPC. */
export function createWorkspaceTurnRecovery(
  activeStores: () => TagStateStores | undefined, waitUntil: (task: Promise<unknown>) => void,
) {
  const recovering = new Set<string>();
  const claims = new Map<string, number>();
  const preparing = new Set<string>();

  // The installation keeps the original stores from preparation through
  // publication. This is a local lifetime, never a launch or a receipt.
  // prepareWorkspaceReadContext and claim still check the complete job.
  async function begin(
    env: PlatformEnv, runId: string, turnId: string, signal: AbortSignal, available: () => boolean,
  ) {
    const installed = workspaceInvocationHost();
    const installationId = installationScopeOf(env)?.installationId;
    if (!installed || !installationId || typeof runId !== 'string' || !/^run_[0-9a-f]{40}$/.test(runId) ||
        typeof turnId !== 'string' || !turnId || signal.aborted || !available() ||
        recovering.has(runId) || claims.has(runId) || preparing.has(runId)) return;
    const stores = activeStores();
    if (!stores) return;
    const { host, current } = installed;
    const { read, invocation } = host;
    let closed = false;
    function dispose() {
      if (closed) return;
      closed = true;
      preparing.delete(runId);
    }
    // Losing authority is permanent, but the writer can still be draining.
    // After handoff only explicit disposal can release the restore fence.
    let valid = true;
    function ownerCurrent() {
      valid = valid && !closed && !signal.aborted && available() && activeStores() === stores && current() &&
        host.read === read && host.invocation === invocation;
      return valid;
    }
    preparing.add(runId);
    signal.addEventListener('abort', dispose, { once: true });
    let opened = false;
    try {
      const { readRunnerWorkspaceJob } = await import('../slack/held-workspace-turn.ts');
      if (!ownerCurrent() || InstallationBindingLogic.read(stores.config.db)?.installationId !== installationId ||
          readRunnerWorkspaceJob(stores.config.db, runId)?.job.id !== turnId || !ownerCurrent()) return;
      opened = true;
      return { env, stores, runId: runId as RunId, turnId, read, ownerCurrent, [Symbol.dispose]: dispose };
    } finally {
      signal.removeEventListener('abort', dispose);
      if (!opened) dispose();
    }
  }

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
        recovering.has(runId) || claims.has(runId) || preparing.has(runId)) return false;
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
  return { begin, claim, recover, pending: () => preparing.size > 0 || recovering.size > 0 || claims.size > 0 };
}
