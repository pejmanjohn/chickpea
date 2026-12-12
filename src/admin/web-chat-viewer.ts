/**
 * Who a chat request is from and which conversation it names: the chat
 * policy every route under `/admin/api/agents/:agentId/chat` decides first,
 * and the person's live generation. See src/admin/web-chat-routes.ts.
 */
import { canEditAgent } from '../auth/permissions.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { UnknownAgentError } from '../config/errors.ts';
import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import type { CustomAgentConfig } from '../config/types.ts';
import type { PrivateAgentPlacementFacts } from '../slack/agent-access.ts';
import { agentAvatarInstallation, sameOriginAgentAvatarUrl } from '../slack/agent-presence/avatar-assets.ts';
import type { SlackTransport } from '../slack/transport/types.ts';
import type { SlackUiClickOutcome } from '../slack/ui/authorize.ts';
import type { SlackUiAction, SlackUiViewSubmission } from '../slack/ui/interaction-payload.ts';
import { installationWebConversationLevel } from '../slack/web-conversation-report.ts';
import { WEB_TURN_NEEDS_LEVEL } from '../slack/web-conversation-support.ts';
import { decideWebChatAccess } from '../web-chat/access.ts';
import { type WebChatSealer, webChatHandle, webChatSealer } from '../web-chat/handles.ts';
import type { WebChatSendInput } from '../web-chat/send.ts';
import type { WebChatAuthority, WebChatConversation, WebChatPanelRequest, WebChatPanelResponse, WebChatPerson, WebChatStore } from '../web-chat/types.ts';

export type WebChatRoute = 'availability' | 'read' | 'file' | 'upload' | 'messages' | 'press' | 'stop' | 'new';

/** What a press came to in the Slack click handler; `opened` for one that opened a modal, `unsupported` for a control web chat does not answer. */
export type WebChatPress = (action: SlackUiAction) => Promise<SlackUiClickOutcome | 'opened' | 'unsupported'>;

/**
 * What a submitted modal came to in Slack's view submission handler: the
 * `response_action` Slack would be answered with, when there is one.
 */
export type WebChatSubmit = (
  submission: SlackUiViewSubmission, channelId: string,
) => Promise<{ responseAction?: Record<string, unknown> } | 'unavailable'>;

/** A modal its person closed, as Slack's `view_closed` names it. */
export type WebChatViewClosed = Pick<SlackUiViewSubmission, 'workspaceId' | 'userId' | 'viewId' | 'callbackId' | 'privateMetadata'>;

/** What the route layer hands a chat request: the signed-in principal and the installation's stores and Slack facts. */
export interface WebChatRouteHost {
  principal: AuthPrincipal | undefined;
  env: PlatformEnv | undefined;
  stores: Pick<AppStores, 'config' | 'identity' | 'slackState'>;
  webChat: WebChatStore;
  /** The installation's own secret, which the names the browser holds are made under. Without one no chat is served. */
  secret: string | undefined;
  /** The web conversation level the installation's state store reports, when a test names it. */
  level?(): Promise<number>;
  transport(workspaceId: string): Promise<SlackTransport>;
  placementFacts(agent: CustomAgentConfig, transport: SlackTransport): Promise<PrivateAgentPlacementFacts>;
  /** Admin's own origin, where an Agent's avatar may load from. */
  origin: string;
  agentAvatar(agent: CustomAgentConfig): string | undefined;
  /** Records how the request was decided, for every request but a permitted read of what changed. */
  audit?(outcome: 'success' | 'denied'): Promise<void>;
  admit?: WebChatSendInput['admit'];
  press?: WebChatPress;
  submit?: WebChatSubmit;
  /**
   * Hears a closed modal whose view asked to (`notify_on_close`). No host
   * modal asks, and Slack's interactions route handles no `view_closed`
   * either, so an installation wires none.
   */
  closed?(view: WebChatViewClosed): Promise<void>;
}

export type Refusal = { status: 400 | 403 | 404 | 409 | 503; error: string; conversation?: string };

export const CHAT_UNAVAILABLE: Refusal = { status: 403, error: 'chat_unavailable' };
export const CHAT_NOT_READY: Refusal = { status: 503, error: 'chat_not_ready' };
export const TRY_AGAIN: Refusal = { status: 503, error: 'unavailable' };
export const INVALID_REQUEST: Refusal = { status: 400, error: 'invalid_request' };
export const UNSUPPORTED: Refusal = { status: 400, error: 'unsupported' };
export const STALE_CONTROL: Refusal = { status: 409, error: 'stale_control' };

/** How long a read reuses Slack's record of the viewer and of the Agent's Channels. An action asks Slack again. */
export const READ_FACTS_TTL_MS = 30_000;
const MAX_REMEMBERED = 2_000;

const remembered = new Map<string, { answer: Promise<unknown>; until: number }>();

/**
 * Slack's answer to `ask`, kept in this process for `ttlMs`, so the panel's
 * poll does not ask Slack once a second. An answer that failed is not kept.
 * `fresh` asks again and keeps the new answer. When the cache is full, what
 * expired goes first and then what was read longest ago, one at a time.
 */
export function remember<T>(key: string, ttlMs: number, ask: () => Promise<T>, fresh = false): Promise<T> {
  const now = Date.now();
  const kept = remembered.get(key);
  remembered.delete(key);
  if (!fresh && kept && kept.until > now) {
    remembered.set(key, kept);
    return kept.answer as Promise<T>;
  }
  if (remembered.size >= MAX_REMEMBERED) {
    for (const [other, { until }] of remembered) if (until <= now) remembered.delete(other);
    for (const other of remembered.keys()) {
      if (remembered.size < MAX_REMEMBERED) break;
      remembered.delete(other);
    }
  }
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

export interface Viewer {
  authority: WebChatAuthority;
  agent: CustomAgentConfig;
  person: WebChatPerson;
  /** The name the person's own messages are drawn under. */
  name: string;
  /** The timezone of the person's Slack profile, which a date and time they enter is read in. */
  timezone: string | undefined;
  agentAvatarUrl: string | undefined;
  /** The same avatar at Admin's own origin, when `agentAvatarUrl` is on another host. */
  agentAvatarServed: string | undefined;
  transport: SlackTransport;
  secret: string;
}

export interface Chat extends Viewer {
  conversation: WebChatConversation;
  handle: string;
  sealer: WebChatSealer;
}

export function refused(value: object): value is Refusal {
  return 'error' in value;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * The chat policy: who is asking, and whether they may chat with this Agent
 * now. Only a person signed in to Admin in a browser is anyone here. An
 * Agent that does not exist answers as one the person may not chat with.
 * The stores are read on every request. `reading` (a read, or the Chat
 * button's check) may reuse what Slack answered moments ago; an action asks
 * Slack again, and what it admits is decided once more at admission.
 */
export async function viewerOf(host: WebChatRouteHost, agentId: string, reading: boolean): Promise<Viewer | Refusal> {
  const { principal, stores, secret } = host;
  if (!principal || principal.machine || principal.authenticatorKind !== 'better_auth') return CHAT_UNAVAILABLE;
  if (!secret || await (host.level?.() ?? installationWebConversationLevel(host.env)) < WEB_TURN_NEEDS_LEVEL) return CHAT_NOT_READY;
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
  let timezone: string | undefined;
  const { access, authority } = await decideWebChatAccess({
    ...person,
    identity: stores.identity,
    config: stores.config,
    slackMember: async (slackUserId) => {
      const member = await (reading
        ? remember(`${workspaceId}:member:${slackUserId}`, READ_FACTS_TTL_MS, () => transport.lookupMember(slackUserId))
        : transport.lookupMember(slackUserId));
      timezone = member.timezone;
      return member;
    },
    placementFacts: reading ? rememberedFacts(placementFacts, `${workspaceId}:${agent.id}:placement`) : placementFacts,
  });
  if (access !== 'allowed') return access === 'denied' ? CHAT_UNAVAILABLE : TRY_AGAIN;
  return {
    agent, person, authority, name: user.displayName ?? '', timezone, transport, secret,
    agentAvatarUrl: host.agentAvatar(agent),
    agentAvatarServed: sameOriginAgentAvatarUrl(agent, host.origin, agentAvatarInstallation(host.env)),
  };
}

export async function panel(host: WebChatRouteHost, request: WebChatPanelRequest): Promise<WebChatPanelResponse> {
  return await host.webChat.panel?.(request) ?? { ok: false, error: 'unsupported' };
}

/** The person's live conversation. A request that names another generation learns the live one's handle. */
export async function chatOf(host: WebChatRouteHost, viewer: Viewer, named?: unknown): Promise<Chat | Refusal> {
  const opened = await panel(host, { op: 'open', person: viewer.person });
  if (!opened.ok || opened.op !== 'open') return !opened.ok && opened.error === 'unsupported' ? CHAT_NOT_READY : TRY_AGAIN;
  const { conversation } = opened;
  const handle = await webChatHandle(viewer.secret, conversation.channelId);
  if (named !== undefined && named !== handle) return { status: 409, error: 'conversation_replaced', conversation: handle };
  return { ...viewer, conversation, handle, sealer: await webChatSealer(viewer.secret, conversation.channelId) };
}

/** The live generation's handle, for a request whose generation was replaced while it was served. */
export async function replaced(host: WebChatRouteHost, viewer: Viewer): Promise<Refusal> {
  const live = await chatOf(host, viewer);
  return refused(live) ? live : { status: 409, error: 'conversation_replaced', conversation: live.handle };
}

/** The live conversation's handle and revision, as an action's answer names them. */
export async function current(host: WebChatRouteHost, viewer: Viewer): Promise<object | Refusal> {
  const chat = await chatOf(host, viewer);
  return refused(chat) ? chat : { conversation: chat.handle, revision: chat.conversation.revision };
}
