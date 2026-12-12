import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { AgentInstanceExistsError, type AgentInstanceHandle } from '@flue/runtime';

import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { CHICKPEA_AGENT_ID } from '../src/config/agent-id.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { promptSlackThreadAgent, WebTurnUnstaged, type SlackFlueDispatchState } from '../src/slack/flue-dispatch.ts';
import { SlackInstallationUnavailableError } from '../src/slack/installation-execution.ts';
import { executeTurnJob, type TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import type { FlueDispatchEnvelopeV1, TurnJob } from '../src/slack/turn-job-types.ts';
import { TurnJobStoreLogic, type PendingTurnJob } from '../src/slack/turn-jobs.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import {
  runnerRefusesHandoff,
  WEB_TURN_NEEDS_LEVEL,
  WEB_TURN_REFUSED_REASON,
} from '../src/slack/web-conversation-support.ts';
import { openStateDb } from '../src/state/node-state-db.ts';

const WEB_CHANNEL = 'Dweb_abcdefghijklmnop';
const NOW = 1_800_000_000_000;

function dm(channelId: string, messageTs = '1793440000.000100'): NormalizedSlackTurn {
  return {
    workspaceId: 'T1', channelId, eventId: `Ev_${messageTs}`, text: 'What changed this week?',
    userId: 'U1', messageTs, threadTs: '1793440000.000100',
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

function job(id: string, channelId: string): TurnJob {
  return { id, evtKey: `evt:${id}`, msgKey: `msg:${id}`, turn: dm(channelId), assignment: assignment(channelId) };
}

const ENVELOPE = {
  schemaVersion: 1, agentName: 'chickpea-slack-v2', instanceId: `agent_${'a'.repeat(40)}`, uid: null,
  message: { kind: 'user', body: 'hello' }, initialData: { schemaVersion: 2 }, idempotencyKey: 'turn_1',
} as unknown as FlueDispatchEnvelopeV1;

// Defect caught: a web turn dispatched on its preflight's word after its
// person's access or its generation changed, on a first dispatch and on a
// retry that holds a saved envelope.
test('nothing is dispatched for a web turn whose authorization is not confirmed as the dispatch is sent', async () => {
  for (const saved of [false, true]) {
    const events: string[] = [];
    const state: SlackFlueDispatchState = {
      ...(saved ? { dispatchEnvelope: ENVELOPE } : {}),
      prepare: async () => { events.push('prepare'); return ENVELOPE; },
      reconcileExistingInstance: async () => ENVELOPE,
      recordReceipt: async (receipt) => { events.push('receipt'); return receipt; },
      recordSettlement: async (settlement) => settlement,
      markRecoveryRequired: async () => {},
    };
    const handle = {
      id: ENVELOPE.instanceId,
      dispatch: async () => { events.push('dispatch'); return { submissionId: 'sub_1', acceptedAt: new Date(NOW).toISOString(), uid: 'inst_1' }; },
      read: async () => ({ text: 'done', data: {}, submissionId: 'sub_1', uid: 'inst_1', metadata: {} }),
      abort: async () => {},
    } as unknown as AgentInstanceHandle;
    const prompt = (dispatchAllowed?: () => Promise<boolean>) => promptSlackThreadAgent({
      message: 'hello', state, turnId: 'turn_1', conversationKey: 'T1:D:1.0', requestedModel: 'local-stub/x', handle,
      now: () => NOW,
      onDispatchSent: () => { events.push('sent'); },
      ...(dispatchAllowed ? { dispatchAllowed } : {}),
    });
    const refused = await prompt(async () => { events.push('asked'); return false; }).then(() => undefined, (error: unknown) => error);
    assert.ok(refused instanceof WebTurnUnstaged && refused.retryable, 'the turn waits, and its next attempt decides the rule again');
    assert.deepEqual(events, saved ? ['asked'] : ['prepare', 'asked'], 'asked last, and nothing is sent');

    events.length = 0;
    await prompt(async () => { events.push('asked'); return true; });
    assert.deepEqual(events.slice(0, 3), ['asked', 'sent', 'dispatch'], 'confirmed immediately before the dispatch');
    state.dispatchReceipt = { submissionId: 'sub_1', acceptedAt: new Date(NOW).toISOString(), uid: 'inst_1' };
    events.length = 0;
    await prompt(async () => assert.fail('a dispatched turn reattaches without asking'));
    assert.deepEqual(events, []);
  }
  assert.match(readFileSync(new URL('../src/slack/run-turn.ts', import.meta.url), 'utf8'),
    /isWebConversationId\(turn\.channelId\)\s*\? \{ dispatchAllowed: async \(\) => await options\.installationContext\?\.confirmWebTurn\?\.\(\) === true \}/,
    'every web turn is dispatched with the fence, and one whose context has none is refused');
});

// Defect caught: Flue refusing the create-only dispatch, and the keyed send
// after the instance was reconciled starting the turn with no fence asked.
test('the send after an existing instance is reconciled asks the fence again, and a refusal gives the attempt back', async () => {
  const events: string[] = [];
  const reconciled = { ...ENVELOPE, uid: 'inst_existing' } as FlueDispatchEnvelopeV1;
  const state: SlackFlueDispatchState = {
    prepare: async () => ENVELOPE,
    reconcileExistingInstance: async (uid) => { events.push(`reconcile:${uid}`); return reconciled; },
    recordReceipt: async (receipt) => { events.push('receipt'); return receipt; },
    recordSettlement: async (settlement) => settlement,
    markRecoveryRequired: async (reason) => { events.push(`recovery:${reason}`); },
  };
  let sends = 0;
  const handle = {
    id: ENVELOPE.instanceId,
    dispatch: async () => {
      sends += 1;
      if (sends === 1) throw new AgentInstanceExistsError({ id: ENVELOPE.instanceId, uid: 'inst_existing' });
      events.push('dispatch');
      return { submissionId: 'sub_1', acceptedAt: new Date(NOW).toISOString(), uid: 'inst_existing' };
    },
    read: async () => ({ text: 'done', data: {}, submissionId: 'sub_1', uid: 'inst_existing', metadata: {} }),
    abort: async () => {},
  } as unknown as AgentInstanceHandle;
  let asked = 0;
  const prompt = (allowed: () => boolean) => promptSlackThreadAgent({
    message: 'hello', state, turnId: 'turn_1', conversationKey: 'T1:D:1.0', requestedModel: 'local-stub/x', handle,
    now: () => NOW,
    dispatchAllowed: async () => { asked += 1; events.push('asked'); return allowed(); },
  });
  const refused = await prompt(() => asked === 1).then(() => undefined, (error: unknown) => error);
  assert.ok(refused instanceof WebTurnUnstaged && refused.retryable, 'the turn waits, and its retry asks again');
  assert.deepEqual(events, ['asked', 'reconcile:inst_existing', 'asked'], 'nothing is sent, and no recovery is asked for');
  assert.equal(state.dispatchEnvelope, reconciled, 'the retry sends the reconciled envelope');

  events.length = 0;
  sends = 1;
  await prompt(() => true);
  assert.deepEqual(events.slice(0, 3), ['asked', 'dispatch', 'receipt']);
});

// Defect caught: a person pressing New chat, or losing access, logged as an
// installation an operator must repair.
test('a refused web turn is logged as a web refusal, never as an installation to repair', async (t) => {
  const logged: string[] = [];
  for (const level of ['info', 'warn'] as const) {
    t.mock.method(console, level, (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  }
  const run = async (channelId: string, error: Error) => {
    logged.length = 0;
    const calls: string[] = [];
    const record = (name: string) => async () => { calls.push(name); };
    const ports = {
      env: {},
      turnJobs: { recordAttempt: record('recordAttempt'), markRecoveryRequired: record('markRecoveryRequired'), markError: record('markError') },
      slack: { setActiveWork: record('setActiveWork') },
      resolveInstallation: async () => { throw error; },
    } as unknown as TurnExecutionPorts;
    const pending = { ...job('turn_1', channelId), executionAuthority: 'legacy', attempts: 0, progress: {}, enqueuedAt: Date.now() } as PendingTurnJob;
    const settled = await executeTurnJob(pending, ports, {
      latency: { lane: 'cloudflare', executor: 'alarm' }, onRetry: () => undefined, webConversationLevel: WEB_TURN_NEEDS_LEVEL,
    });
    return { settled, calls, operational: logged.filter((line) => line.includes('slack_installation_operational')) };
  };
  const refusal = new SlackInstallationUnavailableError('T1', WEB_TURN_REFUSED_REASON, { retryable: false });
  const web = await run(WEB_CHANNEL, refusal);
  assert.deepEqual([web.settled, web.calls, web.operational], [true, ['markError'], []]);
  assert.ok(logged.some((line) => line.includes('its conversation was replaced, or its person may no longer chat with its Agent')));

  const slack = await run('D1', new SlackInstallationUnavailableError('T1', 'not_in_channel', { retryable: false }));
  assert.deepEqual([slack.settled, slack.calls], [false, ['markRecoveryRequired']]);
  assert.equal(slack.operational.length, 1, 'a Slack installation failure is recorded as before');
  assert.match(slack.operational[0]!, /egress_unavailable.*operator_repair.*not_in_channel/);

  // The ledger driver and the Node relay make the same choice.
  for (const file of ['ledger-turn-driver.ts', 'node-turn-relay.ts', 'turn-executor.ts']) {
    assert.match(readFileSync(new URL(`../src/slack/${file}`, import.meta.url), 'utf8'),
      /if \(!isWebTurnRefusal\(unavailable\)\) recordSlackInstallationUnavailable\(unavailable\);/, file);
  }
});

// Defect caught: a runner below the level importing a web turn's presentation
// and arming its alarm before its `begin` was refused.
test('a runner below the level a web turn needs refuses its hand-off before it imports or arms anything', () => {
  const threadKey = `T1:${WEB_CHANNEL}:1793440000.000100:owner-i1`;
  assert.equal(runnerRefusesHandoff(threadKey), true, 'this build');
  assert.equal(runnerRefusesHandoff(`${threadKey}:guest-agent_1`), true);
  assert.equal(runnerRefusesHandoff(threadKey, WEB_TURN_NEEDS_LEVEL), false);
  for (const slack of ['T1:D1:1793440000.000100:owner-i1', 'T1:C1:1.0', undefined, 42]) {
    assert.equal(runnerRefusesHandoff(slack), false, String(slack));
  }
  const runner = readFileSync(new URL('../src/slack/thread-runner.ts', import.meta.url), 'utf8');
  const admit = runner.slice(runner.indexOf('  async admit(job: ThreadRunnerJob)'), runner.indexOf('  async stop(notice: TurnStopNotice)'));
  const refusal = admit.indexOf('if (runnerRefusesHandoff(job?.threadKey)) return { admitted: false, refused: WEB_CONVERSATION_UNSUPPORTED_REASON };');
  assert.ok(refusal > admit.indexOf('assertInstallationOwnership('), 'after the installation is checked');
  for (const effect of ['seedGatewayIdentity(', 'putSnapshot(', 'this.store().admit(', 'setAlarm(']) {
    assert.ok(refusal > 0 && refusal < admit.indexOf(effect), `before ${effect}`);
  }
});

// Defect caught: the stop outbox calling a runner, or Flue, for a web turn
// this build never submitted, one whose envelope was prepared and held back
// by its fence included.
test('a stop owed to a web turn this build never submitted goes to no runner; a submitted or ambiguous run is still stopped', () => {
  let clock = NOW;
  const db = openStateDb(':memory:');
  try {
    const turns = new TurnJobStoreLogic(db, () => clock);
    const stopped = (id: string, channelId: string, reached: 'queued' | 'prepared' | 'ambiguous' | 'accepted') => {
      const queued = job(id, channelId);
      turns.enqueueInTransaction(queued);
      if (reached !== 'queued') {
        turns.freezeRuntimePlan(id, compileRuntimePlanV2({ turn: queued.turn, assignment: queued.assignment, instructions: 'Help.', memoryEpoch: 1 }));
        turns.prepareFlueDispatch(id, 'hello', { generation: id });
      }
      if (reached === 'accepted') turns.recordFlueReceipt(id, { submissionId: `sub_${id}`, acceptedAt: new Date(NOW).toISOString(), uid: `inst_${'A'.repeat(26)}` });
      // Web admission keeps each conversation's own stop; this store's raw form decides it here.
      const decision = turns.stopWebTurnInTransaction({
        kind: 'stop', threadKey: `T1:${channelId}:1793440000.000100`, source: 'typed',
        stopperUserId: 'U1', cutoffTs: '1793440000.000900',
      });
      assert.equal(decision.outcome, 'stopped', id);
      if (reached === 'ambiguous') turns.markRecoveryRequired(id, 'flue_dispatch_payload_conflict');
    };
    stopped('web_waiting', WEB_CHANNEL, 'queued');
    stopped('web_prepared', 'Dweb_cdefghijklmnopqr', 'prepared');
    stopped('web_ambiguous', 'Dweb_defghijklmnopqrs', 'ambiguous');
    stopped('web_accepted', 'Dweb_bcdefghijklmnopq', 'accepted');
    stopped('slack_waiting', 'D1', 'queued');
    stopped('slack_prepared', 'D2', 'prepared');
    assert.deepEqual(turns.listDueStopNotices(clock).map(({ turnJobId }) => turnJobId).sort(),
      ['slack_prepared', 'slack_waiting', 'web_accepted', 'web_ambiguous'],
      'an envelope alone is a web turn prepared and never sent');
    const again = turns.nextStopNoticeDueAt()!;
    assert.ok(again >= clock, 'the web turns\' notices stay owed');
    clock += 60_000;
    const due = turns.listDueStopNotices(clock).map(({ turnJobId }) => turnJobId);
    assert.deepEqual(due.filter((id) => id === 'web_waiting' || id === 'web_prepared'), [], 'however long they wait');
    turns.markError('web_waiting');
    turns.markError('web_prepared');
    assert.deepEqual(turns.listDueStopNotices(clock + 60_000).map(({ turnJobId }) => turnJobId)
      .filter((id) => id === 'web_waiting' || id === 'web_prepared'), [], 'and end with their turns');
  } finally {
    db.close();
  }
});
