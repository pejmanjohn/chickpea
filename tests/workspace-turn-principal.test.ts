import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import type { ResolvedAssignment, WorkspaceRuntimeContract } from '../src/config/types.ts';
import { antigravityModel, antigravityModelId } from '../src/config/whole-turn-selection.ts';
import { resolveSlackRunPrincipal } from '../src/slack/run-principal.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { workspaceMessagePrincipal } from '../src/slack/workspace-turn-readers.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { turnJob } from './fixtures/state-db/maintenance.ts';

const request = 'Ask <@UTEAM|Sam> and <@UTEAM>.';
const dm = {
  source: 'dm_message', channelId: 'DSHIPPING', sessionThreadTs: '1799999999.000001',
  dmBotUserId: 'USHIPPING', speaker: { kind: 'own_bot', botUserId: 'USHIPPING' },
} satisfies Partial<NormalizedSlackTurn>;

// Prepare the ordinary queue's real signal without dispatching it to Flue.
function fixture(change: Partial<NormalizedSlackTurn> = {}, runtimeContract: WorkspaceRuntimeContract = 'chickpea-v1') {
  const job = turnJob('turn_shipping');
  const turn: NormalizedSlackTurn = {
    ...job.turn, userId: 'UREADER', actorMembershipId: 'mem_reader', messageTs: '1800000001.000001',
    speaker: { kind: 'chickpea_as_agent' }, text: request, ...change,
  };
  const assignment: ResolvedAssignment = {
    ...job.assignment, channelId: turn.channelId, runtimeContract, ownerIncarnation: 1,
    model: antigravityModel, effort: 'low', modelAttribution: { source: 'pinned', providerId: 'google' },
  };
  const input = {
    turn, assignment, instructions: assignment.agent.instructions, memoryEpoch: 1,
    installation: { version: 1 as const, installationId: 'inst_shipping' },
  };
  const db = openStateDb(':memory:');
  try {
    const queue = new TurnJobStoreLogic(db, () => 1_800_000_002_000);
    assert.ok(queue.enqueue({ ...job, turn, assignment }));
    const ordinary = queue.freezeRuntimePlan(job.id, compileRuntimePlanV2(input)).runtimePlan;
    const { message } = queue.prepareFlueDispatch(job.id, 'Thread context mentions <@UCONTEXT>.', { generation: 'g1' });
    assert.ok(message.kind === 'signal' && message.type === 'slack.message');
    const expected = resolveSlackRunPrincipal(message, ordinary);
    assert.ok(expected?.origin === 'message');
    const plan = compileRuntimePlanV2({ ...input, runtimeModel: 'antigravity/' + antigravityModelId });
    return { expected, turn, plan, turnId: job.id };
  } finally {
    db.close();
  }
}

function compare(change: Partial<NormalizedSlackTurn>) {
  const { expected, ...input } = fixture(change);
  const actual = workspaceMessagePrincipal(input);
  assert.deepEqual(actual, expected);
  assert.equal(actual.thread, input.turn.threadTs);
  assert.equal(actual.watermark, input.turn.messageTs);
  assert.equal(actual.runKey, input.turnId);
  return actual;
}

test('a channel read keeps the requester timezone and names each mentioned teammate once', () => {
  const principal = compare({ requesterTimezone: 'America/Chicago' });
  assert.equal(principal.conversationKind, 'channel');
  assert.equal(principal.requesterTimezone, 'America/Chicago');
  assert.deepEqual(principal.namedPeople, ['UTEAM']);
  const long = compare({ text: 'x'.repeat(40_000) + ' <@ULATE>' });
  assert.equal(long.signal.requesterText?.length, 40_000);
  assert.deepEqual(long.namedPeople, []);
});

test('DMs and group DMs keep their conversation kind and require the actual Slack thread', () => {
  assert.equal(compare(dm).conversationKind, 'im');
  assert.equal(compare({ channelId: 'GGROUP', channelType: 'mpim' }).conversationKind, 'mpim');
  const { expected, ...legacy } = fixture(dm, 'legacy');
  assert.equal(expected.thread, dm.sessionThreadTs);
  assert.throws(() => workspaceMessagePrincipal(legacy));
});

test('host and Agent messages cannot name teammates on the requester’s behalf', () => {
  const setup = { setupOperationId: 'setup_shipping', notice: 'Shipping is ready.' };
  for (const [source, change] of [
    ['click', { uiResponse: { surfaceId: 'card', namespace: 'ui', kind: 'button', choice: 0 } }],
    ['setup', { setupWake: setup }],
    ['approval', { setupWake: { ...setup, startedBy: 'approval' } }],
  ] as const) {
    const principal = compare(change);
    assert.equal(principal.signal.requesterText, request);
    assert.equal(principal.signal.requesterTextSource, source);
    assert.equal(principal.namedPeople, undefined);
  }
  const ask = compare({
    agentAsk: { fromAgentId: 'agent_orders', fromAgentName: 'Orders', originMessageTs: '1800000000.000001' },
  });
  assert.equal(ask.signal.requesterText, undefined);
  assert.equal(ask.namedPeople, undefined);
});

test('a reader refuses mismatched coordinates, a different member or an incomplete job', () => {
  const { turn, plan, turnId } = fixture();
  for (const change of [
    { actorMembershipId: 'mem_other' }, { workspaceId: 'TOTHER' }, { channelId: 'COTHER' },
    { threadTs: '1800000000.000002' }, { channelType: 'im' }, { userId: '' }, { messageTs: '' }, { eventId: '' },
  ]) {
    assert.throws(() => workspaceMessagePrincipal({ turn: { ...turn, ...change }, plan, turnId }), JSON.stringify(change));
  }
  assert.throws(() => workspaceMessagePrincipal({ turn, plan, turnId: '' }));
  const incomplete = { turn, plan, turnId };
  Reflect.deleteProperty(incomplete, 'turnId');
  assert.throws(() => workspaceMessagePrincipal(incomplete));
  delete turn.actorMembershipId;
  assert.throws(() => workspaceMessagePrincipal({ turn, plan, turnId }));
});
