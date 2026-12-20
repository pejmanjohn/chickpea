import { operatorPays } from './agent-funding-read.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import { rejectionId } from '../sandbox/native/engine-rejection.ts';
import type { EngineMember } from '../sandbox/native/engine-contract.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import { CLAUDE_CREDENTIAL_PREFIX, engineCredentialContext, engineInstallation } from './engine-credential.ts';
import { authorizeEngineStart, checkEngineAuthority, type EngineStart, type EngineDecision } from './engine-authority.ts';
import type { PlatformEnv } from './state-backend.ts';

function read(stores: TagStateStores, env: PlatformEnv | undefined, membershipId: string): EngineMember | undefined {
  if (deploymentServesManyInstallations(env)) throw new Error('invalid_engine_credential');
  const row = stores.settings.getEncryptedCredentialRevision(CLAUDE_CREDENTIAL_PREFIX + membershipId);
  if (!row) return;
  const installationId = engineInstallation(stores, env);
  if (!installationId) throw new Error('invalid_engine_credential');
  const scope = { engine: 'claude-code' as const, installationId, membershipId };
  engineCredentialContext(scope, row);
  const { contextId, revision, envelope } = row;
  return { scope, contextId, revision, envelope, authorizedAt: Date.now() };
}

function payer(stores: TagStateStores, env: PlatformEnv | undefined, owner: string) {
  const member = read(stores, env, owner);
  if (!member && !operatorPays(env)) throw new Error('invalid_engine_credential');
  return member;
}

export function authorizeEngineSource(stores: TagStateStores, env: PlatformEnv | undefined,
  subject: Parameters<typeof checkEngineAuthority>[1],
): EngineDecision {
  return stores.config.db.transaction(() => {
    let member: EngineMember | undefined;
    const decision = checkEngineAuthority(stores, subject, env, owner => { member = payer(stores, env, owner); });
    return member && decision === 'allowed' ? { kind: 'member', member } : decision;
  });
}

export function authorizeEarlySource(stores: TagStateStores, env: PlatformEnv | undefined, input: EngineStart) {
  let member: EngineMember | undefined;
  const early = authorizeEngineStart(stores, env, input, owner => { member = payer(stores, env, owner); });
  return early && member ? { early, member } : early;
}

export function rejectEngineCredential(stores: TagStateStores, env: PlatformEnv | undefined, membershipId: string, id: string) {
  return stores.config.db.transaction(() => {
    const current = read(stores, env, membershipId);
    return !!current && rejectionId(current) === id && stores.settings.deleteEncryptedCredentialRevision(CLAUDE_CREDENTIAL_PREFIX + membershipId, current.revision);
  });
}
