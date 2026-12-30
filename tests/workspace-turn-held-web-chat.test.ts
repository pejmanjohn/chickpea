import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { webTurnSubject } from '../src/slack/installation-execution.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import { TURN_JOB_TTL_MS, TurnJobStoreLogic, turnStopThreadKey } from '../src/slack/turn-jobs.ts';
import { configureWorkspaceTurnHost, workspaceTurnRecovery } from '../src/slack/workspace-turn-host.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { WEB_CHAT_ANSWER_TTL_MS, WEB_STOP_NO_TURN, WebChatStoreLogic } from '../src/web-chat/store.ts';
import { authorizeWebTurn } from '../src/web-chat/turn-fence.ts';
import type { WebChatAuthority } from '../src/web-chat/types.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { withWorld, type World } from './helpers/web-chat-world.ts';

async function hold(t: TestContext, world: World, followUp = false) {
  const { db, stores, logic } = world;
  const scope = { installationId: 'installation_a', workspaceId: 'T1' };
  const platformEnv = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, scope);
  configureInstallationAdmission(async () => 'admitted');
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
    admit: async () => assert.fail(), charge: async () => assert.fail(),
  });
  configureWorkspaceTurnHost({
    async read() {
      return {
        kind: 'subscription', ...scope, profileRef: 'fixture', profileGeneration: 'first',
        selectionRevision: 's1', runnerId: 'r1', policyRevision: 'p1', catalogRevision: 'c1',
      };
    },
    catalog: async () => assert.fail(), connect: async () => assert.fail(),
  });
  t.after(() => {
    configureWorkspaceTurnHost(undefined);
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
  });
  const agent = await stores.config.getAgent('agent_support');
  await stores.config.updateAgent(agent.id, { model: antigravityModel }, agent.revision);
  if (followUp) {
    assert(logic.appendPersonMessage({
      workspaceId: 'T1', channelId: world.channelId, clientMessageId: 'first', text: 'Pickup is at nine.',
    }).ok);
  }
  const text = followUp ? '  When is pickup?\n' : 'When is pickup?';
  assert.equal((await world.send('question', text, { platformEnv })).outcome, 'accepted');
  assert.equal(world.messages().at(-1)?.text, text);
  const [job] = world.enqueued;
  assert(job?.runId && job.assignment.workspaceTurnKey);
  assert.equal(job.turn.text, text.trim());
  const { runId } = job;
  const rows = new TurnJobStoreLogic(attachStateDb(db));
  rows.recordAttempt(job.id, 1);
  assert.equal(logic.heldWorkspaceSubject(runId), undefined);
  rows.markRecoveryRequired(job.id, workspaceTurnRecovery);
  const subject = logic.heldWorkspaceSubject(runId);
  assert(subject);
  assert.deepEqual(subject, webTurnSubject(job.turn, agent.id));
  const slack = createGatewaySlackTransport(world.gateway);
  async function authorize() {
    let passed: WebChatAuthority | undefined;
    const access = await authorizeWebTurn({
      turn: subject!, store: stores.webChat!, identity: stores.identity, config: stores.config,
      slackMember: id => slack.lookupMember(id), placementFacts: slack,
      passed: value => { passed = value; },
    });
    return access === 'allowed' ? passed : undefined;
  }
  const passed = await authorize();
  assert(passed);
  const row = db.get(
    "SELECT created_at, json_extract(send_json, '$.admitted.at') AS at FROM web_chat_messages WHERE channel_id = ? AND ts = ?",
    world.channelId, job.turn.messageTs,
  );
  const admittedAt = row?.at;
  const createdAt = row?.created_at;
  assert(typeof admittedAt === 'number' && typeof createdAt === 'number');
  const read = () => logic.heldWorkspaceTurn(runId, subject, passed);
  const reply = (store = logic) => db.transaction(() => store.heldWorkspaceReplyInTransaction(runId, subject, passed));
  const since = Math.min(admittedAt, createdAt, Number(job.turn.messageTs.replace('.', '').slice(0, -3)));
  return { rows, job, runId, subject, passed, read, reply, authorize, platformEnv, admittedAt, since };
}

for (const followUp of [false, true]) {
  test('the original Web Chat admission stays held across reads, ' + (followUp ? 'follow-up' : 'root'), async t => {
    await withWorld(async world => {
      const { db, logic, channelId } = world;
      const { rows, job, runId, subject, passed, read, reply } = await hold(t, world, followUp);
      const { id, evtKey, msgKey, turn, assignment } = job;
      assert.equal(turn.messageTs !== turn.threadTs, followUp);
      const changes = db.get('SELECT total_changes()');
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(read(), { id, evtKey, msgKey, runId, turn, assignment });
        assert.deepEqual(reply(), read());
        assert.equal(rows.heldWorkspaceTurn(runId), undefined);
        assert.equal(rows.getPendingByRunId(runId), undefined);
        assert.deepEqual(rows.listPending(10, 'legacy'), []);
      }
      assert.equal(logic.heldWorkspaceSubject('another_run'), undefined);
      const older = new WebChatStoreLogic(attachStateDb(db), Date.now, 0);
      assert.equal(older.heldWorkspaceSubject(runId), undefined);
      assert.equal(older.heldWorkspaceTurn(runId, subject, passed), undefined);
      for (const key of Object.keys(subject)) {
        assert.equal(logic.heldWorkspaceTurn(runId, { ...subject, [key]: 'other' }, passed), undefined, key);
      }
      assert.deepEqual(db.get('SELECT total_changes()'), changes);
      assert.equal(rows.runnerView(id).status, 'recovery_required');
      const next = logic.restart('T1', channelId, 'U1');
      assert(next && next.channelId !== channelId);
      assert.equal(read(), undefined);
      assert.equal(reply(), undefined);
    });
  });
}

test('recheck a held send against the same person, grants and Agent revision after deciding access', async t => {
  await withWorld(async world => {
    const { stores, membershipId } = world;
    const { job, read, reply, authorize, subject, runId } = await hold(t, world);
    assert(read());
    await stores.config.putAgentChannelGrant({
      workspaceId: 'T1', channelId: 'C1', agentId: subject.agentId, status: 'pending', createdByMembershipId: membershipId,
    });
    assert.equal(read(), undefined);
    assert.equal(reply(), undefined);
    await stores.config.updateAgent(subject.agentId, { instructions: 'Updated.' }, job.assignment.agent.revision);
    const after = await authorize();
    assert(after);
    assert.equal(world.logic.heldWorkspaceTurn(runId, subject, after), undefined);
    assert.equal(world.db.transaction(() => world.logic.heldWorkspaceReplyInTransaction(runId, subject, after)), undefined);
  });
});

test('suspending the member after authorization withholds the held send', async t => {
  await withWorld(async world => {
    const { stores, membershipId } = world;
    const { read, reply, authorize } = await hold(t, world);
    const member = await stores.identity.getMembership(membershipId);
    assert(member && read());
    await stores.identity.setMembershipAccessOverlay({
      membershipId, organizationId: member.organizationId, accessStatus: 'suspended',
    });
    assert.equal(read(), undefined);
    assert.equal(reply(), undefined);
    assert.equal(await authorize(), undefined);
  });
});

test('a queued follow-up withholds the earlier reply while leaving the original usage hold intact', async t => {
  await withWorld(async world => {
    const { read, reply, rows, platformEnv } = await hold(t, world);
    const original = read();
    assert(original);
    assert.equal((await world.send('next', 'Please check Wednesday.', { platformEnv })).outcome, 'accepted');
    const next = world.enqueued[1];
    assert(next && rows.runnerView(next.id).status === 'pending');
    assert.equal(reply(), undefined);
    assert.deepEqual(read(), original);
  });
});

for (const kind of ['ephemeral', 'deleted']) {
  test('a later ' + kind + ' message still withholds the reply', async t => {
    await withWorld(async world => {
      const { logic, channelId } = world;
      const { read, reply, job } = await hold(t, world, true);
      const original = read();
      assert(original);
      const bot = { workspaceId: 'T1', channelId, botUserId: 'UBOT' };
      const post = logic.execute({
        ...bot, op: 'post', threadTs: job.turn.threadTs, text: 'Checking.',
        ...(kind === 'ephemeral' ? { ephemeralRecipient: 'U1' } : {}),
      });
      assert(post.ok && post.message);
      const { ts } = post.message;
      if (kind === 'deleted') assert(logic.execute({ ...bot, op: 'delete', ts }).ok);
      assert.equal(logic.execute({ ...bot, op: 'message', ts }).ok, false);
      assert.equal(reply(), undefined);
      assert.deepEqual(read(), original);
    });
  });
}

test('a Stop reserved at admission withholds the reply even when the queue finds no turn to stop', async t => {
  await withWorld(async world => {
    const { db, channelId, membershipId } = world;
    const { read, reply, rows, job, admittedAt } = await hold(t, world);
    const original = read();
    assert(original);
    const store = new WebChatStoreLogic(attachStateDb(db), () => admittedAt, 1);
    const person = { workspaceId: 'T1', agentId: 'agent_support', membershipId, slackUserId: 'U1' };
    const reservation = { key: 'stop', fingerprint: 'fingerprint', owner: 'first' };
    const request = { op: 'answer', action: 'stop', person, ...reservation } as const;
    assert.deepEqual(reply(store), original);
    assert.deepEqual(store.panel(request), { ok: true, op: 'answer', state: 'reserved' });
    assert.equal(reply(store), undefined);
    const stop = store.retirement({
      op: 'stop', workspaceId: 'T1', channelId, membershipId, reservation,
      threadKey: turnStopThreadKey(job.turn, job.assignment),
    }, request => rows.stopWebTurnInTransaction(request));
    assert.deepEqual(stop, { op: 'stop', decision: { outcome: 'enqueue', undelivered: false }, target: WEB_STOP_NO_TURN });
    const answer = '{"stopped":false}';
    assert.deepEqual(store.panel({ ...request, answer }), { ok: true, op: 'answer', state: 'answered', answer });
    assert.equal(db.get('SELECT stop_json FROM turn_jobs WHERE id = ?', job.id)?.stop_json, null);
    const changes = db.get('SELECT total_changes()');
    assert.equal(reply(store), undefined);
    assert.deepEqual(read(), original);
    assert.deepEqual(db.get('SELECT total_changes()'), changes);
  });
});

test('a Stop reserved before admission can still bind to no turn after the hold', async t => {
  await withWorld(async world => {
    const { read, reply, admittedAt, since, job, rows } = await hold(t, world);
    const original = read();
    assert(original);
    let at = since - 1;
    const store = new WebChatStoreLogic(attachStateDb(world.db), () => at, 1);
    const person = { workspaceId: 'T1', agentId: 'agent_support', membershipId: world.membershipId, slackUserId: 'U1' };
    const earlier = { op: 'answer', action: 'stop', person, key: 'prior', fingerprint: 'prior', owner: 'first' } as const;
    assert.deepEqual(store.panel(earlier), { ok: true, op: 'answer', state: 'reserved' });
    at = admittedAt + 1;
    assert.equal(reply(store), undefined);
    const stop = store.retirement({
      op: 'stop', workspaceId: 'T1', channelId: world.channelId, membershipId: person.membershipId,
      threadKey: turnStopThreadKey(job.turn, job.assignment), reservation: earlier,
    }, request => rows.stopWebTurnInTransaction(request));
    assert(stop.op === 'stop' && stop.target === WEB_STOP_NO_TURN);
    const answer = '{"stopped":false}';
    assert.deepEqual(store.panel({ ...earlier, answer }), { ok: true, op: 'answer', state: 'answered', answer });
    assert.equal(reply(store), undefined);
    world.db.run('UPDATE web_chat_answers SET target = NULL');
    assert.equal(reply(store), undefined);
    assert.deepEqual(read(), original);
  });
});

test('a press on the same chat withholds the reply even without a newer message', async t => {
  await withWorld(async world => {
    const { read, reply, admittedAt, since } = await hold(t, world);
    const original = read();
    assert(original);
    let at = since - 1;
    const store = new WebChatStoreLogic(attachStateDb(world.db), () => at, 1);
    const person = { workspaceId: 'T1', agentId: 'agent_support', membershipId: world.membershipId, slackUserId: 'U1' };
    const press = { op: 'answer', action: 'press', person, key: 'prior', fingerprint: 'prior', owner: 'first' } as const;
    const reserved = { ok: true, op: 'answer', state: 'reserved' };
    assert.deepEqual(store.panel(press), reserved);
    store.panel({ ...press, answer: '{}' });
    at = admittedAt + 1;
    for (const other of [{ workspaceId: 'T2' }, { agentId: 'agent_other' }, { membershipId: 'other' }]) {
      assert.deepEqual(store.panel({ ...press, action: 'stop', person: { ...person, ...other } }), reserved);
    }
    assert.deepEqual(reply(store), original);
    const later = { ...press, key: 'later' };
    assert.deepEqual(store.panel(later), reserved);
    assert.equal(reply(store), undefined);
    store.panel({ ...later, answer: '{}' });
    assert.equal(reply(store), undefined);
    assert.deepEqual(read(), original);
  });
});

for (const kind of ['root', 'dm']) {
  test('an action with only a queue record still counts under the ' + kind + ' key', async t => {
    await withWorld(async world => {
      const { db, channelId } = world;
      const { read, reply, job, admittedAt, since } = await hold(t, world);
      const original = read();
      assert(original);
      const key = 'T1:' + channelId + ':' + (kind === 'dm' ? 'dm' : job.turn.threadTs);
      db.run(
        `INSERT INTO turn_jobs (id, evt_key, msg_key, turn_json, assignment_json, thread_key, enqueued_at)
         SELECT 'another', 'another-evt', 'another-msg', turn_json, assignment_json, ?, ?
         FROM turn_jobs WHERE id = ?`,
        key, since - 1, job.id,
      );
      assert.equal(reply(), undefined);
      db.run("UPDATE turn_jobs SET delivered = 1 WHERE id = 'another'");
      assert.deepEqual(reply(), original);
      db.run("UPDATE turn_jobs SET enqueued_at = ? WHERE id = 'another'", admittedAt + 1);
      assert.equal(reply(), undefined);
      db.run("UPDATE turn_jobs SET thread_key = ? WHERE id = 'another'", 'T1:' + channelId + 'other:dm');
      assert.deepEqual(reply(), original);
      // Simulate an admission delayed by judging after message storage.
      db.run("UPDATE web_chat_messages SET send_json = json_set(send_json, '$.admitted.at', ?)", admittedAt + 500);
      db.run("UPDATE turn_jobs SET thread_key = ? WHERE id = 'another'", key);
      const state = attachStateDb(db);
      let now = admittedAt + 501;
      const store = new WebChatStoreLogic(state, () => now, 1);
      assert.equal(reply(store), undefined);
      now += TURN_JOB_TTL_MS;
      const queue = new TurnJobStoreLogic(state, () => now);
      assert.equal(db.transaction(() => queue.enqueueInTransaction(job)), false);
      assert.equal(db.get("SELECT 1 FROM turn_jobs WHERE id = 'another'"), undefined);
      assert.equal(reply(store), undefined);
      assert.deepEqual(read(), original);
    });
  });
}

test('an answered press during judging counts even before admission', async t => {
  await withWorld(async world => {
    const { read, reply, admittedAt } = await hold(t, world);
    const original = read();
    let now = admittedAt + 1;
    world.db.run("UPDATE web_chat_messages SET send_json = json_set(send_json, '$.admitted.at', ?)", now + 500);
    const store = new WebChatStoreLogic(attachStateDb(world.db), () => now, 1);
    const person = { workspaceId: 'T1', agentId: 'agent_support', membershipId: world.membershipId, slackUserId: 'U1' };
    const press = { op: 'answer', action: 'press', person, key: 'press', fingerprint: 'prior', owner: 'first' } as const;
    assert.deepEqual(store.panel(press), { ok: true, op: 'answer', state: 'reserved' });
    assert.deepEqual(store.panel({ ...press, answer: '{}' }), { ok: true, op: 'answer', state: 'answered', answer: '{}' });
    now += 501;
    assert.equal(reply(store), undefined);
    assert.deepEqual(read(), original);
  });
});

test('publication ends at the shorter retention limit and refuses a clock before admission', async t => {
  await withWorld(async world => {
    const { read, reply, admittedAt, since } = await hold(t, world);
    const original = read();
    assert(original);
    const at = (time: number) => reply(new WebChatStoreLogic(attachStateDb(world.db), () => time, 1));
    assert.equal(at(admittedAt - 1), undefined);
    assert.equal(at(Number.NaN), undefined);
    assert.deepEqual(at(admittedAt), original);
    const end = since + Math.min(TURN_JOB_TTL_MS, WEB_CHAT_ANSWER_TTL_MS);
    assert.deepEqual(at(end - 1), original);
    assert.equal(at(end), undefined);
    assert.deepEqual(read(), original);
  });
});

test('unmatched Web Chat admissions and uncertain attempts remain held without repair', async t => {
  await withWorld(async world => {
    const { db } = world;
    const { subject, runId, passed } = await hold(t, world);
    // Each case supplies the transaction so we can roll back its fixture change.
    const logic = new WebChatStoreLogic({ ...attachStateDb(db), transaction: fn => fn() });
    const changes = [
      ...["status = 'pending'", "execution_authority = 'ledger'", 'attempts = 2', 'delivered = 1',
        "recovery_reason = 'operator_cancelled'", "stop_json = '{}'", "fold_json = '{}'", "dispatch_started_at = 1",
        "msg_key = 'another'", "id = 'another'", "evt_key = 'another'", "message_ts = '1111111111.000002'",
        "turn_json = json_set(turn_json, '$.threadTs', '1111111111.000002')",
        "turn_json = json_set(turn_json, '$.speaker.kind', 'own_bot')",
        "turn_json = json_set(turn_json, '$.source', 'app_mention')",
        "turn_json = json_set(turn_json, '$.setupWake', json('{}'))",
        "turn_json = json_set(turn_json, '$.managementProposalPending', json('true'))",
        "turn_json = json_set(turn_json, '$.laterEvent', json('{}'))",
        "assignment_json = json_set(assignment_json, '$.modelRoute', json('{}'))",
      ].map(change => 'UPDATE turn_jobs SET ' + change),
      ...["author = 'other'", "client_message_id = 'different'", "text = 'updated'", 'deleted_at = 1',
        "ephemeral_recipient = 'U1'", "thread_ts = '1111111111.000002'", "files_json = '[{}]'",
        "send_json = NULL", "send_json = '{'", "send_json = '{\"judging\":{}}'",
        "send_json = json_remove(send_json, '$.admitted.turnId')",
        "send_json = json_set(send_json, '$.admitted.turnId', 'another')",
        "send_json = json_set(send_json, '$.admitted.proposal', json('{}'))",
        "send_json = json_set(send_json, '$.admitted.browser', json('{}'))",
      ].map(change => 'UPDATE web_chat_messages SET ' + change),
    ];
    for (const sql of changes) {
      db.exec('SAVEPOINT original');
      assert(logic.heldWorkspaceTurn(runId, subject, passed));
      db.run(sql);
      const before = db.get('SELECT total_changes()');
      assert.equal(logic.heldWorkspaceTurn(runId, subject, passed), undefined, sql);
      assert.equal(logic.heldWorkspaceReplyInTransaction(runId, subject, passed), undefined, sql);
      assert.deepEqual(db.get('SELECT total_changes()'), before, sql);
      db.exec('ROLLBACK TO original; RELEASE original');
    }
  });
});
