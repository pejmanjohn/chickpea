import { IMAGE_MIME_TYPES, sniffFileKind } from '../files/magic.ts';
import { base64ToBytes, bytesToBase64 } from '../security/base64url.ts';
import type { SqlParam, StateDb } from '../state/state-db.ts';
import type { WebChatFileRef, WebChatStoredFile } from './types.ts';

/**
 * The files an Agent attaches in a web chat. Their bytes are conversation
 * content, kept in the installation's state store with the messages that
 * share them and deleted with them. A state store binds text and numbers, so
 * the bytes are kept and carried as base64 chunks.
 * See docs/design/agent-web-chat.md, "Files".
 */

/** The largest file a web chat keeps: `post_artifact`'s own limit. */
export const WEB_CHAT_FILE_MAX_BYTES = 8 * 1024 * 1024;
/** The most one conversation's files hold together. New chat frees it. */
export const WEB_CHAT_FILES_MAX_BYTES = 64 * 1024 * 1024;
/** The bytes one stored chunk holds: under a Durable Object's 2 MB row limit once encoded. */
export const WEB_CHAT_FILE_CHUNK_BYTES = 512 * 1024;
/** The files one message shares at most, as one reply stages at most. */
export const WEB_CHAT_MESSAGE_MAX_FILES = 10;
/** How long a staged file waits for its message. A turn ends long before; one that failed leaves it to this. */
const STAGED_TTL_MS = 24 * 60 * 60_000;
const NAME_LIMIT = 256;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const HERE = 'workspace_id = ? AND channel_id = ?';

type Here = { workspaceId: string; channelId: string };
export type WebChatFileRefusal = 'invalid_arguments' | 'file_too_large' | 'files_full';

/** The image types Admin shows in the panel. Every other file is a download. */
export function isWebChatImageType(type: string): boolean {
  return IMAGE_MIME_TYPES.has(type);
}

/** A file's bytes as `stage_file` takes them. */
export function webChatFileChunks(bytes: Uint8Array): string[] {
  const chunks: string[] = [];
  for (let at = 0; at < bytes.byteLength; at += WEB_CHAT_FILE_CHUNK_BYTES) {
    chunks.push(bytesToBase64(bytes.subarray(at, at + WEB_CHAT_FILE_CHUNK_BYTES)));
  }
  return chunks;
}

export function webChatFileBytes(chunks: readonly string[]): Uint8Array<ArrayBuffer> {
  const parts = chunks.map(base64ToBytes);
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.byteLength;
  }
  return bytes;
}

function decodedSize(chunk: string): number {
  return chunk.length / 4 * 3 - (chunk.endsWith('==') ? 2 : chunk.endsWith('=') ? 1 : 0);
}

/** The id starts with its conversation's, so the wire guard refuses any Slack request that carries one. */
function mintFileId(channelId: string): string {
  const random = crypto.getRandomValues(new Uint8Array(26));
  return `${channelId}.file.${Array.from(random, (byte) => 'abcdefghijklmnopqrstuvwxyz234567'[byte & 31]).join('')}`;
}

/** What the bytes are: an image's own type, read from its first bytes and never from its name. */
function typeOf(name: string, head: Uint8Array): string {
  const kind = sniffFileKind(name, head);
  if (kind.kind === 'image') return kind.mimeType;
  return kind.kind === 'pdf' ? 'application/pdf' : kind.kind === 'text' ? 'text/plain' : 'application/octet-stream';
}

function refOf(row: Record<string, unknown>): WebChatFileRef {
  return { id: String(row.file_id), name: String(row.name), type: String(row.type), size: Number(row.size) };
}

function remove(db: StateDb, where: string, ...params: SqlParam[]): void {
  db.run(
    `DELETE FROM web_chat_file_chunks WHERE (workspace_id, channel_id, file_id) IN
       (SELECT workspace_id, channel_id, file_id FROM web_chat_files WHERE ${where})`,
    ...params,
  );
  db.run(`DELETE FROM web_chat_files WHERE ${where}`, ...params);
}

/**
 * Keeps one file in a live conversation, inside the caller's transaction,
 * which has checked the generation live. A file no message came to share
 * within a day is dropped first, so a failed turn's file does not fill the
 * conversation for good.
 */
export function stageWebChatFile(
  db: StateDb, conversation: Here, file: { name: unknown; chunks: unknown }, at: number,
): WebChatFileRef | WebChatFileRefusal {
  const { workspaceId, channelId } = conversation;
  const name = typeof file.name === 'string' ? file.name.trim() : '';
  const chunks = Array.isArray(file.chunks) ? file.chunks as unknown[] : [];
  if (!name || name.length > NAME_LIMIT || CONTROL_CHARACTERS.test(name)) return 'invalid_arguments';
  let size = 0;
  for (const chunk of chunks) {
    if (typeof chunk !== 'string' || chunk === '' || !BASE64.test(chunk)) return 'invalid_arguments';
    if (decodedSize(chunk) > WEB_CHAT_FILE_CHUNK_BYTES) return 'invalid_arguments';
    size += decodedSize(chunk);
    if (size > WEB_CHAT_FILE_MAX_BYTES) return 'file_too_large';
  }
  if (size === 0) return 'invalid_arguments';
  remove(db, `${HERE} AND message_ts IS NULL AND created_at < ?`, workspaceId, channelId, at - STAGED_TTL_MS);
  const held = Number(db.get(`SELECT COALESCE(SUM(size), 0) AS held FROM web_chat_files WHERE ${HERE}`, workspaceId, channelId)?.held);
  if (held + size > WEB_CHAT_FILES_MAX_BYTES) return 'files_full';
  const ref: WebChatFileRef = { id: mintFileId(channelId), name, type: typeOf(name, base64ToBytes(chunks[0] as string).subarray(0, 4_096)), size };
  db.run(
    'INSERT INTO web_chat_files (workspace_id, channel_id, file_id, name, type, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    workspaceId, channelId, ref.id, ref.name, ref.type, ref.size, at,
  );
  for (const [seq, chunk] of chunks.entries()) {
    db.run(
      'INSERT INTO web_chat_file_chunks (workspace_id, channel_id, file_id, seq, bytes) VALUES (?, ?, ?, ?, ?)',
      workspaceId, channelId, ref.id, seq, chunk as string,
    );
  }
  return ref;
}

/**
 * The conversation's files among `fileIds`, now shared by the message at
 * `ts`. An id the conversation does not hold is left out: the reply is
 * delivered either way, as a Slack reply is when a file link is dead.
 */
export function shareWebChatFiles(db: StateDb, conversation: Here, fileIds: readonly unknown[], ts: string): WebChatFileRef[] {
  const { workspaceId, channelId } = conversation;
  const ids = [...new Set(fileIds.filter((id): id is string => typeof id === 'string'))].slice(0, WEB_CHAT_MESSAGE_MAX_FILES);
  return ids.flatMap((id) => {
    const row = db.get(`SELECT * FROM web_chat_files WHERE ${HERE} AND file_id = ?`, workspaceId, channelId, id);
    if (!row) return [];
    db.run(`UPDATE web_chat_files SET message_ts = ? WHERE ${HERE} AND file_id = ? AND message_ts IS NULL`, ts, workspaceId, channelId, id);
    return [refOf(row)];
  });
}

/** A deleted message's files go with it. */
export function deleteWebChatMessageFiles(db: StateDb, conversation: Here, ts: string): void {
  remove(db, `${HERE} AND message_ts = ?`, conversation.workspaceId, conversation.channelId, ts);
}

/** One file with its bytes, when a message `viewerSlackUserId` sees shares it. */
export function readWebChatFile(
  db: StateDb, conversation: Here, fileId: string, viewerSlackUserId: string,
): WebChatStoredFile | undefined {
  const { workspaceId, channelId } = conversation;
  const row = db.get(
    `SELECT f.* FROM web_chat_files f JOIN web_chat_messages m
       ON m.workspace_id = f.workspace_id AND m.channel_id = f.channel_id AND m.ts = f.message_ts
     WHERE f.workspace_id = ? AND f.channel_id = ? AND f.file_id = ? AND m.deleted_at IS NULL
       AND (m.ephemeral_recipient IS NULL OR m.ephemeral_recipient = ?)`,
    workspaceId, channelId, fileId, viewerSlackUserId,
  );
  if (!row) return undefined;
  const chunks = db.all(
    `SELECT bytes FROM web_chat_file_chunks WHERE ${HERE} AND file_id = ? ORDER BY seq`, workspaceId, channelId, fileId,
  ).map((chunk) => String(chunk.bytes));
  return { ...refOf(row), chunks };
}
