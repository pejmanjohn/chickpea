import { decryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { codexAuth, codexClaims } from '../sandbox/native/codex-auth.ts';
import { constantTimeTextEqual } from '../security/constant-time.ts';
import { is } from 'valibot';
import { rejectionProof, verifySource, transportContext, transportRing, transportProof } from './engine-transport-keys.ts';
import { pictureSource, validSource, type ClaimSource, type PictureSource } from '../sandbox/native/engine-source-contract.ts';

// Only the trusted outbound handler may call this, after durable consumption.
export async function openTransport(env: unknown, source: ClaimSource) {
  if (!validSource(source)) throw new Error('invalid_engine_source');
  return open(env, source);
}

export function hostedRejectionProof(env: Record<string, unknown>, source: ClaimSource) {
  if (source.provider !== 'anthropic' || !verifySource(env, source)) throw new Error('invalid_engine_source');
  return rejectionProof(env, source.bindingDigest);
}

export function verifiedPicture(env: unknown, source: unknown): source is PictureSource {
  return is(pictureSource, source) && constantTimeTextEqual(source.proof, transportProof(transportRing(env), source));
}

export async function openPicture(env: unknown, source: PictureSource) {
  if (!verifiedPicture(env, source)) throw new Error('invalid_engine_source');
  return open(env, source, source);
}

async function open(env: unknown, source: ClaimSource | PictureSource, picture?: PictureSource) {
  const fields = await decryptSlackSecretEnvelope(transportRing(env), transportContext(source, picture), source.accessEnvelope);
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
