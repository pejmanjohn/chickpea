import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saveConnectorCredential } from '../src/config/connector-secrets.ts';
import { WorkspaceManagementService } from '../src/management/service.ts';
import { SqliteMemoryStateStore } from '../src/memory/store.ts';
import { counted } from './helpers/counted.ts';
import { encryptedSettingsStore } from './helpers/connection-secrets.ts';
import {
  apply, channelRoutine, createAgent, disposition, grant, mcp, NOW, slackFacts, withFixture,
} from './helpers/management-authority-fixture.ts';

test('ordinary management writes use the original store calls', () =>
  withFixture('ordinary-writes', async (f) => {
    const agent = await createAgent(f, f.owner, 'agent_orders', { model: 'anthropic/claude-sonnet-4-6' });
    const channel = 'C_ORDERS';
    await grant(f, agent.id, channel);
    const memory = new SqliteMemoryStateStore(':memory:');
    const calls: string[] = [];
    const service = new WorkspaceManagementService({
      identity: counted(f.identity, calls, 'identity'),
      config: counted(f.config, calls, 'config'),
      management: counted(f.management, calls, 'management'),
      routines: counted(f.routines, calls, 'routines'),
      memory: counted(memory, calls, 'memory'),
      routineSchedulingAvailable: true,
      now: () => NOW,
      slackFacts: slackFacts({ [channel]: { name: 'orders', private: false, member: true, archived: false } },
        { [f.owner.user.slackUserId]: [channel] }),
    });
    const write = async (op: Parameters<typeof apply>[3][number], expected: string[]) => {
      const result = await apply({ ...f, service }, mcp(f.owner), op.itemId, [op]);
      assert.equal(disposition(result), 'applied', JSON.stringify(result.outcomes));
      assert.deepEqual(calls.splice(0), [...start, ...expected, ...finish], op.kind);
    };
    const start = [
      'identity.getMembership', 'identity.getMembershipAccessOverlay', 'management.cleanupRetention',
      'management.reserveRequest', 'management.markRequestApplying',
    ];
    const finish = [
      'management.saveRequestProgress', 'config.listUserAgents', 'config.listChannels',
      'config.listAgentChannelGrants', 'management.completeRequest',
    ];
    try {
      await write({ itemId: 'instructions', kind: 'update_agent', agentId: agent.id,
        expectedRevision: agent.revision, patch: { instructions: 'Check incoming orders.' } }, [
        'config.getAgent', 'config.getAgent', 'identity.getOrganization',
        'config.listConnectionAccounts', 'config.listAgentConnectionBindings', 'config.getAgent',
        'identity.getOrganization', 'config.listConnectionAccounts', 'config.listAgentConnectionBindings',
        'management.saveRequestProgress', 'config.getAgent', 'identity.getOrganization',
        'config.listConnectionAccounts', 'config.listAgentConnectionBindings', 'config.getAgent',
        'config.getAgent', 'identity.getOrganization', 'config.listConnectionAccounts',
        'config.listAgentConnectionBindings', 'identity.getOrganization', 'config.getAgent',
        'config.updateAgent', 'management.putUndo',
      ]);
      await write({ itemId: 'memory', kind: 'update_agent_memory', agentId: agent.id,
        expectedRevision: 0, body: 'Check the order book.' }, [
        'config.getAgent', 'config.getAgent', 'memory.getAgentMemory',
        'config.getAgent', 'config.getAgent', 'memory.getAgentMemory',
        'management.saveRequestProgress', 'config.getAgent', 'memory.getAgentMemory',
        'config.getAgent', 'config.getAgent', 'memory.getAgentMemory',
        'memory.putAgentMemory', 'management.putUndo',
      ]);
      await write(channelRoutine(f, agent.id, channel), [
        'identity.getOrganization', 'config.getChannel', 'config.getAgent',
        'config.listAgentChannelGrants', 'config.getAgent', 'config.getChannel',
        'config.listAgentChannelGrants', 'management.saveRequestProgress', 'config.getAgent',
        'identity.getOrganization', 'config.getChannel', 'config.getAgent',
        'config.listAgentChannelGrants', 'routines.getRoutine', 'config.listConnectionAccounts',
        'config.listAgentConnectionBindings', 'config.getAgent', 'identity.getOrganization',
        'identity.getMembership', 'identity.getMembershipAccessOverlay', 'identity.getUser',
        'identity.resolveSlackIdentity', 'config.listAgentChannelGrants', 'config.getAgentScheduleReference',
        'routines.save', 'identity.getOrganization', 'identity.getMembership',
        'identity.getMembershipAccessOverlay', 'identity.getUser', 'identity.resolveSlackIdentity',
        'config.listAgentChannelGrants', 'config.getAgentScheduleReference', 'config.listConnectionAccounts',
        'config.listAgentConnectionBindings', 'config.putAgentScheduleReference',
      ]);
      const [routine] = await f.routines.listRoutines(f.workspaceId, channel);
      await write({ itemId: 'run', kind: 'run_routine', workspaceId: f.workspaceId,
        channelId: channel, routineId: routine!.id }, [
        'identity.getOrganization', 'routines.getRoutine', 'config.getChannel',
        'config.getAgentScheduleReference', 'config.getAgent', 'management.saveRequestProgress',
        'identity.getOrganization', 'routines.getRoutine', 'config.getChannel',
        'config.getAgentScheduleReference', 'config.getAgent', 'routines.getRoutine',
        'config.getAgentScheduleReference', 'config.getAgent', 'config.listAgentChannelGrants',
        'identity.getOrganization', 'identity.getMembership', 'identity.getMembershipAccessOverlay',
        'identity.getUser', 'identity.resolveSlackIdentity', 'config.listConnectionAccounts',
        'config.listAgentConnectionBindings', 'config.getWorkspaceInstallation', 'config.getWorkspaceModelDefault',
        // Workspace routing still checks which provider connection to use.
        'config.getModelConnection', 'routines.createOccurrence',
      ]);
    } finally {
      memory.close();
    }
  }));

test('a connector key uses the original settings write', async t => {
  const settings = encryptedSettingsStore();
  t.after(() => settings.close());
  const calls: string[] = [];
  await saveConnectorCredential({ agentId: 'agent_orders', connectionId: 'orders',
    credentialRef: 'connection_' + 'a'.repeat(32), credentialBinding: 'test:orders' },
  'fixture', undefined, counted(settings, calls, 'settings'));
  assert.deepEqual(calls, ['settings.setSetting']);
});
