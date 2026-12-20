import { deploymentServesManyInstallations } from './installation-scope.ts';
import { engineEnrolled, engineEnv } from './installation-admission.ts';
import { clearCodexConnection } from './codex-connection.ts';
import { codexPair } from './codex-record.ts';
import { codexMemberSelector, codexOperatorEnabled, operatorPays } from './agent-funding-read.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import { rejectionId } from '../sandbox/native/engine-rejection.ts';
import type { EngineMember } from '../sandbox/native/engine-contract.ts';
import { CLAUDE_CREDENTIAL_PREFIX, engineCredentialContext, engineInstallation } from './engine-credential.ts';
import { authorizeEngineStart, checkEngineAuthority, type EngineStart, type EngineDecision, type ScopedEngineDecision } from './engine-authority.ts';
import type { PlatformEnv } from './state-backend.ts';

function read(stores: TagStateStores, env: PlatformEnv | undefined, membershipId: string): EngineMember | undefined {
  if (!engineEnrolled(env, { engine: 'claude-code', ownerMembershipId: membershipId })) throw new Error('invalid_engine_credential');
  const row = stores.settings.getEncryptedCredentialRevision(CLAUDE_CREDENTIAL_PREFIX + membershipId);
  if (!row) return;
  const installationId = engineInstallation(stores, env);
  if (!installationId) throw new Error('invalid_engine_credential');
  const scope = { engine: 'claude-code' as const, installationId, membershipId };
  engineCredentialContext(scope, row);
  const { contextId, revision, envelope } = row;
  return { scope, contextId, revision, envelope, authorizedAt: Date.now() };
}

function codex(stores: TagStateStores, env: PlatformEnv | undefined, membershipId: string): Extract<EngineMember, { expiresAt: number }> | undefined {
  const selector = codexMemberSelector(env);
  if (!selector || engineEnv(stores.config.db)) return;
  const pair = codexPair(stores.config.db, membershipId, selector);
  const installationId = pair && engineInstallation(stores, env);
  if (!pair || !installationId) return;
  const { contextId, revision, envelope } = pair.access;
  return { scope: { engine: 'codex', installationId, membershipId }, contextId, revision, envelope,
    authorizedAt: Date.now(), expiresAt: pair.expiresAt };
}

function payer(stores: TagStateStores, env: PlatformEnv | undefined, owner: string, engine: 'codex' | 'claude-code') {
  if (engine === 'codex') {
    if (codexOperatorEnabled(env)) return;
    const member = codex(stores, env, owner);
    if (!member) return false;
    if (member.expiresAt <= member.authorizedAt) {
      clearCodexConnection(stores.config.db, stores.settings, owner);
      return false;
    }
    return member;
  }
  const member = read(stores, env, owner);
  if (!member && !operatorPays(env)) throw new Error('invalid_engine_credential');
  return member;
}

// Called inside the same transaction, only for the creator of a staged Codex plan.
function retireExpired(stores: TagStateStores, env: PlatformEnv | undefined) {
  return (owner: string) => {
    const current = codex(stores, env, owner);
    if (current && current.expiresAt <= Date.now()) {
      clearCodexConnection(stores.config.db, stores.settings, owner);
    }
  };
}

function sourceReader(stores: TagStateStores, env: PlatformEnv | undefined) {
  let member: EngineMember | undefined;
  return {
    read(owner: string, engine: 'codex' | 'claude-code') {
      const current = payer(stores, env, owner, engine);
      if (current === false) return false;
      member = current;
      return true;
    },
    get member() { return member; },
  };
}

type Subject = Parameters<typeof checkEngineAuthority>[1];
export function authorizeEngineSource(stores: TagStateStores, env: PlatformEnv | undefined, subject: Subject): EngineDecision;
export function authorizeEngineSource(stores: TagStateStores, env: PlatformEnv | undefined, subject: Subject, scoped: boolean): ScopedEngineDecision;
export function authorizeEngineSource(stores: TagStateStores, env: PlatformEnv | undefined, subject: Subject, scoped = false): ScopedEngineDecision {
  return stores.config.db.transaction(() => {
    const source = sourceReader(stores, env);
    const decision = checkEngineAuthority(stores, subject, env, source.read, retireExpired(stores, env));
    const { member } = source;
    if (decision !== 'allowed') return decision;
    if (member) return { kind: 'member', member };
    if (!scoped) return decision;
    const installationId = engineInstallation(stores, env);
    return installationId ? { kind: 'installation', installationId } : deploymentServesManyInstallations(env) ? 'route_changed' : decision;
  });
}

export function authorizeEarlySource(stores: TagStateStores, env: PlatformEnv | undefined, input: EngineStart, scoped = false) {
  const source = sourceReader(stores, env);
  const early = authorizeEngineStart(stores, env, input, source.read, retireExpired(stores, env));
  const { member } = source;
  if (!early || input.ordinary) return early;
  if (member) return { early, member };
  if (!scoped) return early;
  const installationId = engineInstallation(stores, env);
  return installationId ? { early, installationId } : deploymentServesManyInstallations(env) ? null : early;
}

export function rejectEngineCredential(stores: TagStateStores, env: PlatformEnv | undefined, membershipId: string, id: string) {
  return stores.config.db.transaction(() => {
    const grant = codex(stores, env, membershipId);
    if (grant && rejectionId(grant) === id) {
      clearCodexConnection(stores.config.db, stores.settings, membershipId);
      return true;
    }
    const current = read(stores, env, membershipId);
    return !!current && rejectionId(current) === id && stores.settings.deleteEncryptedCredentialRevision(CLAUDE_CREDENTIAL_PREFIX + membershipId, current.revision);
  });
}
