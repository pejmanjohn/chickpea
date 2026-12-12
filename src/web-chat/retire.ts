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
 * modal, status line and triggers. The generation's row stays, with no text.
 * The Agent's or the member's first answers (web_chat_answers) go too, and
 * with a deleted Agent the configuration its web threads froze, in every
 * generation: nothing reads it once the tombstone is written.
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
    if ('agentId' in of) deleteWebThreadSnapshots(db, of.agentId);
    return retired;
  } catch (error) {
    if (missingTable(error)) return 0;
    throw error;
  }
}

/** The rows of `table` keyed by a thread of the web conversation `c`, by the key's workspace and channel. */
const inThreadOf = (table: string) =>
  `${table}.thread_key >= c.workspace_id || ':' || c.channel_id || ':' AND ${table}.thread_key < c.workspace_id || ':' || c.channel_id || ';'`;

function deleteWebThreadSnapshots(db: StateDb, agentId: string): void {
  try {
    db.run(
      `DELETE FROM agent_snapshots WHERE agent_id = ? AND EXISTS (
         SELECT 1 FROM web_chat_conversations c WHERE c.agent_id = ? AND ${inThreadOf('agent_snapshots')})`,
      agentId,
      agentId,
    );
  } catch (error) {
    if (!missingTable(error)) throw error;
  }
}

/**
 * The Agent's web conversations at work: live, with a turn in their thread
 * that has not ended (queued, dispatched or running), each as the key of that
 * thread and when the conversation last changed. The Agent's deletion waits
 * for them, in the transaction that would retire them, so a deleted Agent has
 * no turn still calling a model. A turn held for recovery is not at work: it
 * is checked against the retired generation before it runs again.
 */
export function webConversationsAtWork(db: StateDb, agentId: string): Array<{ threadKey: string; updatedAt: number }> {
  try {
    return db.all(
      `SELECT c.workspace_id, c.channel_id, c.root_ts, c.updated_at FROM web_chat_conversations c
       WHERE c.agent_id = ? AND c.retired_at IS NULL AND EXISTS (
         SELECT 1 FROM turn_jobs WHERE delivered = 0 AND status != 'recovery_required' AND ${inThreadOf('turn_jobs')})
       ORDER BY c.updated_at DESC, c.channel_id`,
      agentId,
    ).map((row) => ({
      threadKey: `${row.workspace_id}:${row.channel_id}:${row.root_ts ?? 'dm'}`,
      updatedAt: Number(row.updated_at),
    }));
  } catch (error) {
    if (missingTable(error)) return [];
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
