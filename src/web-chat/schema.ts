import { addColumnIfMissing } from '../state/schema-links.ts';
import { schemaInstallRequired, type StateDb } from '../state/state-db.ts';

/**
 * Additive only: a new table, index, or nullable or constant-default column.
 * One statement per entry, because Durable Object SQLite rejects
 * multi-statement exec strings. A generation's channel id is its
 * conversation: every row is found by it, and its retirement deletes by it.
 */
export const WEB_CHAT_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS web_chat_conversations (
    workspace_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    agent_id TEXT NOT NULL,
    membership_id TEXT NOT NULL,
    slack_user_id TEXT NOT NULL,
    root_ts TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    open_modal_json TEXT,
    status_line_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    retired_at INTEGER,
    PRIMARY KEY (workspace_id, channel_id)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_web_chat_conversations_live
    ON web_chat_conversations(workspace_id, membership_id, agent_id) WHERE retired_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS web_chat_messages (
    workspace_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    ts TEXT NOT NULL,
    thread_ts TEXT,
    revision INTEGER NOT NULL,
    author TEXT NOT NULL,
    ephemeral_recipient TEXT,
    sender_name TEXT,
    sender_avatar TEXT,
    text TEXT NOT NULL DEFAULT '',
    mrkdwn INTEGER,
    blocks_json TEXT,
    stream_chunks_json TEXT,
    stream_state TEXT,
    reactions_json TEXT,
    client_message_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    PRIMARY KEY (workspace_id, channel_id, ts)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_web_chat_messages_author_client_id
    ON web_chat_messages(workspace_id, channel_id, author, client_message_id)`,
  `CREATE INDEX IF NOT EXISTS idx_web_chat_messages_revision ON web_chat_messages(workspace_id, channel_id, revision)`,
  `CREATE TABLE IF NOT EXISTS web_chat_tombstones (
    workspace_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    retired_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, channel_id)
  )`,
  `CREATE TABLE IF NOT EXISTS web_chat_triggers (
    workspace_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    trigger_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, channel_id, trigger_id)
  )`,
  // The first answer a person's press, Stop or New chat got under its Idempotency-Key, empty while the
  // request that reserved the key runs. It holds no message text.
  `CREATE TABLE IF NOT EXISTS web_chat_answers (
    workspace_id TEXT NOT NULL,
    membership_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    action TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    answer_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, membership_id, agent_id, action, idempotency_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_chat_answers_created ON web_chat_answers(created_at)`,
  // A file the Agent attached. `message_ts` is the message that shares it, null until that message is posted.
  `CREATE TABLE IF NOT EXISTS web_chat_files (
    workspace_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    message_ts TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, channel_id, file_id)
  )`,
  // The files no message shares yet, oldest first, for the sweep that drops them after a day (file-sweep.ts).
  `CREATE INDEX IF NOT EXISTS idx_web_chat_files_unshared ON web_chat_files(created_at) WHERE message_ts IS NULL`,
  // What a stage sums: one conversation's sizes by a range of this index, and every file's by the index alone (files.ts).
  `CREATE INDEX IF NOT EXISTS idx_web_chat_files_usage ON web_chat_files(workspace_id, channel_id, size)`,
  // A file's bytes, in order, base64, each row at most WEB_CHAT_FILE_CHUNK_BYTES of them (src/web-chat/file-chunks.ts).
  `CREATE TABLE IF NOT EXISTS web_chat_file_chunks (
    workspace_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    bytes TEXT NOT NULL,
    PRIMARY KEY (workspace_id, channel_id, file_id, seq)
  )`,
];

/** The Agent's configuration revision a read last saw, and the conversation revision at which it was seen to change. */
const CONVERSATION_COLUMNS = ['agent_revision', 'agent_changed_revision'] as const;

export function installWebChatSchema(db: StateDb): void {
  if (!schemaInstallRequired(db)) return;
  for (const statement of WEB_CHAT_SCHEMA) db.exec(statement);
  for (const column of CONVERSATION_COLUMNS) addColumnIfMissing(db, 'web_chat_conversations', column, 'INTEGER');
  // A digest of the request the key was first used for, the request that holds its reservation, and what its action is bound to.
  for (const column of ['fingerprint', 'owner', 'target']) addColumnIfMissing(db, 'web_chat_answers', column, 'TEXT');
  // When a request took the reservation over. `created_at` stays the key's first reservation, which its day runs from.
  addColumnIfMissing(db, 'web_chat_answers', 'leased_at', 'INTEGER');
  // A person's send, as its message records it (WebSendRecord). It holds ids, never text.
  addColumnIfMissing(db, 'web_chat_messages', 'send_json', 'TEXT');
  // The files a message shares (WebChatFileRef): ids, names, types and sizes, never bytes.
  addColumnIfMissing(db, 'web_chat_messages', 'files_json', 'TEXT');
}
