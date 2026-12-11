import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admitSlackTurn } from '../src/channels/slack-admission.ts';
import type { SlackTurnAdmission } from '../src/channels/slack-admission-contract.ts';
import { closeNodeStateStores, resolveStores, type AppStores } from '../src/config/state-backend.ts';
import type { TurnJob } from '../src/config/state-rpc.ts';
import type { GatewayDeploymentClient } from '../src/slack/gateway/client.ts';
import { createGatewaySlackWebClient } from '../src/slack/gateway/web-client.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const OWNER = {
  id: 'U1', team_id: 'T1', name: 'Owner', deleted: false, is_bot: false, is_app_user: false,
  is_restricted: false, is_ultra_restricted: false, is_stranger: false,
};

interface Fixture {
  stores: AppStores;
  enqueued: TurnJob[];
  /** One admission of `turn` as a caller that is not Slack ingress makes it. */
  admission(turn: NormalizedSlackTurn, overrides?: Partial<SlackTurnAdmission>): Promise<SlackTurnAdmission>;
}

async function withAdmissionFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const envKeys = ['TAG_DB_PATH', 'SLACK_STATE_DB_PATH', 'CHICKPEA_AUTH_DB_PATH'] as const;
  const previousEnv = envKeys.map((key) => process.env[key]);
  for (const key of envKeys) process.env[key] = ':memory:';
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  closeNodeStateStores();
  const stores = resolveStores();
  try {
    const owner = await createSlackOwner(stores.identity, { teamId: 'T1', userId: 'U1' });
    await stores.config.createAgent({
      id: 'agent_support', name: 'support', instructions: '', enabled: true, lifecycle: 'active',
      model: 'local-stub/admission-core',
      creatorMembershipId: owner.membership.id, editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active',
        health: 'healthy', userGroupId: 'SSUPPORT',
        avatar: { kind: 'generated', revision: 1, seed: 'support' },
      },
    });
    await stores.config.ensureWorkspaceInstallation({
      workspaceId: 'T1', transportMode: 'gateway', appId: 'A1', botUserId: 'UBOT',
      gatewayBindingId: 'binding1',
    });
    const gateway = {
      workspaceId: 'T1',
      async call(operation: string) {
        if (operation === 'users.info') return { user: OWNER };
        if (operation === 'conversations.info') return { channel: { id: 'D1', is_im: true, user: 'U1' } };
        if (operation === 'users.conversations') return { channels: [] };
        throw new Error(`Unexpected gateway operation: ${operation}`);
      },
    } as unknown as GatewayDeploymentClient;
    const enqueued: TurnJob[] = [];
    // The Worker target queues through the execution's port, so no turn runs here.
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true, value: { userAgent: 'Cloudflare-Workers' },
    });
    await run({
      stores,
      enqueued,
      admission: async (turn, overrides) => {
        const installation = await stores.config.getWorkspaceInstallation('T1');
        assert.ok(installation);
        return {
          turn,
          eventId: turn.eventId,
          files: undefined,
          installation,
          stores,
          credentials: { connectionRevision: null } as SlackTurnAdmission['credentials'],
          botUserId: 'UBOT',
          siblingBotUserIds: [],
          appBots: [],
          threadRoute: (channelId, threadTs) => stores.config.getAgentThreadRoute('T1', channelId, threadTs),
          platformEnv: undefined,
          execution: {
            transport: createGatewaySlackTransport(gateway),
            client: createGatewaySlackWebClient(gateway),
            botUserId: 'UBOT',
            stores,
            enqueueTurn: async (job) => {
              enqueued.push(job);
              return { ok: true, value: null };
            },
          },
          ui: undefined,
          ask: undefined,
          admitCoAddressedTurns: async () => undefined,
          ...overrides,
        };
      },
    });
  } finally {
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
    else Reflect.deleteProperty(globalThis, 'navigator');
    closeNodeStateStores();
    envKeys.forEach((key, index) => {
      if (previousEnv[index] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[index];
    });
  }
}

function dmTurn(ts: string, text: string, extra: Partial<NormalizedSlackTurn> = {}): NormalizedSlackTurn {
  return {
    workspaceId: 'T1', channelId: 'D1', eventId: `Ev${ts}`, text, userId: 'U1',
    messageTs: ts, threadTs: ts, source: 'dm_message', contextMode: 'thread', channelType: 'im',
    ...extra,
  };
}

test('a normalized turn admitted without a Slack delivery is queued once, and its redelivery is a duplicate', async () => {
  await withAdmissionFixture(async ({ stores, enqueued, admission }) => {
    const text = '<!subteam^SSUPPORT|@support> Hello there.';
    const outcome = await admitSlackTurn(await admission(dmTurn('5000.000100', text)));

    assert.equal(outcome.kind, 'admitted');
    assert.deepEqual(enqueued.map(({ id }) => id), ['msg:D1:5000.000100']);
    assert.deepEqual(outcome, {
      kind: 'admitted', turnJobId: 'msg:D1:5000.000100', runId: enqueued[0]?.runId,
    }, 'the outcome names the queued job and its Run');
    assert.ok(enqueued[0]?.runId, 'admitted canonically');
    assert.equal(enqueued[0]?.assignment.agentId, 'agent_support');
    assert.equal(enqueued[0]?.evtKey, 'evt:Ev5000.000100', 'the event claim is the caller\'s event id');

    assert.deepEqual(
      await admitSlackTurn(await admission(dmTurn('5000.000100', text))),
      { kind: 'duplicate' },
    );
    assert.equal(enqueued.length, 1, 'the redelivery queued nothing');
    assert.deepEqual((await stores.slackState.listPendingTurns!()).map(({ id }) => id), ['msg:D1:5000.000100']);
  });
});

test('a turn no Agent takes is not admitted, takes no claim, and queues nothing', async () => {
  await withAdmissionFixture(async ({ stores, enqueued, admission }) => {
    const reply = dmTurn('5100.000200', 'and another thing', {
      channelId: 'C1', channelType: 'channel', threadTs: '5100.000100', source: 'implicit_thread_reply',
    });
    assert.deepEqual(await admitSlackTurn(await admission(reply)), { kind: 'not_admitted' });
    assert.deepEqual(enqueued, []);
    assert.equal(await stores.slackState.claim('evt:Ev5100.000200'), true, 'its event claim was never taken');
  });
});

test('a trusted Agent target takes a turn that names no Agent, in a thread that Agent is part of', async () => {
  await withAdmissionFixture(async ({ enqueued, admission }) => {
    await admitSlackTurn(await admission(dmTurn('5200.000100', '<!subteam^SSUPPORT|@support> Hello there.')));
    const turn = dmTurn('5200.000200', 'What is our refund policy?', {
      threadTs: '5200.000100', source: 'agent_mention',
    });
    let fanOuts = 0;
    const outcome = await admitSlackTurn(await admission(turn, {
      ask: { kind: 'ask', turn, targetAgentId: 'agent_support', dmKnown: true },
      admitCoAddressedTurns: async () => { fanOuts += 1; },
    }));

    assert.equal(outcome.kind, 'admitted');
    assert.deepEqual(enqueued.map(({ id }) => id), ['msg:D1:5200.000100', 'msg:D1:5200.000200:ask-agent_support']);
    assert.equal(enqueued[1]?.assignment.agentId, 'agent_support');
    assert.equal(fanOuts, 1, 'admission asks its caller to admit the other addressed Agents');
  });
});
