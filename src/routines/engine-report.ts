import { EngineStepError } from '../observability/engine-failure.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub, type TagStateRpc } from '../config/state-rpc.ts';
import { occurrenceHost, type OccurrenceTarget } from '../sandbox/native/engine-host.ts';
import { recordCleanupUsage } from './engine-usage.ts';
import { runningEngine } from './engine-execution.ts';
import type { RoutineStoreLogic } from './store.ts';

const hostedRefusals = ['capacity', 'route_changed', 'renewal_failed', 'member_inactive', 'agent_changed'] as const;
type HostedRefusal = typeof hostedRefusals[number];
export type OccurrenceRefusal = 'plan_limit' | HostedRefusal;
type Attempt = { occurrenceId: string; attemptId: string; submissionId: string };
export type ReportRequest = Attempt & {
  kind: 'engine_report'; v: 1; action: 'ready' | OccurrenceRefusal | 'unspent_plan_limit' | 'recover';
};
export type ReportReply = { kind: 'engine_report'; v: 1; status: 'ready' | OccurrenceRefusal | 'unavailable' };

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
  // Older limit markers do not prove that the first launch was refused.
  if (current.refusal && (request.action !== 'recover' || current.unspent)) return { ...reply, status: current.refusal };
  if (request.action === 'ready') return { ...reply, status: 'ready' };
  if (request.action === 'recover') {
    // Flue may have lost its last exchange. Only the winning cold job can read it back.
    const host = occurrenceHost(env, current.target);
    const refusal = await host.stop() ? await recordCleanupUsage(store, env, current, host, 'error') : undefined;
    const live = attached(store, request);
    if (live?.target.firstJobId !== current.target.firstJobId) return reply;
    if (live.refusal) return { ...reply, status: live.refusal };
    if (refusal?.v !== 1 || refusal.kind !== 'plan_limit') return reply;
  } else if (request.action !== 'plan_limit' && request.action !== 'unspent_plan_limit' &&
      (!current.plan.installation || !hostedRefusals.includes(request.action))) return reply;
  const unspent = request.action === 'unspent_plan_limit';
  const status = request.action === 'recover' || unspent ? 'plan_limit' : request.action;
  store.db.run(
    `UPDATE routine_runs SET engine_run_json = json_set(engine_run_json, '$.refusal', json(?))
     WHERE id = ? AND json_extract(engine_run_json, '$.refusal') IS NULL`,
    JSON.stringify({ v: 1, kind: status, ...(unspent ? { unspent: true } : {}) }), request.occurrenceId,
  );
  return { ...reply, status: attached(store, request)?.refusal ?? 'unavailable' };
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
    async onRefusal(reason: HostedRefusal) {
      if (await exchange(stub, target, reason) !== reason) throw new EngineStepError('engine_report_unavailable', 'Engine report unavailable.');
    },
    async onPlanLimit(unspent = false) {
      // Older stores know only the conservative marker.
      if (unspent && await exchange(stub, target, 'unspent_plan_limit') === 'plan_limit') return;
      if (await exchange(stub, target, 'plan_limit') !== 'plan_limit') throw new EngineStepError('engine_report_unavailable', 'Engine report unavailable.');
    },
  };
}

export async function occurrenceRefusal(env: PlatformEnv, target: Attempt) {
  try {
    const status = await exchange(tagStateStub(env), target, 'recover');
    return status === 'plan_limit' ? status : hostedRefusals.find(reason => reason === status);
  } catch { /* No attested refusal. */ }
}
