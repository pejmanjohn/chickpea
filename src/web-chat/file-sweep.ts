import type { StateDb } from '../state/state-db.ts';

/**
 * The periodic sweep of files no message came to share: a failed turn's, a
 * discarded receipt's, a replayed turn's first copy. It runs with the state
 * store's other maintenance, on Cloudflare in the state Durable Object
 * (maintainWork) and on Node among the scheduled duties, so a conversation
 * that never stages again loses them too. It imports nothing, so the state
 * Durable Object loads it without the web chat store.
 */

/** How long a staged file waits for its message. A turn ends long before. */
export const WEB_CHAT_STAGED_TTL_MS = 24 * 60 * 60_000;
/** The files one sweep deletes at most: 16 chunk rows each at the largest. */
export const WEB_CHAT_SWEEP_FILES = 25;

/**
 * Deletes the oldest unshared files staged more than a day before `at`,
 * with their bytes, in one transaction, and answers how many went. A shared
 * file and a recent one stay. A database with no web chat tables has none.
 */
export function sweepUnsharedWebChatFiles(db: StateDb, at: number, limit = WEB_CHAT_SWEEP_FILES): number {
  try {
    return db.transaction(() => {
      const expired = db.all(
        `SELECT workspace_id, channel_id, file_id FROM web_chat_files
         WHERE message_ts IS NULL AND created_at < ? ORDER BY created_at LIMIT ?`,
        at - WEB_CHAT_STAGED_TTL_MS, limit,
      );
      for (const { workspace_id: workspaceId, channel_id: channelId, file_id: fileId } of expired) {
        const file = [String(workspaceId), String(channelId), String(fileId)];
        db.run('DELETE FROM web_chat_file_chunks WHERE workspace_id = ? AND channel_id = ? AND file_id = ?', ...file);
        db.run('DELETE FROM web_chat_files WHERE workspace_id = ? AND channel_id = ? AND file_id = ? AND message_ts IS NULL', ...file);
      }
      return expired.length;
    });
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : '')) return 0;
    throw error;
  }
}
