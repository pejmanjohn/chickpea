import type { RoutineExecutionInitialData } from '../agents/routine-execution-data.ts';
import type { RoutineAdmissionAttempt, RoutineFailureClass, RoutineRun } from '../routines/types.ts';
import { closedProviderFacts, knownErrorKind, knownPlatformReset, settlementFailureFacts } from '../slack/agent-failure-diagnostics.ts';
import { opaqueId } from '../work/admission.ts';
import { opaqueRunRef } from './runtime-latency.ts';

type RunKind = 'scheduled' | 'event';
type RunEngine = 'api_anthropic' | 'api_openai' | 'api_openrouter' | 'api_workers_ai' | 'api_gemini'
  | 'claude_subscription' | 'chatgpt_subscription' | 'none';
const stages = ['admission', 'prepare', 'dispatch', 'model', 'tool', 'result', 'delivery', 'authorization', 'storage'] as const;
export type RunStage = typeof stages[number];

const RUN_FAILURE_CAUSES = {
  provider_http: 'model', provider_stream_cut: 'model', provider_timeout: 'model', context_too_long: 'model',
  provider_connection_failed: 'model', provider_stream_error: 'model',
  engine_step_failed: 'model', engine_stopped: 'model', uncertain_write: 'tool', result_invalid: 'result', delivery_failed: 'delivery',
  access_denied: 'authorization', credential_unavailable: 'prepare', deadline_exceeded: 'prepare',
  out_of_usage: 'admission', installation_not_admitted: 'admission', event_not_kept: 'admission',
  admission_failed: 'admission', schedule_skipped: 'admission', keyring_unavailable: 'prepare', unknown: 'model',
} as const satisfies Record<string, RunStage>;

export type RunFailureCause = keyof typeof RUN_FAILURE_CAUSES;
const boundaries = ['flue_internal_error', 'durable_object_reset', 'routine_prepare', 'saved_settlement'] as const;
type Boundary = typeof boundaries[number];
type KnownRunFailureCause = Exclude<RunFailureCause, 'unknown'>;
export type RunFailure = ({ cause: KnownRunFailureCause; swallowedAt?: never } | { cause: 'unknown'; swallowedAt: Boundary }) & {
  stage: RunStage;
  detail?: ReturnType<typeof closedProviderFacts>;
  errorKind?: string;
  platformReset?: string;
  slackErrorCode?: string;
  modelSteps?: number;
};

function unknownAt(swallowedAt: Boundary, stage: RunStage): RunFailure {
  return { cause: 'unknown', swallowedAt, stage };
}

const classes = {
  access_denied: 'access_denied', creator_ineligible: 'access_denied', assignment_missing: 'access_denied',
  channel_ineligible: 'access_denied', policy_denied: 'access_denied', credential_unavailable: 'credential_unavailable',
  capacity_limited: 'admission_failed', spend_limited: 'out_of_usage', admission_unknown: 'admission_failed',
  deadline_exceeded: 'deadline_exceeded', result_invalid: 'result_invalid', unknown_external_outcome: 'uncertain_write',
  channel_destination_unavailable: 'delivery_failed', direct_thread_unavailable: 'delivery_failed',
  slack_rate_limited: 'delivery_failed', delivery_unknown: 'delivery_failed', schedule_invalid: 'admission_failed',
  workflow_interrupted: null, internal_error: null, tool_failed: null,
} as const satisfies Record<RoutineFailureClass, KnownRunFailureCause | null>;

export function knownRunFailure(cause: KnownRunFailureCause): RunFailure {
  return { cause, stage: RUN_FAILURE_CAUSES[cause] };
}

const slackCodes = new Set([
  'channel_not_found', 'is_archived', 'not_in_channel', 'ratelimited', 'thread_not_found', 'cannot_reply_to_message',
  'restricted_action_non_threadable_channel', 'restricted_action_thread_locked', 'web_conversation_reference',
  'invalid_auth', 'token_revoked', 'missing_scope', 'msg_too_long', 'invalid_blocks',
]);

export function knownSlackCode(value: unknown): value is string {
  return typeof value === 'string' && slackCodes.has(value);
}

/** Extract evidence before the executor reduces a thrown error to its public failure. */
export function runFailure(error: unknown, at: RunStage): RunFailure {
  const fallback = unknownAt(at === 'prepare' ? 'routine_prepare' : 'flue_internal_error', at);
  try {
    if (at === 'delivery') {
      const code = (error as { slackErrorCode?: string } | undefined)?.slackErrorCode;
      return { ...knownRunFailure('delivery_failed'), ...(knownSlackCode(code) ? { slackErrorCode: code } : {}) };
    }
    const facts = settlementFailureFacts(error, at === 'model');
    const reset = facts.find(f => f.platformReset)?.platformReset;
    const provider = facts.findLast(f => f.providerFailureKind || f.providerErrorCode);
    const kind = facts.findLast(f => f.kind !== 'unknown')?.kind;
    const errorKind = typeof kind === 'string' ? { errorKind: kind } : {};
    if (facts.some(f => f.engineStepFailed)) return { ...knownRunFailure('engine_step_failed'), ...errorKind };
    if (provider && at === 'model') {
      const detail = closedProviderFacts(provider);
      const cause = detail.providerErrorCode === 'context_length_exceeded' ? 'context_too_long'
        : detail.providerHttpStatus ? 'provider_http'
        : detail.providerFailureKind === 'request_timeout' ? 'provider_timeout'
        : detail.providerFailureKind === 'provider_stream_error' ? 'provider_stream_error'
        : detail.providerFailureKind === 'fetch_failed' || detail.providerFailureKind === 'connection_error'
          ? 'provider_connection_failed' : 'provider_stream_cut';
      return { ...knownRunFailure(cause), ...errorKind, detail };
    }
    if (typeof reset === 'string') return { ...unknownAt('durable_object_reset', at), platformReset: reset, ...errorKind };
    return { ...fallback, ...errorKind };
  } catch {
    return fallback;
  }
}

function engineOf(run: RoutineRun): RunEngine {
  const plan = (run.flueAgentEnvelope?.initialData as RoutineExecutionInitialData | undefined)?.runtimePlan;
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

function ending(run: RoutineRun, diagnostic?: RunFailure): RunFailure {
  const cause = run.failureClass && Object.hasOwn(classes, run.failureClass) && classes[run.failureClass];
  if (cause) {
    if (diagnostic && (cause === 'deadline_exceeded' || diagnostic.stage === 'authorization')) {
      return { cause, stage: diagnostic.stage };
    }
    return knownRunFailure(cause);
  }
  if (run.status === 'skipped') return diagnostic ?? knownRunFailure('schedule_skipped');
  if (run.flueAgentSettlement?.outcome === 'completed') return knownRunFailure('delivery_failed');
  return diagnostic ?? unknownAt('saved_settlement', 'model');
}

/** Called only for newly committed endings. A replay never reaches the sink. */
export function emitRunFailed(run: RoutineRun, admissions: () => RoutineAdmissionAttempt[], diagnostic?: RunFailure): void {
  try {
    const kind: RunKind = run.triggerSource === 'event' ? 'event' : 'scheduled';
    const engine = engineOf(run);
    const skipReason = run.skipReason && Object.hasOwn(skips, run.skipReason) ? run.skipReason as keyof typeof skips : undefined;
    // A transition can arrive over RPC. Recheck even the transient fields here.
    const valid = diagnostic && typeof diagnostic.cause === 'string' && Object.hasOwn(RUN_FAILURE_CAUSES, diagnostic.cause) && stages.includes(diagnostic.stage)
      && (diagnostic.cause !== 'unknown' || boundaries.includes(diagnostic.swallowedAt));
    const original = valid ? diagnostic : undefined;
    const failure = skipReason ? knownRunFailure(skips[skipReason]) : ending(run, original);
    let attempts: RoutineAdmissionAttempt[] = [];
    try { attempts = admissions(); } catch { /* A missing receipt must not hide the ending. */ }
    const flueSubmissionRefs = attempts.flatMap(a => a.flueAgentReceipt
      ? [opaqueId('fluesubmission', a.flueAgentReceipt.submissionId)] : []).slice(-8);
    console.error({
      component: 'runtime', event: 'run.failed', kind, engine, runRef: opaqueRunRef(run.canonicalRunId ?? run.id),
      outcome: run.status, failureClass: run.failureClass && Object.hasOwn(classes, run.failureClass) ? run.failureClass : null,
      ...(skipReason ? { skipReason } : {}),
      cause: failure.cause, stage: failure.stage, ...closedProviderFacts(original?.detail ?? {}),
      ...(knownErrorKind(original?.errorKind) ? { errorKind: original.errorKind } : {}),
      ...(knownPlatformReset(original?.platformReset) ? { platformReset: original.platformReset } : {}),
      ...(knownSlackCode(original?.slackErrorCode) ? { slackErrorCode: original.slackErrorCode } : {}),
      ...(Number.isSafeInteger(original?.modelSteps) ? { modelSteps: original?.modelSteps } : {}),
      ...(failure.cause === 'unknown' ? { swallowedAt: failure.swallowedAt } : {}),
      attempt: attempts.at(-1)?.attempt ?? 0, elapsedMs: Math.max(0, run.finishedAt! - (run.startedAt ?? run.queuedAt)),
      toolCalls: run.toolCallCount, flueSubmissionRefs,
    });
  } catch {
    // Telemetry must never affect settlement.
  }
}
