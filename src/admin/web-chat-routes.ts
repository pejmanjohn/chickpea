/**
 * Admin's web chat routes under `/admin/api/agents/:agentId/chat`. Every
 * request is decided by the chat policy first: a signed-in person in a
 * browser, who may edit the Agent and may DM it, on an installation whose
 * state store runs web turns. The browser names a generation by an opaque
 * handle and a message or control by a sealed name (src/web-chat/handles.ts),
 * and receives the display model, never a stored payload.
 * See docs/design/agent-web-chat.md.
 */
import type { Context } from 'hono';

import { canEditAgent } from '../auth/permissions.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { UnknownAgentError } from '../config/errors.ts';
import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import type { CustomAgentConfig } from '../config/types.ts';
import type { PrivateAgentPlacementFacts } from '../slack/agent-access.ts';
import type { SlackTransport } from '../slack/transport/types.ts';
import { type SlackUiAction, parseNormalizedUiState, isHostUiActionId } from '../slack/ui/interaction-payload.ts';
import { installationWebConversationLevel } from '../slack/web-conversation-report.ts';
import { WEB_TURN_NEEDS_LEVEL } from '../slack/web-conversation-support.ts';
import { decideWebChatAccess } from '../web-chat/access.ts';
import {
  type DisplayNameLookup, type StoredSlackMessage, displayMessage, mentionedIds, resolveControl,
} from '../web-chat/display-model.ts';
import { type WebChatSealer, webChatHandle, webChatSealer } from '../web-chat/handles.ts';
import { startNewWebChat, stopWebChatTurn } from '../web-chat/retirement.ts';
import { type WebChatSendInput, sendWebChatMessage } from '../web-chat/send.ts';
import type {
  WebChatAction, WebChatConversation, WebChatMessage, WebChatPanelRequest, WebChatPanelResponse, WebChatPerson, WebChatStore,
} from '../web-chat/types.ts';
import { readIdempotencyKey, readJson } from './api-support.ts';

export type WebChatRoute = 'availability' | 'read' | 'messages' | 'press' | 'stop' | 'new';

export type WebChatPress = (action: SlackUiAction) => Promise<'handled' | 'unsupported' | 'unavailable'>;

/** What the route layer hands a chat request: the signed-in principal and the installation's stores and Slack facts. */
export interface WebChatRouteHost {
  principal: AuthPrincipal | undefined;
  env: PlatformEnv | undefined;
  stores: Pick<AppStores, 'config' | 'identity' | 'slackState'>;
  webChat: WebChatStore;
  /** The web conversation level the installation's state store reports, when a test names it. */
  level?(): Promise<number>;
  transport(workspaceId: string): Promise<SlackTransport>;
  placementFacts(agent: CustomAgentConfig, transport: SlackTransport): Promise<PrivateAgentPlacementFacts>;
  /** Admin's own origin, where an Agent's avatar may load from. */
  origin: string;
  agentAvatar(agent: CustomAgentConfig): string | undefined;
  admit?: WebChatSendInput['admit'];
  press?: WebChatPress;
}

type Refusal = { status: 400 | 403 | 409 | 503; error: string; conversation?: string };

const CHAT_UNAVAILABLE: Refusal = { status: 403, error: 'chat_unavailable' };
const CHAT_NOT_READY: Refusal = { status: 503, error: 'chat_not_ready' };
const TRY_AGAIN: Refusal = { status: 503, error: 'unavailable' };
const INVALID_REQUEST: Refusal = { status: 400, error: 'invalid_request' };
const UNSUPPORTED: Refusal = { status: 400, error: 'unsupported' };
const STALE_CONTROL: Refusal = { status: 409, error: 'stale_control' };

const PAGE_SIZE = 50;
const MAX_TEXT_CHARS = 40_000;
const MAX_PICKER_OPTIONS = 500;
const NAME_TTL_MS = 60_000;
/** How long a read reuses Slack's record of the viewer and of the Agent's Channels. An action asks Slack again. */
const READ_FACTS_TTL_MS = 30_000;
const MAX_REMEMBERED = 2_000;

const remembered = new Map<string, { answer: Promise<unknown>; until: number }>();

/**
 * Slack's answer to `ask`, kept in this process for `ttlMs`, so the panel's
 * poll does not ask Slack once a second. An answer that failed is not kept.
 */
function remember<T>(key: string, ttlMs: number, ask: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const kept = remembered.get(key);
  if (kept && kept.until > now) return kept.answer as Promise<T>;
  if (remembered.size >= MAX_REMEMBERED) remembered.clear();
  const answer = ask();
  remembered.set(key, { answer, until: now + ttlMs });
  answer.catch(() => {
    if (remembered.get(key)?.answer === answer) remembered.delete(key);
  });
  return answer;
}

/** The placement facts, each answer kept as `remember` keeps it. */
function rememberedFacts(facts: PrivateAgentPlacementFacts, scope: string): PrivateAgentPlacementFacts {
  return new Proxy(facts, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => remember(
        `${scope}:${String(property)}:${JSON.stringify(args)}`, READ_FACTS_TTL_MS,
        async () => (value as (...asked: unknown[]) => unknown).apply(target, args),
      );
    },
  });
}

interface Viewer {
  agent: CustomAgentConfig;
  person: WebChatPerson;
  /** The name the person's own messages are drawn under. */
  name: string;
  agentAvatarUrl: string | undefined;
  transport: SlackTransport;
}

interface Chat extends Viewer {
  conversation: WebChatConversation;
  handle: string;
  sealer: WebChatSealer;
}

function refused(value: object): value is Refusal {
  return 'error' in value;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * The chat policy: who is asking, and whether they may chat with this Agent
 * now. The stores are read on every request. `reading` (a read, or the
 * Chat button's check) may reuse what Slack answered moments ago; an action
 * asks Slack again, and what it admits is decided once more at admission.
 */
async function viewerOf(host: WebChatRouteHost, agentId: string, reading: boolean): Promise<Viewer | Refusal> {
  const { principal, stores } = host;
  if (!principal || principal.machine || principal.authenticatorKind === 'personal_token') return CHAT_UNAVAILABLE;
  if (await (host.level?.() ?? installationWebConversationLevel(host.env)) < WEB_TURN_NEEDS_LEVEL) return CHAT_NOT_READY;
  const [organization, user] = await Promise.all([stores.identity.getOrganization(), stores.identity.getUser(principal.userId)]);
  const workspaceId = organization?.slackTeamId;
  if (!workspaceId || organization.id !== principal.organizationId || user?.slackTeamId !== workspaceId) return CHAT_UNAVAILABLE;
  const agent = await stores.config.getAgent(agentId).catch((error: unknown) => {
    if (error instanceof UnknownAgentError) return undefined;
    throw error;
  });
  if (!agent || agent.kind !== 'user' || !canEditAgent(principal, agent)) return CHAT_UNAVAILABLE;
  let transport: SlackTransport;
  let placementFacts: PrivateAgentPlacementFacts;
  try {
    transport = await host.transport(workspaceId);
    placementFacts = await host.placementFacts(agent, transport);
  } catch {
    return TRY_AGAIN;
  }
  const person = { workspaceId, agentId: agent.id, membershipId: principal.membershipId, slackUserId: user.slackUserId };
  const { access } = await decideWebChatAccess({
    ...person,
    identity: stores.identity,
    config: stores.config,
    slackMember: (slackUserId) => reading
      ? remember(`${workspaceId}:member:${slackUserId}`, READ_FACTS_TTL_MS, () => transport.lookupMember(slackUserId))
      : transport.lookupMember(slackUserId),
    placementFacts: reading ? rememberedFacts(placementFacts, `${workspaceId}:${agent.id}:placement`) : placementFacts,
  });
  if (access !== 'allowed') return access === 'denied' ? CHAT_UNAVAILABLE : TRY_AGAIN;
  return { agent, person, name: user.displayName ?? '', agentAvatarUrl: host.agentAvatar(agent), transport };
}

async function panel(host: WebChatRouteHost, request: WebChatPanelRequest): Promise<WebChatPanelResponse> {
  return await host.webChat.panel?.(request) ?? { ok: false, error: 'unsupported' };
}

/** The person's live conversation. A request that names another generation learns the live one's handle. */
async function chatOf(host: WebChatRouteHost, viewer: Viewer, named?: unknown): Promise<Chat | Refusal> {
  const opened = await panel(host, { op: 'open', person: viewer.person });
  if (!opened.ok || opened.op !== 'open') return !opened.ok && opened.error === 'unsupported' ? CHAT_NOT_READY : TRY_AGAIN;
  const { conversation } = opened;
  const handle = await webChatHandle(conversation.channelId);
  if (named !== undefined && named !== handle) return { status: 409, error: 'conversation_replaced', conversation: handle };
  return { ...viewer, conversation, handle, sealer: await webChatSealer(conversation.channelId) };
}

/** The live generation's handle, for a request whose generation was replaced while it was served. */
async function replaced(host: WebChatRouteHost, viewer: Viewer): Promise<Refusal> {
  const live = await chatOf(host, viewer);
  return refused(live) ? live : { status: 409, error: 'conversation_replaced', conversation: live.handle };
}

/** Names as this viewer may see them, asked of Slack once a minute at most. */
async function namesFor(chat: Chat, messages: readonly StoredSlackMessage[]): Promise<DisplayNameLookup> {
  const { transport, person } = chat;
  const lookups: Record<'user' | 'channel' | 'group', (id: string) => Promise<string | undefined>> = {
    user: async (id) => {
      const member = await transport.lookupMember(id);
      return member.displayName || member.realName || member.name;
    },
    channel: async (id) => {
      const channel = await transport.lookupChannel(id);
      return !channel.private || await transport.channelHasMember(id, person.slackUserId) ? channel.name : undefined;
    },
    group: async (id) => (await transport.lookupUserGroup(id))?.handle,
  };
  const mentioned = new Set(messages.flatMap((message) =>
    Object.entries(mentionedIds(message)).flatMap(([kind, ids]) => ids.map((id) => `${kind}:${id}`))));
  const found = new Map<string, string | undefined>();
  await Promise.all([...mentioned].map(async (mention) => {
    const kind = mention.slice(0, mention.indexOf(':')) as keyof typeof lookups;
    // A Channel's name depends on who asks; a person's and a group's do not.
    const key = `${person.workspaceId}:name:${kind === 'channel' ? person.slackUserId : ''}:${mention}`;
    found.set(mention, await remember(key, NAME_TTL_MS, () => lookups[kind](mention.slice(kind.length + 1))).catch(() => undefined));
  }));
  return {
    user: (id) => found.get(`user:${id}`),
    channel: (id) => found.get(`channel:${id}`),
    group: (id) => found.get(`group:${id}`),
  };
}

type PickerKind = 'user' | 'channel';
interface PickerOption { id: string; label: string }
type Pickers = Record<PickerKind, PickerOption[]>;

function pickerKind(type: unknown): PickerKind | undefined {
  if (type === 'users_select' || type === 'multi_users_select') return 'user';
  return type === 'conversations_select' || type === 'multi_conversations_select' ? 'channel' : undefined;
}

/**
 * The people and Channels this viewer may choose in a picker, in a stable
 * order: the team's active members, and the Channels the viewer can see.
 * Read only for a message that draws a picker.
 */
async function pickersFor(host: WebChatRouteHost, chat: Chat, blocks: readonly unknown[]): Promise<Pickers> {
  const drawn = JSON.stringify(blocks);
  const ordered = (options: PickerOption[]) => options
    .sort((left, right) => left.label.localeCompare(right.label) || (left.id < right.id ? -1 : 1))
    .slice(0, MAX_PICKER_OPTIONS);
  const users = async () => {
    const members = (await host.stores.identity.listMemberships()).filter(({ status }) => status === 'active');
    const people = await Promise.all(members.map(({ userId }) => host.stores.identity.getUser(userId)));
    return people.flatMap((user) => user?.slackTeamId === workspaceId
      ? [{ id: user.slackUserId, label: user.displayName ?? '' }]
      : []);
  };
  const { workspaceId, slackUserId } = chat.person;
  const channels = () => remember(`${workspaceId}:channels:${slackUserId}`, READ_FACTS_TTL_MS, async () => {
    const [listed, mine] = await Promise.all([chat.transport.listChannels(), chat.transport.listMemberChannels(slackUserId)]);
    return listed.channels.flatMap((channel) => !channel.archived && channel.name && (!channel.private || mine.has(channel.id))
      ? [{ id: channel.id, label: channel.name }]
      : []);
  });
  return {
    user: drawn.includes('users_select"') ? ordered(await users().catch(() => [])) : [],
    channel: drawn.includes('conversations_select"') ? ordered([...await channels().catch(() => [])]) : [],
  };
}

/** A picker's token carries a digest of the options issued with it, so a choice names one of exactly those. */
async function optionsDigest(options: readonly PickerOption[]): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(options.map(({ id }) => id).join(','))));
  return Array.from(bytes.slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function storedOf(chat: Chat, message: WebChatMessage): StoredSlackMessage {
  const own = message.author === chat.conversation.slackUserId;
  const avatar = message.senderAvatar ?? (own ? undefined : chat.agentAvatarUrl);
  return {
    from: own ? 'person' : 'agent',
    ts: message.ts,
    text: message.text,
    ...(message.mrkdwn === false ? { mrkdwn: false } : {}),
    ...(message.blocks ? { blocks: message.blocks } : {}),
    ...(message.stream ? { chunks: message.stream.chunks, streaming: message.stream.state === 'streaming' } : {}),
    username: own ? chat.name : message.senderName ?? chat.agent.name,
    ...(avatar ? { icon_url: avatar } : {}),
    reactions: message.reactions.map(({ name }) => name),
  };
}

async function sealTokens(node: unknown, seal: (path: string, type: unknown) => Promise<string>): Promise<void> {
  if (Array.isArray(node)) {
    for (const entry of node) await sealTokens(entry, seal);
    return;
  }
  const fields = record(node);
  if (!fields) return;
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'token' && typeof value === 'string') fields.token = await seal(value, fields.type);
    else await sealTokens(value, seal);
  }
}

/** One message as the browser may see it, with its key, its revision and its controls' tokens. */
async function shown(host: WebChatRouteHost, chat: Chat, message: WebChatMessage, names: DisplayNameLookup): Promise<object> {
  const pickers = await pickersFor(host, chat, message.blocks ?? []);
  const display = displayMessage(storedOf(chat, message), {
    names,
    selfOrigin: host.origin,
    pickerOptions: (kind) => pickers[kind].map(({ label }) => label),
  });
  await sealTokens(display, async (path, type) => {
    const picker = pickerKind(type);
    return chat.sealer.seal('control', [message.ts, message.revision, path, ...(picker ? [await optionsDigest(pickers[picker])] : [])]);
  });
  const own = message.author === chat.conversation.slackUserId;
  return {
    ...display,
    key: await chat.sealer.seal('message', message.ts),
    revision: message.revision,
    ...(own && message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}),
  };
}

/** The working status as Slack's assistant thread shows it. An Agent Session's state is not a line to read. */
function statusText(line: unknown): string | null {
  const { method, status } = record(line) ?? {};
  return method === 'assistant.threads.setStatus' && typeof status === 'string' && status ? status : null;
}

async function readChat(c: Context, host: WebChatRouteHost, viewer: Viewer): Promise<object | Refusal> {
  const chat = await chatOf(host, viewer, c.req.query('conversation'));
  if (refused(chat)) return chat;
  const sinceText = c.req.query('since');
  const since = sinceText === undefined ? undefined : Number(sinceText);
  if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) return INVALID_REQUEST;
  const cursor = c.req.query('before');
  const before = cursor === undefined ? undefined : await chat.sealer.open('cursor', cursor);
  if (cursor !== undefined && typeof before !== 'string') return INVALID_REQUEST;
  const { workspaceId, channelId } = chat.conversation;
  const { slackUserId } = chat.person;
  const read = await panel(host, {
    op: 'read', workspaceId, channelId, viewerSlackUserId: slackUserId, limit: PAGE_SIZE,
    ...(since === undefined ? {} : { since }),
    ...(typeof before === 'string' ? { before } : {}),
  });
  if (!read.ok || read.op !== 'read') return !read.ok && read.error === 'conversation_replaced' ? replaced(host, viewer) : TRY_AGAIN;
  const running = (await host.stores.slackState.runningDirectThreads?.({ workspaceId, channelId, requesterUserId: slackUserId }) ?? []).length > 0;
  const live = read.messages.filter((message) => message.deletedAt === undefined);
  const names = await namesFor(chat, live.map((message) => storedOf(chat, message)));
  return {
    conversation: chat.handle,
    revision: read.conversation.revision,
    running,
    status: running ? statusText(read.conversation.statusLine) : null,
    messages: await Promise.all(live.map((message) => shown(host, chat, message, names))),
    deleted: await Promise.all(read.messages.filter((message) => message.deletedAt !== undefined)
      .map((message) => chat.sealer.seal('message', message.ts))),
    olderCursor: read.older === undefined ? null : await chat.sealer.seal('cursor', read.older),
    modal: null,
    agentChanged: read.agentChanged,
  };
}

async function send(c: Context, host: WebChatRouteHost, viewer: Viewer, body: Record<string, unknown>): Promise<object | Refusal> {
  const clientMessageId = c.req.header('idempotency-key')?.trim();
  const { text } = body;
  if (!clientMessageId || typeof text !== 'string' || text.trim() === '' || text.length > MAX_TEXT_CHARS) {
    return { status: 400, error: 'invalid_message' };
  }
  const chat = await chatOf(host, viewer, body.conversation);
  if (refused(chat)) return chat;
  const sent = await sendWebChatMessage({
    ...chat.person,
    channelId: chat.conversation.channelId,
    clientMessageId,
    text,
    stores: host.stores,
    ...(host.env ? { platformEnv: host.env } : {}),
    ...(host.admit ? { admit: host.admit } : {}),
  });
  switch (sent.outcome) {
    case 'accepted':
      return { conversation: chat.handle, revision: sent.conversation.revision, accepted: true };
    case 'conversation_replaced':
      return replaced(host, viewer);
    case 'chat_unavailable':
      return CHAT_UNAVAILABLE;
    case 'chat_not_ready':
      return CHAT_NOT_READY;
    case 'duplicate_message':
      return { status: 409, error: 'duplicate_message' };
    case 'invalid_message':
      return { status: 400, error: 'invalid_message' };
    case 'not_admitted':
    case 'unavailable':
      return TRY_AGAIN;
  }
}

/** A control token opened for this message at its current revision, with the recorded element and block it names. */
async function controlOf(
  chat: Chat, message: WebChatMessage, token: unknown,
): Promise<{ element: Record<string, unknown>; block: Record<string, unknown>; digest: unknown } | Refusal> {
  const opened = await chat.sealer.open('control', token);
  if (!Array.isArray(opened) || opened[0] !== message.ts || typeof opened[2] !== 'string') return INVALID_REQUEST;
  if (opened[1] !== message.revision) return STALE_CONTROL;
  const path = opened[2];
  const element = resolveControl(message.blocks, path);
  if (!element) return INVALID_REQUEST;
  // An element sits in its block's `elements`, `actions`, `accessory` or `element`.
  const steps = path.split('.');
  const block = steps.slice(0, /^\d+$/.test(steps.at(-1)!) ? -2 : -1)
    .reduce<unknown>((at, step) => (at as Record<string, unknown>)[step], message.blocks);
  return { element, block: record(block) ?? {}, digest: opened[3] };
}

/**
 * What the person chose or entered in one control, as Slack's `state.values`
 * holds it. A choice is an index into the options the server issued: any
 * other is refused, and one into a picker whose options have changed since
 * is stale.
 */
async function entered(
  host: WebChatRouteHost, chat: Chat, message: WebChatMessage,
  control: { element: Record<string, unknown>; digest: unknown }, value: unknown,
): Promise<{ type: string; value?: string; selected?: string[] } | Refusal> {
  const { element } = control;
  const type = String(element.type);
  if (/_input$/.test(type)) return typeof value === 'string' ? { type, value } : INVALID_REQUEST;
  if (/picker$/.test(type)) return typeof value === 'string' ? { type, ...(value ? { selected: [value] } : {}) } : INVALID_REQUEST;
  const picker = pickerKind(type);
  let issued: unknown[];
  if (picker) {
    const options = (await pickersFor(host, chat, message.blocks ?? []))[picker];
    if (await optionsDigest(options) !== control.digest) return STALE_CONTROL;
    issued = options.map(({ id }) => id);
  } else {
    issued = (Array.isArray(element.options) ? element.options : []).map((option) => record(option)?.value);
  }
  const many = type.startsWith('multi_') || type === 'checkboxes';
  const indexes = many && Array.isArray(value) ? value : many ? undefined : [value];
  const selected = indexes?.map((index) => Number.isInteger(index) ? issued[index as number] : undefined);
  if (!selected || selected.some((chosen) => typeof chosen !== 'string')) return INVALID_REQUEST;
  return { type, selected: selected as string[] };
}

async function press(host: WebChatRouteHost, viewer: Viewer, chat: Chat, body: Record<string, unknown>): Promise<object | Refusal> {
  if (body.dismiss === true || body.control === undefined) return UNSUPPORTED;
  const ts = await chat.sealer.open('message', body.message);
  if (typeof ts !== 'string') return INVALID_REQUEST;
  const { workspaceId, channelId } = chat.conversation;
  const found = await host.webChat.execute({ op: 'message', workspaceId, channelId, ts });
  if (!found.ok) {
    if (found.error === 'channel_not_found') return replaced(host, viewer);
    return found.error === 'message_not_found' ? STALE_CONTROL : TRY_AGAIN;
  }
  const message = found.message!;
  if (body.messageRevision !== message.revision) return STALE_CONTROL;
  const control = await controlOf(chat, message, body.control);
  if (refused(control)) return control;
  const { element, block } = control;
  if (!isHostUiActionId(element.action_id) || typeof block.block_id !== 'string') return UNSUPPORTED;
  let selected: string[] = [];
  if (element.type !== 'button') {
    const chosen = await entered(host, chat, message, control, body.choice);
    if (refused(chosen)) return chosen;
    selected = chosen.selected ?? [];
  }
  const values: Record<string, Record<string, unknown>> = {};
  for (const [token, value] of Object.entries(record(body.values) ?? {})) {
    const field = await controlOf(chat, message, token);
    if (refused(field)) return field;
    const blockId = field.block.block_id;
    // As Slack's state is read: only the host's own blocks.
    if (typeof blockId !== 'string' || !blockId.startsWith('chickpea.') || typeof field.element.action_id !== 'string') continue;
    const filled = await entered(host, chat, message, field, value);
    if (refused(filled)) return filled;
    (values[blockId] ??= {})[field.element.action_id] = filled;
  }
  const state = parseNormalizedUiState(values);
  if (!state) return INVALID_REQUEST;
  const action: SlackUiAction = {
    workspaceId,
    userId: chat.person.slackUserId,
    containerType: 'message',
    channelId,
    messageTs: message.ts,
    threadTs: message.threadTs ?? null,
    isEphemeral: false,
    viewId: null,
    actionId: element.action_id,
    blockId: block.block_id,
    actionType: String(element.type),
    value: typeof element.value === 'string' ? element.value : null,
    selected,
    state,
    actionTs: (Date.now() / 1_000).toFixed(6),
    triggerId: 'web',
    message: { ts: message.ts, text: message.text, blocks: (message.blocks ?? []) as Array<Record<string, unknown>> },
  };
  const pressed = await (host.press ?? (async (pressing) =>
    (await import('../channels/slack.ts')).pressWebConversationControl(pressing, host.env)))(action);
  if (pressed !== 'handled') return pressed === 'unsupported' ? UNSUPPORTED : TRY_AGAIN;
  return current(host, viewer);
}

/** The live conversation's handle and revision, as an action's answer names them. */
async function current(host: WebChatRouteHost, viewer: Viewer): Promise<object | Refusal> {
  const chat = await chatOf(host, viewer);
  return refused(chat) ? chat : { conversation: chat.handle, revision: chat.conversation.revision };
}

async function act(
  host: WebChatRouteHost, viewer: Viewer, chat: Chat, action: WebChatAction, body: Record<string, unknown>,
): Promise<object | Refusal> {
  const { stores } = host;
  const platformEnv = host.env ? { platformEnv: host.env } : {};
  if (action === 'press') return press(host, viewer, chat, body);
  if (action === 'stop') {
    const stopped = await stopWebChatTurn({
      conversation: chat.conversation, slackUserId: chat.person.slackUserId, stores, ...platformEnv,
    }).then(() => true, () => false);
    return stopped ? current(host, viewer) : TRY_AGAIN;
  }
  const next = await startNewWebChat({
    workspaceId: chat.person.workspaceId,
    channelId: chat.conversation.channelId,
    membershipId: chat.person.membershipId,
    slackUserId: chat.person.slackUserId,
    stores,
    webChat: host.webChat,
    ...platformEnv,
  });
  return next ? { conversation: await webChatHandle(next.channelId), revision: next.revision } : replaced(host, viewer);
}

/**
 * A press, Stop or New chat, answered once per Idempotency-Key: a repeat of
 * a key whose action was taken gets that first answer, whatever generation
 * is live by then. An action that was refused took nothing and is decided again.
 */
async function once(
  c: Context, host: WebChatRouteHost, viewer: Viewer, action: WebChatAction, body: Record<string, unknown>,
): Promise<object | Refusal> {
  const key = readIdempotencyKey(c);
  if (!key) return { status: 400, error: 'idempotency_key_required' };
  if (typeof body.conversation !== 'string') return INVALID_REQUEST;
  const kept = { op: 'answer' as const, person: viewer.person, action, key };
  const first = await panel(host, kept);
  if (!first.ok || first.op !== 'answer') return !first.ok && first.error === 'unsupported' ? CHAT_NOT_READY : TRY_AGAIN;
  if (first.answer !== undefined) return JSON.parse(first.answer) as object;
  const chat = await chatOf(host, viewer, body.conversation);
  if (refused(chat)) return chat;
  const answer = await act(host, viewer, chat, action, body);
  if (refused(answer)) return answer;
  const stored = await panel(host, { ...kept, answer: JSON.stringify(answer) });
  return stored.ok && stored.op === 'answer' && stored.answer !== undefined ? JSON.parse(stored.answer) as object : answer;
}

export async function handleWebChatRoute(c: Context, host: WebChatRouteHost, route: WebChatRoute, agentId: string): Promise<Response> {
  c.header('Cache-Control', 'no-store');
  if (route === 'availability') {
    const viewer = await viewerOf(host, agentId, true).catch(() => TRY_AGAIN);
    return c.json({ available: !refused(viewer) });
  }
  const viewer = await viewerOf(host, agentId, route === 'read');
  let answer: object | Refusal = viewer;
  if (!refused(viewer)) {
    if (route === 'read') {
      answer = await readChat(c, host, viewer);
    } else {
      const body = record(await readJson(c));
      answer = route === 'messages' ? await send(c, host, viewer, body ?? {})
        : body ? await once(c, host, viewer, route, body)
        : INVALID_REQUEST;
    }
  }
  if (!refused(answer)) return c.json(answer);
  const { status, ...body } = answer;
  return c.json(body, status);
}
