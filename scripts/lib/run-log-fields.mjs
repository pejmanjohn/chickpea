import { runFailurePolicy } from '../../src/observability/run-failure-policy.ts';
import { closedProviderFacts, knownErrorKind, knownPlatformReset, knownTurnSlackCode } from '../../src/observability/error-facts.ts';
import { submissionRefFields } from '../../src/observability/engine-log.ts';
import { appServerTelemetry } from '../../src/sandbox/native/codex-timing.ts';
import { claudeTelemetry } from '../../src/sandbox/native/claude-timing.ts';
import { closedEnding } from '../../src/observability/engine-failure.ts';
import { ENGINE_STOPS } from '../../src/sandbox/native/engine-ending.ts';

export const cause = word => word === 'storage_failed' || (typeof word === 'string' && Object.hasOwn(runFailurePolicy, word));

export const engines = {
  api_anthropic: 'Anthropic API', api_openai: 'OpenAI API', api_openrouter: 'OpenRouter API',
  api_workers_ai: 'Workers AI', api_gemini: 'Gemini API', claude_subscription: 'Claude subscription',
  chatgpt_subscription: 'ChatGPT subscription', none: '',
};
export const kinds = {
  scheduled: 'scheduled run', event: 'event run', slack_thread: 'Slack thread', direct_message: 'direct message',
  web_chat: 'web chat', handoff: 'handoff', agent_ask: 'Agent request', resumed: 'resumed turn', unknown: 'run',
};
const words = values => {
  const set = new Set(values.split(/\s+/));
  return value => set.has(value);
};
const bounded = max => value => Number.isSafeInteger(value) && value >= 0 && value <= max;
const duration = bounded(86_400_000);
const http = value => Number.isInteger(value) && value >= 100 && value <= 599;
const runStatus = words('queued admitting running succeeded no_op failed skipped cancelled superseded');
const submission = value => !!submissionRefFields(value).flueSubmissionRef;
export const knownEvent = words(`run.failed run.deferred run.correlation agent.execution_failed routine.persistence routine.operator_incident_lost
    model_step compaction turn_latency answer_release presentation.finalized chickpea.mcp.connection_unavailable
    chickpea.codex.launch chickpea.codex.failure chickpea.claude.launch chickpea.claude.failure request engine_token_rejected
    chickpea.native_engine.step_failed chickpea.native_engine.link_entry chickpea.native_engine.link_exit
    chickpea.native_engine.link_attempt chickpea.native_engine.link_refused chickpea.native_engine.trace
    chickpea.native_engine.tool_rejected chickpea.native_engine.blank_reply chickpea.native_engine.compacted chickpea.native_engine.page_offer
    chickpea.native_engine.page_read chickpea.native_engine.page_render chickpea.native_engine.early_attach
    chickpea.native_engine.handoff chickpea.native_engine.spare_park chickpea.native_engine.turn_cleanup
    chickpea.native_engine.release_unconfirmed chickpea.native_engine.destroy_past_claim_expiry
    chickpea.native_engine.steering chickpea.native_engine.step_refused chickpea.native_engine.launch_refused chickpea.native_engine.hosted_refusal
    chickpea.native_engine.renewal chickpea.native_engine.summary chickpea.native_engine.submission_shadow
    chickpea.native_engine.early_start chickpea.native_engine.closed chickpea.native_engine.cleanup_unconfirmed
    chickpea.native_engine.cli_exit chickpea.native_engine.container_exit chickpea.native_engine.history_trimmed`);
const fields = {
  event: knownEvent,
  component: words('runtime routines engine_egress'),
  kind: value => typeof value === 'string' && (Object.hasOwn(kinds, value) || ['history', 'update', 'prefix'].includes(value)),
  engine: value => typeof value === 'string' && Object.hasOwn(engines, value),
  notice: words('posted not_posted unknown'),
  stage: words('admission prepare dispatch model tool result delivery authorization storage verify route pop take boot preflight scope rpc reply'
    + ' before_output before_request during_request after_answer'),
  cause,
  refusal: words('not_staged route_changed not_owner agent_changed member_inactive turn_ended relaunch'),
  engineRefusal: words('capacity plan_limit route_changed renewal_failed member_inactive agent_changed'),
  skipReason: words(`installation_not_admitted event_not_kept keyring_unavailable trigger_source_mismatch
    unresolved_assignment agent_app_unavailable missed_schedule overlap admission_grace_expired`),
  stopReason: value => ENGINE_STOPS.includes(value),
  blocks: value => !!closedEnding({ stopReason: 'none', blocks: value }),
  modelSteps: bounded(1_000_000), toolCalls: bounded(1_000_000), omitted: bounded(1_000_000), retainedItems: bounded(1_000_000),
  site: words(`lookup bind agent model tool refresh live check permit source admission provider engine turn host
    owner_permit`),
  mismatch: words(`missing_shadow unavailable capture_failed instructions tool_roster tool_order tool_schema
    tool_description user signals none`),
  outcome: words(`failed skipped cancelled superseded unconfirmed error aborted ok toolUse stop length returned threw
    refused stopped recorded repaired unrepaired below_hold released retired blocked withheld unsupported
    renewed stale paced transient lost busy current waited proceeded_on_current unmatched fixed_over no_cut oversized still_over
    joined fallback requested expired handoff web not_head dispatched inactive binding route model owner reference`),
  decision: words('denied_request denied_grant denied_content failed forwarded upstream_refused models local'),
  exitClass: words('zero one other sigterm sigkill unknown'),
  reason: words([...Object.keys(runFailurePolicy), ...appServerTelemetry.reasons, ...claudeTelemetry.reasons,
    `capacity renewal_failed generation instance submission agent runtime_model payer scope installation
    session task operation conversation no_prompt alternate_authority alternate_host relaunch revision_missing
    no_cell no_attempt compaction restricted_tool model_mismatch ended active_instance active_submission
    active_turn stage_missing stage_read stage_instance stage_submission early stage_generation
    harness_revision stage_plan object_scope unbound unenrolled unfunded expired timeout admission owner_error
    connection_installation workspace web surface provider harness credential coding image runtime_source
    runtime_engine model_pattern route catalog not_staged route_changed not_owner turn_ended stopped
    agent_changed member_inactive untagged invalid_decision reply_kind check_version dispatch_invalid
    dispatch_changed source_pending source_missing source_replayed source_future source_expired
    connection_method connection_unusable connection_generation selection_revision connection_ref
    connection_endpoint access_revision access_missing access_expiry access_nonce access_ciphertext
    access_open access_fields transport_seal transport_proof owner_installation owner_organization
    owner_workspace job_status job_executor job_held job_recovery job_settled turn_source turn_actor
    turn_channel turn_thread assignment_unavailable assignment_model assignment_agent assignment_workspace
    assignment_route assignment_incarnation dispatch_instance dispatch_receipt dispatch_key source_shape
    source_installation source_provider source_workspace source_ref source_generation source_selection
    source_expiry transport_key source_proof
    deployment recovery owner missing_build miss eligible different_build thread_history static_if_same_build
    unbound_instance file_repair unverified_version static remote_mcp managed_connector personal_connection attachment
    thread_files thread_memory thread_change_tools board browser api_connection unsupported_delivery render_failed load_failed
    auth policy_changed tools_list_refused http_error network timeout blocked_url allowlist task_support duplicate_tool_name
    revoked_seat_expired capability pending host mismatch error
    no_tool unchecked repair interval limit framing not_claimed no_permit no_offer store received stop unsettled unconfirmed`,
    'daemon_unavailable dispatch_threw capacity busy no_grant expired unavailable launch_limit denied_request denied_grant',
    'observation_yield state_store_unavailable reply_read_interrupted recovery_required agent_failure',
    'grant_check grant_authority responses_binding models_binding models_reservation grant_spend grant_source rejection_proof',
  ].join(' ')),
  errorCode: words([...appServerTelemetry.phases, ...claudeTelemetry.phases, 'claude_connection codex_egress cloudflare_ai_binding_error operation_failed AbortError TimeoutError',
    'ECONNRESET ECONNREFUSED ETIMEDOUT UND_ERR_CONNECT_TIMEOUT context_length_exceeded rate_limit_exceeded'].join(' ')),
  method: value => appServerTelemetry.methods.includes(value),
  noticeErrorKind: knownErrorKind, noticeSlackErrorCode: knownTurnSlackCode,
  errorKind: knownErrorKind, slackErrorCode: knownTurnSlackCode, platformReset: knownPlatformReset,
  swallowedAt: words('routine_prepare routine_execution turn_prepare turn_execution flue_internal_error durable_object_reset saved_settlement'),
  errorClass: words('overloaded abort retryable_disconnect other'),
  failureClass: words(`creator_ineligible channel_ineligible assignment_missing access_denied credential_unavailable policy_denied
    capacity_limited spend_limited schedule_invalid admission_unknown workflow_interrupted deadline_exceeded tool_failed
    unknown_external_outcome result_invalid slack_rate_limited direct_thread_unavailable channel_destination_unavailable
    delivery_unknown internal_error`),
  status: value => http(value) || runStatus(value),
  elapsedMs: duration, durationMs: duration, attemptMs: duration, ms: duration, attempt: bounded(10_000),
  sessionMs: duration, releaseMs: duration, renderMs: duration,
  runRef: value => typeof value === 'string' && /^run_[a-f0-9]{24}$/.test(value),
  flueSubmissionRef: submission,
};

// These fields are intentionally outside the report. Never pass their values through.
const omitted = words(`headRef offered attempted accepted turnRef launchRef containerRef flueInstanceRef process operation stub takeAttempt command
  spans anchorMs dropped check path seq modelCount planRefusal errorType limits errorParam connectionId
  lastInputAt static match authorityStartAt authorityEndAt startSentAt attachRequestedAt attachAcceptedAt pages hours
  lane executor firstWrite final firstAnswerText agentWakeSource modelToken purpose trigger blank
  admissionToStartMs admissionToFirstWriteMs admissionToFinalMs admissionToModelStartMs receiptToAdmissionMs
  receiptToFirstWriteMs receiptToModelStartMs receiptToFinalMs admissionToFirstAnswerTextMs receiptToFirstAnswerTextMs
  admissionToAnswerVisibleMs receiptToAnswerVisibleMs admissionToShadowAnswerTextMs receiptToShadowAnswerTextMs
  handoffMs runnerWakeLeadMs admissionStatusMs agentStageMs agentWakeLeadMs startToStageMs titleMs
  folded foldedInformed read midRunReplies stalledReads toolMs phase usage work firstTokenMs firstTextMs
  upstreamFirstTextMs inputTokens cachedInputTokens cacheWriteTokens cacheWrite1hTokens cacheWrite5mTokens outputTokens
  requestBytes toolResults toolResultBytes toolResultTopBytes largestToolResultBytes largestToolResultTool
  systemPromptHash systemPromptBytes toolsHash toolsBytes sincePreviousRequestMs sharedPrefix chargeWaitMs
  thinkingBlocksDropped thinkingDropReasons clearedToolUses clearedInputTokens tokensBefore summaryOutputTokens
  messagesBefore messagesAfter taskCardStream hostRelease hostBlock hostLate retiredVisibleMs admissionToReleaseMs
  receiptToReleaseMs block late holdChars releaseChars releaseHoldMs releaseToLateMs toolSteps answerSteps
  preToolText1 preToolText100 preToolText200 preToolText300 preToolText400 preToolText600 preToolText800
  finalAnswerChars displayParts keySetupParts schemaVersion presentationSchemaVersion offer intent policyOutcome
  deliveryOutcome degradation acceptedBytes terminalSuffixBytes timingMs causes`);
const providerField = words('providerFailureKind providerHttpStatus providerErrorType providerErrorCode');

export function project(line, worker, time, dropped) {
  const row = { time: new Date(time).toISOString(), worker, ...closedProviderFacts(line) };
  if (line.event === 'agent.execution_failed' && Array.isArray(line.causes)) {
    const inner = line.causes.findLast(item => knownErrorKind(item?.kind));
    if (inner) row.errorKind = inner.kind;
    if (http(inner?.status)) row.status = inner.status;
  }
  for (const [key, value] of Object.entries(line)) {
    if (value == null || omitted(key)) continue;
    if (key === 'released' && typeof value === 'boolean') {
      row.outcome = value ? 'released' : 'release_unconfirmed';
      continue;
    }
    if (key === 'flueSubmissionRefs' && Array.isArray(value)) {
      row.flueSubmissionRefs = value.filter(submission).slice(-8);
      if (row.flueSubmissionRefs.length === value.length) continue;
    } else if (Object.hasOwn(fields, key) && fields[key](value)) {
      row[key] = value;
      continue;
    } else if (Object.hasOwn(row, key) && row[key] === value) continue;
    // A key itself can contain private text, even when it resembles an identifier.
    dropped.count++;
    if (Object.hasOwn(fields, key) || providerField(key) || key === 'flueSubmissionRefs') dropped.names.add(key);
  }
  row.event ??= 'unknown';
  return row;
}
