import { readFileSync } from 'node:fs';
import { opaqueRunRef } from '../../src/observability/runtime-latency.ts';
import { runFailurePolicy } from '../../src/observability/run-failure-policy.ts';
import { closedProviderFacts, knownErrorKind, knownPlatformReset, knownTurnSlackCode } from '../../src/observability/error-facts.ts';
import { submissionRefFields } from '../../src/observability/engine-log.ts';
import { appServerTelemetry } from '../../src/sandbox/native/codex-timing.ts';
import { runTelemetry } from './run-telemetry.mjs';

const runbook = readFileSync(new URL('../../docs/runbooks/runtime-observability.md', import.meta.url), 'utf8');
function table(header) {
  const rows = runbook.split(header)[1]?.split('\n\n')[0].trim().split('\n').slice(1);
  if (!rows?.length) throw new Error('Missing diagnosis table in the runtime runbook.');
  return rows.map(row => row.split('|').slice(1, -1).map(cell => cell.trim()));
}

const cause = word => word === 'storage_failed' || (typeof word === 'string' && Object.hasOwn(runFailurePolicy, word));
export const guidance = new Map();
for (const [, words, next] of table('| Where to investigate | Causes | Next check |')) {
  for (const [, word] of words.matchAll(/`([a-z_]+)`/g)) {
    if (cause(word)) guidance.set(word, { next });
  }
}
for (const [word, sites, meaning] of table('| Cause | Throw or classification site | Meaning |')) {
  const name = word.replaceAll('`', '');
  const next = guidance.get(name)?.next ?? guidance.get('engine_step_failed').next;
  guidance.set(name, { meaning, next: `${next} Check ${sites.replaceAll('`', '')} for ${name}.` });
}

const engines = {
  api_anthropic: 'Anthropic API', api_openai: 'OpenAI API', api_openrouter: 'OpenRouter API',
  api_workers_ai: 'Workers AI', api_gemini: 'Gemini API', claude_subscription: 'Claude subscription',
  chatgpt_subscription: 'ChatGPT subscription', none: '',
};
const kinds = {
  scheduled: 'scheduled run', event: 'event run', slack_thread: 'Slack thread', direct_message: 'direct message',
  web_chat: 'web chat', handoff: 'handoff', agent_ask: 'Agent request', resumed: 'resumed turn', unknown: 'run',
};
const words = values => {
  const set = new Set(values.split(/\s+/));
  return value => set.has(value);
};
const number = value => Number.isFinite(value) && value >= 0;
const runStatus = words('queued admitting running succeeded no_op failed skipped cancelled superseded');
const submission = value => !!submissionRefFields(value).flueSubmissionRef;
const fields = {
  event: words(`run.failed run.deferred run.correlation agent.execution_failed routine.persistence routine.operator_incident_lost
    model_step compaction turn_latency answer_release presentation.finalized chickpea.mcp.connection_unavailable
    chickpea.codex.launch chickpea.codex.failure request engine_token_rejected
    chickpea.native_engine.step_failed chickpea.native_engine.link_entry chickpea.native_engine.link_exit
    chickpea.native_engine.link_attempt chickpea.native_engine.link_refused chickpea.native_engine.trace
    chickpea.native_engine.tool_rejected chickpea.native_engine.blank_reply chickpea.native_engine.page_offer
    chickpea.native_engine.page_read chickpea.native_engine.page_render chickpea.native_engine.early_attach
    chickpea.native_engine.handoff chickpea.native_engine.spare_park chickpea.native_engine.turn_cleanup
    chickpea.native_engine.release_unconfirmed chickpea.native_engine.destroy_past_claim_expiry`),
  component: words('runtime routines engine_egress'),
  kind: value => typeof value === 'string' && Object.hasOwn(kinds, value),
  engine: value => typeof value === 'string' && Object.hasOwn(engines, value),
  notice: words('posted not_posted unknown'),
  stage: words('admission prepare dispatch model tool result delivery authorization storage verify route pop take boot preflight scope rpc reply'),
  cause,
  outcome: words(`failed skipped cancelled superseded unconfirmed error aborted ok toolUse stop length returned threw
    refused stopped recorded repaired unrepaired below_hold released retired blocked withheld`),
  decision: words('denied_request denied_grant denied_content failed forwarded upstream_refused models local'),
  reason: words([...Object.keys(runFailurePolicy), ...appServerTelemetry.reasons,
    'daemon_unavailable dispatch_threw capacity busy no_grant expired unavailable launch_limit denied_request denied_grant',
    'observation_yield state_store_unavailable reply_read_interrupted recovery_required agent_failure',
    'grant_check grant_authority responses_binding models_binding models_reservation grant_spend grant_source rejection_proof',
  ].join(' ')),
  errorCode: words([...appServerTelemetry.phases, 'codex_egress cloudflare_ai_binding_error operation_failed AbortError TimeoutError',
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
  status: value => number(value) || runStatus(value),
  elapsedMs: number, durationMs: number, attemptMs: number, ms: number, attempt: number,
  runRef: value => typeof value === 'string' && /^run_[a-f0-9]{24}$/.test(value),
  flueSubmissionRef: submission,
};

function project(line, worker, time, dropped) {
  const row = { time: new Date(time).toISOString(), worker, ...closedProviderFacts(line) };
  if (line.event === 'agent.execution_failed' && Array.isArray(line.causes)) {
    const inner = line.causes.findLast(item => knownErrorKind(item?.kind));
    if (inner) row.errorKind = inner.kind;
    if (number(inner?.status)) row.status = inner.status;
  }
  for (const [key, value] of Object.entries(line)) {
    if (key === 'flueSubmissionRefs' && Array.isArray(value)) {
      row.flueSubmissionRefs = value.filter(submission).slice(-8);
      if (row.flueSubmissionRefs.length === value.length) continue;
    } else if (Object.hasOwn(fields, key) && fields[key](value)) {
      row[key] = value;
      continue;
    } else if (Object.hasOwn(row, key) && row[key] === value) continue;
    // Field names can also be untrusted. Never print arbitrary paths or text.
    dropped.add(/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(key) ? key : 'unrecognized_field');
  }
  row.event ??= 'unknown';
  return row;
}

function describe(failure, timeline) {
  const { engine, stage, kind, outcome, notice, providerHttpStatus, providerErrorCode } = failure;
  const subject = (kinds[kind] ?? 'run') + (engines[engine] ? ' using the ' + engines[engine] : '');
  const action = ({ skipped: 'was skipped', superseded: 'was superseded', cancelled: 'was cancelled',
    unconfirmed: 'has an unconfirmed outcome' })[outcome] ?? 'failed';
  const told = notice === 'posted' ? 'a notice was posted' : notice === 'not_posted' ? 'no notice was posted'
    : 'notice delivery is unknown';
  const reason = failure.cause ?? 'unknown';
  const guide = guidance.get(reason);
  const detail = [providerErrorCode, failure.slackErrorCode, failure.platformReset, failure.swallowedAt]
    .filter(Boolean).map(word => word.replaceAll('_', ' '));
  let explanation = guide?.meaning ?? reason.replaceAll('_', ' ');
  if (reason === 'provider_http') {
    explanation = providerHttpStatus ? `the provider returned HTTP ${providerHttpStatus}` : 'the provider returned an HTTP error';
  } else if (providerHttpStatus) detail.unshift(`HTTP ${providerHttpStatus}`);
  // Keep the recorded ending authoritative. A protocol error on an earlier
  // submission is not evidence about the final attempt.
  const lastRef = failure.flueSubmissionRefs?.at(-1);
  const protocol = engine === 'chatgpt_subscription' && lastRef && timeline.findLast(row =>
    row.event === 'chickpea.codex.failure' && row.errorCode === 'codex_protocol'
    && row.flueSubmissionRef === lastRef && row.time <= failure.time);
  if (protocol) detail.push(`Codex protocol error${protocol.reason ? ' in ' + protocol.reason : ''}`);
  const why = explanation.replace(/^[A-Z](?=[a-z])/, letter => letter.toLowerCase());
  return {
    state: outcome === 'unconfirmed' ? 'unconfirmed' : 'failure_recorded',
    summary: `The ${subject} ${action} at the ${stage ?? 'unknown'} stage (${[why, ...detail].join(', ')}), and ${told}.`,
    next: guide?.next ?? guidance.get('unknown').next,
  };
}

function missing(timeline, gaps, to, now) {
  const last = timeline.at(-1);
  const next = 'Check the Run in Sessions and confirm the Worker, UTC window and log retention.';
  if (gaps.length) return { state: 'incomplete', summary: 'No run.failed was found in the readable logs. Coverage is incomplete.', next };
  if (!last && to <= now - 7 * 86_400_000) {
    return { state: 'older_than_logs', summary: 'The requested window is older than the maximum Workers Logs retention period.', next };
  }
  if (!last) return { state: 'absent', summary: 'The run is absent from this log window. Its outcome is unknown.', next };
  if (last.event === 'run.deferred' || ['queued', 'admitting', 'running'].includes(last.status)) {
    return { state: 'running', summary: 'The run was still pending or running at its last observation. No run.failed was found.', next };
  }
  return { state: 'no_failure_record', summary: 'The run appears in the logs without a run.failed record. Check its final state in Sessions.', next };
}

export async function diagnoseRun(flags, io) {
  const { worker, companion = worker + '-native-engine', 'run-id': id } = flags;
  if (!/^[a-z][a-z0-9_-]{7,127}$/.test(id ?? '') || ![worker, companion].every(name => /^[a-z0-9][a-z0-9_-]{0,62}$/.test(name ?? ''))
    || worker === companion) throw new Error('Provide a Run ID, main Worker and distinct companion name.');
  const now = io.now ?? Date.now();
  const parse = value => value.endsWith('Z') ? Date.parse(value) : NaN;
  const max = 30 * 60_000;
  const end = flags.to === undefined ? now : parse(flags.to);
  const from = flags.from === undefined ? end - max : parse(flags.from);
  const to = flags.to === undefined ? Math.min(end, from + max) : end;
  if (!(from >= 0 && to > from && to - from <= max)) throw new Error('Provide a UTC window ending in Z, at most 30 minutes.');
  const runRef = opaqueRunRef(id);
  const telemetry = runTelemetry({ from, to }, io);
  const timeline = [];
  const dropped = new Set();
  const add = (line, worker, time) => timeline.push(project(line, worker, time, dropped));
  await telemetry.collect(worker, 'runRef', [runRef], add);
  const failures = timeline.filter(row => row.event === 'run.failed').sort((a, b) => a.time.localeCompare(b.time));
  const refs = [...new Set(failures.flatMap(row => row.flueSubmissionRefs ?? []))];
  if (refs.length) {
    for (const service of [worker, companion]) await telemetry.collect(service, 'flueSubmissionRef', refs, add);
  }
  timeline.sort((a, b) => a.time.localeCompare(b.time));
  const failure = failures.at(-1);
  const queries = telemetry.queries(worker, companion, runRef, refs);
  const result = failure ? describe(failure, timeline) : missing(timeline, telemetry.gaps, to, now);
  if (queries.length) result.next += ' Run the queries with an authorized cf session.'
    + (refs.length ? '' : ' Replace <flueSubmissionRef> with each reference on run.failed.');
  return { runRef, ...result, timeline, gaps: telemetry.gaps, droppedFields: [...dropped].sort(), queries };
}

export function formatRun(report) {
  const rows = [['Time (UTC)', 'Worker', 'Event', 'Stage', 'Cause or outcome', 'Status or class', 'ms']];
  for (const row of report.timeline) {
    rows.push([row.time, row.worker, row.event, row.stage,
      row.cause ?? row.reason ?? row.outcome ?? row.decision,
      row.providerHttpStatus ?? row.status ?? row.errorCode ?? row.failureClass ?? row.errorClass ?? row.errorKind,
      row.elapsedMs ?? row.durationMs ?? row.ms ?? row.attemptMs].map(value => String(value ?? '-')));
  }
  const widths = rows[0].map((_, i) => rows.reduce((max, row) => Math.max(max, row[i].length), 0));
  const table = rows.map(row => row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd());
  const lines = [report.summary, '', ...table, '', report.next];
  for (const { worker, key, from, to, reason } of report.gaps) {
    lines.push(`Gap in ${worker} ${key} from ${new Date(from).toISOString()} to ${new Date(to).toISOString()} (${reason}).`);
  }
  if (report.droppedFields.length) lines.push('Dropped fields include ' + report.droppedFields.join(', ') + '.');
  return [...lines, ...report.queries].join('\n');
}
