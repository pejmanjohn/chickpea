import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { webTurnSubject } from '../src/slack/installation-execution.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { configureWorkspaceTurnHost, workspaceTurnRecovery } from '../src/slack/workspace-turn-host.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { WebChatStoreLogic } from '../src/web-chat/store.ts';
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
  const read = () => logic.heldWorkspaceTurn(runId, subject, passed);
  return { rows, job, runId, subject, passed, read, authorize };
}

for (const followUp of [false, true]) {
  test('the original Web Chat admission stays held across reads, ' + (followUp ? 'follow-up' : 'root'), async t => {
    await withWorld(async world => {
      const { db, logic, channelId } = world;
      const { rows, job, runId, subject, passed, read } = await hold(t, world, followUp);
      const { id, evtKey, msgKey, turn, assignment } = job;
      assert.equal(turn.messageTs !== turn.threadTs, followUp);
      const changes = db.get('SELECT total_changes()');
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(read(), { id, evtKey, msgKey, runId, turn, assignment });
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
    });
  });
}

test('recheck a held send against the same person, grants and Agent revision after deciding access', async t => {
  await withWorld(async world => {
    const { stores, membershipId } = world;
    const { job, read, authorize, subject, runId } = await hold(t, world);
    assert(read());
    await stores.config.putAgentChannelGrant({
      workspaceId: 'T1', channelId: 'C1', agentId: subject.agentId, status: 'pending', createdByMembershipId: membershipId,
    });
    assert.equal(read(), undefined);
    await stores.config.updateAgent(subject.agentId, { instructions: 'Updated.' }, job.assignment.agent.revision);
    const after = await authorize();
    assert(after);
    assert.equal(world.logic.heldWorkspaceTurn(runId, subject, after), undefined);
  });
});

test('suspending the member after authorization withholds the held send', async t => {
  await withWorld(async world => {
    const { stores, membershipId } = world;
    const { read, authorize } = await hold(t, world);
    const member = await stores.identity.getMembership(membershipId);
    assert(member && read());
    await stores.identity.setMembershipAccessOverlay({
      membershipId, organizationId: member.organizationId, accessStatus: 'suspended',
    });
    assert.equal(read(), undefined);
    assert.equal(await authorize(), undefined);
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
      assert.deepEqual(db.get('SELECT total_changes()'), before, sql);
      db.exec('ROLLBACK TO original; RELEASE original');
    }
  });
});
