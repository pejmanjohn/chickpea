import { subscriptionProviders, expiringSubscription, pictureProvider } from './engine-spec.ts';
import * as v from 'valibot';
import { sha256HexNode } from '../../security/digest.ts';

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

export function envelopeDigest(s: Omit<ClaimSource | PictureSource, 'proof'>) {
  const { version, algorithm, keyId, nonce, ciphertext } = s.accessEnvelope;
  return sha256HexNode(JSON.stringify([s.bindingDigest, s.expiresAt, version, algorithm, keyId, nonce, ciphertext]));
}

// A picture permit is not a model claim, even on the same connection revision.
export const pictureSource = v.pipe(v.strictObject({
  ...shape.entries, source: v.literal('workspace-picture-v1'), provider: v.literal(pictureProvider),
  expiresAt: time, permit: id, requestDigest: hash,
}), v.check(s => s.ref === 'workspace_subscription.' + s.provider + '.access' &&
  s.generation !== s.revision && bindingDigest(s) === s.bindingDigest));
export type PictureSource = v.InferOutput<typeof pictureSource>;
