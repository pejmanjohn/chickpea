import {
  connectionSecretCustody,
  type ConnectionSecretSettingsStore,
  withConnectionSecretCustody,
} from '../../src/config/connection-secret-store.ts';
import { SqliteSettingsStore } from '../../src/config/settings-store.ts';
import { generateCredentialKeyring } from '../../src/slack/credential-keyring.ts';
import type { CredentialKeyring } from '../../src/slack/secret-envelope.ts';

/** One keyring for a test file, as a deployment has one. */
export const TEST_CONNECTION_KEYRING: CredentialKeyring = generateCredentialKeyring('connection_test');

/**
 * A settings store as production builds one: connection secrets live in its
 * encrypted realm. `raw` is the same database without custody, for writing a
 * plaintext row as an earlier release did and for reading what is on disk.
 */
export function encryptedSettingsStore(
  options: { keyring?: CredentialKeyring; installationId?: string; raw?: SqliteSettingsStore } = {},
): ConnectionSecretSettingsStore & { raw: SqliteSettingsStore } {
  const raw = options.raw ?? new SqliteSettingsStore(':memory:');
  const custody = connectionSecretCustody(undefined, options.keyring ?? TEST_CONNECTION_KEYRING);
  const store = withConnectionSecretCustody(raw, {
    keyring: custody.keyring,
    installationId: () => options.installationId,
  });
  return Object.assign(store, { raw });
}
