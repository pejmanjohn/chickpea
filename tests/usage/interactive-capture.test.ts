import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ResolvedAssignment } from '../../src/config/types.ts';
import type { AgentDispatchResult } from '../../src/slack/flue-dispatch.ts';
import type { NormalizedSlackTurn } from '../../src/slack/types.ts';
import { openStateDb } from '../../src/state/node-state-db.ts';
import { SqliteUsageStore, UsageStoreLogic } from '../../src/usage/store.ts';
import {
  InteractiveUsageRecorder,
  type UsagePersistenceEvent,
} from '../../src/usage/runtime-recorder.ts';
import type { ModelRequestRecord } from '../../src/usage/model-requests.ts';
import { TestRunUsageRecorder } from '../../src/usage/test-run-usage.ts';
import type { RecordUsageTerminalInput, UsageStore } from '../../src/usage/types.ts';

const turn: NormalizedSlackTurn = {
  workspaceId: 'T_USAGE',
  channelId: 'C_USAGE',
  eventId: 'Ev_USAGE',
  text: 'content is deliberately not persisted',
  userId: 'U_USAGE',
  actorMembershipId: 'membership_usage',
  messageTs: '1000.0001',
  threadTs: '1000.0001',
  source: 'app_mention',
  contextMode: 'thread',
};

const assignment: ResolvedAssignment = {
  workspaceId: 'T_USAGE',
  channelId: 'C_USAGE',
  channelLabel: 'usage-lab',
  agentId: 'agent_usage',
  model: 'openai/gpt-4.1-mini',
  modelAttribution: {
    source: 'workspace_default',
    providerId: 'openai',
    workspaceDefaultRevision: 9,
    catalogRevision: 'catalog_2026_08',
  },
  modelCredential: {
    credentialRefId: 'cred_openai_environment',
    version: 7,
    providerId: 'openai',
    sourceKind: 'environment',
    label: 'Production project',
    scopeLabel: 'proj_usage',
    unknownRotation: false,
  },
  agent: {
    id: 'agent_usage',
    kind: 'user',
    revision: 1,
    name: 'Usage profile',
    instructions: 'private instructions',
    enabled: true,
    skills: [],
    mcpServers: [],
    apiConnections: [],
    repositories: [],
  },
};

function success(overrides: Partial<AgentDispatchResult> = {}): AgentDispatchResult {
  return {
    text: 'private output',
    requestedModel: 'openai/gpt-4.1-mini',
    returnedModel: { provider: 'openai', id: 'gpt-4.1-mini-2025-04-14' },
    reportedUsage: {
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      totalTokens: 180,
    },
    usageCompleteness: 'complete',
    ...overrides,
  };
}

test('interactive capture persists only bounded attribution and aggregate response usage', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const recorder = new InteractiveUsageRecorder({
      turn,
      assignment,
      requestedModel: assignment.model!,
      operationId: 'msg:C_USAGE:1000.0001',
      executionId: 'exec:msg:C_USAGE:1000.0001:1',
      runId: 'run_usage_interactive',
      runExecutionId: 'execution_usage_interactive_1',
      store,
      processEnv: { CHICKPEA_INSTALLATION_ID: 'installation_usage' },
      now: (() => { let now = 1_000_000; return () => now += 10; })(),
    });
    await recorder.admit();
    await recorder.recordSuccess(success());

    const detail = await store.getOperation('msg:C_USAGE:1000.0001');
    assert.equal(detail?.operation.agentLabel, 'Usage profile');
    assert.equal(detail?.operation.channelLabel, 'usage-lab');
    assert.equal(detail?.operation.credentialVersion, 7);
    assert.equal(detail?.operation.runId, 'run_usage_interactive');
    assert.equal(detail?.operation.requesterMembershipId, 'membership_usage');
    assert.equal(detail?.operation.executionPrincipalId, 'agent_usage');
    assert.equal(detail?.operation.modelSource, 'workspace_default');
    assert.equal(detail?.operation.workspaceDefaultRevision, 9);
    assert.equal(detail?.operation.catalogRevision, 'catalog_2026_08');
    assert.equal(detail?.operation.telemetrySchemaVersion, 2);
    assert.equal(detail?.measurements[0]?.runExecutionId, 'execution_usage_interactive_1');
    assert.equal(detail?.measurements[0]?.cacheReadTokens, 20);
    assert.equal(detail?.measurements[0]?.cacheWriteTokens, 10);
    assert.equal(detail?.measurements[0]?.totalTokens, 180);
    assert.doesNotMatch(
      JSON.stringify(detail),
      /content is deliberately|private output|private instructions|Production project/,
    );
  } finally {
    store.close();
  }
});

test('a native engine turn\'s row names the engine, holds no credential and is not priced, whatever its terminal', async () => {
  const store = new SqliteUsageStore(':memory:');
  const owner: ResolvedAssignment = {
    ...assignment, model: 'anthropic/claude-sonnet-4-6',
    modelCredential: { ...assignment.modelCredential!, credentialRefId: 'cred_anthropic_environment', providerId: 'anthropic' },
  };
  const terminals: Record<string, (recorder: InteractiveUsageRecorder, provider: string) => Promise<void>> = {
    completed: (recorder, provider) => recorder.recordSuccess(success({
      requestedModel: owner.model!, returnedModel: { provider, id: 'claude-sonnet-4-6' },
    })),
    failed: (recorder) => recorder.recordFailure(),
    interrupted: (recorder) => recorder.recordStopped(),
  };
  try {
    for (const [status, record] of Object.entries(terminals)) {
      for (const engine of ['claude-code', undefined] as const) {
        const operationId = `msg:C_USAGE:3000.${status}.${engine ?? 'pi'}`;
        const recorder = new InteractiveUsageRecorder({
          turn, assignment: owner, requestedModel: owner.model!, operationId, executionId: `exec:${operationId}:1`, store,
          processEnv: { CHICKPEA_INSTALLATION_ID: 'installation_usage' }, ...(engine ? { engine } : {}),
        });
        await recorder.admit();
        await record(recorder, engine ?? 'anthropic');
        const detail = await store.getOperation(operationId);
        const { operation, measurements: [row] } = detail!;
        const read = {
          status: operation.status,
          operation: [operation.requestedProvider, operation.requestedModel, operation.credentialRefId, operation.credentialVersion],
          row: [row!.providerRoute, row!.requestedProvider, row!.requestedModel, row!.credentialRefId, row!.credentialVersion],
        };
        const named = engine
          ? ['claude-code', 'claude-sonnet-4-6', null, null]
          : ['anthropic', 'claude-sonnet-4-6', 'cred_anthropic_environment', 7];
        assert.deepEqual(read, { status, operation: named, row: [named[0], ...named] }, `${status}, ${engine ?? 'Pi'}`);
        const estimate = {
          estimateCompleteness: row!.estimateCompleteness, estimateAmountMicros: row!.estimateAmountMicros,
          estimateCurrency: row!.estimateCurrency, priceVersionId: row!.priceVersionId, priceUnknownReason: row!.priceUnknownReason,
        };
        if (engine) {
          assert.deepEqual(estimate, {
            estimateCompleteness: 'not_priced', estimateAmountMicros: null, estimateCurrency: null, priceVersionId: null,
            priceUnknownReason: 'price_unknown',
          }, status);
        } else {
          assert.notEqual(estimate.estimateCompleteness, 'not_priced', `a Pi turn that ${status} is still estimated`);
        }
      }
    }
  } finally {
    store.close();
  }
});

test('the run\'s write steps are written with its terminal, from the stream or a replayed settlement\'s history, and never hold the reply', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const steps = {
      steps: [{ kind: 'tool' as const, service: 'Meta Ads', tool: 'connection_request', outcome: 'ok' as const, wrote: 'yes' as const }],
      moreSteps: 0, read: ['Slack'],
    };
    const options = (operationId: string, runSteps: () => typeof steps | undefined, replaySettlementAt?: number) => ({
      turn, assignment, requestedModel: assignment.model!, operationId, executionId: `exec:${operationId}:1`, store,
      processEnv: { CHICKPEA_INSTALLATION_ID: 'installation_usage' }, runSteps,
      ...(replaySettlementAt === undefined ? {} : { replaySettlementAt }),
    });
    const live = new InteractiveUsageRecorder(options('msg:C_USAGE:2000.0001', () => steps));
    await live.admit();
    await live.recordSuccess(success());
    const row = await store.getRunSteps('msg:C_USAGE:2000.0001');
    assert.deepEqual({ ...row, writtenAt: undefined }, { operationId: 'msg:C_USAGE:2000.0001', ...steps, source: 'stream', writtenAt: undefined });
    assert.doesNotMatch(JSON.stringify(row), /private output|content is deliberately/);

    const replayed = new InteractiveUsageRecorder(options('msg:C_USAGE:2000.0002', () => steps, 1_500_000));
    await replayed.admit();
    await replayed.recordFailure();
    assert.equal((await store.getRunSteps('msg:C_USAGE:2000.0002'))?.source, 'history', 'a replayed settlement\'s steps come from its history');

    const unobserved = new InteractiveUsageRecorder(options('msg:C_USAGE:2000.0003', () => undefined));
    await unobserved.admit();
    await unobserved.recordStopped();
    assert.equal(await store.getRunSteps('msg:C_USAGE:2000.0003'), undefined, 'no steps in time: no row');
    assert.equal((await store.getOperation('msg:C_USAGE:2000.0003'))?.operation.status, 'interrupted');

    // The store's facade is a Proxy, so a child object inherits every other method from it.
    const failing = Object.create(store, { putRunSteps: { value: async () => { throw new Error('steps store down'); } } }) as UsageStore;
    const events: UsagePersistenceEvent[] = [];
    const terminalOnly = new InteractiveUsageRecorder({
      ...options('msg:C_USAGE:2000.0004', () => steps), store: failing, onPersistence: (event) => events.push(event),
    });
    await terminalOnly.admit();
    await terminalOnly.recordSuccess(success());
    assert.deepEqual(events.map(({ phase, outcome }) => [phase, outcome]), [['admission', 'recorded'], ['terminal', 'recorded']],
      'a steps write that fails never fails the terminal');
    assert.equal((await store.getOperation('msg:C_USAGE:2000.0004'))?.operation.status, 'completed');

    // Defect caught: a tracker that throws while summarizing fails the terminal with it.
    const tracking = new InteractiveUsageRecorder({
      ...options('msg:C_USAGE:2000.0005', () => { throw new Error('tracker broke'); }), onPersistence: (event) => events.push(event),
    });
    await tracking.admit();
    await tracking.recordSuccess(success());
    assert.equal(events.filter(({ phase, outcome }) => phase === 'terminal' && outcome === 'recorded').length, 2, 'a tracker error never fails the terminal');
    assert.equal((await store.getOperation('msg:C_USAGE:2000.0005'))?.operation.status, 'completed');
    assert.equal(await store.getRunSteps('msg:C_USAGE:2000.0005'), undefined);
  } finally {
    store.close();
  }
});

test('a cache-only terminal records one measurement with unknown aggregate usage on replay', async t => {
  const store = new SqliteUsageStore(':memory:');
  t.after(() => store.close());
  const events: UsagePersistenceEvent[] = [];
  const options = {
    turn, assignment, requestedModel: assignment.model!, store,
    onPersistence: (event: UsagePersistenceEvent) => events.push(event),
    operationId: 'msg_cache_only', executionId: 'exec_cache_only', now: () => 2_000_000,
  };
  const result = success({
    usageCompleteness: 'not_reported',
    reportedUsage: { inputTokens: null, outputTokens: null, totalTokens: null, cacheReadTokens: 7, cacheWriteTokens: 5 },
  });
  for (const delivery of [options, { ...options, replaySettlementAt: 2_000_000 }]) {
    const recorder = new InteractiveUsageRecorder(delivery);
    await recorder.admit();
    await recorder.recordSuccess(result);
  }
  assert.deepEqual(events.filter(e => e.phase === 'terminal').map(e => e.outcome), ['recorded', 'recorded']);
  const detail = await store.getOperation(options.operationId);
  assert(detail);
  assert.equal(detail.operation.status, 'completed');
  assert.equal(detail.measurements.length, 1);
  const row = detail.measurements[0]!;
  assert.equal(row.usageCompleteness, 'not_reported');
  assert.equal(row.usageUnknownReason, 'usage_not_reported');
  assert.deepEqual([row.inputTokens, row.outputTokens, row.totalTokens], [null, null, null]);
  assert.deepEqual([row.cacheReadTokens, row.cacheWriteTokens], [7, 5]);
  assert.equal(row.estimateAmountMicros, null);
});

test('delivery recovery preserves the original usage timestamp, execution link, and totals', async () => {
  const store = new SqliteUsageStore(':memory:');
  const events: UsagePersistenceEvent[] = [];
  const options = { turn, assignment, requestedModel: assignment.model!,
    operationId: 'msg_replay', executionId: 'exec_replay', store,
    runId: 'run_replay', runExecutionId: 'execution_original',
    processEnv: {}, onPersistence: (event: UsagePersistenceEvent) => events.push(event) };
  try {
    const first = new InteractiveUsageRecorder({ ...options, now: () => 2_000_000 });
    await first.admit();
    await first.recordSuccess(success());
    const before = await store.getOperation('msg_replay');
    const replay = new InteractiveUsageRecorder({ ...options,
      replaySettlementAt: 1_999_999, now: () => 3_000_000 });
    await replay.admit();
    await replay.recordSuccess(success());
    await replay.repairAfterDelivery();
    assert.equal(events.every((event) => event.outcome === 'recorded'), true);
    assert.deepEqual((await store.getOperation('msg_replay'))?.measurements, before?.measurements);

    const conflict = new InteractiveUsageRecorder({ ...options,
      replaySettlementAt: 1_999_999, now: () => 4_000_000 });
    await conflict.recordSuccess(success({ reportedUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }));
    assert.equal(events.at(-1)?.outcome, 'failed', 'changed usage must still be rejected');
    assert.deepEqual((await store.getOperation('msg_replay'))?.measurements, before?.measurements);
  } finally { store.close(); }
});

test('interactive Usage links an execution only after lifecycle creation', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const recorder = new InteractiveUsageRecorder({
      turn,
      assignment,
      requestedModel: assignment.model!,
      operationId: 'msg_late_execution',
      executionId: 'exec_late_execution',
      runId: 'run_late_execution',
      store,
      now: () => 1_500_000,
    });
    await recorder.admit();
    recorder.linkRunExecution('execution_late_created');
    await recorder.recordSuccess(success());
    assert.equal(
      (await store.getOperation('msg_late_execution'))?.measurements[0]?.runExecutionId,
      'execution_late_created',
    );
  } finally {
    store.close();
  }
});

test('operations-only success and provider failure remain explicit unknowns', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const unmetered = new InteractiveUsageRecorder({
      turn,
      assignment,
      requestedModel: assignment.model!,
      operationId: 'msg_unmetered',
      executionId: 'exec_unmetered',
      store,
      now: () => 2_000_000,
    });
    await unmetered.admit();
    await unmetered.recordSuccess(success({
      reportedUsage: null,
      usageCompleteness: 'not_reported',
    }));
    const failed = new InteractiveUsageRecorder({
      turn,
      assignment,
      requestedModel: assignment.model!,
      operationId: 'msg_failed',
      executionId: 'exec_failed',
      store,
      now: () => 3_000_000,
    });
    await failed.admit();
    await failed.recordFailure();

    assert.equal(
      (await store.getOperation('msg_unmetered'))?.measurements[0]?.usageUnknownReason,
      'usage_not_reported',
    );
    assert.equal((await store.getOperation('msg_failed'))?.operation.status, 'failed');
    assert.equal(
      (await store.getOperation('msg_failed'))?.measurements[0]?.usageUnknownReason,
      'provider_request_unknown',
    );
  } finally {
    store.close();
  }
});

test('runtime estimates are independently flagged and retain immutable price provenance', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const pricedTurn = { ...turn, messageTs: '1785240000.0001', threadTs: '1785240000.0001' };
    const recorder = new InteractiveUsageRecorder({
      turn: pricedTurn,
      assignment,
      requestedModel: assignment.model!,
      operationId: 'msg_priced',
      executionId: 'exec_priced',
      store,
      processEnv: { USAGE_ESTIMATES: '1' },
      now: () => Date.UTC(2026, 6, 28, 13),
    });
    await recorder.admit();
    await recorder.recordSuccess(success({
      reportedUsage: { inputTokens: 13, outputTokens: 7, totalTokens: 20 },
    }));
    const estimate = (await store.getOperation('msg_priced'))?.measurements[0];
    assert.equal(estimate?.estimateAmountMicros, 16);
    assert.equal(estimate?.priceVersionId, 'openai_2026-07-28');
  } finally {
    store.close();
  }
});

test('an Anthropic turn that reads and writes the prompt cache is priced and counted', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const startedAt = Date.UTC(2026, 9, 5, 6, 14);
    const seconds = String(startedAt / 1_000);
    const recorder = new InteractiveUsageRecorder({
      turn: { ...turn, messageTs: `${seconds}.0001`, threadTs: `${seconds}.0001` },
      assignment: {
        ...assignment,
        model: 'anthropic/claude-haiku-4-5',
        modelAttribution: { ...assignment.modelAttribution!, providerId: 'anthropic' },
        modelCredential: {
          ...assignment.modelCredential!,
          credentialRefId: 'cred_anthropic_byok',
          providerId: 'anthropic',
        },
      },
      requestedModel: 'anthropic/claude-haiku-4-5',
      operationId: 'msg_cached',
      executionId: 'exec_cached',
      store,
      now: () => startedAt + 30_000,
    });
    await recorder.admit();
    await recorder.recordSuccess(success({
      requestedModel: 'anthropic/claude-haiku-4-5',
      returnedModel: { provider: 'anthropic', id: 'claude-haiku-4-5' },
      reportedUsage: {
        inputTokens: 231,
        outputTokens: 732,
        cacheReadTokens: 85_706,
        cacheWriteTokens: 15_654,
        totalTokens: 102_323,
      },
    }));
    const measurement = (await store.getOperation('msg_cached'))?.measurements[0];
    assert.equal(measurement?.estimateCompleteness, 'complete');
    assert.equal(measurement?.estimateAmountMicros, 32_029);
    assert.equal(measurement?.priceVersionId, 'anthropic-cache_2026-10-04');
    const summary = await store.summarize({ from: startedAt - 1, to: startedAt + 60_000 });
    assert.equal(summary.totals.pricedOperationCount, 1);
    assert.equal(summary.totals.estimateAmountMicros, 32_029);
  } finally {
    store.close();
  }
});

test('one-hour cache writes leave a turn and its coding worker without a complete estimate', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const startedAt = Date.UTC(2026, 9, 5, 6, 14);
    const seconds = String(startedAt / 1_000);
    const cached = { input: 231, output: 732, cacheRead: 85_706, cacheWrite: 15_654, totalTokens: 102_323 };
    const worker = (toolCallId: string, cacheWrite1h?: number) => ({
      schemaVersion: 1 as const,
      toolCallId,
      model: 'anthropic/claude-haiku-4-5',
      status: 'completed' as const,
      usage: { ...cached, ...(cacheWrite1h ? { cacheWrite1h } : {}) },
      returnedModel: { provider: 'anthropic', id: 'claude-haiku-4-5' },
      settledAt: startedAt + 10_000,
    });
    const recorder = new InteractiveUsageRecorder({
      turn: { ...turn, messageTs: `${seconds}.0001`, threadTs: `${seconds}.0001` },
      assignment: { ...assignment, model: 'anthropic/claude-haiku-4-5' },
      requestedModel: 'anthropic/claude-haiku-4-5',
      operationId: 'msg_long_cache',
      executionId: 'exec_long_cache',
      store,
      now: () => startedAt + 30_000,
    });
    await recorder.admit();
    await recorder.recordSuccess(success({
      requestedModel: 'anthropic/claude-haiku-4-5',
      returnedModel: { provider: 'anthropic', id: 'claude-haiku-4-5' },
      reportedUsage: {
        inputTokens: 231,
        outputTokens: 732,
        cacheReadTokens: 85_706,
        cacheWriteTokens: 15_654,
        cacheWrite1hTokens: 15_654,
        totalTokens: 102_323,
      },
      codingWorkerUsage: [worker('call-1', 4_000), worker('call-2')],
    }));
    const estimates = Object.fromEntries((await store.getOperation('msg_long_cache'))!.measurements
      .map((row) => [row.executionId, [row.estimateCompleteness, row.priceUnknownReason]]));
    assert.deepEqual(estimates, {
      exec_long_cache: ['partial', 'pricing_dimension_unknown'],
      'exec_long_cache:coding:1': ['partial', 'pricing_dimension_unknown'],
      // The same usage written for five minutes is priced.
      'exec_long_cache:coding:2': ['complete', null],
    });
  } finally {
    store.close();
  }
});

test('a real recovery invocation adds usage while one execution persistence retry is idempotent', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    for (const [executionId, input, output] of [
      ['exec_retry_1', 100, 20],
      ['exec_retry_2', 50, 10],
    ] as const) {
      const recorder = new InteractiveUsageRecorder({
        turn,
        assignment,
        requestedModel: assignment.model!,
        operationId: 'msg_retry',
        executionId,
        store,
        now: () => executionId.endsWith('1') ? 4_000_000 : 5_000_000,
      });
      await recorder.admit();
      await recorder.recordSuccess(success({
        reportedUsage: { inputTokens: input, outputTokens: output, totalTokens: input + output },
      }));
      await recorder.repairAfterDelivery();
    }
    const detail = await store.getOperation('msg_retry');
    assert.equal(detail?.measurements.length, 2);
    assert.equal(detail?.measurements.reduce((sum, row) => sum + (row.totalTokens ?? 0), 0), 180);
  } finally {
    store.close();
  }
});

test('slow telemetry cannot hold delivery beyond the budget and one repair records the same execution', { timeout: 5000 }, async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const durable = new SqliteUsageStore(':memory:');
  const never = new Promise<never>(() => undefined);
  let admissionCalls = 0;
  let terminalCalls = 0;
  const store: UsageStore = {
    admitOperation: async (input) => (++admissionCalls === 1 ? never : durable.admitOperation(input)),
    recordTerminal: async (input) => (++terminalCalls === 1 ? never : durable.recordTerminal(input)),
    recordConnectorUsage: (input) => durable.recordConnectorUsage(input),
    recordModelRequest: (record) => durable.recordModelRequest(record),
    getModelRequest: (requestId) => durable.getModelRequest(requestId),
    reserveConnectorQuota: (input) => durable.reserveConnectorQuota(input),
    releaseConnectorQuota: (input) => durable.releaseConnectorQuota(input),
    summarizeConnectorUsage: (query) => durable.summarizeConnectorUsage(query),
    getOperation: (id) => durable.getOperation(id),
    getOperationByRunId: (runId) => durable.getOperationByRunId(runId),
    putRunSteps: (input) => durable.putRunSteps(input),
    getRunSteps: (operationId) => durable.getRunSteps(operationId),
    listOperations: (query) => durable.listOperations(query),
    summarize: (query) => durable.summarize(query),
    listActivityAttributions: (query) => durable.listActivityAttributions(query),
    putCredential: (input) => durable.putCredential(input),
    retireCredential: (ref, version, at) => durable.retireCredential(ref, version, at),
    listCredentials: (provider) => durable.listCredentials(provider),
    cleanupRetention: (at) => durable.cleanupRetention(at),
    getRetentionStatus: () => durable.getRetentionStatus(),
    listUsageAuditEvents: (limit) => durable.listUsageAuditEvents(limit),
  };
  const events: UsagePersistenceEvent[] = [];
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    const recorder = new InteractiveUsageRecorder({
      turn,
      assignment,
      requestedModel: assignment.model!,
      operationId: 'msg_slow',
      executionId: 'exec_slow_1',
      store,
      writeBudgetMs: 5,
      now: () => 6_000_000,
      onPersistence: (event) => events.push(event),
    });
    for (const write of [() => recorder.admit(), () => recorder.recordSuccess(success())]) {
      let settled = false;
      const pending = write().then(() => { settled = true; });
      context.mock.timers.tick(4);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settled, false, 'telemetry must wait for its full write budget');
      context.mock.timers.tick(1);
      await pending;
      assert.equal(settled, true, 'a stuck write must stop blocking after 5 ms');
    }
    await recorder.repairAfterDelivery();
    assert.deepEqual(events.map(({ phase, outcome }) => [phase, outcome]), [
      ['admission', 'timed_out'],
      ['terminal', 'timed_out'],
      ['repair', 'recorded'],
    ]);
    assert.equal((await durable.getOperation('msg_slow'))?.measurements[0]?.executionId, 'exec_slow_1');
  } finally {
    console.warn = originalWarn;
    durable.close();
  }
});

test('a usage write that times out and then fails logs that failure once, by error name only', { timeout: 5000 }, async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let fail!: (error: Error) => void;
  const late = new Promise<never>((_, reject) => { fail = reject; });
  const store = { admitOperation: () => late } as unknown as UsageStore;
  const warnings: unknown[] = [];
  context.mock.method(console, 'warn', (line: unknown) => { warnings.push(line); });
  const recorder = new InteractiveUsageRecorder({
    turn,
    assignment,
    requestedModel: assignment.model!,
    operationId: 'msg_late',
    executionId: 'exec_late_1',
    store,
    writeBudgetMs: 5,
    now: () => 6_000_000,
  });

  const admitted = recorder.admit();
  context.mock.timers.tick(5);
  await admitted;
  const timedOut = '[usage] admission persistence timed_out; model execution will continue';
  assert.deepEqual(warnings, [timedOut]);
  fail(new TypeError('private store detail'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(warnings, [timedOut, '[usage] admission persistence failed after timed_out: TypeError']);
});

test('coding worker usage is recorded once on the turn, under the coding model', async () => {
  const store = new SqliteUsageStore(':memory:');
  const result = success({
    codingWorkerUsage: [
      {
        schemaVersion: 1,
        toolCallId: 'call-1',
        model: 'anthropic/claude-opus-5-5',
        status: 'completed',
        usage: { input: 4_000, output: 1_000, cacheRead: 500, cacheWrite: 0, totalTokens: 5_500 },
        returnedModel: { provider: 'anthropic', id: 'claude-opus-5-5' },
        settledAt: 3_990_000,
      },
      // A clock skewed past the Agent's own finish still sorts before it.
      { schemaVersion: 1, toolCallId: 'call-2', model: 'openai/gpt-6', status: 'failed', settledAt: 4_500_000 },
    ],
  });
  const options = {
    turn,
    assignment,
    requestedModel: assignment.model!,
    operationId: 'msg_coding',
    executionId: 'exec:msg_coding:1',
    runId: 'run_coding',
    runExecutionId: 'execution_coding_1',
    store,
    processEnv: { CHICKPEA_INSTALLATION_ID: 'installation_usage' },
    billingRunId: () => 'sub_ik_coding',
  };
  try {
    const recorder = new InteractiveUsageRecorder({ ...options, now: () => 4_000_000 });
    await recorder.admit();
    await recorder.recordSuccess(result);
    // A repeated terminal write and a replayed settlement add nothing.
    await recorder.recordSuccess(result);
    const replay = new InteractiveUsageRecorder({ ...options, replaySettlementAt: 3_999_999, now: () => 5_000_000 });
    await replay.admit();
    await replay.recordSuccess(result);

    const detail = await store.getOperation('msg_coding');
    assert.equal(detail?.operation.agentId, 'agent_usage');
    assert.equal(detail?.operation.installationId, 'installation_usage');
    // The Agent's outcome decides the operation's status, not a failed worker.
    assert.equal(detail?.operation.status, 'completed');
    // The Agent's own measurement is the turn's latest, so a view that shows
    // a turn's latest measurement names the Agent's model, not a worker's.
    assert.deepEqual(detail!.measurements.map((row) => [row.executionId, row.observedAt]), [
      ['exec:msg_coding:1:coding:1', 3_990_000],
      ['exec:msg_coding:1:coding:2', 3_999_999],
      ['exec:msg_coding:1', 4_000_000],
    ]);
    const rows = detail!.measurements.map((row) => ({
      executionId: row.executionId,
      runExecutionId: row.runExecutionId,
      status: row.operationStatus,
      model: `${row.requestedProvider}/${row.requestedModel}`,
      returnedModel: row.returnedModel,
      totalTokens: row.totalTokens,
      credentialRefId: row.credentialRefId,
      billingRunId: row.billingRunId,
    })).sort((a, b) => a.executionId.localeCompare(b.executionId));
    assert.deepEqual(rows, [
      {
        executionId: 'exec:msg_coding:1',
        runExecutionId: 'execution_coding_1',
        status: 'completed',
        model: 'openai/gpt-4.1-mini',
        returnedModel: 'gpt-4.1-mini-2025-04-14',
        totalTokens: 180,
        credentialRefId: 'cred_openai_environment',
        billingRunId: 'sub_ik_coding',
      },
      {
        executionId: 'exec:msg_coding:1:coding:1',
        runExecutionId: 'execution_coding_1',
        status: 'completed',
        model: 'anthropic/claude-opus-5-5',
        returnedModel: 'claude-opus-5-5',
        totalTokens: 5_500,
        // The turn's OpenAI credential is not the coding model's.
        credentialRefId: null,
        // Its requests are charged to the turn's run.
        billingRunId: 'sub_ik_coding',
      },
      {
        executionId: 'exec:msg_coding:1:coding:2',
        runExecutionId: 'execution_coding_1',
        status: 'failed',
        model: 'openai/gpt-6',
        returnedModel: null,
        totalTokens: null,
        credentialRefId: 'cred_openai_environment',
        billingRunId: 'sub_ik_coding',
      },
    ]);

    // The existing usage views count one turn and split its tokens by model.
    const range = { from: 0, to: 10_000_000 };
    const summary = await store.summarize({ ...range, groupBy: 'model' });
    assert.equal(summary.totals.operationCount, 1);
    assert.equal(summary.totals.totalTokens, 180 + 5_500);
    const byModel = Object.fromEntries(summary.groups.map((group) => [group.key, group.totalTokens]));
    assert.equal(byModel['gpt-4.1-mini-2025-04-14'], 180);
    assert.equal(byModel['claude-opus-5-5'], 5_500);
    const byAgent = await store.summarize({ ...range, groupBy: 'agent' });
    assert.deepEqual(byAgent.groups.map((group) => [group.key, group.operationCount, group.totalTokens]), [
      ['agent_usage', 1, 5_680],
    ]);
  } finally {
    store.close();
  }
});

test('a stopped run is recorded interrupted with no reported usage, never failed', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const stopped = new InteractiveUsageRecorder({
      turn,
      assignment,
      requestedModel: assignment.model!,
      operationId: 'msg_stopped',
      executionId: 'exec_stopped',
      store,
      now: () => 4_000_000,
    });
    await stopped.admit();
    await stopped.recordStopped();
    // A later failure report cannot rewrite the stopped terminal.
    await stopped.recordFailure();
    const detail = await store.getOperation('msg_stopped');
    assert.equal(detail?.operation.status, 'interrupted');
    assert.equal(detail?.measurements[0]?.usageUnknownReason, 'stream_interrupted');
    assert.equal(detail?.measurements[0]?.totalTokens, null);
  } finally {
    store.close();
  }
});

/** One model request a run made, priced at list as it ended unless `listPriceUsdMicros` is null. */
function modelRequest(requestId: string, runId: string, listPriceUsdMicros: number | null): ModelRequestRecord {
  return {
    requestId, purpose: 'reply', installationId: 'installation-1', runId, attemptId: `attempt_${requestId}`,
    agentId: 'agent_usage', provider: 'anthropic', model: 'claude-sonnet-5-5', fundingSource: 'customer', outcome: 'completed',
    inputTokens: 1_000, outputTokens: { total: 500, reasoning: null }, cacheReadTokens: 0, cacheWriteTokens: { total: 0, oneHour: null },
    priceVersionId: listPriceUsdMicros === null ? null : 'anthropic-sonnet-5-5_2026-10-06',
    listPriceUsdMicros,
    priceUnknownReason: listPriceUsdMicros === null ? 'price_unknown' : null,
    providerCostUsdMicros: null, providerResponseId: null, providerServiceTier: null, providerInferenceGeo: null,
    finishedAt: 4_000_000,
  };
}

test('a stopped or failed run reports no usage, so Usage prices it from the requests it made, a late one included', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const recorder = (id: string, runId: string) => new InteractiveUsageRecorder({
      turn, assignment, requestedModel: assignment.model!, operationId: `msg_${id}`, executionId: `exec_${id}`,
      store, now: () => 4_000_000, billingRunId: () => runId,
    });
    const estimate = async (operationId: string) => {
      const [measurement] = (await store.getOperation(operationId))!.measurements;
      return [measurement!.estimateCompleteness, measurement!.estimateAmountMicros, measurement!.estimateCurrency];
    };

    // A direct message an operator's cancel_pending stopped: one request before its terminal, one that ended after.
    const stopped = recorder('stopped', 'sub_stopped');
    await stopped.admit();
    await store.recordModelRequest(modelRequest('r1', 'sub_stopped', 8_400));
    await stopped.recordStopped();
    assert.deepEqual(await estimate('msg_stopped'), ['complete', 8_400, 'USD']);
    await store.recordModelRequest(modelRequest('r2', 'sub_stopped', 1_600));
    assert.deepEqual(await estimate('msg_stopped'), ['complete', 10_000, 'USD']);
    await store.recordModelRequest(modelRequest('r2', 'sub_stopped', 1_600));
    assert.deepEqual(await estimate('msg_stopped'), ['complete', 10_000, 'USD'], 'a repeated request counts once');

    // A request with no price leaves the sum unknown rather than short.
    const failed = recorder('failed', 'sub_failed');
    await failed.admit();
    await store.recordModelRequest(modelRequest('r3', 'sub_failed', 2_000));
    await store.recordModelRequest(modelRequest('r4', 'sub_failed', null));
    await failed.recordFailure();
    assert.deepEqual(await estimate('msg_failed'), ['unknown', null, null]);

    // So does one that lands after a priced sum, which returns to the terminal's own unknown.
    const late = recorder('late', 'sub_late');
    await late.admit();
    await store.recordModelRequest(modelRequest('r7', 'sub_late', 8_400));
    await late.recordStopped();
    assert.deepEqual(await estimate('msg_late'), ['complete', 8_400, 'USD']);
    await store.recordModelRequest(modelRequest('r8', 'sub_late', null));
    const [lateMeasurement] = (await store.getOperation('msg_late'))!.measurements;
    assert.deepEqual(
      [lateMeasurement!.estimateCompleteness, lateMeasurement!.estimateAmountMicros, lateMeasurement!.estimateCurrency,
        lateMeasurement!.priceVersionId, lateMeasurement!.priceUnknownReason],
      ['unknown', null, null, null, 'pricing_dimension_unknown'],
    );

    // A run that failed before any request was recorded has nothing to sum yet.
    const empty = recorder('empty', 'sub_empty');
    await empty.admit();
    await empty.recordFailure();
    assert.deepEqual(await estimate('msg_empty'), ['unknown', null, null]);

    // A completed reply whose provider reported no usage is not a stopped run: its requests do not price it.
    const unreported = recorder('unreported', 'sub_unreported');
    await unreported.admit();
    await store.recordModelRequest(modelRequest('r9', 'sub_unreported', 3_000));
    await unreported.recordSuccess(success({ reportedUsage: null, usageCompleteness: 'not_reported' }));
    assert.deepEqual(await estimate('msg_unreported'), ['unknown', null, null]);

    // A reply that reported its usage keeps the estimate its tokens give.
    const answered = recorder('answered', 'sub_answered');
    await answered.admit();
    await answered.recordSuccess(success());
    const own = await estimate('msg_answered');
    await store.recordModelRequest(modelRequest('r5', 'sub_answered', 99_999));
    assert.deepEqual(await estimate('msg_answered'), own);

    // A test run cancelled while its tool call was out, as Activity lists it.
    const testRun = await store.admitOperation(TestRunUsageRecorder.admission({
      testRunId: 'testrun_cancelled', startedAt: 4_000_000, workspaceId: 'T_USAGE', agentId: 'agent_usage', agentLabel: 'Usage profile',
      requesterMembershipId: 'membership_usage', requestedModel: 'anthropic/claude-sonnet-5-5', credentialRefId: null, credentialVersion: null,
    }));
    await store.recordModelRequest(modelRequest('r6', 'sub_test', 28_426));
    await store.recordTerminal(new TestRunUsageRecorder(testRun).interrupted(4_000_500, 'sub_test'));
    assert.deepEqual(await estimate(testRun.operationId), ['complete', 28_426, 'USD']);
    const activity = await store.listActivityAttributions({ from: 0, to: 5_000_000 });
    assert.deepEqual(activity.filter(({ operationKind }) => operationKind === 'test_turn').map(({ estimateMicros }) => estimateMicros), [28_426]);
  } finally {
    store.close();
  }
});

test('with estimates turned off, a stopped run stays unpriced however its requests were priced', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const stopped = new InteractiveUsageRecorder({
      turn, assignment, requestedModel: assignment.model!, operationId: 'msg_off', executionId: 'exec_off',
      store, now: () => 4_000_000, billingRunId: () => 'sub_off', processEnv: { USAGE_ESTIMATES: '0' },
    });
    await stopped.admit();
    await store.recordModelRequest(modelRequest('r1', 'sub_off', 8_400));
    await stopped.recordStopped();
    await store.recordModelRequest(modelRequest('r2', 'sub_off', 1_600));
    const [measurement] = (await store.getOperation('msg_off'))!.measurements;
    assert.deepEqual([measurement!.estimateCompleteness, measurement!.estimateAmountMicros], ['not_priced', null]);
  } finally {
    store.close();
  }
});

test("a measurement that shares its run never takes the run's requests, so Activity counts a turn's spend once", async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const at = Date.UTC(2026, 6, 28, 13);
    const pricedTurn = { ...turn, messageTs: `${at / 1_000}.0001`, threadTs: `${at / 1_000}.0001` };
    const recorder = (id: string, runId: string, executionId = `exec_${id}`) => new InteractiveUsageRecorder({
      turn: pricedTurn, assignment, requestedModel: assignment.model!, operationId: `msg_${id}`, executionId,
      store, now: () => at, billingRunId: () => runId, processEnv: { USAGE_ESTIMATES: '1' },
    });
    const activity = async (operationId: string) => (await store.listActivityAttributions({ from: at - 86_400_000, to: at + 86_400_000 }))
      .find((row) => row.operationId === operationId)?.estimateMicros;
    const reply = (overrides: Partial<AgentDispatchResult> = {}) =>
      success({ reportedUsage: { inputTokens: 13, outputTokens: 7, totalTokens: 20 }, ...overrides });

    // The turn's own estimate, from its tokens, is what its requests cost.
    const alone = recorder('alone', 'sub_alone');
    await alone.admit();
    await alone.recordSuccess(reply());
    const own = (await store.getOperation('msg_alone'))!.measurements[0]!.estimateAmountMicros!;
    assert.ok(own > 0);

    // A completed turn whose coding worker ended without reporting usage, charged to the turn's run.
    for (const status of ['failed', 'interrupted'] as const) {
      const coded = recorder(`coded_${status}`, `sub_coded_${status}`);
      await coded.admit();
      await store.recordModelRequest(modelRequest(`own_${status}`, `sub_coded_${status}`, own));
      await coded.recordSuccess(reply({
        codingWorkerUsage: [{ schemaVersion: 1, toolCallId: 'call-1', model: 'anthropic/claude-opus-5-5', status, settledAt: at - 1_000 }],
      }));
      const worker = (await store.getOperation(`msg_coded_${status}`))!.measurements
        .find((row) => row.executionId === `exec_coded_${status}:coding:1`)!;
      assert.deepEqual([worker.operationStatus, worker.usageCompleteness, worker.estimateCompleteness, worker.estimateAmountMicros],
        [status, 'not_reported', 'unknown', null]);
      assert.equal(await activity(`msg_coded_${status}`), own, `the turn's real total, with a ${status} worker`);
    }

    // Two stopped executions of one operation under one run: neither can say which requests were its own.
    await store.recordModelRequest(modelRequest('twice', 'sub_twice', 7_000));
    for (const executionId of ['exec_twice_1', 'exec_twice_2']) {
      const twice = recorder('twice', 'sub_twice', executionId);
      await twice.admit();
      await twice.recordStopped();
    }
    assert.deepEqual((await store.getOperation('msg_twice'))!.measurements.map((row) => row.estimateCompleteness), ['unknown', 'unknown']);
    assert.equal(await activity('msg_twice'), null);
  } finally {
    store.close();
  }
});

test('a replay that fills a missing billing key prices the run as its measurements then stand', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const at = Date.UTC(2026, 6, 28, 13);
    const pricedTurn = { ...turn, messageTs: `${at / 1_000}.0001`, threadTs: `${at / 1_000}.0001` };
    // Terminals first written with no key, as a store from before the keys or a turn with no receipt yet writes them.
    const written: RecordUsageTerminalInput[] = [];
    const recordTerminal = store.recordTerminal.bind(store);
    store.recordTerminal = (input) => {
      written.push(input);
      return recordTerminal(input);
    };
    const recorder = (id: string) => new InteractiveUsageRecorder({
      turn: pricedTurn, assignment, requestedModel: assignment.model!, operationId: `msg_${id}`, executionId: `exec_${id}`,
      store, now: () => at, billingRunId: () => undefined, processEnv: { USAGE_ESTIMATES: '1' },
    });
    const replayWithKey = (executionId: string, billingRunId: string) =>
      recordTerminal({ ...written.find((input) => input.executionId === executionId)!, billingRunId });
    const estimateOf = async (operationId: string, executionId: string) => {
      const row = (await store.getOperation(operationId))!.measurements.find((measurement) => measurement.executionId === executionId)!;
      return [row.billingRunId, row.estimateCompleteness, row.estimateAmountMicros];
    };

    // A stopped direct message is its run's only measurement: once the replay names its run, its requests price it.
    const stopped = recorder('stopped');
    await stopped.admit();
    await store.recordModelRequest(modelRequest('stopped_1', 'sub_stopped', 8_400));
    await stopped.recordStopped();
    assert.deepEqual(await estimateOf('msg_stopped', 'exec_stopped'), [null, 'unknown', null]);
    await replayWithKey('exec_stopped', 'sub_stopped');
    assert.deepEqual(await estimateOf('msg_stopped', 'exec_stopped'), ['sub_stopped', 'complete', 8_400]);

    // A completed turn and its failed coding worker, whose keys are filled worker first with a request between.
    const coded = recorder('coded');
    await coded.admit();
    await coded.recordSuccess(success({
      reportedUsage: { inputTokens: 13, outputTokens: 7, totalTokens: 20 },
      codingWorkerUsage: [{ schemaVersion: 1, toolCallId: 'call-1', model: 'anthropic/claude-opus-5-5', status: 'failed', settledAt: at - 1_000 }],
    }));
    assert.deepEqual(written.slice(-2).map(({ executionId }) => executionId), ['exec_coded:coding:1', 'exec_coded']);
    const own = (await estimateOf('msg_coded', 'exec_coded'))[2] as number;
    await replayWithKey('exec_coded:coding:1', 'sub_coded');
    await store.recordModelRequest(modelRequest('coded_1', 'sub_coded', 50_000));
    assert.deepEqual(await estimateOf('msg_coded', 'exec_coded:coding:1'), ['sub_coded', 'complete', 50_000], 'alone under the run for now');
    await replayWithKey('exec_coded', 'sub_coded');
    assert.deepEqual(await estimateOf('msg_coded', 'exec_coded:coding:1'), ['sub_coded', 'unknown', null], "the turn's key undoes the sum");
    const activity = (await store.listActivityAttributions({ from: at - 86_400_000, to: at + 86_400_000 }))
      .find((row) => row.operationId === 'msg_coded')?.estimateMicros;
    assert.equal(activity, own, "Activity counts the turn's spend once");
  } finally {
    store.close();
  }
});

test('an interactive turn records the Slack message it answers; a reaction or a UI answer records a real message', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const record = async (operationId: string, slackTurn: NormalizedSlackTurn) => {
      const recorder = new InteractiveUsageRecorder({
        turn: slackTurn,
        assignment,
        requestedModel: assignment.model!,
        operationId,
        executionId: `exec:${operationId}:1`,
        store,
        processEnv: { CHICKPEA_INSTALLATION_ID: 'installation_usage' },
      });
      await recorder.admit();
      const operation = (await store.getOperation(operationId))?.operation;
      return [operation?.slackMessageTs, operation?.slackThreadTs];
    };

    assert.deepEqual(await record('msg:C_USAGE:1000.0001', turn), ['1000.0001', '1000.0001']);
    assert.deepEqual(
      await record('msg:C_USAGE:1000.0004', { ...turn, messageTs: '1000.0004' }),
      ['1000.0004', '1000.0001'],
      'a thread reply keeps its thread root',
    );
    assert.deepEqual(
      await record('msg:C_USAGE:1000.0009', {
        ...turn,
        source: 'reaction_added',
        messageTs: '1000.0009',
        threadTs: '1000.0002',
        reactionTargetTs: '1000.0002',
      }),
      ['1000.0002', '1000.0002'],
    );
    assert.deepEqual(
      await record('msg:C_USAGE:1000.0010', {
        ...turn,
        source: 'reaction_added',
        messageTs: '1000.0010',
        threadTs: '1000.0002',
        reactionTargetTs: '1000.0006',
      }),
      ['1000.0006', '1000.0002'],
      'a reaction on a reply keeps the reply and its thread root',
    );
    assert.deepEqual(
      await record('msg:C_USAGE:1000.0007', {
        ...turn,
        messageTs: '1000.0007',
        threadTs: '1000.0003',
        uiResponse: { surfaceId: 'surface_usage', namespace: 'ui', kind: 'choice', choice: 0 },
      }),
      ['1000.0003', '1000.0003'],
      'a UI answer\'s ts is its receipt time, so the row links to the surface\'s thread',
    );
    assert.deepEqual(
      await record('oauthresume:usage', { ...turn, messageTs: 'resumed' }),
      [null, null],
      'a turn without a Slack timestamp is still admitted, with no message to link',
    );
  } finally {
    store.close();
  }
});

test('a usage row admitted before the Slack message columns existed accepts a replay that carries them', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const admission = {
      operationId: 'msg:C_USAGE:1000.0001',
      operationKind: 'interactive_turn' as const,
      sourceId: 'msg:C_USAGE:1000.0001',
      startedAt: 1_000_000,
      installationId: 'installation_usage',
      workspaceId: 'T_USAGE',
      agentId: 'agent_usage',
      agentLabel: 'Usage profile',
      channelId: 'C_USAGE',
      channelLabel: 'usage-lab',
      conversationKind: 'named_channel' as const,
      requestedProvider: 'openai',
      requestedModel: 'gpt-4.1-mini',
      credentialRefId: null,
      credentialVersion: null,
    };
    await store.admitOperation(admission);
    const replayed = await store.admitOperation({ ...admission, slackMessageTs: '1000.0001', slackThreadTs: '1000.0001' });
    assert.deepEqual([replayed.slackMessageTs, replayed.slackThreadTs], [null, null], 'a replay does not rewrite the admitted row');

    await store.admitOperation({ ...admission, operationId: 'msg:C_USAGE:1000.0002', sourceId: 'msg:C_USAGE:1000.0002', slackMessageTs: '1000.0002' });
    await assert.rejects(
      store.admitOperation({ ...admission, operationId: 'msg:C_USAGE:1000.0002', sourceId: 'msg:C_USAGE:1000.0002', slackMessageTs: '1000.0003' }),
      /different work/,
    );
    await store.admitOperation({ ...admission, operationId: 'msg:C_USAGE:1000.0004', sourceId: 'msg:C_USAGE:1000.0004', slackMessageTs: '1000.0004' });
    const threaded = await store.admitOperation({ ...admission, operationId: 'msg:C_USAGE:1000.0004', sourceId: 'msg:C_USAGE:1000.0004', slackMessageTs: '1000.0004', slackThreadTs: '1000.0001' });
    assert.deepEqual([threaded.slackMessageTs, threaded.slackThreadTs], ['1000.0004', null], 'a row stored before the thread column accepts a replay that adds it');
    await store.admitOperation({ ...admission, operationId: 'msg:C_USAGE:1000.0005', sourceId: 'msg:C_USAGE:1000.0005', slackMessageTs: '1000.0005', slackThreadTs: '1000.0001' });
    await assert.rejects(
      store.admitOperation({ ...admission, operationId: 'msg:C_USAGE:1000.0005', sourceId: 'msg:C_USAGE:1000.0005', slackMessageTs: '1000.0005', slackThreadTs: '1000.0002' }),
      /different work/,
    );
    await assert.rejects(
      store.admitOperation({ ...admission, operationId: 'op_bad_ts', sourceId: 'op_bad_ts', slackMessageTs: 'not-a-ts' }),
      /Slack message timestamp is invalid/,
    );
  } finally {
    store.close();
  }
});

test('an existing usage database gains the Slack message columns, and its old rows read with none', () => {
  const db = openStateDb(':memory:');
  try {
    const original = new UsageStoreLogic(db);
    original.admitOperation({
      operationId: 'msg:C_USAGE:1000.0001',
      operationKind: 'interactive_turn',
      sourceId: 'msg:C_USAGE:1000.0001',
      startedAt: 1_000_000,
      installationId: 'installation_usage',
      workspaceId: 'T_USAGE',
      agentId: 'agent_usage',
      agentLabel: 'Usage profile',
      channelId: 'C_USAGE',
      channelLabel: 'usage-lab',
      conversationKind: 'named_channel',
      requestedProvider: 'openai',
      requestedModel: 'gpt-4.1-mini',
      credentialRefId: null,
      credentialVersion: null,
    });
    db.exec('ALTER TABLE usage_operations DROP COLUMN slack_message_ts');
    db.exec('ALTER TABLE usage_operations DROP COLUMN slack_thread_ts');

    const upgraded = new UsageStoreLogic(db);
    for (const name of ['slack_message_ts', 'slack_thread_ts']) {
      const column = db.all('PRAGMA table_info(usage_operations)').find((row) => row.name === name);
      assert.deepEqual([column?.type, column?.notnull, column?.dflt_value], ['TEXT', 0, null], `${name} added nullable, with no default`);
    }
    const operation = upgraded.getOperation('msg:C_USAGE:1000.0001')?.operation;
    assert.deepEqual([operation?.slackMessageTs, operation?.slackThreadTs], [null, null]);
  } finally {
    db.close();
  }
});

test('an interrupted native turn counts only its own observed reply tokens, including a late report and replay', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const runId = 'sub_native';
    const terminal = store.recordTerminal.bind(store);
    let original: RecordUsageTerminalInput;
    store.recordTerminal = input => terminal(original = input);
    const recorder = () => new InteractiveUsageRecorder({
      turn, assignment, requestedModel: assignment.model!, operationId: 'msg_native', executionId: 'exec_native',
      store, now: () => 4_000_000, engine: 'claude-code', billingRunId: () => runId,
    });
    const measurement = async () => (await store.getOperation('msg_native'))!.measurements[0]!;
    const stopped = recorder();
    await stopped.admit();
    await store.recordModelRequest(modelRequest('other', runId, null));
    await stopped.recordStopped();
    assert.equal((await measurement()).totalTokens, null);
    const request = { ...modelRequest('late', runId, null), provider: 'claude-code', outcome: 'stopped' as const };
    await store.recordModelRequest(request);
    await store.recordModelRequest(request);
    await terminal(original!);
    assert.equal((await measurement()).totalTokens, 1500);
    assert.equal((await measurement()).usageCompleteness, 'partial');
    assert.equal((await measurement()).estimateAmountMicros, null);
  } finally {
    store.close();
  }
});

test('two interrupted engine measurements cannot each take the same late request', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const runId = 'sub_shared';
    for (const id of ['one', 'two']) {
      const recorder = new InteractiveUsageRecorder({
        turn, assignment, requestedModel: assignment.model!, operationId: 'msg_' + id, executionId: 'exec_' + id,
        store, now: () => 4_000_000, engine: 'claude-code', billingRunId: () => runId,
      });
      await recorder.admit();
      await recorder.recordStopped();
    }
    await store.recordModelRequest({ ...modelRequest('late', runId, null), provider: 'claude-code', outcome: 'stopped' });
    for (const id of ['one', 'two']) {
      assert.equal((await store.getOperation('msg_' + id))!.measurements[0]!.totalTokens, null);
    }
  } finally {
    store.close();
  }
});
