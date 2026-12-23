import type { PlatformEnv } from '../config/state-backend.ts';
import { recordCleanupUsage } from './engine-usage.ts';
import { occurrenceHost } from '../sandbox/native/engine-host.ts';
import { stopCancelledAgents } from '../state/pending-work.ts';
import { runningEngine } from './engine-execution.ts';
import { unsettledWritesUncertain } from './recovery-store.ts';
import type { RoutineStoreLogic } from './store.ts';

/** The durable fence stays in place until both objects confirm this exact Stop. */
export async function drainEngineStops(
  store: RoutineStoreLogic,
  env: PlatformEnv,
  abort?: (instanceId: string, uid?: string) => Promise<void>,
): Promise<void> {
  const pending = store.db.all(
    `SELECT id FROM routine_runs WHERE status = 'running' AND json_extract(engine_run_json, '$.stopPending') = 1`,
  );
  await Promise.allSettled(pending.map(async row => {
    const current = runningEngine(store, String(row.id));
    if (!current?.stopPending) return;
    const { run, admission, target } = current;
    const { instanceId, firstJobId } = target;
    const receipt = admission.flueAgentReceipt;
    const uid = receipt?.submissionId === target.submissionId ? receipt.uid : undefined;
    const host = occurrenceHost(env, target);
    const [revoked, aborted] = await Promise.all([
      host.stop(),
      stopCancelledAgents([{ kind: 'routine_agent', target: { instanceId, ...(uid ? { uid } : {}) } }],
        abort && (() => abort(instanceId, uid))),
    ]);
    if (!revoked || aborted.notStopped) return;
    await recordCleanupUsage(store, env, current, host, 'stopped').catch(() => {
      console.warn('[chickpea] A stopped routine could not record its engine usage');
    });
    const settlement = run.flueAgentSettlement;
    const uncertain = settlement
      ? (settlement.outcome !== 'completed' && settlement.failureClass === 'unknown_external_outcome') ||
        ((run.sideEffects ?? settlement.sideEffects)?.uncertainWrites ?? 0) > 0
      : unsettledWritesUncertain(store, run);
    store.transitionRun({
      occurrenceId: run.id, from: ['running'], to: 'skipped', at: store.now(),
      ...(uncertain ? { failureClass: 'unknown_external_outcome' } as const : {}),
    }, firstJobId);
  }));
}
