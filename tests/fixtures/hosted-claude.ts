import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { transportRing } from '../../src/config/engine-transport-keys.ts';
import { sealSource, transport } from './workspace-source.ts';
import { requireInstallationScope, scopeInstallationEnv } from '../../src/config/installation-scope.ts';
import type { PlatformEnv } from '../../src/config/state-backend.ts';
import {
  credential, putPart, readWorkspaceConnection, saveConnection, sealProof, workspaceRing,
  workspaceScope, workspaceSealContext, type ConnectionStore,
} from '../../src/config/workspace-connection-record.ts';
import { encryptModelProviderKeyEnvelope, encryptSlackSecretEnvelope } from '../../src/slack/secret-envelope.ts';
import { loadWorkerCredentialKeyring } from '../../src/slack/worker-credential-keyring.ts';
import { DoSqlStateDb } from '../../src/state/do-state-db.ts';
import { FakeObjectStorage } from '../helpers/installation-objects.ts';
import { buildTagStateStores, localGatewayAppStores } from '../../src/state/tag-state-stores.ts';
import { withCloudflareUserAgent } from '../helpers/cloudflare-target.ts';
import { createSlackOwner } from '../helpers/slack-owner.ts';
import { workspaceEnv } from './workspace-subscription.ts';

// Exercise a real hosted seal even for the deliberately injected plans that
// the hosted resolver cannot produce. Keep their frozen coordinates intact.
export async function seedHostedClaude(store: ConnectionStore) {
  const scope = workspaceScope(store, 'anthropic');
  const { db, settings, env } = store;
  const ring = loadWorkerCredentialKeyring(env);
  const prior = settings.getEncryptedCredentialRevision(credential('anthropic', 'access'));
  const generation = prior?.contextId ?? crypto.randomUUID();
  const revision = crypto.randomUUID();
  const selection = prior ? JSON.parse(settings.getSetting('provider.anthropic.connection')!).revision : crypto.randomUUID();
  const envelope = await encryptSlackSecretEnvelope(workspaceRing(ring, 'access', env),
    workspaceSealContext(scope, 'access', generation, revision), { token: 'sk-ant-oat01-' + 'synthetic'.repeat(5) });
  db.transaction(() => {
    putPart(store, 'anthropic', 'access', generation, revision, envelope, prior?.revision ?? null);
    saveConnection(store, { version: 2, ...scope, method: 'subscription', revision: selection,
      subscription: { keyVersion: 1, generation, revision, expiresAt: null,
        accessProof: sealProof(scope, 'access', generation, revision, null, envelope) } });
  });
  const current = await withCloudflareUserAgent(async () => readWorkspaceConnection(store, 'anthropic'));
  assert.equal(current.method, 'subscription');
  assert.ok(current.usable && current.ref && current.endpointPolicyId && current.revision);
  return { current, binding: { installationId: scope.installationId, workspaceId: scope.workspaceId, generation, selectionRevision: current.revision,
    ref: current.ref, endpointPolicyId: current.endpointPolicyId } };
}

export async function hostedClaude(t: TestContext, scoped: PlatformEnv, workspaceId: string, savedKey = true) {
  const owner = await hostedOwner(t, scoped, workspaceId, savedKey);
  return { ...await seedHostedClaude(owner.store), ...owner };
}

export async function hostedOwner(t: TestContext, scoped: PlatformEnv, workspaceId: string, savedKey = true) {
  const env = { ...workspaceEnv, ...scoped };
  const { installationId } = requireInstallationScope(env)!;
  const storage = new FakeObjectStorage();
  t.after(() => storage.database.close());
  const db = new DoSqlStateDb(storage.asDurableObjectStorage());
  const stores = buildTagStateStores(db, env, { gatewayLeaseOwner: 'fixture' });
  const organizationId = 'synthetic_org';
  stores.installationBinding.bind({ organizationId, installationId });
  await createSlackOwner(localGatewayAppStores(stores).identity, { organizationId, teamId: workspaceId });
  const { identity, settings } = stores;
  const store = { db, env, identity, settings };
  if (!savedKey) return { store, stores, env };
  const credentialRefId = 'fabricated_key_reference';
  const envelope = await encryptModelProviderKeyEnvelope(loadWorkerCredentialKeyring(env), {
    purpose: 'model_provider_key', installationId, providerId: 'anthropic', credentialRefId, credentialVersion: 1,
  }, 'fabricated_key');
  assert.ok(settings.publishModelCredential({ providerId: 'anthropic', credentialRefId, expectedVersion: 0,
    version: 1, activeFrom: Date.now(), envelope }));
  const key = await withCloudflareUserAgent(async () => readWorkspaceConnection(store, 'anthropic'));
  assert.ok(key.usable && key.method === 'api_key');
  return { store, stores, env };
}

// Synthetic issuer. Keep the key owner independent so tests can cross a seal.
export function transportEnv(installationId: string) {
  return scopeInstallationEnv({ ...transport, CHICKPEA_TENANCY: 'installation' }, { installationId });
}

export function hostedSource(installationId: string, keyOwner = installationId, provider: 'anthropic' | 'openai' = 'anthropic') {
  return sealSource({ installationId, workspaceId: 'synthetic_workspace', provider,
    ref: 'workspace_subscription.' + provider + '.access', generation: crypto.randomUUID(),
    revision: crypto.randomUUID(), selectionRevision: crypto.randomUUID() }, 'fixture', transportRing(transportEnv(keyOwner)));
}
