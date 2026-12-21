import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

import {
  MAX_DEPENDENCY_RETRY_AFTER_MS,
  retryableDependencyRetryAfterMs,
} from '../src/slack/transport/types.ts';
import { useOfflineEngineLaneForTests } from './fixtures/engine-binding.ts';
import { admissionAgentInstance } from '../src/slack/admission-agent-wake.ts';
import * as batchModule from '../src/config/turn-read-batch.ts';
import { prepareAtHandoff } from '../src/slack/engine-admission.ts';
import { drainAlarmTurnJobs } from '../src/slack/alarm-turn-drain.ts';
import {
  carriedGatewayIdentity,
  resetIdentityVerificationsForTests,
  seedGatewayIdentity,
  turnJobRunSpeaker,
} from '../src/slack/installation-execution.ts';
import { slackTurnExecutor } from '../src/slack/turn-executor-flag.ts';
import { queuedTurnFunding } from '../src/slack/turn-payer.ts';
import { removeEndedReceipts } from '../src/slack/turn-executor.ts';
import {
  startRelayAlarmMetrics,
  type RelayAlarmMetrics,
} from '../src/observability/runtime-latency.ts';
import {
  deliverDueStopNotices,
  isTurnJobStopRefusal,
  TURN_STOP_HOLD_RETRY_MS,
  TurnJobStoreLogic,
  turnJobGate,
  turnStopThreadKey,
} from '../src/slack/turn-jobs.ts';
import {
  boundedStopCall,
  receiveAlarmExecutorStop,
  STOP_NOTICE_DELIVERY_TIMEOUT_MS,
  StopAbortFence,
} from '../src/slack/runner-stops.ts';
import type { TurnSteeringRequest, TurnStopNotice } from '../src/slack/turn-job-types.ts';
import { isWebConversationId } from '../src/slack/web-conversation-id.ts';
import {
  BUILD_WEB_CONVERSATION_LEVEL,
  closedInteractionCleanup,
  isWebTurnRefusal,
  logWebTurnNotRunnable,
  logWebTurnRefused,
  runnerBeginView,
  webTurnSupport,
  webWaitOpen,
  WEB_CONVERSATION_SUPPORT_RETRY_MS,
  WEB_CONVERSATION_SUPPORT_WAIT_MS,
  WEB_TURN_NEEDS_LEVEL,
} from '../src/slack/web-conversation-support.ts';
import { slackAgentThreadKey } from '../src/slack/thread-key.ts';
import { WebTurnUnstaged } from '../src/slack/flue-dispatch.ts';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { reportInteractiveDelivery } from '../src/config/hosted-activity.ts';
import { installationOwnershipOf, installationScopeOf } from '../src/config/installation-scope.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { ResidencyHold, storeResidencyHoldMs } from '../src/state/residency-hold.ts';
import { turnJob as maintenanceTurnJob } from './fixtures/state-db/maintenance.ts';
import { createAgentAskCollector } from '../src/slack/agent-asks.ts';
import { givenUpRecoveryText } from '../src/usage/run-settlement.ts';

// What the transplanted turn executor imports for stop records.
const stopGlobals = {
  isTurnJobStopRefusal, TURN_STOP_HOLD_RETRY_MS, turnJobGate, removeEndedReceipts, queuedTurnFunding,
  webTurnSupport, WEB_CONVERSATION_SUPPORT_RETRY_MS, logWebTurnNotRunnable, webWaitOpen, WebTurnUnstaged,
  isWebTurnRefusal, logWebTurnRefused, isWebConversationId,
};

// Execute the production RPC methods and alarm helper, not a copy of their
// scheduling logic. The complete Worker is also exercised by verify:cf-smoke;
// this isolated seam lets us set exact alarm times and inject storage failures.
const source = ts.createSourceFile(
  'cloudflare.ts',
  readFileSync(new URL('../src/cloudflare.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);
const stateClass = source.statements.find((node) =>
  ts.isClassDeclaration(node) && node.name?.text === 'TagStateStore');
assert.ok(stateClass && ts.isClassDeclaration(stateClass));
const methodNames = [
  'enqueueTurn', 'admitSlackTurn', 'afterSlackAdmission', 'resumeTurnAfterOAuth', 'slackInstallationRecoveryRetry',
  'maintainWork', 'armAlarmNoLaterThan', 'setAlarmNoLaterThan', 'admissionWakeAt', 'runnerMode', 'keepWarmTickAt',
  'testRunModelAccessBind', 'hold', 'configReadTurnBatch',
];
const methods = methodNames.map((name) => {
  const method = stateClass.members.find((member) =>
    ts.isMethodDeclaration(member) && member.name.getText(source) === name);
  assert.ok(method, `production method ${name} exists`);
  return method.getText(source);
});
const batchDeclaration = source.statements.find((node) =>
  ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) =>
    declaration.name.getText(source) === 'RELAY_BATCH_WINDOW_MS'));
assert.ok(batchDeclaration);
const keepWarmDeclarations = ['KEEP_WARM_WINDOW_MS', 'KEEP_WARM_TICK_MS', 'RETENTION_SWEEP_INTERVAL_MS'].map((name) => {
  const declaration = source.statements.find((node) =>
    ts.isVariableStatement(node) && node.declarationList.declarations.some((candidate) =>
      candidate.name.getText(source) === name));
  assert.ok(declaration, `production ${name} exists`);
  return declaration.getText(source);
}).join('\n');
// The alarm runs each job through the shared turn executor; evaluate that
// production function beside it so the same injected collaborators apply.
const executorSource = ts.createSourceFile(
  'turn-executor.ts',
  readFileSync(new URL('../src/slack/turn-executor.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);
const executorFunction = executorSource.statements.find((node) =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'executeTurnJob');
assert.ok(executorFunction);
const executorCode = executorFunction.getText(executorSource).replace(/^export /, '');
// The alarm builds the executor's turn-row port from its own stores; evaluate
// that production function beside the alarm too.
const portFunction = source.statements.find((node) =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'alarmTurnJobsPort');
assert.ok(portFunction);
const portCode = portFunction.getText(source);
const compiled = ts.transpileModule(
  `${batchDeclaration.getText(source)}\n${keepWarmDeclarations}\nclass AlarmProbe { ${methods.join('\n')} }\nAlarmProbe`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

type Result = { ok: true; value: unknown } | { ok: false; error: { code: string } };
type Probe = {
  configGetAgentFunding(id: string): Promise<Result>;
  stateReadBatch(reads: object[]): Promise<Result[]>;
  configReadTurnBatch(id: string, reads: object[]): Promise<Result[]>;
  env: object;
  ctx: { storage: { getAlarm(): Promise<number | null>; setAlarm(at: number): Promise<void> } };
  call: (callback: (stores: unknown) => unknown) => Result;
  enqueueTurn(job: object): Promise<Result>;
  admitSlackTurn(input: object): Promise<Result>;
  resumeTurnAfterOAuth(taskId: string, continuationId: string): Promise<Result>;
  slackInstallationRecoveryRetry(workspaceId: string): Promise<Result>;
  maintainWork(at: number): Promise<Result>;
  testRunModelAccessBind(instanceId: string, submissionId: string): Promise<Result>;
};
const ProbeClass = vm.runInNewContext(compiled.replace("import('./config/turn-read-batch.ts')", 'Promise.resolve(batchModule)'), {
  Promise, batchModule,
  Date,
  ResidencyHold,
  storeResidencyHoldMs,
  emitResidencyHold: () => undefined,
  oauthResumeTurnJobId: (id: string) => `oauthresume:${id}`,
  slackTurnExecutor: (env: Record<string, unknown>) => slackTurnExecutor(env, {}),
}) as new () => Probe;
const NOW = 1_800_000_000_000;
const BATCH_MS = 250;
/** The keep-warm tick (src/cloudflare.ts): a person's turn handed to its runner arms the alarm this far ahead. */
const KEEP_WARM_TICK_MS = 20_000;
const RUNNER_ENV = { SLACK_THREAD_RUNNER: {} };
const executors = [
  { name: 'runner executor', env: RUNNER_ENV, admissionWake: NOW },
  { name: 'alarm executor', env: { ...RUNNER_ENV, SLACK_TAG_TURN_EXECUTOR: 'alarm' }, admissionWake: NOW + BATCH_MS },
  { name: 'no runner binding', env: {}, admissionWake: NOW + BATCH_MS },
];
const entryPoints: Array<{
  name: string; invoke(probe: Probe): Promise<Result>; inactive: unknown; admission: boolean;
}> = [
  { name: 'new turn', invoke: (probe) => probe.enqueueTurn({ id: 'new' }), inactive: null, admission: true },
  {
    name: 'canonical admission', invoke: (probe) => probe.admitSlackTurn({ turnJob: { id: 'new', turn: {} } }),
    inactive: { claimed: false }, admission: true,
  },
  {
    name: 'OAuth resume', invoke: (probe) => probe.resumeTurnAfterOAuth('task', 'continuation'),
    inactive: false, admission: true,
  },
  {
    name: 'installation recovery', invoke: (probe) => probe.slackInstallationRecoveryRetry('workspace'),
    inactive: 0, admission: false,
  },
  { name: 'work maintenance', invoke: (probe) => probe.maintainWork(NOW), inactive: false, admission: false },
];

function fixture(initialAlarm: number | null, result?: Result, env: object = RUNNER_ENV) {
  const probe = new ProbeClass();
  probe.env = env;
  let alarm = initialAlarm;
  let persisted = false;
  const writes: number[] = [];
  probe.call = (callback) => {
    if (result) return result;
    const value = callback({
      turnJobs: {
        enqueue() {},
        resumeAfterOAuth: () => true,
        runnerView: () => ({ status: 'pending', executor: 'alarm' }),
        dispatchableNow: () => undefined,
        retrySlackInstallationRecovery: () => 1,
        hasPending: () => true,
      },
      work: { purgeContent() {} },
      presentations: { maintain() {} },
      sweepWebChatFiles: () => 0,
      slack: { admitCanonical: () => ({ claimed: true, admission: {} }) },
    });
    persisted = true;
    return { ok: true, value };
  };
  probe.ctx = { storage: {
    async getAlarm() { return alarm; },
    async setAlarm(at) {
      assert.equal(persisted, true, 'work must be persisted before its alarm');
      writes.push(at);
      alarm = at;
    },
  } };
  return { probe, writes, alarm: () => alarm };
}

for (const entry of entryPoints) {
  for (const executor of executors) {
    for (const [label, initial] of [
      ['missing', null], ['later retry', NOW + 120_000], ['100 ms', NOW + 100],
      ['window-end', NOW + BATCH_MS], ['due now', NOW], ['overdue', NOW - 100],
    ] as const) {
      test(`${entry.name} respects its wake policy for a ${label} alarm (${executor.name})`, async (context) => {
        context.mock.method(Date, 'now', () => NOW);
        const { probe, writes, alarm } = fixture(initial, undefined, executor.env);
        assert.equal((await entry.invoke(probe)).ok, true);
        const wake = entry.admission ? executor.admissionWake : NOW + BATCH_MS;
        const expected = entry.name === 'work maintenance' && initial !== null
          ? initial
          : Math.min(initial ?? Infinity, wake);
        assert.equal(alarm(), expected);
        assert.deepEqual(writes, initial === expected ? [] : [expected]);
      });
    }
  }

  test(`${entry.name} does not arm an alarm after a failed store operation`, async () => {
    const failure: Result = { ok: false, error: { code: 'store_unavailable' } };
    const { probe, writes } = fixture(null, failure);
    assert.equal(await entry.invoke(probe), failure);
    assert.deepEqual(writes, []);
  });

  test(`${entry.name} rejects if its durable alarm write fails`, async (context) => {
    context.mock.method(Date, 'now', () => NOW);
    const { probe } = fixture(null);
    probe.ctx.storage.setAlarm = async () => { throw new Error('alarm write failed'); };
    await assert.rejects(entry.invoke(probe), /alarm write failed/);
  });

  test(`${entry.name} awaits the durable alarm write before returning`, async (context) => {
    context.mock.method(Date, 'now', () => NOW);
    const { probe } = fixture(null);
    let release!: () => void;
    const pendingWrite = new Promise<void>((resolve) => { release = resolve; });
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    probe.ctx.storage.setAlarm = async () => { signalStarted(); await pendingWrite; };
    let returned = false;
    const invocation = entry.invoke(probe).then(() => { returned = true; });
    try {
      assert.equal(await Promise.race([
        started.then(() => 'write started'),
        invocation.then(() => 'RPC returned early'),
      ]), 'write started');
      assert.equal(returned, false);
    } finally {
      release();
    }
    await invocation;
    assert.equal(returned, true);
  });

  if (entry.inactive !== null) {
    test(`${entry.name} leaves the alarm unchanged when no work became runnable`, async () => {
      const { probe, writes } = fixture(null, { ok: true, value: entry.inactive });
      assert.equal((await entry.invoke(probe)).ok, true);
      assert.deepEqual(writes, []);
    });
  }
}

for (const { withPendingTurn, testRun } of [
  { withPendingTurn: false, testRun: false },
  { withPendingTurn: true, testRun: false },
  { withPendingTurn: true, testRun: true },
]) {
  const name = testRun
    ? 'the pending-turn drain ending looks again in 10 seconds while a test run is not erased'
    : `the ${withPendingTurn ? 'pending-turn' : 'empty-turn'} drain ending preserves a concurrent new turn's alarm`;
  test(name, async (context) => {
    context.mock.method(Date, 'now', () => NOW);
    const alarmMethods = ['alarm', 'drainRelayAlarm', 'deliverStopNotices'].map((name) => {
      const method = stateClass.members.find((member) =>
        ts.isMethodDeclaration(member) && member.name.getText(source) === name);
      assert.ok(method, `production method ${name} exists`);
      return method.getText(source);
    });
    const alarmCode = ts.transpileModule(
      `${batchDeclaration.getText(source)}\n${keepWarmDeclarations}\n${executorCode}\n${portCode}\nclass AlarmProbe { boot = { call() {} };\n${methods.join('\n')}\n${alarmMethods.join('\n')} }\nAlarmProbe`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    const { probe: storageProbe, alarm, writes } = fixture(null, undefined, {});
    const relayAlarmRecords: object[] = [];
    const AlarmProbe = vm.runInNewContext(alarmCode, {
      ...stopGlobals,
      Date,
      ResidencyHold,
      storeResidencyHoldMs,
      emitResidencyHold: () => undefined,
      setTimeout,
      clearTimeout,
      AbortController,
      drainAlarmTurnJobs,
      ALARM_TURN_BUDGET_MS: 60_000,
      ALARM_TURN_HARD_CAP_MS: 120_000,
      ALARM_PENDING_PER_THREAD: 4,
      ALARM_ADMISSION_RECHECK_MS: 2_000,
      ALARM_YIELD_REARM_MS: 1_000,
      retryableDependencyRetryAfterMs,
      MAX_DEPENDENCY_RETRY_AFTER_MS,
      MAX_TURN_DRAIN_BATCH: 25,
      RELAY_RETRY_BACKOFF_MS: 1000,
      console: { warn() {} },
      startRelayAlarmMetrics: () => ({ outcome: 'idle', jobsRun: 0, jobsSettled: 0, jobsRetained: 0, longestJobMs: 0 }),
      emitRelayAlarm: (metrics: object) => relayAlarmRecords.push(metrics),
      createPlatformProductTelemetry: () => ({}),
      localSettingsStore: () => ({}),
      localGatewayAppStores: () => ({ config: { getAgentFunding: () => ({ kind: 'ordinary' }) } }),
      armUnfinishedAgentAppMoves: async () => undefined,
      localUsageStore: () => ({}),
      localAgentAskDispatcher: () => undefined,
      localFrontDeskDispatcher: () => undefined,
      localSlackPresentationState: () => ({}),
      runTurn: async () => { throw new Error('the preflight fails first'); },
      startEarlyJudgment: () => undefined,
      drainGatewayInbox: async () => false,
      drainLedgerRuns: async () => ({}),
      drainSlackInteractionCleanups: async () => {},
      drainTerminalPresentationRepairs: async () => ({}),
      drainCloudflareScheduleActions: async () => ({}),
      // A new turn can arrive while the receipt delivery awaits Slack.
      drainCloudflareManagementReceipts: async () => {
        if (!testRun) await storageProbe.enqueueTurn({ id: 'during-drain' });
      },
      drainCloudflareBoardOutbox: async () => undefined,
      runDriverRetryDelayMs: (_drain: object, retryDelay: number) => retryDelay,
      slackTurnExecutor: () => 'alarm',
      sandboxTurnReaders: () => () => [],
      slackAgentThreadKey: () => 'pending-thread',
      effectiveTurnSlackInstallationId: () => 'workspace',
      turnJobRunSpeaker,
      normalizeSlackInstallationExecutionError: () => ({
        retryable: true, retryAfterMs: 120_000, reasonCode: 'rate_limited',
      }),
      recordSlackInstallationUnavailable() {},
      earliestDefined: (...values: Array<number | undefined>) =>
        values.filter((value): value is number => value !== undefined).sort((a, b) => a - b)[0],
    }) as new () => Probe & {
      stores: object;
      alarm(): Promise<void>;
      createAlarmIdentityResolver(): object;
    };
    const drainingProbe = new AlarmProbe();
    drainingProbe.ctx = storageProbe.ctx;
    (drainingProbe as unknown as { env: object }).env = {};
    // Class fields the method-only probe does not carry.
    (drainingProbe as unknown as { carriedAlarmTurns: Map<string, string> }).carriedAlarmTurns = new Map();
    (drainingProbe as unknown as { stopAborts: StopAbortFence }).stopAborts = new StopAbortFence();
    drainingProbe.createAlarmIdentityResolver = () => async () => { throw new Error('rate limited'); };
    drainingProbe.stores = {
      management: { cleanupRetention() {}, nextOutboxDueAt: () => NOW + 120_000 },
      turnJobs: {
        listPendingByThread: () => withPendingTurn ? [{ turn: {}, progress: {}, assignment: {} }] : [],
        hasPending: () => withPendingTurn,
        hasPendingSlackInteractionCleanup: () => false,
        hasHandoffs: () => false,
        newestEnqueuedAt: () => undefined,
      },
      gatewayInbox: { hasPending: () => false, nextPendingDueAt: () => undefined },
      testRuns: { hasUnerased: () => testRun, nextDueAt: (now: number) => testRun ? now + 10_000 : undefined, eraseExpired: () => 0 },
    };
    let passes = 0;
    (drainingProbe as unknown as { testRuns(): Promise<{ pass(): Promise<unknown> }> }).testRuns =
      async () => ({ pass: async () => { passes += 1; } });
    // The unerased run is work already persisted, as the arriving turn is in the other cases.
    if (testRun) storageProbe.call(() => null);
    await drainingProbe.alarm();
    assert.equal(passes, testRun ? 1 : 0);
    const wake = testRun ? NOW + 10_000 : NOW + BATCH_MS;
    assert.equal(alarm(), wake);
    assert.deepEqual(writes, [wake]);
    assert.equal(relayAlarmRecords.length, 1);
    assert.equal(
      (relayAlarmRecords[0] as { outcome?: string }).outcome,
      withPendingTurn ? 'drained' : 'idle',
    );
    assert.equal((relayAlarmRecords[0] as { jobsListed?: number }).jobsListed, withPendingTurn ? 1 : 0);
    assert.equal((relayAlarmRecords[0] as { rearmed?: boolean }).rearmed, true);
  });
}

test('a model request whose submission unerased an erased test run arms the alarm now; any other binding leaves it', async (context) => {
  context.mock.method(Date, 'now', () => NOW);
  const cases: Array<[binding: { runtimePlan?: unknown; reopened?: true } | undefined, value: unknown, armed: number | null]> = [
    [{ reopened: true }, null, NOW],
    [{ runtimePlan: { plan: 1 } }, { runtimePlan: { plan: 1 } }, null],
    [{}, null, null],
    [undefined, null, null],
  ];
  for (const [binding, value, armed] of cases) {
    const probe = new ProbeClass();
    probe.env = RUNNER_ENV;
    let alarm: number | null = null;
    probe.call = (callback) => ({ ok: true, value: callback({ testRuns: { bindModelAccess: () => binding } }) });
    probe.ctx = { storage: { getAlarm: async () => alarm, setAlarm: async (at) => { alarm = at; } } };
    // Through JSON: the probe's objects come from another realm.
    assert.deepEqual(JSON.parse(JSON.stringify(await probe.testRunModelAccessBind('instance', 'sub_1'))), { ok: true, value });
    assert.equal(alarm, armed, JSON.stringify(binding));
  }
});

type AlarmJob = {
  id: string; attempts: number; turn: Record<string, unknown>; assignment: object;
  progress: object; dispatchReceipt?: { submissionId: string; acceptedAt?: string };
  dispatchEnvelope?: object;
  /** The executor column: absent is `alarm`. */
  executor?: 'handoff' | 'runner';
};

type RunnerAdmission = { id: string; threadKey: string; payload: unknown };

/** The production alarm() with in-memory stores and a scripted runTurn. */
async function alarmHarness(initial: AlarmJob[], hooks: {
  onInboxDrain?: (
    count: number,
    jobs: Map<string, AlarmJob>,
    onAdmitted?: () => void,
  ) => void | Promise<void>;
  /** Holds this runner admission until the returned promise settles. */
  admissionGate?: (admission: RunnerAdmission) => Promise<void> | undefined;
  /**
   * The SLACK_TAG_TURN_EXECUTOR Worker var; unset is the default (runner).
   * `alarm` is the emergency fallback that keeps new turns on the alarm.
   */
  executorVar?: string;
  /** The Worker has no SLACK_THREAD_RUNNER binding. */
  noRunnerBinding?: boolean;
  /** Rejects this runner admission (the hand-off stays unconfirmed). */
  failAdmission?: (admission: RunnerAdmission) => boolean;
  /** The runner refuses this admission (its presentation import failed). */
  refuseAdmission?: (admission: RunnerAdmission) => boolean;
  /** Runs while a turn is being admitted to its runner. */
  onRunnerAdmit?: (id: string, jobs: Map<string, AlarmJob>) => void;
  /** Runs as the alarm starts its other due work (the ledger drain). */
  beforeChores?: () => void;
  /** Runs inside the alarm's receipt delivery (its other due work). */
  duringChores?: (jobs: Map<string, AlarmJob>, admit: () => Promise<void>) => Promise<void>;
  /** The store's stop aborts in flight (a class field the probe does not carry). */
  stopAborts?: StopAbortFence;
  /** When the store's newest person's turn row was enqueued, read when the instance starts cold. */
  newestEnqueuedAt?: number;
} = {}) {
  const { AgentObservationYield, AgentPromptFailure } = await import('../src/slack/flue-dispatch.ts');
  const { alarmYieldIsFree } = await import('../src/slack/alarm-turn-drain.ts');
  const alarmMethods = [
    'armAlarmNoLaterThan', 'setAlarmNoLaterThan', 'alarm', 'drainRelayAlarm', 'dispatchToRunners', 'admitToRunner', 'showStatusAtHandoff', 'wakeAgentAtHandoff',
    'engineBackground', 'dispatchingWhile', 'deliverStopNotices', 'keepWarmTickAt', 'hold',
  ].map((name) => {
    const method = (stateClass as ts.ClassDeclaration).members.find((member) =>
      ts.isMethodDeclaration(member) && member.name.getText(source) === name);
    assert.ok(method, `production method ${name} exists`);
    return method.getText(source);
  });
  const alarmCode = ts.transpileModule(
    `${executorCode}\n${portCode}\nclass AlarmProbe { boot = { call() {} };\n${alarmMethods.join('\n')} }\nAlarmProbe`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const jobs = new Map(initial.map((job) => [job.id, job]));
  const record = {
    jobs,
    attemptWrites: [] as Array<[string, number]>,
    activeWork: [] as Array<[string, boolean]>,
    recovery: [] as string[],
    events: [] as string[],
    replayTexts: [] as unknown[],
    codingSeeds: [] as unknown[],
    alarmAt: null as number | null,
    relayAlarms: [] as RelayAlarmMetrics[],
    admissions: [] as RunnerAdmission[],
    admitting: 0,
    maxAdmitting: 0,
  };
  const alarmOwned = (job: AlarmJob) => job.executor === undefined;
  let inboxDrains = 0;
  const AlarmProbe = vm.runInNewContext(alarmCode, {
    ...stopGlobals,
    Date, setTimeout, clearTimeout, AbortController, Promise,
    ResidencyHold, storeResidencyHoldMs, emitResidencyHold: () => undefined,
    prepareAtHandoff, admissionAgentInstance, CHICKPEA_SLACK_AGENT_BINDING: 'AGENT',
    wakeSlackAgentObject: async () => undefined,
    MAX_TURN_DRAIN_BATCH: 16,
    RUNNER_DISPATCH_MAX_PAGES: 16,
    slackTurnExecutor: (env: Record<string, unknown>) => slackTurnExecutor(env, {}),
    sandboxTurnReaders: () => () => [],
    installationOwnershipOf,
    webTurnSupport,
    isWebConversationId,
    logWebTurnNotRunnable,
    threadRunnerStub: (_env: unknown, threadKey: string) => ({
      async admit(admission: RunnerAdmission) {
        assert.equal(admission.threadKey, threadKey, 'each turn goes to its own thread runner');
        record.admitting += 1;
        record.maxAdmitting = Math.max(record.maxAdmitting, record.admitting);
        try {
          await hooks.admissionGate?.(admission);
        } finally {
          record.admitting -= 1;
        }
        if (hooks.failAdmission?.(admission)) throw new Error('runner unavailable');
        if (hooks.refuseAdmission?.(admission)) {
          return { admitted: false, refused: 'presentation_import_failed' };
        }
        record.admissions.push(admission);
        hooks.onRunnerAdmit?.(admission.id, jobs);
        return { admitted: true };
      },
    }),
    MAX_TURN_ATTEMPTS: 2,
    MAX_POST_DISPATCH_ATTEMPTS: 8,
    RELAY_RETRY_BACKOFF_MS: 2_000,
    KEEP_WARM_WINDOW_MS: 600_000,
    KEEP_WARM_TICK_MS: 20_000,
    RETENTION_SWEEP_INTERVAL_MS: 300_000,
    ALARM_TURN_BUDGET_MS: 40,
    ALARM_TURN_HARD_CAP_MS: 400,
    ALARM_PENDING_PER_THREAD: 4,
    ALARM_ADMISSION_RECHECK_MS: 2,
    ALARM_YIELD_REARM_MS: 1_000,
    retryableDependencyRetryAfterMs,
    MAX_DEPENDENCY_RETRY_AFTER_MS,
    givenUpRecoveryText,
    AgentObservationYield,
    AgentPromptFailure,
    alarmYieldIsFree,
    drainAlarmTurnJobs,
    startRelayAlarmMetrics,
    emitRelayAlarm: (metrics: RelayAlarmMetrics) => record.relayAlarms.push({ ...metrics }),
    console: { warn() {}, error() {}, info() {} },
    createPlatformProductTelemetry: () => ({ capture() {} }),
    localSettingsStore: () => ({}),
    localGatewayAppStores: () => ({ config: { getAgentFunding: () => ({ kind: 'ordinary' }) } }),
    armUnfinishedAgentAppMoves: async () => undefined,
    localUsageStore: () => ({}),
    localSlackPresentationState: () => ({}),
    settlementFailureFacts: () => [],
    drainGatewayInbox: async (_stores: unknown, _env: unknown, onAdmitted?: () => void) => {
      inboxDrains += 1;
      await hooks.onInboxDrain?.(inboxDrains, jobs, onAdmitted);
      return false;
    },
    drainLedgerRuns: async () => { hooks.beforeChores?.(); return {}; },
    drainSlackInteractionCleanups: async () => { record.events.push('tick:cleanups'); },
    drainTerminalPresentationRepairs: async () => ({}),
    drainCloudflareScheduleActions: async () => {
      record.events.push('tick:schedule');
      return {};
    },
    drainCloudflareBoardOutbox: async () => { record.events.push('tick:board'); },
    drainCloudflareManagementReceipts: async () => {
      record.events.push('tick:receipts');
      await hooks.duringChores?.(jobs, async () => {
        await (probe as unknown as { armAlarmNoLaterThan(at: number): Promise<void> })
          .armAlarmNoLaterThan(Date.now() + 250);
      });
    },
    runDriverRetryDelayMs: (_drain: object, retryDelay: number) => retryDelay,
    slackAgentThreadKey: (turn: { thread: string }) => turn.thread,
    StateStoreUnavailable: class StateStoreUnavailable extends Error {},
    effectiveTurnSlackInstallationId: () => 'workspace',
    turnJobRunSpeaker,
    carriedGatewayIdentity,
    verifySlackInstallationTurnAccess: async () => {},
    replayTextForTurnProgress: () => 'Pull request #12 is already open',
    recordDeliveredSlackAgentMessage() {},
    createAgentAskCollector,
    installationScopeOf,
    reportInteractiveDelivery,
    localAgentAskDispatcher: () => undefined,
    localFrontDeskDispatcher: () => undefined,
    earliestDefined: (...values: Array<number | undefined>) =>
      values.filter((value): value is number => value !== undefined).sort((a, b) => a - b)[0],
    startEarlyJudgment: () => undefined,
    runTurn: async (_turn: unknown, _assignment: unknown, _env: unknown, options: {
      turnId: string; replayText?: string; replayTerminalResult?: string;
      observationSignal?: AbortSignal; onObservationStarted?: () => void;
      onDelivered?: () => void;
      flueDispatch?: { dispatchReceipt?: object };
      codingTaskStarted?: boolean;
    }) => {
      if (options.replayTerminalResult === 'failure') {
        record.events.push(`recovery-notice:${options.turnId}`);
        options.onDelivered?.();
        return;
      }
      record.events.push(`start:${options.turnId}`);
      if (options.turnId.startsWith('long')) {
        record.replayTexts.push(options.replayText);
        record.codingSeeds.push(options.codingTaskStarted);
        options.onObservationStarted?.();
        const signal = options.observationSignal!;
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        record.events.push(`yield:${options.turnId}`);
        throw new AgentObservationYield();
      }
      options.onDelivered?.();
      record.events.push(`delivered:${options.turnId}`);
    },
  }) as new () => {
    stores: object; env: object; ctx: object; alarm(): Promise<void>;
    createAlarmIdentityResolver(): unknown;
  };
  const probe = new AlarmProbe();
  probe.env = {
    ...(hooks.noRunnerBinding ? {} : { SLACK_THREAD_RUNNER: {} }),
    ...(hooks.executorVar === undefined ? {} : { SLACK_TAG_TURN_EXECUTOR: hooks.executorVar }),
  };
  (probe as unknown as { carriedAlarmTurns: Map<string, string> }).carriedAlarmTurns = new Map();
  (probe as unknown as { admissionsSeen: number }).admissionsSeen = 0;
  (probe as unknown as { firstHandoffs: Set<string> }).firstHandoffs = new Set();
  (probe as unknown as { stopAborts: StopAbortFence }).stopAborts = hooks.stopAborts ?? new StopAbortFence();
  probe.ctx = { storage: {
    async getAlarm() { return record.alarmAt; },
    async setAlarm(at: number) { record.alarmAt = at; },
  } };
  probe.createAlarmIdentityResolver = () => async () => ({ client: {} });
  probe.stores = {
    management: { cleanupRetention() {}, nextOutboxDueAt: () => undefined },
    turnJobs: {
      listPendingByThread: (input: { executor?: string; dispatchedOnly?: boolean }) => {
        assert.equal(input.executor, 'alarm', 'the alarm never lists runner rows');
        return [...jobs.values()]
          .filter((job) => alarmOwned(job) && (!input.dispatchedOnly || job.dispatchEnvelope))
          .map((job) => structuredClone(job));
      },
      hasPending: (lane = 'legacy') =>
        lane === 'legacy' && [...jobs.values()].some(alarmOwned),
      hasPendingSlackInteractionCleanup: () => false,
      newestEnqueuedAt: () => hooks.newestEnqueuedAt,
      // Same contract as TurnJobStoreLogic.listDispatchable (tested there).
      listDispatchable: (input: { limit: number }) => {
        const threads = new Set<unknown>();
        return [...jobs.values()].filter((job) => {
          if (job.executor === 'runner' || threads.has(job.turn.thread) ||
              threads.size >= input.limit) return false;
          threads.add(job.turn.thread);
          return alarmOwned(job) && !job.dispatchEnvelope;
        }).map((job) => structuredClone(job));
      },
      assignRunner(id: string) {
        const job = jobs.get(id);
        if (!job || !alarmOwned(job)) return false;
        job.executor = 'handoff';
        return true;
      },
      confirmRunner(id: string) {
        const job = jobs.get(id);
        if (job?.executor === 'handoff') job.executor = 'runner';
      },
      listHandoffs: () => [...jobs.values()].filter((job) => job.executor === 'handoff')
        .map((job) => structuredClone(job)),
      hasHandoffs: () => [...jobs.values()].some((job) => job.executor === 'handoff'),
      recordAttempt(id: string, attempts: number) {
        record.attemptWrites.push([id, attempts]);
        jobs.get(id)!.attempts = attempts;
      },
      markDelivered(id: string) {
        jobs.delete(id);
        return [];
      },
      markRecoveryRequired(id: string) { record.recovery.push(id); },
      markError(id: string) { record.recovery.push(id); jobs.delete(id); },
      recordInteractionIntent() {},
    },
    slack: {
      setActiveWork(key: string, _id: string, active: boolean) {
        record.activeWork.push([key, active]);
      },
      isCodingActiveWork: (key: string) => key === 'coding',
      endTurn: (id: string, turnJobs: { markDelivered(id: string): unknown }) => turnJobs.markDelivered(id),
    },
    gatewayInbox: { hasPending: () => false, nextPendingDueAt: () => undefined },
    testRuns: { hasUnerased: () => false, nextDueAt: () => undefined, eraseExpired: () => 0 },
    presentations: { get: (runId: string) => ({ runId, projectionVersion: 3 }) },
    config: {
      getWorkspaceInstallation: (workspaceId: string) => ({
        workspaceId, transportMode: 'gateway', gatewayBindingId: 'binding_alarm', botUserId: 'U_ALARM_BOT',
      }),
    },
  };
  return { probe, record };
}

function channelJob(id: string, thread: string): AlarmJob {
  return { id, attempts: 0, turn: { thread }, assignment: {}, progress: {} };
}

function longCodingJob(id: string, attempts: number, acceptedAt: string): AlarmJob {
  return {
    id, attempts, turn: { interactionIntent: { disposition: 'work' }, thread: 'coding' },
    assignment: {}, progress: {}, dispatchEnvelope: { instanceId: 'agent' },
    dispatchReceipt: { submissionId: `submission_${id}`, acceptedAt },
  };
}

test('a long turn yields at the alarm budget without spending attempts while new messages run', async () => {
  const { probe, record } = await alarmHarness(
    [longCodingJob('long', 3, new Date().toISOString())],
    {
      executorVar: 'alarm',
      onInboxDrain: (count, jobs) => {
        // A channel mention lands while the coding turn is observing.
        if (count === 2) {
          jobs.set('new', {
            id: 'new', attempts: 0, turn: { thread: 'channel' }, assignment: {}, progress: {},
          });
        }
      },
    },
  );
  const before = Date.now();
  await probe.alarm();
  const after = Date.now();
  const turnEvents = record.events.filter((event) => !event.startsWith('tick:'));
  assert.deepEqual(turnEvents, ['start:long', 'start:new', 'delivered:new', 'yield:long'],
    'the new message is answered while the long turn is still observing');
  assert.ok(record.alarmAt !== null && record.alarmAt >= before + 1_000 &&
    record.alarmAt <= after + 1_000,
  'a yield re-arms promptly rather than with the error backoff');
  assert.deepEqual(record.replayTexts, [undefined],
    'a dispatched, unsettled turn reattaches to its reply instead of replaying progress');
  const [yieldedAlarm] = record.relayAlarms;
  assert.equal(record.relayAlarms.length, 1);
  assert.equal(yieldedAlarm!.yielded, true, 'relay_alarm reports the budget yield');
  assert.equal(yieldedAlarm!.jobsListed, 1);
  assert.equal(yieldedAlarm!.groups, 2, 'the thread admitted mid-drain counts');
  assert.equal(yieldedAlarm!.jobsRun, 2);
  assert.equal(yieldedAlarm!.jobsSettled, 1);
  assert.equal(yieldedAlarm!.jobsRetained, 1, 'the yielded turn stays pending for reattachment');
  assert.ok(yieldedAlarm!.longestJobMs <= yieldedAlarm!.turnsMs);
  assert.equal(yieldedAlarm!.jobsCarried, 0);
  assert.deepEqual(record.codingSeeds, [true],
    'a reattached coding turn starts its observation from the quiet-worker cadence');

  // A 155-minute coding turn yields many times; none of them spends its budget.
  for (let index = 0; index < 12; index += 1) {
    record.alarmAt = null;
    await probe.alarm();
  }
  assert.equal(record.jobs.get('long')?.attempts, 3);
  assert.deepEqual(record.attemptWrites.filter(([id]) => id === 'long').at(-1), ['long', 3]);
  assert.deepEqual(record.recovery, []);
  assert.deepEqual(record.activeWork.filter(([key]) => key === 'coding'), [],
    'the running turn keeps its active work');
  assert.equal(record.events.filter((event) => event === 'yield:long').length, 13);
});

test('due receipts and schedule actions run while a long turn observes, before it yields', async () => {
  const { probe, record } = await alarmHarness(
    [longCodingJob('long', 0, new Date().toISOString())],
    { executorVar: 'alarm' },
  );
  await probe.alarm();
  const yieldAt = record.events.indexOf('yield:long');
  const receiptsAt = record.events.indexOf('tick:receipts');
  const scheduleAt = record.events.indexOf('tick:schedule');
  assert.ok(receiptsAt > record.events.indexOf('start:long') && receiptsAt < yieldAt,
    'a management receipt armed mid-drain is delivered without waiting for the budget');
  assert.ok(scheduleAt >= 0 && scheduleAt < yieldAt);
  const boardAt = record.events.indexOf('tick:board');
  assert.ok(boardAt > receiptsAt && boardAt < yieldAt, 'a Work Board post armed mid-drain goes out beside the receipts');
});

test('a submission past its durability stops yielding for free and ends with the recovery notice', async () => {
  const stale = new Date(Date.now() - 4 * 60 * 60_000).toISOString();
  const { probe, record } = await alarmHarness([longCodingJob('long', 6, stale)], { executorVar: 'alarm' });
  await probe.alarm();
  assert.equal(record.jobs.get('long')?.attempts, 7, 'the yield counts as an attempt');
  assert.deepEqual(record.activeWork, [['coding', false]]);
  await probe.alarm();
  assert.deepEqual(record.events.filter((event) => !event.startsWith('tick:')), [
    'start:long', 'yield:long', 'start:long', 'yield:long', 'recovery-notice:long',
  ]);
  assert.equal(record.jobs.has('long'), false, 'the exhausted turn is terminal');
});

test('by default the alarm hands new turns to their thread runners without running them', async () => {
  const { probe, record } = await alarmHarness([
    { ...channelJob('a1', 'thread-a'), runId: 'run-a1' } as AlarmJob,
    channelJob('a2', 'thread-a'),
    channelJob('b1', 'thread-b'),
  ], {});
  await probe.alarm();
  assert.deepEqual(record.events.filter((event) => !event.startsWith('tick:')), [],
    'the alarm executes nothing it handed over');
  // Independent threads can finish their opening writes in either order.
  const rows = record.admissions.map(({ id, threadKey }) => [id, threadKey]);
  assert.deepEqual(rows.slice(0, 2).sort(), [['a1', 'thread-a'], ['b1', 'thread-b']]);
  assert.deepEqual(rows.slice(2), [['a2', 'thread-a']], 'the next page follows both first admissions');
  assert.equal(JSON.stringify(record.admissions.find(row => row.id === 'a1')!.payload),
    JSON.stringify({ presentation: { runId: 'run-a1', projectionVersion: 3 } }),
    'the runner receives the presentation as the state store holds it');
  assert.deepEqual([...record.jobs.values()].map((job) => job.executor), ['runner', 'runner', 'runner']);
  assert.equal(record.relayAlarms.at(-1)!.jobsDispatched, 3);
  assert.equal(record.alarmAt, null, 'nothing is left for the alarm to wake for');
});

// Defects caught: a hand-off that drops this store's fresh verification (the
// runner asks Slack again before its first status), and one that invents an
// identity this store never verified.
test("a hand-off carries the gateway bot identity this store verified within the window, and none without one", async () => {
  resetIdentityVerificationsForTests();
  try {
    const unverified = await alarmHarness([channelJob('u1', 'thread-u')], {});
    await unverified.probe.alarm();
    assert.equal(JSON.stringify(unverified.record.admissions[0]!.payload), '{}',
      'nothing verified here: the runner verifies for itself');

    const gatewayIdentity = {
      workspaceId: 'workspace', bindingId: 'binding_alarm', botUserId: 'U_ALARM_BOT', expiresAt: Date.now() + 30_000,
    };
    seedGatewayIdentity(gatewayIdentity);
    const verified = await alarmHarness([{ ...channelJob('v1', 'thread-v'), runId: 'run-v1' } as AlarmJob], {});
    await verified.probe.alarm();
    assert.deepEqual(JSON.parse(JSON.stringify(verified.record.admissions[0]!.payload)), {
      presentation: { runId: 'run-v1', projectionVersion: 3 },
      gatewayIdentity,
    });
  } finally {
    resetIdentityVerificationsForTests();
  }
});

test('SLACK_TAG_TURN_EXECUTOR=alarm keeps new turns on the alarm and hands nothing to runners', async () => {
  const { probe, record } = await alarmHarness(
    [channelJob('a1', 'thread-a'), channelJob('b1', 'thread-b')],
    { executorVar: 'alarm' },
  );
  await probe.alarm();
  assert.deepEqual(record.admissions, [], 'the emergency fallback dispatches nothing');
  assert.deepEqual(record.events.filter((event) => !event.startsWith('tick:')),
    ['start:a1', 'delivered:a1', 'start:b1', 'delivered:b1'],
    'the alarm executes both threads itself');
  assert.equal(record.jobs.size, 0);
  assert.equal(record.relayAlarms.at(-1)!.jobsDispatched, 0);
});

test('a Worker without the runner binding executes new turns on the alarm', async () => {
  const { probe, record } = await alarmHarness(
    [channelJob('a1', 'thread-a')],
    { noRunnerBinding: true },
  );
  await probe.alarm();
  assert.deepEqual(record.admissions, []);
  assert.deepEqual(record.events.filter((event) => !event.startsWith('tick:')),
    ['start:a1', 'delivered:a1']);
});

test('legacy alarm rows admitted before the runner default drain on the alarm; the rest go to runners', async () => {
  // Rows from before the flip: one the alarm had already dispatched to Flue
  // (it reattaches and finishes it) and one it had not started (a runner takes it).
  const legacyDispatched: AlarmJob = {
    ...channelJob('legacy-dispatched', 'thread-a'),
    dispatchEnvelope: { instanceId: 'agent' },
    dispatchReceipt: { submissionId: 'submission_legacy', acceptedAt: new Date().toISOString() },
  };
  const { probe, record } = await alarmHarness(
    [legacyDispatched, channelJob('legacy-pending', 'thread-b'), channelJob('fresh', 'thread-c')],
  );
  await probe.alarm();
  assert.deepEqual(record.events.filter((event) => !event.startsWith('tick:')),
    ['start:legacy-dispatched', 'delivered:legacy-dispatched']);
  assert.deepEqual(record.admissions.map(({ id }) => id), ['legacy-pending', 'fresh']);
  assert.equal(record.jobs.has('legacy-dispatched'), false, 'the legacy turn is settled by the alarm');
  assert.equal(record.relayAlarms.at(-1)!.jobsDispatched, 2);
});

test('the default runner executor pages through more threads than one listing holds', async () => {
  const jobs = Array.from({ length: 40 }, (_, index) => channelJob(`t${index}`, `thread-${index}`));
  const { probe, record } = await alarmHarness(jobs, {});
  await probe.alarm();
  assert.equal(record.admissions.length, 40);
  assert.equal(record.relayAlarms.at(-1)!.jobsDispatched, 40);
});

test('the default runner executor finishes turns the alarm already dispatched, then hands the thread over', async () => {
  const dispatched: AlarmJob = {
    ...channelJob('old', 'thread-a'),
    dispatchEnvelope: { instanceId: 'agent' },
    dispatchReceipt: { submissionId: 'submission_old', acceptedAt: new Date().toISOString() },
  };
  const { probe, record } = await alarmHarness(
    [dispatched, channelJob('next', 'thread-a'), channelJob('other', 'thread-b')],
    {},
  );
  await probe.alarm();
  assert.deepEqual(record.admissions.map(({ id }) => id), ['other'],
    'a thread whose alarm turn is in flight keeps its later rows for now');
  assert.deepEqual(record.events.filter((event) => !event.startsWith('tick:')),
    ['start:old', 'delivered:old'], 'the alarm reattaches only to its own dispatched turn');
  record.alarmAt = null;
  await probe.alarm();
  assert.deepEqual(record.admissions.map(({ id }) => id), ['other', 'next']);
});

test('the default runner executor keeps an unconfirmed hand-off first in its thread and admits it again', async () => {
  let failing = true;
  const { probe, record } = await alarmHarness(
    [channelJob('first', 'thread-a'), channelJob('second', 'thread-a')],
    { failAdmission: ({ id }) => failing && id === 'first' },
  );
  const before = Date.now();
  await probe.alarm();
  assert.deepEqual(record.admissions, []);
  assert.equal(record.jobs.get('first')!.executor, 'handoff', "the row is the runner's; the alarm never runs it");
  assert.ok(record.alarmAt !== null && record.alarmAt >= before + 2_000, 'a failed hand-off retries with the backoff');
  assert.deepEqual(record.events.filter((event) => !event.startsWith('tick:')), []);
  failing = false;
  record.alarmAt = null;
  await probe.alarm();
  assert.deepEqual(record.admissions.map(({ id }) => id), ['first', 'second'],
    "the lost hand-off is admitted before its thread's next row");
  assert.deepEqual([...record.jobs.values()].map((job) => job.executor), ['runner', 'runner']);
});

test('the default runner executor hands a message admitted mid-drain to its runner while an alarm turn observes', async () => {
  const { probe, record } = await alarmHarness(
    [longCodingJob('long', 0, new Date().toISOString())],
    {
      onInboxDrain: (count, jobs) => {
        if (count === 2) jobs.set('new', channelJob('new', 'channel'));
      },
    },
  );
  await probe.alarm();
  assert.deepEqual(record.admissions.map(({ id }) => id), ['new']);
  assert.deepEqual(record.events.filter((event) => !event.startsWith('tick:')), ['start:long', 'yield:long'],
    "the new message never waits for, or runs beside, the alarm's own turn");
});

test('an OAuth continuation already handed to a thread runner is admitted there again', async (context) => {
  context.mock.method(Date, 'now', () => NOW);
  const resumeMethods = [
    'resumeTurnAfterOAuth', 'admitToRunner', 'showStatusAtHandoff', 'wakeAgentAtHandoff', 'armAlarmNoLaterThan', 'setAlarmNoLaterThan', 'admissionWakeAt', 'runnerMode',
  ].map((name) => {
    const method = stateClass.members.find((member) =>
      ts.isMethodDeclaration(member) && member.name.getText(source) === name);
    assert.ok(method, `production method ${name} exists`);
    return method.getText(source);
  });
  const code = ts.transpileModule(
    `${batchDeclaration.getText(source)}\nclass ResumeProbe { ${resumeMethods.join('\n')} }\nResumeProbe`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const admissions: Array<{ id: string; threadKey: string }> = [];
  const confirmed: string[] = [];
  const ResumeProbe = vm.runInNewContext(code, {
    Date,
    console: { warn() {} },
    oauthResumeTurnJobId: (id: string) => `oauthresume:${id}`,
    slackTurnExecutor: (env: Record<string, unknown>) => slackTurnExecutor(env, {}),
    slackAgentThreadKey: () => 'T1:C1:1.0:owner-i1',
    installationOwnershipOf,
    effectiveTurnSlackInstallationId: () => 'workspace',
    turnJobRunSpeaker,
    carriedGatewayIdentity: () => undefined,
    webTurnSupport,
    isWebConversationId,
    logWebTurnNotRunnable,
    threadRunnerStub: (_env: unknown, threadKey: string) => ({
      async admit(job: { id: string }) {
        admissions.push({ id: job.id, threadKey });
        return { admitted: false };
      },
    }),
  }) as new () => Probe & { stores: object; env: object };
  for (const executor of ['runner', 'alarm'] as const) {
    admissions.length = 0;
    const probe = Object.assign(new ResumeProbe(), { firstHandoffs: new Set<string>() });
    const job = { id: 'oauthresume:c1', turn: {}, assignment: {} };
    const stores = {
      turnJobs: {
        resumeAfterOAuth: () => true,
        runnerView: (id: string) => {
          assert.equal(id, 'oauthresume:c1');
          return { status: 'pending', executor, job };
        },
        confirmRunner: (id: string) => confirmed.push(id),
      },
      presentations: { get: () => undefined },
      config: { getWorkspaceInstallation: () => undefined },
    };
    probe.stores = stores;
    probe.env = {};
    probe.call = (callback) => ({ ok: true, value: callback(stores) });
    const writes: number[] = [];
    probe.ctx = { storage: {
      async getAlarm() { return null; },
      async setAlarm(at) { writes.push(at); },
    } };
    const result = await probe.resumeTurnAfterOAuth('task', 'c1');
    assert.equal(JSON.stringify(result), JSON.stringify({ ok: true, value: true }));
    if (executor === 'runner') {
      assert.deepEqual(admissions, [{ id: 'oauthresume:c1', threadKey: 'T1:C1:1.0:owner-i1' }]);
      assert.deepEqual(writes, [], 'its runner resumes it; the state store alarm is not needed');
    } else {
      assert.deepEqual(admissions, [], 'a new continuation is dispatched like any turn');
      assert.deepEqual(writes, [NOW + BATCH_MS]);
    }
  }
  assert.deepEqual(confirmed, ['oauthresume:c1']);
});

function admissionHarness(runner: { refuse?: boolean } = {}) {
  const methods = [
    'admitSlackTurn', 'afterSlackAdmission', 'admitToRunner', 'showStatusAtHandoff', 'wakeAgentAtHandoff', 'armAlarmNoLaterThan', 'setAlarmNoLaterThan',
    'admissionWakeAt', 'runnerMode', 'keepWarmTickAt', 'hold',
  ].map((name) => {
    const method = (stateClass as ts.ClassDeclaration).members.find((member) =>
      ts.isMethodDeclaration(member) && member.name.getText(source) === name);
    assert.ok(method, `production method ${name} exists`);
    return method.getText(source);
  });
  const code = ts.transpileModule(
    `${batchDeclaration!.getText(source)}\n${keepWarmDeclarations}\nclass AdmissionProbe { ${methods.join('\n')} }\nAdmissionProbe`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const admissions: Array<{ id: string; threadKey: string }> = [];
  const AdmissionProbe = vm.runInNewContext(code, {
    Date,
    ResidencyHold,
    storeResidencyHoldMs,
    emitResidencyHold: () => undefined,
    console: { warn() {} },
    slackTurnExecutor: (env: Record<string, unknown>) => slackTurnExecutor(env, {}),
    slackAgentThreadKey,
    installationOwnershipOf,
    effectiveTurnSlackInstallationId: () => 'workspace',
    turnJobRunSpeaker,
    carriedGatewayIdentity: () => undefined,
    webTurnSupport,
    isWebConversationId,
    logWebTurnNotRunnable,
    threadRunnerStub: (_env: unknown, threadKey: string) => ({
      async admit(job: { id: string }) {
        admissions.push({ id: job.id, threadKey });
        return runner.refuse ? { admitted: false, refused: 'presentation_import_failed' } : { admitted: true };
      },
    }),
  }) as new () => Probe & { stores: object };
  const db = openStateDb(':memory:');
  let clock = NOW;
  const turns = new TurnJobStoreLogic(db, () => clock++);
  const probe = Object.assign(new AdmissionProbe(), { firstHandoffs: new Set<string>() });
  probe.stores = {
    turnJobs: turns,
    presentations: { get: () => undefined },
    config: { getWorkspaceInstallation: () => undefined },
    slack: {
      admitCanonical: (input: { turnJob: TurnJob }, _work: unknown, turnJobs: TurnJobStoreLogic) => {
        turnJobs.enqueue(input.turnJob);
        return { claimed: true, admission: {} };
      },
    },
  };
  probe.env = RUNNER_ENV;
  probe.call = (run) => {
    try {
      return { ok: true, value: run(probe.stores) };
    } catch {
      return { ok: false, error: { code: 'internal' } };
    }
  };
  let alarm: number | null = null;
  const writes: number[] = [];
  probe.ctx = { storage: {
    async getAlarm() { return alarm; },
    async setAlarm(at) { alarm = at; writes.push(at); },
  } };
  return {
    probe, db, turns, admissions, writes,
    executor: (id: string) => db.get('SELECT executor FROM turn_jobs WHERE id = ?', id)?.executor,
    clearAlarm: () => { alarm = null; writes.length = 0; },
    close: () => db.close(),
  };
}

type TurnJob = ReturnType<typeof maintenanceTurnJob>;

function threadJob(id: string, threadTs = '1800000000.000001'): TurnJob {
  const job = maintenanceTurnJob(id);
  return { ...job, turn: { ...job.turn, threadTs, messageTs: threadTs } };
}

test('a canonical admission in runner mode hands its turn to its thread runner and arms only the keep-warm tick', async (context) => {
  context.mock.method(Date, 'now', () => NOW);
  const h = admissionHarness();
  try {
    const job = threadJob('new');
    const admitted = await h.probe.admitSlackTurn({ turnJob: job });
    assert.equal(admitted.ok, true);
    assert.deepEqual(h.admissions, [{ id: 'new', threadKey: slackAgentThreadKey(job.turn, job.assignment) }],
      'handed to its runner before the admission answers');
    assert.equal(h.executor('new'), 'runner', 'the hand-off is confirmed');
    assert.deepEqual(h.writes, [NOW + KEEP_WARM_TICK_MS],
      'the alarm is not needed for this turn; it keeps the store warm for the next one');
  } finally { h.close(); }
});

test('a hand-off its runner refuses at admission stays a hand-off and arms the alarm', async (context) => {
  context.mock.method(Date, 'now', () => NOW);
  const h = admissionHarness({ refuse: true });
  try {
    await h.probe.admitSlackTurn({ turnJob: threadJob('new') });
    assert.deepEqual(h.admissions.map(({ id }) => id), ['new']);
    assert.equal(h.executor('new'), 'handoff', 'the alarm admits it again (listHandoffs)');
    assert.deepEqual(h.writes, [NOW]);
  } finally { h.close(); }
});

test('an admitted turn waits for the alarm while an earlier turn of its thread is not with its runner', async (context) => {
  context.mock.method(Date, 'now', () => NOW);
  const h = admissionHarness();
  try {
    const ahead: Array<[string, string, () => void]> = [
      ['an unconfirmed hand-off', '1800000000.000001', () => h.turns.assignRunner('ahead-1')],
      ['an alarm turn whose Flue dispatch started', '1800000000.000002', () => {
        h.db.run("UPDATE turn_jobs SET dispatch_started_at = 1 WHERE id = 'ahead-2'");
      }],
      ['an alarm turn an older release wrote without its thread key', '1800000000.000003', () => {
        h.db.run("UPDATE turn_jobs SET thread_key = NULL WHERE id = 'ahead-3'");
      }],
    ];
    for (const [index, [name, threadTs, arrange]] of ahead.entries()) {
      h.clearAlarm();
      h.turns.enqueue(threadJob(`ahead-${index + 1}`, threadTs));
      arrange();
      await h.probe.admitSlackTurn({ turnJob: threadJob(`behind-${index + 1}`, threadTs) });
      assert.deepEqual(h.admissions, [], `${name} holds its thread`);
      assert.equal(h.executor(`behind-${index + 1}`), 'alarm', `${name}: listDispatchable hands it over in order`);
      assert.deepEqual(h.writes, [NOW], `${name}: its alarm is armed`);
    }

    h.clearAlarm();
    h.turns.enqueue(threadJob('running', '1800000000.000004'));
    h.turns.assignRunner('running');
    h.turns.confirmRunner('running');
    await h.probe.admitSlackTurn({ turnJob: threadJob('follow-up', '1800000000.000004') });
    assert.deepEqual(h.admissions.map(({ id }) => id), ['follow-up'],
      'a turn its runner already holds does not hold the next one');
    assert.deepEqual(h.writes, [NOW + KEEP_WARM_TICK_MS], 'only the keep-warm tick');
  } finally { h.close(); }
});

test('the default runner executor: one runner failing its admissions holds only its own thread', async () => {
  const { probe, record } = await alarmHarness(
    [channelJob('stuck', 'thread-a'), channelJob('stuck-next', 'thread-a'),
      channelJob('b1', 'thread-b'), channelJob('c1', 'thread-c')],
    { failAdmission: ({ threadKey }) => threadKey === 'thread-a' },
  );
  await probe.alarm();
  assert.deepEqual(record.admissions.map(({ id }) => id), ['b1', 'c1'],
    'the other threads are handed over in the same alarm');
  assert.equal(record.jobs.get('stuck')!.executor, 'handoff');
  assert.equal(record.jobs.get('stuck-next')!.executor, undefined, "the stuck thread's next row waits");
  assert.ok(record.alarmAt !== null, 'the alarm comes back for the hand-off');
});

test('the default runner executor: a runner that refuses a hand-off keeps it a hand-off', async () => {
  let refusing = true;
  const { probe, record } = await alarmHarness([channelJob('refused', 'thread-a')], {
    refuseAdmission: () => refusing,
  });
  await probe.alarm();
  assert.equal(record.jobs.get('refused')!.executor, 'handoff');
  refusing = false;
  record.alarmAt = null;
  await probe.alarm();
  assert.equal(record.jobs.get('refused')!.executor, 'runner');
});

test('the default runner executor hands over a turn admitted while the alarm runs its other work, in the same alarm', async () => {
  let admitted = false;
  const { probe, record } = await alarmHarness([], {
    duringChores: async (jobs, admit) => {
      if (admitted) return;
      admitted = true;
      jobs.set('late', channelJob('late', 'thread-late'));
      await admit();
      // The receipt drain keeps working for a while after the admission.
      await new Promise((resolve) => setTimeout(resolve, 30));
    },
  });
  await probe.alarm();
  assert.deepEqual(record.admissions.map(({ id }) => id), ['late'],
    'handed to its runner before this alarm returned');
  assert.equal(record.relayAlarms.at(-1)!.jobsDispatched, 1);
});

test("the default runner executor keeps a store warm whose newest person's turn is recent", async (context) => {
  context.mock.method(Date, 'now', () => NOW);
  const { probe, record } = await alarmHarness([], { newestEnqueuedAt: NOW - 60_000 });
  await probe.alarm();
  assert.ok(record.events.includes('tick:receipts'), 'the ordinary idle drain ran, under whileDispatching');
  assert.equal(record.relayAlarms.at(-1)!.outcome, 'idle');
  assert.equal(record.relayAlarms.at(-1)!.keepWarm, true);
  assert.equal(record.alarmAt, NOW + KEEP_WARM_TICK_MS, 'the tick is the alarm it armed');
});

test('gateway inbox admission prepares the engine once during the alarm hand-off', async t => {
  const job = maintenanceTurnJob('inbox');
  const { agentId, agent } = job.assignment;
  const ownerMembershipId = 'member_creator';
  const calls: string[] = [];
  const tasks: Promise<void>[] = [];
  const { probe, record } = await alarmHarness([], {
    onInboxDrain(count, jobs, onAdmitted) {
      if (count !== 1) return;
      jobs.set(job.id, {
        id: job.id, attempts: 0, progress: {},
        turn: { ...job.turn, thread: 'thread', actorMembershipId: ownerMembershipId },
        assignment: {
          ...job.assignment, model: 'anthropic/claude-sonnet', runtimeContract: 'chickpea-v1',
          agent: { ...agent, lifecycle: 'active', creatorMembershipId: ownerMembershipId },
        },
      });
      onAdmitted?.();
      onAdmitted?.();
    },
  });
  const scope = { installation: 'synthetic_installation', connection: 'a'.repeat(64) };
  const env = Object.assign(probe.env, {
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId, ownerMembershipId, engine: 'claude-code' }]),
    TAG_STATE: { getByName: () => ({ async engineScope(engine: string) {
      assert.equal(engine, 'claude-code');
      return { ok: true, value: scope };
    } }) },
    ENGINE: { idFromName: String, get: () => ({
      async engineLink(call: import('../src/sandbox/native/engine-contract.ts').EngineLinkCall) {
        assert.equal(call.op, 'prepare');
        assert.equal(call.deploymentId, scope.installation);
        assert.equal(call.turn.connection, scope.connection);
        assert.ok(!('source' in call));
        calls.push(call.op);
        return { ok: true };
      },
    }) },
  });
  useOfflineEngineLaneForTests(env);
  t.after(() => useOfflineEngineLaneForTests(undefined));
  Object.assign(probe.ctx, { waitUntil: (task: Promise<void>) => tasks.push(task) });
  Object.assign(probe.stores, { objectInventory: { recordAgentInstance() {} } });
  Object.assign((probe.stores as { config: object }).config, {
    getAgentFunding: async () => ({ kind: 'engine', ownerMembershipId, modelPin: 'anthropic/claude-sonnet' }),
  });
  Object.assign((probe.stores as { turnJobs: object }).turnJobs, { queuedBehind: () => false });
  await probe.alarm();
  await Promise.all(tasks);
  assert.equal(record.relayAlarms[0]?.jobsDispatched, 1);
  assert.deepEqual(calls, ['prepare']);
});

test('the default runner executor hands each admitted turn over at once, side by side with admissions in flight', async () => {
  // One slow runner admission (a cold runner) must not hold back the next
  // conversation's hand-off: each admission starts its own.
  let releaseSlow!: () => void;
  const slow = new Promise<void>((resolve) => { releaseSlow = resolve; });
  const { probe, record } = await alarmHarness([], {
    admissionGate: ({ id }) => (id === 'slow' ? slow : undefined),
    onInboxDrain: async (count, jobs, onAdmitted) => {
      if (count !== 1) return;
      jobs.set('slow', channelJob('slow', 'thread-a'));
      onAdmitted?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
      for (const id of ['b', 'c', 'd']) {
        jobs.set(id, channelJob(id, `thread-${id}`));
        onAdmitted?.();
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      // Released only once the later turns are with their runners (or late).
      const deadline = Date.now() + 500;
      while (record.admissions.length < 3 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      releaseSlow();
    },
  });
  await probe.alarm();
  assert.deepEqual(record.admissions.map(({ id }) => id), ['b', 'c', 'd', 'slow'],
    'later conversations reach their runners while the slow admission is in flight');
  assert.ok(record.maxAdmitting >= 2, `admissions overlap (max ${record.maxAdmitting})`);
  assert.equal(record.relayAlarms.at(-1)!.jobsDispatched, 4);
  assert.deepEqual([...record.jobs.values()].map((job) => job.executor),
    ['runner', 'runner', 'runner', 'runner']);
});

test('the default runner executor hands over a turn admitted during the alarm\'s first inbox pass before its other work', async () => {
  let deliveryWaiting = false;
  let handedOverBeforeChores: string[] | undefined;
  const { probe, record } = await alarmHarness([channelJob('first', 'thread-a')], {
    onRunnerAdmit: (id) => {
      // A new Slack event reaches the gateway inbox while the first hand-off
      // is in flight; it becomes a turn row when the inbox is drained.
      if (id !== 'first') return;
      deliveryWaiting = true;
      void (probe as unknown as { armAlarmNoLaterThan(at: number, admission: boolean): Promise<void> })
        .armAlarmNoLaterThan(Date.now() + 250, true);
    },
    onInboxDrain: (_count, jobs) => {
      if (!deliveryWaiting) return;
      deliveryWaiting = false;
      jobs.set('second', channelJob('second', 'thread-b'));
    },
    beforeChores: () => {
      handedOverBeforeChores ??= record.admissions.map(({ id }) => id);
    },
  });
  await probe.alarm();
  assert.deepEqual(handedOverBeforeChores, ['first', 'second'],
    'both turns reach their runners before the alarm turns to its other work');
});

// ── resume after a restart or code update ──────────────────────────────────

const restartMethod = stateClass.members.find((member) =>
  ts.isMethodDeclaration(member) && member.name.getText(source) === 'resumeAfterRestart');
assert.ok(restartMethod, 'production method resumeAfterRestart exists');
const RestartProbe = vm.runInNewContext(ts.transpileModule(
  `class RestartProbe { ${restartMethod.getText(source)} }\nRestartProbe`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText, { Date, console: { info() {}, warn() {} } }) as new () => {
  stores: unknown;
  versionChanged: boolean;
  ctx: { storage: { getAlarm(): Promise<number | null>; setAlarm(at: number): Promise<void> } };
  resumeAfterRestart(): Promise<void>;
};

function restartFixture(state: {
  alarm: number | null;
  alarmTurn?: boolean | 'throws';
  inbox?: boolean | 'throws';
  handoffs?: boolean;
  testRun?: boolean;
  versionChanged?: boolean;
}) {
  const probe = new RestartProbe();
  const read = (value: boolean | 'throws' | undefined) => () => {
    if (value === 'throws') throw new Error('corrupt row');
    return value ?? false;
  };
  probe.versionChanged = state.versionChanged ?? false;
  probe.stores = {
    turnJobs: {
      hasInterruptedAlarmDispatch: read(state.alarmTurn),
      hasHandoffs: read(state.handoffs),
    },
    gatewayInbox: { hasOrphanedLease: read(state.inbox) },
    // Due while a run's instance waits to be erased, or its text for its hour.
    testRuns: { nextDueAt: (now: number) => state.testRun ? now + 10_000 : undefined },
  };
  let alarm = state.alarm;
  probe.ctx = { storage: {
    async getAlarm() { return alarm; },
    async setAlarm(at) { alarm = at; },
  } };
  return { probe, alarm: () => alarm };
}

for (const [label, state] of [
  ['an alarm turn whose dispatch was in flight', { alarmTurn: true }],
  ['a gateway delivery leased by the previous instance', { inbox: true }],
  ['an unconfirmed runner hand-off on a new Worker version', { handoffs: true, versionChanged: true }],
  ['a test run whose instance is not erased yet', { testRun: true }],
  ['one signal even when another cannot be read', { alarmTurn: 'throws', inbox: true }],
] as const) {
  test(`a fresh state store with no alarm arms it now for ${label}`, async (context) => {
    context.mock.method(Date, 'now', () => NOW);
    // Before: nothing re-armed a fresh instance; the turn waited for the
    // platform's alarm retry or the next admission.
    const { probe, alarm } = restartFixture({ alarm: null, ...state });
    await probe.resumeAfterRestart();
    assert.equal(alarm(), NOW, 'due at once, 0 ms after the new instance starts');
  });
}

test('a fresh state store keeps an alarm already set, and does nothing without a signal', async (context) => {
  context.mock.method(Date, 'now', () => NOW);
  for (const state of [
    // A rate limit's retry-after lives in the alarm time: a restart keeps it.
    { alarm: NOW + 120_000, alarmTurn: true },
    { alarm: NOW - 5, inbox: true },
    { alarm: null },
    // Hand-offs count only on a new version.
    { alarm: null, handoffs: true, versionChanged: false },
    { alarm: null, alarmTurn: 'throws' as const, inbox: 'throws' as const },
  ]) {
    const { probe, alarm } = restartFixture(state);
    await probe.resumeAfterRestart();
    assert.equal(alarm(), state.alarm);
  }
});

test('a fresh state store never rejects its constructor gate', async () => {
  const { probe } = restartFixture({ alarm: null, alarmTurn: true });
  probe.ctx.storage.getAlarm = async () => { throw new Error('storage unavailable'); };
  await probe.resumeAfterRestart();
  probe.stores = undefined;
  await probe.resumeAfterRestart();
});

test('the state store tells a runner its serving version without touching storage', async () => {
  const method = stateClass.members.find((member) =>
    ts.isMethodDeclaration(member) && member.name.getText(source) === 'threadRunnerTurn');
  assert.ok(method);
  const Probe = vm.runInNewContext(ts.transpileModule(
    `class Probe { ${method.getText(source)} }\nProbe`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText, {
    cloudflareWorkerVersionId: (env: { version?: string }) => env.version,
    BUILD_WEB_CONVERSATION_LEVEL,
    applyThreadRunnerTurnOp: (_stores: unknown, op: { kind: string }) =>
      op.kind === 'begin' ? { view: { status: 'missing' }, settings: {} } : null,
  }) as new () => {
    env: { version?: string };
    call(run: (stores: unknown) => unknown): unknown;
    threadRunnerTurn(op: { kind: string; id?: string }): Promise<{ ok: boolean; value: unknown }>;
  };
  const probe = new Probe();
  let storeCalls = 0;
  probe.call = (run) => { storeCalls += 1; return { ok: true, value: run({}) }; };
  probe.env = { version: 'v2' };
  assert.equal((await probe.threadRunnerTurn({ kind: 'servingVersion' })).value, 'v2');
  assert.equal(storeCalls, 0, 'no storage read');
  const begin = await probe.threadRunnerTurn({ kind: 'begin', id: 'job' });
  assert.equal((begin.value as { servingVersion?: string }).servingVersion, 'v2');
  probe.env = {};
  assert.equal((await probe.threadRunnerTurn({ kind: 'servingVersion' })).value, null);
  assert.equal(
    ((await probe.threadRunnerTurn({ kind: 'begin', id: 'job' })).value as { servingVersion?: string }).servingVersion,
    undefined,
  );
  storeCalls = 0;
  const knows = await probe.threadRunnerTurn({ kind: 'knowsAgentAppsMode' });
  assert.deepEqual([knows.ok, knows.value], [true, true], 'Admin turns the Agent-apps setting on only when the store says it knows it');
  assert.equal(storeCalls, 0, 'no storage read');
  const level = await probe.threadRunnerTurn({ kind: 'webConversationLevel' });
  assert.deepEqual([level.ok, level.value], [true, 1], 'this build runs web turns, and its store says so');
  assert.equal(storeCalls, 0, 'no storage read');
});

/** A production top-level function of cloudflare.ts, evaluated beside `globals`. */
function storeFunction<T>(name: string, globals: Record<string, unknown>): T {
  const declaration = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.ok(declaration, `production function ${name} exists`);
  return vm.runInNewContext(ts.transpileModule(
    `${declaration.getText(source)}\n${name}`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText, globals) as T;
}

const WEB_CHANNEL = 'Dweb_abcdefghijklmnop';

function webJob(id: string): TurnJob {
  const job = maintenanceTurnJob(id);
  return {
    ...job,
    turn: { ...job.turn, channelId: WEB_CHANNEL, source: 'dm_message', channelType: 'im' },
    assignment: { ...job.assignment, channelId: WEB_CHANNEL },
  };
}

test("the state store's begin hands a web turn to no runner below the level it needs", () => {
  const db = openStateDb(':memory:');
  let clock = Date.now();
  const turns = new TurnJobStoreLogic(db, () => clock);
  turns.enqueueInTransaction(webJob('turn_web'));
  turns.enqueue(threadJob('turn_slack'));
  type Apply = (stores: object, op: object, env: object) => { view: { status: string; job?: { id: string } } };
  let funding = 'ordinary';
  const storeAt = (level?: number) => storeFunction<Apply>('applyThreadRunnerTurnOp', {
    replyFunding: () => ({ kind: funding }),
    runnerBeginView: (...args: Parameters<typeof runnerBeginView>) => runnerBeginView(args[0], args[1], args[2], args[3], level),
    Date: { now: () => clock }, runnerPrefetchedSettings: () => [], Object,
  });
  const apply = storeAt();
  const stores = {
    turnJobs: turns,
    config: { getWorkspaceInstallation: () => undefined },
    settings: { getSettings: () => [] },
    presentations: { get: () => undefined },
  };
  const begin = (id: string, webConversationLevel?: number) =>
    apply(stores, { kind: 'begin', id, ...(webConversationLevel === undefined ? {} : { webConversationLevel }) }, {});
  try {
    assert.throws(() => begin('turn_web'), /cannot run a turn in a web conversation/, 'a runner from before the level');
    assert.throws(
      () => storeAt(WEB_TURN_NEEDS_LEVEL - 1)(stores, { kind: 'begin', id: 'turn_web', webConversationLevel: WEB_TURN_NEEDS_LEVEL }, {}),
      /cannot run a turn in a web conversation/,
      'a runner at the needed level, which a store below it hands nothing to',
    );
    assert.equal(begin('turn_web', BUILD_WEB_CONVERSATION_LEVEL).view.job?.id, 'turn_web', "this build's own runner");
    assert.equal(begin('turn_slack').view.job?.id, 'turn_slack', 'a Slack turn is handed to any runner');
    for (funding of ['engine', 'unavailable']) {
      assert.throws(() => begin('turn_slack'), /cannot run subscription/);
      const modern = apply(stores, { kind: 'begin', id: 'turn_slack', nativeTurns: true }, {});
      assert.equal(modern.view.job?.id, 'turn_slack');
      assert.equal(Reflect.get(modern, 'nativeTurns'), true);
    }
    clock += WEB_CONVERSATION_SUPPORT_WAIT_MS;
    assert.deepEqual([begin('turn_web').view.status, begin('turn_web').view.job], ['error', undefined],
      'once the wait is over the store ends the row, and the runner settles from it');
  } finally {
    db.close();
  }
});

test("the state store's interaction cleanup drain leaves a settled web turn alone below the level it needs, and closes it once the wait is over", async () => {
  const db = openStateDb(':memory:');
  let clock = Date.now();
  const turns = new TurnJobStoreLogic(db, () => clock);
  const resolved: string[] = [];
  const drain = storeFunction<(stores: object, resolve: () => Promise<never>) => Promise<void>>(
    'drainSlackInteractionCleanups',
    {
      webTurnSupport: (job: Parameters<typeof webTurnSupport>[0], now: number) => webTurnSupport(job, now, WEB_TURN_NEEDS_LEVEL - 1),
      closedInteractionCleanup, isWebTurnRefusal, MAX_TURN_DRAIN_BATCH: 8, Set, Date: { now: () => clock },
      effectiveTurnSlackInstallationId: (turn: { workspaceId: string }) => turn.workspaceId,
      turnJobRunSpeaker: () => undefined,
      sanitizeError: () => 'stopped',
      console: { warn() {} },
    },
  );
  const resolveInstallation = async (): Promise<never> => { resolved.push('resolved'); throw new Error('stop here'); };
  const pendingCleanup = (job: TurnJob) => {
    turns.enqueueInTransaction(job);
    turns.recordSlackInteractionProgress(job.id, {
      acknowledgment: { channelId: job.turn.channelId, messageTs: job.turn.messageTs, name: 'eyes', created: true, cleanup: 'pending' },
    });
    turns.markDelivered(job.id);
  };
  try {
    pendingCleanup(webJob('turn_web'));
    await drain({ turnJobs: turns }, resolveInstallation);
    assert.deepEqual(resolved, [], 'no installation is resolved for it, so no Slack call can follow');
    assert.equal(turns.hasPendingSlackInteractionCleanup(), true, 'and it is still owed, for a build that can');

    pendingCleanup(threadJob('turn_slack'));
    await drain({ turnJobs: turns }, resolveInstallation);
    assert.deepEqual(resolved, ['resolved'], 'a Slack turn is cleaned up as before');
    turns.recordSlackInteractionProgress('turn_slack', {
      acknowledgment: { channelId: 'C1', messageTs: '1', name: 'eyes', created: true, cleanup: 'done' },
    });

    clock += WEB_CONVERSATION_SUPPORT_WAIT_MS;
    await drain({ turnJobs: turns }, resolveInstallation);
    assert.deepEqual(resolved, ['resolved']);
    assert.equal(turns.hasPendingSlackInteractionCleanup(), false, 'the alarm is no longer held armed for it');
  } finally {
    db.close();
  }
});

test("the alarm executor starts no turn of a thread while a stop's abort for it is out, and other threads run meanwhile", async () => {
  const stopAborts = new StopAbortFence();
  const { probe, record } = await alarmHarness(
    [channelJob('first', 'stopped-thread'), channelJob('other', 'other-thread')],
    { executorVar: 'alarm', stopAborts },
  );
  const aborting = stopAborts.run('stopped-thread', async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    record.events.push('abort landed');
    return true;
  });
  await probe.alarm();
  await aborting;
  assert.deepEqual(record.events.filter((event) => !event.startsWith('tick:')), [
    'start:other', 'delivered:other', 'abort landed', 'start:first', 'delivered:first',
  ]);
});

test("the alarm executor's wait for a stop abort is bounded: one that never answers holds its thread no longer", async () => {
  const stopAborts = new StopAbortFence(20);
  const { probe, record } = await alarmHarness([channelJob('first', 'stopped-thread')], {
    executorVar: 'alarm', stopAborts,
  });
  const hung = stopAborts.run('stopped-thread', () => new Promise<never>(() => {}));
  const startedAt = Date.now();
  await probe.alarm();
  await assert.rejects(hung);
  assert.ok(Date.now() - startedAt >= 15);
  assert.deepEqual(record.events.filter((event) => !event.startsWith('tick:')), ['start:first', 'delivered:first']);
});

// ── the stop outbox ──────────────────────────────────────────────────────

const STOP_UID = 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV';

type StopProbe = {
  stores: object;
  env: object;
  stopAborts: StopAbortFence;
  ctx: { storage: { getAlarm(): Promise<number | null>; setAlarm(at: number): Promise<void> } };
  call(run: (stores: unknown) => unknown): Result;
  deliverStopNotices(): Promise<void>;
  slackTurnSteer(request: TurnSteeringRequest): Promise<Result>;
  admitSlackTurn(input: object): Promise<Result>;
};

/**
 * The production stop outbox of the state store (deliverStopNotices, its
 * alarm re-arm, and the steer and admission RPCs that offer a created stop at
 * once) over a real TurnJobStoreLogic, with the runner's `stop` RPC and the
 * in-process Flue abort scripted.
 */
function stopOutboxHarness(input: {
  runnerStop?: (notice: TurnStopNotice) => Promise<{ acknowledged: boolean }>;
  abort?: (target: object) => Promise<void>;
  deliveryTimeoutMs?: number;
  runner?: boolean;
}) {
  const methods = [
    'deliverStopNotices', 'armAlarmNoLaterThan', 'setAlarmNoLaterThan', 'slackTurnSteer', 'admitSlackTurn', 'afterSlackAdmission', 'offerCreatedStop',
  ].map((name) => {
    const method = (stateClass as ts.ClassDeclaration).members.find((member) =>
      ts.isMethodDeclaration(member) && member.name.getText(source) === name);
    assert.ok(method, `production method ${name} exists`);
    return method.getText(source);
  });
  const code = ts.transpileModule(
    `${batchDeclaration!.getText(source)}\nclass StopProbe { ${methods.join('\n')} }\nStopProbe`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const clock = { now: NOW };
  const runnerCalls: TurnStopNotice[] = [];
  const aborts: object[] = [];
  const writes: number[] = [];
  let alarm: number | null = null;
  const Probe = vm.runInNewContext(code, {
    Date, setTimeout, clearTimeout, Promise,
    console: { warn() {} },
    deliverDueStopNotices,
    receiveAlarmExecutorStop,
    boundedStopCall,
    STOP_NOTICE_DELIVERY_TIMEOUT_MS: input.deliveryTimeoutMs ?? STOP_NOTICE_DELIVERY_TIMEOUT_MS,
    abortSlackThreadAgent: async (target: object) => {
      aborts.push(target);
      await input.abort?.(target);
    },
    threadRunnerStub: () => ({
      stop: (notice: TurnStopNotice) => {
        runnerCalls.push(structuredClone(notice));
        return input.runnerStop ? input.runnerStop(notice) : Promise.resolve({ acknowledged: true });
      },
    }),
  }) as new () => StopProbe;
  const db = openStateDb(':memory:');
  const turns = new TurnJobStoreLogic(db, () => clock.now);
  const fixture = maintenanceTurnJob('head');
  const head = {
    ...fixture,
    assignment: { ...fixture.assignment, model: 'local-stub/stop', runtimeContract: 'chickpea-v1', ownerIncarnation: 1 },
  } as typeof fixture;
  turns.enqueue(head);
  turns.freezeRuntimePlan('head', compileRuntimePlanV2({
    turn: head.turn, assignment: head.assignment, instructions: 'Help.', memoryEpoch: 1,
  }));
  const envelope = turns.prepareFlueDispatch('head', 'Do the work', { generation: 'head' });
  turns.recordFlueReceipt('head', {
    submissionId: 'sub_head', acceptedAt: new Date(NOW).toISOString(), uid: STOP_UID,
  });
  if (input.runner !== false) {
    turns.assignRunner('head');
    turns.confirmRunner('head');
  }
  const probe = new Probe();
  probe.stores = {
    turnJobs: turns,
    // The canonical admission's steering half (see SlackStateLogic.admitCanonical).
    slack: {
      admitCanonical: (admission: { steering: TurnSteeringRequest }, _work: unknown, turnJobs: TurnJobStoreLogic) =>
        ({ claimed: true, steered: turnJobs.steer(admission.steering) }),
    },
  };
  probe.env = {};
  probe.stopAborts = new StopAbortFence();
  probe.call = (run) => ({ ok: true, value: run(probe.stores) });
  probe.ctx = { storage: {
    async getAlarm() { return alarm; },
    async setAlarm(at) { alarm = at; writes.push(at); },
  } };
  const stop: TurnSteeringRequest = {
    kind: 'stop', threadKey: turnStopThreadKey(head.turn, head.assignment), source: 'button',
    stopperUserId: 'U_STOPPER', cutoffTs: '1800000000.999999',
  };
  return {
    probe, turns, clock, runnerCalls, aborts, writes, stop, envelope,
    runnerKey: slackAgentThreadKey(head.turn, head.assignment),
    alarm: () => alarm,
    close: () => db.close(),
  };
}

test('the stop outbox offers a created stop to its runner at once; a failed offer re-arms the alarm, whose redelivery is acknowledged', async (context) => {
  const answers: Array<'reject' | 'ack'> = ['reject', 'ack'];
  const h = stopOutboxHarness({
    runnerStop: async () => {
      if (answers.shift() === 'reject') throw new Error('runner unreachable');
      return { acknowledged: true };
    },
  });
  context.mock.method(Date, 'now', () => h.clock.now);
  try {
    const steered = await h.probe.slackTurnSteer(h.stop);
    assert.equal(steered.ok && (steered.value as { outcome: string }).outcome, 'stopped');
    assert.equal(h.runnerCalls.length, 1, 'offered to its runner before the steer answers');
    assert.deepEqual(
      { ...h.runnerCalls[0], record: undefined },
      {
        turnJobId: 'head', runnerKey: h.runnerKey, executor: 'runner', record: undefined, attempts: 0,
        instanceId: h.envelope.instanceId, uid: STOP_UID, submissionId: 'sub_head',
      },
    );
    const due = h.turns.nextStopNoticeDueAt();
    assert.ok(due !== undefined && due > NOW, 'the failed offer is owed after a backoff');
    assert.deepEqual(h.writes, [due], 'the alarm is armed for the retry');

    // The relay alarm delivers the stop outbox when the retry falls due.
    h.clock.now = due;
    await h.probe.deliverStopNotices();
    assert.equal(h.runnerCalls.length, 2);
    assert.equal(h.runnerCalls[1]!.attempts, 1);
    assert.equal(h.turns.nextStopNoticeDueAt(), undefined, 'acknowledged');
    assert.deepEqual(h.writes, [due], 'nothing more to arm');
    assert.deepEqual(h.aborts, [], "a runner's turn is never aborted by the state store");
  } finally { h.close(); }
});

test('a runner that does not answer a stop in time counts as not acknowledged, and the outbox retries it', async (context) => {
  const h = stopOutboxHarness({
    runnerStop: () => new Promise<never>(() => {}),
    deliveryTimeoutMs: 20,
  });
  context.mock.method(Date, 'now', () => h.clock.now);
  try {
    const steered = await h.probe.slackTurnSteer(h.stop);
    assert.equal(steered.ok, true, 'the steer answers although the runner never does');
    assert.equal(h.runnerCalls.length, 1);
    const due = h.turns.nextStopNoticeDueAt();
    assert.ok(due !== undefined && due > NOW);
    assert.deepEqual(h.writes, [due]);
  } finally { h.close(); }
});

test("an alarm-executor stop is aborted in process from the row's envelope, fencing its thread, and never reaches a runner", async (context) => {
  let land!: () => void;
  const landing = new Promise<void>((resolve) => { land = resolve; });
  const h = stopOutboxHarness({ runner: false, abort: () => landing });
  context.mock.method(Date, 'now', () => h.clock.now);
  try {
    const steering = h.probe.slackTurnSteer(h.stop);
    await new Promise((resolve) => setTimeout(resolve, 2));
    assert.deepEqual(h.aborts, [{ instanceId: h.envelope.instanceId, uid: STOP_UID }]);
    let cleared = false;
    const threadFree = h.probe.stopAborts.clear(h.runnerKey).then(() => { cleared = true; });
    await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(cleared, false, "the thread's next turn waits while the abort is out");
    land();
    const steered = await steering;
    await threadFree;
    assert.equal(steered.ok, true);
    assert.equal(h.runnerCalls.length, 0);
    assert.equal(h.turns.nextStopNoticeDueAt(), undefined, 'acknowledged: the abort covered the recorded submission');
    assert.deepEqual(h.writes, []);
  } finally { h.close(); }
});

test('a stop created at admission is offered to its runner at once; a repeated stop offers nothing new', async (context) => {
  const h = stopOutboxHarness({});
  context.mock.method(Date, 'now', () => h.clock.now);
  try {
    const admitted = await h.probe.admitSlackTurn({ steering: h.stop });
    assert.equal(admitted.ok, true);
    assert.equal(h.runnerCalls.length, 1);
    assert.equal(h.turns.nextStopNoticeDueAt(), undefined);
    await h.probe.admitSlackTurn({ steering: { ...h.stop, cutoffTs: '1800000001.000000' } });
    await h.probe.slackTurnSteer(h.stop);
    assert.equal(h.runnerCalls.length, 1, 'an acknowledged stop is not offered again');
  } finally { h.close(); }
});

// ── late folds over the state RPC ────────────────────────────────────────

test('a late fold over the state RPC takes follow-ups only for a head its thread runner runs', async () => {
  const method = (stateClass as ts.ClassDeclaration).members.find((member) =>
    ts.isMethodDeclaration(member) && member.name.getText(source) === 'slackTurnFold');
  assert.ok(method, 'production method slackTurnFold exists');
  const Probe = vm.runInNewContext(ts.transpileModule(
    `class FoldProbe { ${method.getText(source)} }\nFoldProbe`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText, {}) as new () => {
    call(run: (stores: unknown) => unknown): Result;
    slackTurnFold(request: object): Promise<Result>;
  };
  for (const runner of [true, false]) {
    const db = openStateDb(':memory:');
    try {
      const clock = { now: NOW };
      const turns = new TurnJobStoreLogic(db, () => clock.now);
      const fixture = maintenanceTurnJob('head');
      const head = {
        ...fixture,
        assignment: { ...fixture.assignment, model: 'local-stub/fold', runtimeContract: 'chickpea-v1', ownerIncarnation: 1 },
      } as typeof fixture;
      turns.enqueue(head);
      clock.now += 1;
      turns.freezeRuntimePlan('head', compileRuntimePlanV2({
        turn: head.turn, assignment: head.assignment, instructions: 'Help.', memoryEpoch: 1,
      }));
      const { instanceId } = turns.prepareFlueDispatch('head', 'Do the work', { generation: 'head' });
      if (runner) {
        turns.assignRunner('head');
        turns.confirmRunner('head');
      }
      turns.enqueue({
        ...head, id: 'late', evtKey: 'evt:late', msgKey: 'msg:late',
        turn: { ...head.turn, eventId: 'Ev_late', text: 'One more thing.', messageTs: '1800000000.000002' },
      });
      const probe = new Probe();
      probe.call = (run) => ({ ok: true, value: run({ turnJobs: turns }) });
      const claimed = await probe.slackTurnFold({
        phase: 'finish', headId: 'head', instanceId, received: 0, take: true,
      });
      const messages = claimed.ok ? (claimed.value as { messages: Array<{ turnJobId: string }> }).messages : [];
      assert.deepEqual(Array.from(messages, (message) => message.turnJobId), runner ? ['late'] : [],
        runner ? 'a runner head takes it' : 'an alarm head takes nothing');
      assert.equal(turns.runnerView('late').job?.fold?.headId, runner ? 'head' : undefined);
    } finally {
      db.close();
    }
  }
});

/** The production inbox drain, with its collaborators injected. */
function inboxDrainProbe(context: Record<string, unknown>) {
  const declarations = source.statements.filter((node) =>
    (ts.isFunctionDeclaration(node) && ['drainGatewayInbox', 'gatewayConversationKey', 'slackEventConversationKey'].includes(node.name?.text ?? '')) ||
    (ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) =>
      declaration.name.getText(source) === 'GATEWAY_INBOX_CONVERSATION_CONCURRENCY')));
  assert.equal(declarations.length, 4);
  const code = ts.transpileModule(`${declarations.map((node) => node.getText(source)).join('\n')}\ndrainGatewayInbox`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return vm.runInNewContext(code, {
    Promise, Map, Array, Math,
    GATEWAY_INBOX_MAX_DRAIN_BATCH: 8,
    localGatewayAppStores: () => ({ settings: {}, config: { getAgentFunding: () => ({ kind: 'ordinary' }) } }),
    localGatewayDeploymentClient: () => ({}),
    createPlatformProductTelemetry: () => ({}),
    localTurnEnqueue: () => undefined,
    gatewayDeliveryRetryDelayMs: () => 0,
    gatewayDeliveryFailureReason: () => 'failed',
    recordGatewayDeliveryDeadLetter() {},
    ...context,
  }) as (stores: unknown, env: unknown, onAdmitted?: () => void) => Promise<boolean>;
}

// Defects caught: a runner-mode drain that never verifies the identity (every
// hand-off goes without it), one that makes the admission wait for it, one
// that returns with the verification still running (it would belong to no
// invocation), and a verification failure that fails a delivery.
test('a runner-mode inbox drain verifies the bot identity beside the admissions and waits for it', async () => {
  for (const verificationFails of [false, true]) {
    const events: string[] = [];
    let releaseVerification!: () => void;
    const verification = new Promise<void>((resolve) => { releaseVerification = resolve; });
    const completed: string[] = [];
    const drain = inboxDrainProbe({
      processGatewaySlackEnvelope: async (envelope: { eventId: string }) => {
        events.push(`admitted:${envelope.eventId}`);
        return 'accepted';
      },
      resolveSlackInstallationExecutionContext: async (workspaceId: string) => {
        events.push(`verify:${workspaceId}`);
        await verification;
        events.push('verified');
        if (verificationFails) throw new Error('gateway_rate_limited');
        return {};
      },
    });
    const stores = {
      config: { getWorkspaceInstallation: () => undefined },
      turnJobs: { noteReceipt: () => () => undefined },
      gatewayInbox: {
        claimPending: () => [{
          id: 'inbox_1', attempts: 0, acceptedAt: 1,
          delivery: {
            kind: 'event.deliver',
            envelope: { eventId: 'Ev1', workspaceId: 'T_INBOX', event: { channel: 'C1', ts: '1.1' } },
          },
        }],
        complete: (id: string) => { completed.push(id); },
        hasPending: () => false,
      },
    };
    const drained = drain(stores, {}, () => events.push('handed_off'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(events, ['verify:T_INBOX', 'admitted:Ev1', 'handed_off'],
      'the admission and its hand-off do not wait for the verification');
    let returned = false;
    void drained.then(() => { returned = true; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(returned, false, 'the drain waits for the verification it started');
    releaseVerification();
    assert.equal(await drained, false);
    assert.deepEqual(completed, ['inbox_1'], 'a failed verification fails no delivery');
  }

  // The alarm executor resolves the identity itself, as before: nothing is verified here.
  let verified = 0;
  const alarmDrain = inboxDrainProbe({
    processGatewaySlackEnvelope: async () => 'accepted',
    resolveSlackInstallationExecutionContext: async () => { verified += 1; return {}; },
  });
  await alarmDrain({
    turnJobs: { noteReceipt: () => () => undefined },
    gatewayInbox: {
      claimPending: () => [{
        id: 'inbox_2', attempts: 0, acceptedAt: 1,
        delivery: { kind: 'event.deliver', envelope: { eventId: 'Ev2', workspaceId: 'T_INBOX', event: {} } },
      }],
      complete() {},
      hasPending: () => false,
    },
  }, {});
  assert.equal(verified, 0);
});


test('the actual turn batch reads no credential or key setting before ordinary funding is confirmed', async () => {
  const probe = new ProbeClass();
  const reads = [{ method: 'settingGetMany', args: [['anthropic']] }, { method: 'modelCredentialRead', args: ['anthropic'] }];
  for (const kind of ['ordinary', 'engine', 'unavailable', 'failed']) {
    let lookups = 0;
    let keyReads = 0;
    probe.configGetAgentFunding = async id => {
      assert.equal(id, 'agent');
      lookups++;
      return kind === 'failed' ? { ok: false, error: { code: 'internal' } } : { ok: true, value: { kind } };
    };
    probe.stateReadBatch = async batch => {
      assert.deepEqual(batch, reads);
      keyReads++;
      return [];
    };
    await probe.configReadTurnBatch('agent', reads);
    assert.equal(lookups, 1);
    assert.equal(keyReads, kind === 'ordinary' ? 1 : 0);
  }
});

test('engine funding skips even a legacy request for a binding', async () => {
  const probe = new ProbeClass();
  const funding = { ok: true, value: { kind: 'engine' } } as const;
  const binding = { method: 'slackAgentBindingGet', args: ['key'] };
  probe.configGetAgentFunding = async () => funding;
  probe.stateReadBatch = async () => assert.fail('unexpected admission read');
  assert.deepEqual([...await probe.configReadTurnBatch('agent', [
    { method: 'settingGetMany', args: [['anthropic']] }, binding, { method: 'modelCredentialRead', args: ['anthropic'] },
  ])], [funding]);
});

test('a released caller can edit a definition without carrying funding to the next revision', async () => {
  const names = ['configUpdateAgent', 'configArchiveAgent', 'configRestoreAgent', 'configUpdateAgentWithModelRoles'];
  const methods = stateClass.members.filter(member =>
    ts.isMethodDeclaration(member) && names.includes(member.name.getText(source)));
  assert.equal(methods.length, names.length);
  const Probe = vm.runInNewContext(ts.transpileModule(
    `class Probe { ${methods.map(method => method.getText(source)).join('\n')} }\nProbe`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText);
  const probe = new Probe();
  const config = new Proxy({}, { get: () => (...args: unknown[]) => args.at(-1) });
  probe.call = (run: (stores: object) => unknown) => run({ config });
  for (const name of names) {
    const args = name === 'configArchiveAgent' ? ['a', {}] : name === 'configUpdateAgentWithModelRoles'
      ? ['a', {}, [], 1] : name === 'configRestoreAgent' ? ['a', 1, 'old'] : ['a', {}, 1];
    assert.equal(await probe[name](...args), 'unverified');
    const creator = { kind: 'creator', membershipId: 'owner' };
    assert.equal(await probe[name](...args, creator), creator);
    await assert.rejects(probe[name](...args, null), /editor required/);
  }
});
