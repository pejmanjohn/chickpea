import type { SqlParam, StateDb } from '../state/state-db.ts';

/**
 * Retires every live web conversation of one Agent or one member, inside the
 * caller's transaction: the Agent's deletion or the member's removal, so no
 * turn is admitted into one afterwards. Each retired channel id is
 * tombstoned for its purge. A database that holds no web conversations has
 * none to retire.
 */
export function retireWebConversationsOf(db: StateDb, of: { agentId: string } | { membershipId: string }, at: number): number {
  const [column, value]: [string, SqlParam] = 'agentId' in of ? ['agent_id', of.agentId] : ['membership_id', of.membershipId];
  try {
    db.run(
      `INSERT OR IGNORE INTO web_chat_tombstones (workspace_id, channel_id, retired_at)
       SELECT workspace_id, channel_id, ? FROM web_chat_conversations WHERE ${column} = ? AND retired_at IS NULL`,
      at,
      value,
    );
    return db.run(
      `UPDATE web_chat_conversations SET retired_at = ?, updated_at = ? WHERE ${column} = ? AND retired_at IS NULL`,
      at,
      at,
      value,
    ).changes;
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : '')) return 0;
    throw error;
  }
}
