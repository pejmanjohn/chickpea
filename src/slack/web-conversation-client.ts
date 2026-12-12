import { WebAPIPlatformError, type WebClient } from '@slack/web-api';

import type { WebChatMessage, WebChatRequest, WebChatResponse, WebChatStore } from '../web-chat/types.ts';
import { createDirectSlackTransportFromWebClient } from './transport/direct.ts';
import type { SlackTransport, SlackTransportMode } from './transport/types.ts';
import { webConversationIdsIn, webConversationRefusal } from './web-conversation-id.ts';

/** One generation of one web conversation, whose person the store names by this channel id. */
export interface WebConversationBinding {
  workspaceId: string;
  channelId: string;
  /** The bot the turn speaks as: the installation's, or the Agent app's own. */
  botUserId: string;
  store: WebChatStore;
  /** The real client that bot would use in a DM, for the reads on PASSED_THROUGH only. */
  slack: WebClient;
}

type Args = Record<string, unknown>;
type Answered = Extract<WebChatResponse, { ok: true }>;

/** One Slack method the client answers: the conversation a call names, and its answer when that is the bound one. */
interface Answer {
  names(args: Args): unknown;
  answer(binding: WebConversationBinding, args: Args): Promise<Args>;
}

/**
 * The reads a web turn may make of real Slack: those its requester could
 * make in a DM. The three `conversations` reads pass only for a real
 * conversation, which the reading tools have checked the requester may read.
 */
export const PASSED_THROUGH: ReadonlySet<string> = new Set([
  'users.info', 'users.profile.get', 'team.info', 'auth.test', 'bots.info',
  'usergroups.list', 'usergroups.users.list', 'emoji.list',
  'conversations.info', 'conversations.replies', 'conversations.history',
]);

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function refusal(error: string): WebAPIPlatformError {
  return new WebAPIPlatformError({ ok: false, error });
}

async function stored(binding: WebConversationBinding, request: Args & { op: WebChatRequest['op'] }): Promise<Answered> {
  const { workspaceId, channelId, botUserId } = binding;
  const response = await binding.store.execute({ workspaceId, channelId, botUserId, ...request } as WebChatRequest);
  if (!response.ok) throw refusal(response.error);
  return response;
}

function streamChunks(args: Args): unknown[] {
  return [
    ...(typeof args.markdown_text === 'string' ? [{ type: 'markdown_text', text: args.markdown_text }] : []),
    ...(Array.isArray(args.chunks) ? args.chunks : []),
  ];
}

function streamText(chunks: unknown[]): string {
  return chunks.map((chunk) => {
    const { type, text } = (chunk ?? {}) as { type?: unknown; text?: unknown };
    return type === 'markdown_text' && typeof text === 'string' ? text : '';
  }).join('');
}

function slackMessage(message: WebChatMessage, person?: string): Args {
  return {
    type: 'message',
    ts: message.ts,
    user: message.author,
    text: message.text,
    ...(message.threadTs || message.replyCount ? { thread_ts: message.threadTs ?? message.ts } : {}),
    ...(message.replyCount ? { reply_count: message.replyCount, latest_reply: message.latestReply } : {}),
    ...(message.blocks ? { blocks: message.blocks } : {}),
    // Only a person's uploads enter the DM attachment inventory.
    ...(message.files?.length ? { files: message.files.map(({ id, name, type, size }) => ({ ...(message.author === person ? { id } : {}), name, mimetype: type, size })) } : {}),
    ...(message.senderName ? { username: message.senderName } : {}),
    ...(message.clientMessageId ? { client_msg_id: message.clientMessageId } : {}),
    ...(message.reactions.length > 0
      ? { reactions: message.reactions.map(({ name, users }) => ({ name, users, count: users.length })) }
      : {}),
  };
}

function post(binding: WebConversationBinding, args: Args, extra: Args = {}): Promise<Answered> {
  return stored(binding, {
    op: 'post',
    clientMessageId: str(args.client_msg_id),
    threadTs: str(args.thread_ts),
    text: str(args.text) ?? str(args.markdown_text) ?? '',
    ...(args.mrkdwn === false ? { mrkdwn: false } : {}),
    ...(Array.isArray(args.blocks) ? { blocks: args.blocks } : {}),
    ...(Array.isArray(args.web_files) ? { fileIds: args.web_files } : {}),
    senderName: str(args.username),
    senderAvatar: str(args.icon_url) ?? str(args.icon_emoji),
    ...extra,
  });
}

async function appendStream(binding: WebConversationBinding, args: Args, stop?: Args): Promise<Args> {
  const chunks = streamChunks(args);
  const { message } = await stored(binding, { op: 'append_stream', ts: String(args.ts), text: streamText(chunks), chunks, stop });
  return { ok: true, channel: binding.channelId, ts: message!.ts, ...(stop ? { message: slackMessage(message!) } : {}) };
}

async function setStatus(binding: WebConversationBinding, method: string, args: Args): Promise<Args> {
  const { channel_id: _channel, thread_ts: _thread, ...status } = args;
  await stored(binding, { op: 'set_status', status: args.status === '' ? null : { method, ...status } });
  return { ok: true };
}

async function react(binding: WebConversationBinding, args: Args, remove = false): Promise<Args> {
  await stored(binding, { op: 'react', ts: String(args.timestamp), name: String(args.name), remove });
  return { ok: true };
}

async function page(binding: WebConversationBinding, args: Args, threadTs?: string): Promise<Args> {
  const { messages, nextCursor, conversation } = await stored(binding, {
    op: 'messages',
    threadTs,
    oldest: str(args.oldest),
    latest: str(args.latest),
    inclusive: args.inclusive === true,
    cursor: str(args.cursor),
    limit: typeof args.limit === 'number' ? args.limit : threadTs === undefined ? 100 : 1_000,
  });
  return {
    ok: true,
    messages: messages!.map((message) => slackMessage(message, conversation.slackUserId)),
    has_more: nextCursor !== undefined,
    ...(nextCursor ? { response_metadata: { next_cursor: nextCursor } } : {}),
  };
}

async function modal(binding: WebConversationBinding, view: unknown, request: Args & { op: 'open_modal' | 'push_modal' | 'update_modal' }): Promise<Args> {
  const { modal: opened } = await stored(binding, { ...request, view });
  return { ok: true, view: { ...(view as object), id: opened!.id, hash: opened!.hash } };
}

const channel = (args: Args) => args.channel;
const channelId = (args: Args) => args.channel_id;
/** A web trigger or view id starts with the channel id of the conversation that issued it. */
const issuer = (field: string) => (args: Args) => {
  const id = str(args[field]);
  const ids = id ? webConversationIdsIn(id) : [];
  return ids.length === 1 && id!.startsWith(`${ids[0]}.`) ? ids[0] : undefined;
};

/** What the web conversation client answers from the store, by Slack method. */
const ANSWERED = new Map<string, Answer>(Object.entries({
  'chat.postMessage': {
    names: channel,
    answer: async (binding, args) => {
      const { message } = await post(binding, args);
      return { ok: true, channel: binding.channelId, ts: message!.ts, message: slackMessage(message!) };
    },
  },
  'chat.postEphemeral': {
    names: channel,
    answer: async (binding, args) =>
      ({ ok: true, message_ts: (await post(binding, args, { ephemeralRecipient: String(args.user) })).message!.ts }),
  },
  'chat.update': {
    names: channel,
    answer: async (binding, args) => {
      const { message } = await stored(binding, {
        op: 'update',
        ts: String(args.ts),
        text: typeof args.text === 'string' ? args.text : str(args.markdown_text),
        ...(Array.isArray(args.blocks) ? { blocks: args.blocks } : {}),
      });
      return { ok: true, channel: binding.channelId, ts: message!.ts, text: message!.text, message: slackMessage(message!) };
    },
  },
  'chat.delete': {
    names: channel,
    answer: async (binding, args) =>
      ({ ok: true, channel: binding.channelId, ts: (await stored(binding, { op: 'delete', ts: String(args.ts) })).message!.ts }),
  },
  'chat.startStream': {
    names: channel,
    answer: async (binding, args) => {
      const chunks = streamChunks(args);
      const { message } = await post(binding, { ...args, text: streamText(chunks) }, { stream: chunks });
      return { ok: true, channel: binding.channelId, ts: message!.ts };
    },
  },
  'chat.appendStream': { names: channel, answer: (binding, args) => appendStream(binding, args) },
  'chat.stopStream': {
    names: channel,
    answer: (binding, args) => appendStream(binding, args, Array.isArray(args.blocks) ? { blocks: args.blocks } : {}),
  },
  'assistant.threads.setStatus': {
    names: channelId,
    answer: (binding, args) => setStatus(binding, 'assistant.threads.setStatus', args),
  },
  'assistant.threads.setTitle': {
    names: channelId,
    answer: (binding) => stored(binding, { op: 'describe' }).then(() => ({ ok: true })),
  },
  'agents.sessions.setStatus': {
    names: channelId,
    answer: (binding, args) => setStatus(binding, 'agents.sessions.setStatus', args),
  },
  'reactions.add': {
    names: channel,
    answer: (binding, args) => react(binding, args),
  },
  'reactions.remove': {
    names: channel,
    answer: (binding, args) => react(binding, args, true),
  },
  'reactions.get': {
    names: channel,
    answer: async (binding, args) => {
      const { message } = await stored(binding, { op: 'message', ts: String(args.timestamp) });
      return { ok: true, type: 'message', channel: binding.channelId, message: slackMessage(message!) };
    },
  },
  'conversations.replies': { names: channel, answer: (binding, args) => page(binding, args, String(args.ts)) },
  'conversations.history': { names: channel, answer: (binding, args) => page(binding, args) },
  'conversations.info': {
    names: channel,
    answer: async (binding) => {
      const { conversation } = await stored(binding, { op: 'describe' });
      return {
        ok: true,
        channel: {
          id: conversation.channelId,
          created: Math.floor(conversation.createdAt / 1_000),
          is_im: true,
          is_org_shared: false,
          is_archived: false,
          user: conversation.slackUserId,
        },
      };
    },
  },
  'conversations.members': {
    names: channel,
    answer: async (binding) => {
      const { conversation } = await stored(binding, { op: 'describe' });
      return { ok: true, members: [conversation.slackUserId, binding.botUserId], response_metadata: { next_cursor: '' } };
    },
  },
  'views.open': {
    names: issuer('trigger_id'),
    answer: (binding, args) => modal(binding, args.view, { op: 'open_modal', triggerId: String(args.trigger_id) }),
  },
  'views.push': {
    names: issuer('trigger_id'),
    answer: (binding, args) => modal(binding, args.view, { op: 'push_modal', triggerId: String(args.trigger_id) }),
  },
  'views.update': {
    names: issuer('view_id'),
    answer: (binding, args) => modal(binding, args.view, { op: 'update_modal', viewId: String(args.view_id), hash: str(args.hash) }),
  },
} satisfies Record<string, Answer>));

export const ANSWERED_METHODS: readonly string[] = [...ANSWERED.keys()];

/**
 * One Slack call of a web turn. The bound conversation's own methods are
 * answered from the store. An allowlisted read that names no web
 * conversation goes to real Slack, once the store answers that the bound
 * generation is live: a retired or never minted one reads nothing.
 * Everything else is refused before any request: every write, every file
 * call, and any call that names another web conversation. A call that
 * carries no web id is not allowed for that.
 */
async function call(binding: WebConversationBinding, method: string, args: Args = {}): Promise<Args> {
  const answered = ANSWERED.get(method);
  if (answered && answered.names(args) === binding.channelId) return answered.answer(binding, args);
  const named = webConversationRefusal(args);
  if (!named && PASSED_THROUGH.has(method)) {
    const real = method.split('.').reduce<unknown>((api, part) => (api as Args | undefined)?.[part], binding.slack);
    if (typeof real === 'function') {
      await stored(binding, { op: 'describe' });
      return real(args) as Promise<Args>;
    }
  }
  throw refusal(named ?? 'channel_not_found');
}

/** Keys a caller reads to inspect, await, serialize or rebind a value, none of them a Slack method. */
const NOT_METHODS: ReadonlySet<string> = new Set(['then', 'toJSON', 'toString', 'valueOf', 'bind', 'call', 'apply']);

/**
 * A Slack WebClient for one generation of one web conversation. Every method
 * path resolves to a call through `call`, so a method the SDK gains later is
 * refused, not sent. It holds no token.
 */
export function createWebConversationClient(binding: WebConversationBinding): WebClient {
  const method = (path: string): unknown => new Proxy(async (args?: Args) => call(binding, path, args), {
    get: (_target, property) => typeof property === 'string' && !NOT_METHODS.has(property) ? method(`${path}.${property}`) : undefined,
  });
  return new Proxy({}, {
    get(_target, property): unknown {
      if (typeof property !== 'string' || NOT_METHODS.has(property) || property === 'token') return undefined;
      if (property === 'apiCall') return async (name: string, args?: Args) => call(binding, String(name), args);
      return method(property);
    },
  }) as WebClient;
}

/** The transport over the same client, so it answers, passes and refuses by the same rules. */
export function createWebConversationTransport(client: WebClient, mode: SlackTransportMode): SlackTransport {
  return { ...createDirectSlackTransportFromWebClient(client), mode };
}
