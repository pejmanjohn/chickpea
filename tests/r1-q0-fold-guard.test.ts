import assert from 'node:assert/strict';
import { test } from 'node:test';
import { engineRuntimeModel, useOfflineEngineLaneForTests } from '../src/agents/engine-route.ts';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { decideEdit, editTurnJobId } from '../src/slack/edits.ts';
import type { TurnJob } from '../src/slack/turn-job-types.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { permitsQueuedTurn, turnPayer } from '../src/slack/turn-payer.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { unusedEngineBinding } from './fixtures/engine-binding.ts';

const route = { agentId: 'paid', ownerMembershipId: 'owner', engine: 'claude-code' } as const;
const lane = { CHICKPEA_NATIVE_ENGINES: JSON.stringify([route]), ENGINE: unusedEngineBinding };
const model = 'anthropic/claude-sonnet-4-6';
const ts = (n: number) => `1800000000.00010${n}`;

function job(n: number, actor = 'owner', agentId = 'paid'): TurnJob {
  const id = `msg:C1:${ts(n)}`;
  return {
    id, msgKey: id, evtKey: `evt:${n}`,
    turn: {
      workspaceId: 'T1', channelId: 'C1', eventId: `E${n}`, messageTs: ts(n), threadTs: ts(1),
      userId: `U_${actor}`, actorMembershipId: actor, text: `request ${n}`,
      source: 'implicit_thread_reply', channelType: 'channel', contextMode: 'thread',
    },
    assignment: {
      workspaceId: 'T1', channelId: 'C1', model, agentId, runtimeContract: 'chickpea-v1', ownerIncarnation: 1,
      agent: {
        id: agentId, kind: 'user', name: 'Agent', revision: 1, enabled: true, instructions: 'Help.',
        skills: [], mcpServers: [], apiConnections: [], repositories: [],
      },
    },
  };
}

function plan(head: TurnJob) {
  return compileRuntimePlanV2({
    turn: head.turn, assignment: head.assignment, instructions: 'Help.', memoryEpoch: 1,
    ...engineRuntimeModel(route, model),
  });
}

function queue(t: import('node:test').TestContext, ...jobs: TurnJob[]) {
  const db = openStateDb(':memory:');
  const turns = new TurnJobStoreLogic(db);
  useOfflineEngineLaneForTests(lane);
  t.after(() => { useOfflineEngineLaneForTests(undefined); db.close(); });
  for (const entry of jobs) turns.enqueue(entry);
  return { db, turns, start: (head: TurnJob) => turns.fold({ phase: 'start', headId: head.id }) };
}

test('foreign heads and intervening speakers cannot consume the next owner request', (t) => {
  const first = job(1, 'other'), owner = job(2), foreign = job(3, 'other'), next = job(4);
  const { turns, start } = queue(t, first, owner, foreign, next);
  assert.equal(start(first).requesterText, '');
  assert.equal(permitsQueuedTurn(lane, turns.runnerView(first.id).job!), false);
  turns.markError(first.id);
  assert.deepEqual(start(owner).messages, []);
  assert.equal(turns.runnerView(foreign.id).job!.fold, undefined);
  assert.equal(turns.runnerView(next.id).job!.fold, undefined);
  assert.equal(start(next).requesterText, next.turn.text);
  const { instanceId } = turns.freezeRuntimePlan(owner.id, plan(owner));
  turns.prepareFlueDispatch(owner.id, 'request', { generation: owner.id });
  for (const phase of ['turn', 'finish'] as const) {
    const claim = turns.fold({ phase, headId: owner.id, instanceId, received: 0, take: true });
    assert.deepEqual(claim.messages, []);
    assert.equal(claim.requesterText, owner.turn.text);
    assert.equal(turns.runnerView(foreign.id).job!.fold, undefined);
  }
});

test('an attached edit requires the same verified author even beyond a blocked row', (t) => {
  const head = job(1), follow = job(2);
  const { turns, start } = queue(t, head, follow, job(3, 'other'));
  const edited = decideEdit(turns.editVersions('C1', ts(1)), {
    ...head.turn, editedTs: ts(4), eventId: 'E4', text: 'owner correction',
  });
  assert.equal(edited.kind, 'admit');
  turns.enqueue(edited.job);
  const id = editTurnJobId('C1', ts(1), ts(5));
  turns.enqueue({ ...edited.job, id, msgKey: id, turn: {
    ...edited.job.turn, actorMembershipId: 'other', text: 'foreign edit',
    edit: { previousText: 'owner correction', editedTs: ts(5) },
  } });
  const claim = start(head);
  assert.equal(claim.headText, 'owner correction');
  assert.deepEqual(claim.messages.map(m => m.turnJobId), [follow.id]);
  assert.equal(turns.runnerView(id).job!.fold, undefined);
  assert.deepEqual(start(head), claim);
});

test('an ordinary mixed claim splits before engine freeze, even for a missing or mismatched identity', (t) => {
  const head = job(1), foreign = job(2, 'other'), unknown = job(3), changed = job(4);
  delete unknown.turn.actorMembershipId;
  changed.turn.userId = 'U_other';
  const { turns, start } = queue(t, head, foreign, unknown, changed);
  useOfflineEngineLaneForTests(undefined);
  assert.equal(start(head).messages.length, 3);
  useOfflineEngineLaneForTests(lane);
  assert.throws(() => turns.freezeRuntimePlan(head.id, plan(head)), /Unverified/);
  assert.deepEqual(start(head).messages, []);
  for (const member of [foreign, unknown, changed]) assert.equal(turns.runnerView(member.id).job!.fold, undefined);
  turns.freezeRuntimePlan(head.id, plan(head));
});

test('a frozen retry and cached delivery refuse even an old late informed member', (t) => {
  const head = job(1), foreign = job(2, 'other');
  const { db, turns, start } = queue(t, head, foreign);
  turns.freezeRuntimePlan(head.id, plan(head));
  turns.prepareFlueDispatch(head.id, 'request', { generation: head.id });
  db.run('UPDATE turn_jobs SET fold_json = ? WHERE id = ?', JSON.stringify({
    schemaVersion: 1, role: 'informed', headId: head.id, cycle: 2, received: true, at: Date.now(),
  }), foreign.id);
  assert.equal(start(head).requesterText, '');
  assert.equal(turns.runnerView(head.id).status, 'recovery_required');
  assert.throws(() => turns.prepareFlueDispatch(head.id, 'request', { generation: head.id }), /Unverified/);
});

test('an ordinary mixed request cannot authorize an engine ask or hand-back', (t) => {
  const head = job(1, 'owner', 'ordinary'), other = job(2, 'other', 'ordinary'), ask = job(3);
  const { turns, start } = queue(t, head, other);
  const payer = turnPayer(lane, ask.assignment)!;
  assert.ok(payer);
  ask.turn.agentAsk = { fromAgentId: 'ordinary', fromAgentName: 'Other', originMessageTs: ts(1) };
  assert.ok(turns.permitsPaidJob(ask, payer));
  assert.equal(start(head).messages.length, 1);
  assert.equal(turns.permitsPaidJob(ask, payer), false);
  ask.turn.agentAsk.handedBack = true;
  turns.enqueue(ask);
  assert.equal(turns.runnerView(ask.id).status, 'recovery_required');
  assert.equal(start(ask).requesterText, '');
});

test('a queued foreign report never absorbs an owner hand-back in the same exchange', (t) => {
  const root = job(1, 'owner', 'ordinary'), other = job(2, 'other'), answer = job(3);
  const report = { fromAgentId: 'ordinary', fromAgentName: 'Other', originMessageTs: ts(1) };
  other.turn.agentAsk = report;
  answer.turn.agentAsk = { ...report, handedBack: true };
  const { turns } = queue(t, root, other);
  assert.equal(turns.hasQueuedExchangeTurn(answer, ts(1)), false);
  useOfflineEngineLaneForTests(undefined);
  assert.equal(turns.hasQueuedExchangeTurn(answer, ts(1)), true);
});

test('a foreign author editing their own stored row still cannot steer the engine', (t) => {
  const original = job(1, 'other');
  const { turns } = queue(t, original);
  const edit = { ...original.turn, editedTs: ts(2), eventId: 'E2', text: 'revised' };
  assert.deepEqual(decideEdit(turns.editVersions('C1', ts(1)), edit), { kind: 'refuse', reason: 'not_author' });
  useOfflineEngineLaneForTests(undefined);
  assert.equal(decideEdit(turns.editVersions('C1', ts(1)), edit).kind, 'admit');
});
