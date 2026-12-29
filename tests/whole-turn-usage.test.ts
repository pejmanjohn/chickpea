import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import type { AgentDispatchResult } from '../src/slack/turn-driver.ts';
import { InteractiveUsageRecorder, type UsagePersistenceEvent } from '../src/usage/runtime-recorder.ts';
import { SqliteUsageStore } from '../src/usage/store.ts';
import { NOW, turnJob } from './fixtures/state-db/maintenance.ts';

function fixture(t: TestContext, requestedModel = 'google/gemini-4-neon') {
  const { turn, assignment } = turnJob('turn_usage');
  turn.actorMembershipId = 'member_requester';
  assignment.model = requestedModel;
  // Even if an assignment carried API attribution, a subscription measurement must omit it.
  assignment.modelCredential = {
    credentialRefId: 'stored_example', version: 2, providerId: requestedModel.split('/')[0]!,
    sourceKind: 'stored', label: 'Example', scopeLabel: null, unknownRotation: false,
  };
  const store = new SqliteUsageStore(':memory:', () => NOW + 1000);
  t.after(() => store.close());
  const events: UsagePersistenceEvent[] = [];
  const options = {
    turn, assignment, requestedModel, store, now: () => NOW + 1000,
    operationId: 'turn_usage', executionId: 'exec:turn_usage:1', runId: 'run_usage',
    platformEnv: scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation', USAGE_ESTIMATES: '1' },
      { installationId: 'installation_usage' }),
    onPersistence: (event: UsagePersistenceEvent) => events.push(event),
  };
  const result: AgentDispatchResult = {
    text: 'Synthetic answer', requestedModel, returnedModel: null, usageCompleteness: 'complete',
    reportedUsage: { inputTokens: 10, outputTokens: 8, cacheReadTokens: 3, totalTokens: 21 },
  };
  return { options, result, store, events };
}

test('Antigravity records one unpriced interactive measurement for the requester across delivery replay', async t => {
  const { options, result, store, events } = fixture(t);
  const plan = { ...options, engine: 'antigravity' as const, billingRunId: () => options.runId };
  const live = new InteractiveUsageRecorder(plan);
  await live.admit();
  live.linkRunExecution('execution_usage');
  await live.recordSuccess(result);

  const detail = await store.getOperationByRunId(options.runId);
  assert(detail);
  const { operation, measurements } = detail;
  assert.deepEqual([operation.installationId, operation.workspaceId, operation.agentId, operation.requesterMembershipId],
    ['installation_usage', options.turn.workspaceId, options.assignment.agentId, options.turn.actorMembershipId]);
  assert.deepEqual([operation.operationId, operation.runId, operation.status], [options.operationId, options.runId, 'completed']);
  assert.equal(measurements.length, 1);
  const [row] = measurements;
  assert(row);
  assert.deepEqual([row.executionId, row.runExecutionId, row.billingRunId], [options.executionId, 'execution_usage', options.runId]);
  for (const record of [operation, row]) {
    assert.deepEqual([record.requestedProvider, record.requestedModel, record.credentialRefId, record.credentialVersion],
      ['antigravity', 'gemini-4-neon', null, null]);
  }
  assert.deepEqual([row.providerRoute, row.returnedProvider, row.returnedModel], ['antigravity', null, null]);
  assert.deepEqual([row.inputTokens, row.outputTokens, row.cacheReadTokens, row.totalTokens], [10, 8, 3, 21]);
  assert.deepEqual([row.estimateCompleteness, row.estimateAmountMicros, row.estimateCurrency, row.priceVersionId],
    ['not_priced', null, null, null]);

  const replay = new InteractiveUsageRecorder({ ...plan, replaySettlementAt: NOW + 900 });
  await replay.admit();
  await replay.recordSuccess(result);
  assert.deepEqual(events.map(event => event.outcome), ['recorded', 'recorded', 'recorded', 'recorded']);
  assert.deepEqual(await store.getOperationByRunId(options.runId), detail);
});

test('an identified Gemini answer keeps the Antigravity route and the reported provider separately', async t => {
  const { options, result, store } = fixture(t);
  const recorder = new InteractiveUsageRecorder({ ...options, engine: 'antigravity' });
  await recorder.admit();
  await recorder.recordSuccess({ ...result, returnedModel: { provider: 'google', id: 'gemini-4-neon' } });
  const row = (await store.getOperation(options.operationId))?.measurements[0];
  assert(row);
  assert.deepEqual([row.providerRoute, row.returnedProvider, row.returnedModel], ['antigravity', 'google', 'gemini-4-neon']);
  assert.deepEqual([row.credentialRefId, row.estimateCompleteness, row.estimateAmountMicros], [null, 'not_priced', null]);
});

test('ordinary Gemini remains API priced and an existing Codex turn keeps its subscription attribution', async t => {
  for (const engine of [undefined, 'codex'] as const) {
    const { options, result, store } = fixture(t, engine ? 'openai/gpt-6.3-astra' : 'google/gemini-4-neon');
    const recorder = new InteractiveUsageRecorder({ ...options, ...(engine ? { engine } : {}) });
    await recorder.admit();
    await recorder.recordSuccess(result);
    const row = (await store.getOperation(options.operationId))?.measurements[0];
    assert(row);
    assert.deepEqual([row.providerRoute, row.credentialRefId, row.estimateCompleteness],
      engine ? ['codex', null, 'not_priced'] : ['google', 'stored_example', 'complete']);
  }
});
