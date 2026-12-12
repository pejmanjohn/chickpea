import assert from 'node:assert/strict';
import type { SlackTurnAdmission } from '../../src/channels/slack-admission-contract.ts';
import { closeNodeStateStores, resolveStores, type AppStores } from '../../src/config/state-backend.ts';
import type { TurnJob } from '../../src/config/state-rpc.ts';
import type { GatewayDeploymentClient } from '../../src/slack/gateway/client.ts';
import { createGatewaySlackWebClient } from '../../src/slack/gateway/web-client.ts';
import { createGatewaySlackTransport } from '../../src/slack/transport/gateway.ts';
import type { NormalizedSlackTurn } from '../../src/slack/types.ts';
import { createSlackOwner } from './slack-owner.ts';

const OWNER = {
  id: 'U1', team_id: 'T1', name: 'Owner', deleted: false, is_bot: false, is_app_user: false,
  is_restricted: false, is_ultra_restricted: false, is_stranger: false,
};

export interface AdmissionFixture {
  stores: AppStores;
  gateway: GatewayDeploymentClient;
  enqueued: TurnJob[];
  /** One admission of `turn` as a caller that is not Slack ingress makes it. */
  admission(turn: NormalizedSlackTurn, overrides?: Partial<SlackTurnAdmission>): Promise<SlackTurnAdmission>;
}

export async function withAdmissionFixture(
  run: (fixture: AdmissionFixture) => Promise<void>,
  /** A state database file, so every store reads one database as an installation's stores do. */
  options: { stateDbPath?: string } = {},
): Promise<void> {
  const envKeys = ['TAG_DB_PATH', 'SLACK_STATE_DB_PATH', 'CHICKPEA_AUTH_DB_PATH'] as const;
  const previousEnv = envKeys.map((key) => process.env[key]);
  for (const key of envKeys) process.env[key] = ':memory:';
  if (options.stateDbPath) process.env.SLACK_STATE_DB_PATH = options.stateDbPath;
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
      async loadBinding() {
        return { workspaceId: 'T1', appId: 'A1', botUserId: 'UBOT', bindingId: 'binding1' };
      },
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
      gateway,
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

export function dmTurn(ts: string, text: string, extra: Partial<NormalizedSlackTurn> = {}): NormalizedSlackTurn {
  return {
    workspaceId: 'T1', channelId: 'D1', eventId: `Ev${ts}`, text, userId: 'U1',
    messageTs: ts, threadTs: ts, source: 'dm_message', contextMode: 'thread', channelType: 'im',
    ...extra,
  };
}
