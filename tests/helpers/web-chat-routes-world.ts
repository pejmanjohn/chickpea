import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type test from 'node:test';

import { Hono } from 'hono';

import { createAdminRoutes } from '../../src/admin/routes.ts';
import type { WebChatPress, WebChatSubmit, WebChatViewClosed } from '../../src/admin/web-chat-routes.ts';
import { AuthDeniedError, AuthService } from '../../src/auth/service.ts';
import type { AdminAuthenticationService, AuthPrincipal } from '../../src/auth/types.ts';
import type { AgentSnapshotStore } from '../../src/config/snapshot-store.ts';
import { SqliteSettingsStore } from '../../src/config/settings-store.ts';
import { SqliteConfigStore } from '../../src/config/store.ts';
import { SqliteIdentityStore } from '../../src/identity/store.ts';
import type { AuthControl, IdentityStore, RecordIdentityAuthAuditInput } from '../../src/identity/types.ts';
import { SqliteManagementStore } from '../../src/management/store.ts';
import { agentRoutineDeletion } from '../../src/routines/store.ts';
import { SqliteSlackStateStore } from '../../src/slack/claim-store.ts';
import type { SlackChannel, SlackMember, SlackTransport } from '../../src/slack/transport/types.ts';
import type { SlackUiAction, SlackUiViewSubmission } from '../../src/slack/ui/interaction-payload.ts';
import { promisify } from '../../src/state/async-facade.ts';
import { openStateDb } from '../../src/state/node-state-db.ts';
import { WebChatStoreLogic } from '../../src/web-chat/store.ts';
import type { WebChatSendInput } from '../../src/web-chat/send.ts';
import type { WebChatResponse, WebChatStore } from '../../src/web-chat/types.ts';
import { slackMember } from './slack-members.ts';
import { createSlackOwner } from './slack-owner.ts';

/** Each world's own workspace, so what one test's routes kept of Slack's answers is not another's. */
export let TEAM = '';
let worlds = 0;
const ORIGIN = 'http://localhost';
export const BOT = 'U_AGENTBOT1';
/** Created by the Owner, in no Channel: only the Owner may DM it. Everyone may edit it. */
export const AGENT = 'agent_sprout';
/** In a public Channel, so every full member may DM it. Only its creator and the Admins may edit it. */
export const PUBLIC_AGENT = 'agent_public';
const ROUTES = ['', '/messages', '/press', '/stop', '/new'] as const;

export type Json = Record<string, any>;

export interface World {
  request(as: string, route: string, init?: { method?: 'POST' | 'HEAD'; key?: string; body?: Json; query?: string; agent?: string }): Promise<{ status: number; body: Json }>;
  logic: WebChatStoreLogic;
  /** The state database the chat store keeps its rows in. */
  db: ReturnType<typeof openStateDb>;
  /** How far ahead of the clock the chat store runs. */
  clock: { ahead: number };
  /** Fails, once: the chat store's next request for which `panel` answers true, and the next stop after the state store took it. */
  failing: { panel?: (request: Json) => boolean; stop?: true };
  /** Runs before each request the routes make of the chat store, which waits for it and answers what it returns, if anything. */
  executing: { before?: (request: Json) => void | WebChatResponse | Promise<void | WebChatResponse> };
  config: SqliteConfigStore;
  audits: RecordIdentityAuthAuditInput[];
  /** The Owner's live conversation with the Agent, as the store names it. */
  channel(): string;
  ownerSlackUserId: string;
  level: { value: number };
  pressed: SlackUiAction[];
  admitted: string[];
  /** Whether a read finds a turn running: this world's sends queue none. */
  running: { value: boolean };
  /** Every stop asked of the state store. */
  stops: Json[];
  guests: Set<string>;
  /** Every Slack user whose record the routes asked Slack for. */
  lookups: string[];
  /** What the click handler makes of the next press, and a promise it waits for first. */
  click: { outcome: Awaited<ReturnType<WebChatPress>>; wait?: Promise<void> };
  /**
   * What the view submission handler makes of the next modal submit, what it does first, and every
   * submission and closure it heard.
   */
  modal: {
    answer: Awaited<ReturnType<WebChatSubmit>>;
    handle?: (submission: SlackUiViewSubmission) => void | Promise<void>;
    submitted: SlackUiViewSubmission[];
    closed: WebChatViewClosed[];
  };
  /** The private Channels the Owner is in, as Slack lists them now. */
  mine: Set<string>;
  /** What the routes asked of Slack and the stores besides: Channel lookups, group listings, membership listings. */
  asked: { channels: string[]; groups: number; memberships: number };
  identities: SqliteIdentityStore;
  /** A request to any Admin path. */
  admin(as: string, method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, origin?: string): Promise<{ status: number; body: Json }>;
}

export async function world(t: test.TestContext, options: { guests?: string[]; realAuth?: true; secret?: null } = {}): Promise<World> {
  TEAM = `T_WEBCHAT${worlds += 1}`;
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-web-chat-routes-'));
  const path = join(directory, 'state.db');
  const keyring = process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH;
  process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = join(directory, 'keyring.json');
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const identities = new SqliteIdentityStore(path);
  const state = new SqliteSlackStateStore(path, Date.now, { webConversationLevel: 1 });
  const settings = new SqliteSettingsStore(':memory:');
  const management = new SqliteManagementStore(':memory:');
  const db = openStateDb(path);
  const clock = { ahead: 0 };
  const failing: World['failing'] = {};
  const executing: World['executing'] = {};
  const logic = new WebChatStoreLogic(db, () => Date.now() + clock.ahead, 1);
  const webChat: WebChatStore = promisify(logic, { close: () => undefined });
  t.after(() => {
    for (const store of [config, identities, state, settings, management, db]) store.close();
    rmSync(directory, { recursive: true, force: true });
    if (keyring === undefined) delete process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH;
    else process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = keyring;
  });

  const owner = await createSlackOwner(identities, { teamId: TEAM, userId: 'U_OWNER0001', suffix: 'web-chat-routes' });
  const provisioned = await identities.provisionSlackMember({ slackTeamId: TEAM, slackUserId: 'U_MEMBER001' });
  assert.ok('resolution' in provisioned && provisioned.resolution);
  const member = provisioned.resolution;
  const agent = {
    name: 'Sprout', instructions: 'Help.', enabled: true, creatorMembershipId: owner.membership.id, lifecycle: 'active' as const,
    configurationGeneration: 1, model: 'openai/gpt-5.6-sol', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  };
  await config.createAgent({ ...agent, id: AGENT, editPolicy: 'all_workspace_members' });
  await config.createAgent({ ...agent, id: PUBLIC_AGENT, name: 'Public', editPolicy: 'creator_and_admins' });
  await config.putAgentChannelGrant({
    workspaceId: TEAM, channelId: 'C_PUBLIC001', agentId: PUBLIC_AGENT, status: 'active', createdByMembershipId: owner.membership.id,
  }, undefined, 'system');

  const principal = (resolution: typeof owner, extra: Partial<AuthPrincipal> = {}): AuthPrincipal => ({
    userId: resolution.user.id, membershipId: resolution.membership.id, organizationId: resolution.membership.organizationId,
    role: resolution.membership.role, authenticatorKind: 'better_auth', credentialId: 'session', correlationId: 'request', machine: false,
    ...extra,
  });
  const principals: Record<string, AuthPrincipal> = {
    owner: principal(owner),
    member: principal(member),
    token: principal(owner, { authenticatorKind: 'personal_token', machine: true }),
    other: principal(owner, { authenticatorKind: 'recovery' }),
  };
  const control = {
    installationId: 'installation_test', authMode: 'slack_active', healthGate: 'normal', canonicalAdminOrigin: ORIGIN,
    betterAuthOrganizationId: 'better_auth_org_test', revision: 1, createdAt: 1, updatedAt: 1,
  } as AuthControl;
  const audits: RecordIdentityAuthAuditInput[] = [];
  const identity = new Proxy(identities as unknown as IdentityStore, {
    get(target, property, receiver) {
      if (property === 'getAuthControl') return async () => control;
      if (property === 'getOrganization') return async () => ({ ...await target.getOrganization(), canonicalAdminOrigin: ORIGIN });
      if (property === 'recordAuthAudit') return async (input: RecordIdentityAuthAuditInput) => void audits.push(input);
      if (property === 'listMemberships') {
        return async () => {
          asked.memberships += 1;
          return target.listMemberships();
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const named = (request: Request) => principals[request.headers.get('x-as') ?? ''];
  const authService: AdminAuthenticationService = options.realAuth
    ? new AuthService({
        identity,
        sessionAuthenticator: {
          kind: 'better_auth',
          authenticate: async (request) => named(request) && { principal: named(request)! },
        },
      })
    : {
        async authenticateRequest(request) {
          const principal = named(request);
          if (!principal) throw new AuthDeniedError();
          return principal;
        },
      };

  const guests = new Set<string>(options.guests);
  const lookups: string[] = [];
  const mine = new Set<string>();
  const asked: World['asked'] = { channels: [], groups: 0, memberships: 0 };
  const click: World['click'] = { outcome: 'admitted' };
  const modal: World['modal'] = { answer: {}, submitted: [], closed: [] };
  const channels: Record<string, SlackChannel> = {
    C_PUBLIC001: { id: 'C_PUBLIC001', name: 'general', private: false, member: true, archived: false },
    C_SECRET001: { id: 'C_SECRET001', name: 'layoffs', private: true, member: true, archived: false },
  };
  const transport = {
    mode: 'direct',
    lookupMember: async (id: string): Promise<SlackMember> => {
      lookups.push(id);
      return slackMember(id, TEAM, { displayName: id === 'U_TEAMMATE1' ? 'Robin Vale' : 'Sam Rivera', ...(guests.has(id) ? { restricted: true } : {}) });
    },
    lookupChannel: async (id: string) => {
      asked.channels.push(id);
      if (!channels[id]) throw new Error('channel_not_found');
      return channels[id];
    },
    listChannels: async () => ({ channels: Object.values(channels), truncated: false }),
    listMemberChannels: async () => new Set(['C_PUBLIC001', ...mine]),
    channelHasMember: async (id: string) => id === 'C_PUBLIC001' || mine.has(id),
    listUserGroups: async () => {
      asked.groups += 1;
      return [
        { id: 'S_SUPPORT01', name: 'Support', handle: 'support', disabled: false },
        { id: 'S_SALES0001', name: 'Sales', handle: 'sales', disabled: false },
      ];
    },
  } as unknown as SlackTransport;

  const level = { value: 1 };
  const pressed: SlackUiAction[] = [];
  const admitted: string[] = [];
  const running = { value: false };
  const stops: Json[] = [];
  const admit: WebChatSendInput['admit'] = async (message) => {
    const appended = logic.appendPersonMessage({ workspaceId: message.workspaceId, channelId: message.channelId, ...message.send });
    // As the Slack channel's admission: a repeat of a send is a duplicate of the turn the first one queued.
    if (!appended.ok) return { send: message.send, refusal: 'conversation_replaced' };
    if (appended.duplicate && appended.message?.text !== message.send.text) return { send: message.send, refusal: 'duplicate_message' };
    if (!appended.duplicate) admitted.push(message.send.text);
    return { send: message.send, stored: true, admitted: appended.conversation };
  };
  const slackState = new Proxy(state, {
    get(target, property) {
      if (property === 'retireWebChat') {
        return async (request: Parameters<NonNullable<typeof target.retireWebChat>>[0]) => {
          if (request.op === 'stop') stops.push(request);
          const retired = await target.retireWebChat!(request);
          if (request.op === 'stop' && failing.stop) {
            delete failing.stop;
            throw new Error('The state store did not answer.');
          }
          return retired;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const app = new Hono();
  app.route('/', createAdminRoutes({
    store: config, settings, management, identity, authService, slackState,
    snapshots: { listLiveRootsByAgent: async () => [] } as unknown as AgentSnapshotStore,
    slackTransport: transport,
    knownProviders: new Set(['openai']),
    webChat: {
      webChat: {
        execute: async (request) => {
          return await executing.before?.(request) ?? webChat.execute(request);
        },
        panel: async (request) => {
          if (failing.panel?.(request)) {
            delete failing.panel;
            throw new Error('The chat store could not be reached.');
          }
          const answer = await webChat.panel!(request);
          return answer.ok && answer.op === 'read' ? { ...answer, running: running.value } : answer;
        },
      },
      level: async () => level.value,
      admit,
      secret: options.secret === null ? undefined : 'the-installation-secret',
      press: async (action) => {
        pressed.push(action);
        await click.wait;
        return click.outcome;
      },
      submit: async (submission) => {
        modal.submitted.push(submission);
        await modal.handle?.(submission);
        return modal.answer;
      },
      closed: async (view) => void modal.closed.push(view),
    },
  }));

  const ownerPerson = { workspaceId: TEAM, agentId: AGENT, membershipId: owner.membership.id, slackUserId: 'U_OWNER0001' };
  return {
    logic, db, clock, failing, executing, config, audits, level, pressed, admitted, running, stops, guests, lookups, click, modal, mine, asked, identities,
    ownerSlackUserId: 'U_OWNER0001',
    channel: () => logic.open(ownerPerson).channelId,
    async admin(as, method, path, origin = ORIGIN) {
      const body = method !== 'GET' && method !== 'HEAD';
      const response = await app.request(`${ORIGIN}${path}`, {
        method,
        headers: { 'x-as': as, origin, 'sec-fetch-site': 'same-origin', ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: '{}' } : {}),
      });
      return { status: response.status, body: await response.json().catch(() => ({})) as Json };
    },
    async request(as, route, init = {}) {
      const url = `${ORIGIN}/admin/api/agents/${init.agent ?? AGENT}/chat${route}${init.query ? `?${init.query}` : ''}`;
      const response = await app.request(url, {
        method: init.method ?? 'GET',
        headers: {
          'x-as': as, origin: ORIGIN, 'sec-fetch-site': 'same-origin',
          ...(init.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          ...(init.key ? { 'idempotency-key': init.key } : {}),
        },
        ...(init.method === 'POST' ? { body: JSON.stringify(init.body ?? {}) } : {}),
      });
      return { status: response.status, body: await response.json().catch(() => ({})) as Json };
    },
  };
}

/** One request to each route, as a panel that holds `conversation` would make it. */
export async function everyRoute(w: World, as: string, conversation: string, agent = AGENT) {
  const answers: Array<{ route: string; status: number; body: Json }> = [];
  for (const route of ROUTES) {
    const answer = route === ''
      ? await w.request(as, route, { agent })
      : await w.request(as, route, { method: 'POST', key: `key-${route.slice(1)}`, body: { conversation, text: 'Hello' }, agent });
    answers.push({ route, ...answer });
  }
  return answers;
}

export const available = async (w: World, as: string, agent = AGENT) => (await w.request(as, '/availability', { agent }));

export function post(w: World, text: string, blocks?: unknown[]): string {
  const stored = w.logic.execute({
    op: 'post', workspaceId: TEAM, channelId: w.channel(), botUserId: BOT, text, senderName: 'Sprout', ...(blocks ? { blocks } : {}),
  });
  assert.ok(stored.ok && stored.message);
  return stored.message.ts;
}

export const CARD = [
  { type: 'section', block_id: 'chickpea.ui.v1.s.abc', text: { type: 'mrkdwn', text: 'Ask <@U_TEAMMATE1> or <@U_STRANGER1> in <#C_PUBLIC001> not <#C_SECRET001>, cc <!subteam^S_SUPPORT01>' } },
  {
    type: 'actions', block_id: 'chickpea.ui.v1.a.surface0001',
    elements: [
      { type: 'button', action_id: 'chickpea.ui.v1.choice.0', value: 'surface0001:0', text: { type: 'plain_text', text: 'Yes' } },
      {
        type: 'static_select', action_id: 'chickpea.ui.v1.pick',
        options: [{ value: 'surface0001:0', text: { type: 'plain_text', text: 'One' } }, { value: 'surface0001:1', text: { type: 'plain_text', text: 'Two' } }],
      },
      { type: 'conversations_select', action_id: 'chickpea.ui.v1.channel' },
    ],
  },
  { type: 'input', block_id: 'chickpea.ui.v1.f.surface0001', label: { type: 'plain_text', text: 'Why' }, element: { type: 'plain_text_input', action_id: 'chickpea.ui.v1.why' } },
];
