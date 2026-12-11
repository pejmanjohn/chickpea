import type { SqlParam, StateDb } from '../state/state-db.ts';

/** Which live web conversations to retire: one generation, or every one of an Agent or of a member. */
export type RetiredWebConversations =
  | { workspaceId: string; channelId: string }
  | { agentId: string }
  | { membershipId: string };

/**
 * Retires live web conversations inside the caller's transaction: New chat,
 * the Agent's deletion or the member's removal. Each channel id is
 * tombstoned, which is kept and refuses every later write, and the
 * conversation the panel showed is deleted: its messages, its modal, its
 * status line and its triggers. The row that says whose generation it was
 * stays, with no text. A database that holds no web conversations has none
 * to retire.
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
    return db.run(
      `UPDATE web_chat_conversations
       SET retired_at = ?, updated_at = ?, open_modal_json = NULL, status_line_json = NULL
       WHERE ${where} AND retired_at IS NULL`,
      at,
      at,
      ...params,
    ).changes;
  } catch (error) {
    if (missingTable(error)) return 0;
    throw error;
  }
}

/**
 * True for a retired web conversation, read in the caller's transaction: a
 * late write names its channel id and is refused. A database that holds no
 * web conversations has retired none.
 */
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

/**
 * True for a live web conversation, read in the caller's transaction. A
 * database that holds no web conversations has no live one.
 */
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
