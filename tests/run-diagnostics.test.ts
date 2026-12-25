import assert from 'node:assert/strict';
import { test } from 'node:test';
import { opaqueId } from '../src/work/opaque-id.ts';
import { opaqueRunRef } from '../src/observability/runtime-latency.ts';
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
  const code = await runDiagnosticCli(['run', '--run-id', id, '--worker', main, '--from', iso(0), ...options,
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
  }
});

test('API key run uses the Sessions hash, both Workers and a chronological, closed projection', async () => {
  const rows = [
    failed({ cause: 'provider_http', providerHttpStatus: 429, providerErrorCode: 'rate_limit_exceeded',
      engine: 'api_openai', notice: 'posted', extraContext: secret, errorKind: secret, [secret + ' body']: secret }),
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
  assert.ok(report.droppedFields.includes('extraContext'));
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
  assert.match(out, /^The direct message using the OpenAI API failed .*model.*HTTP 429.*notice was posted\./);
  assert.match(out, /Time \(UTC\) +Worker +Event +Stage +Cause or outcome +Status or class +ms/);
  assert.match(out, /model_step + - +error +- +50/);
  assert.match(out, /run.failed +model +provider_http +429 +420/);
  assert.ok(out.includes(report.next) && out.includes('extraContext'));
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
  assert.match(report.summary, /scheduled run using the Claude subscription.*slot already busy.*notice delivery is unknown/);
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
  assert.match(report.summary, /ChatGPT subscription.*Codex protocol error in item_id.*no notice was posted/);
  assert.equal(report.timeline[1].errorCode, 'codex_protocol');
  assert.equal(report.timeline[2].cause, 'engine_worker_stopped');
});

test('a pre-dispatch failure never triggers an unscoped engine lookup', async () => {
  const { report, calls } = await diagnose(() => result([failed({ engine: 'none', stage: 'prepare',
    cause: 'model_connection_missing', flueSubmissionRefs: [secret], notice: 'unknown' })]));
  assert.equal(calls.length, 1);
  assert.match(report.summary, /prepare.*model connection missing.*notice delivery is unknown/);
  assert.match(report.next, /configured connection/);
});

test('an unreadable slice is retried, reported and never prevents reading the following slice', async () => {
  let transient = true;
  const { report, calls, code } = await diagnose(body => {
    if (body.timeframe.from === start) throw new Error(secret);
    if (transient) { transient = false; return { run: { status: 'FAILED' }, errors: [secret] }; }
    return result([event(6 * minute, { event: 'run.deferred', runRef, stage: 'dispatch', reason: 'dispatch_threw' })]);
  }, ['--to', iso(10 * minute)]);
  assert.equal(calls.length, 5);
  assert.equal(code, 2);
  assert.deepEqual(report.gaps, [{ worker: main, key: 'runRef', from: start, to: start + 5 * minute, reason: 'unreadable' }]);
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
    [null, 'absent'], [{ event: 'run.deferred', runRef }, 'running'],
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
  for (const args of [['--worker', "bad'name"], ['--to', iso(31 * minute)], ['--from', 'yesterday'], ['--session', secret]]) {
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
