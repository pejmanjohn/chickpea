import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { AgentRunError, type AgentInstanceHandle } from '@flue/runtime';
import type { WebClient } from '@slack/web-api';
import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME } from '../src/agents/names.ts';
import { keyedSubmissionId } from '../src/agents/turn-input.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import { installationObjectName } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, CreditsExhaustedError } from '../src/config/platform-funding.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { runningEngine } from '../src/routines/engine-execution.ts';
import { drainEngineStops } from '../src/routines/engine-stop.ts';
import { executeRoutineOccurrence } from '../src/routines/execution.ts';
import { routineTurn } from '../src/routines/prompt.ts';
import { settleExpiredRuns } from '../src/routines/recovery-store.ts';
import type { RoutineRpcRequest } from '../src/routines/types.ts';
import type { EngineLinkCall, EngineReport } from '../src/sandbox/native/engine-contract.ts';
import { localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { RoutineUsageRecorder, recordRoutineTerminalWithoutRecorder } from '../src/usage/runtime-recorder.ts';
import { CHANNEL, HOUR, START, WORKSPACE } from './helpers/agent-recipe-setup.ts';
import { fixture } from './helpers/engine-occurrence.ts';

const limit = { v: 1, kind: 'plan_limit' } as const;
const unknown = { state: 'unknown', seq: 1, responseId: '', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as const;
const partial = { seq: 1, responseId: 'msg_1', state: 'started',
  usage: { input: 2, output: 3, cacheRead: 5, cacheWrite: 7 } } as const;
const workspace = { credentialRefId: 'cred_workspace', version: 2, providerId: 'anthropic',
  sourceKind: 'environment' as const, label: 'Workspace key', scopeLabel: null, unknownRotation: false };

async function harness(t: TestContext, installationId?: string, engine: 'codex' | 'claude-code' = 'claude-code') {
  const f = await fixture(t, true, engine, installationId);
  const { stores, subject, plan, agent, payer } = f;
  const ports = localGatewayAppStores(stores);
  const { routines, usage } = ports;
  const posts: string[] = [];
  const updates: string[] = [];
  const stops: EngineLinkCall[] = [];
  let report: EngineReport | undefined;
  let spent = 1;
  let refusePost = false;
  const client = { chat: {
    async postMessage({ text }: { text: string }) {
      posts.push(text);
      if (refusePost) { refusePost = false; throw { data: { ok: false, error: 'not_in_channel' } }; }
      return { ok: true, channel: CHANNEL, ts: '1793620800.000123' };
    },
    async update({ text, ts }: { text: string; ts: string }) {
      assert.equal(ts, '1793620800.000123');
      updates.push(text);
      return { ok: true };
    },
  } } as unknown as WebClient;
  const env = { ...f.env, ENGINE: { idFromName: String, get: () => ({
    async engineLink(call: EngineLinkCall) {
      stops.push(call);
      return { ok: true, spent, report, installationId };
    },
  }) }, TAG_STATE: { getByName: () => stub } };
  const stub = {
    async routinesExecute(request: RoutineRpcRequest) {
      assert.ok(request.kind === 'engine_report');
      const { engineReportReply } = await import('../src/routines/engine-report.ts');
      return { ok: true, value: await engineReportReply(stores.routines, env, request) };
    },
  } as unknown as TagStateRpc;
  const initial = stores.routines.getRun(subject.occurrenceId)!;
  const envelope = initial.flueAgentEnvelope!;
  assert.ok(envelope.schemaVersion === 2);
  let at = START;
  let current = subject;
  const next = async (triggerSource: 'schedule' | 'once' = 'schedule') => {
    at += HOUR;
    const occurrenceId = 'run_' + at;
    const instanceId = installationObjectName(env, 'instance_' + at);
    const { routineId, routineVersion } = initial;
    await routines.createOccurrence({ routineId, routineVersion, runId: occurrenceId, idempotencyKey: occurrenceId,
      triggerSource, scheduledFor: at, queuedAt: at, deadlineAt: at + 60_000 });
    const { attempt, attemptId } = stores.routines.startAdmissionAttempt({
      occurrenceId, owner: 'test', invokeStartedAt: at, leaseUntil: at + 3000,
    });
    const submissionId = await keyedSubmissionId(CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME, instanceId, attemptId!);
    current = { ...subject, occurrenceId, attemptId: attemptId!, instanceId, submissionId };
    assert.equal(stores.routines.prepareAgentDispatch({
      occurrenceId, attempt, startedAt: at, resolvedAccessHash: initial.resolvedAccessHash!, resolvedAgentId: agent.id,
      resolvedAuthorityReceiptId: 'receipt', resolvedRunsAsMembershipId: payer, model: plan.model, traceId: occurrenceId,
      envelope: { ...envelope, attemptId: attemptId!, instanceId, idempotencyKey: attemptId!,
        message: { ...envelope.message, attributes: { ...envelope.message.attributes,
          occurrenceId, scheduledFor: String(at), triggerSource } } },
    }, true), 'started');
    stores.routines.recordAgentReceipt({ occurrenceId, attempt, at: at + 1,
      receipt: { submissionId, acceptedAt: new Date(at).toISOString() } });
  };
  const resolveCredential = t.mock.fn(async () => workspace);
  const deps = {
    now: () => at + 2, usageRecordingEnabled: true, usageStore: usage, workStore: ports.work,
    settingsStore: ports.settings, threadRecord: ports.config, modelRoleReader: ports.config,
    prepareMemoryLease: async () => async () => true, resolveCredential,
    resolveAccess: async () => ({
      config: { workspaceId: WORKSPACE, channelId: CHANNEL, agentId: agent.id, agent, model: plan.model,
        provider: 'anthropic', instructions: 'Read.', modelAttribution: { source: 'pinned' as const, providerId: 'anthropic' } },
      accessHash: initial.resolvedAccessHash!, botToken: 'fixture', botUserId: 'UBOT', client,
      actorMembershipId: payer, authorityReceiptId: 'receipt',
    }),
  };
  const reads = t.mock.fn();
  const run = async (result: 'limit' | 'error' | 'uncertain' | 'succeeded' | 'no_op' | 'lost' | 'interrupted', failure?: string) => {
    const { occurrenceId, submissionId } = current;
    report = result === 'interrupted' ? partial
      : result === 'limit' || result === 'uncertain' ? { ...unknown, refusal: limit } : unknown;
    const handle: AgentInstanceHandle = {
      id: current.instanceId, async dispatch() { assert.fail('reattachment dispatched again'); }, async abort() {},
      async read(_, options) {
        reads();
        if (result === 'lost') throw new DOMException('reader lost', 'AbortError');
        options?.onEvent?.({ type: 'message-started', submissionId, messageId: 'm' } as never);
        if (result === 'uncertain') options?.onEvent?.({ type: 'tool-input', toolName: 'write',
          toolCallId: 'w', messageId: 'm', input: {} } as never);
        if (failure) throw new AgentRunError({ outcome: 'failed', submissionId,
          cause: { type: 'operation_failed', message: 'Agent turn failed: ' + failure } });
        if (result !== 'succeeded' && result !== 'no_op') throw new Error('plan_limit');
        return { submissionId, uid: 'uid', text: '', data: { routineResult: [
          { outcome: result, message: result === 'succeeded' ? 'Report' : '' },
        ] }, metadata: { chickpea: { schemaVersion: 1, requestedModel: plan.model,
          returnedModel: { provider: 'anthropic', id: 'claude-sonnet-4-6' },
          usage: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5, totalTokens: 14 } } } };
      },
    };
    await executeRoutineOccurrence({ env, store: routines, occurrenceId, attempt: 1 }, { ...deps, handle });
    return stores.routines.getRun(occurrenceId)!;
  };
  return { ...f, initial, routines, usage, deps, next, run, reads, stub, stops, posts, updates, binding: env,
    refusePost: () => { refusePost = true; }, setReport: (r: EngineReport, count = 1) => { report = r; spent = count; },
    definition: () => stores.routines.getRoutine(initial.routineId)! };
}

for (const success of ['succeeded', 'no_op'] as const) {
  test('a manual and scheduled plan refusal share one notice, edited on ' + success, async t => {
    const h = await harness(t);
    const first = await h.run('limit');
    assert.equal(first.failureClass, 'spend_limited');
    assert.equal(h.state().refusal.kind, 'plan_limit');
    const stop = h.stops[0]!;
    assert.ok(stop.op === 'release' && stop.stop && stop.first.submissionId === h.state().firstJobId);
    assert.equal(first.noticeDeliveryStatus, 'delivered');
    await h.next();
    assert.equal((await h.run('limit')).failureClass, 'spend_limited');
    assert.deepEqual([h.definition().state, h.definition().consecutiveFailures], ['active', 0]);
    assert.equal(h.posts.length, 1);
    assert.match(h.posts[0]!, /this workspace is out of usage/);
    await h.next();
    const good = await h.run(success);
    assert.equal(good.status, success);
    assert.equal(h.updates.length, 1);
    assert.match(h.updates[0]!, /It skipped 2 runs/);
    assert.equal(h.deps.resolveCredential.mock.callCount(), 0);
    const detail = (await h.usage.getOperation(good.id))!;
    assert.equal(detail.measurements.length, 1);
    assert.deepEqual([detail.operation.requesterMembershipId, detail.operation.requestedProvider,
      detail.operation.credentialRefId, detail.measurements[0]!.providerRoute, detail.measurements[0]!.totalTokens,
      detail.measurements[0]!.estimateCompleteness], [h.payer, 'claude-code', null, 'claude-code', 14, 'not_priced']);
  });
}

test('a refused pause notice retries on the next limit and a one-shot completes', async t => {
  const h = await harness(t);
  h.refusePost();
  const first = await h.run('limit');
  assert.equal(first.failureClass, 'spend_limited');
  assert.equal(first.noticeDeliveryStatus, 'failed');
  await h.next();
  assert.equal((await h.run('limit')).failureClass, 'spend_limited');
  assert.equal(h.posts.length, 2);
  h.db.run("UPDATE routines SET trigger_kind = 'once'");
  await h.next('once');
  assert.equal((await h.run('limit')).failureClass, 'spend_limited');
  assert.equal(h.definition().state, 'completed');
});

test('uncertain write takes precedence over a real engine limit', async t => {
  const h = await harness(t);
  const run = await h.run('uncertain');
  assert.deepEqual(h.state().refusal, limit);
  assert.equal(run.failureClass, 'unknown_external_outcome');
  assert.equal(h.definition().pausedReason, 'unknown_external_outcome');
});

test('generic errors still count to three, without interpreting exception text or naming a workspace key', async t => {
  const h = await harness(t);
  for (let i = 1; i <= 3; i++) {
    if (i > 1) await h.next();
    const run = await h.run('error');
    assert.equal(run.failureClass, 'tool_failed');
    assert.equal(h.definition().consecutiveFailures, i);
    const { operation, measurements } = (await h.usage.getOperation(run.id))!;
    assert.deepEqual([operation.credentialRefId, measurements[0]?.credentialRefId, measurements[0]?.totalTokens], [null, null, null]);
  }
  assert.equal(h.definition().pausedReason, 'consecutive_failures');
});

test('the same engine usage operation survives a lost read and settlement replay and appears once in activity', async t => {
  const h = await harness(t);
  assert.equal((await h.run('lost')).status, 'running');
  const transition = t.mock.method(h.stores.routines, 'transitionRun', () => { throw new Error('lost observer'); });
  await assert.rejects(h.run('no_op'), /lost observer/);
  transition.mock.restore();
  assert.equal((await h.run('error')).status, 'no_op');
  const detail = (await h.usage.getOperation(h.initial.id))!;
  assert.equal(detail.measurements.length, 1);
  assert.deepEqual([detail.operation.operationKind, detail.operation.credentialRefId, detail.measurements[0]?.totalTokens],
    ['routine_run', null, 14]);
  const activity = await h.usage.listActivityAttributions({ from: START, to: START + HOUR });
  assert.deepEqual(activity.map(a => [a.operationId, a.model, a.estimateMicros]), [[h.initial.id, 'claude-code/claude-sonnet-4-6', null]]);
});

test('Stop recovers an interrupted first engine report once without the observer', async t => {
  const h = await harness(t);
  await h.run('lost');
  h.setReport(partial);
  h.control('pause');
  await drainEngineStops(h.stores.routines, h.binding, async () => {});
  await drainEngineStops(h.stores.routines, h.binding, async () => {});
  const detail = (await h.usage.getOperation(h.initial.id))!;
  assert.equal(detail.measurements.length, 1);
  const m = detail.measurements[0]!;
  assert.deepEqual([m.operationStatus, m.providerRoute, m.credentialRefId, m.usageCompleteness, m.totalTokens, m.estimateCompleteness],
    ['interrupted', 'claude-code', null, 'partial', 17, 'not_priced']);
});

test('a failed read recovers the first request count from exact cleanup and a late observer cannot count it twice', async t => {
  const h = await harness(t);
  const run = await h.run('interrupted');
  assert.equal(run.failureClass, 'tool_failed');
  const first = await h.usage.getModelRequest(h.state().firstJobId);
  assert.ok(first && first.purpose === 'reply');
  await h.usage.recordModelRequest({ ...first, purpose: first.purpose });
  const detail = (await h.usage.getOperation(run.id))!;
  assert.deepEqual(detail.measurements.map(m => [m.operationStatus, m.providerRoute, m.usageCompleteness, m.totalTokens]),
    [['failed', 'claude-code', 'partial', 17]]);
});

for (const [cause, reason, until] of [
  [{ kind: 'early_access_used', plansFromCents: 500 }, "has used this month's free tasks", 'once an Owner chooses a plan or when tasks reset.'],
  [{ kind: 'own_key_tasks_used' }, "has used this month's tasks", 'once an Owner upgrades the plan or when tasks reset.'],
  [{ kind: 'own_key_no_plan', plansFromCents: 500 }, 'needs a plan for tasks', 'once an Owner chooses a plan.'],
] as const) {
  for (const trigger of ['schedule', 'once', 'event']) test(cause.kind + ' posts one task notice for trigger ' + trigger, async t => {
    const h = await harness(t, 'scope_tasks');
    h.db.run('UPDATE routines SET trigger_kind = ? WHERE id = ?', trigger, h.initial.routineId);
    h.db.run('UPDATE routine_runs SET trigger_source = ? WHERE id = ?', trigger, h.initial.id);
    const postFee = t.mock.fn(NO_RUN_FEES.postFee);
    const charge = t.mock.fn(async () => {});
    configurePlatformFunding({
      ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
      admit: async () => assert.fail(), charge, postFee,
    });
    const refusal = new CreditsExhaustedError(cause).message;
    const run = await h.run('error', refusal);
    assert.deepEqual([run.status, run.failureClass, run.noticeDeliveryStatus], ['failed', 'spend_limited', 'delivered']);
    await h.run('error', refusal);
    assert.equal(h.posts.length, 1);
    assert.equal(h.reads.mock.callCount(), 1);
    assert.equal(charge.mock.callCount(), 0);
    assert.equal(postFee.mock.callCount(), 0);
    assert.equal(run.publicError, `This workspace ${reason}.`);
    const next = trigger === 'once' ? 'You can set it up again'
      : trigger === 'event' ? 'It takes new events again' : 'It runs again on schedule';
    const notice = h.posts[0]!;
    assert.ok(notice.includes(`It didn't run at 12:00 PM UTC because this workspace ${reason}. I can still chat. ${next} ${until}`), notice);
    assert.doesNotMatch(notice, /usage|credit|\$|price/i);
    if (trigger === 'once') {
      assert.equal(h.definition().state, 'completed');
      assert.doesNotMatch(notice, /paused|runs again|skip runs/);
    } else {
      assert.match(notice, /Until then I'll skip runs without posting again\./);
    }
  });
}

for (const trigger of ['schedule', 'event']) test('monthly hours settle the ' + trigger + ' run without a spend, retry or key fallback', async t => {
  const h = await harness(t);
  // The fixture has an attached receipt. Exercise each delivery kind without
  // enabling subscription admission for new triggers.
  h.db.run('UPDATE routines SET trigger_kind = ? WHERE id = ?', trigger, h.initial.routineId);
  h.db.run('UPDATE routine_runs SET trigger_source = ? WHERE id = ?', trigger, h.initial.id);
  const { prepareOccurrenceReports } = await import('../src/routines/engine-report.ts');
  const { occurrenceHost } = await import('../src/sandbox/native/engine-host.ts');
  const { claudeSource } = await import('./fixtures/workspace-source.ts');
  const { startCommand } = await import('./fixtures/engine-container.ts');
  const current = runningEngine(h.stores.routines, h.initial.id)!;
  const target = { ...current.target, attemptId: h.subject.attemptId };
  const reports = await prepareOccurrenceReports(h.stub, target);
  assert.ok(reports);
  const engineLink = t.mock.fn(async () => ({ ok: false, reason: 'capacity', monthlyHours: 123 } as const));
  const host = occurrenceHost(undefined, target, { ...reports, sandbox: { engineLink } });
  assert.ok(host.authorizeSource(claudeSource));
  const session = host.open();
  const { slackHarnessStream } = await import('../src/agents/slack-harness-stream.ts');
  const message = await slackHarnessStream({ api: 'anthropic-messages', provider: 'claude-code', id: host.turn.apiModel },
    new AbortController().signal, async () => {
      await session.exchange({ job: session.job, command: startCommand });
      return assert.fail('unexpected launch');
    }).result();
  assert.ok(message.errorMessage);
  const unspent = t.mock.fn();
  assert.equal(host.takeReport(unspent), undefined);
  assert.equal(unspent.mock.callCount(), 1);
  assert.equal(await prepareOccurrenceReports(h.stub, target), undefined);
  const lines: Record<string, unknown>[] = [];
  t.mock.method(console, 'error', (line: Record<string, unknown>) => {
    if (line.event === 'run.failed') lines.push(line);
  });
  const run = await h.run('error', message.errorMessage);
  assert.deepEqual(lines.map(l => [l.cause, l.engineRefusal]), [['monthly_hours', 'plan_limit']]);
  assert.deepEqual([run.status, run.failureClass], ['failed', 'spend_limited']);
  const reason = 'this workspace has used its 123 hours of subscription time this month. Subscription Agents run again on the 1st at 00:00 UTC. An Agent on an API key works now.';
  assert.equal(run.triggerSource, trigger);
  assert.deepEqual(h.stops, [], 'the first launch was refused');
  assert.equal(run.publicError, reason.replace(/^this /, 'This '));
  assert.ok(h.posts[0]!.includes('because ' + reason));
  assert.doesNotMatch(h.posts[0]!, /out of usage|usage is added/);
  if (trigger === 'schedule') {
    await h.next();
    await h.run('limit');
  }
  assert.equal(h.posts.length, 1);
  assert.equal(h.deps.resolveCredential.mock.callCount(), 0);
  assert.equal(engineLink.mock.callCount(), 1);
});

test('monthly words in an error cannot establish a routine limit without a confirmed refusal', async t => {
  const h = await harness(t);
  const run = await h.run('error', 'Slack worker failed (monthly_hours=1_5_0).');
  assert.equal(run.failureClass, 'tool_failed');
  assert.doesNotMatch(JSON.stringify(h.posts), /subscription time/);
});

test('only a current attempt can report a plan limit and an older store cannot acknowledge one', async t => {
  const h = await harness(t);
  const current = runningEngine(h.stores.routines, h.initial.id)!;
  const { prepareOccurrenceReports } = await import('../src/routines/engine-report.ts');
  const target = { ...current.target, attemptId: h.subject.attemptId };
  for (const value of [undefined, {}, { kind: 'engine_report', v: 2, status: 'ready' }]) {
    const old = { async routinesExecute() { return { ok: true, value }; } } as unknown as TagStateRpc;
    assert.equal(await prepareOccurrenceReports(old, target), undefined);
  }
  for (const wrong of [{ attemptId: 'stale' }, { submissionId: 'other' }, { occurrenceId: 'wrong' }]) {
    assert.equal(await prepareOccurrenceReports(h.stub, { ...target, ...wrong } as typeof target), undefined);
  }
  const reports = await prepareOccurrenceReports(h.stub, target);
  assert.ok(reports);
  assert.equal(reports.earlyRequestId, target.firstJobId);
  await reports.onPlanLimit();
  await reports.onPlanLimit();
  assert.deepEqual(h.state().refusal, limit);
  assert.equal(h.state().firstJobId, target.firstJobId);
  assert.equal(await prepareOccurrenceReports(h.stub, target), undefined);
  assert.doesNotMatch(JSON.stringify(h.stores.routines.listRuns()), /plan_limit|firstJobId/);
  assert.equal(settleExpiredRuns(h.stores.routines, START + 86_400_000), 1);
  assert.equal(h.stores.routines.getRun(h.initial.id)?.failureClass, 'spend_limited');
});

test('a subscription schedule refused at ordinary preparation neither dispatches nor admits the workspace key', async t => {
  const h = await harness(t);
  const routine = await h.add('routine_legacy');
  const { id: occurrenceId } = await h.manual(routine.id);
  h.db.run('UPDATE routine_runs SET engine_run_json = ? WHERE id = ?', JSON.stringify({
    v: 1, agentId: h.agent.id, runsAsMembershipId: h.payer,
  }), occurrenceId);
  const { attempt } = await h.routines.startAdmissionAttempt({ occurrenceId, owner: 'legacy', invokeStartedAt: START, leaseUntil: START + 1 });
  const dispatch = t.mock.fn(async () => ({ submissionId: 'forbidden', uid: 'forbidden', acceptedAt: new Date(START).toISOString() }));
  await executeRoutineOccurrence({ env: {}, store: h.routines, occurrenceId, attempt }, {
    ...h.deps,
    resolveAccess: async () => { const { actorMembershipId, ...access } = await h.deps.resolveAccess(); return access; },
    resolveModel: async () => ({ model: h.plan.model }), codingWorkspaceConfigured: async () => false,
    preparePrompt: async (run, routine) => ({
      turn: routineTurn(run, routine, {}), prompt: 'Read.', memoryEpoch: 1,
      validateMemoryLease: async () => true, confirmMemory: async () => {},
    }),
    handle: { id: 'ordinary', dispatch, async read() { throw new Error('refused'); }, async abort() {} },
  });
  assert.equal((await h.routines.getRun(occurrenceId))?.status, 'failed');
  assert.equal((await h.usage.getOperation(occurrenceId))?.operation.credentialRefId ?? null, null);
  assert.equal(dispatch.mock.callCount(), 0);
});

for (const engine of ['codex', 'claude-code'] as const) {
  test(engine + ' repair keeps direct work private, unpriced and idempotent when an interrupted request arrives late', async t => {
    const h = await harness(t);
    const operationId = h.initial.id;
    const executionId = 'exec:' + operationId;
    const store = h.usage;
    const model = engine === 'codex' ? 'openai/gpt-5.5' : h.plan.model;
    const recorder = new RoutineUsageRecorder({
      operationId, executionId, startedAt: START, agentId: h.agent.id, agentLabel: 'Reader',
      routineId: h.initial.routineId, routineLabel: 'Read', workspaceId: WORKSPACE, channelId: CHANNEL,
      conversationKind: 'direct_message', channelLabel: null, requestedModel: model, engine, store,
      credentialRefId: workspace.credentialRefId, credentialVersion: workspace.version,
    });
    await recorder.admit();
    const terminal = { operationId, executionId, store, status: 'interrupted' as const, at: START + 5,
      unknownReason: 'stream_interrupted' as const, billingRunId: h.subject.submissionId };
    assert.equal(await recordRoutineTerminalWithoutRecorder(terminal), true);
    for (let i = 0; i < 2; i++) await request(h, engine);
    assert.equal(await recordRoutineTerminalWithoutRecorder(terminal), true);
    const detail = (await store.getOperation(operationId))!;
    assert.deepEqual(detail.measurements.map(m => [m.providerRoute, m.totalTokens, m.usageCompleteness,
      m.estimateCompleteness, m.credentialRefId, m.credentialVersion]), [[engine, 9, 'partial', 'not_priced', null, null]]);
    assert.deepEqual(await store.listActivityAttributions({ from: START, to: START + HOUR }), []);
  });
}

function request(h: Awaited<ReturnType<typeof harness>>, engine: 'claude-code' | 'codex') {
  return h.usage.recordModelRequest({
    requestId: 'req_1', attemptId: 'req_1', runId: h.subject.submissionId, agentId: h.agent.id, installationId: 'local',
    provider: engine, model: engine === 'codex' ? 'gpt-5.5' : 'claude-sonnet-4-6', purpose: 'reply', fundingSource: 'customer',
    outcome: 'stopped', finishedAt: START + 5, inputTokens: 6, outputTokens: { total: 3, reasoning: null },
    cacheReadTokens: 0, cacheWriteTokens: { total: 0, oneHour: null }, priceUnknownReason: 'price_unknown',
    priceVersionId: null, listPriceUsdMicros: null, providerCostUsdMicros: null,
    providerResponseId: null, providerInferenceGeo: null, providerServiceTier: null,
  });
}

test('a later refusal keeps known usage from an earlier paid step without claiming a complete total', async t => {
  const h = await harness(t);
  await request(h, 'claude-code');
  const run = await h.run('limit');
  const detail = (await h.usage.getOperation(run.id))!;
  assert.deepEqual(detail.measurements.map(m => [m.operationStatus, m.usageCompleteness, m.totalTokens, m.estimateCompleteness]),
    [['failed', 'partial', 9, 'not_priced']]);
});

for (const seq of [1, 5]) {
  test('Stop recovers a second spend at permit ' + seq + ' even without the observer', async t => {
    const h = await harness(t);
    await h.run('lost');
    await request(h, 'claude-code');
    h.setReport({ ...partial, seq }, 2);
    h.control('pause');
    await drainEngineStops(h.stores.routines, h.binding, async () => {});
    const id = h.state().firstJobId + ':2';
    const recovered = await h.usage.getModelRequest(id);
    assert.equal(recovered?.providerResponseId, partial.responseId);
    assert.ok(recovered?.purpose === 'reply');
    await h.usage.recordModelRequest({ ...recovered, purpose: 'reply', attemptId: 'late_observer' });
    const detail = (await h.usage.getOperation(h.initial.id))!;
    assert.deepEqual(detail.measurements.map(m => [m.totalTokens, m.usageCompleteness, m.estimateCompleteness]),
      [[26, 'partial', 'not_priced']]);
  });
}

for (const engine of ['claude-code', 'codex'] as const) {
  test(engine + ' hosted settlement charges before posting, skips no-op and never repeats a delivered fee', async t => {
    const installationId = 'scope_billing';
    const h = await harness(t, installationId, engine);
    const rows = new Map<string, string>();
    const results: string[] = [];
    configurePlatformFunding({
      ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
      admit: async () => assert.fail(), charge: async () => assert.fail(),
      postFee: async post => {
        assert.equal(post.installationId, installationId);
        assert.equal(h.posts.length, rows.size, 'charge before the Slack call');
        const key = 'fee:' + post.runId + ':' + post.tier;
        const kind = rows.has(key) ? 'duplicate' : 'posted';
        results.push(kind);
        rows.set(key, post.agentId!);
        return { kind };
      },
    });
    const failure = t.mock.method(h.stores.routines, 'transitionRun', () => { throw new Error('lost acknowledgement'); });
    await assert.rejects(h.run('succeeded'), /lost acknowledgement/);
    failure.mock.restore();
    assert.equal((await h.run('succeeded')).status, 'succeeded');
    assert.equal(h.posts.length, 1);
    assert.deepEqual(results, ['posted']);
    assert.deepEqual([...rows], [['fee:' + h.subject.submissionId + ':task', h.agent.id]]);
    await h.next();
    assert.equal((await h.run('no_op')).status, 'no_op');
    await h.next();
    assert.deepEqual(results, ['posted']);
    h.refusePost();
    assert.equal((await h.run('succeeded')).status, 'failed');
    assert.deepEqual(results, ['posted', 'posted']);
  });
}

const hostedKinds = ['route_changed', 'member_inactive', 'agent_changed', 'renewal_failed', 'capacity'] as const;

test('a standalone occurrence accepts none of the hosted refusal reports', async t => {
  const h = await harness(t);
  const { prepareOccurrenceReports } = await import('../src/routines/engine-report.ts');
  const current = runningEngine(h.stores.routines, h.initial.id)!;
  const reports = await prepareOccurrenceReports(h.stub, { ...current.target, attemptId: h.subject.attemptId });
  assert.ok(reports);
  for (const kind of hostedKinds) {
    await assert.rejects(reports.onRefusal(kind), { reason: 'engine_report_unavailable' });
    assert.equal(h.state().refusal, undefined);
  }
});

for (const reason of [...hostedKinds, 'plan_limit'] as const) {
  test('recovery preserves ' + reason + ' and accounts for any last spend', async t => {
    const h = await harness(t, 'scope_recovery');
    const { prepareOccurrenceReports } = await import('../src/routines/engine-report.ts');
    const current = runningEngine(h.stores.routines, h.initial.id)!;
    const reports = await prepareOccurrenceReports(h.stub, { ...current.target, attemptId: h.subject.attemptId });
    assert.ok(reports);
    if (reason === 'plan_limit') await reports.onPlanLimit();
    else await reports.onRefusal(reason);
    const lines: Record<string, unknown>[] = [];
    t.mock.method(console, 'error', (line: Record<string, unknown>) => {
      if (line.event === 'run.failed') lines.push(line);
    });
    const run = await h.run('interrupted');
    assert.deepEqual(lines.map(l => [l.cause, l.engineRefusal, l.stage]), [['engine_' + reason, reason, 'model']]);
    assert.equal(h.state().refusal.kind, reason);
    if (reason === 'capacity') {
      assert.equal(run.failureClass, 'capacity_limited');
      assert.deepEqual(h.stops, []);
      assert.deepEqual(await h.routines.listUnreportedOperatorIncidents(), []);
      assert.match(h.posts[0]!, /The workspace's subscription was busy, so this run was skipped\. The next run/);
      const previous = 'Both subscription sessions were busy, so this run was skipped.';
      h.db.run('UPDATE routine_runs SET public_error = ? WHERE id = ?', previous, run.id);
      assert.equal(h.stores.routines.getRun(run.id)?.publicError, previous);
    } else {
      assert.equal(h.stops.length, 1);
      assert.ok(h.stops[0]?.op === 'release' && h.stops[0].stop);
      assert.equal((await h.usage.getModelRequest(current.target.firstJobId))?.providerResponseId, partial.responseId);
    }
  });
}

test('capacity opens no incident even when the observer loses the settlement', async t => {
  const h = await harness(t, 'scope_recovery');
  const { prepareOccurrenceReports } = await import('../src/routines/engine-report.ts');
  const current = runningEngine(h.stores.routines, h.initial.id)!;
  const reports = await prepareOccurrenceReports(h.stub, { ...current.target, attemptId: h.subject.attemptId });
  await reports!.onRefusal('capacity');
  const lines: Record<string, unknown>[] = [];
  t.mock.method(console, 'error', (line: Record<string, unknown>) => {
    if (line.event === 'run.failed') lines.push(line);
  });
  assert.equal(settleExpiredRuns(h.stores.routines, START + 86_400_000), 1);
  assert.deepEqual(lines.map(l => [l.cause, l.engineRefusal, l.stage]), [['engine_capacity', 'capacity', 'model']]);
  assert.equal(h.stores.routines.getRun(h.initial.id)?.failureClass, 'capacity_limited');
  assert.deepEqual(await h.routines.listUnreportedOperatorIncidents(), []);
});
