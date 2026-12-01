/**
 * Custody of connection secrets: the keys, bearer and header values, and
 * OAuth records a connection uses. Every production settings store is this
 * wrapper (`getSettingsStore`, and the state store's own ports), so a caller
 * reads and writes a secret by its settings key as before while the value
 * lives only in the encrypted realm.
 *
 * - A write encrypts in the caller, then one transaction stores the revision
 *   and deletes the key's plaintext row.
 * - A read opens the encrypted revision; with none, it returns the plaintext
 *   row an earlier release wrote, untouched. A revision that will not open
 *   fails the read: it never falls back to an older plaintext value.
 * - A delete removes both forms in one transaction.
 *
 * Every other key passes through unchanged.
 */
import { sha256HexNode, toHex } from '../security/digest.ts';
import { CREDENTIAL_KEYRING_UNAVAILABLE, loadCredentialKeyring } from '../slack/credential-keyring.ts';
import {
  decryptSlackSecretEnvelope,
  encryptSlackSecretEnvelope,
  type CredentialKeyring,
  type SlackSecretEnvelopeContext,
  workspaceCredentialContext,
} from '../slack/secret-envelope.ts';
import { requireInstallationScope } from './installation-scope.ts';
import type {
  CredentialSettingsPatch,
  CredentialSettingsPatchStore,
  EncryptedCredentialCensusStore,
  EncryptedCredentialListingStore,
  EncryptedCredentialRevision,
  EncryptedCredentialWrite,
  ModelCredentialStore,
  PublishModelCredentialInput,
  ReplaceEncryptedCredentialRevisionInput,
  RewrapModelCredentialInput,
  SettingsPatch,
  SettingsStore,
} from './settings-store.ts';
import type { PlatformEnv } from './state-backend.ts';

/** The census class, and the key prefix, of connection secrets in the encrypted realm. */
export const CONNECTION_SECRET_CREDENTIAL_CLASS = 'connection_secret';

const CREDENTIAL_REF = 'connection_[0-9a-f]{32}';
const OAUTH_RECORD = String.raw`oauth\.(?:client|pending|tokens)`;
/**
 * The settings keys that hold a connection secret, as connector-secrets.ts,
 * mcp-secrets.ts, mcp-oauth.ts and api-oauth.ts build them. OAuth leases,
 * cleanup markers and policy rows hold none and stay plaintext.
 */
const CONNECTION_SECRET_KEYS: readonly RegExp[] = [
  /^connection-account\.[a-z0-9][a-z0-9_-]{0,127}\.credential$/,
  new RegExp(String.raw`^connector\.[^.]+\.credential\.${CREDENTIAL_REF}\.(?:credential|${OAUTH_RECORD})$`),
  new RegExp(String.raw`^mcp\.[^.]+\.credential\.${CREDENTIAL_REF}\.(?:bearer|header\..+|${OAUTH_RECORD})$`),
  new RegExp(String.raw`^(?:mcp|connector)\.connection_[^.]*\.account\.${OAUTH_RECORD}$`),
];

export function isConnectionSecretSettingKey(key: string): boolean {
  return CONNECTION_SECRET_KEYS.some((pattern) => pattern.test(key));
}

/** The encrypted-realm key of a connection secret's settings key. */
export function connectionSecretCredentialKey(settingKey: string): string {
  return `${CONNECTION_SECRET_CREDENTIAL_CLASS}.${connectionSecretContextId(settingKey)}`;
}

/** Binds an envelope to the exact settings key it was written for. */
function connectionSecretContextId(settingKey: string): string {
  return sha256HexNode(settingKey);
}

export interface ConnectionSecretCustody {
  /** The deployment keyring, loaded at each use: a path that touches no connection secret never needs it. */
  keyring(): CredentialKeyring;
  /** Under installation tenancy, the installation each secret is bound to, so a copied row does not open. */
  installationId(): string | undefined;
}

/**
 * Custody for the stores `env` reaches. The keyring is read at each use, as
 * the deployment's other readers do, so a Node key rotation reaches a store
 * the process keeps. `keyring` replaces the deployment's, for tests.
 */
export function connectionSecretCustody(
  env: PlatformEnv | undefined,
  keyring?: CredentialKeyring,
): ConnectionSecretCustody {
  return {
    keyring() {
      if (keyring) return keyring;
      try {
        return loadCredentialKeyring(env);
      } catch (cause) {
        throw new ConnectionSecretKeyringUnavailableError(cause);
      }
    },
    installationId: () => requireInstallationScope(env)?.installationId,
  };
}

/** The deployment keyring would not load; transient, like every keyring failure. */
export class ConnectionSecretKeyringUnavailableError extends Error {
  readonly name = 'ConnectionSecretKeyringUnavailableError';
  readonly code = CREDENTIAL_KEYRING_UNAVAILABLE;
  constructor(cause: unknown) {
    super(`Connection secrets cannot be read or saved while the credential keyring is unavailable (${CREDENTIAL_KEYRING_UNAVAILABLE}).`, { cause });
  }
}

/** A stored connection secret will not open. Nothing about it is in the message. */
export class ConnectionSecretUnreadableError extends Error {
  readonly name = 'ConnectionSecretUnreadableError';
  constructor() {
    super('A stored connection secret could not be read.');
  }
}

export type CustodySettingsStore = SettingsStore & EncryptedCredentialListingStore & EncryptedCredentialCensusStore &
  ModelCredentialStore & CredentialSettingsPatchStore;

/** `store` with its connection secrets kept in the encrypted realm under `custody`. */
export function withConnectionSecretCustody(
  store: CustodySettingsStore,
  custody: ConnectionSecretCustody,
): ConnectionSecretSettingsStore {
  return store instanceof ConnectionSecretSettingsStore ? store : new ConnectionSecretSettingsStore(store, custody);
}

/** A value's both stored forms as one read saw them. */
interface StoredSecret {
  /** The encrypted value when a revision exists, else the plaintext row. */
  value: string | undefined;
  revision: string | null;
  plaintext: string | null;
}

/** A part is the envelope's field limit (secret-envelope.ts); a secret is at most 64 Ki code units. */
const PART_LENGTH = 16_384;
const MAX_PARTS = 4;
const APP_ID = 'CONNECTION';

export class ConnectionSecretSettingsStore implements CustodySettingsStore {
  constructor(
    private readonly inner: CustodySettingsStore,
    private readonly custody: ConnectionSecretCustody,
  ) {}

  async getSetting(key: string): Promise<string | undefined> {
    if (!isConnectionSecretSettingKey(key)) return this.inner.getSetting(key);
    const encrypted = await this.readEncrypted(key);
    if (encrypted) return encrypted.value;
    return await this.inner.getSetting(key) ?? (await this.readEncrypted(key))?.value;
  }

  /** Plaintext keys come from one snapshot; each secret is read beside it. */
  async getSettings(keys: readonly string[]): Promise<(string | undefined)[]> {
    if (!keys.some(isConnectionSecretSettingKey)) return this.inner.getSettings(keys);
    const [values, secrets] = await Promise.all([
      this.inner.getSettings(keys),
      Promise.all(keys.map((key) => isConnectionSecretSettingKey(key) ? this.readEncrypted(key) : undefined)),
    ]);
    return Promise.all(values.map(async (value, index) => {
      const key = keys[index]!;
      if (secrets[index]) return secrets[index].value;
      if (value !== undefined || !isConnectionSecretSettingKey(key)) return value;
      // Read again: a replace that committed between the two reads moved it from one form to the other.
      return (await this.readEncrypted(key))?.value;
    }));
  }

  async setSetting(key: string, value: string): Promise<void> {
    if (!isConnectionSecretSettingKey(key)) return this.inner.setSetting(key, value);
    await this.applyCredentialSettingsPatch({ set: [{ key, value }] });
  }

  async deleteSetting(key: string): Promise<void> {
    if (!isConnectionSecretSettingKey(key)) return this.inner.deleteSetting(key);
    await this.applyCredentialSettingsPatch({ delete: [key] });
  }

  async applySettingsPatch(patch: SettingsPatch): Promise<boolean> {
    if (!touchesConnectionSecret(patch)) return this.inner.applySettingsPatch(patch);
    return this.applyCredentialSettingsPatch(patch);
  }

  async applyCredentialSettingsPatch(patch: CredentialSettingsPatch): Promise<boolean> {
    const translated = await this.translate(patch);
    return translated !== undefined && this.inner.applyCredentialSettingsPatch(translated);
  }

  async mergeSettingStringSet(key: string, values: readonly string[]): Promise<string[]> {
    if (isConnectionSecretSettingKey(key)) throw new Error('A connection secret is not a string set.');
    return this.inner.mergeSettingStringSet(key, values);
  }

  getEncryptedCredentialRevision(key: string): Promise<EncryptedCredentialRevision | undefined> {
    return this.inner.getEncryptedCredentialRevision(key);
  }

  replaceEncryptedCredentialRevision(
    input: ReplaceEncryptedCredentialRevisionInput,
  ): Promise<EncryptedCredentialRevision | undefined> {
    return this.inner.replaceEncryptedCredentialRevision(input);
  }

  deleteEncryptedCredentialRevision(key: string, expectedRevision: string): Promise<boolean> {
    return this.inner.deleteEncryptedCredentialRevision(key, expectedRevision);
  }

  listEncryptedCredentialRevisions(prefix: string): Promise<EncryptedCredentialRevision[]> {
    return this.inner.listEncryptedCredentialRevisions(prefix);
  }

  censusEncryptedCredentialRevisions() {
    return this.inner.censusEncryptedCredentialRevisions();
  }

  readModelCredential(providerId: string) {
    return this.inner.readModelCredential(providerId);
  }

  publishModelCredential(input: PublishModelCredentialInput): Promise<boolean> {
    return this.inner.publishModelCredential(input);
  }

  rewrapModelCredential(input: RewrapModelCredentialInput): Promise<boolean> {
    return this.inner.rewrapModelCredential(input);
  }

  close(): void {
    this.inner.close?.();
  }

  /**
   * The patch the inner store applies: each fence on a secret becomes a
   * fence on the revision and the plaintext row this read saw, each write an
   * encrypted revision that retires the plaintext row, each delete both
   * forms. Undefined when a secret's fence already fails.
   */
  private async translate(patch: CredentialSettingsPatch): Promise<CredentialSettingsPatch | undefined> {
    const setKeys = new Set((patch.set ?? []).map(({ key }) => key));
    if (setKeys.size !== (patch.set ?? []).length || (patch.delete ?? []).some((key) => setKeys.has(key))) {
      throw new Error('A settings patch writes one key twice.');
    }
    const expectedAll: { key: string; value: string | null }[] = [];
    const expectedCredentials = [...(patch.expectedCredentials ?? [])];
    const set: { key: string; value: string }[] = [];
    const deletes = new Set<string>();
    const putCredentials: EncryptedCredentialWrite[] = [...(patch.putCredentials ?? [])];
    const deleteCredentials = new Set(patch.deleteCredentials ?? []);
    for (const fence of [...(patch.expected ? [patch.expected] : []), ...(patch.expectedAll ?? [])]) {
      if (!isConnectionSecretSettingKey(fence.key)) {
        expectedAll.push(fence);
        continue;
      }
      const current = await this.readSecret(fence.key);
      if ((current.value ?? null) !== fence.value) return undefined;
      expectedCredentials.push({ key: connectionSecretCredentialKey(fence.key), revision: current.revision });
      expectedAll.push({ key: fence.key, value: current.plaintext });
    }
    for (const write of patch.set ?? []) {
      if (!isConnectionSecretSettingKey(write.key)) {
        set.push(write);
        continue;
      }
      deletes.add(write.key);
      // Every reader treats an empty secret as none.
      if (write.value === '') deleteCredentials.add(connectionSecretCredentialKey(write.key));
      else putCredentials.push(await this.seal(write.key, write.value));
    }
    for (const key of patch.delete ?? []) {
      deletes.add(key);
      if (isConnectionSecretSettingKey(key)) deleteCredentials.add(connectionSecretCredentialKey(key));
    }
    return {
      ...(expectedAll.length ? { expectedAll } : {}),
      ...(expectedCredentials.length ? { expectedCredentials } : {}),
      ...(set.length ? { set } : {}),
      ...(deletes.size ? { delete: [...deletes] } : {}),
      ...(putCredentials.length ? { putCredentials } : {}),
      ...(deleteCredentials.size ? { deleteCredentials: [...deleteCredentials] } : {}),
    };
  }

  /**
   * Both forms for a fence. The plaintext row is read first: a replace removes
   * it and adds the revision in one transaction, so a read that misses the row
   * then finds the revision. Any pair is safe here, since the patch fences both.
   */
  private async readSecret(key: string): Promise<StoredSecret> {
    const plaintext = await this.inner.getSetting(key);
    const encrypted = await this.readEncrypted(key);
    return encrypted
      ? { value: encrypted.value, revision: encrypted.revision, plaintext: plaintext ?? null }
      : { value: plaintext, revision: null, plaintext: plaintext ?? null };
  }

  private async readEncrypted(key: string): Promise<{ value: string; revision: string } | undefined> {
    const row = await this.inner.getEncryptedCredentialRevision(connectionSecretCredentialKey(key));
    if (!row) return undefined;
    const contextId = connectionSecretContextId(key);
    if (row.contextId !== contextId) throw new ConnectionSecretUnreadableError();
    const context = this.context(contextId, row.revision);
    let parts: Record<string, string>;
    try {
      parts = await decryptSlackSecretEnvelope<Record<string, string>>(this.custody.keyring(), context, row.envelope);
    } catch (error) {
      if (error instanceof ConnectionSecretKeyringUnavailableError) throw error;
      throw new ConnectionSecretUnreadableError();
    }
    return { value: joinParts(parts), revision: row.revision };
  }

  private async seal(key: string, value: string): Promise<EncryptedCredentialWrite> {
    const contextId = connectionSecretContextId(key);
    const revision = `cs_${randomHex()}`;
    const envelope = await encryptSlackSecretEnvelope(
      this.custody.keyring(),
      this.context(contextId, revision),
      splitParts(value),
    );
    return { key: connectionSecretCredentialKey(key), revision, contextId, envelope };
  }

  private context(contextId: string, revision: string): SlackSecretEnvelopeContext {
    const installationId = this.custody.installationId();
    return workspaceCredentialContext({
      contextId,
      identityId: installationId === undefined
        ? CONNECTION_SECRET_CREDENTIAL_CLASS
        : `${CONNECTION_SECRET_CREDENTIAL_CLASS}:${installationId}`,
      appId: APP_ID,
      purpose: 'connection_secret',
      revision,
    });
  }
}

function touchesConnectionSecret(patch: SettingsPatch): boolean {
  return [
    ...(patch.expected ? [patch.expected.key] : []),
    ...(patch.expectedAll ?? []).map(({ key }) => key),
    ...(patch.set ?? []).map(({ key }) => key),
    ...(patch.delete ?? []),
  ].some(isConnectionSecretSettingKey);
}

/** Cuts on code units, never between the halves of a surrogate pair. */
function splitParts(value: string): Record<string, string> {
  const parts: Record<string, string> = {};
  let index = 0;
  for (let at = 0; at < value.length; index += 1) {
    if (index === MAX_PARTS) throw new Error('A connection secret is too large to store.');
    let end = Math.min(at + PART_LENGTH, value.length);
    const last = value.charCodeAt(end - 1);
    if (end < value.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    parts[`part${index}`] = value.slice(at, end);
    at = end;
  }
  return parts;
}

function joinParts(parts: Record<string, string>): string {
  const count = Object.keys(parts).length;
  let value = '';
  for (let index = 0; index < count; index += 1) {
    const part = parts[`part${index}`];
    if (part === undefined) throw new ConnectionSecretUnreadableError();
    value += part;
  }
  if (!value) throw new ConnectionSecretUnreadableError();
  return value;
}

function randomHex(): string {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}
