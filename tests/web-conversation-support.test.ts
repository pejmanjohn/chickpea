import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

process.env.SLACK_STATE_DB_PATH = ':memory:';

import type { WebClient } from '@slack/web-api';
import * as v from 'valibot';

import { compileRuntimePlanV2, deriveRuntimePlanInstanceId } from '../src/agents/runtime-plan.ts';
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
import { createLedgerSlackRunHandler, type LedgerSlackTurnExecutor } from '../src/slack/ledger-turn-driver.ts';
import { wakeNodeTurnRelay } from '../src/slack/node-turn-relay.ts';
import { ThreadRunnerJobStore } from '../src/slack/thread-runner-jobs.ts';
import { runThreadRunnerAlarm, type ThreadRunnerLoopDeps } from '../src/slack/thread-runner-loop.ts';
import { executeTurnJob, type TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import type { PendingTurnJob, RunnerTurnJobView } from '../src/slack/turn-jobs.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { installationSupportsWebConversations } from '../src/slack/web-conversation-report.ts';
import {
  buildSupportsWebConversations,
  useWebConversationSupportForTests,
  WEB_CONVERSATION_SUPPORT_RETRY_MS,
} from '../src/slack/web-conversation-support.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { WorkStore } from '../src/work/types.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';

const WEB_CHANNEL = 'Dweb_abcdefghijklmnop';
const SLACK_CHANNEL = 'D1';
const CHANNELS = [WEB_CHANNEL, SLACK_CHANNEL];

/** A build from before web conversations, for one test. */
function olderBuild(t: TestContext): void {
  useWebConversationSupportForTests(false);
  t.after(() => useWebConversationSupportForTests(undefined));
}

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
    executionAuthority: 'legacy', attempts: 0, progress: {}, ...patch,
  } as PendingTurnJob;
}

function plan(channelId: string) {
  return compileRuntimePlanV2({ turn: dm(channelId), assignment: assignment(channelId), instructions: 'Help.', memoryEpoch: 1 });
}

/** One turn through `executeTurnJob`: what it wrote, whether it ran, and the retries it asked for. */
async function executed(channelId: string, patch: Partial<PendingTurnJob> = {}) {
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
  });
  return { settled, calls, retries };
}

test('the turn executor leaves a web turn pending on a build that cannot run it, and runs it on one that can', async (t) => {
  const ran = await executed(WEB_CHANNEL);
  assert.equal(ran.settled, true);
  assert.equal(ran.calls.includes('runTurn'), true, 'this build runs a web turn');

  olderBuild(t);
  const reattaching = { dispatchReceipt: { submissionId: 'sub_1', acceptedAt: new Date().toISOString() } as never };
  for (const patch of [{}, reattaching]) {
    const refused = await executed(WEB_CHANNEL, patch);
    assert.deepEqual(refused, { settled: false, calls: [], retries: [WEB_CONVERSATION_SUPPORT_RETRY_MS] },
      'nothing is resolved, recorded, dispatched or reattached, and the turn is driven again later');
  }
  const slack = await executed(SLACK_CHANNEL);
  assert.deepEqual([slack.settled, slack.calls.includes('runTurn'), slack.retries], [true, true, []],
    'a Slack turn runs as before');
});

/** A thread runner with one admitted job, whose state store row is in `channelId`. */
function runner(db: ReturnType<typeof openStateDb>, channelId: string, view: Partial<RunnerTurnJobView> = {}) {
  const jobs = new ThreadRunnerJobStore(db);
  jobs.admit({ id: 'turn_1', threadKey: 'thread', payload: {} }, 1);
  const events: string[] = [];
  let clock = 1_000;
  const row = (): RunnerTurnJobView => ({
    status: 'pending', executor: 'runner', job: pendingJob(channelId, { executor: 'runner' } as never), ...view,
  });
  const deps: ThreadRunnerLoopDeps = {
    jobs,
    turns: {
      view: async () => row(),
      begin: async () => ({ view: row(), settings: {} }),
      markDelivered: async () => [],
      markError: async () => {},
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
  };
  return { jobs, deps, events, advance: (ms: number) => { clock += ms; } };
}

test('a thread runner leaves a web turn admitted on a build that cannot run it, and runs it on one that can', async (t) => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const h = runner(db, WEB_CHANNEL);
  useWebConversationSupportForTests(false);
  t.after(() => useWebConversationSupportForTests(undefined));
  const refused = await runThreadRunnerAlarm(h.deps);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.jobs.status().jobs, { admitted: 1 }, 'the job keeps its place in its thread');
  assert.equal(refused.nextAlarmAt, 1_000 + WEB_CONVERSATION_SUPPORT_RETRY_MS, 'and is looked at again later');

  useWebConversationSupportForTests(undefined);
  h.advance(WEB_CONVERSATION_SUPPORT_RETRY_MS);
  await runThreadRunnerAlarm(h.deps);
  assert.deepEqual(h.events, [`execute:${WEB_CHANNEL}`], 'the build that replaces it runs the turn');
});

test('a thread runner on a build that cannot run web turns still runs a Slack turn', async (t) => {
  olderBuild(t);
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const h = runner(db, SLACK_CHANNEL);
  await runThreadRunnerAlarm(h.deps);
  assert.deepEqual(h.events, [`execute:${SLACK_CHANNEL}`]);
});

test("a thread runner repairs a settled web turn's Slack interaction only on a build that can run web turns", async (t) => {
  for (const channelId of CHANNELS) {
    const db = openStateDb(':memory:');
    t.after(() => db.close());
    const h = runner(db, channelId, { status: 'done', cleanupPending: true });
    h.jobs.settle('turn_1', 'done', 1);
    useWebConversationSupportForTests(false);
    t.after(() => useWebConversationSupportForTests(undefined));
    const first = await runThreadRunnerAlarm(h.deps);
    if (channelId === SLACK_CHANNEL) {
      assert.deepEqual(h.events, [`repair:${SLACK_CHANNEL}`], 'a Slack turn is repaired as before');
      continue;
    }
    assert.deepEqual(h.events, []);
    assert.equal(first.nextAlarmAt, 1_000 + WEB_CONVERSATION_SUPPORT_RETRY_MS, 'the repair is owed and checked again later');
    useWebConversationSupportForTests(undefined);
    h.advance(WEB_CONVERSATION_SUPPORT_RETRY_MS);
    await runThreadRunnerAlarm(h.deps);
    assert.deepEqual(h.events, [`repair:${WEB_CHANNEL}`]);
  }
});

/** One wake of the Node relay over a single pending turn in `channelId`. */
async function relayed(channelId: string) {
  const calls: string[] = [];
  const record = (name: string) => async () => { calls.push(name); };
  let delivered = false;
  const state = {
    listPendingTurns: async () => (delivered ? [] : [pendingJob(channelId)]),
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
    markTurnDelivered: async () => { calls.push('markTurnDelivered'); delivered = true; },
    discardTurn: record('discardTurn'),
    setActiveWork: record('setActiveWork'),
  } as unknown as SlackStateStore;
  await wakeNodeTurnRelay(undefined, {
    state,
    work: {} as unknown as WorkStore,
    executeTurn: (async () => { calls.push('executeTurn'); }) as never,
  });
  return { calls, pending: !delivered };
}

test('the Node relay leaves a web turn pending on a build that cannot run it, and runs it on one that can', async (t) => {
  const ran = await relayed(WEB_CHANNEL);
  assert.equal(ran.calls.includes('executeTurn'), true, 'this build runs a web turn');
  assert.equal(ran.pending, false);

  olderBuild(t);
  assert.deepEqual(await relayed(WEB_CHANNEL), { calls: [], pending: true },
    'no attempt is spent and the row waits for the next wake');
  const slack = await relayed(SLACK_CHANNEL);
  assert.deepEqual([slack.calls.includes('executeTurn'), slack.pending], [true, false], 'a Slack turn runs as before');
});

/** One claim of the ledger driver for a turn in `channelId`, in either phase. */
async function ledgerHandled(channelId: string, phase: 'execution' | 'delivery') {
  const calls: string[] = [];
  const handler = createLedgerSlackRunHandler({
    work: {} as unknown as WorkStore,
    turns: {
      getPendingByRunId: async () => pendingJob(channelId, { executionAuthority: 'ledger', runId: 'run_1' } as never),
      recordAttempt: async () => { calls.push('recordAttempt'); throw new Error('stop here'); },
    } as never,
    client: {} as WebClient,
    executeTurn: (async () => { calls.push('executeTurn'); }) as LedgerSlackTurnExecutor,
  });
  const claim = { run: { id: 'run_1' }, binding: { adapterKind: 'slack' }, phase } as never;
  return { result: await handler(claim).catch(() => 'taken up' as const), calls };
}

test('the ledger driver requeues a web turn on a build that cannot run it, and takes it up on one that can', async (t) => {
  assert.deepEqual(await ledgerHandled(WEB_CHANNEL, 'execution'), { result: 'taken up', calls: ['recordAttempt'] });

  olderBuild(t);
  for (const phase of ['execution', 'delivery'] as const) {
    assert.deepEqual(await ledgerHandled(WEB_CHANNEL, phase), {
      result: {
        kind: 'requeue',
        reasonCode: 'web_conversation_unsupported',
        retryAfterMs: WEB_CONVERSATION_SUPPORT_RETRY_MS,
      },
      calls: [],
    }, `${phase}: the lease is released for a later claim and no attempt is spent`);
  }
  assert.deepEqual(await ledgerHandled(SLACK_CHANNEL, 'execution'), { result: 'taken up', calls: ['recordAttempt'] },
    'a Slack turn is taken up as before');
});

test("the Agent object accepts a web turn's input only under the web version, and only on a build that can run it", (t) => {
  const web = plan(WEB_CHANNEL);
  const slack = plan(SLACK_CHANNEL);
  const staged = (runtimePlan: typeof web) => createSlackTurnInput({
    turnJobId: 'turn_1', instanceId: deriveRuntimePlanInstanceId(runtimePlan), runtimePlan,
  });
  const webInput = staged(web);
  const slackInput = staged(slack);
  assert.equal(slackInput.schemaVersion, 1, 'a Slack turn stages as it always has');
  assert.equal(webInput.schemaVersion, 2, 'an Agent object from before web conversations refuses this version');

  const sql = sqlStorage();
  assert.equal(writeStagedTurnInput(sql, serializeSlackTurnInput(webInput), 1).runtimePlan.conversation.channelId, WEB_CHANNEL);
  assert.throws(
    () => parseSlackTurnInput({ ...webInput, schemaVersion: 1 }),
    /schemaVersion does not match its conversation/,
    'a host from before web conversations stages a web turn as a Slack turn, which is refused',
  );
  assert.throws(() => parseSlackTurnInput({ ...slackInput, schemaVersion: 2 }), /schemaVersion does not match its conversation/);

  olderBuild(t);
  const unstaged = sqlStorage();
  assert.throws(
    () => writeStagedTurnInput(unstaged, serializeSlackTurnInput(webInput), 1),
    /cannot run a turn in a web conversation/,
  );
  assert.equal(readStagedTurnInputJson(unstaged, 'turn_1'), undefined, 'nothing is staged, so nothing can render');
  assert.throws(() => parseSlackTurnInput(serializeSlackTurnInput(webInput)), /cannot run a turn in a web conversation/,
    'an input staged before the object was replaced by an older build is not rendered either');
  assert.equal(parseSlackTurnInput(serializeSlackTurnInput(slackInput)).turnJobId, 'turn_1', 'a Slack turn stages as before');
});

test("the Slack Agent takes a web conversation's plan as creation data only on a build that can run it", (t) => {
  const accepts = (channelId: string) => v.safeParse(ChickpeaSlack.initialData!, plan(channelId)).success;
  assert.deepEqual(CHANNELS.map(accepts), [true, true]);
  olderBuild(t);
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

test("the installation supports web conversations when its own state store's build says so", async (t) => {
  const supporting = deployed(() => ({ ok: true, value: true }));
  assert.equal(await installationSupportsWebConversations(supporting.env), true);
  assert.ok(supporting.asked.length === 1 && supporting.asked[0]!.includes('inst_a') &&
    supporting.asked[0]!.endsWith(' supportsWebConversations'), supporting.asked.join(', '));

  const before = deployed(() => ({ ok: false, error: { code: 'internal', message: 'Unknown thread runner operation.' } }));
  assert.equal(await installationSupportsWebConversations(before.env), false, 'a store from before the question refuses it');
  const without = deployed(() => ({ ok: true, value: false }));
  assert.equal(await installationSupportsWebConversations(without.env), false);
  const unreachable = deployed(() => { throw new Error('Durable Object request timed out'); });
  assert.equal(await installationSupportsWebConversations(unreachable.env), false, 'a store that cannot be asked is not taken as supporting');

  assert.equal(await installationSupportsWebConversations(undefined), true, 'Node is one process: its own build answers');
  olderBuild(t);
  assert.equal(buildSupportsWebConversations(), false);
  assert.equal(await installationSupportsWebConversations(undefined), false);
});
