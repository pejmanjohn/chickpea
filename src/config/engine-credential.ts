import { createHash } from 'node:crypto';
import {
  decryptSlackSecretEnvelope, encryptSlackSecretEnvelope,
  type CredentialKeyring, type SlackSecretEnvelopeContext,
} from '../slack/secret-envelope.ts';
import type { FundingEngine } from './agent-funding.ts';
import type { EncryptedCredentialRevision, EncryptedCredentialStore } from './settings-store.ts';

// Load on demand. The caller supplies the standalone installation's own store,
// its stable identity and the verified membership. No owner index in app_settings.
export interface EngineCredentialScope {
  store: EncryptedCredentialStore;
  keyring: CredentialKeyring | undefined;
  installationId: string;
  ownerMembershipId: string;
  engine: FundingEngine;
}

type Present = {
  kind: 'present';
  engine: FundingEngine;
  ownerMembershipId: string;
  revision: string;
  createdAt: number;
  updatedAt: number;
};
export type EngineCredential = { kind: 'absent' } | Present;

export class EngineCredentialError extends Error {
  readonly code: 'invalid' | 'conflict' | 'keyring_unavailable' | 'binding_mismatch' | 'damaged';
  constructor(code: EngineCredentialError['code']) {
    super(`Engine credential: ${code}`);
    this.code = code;
  }
}

function key({ installationId, ownerMembershipId, engine }: EngineCredentialScope): string {
  if (engine !== 'claude-code' || [installationId, ownerMembershipId].some(id =>
    typeof id !== 'string' || !id || id.length > 256 || id.trim() !== id)) {
    throw new EngineCredentialError('invalid');
  }
  return `engine_subscription.${engine}`;
}

function validateToken(token: string): void {
  // Claude OAuth only. Reserve the daemon's entire synthetic bearer prefix
  // (daemon-protocol.ts enginePlaceholder) and the old fixed placeholder.
  if (typeof token !== 'string' || token.length > 4096 ||
      !/^sk-ant-oat01-(?!cpe-|placeholder)[A-Za-z0-9_-]{32,}$/.test(token)) {
    throw new EngineCredentialError('invalid');
  }
}

function requireRing(ring: CredentialKeyring | undefined, id = ring?.currentKeyId): CredentialKeyring {
  if (!ring?.keys || !id || !Object.hasOwn(ring.keys, id) || !/^[A-Za-z0-9_-]{43}$/.test(ring.keys[id] ?? '')) {
    throw new EngineCredentialError('keyring_unavailable');
  }
  return ring;
}

// The random context makes every revision fresh even on reconnect. This
// comparison catches a wrong caller context without decrypting at admission.
// It is NOT authority: AES-GCM authenticates the whole tuple before use.
function binding(scope: EngineCredentialScope, contextId: string): SlackSecretEnvelopeContext {
  const purpose = 'engine_subscription';
  const { installationId, ownerMembershipId, engine } = scope;
  const revision = createHash('sha256').update(JSON.stringify([
    purpose, installationId, ownerMembershipId, engine, contextId,
  ])).digest('base64url');
  return {
    purpose, deploymentId: contextId, identityClass: 'workspace_installation',
    identityId: installationId, appId: engine, teamId: ownerMembershipId, revision,
  };
}

function metadata(scope: EngineCredentialScope, row: EncryptedCredentialRevision): Present {
  return {
    kind: 'present', ownerMembershipId: scope.ownerMembershipId, engine: scope.engine,
    revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

async function lookup(scope: EngineCredentialScope, expected?: string) {
  const name = key(scope);
  const ring = requireRing(scope.keyring);
  const row = await scope.store.getEncryptedCredentialRevision(name);
  if (!row) return undefined;
  if (expected !== undefined && row.revision !== expected) throw new EngineCredentialError('conflict');
  const context = binding(scope, row.contextId);
  if (row.key !== name || row.revision !== context.revision) throw new EngineCredentialError('binding_mismatch');
  if (!Number.isSafeInteger(row.createdAt) || !Number.isSafeInteger(row.updatedAt) ||
      row.createdAt < 0 || row.updatedAt < row.createdAt || !row.envelope?.keyId) {
    throw new EngineCredentialError('damaged');
  }
  return { row, context, ring: requireRing(ring, row.envelope.keyId) };
}

export async function readEngineCredential(scope: EngineCredentialScope): Promise<EngineCredential> {
  const found = await lookup(scope);
  return found ? metadata(scope, found.row) : { kind: 'absent' };
}

async function current(scope: EngineCredentialScope, expected: string) {
  if (typeof expected !== 'string' || !expected) throw new EngineCredentialError('invalid');
  const found = await lookup(scope, expected);
  if (!found) throw new EngineCredentialError('conflict');
  return found;
}

async function open(found: Awaited<ReturnType<typeof current>>): Promise<string> {
  try {
    const secrets = await decryptSlackSecretEnvelope(found.ring, found.context, found.row.envelope);
    if (Object.keys(secrets).length !== 1 || !secrets.token) throw new Error();
    validateToken(secrets.token);
    return secrets.token;
  } catch {
    throw new EngineCredentialError('damaged');
  }
}

/** Only after a spend. The closure keeps the bearer out of inspection and serialization. */
export async function openEngineCredentialForOutboundOnly(scope: EngineCredentialScope, expectedRevision: string) {
  const token = await open(await current(scope, expectedRevision));
  return Object.freeze({ revealPlaintextForAuthorizationHeader: () => token });
}

async function save(scope: EngineCredentialScope, expectedRevision: string | null, token: string): Promise<Present> {
  const name = key(scope);
  const contextId = crypto.randomUUID();
  const context = binding(scope, contextId);
  const envelope = await encryptSlackSecretEnvelope(requireRing(scope.keyring), context, { token })
    .catch(() => { throw new EngineCredentialError('keyring_unavailable'); });
  const row = await scope.store.replaceEncryptedCredentialRevision({
    key: name, expectedRevision, revision: context.revision, contextId, envelope,
  });
  if (!row) throw new EngineCredentialError('conflict');
  return metadata(scope, row);
}

export async function writeEngineCredential(scope: EngineCredentialScope, expectedRevision: string | null, token: string) {
  validateToken(token);
  if (expectedRevision !== null) await current(scope, expectedRevision);
  return save(scope, expectedRevision, token);
}

export async function disconnectEngineCredential(scope: EngineCredentialScope, expectedRevision: string): Promise<void> {
  await current(scope, expectedRevision);
  if (!await scope.store.deleteEncryptedCredentialRevision(key(scope), expectedRevision)) {
    throw new EngineCredentialError('conflict');
  }
}

export async function rewrapEngineCredential(scope: EngineCredentialScope, expectedRevision: string) {
  const found = await current(scope, expectedRevision);
  const token = await open(found);
  if (found.row.envelope.keyId === found.ring.currentKeyId) return metadata(scope, found.row);
  return save(scope, expectedRevision, token);
}
