import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceEnv } from './fixtures/workspace-subscription.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { test } from 'node:test';
import { processGatewaySlackEnvelope } from '../src/channels/slack.ts';
import {
  createInstallationModelAccessResolver,
  frozenModelAccessGrant,
  modelAccessInstallationId,
} from '../src/config/installation-model-access.ts';
import {
  ModelCredentialRevisionError,
  revalidateModelCredentialAttribution,
} from '../src/config/model-credential-refs.ts';
import {
  deleteProviderApiKey,
  invalidateProviderKeyCache,
  saveProviderApiKey,
} from '../src/config/provider-keys.ts';
import { closeNodeStateStores, resolveStores } from '../src/config/state-backend.ts';
import type { GatewayDeploymentClient } from '../src/slack/gateway/client.ts';
import type { TurnJob } from '../src/slack/turn-job-types.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const OWNER = {
  id: 'U1', team_id: 'T1', name: 'Owner', deleted: false, is_bot: false, is_app_user: false,
  is_restricted: false, is_ultra_restricted: false, is_stranger: false,
};
const MODEL = 'openai/gpt-5.6-sol';

const profiles = [
  ['openai', MODEL, 'standalone'],
  ...(['anthropic', 'openrouter'] as const).flatMap(provider =>
    (['standalone', 'customer', 'platform'] as const).map(funding =>
      [provider, provider === 'anthropic' ? 'anthropic/claude-sonnet-5-5' : 'openrouter/moonshotai/kimi-k3', funding] as const)),
] as const;

for (const [provider, model, funding] of profiles) test(provider === 'openai'
  ? 'a key removed and saved again serves the next turn of an older thread; the turn in flight keeps refusing'
  : provider + ' ' + funding + ' starts credential attribution beside the routed Slack reads', async t => {
  const env = funding === 'standalone' ? undefined : scopeInstallationEnv({
    ...workspaceEnv, CHICKPEA_TENANCY: 'installation',
  }, { installationId: 'inst_admission' });
  const fundingCalls: string[] = [];
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES,
    funding: async id => { fundingCalls.push(id); return funding === 'platform' ? 'platform' : 'customer'; },
    admit: async () => 'admitted', charge: async () => {},
  });
  t.after(() => resetPlatformFundingForTests());
  const dir = mkdtempSync(join(tmpdir(), 'thread-credential-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbKeys = ['TAG_DB_PATH', 'SLACK_STATE_DB_PATH', 'CHICKPEA_AUTH_DB_PATH'] as const;
  const envKeys = [...dbKeys, 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'] as const;
  const previousEnv = envKeys.map((key) => process.env[key]);
  for (const key of dbKeys) process.env[key] = join(dir, 'state.db');
  // The key saved in Admin, not a deployment key, is the credential.
  for (const key of envKeys.slice(dbKeys.length)) delete process.env[key];
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  closeNodeStateStores();
  const calls: string[] = [];
  const stores = new Proxy(resolveStores(), {
    get(target, property, receiver) {
      const store = Reflect.get(target, property, receiver);
      if (!store || typeof store !== 'object') return store;
      return new Proxy(store, {
        get(object, key) {
          const fn = Reflect.get(object, key);
          if (typeof fn !== 'function') return fn;
          return (...args: unknown[]) => {
            calls.push(String(property) + '.' + String(key));
            return fn.apply(object, args);
          };
        },
      });
    },
  });
  try {
    const owner = await createSlackOwner(stores.identity, { teamId: 'T1', userId: 'U1' });
    await stores.config.createAgent({
      id: 'agent_support', name: 'support', instructions: '', enabled: true, lifecycle: 'active',
      model,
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
    await stores.config.putChannel({
      workspaceId: 'T1', channelId: 'C1', label: 'support', lifecycle: 'active',
    }, 0);
    await stores.config.putAgentChannelGrant({
      workspaceId: 'T1', channelId: 'C1', agentId: 'agent_support', status: 'active',
      createdByMembershipId: owner.membership.id, channelLabel: 'support',
      channelIsPrivate: false,
    }, 0, 'system');
    const binding = { workspaceId: 'T1', appId: 'A1', botUserId: 'UBOT', bindingId: 'binding1' };
    const channel = {
      id: 'C1', name: 'support', is_channel: true, is_private: false, is_member: true, is_archived: false,
    };
    const gateway = {
      workspaceId: 'T1',
      async loadBinding() { return binding; },
      async call(operation: string) {
        if (operation === 'users.info') return { user: OWNER };
        if (operation === 'conversations.info') return { channel };
        if (operation === 'conversations.members') return { members: ['U1', 'UBOT'] };
        if (operation === 'users.conversations') return { channels: [channel] };
        if (operation === 'chat.postMessage') return { ts: '1000.0001', channel: 'C1' };
        throw new Error(`Unexpected gateway operation: ${operation}`);
      },
    } as unknown as GatewayDeploymentClient;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true, value: { userAgent: 'Cloudflare-Workers' },
    });
    if (funding !== 'platform') await saveProviderApiKey(provider, 'stored-openai-key', env, stores.settings, stores.usage);
    const jobs: TurnJob[] = [];
    const mention = (ts: string, threadTs?: string) => processGatewaySlackEnvelope({
      workspaceId: 'T1', eventId: `Ev${ts}`, eventTime: Number(ts.split('.')[0]),
      event: {
        type: 'message', channel: 'C1', channel_type: 'channel', user: 'U1', ts,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        text: '<!subteam^SSUPPORT|@support> Hello there.',
      },
    }, env, gateway, {
      stores,
      enqueueTurn: async (job) => { jobs.push(job); return { ok: true, value: null }; },
    });

    calls.length = 0;
    assert.equal(await mention('3000.000100'), 'accepted');
    const attribution = funding === 'standalone'
      ? ['settings.getSetting', 'slackState.isActiveWork', 'settings.getSetting', 'management.getActiveChangeSetProposal',
        'settings.getSettings', 'identity.getAuthControl', 'snapshots.replace', 'usage.putCredential']
      : ['slackState.isActiveWork', 'settings.getSetting', ...(funding === 'customer'
        ? ['settings.readModelCredential', 'management.getActiveChangeSetProposal', 'usage.putCredential']
        : ['usage.putCredential', 'management.getActiveChangeSetProposal']), 'snapshots.replace'];
    assert.deepEqual(calls, [
      'config.getWorkspaceInstallation', 'identity.provisionSlackMember', 'config.listAgents',
      'config.listAgentChannelGrants', 'config.getAgentThreadRoute', 'config.putAgentThreadRoute', 'snapshots.get',
      'config.getWorkspaceModelDefault', 'settings.getSetting', 'settings.getSetting', 'config.getModelConnections',
      ...attribution, 'slackState.admitCanonical', 'config.putSlackPublicContext',
    ]);
    assert.deepEqual(fundingCalls, env ? ['inst_admission'] : []);
    assert.equal(jobs[0]?.assignment.modelRoute?.payer, funding === 'platform' ? 'platform-credit' : 'workspace-key');
    assert.equal(jobs[0]?.assignment.modelCredential?.providerId, provider);
    if (provider !== 'openai') return;
    const inFlight = jobs[0]?.assignment.modelCredential;
    assert.ok(inFlight);
    // An older thread's snapshot still carries its first turn's credential.
    const [root] = await stores.snapshots.listLiveRootsByAgent('agent_support');
    const snapshot = root && await stores.snapshots.get(root.threadKey);
    assert.ok(root && snapshot);
    await stores.snapshots.replace(root.threadKey, { ...snapshot, modelCredential: inFlight });

    await deleteProviderApiKey('openai', undefined, stores.settings, stores.usage);
    await saveProviderApiKey('openai', 'stored-openai-key', undefined, stores.settings, stores.usage);

    assert.equal(await mention('3001.000100', '3000.000100'), 'accepted');
    const next = jobs[1]?.assignment.modelCredential;
    assert.ok(next);
    assert.equal(next.credentialRefId, inFlight.credentialRefId);
    assert.equal(next.version, inFlight.version + 2);

    const resolver = createInstallationModelAccessResolver({ settings: () => stores.settings });
    const grant = (credential: typeof inFlight) =>
      frozenModelAccessGrant(credential, modelAccessInstallationId(undefined), 'run')!;
    assert.deepEqual(await resolver.resolve(grant(next), undefined), { apiKey: 'stored-openai-key' });
    await revalidateModelCredentialAttribution(MODEL, next, undefined, stores.settings, stores.usage);

    // The turn admitted before the change never runs on the newer version.
    const changed = (error: unknown) => error instanceof ModelCredentialRevisionError &&
      error.credentialRefId === inFlight.credentialRefId && error.expectedVersion === inFlight.version;
    await assert.rejects(resolver.resolve(grant(inFlight), undefined), changed);
    await assert.rejects(
      revalidateModelCredentialAttribution(MODEL, inFlight, undefined, stores.settings, stores.usage),
      changed,
    );
  } finally {
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
    else Reflect.deleteProperty(globalThis, 'navigator');
    invalidateProviderKeyCache();
    closeNodeStateStores();
    envKeys.forEach((key, index) => {
      if (previousEnv[index] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[index];
    });
  }
});
