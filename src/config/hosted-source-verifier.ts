import { createHmac, hkdfSync } from 'node:crypto';
import { envelopeDigest, validSource, type ClaimSource } from '../sandbox/native/engine-source-contract.ts';
import { constantTimeTextEqual } from '../security/constant-time.ts';
import { requireInstallationScope } from './installation-scope.ts';
import type { PlatformEnv } from './state-backend.ts';

/** The Agent verifies a hosted owner reply before sending a claim or permit.
 * Keep this verifier independent of the seal ring and all issuance code. */
export function verifyHostedSource(env: PlatformEnv, value: unknown): value is ClaimSource {
  try {
    const id = requireInstallationScope(env)?.installationId;
    if (!id || !validSource(value) || value.installationId !== id || value.provider !== 'anthropic') return false;
    const key = env.CHICKPEA_ENGINE_TRANSPORT_KEY;
    if (typeof key !== 'string' || !/^[\w-]{43}$/.test(key) || Buffer.from(key, 'base64url').toString('base64url') !== key) return false;
    const proof = hkdfSync('sha256', Buffer.from(key, 'base64url'), 'engine_transport.hosted.v1',
      JSON.stringify([id, 'proof']), 32);
    const expected = createHmac('sha256', Buffer.from(proof))
      .update(JSON.stringify(['engine-transport-v1', envelopeDigest(value), value.authorizedAt])).digest('hex');
    return constantTimeTextEqual(value.proof, expected);
  } catch { return false; }
}
