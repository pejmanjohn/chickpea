import type { AgentEditor } from '../config/store.ts';
import { tombstoneConnectionAccountSecret } from '../config/connector-secrets.ts';
import { isMcpToolReviewRequired } from '../config/mcp-access.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { AgentConnectionBinding, ConnectionAccount, ConnectionAccountPolicy } from '../config/types.ts';
import type { TypedKey } from '../connections/key-sending.ts';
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
  editor: AgentEditor,
): Promise<ConnectionAccount> {
  const ready = await stores.config.putConnectionAccount(
    { ...account, ...changes, policy: withoutPendingKey(changes.policy ?? account.policy), lifecycle: 'ready' },
    account.revision,
    editor,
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
 * the credential was checked against: the slot is written only while it
 * answers false (checked-key-write.ts), and when marking it ready fails on
 * a retired slot, the credential is tombstoned so it cannot outlive it.
 *
 * A ready account's working key is replaced only once the fenced account
 * write lands, so a write that lost a race leaves the old key in the slot.
 * Every refusal comes before that write (admitKeyWrite), and the account goes
 * back as it was when the key's own write then fails, so a replacement never
 * leaves a new identity or tool list beside the old key.
 */
export async function saveConnectionCredential(
  stores: ConnectionCredentialStores,
  entry: ConnectionEntry,
  credential: TypedKey,
  options: {
    editor: AgentEditor;
    changes?: Partial<Pick<ConnectionAccount, 'policy' | 'identity'>>;
    surface: ConnectionReadySurface;
    retired: () => Promise<boolean | undefined>;
    /** Asked last before the writes: false once the place the key was typed stopped taking it (checked-key-write.ts). */
    taken?: (() => Promise<boolean>) | undefined;
  },
): Promise<ConnectionAccount> {
  const { secretRefId } = entry.account;
  const { admitKeyWrite, saveKeyWhereChecked, writeAdmittedKey } = await import('./checked-key-write.ts');
  if (entry.account.lifecycle === 'ready') {
    await admitKeyWrite(entry.account, credential, options.retired, options.taken);
    const ready = await markConnectionAccountReady(stores, entry, options.changes ?? {}, options.surface, options.editor);
    try {
      await writeAdmittedKey(stores, entry.account, credential, options.retired, { agentId: entry.binding.agentId, editor: options.editor });
    } catch (error) {
      await stores.config.putConnectionAccount(entry.account, ready.revision, 'system').catch(() => undefined);
      throw error;
    }
    return ready;
  }
  await saveKeyWhereChecked(stores, entry.account, credential, options.retired, options.taken, { agentId: entry.binding.agentId, editor: options.editor });
  try {
    return await markConnectionAccountReady(stores, entry, options.changes ?? {}, options.surface, options.editor);
  } catch (error) {
    if (await options.retired() === true) {
      await tombstoneConnectionAccountSecret(secretRefId, stores.platformEnv, stores.settings, 'system');
    }
    throw error;
  }
}

/** A policy without a saved key's pending reason, which only a connection that isn't ready has. */
export function withoutPendingKey<T extends ConnectionAccountPolicy>(policy: T): T {
  if (!('pendingKey' in policy)) return policy;
  const { pendingKey: _pendingKey, ...rest } = policy;
  return rest as T;
}
