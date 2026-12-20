import type { CredentialKeyring } from './secret-envelope.ts';

export const WORKER_CREDENTIAL_CURRENT_ID = 'CHICKPEA_CREDENTIAL_KEY_CURRENT_ID';
export const WORKER_CREDENTIAL_KEY_PREFIX = 'CHICKPEA_CREDENTIAL_KEY_';

export function loadWorkerCredentialKeyring(env: { [name: `CHICKPEA_CREDENTIAL_KEY_${string}`]: unknown }): CredentialKeyring {
  const currentKeyId = typeof env[WORKER_CREDENTIAL_CURRENT_ID] === 'string'
    ? String(env[WORKER_CREDENTIAL_CURRENT_ID]).trim()
    : '';
  if (!currentKeyId) {
    throw new Error(
      'Cloudflare Slack credential encryption is not provisioned; deploy with npm run deploy to mint the versioned Worker key slots.',
    );
  }
  requireKeyId(currentKeyId);
  const keys: Record<string, string> = {};
  for (const name of Object.keys(env)) {
    if (name === WORKER_CREDENTIAL_CURRENT_ID || !name.startsWith(WORKER_CREDENTIAL_KEY_PREFIX)) {
      continue;
    }
    const value = env[name as `CHICKPEA_CREDENTIAL_KEY_${string}`];
    if (typeof value !== 'string' || !value.trim()) continue;
    const keyId = name.slice(WORKER_CREDENTIAL_KEY_PREFIX.length).toLowerCase();
    requireEncodedKey(value);
    keys[keyId] = value;
  }
  // Key IDs are normalized to lower-case in Worker slot names. Reject a
  // current ID that cannot select its exact versioned slot.
  const normalizedCurrent = currentKeyId.toLowerCase();
  if (!keys[normalizedCurrent]) {
    throw new Error(
      `Cloudflare Slack credential key slot ${workerCredentialKeySlot(currentKeyId)} is missing; restore it before serving traffic.`,
    );
  }
  return { currentKeyId: normalizedCurrent, keys };
}

export function workerCredentialKeySlot(keyId: string): string {
  return `${WORKER_CREDENTIAL_KEY_PREFIX}${requireKeyId(keyId).toUpperCase()}`;
}

export function requireEncodedKey(value: string): void {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new Error('Slack credential encryption key material is invalid.');
  }
}

export function requireKeyId(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)) {
    throw new Error('Slack credential encryption key ID is invalid.');
  }
  return value;
}
