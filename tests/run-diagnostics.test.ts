import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { emitRunFailed } from '../src/observability/run-failure.ts';
import { TurnFailureRecord } from '../src/slack/turn-failure-record.ts';
import { appServerTelemetry } from '../src/sandbox/native/codex-timing.ts';
import { authorizeEngineStep, openEngineTurn } from '../src/agents/engine-turn.ts';
import { serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { stageAndStart } from '../src/slack/early-engine.ts';
import { SlackHarnessTurn } from '../src/agents/slack-harness.ts';
import { recordSteering } from '../src/observability/native-steering.ts';
import { recordSubmission } from '../src/agents/submission-digest.ts';
import { hostedRefusal } from '../src/config/hosted-refusal.ts';
import { renew } from '../src/config/workspace-renewal.ts';
import type { RoutineRun } from '../src/routines/types.ts';
import type { RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
// @ts-expect-error Native ESM helper.
import { knownEvent } from '../scripts/lib/run-log-fields.mjs';
import { opaqueId } from '../src/work/opaque-id.ts';
import { emitRuntimeLatency, opaqueRunRef } from '../src/observability/runtime-latency.ts';
import { runFailurePolicy } from '../src/observability/run-failure-policy.ts';
// @ts-expect-error Native ESM CLI.
import { runDiagnosticCli } from '../scripts/diagnose-request.mjs';
// @ts-expect-error Native ESM helper.
import { guidance } from '../scripts/lib/run-diagnostics.mjs';

const id = opaqueId('run', 'synthetic request');
const runRef = opaqueRunRef(id)!;
const sub = opaqueId('fluesubmission', 'synthetic submission');
const earlier = opaqueId('fluesubmission', 'earlier attempt');
const main = 'test-worker';
const companion = main + '-native-engine';
const start = Date.parse('2026-05-02T10:00:00Z');
const minute = 60_000;
const iso = (delta: number) => new Date(start + delta).toISOString();
const secret = 'private_fixture_content';

function event(ms: number, source: unknown, service = main) {
  return { timestamp: start + ms, source, $metadata: { service, id: String(ms), requestId: secret } };
}
function failed(fields: object) {
  return event(500, { component: 'runtime', event: 'run.failed', kind: 'direct_message', runRef,
    outcome: 'failed', stage: 'model', elapsedMs: 420, flueSubmissionRefs: [sub], ...fields });
}
const result = (events: unknown[]) => ({ run: { status: 'COMPLETED' }, events: { events } });
type Read = (body: any) => unknown;
async function diagnose(readTelemetry: Read, options: string[] = [], json = true, now = start + minute) {
  const calls: any[] = [];
  let out = '';
  let err = '';
  const identity = options.includes('--slack-url') || options.includes('--run-id') ? [] : ['--run-id', id];
  const window = options.includes('--slack-url') ? [] : ['--from', iso(0)];
  const code = await runDiagnosticCli(['run', ...identity, '--worker', main, ...window, ...options,
    ...(json ? ['--json'] : [])], {
    now, readTelemetry: (body: any) => { calls.push(body); return readTelemetry(body); },
    pause: async () => {}, stdout: (v: string) => { out += v; }, stderr: (v: string) => { err += v; },
  });
  assert.doesNotMatch(out + err, new RegExp(secret + '|' + id));
  return { out, code, err, calls, report: json && out ? JSON.parse(out) : undefined };
}

test('every committed cause and the unconfirmed storage ending have a runbook next check', () => {
  for (const name of [...Object.keys(runFailurePolicy), 'storage_failed']) {
    assert.ok(guidance.get(name)?.next?.trim(), name);
    assert.ok(guidance.get(name)?.meaning?.trim(), name);
  }
});

test('API key run uses the Sessions hash, both Workers and a chronological, closed projection', async () => {
  const rows = [
    failed({ cause: 'provider_http', providerHttpStatus: 429, providerErrorCode: 'rate_limit_exceeded',
      engine: 'api_openai', notice: 'posted', extraContext: secret, errorKind: secret, [secret]: secret, [secret + '@example.test']: secret }),
    event(300, { event: 'model_step', outcome: 'error', flueSubmissionRef: sub, durationMs: 50, providerErrorType: secret }),
    event(100, { event: 'run.correlation', flueSubmissionRef: sub }),
    event(301, { event: secret, stage: secret, cause: secret, outcome: secret, errorCode: secret, flueSubmissionRef: sub }),
    event(400, { event: 'model_step', flueSubmissionRef: earlier, outcome: 'stop' }),
    event(600, { event: 'run.failed', runRef: runRef + '0', cause: 'unknown' }),
    event(700, { event: 'run.failed', runRef, cause: 'other' }, 'other-worker'),
  ];
  const read = () => result(rows);
  const { report, code, calls } = await diagnose(read);
  assert.equal(code, 0);
  assert.equal(report.runRef, runRef);
  assert.deepEqual(report.timeline.map((r: any) => r.event), ['run.correlation', 'model_step', 'unknown', 'run.failed']);
  assert.equal(report.timeline[1].durationMs, 50);
  assert.equal(report.timeline.at(-1).providerErrorCode, 'rate_limit_exceeded');
  assert.ok(!report.droppedFields.includes('extraContext'));
  assert.ok(report.droppedCount > report.droppedFields.length);
  assert.ok(report.droppedFields.includes('errorKind'));
  assert.deepEqual(calls.map(b => b.parameters.filters[0].value), [main, main, companion]);
  for (const [index, body] of calls.entries()) {
    assert.equal(body.dry, true);
    assert.equal(body.limit, 100);
    assert.deepEqual(body.parameters.filters[1].filters[0], { type: 'string', operation: 'eq',
      key: index ? 'flueSubmissionRef' : 'runRef', value: index ? sub : runRef });
  }
  const { out } = await diagnose(read, [], false);
  assert.equal(out.split('\n')[0], report.summary);
  assert.match(out, /^The direct message failed during the OpenAI API request .*AI provider refused the request.*HTTP 429.*notice was posted\./);
  assert.match(out, /Time \(UTC\) +Worker +Event +Stage +Cause or outcome +Status or class +ms/);
  assert.match(out, /model_step + - +error +- +50/);
  assert.match(out, /run.failed +model +provider_http +429 +420/);
  assert.ok(out.includes(report.next) && !out.includes('extraContext') && !out.includes('errorKind') && out.includes('Discarded'));
});

test('Claude routine follows every attempt, including JSON egress on a named companion', async () => {
  const { report, calls } = await diagnose(() => ({ success: true, result: result([
    failed({ engine: 'claude_subscription', cause: 'engine_link_busy', kind: 'scheduled',
      flueSubmissionRefs: [earlier, sub], failureClass: 'internal_error' }),
    event(110, { message: JSON.stringify({ event: 'request', component: 'engine_egress', decision: 'forwarded',
      status: 200, ms: 34, flueSubmissionRef: earlier }) }, 'test-engine'),
    event(320, { event: 'chickpea.native_engine.link_exit', flueSubmissionRef: sub, stage: 'take',
      outcome: 'refused', reason: 'busy', elapsedMs: 15 }, 'test-engine'),
    event(330, { event: 'chickpea.native_engine.step_failed', flueSubmissionRef: sub, reason: 'engine_link_busy' }),
  ]) }), ['--companion', 'test-engine']);
  assert.equal(calls[2].parameters.filters[0].value, 'test-engine');
  assert.deepEqual(calls[2].parameters.filters[1].filters.filter((f: any) => f.operation === 'eq').map((f: any) => f.value), [earlier, sub]);
  assert.match(report.summary, /scheduled run failed during the Claude subscription request.*session was already busy/);
  assert.doesNotMatch(report.summary, /notice/);
  assert.match(report.next, /engine-host.ts/);
  assert.deepEqual(report.timeline.map((r: any) => r.worker), ['test-engine', 'test-engine', main, main]);
  assert.equal(report.timeline[0].decision, 'forwarded');
  assert.equal(report.timeline[1].reason, 'busy');
});

test('ChatGPT shows the companion protocol error without replacing the recorded cause or blaming an earlier attempt', async () => {
  const rows = [
    failed({ engine: 'chatgpt_subscription', cause: 'engine_worker_stopped', notice: 'not_posted', flueSubmissionRefs: [earlier, sub] }),
    event(200, { event: 'chickpea.codex.failure', flueSubmissionRef: earlier, errorCode: 'codex_protocol', reason: 'frame' }, companion),
  ];
  assert.doesNotMatch((await diagnose(() => result(rows))).report.summary, /protocol/);
  rows.push(event(300, { event: 'chickpea.codex.failure', flueSubmissionRef: sub,
    errorCode: 'codex_protocol', reason: 'item_id', method: secret }, companion));
  const { report } = await diagnose(() => result(rows));
  assert.match(report.summary, /ChatGPT subscription.*protocol error.*no notice was posted/);
  assert.equal(report.timeline[1].errorCode, 'codex_protocol');
  assert.equal(report.timeline[2].cause, 'engine_worker_stopped');
});

test('a pre-dispatch failure never triggers an unscoped engine lookup', async () => {
  const { report, calls } = await diagnose(() => result([failed({ engine: 'none', stage: 'prepare',
    cause: 'model_connection_missing', flueSubmissionRefs: [secret], notice: 'unknown' })]));
  assert.equal(calls.length, 1);
  assert.match(report.summary, /preparation because nobody had connected.*notice delivery is unknown/);
  assert.match(report.next, /configured connection/);
});

test('an unreadable slice is retried, reported and never prevents reading the following slice', async () => {
  let transient = true;
  const { report, calls, code } = await diagnose(body => {
    if (body.timeframe.from === start) throw new Error(secret);
    if (transient) { transient = false; return { run: { status: 'FAILED' }, errors: [secret] }; }
    return result([event(361 * minute, { event: 'run.deferred', runRef, stage: 'dispatch', reason: 'dispatch_threw' })]);
  }, ['--to', iso(370 * minute)]);
  assert.equal(calls.length, 5);
  assert.equal(code, 2);
  assert.deepEqual(report.gaps, [{ worker: main, key: 'runRef', from: start, to: start + 360 * minute, reason: 'exit_nonzero' }]);
  assert.equal(report.state, 'incomplete');
  assert.equal(report.timeline[0].event, 'run.deferred');
});

test('pages beyond 100 events, deduplicates a repeated edge and marks a stuck cursor', async () => {
  const page = Array.from({ length: 100 }, (_, i) => event(i, { event: 'model_step', flueSubmissionRef: sub, durationMs: i }));
  const read = (body: any) => {
    if (body.parameters.filters[0].value === companion) return result([]);
    if (body.parameters.filters[1].filters[0].key === 'runRef') return result([failed({ cause: 'provider_timeout' })]);
    return result(body.offset ? [page[99], event(100, { event: 'compaction', flueSubmissionRef: sub })] : page);
  };
  const { report, calls } = await diagnose(read);
  assert.equal(report.timeline.length, 102);
  assert.equal(calls[2].offset, '99');
  assert.equal(calls[2].offsetDirection, 'next');
  assert.deepEqual(report.gaps, []);
  const stuck = await diagnose(body => body.offset ? result(page) : read(body));
  assert.equal(stuck.code, 2);
  assert.equal(stuck.report.gaps[0].reason, 'page_limit');
});

test('missing endings distinguish last known activity, absence and retention without inferring success', async () => {
  for (const [source, state] of [
    [null, 'no_worker_logs'], [{ event: 'run.deferred', runRef }, 'running'],
    [{ event: 'routine.persistence', status: 'running', runRef }, 'running'],
    [{ event: 'turn_latency', outcome: 'returned', runRef }, 'no_failure_record'],
  ] as const) {
    const { report } = await diagnose(() => result(source ? [event(100, source)] : []));
    assert.equal(report.state, state);
    assert.equal(report.timeline.length, source ? 1 : 0);
    assert.doesNotMatch(report.summary, /succeed|success/i);
  }
  const old = await diagnose(() => result([]), [], true, start + 8 * 86_400_000);
  assert.equal(old.report.state, 'older_than_logs');
  const storage = await diagnose(() => result([failed({ outcome: 'unconfirmed', cause: 'storage_failed', stage: 'storage', flueSubmissionRefs: [] })]));
  assert.equal(storage.report.state, 'unconfirmed');
  assert.match(storage.report.summary, /unconfirmed outcome/);
});

test('missing cf or credentials prints only dry, scoped fallback commands and never the raw error', async () => {
  for (const error of [{ code: 'ENOENT' }, { stderr: 'Run cf auth login ' + secret }]) {
    const { report, code, calls } = await diagnose(() => { throw error; });
    assert.equal(code, 2);
    assert.equal(calls.length, 1);
    assert.equal(report.queries.length, 3);
    assert.ok(report.queries[0].includes(runRef));
    assert.ok(report.queries[2].includes(companion));
    for (const query of report.queries) assert.match(query, /^cf o11y telemetry query --body '.*"dry":true/);
  }
});

test('invalid input cannot reach cf', async () => {
  for (const args of [['--worker', "bad'name"], ['--to', iso(1441 * minute)], ['--from', 'yesterday'], ['--session', secret]]) {
    const { calls, code } = await diagnose(() => result([]), args);
    assert.equal(code, 1);
    assert.equal(calls.length, 0);
  }
});

test('a sampled result and an invalid timestamp leave explicit gaps alongside usable evidence', async () => {
  const { code, report } = await diagnose(() => ({
    ...result([event(100, { event: 'turn_latency', runRef }), event(NaN, { event: 'run.failed', runRef })]),
    statistics: { abr_level: 2 },
  }));
  assert.equal(code, 2);
  assert.deepEqual(report.gaps.map((gap: any) => gap.reason), ['sampled', 'invalid_timestamp']);
  assert.equal(report.timeline.length, 1);
  assert.equal(report.state, 'incomplete');
});

test('one Worker existence check distinguishes absent runs from an empty Worker window', async () => {
  const { report, calls, out } = await diagnose(body => result(body.limit === 1 ? [event(50, { message: secret })] : []));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].limit, 1);
  assert.equal(calls[1].parameters.filters.length, 1);
  assert.equal(report.state, 'absent');
  assert.match(report.summary, /Worker has logs/);
  assert.doesNotMatch(out, /requestId/);
  const silent = await diagnose(() => result([event(50, {}, 'another-worker')]));
  assert.equal(silent.report.state, 'no_worker_logs');
  assert.match(silent.report.summary, /Worker name and Cloudflare account/);
});

test('Slack request permalink preserves exact microseconds and never leaves the CLI', async () => {
  const permalink = 'https://fixture.slack.com/archives/C123/p1788554224622389';
  const args = ['--slack-url', permalink, '--workspace', 'T_TEST'];
  const ref = opaqueRunRef(opaqueId('run', 'slack:T_TEST:C123:1788554224.622389'));
  const { calls, report, out, err } = await diagnose(() => result([]), args, true, 1788554224622);
  assert.equal(report.runRef, ref);
  assert.equal(calls[0].timeframe.from, 1788554224622 - minute);
  assert.equal(calls[0].timeframe.to - calls[0].timeframe.from, 30 * minute);
  assert.doesNotMatch(out + err + JSON.stringify(calls), /T_TEST|C123|slack\.com/);
  for (const invalid of [args.slice(0, 2), [...args, '--run-id', id], ['--slack-url', secret, '--workspace', 'T_TEST']]) {
    const rejected = await diagnose(() => result([]), invalid);
    assert.equal(rejected.code, 1);
    assert.equal(rejected.calls.length, 0);
  }
});

test('a 24-hour query splits only full pages and counts a boundary once even without an event ID', async () => {
  const boundary = 180 * minute;
  const rows = Array.from({ length: 101 }, (_, i) =>
    ({ timestamp: start + boundary + i - 50, source: { event: 'turn_latency', runRef }, $metadata: { service: main } }));
  const { calls, report, code } = await diagnose(({ timeframe: { from, to } }) =>
    result(rows.filter(row => row.timestamp >= from && row.timestamp <= to).slice(0, 100)), ['--to', iso(1440 * minute)]);
  assert.equal(code, 0);
  assert.equal(calls.length, 6);
  assert.equal(report.timeline.length, 101);
  assert.equal(report.timeline.filter((line: any) => line.time === iso(boundary)).length, 1);
});

test('read problems use closed names, print progress and stop after two consecutive failed slices', async () => {
  for (const [reason, read] of [
    ['timeout', () => { throw { killed: true, stderr: secret }; }],
    ['exit_nonzero', () => { throw { code: 1, stderr: secret }; }],
    ['bad_output', () => { throw new SyntaxError(secret); }],
    ['api_status', () => ({ success: false, errors: [secret] })],
  ] as const) {
    const { calls, report, err, code } = await diagnose(read, ['--to', iso(1440 * minute)]);
    assert.equal(code, 2);
    assert.equal(calls.length, 6);
    assert.ok(err.includes('Reading test-worker runRef') && err.includes(reason));
    assert.deepEqual(report.gaps.map((gap: any) => gap.reason), [reason, reason, 'stopped_after_failures', 'stopped_after_failures']);
  }
});

test('the opening sentence marks a missing companion slice and later activity on the same run', async () => {
  const { out } = await diagnose(body => {
    if (body.parameters.filters[0].value === companion) throw new Error(secret);
    return result([failed({ cause: 'provider_timeout' }), event(800, { event: 'turn_latency', runRef, outcome: 'returned' })]);
  }, [], false);
  assert.match(out.split('\n')[0]!, /later activity.*uncertain.*incomplete logs/);
});

test('ordinary engine traffic and cleanup neither cast doubt on the ending nor fill the table', async () => {
  const line = (at: number, fields: Record<string, unknown>, service = companion) => event(at, { flueSubmissionRef: sub, ...fields }, service);
  const { out } = await diagnose(body => result(body.parameters.filters[0].value === companion ? [
    line(110, { event: 'chickpea.native_engine.link_entry' }),
    line(120, { component: 'engine_egress', event: 'request', decision: 'local', status: 404 }),
    line(130, { component: 'engine_egress', event: 'request', decision: 'forwarded', status: 429 }),
    line(140, { event: 'chickpea.native_engine.link_exit', stage: 'route', outcome: 'returned' }),
    line(150, { event: 'chickpea.native_engine.cli_exit', exitClass: 'zero', stage: 'after_answer' }),
    line(160, { event: 'chickpea.native_engine.cli_exit', exitClass: 'sigkill', stage: 'during_request' }),
    line(170, { event: 'chickpea.claude.failure', errorCode: 'claude_result', reason: 'exited' }),
    line(180, { event: 'chickpea.claude.failure', errorCode: 'claude_connection', reason: 'daemon_unavailable' }),
    line(900, { event: 'chickpea.native_engine.trace' }),
  ] : [failed({ cause: 'result_invalid', stage: 'result' }), line(850, { event: 'chickpea.native_engine.closed' }, main)]), [], false);
  assert.match(out.split('\n')[0]!, /because the Agent ended its run without handing in a usable result/);
  assert.doesNotMatch(out, /uncertain|link_entry|link_exit|native_engine\.trace/);
  assert.match(out, /429/);
  assert.match(out, /5 ordinary engine lines are not shown/);
  assert.match(out, /cli_exit +during_request +- +sigkill/);
  assert.match(out, /claude\.failure +- +exited +claude_result/);
  assert.match(out, /daemon_unavailable +claude_connection/);
});

test('out-of-range facts are discarded, while null and intentionally omitted fields stay quiet', async () => {
  const { report } = await diagnose(() => result([failed({ cause: 'provider_http', errorKind: null, turnRef: null,
    providerHttpStatus: 600, status: 99, elapsedMs: 86_400_001, attempt: 10001, modelSteps: -1, toolCalls: 0.5 }),
    event(10, { event: 'model_step', flueSubmissionRef: sub, durationMs: 1e20, inputTokens: 15, modelToken: secret })]));
  assert.deepEqual(report.droppedFields, ['attempt', 'durationMs', 'elapsedMs', 'modelSteps', 'providerHttpStatus', 'status', 'toolCalls']);
  assert.equal(report.droppedCount, 7);
  assert.doesNotMatch(report.summary, /600/);
});

function capture(t: TestContext) {
  const records: Record<string, unknown>[] = [];
  for (const level of ['warn', 'log', 'info', 'error'] as const) {
    t.mock.method(console, level, (value: Record<string, unknown>) => { records.push(value); });
  }
  return records;
}

test('emitRunFailed joins scheduled and event occurrences both before and after Sessions admission', async t => {
  const occurrence = 'rrun_' + 'a'.repeat(32);
  const canonical = opaqueId('run', 'routine:' + occurrence);
  const records = capture(t);
  for (const [triggerSource, canonicalRunId] of [['event', canonical], ['schedule', undefined]] as const) {
    records.length = 0;
    emitRunFailed({ id: occurrence, canonicalRunId, triggerSource, queuedAt: start, finishedAt: start + 100,
      status: 'skipped', skipReason: 'overlap', toolCallCount: 2 } as RoutineRun,
    () => [], { cause: 'engine_link_busy', stage: 'admission', modelSteps: 1 }, 'capacity');
    const read = () => result([event(100, records[0])]);
    const args = ['--run-id', occurrence];
    const { report, calls } = await diagnose(read, args);
    assert.equal(report.runRef, opaqueRunRef(canonicalRunId ?? occurrence));
    assert.deepEqual(calls[0].parameters.filters[1].filters.filter((f: any) => f.key === 'runRef').map((f: any) => f.value),
      [opaqueRunRef(occurrence), opaqueRunRef(canonical)]);
    assert.equal(report.timeline[0].engineRefusal, 'capacity');
    assert.equal(report.timeline[0].skipReason, 'overlap');
    // An operator alert shows the reference itself.
    const alerted = await diagnose(read, ['--run-id', opaqueRunRef(canonicalRunId ?? occurrence)!]);
    assert.equal(alerted.report.summary, report.summary);
    assert.doesNotMatch(report.summary, /notice/);
    assert.match((await diagnose(read, args, false)).out, /engineRefusal=capacity skipReason=overlap modelSteps=1 toolCalls=2/);
  }
});

test('TurnFailureRecord.end and emitRuntimeLatency preserve the same submission and observed work', async t => {
  const records = capture(t);
  const turn = new TurnFailureRecord({ id: 'fixture', runId: id, attempts: 0, enqueuedAt: Date.now() },
    { earlySubmissionId: 'synthetic submission' });
  turn.work = { modelSteps: 3, toolCalls: 2, toolMs: 13 };
  emitRuntimeLatency('model_step', { flueSubmissionRef: sub, outcome: 'error', durationMs: 41, inputTokens: 100 });
  turn.end({ cause: 'engine_worker_stopped', stage: 'model', ending: { stopReason: 'tool_use', blocks: 'thinking+tool' } }, 'posted');
  const read = () => result(records.map((record, i) => event(i, record)));
  const { report } = await diagnose(read);
  assert.equal(report.timeline[0].durationMs, 41);
  assert.equal(report.timeline[1].flueSubmissionRefs[0], sub);
  assert.equal(report.droppedCount, 0);
  assert.match((await diagnose(read, [], false)).out, /stopReason=tool_use blocks=thinking\+tool modelSteps=3 toolCalls=2/);
});

test('engine writers retain refusal, summary, renewal, shadow, protocol and cleanup evidence', async t => {
  const records = capture(t);
  const submissionId = 'synthetic submission';
  const turnJobId = 'fixture';
  const context = { turnJobId, submissionId, instanceId: 'instance', authority: {
    staged: () => undefined, route: () => undefined, check: async () => 'not_staged' as const,
  } };
  await authorizeEngineStep(context);
  hostedRefusal('permit', 'assignment_route', turnJobId, undefined, submissionId);
  recordSubmission(turnJobId, null, {} as never, {} as never, submissionId);
  renew({} as never, {} as never, {}, () => false, { by: 0, turnJobId, submissionId });
  const plan = { model: 'openai/gpt-6-astra', actorMembershipId: 'fixture-member', conversation: { channelId: 'C_TEST' },
    runtimeModelRoute: { source: 'native_engine', engine: 'codex' } } as RuntimePlanV2;
  await stageAndStart({ state: {} } as Parameters<typeof stageAndStart>[0],
    { turnJobId, instanceId: context.instanceId, submissionId, shadow: { reason: 'static' } } as Parameters<typeof stageAndStart>[1],
    plan, undefined, true, async () => {});
  const engine = openEngineTurn({ ...context, env: undefined, plan,
    host: { release: async () => false, open() { throw new Error('unexpected open'); },
      prepare: async () => ({ ok: false, reason: 'busy' }), takeReport: () => undefined } });
  new SlackHarnessTurn({ turnJobId, submissionId, tools: [], authorize: async () => false,
    open() { throw new Error('unexpected open'); } }).logSummary('history', 'fixed_over');
  recordSteering(turnJobId, ['waiting'], [], [{ id: 'waiting' }], false, undefined, submissionId);
  const envelope = serializeCurrentRequestEnvelope('Test', false, 'U_TEST', '100.000001', { schemaVersion: 2 });
  await assert.rejects(engine.harness.step([
    { role: 'system', timestamp: 0, content: 'Test' },
    { role: 'user', timestamp: 0, content: `<slack_message type="slack.message" turnJobId="${turnJobId}" slackUserId="U_TEST" messageTs="100.000001">\nTest\n${envelope}\n</slack_message>` },
  ], new AbortController().signal), { reason: 'engine_launch_refused' });
  await engine.close();
  appServerTelemetry.failure({ turnRef: secret, launchRef: secret, flueSubmissionRef: sub },
    { name: 'cli', phase: 'codex_protocol', reason: 'frame', outcome: 'error', startMs: 2, endMs: 3 });
  const read = () => result([failed({ cause: 'engine_step_failed', engine: 'chatgpt_subscription' }),
    ...records.map((row, i) => event(i, row, row.event === 'chickpea.codex.failure' ? companion : main))]);
  const { report } = await diagnose(read);
  const field = (event: string) => report.timeline.find((row: any) => row.event === 'chickpea.native_engine.' + event);
  assert.equal(field('launch_refused').refusal, 'route_changed');
  assert.equal(field('early_start').reason, 'deployment');
  assert.equal(field('steering').reason, 'received');
  assert.equal(field('step_refused').refusal, 'not_staged');
  assert.equal(field('hosted_refusal').reason, 'assignment_route');
  assert.equal(field('submission_shadow').mismatch, 'missing_shadow');
  assert.equal(field('renewal').outcome, 'proceeded_on_current');
  assert.equal(field('summary').outcome, 'fixed_over');
  assert.equal(field('closed').outcome, 'release_unconfirmed');
  assert.ok(field('cleanup_unconfirmed'));
  assert.match(report.summary, /protocol error/);
  assert.equal(report.droppedCount, 0);
});

test('the real CLI launches cf on PATH with a dry query, keeping stderr separate from JSON', () => {
  const root = mkdtempSync(join(tmpdir(), 'diagnosis-cf-'));
  try {
    writeFileSync(join(root, 'cf'), `#!/usr/bin/env node
const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2,6), ['o11y', 'telemetry', 'query', '--body']);
const body = JSON.parse(process.argv[6]);
assert.equal(body.dry, true);
assert.equal(body.parameters.filters[1].filters[0].value, '${runRef}');
console.error('${secret}');
console.log(JSON.stringify(${JSON.stringify(result([failed({ cause: 'model_connection_missing', stage: 'prepare', flueSubmissionRefs: [] })]))}));
`, { mode: 0o700 });
    const output = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/diagnose-request.mjs', 'run',
      '--run-id', id, '--worker', main, '--from', iso(0), '--to', iso(minute), '--json'], {
      encoding: 'utf8', env: { ...process.env, PATH: root + ':' + process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(JSON.parse(output).timeline[0].cause, 'model_connection_missing');
    assert.doesNotMatch(output, new RegExp(secret));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('every event carrying a Run or submission reference in Core has a diagnostic projection', () => {
  const discovered = new Set<string>();
  const reference = /\b(runRef|flueSubmissionRefs?|submissionFields|submissionRefFields|linkSubmission)\b/;
  for (const file of globSync('src/**/*.ts')) {
    const text = readFileSync(file, 'utf8');
    if (!reference.test(text)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    function eventName(node: ts.Node) {
      if (ts.isStringLiteral(node)) discovered.add(node.text);
      if (ts.isConditionalExpression(node)) {
        eventName(node.whenTrue);
        eventName(node.whenFalse);
      }
    }
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'emitRuntimeLatency'
        && node.arguments[1] && reference.test(node.arguments[1].getText(source))) eventName(node.arguments[0]!);
      if (ts.isObjectLiteralExpression(node)) {
        const event = node.properties.find(prop => ts.isPropertyAssignment(prop) && prop.name.getText(source) === 'event');
        if (event && ts.isPropertyAssignment(event) && (reference.test(node.getText(source))
          || /\.\.\.(refs|submission|fields)\b/.test(node.getText(source)))) eventName(event.initializer);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  for (const event of ['run.failed', 'model_step', 'chickpea.native_engine.launch_refused',
    'chickpea.native_engine.early_start', 'chickpea.native_engine.link_exit', 'chickpea.codex.failure']) {
    assert.ok(discovered.has(event), event);
  }
  assert.deepEqual([...discovered].filter(event => !knownEvent(event)), []);
});
