import { createHmac, hkdfSync } from 'node:crypto';
import { envelopeDigest, validSource, type ClaimSource } from '../sandbox/native/engine-source-contract.ts';
import { constantTimeTextEqual } from '../security/constant-time.ts';
import { requireInstallationScope } from './installation-scope.ts';
import type { FrozenModelRoute } from './model-route-record.ts';
import type { PlatformEnv } from './state-backend.ts';

/** The Agent verifies a hosted owner reply before sending a claim or permit.
 * Keep this verifier independent of the seal ring and all issuance code. */
export function hostedSourceRefusal(env: PlatformEnv, value: ClaimSource, provider: ClaimSource['provider'], binding: NonNullable<FrozenModelRoute['connection']>) {
  try {
    const id = requireInstallationScope(env)?.installationId;
    if (!value || typeof value !== 'object') return 'source_shape';
    if (!id || value.installationId !== id) return 'source_installation';
    if (value.provider !== provider) return 'source_provider';
    if (value.workspaceId !== binding.workspaceId) return 'source_workspace';
    if (value.ref !== binding.ref) return 'source_ref';
    if (value.generation !== binding.generation) return 'source_generation';
    if (value.selectionRevision !== binding.selectionRevision) return 'source_selection';
    if ((value.expiresAt !== null) !== (provider === 'openai')) return 'source_expiry';
    if (!validSource(value)) return 'source_shape';
    const key = env.CHICKPEA_ENGINE_TRANSPORT_KEY;
    if (typeof key !== 'string' || !/^[\w-]{43}$/.test(key) || Buffer.from(key, 'base64url').toString('base64url') !== key) return 'transport_key';
    const proof = hkdfSync('sha256', Buffer.from(key, 'base64url'), 'engine_transport.hosted.v1',
      JSON.stringify([id, 'proof']), 32);
    const expected = createHmac('sha256', Buffer.from(proof))
      .update(JSON.stringify(['engine-transport-v1', envelopeDigest(value), value.authorizedAt])).digest('hex');
    if (!constantTimeTextEqual(value.proof, expected)) return 'source_proof';
  } catch { return 'source_proof'; }
}
