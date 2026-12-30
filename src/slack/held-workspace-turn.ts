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

/**
 * Shared queue read for the installation's two stores. Slack uses ledger
 * authority. Only Web Chat's own store can match a legacy job to the live
 * person's admitted send. Neither read gives a runner a pending job.
 */
export function readHeldWorkspaceJob(db: Pick<StateDb, 'get'>, runId: string, authority: 'ledger' | 'legacy') {
  if (!runId) return;
  const row = db.get(
    `SELECT id, evt_key, msg_key, message_ts, turn_json, assignment_json FROM turn_jobs
     WHERE id = (SELECT MIN(id) FROM turn_jobs WHERE run_id = ? HAVING COUNT(*) = 1)
       AND execution_authority = ? AND attempts = 1 AND delivered = 0
       AND status = 'recovery_required' AND recovery_reason = ?
       AND stop_json IS NULL AND fold_json IS NULL AND early_engine_json IS NULL
       AND runtime_plan_json IS NULL AND agent_instance_id IS NULL AND dispatch_started_at IS NULL
       AND dispatch_envelope_json IS NULL AND dispatch_receipt_json IS NULL AND flue_settlement_json IS NULL
       AND turn_envelope_json IS NULL AND observation_json IS NULL AND submission_id IS NULL`,
    runId, authority, workspaceTurnRecovery,
  );
  if (!row) return;
  try {
    const turn = JSON.parse(String(row.turn_json)) as NormalizedSlackTurn;
    const assignment = JSON.parse(String(row.assignment_json)) as ResolvedAssignment;
    if (typeof assignment.workspaceTurnKey !== 'string' || !/^workspace_turn_v1_[0-9a-f]{40}$/.test(assignment.workspaceTurnKey) ||
        assignment.modelUnavailable !== true || assignment.modelCredential !== undefined ||
        assignment.modelRoute !== undefined || assignment.modelProblem !== undefined ||
        assignment.model !== antigravityModel || !assignment.agentId || assignment.agent?.id !== assignment.agentId ||
        !turn.workspaceId || !turn.channelId || isWebConversationId(turn.channelId) !== (authority === 'legacy') ||
        turn.workspaceId !== assignment.workspaceId || turn.channelId !== assignment.channelId) return;
    if (authority === 'legacy' && (
      turn.source !== 'dm_message' || turn.channelType !== 'im' || turn.speaker?.kind !== 'chickpea_as_agent' ||
      typeof turn.actorMembershipId !== 'string' || !turn.actorMembershipId || typeof turn.userId !== 'string' || !turn.userId ||
      typeof turn.text !== 'string' || !turn.text.trim() || typeof turn.eventId !== 'string' ||
      Object.keys(turn).some(key => !webSendFields.has(key)) || assignment.runtimeContract !== 'chickpea-v1' ||
      typeof assignment.agentId !== 'string' || !Number.isSafeInteger(assignment.agent.revision) ||
      assignment.interactionMode || assignment.threadGuest || assignment.inAgentAppDm ||
      !validSlackTs(turn.messageTs) || !validSlackTs(turn.threadTs) || row.message_ts !== turn.messageTs ||
      row.id !== row.msg_key || row.id !== `msg:${turn.channelId}:${turn.messageTs}` || row.evt_key !== `evt:${turn.eventId}`
    )) return;
    return { id: String(row.id), evtKey: String(row.evt_key), msgKey: String(row.msg_key), runId, turn, assignment };
  } catch {
    // Keep the original hold even if this release cannot decode the job.
    return;
  }
}
