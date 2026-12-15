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
    db.exec('ALTER TABLE config_slack_public_context DROP COLUMN deleted');
    assert.equal(db.all('PRAGMA table_info(config_slack_public_context)').some((row) => row.name === 'content_version_ts'), false);

    const upgraded = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
    assert.deepEqual(upgraded.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), [before]);
    assert.deepEqual(db.get('SELECT * FROM config_migrations WHERE id = ?', CONFIG_CHICKPEA_EXTENSION_MIGRATION), marker);
    assert.equal(db.all('PRAGMA table_info(config_slack_public_context)').find((row) => row.name === 'content_version_ts')?.notnull, 0);
    upgraded.putSlackPublicContext({ ...input, messageTs: '1002.000001', text: 'New accepted message.' });
    await reconcileSlackPublicContextMutation(upgraded, input.workspaceId, {
      type: 'message', subtype: 'message_changed', channel: input.channelId, ts: '1003.000001',
      message: { type: 'message', channel: input.channelId, thread_ts: input.rootTs,
        ts: input.messageTs, text: 'Corrected after upgrade.', edited: { ts: '1003.000001' } },
    });
    const edited = upgraded.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs);
    assert.equal(edited.length, 2);
    assert.equal(edited[0]?.text, 'Corrected after upgrade.');
    assert.equal(edited[0]?.contentVersionTs, '1003.000001');

    const reopened = new ConfigStoreLogic(db, agentRoutineDeletion, { agents: [] });
    assert.deepEqual(reopened.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), edited);
    const attached = new ConfigStoreLogic({ ...attachStateDb(db),
      exec: () => { assert.fail('attach must not execute schema DDL'); },
    }, agentRoutineDeletion, { agents: [] });
    assert.deepEqual(attached.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), edited);
    attached.deleteSlackPublicContextMessage(input.workspaceId, input.channelId, input.rootTs, input.messageTs);
    attached.putSlackPublicContext(input);
    assert.deepEqual(attached.listSlackPublicContext(input.workspaceId, input.channelId, input.rootTs), edited.slice(1));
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
    assert.deepEqual(db.all('SELECT * FROM config_slack_public_context').map((row) => ({ ...row })), [{
      workspace_id: 'T1', channel_id: 'C1', root_ts: '100.1', message_ts: '101.1',
      role: 'human', text: '', agent_id: null, content_version_ts: null, author_kind: null,
      author_id: null, author_name: null, files_json: null, images_json: null, file_refs_json: null,
      gap_before_ts: null, updated_at: original.updatedAt, deleted: 1,
    }]);
    reopened.putSlackPublicContext({ ...input, channelId: 'C2' });
    assert.equal(reopened.listSlackPublicContext('T1', 'C2', '100.1')[0]?.text, input.text);
    reopened.deleteSlackPublicContextRoot('T1', 'C1', '100.1');
    assert.equal(reopened.seedSlackPublicContext([input]), 1);
  } finally { db.close(); }
});
