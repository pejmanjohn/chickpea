import { EngineStepError, knownStepCause, readStepMarker, replyFields } from '../observability/engine-failure.ts';
import type { FrozenRuntimeModelRoute } from '../config/runtime-model.ts';
import { InstallationNotAdmittedError } from '../config/installation-admission.ts';
import { ModelResolutionError } from '../config/errors.ts';
import { ModelRouteUnavailableError, RuntimeModelReadinessError } from '../config/installation-model-access.ts';
import { knownSlackCode, type RunFailure, type RunStage } from '../observability/run-failure.ts';
import { opaqueRunRef } from '../observability/runtime-latency.ts';
import { type AgentPromptFailureKind, monthlyHoursFromMessage, SubscriptionPlanLimit, SUBSCRIPTION_BUSY_MARKER, WebAccessUnavailable } from '../slack/agent-failure.ts';
import { closedProviderFacts, knownTurnSlackCode, settlementFailureFacts } from '../observability/error-facts.ts';
import type { RoutineRun } from './types.ts';

const installationMarker = new InstallationNotAdmittedError().message;

function marker(text: unknown) {
  if (typeof text !== 'string') return;
  if (text.endsWith('Slack worker failed.')) return 'engine_step_failed';
  if (text.endsWith('Slack turn stopped.')) return 'engine_stopped';
  if (text.endsWith(installationMarker)) return 'installation_not_admitted';
  if (text.endsWith(WebAccessUnavailable.marker)) return 'web_access_unavailable';
  if (monthlyHoursFromMessage(text)) return 'monthly_hours';
  if (text.endsWith(SUBSCRIPTION_BUSY_MARKER)) return 'subscription_busy';
  if (text.endsWith(SubscriptionPlanLimit.marker)) return 'engine_plan_limit';
  if (text.endsWith('(request_too_large)')) return 'context_too_long';
}

/** Why this Agent has no model to run on, before any request is sent. */
export function modelProblem(error: unknown) {
  const status = error instanceof ModelResolutionError ? error.repair?.status
    : error instanceof RuntimeModelReadinessError ? error.status : undefined;
  if (!status) return;
  if (error instanceof RuntimeModelReadinessError && error.transient) return 'model_connection_unread';
  return status === 'unsupported' ? 'model_unsupported' : 'model_connection_missing';
}

/** Capture the facts before reducing the error to its public class. */
export function runFailure(
  error: unknown,
  stage: RunStage,
  source?: FrozenRuntimeModelRoute['source'],
  turn?: {
    kind?: AgentPromptFailureKind | 'sandbox' | 'sandbox-session-cap';
    saved?: boolean;
    relay?: 'AgentReplyReadInterrupted' | 'AgentObservationYield' | 'StateStoreUnavailable' | 'AgentRunAborted' | 'reconciliation';
  },
): RunFailure {
  const fallback = { cause: 'unknown', stage, swallowedAt: turn?.saved ? 'saved_settlement' : stage === 'model' ? 'flue_internal_error'
    : stage === 'prepare' ? 'routine_prepare' : 'routine_execution' } as const;
  try {
    let engine: ReturnType<typeof marker>;
    let reply: ReturnType<typeof replyFields> = {};
    let step: ReturnType<typeof readStepMarker>;
    const facts = settlementFailureFacts(error, stage === 'model', (value, reason) => {
      if (source === 'native_engine' && !step) {
        step = readStepMarker(reason) ?? readStepMarker(value.message);
        if (!step && value instanceof EngineStepError) step = { cause: knownStepCause(value.reason) ?? 'other' };
      }
      for (const text of [reason, value.message]) {
        if (engine && engine !== 'engine_step_failed') break;
        const cause = marker(text);
        if (cause) {
          engine = cause;
          reply = replyFields(text);
        }
      }
      if (!engine && value.type === 'routine_engine_close') engine = 'engine_step_failed';
    });
    const reset = facts.find(f => f.platformReset)?.platformReset;
    const kind = facts.findLast(f => f.kind !== 'unknown')?.kind;
    const evidence = {
      stage,
      ...(typeof kind === 'string' ? { errorKind: kind } : {}),
      ...(typeof reset === 'string' ? { platformReset: reset } : {}),
    };
    if (turn) {
      // These reads never reach a provider, even when the transport uses the same error words.
      const errorKind = turn.relay;
      if (errorKind === 'AgentReplyReadInterrupted') return { ...evidence, errorKind, stage: 'dispatch', cause: 'submission_interrupted' };
      if (errorKind === 'AgentObservationYield') return { ...evidence, errorKind, stage: 'dispatch', cause: 'submission_timeout' };
      if (errorKind === 'StateStoreUnavailable' || facts.some(f => f.kind === 'StateStoreDisconnectedError')) {
        return { ...evidence, errorKind: errorKind === 'StateStoreUnavailable' ? errorKind : 'StateStoreDisconnectedError', stage: 'storage', cause: 'submission_interrupted' };
      }
      if (errorKind === 'reconciliation') return { ...evidence, stage: 'dispatch', cause: 'uncertain_write' };
      if (errorKind === 'AgentRunAborted') return { ...evidence, stage: 'model', cause: 'cancelled' };
      if (turn.kind === 'credits-exhausted' || turn.kind === 'daily-limit') {
        return { ...evidence, cause: 'out_of_usage', stage: 'admission' };
      }
      if (turn.kind === 'invalid-output') return { ...evidence, cause: 'result_invalid', stage: 'result' };
      if (turn.kind === 'openai-subscription-reconnect') return { ...evidence, cause: 'credential_unavailable' };
      if (turn.kind === 'openai-subscription-quota') return { ...evidence, cause: 'engine_plan_limit' };
      if (turn.kind === 'openai-subscription-policy') return { ...evidence, cause: 'access_denied' };
      const slack = facts.find(f => f.slackErrorCode || f.slackDeliveryFailureCode || f.presentationFailureKind ||
        f.kind === 'SlackTransportError' || f.kind === 'PersistedSlackDeliveryError');
      if (slack || stage === 'delivery') {
        const code = slack?.slackErrorCode;
        return { ...evidence, stage: 'delivery', cause: 'delivery_failed',
          ...(knownTurnSlackCode(code) ? { slackErrorCode: code } : {}) };
      }
    }
    if (stage === 'delivery') {
      const code = (error as { slackErrorCode?: string } | undefined)?.slackErrorCode;
      return { ...evidence, cause: 'delivery_failed', ...(knownSlackCode(code) ? { slackErrorCode: code } : {}) };
    }
    if (error instanceof ModelRouteUnavailableError) return { ...evidence, cause: 'model_route_unavailable' };
    const model = modelProblem(error);
    if (model) return { ...evidence, cause: model };
    if (engine && (engine !== 'engine_step_failed' || !step)) return { ...evidence, cause: engine, ...reply };
    if (step) return { ...evidence, ...step, cause: step.cause === 'codex_context' ? 'context_too_long' : step.cause };
    if (kind === 'tool_input_validation' || kind === 'tool_output_validation') return { ...evidence, cause: kind, stage: 'tool' };
    const provider = facts.findLast(f => f.providerFailureKind || f.providerErrorCode);
    if (provider && stage === 'model') {
      const detail = closedProviderFacts(provider);
      const cause = detail.providerErrorCode === 'context_length_exceeded' ? 'context_too_long'
        : detail.providerHttpStatus ? 'provider_http'
        : detail.providerFailureKind === 'request_timeout' ? 'provider_timeout'
        : detail.providerFailureKind === 'provider_stream_error' ? 'provider_stream_error'
        : detail.providerFailureKind === 'fetch_failed' || detail.providerFailureKind === 'connection_error'
          ? 'provider_connection_failed' : 'provider_stream_cut';
      return { ...evidence, cause, detail };
    }
    if (kind === 'submission_timeout' || kind === 'submission_interrupted' || kind === 'submission_retry_exhausted') {
      return { ...evidence, cause: kind };
    }
    return { ...fallback, ...evidence, swallowedAt: reset && reset !== 'connection_lost' ? 'durable_object_reset' : fallback.swallowedAt };
  } catch {
    return fallback;
  }
}

export function emitDispatchDeferred(run: RoutineRun, error: unknown) {
  try {
    const { errorKind, platformReset } = runFailure(error, 'dispatch');
    console.warn({ component: 'runtime', event: 'run.deferred', runRef: opaqueRunRef(run.canonicalRunId ?? run.id),
      stage: 'dispatch', reason: 'dispatch_threw', errorKind, platformReset });
  } catch { /* A retry never depends on logging. */ }
}
