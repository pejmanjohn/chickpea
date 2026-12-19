import { createHash } from 'node:crypto';
import { validAgentCredentialIncarnation } from './connection-credential-binding.ts';
import { UnknownAgentError } from './errors.ts';
import type { ConfigStoreLogic } from './store.ts';

// Canonical pins only. Driver availability and catalog support belong to routing.
const modelPins = {
  'claude-code': /^anthropic\/claude-[a-z0-9]+(?:[.-][a-z0-9]+)*$/,
};
export type FundingEngine = keyof typeof modelPins;
export type Choice = { kind: 'ordinary' } | { kind: 'engine'; engine: FundingEngine; modelPin: string };

export type AgentFunding = {
  /** Opaque comparison value, including for an unreadable row. Never a grant. */
  comparison: string;
} & (
  | { kind: 'ordinary' }
  | { kind: 'unavailable'; creator?: string }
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

export type Store = Pick<ConfigStoreLogic, 'db'>;

export function knownEngine(value: unknown): value is FundingEngine {
  return typeof value === 'string' && Object.hasOwn(modelPins, value);
}

export function validPin(engine: FundingEngine, value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && modelPins[engine].test(value);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function readAgentFunding({ db }: Store, agentId: string, creator?: string, reply = false): AgentFunding {
  const row = db.get(
    `SELECT a.credential_incarnation, a.creator_membership_id, a.agent_kind, a.revision,
            f.agent_id, f.credential_incarnation AS funding_incarnation,
            f.engine_id, f.model_pin, f.owner_membership_id, f.agent_revision, f.created_at, f.updated_at
       ${reply ? 'FROM config_agent_funding f LEFT JOIN config_agents a ON a.id = f.agent_id WHERE f.agent_id = ?'
               : 'FROM config_agents a LEFT JOIN config_agent_funding f ON f.agent_id = a.id WHERE a.id = ?'}`,
    agentId,
  );
  if (reply && !row) return { kind: 'ordinary', comparison: '' };
  if (!row || (creator !== undefined && (row.agent_kind !== 'user' || creator !== row.creator_membership_id))) throw new UnknownAgentError(agentId);
  // Include the incarnation so a deleted and recreated Agent cannot inherit a stale edit.
  const comparison = reply ? '' : createHash('sha256').update(JSON.stringify([
    agentId, row.revision, row.credential_incarnation, row.agent_id, row.funding_incarnation, row.engine_id, row.model_pin,
    row.owner_membership_id, row.agent_revision, row.created_at, row.updated_at,
  ])).digest('hex');
  if (row.agent_id === null) return { kind: 'ordinary', comparison };
  if (typeof row.credential_incarnation !== 'string' || !validAgentCredentialIncarnation(row.credential_incarnation) ||
      row.funding_incarnation !== row.credential_incarnation ||
      row.agent_kind !== 'user' || !knownEngine(row.engine_id) || !validPin(row.engine_id, row.model_pin) ||
      typeof row.owner_membership_id !== 'string' || !row.owner_membership_id.trim() ||
      row.owner_membership_id !== row.creator_membership_id ||
      !positive(row.agent_revision) || !positive(row.revision) || row.agent_revision !== row.revision ||
      !positive(row.created_at) || !positive(row.updated_at) || row.updated_at < row.created_at) {
    return { kind: 'unavailable', comparison, ...(reply ? { creator: String(row.creator_membership_id ?? '') } : {}) };
  }
  return {
    kind: 'engine', comparison, engine: row.engine_id, modelPin: row.model_pin,
    ownerMembershipId: row.owner_membership_id, agentRevision: row.agent_revision,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
