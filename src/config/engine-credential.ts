import { CLAUDE_CREDENTIAL_PREFIX } from './engine-credential-keys.ts';
import { engineEnrolled, engineEnv } from './installation-admission.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { membershipAccessIsActive } from '../identity/access.ts';
import type { IdentityStoreLogic } from '../identity/store.ts';
import { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } from '../slack/gateway/identity.ts';
import {
  encryptSlackSecretEnvelope, type CredentialKeyring, type SlackSecretEnvelopeContext,
} from '../slack/secret-envelope.ts';
import type { StateDb } from '../state/state-db.ts';
import { requireInstallationScope } from './installation-scope.ts';
import type { EncryptedCredentialRevision, SettingsStoreLogic } from './settings-store.ts';
import type { PlatformEnv } from './state-backend.ts';

export { CLAUDE_CREDENTIAL_PREFIX, CODEX_CREDENTIAL_PREFIX, CODEX_REFRESH_PREFIX, CODEX_PENDING_PREFIX } from './engine-credential-keys.ts';

export interface EngineCredentialScope {
  installationId: string;
  membershipId: string;
  engine: 'claude-code';
}

type EngineConnectionActor = Pick<AuthPrincipal, 'membershipId' | 'organizationId' | 'userId'>;
type Stores = { identity: IdentityStoreLogic; settings: SettingsStoreLogic };
type SealedEngineCredential = Pick<EncryptedCredentialRevision, 'contextId' | 'revision' | 'envelope'>;
type EngineConnectionStatus = { state: 'disconnected'; version: null } |
  { state: 'connected'; version: string; createdAt: number; updatedAt: number };
type EngineConnectionPreparation = { installationId: string; expectedRevision: string | null };

export type EngineConnectionRequest = { actor: EngineConnectionActor } & (
  | { kind: 'status' }
  | { kind: 'prepare'; expectedVersion: string | null }
  | { kind: 'save'; expectedVersion: string | null; prepared: EngineConnectionPreparation; sealed: SealedEngineCredential }
  | { kind: 'disconnect'; expectedVersion: string }
);

export type EngineConnectionResult =
  | { status: EngineConnectionStatus }
  | { prepared: EngineConnectionPreparation }
  | { error: 'forbidden' | 'conflict' | 'unavailable' };

// Load on demand. Supply the standalone installation's own store and the
// deploymentId from slack.gateway.deploymentIdentity.v1 (gateway/identity.ts).
// Never substitute a shared object name such as "singleton".
export function engineInstallation(stores: Stores, env: PlatformEnv | undefined): string | undefined {
  const scope = requireInstallationScope(env);
  if (scope) return scope.installationId;
  const gateway = stores.settings.getSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING);
  if (gateway === undefined) return stores.identity.getSlackCredentialControl()?.deploymentId;
  try {
    const value = JSON.parse(gateway);
    return value?.version === 1 && typeof value.deploymentId === 'string' &&
      /^deployment_[A-Za-z0-9_-]{32}$/.test(value.deploymentId) ? value.deploymentId : undefined;
  } catch {
    return undefined;
  }
}

export function validClaudeToken(token: unknown): token is string {
  // Claude OAuth only. Reserve the daemon's entire synthetic bearer prefix
  // (daemon-protocol.ts enginePlaceholder) and the old fixed placeholder.
  if (typeof token !== 'string' || token.length > 4096 ||
      !/^sk-ant-oat01-(?!cpe-|placeholder)[A-Za-z0-9_-]{32,}$/.test(token)) {
    return false;
  }
  return true;
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

// The random context makes every generation fresh even on reconnect. This
// comparison catches a wrong caller context without decrypting at admission.
// It is NOT authority: AES-GCM authenticates the whole tuple before use.
export function engineCredentialContext(
  scope: EngineCredentialScope,
  row: Pick<EncryptedCredentialRevision, 'key' | 'contextId' | 'revision'>,
): SlackSecretEnvelopeContext {
  if (scope.engine !== 'claude-code' || !scope.installationId || !scope.membershipId ||
      row.key !== CLAUDE_CREDENTIAL_PREFIX + scope.membershipId || !uuid.test(row.contextId) || !uuid.test(row.revision)) {
    throw new Error('invalid_engine_credential');
  }
  return {
    purpose: 'engine_subscription', deploymentId: row.contextId, identityClass: 'workspace_installation',
    identityId: scope.installationId, appId: scope.engine, teamId: scope.membershipId, revision: row.revision,
  };
}

export function engineKeyring(ring: CredentialKeyring, env?: { CHICKPEA_ENGINE_MEMBER_KEY_ID?: unknown }): CredentialKeyring {
  const id = env?.CHICKPEA_ENGINE_MEMBER_KEY_ID;
  if (id === undefined) return ring;
  if (typeof id !== 'string' || !/^engine_[a-z0-9_]{1,57}$/.test(id) || !Object.hasOwn(ring.keys, id)) {
    throw new Error('invalid_engine_credential');
  }
  return { currentKeyId: id, keys: { [id]: ring.keys[id]! } };
}

export async function sealEngineCredential(
  ring: CredentialKeyring, scope: EngineCredentialScope, token: string, contextId: string = crypto.randomUUID(), env?: PlatformEnv,
): Promise<SealedEngineCredential> {
  const revision = crypto.randomUUID();
  const context = engineCredentialContext(scope, { key: CLAUDE_CREDENTIAL_PREFIX + scope.membershipId, contextId, revision });
  const envelope = await encryptSlackSecretEnvelope(engineKeyring(ring, env), context, { token });
  return { contextId, revision, envelope };
}

function status(row?: EncryptedCredentialRevision): EngineConnectionResult {
  if (!row) return { status: { state: 'disconnected', version: null } };
  if (!uuid.test(row.contextId) || !uuid.test(row.revision) ||
      !Number.isSafeInteger(row.createdAt) || !Number.isSafeInteger(row.updatedAt)) {
    return { error: 'unavailable' };
  }
  return { status: { state: 'connected', version: row.contextId, createdAt: row.createdAt, updatedAt: row.updatedAt } };
}

export function engineConnection(
  db: StateDb, stores: Stores, env: PlatformEnv | undefined, request: EngineConnectionRequest,
): EngineConnectionResult {
  const bound = engineEnv(db);
  if (!engineEnrolled(env, { engine: 'claude-code', ownerMembershipId: request.actor.membershipId }) ||
      bound && requireInstallationScope(bound)?.installationId !== requireInstallationScope(env)?.installationId) return { error: 'forbidden' };
  const { actor } = request;
  const { identity, settings } = stores;
  return db.transaction(() => {
    const member = identity.getMembership(actor.membershipId);
    if (!member || member.userId !== actor.userId || member.organizationId !== actor.organizationId ||
        !membershipAccessIsActive(member, identity.getMembershipAccessOverlay(member.id))) return { error: 'forbidden' };
    const key = CLAUDE_CREDENTIAL_PREFIX + member.id;
    const row = settings.getEncryptedCredentialRevision(key);
    if (request.kind === 'status') return status(row);
    if ((row?.contextId ?? null) !== request.expectedVersion) return { error: 'conflict' };
    // Member-authorized recovery. The selected installation store is the deletion boundary.
    if (request.kind === 'disconnect') {
      return row && settings.deleteEncryptedCredentialRevision(key, row.revision) ? status() : { error: 'conflict' };
    }
    const installationId = engineInstallation(stores, env);
    if (!installationId) return { error: 'unavailable' };
    if (request.kind === 'prepare') return { prepared: { installationId, expectedRevision: row?.revision ?? null } };
    if (request.kind !== 'save' || request.prepared.installationId !== installationId) return { error: 'conflict' };
    const { contextId, revision, envelope } = request.sealed;
    // An intake started on a bound Worker can finish after main has removed the member selector.
    const current = env?.CHICKPEA_CREDENTIAL_KEY_CURRENT_ID;
    const slot = env?.CHICKPEA_ENGINE_MEMBER_KEY_ID ?? (typeof current === 'string' ? current.trim().toLowerCase() : undefined);
    if (slot !== undefined && envelope.keyId !== slot) return { error: 'conflict' };
    if (!uuid.test(contextId) || !uuid.test(revision) || contextId === row?.contextId || revision === row?.revision) {
      return { error: 'unavailable' };
    }
    const saved = settings.replaceEncryptedCredentialRevisionInTransaction({
      key, expectedRevision: request.prepared.expectedRevision, contextId, revision, envelope,
    });
    return saved ? status(saved) : { error: 'conflict' };
  });
}
