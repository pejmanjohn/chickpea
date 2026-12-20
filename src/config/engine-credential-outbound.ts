import { codexAuth, codexClaims } from '../sandbox/native/codex-auth.ts';
import type { EngineMember } from '../sandbox/native/engine-contract.ts';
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

// Authenticated expiry can be shorter than the token lifetime. Never let a
// damaged mirror or a changed account extend the connection.
export async function openCodexForOutboundOnly(ring: CredentialKeyring, member: Extract<EngineMember, { expiresAt: number }>) {
  const { scope, contextId, revision, envelope, expiresAt } = member;
  const fields = await decryptSlackSecretEnvelope(ring, {
    purpose: 'engine_subscription', identityClass: 'workspace_installation', identityId: scope.installationId,
    teamId: scope.membershipId, appId: 'codex', deploymentId: contextId, revision,
  }, envelope);
  const { accessToken, accountId } = fields;
  const credential = codexAuth(JSON.stringify({ accessToken, accountId }));
  const claims = credential && codexClaims(credential.accessToken);
  const sealed = Number(fields.expiresAt);
  if (Object.keys(fields).length !== 3 || !credential || credential.accessToken.startsWith('cpe-codex-') ||
      accountId === 'synthetic-account' || !claims || claims.accountId !== accountId ||
      !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.exp * 1000) ||
      !Number.isSafeInteger(sealed) || String(sealed) !== fields.expiresAt || sealed > claims.exp * 1000) {
    throw new Error('invalid_engine_credential');
  }
  // A valid seal that contradicts its mirror cannot be used on a later permit either.
  if (sealed !== expiresAt || sealed <= Date.now()) throw new RejectedCodexExpiry();
  return credential;
}

export class RejectedCodexExpiry extends Error {}
