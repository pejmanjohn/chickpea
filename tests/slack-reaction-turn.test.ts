import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AGENT, BOT, OWNER, PUBLIC_CHANNEL, TEAM, withLane, type Lane } from './helpers/web-chat-lane.ts';

const ROOT = '1797000000.000100';
const AGENT_REPLY = '1797000000.000200';
const SLACK_WRITE = /^(?:(?:chat|files|assistant|agents|views|pins|canvases)\.|reactions\.(?:add|remove)$)/;

/** A Channel thread Sprout owns: a person's mention, then Sprout's reply, as Slack holds them. */
async function sproutThread(lane: Lane, reply: string): Promise<void> {
  await lane.stores.config.putAgentThreadRoute({
    workspaceId: TEAM, channelId: PUBLIC_CHANNEL, threadTs: ROOT, agentId: AGENT, agentGeneration: 1,
  });
  lane.slack.configure({
    slack: {
      repliesPages: [{
        messages: [
          { type: 'message', ts: ROOT, thread_ts: ROOT, user: OWNER, text: 'Sprout, how did the spring campaign do?' },
          { type: 'message', ts: AGENT_REPLY, thread_ts: ROOT, user: BOT, bot_id: 'BSPROUT', text: reply },
        ],
      }],
    },
  });
}

function thumbsUp(eventTs: string) {
  return {
    type: 'reaction_added', user: OWNER, reaction: '+1', item_user: BOT, event_ts: eventTs,
    item: { type: 'message', channel: PUBLIC_CHANNEL, ts: AGENT_REPLY },
  };
}

/** Each reaction the host added to the Agent's reply. */
function mirrored(lane: Lane, since: number): unknown[] {
  return lane.wire(since)
    .filter(({ method, body }) => method === 'reactions.add' && body.timestamp === AGENT_REPLY)
    .map(({ body }) => body.name);
}

function classifierAsked(lane: Lane, since: number): boolean {
  return lane.slack.wireLog.slice(since).some(({ kind, body }) =>
    kind === 'provider' && JSON.stringify(body ?? {}).includes('Classify one Slack interaction'));
}

// Defect caught: the classifier's agreement answer to a person's 👍 was
// delivered as the host's own 👍 on the same message, mirroring theirs.
test("a person's 👍 on an Agent's reply, which the classifier would answer with a reaction, gets no reaction and no message", async () => {
  await withLane(async (lane) => {
    // The fake classifier answers react_only with agreement on the trigger for this marker.
    await sproutThread(lane, 'PARITY_REACT_AGREEMENT Spring signups rose 12% over winter.');
    const mark = lane.slack.wireLog.length;

    await lane.slackEvent(thumbsUp('1797000000.000300'));
    await lane.slack.quiesce();

    assert.ok(classifierAsked(lane, mark), 'the reaction reached the interaction classifier');
    assert.deepEqual(mirrored(lane, mark), [], "the person's 👍 is not mirrored");
    assert.deepEqual(lane.sentToSlack(mark).filter((method) => SLACK_WRITE.test(method)), [],
      'no reaction, status, or message reaches Slack');
    assert.equal(Number(lane.db.get('SELECT COUNT(*) AS n FROM turn_jobs')!.n), 0, 'no turn is queued');
    assert.deepEqual(lane.ran, []);
    assert.deepEqual(lane.sentToSlack(mark).filter((method) => method === 'reactions.get'), ['reactions.get'],
      'the reacted-to message is read once');
  });
});

test("a person's 👍 answering an Agent's question still gets the Agent's reply", async () => {
  await withLane(async (lane) => {
    // The fake classifier answers reply to any other text.
    await sproutThread(lane, 'Spring signups rose 12%. Want the same breakdown for summer? React 👍 and I will post it.');
    lane.models.push(() => 'Summer signups rose 4% over spring.');
    const mark = lane.slack.wireLog.length;

    await lane.slackEvent(thumbsUp('1797000000.000400'));
    await lane.slack.quiesce();

    assert.ok(classifierAsked(lane, mark), 'the reaction reached the interaction classifier');
    assert.equal(lane.ran.length, 1, 'the Agent ran');
    const finals = lane.slack.finals();
    assert.equal(finals.length, 1);
    assert.match(JSON.stringify(finals[0]), /Summer signups rose 4% over spring\./);
    assert.deepEqual(mirrored(lane, mark), [], "the person's 👍 is not mirrored");
  });
});
