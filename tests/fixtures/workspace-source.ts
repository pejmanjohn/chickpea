import { randomUUID } from 'node:crypto';
import { transportContext, transportRing, transportProof } from '../../src/config/engine-transport-keys.ts';
import { bindingDigest, envelopeDigest, type ClaimSource } from '../../src/sandbox/native/engine-source-contract.ts';
import { encryptSlackSecretEnvelope } from '../../src/slack/secret-envelope.ts';

export const transport = { CHICKPEA_ENGINE_TRANSPORT_KEY: Buffer.alloc(32, 7).toString('base64url') };
export const installation = 'synthetic_installation';
export const accountId = 'fixture-account';
export const expiresAt = Date.now() + 86_400_000;
export const accessToken = 'fabricated.' + Buffer.from(JSON.stringify({
  exp: Math.ceil(expiresAt / 1000), 'https://api.openai.com/auth': { chatgpt_account_id: accountId },
})).toString('base64url') + '.unsigned';

export async function workspaceSource(provider: ClaimSource['provider'] = 'anthropic', id = installation, token = 'fixture',
  selected?: Pick<ClaimSource, 'generation' | 'revision' | 'selectionRevision' | 'workspaceId'>) {
  const identity = { installationId: id, workspaceId: 'synthetic_workspace', provider, ref: 'workspace_subscription.' + provider + '.access',
    generation: randomUUID(), revision: randomUUID(), selectionRevision: randomUUID(), ...selected };
  return sealSource(identity, token);
}

export async function sealSource(identity: Pick<ClaimSource, 'installationId' | 'workspaceId' | 'provider' | 'ref' |
  'generation' | 'revision' | 'selectionRevision'>, token = 'fixture') {
  const { provider } = identity;
  const ring = transportRing(transport);
  const accessEnvelope = await encryptSlackSecretEnvelope(ring, transportContext(identity), provider === 'anthropic'
    ? { token } : { accountId, accessToken, expiresAt: String(expiresAt) });
  const source = { ...identity, version: 1, source: 'workspace-subscription', bindingDigest: bindingDigest(identity),
    accessEnvelope: { ...accessEnvelope, keyId: 'transport_v1' }, expiresAt: provider === 'anthropic' ? null : expiresAt, authorizedAt: Date.now() } as const;
  return { ...source, proof: transportProof(ring, source) };
}
export function scopeOf(source: ClaimSource) {
  return { deploymentId: source.installationId, seal: envelopeDigest(source), bindingDigest: source.bindingDigest };
}

export const claudeSource = await workspaceSource();
export const codexSource = await workspaceSource('openai');
