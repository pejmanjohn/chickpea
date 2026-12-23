import { createHmac, hkdfSync } from 'node:crypto';
import { deploymentServesManyInstallations, requireInstallationScope } from './installation-scope.ts';
import { constantTimeTextEqual } from '../security/constant-time.ts';
import { envelopeDigest, validSource, type ClaimSource, type PictureSource } from '../sandbox/native/engine-source-contract.ts';

const keyId = 'transport_v1';
type Identity = Pick<ClaimSource, 'installationId' | 'workspaceId' | 'provider' | 'ref' | 'generation' | 'revision'>;

export function transportRing(env: unknown) {
  const key = (env as Record<string, unknown>)?.CHICKPEA_ENGINE_TRANSPORT_KEY;
  if (typeof key !== 'string' || !/^[\w-]{43}$/.test(key) || Buffer.from(key, 'base64url').toString('base64url') !== key) {
    throw new Error('invalid_engine_transport');
  }
  // The caller binds a verified local scope. The source only contributes AAD.
  const platform = env as Record<string, unknown> | undefined;
  const hosted = deploymentServesManyInstallations(platform);
  const installationId = hosted ? requireInstallationScope(platform)?.installationId : undefined;
  if (hosted && !installationId) throw new Error('invalid_engine_transport');
  const derive = (purpose: 'seal' | 'proof') => installationId
    ? Buffer.from(hkdfSync('sha256', Buffer.from(key, 'base64url'), 'engine_transport.hosted.v1',
      JSON.stringify([installationId, purpose]), 32))
    : Buffer.from(hkdfSync('sha256', Buffer.from(key, 'base64url'), 'engine_transport.v1', purpose, 32));
  return { currentKeyId: keyId, keys: { [keyId]: derive('seal').toString('base64url') }, proof: derive('proof') };
}

export function transportContext(s: Identity, picture?: Pick<PictureSource, 'permit' | 'requestDigest'>) {
  return { purpose: 'workspace_subscription', identityClass: 'workspace_installation', identityId: s.installationId,
    teamId: s.workspaceId, appId: picture
      ? JSON.stringify([s.provider, 'workspace-picture-v1', s.ref, picture.permit, picture.requestDigest])
      : JSON.stringify([s.provider, 'subscription', s.ref]),
    deploymentId: s.generation, revision: s.revision } as const;
}

// Confirm matching transport slots at claim without opening the access payload.
export function transportProof(ring: ReturnType<typeof transportRing>, source: Omit<ClaimSource, 'proof'> | Omit<PictureSource, 'proof'>) {
  if (source.source === 'workspace-picture-v1') {
    return createHmac('sha256', ring.proof).update(JSON.stringify([
      source.source, source.permit, source.requestDigest, envelopeDigest(source), source.authorizedAt,
    ])).digest('hex');
  }
  return createHmac('sha256', ring.proof)
    .update(JSON.stringify(['engine-transport-v1', envelopeDigest(source), source.authorizedAt])).digest('hex');
}

export function verifySource(env: unknown, value: unknown): value is ClaimSource {
  try {
    return validSource(value) && constantTimeTextEqual(value.proof, transportProof(transportRing(env), value));
  } catch { return false; }
}

// A claim authorizes a send. Its proof must never double as evidence of the
// provider's answer. Only the spent binding, not the envelope, survives cleanup.
export function rejectionProof(env: Record<string, unknown>, digest: string) {
  if (!requireInstallationScope(env)) throw new Error('invalid_engine_transport');
  return createHmac('sha256', transportRing(env).proof)
    .update(JSON.stringify(['hosted-claude-rejected-v1', digest])).digest('hex');
}

export function verifyRejection(env: Record<string, unknown>, digest: string, proof?: string) {
  try {
    return typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) &&
      typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof) &&
      constantTimeTextEqual(proof, rejectionProof(env, digest));
  } catch { return false; }
}
