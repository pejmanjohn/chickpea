import type { ResolvedAssignment } from '../config/types.ts';
import { antigravityModel } from '../config/whole-turn-selection.ts';
import type { StateDb } from '../state/state-db.ts';
import { validSlackTs, type NormalizedSlackTurn } from './types.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import { workspaceTurnRecovery } from './workspace-turn-host.ts';

// Only a person's ordinary typed send. New event shapes require a decision here.
const webSendFields = new Set([
  'workspaceId', 'channelId', 'channelType', 'eventId', 'messageTs', 'threadTs', 'sessionThreadTs', 'source',
  'contextMode', 'userId', 'actorMembershipId', 'speaker', 'text', 'requesterTimezone', 'activeWorkAtAdmission',
  'interactionIntent',
]);

type HeldMode = 'ledger_slack' | 'legacy_slack' | 'web';
type Reader = Pick<StateDb, 'get'>;

// A mention may have no channel type. Only accept a DM when the
// normalized source or Slack itself identifies it as one.
function ordinarySlack({ channelId, channelType, source }: NormalizedSlackTurn) {
  if (typeof channelId !== 'string' || !/^[CDG][A-Z0-9]+$/.test(channelId)) return false;
  if (channelId.startsWith('D')) {
    return (source === 'dm_message' && (channelType === 'im' || channelType === undefined)) ||
      (source === 'app_mention' && channelType === 'im');
  }
  if (source !== 'app_mention' && source !== 'agent_mention' && source !== 'implicit_thread_reply') return false;
  if (channelType === 'mpim') return channelId.startsWith('G');
  return channelType === undefined || channelType === 'channel' || channelType === 'group';
}

// Read the single retained job before choosing a store. A failed Web
// authorization must never turn into a second attempt as Slack.
function workspaceRow(db: Reader, runId: string, state: 'held' | 'runner') {
  if (!runId) return;
  const row = db.get(
    `SELECT id, evt_key, msg_key, message_ts, turn_json, assignment_json, execution_authority FROM turn_jobs
     WHERE id = (SELECT MIN(id) FROM turn_jobs WHERE run_id = ? HAVING COUNT(*) = 1)
       AND attempts = 1 AND delivered = 0
       AND status = ? AND recovery_reason IS ?
       AND (? = 'held' OR (execution_authority = 'legacy' AND executor = 'runner'))
       AND stop_json IS NULL AND fold_json IS NULL AND early_engine_json IS NULL
       AND runtime_plan_json IS NULL AND agent_instance_id IS NULL AND dispatch_started_at IS NULL
       AND dispatch_envelope_json IS NULL AND dispatch_receipt_json IS NULL AND flue_settlement_json IS NULL
       AND turn_envelope_json IS NULL AND observation_json IS NULL AND submission_id IS NULL`,
    runId, state === 'held' ? 'recovery_required' : 'pending', state === 'held' ? workspaceTurnRecovery : null, state,
  );
  if (!row) return;
  try {
    const turn = JSON.parse(String(row.turn_json)) as NormalizedSlackTurn;
    const assignment = JSON.parse(String(row.assignment_json)) as ResolvedAssignment;
    if (typeof assignment.workspaceTurnKey !== 'string' || !/^workspace_turn_v1_[0-9a-f]{40}$/.test(assignment.workspaceTurnKey) ||
        assignment.modelUnavailable !== true || assignment.modelCredential !== undefined ||
        assignment.modelRoute !== undefined || assignment.modelProblem !== undefined ||
        assignment.model !== antigravityModel || !assignment.agentId || assignment.agent?.id !== assignment.agentId ||
        !turn.workspaceId || !turn.channelId ||
        turn.workspaceId !== assignment.workspaceId || turn.channelId !== assignment.channelId) return;
    const authority = row.execution_authority;
    if (authority !== 'legacy' && authority !== 'ledger') return;
    const mode: HeldMode = isWebConversationId(turn.channelId) ? 'web' :
      authority === 'legacy' ? 'legacy_slack' : 'ledger_slack';
    if (mode === 'legacy_slack' && (!ordinarySlack(turn) || assignment.runtimeContract !== 'chickpea-v1' ||
        typeof turn.eventId !== 'string' || !turn.eventId || typeof turn.text !== 'string' || !turn.text.trim() ||
        row.message_ts !== turn.messageTs)) return;
    if (mode === 'web' && (
      authority !== 'legacy' ||
      turn.source !== 'dm_message' || turn.channelType !== 'im' || turn.speaker?.kind !== 'chickpea_as_agent' ||
      typeof turn.actorMembershipId !== 'string' || !turn.actorMembershipId || typeof turn.userId !== 'string' || !turn.userId ||
      typeof turn.text !== 'string' || !turn.text.trim() || typeof turn.eventId !== 'string' ||
      Object.keys(turn).some(key => !webSendFields.has(key)) || assignment.runtimeContract !== 'chickpea-v1' ||
      typeof assignment.agentId !== 'string' || !Number.isSafeInteger(assignment.agent.revision) ||
      assignment.interactionMode || assignment.threadGuest || assignment.inAgentAppDm ||
      !validSlackTs(turn.messageTs) || !validSlackTs(turn.threadTs) || row.message_ts !== turn.messageTs ||
      row.id !== row.msg_key || row.id !== `msg:${turn.channelId}:${turn.messageTs}` || row.evt_key !== `evt:${turn.eventId}`
    )) return;
    const job = { id: String(row.id), evtKey: String(row.evt_key), msgKey: String(row.msg_key), runId, turn, assignment };
    return { authority, mode, job };
  } catch {
    // Keep the original hold even if this release cannot decode the job.
    return;
  }
}

/** Only a confirmed runner may request its first invocation. An alarm
 * job, a handoff and a recovery hold are all different owners. */
export function readRunnerWorkspaceJob(db: Reader, runId: string) {
  const row = workspaceRow(db, runId, 'runner');
  if (!row || row.authority !== 'legacy' || row.mode === 'ledger_slack') return;
  // A later queued message can wait its turn. Only an actual fold changes
  // which messages this reservation would answer.
  if (db.get(
    `SELECT 1 FROM turn_jobs WHERE thread_key = (SELECT thread_key FROM turn_jobs WHERE id = ?)
       AND fold_json IS NOT NULL AND json_extract(fold_json, '$.headId') = ? LIMIT 1`,
    row.job.id, row.job.id,
  )) return;
  return { mode: row.mode, job: row.job };
}

/** Neither store can see a held job belonging to the other coordinator. */
export function readHeldWorkspaceJob(db: Reader, runId: string, mode: 'ledger_slack' | 'web') {
  const row = workspaceRow(db, runId, 'held');
  return row?.mode === mode ? row.job : undefined;
}

/** Match the original Work authority. Web Chat alone can release its
 * admitted send after checking access and the live conversation. */
export function heldWorkspaceSource(db: Reader, runId: string, authority: 'legacy' | 'ledger') {
  const row = workspaceRow(db, runId, 'held');
  if (!row || row.authority !== authority) return;
  return row.mode === 'web' ? { mode: row.mode } as const : { mode: row.mode, job: row.job } as const;
}
