import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConfigStoreLogic, CONFIG_CHICKPEA_EXTENSION_MIGRATION } from '../src/config/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { reconcileSlackPublicContextMutation } from '../src/slack/public-context.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';

test('an existing extension marker still upgrades retained context before writes and edits', async () => {
  const db = openStateDb(':memory:');
  try {
    const original = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
    const input = { workspaceId: 'T_MIGRATION', channelId: 'C_MIGRATION', rootTs: '1000.000001',
      messageTs: '1001.000001', role: 'human' as const, text: 'Retained before upgrade.' };
    const before = original.putSlackPublicContext(input);
    const marker = db.get('SELECT * FROM config_migrations WHERE id = ?', CONFIG_CHICKPEA_EXTENSION_MIGRATION);
    assert.ok(marker);
    // Simulate the pre-change table while retaining the already-installed
    // extension marker and data: table creation now takes its early return.
    db.exec('ALTER TABLE config_slack_public_context DROP COLUMN content_version_ts');
    db.exec('DROP TABLE config_slack_public_context_deletions');
    db.exec('ALTER TABLE config_slack_public_context DROP COLUMN public_reply');
    db.exec('ALTER TABLE config_slack_public_context DROP COLUMN reply_to_ts');
    assert.equal(db.all('PRAGMA table_info(config_slack_public_context)').some((row) => row.name === 'content_version_ts'), false);

    const upgraded = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
    assert.deepEqual(upgraded.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), [before]);
    assert.deepEqual(db.get('SELECT * FROM config_migrations WHERE id = ?', CONFIG_CHICKPEA_EXTENSION_MIGRATION), marker);
    assert.equal(db.all('PRAGMA table_info(config_slack_public_context)').find((row) => row.name === 'content_version_ts')?.notnull, 0);
    upgraded.putSlackPublicContext({ ...input, messageTs: '1002.000001', text: 'New accepted message.', publicReply: true });
    await reconcileSlackPublicContextMutation(upgraded, input.workspaceId, {
      type: 'message', subtype: 'message_changed', channel: input.channelId, ts: '1003.000001',
      message: { type: 'message', channel: input.channelId, thread_ts: input.rootTs,
        ts: input.messageTs, text: 'Corrected after upgrade.', edited: { ts: '1003.000001' } },
    });
    const edited = upgraded.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs);
    assert.equal(edited.length, 2);
    assert.equal(edited[0]?.publicReply, undefined);
    assert.equal(edited[1]?.publicReply, true);
    assert.equal(edited[0]?.text, 'Corrected after upgrade.');
    assert.equal(edited[0]?.contentVersionTs, '1003.000001');

    const reopened = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
    assert.deepEqual(reopened.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), edited);
    const attached = new ConfigStoreLogic({ ...attachStateDb(db),
      exec: () => { assert.fail('attach must not execute schema DDL'); },
    }, agentRoutineDeletion, { agents: [] });
    assert.deepEqual(attached.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), edited);
    const withdrawn = { ...input, messageTs: '1002.000001', text: 'Withdrawn', publicReply: true as const };
    await reconcileSlackPublicContextMutation(attached, input.workspaceId, {
      type: 'message', subtype: 'message_deleted', channel: input.channelId, deleted_ts: withdrawn.messageTs, ts: '1004.000001',
    });
    attached.putSlackPublicContext(withdrawn);
    assert.equal(attached.seedSlackPublicContext([withdrawn]), 0);
    assert.deepEqual(attached.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), edited.slice(0, 1));
    assert.equal(db.get('SELECT * FROM config_slack_public_context WHERE message_ts = ?', withdrawn.messageTs), undefined);
    assert.ok(db.get('SELECT 1 FROM config_slack_public_context_deletions WHERE message_ts = ?', withdrawn.messageTs));
    const retry = { ...withdrawn, messageTs: '1005.000001' };
    await reconcileSlackPublicContextMutation(attached, input.workspaceId, {
      type: 'message', subtype: 'message_deleted', channel: input.channelId, deleted_ts: retry.messageTs, ts: '1006.000001',
    });
    attached.putSlackPublicContext(retry);
    assert.equal(attached.seedSlackPublicContext([retry]), 0);
    assert.deepEqual(attached.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), edited.slice(0, 1));
    const root = { ...input, messageTs: input.rootTs };
    await reconcileSlackPublicContextMutation(attached, input.workspaceId, {
      type: 'message', subtype: 'message_changed', channel: input.channelId, ts: '1007.000001',
      message: { type: 'message', channel: input.channelId, ts: root.messageTs, subtype: 'tombstone', text: 'This message was deleted.' },
    });
    attached.putSlackPublicContext(root);
    assert.deepEqual(attached.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), edited.slice(0, 1));
    for (let ts = 2000; ts < 3000; ts++) {
      const deleted = ts + '.000001';
      attached.deleteSlackPublicContextMessage(input.workspaceId, input.channelId, deleted, deleted);
    }
    assert.ok(db.all('SELECT * FROM config_slack_public_context_deletions').length <= 204);
    attached.putSlackPublicContext(retry);
    assert.deepEqual(attached.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), edited.slice(0, 1));
    attached.deleteSlackPublicContextMessage(input.workspaceId, input.channelId, input.rootTs, input.messageTs);
    attached.putSlackPublicContext(input);
    assert.deepEqual(attached.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), []);
  } finally { db.close(); }
});

test('deleting a recorded reply clears its contents and prevents replay and reseeding after reopen', () => {
  const db = openStateDb(':memory:');
  try {
    const store = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
    const key = ['T1', 'C1', '100.1', '101.1'] as const;
    const input = {
      workspaceId: key[0], channelId: key[1], rootTs: key[2], messageTs: key[3], role: 'app' as const,
      text: 'Private', authorName: 'Orders', authorId: 'B_ORDERS', contentVersionTs: '102.1', gapBeforeTs: '101.0',
      files: [{ name: 'order.pdf' }], fileRefs: [{ id: 'F_ORDER', name: 'order.pdf', sizeBytes: 10 }],
      images: [{ id: 'F_IMAGE', name: 'label.png', sizeBytes: 20, mimeType: 'image/png' }],
    };
    const original = store.putSlackPublicContext(input);
    assert.equal(store.deleteSlackPublicContextMessage(...key), true);
    assert.equal(store.deleteSlackPublicContextMessage(...key), false);
    assert.equal(store.deleteSlackPublicContextMessage('T1', 'C1', '100.1', '103.1'), false);
    const reopened = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
    assert.equal(reopened.seedSlackPublicContext([input]), 0);
    reopened.putSlackPublicContext({ ...input, contentVersionTs: '108.1' });
    assert.deepEqual(reopened.listSlackPublicContext('T1', 'C1', '100.1'), []);
    assert.deepEqual(db.all('SELECT * FROM config_slack_public_context'), []);
    assert.deepEqual(db.all('SELECT * FROM config_slack_public_context_deletions').map((row) => ({ ...row })), [{
      workspace_id: 'T1', channel_id: 'C1', root_ts: '100.1', message_ts: '101.1',
      updated_at: original.updatedAt,
    }]);
    reopened.putSlackPublicContext({ ...input, channelId: 'C2' });
    assert.equal(reopened.listSlackPublicContext('T1', 'C2', '100.1')[0]?.text, input.text);
    reopened.deleteSlackPublicContextRoot('T1', 'C1', '100.1');
    assert.equal(reopened.seedSlackPublicContext([input]), 1);
  } finally { db.close(); }
});

const reply = { workspaceId: 'workspace', channelId: 'Cchannel', rootTs: '100.1', messageTs: '101.1',
  role: 'human' as const, text: 'Withdrawn' };

function reinsert(db: ReturnType<typeof openStateDb>, updatedAt: number) {
  db.run(
    `INSERT INTO config_slack_public_context (workspace_id, channel_id, root_ts, message_ts, role, text, updated_at)
     VALUES (?, ?, ?, ?, 'human', ?, ?)`,
    reply.workspaceId, reply.channelId, reply.rootTs, reply.messageTs, reply.text, updatedAt,
  );
}

const key = [reply.workspaceId, reply.channelId, reply.rootTs, reply.messageTs] as const;

for (const legacy of [false, true]) test(`reinstall removes a replay after an ${legacy ? 'inline' : 'ordinary'} deletion`, t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const open = () => new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  const original = open();
  const kept = original.putSlackPublicContext({ ...reply, messageTs: reply.rootTs });
  const removed = original.putSlackPublicContext(reply);
  if (legacy) {
    db.exec('ALTER TABLE config_slack_public_context ADD COLUMN deleted INTEGER');
    db.run("UPDATE config_slack_public_context SET text = '', deleted = 1 WHERE message_ts = ?", reply.messageTs);
  } else {
    assert.ok(!db.all('PRAGMA table_info(config_slack_public_context)').some(row => row.name === 'deleted'));
    assert.ok(original.deleteSlackPublicContextMessage(...key));
  }
  for (let i = 0; i < 2; i++) {
    const store = open();
    store.putSlackPublicContext(reply);
    assert.equal(store.seedSlackPublicContext([reply]), 0);
    assert.deepEqual(store.listSlackPublicContext(reply.workspaceId, reply.channelId, reply.rootTs), [kept]);
    assert.deepEqual(db.all('SELECT updated_at FROM config_slack_public_context_deletions').map(r => r.updated_at), [removed.updatedAt]);
    assert.equal(db.all('SELECT * FROM config_slack_public_context').length, 1);
    // A writer from before the fence can reinsert the original between installs.
    if (!i) reinsert(db, removed.updatedAt);
  }
});

for (const legacy of [false, true]) test(`a deletion before the parent was known survives an older writer (${legacy ? 'inline' : 'separate'})`, t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const open = () => new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  const original = open();
  const kept = original.putSlackPublicContext({ ...reply, messageTs: reply.rootTs });
  const other = original.putSlackPublicContext({ ...reply, channelId: 'Cother' });
  if (legacy) {
    db.run(`INSERT INTO config_slack_public_context
      (workspace_id, channel_id, root_ts, message_ts, role, text, updated_at, public_reply)
      VALUES (?, ?, '', ?, 'human', '', ?, 'withdrawn')`,
      reply.workspaceId, reply.channelId, reply.messageTs, kept.updatedAt);
  } else {
    original.deleteSlackPublicContextMessage(reply.workspaceId, reply.channelId, reply.messageTs, reply.messageTs);
    assert.ok(db.get("SELECT 1 FROM config_slack_public_context_deletions WHERE root_ts = ''"));
  }
  reinsert(db, kept.updatedAt);
  assert.equal(original.putSlackPublicContext(reply).text, '');
  assert.deepEqual(original.listSlackPublicContext(reply.workspaceId, reply.channelId, reply.rootTs), [kept]);
  reinsert(db, kept.updatedAt);
  const reopened = open();
  assert.deepEqual(reopened.listSlackPublicContext(reply.workspaceId, reply.channelId, reply.rootTs), [kept]);
  assert.equal(reopened.seedSlackPublicContext([reply]), 0);
  assert.equal(reopened.putSlackPublicContext(reply).text, '');
  assert.deepEqual(reopened.listSlackPublicContext(reply.workspaceId, 'Cother', reply.rootTs), [other]);
  assert.equal(db.get('SELECT * FROM config_slack_public_context WHERE channel_id = ? AND message_ts = ? AND root_ts <> ?', reply.channelId, reply.messageTs, ''), undefined);
});

test('an Agent delivery cannot restore its own deleted message', t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const store = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  const { id } = store.createAgent({ id: 'agent_example', name: 'Example', enabled: true, instructions: 'Answer.',
    skills: [], mcpServers: [], apiConnections: [], repositories: [] });
  const answer = { ...reply, role: 'agent' as const, agentId: id };
  store.putSlackPublicContext(answer);
  assert.ok(store.deleteSlackPublicContextMessage(...key));
  store.putSlackPublicContext(answer);
  assert.deepEqual(store.listSlackPublicContext(reply.workspaceId, reply.channelId, reply.rootTs), []);
});

test('a second delete removes a replay even when its fence already exists', t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const store = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  const saved = store.putSlackPublicContext(reply);
  assert.ok(store.deleteSlackPublicContextMessage(...key));
  reinsert(db, saved.updatedAt);
  assert.ok(store.deleteSlackPublicContextMessage(...key));
  assert.deepEqual(db.all('SELECT * FROM config_slack_public_context'), []);
  assert.equal(db.all('SELECT * FROM config_slack_public_context_deletions').length, 1);
});

test('removing one root keeps the other thread fenced in the same channel', t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const store = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  const other = { ...reply, rootTs: '100.2', messageTs: '101.2' };
  for (const entry of [reply, other]) {
    store.putSlackPublicContext(entry);
    assert.ok(store.deleteSlackPublicContextMessage(entry.workspaceId, entry.channelId, entry.rootTs, entry.messageTs));
  }
  store.deleteSlackPublicContextRoot(reply.workspaceId, reply.channelId, reply.rootTs);
  assert.equal(store.seedSlackPublicContext([other]), 0);
  assert.equal(store.seedSlackPublicContext([reply]), 1);
});

test('a deletion expires with its thread, including when no visible messages remain', t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const store = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  for (const rootTs of [reply.rootTs, '100.2', '100.3']) {
    store.putSlackPublicContext({ ...reply, rootTs });
    assert.ok(store.deleteSlackPublicContextMessage(reply.workspaceId, reply.channelId, rootTs, reply.messageTs));
  }
  const day = 86_400_000;
  t.mock.timers.tick(20 * day);
  store.putSlackPublicContext({ ...reply, messageTs: '102.1' });
  const later = { ...reply, rootTs: '100.3', messageTs: '103.1' };
  store.putSlackPublicContext(later);
  assert.ok(store.deleteSlackPublicContextMessage(later.workspaceId, later.channelId, later.rootTs, later.messageTs));
  const sweep = () => {
    store.listSlackPublicContext(reply.workspaceId, reply.channelId, reply.rootTs);
    return db.all('SELECT root_ts FROM config_slack_public_context_deletions ORDER BY root_ts').map(row => row.root_ts);
  };
  t.mock.timers.tick(11 * day);
  assert.deepEqual(sweep(), [reply.rootTs, '100.3', '100.3']);
  assert.equal(store.seedSlackPublicContext([reply]), 0);
  t.mock.timers.tick(20 * day);
  assert.deepEqual(sweep(), []);
  assert.deepEqual(db.all('SELECT * FROM config_slack_public_context'), []);
});

test('deletions keep the root and newest keys within the thread limit', t => {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const store = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
  for (let i = 100; i <= 300; i++) {
    const messageTs = i + '.1';
    store.putSlackPublicContext({ ...reply, messageTs });
    assert.ok(store.deleteSlackPublicContextMessage(reply.workspaceId, reply.channelId, reply.rootTs, messageTs));
  }
  const keys = db.all('SELECT message_ts FROM config_slack_public_context_deletions').map(row => row.message_ts);
  assert.equal(keys.length, 200);
  assert.ok(keys.includes(reply.rootTs));
  assert.ok(keys.includes('300.1'));
  assert.ok(!keys.includes('101.1'));
});
