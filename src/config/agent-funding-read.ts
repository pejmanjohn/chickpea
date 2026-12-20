import { codexPair } from './codex-record.ts';
import { CLAUDE_CREDENTIAL_PREFIX, CODEX_STATE_PREFIX, codexKeys } from './engine-credential-keys.ts';
import { engineEnv } from './installation-admission.ts';
import { isQaTarget } from './qa-targets.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import type { PlatformEnv } from './state-backend.ts';
import { validAgentCredentialIncarnation } from './connection-credential-binding.ts';
import type { ConfigStoreLogic } from './store.ts';

import { pins, type NativeEngineId } from '../sandbox/native/engine-routes.ts';

// Synchronous state transactions have no request env.
let bindings: (() => PlatformEnv | undefined) | undefined;
export function bindTurnPayerEnv(read: () => PlatformEnv | undefined) {
  const prior = bindings;
  bindings = read;
  return () => { bindings = prior; };
}

export function boundPayerEnv() { return bindings?.(); }

export function operatorPays(env = boundPayerEnv()) {
  return env?.CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED === 'on' && claimedOperator(env);
}

export function codexOperatorEnabled(env: PlatformEnv | undefined) {
  return env?.CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED === 'on' && claimedOperator(env);
}

function claimedOperator(env: PlatformEnv) {
  return env.CHICKPEA_ENGINE_MEMBER_KEY_ID === undefined && isQaTarget(env.CHICKPEA_ENV_TARGET) &&
    typeof env.CHICKPEA_ENV_CLAIM_NONCE === 'string' && !!env.CHICKPEA_ENV_CLAIM_NONCE &&
    !deploymentServesManyInstallations(env);
}

export function codexMemberSelector(env: PlatformEnv | undefined) {
  const id = env?.CHICKPEA_ENGINE_MEMBER_KEY_ID;
  if (env && typeof id === 'string' && /^engine_[a-z0-9_]{1,57}$/.test(id) && !deploymentServesManyInstallations(env) &&
      env?.CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED === undefined &&
      env?.CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED === undefined && !Object.hasOwn(env, 'NATIVE_ENGINE_CODEX_AUTH')) return id;
}

// A standalone operator may pay only for an owner with no Codex records.
// Even an unreadable or unfinished sign-in reserves that owner's choice.
export function codexAvailable(db: Store['db'], owner: string, env = boundPayerEnv()) {
  if (engineEnv(db)) return false;
  try {
    const selector = codexMemberSelector(env);
    if (selector) return (codexPair(db, owner, selector)?.expiresAt ?? 0) > Date.now();
    if (!codexOperatorEnabled(env)) return false;
    // A start reserves the owner before the issuer returns the first seal.
    return !db.get(`SELECT 1 FROM app_encrypted_credential_revisions WHERE credential_key IN (?, ?, ?)
      UNION ALL SELECT 1 FROM app_settings WHERE key = ? LIMIT 1`, ...codexKeys(owner), CODEX_STATE_PREFIX + owner);
  } catch {
    return false;
  }
}

function connected(db: Store['db'], owner: string) {
  if (operatorPays(engineEnv(db))) return true;
  return !!db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_encrypted_credential_revisions'") &&
    !!db.get('SELECT 1 FROM app_encrypted_credential_revisions WHERE credential_key = ?', CLAUDE_CREDENTIAL_PREFIX + owner);
}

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
      /** The revision that selected this payer. Earlier builds also moved it on edits. */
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
  return row ? decodeFunding(db, row, '') : { kind: 'ordinary', comparison: '' };
}

export function decodeFunding(db: Store['db'], row: Record<string, unknown>, comparison: string): AgentFunding {
  if (row.agent_id === null) return { kind: 'ordinary', comparison };
  // Replace only the fixed prototype pin. Terra ranks first in
  // the bundled Codex catalog among models listed for Free, Go, Plus and Pro.
  const modelPin = row.engine_id === 'codex' && row.model_pin === oldCodexPin ? 'openai/gpt-6.1-terra' : row.model_pin;
  if (typeof row.credential_incarnation !== 'string' || !validAgentCredentialIncarnation(row.credential_incarnation) ||
      row.funding_incarnation !== row.credential_incarnation ||
      row.agent_kind !== 'user' || !knownEngine(row.engine_id) || !validPin(row.engine_id, modelPin) ||
      typeof row.owner_membership_id !== 'string' || !row.owner_membership_id.trim() ||
      row.owner_membership_id !== row.creator_membership_id ||
      (row.engine_id === 'claude-code' ? !connected(db, row.owner_membership_id) : !codexAvailable(db, row.owner_membership_id)) ||
      !positive(row.agent_revision) || !positive(row.revision) || row.agent_revision > row.revision ||
      !positive(row.created_at) || !positive(row.updated_at) || row.updated_at < row.created_at) {
    return { kind: 'unavailable', comparison, ...(!comparison ? { creator: String(row.creator_membership_id ?? '') } : {}) };
  }
  return {
    kind: 'engine', comparison, engine: row.engine_id, modelPin,
    ownerMembershipId: row.owner_membership_id, agentRevision: row.agent_revision,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
