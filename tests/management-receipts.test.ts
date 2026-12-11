import assert from 'node:assert/strict';
import test from 'node:test';

import { ErrorCode, WebClient } from '@slack/web-api';

import {
  deliverManagementReceiptToSlack,
  drainManagementReceiptOutbox,
  formatManagementSetupReceipt,
  reconcileScheduleActionReceipts,
} from '../src/management/receipts.ts';
import { formatSlackChangeSetProposal } from '../src/management/slack-presentation.ts';
import { createSlackAgentCreationTurnCoordinator } from '../src/management/slack-tools.ts';
import { SqliteManagementStore } from '../src/management/store.ts';
import { SqliteRoutineStore } from '../src/routines/store.ts';
import {
  RoutineStateError,
  type RoutineScheduleAction,
} from '../src/routines/types.ts';
import { configureAgentSlackApps } from '../src/slack/agent-apps/host.ts';
import { SlackTransportError } from '../src/slack/transport/types.ts';
import { createSlackWebClient } from '../src/slack/web-client.ts';
import type {
  ChickpeaIntroductionAgent,
  ManagementAgentCreatedWelcome,
  ManagementReceiptOutboxRecord,
} from '../src/management/types.ts';

const ACKNOWLEDGEMENT: ManagementReceiptOutboxRecord = {
  outboxId: 'routine_ack_test',
  operationId: 'management_test',
  destination: {
    kind: 'reaction',
    workspaceId: 'T_ACK',
    channelId: 'D_ACK',
    messageTs: '1800000000.000100',
  },
  receipt: { kind: 'routine_saved_reaction', emojiName: 'white_check_mark' },
  status: 'delivering',
  attempts: 1,
  nextAttemptAt: 1_800_000_000_000,
  createdAt: 1_800_000_000_000,
  updatedAt: 1_800_000_000_000,
};

test('managed connector receipts post once into the exact thread as the Agent persona', async () => {
  const calls: unknown[] = [];
  const receipt: ManagementReceiptOutboxRecord = {
    outboxId: 'receipt_setup_connector',
    operationId: 'setup_connector',
    destination: {
      kind: 'thread',
      workspaceId: 'T_ACK',
      channelId: 'D_ACK',
      threadTs: '1800000000.000100',
    },
    receipt: {
      kind: 'connector_connected',
      setupOperationId: 'setup_connector',
      connector: 'HubSpot',
      toolkit: 'hubspot',
      agentId: 'agent_sprout',
      agentName: 'Sprout',
      ownerKind: 'member',
      accessLane: 'read',
      avatarUrl: 'https://chickpea.example/assets/agents/agent_sprout/avatar/4',
      completedAt: 1_800_000_000_000,
    },
    status: 'delivering',
    attempts: 1,
    nextAttemptAt: 1_800_000_000_000,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  };

  const result = await deliverManagementReceiptToSlack(receipt, {
    identity: { async listExternalIdentities() { return []; } },
    resolveInstallation: async (workspaceId) => ({
      workspaceId,
      transportMode: 'direct',
      sharedAppReads: false,
      botUserId: 'U_BOT',
      client: {
        chat: {
          async postMessage(input: unknown) {
            calls.push(input);
            return { ok: true, ts: '1800000000.000200' };
          },
        },
      } as unknown as WebClient,
    }),
  });

  assert.deepEqual(calls, [{
    channel: 'D_ACK',
    thread_ts: '1800000000.000100',
    text: '✅ HubSpot is now connected. Your personal, read-only connection is ready — I can search and read your CRM records when you ask me here.',
    client_msg_id: 'receipt_setup_connector',
    username: 'Sprout',
    icon_url: 'https://chickpea.example/assets/agents/agent_sprout/avatar/4',
    unfurl_links: false,
    unfurl_media: false,
  }]);
  assert.equal(result.deliveryRef, 'slack:D_ACK:1800000000.000200');
});

test('a receipt in a web conversation is said on that conversation\'s client with no Agent app asked to speak; a Slack DM still asks', async () => {
  configureAgentSlackApps({
    requestUrls: () => ({ events: 'https://cloud.test/e', interactions: 'https://cloud.test/i' }),
    redirectUri: 'https://cloud.test/slack/agent-apps/callback',
    allowUrl: (agentId) => `https://cloud.test/slack/agent-apps/allow/${agentId}`,
    addUrl: (agentId) => `https://cloud.test/slack/agent-apps/add/${agentId}`,
  });
  try {
    for (const [channelId, web] of [['Dweb_abcdefghijklmnop', true], ['D_ACK', false]] as const) {
      const posts: Array<Record<string, unknown>> = [];
      const resolved: unknown[] = [];
      const presenceAsked: string[] = [];
      await deliverManagementReceiptToSlack({
        outboxId: 'receipt_setup_connector',
        operationId: 'setup_connector',
        destination: {
          kind: 'thread', workspaceId: 'T_ACK', channelId, threadTs: '1800000000.000100',
          wake: { slackUserId: 'U_ACK' } as never,
        },
        receipt: {
          kind: 'connector_connected', setupOperationId: 'setup_connector', connector: 'HubSpot', toolkit: 'hubspot',
          agentId: 'agent_sprout', agentName: 'Sprout', ownerKind: 'member', accessLane: 'read', completedAt: 1_800_000_000_000,
        },
        status: 'delivering', attempts: 1,
        nextAttemptAt: 1_800_000_000_000, createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000,
      }, {
        identity: { async listExternalIdentities() { return []; } },
        agentPresence: async (agentId) => { presenceAsked.push(agentId); return undefined; },
        resolveInstallation: async (workspaceId, _speaker, conversation) => {
          resolved.push(conversation);
          return {
            workspaceId, transportMode: 'direct', sharedAppReads: false, botUserId: 'U_BOT',
            client: {
              chat: { async postMessage(input: Record<string, unknown>) { posts.push(input); return { ok: true, ts: '1800000000.000200' }; } },
            } as unknown as WebClient,
          };
        },
      });
      assert.deepEqual(resolved, [channelId], 'the client is resolved for the receipt\'s conversation');
      assert.deepEqual(presenceAsked, web ? [] : ['agent_sprout'], channelId);
      assert.deepEqual(posts.map((post) => [post.channel, post.thread_ts, post.username]), [[channelId, '1800000000.000100', 'Sprout']]);
    }
  } finally {
    configureAgentSlackApps(undefined);
  }
});

test('a connector receipt for an MCP link is Chickpea\'s own line in the person\'s DM, naming the Agent', async () => {
  const posts: unknown[] = [];
  const deliveries: Array<{ persona: string; text: string }> = [];
  const record: ManagementReceiptOutboxRecord = {
    outboxId: 'receipt_setup_mcp_connector',
    operationId: 'setup_mcp_connector',
    destination: { kind: 'initiator_dm', organizationId: 'org_ack', userId: 'user_ack' },
    receipt: {
      kind: 'connector_connected',
      setupOperationId: 'setup_mcp_connector',
      connector: 'HubSpot',
      toolkit: 'hubspot',
      agentId: 'agent_sprout',
      agentName: 'Sprout',
      ownerKind: 'member',
      accessLane: 'read',
      avatarUrl: 'https://chickpea.example/assets/agents/agent_sprout/avatar/4',
      completedAt: 1_800_000_000_000,
    },
    status: 'delivering',
    attempts: 1,
    nextAttemptAt: 1_800_000_000_000,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  };

  await deliverManagementReceiptToSlack(record, {
    identity: {
      async listExternalIdentities() {
        return [{ organizationId: 'org_ack', userId: 'user_ack', slackTeamId: 'T_ACK', slackUserId: 'U_ACK' }] as never;
      },
    },
    resolveInstallation: async (workspaceId) => ({
      workspaceId,
      transportMode: 'direct',
      sharedAppReads: false,
      botUserId: 'U_BOT',
      client: {
        conversations: { async open() { return { ok: true, channel: { id: 'D_ACK' } }; } },
        chat: {
          async postMessage(input: unknown) {
            posts.push(input);
            return { ok: true, ts: '1800000000.000300' };
          },
        },
      } as unknown as WebClient,
    }),
    onDelivered: (_record, delivery) => { deliveries.push({ persona: delivery.persona, text: delivery.text }); },
  });

  const text = '✅ HubSpot is now connected to Sprout. Your personal, read-only connection is ready.';
  assert.deepEqual(posts, [{ channel: 'D_ACK', text, client_msg_id: 'receipt_setup_mcp_connector' }],
    'no Agent username or avatar, and no "ask me here" in a DM the Agent does not answer');
  assert.deepEqual(deliveries, [{ persona: 'chickpea', text }]);
});

test('managed connector receipt copy stays connector- and owner-specific', () => {
  const text = formatManagementSetupReceipt({
    kind: 'connector_connected',
    setupOperationId: 'setup_gmail_team',
    connector: 'Gmail',
    toolkit: 'gmail',
    agentId: 'agent_mailroom',
    agentName: 'Mailroom',
    ownerKind: 'team',
    accessLane: 'read',
    completedAt: 1_800_000_000_000,
  });
  assert.equal(
    text,
    "✅ Gmail is now connected. Your team, read-only connection is ready — I can use Gmail's read-only capabilities when you ask me here.",
  );
  assert.doesNotMatch(text, /CRM|personal/);
});

test('private schedule receipts add a content-free reaction to the requesting message', async () => {
  const calls: unknown[] = [];
  const result = await deliverManagementReceiptToSlack(ACKNOWLEDGEMENT, {
    identity: { async listExternalIdentities() { return []; } },
    resolveInstallation: async (workspaceId) => ({
      workspaceId,
      transportMode: 'direct',
      sharedAppReads: false,
      botUserId: 'U_BOT',
      client: {
        reactions: {
          async add(input: unknown) {
            calls.push(input);
            return { ok: true };
          },
        },
      } as unknown as WebClient,
    }),
  });

  assert.deepEqual(calls, [{
    channel: 'D_ACK',
    timestamp: '1800000000.000100',
    name: 'white_check_mark',
  }]);
  assert.equal(result.deliveryRef, 'slack:D_ACK:1800000000.000100:reaction');
});

test('a gateway-shaped existing-reaction rejection is an idempotent delivery success', async () => {
  const result = await deliverManagementReceiptToSlack(ACKNOWLEDGEMENT, {
    identity: { async listExternalIdentities() { return []; } },
    resolveInstallation: async (workspaceId) => ({
      workspaceId,
      transportMode: 'gateway',
      sharedAppReads: true,
      botUserId: 'U_BOT',
      client: {
        reactions: {
          async add() {
            throw new SlackTransportError('reactions.add', 'already_reacted');
          },
        },
      } as unknown as WebClient,
    }),
  });

  assert.equal(result.deliveryRef, 'slack:D_ACK:1800000000.000100:reaction');
});

test('the outbox drain records the real Slack failure code and settles permanent rejections terminally', async () => {
  const management = new SqliteManagementStore(':memory:');
  try {
    await management.putOutbox({ ...ACKNOWLEDGEMENT, status: 'pending', attempts: 0 });
    const at = ACKNOWLEDGEMENT.nextAttemptAt;
    const terminalFailures: Array<{ outboxId: string; failureCode: string }> = [];

    const retried = await drainManagementReceiptOutbox({
      management,
      now: () => at,
      deliver: async () => {
        throw new SlackTransportError('reactions.add', 'ratelimited', { retryable: true });
      },
      onTerminalFailure: async (record, failureCode) => {
        terminalFailures.push({ outboxId: record.outboxId, failureCode });
      },
    });
    assert.deepEqual(retried, { delivered: 0, retried: 1, failed: 0 });
    let record = await management.getOutboxForOperation(ACKNOWLEDGEMENT.operationId);
    assert.equal(record?.status, 'pending');
    assert.equal(record?.failureCode, 'ratelimited');
    assert.equal(record?.nextAttemptAt, at + 5_000);

    const rejected = await drainManagementReceiptOutbox({
      management,
      now: () => record!.nextAttemptAt,
      deliver: async () => {
        throw new SlackTransportError('reactions.add', 'missing_scope');
      },
      onTerminalFailure: async (failedRecord, failureCode) => {
        terminalFailures.push({ outboxId: failedRecord.outboxId, failureCode });
      },
    });
    assert.deepEqual(rejected, { delivered: 0, retried: 0, failed: 1 });
    record = await management.getOutboxForOperation(ACKNOWLEDGEMENT.operationId);
    assert.equal(record?.status, 'failed');
    assert.equal(record?.failureCode, 'missing_scope');
    assert.deepEqual(terminalFailures, [{
      outboxId: ACKNOWLEDGEMENT.outboxId,
      failureCode: 'missing_scope',
    }]);
  } finally {
    management.close();
  }
});

test('the outbox settles a send refused for naming a web conversation at once', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  const management = new SqliteManagementStore(':memory:');
  try {
    await management.putOutbox({ ...ACKNOWLEDGEMENT, status: 'pending', attempts: 0 });
    const drained = await drainManagementReceiptOutbox({
      management,
      now: () => ACKNOWLEDGEMENT.nextAttemptAt,
      deliver: async () => {
        await createSlackWebClient('xoxb-test').chat.postMessage({ channel: 'C0123ABCDEF', text: 'From Dweb_abcdefghijkl2345' });
        return { deliveryRef: 'unreachable' };
      },
    });
    assert.deepEqual(drained, { delivered: 0, retried: 0, failed: 1 });
    const record = await management.getOutboxForOperation(ACKNOWLEDGEMENT.operationId);
    assert.equal(record?.status, 'failed');
    assert.equal(record?.failureCode, 'web_conversation_reference');
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    management.close();
  }
});

test('the delivered hook observes a settled Agent welcome and its accepted persona', async () => {
  const management = new SqliteManagementStore(':memory:');
  const welcome: ManagementReceiptOutboxRecord = {
    outboxId: 'agent_welcome_settlement_order',
    operationId: 'management_welcome_settlement_order',
    destination: {
      kind: 'thread',
      workspaceId: 'T_SETTLED',
      channelId: 'D_SETTLED',
      threadTs: '1800000000.000100',
    },
    receipt: {
      kind: 'agent_created_welcome',
      creationOperationId: 'management_welcome_settlement_order',
      agentId: 'agent_settled',
      agentName: 'Settled',
      requesterMembershipId: 'membership_settled',
      surface: 'direct',
      persona: { name: 'Settled' },
    },
    status: 'pending',
    attempts: 0,
    nextAttemptAt: 1_800_000_000_000,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  };
  try {
    await management.putOutbox(welcome);
    let observed: ManagementReceiptOutboxRecord | undefined;
    const result = await drainManagementReceiptOutbox({
      management,
      now: () => 1_800_000_000_001,
      deliver: async () => ({
        deliveryRef: 'slack:D_SETTLED:1800000000.000200',
        deliveryPersona: 'agent',
      }),
      onDeliveredSettled: async (record) => { observed = record; },
    });

    assert.deepEqual(result, { delivered: 1, retried: 0, failed: 0 });
    assert.equal(observed?.status, 'delivered');
    assert.equal(observed?.deliveryRef, 'slack:D_SETTLED:1800000000.000200');
    assert.equal(
      observed && 'kind' in observed.receipt &&
          observed.receipt.kind === 'agent_created_welcome'
        ? observed.receipt.deliveryPersona
        : undefined,
      'agent',
    );
  } finally {
    management.close();
  }
});

test('an existing schedule acknowledgement reaction is an idempotent delivery success', async () => {
  const result = await deliverManagementReceiptToSlack(ACKNOWLEDGEMENT, {
    identity: { async listExternalIdentities() { return []; } },
    resolveInstallation: async (workspaceId) => ({
      workspaceId,
      transportMode: 'direct',
      sharedAppReads: false,
      botUserId: 'U_BOT',
      client: {
        reactions: {
          async add() {
            throw { code: ErrorCode.PlatformError, data: { error: 'already_reacted' } };
          },
        },
      } as unknown as WebClient,
    }),
  });

  assert.equal(result.deliveryRef, 'slack:D_ACK:1800000000.000100:reaction');
});

test('Agent welcome uses its persona and falls back to Chickpea when customize scope is missing', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const record: ManagementReceiptOutboxRecord = {
    outboxId: 'agent_welcome_test',
    operationId: 'management_agent_welcome',
    destination: {
      kind: 'thread',
      workspaceId: 'T_WELCOME',
      channelId: 'C_WELCOME',
      threadTs: '1800000000.000100',
    },
    receipt: {
      kind: 'agent_created_welcome',
      proposalId: 'proposal_welcome',
      agentId: 'agent_paid_marketing',
      agentName: 'Paid Marketing',
      agentDescription: 'Helps optimize Google Ads.',
      requesterMembershipId: 'membership_welcome',
      surface: 'channel',
      persona: { name: 'Paid Marketing', avatarUrl: 'https://example.test/avatar.png' },
      suggestedConnector: 'Google Ads',
      setupUrl: 'https://example.test/admin/agents/agent_paid_marketing',
    },
    status: 'delivering',
    attempts: 1,
    nextAttemptAt: 1_800_000_000_000,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  };
  const delivered: unknown[] = [];
  const result = await deliverManagementReceiptToSlack(record, {
    identity: { async listExternalIdentities() { return []; } },
    resolveInstallation: async (workspaceId) => ({
      workspaceId,
      transportMode: 'direct',
      sharedAppReads: false,
      botUserId: 'U_BOT',
      client: {
        chat: {
          async postMessage(input: Record<string, unknown>) {
            calls.push(input);
            if (calls.length === 1) {
              throw new SlackTransportError('chat.postMessage', 'missing_scope');
            }
            return { ok: true, ts: '1800000000.000300' };
          },
        },
      } as unknown as WebClient,
    }),
    onDelivered: async (_record, delivery) => { delivered.push(delivery); },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.username, 'Paid Marketing');
  assert.equal(calls[0]?.icon_url, 'https://example.test/avatar.png');
  assert.equal(
    calls[0]?.text,
    [
      'Hi — I’m *Paid Marketing*. Helps optimize Google Ads.',
      'A sensible next step is to connect *Google Ads* so I can work with live account data.',
      '<https://example.test/admin/agents/agent_paid_marketing|View Agent>',
    ].join('\n\n'),
  );
  assert.equal(calls[1]?.username, undefined);
  assert.match(
    String(calls[1]?.text),
    /^I created \*Paid Marketing\*\. Slack wouldn’t let me post its welcome as Paid Marketing, so I’m posting it here\./,
  );
  assert.doesNotMatch(String(calls[1]?.text), /Hi — I’m/);
  assert.match(
    String(calls[1]?.text),
    /<https:\/\/example\.test\/admin\/agents\/agent_paid_marketing\|View Agent>/,
  );
  assert.equal(delivered.length, 1);
  assert.equal((delivered[0] as { persona: string }).persona, 'chickpea');
  assert.equal(result.deliveryRef, 'slack:C_WELCOME:1800000000.000300');
});

test('immediate Agent welcome renders connector actions in order and View Agent last', () => {
  const text = formatManagementSetupReceipt({
    kind: 'agent_created_welcome',
    creationOperationId: 'management_deck',
    agentId: 'agent_deck',
    agentName: 'Deck',
    agentHandle: 'deck-2',
    agentDescription: 'Creates polished presentations.',
    requesterMembershipId: 'membership_deck',
    surface: 'channel',
    persona: { name: 'Deck' },
    publication: { status: 'complete', incomplete: [] },
    connectorActions: [
      {
        presetId: 'google-slides',
        label: 'Google Slides',
        setupOperationId: 'setup_slides',
        setupUrl: 'https://example.test/setup/slides#setup=secret',
      },
      {
        presetId: 'notion-managed',
        label: 'Notion',
        setupOperationId: 'setup_notion',
        setupUrl: 'https://example.test/setup/notion#setup=secret',
      },
    ],
    connectorNotices: [{
      kind: 'overflow',
      label: 'Linear',
      text: 'Linear can be connected later from View Agent.',
    }],
    followOnNotices: [{ kind: 'pending', text: 'Adding another Channel is still pending.' }],
    viewAgentUrl: 'https://example.test/admin/agents/agent_deck',
  });
  assert.match(text, /^Hi — I’m \*Deck\* \(@deck-2\)\./);
  assert.ok(text.indexOf('|Connect Google Slides>') < text.indexOf('|Connect Notion>'));
  assert.ok(text.indexOf('|Connect Notion>') < text.indexOf('|View Agent>'));
  assert.equal(text.match(/\|View Agent>/g)?.length, 1);
  assert.ok(text.endsWith('<https://example.test/admin/agents/agent_deck|View Agent>'));
});

const MCP_HELLO: ManagementAgentCreatedWelcome = {
  kind: 'agent_created_welcome',
  creationOperationId: 'management_crm',
  agentId: 'agent_crm',
  agentName: 'CRM Desk',
  agentHandle: 'crm-desk',
  agentDescription: 'Answers questions about the contacts in your CRM.',
  requesterMembershipId: 'membership_crm',
  surface: 'direct',
  persona: { name: 'CRM Desk' },
  publication: { status: 'complete', incomplete: [] },
  viewAgentUrl: 'https://example.test/admin/agents/agent_crm',
};

test('an Agent welcome with a first ask ends by inviting the person to send it', () => {
  const ask = 'Who did I add this week? <@U123> & co';
  const text = formatManagementSetupReceipt({ ...MCP_HELLO, firstAsk: ask });
  assert.match(text, /^Hi — I’m \*CRM Desk\* \(@crm-desk\)\. Answers questions about the contacts in your CRM\./);
  assert.ok(
    text.endsWith('<https://example.test/admin/agents/agent_crm|View Agent>\n\nTry asking me: “Who did I add this week? &lt;@U123&gt; &amp; co”'),
    text,
  );

  const fallback = formatManagementSetupReceipt({
    ...MCP_HELLO,
    publication: { status: 'partial', incomplete: ['slack_presence'] },
    firstAsk: ask,
  });
  assert.match(fallback, /^I created \*CRM Desk\*, but Slack wouldn’t create its handle/);
  assert.ok(fallback.endsWith('\n\nTry asking it: “Who did I add this week? &lt;@U123&gt; &amp; co”'), fallback);

  const { viewAgentUrl: _viewAgentUrl, ...withoutView } = MCP_HELLO;
  const bare = formatManagementSetupReceipt({ ...withoutView, firstAsk: ask });
  assert.doesNotMatch(bare, /Tell me what you’d like to work on first/, 'the first ask replaces the generic prompt');
  assert.ok(bare.endsWith('Try asking me: “Who did I add this week? &lt;@U123&gt; &amp; co”'), bare);
});

test('an Agent welcome without a first ask has no invitation line', () => {
  const text = formatManagementSetupReceipt(MCP_HELLO);
  assert.ok(text.endsWith('<https://example.test/admin/agents/agent_crm|View Agent>'), text);
  assert.doesNotMatch(text, /Try asking/);
  const fallback = formatManagementSetupReceipt({
    ...MCP_HELLO,
    publication: { status: 'partial', incomplete: ['slack_presence'] },
  });
  assert.doesNotMatch(fallback, /Try asking/);
  const { viewAgentUrl: _viewAgentUrl, ...withoutView } = MCP_HELLO;
  assert.ok(formatManagementSetupReceipt(withoutView).endsWith('Tell me what you’d like to work on first.'));
});

test('Agent welcome shows a follow-on preview once, exactly as Slack rendered it', () => {
  const coordinator = createSlackAgentCreationTurnCoordinator(
    'turn_welcome_preview',
    { turnJobId: 'turn_welcome_preview' },
  );
  coordinator.prepare({
    idempotencyKey: 'create',
    operations: [{
      itemId: 'create',
      kind: 'create_agent',
      agent: {
        id: 'agent_ads',
        name: 'Ads',
        requestedHandle: 'ads',
        instructions: 'Review ad spend.',
        enabled: true,
        skills: [],
        mcpServers: [],
        apiConnections: [],
        repositories: [],
      },
    }],
  });
  coordinator.record({
    ok: true,
    result: {
      operationId: 'management_create_ads',
      idempotencyKey: 'create',
      status: 'completed',
      outcomes: [{
        itemId: 'create',
        operationKind: 'create_agent',
        disposition: 'applied',
        changed: [{ kind: 'agent', id: 'agent_ads', revision: 1 }],
      }],
      effectiveRevision: 'rev_1',
      activation: 'next_turn',
    },
  });
  const proposal = formatSlackChangeSetProposal({
    summary: '1 reviewed workspace change',
    changes: [{
      itemId: 'describe',
      operationKind: 'update_agent',
      target: 'agent:agent_ads',
      before: { name: 'Ads', description: 'Reviews spend.' },
      after: { name: 'Ads', description: 'Reviews budgets & spend <weekly>.\nFlags risks.' },
    }],
    missingSetup: [],
  });
  const intent = coordinator.recordFollowOn({
    ok: true,
    result: { proposalId: 'changeset_ads', status: 'pending', presentation: { slack: proposal } },
  });
  assert.ok(intent);
  const text = formatManagementSetupReceipt({
    kind: 'agent_created_welcome',
    creationOperationId: 'management_create_ads',
    agentId: 'agent_ads',
    agentName: 'Ads',
    agentHandle: 'ads',
    requesterMembershipId: 'membership_ads',
    surface: 'channel',
    persona: { name: 'Ads' },
    publication: { status: 'complete', incomplete: [] },
    followOnNotices: intent.followOnNotices,
    viewAgentUrl: 'https://example.test/admin/agents/agent_ads',
  });
  assert.ok(text.includes(`\n\n${proposal}\n\n`), text);
  assert.equal(text.split('*Proposed changes*').length, 2, 'the preview renders once');
  assert.doesNotMatch(text, /&amp;(?:amp|lt|gt);/);
});

test('Agent welcome never repeats a recovered follow-on tool error', () => {
  const coordinator = createSlackAgentCreationTurnCoordinator(
    'turn_welcome_follow_on',
    { turnJobId: 'turn_welcome_follow_on' },
  );
  coordinator.prepare({
    idempotencyKey: 'create',
    operations: [{
      itemId: 'create',
      kind: 'create_agent',
      agent: {
        id: 'agent_coder',
        name: 'Coder',
        description: 'Writes code.',
        requestedHandle: 'coder',
        editPolicy: 'all_workspace_members',
        instructions: 'Write code.',
        enabled: true,
        skills: [],
        mcpServers: [],
        apiConnections: [],
        repositories: [],
      },
    }],
  });
  coordinator.record({
    ok: true,
    result: {
      operationId: 'management_create_coder',
      idempotencyKey: 'create',
      status: 'completed',
      outcomes: [{
        itemId: 'create',
        operationKind: 'create_agent',
        disposition: 'applied',
        changed: [{ kind: 'agent', id: 'agent_coder', revision: 1 }],
      }],
      effectiveRevision: 'rev_1',
      activation: 'next_turn',
    },
  });
  coordinator.recordFollowOn({
    ok: false,
    error: { code: 'revision_conflict', message: 'The target revision changed.' },
  });
  const intent = coordinator.recordFollowOn({
    ok: true,
    result: {
      proposalId: 'proposal_repositories',
      status: 'pending',
      presentation: { slack: 'Proposed changes Coder — Repositories. Reply `approve` to continue.' },
    },
  });
  assert.ok(intent);
  const text = formatManagementSetupReceipt({
    kind: 'agent_created_welcome',
    creationOperationId: 'management_create_coder',
    agentId: 'agent_coder',
    agentName: 'Coder',
    agentHandle: 'coder',
    requesterMembershipId: 'membership_coder',
    surface: 'channel',
    persona: { name: 'Coder' },
    publication: { status: 'complete', incomplete: [] },
    followOnNotices: intent.followOnNotices,
    viewAgentUrl: 'https://example.test/admin/agents/agent_coder',
  });
  assert.doesNotMatch(text, /target revision/i);
  assert.doesNotMatch(text, /follow-on change failed/);
  assert.match(text, /Proposed changes Coder — Repositories/);
});

test('source-Channel-only partial creation still posts with the Agent persona and caveat', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const record: ManagementReceiptOutboxRecord = {
    outboxId: 'agent_welcome_partial',
    operationId: 'management_agent_welcome_partial',
    destination: {
      kind: 'thread',
      workspaceId: 'T_WELCOME',
      channelId: 'C_WELCOME',
      threadTs: '1800000000.000100',
    },
    receipt: {
      kind: 'agent_created_welcome',
      creationOperationId: 'management_agent_welcome_partial',
      agentId: 'agent_deck_partial',
      agentName: 'Deck',
      agentHandle: 'deck',
      requesterMembershipId: 'membership_welcome',
      surface: 'channel',
      persona: { name: 'Deck', avatarUrl: 'https://example.test/deck-avatar.png' },
      publication: { status: 'partial', incomplete: ['source_channel'] },
      connectorActions: [{
        presetId: 'google-slides',
        label: 'Google Slides',
        setupOperationId: 'setup_slides',
        setupUrl: 'https://example.test/setup/slides#setup=secret',
      }],
      viewAgentUrl: 'https://example.test/admin/agents/agent_deck_partial',
    },
    status: 'delivering',
    attempts: 1,
    nextAttemptAt: 1_800_000_000_000,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  };
  const delivered: Array<{ persona: string }> = [];
  await deliverManagementReceiptToSlack(record, {
    identity: { async listExternalIdentities() { return []; } },
    resolveInstallation: async (workspaceId) => ({
      workspaceId,
      transportMode: 'direct',
      sharedAppReads: false,
      botUserId: 'U_BOT',
      client: {
        chat: {
          async postMessage(input: Record<string, unknown>) {
            calls.push(input);
            return { ok: true, ts: '1800000000.000600' };
          },
        },
      } as unknown as WebClient,
    }),
    onDelivered: async (_record, delivery) => { delivered.push(delivery); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.username, 'Deck');
  assert.equal(calls[0]?.icon_url, 'https://example.test/deck-avatar.png');
  assert.match(
    String(calls[0]?.text),
    /I’m not in this Channel yet, so people here can’t mention me\. Open View Agent to add me\./,
  );
  assert.match(String(calls[0]?.text), /\|Connect Google Slides>/);
  assert.ok(String(calls[0]?.text).endsWith(
    '<https://example.test/admin/agents/agent_deck_partial|View Agent>',
  ));
  assert.deepEqual(delivered.map(({ persona }) => persona), ['agent']);
});

const SUPPORT_WELCOME: ManagementAgentCreatedWelcome = {
  kind: 'agent_created_welcome',
  creationOperationId: 'management_support_welcome',
  agentId: 'agent_support',
  agentName: 'Support',
  agentHandle: 'support',
  requesterMembershipId: 'membership_support',
  surface: 'channel',
  persona: { name: 'Support' },
  publication: { status: 'complete', incomplete: [] },
  viewAgentUrl: 'https://example.test/admin/agents/agent_support',
};
const SUPPORT_VIEW_AGENT = '<https://example.test/admin/agents/agent_support|View Agent>';
const { viewAgentUrl: _viewAgentUrl, ...SUPPORT_WELCOME_WITHOUT_VIEW_AGENT } = SUPPORT_WELCOME;

async function postedAgentWelcome(
  receipt: ManagementAgentCreatedWelcome,
  options: { refusePersona?: boolean } = {},
): Promise<{ text: string; persona: 'agent' | 'chickpea' }> {
  const calls: Array<Record<string, unknown>> = [];
  await deliverManagementReceiptToSlack({
    outboxId: `agent_welcome_${receipt.creationOperationId}`,
    operationId: receipt.creationOperationId!,
    destination: {
      kind: 'thread',
      workspaceId: 'T_WELCOME',
      channelId: 'C_WELCOME',
      threadTs: '1800000000.000100',
    },
    receipt,
    status: 'delivering',
    attempts: 1,
    nextAttemptAt: 1_800_000_000_000,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  }, {
    identity: { async listExternalIdentities() { return []; } },
    resolveInstallation: async (workspaceId) => ({
      workspaceId,
      transportMode: 'direct',
      sharedAppReads: false,
      botUserId: 'U_BOT',
      client: {
        chat: {
          async postMessage(input: Record<string, unknown>) {
            calls.push(input);
            if (options.refusePersona && input.username) {
              throw new SlackTransportError('chat.postMessage', 'missing_scope');
            }
            return { ok: true, ts: `1800000000.00070${calls.length}` };
          },
        },
      } as unknown as WebClient,
    }),
  });
  const posted = calls.at(-1)!;
  return {
    text: String(posted.text),
    persona: posted.username === undefined ? 'chickpea' : 'agent',
  };
}

test('Agent welcomes say in plain words what happened to the handle and the Channel', async () => {
  const cases: Array<{
    name: string;
    receipt: ManagementAgentCreatedWelcome;
    refusePersona?: boolean;
    persona: 'agent' | 'chickpea';
    paragraphs: string[];
  }> = [
    {
      name: 'taken handle in the Agent persona',
      receipt: { ...SUPPORT_WELCOME, agentHandle: 'support-team', takenHandle: 'support' },
      persona: 'agent',
      paragraphs: [
        'Hi — I’m *Support* (@support-team).',
        '@support was already taken in this Slack workspace, so my handle is @support-team. You can change it any time from View Agent.',
        SUPPORT_VIEW_AGENT,
      ],
    },
    {
      name: 'Channel grant incomplete in the Agent persona',
      receipt: { ...SUPPORT_WELCOME, publication: { status: 'partial', incomplete: ['source_channel'] } },
      persona: 'agent',
      paragraphs: [
        'Hi — I’m *Support* (@support).',
        'I’m not in this Channel yet, so people here can’t mention me. Open View Agent to add me.',
        SUPPORT_VIEW_AGENT,
      ],
    },
    {
      name: 'Channel grant incomplete without a View Agent link',
      receipt: {
        ...SUPPORT_WELCOME_WITHOUT_VIEW_AGENT,
        publication: { status: 'partial', incomplete: ['source_channel'] },
      },
      persona: 'agent',
      paragraphs: [
        'Hi — I’m *Support* (@support).',
        'I’m not in this Channel yet, so people here can’t mention me.',
        'Tell me what you’d like to work on first.',
      ],
    },
    {
      name: 'created from a group DM',
      receipt: { ...SUPPORT_WELCOME_WITHOUT_VIEW_AGENT, surface: 'direct' },
      persona: 'agent',
      paragraphs: [
        'Hi — I’m *Support* (@support).',
        'Only Agents everyone in this workspace can use answer in group DMs. Once I’m in a public Channel, mention me here. Until then, you can message me directly.',
      ],
    },
    {
      name: 'created from a group DM when Slack refuses the Agent persona',
      receipt: { ...SUPPORT_WELCOME_WITHOUT_VIEW_AGENT, surface: 'direct' },
      refusePersona: true,
      persona: 'chickpea',
      paragraphs: [
        'I created *Support* (@support). Slack wouldn’t let me post its welcome as Support, so I’m posting it here. Only Agents everyone in this workspace can use answer in group DMs. Once it’s in a public Channel, mention it here.',
      ],
    },
    {
      name: 'handle not published',
      receipt: { ...SUPPORT_WELCOME, publication: { status: 'partial', incomplete: ['slack_presence'] } },
      persona: 'chickpea',
      paragraphs: [
        'I created *Support*, but Slack wouldn’t create its handle, @support, so people can’t mention it yet. Open View Agent to fix it.',
        SUPPORT_VIEW_AGENT,
      ],
    },
    {
      name: 'handle not published without a View Agent link',
      receipt: {
        ...SUPPORT_WELCOME_WITHOUT_VIEW_AGENT,
        publication: { status: 'partial', incomplete: ['slack_presence'] },
      },
      persona: 'chickpea',
      paragraphs: [
        'I created *Support*, but Slack wouldn’t create its handle, @support, so people can’t mention it yet.',
      ],
    },
    {
      name: 'Channel grant incomplete after Slack refused the persona',
      receipt: { ...SUPPORT_WELCOME, publication: { status: 'partial', incomplete: ['source_channel'] } },
      refusePersona: true,
      persona: 'chickpea',
      paragraphs: [
        'I created *Support* (@support), but I couldn’t add it to this Channel yet, so people here can’t mention it. Open View Agent to add it.',
        SUPPORT_VIEW_AGENT,
      ],
    },
    {
      name: 'handle and Channel grant both incomplete',
      receipt: {
        ...SUPPORT_WELCOME,
        publication: { status: 'partial', incomplete: ['slack_presence', 'source_channel'] },
      },
      persona: 'chickpea',
      paragraphs: [
        'I created *Support*, but Slack wouldn’t create its handle, @support, and I couldn’t add it to this Channel. People can’t mention it until that’s fixed. Open View Agent to fix it.',
        SUPPORT_VIEW_AGENT,
      ],
    },
    {
      name: 'Slack refused the persona with nothing incomplete',
      receipt: SUPPORT_WELCOME,
      refusePersona: true,
      persona: 'chickpea',
      paragraphs: [
        'I created *Support* (@support). Slack wouldn’t let me post its welcome as Support, so I’m posting it here. Mention @support to talk to it.',
        SUPPORT_VIEW_AGENT,
      ],
    },
    {
      name: 'taken handle after Slack refused the persona',
      receipt: { ...SUPPORT_WELCOME, agentHandle: 'support-team', takenHandle: 'support' },
      refusePersona: true,
      persona: 'chickpea',
      paragraphs: [
        'I created *Support* (@support-team). Slack wouldn’t let me post its welcome as Support, so I’m posting it here. Mention @support-team to talk to it.',
        '@support was already taken in this Slack workspace, so its handle is @support-team. You can change it any time from View Agent.',
        SUPPORT_VIEW_AGENT,
      ],
    },
  ];
  for (const scenario of cases) {
    const posted = await postedAgentWelcome(scenario.receipt, {
      refusePersona: scenario.refusePersona ?? false,
    });
    assert.equal(posted.persona, scenario.persona, scenario.name);
    assert.equal(posted.text, scenario.paragraphs.join('\n\n'), scenario.name);
    assert.doesNotMatch(posted.text, /identity|source-Channel/i, scenario.name);
  }
});

test('an acknowledged Agent welcome is not retried when post-delivery bookkeeping fails', async () => {
  const posts: unknown[] = [];
  const record: ManagementReceiptOutboxRecord = {
    outboxId: 'agent_welcome_bookkeeping_failure',
    operationId: 'management_agent_welcome_bookkeeping_failure',
    destination: {
      kind: 'thread',
      workspaceId: 'T_WELCOME',
      channelId: 'C_WELCOME',
      threadTs: '1800000000.000100',
    },
    receipt: {
      kind: 'agent_created_welcome',
      proposalId: 'proposal_welcome_bookkeeping_failure',
      agentId: 'agent_paid_marketing',
      agentName: 'Paid Marketing',
      agentDescription: 'Helps optimize Google Ads.',
      requesterMembershipId: 'membership_welcome',
      surface: 'channel',
      persona: { name: 'Paid Marketing' },
      setupUrl: 'https://example.test/admin/agents/agent_paid_marketing',
    },
    status: 'delivering',
    attempts: 1,
    nextAttemptAt: 1_800_000_000_000,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  };

  const result = await deliverManagementReceiptToSlack(record, {
    identity: { async listExternalIdentities() { return []; } },
    resolveInstallation: async (workspaceId) => ({
      workspaceId,
      transportMode: 'direct',
      sharedAppReads: false,
      botUserId: 'U_BOT',
      client: {
        chat: {
          async postMessage(input: unknown) {
            posts.push(input);
            return { ok: true, ts: '1800000000.000500' };
          },
        },
      } as unknown as WebClient,
    }),
    async onDelivered() {
      throw new Error('route write failed after Slack acknowledgement');
    },
  });

  assert.equal(posts.length, 1);
  assert.match(
    String((posts[0] as { text?: string }).text),
    /<https:\/\/example\.test\/admin\/agents\/agent_paid_marketing\|View Agent>/,
  );
  assert.equal(result.deliveryRef, 'slack:C_WELCOME:1800000000.000500');
});

const INSTALLER_INTRODUCTION = [
  'Hi, I’m *Chickpea*. I set up AI Agents for your team, right here in Slack.',
  'Each Agent has one job, like answering support questions or drafting weekly updates. Tell me what you need, and I’ll create the Agent, connect its tools, and add it to the right channels.',
  'What would you like your first Agent to help with?',
].join('\n\n');

test('Chickpea introduction opens one Slack DM and ends with a question the person answers', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const record: ManagementReceiptOutboxRecord = {
    outboxId: 'chickpea_intro_org_user',
    operationId: 'chickpea_intro_org_user',
    destination: { kind: 'slack_dm', workspaceId: 'T_INTRO', slackUserId: 'U_INTRO' },
    receipt: { kind: 'chickpea_introduction', trigger: 'first_owner' },
    status: 'delivering',
    attempts: 1,
    nextAttemptAt: 1_800_000_000_000,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  };
  const result = await deliverManagementReceiptToSlack(record, {
    identity: {
      async listExternalIdentities() { return []; },
      async resolveSlackIdentity() {
        return {
          user: { id: 'user_intro' },
          membership: { id: 'membership_intro', organizationId: 'org_intro', status: 'active' },
          binding: { slackTeamId: 'T_INTRO', slackUserId: 'U_INTRO' },
        } as Awaited<ReturnType<import('../src/identity/types.ts').IdentityStore['resolveSlackIdentity']>>;
      },
    },
    resolveInstallation: async (workspaceId) => ({
      workspaceId,
      transportMode: 'direct',
      sharedAppReads: false,
      botUserId: 'U_BOT',
      client: {
        conversations: {
          async open(input: Record<string, unknown>) {
            calls.push(input);
            return { ok: true, channel: { id: 'D_INTRO' } };
          },
        },
        chat: {
          async postMessage(input: Record<string, unknown>) {
            calls.push(input);
            return { ok: true, ts: '1800000000.000400' };
          },
        },
      } as unknown as WebClient,
    }),
  });
  assert.deepEqual(calls[0], { users: 'U_INTRO' });
  assert.equal(calls[1]?.channel, 'D_INTRO');
  assert.equal(calls[1]?.text, INSTALLER_INTRODUCTION);
  assert.equal(result.deliveryRef, 'slack:D_INTRO:1800000000.000400');
});

const SUPPORT_DESK: ChickpeaIntroductionAgent = {
  name: 'Support Desk',
  handle: 'support-desk',
  purpose: 'Answers order, shipping and returns questions.',
  channelId: 'C0123',
};
const ONBOARDING_GUIDE: ChickpeaIntroductionAgent = {
  name: 'Onboarding Guide',
  handle: 'onboarding-guide',
  purpose: 'Helps new teammates find the right Channel and person.',
};
const JOINER_CLOSE = 'Mention an Agent in its Channel, or press Message next to it on my Home tab to talk to it privately. To set up a new Agent for work you repeat, tell me what it should do.';

function introduction(
  trigger: 'first_owner' | 'first_interaction',
  usable?: { agents: ChickpeaIntroductionAgent[]; more: number },
): string {
  return formatManagementSetupReceipt({ kind: 'chickpea_introduction', trigger, ...(usable ? { usable } : {}) });
}

test('Chickpea introduction fits the person: installer, teammate with Agents, with none, or unknown', () => {
  assert.equal(introduction('first_owner'), INSTALLER_INTRODUCTION);
  assert.equal(
    introduction('first_owner', { agents: [SUPPORT_DESK], more: 0 }),
    INSTALLER_INTRODUCTION,
    'the installer keeps today’s text, whatever was stored with it',
  );
  assert.equal(introduction('first_interaction', { agents: [SUPPORT_DESK, ONBOARDING_GUIDE], more: 3 }), [
    'Hi, I’m *Chickpea*. Your team uses me to set up AI Agents here in Slack. You can already use these:',
    [
      '• *Support Desk* @support-desk in <#C0123>: Answers order, shipping and returns questions.',
      '• *Onboarding Guide* @onboarding-guide: Helps new teammates find the right Channel and person.',
      'Plus 3 more on my Home tab.',
    ].join('\n'),
    JOINER_CLOSE,
  ].join('\n\n'));
  assert.equal(introduction('first_interaction', { agents: [], more: 0 }), [
    'Hi, I’m *Chickpea*. I set up AI Agents for your team, right here in Slack.',
    'Each Agent has one job, like answering support questions or drafting weekly updates. None are set up for you yet. Tell me about a task you do every week, and I’ll set up an Agent for it.',
  ].join('\n\n'));
  assert.equal(introduction('first_interaction'), [
    'Hi, I’m *Chickpea*. Your team uses me to set up AI Agents here in Slack.',
    'My Home tab lists the Agents you can use. To set up a new one, tell me what it should do.',
  ].join('\n\n'), 'a welcome claimed without a snapshot says nothing it cannot know');
});

test('Chickpea introduction lists at most five Agents and counts the rest, with no more line when none are left', () => {
  const agents = Array.from({ length: 6 }, (_, index) => ({ name: `Agent ${index + 1}` }));
  const listed = introduction('first_interaction', { agents, more: 2 }).split('\n\n')[1]!.split('\n');
  assert.deepEqual(listed, [
    '• *Agent 1*', '• *Agent 2*', '• *Agent 3*', '• *Agent 4*', '• *Agent 5*',
    'Plus 3 more on my Home tab.',
  ]);
  const exact = introduction('first_interaction', { agents: [{ name: 'Support Desk' }], more: 0 });
  assert.equal(exact.split('\n\n')[1], '• *Support Desk*', 'only the name when nothing else is known');
  assert.doesNotMatch(exact, /Plus|more on my Home tab/);
});

test('Chickpea introduction renders user-entered Agent text inert and links only a real Channel id', () => {
  const text = introduction('first_interaction', {
    agents: [
      {
        name: '*Boss* <!channel>\nnow',
        handle: '<@U999>',
        purpose: 'Pings <!channel> and <@U999> about *everything*\n> quoted',
        channelId: '<!channel>',
      },
      { name: 'Lowercase Channel', channelId: 'c0123' },
      { name: 'Direct message', channelId: 'D0123' },
      { name: 'Private group', channelId: 'G0456' },
    ],
    more: 0,
  });
  const lines = text.split('\n\n')[1]!.split('\n');
  assert.deepEqual(lines, [
    '• *Boss &lt;!channel&gt; now* @&lt;@U999&gt;: Pings &lt;!channel&gt; and &lt;@U999&gt; about everything &gt; quoted',
    '• *Lowercase Channel*',
    '• *Direct message*',
    '• *Private group* in <#G0456>',
  ]);
  assert.doesNotMatch(text, /<!channel>|<@U999>/);
});

test('Chickpea introduction lists an Agent whose name is only formatting by its handle', () => {
  const lines = introduction('first_interaction', {
    agents: [{ name: '***', handle: 'support-desk' }, { name: '__' }],
    more: 0,
  }).split('\n\n')[1]!.split('\n');
  assert.deepEqual(lines, ['• @support-desk', '• An Agent']);
});

// Defect caught: @sales_ops shown as @salesops, a handle nobody has.
test('Chickpea introduction keeps the underscores inside an Agent handle', () => {
  const lines = introduction('first_interaction', {
    agents: [{ name: 'Sales Ops', handle: 'sales_ops' }, { name: 'Edge handle', handle: '_edge_' }],
    more: 0,
  }).split('\n\n')[1]!.split('\n');
  assert.deepEqual(lines, [
    '• *Sales Ops* @sales_ops',
    '• *Edge handle* @edge',
  ], 'an underscore at either end could open italics, so it is still removed');
});

test('durable action state repairs one DM reaction and keeps Channel success reply-owned', async () => {
  const management = new SqliteManagementStore(':memory:');
  const routines = new SqliteRoutineStore(':memory:', () => 1_800_000_000_000);
  const reserve = async (actionId: string, conversationKind: 'im' | 'channel') => {
    await routines.reserveScheduleAction({
      actionId,
      actionDigest: actionId.endsWith('dm') ? 'a'.repeat(64) : 'b'.repeat(64),
      requestOperationId: `management_${actionId}`,
      workspaceId: 'T_ACK',
      actorUserId: 'U_MEMBER',
      actorMembershipId: 'membership_ack',
      agentId: 'agent_sprout',
      conversationKind,
      channelId: conversationKind === 'im' ? 'D_ACK' : 'C_ACK',
      threadTs: '1800000000.000100',
      messageTs: '1800000000.000200',
      at: 1_800_000_000_000,
    });
    const claim = await routines.claimScheduleAction({
      actionId,
      owner: 'foreground',
      at: 1_800_000_000_000,
      leaseUntil: 1_800_000_030_000,
    });
    assert.equal(claim.outcome, 'claimed');
    await routines.settleScheduleAction({
      actionId,
      owner: 'foreground',
      expectedAttempt: 1,
      result: {
        outcome: 'applied',
        effect: 'saved',
        routineId: `routine_${conversationKind}`,
        routineVersion: 1,
      },
      at: 1_800_000_000_001,
    });
  };
  try {
    await reserve('rsaction_receipt_dm', 'im');
    await reserve('rsaction_receipt_channel', 'channel');
    assert.equal(await reconcileScheduleActionReceipts({
      routines,
      management,
      at: 1_800_000_000_002,
    }), 2);

    const dm = await management.getOutboxForOperation('rsaction_receipt_dm');
    assert.equal(dm?.destination.kind, 'reaction');
    assert.deepEqual(dm?.receipt, {
      kind: 'schedule_action',
      transition: 'applied',
      emojiName: 'white_check_mark',
    });
    assert.equal(await management.getOutboxForOperation('rsaction_receipt_channel'), undefined);
    assert.deepEqual(await routines.listScheduleActionsNeedingReceipts(10), []);
    assert.equal(await reconcileScheduleActionReceipts({
      routines,
      management,
      at: 1_800_000_000_003,
    }), 0);
  } finally {
    management.close();
    routines.close();
  }
});

test('recovered DM and Channel actions post one terminal thread outcome after a pending receipt', async () => {
  const management = new SqliteManagementStore(':memory:');
  const routines = new SqliteRoutineStore(':memory:', () => 1_800_000_000_000);
  const reservePending = async (
    actionId: string,
    conversationKind: 'im' | 'channel',
    digestCharacter: string,
  ) => {
    await routines.reserveScheduleAction({
      actionId,
      actionDigest: digestCharacter.repeat(64),
      requestOperationId: `management_${actionId}`,
      workspaceId: 'T_ACK',
      actorUserId: 'U_MEMBER',
      actorMembershipId: 'membership_ack',
      agentId: 'agent_sprout',
      conversationKind,
      channelId: conversationKind === 'im' ? 'D_ACK' : 'C_ACK',
      threadTs: '1800000000.000100',
      messageTs: '1800000000.000200',
      at: 1_800_000_000_000,
    });
    const claim = await routines.claimScheduleAction({
      actionId,
      owner: 'foreground',
      at: 1_800_000_000_000,
      leaseUntil: 1_800_000_030_000,
    });
    assert.equal(claim.outcome, 'claimed');
  };
  try {
    await reservePending('rsaction_recovered_dm', 'im', 'c');
    await reservePending('rsaction_recovered_channel', 'channel', 'd');

    assert.equal(await reconcileScheduleActionReceipts({
      routines,
      management,
      at: 1_800_000_000_001,
    }), 2);
    for (const actionId of ['rsaction_recovered_dm', 'rsaction_recovered_channel']) {
      const pending = await management.getOutboxForOperation(actionId);
      assert.equal(pending?.destination.kind, 'thread');
      assert.deepEqual(pending?.receipt, {
        kind: 'schedule_action',
        transition: 'pending',
      });
      await routines.settleScheduleAction({
        actionId,
        owner: 'foreground',
        expectedAttempt: 1,
        result: {
          outcome: 'applied',
          effect: 'saved',
          routineId: `routine_${actionId}`,
          routineVersion: 1,
        },
        at: 1_800_000_000_002,
      });
    }

    assert.equal(await reconcileScheduleActionReceipts({
      routines,
      management,
      at: 1_800_000_000_003,
    }), 2);
    for (const actionId of ['rsaction_recovered_dm', 'rsaction_recovered_channel']) {
      const terminal = await management.getOutboxForOperation(actionId);
      assert.equal(terminal?.destination.kind, 'thread');
      assert.deepEqual(terminal?.receipt, {
        kind: 'schedule_action',
        transition: 'applied',
      });
      assert.equal(
        formatManagementSetupReceipt(terminal!.receipt),
        '✅ That scheduled-work action completed.',
      );
    }
    assert.equal(await reconcileScheduleActionReceipts({
      routines,
      management,
      at: 1_800_000_000_004,
    }), 0);
    assert.deepEqual(await routines.listScheduleActionsNeedingReceipts(10), []);
  } finally {
    management.close();
    routines.close();
  }
});

test('a recovered applied receipt states that non-active scheduled work will not run', async () => {
  const management = new SqliteManagementStore(':memory:');
  const routines = new SqliteRoutineStore(':memory:', () => 1_800_000_000_000);
  const actionId = 'rsaction_recovered_paused';
  try {
    await routines.reserveScheduleAction({
      actionId,
      actionDigest: 'f'.repeat(64),
      requestOperationId: `management_${actionId}`,
      workspaceId: 'T_ACK',
      actorUserId: 'U_MEMBER',
      actorMembershipId: 'membership_ack',
      agentId: 'agent_sprout',
      conversationKind: 'im',
      channelId: 'D_ACK',
      threadTs: '1800000000.000100',
      messageTs: '1800000000.000200',
      at: 1_800_000_000_000,
    });
    const claim = await routines.claimScheduleAction({
      actionId,
      owner: 'foreground',
      at: 1_800_000_000_000,
      leaseUntil: 1_800_000_030_000,
    });
    assert.equal(claim.outcome, 'claimed');
    assert.equal(await reconcileScheduleActionReceipts({
      routines,
      management,
      at: 1_800_000_000_001,
    }), 1);
    await routines.settleScheduleAction({
      actionId,
      owner: 'foreground',
      expectedAttempt: 1,
      result: {
        outcome: 'applied',
        effect: 'saved',
        routineId: 'routine_recovered_paused',
        routineVersion: 1,
        safeState: 'paused',
      },
      at: 1_800_000_000_002,
    });

    assert.equal(await reconcileScheduleActionReceipts({
      routines,
      management,
      at: 1_800_000_000_003,
    }), 1);
    const terminal = await management.getOutboxForOperation(actionId);
    assert.deepEqual(terminal?.receipt, {
      kind: 'schedule_action',
      transition: 'applied',
      safeState: 'paused',
    });
    assert.equal(
      formatManagementSetupReceipt(terminal!.receipt),
      '✅ That scheduled-work action completed. The affected schedule is paused, so it will not run.',
    );
  } finally {
    management.close();
    routines.close();
  }
});

test('one receipt marker conflict does not block the next schedule action', async () => {
  const action = (actionId: string): RoutineScheduleAction => ({
    actionId,
    actionDigest: actionId === 'rsaction_conflict_first' ? 'a'.repeat(64) : 'b'.repeat(64),
    requestOperationId: `management_${actionId}`,
    workspaceId: 'T_ACK',
    actorUserId: 'U_MEMBER',
    actorMembershipId: 'membership_ack',
    agentId: 'agent_sprout',
    conversationKind: 'im',
    channelId: 'D_ACK',
    threadTs: '1800000000.000100',
    messageTs: '1800000000.000200',
    status: 'pending',
    leaseOwner: 'foreground',
    leaseUntil: 1_800_000_030_000,
    attempts: 1,
    nextAttemptAt: 1_800_000_000_000,
    result: null,
    pendingReceiptQueuedAt: null,
    terminalReceiptQueuedAt: null,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  });
  const actions = [action('rsaction_conflict_first'), action('rsaction_conflict_second')];
  const marked: string[] = [];
  const outboxes: ManagementReceiptOutboxRecord[] = [];

  assert.equal(await reconcileScheduleActionReceipts({
    routines: {
      async listScheduleActionsNeedingReceipts() { return actions; },
      async markScheduleActionReceiptQueued(input) {
        marked.push(input.actionId);
        if (input.actionId === actions[0]!.actionId) {
          throw new RoutineStateError(
            'routine_schedule_action_conflict',
            'The action transitioned before its receipt marker was saved.',
          );
        }
        return actions[1]!;
      },
    },
    management: {
      async putOutbox(record) {
        outboxes.push(record);
        return record;
      },
    },
    at: 1_800_000_000_001,
  }), 1);
  assert.deepEqual(marked, ['rsaction_conflict_first', 'rsaction_conflict_second']);
  assert.deepEqual(outboxes.map(({ operationId }) => operationId), [
    'rsaction_conflict_first',
    'rsaction_conflict_second',
  ]);
});

test('receipt reconciliation does not swallow unrelated routine errors', async () => {
  const action: RoutineScheduleAction = {
    actionId: 'rsaction_invalid_marker',
    actionDigest: 'c'.repeat(64),
    requestOperationId: 'management_rsaction_invalid_marker',
    workspaceId: 'T_ACK',
    actorUserId: 'U_MEMBER',
    actorMembershipId: 'membership_ack',
    agentId: 'agent_sprout',
    conversationKind: 'im',
    channelId: 'D_ACK',
    threadTs: '1800000000.000100',
    messageTs: '1800000000.000200',
    status: 'pending',
    leaseOwner: 'foreground',
    leaseUntil: 1_800_000_030_000,
    attempts: 1,
    nextAttemptAt: 1_800_000_000_000,
    result: null,
    pendingReceiptQueuedAt: null,
    terminalReceiptQueuedAt: null,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  };
  await assert.rejects(reconcileScheduleActionReceipts({
    routines: {
      async listScheduleActionsNeedingReceipts() { return [action]; },
      async markScheduleActionReceiptQueued() {
        throw new RoutineStateError('routine_schedule_action_invalid', 'Invalid receipt marker.');
      },
    },
    management: { async putOutbox(record) { return record; } },
    at: 1_800_000_000_001,
  }), (error: unknown) =>
    error instanceof RoutineStateError && error.code === 'routine_schedule_action_invalid');
});

test('failed action receipts retain the proven safe state and use action-neutral wording', async () => {
  const management = new SqliteManagementStore(':memory:');
  const routines = new SqliteRoutineStore(':memory:', () => 1_800_000_000_000);
  const actionId = 'rsaction_failed_safe_state';
  try {
    await routines.reserveScheduleAction({
      actionId,
      actionDigest: 'e'.repeat(64),
      requestOperationId: `management_${actionId}`,
      workspaceId: 'T_ACK',
      actorUserId: 'U_MEMBER',
      actorMembershipId: 'membership_ack',
      agentId: 'agent_sprout',
      conversationKind: 'im',
      channelId: 'D_ACK',
      threadTs: '1800000000.000100',
      messageTs: '1800000000.000200',
      at: 1_800_000_000_000,
    });
    const claim = await routines.claimScheduleAction({
      actionId,
      owner: 'foreground',
      at: 1_800_000_000_000,
      leaseUntil: 1_800_000_030_000,
    });
    assert.equal(claim.outcome, 'claimed');
    await routines.settleScheduleAction({
      actionId,
      owner: 'foreground',
      expectedAttempt: 1,
      result: {
        outcome: 'failed',
        code: 'schedule_authority_missing',
        routineId: 'routine_safe_state',
        safeState: 'paused',
      },
      at: 1_800_000_000_001,
    });

    assert.equal(await reconcileScheduleActionReceipts({
      routines,
      management,
      at: 1_800_000_000_002,
    }), 1);
    const failed = await management.getOutboxForOperation(actionId);
    assert.deepEqual(failed?.receipt, {
      kind: 'schedule_action',
      transition: 'failed',
      code: 'schedule_authority_missing',
      safeState: 'paused',
    });
    assert.equal(
      formatManagementSetupReceipt(failed!.receipt),
      'I couldn’t complete that scheduled-work action because its Agent authority is unavailable. The affected schedule is paused, so it will not run.',
    );
    assert.equal(
      formatManagementSetupReceipt({
        kind: 'schedule_action',
        transition: 'failed',
        code: 'schedule_internal_failure',
      }),
      'I couldn’t complete that scheduled-work action.',
    );
  } finally {
    management.close();
    routines.close();
  }
});
