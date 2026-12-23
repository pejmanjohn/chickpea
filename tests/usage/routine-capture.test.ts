import assert from 'node:assert/strict';
import { test } from 'node:test';

import { usageVendors } from '../helpers/usage-vendors.ts';
import { createRoutineAdminApi } from '../../src/admin/routines-api.ts';
import type { EffectiveSlackConfig } from '../../src/config/effective-config.ts';
import type { RoutineDefinition, RoutineRun, RoutineStore } from '../../src/routines/types.ts';
import { SqliteUsageStore } from '../../src/usage/store.ts';
import {
  RoutineUsageRecorder,
  type UsagePersistenceEvent,
} from '../../src/usage/runtime-recorder.ts';
import type { UsageStore } from '../../src/usage/types.ts';
import { routineUsageFromAgentReply } from '../../src/routines/execution.ts';
import { CHICKPEA_RESPONSE_METADATA_KEY } from '../../src/usage/response-metadata.ts';

const routine = {
  id: 'routine_usage', workspaceId: 'T_USAGE', channelId: 'C_USAGE', creatorUserId: 'U_OWNER',
  destination: { kind: 'channel', channelId: 'C_USAGE' },
  name: 'Usage digest', description: '', taskText: 'Prepare the digest.', triggerKind: 'schedule',
  scheduleInput: '0 * * * *', scheduleJson: '{"version":1,"kind":"cron","expression":"0 * * * *"}',
  timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1', state: 'active',
  version: 1, nextRunAt: 1, lastScheduledAt: null, lastFinishedAt: null,
  consecutiveFailures: 0, lastChangeKeyHash: null, projectedDailyStarts: 24,
  reservationWindows: [{ windowStart: 1, count: 1 }], createdAt: 1, createdBy: 'U_OWNER',
  updatedAt: 1, updatedBy: 'U_OWNER', pausedAt: null, pausedBy: null, pausedReason: null,
  disabledAt: null, disabledBy: null, disabledReason: null, deletedAt: null, deletedBy: null,
} satisfies RoutineDefinition;

const run = {
  id: 'rrun_usage', idempotencyKey: 'slot', routineId: routine.id, routineVersion: 1,
  scheduledFor: 1, triggerSource: 'schedule', requestedBy: null, status: 'admitting',
  failureClass: null, publicError: null, admissionOwner: 'heartbeat', admissionLeaseUntil: 2,
  flueRunId: 'run_usage', queuedAt: 1_000, admittedAt: 1_100, startedAt: null, finishedAt: null,
  resolvedAccessHash: null, resolvedAgentId: null, resolvedAuthorityReceiptId: null,
  resolvedRunsAsMembershipId: null, model: null, providerAuthRoute: null,
  inputTokens: null,
  outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costEstimate: null,
  costUnit: null, deadlineAt: 9_999_999_999_999, sandboxSessionId: null, toolCallCount: 0,
  deliveryStatus: 'none', deliveryLeaseUntil: null, deliveryChannelId: null,
  deliveryMessageTs: null, changeKeyHash: null, baselineChangeKeyHash: null,
  suppressedAsNoOp: false, skipReason: null, missedSlotCount: 0, firstMissedAt: null,
  lastMissedAt: null, traceId: null,
  revision: {
    name: routine.name, description: routine.description, taskText: routine.taskText,
    triggerKind: 'schedule', scheduleInput: routine.scheduleInput, scheduleJson: routine.scheduleJson,
    timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1',
  },
  revisionHash: 'a'.repeat(64),
} satisfies RoutineRun;

const config = {
  workspaceId: routine.workspaceId,
  channelId: routine.channelId,
  channelLabel: 'usage-lab',
  agentId: 'agent_usage',
  agent: {
    id: 'agent_usage', kind: 'user', revision: 1, name: 'Usage profile', instructions: 'Be useful.', enabled: true,
    model: 'anthropic/claude-haiku-4-5', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  },
  model: 'anthropic/claude-haiku-4-5',
  provider: 'anthropic',
  modelAttribution: { source: 'pinned', providerId: 'anthropic' },
  instructions: 'Be useful.',
} satisfies EffectiveSlackConfig;

test('routine recorder captures success, no-op-style zero usage, failure, and interruption honestly', async () => {
  const usage = new SqliteUsageStore(':memory:');
  try {
    const completed = new RoutineUsageRecorder({
      operationId: 'rrun_completed', executionId: 'exec_routine_completed', startedAt: 1_000,
      runId: 'run_usage_routine', runExecutionId: 'execution_usage_routine_1',
      workspaceId: routine.workspaceId, channelId: routine.channelId, channelLabel: 'usage-lab',
      agentId: config.agentId, agentLabel: config.agent.name,
      routineId: routine.id, routineLabel: routine.name, requestedModel: config.model,
      credentialRefId: null, credentialVersion: null, store: usage, now: () => 2_000,
    });
    await completed.admit();
    await completed.recordTerminal({
      status: 'completed',
      usage: { input: 200, output: 50, totalTokens: 250 },
      returnedModel: { provider: 'anthropic', id: 'claude-haiku-4-5-20251001' },
    });

    for (const [operationId, status, reason] of [
      ['rrun_no_op', 'completed', 'usage_not_reported'],
      ['rrun_failed', 'failed', 'provider_request_unknown'],
      ['rrun_interrupted', 'interrupted', 'stream_interrupted'],
    ] as const) {
      const recorder = new RoutineUsageRecorder({
        operationId, executionId: `exec_${operationId}`, startedAt: 1_000,
        workspaceId: routine.workspaceId, channelId: routine.channelId,
        agentId: config.agentId, agentLabel: config.agent.name,
        routineId: routine.id, routineLabel: routine.name, requestedModel: config.model,
        credentialRefId: null, credentialVersion: null, store: usage, now: () => 2_000,
      });
      await recorder.admit();
      await recorder.recordTerminal({
        status,
        ...(operationId === 'rrun_no_op'
          ? { usage: { input: 0, output: 0, totalTokens: 0 } }
          : { unknownReason: reason }),
      });
    }

    const completedDetail = await usage.getOperation('rrun_completed');
    assert.equal(completedDetail?.operation.runId, 'run_usage_routine');
    assert.equal(completedDetail?.measurements[0]?.runExecutionId, 'execution_usage_routine_1');
    assert.equal(completedDetail?.measurements[0]?.totalTokens, 250);
    assert.equal(
      (await usage.getOperation('rrun_no_op'))?.measurements[0]?.usageCompleteness,
      'not_reported',
    );
    assert.equal((await usage.getOperation('rrun_failed'))?.operation.status, 'failed');
    assert.equal((await usage.getOperation('rrun_interrupted'))?.operation.status, 'interrupted');
  } finally {
    usage.close();
  }
});

test('routine durable persistence waits past the interactive budget and links Work execution', async () => {
  const durable = new SqliteUsageStore(':memory:');
  const events: UsagePersistenceEvent[] = [];
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...values) => warnings.push(values.join(' '));
  const delayed = new Proxy(durable, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      const bound = value.bind(target);
      if (property !== 'admitOperation' && property !== 'recordTerminal') return bound;
      return async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, 125));
        return bound(...args);
      };
    },
  }) as UsageStore;
  try {
    const recorder = new RoutineUsageRecorder({
      operationId: 'rrun_durable', executionId: 'exec_routine_durable', startedAt: 1_000,
      runId: 'run_routine_durable', workspaceId: routine.workspaceId,
      channelId: routine.channelId, agentId: config.agentId, agentLabel: config.agent.name,
      routineId: routine.id, routineLabel: routine.name, requestedModel: config.model,
      credentialRefId: null, credentialVersion: null, store: delayed,
      persistenceMode: 'durable', writeBudgetMs: 5, now: () => 2_000,
      onPersistence: (event) => events.push(event),
    });
    const started = performance.now();
    await recorder.admit();
    recorder.linkRunExecution('execution_routine_durable_1');
    await recorder.recordTerminal({
      status: 'completed', usage: { input: 10, output: 5, totalTokens: 15 },
    });
    const elapsed = performance.now() - started;

    assert.ok(elapsed >= 225, `durable persistence returned after only ${elapsed}ms`);
    assert.deepEqual(events.map(({ phase, outcome }) => [phase, outcome]), [
      ['admission', 'recorded'],
      ['terminal', 'recorded'],
    ]);
    assert.equal(
      (await durable.getOperation('rrun_durable'))?.measurements[0]?.runExecutionId,
      'execution_routine_durable_1',
    );
    assert.deepEqual(warnings, []);
  } finally {
    console.warn = originalWarn;
    durable.close();
  }
});

test('routine terminal replay keeps the original observation identity', async () => {
  const usage = new SqliteUsageStore(':memory:');
  try {
    const events: UsagePersistenceEvent[] = [];
    const input = {
      operationId: 'rrun_replay', executionId: 'exec_routine_replay', startedAt: 1_000,
      workspaceId: routine.workspaceId, channelId: routine.channelId,
      agentId: config.agentId, agentLabel: config.agent.name,
      routineId: routine.id, routineLabel: routine.name, requestedModel: config.model,
      credentialRefId: null, credentialVersion: null, store: usage,
      onPersistence: (event: UsagePersistenceEvent) => events.push(event),
    } as const;
    const first = new RoutineUsageRecorder({
      ...input, persistenceMode: 'durable', runExecutionId: 'execution_routine_replay_1', now: () => 2_000,
    });
    await first.admit();
    await first.recordTerminal({
      status: 'completed', usage: { input: 10, output: 5, totalTokens: 15 },
    });

    const replay = new RoutineUsageRecorder({
      ...input,
      persistenceMode: 'durable',
      replaySettlementAt: 1_990,
      now: () => 3_000,
    });
    await replay.admit();
    await replay.recordTerminal({
      status: 'completed', usage: { input: 10, output: 5, totalTokens: 15 },
    });

    const detail = await usage.getOperation(input.operationId);
    assert.equal(detail?.measurements.length, 1);
    assert.equal(detail?.measurements[0]?.observedAt, 2_000);
    assert.equal(detail?.measurements[0]?.runExecutionId, 'execution_routine_replay_1');
    assert.deepEqual(events.map(({ phase, outcome }) => [phase, outcome]), [
      ['admission', 'recorded'],
      ['terminal', 'recorded'],
      ['admission', 'recorded'],
      ['terminal', 'recorded'],
    ]);
  } finally {
    usage.close();
  }
});

test('a routine attempt\'s write steps are written with its terminal, and a replayed settlement adds none', async () => {
  const usage = new SqliteUsageStore(':memory:', () => 2_000);
  try {
    const input = {
      operationId: 'rrun_steps', executionId: 'exec_routine_steps', startedAt: 1_000,
      workspaceId: routine.workspaceId, channelId: routine.channelId,
      agentId: config.agentId, agentLabel: config.agent.name,
      routineId: routine.id, routineLabel: routine.name, requestedModel: config.model,
      credentialRefId: null, credentialVersion: null, store: usage,
    } as const;
    const steps = {
      steps: [{ kind: 'tool' as const, service: 'Acme CRM', tool: 'update_deal', outcome: 'ok' as const, wrote: 'yes' as const }],
      moreSteps: 0, read: ['Acme CRM'],
    };
    const first = new RoutineUsageRecorder({ ...input, persistenceMode: 'durable', now: () => 2_000 });
    await first.admit();
    await first.recordTerminal({ status: 'completed', usage: { input: 10, output: 5, totalTokens: 15 }, steps });
    assert.deepEqual(await usage.getRunSteps('rrun_steps'), { operationId: 'rrun_steps', ...steps, source: 'stream', writtenAt: 2_000 });

    const replay = new RoutineUsageRecorder({ ...input, persistenceMode: 'durable', replaySettlementAt: 1_990, now: () => 3_000 });
    await replay.admit();
    await replay.recordTerminal({ status: 'completed', usage: { input: 10, output: 5, totalTokens: 15 } });
    assert.equal((await usage.getRunSteps('rrun_steps'))?.writtenAt, 2_000, 'the first row stands');
  } finally {
    usage.close();
  }
});

test('routine replay records missing usage at the saved settlement time', async () => {
  const usage = new SqliteUsageStore(':memory:');
  const events: UsagePersistenceEvent[] = [];
  const options = {
    operationId: 'rrun_missing_replay', executionId: 'exec_missing_replay', startedAt: 1_000,
    workspaceId: routine.workspaceId, channelId: routine.channelId,
    agentId: config.agentId, agentLabel: config.agent.name,
    routineId: routine.id, routineLabel: routine.name, requestedModel: config.model,
    credentialRefId: null, credentialVersion: null, store: usage, replaySettlementAt: 2_000,
    onPersistence: (event: UsagePersistenceEvent) => events.push(event),
  };
  try {
    for (const at of [3_000, 4_000]) {
      const recorder = new RoutineUsageRecorder({ ...options, now: () => at });
      await recorder.admit();
      await recorder.recordTerminal({ status: 'completed', usage: { input: 10, output: 5, totalTokens: 15 } });
    }
    const detail = await usage.getOperation(options.operationId);
    assert.equal(detail?.measurements.length, 1);
    assert.equal(detail?.measurements[0]?.observedAt, 2_000);
    assert.deepEqual(events.map(({ phase, outcome }) => [phase, outcome]), [
      ['admission', 'recorded'],
      ['terminal', 'recorded'],
      ['admission', 'recorded'],
      ['terminal', 'recorded'],
    ]);
  } finally {
    usage.close();
  }
});

test('routine reply metadata yields one bounded aggregate with returned-model evidence', () => {
  const usage = routineUsageFromAgentReply({
    submissionId: 'submission_usage', text: '', data: {},
    metadata: {
      [CHICKPEA_RESPONSE_METADATA_KEY]: {
        schemaVersion: 1,
        requestedModel: 'anthropic/claude-haiku-4-5',
        usage: { input: 200, output: 50, totalTokens: 250 },
        returnedModel: { provider: 'anthropic', id: 'claude-haiku-4-5-20251001' },
      },
    },
  }, 'anthropic/fallback');
  assert.deepEqual(usage, {
    requestedModel: 'anthropic/claude-haiku-4-5',
    returnedModel: { provider: 'anthropic', id: 'claude-haiku-4-5-20251001' },
    inputTokens: 200,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 250,
    completeness: 'complete',
  });
  assert.equal(
    routineUsageFromAgentReply(
      { submissionId: 'submission_missing', text: '', data: {} },
      'anthropic/fallback',
    ).requestedModel,
    'anthropic/fallback',
  );
});

test('a routine that wrote the cache for one hour has no complete estimate', async () => {
  const reply = (cacheWrite1h?: number) => ({
    submissionId: 'submission_long_cache', text: '', data: {},
    metadata: {
      [CHICKPEA_RESPONSE_METADATA_KEY]: {
        schemaVersion: 1,
        requestedModel: 'anthropic/claude-haiku-4-5',
        usage: {
          input: 231, output: 732, cacheRead: 85_706, cacheWrite: 15_654, totalTokens: 102_323,
          ...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
        },
        returnedModel: { provider: 'anthropic', id: 'claude-haiku-4-5' },
      },
    },
  });
  assert.equal(routineUsageFromAgentReply(reply(15_654), config.model).cacheWrite1hTokens, 15_654);
  for (const cacheWrite1h of [undefined, 0, -1]) {
    assert.equal(
      'cacheWrite1hTokens' in routineUsageFromAgentReply(reply(cacheWrite1h), config.model),
      false,
      String(cacheWrite1h),
    );
  }

  const usage = new SqliteUsageStore(':memory:');
  try {
    const at = Date.UTC(2026, 9, 5, 6);
    for (const [operationId, cacheWrite1h] of [['rrun_short_cache', undefined], ['rrun_long_cache', 15_654]] as const) {
      const recorder = new RoutineUsageRecorder({
        operationId, executionId: `exec_${operationId}`, startedAt: at,
        workspaceId: routine.workspaceId, channelId: routine.channelId,
        agentId: config.agentId, agentLabel: config.agent.name,
        routineId: routine.id, routineLabel: routine.name, requestedModel: config.model,
        credentialRefId: null, credentialVersion: null, store: usage, now: () => at + 1_000,
      });
      await recorder.admit();
      await recorder.recordTerminal({
        status: 'completed',
        usage: {
          input: 231, output: 732, cacheRead: 85_706, cacheWrite: 15_654, totalTokens: 102_323,
          ...(cacheWrite1h ? { cacheWrite1h } : {}),
        },
        returnedModel: { provider: 'anthropic', id: 'claude-haiku-4-5' },
      });
    }
    const estimate = async (operationId: string) =>
      (await usage.getOperation(operationId))?.measurements[0]?.estimateCompleteness;
    assert.equal(await estimate('rrun_short_cache'), 'complete');
    assert.equal(await estimate('rrun_long_cache'), 'partial');
  } finally {
    usage.close();
  }
});

test('Scheduled Work detail prefers linked ledger facts and labels historical rows honestly', async () => {
  const usage = new SqliteUsageStore(':memory:');
  try {
    const recorder = new RoutineUsageRecorder({
      operationId: run.id, executionId: 'exec_admin_routine', startedAt: 1_000,
      workspaceId: routine.workspaceId, channelId: routine.channelId,
      agentId: config.agentId, agentLabel: config.agent.name,
      routineId: routine.id, routineLabel: routine.name, requestedModel: config.model,
      credentialRefId: null, credentialVersion: null, store: usage, now: () => 2_000,
    });
    await recorder.admit();
    await recorder.recordTerminal({
      status: 'completed', usage: { input: 3, output: 45, cacheRead: 4482, cacheWrite: 0, totalTokens: 4530 },
    });
    const linked = {
      ...run,
      status: 'succeeded' as const,
      finishedAt: 2_000,
      usageLedgerOperationId: run.id,
      usageProvenance: 'usage_ledger' as const,
      usageCompleteness: 'complete' as const,
    };
    const legacy = { ...linked, id: 'rrun_legacy', usageLedgerOperationId: null, usageProvenance: 'legacy_routine' as const };
    const routines = {
      getRun: async (id: string) => id === linked.id ? linked : id === legacy.id ? legacy : undefined,
      getRoutineOrTrigger: async (id: string) => id === routine.id ? routine : undefined,
    } as unknown as RoutineStore;
    const api = createRoutineAdminApi({ store: () => routines, usage: () => usage });

    const linkedBody = await (await api.request(`/audit/scheduled_work/runs/${linked.id}`)).json() as any;
    assert.equal(linkedBody.run.usage.source, 'usage_ledger');
    assert.equal(linkedBody.run.usage.measurements[0].totalTokens, 4530);
    assert.equal(linkedBody.run.usage.measurements[0].cacheReadTokens, 4482);
    assert.equal(linkedBody.run.usage.measurements[0].cacheWriteTokens, 0);
    assert.equal(linkedBody.run.cacheReadTokens, null, 'historical row remains unknown; ledger supplies measured cache');
    const legacyBody = await (await api.request(`/audit/scheduled_work/runs/${legacy.id}`)).json() as any;
    assert.equal(legacyBody.run.usage.source, 'legacy_routine');
    assert.match(legacyBody.run.usage.limitation, /No provider or credential attribution/);
  } finally {
    usage.close();
  }
});

test('schedule history and single runs show vendor models without ledger routing fields', async (t) => {
  const usage = new SqliteUsageStore(':memory:');
  t.after(() => usage.close());
  const runs: RoutineRun[] = [];
  for (const { engine, vendor, model } of usageVendors) {
    for (const kind of ['ordinary', 'scheduled', 'stopped', 'legacy']) {
      const id = `rrun_${vendor}_${kind}`;
      const stopped = kind === 'stopped';
      const provider = kind === 'ordinary' ? vendor : engine;
      runs.push({
        ...run, id, status: stopped ? 'cancelled' : 'succeeded', model: `${provider}/${model}`,
        usageLedgerOperationId: kind === 'legacy' ? null : id,
      });
      if (kind === 'legacy') continue;
      const recorder = new RoutineUsageRecorder({
        operationId: id, executionId: `exec_${id}`, startedAt: 1_000,
        workspaceId: routine.workspaceId, channelId: routine.channelId,
        agentId: config.agentId, agentLabel: config.agent.name, routineId: routine.id, routineLabel: routine.name,
        requestedModel: `${vendor}/${model}`, ...(kind === 'ordinary' ? {} : { engine }),
        credentialRefId: null, credentialVersion: null, store: usage, now: () => 2_000,
      });
      await recorder.admit();
      await recorder.recordTerminal(stopped ? { status: 'interrupted', unknownReason: 'stream_interrupted' } : {
        status: 'completed', returnedModel: { provider, id: model }, usage: { input: 3, output: 2, totalTokens: 5 },
      });
    }
  }
  const routines = {
    getRoutine: async () => routine, getRoutineOrTrigger: async () => routine, listRuns: async () => runs, listRevisions: async () => [], listAuditEvents: async () => [],
    getRun: async (id: string) => runs.find((row) => row.id === id),
  } as unknown as RoutineStore;
  const api = createRoutineAdminApi({ store: () => routines, usage: () => usage });
  const read = async (path: string) => {
    const response = await api.request(`/audit/scheduled_work/${path}`);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.doesNotMatch(text, /claude-code|codex|requestedProvider|providerRoute|returnedProvider/i);
    return JSON.parse(text);
  };
  const history = await read(`routines/${routine.id}`);
  assert.equal(history.runs.length, runs.length);
  for (const row of history.runs) {
    const { vendor, model } = usageVendors.find(({ vendor }) => row.id.startsWith(`rrun_${vendor}_`))!;
    assert.equal(row.model, `${vendor}/${model}`);
    assert.deepEqual((await read(`runs/${row.id}`)).run, row);
    if (row.id.endsWith('_legacy')) assert.equal(row.usage.source, 'legacy_routine');
    else assert.equal(row.usage.measurements[0].totalTokens, row.status === 'cancelled' ? null : 5);
  }
});
