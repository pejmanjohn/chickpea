import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import {
  CONNECTION_CATALOG_PRESETS,
  matchingConnectorCatalogPresets,
  type ConnectorCatalogPreset,
} from '../src/config/presets.ts';
import { selectAgentCreationConnectors } from '../src/management/agent-creation-welcome.ts';
import { formatManagementSetupReceipt } from '../src/management/receipts.ts';
import { AgentPresenceError } from '../src/slack/agent-presence/errors.ts';
import { CHICKPEA_AGENT_ID } from '../src/config/agent-id.ts';
import {
  managementActorOriginKey,
  managementApprovalScopeKey,
} from '../src/management/contracts.ts';
import { resolveSlackManagementActor } from '../src/management/slack-tools.ts';
import type {
  ManagementActorContext,
  ManagementAgentCreatedWelcome,
  ManagementOperation,
  ManagementReceiptOutboxRecord,
} from '../src/management/types.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { authoringProposalMetadata } from './helpers/agent-authoring.ts';
import {
  createManagementAdapterFixture,
  ownerMcpContext,
  ownerSlackDmContext,
  type ManagementAdapterFixture,
} from './helpers/management-adapter-fixture.ts';
import { withPersonApproval } from './helpers/slack-person-approval.ts';
import { slackTurnSignal } from './helpers/slack-turn-signal.ts';
import { asUserGroup } from './helpers/user-group-presence.ts';

test('catalog aliases resolve to one canonical connector', () => {
  assert.equal(matchingConnectorCatalogPresets('Drive')[0]?.id, 'google-drive');
  assert.equal(matchingConnectorCatalogPresets('Slides')[0]?.id, 'google-slides');
  assert.equal(matchingConnectorCatalogPresets('Google Mail')[0]?.id, 'gmail');

  const identities = CONNECTION_CATALOG_PRESETS.flatMap((preset) =>
    [preset.id, preset.name, ...(preset.aliases ?? [])].map((name) => ({
      name: name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
      id: preset.id,
    }))
  );
  for (const identity of identities) {
    assert.deepEqual(
      [...new Set(identities.filter(({ name }) => name === identity.name).map(({ id }) => id))],
      [identity.id],
      `catalog lookup ${identity.name} must identify one connector`,
    );
  }
});

test('explicit connector actions follow request order, deduplicate aliases, and cap at three', async () => {
  const plan = await selectAgentCreationConnectors({
    requestText: 'Create an Agent using Notion, Drive, Google Drive, Asana, and Linear.',
    explicitMentions: ['Linear', 'Google Drive', 'Notion', 'Asana', 'Drive'],
    agentCorpus: 'A general research assistant.',
  });
  assert.deepEqual(plan.candidates.map(({ presetId, source }) => [presetId, source]), [
    ['notion-managed', 'explicit'],
    ['google-drive', 'explicit'],
    ['asana', 'explicit'],
  ]);
  assert.deepEqual(plan.notices, [{
    kind: 'overflow',
    label: 'Linear',
    text: 'Linear can be connected later from View Agent.',
  }]);
});

test('invalid and unavailable connectors do not consume an action slot', async () => {
  const plan = await selectAgentCreationConnectors({
    requestText: 'Create an Agent for Notion, Imaginary CRM, Google Slides, and Asana.',
    explicitMentions: ['Notion', 'Imaginary CRM', 'Google Slides', 'Asana'],
    agentCorpus: 'Research only.',
    isEligible: ({ id }) => id !== 'notion-managed',
  });
  assert.deepEqual(plan.candidates.map(({ presetId }) => presetId), ['google-slides', 'asana']);
  assert.deepEqual(plan.notices.map(({ kind, label }) => [kind, label]), [
    ['unavailable', 'Notion'],
    ['unsupported', 'Imaginary CRM'],
  ]);
});

test('explicit connector aliases anchor to the canonical request text without pre-escaping labels', async () => {
  const alias = await selectAgentCreationConnectors({
    requestText: 'Create a deck Agent using Google Slides.',
    explicitMentions: ['Slides'],
    agentCorpus: '',
  });
  assert.deepEqual(alias.candidates.map(({ presetId }) => presetId), ['google-slides']);

  const unsupported = await selectAgentCreationConnectors({
    requestText: 'Create an Agent using <CRM & Ops>.',
    explicitMentions: ['<CRM & Ops>'],
    agentCorpus: '',
  });
  assert.equal(unsupported.notices[0]?.label, '<CRM & Ops>');
  assert.equal(unsupported.notices[0]?.text, '<CRM & Ops> isn’t available to connect yet.');
});

test('only affirmatively anchored connector mentions can become explicit actions', async () => {
  const plan = await selectAgentCreationConnectors({
    requestText: 'Create a research Agent without Notion. I previously used Slack. "Google Drive" is just an example. Use Linear.',
    explicitMentions: ['Notion', 'Slack', 'Google Drive', 'Linear', 'Invented by model'],
    agentCorpus: 'Research assistant.',
  });
  assert.deepEqual(plan.candidates, [{
    presetId: 'linear',
    label: 'Linear',
    source: 'explicit',
  }]);
  assert.deepEqual(plan.notices, []);
});

test('a requested connector named only earlier in the conversation is kept when the new Agent uses it', async () => {
  const plan = await selectAgentCreationConnectors({
    requestText: 'create me a support agent',
    explicitMentions: ['Zendesk', 'Linear'],
    agentCorpus: 'Support drafts replies to Zendesk tickets and files bugs in Linear.',
  });
  assert.deepEqual(plan.candidates.map(({ presetId, source }) => [presetId, source]), [
    ['zendesk', 'explicit'],
    ['linear', 'explicit'],
  ]);
  assert.deepEqual(plan.notices, []);

  const ordered = await selectAgentCreationConnectors({
    requestText: 'Create a support Agent that uses Linear.',
    explicitMentions: ['Zendesk', 'Linear'],
    agentCorpus: 'Support answers Zendesk tickets.',
  });
  assert.deepEqual(ordered.candidates.map(({ presetId }) => presetId), ['linear', 'zendesk']);

  const neither = await selectAgentCreationConnectors({
    requestText: 'create me a support agent',
    explicitMentions: ['Zendesk'],
    agentCorpus: 'Support drafts friendly customer replies.',
  });
  assert.deepEqual(neither.candidates, []);
  assert.deepEqual(neither.notices, []);

  const negated = await selectAgentCreationConnectors({
    requestText: 'create me a support agent',
    explicitMentions: ['Zendesk'],
    agentCorpus: 'Support drafts replies. Never touch Zendesk.',
  });
  assert.deepEqual(negated.candidates, []);

  const deduplicated = await selectAgentCreationConnectors({
    requestText: 'create me a support agent',
    explicitMentions: ['Zendesk'],
    agentCorpus: 'Support answers Zendesk tickets.',
  });
  assert.deepEqual(deduplicated.candidates.map(({ presetId, source }) => [presetId, source]), [
    ['zendesk', 'explicit'],
  ]);
});

test('one unique corpus match may follow explicit actions but ambiguous inference adds nothing', async () => {
  const unique = await selectAgentCreationConnectors({
    requestText: 'Create a Deck Agent with Notion.',
    explicitMentions: ['Notion'],
    agentCorpus: 'Deck creates polished presentations in Google Slides.',
  });
  assert.deepEqual(unique.candidates.map(({ presetId, source }) => [presetId, source]), [
    ['notion-managed', 'explicit'],
    ['google-slides', 'inferred'],
  ]);

  const ambiguous = await selectAgentCreationConnectors({
    requestText: 'Create a reporting Agent.',
    explicitMentions: [],
    agentCorpus: 'Build reports in Google Sheets and Google Slides.',
  });
  assert.deepEqual(ambiguous.candidates, []);

  const negated = await selectAgentCreationConnectors({
    requestText: 'Create a support Agent.',
    explicitMentions: [],
    agentCorpus: 'Answer from the FAQ. Never touch the calendar.',
  });
  assert.deepEqual(negated.candidates, []);
});

test('a connector is inferred from its name or alias in the Agent\'s prose, never from a bare preset id that is an ordinary word', async () => {
  // Hosted run 4: a cooking-tips Agent posting "every Monday" was offered "Connect Monday.com".
  const weekday = await selectAgentCreationConnectors({
    requestText: 'Create HR4 Tips with a weekly schedule.',
    explicitMentions: [],
    agentCorpus: 'HR4 Tips posts one cooking tip every Monday at 9:00 AM.',
  });
  assert.deepEqual(weekday.candidates, []);
  const named = await selectAgentCreationConnectors({
    requestText: 'Create a boards Agent.',
    explicitMentions: [],
    agentCorpus: 'Tracks boards in Monday.com every Monday.',
  });
  assert.deepEqual(named.candidates.map(({ presetId, source }) => [presetId, source]), [['monday', 'inferred']]);
});

test('ambiguous aliases produce a notice and no action', async () => {
  const catalog = [
    { id: 'alpha', name: 'Alpha', aliases: ['Shared'], description: '', category: 'docs', accent: '#000', managedToolkit: 'alpha', providerId: 'alpha' },
    { id: 'beta', name: 'Beta', aliases: ['Shared'], description: '', category: 'docs', accent: '#000', managedToolkit: 'beta', providerId: 'beta' },
  ] satisfies ConnectorCatalogPreset[];
  const plan = await selectAgentCreationConnectors({
    requestText: 'Create an Agent connected to Shared.',
    explicitMentions: ['Shared'],
    agentCorpus: '',
    catalog,
  });
  assert.deepEqual(plan.candidates, []);
  assert.deepEqual(plan.notices, [{
    kind: 'ambiguous',
    label: 'Shared',
    text: 'Shared matches more than one connector; choose it later from View Agent.',
  }]);
});

test('a Slack creation freezes one welcome with connector handoffs and its published avatar', async () => {
  const published: unknown[] = [];
  const avatarUrl =
    'https://gateway.chickpea.test/avatars/binding/agent_deck_welcome/rev_1.png';
  const f = await createManagementAdapterFixture('agent-creation-welcome-claim', {
    publishGeneratedAgentAvatar: async (input) => {
      published.push(input);
      return { url: avatarUrl, revision: 1 };
    },
  });
  try {
    const context: ManagementActorContext = {
      userId: f.admin.user.id,
      membershipId: f.admin.membership.id,
      organizationId: f.admin.membership.organizationId,
      actingAgentId: CHICKPEA_AGENT_ID,
      origin: {
        kind: 'slack',
        workspaceId: f.admin.binding.slackTeamId,
        channelId: 'D_AGENT_CREATION_WELCOME',
        threadTs: '900.1',
        messageTs: '900.1',
        requestText: 'Create a deck Agent using Google Slides, Notion, and Supabase.',
        conversationKind: 'im',
        agentId: CHICKPEA_AGENT_ID,
      },
    };
    const installation = await f.config.ensureWorkspaceInstallation({
      workspaceId: f.admin.binding.slackTeamId,
      transportMode: 'direct',
      defaultAgentId: CHICKPEA_AGENT_ID,
    });
    await f.config.updateWorkspaceInstallation(
      installation.workspaceId,
      { runtimeContract: 'chickpea-v1', health: 'healthy' },
      installation.revision,
    );
    const applied = await f.service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'create-deck-with-connectors',
      operations: [{
        itemId: 'create',
        kind: 'create_agent',
        agent: {
          id: 'agent_deck_welcome',
          name: 'Deck',
          description: 'Creates polished presentations.',
          requestedHandle: 'deck-welcome',
          editPolicy: 'creator_and_admins',
          instructions: 'Create presentations in Google Slides.',
          enabled: true,
          skills: [],
          mcpServers: [],
          apiConnections: [],
          repositories: [],
        },
      }],
    });
    if (!('operationId' in applied)) assert.fail('expected applied creation');
    const created = await f.config.getAgent('agent_deck_welcome');
    await f.config.updateAgent(created.id, {
      slackPresence: {
        ...asUserGroup(created.slackPresence),
        kind: 'user_group',
        desiredState: 'active',
        health: 'healthy',
        userGroupId: 'SDECKWELCOME',
      },
    }, created.revision, 'system');

    const pendingProposal = await f.management.putChangeSetProposal({
      proposalId: 'changeset_deck_welcome_reach',
      organizationId: context.organizationId,
      actorUserId: context.userId,
      actorMembershipId: context.membershipId,
      originKey: managementActorOriginKey(context),
      approvalScopeKey: managementApprovalScopeKey(context),
      idempotencyKey: 'deck-welcome-reach',
      guideVersion: 'test',
      authoringReason: 'agent_edit',
      operations: [{
        itemId: 'reach',
        kind: 'grant_agent_channel',
        workspaceId: f.admin.binding.slackTeamId,
        channelId: 'C_DECK_WELCOME',
        agentId: created.id,
        expectedRevision: 0,
      }],
      digest: 'd'.repeat(64),
      preview: { summary: 'Add Deck to a Channel', changes: [], missingSetup: [] },
      targetRevisions: {},
      at: 1_800_000_000_000,
    });

    const first = await f.service.finalizeSlackAgentCreationWelcome({
      context,
      operationId: applied.operationId,
      creationItemId: 'create',
      agentId: 'agent_deck_welcome',
      connectorMentions: ['Notion', 'Supabase', 'Google Slides'],
      pendingProposalId: pendingProposal.proposalId,
      followOnNotices: [{
        kind: 'proposal',
        text: 'Add Deck to the requested Channel? Reply `approve` to continue.',
      }],
      presentationRunId: 'run_deck_welcome',
      turnJobId: 'turn_deck_welcome',
    });
    const replay = await f.service.finalizeSlackAgentCreationWelcome({
      context,
      operationId: applied.operationId,
      creationItemId: 'create',
      agentId: 'agent_deck_welcome',
      connectorMentions: ['A different connector'],
      followOnNotices: [{ kind: 'failure', text: 'This must not replace the claim.' }],
      presentationRunId: 'run_other',
      turnJobId: 'turn_deck_welcome',
    });

    assert.equal(first.created, true);
    assert.equal(replay.created, false);
    assert.deepEqual(replay.outbox, first.outbox);
    await assert.rejects(
      () => f.service.finalizeSlackAgentCreationWelcome({
        context: {
          ...context,
          userId: f.owner.user.id,
          membershipId: f.owner.membership.id,
        },
        operationId: applied.operationId,
        creationItemId: 'create',
        agentId: 'agent_deck_welcome',
        connectorMentions: [],
        followOnNotices: [],
        turnJobId: 'turn_deck_welcome',
      }),
      /creation operation was not found/,
    );
    await assert.rejects(
      () => f.service.finalizeSlackAgentCreationWelcome({
        context,
        operationId: applied.operationId,
        creationItemId: 'create',
        agentId: 'agent_deck_welcome',
        connectorMentions: [],
        followOnNotices: [],
        turnJobId: 'turn_other',
      }),
      /welcome belongs to another Slack turn/,
    );
    assert.equal(first.outbox.outboxId, `agent_welcome_${applied.operationId}`);
    if (!('kind' in first.outbox.receipt) ||
        first.outbox.receipt.kind !== 'agent_created_welcome') {
      assert.fail('expected Agent welcome receipt');
    }
    const receipt = first.outbox.receipt;
    assert.equal(receipt.agentHandle, 'deck-welcome');
    assert.equal(receipt.persona.avatarUrl, avatarUrl);
    assert.deepEqual(published, [{
      workspaceId: f.admin.binding.slackTeamId,
      agentId: created.id,
      revision: created.slackPresence?.avatar.revision,
      seed: created.slackPresence?.avatar.seed,
    }]);
    assert.equal(
      (await f.config.getAgent(created.id)).slackPresence?.avatar.url,
      avatarUrl,
    );
    assert.deepEqual(receipt.publication, { status: 'complete', incomplete: [] });
    assert.equal(receipt.deferredHandoffProposalId, pendingProposal.proposalId);
    assert.deepEqual(receipt.connectorActions?.map(({ label }) => label), [
      'Google Slides',
      'Notion',
    ]);
    assert.deepEqual(receipt.connectorNotices, [{
      kind: 'unavailable',
      label: 'Supabase',
      text: 'Supabase isn’t available to connect right now.',
    }]);
    assert.match(receipt.connectorActions?.[0]?.setupUrl ?? '', /\/setup\/setup_welcome_/);
    assert.match(receipt.connectorActions?.[1]?.setupUrl ?? '', /\/setup\/setup_welcome_/);
    assert.notEqual(
      receipt.connectorActions?.[0]?.setupOperationId,
      receipt.connectorActions?.[1]?.setupOperationId,
    );
    assert.match(receipt.viewAgentUrl ?? '', /\/admin\/agents\/agent_deck_welcome$/);
    for (const action of receipt.connectorActions ?? []) {
      assert.ok(action.setupOperationId);
      const setup = await f.management.getSetup(action.setupOperationId!);
      assert.equal(setup?.action, 'managed_connection');
      assert.equal(setup?.target.agentId, 'agent_deck_welcome');
    }
    assert.deepEqual(
      await f.management.getOutboxForOperation(applied.operationId),
      first.outbox,
    );
  } finally {
    f.close();
  }
});

test('a rejecting managed-connector availability check still queues the welcome', async () => {
  const f = await createManagementAdapterFixture('welcome-availability-rejection', {
    managedConnectorAvailable: async () => {
      throw new Error('connector catalog unavailable');
    },
  });
  try {
    const context: ManagementActorContext = {
      userId: f.admin.user.id,
      membershipId: f.admin.membership.id,
      organizationId: f.admin.membership.organizationId,
      actingAgentId: CHICKPEA_AGENT_ID,
      origin: {
        kind: 'slack',
        workspaceId: f.admin.binding.slackTeamId,
        channelId: 'D_CONNECTOR_AVAILABILITY',
        threadTs: '900.2',
        messageTs: '900.2',
        requestText: 'Create a research Agent using Notion.',
        conversationKind: 'im',
        agentId: CHICKPEA_AGENT_ID,
      },
    };
    const applied = await f.service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'create-agent-with-unavailable-notion',
      operations: [{
        itemId: 'create',
        kind: 'create_agent',
        agent: {
          id: 'agent_connector_availability',
          name: 'Research',
          requestedHandle: 'research-availability',
          editPolicy: 'creator_and_admins',
          instructions: 'Research in Notion.',
          enabled: true,
          skills: [],
          mcpServers: [],
          apiConnections: [],
          repositories: [],
        },
      }],
    });
    if (!('operationId' in applied)) assert.fail('expected applied creation');

    const finalized = await f.service.finalizeSlackAgentCreationWelcome({
      context,
      operationId: applied.operationId,
      creationItemId: 'create',
      agentId: 'agent_connector_availability',
      connectorMentions: ['Notion'],
      pendingProposalId: 'changeset_untrusted_reply_data',
      followOnNotices: [{
        kind: 'proposal',
        text: 'Untrusted reply data must not retain thread ownership.',
      }],
      turnJobId: 'turn_connector_availability',
    });

    assert.equal(finalized.created, true);
    assert.deepEqual(await f.management.getOutboxForOperation(applied.operationId), finalized.outbox);
    if (!('kind' in finalized.outbox.receipt) ||
        finalized.outbox.receipt.kind !== 'agent_created_welcome') {
      assert.fail('expected Agent welcome receipt');
    }
    assert.equal(finalized.outbox.receipt.deferredHandoffProposalId, undefined);
    assert.deepEqual(finalized.outbox.receipt.connectorActions, []);
    assert.deepEqual(finalized.outbox.receipt.connectorNotices, [{
      kind: 'unavailable',
      label: 'Notion',
      text: 'Notion isn’t available to connect right now.',
    }]);
  } finally {
    f.close();
  }
});

test('a request to connect Zendesk offers one Connect Zendesk action in the creation reply', async () => {
  const f = await createManagementAdapterFixture('welcome-zendesk');
  try {
    const context: ManagementActorContext = {
      userId: f.admin.user.id,
      membershipId: f.admin.membership.id,
      organizationId: f.admin.membership.organizationId,
      actingAgentId: CHICKPEA_AGENT_ID,
      origin: {
        kind: 'slack',
        workspaceId: f.admin.binding.slackTeamId,
        channelId: 'D_ZENDESK',
        threadTs: '900.4',
        messageTs: '900.4',
        requestText: 'create me a <!subteam^S0SUPPORT|@support> agent that ill connect to zendesk',
        conversationKind: 'im',
        agentId: CHICKPEA_AGENT_ID,
      },
    };
    const applied = await f.service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'create-support-with-zendesk',
      operations: [{
        itemId: 'create',
        kind: 'create_agent',
        agent: {
          id: 'agent_support_zendesk',
          name: 'Support',
          requestedHandle: 'support-zendesk',
          editPolicy: 'creator_and_admins',
          instructions: 'Draft customer replies.',
          enabled: true,
          skills: [],
          mcpServers: [],
          apiConnections: [],
          repositories: [],
        },
      }],
    });
    if (!('operationId' in applied)) assert.fail('expected applied creation');

    const finalized = await f.service.finalizeSlackAgentCreationWelcome({
      context,
      operationId: applied.operationId,
      creationItemId: 'create',
      agentId: 'agent_support_zendesk',
      connectorMentions: ['zendesk'],
      followOnNotices: [],
      turnJobId: 'turn_zendesk',
    });
    const receipt = finalized.outbox.receipt;
    if (!('kind' in receipt) || receipt.kind !== 'agent_created_welcome') {
      assert.fail('expected Agent welcome receipt');
    }
    assert.deepEqual(receipt.connectorActions?.map(({ presetId, label }) => [presetId, label]), [
      ['zendesk', 'Zendesk'],
    ]);
    assert.deepEqual(receipt.connectorNotices, []);
    const setup = await f.management.getSetup(receipt.connectorActions![0]!.setupOperationId!);
    assert.equal(setup?.action, 'catalog_connection');
    assert.equal(setup?.target.agentId, 'agent_support_zendesk');
    assert.match(formatManagementSetupReceipt(receipt), /\|Connect Zendesk>/);
  } finally {
    f.close();
  }
});

test('a creation that took a handle variation tells the requester both handles', async () => {
  const attempts: string[] = [];
  const f = await createManagementAdapterFixture('welcome-taken-handle', {
    publishAgentPresence: async ({ agentId }) => {
      const current = await f.config.getAgent(agentId);
      const handle = current.slackPresence!.normalizedHandle;
      attempts.push(handle);
      if (handle === 'support') {
        throw new AgentPresenceError('handle_collision', '@support is already in use.', {
          suggestions: ['support-team', 'support-2', 'support-3'],
        });
      }
      return {
        agent: await f.config.updateAgent(agentId, {
          slackPresence: {
            ...asUserGroup(current.slackPresence),
            kind: 'user_group',
            desiredState: 'active',
            health: 'healthy',
            userGroupId: 'S_SUPPORT_TEAM',
          },
        }, current.revision, 'system'),
      };
    },
  });
  try {
    const context: ManagementActorContext = {
      userId: f.admin.user.id,
      membershipId: f.admin.membership.id,
      organizationId: f.admin.membership.organizationId,
      actingAgentId: CHICKPEA_AGENT_ID,
      origin: {
        kind: 'slack',
        workspaceId: f.admin.binding.slackTeamId,
        channelId: 'D_TAKEN_HANDLE',
        threadTs: '900.3',
        messageTs: '900.3',
        requestText: 'create me a support agent',
        conversationKind: 'im',
        agentId: CHICKPEA_AGENT_ID,
      },
    };
    const applied = await f.service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'create-support-taken-handle',
      operations: [{
        itemId: 'create',
        kind: 'create_agent',
        agent: {
          id: 'agent_support_taken',
          name: 'Support',
          requestedHandle: 'support',
          editPolicy: 'creator_and_admins',
          instructions: 'Draft customer replies.',
          enabled: true,
          skills: [],
          mcpServers: [],
          apiConnections: [],
          repositories: [],
        },
      }],
    });
    if (!('operationId' in applied)) assert.fail('expected applied creation');
    assert.deepEqual(attempts, ['support', 'support-team']);

    const finalized = await f.service.finalizeSlackAgentCreationWelcome({
      context,
      operationId: applied.operationId,
      creationItemId: 'create',
      agentId: 'agent_support_taken',
      connectorMentions: [],
      followOnNotices: [],
      turnJobId: 'turn_taken_handle',
    });
    const receipt = finalized.outbox.receipt;
    if (!('kind' in receipt) || receipt.kind !== 'agent_created_welcome') {
      assert.fail('expected Agent welcome receipt');
    }
    assert.deepEqual(receipt.publication, { status: 'complete', incomplete: [] });
    assert.equal(receipt.agentHandle, 'support-team');
    assert.equal(receipt.takenHandle, 'support');
    const text = formatManagementSetupReceipt(receipt);
    assert.match(text, /^Hi — I’m \*Support\* \(@support-team\)\./);
    assert.match(
      text,
      /@support was already taken in this Slack workspace, so my handle is @support-team\. You can change it any time from View Agent\./,
    );
  } finally {
    f.close();
  }
});

test('a creation whose every handle variation is taken names the requested handle in its fallback', async () => {
  const attempts: string[] = [];
  const f = await createManagementAdapterFixture('welcome-exhausted-handle', {
    publishAgentPresence: async ({ agentId }) => {
      const handle = (await f.config.getAgent(agentId)).slackPresence!.normalizedHandle;
      attempts.push(handle);
      throw new AgentPresenceError('handle_collision', `@${handle} is already in use.`, {
        suggestions: ['support-team', 'support-2', 'support-3'],
      });
    },
  });
  try {
    const context: ManagementActorContext = {
      userId: f.admin.user.id,
      membershipId: f.admin.membership.id,
      organizationId: f.admin.membership.organizationId,
      actingAgentId: CHICKPEA_AGENT_ID,
      origin: {
        kind: 'slack',
        workspaceId: f.admin.binding.slackTeamId,
        channelId: 'D_EXHAUSTED_HANDLE',
        threadTs: '900.4',
        messageTs: '900.4',
        requestText: 'create me a support agent',
        conversationKind: 'im',
        agentId: CHICKPEA_AGENT_ID,
      },
    };
    const applied = await f.service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'create-support-exhausted-handle',
      operations: [{
        itemId: 'create',
        kind: 'create_agent',
        agent: {
          id: 'agent_support_exhausted',
          name: 'Support',
          requestedHandle: 'support',
          editPolicy: 'creator_and_admins',
          instructions: 'Draft customer replies.',
          enabled: true,
          skills: [],
          mcpServers: [],
          apiConnections: [],
          repositories: [],
        },
      }],
    });
    if (!('operationId' in applied)) assert.fail('expected applied creation');
    assert.deepEqual(attempts, ['support', 'support-team', 'support-2', 'support-3']);

    const finalized = await f.service.finalizeSlackAgentCreationWelcome({
      context,
      operationId: applied.operationId,
      creationItemId: 'create',
      agentId: 'agent_support_exhausted',
      connectorMentions: [],
      followOnNotices: [],
      turnJobId: 'turn_exhausted_handle',
    });
    const receipt = finalized.outbox.receipt;
    if (!('kind' in receipt) || receipt.kind !== 'agent_created_welcome') {
      assert.fail('expected Agent welcome receipt');
    }
    assert.deepEqual(receipt.publication, { status: 'partial', incomplete: ['slack_presence'] });
    assert.equal(receipt.agentHandle, 'support');
    assert.equal(receipt.takenHandle, undefined);
    const text = formatManagementSetupReceipt(receipt);
    assert.match(
      text,
      /^I created \*Support\*, but Slack wouldn’t create its handle, @support, so people can’t mention it yet\./,
    );
    assert.doesNotMatch(text, /support-3/);
  } finally {
    f.close();
  }
});

test('welcome finalization truthfully reports presence and source-Channel publication failures', async () => {
  const scenarios = [
    {
      suffix: 'welcome-presence-partial',
      conversationKind: 'im' as const,
      healthyPresence: false,
      avatarFailure: false,
      incomplete: ['slack_presence'],
    },
    {
      suffix: 'welcome-source-partial',
      conversationKind: 'channel' as const,
      healthyPresence: true,
      avatarFailure: false,
      incomplete: ['source_channel'],
    },
    {
      suffix: 'welcome-avatar-publication-failure',
      conversationKind: 'im' as const,
      healthyPresence: true,
      avatarFailure: true,
      incomplete: [],
    },
  ] as const;

  for (const scenario of scenarios) {
    const f = await createManagementAdapterFixture(
      scenario.suffix,
      scenario.avatarFailure
        ? { publishGeneratedAgentAvatar: async () => { throw new Error('gateway unavailable'); } }
        : {},
    );
    try {
      const agentId = `agent_${scenario.suffix.replaceAll('-', '_')}`;
      const agent = await f.config.createAgent({
        id: agentId,
        name: 'Partial Agent',
        creatorMembershipId: f.admin.membership.id,
        editPolicy: 'all_workspace_members',
        lifecycle: 'active',
        configurationGeneration: 1,
        instructions: 'Help with partial-publication testing.',
        enabled: true,
        slackPresence: {
          requestedHandle: 'partial-agent',
          normalizedHandle: 'partial-agent',
          desiredState: 'active',
          health: scenario.healthyPresence ? 'healthy' : 'pending',
          avatar: { kind: 'generated', revision: 1, seed: agentId },
          ...(scenario.healthyPresence ? { userGroupId: 'SPARTIAL' } : {}),
        },
        skills: [],
        mcpServers: [],
        apiConnections: [],
        repositories: [],
      });
      await f.config.materializeChickpeaAgent();
      const installation = await f.config.ensureWorkspaceInstallation({
        workspaceId: f.admin.binding.slackTeamId,
        transportMode: 'direct',
        defaultAgentId: agent.id,
        teamId: f.admin.binding.slackTeamId,
        botUserId: 'U_CHICKPEA',
      });
      await f.config.updateWorkspaceInstallation(
        f.admin.binding.slackTeamId,
        { runtimeContract: 'chickpea-v1', health: 'healthy' },
        installation.revision,
      );
      const context: ManagementActorContext = {
        userId: f.admin.user.id,
        membershipId: f.admin.membership.id,
        organizationId: f.admin.membership.organizationId,
        actingAgentId: CHICKPEA_AGENT_ID,
        origin: {
          kind: 'slack',
          workspaceId: f.admin.binding.slackTeamId,
          channelId: scenario.conversationKind === 'im' ? 'D_PARTIAL' : 'C_PARTIAL',
          threadTs: '901.1',
          messageTs: '901.1',
          requestText: 'Create a partial Agent.',
          conversationKind: scenario.conversationKind,
          agentId: CHICKPEA_AGENT_ID,
        },
      };
      const operationId = `management_${scenario.suffix}`;
      const createOperation = {
        itemId: 'create',
        kind: 'create_agent' as const,
        agent: {
          id: agent.id,
          name: agent.name,
          instructions: agent.instructions,
          enabled: true,
          skills: [],
          mcpServers: [],
          apiConnections: [],
          repositories: [],
        },
      };
      await f.management.reserveRequest({
        operationId,
        organizationId: context.organizationId,
        actorUserId: context.userId,
        actorMembershipId: context.membershipId,
        originKey: managementActorOriginKey(context),
        idempotencyKey: scenario.suffix,
        digest: scenario.suffix.padEnd(64, '0'),
        operations: [createOperation],
        at: 1_800_000_000_000,
      });
      await f.management.markRequestApplying(operationId, 1_800_000_000_001);
      await f.management.completeRequest(operationId, {
        operationId,
        idempotencyKey: scenario.suffix,
        status: 'completed',
        outcomes: [{
          itemId: 'create',
          operationKind: 'create_agent',
          disposition: 'applied',
          changed: [{ kind: 'agent', id: agent.id, revision: agent.revision }],
        }],
        effectiveRevision: scenario.suffix.padEnd(32, '0'),
        activation: 'next_turn',
      }, 1_800_000_000_002);

      const finalized = await f.service.finalizeSlackAgentCreationWelcome({
        context,
        operationId,
        creationItemId: 'create',
        agentId: agent.id,
        connectorMentions: [],
        followOnNotices: [],
        turnJobId: `turn_${scenario.suffix}`,
      });
      if (!('kind' in finalized.outbox.receipt) ||
          finalized.outbox.receipt.kind !== 'agent_created_welcome') {
        assert.fail('expected Agent welcome receipt');
      }
      assert.deepEqual(finalized.outbox.receipt.publication, {
        status: scenario.incomplete.length === 0 ? 'complete' : 'partial',
        incomplete: scenario.incomplete,
      });
      if (scenario.avatarFailure) {
        assert.match(
          finalized.outbox.receipt.persona.avatarUrl ?? '',
          new RegExp(`/assets/agents/${agent.id}/avatar/1$`),
        );
      }
    } finally {
      f.close();
    }
  }
});

test('a same-turn Agent edit proposal stays current after the welcome publishes the avatar', async () => {
  const avatarUrl =
    'https://gateway.chickpea.test/avatars/binding/agent_same_turn_edit/rev_1.png';
  let publishCalls = 0;
  const f = await createManagementAdapterFixture('welcome-same-turn-edit', {
    publishGeneratedAgentAvatar: async () => {
      publishCalls += 1;
      return { url: avatarUrl, revision: 1 };
    },
  });
  try {
    const context: ManagementActorContext = {
      userId: f.admin.user.id,
      membershipId: f.admin.membership.id,
      organizationId: f.admin.membership.organizationId,
      actingAgentId: CHICKPEA_AGENT_ID,
      origin: {
        kind: 'slack',
        workspaceId: f.admin.binding.slackTeamId,
        channelId: 'D_SAME_TURN_EDIT',
        threadTs: '900.3',
        messageTs: '900.3',
        requestText: 'Create a coding Agent that works in our app repository.',
        conversationKind: 'im',
        agentId: CHICKPEA_AGENT_ID,
      },
    };
    const applied = await f.service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'create-then-edit-same-turn',
      operations: [{
        itemId: 'create',
        kind: 'create_agent',
        agent: {
          id: 'agent_same_turn_edit',
          name: 'Builder',
          requestedHandle: 'builder-same-turn',
          editPolicy: 'creator_and_admins',
          instructions: 'Work in the app repository.',
          enabled: true,
          skills: [],
          mcpServers: [],
          apiConnections: [],
          repositories: [],
        },
      }],
    });
    if (!('operationId' in applied)) assert.fail('expected applied creation');
    const created = await f.config.getAgent('agent_same_turn_edit');
    assert.equal(created.slackPresence?.avatar.url, avatarUrl);

    const proposed = await f.service.proposeWorkspaceChanges({
      context,
      ...authoringProposalMetadata('welcome-same-turn-edit'),
      operations: [{
        itemId: 'edit',
        kind: 'update_agent',
        agentId: created.id,
        expectedRevision: created.revision,
        patch: { description: 'Ships changes in the app repository.' },
      }],
    });
    await f.service.finalizeSlackAgentCreationWelcome({
      context,
      operationId: applied.operationId,
      creationItemId: 'create',
      agentId: created.id,
      connectorMentions: [],
      pendingProposalId: proposed.proposalId,
      followOnNotices: [{ kind: 'proposal', text: 'Reply `approve` to continue.' }],
      turnJobId: 'turn_same_turn_edit',
    });
    assert.equal(publishCalls, 1);

    const confirmed = await f.service.confirmWorkspaceChange({
      context: withPersonApproval(context, proposed.proposalId),
      proposalId: proposed.proposalId,
    });
    assert.equal(confirmed.outcomes[0]?.disposition, 'applied');
    assert.equal(
      (await f.config.getAgent(created.id)).description,
      'Ships changes in the app repository.',
    );
  } finally {
    f.close();
  }
});

test('the welcome retries a deferred avatar when the same-turn proposal targets another Agent', async () => {
  const avatarUrl =
    'https://gateway.chickpea.test/avatars/binding/agent_other_target/rev_1.png';
  let publishCalls = 0;
  const f = await createManagementAdapterFixture('welcome-other-target', {
    publishGeneratedAgentAvatar: async () => {
      publishCalls += 1;
      if (publishCalls === 1) throw new Error('gateway unavailable');
      return { url: avatarUrl, revision: 1 };
    },
  });
  try {
    const context: ManagementActorContext = {
      userId: f.admin.user.id,
      membershipId: f.admin.membership.id,
      organizationId: f.admin.membership.organizationId,
      actingAgentId: CHICKPEA_AGENT_ID,
      origin: {
        kind: 'slack',
        workspaceId: f.admin.binding.slackTeamId,
        channelId: 'D_OTHER_TARGET',
        threadTs: '900.4',
        messageTs: '900.4',
        requestText: 'Create a research Agent.',
        conversationKind: 'im',
        agentId: CHICKPEA_AGENT_ID,
      },
    };
    const applied = await f.service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'create-with-other-target',
      operations: [{
        itemId: 'create',
        kind: 'create_agent',
        agent: {
          id: 'agent_other_target',
          name: 'Researcher',
          requestedHandle: 'researcher-other-target',
          editPolicy: 'creator_and_admins',
          instructions: 'Research topics.',
          enabled: true,
          skills: [],
          mcpServers: [],
          apiConnections: [],
          repositories: [],
        },
      }],
    });
    if (!('operationId' in applied)) assert.fail('expected applied creation');
    const created = await f.config.getAgent('agent_other_target');
    assert.equal(publishCalls, 1);
    assert.equal(created.slackPresence?.avatar.url, undefined);

    const pendingProposal = await f.management.putChangeSetProposal({
      proposalId: 'changeset_other_target',
      organizationId: context.organizationId,
      actorUserId: context.userId,
      actorMembershipId: context.membershipId,
      originKey: managementActorOriginKey(context),
      approvalScopeKey: managementApprovalScopeKey(context),
      idempotencyKey: 'other-target',
      guideVersion: 'test',
      authoringReason: 'agent_edit',
      operations: [{
        itemId: 'edit',
        kind: 'update_agent',
        agentId: 'agent_someone_else',
        expectedRevision: 3,
        patch: { description: 'Unrelated.' },
      }],
      digest: 'e'.repeat(64),
      preview: { summary: 'Edit another Agent', changes: [], missingSetup: [] },
      targetRevisions: { 'agent:agent_someone_else': 3 },
      at: 1_800_000_000_000,
    });
    await f.service.finalizeSlackAgentCreationWelcome({
      context,
      operationId: applied.operationId,
      creationItemId: 'create',
      agentId: created.id,
      connectorMentions: [],
      pendingProposalId: pendingProposal.proposalId,
      followOnNotices: [],
      turnJobId: 'turn_other_target',
    });
    assert.equal(publishCalls, 2);
    const published = await f.config.getAgent(created.id);
    assert.equal(published.slackPresence?.avatar.url, avatarUrl);
    assert.equal(published.revision, created.revision + 1);
  } finally {
    f.close();
  }
});

test('an ask\'s words never anchor a connector in a creation reply: its creation waits for the person; the person\'s words do', async () => {
  const f = await createManagementAdapterFixture('welcome-ask-requester-text');
  try {
    const words = 'create me a support agent that will connect to zendesk';
    const create = async (name: 'person' | 'ask', turn: Pick<NormalizedSlackTurn, 'text' | 'agentAsk'>) => {
      const signal = slackTurnSignal({
        turn: { ...turn, eventId: `Ev_WELCOME_${name}`, messageTs: '910.2' },
        agentId: CHICKPEA_AGENT_ID,
        conversation: { workspaceId: f.admin.binding.slackTeamId, channelId: `D_WELCOME_${name.toUpperCase()}`, threadTs: '910.1' },
        conversationKind: 'im',
        slackUserId: f.admin.binding.slackUserId,
      });
      const context = await resolveSlackManagementActor(signal, f.identity);
      const agentId = `agent_support_${name}`;
      const applied = await f.service.applyWorkspaceChanges({
        context,
        idempotencyKey: `create-support-${name}`,
        operations: [{
          itemId: 'create',
          kind: 'create_agent',
          agent: {
            id: agentId,
            name: `Support ${name}`,
            requestedHandle: `support-${name}`,
            editPolicy: 'creator_and_admins',
            instructions: 'Draft customer replies.',
            enabled: true,
            skills: [],
            mcpServers: [],
            apiConnections: [],
            repositories: [],
          },
        }],
      });
      if (!('operationId' in applied)) assert.fail('expected an apply result');
      return { signal, context, agentId, applied };
    };
    const welcome = async (turn: Pick<NormalizedSlackTurn, 'text' | 'agentAsk'>) => {
      const { signal, context, agentId, applied } = await create('person', turn);
      const finalized = await f.service.finalizeSlackAgentCreationWelcome({
        context,
        operationId: applied.operationId,
        creationItemId: 'create',
        agentId,
        connectorMentions: ['zendesk'],
        followOnNotices: [],
        turnJobId: signal.turnJobId,
      });
      const receipt = finalized.outbox.receipt;
      if (!('kind' in receipt) || receipt.kind !== 'agent_created_welcome') {
        assert.fail('expected Agent welcome receipt');
      }
      return receipt;
    };

    const person = await welcome({ text: words });
    assert.deepEqual(person.connectorActions?.map(({ presetId }) => presetId), ['zendesk']);

    const { applied: asked, agentId: askedAgentId } = await create('ask', {
      text: words,
      agentAsk: { fromAgentId: 'agent_helper', fromAgentName: 'Helper', fromAgentHandle: 'helper', originMessageTs: '910.1' },
    });
    assert.deepEqual(asked.outcomes.map(({ disposition }) => disposition), ['confirmation_required'],
      'no welcome is owed: nothing is created until the person approves');
    await assert.rejects(f.config.getAgent(askedAgentId));
  } finally {
    f.close();
  }
});

const FIRST_ASK = 'Who did I add to the CRM this week?';

function mcpCreation(itemId: string, agentId: string, firstAsk?: string): ManagementOperation {
  return {
    itemId,
    kind: 'create_agent',
    ...(firstAsk ? { firstAsk } : {}),
    agent: {
      id: agentId,
      name: 'CRM Desk',
      description: 'Answers questions about the contacts in your CRM.',
      requestedHandle: agentId.replaceAll('_', '-'),
      editPolicy: 'creator_and_admins',
      instructions: 'Answer from the CRM.',
      enabled: true,
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    },
  };
}

/** Creations whose Slack handle publishes, as a live installation's do. */
async function createPublishingFixture(suffix: string): Promise<ManagementAdapterFixture> {
  let groups = 0;
  const f: ManagementAdapterFixture = await createManagementAdapterFixture(suffix, {
    publishAgentPresence: async ({ agentId }) => {
      const current = await f.config.getAgent(agentId);
      return {
        agent: await f.config.updateAgent(agentId, {
          slackPresence: {
            ...asUserGroup(current.slackPresence),
            kind: 'user_group',
            desiredState: 'active',
            health: 'healthy',
            userGroupId: `S_HELLO_${++groups}`,
          },
        }, current.revision, 'system'),
      };
    },
  });
  return f;
}

function claimMetrics(t: TestContext): Array<Record<string, unknown>> {
  const metrics: Array<Record<string, unknown>> = [];
  t.mock.method(console, 'info', (payload: Record<string, unknown>) => {
    if (payload?.event === 'agent_creation.welcome_claim') metrics.push(payload);
  });
  return metrics;
}

function welcomeIn(record: ManagementReceiptOutboxRecord | undefined): ManagementAgentCreatedWelcome {
  assert.ok(record && 'kind' in record.receipt && record.receipt.kind === 'agent_created_welcome');
  return record.receipt;
}

test('an Agent created over MCP queues one welcome in its creator\'s direct message, ending with the first ask', async (t) => {
  const metrics = claimMetrics(t);
  const f = await createPublishingFixture('mcp-hello');
  try {
    const context = ownerMcpContext(f);
    const applied = await f.service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'mcp-hello',
      operations: [mcpCreation('create', 'agent_crm_desk', FIRST_ASK)],
    });
    if (!('operationId' in applied)) assert.fail('expected applied creation');
    assert.equal(applied.outcomes[0]?.disposition, 'applied');

    const outbox = await f.management.getOutboxForOperation(applied.operationId);
    assert.equal(outbox?.outboxId, `agent_welcome_${applied.operationId}`);
    assert.equal(outbox?.status, 'pending');
    assert.deepEqual(outbox?.destination, {
      kind: 'initiator_dm',
      organizationId: context.organizationId,
      userId: context.userId,
    });
    const receipt = welcomeIn(outbox);
    assert.equal(receipt.creationOperationId, applied.operationId);
    assert.equal(receipt.agentId, 'agent_crm_desk');
    assert.equal(receipt.agentHandle, 'agent-crm-desk');
    assert.equal(receipt.requesterMembershipId, context.membershipId);
    assert.equal(receipt.surface, 'direct');
    assert.equal(receipt.persona.name, 'CRM Desk');
    assert.match(receipt.persona.avatarUrl ?? '', /^http:\/\/localhost\/assets\/agents\/agent_crm_desk\/avatar\//);
    assert.deepEqual(receipt.publication, { status: 'complete', incomplete: [] });
    assert.equal(receipt.firstAsk, FIRST_ASK);
    assert.equal(receipt.viewAgentUrl, 'http://localhost/admin/agents/agent_crm_desk');
    assert.equal(receipt.turnJobId, undefined, 'no Slack turn waits on this welcome');
    assert.equal(receipt.presentationRunId, undefined);
    assert.equal(receipt.connectorActions, undefined, 'connections are the coding agent\'s follow-on work');
    assert.ok(formatManagementSetupReceipt(receipt).endsWith(`Try asking me: “${FIRST_ASK}”`));

    assert.equal(await f.config.getAgentFirstAsk('agent_crm_desk'), FIRST_ASK);
    assert.doesNotMatch(
      JSON.stringify(await f.config.getAgent('agent_crm_desk')),
      /firstAsk|Who did I add/,
      'the first ask is kept outside the Agent\'s config',
    );
    assert.deepEqual(metrics.map(({ surface, outcome }) => ({ surface, outcome })), [
      { surface: 'mcp', outcome: 'created' },
    ]);
  } finally {
    f.close();
  }
});

test('a replayed MCP creation finds its welcome and queues no second one', async (t) => {
  const metrics = claimMetrics(t);
  const f = await createPublishingFixture('mcp-hello-replay');
  try {
    const call = {
      context: ownerMcpContext(f),
      idempotencyKey: 'mcp-hello-replay',
      operations: [mcpCreation('create', 'agent_crm_replay', FIRST_ASK)],
    };
    const first = await f.service.applyWorkspaceChanges(call);
    const replay = await f.service.applyWorkspaceChanges(call);
    if (!('operationId' in first) || !('operationId' in replay)) assert.fail('expected applied creations');
    assert.equal(replay.operationId, first.operationId);
    assert.equal(await f.config.getAgentFirstAsk('agent_crm_replay'), FIRST_ASK);
    const queued = await f.management.claimDueOutbox(1_900_000_000_000, 25, 1_900_000_030_000);
    assert.deepEqual(queued.map(({ outboxId }) => outboxId), [`agent_welcome_${first.operationId}`]);
    assert.deepEqual(metrics.map(({ surface, outcome }) => ({ surface, outcome })), [
      { surface: 'mcp', outcome: 'created' },
      { surface: 'mcp', outcome: 'replayed' },
    ]);
  } finally {
    f.close();
  }
});

test('a Slack creation keeps its one welcome in the creation thread and gets no direct message', async (t) => {
  const metrics = claimMetrics(t);
  const f = await createPublishingFixture('slack-no-dm-hello');
  try {
    const context = ownerSlackDmContext(f);
    const applied = await f.service.applyWorkspaceChanges({
      context,
      idempotencyKey: 'slack-no-dm-hello',
      operations: [mcpCreation('create', 'agent_crm_slack')],
    });
    if (!('operationId' in applied)) assert.fail('expected applied creation');
    assert.equal(
      await f.management.getOutboxForOperation(applied.operationId),
      undefined,
      'the Slack turn claims its welcome itself',
    );
    const claimed = await f.service.finalizeSlackAgentCreationWelcome({
      context,
      operationId: applied.operationId,
      creationItemId: 'create',
      agentId: 'agent_crm_slack',
      connectorMentions: [],
      followOnNotices: [],
      turnJobId: 'turn_slack_no_dm_hello',
    });
    assert.equal(claimed.outbox.destination.kind, 'thread');
    const queued = await f.management.claimDueOutbox(1_900_000_000_000, 25, 1_900_000_030_000);
    assert.deepEqual(queued.map(({ outboxId, destination }) => [outboxId, destination.kind]), [
      [`agent_welcome_${applied.operationId}`, 'thread'],
    ]);
    assert.deepEqual(metrics.map(({ surface }) => surface), ['slack']);
  } finally {
    f.close();
  }
});

test('an MCP call that creates two Agents queues one welcome for each, and stores only the first ask it carried', async () => {
  const f = await createPublishingFixture('mcp-hello-two');
  try {
    const applied = await f.service.applyWorkspaceChanges({
      context: ownerMcpContext(f),
      idempotencyKey: 'mcp-hello-two',
      operations: [
        mcpCreation('create_crm', 'agent_crm_one', FIRST_ASK),
        mcpCreation('create_pipeline', 'agent_crm_two'),
      ],
    });
    if (!('operationId' in applied)) assert.fail('expected applied creations');
    const queued = await f.management.claimDueOutbox(1_900_000_000_000, 25, 1_900_000_030_000);
    assert.deepEqual(
      queued.map((record) => [record.outboxId, welcomeIn(record).agentId, welcomeIn(record).firstAsk]).toSorted(),
      [
        [`agent_welcome_${applied.operationId}:create_crm`, 'agent_crm_one', FIRST_ASK],
        [`agent_welcome_${applied.operationId}:create_pipeline`, 'agent_crm_two', undefined],
      ],
    );
    assert.deepEqual(
      [await f.config.getAgentFirstAsk('agent_crm_one'), await f.config.getAgentFirstAsk('agent_crm_two')],
      [FIRST_ASK, null],
    );
  } finally {
    f.close();
  }
});
