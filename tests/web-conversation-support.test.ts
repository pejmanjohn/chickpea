import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import vm from 'node:vm';

process.env.SLACK_STATE_DB_PATH = ':memory:';

import type { WebClient } from '@slack/web-api';
import ts from 'typescript';
import * as v from 'valibot';

import {
  compileRuntimePlanV2,
  deriveRuntimePlanInstanceId,
  isRuntimePlanInstanceId,
  parseRuntimePlanV2,
  runtimePlanInstanceIdMatches,
} from '../src/agents/runtime-plan.ts';
import { ChickpeaSlack } from '../src/agents/slack-thread.ts';
import {
  createSlackTurnInput,
  parseSlackTurnInput,
  readStagedTurnInputJson,
  serializeSlackTurnInput,
  writeStagedTurnInput,
} from '../src/agents/turn-input.ts';
import { CHICKPEA_AGENT_ID } from '../src/config/agent-id.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import type { SlackStateStore } from '../src/slack/claim-store.ts';
import type { SlackPresentationStatePort } from '../src/slack/agent-view-presentation.ts';
import { AgentPromptFailure, promptSlackThreadAgent, WebTurnUnstaged } from '../src/slack/flue-dispatch.ts';
import { createLedgerSlackRunHandler, type LedgerSlackTurnExecutor } from '../src/slack/ledger-turn-driver.ts';
import { wakeNodeTurnRelay } from '../src/slack/node-turn-relay.ts';
import { drainSlackPresentationRepairs } from '../src/slack/presentation-repair.ts';
import type { SlackRunPresentationV3 } from '../src/slack/run-presentations.ts';
import { ThreadRunnerJobStore } from '../src/slack/thread-runner-jobs.ts';
import { runThreadRunnerAlarm, type ThreadRunnerLoopDeps } from '../src/slack/thread-runner-loop.ts';
import { executeTurnJob, type TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import { TurnJobStoreLogic, type PendingTurnJob, type RunnerTurnJobView } from '../src/slack/turn-jobs.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { isWebConversationId, webConversationIdSql } from '../src/slack/web-conversation-id.ts';
import { installationWebConversationLevel } from '../src/slack/web-conversation-report.ts';
import {
  BUILD_WEB_CONVERSATION_LEVEL,
  runnerBeginView,
  WEB_CONVERSATION_SUPPORT_RETRY_MS,
  WEB_CONVERSATION_SUPPORT_WAIT_MS,
  WEB_TURN_NEEDS_LEVEL,
  webTurnAwaitsSupport,
} from '../src/slack/web-conversation-support.ts';
import { NodeStateDb, openStateDb } from '../src/state/node-state-db.ts';
import { opaqueId } from '../src/work/admission.ts';
import { DurableRunDriver } from '../src/work/driver.ts';
import { WorkStoreLogic } from '../src/work/store.ts';
import { prepareSubmitRun, type SubmitRunInput } from '../src/work/submit-run.ts';
import type { WorkStore } from '../src/work/types.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';

const WEB_CHANNEL = 'Dweb_abcdefghijklmnop';
const SLACK_CHANNEL = 'D1';
const CHANNELS = [WEB_CHANNEL, SLACK_CHANNEL];

/** A build that runs web turns, as this one does. */
const RUNS_WEB = { webConversationLevel: WEB_TURN_NEEDS_LEVEL };
/** A build from before web turns: an object a deploy has not replaced yet. Each helper is that build unless told otherwise. */
const BELOW = { webConversationLevel: WEB_TURN_NEEDS_LEVEL - 1 };
const PAST_THE_WAIT = WEB_CONVERSATION_SUPPORT_WAIT_MS + 1;

test('this build declares the level a web turn needs', () => {
  assert.equal(BUILD_WEB_CONVERSATION_LEVEL, 1);
  assert.equal(WEB_TURN_NEEDS_LEVEL, 1);
});

function dm(channelId: string): NormalizedSlackTurn {
  return {
    workspaceId: 'T1', channelId, eventId: 'Ev1', text: 'What changed this week?',
    userId: 'U1', messageTs: '1793440000.000100', threadTs: '1793440000.000100',
    source: 'dm_message', channelType: 'im', contextMode: 'thread',
  };
}

function assignment(channelId: string): ResolvedAssignment {
  return {
    workspaceId: 'T1', channelId, agentId: CHICKPEA_AGENT_ID, model: 'local-stub/chickpea',
    runtimeContract: 'chickpea-v1', ownerIncarnation: 1,
    agent: {
      id: CHICKPEA_AGENT_ID, kind: 'system', revision: 1, name: 'Chickpea', instructions: 'Help.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    },
  };
}

function pendingJob(channelId: string, patch: Partial<PendingTurnJob> = {}): PendingTurnJob {
  return {
    id: 'turn_1', evtKey: 'evt:1', msgKey: 'msg:1', turn: dm(channelId), assignment: assignment(channelId),
    executionAuthority: 'legacy', attempts: 0, progress: {}, enqueuedAt: Date.now(), ...patch,
  } as PendingTurnJob;
}

function plan(channelId: string) {
  return compileRuntimePlanV2({ turn: dm(channelId), assignment: assignment(channelId), instructions: 'Help.', memoryEpoch: 1 });
}

/** One turn through `executeTurnJob`: what it wrote, whether it ran, and the retries it asked for. */
async function executed(
  channelId: string,
  patch: Partial<PendingTurnJob> = {},
  build: { webConversationLevel?: number } = BELOW,
  /** What the bound context answers when the executor asks whether a web turn may still run; `none`: it cannot ask. */
  authorization: 'allowed' | 'denied' | 'unavailable' | 'none' = 'allowed',
) {
  const calls: string[] = [];
  const classified: string[] = [];
  const retries: Array<number | undefined> = [];
  const record = (name: string) => async () => { calls.push(name); };
  const ports = {
    env: {},
    // The early Clef calls, which send the turn's text to the classifier.
    startJudgment: (turn: { text: string }) => { classified.push(turn.text); return undefined; },
    turnJobs: {
      recordAttempt: record('recordAttempt'), markRecoveryRequired: record('markRecoveryRequired'),
      markDelivered: async () => { calls.push('markDelivered'); return []; }, markError: record('markError'),
    },
    slack: { setActiveWork: record('setActiveWork'), release: record('release') },
    config: {},
    presentationState: { getRunPresentation: async () => undefined },
    telemetry: { capture() {} },
    resolveInstallation: async () => {
      calls.push('resolveInstallation');
      // The executor's resolver binds a web conversation's context with the turn's authorization.
      return {
        workspaceId: 'T1',
        client: {} as WebClient,
        ...(authorization === 'none' ? {} : { authorizeWebTurn: async () => authorization }),
      };
    },
    sandboxes: () => [],
    runTurn: async (_turn: unknown, _assignment: unknown, _env: unknown, options: { onDelivered?(): Promise<void> }) => {
      calls.push('runTurn');
      await options.onDelivered?.();
    },
  } as unknown as TurnExecutionPorts;
  const settled = await executeTurnJob(pendingJob(channelId, patch), ports, {
    latency: { lane: 'cloudflare', executor: 'alarm' },
    onRetry: (afterMs) => { retries.push(afterMs); },
    ...build,
  });
  return { settled, calls, retries, classified };
}

test('the turn executor leaves a web turn pending below the level, ends it once the wait is over, and runs it at the level it needs', async () => {
  const reattaching = { dispatchReceipt: { submissionId: 'sub_1', acceptedAt: new Date().toISOString() } as never };
  for (const patch of [{}, reattaching]) {
    const refused = await executed(WEB_CHANNEL, patch);
    assert.deepEqual(refused, { settled: false, calls: [], retries: [WEB_CONVERSATION_SUPPORT_RETRY_MS], classified: [] },
      'nothing is resolved, recorded, dispatched or reattached, and the turn is driven again later');
  }
  assert.deepEqual(await executed(WEB_CHANNEL, { enqueuedAt: Date.now() - PAST_THE_WAIT }),
    { settled: true, calls: ['markError'], retries: [], classified: [] },
    'the row ends as an error with no Slack installation resolved, and its thread goes on');

  const ran = await executed(WEB_CHANNEL, {}, RUNS_WEB);
  assert.deepEqual([ran.settled, ran.calls.includes('runTurn')], [true, true]);
  const slack = await executed(SLACK_CHANNEL, { enqueuedAt: Date.now() - PAST_THE_WAIT });
  assert.deepEqual([slack.settled, slack.calls.includes('runTurn'), slack.retries], [true, true, []],
    'a Slack turn runs as before, however long it waited');
});

test('the turn executor authorizes a web turn again before it dispatches or reattaches it, and ends a refused one with no Slack call', async () => {
  const reattaching = { dispatchReceipt: { submissionId: 'sub_1', acceptedAt: new Date().toISOString() } as never };
  for (const patch of [{}, reattaching]) {
    for (const refusal of ['denied', 'none'] as const) {
      assert.deepEqual(await executed(WEB_CHANNEL, patch, RUNS_WEB, refusal),
        { settled: true, calls: ['resolveInstallation', 'markError'], retries: [], classified: [] },
        `${refusal}: the row ends as not runnable, nothing is dispatched or reattached, and its thread goes on`);
    }
    const asked = await executed(WEB_CHANNEL, patch, RUNS_WEB, 'unavailable');
    assert.deepEqual([asked.settled, asked.calls, asked.retries.length], [false, ['resolveInstallation'], 1],
      'a store or Slack that could not answer leaves the turn to be asked again');
  }
  const slack = await executed(SLACK_CHANNEL, {}, RUNS_WEB, 'none');
  assert.deepEqual([slack.settled, slack.calls.includes('runTurn')], [true, true], 'a Slack DM turn is not asked');
  assert.equal(slack.classified.length, 1, 'and its text is classified beside the installation\'s resolution, as before');
  for (const authorization of ['allowed', 'denied', 'unavailable', 'none'] as const) {
    assert.deepEqual((await executed(WEB_CHANNEL, {}, RUNS_WEB, authorization)).classified, [],
      `${authorization}: a web turn's text leaves for no classifier ahead of its authorization`);
  }
});

/** A thread runner with one admitted job, whose state store row is in `channelId` and was admitted at the runner's start. */
function runner(
  db: ReturnType<typeof openStateDb>,
  channelId: string,
  view: Partial<RunnerTurnJobView> = {},
  build: { webConversationLevel?: number } = BELOW,
) {
  const jobs = new ThreadRunnerJobStore(db);
  jobs.admit({ id: 'turn_1', threadKey: 'thread', payload: {} }, 1);
  const events: string[] = [];
  let clock = 1_000;
  const row = (): RunnerTurnJobView => ({
    status: 'pending', executor: 'runner',
    job: pendingJob(channelId, { executor: 'runner', enqueuedAt: 1_000 } as never), ...view,
  });
  const deps: ThreadRunnerLoopDeps = {
    jobs,
    turns: {
      view: async () => row(),
      begin: async () => ({ view: row(), settings: {} }),
      markDelivered: async () => [],
      markError: async () => { events.push('markError'); },
    },
    execute: async (job) => {
      events.push(`execute:${job.turn.channelId}`);
      jobs.settleTerminal(job.id, 'done', clock);
      return true;
    },
    repairInteraction: async (job) => { events.push(`repair:${job.turn.channelId}`); },
    clearActiveWork: async () => {},
    armBackstop: async () => {},
    carried: new Map(),
    failures: { count: 0 },
    now: () => clock,
    sink: { info() {} },
    ...build,
  };
  return { jobs, deps, events, advance: (ms: number) => { clock += ms; } };
}

test('a thread runner leaves a web turn admitted below the level, ends it once the wait is over, and runs it at the level it needs', async (t) => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const h = runner(db, WEB_CHANNEL);
  const refused = await runThreadRunnerAlarm(h.deps);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.jobs.status().jobs, { admitted: 1 }, 'the job keeps its place in its thread');
  assert.equal(refused.nextAlarmAt, 1_000 + WEB_CONVERSATION_SUPPORT_RETRY_MS, 'and is looked at again later');

  h.advance(PAST_THE_WAIT);
  await runThreadRunnerAlarm(h.deps);
  await runThreadRunnerAlarm(h.deps);
  assert.deepEqual(h.events, ['markError'], 'it never executes, and the state store row is ended as an error');
  assert.deepEqual(h.jobs.status().jobs, { error: 1 });

  const able = openStateDb(':memory:');
  t.after(() => able.close());
  const supporting = runner(able, WEB_CHANNEL, {}, RUNS_WEB);
  await runThreadRunnerAlarm(supporting.deps);
  assert.deepEqual(supporting.events, [`execute:${WEB_CHANNEL}`]);
});

test('a thread runner below the level still runs a Slack turn', async (t) => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const h = runner(db, SLACK_CHANNEL);
  h.advance(PAST_THE_WAIT);
  await runThreadRunnerAlarm(h.deps);
  assert.deepEqual(h.events, [`execute:${SLACK_CHANNEL}`]);
});

test("a thread runner leaves a settled web turn's Slack interaction alone below the level, and stops owing it once the wait is over", async (t) => {
  const settledRunner = (channelId: string, build?: { webConversationLevel?: number }) => {
    const db = openStateDb(':memory:');
    t.after(() => db.close());
    const h = runner(db, channelId, { status: 'done', cleanupPending: true }, build);
    h.jobs.settle('turn_1', 'done', 1);
    return h;
  };
  const slack = settledRunner(SLACK_CHANNEL);
  await runThreadRunnerAlarm(slack.deps);
  assert.deepEqual(slack.events, [`repair:${SLACK_CHANNEL}`], 'a Slack turn is repaired as before');

  const supporting = settledRunner(WEB_CHANNEL, RUNS_WEB);
  await runThreadRunnerAlarm(supporting.deps);
  assert.deepEqual(supporting.events, [`repair:${WEB_CHANNEL}`]);

  const h = settledRunner(WEB_CHANNEL);
  const first = await runThreadRunnerAlarm(h.deps);
  assert.equal(first.nextAlarmAt, 1_000 + WEB_CONVERSATION_SUPPORT_RETRY_MS, 'the repair is owed and checked again later');
  assert.equal(h.jobs.dueCleanups(1_000 + WEB_CONVERSATION_SUPPORT_RETRY_MS)[0]?.cleanupAttempts, 0, 'with no attempt spent');
  h.advance(PAST_THE_WAIT);
  const last = await runThreadRunnerAlarm(h.deps);
  assert.deepEqual(h.events, []);
  assert.deepEqual([h.jobs.nextCleanupAt(), last.nextAlarmAt], [undefined, undefined], 'no later alarm is armed for it');
});

/** A Slack client that records the name of every method called on it. */
function recordingClient(calls: string[]): WebClient {
  const api = (path: string): unknown => new Proxy(async () => { calls.push(path); return { ok: true }; }, {
    get: (_target, key) => api(`${path}.${String(key)}`),
  });
  return new Proxy({}, { get: (_target, key) => api(String(key)) }) as WebClient;
}

/** One wake of the Node relay over a single pending turn in `channelId`. */
async function relayed(channelId: string, patch: Partial<PendingTurnJob> = {}, build: { webConversationLevel?: number } = BELOW) {
  const calls: string[] = [];
  const record = (name: string) => async () => { calls.push(name); };
  let settled = false;
  const state = {
    listPendingTurns: async () => (settled ? [] : [pendingJob(channelId, patch)]),
    freezeRuntimePlan: record('freezeRuntimePlan'),
    prepareFlueDispatch: record('prepareFlueDispatch'),
    reconcileFlueExistingInstance: record('reconcileFlueExistingInstance'),
    recordFlueReceipt: record('recordFlueReceipt'),
    recordFlueSettlement: record('recordFlueSettlement'),
    matchFlueObservation: record('matchFlueObservation'),
    markTurnRecoveryRequired: record('markTurnRecoveryRequired'),
    recordTurnAttempt: record('recordTurnAttempt'),
    recordInteractionIntent: record('recordInteractionIntent'),
    recordSlackInteractionProgress: record('recordSlackInteractionProgress'),
    markTurnDelivered: async () => { calls.push('markTurnDelivered'); settled = true; },
    markTurnError: async () => { calls.push('markTurnError'); settled = true; },
    discardTurn: record('discardTurn'),
    setActiveWork: record('setActiveWork'),
  } as unknown as SlackStateStore;
  await wakeNodeTurnRelay(undefined, {
    state,
    work: {} as unknown as WorkStore,
    executeTurn: (async () => { calls.push('executeTurn'); }) as never,
    ...build,
  });
  return { calls, pending: !settled };
}

test('the Node relay leaves a web turn pending below the level, ends it once the wait is over, and runs it at the level it needs', async () => {
  assert.deepEqual(await relayed(WEB_CHANNEL), { calls: [], pending: true },
    'no attempt is spent and the row waits for the next wake');
  assert.deepEqual(await relayed(WEB_CHANNEL, { enqueuedAt: Date.now() - PAST_THE_WAIT }),
    { calls: ['markTurnError'], pending: false }, 'the row ends as an error, with nothing executed');

  const ran = await relayed(WEB_CHANNEL, {}, RUNS_WEB);
  assert.deepEqual([ran.calls.includes('executeTurn'), ran.pending], [true, false]);
  const slack = await relayed(SLACK_CHANNEL, { enqueuedAt: Date.now() - PAST_THE_WAIT });
  assert.deepEqual([slack.calls.includes('executeTurn'), slack.pending], [true, false], 'a Slack turn runs as before');
});

/** One wake of the Node relay over a delivered turn in `channelId` whose Slack reaction is still to remove. */
async function nodeCleanup(channelId: string, patch: Partial<PendingTurnJob> = {}, build: { webConversationLevel?: number } = BELOW) {
  const slackCalls: string[] = [];
  const recorded: unknown[] = [];
  const acknowledgment = { channelId, messageTs: '1793440000.000100', name: 'eyes', created: true, cleanup: 'pending' as const };
  const state = {
    listPendingSlackInteractionCleanups: async () => [pendingJob(channelId, { progress: { slackInteraction: { acknowledgment } }, ...patch })],
    recordSlackInteractionProgress: async (_id: string, progress: unknown) => { recorded.push(progress); },
    setActiveWork: async () => {},
  } as unknown as SlackStateStore;
  await wakeNodeTurnRelay(undefined, {
    state, work: {} as unknown as WorkStore, client: recordingClient(slackCalls), executeTurn: (async () => {}) as never, ...build,
  });
  return { slackCalls, recorded };
}

test("the Node relay leaves a settled web turn's Slack interaction alone below the level, and closes it once the wait is over", async () => {
  assert.deepEqual(await nodeCleanup(WEB_CHANNEL), { slackCalls: [], recorded: [] }, 'no Slack call and no write while it waits');
  const closed = await nodeCleanup(WEB_CHANNEL, { enqueuedAt: Date.now() - PAST_THE_WAIT });
  assert.deepEqual(closed.slackCalls, []);
  assert.deepEqual(closed.recorded.map((patch) => (patch as { acknowledgment: { cleanup: string } }).acknowledgment.cleanup), ['done'],
    'no later sweep lists it');

  assert.deepEqual((await nodeCleanup(WEB_CHANNEL, {}, RUNS_WEB)).slackCalls, ['reactions.remove']);
  assert.deepEqual((await nodeCleanup(SLACK_CHANNEL, { enqueuedAt: Date.now() - PAST_THE_WAIT })).slackCalls, ['reactions.remove'],
    'a Slack turn is cleaned up as before');
});

/** A terminal presentation that still owes a repair, rooted in `channelId`. */
function owedRepair(channelId: string): SlackRunPresentationV3 {
  return {
    schemaVersion: 3, runId: 'run_1', turnJobId: 'turn_1', repairRequired: true, lifecyclePhase: 'terminal',
    root: { workspaceId: 'T1', channelId, threadTs: '1793440000.000100', requesterUserId: 'U1' },
    owner: { kind: 'chickpea' },
    terminalDelivery: { state: 'abandoned' },
    agentSession: {},
    activityProjection: { surface: 'message', state: 'hidden' },
    cleanup: { state: 'not_required' },
    stream: { state: 'none' },
  } as unknown as SlackRunPresentationV3;
}

/** The repair drain the state store, the Node relay and a thread runner share, over one presentation. */
async function repaired(
  channelId: string,
  build: { webConversationLevel?: number; authorizeWebTurn?: () => Promise<'allowed' | 'denied' | 'unavailable'> } = BELOW,
) {
  const touched: string[] = [];
  const state = new Proxy({}, {
    get: (_target, key) => async () => { touched.push(String(key)); throw new Error('stop here'); },
  }) as SlackPresentationStatePort;
  const result = await drainSlackPresentationRepairs({
    presentations: [owedRepair(channelId)],
    state,
    resolveClient: async () => { touched.push('resolveClient'); return {} as WebClient; },
    now: () => 1_000,
    ...build,
  });
  return { touched, result };
}

test("the shared presentation repair drain leaves a web conversation's presentation alone below the level", async () => {
  assert.deepEqual(await repaired(WEB_CHANNEL), { touched: [], result: { attempted: 0, retryableRemaining: 0 } },
    'no repair attempt is recorded, no client is resolved, and no retry is armed for it');
  const supporting = await repaired(WEB_CHANNEL, { ...RUNS_WEB, authorizeWebTurn: async () => 'allowed' });
  assert.deepEqual([supporting.touched, supporting.result.attempted], [['transitionRunPresentation'], 1]);
  const unrepaired = { touched: [], result: { attempted: 0, retryableRemaining: 0 } };
  assert.deepEqual(await repaired(WEB_CHANNEL, { ...RUNS_WEB, authorizeWebTurn: async () => 'unavailable' }), unrepaired,
    'unavailable: the person\'s chat rule is asked first, and nothing of the run is touched');
  assert.deepEqual(await repaired(WEB_CHANNEL, { ...RUNS_WEB, authorizeWebTurn: async () => { throw new Error('unreachable store'); } }), unrepaired);
  // A refusal records an attempt and repairs nothing: no client is resolved for it.
  const refused = { touched: ['transitionRunPresentation'], result: { attempted: 0, retryableRemaining: 0 } };
  assert.deepEqual(await repaired(WEB_CHANNEL, { ...RUNS_WEB, authorizeWebTurn: async () => 'denied' }), refused);
  assert.deepEqual(await repaired(WEB_CHANNEL, RUNS_WEB), refused, 'a drain that cannot ask repairs no web run');
  const slack = await repaired(SLACK_CHANNEL);
  assert.deepEqual([slack.touched, slack.result.attempted], [['transitionRunPresentation'], 1], 'a Slack run is repaired as before');
});

// Defect caught: a refused web presentation asking the chat rule, and Slack behind it, on every drain.
test('a web presentation whose person is refused is asked again only after the repair backoff', async () => {
  let asked = 0;
  let stored = owedRepair(WEB_CHANNEL);
  const state = {
    transitionRunPresentation: async ({ mutation }: { mutation: { kind: string; nextRetryAt: number } }) => {
      assert.equal(mutation.kind, 'record_repair_attempt');
      stored = { ...stored, repair: { attempts: (stored.repair?.attempts ?? 0) + 1, nextRetryAt: mutation.nextRetryAt } } as SlackRunPresentationV3;
      return { outcome: 'applied', presentation: stored };
    },
  } as unknown as SlackPresentationStatePort;
  const drain = (now: number) => drainSlackPresentationRepairs({
    presentations: [stored],
    state,
    resolveClient: async () => assert.fail('a refused run is not repaired'),
    now: () => now,
    ...RUNS_WEB,
    authorizeWebTurn: async () => { asked += 1; return 'denied'; },
  });
  assert.deepEqual(await drain(1_000), { attempted: 0, retryableRemaining: 0 });
  const retryAt = stored.repair!.nextRetryAt!;
  assert.ok(retryAt > 1_000);
  assert.deepEqual(await drain(2_000), { attempted: 0, retryableRemaining: 1, nextRetryAt: retryAt }, 'not asked again before its backoff');
  assert.equal(asked, 1);
  await drain(retryAt);
  assert.equal(asked, 2, 'and asked again once it is due');
  assert.ok(stored.repair!.nextRetryAt! - retryAt > retryAt - 1_000, 'with a longer wait each time');
});

/** The ledger handler over one turn per run id, recording what it wrote; a turn it takes up stops at its attempt. */
function ledgerHandler(jobs: Record<string, PendingTurnJob>, now: () => number, build: { webConversationLevel?: number } = BELOW) {
  const calls: string[] = [];
  const handler = createLedgerSlackRunHandler({
    work: {} as unknown as WorkStore,
    turns: {
      getPendingByRunId: async (runId: string) => jobs[runId],
      recordAttempt: async (id: string) => { calls.push(`recordAttempt:${id}`); throw new Error('stop here'); },
      markError: async (id: string) => { calls.push(`markError:${id}`); },
    } as never,
    client: {} as WebClient,
    executeTurn: (async () => { calls.push('executeTurn'); }) as LedgerSlackTurnExecutor,
    now,
    ...build,
  });
  return { calls, handler };
}

function ledgerJob(channelId: string, enqueuedAt: number, id = 'turn_1'): PendingTurnJob {
  return pendingJob(channelId, { id, executionAuthority: 'ledger', runId: 'run_1', enqueuedAt } as never);
}

/** One claim of the ledger handler for a turn in `channelId`, in either phase. */
async function ledgerHandled(job: PendingTurnJob, phase: 'execution' | 'delivery', build?: { webConversationLevel?: number }) {
  const { calls, handler } = ledgerHandler({ run_1: job }, () => 1_000, build);
  const claim = { run: { id: 'run_1' }, binding: { adapterKind: 'slack' }, phase } as never;
  return { result: await handler(claim).catch(() => 'taken up' as const), calls };
}

test('the ledger handler holds a web turn below the level, settles it once the wait is over, and takes it up at the level it needs', async () => {
  for (const phase of ['execution', 'delivery'] as const) {
    assert.deepEqual(await ledgerHandled(ledgerJob(WEB_CHANNEL, 1_000), phase), {
      result: {
        kind: 'requeue',
        reasonCode: 'web_conversation_unsupported',
        retryAfterMs: WEB_CONVERSATION_SUPPORT_RETRY_MS,
        heldForDrain: true,
      },
      calls: [],
    }, `${phase}: no attempt is spent`);
  }
  assert.deepEqual(await ledgerHandled(ledgerJob(WEB_CHANNEL, 1_000 - PAST_THE_WAIT), 'execution'), {
    result: { kind: 'settled', reasonCode: 'web_conversation_unsupported', terminalDisposition: 'skipped' },
    calls: ['markError:turn_1'],
  }, 'the run settles with no delivery and its row ends as an error');

  const takenUp = { result: 'taken up', calls: ['recordAttempt:turn_1'] };
  assert.deepEqual(await ledgerHandled(ledgerJob(WEB_CHANNEL, 1_000), 'execution', RUNS_WEB), takenUp);
  assert.deepEqual(await ledgerHandled(ledgerJob(SLACK_CHANNEL, 1_000 - PAST_THE_WAIT), 'execution'), takenUp,
    'a Slack turn is taken up as before');
});

function ledgerSubmission(suffix: string, createdAt: number, ordering = suffix): SubmitRunInput {
  const scope = `web-support:${suffix}`;
  return {
    work: { id: opaqueId('work', scope), kind: 'conversation', createdAt },
    binding: {
      id: opaqueId('binding', scope), adapterKind: 'slack',
      externalAccountId: opaqueId('account', 'web-support'),
      externalConversationId: opaqueId('conversation', scope), generation: 1,
      sourceVisibility: 'public', configMode: 'frozen_on_open',
      orderingKey: opaqueId('ordering', `web-support:${ordering}`), createdAt,
    },
    trigger: {
      runId: opaqueId('run', scope), runKind: 'interactive', kind: 'slack_fixture',
      ref: opaqueId('trigger', scope), dedupeKey: opaqueId('dedupe', scope),
      body: 'Do the work', createdAt,
    },
    actor: { ref: opaqueId('actor', 'web-support'), trustTier: 'member' },
    sourceContextWatermark: opaqueId('watermark', scope),
    safeConfig: {
      schemaVersion: 1, profileId: 'agent_canary', configuredModel: 'local-stub/canary',
      snapshotDigest: 'a'.repeat(64), capabilityDigest: 'b'.repeat(64),
      skillNames: [], connectionIds: [], repositoryIds: [], memoryMode: 'public',
      ceilings: { maxModelAttempts: 20, maxToolCalls: 1_000, maxActionAttempts: 0, timeoutMs: 900_000 },
    },
    execution: { authority: 'ledger', coordinatorKind: 'interactive', authorityEpoch: 1 },
    audit: { eventId: opaqueId('audit', scope), idempotencyKey: opaqueId('auditkey', scope) },
  };
}

test('a ledger drain below the level goes past a waiting web run to the Slack run behind it, and leaves the web run claimable', async (t) => {
  const NOW = 1_940_000_000_000;
  let clock = NOW;
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const work = new WorkStoreLogic(db, { now: () => clock });
  const web = work.admitShadowRun(prepareSubmitRun(ledgerSubmission('web', NOW))).run;
  const slack = work.admitShadowRun(prepareSubmitRun(ledgerSubmission('slack', NOW + 1))).run;
  clock = NOW + 2;
  const { calls, handler } = ledgerHandler({
    [web.id]: ledgerJob(WEB_CHANNEL, NOW, 'turn_web'),
    [slack.id]: ledgerJob(SLACK_CHANNEL, NOW, 'turn_slack'),
  }, () => clock);
  const claimed: string[] = [];
  const driver = new DurableRunDriver(work, {
    ownerId: 'driver', authorityEpoch: 1, leaseDurationMs: 30_000, maxClaims: 4, concurrency: 1, now: () => clock,
    handle: async (claim) => {
      claimed.push(claim.run.id);
      return handler(claim).catch(() => ({ kind: 'completed' as const }));
    },
  });

  const drained = await driver.drain();
  assert.deepEqual(claimed, [web.id, slack.id], 'the older web run is claimed once, and the drain goes on to the Slack run');
  assert.deepEqual(calls, ['recordAttempt:turn_slack'], 'only the Slack turn spends an attempt');
  assert.deepEqual([drained.requeued, drained.completed, drained.retryAfterMs], [1, 1, WEB_CONVERSATION_SUPPORT_RETRY_MS]);
  const released = work.getRun(web.id)!;
  assert.deepEqual([released.status, released.leaseOwner], ['queued', null], 'its lease is released when the drain ends');

  clock += WEB_CONVERSATION_SUPPORT_RETRY_MS;
  const again = work.claimNextInteractiveRun({ ownerId: 'later', authorityEpoch: 1, leaseDurationMs: 30_000, claimedAt: clock });
  assert.deepEqual([again?.run.id, again?.phase], [web.id, 'execute'], 'a later drain claims it again');
});

/** The state store's answer to a runner's `begin`, over its real turn rows. */
test('the state store hands a web turn to no runner below the level it needs, and ends it once the wait is over', (t) => {
  const NOW = 1_940_000_000_000;
  let clock = NOW;
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const turns = new TurnJobStoreLogic(db, () => clock);
  const enqueue = (id: string, channelId: string) => turns.enqueueInTransaction({
    id, evtKey: `evt:${id}`, msgKey: `msg:${id}`,
    turn: { ...dm(channelId), eventId: `Ev_${id}` }, assignment: assignment(channelId),
  });
  enqueue('turn_web', WEB_CHANNEL);
  enqueue('turn_slack', SLACK_CHANNEL);
  const begin = (id: string, level?: unknown, storeLevel: number = WEB_TURN_NEEDS_LEVEL) =>
    runnerBeginView(turns, id, level, clock, storeLevel);

  for (const level of [undefined, 0, 'one', 0.5]) {
    assert.throws(() => begin('turn_web', level), /cannot run a turn in a web conversation/,
      'a runner from before the level declares none, which reads as 0');
  }
  assert.throws(() => begin('turn_web', WEB_TURN_NEEDS_LEVEL, BELOW.webConversationLevel), /cannot run a turn in a web conversation/,
    'a store below the level hands a web turn to no runner, whatever level the runner declares');
  assert.equal(turns.runnerView('turn_web').status, 'pending', 'the row waits untouched');
  assert.equal(runnerBeginView(turns, 'turn_web', BUILD_WEB_CONVERSATION_LEVEL, clock).job?.id, 'turn_web',
    "this build's store hands it to this build's runner");
  assert.equal(runnerBeginView(turns, 'turn_slack', undefined, clock).job?.id, 'turn_slack', 'a Slack turn is handed to any runner');

  clock = NOW + PAST_THE_WAIT;
  assert.deepEqual(begin('turn_web'), { status: 'error', executor: 'alarm' },
    'the runner settles its job from the ended row, with no job to run');
  assert.equal(begin('turn_slack').job?.id, 'turn_slack');
});

// Defect caught: the SQL test for a web conversation id drifts from isWebConversationId (a wildcard, a case, a length or
// a non-ASCII character read differently), so Usage and markError file a conversation the rest of Chickpea does not.
test('the SQL condition for a web conversation id agrees with isWebConversationId, in a WHERE clause and in a CASE', () => {
  const db = new DatabaseSync(':memory:', { limits: { likePatternLength: 50 } });
  const where = db.prepare(`SELECT 1 AS web WHERE ${webConversationIdSql('?1')}`);
  const cased = db.prepare(`SELECT CASE WHEN ${webConversationIdSql('?1')} THEN 1 ELSE 0 END AS web`);
  const tail = 'abcdefghijklmnop';
  const ids = [
    WEB_CHANNEL, 'Dweb_zzzzzzzzzzzz2347', SLACK_CHANNEL, null, '', 'Dweb_',
    `Dweb_${tail.slice(1)}`, `Dweb_${tail}a`, `xDweb_${tail.slice(1)}`, `dweb_${tail}`, `DWEB_${tail}`,
    ...['A', 'Z', '0', '1', '8', '9', '_', '*', '?', '[', ']', '^', '-', '%', ' ', 'é', '\u{1F600}'].flatMap((odd) => [
      `Dweb_${odd}${tail.slice(1)}`, `Dweb_${tail.slice(1)}${odd}`, `Dweb_${tail.slice(0, 7)}${odd}${tail.slice(8)}`,
    ]),
  ];
  for (const id of ids) {
    const expected = isWebConversationId(id);
    assert.equal(where.get(id) !== undefined, expected, `WHERE: ${JSON.stringify(id)}`);
    assert.equal((cased.get(id) as { web: number }).web === 1, expected, `CASE: ${JSON.stringify(id)}`);
  }
  db.close();
});

// Defect caught: markError told a web turn from a Slack one with a GLOB pattern longer than a Durable Object's SQLite
// runs, so there every job that exhausted its attempts threw before it was marked, and stayed pending.
test('a job that exhausted its attempts ends as an error on a store with a Durable Object\'s SQLite limits, and only a web turn\'s cleanup is closed', (t) => {
  const db = new NodeStateDb(new DatabaseSync(':memory:', { limits: { likePatternLength: 50 } }));
  t.after(() => db.close());
  const turns = new TurnJobStoreLogic(db, () => 1_940_000_000_000);
  const exhausted = (id: string, channelId: string) => {
    turns.enqueueInTransaction({
      id, evtKey: `evt:${id}`, msgKey: `msg:${id}`,
      turn: { ...dm(channelId), eventId: `Ev_${id}` }, assignment: assignment(channelId),
    });
    turns.recordSlackInteractionProgress(id, {
      acknowledgment: { channelId, messageTs: '1793440000.000100', name: 'eyes', created: true, cleanup: 'pending' },
    });
    turns.markError(id);
    return turns.runnerView(id).status;
  };

  assert.equal(exhausted('turn_web', WEB_CHANNEL), 'error');
  assert.equal(turns.hasPendingSlackInteractionCleanup(), false, 'a web turn owes Slack no cleanup');
  assert.equal(exhausted('turn_slack', SLACK_CHANNEL), 'error');
  assert.equal(turns.hasPendingSlackInteractionCleanup(), true, 'a Slack turn still owes its reaction\'s removal');
});

/**
 * `parseSlackTurnInput` as the build before web conversations shipped it
 * (commit caa48e46), beside the plan checks it imports. Its private field
 * checks pass everything: the version check comes before them.
 */
function parserBeforeWebConversations(): (value: unknown) => { turnJobId: string } {
  const source = readFileSync(
    new URL('./fixtures/web-conversations/turn-input-parser-caa48e46.ts.txt', import.meta.url), 'utf8',
  ).replace('export function', 'function');
  const code = ts.transpileModule(`${source}\nparseSlackTurnInput`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return vm.runInNewContext(code, {
    JSON, Error, Array, TextEncoder,
    SLACK_TURN_INPUT_SCHEMA_VERSION: 1,
    MAX_MEMORY_BLOCK_BYTES: 80 * 1024,
    MAX_TURN_JOB_ID_CHARS: 200,
    exactRecord: (value: unknown) => value,
    validTurnJobId: (value: unknown) => value,
    boundedString: (value: unknown) => value,
    parseStagedObservation: (value: unknown) => value,
    parseTurnEnvelope: (value: unknown) => value,
    isRuntimePlanInstanceId, parseRuntimePlanV2, runtimePlanInstanceIdMatches,
  }) as (value: unknown) => { turnJobId: string };
}

test("a web turn's input stages under a version the build before web conversations refuses, and only at the level a web turn needs", () => {
  const web = plan(WEB_CHANNEL);
  const slack = plan(SLACK_CHANNEL);
  const staged = (runtimePlan: typeof web, build?: { webConversationLevel?: number }) => createSlackTurnInput({
    turnJobId: 'turn_1', instanceId: deriveRuntimePlanInstanceId(runtimePlan), runtimePlan, ...build,
  });
  assert.throws(() => staged(web, BELOW), /cannot run a turn in a web conversation/, 'a build below the level stages no web turn');
  assert.equal(staged(web).schemaVersion, 2, 'this build stages one');
  const webInput = staged(web, RUNS_WEB);
  const slackInput = staged(slack);
  assert.equal(slackInput.schemaVersion, 1, 'a Slack turn stages as it always has');
  assert.equal(webInput.schemaVersion, 2);

  const before = parserBeforeWebConversations();
  assert.equal(before(serializeSlackTurnInput(slackInput)).turnJobId, 'turn_1', 'the older Agent object reads a Slack turn');
  assert.throws(() => before(serializeSlackTurnInput(webInput)), /schemaVersion is unsupported/,
    'and refuses a web turn before it reads the plan');
  assert.equal(before({ ...webInput, schemaVersion: 1 }).turnJobId, 'turn_1',
    'which it would run as a Slack turn under the Slack version: why a web turn has its own');

  assert.throws(
    () => parseSlackTurnInput({ ...webInput, schemaVersion: 1 }, WEB_TURN_NEEDS_LEVEL),
    /schemaVersion does not match its conversation/,
    'a host from before web conversations stages a web turn as a Slack turn, which is refused',
  );
  assert.throws(() => parseSlackTurnInput({ ...slackInput, schemaVersion: 2 }), /schemaVersion does not match its conversation/);

  const unstaged = sqlStorage();
  assert.throws(
    () => writeStagedTurnInput(unstaged, serializeSlackTurnInput(webInput), 1, BELOW.webConversationLevel),
    /cannot run a turn in a web conversation/,
  );
  assert.equal(readStagedTurnInputJson(unstaged, 'turn_1'), undefined, 'nothing is staged below the level, so nothing can render');
  assert.throws(() => parseSlackTurnInput(serializeSlackTurnInput(webInput), BELOW.webConversationLevel), /cannot run a turn in a web conversation/,
    'an input a newer build staged is not rendered either');
  const sql = sqlStorage();
  assert.equal(
    writeStagedTurnInput(sql, serializeSlackTurnInput(webInput), 1).runtimePlan.conversation.channelId,
    WEB_CHANNEL,
    'this build stages and renders it',
  );
  assert.equal(parseSlackTurnInput(serializeSlackTurnInput(slackInput)).turnJobId, 'turn_1', 'a Slack turn stages as before');
});

test("the Slack Agent takes a web conversation's plan as creation data only at the level a web turn needs", () => {
  const accepts = (channelId: string) => v.safeParse(ChickpeaSlack.initialData!, plan(channelId)).success;
  assert.deepEqual(CHANNELS.map(accepts), [true, true], 'this build takes both');
  assert.deepEqual(CHANNELS.map((channelId) => webTurnAwaitsSupport(channelId, BELOW.webConversationLevel)), [true, false],
    'by the check that refuses a web plan below the level, and a Slack plan never');
});

/** A Cloudflare installation whose state store answers the question as `answer` says. */
function deployed(answer: (kind: string) => unknown) {
  const asked: string[] = [];
  const env = scopeInstallationEnv({
    CHICKPEA_TENANCY: 'installation',
    TAG_STATE: {
      getByName: (name: string) => ({
        threadRunnerTurn: async (op: { kind: string }) => {
          asked.push(`${name} ${op.kind}`);
          return answer(op.kind);
        },
      }),
    },
  }, { installationId: 'inst_a' });
  return { env, asked };
}

test("the installation's web conversation level is its own state store's", async () => {
  const supporting = deployed(() => ({ ok: true, value: 1 }));
  assert.equal(await installationWebConversationLevel(supporting.env), 1);
  // Defect caught: a Worker below the level serving the chat routes beside a state store a deploy already replaced.
  assert.equal(await installationWebConversationLevel(deployed(() => ({ ok: true, value: 1 })).env, 0), 0, 'never above the routes\' own build');
  assert.equal(await installationWebConversationLevel(deployed(() => ({ ok: true, value: 2 })).env, 1), 1);
  assert.ok(supporting.asked.length === 1 && supporting.asked[0]!.includes('inst_a') &&
    supporting.asked[0]!.endsWith(' webConversationLevel'), supporting.asked.join(', '));

  const before = deployed(() => ({ ok: false, error: { code: 'internal', message: 'Unknown thread runner operation.' } }));
  assert.equal(await installationWebConversationLevel(before.env), 0, 'a store from before the question refuses it');
  for (const value of [0, true, '1', 1.5, -1, null]) {
    assert.equal(await installationWebConversationLevel(deployed(() => ({ ok: true, value })).env), 0, `${String(value)} is no level above 0`);
  }
  const unreachable = deployed(() => { throw new Error('Durable Object request timed out'); });
  assert.equal(await installationWebConversationLevel(unreachable.env), 0, 'a store that cannot be asked counts as 0');

  assert.equal(await installationWebConversationLevel(undefined), BUILD_WEB_CONVERSATION_LEVEL, 'Node is one process: its own build answers');
  assert.equal(await installationWebConversationLevel(undefined, 1), 1);
});

// Defect caught: an ended web turn whose row still names a Slack cleanup, so
// a runner from before the check attempts it and the row and its claims stay
// pinned.
test("a web turn that ends as an error owes no cleanup, and a delivered one's cleanup is handed to its runner as a Slack turn's is", (t) => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const turns = new TurnJobStoreLogic(db);
  const owing = (id: string, channelId: string) => {
    turns.enqueueInTransaction({
      id, evtKey: `evt:${id}`, msgKey: `msg:${id}`,
      turn: { ...dm(channelId), workspaceId: `T_${id}`, eventId: `Ev_${id}` }, assignment: assignment(channelId),
    });
    turns.recordSlackInteractionProgress(id, {
      acknowledgment: { channelId, messageTs: '1793440000.000100', name: 'eyes', created: true, cleanup: 'pending' },
    });
  };
  const state = (id: string) => {
    const view = turns.runnerView(id);
    return [view.status, view.cleanupPending ?? false, view.job?.id, turns.countPendingDeliveriesForWorkspace(`T_${id}`)];
  };

  owing('web_abandoned', WEB_CHANNEL);
  turns.markError('web_abandoned');
  assert.deepEqual(state('web_abandoned'), ['error', false, undefined, 0],
    'the cleanup closes with the row, in the same write as its end, and pins nothing');

  owing('web_delivered', WEB_CHANNEL);
  turns.markDelivered('web_delivered');
  assert.deepEqual(state('web_delivered'), ['done', true, 'web_delivered', 1],
    'the cleanup is removed from the web conversation by the runner that ran the turn');

  for (const [id, end] of [['slack_error', 'markError'], ['slack_done', 'markDelivered']] as const) {
    owing(id, SLACK_CHANNEL);
    turns[end](id);
    assert.deepEqual(state(id), [end === 'markError' ? 'error' : 'done', true, id, 1], 'a Slack turn keeps its cleanup as before');
  }
});

/** One turn through `executeTurnJob` whose dispatch fails with `failure`: its attempt writes, and the retries it asked for. */
async function executedFailing(channelId: string, failure: Error, patch: Partial<PendingTurnJob> = {}) {
  const attempts: number[] = [];
  const retries: Array<number | undefined> = [];
  const ports = {
    env: {},
    turnJobs: {
      recordAttempt: async (_id: string, attempt: number) => { attempts.push(attempt); },
      markRecoveryRequired: async () => {}, markDelivered: async () => [], markError: async () => { attempts.push(-1); },
    },
    slack: { setActiveWork: async () => {}, release: async () => {} },
    config: {},
    presentationState: { getRunPresentation: async () => undefined },
    telemetry: { capture() {} },
    resolveInstallation: async () => ({ workspaceId: 'T1', client: {} as WebClient, authorizeWebTurn: async () => 'allowed' as const }),
    sandboxes: () => [],
    runTurn: async () => { throw failure; },
  } as unknown as TurnExecutionPorts;
  const settled = await executeTurnJob(pendingJob(channelId, patch), ports, {
    latency: { lane: 'cloudflare', executor: 'alarm' },
    onRetry: (afterMs) => { retries.push(afterMs); },
    ...RUNS_WEB,
  });
  return { settled, attempts, retries };
}

// Defects caught: a web turn that an Agent object from before web
// conversations refuses spending its attempts in seconds and ending with a
// recovery result, and that wait going on past the turn's admission deadline.
test("a web turn whose input an older Agent object refuses waits with no attempt spent, until its wait is over", async (t) => {
  t.mock.method(console, 'error', () => undefined);
  t.mock.method(console, 'warn', () => undefined);
  const before = parserBeforeWebConversations();
  const staging = async (channelId: string) => {
    const runtimePlan = plan(channelId);
    const instanceId = deriveRuntimePlanInstanceId(runtimePlan);
    return promptSlackThreadAgent({
      message: 'hello', turnId: 'turn_1', conversationKey: 'T1:D:1.0', requestedModel: 'local-stub/chickpea',
      memoryBlock: '', runtimePlan, ...RUNS_WEB,
      state: { dispatchEnvelope: { idempotencyKey: 'turn_1', instanceId } },
      // The Agent object's side of staging, as the build before web conversations ran it.
      stageTurnInput: async (input: Parameters<typeof serializeSlackTurnInput>[0]) => {
        before(serializeSlackTurnInput(input));
        throw new Error('stop here');
      },
    } as never).then(() => assert.fail('staging failed'), (error: unknown) => error);
  };
  const refused = await staging(WEB_CHANNEL);
  assert.ok(refused instanceof WebTurnUnstaged, 'the refusal of a web turn is told apart from a failed dispatch');
  assert.match(String(refused.cause), /schemaVersion is unsupported/);
  const slackFailure = await staging(SLACK_CHANNEL);
  assert.ok(slackFailure instanceof AgentPromptFailure && !(slackFailure instanceof WebTurnUnstaged),
    "a Slack turn's failed staging is the retryable failure it was");

  assert.deepEqual(await executedFailing(WEB_CHANNEL, refused),
    { settled: false, attempts: [1, 0], retries: [WEB_CONVERSATION_SUPPORT_RETRY_MS] },
    'the executor gives the attempt back and looks again later');
  const late = await executedFailing(WEB_CHANNEL, refused, { enqueuedAt: Date.now() - PAST_THE_WAIT });
  assert.deepEqual([late.settled, late.attempts], [false, [1]], 'past the wait a refusal spends attempts like any failed dispatch');
  const slack = await executedFailing(SLACK_CHANNEL, slackFailure as Error);
  assert.deepEqual([slack.settled, slack.attempts], [false, [1]], 'a Slack turn spends its attempt as before');

  const ledger = async (channelId: string, failure: unknown, enqueuedAt: number) => {
    const attempts: number[] = [];
    const handler = createLedgerSlackRunHandler({
      work: {} as unknown as WorkStore,
      turns: {
        getPendingByRunId: async () => ledgerJob(channelId, enqueuedAt),
        recordAttempt: async (_id: string, attempt: number) => { attempts.push(attempt); },
      } as never,
      client: {} as WebClient,
      executeTurn: (async () => { throw failure; }) as LedgerSlackTurnExecutor,
      now: () => 1_000,
      ...RUNS_WEB,
    });
    const result = await handler({ run: { id: 'run_1' }, binding: { adapterKind: 'slack' }, phase: 'execute', fencingToken: 1 } as never);
    return { result, attempts };
  };
  assert.deepEqual(await ledger(WEB_CHANNEL, refused, 1_000), {
    result: {
      kind: 'requeue', reasonCode: 'web_conversation_unsupported',
      retryAfterMs: WEB_CONVERSATION_SUPPORT_RETRY_MS, heldForDrain: true,
    },
    attempts: [1, 0],
  }, 'the ledger handler gives the attempt back and holds the Run for the drain');
  const ordinary = { result: { kind: 'requeue', reasonCode: 'flue_reattachment_interrupted' }, attempts: [1] };
  assert.deepEqual(await ledger(WEB_CHANNEL, refused, 1_000 - PAST_THE_WAIT), ordinary, 'past the wait it is an ordinary failed dispatch');
  assert.deepEqual(await ledger(SLACK_CHANNEL, slackFailure, 1_000), ordinary, 'as a Slack turn always is');
});

// Defect caught: waiting web runs taking the drain's whole claim budget on
// every pass, so the Slack runs behind them wait until the web runs end.
test('waiting web runs take none of a ledger drain\'s claim budget', async (t) => {
  const NOW = 1_940_000_000_000;
  let clock = NOW;
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const work = new WorkStoreLogic(db, { now: () => clock });
  const jobs: Record<string, PendingTurnJob> = {};
  const web = [0, 1, 2, 3, 4].map((index) => {
    const run = work.admitShadowRun(prepareSubmitRun(ledgerSubmission(`budget-web-${index}`, NOW + index))).run;
    jobs[run.id] = ledgerJob(WEB_CHANNEL, NOW, `turn_web_${index}`);
    return run.id;
  });
  const slack = work.admitShadowRun(prepareSubmitRun(ledgerSubmission('budget-slack', NOW + 10))).run;
  jobs[slack.id] = ledgerJob(SLACK_CHANNEL, NOW, 'turn_slack');
  clock = NOW + 20;
  const { calls, handler } = ledgerHandler(jobs, () => clock);
  const claimed: string[] = [];
  const drained = await new DurableRunDriver(work, {
    ownerId: 'driver', authorityEpoch: 1, leaseDurationMs: 30_000, maxClaims: 4, concurrency: 4, now: () => clock,
    handle: async (claim) => {
      claimed.push(claim.run.id);
      return handler(claim).catch(() => ({ kind: 'completed' as const }));
    },
  }).drain();
  assert.deepEqual(claimed, [...web, slack.id], 'five waiting web runs, more than the budget of four, and then the Slack run');
  assert.deepEqual(calls, ['recordAttempt:turn_slack']);
  assert.deepEqual([drained.requeued, drained.completed], [web.length, 1]);
  assert.deepEqual(web.map((id) => work.getRun(id)!.leaseOwner), web.map(() => null), 'every held lease is released when the drain ends');
});

// Defect caught: a failure between ending an abandoned web turn's row and
// settling its Run leaving a Run whose next claim finds no row and enters
// recovery, which blocks every later Run of its conversation.
test("a web run whose turn ended before its Run settled is settled on its next claim, and the run behind it goes on", async (t) => {
  t.mock.method(console, 'warn', () => undefined);
  const NOW = 1_940_000_000_000;
  let clock = NOW;
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const work = new WorkStoreLogic(db, { now: () => clock });
  const turns = new TurnJobStoreLogic(db, () => clock);
  const admit = (suffix: string, channelId: string, at: number) => {
    const run = work.admitShadowRun(prepareSubmitRun(ledgerSubmission(suffix, at, 'one-conversation'))).run;
    turns.enqueueInTransaction({
      id: `turn_${suffix}`, evtKey: `evt:${suffix}`, msgKey: `msg:${suffix}`, runId: run.id, executionAuthority: 'ledger',
      turn: { ...dm(channelId), eventId: `Ev_${suffix}`, messageTs: `1793440000.00${at - NOW}00` }, assignment: assignment(channelId),
    });
    return run;
  };
  const web = admit('web', WEB_CHANNEL, NOW);
  const slack = admit('slack', SLACK_CHANNEL, NOW + 1);
  const attempted: string[] = [];
  const handler = createLedgerSlackRunHandler({
    work: {} as unknown as WorkStore,
    turns: {
      getPendingByRunId: (runId: string) => turns.getPendingByRunId(runId),
      endedTurnChannelByRunId: (runId: string) => turns.endedTurnChannelByRunId(runId),
      markError: (id: string) => turns.markError(id),
      recordAttempt: async (id: string) => { attempted.push(id); throw new Error('stop here'); },
    } as never,
    client: {} as WebClient,
    executeTurn: (async () => {}) as LedgerSlackTurnExecutor,
    now: () => clock,
    ...BELOW,
  });
  let settlesFail = 1;
  const driver = new DurableRunDriver({
    claimNextInteractiveRun: (input) => work.claimNextInteractiveRun(input),
    renewRunLease: (input) => work.renewRunLease(input),
    releaseRunLease: (input) => {
      if (input.outcome === 'settled' && settlesFail-- > 0) throw new Error('store unavailable');
      return work.releaseRunLease(input);
    },
  }, {
    ownerId: 'driver', authorityEpoch: 1, leaseDurationMs: 30_000, maxClaims: 4, concurrency: 1, now: () => clock,
    handle: (claim) => handler(claim).catch(() => ({ kind: 'completed' as const })),
  });

  clock = NOW + PAST_THE_WAIT;
  await assert.rejects(driver.drain(), /store unavailable/);
  assert.deepEqual([turns.runnerView('turn_web').status, work.getRun(web.id)!.status === 'settled'], ['error', false],
    "the turn's row ended and its Run did not settle");

  clock += 30_001;
  const drained = await driver.drain();
  assert.deepEqual([work.getRun(web.id)!.status, drained.recoveryRequired], ['settled', 0], 'the next claim settles the Run');
  assert.deepEqual(attempted, ['turn_slack'], 'and the Slack run behind it in the same conversation is taken up');
  assert.equal(work.getRun(slack.id)!.status === 'recovery_required', false);
});
