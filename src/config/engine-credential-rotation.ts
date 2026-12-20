import { decryptSlackSecretEnvelope, type CredentialKeyring } from '../slack/secret-envelope.ts';
import { CLAUDE_CREDENTIAL_PREFIX, engineKeyring, engineCredentialContext, sealEngineCredential } from './engine-credential.ts';
import { requireInstallationScope } from './installation-scope.ts';
import { isEncryptedCredentialListingStore, type SettingsStore } from './settings-store.ts';
import type { PlatformEnv } from './state-backend.ts';

// Before retiring a key, rewrap engine_subscription for its matched owner or
// remove the orphan by revision. Confirm zero old-key rows in the settings census.
// Serialize key rotations. A rewrap keeps the pinned credential and its generation
// binding, with a fresh AES-GCM nonce. Every reseal changes the storage revision.
/** Trusted installation maintenance only. Never use a candidate match to authorize a spend. */
export async function rewrapEngineCredentials({ env, settings, keyring }: {
  env: PlatformEnv; settings: SettingsStore; keyring: CredentialKeyring;
}) {
  if (!isEncryptedCredentialListingStore(settings)) throw new Error('unavailable');
  const installationId = requireInstallationScope(env)!.installationId;
  const target = engineKeyring(keyring, env);
  for (const row of await settings.listEncryptedCredentialRevisions('engine_subscription.')) {
    if (row.envelope.keyId === target.currentKeyId) continue;
    const membershipId = row.key.slice(CLAUDE_CREDENTIAL_PREFIX.length);
    const scope = { installationId, membershipId, engine: 'claude-code' } as const;
    let secrets: Record<string, string>;
    try {
      secrets = await decryptSlackSecretEnvelope(keyring, engineCredentialContext(scope, row), row.envelope);
    } catch {
      // Leave an unreadable or unowned row in the final census without stranding healthy rows behind it.
      continue;
    }
    if (Object.keys(secrets).length !== 1 || !secrets.token) continue;
    const sealed = await sealEngineCredential(target, scope, secrets.token, row.contextId);
    await settings.replaceEncryptedCredentialRevision({ key: row.key, expectedRevision: row.revision, ...sealed });
  }
}
