import { opaqueId } from '../work/opaque-id.ts';
import { coreErrorKind, coreErrorNames } from '../core-error.ts';

type Fields = Record<string, unknown>;

const ERROR_KINDS = new Set(`Error TypeError RangeError ReferenceError SyntaxError AggregateError AbortError TimeoutError FlueError
AgentRunError AgentInstanceNotFoundError ToolInputValidationError ToolOutputValidationError McpError APIError
RateLimitError APIConnectionError APIConnectionTimeoutError ValiError URIError EvalError DataCloneError
OperationError QuotaExceededError NotAllowedError InvalidStateError NotFoundError SecurityError NetworkError
DataError InvalidAccessError NotSupportedError IndexSizeError HierarchyRequestError WrongDocumentError
InvalidCharacterError NoModificationAllowedError InUseAttributeError InvalidModificationError NamespaceError
InvalidNodeTypeError EncodingError NotReadableError UnknownError ConstraintError TransactionInactiveError
ReadOnlyError VersionError URLMismatchError TypeMismatchError DOMException`.split(/\s+/));

const SLACK_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

export function slackCode(value: unknown): string {
  return typeof value === 'string' && SLACK_ERROR_CODE.test(value) ? value : 'unknown';
}

const FLUE_TYPES = new Set(`agent_instance_exists agent_instance_not_found attachment_conflict attachment_integrity
attachment_not_available attachment_not_found cloudflare_ai_binding_error conversation_record_invariant
conversation_stream_store_failure delegation_depth_exceeded history_cursor_not_found
instrumentation_already_installed internal_error invalid_json invalid_request method_not_allowed
operation_failed persisted_format_version_unsupported route_not_found runtime_unavailable
sandbox_connection_dropped sandbox_died sandbox_operation_unsupported sandbox_session_cap_reached
sandbox_unavailable session_busy session_not_found skill_definition_validation skill_not_registered
stream_not_found stream_offset_gone subagent_not_declared submission_aborted submission_conflict
submission_interrupted submission_retry_exhausted submission_timeout tool_input_validation tool_name_conflict
tool_output_serialization tool_output_validation unsupported_media_type`.split(/\s+/));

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

type Inspect = (value: Fields, reason: unknown) => void;

function* chain(error: unknown, limit: number) {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && seen.size < limit && !seen.has(error)) {
    seen.add(error);
    yield error as Fields;
    error = (error as Fields).cause;
  }
}

export function settlementFailureFacts(error: unknown, model = false, inspect?: Inspect) {
  return failureChain(error, model ? 'model' : 'settlement', inspect);
}

function failureChain(error: unknown, mode: 'settlement' | 'model' | 'log', inspect?: Inspect) {
  const facts: Fields[] = [];
  for (const value of chain(error, 5)) {
    const { type, name, message, code } = value;
    const core = coreErrorKind(value);
    const meta = value.meta as Fields | undefined;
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
  }
  return facts;
}

function slackFailureFacts(value: Fields, core?: string) {
  const delivery = core === 'PersistedSlackDeliveryError';
  const transport = core === 'SlackTransportError' || core === 'SlackRefused';
  const sdk = value.code === 'slack_webapi_platform_error';
  if (!delivery && !transport && !sdk) return {};
  const code = delivery ? value.safeFailureCode : transport ? value.code : (value.data as Fields)?.error;
  const outcome = delivery ? value.outcome : transport ? value.effectOutcome : undefined;
  const facts: Fields = {};
  if (typeof code === 'string' && SLACK_ERROR_CODE.test(code)) {
    facts[delivery ? 'slackDeliveryFailureCode' : 'slackErrorCode'] = code;
  }
  if (outcome === 'failed' || outcome === 'unknown') facts.slackEffectOutcome = outcome;
  return facts;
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
  'work_execution_invalid', 'work_execution_not_found', 'work_execution_not_ready',
  'work_executor_reserved', 'work_fence_stale',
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

const PLATFORM_RESETS: ReadonlyArray<readonly [string, string]> = [
  ['Durable Object reset because its code was updated', 'code_updated'],
  ['Internal error in Durable Object storage caused object to be reset', 'storage_reset'],
  ['Durable Object storage operation exceeded timeout which caused object to be reset', 'storage_timeout_reset'],
  ['The Durable Object\'s code has been updated', 'code_updated'],
  ['Network connection lost', 'connection_lost'],
];

export function isPlatformReset(error: unknown): boolean {
  for (const { message } of chain(error, 8)) if (platformResetFacts(message).platformReset) return true;
  return false;
}

function platformResetFacts(message: unknown): Record<string, string> {
  if (typeof message !== 'string') return {};
  const match = PLATFORM_RESETS.find(([prefix]) => message.startsWith(prefix));
  return match ? { platformReset: match[1] } : {};
}

// Recognize Pi transport envelopes without logging their contents.
export function serializedProviderFailure(message: unknown): Record<string, string | number> {
  if (typeof message !== 'string') return {};
  // Pi can repeat the HTTP status before the body.
  const http = /^(?:OpenAI API error \(([45]\d{2})\): (?:\1(?:: | ))?|([45]\d{2})(?:: | ))/.exec(message);
  if (http) return {
    providerFailureKind: 'http',
    providerHttpStatus: Number(http[1] ?? http[2]),
    ...providerErrorBodyFacts(message.slice(http[0].length)),
  };
  // Only Pi's explicit prefix identifies an unrecognized stream code.
  const stream = /^(Error Code )?([a-z][a-z0-9_]{0,39}): /.exec(message);
  if (stream && (stream[1] || PROVIDER_WORDS.has(stream[2]!))) {
    return { providerFailureKind: 'provider_stream_error', ...providerWords(undefined, stream[2]) };
  }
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

function providerWords(type: unknown, code: unknown) {
  return {
    ...(typeof type === 'string' && PROVIDER_WORDS.has(type) ? { providerErrorType: type } : {}),
    ...(typeof code === 'string' && PROVIDER_WORDS.has(code) ? { providerErrorCode: code } : {}),
  };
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
  const outer = parsed as Fields;
  const body = outer.error && typeof outer.error === 'object'
    ? outer.error as Fields : outer;
  return { providerBodyKind: 'json', ...providerWords(body.type, body.code) };
}

export function knownErrorKind(kind: unknown): kind is string {
  return typeof kind === 'string' && (FLUE_TYPES.has(kind) || ERROR_KINDS.has(kind) || coreErrorNames.has(kind));
}

export function knownPlatformReset(value: unknown): value is string {
  return PLATFORM_RESETS.some(([, reset]) => reset === value);
}

function modelErrorFacts(value: Fields, meta?: Fields) {
  const status = meta?.status ?? value.status;
  const code = value.code ?? value.name;
  const reason = meta?.reason ?? value.message;
  const context = code === 'context_length_exceeded' || reason === '(request_too_large)'
    ? { providerErrorCode: 'context_length_exceeded' } : undefined;
  if (httpStatus(status) && status >= 400) return { providerFailureKind: 'http', providerHttpStatus: status, ...context };
  if (context) return context;
  if (code === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return { providerFailureKind: 'request_timeout' };
  }
  if (code === 'ECONNRESET') return { providerFailureKind: 'stream_terminated' };
  return {};
}

const PROVIDER_KINDS = new Set(`http provider_stream_error network_connection_lost fetch_failed connection_error request_timeout
request_aborted stream_terminated stream_incomplete`.split(/\s+/));

// A provider can put arbitrary strings even in a field called "code".
const PROVIDER_WORDS = new Set(`api_error authentication_error billing_error invalid_request_error not_found_error
misalignment_policy_violation bio_policy overloaded overloaded_error permission_error rate_limit_error
server_error tokens context_length_exceeded invalid_api_key invalid_prompt insufficient_quota model_not_found
rate_limit_exceeded request_too_large service_unavailable timeout usage_limit_reached server_is_overloaded
unsupported_parameter invalid_function_parameters unsupported unsupported_value invalid_value invalid_type
missing_required_parameter unknown_parameter`.split(/\s+/));

function httpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;
}

export function closedProviderFacts(facts: Fields) {
  const { providerFailureKind: kind, providerHttpStatus: status } = facts;
  return {
    ...(typeof kind === 'string' && PROVIDER_KINDS.has(kind) ? { providerFailureKind: kind } : {}),
    ...(httpStatus(status) ? { providerHttpStatus: status } : {}),
    ...providerWords(facts.providerErrorType, facts.providerErrorCode),
  };
}

const SYSTEM_CODES = new Set(`slack_webapi_request_error slack_webapi_rate_limited_error slack_webapi_http_error ECONNRESET ECONNREFUSED
ENOTFOUND ETIMEDOUT UND_ERR_CONNECT_TIMEOUT ABORT_ERR ERR_SQLITE_ERROR SQLITE_ERROR SQLITE_BUSY SQLITE_LOCKED
SQLITE_CONSTRAINT SQLITE_FULL SQLITE_IOERR SQLITE_CORRUPT SQLITE_READONLY SQLITE_TOOBIG SQLITE_NOMEM
SQLITE_CANTOPEN SQLITE_MISMATCH SQLITE_RANGE SQLITE_ABORT SQLITE_INTERRUPT SQLITE_MISUSE SQLITE_NOTADB
SQLITE_CONSTRAINT_UNIQUE SQLITE_CONSTRAINT_FOREIGNKEY SQLITE_CONSTRAINT_PRIMARYKEY SQLITE_CONSTRAINT_NOTNULL`.split(/\s+/));

// PostgreSQL: a two-character error class, then three more.
const SQLSTATE = /^(?:0[0-9A-Z]|[2-5][0-9A-F]|72|F0|HV|P0|XX)[0-9A-Z]{3}$/;

function safeCode(code: unknown, core?: string): code is string {
  return typeof code === 'string' && (SYSTEM_CODES.has(code) || SQLSTATE.test(code) || (!!core && /^[a-zA-Z][a-zA-Z0-9_]{0,95}$/.test(code)));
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

export function sqliteCode(message: string) {
  const code = /\b(SQLITE_[A-Z_]+)$/.exec(message)?.[1];
  return code && SYSTEM_CODES.has(code) ? code : undefined;
}

function failureCode(code: unknown, core: string | undefined, message: unknown) {
  if (safeCode(code, core)) return code;
  if (typeof message !== 'string') return;
  if (message.startsWith('Durable Object is overloaded.')) return 'overloaded';
  return sqliteCode(message) ?? FIXED_CODES.get(message);
}

export function errorKind(error: unknown): string {
  try {
    if (error && typeof error === 'object') {
      const { code, name, message } = error as Fields;
      const core = coreErrorKind(error);
      return failureCode(code, core, message) ?? core ?? (knownErrorKind(name) ? name : 'unknown');
    }
  } catch { /* An accessor may itself throw. */ }
  return 'unknown';
}

function logDetails(value: Fields, core: string | undefined, meta?: Fields) {
  const { code, name, message, reason } = value;
  const operation = core === 'SlackRefused' ? value.method : core === 'SlackTransportError' ? value.operation : undefined;
  const status = value.status ?? value.statusCode ?? meta?.status;
  const safe = failureCode(code, core, message);
  return {
    ...(httpStatus(status) ? { status } : {}),
    ...(safe ? { code: safe } : value.overloaded === true ? { code: 'overloaded' } : {}),
    ...providerWords(undefined, code),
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

export function errorFacts(error: unknown): Fields {
  try {
    const [first, ...causes] = failureChain(error, 'log');
    if (first) {
      if (causes.length) first.causes = causes;
      const members = error instanceof AggregateError && error.errors;
      if (Array.isArray(members) && members.length) {
        first.errors = Array.from({ length: Math.min(3, members.length) },
          (_, i) => failureChain(members[i], 'log')[0] ?? { kind: 'unknown' });
      }
      return first;
    }
  } catch { /* Do not replace the original failure. */ }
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
