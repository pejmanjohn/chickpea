import { generateCredentialKeyring } from '../../../src/slack/credential-keyring.ts';
import { encryptSlackSecretEnvelope } from '../../../src/slack/secret-envelope.ts';
import type { TagStateStores } from '../../../src/state/tag-state-stores.ts';
import { CODEX_STATE_PREFIX, codexKeys } from '../../../src/config/engine-credential-keys.ts';
import { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } from '../../../src/slack/gateway/identity.ts';

export const ring = generateCredentialKeyring('engine_fixture');
export const installationId = 'deployment_' + 'x'.repeat(32);
export const memberMode = { CHICKPEA_ENGINE_MEMBER_KEY_ID: ring.currentKeyId };
export const companion = {
  CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: ring.currentKeyId,
  CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE: ring.keys.engine_fixture!,
};

export async function pair(membershipId: string, options: {
  generation?: string; expiresAt?: number; accountId?: string; tokenAccount?: string; token?: string;
} = {}) {
  const { generation: contextId = crypto.randomUUID(), expiresAt = Date.now() + 600_000, accountId = 'fabricated_account' } = options;
  const revision: string = crypto.randomUUID();
  const scope = { installationId, membershipId, engine: 'codex' as const };
  const payload = { exp: Math.ceil(expiresAt / 1000), ['https://api.openai.com/auth']: { chatgpt_account_id: options.tokenAccount ?? accountId } };
  const accessToken = options.token ?? 'fabricated.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.unsigned';
  const seal = (appId: string, fields: Record<string, string>) => encryptSlackSecretEnvelope(ring, {
    purpose: 'engine_subscription', identityClass: 'workspace_installation', identityId: installationId,
    teamId: membershipId, deploymentId: contextId, revision, appId,
  }, { ...fields, accountId, expiresAt: String(expiresAt) });
  const envelope = await seal('codex', { accessToken });
  const refresh = await seal('codex-refresh', { refreshToken: 'fabricated_refresh' });
  const member = { scope, contextId, revision, authorizedAt: Date.now(), expiresAt, envelope };
  function save({ settings }: TagStateStores) {
    settings.setSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING, JSON.stringify({ version: 1, deploymentId: installationId }));
    const [first, second] = codexKeys(membershipId);
    for (const key of [first, second]) settings.replaceEncryptedCredentialRevision({
      key, contextId, revision, envelope: key === first ? envelope : refresh,
      expectedRevision: settings.getEncryptedCredentialRevision(key)?.revision ?? null,
    });
    settings.setSetting(CODEX_STATE_PREFIX + membershipId, JSON.stringify({ version: 1, active: { generation: contextId, revision, expiresAt } }));
  }
  return { member, save, refresh, accessToken, accountId };
}
