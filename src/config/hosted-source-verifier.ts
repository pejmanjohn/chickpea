import type { OccurrenceTarget } from '../sandbox/native/engine-host.ts';
import { createHmac, hkdfSync } from 'node:crypto';
import timers from 'node:timers/promises';
import { envelopeDigest, validSource, type ClaimSource } from '../sandbox/native/engine-source-contract.ts';
import { constantTimeTextEqual } from '../security/constant-time.ts';
import { requireInstallationScope } from './installation-scope.ts';
import type { FrozenModelRoute } from './model-route-record.ts';
import type { PlatformEnv } from './state-backend.ts';

/** The Agent verifies a hosted owner reply before sending a claim or permit.
 * Keep this verifier independent of the seal ring and all issuance code. */
export function hostedSourceRefusal(env: PlatformEnv, value: ClaimSource, provider: ClaimSource['provider'],
  binding: NonNullable<FrozenModelRoute['connection']>, occurrence?: {
    nonce: string; target: OccurrenceTarget; route: FrozenModelRoute; proof: string | undefined;
  }) {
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
    if (occurrence && (!occurrence.proof || !constantTimeTextEqual(occurrence.proof,
      occurrencePermit(Buffer.from(proof), expected, occurrence.nonce, occurrence.target, occurrence.route)))) return 'source_proof';
  } catch { return 'source_proof'; }
}

const MAX_CLOCK_LEAD_MS = 5_000;

/** The owner stamps a source with its own machine's clock, which can run ahead
 * of this one. Wait out a short lead so the source is never used before its
 * time. False when the lead is too long to be a clock difference. */
export async function sourceStarted({ authorizedAt }: ClaimSource, by: number) {
  const lead = authorizedAt - Date.now();
  if (lead <= 1000) return true;
  if (lead > MAX_CLOCK_LEAD_MS || authorizedAt >= by) return false;
  await timers.setTimeout(lead);
  return true;
}

// The companion still receives its v1 seal. Bind the owner's answer to this
// Agent's single pending permit, even across retries on the same connection.
export function occurrencePermit(key: Buffer, proof: string, nonce: string, target: OccurrenceTarget, route: FrozenModelRoute) {
  return createHmac('sha256', key).update(JSON.stringify(['occurrence-permit-v1', proof, nonce, target.occurrenceId,
    target.instanceId, target.submissionId, target.firstJobId, target.agentId, target.runsAsMembershipId,
    target.engine, target.model, target.expiresAt, route.incarnation, route.tableRevision, route.modelsPolicyId,
    route.sendPolicyId, route.connection?.endpointPolicyId])).digest('hex');
}
