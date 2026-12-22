import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import { decryptSlackSecretEnvelope, encryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { transportContext, transportProof, transportRing } from './engine-transport-keys.ts';
import { bindingDigest, type ClaimSource, type PictureSource } from '../sandbox/native/engine-source-contract.ts';
import { deploymentServesManyInstallations, requireInstallationScope } from './installation-scope.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import type { PlatformEnv } from './state-backend.ts';
import { hostedSlackAuthority, requireEngineAdmission, type EngineAuthorityRequest, type ScopedEngineDecision } from './engine-authority.ts';
import { hostedClaudeCurrent, warmHostedClaude } from './hosted-engine.ts';
import { validClaudeToken } from './engine-credential.ts';
import { matchesConnection } from './model-routing.ts';
import { readConnectionInTransaction, readWorkspaceConnection, workspaceRing, workspaceSealContext, type ConnectionBinding, type ConnectionStore } from './workspace-connection-record.ts';

export { verifyRejection } from './engine-transport-keys.ts';

// State owner only. Recheck the frozen authority on both sides of asynchronous cryptography.
export function issueSource(store: ConnectionStore, expected: ConnectionBinding): Promise<ClaimSource>;
export function issueSource(store: ConnectionStore, expected: ConnectionBinding, requestDigest: string): Promise<PictureSource>;
export async function issueSource(store: ConnectionStore, expected: ConnectionBinding, requestDigest?: string): Promise<ClaimSource | PictureSource> {
  const picture = requestDigest === undefined ? undefined : { requestDigest, permit: crypto.randomUUID() };
  const { vendor, installationId, workspaceId, ref, generation, revision: selectionRevision, accessRevision: revision } = expected;
  if (deploymentServesManyInstallations(store.env) || expected.method !== 'subscription' ||
      !selectionRevision || !generation || !revision || !ref) throw new Error('invalid_engine_binding');
  const transport = transportRing(store.env);
  const read = () => readWorkspaceConnection(store, vendor, expected);
  const current = read();
  if (!current.usable || !current.envelope) throw new Error('invalid_engine_binding');
  const fields = await decryptSlackSecretEnvelope(workspaceRing(loadCredentialKeyring(store.env), 'access', store.env),
    workspaceSealContext(current, 'access', generation, revision), current.envelope);
  const expiresAt = current.expiresAt ?? null;
  if (expiresAt === null ? !fields.token || Object.keys(fields).length !== 1 :
    !fields.accountId || !fields.accessToken || fields.expiresAt !== String(expiresAt) || Object.keys(fields).length !== 3) {
    throw new Error('invalid_engine_access');
  }
  const identity = { installationId, workspaceId, provider: vendor, ref, generation, revision, selectionRevision };
  const accessEnvelope = await encryptSlackSecretEnvelope(transport, transportContext(identity, picture), fields);
  const live = read();
  if (!live.usable || !live.envelope || live.envelope.ciphertext !== current.envelope.ciphertext ||
      live.envelope.nonce !== current.envelope.nonce || live.expiresAt !== current.expiresAt) throw new Error('invalid_engine_binding');
  const source = { version: 1, source: 'workspace-subscription', ...identity,
    accessEnvelope: { ...accessEnvelope, keyId: 'transport_v1' }, bindingDigest: bindingDigest(identity),
    expiresAt, authorizedAt: Date.now() } as const;
  if (picture) {
    if (vendor !== 'openai' || !expiresAt) throw new Error('invalid_engine_binding');
    const scoped = { ...source, ...picture, source: 'workspace-picture-v1', provider: vendor, expiresAt } as const;
    return { ...scoped, proof: transportProof(transport, scoped) };
  }
  return { ...source, proof: transportProof(transport, source) };
}

// The only hosted issuer. Its caller supplies neither a binding nor an
// authorization callback. Never carry an open transaction across a wait.
export async function hostedSlackSource(stores: TagStateStores, env: PlatformEnv,
  request: EngineAuthorityRequest): Promise<ScopedEngineDecision> {
  const installationId = requireInstallationScope(env)?.installationId;
  if (!installationId || request.kind !== 'slack_turn' || request.hosted?.v !== 1) return 'route_changed';
  const store = { db: stores.config.db, settings: stores.settings, identity: stores.identity, env };
  const by = Date.now() + 15_000;
  const selected = readWorkspaceConnection(store, 'anthropic');
  if (selected.method !== 'subscription' || !selected.usable) return 'route_changed';
  // A stuck registry lookup must not keep the issuing call alive. A late
  // result can settle the shared admission read but cannot resume this issue.
  const timeout = Promise.withResolvers<false>();
  const timer = setTimeout(() => timeout.resolve(false), Math.max(0, by - Date.now()));
  try {
    if (await Promise.race([requireEngineAdmission(env), timeout.promise]) === false) return 'route_changed';
  } finally {
    clearTimeout(timer);
  }
  function decide() {
    const authority = hostedSlackAuthority(stores, request, env);
    if (typeof authority === 'string') return authority;
    const view = readConnectionInTransaction(store, 'anthropic', selected);
    if (!view.usable || !view.envelope || view.expiresAt || view.installationId !== installationId ||
        !matchesConnection(authority.plan.modelRoute!, view) || Date.now() >= by || !hostedClaudeCurrent(env)) return 'route_changed';
    return { ...authority, envelope: view.envelope };
  }
  if (!await warmHostedClaude(env)) return 'route_changed';
  const initial = store.db.transaction(decide);
  if (typeof initial === 'string') return initial;
  if (request.hosted.phase === 'check') return { kind: 'checked', v: 1, dispatchStartedAt: initial.dispatchStartedAt };
  const { workspaceId, ref, generation, revision: selectionRevision, accessRevision: revision } = selected;
  if (!generation || !selectionRevision || !revision || !ref) return 'route_changed';
  const live = () => {
    const current = decide();
    if (typeof current === 'string') return current;
    return current.dispatchStartedAt === initial.dispatchStartedAt &&
      current.envelope.nonce === initial.envelope.nonce && current.envelope.ciphertext === initial.envelope.ciphertext
      ? 'allowed' : 'route_changed';
  };
  const fields = await decryptSlackSecretEnvelope(workspaceRing(loadCredentialKeyring(env), 'access', env),
    workspaceSealContext(selected, 'access', generation, revision), initial.envelope);
  if (!validClaudeToken(fields.token) || Object.keys(fields).length !== 1 || !await warmHostedClaude(env)) return 'route_changed';
  const checked = store.db.transaction(live);
  if (checked !== 'allowed') return checked;
  const identity = { installationId, workspaceId, provider: 'anthropic' as const, ref, generation, revision, selectionRevision };
  const transport = transportRing(env);
  const accessEnvelope = await encryptSlackSecretEnvelope(transport, transportContext(identity), fields);
  if (!await warmHostedClaude(env)) return 'route_changed';
  return store.db.transaction(() => {
    const authorizedAt = Date.now();
    const final = live();
    if (final !== 'allowed') return final;
    const source = { version: 1, source: 'workspace-subscription', ...identity,
      accessEnvelope: { ...accessEnvelope, keyId: 'transport_v1' }, bindingDigest: bindingDigest(identity),
      expiresAt: null, authorizedAt } as const;
    return { kind: 'workspace', source: { ...source, proof: transportProof(transport, source) } };
  });
}
