import { createHash } from 'node:crypto';
import { validAgentCredentialIncarnation } from './connection-credential-binding.ts';
import { UnknownAgentError } from './errors.ts';
import type { ConfigStoreLogic } from './store.ts';

// Canonical pins only. Driver availability and catalog support belong to routing.
const modelPins = {
  'claude-code': /^anthropic\/claude-[a-z0-9]+(?:[.-][a-z0-9]+)*$/,
};
export type FundingEngine = keyof typeof modelPins;
type Choice = { kind: 'ordinary' } | { kind: 'engine'; engine: FundingEngine; modelPin: string };

export type AgentFunding = {
  /** Opaque comparison value, including for an unreadable row. Never a grant. */
  comparison: string;
} & (
  | { kind: 'ordinary' }
  | { kind: 'unavailable' }
  | {
      kind: 'engine';
      engine: FundingEngine;
      modelPin: string;
      ownerMembershipId: string;
      agentRevision: number;
      createdAt: number;
      updatedAt: number;
    }
);

type Store = Pick<ConfigStoreLogic, 'db'>;

function knownEngine(value: unknown): value is FundingEngine {
  return typeof value === 'string' && Object.hasOwn(modelPins, value);
}

function validPin(engine: FundingEngine, value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && modelPins[engine].test(value);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function readAgentFunding({ db }: Store, agentId: string): AgentFunding {
  const row = db.get(
    `SELECT a.credential_incarnation, a.creator_membership_id, a.agent_kind, a.revision,
            f.agent_id, f.credential_incarnation AS funding_incarnation,
            f.engine_id, f.model_pin, f.owner_membership_id, f.agent_revision, f.created_at, f.updated_at
       FROM config_agents a LEFT JOIN config_agent_funding f ON f.agent_id = a.id
      WHERE a.id = ?`,
    agentId,
  );
  if (!row) throw new UnknownAgentError(agentId);
  // Include the incarnation so a deleted and recreated Agent cannot inherit a stale edit.
  const comparison = createHash('sha256').update(JSON.stringify([
    agentId, row.credential_incarnation, row.agent_id, row.funding_incarnation, row.engine_id, row.model_pin,
    row.owner_membership_id, row.agent_revision, row.created_at, row.updated_at,
  ])).digest('hex');
  if (row.agent_id === null) return { kind: 'ordinary', comparison };
  if (typeof row.credential_incarnation !== 'string' || !validAgentCredentialIncarnation(row.credential_incarnation) ||
      row.funding_incarnation !== row.credential_incarnation ||
      row.agent_kind !== 'user' || !knownEngine(row.engine_id) || !validPin(row.engine_id, row.model_pin) ||
      typeof row.owner_membership_id !== 'string' || !row.owner_membership_id.trim() ||
      row.owner_membership_id !== row.creator_membership_id ||
      !positive(row.agent_revision) || !positive(row.revision) || row.agent_revision > row.revision ||
      !positive(row.created_at) || !positive(row.updated_at) || row.updated_at < row.created_at) {
    return { kind: 'unavailable', comparison };
  }
  return {
    kind: 'engine', comparison, engine: row.engine_id, modelPin: row.model_pin,
    ownerMembershipId: row.owner_membership_id, agentRevision: row.agent_revision,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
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
