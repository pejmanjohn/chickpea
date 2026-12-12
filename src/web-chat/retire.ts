import type { SqlParam, StateDb } from '../state/state-db.ts';

/** One generation, or every live one of an Agent or of a member. */
export type RetiredWebConversations =
  | { workspaceId: string; channelId: string }
  | { agentId: string }
  | { membershipId: string };

/**
 * Retires live web conversations inside the caller's transaction: New chat,
 * the Agent's deletion or the member's removal. Each channel id gets a
 * tombstone, which is kept, and the conversation is deleted: messages,
 * files, modal, status line and triggers. The generation's row stays, with no text.
 * The Agent's or the member's first answers (web_chat_answers) go too.
 */
export function retireWebConversationsOf(db: StateDb, of: RetiredWebConversations, at: number): number {
  const [where, params]: [string, SqlParam[]] = 'channelId' in of
    ? ['workspace_id = ? AND channel_id = ?', [of.workspaceId, of.channelId]]
    : 'agentId' in of ? ['agent_id = ?', [of.agentId]] : ['membership_id = ?', [of.membershipId]];
  const retiring = `SELECT workspace_id, channel_id FROM web_chat_conversations WHERE ${where} AND retired_at IS NULL`;
  try {
    db.run(
      `INSERT OR IGNORE INTO web_chat_tombstones (workspace_id, channel_id, retired_at)
       SELECT workspace_id, channel_id, ? FROM web_chat_conversations WHERE ${where} AND retired_at IS NULL`,
      at,
      ...params,
    );
    for (const table of ['web_chat_messages', 'web_chat_triggers']) {
      db.run(`DELETE FROM ${table} WHERE (workspace_id, channel_id) IN (${retiring})`, ...params);
    }
    // A store from before files has neither table and no file, and still retires the conversation.
    for (const table of ['web_chat_files', 'web_chat_file_chunks']) {
      try {
        db.run(`DELETE FROM ${table} WHERE (workspace_id, channel_id) IN (${retiring})`, ...params);
      } catch (error) {
        if (!missingTable(error)) throw error;
      }
    }
    const retired = db.run(
      `UPDATE web_chat_conversations
       SET retired_at = ?, updated_at = ?, open_modal_json = NULL, status_line_json = NULL
       WHERE ${where} AND retired_at IS NULL`,
      at,
      at,
      ...params,
    ).changes;
    // New chat keeps its answer for a retry; an Agent or a member that is gone has no retry to answer.
    if (!('channelId' in of)) db.run(`DELETE FROM web_chat_answers WHERE ${where}`, ...params);
    return retired;
  } catch (error) {
    if (missingTable(error)) return 0;
    throw error;
  }
}

/** True for a retired web conversation, whose late writes are refused. A database with no web conversations has none. */
export function webConversationIsRetired(db: StateDb, workspaceId: string, channelId: string): boolean {
  try {
    return Boolean(db.get(
      'SELECT 1 AS retired FROM web_chat_tombstones WHERE workspace_id = ? AND channel_id = ?', workspaceId, channelId,
    ));
  } catch (error) {
    if (missingTable(error)) return false;
    throw error;
  }
}

/** True for a live web conversation. A database with no web conversations has none. */
export function webConversationIsLive(db: StateDb, workspaceId: string, channelId: string): boolean {
  try {
    return Boolean(db.get(
      'SELECT 1 AS live FROM web_chat_conversations WHERE workspace_id = ? AND channel_id = ? AND retired_at IS NULL',
      workspaceId,
      channelId,
    ));
  } catch (error) {
    if (missingTable(error)) return false;
    throw error;
  }
}

function missingTable(error: unknown): boolean {
  return /no such table/i.test(error instanceof Error ? error.message : '');
}
