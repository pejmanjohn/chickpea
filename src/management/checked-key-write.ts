/**
 * Writes a typed key into its account's slot only where it was checked. Its
 * callers load this module only when a key is saved, so Worker startup never
 * pays for it.
 */
import { saveConnectionAccountSecret, tombstoneConnectionAccountSecret } from '../config/connector-secrets.ts';
import { ConnectionAccountRevisionConflictError } from '../config/errors.ts';
import { ConnectionKeyShapeUnsupportedError, KeyNoLongerTakenError } from '../connections/errors.ts';
import { keySlotValues } from '../connections/key-parts.ts';
import { sendableByThisBuild, type TypedKey } from '../connections/key-sending.ts';
import type { AgentConnectionBinding, ConnectionAccount } from '../config/types.ts';
import { connectionSetupBinding, isNativeAccount } from './agent-connections.ts';
import type { ConnectionCredentialStores } from './connection-credential.ts';

/** A key not saved because its connection now sends keys somewhere other than where it was checked. */
export class ConnectionDestinationChangedError extends ConnectionAccountRevisionConflictError {
  constructor(account: Pick<ConnectionAccount, 'id' | 'revision'>) {
    super(account.id, account.revision, account.revision);
    this.message = `Connection account ${account.id} changed where its key goes, so the key was not saved`;
    this.name = 'ConnectionDestinationChangedError';
  }
}

/**
 * Writes a key into the account's slot only while `retired` answers false:
 * the account still sends its key where this one was checked. Otherwise
 * nothing is written. An edit that moves the destination as the key lands
 * removes it (ConnectionAccountService.updateForAgent), and so does the read
 * after the write here, so a late key never stays where it wasn't checked.
 * The key goes in the slot family the account's policy names, a part in each
 * of its slots; a key for a shape this build doesn't send, or one that doesn't
 * fill its slots, is never written. `taken`, when the key was typed somewhere
 * that can stop taking it, is asked last: the write is the next thing done.
 */
export async function saveKeyWhereChecked(
  stores: Pick<ConnectionCredentialStores, 'config' | 'settings' | 'platformEnv'>,
  account: Pick<ConnectionAccount, 'id' | 'revision' | 'secretRefId' | 'policy'>,
  credential: TypedKey,
  retired: () => Promise<boolean | undefined>,
  taken: (() => Promise<boolean>) | undefined,
  agentEdit: import('../config/settings-store.ts').AgentSettingsEdit,
): Promise<void> {
  await admitKeyWrite(account, credential, retired, taken);
  await writeKey(stores, account, credential, retired, agentEdit);
}

/**
 * Everything that can refuse a key before any write of it: its shape, where
 * the account sends it, then `taken`, the last ask. A caller that writes the
 * account beside the key admits first, so a refusal leaves both as they were.
 */
export async function admitKeyWrite(
  account: Pick<ConnectionAccount, 'id' | 'revision' | 'policy'>,
  credential: TypedKey,
  retired: () => Promise<boolean | undefined>,
  taken?: () => Promise<boolean>,
): Promise<void> {
  if (account.policy.kind !== 'managed' &&
      (!sendableByThisBuild(account.policy) || !keySlotValues(account.policy, credential))) {
    throw new ConnectionKeyShapeUnsupportedError();
  }
  if (await retired() !== false) throw new ConnectionDestinationChangedError(account);
  if (taken && !await taken()) throw new KeyNoLongerTakenError();
}

/**
 * The slot write of a key admitKeyWrite admitted before its account was
 * written. The destination is read again, since that write came between; the
 * place the key was typed is not asked again.
 */
export async function writeAdmittedKey(
  stores: Pick<ConnectionCredentialStores, 'config' | 'settings' | 'platformEnv'>,
  account: Pick<ConnectionAccount, 'id' | 'revision' | 'secretRefId'>,
  credential: TypedKey,
  retired: () => Promise<boolean | undefined>,
  agentEdit: import('../config/settings-store.ts').AgentSettingsEdit,
): Promise<void> {
  if (await retired() !== false) throw new ConnectionDestinationChangedError(account);
  await writeKey(stores, account, credential, retired, agentEdit);
}

async function writeKey(
  stores: Pick<ConnectionCredentialStores, 'config' | 'settings' | 'platformEnv'>,
  account: Pick<ConnectionAccount, 'id' | 'revision' | 'secretRefId'>,
  credential: TypedKey,
  retired: () => Promise<boolean | undefined>,
  agentEdit: import('../config/settings-store.ts').AgentSettingsEdit,
): Promise<void> {
  const save = () => saveConnectionAccountSecret(account, credential, stores.platformEnv, stores.settings, agentEdit);
  // Local installations may keep settings and config in separate databases.
  if (agentEdit === 'system' || agentEdit.editor === 'system') await save();
  else {
    const { withAgentEdit } = await import('../config/agent-edit.ts');
    const actor = agentEdit.editor === 'unverified' ? '' : agentEdit.editor.membershipId;
    await withAgentEdit(stores.config, actor, [agentEdit.agentId], save);
  }
  if (await retired() === true) {
    await tombstoneConnectionAccountSecret(account.secretRefId, stores.platformEnv, stores.settings, agentEdit);
    throw new ConnectionDestinationChangedError(account);
  }
}

/** A catalog replacement's key, written only while its account still sends keys where `written` does. */
export async function saveReplacedCatalogKey(
  stores: Pick<ConnectionCredentialStores, 'config' | 'settings' | 'platformEnv'>,
  written: ConnectionAccount,
  binding: AgentConnectionBinding,
  credential: string,
  editor: import('../config/store.ts').AgentEditor,
): Promise<void> {
  const destination = (account: ConnectionAccount) =>
    isNativeAccount(account) ? connectionSetupBinding({ account, binding }) : undefined;
  await saveKeyWhereChecked(stores, written, credential, async () => {
    try {
      const current = (await stores.config.listConnectionAccounts(written.workspaceId)).find(({ id }) => id === written.id);
      return !current || destination(current) !== destination(written);
    } catch {
      return undefined;
    }
  }, undefined, { agentId: binding.agentId, editor });
}
