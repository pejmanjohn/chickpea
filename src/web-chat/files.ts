import { sniffFileKind } from '../files/magic.ts';
import { base64ToBytes } from '../security/base64url.ts';
import type { SqlParam, StateDb } from '../state/state-db.ts';
import {
  WEB_CHAT_FILE_CHUNK_BYTES, WEB_CHAT_FILE_MAX_BYTES, WEB_CHAT_FILES_MAX_BYTES, WEB_CHAT_MESSAGE_MAX_FILES,
  WEB_CHAT_STORE_FILES_MAX_BYTES,
} from './file-chunks.ts';
import { WEB_CHAT_STAGED_TTL_MS } from './file-sweep.ts';
import type { WebChatConversation, WebChatFileRef, WebChatResponse, WebChatStoredFile } from './types.ts';

/**
 * The files a person or Agent attaches in a web chat, as the web conversation store
 * keeps them. Their bytes are conversation content, kept in the
 * installation's state store with the messages that share them and deleted
 * with them. See docs/design/agent-web-chat.md, "Files".
 */

/** The files one state store keeps at most, however small, which bounds the rows a stage counts. */
export const WEB_CHAT_STORE_MAX_FILES = 10_000;
/**
 * What a file is charged beyond its bytes, in both sums: its row, its index
 * entries and its name in the message that shares it, and for each chunk
 * its row, its key and a last page partly filled.
 */
export const WEB_CHAT_FILE_OVERHEAD_BYTES = 4 * 1024;
export const WEB_CHAT_CHUNK_OVERHEAD_BYTES = 8 * 1024;

/** What a file of `size` bytes counts for against the conversation's limit and the store's. */
export function webChatFileCharge(size: number): number {
  return size + WEB_CHAT_FILE_OVERHEAD_BYTES + Math.ceil(size / WEB_CHAT_FILE_CHUNK_BYTES) * WEB_CHAT_CHUNK_OVERHEAD_BYTES;
}

const NAME_LIMIT = 256;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const HERE = 'workspace_id = ? AND channel_id = ?';
/** `webChatFileCharge` over stored rows. A file's chunks are all full but its last, so its size gives their number. */
const CHARGED = `COUNT(*) AS files, COALESCE(SUM(size + ${WEB_CHAT_FILE_OVERHEAD_BYTES}
  + ((size + ${WEB_CHAT_FILE_CHUNK_BYTES - 1}) / ${WEB_CHAT_FILE_CHUNK_BYTES}) * ${WEB_CHAT_CHUNK_OVERHEAD_BYTES}), 0) AS charged
  FROM web_chat_files`;

type Here = { workspaceId: string; channelId: string };
/**
 * `files_full` is the conversation's own limit, which New chat frees.
 * `store_files_full` is every conversation's together, in bytes or in files.
 */
export type WebChatFileRefusal = 'invalid_arguments' | 'file_too_large' | 'files_full' | 'store_files_full';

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
 * which has checked the generation live. The conversation's own files no
 * message came to share within a day are dropped first, so a failed turn's
 * file does not count against it; the periodic sweep (file-sweep.ts) drops
 * them in a conversation that stages nothing more.
 */
function stageWebChatFile(
  db: StateDb, conversation: Here, file: { name: unknown; chunks: unknown; uploadId?: string }, at: number,
): WebChatFileRef | WebChatFileRefusal {
  const { workspaceId, channelId } = conversation;
  const name = typeof file.name === 'string' ? file.name.trim() : '';
  const chunks = Array.isArray(file.chunks) ? file.chunks as unknown[] : [];
  if (!name || name.length > NAME_LIMIT || CONTROL_CHARACTERS.test(name)) return 'invalid_arguments';
  let size = 0;
  for (const [seq, chunk] of chunks.entries()) {
    if (typeof chunk !== 'string' || chunk === '' || !BASE64.test(chunk)) return 'invalid_arguments';
    const bytes = decodedSize(chunk);
    // Every chunk but the last is full, as webChatFileChunks cuts them, so a file's rows follow from its size.
    if (bytes > WEB_CHAT_FILE_CHUNK_BYTES || (seq < chunks.length - 1 && bytes < WEB_CHAT_FILE_CHUNK_BYTES)) return 'invalid_arguments';
    size += bytes;
    if (size > WEB_CHAT_FILE_MAX_BYTES) return 'file_too_large';
  }
  if (size === 0) return 'invalid_arguments';
  const charge = webChatFileCharge(size);
  remove(db, `${HERE} AND message_ts IS NULL AND created_at <= ?`, workspaceId, channelId, at - WEB_CHAT_STAGED_TTL_MS);
  // The host binds the retry id to the generation, send key, name and
  // bytes. A lost response must not charge this upload again.
  const id = file.uploadId ? `${channelId}.upload.${file.uploadId}` : mintFileId(channelId);
  if (file.uploadId) {
    const row = db.get(`SELECT * FROM web_chat_files WHERE ${HERE} AND file_id = ?`, workspaceId, channelId, id);
    if (row) return refOf(row);
  }
  const held = Number(db.get(`SELECT ${CHARGED} WHERE ${HERE}`, workspaceId, channelId)?.charged);
  if (held + charge > WEB_CHAT_FILES_MAX_BYTES) return 'files_full';
  const stored = db.get(`SELECT ${CHARGED}`);
  if (Number(stored?.files) >= WEB_CHAT_STORE_MAX_FILES || Number(stored?.charged) + charge > WEB_CHAT_STORE_FILES_MAX_BYTES) {
    return 'store_files_full';
  }
  const ref: WebChatFileRef = { id, name, type: typeOf(name, base64ToBytes(chunks[0] as string).subarray(0, 4_096)), size };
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

/** `stage_file` as the store answers it. */
export function keepWebChatFile(
  db: StateDb, conversation: WebChatConversation, file: { name: unknown; chunks: unknown; uploadId?: string }, at: number,
): WebChatResponse {
  const kept = stageWebChatFile(db, conversation, file, at);
  return typeof kept === 'string' ? { ok: false, error: kept } : { ok: true, conversation, file: kept };
}

/**
 * The conversation's files among `fileIds` that no message shares yet, now
 * shared by the message at `ts`. An id the conversation does not hold, or
 * that an earlier message shares, is left out: a file goes with one
 * message, and the reply is delivered either way, as a Slack reply is when
 * a file link is dead.
 */
export function shareWebChatFiles(db: StateDb, conversation: Here, fileIds: readonly unknown[], ts: string): WebChatFileRef[] {
  const { workspaceId, channelId } = conversation;
  const ids = [...new Set(fileIds.filter((id): id is string => typeof id === 'string'))].slice(0, WEB_CHAT_MESSAGE_MAX_FILES);
  return ids.flatMap((id) => {
    const row = db.get(`SELECT * FROM web_chat_files WHERE ${HERE} AND file_id = ? AND message_ts IS NULL`, workspaceId, channelId, id);
    if (!row) return [];
    db.run(`UPDATE web_chat_files SET message_ts = ? WHERE ${HERE} AND file_id = ?`, ts, workspaceId, channelId, id);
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
