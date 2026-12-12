import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AgentWebChatAtWorkError } from '../src/config/errors.ts';
import { WEB_CHAT_AGENT_FAILURE_TEXT, WEB_CHAT_RECOVERY_FAILURE_TEXT } from '../src/slack/web-client-presenter.ts';
import { AGENT, ModelRunFailed, opened, PUBLIC_CHANNEL, said, TEAM, texts, withLane, type Json } from './helpers/web-chat-lane.ts';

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

// Defect caught: an Agent that had chatted in Admin could not be deleted, and the refusal named its web conversations.
test('an Agent is deleted after a web chat and a New chat, and Admin\'s Agent reads name no web conversation', async () => {
  await withLane(async (lane) => {
    const conversation = await opened(lane);
    lane.models.push(() => 'Two things are on today.');
    await said(lane, conversation, 'What is on today?');
    const next = await lane.request('owner', '/new', { key: 'new-1', body: { conversation } });
    assert.equal(next.status, 200, JSON.stringify(next.body));
    lane.models.push(() => 'Three things are on tomorrow.');
    await said(lane, next.body.conversation, 'And tomorrow?');
    const held = lane.db.all('SELECT thread_key FROM agent_snapshots WHERE agent_id = ?', AGENT).map((row) => String(row.thread_key));
    assert.equal(held.filter((key) => /:Dweb_/.test(key)).length, 2, 'the retired conversation and the live one each froze the Agent');

    await lane.stores.config.deleteAgentChannelGrant(TEAM, PUBLIC_CHANNEL, AGENT);
    const list = await lane.admin('owner', '/admin/api/agents');
    const one = await lane.admin('owner', `/admin/api/agents/${AGENT}`);
    assert.deepEqual([list.status, one.status], [200, 200]);
    const listed = (list.body.agents as Json[]).find(({ id }) => id === AGENT)!;
    assert.deepEqual(listed.deletion, { blocked: false, references: listed.deletion.references, liveSnapshotRoots: [] });
    assert.doesNotMatch(JSON.stringify([list.body, one.body]), /Dweb_/);

    const deleted = await lane.admin('owner', `/admin/api/agents/${AGENT}`, {
      method: 'DELETE', body: { expectedRevision: listed.revision, credentialConfigurationBinding: listed.credentialConfigurationBinding },
    });
    assert.deepEqual([deleted.status, deleted.body], [204, {}]);
    assert.equal((await lane.admin('owner', `/admin/api/agents/${AGENT}`)).status, 404);
    assert.deepEqual(lane.db.all('SELECT retired_at FROM web_chat_conversations WHERE agent_id = ?', AGENT).map((row) => row.retired_at !== null),
      [true, true], 'its web conversations end with it');
    assert.equal(Number(lane.db.get('SELECT COUNT(*) AS n FROM web_chat_messages')!.n), 0);
    assert.deepEqual(lane.db.all('SELECT thread_key FROM agent_snapshots WHERE agent_id = ?', AGENT), [],
      'and no thread of theirs keeps the configuration it froze');
  });
});

// Defect caught: an Agent deleted while its web turn ran, which went on calling a model for an Agent that no longer existed.
test('an Agent answering in a web chat is not deleted until that turn ends: the refusal names a web chat and asks the turn to stop', async () => {
  await withLane(async (lane) => {
    await lane.stores.config.deleteAgentChannelGrant(TEAM, PUBLIC_CHANNEL, AGENT);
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
    for (const [key, text] of [['report-1', 'Write the long report.'], ['report-2', 'And a summary.']] as const) {
      const sent = await lane.request('owner', '/messages', { key, body: { conversation, text } });
      assert.deepEqual([sent.status, sent.body.accepted], [200, true], JSON.stringify(sent.body));
      await running;
    }
    const mark = lane.wire().length;

    const agent = await lane.stores.config.getAgent(AGENT);
    await assert.rejects(
      lane.stores.config.deleteAgentWithMemory!(AGENT, 'delete-unchecked', agent.revision, agent.credentialIncarnation!),
      AgentWebChatAtWorkError,
      'the deletion\'s own transaction refuses, whoever skipped the check before it',
    );
    assert.equal(lane.db.get('SELECT stop_json FROM turn_jobs WHERE stop_json IS NOT NULL'), undefined, 'the store\'s refusal stops nothing');

    const one = await lane.admin('owner', `/admin/api/agents/${AGENT}`);
    const list = await lane.admin('owner', '/admin/api/agents');
    const WEB_CHAT = [{ kind: 'web_chat' }];
    const listed = (list.body.agents as Json[]).find(({ id }) => id === AGENT)!;
    for (const read of [one.body.agent ?? one.body, listed]) {
      assert.deepEqual([read.deletion.blocked, read.deletion.liveSnapshotRoots], [true, WEB_CHAT]);
    }
    const remove = () => lane.admin('owner', `/admin/api/agents/${AGENT}`, {
      method: 'DELETE', body: { expectedRevision: listed.revision, credentialConfigurationBinding: listed.credentialConfigurationBinding },
    });
    const refused = await remove();
    assert.deepEqual([refused.status, refused.body], [409, {
      error: 'agent_live_snapshot_roots', agentId: AGENT, roots: WEB_CHAT,
      message: 'This Agent is answering in a web chat. That reply has been asked to stop. Try deleting the Agent again in a moment.',
    }]);
    assert.doesNotMatch(JSON.stringify([one.body, list.body, refused.body]), /Dweb_|\/admin\/channels/);
    assert.match(String(lane.db.get('SELECT stop_json FROM turn_jobs WHERE stop_json IS NOT NULL')?.stop_json), /"source":"button"/,
      'the refusal asked the running turn to stop');
    assert.equal((await lane.admin('owner', `/admin/api/agents/${AGENT}`)).status, 200, 'the Agent is still there');

    finish();
    const deadline = Date.now() + 15_000;
    while (lane.db.get('SELECT 1 AS unsettled FROM turn_jobs WHERE delivered = 0')) {
      assert.ok(Date.now() < deadline, 'the stopped turn and the one queued behind it ended');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const deleted = await remove();
    assert.deepEqual([deleted.status, deleted.body], [204, {}], 'the same deletion a moment later goes through');
    assert.equal(lane.ran.length, 1, 'the turn queued behind the stopped one never reached a model');
    assert.equal(Number(lane.db.get('SELECT COUNT(*) AS n FROM routines')!.n), 0);
    assert.deepEqual(lane.sentToSlack(mark).filter((method) => /^(chat\.|conversations\.open)/.test(method)), [], 'nothing was written to Slack');
    assert.equal(Number(lane.db.get('SELECT COUNT(*) AS n FROM web_chat_messages')!.n), 0);
  });
});
