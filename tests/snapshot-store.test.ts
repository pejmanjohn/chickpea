import { THREAD_TTL_MS } from '../src/slack/claim-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';

import type { EffectiveSlackConfig } from '../src/config/effective-config.ts';
import {
  getOrReplaceSnapshotForRoute,
  snapshotFromEffectiveConfig,
  SqliteAgentSnapshotStore,
} from '../src/config/snapshot-store.ts';
import type { AgentModelAttribution, AgentSnapshotV2 } from '../src/config/types.ts';

function config(model: string, modelAttribution: AgentModelAttribution): EffectiveSlackConfig {
  return {
    workspaceId: 'T_SNAPSHOT',
    channelId: 'D_SNAPSHOT',
    agentId: 'agent_support',
    agent: {
      id: 'agent_support',
      kind: 'user',
      revision: 3,
      configurationGeneration: 3,
      name: 'Support',
      instructions: 'Help.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    },
    model,
    provider: modelAttribution.providerId,
    modelAttribution,
    instructions: 'Help.',
  };
}

test('a Workspace-default change replaces the next route snapshot but keeps same-revision retries', async () => {
  const store = new SqliteAgentSnapshotStore(':memory:');
  try {
    const firstAttribution: AgentModelAttribution = {
      source: 'workspace_default',
      providerId: 'openai',
      workspaceDefaultRevision: 4,
    };
    const first = await getOrReplaceSnapshotForRoute(
      store,
      'T_SNAPSHOT:D_SNAPSHOT:dm',
      { agentId: 'agent_support', agentGeneration: 3, modelAttribution: firstAttribution },
      () => config('openai/gpt-5.6', firstAttribution),
      () => 100,
    );
    const retry = await getOrReplaceSnapshotForRoute(
      store,
      'T_SNAPSHOT:D_SNAPSHOT:dm',
      { agentId: 'agent_support', agentGeneration: 3, modelAttribution: firstAttribution },
      () => { throw new Error('same admitted policy must reuse its snapshot'); },
      () => 101,
    );
    assert.equal(retry.snapshotHash, first.snapshotHash);

    const changedAttribution: AgentModelAttribution = {
      source: 'workspace_default',
      providerId: 'anthropic',
      workspaceDefaultRevision: 5,
    };
    const changed = await getOrReplaceSnapshotForRoute(
      store,
      'T_SNAPSHOT:D_SNAPSHOT:dm',
      { agentId: 'agent_support', agentGeneration: 3, modelAttribution: changedAttribution },
      () => config('anthropic/claude-sonnet-4-6', changedAttribution),
      () => 102,
    );
    assert.equal(changed.schemaVersion, 3);
    assert.equal(changed.model, 'anthropic/claude-sonnet-4-6');
    assert.equal(changed.modelAttribution?.workspaceDefaultRevision, 5);
    assert.notEqual(changed.snapshotHash, first.snapshotHash);
  } finally {
    store.close();
  }
});

test('a pinned Agent snapshot does not rotate with unrelated Workspace-default changes', async () => {
  const store = new SqliteAgentSnapshotStore(':memory:');
  try {
    const pinned: AgentModelAttribution = { source: 'pinned', providerId: 'anthropic' };
    const first = await getOrReplaceSnapshotForRoute(
      store,
      'T_SNAPSHOT:D_SNAPSHOT:pinned',
      { agentId: 'agent_support', agentGeneration: 3, modelAttribution: pinned },
      () => config('anthropic/claude-sonnet-4-6', pinned),
    );
    const afterDefaultChange = await getOrReplaceSnapshotForRoute(
      store,
      'T_SNAPSHOT:D_SNAPSHOT:pinned',
      { agentId: 'agent_support', agentGeneration: 3, modelAttribution: pinned },
      () => { throw new Error('pinned policy did not change'); },
    );
    assert.equal(afterDefaultChange.snapshotHash, first.snapshotHash);
  } finally {
    store.close();
  }
});

test('V2 snapshots remain readable and upgrade when model attribution is next resolved', async () => {
  const store = new SqliteAgentSnapshotStore(':memory:');
  try {
    const pinned: AgentModelAttribution = { source: 'pinned', providerId: 'openai' };
    const current = snapshotFromEffectiveConfig(config('openai/gpt-5.6', pinned), 100);
    const { modelAttribution: _attribution, ...legacyFields } = current;
    const legacy = { ...legacyFields, schemaVersion: 2 as const } as AgentSnapshotV2;
    await store.putIfAbsent('T_SNAPSHOT:D_SNAPSHOT:legacy', legacy);
    assert.equal((await store.get('T_SNAPSHOT:D_SNAPSHOT:legacy'))?.schemaVersion, 2);

    const upgraded = await getOrReplaceSnapshotForRoute(
      store,
      'T_SNAPSHOT:D_SNAPSHOT:legacy',
      { agentId: 'agent_support', agentGeneration: 3, modelAttribution: pinned },
      () => config('openai/gpt-5.6', pinned),
      () => 101,
    );
    assert.equal(upgraded.schemaVersion, 3);
    assert.deepEqual(upgraded.modelAttribution, pinned);
  } finally {
    store.close();
  }
});

test('a thread snapshot freezes the effort with its model', async () => {
  const store = new SqliteAgentSnapshotStore(':memory:');
  try {
    const attribution: AgentModelAttribution = { source: 'workspace_default', providerId: 'openai', workspaceDefaultRevision: 6 };
    const standard = snapshotFromEffectiveConfig(config('openai/gpt-5.5', attribution), 100);
    const high = await getOrReplaceSnapshotForRoute(
      store,
      'T_SNAPSHOT:D_SNAPSHOT:effort',
      { agentId: 'agent_support', agentGeneration: 3, modelAttribution: attribution },
      () => ({ ...config('openai/gpt-5.5', attribution), effort: 'high' }),
      () => 100,
    );
    assert.equal(high.effort, 'high');
    assert.equal(Object.hasOwn(standard, 'effort'), false);
    assert.notEqual(high.snapshotHash, standard.snapshotHash);
    // A persisted snapshot keeps serving its frozen effort.
    assert.equal((await store.get('T_SNAPSHOT:D_SNAPSHOT:effort'))?.effort, 'high');
  } finally {
    store.close();
  }
});

// Defect caught: a web conversation's thread held its Agent by a rule of its own, shorter or longer than a Slack DM's.
test('a thread holds the Agent it froze for the thread lifetime, in a Channel, a DM or a web conversation alike', async () => {
  let now = 200;
  const store = new SqliteAgentSnapshotStore(':memory:', () => now);
  try {
    const attribution: AgentModelAttribution = { source: 'workspace_default', providerId: 'openai', workspaceDefaultRevision: 4 };
    const keys = [
      'T_SNAPSHOT:C_SNAPSHOT:1.000100', 'T_SNAPSHOT:D_SNAPSHOT:1.000200',
      'T_SNAPSHOT:Dweb_abcdefghijklmnop:1.000300', 'T_SNAPSHOT:Dweb_qrstuvwxyz234567:1.000400',
    ];
    for (const threadKey of keys) await store.putIfAbsent(threadKey, snapshotFromEffectiveConfig(config('openai/gpt-5.6', attribution), 100));
    const held = async () => (await store.listLiveRootsByAgent('agent_support')).map(({ threadKey }) => threadKey).sort();
    assert.deepEqual(await held(), keys);
    now = 100 + THREAD_TTL_MS;
    assert.deepEqual(await held(), keys, 'on the last day of the thread lifetime');
    now += 1;
    assert.deepEqual(await held(), [], 'and none after it, a web conversation\'s with the rest');
  } finally {
    store.close();
  }
});
