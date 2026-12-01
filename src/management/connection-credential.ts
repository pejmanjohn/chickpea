import { saveConnectionAccountSecret, tombstoneConnectionAccountSecret } from '../config/connector-secrets.ts';
import { ConnectionAccountRevisionConflictError } from '../config/errors.ts';
import { isMcpToolReviewRequired } from '../config/mcp-access.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { AgentConnectionBinding, ConnectionAccount, ConnectionAccountPolicy } from '../config/types.ts';
import { resumeSchedulesForReadyAccount } from '../connections/store.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import type { ProductTelemetryEventInput } from '../telemetry/events.ts';

/** The stores a connection credential is written through. */
export interface ConnectionCredentialStores {
  config: ConfigStore;
  settings: SettingsStore;
  platformEnv?: PlatformEnv | undefined;
  productTelemetry?: ProductTelemetryCapture | undefined;
}

export type ConnectionReadySurface = Extract<ProductTelemetryEventInput, { event: 'connection_ready' }>['surface'];

export interface ConnectionEntry {
  account: ConnectionAccount;
  binding: AgentConnectionBinding;
}

/**
 * Mark an account ready, fenced on the revision it was read at. An account
 * that was not ready gets back the schedules its demotion paused.
 */
export async function markConnectionAccountReady(
  stores: Pick<ConnectionCredentialStores, 'config' | 'productTelemetry'>,
  { account, binding }: ConnectionEntry,
  changes: Partial<Pick<ConnectionAccount, 'policy' | 'identity'>>,
  surface: ConnectionReadySurface,
): Promise<ConnectionAccount> {
  const ready = await stores.config.putConnectionAccount(
    { ...account, ...changes, policy: withoutPendingKey(changes.policy ?? account.policy), lifecycle: 'ready' },
    account.revision,
  );
  if (account.lifecycle !== 'ready' &&
      !(ready.policy.kind === 'mcp' && isMcpToolReviewRequired(ready.policy))) {
    stores.productTelemetry?.capture({
      event: 'connection_ready',
      workspaceId: ready.workspaceId,
      agentId: binding.agentId,
      connectionKind: ready.policy.kind,
      ownerKind: ready.ownerKind,
      surface,
    });
  }
  if (account.lifecycle !== 'ready') await resumeSchedulesForReadyAccount(stores.config, ready.id);
  return ready;
}

/**
 * Save a credential into its account's secret slot and mark the account
 * ready. `retired` answers whether the slot stopped serving the destination
 * the credential was checked against; the slot is written only while it
 * answers false (saveKeyWhereChecked). When marking it ready fails and the
 * slot was retired, the credential is tombstoned so it cannot outlive it.
 *
 * A ready account's working key is replaced only once the fenced account
 * write lands, so a write that lost a race leaves the old key in the slot.
 */
export async function saveConnectionCredential(
  stores: ConnectionCredentialStores,
  entry: ConnectionEntry,
  credential: string,
  options: {
    changes?: Partial<Pick<ConnectionAccount, 'policy' | 'identity'>>;
    surface: ConnectionReadySurface;
    retired: () => Promise<boolean | undefined>;
  },
): Promise<ConnectionAccount> {
  const { secretRefId } = entry.account;
  if (entry.account.lifecycle === 'ready') {
    const ready = await markConnectionAccountReady(stores, entry, options.changes ?? {}, options.surface);
    await saveKeyWhereChecked(stores, entry.account, credential, options.retired);
    return ready;
  }
  await saveKeyWhereChecked(stores, entry.account, credential, options.retired);
  try {
    return await markConnectionAccountReady(stores, entry, options.changes ?? {}, options.surface);
  } catch (error) {
    if (await options.retired() === true) {
      await tombstoneConnectionAccountSecret(secretRefId, stores.platformEnv, stores.settings);
    }
    throw error;
  }
}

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
 */
export async function saveKeyWhereChecked(
  stores: Pick<ConnectionCredentialStores, 'settings' | 'platformEnv'>,
  account: Pick<ConnectionAccount, 'id' | 'revision' | 'secretRefId'>,
  credential: string,
  retired: () => Promise<boolean | undefined>,
): Promise<void> {
  if (await retired() !== false) throw new ConnectionDestinationChangedError(account);
  await saveConnectionAccountSecret(account.secretRefId, credential, stores.platformEnv, stores.settings);
  if (await retired() === true) {
    await tombstoneConnectionAccountSecret(account.secretRefId, stores.platformEnv, stores.settings);
    throw new ConnectionDestinationChangedError(account);
  }
}

/** A policy without a saved key's pending reason, which only a connection that isn't ready has. */
export function withoutPendingKey<T extends ConnectionAccountPolicy>(policy: T): T {
  if (!('pendingKey' in policy)) return policy;
  const { pendingKey: _pendingKey, ...rest } = policy;
  return rest as T;
}
