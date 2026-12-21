import { hkdfSync } from 'node:crypto';
import type { CredentialKeyring } from '../slack/secret-envelope.ts';

type Purpose = 'access' | 'refresh' | 'pending' | 'browser-assertion' | 'key-revision';

// An access-only consumer gets the derived access slots, never a root or state key.
export function workspaceKey(secret: string, purpose: Purpose) {
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'base64url'), 'workspace_subscription.v1', purpose, 32));
}

export function workspaceStateKey(ring: CredentialKeyring, purpose: 'browser-assertion' | 'key-revision') {
  return workspaceKey(ring.keys[ring.currentKeyId]!, purpose);
}
