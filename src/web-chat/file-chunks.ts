import { bytesToBase64 } from '../security/base64url.ts';

/**
 * The limits on a web chat's files, and their bytes as they cross to the
 * web conversation store and are kept there: base64 text in bounded chunks,
 * because a state store binds text and numbers.
 */

/** The largest file a web chat keeps: `post_artifact`'s own limit. */
export const WEB_CHAT_FILE_MAX_BYTES = 8 * 1024 * 1024;
/** The most one conversation's files hold together. New chat frees it. */
export const WEB_CHAT_FILES_MAX_BYTES = 64 * 1024 * 1024;
/**
 * The most every conversation's files hold together in one state store. A
 * SQLite Durable Object holds 10 GB, and the store keeps base64, a third
 * more than is counted here: about 1.4 GB at this ceiling, which leaves
 * the rest to configuration, identity, turn jobs and every other record.
 */
export const WEB_CHAT_STORE_FILES_MAX_BYTES = 1024 * 1024 * 1024;
/** The bytes one stored chunk holds: under a Durable Object's 2 MB row limit once encoded. */
export const WEB_CHAT_FILE_CHUNK_BYTES = 512 * 1024;
/** The files one message shares at most, as one reply stages at most. */
export const WEB_CHAT_MESSAGE_MAX_FILES = 10;

/** A file's bytes as `stage_file` takes them. */
export function webChatFileChunks(bytes: Uint8Array): string[] {
  const chunks: string[] = [];
  for (let at = 0; at < bytes.byteLength; at += WEB_CHAT_FILE_CHUNK_BYTES) {
    chunks.push(bytesToBase64(bytes.subarray(at, at + WEB_CHAT_FILE_CHUNK_BYTES)));
  }
  return chunks;
}

/** The stored chunks decoded into one buffer of the file's recorded size, or nothing when they are not that size. */
export function webChatFileBytes(chunks: readonly string[], size: number): Uint8Array<ArrayBuffer> | undefined {
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    const binary = atob(chunk);
    if (at + binary.length > size) return undefined;
    for (let index = 0; index < binary.length; index += 1) bytes[at + index] = binary.charCodeAt(index);
    at += binary.length;
  }
  return at === size ? bytes : undefined;
}
