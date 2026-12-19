import { validAgentCredentialIncarnation } from './connection-credential-binding.ts';
import type { ConfigStoreLogic } from './store.ts';

import { pins, type NativeEngineId } from '../sandbox/native/engine-routes.ts';

export type FundingEngine = NativeEngineId;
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
  return typeof value === 'string' && Object.hasOwn(pins, value);
}

const oldCodexPin = 'openai/gpt-5.5';

export function validPin(engine: FundingEngine, value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && value !== oldCodexPin && pins[engine].pattern.test(value);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function replyFunding({ db }: Store, agentId: string): AgentFunding {
  const row = db.get(
    `SELECT a.credential_incarnation, a.creator_membership_id, a.agent_kind, a.revision,
            f.agent_id, f.credential_incarnation AS funding_incarnation,
            f.engine_id, f.model_pin, f.owner_membership_id, f.agent_revision, f.created_at, f.updated_at
       FROM config_agent_funding f LEFT JOIN config_agents a ON a.id = f.agent_id WHERE f.agent_id = ?`,
    agentId,
  );
  return row ? decodeFunding(row, '') : { kind: 'ordinary', comparison: '' };
}

export function decodeFunding(row: Record<string, unknown>, comparison: string): AgentFunding {
  if (row.agent_id === null) return { kind: 'ordinary', comparison };
  // Replace only the fixed prototype pin. Terra ranks first in
  // the bundled Codex catalog among models listed for Free, Go, Plus and Pro.
  const modelPin = row.engine_id === 'codex' && row.model_pin === oldCodexPin ? 'openai/gpt-6.1-terra' : row.model_pin;
  if (typeof row.credential_incarnation !== 'string' || !validAgentCredentialIncarnation(row.credential_incarnation) ||
      row.funding_incarnation !== row.credential_incarnation ||
      row.agent_kind !== 'user' || !knownEngine(row.engine_id) || !validPin(row.engine_id, modelPin) ||
      typeof row.owner_membership_id !== 'string' || !row.owner_membership_id.trim() ||
      row.owner_membership_id !== row.creator_membership_id ||
      !positive(row.agent_revision) || !positive(row.revision) || row.agent_revision !== row.revision ||
      !positive(row.created_at) || !positive(row.updated_at) || row.updated_at < row.created_at) {
    return { kind: 'unavailable', comparison, ...(!comparison ? { creator: String(row.creator_membership_id ?? '') } : {}) };
  }
  return {
    kind: 'engine', comparison, engine: row.engine_id, modelPin,
    ownerMembershipId: row.owner_membership_id, agentRevision: row.agent_revision,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** The caller owns the transaction. The Agent definition keeps its own CAS. */
export function suspendFunding(db: Store['db'], id: string, membershipId: string): void {
  db.run(`UPDATE config_agent_funding SET agent_revision = agent_revision - 1
      WHERE agent_id = ? AND owner_membership_id <> ? AND agent_revision =
        (SELECT revision FROM config_agents WHERE id = ?)`, id, membershipId, id);
}
