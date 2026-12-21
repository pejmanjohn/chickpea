import { subscriptionProviders, expiringSubscription } from './engine-spec.ts';
import * as v from 'valibot';
import { createHmac } from 'node:crypto';
import { sha256HexNode } from '../../security/digest.ts';
import { constantTimeTextEqual } from '../../security/constant-time.ts';
import type { CredentialKeyring } from '../../slack/secret-envelope.ts';

const id = v.pipe(v.string(), v.uuid());
const coordinate = v.pipe(v.string(), v.nonEmpty(), v.maxLength(256));
const time = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const hash = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
const keyId = 'transport_v1';
const shape = v.strictObject({
  version: v.literal(1), source: v.literal('workspace-subscription'),
  installationId: coordinate, workspaceId: coordinate, provider: v.picklist(subscriptionProviders),
  ref: coordinate, selectionRevision: id, generation: id, revision: id, bindingDigest: hash,
  expiresAt: v.nullable(time), authorizedAt: time, proof: hash,
  accessEnvelope: v.strictObject({
    version: v.literal(1), algorithm: v.literal('AES-GCM-256'), keyId: v.literal(keyId),
    nonce: v.pipe(v.string(), v.regex(/^[\w-]{16}$/)), ciphertext: v.pipe(v.string(), v.regex(/^[\w-]{24,16384}$/)),
  }),
});
export type ClaimSource = v.InferOutput<typeof shape>;
type Identity = Pick<ClaimSource, 'installationId' | 'workspaceId' | 'provider' | 'ref' | 'selectionRevision' | 'generation' | 'revision'>;

export function sourceGeneration(s: Identity) {
  return sha256HexNode(JSON.stringify(['workspace-subscription', 1, s.installationId, s.workspaceId,
    s.provider, s.ref, s.selectionRevision, s.generation]));
}

export function bindingDigest(s: Identity) {
  return sha256HexNode(JSON.stringify([sourceGeneration(s), s.revision]));
}

export const claimSource = v.pipe(shape, v.check(s => s.ref === 'workspace_subscription.' + s.provider + '.access' &&
  (s.provider === expiringSubscription) === (s.expiresAt !== null) && s.generation !== s.revision && bindingDigest(s) === s.bindingDigest));

export function validSource(value: unknown): value is ClaimSource { return v.is(claimSource, value); }

export function transportRing(env: unknown): CredentialKeyring {
  const key = (env as Record<string, unknown>)?.CHICKPEA_ENGINE_TRANSPORT_KEY;
  if (typeof key !== 'string' || !/^[\w-]{43}$/.test(key) || Buffer.from(key, 'base64url').toString('base64url') !== key) {
    throw new Error('invalid_engine_transport');
  }
  return { currentKeyId: keyId, keys: { [keyId]: key } };
}

export function transportContext(s: Identity) {
  return { purpose: 'workspace_subscription', identityClass: 'workspace_installation', identityId: s.installationId,
    teamId: s.workspaceId, appId: JSON.stringify([s.provider, 'subscription', s.ref]),
    deploymentId: s.generation, revision: s.revision } as const;
}

export function envelopeDigest(s: Omit<ClaimSource, 'proof'>) {
  const { version, algorithm, keyId, nonce, ciphertext } = s.accessEnvelope;
  return sha256HexNode(JSON.stringify([s.bindingDigest, s.expiresAt, version, algorithm, keyId, nonce, ciphertext]));
}

// Confirm matching transport slots at claim without opening the access payload.
export function transportProof(ring: CredentialKeyring, source: Omit<ClaimSource, 'proof'>) {
  return createHmac('sha256', Buffer.from(ring.keys[keyId]!, 'base64url'))
    .update(JSON.stringify(['engine-transport-v1', envelopeDigest(source), source.authorizedAt])).digest('hex');
}

export function verifySource(env: unknown, value: unknown): value is ClaimSource {
  try {
    return validSource(value) && constantTimeTextEqual(value.proof, transportProof(transportRing(env), value));
  } catch { return false; }
}
