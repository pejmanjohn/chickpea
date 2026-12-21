import { createHash } from 'node:crypto';
import type { SlackSecretEnvelope } from '../slack/secret-envelope.ts';
export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
export const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export function validSeal(envelope: SlackSecretEnvelope) {
  return envelope.version === 1 && envelope.algorithm === 'AES-GCM-256' &&
    /^[\w-]{1,64}$/.test(envelope.keyId) && /^[\w-]{16}$/.test(envelope.nonce) &&
    /^[\w-]{24,131072}$/.test(envelope.ciphertext);
}
