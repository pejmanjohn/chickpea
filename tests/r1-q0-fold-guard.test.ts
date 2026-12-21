import { seedSubscription } from './fixtures/workspace-subscription.ts';
import { SettingsStoreLogic } from '../src/config/settings-store.ts';
import { ConfigStoreLogic, type ConfigStore } from '../src/config/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { writeAgentFunding, readAgentFunding } from '../src/config/agent-funding.ts';
import { recipeAgent } from './helpers/agent-recipe-setup.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { engineRuntimeModel } from '../src/agents/engine-route.ts';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { decideEdit, editTurnJobId } from '../src/slack/edits.ts';
import type { TurnJob } from '../src/slack/turn-job-types.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { queuedTurnFunding, storedPayer } from '../src/slack/turn-payer.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { unusedEngineBinding, useOfflineEngineLaneForTests } from './fixtures/engine-binding.ts';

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

type Engine = 'claude-code' | 'codex';
const pin = (engine: Engine) => engine === 'codex' ? 'openai/gpt-6.1-terra' : model;

function plan(head: TurnJob, engine: Engine = 'claude-code') {
  return compileRuntimePlanV2({
    turn: head.turn, assignment: head.assignment, instructions: 'Help.', memoryEpoch: 1,
    ...engineRuntimeModel({ ...route, engine }, pin(engine)),
  });
}

function queue(t: import('node:test').TestContext, ...jobs: TurnJob[]) {
  return fundedQueue(t, 'claude-code', ...jobs);
}

async function fundedQueue(t: import('node:test').TestContext, engine: Engine, ...jobs: TurnJob[]) {
  const lane = { CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ ...route, engine }]), ENGINE: unusedEngineBinding };
  const db = openStateDb(':memory:');
  new SettingsStoreLogic(db);
  await seedSubscription(db, engine === 'claude-code' ? 'anthropic' : 'openai');
  const config = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  config.createAgent(recipeAgent({ id: route.agentId, creatorMembershipId: route.ownerMembershipId }));
  useOfflineEngineLaneForTests(lane);
  assert.equal(writeAgentFunding(config, {
    agentId: route.agentId, actorMembershipId: route.ownerMembershipId, expectedRevision: 1,
    expectedComparison: readAgentFunding(config, route.agentId).comparison,
    choice: { kind: 'engine', engine, modelPin: pin(engine) },
  }).outcome, 'written');
  const turns = new TurnJobStoreLogic(db);
  t.after(() => { useOfflineEngineLaneForTests(undefined); db.close(); });
  for (const entry of jobs) turns.enqueue(entry);
  function setFunding(enabled: boolean) {
    assert.equal(writeAgentFunding(config, {
      agentId: route.agentId, actorMembershipId: route.ownerMembershipId, expectedRevision: config.getAgent(route.agentId).revision,
      expectedComparison: readAgentFunding(config, route.agentId).comparison,
      choice: enabled ? { kind: 'engine', engine, modelPin: pin(engine) } : { kind: 'ordinary' },
    }).outcome, 'written');
  }
  return { lane, db, config, turns, setFunding, start: (head: TurnJob) => turns.fold({ phase: 'start', headId: head.id }) };
}

for (const engine of ['claude-code', 'codex'] as const) {
  test(engine + ' — foreign heads and intervening speakers cannot consume the next owner request', async (t) => {
    const first = job(1, 'other'), owner = job(2), foreign = job(3, 'other'), next = job(4);
    for (const queued of [first, owner, foreign, next]) queued.assignment.model = pin(engine);
    const { config, lane, turns, start } = await fundedQueue(t, engine, first, owner, foreign, next);
    assert.equal(start(first).requesterText, '');
    assert.equal(await queuedTurnFunding(lane, turns.runnerView(first.id).job!, config as unknown as ConfigStore), false);
    config.updateAgent(route.agentId, { instructions: 'Updated' }, undefined, { kind: 'member', membershipId: 'other' });
    assert.equal(storedPayer(config.db, owner.assignment)?.choice?.engine, engine);
    assert.equal(await queuedTurnFunding(lane, turns.runnerView(first.id).job!, config as unknown as ConfigStore), false);
    turns.markError(first.id);
    assert.deepEqual(start(owner).messages, []);
    assert.equal(turns.runnerView(foreign.id).job!.fold, undefined);
    assert.equal(turns.runnerView(next.id).job!.fold, undefined);
    assert.equal(start(next).requesterText, next.turn.text);
    const { instanceId } = turns.freezeRuntimePlan(owner.id, plan(owner, engine));
    turns.prepareFlueDispatch(owner.id, 'request', { generation: owner.id });
    assert.equal(turns.matchFlueObservation(instanceId)?.agentFunding, undefined);
    const live = turns.matchFlueObservation(instanceId, undefined, true);
    assert.equal(live?.agentFunding?.agentId, route.agentId);
    assert.equal(live?.agentFunding?.value.kind, 'engine');
    for (const phase of ['turn', 'finish'] as const) {
      const claim = turns.fold({ phase, headId: owner.id, instanceId, received: 0, take: true });
      assert.deepEqual(claim.messages, []);
      assert.equal(claim.requesterText, owner.turn.text);
      assert.equal(turns.runnerView(foreign.id).job!.fold, undefined);
    }
  });
}

test('an attached edit requires the same verified author even beyond a blocked row', async (t) => {
  const head = job(1), follow = job(2);
  const { db, turns, start } = await queue(t, head, follow, job(3, 'other'));
  const edited = decideEdit(turns.editVersions('C1', ts(1)), {
    ...head.turn, editedTs: ts(4), eventId: 'E4', text: 'owner correction',
  }, db);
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

test('an ordinary mixed claim splits before engine freeze, even for a missing or mismatched identity', async (t) => {
  const head = job(1), foreign = job(2, 'other'), unknown = job(3), changed = job(4);
  delete unknown.turn.actorMembershipId;
  changed.turn.userId = 'U_other';
  const { turns, start, setFunding } = await queue(t, head, foreign, unknown, changed);
  setFunding(false);
  assert.equal(start(head).messages.length, 3);
  setFunding(true);
  assert.throws(() => turns.freezeRuntimePlan(head.id, plan(head)), /Unverified/);
  assert.deepEqual(start(head).messages, []);
  for (const member of [foreign, unknown, changed]) assert.equal(turns.runnerView(member.id).job!.fold, undefined);
  turns.freezeRuntimePlan(head.id, plan(head));
});

test('a frozen retry and cached delivery refuse even an old late informed member', async (t) => {
  const head = job(1), foreign = job(2, 'other');
  const { db, turns, start } = await queue(t, head, foreign);
  turns.freezeRuntimePlan(head.id, plan(head));
  turns.prepareFlueDispatch(head.id, 'request', { generation: head.id });
  db.run('UPDATE turn_jobs SET fold_json = ? WHERE id = ?', JSON.stringify({
    schemaVersion: 1, role: 'informed', headId: head.id, cycle: 2, received: true, at: Date.now(),
  }), foreign.id);
  assert.equal(start(head).requesterText, '');
  assert.equal(turns.runnerView(head.id).status, 'recovery_required');
  assert.throws(() => turns.prepareFlueDispatch(head.id, 'request', { generation: head.id }), /Unverified/);
});

test('an ordinary mixed request cannot authorize an engine ask or hand-back', async (t) => {
  const head = job(1, 'owner', 'ordinary'), other = job(2, 'other', 'ordinary'), ask = job(3);
  const { db, turns, start } = await queue(t, head, other);
  const payer = storedPayer(db, ask.assignment)!;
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

test('a queued foreign report never absorbs an owner hand-back in the same exchange', async (t) => {
  const root = job(1, 'owner', 'ordinary'), other = job(2, 'other'), answer = job(3);
  const report = { fromAgentId: 'ordinary', fromAgentName: 'Other', originMessageTs: ts(1) };
  other.turn.agentAsk = report;
  answer.turn.agentAsk = { ...report, handedBack: true };
  const { turns, setFunding } = await queue(t, root, other);
  assert.equal(turns.hasQueuedExchangeTurn(answer, ts(1)), false);
  setFunding(false);
  assert.equal(turns.hasQueuedExchangeTurn(answer, ts(1)), true);
});

test('a foreign author editing their own stored row still cannot steer the engine', async (t) => {
  const original = job(1, 'other');
  const { db, turns, setFunding } = await queue(t, original);
  const edit = { ...original.turn, editedTs: ts(2), eventId: 'E2', text: 'revised' };
  assert.deepEqual(decideEdit(turns.editVersions('C1', ts(1)), edit, db), { kind: 'refuse', reason: 'not_author' });
  setFunding(false);
  assert.equal(decideEdit(turns.editVersions('C1', ts(1)), edit, db).kind, 'admit');
});

test('web commit rejects a foreign principal before it opens the conversation store', async (t) => {
  useOfflineEngineLaneForTests(lane);
  t.after(() => useOfflineEngineLaneForTests(undefined));
  const { commitTurnAdmission } = await import('../src/channels/slack-admission-commit.ts');
  const { assignment, turn, evtKey, msgKey } = job(1, 'other');
  assignment.channelId = turn.channelId = 'Dweb_aaaaaaaaaaaaaaaa';
  assignment.modelAttribution = { source: 'pinned', providerId: 'anthropic' };
  const admission = {
    turn, platformEnv: lane, stores: { config: (await queue(t)).config },
    installation: { get health() { return assert.fail('prepared a presentation for a foreign web turn'); } },
  };
  assert.deepEqual(await commitTurnAdmission({
    admission, assignment, evtKey, msgKey, threadKey: 'thread', surface: 'direct',
    payer: storedPayer(admission.stores.config.db, assignment),
    admissionTruth: { eligible: true, reason: 'eligible', sourceVisibility: 'private', actorTrustTier: 'member' },
  } as unknown as Parameters<typeof commitTurnAdmission>[0]), { kind: 'not_admitted' });
});

test('an edit verifies the original and the newest stored version separately', async (t) => {
  const head = job(1);
  const { db, turns } = await queue(t, head);
  const base = turns.editVersions('C1', ts(1))[0]!;
  const latest = { ...base, turn: { ...base.turn, edit: { previousText: 'old', editedTs: ts(2) } } };
  const edit = { ...head.turn, editedTs: ts(3), eventId: 'E3', text: 'new' };
  for (const index of [0, 1]) {
    const versions = [base, latest].map((version, i) => i === index
      ? { ...version, turn: { ...version.turn, actorMembershipId: 'other' } }
      : version);
    assert.deepEqual(decideEdit(versions, edit, db), { kind: 'refuse', reason: 'not_author' });
  }
  assert.equal(decideEdit([base, latest], edit, db).kind, 'admit');
});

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

test('an orphan report cannot authorize an ask without its human root', async (t) => {
  const root = job(1), guest = job(2, 'owner', 'ordinary'), ask = job(3);
  guest.turn.agentAsk = { fromAgentId: 'paid', fromAgentName: 'Agent', originMessageTs: ts(1) };
  ask.turn.agentAsk = { fromAgentId: 'ordinary', fromAgentName: 'Other', originMessageTs: ts(1) };
  const { db, turns } = await queue(t, root, guest);
  const payer = storedPayer(db, ask.assignment)!;
  assert.ok(turns.permitsPaidJob(ask, payer));
  db.run('DELETE FROM turn_jobs WHERE id = ?', root.id);
  assert.equal(turns.permitsPaidJob(ask, payer), false);
});

test('a guest finishing after the root expires can hand back only to the verified paying owner', async (t) => {
  const root = job(1), guest = job(2, 'owner', 'ordinary'), answer = job(3);
  guest.turn.agentAsk = {
    fromAgentId: 'paid', fromAgentName: 'Agent', originMessageTs: ts(1), threadOwnerAgentId: 'paid',
  };
  answer.turn.agentAsk = {
    fromAgentId: 'ordinary', fromAgentName: 'Other', originMessageTs: ts(1), handedBack: true,
  };
  const { db, turns, start } = await queue(t, root, guest);
  turns.markDelivered(root.id);
  db.run('UPDATE turn_jobs SET enqueued_at = ? WHERE id = ?', Date.now() - 3 * 3600000, root.id);
  turns.enqueue(job(4, 'owner', 'ordinary'));
  assert.equal(db.get('SELECT id FROM turn_jobs WHERE id = ?', root.id), undefined);
  db.run('UPDATE turn_jobs SET enqueued_at = ? WHERE id = ?', Date.now() - 3 * 3600000, guest.id);
  turns.freezeRuntimePlan(guest.id, compileRuntimePlanV2({
    turn: guest.turn, assignment: guest.assignment, instructions: 'Help.', memoryEpoch: 1,
  }));
  turns.prepareFlueDispatch(guest.id, 'request', { generation: guest.id });
  turns.recordFlueReceipt(guest.id, {
    submissionId: 'sub_guest', acceptedAt: new Date().toISOString(), uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  });
  turns.recordFlueSettlement(guest.id, {
    outcome: 'completed', settledAt: Date.now(),
    result: { text: 'Done.', requestedModel: null, returnedModel: null, reportedUsage: null, usageCompleteness: 'not_reported' },
  });
  turns.markDelivered(guest.id);
  turns.enqueue(job(6, 'owner', 'ordinary')); // A purge between delivery and hand-back.

  const payer = storedPayer(db, answer.assignment)!;
  assert.equal(turns.permitsPaidJob(answer, { ...payer, ownerMembershipId: 'other' }), false);
  assert.ok(turns.permitsPaidJob(answer, payer));
  turns.enqueue(answer);
  db.run("UPDATE turn_jobs SET flue_settlement_json = json_set(flue_settlement_json, '$.settledAt', ?) WHERE id = ?",
    Date.now() - 3 * 3600000, guest.id);
  turns.enqueue(job(5, 'owner', 'ordinary')); // Another purge while the answer waits.
  assert.equal(start(answer).requesterText, answer.turn.text);
  turns.freezeRuntimePlan(answer.id, plan(answer));
});

test('a queue before config installation omits funding only without a deployment binding', t => {
  const db = openStateDb(':memory:');
  t.after(() => { useOfflineEngineLaneForTests(undefined); db.close(); });
  const turns = new TurnJobStoreLogic(db);
  const head = job(1, 'owner', 'ordinary');
  turns.enqueue(head);
  const { instanceId } = turns.freezeRuntimePlan(head.id, compileRuntimePlanV2({
    turn: head.turn, assignment: head.assignment, instructions: 'Help.', memoryEpoch: 1,
  }));
  turns.prepareFlueDispatch(head.id, 'request', { generation: head.id });
  assert.equal(turns.matchFlueObservation(instanceId, undefined, true)?.turnJobId, head.id);
  useOfflineEngineLaneForTests(lane);
  assert.throws(() => turns.matchFlueObservation(instanceId, undefined, true), /no such table: config_agent_funding/);
});

test('a queued member command is host-only even on replay, transfer and a mixed-build fold', async t => {
  const owner = job(1), other = job(2, 'other'), next = job(3);
  other.turn.text = '!memory help';
  const { db, config, turns, start } = await queue(t, owner, other, next);
  const funding = (request: TurnJob) => queuedTurnFunding(lane, request, config as unknown as ConfigStore);
  assert.ok(await funding(other));
  assert.equal(await funding({ ...other, runtimePlan: plan(owner) }), false);
  assert.equal(await funding({ ...other, turn: { ...other.turn, text: 'summarize please' } }), false);
  assert.equal(await funding({ ...other, turn: { ...other.turn,
    agentAsk: { fromAgentId: 'other', fromAgentName: 'Other', originMessageTs: ts(1) },
  } }), false);
  assert.equal(turns.permitsPaidJob(other, storedPayer(db, other.assignment)!), false);
  assert.deepEqual(start(owner).messages, []);
  assert.equal(start(other).requesterText, '');
  const { instanceId } = turns.freezeRuntimePlan(owner.id, plan(owner));
  turns.prepareFlueDispatch(owner.id, 'request', { generation: owner.id });
  assert.deepEqual(turns.fold({ phase: 'turn', headId: owner.id, instanceId, received: 0, take: true }).messages, []);
  assert.equal(turns.runnerView(next.id).job!.fold, undefined);
  db.run('UPDATE turn_jobs SET fold_json = ? WHERE id = ?', JSON.stringify({
    schemaVersion: 1, role: 'absorbed', headId: owner.id, cycle: 1, received: true, at: Date.now(),
  }), other.id);
  assert.equal(turns.runnerView(owner.id).status, 'recovery_required');
});
