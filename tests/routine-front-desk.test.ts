import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { CHICKPEA_AGENT_ID } from '../src/config/agent-id.ts';
import { invokeSlackScheduleAction } from '../src/management/slack-schedule-actions.ts';
import { resolveSlackManagementActor, scheduleToolOperation } from '../src/management/slack-tools.ts';
import { quotableProvenance } from '../src/routines/provenance.ts';
import { coAddressedEventId, frontDeskTakeoverEventId, frontDeskTakeoverKey, frontDeskTakeoverTurn } from '../src/slack/front-desk.ts';
import { enroll, savedSubscription } from './fixtures/engine-binding.ts';
import { createManagementAdapterFixture, FIXTURE_NOW } from './helpers/management-adapter-fixture.ts';
import { slackTurnSignal } from './helpers/slack-turn-signal.ts';

async function desk(t: TestContext, model = 'local-stub/schedules') {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-desk-schedule-'));
  const f = await createManagementAdapterFixture('desk_schedule', {}, { statePath: join(dir, 'state.db') });
  t.after(() => {
    f.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const workspaceId = f.owner.binding.slackTeamId;
  const channelId = 'D_DIGEST';
  const agent = await f.config.createAgent({
    id: 'agent_digest', name: 'Digest', instructions: 'Summarize the week.', enabled: true,
    creatorMembershipId: f.owner.membership.id, editPolicy: 'creator_and_admins', model,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  const installation = await f.config.ensureWorkspaceInstallation({
    workspaceId, transportMode: 'direct', defaultAgentId: agent.id,
  });
  await f.config.updateWorkspaceInstallation(workspaceId, { runtimeContract: 'chickpea-v1' }, installation.revision);
  function takeover(text: string, messageTs: string, via: 'handoff' | 'click' = 'handoff') {
    const turn = frontDeskTakeoverTurn({
      workspaceId, channelId, userId: f.owner.binding.slackUserId, text, messageTs, threadTs: messageTs,
    }, { fromAgentId: CHICKPEA_AGENT_ID, via });
    return {
      ...slackTurnSignal({
        turn, agentId: agent.id, conversationKind: 'im', slackUserId: turn.userId,
        conversation: { workspaceId, channelId, threadTs: turn.threadTs },
      }),
      turnJobId: frontDeskTakeoverKey(channelId, messageTs),
    };
  }
  const dependencies = { management: f.management, routines: f.routines, service: f.service, now: () => FIXTURE_NOW };
  async function act(signal: ReturnType<typeof takeover>, data: Parameters<typeof scheduleToolOperation>[1]) {
    return invokeSlackScheduleAction({
      signal, context: await resolveSlackManagementActor(signal, f.identity),
      operation: scheduleToolOperation(signal, data), dependencies,
    });
  }
  return { ...f, agent, takeover, act, dependencies };
}

const digest = {
  action: 'create', name: 'Digest', taskText: 'Send the digest.', timezone: 'UTC',
  requiredConnectionAccountIds: [], scheduleKind: 'cron', cronExpression: '0 9 * * 1',
} satisfies Parameters<typeof scheduleToolOperation>[1];

for (const [via, engine, once] of [
  ['handoff', 'codex', true],
  ['handoff', 'claude-code', false],
  ['click', 'api_key', false],
] as const) {
  test(`a front desk ${via} saves the receiving Agent's DM schedule once with ${engine}`, async t => {
    const model = engine === 'codex' ? 'openai/gpt-6.1-terra' : 'anthropic/claude-sonnet-4-6';
    const f = await desk(t, model);
    if (engine === 'api_key') {
      assert.equal((await f.config.getModelConnection('anthropic')).method, 'api_key');
    } else {
      await enroll(f.config, f.agent.id, model, engine);
      assert.ok(savedSubscription(f.config, engine));
    }
    const signal = f.takeover(once ? 'Send the digest on February 1 at 9 UTC.' : 'Send the digest Mondays at 9 UTC.',
      '1800000000.000100', via);
    const create = once
      ? { ...digest, scheduleKind: 'once' as const, localDateTime: '2027-02-01T09:00', cronExpression: undefined }
      : digest;
    const result = await f.act(signal, create);
    assert.equal(result.outcome, 'applied');
    assert.deepEqual(await f.act(signal, create), result);
    const [saved, ...others] = await f.routines.listRoutines();
    assert.equal(others.length, 0);
    assert.equal(saved?.id, result.routineId);
    assert.equal(saved?.triggerKind, once ? 'once' : 'schedule');
    assert.deepEqual(saved?.destination, {
      kind: 'direct_thread', conversationId: signal.channelId, threadTs: signal.threadTs, ownerMembershipId: f.owner.membership.id,
    });
    const binding = await f.config.getAgentScheduleReference(result.routineId);
    assert.equal(binding?.agentId, f.agent.id);
    assert.equal(binding?.runsAsMembershipId, f.owner.membership.id);
    assert.deepEqual(binding?.requiredConnectionAccountIds, []);
    const source = (await f.routines.listRevisions(result.routineId))[0]?.provenance;
    assert.ok(source);
    assert.equal(source.eventId, 'dm_' + createHash('sha256').update(signal.eventId).digest('hex').slice(0, 32));
    assert.equal(source.requestText, signal.requesterText);
    assert.equal(source.messageTs, signal.messageTs);
    assert.equal(source.threadTs, signal.threadTs);
    assert.equal(quotableProvenance(source)?.requestText, null);
  });
}

test('the second Agent a DM names saves its own schedule, and only from its own turn of that message', async t => {
  const f = await desk(t);
  const signal = f.takeover('@other @digest send me the digest Mondays at 9 UTC.', '1800000000.000100');
  const { channelId, messageTs } = signal;
  for (const eventId of [
    coAddressedEventId(channelId, messageTs, 'agent_other'), coAddressedEventId('D_OTHER', messageTs, f.agent.id),
    coAddressedEventId(channelId, '1800000009.000100', f.agent.id), coAddressedEventId(channelId, messageTs, f.agent.id) + ':x',
    frontDeskTakeoverEventId('D_OTHER', messageTs), frontDeskTakeoverEventId(channelId, messageTs) + ':x',
  ]) assert.equal((await f.act({ ...signal, eventId, turnJobId: eventId }, digest)).outcome, 'failed', eventId);
  assert.deepEqual(await f.routines.listRoutines(), []);
  const eventId = coAddressedEventId(channelId, messageTs, f.agent.id);
  const saved = await f.act({ ...signal, eventId, turnJobId: eventId }, digest);
  assert.equal(saved.outcome, 'applied');
  const source = (await f.routines.listRevisions(saved.routineId))[0]?.provenance;
  assert.equal(source?.eventId, 'dm_' + createHash('sha256').update(eventId).digest('hex').slice(0, 32));
  assert.equal(quotableProvenance(source!)?.requestText, null);
});

test('a new handoff edits and controls the schedule without moving it to the new thread', async t => {
  const f = await desk(t);
  const original = f.takeover('Send the digest Mondays at 9 UTC.', '1800000000.000100');
  const created = await f.act(original, digest);
  assert.equal(created.outcome, 'applied');
  const { routineId } = created;
  const current = async () => (await f.routines.getRoutine(routineId))!;
  const before = await current();
  const edit = f.takeover('Rename the digest to Roundup.', '1800000001.000100');
  assert.equal((await f.act(edit, {
    action: 'edit', routineId, expectedVersion: before.version, name: 'Roundup',
  })).outcome, 'applied');
  assert.equal((await current()).name, 'Roundup');
  assert.deepEqual((await current()).destination, before.destination);
  const revision = (await f.routines.listRevisions(routineId)).find(r => r.version === before.version + 1);
  assert.equal(revision?.provenance?.requestText, edit.requesterText);
  assert.equal(revision?.provenance?.authoritySource, 'previous_revision');
  assert.equal(revision?.provenance?.threadTs, edit.threadTs);
  for (const [action, ts] of [['pause', '1800000002.000100'], ['resume', '1800000003.000100']] as const) {
    assert.equal((await f.act(f.takeover(`${action} Roundup`, ts), {
      action, routineId, expectedVersion: (await current()).version,
    })).outcome, 'applied');
  }
  const run = await f.act(f.takeover('Run Roundup now.', '1800000004.000100'), { action: 'run', routineId });
  assert.equal(run.outcome, 'applied');
  assert.equal(run.effect, 'run_queued');
  assert.deepEqual((await current()).destination, before.destination);
});

test('a handoff cannot schedule for another Agent, redirect delivery or edit another member’s DM schedule', async t => {
  const f = await desk(t);
  const signal = f.takeover('Send the digest Mondays at 9 UTC.', '1800000000.000100');
  const context = await resolveSlackManagementActor(signal, f.identity);
  const operation = scheduleToolOperation(signal, digest);
  assert.equal(operation.kind, 'save_routine');
  const input = { signal, context, dependencies: f.dependencies };
  await assert.rejects(invokeSlackScheduleAction({
    ...input, operation: { ...operation, agentId: 'agent_other' },
  }), { code: 'forbidden' });
  await assert.rejects(invokeSlackScheduleAction({
    ...input, operation: { ...operation, channelId: 'C_ELSEWHERE' },
  }), { code: 'invalid_request' });
  assert.deepEqual(await f.routines.listRoutines(), []);
  const created = await f.act(signal, digest);
  assert.equal(created.outcome, 'applied');
  const other = { ...f.takeover('Rename Digest.', '1800000001.000100'), slackUserId: f.admin.binding.slackUserId };
  const edit = await f.act(other, { action: 'edit', routineId: created.routineId, expectedVersion: 1, name: 'Changed' });
  assert.deepEqual(edit, { outcome: 'failed', code: 'invalid_request' });
  assert.equal((await f.routines.getRoutine(created.routineId))?.name, digest.name);
});

test('an Agent ask still needs confirmation and unrelated synthetic event IDs stay invalid', async t => {
  const f = await desk(t);
  const signal = f.takeover('Send the digest Mondays at 9 UTC.', '1800000000.000100');
  const ask = slackTurnSignal({
    turn: {
      text: 'Send the digest Mondays at 9 UTC.', eventId: 'agent-ask:D_DIGEST:1800000001.000100:agent_digest',
      messageTs: '1800000001.000100',
      agentAsk: { fromAgentId: 'agent_other', fromAgentName: 'Other', originMessageTs: signal.messageTs },
    },
    agentId: f.agent.id, conversationKind: 'im', slackUserId: signal.slackUserId,
    conversation: { workspaceId: signal.workspaceId, channelId: signal.channelId, threadTs: signal.threadTs },
  });
  const asked = await f.act(ask, digest);
  assert.equal(asked.outcome, 'confirmation_required');
  const unknown = await f.act({ ...signal, eventId: 'setup-wake:setup_source' }, digest);
  assert.equal(unknown.outcome, 'failed');
  assert.deepEqual(await f.routines.listRoutines(), []);
});
