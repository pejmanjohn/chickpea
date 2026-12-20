import { createHash, timingSafeEqual } from 'node:crypto';
import { isQaTarget } from '../config/qa-targets.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { cloudflareWorkerVersionId } from '../config/cloudflare-version.ts';
import { decodeRecoverySecret } from '../auth/recovery-secret.ts';
import { SETUP_CAPABILITY_DIGEST_BINDING } from '../auth/setup-capability.mjs';
import { loadWorkerCredentialKeyring } from '../slack/credential-keyring.ts';
import type { GatewayDeploymentClient } from '../slack/gateway/client.ts';
import type { GatewaySessionStatusSnapshot } from '../slack/gateway/session-runner.ts';

export const ENVIRONMENT_AUTHORITY_PATH = '/internal/environment/authority';
const READ_TOKEN = 'CHICKPEA_ENV_AUTHORITY_READ_TOKEN';
const SOURCE_BINDINGS = {
  auth: 'CHICKPEA_AUTH_SECRET',
  cookie: 'CHICKPEA_AUTH_SECRET',
  signing: 'slack.gateway.deploymentIdentity.v1.deploymentId',
  recovery: 'CHICKPEA_RECOVERY_TOKEN',
  setup: 'CHICKPEA_SETUP_CAPABILITY_DIGEST',
  encryption: 'CHICKPEA_CREDENTIAL_KEY_CURRENT_ID+CHICKPEA_CREDENTIAL_KEY_<ID>',
};

/** Dedicated host-side setup attestation, not an Admin or end-user test API. */
export async function environmentAuthorityResponse(input: {
  authorization: string | undefined;
  env: PlatformEnv;
  gateway: () => Pick<GatewayDeploymentClient, 'installationAuthority' | 'call'>;
  session: () => Promise<GatewaySessionStatusSnapshot>;
  now?: () => number;
  memberCleanup?: boolean;
}): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };
  const token = input.env[READ_TOKEN];
  const supplied = input.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  const target = input.env.CHICKPEA_ENV_TARGET;
  if (!isQaTarget(target)
    || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)
    || !supplied || !timingSafeEqual(Buffer.from(token), Buffer.from(supplied))) {
    return new Response('{}', { status: 404, headers });
  }
  let stage = 'worker_version';
  try {
    const version = cloudflareWorkerVersionId(input.env);
    if (!version) throw new Error('missing version');
    if (input.memberCleanup) {
      stage = 'member_cleanup';
      const { deploymentServesManyInstallations } = await import('../config/installation-scope.ts');
      if (deploymentServesManyInstallations(input.env) || input.env.ENGINE || !input.env.CHICKPEA_ENV_CLAIM_NONCE ||
          input.env.CHICKPEA_ENGINE_MEMBER_KEY_ID || input.env.CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED ||
          input.env.CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED !== undefined) throw new Error();
      const ring = loadWorkerCredentialKeyring(input.env);
      if (ring.currentKeyId.startsWith('engine_')) throw new Error();
      const { tagStateStub } = await import('../config/state-rpc.ts');
      const rows = await tagStateStub(input.env).encryptedCredentialCensus();
      if (!rows.ok) throw new Error();
      let empty = !rows.value.some(row => row.credentialClass === 'engine_subscription' || row.keyId.startsWith('engine_'));
      if (empty) {
        const control = await tagStateStub(input.env).hasCodexConnections();
        if (!control.ok || typeof control.value !== 'boolean') throw new Error();
        empty = !control.value;
      }
      return Response.json({ version, target, empty }, { headers });
    }
    stage = 'installation';
    const gateway = input.gateway();
    const installation = await gateway.installationAuthority();
    if (installation.health === 'revoked') throw new Error('revoked');
    stage = 'slack_identity';
    const auth = await gateway.call('auth.test', {});
    const binding = installation.binding;
    if (auth.ok !== true || auth.team_id !== binding.workspaceId || auth.user_id !== binding.botUserId
      || (auth.app_id !== undefined && auth.app_id !== binding.appId)) throw new Error('Slack identity mismatch');
    stage = 'session_read';
    const session = await input.session();
    stage = 'session_version';
    if (session.versionId !== version) throw new Error('stale session');
    stage = 'session_health';
    if (!session.healthy) throw new Error('unhealthy session');
    stage = 'credential_fingerprints';
    const authKey = decodeRecoverySecret(requiredString(input.env.CHICKPEA_AUTH_SECRET));
    const recoveryKey = decodeRecoverySecret(requiredString(input.env.CHICKPEA_RECOVERY_TOKEN));
    const keyring = loadWorkerCredentialKeyring(input.env);
    const encryptionKey = decodeRecoverySecret(requiredString(keyring.keys[keyring.currentKeyId]));
    const setupDigest = decodeRecoverySecret(requiredString(input.env[SETUP_CAPABILITY_DIGEST_BINDING]));
    return Response.json({
      schemaVersion: 'chickpea-environment-runtime-authority/v2',
      target, observedAt: new Date((input.now ?? Date.now)()).toISOString(),
      secretFingerprints: {
        schemaVersion: 'chickpea-environment-runtime-secret-fingerprints/v2',
        sourceBindings: SOURCE_BINDINGS,
        fingerprints: {
          auth: fingerprint(authKey), cookie: fingerprint(authKey),
          signing: fingerprint(binding.deploymentId), recovery: fingerprint(recoveryKey),
          setup: fingerprint(setupDigest), encryption: fingerprint(encryptionKey),
        },
      },
      slack: {
        teamId: binding.workspaceId, appId: binding.appId,
        botUserId: binding.botUserId, replySenderId: binding.botUserId,
        scopes: [...installation.grantedScopes].sort(),
      },
      transportAuthority: {
        healthy: session.healthy, phase: session.phase, detail: null,
        generation: session.generation, versionId: session.versionId,
      },
    }, { headers });
  } catch {
    // Only this locally chosen stage leaves the boundary, never remote error
    // text, environment values, credential values, or message content.
    return Response.json({ error: 'environment_authority_unavailable', stage }, { status: 503, headers });
  }
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('missing binding');
  return value;
}

function fingerprint(value: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}
