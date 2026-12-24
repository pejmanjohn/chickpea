import { createHash } from 'node:crypto';

export const ERROR_KINDS = new Set([
  'AgentRunError', 'BoundedObservationAbortedError', 'AlarmTurnBudgetYield',
  'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'AggregateError', 'AbortError', 'TimeoutError', 'FlueError',
  'AgentPromptFailure', 'AgentObservationYield', 'StateStoreUnavailable', 'AgentReplyReadInterrupted',
  'StateStoreDisconnectedError', 'SlackPresentationStateError',
  'AgentInstanceNotFoundError', 'WorkStateError',
  'RedactionBudgetError', 'BrowserProviderError', 'BrowserContextGoneError', 'HostedBrowserRefusal', 'HostedBrowserFailure',
  'SlackPresentationRepairError', 'GatewayProtocolError',
  'AgentRunAborted', 'SlackInstallationUnavailableError',
  'SlackRefused', 'SlackUnavailable', 'AmbiguousEffect', 'SlackDurableEnqueueError',
  'InstallationContextError', 'ManagementError', 'ToolInputValidationError', 'ToolOutputValidationError', 'McpError',
  'RoutineStateError', 'ModelAccessError', 'UsageStateError', 'AuthorizationError',
  'UnknownAgentError', 'DisabledAgentError', 'NoAssignmentError', 'ModelResolutionError',
  'InstallationNotAdmittedError', 'ConnectionSecretKeyringUnavailableError',
  'ComposioConfigurationStateError', 'ManagedProviderRequestError', 'BrowserActionError',
  'CreditsExhaustedError', 'DailyLimitError', 'PlatformFundingUnavailableError',
  'APIError', 'RateLimitError', 'APIConnectionError', 'APIConnectionTimeoutError',
  'SlackTransportError', 'PersistedSlackDeliveryError',
]);

/** A Slack API error code or Chickpea's safe delivery code: fixed vocabulary, never prose. */
const SLACK_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

export function slackCode(value: unknown): string {
  return typeof value === 'string' && SLACK_ERROR_CODE.test(value) ? value : 'unknown';
}

const WORK_STATE_CODES = new Set([
  'work_action_conflict', 'work_action_invalid', 'work_adapter_unsupported', 'work_admission_conflict',
  'work_binding_conflict', 'work_binding_not_found', 'work_config_digest_conflict', 'work_config_invalid',
  'work_config_not_found', 'work_content_invalid', 'work_content_not_found', 'work_delivery_conflict',
  'work_delivery_invalid', 'work_execution_conflict', 'work_execution_descriptor_invalid',
  'work_execution_invalid', 'work_execution_not_found', 'work_execution_not_ready', 'work_input_invalid',
  'work_lease_invalid', 'work_not_found', 'work_prepared_input_conflict', 'work_query_invalid',
  'work_recovery_conflict', 'work_recovery_invalid', 'work_reference_invalid', 'work_response_conflict',
  'work_route_conflict', 'work_route_invalid', 'work_run_not_found', 'work_sensitivity_invalid',
  'work_transition_invalid', 'work_visibility_unresolved',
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
    const meta = value.meta as Record<string, unknown> | undefined;
    const reason = meta?.reason;
    inspect?.(value, reason);
    facts.push({
      kind: knownErrorKind(type) ? type : knownErrorKind(name) ? name : 'unknown',
      ...(mode === 'model' ? modelErrorFacts(value, meta) : {}),
      ...(mode === 'log' ? logDetails(value, meta) : {}),
      ...serializedProviderFailure(message, mode === 'log'),
      ...serializedProviderFailure(reason, mode === 'log'),
      ...(typeof message === 'string' && Object.hasOwn(PRESENTATION_FAILURES, message)
        ? { presentationFailureKind: PRESENTATION_FAILURES[message] } : {}),
      ...platformResetFacts(message),
      ...platformResetFacts(reason),
      ...(name === 'WorkStateError' && typeof code === 'string' && WORK_STATE_CODES.has(code)
        ? { workStateCode: code } : {}),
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
  if (value.name === 'SlackTransportError' || value.name === 'SlackRefused') {
    const code = token(value.code);
    const { effectOutcome: outcome } = value;
    return {
      ...(code ? { slackErrorCode: code } : {}),
      ...(outcome === 'failed' || outcome === 'unknown' ? { slackEffectOutcome: outcome } : {}),
    };
  }
  if (value.name === 'PersistedSlackDeliveryError') {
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
export function serializedProviderFailure(message: unknown, generic = false): Record<string, string | number> {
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
  // Outside a model failure a leading snake_case word can be user input.
  if (generic && streamCode?.[2] && !PROVIDER_WORDS.has(streamCode[2])) return {};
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
  'rate_limit_exceeded', 'request_too_large', 'service_unavailable', 'timeout',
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

const ERROR_CODES = new Set([
  'unknown_agent', 'agent_exists', 'agent_revision_conflict', 'agent_connection_credential_conflict',
  'reserved_agent_identity', 'workspace_model_default_revision_conflict', 'model_role_revision_conflict',
  'agent_still_assigned', 'agent_still_referenced', 'channel_revision_conflict', 'connection_account_already_bound',
  'connection_account_revision_conflict', 'managed_remote_account_already_used', 'managed_sign_in_group_conflict',
  'identity', 'management', 'memory', 'routine', 'usage', 'work', 'board', 'slack_presentation',
  'installation_context_missing', 'installation_context_mismatch', 'installation_context_invalid',
  'keyring_unavailable', 'scope_missing', 'provider_mismatch', 'installation_mismatch', 'provider_not_offered',
  'funding_not_offered', 'deployment_key_present', 'usage_invalid_input', 'ledger_down', 'credits_exhausted',
  'daily_limit', 'invalid_request', 'forbidden', 'internal', 'internal_error', 'not_found',
  'usage_query_invalid', 'wrong_scope', 'not_approved', 'consumed', 'expired', 'outdated',
  'incomplete_search', 'invalid_state', 'idempotency_conflict', 'operation_not_found', 'proposal_not_found',
  'proposal_binding_mismatch', 'proposal_stale', 'proposal_expired', 'base_agent_capabilities_require_setup',
  'model_provider_unavailable', 'undo_unavailable', 'operation_in_progress', 'revision_conflict', 'still_referenced',
  'setup_not_found', 'setup_unavailable', 'setup_expired', 'setup_session_mismatch', 'routines_unavailable_on_target',
  'schedule_authority_missing', 'slack_unavailable', 'slack_refused', 'mcp_client_not_found', 'key_rejected',
  'key_unconfirmed', 'removal_incomplete',
  'invalid_avatar_response', 'invalid_binding', 'invalid_claim', 'invalid_event', 'invalid_frame',
  'invalid_operation_response', 'invalid_public_key', 'binding_missing', 'frame_too_large', 'invalid_claim_state',
  'invalid_id', 'invalid_integer', 'invalid_json', 'invalid_timestamp', 'invalid_ui_action', 'invalid_url',
  'invalid_view_submission', 'non_canonical_value', 'unexpected_binding', 'unknown_frame', 'unsupported_version',
  'web_conversation', 'workspace_mismatch',
  'identity_conflict', 'invalid_input', 'invalid_transition', 'eligibility_frozen',
  'cursor_gap', 'coordinate_conflict', 'terminal_rewrite', 'budget_policy_conflict',
  'slack_webapi_request_error', 'slack_webapi_rate_limited_error', 'slack_webapi_http_error',
  'ERR_SQLITE_ERROR', 'SQLITE_BUSY', 'SQLITE_CONSTRAINT', 'SQLITE_ERROR', 'SQLITE_FULL',
  'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ABORT_ERR',
]);

const SETUP_FAILURES = new Map([
  ['Node Slack credential encryption requires CHICKPEA_CREDENTIAL_KEYRING_PATH when state is in memory.', 'keyring_path_missing'],
  ['CHICKPEA_AUTH_SECRET must encode exactly 32 random bytes.', 'auth_secret_invalid'],
]);

const FIXED_MESSAGES = new Set([
  ...SETUP_FAILURES.keys(),
  ...Object.keys(PRESENTATION_FAILURES),
  'Node turn store is unavailable.', 'Node turn persistence failed.', 'Canonical Work admission failed.',
  'Routine scheduling is unavailable on this deployment.', 'Routine confirmation is invalid.',
  'The schedule Agent is not active in this Channel.', 'The schedule Agent is not available.',
  'The routine was not found.', 'Routine destination is invalid.',
  'A stopped turn lost its stop record.', 'Durable Flue dispatch state is unavailable.',
  'Slack reaction delivery requires reconciliation.', 'Slack silent reply requires reconciliation.',
  'Runtime plan compilation requires a frozen model.', 'Frozen RuntimePlanV2 belongs to another Slack conversation.',
  'Gateway claim state is invalid.', 'Gateway session checkpoint is invalid.', 'Gateway workspace binding is unavailable.',
  'Gateway delivery state unavailable.', 'Gateway OIDC proof is invalid.', 'Gateway return URL must be HTTPS.',
]);

/** An equality test on arbitrary text would confirm guesses about a person's input. */
export function fixedMessageDigest(message: unknown): string | undefined {
  return typeof message === 'string' && FIXED_MESSAGES.has(message)
    ? createHash('sha256').update(message).digest('hex').slice(0, 12) : undefined;
}

/** For existing single-word fields. A thrown object's name and code are both untrusted. */
export function errorKind(error: unknown): string {
  try {
    if (error && typeof error === 'object') {
      const { code, name } = error as Record<string, unknown>;
      if (typeof code === 'string' && ERROR_CODES.has(code)) return code;
      if (knownErrorKind(name)) return name;
    }
  } catch { /* An accessor may itself throw. */ }
  return 'unknown';
}

function logDetails(value: Record<string, unknown>, meta?: Record<string, unknown>) {
  const { code, name, message, reason, operation } = value;
  const status = value.status ?? value.statusCode ?? meta?.status;
  const messageDigest = fixedMessageDigest(message);
  const setupCode = typeof message === 'string' ? SETUP_FAILURES.get(message) : undefined;
  const provider = typeof code === 'string' && PROVIDER_ERROR_TOKEN.test(code) &&
    (PROVIDER_WORDS.has(code) || name === 'APIError' || name === 'RateLimitError');
  return {
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
    ...(setupCode ? { code: setupCode } : {}),
    ...(typeof code === 'string' && (ERROR_CODES.has(code) || ROUTINE_REASONS.has(code)) ? { code } : {}),
    ...(provider ? { providerErrorCode: code } : {}),
    ...(name === 'SlackInstallationUnavailableError' ? { slackErrorCode: slackCode(value.reasonCode) } : {}),
    ...(name === 'SlackTransportError' && typeof operation === 'string' && SLACK_OPERATIONS.has(operation)
      ? { operation } : {}),
    ...(name === 'HostedBrowserRefusal' && typeof reason === 'string' &&
      ['off', 'unavailable', 'ownership', 'running_limit', 'hours_cap', 'rate_limit', 'context_in_use'].includes(reason)
      ? { reason } : {}),
    ...(name === 'TimeoutError' || name === 'APIConnectionTimeoutError' || code === 'ETIMEDOUT' ||
      code === 'UND_ERR_CONNECT_TIMEOUT' || message === 'Request timed out.' ? { timeout: true } : {}),
    ...(name === 'AbortError' || name === 'AgentRunAborted' || code === 'ABORT_ERR' ||
      message === 'Request was aborted' || message === 'Request was aborted.' ? { aborted: true } : {}),
    ...(messageDigest ? { messageDigest } : {}),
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

const SLACK_OPERATIONS = new Set([
  'gateway.claim', 'gateway.request', 'installation.status', 'auth.test', 'views.open', 'views.publish',
  'conversations.list', 'users.conversations', 'users.info', 'users.list', 'reactions.add', 'reactions.remove', 'conversations.open', 'conversations.history',
  'conversations.replies', 'conversations.info', 'conversations.join', 'conversations.invite',
  'chat.startStream', 'chat.appendStream', 'chat.stopStream', 'chat.update', 'chat.delete',
  'chat.postMessage', 'chat.postEphemeral', 'agents.sessions.setStatus', 'assistant.threads.setStatus',
]);

const ROUTINE_REASONS = new Set([
  'routine_connections_invalid', 'routine_connections_required', 'routine_invalid_destination', 'routine_access_denied',
  'routine_schedule_in_past', 'routine_invalid_schedule', 'routine_invalid_timezone', 'routine_nonexistent_local_time',
  'routine_schedule_too_frequent', 'routine_schedule_out_of_range', 'routine_schedule_exhausted', 'routine_scheduled_capacity',
  'routine_one_time_elapsed', 'routine_one_time_run_unsupported', 'routine_version_required', 'routine_version_conflict',
  'routine_not_found', 'routine_exists', 'routine_run_conflict', 'routine_state_ineligible', 'routine_transition_invalid',
  'routine_active_limit', 'routine_channel_limit', 'routine_cluster_capacity', 'routine_concurrent_capacity',
  'routine_total_start_limit', 'routine_run_now_limit', 'routine_invalid_definition', 'routine_content_too_large',
  'routine_invalid_control_character', 'routine_credential_rejected', 'routine_invalid_scope', 'routine_trigger_kind_fixed',
  'routine_save_invalid', 'routine_draft_invalid', 'routine_control_invalid', 'routine_action_unavailable',
  'routine_authority_binding_invalid', 'routine_authority_pending', 'routine_revision_not_found', 'routine_invalid_id',
]);

export function routineErrorCode(code: string): string {
  return ROUTINE_REASONS.has(code) || code === 'routines_unavailable_on_target' ? code : 'unknown';
}
