import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admitSlackTurn } from '../src/channels/slack-admission.ts';
import { dmTurn, withAdmissionFixture } from './helpers/admission-fixture.ts';

test('a normalized turn admitted without a Slack delivery is queued once, and its redelivery is a duplicate', async () => {
  await withAdmissionFixture(async ({ stores, enqueued, admission }) => {
    const text = '<!subteam^SSUPPORT|@support> Hello there.';
    const outcome = await admitSlackTurn(await admission(dmTurn('5000.000100', text)));

    assert.equal(outcome.kind, 'admitted');
    assert.deepEqual(enqueued.map(({ id }) => id), ['msg:D1:5000.000100']);
    assert.deepEqual(outcome, {
      kind: 'admitted', turnJobId: 'msg:D1:5000.000100', runId: enqueued[0]?.runId,
    }, 'the outcome names the queued job and its Run');
    assert.ok(enqueued[0]?.runId, 'admitted canonically');
    assert.equal(enqueued[0]?.assignment.agentId, 'agent_support');
    assert.equal(enqueued[0]?.evtKey, 'evt:Ev5000.000100', 'the event claim is the caller\'s event id');

    assert.deepEqual(
      await admitSlackTurn(await admission(dmTurn('5000.000100', text))),
      { kind: 'duplicate' },
    );
    assert.equal(enqueued.length, 1, 'the redelivery queued nothing');
    assert.deepEqual((await stores.slackState.listPendingTurns!()).map(({ id }) => id), ['msg:D1:5000.000100']);
  });
});

test('a turn no Agent takes is not admitted, takes no claim, and queues nothing', async () => {
  await withAdmissionFixture(async ({ stores, enqueued, admission }) => {
    const reply = dmTurn('5100.000200', 'and another thing', {
      channelId: 'C1', channelType: 'channel', threadTs: '5100.000100', source: 'implicit_thread_reply',
    });
    assert.deepEqual(await admitSlackTurn(await admission(reply)), { kind: 'not_admitted' });
    assert.deepEqual(enqueued, []);
    assert.equal(await stores.slackState.claim('evt:Ev5100.000200'), true, 'its event claim was never taken');
  });
});

test('a trusted Agent target takes a turn that names no Agent, in a thread that Agent is part of', async () => {
  await withAdmissionFixture(async ({ enqueued, admission }) => {
    await admitSlackTurn(await admission(dmTurn('5200.000100', '<!subteam^SSUPPORT|@support> Hello there.')));
    const turn = dmTurn('5200.000200', 'What is our refund policy?', {
      threadTs: '5200.000100', source: 'agent_mention',
    });
    let fanOuts = 0;
    const outcome = await admitSlackTurn(await admission(turn, {
      ask: { kind: 'ask', turn, targetAgentId: 'agent_support', dmKnown: true },
      admitCoAddressedTurns: async () => { fanOuts += 1; },
    }));

    assert.equal(outcome.kind, 'admitted');
    assert.deepEqual(enqueued.map(({ id }) => id), ['msg:D1:5200.000100', 'msg:D1:5200.000200:ask-agent_support']);
    assert.equal(enqueued[1]?.assignment.agentId, 'agent_support');
    assert.equal(fanOuts, 1, 'admission asks its caller to admit the other addressed Agents');
  });
});
