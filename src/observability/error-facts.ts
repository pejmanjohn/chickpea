import { opaqueId } from '../work/opaque-id.ts';
import { coreErrorKind, coreErrorNames } from '../core-error.ts';

// Built-ins and names that also arrive across a serialization boundary.
const ERROR_KINDS = new Set([
  'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'AggregateError', 'AbortError', 'TimeoutError',
  'FlueError', 'AgentRunError', 'AgentInstanceNotFoundError', 'ToolInputValidationError', 'ToolOutputValidationError',
  'McpError', 'APIError', 'RateLimitError', 'APIConnectionError', 'APIConnectionTimeoutError',
  'AgentPromptFailure', 'AgentObservationYield', 'AgentReplyReadInterrupted', 'StateStoreUnavailable',
  'StateStoreDisconnectedError', 'AgentRunAborted', 'WorkStateError', 'SlackTransportError',
  'PersistedSlackDeliveryError', 'SlackRefused', 'ManagementError', 'RoutineStateError',
]);

/** Slack API or delivery code. */
const SLACK_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

export function slackCode(value: unknown): string {
  return typeof value === 'string' && SLACK_ERROR_CODE.test(value) ? value : 'unknown';
}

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
  return failureChain(error, model ? 'model' : 'settlement', inspect);
}

function failureChain(
  error: unknown,
  mode: 'settlement' | 'model' | 'log',
  inspect?: (value: Record<string, unknown>, reason: unknown) => void,
): Record<string, unknown>[] {
  const facts: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === 'object' &&
      facts.length < 5 && !seen.has(current);) {
    seen.add(current);
    const value = current as Record<string, unknown>;
    const { type, name, message, code } = value;
    const core = coreErrorKind(value);
    const meta = value.meta as Record<string, unknown> | undefined;
    const reason = meta?.reason;
    inspect?.(value, reason);
    facts.push({
      kind: core ?? (knownErrorKind(type) ? type : knownErrorKind(name) ? name : 'unknown'),
      ...(mode === 'model' ? modelErrorFacts(value, meta) : {}),
      ...(mode === 'log' ? logDetails(value, core, meta) : {}),
      ...serializedProviderFailure(message),
      ...serializedProviderFailure(reason),
      ...(typeof message === 'string' && Object.hasOwn(PRESENTATION_FAILURES, message)
        ? { presentationFailureKind: PRESENTATION_FAILURES[message] } : {}),
      ...platformResetFacts(message),
      ...platformResetFacts(reason),
      ...(core === 'WorkStateError' && safeCode(code, core)
        ? { workStateCode: code } : {}),
      ...slackFailureFacts(value, core),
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
function slackFailureFacts(value: Record<string, unknown>, core?: string): Record<string, string> {
  const token = (code: unknown): string | undefined =>
    typeof code === 'string' && SLACK_ERROR_CODE.test(code) ? code : undefined;
  if (core === 'SlackTransportError' || core === 'SlackRefused') {
    const code = token(value.code);
    const { effectOutcome: outcome } = value;
    return {
      ...(code ? { slackErrorCode: code } : {}),
      ...(outcome === 'failed' || outcome === 'unknown' ? { slackEffectOutcome: outcome } : {}),
    };
  }
  if (core === 'PersistedSlackDeliveryError') {
    const code = token(value.safeFailureCode);
    const { outcome } = value;
    return {
      ...(code ? { slackDeliveryFailureCode: code } : {}),
      ...(outcome === 'failed' || outcome === 'unknown' ? { slackEffectOutcome: outcome } : {}),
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
export function serializedProviderFailure(message: unknown): Record<string, string | number> {
  if (typeof message !== 'string') return {};
  const http = /^OpenAI API error \(([45]\d{2})\): /.exec(message) ??
    /^([45]\d{2})(?:: | )/.exec(message);
  if (http) {
    const status = Number(http[1]);
    let remainder = message.slice(http[0].length);
    // pi-ai can repeat the SDK status once before a text body.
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
  // pi-ai can prefix a stream failure with its code. Both forms are provider input.
  const code = /^(?:Error Code )?([a-z][a-z0-9_]{0,39}): /.exec(message)?.[1];
  if (code && PROVIDER_WORDS.has(code)) return { providerFailureKind: 'provider_stream_error', providerErrorCode: code };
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

function providerWord(value: unknown) {
  return typeof value === 'string' && PROVIDER_WORDS.has(value) ? value : undefined;
}

function providerErrorBodyFacts(remainder: string): Record<string, string | number> {
  const text = remainder.trim();
  if (!text.startsWith('{')) {
    if (!text) return { providerBodyKind: 'none' };
    const edge = /^error code: (\d{4})$/.exec(text);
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
  const type = providerWord(body.type);
  const code = providerWord(body.code);
  return {
    providerBodyKind: 'json',
    ...(type ? { providerErrorType: type } : {}),
    ...(code ? { providerErrorCode: code } : {}),
  };
}

export function knownErrorKind(kind: unknown): kind is string {
  return typeof kind === 'string' && (SETTLEMENT_ERROR_TYPES.has(kind) || ERROR_KINDS.has(kind) || coreErrorNames.has(kind));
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
  'misalignment_policy_violation', 'bio_policy', 'overloaded', 'overloaded_error', 'permission_error', 'rate_limit_error', 'server_error', 'tokens',
  'context_length_exceeded', 'invalid_api_key', 'invalid_prompt', 'insufficient_quota', 'model_not_found',
  'rate_limit_exceeded', 'request_too_large', 'service_unavailable', 'timeout',
]);

export function closedProviderFacts(facts: Record<string, unknown>) {
  const type = providerWord(facts.providerErrorType);
  const code = providerWord(facts.providerErrorCode);
  return {
    ...(typeof facts.providerFailureKind === 'string' && PROVIDER_KINDS.has(facts.providerFailureKind) ? { providerFailureKind: facts.providerFailureKind } : {}),
    ...(typeof facts.providerHttpStatus === 'number' && Number.isInteger(facts.providerHttpStatus) &&
      facts.providerHttpStatus >= 100 && facts.providerHttpStatus <= 599 ? { providerHttpStatus: facts.providerHttpStatus } : {}),
    ...(type ? { providerErrorType: type } : {}),
    ...(code ? { providerErrorCode: code } : {}),
  };
}

const SYSTEM_CODES = new Set([
  'slack_webapi_request_error', 'slack_webapi_rate_limited_error', 'slack_webapi_http_error',
  'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ABORT_ERR',
  'ERR_SQLITE_ERROR', 'SQLITE_ERROR', 'SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_CONSTRAINT', 'SQLITE_FULL',
  'SQLITE_IOERR', 'SQLITE_CORRUPT', 'SQLITE_READONLY', 'SQLITE_TOOBIG', 'SQLITE_NOMEM', 'SQLITE_CANTOPEN',
  'SQLITE_MISMATCH', 'SQLITE_RANGE', 'SQLITE_ABORT', 'SQLITE_INTERRUPT', 'SQLITE_MISUSE', 'SQLITE_NOTADB',
  'SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT_FOREIGNKEY', 'SQLITE_CONSTRAINT_PRIMARYKEY', 'SQLITE_CONSTRAINT_NOTNULL',
]);

function safeCode(code: unknown, core?: string): code is string {
  return typeof code === 'string' && (SYSTEM_CODES.has(code) || (!!core && /^[a-zA-Z][a-zA-Z0-9_]{0,95}$/.test(code)));
}

const FIXED_CODES = new Map([
  ['Too many subrequests.', 'subrequest_limit'],
  ['Worker exceeded CPU time limit.', 'cpu_limit'],
  ['Worker exceeded memory limit.', 'memory_limit'],
  ['The script exceeded its CPU time limit.', 'cpu_limit'],
  ['The script exceeded its memory limit.', 'memory_limit'],
  ['Gateway session checkpoint is invalid.', 'gateway_checkpoint_invalid'],
  ['Gateway claim state is invalid.', 'gateway_claim_invalid'],
  ['Gateway workspace binding is unavailable.', 'gateway_binding_unavailable'],
  ['Gateway delivery state unavailable.', 'gateway_delivery_unavailable'],
  ['Gateway OIDC proof is invalid.', 'gateway_proof_invalid'],
  ['Gateway return URL must be HTTPS.', 'gateway_url_invalid'],
  ['A stopped turn lost its stop record.', 'stop_record_missing'],
  ['Runtime plan compilation requires a frozen model.', 'frozen_model_missing'],
  ['Frozen RuntimePlanV2 belongs to another Slack conversation.', 'plan_conversation_mismatch'],
  ['Node turn store is unavailable.', 'turn_store_unavailable'],
  ['Node turn persistence failed.', 'turn_persistence_failed'],
  ['Canonical Work admission failed.', 'work_admission_failed'],
  ['Durable Flue dispatch state is unavailable.', 'dispatch_state_unavailable'],
  ['Slack reaction delivery requires reconciliation.', 'reaction_reconciliation'],
  ['Slack silent reply requires reconciliation.', 'silent_reconciliation'],
  ['Node Slack credential encryption requires CHICKPEA_CREDENTIAL_KEYRING_PATH when state is in memory.', 'keyring_path_missing'],
  ['CHICKPEA_AUTH_SECRET must encode exactly 32 random bytes.', 'auth_secret_invalid'],
]);

function failureCode(code: unknown, core: string | undefined, message: unknown) {
  if (safeCode(code, core)) return code;
  if (typeof message !== 'string') return;
  if (message.startsWith('Durable Object is overloaded.')) return 'overloaded';
  const sqlite = /\b(SQLITE_[A-Z_]+)$/.exec(message)?.[1];
  return sqlite && SYSTEM_CODES.has(sqlite) ? sqlite : FIXED_CODES.get(message);
}

/** For existing single-word fields. A thrown object's name and code are both untrusted. */
export function errorKind(error: unknown): string {
  try {
    if (error && typeof error === 'object') {
      const { code, name, message } = error as Record<string, unknown>;
      const core = coreErrorKind(error);
      return failureCode(code, core, message) ?? core ?? (knownErrorKind(name) ? name : 'unknown');
    }
  } catch { /* An accessor may itself throw. */ }
  return 'unknown';
}

function logDetails(value: Record<string, unknown>, core: string | undefined, meta?: Record<string, unknown>) {
  const { code, name, message, reason } = value;
  const operation = core === 'SlackRefused' ? value.method : core === 'SlackTransportError' ? value.operation : undefined;
  const status = value.status ?? value.statusCode ?? meta?.status;
  const safe = failureCode(code, core, message);
  return {
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
    ...(safe ? { code: safe } : value.overloaded === true ? { code: 'overloaded' } : {}),
    ...(typeof code === 'string' && PROVIDER_WORDS.has(code) ? { providerErrorCode: code } : {}),
    ...(core === 'SlackInstallationUnavailableError' ? { slackErrorCode: slackCode(value.reasonCode) } : {}),
    ...(typeof operation === 'string' && operation.length <= 100 &&
      /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/.test(operation) ? { operation } : {}),
    ...(name === 'HostedBrowserRefusal' && typeof reason === 'string' &&
      ['off', 'unavailable', 'ownership', 'running_limit', 'hours_cap', 'rate_limit', 'context_in_use'].includes(reason)
      ? { reason } : {}),
    ...(name === 'TimeoutError' || name === 'APIConnectionTimeoutError' || code === 'ETIMEDOUT' ||
      code === 'UND_ERR_CONNECT_TIMEOUT' || message === 'Request timed out.' ? { timeout: true } : {}),
    ...(name === 'AbortError' || name === 'AgentRunAborted' || code === 'ABORT_ERR' ||
      message === 'Request was aborted' || message === 'Request was aborted.' ? { aborted: true } : {}),
  };
}

/** Keep the same bounded cause chain as dispatch, with the outer failure first. */
export function errorFacts(error: unknown): Record<string, unknown> {
  try {
    const [first, ...causes] = failureChain(error, 'log');
    if (first) {
      // Preserve seed failure details without following recursive aggregates.
      const members = error instanceof AggregateError ? error.errors : undefined;
      const errors = [];
      if (Array.isArray(members)) {
        for (let i = 0; i < Math.min(3, members.length); i++) {
          errors.push(failureChain(members[i], 'log')[0] ?? { kind: 'unknown' });
        }
      }
      return { ...first, ...(causes.length ? { causes } : {}), ...(errors.length ? { errors } : {}) };
    }
  } catch { /* Do not replace the original failure with a logging failure. */ }
  return { kind: 'unknown' };
}

// instanceof misses errors from another realm. Older V8 releases lack Error.isError.
const nativeError = (Error as ErrorConstructor & { isError?(value: unknown): boolean }).isError;
export function isException(value: unknown): value is Error {
  return nativeError?.(value) || value instanceof Error;
}

/** Treat the entire multiline message as private. Keep only frame coordinates and a file reference. */
export function errorFrames(error: unknown) {
  const frames: { fileRef: string; line: number; column: number }[] = [];
  try {
    if (!isException(error)) return frames;
    const lines = error.stack?.slice(0, 16_384).split('\n') ?? [];
    for (const line of lines.slice(error.message.split('\n', 33).length, 33)) {
      if (!/^\s+at /.test(line)) continue;
      const match = /(?:[/\\( ])([^/\\():\s]+):(\d{1,9}):(\d{1,9})\)?$/.exec(line);
      if (match) frames.push({ fileRef: opaqueId('errorfile', match[1]!), line: +match[2]!, column: +match[3]! });
      if (frames.length === 4) break;
    }
  } catch { /* A stack accessor can throw. */ }
  return frames;
}

export function errorWithFrames(error: unknown) {
  return { ...errorFacts(error), frames: errorFrames(error) };
}
