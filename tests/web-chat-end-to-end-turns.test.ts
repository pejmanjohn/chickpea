import assert from 'node:assert/strict';
import { test } from 'node:test';

import { getIdentityStore, getSettingsStore } from '../src/config/state-backend.ts';
import { createLiveWorkspaceManagementService } from '../src/management/live-service.ts';
import { PINNED_MODEL_REPAIR_TEXT, WORKSPACE_DEFAULT_MODEL_REPAIR_TEXT } from '../src/slack/run-turn.ts';
import { WEB_CHAT_AGENT_FAILURE_TEXT, WEB_CHAT_RECOVERY_FAILURE_TEXT } from '../src/slack/web-client-presenter.ts';
import { withEnv } from './helpers/env.ts';
import { AGENT, ModelRunFailed, opened, OWNER, OWNER_DM, PUBLIC_CHANNEL, read, said, TEAM, texts, withLane, type Json } from './helpers/web-chat-lane.ts';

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

for (const [reason, model, reply, cause] of [
  ['the Workspace has no default', null, WORKSPACE_DEFAULT_MODEL_REPAIR_TEXT, 'model_connection_missing'],
  ['the pinned key is missing', 'openai/gpt-5.6-luna', PINNED_MODEL_REPAIR_TEXT, 'model_connection_missing'],
  ['the catalog rejects the pin', 'openai/unknown-model', PINNED_MODEL_REPAIR_TEXT, 'model_unsupported'],
] as const) {
  test('web chat gives one repair reply per message when ' + reason, async t => {
    const errors = t.mock.method(console, 'error', () => {});
    await withEnv({ OPENAI_API_KEY: undefined, SLACK_TAG_MODEL: 'local-stub/fallback' }, () => withLane(async lane => {
      const agent = await lane.stores.config.getAgent(AGENT);
      await lane.stores.config.updateAgent(AGENT, { model }, agent.revision);
      const conversation = await opened(lane);
      const first = await said(lane, conversation, 'What is on today?', 'first');
      assert.deepEqual(texts(first), ['What is on today?', reply]);
      assert.deepEqual([first.messages[1].from, first.messages[1].sender.name], ['agent', agent.name]);
      await said(lane, conversation, 'What is on today?', 'first');
      assert.deepEqual(texts(await read(lane, conversation)), texts(first));
      const failures = () => errors.mock.calls.map(c => c.arguments[0]).filter(r => r?.event === 'run.failed').map(r => r.cause);
      assert.deepEqual(failures(), [cause]);
      const followUp = await said(lane, conversation, 'And tomorrow?');
      assert.deepEqual(texts(followUp), [...texts(first), 'And tomorrow?', reply]);
      assert.deepEqual(failures(), [cause, cause]);
      assert.deepEqual(lane.ran, []);
      assert.deepEqual(lane.slack.providerCalls(), []);
      if (!model) {
        assert.deepEqual(lane.db.all('SELECT * FROM agent_snapshots'), []);
        const config = JSON.parse(String(lane.db.get('SELECT canonical_json FROM effective_config_revisions')!.canonical_json));
        assert.equal(config.configuredModel, null);
        assert.equal(config.ceilings.maxModelAttempts, 0);
      }
    }));
  });
}

for (const [reason, model, reply, cause] of [
  ['the Workspace has no default', null, WORKSPACE_DEFAULT_MODEL_REPAIR_TEXT, 'model_connection_missing'],
  ['the catalog rejects the pin', 'openai/unknown-model', PINNED_MODEL_REPAIR_TEXT, 'model_unsupported'],
] as const) {
  test('Slack gives one repair reply when ' + reason, async t => {
    const errors = t.mock.method(console, 'error', () => {});
    await withLane(async lane => {
      if (model) {
        const agent = await lane.stores.config.getAgent(AGENT);
        await lane.stores.config.updateAgent(AGENT, { model, slackPresence: {
          requestedHandle: 'sprout', normalizedHandle: 'sprout', avatar: agent.slackPresence!.avatar,
          desiredState: 'active', health: 'healthy', userGroupId: 'SSPROUT',
        } }, agent.revision);
      }
      await lane.slackEvent({
        type: 'message', channel: OWNER_DM, channel_type: 'im', user: OWNER, ts: '1797000000.000100',
        text: (model ? '<!subteam^SSPROUT|@sprout> ' : '') + 'What is on today?',
      });
      assert.deepEqual(lane.slack.finals().map(final => final.text), [reply]);
      assert.deepEqual(lane.ran, []);
      const lines = errors.mock.calls.map(c => c.arguments[0]).filter(r => r?.event === 'run.failed');
      assert.deepEqual(lines.map(r => r.cause), [cause]);
    });
  });
}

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

// Defects caught: a refused deletion naming the Agent's web conversations by id with a dead Channel link, a web chat
// deleted with its Agent sooner than a Slack DM would be, and a deletion or its preview stopping somebody's reply.
test('an Agent that chatted on the web is deleted when a Slack DM\'s Agent would be: refused for 30 days as a web chat with no id or link, and nothing is stopped', async () => {
  await withLane(async (lane) => {
    await lane.stores.config.deleteAgentChannelGrant(TEAM, PUBLIC_CHANNEL, AGENT);
    const conversation = await opened(lane);
    lane.models.push(() => 'Two things are on today.');
    await said(lane, conversation, 'What is on today?');

    const WEB_CHAT = { kind: 'web_chat' };
    const reads = async () => {
      const [list, one] = [await lane.admin('owner', '/admin/api/agents'), await lane.admin('owner', `/admin/api/agents/${AGENT}`)];
      assert.deepEqual([list.status, one.status], [200, 200]);
      const listed = (list.body.agents as Json[]).find(({ id }) => id === AGENT)!;
      assert.deepEqual((one.body.agent ?? one.body).deletion, listed.deletion, 'the list and the single read agree');
      assert.doesNotMatch(JSON.stringify([list.body, one.body]), /Dweb_/);
      return listed;
    };
    const remove = async () => {
      const { revision, credentialConfigurationBinding } = await reads();
      return lane.admin('owner', `/admin/api/agents/${AGENT}`, { method: 'DELETE', body: { expectedRevision: revision, credentialConfigurationBinding } });
    };
    const refusedFor = async (roots: Json[], why: string) => {
      const listed = await reads();
      assert.deepEqual([listed.deletion.blocked, listed.deletion.liveSnapshotRoots], [true, roots], why);
      const refused = await remove();
      assert.deepEqual([refused.status, refused.body], [409, { error: 'agent_live_snapshot_roots', agentId: AGENT, roots }], why);
    };
    await refusedFor([WEB_CHAT], 'a web chat holds its Agent as a DM thread does');

    const next = await lane.request('owner', '/new', { key: 'new-1', body: { conversation } });
    assert.equal(next.status, 200, JSON.stringify(next.body));
    await refusedFor([WEB_CHAT], 'New chat ends the conversation, and what its thread froze still holds the Agent');

    // A reply is still being written while the deletion is asked for, in Admin and through management.
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let finish!: () => void;
    const working = new Promise<void>((resolve) => { finish = resolve; });
    lane.models.push(async () => {
      started();
      await working;
      return 'Three things are on tomorrow.';
    });
    const sent = await lane.request('owner', '/messages', { key: 'tomorrow', body: { conversation: next.body.conversation, text: 'And tomorrow?' } });
    assert.deepEqual([sent.status, sent.body.accepted], [200, true], JSON.stringify(sent.body));
    await running;
    await refusedFor([WEB_CHAT, WEB_CHAT], 'each generation that froze the Agent counts');
    const agent = await lane.stores.config.getAgent(AGENT);
    const preview = await createLiveWorkspaceManagementService(undefined, { identity: getIdentityStore(), settings: getSettingsStore() })
      .applyWorkspaceChanges({
        context: {
          userId: lane.owner.user.id, membershipId: lane.owner.membership.id, organizationId: lane.owner.membership.organizationId,
          origin: { kind: 'mcp', clientId: 'web-chat-lane' },
        },
        idempotencyKey: 'delete-preview',
        operations: [{ itemId: 'delete', kind: 'delete_agent', agentId: AGENT, expectedRevision: agent.revision }],
        confirmationLifetimeMs: 60_000,
      }) as Json;
    assert.equal(preview.outcomes[0].disposition, 'failed', JSON.stringify(preview.outcomes));
    assert.equal(preview.outcomes[0].warning,
      `${agent.name} was used in a web chat in the last 30 days, so it cannot be deleted yet. Keep it archived, then delete it once its web chats have been quiet for 30 days.`);
    assert.doesNotMatch(JSON.stringify(preview), /Dweb_|Slack thread/);
    assert.equal(lane.db.get('SELECT 1 AS stopped FROM turn_jobs WHERE stop_json IS NOT NULL'), undefined, 'no refusal asked the reply to stop');
    finish();
    const answered = await lane.settled('owner', next.body.conversation);
    assert.deepEqual(texts(answered).slice(-1), ['Three things are on tomorrow.'], 'the reply ends as it would have');
    assert.equal(lane.ran.length, 2);

    // A Slack DM thread that froze the Agent holds it as before, and reads as it did.
    const SLACK = `${TEAM}:D0SLACKDM:1793440000.000100`;
    lane.db.run(
      `INSERT INTO agent_snapshots (thread_key, snapshot_json, snapshot_hash, created_at, schema_version, agent_id, last_activity_at)
       SELECT ?, snapshot_json, snapshot_hash, created_at, schema_version, agent_id, ? FROM agent_snapshots WHERE agent_id = ? LIMIT 1`,
      SLACK, Date.now() + 1_000, AGENT,
    );
    const slackRoot = (await reads()).deletion.liveSnapshotRoots[0];
    assert.deepEqual([slackRoot.threadKey, slackRoot.channelId, slackRoot.threadTs, slackRoot.channelHref],
      [SLACK, 'D0SLACKDM', '1793440000.000100', `/admin/channels/${TEAM}/D0SLACKDM`]);
    await refusedFor([slackRoot, WEB_CHAT, WEB_CHAT], 'a Slack thread and the web chats hold it together');

    // Thirty quiet days later the web threads no longer hold it; the Slack thread still does until it goes too.
    const expired = Date.now() - 31 * 24 * 60 * 60_000;
    assert.equal(lane.db.run("UPDATE agent_snapshots SET last_activity_at = ? WHERE agent_id = ? AND thread_key LIKE '%:Dweb!_%' ESCAPE '!'", expired, AGENT).changes, 2);
    await refusedFor([slackRoot], 'the Slack thread alone still holds it');
    lane.db.run('UPDATE agent_snapshots SET last_activity_at = ? WHERE thread_key = ?', expired, SLACK);
    assert.deepEqual((await reads()).deletion.liveSnapshotRoots, []);
    const deleted = await remove();
    assert.deepEqual([deleted.status, deleted.body], [204, {}]);
    assert.equal((await lane.admin('owner', `/admin/api/agents/${AGENT}`)).status, 404);
    assert.deepEqual(lane.db.all('SELECT retired_at FROM web_chat_conversations WHERE agent_id = ?', AGENT).map((row) => row.retired_at !== null),
      [true, true], 'its web conversations end with it');
    assert.equal(Number(lane.db.get('SELECT COUNT(*) AS n FROM web_chat_messages')!.n), 0);
  });
});
