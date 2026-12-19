import type { AgentEditor } from '../config/store.ts';
/**
 * The one save rule for a key a person types (saveTypedKey). Its callers load
 * this module only when a key is typed, so Worker startup never pays for it.
 */
import type { ConnectionAccount, PendingConnectionKey } from '../config/types.ts';
import type { ConnectionReason } from '../connections/connection-reason.ts';
import { ConnectionKeyShapeUnsupportedError } from '../connections/errors.ts';
import { keySendingOf, sendableByThisBuild, type TypedKey } from '../connections/key-sending.ts';
import { McpBlockedUrlError } from '../config/mcp-errors.ts';
import { admitKeyWrite, writeAdmittedKey } from './checked-key-write.ts';
import {
  saveConnectionCredential,
  type ConnectionCredentialStores,
  type ConnectionEntry,
  type ConnectionReadySurface,
} from './connection-credential.ts';

/** The record a saved key keeps of the check that didn't let it work: the reason, without the service's answer. */
export function pendingConnectionKey(reason: ConnectionReason, checkedAt: number): PendingConnectionKey {
  return { code: reason.code, summary: reason.summary, checkedAt };
}

/** A typed key's check, as the save rule reads it: 2xx, or the reason it wasn't. */
export type TypedKeyCheck =
  | { ok: true; changes?: Partial<Pick<ConnectionAccount, 'policy' | 'identity'>> }
  | { ok: false; reason: ConnectionReason; changes?: Partial<Pick<ConnectionAccount, 'policy'>> };

/**
 * - `ready`: the key is in use, alone or in place of the key the connection had.
 * - `pending`: the key is saved, encrypted, and waits unused beside its reason.
 * - `kept`: nothing was saved; the connection keeps the working key it had.
 */
export type TypedKeySave =
  | { kind: 'ready'; account: ConnectionAccount }
  | { kind: 'pending'; account: ConnectionAccount; reason: ConnectionReason }
  | { kind: 'kept'; reason: ConnectionReason };

/**
 * The one save rule for a key a person types on the setup page, the Slack
 * Add key form or Admin:
 *
 * | Check          | Not ready (no working key)  | Ready                     |
 * |----------------|-----------------------------|---------------------------|
 * | 2xx            | ready                       | the new key replaces it   |
 * | Anything else  | saved pending, with reason  | the old key stays         |
 *
 * A ready connection's check is the caller's to make at replacement strength
 * (checkReplacementKey). A key pasted in Slack chat is stricter: it is saved
 * only on a 2xx (discovery.ts). A key for a shape this build doesn't send is
 * never saved: its slots belong to the build that sends it.
 */
export async function saveTypedKey(
  stores: ConnectionCredentialStores,
  entry: ConnectionEntry,
  credential: TypedKey,
  check: TypedKeyCheck,
  options: {
    editor: AgentEditor;
    surface: ConnectionReadySurface;
    retired: () => Promise<boolean | undefined>;
    /** Asked last before the writes: false once the place the key was typed stopped taking it. */
    taken?: (() => Promise<boolean>) | undefined;
    now: number;
  },
): Promise<TypedKeySave> {
  for (const policy of [entry.account.policy, check.changes?.policy]) {
    if (policy && policy.kind !== 'managed' && !sendableByThisBuild(policy)) throw new ConnectionKeyShapeUnsupportedError();
  }
  const saved = await keyAsSaved(check.changes?.policy ?? entry.account.policy, credential);
  if (check.ok) {
    return {
      kind: 'ready',
      account: await saveConnectionCredential(stores, entry, saved, {
        ...(check.changes ? { changes: check.changes } : {}),
        editor: options.editor, surface: options.surface,
        retired: options.retired,
        taken: options.taken,
      }),
    };
  }
  if (entry.account.lifecycle === 'ready') return { kind: 'kept', reason: check.reason };
  const { account } = entry;
  const policy = { ...check.changes?.policy ?? account.policy, pendingKey: pendingConnectionKey(check.reason, options.now) };
  await admitKeyWrite(account, saved, options.retired, options.taken);
  // The account first: a writer that lost the race to it never reaches the slot, and one that won leaves its key there.
  const pending = await stores.config.putConnectionAccount({ ...account, policy }, account.revision, options.editor);
  try {
    await writeAdmittedKey(stores, account, saved, options.retired, { agentId: entry.binding.agentId, editor: options.editor });
  } catch (error) {
    // The key was not saved, so the account stops saying it was. An edit since then owns the account, and its write stays.
    await stores.config.putConnectionAccount(account, pending.revision, 'system').catch(() => undefined);
    throw error;
  }
  return { kind: 'pending', account: pending, reason: check.reason };
}

/**
 * A server URL that holds the secret is saved in the one form it is sent in,
 * and only when it is on the connection's own server. Every other key as typed.
 */
export async function keyAsSaved(policy: ConnectionAccount['policy'], credential: TypedKey): Promise<TypedKey> {
  if (policy.kind !== 'mcp' || keySendingOf(policy).kind !== 'server_url') return credential;
  if (typeof credential !== 'string') throw new ConnectionKeyShapeUnsupportedError();
  const { admitServerUrl } = await import('../connections/server-url.ts');
  const admitted = admitServerUrl(credential, policy.url);
  if (!admitted.ok) throw new McpBlockedUrlError('The server URL is not on this connection\'s server.');
  return admitted.url;
}
