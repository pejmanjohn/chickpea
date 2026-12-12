import assert from 'node:assert/strict';
import { test } from 'node:test';

import { WEB_CHAT_AGENT_FAILURE_TEXT, WEB_CHAT_RECOVERY_FAILURE_TEXT } from '../src/slack/web-client-presenter.ts';
import { AGENT, ModelRunFailed, opened, said, texts, withLane, type Json } from './helpers/web-chat-lane.ts';

// Defect caught: Stop reaching no running turn, or a stopped turn leaving the thread's next turn stopped too.
test('Stop ends the running turn as stopped, and the next message in the conversation runs', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let finish!: () => void;
    const working = new Promise<void>((resolve) => { finish = resolve; });
    lane.models.push(async () => {
      started();
      await working;
      return 'The long report.';
    });
    const sent = await lane.request('owner', '/messages', { key: 'report-1', body: { conversation, text: 'Write the long report.' } });
    assert.equal(sent.status, 200);
    await running;

    const stopped = await lane.request('owner', '/stop', { key: 'stop-1', body: { conversation } });
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.match(String(lane.db.get('SELECT stop_json FROM turn_jobs')?.stop_json), /"source":"button"/);
    finish();
    const read = await lane.settled('owner', conversation);
    assert.deepEqual(texts(read).map((text) => text.replace(/<@\d+>/, 'the person')), ['Write the long report.', 'Stopped by the person.'],
      'the stopped turn ends with the stopped note and no answer');
    assert.deepEqual(await lane.request('owner', '/stop', { key: 'stop-1', body: { conversation } }), stopped, 'the same Stop again stops nothing more');

    lane.models.push(() => 'A short summary instead.');
    const next = await said(lane, conversation, 'Just a short summary, then.');
    assert.equal(texts(next).at(-1), 'A short summary instead.', 'the next turn in the thread is not stopped');
    assert.equal(lane.ran.length, 2);
  });
});

// Defect caught: a failed web turn's reply telling a person in Admin about a Slack thread or a Slack connection.
test('a turn that fails in web chat says so without naming Slack, when its run fails and when the relay gives up on it', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    lane.models.push(() => { throw new ModelRunFailed(); });
    const failed = await said(lane, conversation, 'What is on today?');
    assert.deepEqual(texts(failed), ['What is on today?', WEB_CHAT_AGENT_FAILURE_TEXT]);

    lane.models.push(() => { throw new Error('The read broke.'); });
    const givenUp = await said(lane, conversation, 'And tomorrow?');
    assert.deepEqual(texts(givenUp).slice(2), ['And tomorrow?', WEB_CHAT_RECOVERY_FAILURE_TEXT]);
    assert.doesNotMatch(JSON.stringify(givenUp), /Slack|read broke/);
  });
});

// Defect caught: an Agent in a Channel drawn as a letter tile in its web chat, as its avatar's URL was the gateway's.
test('an Agent whose avatar the gateway publishes is drawn with it, loaded from Admin\'s own origin', async () => {
  await withLane(async (lane) => {
    const agent = await lane.stores.config.getAgent(AGENT);
    const published = 'https://cdn.gateway.example/avatars/binding_1/agent_sprout/rev_2.png';
    await lane.stores.config.updateAgent(AGENT, {
      slackPresence: { ...agent.slackPresence!, avatar: { kind: 'uploaded', revision: 2, url: published } },
    }, agent.revision);
    const conversation = await opened(lane);
    lane.models.push(() => 'Two things are on today.');
    const read = await said(lane, conversation, 'What is on today?');
    const [, reply] = read.messages as Json[];
    assert.equal(reply!.sender.avatar, 'https://chickpea.example/assets/agents/agent_sprout/avatar/2');
    assert.doesNotMatch(JSON.stringify(read), /cdn\.gateway\.example/);
  });
});
