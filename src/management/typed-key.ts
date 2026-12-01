/**
 * The one save rule for a key a person types (saveTypedKey). Its callers load
 * this module only when a key is typed, so Worker startup never pays for it.
 */
import { saveConnectionAccountSecret, tombstoneConnectionAccountSecret } from '../config/connector-secrets.ts';
import type { ConnectionAccount, PendingConnectionKey } from '../config/types.ts';
import type { ConnectionReason } from '../connections/connection-reason.ts';
import {
  saveConnectionCredential,
  type ConnectionCredentialStores,
  type ConnectionEntry,
  type ConnectionReadySurface,
} from './connection-credential.ts';

/** The record a saved key keeps of the check that didn't let it work: the reason, without the service's answer. */
export function pendingConnectionKey(reason: ConnectionReason, checkedAt: number): PendingConnectionKey {
  const { status, retryAfterSeconds } = reason.evidence;
  return {
    code: reason.code,
    summary: reason.summary,
    nextStep: reason.nextStep,
    ...(status === undefined ? {} : { status }),
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    checkedAt,
  };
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
 * only on a 2xx (discovery.ts).
 */
export async function saveTypedKey(
  stores: ConnectionCredentialStores,
  entry: ConnectionEntry,
  credential: string,
  check: TypedKeyCheck,
  options: {
    surface: ConnectionReadySurface;
    retired: () => Promise<boolean | undefined>;
    now: number;
  },
): Promise<TypedKeySave> {
  if (check.ok) {
    return {
      kind: 'ready',
      account: await saveConnectionCredential(stores, entry, credential, {
        ...(check.changes ? { changes: check.changes } : {}),
        surface: options.surface,
        retired: options.retired,
      }),
    };
  }
  if (entry.account.lifecycle === 'ready') return { kind: 'kept', reason: check.reason };
  const { account } = entry;
  const policy = { ...check.changes?.policy ?? account.policy, pendingKey: pendingConnectionKey(check.reason, options.now) };
  // The account first: a writer that lost the race to it never reaches the slot, and one that won leaves its key there.
  const pending = await stores.config.putConnectionAccount({ ...account, policy }, account.revision);
  await saveConnectionAccountSecret(account.secretRefId, credential, stores.platformEnv, stores.settings);
  // An edit that moved the key's destination in between tombstoned the slot before this key reached it.
  if (await options.retired() === true) {
    await tombstoneConnectionAccountSecret(account.secretRefId, stores.platformEnv, stores.settings);
  }
  return { kind: 'pending', account: pending, reason: check.reason };
}
