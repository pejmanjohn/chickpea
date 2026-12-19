import { validAgentCredentialIncarnation } from './connection-credential-binding.ts';
import { UnknownAgentError } from './errors.ts';
import { knownEngine, validPin, readAgentFunding, type Store, type Choice, type AgentFunding } from './agent-funding-read.ts';
export { readAgentFunding, type AgentFunding, type FundingEngine } from './agent-funding-read.ts';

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
      'SELECT agent_kind, creator_membership_id, credential_incarnation, revision FROM config_agents WHERE id = ?',
      agentId,
    );
    if (!agent) throw new UnknownAgentError(agentId);
    if (agent.agent_kind !== 'user' || typeof actorMembershipId !== 'string' || !actorMembershipId.trim() ||
        agent.creator_membership_id !== actorMembershipId) {
      return { outcome: 'refused', reason: 'forbidden' };
    }
    const previous = readAgentFunding(store, agentId);
    if (agent.revision !== expectedRevision || previous.comparison !== expectedComparison) {
      return { outcome: 'refused', reason: 'conflict' };
    }
    const revision = expectedRevision + 1;
    if (choice?.kind === 'ordinary') {
      if (previous.kind === 'ordinary') return { outcome: 'written', revision: expectedRevision, funding: previous };
      db.run('DELETE FROM config_agent_funding WHERE agent_id = ?', agentId);
    } else if (choice?.kind === 'engine' && knownEngine(choice.engine) && validPin(choice.engine, choice.modelPin) &&
        typeof agent.credential_incarnation === 'string' && validAgentCredentialIncarnation(agent.credential_incarnation)) {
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
        agentId, agent.credential_incarnation, choice.engine, choice.modelPin, actorMembershipId, revision, now, now,
      );
    } else {
      return { outcome: 'refused', reason: 'invalid' };
    }
    db.run('UPDATE config_agents SET revision = ? WHERE id = ?', revision, agentId);
    return { outcome: 'written', revision, funding: readAgentFunding(store, agentId) };
  });
}
