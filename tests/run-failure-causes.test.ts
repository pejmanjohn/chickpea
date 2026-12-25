import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { inspect } from 'node:util';
import { AgentRunError, type AgentInstanceHandle } from '@flue/runtime';
import type { WebClient } from '@slack/web-api';

import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME } from '../src/agents/names.ts';
import { modelStepFacts } from '../src/slack/agent-failure-diagnostics.ts';
import { prompt } from '../src/observability/prompt.ts';
import { ModelResolutionError } from '../src/config/errors.ts';
import { ModelSelectionReadError, providerSetupRequired, RuntimeModelReadinessError } from '../src/config/installation-model-access.ts';
import { monthlyHoursMarker, SubscriptionPlanLimit, WebAccessUnavailable, SUBSCRIPTION_BUSY_MARKER } from '../src/slack/agent-failure.ts';
import { InstallationNotAdmittedError } from '../src/config/installation-admission.ts';
import { configurePlatformFunding, CreditsExhaustedError, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import type { RunFailureCause, RunStage } from '../src/observability/run-failure.ts';
import { ModelStepMarks, opaqueRunRef } from '../src/observability/runtime-latency.ts';
import { runFailure } from '../src/routines/execution-failure.ts';
import { executeRoutineOccurrence } from '../src/routines/execution.ts';
import { RoutineRuntimeError } from '../src/routines/runtime.ts';
import { SqliteRoutineStore } from '../src/routines/store.ts';
import { opaqueId } from '../src/work/admission.ts';
import { START } from './helpers/agent-recipe-setup.ts';
import { fixture } from './helpers/engine-occurrence.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { saveScheduledRoutine, SCHEDULED_DUE_AT as now } from './helpers/scheduled-occurrence.ts';

const canary = 'private_' + crypto.randomUUID().replaceAll('-', '').slice(0, 20);
const model = 'anthropic/claude-sonnet-4-6';
const submissionId = 'submission_' + canary;

interface Injection {
  stage: RunStage;
  reason?: string;
  detail?: Record<string, unknown>;
}

test('subscription and overload stream failures keep the cause even for a new provider code', () => {
  for (const code of ['usage_limit_reached', 'server_is_overloaded', 'unsupported_parameter', 'private_word']) {
    const record = runFailure(new Error('Error Code ' + code + ': private'), 'model');
    assert.equal(record.cause, 'provider_stream_error');
    assert.equal(record.detail?.providerErrorCode, code === 'private_word' ? undefined : code);
  }
});

const INJECT = {
  provider_http: { stage: 'model', reason: '429 ' + JSON.stringify({ error: {
    message: canary, type: canary, code: 'rate_limit_exceeded',
  } }), detail: { providerHttpStatus: 429, providerErrorCode: 'rate_limit_exceeded' } },
  provider_stream_cut: { stage: 'model', reason: 'terminated', detail: { providerFailureKind: 'stream_terminated' } },
  provider_connection_failed: { stage: 'model', reason: 'fetch failed', detail: { providerFailureKind: 'fetch_failed' } },
  provider_stream_error: { stage: 'model', reason: 'server_error: ' + canary, detail: { providerErrorCode: 'server_error' } },
  provider_timeout: { stage: 'model', reason: 'Request timed out.', detail: { providerFailureKind: 'request_timeout' } },
  context_too_long: { stage: 'model', reason: '400 {"error":{"code":"context_length_exceeded"}}',
    detail: { providerHttpStatus: 400, providerErrorCode: 'context_length_exceeded' } },
  deadline_exceeded: { stage: 'prepare' },
  access_denied: { stage: 'prepare' },
  credential_unavailable: { stage: 'prepare' },
  result_invalid: { stage: 'result' },
  uncertain_write: { stage: 'model' },
  out_of_usage: { stage: 'model' },
  installation_not_admitted: { stage: 'model' },
  keyring_unavailable: { stage: 'model' },
  engine_stopped: { stage: 'model' },
  engine_step_failed: { stage: 'model', reason: 'Slack worker failed.' },
  event_not_kept: { stage: 'admission' },
  admission_failed: { stage: 'admission' },
  schedule_skipped: { stage: 'admission', detail: { skipReason: 'overlap' } },
  delivery_failed: { stage: 'delivery', detail: { slackErrorCode: 'not_in_channel' } },
  unknown: { stage: 'model', detail: { swallowedAt: 'flue_internal_error' } },
} satisfies Record<string, Injection>;

type Injected = keyof typeof INJECT;
const markers = {
  engine_step_failed: 'Slack worker failed.', engine_stopped: 'Slack turn stopped.',
  installation_not_admitted: new InstallationNotAdmittedError().message,
  web_access_unavailable: WebAccessUnavailable.marker, monthly_hours: monthlyHoursMarker(503),
  subscription_busy: SUBSCRIPTION_BUSY_MARKER, engine_plan_limit: SubscriptionPlanLimit.marker,
  context_too_long: '(request_too_large)',
} as const;
const kinds = ['tool_input_validation', 'tool_output_validation', 'submission_timeout',
  'submission_interrupted', 'submission_retry_exhausted'] as const;
// Refusals are exercised through the report exchange in routine-engine-limits.
type Covered = import('../src/observability/engine-failure.ts').EngineStepCause | Injected | keyof typeof markers | typeof kinds[number] | 'model_route_unavailable'
  | 'model_connection_missing' | 'model_connection_unread' | 'model_unsupported'
  | 'cancelled' | 'superseded' | `engine_${import('../src/routines/engine-report.ts').OccurrenceRefusal}`;
type AllCovered<T extends never> = T;
export type MissingCause = AllCovered<Exclude<RunFailureCause, Covered>>;

function capture(t: TestContext) {
  const calls: unknown[][] = [];
  for (const level of ['info', 'error', 'warn', 'log', 'debug'] as const) {
    t.mock.method(console, level, (...args: unknown[]) => {
      const [record] = args;
      if (record && typeof record === 'object') calls.push([{ ...record, level }, ...args.slice(1)]);
      else calls.push(args);
    });
  }
  return (event: string) => {
    assert.ok(!inspect(calls, { depth: null, maxStringLength: null }).includes(canary), 'private input in console');
    return (calls.flat() as Record<string, unknown>[]).filter(row => row?.event === event);
  };
}

async function occurrence(t: TestContext, cause: Injected) {
  if (cause === 'engine_step_failed' || cause === 'engine_stopped') {
    const { subject, routines, payer, agent, control, stores, state } = await fixture(t);
    if (cause === 'engine_stopped') {
      control('pause');
      stores.routines.transitionRun({
        occurrenceId: subject.occurrenceId, from: ['running'], to: 'skipped', at: START + 10,
      }, state().firstJobId);
    }
    return { store: routines, occurrenceId: subject.occurrenceId, attempt: 1, engine: { subject, payer, agent } };
  }
  const store = new SqliteRoutineStore(':memory:', () => now);
  t.after(() => store.close());
  const event = cause === 'event_not_kept';
  const routine = await saveScheduledRoutine(store, { taskText: canary, event, provenance: null });
  const create = () => store.createOccurrence({
    runId: 'rrun_test', routineId: routine.id, routineVersion: 1, idempotencyKey: 'create:run',
    triggerSource: event ? 'event' : 'schedule', scheduledFor: now, queuedAt: now, deadlineAt: now + 60_000,
    ...(cause === 'schedule_skipped' ? { skipReason: 'overlap' } : {}),
  });
  const run = await create();
  if (cause === 'schedule_skipped') return { store, occurrenceId: (await create()).id, attempt: 0 };
  const { attempt } = await store.startAdmissionAttempt({
    occurrenceId: run.id, owner: 'test', invokeStartedAt: now, leaseUntil: now + 30_000,
  });
  return { store, occurrenceId: run.id, attempt };
}

function observeStep(reason: string, submissionId: string, name = canary) {
  const steps = new ModelStepMarks();
  const base = { turnId: 'step', submissionId, purpose: 'agent' };
  const input = { systemPrompt: canary, tools: [{ name: 'slack_read' }], messages: [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'call', name, arguments: { key: canary } }] },
    { role: 'toolResult', toolCallId: 'call', toolName: name, content: [{ type: 'text', text: canary }] },
  ] };
  steps.observe({ ...base, type: 'turn_request', request: { input } } as never, undefined, modelStepFacts, true);
  steps.observe({ ...base, type: 'turn', isError: true, durationMs: 12,
    request: { providerId: 'anthropic', requestedModel: 'claude-sonnet-4-6' },
    response: { finishReason: 'error', error: { message: reason } },
  } as never, undefined, modelStepFacts, true);
  steps.observe({ type: 'compaction', submissionId, isError: false, durationMs: 5 } as never);
}

function execute(input: Awaited<ReturnType<typeof occurrence>>, cause: Injected,
  read?: AgentInstanceHandle['read'], options: { prepare?: Error; revoke?: boolean; dispatch?: Error; late?: boolean } = {}) {
  let accesses = 0;
  const { engine } = input;
  const client = { chat: { async postMessage() {
    if (cause === 'delivery_failed') throw { data: { ok: false, error: 'not_in_channel' } };
    return { ok: true, channel: 'C_TEST', ts: '1795000200.000100' };
  } } } as unknown as WebClient;
  return executeRoutineOccurrence({ ...input, env: {} }, {
    now: () => engine ? START + 5 : now + (cause === 'deadline_exceeded' || options.late ? 60_001 : 10),
    usageRecordingEnabled: false, codingWorkspaceConfigured: async () => false, resolveCredential: async () => null,
    resolveAccess: async (_, routine) => {
      if (options.prepare) throw options.prepare;
      if (options.revoke && accesses++ > 0) throw new RoutineRuntimeError('access_denied', 'Unavailable.');
      if (cause === 'access_denied' || cause === 'credential_unavailable') throw new RoutineRuntimeError(cause, 'Unavailable.');
      const agent = engine?.agent ?? { id: 'agent_test', kind: 'user' as const, revision: 1, name: 'Test', instructions: 'Read.',
        enabled: true, model, skills: [], mcpServers: [], apiConnections: [], repositories: [] };
      return { ...(engine ? { actorMembershipId: engine.payer, authorityReceiptId: 'receipt' } : {}),
        accessHash: 'a'.repeat(64), botToken: 'fixture', botUserId: 'UBOT', client,
        config: { workspaceId: routine.workspaceId, channelId: routine.channelId, agentId: agent.id, agent,
          model, provider: 'anthropic', instructions: 'Read.', modelAttribution: { source: 'pinned', providerId: 'anthropic' } } };
    },
    resolveModel: async () => ({ model }),
    prepareMemoryLease: async () => async () => true,
    preparePrompt: async (run, routine) => ({
      prompt: canary, memoryEpoch: 1, validateMemoryLease: async () => true, confirmMemory: async () => {},
      turn: { workspaceId: routine.workspaceId, channelId: routine.channelId, eventId: run.id, text: canary,
        userId: routine.creatorUserId, messageTs: '1785100000.000100', threadTs: '1785100000.000100',
        source: 'app_mention', contextMode: 'channel_history' },
    }),
    handle: { id: 'routineagent_test', async abort() {},
      async dispatch() {
        if (options.dispatch) throw options.dispatch;
        return { submissionId, acceptedAt: new Date(now).toISOString(), uid: 'uid_test' };
      },
      read: read ?? (async (receipt, options) => {
        const submissionId = typeof receipt === 'string' ? receipt : receipt.submissionId;
        if (cause === 'result_invalid' || cause === 'delivery_failed') return { submissionId, uid: 'uid_test', text: '',
          data: { routineResult: cause === 'result_invalid' ? [] : [{ outcome: 'succeeded', message: canary }] } };
        if (cause === 'installation_not_admitted') throw new InstallationNotAdmittedError();
        if (cause === 'keyring_unavailable') throw Object.assign(new Error(), { code: 'keyring_unavailable' });
        if (cause === 'out_of_usage') throw new CreditsExhaustedError();
        if (cause === 'uncertain_write') options?.onEvent?.({ type: 'tool-input', toolName: 'write',
          toolCallId: 'call', messageId: 'm', input: { key: canary } } as never);
        const { reason } = INJECT[cause] as Injection;
        if (reason) {
          options?.onEvent?.({ type: 'message-started', submissionId, messageId: 'message', turnId: 'step' } as never);
          observeStep(reason, submissionId);
        }
        throw new AgentRunError({ outcome: 'failed', submissionId, cause: reason
          ? { type: 'operation_failed', message: 'Agent turn failed: ' + reason, meta: { reason } }
          : { type: 'internal_error', message: canary } });
      }),
    },
  });
}

for (const cause of Object.keys(INJECT) as Injected[]) test('run.failed records ' + cause + ' once', async t => {
  const logs = capture(t);
  const { stage, detail, reason }: Injection = INJECT[cause];
  if (cause === 'out_of_usage') {
    configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
      admit: async () => assert.fail(), charge: async () => assert.fail() });
    t.after(() => resetPlatformFundingForTests());
  }
  const input = await occurrence(t, cause);
  const { occurrenceId, store, attempt } = input;
  const ref = opaqueId('fluesubmission', input.engine?.subject.submissionId ?? submissionId);
  if (cause === 'admission_failed') {
    await store.resolveAdmission({ occurrenceId, attempt, outcome: 'unknown', at: now + 1, safeError: 'Unavailable.' });
  } else if (cause !== 'schedule_skipped' && cause !== 'engine_stopped') {
    assert.equal(await execute(input, cause), 'completed');
    assert.equal(await execute(input, cause), 'superseded');
  }
  const run = (await store.getRun(occurrenceId))!;
  assert.ok(run.status === 'failed' || run.status === 'skipped', run.status);
  await store.transitionRun({ occurrenceId, from: ['running'], to: run.status, at: now + 10 });
  const lines = logs('run.failed');
  assert.equal(lines.length, 1);
  const line = lines[0]!;
  assert.deepEqual([line.cause, line.stage, line.kind, line.outcome, line.failureClass],
    [cause, stage, cause === 'event_not_kept' ? 'event' : 'scheduled', run.status, run.failureClass]);
  assert.equal(line.level, run.status === 'skipped' ? 'warn' : 'error');
  assert.equal(line.runRef, opaqueRunRef(run.canonicalRunId ?? run.id));
  const incidents = await store.listUnreportedOperatorIncidents();
  if (['deadline_exceeded', 'uncertain_write'].includes(cause)) {
    assert.deepEqual(incidents.map(i => [i.kind, i.incidentKey]),
      [[cause === 'uncertain_write' ? 'uncertain_external_effect' : 'delivery_failed_after_recovery', 'occ:' + run.id]]);
  } else if (['context_too_long', 'access_denied', 'credential_unavailable', 'out_of_usage', 'installation_not_admitted',
    'schedule_skipped', 'engine_stopped', 'delivery_failed'].includes(cause)) {
    assert.deepEqual(incidents, []);
  } else {
    assert.deepEqual(incidents.map(i => [i.kind, i.resultStatus, i.failedStage, i.occurrenceId, i.attemptCount, i.revision]),
      [['run_failed', cause, stage, line.runRef, 1, 1]]);
    assert.ok(!JSON.stringify(incidents).includes(canary));
  }
  assert.equal(line.engine, input.engine ? 'claude_subscription' : run.flueAgentEnvelope ? 'api_anthropic' : 'none');
  assert.equal('swallowedAt' in line, cause === 'unknown');
  assert.ok(!JSON.stringify(run).includes('"diagnostic"'));
  assert.equal(line.elapsedMs, run.finishedAt! - (run.startedAt ?? run.queuedAt));
  for (const [key, value] of Object.entries(detail ?? {})) assert.equal(line[key], value);
  if (run.flueAgentEnvelope) {
    assert.deepEqual(line.flueSubmissionRefs, [ref]);
    if (cause === 'engine_stopped') return;
    const persistence = logs('routine.persistence');
    assert.equal(persistence[0]?.flueSubmissionRef, ref);
    assert.deepEqual(persistence.map(p => [p.runRef, p.status]), [[line.runRef, run.status]]);
  }
  if (reason) {
    assert.equal(run.failureClass, 'tool_failed');
    assert.equal(line.modelSteps, 1);
    const steps = logs('model_step');
    assert.deepEqual(steps.map(s => s.flueSubmissionRef), [ref]);
    for (const [key, value] of Object.entries(detail ?? {})) assert.equal(steps[0]![key], value);
    assert.deepEqual(logs('compaction').map(s => s.flueSubmissionRef), [ref]);
  }
});

test('a recovered failed settlement logs only at the winning transition', async t => {
  const logs = capture(t);
  const { stores, subject, settle } = await fixture(t);
  settle();
  assert.equal(logs('run.failed').length, 0);
  const input = { occurrenceId: subject.occurrenceId, from: ['running'], to: 'failed',
    at: stores.routines.now(), failureClass: 'tool_failed' } as const;
  stores.routines.transitionRun(input);
  stores.routines.transitionRun(input);
  assert.deepEqual(logs('run.failed').map(r => [r.engine, r.cause, r.stage, r.swallowedAt, r.flueSubmissionRefs]),
    [['claude_subscription', 'unknown', 'model', 'saved_settlement', [opaqueId('fluesubmission', subject.submissionId)]]]);
});

test('a local interruption waits for a retry and a broken log sink cannot fail the run', async t => {
  const input = await occurrence(t, 'unknown');
  const writes: unknown[] = [];
  t.mock.method(console, 'error', (line: Record<string, unknown>) => {
    if (line.event === 'run.failed') writes.push(line);
    throw new Error('sink unavailable');
  });
  assert.equal(await execute(input, 'unknown', async () => { throw new DOMException('', 'AbortError'); }), 'resumable');
  assert.equal(writes.length, 0);
  assert.equal(await execute(input, 'unknown'), 'completed');
  assert.equal(writes.length, 1);
  assert.deepEqual((await input.store.listUnreportedOperatorIncidents()).map(i => i.kind), ['run_failed']);
  assert.equal((await input.store.getRun(input.occurrenceId))?.status, 'failed');
});

test('a routine prompt reports the original throw without checking for a Slack stop or logging text', async t => {
  const { agentFailureDiagnosticsInterceptor } = await import('../src/slack/agent-failure-diagnostics.ts');
  const logs = capture(t);
  const error = new TypeError(canary);
  await assert.rejects(() => agentFailureDiagnosticsInterceptor(
    { type: 'agent', operationId: 'op', operationKind: 'prompt' },
    { agentName: CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME, submissionId },
    async () => { throw error; },
  ), actual => actual === error);
  assert.deepEqual(logs('agent.execution_failed').map(r => [r.flueSubmissionRef, (r.causes as { kind: string }[])[0]?.kind]),
    [[opaqueId('fluesubmission', submissionId), 'TypeError']]);
});

test('an event model failure joins its saved ending, and a successful schedule stays quiet', async t => {
  const { tryScheduledOccurrence, SCHEDULED_OCCURRENCE } = await import('./helpers/scheduled-occurrence.ts');
  const logs = capture(t);
  for (const event of [true, false]) {
    const store = new SqliteRoutineStore(':memory:', () => now);
    t.after(() => store.close());
    await saveScheduledRoutine(store, { taskText: canary, event, provenance: null });
    await tryScheduledOccurrence(store, { eventBody: JSON.stringify({ title: canary }), readPlan() {
      if (event) throw new AgentRunError({ outcome: 'failed', submissionId: 'submission_scheduled',
        cause: { type: 'operation_failed', message: canary, meta: { reason: '503 ' + canary } } });
      return '';
    } });
    assert.equal((await store.getRun(SCHEDULED_OCCURRENCE))?.status, event ? 'failed' : 'no_op');
  }
  assert.deepEqual(logs('run.failed').map(r => [r.kind, r.cause, r.flueSubmissionRefs]),
    [['event', 'provider_http', [opaqueId('fluesubmission', 'submission_scheduled')]]]);
  assert.deepEqual(logs('routine.persistence').map(r => r.status), ['failed', 'no_op']);
});

test('a malformed diagnostic cannot smuggle a field or produce an unknown cause without a boundary', async t => {
  const logs = capture(t);
  const { store, occurrenceId } = await occurrence(t, 'unknown');
  await store.transitionRun({ occurrenceId, from: ['admitting'], to: 'failed', at: now + 1, failureClass: 'tool_failed',
    diagnostic: { cause: 'unknown', stage: 'model', errorKind: canary, detail: { providerErrorType: canary } } as never });
  assert.deepEqual(logs('run.failed').map(r => [r.cause, r.swallowedAt]), [['unknown', 'saved_settlement']]);
});

for (const [cause, marker] of Object.entries(markers)) test('engine suffix survives Flue: ' + cause, async t => {
  const logs = capture(t);
  await execute(await occurrence(t, 'unknown'), 'unknown', async () => {
    throw new AgentRunError({ outcome: 'failed', submissionId, cause: {
      type: 'operation_failed', message: canary + ': ' + marker, meta: { reason: canary },
    } });
  });
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.stage]), [[cause, 'model']]);
});

for (const type of kinds) test('Flue settlement identifies ' + type, async t => {
  const logs = capture(t);
  await execute(await occurrence(t, 'unknown'), 'unknown', async () => {
    throw new AgentRunError({ outcome: 'failed', submissionId, cause: { type, message: canary } as never });
  });
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.stage, l.errorKind]),
    [[type, type.startsWith('tool_') ? 'tool' : 'model', type]]);
});

for (const [reason, cause, reset, boundary] of [
  ['Network connection lost.', 'provider_stream_cut', 'connection_lost', undefined],
  ['Durable Object reset because its code was updated. ' + canary, 'unknown', 'code_updated', 'durable_object_reset'],
] as const) test('Flue meta.reason preserves reset alongside ' + cause, async t => {
  const logs = capture(t);
  await execute(await occurrence(t, 'unknown'), 'unknown', async () => {
    throw new AgentRunError({ outcome: 'failed', submissionId, cause: {
      type: 'operation_failed', message: canary, meta: { reason },
    } });
  });
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.platformReset, l.swallowedAt]), [[cause, reset, boundary]]);
});

test('a reset in the message survives a more specific engine cause', async t => {
  const logs = capture(t);
  await execute(await occurrence(t, 'unknown'), 'unknown', async () => {
    throw new Error('Network connection lost.', { cause: new Error(canary + SUBSCRIPTION_BUSY_MARKER) });
  });
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.platformReset]), [['subscription_busy', 'connection_lost']]);
});

test('preparation keeps a route refusal and marks where an unexplained error was lost', async t => {
  const logs = capture(t);
  for (const prepare of [providerSetupRequired('anthropic', true), new TypeError(canary)]) {
    await execute(await occurrence(t, 'unknown'), 'unknown', undefined, { prepare });
  }
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.stage, l.swallowedAt]), [
    ['model_route_unavailable', 'prepare', undefined], ['unknown', 'prepare', 'routine_prepare'],
  ]);
});

test('a job with no usable model connection names it in the log and to the reader', async t => {
  const logs = capture(t);
  const setup = 'The model provider needs setup before this routine can run.';
  const other = "The Agent's model is not available. Choose another model for the Agent.";
  const repair = { providerId: 'anthropic', path: canary };
  const cases = [
    [providerSetupRequired('openrouter'), 'model_connection_missing', setup],
    [new RuntimeModelReadinessError('unsupported', 'anthropic', canary), 'model_unsupported', other],
    [new ModelResolutionError(canary, { ...repair, status: 'unsupported' }), 'model_unsupported', other],
    [new ModelResolutionError(canary, { ...repair, status: 'provider_setup_required' }), 'model_connection_missing', setup],
    [new RuntimeModelReadinessError('provider_setup_required', 'openrouter', canary, true), 'model_connection_unread',
      'The model provider could not be reached before this routine ran.'],
  ] as const;
  for (const [prepare, cause, text] of cases) {
    const input = await occurrence(t, 'unknown');
    await execute(input, 'unknown', undefined, { prepare });
    const line = logs('run.failed').at(-1);
    assert.deepEqual([line?.cause, line?.stage, line?.swallowedAt], [cause, 'prepare', undefined]);
    assert.equal((await input.store.getRun(input.occurrenceId))?.publicError, text);
  }
});

test('a job that waited on an unreadable connection until its deadline names the connection', async t => {
  const logs = capture(t);
  const input = await occurrence(t, 'unknown');
  const prepare = new ModelSelectionReadError('anthropic');
  assert.equal(await execute(input, 'unknown', undefined, { prepare }), 'resumable');
  assert.deepEqual(logs('run.failed'), []);
  assert.equal(await execute(input, 'unknown', undefined, { prepare, late: true }), 'completed');
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.stage]), [['model_connection_unread', 'prepare']]);
});

test('access revoked after the reply ends at delivery authorization', async t => {
  const logs = capture(t);
  await execute(await occurrence(t, 'delivery_failed'), 'delivery_failed', undefined, { revoke: true });
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.stage]), [['access_denied', 'authorization']]);
});

test('a valid RPC cause never opens the other fields to arbitrary values', async t => {
  const logs = capture(t);
  const { stores, subject } = await fixture(t);
  stores.routines.execute({ kind: 'transition_run', input: { occurrenceId: subject.occurrenceId,
    from: ['running'], to: 'failed', at: START + 5, failureClass: 'tool_failed',
    diagnostic: { cause: 'provider_http', stage: 'dispatch', swallowedAt: canary,
      errorKind: canary, platformReset: canary, engineRefusal: canary, slackErrorCode: canary + '!',
      modelSteps: canary, extra: canary, detail: { providerFailureKind: canary, providerHttpStatus: canary,
        providerErrorType: canary, providerErrorCode: canary, extra: canary } } as never,
  } }, 1);
  const [line] = logs('run.failed');
  assert.deepEqual([line?.cause, line?.stage], ['provider_http', 'dispatch']);
});

test('RPC status and counts stay integral and bounded', async t => {
  const logs = capture(t);
  for (const value of [-1, 99, 100, 429.5, 599, 600, Number.MAX_SAFE_INTEGER]) {
    const { store, occurrenceId } = await occurrence(t, 'unknown');
    await store.transitionRun({ occurrenceId, from: ['admitting'], to: 'failed', at: now + 1, failureClass: 'tool_failed',
      toolCallCount: Number.isInteger(value) && value >= 0 ? value : 0,
      diagnostic: { cause: 'provider_http', stage: 'model', modelSteps: value, detail: { providerHttpStatus: value } } });
    const line = logs('run.failed').at(-1)!;
    assert.equal(line.providerHttpStatus, value === 100 || value === 599 ? value : undefined);
    assert.equal(line.modelSteps, Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : undefined);
    assert.ok(line.toolCalls === undefined || Number(line.toolCalls) <= 1_000_000);
  }
});

test('a deferred admission stays quiet and a thrown dispatch names its retry', async t => {
  const logs = capture(t);
  const input = await occurrence(t, 'unknown');
  await input.store.resolveAdmission({ occurrenceId: input.occurrenceId, attempt: 1, outcome: 'absent', at: now + 1 });
  assert.deepEqual(logs('run.deferred'), []);
  const pending = await occurrence(t, 'unknown');
  assert.equal(await execute(pending, 'unknown', undefined, { dispatch: new TypeError(canary) }), 'resumable');
  assert.deepEqual(logs('run.failed'), []);
  assert.deepEqual(logs('run.deferred').map(l => [l.stage, l.reason, l.errorKind, l.level]),
    [['dispatch', 'dispatch_threw', 'TypeError', 'warn']]);
});

test('a rolled back ending reports only the storage error and lets the original error escape', async t => {
  const logs = capture(t);
  const { db, stores, subject } = await fixture(t);
  const transaction = db.transaction.bind(db);
  const failure = new Error(canary);
  const mock = t.mock.method(db, 'transaction', (write: () => unknown) => transaction(() => { write(); throw failure; }));
  const input = { occurrenceId: subject.occurrenceId, from: ['running'], to: 'failed',
    at: START + 10, failureClass: 'tool_failed' } as const;
  assert.throws(() => stores.routines.transitionRun(input), error => error === failure);
  mock.mock.restore();
  assert.equal(stores.routines.getRun(subject.occurrenceId)?.status, 'running');
  assert.deepEqual(logs('run.failed').map(l => [l.stage, l.cause, l.outcome]), [['storage', 'storage_failed', 'unconfirmed']]);
  stores.routines.transitionRun(input);
  assert.deepEqual(logs('run.failed').map(l => l.stage), ['storage', 'model']);
});

test('cancelled and superseded runs emit only when the status is saved', async t => {
  const logs = capture(t);
  for (const to of ['cancelled', 'superseded'] as const) {
    const { store, occurrenceId } = await occurrence(t, 'unknown');
    for (let i = 0; i < 2; i++) await store.transitionRun({ occurrenceId, from: ['admitting'], to, at: now + 1 });
  }
  assert.deepEqual(logs('run.failed').map(l => [l.outcome, l.cause, l.stage, l.level]),
    [['cancelled', 'cancelled', 'admission', 'warn'], ['superseded', 'superseded', 'admission', 'warn']]);
});

test('routine steps keep only a requested tool and preserve the original stopped error outcome', t => {
  const logs = capture(t);
  prompt.run({ stopped: true, check: async () => true, pending: [] }, () => observeStep('terminated', submissionId, 'slack_read'));
  observeStep('terminated', submissionId);
  assert.deepEqual(logs('model_step').map(l => [l.largestToolResultTool, l.outcome]),
    [['slack_read', 'error'], [undefined, 'error']]);
});

test('recovery uses the last checkpoint for the stage even on deadline failure', async t => {
  const logs = capture(t);
  for (const checkpoint of ['dispatch', 'model', 'delivery']) {
    const { db, stores, subject } = await fixture(t, checkpoint !== 'dispatch');
    const { occurrenceId } = subject;
    if (checkpoint === 'delivery') db.run(
      "UPDATE routine_runs SET engine_run_json = json_set(engine_run_json, '$.refusal', json(?)) WHERE id = ?",
      JSON.stringify({ v: 1, kind: 'plan_limit' }), occurrenceId);
    if (checkpoint === 'delivery') stores.routines.recordAgentSettlement({ occurrenceId, settlement: {
      schemaVersion: 1, outcome: 'completed', settledAt: START + 2,
      result: { message: 'Done.', status: 'succeeded', toolCallCount: 0, changeKeyHash: null, suppressedAsNoOp: false,
        usage: { requestedModel: model, returnedModel: null, inputTokens: null, outputTokens: null, cacheReadTokens: null,
          cacheWriteTokens: null, totalTokens: null, completeness: 'not_reported' } },
    } });
    stores.routines.transitionRun({ occurrenceId, from: ['running'], to: 'failed', at: START + 3, failureClass: 'deadline_exceeded' });
  }
  assert.deepEqual(logs('run.failed').map(l => [l.stage, l.cause, l.engineRefusal]), [
    ['dispatch', 'deadline_exceeded', undefined], ['model', 'deadline_exceeded', undefined],
    ['delivery', 'deadline_exceeded', undefined],
  ]);
});

test('a pause cancels queued work and supersedes a later attempt to begin admitted work', async t => {
  const logs = capture(t);
  for (const admitted of [false, true]) {
    const { store, occurrenceId } = await occurrence(t, 'unknown');
    const { routineId } = (await store.getRun(occurrenceId))!;
    if (!admitted) await store.resolveAdmission({ occurrenceId, attempt: 1, outcome: 'absent', at: now + 1 });
    await store.control({ action: 'pause', routineId, actorId: 'user_test', actorClass: 'operator', expectedVersion: 1,
      idempotencyKey: 'pause' });
    if (admitted) assert.equal(await store.beginOccurrence({ occurrenceId, flueRunId: 'flue_test', startedAt: now + 3 }), 'superseded');
  }
  assert.deepEqual(logs('run.failed').map(l => l.cause), ['cancelled', 'superseded']);
});

test('a settlement write failure names storage even before the terminal transition', async t => {
  const logs = capture(t);
  const { db, settle } = await fixture(t);
  const failure = new Error('Durable Object reset because its code was updated. ' + canary);
  t.mock.method(db, 'transaction', () => { throw failure; });
  assert.throws(settle, error => error === failure);
  assert.deepEqual(logs('run.failed').map(l => [l.stage, l.cause, l.platformReset]), [['storage', 'storage_failed', 'code_updated']]);
});

test('an unfamiliar Slack token reaches the ending from a valid diagnostic', async t => {
  const logs = capture(t);
  const { store, occurrenceId } = await occurrence(t, 'unknown');
  await store.transitionRun({ occurrenceId, from: ['admitting'], to: 'failed', at: now + 1, failureClass: 'delivery_unknown',
    diagnostic: { cause: 'delivery_failed', stage: 'delivery', slackErrorCode: 'new_slack_code2' } });
  assert.deepEqual(logs('run.failed').map(l => l.slackErrorCode), ['new_slack_code2']);
});

test('RPC discards a diagnostic with an unrecognized cause or stage', async t => {
  const logs = capture(t);
  for (const [cause, stage] of [[canary, 'model'], ['provider_http', canary], [canary, canary]]) {
    const { stores, subject } = await fixture(t);
    stores.routines.execute({ kind: 'transition_run', input: { occurrenceId: subject.occurrenceId,
      from: ['running'], to: 'failed', at: START + 5, failureClass: 'tool_failed',
      diagnostic: { cause, stage } as never,
    } }, 1);
    const incidents = await stores.routines.listUnreportedOperatorIncidents();
    assert.deepEqual(incidents.map(i => [i.resultStatus, i.failedStage]), [['unknown', 'model']]);
    assert.ok(!JSON.stringify(incidents).includes(canary));
  }
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.stage, l.swallowedAt]),
    Array(3).fill(['unknown', 'model', 'saved_settlement']));
});

test('an engine stop takes precedence over its confirmed refusal', async t => {
  const logs = capture(t);
  const { stores, subject } = await fixture(t);
  stores.routines.transitionRun({ occurrenceId: subject.occurrenceId, from: ['running'], to: 'failed',
    at: START + 5, failureClass: 'tool_failed', diagnostic: { cause: 'engine_stopped', stage: 'model', engineRefusal: 'plan_limit' } });
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.engineRefusal]), [['engine_stopped', 'plan_limit']]);
});

test('an unreadable admission list does not hide a committed ending', async t => {
  const logs = capture(t);
  const { stores, subject } = await fixture(t);
  t.mock.method(stores.routines, 'listAdmissions', () => { throw new Error(canary); });
  stores.routines.transitionRun({ occurrenceId: subject.occurrenceId, from: ['running'], to: 'failed',
    at: START + 5, failureClass: 'deadline_exceeded' });
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.flueSubmissionRefs]), [['deadline_exceeded', []]]);
});

test('a pause during dispatch preparation logs the superseded occurrence once', async t => {
  const logs = capture(t);
  const { store, occurrenceId, attempt } = await occurrence(t, 'unknown');
  const { routineId } = (await store.getRun(occurrenceId))!;
  const { attemptId } = (await store.listAdmissions(occurrenceId))[0]!;
  await store.control({ action: 'pause', routineId, actorId: 'user_test', actorClass: 'operator', expectedVersion: 1,
    idempotencyKey: 'pause' });
  for (let i = 0; i < 2; i++) assert.equal(await store.prepareAgentDispatch({
    occurrenceId, attempt, startedAt: now + 1, resolvedAccessHash: 'a'.repeat(64), resolvedAgentId: 'agent_test',
    resolvedAuthorityReceiptId: 'receipt_test', resolvedRunsAsMembershipId: 'membership_test',
    model, traceId: 'trace_test', envelope: { schemaVersion: 1, attemptId, instanceId: 'routineagent_test',
      idempotencyKey: attemptId, message: 'Read.', initialData: { runtimePlan: 'frozen' } },
  }), 'superseded');
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.outcome]), [['superseded', 'superseded']]);
});

for (const missing of ['occurrence', 'admission']) test('a missing ' + missing + ' loses the race without a storage error', async t => {
  const logs = capture(t);
  const { store, occurrenceId } = await occurrence(t, 'unknown');
  const result = missing === 'occurrence'
    ? store.transitionRun({ occurrenceId: 'rrun_gone', from: ['running'], to: 'failed', at: now + 1, failureClass: 'tool_failed' })
    : store.resolveAdmission({ occurrenceId, attempt: 2, outcome: 'unknown', at: now + 1 });
  await assert.rejects(result, { name: 'RoutineStateError', code: 'routine_not_found' });
  assert.deepEqual(logs('run.failed'), []);
});

test('unknown non-model failures identify the routine boundary without assuming a reset', () => {
  for (const stage of ['dispatch', 'result', 'authorization'] as const) {
    assert.equal(runFailure(new Error(canary), stage).swallowedAt, 'routine_execution');
  }
});

test('a connection lost in preparation does not imply a Durable Object reset', async t => {
  const logs = capture(t);
  await execute(await occurrence(t, 'unknown'), 'unknown', undefined, { prepare: new Error('Network connection lost.') });
  assert.deepEqual(logs('run.failed').map(l => [l.stage, l.platformReset, l.swallowedAt]),
    [['prepare', 'connection_lost', 'routine_prepare']]);
});

test('the scheduled ending carries only the closed engine cause, stop and blocks', async t => {
  const logs = capture(t);
  await execute(await occurrence(t, 'engine_step_failed'), 'engine_step_failed', async () => {
    throw new AgentRunError({ outcome: 'failed', submissionId, cause: { type: 'operation_failed', message: canary,
      meta: { reason: 'Engine reply (tool_use/text+unknown_tool). Slack worker failed (engine_sequence).' } } });
  });
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.stopReason, l.blocks, l.failureClass]),
    [['engine_sequence', 'tool_use', 'text+unknown_tool', 'tool_failed']]);
  const { store, occurrenceId } = await occurrence(t, 'unknown');
  await store.transitionRun({ occurrenceId, from: ['admitting'], to: 'failed', at: now + 1, failureClass: 'tool_failed',
    diagnostic: { cause: 'engine_sequence', stage: 'model', ending: { stopReason: canary, blocks: canary } } as never });
  assert.equal(logs('run.failed').length, 2);
  for (const word of [canary, 'constructor', 'engine_sequence503']) {
    assert.equal(runFailure(new Error('Slack worker failed (' + word + ').'), 'model', 'native_engine').cause, 'unknown');
  }
});

const stepFailure = 'Engine reply (tool_use/text). Slack worker failed (engine_sequence).';
for (const cause of ['engine_stopped', 'monthly_hours', 'engine_step_failed'] as const) {
  test('an outer ' + cause + ' and an inner step keep the most specific ending', () => {
    const error = { message: markers[cause], cause: { message: stepFailure } };
    const failure = runFailure(error, 'model', 'native_engine');
    assert.equal(failure.cause, cause === 'engine_step_failed' ? 'engine_sequence' : cause);
    if (cause !== 'engine_step_failed') {
      assert.equal(failure.ending, undefined);
      assert.equal(runFailure({ ...error, meta: { reason: markers.engine_step_failed } }, 'model', 'native_engine').cause, cause);
    } else {
      assert.deepEqual(failure.ending, { stopReason: 'tool_use', blocks: 'text' });
    }
  });
}

test('a step marker must end the error and come from a subscription engine', async t => {
  const logs = capture(t);
  await execute(await occurrence(t, 'unknown'), 'unknown', async () => {
    throw new AgentRunError({ outcome: 'failed', submissionId, cause: { type: 'operation_failed', message: stepFailure } });
  });
  assert.deepEqual(logs('run.failed').map(l => [l.cause, l.blocks]), [['unknown', undefined]]);
  for (const suffix of [' extra', '\n', '.']) {
    assert.equal(runFailure(new Error(stepFailure + suffix), 'model', 'native_engine').cause, 'unknown');
  }
});

for (const cause of ['claude_status', 'codex_connection', 'engine_container_gone']) {
  test('a scheduled subscription logs ' + cause + ' with the matching submission', async t => {
    const logs = capture(t);
    const subject = await occurrence(t, 'engine_step_failed');
    await execute(subject, 'engine_step_failed', async () => {
      throw new AgentRunError({ outcome: 'failed', submissionId, cause: { type: 'operation_failed', message: canary,
        meta: { reason: 'Slack worker failed (' + cause + ').' } } });
    });
    assert.deepEqual(logs('run.failed').map(l => [l.cause, l.flueSubmissionRefs]),
      [[cause, [opaqueId('fluesubmission', subject.engine!.subject.submissionId)]]]);
  });
}
