import { createHash } from 'node:crypto';
import { deploymentRoute } from '../slack/turn-payer.ts';
import { validAgentCredentialIncarnation } from './connection-credential-binding.ts';
import type { ConfigStoreLogic } from './store.ts';
import { UnknownAgentError } from './errors.ts';
import { knownEngine, validPin, decodeFunding, type Store, type Choice, type AgentFunding } from './agent-funding-read.ts';
export type { AgentFunding, FundingEngine } from './agent-funding-read.ts';

export function readAgentFunding({ db }: Store, agentId: string, creator?: string,
  compareAtRevision?: number,
): AgentFunding {
  const row = db.get(
    `SELECT a.credential_incarnation, a.creator_membership_id, a.agent_kind, a.revision,
            f.agent_id, f.credential_incarnation AS funding_incarnation,
            f.disconnected, f.engine_id, f.model_pin, f.owner_membership_id, f.agent_revision, f.created_at, f.updated_at
       FROM config_agents a LEFT JOIN config_agent_funding f ON f.agent_id = a.id WHERE a.id = ?`,
    agentId,
  );
  if (!row || (creator !== undefined && (row.agent_kind !== 'user' || creator !== row.creator_membership_id))) throw new UnknownAgentError(agentId);
  // Include the incarnation so a deleted and recreated Agent cannot inherit a stale edit.
  // Early starts compare at the plan's revision. Only a funding write changes the row.
  const comparison = createHash('sha256').update(JSON.stringify([
    agentId, compareAtRevision ?? row.revision, row.credential_incarnation, row.agent_id, row.funding_incarnation,
    row.engine_id, row.model_pin, row.owner_membership_id, row.agent_revision, row.created_at, row.updated_at,
    ...(row.disconnected == null ? [] : [row.disconnected]),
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
export function writeAgentFunding(store: ConfigStoreLogic, change: AgentFundingChange): AgentFundingResult {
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
    const changed = choice.kind !== previous.kind || (choice.kind === 'engine' && previous.kind === 'engine' &&
      (choice.engine !== previous.engine || choice.modelPin !== previous.modelPin));
    if (!changed) return { outcome: 'written', revision: expectedRevision, funding: previous };
    const routines = store.routinesInTransaction();
    if (routines?.agentSchedulesBusy(agentId)) {
      return { outcome: 'refused', reason: 'conflict' };
    }
    const revision = expectedRevision + 1;
    if (choice?.kind === 'ordinary') {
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
           disconnected = CASE WHEN config_agent_funding.credential_incarnation = excluded.credential_incarnation
                                AND config_agent_funding.owner_membership_id = excluded.owner_membership_id
                                AND config_agent_funding.engine_id = excluded.engine_id
                               THEN config_agent_funding.disconnected END,
           engine_id = excluded.engine_id, model_pin = excluded.model_pin,
           owner_membership_id = excluded.owner_membership_id, agent_revision = excluded.agent_revision,
           updated_at = excluded.updated_at`,
        agentId, String(agent.credential_incarnation), choice.engine, choice.modelPin, actorMembershipId, revision, now, now,
      );
    }
    db.run('UPDATE config_agents SET revision = ? WHERE id = ?', revision, agentId);
    const funding = readAgentFunding(store, agentId);
    const at = Date.now();
    for (const ref of store.listAgentScheduleReferences(agentId)) {
      if (store.scheduleRoute(agentId, ref.runsAsMembershipId) === 'unavailable') {
        routines?.holdSchedule(ref.scheduleId, at);
        continue;
      }
      // Restore authority after takeover or repair. Only an explicit Resume can start the routine.
      if (ref.state === 'paused') db.run(`UPDATE config_agent_schedule_references SET
          state = CASE WHEN connection_pause_account_ids_json = '[]' THEN 'active' ELSE 'needs_attention' END,
          revision = revision + 1, updated_at = ? WHERE schedule_id = ?`, at, ref.scheduleId);
      routines?.changeScheduleFunding(ref.scheduleId, at);
    }
    return { outcome: 'written', revision, funding };
  });
}
