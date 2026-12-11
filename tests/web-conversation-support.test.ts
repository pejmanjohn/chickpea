import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
import { createLedgerSlackRunHandler, type LedgerSlackTurnExecutor } from '../src/slack/ledger-turn-driver.ts';
import { wakeNodeTurnRelay } from '../src/slack/node-turn-relay.ts';
import { drainSlackPresentationRepairs } from '../src/slack/presentation-repair.ts';
import type { SlackRunPresentationV3 } from '../src/slack/run-presentations.ts';
import { ThreadRunnerJobStore } from '../src/slack/thread-runner-jobs.ts';
import { runThreadRunnerAlarm, type ThreadRunnerLoopDeps } from '../src/slack/thread-runner-loop.ts';
import { executeTurnJob, type TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import { TurnJobStoreLogic, type PendingTurnJob, type RunnerTurnJobView } from '../src/slack/turn-jobs.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { installationWebConversationLevel } from '../src/slack/web-conversation-report.ts';
import {
  BUILD_WEB_CONVERSATION_LEVEL,
  runnerBeginView,
  WEB_CONVERSATION_SUPPORT_RETRY_MS,
  WEB_CONVERSATION_SUPPORT_WAIT_MS,
  WEB_TURN_NEEDS_LEVEL,
} from '../src/slack/web-conversation-support.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { opaqueId } from '../src/work/admission.ts';
import { DurableRunDriver } from '../src/work/driver.ts';
import { WorkStoreLogic } from '../src/work/store.ts';
import { prepareSubmitRun, type SubmitRunInput } from '../src/work/submit-run.ts';
import type { WorkStore } from '../src/work/types.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';

const WEB_CHANNEL = 'Dweb_abcdefghijklmnop';
const SLACK_CHANNEL = 'D1';
const CHANNELS = [WEB_CHANNEL, SLACK_CHANNEL];

/** A build that runs web turns, which a test names where this build is below it. */
const RUNS_WEB = { webConversationLevel: WEB_TURN_NEEDS_LEVEL };
const PAST_THE_WAIT = WEB_CONVERSATION_SUPPORT_WAIT_MS + 1;

test('this build declares the level of a build that runs nothing in a web conversation', () => {
  assert.equal(BUILD_WEB_CONVERSATION_LEVEL, 0, 'raised only by the change that completes web execution');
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
async function executed(channelId: string, patch: Partial<PendingTurnJob> = {}, build: { webConversationLevel?: number } = {}) {
  const calls: string[] = [];
  const retries: Array<number | undefined> = [];
  const record = (name: string) => async () => { calls.push(name); };
  const ports = {
    env: {},
    turnJobs: {
      recordAttempt: record('recordAttempt'), markRecoveryRequired: record('markRecoveryRequired'),
      markDelivered: async () => { calls.push('markDelivered'); return []; }, markError: record('markError'),
    },
    slack: { setActiveWork: record('setActiveWork'), release: record('release') },
    config: {},
    presentationState: { getRunPresentation: async () => undefined },
    telemetry: { capture() {} },
    resolveInstallation: async () => { calls.push('resolveInstallation'); return { workspaceId: 'T1', client: {} as WebClient }; },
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
  return { settled, calls, retries };
}

test('the turn executor leaves a web turn pending on this build, ends it once the wait is over, and runs it at the level it needs', async () => {
  const reattaching = { dispatchReceipt: { submissionId: 'sub_1', acceptedAt: new Date().toISOString() } as never };
  for (const patch of [{}, reattaching]) {
    const refused = await executed(WEB_CHANNEL, patch);
    assert.deepEqual(refused, { settled: false, calls: [], retries: [WEB_CONVERSATION_SUPPORT_RETRY_MS] },
      'nothing is resolved, recorded, dispatched or reattached, and the turn is driven again later');
  }
  assert.deepEqual(await executed(WEB_CHANNEL, { enqueuedAt: Date.now() - PAST_THE_WAIT }),
    { settled: true, calls: ['markError'], retries: [] },
    'the row ends as an error with no Slack installation resolved, and its thread goes on');

  const ran = await executed(WEB_CHANNEL, {}, RUNS_WEB);
  assert.deepEqual([ran.settled, ran.calls.includes('runTurn')], [true, true]);
  const slack = await executed(SLACK_CHANNEL, { enqueuedAt: Date.now() - PAST_THE_WAIT });
  assert.deepEqual([slack.settled, slack.calls.includes('runTurn'), slack.retries], [true, true, []],
    'a Slack turn runs as before, however long it waited');
});

/** A thread runner with one admitted job, whose state store row is in `channelId` and was admitted at the runner's start. */
function runner(
  db: ReturnType<typeof openStateDb>,
  channelId: string,
  view: Partial<RunnerTurnJobView> = {},
  build: { webConversationLevel?: number } = {},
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

test('a thread runner leaves a web turn admitted on this build, ends it once the wait is over, and runs it at the level it needs', async (t) => {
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

test('a thread runner on this build still runs a Slack turn', async (t) => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const h = runner(db, SLACK_CHANNEL);
  h.advance(PAST_THE_WAIT);
  await runThreadRunnerAlarm(h.deps);
  assert.deepEqual(h.events, [`execute:${SLACK_CHANNEL}`]);
});

test("a thread runner leaves a settled web turn's Slack interaction alone on this build, and stops owing it once the wait is over", async (t) => {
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
async function relayed(channelId: string, patch: Partial<PendingTurnJob> = {}, build: { webConversationLevel?: number } = {}) {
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

test('the Node relay leaves a web turn pending on this build, ends it once the wait is over, and runs it at the level it needs', async () => {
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
async function nodeCleanup(channelId: string, patch: Partial<PendingTurnJob> = {}, build: { webConversationLevel?: number } = {}) {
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

test("the Node relay leaves a settled web turn's Slack interaction alone on this build, and closes it once the wait is over", async () => {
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
async function repaired(channelId: string, build: { webConversationLevel?: number } = {}) {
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

test("the shared presentation repair drain leaves a web conversation's presentation alone on this build", async () => {
  assert.deepEqual(await repaired(WEB_CHANNEL), { touched: [], result: { attempted: 0, retryableRemaining: 0 } },
    'no repair attempt is recorded, no client is resolved, and no retry is armed for it');
  const supporting = await repaired(WEB_CHANNEL, RUNS_WEB);
  assert.deepEqual([supporting.touched, supporting.result.attempted], [['transitionRunPresentation'], 1]);
  const slack = await repaired(SLACK_CHANNEL);
  assert.deepEqual([slack.touched, slack.result.attempted], [['transitionRunPresentation'], 1], 'a Slack run is repaired as before');
});

/** The ledger handler over one turn per run id, recording what it wrote; a turn it takes up stops at its attempt. */
function ledgerHandler(jobs: Record<string, PendingTurnJob>, now: () => number, build: { webConversationLevel?: number } = {}) {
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

test('the ledger handler holds a web turn on this build, settles it once the wait is over, and takes it up at the level it needs', async () => {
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

function ledgerSubmission(suffix: string, createdAt: number): SubmitRunInput {
  const scope = `web-support:${suffix}`;
  return {
    work: { id: opaqueId('work', scope), kind: 'conversation', createdAt },
    binding: {
      id: opaqueId('binding', scope), adapterKind: 'slack',
      externalAccountId: opaqueId('account', 'web-support'),
      externalConversationId: opaqueId('conversation', scope), generation: 1,
      sourceVisibility: 'public', configMode: 'frozen_on_open',
      orderingKey: opaqueId('ordering', scope), createdAt,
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

test('a ledger drain on this build goes past a waiting web run to the Slack run behind it, and leaves the web run claimable', async (t) => {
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
  const enqueue = (id: string, channelId: string) => turns.enqueue({
    id, evtKey: `evt:${id}`, msgKey: `msg:${id}`,
    turn: { ...dm(channelId), eventId: `Ev_${id}` }, assignment: assignment(channelId),
  });
  enqueue('turn_web', WEB_CHANNEL);
  enqueue('turn_slack', SLACK_CHANNEL);
  const begin = (id: string, level?: unknown) => runnerBeginView(turns, id, level, clock);

  for (const level of [undefined, 0, 'one', 0.5]) {
    assert.throws(() => begin('turn_web', level), /cannot run a turn in a web conversation/,
      'a runner from before the level declares none, which reads as 0');
  }
  assert.equal(turns.runnerView('turn_web').status, 'pending', 'the row waits untouched');
  assert.equal(begin('turn_web', WEB_TURN_NEEDS_LEVEL).job?.id, 'turn_web');
  assert.equal(begin('turn_slack').job?.id, 'turn_slack', 'a Slack turn is handed to any runner');

  clock = NOW + PAST_THE_WAIT;
  assert.deepEqual(begin('turn_web'), { status: 'error', executor: 'alarm' },
    'the runner settles its job from the ended row, with no job to run');
  assert.equal(begin('turn_slack').job?.id, 'turn_slack');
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
  assert.throws(() => staged(web), /cannot run a turn in a web conversation/, 'this build stages no web turn');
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
    () => writeStagedTurnInput(unstaged, serializeSlackTurnInput(webInput), 1),
    /cannot run a turn in a web conversation/,
  );
  assert.equal(readStagedTurnInputJson(unstaged, 'turn_1'), undefined, 'nothing is staged on this build, so nothing can render');
  assert.throws(() => parseSlackTurnInput(serializeSlackTurnInput(webInput)), /cannot run a turn in a web conversation/,
    'an input a newer build staged is not rendered either');
  const sql = sqlStorage();
  assert.equal(
    writeStagedTurnInput(sql, serializeSlackTurnInput(webInput), 1, WEB_TURN_NEEDS_LEVEL).runtimePlan.conversation.channelId,
    WEB_CHANNEL,
  );
  assert.equal(parseSlackTurnInput(serializeSlackTurnInput(slackInput)).turnJobId, 'turn_1', 'a Slack turn stages as before');
});

test("the Slack Agent on this build takes no web conversation's plan as creation data", () => {
  const accepts = (channelId: string) => v.safeParse(ChickpeaSlack.initialData!, plan(channelId)).success;
  assert.deepEqual(CHANNELS.map(accepts), [false, true], 'a Slack plan is taken as before');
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
