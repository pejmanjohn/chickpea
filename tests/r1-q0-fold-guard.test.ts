import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideEdit, editTurnJobId } from '../src/slack/edits.ts';
import type { TurnJob } from '../src/slack/turn-job-types.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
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

async function queue(t: import('node:test').TestContext, ...jobs: TurnJob[]) {
  const db = openStateDb(':memory:');
  const turns = new TurnJobStoreLogic(db);
  t.after(() => db.close());
  for (const entry of jobs) turns.enqueue(entry);
  return { db, turns, start: (head: TurnJob) => turns.fold({ phase: 'start', headId: head.id }) };
}

test('an attached edit requires the same verified author even beyond a blocked row', async (t) => {
  const head = job(1), follow = job(2);
  const { turns, start } = await queue(t, head, follow, job(3, 'other', 'another'));
  const edited = decideEdit(turns.editVersions('C1', ts(1)), {
    ...head.turn, editedTs: ts(4), eventId: 'E4', text: 'owner correction',
  });
  assert.equal(edited.kind, 'admit');
  turns.enqueue(edited.job);
  const id = editTurnJobId('C1', ts(1), ts(5));
  turns.enqueue({ ...edited.job, id, msgKey: id, turn: {
    ...edited.job.turn, userId: 'U_other', text: 'foreign edit',
    edit: { previousText: 'owner correction', editedTs: ts(5) },
  } });
  const changedMember = editTurnJobId('C1', ts(1), ts(6));
  turns.enqueue({ ...edited.job, id: changedMember, msgKey: changedMember, turn: {
    ...edited.job.turn, actorMembershipId: 'other', text: 'mismatched author',
    edit: { previousText: 'owner correction', editedTs: ts(6) },
  } });
  const claim = start(head);
  assert.equal(turns.runnerView(changedMember).job!.fold, undefined);
  assert.equal(claim.headText, 'owner correction');
  assert.deepEqual(claim.messages.map(m => m.turnJobId), [follow.id]);
  assert.equal(turns.runnerView(id).job!.fold, undefined);
  assert.deepEqual(start(head), claim);
});

test('an edit verifies the original and the newest stored version separately', async (t) => {
  const head = job(1);
  const { turns } = await queue(t, head);
  const base = turns.editVersions('C1', ts(1))[0]!;
  const latest = { ...base, turn: { ...base.turn, edit: { previousText: 'old', editedTs: ts(2) } } };
  const edit = { ...head.turn, editedTs: ts(3), eventId: 'E3', text: 'new' };
  for (const index of [0, 1]) {
    const versions = [base, latest].map((version, i) => i === index
      ? { ...version, turn: { ...version.turn, userId: 'U_other' } }
      : version);
    assert.deepEqual(decideEdit(versions, edit), { kind: 'refuse', reason: 'not_author' });
  }
  const changed = { ...latest, turn: { ...latest.turn, actorMembershipId: 'another' } };
  assert.deepEqual(decideEdit([base, changed], edit), { kind: 'refuse', reason: 'not_author' });
  assert.equal(decideEdit([base, latest], edit).kind, 'admit');
});


function plan(head: TurnJob, engine: 'claude-code' = 'claude-code') {
  return compileRuntimePlanV2({
    turn: head.turn, assignment: head.assignment, instructions: 'Help.', memoryEpoch: 1,
    ...engineRuntimeModel({ engine }, model),
  });
}

test('a turn claim rechecks the frozen actor even when the message still belongs to the owner', async (t) => {
  const head = job(1);
  const { db, turns } = await queue(t, head);
  const { instanceId } = turns.freezeRuntimePlan(head.id, plan(head));
  turns.prepareFlueDispatch(head.id, 'request', { generation: head.id });
  const claim = () => turns.fold({ phase: 'turn', headId: head.id, instanceId, received: 0, take: true });
  assert.equal(claim().requesterText, head.turn.text);
  db.run('UPDATE turn_jobs SET runtime_plan_json = ? WHERE id = ?',
    JSON.stringify(plan(job(1, 'other'))), head.id);
  assert.equal(claim().requesterText, '');
});

test('a personal start marker cannot re-enter the queue as a fresh key run', async t => {
  const head = job(1);
  const { db, turns } = await queue(t, head);
  db.run('UPDATE turn_jobs SET early_engine_json=? WHERE id=?', JSON.stringify({ ordinary: true, funding: 'old' }), head.id);
  const queued = turns.runnerView(head.id).job!;
  assert.equal(queued.assignment.modelUnavailable, true);
  let reads = 0;
  const { routeAssignment } = await import('../src/config/model-routing.ts');
  const blocked = await routeAssignment(queued.assignment, { async getModelConnection() { reads++; throw new Error(); } });
  assert.equal(blocked.modelRoute, undefined);
  assert.equal(reads, 0);
});
