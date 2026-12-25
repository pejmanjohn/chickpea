import { prompt } from '../observability/prompt.ts';
import type { FlueExecutionInterceptor, FlueObservation } from '@flue/runtime';

import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME, CHICKPEA_SLACK_AGENT_NAME } from '../agents/names.ts';
import { takeProviderStreamErrorCode } from '../model-compat/provider-stream-errors.ts';
import { opaqueId } from '../work/admission.ts';

const ERROR_KINDS = new Set([
  'AgentRunError', 'BoundedObservationAbortedError', 'AlarmTurnBudgetYield',
  'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'AggregateError', 'AbortError', 'TimeoutError', 'FlueError',
  'AgentPromptFailure', 'AgentObservationYield', 'StateStoreUnavailable', 'AgentReplyReadInterrupted',
  'StateStoreDisconnectedError', 'SlackPresentationStateError',
  'AgentInstanceNotFoundError', 'WorkStateError',
  'SlackTransportError', 'PersistedSlackDeliveryError',
]);

/** A Slack API error code or Chickpea's safe delivery code: fixed vocabulary, never prose. */
const SLACK_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

const WORK_STATE_CODE = /^[a-z][a-z0-9_]{0,47}$/;

// Exact structured codes only. Never infer a code from provider error prose.
const MODEL_ERROR_CODES = new Set([
  'cloudflare_ai_binding_error', 'operation_failed', 'AbortError', 'TimeoutError',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'context_length_exceeded', 'rate_limit_exceeded',
]);

const SETTLEMENT_ERROR_TYPES = new Set([
  'internal_error', 'operation_failed', 'tool_input_validation',
  'tool_output_validation', 'tool_output_serialization', 'tool_name_conflict',
  'submission_interrupted', 'submission_retry_exhausted', 'submission_timeout',
  'submission_aborted', 'conversation_record_invariant',
  'conversation_stream_store_failure', 'invalid_request',
]);

const PRESENTATION_FAILURES: Record<string, string> = {
  'Slack progressive eligibility did not freeze.': 'eligibility_unfrozen',
  'Slack Agent View presentation requires reconciliation.': 'presentation_reconciliation',
  'Slack terminal delivery requires reconciliation.': 'terminal_reconciliation',
  'Slack Agent View presentation is not terminalizable.': 'not_terminalizable',
  'Progressive Slack prefix cannot be reconstructed.': 'prefix_unavailable',
  'Slack Agent View presentation fence is stale.': 'stale_fence',
  'Slack Agent View presentation is missing.': 'presentation_missing',
  'Slack Agent View presentation writer is stale.': 'stale_writer',
  'Slack stream receipt is incomplete.': 'stream_receipt_incomplete',
};

/** The durable read carries a serialized cause, even if live observations were lost. */
export function settlementFailureFacts(
  error: unknown,
  model = false,
  inspect?: (value: Record<string, unknown>, reason: unknown) => void,
): Record<string, unknown>[] {
  const facts: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === 'object' &&
      facts.length < 5 && !seen.has(current);) {
    seen.add(current);
    const value = current as Record<string, unknown>;
    const type = typeof value.type === 'string' ? value.type : value.name;
    const meta = value.meta && typeof value.meta === 'object'
      ? value.meta as Record<string, unknown> : undefined;
    inspect?.(value, meta?.reason);
    facts.push({
      kind: knownErrorKind(type) ? type : 'unknown',
      ...(model ? modelErrorFacts(value, meta) : {}),
      ...serializedProviderFailure(value.message),
      ...serializedProviderFailure(meta?.reason),
      ...(typeof value.message === 'string' && Object.hasOwn(PRESENTATION_FAILURES, value.message)
        ? { presentationFailureKind: PRESENTATION_FAILURES[value.message] } : {}),
      ...platformResetFacts(value.message),
      ...platformResetFacts(meta?.reason),
      // A fixed-vocabulary code such as work_execution_conflict, never prose.
      ...(value.name === 'WorkStateError' && typeof value.code === 'string' &&
          WORK_STATE_CODE.test(value.code)
        ? { workStateCode: value.code } : {}),
      ...slackFailureFacts(value),
    });
    current = value.cause;
  }
  return facts;
}

/**
 * The Slack error code (`msg_too_long`) of a transport or Web API platform
 * failure, and the safe code of a persisted delivery failure, so a failed
 * attempt names what Slack refused.
 */
function slackFailureFacts(value: Record<string, unknown>): Record<string, string> {
  const token = (code: unknown): string | undefined =>
    typeof code === 'string' && SLACK_ERROR_CODE.test(code) ? code : undefined;
  if (value.name === 'SlackTransportError') {
    const code = token(value.code);
    const outcome = value.effectOutcome === 'failed' || value.effectOutcome === 'unknown'
      ? value.effectOutcome : undefined;
    return {
      ...(code ? { slackErrorCode: code } : {}),
      ...(outcome ? { slackEffectOutcome: outcome } : {}),
    };
  }
  if (value.name === 'PersistedSlackDeliveryError') {
    const code = token(value.safeFailureCode);
    const outcome = value.outcome === 'failed' || value.outcome === 'unknown' ? value.outcome : undefined;
    return {
      ...(code ? { slackDeliveryFailureCode: code } : {}),
      ...(outcome ? { slackEffectOutcome: outcome } : {}),
    };
  }
  if (value.code === 'slack_webapi_platform_error' && value.data && typeof value.data === 'object') {
    const code = token((value.data as Record<string, unknown>).error);
    return code ? { slackErrorCode: code } : {};
  }
  return {};
}

/**
 * Cloudflare's own messages when it resets a Durable Object under a call (a
 * code update, a storage fault). Fixed prefixes only; the reference id and any
 * other text are never emitted.
 */
const PLATFORM_RESETS: ReadonlyArray<readonly [string, string]> = [
  ['Durable Object reset because its code was updated', 'code_updated'],
  ['Internal error in Durable Object storage caused object to be reset', 'storage_reset'],
  ['Durable Object storage operation exceeded timeout which caused object to be reset', 'storage_timeout_reset'],
  ['The Durable Object\'s code has been updated', 'code_updated'],
  ['Network connection lost', 'connection_lost'],
];

/** Whether the platform's reset of a Durable Object appears anywhere in the cause chain. */
export function isPlatformReset(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === 'object' && seen.size < 8 &&
      !seen.has(current); current = (current as { cause?: unknown }).cause) {
    seen.add(current);
    if (platformResetFacts((current as { message?: unknown }).message).platformReset) return true;
  }
  return false;
}

function platformResetFacts(message: unknown): Record<string, string> {
  if (typeof message !== 'string') return {};
  const match = PLATFORM_RESETS.find(([prefix]) => message.startsWith(prefix));
  return match ? { platformReset: match[1] } : {};
}

/** Pi serializes SDK errors before Flue observes them. Read only its fixed
 * transport envelope; never emit the provider body or classify arbitrary prose. */
function serializedProviderFailure(message: unknown): Record<string, string | number> {
  if (typeof message !== 'string') return {};
  const http = /^OpenAI API error \(([45]\d{2})\): /.exec(message) ??
    /^([45]\d{2})(?:: | )/.exec(message);
  if (http) {
    const status = Number(http[1]);
    let remainder = message.slice(http[0].length);
    // For a text body the OpenAI SDK's own message already begins with the
    // status ("503 <body>") and pi-ai prefixes the same status again. Unwrap
    // that inner status exactly once and only when it matches the outer one;
    // any other leading number is body text and stays unparsed.
    if (http[0].startsWith('OpenAI API error')) {
      const inner = new RegExp(`^${status}(?:: | )`).exec(remainder);
      if (inner) remainder = remainder.slice(inner[0].length);
    }
    return {
      providerFailureKind: 'http',
      providerHttpStatus: status,
      ...providerErrorBodyFacts(remainder),
    };
  }
  // pi-ai writes an unnamed stream error as `Error Code <code>: <message>`,
  // and a failed response's code as `<code>: <message>`. Any code is kept,
  // such as `invalid_prompt`; without the prefix only a snake_case one, so
  // prose such as `private: ...` names none. The message is never kept.
  const streamCode = /^(?:Error Code ([a-z][a-z0-9_]{0,39})|([a-z][a-z0-9]*(?:_[a-z0-9]+)+)): /.exec(message);
  const code = streamCode?.[1] ?? streamCode?.[2];
  if (code && code.length <= 40) return { providerFailureKind: 'provider_stream_error', providerErrorCode: code };
  const transportErrors: Record<string, string> = {
    'Network connection lost.': 'network_connection_lost',
    'fetch failed': 'fetch_failed',
    'Connection error.': 'connection_error',
    'Request timed out.': 'request_timeout',
    'Request was aborted': 'request_aborted',
    'Request was aborted.': 'request_aborted',
    'terminated': 'stream_terminated',
    'OpenAI Responses stream ended without a stop reason': 'stream_incomplete',
    'OpenAI Responses stream ended before a terminal response event': 'stream_incomplete',
  };
  const kind = Object.hasOwn(transportErrors, message) ? transportErrors[message] : undefined;
  return kind ? { providerFailureKind: kind } : {};
}

const PROVIDER_ERROR_TOKEN = /^[a-z][a-z0-9_]{0,39}$/;
// Cloudflare serves edge errors to non-browser clients as exactly this body.
const CLOUDFLARE_ERROR_CODE_BODY = /^error code: (\d{4})$/;

/**
 * The provider SDK appends the parsed JSON error body to an HTTP failure.
 * Keep only its fixed-vocabulary `type` and `code` fields and whether a JSON
 * body existed at all: a backend failure returns JSON such as `server_error`,
 * while a Cloudflare edge in front of the provider returns the bare text
 * `error code: NNNN`, whose numeric code is the only fact kept. Any other
 * text is recorded as text. The human message is never emitted.
 */
function providerErrorBodyFacts(remainder: string): Record<string, string | number> {
  const text = remainder.trim();
  if (!text.startsWith('{')) {
    if (!text) return { providerBodyKind: 'none' };
    const edge = CLOUDFLARE_ERROR_CODE_BODY.exec(text);
    return edge
      ? { providerBodyKind: 'cloudflare_error', providerEdgeErrorCode: Number(edge[1]) }
      : { providerBodyKind: 'text' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { providerBodyKind: 'text' };
  }
  if (!parsed || typeof parsed !== 'object') return { providerBodyKind: 'text' };
  const outer = parsed as Record<string, unknown>;
  const body = outer.error && typeof outer.error === 'object'
    ? outer.error as Record<string, unknown> : outer;
  const token = (value: unknown): string | undefined =>
    typeof value === 'string' && PROVIDER_ERROR_TOKEN.test(value) ? value : undefined;
  const type = token(body.type);
  const code = token(body.code);
  return {
    providerBodyKind: 'json',
    ...(type ? { providerErrorType: type } : {}),
    ...(code ? { providerErrorCode: code } : {}),
  };
}

export function knownErrorKind(kind: unknown): kind is string {
  return typeof kind === 'string' && (SETTLEMENT_ERROR_TYPES.has(kind) || ERROR_KINDS.has(kind));
}

export function knownPlatformReset(value: unknown): value is string {
  return PLATFORM_RESETS.some(([, reset]) => reset === value);
}

/** Structured SDK errors retained by Flue. */
function modelErrorFacts(value: Record<string, unknown>, meta?: Record<string, unknown>) {
  const status = meta?.status ?? value.status;
  const code = value.code ?? value.name;
  const reason = meta?.reason ?? value.message;
  const context = code === 'context_length_exceeded' || reason === '(request_too_large)';
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
    return { providerFailureKind: 'http', providerHttpStatus: status,
      ...(context ? { providerErrorCode: 'context_length_exceeded' } : {}) };
  }
  if (context) return { providerErrorCode: 'context_length_exceeded' };
  if (code === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return { providerFailureKind: 'request_timeout' };
  }
  if (code === 'ECONNRESET') return { providerFailureKind: 'stream_terminated' };
  return {};
}

const PROVIDER_KINDS = new Set([
  'http', 'provider_stream_error', 'network_connection_lost', 'fetch_failed', 'connection_error',
  'request_timeout', 'request_aborted', 'stream_terminated', 'stream_incomplete',
]);

// A provider can put arbitrary strings even in a field called "code".
const PROVIDER_WORDS = new Set([
  'api_error', 'authentication_error', 'billing_error', 'invalid_request_error', 'not_found_error',
  'overloaded_error', 'permission_error', 'rate_limit_error', 'server_error', 'tokens',
  'context_length_exceeded', 'invalid_api_key', 'invalid_prompt', 'insufficient_quota', 'model_not_found',
  'rate_limit_exceeded', 'misalignment_policy_violation', 'request_too_large', 'service_unavailable', 'timeout',
]);

export function closedProviderFacts(facts: Record<string, unknown>) {
  const word = (value: unknown) => typeof value === 'string' && PROVIDER_WORDS.has(value) ? value : undefined;
  const type = word(facts.providerErrorType);
  const code = word(facts.providerErrorCode);
  return {
    ...(typeof facts.providerFailureKind === 'string' && PROVIDER_KINDS.has(facts.providerFailureKind) ? { providerFailureKind: facts.providerFailureKind } : {}),
    ...(typeof facts.providerHttpStatus === 'number' && Number.isInteger(facts.providerHttpStatus) &&
      facts.providerHttpStatus >= 100 && facts.providerHttpStatus <= 599 ? { providerHttpStatus: facts.providerHttpStatus } : {}),
    ...(type ? { providerErrorType: type } : {}),
    ...(code ? { providerErrorCode: code } : {}),
  };
}

const TURN_SLACK_CODES = new Set([
  'message_not_in_streaming_state', 'cant_update_message', 'cannot_reply_to_message', 'rate_limited',
  'msg_too_long', 'channel_not_found', 'not_in_channel', 'is_archived', 'invalid_auth', 'token_revoked',
  'missing_scope', 'ratelimited', 'invalid_blocks', 'message_not_found', 'thread_not_found', 'fatal_error',
  'internal_error', 'request_timeout', 'service_unavailable', 'slack_unreachable', 'gateway_rate_limited',
]);

export function knownTurnSlackCode(value: unknown): value is string {
  return typeof value === 'string' && TURN_SLACK_CODES.has(value);
}

const WORK_CODES = new Set([
  'work_action_conflict', 'work_action_invalid', 'work_adapter_unsupported', 'work_admission_conflict',
  'work_binding_conflict', 'work_binding_not_found', 'work_config_digest_conflict', 'work_config_invalid',
  'work_config_not_found', 'work_content_forbidden', 'work_content_invalid', 'work_content_not_found',
  'work_delivery_conflict', 'work_delivery_invalid', 'work_execution_conflict', 'work_execution_descriptor_invalid',
  'work_execution_invalid', 'work_execution_not_found', 'work_execution_not_ready', 'work_fence_stale',
  'work_input_invalid', 'work_integrity_failed', 'work_lease_invalid', 'work_lease_lost', 'work_not_found',
  'work_prepared_input_conflict', 'work_prepared_input_unavailable', 'work_query_invalid', 'work_recovery_conflict',
  'work_recovery_invalid', 'work_reference_invalid', 'work_response_conflict', 'work_route_conflict',
  'work_route_invalid', 'work_run_not_found', 'work_secret_rejected', 'work_sensitivity_invalid',
  'work_transition_invalid', 'work_visibility_unresolved',
]);
const DELIVERY_CODES = new Set([
  'slack_delivery_receipt_incomplete', 'slack_render_invalid', 'delivery_receipt_persist_unknown',
  'slack_stream_not_started', 'slack_stream_start_unknown', 'slack_files_complete_unshared',
  ...['ephemeral', 'post', 'reaction', 'files_complete', 'stream_correction', 'stream_finalize']
    .flatMap(method => [`slack_${method}_failed`, `slack_${method}_unknown`]),
]);

// Attempt logs get the same closed vocabulary as the terminal record.
export function attemptFailureFacts(error: unknown) {
  const chain = settlementFailureFacts(error);
  const relay = chain[0]?.kind === 'AgentReplyReadInterrupted' || chain[0]?.kind === 'AgentObservationYield';
  return chain.map(facts => ({
    kind: facts.kind, ...(!relay && closedProviderFacts(facts)),
    ...(!relay && typeof facts.providerEdgeErrorCode === 'number' ? { providerEdgeErrorCode: facts.providerEdgeErrorCode } : {}),
    ...(typeof facts.workStateCode === 'string' && WORK_CODES.has(facts.workStateCode) ? { workStateCode: facts.workStateCode } : {}),
    ...(typeof facts.slackDeliveryFailureCode === 'string' && DELIVERY_CODES.has(facts.slackDeliveryFailureCode)
      ? { slackDeliveryFailureCode: facts.slackDeliveryFailureCode } : {}),
    ...(facts.platformReset ? { platformReset: facts.platformReset } : {}),
    ...(facts.presentationFailureKind ? { presentationFailureKind: facts.presentationFailureKind } : {}),
    ...(knownTurnSlackCode(facts.slackErrorCode) ? { slackErrorCode: facts.slackErrorCode } : {}),
    ...(facts.slackEffectOutcome ? { slackEffectOutcome: facts.slackEffectOutcome } : {}),
  }));
}

/** Keep the Agent's diagnostics on the step itself, including steps Flue later retries. */
export function modelStepFacts(event: Extract<FlueObservation, { type: 'turn' }>) {
  const { error, finishReason, output } = event.response;
  if (!event.isError && finishReason !== 'error' && finishReason !== 'aborted') {
    return event.purpose === 'agent' && !output?.content.some(part =>
      (part.type === 'text' && part.text.length) || part.type === 'toolCall') ? { blank: true } : {};
  }
  const code = error?.code ?? error?.type;
  const stream = takeProviderStreamErrorCode(event.turnId);
  const facts = error ? settlementFailureFacts(error, true)[0] ?? {} : {};
  return {
    ...(code && MODEL_ERROR_CODES.has(code) ? { errorCode: code } : {}),
    ...closedProviderFacts(!facts.providerFailureKind && stream
      ? { providerFailureKind: 'provider_stream_error', providerErrorCode: stream } : facts),
  };
}

// Catch before Flue serializes unexpected errors to a generic internal_error.
// Observe only the root prompt, not every failed/retried model or tool call.
export const agentFailureDiagnosticsInterceptor: FlueExecutionInterceptor = async (
  operation,
  context,
  next,
) => {
  const routine = context.agentName === CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME;
  if ((!routine && context.agentName !== CHICKPEA_SLACK_AGENT_NAME) ||
      operation.type !== 'agent' || operation.operationKind !== 'prompt') return next();
  let checking: Promise<boolean> | undefined;
  const current = prompt.getStore() ?? {
    stopped: false, pending: [],
    check: () => routine ? Promise.resolve(false) : checking ??= import('./prompt-failure.ts')
      .then(m => m.stoppedSubmission(context.instanceId, context.submissionId)).catch(() => false)
      .finally(() => { checking = undefined; }),
  };
  try {
    return await prompt.run(current, next);
  } catch (error) {
    if (current.stopped || await current.check()) throw error;
    try {
      const submissionRef = context.submissionId ? opaqueId('fluesubmission', context.submissionId) : null;
      const causes = (await import('./prompt-failure.ts')).failureDiagnostics(error, ERROR_KINDS);
      console.error({ component: 'runtime', event: 'agent.execution_failed', flueSubmissionRef: submissionRef, causes });
    } catch {
      // Diagnostics must never replace the execution failure or affect retries.
    }
    throw error;
  } finally {
    await Promise.all(current.pending);
  }
};
