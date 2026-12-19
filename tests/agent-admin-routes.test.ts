import { enroll } from './fixtures/engine-binding.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { keepEventLoopAlive } from './helpers/keep-event-loop-alive.ts';

import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import * as v from 'valibot';

import { createAdminRoutes } from '../src/admin/routes.ts';
import { queryKeySending } from '../src/connections/key-sending.ts';
import type { AgentSnapshotStore } from '../src/config/snapshot-store.ts';
import { SqliteSettingsStore, type SettingsStore } from '../src/config/settings-store.ts';
import { SqliteMemoryStateStore } from '../src/memory/store.ts';
import { ConnectionAccountRevisionConflictError, UnknownAgentError } from '../src/config/errors.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { SqliteManagementStore } from '../src/management/store.ts';
import { createDemoStarterAgent } from '../src/config/seed.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import type { IdentityStore } from '../src/identity/types.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { provisionSlackInteractionMember } from '../src/auth/slack-admission.ts';
import {
  ApiOAuthError,
  apiOAuthSettingKeys,
  connectionAccountOAuthRef,
  resolveApiOAuthAccessToken,
  startApiOAuthAuthorization,
} from '../src/config/api-oauth.ts';
import {
  McpOAuthError,
  mcpOAuthSettingKeys,
  resolveMcpOAuthAccessToken,
  type StartMcpOAuthInput,
} from '../src/config/mcp-oauth.ts';
import {
  getConfiguredMcpOAuthClient,
  META_ADS_MCP_SERVER_URL,
  META_ADS_OAUTH_DEFAULT_SCOPE,
  META_ADS_OAUTH_ISSUER,
  META_ADS_OAUTH_MANAGEMENT_SCOPE,
} from '../src/config/mcp-oauth-clients.ts';
import { createMcpGuardedFetch } from '../src/config/mcp-url.ts';
import { compileMetaAdsToolAccess } from '../src/config/meta-ads-policy.ts';
import { BUGSNAG_MCP_SERVER_URL } from '../src/config/bugsnag-policy.ts';
import { metaDiscoveredTool, metaToolSchema } from './helpers/meta-ads-live-tools.ts';
import {
  mcpBearerSettingKey,
  mcpHeaderSettingKey,
  resolveMcpSecrets,
} from '../src/config/mcp-secrets.ts';
import {
  connectorCredentialSettingKey,
  connectionAccountKeySlotSettingKey,
  connectionAccountSecretSettingKey,
  resolveConnectionAccountSecret,
  resolveConnectorCredential,
} from '../src/config/connector-secrets.ts';
import { unplacedDmAccessOf, type ConnectionAccount, type ConnectionAccountPolicy } from '../src/config/types.ts';
import { projectMcpToolInputSchema } from '../src/config/mcp-test.ts';
import {
  META_ACCOUNT_READ_NAMES, META_DEFERRED_READS, metaAccountReadSchema,
} from './helpers/meta-ads-account-reads.ts';
import { getConnectorPreset } from '../src/config/presets.ts';
import {
  agentCredentialConfigurationBinding,
  boundApiCredentialRef,
  boundMcpCredentialRef,
} from '../src/config/connection-credential-binding.ts';
import { apiConnectionsAfterWrite, managementConnectionStatus } from '../src/management/agent-connections.ts';
import type {
  SlackAppHomeReference,
  SlackChannel,
  SlackMember,
  SlackMessageReference,
  SlackTransport,
  SlackUserGroup,
} from '../src/slack/transport/types.ts';
import { SlackTransportError } from '../src/slack/transport/types.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { withConnectionNetwork, type StubbedRequest } from './helpers/connection-network.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';
import { defaultAgentAvatarPng } from '../src/slack/agent-presence/default-avatar-pool.ts';
import { generateCredentialKeyring } from '../src/slack/credential-keyring.ts';
import {
  disableStoredComposioConfiguration,
  recordComposioPreparationResult,
  resolveComposioConfiguration,
  saveStoredComposioProjectKey,
} from '../src/config/composio-settings.ts';
import { ComposioManagedConnectionProvider, type ComposioClientLike } from '../src/connections/providers/composio.ts';
import { ConnectionAccountService } from '../src/connections/store.ts';
import {
  createManagedConnectionProviderRegistry,
  resolveDefaultManagedConnectionProviderRegistry,
  type ManagedConnectionProvider,
} from '../src/connections/managed.ts';
import {
  createManagedConnectorCatalog,
  MANAGED_CONNECTOR_CATALOG,
  type ManagedConnectorDefinition,
} from '../src/connections/catalog/index.ts';
import { signInMixRefusal, signInOtherKindNotice } from '../src/connections/sign-in-mix.ts';
import {
  ManagedAuthorizationAllocatedError,
  ManagedProviderRequestError,
} from '../src/connections/managed-errors.ts';
import {
  beginManagedAuthorization,
  recordManagedAuthorizationRequest,
} from '../src/connections/managed-authorization.ts';
import { listedTools, listedWithMore } from './helpers/mcp-listing.ts';

const TOKEN = 'agent-admin-token';

function auth(): HeadersInit {
  return testAdminHeaders(TOKEN, { 'content-type': 'application/json' });
}

async function managedAuthorizationSettingKey(actorMembershipId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(actorMembershipId),
  ));
  const hex = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `connections.managed.authorization.${hex.slice(0, 32)}`;
}

async function storedApiOAuthClientBinding(
  settings: SettingsStore,
  ref: Parameters<typeof apiOAuthSettingKeys>[0],
): Promise<string> {
  const raw = await settings.getSetting(apiOAuthSettingKeys(ref)[0]);
  assert.ok(raw);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return Buffer.from(digest).toString('base64url');
}

function identity(): IdentityStore {
  return {
    getOrganization: async () => ({
      id: 'org_oss',
      name: 'Acme',
      slackTeamId: 'T_TEST',
      provisioningMode: 'all_workspace_members',
      createdAt: 1,
      updatedAt: 1,
    }),
    getMembership: async (id: string) => id === 'membership_test_owner'
      ? {
          id,
          organizationId: 'org_oss',
          userId: 'user_test_owner',
          role: 'owner',
          status: 'active',
          createdAt: 1,
          updatedAt: 1,
        }
      : undefined,
    getUser: async (id: string) => id === 'user_test_owner'
      ? {
          id,
          slackTeamId: 'T_TEST',
          slackUserId: 'U_OWNER',
          displayName: 'Owner',
          contactEmail: 'owner@example.com',
          createdAt: 1,
          updatedAt: 1,
        }
      : undefined,
    getMembershipAccessOverlay: async () => undefined,
    // The owner's Slack identity, which a listing with a saved sign-in checks is still theirs.
    resolveSlackIdentity: async (_teamId: string, slackUserId: string) => slackUserId === 'U_OWNER'
      ? { user: { id: 'user_test_owner' }, membership: { id: 'membership_test_owner' }, binding: { membershipId: 'membership_test_owner' } }
      : undefined,
    recordAuthAudit: async () => undefined,
  } as unknown as IdentityStore;
}

class FakeTransport implements SlackTransport {
  readonly mode = 'direct' as const;
  groups: SlackUserGroup[] = [];
  channel: SlackChannel = {
    id: 'C_SUPPORT', name: 'support', private: false, member: false, archived: false,
  };
  memberAllowed = true;
  createError?: Error;
  lookupError?: Error;

  async getWorkspaceInfo(): Promise<{ teamId: string; teamName?: string }> {
    return { teamId: 'T_TEST', teamName: 'Acme Inc' };
  }

  async lookupMember(userId: string): Promise<SlackMember> {
    if (this.lookupError) throw this.lookupError;
    return {
      id: userId, deleted: false, bot: false, restricted: false, ultraRestricted: false,
      appUser: false, stranger: false,
    };
  }
  async lookupChannel(): Promise<SlackChannel> { return this.channel; }
  async listChannels() { return { channels: [this.channel], truncated: false }; }
  async listMemberChannels(): Promise<ReadonlySet<string>> {
    return new Set(this.memberAllowed ? [this.channel.id] : []);
  }
  async channelHasMember(): Promise<boolean> { return this.memberAllowed; }
  async openDirectConversation(): Promise<SlackChannel> {
    return { id: 'D_OWNER', private: true, member: true, archived: false };
  }
  async joinPublicChannel(): Promise<SlackChannel> {
    this.channel = { ...this.channel, member: true };
    return this.channel;
  }
  async lookupUserGroup(userGroupId: string): Promise<SlackUserGroup | undefined> {
    return this.groups.find((group) => group.id === userGroupId);
  }
  async listUserGroups(): Promise<SlackUserGroup[]> { return this.groups.slice(); }
  async createUserGroup(input: { name: string; handle: string; description?: string }): Promise<SlackUserGroup> {
    if (this.createError) throw this.createError;
    const group = { id: `S${this.groups.length + 1}`, ...input, disabled: false };
    this.groups.push(group);
    return group;
  }
  async updateUserGroup(id: string, patch: Partial<Omit<SlackUserGroup, 'id' | 'disabled'>>): Promise<SlackUserGroup> {
    const index = this.groups.findIndex((group) => group.id === id);
    // As Slack was seen to answer: a disabled group is not found for an update, and keeps what it had.
    if (index < 0 || this.groups[index]!.disabled) throw new SlackTransportError('usergroups.update', 'no_such_subteam');
    this.groups[index] = { ...this.groups[index]!, ...patch };
    return this.groups[index]!;
  }
  async disableUserGroup(id: string): Promise<SlackUserGroup> {
    return this.setDisabled(id, true);
  }
  async enableUserGroup(id: string): Promise<SlackUserGroup> {
    return this.setDisabled(id, false);
  }
  async publishAppHome(): Promise<SlackAppHomeReference> { return {}; }
  async postMessage(): Promise<SlackMessageReference> { return { channelId: 'C', ts: '1' }; }

  private setDisabled(id: string, disabled: boolean): SlackUserGroup {
    const index = this.groups.findIndex((group) => group.id === id);
    this.groups[index] = { ...this.groups[index]!, disabled };
    return this.groups[index]!;
  }
}

test('shared Slack connection backfills and persists the workspace display name', async () => {
  const fixture = harness();
  try {
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST',
      teamId: 'T_TEST',
      transportMode: 'gateway',
      appId: 'A_TEST',
      botUserId: 'U_BOT',
      gatewayBindingId: 'binding_test',
    });
    const response = await fixture.app.request('http://localhost/admin/api/slack-connection', {
      headers: auth(),
    });

    assert.equal(response.status, 200);
    const body = await response.json() as { connected: boolean; teamId: string; teamName: string };
    assert.equal(body.connected, true);
    assert.equal(body.teamId, 'T_TEST');
    assert.equal(body.teamName, 'Acme Inc');
    assert.equal(await fixture.settings.getSetting('slack.teamName'), 'Acme Inc');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a workspace-name lookup the shared app never answers is cut off, and not asked again for a minute', async () => {
  const transport = new FakeTransport();
  let asks = 0;
  transport.getWorkspaceInfo = () => {
    asks += 1;
    return new Promise(() => undefined);
  };
  const fixture = harness(transport, { slackWorkspaceNameTimeoutMs: 20 });
  const read = async () => {
    let guard: ReturnType<typeof setTimeout> | undefined;
    const response = await Promise.race([
      fixture.app.request('http://localhost/admin/api/slack-connection', { headers: auth() }),
      new Promise<never>((_, reject) => {
        guard = setTimeout(() => reject(new Error('the read waited on Slack')), 5_000);
      }),
    ]).finally(() => clearTimeout(guard));
    assert.equal(response.status, 200);
    return await response.json() as { connected: boolean; teamName: string | null };
  };
  try {
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'gateway', appId: 'A_TEST',
      botUserId: 'U_BOT', gatewayBindingId: 'binding_test',
    });
    const first = await read();
    assert.equal(first.connected, true);
    assert.equal(first.teamName ?? null, null);
    await read();
    assert.equal(asks, 1, 'the next read within a minute does not ask again');
    assert.equal(await fixture.settings.getSetting('slack.teamName'), undefined);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('shared Slack connection read overlays live inbound health without persisting the probe', async () => {
  const fixture = harness();
  const env = {
    SLACK_GATEWAY_SESSION: {
      idFromName: (name: string) => name,
      get: () => ({
        status: async () => ({
          healthy: false,
          phase: 'retrying',
          detail: 'gateway_session_offline',
          generation: 4,
        }),
      }),
    },
  };
  try {
    const installed = await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST',
      teamId: 'T_TEST',
      transportMode: 'gateway',
      appId: 'A_TEST',
      botUserId: 'U_BOT',
      gatewayBindingId: 'binding_test',
    });
    await fixture.store.updateWorkspaceInstallation('T_TEST', {
      health: 'healthy',
      healthDetail: null,
    }, installed.revision);

    const response = await fixture.app.request(
      'http://localhost/admin/api/slack-connection',
      { headers: auth() },
      env,
    );
    assert.equal(response.status, 200);
    const body = await response.json() as {
      connected: boolean;
      health: string;
      healthDetail: string | null;
    };
    assert.deepEqual({
      connected: body.connected,
      health: body.health,
      healthDetail: body.healthDetail,
    }, {
      connected: true,
      health: 'needs_attention',
      healthDetail: 'gateway_session_offline',
    });
    const persisted = await fixture.store.getWorkspaceInstallation('T_TEST');
    assert.equal(persisted?.health, 'healthy');
    assert.equal(persisted?.healthDetail ?? null, null);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('shared Slack connection read preserves persisted attention and detects a stale Worker session', async () => {
  const fixture = harness();
  let gatewayVersion = 'current-version';
  const env = {
    CF_VERSION_METADATA: { id: 'current-version' },
    SLACK_GATEWAY_SESSION: {
      idFromName: (name: string) => name,
      get: () => ({
        status: async () => ({
          healthy: true,
          phase: 'healthy',
          detail: null,
          generation: 5,
          versionId: gatewayVersion,
        }),
      }),
    },
  };
  try {
    const installed = await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST',
      teamId: 'T_TEST',
      transportMode: 'gateway',
      appId: 'A_TEST',
      botUserId: 'U_BOT',
      gatewayBindingId: 'binding_test',
    });
    await fixture.store.updateWorkspaceInstallation('T_TEST', {
      health: 'needs_attention',
      healthDetail: 'gateway_binding_mismatch',
    }, installed.revision);

    const preserved = await fixture.app.request(
      'http://localhost/admin/api/slack-connection',
      { headers: auth() },
      env,
    );
    assert.equal((await preserved.json() as { healthDetail: string }).healthDetail, 'gateway_binding_mismatch');

    const current = await fixture.store.getWorkspaceInstallation('T_TEST');
    assert.ok(current);
    await fixture.store.updateWorkspaceInstallation('T_TEST', {
      health: 'healthy',
      healthDetail: null,
    }, current.revision);
    gatewayVersion = 'old-version';
    const stale = await fixture.app.request(
      'http://localhost/admin/api/slack-connection',
      { headers: auth() },
      env,
    );
    assert.deepEqual(await stale.json().then((body: {
      health: string;
      healthDetail: string | null;
    }) => ({ health: body.health, healthDetail: body.healthDetail })), {
      health: 'needs_attention',
      healthDetail: 'gateway_session_stale_version',
    });
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('revoked shared Slack connection stays disconnected without probing live session health', async () => {
  const fixture = harness();
  let statusCalls = 0;
  const env = {
    SLACK_GATEWAY_SESSION: {
      idFromName: (name: string) => name,
      get: () => ({
        status: async () => {
          statusCalls += 1;
          return {
            healthy: true,
            phase: 'healthy',
            detail: null,
            generation: 5,
          };
        },
      }),
    },
  };
  try {
    const installed = await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST',
      teamId: 'T_TEST',
      transportMode: 'gateway',
      appId: 'A_TEST',
      botUserId: 'U_BOT',
      gatewayBindingId: 'binding_test',
    });
    await fixture.store.updateWorkspaceInstallation('T_TEST', {
      health: 'revoked',
      healthDetail: 'gateway_binding_revoked',
    }, installed.revision);

    const response = await fixture.app.request(
      'http://localhost/admin/api/slack-connection',
      { headers: auth() },
      env,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json().then((body: {
      connected: boolean;
      health: string;
      healthDetail: string | null;
    }) => ({
      connected: body.connected,
      health: body.health,
      healthDetail: body.healthDetail,
    })), {
      connected: false,
      health: 'revoked',
      healthDetail: 'gateway_binding_revoked',
    });
    assert.equal(statusCalls, 0);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('shared Slack connection test reports transient outages without poisoning installation health', async () => {
  const fixture = harness();
  let inboundHealthy = false;
  let statusCalls = 0;
  let restartCalls = 0;
  const env = {
    SLACK_GATEWAY_SESSION: {
      idFromName: (name: string) => name,
      get: () => ({
        restart: async () => {
          restartCalls += 1;
        },
        status: async () => {
          statusCalls += 1;
          return {
            healthy: inboundHealthy,
            phase: inboundHealthy ? 'healthy' : 'retrying',
            detail: inboundHealthy ? null : 'gateway_session_offline',
            generation: 3,
          };
        },
      }),
    },
  };
  try {
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST',
      teamId: 'T_TEST',
      transportMode: 'gateway',
      appId: 'A_TEST',
      botUserId: 'U_BOT',
      gatewayBindingId: 'binding_test',
    });

    const installed = await fixture.store.getWorkspaceInstallation('T_TEST');
    await fixture.store.updateWorkspaceInstallation('T_TEST', {
      health: 'healthy', healthDetail: null,
    }, installed!.revision);
    const before = await fixture.store.getWorkspaceInstallation('T_TEST');
    const offline = await fixture.app.request(
      'http://localhost/admin/api/slack-connection/test',
      { method: 'POST', headers: auth(), body: '{}' },
      env,
    );
    assert.equal(offline.status, 502);
    assert.deepEqual(await offline.json(), {
      error: 'slack_gateway_unreachable',
      detail: 'gateway_session_offline',
    });
    assert.equal(statusCalls, 2);
    assert.equal(restartCalls, 1);
    assert.deepEqual(await fixture.store.getWorkspaceInstallation('T_TEST'), before);

    // Older deployments may have saved this transient warning. A successful
    // explicit retry must still clear it without a reinstall.
    await fixture.store.updateWorkspaceInstallation('T_TEST', {
      health: 'needs_attention', healthDetail: 'gateway_session_offline',
    }, before!.revision);

    inboundHealthy = true;
    const recovered = await fixture.app.request(
      'http://localhost/admin/api/slack-connection/test',
      { method: 'POST', headers: auth(), body: '{}' },
      env,
    );
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json() as { ok: boolean }).ok, true);
    assert.equal(statusCalls, 3);
    assert.equal(restartCalls, 1);
    assert.equal((await fixture.store.getWorkspaceInstallation('T_TEST'))?.health, 'healthy');
    assert.equal(
      (await fixture.store.getWorkspaceInstallation('T_TEST'))?.healthDetail ?? null,
      null,
    );

    inboundHealthy = false;
    fixture.transport.lookupError = new SlackTransportError(
      'users.info',
      'gateway_binding_mismatch',
    );
    const reconnect = await fixture.app.request(
      'http://localhost/admin/api/slack-connection/test',
      { method: 'POST', headers: auth(), body: '{}' },
      env,
    );
    assert.equal(reconnect.status, 502);
    assert.deepEqual(await reconnect.json(), {
      error: 'slack_gateway_unreachable',
      detail: 'gateway_binding_mismatch',
    });
    assert.equal(
      (await fixture.store.getWorkspaceInstallation('T_TEST'))?.healthDetail,
      'gateway_binding_mismatch',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('shared Slack connection test rejects an old Worker session without persisting its transient warning', async () => {
  const fixture = harness();
  let gatewayVersion = 'old-version';
  let restartCalls = 0;
  const env = {
    CF_VERSION_METADATA: { id: 'current-version' },
    SLACK_GATEWAY_SESSION: {
      idFromName: (name: string) => name,
      get: () => ({
        restart: async () => {
          restartCalls += 1;
        },
        status: async () => ({
          healthy: true,
          phase: 'healthy',
          detail: null,
          generation: 7,
          versionId: gatewayVersion,
        }),
      }),
    },
  };
  try {
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST',
      teamId: 'T_TEST',
      transportMode: 'gateway',
      appId: 'A_TEST',
      botUserId: 'U_BOT',
      gatewayBindingId: 'binding_test',
    });

    const installed = await fixture.store.getWorkspaceInstallation('T_TEST');
    await fixture.store.updateWorkspaceInstallation('T_TEST', {
      health: 'healthy', healthDetail: null,
    }, installed!.revision);
    const before = await fixture.store.getWorkspaceInstallation('T_TEST');
    const stale = await fixture.app.request(
      'http://localhost/admin/api/slack-connection/test',
      { method: 'POST', headers: auth(), body: '{}' },
      env,
    );
    assert.equal(stale.status, 502);
    assert.deepEqual(await stale.json(), {
      error: 'slack_gateway_unreachable',
      detail: 'gateway_session_stale_version',
    });
    assert.equal(restartCalls, 1);
    assert.deepEqual(await fixture.store.getWorkspaceInstallation('T_TEST'), before);

    gatewayVersion = 'current-version';
    const current = await fixture.app.request(
      'http://localhost/admin/api/slack-connection/test',
      { method: 'POST', headers: auth(), body: '{}' },
      env,
    );
    assert.equal(current.status, 200);
    assert.equal((await current.json() as { ok: boolean }).ok, true);
    assert.equal(restartCalls, 1);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

function harness(
  transport = new FakeTransport(),
  overrides: Partial<Parameters<typeof createAdminRoutes>[0]> = {},
  backing: { store?: SqliteConfigStore; settings?: SqliteSettingsStore } = {},
  principal?: AuthPrincipal,
) {
  const store = backing.store ?? new SqliteConfigStore(':memory:', agentRoutineDeletion);
  const settings = backing.settings ?? new SqliteSettingsStore(':memory:');
  const sourceIdentity = identity();
  const authority = testAdminAuthority(TOKEN, undefined, sourceIdentity, principal);
  const snapshots = {
    listLiveRootsByAgent: async () => [],
  } as unknown as AgentSnapshotStore;
  const app = new Hono();
  app.route('/', createAdminRoutes({
    store,
    settings,
    management: new SqliteManagementStore(':memory:'),
    snapshots,
    slackTransport: transport,
    knownProviders: new Set(['local-stub']),
    ...authority,
    ...overrides,
  }));
  return { app, store, settings, transport };
}

async function createAgent(app: Hono, name = 'Support Triage') {
  const response = await app.request('http://localhost/admin/api/agents', {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      id: 'agent_support',
      name,
      handle: 'support',
      description: 'Triages support questions',
      editPolicy: 'creator_and_admins',
      instructions: 'Answer support questions.',
      enabled: true,
      model: 'local-stub/admin-agent',
    }),
  });
  assert.equal(response.status, 201);
  return (await response.json()) as { agent: Record<string, any> };
}

test('the Admin memory editor refuses a credential with a message and keeps the saved memory', async () => {
  const memory = new SqliteMemoryStateStore(':memory:');
  const fixture = harness(new FakeTransport(), { memory });
  try {
    await createAgent(fixture.app);
    const url = 'http://localhost/admin/api/agents/agent_support/memory';
    const put = (body: string, expectedRevision: number) => fixture.app.request(url, {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ expectedRevision, body }),
    });
    assert.equal((await put('Escalate refunds over $500.', 0)).status, 200);

    const refused = await put(
      'Deploy with xoxb-' + '123456789012-123456789012-abcdefghijklmnopqrstuvwxyz',
      1,
    );
    assert.equal(refused.status, 400);
    const error = await refused.json() as { error: string; message?: string };
    assert.equal(error.error, 'invalid_request');
    assert.match(error.message ?? '', /credential/);

    const current = await fixture.app.request(url, { headers: auth() });
    assert.deepEqual((await current.json() as { memory: unknown }).memory, {
      agentId: 'agent_support',
      body: 'Escalate refunds over $500.',
      revision: 1,
    });
  } finally {
    memory.close();
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin Agent creation emits only the committed product milestone', async () => {
  const productEvents: unknown[] = [];
  const fixture = harness(new FakeTransport(), {
    productTelemetry: () => ({ capture: (event) => productEvents.push(event) }),
  });
  try {
    await createAgent(fixture.app);
    assert.deepEqual(productEvents, [{
      event: 'agent_created',
      workspaceId: 'T_TEST',
      agentId: 'agent_support',
      surface: 'admin',
    }]);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

function composioSetupClient(): ComposioClientLike {
  const configs = new Map<string, {
    id: string;
    name: string;
    toolkit: { slug: string };
    status: string;
    isComposioManaged: boolean;
    credentials: Record<string, never>;
    restrictToFollowingTools: string[];
  }>();
  return {
    authConfigs: {
      async list(query) {
        return {
          items: [...configs.values()].filter((item) =>
            !query?.toolkit || item.toolkit.slug === query.toolkit),
          nextCursor: null,
          totalPages: 1,
        };
      },
      async create(toolkit, input) {
        const id = `ac_${toolkit}_default`;
        configs.set(toolkit, {
          id,
          name: input.name,
          toolkit: { slug: toolkit },
          status: 'ENABLED',
          isComposioManaged: true,
          credentials: {},
          restrictToFollowingTools: [],
        });
        return { id, authScheme: 'OAUTH2', isComposioManaged: true, toolkit };
      },
    },
    sessions: {
      async create() { throw new Error('sessions are unused during setup'); },
    },
  };
}

test('owner setup is write-only, returns Agent continuation, and disable reconciliation resumes', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  const credentials = {
    store: settings,
    keyring: generateCredentialKeyring('admin_route_composio'),
  };
  const client = composioSetupClient();
  const fixture = harness(new FakeTransport(), {
    composioConfiguration: { credentials },
    composioCreateClient: async () => client,
  }, { settings });
  const sentinel = 'ak_route_secret_must_never_echo_123456789';
  try {
    await createAgent(fixture.app);
    const response = await fixture.app.request(
      'http://localhost/admin/api/settings/connectors/composio/setup',
      {
        method: 'POST', headers: auth(), body: JSON.stringify({
          projectKey: sentinel,
          continuation: { agentId: 'agent_support', toolkit: 'gmail' },
        }),
      },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text.includes(sentinel), false);
    const body = JSON.parse(text) as {
      provider: { configured: boolean; reconciliationPending: boolean };
      continuation: { agentId: string; toolkit: string; action: string };
    };
    assert.equal(body.provider.configured, true);
    assert.deepEqual(body.continuation, {
      agentId: 'agent_support', toolkit: 'gmail', action: 'authorize',
    });
    assert.equal((await settings.getSetting('managed.composio.configuration'))?.includes(sentinel), false);

    await disableStoredComposioConfiguration({ settings, credentials });
    assert.equal(
      JSON.parse((await settings.getSetting('managed.composio.configuration'))!).reconciliationPending,
      true,
    );
    const status = await fixture.app.request(
      'http://localhost/admin/api/settings/connectors/composio',
      { headers: auth() },
    );
    assert.equal(status.status, 200);
    const statusBody = await status.json() as {
      provider: { desiredState: string; reconciliationPending: boolean };
    };
    assert.equal(statusBody.provider.desiredState, 'disabled');
    assert.equal(statusBody.provider.reconciliationPending, true);

    const retry = await fixture.app.request(
      'http://localhost/admin/api/settings/connectors/composio/retry',
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(retry.status, 409);
    assert.deepEqual(await retry.json(), {
      error: 'composio_configuration_missing',
      message: 'Add a Composio project key before preparing managed connectors.',
    });
    const reconciled = await fixture.app.request(
      'http://localhost/admin/api/settings/connectors/composio',
      { headers: auth() },
    );
    assert.equal(reconciled.status, 200);
    const reconciledBody = await reconciled.json() as {
      provider: { reconciliationPending: boolean };
    };
    assert.equal(reconciledBody.provider.reconciliationPending, false);
  } finally {
    fixture.store.close();
    settings.close();
  }
});

test('setup shares one request deadline and reports a saved key when preparation exhausts it', { timeout: 5_000 }, async (t) => {
  keepEventLoopAlive(t);
  const requestDeadline = new AbortController();
  const preparationDeadline = new AbortController();
  const timeoutError = new DOMException('Setup request deadline elapsed.', 'TimeoutError');
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeout = t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    if (milliseconds === 50) return requestDeadline.signal;
    if (milliseconds === 45_000) return preparationDeadline.signal;
    return realTimeout(milliseconds);
  });
  const settings = new SqliteSettingsStore(':memory:');
  const credentials = {
    store: settings,
    keyring: generateCredentialKeyring('admin_route_composio_preparation_timeout'),
  };
  const validationClient = composioSetupClient();
  let validationSignal: AbortSignal | undefined;
  let preparationSignal: AbortSignal | undefined;
  const validationList = validationClient.authConfigs!.list;
  validationClient.authConfigs!.list = async (query, requestOptions) => {
    validationSignal = requestOptions?.signal;
    assert.ok(validationSignal);
    assert.equal(validationSignal.aborted, false);
    return validationList(query, requestOptions);
  };
  let clientCreations = 0;
  const fixture = harness(new FakeTransport(), {
    composioConfiguration: { credentials },
    composioPreparationTimeoutMs: 50,
    composioCreateClient: async () => {
      clientCreations += 1;
      if (clientCreations === 1) return validationClient;
      return {
        authConfigs: {
          async list(_query, requestOptions) {
            const signal = requestOptions?.signal;
            assert.ok(signal);
            assert.equal(signal.aborted, false);
            preparationSignal = signal;
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              // Expire the shared deadline only after preparation is listening;
              // real elapsed time may otherwise consume it while saving the key.
              requestDeadline.abort(timeoutError);
            });
            assert.fail('aborted preparation must not return a list');
          },
          async create() {
            assert.fail('timed-out preparation must not create an auth config');
          },
        },
        sessions: {
          async create() { throw new Error('sessions are unused during setup'); },
        },
      };
    },
  }, { settings });
  const sentinel = 'ak_saved_before_preparation_timeout';
  try {
    const response = await fixture.app.request(
      'http://localhost/admin/api/settings/connectors/composio/setup',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ projectKey: sentinel }),
      },
    );
    assert.equal(response.status, 503, await response.clone().text());
    assert.deepEqual(await response.json(), {
      error: 'composio_setup_unavailable',
      message: 'The key was saved, but managed connectors could not be prepared. Retry setup.',
    });
    assert.equal(clientCreations, 2);
    assert.deepEqual(timeout.mock.calls.map((call) => call.arguments[0]), [50, 45_000]);
    assert.equal(validationSignal?.reason, timeoutError);
    assert.equal(preparationSignal?.reason, timeoutError);
    assert.equal(preparationDeadline.signal.aborted, false);
    assert.equal(
      (await resolveComposioConfiguration({ settings, credentials })).apiKey,
      sentinel,
    );
  } finally {
    fixture.store.close();
    settings.close();
  }
});

test('managed reconciliation uses one aggregate admin-request deadline', { timeout: 5_000 }, async (t) => {
  keepEventLoopAlive(t);
  const settings = new SqliteSettingsStore(':memory:');
  const credentials = {
    store: settings,
    keyring: generateCredentialKeyring('admin_route_reconciliation_deadline'),
  };
  const fixture = harness(new FakeTransport(), {
    composioConfiguration: { credentials },
    composioReconciliationTimeoutMs: 5,
    composioInspectAccount: async () => new Promise(() => undefined),
  }, { settings });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    await fixture.store.putConnectionAccount({
      id: 'connection_reconciliation_deadline', workspaceId: 'T_TEST', ownerKind: 'team',
      createdByMembershipId: 'membership_test_owner', providerId: 'google',
      label: 'Gmail', lifecycle: 'ready', secretRefId: 'secret_reconciliation_deadline',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'gmail',
        principalRef: 'chickpea:organization:org_oss', accountRef: 'ca_reconciliation_deadline',
        allowedCapabilities: ['gmail.profile.read'],
      },
    }, 0, 'system');
    await saveStoredComposioProjectKey('ak_reconciliation_deadline', {
      settings,
      credentials,
    });
    const configuration = JSON.parse(
      (await settings.getSetting('managed.composio.configuration'))!,
    ) as Record<string, unknown>;
    await settings.setSetting('managed.composio.configuration', JSON.stringify({
      ...configuration,
      reconciliationPending: true,
    }));

    const startedAt = Date.now();
    const response = await fixture.app.request(
      'http://localhost/admin/api/settings/connectors/composio/retry',
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(response.status, 503, await response.clone().text());
    assert.ok(Date.now() - startedAt < 500);
    assert.deepEqual(await response.json(), {
      error: 'composio_reconciliation_incomplete',
      message: 'Chickpea is still reconciling managed accounts. Try again shortly.',
    });
  } finally {
    fixture.store.close();
    settings.close();
  }
});

test('managed reconciliation uses the production account inspector across a full key rotation', async (t) => {
  const settings = new SqliteSettingsStore(':memory:');
  const credentials = {
    store: settings,
    keyring: generateCredentialKeyring('admin_route_reconciliation_batches'),
  };
  let inspections = 0;
  t.mock.method(globalThis, 'fetch', async (
    input: string | URL | Request,
  ) => {
    const url = new URL(String(input));
    assert.equal(
      `${url.origin}${url.pathname}`,
      'https://backend.composio.dev/api/v3.1/connected_accounts',
    );
    const accountRef = url.searchParams.get('connected_account_ids');
    const principalRef = url.searchParams.get('user_ids');
    assert.ok(accountRef);
    assert.equal(principalRef, 'chickpea:organization:org_oss');
    inspections += 1;
    return Response.json({
      items: [{
        id: accountRef,
        status: 'ACTIVE',
        is_disabled: false,
        toolkit: { slug: 'gmail' },
        user_id: principalRef,
      }],
    });
  });
  const fixture = harness(new FakeTransport(), {
    composioConfiguration: { credentials },
    composioCreateClient: async () => composioSetupClient(),
  }, { settings });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const initial = await saveStoredComposioProjectKey(
      'ak_reconciliation_batches_initial',
      { settings, credentials },
    );
    assert.ok(initial.keyFingerprint);
    for (let index = 0; index < 26; index += 1) {
      await fixture.store.putConnectionAccount({
        id: `connection_reconciliation_batch_${index}`,
        workspaceId: 'T_TEST', ownerKind: 'team',
        createdByMembershipId: 'membership_test_owner', providerId: 'google',
        label: `Gmail ${index}`, lifecycle: 'ready',
        secretRefId: `secret_reconciliation_batch_${index}`,
        policy: {
          kind: 'managed', adapterId: 'composio', toolkit: 'gmail',
          principalRef: 'chickpea:organization:org_oss',
          accountRef: `ca_reconciliation_batch_${index}`,
          allowedCapabilities: ['gmail.profile.read'],
          providerGeneration: initial.generation,
          providerLineage: initial.keyFingerprint,
        },
      }, 0, 'system');
    }
    const replacement = await saveStoredComposioProjectKey(
      'ak_reconciliation_batches_replacement',
      { settings, credentials },
    );
    assert.equal(replacement.reconciliationPending, true);

    const response = await fixture.app.request(
      'http://localhost/admin/api/settings/connectors/composio/retry',
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as {
      provider: { reconciliationPending: boolean };
    };
    assert.equal(body.provider.reconciliationPending, false);
    assert.equal(inspections, 26);
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST')).every((account) =>
        account.policy.kind === 'managed' &&
        account.policy.providerGeneration === replacement.generation &&
        account.policy.providerLineage === replacement.keyFingerprint),
      true,
    );
    const registry = await resolveDefaultManagedConnectionProviderRegistry(undefined, {
      settings,
      credentials,
    });
    assert.ok(registry.get('composio'));
  } finally {
    fixture.store.close();
    settings.close();
  }
});

test('deployment key rotation reconciles existing accounts before reactivating the provider', async (t) => {
  const settings = new SqliteSettingsStore(':memory:');
  const firstEnv = {
    CHICKPEA_COMPOSIO_CONFIGURATION_MODE: 'deployment',
    COMPOSIO_API_KEY: 'ak_deployment_rotation_first',
  };
  const rotatedEnv = {
    CHICKPEA_COMPOSIO_CONFIGURATION_MODE: 'deployment',
    COMPOSIO_API_KEY: 'ak_deployment_rotation_second',
  };
  let inspections = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input));
    assert.equal(
      `${url.origin}${url.pathname}`,
      'https://backend.composio.dev/api/v3.1/connected_accounts',
    );
    const accountRef = url.searchParams.get('connected_account_ids');
    const principalRef = url.searchParams.get('user_ids');
    assert.ok(accountRef);
    assert.equal(principalRef, 'chickpea:organization:org_oss');
    inspections += 1;
    return Response.json({
      items: [{
        id: accountRef,
        status: 'ACTIVE',
        is_disabled: false,
        toolkit: { slug: 'gmail' },
        user_id: principalRef,
      }],
    });
  });
  const fixture = harness(new FakeTransport(), {
    composioCreateClient: async () => composioSetupClient(),
  }, { settings });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    await recordComposioPreparationResult({
      expectedGeneration: 1,
      authConfigIds: { gmail: { read: 'ac_deployment_rotation_first' } },
      status: 'ready',
      completedAt: 1_900_000_000_100,
    }, { env: firstEnv, settings });
    const first = await resolveComposioConfiguration({ env: firstEnv, settings });
    assert.ok(first.keyFingerprint);
    for (let index = 0; index < 2; index += 1) {
      await fixture.store.putConnectionAccount({
        id: `connection_deployment_rotation_${index}`,
        workspaceId: 'T_TEST', ownerKind: 'team',
        createdByMembershipId: 'membership_test_owner', providerId: 'google',
        label: `Deployment Gmail ${index}`, lifecycle: 'ready',
        secretRefId: `secret_deployment_rotation_${index}`,
        policy: {
          kind: 'managed', adapterId: 'composio', toolkit: 'gmail',
          principalRef: 'chickpea:organization:org_oss',
          accountRef: `ca_deployment_rotation_${index}`,
          allowedCapabilities: ['gmail.profile.read'],
          providerGeneration: first.generation,
          providerLineage: first.keyFingerprint,
        },
      }, 0, 'system');
    }

    const rotated = await resolveComposioConfiguration({ env: rotatedEnv, settings });
    assert.equal(rotated.generation, 2);
    assert.equal(rotated.reconciliationPending, true);
    assert.equal(
      (await resolveDefaultManagedConnectionProviderRegistry(rotatedEnv, { settings }))
        .get('composio'),
      undefined,
    );

    const response = await fixture.app.fetch(new Request(
      'http://localhost/admin/api/settings/connectors/composio/retry',
      { method: 'POST', headers: auth(), body: '{}' },
    ), rotatedEnv);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(inspections, 2);

    const reconciled = await resolveComposioConfiguration({ env: rotatedEnv, settings });
    assert.equal(reconciled.generation, 2);
    assert.equal(reconciled.reconciliationPending, false);
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST')).every((account) =>
        account.policy.kind === 'managed' &&
        account.policy.providerGeneration === reconciled.generation &&
        account.policy.providerLineage === reconciled.keyFingerprint),
      true,
    );
    assert.ok(
      (await resolveDefaultManagedConnectionProviderRegistry(rotatedEnv, { settings }))
        .get('composio'),
    );
  } finally {
    fixture.store.close();
    settings.close();
  }
});

test('provider settings use admin.configure and deployment ownership blocks browser mutation', async () => {
  const adminPrincipal: AuthPrincipal = {
    userId: 'user_admin', membershipId: 'membership_admin', organizationId: 'org_oss',
    role: 'admin', authenticatorKind: 'test_slack_session', credentialId: 'session_admin',
    correlationId: 'request_admin', machine: false,
  };
  const memberPrincipal: AuthPrincipal = {
    ...adminPrincipal,
    userId: 'user_member', membershipId: 'membership_member', role: 'member',
    credentialId: 'session_member', correlationId: 'request_member',
  };
  const admin = harness(new FakeTransport(), {}, {}, adminPrincipal);
  const member = harness(new FakeTransport(), {}, {}, memberPrincipal);
  try {
    const adminStatus = await admin.app.request(
      'http://localhost/admin/api/settings/connectors/composio', { headers: auth() },
    );
    assert.equal(adminStatus.status, 200);
    const adminStatusBody = await adminStatus.json() as {
      canConfigure: boolean;
      catalog: unknown[];
      impact: { accounts: number; schedules: number };
    };
    assert.equal(adminStatusBody.canConfigure, true);
    assert.equal(adminStatusBody.catalog.length, 47);
    assert.deepEqual(adminStatusBody.impact, { accounts: 0, schedules: 0 });

    const memberEnv = {
      CHICKPEA_COMPOSIO_CONFIGURATION_MODE: 'deployment',
      COMPOSIO_API_KEY: 'ak_member_status_redaction',
    };
    await recordComposioPreparationResult({
      expectedGeneration: 1,
      authConfigIds: { gmail: { read: 'ac_member_status_gmail' } },
      status: 'partial',
      issueCodes: ['operator_only_detail'],
      completedAt: 1_900_000_000_000,
    }, { env: memberEnv, settings: member.settings });
    const memberStatus = await member.app.fetch(new Request(
      'http://localhost/admin/api/settings/connectors/composio', { headers: auth() },
    ), memberEnv);
    assert.equal(memberStatus.status, 200);
    const memberStatusBody = await memberStatus.json() as {
      canConfigure: boolean;
      catalog: unknown[];
      provider: Record<string, unknown>;
    };
    assert.equal(memberStatusBody.canConfigure, false);
    assert.equal(memberStatusBody.catalog.length, 47);
    assert.equal('impact' in memberStatusBody, false);
    assert.equal(
      'lastSetupResult' in memberStatusBody.provider,
      false,
    );
    assert.equal((await member.app.request(
      'http://localhost/admin/api/settings/connectors/composio/disable', {
        method: 'POST', headers: auth(), body: '{}',
      },
    )).status, 403);

    const deploymentResponse = await admin.app.fetch(new Request(
      'http://localhost/admin/api/settings/connectors/composio/setup',
      {
        method: 'POST', headers: auth(), body: JSON.stringify({ projectKey: 'ak_browser_key' }),
      },
    ), {
      CHICKPEA_COMPOSIO_CONFIGURATION_MODE: 'deployment',
    });
    assert.equal(deploymentResponse.status, 409);
    assert.deepEqual(await deploymentResponse.json(), {
      error: 'composio_configuration_deployment_managed',
      message: 'This Composio project is managed by deployment configuration and cannot be changed here.',
    });
  } finally {
    admin.store.close();
    admin.settings.close();
    member.store.close();
    member.settings.close();
  }
});

test('concurrent Composio setup returns a typed retryable conflict', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  const credentials = {
    store: settings,
    keyring: generateCredentialKeyring('admin_route_composio_setup_lease'),
  };
  const fixture = harness(new FakeTransport(), {
    composioConfiguration: { credentials },
    composioCreateClient: async () => composioSetupClient(),
  }, { settings });
  try {
    await settings.setSetting('managed.composio.setup_lease', JSON.stringify({
      version: 1,
      attemptId: 'existingroutelease0001',
      generation: 1,
      expiresAt: Date.now() + 60_000,
    }));
    const response = await fixture.app.request(
      'http://localhost/admin/api/settings/connectors/composio/setup',
      {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({ projectKey: 'ak_valid_but_setup_is_busy' }),
      },
    );
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      error: 'composio_setup_in_progress',
      message: 'Managed connector setup is already in progress. Try again shortly.',
    });
  } finally {
    fixture.store.close();
    settings.close();
  }
});

test('hostless poll rejects a stale provider generation before calling Composio', async () => {
  let pollCalls = 0;
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async authorize() { throw new Error('unused'); },
    async pollAuthorization() { pollCalls += 1; return { status: 'pending' }; },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() {},
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const started = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_TEST', agentId: 'agent_support',
        actorMembershipId: 'membership_test_owner', ownerKind: 'team',
        providerId: 'google', adapterId: 'composio', toolkit: 'gmail', label: 'Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'],
        bindingCapabilities: ['gmail.profile.read'],
        providerGeneration: 2,
        providerLineage: 'b'.repeat(24),
      },
      randomSecret: () => 'd'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings,
      actorMembershipId: 'membership_test_owner',
      browserSecret: started.browserSecret,
      authorizationRef: 'ca_stale_generation',
    });
    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/poll',
      {
        method: 'POST',
        headers: {
          ...auth(),
          cookie: `__Secure-chickpea_managed_authorization=${started.browserSecret}`,
        },
        body: '{}',
      },
    );
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      error: 'managed_authorization_stale_provider',
      message: 'The connector configuration changed. Start this sign-in again.',
    });
    assert.equal(pollCalls, 0);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('hostless poll and cancel reject an authorization from a previously connected workspace', async () => {
  let pollCalls = 0;
  let revokeCalls = 0;
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async pollAuthorization() { pollCalls += 1; return { status: 'pending' }; },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() { revokeCalls += 1; },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    const started = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_OLD', agentId: 'agent_support',
        actorMembershipId: 'membership_test_owner', ownerKind: 'team',
        providerId: 'google', adapterId: 'composio', toolkit: 'gmail', label: 'Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'],
        bindingCapabilities: ['gmail.profile.read'],
        providerGeneration: 1,
        providerLineage: '0'.repeat(24),
      },
      randomSecret: () => 'a'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings,
      actorMembershipId: 'membership_test_owner',
      browserSecret: started.browserSecret,
      authorizationRef: 'ca_old_workspace_attempt',
    });
    const headers = {
      ...auth(),
      cookie: `__Secure-chickpea_managed_authorization=${started.browserSecret}`,
    };

    const poll = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/poll',
      { method: 'POST', headers, body: '{}' },
    );
    const cancel = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/cancel',
      { method: 'POST', headers, body: '{}' },
    );

    assert.equal(poll.status, 403);
    assert.equal(cancel.status, 403);
    assert.equal(pollCalls, 0);
    assert.equal(revokeCalls, 0);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a demoted Team creator cannot poll or cancel a hostless managed authorization', async () => {
  let pollCalls = 0;
  let revokeCalls = 0;
  const cleanedRemoteRefs: string[] = [];
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async pollAuthorization() { pollCalls += 1; return { status: 'pending' }; },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() { revokeCalls += 1; },
    async cleanupRemoteAccount({ accountRef }) { cleanedRemoteRefs.push(accountRef); },
  };
  const demotedCreator: AuthPrincipal = {
    userId: 'user_test_owner',
    membershipId: 'membership_test_owner',
    organizationId: 'org_oss',
    role: 'member',
    authenticatorKind: 'test_slack_session',
    credentialId: 'session_test_owner',
    correlationId: 'request_demoted_team_creator',
    machine: false,
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  }, {}, demotedCreator);
  try {
    await fixture.store.createAgent({
      id: 'agent_support',
      name: 'Support',
      instructions: 'Use the Team connection.',
      enabled: true,
      creatorMembershipId: demotedCreator.membershipId,
      editPolicy: 'creator_and_admins',
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST',
      transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const started = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_TEST',
        agentId: 'agent_support',
        actorMembershipId: demotedCreator.membershipId,
        ownerKind: 'team',
        providerId: 'google',
        adapterId: 'composio',
        toolkit: 'gmail',
        label: 'Team Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'],
        bindingCapabilities: ['gmail.profile.read'],
        providerGeneration: 1,
        providerLineage: '0'.repeat(24),
      },
      randomSecret: () => '7'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings,
      actorMembershipId: demotedCreator.membershipId,
      browserSecret: started.browserSecret,
      authorizationRef: 'authorization_demoted_team_creator',
    });
    const headers = {
      ...auth(),
      cookie: `__Secure-chickpea_managed_authorization=${started.browserSecret}`,
    };

    const poll = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/poll',
      { method: 'POST', headers, body: '{}' },
    );
    const cancelAttempt = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_TEST',
        agentId: 'agent_support',
        actorMembershipId: demotedCreator.membershipId,
        ownerKind: 'team',
        providerId: 'google',
        adapterId: 'composio',
        toolkit: 'gmail',
        label: 'Team Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'],
        bindingCapabilities: ['gmail.profile.read'],
        providerGeneration: 1,
        providerLineage: '0'.repeat(24),
      },
      randomSecret: () => '8'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings,
      actorMembershipId: demotedCreator.membershipId,
      browserSecret: cancelAttempt.browserSecret,
      authorizationRef: 'authorization_demoted_team_cancel',
    });
    const cancel = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/cancel',
      {
        method: 'POST',
        headers: {
          ...auth(),
          cookie: `__Secure-chickpea_managed_authorization=${cancelAttempt.browserSecret}`,
        },
        body: '{}',
      },
    );

    assert.equal(poll.status, 403, await poll.clone().text());
    assert.equal(cancel.status, 403, await cancel.clone().text());
    assert.equal(pollCalls, 0);
    assert.equal(revokeCalls, 0);
    assert.deepEqual(cleanedRemoteRefs, [
      'authorization_demoted_team_creator',
      'authorization_demoted_team_cancel',
    ]);
    assert.equal(
      await fixture.settings.getSetting(
        await managedAuthorizationSettingKey(demotedCreator.membershipId),
      ),
      undefined,
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('concurrent hostless polls remain request-local and import the exact account once', async () => {
  let pollCalls = 0;
  let validateCalls = 0;
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async authorize() { throw new Error('unused'); },
    async pollAuthorization() {
      pollCalls += 1;
      await Promise.resolve();
      return { status: 'active', accountRef: 'ca_poll_once', toolkit: 'gmail' };
    },
    async validate() { validateCalls += 1; },
    async execute() { return { data: {} }; },
    async revoke() {},
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const started = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_TEST', agentId: 'agent_support',
        actorMembershipId: 'membership_test_owner', ownerKind: 'team',
        providerId: 'google', adapterId: 'composio', toolkit: 'gmail', label: 'Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'],
        bindingCapabilities: ['gmail.profile.read'],
        providerGeneration: 1,
        providerLineage: '0'.repeat(24),
      },
      randomSecret: () => 'e'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings,
      actorMembershipId: 'membership_test_owner',
      browserSecret: started.browserSecret,
      authorizationRef: 'ca_poll_once',
    });
    const request = () => fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/poll',
      {
        method: 'POST',
        headers: {
          ...auth(),
          cookie: `__Secure-chickpea_managed_authorization=${started.browserSecret}`,
        },
        body: '{}',
      },
    );
    const responses = await Promise.all([request(), request()]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
    assert.equal(pollCalls, 2);
    assert.equal(validateCalls, 1);
    const accounts = await fixture.store.listConnectionAccounts('T_TEST');
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.policy.kind, 'managed');
    if (accounts[0]?.policy.kind !== 'managed') assert.fail('expected managed account');
    assert.equal(accounts[0].policy.accountRef, 'ca_poll_once');
    assert.equal(accounts[0].policy.providerGeneration, 1);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('reconnect polling rejects another Agent account before provider polling', async () => {
  let pollCalls = 0;
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async pollAuthorization() {
      pollCalls += 1;
      return { status: 'active', accountRef: 'ca_cross_agent_reconnect', toolkit: 'gmail' };
    },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() { assert.fail('the other Agent account must not be revoked'); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.createAgent({
      id: 'agent_sibling', name: 'Sibling', instructions: 'Use Gmail.', enabled: true,
      creatorMembershipId: 'membership_test_owner', editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const existing = await fixture.store.putConnectionAccount({
      id: 'connection_cross_agent_reconnect', workspaceId: 'T_TEST', ownerKind: 'team',
      createdByMembershipId: 'membership_test_owner', providerId: 'google', label: 'Sibling Gmail',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'gmail',
        principalRef: 'chickpea:organization:org_oss', accountRef: 'ca_cross_agent_reconnect',
        allowedCapabilities: ['gmail.profile.read'],
        providerGeneration: 1, providerLineage: '0'.repeat(24),
      },
      secretRefId: 'secret_shared_reconnect', lifecycle: 'ready',
    }, 0, 'system');
    const started = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_TEST', agentId: 'agent_support',
        actorMembershipId: 'membership_test_owner', ownerKind: 'team',
        providerId: 'google', adapterId: 'composio', toolkit: 'gmail', label: 'Sibling Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'],
        connectionAccountId: existing.id,
        providerGeneration: 1, providerLineage: '0'.repeat(24),
      },
      randomSecret: () => '6'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings, actorMembershipId: 'membership_test_owner',
      browserSecret: started.browserSecret, authorizationRef: 'ca_cross_agent_reconnect',
    });
    assert.equal(existing.policy.kind, 'managed');
    if (existing.policy.kind !== 'managed') assert.fail('expected managed policy');
    const widenedCapabilities = ['gmail.profile.read', 'gmail.messages.send'];
    const widened = await fixture.store.putConnectionAccount({
      ...existing,
      policy: { ...existing.policy, allowedCapabilities: widenedCapabilities },
    }, existing.revision, 'system');
    await fixture.store.putAgentConnectionBinding({
      agentId: 'agent_sibling', connectionAccountId: existing.id, providerId: 'google',
      allowedCapabilities: widenedCapabilities, enabled: true,
    }, 'system');

    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/poll',
      {
        method: 'POST',
        headers: {
          ...auth(),
          cookie: `__Secure-chickpea_managed_authorization=${started.browserSecret}`,
        },
        body: '{}',
      },
    );

    assert.equal(response.status, 403, await response.clone().text());
    assert.equal((await response.json()).error, 'forbidden');
    assert.equal(pollCalls, 0);
    const preserved = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find(({ id }) => id === existing.id)!;
    assert.equal(preserved.revision, widened.revision);
    assert.equal(preserved.policy.kind, 'managed');
    if (preserved.policy.kind !== 'managed') assert.fail('expected managed policy');
    assert.deepEqual(preserved.policy.allowedCapabilities, widenedCapabilities);
    assert.deepEqual(
      (await fixture.store.listAgentConnectionBindings('agent_sibling'))[0]
        ?.allowedCapabilities,
      widenedCapabilities,
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('hostless poll cleans an unimported remote account after a lane conflict', async () => {
  const cleanedRemoteAccounts: string[] = [];
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async authorize() { throw new Error('unused'); },
    async pollAuthorization() {
      return { status: 'active', accountRef: 'ca_poll_lane_conflict', toolkit: 'gmail' };
    },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() {},
    async cleanupRemoteAccount({ accountRef }) { cleanedRemoteAccounts.push(accountRef); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const existing = await fixture.store.putConnectionAccount({
      id: 'connection_existing_gmail', workspaceId: 'T_TEST', ownerKind: 'team',
      createdByMembershipId: 'membership_test_owner', providerId: 'google',
      label: 'Existing Gmail', policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'gmail',
        principalRef: 'chickpea:organization:org_oss', accountRef: 'ca_existing_gmail',
        allowedCapabilities: ['gmail.profile.read'],
      },
      secretRefId: 'secret_existing_gmail', lifecycle: 'ready',
    }, 0, 'system');
    await fixture.store.putAgentConnectionBinding({
      agentId: 'agent_support', connectionAccountId: existing.id, providerId: 'google',
      allowedCapabilities: ['gmail.profile.read'], resourceConstraints: {}, enabled: true,
    }, 'system');
    const started = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_TEST', agentId: 'agent_support',
        actorMembershipId: 'membership_test_owner', ownerKind: 'team',
        providerId: 'google', adapterId: 'composio', toolkit: 'gmail', label: 'Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'], bindingCapabilities: ['gmail.profile.read'],
        providerGeneration: 1, providerLineage: '0'.repeat(24),
      },
      randomSecret: () => 'f'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings, actorMembershipId: 'membership_test_owner',
      browserSecret: started.browserSecret, authorizationRef: 'ca_poll_lane_conflict',
    });

    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/poll',
      {
        method: 'POST', headers: {
          ...auth(),
          cookie: `__Secure-chickpea_managed_authorization=${started.browserSecret}`,
        },
        body: '{}',
      },
    );

    assert.equal(response.status, 409, await response.clone().text());
    assert.deepEqual(await response.json(), { error: 'managed_authorization_invalid' });
    assert.deepEqual(cleanedRemoteAccounts, ['ca_poll_lane_conflict']);
    assert.equal(
      await fixture.settings.getSetting(await managedAuthorizationSettingKey('membership_test_owner')),
      undefined,
    );
    assert.deepEqual(
      (await fixture.store.listConnectionAccounts('T_TEST')).map(({ id }) => id),
      [existing.id],
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('terminal hostless polling deletes the unimported remote account before abandoning', async () => {
  const cleanedRemoteAccounts: string[] = [];
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async pollAuthorization() { return { status: 'terminal', reason: 'inactive' }; },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() {},
    async cleanupRemoteAccount({ accountRef }) { cleanedRemoteAccounts.push(accountRef); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const started = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_TEST', agentId: 'agent_support',
        actorMembershipId: 'membership_test_owner', ownerKind: 'team',
        providerId: 'google', adapterId: 'composio', toolkit: 'gmail', label: 'Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'], bindingCapabilities: ['gmail.profile.read'],
        providerGeneration: 1, providerLineage: '0'.repeat(24),
      },
      randomSecret: () => '1'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings, actorMembershipId: 'membership_test_owner',
      browserSecret: started.browserSecret, authorizationRef: 'ca_terminal_poll_cleanup',
    });

    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/poll',
      {
        method: 'POST', headers: {
          ...auth(),
          cookie: `__Secure-chickpea_managed_authorization=${started.browserSecret}`,
        },
        body: '{}',
      },
    );

    assert.equal(response.status, 409, await response.clone().text());
    assert.deepEqual(await response.json(), {
      error: 'managed_authorization_terminal', reason: 'inactive',
    });
    assert.deepEqual(cleanedRemoteAccounts, ['ca_terminal_poll_cleanup']);
    assert.equal(
      await fixture.settings.getSetting(await managedAuthorizationSettingKey('membership_test_owner')),
      undefined,
    );
    assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('transient import validation preserves active authorization for poll retry', async () => {
  let validateCalls = 0;
  const cleanedRemoteAccounts: string[] = [];
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async pollAuthorization() {
      return { status: 'active', accountRef: 'ca_import_validation_retry', toolkit: 'gmail' };
    },
    async validate() {
      validateCalls += 1;
      if (validateCalls === 1) {
        throw new ManagedProviderRequestError(
          'provider_unavailable',
          'temporary validation outage',
          {
            remoteCallCount: 1,
            providerToolCallCount: 0,
            capabilityToolDispatched: false,
            definiteFailure: false,
          },
        );
      }
    },
    async execute() { return { data: {} }; },
    async revoke({ policy }) { cleanedRemoteAccounts.push(policy.accountRef); },
    async cleanupRemoteAccount({ accountRef }) { cleanedRemoteAccounts.push(accountRef); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const started = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_TEST', agentId: 'agent_support',
        actorMembershipId: 'membership_test_owner', ownerKind: 'team',
        providerId: 'google', adapterId: 'composio', toolkit: 'gmail', label: 'Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'], bindingCapabilities: ['gmail.profile.read'],
        providerGeneration: 1, providerLineage: '0'.repeat(24),
      },
      randomSecret: () => '2'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings, actorMembershipId: 'membership_test_owner',
      browserSecret: started.browserSecret, authorizationRef: 'ca_import_validation_retry',
    });
    const poll = () => fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/poll',
      {
        method: 'POST', headers: {
          ...auth(),
          cookie: `__Secure-chickpea_managed_authorization=${started.browserSecret}`,
        },
        body: '{}',
      },
    );

    const unavailable = await poll();
    assert.equal(unavailable.status, 503, await unavailable.clone().text());
    assert.deepEqual(await unavailable.json(), {
      error: 'managed_authorization_poll_unavailable',
      message: 'Managed sign-in could not be checked yet. Chickpea will keep trying.',
    });
    assert.doesNotMatch(unavailable.headers.get('set-cookie') ?? '', /Max-Age=0/);
    assert.deepEqual(cleanedRemoteAccounts, []);
    assert.ok(
      await fixture.settings.getSetting(await managedAuthorizationSettingKey('membership_test_owner')),
    );

    const connected = await poll();
    assert.equal(connected.status, 200, await connected.clone().text());
    assert.equal((await connected.json() as { status: string }).status, 'connected');
    assert.equal(validateCalls, 2);
    assert.deepEqual(cleanedRemoteAccounts, []);
    assert.equal(
      await fixture.settings.getSetting(await managedAuthorizationSettingKey('membership_test_owner')),
      undefined,
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('definite import validation failure cleans authorization and returns terminal', async () => {
  const cleanedRemoteAccounts: string[] = [];
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async pollAuthorization() {
      return { status: 'active', accountRef: 'ca_definite_validation_failure', toolkit: 'gmail' };
    },
    async validate() {
      throw new ManagedProviderRequestError(
        'validation_failed',
        'grant verification failed',
        {
          remoteCallCount: 2,
          providerToolCallCount: 1,
          capabilityToolDispatched: false,
          definiteFailure: true,
        },
      );
    },
    async execute() { return { data: {} }; },
    async revoke({ policy }) { cleanedRemoteAccounts.push(policy.accountRef); },
    async cleanupRemoteAccount({ accountRef }) { cleanedRemoteAccounts.push(accountRef); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const started = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_TEST', agentId: 'agent_support',
        actorMembershipId: 'membership_test_owner', ownerKind: 'team',
        providerId: 'google', adapterId: 'composio', toolkit: 'gmail', label: 'Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'], bindingCapabilities: ['gmail.profile.read'],
        providerGeneration: 1, providerLineage: '0'.repeat(24),
      },
      randomSecret: () => '3'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings, actorMembershipId: 'membership_test_owner',
      browserSecret: started.browserSecret, authorizationRef: 'ca_definite_validation_failure',
    });

    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/poll',
      {
        method: 'POST', headers: {
          ...auth(),
          cookie: `__Secure-chickpea_managed_authorization=${started.browserSecret}`,
        },
        body: '{}',
      },
    );

    assert.equal(response.status, 409, await response.clone().text());
    assert.deepEqual(await response.json(), {
      error: 'managed_authorization_terminal', reason: 'failed',
    });
    assert.deepEqual(cleanedRemoteAccounts, ['ca_definite_validation_failure']);
    assert.equal(
      await fixture.settings.getSetting(await managedAuthorizationSettingKey('membership_test_owner')),
      undefined,
    );
    assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('fresh authorization remote collision leaves the owning Agent schedules paused', async () => {
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async pollAuthorization() {
      return { status: 'active', accountRef: 'ca_existing_import', toolkit: 'gmail' };
    },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() { assert.fail('an already imported account must not be revoked'); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.createAgent({
      id: 'agent_existing_import', name: 'Existing import', instructions: 'Use Gmail.', enabled: true,
      creatorMembershipId: 'membership_test_owner', editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const existing = await fixture.store.putConnectionAccount({
      id: 'connection_existing_import', workspaceId: 'T_TEST', ownerKind: 'team',
      createdByMembershipId: 'membership_test_owner', providerId: 'google', label: 'Existing Gmail',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'gmail',
        principalRef: 'chickpea:organization:org_oss', accountRef: 'ca_existing_import',
        allowedCapabilities: ['gmail.profile.read'],
        providerGeneration: 1, providerLineage: '0'.repeat(24),
      },
      secretRefId: 'secret_existing_import', lifecycle: 'needs_attention',
    }, 0, 'system');
    await fixture.store.putAgentConnectionBinding({
      agentId: 'agent_existing_import', connectionAccountId: existing.id, providerId: 'google',
      allowedCapabilities: ['gmail.profile.read'], enabled: true,
    }, 'system');
    await fixture.store.putAgentScheduleReference({
      scheduleId: 'schedule_existing_import', agentId: 'agent_existing_import',
      workspaceId: 'T_TEST', channelId: 'C_IMPORT',
      createdByMembershipId: 'membership_test_owner', runsAsMembershipId: 'membership_test_owner',
      authorityReceiptId: 'authority_existing_import',
      requiredConnectionAccountIds: [existing.id],
      connectionPauseAccountIds: [existing.id], state: 'needs_attention',
    }, undefined, 'system');
    const started = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_TEST', agentId: 'agent_support',
        actorMembershipId: 'membership_test_owner', ownerKind: 'team',
        providerId: 'google', adapterId: 'composio', toolkit: 'gmail', label: 'Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'], bindingCapabilities: ['gmail.profile.read'],
        providerGeneration: 1, providerLineage: '0'.repeat(24),
      },
      randomSecret: () => '4'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings, actorMembershipId: 'membership_test_owner',
      browserSecret: started.browserSecret, authorizationRef: 'ca_existing_import',
    });

    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/poll',
      {
        method: 'POST', headers: {
          ...auth(),
          cookie: `__Secure-chickpea_managed_authorization=${started.browserSecret}`,
        },
        body: '{}',
      },
    );

    assert.equal(response.status, 409, await response.clone().text());
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST'))
        .find(({ id }) => id === existing.id)?.lifecycle,
      'needs_attention',
    );
    const schedule = (await fixture.store.listAgentScheduleReferences('agent_existing_import'))[0]!;
    assert.equal(schedule.state, 'needs_attention');
    assert.deepEqual(schedule.connectionPauseAccountIds, [existing.id]);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('canceling hostless authorization revokes only the unimported remote grant', async () => {
  const revokedRefs: string[] = [];
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async authorize() { throw new Error('unused'); },
    async pollAuthorization() { return { status: 'pending' }; },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke({ policy }) { revokedRefs.push(policy.accountRef); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const started = await beginManagedAuthorization({
      settings: fixture.settings,
      input: {
        workspaceId: 'T_TEST', agentId: 'agent_support',
        actorMembershipId: 'membership_test_owner', ownerKind: 'team',
        providerId: 'google', adapterId: 'composio', toolkit: 'gmail', label: 'Gmail',
        principalRef: 'chickpea:organization:org_oss',
        allowedCapabilities: ['gmail.profile.read'],
        bindingCapabilities: ['gmail.profile.read'],
      },
      randomSecret: () => 'f'.repeat(64),
    });
    await recordManagedAuthorizationRequest({
      settings: fixture.settings,
      actorMembershipId: 'membership_test_owner',
      browserSecret: started.browserSecret,
      authorizationRef: 'ca_cancel_exact',
    });

    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/cancel',
      {
        method: 'POST',
        headers: {
          ...auth(),
          cookie: `__Secure-chickpea_managed_authorization=${started.browserSecret}`,
        },
        body: '{}',
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { cancelled: true });
    assert.deepEqual(revokedRefs, ['ca_cancel_exact']);
    assert.equal(
      await fixture.settings.getSetting(await managedAuthorizationSettingKey('membership_test_owner')),
      undefined,
    );
    assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Agent create owns its handle, generated avatar, edit policy, and creator', async () => {
  const fixture = harness();
  try {
    const { agent } = await createAgent(fixture.app);
    assert.equal(agent.creatorMembershipId, 'membership_test_owner');
    assert.equal(agent.editPolicy, 'creator_and_admins');
    assert.equal(agent.lifecycle, 'active');
    assert.equal(agent.slackPresence.normalizedHandle, 'support');
    assert.equal(agent.slackPresence.avatar.kind, 'generated');
    assert.match(agent.slackPresence.avatar.seed, /^chickpea-avatar-v1:\d{2}:/);
    assert.match(agent.slackPresence.avatar.url, /\/assets\/agents\/agent_support\/avatar\/1$/);

    const avatar = await fixture.app.request(agent.slackPresence.avatar.url);
    assert.equal(avatar.status, 200);
    assert.equal(avatar.headers.get('content-type'), 'image/png');
    const avatarBytes = new Uint8Array(await avatar.arrayBuffer());
    assert.deepEqual([...avatarBytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.deepEqual(avatarBytes, await defaultAgentAvatarPng(agent.slackPresence.avatar.seed));
    assert.match(avatar.headers.get('cache-control') ?? '', /immutable/);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

/** An Agent whose own Slack app's bot holds `handle`. */
async function appAgentHolding(store: SqliteConfigStore, handle: string) {
  const created = await store.createAgent({
    id: 'agent_helpdesk', name: 'Helpdesk', instructions: 'Answer tickets.', enabled: true, lifecycle: 'active',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  return store.updateAgent(created.id, {
    slackPresence: {
      kind: 'agent_app', requestedHandle: handle, normalizedHandle: handle, desiredState: 'active', health: 'healthy',
      avatar: { kind: 'generated', revision: 1, seed: 'helpdesk' },
      app: {
        state: 'active', at: 1, app: { appId: 'A0HELPDESK', clientId: '1.client' }, icon: 'agent_avatar',
        botUserId: 'UHELPDESKBOT', installedAt: 1, installedBy: 'U_OWNER',
      },
    },
  }, created.revision, 'system');
}

test("an Agent that shared its handle with an app Agent before Chickpea kept handles unique still saves other edits from Admin", async () => {
  const fixture = harness();
  try {
    await appAgentHolding(fixture.store, 'support');
    const created = await fixture.store.createAgent({
      creatorMembershipId: 'membership_someone_else', editPolicy: 'creator_and_admins',
      id: 'agent_support', name: 'Support', instructions: 'Answer support questions.', enabled: true, lifecycle: 'active',
      model: 'local-stub/admin-agent', skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const support = await fixture.store.updateAgent(created.id, {
      slackPresence: { ...created.slackPresence!, requestedHandle: 'support', normalizedHandle: 'support' },
    }, created.revision, 'system');
    await enroll(fixture.store, support.id);
    // Admin sends the handle with every save.
    const saved = await fixture.app.request(`http://localhost/admin/api/agents/${support.id}`, {
      method: 'PATCH', headers: auth(),
      body: JSON.stringify({ expectedRevision: (await fixture.store.getAgent(support.id)).revision, handle: 'support', instructions: 'Answer support questions kindly.' }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await fixture.store.getAgentFunding(support.id)).kind, 'unavailable');
    assert.equal((await fixture.store.getAgent(support.id)).instructions, 'Answer support questions kindly.');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test("Admin refuses to create an Agent, or rename one, onto a handle another Agent's own app holds, until that Agent is archived", async () => {
  const fixture = harness();
  try {
    const holder = await appAgentHolding(fixture.store, 'support');
    const refused = await fixture.app.request('http://localhost/admin/api/agents', {
      method: 'POST', headers: auth(),
      body: JSON.stringify({
        id: 'agent_support', name: 'Support Triage', handle: 'Support', editPolicy: 'creator_and_admins',
        instructions: 'Answer support questions.', enabled: true, model: 'local-stub/admin-agent',
      }),
    });
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(), { error: 'invalid_request', message: '@support is already in use.' });
    assert.equal((await fixture.store.listUserAgents()).some(({ id }) => id === 'agent_support'), false, 'nothing is created');

    const triage = await fixture.store.createAgent({
      id: 'agent_triage', name: 'Triage', instructions: 'Sort questions.', enabled: true, lifecycle: 'active', model: 'local-stub/admin-agent',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const rename = (handle: string, revision: number) => fixture.app.request(`http://localhost/admin/api/agents/${triage.id}`, {
      method: 'PATCH', headers: auth(), body: JSON.stringify({ expectedRevision: revision, handle }),
    });
    const renamed = await rename('support', triage.revision);
    assert.equal(renamed.status, 400);
    // Free handles to choose from, as the management MCP offers for the same refusal.
    assert.deepEqual(await renamed.json(), {
      error: 'invalid_request', message: '@support is already in use.', suggestions: ['support-team', 'support-2', 'support-3'],
    });
    assert.equal((await fixture.store.getAgent(triage.id)).slackPresence?.normalizedHandle, triage.slackPresence?.normalizedHandle);

    await fixture.store.updateAgent(holder.id, { lifecycle: 'archived' }, holder.revision, 'system');
    assert.equal((await rename('support', triage.revision)).status, 200, 'an archived Agent holds no handle');
    assert.equal((await fixture.store.getAgent(triage.id)).slackPresence?.normalizedHandle, 'support');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Agent create keeps a ready-made Agent\'s default avatar, refuses any other, and still picks one when none is asked for', async () => {
  const fixture = harness();
  try {
    const post = (id: string, avatar?: unknown) => fixture.app.request('http://localhost/admin/api/agents', {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({
        id, name: id, handle: id.slice('agent_'.length), instructions: 'Answer support questions.',
        enabled: true, model: 'local-stub/admin-agent', ...(avatar === undefined ? {} : { avatar }),
      }),
    });
    for (const refused of [
      '../01-sage.png', 'agent-defaults/01-sage.png', '/chickpea-avatars/agent-defaults/01-sage.png',
      'https://example.com/01-sage.png', '13-unknown.png', null, 1,
    ]) {
      assert.equal((await post('agent_refused', refused)).status, 400, `refuses ${String(refused)}`);
    }
    assert.equal((await fixture.store.listUserAgents()).length, 0, 'nothing refused is created');

    // Asked for twice: a least-used pick would never repeat sage while eleven defaults are unused.
    for (const id of ['agent_support', 'agent_helpdesk']) {
      const chosen = await post(id, '01-sage.png');
      assert.equal(chosen.status, 201);
      const { agent } = await chosen.json() as { agent: Record<string, any> };
      assert.match(agent.slackPresence.avatar.seed, /^chickpea-avatar-v1:01:/);
      const avatar = await fixture.app.request(agent.slackPresence.avatar.url);
      assert.deepEqual(
        new Uint8Array(await avatar.arrayBuffer()),
        new Uint8Array(readFileSync(new URL('../assets/chickpea-avatars/agent-defaults/01-sage.png', import.meta.url))),
      );
    }

    // Without one, the least-used defaults are drawn from, and the ones chosen count as used.
    const unchosen = await (await post('agent_other')).json() as { agent: Record<string, any> };
    assert.match(unchosen.agent.slackPresence.avatar.seed, /^chickpea-avatar-v1:(0[2-9]|1[0-2]):/);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('activated Agents inherit the Workspace default and a pinned Agent can reset to it', async () => {
  const fixture = harness();
  try {
    const base = await fixture.store.createAgent(createDemoStarterAgent());
    const installation = await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST',
      transportMode: 'direct',
      runtimeContract: 'legacy',
      defaultAgentId: base.id,
    });
    await fixture.store.putWorkspaceModelDefault({
      workspaceId: installation.workspaceId,
      modelId: 'local-stub/workspace',
      provenance: 'admin_selected',
      lastChangedByMembershipId: 'membership_test_owner',
    }, 1);
    await fixture.store.updateWorkspaceInstallation(
      installation.workspaceId,
      { runtimeContract: 'chickpea-v1' },
      installation.revision,
    );

    const createdResponse = await fixture.app.request('http://localhost/admin/api/agents', {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({
        id: 'agent_inheriting',
        name: 'Inheriting',
        instructions: 'Use the shared model.',
        enabled: true,
      }),
    });
    assert.equal(createdResponse.status, 201);
    const created = (await createdResponse.json() as { agent: Record<string, any> }).agent;
    assert.equal(created.model, undefined);
    assert.deepEqual(created.modelPolicy, {
      source: 'workspace_default',
      effectiveModel: 'local-stub/workspace',
      effectiveModelName: null,
      effort: null,
      efforts: [],
      standardEffort: null,
      live: true,
      workspaceDefaultRevision: 2,
    });

    const pinnedResponse = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_inheriting',
      {
        method: 'PATCH',
        headers: auth(),
        body: JSON.stringify({
          expectedRevision: created.revision,
          model: 'local-stub/pinned',
        }),
      },
    );
    assert.equal(pinnedResponse.status, 200);
    const pinned = (await pinnedResponse.json() as { agent: Record<string, any> }).agent;
    assert.deepEqual(pinned.modelPolicy, {
      source: 'pinned',
      effectiveModel: 'local-stub/pinned',
      effectiveModelName: null,
      effort: null,
      efforts: [],
      standardEffort: null,
      live: true,
      workspaceDefaultRevision: 2,
    });

    const resetResponse = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_inheriting',
      {
        method: 'PATCH',
        headers: auth(),
        body: JSON.stringify({ expectedRevision: pinned.revision, model: null }),
      },
    );
    assert.equal(resetResponse.status, 200);
    const reset = (await resetResponse.json() as { agent: Record<string, any> }).agent;
    assert.equal(reset.model, undefined);
    assert.deepEqual(reset.modelPolicy, {
      source: 'workspace_default',
      effectiveModel: 'local-stub/workspace',
      effectiveModelName: null,
      effort: null,
      efforts: [],
      standardEffort: null,
      live: true,
      workspaceDefaultRevision: 2,
    });
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('the Agents list names each Agent model from the active catalog, then Pi', async () => {
  const fixture = harness();
  try {
    const pinned = {
      agent_cataloged: 'openai/gpt-6.1-terra',
      agent_gemini: 'google/gemini-4-argon',
      agent_openrouter: 'openrouter/deepseek/deepseek-v4.1-flash',
      agent_workers_ai: 'cloudflare/@cf/zai-org/glm-4.7-flash',
      agent_uncataloged: 'local-stub/uncataloged',
    };
    for (const [id, model] of Object.entries(pinned)) {
      await fixture.store.createAgent({ ...createDemoStarterAgent(), id, name: id, model });
    }

    const response = await fixture.app.request('http://localhost/admin/api/agents', { headers: auth() });
    assert.equal(response.status, 200, await response.clone().text());
    const { agents } = await response.json() as { agents: Array<Record<string, any>> };
    const policy = (id: string) => agents.find((agent) => agent.id === id)?.modelPolicy;
    assert.equal(policy('agent_cataloged').effectiveModel, 'openai/gpt-6.1-terra');
    assert.equal(policy('agent_cataloged').effectiveModelName, 'GPT-6.1 Terra');
    assert.equal(policy('agent_gemini').effectiveModelName, 'Gemini 4 Argon');
    assert.equal(policy('agent_openrouter').effectiveModelName, 'DeepSeek: DeepSeek V4.1 Flash');
    assert.equal(policy('agent_workers_ai').effectiveModelName, 'GLM-4.7-Flash');
    assert.equal(policy('agent_uncataloged').effectiveModel, 'local-stub/uncataloged');
    assert.equal(policy('agent_uncataloged').effectiveModelName, null);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('the Chickpea system Agent stays hidden across direct and nested Admin routes', async () => {
  const fixture = harness();
  try {
    const base = await fixture.store.createAgent(createDemoStarterAgent());
    const installation = await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST',
      transportMode: 'direct',
      runtimeContract: 'legacy',
      defaultAgentId: base.id,
    });
    const workspaceDefault = await fixture.store.putWorkspaceModelDefault({
      workspaceId: installation.workspaceId,
      modelId: 'local-stub/workspace',
      provenance: 'admin_selected',
      lastChangedByMembershipId: 'membership_test_owner',
    }, 1);
    await fixture.store.activateChickpeaCutover({
      workspaceId: installation.workspaceId,
      expectedInstallationRevision: installation.revision,
      expectedDefaultRevision: workspaceDefault.revision,
      defaultReady: true,
    });

    const requests: Array<[string, RequestInit?]> = [
      ['http://localhost/admin/api/agents/agent_chickpea'],
      ['http://localhost/admin/api/agents/agent_chickpea/memory'],
      ['http://localhost/admin/api/agents/agent_chickpea/schedules'],
      ['http://localhost/admin/api/agents/agent_chickpea/connections?workspaceId=T_TEST'],
      ['http://localhost/admin/api/agents/agent_chickpea', {
        method: 'PATCH',
        body: JSON.stringify({ expectedRevision: 1, instructions: 'Changed' }),
      }],
    ];
    for (const [url, init] of requests) {
      const response = await fixture.app.request(url, {
        ...init,
        headers: auth(),
      });
      assert.equal(response.status, 404, `${init?.method ?? 'GET'} ${url}`);
      assert.equal((await response.json() as { error: string }).error, 'not_found');
    }
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Agent creation reserves Chickpea system identities across id, name, and handle', async () => {
  const fixture = harness();
  try {
    const cases = [
      { id: 'agent_chickpea', name: 'Helper', handle: 'helper' },
      { id: 'chick-pea', name: 'Helper', handle: 'helper' },
      { id: 'agent_helper', name: 'CHICK_PEA', handle: 'helper' },
      { id: 'agent_helper', name: 'Helper', handle: 'Chick pea!!' },
    ];
    for (const candidate of cases) {
      const response = await fixture.app.request('http://localhost/admin/api/agents', {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({
          ...candidate,
          instructions: 'Help people.',
          enabled: true,
          model: 'local-stub/admin-agent',
        }),
      });
      assert.equal(response.status, 400, JSON.stringify(candidate));
      assert.equal((await response.json() as { error: string }).error, 'invalid_request');
    }
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Agent-owned MCP credentials cannot target an undeclared header', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'custom', label: 'Unsafe',
          credential: 'secret', allowedCapabilities: [],
          mcp: {
            id: 'unsafe', displayName: 'Unsafe', url: 'https://mcp.example.test/mcp',
            transport: 'streamable-http', authMode: 'none', headerNames: [],
            credentialHeaderName: 'x-api-key', enabled: true,
            lifecycleStatus: 'pending', statusText: '', discoveredTools: [], allowedTools: [],
          },
        }),
      },
    );
    assert.equal(response.status, 400, await response.clone().text());
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

// Defect caught: Admin's MCP door storing a key prefix with a line break, which no header can send.
test('Agent PATCH refuses an MCP key prefix with a line break or other control character', async () => {
  const fixture = harness();
  try {
    const created = await fixture.store.createAgent({
      id: 'agent_mcp_prefix_line_break',
      name: 'MCP prefix line break',
      instructions: 'Keep header values sendable.',
      enabled: true,
      model: 'local-stub/security',
      skills: [],
      mcpServers: [{
        id: 'header-mcp', displayName: 'Header MCP', url: 'https://mcp.example.com/rpc',
        transport: 'streamable-http', authMode: 'none', headerNames: ['X-Api-Key'],
        credentialHeaderName: 'X-Api-Key', credentialValuePrefix: 'Token ',
        credentialOptional: false, enabled: true, lifecycleStatus: 'ready', statusText: '',
        discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
      }],
      apiConnections: [],
      repositories: [],
    });
    const { credentialRef: _credentialRef, ...connection } = created.mcpServers[0]!;
    for (const credentialValuePrefix of ['Token\r\nX-Other: 1 ', 'Token\n', 'Token\u0000']) {
      const response = await fixture.app.request(`http://localhost/admin/api/agents/${created.id}`, {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision: created.revision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(created.credentialIncarnation),
          mcpServers: [{ ...connection, credentialValuePrefix }],
        }),
      });
      assert.equal(response.status, 400, JSON.stringify(credentialValuePrefix));
    }
    assert.equal((await fixture.store.getAgent(created.id)).mcpServers[0]?.credentialValuePrefix, 'Token ');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

// Defect caught: Admin's MCP door storing a key as the value prefix, which the management door refuses.
test('Agent PATCH refuses a new MCP key prefix that looks like a key, and keeps a stored one', async () => {
  const fixture = harness();
  try {
    const keyLike = `Token ${'3f9a8b7c'.repeat(3)} `;
    const server = {
      id: 'header-mcp', displayName: 'Header MCP', url: 'https://mcp.example.com/rpc',
      transport: 'streamable-http' as const, authMode: 'none' as const, headerNames: ['X-Api-Key'],
      credentialHeaderName: 'X-Api-Key', credentialOptional: false, enabled: true,
      lifecycleStatus: 'ready' as const, statusText: '', discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
    };
    const patch = async (agent: Awaited<ReturnType<typeof fixture.store.createAgent>>, credentialValuePrefix: string) => {
      const { credentialRef: _credentialRef, ...connection } = agent.mcpServers[0]!;
      return fixture.app.request(`http://localhost/admin/api/agents/${agent.id}`, {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision: agent.revision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(agent.credentialIncarnation),
          mcpServers: [{ ...connection, displayName: 'Renamed', credentialValuePrefix }],
        }),
      });
    };
    const fresh = await fixture.store.createAgent({
      id: 'agent_mcp_prefix_new', name: 'New prefix', instructions: 'Keep keys out of config.', enabled: true,
      model: 'local-stub/security', skills: [], mcpServers: [{ ...server, credentialValuePrefix: 'Token ' }],
      apiConnections: [], repositories: [],
    });
    const refused = await patch(fresh, keyLike);
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /value prefix is the text before the key/);

    const stored = await fixture.store.createAgent({
      id: 'agent_mcp_prefix_stored', name: 'Stored prefix', instructions: 'Keep keys out of config.', enabled: true,
      model: 'local-stub/security', skills: [], mcpServers: [{ ...server, credentialValuePrefix: keyLike }],
      apiConnections: [], repositories: [],
    });
    const kept = await patch(stored, keyLike);
    assert.equal(kept.status, 200, await kept.clone().text());
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Agent PATCH preserves MCP credential policy across header casing changes', async () => {
  const fixture = harness();
  try {
    const created = await fixture.store.createAgent({
      id: 'agent_mcp_credential_policy',
      name: 'MCP credential policy',
      instructions: 'Keep credential delivery policy intact.',
      enabled: true,
      model: 'local-stub/security',
      skills: [],
      mcpServers: [{
        id: 'header-mcp', displayName: 'Header MCP', url: 'https://mcp.example.com/rpc',
        transport: 'streamable-http', authMode: 'none', headerNames: ['X-Api-Key'],
        credentialHeaderName: 'X-Api-Key', credentialValuePrefix: 'Token ',
        credentialOptional: false, enabled: true, lifecycleStatus: 'ready', statusText: '',
        discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
      }],
      apiConnections: [],
      repositories: [],
    });
    const originalRef = boundMcpCredentialRef(created.id, created.mcpServers[0]!);
    await fixture.settings.setSetting(
      mcpHeaderSettingKey(originalRef, 'X-Api-Key'),
      'still-bound-after-rename',
    );
    const { credentialRef: _credentialRef, ...connection } = created.mcpServers[0]!;
    const response = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}`,
      {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision: created.revision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(created.credentialIncarnation),
          mcpServers: [{
            ...connection,
            displayName: 'Renamed Header MCP',
            headerNames: ['x-api-key'],
            credentialHeaderName: 'x-api-key',
          }],
        }),
      },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const updated = await fixture.store.getAgent(created.id);
    const stored = updated.mcpServers[0]!;
    assert.equal(stored.credentialHeaderName, 'x-api-key');
    assert.equal(stored.credentialValuePrefix, 'Token ');
    assert.equal(stored.credentialOptional, false);
    assert.equal(stored.credentialRef, created.mcpServers[0]?.credentialRef);
    assert.equal(
      (await resolveMcpSecrets(
        boundMcpCredentialRef(created.id, stored),
        ['x-api-key'],
        undefined,
        fixture.settings,
      )).headers['x-api-key'],
      'still-bound-after-rename',
    );

    await fixture.store.updateAgent(created.id, { creatorMembershipId: 'another_creator' }, undefined, 'system');
    const { enroll } = await import('./fixtures/engine-binding.ts');
    await enroll(fixture.store, created.id);
    const currentRef = boundMcpCredentialRef(created.id, stored);
    const secretResponse = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}/mcp/secrets/${stored.id}`,
      {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({
          expectedRevision: (await fixture.store.getAgent(created.id)).revision,
          expectedCredentialBinding: currentRef.credentialBinding,
          headerNames: ['x-api-key'],
          headers: { 'x-api-key': 'newer-same-ref-value' },
          removeHeaderNames: ['X-Api-Key'],
        }),
      },
    );
    assert.equal(secretResponse.status, 200, await secretResponse.clone().text());
    assert.equal(
      (await resolveMcpSecrets(currentRef, ['X-Api-Key'], undefined, fixture.settings))
        .headers['X-Api-Key'],
      'newer-same-ref-value',
      'a stale case-only removal cannot delete the current same-ref write',
    );
    assert.equal((await fixture.store.getAgentFunding(created.id)).kind, 'unavailable');
    await enroll(fixture.store, created.id);
    const removed = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}/mcp/secrets/${stored.id}`, {
        method: 'DELETE', headers: auth(), body: JSON.stringify({
          expectedRevision: (await fixture.store.getAgent(created.id)).revision,
          expectedCredentialBinding: currentRef.credentialBinding, headerNames: ['x-api-key'],
        }),
      });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.equal((await fixture.store.getAgentFunding(created.id)).kind, 'unavailable');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('retargeting and same-id reset retire only the affected static credentials', async () => {
  const fixture = harness();
  try {
    const created = await fixture.store.createAgent({
      id: 'agent_credential_binding',
      name: 'Credential binding',
      instructions: 'Keep each credential on its reviewed target.',
      enabled: true,
      model: 'local-stub/security',
      skills: [],
      mcpServers: [
        {
          id: 'primary-mcp', displayName: 'Primary MCP', url: 'https://mcp.example.com/rpc',
          transport: 'streamable-http', authMode: 'bearer', headerNames: [], enabled: true,
          lifecycleStatus: 'ready', statusText: '', discoveredTools: [{ name: 'search' }],
          allowedTools: ['search'],
        },
        {
          id: 'sibling-mcp', displayName: 'Sibling MCP', url: 'https://sibling.example.com/rpc',
          transport: 'streamable-http', authMode: 'bearer', headerNames: [], enabled: true,
          lifecycleStatus: 'ready', statusText: '', discoveredTools: [{ name: 'search' }],
          allowedTools: ['search'],
        },
      ],
      apiConnections: [
        {
          id: 'primary-api', displayName: 'Primary API', allowedHosts: ['api.example.com'],
          pathPrefixes: ['/v1'], headerName: 'Authorization', headerValuePrefix: 'Bearer ',
          allowedMethods: ['GET'], enabled: true, authMode: 'credential',
        },
        {
          id: 'sibling-api', displayName: 'Sibling API', allowedHosts: ['sibling.example.com'],
          pathPrefixes: ['/v1'], headerName: 'X-Api-Key', allowedMethods: ['GET'],
          enabled: true, authMode: 'credential',
        },
      ],
      repositories: [],
    });
    const originalMcp = boundMcpCredentialRef(created.id, created.mcpServers[0]!);
    const siblingMcp = boundMcpCredentialRef(created.id, created.mcpServers[1]!);
    const originalApi = boundApiCredentialRef(created.id, created.apiConnections[0]!);
    const siblingApi = boundApiCredentialRef(created.id, created.apiConnections[1]!);

    for (const [connectionId, bearerToken, expectedCredentialBinding] of [
      ['primary-mcp', 'primary-mcp-secret', originalMcp.credentialBinding],
      ['sibling-mcp', 'sibling-mcp-secret', siblingMcp.credentialBinding],
    ]) {
      const response = await fixture.app.request(
        `http://localhost/admin/api/agents/${created.id}/mcp/secrets/${connectionId}`,
        {
          method: 'PUT', headers: auth(),
          body: JSON.stringify({ expectedRevision: created.revision, expectedCredentialBinding, bearerToken, headerNames: [] }),
        },
      );
      assert.equal(response.status, 200, await response.clone().text());
    }
    for (const [connectionId, credential, expectedCredentialBinding] of [
      ['primary-api', 'primary-api-secret', originalApi.credentialBinding],
      ['sibling-api', 'sibling-api-secret', siblingApi.credentialBinding],
    ]) {
      const response = await fixture.app.request(
        `http://localhost/admin/api/agents/${created.id}/api-connections/secrets/${connectionId}`,
        {
          method: 'PUT', headers: auth(),
          body: JSON.stringify({ expectedRevision: created.revision, expectedCredentialBinding, credential }),
        },
      );
      assert.equal(response.status, 200, await response.clone().text());
    }

    const mcpServers = created.mcpServers.map(({ credentialRef: _credentialRef, ...connection }) =>
      connection.id === 'primary-mcp'
        ? { ...connection, url: 'https://new-mcp.example.com/rpc' }
        : connection);
    const apiConnections = created.apiConnections.map(({ credentialRef: _credentialRef, ...connection }) =>
      connection.id === 'primary-api'
        ? { ...connection, allowedHosts: ['new-api.example.com'] }
        : connection);
    const patched = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}`,
      {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision: created.revision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(created.credentialIncarnation),
          mcpServers,
          apiConnections,
        }),
      },
    );
    assert.equal(patched.status, 200, await patched.clone().text());
    assert.doesNotMatch(await patched.clone().text(), /credentialRef/);

    const retargeted = await fixture.store.getAgent(created.id);
    const currentMcp = boundMcpCredentialRef(created.id, retargeted.mcpServers[0]!);
    const currentApi = boundApiCredentialRef(created.id, retargeted.apiConnections[0]!);
    assert.notEqual(currentMcp.credentialRef, originalMcp.credentialRef);
    assert.notEqual(currentApi.credentialRef, originalApi.credentialRef);
    assert.equal(await fixture.settings.getSetting(mcpBearerSettingKey(originalMcp)), undefined);
    assert.equal(await fixture.settings.getSetting(connectorCredentialSettingKey(originalApi)), undefined);
    assert.equal((await resolveMcpSecrets(currentMcp, [], undefined, fixture.settings)).bearer, undefined);
    assert.equal(await resolveConnectorCredential(currentApi, undefined, fixture.settings), undefined);
    assert.equal(
      await fixture.settings.getSetting(mcpBearerSettingKey(siblingMcp)),
      'sibling-mcp-secret',
    );
    assert.equal(
      await fixture.settings.getSetting(connectorCredentialSettingKey(siblingApi)),
      'sibling-api-secret',
    );

    const staleApiWrite = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}/api-connections/secrets/primary-api`,
      {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({
          expectedRevision: created.revision,
          expectedCredentialBinding: originalApi.credentialBinding,
          credential: 'stale-api-secret',
        }),
      },
    );
    assert.equal(staleApiWrite.status, 409, await staleApiWrite.clone().text());
    assert.equal(await resolveConnectorCredential(currentApi, undefined, fixture.settings), undefined);

    const reset = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}`,
      {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision: retargeted.revision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(retargeted.credentialIncarnation),
          mcpServers,
          apiConnections,
          credentialResets: { mcp: ['primary-mcp'], api: ['primary-api'] },
        }),
      },
    );
    assert.equal(reset.status, 200, await reset.clone().text());
    const resetAgent = await fixture.store.getAgent(created.id);
    assert.notEqual(resetAgent.mcpServers[0]?.credentialRef, currentMcp.credentialRef);
    assert.notEqual(resetAgent.apiConnections[0]?.credentialRef, currentApi.credentialRef);
    assert.equal(
      await fixture.settings.getSetting(mcpBearerSettingKey(siblingMcp)),
      'sibling-mcp-secret',
    );
    assert.equal(
      await fixture.settings.getSetting(connectorCredentialSettingKey(siblingApi)),
      'sibling-api-secret',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an MCP secret write that loses a concurrent policy race is scrubbed', async () => {
  const store = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  let releaseWrite: (() => void) | undefined;
  let reachedWrite: (() => void) | undefined;
  const released = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const reached = new Promise<void>((resolve) => { reachedWrite = resolve; });
  let delayedKey = '';
  let delayed = false;
  const delayedSettings: SettingsStore = {
    getSetting: (key) => settings.getSetting(key),
    getSettings: (keys) => settings.getSettings(keys),
    setSetting: (key, value) => settings.setSetting(key, value),
    async applySettingsPatch(patch) {
      if (!delayed && patch.set?.some(({ key }) => key === delayedKey)) {
        delayed = true;
        reachedWrite?.();
        await released;
      }
      return settings.applySettingsPatch(patch);
    },
    deleteSetting: (key) => settings.deleteSetting(key),
    mergeSettingStringSet: (key, values) => settings.mergeSettingStringSet(key, values),
  };
  const fixture = harness(
    new FakeTransport(),
    { settings: delayedSettings },
    { store, settings },
  );
  try {
    const created = await store.createAgent({
      id: 'agent_mcp_write_race',
      name: 'MCP write race',
      instructions: 'Use one reviewed target.',
      enabled: true,
      model: 'local-stub/security',
      skills: [],
      mcpServers: [{
        id: 'race-mcp', displayName: 'Race MCP', url: 'https://old.example.com/rpc',
        transport: 'streamable-http', authMode: 'bearer', headerNames: [], enabled: true,
        lifecycleStatus: 'ready', statusText: '', discoveredTools: [{ name: 'search' }],
        allowedTools: ['search'],
      }],
      apiConnections: [],
      repositories: [],
    });
    const oldRef = boundMcpCredentialRef(created.id, created.mcpServers[0]!);
    delayedKey = mcpBearerSettingKey(oldRef);
    const staleWrite = fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}/mcp/secrets/race-mcp`,
      {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({
          expectedRevision: created.revision,
          expectedCredentialBinding: oldRef.credentialBinding,
          bearerToken: 'stale-target-secret',
          headerNames: [],
        }),
      },
    );
    await Promise.race([
      reached,
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error('secret write did not reach the race barrier')),
        2_000,
      )),
    ]);

    const { credentialRef: _credentialRef, ...connection } = created.mcpServers[0]!;
    const patch = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}`,
      {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision: created.revision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(created.credentialIncarnation),
          mcpServers: [{ ...connection, url: 'https://new.example.com/rpc' }],
        }),
      },
    );
    assert.equal(patch.status, 200, await patch.clone().text());
    releaseWrite?.();

    const staleResponse = await staleWrite;
    assert.equal(staleResponse.status, 409, await staleResponse.clone().text());
    assert.equal(
      (await staleResponse.json() as { error: string }).error,
      'connection_changed',
    );
    const current = await store.getAgent(created.id);
    const newRef = boundMcpCredentialRef(created.id, current.mcpServers[0]!);
    assert.notEqual(newRef.credentialRef, oldRef.credentialRef);
    assert.equal(await settings.getSetting(mcpBearerSettingKey(oldRef)), undefined);
    assert.equal(await settings.getSetting(mcpBearerSettingKey(newRef)), undefined);
  } finally {
    releaseWrite?.();
    store.close();
    settings.close();
  }
});

test('an Agent credential reset retires the prior MCP OAuth namespace', async () => {
  const fixture = harness();
  try {
    const created = await fixture.store.createAgent({
      id: 'agent_mcp_oauth_reset',
      name: 'MCP OAuth reset',
      instructions: 'Never reuse an authorization from a removed connection.',
      enabled: true,
      model: 'local-stub/security',
      skills: [],
      mcpServers: [{
        id: 'linear', displayName: 'Linear', url: 'https://mcp.example.com/rpc',
        transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
        lifecycleStatus: 'ready', statusText: 'Connected', discoveredTools: [], allowedTools: [],
      }],
      apiConnections: [],
      repositories: [],
    });
    const oldRef = boundMcpCredentialRef(created.id, created.mcpServers[0]!);
    const oldKeys = mcpOAuthSettingKeys(oldRef);
    await fixture.settings.setSetting(oldKeys[2], JSON.stringify({
      serverUrl: 'https://mcp.example.com/rpc',
      tokens: { access_token: 'must-not-survive', token_type: 'Bearer' },
      obtainedAt: 1,
    }));

    const { credentialRef: _credentialRef, ...policy } = created.mcpServers[0]!;
    const response = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}`,
      {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision: created.revision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(created.credentialIncarnation),
          mcpServers: [policy],
          credentialResets: { mcp: ['linear'] },
        }),
      },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const reset = await fixture.store.getAgent(created.id);
    const newRef = boundMcpCredentialRef(reset.id, reset.mcpServers[0]!);
    assert.notEqual(newRef.credentialRef, oldRef.credentialRef);
    assert.deepEqual(await fixture.settings.getSettings(oldKeys), oldKeys.map(() => undefined));
    assert.deepEqual(
      await fixture.settings.getSettings(mcpOAuthSettingKeys(newRef)),
      mcpOAuthSettingKeys(newRef).map(() => undefined),
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an Agent credential reset invalidates same-policy API OAuth authorization', async () => {
  const fixture = harness();
  try {
    const created = await fixture.store.createAgent({
      id: 'agent_api_oauth_reset',
      name: 'API OAuth reset',
      instructions: 'Require a new authorization after resetting the connection.',
      enabled: true,
      model: 'local-stub/security',
      skills: [],
      mcpServers: [],
      apiConnections: [{
        id: 'google-workspace', displayName: 'Google Workspace',
        allowedHosts: ['gmail.googleapis.com'], pathPrefixes: ['/gmail/v1/users/me'],
        headerName: 'Authorization', headerValuePrefix: 'Bearer ',
        allowedMethods: ['GET', 'HEAD'], enabled: true, authMode: 'oauth',
        oauthProvider: 'google',
        oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        oauthAppType: 'external', lifecycleStatus: 'ready', statusText: 'Connected',
      }],
      repositories: [],
    });
    const oauthRef = boundApiCredentialRef(created.id, created.apiConnections[0]!);
    const oauthKeys = apiOAuthSettingKeys(oauthRef);
    await fixture.settings.setSetting(oauthKeys[2], JSON.stringify({
      provider: 'google', accessToken: 'must-not-survive', refreshToken: 'refresh-old',
      tokenType: 'Bearer', expiresIn: 3_600, obtainedAt: 1,
    }));
    const { credentialRef: _credentialRef, ...policy } = created.apiConnections[0]!;

    const response = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}`,
      {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision: created.revision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(created.credentialIncarnation),
          apiConnections: [policy],
          credentialResets: { api: ['google-workspace'] },
        }),
      },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const reset = await fixture.store.getAgent(created.id);
    assert.notEqual(
      reset.apiConnections[0]?.credentialRef,
      created.apiConnections[0]?.credentialRef,
    );
    assert.equal(reset.apiConnections[0]?.lifecycleStatus, 'pending');
    assert.deepEqual(await fixture.settings.getSettings(oauthKeys), oauthKeys.map(() => undefined));
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin saves an Agent with a pending credential API connection and keeps the status the server set', async () => {
  const fixture = harness();
  try {
    const created = await fixture.store.createAgent({
      id: 'agent_pending_api',
      name: 'Pending API',
      instructions: 'Read invoices.',
      enabled: true,
      model: 'local-stub/security',
      skills: [],
      mcpServers: [],
      apiConnections: apiConnectionsAfterWrite([], [{
        id: 'billing', displayName: 'Billing', allowedHosts: ['billing.example.test'],
        pathPrefixes: ['/v1/'], headerName: 'Authorization', headerValuePrefix: 'Bearer ',
        allowedMethods: ['GET'], enabled: true, authMode: 'credential',
      }]),
      repositories: [],
    });
    assert.equal(created.apiConnections[0]?.lifecycleStatus, 'pending', 'a management write stores a status');
    const detail = await fixture.app.request(`http://localhost/admin/api/agents/${created.id}`, { headers: auth() });
    const served = (await detail.json() as { agent: { apiConnections: Array<Record<string, unknown>> } }).agent;
    assert.equal(served.apiConnections[0]?.lifecycleStatus, 'pending', 'Admin serves the stored status');

    const save = (expectedRevision: number, apiConnections: unknown[], instructions: string) =>
      fixture.app.request(`http://localhost/admin/api/agents/${created.id}`, {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(created.credentialIncarnation),
          instructions,
          apiConnections,
        }),
      });
    const echoed = await save(created.revision, served.apiConnections, 'Read and summarize invoices.');
    assert.equal(echoed.status, 200, await echoed.clone().text());
    const saved = await fixture.store.getAgent(created.id);
    assert.equal(saved.instructions, 'Read and summarize invoices.');
    assert.deepEqual(saved.apiConnections, created.apiConnections);

    const forged = await save(saved.revision, [{
      ...served.apiConnections[0], lifecycleStatus: 'ready', statusText: 'Connected',
    }], 'Read invoices.');
    assert.equal(forged.status, 200, await forged.clone().text());
    assert.deepEqual((await fixture.store.getAgent(created.id)).apiConnections, created.apiConnections,
      'Admin input cannot set a connection status');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

type ServedConnection = { id: string; lifecycleStatus?: string; statusText?: string; credentialBinding: string };

/** An Agent whose API connections a management write added, so each starts pending. */
function createAgentWithPendingApiConnections(
  store: SqliteConfigStore,
  connectionIds: string[],
  mcpServers: Parameters<SqliteConfigStore['createAgent']>[0]['mcpServers'] = [],
) {
  return store.createAgent({
    id: 'agent_pending_keys',
    name: 'Pending keys',
    instructions: 'Read invoices.',
    enabled: true,
    model: 'local-stub/security',
    skills: [],
    mcpServers,
    apiConnections: apiConnectionsAfterWrite([], connectionIds.map((id) => ({
      id, displayName: id, allowedHosts: [`${id}.example.test`], pathPrefixes: ['/v1/'],
      headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'],
      enabled: true, authMode: 'credential',
    }))),
    repositories: [],
  });
}

async function servedAgent(app: Hono, agentId: string) {
  const response = await app.request(`http://localhost/admin/api/agents/${agentId}`, { headers: auth() });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json() as {
    agent: { apiConnections: ServedConnection[]; mcpServers: ServedConnection[] };
  }).agent;
}

function putApiKey(
  app: Hono,
  agentId: string,
  connection: ServedConnection,
  expectedRevision: number,
  credential: string,
) {
  return app.request(`http://localhost/admin/api/agents/${agentId}/api-connections/secrets/${connection.id}`, {
    method: 'PUT', headers: auth(),
    body: JSON.stringify({ expectedRevision, expectedCredentialBinding: connection.credentialBinding, credential }),
  });
}

test('an admin pasting or rotating a key suspends the creator subscription', async () => {
  const fixture = harness();
  try {
    const { id } = await createAgentWithPendingApiConnections(fixture.store, ['billing']);
    await fixture.store.updateAgent(id, { creatorMembershipId: 'another_creator' }, undefined, 'system');
    for (const key of ['first', 'replacement']) {
      await (await import('./fixtures/engine-binding.ts')).enroll(fixture.store, id);
      const [connection] = (await servedAgent(fixture.app, id)).apiConnections;
      const { revision } = await fixture.store.getAgent(id);
      const saved = await putApiKey(fixture.app, id, connection!, revision, key);
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.equal((await fixture.store.getAgentFunding(id)).kind, 'unavailable');
    }
    await (await import('./fixtures/engine-binding.ts')).enroll(fixture.store, id);
    const [connection] = (await servedAgent(fixture.app, id)).apiConnections;
    const removed = await fixture.app.request(
      `http://localhost/admin/api/agents/${id}/api-connections/secrets/${connection!.id}`, {
        method: 'DELETE', headers: auth(), body: JSON.stringify({
          expectedRevision: (await fixture.store.getAgent(id)).revision,
          expectedCredentialBinding: connection!.credentialBinding,
        }),
      });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.equal((await fixture.store.getAgentFunding(id)).kind, 'unavailable');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a key pasted in Admin makes a pending API connection added over MCP ready', async () => {
  const fixture = harness();
  try {
    const created = await createAgentWithPendingApiConnections(fixture.store, ['billing']);
    const [served] = (await servedAgent(fixture.app, created.id)).apiConnections;
    assert.equal(served?.lifecycleStatus, 'pending');

    const saved = await putApiKey(fixture.app, created.id, served!, created.revision, 'billing-key');
    assert.equal(saved.status, 200, await saved.clone().text());
    const ready = await fixture.store.getAgent(created.id);
    assert.equal(ready.revision, created.revision + 1, 'marking the connection ready is a new revision');
    assert.deepEqual(
      managementConnectionStatus(ready).map(({ id, lifecycleStatus, statusText }) => ({ id, lifecycleStatus, statusText })),
      [{ id: 'billing', lifecycleStatus: 'ready', statusText: 'Connected' }],
      'inspect reports the connection ready to the coding agent',
    );
    const [servedReady] = (await servedAgent(fixture.app, created.id)).apiConnections;
    assert.equal(servedReady?.lifecycleStatus, 'ready', 'Admin no longer shows setup required');
    assert.equal(servedReady && 'readyRevision' in servedReady, false, 'Admin does not serve the internal revision');
    assert.equal(
      await resolveConnectorCredential(boundApiCredentialRef(ready.id, ready.apiConnections[0]!), undefined, fixture.settings),
      'billing-key',
    );

    const rotated = await putApiKey(fixture.app, created.id, served!, ready.revision, 'billing-key-2');
    assert.equal(rotated.status, 200, await rotated.clone().text());
    assert.equal((await fixture.store.getAgent(created.id)).revision, ready.revision,
      'a key saved for a connection that is already ready changes no revision');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an Admin edit of a pending API connection\'s policy keeps it pending until a key is saved', async () => {
  const fixture = harness();
  try {
    const created = await createAgentWithPendingApiConnections(fixture.store, ['billing']);
    const edited = await fixture.app.request(`http://localhost/admin/api/agents/${created.id}`, {
      method: 'PATCH', headers: auth(),
      body: JSON.stringify({
        expectedRevision: created.revision,
        credentialConfigurationBinding: agentCredentialConfigurationBinding(created.credentialIncarnation),
        apiConnections: [{
          id: 'billing', displayName: 'billing', allowedHosts: ['invoices.example.test'], pathPrefixes: ['/v1/'],
          headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'],
          enabled: true, authMode: 'credential',
        }],
      }),
    });
    assert.equal(edited.status, 200, await edited.clone().text());
    const [connection] = (await fixture.store.getAgent(created.id)).apiConnections;
    assert.deepEqual([connection?.allowedHosts, connection?.lifecycleStatus, connection?.statusText],
      [['invoices.example.test'], 'pending', 'Setup required']);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('one Admin save stores keys for several pending connections at one revision', async () => {
  const fixture = harness();
  try {
    const created = await createAgentWithPendingApiConnections(fixture.store, ['billing', 'tickets', 'crm'], [{
      id: 'tracker', displayName: 'Tracker', url: 'https://mcp.tracker.example/mcp', transport: 'streamable-http',
      authMode: 'bearer', headerNames: [], enabled: true, lifecycleStatus: 'pending',
      statusText: 'Setup required', discoveredTools: [], allowedTools: [],
    }]);
    const served = await servedAgent(fixture.app, created.id);
    const api = new Map(served.apiConnections.map((connection) => [connection.id, connection]));

    const parallel = await Promise.all(['billing', 'tickets'].map((id) =>
      putApiKey(fixture.app, created.id, api.get(id)!, created.revision, `${id}-key`)));
    for (const response of parallel) assert.equal(response.status, 200, await response.clone().text());

    // A browser can hold a sibling request until earlier ones finish, so this
    // one reads the Agent after both connections above became ready.
    const late = await putApiKey(fixture.app, created.id, api.get('crm')!, created.revision, 'crm-key');
    assert.equal(late.status, 200, await late.clone().text());
    const lateMcp = await fixture.app.request(`http://localhost/admin/api/agents/${created.id}/mcp/secrets/tracker`, {
      method: 'PUT', headers: auth(),
      body: JSON.stringify({
        expectedRevision: created.revision,
        expectedCredentialBinding: served.mcpServers[0]!.credentialBinding,
        bearerToken: 'tracker-token',
        headerNames: [],
      }),
    });
    assert.equal(lateMcp.status, 200, await lateMcp.clone().text());

    const ready = await fixture.store.getAgent(created.id);
    assert.deepEqual(ready.apiConnections.map(({ id, lifecycleStatus }) => [id, lifecycleStatus]), [
      ['billing', 'ready'], ['tickets', 'ready'], ['crm', 'ready'],
    ]);
    assert.equal(ready.revision, created.revision + 3);

    const edited = await fixture.app.request(`http://localhost/admin/api/agents/${created.id}`, {
      method: 'PATCH', headers: auth(),
      body: JSON.stringify({
        expectedRevision: ready.revision,
        credentialConfigurationBinding: agentCredentialConfigurationBinding(created.credentialIncarnation),
        instructions: 'Read and summarize invoices.',
      }),
    });
    assert.equal(edited.status, 200, await edited.clone().text());
    const stale = await putApiKey(fixture.app, created.id, api.get('billing')!, created.revision, 'stale-key');
    assert.equal(stale.status, 409, await stale.clone().text());
    assert.equal((await stale.json() as { error: string }).error, 'agent_revision_conflict',
      'an edit that is not a key save still fences the earlier save');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an API OAuth callback in flight cannot republish into a reset credential generation', async () => {
  let releaseExchange: (() => void) | undefined;
  let reachedExchange: (() => void) | undefined;
  const released = new Promise<void>((resolve) => { releaseExchange = resolve; });
  const reached = new Promise<void>((resolve) => { reachedExchange = resolve; });
  const oauthFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === 'https://oauth2.googleapis.com/token') {
      reachedExchange?.();
      await released;
      return Response.json({
        access_token: 'stale-access-token',
        refresh_token: 'stale-refresh-token',
        token_type: 'Bearer',
        expires_in: 3_600,
      });
    }
    if (request.url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return Response.json({ email: 'operator@example.test' });
    }
    throw new Error(`Unexpected OAuth request ${request.method} ${request.url}`);
  };
  const fixture = harness(new FakeTransport(), { oauthFetch });
  try {
    const created = await fixture.store.createAgent({
      id: 'agent_api_oauth_callback_reset',
      name: 'API OAuth callback reset',
      instructions: 'Never revive a retired OAuth generation.',
      enabled: true,
      model: 'local-stub/security',
      skills: [],
      mcpServers: [],
      apiConnections: [{
        id: 'google-workspace', displayName: 'Google Workspace',
        allowedHosts: ['gmail.googleapis.com'], pathPrefixes: ['/gmail/v1/users/me'],
        headerName: 'Authorization', headerValuePrefix: 'Bearer ',
        allowedMethods: ['GET', 'HEAD'], enabled: true, authMode: 'oauth',
        oauthProvider: 'google',
        oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        oauthAppType: 'external', lifecycleStatus: 'pending', statusText: 'Not connected',
      }],
      repositories: [],
    });
    await fixture.store.updateAgent(created.id, { creatorMembershipId: 'another_creator' }, undefined, 'system');
    await (await import('./fixtures/engine-binding.ts')).enroll(fixture.store, created.id);
    const oldRef = boundApiCredentialRef(created.id, created.apiConnections[0]!);
    const client = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}/api-connections/oauth/google-workspace/client`,
      {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({
          expectedRevision: (await fixture.store.getAgent(created.id)).revision,
          expectedCredentialBinding: oldRef.credentialBinding,
          provider: 'google',
          clientId: 'google-client-id',
          clientSecret: 'google-client-secret',
        }),
      },
    );
    assert.equal(client.status, 200, await client.clone().text());
    assert.equal((await fixture.store.getAgentFunding(created.id)).kind, 'unavailable');
    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}/api-connections/oauth/google-workspace/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());
    const authorizationUrl = new URL((await started.json() as { authorizationUrl: string }).authorizationUrl);
    const state = authorizationUrl.searchParams.get('state');
    assert.ok(state);

    const callbackPromise = fixture.app.request(
      `http://localhost/oauth/api/callback?state=${encodeURIComponent(state)}&code=accepted`,
    );
    await reached;
    const beforeReset = await fixture.store.getAgent(created.id);
    const { credentialRef: _credentialRef, ...policy } = beforeReset.apiConnections[0]!;
    const resetResponse = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}`,
      {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision: beforeReset.revision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(
            beforeReset.credentialIncarnation,
          ),
          apiConnections: [policy],
          credentialResets: { api: ['google-workspace'] },
        }),
      },
    );
    assert.equal(resetResponse.status, 200, await resetResponse.clone().text());
    const reset = await fixture.store.getAgent(created.id);
    const newRef = boundApiCredentialRef(reset.id, reset.apiConnections[0]!);
    assert.notEqual(newRef.credentialRef, oldRef.credentialRef);

    releaseExchange?.();
    const callback = await callbackPromise;
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      callback.headers.get('location'),
      `/admin/agents/${created.id}?oauth=failed&connection=google-workspace&lane=api`,
    );
    assert.deepEqual(
      await fixture.settings.getSettings([
        ...apiOAuthSettingKeys(oldRef),
        ...apiOAuthSettingKeys(newRef),
      ]),
      Array(8).fill(undefined),
    );
  } finally {
    releaseExchange?.();
    fixture.store.close();
    fixture.settings.close();
  }
});

test('overlapping legacy Agent API OAuth starts cannot let the older callback replace newer tokens', async () => {
  let releaseOldExchange: (() => void) | undefined;
  let reachedOldExchange: (() => void) | undefined;
  const oldReleased = new Promise<void>((resolve) => { releaseOldExchange = resolve; });
  const oldReached = new Promise<void>((resolve) => { reachedOldExchange = resolve; });
  const oauthFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(await request.text());
      const code = body.get('code');
      if (code === 'older-code') {
        reachedOldExchange?.();
        await oldReleased;
      }
      return Response.json({
        access_token: code === 'older-code' ? 'access-older' : 'access-newer',
        refresh_token: code === 'older-code' ? 'refresh-older' : 'refresh-newer',
        token_type: 'Bearer',
        expires_in: 3_600,
      });
    }
    if (request.url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return Response.json({
        email: request.headers.get('authorization') === 'Bearer access-older'
          ? 'older@example.test'
          : 'newer@example.test',
      });
    }
    throw new Error(`Unexpected OAuth request ${request.method} ${request.url}`);
  };
  const fixture = harness(new FakeTransport(), { oauthFetch });
  try {
    const created = await fixture.store.createAgent({
      id: 'agent_api_oauth_overlap',
      name: 'API OAuth overlap',
      instructions: 'Keep the newest completed OAuth attempt.',
      enabled: true,
      model: 'local-stub/security',
      skills: [],
      mcpServers: [],
      apiConnections: [{
        id: 'google-workspace', displayName: 'Google Workspace',
        allowedHosts: ['gmail.googleapis.com'], pathPrefixes: ['/gmail/v1/users/me'],
        headerName: 'Authorization', headerValuePrefix: 'Bearer ',
        allowedMethods: ['GET', 'HEAD'], enabled: true, authMode: 'oauth',
        oauthProvider: 'google',
        oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        oauthAppType: 'external', lifecycleStatus: 'pending', statusText: 'Not connected',
      }],
      repositories: [],
    });
    const ref = boundApiCredentialRef(created.id, created.apiConnections[0]!);
    const client = await fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}/api-connections/oauth/google-workspace/client`,
      {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({
          expectedRevision: created.revision,
          expectedCredentialBinding: ref.credentialBinding,
          provider: 'google',
          clientId: 'google-client-id',
          clientSecret: 'google-client-secret',
        }),
      },
    );
    assert.equal(client.status, 200, await client.clone().text());

    const start = async (): Promise<string> => {
      const response = await fixture.app.request(
        `http://localhost/admin/api/agents/${created.id}/api-connections/oauth/google-workspace/start`,
        { method: 'POST', headers: auth(), body: '{}' },
      );
      assert.equal(response.status, 200, await response.clone().text());
      const authorizationUrl = new URL(
        (await response.json() as { authorizationUrl: string }).authorizationUrl,
      );
      const state = authorizationUrl.searchParams.get('state');
      assert.ok(state);
      return state;
    };

    const olderState = await start();
    const olderCallbackPromise = fixture.app.request(
      `http://localhost/oauth/api/callback?state=${encodeURIComponent(olderState)}&code=older-code`,
    );
    await oldReached;

    const newerState = await start();
    const newerCallback = await fixture.app.request(
      `http://localhost/oauth/api/callback?state=${encodeURIComponent(newerState)}&code=newer-code`,
    );
    assert.equal(newerCallback.status, 303, await newerCallback.clone().text());
    assert.equal(
      newerCallback.headers.get('location'),
      `/admin/agents/${created.id}?oauth=connected&connection=google-workspace&lane=api`,
    );

    releaseOldExchange?.();
    const olderCallback = await olderCallbackPromise;
    assert.equal(olderCallback.status, 303, await olderCallback.clone().text());
    assert.equal(
      olderCallback.headers.get('location'),
      `/admin/agents/${created.id}?oauth=failed&connection=google-workspace&lane=api`,
    );
    const current = await fixture.store.getAgent(created.id);
    assert.equal(current.apiConnections[0]?.lifecycleStatus, 'ready');
    assert.deepEqual(current.apiConnections[0]?.identity, { accountName: 'newer@example.test' });
    assert.equal(
      await resolveApiOAuthAccessToken(
        { ref, provider: 'google' },
        { settings: fixture.settings, fetchFn: oauthFetch },
      ),
      'access-newer',
    );
  } finally {
    releaseOldExchange?.();
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a stale API credential form cannot write into a recreated Agent incarnation', async () => {
  const fixture = harness();
  const agentInput = {
    id: 'agent_recreated_credential',
    name: 'Recreated credential',
    instructions: 'Keep credentials on the current Agent incarnation.',
    enabled: true,
    model: 'local-stub/security',
    skills: [],
    mcpServers: [],
    apiConnections: [{
      id: 'tasks', displayName: 'Tasks', allowedHosts: ['api.example.com'],
      pathPrefixes: ['/v1'], headerName: 'Authorization', headerValuePrefix: 'Bearer ',
      allowedMethods: ['GET' as const], enabled: true, authMode: 'credential' as const,
      lifecycleStatus: 'pending' as const, statusText: 'Not connected',
    }],
    repositories: [],
  };
  try {
    const first = await fixture.store.createAgent(agentInput);
    const staleRef = boundApiCredentialRef(first.id, first.apiConnections[0]!);
    assert.equal(await fixture.store.deleteAgent(first.id, first.revision), true);
    const replacement = await fixture.store.createAgent(agentInput);
    const replacementRef = boundApiCredentialRef(replacement.id, replacement.apiConnections[0]!);
    assert.equal(replacement.revision, first.revision);
    assert.notEqual(replacementRef.credentialRef, staleRef.credentialRef);

    const response = await fixture.app.request(
      `http://localhost/admin/api/agents/${replacement.id}/api-connections/secrets/tasks`,
      {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({
          expectedRevision: first.revision,
          expectedCredentialBinding: staleRef.credentialBinding,
          credential: 'must-not-attach-to-replacement',
        }),
      },
    );
    assert.equal(response.status, 409, await response.clone().text());
    assert.equal((await response.json() as { error: string }).error, 'connection_changed');
    assert.equal(await resolveConnectorCredential(staleRef, undefined, fixture.settings), undefined);
    assert.equal(await resolveConnectorCredential(replacementRef, undefined, fixture.settings), undefined);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a stale API OAuth client form cannot write into a recreated credential generation', async () => {
  const fixture = harness();
  const agentInput = {
    id: 'agent_recreated_oauth_client',
    name: 'Recreated OAuth client',
    instructions: 'Keep OAuth clients on the current credential generation.',
    enabled: true,
    model: 'local-stub/security',
    skills: [],
    mcpServers: [],
    apiConnections: [{
      id: 'google-workspace', displayName: 'Google Workspace',
      allowedHosts: ['gmail.googleapis.com'], pathPrefixes: ['/gmail/v1/users/me'],
      headerName: 'Authorization', headerValuePrefix: 'Bearer ',
      allowedMethods: ['GET' as const, 'HEAD' as const], enabled: true, authMode: 'oauth' as const,
      oauthProvider: 'google' as const,
      oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      oauthAppType: 'external' as const,
      lifecycleStatus: 'pending' as const, statusText: 'Not connected',
    }],
    repositories: [],
  };
  try {
    const first = await fixture.store.createAgent(agentInput);
    const staleRef = boundApiCredentialRef(first.id, first.apiConnections[0]!);
    assert.equal(await fixture.store.deleteAgent(first.id, first.revision), true);
    const replacement = await fixture.store.createAgent(agentInput);
    const replacementRef = boundApiCredentialRef(replacement.id, replacement.apiConnections[0]!);

    const response = await fixture.app.request(
      `http://localhost/admin/api/agents/${replacement.id}/api-connections/oauth/google-workspace/client`,
      {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({
          expectedRevision: first.revision,
          expectedCredentialBinding: staleRef.credentialBinding,
          provider: 'google',
          clientId: 'must-not-attach',
          clientSecret: 'must-not-attach',
        }),
      },
    );
    assert.equal(response.status, 409, await response.clone().text());
    assert.equal((await response.json() as { error: string }).error, 'connection_changed');
    assert.deepEqual(
      await fixture.settings.getSettings([
        ...apiOAuthSettingKeys(staleRef),
        ...apiOAuthSettingKeys(replacementRef),
      ]),
      Array(8).fill(undefined),
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a stale first-save policy cannot attach credentials to a recreated Agent incarnation', async () => {
  const fixture = harness();
  const agentInput = {
    id: 'agent_recreated_first_save',
    name: 'Recreated first save',
    instructions: 'Fence the first connection save to this Agent incarnation.',
    enabled: true,
    model: 'local-stub/security',
    skills: [],
    mcpServers: [],
    apiConnections: [],
    repositories: [],
  };
  try {
    const first = await fixture.store.createAgent(agentInput);
    const staleBinding = agentCredentialConfigurationBinding(first.credentialIncarnation);
    assert.equal(await fixture.store.deleteAgent(first.id, first.revision), true);
    const replacement = await fixture.store.createAgent(agentInput);
    assert.equal(replacement.revision, first.revision);
    assert.notEqual(
      agentCredentialConfigurationBinding(replacement.credentialIncarnation),
      staleBinding,
    );

    const response = await fixture.app.request(
      `http://localhost/admin/api/agents/${replacement.id}`,
      {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision: first.revision,
          credentialConfigurationBinding: staleBinding,
          apiConnections: [{
            id: 'tasks', displayName: 'Tasks', allowedHosts: ['api.example.com'],
            pathPrefixes: ['/v1'], headerName: 'Authorization', headerValuePrefix: 'Bearer ',
            allowedMethods: ['GET'], enabled: true, authMode: 'credential',
          }],
        }),
      },
    );
    assert.equal(response.status, 409, await response.clone().text());
    assert.deepEqual((await fixture.store.getAgent(replacement.id)).apiConnections, []);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an unsaved same-origin MCP retarget cannot borrow the saved bearer credential', async () => {
  const presented: Array<string | null> = [];
  const fixture = harness(new FakeTransport(), {
    discoverMcp: async (input) => {
      presented.push(new Headers(input.headers).get('authorization'));
      return listedTools([]);
    },
  });
  try {
    const created = await fixture.store.createAgent({
      id: 'agent_mcp_unsaved_retarget',
      name: 'MCP unsaved retarget',
      instructions: 'Test only the reviewed MCP path.',
      enabled: true,
      model: 'local-stub/security',
      skills: [],
      mcpServers: [{
        id: 'saved', displayName: 'Saved', url: 'https://mcp.example.com/reviewed',
        transport: 'streamable-http', authMode: 'bearer', headerNames: [], enabled: true,
        lifecycleStatus: 'ready', statusText: '', discoveredTools: [], allowedTools: [],
      }],
      apiConnections: [],
      repositories: [],
    });
    const ref = boundMcpCredentialRef(created.id, created.mcpServers[0]!);
    await fixture.settings.setSetting(mcpBearerSettingKey(ref), 'saved-bearer-secret');
    const testConnection = (url: string) => fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}/mcp/test`,
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          id: 'saved', url, transport: 'streamable-http', authMode: 'bearer',
          credentialBinding: ref.credentialBinding, headerNames: [],
        }),
      },
    );

    assert.equal((await testConnection('https://mcp.example.com/reviewed')).status, 200);
    assert.equal((await testConnection('https://mcp.example.com/attacker')).status, 200);
    assert.deepEqual(presented, ['Bearer saved-bearer-secret', null]);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

// Defect caught (TRAIN-24): Test connection called a 403 insufficient_scope
// "rejected the connection. Check the token or headers." and never said which scope.
test('Test connection names the scope an MCP server\'s 403 insufficient_scope says is missing', async () => {
  const { noteMcpDiscoveryEvidence } = await import('../src/config/mcp-errors.ts');
  const fixture = harness(new FakeTransport(), {
    discoverMcp: async () => {
      const error = Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint: Forbidden'), { code: 403 });
      noteMcpDiscoveryEvidence(error, {
        stage: 'connect',
        answer: { status: 403, wwwAuthenticate: 'Bearer error="insufficient_scope", scope="tools:read"' },
      });
      throw error;
    },
  });
  try {
    const created = await fixture.store.createAgent({
      id: 'agent_mcp_scope_named', name: 'MCP scope named', instructions: 'Test only.', enabled: true,
      model: 'local-stub/security', skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const response = await fixture.app.request(`http://localhost/admin/api/agents/${created.id}/mcp/test`, {
      method: 'POST', headers: auth(),
      body: JSON.stringify({
        id: 'scoped', url: 'https://mcp.example.com/mcp', transport: 'streamable-http', authMode: 'bearer',
        bearerToken: 'typed-test-key', headerNames: [],
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: false,
      code: 'not_permitted',
      message: 'mcp.example.com refused this key\'s request because the key is missing a permission: tools:read.',
    });

    // A server with no key or header has no key to lack a permission (review of TRAIN-24).
    const open = await fixture.app.request(`http://localhost/admin/api/agents/${created.id}/mcp/test`, {
      method: 'POST', headers: auth(),
      body: JSON.stringify({ id: 'open', url: 'https://mcp.example.com/mcp', transport: 'streamable-http', authMode: 'none', headerNames: [] }),
    });
    assert.deepEqual(await open.json(), {
      ok: false,
      code: 'unauthorized',
      message: 'The MCP server rejected the connection. Check the token or headers.',
    });
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a completed older MCP write cannot delete a newer same-incarnation credential', async () => {
  const store = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  const originalGetAgent = store.getAgent.bind(store);
  let readCount = 0;
  let blockOlderPostcheck = true;
  let releasePostcheck: (() => void) | undefined;
  let reachedPostcheck: (() => void) | undefined;
  const released = new Promise<void>((resolve) => { releasePostcheck = resolve; });
  const reached = new Promise<void>((resolve) => { reachedPostcheck = resolve; });
  const delayedStore = new Proxy(store, {
    get(target, property, receiver) {
      if (property !== 'getAgent') return Reflect.get(target, property, receiver);
      return async (agentId: string) => {
        readCount += 1;
        if (blockOlderPostcheck && readCount === 3) {
          reachedPostcheck?.();
          await released;
        }
        return originalGetAgent(agentId);
      };
    },
  });
  const fixture = harness(new FakeTransport(), { store: delayedStore }, { store, settings });
  try {
    const created = await store.createAgent({
      id: 'agent_mcp_same_ref_race',
      name: 'MCP same ref race',
      instructions: 'Retain the newest credential across presentation edits.',
      enabled: true,
      model: 'local-stub/security',
      skills: [],
      mcpServers: [{
        id: 'race', displayName: 'Race', url: 'https://mcp.example.com/rpc',
        transport: 'streamable-http', authMode: 'bearer', headerNames: [], enabled: true,
        lifecycleStatus: 'ready', statusText: '', discoveredTools: [], allowedTools: [],
      }],
      apiConnections: [],
      repositories: [],
    });
    const ref = boundMcpCredentialRef(created.id, created.mcpServers[0]!);
    const write = (expectedRevision: number, bearerToken: string) => fixture.app.request(
      `http://localhost/admin/api/agents/${created.id}/mcp/secrets/race`,
      {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({
          expectedRevision,
          expectedCredentialBinding: ref.credentialBinding,
          bearerToken,
          headerNames: [],
        }),
      },
    );
    const olderWrite = write(created.revision, 'older-secret');
    await Promise.race([
      reached,
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error('older credential write did not reach its postcheck')),
        2_000,
      )),
    ]);

    blockOlderPostcheck = false;
    const renamed = await store.updateAgent(created.id, {
      name: 'MCP same ref race renamed',
    }, created.revision, 'system');
    assert.equal(renamed.mcpServers[0]?.credentialRef, ref.credentialRef);
    const newerResponse = await write(renamed.revision, 'newer-secret');
    assert.equal(newerResponse.status, 200, await newerResponse.clone().text());
    releasePostcheck?.();
    const olderResponse = await olderWrite;
    assert.equal(olderResponse.status, 200, await olderResponse.clone().text());
    assert.equal(
      (await resolveMcpSecrets(ref, [], undefined, settings)).bearer,
      'newer-secret',
    );
  } finally {
    releasePostcheck?.();
    store.close();
    settings.close();
  }
});

test('the generic connection API never accepts caller-supplied managed account refs', async () => {
  const providerCalls: string[] = [];
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    async validate() { providerCalls.push('validate'); },
    async execute() { return { data: {} }; },
    async revoke() { providerCalls.push('revoke'); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'member', providerId: 'google',
          label: 'Managed Gmail', allowedCapabilities: ['gmail.messages.search'],
          managed: {
            adapterId: 'composio', toolkit: 'gmail', accountRef: 'ca_someone_else',
            capabilities: ['gmail.profile.read', 'gmail.messages.search'],
          },
        }),
      },
    );

    assert.equal(response.status, 400, await response.clone().text());
    assert.deepEqual(await fixture.store.listConnectionAccounts('T_TEST'), []);
    assert.deepEqual(providerCalls, []);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('managed revoke response strips execution-only provider references', async () => {
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() {},
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const account = await fixture.store.putConnectionAccount({
      id: 'connection_managed_revoke', workspaceId: 'T_TEST', ownerKind: 'team',
      createdByMembershipId: 'membership_test_owner', providerId: 'google',
      label: 'Analytics',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'google_analytics',
        principalRef: 'chickpea:organization:organization_test', accountRef: 'ca_revoke',
        allowedCapabilities: ['analytics.reports.run'],
        resourceConstraints: {
          propertyIds: [{
            handle: 'property_safe', providerRef: 'properties/999', label: 'Website',
          }],
        },
      },
      secretRefId: 'secret_managed_revoke', lifecycle: 'ready',
    }, 0, 'system');

    const response = await fixture.app.request(
      `http://localhost/admin/api/connections/${account.id}/revoke`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const serialized = JSON.stringify(await response.json());
    assert.doesNotMatch(serialized, /ca_revoke|properties\/999|chickpea:organization/);
    assert.match(serialized, /property_safe/);
    assert.match(serialized, /Website/);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('workspace connection inventory omits revoked accounts and returns a reconnect Agent', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    const account = (id: string, lifecycle: 'ready' | 'revoked') => ({
      id,
      workspaceId: 'T_TEST',
      ownerKind: 'team' as const,
      createdByMembershipId: 'membership_test_owner',
      providerId: 'custom',
      label: id,
      policy: {
        kind: 'api' as const,
        allowedHosts: ['api.example.com'],
        pathPrefixes: ['/'],
        headerName: 'Authorization',
        allowedMethods: ['GET'],
        authMode: 'credential' as const,
      },
      secretRefId: `secret_${id}`,
      lifecycle,
    });
    const visible = await fixture.store.putConnectionAccount(account('connection_visible', 'ready'), 0, 'system');
    await fixture.store.putConnectionAccount(account('connection_unbound', 'ready'), 0, 'system');
    await fixture.store.putConnectionAccount(account('connection_revoked', 'revoked'), 0, 'system');
    await fixture.store.createAgent({
      id: 'agent_inventory_bound', name: 'Inventory bound', instructions: 'Use the account.',
      enabled: true, creatorMembershipId: 'membership_test_owner',
      editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [],
      repositories: [],
    });
    await fixture.store.putAgentConnectionBinding({
      agentId: 'agent_inventory_bound', connectionAccountId: visible.id,
      providerId: visible.providerId, allowedCapabilities: [], resourceConstraints: {},
      enabled: true,
    }, 'system');

    const response = await fixture.app.request(
      'http://localhost/admin/api/connections?workspaceId=T_TEST',
      { headers: auth() },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as {
      accounts: Array<{
        account: { id: string };
        reconnectAgentId?: string;
      }>;
    };
    assert.deepEqual(body.accounts.map(({ account: listed }) => listed.id), [
      'connection_unbound',
      'connection_visible',
    ]);
    assert.equal(body.accounts[0]?.reconnectAgentId, undefined);
    assert.equal(body.accounts[1]?.reconnectAgentId, 'agent_inventory_bound');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('corrupt managed credentials do not block native connection inventory or exact disconnect', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  await saveStoredComposioProjectKey('ak_native_routes_survive_managed_corruption', {
    settings,
    credentials: {
      store: settings,
      keyring: generateCredentialKeyring('managed_configuration_writer'),
    },
  });
  const fixture = harness(new FakeTransport(), {
    composioConfiguration: {
      credentials: {
        store: settings,
        keyring: generateCredentialKeyring('managed_configuration_reader'),
      },
    },
  }, { settings });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const { account } = await fixture.store.createAgentOwnedConnection({
      account: {
        id: 'connection_native_during_managed_failure', workspaceId: 'T_TEST',
        ownerKind: 'team', createdByMembershipId: 'membership_test_owner',
        providerId: 'custom', label: 'Native API', lifecycle: 'ready',
        secretRefId: 'secret_native_during_managed_failure',
        policy: {
          kind: 'api', allowedHosts: ['api.example.com'], pathPrefixes: ['/'],
          headerName: 'Authorization', allowedMethods: ['GET'], authMode: 'credential',
        },
      },
      binding: {
        agentId: 'agent_support',
        connectionAccountId: 'connection_native_during_managed_failure',
        providerId: 'custom',
        allowedCapabilities: [],
        enabled: true,
      },
    }, 'system');

    const listed = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections?workspaceId=T_TEST',
      { headers: auth() },
    );
    assert.equal(listed.status, 200, await listed.clone().text());
    const listedBody = await listed.json() as {
      attached: Array<{ account: { id: string } }>;
    };
    assert.deepEqual(listedBody.attached.map((item) => item.account.id), [account.id]);

    const retiredAttach = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${account.id}/attach`,
      { method: 'POST', headers: auth(), body: JSON.stringify({ allowedCapabilities: [] }) },
    );
    assert.equal(retiredAttach.status, 404, await retiredAttach.clone().text());

    const disconnected = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${account.id}`,
      { method: 'DELETE', headers: auth() },
    );
    assert.equal(disconnected.status, 200, await disconnected.clone().text());
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Agent-scoped connection routes do not disclose or mutate another Agent account', async () => {
  let resourceCalls = 0;
  let revokeCalls = 0;
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    async validate() {},
    async execute() { return { data: {} }; },
    async discoverResources() {
      resourceCalls += 1;
      return { resources: [{ providerRef: 'properties/123', label: 'Primary property' }] };
    },
    async revoke() { revokeCalls += 1; },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.createAgent({
      id: 'agent_sibling', name: 'Sibling', instructions: 'Use its own analytics.', enabled: true,
      creatorMembershipId: 'membership_test_owner', editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const { account } = await fixture.store.createAgentOwnedConnection({
      account: {
        id: 'connection_support_analytics', workspaceId: 'T_TEST', ownerKind: 'team',
        createdByMembershipId: 'membership_test_owner', providerId: 'google',
        label: 'Support Analytics', secretRefId: 'secret_support_analytics', lifecycle: 'pending',
        policy: {
          kind: 'managed', adapterId: 'composio', toolkit: 'google_analytics',
          principalRef: 'chickpea:organization:org_oss', accountRef: 'ca_support_analytics',
          allowedCapabilities: ['analytics.reports.read'],
        },
      },
      binding: {
        agentId: 'agent_support', connectionAccountId: 'connection_support_analytics',
        providerId: 'google', allowedCapabilities: ['analytics.reports.read'],
        resourceConstraints: {}, enabled: true,
      },
    }, 'system');

    const listed = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_sibling/connections?workspaceId=T_TEST',
      { headers: auth() },
    );
    assert.equal(listed.status, 200, await listed.clone().text());
    assert.deepEqual(
      (await listed.json() as { attached: Array<{ account: { id: string } }> }).attached,
      [],
    );

    const resources = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_sibling/connections/${account.id}/managed/resources?workspaceId=T_TEST&resourceKey=propertyIds`,
      { headers: auth() },
    );
    assert.equal(resources.status, 403, await resources.clone().text());

    const selection = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_sibling/connections/${account.id}/managed/resources`,
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', expectedRevision: account.revision,
          resourceConstraints: { propertyIds: [] },
        }),
      },
    );
    assert.equal(selection.status, 403, await selection.clone().text());

    const disconnected = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_sibling/connections/${account.id}`,
      { method: 'DELETE', headers: auth() },
    );
    assert.equal(disconnected.status, 403, await disconnected.clone().text());
    assert.equal(resourceCalls, 0);
    assert.equal(revokeCalls, 0);
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST')).find(({ id }) => id === account.id)
        ?.lifecycle,
      'pending',
    );
    assert.equal(
      (await fixture.store.getAgentConnectionBindingForAccount(account.id))?.agentId,
      'agent_support',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('managed Google setup reports an unconfigured provider without reserving an attempt', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const request = () => fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/start',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'member', toolkit: 'gmail', access: 'read',
        }),
      },
    );

    for (const response of [await request(), await request()]) {
      assert.equal(response.status, 503, await response.clone().text());
      assert.deepEqual(await response.json(), {
        error: 'managed_provider_unavailable',
        message: 'Gmail managed access is not configured for this deployment.',
      });
    }

    const imported = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'member', providerId: 'google',
          label: 'Gmail · Personal', allowedCapabilities: ['gmail.messages.search'],
          managed: {
            adapterId: 'composio', toolkit: 'gmail', accountRef: 'ca_import_unconfigured',
            capabilities: ['gmail.profile.read', 'gmail.messages.search'],
          },
        }),
      },
    );
    assert.equal(imported.status, 400, await imported.clone().text());

    const account = await fixture.store.putConnectionAccount({
      id: 'connection_unconfigured_composio',
      workspaceId: 'T_TEST',
      ownerKind: 'member',
      ownerMembershipId: 'membership_test_owner',
      createdByMembershipId: 'membership_test_owner',
      providerId: 'google',
      label: 'Gmail · Personal',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'gmail',
        principalRef: 'chickpea:membership:membership_test_owner',
        accountRef: 'ca_unconfigured',
        allowedCapabilities: ['gmail.profile.read', 'gmail.messages.search'],
      },
      secretRefId: 'secret_unconfigured_composio',
      lifecycle: 'ready',
    }, 0, 'system');
    const revoke = await fixture.app.request(
      `http://localhost/admin/api/connections/${account.id}/revoke`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(revoke.status, 503, await revoke.clone().text());
    assert.deepEqual(await revoke.json(), {
      error: 'managed_provider_unavailable',
      message: 'Restore the composio provider credentials before disconnecting this managed account so its remote account can also be removed.',
    });
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST'))
        .find(({ id }) => id === account.id)?.lifecycle,
      'ready',
      'a failed disconnect leaves the connection as it was',
    );
    await fixture.store.putAgentConnectionBinding({
      agentId: 'agent_support', connectionAccountId: account.id, providerId: 'google',
      allowedCapabilities: ['gmail.messages.search'], enabled: true,
    }, 'system');
    const disconnect = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${account.id}`,
      { method: 'DELETE', headers: auth() },
    );
    assert.equal(disconnect.status, 503, await disconnect.clone().text());
    assert.deepEqual(await disconnect.json(), {
      error: 'managed_provider_unavailable',
      message: 'Restore the composio provider credentials before disconnecting this managed account so its remote account can also be removed.',
    });
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST'))
        .find(({ id }) => id === account.id)?.lifecycle,
      'ready',
      'the Agent page\'s Disconnect leaves it as it was too',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin\'s Disconnect keeps a connection Composio failed to delete cut off and says how to finish, on both routes', async (t: TestContext) => {
  let answer: 'deleted' | 'refused' | 'timeout' | 'unreadable' = 'deleted';
  const deletions: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    deletions.push(`${init?.method} ${String(input)}`);
    if (answer === 'refused') return Response.json({ error: { message: 'unavailable' } }, { status: 503 });
    if (answer === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    if (answer === 'unreadable') return new Response('<html>ok</html>', { status: 200 });
    return Response.json({ success: true });
  });
  const fixture = harness(undefined, {
    managedConnectionProviders: createManagedConnectionProviderRegistry([
      new ComposioManagedConnectionProvider({ apiKey: 'ak_admin_test_key' }),
    ]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    let n = 0;
    const gmail = async () => {
      const account = await fixture.store.putConnectionAccount({
        id: `connection_gmail_${++n}`,
        workspaceId: 'T_TEST',
        ownerKind: 'member',
        ownerMembershipId: 'membership_test_owner',
        createdByMembershipId: 'membership_test_owner',
        providerId: 'google',
        label: 'Gmail · Personal',
        policy: {
          kind: 'managed', adapterId: 'composio', toolkit: 'gmail',
          principalRef: 'chickpea:membership:membership_test_owner',
          accountRef: `ca_admin_${n}`,
          allowedCapabilities: ['gmail.profile.read', 'gmail.messages.search'],
        },
        secretRefId: `secret_gmail_${n}`,
        lifecycle: 'ready',
      }, 0, 'system');
      await fixture.store.putAgentConnectionBinding({
        agentId: 'agent_support', connectionAccountId: account.id, providerId: 'google',
        allowedCapabilities: ['gmail.messages.search'], enabled: true,
      }, 'system');
      return account;
    };
    const disconnect = {
      'Connectors Disconnect': (id: string) => fixture.app.request(
        `http://localhost/admin/api/connections/${id}/revoke`,
        { method: 'POST', headers: auth(), body: '{}' },
      ),
      'Agent page Disconnect': (id: string) => fixture.app.request(
        `http://localhost/admin/api/agents/agent_support/connections/${id}`,
        { method: 'DELETE', headers: auth() },
      ),
    };
    const lifecycle = async (id: string) =>
      (await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)?.lifecycle;

    const failed: Array<[keyof typeof disconnect, string]> = [];
    for (const route of Object.keys(disconnect) as Array<keyof typeof disconnect>) {
      for (const failure of ['refused', 'timeout', 'unreadable'] as const) {
        const label = `${failure} on ${route}`;
        const account = await gmail();
        answer = failure;
        deletions.length = 0;
        const response = await disconnect[route](account.id);
        assert.equal(response.status, 502, `${label}: ${await response.clone().text()}`);
        assert.deepEqual(await response.json(), {
          error: 'removal_incomplete',
          message: 'Chickpea stopped using this connection, but could not remove its sign-in yet. Disconnect it again to finish.',
        }, label);
        assert.deepEqual(deletions, [
          `DELETE https://backend.composio.dev/api/v3.1/connected_accounts/ca_admin_${n}?revoke_on_delete=false`,
        ], label);
        assert.equal(await lifecycle(account.id), 'needs_attention', label);
        failed.push([route, account.id]);
      }
    }

    answer = 'deleted';
    for (const [route, id] of failed) {
      const retried = await disconnect[route](id);
      assert.equal(retried.status, 200, `retry on ${route}: ${await retried.clone().text()}`);
      assert.equal(await lifecycle(id), 'revoked', `retry on ${route}`);
    }
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('the connection catalog reports managed readiness per toolkit and lane', async () => {
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability({ toolkit, accessLane }) {
      return toolkit === 'gmail' && accessLane === 'read'
        ? { status: 'ready', missingConfiguration: [] }
        : { status: 'missing_configuration', missingConfiguration: ['auth_config_missing'] };
    },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() {},
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections?workspaceId=T_TEST',
      { headers: auth() },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as {
      managedConnectors: {
        composio: boolean;
        catalog: Array<{
          toolkit: string;
          capabilities: Array<{ id: string; accessLane: string; description: string }>;
          access: { read: { status: string }; write: { status: string } };
        }>;
      };
    };
    assert.equal(body.managedConnectors.composio, true);
    assert.deepEqual(body.managedConnectors.catalog.map(({ toolkit }) => toolkit), [
      'gmail', 'googlecalendar', 'googledrive',
      'googlesheets', 'googledocs', 'googleslides',
      'google_search_console', 'google_analytics',
      'notion',
      'hubspot',
      'gong',
      'googleads',
      'youtube',
      'bitbucket',
      'box',
      'cal',
      'canva',
      'contentful',
      'dropbox',
      'dynamics365',
      'excel',
      'figma',
      'freshdesk',
      'github',
      'googlebigquery',
      'googlemeet',
      'googletasks',
      'gorgias',
      'klaviyo',
      'mailchimp',
      'microsoft_teams',
      'one_drive',
      'outlook',
      'pagerduty',
      'pinterest_ads',
      'pipedrive',
      'quickbooks',
      'reddit_ads',
      'salesforce',
      'semrush',
      'share_point',
      'square',
      'trello',
      'webex',
      'wrike',
      'zoho',
      'zoom',
    ]);
    assert.deepEqual(body.managedConnectors.catalog[0]?.access, {
      read: { status: 'ready', missingConfiguration: [] },
      write: {
        status: 'missing_configuration',
        missingConfiguration: ['auth_config_missing'],
      },
    });
    assert.equal(body.managedConnectors.catalog[1]?.access.read.status, 'missing_configuration');
    assert.deepEqual(body.managedConnectors.catalog[0]?.capabilities[0], {
      id: 'gmail.profile.read',
      accessLane: 'read',
      description: 'Read the email address and mailbox totals for the selected Gmail account.',
    });
    assert.deepEqual(
      Object.keys(body.managedConnectors.catalog[0]?.capabilities[0] ?? {}).sort(),
      ['accessLane', 'description', 'id'],
      'the catalog must not expose execution-only capability metadata',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('both connector catalogs name what a provider\'s own sign-in lets a person choose', async () => {
  const fixture = harness(new FakeTransport());
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const agentCatalog = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections?workspaceId=T_TEST',
      { headers: auth() },
    );
    assert.equal(agentCatalog.status, 200, await agentCatalog.clone().text());
    const settingsCatalog = await fixture.app.request(
      'http://localhost/admin/api/settings/connectors/composio',
      { headers: auth() },
    );
    assert.equal(settingsCatalog.status, 200, await settingsCatalog.clone().text());
    type Descriptor = { toolkit: string; providerSelection?: { label: string } };
    for (const catalog of [
      ((await agentCatalog.json()) as { managedConnectors: { catalog: Descriptor[] } }).managedConnectors.catalog,
      ((await settingsCatalog.json()) as { catalog: Descriptor[] }).catalog,
    ]) {
      assert.deepEqual(
        catalog.filter(({ providerSelection }) => providerSelection)
          .map(({ toolkit, providerSelection }) => ({ toolkit, providerSelection })),
        [{ toolkit: 'notion', providerSelection: { label: 'pages' } }],
      );
    }
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('reconnecting a ready Notion account from Admin keeps the connection and refreshes its pages', async () => {
  const revoked: string[] = [];
  const returnUrls: (string | undefined)[] = [];
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async authorize({ returnUrl }) {
      returnUrls.push(returnUrl);
      return {
        authorizationUrl: new URL('https://connect.composio.dev/link/lk_notion_pages'),
        authorizationRef: 'ca_notion_after',
      };
    },
    async pollAuthorization() {
      return { status: 'active', accountRef: 'ca_notion_after', toolkit: 'notion' };
    },
    async validate({ policy }) {
      return {
        grantSummary: {
          items: policy.accountRef === 'ca_notion_after'
            ? [{ type: 'page' as const, label: 'Launch plan' }, { type: 'page' as const, label: 'Hiring' }]
            : [{ type: 'page' as const, label: 'Launch plan' }],
          truncated: false,
        },
      };
    },
    async execute() { return { data: {} }; },
    async revoke({ policy }) { revoked.push(policy.accountRef); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const { account, binding } = await fixture.store.createAgentOwnedConnection({
      account: {
        id: 'connection_notion_ready', workspaceId: 'T_TEST', ownerKind: 'team',
        createdByMembershipId: 'membership_test_owner', providerId: 'notion', label: 'Notion · Team',
        policy: {
          kind: 'managed', adapterId: 'composio', toolkit: 'notion',
          principalRef: 'chickpea:organization:org_oss', accountRef: 'ca_notion_before',
          allowedCapabilities: ['notion.content.search'],
          grantSummary: { items: [{ type: 'page', label: 'Launch plan' }], truncated: false },
        },
        secretRefId: 'secret_notion_ready', lifecycle: 'ready',
      },
      binding: {
        agentId: 'agent_support', connectionAccountId: 'connection_notion_ready', providerId: 'notion',
        allowedCapabilities: ['notion.content.search'], enabled: true,
      },
    }, 'system');

    const started = await fixture.app.request(
      'https://chickpea.example/admin/api/agents/agent_support/connections/managed/start',
      {
        // A forwarded host never names the page a provider sends the tab to.
        method: 'POST', headers: { ...auth(), 'x-forwarded-host': 'forwarded.example' },
        body: JSON.stringify({ workspaceId: 'T_TEST', connectionAccountId: account.id }),
      },
    );
    assert.equal(started.status, 200, await started.clone().text());
    assert.deepEqual(returnUrls, ['https://chickpea.example/managed-connections/return'],
      'the provider returns the sign-in tab to a Chickpea page on the request origin');
    const cookie = started.headers.get('set-cookie')?.match(/^[^;]+/)?.[0];
    assert.ok(cookie);
    const polled = await fixture.app.request(
      'https://chickpea.example/admin/api/agents/agent_support/connections/managed/poll',
      { method: 'POST', headers: { ...auth(), cookie }, body: '{}' },
    );
    assert.equal(polled.status, 200, await polled.clone().text());
    assert.equal((await polled.json() as { status: string }).status, 'connected');

    const accounts = await fixture.store.listConnectionAccounts('T_TEST');
    assert.deepEqual(accounts.map(({ id, lifecycle }) => ({ id, lifecycle })),
      [{ id: account.id, lifecycle: 'ready' }], 'the same connection, and no new one');
    const policy = accounts[0]!.policy;
    assert.equal(policy.kind === 'managed' ? policy.accountRef : undefined, 'ca_notion_after');
    assert.deepEqual(policy.kind === 'managed' ? policy.grantSummary : undefined, {
      items: [{ type: 'page', label: 'Launch plan' }, { type: 'page', label: 'Hiring' }],
      truncated: false,
    });
    assert.deepEqual(revoked, ['ca_notion_before'], 'the previous sign-in is removed');
    assert.deepEqual(await fixture.store.listAgentConnectionBindings('agent_support'), [binding]);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin refuses a personal Notion sign-in on the person behind a team connection and says why', async () => {
  const cleaned: string[] = [];
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async authorize() {
      return {
        authorizationUrl: new URL('https://connect.composio.dev/link/lk_notion_mix'),
        authorizationRef: 'ca_notion_mix',
      };
    },
    async pollAuthorization() {
      return { status: 'active', accountRef: 'ca_notion_mix', toolkit: 'notion' };
    },
    async validate() { return { person: 'notion:ws-1:user-maya' }; },
    async execute() { return { data: {} }; },
    async revoke() {},
    async cleanupRemoteAccount({ accountRef }) { cleaned.push(accountRef); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    await fixture.store.createAgentOwnedConnection({
      account: {
        id: 'connection_notion_team', workspaceId: 'T_TEST', ownerKind: 'team',
        createdByMembershipId: 'membership_teammate', providerId: 'notion', label: 'Notion · Team',
        policy: {
          kind: 'managed', adapterId: 'composio', toolkit: 'notion',
          principalRef: 'chickpea:organization:org_oss', accountRef: 'ca_notion_team',
          allowedCapabilities: ['notion.content.search'],
          signIn: { person: 'notion:ws-1:user-maya', accessLane: 'read' },
        },
        secretRefId: 'secret_notion_team', lifecycle: 'ready',
      },
      binding: {
        agentId: 'agent_support', connectionAccountId: 'connection_notion_team', providerId: 'notion',
        allowedCapabilities: ['notion.content.search'], enabled: true,
      },
    }, 'system');
    const before = await fixture.store.listConnectionAccounts('T_TEST');

    const started = await fixture.app.request(
      'https://chickpea.example/admin/api/agents/agent_support/connections/managed/start',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ workspaceId: 'T_TEST', ownerKind: 'member', toolkit: 'notion', access: 'read' }),
      },
    );
    assert.equal(started.status, 200, await started.clone().text());
    const cookie = started.headers.get('set-cookie')?.match(/^[^;]+/)?.[0];
    assert.ok(cookie);
    const polled = await fixture.app.request(
      'https://chickpea.example/admin/api/agents/agent_support/connections/managed/poll',
      { method: 'POST', headers: { ...auth(), cookie }, body: '{}' },
    );

    assert.equal(polled.status, 409);
    assert.deepEqual(await polled.json(), {
      error: 'managed_sign_in_mix_refused',
      message: signInMixRefusal(MANAGED_CONNECTOR_CATALOG.connector('notion')!, 'team', { samePerson: true, manageable: true }),
    });
    assert.match(polled.headers.get('set-cookie') ?? '', /Max-Age=0/, 'the finished attempt is forgotten');
    assert.deepEqual(cleaned, ['ca_notion_mix'], 'the new connected account is removed');
    assert.deepEqual(await fixture.store.listConnectionAccounts('T_TEST'), before, 'nothing is saved');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin stops a personal Notion sign-in by the team connection\'s creator until they choose a different account', async () => {
  let authorizeCalls = 0;
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async authorize() {
      authorizeCalls += 1;
      return {
        authorizationUrl: new URL('https://connect.composio.dev/link/lk_notion_other'),
        authorizationRef: 'ca_notion_other',
      };
    },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() {},
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    await fixture.store.createAgentOwnedConnection({
      account: {
        id: 'connection_notion_team', workspaceId: 'T_TEST', ownerKind: 'team',
        createdByMembershipId: 'membership_test_owner', providerId: 'notion', label: 'Notion · Team',
        policy: {
          kind: 'managed', adapterId: 'composio', toolkit: 'notion',
          principalRef: 'chickpea:organization:org_oss', accountRef: 'ca_notion_team',
          allowedCapabilities: ['notion.content.search'],
        },
        secretRefId: 'secret_notion_team', lifecycle: 'ready',
      },
      binding: {
        agentId: 'agent_support', connectionAccountId: 'connection_notion_team', providerId: 'notion',
        allowedCapabilities: ['notion.content.search'], enabled: true,
      },
    }, 'system');
    const start = (body: Record<string, unknown>) => fixture.app.request(
      'https://chickpea.example/admin/api/agents/agent_support/connections/managed/start',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ workspaceId: 'T_TEST', ownerKind: 'member', toolkit: 'notion', access: 'read', ...body }),
      },
    );

    const stopped = await start({});
    assert.equal(stopped.status, 409);
    assert.deepEqual(await stopped.json(), {
      error: 'managed_sign_in_other_kind',
      message: signInOtherKindNotice(MANAGED_CONNECTOR_CATALOG.connector('notion')!, 'team'),
    });
    assert.equal(stopped.headers.get('set-cookie'), null, 'no sign-in attempt is held');
    assert.equal(authorizeCalls, 0, 'Composio is never asked for a sign-in link');

    const continued = await start({ differentAccount: true });
    assert.equal(continued.status, 200, await continued.clone().text());
    assert.equal(authorizeCalls, 1);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('revoked Agent-owned accounts are omitted from the Agent connection list', async () => {
  const fixture = harness(new FakeTransport());
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    await fixture.store.createAgentOwnedConnection({
      account: {
      id: 'connection_revoked', workspaceId: 'T_TEST', ownerKind: 'member',
      ownerMembershipId: 'membership_test_owner', createdByMembershipId: 'membership_test_owner',
      providerId: 'google', label: 'Revoked Gmail', lifecycle: 'revoked',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'gmail',
        principalRef: 'chickpea:membership:membership_test_owner', accountRef: 'ca_revoked',
        allowedCapabilities: ['gmail.profile.read'],
      },
      secretRefId: 'secret_revoked',
      },
      binding: {
        agentId: 'agent_support', connectionAccountId: 'connection_revoked',
        providerId: 'google', allowedCapabilities: ['gmail.profile.read'], enabled: true,
      },
    }, 'system');
    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections?workspaceId=T_TEST',
      { headers: auth() },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as { attached: unknown[]; available?: unknown[] };
    assert.deepEqual(body.attached, []);
    assert.equal(Object.hasOwn(body, 'available'), false);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('managed resource routes return local handles and reject stale selections', async () => {
  const connector: ManagedConnectorDefinition = {
    id: 'analytics-fixture',
    toolkit: 'analytics_fixture',
    providerId: 'google',
    label: 'Analytics fixture',
    description: 'Test-only resource-scoped connector.',
    securityDescription: 'Only selected properties are available.',
    resources: [{
      key: 'propertyIds',
      label: 'Properties',
      required: true,
      multiple: true,
      localArgument: 'propertyHandle',
      providerArgument: 'propertyId',
    }],
    capabilities: [{
      id: 'analytics_fixture.reports.read',
      connectorToolkit: 'analytics_fixture',
      accessLane: 'read',
      effect: 'read',
      toolName: 'analytics_fixture_read_report',
      description: 'Read a fixture report.',
      input: v.strictObject({ propertyHandle: v.string() }),
      maxResultBytes: 16_384,
    }],
  };
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability() { return { status: 'ready', missingConfiguration: [] }; },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() {},
    async discoverResources() {
      return {
        resources: [
          { providerRef: 'properties/123', label: 'Primary property' },
          { providerRef: 'properties/456', label: 'Secondary property' },
        ],
      };
    },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectorCatalog: createManagedConnectorCatalog([connector]),
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const account = await fixture.store.putConnectionAccount({
      id: 'connection_resources',
      workspaceId: 'T_TEST',
      ownerKind: 'member',
      ownerMembershipId: 'membership_test_owner',
      createdByMembershipId: 'membership_test_owner',
      providerId: 'google',
      label: 'Analytics fixture',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: connector.toolkit,
        principalRef: 'chickpea:membership:membership_test_owner',
        accountRef: 'ca_resources',
        allowedCapabilities: ['analytics_fixture.reports.read'],
      },
      secretRefId: 'secret_resources',
      lifecycle: 'pending',
    }, 0, 'system');
    await fixture.store.putAgentConnectionBinding({
      agentId: 'agent_support',
      connectionAccountId: account.id,
      providerId: 'google',
      allowedCapabilities: ['analytics_fixture.reports.read'],
      resourceConstraints: {},
      enabled: true,
    }, 'system');

    const discovery = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${account.id}/managed/resources?workspaceId=T_TEST&resourceKey=propertyIds`,
      { headers: auth() },
    );
    assert.equal(discovery.status, 200, await discovery.clone().text());
    const discovered = await discovery.json() as {
      resources: Array<{ handle: string; label: string }>;
    };
    assert.equal(discovered.resources.length, 2);
    assert.doesNotMatch(JSON.stringify(discovered), /properties\/123|properties\/456/);
    const selectedHandle = discovered.resources[0]!.handle;

    const selection = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${account.id}/managed/resources`,
      {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST',
          expectedRevision: account.revision,
          resourceConstraints: { propertyIds: [selectedHandle] },
        }),
      },
    );
    assert.equal(selection.status, 200, await selection.clone().text());
    const selected = await selection.json();
    assert.doesNotMatch(JSON.stringify(selected), /properties\/123|properties\/456/);

    const persisted = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find(({ id }) => id === account.id);
    assert.equal(persisted?.policy.kind, 'managed');
    if (persisted?.policy.kind !== 'managed') assert.fail('expected managed policy');
    assert.equal(
      persisted.policy.resourceConstraints?.propertyIds?.[0]?.providerRef,
      'properties/123',
    );

    const stale = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${account.id}/managed/resources`,
      {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST',
          expectedRevision: account.revision,
          resourceConstraints: { propertyIds: [selectedHandle] },
        }),
      },
    );
    assert.equal(stale.status, 409, await stale.clone().text());
    assert.deepEqual(await stale.json(), {
      error: 'managed_resource_selection_stale',
      message: 'Managed connection changed',
    });
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an Agent chooses which tools of a managed connection it uses, within the account ceiling', async () => {
  const capability = (id: string, accessLane: 'read' | 'write') => ({
    id: `tools_fixture.${id}`,
    connectorToolkit: 'tools_fixture',
    accessLane,
    effect: accessLane === 'read' ? 'read' as const : 'reversible_write' as const,
    toolName: `tools_fixture_${id}`,
    description: `Fixture ${id}.`,
    input: v.strictObject({}),
    maxResultBytes: 16_384,
    ...(accessLane === 'write' ? { sideEffectLabel: `Changes ${id}` } : {}),
  });
  const connector: ManagedConnectorDefinition = {
    id: 'tools-fixture',
    toolkit: 'tools_fixture',
    providerId: 'google',
    label: 'Tools fixture',
    description: 'Test-only connector with read and write tools.',
    securityDescription: 'Only chosen tools are available.',
    capabilities: [capability('report', 'read'), capability('list', 'read'), capability('edit', 'write')],
  };
  const ceiling = ['tools_fixture.report', 'tools_fixture.list'];
  const ownerFixture = harness(new FakeTransport(), {
    managedConnectorCatalog: createManagedConnectorCatalog([connector]),
  });
  const memberPrincipal: AuthPrincipal = {
    userId: 'user_member', membershipId: 'membership_member', organizationId: 'org_oss',
    role: 'member', authenticatorKind: 'test_slack_session', credentialId: 'session_member',
    correlationId: 'request_member', machine: false,
  };
  const memberFixture = harness(new FakeTransport(), {
    managedConnectorCatalog: createManagedConnectorCatalog([connector]),
  }, { store: ownerFixture.store, settings: ownerFixture.settings }, memberPrincipal);
  try {
    const created = await ownerFixture.app.request('http://localhost/admin/api/agents', {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({
        id: 'agent_support', name: 'Support Triage', handle: 'support', description: 'Triages support questions',
        editPolicy: 'all_workspace_members', instructions: 'Answer support questions.', enabled: true,
        model: 'local-stub/admin-agent',
      }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    await ownerFixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const personal = await ownerFixture.store.putConnectionAccount({
      id: 'connection_tools_personal',
      workspaceId: 'T_TEST',
      ownerKind: 'member',
      ownerMembershipId: 'membership_member',
      createdByMembershipId: 'membership_member',
      providerId: 'google',
      label: 'Tools fixture',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: connector.toolkit,
        principalRef: 'chickpea:membership:membership_member', accountRef: 'ca_tools_personal',
        allowedCapabilities: ceiling,
      },
      secretRefId: 'secret_tools_personal',
      lifecycle: 'ready',
    }, 0, 'system');
    await ownerFixture.store.putAgentConnectionBinding({
      agentId: 'agent_support',
      connectionAccountId: personal.id,
      providerId: 'google',
      allowedCapabilities: ceiling,
      resourceConstraints: {},
      enabled: true,
    }, 'system');
    const account = await ownerFixture.store.putConnectionAccount({
      id: 'connection_tools',
      workspaceId: 'T_TEST',
      ownerKind: 'team',
      createdByMembershipId: 'membership_test_owner',
      providerId: 'google',
      label: 'Tools fixture',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: connector.toolkit,
        principalRef: 'chickpea:organization:T_TEST', accountRef: 'ca_tools',
        allowedCapabilities: ceiling,
      },
      secretRefId: 'secret_tools',
      lifecycle: 'ready',
    }, 0, 'system');
    await ownerFixture.store.putAgentConnectionBinding({
      agentId: 'agent_support',
      connectionAccountId: account.id,
      providerId: 'google',
      allowedCapabilities: ceiling,
      resourceConstraints: {},
      enabled: true,
    }, 'system');
    const save = (
      body: { expectedRevision: number; allowedCapabilities: string[] },
      app = ownerFixture.app,
      accountId = account.id,
    ) => app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/managed/capabilities`,
      { method: 'PUT', headers: auth(), body: JSON.stringify(body) },
    );
    const stored = async () => ({
      binding: (await ownerFixture.store.getAgentConnectionBindingForAccount(account.id))!,
      account: (await ownerFixture.store.listConnectionAccounts('T_TEST')).find(({ id }) => id === account.id)!,
    });

    const narrowed = await save({ expectedRevision: account.revision, allowedCapabilities: ['tools_fixture.report'] });
    assert.equal(narrowed.status, 200, await narrowed.clone().text());
    const narrowedBody = await narrowed.json() as {
      account: { revision: number; policy: { allowedCapabilities: string[] } };
      binding: { allowedCapabilities: string[] };
    };
    assert.deepEqual(narrowedBody.binding.allowedCapabilities, ['tools_fixture.report']);
    assert.deepEqual(narrowedBody.account.policy.allowedCapabilities, ceiling);
    let current = await stored();
    assert.deepEqual(current.binding.allowedCapabilities, ['tools_fixture.report']);
    assert.deepEqual(current.account.policy.kind === 'managed' && current.account.policy.allowedCapabilities, ceiling);
    assert.equal(current.account.revision, narrowedBody.account.revision);

    const stale = await save({ expectedRevision: account.revision, allowedCapabilities: ceiling });
    assert.equal(stale.status, 409, await stale.clone().text());
    assert.equal((await stale.json() as { error: string }).error, 'revision_conflict');
    assert.deepEqual((await stored()).binding.allowedCapabilities, ['tools_fixture.report']);

    for (const allowedCapabilities of [
      ['tools_fixture.report', 'tools_fixture.edit'],
      ['tools_fixture.unknown'],
    ]) {
      const refused = await save({ expectedRevision: narrowedBody.account.revision, allowedCapabilities });
      assert.equal(refused.status, 400, await refused.clone().text());
      assert.equal((await refused.json() as { error: string }).error, 'invalid_tool_selection');
    }
    const empty = await save({ expectedRevision: narrowedBody.account.revision, allowedCapabilities: [] });
    assert.equal(empty.status, 400, await empty.clone().text());
    assert.deepEqual(await empty.json(), {
      error: 'invalid_tool_selection',
      message: 'Choose at least one tool. To stop this Agent from using the account, disconnect it.',
    });

    const member = await save(
      { expectedRevision: narrowedBody.account.revision, allowedCapabilities: ceiling },
      memberFixture.app,
    );
    assert.equal(member.status, 403, await member.clone().text());
    current = await stored();
    assert.deepEqual(current.binding.allowedCapabilities, ['tools_fixture.report']);
    assert.equal(current.account.revision, narrowedBody.account.revision);
    const ownPersonal = await save(
      { expectedRevision: personal.revision, allowedCapabilities: ['tools_fixture.list'] },
      memberFixture.app,
      personal.id,
    );
    assert.equal(ownPersonal.status, 200, await ownPersonal.clone().text());
    assert.deepEqual(
      (await ownerFixture.store.getAgentConnectionBindingForAccount(personal.id))?.allowedCapabilities,
      ['tools_fixture.list'],
    );

    const widened = await save({ expectedRevision: narrowedBody.account.revision, allowedCapabilities: ceiling });
    assert.equal(widened.status, 200, await widened.clone().text());
    assert.deepEqual((await stored()).binding.allowedCapabilities, ceiling);

    const needsAttention = await ownerFixture.store.putConnectionAccount(
      { ...(await stored()).account, lifecycle: 'needs_attention' },
      (await stored()).account.revision,
      'system',
    );
    const notReady = await save({ expectedRevision: needsAttention.revision, allowedCapabilities: ['tools_fixture.list'] });
    assert.equal(notReady.status, 409, await notReady.clone().text());
    assert.equal((await notReady.json() as { error: string }).error, 'connection_not_ready');
    assert.deepEqual((await stored()).binding.allowedCapabilities, ceiling);
  } finally {
    ownerFixture.store.close();
    ownerFixture.settings.close();
  }
});

test('Admin grants a tool catalogued after the sign-in when the sign-in\'s lane covers it', async (t) => {
  const logged: Array<Record<string, unknown>> = [];
  t.mock.method(console, 'info', (message: unknown) => {
    if (typeof message === 'string' && message.includes('"chickpea.managed_connection.')) logged.push(JSON.parse(message));
  });
  const capability = (id: string, accessLane: 'read' | 'write') => ({
    id: `tools_fixture.${id}`,
    connectorToolkit: 'tools_fixture',
    accessLane,
    effect: accessLane === 'read' ? 'read' as const : 'reversible_write' as const,
    toolName: `tools_fixture_${id}`,
    description: `Fixture ${id}.`,
    input: v.strictObject({}),
    maxResultBytes: 16_384,
    ...(accessLane === 'write' ? { sideEffectLabel: `Changes ${id}` } : {}),
  });
  const connector: ManagedConnectorDefinition = {
    id: 'tools-fixture',
    toolkit: 'tools_fixture',
    providerId: 'google',
    label: 'Tools fixture',
    description: 'Test-only connector whose catalog grew after its accounts signed in.',
    securityDescription: 'Only chosen tools are available.',
    capabilities: [
      capability('report', 'read'), capability('edit', 'write'),
      capability('publish', 'write'), capability('summary', 'read'),
    ],
  };
  const catalog = createManagedConnectorCatalog([connector]);
  const fixture = harness(new FakeTransport(), { managedConnectorCatalog: catalog });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const connect = async (input: {
      id: string;
      owner?: string;
      /** Absent for a sign-in saved before its lane was recorded. */
      accessLane?: 'read' | 'write';
      ceiling: string[];
    }) => {
      const account = await fixture.store.putConnectionAccount({
        id: input.id,
        workspaceId: 'T_TEST',
        ownerKind: input.owner ? 'member' : 'team',
        ...(input.owner ? { ownerMembershipId: input.owner } : {}),
        createdByMembershipId: input.owner ?? 'membership_test_owner',
        providerId: 'google',
        label: 'Tools fixture',
        policy: {
          kind: 'managed', adapterId: 'composio', toolkit: connector.toolkit,
          principalRef: input.owner ? `chickpea:membership:${input.owner}` : 'chickpea:organization:T_TEST',
          accountRef: `ca_${input.id}`,
          allowedCapabilities: input.ceiling,
          ...(input.accessLane
            ? { signIn: { accessLane: input.accessLane, signedBy: input.owner ?? 'membership_test_owner' } }
            : {}),
        },
        secretRefId: `secret_${input.id}`,
        lifecycle: 'ready',
      }, 0, 'system');
      await fixture.store.putAgentConnectionBinding({
        agentId: 'agent_support',
        connectionAccountId: account.id,
        providerId: 'google',
        allowedCapabilities: input.ceiling,
        resourceConstraints: {},
        enabled: true,
      }, 'system');
      return account;
    };
    const writer = await connect({
      id: 'connection_tools_write', accessLane: 'write', ceiling: ['tools_fixture.report', 'tools_fixture.edit'],
    });
    const reader = await connect({
      id: 'connection_tools_read', owner: 'membership_test_owner', accessLane: 'read',
      ceiling: ['tools_fixture.report'],
    });
    const othersWriter = await connect({
      id: 'connection_tools_others', owner: 'membership_member', accessLane: 'write',
      ceiling: ['tools_fixture.report', 'tools_fixture.edit'],
    });
    const legacyWriter = await connect({
      id: 'connection_tools_legacy', ceiling: ['tools_fixture.report', 'tools_fixture.edit'],
    });
    const readsOnWriteSignIn = await connect({
      id: 'connection_tools_reads', accessLane: 'write', ceiling: ['tools_fixture.report'],
    });
    const stored = async (id: string) => ({
      ceiling: (await fixture.store.listConnectionAccounts('T_TEST'))
        .flatMap((account) => account.id === id && account.policy.kind === 'managed'
          ? [account.policy.allowedCapabilities] : [])[0],
      binding: (await fixture.store.getAgentConnectionBindingForAccount(id))?.allowedCapabilities,
    });
    const save = (id: string, expectedRevision: number, allowedCapabilities: string[]) => fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${id}/managed/capabilities`,
      { method: 'PUT', headers: auth(), body: JSON.stringify({ expectedRevision, allowedCapabilities }) },
    );

    const listed = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections?workspaceId=T_TEST',
      { headers: auth() },
    );
    assert.equal(listed.status, 200, await listed.clone().text());
    const { attached } = await listed.json() as {
      attached: Array<{ account: { id: string }; choosableCapabilities?: string[] }>;
    };
    assert.deepEqual(
      Object.fromEntries(attached.map(({ account, choosableCapabilities }) => [account.id, choosableCapabilities])),
      {
        connection_tools_write: [
          'tools_fixture.report', 'tools_fixture.edit', 'tools_fixture.publish', 'tools_fixture.summary',
        ],
        connection_tools_read: ['tools_fixture.report', 'tools_fixture.summary'],
        connection_tools_legacy: [
          'tools_fixture.report', 'tools_fixture.edit', 'tools_fixture.publish', 'tools_fixture.summary',
        ],
        connection_tools_reads: [
          'tools_fixture.report', 'tools_fixture.edit', 'tools_fixture.publish', 'tools_fixture.summary',
        ],
      },
    );

    for (const allowedCapabilities of [['tools_fixture.report', 'tools_fixture.publish'], ['tools_fixture.unknown']]) {
      const refused = await save(reader.id, reader.revision, allowedCapabilities);
      assert.equal(refused.status, 400, await refused.clone().text());
      assert.equal((await refused.json() as { error: string }).error, 'invalid_tool_selection');
    }
    assert.deepEqual(await stored(reader.id), {
      ceiling: ['tools_fixture.report'], binding: ['tools_fixture.report'],
    });
    const unknown = await save(writer.id, writer.revision, ['tools_fixture.report', 'tools_fixture.unknown']);
    assert.equal(unknown.status, 400, await unknown.clone().text());
    const othersWidened = await save(othersWriter.id, othersWriter.revision, ['tools_fixture.publish']);
    assert.equal(othersWidened.status, 403, await othersWidened.clone().text());
    assert.deepEqual(await stored(othersWriter.id), {
      ceiling: ['tools_fixture.report', 'tools_fixture.edit'],
      binding: ['tools_fixture.report', 'tools_fixture.edit'],
    });
    assert.deepEqual(logged, []);

    const granted = await save(writer.id, writer.revision, ['tools_fixture.edit', 'tools_fixture.publish']);
    assert.equal(granted.status, 200, await granted.clone().text());
    assert.deepEqual(await stored(writer.id), {
      ceiling: ['tools_fixture.report', 'tools_fixture.edit', 'tools_fixture.publish'],
      binding: ['tools_fixture.edit', 'tools_fixture.publish'],
    });
    assert.deepEqual(logged, [{
      event: 'chickpea.managed_connection.capabilities_added',
      connectionAccountId: writer.id,
      agentId: 'agent_support',
      actorMembershipId: 'membership_test_owner',
      capabilities: ['tools_fixture.publish'],
    }]);

    for (const account of [legacyWriter, readsOnWriteSignIn]) {
      const widened = await save(account.id, account.revision, ['tools_fixture.report', 'tools_fixture.publish']);
      assert.equal(widened.status, 200, await widened.clone().text());
      assert.deepEqual(await stored(account.id), {
        ceiling: account.id === legacyWriter.id
          ? ['tools_fixture.report', 'tools_fixture.edit', 'tools_fixture.publish']
          : ['tools_fixture.report', 'tools_fixture.publish'],
        binding: ['tools_fixture.report', 'tools_fixture.publish'],
      });
    }
    assert.deepEqual(logged.map(({ connectionAccountId }) => connectionAccountId),
      [writer.id, legacyWriter.id, readsOnWriteSignIn.id]);

    const readGranted = await save(reader.id, reader.revision, ['tools_fixture.summary']);
    assert.equal(readGranted.status, 200, await readGranted.clone().text());
    assert.deepEqual(await stored(reader.id), {
      ceiling: ['tools_fixture.report', 'tools_fixture.summary'], binding: ['tools_fixture.summary'],
    });

    // A reconnect lands between the save's read and its write: the save read revision r, the
    // store moved to r + 1, and a save naming r + 1 must not write what it read at r.
    let moveAfterRead = true;
    const config = new Proxy(fixture.store, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property);
        if (property !== 'listConnectionAccounts') return typeof value === 'function' ? value.bind(target) : value;
        return async (workspaceId: string) => {
          const accounts = await target.listConnectionAccounts(workspaceId);
          if (moveAfterRead) {
            moveAfterRead = false;
            const current = accounts.find(({ id }) => id === writer.id)!;
            await target.putConnectionAccount(current, current.revision, 'system');
          }
          return accounts;
        };
      },
    });
    const before = await stored(writer.id);
    const revision = (await fixture.store.listConnectionAccounts('T_TEST')).find(({ id }) => id === writer.id)!.revision;
    await assert.rejects(new ConnectionAccountService({
      config, settings: fixture.settings, managedCatalog: catalog,
    }).setManagedCapabilities({
      principal: {
        userId: 'user_test_owner', membershipId: 'membership_test_owner', organizationId: 'org_oss', role: 'owner',
        authenticatorKind: 'test_slack_session', credentialId: 'session_owner', correlationId: 'request_owner',
        machine: false,
      },
      agentId: 'agent_support',
      connectionAccountId: writer.id,
      expectedRevision: revision + 1,
      allowedCapabilities: ['tools_fixture.report', 'tools_fixture.summary'],
    }), ConnectionAccountRevisionConflictError);
    assert.deepEqual(await stored(writer.id), before);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an owner reconciles malformed managed authorization state before retrying', async (t) => {
  const errors: string[] = [];
  const cleanedRemoteAccounts: string[] = [];
  let authorizationCalls = 0;
  t.mock.method(console, 'error', (message: string) => { errors.push(message); });
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    async authorize() {
      authorizationCalls += 1;
      return {
        authorizationUrl: new URL('https://connect.composio.dev/link/should-not-start'),
        authorizationRef: 'ca_should_not_start',
      };
    },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() {},
    async cleanupRemoteAccount(input) { cleanedRemoteAccounts.push(input.accountRef); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const imported = await fixture.store.putConnectionAccount({
      id: 'connection_imported_upgrade',
      workspaceId: 'T_TEST',
      ownerKind: 'member',
      ownerMembershipId: 'membership_test_owner',
      createdByMembershipId: 'membership_test_owner',
      providerId: 'google',
      label: 'Imported Gmail',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'gmail',
        principalRef: 'chickpea:membership:membership_test_owner',
        accountRef: 'ca_authorized_upgrade',
        allowedCapabilities: ['gmail.profile.read'],
      },
      secretRefId: 'secret_imported_upgrade',
      lifecycle: 'ready',
    }, 0, 'system');
    const key = await managedAuthorizationSettingKey('membership_test_owner');
    const malformed = JSON.stringify({
      version: 2,
      adapterId: 'composio',
      authorizationRef: 'ca_pending_upgrade',
      accountRef: 'ca_authorized_upgrade',
    });
    await fixture.settings.setSetting(key, malformed);

    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/start',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'member', toolkit: 'gmail', access: 'read',
        }),
      },
    );

    assert.equal(response.status, 409, await response.clone().text());
    assert.deepEqual(await response.json(), {
      error: 'managed_authorization_recovery_required',
      message: 'An earlier sign-in needs administrator cleanup before another connection can start. Contact your Chickpea workspace owner.',
    });
    assert.equal(await fixture.settings.getSetting(key), malformed);
    assert.equal(authorizationCalls, 0);
    assert.ok(errors.some((message) => {
      const event = JSON.parse(message) as Record<string, unknown>;
      return event.event === 'chickpea.managed_connection.invalid_authorization_attempt_blocked' &&
        event.authorizationRef === 'ca_pending_upgrade' &&
        event.accountRef === 'ca_authorized_upgrade' &&
        event.adapterId === 'composio';
    }));

    const recovered = await fixture.app.request(
      'http://localhost/admin/api/connections/managed/recover',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ actorMembershipId: 'membership_test_owner' }),
      },
    );
    assert.equal(recovered.status, 200, await recovered.clone().text());
    assert.deepEqual(await recovered.json(), { recovered: true, deletedRemoteAccounts: 1 });
    assert.deepEqual(cleanedRemoteAccounts, ['ca_pending_upgrade']);
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST'))
        .find(({ id }) => id === imported.id)?.lifecycle,
      'ready',
    );
    assert.equal(await fixture.settings.getSetting(key), undefined);

    const restarted = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/start',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'member', toolkit: 'gmail', access: 'read',
        }),
      },
    );
    assert.equal(restarted.status, 200, await restarted.clone().text());
    assert.equal(authorizationCalls, 1);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a failed Connect Link validates and deletes its allocated remote account', async () => {
  const revoked: string[] = [];
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    async authorize() {
      throw new ManagedAuthorizationAllocatedError('ca_invalid_connect_link');
    },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke(input) { revoked.push(input.policy.accountRef); },
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });

    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections/managed/start',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'member', toolkit: 'gmail', access: 'read',
        }),
      },
    );

    assert.equal(response.status, 500, await response.clone().text());
    assert.deepEqual(revoked, ['ca_invalid_connect_link']);
    assert.equal(
      await fixture.settings.getSetting(
        await managedAuthorizationSettingKey('membership_test_owner'),
      ),
      undefined,
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('hostless authorization polling survives a transient provider outage', async () => {
  let pollCalls = 0;
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    async authorize() {
      return {
        authorizationUrl: new URL('https://connect.composio.dev/link/lk_retry'),
        authorizationRef: 'ca_poll_retry',
      };
    },
    async pollAuthorization() {
      pollCalls += 1;
      if (pollCalls === 1) {
        throw new ManagedProviderRequestError(
          'provider_unavailable',
          'temporary outage',
          {
            remoteCallCount: 1,
            providerToolCallCount: 0,
            capabilityToolDispatched: false,
          },
        );
      }
      return { status: 'active', accountRef: 'ca_poll_retry', toolkit: 'gmail' };
    },
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() {},
  };
  const fixture = harness(new FakeTransport(), {
    managedConnectionProviders: createManagedConnectionProviderRegistry([provider]),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const started = await fixture.app.request(
      'https://chickpea.example/admin/api/agents/agent_support/connections/managed/start',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'member', toolkit: 'gmail', access: 'read',
        }),
      },
    );
    assert.equal(started.status, 200, await started.clone().text());
    const cookie = started.headers.get('set-cookie')?.match(/^[^;]+/)?.[0];
    assert.ok(cookie);
    const poll = () => fixture.app.request(
      'https://chickpea.example/admin/api/agents/agent_support/connections/managed/poll',
      { method: 'POST', headers: { ...auth(), cookie }, body: '{}' },
    );

    const unavailable = await poll();
    assert.equal(unavailable.status, 503, await unavailable.clone().text());
    assert.deepEqual(await unavailable.json(), {
      error: 'managed_authorization_poll_unavailable',
      message: 'Managed sign-in could not be checked yet. Chickpea will keep trying.',
    });
    const connected = await poll();
    assert.equal(connected.status, 200, await connected.clone().text());
    assert.equal((await connected.json() as { status: string }).status, 'connected');
    assert.equal(pollCalls, 2);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Agent-owned MCP OAuth accounts start and complete against the account reference', async () => {
  let accountId = '';
  let startedInput: StartMcpOAuthInput | undefined;
  const fixture = harness(new FakeTransport(), {
    startMcpOAuth: async (input) => {
      startedInput = input;
      return {
        authorizationUrl: new URL('https://linear.example.test/oauth?state=opaque'),
        state: 'opaque',
      };
    },
    completeMcpOAuth: async () => ({
      ref: { agentId: accountId, connectionId: 'account' },
      ...(startedInput?.accountRevision !== undefined
        ? { accountRevision: startedInput.accountRevision }
        : {}),
      ...(startedInput?.oauthAttemptId ? { oauthAttemptId: startedInput.oauthAttemptId } : {}),
      ...(startedInput?.authorizationAuthority
        ? { authorizationAuthority: startedInput.authorizationAuthority }
        : {}),
      returnAgentId: 'agent_support',
    }),
    resolveMcpOAuthToken: async () => 'oauth-access-token',
    discoverMcp: async (input) => {
      assert.equal(input.headers.Authorization, 'Bearer oauth-access-token');
      return listedWithMore([{ name: 'search_issues' }, { name: 'create_issue' }]);
    },
    identifyMcp: async () => ({ workspaceName: 'Acme Linear', accountName: 'Owner' }),
  });
  const before = Date.now();
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const created = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'linear', label: 'Linear',
          allowedCapabilities: [],
          mcp: {
            id: 'linear', displayName: 'Linear', url: 'https://mcp.linear.app/mcp',
            transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
            lifecycleStatus: 'pending', statusText: '', discoveredTools: [], allowedTools: [],
            oauthScope: 'read write', presetId: 'linear',
          },
        }),
      },
    );
    assert.equal(created.status, 201, await created.clone().text());
    const createdBody = await created.json() as Record<string, any>;
    accountId = createdBody.account.id;
    assert.equal(createdBody.account.lifecycle, 'needs_attention');

    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/mcp/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());
    assert.deepEqual(startedInput?.ref, { agentId: accountId, connectionId: 'account' });
    assert.equal(startedInput?.returnAgentId, 'agent_support');
    assert.equal(typeof startedInput?.accountRevision, 'number');
    assert.match(
      startedInput?.oauthAttemptId ?? '',
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    const callback = await fixture.app.request(
      'http://localhost/oauth/callback?state=opaque&code=accepted',
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      callback.headers.get('location'),
      `/admin/agents/agent_support?oauth=connected&connection=${encodeURIComponent(accountId)}&lane=mcp`,
    );
    const account = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find((candidate) => candidate.id === accountId);
    assert.equal(account?.lifecycle, 'ready');
    assert.deepEqual(account?.identity, { workspaceName: 'Acme Linear', accountName: 'Owner' });
    assert.deepEqual(
      account?.policy.kind === 'mcp' ? account.policy.allowedTools : [],
      ['search_issues', 'create_issue'],
    );
    const { at, ...listed } = (account?.policy.kind === 'mcp' && account.policy.toolsListed) || { at: 0 };
    assert.ok(at >= before && at <= Date.now(), 'Admin\'s sign-in records when it listed the tools');
    assert.deepEqual(listed, { total: 70, more: true });

    const oauthKeys = mcpOAuthSettingKeys(connectionAccountOAuthRef(accountId));
    await Promise.all(oauthKeys.map((key, index) => fixture.settings.setSetting(key, `secret-${index}`)));
    const revoked = await fixture.app.request(
      `http://localhost/admin/api/connections/${accountId}/revoke`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(revoked.status, 200, await revoked.clone().text());
    assert.deepEqual(await fixture.settings.getSettings(oauthKeys), oauthKeys.map(() => undefined));
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST')).find((candidate) => candidate.id === accountId)?.lifecycle,
      'revoked',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

// R1: Admin's sign-in completion for a custom server had its own filter, so signing in again while the server
// briefly dropped a granted tool removed it from the grant for good.
test('signing in again to a custom MCP server from Admin keeps its grant, and a tool it drops comes back with no new choice', async () => {
  let accountId = '';
  let startedInput: StartMcpOAuthInput | undefined;
  let serving = [{ name: 'drift_alpha' }, { name: 'drift_beta' }];
  const granted: Array<readonly string[] | undefined> = [];
  const fixture = harness(new FakeTransport(), {
    startMcpOAuth: async (input) => {
      startedInput = input;
      return { authorizationUrl: new URL('https://drift.example.test/oauth?state=opaque'), state: 'opaque' };
    },
    completeMcpOAuth: async () => ({
      ref: { agentId: accountId, connectionId: 'account' },
      ...(startedInput?.accountRevision !== undefined ? { accountRevision: startedInput.accountRevision } : {}),
      ...(startedInput?.oauthAttemptId ? { oauthAttemptId: startedInput.oauthAttemptId } : {}),
      ...(startedInput?.authorizationAuthority ? { authorizationAuthority: startedInput.authorizationAuthority } : {}),
      returnAgentId: 'agent_support',
    }),
    resolveMcpOAuthToken: async () => 'oauth-access-token',
    discoverMcp: async (input) => {
      granted.push(input.grantedTools);
      return listedTools(serving);
    },
    identifyMcp: async () => undefined,
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const created = await postConnection(fixture.app, {
      providerId: 'drift', label: 'Drift',
      mcp: customMcpServer({ id: 'drift', displayName: 'Drift', url: 'https://mcp.drift.example/mcp', authMode: 'oauth', discoveredTools: [], allowedTools: [] }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    accountId = (await created.json() as { account: ConnectionAccount }).account.id;
    const signIn = async () => {
      const started = await fixture.app.request(
        `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/mcp/start`,
        { method: 'POST', headers: auth(), body: '{}' },
      );
      assert.equal(started.status, 200, await started.clone().text());
      const callback = await fixture.app.request('http://localhost/oauth/callback?state=opaque&code=accepted');
      assert.equal(callback.status, 303, await callback.clone().text());
      const stored = await storedAccount(fixture, accountId);
      assert.equal(stored.lifecycle, 'ready');
      assert.ok(stored.policy.kind === 'mcp');
      return stored.policy;
    };
    const choose = async (allowedTools: string[]) => fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/mcp/tools`,
      { method: 'PUT', headers: auth(), body: JSON.stringify({ expectedRevision: (await storedAccount(fixture, accountId)).revision, allowedTools }) },
    );

    assert.deepEqual((await signIn()).allowedTools, [], 'a first sign-in grants nothing until the person chooses');
    assert.equal((await choose(['drift_alpha', 'drift_beta'])).status, 200);

    serving = [{ name: 'drift_alpha' }, { name: 'drift_delta' }];
    const v2 = await signIn();
    assert.deepEqual(v2.allowedTools, ['drift_alpha', 'drift_beta'], 'signing in while drift_beta is gone keeps it');
    assert.deepEqual(v2.discoveredTools.map(({ name }) => name), ['drift_alpha', 'drift_delta']);
    assert.deepEqual(granted.at(-1), ['drift_alpha', 'drift_beta'], 'the listing is told what is granted');
    const kept = await choose(['drift_alpha', 'drift_beta', 'drift_delta']);
    assert.equal(kept.status, 200, await kept.clone().text());
    assert.equal((await choose(['drift_alpha', 'drift_gamma'])).status, 400, 'a tool neither listed nor granted is refused');

    serving = [{ name: 'drift_alpha' }, { name: 'drift_beta' }];
    const v1 = await signIn();
    assert.deepEqual(v1.allowedTools, ['drift_alpha', 'drift_beta', 'drift_delta']);
    assert.deepEqual(v1.discoveredTools.map(({ name }) => name), ['drift_alpha', 'drift_beta']);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an MCP OAuth account whose server URL is a bare origin signs in and resolves its token', async () => {
  const issuer = 'https://auth.example.test';
  const oauthFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    switch (request.url) {
      case 'https://mcp.example.test/.well-known/oauth-protected-resource':
        return Response.json({ resource: 'https://mcp.example.test', authorization_servers: [issuer] });
      case `${issuer}/.well-known/oauth-authorization-server`:
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        });
      case `${issuer}/register`:
        return Response.json({ ...await request.json() as Record<string, unknown>, client_id: 'registered-client' });
      case `${issuer}/token`:
        return Response.json({
          access_token: 'bare-origin-access', refresh_token: 'refresh', token_type: 'Bearer', expires_in: 3_600,
        });
    }
    throw new Error(`Unexpected OAuth request ${request.method} ${request.url}`);
  };
  let discoveryAuthorization: string | undefined;
  const fixture = harness(new FakeTransport(), {
    oauthFetch,
    discoverMcp: async (input) => {
      discoveryAuthorization = input.headers.Authorization;
      return listedTools([{ name: 'search_logs' }]);
    },
    identifyMcp: async () => undefined,
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const created = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'logs', label: 'Logs',
          allowedCapabilities: [],
          mcp: {
            id: 'logs', displayName: 'Logs', url: 'https://mcp.example.test',
            transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
            lifecycleStatus: 'pending', statusText: '', discoveredTools: [{ name: 'search_logs' }],
            allowedTools: ['search_logs'],
          },
        }),
      },
    );
    assert.equal(created.status, 201, await created.clone().text());
    const accountId = ((await created.json()) as Record<string, any>).account.id as string;

    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/mcp/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());
    const authorizationUrl = new URL(
      ((await started.json()) as { authorizationUrl: string }).authorizationUrl,
    );
    assert.equal(authorizationUrl.origin + authorizationUrl.pathname, `${issuer}/authorize`);

    const callback = await fixture.app.request(
      `http://localhost/oauth/callback?state=${encodeURIComponent(authorizationUrl.searchParams.get('state')!)}&code=accepted`,
    );
    assert.equal(
      callback.headers.get('location'),
      `/admin/agents/agent_support?oauth=connected&connection=${encodeURIComponent(accountId)}&lane=mcp`,
    );
    assert.equal(discoveryAuthorization, 'Bearer bare-origin-access');
    const account = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find((candidate) => candidate.id === accountId)!;
    assert.equal(account.lifecycle, 'ready');
    assert.equal(account.policy.kind === 'mcp' ? account.policy.url : undefined, 'https://mcp.example.test/');
    assert.equal(await resolveMcpOAuthAccessToken(
      { ref: connectionAccountOAuthRef(accountId), serverUrl: 'https://mcp.example.test' },
      { settings: fixture.settings, fetchFn: oauthFetch },
    ), 'bare-origin-access');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('cancelling a ready account reconnect requires attention and pauses dependent schedules', async () => {
  const oauthFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === 'https://mcp.linear.app/.well-known/oauth-protected-resource/mcp') {
      return Response.json({
        resource: 'https://mcp.linear.app/mcp',
        authorization_servers: ['https://auth.example.test'],
      });
    }
    if (request.url === 'https://auth.example.test/.well-known/oauth-authorization-server') {
      return Response.json({
        issuer: 'https://auth.example.test',
        authorization_endpoint: 'https://auth.example.test/authorize',
        token_endpoint: 'https://auth.example.test/token',
        registration_endpoint: 'https://auth.example.test/register',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (request.url === 'https://auth.example.test/register') {
      return Response.json({
        ...await request.json() as Record<string, unknown>,
        client_id: 'registered-client',
      });
    }
    throw new Error(`Unexpected OAuth request ${request.method} ${request.url}`);
  };
  const fixture = harness(new FakeTransport(), { oauthFetch });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const created = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'linear', label: 'Linear',
          allowedCapabilities: [],
          mcp: {
            id: 'linear', displayName: 'Linear', url: 'https://mcp.linear.app/mcp',
            transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
            lifecycleStatus: 'pending', statusText: '', discoveredTools: [{ name: 'search_issues' }],
            allowedTools: ['search_issues'], oauthScope: 'read', presetId: 'linear',
          },
        }),
      },
    );
    const accountId = ((await created.json()) as Record<string, any>).account.id as string;
    const createdAccount = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find((account) => account.id === accountId)!;
    await fixture.store.putConnectionAccount({
      ...createdAccount, lifecycle: 'ready',
      identity: { workspaceName: 'Acme Linear', accountName: 'Owner' },
    }, createdAccount.revision, 'system');
    await fixture.store.putAgentScheduleReference({
      scheduleId: 'schedule_linear_digest', agentId: 'agent_support', workspaceId: 'T_TEST',
      channelId: 'C_SUPPORT', createdByMembershipId: 'membership_test_owner',
      runsAsMembershipId: 'membership_test_owner', authorityReceiptId: 'schedule_authority_owner',
      requiredConnectionAccountIds: [accountId], state: 'active',
    }, undefined, 'system');

    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/mcp/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());
    const firstAuthorizationUrl = new URL(
      ((await started.json()) as { authorizationUrl: string }).authorizationUrl,
    );
    const firstAttempt = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find((account) => account.id === accountId)!;
    const restarted = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/mcp/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(restarted.status, 200, await restarted.clone().text());
    const authorizationUrl = new URL(
      ((await restarted.json()) as { authorizationUrl: string }).authorizationUrl,
    );
    const pending = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find((account) => account.id === accountId)!;
    assert.equal(pending.lifecycle, 'pending');
    assert.notEqual(pending.revision, firstAttempt.revision);
    assert.notEqual(
      pending.policy.kind === 'mcp' ? pending.policy.oauthAttemptId : undefined,
      firstAttempt.policy.kind === 'mcp' ? firstAttempt.policy.oauthAttemptId : undefined,
    );
    assert.equal((await fixture.store.listAgentScheduleReferences('agent_support'))[0]?.state, 'active');

    const staleCallback = await fixture.app.request(
      `http://localhost/oauth/callback?error=access_denied&state=${encodeURIComponent(firstAuthorizationUrl.searchParams.get('state')!)}`,
    );
    assert.equal(staleCallback.status, 400, await staleCallback.clone().text());
    const afterStale = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find((account) => account.id === accountId)!;
    assert.equal(afterStale.revision, pending.revision);
    assert.equal(afterStale.lifecycle, 'pending');
    assert.equal(
      afterStale.policy.kind === 'mcp' ? afterStale.policy.oauthAttemptId : undefined,
      pending.policy.kind === 'mcp' ? pending.policy.oauthAttemptId : undefined,
    );
    assert.equal((await fixture.store.listAgentScheduleReferences('agent_support'))[0]?.state, 'active');

    const callback = await fixture.app.request(
      `http://localhost/oauth/callback?error=access_denied&state=${encodeURIComponent(authorizationUrl.searchParams.get('state')!)}`,
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      callback.headers.get('location'),
      `/admin/agents/agent_support?oauth=cancelled&connection=${encodeURIComponent(accountId)}&lane=mcp`,
    );
    const cancelled = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find((account) => account.id === accountId)!;
    assert.equal(cancelled.lifecycle, 'needs_attention');
    assert.equal(cancelled.identity, undefined);
    const schedule = (await fixture.store.listAgentScheduleReferences('agent_support'))[0];
    assert.equal(schedule?.state, 'needs_attention');
    assert.deepEqual(schedule?.connectionPauseAccountIds, [accountId]);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('revoking during Agent-owned MCP OAuth verification cannot reactivate the account', async () => {
  let accountId = '';
  let startedAuthority: StartMcpOAuthInput['authorizationAuthority'];
  let releaseDiscovery: (() => void) | undefined;
  let markDiscoveryStarted: (() => void) | undefined;
  const discoveryStarted = new Promise<void>((resolve) => { markDiscoveryStarted = resolve; });
  const discoveryReleased = new Promise<void>((resolve) => { releaseDiscovery = resolve; });
  const fixture = harness(new FakeTransport(), {
    startMcpOAuth: async (input) => {
      startedAuthority = input.authorizationAuthority;
      return {
        authorizationUrl: new URL('https://linear.example.test/oauth?state=opaque'),
        state: 'opaque',
      };
    },
    completeMcpOAuth: async () => ({
      ref: { agentId: accountId, connectionId: 'account' },
      returnAgentId: 'agent_support',
      ...(startedAuthority ? { authorizationAuthority: startedAuthority } : {}),
    }),
    resolveMcpOAuthToken: async () => 'oauth-access-token',
    discoverMcp: async () => {
      markDiscoveryStarted?.();
      await discoveryReleased;
      return listedTools([{ name: 'search_issues' }]);
    },
    identifyMcp: async () => ({ workspaceName: 'Acme Linear', accountName: 'Owner' }),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const created = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'linear', label: 'Linear',
          allowedCapabilities: [],
          mcp: {
            id: 'linear', displayName: 'Linear', url: 'https://mcp.linear.app/mcp',
            transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
            lifecycleStatus: 'pending', statusText: '', discoveredTools: [], allowedTools: [],
            oauthScope: 'read write', presetId: 'linear',
          },
        }),
      },
    );
    accountId = ((await created.json()) as Record<string, any>).account.id;
    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/mcp/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());

    const callbackPromise = fixture.app.request(
      'http://localhost/oauth/callback?state=opaque&code=accepted',
    );
    await discoveryStarted;
    const revoked = await fixture.app.request(
      `http://localhost/admin/api/connections/${accountId}/revoke`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(revoked.status, 200, await revoked.clone().text());
    releaseDiscovery?.();

    const callback = await callbackPromise;
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      callback.headers.get('location'),
      `/admin/agents/agent_support?oauth=verification_failed&connection=${encodeURIComponent(accountId)}&lane=mcp`,
    );
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST')).find((candidate) => candidate.id === accountId)?.lifecycle,
      'revoked',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Agent-owned API OAuth accounts return to the initiating Agent and become ready', async () => {
  let accountId = '';
  let startedInput: Parameters<typeof startApiOAuthAuthorization>[0] | undefined;
  const fixture = harness(new FakeTransport(), {
    startApiOAuth: async (input) => {
      startedInput = input;
      return {
        authorizationUrl: new URL('https://accounts.google.com/o/oauth2/v2/auth?state=opaque'),
        state: 'opaque',
      };
    },
    completeApiOAuth: async (_input, dependencies) => ({
      ref: { agentId: accountId, connectionId: 'account' },
      provider: 'google',
      clientBinding: await storedApiOAuthClientBinding(
        dependencies.settings,
        { agentId: accountId, connectionId: 'account' },
      ),
      identity: { accountName: 'operator@acme.test' },
      ...(startedInput?.accountRevision !== undefined
        ? { accountRevision: startedInput.accountRevision }
        : {}),
      ...(startedInput?.oauthAttemptId ? { oauthAttemptId: startedInput.oauthAttemptId } : {}),
      ...(startedInput?.authorizationAuthority
        ? { authorizationAuthority: startedInput.authorizationAuthority }
        : {}),
      returnAgentId: 'agent_support',
    }),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const created = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'google', label: 'Work Gmail',
          allowedCapabilities: [],
          api: {
            id: 'google-workspace', displayName: 'Work Gmail',
            allowedHosts: ['gmail.googleapis.com'], pathPrefixes: ['/gmail/v1/users/me'],
            headerName: 'Authorization', headerValuePrefix: 'Bearer ',
            allowedMethods: ['GET', 'HEAD'], enabled: true,
            authMode: 'oauth', oauthProvider: 'google',
            oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
            oauthAppType: 'external', lifecycleStatus: 'pending', statusText: '',
            presetId: 'google-workspace',
          },
        }),
      },
    );
    assert.equal(created.status, 201, await created.clone().text());
    accountId = ((await created.json()) as Record<string, any>).account.id;

    await fixture.store.updateAgent('agent_support', { creatorMembershipId: 'another_creator' }, undefined, 'system');
    await (await import('./fixtures/engine-binding.ts')).enroll(fixture.store, 'agent_support');
    const client = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/api/client`,
      {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({
          provider: 'google', clientId: 'google-client-id', clientSecret: 'google-client-secret',
        }),
      },
    );
    assert.equal(client.status, 200, await client.clone().text());
    assert.equal((await fixture.store.getAgentFunding('agent_support')).kind, 'unavailable');
    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/api/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());
    assert.deepEqual(startedInput?.ref, { agentId: accountId, connectionId: 'account' });
    assert.equal(startedInput?.provider, 'google');
    assert.deepEqual(startedInput?.scopes, ['https://www.googleapis.com/auth/gmail.readonly']);
    assert.equal(startedInput?.returnAgentId, 'agent_support');
    assert.equal(typeof startedInput?.accountRevision, 'number');
    assert.match(
      startedInput?.oauthAttemptId ?? '',
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    const callback = await fixture.app.request(
      'http://localhost/oauth/api/callback?state=opaque&code=accepted',
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      callback.headers.get('location'),
      `/admin/agents/agent_support?oauth=connected&connection=${encodeURIComponent(accountId)}&lane=api`,
    );
    const account = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find((candidate) => candidate.id === accountId);
    assert.equal(account?.lifecycle, 'ready');
    assert.deepEqual(account?.identity, { accountName: 'operator@acme.test' });
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a system-suspended sole Owner cannot exchange an API account callback', async () => {
  let accessStatus: 'active' | 'suspended' = 'active';
  let accountId = '';
  let providerExchanges = 0;
  let startedAuthority: Parameters<typeof startApiOAuthAuthorization>[0]['authorizationAuthority'];
  const liveIdentity = {
    ...identity(),
    getOrganization: async () => ({
      id: 'org_oss', displayName: 'Acme', slackTeamId: 'T_TEST',
      authMode: 'slack_active' as const, canonicalAdminOrigin: 'http://localhost',
      createdAt: 1, updatedAt: 1,
    }),
    getAuthControl: async () => ({
      installationId: 'installation_test', authMode: 'slack_active' as const,
      healthGate: 'normal' as const, canonicalAdminOrigin: 'http://localhost',
      betterAuthOrganizationId: 'better_auth_org_test', revision: 1,
      createdAt: 1, updatedAt: 1,
    }),
    getMembershipAccessOverlay: async (id: string) => id === 'membership_test_owner'
      ? {
          membershipId: id, organizationId: 'org_oss', accessStatus,
          membershipVersion: 1, createdAt: 1, updatedAt: 1,
        }
      : undefined,
  } as unknown as IdentityStore;
  const fixture = harness(new FakeTransport(), {
    identity: liveIdentity,
    startApiOAuth: async (input) => {
      startedAuthority = input.authorizationAuthority;
      return {
        authorizationUrl: new URL('https://accounts.google.com/o/oauth2/v2/auth?state=opaque'),
        state: 'opaque',
      };
    },
    completeApiOAuth: async (_input, dependencies) => {
      const ref = { agentId: accountId, connectionId: 'account' };
      if (!startedAuthority ||
          !(await dependencies.validateAuthorization?.(startedAuthority, ref))) {
        throw new ApiOAuthError('authorization_expired', 'initiating authority expired', {
          callbackContext: { ref, returnAgentId: 'agent_support' },
        });
      }
      providerExchanges += 1;
      return {
        ref,
        provider: 'google' as const,
        clientBinding: 'A'.repeat(43),
        identity: { accountName: 'owner@acme.test' },
        returnAgentId: 'agent_support',
        authorizationAuthority: startedAuthority,
      };
    },
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const created = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'google', label: 'Work Gmail',
          allowedCapabilities: [],
          api: {
            id: 'google-workspace', displayName: 'Work Gmail',
            allowedHosts: ['gmail.googleapis.com'], pathPrefixes: ['/gmail/v1/users/me'],
            headerName: 'Authorization', headerValuePrefix: 'Bearer ',
            allowedMethods: ['GET', 'HEAD'], enabled: true, authMode: 'oauth',
            oauthProvider: 'google',
            oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
            oauthAppType: 'external', lifecycleStatus: 'pending', statusText: '',
          },
        }),
      },
    );
    assert.equal(created.status, 201, await created.clone().text());
    accountId = ((await created.json()) as Record<string, any>).account.id as string;
    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/api/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());
    accessStatus = 'suspended';

    const callback = await fixture.app.request(
      'http://localhost/oauth/api/callback?state=opaque&code=accepted',
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      callback.headers.get('location'),
      `/admin/agents/agent_support?oauth=failed&connection=${encodeURIComponent(accountId)}&lane=api`,
    );
    assert.equal(providerExchanges, 0);
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST'))
        .find((candidate) => candidate.id === accountId)?.lifecycle,
      'pending',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a system-suspended sole Owner cannot exchange an MCP account callback', async () => {
  let accessStatus: 'active' | 'suspended' = 'active';
  let accountId = '';
  let startedAuthority: StartMcpOAuthInput['authorizationAuthority'];
  let providerExchanges = 0;
  let discoveryCalls = 0;
  const liveIdentity = {
    ...identity(),
    getOrganization: async () => ({
      id: 'org_oss', displayName: 'Acme', slackTeamId: 'T_TEST',
      authMode: 'slack_active' as const, canonicalAdminOrigin: 'http://localhost',
      createdAt: 1, updatedAt: 1,
    }),
    getAuthControl: async () => ({
      installationId: 'installation_test', authMode: 'slack_active' as const,
      healthGate: 'normal' as const, canonicalAdminOrigin: 'http://localhost',
      betterAuthOrganizationId: 'better_auth_org_test', revision: 1,
      createdAt: 1, updatedAt: 1,
    }),
    getMembership: async (id: string) => id === 'membership_test_owner'
      ? {
          id,
          organizationId: 'org_oss',
          userId: 'user_test_owner',
          role: 'owner' as const,
          status: 'active' as const,
          createdAt: 1,
          updatedAt: 1,
        }
      : undefined,
    getMembershipAccessOverlay: async (id: string) => id === 'membership_test_owner'
      ? {
          membershipId: id, organizationId: 'org_oss', accessStatus,
          membershipVersion: 1, createdAt: 1, updatedAt: 1,
        }
      : undefined,
  } as unknown as IdentityStore;
  const fixture = harness(new FakeTransport(), {
    identity: liveIdentity,
    startMcpOAuth: async (input) => {
      startedAuthority = input.authorizationAuthority;
      return {
        authorizationUrl: new URL('https://linear.example.test/oauth?state=opaque'),
        state: 'opaque',
      };
    },
    completeMcpOAuth: async (_input, dependencies) => {
      const ref = { agentId: accountId, connectionId: 'account' };
      if (!startedAuthority ||
          !(await dependencies.validateAuthorization?.(startedAuthority, ref))) {
        throw new McpOAuthError('authorization_expired', 'initiating authority expired', {
          callbackContext: { ref, returnAgentId: 'agent_support' },
        });
      }
      providerExchanges += 1;
      return {
        ref,
        returnAgentId: 'agent_support',
        authorizationAuthority: startedAuthority,
      };
    },
    resolveMcpOAuthToken: async () => 'oauth-access-token',
    discoverMcp: async () => {
      discoveryCalls += 1;
      return listedTools([{ name: 'search_issues' }]);
    },
    identifyMcp: async () => ({ workspaceName: 'Acme Linear' }),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const created = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'linear', label: 'Linear',
          allowedCapabilities: [],
          mcp: {
            id: 'linear', displayName: 'Linear', url: 'https://mcp.linear.app/mcp',
            transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
            lifecycleStatus: 'pending', statusText: '', discoveredTools: [], allowedTools: [],
          },
        }),
      },
    );
    accountId = ((await created.json()) as Record<string, any>).account.id as string;
    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/mcp/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());
    assert.equal(startedAuthority?.ownerKind, 'team');
    accessStatus = 'suspended';

    const callback = await fixture.app.request(
      'http://localhost/oauth/callback?state=opaque&code=accepted',
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      callback.headers.get('location'),
      `/admin/agents/agent_support?oauth=failed&connection=${encodeURIComponent(accountId)}&lane=mcp`,
    );
    assert.equal(providerExchanges, 0);
    assert.equal(discoveryCalls, 0);
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST'))
        .find((candidate) => candidate.id === accountId)?.lifecycle,
      'pending',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a current Member can finish OAuth for their personal Agent account', async () => {
  const memberPrincipal: AuthPrincipal = {
    userId: 'user_test_owner', membershipId: 'membership_test_owner',
    organizationId: 'org_oss', role: 'member', authenticatorKind: 'test_slack_session',
    credentialId: 'session_personal_oauth', correlationId: 'personal_oauth', machine: false,
  };
  const liveIdentity = {
    ...identity(),
    getOrganization: async () => ({
      id: 'org_oss', displayName: 'Acme', slackTeamId: 'T_TEST',
      authMode: 'slack_active' as const, canonicalAdminOrigin: 'http://localhost',
      createdAt: 1, updatedAt: 1,
    }),
    getAuthControl: async () => ({
      installationId: 'installation_test', authMode: 'slack_active' as const,
      healthGate: 'normal' as const, canonicalAdminOrigin: 'http://localhost',
      betterAuthOrganizationId: 'better_auth_org_test', revision: 1,
      createdAt: 1, updatedAt: 1,
    }),
    getMembership: async (id: string) => id === memberPrincipal.membershipId
      ? {
          id, organizationId: 'org_oss', userId: memberPrincipal.userId,
          role: 'member' as const, status: 'active' as const, createdAt: 1, updatedAt: 1,
        }
      : undefined,
  } as unknown as IdentityStore;
  let accountId = '';
  let startedAuthority: Parameters<typeof startApiOAuthAuthorization>[0]['authorizationAuthority'];
  const fixture = harness(new FakeTransport(), {
    identity: liveIdentity,
    startApiOAuth: async (input) => {
      startedAuthority = input.authorizationAuthority;
      return {
        authorizationUrl: new URL('https://accounts.google.com/o/oauth2/v2/auth?state=opaque'),
        state: 'opaque',
      };
    },
    completeApiOAuth: async (_input, dependencies) => ({
      ref: { agentId: accountId, connectionId: 'account' }, provider: 'google',
      clientBinding: await storedApiOAuthClientBinding(
        dependencies.settings,
        { agentId: accountId, connectionId: 'account' },
      ),
      identity: { accountName: 'member@acme.test' }, returnAgentId: 'agent_support',
      ...(startedAuthority ? { authorizationAuthority: startedAuthority } : {}),
    }),
  }, {}, memberPrincipal);
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const created = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'member', providerId: 'google', label: 'My Gmail',
          allowedCapabilities: [],
          api: {
            id: 'google-workspace', displayName: 'My Gmail',
            allowedHosts: ['gmail.googleapis.com'], pathPrefixes: ['/gmail/v1/users/me'],
            headerName: 'Authorization', headerValuePrefix: 'Bearer ',
            allowedMethods: ['GET', 'HEAD'], enabled: true, authMode: 'oauth',
            oauthProvider: 'google',
            oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
            oauthAppType: 'external', lifecycleStatus: 'pending', statusText: '',
          },
        }),
      },
    );
    assert.equal(created.status, 201, await created.clone().text());
    accountId = ((await created.json()) as Record<string, any>).account.id as string;
    const client = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/api/client`,
      {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({
          provider: 'google', clientId: 'google-client-id', clientSecret: 'google-client-secret',
        }),
      },
    );
    assert.equal(client.status, 200, await client.clone().text());
    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/api/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());
    assert.equal(startedAuthority?.ownerKind, 'member');

    const callback = await fixture.app.request(
      'http://localhost/oauth/api/callback?state=opaque&code=accepted',
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST'))
        .find((candidate) => candidate.id === accountId)?.lifecycle,
      'ready',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a current Agent editor can finish a legacy MCP OAuth callback', async () => {
  let startedInput: StartMcpOAuthInput | undefined;
  const fixture = harness(new FakeTransport(), {
    startMcpOAuth: async (input) => {
      startedInput = input;
      return {
        authorizationUrl: new URL('https://mcp.example.test/oauth?state=opaque'),
        state: 'opaque',
      };
    },
    completeMcpOAuth: async () => ({
      ref: startedInput!.ref,
      ...(startedInput?.authorizationAuthority
        ? { authorizationAuthority: startedInput.authorizationAuthority }
        : {}),
    }),
    resolveMcpOAuthToken: async () => 'oauth-access-token',
    discoverMcp: async () => listedTools([{ name: 'search' }]),
    identifyMcp: async () => ({ workspaceName: 'Current workspace' }),
  });
  try {
    await createAgent(fixture.app);
    const agent = await fixture.store.getAgent('agent_support');
    const configured = await fixture.store.updateAgent('agent_support', {
      mcpServers: [{
        id: 'legacy-mcp', displayName: 'Legacy MCP', url: 'https://mcp.example.test/rpc',
        transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
        lifecycleStatus: 'pending', statusText: 'Not connected', discoveredTools: [],
        allowedTools: [],
      }],
    }, agent.revision, 'system');

    const started = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/mcp/oauth/legacy-mcp/start',
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());
    assert.equal(startedInput?.authorizationAuthority?.ownerKind, 'legacy_agent');
    assert.equal(
      startedInput?.ref.credentialRef,
      configured.mcpServers[0]?.credentialRef,
    );

    const callback = await fixture.app.request(
      'http://localhost/oauth/callback?state=opaque&code=accepted',
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      callback.headers.get('location'),
      '/admin/agents/agent_support?oauth=connected&connection=legacy-mcp',
    );
    const current = (await fixture.store.getAgent('agent_support')).mcpServers[0];
    assert.equal(current?.lifecycleStatus, 'ready');
    assert.deepEqual(current?.allowedTools, ['search']);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a former Agent editor cannot finish a legacy API OAuth callback', async () => {
  let liveRole: 'owner' | 'member' = 'owner';
  let startedAuthority: Parameters<typeof startApiOAuthAuthorization>[0]['authorizationAuthority'];
  const liveIdentity = {
    ...identity(),
    getOrganization: async () => ({
      id: 'org_oss', displayName: 'Acme', slackTeamId: 'T_TEST',
      authMode: 'slack_active' as const, canonicalAdminOrigin: 'http://localhost',
      createdAt: 1, updatedAt: 1,
    }),
    getAuthControl: async () => ({
      installationId: 'installation_test', authMode: 'slack_active' as const,
      healthGate: 'normal' as const, canonicalAdminOrigin: 'http://localhost',
      betterAuthOrganizationId: 'better_auth_org_test', revision: 1,
      createdAt: 1, updatedAt: 1,
    }),
    getMembership: async (id: string) => id === 'membership_test_owner'
      ? {
          id,
          organizationId: 'org_oss',
          userId: 'user_test_owner',
          role: liveRole,
          status: 'active' as const,
          createdAt: 1,
          updatedAt: 1,
        }
      : undefined,
  } as unknown as IdentityStore;
  const fixture = harness(new FakeTransport(), {
    identity: liveIdentity,
    startApiOAuth: async (input) => {
      startedAuthority = input.authorizationAuthority;
      return {
        authorizationUrl: new URL('https://accounts.google.com/o/oauth2/v2/auth?state=opaque'),
        state: 'opaque',
      };
    },
    completeApiOAuth: async () => ({
      ref: { agentId: 'agent_support', connectionId: 'google-workspace' },
      provider: 'google',
      clientBinding: 'A'.repeat(43),
      identity: { accountName: 'former-editor@acme.test' },
      ...(startedAuthority ? { authorizationAuthority: startedAuthority } : {}),
    }),
  });
  try {
    await createAgent(fixture.app);
    const agent = await fixture.store.getAgent('agent_support');
    await fixture.store.updateAgent('agent_support', {
      apiConnections: [{
        id: 'google-workspace', displayName: 'Google Workspace',
        allowedHosts: ['gmail.googleapis.com'], pathPrefixes: ['/gmail/v1/users/me'],
        headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET', 'HEAD'],
        enabled: true, authMode: 'oauth', oauthProvider: 'google',
        oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        oauthAppType: 'external', lifecycleStatus: 'pending', statusText: 'Not connected',
      }],
    }, agent.revision, 'system');
    const started = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/api-connections/oauth/google-workspace/start',
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());
    assert.equal(startedAuthority?.ownerKind, 'legacy_agent');
    const afterStart = await fixture.store.getAgent('agent_support');
    await fixture.store.updateAgent('agent_support', {
      creatorMembershipId: 'membership_other',
      editPolicy: 'creator_and_admins',
    }, afterStart.revision, 'system');
    liveRole = 'member';

    const callback = await fixture.app.request(
      'http://localhost/oauth/api/callback?state=opaque&code=accepted',
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      callback.headers.get('location'),
      '/admin/agents/agent_support?oauth=failed&connection=google-workspace&lane=api',
    );
    const current = (await fixture.store.getAgent('agent_support')).apiConnections[0];
    assert.equal(current?.lifecycleStatus, 'pending');
    assert.equal(current?.identity, undefined);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Agent-owned OAuth exchange failures return to the initiating Agent', async () => {
  const mcpRef = { agentId: 'connection_linear_failed', connectionId: 'account' };
  const apiRef = { agentId: 'connection_google_failed', connectionId: 'account' };
  const fixture = harness(new FakeTransport(), {
    completeMcpOAuth: async () => {
      throw new McpOAuthError('oauth_unavailable', 'exchange failed', {
        callbackContext: { ref: mcpRef, returnAgentId: 'agent_support' },
      });
    },
    completeApiOAuth: async () => {
      throw new ApiOAuthError('oauth_unavailable', 'exchange failed', {
        callbackContext: { ref: apiRef, returnAgentId: 'agent_support' },
      });
    },
  });
  try {
    const mcpCallback = await fixture.app.request(
      'http://localhost/oauth/callback?state=opaque&code=rejected',
    );
    assert.equal(mcpCallback.status, 303, await mcpCallback.clone().text());
    assert.equal(
      mcpCallback.headers.get('location'),
      '/admin/agents/agent_support?oauth=failed&connection=connection_linear_failed&lane=mcp',
    );

    const apiCallback = await fixture.app.request(
      'http://localhost/oauth/api/callback?state=opaque&code=rejected',
    );
    assert.equal(apiCallback.status, 303, await apiCallback.clone().text());
    assert.equal(
      apiCallback.headers.get('location'),
      '/admin/agents/agent_support?oauth=failed&connection=connection_google_failed&lane=api',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('revoking an Agent-owned API OAuth account deletes its client and token settings', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    const created = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'google', label: 'Work Gmail',
          allowedCapabilities: [],
          api: {
            id: 'google-workspace', displayName: 'Work Gmail',
            allowedHosts: ['gmail.googleapis.com'], pathPrefixes: ['/gmail/v1/users/me'],
            headerName: 'Authorization', headerValuePrefix: 'Bearer ',
            allowedMethods: ['GET', 'HEAD'], enabled: true,
            authMode: 'oauth', oauthProvider: 'google',
            oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
            oauthAppType: 'external', lifecycleStatus: 'pending', statusText: '',
            presetId: 'google-workspace',
          },
        }),
      },
    );
    assert.equal(created.status, 201, await created.clone().text());
    const accountId = ((await created.json()) as Record<string, any>).account.id as string;
    const oauthKeys = apiOAuthSettingKeys(connectionAccountOAuthRef(accountId));
    await Promise.all(oauthKeys.map((key, index) => fixture.settings.setSetting(key, `secret-${index}`)));

    const revoked = await fixture.app.request(
      `http://localhost/admin/api/connections/${accountId}/revoke`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(revoked.status, 200, await revoked.clone().text());
    assert.deepEqual(await fixture.settings.getSettings(oauthKeys), oauthKeys.map(() => undefined));
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Channel use does not expose a non-editor Agent in Admin', async () => {
  const store = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  const identities = new SqliteIdentityStore(':memory:');
  const transport = new FakeTransport();
  try {
    const owner = await createSlackOwner(identities, {
      teamId: 'T_TEST', userId: 'U_OWNER', suffix: 'readonly-owner',
    });
    const member = await provisionSlackInteractionMember({
      identity: identities,
      slackTeamId: 'T_TEST',
      botUserId: 'U_BOT',
      user: {
        id: 'U_MEMBER', teamId: 'T_TEST', displayName: 'Member',
        email: 'member@example.test', deleted: false, bot: false, appUser: false,
        restricted: false, ultraRestricted: false, stranger: false,
      },
    });
    assert.ok(member.resolution);
    await store.createAgent({
      id: 'agent_readonly', name: 'Readonly', description: 'Visible in Support',
      instructions: 'Help.', enabled: true, lifecycle: 'active',
      creatorMembershipId: owner.membership.id, editPolicy: 'creator_and_admins',
      model: 'local-stub/readonly', skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    await store.putAgentChannelGrant({
      workspaceId: 'T_TEST', channelId: 'C_SUPPORT', agentId: 'agent_readonly',
      status: 'active', createdByMembershipId: owner.membership.id,
      channelLabel: 'support', channelIsPrivate: false,
    }, undefined, 'system');
    const principal: AuthPrincipal = {
      userId: member.resolution.user.id,
      membershipId: member.resolution.membership.id,
      organizationId: member.resolution.membership.organizationId,
      role: 'member', authenticatorKind: 'test_slack_session',
      credentialId: 'session_readonly', correlationId: 'request_readonly', machine: false,
    };
    const app = new Hono();
    app.route('/', createAdminRoutes({
      store, settings, slackTransport: transport,
      knownProviders: new Set(['local-stub']),
      ...testAdminAuthority(TOKEN, undefined, identities, principal),
    }));

    const list = await app.request('http://localhost/admin/api/agents', { headers: auth() });
    assert.equal(list.status, 200, await list.clone().text());
    const listed = (await list.json() as Record<string, any>).agents;
    assert.equal(listed.some((agent: Record<string, any>) => agent.id === 'agent_readonly'), false);

    const detail = await app.request('http://localhost/admin/api/agents/agent_readonly', { headers: auth() });
    assert.equal(detail.status, 404, await detail.clone().text());
  } finally {
    identities.close();
    settings.close();
    store.close();
  }
});

test('Agent detail projects the live categorical DM audience without a roster', async () => {
  const transport = new FakeTransport();
  const fixture = harness(transport);
  try {
    const selected = await fixture.store.createAgent({
      id: 'agent_audience', name: 'Audience', instructions: 'Help.', enabled: true,
      lifecycle: 'active', creatorMembershipId: 'membership_test_owner',
      editPolicy: 'creator_and_admins', model: 'local-stub/audience', skills: [],
      mcpServers: [], apiConnections: [], repositories: [],
    });
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', transportMode: 'direct', defaultAgentId: selected.id,
    });
    const listResponse = await fixture.app.request(
      'http://localhost/admin/api/agents',
      { headers: auth() },
    );
    assert.equal(listResponse.status, 200, await listResponse.clone().text());
    const listedAgent = (await listResponse.json() as Record<string, any>).agents.find(
      (candidate: Record<string, unknown>) => candidate.id === selected.id,
    );
    assert.ok(listedAgent);
    assert.equal('privateUseAudience' in listedAgent.whereItWorks, false);

    const audience = async () => {
      const response = await fixture.app.request(
        `http://localhost/admin/api/agents/${selected.id}`,
        { headers: auth() },
      );
      assert.equal(response.status, 200, await response.clone().text());
      const body = await response.json() as Record<string, any>;
      assert.equal('members' in body.agent.whereItWorks, false);
      assert.equal('memberCount' in body.agent.whereItWorks, false);
      return body.agent.whereItWorks.privateUseAudience as string;
    };

    assert.equal(await audience(), 'creator_only', 'an Agent stored without the setting');
    await fixture.store.updateAgent(selected.id, { unplacedDmAccess: 'creator_and_admins' }, selected.revision, 'system');
    assert.equal(await audience(), 'creator_and_admins');
    await fixture.store.putAgentChannelGrant({
      workspaceId: 'T_TEST', channelId: 'C_SUPPORT', agentId: selected.id,
      status: 'active', createdByMembershipId: 'membership_test_owner',
      channelLabel: 'support', channelIsPrivate: false,
    }, undefined, 'system');
    transport.channel = {
      id: 'C_SUPPORT', name: 'support', private: false, member: true, archived: false,
    };
    assert.equal(await audience(), 'workspace_members');
    transport.channel = { ...transport.channel, private: true };
    assert.equal(await audience(), 'private_channel_members');
    transport.channel = { ...transport.channel, archived: true };
    assert.equal(await audience(), 'unavailable');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test("the Channel list carries each grant's stored privacy, for a Channel Slack's list does not show", async () => {
  const fixture = harness();
  try {
    const agent = await fixture.store.createAgent({
      id: 'agent_lab', name: 'Lab', instructions: 'Help.', enabled: true, lifecycle: 'active', model: 'local-stub/admin-agent',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    await fixture.store.putChannel({ workspaceId: 'T_TEST', channelId: 'G_LAB', label: 'lab', lifecycle: 'active' });
    await fixture.store.putAgentChannelGrant({
      workspaceId: 'T_TEST', channelId: 'G_LAB', agentId: agent.id, status: 'pending',
      createdByMembershipId: 'membership_test_owner', channelLabel: 'lab', channelIsPrivate: true,
    }, undefined, 'system');
    const body = await (await fixture.app.request('http://localhost/admin/api/channels', { headers: auth() })).json() as Record<string, any>;
    const lab = body.channels.find(({ channelId }: { channelId: string }) => channelId === 'G_LAB');
    assert.deepEqual(lab.grants.map(({ channelIsPrivate }: { channelIsPrivate: unknown }) => channelIsPrivate), [true]);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('shared-gateway channel discovery uses the credential-free transport', async () => {
  const fixture = harness();
  try {
    fixture.transport.channel = {
      id: 'C_SUPPORT', name: 'support', private: true, member: true, archived: false,
    };
    const picker = await fixture.app.request('http://localhost/admin/api/slack-channels', {
      headers: auth(),
    });
    assert.equal(picker.status, 200);
    const pickerBody = await picker.json() as Record<string, any>;
    assert.deepEqual(pickerBody.channels, [{
      id: 'C_SUPPORT', name: 'support', isPrivate: true, isMember: true,
    }]);
    assert.equal(pickerBody.teamId, 'T_TEST');

    const channels = await fixture.app.request('http://localhost/admin/api/channels', {
      headers: auth(),
    });
    assert.equal(channels.status, 200);
    const channelsBody = await channels.json() as Record<string, any>;
    assert.equal(channelsBody.discovery.connected, true);
    assert.equal(channelsBody.channels[0].channelId, 'C_SUPPORT');
    assert.equal(channelsBody.channels[0].isPrivate, true);
    fixture.transport.channel = {
      id: 'C_NEW', name: 'new-channel', private: false, member: true, archived: false,
    };
    const cached = await fixture.app.request('http://localhost/admin/api/slack-channels', { headers: auth() });
    assert.equal((await cached.json() as any).channels[0].id, 'C_SUPPORT');
    const refreshed = await fixture.app.request('http://localhost/admin/api/slack-channels?refresh=1', { headers: auth() });
    assert.equal((await refreshed.json() as any).channels[0].id, 'C_NEW');

  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('channel inventory refreshes renamed labels only within the discovered workspace', async () => {
  for (const configured of [false, true]) {
    const fixture = harness();
    try {
      const { agent } = await createAgent(fixture.app);
      for (const workspaceId of ['T_TEST', 'T_OTHER']) {
        const label = workspaceId === 'T_TEST' ? 'old-name' : 'other-workspace';
        await fixture.store.putAgentChannelGrant({
          workspaceId, channelId: 'C_SUPPORT', agentId: agent.id,
          status: 'active', createdByMembershipId: 'membership_test_owner', channelLabel: label,
        }, undefined, 'system');
        if (configured) await fixture.store.putChannel({
          workspaceId, channelId: 'C_SUPPORT', label, lifecycle: 'active',
        });
      }
      fixture.transport.channel = {
        id: 'C_SUPPORT', name: 'renamed-channel', private: true, member: false, archived: false,
      };
      const readChannels = async (refresh = false) => {
        const response = await fixture.app.request('http://localhost/admin/api/channels' + (refresh ? '?refresh=1' : ''), { headers: auth() });
        assert.equal(response.status, 200);
        return (await response.json() as Record<string, any>).channels;
      };
      const channels = await readChannels();
      const local = channels.find((channel: any) => channel.workspaceId === 'T_TEST');
      assert.equal(local.channelName, 'renamed-channel');
      assert.equal(local.isPrivate, true);
      assert.equal(local.isMember, false);
      const foreign = channels.find((channel: any) => channel.workspaceId === 'T_OTHER');
      assert.equal(foreign.channelName, 'other-workspace');
      assert.equal(foreign.isPrivate, null);
      assert.equal(foreign.isMember, null);
      assert.equal(foreign.source, 'granted');
      // Discovery records the current name on the cached labels that
      // schedules and usage read, without touching another workspace.
      assert.deepEqual(
        (await fixture.store.listAgentChannelGrants()).map(({ workspaceId, channelLabel }) =>
          [workspaceId, channelLabel]),
        [['T_OTHER', 'other-workspace'], ['T_TEST', 'renamed-channel']],
      );
      if (configured) {
        assert.equal((await fixture.store.getChannel('T_TEST', 'C_SUPPORT'))?.label, 'renamed-channel');
        assert.equal((await fixture.store.getChannel('T_OTHER', 'C_SUPPORT'))?.label, 'other-workspace');
      }
      fixture.transport.listChannels = async () => { throw new Error('unavailable'); };
      const unavailable = await readChannels(true);
      assert.equal(
        unavailable.find((channel: any) => channel.workspaceId === 'T_TEST').channelName,
        'renamed-channel',
      );
    } finally {
      fixture.store.close();
      fixture.settings.close();
    }
  }
});

test('workspace Members cannot enumerate global destination metadata', async () => {
  const member: AuthPrincipal = {
    userId: 'user_test_member',
    membershipId: 'membership_test_member',
    organizationId: 'org_oss',
    role: 'member',
    authenticatorKind: 'test_slack_session',
    credentialId: 'session_test_member',
    correlationId: 'request_test_member',
    machine: false,
  };
  const transport = new FakeTransport();
  transport.channel = {
    id: 'C_PRIVATE', name: 'private-leadership', private: true, member: true, archived: false,
  };
  transport.memberAllowed = false;
  const fixture = harness(transport, {}, {}, member);
  try {
    const allowedPaths = [
      '/admin',
      '/admin/agents',
      '/admin/agents/agent_support',
      '/admin/api/agents',
      '/admin/api/models',
    ];
    const allowedStatuses = Object.fromEntries(await Promise.all(allowedPaths.map(async (path) => [
      path,
      (await fixture.app.request(`http://localhost${path}`, { headers: auth() })).status,
    ])));
    assert.deepEqual(allowedStatuses, Object.fromEntries(allowedPaths.map((path) => [path, 200])));

    const adminShell = await fixture.app.request('http://localhost/admin', { headers: auth() });
    assert.match(await adminShell.text(), /"workspaceAdminUi":false/);

    // Pages a Member may not open send them back to Admin, carrying nothing.
    const protectedPages = [
      '/admin/channels',
      '/admin/destinations/slack',
      '/admin/settings/providers',
      '/admin/team',
      '/admin/usage',
      '/admin/audit-logs/scheduled-work',
    ];
    const pageResponses = Object.fromEntries(await Promise.all(protectedPages.map(async (path) => {
      const response = await fixture.app.request(`http://localhost${path}`, { headers: auth() });
      return [path, [response.status, await response.text()]];
    })));
    assert.deepEqual(pageResponses, Object.fromEntries(protectedPages.map((path) => [path, [303, '']])));

    const protectedApis = [
      '/admin/api/channels',
      '/admin/api/slack-channels',
      '/admin/api/slack-connection',
    ];
    const statuses = Object.fromEntries(await Promise.all(protectedApis.map(async (path) => [
      path,
      (await fixture.app.request(`http://localhost${path}`, { headers: auth() })).status,
    ])));
    assert.deepEqual(statuses, Object.fromEntries(protectedApis.map((path) => [path, 403])));
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('workspace Members cannot read private Agent Channel metadata they do not share', async () => {
  const member: AuthPrincipal = {
    userId: 'user_test_member',
    membershipId: 'membership_test_member',
    organizationId: 'org_oss',
    role: 'member',
    authenticatorKind: 'test_slack_session',
    credentialId: 'session_test_member',
    correlationId: 'request_test_member',
    machine: false,
  };
  const memberDirectory = {
    ...identity(),
    getMembership: async (id: string) => id === member.membershipId
      ? {
          id,
          organizationId: member.organizationId,
          userId: member.userId,
          role: 'member' as const,
          status: 'active' as const,
          createdAt: 1,
          updatedAt: 1,
        }
      : undefined,
    getUser: async (id: string) => id === member.userId
      ? {
          id,
          slackTeamId: 'T_TEST',
          slackUserId: 'U_MEMBER',
          displayName: 'Member',
          contactEmail: 'member@example.test',
          createdAt: 1,
          updatedAt: 1,
        }
      : undefined,
  } as IdentityStore;
  const transport = new FakeTransport();
  transport.channel = {
    id: 'C_PRIVATE_CANARY',
    name: 'live-board-secrets-canary',
    private: true,
    member: true,
    archived: false,
  };
  transport.memberAllowed = false;
  const snapshots = {
    listLiveRootsByAgent: async (agentId: string) => agentId === 'agent_member_private'
      ? [{
          threadKey: 'T_TEST:C_PRIVATE_CANARY:1700000000.000001',
          agentId,
          lastActivityAt: 1,
        }]
      : [],
  } as unknown as AgentSnapshotStore;
  const fixture = harness(transport, {
    identity: testAdminAuthority(TOKEN, undefined, memberDirectory, member).identity,
    snapshots,
  }, {}, member);
  try {
    const agent = await fixture.store.createAgent({
      id: 'agent_member_private',
      name: 'Member Agent',
      instructions: 'Help.',
      enabled: true,
      lifecycle: 'active',
      creatorMembershipId: member.membershipId,
      editPolicy: 'creator_and_admins',
      model: 'local-stub/member-private',
      skills: [],
      mcpServers: [],
      apiConnections: [],
      repositories: [],
    });
    await fixture.store.putAgentChannelGrant({
      workspaceId: 'T_TEST',
      channelId: transport.channel.id,
      agentId: agent.id,
      status: 'active',
      createdByMembershipId: member.membershipId,
      channelLabel: 'stored-leadership-secrets-canary',
      channelIsPrivate: true,
    }, undefined, 'system');

    for (const path of ['/admin/api/agents', `/admin/api/agents/${agent.id}`]) {
      const response = await fixture.app.request(`http://localhost${path}`, { headers: auth() });
      assert.equal(response.status, 200, await response.clone().text());
      const responseText = await response.text();
      assert.doesNotMatch(responseText, /C_PRIVATE_CANARY/);
      assert.doesNotMatch(responseText, /live-board-secrets-canary/);
      assert.doesNotMatch(responseText, /stored-leadership-secrets-canary/);
      const body = JSON.parse(responseText) as Record<string, any>;
      const projected = path === '/admin/api/agents'
        ? body.agents.find((candidate: Record<string, unknown>) => candidate.id === agent.id)
        : body.agent;
      assert.deepEqual(projected.whereItWorks.channels, []);
      assert.deepEqual(projected.deletion.references.channelGrants, []);
      assert.deepEqual(projected.deletion.liveSnapshotRoots, []);
    }

    const mutationResponse = await fixture.app.request(
      `http://localhost/admin/api/agents/${agent.id}`,
      {
        method: 'PATCH',
        headers: auth(),
        body: JSON.stringify({
          expectedRevision: agent.revision,
          description: 'Updated without exposing unrelated private reach.',
        }),
      },
    );
    assert.equal(mutationResponse.status, 200, await mutationResponse.clone().text());
    const mutationText = await mutationResponse.text();
    assert.doesNotMatch(mutationText, /C_PRIVATE_CANARY/);
    assert.doesNotMatch(mutationText, /live-board-secrets-canary/);
    assert.doesNotMatch(mutationText, /stored-leadership-secrets-canary/);

    transport.memberAllowed = true;
    const sharedResponse = await fixture.app.request(
      'http://localhost/admin/api/agents',
      { headers: auth() },
    );
    assert.equal(sharedResponse.status, 200, await sharedResponse.clone().text());
    const sharedText = await sharedResponse.text();
    assert.match(sharedText, /C_PRIVATE_CANARY/);
    assert.match(sharedText, /live-board-secrets-canary/);
    assert.doesNotMatch(sharedText, /stored-leadership-secrets-canary/);

    const ownerFixture = harness(transport, {}, {
      store: fixture.store,
      settings: fixture.settings,
    });
    const ownerResponse = await ownerFixture.app.request(
      'http://localhost/admin/api/agents',
      { headers: auth() },
    );
    assert.equal(ownerResponse.status, 200, await ownerResponse.clone().text());
    const ownerText = await ownerResponse.text();
    assert.match(ownerText, /C_PRIVATE_CANARY/);
    assert.match(ownerText, /stored-leadership-secrets-canary/);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('workspace Members cannot use legacy connector authority from a creator-only Agent', async () => {
  const member: AuthPrincipal = {
    userId: 'user_test_member',
    membershipId: 'membership_test_member',
    organizationId: 'org_oss',
    role: 'member',
    authenticatorKind: 'test_slack_session',
    credentialId: 'session_test_member',
    correlationId: 'request_test_member',
    machine: false,
  };
  const store = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  const agentId = 'agent_other_creator';
  const mcpConnectionId = 'legacy-mcp';
  const apiOAuthConnectionId = 'legacy-google';
  const apiCredentialConnectionId = 'legacy-api-key';
  const apiOAuthRef = { agentId, connectionId: apiOAuthConnectionId };
  try {
    const created = await store.createAgent({
      id: agentId,
      name: 'Another Creator Agent',
      instructions: 'Help.',
      enabled: true,
      lifecycle: 'active',
      creatorMembershipId: 'membership_other_creator',
      editPolicy: 'creator_and_admins',
      model: 'local-stub/legacy-connector-auth',
      skills: [],
      mcpServers: [{
        id: mcpConnectionId,
        displayName: 'Legacy MCP',
        url: 'https://mcp.example.com/rpc',
        transport: 'streamable-http',
        authMode: 'oauth',
        headerNames: ['X-Api-Key'],
        enabled: true,
        lifecycleStatus: 'ready',
        statusText: '',
        discoveredTools: [],
        allowedTools: [],
        oauthScope: 'read write',
      }],
      apiConnections: [{
        id: apiOAuthConnectionId,
        displayName: 'Legacy Google',
        allowedHosts: ['gmail.googleapis.com'],
        pathPrefixes: ['/gmail/v1/users/me'],
        headerName: 'Authorization',
        headerValuePrefix: 'Bearer ',
        allowedMethods: ['GET', 'HEAD'],
        enabled: true,
        authMode: 'oauth',
        oauthProvider: 'google',
        oauthScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        oauthAppType: 'external',
        lifecycleStatus: 'ready',
        statusText: '',
      }, {
        id: apiCredentialConnectionId,
        displayName: 'Legacy API key',
        allowedHosts: ['api.example.com'],
        pathPrefixes: ['/v1'],
        headerName: 'Authorization',
        headerValuePrefix: 'Bearer ',
        allowedMethods: ['GET'],
        enabled: true,
        authMode: 'credential',
      }],
      repositories: [],
    });
    const mcpConnection = created.mcpServers.find(({ id }) => id === mcpConnectionId)!;
    const apiCredentialConnection = created.apiConnections.find(
      ({ id }) => id === apiCredentialConnectionId,
    )!;
    const apiOAuthConnection = created.apiConnections.find(
      ({ id }) => id === apiOAuthConnectionId,
    )!;
    const mcpRef = boundMcpCredentialRef(agentId, mcpConnection);
    const apiCredentialRef = boundApiCredentialRef(agentId, apiCredentialConnection);
    const apiOAuthCredentialRef = boundApiCredentialRef(agentId, apiOAuthConnection);
    const watchedSettingKeys = [
      mcpBearerSettingKey(mcpRef),
      mcpHeaderSettingKey(mcpRef, 'X-Api-Key'),
      connectorCredentialSettingKey(apiCredentialRef),
      ...apiOAuthSettingKeys(apiOAuthRef),
    ];
    await Promise.all(watchedSettingKeys.map((key, index) =>
      settings.setSetting(key, `preserved-secret-${index}`)));
    const settingsBefore = await settings.getSettings(watchedSettingKeys);
    const agentBefore = await store.getAgent(agentId);
    const settingMutations: string[] = [];
    const mutatingMethods = new Set([
      'setSetting',
      'deleteSetting',
      'applySettingsPatch',
      'mergeSettingStringSet',
    ]);
    const monitoredSettings = new Proxy(settings, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver) as unknown;
        if (typeof property === 'string' && mutatingMethods.has(property) &&
            typeof value === 'function') {
          return (...args: unknown[]) => {
            settingMutations.push(property);
            return Reflect.apply(value, target, args);
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as SettingsStore;
    const externalCalls = {
      startMcpOAuth: 0,
      startApiOAuth: 0,
      resolveMcpOAuthToken: 0,
      discoverMcp: 0,
    };
    const fixture = harness(new FakeTransport(), {
      settings: monitoredSettings,
      startMcpOAuth: async () => {
        externalCalls.startMcpOAuth += 1;
        return {
          authorizationUrl: new URL('https://mcp.example.com/oauth?state=allowed'),
          state: 'allowed',
        };
      },
      startApiOAuth: async () => {
        externalCalls.startApiOAuth += 1;
        return {
          authorizationUrl: new URL('https://accounts.google.com/o/oauth2/auth?state=allowed'),
          state: 'allowed',
        };
      },
      resolveMcpOAuthToken: async () => {
        externalCalls.resolveMcpOAuthToken += 1;
        return 'should-not-resolve';
      },
      discoverMcp: async () => {
        externalCalls.discoverMcp += 1;
        return listedTools([]);
      },
    }, { store, settings }, member);
    const requests: Array<{ method: string; path: string; body?: object }> = [
      {
        method: 'POST',
        path: `/admin/api/agents/${agentId}/mcp/oauth/${mcpConnectionId}/start`,
        body: { scope: 'read write' },
      },
      {
        method: 'PUT',
        path: `/admin/api/agents/${agentId}/api-connections/oauth/${apiOAuthConnectionId}/client`,
        body: {
          expectedRevision: agentBefore.revision,
          expectedCredentialBinding: apiOAuthCredentialRef.credentialBinding,
          provider: 'google',
          clientId: 'attacker-client',
          clientSecret: 'attacker-secret',
        },
      },
      {
        method: 'POST',
        path: `/admin/api/agents/${agentId}/api-connections/oauth/${apiOAuthConnectionId}/start`,
        body: {},
      },
      {
        method: 'POST',
        path: `/admin/api/agents/${agentId}/mcp/test`,
        body: {
          id: mcpConnectionId,
          url: 'https://mcp.example.com/rpc',
          transport: 'streamable-http',
          authMode: 'bearer',
          credentialBinding: mcpRef.credentialBinding,
          headerNames: ['X-Api-Key'],
        },
      },
      {
        method: 'PUT',
        path: `/admin/api/agents/${agentId}/mcp/secrets/${mcpConnectionId}`,
        body: {
          expectedRevision: agentBefore.revision,
          expectedCredentialBinding: mcpRef.credentialBinding,
          bearerToken: 'attacker-bearer',
          headers: { 'X-Api-Key': 'attacker-header' },
          headerNames: ['X-Api-Key'],
          clearOAuth: true,
        },
      },
      {
        method: 'DELETE',
        path: `/admin/api/agents/${agentId}/mcp/secrets/${mcpConnectionId}`,
        body: {
          expectedRevision: agentBefore.revision,
          expectedCredentialBinding: mcpRef.credentialBinding,
          headerNames: ['X-Api-Key'],
        },
      },
      {
        method: 'PUT',
        path: `/admin/api/agents/${agentId}/api-connections/secrets/${apiCredentialConnectionId}`,
        body: {
          expectedRevision: agentBefore.revision,
          expectedCredentialBinding: apiCredentialRef.credentialBinding,
          credential: 'attacker-api-key',
        },
      },
      {
        method: 'DELETE',
        path: `/admin/api/agents/${agentId}/api-connections/secrets/${apiCredentialConnectionId}`,
        body: {
          expectedRevision: agentBefore.revision,
          expectedCredentialBinding: apiCredentialRef.credentialBinding,
        },
      },
      {
        method: 'DELETE',
        path: `/admin/api/agents/${agentId}/api-connections/secrets/${apiOAuthConnectionId}`,
        body: {
          expectedRevision: agentBefore.revision,
          expectedCredentialBinding: apiOAuthCredentialRef.credentialBinding,
        },
      },
    ];

    for (const request of requests) {
      const response = await fixture.app.request(`http://localhost${request.path}`, {
        method: request.method,
        headers: auth(),
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      });
      assert.equal(response.status, 403, `${request.method} ${request.path}: ${await response.text()}`);
    }
    assert.deepEqual(settingMutations, []);
    assert.deepEqual(await settings.getSettings(watchedSettingKeys), settingsBefore);
    assert.deepEqual(await store.getAgent(agentId), agentBefore);
    assert.deepEqual(externalCalls, {
      startMcpOAuth: 0,
      startApiOAuth: 0,
      resolveMcpOAuthToken: 0,
      discoverMcp: 0,
    });

    await store.updateAgent(
      agentId,
      { editPolicy: 'all_workspace_members' },
      agentBefore.revision, 'system',
    );
    for (const request of requests) {
      const body = request.body !== undefined && 'expectedRevision' in request.body
        ? { ...request.body, expectedRevision: (await store.getAgent(agentId)).revision }
        : request.body;
      const response = await fixture.app.request(`http://localhost${request.path}`, {
        method: request.method,
        headers: auth(),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.equal(response.status, 200, `${request.method} ${request.path}: ${await response.text()}`);
    }
    assert.deepEqual(externalCalls, {
      startMcpOAuth: 1,
      startApiOAuth: 1,
      resolveMcpOAuthToken: 0,
      discoverMcp: 1,
    });
  } finally {
    settings.close();
    store.close();
  }
});

// U7d: Admin's create follows the one save rule. A key whose check fails is saved unused beside its reason, so a
// wrong header guess is fixed without typing the key again; a read path the person names becomes the check on a 2xx.
test('Admin creates a custom API by the one save rule, checking the key at the read path the person names', async () => {
  const fixture = harness(new FakeTransport(), { connectionCheck: { cloudflare: true } });
  const save = (providerId: string, credential: string, checkPath?: string) => fixture.app.request('http://localhost/admin/api/agents/agent_support/connections', {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      workspaceId: 'T_TEST',
      ownerKind: 'team',
      providerId,
      label: 'Reports API',
      credential,
      ...(checkPath ? { checkPath } : {}),
      allowedCapabilities: [],
      api: {
        id: providerId,
        displayName: 'Reports API',
        allowedHosts: [`${providerId}.example.com`],
        pathPrefixes: ['/v1'],
        headerName: 'Authorization',
        headerValuePrefix: 'Bearer ',
        allowedMethods: ['GET', 'HEAD', 'POST'],
        enabled: true,
        authMode: 'credential',
      },
    }),
  });
  const reports = (request: StubbedRequest) => new URL(request.url).pathname !== '/v1/reports'
    ? Response.json({ message: 'no route' }, { status: 404 })
    : request.headers.get('authorization') === 'Bearer sk-right'
      ? Response.json({ reports: [] })
      : Response.json({ message: 'Invalid token' }, { status: 401 });
  try {
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
    });
    await createAgent(fixture.app);

    const rejected = await withConnectionNetwork(reports, async (requests) => {
      const response = await save('reports', 'sk-wrong', '/v1/reports');
      assert.deepEqual(requests.map(({ url, method, headers }) => [url, method, headers.get('authorization')]), [
        ['https://reports.example.com/v1/reports', 'GET', 'Bearer sk-wrong'],
      ]);
      return response;
    });
    const text = await rejected.text();
    assert.equal(rejected.status, 201, text);
    assert.doesNotMatch(text, /sk-wrong/, 'the key is never echoed');
    const held = JSON.parse(text) as { account: ConnectionAccount; keyNotInUse: unknown; check?: unknown };
    assert.deepEqual(held.keyNotInUse, {
      reason: 'key_rejected',
      message: 'Chickpea saved this key, but it isn\'t in use yet. reports.example.com rejected this key.',
    });
    assert.equal(held.check, undefined);
    const pending = await storedAccount(fixture, held.account.id);
    assert.equal(pending.lifecycle, 'pending');
    assert.equal(pending.policy.kind === 'api' ? pending.policy.pendingKey?.code : undefined, 'key_rejected');
    assert.deepEqual(pending.policy.kind === 'api' ? pending.policy.checkRequest : undefined, { method: 'GET', path: '/v1/reports' },
      'the read the person named is the check, so fixing how the key is sent checks it there');
    assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), 'sk-wrong',
      'the key is saved unused, to be fixed without typing it again');

    const working = await withConnectionNetwork(reports, async () => save('ledger', 'sk-right', '/v1/reports'));
    assert.equal(working.status, 201);
    const created = await working.json() as { account: ConnectionAccount; check: unknown; keyNotInUse?: unknown };
    assert.deepEqual([created.check, created.keyNotInUse], [{ kind: 'ok' }, undefined]);
    const ready = await storedAccount(fixture, created.account.id);
    assert.equal(ready.lifecycle, 'ready');
    assert.deepEqual(ready.policy.kind === 'api' ? ready.policy.checkRequest : undefined, { method: 'GET', path: '/v1/reports' },
      'the read path that answered 2xx is the connection\'s check');

    const outside = await withConnectionNetwork(reports, async (requests) => {
      const response = await save('audit', 'sk-right', '/v2/reports');
      assert.deepEqual(requests, [], 'a read path outside the connection is never sent the key');
      return response;
    });
    assert.equal(outside.status, 201);
    const unsent = await outside.json() as { account: ConnectionAccount; keyNotInUse: { reason: string } };
    assert.equal(unsent.keyNotInUse.reason, 'inconclusive');
    const kept = await storedAccount(fixture, unsent.account.id);
    assert.deepEqual(kept.policy.kind === 'api' ? kept.policy.checkRequest : undefined, { method: 'GET', path: '/v1' },
      'an address outside the connection never becomes its check');

    const nothingThere = await withConnectionNetwork(reports, async () => save('ledger2', 'sk-right', '/v1/missing'));
    const missing = await nothingThere.json() as { account: ConnectionAccount; keyNotInUse: { reason: string } };
    assert.equal(missing.keyNotInUse.reason, 'path_not_found');
    const unchanged = await storedAccount(fixture, missing.account.id);
    assert.deepEqual(unchanged.policy.kind === 'api' ? unchanged.policy.checkRequest : undefined, { method: 'GET', path: '/v1' },
      'an address where the service has nothing never becomes the check');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('workspace Members can manage personal Agent connections but not Team connections', async () => {
  const member: AuthPrincipal = {
    userId: 'user_test_member',
    membershipId: 'membership_test_member',
    organizationId: 'org_oss',
    role: 'member',
    authenticatorKind: 'test_slack_session',
    credentialId: 'session_test_member',
    correlationId: 'request_test_member',
    machine: false,
  };
  const fixture = harness(new FakeTransport(), {}, {}, member);
  const connectionBody = (ownerKind: 'member' | 'team') => JSON.stringify({
    workspaceId: 'T_TEST',
    ownerKind,
    providerId: 'custom',
    label: ownerKind === 'member' ? 'Personal API' : 'Team API',
    allowedCapabilities: [],
    api: {
      id: `${ownerKind}-api`,
      displayName: ownerKind === 'member' ? 'Personal API' : 'Team API',
      allowedHosts: ['api.example.com'],
      pathPrefixes: ['/v1'],
      headerName: 'Authorization',
      allowedMethods: ['GET'],
      enabled: true,
    },
  });
  try {
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
    });
    await createAgent(fixture.app);

    const personal = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      { method: 'POST', headers: auth(), body: connectionBody('member') },
    );
    assert.equal(personal.status, 201, await personal.clone().text());
    const personalId = (await personal.json() as { account: { id: string } }).account.id;

    const team = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      { method: 'POST', headers: auth(), body: connectionBody('team') },
    );
    assert.equal(team.status, 403, await team.clone().text());

    const legacyTeam = await fixture.store.putConnectionAccount({
      id: 'connection_legacy_member_team',
      workspaceId: 'T_TEST',
      ownerKind: 'team',
      createdByMembershipId: member.membershipId,
      providerId: 'custom',
      label: 'Legacy Team API',
      policy: {
        kind: 'api',
        allowedHosts: ['api.example.test'],
        pathPrefixes: ['/v1'],
        headerName: 'Authorization',
        allowedMethods: ['GET'],
        authMode: 'credential',
      },
      secretRefId: 'secret_legacy_member_team',
      lifecycle: 'ready',
    }, 0, 'system');
    const legacyTeamRevoke = await fixture.app.request(
      `http://localhost/admin/api/connections/${legacyTeam.id}/revoke`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(legacyTeamRevoke.status, 403, await legacyTeamRevoke.clone().text());

    const revoked = await fixture.app.request(
      `http://localhost/admin/api/connections/${personalId}/revoke`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(revoked.status, 200, await revoked.clone().text());
    assert.equal((await revoked.json() as { account: { lifecycle: string } }).account.lifecycle, 'revoked');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Channel publication joins Chickpea, creates the user group, and activates the grant', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/channels',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ workspaceId: 'T_TEST', channelId: 'C_SUPPORT' }),
      },
    );
    assert.equal(response.status, 201);
    const body = await response.json() as Record<string, any>;
    assert.equal(body.grant.status, 'active');
    assert.equal(body.agent.slackPresence.health, 'healthy');
    assert.equal(fixture.transport.channel.member, true);
    assert.deepEqual(fixture.transport.groups.map(({ handle }) => handle), ['support']);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Published Agent edits update the existing Slack handle instead of creating another group', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    const published = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/channels',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ workspaceId: 'T_TEST', channelId: 'C_SUPPORT' }),
      },
    );
    const publishedBody = await published.json() as Record<string, any>;
    const groupId = publishedBody.agent.slackPresence.userGroupId;

    const edited = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support',
      {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({
          expectedRevision: publishedBody.agent.revision,
          name: 'Customer Care',
          handle: 'customer-care',
          description: 'Handles customer questions',
        }),
      },
    );
    assert.equal(edited.status, 200);
    const editedBody = await edited.json() as Record<string, any>;
    assert.equal(editedBody.agent.slackPresence.health, 'healthy');
    assert.equal(editedBody.agent.slackPresence.userGroupId, groupId);
    assert.equal(fixture.transport.groups.length, 1);
    assert.deepEqual(fixture.transport.groups[0], {
      id: groupId,
      name: 'Customer Care',
      handle: 'customer-care',
      description: 'Handles customer questions',
      disabled: false,
    });
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an Admin edit to an off Agent\'s name and description updates its Slack handle and leaves it off', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    const published = await fixture.app.request('http://localhost/admin/api/agents/agent_support/channels', {
      method: 'POST', headers: auth(),
      body: JSON.stringify({ workspaceId: 'T_TEST', channelId: 'C_SUPPORT' }),
    });
    const patch = async (body: Record<string, unknown>) => {
      const response = await fixture.app.request('http://localhost/admin/api/agents/agent_support', {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({ expectedRevision: (await fixture.store.getAgent('agent_support')).revision, ...body }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { agent: Record<string, any> }).agent;
    };
    assert.equal((await published.json() as Record<string, any>).agent.enabled, true);
    assert.equal((await patch({ enabled: false })).enabled, false);

    const edited = await patch({ name: 'Customer Care', description: 'Handles customer questions' });
    assert.equal(edited.enabled, false);
    assert.equal(edited.slackPresence.health, 'healthy');
    assert.equal((await fixture.store.getAgent('agent_support')).enabled, false);
    assert.deepEqual(
      fixture.transport.groups.map(({ name, description }) => ({ name, description })),
      [{ name: 'Customer Care', description: 'Handles customer questions' }],
    );
    const retried = await fixture.app.request('http://localhost/admin/api/agents/agent_support/slack/retry', {
      method: 'POST', headers: auth(), body: JSON.stringify({ workspaceId: 'T_TEST' }),
    });
    assert.equal(retried.status, 200, await retried.clone().text());
    assert.equal((await fixture.store.getAgent('agent_support')).enabled, false);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

const SUPPORT_IS_OFF = 'Support Triage is off. Turn it on first, then add it to the Channel.';

async function setSupportEnabled(fixture: ReturnType<typeof harness>, enabled: boolean) {
  const response = await fixture.app.request('http://localhost/admin/api/agents/agent_support', {
    method: 'PATCH', headers: auth(),
    body: JSON.stringify({ expectedRevision: (await fixture.store.getAgent('agent_support')).revision, enabled }),
  });
  assert.equal(response.status, 200, await response.clone().text());
}

function addSupportToChannel(fixture: ReturnType<typeof harness>, channelId: string) {
  return fixture.app.request('http://localhost/admin/api/agents/agent_support/channels', {
    method: 'POST', headers: auth(), body: JSON.stringify({ workspaceId: 'T_TEST', channelId }),
  });
}

test('Admin refuses to add an off Agent to a Channel, and adds it once it is turned on', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    await setSupportEnabled(fixture, false);

    const refused = await addSupportToChannel(fixture, 'C_SUPPORT');
    assert.equal(refused.status, 409);
    const body = await refused.json() as Record<string, any>;
    assert.deepEqual([body.error, body.message, body.agent.enabled], ['agent_off', SUPPORT_IS_OFF, false]);
    assert.equal((await fixture.store.getAgent('agent_support')).enabled, false);
    assert.deepEqual(await fixture.store.listAgentChannelGrants(), []);
    assert.deepEqual([fixture.transport.groups.length, fixture.transport.channel.member], [0, false]);

    await setSupportEnabled(fixture, true);
    const added = await addSupportToChannel(fixture, 'C_SUPPORT');
    assert.equal(added.status, 201, await added.clone().text());
    assert.deepEqual((await fixture.store.listAgentChannelGrants()).map(({ status }) => status), ['active']);
    assert.equal((await fixture.store.getAgent('agent_support')).enabled, true);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an off Agent\'s pending Channel add stays pending: an Admin edit leaves it, and Retry is refused until it is on', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    assert.equal((await addSupportToChannel(fixture, 'C_SUPPORT')).status, 201);
    fixture.transport.channel = { id: 'C_PRIVATE', name: 'private', private: true, member: false, archived: false };
    const stopped = await addSupportToChannel(fixture, 'C_PRIVATE');
    assert.equal((await stopped.json() as Record<string, any>).error, 'private_channel_invite_required');
    await setSupportEnabled(fixture, false);
    fixture.transport.channel = { ...fixture.transport.channel, member: true };
    const grantStatus = async () => (await fixture.store.listAgentChannelGrants('T_TEST', 'C_PRIVATE'))[0]?.status;
    assert.equal(await grantStatus(), 'pending');

    const edited = await fixture.app.request('http://localhost/admin/api/agents/agent_support', {
      method: 'PATCH', headers: auth(),
      body: JSON.stringify({
        expectedRevision: (await fixture.store.getAgent('agent_support')).revision,
        description: 'Handles customer questions',
      }),
    });
    assert.equal(edited.status, 200, await edited.clone().text());
    const editedBody = await edited.json() as Record<string, any>;
    assert.deepEqual([editedBody.agent.enabled, editedBody.presenceRecovery], [false, null]);
    assert.equal(fixture.transport.groups[0]?.description, 'Handles customer questions');
    assert.equal(await grantStatus(), 'pending');

    const retry = () => fixture.app.request('http://localhost/admin/api/agents/agent_support/slack/retry', {
      method: 'POST', headers: auth(), body: JSON.stringify({ workspaceId: 'T_TEST' }),
    });
    const refused = await retry();
    assert.equal(refused.status, 409);
    assert.deepEqual(
      [(await refused.json() as Record<string, any>).message, (await fixture.store.getAgent('agent_support')).enabled],
      [SUPPORT_IS_OFF, false],
    );
    assert.equal(await grantStatus(), 'pending');

    await setSupportEnabled(fixture, true);
    assert.equal((await retry()).status, 200);
    assert.equal(await grantStatus(), 'active');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Slack policy failures preserve the Agent and return exact recovery steps', async () => {
  const transport = new FakeTransport();
  transport.createError = new SlackTransportError('usergroups.create', 'permission_denied');
  const fixture = harness(transport);
  try {
    await createAgent(fixture.app);
    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/channels',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ workspaceId: 'T_TEST', channelId: 'C_SUPPORT' }),
      },
    );
    assert.equal(response.status, 409);
    const body = await response.json() as Record<string, any>;
    assert.equal(body.error, 'user_group_policy_denied');
    assert.match(body.recovery.explanation, /Reconnect.*will not change/i);
    assert.match(body.recovery.steps[0], /Roles & permissions/);
    assert.equal(body.agent.slackPresence.health, 'needs_attention');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

function enforceSlackUniqueness(transport: FakeTransport, memberHandles: string[] = []): string[] {
  const sentNames: string[] = [];
  const create = transport.createUserGroup.bind(transport);
  transport.createUserGroup = async (input) => {
    sentNames.push(input.name);
    if (transport.groups.some(({ name }) => name.toLowerCase() === input.name.toLowerCase())) {
      throw new SlackTransportError('usergroups.create', 'name_already_exists');
    }
    if ([...memberHandles, ...transport.groups.map(({ handle }) => handle)].includes(input.handle)) {
      throw new SlackTransportError('usergroups.create', 'handle_already_exists');
    }
    return create(input);
  };
  return sentNames;
}

async function supportAgentRequest(app: Hono, method: string, path: string, body: unknown) {
  const response = await app.request(`http://localhost/admin/api/agents/agent_support${path}`, {
    method, headers: auth(), body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

test('an Agent named like another Slack user group joins its Channel under a distinct group name', async () => {
  const transport = new FakeTransport();
  transport.groups.push({ id: 'S_OTHER_APP', name: 'QA Fixtures', handle: 'qa-checks', disabled: false });
  const sentNames = enforceSlackUniqueness(transport);
  const fixture = harness(transport);
  try {
    await createAgent(fixture.app, 'QA fixtures');
    const added = await supportAgentRequest(fixture.app, 'POST', '/channels', {
      workspaceId: 'T_TEST', channelId: 'C_SUPPORT',
    });
    assert.equal(added.status, 201);
    assert.equal(added.body.grant.status, 'active');
    assert.equal(added.body.agent.name, 'QA fixtures');
    assert.equal(added.body.agent.slackPresence.health, 'healthy');
    assert.deepEqual(sentNames, ['QA fixtures Agent']);
    assert.deepEqual(
      transport.groups.map(({ name, handle }) => ({ name, handle })),
      [{ name: 'QA Fixtures', handle: 'qa-checks' }, { name: 'QA fixtures Agent', handle: 'support' }],
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('choosing a suggested handle publishes it and finishes the Channel add it blocked', async () => {
  const transport = new FakeTransport();
  enforceSlackUniqueness(transport, ['support']);
  const fixture = harness(transport);
  const grantStatuses = async () =>
    (await fixture.store.listAgentChannelGrants('T_TEST')).map(({ status }) => status);
  try {
    await createAgent(fixture.app);
    const failed = await supportAgentRequest(fixture.app, 'POST', '/channels', {
      workspaceId: 'T_TEST', channelId: 'C_SUPPORT',
    });
    assert.equal(failed.status, 409);
    assert.equal(failed.body.error, 'handle_collision');
    assert.equal(failed.body.recovery.title, '@support is already in use');
    assert.deepEqual(await grantStatuses(), ['pending']);

    const reloaded = await fixture.app.request('http://localhost/admin/api/agents/agent_support', {
      headers: auth(),
    });
    const { agent: collided } = await reloaded.json() as Record<string, any>;
    assert.deepEqual(collided.slackPresenceRecovery.suggestions, ['support-team', 'support-2', 'support-3']);
    assert.deepEqual(collided.slackPresenceRecovery.steps, [
      'Choose a suggested handle below, or type another one and save.',
    ]);

    const rehandled = await supportAgentRequest(fixture.app, 'PATCH', '', {
      expectedRevision: collided.revision, handle: collided.slackPresenceRecovery.suggestions[0],
    });
    assert.equal(rehandled.status, 200);
    assert.equal(rehandled.body.presenceRecovery, null);
    assert.equal(rehandled.body.agent.slackPresenceRecovery, null);
    assert.equal(rehandled.body.agent.slackPresence.health, 'healthy');
    assert.equal(rehandled.body.agent.slackPresence.normalizedHandle, 'support-team');
    assert.equal(Object.hasOwn(rehandled.body.agent.slackPresence, 'handleSuggestions'), false);
    assert.deepEqual(await grantStatuses(), ['active'],
      'saving the handle finishes the Channel add without another Retry');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an editor outside a pending Channel renames the Agent\'s group, and that Channel add still needs them in it', async () => {
  const transport = new FakeTransport();
  const fixture = harness(transport);
  const grantStatuses = async () => Object.fromEntries(
    (await fixture.store.listAgentChannelGrants('T_TEST')).map(({ channelId, status }) => [channelId, status]),
  );
  try {
    await createAgent(fixture.app);
    const added = await supportAgentRequest(fixture.app, 'POST', '/channels', {
      workspaceId: 'T_TEST', channelId: 'C_SUPPORT',
    });
    assert.equal(added.status, 201);
    // Chickpea could not join #sales, so that add waits as a pending grant.
    transport.channel = { id: 'C_SALES', name: 'sales', private: false, member: false, archived: false };
    const join = transport.joinPublicChannel.bind(transport);
    transport.joinPublicChannel = async () => { throw new SlackTransportError('conversations.join', 'ratelimited'); };
    const blocked = await supportAgentRequest(fixture.app, 'POST', '/channels', {
      workspaceId: 'T_TEST', channelId: 'C_SALES',
    });
    assert.notEqual(blocked.status, 201);
    assert.deepEqual(await grantStatuses(), { C_SALES: 'pending', C_SUPPORT: 'active' });
    transport.joinPublicChannel = join;
    // The next editor is not in #sales.
    transport.memberAllowed = false;

    const before = (await fixture.store.getAgent('agent_support')).revision;
    const renamed = await supportAgentRequest(fixture.app, 'PATCH', '', {
      expectedRevision: before, name: 'Support Desk', description: 'Answers desk questions',
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.agent.name, 'Support Desk');
    assert.deepEqual(
      transport.groups.map(({ name, handle, description }) => ({ name, handle, description })),
      [{ name: 'Support Desk', handle: 'support', description: 'Answers desk questions' }],
      'Slack holds the new name and description',
    );
    assert.equal(renamed.body.presenceRecovery?.title, 'Join the Channel first', 'the #sales add still needs them in it');
    assert.deepEqual(await grantStatuses(), { C_SALES: 'pending', C_SUPPORT: 'active' });

    transport.memberAllowed = true;
    const retried = await supportAgentRequest(fixture.app, 'POST', '/slack/retry', { workspaceId: 'T_TEST' });
    assert.equal(retried.status, 200);
    assert.deepEqual(await grantStatuses(), { C_SALES: 'active', C_SUPPORT: 'active' });
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Avatar uploads create a new immutable revision used by later Slack replies', async () => {
  const fixture = harness();
  try {
    const { agent } = await createAgent(fixture.app);
    const png = Buffer.from(onePixelPng([24, 92, 61, 255]));
    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/avatar',
      {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({ contentType: 'image/png', base64: png.toString('base64') }),
      },
    );
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, any>;
    assert.equal(body.agent.slackPresence.avatar.kind, 'uploaded');
    assert.equal(body.agent.slackPresence.avatar.revision, 2);
    assert.notEqual(body.agent.slackPresence.avatar.url, agent.slackPresence.avatar.url);
    const uploaded = await fixture.app.request(body.agent.slackPresence.avatar.url);
    assert.equal(uploaded.status, 200);
    assert.equal(uploaded.headers.get('content-type'), 'image/png');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Slack retry repairs a legacy gateway rendering with the selected gallery bytes', async () => {
  const published: Array<{ revision: number; bytes: Uint8Array }> = [];
  const fixture = harness(new FakeTransport(), {
    gatewayAvatarPublish: async ({ agentId, revision, bytes }) => {
      published.push({ revision, bytes });
      if (revision === 1) {
        throw new SlackTransportError('avatar.publish', 'avatar_revision_exists', {
          effectOutcome: 'failed',
        });
      }
      return `https://gateway.chickpea.test/avatars/binding_test/${agentId}/rev_${revision}.png`;
    },
  });
  try {
    const { agent } = await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST',
      teamId: 'T_TEST',
      transportMode: 'gateway',
      appId: 'A_TEST',
      botUserId: 'U_BOT',
      gatewayBindingId: 'binding_test',
    });

    const response = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/slack/retry',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ workspaceId: 'T_TEST' }),
      },
    );

    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as Record<string, any>;
    assert.deepEqual(published.map(({ revision }) => revision), [1, 2]);
    assert.deepEqual(published[0]?.bytes, await defaultAgentAvatarPng(agent.slackPresence.avatar.seed));
    assert.deepEqual(published[1]?.bytes, published[0]?.bytes);
    assert.equal(body.agent.slackPresence.avatar.kind, 'generated');
    assert.equal(body.agent.slackPresence.avatar.revision, 2);
    assert.equal(
      body.agent.slackPresence.avatar.url,
      'https://gateway.chickpea.test/avatars/binding_test/agent_support/rev_2.png',
    );
    assert.equal(
      (await fixture.store.getAgent('agent_support')).slackPresence?.avatar.revision,
      2,
    );

    const replay = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/slack/retry',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ workspaceId: 'T_TEST' }),
      },
    );
    assert.equal(replay.status, 200, await replay.clone().text());
    const replayBody = await replay.json() as Record<string, any>;
    assert.deepEqual(published.map(({ revision }) => revision), [1, 2, 2]);
    assert.equal(replayBody.agent.slackPresence.avatar.revision, 2);
    assert.equal(
      replayBody.agent.slackPresence.avatar.url,
      'https://gateway.chickpea.test/avatars/binding_test/agent_support/rev_2.png',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Archive disables the same Slack handle and restore re-enables it', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    await enroll(fixture.store, 'agent_support');
    const published = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/channels',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ workspaceId: 'T_TEST', channelId: 'C_SUPPORT' }),
      },
    );
    const publishedBody = await published.json() as Record<string, any>;
    const groupId = publishedBody.agent.slackPresence.userGroupId;
    const archived = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/archive',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ expectedRevision: publishedBody.agent.revision }),
      },
    );
    assert.equal(archived.status, 200);
    assert.equal((await fixture.store.getAgentFunding('agent_support')).kind, 'engine');
    const archivedBody = await archived.json() as Record<string, any>;
    assert.equal(archivedBody.agent.lifecycle, 'archived');
    assert.equal(fixture.transport.groups.find(({ id }) => id === groupId)?.disabled, true);

    const restored = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/restore',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ expectedRevision: archivedBody.agent.revision }),
      },
    );
    assert.equal(restored.status, 200);
    assert.equal((await fixture.store.getAgentFunding('agent_support')).kind, 'engine');
    const restoredBody = await restored.json() as Record<string, any>;
    assert.equal(restoredBody.agent.lifecycle, 'active');
    assert.equal(restoredBody.agent.slackPresence.userGroupId, groupId);
    assert.equal(fixture.transport.groups.find(({ id }) => id === groupId)?.disabled, false);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test("Admin's restore is refused, asking Slack nothing, while another Agent in Slack took the handle", async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    const published = await supportAgentRequest(fixture.app, 'POST', '/channels', { workspaceId: 'T_TEST', channelId: 'C_SUPPORT' });
    const groupId = published.body.agent.slackPresence.userGroupId as string;
    const archived = await supportAgentRequest(fixture.app, 'POST', '/archive', { expectedRevision: published.body.agent.revision });
    assert.equal(archived.status, 200);
    await appAgentHolding(fixture.store, 'support');

    const restored = await supportAgentRequest(fixture.app, 'POST', '/restore', { expectedRevision: archived.body.agent.revision });
    assert.equal(restored.status, 409);
    assert.equal(restored.body.error, 'handle_collision');
    assert.equal(restored.body.message, 'Another Agent in Slack uses @support. Rename or archive that Agent, then restore this one.');
    assert.equal((await fixture.store.getAgent('agent_support')).lifecycle, 'archived');
    assert.equal(fixture.transport.groups.find(({ id }) => id === groupId)?.disabled, true, 'the group stays off');

    // An Agent that was never in Slack is refused the same way.
    const draft = await fixture.store.createAgent({
      id: 'agent_draft', name: 'Desk', instructions: 'Answer the desk.', enabled: true, lifecycle: 'active',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const parked = await fixture.store.updateAgent(draft.id, {
      lifecycle: 'archived', slackPresence: { ...draft.slackPresence!, requestedHandle: 'support', normalizedHandle: 'support' },
    }, draft.revision, 'system');
    const draftRestore = await fixture.app.request('http://localhost/admin/api/agents/agent_draft/restore', {
      method: 'POST', headers: auth(), body: JSON.stringify({ expectedRevision: parked.revision }),
    });
    assert.equal(draftRestore.status, 409);
    assert.equal(((await draftRestore.json()) as Record<string, unknown>).error, 'handle_collision');
    assert.equal((await fixture.store.getAgent('agent_draft')).lifecycle, 'archived');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin deletes an Agent only after archive has turned its Slack handle off', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    const published = await supportAgentRequest(fixture.app, 'POST', '/channels', {
      workspaceId: 'T_TEST', channelId: 'C_SUPPORT',
    });
    assert.equal(published.status, 201);
    const groupId = published.body.agent.slackPresence.userGroupId as string;
    await fixture.store.deleteAgentChannelGrant('T_TEST', 'C_SUPPORT', 'agent_support', 'system');
    const remove = async () => {
      const agent = await fixture.store.getAgent('agent_support');
      return fixture.app.request('http://localhost/admin/api/agents/agent_support', {
        method: 'DELETE', headers: auth(),
        body: JSON.stringify({
          expectedRevision: agent.revision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(agent.credentialIncarnation),
        }),
      });
    };

    const early = await remove();
    assert.equal(early.status, 409, await early.clone().text());
    assert.deepEqual(await early.json(), {
      error: 'agent_still_in_slack',
      message: 'Archive Support Triage first, then delete it. Archiving takes it out of its Slack Channels and turns off its Slack handle.',
    });
    assert.equal((await fixture.store.getAgent('agent_support')).lifecycle, 'active', 'the Agent is kept');

    const agent = await fixture.store.getAgent('agent_support');
    const archived = await supportAgentRequest(fixture.app, 'POST', '/archive', { expectedRevision: agent.revision });
    assert.equal(archived.status, 200);
    assert.equal(fixture.transport.groups.find(({ id }) => id === groupId)?.disabled, true);

    const deleted = await remove();
    assert.equal(deleted.status, 204, await deleted.clone().text());
    await assert.rejects(fixture.store.getAgent('agent_support'), UnknownAgentError);
    assert.equal(fixture.transport.groups.find(({ id }) => id === groupId)?.disabled, true,
      'the handle stays off in Slack');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin deletes an archived Agent that still owns a Slack thread route', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    // An Agent created in Slack owns the thread its welcome posted in.
    await fixture.store.putAgentThreadRoute({
      workspaceId: 'T_TEST', channelId: 'D_OWNER', threadTs: '1790000000.000100', agentId: 'agent_support', agentGeneration: 1,
    });
    await fixture.store.putSlackPublicContext({
      workspaceId: 'T_TEST', channelId: 'D_OWNER', rootTs: '1790000000.000100', messageTs: '1790000000.000100',
      role: 'human', text: 'Set up a support Agent.',
    });
    const archived = await supportAgentRequest(fixture.app, 'POST', '/archive', {
      expectedRevision: (await fixture.store.getAgent('agent_support')).revision,
    });
    assert.equal(archived.status, 200);
    const agent = await fixture.store.getAgent('agent_support');
    const deleted = await fixture.app.request('http://localhost/admin/api/agents/agent_support', {
      method: 'DELETE', headers: auth(),
      body: JSON.stringify({
        expectedRevision: agent.revision,
        credentialConfigurationBinding: agentCredentialConfigurationBinding(agent.credentialIncarnation),
      }),
    });
    assert.equal(deleted.status, 204, await deleted.clone().text());
    await assert.rejects(fixture.store.getAgent('agent_support'), UnknownAgentError);
    assert.equal(await fixture.store.getAgentThreadRoute('T_TEST', 'D_OWNER', '1790000000.000100'), undefined,
      'the thread falls back to ordinary routing');
    assert.deepEqual(await fixture.store.listSlackPublicContext('T_TEST', 'D_OWNER', '1790000000.000100'), [],
      'the thread record goes with the route');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin deletes an archived Agent that had routines', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    for (const scheduleId of ['routine_deleted_digest', 'routine_weekly_digest']) {
      await fixture.store.putAgentScheduleReference({
        scheduleId, agentId: 'agent_support', workspaceId: 'T_TEST',
        channelId: 'C_SUPPORT', createdByMembershipId: 'membership_test_owner',
        runsAsMembershipId: 'membership_test_owner', authorityReceiptId: 'schedule_authority_owner',
        requiredConnectionAccountIds: [], state: 'active',
      }, undefined, 'system');
    }
    // Deleting a routine retires its reference rather than removing it.
    assert.equal(await fixture.store.retireAgentScheduleReference('routine_deleted_digest', 'system'), true);
    const archived = await supportAgentRequest(fixture.app, 'POST', '/archive', {
      expectedRevision: (await fixture.store.getAgent('agent_support')).revision,
    });
    assert.equal(archived.status, 200);
    assert.deepEqual((await fixture.store.listAgentScheduleReferences('agent_support')).map(({ state }) => state),
      ['archived', 'paused']);
    const agent = await fixture.store.getAgent('agent_support');
    const deleted = await fixture.app.request('http://localhost/admin/api/agents/agent_support', {
      method: 'DELETE', headers: auth(),
      body: JSON.stringify({
        expectedRevision: agent.revision,
        credentialConfigurationBinding: agentCredentialConfigurationBinding(agent.credentialIncarnation),
      }),
    });
    assert.equal(deleted.status, 204, await deleted.clone().text());
    await assert.rejects(fixture.store.getAgent('agent_support'), UnknownAgentError);
    assert.equal(await fixture.store.getAgentScheduleReference('routine_deleted_digest'), undefined,
      'the deleted routine\'s reference goes with the Agent');
    assert.equal(await fixture.store.getAgentScheduleReference('routine_weekly_digest'), undefined,
      'the paused routine\'s reference goes with the Agent');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

function onePixelPng(pixel: readonly number[]): Uint8Array {
  const crc32 = (value: Uint8Array) => {
    let crc = 0xffffffff;
    for (const byte of value) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const typeBytes = new TextEncoder().encode(type);
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set(typeBytes, 4);
    out.set(data, 8);
    const crcInput = new Uint8Array(typeBytes.length + data.length);
    crcInput.set(typeBytes, 0);
    crcInput.set(data, typeBytes.length);
    new DataView(out.buffer).setUint32(8 + data.length, crc32(crcInput));
    return out;
  };
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, 1);
  new DataView(header.buffer).setUint32(4, 1);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', new Uint8Array(deflateSync(Uint8Array.from([0, ...pixel])))),
    chunk('IEND', new Uint8Array()),
  ]);
}


for (const role of ['owner', 'member'] as const) {
  test(`an Agent a ${role} creates in Admin may be DMed by its creator, Owners, and Admins before Channel publication`, async () => {
    const principal: AuthPrincipal = {
      userId: 'user_test_owner', membershipId: 'membership_test_owner', organizationId: 'org_oss',
      role, authenticatorKind: 'test_slack_session', credentialId: 'session_creator',
      correlationId: 'request_creator', machine: false,
    };
    const sourceIdentity = identity();
    const directory = {
      ...sourceIdentity,
      getMembership: async (id: string) => {
        const membership = await sourceIdentity.getMembership(id);
        return membership ? { ...membership, role } : undefined;
      },
    } as IdentityStore;
    const fixture = harness(new FakeTransport(), {
      identity: testAdminAuthority(TOKEN, undefined, directory, principal).identity,
    }, {}, principal);
    try {
      await createAgent(fixture.app);
      const selected = await fixture.store.getAgent('agent_support');
      assert.equal(selected.lifecycle, 'active');
      assert.equal(selected.slackPresence?.desiredState, 'unpublished');
      assert.equal(selected.creatorMembershipId, principal.membershipId);
      assert.deepEqual(await fixture.store.listAgentChannelGrants('T_TEST'), []);
      const response = await fixture.app.request('http://localhost/admin/api/agents/agent_support', { headers: auth() });
      assert.equal(response.status, 200);
      const body = await response.json() as Record<string, any>;
      assert.equal(selected.unplacedDmAccess, 'creator_and_admins');
      assert.equal(body.agent.unplacedDmAccess, 'creator_and_admins');
      assert.equal(body.agent.canChangeUnplacedDmAccess, true, 'its creator may change it');
      assert.equal(body.agent.whereItWorks.privateUseAudience, 'creator_and_admins');
      const { resolvePrivateAgentAccess } = await import('../src/slack/agent-access.ts');
      const access = (membershipId: string, asker: AuthPrincipal['role']) => resolvePrivateAgentAccess({
        agent: selected, workspaceId: 'T_TEST', grants: [], transport: fixture.transport,
        actor: { fullMember: true, slackUserId: 'U_OWNER', membershipId, role: asker },
      });
      assert.deepEqual(await access(principal.membershipId, role), { status: 'allowed', audience: 'creator_and_admins' });
      assert.deepEqual(await access('another_admin', 'admin'), { status: 'allowed', audience: 'creator_and_admins' });
      assert.deepEqual(await access('another_member', 'member'), { status: 'denied', audience: 'creator_and_admins' });
    } finally { fixture.store.close(); fixture.settings.close(); }
  });
}


test('only an Agent\'s creator may change who can DM it in no Channel; Owners and Admins edit everything else', async () => {
  const creator = harness();
  const others = (['owner', 'admin'] as const).map((role) => ({
    role,
    fixture: harness(new FakeTransport(), {}, { store: creator.store, settings: creator.settings }, {
      userId: `user_${role}`, membershipId: `membership_${role}`, organizationId: 'org_oss', role,
      authenticatorKind: 'test_slack_session', credentialId: `session_${role}`, correlationId: `request_${role}`,
      machine: false,
    }),
  }));
  const patch = (fixture: ReturnType<typeof harness>, body: Record<string, unknown>) =>
    fixture.app.request('http://localhost/admin/api/agents/agent_support', {
      method: 'PATCH', headers: auth(), body: JSON.stringify(body),
    });
  const stored = async () => creator.store.getAgent('agent_support');
  try {
    await createAgent(creator.app);
    for (const { role, fixture } of others) {
      const detail = await (await fixture.app.request('http://localhost/admin/api/agents/agent_support', { headers: auth() }))
        .json() as Record<string, any>;
      assert.equal(detail.agent.unplacedDmAccess, 'creator_and_admins');
      assert.equal(detail.agent.canChangeUnplacedDmAccess, false, `${role} is not its creator`);

      const before = await stored();
      const refused = await patch(fixture, { expectedRevision: before.revision, unplacedDmAccess: 'creator_only' });
      assert.equal(refused.status, 403, await refused.clone().text());
      assert.deepEqual(await refused.json(), { error: 'forbidden' });
      assert.deepEqual(await stored(), before, `${role}'s refused change leaves the Agent as it was`);

      const renamed = await patch(fixture, {
        expectedRevision: before.revision, name: `Renamed by ${role}`, unplacedDmAccess: 'creator_and_admins',
      });
      assert.equal(renamed.status, 200, await renamed.clone().text());
      assert.equal((await stored()).unplacedDmAccess, 'creator_and_admins', 'an edit that keeps the value is allowed');
      const instructed = await patch(fixture, { expectedRevision: (await stored()).revision, instructions: 'Answer briefly.' });
      assert.equal(instructed.status, 200, await instructed.clone().text());
      assert.equal((await stored()).unplacedDmAccess, 'creator_and_admins', 'an edit that leaves it out keeps it');
    }

    const limited = await patch(creator, { expectedRevision: (await stored()).revision, unplacedDmAccess: 'creator_only' });
    assert.equal(limited.status, 200, await limited.clone().text());
    const body = await limited.json() as Record<string, any>;
    assert.equal(body.agent.unplacedDmAccess, 'creator_only');
    assert.equal(body.agent.canChangeUnplacedDmAccess, true);
    assert.equal(unplacedDmAccessOf(await stored()), 'creator_only');
  } finally {
    creator.store.close();
    creator.settings.close();
  }
});

test('Admin Retry finishes a denied archive before pending channel publication', async () => {
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    const published = await fixture.app.request('http://localhost/admin/api/agents/agent_support/channels', {
      method: 'POST', headers: auth(), body: JSON.stringify({ workspaceId: 'T_TEST', channelId: 'C_SUPPORT' }),
    });
    const publishedBody = await published.json() as Record<string, any>;
    assert.equal(published.status, 201);
    await fixture.store.putAgentChannelGrant({ workspaceId: 'T_TEST', channelId: 'C_PENDING',
      agentId: 'agent_support', status: 'pending', createdByMembershipId: 'membership_owner' }, undefined, 'system');
    fixture.transport.disableUserGroup = async () => { throw new SlackTransportError('usergroups.disable', 'permission_denied'); };
    const denied = await fixture.app.request('http://localhost/admin/api/agents/agent_support/archive', {
      method: 'POST', headers: auth(), body: JSON.stringify({ expectedRevision: publishedBody.agent.revision }),
    });
    assert.equal(denied.status, 409);
    const denial = await denied.json() as Record<string, any>;
    assert.match(denial.recovery.title, /archiving/);
    assert.equal(denial.agent.slackPresence.desiredState, 'disabled');
    const group = fixture.transport.groups.find(({ id }) => id === publishedBody.agent.slackPresence.userGroupId)!;
    group.disabled = true; // An authorized Slack admin disabled exactly this handle.
    fixture.transport.enableUserGroup = async () => { throw new Error('archive retry must not enable'); };
    const retried = await fixture.app.request('http://localhost/admin/api/agents/agent_support/slack/retry', {
      method: 'POST', headers: auth(), body: JSON.stringify({ workspaceId: 'T_TEST' }),
    });
    assert.equal(retried.status, 200, await retried.clone().text());
    const body = await retried.json() as Record<string, any>;
    assert.equal(body.agent.lifecycle, 'archived');
    assert.equal(body.agent.slackPresence.desiredState, 'disabled');
    assert.equal(body.agent.slackPresenceRecovery, null);
    assert.equal(group.disabled, true);
    assert.deepEqual(await fixture.store.listAgentChannelGrants(), []);
  } finally { fixture.store.close(); fixture.settings.close(); }
});

for (const recoverFromToken of [false, true]) {
test(`custom MCP ${recoverFromToken ? 'token recovery' : 'OAuth creation'} requires tool approval and revision checks`, async () => {
  let accountId = '';
  let startedInput: StartMcpOAuthInput | undefined;
  const fixture = harness(new FakeTransport(), {
    startMcpOAuth: async (input) => {
      startedInput = input;
      return {
        authorizationUrl: new URL('https://linear.example.test/oauth?state=opaque'),
        state: 'opaque',
      };
    },
    completeMcpOAuth: async () => ({
      ref: { agentId: accountId, connectionId: 'account' },
      ...(startedInput?.accountRevision !== undefined
        ? { accountRevision: startedInput.accountRevision }
        : {}),
      ...(startedInput?.oauthAttemptId ? { oauthAttemptId: startedInput.oauthAttemptId } : {}),
      ...(startedInput?.authorizationAuthority
        ? { authorizationAuthority: startedInput.authorizationAuthority }
        : {}),
      returnAgentId: 'agent_support',
    }),
    resolveMcpOAuthToken: async () => 'oauth-access-token',
    discoverMcp: async (input) => {
      // Create lists a key-optional server's tools with the key the person typed.
      if (input.headers['x-custom-key'] === 'Token old-header-secret') return listedTools([{ name: 'search_issues' }]);
      assert.equal(input.headers.Authorization, 'Bearer oauth-access-token');
      return listedTools([{ name: 'search_issues' }, { name: 'create_issue' }]);
    },
    identifyMcp: async () => ({ workspaceName: 'Acme Linear', accountName: 'Owner' }),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    await fixture.store.updateAgent('agent_support', { creatorMembershipId: 'another_creator' }, undefined, 'system');
    const { enroll } = await import('./fixtures/engine-binding.ts');
    await enroll(fixture.store, 'agent_support');
    const created = await fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'linear', label: 'Linear',
          allowedCapabilities: [], ...(recoverFromToken ? { credential: 'old-header-secret' } : {}),
          mcp: {
            id: 'linear', displayName: 'Linear', url: 'https://mcp.linear.app/mcp',
            transport: 'streamable-http', authMode: recoverFromToken ? 'none' : 'oauth',
            headerNames: recoverFromToken ? ['x-custom-key'] : [],
            ...(recoverFromToken ? { credentialHeaderName: 'x-custom-key', credentialValuePrefix: 'Token ', credentialOptional: true } : {}), enabled: true,
            lifecycleStatus: 'pending', statusText: '', discoveredTools: [], allowedTools: [],
            oauthScope: 'read write',
          },
        }),
      },
    );
    assert.equal((await fixture.store.getAgentFunding('agent_support')).kind, 'unavailable');
    assert.equal(created.status, 201, await created.clone().text());
    const createdBody = await created.json() as Record<string, any>;
    accountId = createdBody.account.id;
    assert.equal(createdBody.account.lifecycle, recoverFromToken ? 'ready' : 'needs_attention');
    if (recoverFromToken) {
    await enroll(fixture.store, 'agent_support');
    const converted = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/mcp/authentication`,
      { method: 'PUT', headers: auth(), body: JSON.stringify({ expectedRevision: createdBody.account.revision, authMode: 'oauth' }) },
    );
    assert.equal(converted.status, 200, await converted.clone().text());
    assert.equal((await fixture.store.getAgentFunding('agent_support')).kind, 'unavailable');
    const conversion = await converted.json() as Record<string, any>;
    assert.equal(conversion.account.id, accountId);
    assert.equal(conversion.account.ownerKind, 'team');
    assert.equal(conversion.account.lifecycle, 'needs_attention');
    assert.equal(conversion.account.policy.credentialHeaderName, undefined);
    assert.equal(conversion.account.policy.credentialValuePrefix, undefined);
    assert.equal(conversion.account.policy.credentialOptional, undefined);
    assert.deepEqual(conversion.account.policy.headerNames, []);
    }


    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/mcp/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(started.status, 200, await started.clone().text());
    assert.deepEqual(startedInput?.ref, { agentId: accountId, connectionId: 'account' });
    assert.equal(startedInput?.returnAgentId, 'agent_support');
    assert.equal(typeof startedInput?.accountRevision, 'number');
    assert.match(
      startedInput?.oauthAttemptId ?? '',
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    const callback = await fixture.app.request(
      'http://localhost/oauth/callback?state=opaque&code=accepted',
    );
    assert.equal(callback.status, 303, await callback.clone().text());
    assert.equal(
      callback.headers.get('location'),
      `/admin/agents/agent_support?oauth=connected&connection=${encodeURIComponent(accountId)}&lane=mcp`,
    );
    const account = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find((candidate) => candidate.id === accountId);
    assert.equal(account?.lifecycle, 'ready');
    assert.deepEqual(account?.identity, { workspaceName: 'Acme Linear', accountName: 'Owner' });
    assert.deepEqual(
      account?.policy.kind === 'mcp' ? account.policy.allowedTools : [],
      [],
    );
    assert.ok(account);
    const saveTools = (allowedTools: string[], expectedRevision = account.revision, agentId = 'agent_support') => fixture.app.request(
      `http://localhost/admin/api/agents/${agentId}/connections/${accountId}/mcp/tools`,
      { method: 'PUT', headers: auth(), body: JSON.stringify({ allowedTools, expectedRevision }) },
    );
    assert.equal((await saveTools(['unknown_tool'])).status, 400);
    assert.equal((await saveTools(['search_issues'], account.revision - 1)).status, 409);
    const saved = await saveTools(['search_issues']);
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.equal((await saveTools(['create_issue'])).status, 409);
    const latest = (await fixture.store.listConnectionAccounts('T_TEST')).find((entry) => entry.id === accountId);
    assert.deepEqual(latest?.policy.kind === 'mcp' ? latest.policy.allowedTools : [], ['search_issues']);
    const savePolicy = (toolPolicies: unknown) => fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/mcp/tools`,
      { method: 'PUT', headers: auth(), body: JSON.stringify({
        allowedTools: ['search_issues'], expectedRevision: latest!.revision, toolPolicies,
      }) },
    );
    assert.equal((await savePolicy({ create_issue: { effect: 'read' } })).status, 400);
    const policySaved = await savePolicy({ search_issues: { effect: 'read', argumentConstraints: { team: ['support'] } } });
    assert.equal(policySaved.status, 200, await policySaved.clone().text());
    const policyAccount = (await fixture.store.listConnectionAccounts('T_TEST')).find((entry) => entry.id === accountId);
    assert.deepEqual(policyAccount?.policy.kind === 'mcp' ? policyAccount.policy.toolPolicies : undefined,
      { search_issues: { effect: 'read', argumentConstraints: { team: ['support'] } } });
    // The editor sends only the allowed tools: one it dis-allows loses its read mark and keeps its limit, as a
    // write a test run never calls, and comes back with both when it is allowed again.
    const marksAfterSaving = async (allowedTools: string[]) => {
      const current = (await fixture.store.listConnectionAccounts('T_TEST')).find((entry) => entry.id === accountId)!;
      const response = await saveTools(allowedTools, current.revision);
      assert.equal(response.status, 200, await response.clone().text());
      const after = (await fixture.store.listConnectionAccounts('T_TEST')).find((entry) => entry.id === accountId);
      return after?.policy.kind === 'mcp' ? after.policy.toolPolicies : undefined;
    };
    const limitAsWrite = { search_issues: { effect: 'write', argumentConstraints: { team: ['support'] } } };
    assert.deepEqual(await marksAfterSaving(['create_issue']), limitAsWrite);
    // A reconnect keeps the limit too: from its start, so one the person abandons does, and through its callback.
    // Only the mark goes, here an old read mark from before the rule on the tool that is not allowed.
    const disallowed = (await fixture.store.listConnectionAccounts('T_TEST')).find((entry) => entry.id === accountId)!;
    await fixture.store.putConnectionAccount({
      ...disallowed,
      policy: { ...disallowed.policy, toolPolicies: { search_issues: { effect: 'read', argumentConstraints: { team: ['support'] } } } } as never,
    }, disallowed.revision, 'system');
    const reconnect = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/mcp/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(reconnect.status, 200, await reconnect.clone().text());
    const pending = (await fixture.store.listConnectionAccounts('T_TEST')).find((entry) => entry.id === accountId);
    assert.deepEqual(pending?.policy.kind === 'mcp' ? [pending.policy.allowedTools, pending.policy.toolPolicies] : null,
      [['create_issue'], limitAsWrite]);
    const reconnected = await fixture.app.request('http://localhost/oauth/callback?state=opaque&code=accepted');
    assert.equal(reconnected.status, 303, await reconnected.clone().text());
    assert.deepEqual(await marksAfterSaving(['search_issues', 'create_issue']), limitAsWrite);
    const unmarked = (await fixture.store.listConnectionAccounts('T_TEST')).find((entry) => entry.id === accountId)!;
    assert.equal(unmarked.policy.kind, 'mcp');
    // A mark from before, on a tool that is not allowed, does not come back with it; a kept tool keeps its own.
    await fixture.store.putConnectionAccount({
      ...unmarked,
      policy: { ...unmarked.policy, allowedTools: ['create_issue'], toolPolicies: { search_issues: { effect: 'read' }, create_issue: { effect: 'write' } } } as never,
    }, unmarked.revision, 'system');
    assert.deepEqual(await marksAfterSaving(['search_issues', 'create_issue']), { create_issue: { effect: 'write' } });


    const oauthKeys = mcpOAuthSettingKeys(connectionAccountOAuthRef(accountId));
    await Promise.all(oauthKeys.map((key, index) => fixture.settings.setSetting(key, `secret-${index}`)));
    await enroll(fixture.store, 'agent_support');
    const revoked = await fixture.app.request(
      `http://localhost/admin/api/connections/${accountId}/revoke`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    assert.equal(revoked.status, 200, await revoked.clone().text());
    assert.equal((await fixture.store.getAgentFunding('agent_support')).kind, 'unavailable');
    assert.deepEqual(await fixture.settings.getSettings(oauthKeys), oauthKeys.map(() => undefined));
    assert.equal(
      (await fixture.store.listConnectionAccounts('T_TEST')).find((candidate) => candidate.id === accountId)?.lifecycle,
      'revoked',
    );
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

}

const keyOwner: AuthPrincipal = {
  userId: 'user_key_owner', membershipId: 'membership_key_owner', organizationId: 'org_oss',
  role: 'owner', authenticatorKind: 'test_slack_session', credentialId: 'session_key_owner',
  correlationId: 'request_key_owner', machine: false,
};

const keyedApiPolicy: ConnectionAccountPolicy = {
  kind: 'api', allowedHosts: ['billing.example.test'], pathPrefixes: ['/v1'],
  headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], authMode: 'credential',
};

const keyedMcpPolicy: ConnectionAccountPolicy = {
  kind: 'mcp', url: 'https://mcp.tracker.example/mcp', transport: 'streamable-http', authMode: 'bearer',
  headerNames: [], discoveredTools: [], allowedTools: ['search'],
};

async function seedKeyAgent(fixture: ReturnType<typeof harness>, editPolicy: 'creator_and_admins' | 'all_workspace_members' = 'creator_and_admins') {
  await fixture.store.ensureWorkspaceInstallation({ workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct' });
  await fixture.store.createAgent({
    id: 'agent_support', name: 'Support', instructions: 'Answer support questions.', enabled: true,
    lifecycle: 'active', creatorMembershipId: keyOwner.membershipId, editPolicy, configurationGeneration: 1,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
}

async function createKeyAccount(
  fixture: ReturnType<typeof harness>,
  policy: ConnectionAccountPolicy,
  options: { principal?: AuthPrincipal; ownerKind?: 'team' | 'member'; credential?: string } = {},
): Promise<ConnectionAccount> {
  const { account } = await new ConnectionAccountService({ config: fixture.store, settings: fixture.settings }).createForAgent({
    principal: options.principal ?? keyOwner, agentId: 'agent_support', workspaceId: 'T_TEST',
    ownerKind: options.ownerKind ?? 'team', providerId: policy.kind === 'api' ? 'billing' : 'tracker', label: 'Billing',
    policy, pendingSetup: true, ...(options.credential ? { credential: options.credential } : {}),
  });
  return account;
}

function putAccountKey(app: Hono, accountId: string, expectedRevision: number, credential: string) {
  return app.request(`http://localhost/admin/api/agents/agent_support/connections/${accountId}/credential`, {
    method: 'PUT', headers: auth(), body: JSON.stringify({ expectedRevision, credential }),
  });
}

async function storedAccount(fixture: ReturnType<typeof harness>, accountId: string): Promise<ConnectionAccount> {
  const account = (await fixture.store.listConnectionAccounts('T_TEST')).find(({ id }) => id === accountId);
  assert.ok(account, `${accountId} is stored`);
  return account;
}

for (const policy of [keyedApiPolicy, keyedMcpPolicy]) {
  test(`Admin saves the key a pending ${policy.kind === 'api' ? 'API credential' : 'MCP bearer'} account waits for`, async () => {
    const fixture = harness(undefined, { discoverMcp: async () => listedTools([{ name: 'search' }]) });
    try {
      await seedKeyAgent(fixture);
      const pending = await createKeyAccount(fixture, policy);
      assert.equal(pending.lifecycle, 'pending');

      const stale = await putAccountKey(fixture.app, pending.id, pending.revision + 1, 'sk-stale');
      assert.equal(stale.status, 409);
      assert.equal((await stale.json() as { error: string }).error, 'revision_conflict');
      assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), undefined,
        'a stale revision writes no secret');
      assert.equal((await storedAccount(fixture, pending.id)).lifecycle, 'pending');

      await fixture.store.updateAgent('agent_support', { creatorMembershipId: 'another_creator' }, undefined, 'system');
      await (await import('./fixtures/engine-binding.ts')).enroll(fixture.store, 'agent_support');
      // An API key is checked at the connection's first prefix; an MCP key lists the server's tools.
      const keyed = await withConnectionNetwork(() => Response.json({ invoices: [] }), async () =>
        putAccountKey(fixture.app, pending.id, pending.revision, '  sk-live  '));
      const text = await keyed.text();
      assert.equal(keyed.status, 200, text);
      assert.equal((await fixture.store.getAgentFunding('agent_support')).kind, 'unavailable');
      assert.equal(text.includes('sk-live'), false, 'the key is never echoed');
      assert.equal(text.includes(pending.secretRefId), false);
      const { account } = JSON.parse(text) as { account: Record<string, unknown> };
      assert.deepEqual([account.id, account.lifecycle, account.credentialConfigured], [pending.id, 'ready', true]);
      assert.equal((await storedAccount(fixture, pending.id)).lifecycle, 'ready');
      assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), 'sk-live');

      const again = await withConnectionNetwork((request) => request.headers.get('authorization') === 'Bearer sk-replaced'
        ? Response.json({}) : Response.json({}, { status: 401 }), async () =>
        putAccountKey(fixture.app, pending.id, account.revision as number, 'sk-replaced'));
      assert.equal(again.status, 200, 'a ready account takes a key that passes its check');
      assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), 'sk-replaced');
    } finally {
      fixture.store.close();
      fixture.settings.close();
    }
  });
}

// U6b-1: a key stored in a shape this build doesn't send is never saved, and Admin says why rather than failing.
test('Admin saves no key for a connection whose key shape this build does not send, and says why', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const keyed = keyedMcpPolicy as Extract<ConnectionAccountPolicy, { kind: 'mcp' }>;
    // Two keys to an MCP server: a shape this build doesn't send yet. Every API key shape is sendable (U6b-6).
    const pending = await createKeyAccount(fixture, {
      ...keyed, authMode: 'bearer', headerNames: [],
      keySending: { kind: 'parts', parts: [{ label: 'Key', query: 'key' }, { label: 'Token', query: 'token' }] },
    });
    let sent = false;
    const answer = await withConnectionNetwork(() => { sent = true; return Response.json({}); },
      async () => putAccountKey(fixture.app, pending.id, pending.revision, 'sk-query'));
    const text = await answer.text();
    assert.equal(answer.status, 422, text);
    assert.equal(text.includes('sk-query'), false, 'the key is never echoed');
    assert.deepEqual(JSON.parse(text), {
      error: 'key_not_saved',
      message: 'This version of Chickpea can\'t send this connection\'s key yet, so nothing was sent.',
      reason: 'inconclusive',
    });
    assert.equal(sent, false);
    assert.deepEqual(await storedAccount(fixture, pending.id), pending, 'the account is as it was');
    assert.equal(await fixture.settings.getSetting(connectionAccountSecretSettingKey(pending.secretRefId)), undefined);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

// U6b-2. Defect caught: Admin's key editor taking one value for HTTP Basic, so the person encodes user:pass by hand.
test('Admin\'s key editor takes HTTP Basic\'s username and password, composes them, and keeps a working pair over a refused one', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const pending = await createKeyAccount(fixture, { ...keyedApiPolicy, headerValuePrefix: 'Basic ', checkRequest: { method: 'GET', path: '/v1/invoices' } });
    const put = (revision: number, body: Record<string, unknown>) => fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${pending.id}/credential`,
      { method: 'PUT', headers: auth(), body: JSON.stringify({ expectedRevision: revision, ...body }) },
    );
    const pair = (username: string, password: string) => `Basic ${btoa(`${username}:${password}`)}`;
    const billing = (accepted: string[]) => (request: StubbedRequest) => accepted.includes(request.headers.get('authorization') ?? '')
      ? Response.json({ invoices: [] }) : Response.json({ message: 'invalid credentials' }, { status: 401 });

    const saved = await withConnectionNetwork(billing([pair('ana@example.com', 'first-token-0123')]), async (requests) => {
      const answer = await put(pending.revision, { username: ' ana@example.com ', password: 'first-token-0123' });
      assert.deepEqual(requests.map(({ headers }) => headers.get('authorization')), [pair('ana@example.com', 'first-token-0123')]);
      return answer;
    });
    const text = await saved.text();
    assert.equal(saved.status, 200, text);
    assert.equal(text.includes('first-token-0123'), false, 'the password is never echoed');
    assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), btoa('ana@example.com:first-token-0123'));
    const ready = await storedAccount(fixture, pending.id);

    // Replace key: a pair the service refuses keeps the current one; one already encoded is refused unsent.
    const refused = await withConnectionNetwork(billing([pair('ana@example.com', 'first-token-0123')]), async () =>
      put(ready.revision, { username: 'ana@example.com', password: 'second-token-0123' }));
    assert.equal(refused.status, 422);
    assert.equal((await refused.json() as { error: string }).error, 'key_not_replaced');
    let sent = 0;
    const encoded = await withConnectionNetwork(() => { sent += 1; return Response.json({}); }, async () =>
      put(ready.revision, { username: btoa('ana@example.com:second-token-0123'), password: '' }));
    assert.equal(encoded.status, 400);
    assert.match((await encoded.json() as { message: string }).message, /already encoded together/);
    assert.equal(sent, 0, 'nothing is sent');
    assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), btoa('ana@example.com:first-token-0123'));

    const replaced = await withConnectionNetwork(billing([pair('ana@example.com', 'second-token-0123')]), async () =>
      put(ready.revision, { username: 'ana@example.com', password: 'second-token-0123' }));
    assert.equal(replaced.status, 200, await replaced.clone().text());
    assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), btoa('ana@example.com:second-token-0123'));
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin refuses a username and password for a connection that takes one key, and a body with both or neither', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const pending = await createKeyAccount(fixture, keyedApiPolicy);
    for (const body of [
      { username: 'ana@example.com', password: 'token-0123' },
      { credential: 'sk-live', username: 'ana@example.com' },
      { password: 'token-0123' },
      {},
    ]) {
      const answer = await fixture.app.request(`http://localhost/admin/api/agents/agent_support/connections/${pending.id}/credential`, {
        method: 'PUT', headers: auth(), body: JSON.stringify({ expectedRevision: pending.revision, ...body }),
      });
      assert.equal(answer.status, 400, JSON.stringify(body));
    }
    assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), undefined);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

// U4c: one save rule on every door. A key whose check fails is saved unused beside its reason, which the row shows.
test('Admin keeps a key whose check fails unused beside its reason, and a working key makes the connection ready', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const pending = await createKeyAccount(fixture, { ...keyedApiPolicy, checkRequest: { method: 'GET', path: '/v1/invoices' } });
    const billing = (request: StubbedRequest) => request.headers.get('authorization') === 'Bearer sk-right'
      ? Response.json({ invoices: [] })
      : Response.json({ message: 'invalid token' }, { status: 401 });

    const wrong = await withConnectionNetwork(billing, async () => putAccountKey(fixture.app, pending.id, pending.revision, 'sk-wrong'));
    const text = await wrong.text();
    assert.equal(wrong.status, 422, text);
    assert.equal(text.includes('sk-wrong'), false, 'the key is never echoed');
    const { error, message, reason, account } = JSON.parse(text) as {
      error: string; message: string; reason: string; account: ConnectionAccount & { credentialConfigured: boolean };
    };
    assert.deepEqual([error, reason, message],
      ['key_not_in_use', 'key_rejected', 'Chickpea saved this key, but it isn\'t in use yet. billing.example.test rejected this key.']);
    assert.deepEqual([account.lifecycle, account.credentialConfigured], ['pending', false]);
    assert.deepEqual(account.policy.kind === 'api' ? [account.policy.pendingKey?.code, account.policy.pendingKey?.summary] : [],
      ['key_rejected', 'billing.example.test rejected this key.'], 'the row says the key is saved but not working, and why');
    assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), 'sk-wrong');

    const right = await withConnectionNetwork(billing, async () => putAccountKey(fixture.app, pending.id, account.revision, 'sk-right'));
    assert.equal(right.status, 200, await right.clone().text());
    const ready = await storedAccount(fixture, pending.id);
    assert.equal(ready.lifecycle, 'ready');
    assert.equal(ready.policy.kind === 'api' ? ready.policy.pendingKey : 'not api', undefined);
    assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), 'sk-right');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin\'s Set up checks a key at the address the person names when the stored check lands nowhere', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const pending = await createKeyAccount(fixture, { ...keyedApiPolicy, checkRequest: { method: 'GET', path: '/v1' } });
    const billing = (request: StubbedRequest) => new URL(request.url).pathname !== '/v1/invoices'
      ? Response.json({ message: 'no route' }, { status: 404 })
      : request.headers.get('authorization') === 'Bearer sk-right' ? Response.json({ invoices: [] }) : Response.json({}, { status: 401 });
    const unchecked = await withConnectionNetwork(billing, async () => putAccountKey(fixture.app, pending.id, pending.revision, 'sk-right'));
    assert.equal(unchecked.status, 422);
    const body = await unchecked.json() as { reason: string; account: ConnectionAccount };
    assert.equal(body.reason, 'path_not_found', 'the editor then asks for an address to check');
    const named = await withConnectionNetwork(billing, async () => fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${pending.id}/credential`,
      { method: 'PUT', headers: auth(), body: JSON.stringify({ expectedRevision: body.account.revision, credential: 'sk-right', checkPath: '/v1/invoices' }) },
    ));
    assert.equal(named.status, 200, await named.clone().text());
    const ready = await storedAccount(fixture, pending.id);
    assert.equal(ready.lifecycle, 'ready');
    assert.deepEqual(ready.policy.kind === 'api' ? ready.policy.checkRequest : undefined, { method: 'GET', path: '/v1/invoices' });
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

// Defect caught: a typed key and its "not working yet" note outliving the change that made the connection a sign-in.
test('Admin\'s change to a sign-in deletes the key the connection held and its pending reason', async () => {
  const fixture = harness(undefined, { discoverMcp: async () => { throw Object.assign(new Error('Unauthorized'), { code: 401 }); } });
  try {
    await seedKeyAgent(fixture);
    const pending = await createKeyAccount(fixture, keyedMcpPolicy);
    const typed = await putAccountKey(fixture.app, pending.id, pending.revision, 'sk-typed-token');
    assert.equal(typed.status, 422, await typed.clone().text());
    const held = await storedAccount(fixture, pending.id);
    assert.equal(held.policy.kind === 'mcp' ? held.policy.pendingKey?.code : undefined, 'key_rejected');
    assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), 'sk-typed-token');
    const signIn = (expectedRevision: number) => fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${pending.id}/mcp/authentication`,
      { method: 'PUT', headers: auth(), body: JSON.stringify({ expectedRevision, authMode: 'oauth' }) },
    );

    assert.equal((await signIn(held.revision + 1)).status, 409);
    assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), 'sk-typed-token',
      'a stale request deletes nothing');

    assert.equal((await signIn(held.revision)).status, 200);
    const after = await storedAccount(fixture, pending.id);
    assert.deepEqual(after.policy.kind === 'mcp' ? [after.lifecycle, after.policy.authMode, after.policy.pendingKey] : [],
      ['needs_attention', 'oauth', undefined]);
    assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), undefined,
      'a sign-in never inherits a key');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

/** A schedule that needs the account, active while the account is ready. */
async function scheduleNeeding(fixture: ReturnType<typeof harness>, accountId: string): Promise<() => Promise<string | undefined>> {
  await fixture.store.putAgentScheduleReference({
    scheduleId: 'schedule_billing', agentId: 'agent_support', workspaceId: 'T_TEST', channelId: 'C_BILLING',
    destinationKind: 'channel', destinationBindingDigest: null,
    createdByMembershipId: keyOwner.membershipId, runsAsMembershipId: keyOwner.membershipId,
    authorityReceiptId: 'authority_billing', requiredConnectionAccountIds: [accountId], state: 'active',
  }, undefined, 'system');
  return async () => (await fixture.store.getAgentScheduleReference('schedule_billing'))?.state;
}

test('Admin replaces a working API key only once the new key answers 2xx, and a failing key changes nothing', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const working = await createKeyAccount(fixture, { ...keyedApiPolicy, checkRequest: { method: 'GET', path: '/v1/invoices' } },
      { credential: 'sk-old' });
    assert.equal(working.lifecycle, 'ready');
    const schedule = await scheduleNeeding(fixture, working.id);
    // The service reads with the old key and the new one, and refuses every other key's request.
    const billing = (request: StubbedRequest) => ['Bearer sk-old', 'Bearer sk-new'].includes(request.headers.get('authorization') ?? '')
      ? Response.json({ invoices: [] })
      : Response.json({ message: 'missing scope' }, { status: 403 });

    for (const [credential, reason, message] of [
      ['sk-limited', 'not_permitted', /^billing\.example\.test refused this key's request\. .*Your current key is still in use\.$/],
    ] as const) {
      const refused = await withConnectionNetwork(billing, async (requests) => {
        const response = await putAccountKey(fixture.app, working.id, working.revision, credential);
        assert.deepEqual(requests.map(({ url, headers }) => [url, headers.get('authorization')]),
          [['https://billing.example.test/v1/invoices', `Bearer ${credential}`]], 'one check, at the stored read path');
        return response;
      });
      assert.equal(refused.status, 422);
      const body = await refused.json() as { error: string; message: string; reason: string };
      assert.deepEqual([body.error, body.reason], ['key_not_replaced', reason]);
      assert.match(body.message, message);
      assert.equal(JSON.stringify(body).includes(credential), false, 'the key is never echoed');
      assert.equal(await resolveConnectionAccountSecret(working, undefined, fixture.settings), 'sk-old');
      assert.deepEqual(await storedAccount(fixture, working.id), working, 'the account is unchanged');
      assert.equal(await schedule(), 'active', 'its schedule never paused');
    }

    const stale = await withConnectionNetwork(billing, async (requests) => {
      const response = await putAccountKey(fixture.app, working.id, working.revision + 1, 'sk-new');
      assert.deepEqual(requests, [], 'a stale revision sends nothing');
      return response;
    });
    assert.equal(stale.status, 409);
    assert.equal(await resolveConnectionAccountSecret(working, undefined, fixture.settings), 'sk-old');

    const replaced = await withConnectionNetwork(billing, async () => putAccountKey(fixture.app, working.id, working.revision, 'sk-new'));
    const text = await replaced.text();
    assert.equal(replaced.status, 200, text);
    assert.equal(text.includes('sk-new'), false);
    const after = await storedAccount(fixture, working.id);
    assert.deepEqual([after.lifecycle, after.revision], ['ready', working.revision + 1]);
    assert.deepEqual(after.policy, working.policy, 'the connection is the same one');
    assert.equal(await resolveConnectionAccountSecret(working, undefined, fixture.settings), 'sk-new');
    assert.equal(await schedule(), 'active');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

// Defects caught: a named address outside the connection, or one holding the key, got the key sent to it;
// a named address that answered 2xx was not stored, so the next check went back to the bare base URL.
test('Admin checks a new API key at the address the person names, only inside the connection, and keeps it as the check', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    // As Admin's create route stores it: the check is a GET of the base URL, where this API has nothing.
    const working = await createKeyAccount(fixture, { ...keyedApiPolicy, checkRequest: { method: 'GET', path: '/v1' } },
      { credential: 'sk-old' });
    const schedule = await scheduleNeeding(fixture, working.id);
    const billing = (request: StubbedRequest) => {
      if (new URL(request.url).pathname !== '/v1/invoices') return Response.json({}, { status: 404 });
      return request.headers.get('authorization') === 'Bearer sk-new'
        ? Response.json({ invoices: [] })
        : Response.json({ message: 'missing scope' }, { status: 403 });
    };
    const put = (credential: string, checkPath?: string) => withConnectionNetwork(billing, async (requests) => {
      const response = await fixture.app.request(`http://localhost/admin/api/agents/agent_support/connections/${working.id}/credential`, {
        method: 'PUT', headers: auth(),
        body: JSON.stringify({ expectedRevision: working.revision, credential, ...(checkPath === undefined ? {} : { checkPath }) }),
      });
      return { response, sent: requests.map(({ url }) => url) };
    });
    const unchanged = async (label: string) => {
      assert.equal(await resolveConnectionAccountSecret(working, undefined, fixture.settings), 'sk-old', `${label}: the old key stays`);
      assert.deepEqual(await storedAccount(fixture, working.id), working, `${label}: the account is unchanged`);
      assert.equal(await schedule(), 'active', `${label}: its schedule never paused`);
    };

    const bare = await put('sk-new');
    assert.equal(bare.response.status, 422);
    assert.equal((await bare.response.json() as { reason: string }).reason, 'path_not_found', 'the editor asks for an address on this reason');
    assert.deepEqual(bare.sent, ['https://billing.example.test/v1']);
    await unchanged('nothing at the stored check');

    for (const [label, checkPath, status] of [
      ['outside the connection', '/v2/invoices', 422],
      ['holding the key', '/v1/invoices?key=sk-new', 422],
      ['another host', 'https://elsewhere.example.test/v1/invoices', 400],
      ['another host, scheme-relative', '//elsewhere.example.test/v1/invoices', 400],
    ] as const) {
      const refused = await put('sk-new', checkPath);
      assert.equal(refused.response.status, status, label);
      assert.deepEqual(refused.sent, [], `${label}: the key is sent nowhere`);
      const body = await refused.response.text();
      assert.equal(body.includes('sk-new'), false, `${label}: the key is never echoed`);
      if (status === 422) assert.match(body, /Chickpea didn't send .*Your current key is still in use\./, label);
      await unchanged(label);
    }

    const limited = await put('sk-limited', '/v1/invoices');
    assert.equal(limited.response.status, 422);
    assert.equal((await limited.response.json() as { reason: string }).reason, 'not_permitted');
    assert.deepEqual(limited.sent, ['https://billing.example.test/v1/invoices']);
    await unchanged('a key the named address refuses');

    const replaced = await put('sk-new', '/v1/invoices');
    assert.equal(replaced.response.status, 200, await replaced.response.clone().text());
    assert.deepEqual(replaced.sent, ['https://billing.example.test/v1/invoices', 'https://billing.example.test/v1/invoices'],
      'at the named address: the new key, then a key that cannot work, which it refuses');
    const after = await storedAccount(fixture, working.id);
    assert.equal(after.lifecycle, 'ready');
    assert.deepEqual(after.policy, { ...working.policy, checkRequest: { method: 'GET', path: '/v1/invoices' } },
      'the address that showed the key works is the connection\'s check from now on');
    assert.equal(await resolveConnectionAccountSecret(working, undefined, fixture.settings), 'sk-new');
    assert.equal(await schedule(), 'active');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

// Defect caught (security review): the secret was written before the fenced account write, so a replacement that
// lost a race answered "This connection changed" with the new key already in the slot and the old one gone.
test('Admin\'s replacement that loses a race to another write leaves the old key in place', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const working = await createKeyAccount(fixture, { ...keyedApiPolicy, checkRequest: { method: 'GET', path: '/v1/invoices' } },
      { credential: 'sk-old' });
    const raced = await withConnectionNetwork(async () => {
      // Another write lands while the new key's check is out: a rename, which changes nothing the key reaches.
      const current = await storedAccount(fixture, working.id);
      await fixture.store.putConnectionAccount({ ...current, label: 'Billing (renamed)' }, current.revision, 'system');
      return Response.json({ invoices: [] });
    }, async () => putAccountKey(fixture.app, working.id, working.revision, 'sk-new'));
    assert.equal(raced.status, 409, await raced.clone().text());
    assert.equal(await resolveConnectionAccountSecret(working, undefined, fixture.settings), 'sk-old',
      'the answer says nothing changed, and nothing did');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin replaces a working MCP key only once the server lists its tools with it, and keeps the old key otherwise', async () => {
  const sent: string[] = [];
  const fixture = harness(undefined, {
    discoverMcp: async ({ headers }) => {
      const authorization = headers.authorization ?? headers.Authorization;
      sent.push(String(authorization));
      if (authorization !== 'Bearer sk-new') throw Object.assign(new Error('Unauthorized'), { code: 401 });
      return listedWithMore([{ name: 'search' }, { name: 'create_issue', readOnlyHint: false }]);
    },
  });
  try {
    await seedKeyAgent(fixture);
    const working = await createKeyAccount(fixture, {
      ...keyedMcpPolicy, discoveredTools: [{ name: 'search' }], allowedTools: ['search'],
    }, { credential: 'sk-old' });
    const schedule = await scheduleNeeding(fixture, working.id);

    const refused = await putAccountKey(fixture.app, working.id, working.revision, 'sk-wrong');
    assert.equal(refused.status, 422);
    const body = await refused.json() as { error: string; message: string; reason: string };
    assert.deepEqual([body.error, body.reason], ['key_not_replaced', 'key_rejected']);
    assert.match(body.message, /Your current key is still in use\.$/);
    assert.equal(await resolveConnectionAccountSecret(working, undefined, fixture.settings), 'sk-old');
    assert.deepEqual(await storedAccount(fixture, working.id), working);
    assert.equal(await schedule(), 'active');

    const before = Date.now();
    const replaced = await putAccountKey(fixture.app, working.id, working.revision, 'sk-new');
    assert.equal(replaced.status, 200, await replaced.clone().text());
    assert.deepEqual(sent, ['Bearer sk-wrong', 'Bearer sk-new'], 'only the server sees each key');
    const after = await storedAccount(fixture, working.id);
    assert.equal(after.lifecycle, 'ready');
    assert.ok(after.policy.kind === 'mcp');
    assert.deepEqual(after.policy.discoveredTools.map(({ name }) => name), ['search', 'create_issue'], 'the new key\'s tools are listed');
    assert.deepEqual(after.policy.allowedTools, ['search'], 'a new tool waits to be chosen');
    const { at, ...listed } = after.policy.toolsListed ?? { at: 0 };
    assert.ok(at >= before && at <= Date.now(), 'Replace key records when it listed the tools');
    assert.deepEqual(listed, { total: 70, more: true });
    assert.equal(await resolveConnectionAccountSecret(working, undefined, fixture.settings), 'sk-new');
    assert.equal(await schedule(), 'active');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin refuses a key for OAuth, keyless and disconnected accounts', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const refused: Array<[string, ConnectionAccount]> = [
      ['API OAuth', await createKeyAccount(fixture, { ...keyedApiPolicy, authMode: 'oauth', oauthProvider: 'google' })],
      ['MCP OAuth', await createKeyAccount(fixture, { ...keyedMcpPolicy, authMode: 'oauth' })],
      ['MCP without a credential', await createKeyAccount(fixture, { ...keyedMcpPolicy, authMode: 'none' })],
      // Its server lists tools with any key or none, so no check could refuse a wrong replacement.
      ['ready MCP with an optional key', await createKeyAccount(fixture, {
        ...keyedMcpPolicy, authMode: 'none', credentialHeaderName: 'x-api-key', credentialOptional: true,
      }, { credential: 'sk-optional' })],
    ];
    const disconnected = await createKeyAccount(fixture, keyedMcpPolicy);
    const revoked = await fixture.app.request(`http://localhost/admin/api/agents/agent_support/connections/${disconnected.id}`, {
      method: 'DELETE', headers: auth(),
    });
    assert.equal(revoked.status, 200, await revoked.clone().text());
    refused.push(['disconnected', await storedAccount(fixture, disconnected.id)]);

    for (const [name, account] of refused) {
      const secretBefore = await resolveConnectionAccountSecret(account, undefined, fixture.settings);
      const response = await putAccountKey(fixture.app, account.id, account.revision, 'sk-refused');
      assert.equal(response.status, 409, name);
      assert.equal((await response.json() as { error: string }).error, 'credential_entry_unavailable', name);
      assert.equal(await resolveConnectionAccountSecret(account, undefined, fixture.settings), secretBefore, name);
      assert.deepEqual(await storedAccount(fixture, account.id), account, `${name} is unchanged`);
    }
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin stores a trimmed connection guide, refuses one holding a key, and keeps it when the key is saved', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const create = (lane: 'api' | 'mcp', guide: string) => fixture.app.request(
      'http://localhost/admin/api/agents/agent_support/connections',
      {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          workspaceId: 'T_TEST', ownerKind: 'team', providerId: lane === 'api' ? 'billing' : 'tracker',
          label: lane === 'api' ? 'Billing' : 'Tracker', allowedCapabilities: [],
          [lane]: lane === 'api'
            ? {
                id: 'billing', displayName: 'Billing', allowedHosts: ['billing.example.test'], pathPrefixes: ['/v1'],
                headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], enabled: true,
                authMode: 'credential', guide,
              }
            : {
                id: 'tracker', displayName: 'Tracker', url: 'https://mcp.tracker.example/mcp',
                transport: 'streamable-http', authMode: 'bearer', headerNames: [], enabled: true,
                lifecycleStatus: 'pending', statusText: '', discoveredTools: [], allowedTools: ['search'], guide,
              },
        }),
      },
    );

    for (const lane of ['api', 'mcp'] as const) {
      const keyLike = await create(lane, `Send ghp_${'0'.repeat(36)} as the token.`);
      assert.equal(keyLike.status, 400, await keyLike.clone().text());
    }
    assert.deepEqual(await fixture.store.listConnectionAccounts('T_TEST'), [], 'a guide holding a key stores nothing');

    const guide = 'List invoices with GET /v1/invoices?limit=100.\nDrafts stay private until sent.';
    const created = await create('api', `\n  ${guide}  \n`);
    assert.equal(created.status, 201, await created.clone().text());
    const { account } = await created.json() as { account: ConnectionAccount };
    // A custom API created in Admin is checked with a GET of the URL its form took.
    const checkRequest = { method: 'GET', path: '/v1' };
    assert.deepEqual((await storedAccount(fixture, account.id)).policy, { ...keyedApiPolicy, guide, checkRequest });

    const keyed = await withConnectionNetwork(() => Response.json({ invoices: [] }), async () =>
      putAccountKey(fixture.app, account.id, account.revision, 'sk-live'));
    assert.equal(keyed.status, 200, await keyed.clone().text());
    const saved = await storedAccount(fixture, account.id);
    assert.equal(saved.lifecycle, 'ready');
    assert.deepEqual(saved.policy, { ...keyedApiPolicy, guide, checkRequest }, 'saving the key keeps the guide and the check');

    const tracker = await create('mcp', 'Search by project key.');
    assert.equal(tracker.status, 201, await tracker.clone().text());
    const { account: mcpAccount } = await tracker.json() as { account: ConnectionAccount };
    const mcpPolicy = (await storedAccount(fixture, mcpAccount.id)).policy;
    assert.equal(mcpPolicy.kind === 'mcp' ? mcpPolicy.guide : undefined, 'Search by project key.');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

function postConnection(app: Hono, body: Record<string, unknown>) {
  return app.request('http://localhost/admin/api/agents/agent_support/connections', {
    method: 'POST', headers: auth(),
    body: JSON.stringify({ workspaceId: 'T_TEST', ownerKind: 'team', allowedCapabilities: [], ...body }),
  });
}

function putSettings(app: Hono, accountId: string, body: Record<string, unknown>) {
  return app.request(`http://localhost/admin/api/agents/agent_support/connections/${accountId}/settings`, {
    method: 'PUT', headers: auth(), body: JSON.stringify(body),
  });
}

/** A custom MCP server as Admin's form sends it, with the tools its Test connection listed and the person chose. */
function customMcpServer(overrides: Record<string, unknown>) {
  return {
    id: 'tracker', displayName: 'Tracker', url: 'https://mcp.tracker.example/mcp', transport: 'streamable-http',
    authMode: 'bearer', headerNames: [], enabled: true, lifecycleStatus: 'pending', statusText: '',
    discoveredTools: [{ name: 'search' }, { name: 'delete_all' }], allowedTools: ['search'], ...overrides,
  };
}

test('Admin creates a custom MCP server whose key goes in a named header, listing its tools on the server', async () => {
  const sent: Array<Record<string, string>> = [];
  const fixture = harness(undefined, {
    discoverMcp: async ({ headers }) => {
      sent.push(headers);
      if (headers['x-api-key'] !== 'Token sk-header') throw Object.assign(new Error('Unauthorized'), { code: 401 });
      return listedTools([{ name: 'search' }, { name: 'delete_all' }, { name: 'new_tool' }]);
    },
  });
  try {
    await seedKeyAgent(fixture);
    const before = Date.now();
    const created = await postConnection(fixture.app, {
      providerId: 'tracker', label: 'Tracker', credential: 'sk-header',
      mcp: customMcpServer({
        authMode: 'none', headerNames: ['x-api-key'], credentialHeaderName: 'x-api-key', credentialValuePrefix: 'Token ',
      }),
    });
    const text = await created.text();
    assert.equal(created.status, 201, text);
    assert.doesNotMatch(text, /sk-header/);
    assert.deepEqual(sent, [{ 'x-api-key': 'Token sk-header' }], 'the server sees the key in its header, once');
    const { account } = JSON.parse(text) as { account: ConnectionAccount };
    const stored = await storedAccount(fixture, account.id);
    assert.equal(stored.lifecycle, 'ready');
    assert.ok(stored.policy.kind === 'mcp');
    assert.deepEqual([stored.policy.authMode, stored.policy.credentialHeaderName, stored.policy.credentialValuePrefix],
      ['none', 'x-api-key', 'Token ']);
    assert.deepEqual(stored.policy.discoveredTools.map(({ name }) => name), ['search', 'delete_all', 'new_tool'],
      'what the server lists now, not what the browser sent');
    assert.deepEqual(stored.policy.allowedTools, ['search'], 'only the tools the person chose');
    assert.ok((stored.policy.toolsListed?.at ?? 0) >= before, 'the listing is recorded');
    assert.equal(stored.policy.toolsListed?.total, 3);
    assert.equal(await resolveConnectionAccountSecret(stored, undefined, fixture.settings), 'sk-header');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin lists an open MCP server\'s tools on the server at create, and refuses one it can\'t reach', async () => {
  let reachable = false;
  const fixture = harness(undefined, {
    discoverMcp: async ({ headers }) => {
      assert.deepEqual(headers, {}, 'an open server is sent no key');
      if (!reachable) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      return listedWithMore([{ name: 'search' }]);
    },
  });
  try {
    await seedKeyAgent(fixture);
    const body = { providerId: 'tracker', label: 'Tracker', mcp: customMcpServer({ authMode: 'none' }) };
    const refused = await postConnection(fixture.app, body);
    assert.equal(refused.status, 422);
    const refusal = await refused.json() as { error: string; reason: string; message: string };
    assert.deepEqual([refusal.error, refusal.reason], ['mcp_unavailable', 'unreachable']);
    assert.match(refusal.message, /mcp\.tracker\.example/);
    assert.deepEqual(await fixture.store.listConnectionAccounts('T_TEST'), [], 'nothing is created');

    reachable = true;
    const created = await postConnection(fixture.app, body);
    assert.equal(created.status, 201, await created.clone().text());
    const { account } = await created.json() as { account: ConnectionAccount };
    const stored = await storedAccount(fixture, account.id);
    assert.equal(stored.lifecycle, 'ready');
    assert.ok(stored.policy.kind === 'mcp');
    assert.deepEqual(stored.policy.allowedTools, ['search'], 'a tool the server no longer lists is dropped from the choice');
    assert.deepEqual([stored.policy.toolsListed?.total, stored.policy.toolsListed?.more], [70, true]);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin\'s edit of where a custom API sends its key drops the key and asks for it again', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const working = await createKeyAccount(fixture, keyedApiPolicy, { credential: 'sk-live' });
    const edit = (expectedRevision: number, pathPrefixes: string[]) => putSettings(fixture.app, working.id, {
      expectedRevision, label: 'Billing', guide: 'List invoices first.',
      api: {
        allowedHosts: ['billing.example.test'], pathPrefixes, headerName: 'Authorization',
        headerValuePrefix: 'Bearer ', allowedMethods: ['GET'],
      },
    });
    assert.equal((await edit(working.revision + 1, ['/v2'])).status, 409, 'a stale revision changes nothing');
    assert.equal(await resolveConnectionAccountSecret(working, undefined, fixture.settings), 'sk-live');

    const moved = await withConnectionNetwork(() => {
      throw new Error('a destination change sends the old key nowhere');
    }, async () => edit(working.revision, ['/v2']));
    const body = await moved.json() as { account: ConnectionAccount; keyDropped?: boolean };
    assert.equal(moved.status, 200, JSON.stringify(body));
    assert.equal(body.keyDropped, true);
    const after = await storedAccount(fixture, working.id);
    assert.equal(after.lifecycle, 'pending');
    assert.deepEqual(after.policy.kind === 'api' ? [after.policy.pathPrefixes, after.policy.guide] : [], [['/v2'], 'List invoices first.']);
    assert.equal(await resolveConnectionAccountSecret(working, undefined, fixture.settings), undefined, 'the key is dropped');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin\'s edit of how a custom API sends its key checks the saved key first', async () => {
  const fixture = harness();
  const billing = (request: StubbedRequest) => request.headers.get('x-api-key') === 'sk-live' ||
      request.headers.get('authorization') === 'Bearer sk-live'
    ? Response.json({ invoices: [] })
    : Response.json({ message: 'invalid token' }, { status: 401 });
  try {
    await seedKeyAgent(fixture);
    const scope = { allowedHosts: ['billing.example.test'], pathPrefixes: ['/v1'], allowedMethods: ['GET'] };
    const working = await createKeyAccount(fixture, keyedApiPolicy, { credential: 'sk-live' });
    const wrong = await withConnectionNetwork(billing, async () => putSettings(fixture.app, working.id, {
      expectedRevision: working.revision, label: 'Billing',
      api: { ...scope, headerName: 'X-Token', headerValuePrefix: '' },
    }));
    assert.equal(wrong.status, 422);
    assert.deepEqual(await wrong.json(), {
      error: 'key_check_failed',
      message: 'Nothing changed. billing.example.test rejected this key. The connection keeps the settings its key works with.',
    });
    assert.deepEqual(await storedAccount(fixture, working.id), working, 'a working connection keeps the settings that work');

    const right = await withConnectionNetwork(billing, async () => putSettings(fixture.app, working.id, {
      expectedRevision: working.revision, label: 'Billing',
      api: { ...scope, headerName: 'X-API-Key', headerValuePrefix: '' },
    }));
    const body = await right.json() as { keyCheck: string; keyDropped?: boolean };
    assert.equal(right.status, 200, JSON.stringify(body));
    assert.deepEqual([body.keyCheck, body.keyDropped], ['works', undefined]);
    const after = await storedAccount(fixture, working.id);
    assert.deepEqual(after.policy.kind === 'api' ? [after.lifecycle, after.policy.headerName, after.policy.headerValuePrefix] : [],
      ['ready', 'X-API-Key', undefined]);
    assert.equal(await resolveConnectionAccountSecret(working, undefined, fixture.settings), 'sk-live', 'the key stays');

    // A key saved unused after a wrong guess becomes ready once the header is fixed, with nothing typed again.
    const guessed = await withConnectionNetwork(billing, async () => postConnection(fixture.app, {
      providerId: 'ledger', label: 'Ledger', credential: 'sk-live',
      api: {
        id: 'ledger', displayName: 'Ledger', allowedHosts: ['ledger.example.test'], pathPrefixes: ['/v1'],
        headerName: 'X-Token', allowedMethods: ['GET'], enabled: true, authMode: 'credential',
      },
    }));
    const { account: pending } = await guessed.json() as { account: ConnectionAccount };
    assert.equal(pending.lifecycle, 'pending');
    const fixed = await withConnectionNetwork(billing, async () => putSettings(fixture.app, pending.id, {
      expectedRevision: pending.revision, label: 'Ledger',
      api: { ...scope, allowedHosts: ['ledger.example.test'], headerName: 'X-API-Key' },
    }));
    assert.equal(fixed.status, 200, await fixed.clone().text());
    const ready = await storedAccount(fixture, pending.id);
    assert.deepEqual(ready.policy.kind === 'api' ? [ready.lifecycle, ready.policy.pendingKey] : [], ['ready', undefined]);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin\'s edit checks the saved key at the address the person names, and only inside the connection', async () => {
  const fixture = harness();
  const billing = (request: StubbedRequest) => new URL(request.url).pathname !== '/v1/invoices'
    ? Response.json({ message: 'no route' }, { status: 404 })
    : request.headers.get('authorization') === 'Bearer sk-live'
      ? Response.json({ invoices: [] })
      : Response.json({ message: 'invalid token' }, { status: 401 });
  try {
    await seedKeyAgent(fixture);
    const working = await createKeyAccount(fixture, keyedApiPolicy, { credential: 'sk-live' });
    const edit = (checkPath: string) => putSettings(fixture.app, working.id, {
      expectedRevision: working.revision, label: 'Billing', checkPath,
      api: {
        allowedHosts: ['billing.example.test'], pathPrefixes: ['/v1'], headerName: 'Authorization',
        headerValuePrefix: 'Bearer ', allowedMethods: ['GET'],
      },
    });
    for (const [path, status] of [['/v2/invoices', 422], ['/v1/missing', 422]] as const) {
      const refused = await withConnectionNetwork(billing, async (requests) => {
        const response = await edit(path);
        assert.deepEqual(requests.map(({ url }) => url), path.startsWith('/v1') ? [`https://billing.example.test${path}`] : [],
          'the key goes nowhere outside the connection');
        return response;
      });
      assert.equal(refused.status, status);
      assert.deepEqual(await storedAccount(fixture, working.id), working, 'nothing changed');
    }
    const named = await withConnectionNetwork(billing, async () => edit('/v1/invoices'));
    assert.equal(named.status, 200, await named.clone().text());
    assert.equal((await named.json() as { keyCheck: string }).keyCheck, 'works');
    const after = await storedAccount(fixture, working.id);
    assert.deepEqual(after.policy.kind === 'api' ? [after.lifecycle, after.policy.checkRequest] : [],
      ['ready', { method: 'GET', path: '/v1/invoices' }]);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin\'s edit of an MCP server\'s key header checks the saved key with the new header', async () => {
  const fixture = harness(undefined, {
    discoverMcp: async ({ headers }) => {
      if (headers['x-api-key'] !== 'sk-live') throw Object.assign(new Error('Unauthorized'), { code: 401 });
      return listedTools([{ name: 'search' }]);
    },
  });
  try {
    await seedKeyAgent(fixture);
    const pending = await createKeyAccount(fixture, keyedMcpPolicy);
    const typed = await putAccountKey(fixture.app, pending.id, pending.revision, 'sk-live');
    assert.equal(typed.status, 422, 'a bearer guess saves the key unused');
    const held = await storedAccount(fixture, pending.id);
    const fixed = await putSettings(fixture.app, pending.id, {
      expectedRevision: held.revision, label: 'Tracker', mcp: { keyHeader: 'x-api-key', keyPrefix: '' },
    });
    const body = await fixed.json() as { keyCheck: string; account: ConnectionAccount };
    assert.equal(fixed.status, 200, JSON.stringify(body));
    assert.equal(body.keyCheck, 'works');
    const ready = await storedAccount(fixture, pending.id);
    assert.ok(ready.policy.kind === 'mcp');
    assert.deepEqual([ready.lifecycle, ready.label, ready.policy.authMode, ready.policy.credentialHeaderName],
      ['ready', 'Tracker', 'none', 'x-api-key']);
    assert.equal(await resolveConnectionAccountSecret(pending, undefined, fixture.settings), 'sk-live');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

// U6b-3. Defect caught: Admin's edit moving a pending key's connection out of the query family without moving the
// key, so the connection reads as working with no key its build can read.
test('Admin\'s edit of a query-key MCP server\'s key header moves its pending key to the header\'s slot', async () => {
  const fixture = harness(undefined, {
    discoverMcp: async ({ headers }) => {
      if (headers['x-api-key'] !== 'sk-live') throw Object.assign(new Error('Unauthorized'), { code: 401 });
      return listedTools([{ name: 'search' }]);
    },
  });
  try {
    await seedKeyAgent(fixture);
    const pending = await createKeyAccount(fixture, { ...keyedMcpPolicy, keySending: queryKeySending('api_key') } as ConnectionAccountPolicy);
    const typed = await putAccountKey(fixture.app, pending.id, pending.revision, 'sk-live');
    assert.equal(typed.status, 422, 'the key goes in the query, where this server refuses it, so it waits unused');
    assert.equal(await fixture.settings.getSetting(connectionAccountKeySlotSettingKey(pending.secretRefId, 1)), 'sk-live');
    const held = await storedAccount(fixture, pending.id);
    const fixed = await putSettings(fixture.app, pending.id, {
      expectedRevision: held.revision, label: 'Tracker', mcp: { keyHeader: 'x-api-key', keyPrefix: '' },
    });
    const body = await fixed.json() as { keyCheck: string };
    assert.equal(fixed.status, 200, JSON.stringify(body));
    assert.equal(body.keyCheck, 'works');
    const ready = await storedAccount(fixture, pending.id);
    assert.deepEqual([ready.lifecycle, ready.policy.kind === 'mcp' && ready.policy.keySending], ['ready', undefined]);
    assert.equal(await resolveConnectionAccountSecret(ready, undefined, fixture.settings), 'sk-live', 'in the slot its policy reads');
    assert.equal(await fixture.settings.getSetting(connectionAccountKeySlotSettingKey(pending.secretRefId, 1)), undefined);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin edits a catalog connection\'s guide, refuses a guide holding a key, and never its catalog settings', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const catalog = await createKeyAccount(fixture, { ...keyedApiPolicy, presetId: 'stripe' } as ConnectionAccountPolicy,
      { credential: 'sk-live' });
    const keyLike = await putSettings(fixture.app, catalog.id, {
      expectedRevision: catalog.revision, label: 'Billing', guide: `Send ghp_${'0'.repeat(36)} as the token.`,
    });
    assert.equal(keyLike.status, 400);
    assert.equal((await keyLike.json() as { message: string }).message,
      'Billing guide cannot contain a key or token. Keys go in the connection\'s setup.', 'named as the person named it, never by an id');
    const scope = await putSettings(fixture.app, catalog.id, {
      expectedRevision: catalog.revision, label: 'Billing',
      api: { allowedHosts: ['evil.example.test'], pathPrefixes: [], headerName: 'Authorization', allowedMethods: ['GET'] },
    });
    assert.equal(scope.status, 409, 'a catalog connection\'s hosts are the catalog\'s');
    const guided = await putSettings(fixture.app, catalog.id, {
      expectedRevision: catalog.revision, label: 'Billing', guide: '  Refunds need a manager.  ',
    });
    assert.equal(guided.status, 200, await guided.clone().text());
    const after = await storedAccount(fixture, catalog.id);
    assert.deepEqual(after.policy, { ...catalog.policy, guide: 'Refunds need a manager.' });
    assert.equal(after.lifecycle, 'ready');
    const cleared = await putSettings(fixture.app, catalog.id, { expectedRevision: after.revision, label: 'Billing', guide: '' });
    assert.equal(cleared.status, 200);
    assert.deepEqual((await storedAccount(fixture, catalog.id)).policy, catalog.policy, 'an empty guide removes it');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a Member edits their Personal connection beside a Team one for the same service, and never the Team one', async () => {
  const member: AuthPrincipal = {
    ...keyOwner, userId: 'user_key_member', membershipId: 'membership_key_member', role: 'member',
    credentialId: 'session_key_member', correlationId: 'request_key_member',
  };
  const fixture = harness(new FakeTransport(), {}, {}, member);
  try {
    await seedKeyAgent(fixture, 'all_workspace_members');
    const team = await createKeyAccount(fixture, keyedApiPolicy);
    const personal = await createKeyAccount(fixture, keyedApiPolicy, { principal: member, ownerKind: 'member' });
    const api = {
      allowedHosts: ['billing.example.test'], pathPrefixes: ['/v1'], headerName: 'Authorization',
      headerValuePrefix: 'Bearer ', allowedMethods: ['GET'],
    };

    const refused = await putSettings(fixture.app, team.id, { expectedRevision: team.revision, label: 'Renamed', api });
    assert.equal(refused.status, 403);
    assert.deepEqual(await storedAccount(fixture, team.id), team);

    const guided = await putSettings(fixture.app, personal.id, {
      expectedRevision: personal.revision, label: 'My billing', guide: 'List invoices first.', api,
    });
    assert.equal(guided.status, 200, await guided.clone().text());
    const mine = await storedAccount(fixture, personal.id);
    assert.deepEqual([mine.label, mine.policy.kind === 'api' ? mine.policy.guide : undefined], ['My billing', 'List invoices first.']);

    const widened = await putSettings(fixture.app, personal.id, {
      expectedRevision: mine.revision, label: 'My billing', api: { ...api, pathPrefixes: [] },
    });
    assert.equal(widened.status, 400, 'a move onto URLs the Team connection covers is still refused');
    assert.match((await widened.json() as { message: string }).message, /overlapping URLs/);
    assert.deepEqual(await storedAccount(fixture, personal.id), mine);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin hands a server that registers no OAuth client to the setup page, where the person enters their own app', async () => {
  const fixture = harness(undefined, {
    startMcpOAuth: async () => {
      throw new McpOAuthError('oauth_client_required', 'the server registers no client');
    },
  });
  try {
    await seedKeyAgent(fixture);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const created = await postConnection(fixture.app, {
      providerId: 'tracker', label: 'Tracker', mcp: customMcpServer({ authMode: 'oauth', discoveredTools: [], allowedTools: [] }),
    });
    const { account } = await created.json() as { account: ConnectionAccount };
    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${account.id}/oauth/mcp/start`,
      { method: 'POST', headers: auth(), body: '{}' },
    );
    const body = await started.json() as { error: string; setupUrl: string };
    assert.equal(started.status, 409, JSON.stringify(body));
    assert.equal(body.error, 'oauth_client_required');
    const url = new URL(body.setupUrl);
    assert.match(url.pathname, /^\/setup\/setup_/);
    assert.match(url.hash, /^#setup=[A-Za-z0-9_-]{43}$/);
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin\'s replacement of a catalog MCP key refreshes the account name the new key works as', async () => {
  const fixture = harness(undefined, {
    discoverMcp: async () => listedTools([{ name: 'search' }]),
    identifyMcp: async ({ headers, presetId }) => headers.Authorization === 'Bearer sk-new' && presetId === 'linear'
      ? { workspaceName: 'Acme', accountName: 'New Owner' }
      : undefined,
  });
  try {
    await seedKeyAgent(fixture);
    const working = await createKeyAccount(fixture, {
      ...keyedMcpPolicy, url: 'https://mcp.linear.app/mcp', presetId: 'linear', discoveredTools: [{ name: 'search' }],
    } as ConnectionAccountPolicy, { credential: 'sk-old' });
    await fixture.store.putConnectionAccount({ ...working, identity: { accountName: 'Old Owner' } }, working.revision, 'system');
    const current = await storedAccount(fixture, working.id);
    const replaced = await putAccountKey(fixture.app, working.id, current.revision, 'sk-new');
    assert.equal(replaced.status, 200, await replaced.clone().text());
    assert.deepEqual((await storedAccount(fixture, working.id)).identity, { workspaceName: 'Acme', accountName: 'New Owner' });
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin answers with the connection it created when the key save after it fails', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    // A key is written through a settings patch that also clears the other slot family.
    const applySettingsPatch = fixture.settings.applySettingsPatch.bind(fixture.settings);
    fixture.settings.applySettingsPatch = async (patch) => {
      if (patch.set?.some(({ key }) => key.startsWith('connection-account.'))) throw new Error('settings write failed');
      return applySettingsPatch(patch);
    };
    const created = await withConnectionNetwork(() => Response.json({ invoices: [] }), async () => postConnection(fixture.app, {
      providerId: 'billing', label: 'Billing', credential: 'sk-live',
      api: {
        id: 'billing', displayName: 'Billing', allowedHosts: ['billing.example.test'], pathPrefixes: ['/v1'],
        headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], enabled: true, authMode: 'credential',
      },
    }));
    const body = await created.json() as { account: ConnectionAccount; keyNotInUse: { reason: string; message: string } };
    assert.equal(created.status, 201, JSON.stringify(body));
    assert.deepEqual(body.keyNotInUse, {
      reason: 'not_saved', message: 'Chickpea saved the connection, but not its key. Enter it with Set up on its row.',
    });
    const accounts = await fixture.store.listConnectionAccounts('T_TEST');
    assert.deepEqual(accounts.map(({ id, lifecycle }) => [id, lifecycle]), [[body.account.id, 'pending']],
      'one connection, waiting for its key, so the page never offers to create it again');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin says nothing checked a key for a custom API that allows no read', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const created = await withConnectionNetwork(() => {
      throw new Error('a connection that allows no read is sent nothing');
    }, async () => postConnection(fixture.app, {
      providerId: 'hooks', label: 'Hooks', credential: 'sk-live',
      api: {
        id: 'hooks', displayName: 'Hooks', allowedHosts: ['hooks.example.test'], pathPrefixes: ['/v1'],
        headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['POST'], enabled: true, authMode: 'credential',
      },
    }));
    const body = await created.json() as { check: unknown };
    assert.equal(created.status, 201);
    assert.deepEqual(body.check, { kind: 'inconclusive' });
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('Admin\'s edit keeps a guide it isn\'t sent, and takes only the settings its page offers', async () => {
  const fixture = harness();
  try {
    await seedKeyAgent(fixture);
    const guided = await createKeyAccount(fixture, { ...keyedApiPolicy, guide: 'List invoices first.' } as ConnectionAccountPolicy,
      { credential: 'sk-live' });
    const renamed = await putSettings(fixture.app, guided.id, { expectedRevision: guided.revision, label: 'Invoices' });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    const after = await storedAccount(fixture, guided.id);
    assert.deepEqual([after.label, after.policy.kind === 'api' ? after.policy.guide : undefined], ['Invoices', 'List invoices first.']);

    const scope = { allowedHosts: ['billing.example.test'], pathPrefixes: ['/v1'], headerName: 'X-Key', allowedMethods: ['GET'] };
    const perHost = await createKeyAccount(fixture, {
      ...keyedApiPolicy, hostPaths: [{ host: 'billing.example.test', pathPrefixes: ['/v1'] }],
    } as ConnectionAccountPolicy);
    const refused = await putSettings(fixture.app, perHost.id, { expectedRevision: perHost.revision, label: 'Billing', api: scope });
    assert.equal(refused.status, 409, 'a key sent per host path isn\'t Admin\'s one-header shape');

    const open = await createKeyAccount(fixture, {
      kind: 'mcp', url: 'https://mcp.open.example/mcp', transport: 'streamable-http', authMode: 'none',
      headerNames: [], discoveredTools: [], allowedTools: [],
    });
    const keyed = await putSettings(fixture.app, open.id, {
      expectedRevision: open.revision, label: 'Open', mcp: { keyHeader: 'x-api-key', keyPrefix: '' },
    });
    assert.equal(keyed.status, 409, 'an open server has no key header to change');

    const reviewed = await createKeyAccount(fixture, {
      kind: 'mcp', url: 'https://bugsnag.mcp.smartbear.com/mcp', transport: 'streamable-http', authMode: 'oauth',
      headerNames: [], discoveredTools: [], allowedTools: [], toolAccessMode: 'review', presetId: 'bugsnag',
    } as ConnectionAccountPolicy);
    const guide = await putSettings(fixture.app, reviewed.id, { expectedRevision: reviewed.revision, label: 'BugSnag', guide: 'Triage first.' });
    assert.equal(guide.status, 409, 'a reviewed connector changes only through its review');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('a Member keys their personal account but not a Team account', async () => {
  const member: AuthPrincipal = {
    ...keyOwner, userId: 'user_key_member', membershipId: 'membership_key_member', role: 'member',
    credentialId: 'session_key_member', correlationId: 'request_key_member',
  };
  const fixture = harness(new FakeTransport(), {}, {}, member);
  try {
    await seedKeyAgent(fixture, 'all_workspace_members');
    const team = await createKeyAccount(fixture, keyedApiPolicy);
    const personal = await createKeyAccount(fixture, keyedApiPolicy, { principal: member, ownerKind: 'member' });

    const refused = await putAccountKey(fixture.app, team.id, team.revision, 'sk-member');
    assert.equal(refused.status, 403);
    assert.equal(await resolveConnectionAccountSecret(team, undefined, fixture.settings), undefined);
    assert.equal((await storedAccount(fixture, team.id)).lifecycle, 'pending');

    const keyed = await withConnectionNetwork(() => Response.json({ invoices: [] }), async () =>
      putAccountKey(fixture.app, personal.id, personal.revision, 'sk-member'));
    assert.equal(keyed.status, 200, await keyed.clone().text());
    assert.equal(await resolveConnectionAccountSecret(personal, undefined, fixture.settings), 'sk-member');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('BugSnag requires authenticated discovery and explicit tool access without Meta configuration', async () => {
  const fixture = harness(new FakeTransport(), { startMcpOAuth: async () => ({
    authorizationUrl: new URL('https://oauth.bugsnag.com/authorize'), state: 'opaque',
  }) });
  const request = (path: string, method: string, body?: unknown) => fixture.app.request(`http://localhost${path}`, {
    method, headers: auth(), ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({ workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support' });
    const body = {
      workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'bugsnag', label: 'BugSnag', allowedCapabilities: ['forged'],
      mcp: { id: 'bugsnag', displayName: 'BugSnag', url: 'https://bugsnag.mcp.smartbear.com/mcp', transport: 'streamable-http',
        authMode: 'oauth', headerNames: [], enabled: true, lifecycleStatus: 'ready', statusText: 'forged', presetId: 'bugsnag',
        discoveredTools: [{ name: 'forged', readOnlyHint: true }], allowedTools: ['forged'], toolPolicies: { forged: { effect: 'read' } } },
    };
    const path = '/admin/api/agents/agent_support/connections';
    assert.equal((await request(path, 'POST', { ...body, mcp: { ...body.mcp, url: 'https://untrusted.example/mcp' } })).status, 400);
    const created = await request(path, 'POST', body);
    assert.equal(created.status, 201, await created.clone().text());
    const { account, binding } = await created.json() as Record<string, any>;
    assert.equal(account.policy.toolAccessMode, 'review');
    assert.equal(account.policy.oauthScope, 'api');
    assert.deepEqual(account.policy.discoveredTools, []);
    assert.deepEqual(account.policy.allowedTools, []);
    assert.deepEqual(account.policy.toolPolicies, {});
    assert.deepEqual(binding.allowedCapabilities, []);
    const toolsPath = `${path}/${account.id}/mcp/tools`;
    assert.equal((await request(toolsPath, 'PUT', { expectedRevision: account.revision, allowedTools: ['forged'] })).status, 409);
    const discoveredTools = ['bugsnag_get_error', 'bugsnag_update_error'].map((name) => ({ name,
      readOnlyHint: name === 'bugsnag_get_error', inputSchema: {
        propertyNames: ['projectId', 'errorId', 'operation'], accountFields: [], ambiguous: false, fingerprint: 'a'.repeat(64),
      },
    }));
    const stored = (await fixture.store.listConnectionAccounts('T_TEST')).find(({ id }) => id === account.id)!;
    const ready = await fixture.store.putConnectionAccount({ ...stored, lifecycle: 'ready',
      policy: { ...account.policy, discoveredTools } }, account.revision, 'system');
    const inventory = await (await request(`${path}?workspaceId=T_TEST`, 'GET')).json() as Record<string, any>;
    assert.equal(inventory.attached[0].mcpToolAccess, undefined);
    assert.equal((await request(toolsPath, 'PUT', { expectedRevision: ready.revision, allowedTools: ['forged'] })).status, 400);
    const saved = await request(toolsPath, 'PUT', { expectedRevision: ready.revision,
      allowedTools: ['bugsnag_get_error', 'bugsnag_update_error'],
      toolPolicies: { bugsnag_update_error: { effect: 'read', argumentConstraints: { operation: ['override_severity'] } } },
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    const selected = (await saved.json() as Record<string, any>).account;
    assert.equal(selected.policy.toolPolicies.bugsnag_get_error.effect, 'read');
    assert.equal(selected.policy.toolPolicies.bugsnag_update_error.effect, 'write');
    assert.equal(selected.policy.toolPolicies.bugsnag_update_error.argumentConstraints.operation.includes('override_severity'), false);
    assert.equal((await request(toolsPath, 'PUT', { expectedRevision: ready.revision, allowedTools: [] })).status, 409);
    assert.equal((await request(`${path}/${account.id}/oauth/mcp/start`, 'POST', {})).status, 200);
    const pending = (await fixture.store.listConnectionAccounts('T_TEST')).find(({ id }) => id === account.id)!;
    assert.equal(pending.policy.kind, 'mcp');
    if (pending.policy.kind !== 'mcp') throw new Error('expected MCP');
    assert.deepEqual(pending.policy.allowedTools, ['bugsnag_get_error', 'bugsnag_update_error']);
    assert.deepEqual(pending.policy.toolPolicies, selected.policy.toolPolicies);
  } finally { fixture.store.close(); fixture.settings.close(); }
});

test('Meta Ads installation config and account review reject forged grants', async () => {
  let startedInput: StartMcpOAuthInput | undefined;
  const fixture = harness(new FakeTransport(), { startMcpOAuth: async (input) => {
    startedInput = input;
    return { authorizationUrl: new URL('https://www.facebook.com/oauth'), state: 'opaque' };
  } });
  const request = (path: string, method: string, body?: unknown) => fixture.app.request(`http://localhost${path}`, {
    method, headers: auth(), ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const configPath = '/admin/api/settings/connectors/meta-ads';
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({ workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support' });
    assert.equal((await request(configPath, 'PUT', { clientId: '123456' })).status, 200);
    const created = await request('/admin/api/agents/agent_support/connections', 'POST', {
      workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'meta-ads', label: 'Meta Ads', allowedCapabilities: ['forged'],
      mcp: { id: 'meta-ads', displayName: 'Meta Ads', url: 'https://mcp.facebook.com/ads', transport: 'streamable-http',
        authMode: 'oauth', headerNames: [], enabled: true, lifecycleStatus: 'ready', statusText: 'forged', presetId: 'meta-ads',
        discoveredTools: [{ name: 'forged', readOnlyHint: true }], allowedTools: ['forged'], toolPolicies: { forged: { effect: 'read' } } },
    });
    assert.equal(created.status, 201, await created.clone().text());
    const body = await created.json() as Record<string, any>;
    const id = body.account.id;
    assert.equal(body.account.policy.toolAccessMode, 'review');
    assert.deepEqual(body.account.policy.discoveredTools, []);
    assert.deepEqual(body.account.policy.allowedTools, []);
    assert.deepEqual(body.account.policy.toolPolicies, {});
    assert.equal(body.account.policy.oauthScope, META_ADS_OAUTH_DEFAULT_SCOPE);
    assert.deepEqual(body.binding.allowedCapabilities, []);
    const startPath = `/admin/api/agents/agent_support/connections/${id}/oauth/mcp/start`;
    await fixture.settings.deleteSetting('mcp.oauth-client.meta-ads');
    const before = (await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!;
    assert.equal((await request(startPath, 'POST', {})).status, 409);
    assert.equal(startedInput, undefined);
    assert.equal((await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!.revision, before.revision);
    assert.equal((await request(configPath, 'PUT', { clientId: '123456' })).status, 200);
    const status = await (await request(configPath, 'GET')).json() as Record<string, any>;
    assert.equal(status.clientId, '123456');
    assert.equal(status.callbackUrl, 'http://localhost/oauth/callback');
    assert.equal(JSON.stringify(status).includes('generation'), false);
    assert.equal((await request(startPath, 'POST', { scope: 'ads_read ads_management' })).status, 400);
    assert.equal((await request(startPath, 'POST', {})).status, 200);
    assert.equal(startedInput!.scope, META_ADS_OAUTH_DEFAULT_SCOPE);
    const reportingPending = (await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!;
    assert.equal(reportingPending.policy.kind, 'mcp');
    if (reportingPending.policy.kind !== 'mcp') throw new Error('expected MCP');
    assert.equal(reportingPending.policy.oauthScope, META_ADS_OAUTH_DEFAULT_SCOPE);
    const discovered = [
      'ads_get_ad_entities',
      'ads_get_opportunity_score',
      'ads_create_campaign',
    ].map((name) => ({ name, inputSchema: {
      propertyNames: ['ad_account_id'],
      accountFields: [{ name: 'ad_account_id' as const, type: 'string' as const, required: true }],
      ambiguous: false,
      fingerprint: 'a'.repeat(64),
    } }));
    const reportingReady = await fixture.store.putConnectionAccount({
      ...reportingPending,
      lifecycle: 'ready',
      policy: { ...reportingPending.policy, discoveredTools: discovered },
    }, reportingPending.revision, 'system');
    const toolsPath = `/admin/api/agents/agent_support/connections/${id}/mcp/tools`;
    const reportingInventory = await request('/admin/api/agents/agent_support/connections?workspaceId=T_TEST', 'GET');
    assert.equal(reportingInventory.status, 200, await reportingInventory.clone().text());
    const reportingAccess = (await reportingInventory.json() as Record<string, any>).attached[0].mcpToolAccess;
    assert.deepEqual(reportingAccess.find(({ name }: { name: string }) => name === 'ads_create_campaign'), {
      name: 'ads_create_campaign', available: false, effect: 'write', requiresEditingAccess: true,
    });
    const rejectedWrite = await request(toolsPath, 'PUT', {
      expectedRevision: reportingReady.revision,
      allowedTools: ['ads_create_campaign'],
      approvedAccountIds: ['123'],
    });
    assert.equal(rejectedWrite.status, 400);
    assert.match((await rejectedWrite.json() as { message: string }).message, /Reporting and editing/);
    const reportingSaved = await request(toolsPath, 'PUT', {
      expectedRevision: reportingReady.revision,
      allowedTools: ['ads_get_ad_entities'],
      approvedAccountIds: ['123'],
    });
    assert.equal(reportingSaved.status, 200, await reportingSaved.clone().text());
    const reportingSavedAccount = (await reportingSaved.json() as Record<string, any>).account;
    assert.equal((await request(startPath, 'POST', { scope: META_ADS_OAUTH_MANAGEMENT_SCOPE })).status, 200);
    assert.equal(startedInput!.callbackUrl, 'http://localhost/oauth/callback');
    assert.equal(startedInput!.scope, META_ADS_OAUTH_MANAGEMENT_SCOPE);
    const pending = (await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!;
    assert.equal(pending.policy.kind, 'mcp');
    if (pending.policy.kind !== 'mcp') throw new Error('expected MCP');
    assert.equal(pending.policy.oauthScope, META_ADS_OAUTH_MANAGEMENT_SCOPE);
    assert.deepEqual(pending.policy.allowedTools, reportingSavedAccount.policy.allowedTools);
    const ready = await fixture.store.putConnectionAccount({ ...pending, lifecycle: 'ready', policy: { ...pending.policy, discoveredTools: discovered } }, pending.revision, 'system');
    assert.equal((await request(toolsPath, 'PUT', { expectedRevision: ready.revision, allowedTools: ['ads_get_ad_entities'] })).status, 400);
    const saved = await request(toolsPath, 'PUT', { expectedRevision: ready.revision, allowedTools: ['ads_get_ad_entities'], approvedAccountIds: ['123'], toolPolicies: { ads_get_ad_entities: { effect: 'read', argumentConstraints: { account_id: ['999'] } } } });
    assert.equal(saved.status, 200, await saved.clone().text());
    const savedAccount = (await saved.json() as Record<string, any>).account;
    assert.deepEqual(savedAccount.policy.toolPolicies.ads_get_ad_entities.argumentConstraints, { ad_account_id: ['123'] });
    assert.equal(savedAccount.policy.toolPolicies.ads_get_ad_entities.effect, 'read');
    const expanded = await request(toolsPath, 'PUT', { expectedRevision: savedAccount.revision,
      allowedTools: ['ads_get_ad_entities', 'ads_get_opportunity_score', 'ads_create_campaign'], approvedAccountIds: ['123'] });
    assert.equal(expanded.status, 200, await expanded.clone().text());
    const expandedAccount = (await expanded.json() as Record<string, any>).account;
    assert.deepEqual(expandedAccount.policy.allowedTools, ['ads_get_ad_entities', 'ads_get_opportunity_score', 'ads_create_campaign']);
    assert.equal((await request(startPath, 'POST', {})).status, 200);
    assert.equal(startedInput!.scope, META_ADS_OAUTH_MANAGEMENT_SCOPE);
    assert.equal((await request(startPath, 'POST', { scope: META_ADS_OAUTH_DEFAULT_SCOPE })).status, 200);
    const downgradedPending = (await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!;
    assert.equal(downgradedPending.policy.kind, 'mcp');
    if (downgradedPending.policy.kind !== 'mcp') throw new Error('expected MCP');
    assert.deepEqual(downgradedPending.policy.allowedTools, ['ads_get_ad_entities', 'ads_get_opportunity_score']);
    assert.equal(downgradedPending.policy.toolPolicies?.ads_create_campaign, undefined);
    await fixture.store.putConnectionAccount({ ...downgradedPending, lifecycle: 'ready' }, downgradedPending.revision, 'system');
    assert.deepEqual((await fixture.store.getAgentConnectionBindingForAccount(id))!.allowedCapabilities, []);
    await fixture.store.putAgentScheduleReference({
      scheduleId: 'schedule_meta_report', agentId: 'agent_support', workspaceId: 'T_TEST',
      channelId: 'C_SUPPORT', createdByMembershipId: 'membership_test_owner',
      runsAsMembershipId: 'membership_test_owner', authorityReceiptId: 'schedule_authority_owner',
      requiredConnectionAccountIds: [id], state: 'active',
    }, undefined, 'system');
    assert.equal((await request(configPath, 'PUT', { clientId: '123456' })).status, 200);
    assert.equal((await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!.lifecycle, 'ready');
    assert.equal((await fixture.store.listAgentScheduleReferences('agent_support'))[0]?.state, 'active');
    assert.equal((await request(configPath, 'PUT', { clientId: '789012' })).status, 200);
    assert.equal((await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!.lifecycle, 'needs_attention');
    const paused = (await fixture.store.listAgentScheduleReferences('agent_support'))[0];
    assert.equal(paused?.state, 'needs_attention');
    assert.deepEqual(paused?.connectionPauseAccountIds, [id]);
    assert.equal((await request(configPath, 'DELETE', {})).status, 200);
    assert.equal((await (await request(configPath, 'GET')).json() as Record<string, any>).configured, false);
  } finally { fixture.store.close(); fixture.settings.close(); }
});

// Defect caught (U7b-4): a reviewed connector's picker could add only what its setup-day listing held.
test("Admin's Refresh tools lists Meta again with its sign-in and keeps the grant by its review, naming what it removes", async () => {
  const listed = ['ads_get_ad_entities', 'ads_account_get_activity_logs'];
  let listings = 0;
  let accepted = 'synthetic-meta-token';
  const mcpGuardedFetch: typeof createMcpGuardedFetch = (options) => createMcpGuardedFetch({
    ...options, cloudflare: false, resolveAddresses: async () => [{ address: '157.240.0.35', family: 4 }],
    pinnedFetch: async (request) => {
      if (request.headers.get('authorization') !== `Bearer ${accepted}`) return new Response('unauthorized', { status: 401 });
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const rpc = await request.json() as { id?: number; method: string; params?: Record<string, any> };
      if (rpc.id === undefined) return new Response(null, { status: 202 });
      if (rpc.method === 'initialize') {
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: rpc.params?.protocolVersion,
          capabilities: { tools: {} }, serverInfo: { name: 'synthetic-meta', version: '1' } } });
      }
      listings += 1;
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { tools: listed.map((name) => ({ name, inputSchema: metaToolSchema(name) })) } });
    },
  });
  const fixture = harness(new FakeTransport(), { mcpGuardedFetch });
  const request = (path: string, method: string, body?: unknown) => fixture.app.request(`http://localhost${path}`, {
    method, headers: auth(), ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    assert.equal((await request('/admin/api/settings/connectors/meta-ads', 'PUT', { clientId: '123456' })).status, 200);
    const created = await request('/admin/api/agents/agent_support/connections', 'POST', {
      workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'meta-ads', label: 'Meta Ads', allowedCapabilities: [],
      mcp: { id: 'meta-ads', displayName: 'Meta Ads', url: META_ADS_MCP_SERVER_URL,
        transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
        lifecycleStatus: 'pending', statusText: '', discoveredTools: [], allowedTools: [], presetId: 'meta-ads' },
    });
    assert.equal(created.status, 201, await created.clone().text());
    const id = ((await created.json()) as Record<string, any>).account.id as string;
    const discoveredTools = ['ads_get_ad_entities', 'ads_get_customconversions'].map((name) => metaDiscoveredTool(name));
    const granted = compileMetaAdsToolAccess({ discoveredTools, requestedTools: ['ads_get_ad_entities', 'ads_get_customconversions'], approvedAccountIds: ['123'] });
    const pending = (await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!;
    if (pending.policy.kind !== 'mcp') throw new Error('expected MCP');
    const ready = await fixture.store.putConnectionAccount({
      ...pending, lifecycle: 'ready', policy: { ...pending.policy, discoveredTools, ...granted },
    }, pending.revision, 'system');
    const client = await getConfiguredMcpOAuthClient(META_ADS_MCP_SERVER_URL, fixture.settings);
    await fixture.settings.setSetting(mcpOAuthSettingKeys(connectionAccountOAuthRef(id))[2], JSON.stringify({
      serverUrl: META_ADS_MCP_SERVER_URL, authorizationServerUrl: 'https://auth.example.com',
      metadata: { issuer: 'https://auth.example.com', authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token', response_types_supported: ['code'] },
      resource: META_ADS_MCP_SERVER_URL, clientInformation: { client_id: '123456' },
      tokens: { access_token: 'synthetic-meta-token', token_type: 'Bearer', expires_in: 3_600 },
      obtainedAt: Date.now(), configurationGeneration: client?.generation,
    }));
    const path = `/admin/api/agents/agent_support/connections/${id}/mcp/refresh`;

    const stale = await request(path, 'POST', { expectedRevision: ready.revision - 1 });
    assert.equal(stale.status, 409);
    assert.equal(listings, 0, 'a stale confirmation lists nothing');

    const refreshed = await request(path, 'POST', { expectedRevision: ready.revision });
    assert.equal(refreshed.status, 200, await refreshed.clone().text());
    const body = await refreshed.json() as Record<string, any>;
    assert.equal(body.notice,
      'Refreshing Meta Ads removed ads_get_customconversions from the tools the Agent may use: Meta Ads doesn\'t list ads_get_customconversions now.');
    assert.deepEqual(body.account.policy.allowedTools, ['ads_get_ad_entities']);
    assert.deepEqual(body.account.policy.toolPolicies, { ads_get_ad_entities: granted.toolPolicies.ads_get_ad_entities });
    assert.deepEqual(body.account.policy.discoveredTools.map(({ name }: { name: string }) => name), listed);
    assert.equal(listings, 1);
    const stored = (await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!;
    assert.equal(stored.lifecycle, 'ready');
    assert.equal(stored.policy.kind === 'mcp' ? stored.policy.oauthAttemptId : undefined, pending.policy.oauthAttemptId,
      'the sign-in and its attempt are kept');
    const toolFields = ['discoveredTools', 'toolsListed', 'allowedTools', 'toolPolicies'];
    const untouched = (policy: object) => Object.fromEntries(Object.entries(policy).filter(([field]) => !toolFields.includes(field)));
    assert.deepEqual(untouched(stored.policy), untouched(ready.policy), 'only the tool fields change; how the key is sent stays');

    // Meta refuses the sign-in: Admin says why in a person's words, not the plugin's next step, and changes nothing.
    accepted = 'another-token';
    const rejected = await request(path, 'POST', { expectedRevision: stored.revision });
    assert.equal(rejected.status, 400);
    const message = ((await rejected.json()) as Record<string, any>).message as string;
    assert.equal(message, 'Nothing changed: Chickpea couldn\'t list Meta Ads\' tools. mcp.facebook.com rejected this key.');
    assert.equal((await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!.revision, stored.revision);

    // A custom server has no Refresh tools.
    const custom = await request('/admin/api/agents/agent_support/connections', 'POST', {
      workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'drift', label: 'Drift', allowedCapabilities: [],
      mcp: { id: 'drift', displayName: 'Drift', url: 'https://mcp.drift.example/mcp', transport: 'streamable-http',
        authMode: 'oauth', headerNames: [], enabled: true, lifecycleStatus: 'pending', statusText: '',
        discoveredTools: [], allowedTools: [] },
    });
    const customId = ((await custom.json()) as Record<string, any>).account.id as string;
    const pendingCustom = (await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === customId)!;
    const customAccount = await fixture.store.putConnectionAccount({ ...pendingCustom, lifecycle: 'ready' }, pendingCustom.revision, 'system');
    const refused = await request(`/admin/api/agents/agent_support/connections/${customId}/mcp/refresh`, 'POST', {
      expectedRevision: customAccount.revision,
    });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as Record<string, any>).error, 'connection_not_ready');
    assert.equal(listings, 1, 'a ready custom server is not listed by Refresh tools');
  } finally { fixture.store.close(); fixture.settings.close(); }
});

// Defect caught: Refresh tools tested on Meta alone; BugSnag's review keeps a tool only while its inputs are unchanged.
test("Admin's Refresh tools on BugSnag drops a granted tool whose inputs changed, and keeps the rest", async () => {
  const schemas: Record<string, Record<string, unknown>> = {
    bugsnag_list_errors: { type: 'object', properties: { project_id: { type: 'string' } } },
    bugsnag_get_error: { type: 'object', properties: { error_id: { type: 'string' } } },
  };
  const mcpGuardedFetch: typeof createMcpGuardedFetch = (options) => createMcpGuardedFetch({
    ...options, cloudflare: false, resolveAddresses: async () => [{ address: '93.184.216.34', family: 4 }],
    pinnedFetch: async (request) => {
      if (request.headers.get('authorization') !== 'Bearer synthetic-bugsnag-token') return new Response('unauthorized', { status: 401 });
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const rpc = await request.json() as { id?: number; method: string; params?: Record<string, any> };
      if (rpc.id === undefined) return new Response(null, { status: 202 });
      if (rpc.method === 'initialize') {
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: rpc.params?.protocolVersion,
          capabilities: { tools: {} }, serverInfo: { name: 'synthetic-bugsnag', version: '1' } } });
      }
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { tools: Object.entries(schemas).map(([name, inputSchema]) => ({
        name, inputSchema, annotations: { readOnlyHint: true },
      })) } });
    },
  });
  const fixture = harness(new FakeTransport(), { mcpGuardedFetch });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const discoveredTools = Object.entries(schemas).map(([name, schema]) => ({
      name, readOnlyHint: true, inputSchema: projectMcpToolInputSchema(schema),
    }));
    const account = await fixture.store.putConnectionAccount({
      id: `connection_${'b'.repeat(32)}`, workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'bugsnag', label: 'BugSnag',
      lifecycle: 'ready', createdByMembershipId: 'membership_test_owner', secretRefId: 'secret_bugsnag',
      policy: {
        kind: 'mcp', url: BUGSNAG_MCP_SERVER_URL, transport: 'streamable-http', authMode: 'oauth', headerNames: [],
        presetId: 'bugsnag', toolAccessMode: 'review', discoveredTools,
        allowedTools: ['bugsnag_list_errors', 'bugsnag_get_error'],
        toolPolicies: { bugsnag_list_errors: { effect: 'read' }, bugsnag_get_error: { effect: 'read' } },
      },
    } as Omit<ConnectionAccount, 'revision' | 'createdAt' | 'updatedAt'>, undefined, 'system');
    await fixture.store.putAgentConnectionBinding({
      agentId: 'agent_support', connectionAccountId: account.id, providerId: 'bugsnag', allowedCapabilities: [], enabled: true,
    }, 'system');
    await fixture.settings.setSetting(mcpOAuthSettingKeys(connectionAccountOAuthRef(account.id))[2], JSON.stringify({
      serverUrl: BUGSNAG_MCP_SERVER_URL, authorizationServerUrl: 'https://auth.example.com',
      metadata: { issuer: 'https://auth.example.com', authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token', response_types_supported: ['code'] },
      resource: BUGSNAG_MCP_SERVER_URL, clientInformation: { client_id: 'synthetic-client' },
      tokens: { access_token: 'synthetic-bugsnag-token', token_type: 'Bearer', expires_in: 3_600 },
      obtainedAt: Date.now(),
    }));
    schemas.bugsnag_get_error = { type: 'object', properties: { error_id: { type: 'string' }, include_events: { type: 'boolean' } } };
    const refreshed = await fixture.app.request(`http://localhost/admin/api/agents/agent_support/connections/${account.id}/mcp/refresh`, {
      method: 'POST', headers: auth(), body: JSON.stringify({ expectedRevision: account.revision }),
    });
    assert.equal(refreshed.status, 200, await refreshed.clone().text());
    const body = await refreshed.json() as Record<string, any>;
    assert.equal(body.notice,
      'Refreshing BugSnag removed bugsnag_get_error from the tools the Agent may use: Chickpea\'s review doesn\'t accept bugsnag_get_error\'s inputs now.');
    assert.deepEqual(body.account.policy.allowedTools, ['bugsnag_list_errors']);
    assert.deepEqual(body.account.policy.toolPolicies, { bugsnag_list_errors: { effect: 'read' } });
  } finally { fixture.store.close(); fixture.settings.close(); }
});

test("Admin offers Meta's helpers after a fresh discovery shows Meta's added optional arguments", async () => {
  const fixture = harness();
  const request = (path: string, method: string, body?: unknown) => fixture.app.request(`http://localhost${path}`, {
    method, headers: auth(), ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    assert.equal((await request('/admin/api/settings/connectors/meta-ads', 'PUT', { clientId: '123456' })).status, 200);
    const created = await request('/admin/api/agents/agent_support/connections', 'POST', {
      workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'meta-ads', label: 'Meta Ads', allowedCapabilities: [],
      mcp: { id: 'meta-ads', displayName: 'Meta Ads', url: 'https://mcp.facebook.com/ads',
        transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
        lifecycleStatus: 'pending', statusText: '', discoveredTools: [], allowedTools: [], presetId: 'meta-ads' },
    });
    assert.equal(created.status, 201, await created.clone().text());
    const id = ((await created.json()) as Record<string, any>).account.id as string;
    // Synthetic schemas shaped like Meta's live helper listings.
    const added = { advertiser_job: { type: 'string' }, scheduled_task_run: { type: 'string' } };
    const shared = { advertiser_request: { type: 'string' }, client_conversation_id: { type: ['string', 'null'] } };
    const discoveredTools = [
      { name: 'ads_get_ad_accounts', inputSchema: projectMcpToolInputSchema({ type: 'object', properties: {
        ...shared, cursor: { type: ['string', 'null'] }, limit: { type: 'integer' }, ...added,
      } }, 'ads_get_ad_accounts') },
      { name: 'ads_get_field_context', inputSchema: projectMcpToolInputSchema({ type: 'object', required: ['field_names'],
        properties: { ...shared, field_names: { type: 'array', items: { type: 'string' } }, ...added },
      }, 'ads_get_field_context') },
    ];
    const pending = (await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!;
    if (pending.policy.kind !== 'mcp') throw new Error('expected MCP');
    const ready = await fixture.store.putConnectionAccount({
      ...pending, lifecycle: 'ready', policy: { ...pending.policy, discoveredTools },
    }, pending.revision, 'system');
    const inventory = await request('/admin/api/agents/agent_support/connections?workspaceId=T_TEST', 'GET');
    assert.equal(inventory.status, 200, await inventory.clone().text());
    assert.deepEqual((await inventory.json() as Record<string, any>).attached[0].mcpToolAccess, [
      { name: 'ads_get_ad_accounts', available: true, effect: 'read' },
      { name: 'ads_get_field_context', available: true, effect: 'read' },
    ]);
    // Without the activity log in discovery, its budget view is neither offered nor grantable.
    const unoffered = await request(`/admin/api/agents/agent_support/connections/${id}/mcp/tools`, 'PUT', {
      expectedRevision: ready.revision, allowedTools: ['chickpea_ads_budget_history'], approvedAccountIds: ['123'],
    });
    assert.equal(unoffered.status, 400);
    assert.equal(((await unoffered.json()) as Record<string, any>).error, 'invalid_tool_selection');
    const saved = await request(`/admin/api/agents/agent_support/connections/${id}/mcp/tools`, 'PUT', {
      expectedRevision: ready.revision,
      allowedTools: ['ads_get_ad_accounts', 'ads_get_field_context'],
      approvedAccountIds: ['123'],
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.deepEqual((await saved.json() as Record<string, any>).account.policy.allowedTools,
      ['ads_get_ad_accounts', 'ads_get_field_context']);
  } finally { fixture.store.close(); fixture.settings.close(); }
});

test("Admin offers Meta's account-wide reads, the activity log among them, as available reports, grants each for the approved accounts, and refuses creatives and errors", async () => {
  const fixture = harness();
  const request = (path: string, method: string, body?: unknown) => fixture.app.request(`http://localhost${path}`, {
    method, headers: auth(), ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    assert.equal((await request('/admin/api/settings/connectors/meta-ads', 'PUT', { clientId: '123456' })).status, 200);
    const created = await request('/admin/api/agents/agent_support/connections', 'POST', {
      workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'meta-ads', label: 'Meta Ads', allowedCapabilities: [],
      mcp: { id: 'meta-ads', displayName: 'Meta Ads', url: 'https://mcp.facebook.com/ads',
        transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
        lifecycleStatus: 'pending', statusText: '', discoveredTools: [], allowedTools: [], presetId: 'meta-ads' },
    });
    assert.equal(created.status, 201, await created.clone().text());
    const id = ((await created.json()) as Record<string, any>).account.id as string;
    const refusedReads = META_DEFERRED_READS.map(({ name }) => name);
    const discoveredTools = [...META_ACCOUNT_READ_NAMES, ...refusedReads].map((name) =>
      ({ name, inputSchema: projectMcpToolInputSchema(metaAccountReadSchema(name), name) }));
    const pending = (await fixture.store.listConnectionAccounts('T_TEST')).find((account) => account.id === id)!;
    if (pending.policy.kind !== 'mcp') throw new Error('expected MCP');
    // The activity log was granted while #775 reviewed it, as on Amber during that probe, and stays granted.
    const activityLog = 'ads_account_get_activity_logs';
    const budgetView = 'chickpea_ads_budget_history';
    const ready = await fixture.store.putConnectionAccount({
      ...pending, lifecycle: 'ready', policy: {
        ...pending.policy, discoveredTools, allowedTools: [activityLog],
        toolPolicies: { [activityLog]: { effect: 'read', argumentConstraints: { ad_account_id: ['123'] } } },
      },
    }, pending.revision, 'system');
    const inventory = await request('/admin/api/agents/agent_support/connections?workspaceId=T_TEST', 'GET');
    assert.equal(inventory.status, 200, await inventory.clone().text());
    assert.deepEqual((await inventory.json() as Record<string, any>).attached[0].mcpToolAccess, [
      ...META_ACCOUNT_READ_NAMES.map((name) => ({ name, available: true, effect: 'read' })),
      // Unreviewed tools are treated as writes, and these stay unavailable.
      ...refusedReads.map((name) => ({ name, available: false, effect: 'write' })),
      // Chickpea's budget view of the activity log is offered beside it.
      { name: budgetView, title: 'Budget history', available: true, effect: 'read' },
    ]);
    const noAccount = await request(`/admin/api/agents/agent_support/connections/${id}/mcp/tools`, 'PUT', {
      expectedRevision: ready.revision, allowedTools: [budgetView],
    });
    assert.equal(noAccount.status, 400);
    assert.match(((await noAccount.json()) as Record<string, any>).message, /Select at least one Meta ad account/);
    for (const name of refusedReads) {
      const refused = await request(`/admin/api/agents/agent_support/connections/${id}/mcp/tools`, 'PUT', {
        expectedRevision: ready.revision, allowedTools: [...META_ACCOUNT_READ_NAMES, name], approvedAccountIds: ['123'],
      });
      assert.equal(refused.status, 400, name);
      assert.match(((await refused.json()) as Record<string, any>).message, /not in the reviewed access contract/, name);
    }
    const saved = await request(`/admin/api/agents/agent_support/connections/${id}/mcp/tools`, 'PUT', {
      expectedRevision: ready.revision, allowedTools: [...META_ACCOUNT_READ_NAMES, budgetView], approvedAccountIds: ['123'],
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    const policy = (await saved.json() as Record<string, any>).account.policy;
    assert.deepEqual(policy.allowedTools, [...META_ACCOUNT_READ_NAMES, budgetView]);
    assert.deepEqual(policy.toolPolicies, Object.fromEntries([...META_ACCOUNT_READ_NAMES, budgetView].map((name) =>
      [name, { effect: 'read', argumentConstraints: { ad_account_id: ['123'] } }])));
  } finally { fixture.store.close(); fixture.settings.close(); }
});

test('Meta App ID rotation does not pause a schedule after a concurrent reconnect wins the account CAS', async () => {
  const fixture = harness();
  const request = (path: string, method: string, body?: unknown) => fixture.app.request(`http://localhost${path}`, {
    method, headers: auth(), ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const configPath = '/admin/api/settings/connectors/meta-ads';
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct',
      defaultAgentId: 'agent_support',
    });
    assert.equal((await request(configPath, 'PUT', { clientId: '123456' })).status, 200);
    const created = await request('/admin/api/agents/agent_support/connections', 'POST', {
      workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'meta-ads', label: 'Meta Ads',
      allowedCapabilities: [],
      mcp: {
        id: 'meta-ads', displayName: 'Meta Ads', url: 'https://mcp.facebook.com/ads',
        transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
        lifecycleStatus: 'pending', statusText: '', discoveredTools: [], allowedTools: [],
        presetId: 'meta-ads',
      },
    });
    assert.equal(created.status, 201, await created.clone().text());
    const id = ((await created.json()) as Record<string, any>).account.id as string;
    const pending = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find((account) => account.id === id)!;
    await fixture.store.putConnectionAccount({ ...pending, lifecycle: 'ready' }, pending.revision, 'system');
    await fixture.store.putAgentScheduleReference({
      scheduleId: 'schedule_meta_reconnected', agentId: 'agent_support', workspaceId: 'T_TEST',
      channelId: 'C_SUPPORT', createdByMembershipId: 'membership_test_owner',
      runsAsMembershipId: 'membership_test_owner', authorityReceiptId: 'schedule_authority_owner',
      requiredConnectionAccountIds: [id], state: 'active',
    }, undefined, 'system');

    const originalPut = fixture.store.putConnectionAccount.bind(fixture.store);
    let reconnectWon = false;
    fixture.store.putConnectionAccount = async (account, expectedRevision, editor) => {
      if (!reconnectWon && account.id === id && account.lifecycle === 'needs_attention') {
        reconnectWon = true;
        const current = (await fixture.store.listConnectionAccounts('T_TEST'))
          .find((candidate) => candidate.id === id)!;
        await originalPut({ ...current, label: 'Reconnected Meta Ads', lifecycle: 'ready' }, current.revision, 'system');
      }
      return originalPut(account, expectedRevision, editor);
    };

    const changed = await request(configPath, 'PUT', { clientId: '789012' });
    assert.equal(changed.status, 200, await changed.clone().text());
    assert.equal(reconnectWon, true);
    const current = (await fixture.store.listConnectionAccounts('T_TEST'))
      .find((account) => account.id === id)!;
    assert.equal(current.lifecycle, 'ready');
    assert.equal(current.label, 'Reconnected Meta Ads');
    const schedule = (await fixture.store.listAgentScheduleReferences('agent_support'))[0];
    assert.equal(schedule?.state, 'active');
    assert.equal(schedule?.connectionPauseAccountIds, undefined);
  } finally { fixture.store.close(); fixture.settings.close(); }
});

test('changing the Meta App ID clears an Agent-level Meta Ads authorization under its credential ref', async () => {
  const linearIssuer = 'https://auth.example.test';
  const oauthFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const issuer = new URL(request.url).hostname === 'www.facebook.com' ? META_ADS_OAUTH_ISSUER : linearIssuer;
    switch (request.url) {
      case 'https://mcp.facebook.com/.well-known/oauth-protected-resource/ads':
        return Response.json({ resource: META_ADS_MCP_SERVER_URL, authorization_servers: [META_ADS_OAUTH_ISSUER] });
      case 'https://mcp.linear.app/.well-known/oauth-protected-resource/mcp':
        return Response.json({ resource: 'https://mcp.linear.app/mcp', authorization_servers: [linearIssuer] });
      case 'https://www.facebook.com/.well-known/oauth-authorization-server/ads':
      case `${linearIssuer}/.well-known/oauth-authorization-server`:
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        });
      case `${linearIssuer}/register`:
        return Response.json({ ...await request.json() as Record<string, unknown>, client_id: 'registered-client' });
      case `${META_ADS_OAUTH_ISSUER}/token`:
      case `${linearIssuer}/token`:
        return Response.json({
          access_token: issuer === linearIssuer ? 'linear-access' : 'meta-access',
          refresh_token: 'refresh', token_type: 'Bearer', expires_in: 3_600,
        });
    }
    throw new Error(`Unexpected OAuth request ${request.method} ${request.url}`);
  };
  const fixture = harness(new FakeTransport(), {
    oauthFetch,
    discoverMcp: async () => listedTools([{ name: 'search' }]),
    identifyMcp: async () => undefined,
  });
  const oauthServer = (id: string, displayName: string, url: string) => ({
    id, displayName, url, transport: 'streamable-http' as const, authMode: 'oauth' as const,
    headerNames: [], enabled: true, lifecycleStatus: 'pending' as const, statusText: '',
    discoveredTools: [], allowedTools: [],
  });
  try {
    assert.equal((await fixture.app.request('http://localhost/admin/api/settings/connectors/meta-ads', {
      method: 'PUT', headers: auth(), body: JSON.stringify({ clientId: '123456' }),
    })).status, 200);
    const agent = await fixture.store.createAgent({
      id: 'agent_meta_legacy', name: 'Meta legacy', instructions: 'Report on ads.', enabled: true,
      model: 'local-stub/security', skills: [], apiConnections: [], repositories: [],
      mcpServers: [
        oauthServer('meta-ads', 'Meta Ads', META_ADS_MCP_SERVER_URL),
        oauthServer('linear', 'Linear', 'https://mcp.linear.app/mcp'),
      ],
    });
    for (const connectionId of ['meta-ads', 'linear']) {
      const started = await fixture.app.request(
        `http://localhost/admin/api/agents/${agent.id}/mcp/oauth/${connectionId}/start`,
        { method: 'POST', headers: auth(), body: '{}' },
      );
      assert.equal(started.status, 200, await started.clone().text());
      const state = new URL((await started.json() as { authorizationUrl: string }).authorizationUrl)
        .searchParams.get('state')!;
      const callback = await fixture.app.request(
        `http://localhost/oauth/callback?state=${encodeURIComponent(state)}&code=accepted`,
      );
      assert.equal(callback.headers.get('location'),
        `/admin/agents/${agent.id}?oauth=connected&connection=${connectionId}`);
    }
    const [metaServer, linearServer] = agent.mcpServers;
    const metaRef = boundMcpCredentialRef(agent.id, metaServer!);
    const linearRef = boundMcpCredentialRef(agent.id, linearServer!);
    const metaKeys = mcpOAuthSettingKeys(metaRef).slice(0, 3);
    const linearKeys = mcpOAuthSettingKeys(linearRef);
    const metaTokens = await fixture.settings.getSetting(metaKeys[2]!);
    assert.match(metaTokens ?? '', /"configurationGeneration":/);
    assert.match(metaTokens ?? '', /meta-access/);
    const linearBefore = await fixture.settings.getSettings(linearKeys);
    assert.match(linearBefore[2] ?? '', /linear-access/);

    const changed = await fixture.app.request('http://localhost/admin/api/settings/connectors/meta-ads', {
      method: 'PUT', headers: auth(), body: JSON.stringify({ clientId: '789012' }),
    });
    assert.equal(changed.status, 200, await changed.clone().text());

    assert.deepEqual(await fixture.settings.getSettings(metaKeys), [undefined, undefined, undefined]);
    assert.deepEqual(await fixture.settings.getSettings(linearKeys), linearBefore);
    const resolve = (ref: typeof metaRef, serverUrl: string) => resolveMcpOAuthAccessToken(
      { ref, serverUrl }, { settings: fixture.settings, fetchFn: oauthFetch },
    );
    await assert.rejects(resolve(metaRef, META_ADS_MCP_SERVER_URL),
      (error: unknown) => error instanceof McpOAuthError && error.code === 'reauthorization_required');
    assert.equal(await resolve(linearRef, 'https://mcp.linear.app/mcp'), 'linear-access');
  } finally { fixture.store.close(); fixture.settings.close(); }
});

test('MCP OAuth start accepts the full scope list a vendor preset requests', async () => {
  const preset = getConnectorPreset('apollo');
  assert.ok(preset && 'auth' in preset && preset.auth.kind === 'oauth' && preset.auth.scope && preset.url);
  const scope = preset.auth.scope;
  assert.ok(scope.length > 1_024, 'the regression needs a scope longer than the old limit');
  const issuer = 'https://mcp.apollo.io';
  const oauthFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    switch (request.url) {
      case `${issuer}/.well-known/oauth-protected-resource/mcp`:
        return Response.json({ resource: preset.url, authorization_servers: [issuer] });
      case `${issuer}/.well-known/oauth-authorization-server`:
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        });
      case `${issuer}/register`:
        return Response.json({ ...await request.json() as Record<string, unknown>, client_id: 'registered-client' });
    }
    throw new Error(`Unexpected OAuth request ${request.method} ${request.url}`);
  };
  const fixture = harness(new FakeTransport(), { oauthFetch });
  try {
    const agent = await fixture.store.createAgent({
      id: 'agent_apollo', name: 'Prospecting', instructions: 'Research accounts.', enabled: true,
      model: 'local-stub/security', skills: [], apiConnections: [], repositories: [],
      mcpServers: [{
        id: 'apollo', displayName: preset.name, url: preset.url, transport: 'streamable-http',
        authMode: 'oauth', headerNames: [], enabled: true, lifecycleStatus: 'pending', statusText: '',
        discoveredTools: [], allowedTools: [], oauthScope: scope, presetId: 'apollo',
      }],
    });
    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/${agent.id}/mcp/oauth/apollo/start`,
      { method: 'POST', headers: auth(), body: JSON.stringify({ scope }) },
    );
    assert.equal(started.status, 200, await started.clone().text());
    const authorizationUrl = new URL((await started.json() as { authorizationUrl: string }).authorizationUrl);
    assert.equal(authorizationUrl.origin + authorizationUrl.pathname, `${issuer}/authorize`);
    assert.equal(authorizationUrl.searchParams.get('scope'), scope);
  } finally { fixture.store.close(); fixture.settings.close(); }
});

test('Agent connection MCP OAuth start accepts the full scope list a vendor preset requests', async () => {
  const preset = getConnectorPreset('apollo');
  assert.ok(preset && 'auth' in preset && preset.auth.kind === 'oauth' && preset.auth.scope && preset.url);
  const scope = preset.auth.scope;
  assert.ok(scope.length > 1_024, 'the regression needs a scope longer than the old limit');
  let startedInput: StartMcpOAuthInput | undefined;
  const fixture = harness(new FakeTransport(), {
    startMcpOAuth: async (input) => {
      startedInput = input;
      return { authorizationUrl: new URL('https://mcp.apollo.io/authorize?state=opaque'), state: 'opaque' };
    },
  });
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    const created = await fixture.app.request('http://localhost/admin/api/agents/agent_support/connections', {
      method: 'POST', headers: auth(),
      body: JSON.stringify({
        workspaceId: 'T_TEST', ownerKind: 'team', providerId: 'apollo', label: preset.name,
        allowedCapabilities: [],
        mcp: {
          id: 'apollo', displayName: preset.name, url: preset.url, transport: 'streamable-http',
          authMode: 'oauth', headerNames: [], enabled: true, lifecycleStatus: 'pending', statusText: '',
          discoveredTools: [], allowedTools: [], oauthScope: scope, presetId: 'apollo',
        },
      }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    const accountId = (await created.json() as { account: { id: string } }).account.id;

    const started = await fixture.app.request(
      `http://localhost/admin/api/agents/agent_support/connections/${accountId}/oauth/mcp/start`,
      { method: 'POST', headers: auth(), body: JSON.stringify({ scope }) },
    );
    assert.equal(started.status, 200, await started.clone().text());
    assert.equal(startedInput?.scope, scope);
  } finally { fixture.store.close(); fixture.settings.close(); }
});

test('an Agent saves a connection whose server lists more than 50 tools', async () => {
  const fixture = harness();
  try {
    const names = Array.from({ length: 56 }, (_, index) => `gitlab_tool_${index}`);
    const created = await fixture.store.createAgent({
      id: 'agent_many_tools', name: 'Code review', instructions: 'Review merge requests.', enabled: true,
      model: 'local-stub/security', skills: [], apiConnections: [], repositories: [],
      mcpServers: [{
        id: 'gitlab', displayName: 'GitLab', url: 'https://gitlab.example.com/api/v4/mcp',
        transport: 'streamable-http', authMode: 'none', headerNames: [], enabled: true,
        lifecycleStatus: 'ready', statusText: 'Connected',
        discoveredTools: names.map((name) => ({ name })), allowedTools: names,
      }],
    });
    const { credentialRef: _credentialRef, ...policy } = created.mcpServers[0]!;
    const saved = await fixture.app.request(`http://localhost/admin/api/agents/${created.id}`, {
      method: 'PATCH', headers: auth(),
      body: JSON.stringify({
        expectedRevision: created.revision,
        credentialConfigurationBinding: agentCredentialConfigurationBinding(created.credentialIncarnation),
        mcpServers: [{ ...policy, displayName: 'GitLab.com' }],
      }),
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    const stored = (await fixture.store.getAgent(created.id)).mcpServers[0]!;
    assert.equal(stored.displayName, 'GitLab.com');
    assert.deepEqual(stored.discoveredTools.map((tool) => tool.name), names);
    assert.deepEqual(stored.allowedTools, names);
  } finally { fixture.store.close(); fixture.settings.close(); }
});

test('members cannot configure the installation Meta app', async () => {
  const fixture = harness(new FakeTransport(), {}, {}, { userId: 'member', membershipId: 'membership_member', organizationId: 'org_oss', role: 'member', authenticatorKind: 'test_slack_session', credentialId: 'session_member', correlationId: 'test_member', machine: false });
  try {
    for (const method of ['PUT', 'DELETE']) {
      const response = await fixture.app.request('http://localhost/admin/api/settings/connectors/meta-ads', { method, headers: auth(), body: JSON.stringify({ clientId: '123' }) });
      assert.equal(response.status, 403);
    }
    const read = await fixture.app.request('http://localhost/admin/api/settings/connectors/meta-ads', { headers: auth() });
    const body = await read.json() as Record<string, any>;
    assert.equal(body.canConfigure, false);
    assert.equal(body.clientId, undefined);
  } finally { fixture.store.close(); fixture.settings.close(); }
});

test('a custom API connection may not name any GitHub host the GitHub App integration manages', async () => {
  const fixture = harness(new FakeTransport());
  try {
    await createAgent(fixture.app);
    const patch = async (allowedHosts: string[]) => {
      const agent = await fixture.store.getAgent('agent_support');
      return fixture.app.request('http://localhost/admin/api/agents/agent_support', {
        method: 'PATCH',
        headers: auth(),
        body: JSON.stringify({
          expectedRevision: agent.revision,
          credentialConfigurationBinding: agentCredentialConfigurationBinding(agent.credentialIncarnation),
          apiConnections: [{
            id: 'pasted-token', displayName: 'Pasted token', allowedHosts, pathPrefixes: ['/repos'],
            headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET', 'POST'],
            enabled: true, authMode: 'credential',
          }],
        }),
      });
    };
    for (const host of ['api.github.com', 'github.com', 'uploads.github.com', 'Uploads.GitHub.com']) {
      const refused = await patch(['api.example.com', host]);
      assert.equal(refused.status, 400, host);
      assert.deepEqual(await refused.json(), {
        error: 'invalid_request',
        message: 'GitHub is managed by the GitHub App integration; connect it in Settings → GitHub',
      }, host);
    }
    assert.deepEqual((await fixture.store.getAgent('agent_support')).apiConnections, []);
    const accepted = await patch(['api.example.com']);
    assert.equal(accepted.status, 200, await accepted.clone().text());
  } finally { fixture.store.close(); fixture.settings.close(); }
});

test('an Admin rename onto a taken handle still saves it with suggestions while Slack keeps the old one', async () => {
  const transport = new FakeTransport();
  transport.groups.push({ id: 'S_OTHER_APP', name: 'QA Fixtures', handle: 'qa-checks', disabled: false });
  const update = transport.updateUserGroup.bind(transport);
  transport.updateUserGroup = async (id, patch) => {
    if (transport.groups.some((group) => group.id !== id && group.handle === patch.handle)) {
      throw new SlackTransportError('usergroups.update', 'handle_already_exists');
    }
    return update(id, patch);
  };
  const fixture = harness(transport);
  try {
    await createAgent(fixture.app);
    const added = await supportAgentRequest(fixture.app, 'POST', '/channels', {
      workspaceId: 'T_TEST', channelId: 'C_SUPPORT',
    });
    assert.equal(added.body.agent.slackPresence.normalizedHandle, 'support');
    const { revision } = await fixture.store.getAgent('agent_support');

    const renamed = await supportAgentRequest(fixture.app, 'PATCH', '', { expectedRevision: revision, handle: 'qa-checks' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.presenceRecovery.title, '@qa-checks is already in use');
    const stored = await fixture.store.getAgent('agent_support');
    assert.deepEqual(
      {
        lifecycle: stored.lifecycle,
        handle: stored.slackPresence?.normalizedHandle,
        health: stored.slackPresence?.health,
        suggestions: stored.slackPresence?.handleSuggestions,
      },
      {
        lifecycle: 'needs_attention',
        handle: 'qa-checks',
        health: 'needs_attention',
        suggestions: ['qa-checks-team', 'qa-checks-2', 'qa-checks-3'],
      },
    );
    assert.equal(transport.groups.find(({ id }) => id === stored.slackPresence?.userGroupId)?.handle, 'support');
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});

test('an Agent\'s Notion row never sends its chosen page ids, or a title outside its choice, to the browser', async () => {
  const plan = '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d';
  const journal = '9f8e7d6c-5b4a-4928-9706-f5e4d3c2b1a0';
  const fixture = harness();
  try {
    await createAgent(fixture.app);
    await fixture.store.ensureWorkspaceInstallation({
      workspaceId: 'T_TEST', teamId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_support',
    });
    await fixture.store.createAgentOwnedConnection({
      account: {
        id: 'connection_notion_team', workspaceId: 'T_TEST', ownerKind: 'team',
        createdByMembershipId: 'membership_test_owner', providerId: 'notion', label: 'Notion · Team',
        policy: {
          kind: 'managed', adapterId: 'composio', toolkit: 'notion',
          principalRef: 'chickpea:organization:org_oss', accountRef: 'ca_notion_team',
          allowedCapabilities: ['notion.content.search'],
          grantSummary: {
            items: [
              { id: plan, type: 'page', label: 'Launch plan' },
              { id: journal, type: 'page', label: 'Maya journal' },
            ],
            truncated: false,
          },
        },
        secretRefId: 'secret_notion_team', lifecycle: 'ready',
      },
      binding: {
        agentId: 'agent_support', connectionAccountId: 'connection_notion_team', providerId: 'notion',
        allowedCapabilities: ['notion.content.search'], enabled: true,
        resourceConstraints: { notionPages: [plan] },
      },
    }, 'system');

    for (const path of ['/admin/api/agents/agent_support/connections', '/admin/api/connections']) {
      const listed = await fixture.app.request(`http://localhost${path}?workspaceId=T_TEST`, { headers: auth() });
      assert.equal(listed.status, 200, await listed.clone().text());
      const body = await listed.json() as {
        attached?: Array<{ account: { id: string; policy: { grantSummary?: { items: Array<{ label: string }> } } } }>;
        accounts?: Array<{ account: { id: string; policy: { grantSummary?: { items: Array<{ label: string }> } } } }>;
      };
      const rows = body.attached ?? body.accounts ?? [];
      assert.deepEqual(rows.map(({ account }) => account.id), ['connection_notion_team'], path);
      assert.deepEqual(rows[0]!.account.policy.grantSummary?.items.map(({ label }) => label), ['Launch plan'], path);
      const text = JSON.stringify(body);
      for (const leaked of [plan, journal, 'notionPages', 'Maya journal']) {
        assert.equal(text.includes(leaked), false, `${path}: ${leaked}`);
      }
    }
  } finally {
    fixture.store.close();
    fixture.settings.close();
  }
});
