import { keySlotCount, keySlotFamily, MAX_KEY_PARTS, sendableByThisBuild, type TypedKey } from '../connections/key-sending.ts';
import { nonEmpty } from '../security/content-validation.ts';
import { validConnectionCredentialRef } from './connection-credential-binding.ts';
import {
  connectionAccountSecretEnvVarName,
  createSecretCleanupKeys,
  deploymentBoundSecretOverride,
  deploymentSecretOverride,
  encodeEnvSegment,
} from './secret-keys.ts';
import { removeSettingStringSetValues } from './setting-string-set.ts';
import type { SettingsStore } from './settings-store.ts';
import { getSettingsStore, type PlatformEnv } from './state-backend.ts';
import type { ConnectionAccountApiPolicy, ConnectionAccountMcpPolicy, ConnectionAccountPolicy } from './types.ts';

const cleanupKeys = createSecretCleanupKeys({
  keyPrefix: 'connector.',
  invalidKeyMessage: 'Invalid connector secret-cleanup key',
  invalidMarkerMessage: 'Invalid connector secret-cleanup marker',
});

type ConnectorCredentialSource = 'env' | 'stored' | 'missing';

export interface ConnectorCredentialRef {
  agentId: string;
  connectionId: string;
  credentialRef: string;
  credentialBinding: string;
}

/**
 * Canonical U6 secret reference. It is independent of every Agent binding.
 * With its policy, a read takes the slot family the policy names; without
 * one, the legacy slot.
 */
export interface ConnectionAccountSecretRef {
  secretRefId: string;
  policy?: ConnectionAccountPolicy;
}

/** The legacy slot: the one key of a connection whose legacy fields say how it is sent. */
export function connectionAccountSecretSettingKey(secretRefId: string): string {
  return `connection-account.${validatedSecretRefId(secretRefId)}.credential`;
}

/**
 * A v2 slot: key `n` of a connection whose `keySending` or `hostPaths` says
 * how and where it is sent (connections/key-sending.ts). A build that predates
 * them never reads one. No environment variable overrides it.
 */
export function connectionAccountKeySlotSettingKey(secretRefId: string, n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > MAX_KEY_PARTS) throw new Error('Connection account key slot is invalid');
  return `connection-account.${validatedSecretRefId(secretRefId)}.key.${n}`;
}

/** Every slot of an account, in both families. A delete always clears all of them. */
export function connectionAccountSlotSettingKeys(secretRefId: string): string[] {
  return [
    connectionAccountSecretSettingKey(secretRefId),
    ...Array.from({ length: MAX_KEY_PARTS }, (_, index) => connectionAccountKeySlotSettingKey(secretRefId, index + 1)),
  ];
}

export function connectionAccountSecretEnvVar(secretRefId: string): string {
  return connectionAccountSecretEnvVarName(validatedSecretRefId(secretRefId));
}

/** Save a key in its policy's slot family, a part per v2 slot, deleting every other slot in the same write. */
export async function saveConnectionAccountSecret(
  ref: string | ConnectionAccountSecretRef,
  value: TypedKey,
  env: PlatformEnv | undefined,
  store: SettingsStore | undefined,
  agentEdit: import('./settings-store.ts').AgentSettingsEdit,
): Promise<void> {
  const { secretRefId, policy } = typeof ref === 'string' ? { secretRefId: ref, policy: undefined } : ref;
  const v2 = v2Policy(policy);
  const values = v2 ? (await import('../connections/key-parts.ts')).keySlotValues(policy, value)
    : typeof value === 'string' && value.trim() ? [value.trim()] : undefined;
  if (!values) throw new Error('Connection account credential is empty');
  const set = values.map((one, index) => ({
    key: v2 ? connectionAccountKeySlotSettingKey(secretRefId, index + 1) : connectionAccountSecretSettingKey(secretRefId),
    value: one,
  }));
  const settings = store ?? getSettingsStore(env);
  const applied = await settings.applySettingsPatch({ agentEdit,
    set,
    delete: connectionAccountSlotSettingKeys(secretRefId).filter((slot) => !set.some(({ key }) => key === slot)),
  });
  if (!applied) throw new Error('A connection secret write did not apply; retry it.');
}

/** Whether the policy keeps its keys in the v2 slots. */
export function v2Policy(policy: ConnectionAccountPolicy | undefined): policy is ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy {
  return policy !== undefined && isNativePolicy(policy) && keySlotFamily(policy) === 'v2';
}

/**
 * An account's key: the legacy slot or its environment override, or `.key.1`
 * for a v2 policy, which nothing overrides, onward for each key part. A v2
 * shape this build doesn't send, or a part missing, has none.
 */
export async function resolveConnectionAccountSecret(
  ref: ConnectionAccountSecretRef,
  env?: PlatformEnv,
  store?: SettingsStore,
): Promise<TypedKey | undefined> {
  const settings = store ?? getSettingsStore(env);
  if (ref.policy && isNativePolicy(ref.policy) && keySlotFamily(ref.policy) === 'v2') {
    if (!sendableByThisBuild(ref.policy)) return undefined;
    const count = keySlotCount(ref.policy);
    const values = await Promise.all(Array.from({ length: count }, async (_, index) =>
      nonEmpty(await settings.getSetting(connectionAccountKeySlotSettingKey(ref.secretRefId, index + 1)))));
    if (!values.every((value): value is string => value !== undefined)) return undefined;
    return count === 1 ? values[0] : values;
  }
  const fromEnv = deploymentSecretOverride(connectionAccountSecretEnvVar(ref.secretRefId), env);
  if (fromEnv) return fromEnv;
  return nonEmpty(await settings.getSetting(connectionAccountSecretSettingKey(ref.secretRefId)));
}

/**
 * Whether the deployment's environment holds this account's legacy key. A
 * build before the v2 slots would send it under the legacy fields, so a policy
 * may not move to the v2 slots while it is set.
 */
export function connectionAccountSecretOverridden(secretRefId: string, env?: PlatformEnv): boolean {
  return deploymentSecretOverride(connectionAccountSecretEnvVar(secretRefId), env) !== undefined;
}

/**
 * Revocation is a tombstone: secret material disappears from every slot of
 * both families in one write; the account row remains.
 */
export async function tombstoneConnectionAccountSecret(
  secretRefId: string,
  env: PlatformEnv | undefined,
  store: SettingsStore | undefined,
  agentEdit: import('./settings-store.ts').AgentSettingsEdit,
): Promise<void> {
  const settings = store ?? getSettingsStore(env);
  if (!await settings.applySettingsPatch({ agentEdit, delete: connectionAccountSlotSettingKeys(secretRefId) })) {
    throw new Error('A connection secret delete did not apply; retry it.');
  }
}

function isNativePolicy(policy: ConnectionAccountPolicy): policy is ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy {
  return policy.kind === 'api' || policy.kind === 'mcp';
}

export function connectorCredentialSettingKey(
  ref: ConnectorCredentialRef,
): string {
  if (!validConnectionCredentialRef(ref.credentialRef)) {
    throw new Error('Invalid connector credential reference');
  }
  return `connector.${ref.agentId}.credential.${ref.credentialRef}.credential`;
}

export function connectorCredentialEnvVar(ref: ConnectorCredentialRef): string {
  return (
    'CONNECTOR_AGENT_' +
    encodeEnvSegment(ref.agentId) +
    '_CONNECTION_' +
    encodeEnvSegment(ref.connectionId) +
    '_CREDENTIAL'
  );
}

export function connectorCredentialBindingEnvVar(ref: ConnectorCredentialRef): string {
  return (
    'CONNECTOR_AGENT_' +
    encodeEnvSegment(ref.agentId) +
    '_CONNECTION_' +
    encodeEnvSegment(ref.connectionId) +
    '_BINDING'
  );
}

/**
 * Durable inventory for profile deletion. The marker contains setting keys,
 * never credential values, so cleanup stays idempotent and retryable after the
 * profile row has already disappeared.
 */
export function connectorSecretCleanupMarkerKey(agentId: string, scope?: string): string {
  return 'connector-secret-cleanup.' + agentId + cleanupMarkerScope(scope);
}

export async function stageConnectorSecretCleanup(
  agentId: string,
  refs: readonly ConnectorCredentialRef[],
  env?: PlatformEnv,
  store?: SettingsStore,
  scope?: string,
): Promise<void> {
  const settings = store ?? getSettingsStore(env);
  const markerKey = connectorSecretCleanupMarkerKey(agentId, scope);
  const keys = cleanupKeys.validate(
    agentId,
    refs.map(connectorCredentialSettingKey),
  );
  const merged = await settings.mergeSettingStringSet(markerKey, keys);
  cleanupKeys.validate(agentId, merged);
}

/** Stage additional fixed connector settings (for example BYO OAuth records). */
export async function stageConnectorSettingCleanup(
  agentId: string,
  settingKeys: readonly string[],
  env?: PlatformEnv,
  store?: SettingsStore,
  scope?: string,
): Promise<void> {
  if (settingKeys.length === 0) return;
  const settings = store ?? getSettingsStore(env);
  const markerKey = connectorSecretCleanupMarkerKey(agentId, scope);
  const keys = cleanupKeys.validate(agentId, settingKeys);
  const merged = await settings.mergeSettingStringSet(markerKey, keys);
  cleanupKeys.validate(agentId, merged);
}

export async function finishConnectorSecretCleanup(
  agentId: string,
  env?: PlatformEnv,
  store?: SettingsStore,
  scope?: string,
): Promise<boolean> {
  const settings = store ?? getSettingsStore(env);
  const markerKey = connectorSecretCleanupMarkerKey(agentId, scope);
  const raw = await settings.getSetting(markerKey);
  if (raw === undefined) return false;

  const keys = cleanupKeys.parse(agentId, raw);
  for (const key of keys) {
    await settings.deleteSetting(key);
  }
  await settings.deleteSetting(markerKey);
  return true;
}

/** Remove successfully retired keys without consuming another connection's cleanup inventory. */
export async function unstageConnectorSecretCleanup(
  agentId: string,
  refs: readonly ConnectorCredentialRef[],
  env?: PlatformEnv,
  store?: SettingsStore,
): Promise<void> {
  const settings = store ?? getSettingsStore(env);
  const keys = cleanupKeys.validate(agentId, refs.map(connectorCredentialSettingKey));
  await removeSettingStringSetValues(settings, connectorSecretCleanupMarkerKey(agentId), keys);
}

export async function unstageConnectorSettingCleanup(
  agentId: string,
  settingKeys: readonly string[],
  env?: PlatformEnv,
  store?: SettingsStore,
): Promise<void> {
  const settings = store ?? getSettingsStore(env);
  const keys = cleanupKeys.validate(agentId, settingKeys);
  await removeSettingStringSetValues(settings, connectorSecretCleanupMarkerKey(agentId), keys);
}

function cleanupMarkerScope(scope: string | undefined): string {
  if (scope === undefined) return '';
  if (!/^v1:[A-Za-z0-9_-]{43}$/.test(scope)) {
    throw new Error('Invalid connector secret-cleanup scope');
  }
  return '.' + scope.slice(3);
}

export async function resolveConnectorCredential(
  ref: ConnectorCredentialRef,
  env?: PlatformEnv,
  store?: SettingsStore,
): Promise<string | undefined> {
  const settings = store ?? getSettingsStore(env);
  const fromEnv = deploymentBoundSecretOverride(
    connectorCredentialEnvVar(ref),
    connectorCredentialBindingEnvVar(ref),
    ref.credentialBinding,
    env,
  );
  if (fromEnv) return fromEnv;
  return nonEmpty(await settings.getSetting(connectorCredentialSettingKey(ref)));
}

export async function saveConnectorCredential(
  ref: ConnectorCredentialRef,
  value: string,
  env: PlatformEnv | undefined,
  store: SettingsStore | undefined,
  agentEdit: import('./settings-store.ts').AgentSettingsEdit,
): Promise<void> {
  const settings = store ?? getSettingsStore(env);
  await settings.applySettingsPatch({ agentEdit, set: [{ key: connectorCredentialSettingKey(ref), value }] });
}

export async function clearConnectorCredential(
  ref: ConnectorCredentialRef,
  env: PlatformEnv | undefined,
  store: SettingsStore | undefined,
  agentEdit: import('./settings-store.ts').AgentSettingsEdit,
): Promise<void> {
  const settings = store ?? getSettingsStore(env);
  await settings.applySettingsPatch({ agentEdit, delete: [connectorCredentialSettingKey(ref)] });
}

export async function describeConnectorCredentialSource(
  ref: ConnectorCredentialRef,
  env?: PlatformEnv,
  store?: SettingsStore,
): Promise<ConnectorCredentialSource> {
  const settings = store ?? getSettingsStore(env);
  if (deploymentBoundSecretOverride(
    connectorCredentialEnvVar(ref),
    connectorCredentialBindingEnvVar(ref),
    ref.credentialBinding,
    env,
  )) {
    return 'env';
  }
  return nonEmpty(await settings.getSetting(connectorCredentialSettingKey(ref)))
    ? 'stored'
    : 'missing';
}

export async function deleteConnectorSecrets(
  agentId: string,
  refs: readonly ConnectorCredentialRef[],
  env?: PlatformEnv,
  store?: SettingsStore,
): Promise<void> {
  const settings = store ?? getSettingsStore(env);
  for (const ref of refs) {
    if (ref.agentId !== agentId) throw new Error('Connector cleanup belongs to another Agent');
    await settings.deleteSetting(connectorCredentialSettingKey(ref));
  }
}

function validatedSecretRefId(value: string): string {
  const normalized = value.trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/.test(normalized)) {
    throw new Error('Connection account secret reference is invalid');
  }
  return normalized;
}
