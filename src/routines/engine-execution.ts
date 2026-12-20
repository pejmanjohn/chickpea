import { assertInstallationOwnership } from '../config/installation-scope.ts';
import { engineEnv } from '../config/installation-admission.ts';
import { setTimeout as delay } from 'node:timers/promises';
import * as v from 'valibot';
import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME } from '../agents/names.ts';
import { parseRoutineExecutionInitialData } from '../agents/routine-execution-data.ts';
import type { ScopedEngineDecision, OccurrenceAuthority } from '../config/engine-authority.ts';
import type { TagStateRpc } from '../config/state-rpc.ts';
import { ENGINE_TURN_MAX_MS } from '../sandbox/native/daemon-protocol.ts';
import { engineId } from '../sandbox/native/engine-spec.ts';
import { occurrenceId } from '../sandbox/native/engine-config.ts';
import type { OccurrenceTarget } from '../sandbox/native/engine-host.ts';
import { sha256HexNode } from '../security/digest.ts';
import type { EngineRun, RoutineStoreLogic } from './store.ts';
import type { RoutineAgentDispatchEnvelopeV2 } from './types.ts';

export type ExecutionLookup = { kind: 'engine_execution'; v: 1; instanceId: string; submissionId: string; withInput?: true };
export type ExecutionReply = {
  kind: 'engine_execution';
  v: 1;
  envelope?: RoutineAgentDispatchEnvelopeV2;
  pending?: true;
  execution: (Omit<OccurrenceTarget, 'occurrenceId'> & { occurrenceId: string; attemptId: string }) | null;
};

/** Stop needs the same target even when the dispatch acknowledgement was lost. */
export function runningEngine(store: RoutineStoreLogic, id: string) {
  const run = store.getRun(id);
  const envelope = run?.flueAgentEnvelope;
  if (!run || run.status !== 'running' || run.startedAt === null || envelope?.schemaVersion !== 2) return;
  const raw = store.db.get('SELECT engine_run_json FROM routine_runs WHERE id = ?', id)?.engine_run_json;
  if (typeof raw !== 'string') return;
  const marker = JSON.parse(raw) as EngineRun;
  if (marker?.v !== 1 || !marker.firstJobId || marker.agentId !== run.resolvedAgentId ||
      marker.runsAsMembershipId !== run.resolvedRunsAsMembershipId) return;
  const { runtimePlan: plan } = parseRoutineExecutionInitialData(envelope.initialData);
  assertInstallationOwnership(plan.installation, engineEnv(store.db));
  if (plan.runtimeModelRoute?.source !== 'native_engine' || plan.agentId !== marker.agentId ||
      plan.actorMembershipId !== marker.runsAsMembershipId) return;
  if (plan.runtimeModelRoute.engine === 'codex' &&
      marker.requesterMembershipId !== (run.triggerSource === 'run_now' ? marker.runsAsMembershipId : undefined)) return;
  const { instanceId, attemptId } = envelope;
  const admission = store.listAdmissions(id).find(item => item.attemptId === attemptId);
  if (!admission || envelope.idempotencyKey !== attemptId) return;
  const digest = sha256HexNode(`flue-submission-key\n${CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME}\n${instanceId}\n${attemptId}`);
  const target: OccurrenceTarget = {
    occurrenceId: occurrenceId(id), instanceId, submissionId: 'sub_ik_' + digest.slice(0, 32),
    agentId: plan.agentId, runsAsMembershipId: marker.runsAsMembershipId,
    engine: plan.runtimeModelRoute.engine, model: plan.model, firstJobId: marker.firstJobId,
    expiresAt: Math.min(run.deadlineAt, run.startedAt + ENGINE_TURN_MAX_MS),
  };
  const limited = marker.refusal?.v === 1 && marker.refusal.kind === 'plan_limit';
  return { run, admission, plan, target, stopPending: marker.stopPending, limited };
}

export function resolveOccurrence(store: RoutineStoreLogic, subject: OccurrenceAuthority) {
  if (subject.v !== 1 || 'early' in subject) return;
  const current = runningEngine(store, subject.occurrenceId);
  if (!current || current.admission.attemptId !== subject.attemptId ||
      current.target.instanceId !== subject.instanceId || current.target.submissionId !== subject.submissionId) return;
  if (current.stopPending) return 'stopped';
  if (current.limited) return;
  if (current.run.flueAgentSettlement || current.admission.status !== 'attached' ||
      current.admission.flueAgentReceipt?.submissionId !== subject.submissionId) return;
  return current;
}

export function executionReply(store: RoutineStoreLogic, lookup: ExecutionLookup): ExecutionReply {
  const reply: ExecutionReply = { kind: 'engine_execution', v: 1, execution: null };
  if (lookup.v !== 1) return reply;
  const rows = store.db.all(
    `SELECT id, json_extract(flue_agent_envelope_json, '$.attemptId') AS attempt FROM routine_runs
     WHERE status = 'running' AND engine_run_json IS NOT NULL
       AND json_extract(flue_agent_envelope_json, '$.instanceId') = ? LIMIT 2`, lookup.instanceId);
  if (rows.length !== 1) return reply;
  const current = resolveOccurrence(store, { ...lookup, kind: 'occurrence',
    occurrenceId: String(rows[0]!.id), attemptId: String(rows[0]!.attempt) });
  if (current && current !== 'stopped') {
    reply.execution = { ...current.target, attemptId: current.admission.attemptId };
    const envelope = current.run.flueAgentEnvelope;
    if (lookup.withInput && envelope?.schemaVersion === 2) reply.envelope = envelope;
  } else if (lookup.withInput && !current) {
    const staged = runningEngine(store, String(rows[0]!.id));
    if (staged?.target.submissionId === lookup.submissionId && !staged.run.flueAgentSettlement &&
        ['attempting', 'unknown'].includes(staged.admission.status)) reply.pending = true;
  }
  return reply;
}

const text = v.pipe(v.string(), v.nonEmpty());
const executionShape = v.strictObject({
  occurrenceId: text, attemptId: text, instanceId: text, submissionId: text, agentId: text, runsAsMembershipId: text,
  engine: engineId, model: text, firstJobId: v.pipe(v.string(), v.uuid()), expiresAt: v.pipe(v.number(), v.safeInteger()),
});

/** Negotiate once per dispatch. Every permit still needs a fresh, tagged answer. */
export async function lookupOccurrenceExecution(stub: TagStateRpc, instanceId: string, submissionId: string, withInput = false) {
  try {
    const read = () => stub.routinesExecute({ kind: 'engine_execution', v: 1, instanceId, submissionId,
      ...(withInput ? { withInput: true } : {}) });
    let response = await read();
    // Flue can start the submission before dispatch returns its receipt to the host.
    for (let ms = 25; withInput && ms <= 800 && response?.ok && response.value?.kind === 'engine_execution' &&
        response.value.v === 1 && response.value.pending === true; ms *= 2) {
      await delay(ms);
      response = await read();
    }
    if (response?.ok !== true || Object.keys(response).length !== 2 || response.value?.kind !== 'engine_execution' ||
        response.value.v !== 1 || Object.keys(response.value).length !== (withInput ? 4 : 3)) return;
    const envelope = response.value.envelope;
    if (withInput && (envelope?.schemaVersion !== 2 || envelope.instanceId !== instanceId ||
        envelope.attemptId !== response.value.execution?.attemptId || envelope.idempotencyKey !== envelope.attemptId)) return;
    const execution = response.value.execution;
    if (!v.is(executionShape, execution) || execution.instanceId !== instanceId || execution.submissionId !== submissionId) return;
    const target = { ...execution, occurrenceId: occurrenceId(execution.occurrenceId) };
    const subject: OccurrenceAuthority = { kind: 'occurrence', v: 1, instanceId, submissionId,
      occurrenceId: target.occurrenceId, attemptId: execution.attemptId };
    return {
      target, ...(envelope ? { envelope } : {}),
      async check(starting = false): Promise<ScopedEngineDecision> {
        try {
          const request = starting && target.engine === 'codex' ? { ...subject, claimBy: target.expiresAt } : subject;
          const result = await stub.engineAuthority(request, true);
          if (result?.ok !== true || Object.keys(result).length !== 2) return 'turn_ended';
          const answer = result.value;
          if (typeof answer !== 'object' || answer?.kind !== 'occurrence' || answer.v !== 1 ||
              Object.keys(answer).length !== 3) return 'turn_ended';
          if (typeof answer.decision === 'object' && answer.decision?.kind === 'installation' &&
              typeof answer.decision.installationId === 'string' && answer.decision.installationId) return answer.decision;
          if (typeof answer.decision === 'object') return answer.decision?.kind === 'member' && answer.decision.member ? answer.decision : 'turn_ended';
          switch (answer.decision) {
            case 'allowed': case 'stopped': case 'agent_changed': case 'route_changed': case 'not_owner':
            case 'member_inactive': return answer.decision;
            default: return 'turn_ended';
          }
        } catch { return 'turn_ended'; }
      },
    };
  } catch { return; }
}
