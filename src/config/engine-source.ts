import { deploymentServesManyInstallations } from './installation-scope.ts';
import { engineEnrolled, engineEnv } from './installation-admission.ts';
import { clearCodexConnection } from './codex-connection.ts';
import { codexPair } from './codex-record.ts';
import { codexMemberSelector, codexOperatorEnabled, operatorPays } from './agent-funding-read.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import { occurrenceId, occurrenceRef } from '../sandbox/native/engine-config.ts';
import { rejectionId } from '../sandbox/native/engine-rejection.ts';
import type { EngineMember } from '../sandbox/native/engine-contract.ts';
import { CLAUDE_CREDENTIAL_PREFIX, engineCredentialContext, engineInstallation } from './engine-credential.ts';
import { authorizeEngineStart, checkEngineAuthority, type EngineStart, type EngineDecision, type ScopedEngineDecision } from './engine-authority.ts';
import type { DurableObjectState } from 'cloudflare:workers';
import type { StateRpcResult, TagStateRpc } from './state-rpc.ts';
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

const day = 86_400_000;
function sourceReader(stores: TagStateStores, env: PlatformEnv | undefined, gate: 'early' | 'claim' | 'check') {
  let member: EngineMember | undefined;
  let deferred = false;
  return {
    read(owner: string, engine: 'codex' | 'claude-code', staged = false) {
      if (engine === 'codex') {
        if (codexOperatorEnabled(env)) return true;
        const current = codex(stores, env, owner);
        if (!current) return false;
        const remaining = current.expiresAt - current.authorizedAt;
        if (gate === 'early' && !staged && remaining <= day) {
          deferred = true;
          return false;
        }
        if (gate !== 'claim' && remaining <= 0) return false;
        member = current;
      } else {
        member = read(stores, env, owner);
        if (!member && !operatorPays(env)) throw new Error('invalid_engine_credential');
      }
      return true;
    },
    get member() { return member; },
    get deferred() { return deferred; },
  };
}

type Subject = Parameters<typeof checkEngineAuthority>[1];
type RenewalOptions = import('./codex-renewal.ts').RenewalOptions;
export function authorizeEngineSource(stores: TagStateStores, env: PlatformEnv | undefined, subject: Subject): EngineDecision;
export function authorizeEngineSource(stores: TagStateStores, env: PlatformEnv | undefined, subject: Subject, scoped: boolean): ScopedEngineDecision;
export function authorizeEngineSource(stores: TagStateStores, env: PlatformEnv | undefined, subject: Subject, scoped: boolean,
  options: RenewalOptions): ScopedEngineDecision | Promise<ScopedEngineDecision>;
export function authorizeEngineSource(stores: TagStateStores, env: PlatformEnv | undefined, subject: Subject, scoped = false,
  options?: RenewalOptions): ScopedEngineDecision | Promise<ScopedEngineDecision> {
  const claimBy = options && !('early' in subject) ? subject.claimBy : undefined;
  const decide = (): ScopedEngineDecision => {
    const source = sourceReader(stores, env, claimBy ? 'claim' : 'check');
    const decision = checkEngineAuthority(stores, subject, env, source.read);
    const { member } = source;
    if (decision !== 'allowed') return decision;
    if (member) return { kind: 'member', member };
    if (!scoped) return decision;
    const installationId = engineInstallation(stores, env);
    return installationId ? { kind: 'installation', installationId } : deploymentServesManyInstallations(env) ? 'route_changed' : decision;
  };
  const initial = stores.config.db.transaction(decide);
  if (!claimBy || !env || !options || typeof initial !== 'object' || initial.kind !== 'member' ||
      !('expiresAt' in initial.member)) return initial;
  const { member } = initial;
  if (!Number.isSafeInteger(claimBy) || claimBy <= member.authorizedAt) return 'turn_ended';
  if (member.expiresAt > member.authorizedAt + day) return initial;
  return import('./codex-renewal.ts').then(({ renewAtStart }) =>
    renewAtStart(stores, env, decide, claimBy, options,
      subject.kind === 'occurrence' ? occurrenceRef(occurrenceId(subject.occurrenceId)) : subject.turnJobId)).catch(() => 'route_changed' as const);
}

// The store wrapper catches synchronous domain failures. Await any rotation
// outside it so neither the promise nor intermediate state crosses the RPC.
export async function engineAuthorityReply(call: <T>(fn: (stores: TagStateStores) => T) => StateRpcResult<T>,
  env: PlatformEnv, request: Subject, scoped: true | undefined, ctx: DurableObjectState,
): ReturnType<TagStateRpc['engineAuthority']> {
  const state = ctx as DurableObjectState & { waitUntil(task: Promise<void>): void };
  const result = call(stores => authorizeEngineSource(stores, env, request, scoped === true,
    { waitUntil: task => state.waitUntil(task) }));
  if (!result.ok) return result;
  const decision = await result.value;
  return { ok: true, value: request.kind === 'occurrence' ? { kind: 'occurrence', v: 1, decision } : decision };
}

export function authorizeEarlySource(stores: TagStateStores, env: PlatformEnv | undefined, input: EngineStart, scoped = false) {
  const source = sourceReader(stores, env, 'early');
  const early = authorizeEngineStart(stores, env, input, source.read);
  if (source.deferred) return { defer: true } as const;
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
      // A local expiry shares the rejection receipt. Leave it renewable.
      if (grant.expiresAt <= Date.now()) return false;
      clearCodexConnection(stores.config.db, stores.settings, membershipId);
      return true;
    }
    const current = read(stores, env, membershipId);
    return !!current && rejectionId(current) === id && stores.settings.deleteEncryptedCredentialRevision(CLAUDE_CREDENTIAL_PREFIX + membershipId, current.revision);
  });
}
