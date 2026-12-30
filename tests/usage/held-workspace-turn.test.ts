import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { antigravityModelId } from '../../src/config/whole-turn-selection.ts';
import { openStateDb } from '../../src/state/node-state-db.ts';
import { attachStateDb } from '../../src/state/schema-lifecycle.ts';
import type { StateDb } from '../../src/state/state-db.ts';
import { notPriced } from '../../src/usage/pricing/estimate.ts';
import { UsageStateError, UsageStoreLogic } from '../../src/usage/store.ts';
import type { AdmitUsageOperationInput, RecordUsageTerminalInput } from '../../src/usage/types.ts';
import { shadowRunExecutionId } from '../../src/work/lifecycle.ts';
import type { RunId } from '../../src/work/types.ts';

const start = 1_800_000_000_000;
const runId = 'run_held' as RunId;
const operationId = 'msg:C1:1800000000.000000';
const admission: AdmitUsageOperationInput = {
  operationId, sourceId: operationId, operationKind: 'interactive_turn', runId, startedAt: start,
  installationId: 'installation_1', workspaceId: 'T1', channelId: 'C1', channelLabel: 'Team',
  conversationKind: 'named_channel', slackMessageTs: '1800000000.000000', slackThreadTs: '1799999999.000000',
  agentId: 'agent_reader', agentLabel: 'Reader', executionPrincipalId: 'agent_reader',
  requesterMembershipId: 'membership_2', modelSource: 'pinned',
  requestedProvider: 'antigravity', requestedModel: antigravityModelId, credentialRefId: null, credentialVersion: null,
};
const terminal: RecordUsageTerminalInput = {
  operationId, executionId: 'exec:' + operationId + ':antigravity',
  runExecutionId: shadowRunExecutionId(runId, 1), billingRunId: runId,
  status: 'completed', finishedAt: start + 100, observedAt: start + 100,
  requestedProvider: 'antigravity', requestedModel: antigravityModelId, providerRoute: 'antigravity',
  credentialRefId: null, credentialVersion: null, returnedProvider: 'google', returnedModel: antigravityModelId,
  inputTokens: 20, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 0, totalTokens: 28,
  usageCompleteness: 'complete', usageUnknownReason: null, ...notPriced(),
};
const later = { ...terminal, observedAt: start + 500, finishedAt: start + 500 };
const priced = {
  estimateCompleteness: 'complete', estimateAmountMicros: 1, estimateCurrency: 'USD',
  priceVersionId: 'price_1', priceUnknownReason: null,
} as const;
const other = { ...admission, operationId: 'other', sourceId: 'other', runId: 'run_other' };
const otherTerminal = {
  ...terminal, operationId: other.operationId, executionId: 'exec_other',
  runExecutionId: 'execution_other', billingRunId: other.runId,
};

function fixture(t: TestContext) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  let inside = false;
  const history: string[] = [];
  const tracked: StateDb = {
    get(sql, ...params) { history.push('get'); return db.get(sql, ...params); },
    all(sql, ...params) { history.push('all'); return db.all(sql, ...params); },
    run(sql, ...params) { history.push('write'); return db.run(sql, ...params); },
    exec(sql) { db.exec(sql); },
    transaction(fn) {
      return db.transaction(() => {
        inside = true;
        try { return fn(); } finally { inside = false; }
      });
    },
  };
  const store = new UsageStoreLogic(tracked, () => start + 1_000);
  const current = (allowed = true) => () => {
    assert.equal(inside, true);
    history.push('current');
    return allowed;
  };
  const recover = (report = terminal, expected = admission) =>
    store.reconcileWorkspaceTurn(expected, report, current());
  const unchanged = (check: () => void) => {
    const before = db.get('SELECT total_changes() AS n');
    check();
    assert.deepEqual(db.get('SELECT total_changes() AS n'), before);
  };
  return { db, store, history, current, recover, unchanged };
}

test('the original admission must still be unique and exact after the owner consulted the completion', t => {
  const { store, recover, unchanged } = fixture(t);
  unchanged(() => {
    assert.equal(store.hasWorkspaceTurnAdmission(admission), false);
    assert.equal(recover(), undefined);
    assert.equal(store.getOperation(operationId), undefined);
  });
  store.admitOperation(admission);
  unchanged(() => {
    assert.equal(store.hasWorkspaceTurnAdmission(admission), true);
    for (const change of [
      { installationId: 'another' }, { workspaceId: 'another' }, { channelId: 'another' },
      { agentId: 'another' }, { requesterMembershipId: 'another' }, { executionPrincipalId: 'another' },
      { sourceId: 'another' }, { startedAt: start + 1 }, { slackThreadTs: '1800000000.000001' },
      { catalogRevision: 'another' }, { channelLabel: 'Another' }, { requestedProvider: 'google' },
    ]) {
      const expected = { ...admission, ...change };
      assert.equal(store.hasWorkspaceTurnAdmission(expected), false);
      assert.equal(recover(terminal, expected), undefined);
    }
  });
  store.admitOperation({ ...other, runId, startedAt: start - 1 });
  assert.equal(store.getOperationByRunId(runId)?.operation.operationId, operationId);
  unchanged(() => {
    assert.equal(store.hasWorkspaceTurnAdmission(admission), false);
    assert.equal(recover(), undefined);
  });
});

test('a legacy or incomplete admission cannot be repaired even when ordinary replay tolerates it', t => {
  for (const change of [
    { slackMessageTs: null }, { slackThreadTs: null }, { runId: null }, { requesterMembershipId: null },
    { sourceId: 'not_the_job' }, { executionPrincipalId: null }, { requestedModel: 'other' },
    { credentialRefId: 'credential_1', credentialVersion: 1 },
  ]) {
    const { store, recover, unchanged } = fixture(t);
    const stored = { ...admission, ...change };
    store.admitOperation(stored);
    unchanged(() => {
      assert.equal(store.hasWorkspaceTurnAdmission(stored), false);
      assert.equal(store.hasWorkspaceTurnAdmission(admission), false);
      assert.equal(recover(), undefined);
    });
    if ('slackMessageTs' in change || 'slackThreadTs' in change) assert.equal(store.admitOperation(admission).status, 'admitted');
  }
});

test('the synchronous authority check guards both insertion and confirmation inside one transaction', t => {
  const { db, store, history, current, recover, unchanged } = fixture(t);
  store.admitOperation(admission);
  store.admitOperation(other);
  const unrelated = store.recordTerminal(otherTerminal);
  function refuse() {
    unchanged(() => {
      history.length = 0;
      assert.equal(store.reconcileWorkspaceTurn(admission, terminal, current(false)), undefined);
      assert.equal(history.filter(step => step === 'current').length, 1);
      assert.equal(store.reconcileWorkspaceTurn(admission, terminal, () => 1 as unknown as boolean), undefined);
      assert.throws(() => store.reconcileWorkspaceTurn(admission, terminal, () => { throw new Error('grant unavailable'); }),
        /grant unavailable/);
    });
  }
  refuse();
  history.length = 0;
  const before = Number(db.get('SELECT total_changes() AS n')?.n);
  assert.equal(recover(), 'recorded');
  assert.equal(Number(db.get('SELECT total_changes() AS n')?.n), before + 2);
  // Only the two writes follow the last check, with no pricing read or backfill.
  assert.deepEqual(history.slice(history.indexOf('current')), ['current', 'write', 'write']);
  const saved = store.getOperation(operationId)!;
  assert.equal(saved.operation.finishedAt, terminal.observedAt);
  assert.equal(saved.measurements.length, 1);
  assert.equal(saved.measurements[0]?.billingRunId, runId);
  assert.equal(saved.measurements[0]?.runExecutionId, terminal.runExecutionId);
  assert.equal(saved.measurements[0]?.estimateAmountMicros, null);
  assert.equal(saved.measurements[0]?.recordedAt, start + 1_000);
  refuse();
  unchanged(() => {
    assert.equal(store.hasWorkspaceTurnAdmission(admission), true);
    assert.equal(recover(later), 'existing');
    const reopened = new UsageStoreLogic(attachStateDb(db), () => start + 2_000);
    assert.equal(reopened.reconcileWorkspaceTurn(admission, later, () => true), 'existing');
    assert.deepEqual(reopened.getOperation(operationId), saved);
    assert.deepEqual(reopened.getOperation(other.operationId), unrelated);
  });
});

test('a failed operation update rolls back the terminal insert', t => {
  const { store, db, recover } = fixture(t);
  store.admitOperation(admission);
  const before = store.getOperation(operationId);
  db.exec("CREATE TRIGGER fail_update BEFORE UPDATE OF status ON usage_operations BEGIN SELECT RAISE(ABORT, 'update failed'); END");
  assert.throws(() => recover(), /update failed/);
  assert.deepEqual(store.getOperation(operationId), before);
});

test('a late original owner and a late observer preserve the first completed measurement', t => {
  for (const originalFirst of [true, false]) {
    const { store, unchanged, recover } = fixture(t);
    store.admitOperation(admission);
    if (originalFirst) store.recordTerminal(terminal);
    else assert.equal(recover(later), 'recorded');
    const saved = store.getOperation(operationId);
    unchanged(() => {
      if (originalFirst) assert.equal(recover(later), 'existing');
      else {
        assert.throws(() => store.recordTerminal(terminal), (e: unknown) =>
          e instanceof UsageStateError && e.code === 'usage_measurement_conflict');
        assert.deepEqual(store.recordTerminal(later), saved);
      }
      assert.equal(recover(), 'existing');
      assert.deepEqual(store.getOperation(operationId), saved);
    });
  }
});

test('partial, cache-only and unreported counts remain exact, including null and zero', t => {
  const absent = { inputTokens: null, outputTokens: null, totalTokens: null, cacheReadTokens: null, cacheWriteTokens: null };
  const unreported = { ...terminal, ...absent, usageCompleteness: 'not_reported', usageUnknownReason: 'usage_not_reported' } as const;
  for (const report of [
    terminal, unreported, { ...unreported, cacheReadTokens: 3 },
    { ...terminal, totalTokens: null, usageCompleteness: 'partial', usageUnknownReason: 'usage_partial' } as const,
    { ...terminal, returnedModel: null, returnedProvider: null },
  ]) {
    const { store, recover, unchanged } = fixture(t);
    store.admitOperation(admission);
    assert.equal(recover(report), 'recorded');
    unchanged(() => {
      assert.equal(recover({ ...report, finishedAt: later.finishedAt, observedAt: later.observedAt }), 'existing');
      assert.equal(recover({ ...report, cacheWriteTokens: report.cacheWriteTokens === 0 ? null : 0 }), undefined);
      assert.equal(recover({ ...report, cacheReadTokens: 99 }), undefined);
      assert.equal(recover({ ...report, returnedModel: report.returnedModel ? null : antigravityModelId,
        returnedProvider: report.returnedProvider ? null : 'google' }), undefined);
    });
  }
});

test('each measurement identity rules out a conflicting row, including a sibling of an exact terminal', t => {
  for (const key of ['operationId', 'executionId', 'runExecutionId', 'billingRunId'] as const) {
    for (const matching of [false, true]) {
      if (matching && key === 'executionId') continue; // The primary key already belongs to the exact terminal.
      const { store, recover, unchanged } = fixture(t);
      store.admitOperation(admission);
      store.admitOperation(other);
      if (matching) store.recordTerminal(terminal);
      store.recordTerminal({ ...otherTerminal, [key]: terminal[key] });
      unchanged(() => assert.equal(recover(), undefined, key));
    }
  }
});

test('a malformed proposed terminal cannot record a missing or substitute link, status or price', t => {
  const { store, recover, unchanged } = fixture(t);
  store.admitOperation(admission);
  const changes: Partial<RecordUsageTerminalInput>[] = [
    { operationId: 'another' }, { executionId: 'exec_other' }, { runExecutionId: null },
    { runExecutionId: shadowRunExecutionId(runId, 2) }, { billingRunId: null }, { billingRunId: 'run_other' },
    { billingRunId: 'bad link' }, { status: 'interrupted' }, { status: 'failed' },
    { providerRoute: 'google' }, { requestedProvider: 'google' }, { requestedModel: 'different' },
    { credentialRefId: 'credential_1', credentialVersion: 1 }, { returnedModel: null }, { returnedProvider: 'other' },
    { inputTokens: -1 }, { observedAt: start }, { observedAt: start - 1, finishedAt: start - 1 },
    { estimateCompleteness: 'unknown' }, { priceUnknownReason: 'pricing_dimension_unknown' }, priced,
  ];
  unchanged(() => {
    for (const change of changes) assert.equal(recover({ ...terminal, ...change }), undefined, JSON.stringify(change));
  });
});

test('existing conflicts never trigger the ordinary replay exceptions for estimates and missing billing links', t => {
  const changes: Partial<RecordUsageTerminalInput>[] = [
    { runExecutionId: null }, { billingRunId: null }, { billingRunId: 'run_other' },
    { estimateCompleteness: 'unknown' }, priced, { totalTokens: 29 }, { status: 'failed' }, { status: 'interrupted' },
  ];
  for (const change of changes) {
    const { store, recover, unchanged } = fixture(t);
    store.admitOperation(admission);
    const original = store.recordTerminal({ ...terminal, ...change });
    unchanged(() => {
      assert.equal(recover(), undefined);
      assert.deepEqual(store.getOperation(operationId), original);
    });
    if (change.billingRunId === null) {
      assert.equal(store.recordTerminal(terminal).measurements[0]?.billingRunId, runId);
      assert.equal(recover(later), 'existing');
    }
    if (change.estimateCompleteness === 'unknown') assert.deepEqual(store.recordTerminal(terminal), original);
  }
});
