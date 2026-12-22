import {
  BROWSER_ACTION_INDEX_KEY,
  BROWSER_ACTION_KEY_PREFIX,
  BROWSER_ACTION_THREAD_KEY_PREFIX,
} from '../browser/actions.ts';
import {
  OAUTH_CONTINUATION_KEY_PREFIX,
  OAUTH_PROVIDER_STATE_KEY_PREFIX,
  OAUTH_RESUME_PENDING_KEY,
  oauthContinuationIdOfState,
} from '../connections/oauth-continuation.ts';
import { RUN_RECEIPT_KEY_PREFIXES } from '../slack/run-receipt-keys.ts';
import { OPEN_JOB_STATES } from '../slack/thread-runner-jobs.ts';
import type { SqlParam, StateDb } from './state-db.ts';

/**
 * One conversation, as its stores key it. A web conversation generation owns
 * its channel id outright, so its channel is the whole conversation: every
 * thread key, route, surface and presentation in it.
 */
export interface ConversationChannel {
  readonly workspaceId: string;
  readonly channelId: string;
}

/** One store's part of a conversation purge, over the database the store keeps its tables in. */
export interface ConversationPurge {
  /** The tables `purge` deletes the conversation's rows from. */
  readonly tables: readonly string[];
  /** The `app_settings` key families, by key prefix, that `purge` deletes the conversation's keys from. */
  readonly settingFamilies?: readonly string[];
  /** Deletes the conversation's rows and returns how many; runs inside the purge's transaction. */
  purge(db: StateDb, conversation: ConversationChannel): number;
  /** Whether the store still has work of the conversation to run, settle or clean up. */
  pending?(db: StateDb, conversation: ConversationChannel): boolean;
}

export type ConversationPurgeResult =
  | { readonly outcome: 'purged'; readonly rows: number }
  | { readonly outcome: 'pending'; readonly tables: readonly string[] };

/**
 * Delete every row `purges` keep for the conversation, in one transaction,
 * unless any of them still has its work pending: then nothing is deleted. A
 * repeat deletes nothing more.
 */
export function purgeSettledConversation(
  db: StateDb,
  purges: readonly ConversationPurge[],
  conversation: ConversationChannel,
): ConversationPurgeResult {
  return db.transaction(() => purgeSettledConversationInTransaction(db, purges, conversation));
}

/**
 * The same purge inside the caller's open transaction, which Node's database
 * cannot nest: a retirement and its purge commit together, and a throw
 * leaves the caller's transaction to roll back.
 */
export function purgeSettledConversationInTransaction(
  db: StateDb,
  purges: readonly ConversationPurge[],
  conversation: ConversationChannel,
): ConversationPurgeResult {
  for (const part of [conversation.workspaceId, conversation.channelId]) {
    if (part.length === 0 || part.includes(':')) {
      throw new Error('A conversation purge needs a workspace id and a channel id, neither empty nor holding ":".');
    }
  }
  const pending = purges.filter((store) => store.pending?.(db, conversation)).flatMap((store) => store.tables);
  if (pending.length > 0) return { outcome: 'pending', tables: pending };
  return { outcome: 'purged', rows: purges.reduce((rows, store) => rows + store.purge(db, conversation), 0) };
}

/** `column` starts with `prefix`, as an indexed range: the prefix with its last character incremented bounds it. */
function startsWith(column: string, prefix: string): { sql: string; params: SqlParam[] } {
  const end = `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`;
  return { sql: `${column} >= ? AND ${column} < ?`, params: [prefix, end] };
}

/**
 * `column` holds a thread key of the conversation's channel. A row whose key
 * is NULL is never matched. A turn row lacks one only when an older release
 * wrote it or its coordinates were invalid. Every web row must be keyed: step
 * 3 asserts a thread key where it writes a web turn.
 */
function threadKeyIn(column: string, conversation: ConversationChannel): { sql: string; params: SqlParam[] } {
  return startsWith(column, `${conversation.workspaceId}:${conversation.channelId}:`);
}

function channelRows(table: string): ConversationPurge {
  return {
    tables: [table],
    purge: (db, { workspaceId, channelId }) =>
      db.run(`DELETE FROM ${table} WHERE workspace_id = ? AND channel_id = ?`, workspaceId, channelId).changes,
  };
}

const agentSnapshots: ConversationPurge = {
  tables: ['agent_snapshots'],
  purge: (db, conversation) => {
    const thread = threadKeyIn('thread_key', conversation);
    return db.run(`DELETE FROM agent_snapshots WHERE ${thread.sql}`, ...thread.params).changes;
  },
};

function deleteSettings(db: StateDb, keys: readonly string[]): number {
  return db.run('DELETE FROM app_settings WHERE key IN (SELECT value FROM json_each(?))', JSON.stringify(keys)).changes;
}

/** Removes `ids` from the JSON array of ids at `key`, and counts the one row it rewrites. */
function dropFromIndex(db: StateDb, key: string, ids: ReadonlySet<string>): number {
  const raw = db.get('SELECT value FROM app_settings WHERE key = ?', key)?.value;
  if (typeof raw !== 'string') return 0;
  let members: unknown;
  try {
    members = JSON.parse(raw);
  } catch {
    return 0;
  }
  if (!Array.isArray(members) || !members.some((id) => ids.has(id))) return 0;
  return db.run(
    'UPDATE app_settings SET value = ? WHERE key = ?',
    JSON.stringify(members.filter((id) => !ids.has(id))),
    key,
  ).changes;
}

/** The records under `prefix` whose JSON names the conversation's workspace and channel. */
function recordsIn(
  db: StateDb,
  prefix: string,
  { workspaceId, channelId }: ConversationChannel,
): { keys: string[]; ids: Set<string> } {
  const record = startsWith('key', prefix);
  const rows = db.all(
    `SELECT key, json_extract(value, '$.id') AS id FROM app_settings WHERE ${record.sql} AND CASE WHEN json_valid(value)
       THEN json_extract(value, '$.workspaceId') = ? AND json_extract(value, '$.channelId') = ? END`,
    ...record.params,
    workspaceId,
    channelId,
  );
  return { keys: rows.map((row) => String(row.key)), ids: new Set(rows.map((row) => String(row.id))) };
}

function purgeRunReceipts(db: StateDb, conversation: ConversationChannel): number {
  const thread = threadKeyIn('thread_key', conversation);
  const receiptKeys = RUN_RECEIPT_KEY_PREFIXES
    .map(() => `SELECT ? || id FROM turn_jobs WHERE ${thread.sql}`)
    .join(' UNION ALL ');
  return db.run(
    `DELETE FROM app_settings WHERE key IN (${receiptKeys})`,
    ...RUN_RECEIPT_KEY_PREFIXES.flatMap((prefix) => [prefix, ...thread.params]),
  ).changes;
}

function purgeBrowserActions(db: StateDb, conversation: ConversationChannel): number {
  const { keys, ids } = recordsIn(db, BROWSER_ACTION_KEY_PREFIX, conversation);
  if (ids.size === 0) return 0;
  const pointer = startsWith('key', BROWSER_ACTION_THREAD_KEY_PREFIX);
  const pointers = db.all(
    `SELECT key FROM app_settings WHERE ${pointer.sql} AND value IN (SELECT value FROM json_each(?))`,
    ...pointer.params,
    JSON.stringify([...ids]),
  ).map((row) => String(row.key));
  return dropFromIndex(db, BROWSER_ACTION_INDEX_KEY, ids) + deleteSettings(db, [...keys, ...pointers]);
}

/**
 * Without its continuation and provider-state pointer, a sign-in still open
 * connects its account and resumes no turn.
 */
function purgeOAuthContinuations(db: StateDb, conversation: ConversationChannel): number {
  const { keys, ids } = recordsIn(db, OAUTH_CONTINUATION_KEY_PREFIX, conversation);
  if (ids.size === 0) return 0;
  const pointer = startsWith('key', OAUTH_PROVIDER_STATE_KEY_PREFIX);
  const pointers = db.all(`SELECT key, value FROM app_settings WHERE ${pointer.sql}`, ...pointer.params)
    .filter((row) => {
      const id = oauthContinuationIdOfState(String(row.value));
      return id !== undefined && ids.has(id);
    })
    .map((row) => String(row.key));
  return dropFromIndex(db, OAUTH_RESUME_PENDING_KEY, ids) + deleteSettings(db, [...keys, ...pointers]);
}

/**
 * The run receipts of the conversation's turns, the browser actions asked in
 * it (src/browser/actions.ts), and the sign-ins started from it
 * (src/connections/oauth-continuation.ts). Runs before `turnJobs`, whose rows
 * name the receipts.
 */
const appSettings: ConversationPurge = {
  tables: ['app_settings'],
  settingFamilies: [
    ...RUN_RECEIPT_KEY_PREFIXES,
    BROWSER_ACTION_KEY_PREFIX,
    BROWSER_ACTION_THREAD_KEY_PREFIX,
    BROWSER_ACTION_INDEX_KEY,
    OAUTH_CONTINUATION_KEY_PREFIX,
    OAUTH_PROVIDER_STATE_KEY_PREFIX,
    OAUTH_RESUME_PENDING_KEY,
  ],
  purge: (db, conversation) =>
    purgeRunReceipts(db, conversation) + purgeBrowserActions(db, conversation) +
    purgeOAuthContinuations(db, conversation),
};

const turnJobs: ConversationPurge = {
  tables: ['turn_jobs', 'slack_turn_inputs'],
  /**
   * A turn an executor may still run; one parked for recovery after its
   * dispatch started, which Flue may have admitted, until its run settles
   * (TurnJobStoreLogic.discard draws the same line); or one whose 👀 is still
   * to remove.
   */
  pending: (db, conversation) => {
    const thread = threadKeyIn('thread_key', conversation);
    return db.get(
      `SELECT 1 AS pending FROM turn_jobs WHERE ${thread.sql} AND (
         (delivered = 0 AND (status != 'recovery_required'
           OR (dispatch_started_at IS NOT NULL AND flue_settlement_json IS NULL)))
         OR (delivered = 1 AND progress_json LIKE '%"cleanup":"pending"%')
       ) LIMIT 1`,
      ...thread.params,
    ) !== undefined;
  },
  purge: (db, conversation) => {
    const thread = threadKeyIn('thread_key', conversation);
    return db.run(
      `DELETE FROM slack_turn_inputs WHERE turn_job_id IN (SELECT id FROM turn_jobs WHERE ${thread.sql})`,
      ...thread.params,
    ).changes +
      db.run(`DELETE FROM turn_jobs WHERE ${thread.sql}`, ...thread.params).changes;
  },
};

const presentations: ConversationPurge = {
  ...channelRows('slack_run_presentations'),
  /** A presentation stays marked for repair until its run's presentation settles. */
  pending: (db, { workspaceId, channelId }) => db.get(
    `SELECT 1 AS pending FROM slack_run_presentations
     WHERE workspace_id = ? AND channel_id = ? AND repair_required = 1 LIMIT 1`,
    workspaceId,
    channelId,
  ) !== undefined,
};

/** Receipts addressed to the conversation; a welcome's follow-on notices carry tool results' text. */
const RECEIPT_DESTINATION =
  "json_extract(destination_json, '$.workspaceId') = ? AND json_extract(destination_json, '$.channelId') = ?";

const receiptOutbox: ConversationPurge = {
  tables: ['management_receipt_outbox'],
  /** A receipt still to post: its delivery settles a row it claimed, which must still be there. */
  pending: (db, { workspaceId, channelId }) => db.get(
    `SELECT 1 AS pending FROM management_receipt_outbox
     WHERE ${RECEIPT_DESTINATION} AND status IN ('pending', 'delivering') LIMIT 1`,
    workspaceId,
    channelId,
  ) !== undefined,
  purge: (db, { workspaceId, channelId }) =>
    db.run(`DELETE FROM management_receipt_outbox WHERE ${RECEIPT_DESTINATION}`, workspaceId, channelId).changes,
};

const OPEN_RUNNER_STATES = [...OPEN_JOB_STATES].map((state) => `'${state}'`).join(', ');
const STOP_RUNNER_KEY = "json_extract(notice_json, '$.runnerKey')";

const runnerJobs: ConversationPurge = {
  tables: ['runner_jobs', 'runner_stops'],
  /** A job the runner's own retention keeps (ThreadRunnerJobStore.purge), or a stop it still owes. */
  pending: (db, conversation) => {
    const job = threadKeyIn('thread_key', conversation);
    const stop = threadKeyIn(STOP_RUNNER_KEY, conversation);
    return db.get(
      `SELECT 1 AS pending FROM runner_jobs WHERE ${job.sql} AND (
         state IN (${OPEN_RUNNER_STATES}) OR terminal_sync IS NOT NULL OR cleanup_at IS NOT NULL OR active_clear = 1
       )
       UNION ALL
       SELECT 1 FROM runner_stops WHERE ${stop.sql} AND (abort_state = 'owed' OR cascade_state = 'owed')
       LIMIT 1`,
      ...job.params,
      ...stop.params,
    ) !== undefined;
  },
  /** A stop that recorded only its ending has no notice, so it is found by its job. */
  purge: (db, conversation) => {
    const job = threadKeyIn('thread_key', conversation);
    const stop = threadKeyIn(STOP_RUNNER_KEY, conversation);
    return db.run(
      `DELETE FROM runner_stops WHERE ${stop.sql} OR id IN (SELECT id FROM runner_jobs WHERE ${job.sql})`,
      ...stop.params,
      ...job.params,
    ).changes +
      db.run(`DELETE FROM runner_jobs WHERE ${job.sql}`, ...job.params).changes;
  },
};

/**
 * The installation state store's purges, in the order they run.
 * tests/conversation-purge.test.ts fails on any table of the store, web
 * chat's own included, or any `app_settings` key family the code writes,
 * that is neither registered here nor exempted there with its reason.
 */
export const STATE_STORE_CONVERSATION_PURGES: readonly ConversationPurge[] = [
  agentSnapshots,
  channelRows('config_slack_public_context'),
  channelRows('config_slack_public_context_deletions'),
  channelRows('config_agent_thread_routes'),
  channelRows('ui_surfaces'),
  appSettings,
  turnJobs,
  presentations,
  receiptOutbox,
  channelRows('web_chat_messages'),
  channelRows('web_chat_conversations'),
  channelRows('web_chat_tombstones'),
  channelRows('web_chat_triggers'),
  channelRows('web_chat_files'),
  channelRows('web_chat_file_chunks'),
];

/** The same for a thread runner's own storage. */
export const THREAD_RUNNER_CONVERSATION_PURGES: readonly ConversationPurge[] = [runnerJobs, presentations];
