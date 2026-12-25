import { closedEnding, engineStepCauses, type EngineEnding } from './engine-failure.ts';
import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import type { OccurrenceRefusal } from '../routines/engine-report.ts';
import type { RoutineExecutionInitialData } from '../agents/routine-execution-data.ts';
import type { RoutineAdmissionAttempt, RoutineFailureClass, RoutineRun } from '../routines/types.ts';
import { closedProviderFacts, knownErrorKind, knownPlatformReset, settlementFailureFacts } from './error-facts.ts';
import { opaqueId } from '../work/opaque-id.ts';
import { opaqueRunRef } from './runtime-latency.ts';

type RunKind = 'scheduled' | 'event';
type RunEngine = 'api_anthropic' | 'api_openai' | 'api_openrouter' | 'api_workers_ai' | 'api_gemini'
  | 'claude_subscription' | 'chatgpt_subscription' | 'none';
const stages = ['admission', 'prepare', 'dispatch', 'model', 'tool', 'result', 'delivery', 'authorization', 'storage'] as const;
export type RunStage = typeof stages[number];

const refusals = ['capacity', 'plan_limit', 'route_changed', 'renewal_failed', 'member_inactive', 'agent_changed'] as const;
export const modelProblems = ['model_connection_missing', 'model_connection_unread', 'model_unsupported'] as const;
const causes = [
  ...engineStepCauses,
  'provider_http', 'provider_stream_cut', 'provider_timeout', 'context_too_long',
  'provider_connection_failed', 'provider_stream_error', 'engine_step_failed', 'engine_stopped',
  'subscription_busy', 'web_access_unavailable', 'monthly_hours', 'model_route_unavailable',
  ...modelProblems,
  'tool_input_validation', 'tool_output_validation', 'submission_timeout', 'submission_interrupted',
  'submission_retry_exhausted', 'uncertain_write', 'result_invalid', 'delivery_failed',
  'access_denied', 'credential_unavailable', 'deadline_exceeded', 'out_of_usage',
  'installation_not_admitted', 'event_not_kept', 'admission_failed', 'schedule_skipped',
  'keyring_unavailable', 'cancelled', 'superseded', 'unknown',
  ...refusals.map(reason => `engine_${reason}` as const),
] as const;
export type RunFailureCause = typeof causes[number];
const boundaries = ['flue_internal_error', 'durable_object_reset', 'routine_prepare', 'routine_execution', 'saved_settlement'] as const;
type Boundary = typeof boundaries[number];
type KnownRunFailureCause = Exclude<RunFailureCause, 'unknown'>;
export type RunFailure = ({ cause: KnownRunFailureCause; swallowedAt?: never } | { cause: 'unknown'; swallowedAt: Boundary }) & {
  stage: RunStage;
  detail?: ReturnType<typeof closedProviderFacts>;
  engineRefusal?: OccurrenceRefusal;
  ending?: EngineEnding;
  errorKind?: string;
  platformReset?: string;
  slackErrorCode?: string;
  modelSteps?: number;
};

const classes = {
  access_denied: 'access_denied', creator_ineligible: 'access_denied', assignment_missing: 'access_denied',
  channel_ineligible: 'access_denied', policy_denied: 'access_denied', credential_unavailable: 'credential_unavailable',
  capacity_limited: 'admission_failed', spend_limited: 'out_of_usage', admission_unknown: 'admission_failed',
  deadline_exceeded: 'deadline_exceeded', result_invalid: 'result_invalid', unknown_external_outcome: 'uncertain_write',
  channel_destination_unavailable: 'delivery_failed', direct_thread_unavailable: 'delivery_failed',
  slack_rate_limited: 'delivery_failed', delivery_unknown: 'delivery_failed', schedule_invalid: 'admission_failed',
  workflow_interrupted: null, internal_error: null, tool_failed: null,
} as const satisfies Record<RoutineFailureClass, KnownRunFailureCause | null>;

export function knownSlackCode(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(value);
}

export function runCount(value?: number) {
  return value !== undefined && Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : undefined;
}

/** The write failed or its commit is uncertain. Never report a committed outcome. */
export function emitStorageFailure(id: string, error: unknown) {
  try {
    const facts = settlementFailureFacts(error);
    const platformReset = facts.find(f => f.platformReset)?.platformReset;
    console.error({ component: 'runtime', event: 'run.failed', runRef: opaqueRunRef(id),
      outcome: 'unconfirmed', stage: 'storage', cause: 'storage_failed',
      errorKind: facts.findLast(f => f.kind !== 'unknown')?.kind, platformReset });
  } catch { /* Preserve the write error. */ }
}

export function runEngine(plan?: Pick<RuntimePlanV2, 'model' | 'runtimeModelRoute'>): RunEngine {
  const route = plan?.runtimeModelRoute;
  if (route?.source === 'native_engine') return route.engine === 'codex' ? 'chatgpt_subscription' : 'claude_subscription';
  if (route?.source === 'chatgpt_plan') return 'chatgpt_subscription';
  if (route?.source === 'openrouter_live_catalog') return 'api_openrouter';
  switch (plan?.model?.split('/')[0]) {
    case 'anthropic': return 'api_anthropic';
    case 'openai': return 'api_openai';
    case 'openrouter': return 'api_openrouter';
    case 'google': return 'api_gemini';
    case 'cloudflare-workers-ai':
    case 'cloudflare': return 'api_workers_ai';
    default: return 'none';
  }
}

const skips = {
  installation_not_admitted: 'installation_not_admitted', event_not_kept: 'event_not_kept',
  keyring_unavailable: 'keyring_unavailable', trigger_source_mismatch: 'admission_failed',
  unresolved_assignment: 'access_denied', agent_app_unavailable: 'credential_unavailable',
  missed_schedule: 'schedule_skipped', overlap: 'schedule_skipped', admission_grace_expired: 'schedule_skipped',
} as const satisfies Record<string, KnownRunFailureCause>;

export function validRunFailure(diagnostic?: RunFailure): diagnostic is RunFailure {
  return !!diagnostic && causes.includes(diagnostic.cause) && stages.includes(diagnostic.stage)
    && (diagnostic.cause !== 'unknown' || boundaries.includes(diagnostic.swallowedAt));
}

/** Keep the shared classifier off the Worker startup path. */
export async function classifyTurnFailure(
  ...args: Parameters<typeof import('../routines/execution-failure.ts').runFailure>
): Promise<RunFailure> {
  try {
    return (await import('../routines/execution-failure.ts')).runFailure(...args);
  } catch {
    return { stage: args[1], cause: 'unknown', swallowedAt: 'routine_execution' };
  }
}

export type RunFailureSignal = { cause: RunFailureCause; stage: RunStage; runRef: string };

/** Called only for newly committed endings. A replay never reaches the sink. */
export function emitRunFailed(
  run: RoutineRun,
  admissions: () => RoutineAdmissionAttempt[],
  diagnostic?: RunFailure,
  refusal?: OccurrenceRefusal,
): RunFailureSignal | undefined {
  let signal: RunFailureSignal | undefined;
  try {
    const kind: RunKind = run.triggerSource === 'event' ? 'event' : 'scheduled';
    const engine = runEngine((run.flueAgentEnvelope?.initialData as RoutineExecutionInitialData | undefined)?.runtimePlan);
    const skipReason = run.skipReason && Object.hasOwn(skips, run.skipReason) ? run.skipReason as keyof typeof skips : undefined;
    // A transition can arrive over RPC. Recheck even the transient fields here.
    const original = validRunFailure(diagnostic) ? diagnostic : undefined;
    const failureClass = run.failureClass && Object.hasOwn(classes, run.failureClass) ? run.failureClass : null;
    const engineRefusal = refusals.find(reason => reason === (refusal ?? original?.engineRefusal));
    const completed = run.flueAgentSettlement?.outcome === 'completed';
    const cause: RunFailureCause = run.status === 'cancelled' || run.status === 'superseded' ? run.status
      : skipReason ? skips[skipReason]
      : original?.cause === 'engine_stopped' || original?.cause === 'monthly_hours' ? original.cause
      : engineRefusal ? `engine_${engineRefusal}`
      // A named cause from before the run is closer than the class its ending was stored under.
      : original?.stage === 'prepare' && original.cause !== 'unknown' ? original.cause
      : (failureClass && classes[failureClass]) ?? original?.cause ??
        (run.status === 'skipped' ? 'schedule_skipped' : completed ? 'delivery_failed' : 'unknown');
    let attempts: RoutineAdmissionAttempt[] = [];
    try { attempts = admissions(); } catch { /* A missing receipt must not hide the ending. */ }
    const flueSubmissionRefs = attempts.flatMap(a => a.flueAgentReceipt
      ? [opaqueId('fluesubmission', a.flueAgentReceipt.submissionId)] : []).slice(-8);
    const stage = original?.stage ?? (completed ? 'delivery'
      : run.flueAgentSettlement || flueSubmissionRefs.length ? 'model' : run.flueAgentEnvelope ? 'dispatch' : 'admission');
    const runRef = opaqueRunRef(run.canonicalRunId ?? run.id);
    // The operator incident uses exactly these checked values, even if logging throws.
    if (runRef) signal = { cause, stage, runRef };
    console[run.status === 'failed' ? 'error' : 'warn']({
      component: 'runtime', event: 'run.failed', kind, engine, runRef,
      outcome: run.status, failureClass,
      ...(skipReason ? { skipReason } : {}),
      cause, stage, ...closedEnding(original?.ending), ...(engineRefusal ? { engineRefusal } : {}), ...closedProviderFacts(original?.detail ?? {}),
      ...(knownErrorKind(original?.errorKind) ? { errorKind: original.errorKind } : {}),
      ...(knownPlatformReset(original?.platformReset) ? { platformReset: original.platformReset } : {}),
      ...(knownSlackCode(original?.slackErrorCode) ? { slackErrorCode: original.slackErrorCode } : {}),
      modelSteps: runCount(original?.modelSteps),
      ...(cause === 'unknown' ? { swallowedAt: original?.swallowedAt ?? 'saved_settlement' } : {}),
      attempt: runCount(attempts.at(-1)?.attempt ?? 0),
      elapsedMs: Math.max(0, run.finishedAt! - (run.startedAt ?? run.queuedAt)),
      toolCalls: runCount(run.toolCallCount), flueSubmissionRefs,
    });
  } catch {
    // Telemetry must never affect settlement.
  }
  return signal;
}
