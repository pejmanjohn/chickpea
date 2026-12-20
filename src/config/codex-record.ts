import { createHash } from 'node:crypto';
import type { SlackSecretEnvelope } from '../slack/secret-envelope.ts';
import type { StateDb } from '../state/state-db.ts';
import type { EncryptedCredentialRevision as Row } from './settings-store.ts';
import { codexKeys, CODEX_STATE_PREFIX } from './engine-credential-keys.ts';

export type CodexActive = { generation: string; revision: string; expiresAt: number };
export type RenewalOperation = {
  id: string; generation: string; revision: string; deadline: number; resend: boolean;
};
type StoredActive = CodexActive & {
  accessProof?: string;
  operation?: RenewalOperation;
  lastAttempt?: number;
  recovery?: 'lost' | 'transport' | 'exhausted';
};
export type CodexPending = { attempt: string; baseG: string | null; deadline: number; interval: number; nextPollAt: number };
export type CodexControl = { version: 1; active?: StoredActive; pending?: CodexPending };

export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
export const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export function parse(raw: string | undefined): CodexControl | undefined {
  if (raw === undefined) return { version: 1 };
  try {
    const value = JSON.parse(raw);
    if (value?.version !== 1 || (!value.active && !value.pending)) return;
    const { active, pending } = value;
    if (active && (typeof active.generation !== 'string' || typeof active.revision !== 'string' ||
        active.generation === active.revision || !uuid.test(active.generation) || !uuid.test(active.revision) || !positive(active.expiresAt))) return;
    if (pending && (typeof pending.attempt !== 'string' || !uuid.test(pending.attempt) || pending.baseG !== (active?.generation ?? null) ||
        !positive(pending.deadline) || !positive(pending.interval) || !positive(pending.nextPollAt) ||
        pending.nextPollAt > pending.deadline)) return;
    return value;
  } catch { return; }
}

export function validSeal(envelope: SlackSecretEnvelope) {
  return envelope.version === 1 && envelope.algorithm === 'AES-GCM-256' &&
    /^[\w-]{1,64}$/.test(envelope.keyId) && /^[\w-]{16}$/.test(envelope.nonce) &&
    /^[\w-]{24,131072}$/.test(envelope.ciphertext);
}

export function matches(row: Row | undefined, active: StoredActive | undefined, refresh = false) {
  if (!row || !active) return !row && !active;
  return row.contextId === active.generation && row.revision === active.revision &&
    positive(row.createdAt) && row.updatedAt >= row.createdAt && positive(row.updatedAt) && validSeal(row.envelope) &&
    (refresh || active.accessProof === undefined || active.accessProof === digest(active.expiresAt, row.envelope.nonce, row.envelope.ciphertext));
}

// Shared by synchronous funding and authority. Never select refresh ciphertext.
// The proof catches damage to a new mirror. Older v1 rows have only the mirror.
// Only outbound authenticates the access envelope and enforces its sealed expiry.
export function codexPair(db: StateDb, owner: string, selector: string) {
  const [key, refresh, pending] = codexKeys(owner);
  const control = parse(db.get('SELECT value FROM app_settings WHERE key = ?', CODEX_STATE_PREFIX + owner)?.value as string | undefined);
  const active = control?.active;
  if (!active) return;
  const row = db.get(`SELECT a.context_id, a.revision, a.nonce, a.ciphertext, a.created_at, a.updated_at
    FROM app_encrypted_credential_revisions a JOIN app_encrypted_credential_revisions r
      ON r.credential_key = ? AND r.context_id = a.context_id AND r.revision = a.revision AND r.key_id = a.key_id
    WHERE a.credential_key = ? AND a.key_id = ?
      AND a.envelope_version = 1 AND a.envelope_algorithm = 'AES-GCM-256'
      AND r.envelope_version = 1 AND r.envelope_algorithm = 'AES-GCM-256'
      AND r.created_at > 0 AND r.updated_at >= r.created_at
      AND length(r.nonce) = 16 AND r.nonce NOT GLOB '*[^A-Za-z0-9_-]*'
      AND length(r.ciphertext) BETWEEN 24 AND 131072 AND r.ciphertext NOT GLOB '*[^A-Za-z0-9_-]*'`, refresh, key, selector);
  if (!row) return;
  const access: Row = { key, contextId: String(row.context_id), revision: String(row.revision),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), envelope: {
      version: 1, algorithm: 'AES-GCM-256', keyId: selector, nonce: String(row.nonce), ciphertext: String(row.ciphertext),
    } };
  if (!matches(access, active) || access.envelope.ciphertext.length > 16384) return;
  const attempt = db.get('SELECT context_id, revision FROM app_encrypted_credential_revisions WHERE credential_key = ?', pending);
  if (attempt ? attempt.context_id !== control.pending?.attempt || !uuid.test(String(attempt.revision)) :
      control.pending && control.pending.nextPollAt !== control.pending.deadline) return;
  return { access, expiresAt: active.expiresAt };
}
