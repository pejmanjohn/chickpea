/** The rows of a web conversation and of its messages, as the store reads them. */
import type { WebChatConversation, WebChatFileRef, WebChatMessage, WebChatModal, WebChatReaction } from './types.ts';

type Row = Record<string, unknown>;

export function parsed<T>(value: unknown): T | undefined {
  return typeof value === 'string' ? JSON.parse(value) as T : undefined;
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function optional<K extends string, V>(key: K, value: V | undefined | null): { [P in K]?: V } {
  return (value === undefined || value === null ? {} : { [key]: value }) as { [P in K]?: V };
}

export function conversationOf(row: Row): WebChatConversation {
  return {
    id: String(row.id),
    generation: Number(row.generation),
    workspaceId: String(row.workspace_id),
    agentId: String(row.agent_id),
    membershipId: String(row.membership_id),
    slackUserId: String(row.slack_user_id),
    channelId: String(row.channel_id),
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...optional('rootTs', text(row.root_ts)),
    ...optional('openModal', parsed<WebChatModal>(row.open_modal_json)),
    ...optional('statusLine', parsed<unknown>(row.status_line_json)),
    ...optional('retiredAt', row.retired_at === null ? undefined : Number(row.retired_at)),
  };
}

export function messageOf(row: Row): WebChatMessage {
  const chunks = parsed<unknown[]>(row.stream_chunks_json);
  return {
    ts: String(row.ts),
    revision: Number(row.revision),
    author: String(row.author),
    text: String(row.text),
    reactions: parsed<WebChatReaction[]>(row.reactions_json) ?? [],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.mrkdwn === 0 ? { mrkdwn: false as const } : {}),
    ...optional('threadTs', text(row.thread_ts)),
    ...optional('ephemeralRecipient', text(row.ephemeral_recipient)),
    ...optional('senderName', text(row.sender_name)),
    ...optional('senderAvatar', text(row.sender_avatar)),
    ...optional('blocks', parsed<unknown[]>(row.blocks_json)),
    ...optional('files', parsed<WebChatFileRef[]>(row.files_json)),
    ...optional('stream', chunks && { state: row.stream_state === 'stopped' ? 'stopped' as const : 'streaming' as const, chunks }),
    ...optional('clientMessageId', text(row.client_message_id)),
    ...optional('deletedAt', row.deleted_at === null || row.deleted_at === undefined ? undefined : Number(row.deleted_at)),
    ...(Number(row.reply_count) > 0 ? { replyCount: Number(row.reply_count), latestReply: String(row.latest_reply) } : {}),
  };
}
