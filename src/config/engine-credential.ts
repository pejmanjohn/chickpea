import { createHash } from 'node:crypto';
import {
  decryptSlackSecretEnvelope, encryptSlackSecretEnvelope,
  type CredentialKeyring, type SlackSecretEnvelopeContext,
} from '../slack/secret-envelope.ts';
import type { FundingEngine } from './agent-funding.ts';
import type { EncryptedCredentialRevision, EncryptedCredentialStore } from './settings-store.ts';

// Load on demand. Supply the standalone installation's own store and the
// deploymentId from slack.gateway.deploymentIdentity.v1 (gateway/identity.ts).
// Never substitute a shared object name such as "singleton".
interface Installation {
  store: EncryptedCredentialStore;
  installationId: string;
  engine: FundingEngine;
}

export interface EngineCredentialScope extends Installation {
  keyring: CredentialKeyring | undefined;
  ownerMembershipId: string;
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

function checkId(id: string): void {
  if (typeof id !== 'string' || !id || id.length > 256 || id.trim() !== id) throw new EngineCredentialError('invalid');
}

function key({ installationId, engine }: Installation): string {
  checkId(installationId);
  if (engine !== 'claude-code') throw new EngineCredentialError('invalid');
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
function binding(scope: Omit<EngineCredentialScope, 'keyring'>, contextId: string): SlackSecretEnvelopeContext {
  const purpose = 'engine_subscription';
  const { installationId, ownerMembershipId, engine } = scope;
  checkId(ownerMembershipId);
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
  checkId(scope.ownerMembershipId);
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
    // Vendor format is a connect-time rule. Keep older sealed bearers header-safe.
    if (Object.keys(secrets).length !== 1 || !secrets.token || !/^[!-~]+$/.test(secrets.token)) throw new Error();
    return secrets.token;
  } catch {
    throw new EngineCredentialError('damaged');
  }
}

/** Only after a spend. Keep this closure local to outbound, never pass it over RPC. */
export async function openEngineCredentialForOutboundOnly(scope: EngineCredentialScope, expectedRevision: string) {
  const token = await open(await current(scope, expectedRevision));
  return Object.freeze({ revealPlaintextForAuthorizationHeader: () => token });
}

async function save(
  scope: EngineCredentialScope, expectedRevision: string | null, token: string, rewrapContext?: SlackSecretEnvelopeContext,
): Promise<Present> {
  const name = key(scope);
  const context = rewrapContext ?? binding(scope, crypto.randomUUID());
  const envelope = await encryptSlackSecretEnvelope(requireRing(scope.keyring), context, { token })
    .catch(() => { throw new EngineCredentialError('keyring_unavailable'); });
  const row = await scope.store.replaceEncryptedCredentialRevision({
    key: name, expectedRevision, revision: context.revision, contextId: context.deploymentId, envelope,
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
  await removeEngineCredential(scope, expectedRevision);
}

/** Trusted installation maintenance only. Never use a candidate match to authorize a spend. */
export async function findEngineCredentialOwner(
  scope: Installation, candidateMembershipIds: readonly string[],
): Promise<{ kind: 'absent' } | { kind: 'unmatched'; revision: string } |
    { kind: 'matched'; revision: string; ownerMembershipId: string }> {
  const name = key(scope);
  const row = await scope.store.getEncryptedCredentialRevision(name);
  if (!row) return { kind: 'absent' };
  if (row.key !== name || !/^[A-Za-z0-9_-]{43}$/.test(row.revision)) throw new EngineCredentialError('damaged');
  const { revision, contextId } = row;
  for (const ownerMembershipId of candidateMembershipIds) {
    if (binding({ ...scope, ownerMembershipId }, contextId).revision === revision) {
      return { kind: 'matched', revision, ownerMembershipId };
    }
  }
  return { kind: 'unmatched', revision };
}

/** Owner-authorized recovery. The selected installation store is the deletion boundary. */
export async function removeEngineCredential(scope: Installation, expectedRevision: string): Promise<void> {
  if (typeof expectedRevision !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(expectedRevision)) {
    throw new EngineCredentialError('invalid');
  }
  if (!await scope.store.deleteEncryptedCredentialRevision(key(scope), expectedRevision)) {
    throw new EngineCredentialError('conflict');
  }
}

// Before retiring a key, rewrap engine_subscription for its matched owner or
// remove the orphan by revision. Confirm zero old-key rows in the settings census.
// Serialize key rotations. A rewrap keeps the pinned credential and its entire
// binding, with a fresh AES-GCM nonce. Replacement still changes the revision.
export async function rewrapEngineCredential(scope: EngineCredentialScope, expectedRevision: string) {
  const found = await current(scope, expectedRevision);
  const token = await open(found);
  if (found.row.envelope.keyId === found.ring.currentKeyId) return metadata(scope, found.row);
  return save(scope, expectedRevision, token, found.context);
}
