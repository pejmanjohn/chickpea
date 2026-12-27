import { readFileSync } from 'node:fs';
import { opaqueRunRef } from '../../src/observability/runtime-latency.ts';
import { opaqueId } from '../../src/work/opaque-id.ts';
import { diagnosticIdentity } from './request-diagnostics.mjs';
import { cause, engines, kinds, project } from './run-log-fields.mjs';
import { runTelemetry } from './run-telemetry.mjs';

const runbook = readFileSync(new URL('../../docs/runbooks/runtime-observability.md', import.meta.url), 'utf8');
function table(header) {
  const rows = runbook.split(header)[1]?.split('\n\n')[0].trim().split('\n').slice(1);
  if (!rows?.length) throw new Error('Missing diagnosis table in the runtime runbook.');
  return rows.map(row => row.split('|').slice(1, -1).map(cell => cell.trim()));
}

export const guidance = new Map();
for (const [word, meaning, next] of table('| Cause | Meaning | Next check |')) {
  const name = word.replaceAll('`', '');
  if (cause(name)) guidance.set(name, { meaning, next });
}
const engineCheck = runbook.match(/^Compare `run.failed.cause` .*?outcomes\./m)?.[0].replaceAll('`', '');
for (const [word, sites, meaning] of table('| Cause | Throw or classification site | Meaning |')) {
  const name = word.replaceAll('`', '');
  guidance.set(name, { meaning, next: engineCheck && `${engineCheck} Check ${sites.replaceAll('`', '')} for ${name}.` });
}

const stages = {
  admission: 'before it could start', prepare: 'during preparation', dispatch: 'while sending the request',
  model: 'while waiting for the AI', tool: 'while using a tool', result: 'while reading the result',
  delivery: 'while delivering the answer', authorization: 'while checking access', storage: 'while saving the result',
};

function describe(failure, timeline, gaps) {
  const { engine, stage, kind, outcome, notice, providerHttpStatus } = failure;
  const subject = kinds[kind] ?? 'run';
  const when = stage === 'model' && engines[engine] ? `during the ${engines[engine]} request`
    : stages[stage] ?? 'at an unknown stage';
  const action = ({ skipped: 'was skipped', superseded: 'was superseded', cancelled: 'was cancelled',
    unconfirmed: 'has an unconfirmed outcome' })[outcome] ?? 'failed';
  const guide = guidance.get(failure.cause) ?? guidance.get('unknown');
  const detail = providerHttpStatus ? [`HTTP ${providerHttpStatus}`] : [];
  // Keep the recorded ending authoritative. A protocol error on an earlier
  // submission is not evidence about the final attempt.
  const lastRef = failure.flueSubmissionRefs?.at(-1);
  const protocol = engine === 'chatgpt_subscription' && lastRef && timeline.findLast(row =>
    row.event === 'chickpea.codex.failure' && row.errorCode === 'codex_protocol'
    && row.flueSubmissionRef === lastRef && row.time <= failure.time);
  if (protocol) detail.push('ChatGPT reported a protocol error');
  const why = guide.meaning.replace(/^(?!(?:Chickpea|Slack|Claude|ChatGPT|Codex|Cloudflare)\b)[A-Z](?=[a-z])/, letter => letter.toLowerCase());
  const reason = guide === guidance.get('unknown') ? `, but ${why}` : ` because ${why}`;
  const parts = [`The ${subject} ${action} ${when}${reason}` + (detail.length ? ` (${detail.join(', ')})` : '')];
  if (kind !== 'scheduled' && kind !== 'event' && outcome !== 'unconfirmed') {
    parts.push(notice === 'posted' ? 'and a notice was posted' : notice === 'not_posted' ? 'and no notice was posted'
      : 'and notice delivery is unknown');
  }
  if (timeline.some(row => row.time > failure.time && MOVED_ON.has(row.event))) parts.push('but later activity leaves the final outcome uncertain');
  if (gaps.length) parts.push('with incomplete logs for this window');
  return {
    state: outcome === 'unconfirmed' ? 'unconfirmed' : 'failure_recorded',
    summary: parts.join(', ') + '.', next: guide.next,
  };
}

function missing(timeline, gaps, to, now, hasLogs) {
  const last = timeline.at(-1);
  const next = 'Check the Run in Sessions and confirm the Worker, UTC window and log retention.';
  if (gaps.length) return { state: 'incomplete', summary: 'The available logs show no failure record, but parts of this window could not be read.', next };
  if (!last && to <= now - 7 * 86_400_000) {
    return { state: 'older_than_logs', summary: 'The requested window is older than the maximum Workers Logs retention period.', next };
  }
  if (!last && !hasLogs) return { state: 'no_worker_logs',
    summary: 'No logs were found for this Worker in this window. Check the Worker name and Cloudflare account.', next };
  if (!last) return { state: 'absent', summary: 'The Worker has logs in this window, but this run is absent. Its outcome is unknown.', next };
  if (last.event === 'run.deferred' || ['queued', 'admitting', 'running'].includes(last.status)) {
    return { state: 'running', summary: 'The run was still pending or running at its last observation. No failure record was found.', next };
  }
  return { state: 'no_failure_record', summary: 'The run appears in the logs without a failure record. Check its final state in Sessions.', next };
}

export async function diagnoseRun(flags, io) {
  const { worker, companion = worker + '-native-engine' } = flags;
  if (![worker, companion].every(name => /^[a-z0-9][a-z0-9_-]{0,62}$/.test(name ?? '')) || worker === companion) {
    throw new Error('Provide a main Worker and distinct companion name.');
  }
  if (flags.workspace && !flags['slack-url']) throw new Error('--workspace belongs with --slack-url.');
  const { runId, messageMs } = diagnosticIdentity({
    runId: flags['run-id'], workspaceId: flags.workspace, slackUrl: flags['slack-url'],
  });
  const now = io.now ?? Date.now();
  const parse = value => value.endsWith('Z') ? Date.parse(value) : NaN;
  const max = 86_400_000;
  const end = flags.to !== undefined ? parse(flags.to)
    : messageMs !== undefined && flags.from === undefined ? messageMs + 29 * 60_000 : now;
  const from = flags.from === undefined ? end - 30 * 60_000 : parse(flags.from);
  const to = flags.to === undefined ? Math.min(end, from + max) : end;
  if (!(from >= 0 && to > from && to - from <= max)) throw new Error('Provide a UTC window ending in Z, at most 24 hours.');
  // A logged reference has 24 hexadecimal digits, a Sessions Run ID 40. An operator alert carries the reference.
  const runRefs = [/^run_[0-9a-f]{24}$/.test(runId) ? runId : opaqueRunRef(runId)];
  // The routine store may have admitted the occurrence to Sessions before it failed.
  if (runId.startsWith('rrun_')) runRefs.push(opaqueRunRef(opaqueId('run', `routine:${runId}`)));
  const telemetry = runTelemetry({ from, to }, io);
  const timeline = [];
  const dropped = { count: 0, names: new Set() };
  const add = (line, worker, time) => timeline.push(project(line, worker, time, dropped));
  await telemetry.collect(worker, 'runRef', runRefs, add);
  const failures = timeline.filter(row => row.event === 'run.failed').sort((a, b) => a.time.localeCompare(b.time));
  const refs = [...new Set(failures.flatMap(row => row.flueSubmissionRefs ?? []))];
  if (refs.length) {
    for (const service of [worker, companion]) await telemetry.collect(service, 'flueSubmissionRef', refs, add);
  }
  timeline.sort((a, b) => a.time.localeCompare(b.time));
  const failure = failures.at(-1);
  const hasLogs = !timeline.length && !telemetry.gaps.length && to > now - 7 * 86_400_000
    ? await telemetry.hasWorkerLogs(worker) : undefined;
  const queries = telemetry.queries(worker, companion, runRefs, refs);
  const result = failure ? describe(failure, timeline, telemetry.gaps) : missing(timeline, telemetry.gaps, to, now, hasLogs);
  if (queries.length) result.next += ' Run the queries with an authorized cf session.'
    + (refs.length ? '' : ' Replace <flueSubmissionRef> with each reference on run.failed.');
  return { runRef: failure?.runRef ?? timeline[0]?.runRef ?? runRefs[0], runRefs, ...result, timeline,
    gaps: telemetry.gaps, droppedCount: dropped.count, droppedFields: [...dropped.names].sort(), queries };
}

// Cleanup and bookkeeping follow every ending. These mean the run did more.
const MOVED_ON = new Set(['model_step', 'answer_release', 'presentation.finalized', 'turn_latency']);

/** The engine link's ordinary traffic. A refused, failed or slow call still shows. */
function routine(row) {
  const status = row.providerHttpStatus ?? row.status;
  switch (row.event) {
    case 'chickpea.native_engine.link_entry': case 'chickpea.native_engine.trace': return true;
    case 'chickpea.native_engine.link_exit': case 'chickpea.native_engine.link_attempt': return row.outcome === 'returned';
    case 'request': return row.decision === 'local' || row.decision === 'models' && status < 400 || row.decision === 'forwarded' && status < 400;
    case 'chickpea.native_engine.cli_exit': return row.exitClass === 'zero' && row.stage === 'after_answer';
    default: return false;
  }
}

export function formatRun(report) {
  const hidden = report.timeline.filter(routine).length;
  const rows = [['Time (UTC)', 'Worker', 'Event', 'Stage', 'Cause or outcome', 'Status or class', 'ms', 'Details']];
  for (const row of report.timeline) {
    if (routine(row)) continue;
    const details = ['engineRefusal', 'skipReason', 'stopReason', 'blocks', 'modelSteps', 'toolCalls',
      'providerErrorCode', 'slackErrorCode', 'swallowedAt', 'platformReset', 'releaseMs', 'method', 'omitted', 'retainedItems']
      .filter(key => row[key] !== undefined).map(key => `${key}=${row[key]}`);
    if (row.event === 'chickpea.native_engine.summary') details.push(row.kind);
    if (row.mismatch && row.reason) details.push(`mismatch=${row.mismatch}`);
    rows.push([row.time, row.worker, row.event, row.stage ?? row.site,
      row.cause ?? row.refusal ?? row.reason ?? row.outcome ?? row.decision ?? row.mismatch,
      row.providerHttpStatus ?? row.status ?? row.exitClass ?? row.errorCode ?? row.failureClass ?? row.errorClass ?? row.errorKind,
      row.elapsedMs ?? row.durationMs ?? row.ms ?? row.attemptMs ?? row.sessionMs ?? row.renderMs, details.join(' ')].map(value => String(value ?? '-')));
  }
  const widths = rows[0].map((_, i) => rows.reduce((max, row) => Math.max(max, row[i].length), 0));
  const table = rows.map(row => row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd());
  const lines = [report.summary, '', ...table, '', report.next];
  for (const { worker, key, from, to, reason } of report.gaps) {
    lines.push(`Gap in ${worker} ${key} from ${new Date(from).toISOString()} to ${new Date(to).toISOString()} (${reason}).`);
  }
  if (hidden) lines.push(`${hidden} ordinary engine ${hidden === 1 ? 'line is' : 'lines are'} not shown. --json lists them.`);
  if (report.droppedCount) lines.push(`Discarded ${report.droppedCount} ${report.droppedCount === 1 ? 'field' : 'fields'}.`);
  return [...lines, ...report.queries].join('\n');
}
