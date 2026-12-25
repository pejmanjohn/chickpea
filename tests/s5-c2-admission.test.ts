import { opaqueId } from '../src/work/opaque-id.ts';
import { hostedClaude } from './fixtures/hosted-claude.ts';
import { claudeSource } from './fixtures/workspace-source.ts';
import { sourceGeneration } from '../src/sandbox/native/engine-source-contract.ts';
const scope = { installation: claudeSource.installationId, connection: sourceGeneration(claudeSource) };
import { reachable } from './helpers/import-graph.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';
import ts from 'typescript';

import * as timing from '../src/observability/handoff-timing.ts';
import * as planReads from '../src/slack/turn-plan-reads.ts';
import { withLane, delivery, AGENT_MENTION } from './helpers/gateway-admission-lane.ts';
import { opaqueTurnRef } from '../src/observability/runtime-latency.ts';
import { engineAdmission, type EngineAdmissionFacts } from '../src/sandbox/native/engine-prediction.ts';
import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { openEngineTurn } from '../src/agents/engine-turn.ts';
import { compileRuntimePlanV2, deriveSlackTurnInstanceId } from '../src/agents/runtime-plan.ts';
import { slackTurnSubmissionId } from '../src/agents/turn-input.ts';
import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import type { EngineLinkCall, EngineLinkResult, EngineTurnRef } from '../src/sandbox/native/engine-contract.ts';
import { engineHost, MainTiming } from '../src/sandbox/native/engine-host.ts';
import { serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import type { EngineTrace } from '../src/sandbox/native/engine-timing.ts';
import { receiptRunnerWake } from '../src/slack/receipt-runner-wake.ts';
import { admissionAgentInstance } from '../src/slack/admission-agent-wake.ts';
import {
  discardFolded, prepareAtHandoff, releaseAdmission, releaseStoredAdmission,
} from '../src/slack/engine-admission.ts';
import { runTurn, type RunTurnOptions } from '../src/slack/run-turn.ts';
import { ThreadRunnerJobStore } from '../src/slack/thread-runner-jobs.ts';
import { runThreadRunnerAlarm } from '../src/slack/thread-runner-loop.ts';
import { TurnJobStoreLogic, type PendingTurnJob } from '../src/slack/turn-jobs.ts';
import { isWebConversationId } from '../src/slack/web-conversation-id.ts';
import { configureWorkspaceSubscriptionEnrollment, workspaceSubscriptionEnabled } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { routeFor } from '../src/config/model-routing.ts';
import { ConfigStoreLogic } from '../src/config/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { useOfflineEngineLaneForTests } from './fixtures/engine-binding.ts';
import { setup, startCommand, turn } from './fixtures/engine-container.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';

const { agentId, turnJobId } = turn;
const ownerMembershipId = 'member_owner';
const route = { engine: 'claude-code' as const };
const model = 'anthropic/' + turn.apiModel;
const facts: EngineAdmissionFacts = {
  firstHandoff: true, web: false, pending: true, runnable: true, queuedBehind: false, dispatched: false,
  enabled: true, lifecycle: 'active', binding: true, turnJobId, instanceId: turn.instanceId,
  flueSubmissionId: turn.flueSubmissionId, agentId, actor: ownerMembershipId, model, route,
};

test('eligibility fails closed on every missing fact and projects only the engine reference', () => {
  assert.deepEqual(engineAdmission(facts), turn);
  assert.deepEqual(engineAdmission({ ...facts, route: { ...route, engine: 'codex' }, model: 'openai/gpt-5.5' }),
    { ...turn, engine: 'codex', apiModel: 'gpt-5.5' });
  assert.equal(engineAdmission({ ...facts, route: { ...route, engine: 'codex' }, model: 'openai/gpt-5.4' }), 'model');
  for (const key of Object.keys(facts)) {
    assert.equal(typeof engineAdmission({ ...facts, [key]: undefined }), 'string', key);
  }
});

function pending(): PendingTurnJob {
  const job = turnJob(turnJobId);
  return {
    ...job, attempts: 0, progress: {}, executionAuthority: 'legacy',
    turn: { ...job.turn, actorMembershipId: ownerMembershipId },
    assignment: {
      ...job.assignment, model, agentId, modelRoute: {
        version: 1, tableRevision: '1/anthropic/workspace-subscription/claude-code', harness: route.engine, provider: 'anthropic', payer: 'workspace-subscription',
        modelsPolicyId: 'anthropic.catalog.v1', sendPolicyId: 'claude-code.v1',
        connection: { installationId: 'deployment', workspaceId: job.turn.workspaceId, generation: 'fixture',
          selectionRevision: 'selection', ref: 'access', endpointPolicyId: 'test' },
      }, runtimeContract: 'chickpea-v1',
      agent: { ...job.assignment.agent, id: agentId, enabled: true, lifecycle: 'active', creatorMembershipId: ownerMembershipId },
    },
  };
}

function fixture(t: TestContext) {
  const f = setup(t);
  const job = pending();
  const instanceId = deriveSlackTurnInstanceId(job.turn, job.assignment, undefined);
  const calls: EngineLinkCall[] = [];
  const sandbox = { async engineLink(call: EngineLinkCall): Promise<EngineLinkResult> {
    calls.push(call);
    return f.link(call);
  } };
  const env = {
    TAG_STATE: { getByName: () => ({ async engineScope() { return { ok: true, value: scope }; } }) },
    ENGINE: { idFromName: (name: string) => name, get: (id: string) => {
      assert.equal(id, engineSandboxId(turnJobId));
      return sandbox;
    } },
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([route]),
  };
  useOfflineEngineLaneForTests(env);
  t.after(() => useOfflineEngineLaneForTests(undefined));
  const prepare = () => prepareAtHandoff(env, job, true, false, instanceId, { queuedBehind: () => false });
  const ref = async (): Promise<EngineTurnRef> => ({
    ...turn, instanceId, flueSubmissionId: await slackTurnSubmissionId(instanceId, job.id),
  });
  const phase = async () => (await f.deps.store.read()).phase;
  const traces: EngineTrace[] = [];
  const decisions: unknown[] = [];
  const marks: Record<string, unknown>[] = [];
  t.mock.method(console, 'info', (record: EngineTrace | { event: string }) => {
    if (record.event === 'handoff_call') marks.push({ ...record });
    if (record.event === 'chickpea.native_engine.handoff') decisions.push(record);
    else if ('spans' in record) traces.push(record);
  });
  async function gone(expected = 'cold') {
    for (let i = 0; i < 100 && await phase() !== expected; i++) await setImmediate();
    assert.equal(await phase(), expected);
    assert.equal(f.container.api.running, false);
    assert.equal(f.container.calls.killed, 1);
    assert.deepEqual(f.container.inputs, []);
  }
  async function claim(actual?: EngineTurnRef) {
    const host = engineHost(env, job.id);
    assert.ok(host.authorizeSource!(claudeSource));
    const timing = new MainTiming();
    const target = actual ?? await ref();
    const link = host.open(target, undefined, timing);
    const reply = await link.exchange({ job: link.job, command: startCommand }) as { progress: { kind: string } };
    if (reply.progress.kind === 'model') await link.exchange({ job: link.job, command: { kind: 'permit', seq: 1 } });
    await setImmediate();
    timing.flush('main', { turnRef: 'turn_' + 'a'.repeat(24), launchRef: timing.launchRef });
    return host;
  }
  return { ...f, job, calls, sandbox, env, instanceId, ref, traces, decisions, marks, prepare, claim, phase, gone };
}

async function requested(f: Fixture) {
  return { ...decision('requested'), flueSubmissionRef: opaqueId('fluesubmission', (await f.ref()).flueSubmissionId) };
}

function decision(outcome: string) {
  return { event: 'chickpea.native_engine.handoff', turnRef: opaqueTurnRef(turnJobId), outcome };
}

type Fixture = ReturnType<typeof fixture>;

// Run the production hand-off, including its atomic transition and its alarm replay, over SQLite.
const source = ts.createSourceFile('cloudflare.ts', readFileSync(new URL('../src/cloudflare.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const store = source.statements.find((node): node is ts.ClassDeclaration =>
  ts.isClassDeclaration(node) && node.name?.text === 'TagStateStore')!;
const methods = ['sendRunnerWake', 'admitSlackTurn', 'afterSlackAdmission', 'admitToRunner', 'engineBackground', 'wakeAgentAtHandoff',
  'dispatchToRunners', 'deliverStopNotices'].map(name =>
  store.members.find(member => ts.isMethodDeclaration(member) && member.name.getText(source) === name)!.getText(source));
const code = ts.transpileModule('class Probe { ' + methods.join('\n') + ' }\nProbe', {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText
  .replaceAll("import('./observability/handoff-timing.ts')", 'Promise.resolve(timing)')
  .replaceAll("import('./slack/turn-plan-reads.ts')", 'Promise.resolve(planReads)');

function handoff(t: TestContext, f: Fixture) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  const turnJobs = new TurnJobStoreLogic(db);
  const stores = {
    turnJobs, config: { getWorkspaceInstallation() {} }, objectInventory: { recordAgentInstance() {} },
    slack: { admitCanonical() {
      if (turnJobs.runnerView(f.job.id).status !== 'missing') return { claimed: false };
      turnJobs.enqueue(f.job);
      return { claimed: true, admission: {} };
    } },
  };
  const tasks: Promise<void>[] = [];
  const events: string[] = [];
  const runner = {
    async wake() {},
    async admit() { events.push('runner'); return { refused: false }; },
    async stop() { events.push('stop'); return true; },
  };
  const Probe = vm.runInNewContext(code, {
    console, timing, planReads, threadRunnerStub: () => runner, slackAgentThreadKey: () => 'thread',
    webTurnSupport: () => 'supported', effectiveTurnSlackInstallationId: () => 'T_TEST',
    carriedGatewayIdentity: () => undefined, installationOwnershipOf: () => undefined, isWebConversationId,
    admissionAgentInstance, CHICKPEA_SLACK_AGENT_BINDING: 'AGENT', wakeSlackAgentObject: async () => { events.push('wake'); },
    prepareAtHandoff: (...args: Parameters<typeof prepareAtHandoff>) => { events.push('trigger'); return prepareAtHandoff(...args); },
    releaseAdmission, releaseStoredAdmission, MAX_TURN_DRAIN_BATCH: 16, RUNNER_DISPATCH_MAX_PAGES: 4,
    deliverDueStopNotices: async ({ receiver }: { receiver: (notice: object) => Promise<boolean> }) =>
      receiver({ executor: 'runner', turnJobId, runnerKey: 'thread' }),
    boundedStopCall: async (stop: Promise<boolean>) => ({ acknowledged: await stop }), STOP_NOTICE_DELIVERY_TIMEOUT_MS: 100,
  }) as new () => {
    admitSlackTurn(input: object): Promise<{ ok: boolean }>;
    sendRunnerWake(wake: { threadKey: string; turnJobId: string }): boolean;
    dispatchToRunners(stores: unknown, newTurns: boolean, readmit?: boolean, alarmAt?: number,
      stages?: Map<string, timing.AdmissionTimes>): Promise<number>;
    deliverStopNotices(): Promise<void>;
  };
  function restart() {
    return Object.assign(new Probe(), {
      env: f.env, stores, firstHandoffs: new Set(), ctx: { waitUntil: (task: Promise<void>) => tasks.push(task) },
      runnerMode: () => true, call: (fn: (s: typeof stores) => unknown) => ({ ok: true, value: fn(stores) }),
      hold: () => ({ holdFrom() {} }), keepWarmTickAt: () => undefined, armAlarmNoLaterThan() {}, admissionWakeAt() {},
      showStatusAtHandoff: async () => { events.push('status'); },
    });
  }
  const probe = restart();
  return { db, probe, restart, tasks, events, runner, turnJobs, stores, admit: () => probe.admitSlackTurn({ turnJob: f.job }) };
}

for (const engine of [false, true]) {
  test('private hand-off clocks join an offline ' + (engine ? 'engine' : 'ordinary') + ' turn', async t => {
    const f = fixture(t);
    const h = handoff(t, f);
    if (!engine) f.env.CHICKPEA_NATIVE_ENGINES = '[]';
    let carried: unknown;
    Object.assign(h.runner, { async admit({ payload }: { payload: { actor?: unknown } }) {
      carried = payload.actor;
      h.events.push('runner');
      return { refused: false };
    } });
    const sync = Promise.withResolvers<void>();
    Object.assign(h.probe.ctx, { storage: { sync: () => sync.promise } });
    Object.assign(h.probe, { async stateReadBatch() {
      return [{ ok: true, value: { kind: engine ? 'engine' : 'ordinary' } }];
    } });
    const stages = new Map<string, timing.AdmissionTimes>();
    const alarmAt = Date.now();
    await withLane(async lane => {
      lane.people.set('U1', { profile: { display_name: 'Dana', email: 'private@example.com' } });
      const event = delivery(AGENT_MENTION);
      const wake = receiptRunnerWake(event, lane.config);
      assert.ok(wake && h.probe.sendRunnerWake(wake));
      await lane.admit(event, (key, times) => stages.set(key, { ready: alarmAt, ...times }));
      const job = lane.jobs[0]!;
      assert.equal(job.id, wake.turnJobId);
      // Use the same message and receipt, with the fixture's funded author and route for prepare.
      Object.assign(f.job, job, engine ? {
        assignment: f.job.assignment, turn: { ...job.turn, actorMembershipId: ownerMembershipId },
      } : {});
      Object.assign(h.stores, { presentations: { get: () => undefined } });
      Object.assign(f.env.ENGINE, { get: (id: string) => {
        assert.equal(id, engineSandboxId(job.id));
        return { async engineLink() { return { ok: true }; } };
      } });
      h.turnJobs.enqueue(f.job);
    });
    assert.equal(await h.probe.dispatchToRunners(h.stores, true, false, alarmAt, stages), 1);
    assert.deepEqual(h.events, ['wake', 'trigger', 'status', 'runner'], 'sync never holds dispatch');
    assert.deepEqual(carried, { workspaceId: 'T1', userId: 'U1', name: 'Dana', at: (carried as { at: number }).at });
    sync.resolve();
    await Promise.all(h.tasks);
    await setImmediate();
    assert.deepEqual(f.marks.map(x => x.method).sort(), [
      'agent_wake', ...(engine ? ['engine_prepare'] : []), 'runner_admit', 'runner_wake', 'storage_sync',
    ]);
    for (const mark of f.marks) {
      assert.equal(mark.turnRef, opaqueTurnRef(f.job.id));
      assert.equal(mark.ok, true);
      assert.ok(Number(mark.returnedAt) >= Number(mark.sentAt));
      for (const [key, value] of Object.entries(mark)) {
        if (!['component', 'event', 'method', 'turnRef'].includes(key)) {
          assert.ok(typeof value === 'boolean' || Number.isFinite(value), key);
        }
      }
    }
    const admit = f.marks.find(x => x.method === 'runner_admit')!;
    assert.equal(admit.bundled, !engine);
    assert.equal(admit.bundleOversize, engine ? undefined : false);
    assert.equal(admit.alarmAt, alarmAt);
    for (const stage of ['ready', 'claim', 'claimed', 'delivery', 'binding', 'normalized', 'conversation', 'routed',
      'principal', 'decision', 'transaction', 'committed', 'enqueue', 'enqueued', 'completed', 'dispatch', 'assigned', 'reads', 'bundled']) {
      assert.ok(Number.isFinite(admit[stage + 'Ms']), stage);
    }
  });
}

test('an ordinary key turn never prepares even when a companion is installed', async t => {
  const f = fixture(t);
  const h = handoff(t, f);
  delete f.job.assignment.modelRoute;
  await prepareAtHandoff(f.env, f.job, true, false, f.instanceId, h.turnJobs);
  assert.deepEqual(f.calls, []);
});

function keyAssignment(f: Fixture) {
  const key = routeFor('anthropic', 'workspace-key');
  assert.ok(key);
  f.job.assignment.modelRoute = key;
}

function linkLog(f: Fixture) {
  return f.calls.map(call => call.op === 'release' && call.unclaimedOnly ? 'release-unclaimed' : call.op);
}

test('a stored prediction survives a switch to a key and a store restart', async t => {
  const f = fixture(t);
  const h = handoff(t, f);
  await h.admit();
  await Promise.all(h.tasks);
  assert.equal(await f.phase(), 'parked');
  keyAssignment(f);
  f.env.CHICKPEA_NATIVE_ENGINES = '[]';
  await releaseStoredAdmission(f.env, new TurnJobStoreLogic(h.db), f.job.id, false);
  assert.deepEqual(linkLog(f), ['prepare', 'release-unclaimed']);
  await f.gone();
});

test('a native plan, early start or ambiguous assignment still needs cleanup', async t => {
  const f = fixture(t);
  const { assignment, turn } = f.job;
  const runtimePlan = compileRuntimePlanV2({
    turn, assignment, instructions: 'Help.', memoryEpoch: 1, ...engineRuntimeModel(route, model),
  });
  keyAssignment(f);
  await releaseAdmission(f.env, { ...f.job, runtimePlan });
  await releaseAdmission(f.env, { ...f.job, earlyEngine: true });
  assignment.modelRoute!.provider = 'openai';
  await releaseAdmission(f.env, f.job);
  delete assignment.modelRoute;
  await releaseAdmission(f.env, f.job);
  assert.deepEqual(linkLog(f), Array(4).fill('release-unclaimed'));
});

const standardTurns = [
  ['standalone', 'stored'], ['standalone', 'unavailable'],
  ['workspace-key', 'stored'], ['workspace-key', 'missing'], ['workspace-key', 'unavailable'],
  ['platform-credit', 'stored'], ['platform-credit', 'missing'], ['platform-credit', 'unavailable'],
] as const;

function standardTurn(t: TestContext, payer: typeof standardTurns[number][0], state: typeof standardTurns[number][1]) {
  const f = fixture(t);
  if (payer === 'standalone') {
    keyAssignment(f);
  } else {
    const route = routeFor('anthropic', payer);
    assert.ok(route);
    f.job.assignment.modelRoute = route;
    f.env = scopeInstallationEnv({ ...f.env, CHICKPEA_TENANCY: 'installation' }, { installationId: 'tenant' });
    const reader = t.mock.fn(async () => false);
    configureWorkspaceSubscriptionEnrollment(reader);
    t.after(() => {
      configureWorkspaceSubscriptionEnrollment(undefined);
      assert.equal(reader.mock.callCount(), 0);
    });
  }
  if (state !== 'stored') delete f.job.assignment.modelRoute;
  if (state === 'unavailable') f.job.assignment.modelUnavailable = true;
  const get = t.mock.method(f.env.ENGINE, 'get');
  t.after(() => assert.equal(get.mock.callCount(), 0));
  return f;
}

for (const [payer, state] of standardTurns) for (const ending of ['Stop', 'fold', 'failed handoff'] as const) {
  test(payer + ' ' + state + ' with a companion makes no calls on ' + ending, async t => {
    const f = standardTurn(t, payer, state);
    const h = handoff(t, f);
    if (ending === 'failed handoff') h.runner.admit = async () => ({ refused: true });
    await h.admit();
    await Promise.all(h.tasks);
    if (ending === 'Stop') {
      await h.restart().deliverStopNotices();
      assert.equal(h.events.at(-1), 'stop');
    } else if (ending === 'fold') {
      discardFolded(f.env, h.turnJobs, 'head', {
        messages: [{ turnJobId, userId: f.job.turn.userId, messageTs: f.job.turn.messageTs, text: 'More' }],
        requesterText: '',
      }, task => h.tasks.push(task));
    }
    await Promise.all(h.tasks);
    assert.deepEqual(linkLog(f), []);
  });
}

for (const failure of [false, true]) {
  test('runner and acknowledgment do not wait for a ' + (failure ? 'disconnected' : 'pending') + ' prepare', { timeout: 3000 }, async t => {
    const f = fixture(t);
    const h = handoff(t, f);
    const gate = Promise.withResolvers<EngineLinkResult>();
    f.sandbox.engineLink = async call => {
      f.calls.push(call);
      if (failure) throw Object.assign(new Error(), { retryable: true });
      return gate.promise;
    };
    assert.ok((await h.admit()).ok);
    assert.deepEqual(h.events, ['wake', 'trigger', 'status', 'runner']);
    assert.ok((await h.admit()).ok);
    assert.equal(await h.restart().dispatchToRunners(h.stores, true), 0);
    gate.resolve({ ok: true });
    await Promise.all(h.tasks);
    const call = f.calls[0];
    assert.ok(call?.op === 'prepare');
    assert.deepEqual(f.calls, [{ op: 'prepare', deploymentId: scope.installation, turn: { ...await f.ref(), ...scope }, engine: 'claude-code', readyBy: call.readyBy }]);
    assert.equal(f.traces[0]?.spans[0]?.phase, 'prepare');
    assert.equal(f.traces[0]?.spans[1]?.phase, 'prepare_dispatch');
  });
}

test('an unconfirmed hand-off discards speculation and the alarm re-admits after restart without preparing twice', async t => {
  const f = fixture(t);
  const h = handoff(t, f);
  h.runner.admit = async () => { await Promise.all(h.tasks); return { refused: true }; };
  await h.admit();
  await Promise.all(h.tasks);
  await f.gone();
  h.runner.admit = async () => ({ refused: false });
  assert.equal(await h.restart().dispatchToRunners(h.stores, true), 1);
  await Promise.all(h.tasks);
  assert.equal(f.calls.filter(call => call.op === 'prepare').length, 1);
  assert.deepEqual(f.decisions, [await requested(f), decision('handoff')]);
  await f.claim();
  assert.equal(f.grant()?.launches, 2);
});

test('a teammate and an Agent without a creator are eligible for prepare', async t => {
  const f = fixture(t);
  f.job.turn.actorMembershipId = 'other';
  delete f.job.assignment.agent.creatorMembershipId;
  await f.prepare();
  assert.equal(f.calls.filter(call => call.op === 'prepare').length, 1);
});

const cases: Array<[string, string | undefined, (f: Fixture) => void]> = [
  ['web', 'web', f => { f.job.turn.channelId = 'Dweb_aaaaaaaaaaaaaaaa'; }],
  ['already dispatched', 'dispatched', f => { f.job.dispatchStartedAt = 0; }],
  ['prior attempt', 'not_head', f => { f.job.attempts = 1; }],
  ['disabled', 'inactive', f => { f.job.assignment.agent.enabled = false; }],
  ['archived', 'inactive', f => { f.job.assignment.agent.lifecycle = 'archived'; }],
  ['ordinary', undefined, f => { delete f.job.assignment.modelRoute; }],
  ['old declaration', 'route', f => { f.env.CHICKPEA_NATIVE_ENGINES = JSON.stringify([{ ...route, ownerMembershipId: 'other' }]); }],
  ['unsupported model', 'route', f => { f.job.assignment.model = 'openai/gpt'; }],
  ['missing binding', 'binding', f => { Reflect.deleteProperty(f.env, 'ENGINE'); }],
  ['missing effective model', 'route', f => { delete f.job.assignment.model; }],
  ['missing lifecycle', 'inactive', f => { delete f.job.assignment.agent.lifecycle; }],
];
for (const [name, reason, change] of cases) {
  test('no speculative link for ' + name, async t => {
    const f = fixture(t);
    change(f);
    let reads = 0;
    await prepareAtHandoff(f.env, f.job, true, isWebConversationId(f.job.turn.channelId), f.instanceId, {
      queuedBehind() { reads++; return false; },
    });
    assert.deepEqual(f.decisions, reason ? [decision(reason)] : []);
    if (name === 'ordinary') assert.equal(reads, 0);
    assert.deepEqual(f.calls, []);
  });
}

test('queued jobs, alarm retries, missing wakes and recovery after dispatch never prepare', async t => {
  const f = fixture(t);
  for (const [first, queued, wake] of [[true, true, true], [false, false, true], [true, false, false]] as const) {
    await prepareAtHandoff(f.env, f.job, first, false, wake ? f.instanceId : undefined, { queuedBehind: () => queued });
  }
  const h = handoff(t, f);
  h.turnJobs.enqueue(f.job);
  h.turnJobs.assignRunner(f.job.id);
  h.db.run('UPDATE turn_jobs SET dispatch_started_at = 1 WHERE id = ?', f.job.id);
  await h.restart().dispatchToRunners(h.stores, true);
  await Promise.all(h.tasks);
  assert.deepEqual(f.decisions, ['not_head', 'handoff', 'not_head', 'handoff'].map(decision));
  assert.deepEqual(f.calls, []);
});

test('expiry is enforced by the companion and does not block admission', async t => {
  const f = fixture(t);
  f.deps.until = f.clock.now;
  const h = handoff(t, f);
  assert.ok((await h.admit()).ok);
  await Promise.all(h.tasks);
  assert.equal(f.traces[0]?.spans[0]?.outcome, 'refused');
  assert.equal(f.container.calls.started.length, 0);
  assert.equal(h.turnJobs.runnerView(turnJobId).job?.handoff, undefined);
});

for (const dispatch of [false, true]) {
  test('Stop outbox retires the unclaimed prediction ' + (dispatch ? 'during' : 'before') + ' dispatch', async t => {
    const f = fixture(t);
    const h = handoff(t, f);
    await h.admit();
    await Promise.all(h.tasks);
    assert.equal(await f.phase(), 'parked');
    if (dispatch) h.db.run('UPDATE turn_jobs SET dispatch_started_at = 1 WHERE id = ?', turnJobId);
    await h.restart().deliverStopNotices();
    await Promise.all(h.tasks);
    assert.equal(h.events.at(-1), 'stop');
    await f.gone('retired');
    assert.deepEqual(linkLog(f), ['prepare', 'release']);
    await assert.rejects(f.claim(), { reason: 'no_grant' });
  });
}

for (const informationOnly of [false, true]) {
  test('fold discards a distinct ' + (informationOnly ? 'informed' : 'absorbed') + ' member once, excluding the head', async t => {
    const f = fixture(t);
    await f.prepare();
    const member = { turnJobId, userId: 'U1', messageTs: '100.001', text: 'Synthetic', ...(informationOnly ? { informationOnly: true as const } : {}) };
    const claim = { messages: [member, member, { ...member, turnJobId: 'head', edit: { previousText: 'Before' } }], requesterText: '' };
    const seen: string[] = [];
    const tasks: Promise<void>[] = [];
    assert.equal(discardFolded(f.env, { runnerView(id) {
      seen.push(id);
      return { status: 'pending', job: f.job };
    } }, 'head', claim, task => tasks.push(task)), claim);
    assert.equal(tasks.length, 1);
    await Promise.all(tasks);
    await f.gone();
    assert.deepEqual(seen, [turnJobId]);
    assert.deepEqual(linkLog(f), ['prepare', 'release-unclaimed']);
  });
}

const cleanupTurns = [['subscription', 'stored'], ...standardTurns] as const;
for (const [payer, state] of cleanupTurns) for (const outcome of ['held', 'retry', 'failed preflight', 'local ending'] as const) {
  test(payer + ' ' + state + ' runner cleanup on ' + outcome, async t => {
    const key = payer !== 'subscription';
    const f = key ? standardTurn(t, payer, state) : fixture(t);
    await f.prepare();
    const db = openStateDb(':memory:');
    t.after(() => db.close());
    const jobs = new ThreadRunnerJobStore(db);
    jobs.admit({ id: turnJobId, threadKey: 'thread', payload: {} }, Date.now());
    if (outcome === 'held') f.job.stop = { role: 'held', headId: 'previous', schemaVersion: 1, at: Date.now() };
    const view = { status: 'pending' as const, executor: 'runner' as const, job: f.job };
    let executed = false;
    const tasks: Promise<void>[] = [];
    await runThreadRunnerAlarm({
      engineBackground: task => tasks.push(task),
      env: f.env, jobs, carried: new Map(), failures: { count: 0 }, recheckMs: 1,
      turns: { async begin() { return { view, settings: {} }; }, async view() { return view; },
        async markDelivered() {}, async markError() {} },
      async execute(_, __, retry) {
        executed = true;
        if (outcome === 'failed preflight') throw new Error('Preflight failed');
        if (outcome === 'retry') retry(5000);
        return outcome === 'local ending';
      },
      async clearActiveWork() {}, async armBackstop() {},
    });
    assert.equal(executed, outcome !== 'held');
    assert.equal(tasks.length, 1);
    await Promise.all(tasks);
    assert.deepEqual(linkLog(f), key ? [] : ['prepare', 'release-unclaimed']);
    if (!key) await f.gone();
  });
}

test('an Agent operation that never opens a link discards its parked turn on close', async t => {
  const f = fixture(t);
  await f.prepare();
  const plan = compileRuntimePlanV2({
    turn: f.job.turn, assignment: f.job.assignment, instructions: 'Help.', memoryEpoch: 1,
    ...engineRuntimeModel(route, model),
  });
  const operation = openEngineTurn({
    plan, turnJobId, instanceId: f.instanceId, submissionId: (await f.ref()).flueSubmissionId, env: f.env,
    authority: { staged: () => undefined, route: () => route, check: async () => assert.fail('unexpected authorization') },
  });
  await operation.close();
  await f.gone();
});

test('the first demand host takes the admission launch, spends once and survives both stale releases', async t => {
  const f = fixture(t);
  await f.prepare();
  assert.equal(await f.phase(), 'parked');
  assert.doesNotMatch(JSON.stringify(f.calls), /Synthetic|Help|instructions|message|reads|permit|token/);
  assert.deepEqual(f.container.inputs, []);
  const host = await f.claim();
  assert.equal(f.container.launches.length, 1);
  assert.deepEqual(f.container.inputs, [startCommand.turn.message]);
  await releaseAdmission(f.env, f.job);
  await releaseAdmission(f.env, f.job, true);
  assert.equal(await f.phase(), 'active');
  const spend = { op: 'spend' as const, placeholder: f.grant()!.placeholder, model: turn.apiModel, seq: 1 };
  assert.deepEqual(await f.egress(spend), { allow: true, seq: 1 });
  assert.deepEqual(await f.egress(spend), { allow: false });
  assert.equal(f.container.calls.killed, 0);
  const marks = f.traces.flatMap(trace => trace.spans.map(span => span.phase));
  assert.ok(marks.includes('prepare') && marks.includes('claim_parked'));
  assert.ok(await host.release());
});

for (const key of ['agentId', 'apiModel', 'instanceId', 'flueSubmissionId'] as const) {
  test('drift of ' + key + ' drains before cold verification and preserves the launch charge', async t => {
    const f = fixture(t);
    const events: string[] = [];
    f.deps.owner = () => ({
      async claim(_, expiresAt) { events.push('take'); return { ok: true, expiresAt }; },
      async release() { assert.equal(f.container.api.running, false); events.push('release'); },
    });
    await f.prepare();
    const stale = f.container.launches[0]!.placeholder;
    const actual = { ...await f.ref(), [key]: 'changed' };
    let verified = false;
    f.container.state.verify = async () => {
      assert.equal(f.container.calls.killed, 1);
      assert.deepEqual(events, ['take', 'take']);
      assert.equal(f.grant()?.permittedSeq, 0);
      assert.deepEqual(f.container.inputs, []);
      verified = true;
    };
    const host = await f.claim(actual);
    assert.ok(verified);
    assert.deepEqual(f.grant()?.turn, { ...actual, ...scope });
    assert.equal(f.grant()?.launches, 2);
    assert.equal(f.grant()?.permittedSeq, 1);
    assert.deepEqual(await f.egress({ op: 'check', placeholder: stale }), { allow: false });
    assert.deepEqual(f.container.inputs, [startCommand.turn.message]);
    assert.ok(f.traces.some(trace => trace.spans.some(span => span.phase === 'claim_none')));
    await host.release();
  });
}

test('drift cannot replace an instance whose destruction is unconfirmed', async t => {
  const f = fixture(t);
  await f.prepare();
  const lingering = await f.container.api.inspect();
  f.container.api.inspect = async () => lingering;
  await assert.rejects(f.claim({ ...await f.ref(), apiModel: 'changed' }), { reason: 'busy' });
  assert.equal(await f.phase(), 'draining');
  assert.equal(f.container.launches.length, 1);
  assert.deepEqual(f.container.inputs, []);
});

test('discard arriving before reservation fences late preparation across eviction without charging a launch', async t => {
  const f = fixture(t);
  await releaseAdmission(f.env, f.job);
  f.restart();
  await f.prepare();
  assert.equal(f.container.launches.length, 0);
  await f.claim();
  assert.equal(f.grant()?.launches, 1);
});

for (const wins of [false, true]) {
  test('discard during boot ' + (wins ? 'cannot revoke the winning claim' : 'leaves the job cold'), async t => {
    const f = fixture(t);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.container.state.verify = async () => { entered.resolve(); await resume.promise; };
    const preparing = f.prepare();
    await entered.promise;
    const claim = wins ? f.claim(await f.ref()) : undefined;
    await setImmediate();
    await releaseAdmission(f.env, f.job);
    assert.equal(await f.phase(), wins ? 'binding' : 'draining');
    assert.equal(f.grant()?.permittedSeq ?? 0, 0);
    resume.resolve();
    await preparing;
    if (claim) {
      await claim;
      assert.equal(f.container.calls.killed, 0);
      assert.ok(f.traces.some(trace => trace.spans.some(span => span.phase === 'claim_booting')));
    } else {
      await f.gone();
      await f.claim();
      assert.equal(f.grant()?.launches, 2);
    }
  });
}

test('a gateway job survives eviction before assignment and duplicate deliveries during and after it', async t => {
  const f = fixture(t);
  const h = handoff(t, f);
  assert.equal(h.turnJobs.enqueue(f.job), true);
  const restarted = h.restart();
  const first = restarted.dispatchToRunners(h.stores, true, false);
  assert.equal(h.turnJobs.enqueue(f.job), false);
  assert.equal(await restarted.dispatchToRunners(h.stores, true, false), 0);
  assert.equal(await first, 1);
  assert.equal(await h.restart().dispatchToRunners(h.stores, true), 0);
  await Promise.all(h.tasks);
  assert.deepEqual(f.calls.map(call => call.op), ['prepare']);
  assert.deepEqual(f.decisions, [await requested(f)]);
});

test('an alarm hand-off behind a runner-owned job stays cold', async t => {
  const f = fixture(t);
  const h = handoff(t, f);
  const ahead = { ...f.job, id: 'ahead', evtKey: 'evt:ahead', msgKey: 'msg:ahead' };
  assert.ok(h.turnJobs.enqueue(ahead));
  assert.ok(h.turnJobs.assignRunner(ahead.id));
  h.turnJobs.confirmRunner(ahead.id);
  assert.ok(h.turnJobs.enqueue(f.job));
  assert.equal(await h.probe.dispatchToRunners(h.stores, true), 1);
  await Promise.all(h.tasks);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.decisions, [decision('not_head')]);
});

for (const direct of [false, true]) {
  test('installation recovery before attempt one cannot repeat ' + (direct ? 'direct' : 'gateway') + ' preparation', async t => {
    const f = fixture(t);
    const h = handoff(t, f);
    if (direct) await h.admit();
    else {
      h.turnJobs.enqueue(f.job);
      assert.equal(await h.probe.dispatchToRunners(h.stores, true), 1);
    }
    await Promise.all(h.tasks);
    assert.deepEqual(f.decisions, [await requested(f)]);
    for (let retry = 0; retry < 2; retry++) {
      h.turnJobs.markRecoveryRequired(turnJobId, 'slack_installation_unavailable');
      assert.equal(h.turnJobs.retrySlackInstallationRecovery(f.job.turn.workspaceId), 1);
      assert.equal(h.turnJobs.runnerView(turnJobId).job?.attempts, 0);
      // Another failed preflight in alarm fallback mode must not erase the retry.
      if (retry === 1) {
        h.turnJobs.markRecoveryRequired(turnJobId, 'slack_installation_unavailable');
        assert.equal(h.turnJobs.retrySlackInstallationRecovery(f.job.turn.workspaceId), 1);
      }
      const stores = { ...h.stores, turnJobs: new TurnJobStoreLogic(h.db) };
      const restarted = Object.assign(h.restart(), { stores });
      assert.equal(await restarted.dispatchToRunners(stores, true), 1);
      assert.equal(stores.turnJobs.runnerView(turnJobId).job?.recoveryReason, undefined);
      await Promise.all(h.tasks);
    }
    assert.deepEqual(f.decisions, [await requested(f), decision('handoff'), decision('handoff')]);
    assert.equal(f.calls.filter(call => call.op === 'prepare').length, 1);
  });
}

test('discard racing an owner reservation cannot prevent a valid cold claim', async t => {
  const f = fixture(t);
  const reserving = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.deps.owner = () => ({
    async claim(_, expiresAt) { reserving.resolve(); await resume.promise; return { ok: true, expiresAt }; },
    async release() {},
  });
  const opening = f.claim();
  await reserving.promise;
  await releaseAdmission(f.env, f.job);
  resume.resolve();
  await opening;
  assert.equal(f.grant()?.launches, 1);
  assert.equal(f.grant()?.permittedSeq, 1);
});

for (const [payer, state] of cleanupTurns) for (const shortcut of ['approval', 'reaction'] as const) {
  test(payer + ' ' + state + ' cleanup before dispatch on ' + shortcut, async t => {
    const key = payer !== 'subscription';
    const f = key ? standardTurn(t, payer, state) : fixture(t);
    await f.prepare();
    const ok = async () => ({ ok: true, ts: '1800000000.000002', messages: [] });
    let answered = false;
    const client = {
      apiCall: ok, assistant: { threads: { setStatus: ok, setTitle: ok } },
      reactions: { add: async () => { answered = true; return ok(); }, remove: ok },
      conversations: { replies: ok, history: ok }, chat: { postMessage: ok, update: ok },
    } as unknown as RunTurnOptions['client'];
    const { turn, assignment } = f.job;
    if (shortcut === 'approval') turn.managementApprovalProposalId = 'proposal';
    else turn.interactionIntent = { disposition: 'react_only', reason: 'pure_ack', target: 'trigger', reaction: 'seen' };
    const runtimePlan = compileRuntimePlanV2({
      turn, assignment, instructions: 'Help.', memoryEpoch: 1, ...(!key ? engineRuntimeModel(route, model) : {}),
    });
    const tasks: Promise<void>[] = [];
    const { recipeKit, recipeAgent } = await import('./helpers/agent-recipe-setup.ts');
    const { config, db } = recipeKit();
    t.after(() => db.close());
    await config.createAgent(recipeAgent({ id: agentId, creatorMembershipId: ownerMembershipId }));
    await (await import('./fixtures/engine-binding.ts')).enroll(config, agentId, model);
    await runTurn(turn, assignment, f.env, {
      appStores: { config } as NonNullable<RunTurnOptions['appStores']>,
      engineBackground: task => tasks.push(task),
      turnId: turnJobId, client: client!, publicUrl: null, usageRecordingEnabled: false,
      runtimePlanDecision: { runtimePlan, instanceId: f.instanceId },
      ...(shortcut === 'reaction' ? { replayText: 'unused' } : {}),
      invokeManagementApproval: async () => { answered = true; return { kind: 'agent_welcome_queued', outboxId: 'outbox' }; },
      agentPrompt: async () => assert.fail('unexpected dispatch'),
    });
    assert.ok(answered);
    assert.ok(tasks.length);
    await Promise.all(tasks);
    assert.deepEqual(linkLog(f), key ? [] : ['prepare', 'release-unclaimed']);
    if (!key) await f.gone();
  });
}

test('production hand-off and harness share one launch, with start and permit checked before the first model request', async t => {
  const f = fixture(t);
  const h = handoff(t, f);
  await h.admit();
  await Promise.all(h.tasks);
  assert.equal(await f.phase(), 'parked');
  const { turn, assignment } = f.job;
  const plan = compileRuntimePlanV2({ turn, assignment, memoryEpoch: 1, instructions: 'Help.', ...engineRuntimeModel(route, model) });
  const instanceId = f.instanceId;
  const submissionId = await slackTurnSubmissionId(instanceId, turnJobId);
  let checks = 0;
  const operation = openEngineTurn({
    env: f.env, turnJobId, instanceId, submissionId, plan,
    authority: {
      staged: () => ({ turnJobId, instanceId, submissionId, runtimePlan: plan }),
      route: () => route, check: async () => { checks++; return { kind: 'workspace', source: claudeSource }; },
    },
  });
  let spent = false;
  f.container.state.beforeFetch = async body => {
    if (JSON.parse(body).kind !== 'claim') return;
    assert.equal(checks, 2);
    assert.deepEqual(await f.egress({ op: 'spend', placeholder: f.grant()!.placeholder, model: f.grant()!.turn.apiModel, seq: 1 }),
      { allow: true, seq: 1 });
    await f.egress({ op: 'report', placeholder: f.grant()!.placeholder, report: {
      seq: 1, state: 'final', responseId: 'test', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    } });
    spent = true;
  };
  const envelope = serializeCurrentRequestEnvelope(turn.text, false, turn.userId, turn.messageTs, { schemaVersion: 2 });
  try {
    operation.beginStep?.();
    const result = await operation.harness.step([
      { role: 'system', timestamp: 0, content: 'Help.', toolsAdded: [
        { name: 'lookup', description: 'Lookup', parameters: { type: 'object' } },
      ] },
      { role: 'user', timestamp: 0, content: `<slack_message type="slack.message" turnJobId="${turnJobId}" slackUserId="${turn.userId}" messageTs="${turn.messageTs}">\n${turn.text}\n${envelope}\n</slack_message>` },
    ], new AbortController().signal);
    assert.equal(result.kind, 'tool');
    assert.equal(spent, true);
    assert.equal(f.container.launches.length, 1);
  } finally {
    await operation.close();
  }
  assert.deepEqual(linkLog(f), ['prepare', 'claim', 'exchange', 'exchange', 'exchange', 'release']);
  assert.ok(f.traces.some(trace => trace.process === 'main' && trace.spans.some(span => span.phase === 'claim_parked')));
});

test('removing a route after prediction still lets the runner discard the original spare', async t => {
  const f = fixture(t);
  await f.prepare();
  f.env.CHICKPEA_NATIVE_ENGINES = '[]';
  f.deps.allowed = () => false;
  await releaseAdmission(f.env, f.job);
  await f.gone();
});

test('a rejected or uncertain claim for a different job cannot evict the parked turn', async t => {
  const f = fixture(t);
  await f.prepare();
  const other = { ...await f.ref(), turnJobId: 'different' };
  const host = engineHost(undefined, other.turnJobId, { sandbox: { engineLink: f.link } });
  assert.ok(host.authorizeSource!(claudeSource));
  const link = host.open(other);
  await assert.rejects(link.exchange({ job: link.job, command: startCommand }), { reason: 'busy' });
  assert.equal(await f.phase(), 'parked');
  assert.equal(f.container.calls.killed, 0);
});

test('an observation yield leaves the parked launch for Flue', async t => {
  const f = fixture(t);
  await f.prepare();
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const jobs = new ThreadRunnerJobStore(db);
  jobs.admit({ id: turnJobId, threadKey: 'thread', payload: {} }, Date.now());
  const view = { status: 'pending' as const, executor: 'runner' as const, job: f.job };
  const tasks: Promise<void>[] = [];
  const result = await runThreadRunnerAlarm({
    env: f.env, jobs, carried: new Map(), failures: { count: 0 }, recheckMs: 1, budgetMs: 50,
    turns: { async begin() { return { view, settings: {} }; }, async view() { return view; },
      async markDelivered() {}, async markError() {} },
    engineBackground: task => tasks.push(task),
    async execute(_, control) {
      control.observing();
      await new Promise<void>(resolve => control.signal.addEventListener('abort', () => resolve(), { once: true }));
      return false;
    },
    async clearActiveWork() {}, async armBackstop() {},
  });
  assert.ok(result.record.yielded);
  assert.equal(tasks.length, 0);
  assert.equal(await f.phase(), 'parked');
  await f.claim();
  assert.equal(f.grant()?.launches, 1);
});

test('the prepare path leaves demand-only modules unloaded', () => {
  const graph = reachable(['src/sandbox/native/engine-prediction.ts'], false);
  for (const name of ['engine-host', 'practice-worker', 'daemon-protocol']) {
    assert.equal(graph.has('src/sandbox/native/' + name + '.ts'), false, name);
  }
});

test('enrolled hosted handoff skips queue reads and direct prediction refuses before addressing a companion', async t => {
  const { engineTimingOrigin } = await import('../src/sandbox/native/engine-clock.ts');
  const { preparePrediction } = await import('../src/sandbox/native/engine-prediction.ts');
  const f = fixture(t);
  const env = scopeInstallationEnv({ ...f.env, CHICKPEA_TENANCY: 'installation' }, { installationId: 'deployment' });
  configureWorkspaceSubscriptionEnrollment(async () => true);
  t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
  assert.ok(await workspaceSubscriptionEnabled(env, 'anthropic'));
  const { binding } = await hostedClaude(t, env, f.job.turn.workspaceId);
  f.job.assignment.modelRoute!.connection = binding;
  const get = t.mock.method(env.ENGINE, 'get');
  await prepareAtHandoff(env, f.job, true, false, f.instanceId, { queuedBehind: () => assert.fail('queue read') });
  assert.deepEqual(f.decisions, []);
  await preparePrediction(env, f.job, model, { ...facts, instanceId: f.instanceId }, engineTimingOrigin());
  assert.deepEqual(f.decisions, [decision('binding')]);
  assert.equal(get.mock.callCount(), 0);
  assert.deepEqual(f.calls, []);
});
