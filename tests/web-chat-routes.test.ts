import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Hono } from 'hono';

import { createAdminRoutes } from '../src/admin/routes.ts';
import { AuthDeniedError } from '../src/auth/service.ts';
import type { AdminAuthenticationService, AuthPrincipal } from '../src/auth/types.ts';
import type { AgentSnapshotStore } from '../src/config/snapshot-store.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import type { AuthControl, IdentityStore, RecordIdentityAuthAuditInput } from '../src/identity/types.ts';
import { SqliteManagementStore } from '../src/management/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { SqliteSlackStateStore } from '../src/slack/claim-store.ts';
import type { SlackChannel, SlackMember, SlackTransport } from '../src/slack/transport/types.ts';
import type { SlackUiAction } from '../src/slack/ui/interaction-payload.ts';
import { promisify } from '../src/state/async-facade.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { WebChatStoreLogic } from '../src/web-chat/store.ts';
import type { WebChatSendInput } from '../src/web-chat/send.ts';
import type { WebChatStore } from '../src/web-chat/types.ts';
import { slackMember } from './helpers/slack-members.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

/** Each world's own workspace, so what one test's routes kept of Slack's answers is not another's. */
let TEAM = '';
let worlds = 0;
const ORIGIN = 'http://localhost';
const BOT = 'U_AGENTBOT1';
/** Created by the Owner, in no Channel: only the Owner may DM it. Everyone may edit it. */
const AGENT = 'agent_sprout';
/** In a public Channel, so every full member may DM it. Only its creator and the Admins may edit it. */
const PUBLIC_AGENT = 'agent_public';
const ROUTES = ['', '/messages', '/press', '/stop', '/new'] as const;

type Json = Record<string, any>;

interface World {
  request(as: string, route: string, init?: { method?: 'POST'; key?: string; body?: Json; query?: string; agent?: string }): Promise<{ status: number; body: Json }>;
  logic: WebChatStoreLogic;
  config: SqliteConfigStore;
  audits: RecordIdentityAuthAuditInput[];
  /** The Owner's live conversation with the Agent, as the store names it. */
  channel(): string;
  ownerSlackUserId: string;
  level: { value: number };
  pressed: SlackUiAction[];
  admitted: string[];
  running: { value: boolean };
  /** Every stop asked of the turn store. */
  stops: Json[];
  guests: Set<string>;
  /** Every Slack user whose record the routes asked Slack for. */
  lookups: string[];
}

async function world(t: test.TestContext, options: { guests?: string[] } = {}): Promise<World> {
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
  const logic = new WebChatStoreLogic(db, Date.now, 1);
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
  });

  const principal = (resolution: typeof owner, extra: Partial<AuthPrincipal> = {}): AuthPrincipal => ({
    userId: resolution.user.id, membershipId: resolution.membership.id, organizationId: resolution.membership.organizationId,
    role: resolution.membership.role, authenticatorKind: 'better_auth', credentialId: 'session', correlationId: 'request', machine: false,
    ...extra,
  });
  const principals: Record<string, AuthPrincipal> = {
    owner: principal(owner),
    member: principal(member),
    token: principal(owner, { authenticatorKind: 'personal_token', machine: true }),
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
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const authService: AdminAuthenticationService = {
    async authenticateRequest(request) {
      const named = principals[request.headers.get('authorization')?.replace('Bearer ', '') ?? ''];
      if (!named) throw new AuthDeniedError();
      return named;
    },
  };

  const guests = new Set<string>(options.guests);
  const lookups: string[] = [];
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
      if (!channels[id]) throw new Error('channel_not_found');
      return channels[id];
    },
    listChannels: async () => ({ channels: Object.values(channels), truncated: false }),
    listMemberChannels: async () => new Set(['C_PUBLIC001']),
    channelHasMember: async (id: string) => id === 'C_PUBLIC001',
    lookupUserGroup: async (id: string) => id === 'S_SUPPORT01' ? { id, name: 'Support', handle: 'support', disabled: false } : undefined,
  } as unknown as SlackTransport;

  const level = { value: 1 };
  const pressed: SlackUiAction[] = [];
  const admitted: string[] = [];
  const running = { value: false };
  const stops: Json[] = [];
  const admit: WebChatSendInput['admit'] = async (message) => {
    admitted.push(message.send.text);
    logic.appendPersonMessage({ workspaceId: message.workspaceId, channelId: message.channelId, ...message.send });
    return { send: message.send, stored: true };
  };
  const slackState = new Proxy(state, {
    get(target, property) {
      if (property === 'runningDirectThreads') return async () => running.value ? ['thread'] : [];
      if (property === 'steerTurn') {
        return async (request: Json) => {
          stops.push(request);
          return target.steerTurn!(request as Parameters<NonNullable<typeof target.steerTurn>>[0]);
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
      webChat,
      level: async () => level.value,
      admit,
      press: async (action) => {
        pressed.push(action);
        return 'handled';
      },
    },
  }));

  const ownerPerson = { workspaceId: TEAM, agentId: AGENT, membershipId: owner.membership.id, slackUserId: 'U_OWNER0001' };
  return {
    logic, config, audits, level, pressed, admitted, running, stops, guests, lookups,
    ownerSlackUserId: 'U_OWNER0001',
    channel: () => logic.open(ownerPerson).channelId,
    async request(as, route, init = {}) {
      const url = `${ORIGIN}/admin/api/agents/${init.agent ?? AGENT}/chat${route}${init.query ? `?${init.query}` : ''}`;
      const response = await app.request(url, {
        method: init.method ?? 'GET',
        headers: {
          authorization: `Bearer ${as}`, origin: ORIGIN, 'sec-fetch-site': 'same-origin',
          ...(init.method ? { 'content-type': 'application/json' } : {}),
          ...(init.key ? { 'idempotency-key': init.key } : {}),
        },
        ...(init.method ? { body: JSON.stringify(init.body ?? {}) } : {}),
      });
      return { status: response.status, body: await response.json() as Json };
    },
  };
}

/** One request to each route, as a panel that holds `conversation` would make it. */
async function everyRoute(w: World, as: string, conversation: string, agent = AGENT) {
  const answers: Array<{ route: string; status: number; body: Json }> = [];
  for (const route of ROUTES) {
    const answer = route === ''
      ? await w.request(as, route, { agent })
      : await w.request(as, route, { method: 'POST', key: `key-${route.slice(1)}`, body: { conversation, text: 'Hello' }, agent });
    answers.push({ route, ...answer });
  }
  return answers;
}

const available = async (w: World, as: string, agent = AGENT) => (await w.request(as, '/availability', { agent }));

function post(w: World, text: string, blocks?: unknown[]): string {
  const stored = w.logic.execute({
    op: 'post', workspaceId: TEAM, channelId: w.channel(), botUserId: BOT, text, senderName: 'Sprout', ...(blocks ? { blocks } : {}),
  });
  assert.ok(stored.ok && stored.message);
  return stored.message.ts;
}

test('the Chat button shows for a person who may edit the Agent and may DM it, on an installation that runs web turns', async (t) => {
  const w = await world(t);
  assert.deepEqual(await available(w, 'owner'), { status: 200, body: { available: true } });
  assert.deepEqual(await available(w, 'owner', PUBLIC_AGENT), { status: 200, body: { available: true } });

  assert.deepEqual(await available(w, 'member'), { status: 200, body: { available: false } }, 'may edit, may not DM');
  assert.deepEqual(await available(w, 'member', PUBLIC_AGENT), { status: 200, body: { available: false } }, 'may DM, may not edit');
  assert.deepEqual(await available(w, 'token'), { status: 200, body: { available: false } }, 'a personal token');
  w.level.value = 0;
  assert.deepEqual(await available(w, 'owner'), { status: 200, body: { available: false } }, 'a store below the level');
});

test('every chat route refuses a personal token, a person who may not DM the Agent, one who may not edit it, and a guest', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  const refusedAll = async (as: string, agent: string, why: string) => {
    for (const answer of await everyRoute(w, as, conversation, agent)) {
      assert.deepEqual([answer.status, answer.body], [403, { error: 'chat_unavailable' }], `${why}: ${answer.route || '/'}`);
    }
  };
  await refusedAll('token', AGENT, 'a personal token');
  await refusedAll('member', AGENT, 'may edit, may not DM');
  await refusedAll('member', PUBLIC_AGENT, 'may DM, may not edit');

  const guest = await world(t, { guests: ['U_OWNER0001'] });
  assert.deepEqual(await available(guest, 'owner'), { status: 200, body: { available: false } }, 'a guest sees no Chat button');
  for (const answer of await everyRoute(guest, 'owner', conversation)) {
    assert.deepEqual([answer.status, answer.body], [403, { error: 'chat_unavailable' }], `a guest: ${answer.route || '/'}`);
  }

  assert.deepEqual([...w.admitted, ...guest.admitted], []);
  assert.deepEqual([...w.pressed, ...guest.pressed], []);
  assert.equal((await w.request('nobody', '')).status, 401);
});

test('a read reuses what Slack said of the viewer moments ago; a send asks Slack again', async (t) => {
  const w = await world(t);
  const { body: { conversation, revision } } = await w.request('owner', '');
  for (let poll = 0; poll < 3; poll += 1) await w.request('owner', '', { query: `conversation=${conversation}&since=${revision}` });
  await available(w, 'owner');
  assert.deepEqual(w.lookups, [w.ownerSlackUserId], 'the poll does not ask Slack once a second');

  w.guests.add(w.ownerSlackUserId);
  assert.equal((await w.request('owner', '', { query: `since=${revision}` })).status, 200);
  assert.deepEqual(
    await w.request('owner', '/messages', { method: 'POST', key: 'message-1', body: { conversation, text: 'Hello' } }),
    { status: 403, body: { error: 'chat_unavailable' } },
  );
  assert.deepEqual(w.lookups, [w.ownerSlackUserId, w.ownerSlackUserId]);
  assert.deepEqual(w.admitted, []);
});

test('while the state store reports a level below the one a web turn needs, every route answers that chat is not ready', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  w.level.value = 0;
  for (const answer of await everyRoute(w, 'owner', conversation)) {
    assert.deepEqual([answer.status, answer.body], [503, { error: 'chat_not_ready' }], answer.route || '/');
  }
  assert.deepEqual(w.admitted, []);
});

test('a send is accepted once per client message id, and the id is bound to its text', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  const sendAs = (key: string | undefined, text: unknown) =>
    w.request('owner', '/messages', { method: 'POST', ...(key ? { key } : {}), body: { conversation, text } });

  const first = await sendAs('message-1', 'What is on today?');
  assert.deepEqual(first, { status: 200, body: { conversation, revision: 1, accepted: true } });
  assert.deepEqual(await sendAs('message-1', 'What is on today?'), first, 'a retry gets the same answer');
  assert.deepEqual(w.admitted, ['What is on today?'], 'and admits nothing more');
  assert.deepEqual(await sendAs('message-1', 'Something else'), { status: 409, body: { error: 'duplicate_message' } });

  for (const [key, text] of [[undefined, 'No key'], ['message-2', ''], ['message-2', 'x'.repeat(40_001)], ['message-2', 7], ['bad key!', 'Hi']] as const) {
    assert.deepEqual(await sendAs(key, text), { status: 400, body: { error: 'invalid_message' } }, JSON.stringify([key, String(text).slice(0, 8)]));
  }
  assert.deepEqual(
    await w.request('owner', '/messages', { method: 'POST', key: 'message-3', body: { conversation: 'another-handle', text: 'Hi' } }),
    { status: 409, body: { error: 'conversation_replaced', conversation } },
  );

  const { body } = await w.request('owner', '');
  assert.deepEqual(body.messages.map((message: Json) => [message.from, message.text.text, message.clientMessageId]), [
    ['person', 'What is on today?', 'message-1'],
  ]);
});

const CARD = [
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

test('a read gives the display model, with names the viewer may see and nothing Slack or internal', async (t) => {
  const w = await world(t);
  await w.request('owner', '/messages', { method: 'POST', key: 'message-1', body: { conversation: (await w.request('owner', '')).body.conversation, text: 'Hi' } });
  const ts = post(w, 'A card', CARD);
  const { status, body } = await w.request('owner', '');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body).sort(), ['agentChanged', 'conversation', 'deleted', 'messages', 'modal', 'olderCursor', 'revision', 'running', 'status']);
  assert.deepEqual([body.modal, body.olderCursor, body.deleted, body.running, body.status, body.agentChanged], [null, null, [], false, null, false]);

  const card = body.messages[1];
  assert.deepEqual(card.names, [
    { kind: 'user', name: 'Robin Vale' }, { kind: 'user', name: 'Sam Rivera' }, { kind: 'channel', name: 'general' },
    { kind: 'channel', name: 'private-channel' }, { kind: 'group', name: 'support' },
  ], 'a private Channel the viewer is not in has no name');
  assert.equal(card.sender.name, 'Sprout');
  assert.equal(body.messages[0].sender.name, 'Owner');
  assert.deepEqual(card.blocks[1].elements[2].options, [{ text: { type: 'plain_text', text: 'general' } }], 'a picker offers what the viewer can see');

  const sent = JSON.stringify(body);
  for (const leak of [/[CDGUTW][A-Z0-9]{8,}/, /Dweb_/, /action_id/, /block_id/, /private_metadata/, /surface0001/, /chickpea\.ui/, /"value"/]) {
    assert.doesNotMatch(sent, leak);
  }
  assert.ok(!sent.includes(ts) && !sent.includes(w.channel()), 'no ts and no channel id');
  for (const element of card.blocks[1].elements) assert.match(element.token, /^[0-9a-f]{40,}$/);
  assert.equal(new Set([card.key, body.messages[0].key, ...card.blocks[1].elements.map((element: Json) => element.token)]).size, 5);
  assert.deepEqual((await w.request('owner', '')).body.messages, body.messages, 'a message keeps its key and its tokens from one read to the next');
});

test('a read by revision gives what changed, the keys of what was deleted, the working status, and a changed Agent', async (t) => {
  const w = await world(t);
  const first = post(w, 'First');
  post(w, 'Second');
  const { body: start } = await w.request('owner', '');
  assert.deepEqual(start.messages.map((message: Json) => message.text.text), ['First', 'Second']);
  const since = (revision: number) => w.request('owner', '', { query: `conversation=${start.conversation}&since=${revision}` });

  assert.deepEqual((await since(start.revision)).body, { ...start, messages: [] }, 'nothing changed');

  w.logic.execute({ op: 'update', workspaceId: TEAM, channelId: w.channel(), botUserId: BOT, ts: first, text: 'First, edited' });
  w.logic.execute({ op: 'set_status', workspaceId: TEAM, channelId: w.channel(), status: { method: 'assistant.threads.setStatus', status: 'Checking HubSpot…' } });
  w.running.value = true;
  const { body: edited } = await since(start.revision);
  assert.deepEqual(edited.messages.map((message: Json) => [message.key, message.text.text]), [[start.messages[0].key, 'First, edited']]);
  assert.ok(edited.messages[0].revision > start.messages[0].revision);
  assert.deepEqual([edited.running, edited.status], [true, 'Checking HubSpot…']);
  w.logic.execute({ op: 'set_status', workspaceId: TEAM, channelId: w.channel(), status: { method: 'agents.sessions.setStatus', status: 'processing' } });
  assert.equal((await since(start.revision)).body.status, null, 'an Agent Session\'s state is not a status line');

  w.running.value = false;
  w.logic.execute({ op: 'delete', workspaceId: TEAM, channelId: w.channel(), botUserId: BOT, ts: first });
  const { body: deleted } = await since(edited.revision);
  assert.deepEqual([deleted.messages, deleted.deleted, deleted.status], [[], [start.messages[0].key], null], 'a status is shown only while a turn runs');
  assert.deepEqual((await w.request('owner', '')).body.messages.map((message: Json) => message.text.text), ['Second']);

  assert.equal(deleted.agentChanged, false);
  const agent = await w.config.getAgent(AGENT);
  await w.config.updateAgent(AGENT, { instructions: 'Help more.' }, agent.revision);
  const { body: changed } = await since(deleted.revision);
  assert.equal(changed.agentChanged, true);
  assert.equal((await since(changed.revision)).body.agentChanged, false, 'told once');
  assert.equal((await since(deleted.revision)).body.agentChanged, true, 'and again to a tab that has not heard');

  for (const query of ['since=-1', 'since=1.5', 'since=x', 'before=forged']) {
    assert.deepEqual(await w.request('owner', '', { query }), { status: 400, body: { error: 'invalid_request' } }, query);
  }
});

test('the first read gives the latest page, and a cursor gives the page before it', async (t) => {
  const w = await world(t);
  for (let index = 1; index <= 120; index += 1) post(w, `Message ${index}`);
  const texts = (body: Json) => body.messages.map((message: Json) => message.text.text);

  const { body: latest } = await w.request('owner', '');
  assert.deepEqual([texts(latest).length, texts(latest)[0], texts(latest).at(-1)], [50, 'Message 71', 'Message 120']);
  const { body: middle } = await w.request('owner', '', { query: `before=${latest.olderCursor}` });
  assert.deepEqual([texts(middle).length, texts(middle)[0], texts(middle).at(-1)], [50, 'Message 21', 'Message 70']);
  const { body: oldest } = await w.request('owner', '', { query: `before=${middle.olderCursor}` });
  assert.deepEqual([texts(oldest).length, texts(oldest)[0], oldest.olderCursor], [20, 'Message 1', null]);
});

test('a press reaches the handler as the Slack action of the control the person saw, with what they entered beside it', async (t) => {
  const w = await world(t);
  const ts = post(w, 'A card', CARD);
  const { body } = await w.request('owner', '');
  const { conversation } = body;
  const [card] = body.messages;
  const [button, select, picker] = card.blocks[1].elements;
  const why = card.blocks[2].element;
  const pressAs = (key: string, extra: Json) => w.request('owner', '/press', {
    method: 'POST', key, body: { conversation, message: card.key, messageRevision: card.revision, ...extra },
  });

  const answer = await pressAs('press-1', { control: button.token, values: { [why.token]: 'Because', [select.token]: 1, [picker.token]: 0 } });
  assert.deepEqual(answer, { status: 200, body: { conversation, revision: body.revision } });
  const [action] = w.pressed;
  assert.ok(action);
  const { actionTs, ...pressedAction } = action;
  assert.match(actionTs, /^\d{10}\.\d{6}$/);
  assert.deepEqual(pressedAction, {
    workspaceId: TEAM, userId: w.ownerSlackUserId, containerType: 'message', channelId: w.channel(), messageTs: ts, threadTs: null,
    isEphemeral: false, viewId: null, actionId: 'chickpea.ui.v1.choice.0', blockId: 'chickpea.ui.v1.a.surface0001',
    actionType: 'button', value: 'surface0001:0', selected: [], triggerId: 'web',
    state: {
      'chickpea.ui.v1.f.surface0001': { 'chickpea.ui.v1.why': { type: 'plain_text_input', value: 'Because' } },
      'chickpea.ui.v1.a.surface0001': {
        'chickpea.ui.v1.pick': { type: 'static_select', selected: ['surface0001:1'] },
        'chickpea.ui.v1.channel': { type: 'conversations_select', selected: ['C_PUBLIC001'] },
      },
    },
    message: { ts, text: 'A card', blocks: CARD },
  });

  await pressAs('press-2', { control: select.token, choice: 1 });
  assert.deepEqual([w.pressed[1]?.actionId, w.pressed[1]?.selected], ['chickpea.ui.v1.pick', ['surface0001:1']]);
});

test('a press is refused for a control the person did not see: a stale revision, a forged or foreign token, a choice not issued', async (t) => {
  const w = await world(t);
  const ts = post(w, 'A card', CARD);
  const { body } = await w.request('owner', '');
  const { conversation } = body;
  const [card] = body.messages;
  const [button, select, picker] = card.blocks[1].elements;
  let keys = 0;
  const pressAs = (extra: Json) => w.request('owner', '/press', {
    method: 'POST', key: `press-${keys += 1}`, body: { conversation, message: card.key, messageRevision: card.revision, control: button.token, ...extra },
  });
  const invalid = { status: 400, body: { error: 'invalid_request' } };
  const stale = { status: 409, body: { error: 'stale_control' } };

  assert.deepEqual(await pressAs({ control: `${button.token.slice(0, -2)}${button.token.endsWith('00') ? 'ff' : '00'}` }), invalid, 'a forged token');
  assert.deepEqual(await pressAs({ control: '1.elements.0' }), invalid, 'a block path');
  assert.deepEqual(await pressAs({ message: 'forged-key' }), invalid, 'a forged message key');
  assert.deepEqual(await pressAs({ control: card.key }), invalid, 'a key is no token');
  assert.deepEqual(await pressAs({ control: select.token, choice: 2 }), invalid, 'an option the select does not have');
  assert.deepEqual(await pressAs({ control: select.token }), invalid, 'no choice');
  assert.deepEqual(await pressAs({ control: picker.token, choice: 1 }), invalid, 'a Channel the server did not issue');
  assert.deepEqual(await pressAs({ values: { [select.token]: 5 } }), invalid, 'a value not issued beside the press');
  assert.deepEqual(await pressAs({ values: { forged: 'x' } }), invalid, 'a forged field token');
  assert.deepEqual(await pressAs({ messageRevision: card.revision - 1 }), stale);
  assert.deepEqual(await pressAs({ dismiss: true, control: undefined }), { status: 400, body: { error: 'unsupported' } }, 'a modal dismiss, until modals land');
  assert.deepEqual(await pressAs({ control: undefined }), { status: 400, body: { error: 'unsupported' } });

  // The same Agent's conversation of another person: the member may chat with the public Agent once they may edit it.
  await w.config.updateAgent(PUBLIC_AGENT, { editPolicy: 'all_workspace_members' }, (await w.config.getAgent(PUBLIC_AGENT)).revision);
  const { body: theirs } = await w.request('member', '', { agent: PUBLIC_AGENT });
  const other = w.logic.open({ workspaceId: TEAM, agentId: PUBLIC_AGENT, membershipId: (await w.config.getAgent(PUBLIC_AGENT)).creatorMembershipId!, slackUserId: w.ownerSlackUserId });
  w.logic.execute({ op: 'post', workspaceId: TEAM, channelId: other.channelId, botUserId: BOT, text: 'A card', blocks: CARD });
  const { body: ownerOther } = await w.request('owner', '', { agent: PUBLIC_AGENT });
  const foreign = ownerOther.messages[0];
  assert.deepEqual(await pressAs({ control: foreign.blocks[1].elements[0].token }), invalid, 'a token from another conversation');
  assert.deepEqual(await pressAs({ message: foreign.key, messageRevision: foreign.revision }), invalid, 'a message key from another conversation');
  assert.deepEqual(
    await w.request('member', '/press', { method: 'POST', key: 'press-m', agent: PUBLIC_AGENT, body: { conversation: theirs.conversation, message: foreign.key, messageRevision: foreign.revision, control: foreign.blocks[1].elements[0].token } }),
    invalid, 'another person\'s key and token',
  );

  w.logic.execute({ op: 'update', workspaceId: TEAM, channelId: w.channel(), botUserId: BOT, ts, text: 'Answered', blocks: [] });
  assert.deepEqual(await pressAs({}), stale, 'the message changed since it was drawn');
  assert.deepEqual(w.pressed, []);
});

test('Stop asks the running turn of this generation to stop, and a stale tab stops nothing', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  await w.request('owner', '/messages', { method: 'POST', key: 'message-1', body: { conversation, text: 'Run something long' } });
  const stop = (key: string, named: string) => w.request('owner', '/stop', { method: 'POST', key, body: { conversation: named } });

  assert.deepEqual(await stop('stop-1', conversation), { status: 200, body: { conversation, revision: 1 } });
  const [{ cutoffTs, threadKey, ...asked }] = w.stops as [Json];
  assert.deepEqual(asked, { kind: 'stop', source: 'button', stopperUserId: w.ownerSlackUserId, agentId: AGENT });
  assert.ok(threadKey.startsWith(`${TEAM}:${w.channel()}:`), 'the stop names this generation\'s thread');
  assert.match(cutoffTs, /^\d{10}\.\d{6}$/);

  assert.deepEqual(await stop('stop-1', conversation), { status: 200, body: { conversation, revision: 1 } }, 'a repeat of the key');
  assert.deepEqual(await stop('stop-2', 'another-handle'), { status: 409, body: { error: 'conversation_replaced', conversation } });
  assert.equal(w.stops.length, 1, 'neither asks again');
  assert.deepEqual(await w.request('owner', '/stop', { method: 'POST', body: { conversation } }), { status: 400, body: { error: 'idempotency_key_required' } });
});

test('New chat replaces the generation: the old handle learns the new one, and a repeated key gets its first answer', async (t) => {
  const w = await world(t);
  const { body: { conversation } } = await w.request('owner', '');
  await w.request('owner', '/messages', { method: 'POST', key: 'message-1', body: { conversation, text: 'Hello' } });
  const old = w.channel();
  const fresh = (key: string, named: string) => w.request('owner', '/new', { method: 'POST', key, body: { conversation: named } });

  const started = await fresh('new-1', conversation);
  assert.equal(started.status, 200);
  assert.equal(started.body.revision, 0);
  assert.notEqual(started.body.conversation, conversation);
  assert.notEqual(w.channel(), old);
  assert.deepEqual(w.logic.tombstones(TEAM), [old]);
  assert.deepEqual(w.stops.map(({ threadKey }) => threadKey.startsWith(`${TEAM}:${old}:`)), [true], 'the running turn is asked to stop first');

  assert.deepEqual(await fresh('new-1', conversation), started, 'the answer that was lost is given again');
  assert.deepEqual(w.logic.tombstones(TEAM), [old], 'and nothing more is replaced');

  const replaced = { status: 409, body: { error: 'conversation_replaced', conversation: started.body.conversation } };
  assert.deepEqual(await fresh('new-2', conversation), replaced);
  assert.deepEqual(await w.request('owner', '', { query: `conversation=${conversation}&since=1` }), replaced);
  assert.deepEqual(await w.request('owner', '/messages', { method: 'POST', key: 'message-2', body: { conversation, text: 'Still there?' } }), replaced);
  assert.deepEqual(await w.request('owner', '/press', { method: 'POST', key: 'press-1', body: { conversation, message: 'x', messageRevision: 1, control: 'y' } }), replaced);

  const { body } = await w.request('owner', '', { query: `conversation=${started.body.conversation}` });
  assert.deepEqual([body.conversation, body.revision, body.messages], [started.body.conversation, 0, []]);
});

test('the poll writes no success audit row; every other chat request and every refusal writes its own', async (t) => {
  const w = await world(t);
  const { body: { conversation, revision } } = await w.request('owner', '');
  const rows = async (as: string, query: string) => {
    w.audits.length = 0;
    await w.request(as, '', { query });
    return w.audits.map(({ event, outcome }) => `${event}:${outcome}`);
  };

  assert.deepEqual(await rows('owner', `conversation=${conversation}&since=${revision}`), []);
  assert.deepEqual(await rows('owner', `conversation=${conversation}`), ['authorization:success'], 'the first read');
  assert.deepEqual(await rows('token', `conversation=${conversation}&since=${revision}`), ['authorization:success'], 'a token\'s poll is refused, and recorded');
  w.audits.length = 0;
  await w.request('member', '/stop', { method: 'POST', key: 'stop-1', agent: PUBLIC_AGENT, body: { conversation } });
  assert.deepEqual(w.audits.map(({ event, outcome }) => `${event}:${outcome}`), ['authorization:denied']);
});
