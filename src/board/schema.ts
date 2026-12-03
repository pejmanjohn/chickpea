import { schemaInstallRequired, type StateDb } from '../state/state-db.ts';

/**
 * Additive only: a new table, index, or nullable or constant-default column.
 * One statement per entry, because Durable Object SQLite rejects
 * multi-statement exec strings.
 */
export const BOARD_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS board_tasks (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    workspace_id TEXT,
    channel_id TEXT,
    owner_membership_id TEXT,
    source_visibility TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'live',
    title TEXT NOT NULL,
    body TEXT,
    labels_json TEXT NOT NULL DEFAULT '{}',
    assignee_kind TEXT NOT NULL DEFAULT 'unassigned',
    assignee_id TEXT,
    depends_on_json TEXT NOT NULL DEFAULT '[]',
    slack_binding_json TEXT,
    state TEXT NOT NULL,
    claimed_by_json TEXT,
    claimed_at INTEGER,
    lease_expires_at INTEGER,
    input_expires_at INTEGER,
    progress_json TEXT,
    question_json TEXT,
    closed_by_json TEXT,
    closed_at INTEGER,
    outcome TEXT,
    reason TEXT,
    idempotency_key TEXT,
    created_by_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL,
    body_purged_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_board_tasks_idempotency
    ON board_tasks (organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_board_tasks_org_state
    ON board_tasks (organization_id, state, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_board_tasks_scope
    ON board_tasks (organization_id, scope_kind, channel_id, owner_membership_id, state)`,
  `CREATE INDEX IF NOT EXISTS idx_board_tasks_expiry
    ON board_tasks (state, lease_expires_at, input_expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_board_tasks_retention
    ON board_tasks (body_purged_at, last_activity_at)`,
  `CREATE TABLE IF NOT EXISTS board_messages (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES board_tasks(id) ON DELETE CASCADE,
    author_json TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT,
    data_json TEXT,
    idempotency_key TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_board_messages_task
    ON board_messages (task_id, created_at ASC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_board_messages_idempotency
    ON board_messages (task_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
  // A claim of the next task finds its key's earlier claim in one probe, however many tasks the organization has.
  `CREATE INDEX IF NOT EXISTS idx_board_messages_idempotency
    ON board_messages (idempotency_key) WHERE idempotency_key IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS board_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    organization_id TEXT NOT NULL,
    type TEXT NOT NULL,
    task_id TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    workspace_id TEXT,
    channel_id TEXT,
    owner_membership_id TEXT,
    actor_json TEXT NOT NULL,
    summary TEXT NOT NULL,
    detail_json TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_board_events_org_seq
    ON board_events (organization_id, seq ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_board_events_created_at
    ON board_events (created_at)`,
  `CREATE TABLE IF NOT EXISTS board_outbox (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES board_tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    payload_json TEXT,
    status TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    workspace_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    thread_ts TEXT NOT NULL,
    posted_message_ts TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    settled_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_board_outbox_idempotency
    ON board_outbox (task_id, idempotency_key)`,
  `CREATE INDEX IF NOT EXISTS idx_board_outbox_pending
    ON board_outbox (status, next_attempt_at)`,
];

/** Installs the board tables; a warm attach issues no statement at all. */
export function installBoardSchema(db: StateDb): void {
  if (!schemaInstallRequired(db)) return;
  for (const statement of BOARD_SCHEMA) db.exec(statement);
}
