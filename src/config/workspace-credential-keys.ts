import { hkdfSync } from 'node:crypto';
import type { CredentialKeyring } from '../slack/secret-envelope.ts';
import { deploymentServesManyInstallations, requireInstallationScope } from './installation-scope.ts';
import type { PlatformEnv } from './state-backend.ts';

type Purpose = 'access' | 'refresh' | 'pending' | 'browser-assertion' | 'key-revision';
export const HOSTED_KEY_VERSION = 1;

// Only the verified local env chooses the key domain, never an incoming
// assertion, stored control or envelope. Model key revisions stay unchanged.
export function workspaceKey(secret: string, purpose: Purpose, env: PlatformEnv) {
  if (purpose !== 'key-revision' && deploymentServesManyInstallations(env)) {
    const installationId = requireInstallationScope(env)?.installationId;
    if (!installationId) throw new Error('invalid_connection_scope');
    return Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'base64url'),
      'workspace_subscription.hosted.v' + HOSTED_KEY_VERSION, JSON.stringify([installationId, purpose]), 32));
  }
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'base64url'), 'workspace_subscription.v1', purpose, 32));
}

export function workspaceStateKey(ring: CredentialKeyring, purpose: 'browser-assertion' | 'key-revision', env: PlatformEnv) {
  return workspaceKey(ring.keys[ring.currentKeyId]!, purpose, env);
}
