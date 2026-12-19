import { createHash } from 'node:crypto';
import { deploymentRoute } from '../slack/turn-payer.ts';
import { validAgentCredentialIncarnation } from './connection-credential-binding.ts';
import { holdSchedule } from './store.ts';
import { UnknownAgentError } from './errors.ts';
import { knownEngine, validPin, decodeFunding, type Store, type Choice, type AgentFunding } from './agent-funding-read.ts';
export type { AgentFunding, FundingEngine } from './agent-funding-read.ts';

export function readAgentFunding({ db }: Store, agentId: string, creator?: string): AgentFunding {
  const row = db.get(
    `SELECT a.credential_incarnation, a.creator_membership_id, a.agent_kind, a.revision,
            f.agent_id, f.credential_incarnation AS funding_incarnation,
            f.engine_id, f.model_pin, f.owner_membership_id, f.agent_revision, f.created_at, f.updated_at
       FROM config_agents a LEFT JOIN config_agent_funding f ON f.agent_id = a.id WHERE a.id = ?`,
    agentId,
  );
  if (!row || (creator !== undefined && (row.agent_kind !== 'user' || creator !== row.creator_membership_id))) throw new UnknownAgentError(agentId);
  // Include the incarnation so a deleted and recreated Agent cannot inherit a stale edit.
  const comparison = createHash('sha256').update(JSON.stringify([
    agentId, row.revision, row.credential_incarnation, row.agent_id, row.funding_incarnation, row.engine_id, row.model_pin,
    row.owner_membership_id, row.agent_revision, row.created_at, row.updated_at,
  ])).digest('hex');
  return decodeFunding(row, comparison);
}


export interface AgentFundingChange {
  agentId: string;
  /** From the authenticated workspace identity, never from the Agent definition. */
  actorMembershipId: string;
  expectedRevision: number;
  expectedComparison: string;
  choice: Choice;
}

export type AgentFundingResult =
  | { outcome: 'written'; revision: number; funding: AgentFunding }
  | { outcome: 'refused'; reason: 'forbidden' | 'conflict' | 'invalid' };

/** Both comparisons run under the store's synchronous write lock. Advancing the
 * Agent revision also catches a switch to engine and back between two edits. */
export function writeAgentFunding(store: Store, change: AgentFundingChange): AgentFundingResult {
  const { db } = store;
  const { agentId, actorMembershipId, expectedRevision, expectedComparison, choice } = change;
  return db.transaction(() => {
    const agent = db.get(
      'SELECT lifecycle, agent_kind, creator_membership_id, credential_incarnation, revision FROM config_agents WHERE id = ?',
      agentId,
    );
    if (!agent) throw new UnknownAgentError(agentId);
    if (agent.agent_kind !== 'user' || typeof actorMembershipId !== 'string' || !actorMembershipId.trim() ||
        agent.creator_membership_id !== actorMembershipId) {
      return { outcome: 'refused', reason: 'forbidden' };
    }
    const previous = readAgentFunding(store, agentId);
    if (agent.lifecycle === 'archived' || agent.revision !== expectedRevision || previous.comparison !== expectedComparison) {
      return { outcome: 'refused', reason: 'conflict' };
    }
    if (choice?.kind !== 'ordinary' && !(choice?.kind === 'engine' && deploymentRoute(undefined, agentId) &&
        knownEngine(choice.engine) && validPin(choice.engine, choice.modelPin) &&
        typeof agent.credential_incarnation === 'string' && validAgentCredentialIncarnation(agent.credential_incarnation))) {
      return { outcome: 'refused', reason: 'invalid' };
    }
    if (choice.kind !== previous.kind && !holdAgentSchedules(store, agentId, choice?.kind === 'ordinary')) {
      return { outcome: 'refused', reason: 'conflict' };
    }
    const revision = expectedRevision + 1;
    if (choice?.kind === 'ordinary') {
      if (previous.kind === 'ordinary') return { outcome: 'written', revision: expectedRevision, funding: previous };
      db.run('DELETE FROM config_agent_funding WHERE agent_id = ?', agentId);
    } else {
      const now = Date.now();
      db.run(
        `INSERT INTO config_agent_funding
           (agent_id, credential_incarnation, engine_id, model_pin, owner_membership_id, agent_revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           credential_incarnation = excluded.credential_incarnation,
           created_at = CASE WHEN config_agent_funding.credential_incarnation = excluded.credential_incarnation
                             THEN config_agent_funding.created_at ELSE excluded.created_at END,
           engine_id = excluded.engine_id, model_pin = excluded.model_pin,
           owner_membership_id = excluded.owner_membership_id, agent_revision = excluded.agent_revision,
           updated_at = excluded.updated_at`,
        agentId, String(agent.credential_incarnation), choice.engine, choice.modelPin, actorMembershipId, revision, now, now,
      );
    }
    db.run('UPDATE config_agents SET revision = ? WHERE id = ?', revision, agentId);
    return { outcome: 'written', revision, funding: readAgentFunding(store, agentId) };
  });
}

function holdAgentSchedules({ db }: Store, agentId: string, clearing: boolean): boolean {
  // A standalone config store can precede installation of the routine tables.
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'routines'")) return true;
  if (db.get(`SELECT 1 FROM config_agent_schedule_references s JOIN routine_runs r ON r.routine_id = s.schedule_id
              WHERE s.agent_id = ? AND r.status IN ('admitting', 'running') LIMIT 1`, agentId)) return false;
  const now = Date.now();
  for (const row of db.all('SELECT schedule_id FROM config_agent_schedule_references WHERE agent_id = ?', agentId)) {
    holdSchedule(db, String(row.schedule_id), now);
  }
  // Restore and authority repair can leave the reference paused as well.
  // Make Resume available again without ever starting the routine here.
  if (clearing) db.run(`UPDATE config_agent_schedule_references SET
      state = CASE WHEN connection_pause_account_ids_json = '[]' THEN 'active' ELSE 'needs_attention' END,
      revision = revision + 1, updated_at = ?
    WHERE agent_id = ? AND state = 'paused' AND schedule_id IN
      (SELECT id FROM routines WHERE state = 'paused' AND deleted_at IS NULL)`, now, agentId);
  return true;
}
