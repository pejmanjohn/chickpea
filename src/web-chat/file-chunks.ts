import { base64ToBytes, bytesToBase64 } from '../security/base64url.ts';

/**
 * The limits on a web chat's files, and their bytes as they cross to the
 * web conversation store and are kept there: base64 text in bounded chunks,
 * because a state store binds text and numbers.
 */

/** The largest file a web chat keeps: `post_artifact`'s own limit. */
export const WEB_CHAT_FILE_MAX_BYTES = 8 * 1024 * 1024;
/** The most one conversation's files hold together. New chat frees it. */
export const WEB_CHAT_FILES_MAX_BYTES = 64 * 1024 * 1024;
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
