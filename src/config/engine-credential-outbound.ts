import { decryptSlackSecretEnvelope, type CredentialKeyring } from '../slack/secret-envelope.ts';
import { engineCredentialContext, type EngineCredentialScope } from './engine-credential.ts';
import type { EncryptedCredentialRevision } from './settings-store.ts';

/** Only after a spend. Keep this closure local to outbound, never pass it over RPC. */
export async function openEngineCredentialForOutboundOnly(ring: CredentialKeyring, scope: EngineCredentialScope,
  row: Pick<EncryptedCredentialRevision, 'key' | 'contextId' | 'revision' | 'envelope'>,
) {
  try {
    const secrets = await decryptSlackSecretEnvelope(ring, engineCredentialContext(scope, row), row.envelope);
    // Vendor format is a connect-time rule. Keep older sealed bearers header-safe.
    if (Object.keys(secrets).length !== 1 || !secrets.token || !/^[!-~]+$/.test(secrets.token)) throw new Error();
    return Object.freeze({ revealPlaintextForAuthorizationHeader: () => secrets.token! });
  } catch {
    throw new Error('invalid_engine_credential');
  }
}
