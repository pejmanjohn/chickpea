import type { PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub, type TagStateRpc } from '../config/state-rpc.ts';
import { occurrenceHost, type OccurrenceTarget } from '../sandbox/native/engine-host.ts';
import { recordCleanupUsage } from './engine-usage.ts';
import { runningEngine } from './engine-execution.ts';
import type { RoutineStoreLogic } from './store.ts';

type Attempt = { occurrenceId: string; attemptId: string; submissionId: string };
export type ReportRequest = Attempt & {
  kind: 'engine_report'; v: 1; action: 'ready' | 'plan_limit' | 'recover';
};
export type ReportReply = { kind: 'engine_report'; v: 1; status: 'ready' | 'plan_limit' | 'unavailable' };

function attached(store: RoutineStoreLogic, request: Attempt) {
  const current = runningEngine(store, request.occurrenceId);
  if (!current || current.stopPending || current.run.flueAgentSettlement ||
      current.admission.status !== 'attached' || current.admission.attemptId !== request.attemptId ||
      current.target.submissionId !== request.submissionId ||
      current.admission.flueAgentReceipt?.submissionId !== request.submissionId) return;
  return current;
}

export async function engineReportReply(
  store: RoutineStoreLogic, env: PlatformEnv, request: ReportRequest,
): Promise<ReportReply> {
  const reply: ReportReply = { kind: 'engine_report', v: 1, status: 'unavailable' };
  if (request.v !== 1 || Object.keys(request).length !== 6) return reply;
  const current = attached(store, request);
  if (!current) return reply;
  if (current.limited) return { ...reply, status: 'plan_limit' };
  if (request.action === 'ready') return { ...reply, status: 'ready' };
  if (request.action === 'recover') {
    // Flue may have lost its last exchange. Only the winning cold job can read it back.
    const host = occurrenceHost(env, current.target);
    if (!await host.stop()) return reply;
    const refusal = await recordCleanupUsage(store, env, current, host, 'error');
    if (refusal?.v !== 1 || refusal.kind !== 'plan_limit' ||
        attached(store, request)?.target.firstJobId !== current.target.firstJobId) return reply;
  } else if (request.action !== 'plan_limit') return reply;
  store.db.run(
    `UPDATE routine_runs SET engine_run_json = json_set(engine_run_json, '$.refusal', json('{"v":1,"kind":"plan_limit"}'))
     WHERE id = ?`, request.occurrenceId,
  );
  return { ...reply, status: 'plan_limit' };
}

async function exchange(stub: TagStateRpc, target: Attempt, action: ReportRequest['action']) {
  try {
    const { occurrenceId, attemptId, submissionId } = target;
    const result = await stub.routinesExecute({ kind: 'engine_report', v: 1, action, occurrenceId, attemptId, submissionId });
    if (result?.ok === true && Object.keys(result).length === 2 && result.value?.kind === 'engine_report' &&
        result.value.v === 1 && Object.keys(result.value).length === 3) return result.value.status;
  } catch { /* An old store cannot attest to this attempt. */ }
}

export async function prepareOccurrenceReports(stub: TagStateRpc, target: OccurrenceTarget & Attempt) {
  if (await exchange(stub, target, 'ready') !== 'ready') return;
  return {
    earlyRequestId: target.firstJobId,
    async onPlanLimit() {
      if (await exchange(stub, target, 'plan_limit') !== 'plan_limit') throw new Error('Engine report unavailable.');
    },
  };
}

export async function occurrencePlanLimited(env: PlatformEnv, target: Attempt) {
  try {
    return await exchange(tagStateStub(env), target, 'recover') === 'plan_limit';
  } catch { return false; }
}
