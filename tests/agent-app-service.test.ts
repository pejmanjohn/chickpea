import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';

import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { type AgentAppLifecycle, type CustomAgentConfig, appRecordOf } from '../src/config/types.ts';
import type { AgentSlackAppsHost } from '../src/slack/agent-apps/host.ts';
import { AgentSlackApps, type AgentAppTransport } from '../src/slack/agent-apps/service.ts';
import { readAppSecrets, saveConfigurationToken, writeAppSecrets } from '../src/slack/agent-apps/secrets.ts';
import {
  type AgentAppSlackApi,
  AmbiguousEffect,
  SlackRefused,
  type CreatedAgentApp,
  type SlackManifestProblem,
  createAgentAppSlackApi,
} from '../src/slack/agent-apps/slack-api.ts';
import { AGENT_APP_BOT_EVENTS, type SlackAppCreateManifest, type SlackAppManifest } from '../src/slack/app-manifest.ts';
import { uploadAgentAvatar } from '../src/slack/agent-presence/avatar-assets.ts';
import { generateCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { AGENT_APP_BOT_SCOPES } from '../src/slack/scopes.ts';
import { SlackTransportError, type SlackUserGroup } from '../src/slack/transport/types.ts';
import { escapeMrkdwn } from '../src/slack/ui/text.ts';
import { captureSlackRefusals } from './helpers/agent-app-refusals.ts';
import { refuseLikeSlack } from './helpers/slack-manifest-rules.ts';

const NOW = 1_800_000_000_000;
const TEAM = 'TACME';
const OWNER = 'UOWNER';
const HOST: AgentSlackAppsHost = {
  requestUrls: (installationId, appId) => ({
    events: `https://cloud.test/channels/slack/agent-apps/${installationId}/${appId}/tok/events`,
    interactions: `https://cloud.test/channels/slack/agent-apps/${installationId}/${appId}/tok/interactions`,
  }),
  redirectUri: 'https://cloud.test/slack/agent-apps/callback',
  allowUrl: (agentId) => `https://cloud.test/slack/agent-apps/allow/${agentId}`,
  addUrl: (agentId) => `https://cloud.test/slack/agent-apps/add/${agentId}`,
};
const ENV = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_a' });

class Crash extends Error {
  readonly name = 'Crash';
}

/** Counts every external call across Slack and the main bot; crashes right after the k-th one completes. */
class ExternalCalls {
  count = 0;
  crashAfter: number | undefined;
  log: string[] = [];
  async through<T>(name: string, call: () => Promise<T>): Promise<T> {
    const result = await call();
    this.count += 1;
    this.log.push(name);
    if (this.crashAfter !== undefined && this.count === this.crashAfter) throw new Crash(`after ${name}`);
    return result;
  }
}

class FakeSlack implements AgentAppSlackApi {
  created: CreatedAgentApp[] = [];
  manifests: SlackAppCreateManifest[] = [];
  updates: Array<{ appId: string; manifest: SlackAppManifest }> = [];
  icons: Array<{ appId: string; px: number }> = [];
  deleted: string[] = [];
  refuseCreate: SlackRefused | string | undefined;
  refuseUpdate: SlackRefused | undefined;
  refuseIcon: SlackRefused | undefined;
  refuseDelete: SlackRefused | undefined;
  /** Someone deleted the app in Slack: as Slack answered then, a delete of it is `no_permission` and its export `app_not_found`. */
  deletedInSlack = false;
  ambiguousCreate = false;
  rotations = 0;
  /** Slack sends url_verification to an Events URL as it saves it; the host answers only with the app's stored signing secret. */
  verifyEventsUrl: (appId: string) => Promise<void> = async () => undefined;
  constructor(private readonly calls: ExternalCalls) {}
  async rotate(refreshToken: string) {
    this.rotations += 1;
    assert.match(refreshToken, /^xoxe-1-/);
    return { accessToken: `xoxe.xoxp-1-access-${this.rotations}`, refreshToken: `xoxe-1-refresh-${this.rotations}`, teamId: TEAM, expiresAt: NOW + 12 * 3_600_000 };
  }
  async revoke() {}
  create(token: string, manifest: SlackAppCreateManifest) {
    return this.calls.through('create', async () => {
      assert.match(token, /^xoxe\.xoxp-1-access-/);
      this.manifests.push(manifest);
      refuseLikeSlack('apps.manifest.create', manifest);
      if (this.refuseCreate instanceof SlackRefused) throw this.refuseCreate;
      if (this.refuseCreate) throw new SlackRefused('apps.manifest.create', this.refuseCreate);
      if (this.ambiguousCreate) throw new AmbiguousEffect('apps.manifest.create', 'network_error');
      const n = this.created.length + 1;
      const created = { appId: `A0APP${n}`, clientId: `${n}.client`, clientSecret: `client-secret-${n}`, signingSecret: `signing-secret-${n}` };
      this.created.push(created);
      return created;
    });
  }
  definedBotScopes() {
    return this.calls.through('export', async () => {
      if (this.deletedInSlack) throw new SlackRefused('apps.manifest.export', 'app_not_found');
      return [...AGENT_APP_BOT_SCOPES];
    });
  }
  update(_token: string, appId: string, manifest: SlackAppManifest) {
    return this.calls.through('update', async () => {
      refuseLikeSlack('apps.manifest.update', manifest);
      if (this.refuseUpdate) throw this.refuseUpdate;
      await this.verifyEventsUrl(appId);
      this.updates.push({ appId, manifest });
    });
  }
  setIcon(_token: string, appId: string, png: Uint8Array) {
    return this.calls.through('setIcon', async () => {
      if (this.refuseIcon) throw this.refuseIcon;
      this.icons.push({ appId, px: pngWidth(png) });
    });
  }
  async exchange(): Promise<never> { throw new Error('not in this unit'); }
  async uninstall(): Promise<never> { throw new Error('not in this unit'); }
  async botInstalled(): Promise<never> { throw new Error('not in this unit'); }
  delete(_token: string, appId: string) {
    return this.calls.through('delete', async () => {
      if (this.deletedInSlack) throw new SlackRefused('apps.manifest.delete', 'no_permission');
      if (this.refuseDelete) throw this.refuseDelete;
      this.deleted.push(appId);
      return 'deleted' as const;
    });
  }
}

interface Posted { channelId: string; text: string; blocks: unknown[]; idempotencyKey: string | undefined }

class FakeTransport implements AgentAppTransport {
  disabled: string[] = [];
  /** Refuse the disable: `true` as Slack does without the Owner's permission, or with the code given. */
  refuseDisable: boolean | string = false;
  posted: Posted[] = [];
  constructor(private readonly calls: ExternalCalls) {}
  async lookupChannel(): Promise<never> { throw new Error('not in this unit'); }
  async joinPublicChannel(): Promise<never> { throw new Error('not in this unit'); }
  async channelHasMember(): Promise<never> { throw new Error('not in this unit'); }
  disableUserGroup(id: string) {
    return this.calls.through('disableUserGroup', async (): Promise<SlackUserGroup> => {
      if (this.refuseDisable) throw new SlackTransportError('usergroups.disable', this.refuseDisable === true ? 'permission_denied' : this.refuseDisable);
      if (this.disabled.includes(id)) throw new SlackTransportError('usergroups.disable', 'already_disabled');
      this.disabled.push(id);
      return { id, name: 'Support', handle: 'support', disabled: true };
    });
  }
  async enableUserGroup(id: string): Promise<SlackUserGroup> {
    this.disabled = this.disabled.filter((candidate) => candidate !== id);
    return { id, name: 'Support', handle: 'support', disabled: false };
  }
  async listUserGroups(): Promise<SlackUserGroup[]> { return []; }
  async updateUserGroup(): Promise<never> { throw new Error('not in this unit'); }
  openDirectConversation(userId: string) {
    return this.calls.through('openDirectConversation', async () => ({ id: `D_${userId}`, private: true, member: true, archived: false }));
  }
  postMessage(input: { channelId: string; text: string; blocks?: unknown[]; idempotencyKey?: string }) {
    return this.calls.through('postMessage', async () => {
      const existing = this.posted.findIndex((message) => message.idempotencyKey !== undefined && message.idempotencyKey === input.idempotencyKey);
      if (existing >= 0) return { channelId: input.channelId, ts: `${existing + 1}.0` };
      this.posted.push({ channelId: input.channelId, text: input.text, blocks: input.blocks ?? [], idempotencyKey: input.idempotencyKey });
      return { channelId: input.channelId, ts: `${this.posted.length}.0` };
    });
  }
}

function agent(id: string, name: string, handle: string, userGroupId?: string): CustomAgentConfig {
  return {
    id, kind: 'user', revision: 1, name, description: `${name} helps customers.`, instructions: `You are ${name}.`, enabled: true,
    lifecycle: 'active', editPolicy: 'creator_and_admins', configurationGeneration: 1,
    slackPresence: {
      requestedHandle: handle, normalizedHandle: handle, desiredState: userGroupId ? 'active' : 'unpublished',
      health: userGroupId ? 'healthy' : 'unpublished', avatar: { kind: 'generated', revision: 1, seed: id },
      ...(userGroupId ? { userGroupId } : {}),
    },
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  };
}

/** A valid grayscale PNG of `px` by `px`, enough for a raster sniff and the IHDR read. */
function png(px: number): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const typeBytes = new TextEncoder().encode(type);
    const body = new Uint8Array(typeBytes.length + data.length);
    body.set(typeBytes); body.set(data, typeBytes.length);
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set(body, 4);
    new DataView(out.buffer).setUint32(8 + data.length, crc32(body) >>> 0);
    return out;
  };
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, px); view.setUint32(4, px); ihdr[8] = 8; ihdr[9] = 0;
  const raw = new Uint8Array((px + 1) * px);
  const idat = new Uint8Array(deflateSync(raw));
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))];
  const total = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { total.set(part, offset); offset += part.length; }
  return total;
}

function pngWidth(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(16);
}

interface Fixture {
  config: SqliteConfigStore;
  settings: SqliteSettingsStore;
  slack: FakeSlack;
  transport: FakeTransport;
  calls: ExternalCalls;
  service: AgentSlackApps;
  clock: { now: number };
  realmWrites: string[];
  crashRealmWriteOnce: boolean;
  /** The signing secret the host could read for each app when Slack verified its Events URL. */
  signingSecretsAtUpdate: Array<string | undefined>;
  /** Whether the installation lacks the Owner's user-group permission, read when the service asks. */
  permission: { missing: boolean };
}

async function fixture(
  t: TestContext,
  options: { noMembership?: boolean; token?: boolean; avatarPx?: number; userGroupId?: string | undefined; permissionMissing?: boolean } = {},
): Promise<Fixture> {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => { config.close(); settings.close(); });
  const support = await config.createAgent(agent('agent_support', 'Support', 'support', 'userGroupId' in options ? options.userGroupId : 'S1'));
  await config.ensureWorkspaceInstallation({ workspaceId: TEAM, teamId: TEAM, transportMode: 'direct', defaultAgentId: support.id, runtimeContract: 'chickpea-v1' });
  if (options.avatarPx) {
    await uploadAgentAvatar({ editor: 'system', config, settings, agentId: support.id, bytes: png(options.avatarPx), contentType: 'image/png', publicOrigin: 'https://core.test' });
  }
  const calls = new ExternalCalls();
  const slack = new FakeSlack(calls);
  const transport = new FakeTransport(calls);
  const keyring = generateCredentialKeyring('k1');
  const clock = { now: NOW };
  const f: Fixture = {
    config, settings, slack, transport, calls, clock, realmWrites: [], crashRealmWriteOnce: false, signingSecretsAtUpdate: [],
    permission: { missing: options.permissionMissing ?? false },
    service: undefined as unknown as AgentSlackApps,
  };
  slack.verifyEventsUrl = async (appId) => {
    f.signingSecretsAtUpdate.push((await readAppSecrets({ credentials: settings, keyring, slack }, appId))?.secrets.signingSecret);
  };
  const realm = Object.assign(Object.create(settings) as SqliteSettingsStore, {
    replaceEncryptedCredentialRevision: async (input: Parameters<SqliteSettingsStore['replaceEncryptedCredentialRevision']>[0]) => {
      if (input.key.startsWith('agent-slack-app.')) {
        const current = await config.getAgent('agent_support');
        f.realmWrites.push(appRecordOf(current.slackPresence)?.state ?? 'none');
        if (f.crashRealmWriteOnce) { f.crashRealmWriteOnce = false; throw new Crash('before the realm write'); }
      }
      return settings.replaceEncryptedCredentialRevision(input);
    },
  });
  if (options.token !== false) {
    assert.equal(await saveConfigurationToken({ credentials: settings, keyring, slack }, TEAM, 'xoxe-1-pasted-token-0000'), 'saved');
  }
  f.service = new AgentSlackApps({
    env: ENV, stores: { config, settings: realm }, host: HOST, transport, slack, keyring,
    now: () => clock.now, publicOrigin: async () => 'https://core.test',
    userGroupPermissionMissing: async () => f.permission.missing,
    armSwitch: async () => undefined,
    ownerMembership: async (_team, user) => options.noMembership ? undefined : user, memberInSlack: async (id) => ({ membershipId: id, slackUserId: id, role: 'owner' }),
  });
  return f;
}

async function appOf(f: Fixture): Promise<AgentAppLifecycle | undefined> {
  return appRecordOf((await f.config.getAgent('agent_support')).slackPresence);
}

/** An `agent_app` presence as the order before this one stored it from the start: the group released at once. */
async function setApp(
  f: Fixture,
  app: AgentAppLifecycle,
  released: { userGroupId: string; desiredState?: 'active' | 'disabled'; health?: 'healthy' | 'needs_attention' } = { userGroupId: 'S1' },
): Promise<void> {
  const agent = await f.config.getAgent('agent_support');
  await f.config.updateAgent(agent.id, {
    slackPresence: {
      kind: 'agent_app', requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'pending',
      avatar: agent.slackPresence!.avatar, released, app,
    },
  }, agent.revision, 'system');
}

/** An older record that has yet to release its group, as that order started every move. */
const RELEASING: AgentAppLifecycle = { state: 'releasing_handle', at: NOW, startedBy: OWNER };

/** The operator lines for an app Chickpea would not use because its record names another Agent. */
function recordRefusals(t: TestContext): unknown[] {
  const lines: unknown[] = [];
  const warn = console.warn.bind(console);
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    if ((args[0] as { event?: unknown } | undefined)?.event === 'chickpea.agent_app.record_refused') lines.push(args[0]);
    else warn(...args);
  });
  return lines;
}

function buttonUrls(message: Posted): string[] {
  const actions = message.blocks.find((block) => (block as { type: string }).type === 'actions') as { elements: Array<{ url?: string }> } | undefined;
  return actions?.elements.map((element) => element.url ?? '').filter(Boolean) ?? [];
}

/** Every button on a message, as its label and where it goes or what it does. */
function buttons(message: Posted): Array<[string, string]> {
  const actions = message.blocks.find((block) => (block as { type: string }).type === 'actions') as
    { elements: Array<{ text: { text: string }; url?: string; action_id: string }> } | undefined;
  return actions?.elements.map((element) => [element.text.text, element.url ?? element.action_id]) ?? [];
}

const PERMISSION_NEEDED = escapeMrkdwn(
  "Chickpea needs one more Slack permission to give @support its own Slack app. In Chickpea Admin, choose Update in Slack, then try again.",
);

// Defects caught: a start that turns the user group off before the app exists, so the Agent goes quiet until Allow.
test('a start keeps the user group answering, creates without URLs, stores the secrets, adds the URLs, sets the icon and asks the Owner', async (t) => {
  const f = await fixture(t);
  const outcome = await f.service.start('agent_support', OWNER);
  assert.equal(outcome.kind, 'started');
  assert.deepEqual(f.calls.log, ['create', 'update', 'setIcon', 'openDirectConversation', 'postMessage']);
  assert.deepEqual(f.transport.disabled, [], 'the group is never touched before Allow');

  const [createManifest] = f.slack.manifests;
  assert.ok(createManifest);
  assert.deepEqual(Object.keys(createManifest.settings).sort(), ['is_mcp_enabled', 'org_deploy_enabled', 'socket_mode_enabled', 'token_rotation_enabled'],
    'create carries neither event subscriptions nor interactivity');
  assert.deepEqual(createManifest.oauth_config.redirect_urls, [HOST.redirectUri]);
  assert.deepEqual(createManifest.oauth_config.scopes, { bot: [...AGENT_APP_BOT_SCOPES] });
  assert.equal(createManifest.display_information.name, 'Support');
  assert.equal(createManifest.features.bot_user.display_name, 'support', "the bot is named by the Agent's handle");
  assert.equal(createManifest.features.app_home.home_tab_enabled, false);

  assert.deepEqual(f.realmWrites, ['created'], 'the record commits before the realm write');
  assert.deepEqual((await readAppSecrets({ credentials: f.settings, keyring: f.service['secrets'].keyring, slack: f.slack }, 'A0APP1'))?.secrets, {
    clientSecret: 'client-secret-1', signingSecret: 'signing-secret-1',
  });
  assert.deepEqual(f.signingSecretsAtUpdate, ['signing-secret-1'], 'the signing secret is stored before the update that sets the Events URL');

  const [update] = f.slack.updates;
  assert.ok(update);
  assert.equal(update.appId, 'A0APP1');
  const { event_subscriptions: subscriptions, interactivity, ...unchanged } = update.manifest.settings;
  assert.deepEqual(subscriptions, { request_url: HOST.requestUrls('inst_a', 'A0APP1').events, bot_events: [...AGENT_APP_BOT_EVENTS] });
  assert.ok(subscriptions?.bot_events.includes('member_joined_channel'), "Slack's own Add of the bot reaches the Agent");
  assert.ok(['channels:read', 'groups:read', 'mpim:read'].every((scope) => createManifest.oauth_config.scopes.bot.includes(scope)),
    'with the scopes that event needs');
  assert.ok(createManifest.oauth_config.scopes.bot.includes('channels:join'), "Admin's Add brings the bot into a public Channel");
  assert.deepEqual(interactivity, { is_enabled: true, request_url: HOST.requestUrls('inst_a', 'A0APP1').interactions });
  assert.deepEqual({ ...update.manifest, settings: unchanged }, createManifest, 'the update repeats everything the create set');

  assert.deepEqual(f.slack.icons, [{ appId: 'A0APP1', px: 512 }]);
  const app = await appOf(f);
  assert.equal(app?.state, 'awaiting_consent');
  assert.equal(app?.state === 'awaiting_consent' && app.icon, 'agent_avatar');
  assert.deepEqual(app?.state === 'awaiting_consent' ? app.allowDm : undefined, { channelId: `D_${OWNER}`, ts: '1.0' });
  const [dm] = f.transport.posted;
  assert.equal(dm?.channelId, `D_${OWNER}`);
  assert.equal(dm?.text, escapeMrkdwn("Support's Slack app is ready. Choose Allow to add it to this workspace. After that, people can message @support directly and mention it in channels it's in."));
  assert.deepEqual(buttonUrls(dm!), [HOST.allowUrl('agent_support')]);
  const presence = (await f.config.getAgent('agent_support')).slackPresence;
  assert.deepEqual(presence && { kind: presence.kind, userGroupId: presence.userGroupId, desiredState: presence.desiredState, health: presence.health },
    { kind: undefined, userGroupId: 'S1', desiredState: 'active', health: 'healthy' }, 'the group holds the handle, as it stood before the start');
  assert.equal(JSON.stringify(presence).includes('secret'), false, 'no secret in presence');
});

test('a 256 px avatar uploads the 512 px default instead', async (t) => {
  const f = await fixture(t, { avatarPx: 256 });
  await f.service.start('agent_support', OWNER);
  assert.deepEqual(f.slack.icons, [{ appId: 'A0APP1', px: 512 }]);
  const app = await appOf(f);
  assert.equal(app?.state === 'awaiting_consent' && app.icon, 'default_avatar');
});

test('an Agent without a user group skips the release, and without a token nothing starts', async (t) => {
  const bare = await fixture(t, { userGroupId: undefined });
  assert.equal((await bare.service.start('agent_support', OWNER)).kind, 'started');
  assert.deepEqual(bare.calls.log, ['create', 'update', 'setIcon', 'openDirectConversation', 'postMessage']);
  const noToken = await fixture(t, { token: false });
  assert.deepEqual(await noToken.service.start('agent_support', OWNER), { kind: 'token_needed' });
  assert.deepEqual(noToken.calls.log, []);
  assert.equal((await noToken.config.getAgent('agent_support')).slackPresence?.kind, undefined);
});

test('a crash after any external call reruns to the same end with one create and one message', async (t) => {
  const clean = await fixture(t);
  await clean.service.start('agent_support', OWNER);
  const cleanApp = await appOf(clean);
  const total = clean.calls.count;
  assert.equal(total, 5);
  for (let k = 1; k <= total; k += 1) {
    const f = await fixture(t);
    f.calls.crashAfter = k;
    await assert.rejects(() => f.service.start('agent_support', OWNER), Crash, `crash after call ${k}`);
    f.calls.crashAfter = undefined;
    await f.service.advance('agent_support');
    if (k === 1) {
      assert.equal((await appOf(f))?.state, 'creating', 'within the settle window nothing creates again');
      f.clock.now = NOW + 60_000;
      await f.service.advance('agent_support');
      const app = await appOf(f);
      assert.equal(app?.state === 'needs_attention' && app.reason, 'ambiguous_create', `after call ${k}`);
      assert.equal(f.slack.created.length, 1, `after call ${k}`);
      assert.match(f.transport.posted[0]?.text ?? '', /Slack may have created an app for Support/);
      continue;
    }
    assert.deepEqual(await appOf(f), cleanApp, `after call ${k}`);
    assert.equal(f.slack.created.length, 1, `one create after call ${k}`);
    assert.equal(f.transport.posted.length, 1, `one Allow message after call ${k}`);
    assert.deepEqual(f.transport.disabled, [], `the group untouched after call ${k}`);
  }
});

// Defect caught: the Owner told after a second create that Slack "may have created" an app and to delete any they don't
// recognize, which can lead them to delete the app they are about to allow.
test('a record without secrets older than a minute deletes nothing, creates again, and tells the Owner which of the two apps to keep', async (t) => {
  const f = await fixture(t);
  f.crashRealmWriteOnce = true;
  await assert.rejects(() => f.service.start('agent_support', OWNER), Crash);
  assert.equal((await appOf(f))?.state, 'created');
  await f.service.advance('agent_support');
  assert.equal((await appOf(f))?.state, 'created', 'within the settle window another run may still be writing');
  f.clock.now = NOW + 60_000;
  await f.service.advance('agent_support');
  assert.deepEqual(f.slack.deleted, [], 'an app with no record is never deleted');
  assert.equal(f.slack.created.length, 2);
  const app = await appOf(f);
  assert.equal(app?.state, 'awaiting_consent');
  assert.equal(app?.state === 'awaiting_consent' && app.app.appId, 'A0APP2');
  assert.deepEqual(f.signingSecretsAtUpdate, ['signing-secret-2'], 'only the recreated app, with its secret stored, gets its URLs');
  const [mayRemain, allowDm] = f.transport.posted;
  assert.equal(mayRemain?.text, escapeMrkdwn(
    "Chickpea made a second Support app in Slack because it lost track of the first. Keep the one you allow from Chickpea's next message; after you allow it, Your Apps in Slack shows it as installed. Delete the other Support app there.",
  ));
  assert.equal(mayRemain?.channelId, `D_${OWNER}`);
  assert.deepEqual(buttonUrls(mayRemain!), ['https://api.slack.com/apps']);
  assert.match(allowDm?.text ?? '', /Support.+s Slack app is ready/);
  assert.equal(f.transport.posted.length, 2);
  const deps = { credentials: f.settings, keyring: f.service['secrets'].keyring, slack: f.slack };
  assert.equal(await readAppSecrets(deps, 'A0APP1'), undefined);
  assert.equal((await readAppSecrets(deps, 'A0APP2'))?.secrets.signingSecret, 'signing-secret-2');
});

test("an app whose record names another Agent gets no URL update and no icon: the Owner is asked to try again, the operator gets one line", async (t) => {
  const lines = recordRefusals(t);
  for (const [state, use] of [['created', 'update'], ['urls_set', 'icon']] as const) {
    const f = await fixture(t);
    const deps = { credentials: f.settings, keyring: f.service['secrets'].keyring, slack: f.slack };
    await writeAppSecrets(deps, 'A0APP1', 'agent_other', { clientSecret: 'client-secret-o', signingSecret: 'signing-secret-o', botToken: 'xoxb-other' }, null);
    await setApp(f, { state, at: NOW, startedBy: OWNER, app: { appId: 'A0APP1', clientId: '1.client' } });
    await f.service.advance('agent_support');

    assert.deepEqual(f.calls.log, ['openDirectConversation', 'postMessage'], `${state}: nothing reaches Slack but the Owner's message`);
    assert.deepEqual([f.slack.updates, f.slack.icons, f.slack.deleted], [[], [], []]);
    const app = await appOf(f);
    assert.deepEqual(app?.state === 'needs_attention' && [app.reason, app.resume, app.app?.appId], ['urls_refused', 'created', 'A0APP1']);
    assert.equal(f.transport.posted[0]?.text, "Slack didn't finish connecting Support's app to Chickpea. Wait a minute, then choose Try again.");
    assert.equal((await readAppSecrets(deps, 'A0APP1'))?.agentId, 'agent_other', "the other Agent's record is untouched");
    assert.deepEqual(lines.splice(0), [{
      event: 'chickpea.agent_app.record_refused', use, agentId: 'agent_support', appId: 'A0APP1', recordAgentId: 'agent_other',
    }]);
  }
});

test("an app whose record cannot be opened gets no URL update and no icon, and nothing is created or deleted", async (t) => {
  for (const state of ['created', 'urls_set'] as const) {
    const f = await fixture(t);
    const rekeyed = { credentials: f.settings, keyring: generateCredentialKeyring('k2'), slack: f.slack };
    await writeAppSecrets(rekeyed, 'A0APP1', 'agent_support', { clientSecret: 'client-secret-1', signingSecret: 'signing-secret-1' }, null);
    await setApp(f, { state, at: NOW - 60_000, startedBy: OWNER, app: { appId: 'A0APP1', clientId: '1.client' } });
    const warn = t.mock.method(console, 'warn', () => undefined);
    await f.service.advance('agent_support');
    warn.mock.restore();

    assert.deepEqual(f.calls.log, ['openDirectConversation', 'postMessage'], `${state}: nothing reaches Slack but the Owner's message`);
    assert.deepEqual([f.slack.created, f.slack.updates, f.slack.icons, f.slack.deleted], [[], [], [], []]);
    const app = await appOf(f);
    assert.deepEqual(app?.state === 'needs_attention' && [app.reason, app.resume, app.app?.appId], ['urls_refused', 'created', 'A0APP1']);
    assert.ok(await f.settings.getEncryptedCredentialRevision('agent-slack-app.a0app1'), 'the record stays');
  }
});

test('two concurrent starts make one app', async (t) => {
  const f = await fixture(t);
  const outcomes = await Promise.all([f.service.start('agent_support', OWNER), f.service.start('agent_support', 'UOWNER2')]);
  assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ['already_started', 'started']);
  assert.equal(f.slack.created.length, 1);
  assert.equal(f.transport.posted.length, 1);
  assert.equal((await appOf(f))?.state, 'awaiting_consent');
});

test('each refusal lands in attention with its message, and Try again resumes from the right step', async (t) => {
  const refused = await fixture(t);
  refused.slack.refuseCreate = 'invalid_manifest';
  await refused.service.start('agent_support', OWNER);
  let app = await appOf(refused);
  assert.equal(app?.state === 'needs_attention' && app.reason, 'create_refused');
  assert.equal(refused.transport.posted[0]?.text, "Slack didn't finish Support's app. Choose Try again. If it keeps happening, check that your workspace allows new apps.");
  assert.deepEqual(buttonUrls(refused.transport.posted[0]!), ['https://cloud.test/slack/agent-apps/add/agent_support'], 'Try again is the hand-off link');
  refused.slack.refuseCreate = undefined;
  await refused.service.retry('agent_support', 'UOWNER2');
  app = await appOf(refused);
  assert.equal(app?.state, 'awaiting_consent');
  assert.equal(app?.state === 'awaiting_consent' && app.startedBy, 'UOWNER2');
  assert.deepEqual(refused.transport.disabled, [], 'the group is never touched before Allow');
  assert.equal(refused.transport.posted[1]?.channelId, 'D_UOWNER2', 'the Owner who retried is asked to allow');

  const busy = await fixture(t);
  busy.slack.refuseCreate = 'ratelimited';
  await busy.service.start('agent_support', OWNER);
  app = await appOf(busy);
  assert.equal(app?.state === 'needs_attention' && app.reason, 'slack_busy');
  assert.equal(busy.transport.posted[0]?.text, 'Slack is limiting how fast apps are set up. Wait a minute, then choose Try again.');

  const ambiguous = await fixture(t);
  ambiguous.slack.ambiguousCreate = true;
  await ambiguous.service.start('agent_support', OWNER);
  app = await appOf(ambiguous);
  assert.equal(app?.state === 'needs_attention' && app.reason, 'ambiguous_create');
  assert.deepEqual(buttonUrls(ambiguous.transport.posted[0]!), ['https://api.slack.com/apps', 'https://cloud.test/slack/agent-apps/add/agent_support'],
    'Try again is the hand-off link, which picks the add up where it stopped');
  ambiguous.slack.ambiguousCreate = false;
  await ambiguous.service.advance('agent_support');
  assert.equal(ambiguous.slack.manifests.length, 1, 'ambiguity never retries by itself');

  const handle = await fixture(t);
  handle.transport.refuseDisable = true;
  await setApp(handle, RELEASING);
  await handle.service.advance('agent_support');
  app = await appOf(handle);
  assert.equal(app?.state === 'needs_attention' && app.reason, 'handle_release_failed');
  assert.equal(handle.transport.posted[0]?.text, escapeMrkdwn("Chickpea couldn't free the name @support in Slack, so it didn't create Support's app. In Chickpea Admin, choose Update in Slack, then choose Try again."));
  assert.deepEqual(handle.slack.manifests, [], 'no create without the handle');
  handle.transport.refuseDisable = false;
  await handle.service.retry('agent_support', OWNER);
  assert.equal((await appOf(handle))?.state, 'awaiting_consent');
});

test("a refused URL update tells the Owner the app isn't connected yet, with no advice about the workspace's app policy", async (t) => {
  const f = await fixture(t);
  f.slack.refuseUpdate = new SlackRefused('apps.manifest.update', 'invalid_manifest');
  await f.service.start('agent_support', OWNER);
  const app = await appOf(f);
  assert.equal(app?.state === 'needs_attention' && app.reason, 'urls_refused');
  assert.equal(f.transport.posted[0]?.text, "Slack didn't finish connecting Support's app to Chickpea. Wait a minute, then choose Try again.");
  assert.deepEqual(buttonUrls(f.transport.posted[0]!), ['https://cloud.test/slack/agent-apps/add/agent_support'], 'Try again is the hand-off link');
});

test("without the Owner's user-group permission nothing starts, and the Owner is sent to Admin's update with no Try again", async (t) => {
  const f = await fixture(t, { permissionMissing: true });
  assert.deepEqual(await f.service.start('agent_support', OWNER), { kind: 'permission_needed' });
  assert.deepEqual(f.calls.log, ['openDirectConversation', 'postMessage'], 'no handle release and no create');
  const presence = (await f.config.getAgent('agent_support')).slackPresence;
  assert.equal(presence?.kind, undefined, 'the Agent keeps its user group');
  assert.equal(presence?.userGroupId, 'S1');
  const [dm] = f.transport.posted;
  assert.equal(dm?.channelId, `D_${OWNER}`);
  assert.equal(dm?.text, PERMISSION_NEEDED);
  assert.deepEqual(buttons(dm!), [['Open Chickpea', 'https://core.test/admin']], 'a link to Admin, and no Try again');

  f.permission.missing = false;
  assert.equal((await f.service.start('agent_support', OWNER)).kind, 'started', 'after the update the Owner starts again');
  assert.equal((await appOf(f))?.state, 'awaiting_consent');

  const bare = await fixture(t, { userGroupId: undefined, permissionMissing: true });
  assert.equal((await bare.service.start('agent_support', OWNER)).kind, 'started', 'an Agent with no user group to free needs no permission');
});

test("an older record's release Slack refuses for want of the Owner's permission undoes the start and says so, rather than asking to free the name", async (t) => {
  const refusals = captureSlackRefusals(t);
  const f = await fixture(t);
  f.transport.refuseDisable = true;
  await setApp(f, RELEASING, { userGroupId: 'S1', desiredState: 'active', health: 'healthy' });
  await f.service.advance('agent_support');
  let app = await appOf(f);
  assert.equal(app?.state === 'needs_attention' && app.reason, 'handle_release_failed', 'with the permission held, a refusal is still the name');
  assert.match(f.transport.posted[0]?.text ?? '', /couldn(&#39;|')t free the name/);

  f.permission.missing = true;
  const retried = await f.service.retry('agent_support', 'UOWNER2');
  assert.ok(retried !== 'paused');
  assert.equal(retried.slackPresence?.kind, undefined, 'the start is undone');
  const presence = (await f.config.getAgent('agent_support')).slackPresence;
  assert.deepEqual(
    presence && { desiredState: presence.desiredState, health: presence.health, userGroupId: presence.userGroupId, handle: presence.normalizedHandle },
    { desiredState: 'active', health: 'healthy', userGroupId: 'S1', handle: 'support' },
    'back on its user group, which Slack never changed',
  );
  const permission = f.transport.posted[1];
  assert.equal(permission?.channelId, 'D_UOWNER2', 'the Owner who tried again is told');
  assert.equal(permission?.text, PERMISSION_NEEDED);
  assert.deepEqual(buttons(permission!), [['Open Chickpea', 'https://core.test/admin']]);
  assert.equal(f.transport.posted.length, 2, 'no message about the name');
  assert.deepEqual(f.slack.manifests, []);
  assert.deepEqual(refusals.map(({ step, code }) => [step, code]), [['release_handle', 'permission_denied'], ['release_handle', 'permission_denied']]);

  f.permission.missing = false;
  f.transport.refuseDisable = false;
  assert.equal((await f.service.start('agent_support', OWNER)).kind, 'started');
  app = await appOf(f);
  assert.equal(app?.state, 'awaiting_consent');
});

test("an older record's release Slack refuses as missing_scope or not_allowed, for want of the Owner's permission, undoes the start too", async (t) => {
  for (const code of ['missing_scope', 'not_allowed']) {
    const f = await fixture(t);
    f.transport.refuseDisable = code;
    await setApp(f, RELEASING);
    await f.service.advance('agent_support');
    f.permission.missing = true;
    const retried = await f.service.retry('agent_support', OWNER);
    assert.ok(retried !== 'paused');
    assert.equal(retried.slackPresence?.kind, undefined, `${code}: the start is undone`);
    assert.equal(f.transport.posted[1]?.text, PERMISSION_NEEDED, `${code}: the Owner is sent to Admin's update`);
  }
});

test("an undone start gives back the user group's state from before the start, and a start recorded without it comes back pending", async (t) => {
  const presenceOf = async (f: Fixture) => {
    const presence = (await f.config.getAgent('agent_support')).slackPresence;
    return presence && { kind: presence.kind, desiredState: presence.desiredState, health: presence.health, userGroupId: presence.userGroupId };
  };
  const switchedOff = await fixture(t);
  switchedOff.transport.refuseDisable = true;
  await setApp(switchedOff, RELEASING, { userGroupId: 'S1', desiredState: 'disabled', health: 'needs_attention' });
  await switchedOff.service.advance('agent_support');
  switchedOff.permission.missing = true;
  await switchedOff.service.retry('agent_support', OWNER);
  assert.deepEqual(await presenceOf(switchedOff), { kind: undefined, desiredState: 'disabled', health: 'needs_attention', userGroupId: 'S1' },
    'an Agent switched off before the start stays off');

  const older = await fixture(t, { permissionMissing: true });
  const agent = await older.config.getAgent('agent_support');
  await older.config.updateAgent(agent.id, {
    slackPresence: {
      kind: 'agent_app', requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'needs_attention',
      avatar: agent.slackPresence!.avatar, released: { userGroupId: 'S1' },
      app: { state: 'needs_attention', at: NOW, startedBy: OWNER, reason: 'handle_release_failed', resume: 'releasing_handle' },
    },
  }, agent.revision, 'system');
  older.transport.refuseDisable = true;
  await older.service.retry('agent_support', OWNER);
  assert.deepEqual(await presenceOf(older), { kind: undefined, desiredState: 'active', health: 'pending', userGroupId: 'S1' },
    'how the group stood before is unknown, so it is not shown as healthy');
});

test('a spent configuration token stops the sequence and sends the Owner to the token page', async (t) => {
  const f = await fixture(t);
  f.clock.now = NOW + 13 * 3_600_000;
  f.slack.rotate = async () => { throw new SlackRefused('tooling.tokens.rotate', 'invalid_refresh_token'); };
  await f.service.start('agent_support', OWNER);
  const app = await appOf(f);
  assert.equal(app?.state === 'needs_attention' && app.reason, 'config_token_needed');
  assert.equal(f.transport.posted[0]?.text, 'Chickpea needs a new Slack refresh token to finish Support\'s app. Paste one, then choose Continue.');
  assert.deepEqual(buttonUrls(f.transport.posted[0]!), [
    'https://core.test/admin/destinations/slack/connection/token', 'https://cloud.test/slack/agent-apps/add/agent_support',
  ], 'Continue is the hand-off link, which goes on once the token is pasted');
  assert.deepEqual(f.slack.manifests, []);
});

// Defects caught: a configuration token Slack says is revoked read as Slack not answering, so Start waited and then
// said Slack may have made an app, and Cancel answered that Slack was unavailable on every press.
test('a configuration token Slack says is revoked asks for a token at Start, and Cancel ends with the app left for the Owner', async (t) => {
  const revoked = async (): Promise<never> => { throw new SlackRefused('tooling.tokens.rotate', 'token_revoked'); };
  const start = await fixture(t);
  start.clock.now = NOW + 13 * 3_600_000;
  start.slack.rotate = revoked;
  await start.service.start('agent_support', OWNER);
  const app = await appOf(start);
  assert.equal(app?.state === 'needs_attention' && app.reason, 'config_token_needed');
  assert.deepEqual(start.slack.manifests, []);
  assert.equal(await start.service.hasConfigurationToken(), true, 'the pair is kept');

  const cancel = await fixture(t);
  await cancel.service.start('agent_support', OWNER);
  assert.equal((await appOf(cancel))?.state, 'awaiting_consent');
  cancel.clock.now = NOW + 13 * 3_600_000;
  cancel.slack.rotate = revoked;
  const cancelled = await cancel.service.cancel('agent_support', OWNER);
  assert.equal(cancelled.kind === 'cancelled' && cancelled.app, 'left_for_owner');
  assert.equal(await appOf(cancel), undefined);
  assert.match(cancel.transport.posted.at(-1)?.text ?? '', /^Chickpea couldn't delete the Slack app it made for Support/);
});

// Defect caught: a Cancel telling the Owner to delete in Your Apps an app someone already deleted in Slack.
test('a Cancel whose app was already deleted in Slack tells the Owner Chickpea could not find it', async (t) => {
  const f = await fixture(t);
  await f.service.start('agent_support', OWNER);
  assert.equal((await appOf(f))?.state, 'awaiting_consent');
  f.slack.deletedInSlack = true;
  captureSlackRefusals(t);
  const cancelled = await f.service.cancel('agent_support', OWNER);
  assert.deepEqual(cancelled.kind === 'cancelled' && cancelled.app, 'not_found', 'Admin says the same as the message');
  assert.equal(await appOf(f), undefined);
  assert.equal(f.transport.posted.at(-1)?.text, escapeMrkdwn(
    "Chickpea couldn't find the Slack app it made for Support to delete it. If Support still appears in Your Apps in Slack, you can delete it there. Support keeps answering as it did before.",
  ));
});

test('a refused create logs its step, Agent, code and pointers for the operator; the Owner sees only Try again', async (t) => {
  const refusals = captureSlackRefusals(t);
  const f = await fixture(t);
  const problem: SlackManifestProblem = { message: 'Must be a valid bot display name', pointer: '/features/bot_user/display_name' };
  f.slack.refuseCreate = new SlackRefused('apps.manifest.create', 'invalid_manifest', [problem]);
  await f.service.start('agent_support', OWNER);
  assert.deepEqual(refusals, [{
    event: 'chickpea.agent_app.slack_refused', step: 'create', agentId: 'agent_support', appId: null, code: 'invalid_manifest', errors: [problem],
  }]);
  assert.deepEqual(f.transport.posted.map((message) => message.text), [
    "Slack didn't finish Support's app. Choose Try again. If it keeps happening, check that your workspace allows new apps.",
  ]);
  assert.doesNotMatch(JSON.stringify(f.transport.posted), /invalid_manifest|display_name/, 'the Owner never sees the refusal');
  assert.doesNotMatch(JSON.stringify(refusals), /xox|secret/i, 'no token or secret in the log');
});

test("a refusal whose message quotes the Agent's own name, description or handle logs the pointer without the message", async (t) => {
  const refusals = captureSlackRefusals(t);
  const answering = (errors: unknown[]) => createAgentAppSlackApi({
    fetch: async () => Response.json({ ok: false, error: 'invalid_manifest', errors }),
  });
  const create = await fixture(t);
  const createApi = answering([
    { message: 'An app named "Support" already exists', pointer: '/display_information/name' },
    { message: 'SUPPORT HELPS CUSTOMERS. is not allowed', pointer: '/display_information/description' },
    { message: 'Must be a valid bot display name', pointer: '/features/bot_user/display_name' },
    // Cut to 200 characters, this would keep only "Supp".
    { message: `${'x'.repeat(195)} Support helps customers.`, pointer: '/features/agent_view/agent_description' },
  ]);
  create.slack.create = (token, manifest) => createApi.create(token, manifest);
  await create.service.start('agent_support', OWNER);
  const update = await fixture(t);
  const updateApi = answering([{ message: 'Bot user @support needs interactivity', pointer: '/settings/interactivity' }]);
  update.slack.update = (token, appId, manifest) => updateApi.update(token, appId, manifest);
  await update.service.start('agent_support', OWNER);

  assert.deepEqual(refusals.map(({ step, errors }) => ({ step, errors })), [
    { step: 'create', errors: [
      { pointer: '/display_information/name' },
      { pointer: '/display_information/description' },
      { message: 'Must be a valid bot display name', pointer: '/features/bot_user/display_name' },
      { pointer: '/features/agent_view/agent_description' },
    ] },
    { step: 'update', errors: [{ pointer: '/settings/interactivity' }] },
  ]);
});

test('refusals at the other steps log too, each with the app it concerns', async (t) => {
  const refusals = captureSlackRefusals(t);
  const update = await fixture(t);
  update.slack.refuseUpdate = new SlackRefused('apps.manifest.update', 'invalid_manifest', [{ message: 'Invalid URL', pointer: '/settings/event_subscriptions/request_url' }]);
  await update.service.start('agent_support', OWNER);
  const icon = await fixture(t);
  icon.slack.refuseIcon = new SlackRefused('apps.icon.set', 'invalid_dimensions');
  await icon.service.start('agent_support', OWNER);
  const handle = await fixture(t);
  handle.transport.refuseDisable = true;
  await setApp(handle, RELEASING);
  await handle.service.advance('agent_support');
  const spent = await fixture(t);
  spent.clock.now = NOW + 13 * 3_600_000;
  spent.slack.rotate = async () => { throw new SlackRefused('tooling.tokens.rotate', 'invalid_refresh_token'); };
  await spent.service.start('agent_support', OWNER);
  assert.equal(await spent.service.pasteConfigurationToken('xoxe-1-pasted-again-0000', OWNER), 'rejected');

  assert.deepEqual(refusals.map(({ step, agentId, appId, code, errors }) => ({ step, agentId, appId, code, errors })), [
    { step: 'update', agentId: 'agent_support', appId: 'A0APP1', code: 'invalid_manifest', errors: [{ message: 'Invalid URL', pointer: '/settings/event_subscriptions/request_url' }] },
    { step: 'icon', agentId: 'agent_support', appId: 'A0APP1', code: 'invalid_dimensions', errors: [] },
    { step: 'release_handle', agentId: 'agent_support', appId: null, code: 'permission_denied', errors: [] },
    { step: 'rotate', agentId: null, appId: null, code: 'invalid_refresh_token', errors: [] },
    { step: 'rotate', agentId: null, appId: null, code: 'invalid_refresh_token', errors: [] },
  ]);
  const app = await appOf(icon);
  assert.equal(app?.state === 'awaiting_consent' && app.icon, 'not_set', 'a refused icon does not stop the app');
});


test('starting an app uses the pressing Owner as editor before the system reconciles it', async t => {
  for (const creatorMembershipId of [OWNER, 'other_creator', undefined]) {
    const f = await fixture(t, { noMembership: !creatorMembershipId });
    await f.config.updateAgent('agent_support', { creatorMembershipId: creatorMembershipId ?? OWNER }, undefined, 'system');
    await (await import('./fixtures/engine-binding.ts')).enroll(f.config, 'agent_support');
    assert.equal((await f.service.start('agent_support', OWNER)).kind, 'started');
    assert.equal((await f.config.getAgentFunding('agent_support')).kind, creatorMembershipId === OWNER ? 'engine' : 'unavailable');
  }
});
