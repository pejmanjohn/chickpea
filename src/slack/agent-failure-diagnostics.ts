import { AsyncLocalStorage } from 'node:async_hooks';
import type { FlueEventContext, FlueExecutionInterceptor, FlueObservation } from '@flue/runtime';

import { CHICKPEA_SLACK_AGENT_NAME } from '../agents/names.ts';
import { takeProviderStreamErrorCode } from '../model-compat/provider-stream-errors.ts';
import { opaqueId } from '../work/admission.ts';

const prompt = new AsyncLocalStorage<{ stopped: boolean }>();
export function noteStoppedPrompt() {
  const current = prompt.getStore();
  if (current) current.stopped = true;
}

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

const FINISH_REASONS = new Set([
  'stop', 'length', 'toolUse', 'error', 'aborted', 'tool_calls', 'function_call', 'eos',
]);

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
export function settlementFailureFacts(error: unknown): Record<string, unknown>[] {
  const facts: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === 'object' &&
      facts.length < 5 && !seen.has(current);) {
    seen.add(current);
    const value = current as Record<string, unknown>;
    const type = typeof value.type === 'string' ? value.type : value.name;
    const meta = value.meta && typeof value.meta === 'object'
      ? value.meta as Record<string, unknown> : undefined;
    facts.push({
      kind: typeof type === 'string' && (SETTLEMENT_ERROR_TYPES.has(type) || ERROR_KINDS.has(type))
        ? type : 'unknown',
      ...serializedProviderFailure(value.message),
      ...serializedProviderFailure(meta?.reason),
      ...(typeof value.message === 'string' && Object.hasOwn(PRESENTATION_FAILURES, value.message)
        ? { presentationFailureKind: PRESENTATION_FAILURES[value.message] } : {}),
      ...platformResetFacts(value.message),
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

/** Retain failed/empty model-turn facts, including attempts later recovered by Flue. */
export function observeAgentResultDiagnostics(
  event: FlueObservation,
  context: Pick<FlueEventContext, 'agentName'>,
): void {
  if (context.agentName !== CHICKPEA_SLACK_AGENT_NAME || event.type !== 'turn' ||
      event.purpose !== 'agent') return;
  try {
    if (event.response.finishReason === 'aborted') noteStoppedPrompt();
    if (prompt.getStore()?.stopped) return;
    const content = event.response.output?.content ?? [];
    const hasText = content.some((block) => block.type === 'text' && block.text.length > 0);
    const hasToolCalls = content.some((block) => block.type === 'toolCall');
    const failed = event.isError || event.response.finishReason === 'error' ||
      event.response.finishReason === 'aborted';
    if (!failed && (hasText || (event.response.finishReason === 'toolUse' && hasToolCalls))) return;
    const finishReason = (value: string | undefined) =>
      value === undefined ? null : FINISH_REASONS.has(value) ? value : 'other';
    const tokenCount = (value: number | undefined) =>
      value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : null;
    const errorCode = event.response.error?.code ?? event.response.error?.type;
    const status = event.response.error?.meta?.status;
    const messageFacts = failed ? serializedProviderFailure(event.response.error?.message) : {};
    // The code of an error OpenAI sent inside the stream, which the message lacks.
    const streamErrorCode = takeProviderStreamErrorCode(event.turnId);
    console.error(failed ? '[chickpea] agent model turn failed:' : '[chickpea] agent model returned no text:', {
      submissionRef: event.submissionId ? opaqueId('fluesubmission', event.submissionId) : null,
      finishReason: finishReason(event.response.finishReason),
      providerFinishReason: finishReason(event.response.providerFinishReason),
      requestedMaxTokens: tokenCount(event.request.maxTokens),
      inputTokens: tokenCount(event.response.usage?.input),
      cacheReadTokens: tokenCount(event.response.usage?.cacheRead),
      outputTokens: tokenCount(event.response.usage?.output),
      hasText,
      hasThinking: content.some((block) => block.type === 'thinking'),
      hasToolCalls,
      ...(failed ? {
        ...(messageFacts.providerFailureKind === undefined && streamErrorCode
          ? { providerFailureKind: 'provider_stream_error', providerErrorCode: streamErrorCode }
          : messageFacts),
        errorCode: errorCode === undefined ? null : MODEL_ERROR_CODES.has(errorCode) ? errorCode : 'other',
        status: typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
          ? status : null,
      } : {}),
    });
  } catch {
    // Never interrupt execution, even when diagnostics are unavailable.
  }
}

interface FailureDiagnostic {
  kind: string;
  status?: number;
  frames: { fileRef: string; line: number; column: number }[];
}

/** Local operator logs only: no error prose, paths, payloads, or credentials. */
function failureDiagnostics(error: unknown): FailureDiagnostic[] {
  const causes: FailureDiagnostic[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current && causes.length < 4 && !seen.has(current)) {
    seen.add(current);
    if (!(current instanceof Error)) {
      causes.push({ kind: 'non_error', frames: [] });
      break;
    }
    const status: unknown = Object.getOwnPropertyDescriptor(current, 'status')?.value;
    const frames: FailureDiagnostic['frames'] = [];
    // Fingerprint basenames so operators can match the deployed bundle locally
    // without copying filesystem paths, function names, or arbitrary stack text.
    for (const line of (current.stack ?? '').slice(0, 16_384).split('\n').slice(1, 33)) {
      const match = /(?:^|[/\\( ])([^/\\():\s]+):(\d{1,9}):(\d{1,9})\)?$/.exec(line);
      if (match) frames.push({
        fileRef: opaqueId('errorfile', match[1]!),
        line: Number(match[2]),
        column: Number(match[3]),
      });
      if (frames.length === 4) break;
    }
    causes.push({
      kind: ERROR_KINDS.has(current.name) ? current.name : 'unknown',
      ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
        ? { status } : {}),
      frames,
    });
    current = Object.getOwnPropertyDescriptor(current, 'cause')?.value;
  }
  return causes;
}

// Catch before Flue serializes unexpected errors to a generic internal_error.
// Observe only the root prompt, not every failed/retried model or tool call.
export const agentFailureDiagnosticsInterceptor: FlueExecutionInterceptor = async (
  operation,
  context,
  next,
) => {
  if (context.agentName !== CHICKPEA_SLACK_AGENT_NAME ||
      operation.type !== 'agent' || operation.operationKind !== 'prompt') return next();
  const current = prompt.getStore() ?? { stopped: false };
  try {
    return await prompt.run(current, next);
  } catch (error) {
    if (current.stopped) throw error;
    try {
      console.error('[chickpea] agent execution failed:', {
        submissionRef: context.submissionId ? opaqueId('fluesubmission', context.submissionId) : null,
        causes: failureDiagnostics(error),
      });
    } catch {
      // Diagnostics must never replace the execution failure or affect retries.
    }
    throw error;
  }
};
