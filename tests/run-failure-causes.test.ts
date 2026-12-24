import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { inspect } from 'node:util';
import { AgentRunError, type AgentInstanceHandle } from '@flue/runtime';
import type { WebClient } from '@slack/web-api';

import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME } from '../src/agents/names.ts';
import { InstallationNotAdmittedError } from '../src/config/installation-admission.ts';
import { configurePlatformFunding, CreditsExhaustedError, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import type { RunFailureCause, RunStage } from '../src/observability/run-failure.ts';
import { ModelStepMarks, opaqueRunRef } from '../src/observability/runtime-latency.ts';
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
  access_denied: { stage: 'authorization' },
  credential_unavailable: { stage: 'prepare' },
  result_invalid: { stage: 'result' },
  uncertain_write: { stage: 'tool' },
  out_of_usage: { stage: 'admission' },
  installation_not_admitted: { stage: 'admission' },
  keyring_unavailable: { stage: 'prepare' },
  engine_stopped: { stage: 'model' },
  engine_step_failed: { stage: 'model', reason: 'Slack worker failed.' },
  event_not_kept: { stage: 'admission' },
  admission_failed: { stage: 'admission' },
  schedule_skipped: { stage: 'admission', detail: { skipReason: 'overlap' } },
  delivery_failed: { stage: 'delivery', detail: { slackErrorCode: 'not_in_channel' } },
  unknown: { stage: 'model', detail: { swallowedAt: 'flue_internal_error' } },
} satisfies Record<RunFailureCause, Injection>;

function capture(t: TestContext) {
  const calls: unknown[][] = [];
  for (const level of ['info', 'error', 'warn', 'log', 'debug'] as const) {
    t.mock.method(console, level, (...args: unknown[]) => { calls.push(args); });
  }
  return (event: string) => {
    assert.ok(!inspect(calls, { depth: null, maxStringLength: null }).includes(canary), 'private input in console');
    return (calls.flat() as Record<string, unknown>[]).filter(row => row?.event === event);
  };
}

async function occurrence(t: TestContext, cause: RunFailureCause) {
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

function observeStep(reason: string, submissionId: string) {
  const steps = new ModelStepMarks();
  const base = { turnId: 'step', submissionId, purpose: 'agent' };
  const input = { systemPrompt: canary, messages: [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'call', name: canary, arguments: { key: canary } }] },
    { role: 'toolResult', toolCallId: 'call', toolName: canary, content: [{ type: 'text', text: canary }] },
  ] };
  steps.observe({ ...base, type: 'turn_request', request: { input } } as never);
  steps.observe({ ...base, type: 'turn', isError: true, durationMs: 12,
    request: { providerId: 'anthropic', requestedModel: 'claude-sonnet-4-6' },
    response: { finishReason: 'error', error: { message: reason } },
  } as never, undefined, CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME);
  steps.observe({ type: 'compaction', submissionId, isError: false, durationMs: 5 } as never);
}

function execute(input: Awaited<ReturnType<typeof occurrence>>, cause: RunFailureCause,
  read?: AgentInstanceHandle['read']) {
  const { engine } = input;
  const client = { chat: { async postMessage() {
    if (cause === 'delivery_failed') throw { data: { ok: false, error: 'not_in_channel' } };
    return { ok: true, channel: 'C_TEST', ts: '1795000200.000100' };
  } } } as unknown as WebClient;
  return executeRoutineOccurrence({ ...input, env: {} }, {
    now: () => engine ? START + 5 : now + (cause === 'deadline_exceeded' ? 60_001 : 10),
    usageRecordingEnabled: false, codingWorkspaceConfigured: async () => false, resolveCredential: async () => null,
    resolveAccess: async (_, routine) => {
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
      async dispatch() { return { submissionId, acceptedAt: new Date(now).toISOString(), uid: 'uid_test' }; },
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

for (const cause of Object.keys(INJECT) as RunFailureCause[]) test('run.failed records ' + cause + ' once', async t => {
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
  assert.equal(line.runRef, opaqueRunRef(run.canonicalRunId ?? run.id));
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
  assert.deepEqual(logs('run.failed').map(r => [r.engine, r.cause, r.swallowedAt, r.flueSubmissionRefs]),
    [['claude_subscription', 'unknown', 'saved_settlement', [opaqueId('fluesubmission', subject.submissionId)]]]);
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
