import assert from 'node:assert/strict';
import { test } from 'node:test';

import { UnknownAgentError } from '../src/config/errors.ts';
import type { CustomAgentConfig } from '../src/config/types.ts';
import type { WorkspaceManagementToolResult } from '../src/management/tool-adapter.ts';
import type {
  ManagementActorContext,
  ManagementApplyResult,
  ManagementOperation,
} from '../src/management/types.ts';
import { AgentPresenceReconciler, type AgentAppPresenceHooks } from '../src/slack/agent-presence/reconciler.ts';
import { SlackTransportError, type SlackTransport, type SlackUserGroup } from '../src/slack/transport/types.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';
import { confirmThroughService, serviceResult } from './helpers/management-service-result.ts';
import { CONFIRMATION_LIFETIME_MS } from '../src/management/mcp-v5/changes.ts';

type Fixture = Awaited<ReturnType<typeof createManagementAdapterFixture>>;

class UserGroupDirectory implements SlackTransport {
  readonly mode = 'direct';
  groups: SlackUserGroup[] = [];

  async lookupUserGroup(id: string) {
    const group = this.groups.find((candidate) => candidate.id === id);
    return group ? { ...group } : undefined;
  }
  async listUserGroups() { return this.groups.map((group) => ({ ...group })); }
  async createUserGroup(input: { name: string; handle: string; description?: string }) {
    const group: SlackUserGroup = { id: `S${this.groups.length + 1}`, ...input, disabled: false };
    this.groups.push(group);
    return { ...group };
  }
  async updateUserGroup(id: string, patch: { name?: string; handle?: string; description?: string }) {
    // As Slack was seen to answer: a disabled group is not found for an update, and keeps what it had.
    if (this.group(id).disabled) throw new SlackTransportError('usergroups.update', 'no_such_subteam');
    return { ...Object.assign(this.group(id), patch) };
  }
  async disableUserGroup(id: string) { return { ...Object.assign(this.group(id), { disabled: true }) }; }
  async enableUserGroup(id: string) { return { ...Object.assign(this.group(id), { disabled: false }) }; }
  async lookupMember(): Promise<never> { throw new Error('unused'); }
  async lookupChannel(): Promise<never> { throw new Error('unused'); }
  async listChannels(): Promise<never> { throw new Error('unused'); }
  async listMemberChannels(): Promise<never> { throw new Error('unused'); }
  async channelHasMember(): Promise<never> { throw new Error('unused'); }
  async openDirectConversation(): Promise<never> { throw new Error('unused'); }
  async joinPublicChannel(): Promise<never> { throw new Error('unused'); }
  async publishAppHome(): Promise<never> { throw new Error('unused'); }
  async postMessage(): Promise<never> { throw new Error('unused'); }

  private group(id: string): SlackUserGroup {
    const group = this.groups.find((candidate) => candidate.id === id);
    if (!group) throw new Error(`Unknown user group ${id}`);
    return group;
  }
}

async function withPublishingWorkspace(
  suffix: string,
  run: (f: Fixture, slack: UserGroupDirectory, presence: AgentPresenceReconciler) => Promise<void>,
  agentApps?: (f: Fixture) => AgentAppPresenceHooks,
): Promise<void> {
  const slack = new UserGroupDirectory();
  let presence: AgentPresenceReconciler | undefined;
  const reconciler = () => presence!;
  const f = await createManagementAdapterFixture(suffix, {
    publishAgentPresence: async ({ agentId }) => ({ agent: await reconciler().retry(agentId) }),
    reconcileAgentUpdate: async ({ agent, patch }) => {
      const presentationChanged = patch.name !== undefined ||
        patch.description !== undefined || patch.slackPresence !== undefined;
      return presentationChanged && agent.slackPresence?.desiredState === 'active'
        ? reconciler().retry(agent.id)
        : agent;
    },
    archiveAgent: async ({ agentId, expectedCredentialIncarnation }) => reconciler().archive(
      agentId, 'system',
      expectedCredentialIncarnation ? { expectedCredentialIncarnation } : {},
    ),
  });
  presence = new AgentPresenceReconciler({
    config: f.config,
    transport: slack,
    announce: null,
    ...(agentApps ? { agentApps: agentApps(f) } : {}),
  });
  try {
    await run(f, slack, presence);
  } finally {
    f.close();
  }
}

function ownerContext(f: Fixture): ManagementActorContext {
  return {
    userId: f.owner.user.id,
    membershipId: f.owner.membership.id,
    organizationId: f.owner.membership.organizationId,
    origin: { kind: 'mcp', clientId: 'lifecycle-test' },
  };
}

/** The Owner's undo over MCP, as 5.0's undo_change makes it. */
function undo(f: Fixture, args: { operationId: string; idempotencyKey: string }): Promise<WorkspaceManagementToolResult> {
  return serviceResult(() => f.service.undoWorkspaceChange({ context: ownerContext(f), ...args, confirmationLifetimeMs: CONFIRMATION_LIFETIME_MS }));
}

async function succeed(response: Promise<WorkspaceManagementToolResult>): Promise<ManagementApplyResult> {
  const settled = await response;
  assert.equal(settled.ok, true, JSON.stringify(settled));
  return (settled as { result: ManagementApplyResult }).result;
}

async function apply(f: Fixture, idempotencyKey: string, operations: ManagementOperation[]): Promise<ManagementApplyResult> {
  return await f.service.applyWorkspaceChanges({
    context: ownerContext(f), idempotencyKey, operations, confirmationLifetimeMs: CONFIRMATION_LIFETIME_MS,
  }) as ManagementApplyResult;
}

function dispositions(result: ManagementApplyResult) {
  return result.outcomes.map(({ disposition, code }) => [disposition, code ?? null]);
}

async function createPublishedAgent(f: Fixture, slack: UserGroupDirectory): Promise<CustomAgentConfig> {
  const created = await apply(f, 'create-scout', [{
    itemId: 'create',
    kind: 'create_agent',
    agent: {
      id: 'agent_scout',
      name: 'Scout',
      description: 'Finds leads.',
      instructions: 'Find leads.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    },
  }]);
  assert.equal(created.status, 'completed', JSON.stringify(created));
  const agent = await f.config.getAgent('agent_scout');
  assert.equal(agent.slackPresence?.health, 'healthy');
  assert.equal(agent.slackPresence?.userGroupId, 'S1', 'creation published the handle at once');
  assert.deepEqual(slack.groups.map(({ handle, disabled }) => [handle, disabled]), [['scout', false]]);
  return agent;
}

async function changeDescription(f: Fixture, key: string, description: string) {
  const agent = await f.config.getAgent('agent_scout');
  const changed = await apply(f, key, [{
    itemId: 'describe',
    kind: 'update_agent',
    agentId: agent.id,
    expectedRevision: agent.revision,
    patch: { description },
  }]);
  assert.equal(changed.status, 'completed', JSON.stringify(changed));
  assert.equal(changed.outcomes[0]?.undoAvailable, true);
  return { changed, revisionBefore: agent.revision };
}

test('undo of a description change on a published Agent puts it back after presence sync moved the revision', () =>
  withPublishingWorkspace('undo-description-sync', async (f, slack) => {
    await createPublishedAgent(f, slack);
    const { changed, revisionBefore } = await changeDescription(f, 'describe', 'Finds and qualifies leads.');
    const edited = await f.config.getAgent('agent_scout');
    assert.ok(edited.revision > revisionBefore + 1, 'syncing the user group wrote revisions after the edit');
    assert.equal(slack.groups[0]?.description, 'Finds and qualifies leads.');

    const undone = await succeed(undo(f, {
      operationId: changed.operationId,
      idempotencyKey: 'undo-describe',
    }));
    assert.equal(undone.status, 'completed', JSON.stringify(undone.outcomes));
    const restored = await f.config.getAgent('agent_scout');
    assert.equal(restored.description, 'Finds leads.');
    assert.equal(restored.slackPresence?.userGroupId, 'S1', 'the undo keeps the published handle');
    assert.equal(restored.slackPresence?.health, 'healthy');
    assert.equal(slack.groups[0]?.description, 'Finds leads.', 'Slack shows the restored description');
  }));

test('a later presence sync does not block undo, but someone else\'s edit does', () =>
  withPublishingWorkspace('undo-description-later', async (f, slack, presence) => {
    await createPublishedAgent(f, slack);
    const first = await changeDescription(f, 'describe-first', 'Finds and qualifies leads.');
    const afterEdit = (await f.config.getAgent('agent_scout')).revision;
    assert.ok((await presence.retry('agent_scout')).revision > afterEdit, 'a later sync wrote more revisions');
    const undone = await succeed(undo(f, {
      operationId: first.changed.operationId,
      idempotencyKey: 'undo-first',
    }));
    assert.equal(undone.status, 'completed', JSON.stringify(undone.outcomes));
    assert.equal((await f.config.getAgent('agent_scout')).description, 'Finds leads.');

    const second = await changeDescription(f, 'describe-second', 'Qualifies leads only.');
    const current = await f.config.getAgent('agent_scout');
    await f.config.updateAgent(current.id, { instructions: 'Qualify leads.' }, current.revision, 'system');
    const refused = await undo(f, {
      operationId: second.changed.operationId,
      idempotencyKey: 'undo-second',
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal((refused as { error: { code: string } }).error.code, 'proposal_stale');
    const kept = await f.config.getAgent('agent_scout');
    assert.equal(kept.description, 'Qualifies leads only.', 'the undo changed nothing');
    assert.equal(kept.instructions, 'Qualify leads.', 'the other person\'s edit stays');
  }));

test('an Agent published from MCP can be archived and then deleted, and its handle stays off in Slack', () =>
  withPublishingWorkspace('delete-published', async (f, slack) => {
    const published = await createPublishedAgent(f, slack);

    const early = await apply(f, 'delete-live', [{
      itemId: 'delete',
      kind: 'delete_agent',
      agentId: published.id,
      expectedRevision: published.revision,
    }]);
    assert.deepEqual(dispositions(early), [['failed', 'invalid_request']],
      'a live handle is refused before anything is deleted');
    assert.equal((await f.config.getAgent(published.id)).lifecycle, 'active');

    const archived = await apply(f, 'archive', [{
      itemId: 'archive',
      kind: 'archive_agent',
      agentId: published.id,
      expectedRevision: published.revision,
    }]);
    assert.equal(archived.status, 'completed', JSON.stringify(archived.outcomes));
    const before = await f.config.getAgent(published.id);
    assert.equal(before.lifecycle, 'archived');
    assert.equal(before.slackPresence?.userGroupId, 'S1', 'an archived Agent keeps its group for restore');
    assert.equal(slack.groups[0]?.disabled, true);

    const held = await apply(f, 'delete-archived', [{
      itemId: 'delete',
      kind: 'delete_agent',
      agentId: before.id,
      expectedRevision: before.revision,
    }]);
    assert.equal(held.status, 'confirmation_required', JSON.stringify(held.outcomes));
    const confirmed = await succeed(confirmThroughService(f.service, ownerContext(f), held.outcomes[0]!.proposalId!));
    assert.equal(confirmed.status, 'completed', JSON.stringify(confirmed.outcomes));
    await assert.rejects(f.config.getAgent(before.id), UnknownAgentError);
    assert.deepEqual(slack.groups.map(({ id, disabled }) => [id, disabled]), [['S1', true]],
      'the deleted Agent leaves no live handle in Slack');
    assert.equal(confirmed.links, undefined, 'no link points at the deleted Agent');
    assert.equal(confirmed.outcomes[0]?.links, undefined);
  }));

test('an Agent with its own Slack app is not deleted until archive retires the app', () =>
  withPublishingWorkspace('delete-agent-app', async (f) => {
    const created = await f.config.createAgent({
      id: 'agent_desk',
      name: 'Desk',
      instructions: 'Answer.',
      enabled: true,
      lifecycle: 'active',
      creatorMembershipId: f.owner.membership.id,
      editPolicy: 'creator_and_admins',
      configurationGeneration: 1,
      slackPresence: {
        requestedHandle: 'desk', normalizedHandle: 'desk', desiredState: 'active', health: 'healthy',
        avatar: { kind: 'generated', revision: 1, seed: 'desk' },
      },
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const app = await f.config.updateAgent(created.id, {
      slackPresence: {
        kind: 'agent_app', requestedHandle: 'desk', normalizedHandle: 'desk', desiredState: 'active', health: 'healthy',
        avatar: created.slackPresence!.avatar,
        app: {
          state: 'active', at: 1, app: { appId: 'A_DESK', clientId: '1.2' }, icon: 'agent_avatar',
          botUserId: 'U_DESK', installedAt: 1, installedBy: f.owner.binding.slackUserId,
        },
      },
    }, created.revision, 'system');

    const refused = await apply(f, 'delete-app', [{
      itemId: 'delete',
      kind: 'delete_agent',
      agentId: app.id,
      expectedRevision: app.revision,
    }]);
    assert.deepEqual(dispositions(refused), [['failed', 'invalid_request']]);
    assert.equal((await f.config.getAgent(app.id)).slackPresence?.kind, 'agent_app', 'the app Agent is kept');

    const archived = await apply(f, 'archive-app', [{
      itemId: 'archive',
      kind: 'archive_agent',
      agentId: app.id,
      expectedRevision: app.revision,
    }]);
    assert.equal(archived.status, 'completed', JSON.stringify(archived.outcomes));
    const retired = await f.config.getAgent(app.id);
    assert.equal(retired.lifecycle, 'archived');
    assert.equal(retired.slackPresence?.kind, undefined, 'archive retired the Agent\'s own app');

    const held = await apply(f, 'delete-retired', [{
      itemId: 'delete',
      kind: 'delete_agent',
      agentId: retired.id,
      expectedRevision: retired.revision,
    }]);
    assert.equal(held.status, 'confirmation_required', JSON.stringify(held.outcomes));
    const confirmed = await succeed(confirmThroughService(f.service, ownerContext(f), held.outcomes[0]!.proposalId!));
    assert.equal(confirmed.status, 'completed', JSON.stringify(confirmed.outcomes));
    await assert.rejects(f.config.getAgent(retired.id), UnknownAgentError);
  }, (f) => ({
    // The live hook uninstalls the app from Slack; the Agent keeps no app afterwards.
    retire: async (agent) => f.config.updateAgent(agent.id, {
      slackPresence: {
        requestedHandle: agent.slackPresence!.requestedHandle,
        normalizedHandle: agent.slackPresence!.normalizedHandle,
        desiredState: 'active',
        health: 'healthy',
        avatar: agent.slackPresence!.avatar,
      },
    }, agent.revision, 'system'),
    bringBotIn: async () => undefined,
    ownAppMode: async () => false,
    follow: async () => undefined,
  })));

test('an archive that never turned the user group off leaves the Agent undeletable', async () => {
  const f = await createManagementAdapterFixture('delete-group-still-on');
  try {
    const agent = await f.config.createAgent({
      id: 'agent_relay',
      name: 'Relay',
      instructions: 'Relay updates.',
      enabled: true,
      lifecycle: 'active',
      creatorMembershipId: f.owner.membership.id,
      editPolicy: 'creator_and_admins',
      configurationGeneration: 1,
      slackPresence: {
        requestedHandle: 'relay', normalizedHandle: 'relay', desiredState: 'active', health: 'healthy',
        avatar: { kind: 'generated', revision: 1, seed: 'relay' }, userGroupId: 'S_RELAY',
      },
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const archived = await apply(f, 'archive-without-slack', [{
      itemId: 'archive',
      kind: 'archive_agent',
      agentId: agent.id,
      expectedRevision: agent.revision,
    }]);
    assert.equal(archived.status, 'completed', JSON.stringify(archived.outcomes));
    const before = await f.config.getAgent(agent.id);
    assert.equal(before.lifecycle, 'archived');
    assert.equal(before.slackPresence?.desiredState, 'active', 'no presence port turned the group off');

    const refused = await apply(f, 'delete-group-on', [{
      itemId: 'delete',
      kind: 'delete_agent',
      agentId: before.id,
      expectedRevision: before.revision,
    }]);
    assert.deepEqual(dispositions(refused), [['failed', 'invalid_request']]);
    assert.equal((await f.config.getAgent(agent.id)).slackPresence?.userGroupId, 'S_RELAY');
  } finally {
    f.close();
  }
});
