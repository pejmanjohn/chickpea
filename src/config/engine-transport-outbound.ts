import { decryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { codexAuth, codexClaims } from '../sandbox/native/codex-auth.ts';
import { transportContext, transportRing } from './engine-transport-keys.ts';
import { validSource, type ClaimSource } from '../sandbox/native/engine-source-contract.ts';

// Only the trusted outbound handler may call this, after durable consumption.
export async function openTransport(env: unknown, source: ClaimSource) {
  if (!validSource(source)) throw new Error('invalid_engine_source');
  const fields = await decryptSlackSecretEnvelope(transportRing(env), transportContext(source), source.accessEnvelope);
  if (source.expiresAt === null) {
    if (Object.keys(fields).length !== 1 || !fields.token || !/^[!-~]+$/.test(fields.token)) throw new Error('invalid_engine_access');
    return { token: fields.token };
  }
  const { accessToken, accountId } = fields;
  const auth = codexAuth(JSON.stringify({ accessToken, accountId }));
  const claims = auth && codexClaims(auth.accessToken);
  if (!auth || !claims || claims.accountId !== auth.accountId || auth.accountId === 'synthetic-account' ||
      auth.accessToken.startsWith('cpe-codex-') || Object.keys(fields).length !== 3 ||
      !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.exp * 1000) ||
      fields.expiresAt !== String(source.expiresAt) || source.expiresAt > claims.exp * 1000 ||
      source.expiresAt <= Date.now()) throw new Error('invalid_engine_access');
  return { ...auth, expiresAt: source.expiresAt };
}
