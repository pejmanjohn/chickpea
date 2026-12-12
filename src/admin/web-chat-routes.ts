/**
 * Admin's web chat routes under `/admin/api/agents/:agentId/chat`. Every
 * request is decided by the chat policy first (src/admin/web-chat-viewer.ts):
 * a signed-in person in a browser, who may edit the Agent and may DM it, on
 * an installation whose state store runs web turns. The browser names a
 * generation by an opaque handle and a message or control by a sealed name
 * (src/web-chat/handles.ts), and receives the display model, never a stored
 * payload. See docs/design/agent-web-chat.md.
 */
import type { Context } from 'hono';

import { withoutWebConversationIds } from '../slack/web-conversation-id.ts';
import {
  type DisplayNameLookup, type StoredSlackMessage, INLINE_IMAGE_TYPES, displayMessage, displayModal, mentionedIds,
} from '../web-chat/display-model.ts';
import { WEB_CHAT_FILE_CHUNK_BYTES, WEB_CHAT_FILE_MAX_BYTES, webChatFileBytes } from '../web-chat/file-chunks.ts';
import { webChatDigest, webChatHandle } from '../web-chat/handles.ts';
import { startNewWebChat, stopWebChatTurn } from '../web-chat/retirement.ts';
import { sendWebChatMessage } from '../web-chat/send.ts';
import type { WebChatAction, WebChatMessage, WebStopReservation } from '../web-chat/types.ts';
import { readIdempotencyKey, readJson } from './api-support.ts';
import { type Acted, type PickerDirectory, controlToken, modalDrawn, pickerDirectory, press } from './web-chat-press.ts';
import {
  type Chat, type Refusal, type Viewer, type WebChatRoute, type WebChatRouteHost,
  CHAT_NOT_READY, CHAT_UNAVAILABLE, INVALID_REQUEST, TRY_AGAIN, chatOf, panel, record, refused, remember, replaced, viewerOf,
} from './web-chat-viewer.ts';

export type { WebChatPress, WebChatRoute, WebChatRouteHost, WebChatSubmit, WebChatViewClosed } from './web-chat-viewer.ts';

const PAGE_SIZE = 50;
const MAX_TEXT_CHARS = 40_000;
/** How long a name Slack gave, or could not give, is reused. */
const NAME_TTL_MS = 60_000;
/** The names one response asks Slack for at most. A mention past them is drawn without its name. */
const MAX_NAMES = 50;
/** What a web conversation id reads as in anything the browser is sent. */
const CONVERSATION_ID_SHOWN = 'this chat';
/** How long a request waits for another with its Idempotency-Key to answer, and how often it looks. */
const PENDING_WAIT_MS = 2_000;
const PENDING_LOOK_MS = 100;

/**
 * Names as this viewer may see them. Slack is asked once a minute at most
 * for each, and for the workspace's groups together; a name Slack does not
 * give is not asked for again within the minute.
 */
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
    group: async (id) => (await remember(
      `${person.workspaceId}:groups`, NAME_TTL_MS, () => transport.listUserGroups({ includeDisabled: true }),
    )).find((group) => group.id === id)?.handle,
  };
  const mentioned = [...new Set(messages.flatMap((message) =>
    Object.entries(mentionedIds(message)).flatMap(([kind, ids]) => ids.map((id) => `${kind}:${id}`))))].slice(0, MAX_NAMES);
  const found = new Map<string, string | undefined>();
  await Promise.all(mentioned.map(async (mention) => {
    const kind = mention.slice(0, mention.indexOf(':')) as keyof typeof lookups;
    const lookup = () => lookups[kind](mention.slice(kind.length + 1)).catch(() => undefined);
    // A Channel's name depends on who asks; a person's does not, and the groups are remembered together.
    const key = `${person.workspaceId}:name:${kind === 'channel' ? person.slackUserId : ''}:${mention}`;
    found.set(mention, await (kind === 'group' ? lookup() : remember(key, NAME_TTL_MS, lookup)));
  }));
  return {
    user: (id) => found.get(`user:${id}`),
    channel: (id) => found.get(`channel:${id}`),
    group: (id) => found.get(`group:${id}`),
  };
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
    ...(message.files ? { files: message.files } : {}),
  };
}

/**
 * Seals each control's token, and takes any web conversation id out of the
 * text beside it: the id is a server-side name, whoever wrote it.
 */
async function finish(node: unknown, seal: (path: string, type: unknown) => Promise<string>): Promise<void> {
  if (Array.isArray(node)) {
    for (const [index, entry] of node.entries()) {
      if (typeof entry === 'string') node[index] = withoutWebConversationIds(entry, CONVERSATION_ID_SHOWN);
      else await finish(entry, seal);
    }
    return;
  }
  const fields = record(node);
  if (!fields) return;
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== 'string') await finish(value, seal);
    else fields[key] = key === 'token' ? await seal(value, fields.type) : withoutWebConversationIds(value, CONVERSATION_ID_SHOWN);
  }
}

/** What the pickers drawn in `blocks` offer this viewer, as the display model labels them. */
async function pickerLabels(blocks: unknown, directory: PickerDirectory): Promise<(kind: 'user' | 'channel') => string[]> {
  const drawn = JSON.stringify(blocks ?? []);
  const pickers = {
    user: drawn.includes('users_select"') ? await directory('user') : [],
    channel: drawn.includes('conversations_select"') ? await directory('channel') : [],
  };
  return (kind) => pickers[kind].map(({ label }) => label);
}

/** One message as the browser may see it, with its key, its revision and its controls' tokens. */
async function shown(
  host: WebChatRouteHost, chat: Chat, message: WebChatMessage, names: DisplayNameLookup, directory: PickerDirectory,
): Promise<object> {
  const { files, ...display } = displayMessage(storedOf(chat, message), {
    names,
    selfOrigin: host.origin,
    ...(chat.agentAvatarUrl && chat.agentAvatarServed
      ? { agentAvatar: { published: chat.agentAvatarUrl, served: chat.agentAvatarServed } }
      : {}),
    pickerOptions: await pickerLabels(message.blocks, directory),
  });
  await finish(display, (path, type) => controlToken(chat, message, path, type, directory));
  const own = message.author === chat.conversation.slackUserId;
  return {
    ...display,
    // A file's token opens only in this generation, which is this viewer's own.
    ...(files ? {
      files: await Promise.all(files.map(async (file) => ({
        ...file, name: withoutWebConversationIds(file.name, CONVERSATION_ID_SHOWN), token: await chat.sealer.seal('file', file.token),
      }))),
    } : {}),
    key: await chat.sealer.seal('message', message.ts),
    revision: message.revision,
    ...(own && message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}),
  };
}

/**
 * The open modal as the browser may see it. Its key and revision address a
 * submit or a dismiss as a message's address a press, `token` is its submit
 * control, and each field's token names what is entered in it. A view drawn
 * again, or opened again, has a new revision.
 */
async function shownModal(
  chat: Chat, modal: ReturnType<typeof modalDrawn>, names: DisplayNameLookup, directory: PickerDirectory,
): Promise<object> {
  const display = { ...displayModal(modal.view, { names, pickerOptions: await pickerLabels(modal.blocks, directory) }), token: 'submit' };
  await finish(display, (path, type) => controlToken(chat, modal, path, type, directory));
  return { ...display, key: await chat.sealer.seal('message', modal.ts), revision: modal.revision };
}

/** The working status as Slack's assistant thread shows it. An Agent Session's state is not a line to read. */
function statusText(line: unknown): string | null {
  const { method, status } = record(line) ?? {};
  return method === 'assistant.threads.setStatus' && typeof status === 'string' && status
    ? withoutWebConversationIds(status, CONVERSATION_ID_SHOWN)
    : null;
}

/**
 * A read. `incremental` for the panel's poll: one that named the live
 * generation by its handle, which only an earlier read gives, and a revision
 * that read could have seen, and got what changed since. Revision 0 is one
 * only while the conversation is still at it and so holds nothing. Any other
 * read may be the conversation's history. A revision with more than a page
 * of changes after it gets the latest page instead, as a first read does,
 * with `resync` set.
 */
async function readChat(c: Context, host: WebChatRouteHost, viewer: Viewer): Promise<{ body: object; incremental: boolean } | Refusal> {
  const named = c.req.query('conversation');
  const chat = await chatOf(host, viewer, named);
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
  const running = read.running === true;
  const live = read.messages.filter((message) => message.deletedAt === undefined);
  const modal = read.conversation.openModal && modalDrawn(read.conversation.openModal);
  const names = await namesFor(chat, [
    ...live.map((message) => storedOf(chat, message)), ...(modal ? [{ from: 'agent' as const, blocks: modal.blocks }] : []),
  ]);
  const directory = pickerDirectory(host, chat, false);
  return {
    incremental: named !== undefined && !read.resync && since !== undefined && since <= read.conversation.revision &&
      (since > 0 || read.conversation.revision === 0),
    body: {
      conversation: chat.handle,
      revision: read.conversation.revision,
      running,
      status: running ? statusText(read.conversation.statusLine) : null,
      messages: await Promise.all(live.map((message) => shown(host, chat, message, names, directory))),
      deleted: await Promise.all(read.messages.filter((message) => message.deletedAt !== undefined)
        .map((message) => chat.sealer.seal('message', message.ts))),
      olderCursor: read.older === undefined ? null : await chat.sealer.seal('cursor', read.older),
      modal: modal ? await shownModal(chat, modal, names, directory) : null,
      agentChanged: read.agentChanged,
      ...(read.resync ? { resync: true } : {}),
    },
  };
}

const FILE_NOT_FOUND: Refusal = { status: 404, error: 'file_not_found' };

/**
 * One file of the viewer's live conversation, by the token a read gave. A
 * token made in another conversation or an earlier generation does not open,
 * and a file no message the viewer sees shares is not found. The bytes are
 * always a download and never a document: only an image the panel may show
 * is served under its own type, and nothing is sniffed, scripted or cached.
 */
async function download(c: Context, host: WebChatRouteHost, viewer: Viewer): Promise<Response | Refusal> {
  const chat = await chatOf(host, viewer);
  if (refused(chat)) return chat;
  const fileId = await chat.sealer.open('file', c.req.param('token'));
  if (typeof fileId !== 'string') return FILE_NOT_FOUND;
  const { workspaceId, channelId } = chat.conversation;
  const read = await panel(host, { op: 'file', workspaceId, channelId, viewerSlackUserId: chat.person.slackUserId, fileId });
  if (!read.ok) return read.error === 'conversation_replaced' ? FILE_NOT_FOUND : TRY_AGAIN;
  if (read.op !== 'file' || !read.file) return FILE_NOT_FOUND;
  const { file } = read;
  const bytes = webChatFileBytes(file.chunks, file.size);
  if (!bytes) return FILE_NOT_FOUND;
  const name = withoutWebConversationIds(file.name, CONVERSATION_ID_SHOWN);
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`);
  return c.body(bytes, 200, {
    'Content-Type': INLINE_IMAGE_TYPES.includes(file.type) ? file.type : 'application/octet-stream',
    'Content-Length': String(bytes.byteLength),
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': 'sandbox',
    'Cache-Control': 'private, no-store',
  });
}

async function upload(c: Context, host: WebChatRouteHost, viewer: Viewer, body: Record<string, unknown>): Promise<object | Refusal> {
  const key = readIdempotencyKey(c);
  if (!key) return INVALID_REQUEST;
  const { conversation, name, chunks } = body;
  if (typeof conversation !== 'string' || typeof name !== 'string' || !name.isWellFormed() ||
      /[/\\]/.test(name) || !Array.isArray(chunks) || chunks.length > WEB_CHAT_FILE_MAX_BYTES / WEB_CHAT_FILE_CHUNK_BYTES ||
      !chunks.every((chunk) => typeof chunk === 'string' && chunk.length <= 4 * Math.ceil(WEB_CHAT_FILE_CHUNK_BYTES / 3))) return INVALID_REQUEST;
  const chat = await chatOf(host, viewer, conversation);
  if (refused(chat)) return chat;
  const { workspaceId, channelId } = chat.conversation;
  // Digest a chunk at a time so a full upload never needs a second large JSON string.
  const digests: string[] = [];
  for (const chunk of chunks) digests.push(await webChatDigest(chat.secret, chunk));
  const uploadId = (await webChatDigest(chat.secret, JSON.stringify(['upload', channelId, key, name, digests]))).slice(0, 32);
  const staged = await host.webChat.execute({
    op: 'upload', workspaceId, channelId, viewerSlackUserId: viewer.person.slackUserId,
    authority: viewer.authority, uploadId, name, chunks,
  });
  if (!staged.ok) {
    if (staged.error === 'authority_changed') return TRY_AGAIN;
    if (staged.error === 'channel_not_found') return replaced(host, viewer);
    return { status: 400, error: staged.error };
  }
  if (!staged.file) return TRY_AGAIN;
  return { upload: await chat.sealer.seal('upload', staged.file.id) };
}

async function send(c: Context, host: WebChatRouteHost, viewer: Viewer, body: Record<string, unknown>): Promise<object | Refusal> {
  if (typeof body.conversation !== 'string') return INVALID_REQUEST;
  const clientMessageId = c.req.header('idempotency-key')?.trim();
  const { text } = body;
  if (!clientMessageId || typeof text !== 'string' || (text.trim() === '' && body.upload === undefined) || text.length > MAX_TEXT_CHARS) {
    return { status: 400, error: 'invalid_message' };
  }
  const chat = await chatOf(host, viewer, body.conversation);
  if (refused(chat)) return chat;
  const fileId = await chat.sealer.open('upload', body.upload);
  if (body.upload !== undefined && typeof fileId !== 'string') return INVALID_REQUEST;
  const sent = await sendWebChatMessage({
    ...(typeof fileId === 'string' ? { fileId } : {}),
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

/**
 * `reservation` is the request's hold on its key, which the state store
 * binds a Stop to as it stops. `stopped` is what an earlier Stop under the
 * key was bound to: a repeat of it stops nothing.
 */
async function act(
  host: WebChatRouteHost, viewer: Viewer, chat: Chat, action: WebChatAction, body: Record<string, unknown>,
  reservation: WebStopReservation, stopped: string | undefined,
): Promise<Acted | Refusal> {
  const { stores } = host;
  const platformEnv = host.env ? { platformEnv: host.env } : {};
  if (action === 'press') return press(host, viewer, chat, body);
  if (action === 'stop') {
    const bound = stopped ??
      await stopWebChatTurn({ conversation: chat.conversation, reservation, stores, ...platformEnv }).catch(() => undefined);
    return bound ? { answer: { conversation: chat.handle, revision: chat.conversation.revision }, keep: true } : TRY_AGAIN;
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
  return next
    ? { answer: { conversation: await webChatHandle(viewer.secret, next.channelId), revision: next.revision }, keep: true }
    : replaced(host, viewer);
}

/**
 * A request as its Idempotency-Key is bound to it: the route and the body,
 * whatever order its fields came in, as a digest keyed by the installation's
 * secret. A body can hold a key typed into a modal, and the digest is stored.
 */
async function fingerprintOf(secret: string, action: WebChatAction, body: Record<string, unknown>): Promise<string> {
  const canonical = (value: unknown): unknown => Array.isArray(value)
    ? value.map(canonical)
    : record(value)
      ? Object.fromEntries(Object.entries(value as object).sort(([left], [right]) => left < right ? -1 : 1).map(([key, entry]) => [key, canonical(entry)]))
      : value;
  return webChatDigest(secret, JSON.stringify([action, canonical(body)]));
}

/**
 * A press, Stop or New chat, taken once per Idempotency-Key. The key is
 * reserved for this request, by its route, handle and payload, before
 * anything is done, and only the request that holds the reservation gives it
 * back or keeps an answer under it. A repeat of the same request gets the
 * first answer, whatever generation is live by then, and waits for it while
 * the first is still being served. The key with any other request, on any
 * of the three routes, is refused. An action that was refused took nothing:
 * it gives the key back and is decided again: a Stop that named a
 * generation that is not live keeps nothing under its key. The state store
 * binds a Stop's reservation to the turn it stopped, as it stops it, and a
 * repeat of the Stop stops nothing more.
 */
async function once(
  c: Context, host: WebChatRouteHost, viewer: Viewer, action: WebChatAction, body: Record<string, unknown>,
): Promise<object | Refusal> {
  const key = readIdempotencyKey(c);
  if (!key) return { status: 400, error: 'idempotency_key_required' };
  if (typeof body.conversation !== 'string') return INVALID_REQUEST;
  const kept = {
    op: 'answer' as const, person: viewer.person, action, key, fingerprint: await fingerprintOf(viewer.secret, action, body), owner: crypto.randomUUID(),
  };
  const waitUntil = Date.now() + PENDING_WAIT_MS;
  let stopped: string | undefined;
  for (;;) {
    const first = await panel(host, kept);
    if (!first.ok || first.op !== 'answer') return !first.ok && first.error === 'unsupported' ? CHAT_NOT_READY : TRY_AGAIN;
    if (first.state === 'answered') return JSON.parse(first.answer!) as object;
    if (first.state === 'mismatch') return { status: 409, error: 'idempotency_key_reused' };
    if (first.state === 'reserved') {
      stopped = first.target;
      break;
    }
    if (Date.now() >= waitUntil) return { status: 409, error: 'request_in_progress' };
    await new Promise((resolve) => setTimeout(resolve, PENDING_LOOK_MS));
  }
  const release = () => panel(host, { ...kept, release: true }).catch(() => undefined);
  let acted: Acted | Refusal;
  try {
    const chat = await chatOf(host, viewer, body.conversation);
    acted = refused(chat) ? chat : await act(host, viewer, chat, action, body, kept, stopped);
  } catch (error) {
    await release();
    throw error;
  }
  if (refused(acted) || !acted.keep) {
    await release();
    return refused(acted) ? acted : acted.answer;
  }
  // The action is taken whether or not its answer could be kept.
  const stored = await panel(host, { ...kept, answer: JSON.stringify(acted.answer) }).catch(() => undefined);
  return stored?.ok && stored.op === 'answer' && stored.answer !== undefined ? JSON.parse(stored.answer) as object : acted.answer;
}

/**
 * One chat request. The Chat button's check answers a missing Agent, one the
 * person may not chat with and an installation that is not ready alike. Every
 * request is recorded as it was decided: refused by the chat rule, or
 * permitted, except the panel's poll (readChat), which it makes about once a
 * second.
 */
export async function handleWebChatRoute(c: Context, host: WebChatRouteHost, route: WebChatRoute, agentId: string): Promise<Response> {
  c.header('Cache-Control', 'no-store');
  if (route === 'availability') {
    const viewer = await viewerOf(host, agentId, true).catch(() => TRY_AGAIN);
    await host.audit?.(viewer === CHAT_UNAVAILABLE ? 'denied' : 'success');
    return c.json({ available: !refused(viewer) });
  }
  const viewer = await viewerOf(host, agentId, route === 'read' || route === 'file');
  if (viewer === CHAT_UNAVAILABLE) await host.audit?.('denied');
  else if (refused(viewer) || route !== 'read') await host.audit?.('success');
  let answer: object | Refusal = viewer;
  if (!refused(viewer)) {
    if (route === 'file') {
      const served = await download(c, host, viewer);
      if (served instanceof Response) return served;
      answer = served;
    } else if (route === 'read') {
      const read = await readChat(c, host, viewer);
      if (refused(read) || !read.incremental) await host.audit?.('success');
      answer = refused(read) ? read : read.body;
    } else {
      const body = record(await readJson(c));
      answer = route === 'upload' ? await upload(c, host, viewer, body ?? {})
        : route === 'messages' ? await send(c, host, viewer, body ?? {})
        : body ? await once(c, host, viewer, route, body)
        : INVALID_REQUEST;
    }
  }
  if (!refused(answer)) return c.json(answer);
  const { status, ...body } = answer;
  return c.json(body, status);
}
