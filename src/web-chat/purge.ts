import { slackAgentContinuityKey } from '../slack/thread-key.ts';
import { RETIRED_WEB_TURN_SETTLEMENT_DEADLINE_MS } from '../slack/web-conversation-support.ts';
import {
  type ConversationChannel,
  purgeSettledConversationInTransaction,
  STATE_STORE_CONVERSATION_PURGES,
} from '../state/conversation-purge.ts';
import type { StateDb } from '../state/state-db.ts';
import { opaqueId } from '../work/admission.ts';

/** The Flue instance that holds a conversation's transcript, as its binding names it. */
export interface WebTranscriptBinding {
  continuityKey: string;
  instanceId: string;
}

/**
 * One retired generation still to purge. `pending` while a turn of it may
 * still run or a receipt is being posted; `ready` once only its rows and its
 * transcripts are left.
 */
export interface RetiredWebConversation extends ConversationChannel {
  state: 'pending' | 'ready';
  transcripts: WebTranscriptBinding[];
}

/** What ends a retired generation's unsettled turns: TurnJobStoreLogic. */
export interface RetiredTurnEnder {
  endUnsettledWebTurns(startedBefore: number, threadKeyPrefix?: string): number;
}

/** Every retired generation whose rows are still here, oldest first. */
export function scanRetiredWebConversations(db: StateDb, turnJobs: RetiredTurnEnder, now: number): RetiredWebConversation[] {
  return db.all('SELECT workspace_id, channel_id FROM web_chat_tombstones ORDER BY retired_at, channel_id').map((row) => {
    const conversation = { workspaceId: String(row.workspace_id), channelId: String(row.channel_id) };
    return db.transaction(() => {
      releaseRetiredWork(db, turnJobs, conversation, now);
      return {
        ...conversation,
        state: holdsPurge(db, conversation) ? 'pending' as const : 'ready' as const,
        transcripts: transcriptBindings(db, conversation),
      };
    });
  });
}

/**
 * Purges one retired generation, in one transaction, once the transcripts
 * `erased` names are gone: the bindings that named them, then every row the
 * purge registry lists. Nothing is deleted while a turn may still run, while
 * the generation is live, or while a binding names a transcript that was not
 * erased.
 */
export function purgeRetiredWebConversation(
  db: StateDb,
  turnJobs: RetiredTurnEnder,
  conversation: ConversationChannel,
  erased: readonly string[],
  now: number,
): 'purged' | 'pending' {
  return db.transaction(() => {
    const retired = db.get(
      'SELECT 1 AS retired FROM web_chat_tombstones WHERE workspace_id = ? AND channel_id = ?',
      conversation.workspaceId,
      conversation.channelId,
    );
    if (!retired) return 'pending';
    releaseRetiredWork(db, turnJobs, conversation, now);
    if (holdsPurge(db, conversation)) return 'pending';
    const bindings = transcriptBindings(db, conversation);
    if (bindings.some(({ continuityKey }) => !erased.includes(continuityKey))) return 'pending';
    for (const { continuityKey } of bindings) {
      db.run('DELETE FROM slack_agent_bindings WHERE continuity_key = ?', continuityKey);
    }
    return purgeSettledConversationInTransaction(db, STATE_STORE_CONVERSATION_PURGES, conversation).outcome;
  });
}

function threadKeyPrefix({ workspaceId, channelId }: ConversationChannel): string {
  return `${workspaceId}:${channelId}:`;
}

const IN_CONVERSATION = 'substr(thread_key, 1, ?) = ?';

/**
 * What a retired generation no longer owes. Nothing can be written to it, so
 * a turn whose run has not settled within a turn's own time is ended, a
 * delivered turn's cleanup is closed, a settled run's presentation is no
 * longer repaired, and a receipt not yet posted is dropped.
 */
function releaseRetiredWork(db: StateDb, turnJobs: RetiredTurnEnder, conversation: ConversationChannel, now: number): void {
  const prefix = threadKeyPrefix(conversation);
  turnJobs.endUnsettledWebTurns(now - RETIRED_WEB_TURN_SETTLEMENT_DEADLINE_MS, prefix);
  db.run(
    `UPDATE turn_jobs SET progress_json = REPLACE(progress_json, '"cleanup":"pending"', '"cleanup":"done"')
     WHERE ${IN_CONVERSATION} AND delivered = 1`,
    prefix.length,
    prefix,
  );
  db.run(
    `UPDATE slack_run_presentations SET repair_required = 0
     WHERE workspace_id = ? AND channel_id = ? AND repair_required = 1
       AND turn_job_id NOT IN (SELECT id FROM turn_jobs WHERE ${IN_CONVERSATION} AND delivered = 0)`,
    conversation.workspaceId,
    conversation.channelId,
    prefix.length,
    prefix,
  );
  db.run(
    `DELETE FROM management_receipt_outbox
     WHERE json_extract(destination_json, '$.workspaceId') = ? AND json_extract(destination_json, '$.channelId') = ?
       AND status = 'pending'`,
    conversation.workspaceId,
    conversation.channelId,
  );
}

function holdsPurge(db: StateDb, conversation: ConversationChannel): boolean {
  return STATE_STORE_CONVERSATION_PURGES.some((store) => store.pending?.(db, conversation));
}

/** The bindings of the conversation's turns: each row's continuity key, as its Agent's instance is named. */
function transcriptBindings(db: StateDb, conversation: ConversationChannel): WebTranscriptBinding[] {
  const prefix = threadKeyPrefix(conversation);
  const keys = new Set<string>();
  for (const row of db.all(
    `SELECT turn_json, assignment_json FROM turn_jobs WHERE ${IN_CONVERSATION}`,
    prefix.length,
    prefix,
  )) {
    try {
      keys.add(opaqueId('agent', slackAgentContinuityKey(JSON.parse(String(row.turn_json)), JSON.parse(String(row.assignment_json)))));
    } catch {
      // A row this release cannot read names no transcript it can find.
    }
  }
  return [...keys].flatMap((continuityKey) => {
    const binding = db.get('SELECT instance_id FROM slack_agent_bindings WHERE continuity_key = ?', continuityKey);
    return binding ? [{ continuityKey, instanceId: String(binding.instance_id) }] : [];
  });
}
