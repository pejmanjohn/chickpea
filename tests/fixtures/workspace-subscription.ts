import { requireInstallationScope } from '../../src/config/installation-scope.ts';
import type { PlatformEnv } from '../../src/config/state-backend.ts';
import { SettingsStoreLogic } from '../../src/config/settings-store.ts';
import { putPart, saveConnection, sealProof, setting, workspaceRing, workspaceSealContext,
  type Connection, type ConnectionStore, type Vendor } from '../../src/config/workspace-connection-record.ts';
import { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } from '../../src/slack/gateway/identity.ts';
import { encryptSlackSecretEnvelope } from '../../src/slack/secret-envelope.ts';
import type { StateDb } from '../../src/state/state-db.ts';

const root = Buffer.alloc(32, 9).toString('base64url');
export const workspaceEnv = {
  CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: 'fixture', CHICKPEA_CREDENTIAL_KEY_FIXTURE: root,
  CHICKPEA_ENGINE_TRANSPORT_KEY: Buffer.alloc(32, 7).toString('base64url'),
};
export const syntheticAccount = 'fabricated_account';
export const syntheticAccess = (expiresAt: number) => 'fabricated.' + Buffer.from(JSON.stringify({
  exp: Math.ceil(expiresAt / 1000), 'https://api.openai.com/auth': { chatgpt_account_id: syntheticAccount },
})).toString('base64url') + '.unsigned';

export async function seedSubscription(db: StateDb, vendor: Vendor, lifetime = 172_800_000, env: PlatformEnv = workspaceEnv) {
  const settings = new SettingsStoreLogic(db);
  const hosted = requireInstallationScope(env);
  const raw = settings.getSetting(setting(vendor));
  if (raw && !hosted) return;
  const prior: Connection | undefined = raw ? JSON.parse(raw) : undefined;
  const installationId = hosted?.installationId ?? 'deployment_' + 'x'.repeat(32);
  const org = db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='identity_organizations'") &&
    db.get('SELECT slack_team_id FROM identity_organizations ORDER BY created_at LIMIT 1');
  const workspaceId = String(org?.slack_team_id ?? 'synthetic_workspace');
  const scope = { installationId, workspaceId, vendor };
  const ring = { currentKeyId: 'fixture', keys: { fixture: root } };
  const generation = prior?.subscription?.generation ?? crypto.randomUUID(), revision = crypto.randomUUID();
  const expiresAt = vendor === 'openai' ? Date.now() + lifetime : null;
  const seal = (part: 'access' | 'refresh', fields: Record<string, string>) =>
    encryptSlackSecretEnvelope(workspaceRing(ring, part, env), workspaceSealContext(scope, part, generation, revision), fields);
  const common = { accountId: syntheticAccount, expiresAt: String(expiresAt) };
  const access = await seal('access', expiresAt ? { ...common, accessToken: syntheticAccess(expiresAt) } :
    { token: 'sk-ant-oat01-' + 'synthetic'.repeat(5) });
  const refresh = expiresAt && await seal('refresh', { ...common, refreshToken: 'fabricated_refresh' });
  const store = { db, settings } as ConnectionStore;
  db.transaction(() => {
    if (!hosted && !settings.getSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING)) {
      settings.setSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING, JSON.stringify({ version: 1, deploymentId: installationId }));
    }
    putPart(store, vendor, 'access', generation, revision, access, prior?.subscription?.revision ?? null);
    if (refresh) putPart(store, vendor, 'refresh', generation, revision, refresh, prior?.subscription?.revision ?? null);
    saveConnection(store, { ...scope, version: 2, method: 'subscription', revision: prior?.revision ?? crypto.randomUUID(),
      subscription: { ...(hosted && { keyVersion: 1 }), generation, revision, expiresAt, accessProof: sealProof(scope, 'access', generation, revision, expiresAt, access),
        ...(refresh && { refreshProof: sealProof(scope, 'refresh', generation, revision, expiresAt, refresh) }) } });
  });
}
