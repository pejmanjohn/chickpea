import type { AgentEditor } from '../config/store.ts';
/**
 * Admin's key form, by the one save rule (management/connection-credential.ts).
 *
 * - Replace key: a new key for a connection that already works. The new key
 *   is checked first, with the connection's own check (an API's stored check,
 *   an MCP server's tool list), and replaces the saved key only when that
 *   check answers 2xx. Any other answer writes nothing, so the old key, the
 *   account and the schedules that use it stay as they were.
 * - Set up: a key for a connection that has no working key. A 2xx makes it
 *   ready; any other answer saves the key unused beside its reason.
 *
 * The Admin route loads this module only for a key, so Worker startup never
 * pays for it.
 */
import { ConnectionAccountRevisionConflictError } from '../config/errors.ts';
import { discoverMcpConnectionIdentity, type McpIdentityInput } from '../config/mcp-identity.ts';
import { buildMcpRequestHeaders } from '../config/mcp-secrets.ts';
import type { McpConnectInput, McpDiscoveryResult } from '../config/mcp-test.ts';
import { validateMcpUrl } from '../config/mcp-url.ts';
import { resolveConnectionAccountMcpSecrets } from '../config/profile-mcp.ts';
import type {
  AgentConnectionBinding,
  ConnectionAccount,
  ConnectionAccountMcpPolicy,
  McpConnectionIdentity,
} from '../config/types.ts';
import {
  apiCheckRequest,
  checkSendsNothing,
  connectionUrlPrefixes,
  keyInPath,
  pathInsideConnection,
  type ConnectionCheckOptions,
} from '../connections/connection-check.ts';
import type { ConnectionReason } from '../connections/connection-reason.ts';
import type { TypedKey } from '../connections/key-sending.ts';
import { identityWithoutCredential } from '../connections/reflected-credential.ts';
import { projectEffectiveMcpConnections } from '../connections/runtime.ts';
import { connectionSetupBinding, type AgentConnectionEntry } from '../management/agent-connections.ts';
import { saveConnectionCredential, type ConnectionCredentialStores } from '../management/connection-credential.ts';
import { checkKey } from '../management/saved-key-check.ts';
import { keyAsSaved, saveTypedKey, type TypedKeySave } from '../management/typed-key.ts';

export type ConnectionKeyReplacement =
  | { replaced: true; account: ConnectionAccount }
  | { replaced: false; reason: ConnectionReason };

/** The sentence a failed replacement ends with: nothing changed. */
export const CURRENT_KEY_KEPT = 'Your current key is still in use.';

/** The sentence a key saved without a working check starts with. */
export const KEY_SAVED_NOT_IN_USE = 'Chickpea saved this key, but it isn\'t in use yet.';

/**
 * A ready connection whose key a person types: an API key, or an MCP server's
 * bearer or required header key. A server whose key is optional answers its
 * tool list with any key or none, so no check could refuse a wrong one.
 */
export function replacesConnectionKey(account: ConnectionAccount): boolean {
  return account.lifecycle === 'ready' && takesTypedKey(account) &&
    !(account.policy.kind === 'mcp' && account.policy.credentialOptional === true);
}

/** A connection whose credential is a key a person types: an API key, or an MCP server's bearer or header key. */
function takesTypedKey(account: ConnectionAccount): boolean {
  const { policy } = account;
  if (account.lifecycle === 'revoked') return false;
  if (policy.kind === 'api') return policy.authMode === 'credential';
  return policy.kind === 'mcp' && policy.authMode !== 'oauth' &&
    (policy.authMode === 'bearer' || policy.credentialHeaderName !== undefined);
}

/** A connection with no working key that waits for a typed one. */
export function awaitsTypedKey(account: ConnectionAccount): boolean {
  return account.lifecycle !== 'ready' && takesTypedKey(account);
}

interface KeyFormInput {
  editor: AgentEditor;
  stores: ConnectionCredentialStores;
  account: ConnectionAccount;
  binding: AgentConnectionBinding;
  /** The key: one value, or one per key part in part order. */
  credential: TypedKey;
  /** For an API connection: a read endpoint on its first host the person named, inside the connection. */
  checkPath?: string | undefined;
  /** Test seams; production checks on the running target. */
  connectionCheck?: ConnectionCheckOptions;
  discoverMcp?: (input: McpConnectInput) => Promise<McpDiscoveryResult>;
  identifyMcp?: (input: McpIdentityInput) => Promise<McpConnectionIdentity | undefined>;
}

/**
 * Check `credential` against the connection, and save it in place of the
 * current key only when the check answers 2xx. The check and the save are
 * fenced on the revision the caller read. An API connection checks
 * `checkPath` when the person names one, and that path becomes its check once
 * it answers 2xx; otherwise it sends its stored check. An MCP connection's
 * tool list is refreshed from the new key's answer, as the setup page does.
 */
export async function replaceConnectionKey(input: KeyFormInput): Promise<ConnectionKeyReplacement> {
  const { account, binding, credential, stores } = input;
  if (!replacesConnectionKey(account)) throw new Error('Only a ready connection that takes a key can have it replaced');
  const fence = revisionFence(input);
  const check = await checkKey({
    account,
    binding,
    policy: account.policy as Extract<ConnectionAccount['policy'], { kind: 'api' | 'mcp' }>,
    credential,
    replacement: true,
    ...(input.checkPath === undefined ? {} : { path: input.checkPath }),
    unchanged: fence.unchanged,
  }, typedKeyCheck(input));
  if (check.kind !== 'works') {
    // A check the fence stopped, or that ran while the connection changed, says nothing about the key.
    await fence.requireUnchanged();
    return { replaced: false, reason: check.reason };
  }
  const entry = { account, binding } as AgentConnectionEntry;
  const identity = check.policy.kind === 'mcp' ? await mcpAccountIdentity(input, check.policy) : undefined;
  // A server URL that holds the secret is saved in the one form it is sent in, as every other save keeps it.
  const replaced = await saveConnectionCredential(stores, entry, await keyAsSaved(check.policy, credential), {
    changes: { policy: check.policy, ...(identity ? { identity } : {}) },
    editor: input.editor, surface: 'admin',
    retired: fence.retired,
  });
  return { replaced: true, account: replaced };
}

/** The form's check seams, for a key a person just typed: its reason reads no scope or answer (ConnectionCheckOptions). */
function typedKeyCheck(input: KeyFormInput): KeyFormInput {
  return { ...input, connectionCheck: { ...input.connectionCheck, typedKey: true } };
}

/**
 * Check `credential` against a connection with no working key and save it:
 * ready on a 2xx, otherwise unused beside the check's reason. An API
 * connection checks `checkPath` when the person names one, and that path
 * becomes its check once it answers 2xx.
 */
export async function saveAwaitedKey(input: KeyFormInput): Promise<Exclude<TypedKeySave, { kind: 'kept' }>> {
  const { account, binding, credential, stores } = input;
  if (!awaitsTypedKey(account)) throw new Error('Only a connection waiting for a typed key can take one');
  const fence = revisionFence(input);
  const check = await checkKey({
    account,
    binding,
    policy: account.policy as Extract<ConnectionAccount['policy'], { kind: 'api' | 'mcp' }>,
    credential,
    replacement: false,
    ...(input.checkPath === undefined ? {} : { path: input.checkPath }),
    unchanged: fence.unchanged,
  }, typedKeyCheck(input));
  if (check.kind !== 'works') await fence.requireUnchanged();
  // A connection that allows no read can't be checked, so a key typed for it is used as typed.
  const unchecked = check.kind !== 'works' && account.policy.kind === 'api' && checkSendsNothing(account.policy);
  const kept = check.kind === 'works' ? undefined : namedCheckKept(account.policy, credential, input.checkPath, check.reason);
  const saved = await saveTypedKey(stores, { account, binding }, credential, check.kind === 'works'
    ? { ok: true, changes: { policy: check.policy } }
    : unchecked ? { ok: true } : { ok: false, reason: check.reason, ...(kept ? { changes: { policy: kept } } : {}) },
  { editor: input.editor, surface: 'admin', retired: fence.retired, now: Date.now() });
  if (saved.kind === 'kept') throw new Error('A connection with no working key keeps none');
  return saved;
}

/**
 * As the setup page keeps it: a read path the person named becomes the API's check even when the key failed there,
 * so fixing how the key is sent checks it again at that read. Not when the service had nothing there, and never in
 * place of a read the connection already checks: a mistyped path can answer 400, 403 or 405 as well as 404.
 */
function namedCheckKept(
  policy: ConnectionAccount['policy'],
  credential: TypedKey,
  path: string | undefined,
  reason: ConnectionReason,
): ConnectionAccount['policy'] | undefined {
  if (policy.kind !== 'api' || path === undefined || reason.code === 'path_not_found' ||
      !pathInsideConnection(policy, path) || keyInPath(path, credential)) return undefined;
  const checked = apiCheckRequest(policy, credential).path;
  const bare = checked === undefined ||
    `https://${policy.allowedHosts[0]}${checked}`.replace(/\/+$/, '') === connectionUrlPrefixes(policy)[0];
  return bare ? { ...policy, checkRequest: { method: 'GET', path } } : undefined;
}

/** The account a catalog MCP server's new key works as, read as the setup page reads it; undefined when it can't tell. */
async function mcpAccountIdentity(input: KeyFormInput, policy: ConnectionAccountMcpPolicy): Promise<McpConnectionIdentity | undefined> {
  const { account, binding, credential } = input;
  const validated = validateMcpUrl(policy.url);
  if (!policy.presetId || !validated.ok) return undefined;
  const [server] = projectEffectiveMcpConnections([{
    account, binding, policy, scope: account.ownerKind === 'team' ? 'team' : 'personal',
  }]);
  if (!server) return undefined;
  const headers = buildMcpRequestHeaders(policy.authMode, await resolveConnectionAccountMcpSecrets(server, async () => credential));
  return await identityWithoutCredential(await (input.identifyMcp ?? discoverMcpConnectionIdentity)({
    id: account.id, url: validated.url, transport: policy.transport, headers, presetId: policy.presetId,
  }).catch(() => undefined), { headers });
}

function revisionFence({ stores, account, binding }: Pick<KeyFormInput, 'stores' | 'account' | 'binding'>) {
  const current = async () => (await stores.config.listConnectionAccounts(account.workspaceId))
    .find(({ id }) => id === account.id);
  const entry = { account, binding } as AgentConnectionEntry;
  return {
    unchanged: async () => (await current().catch(() => undefined))?.revision === account.revision,
    requireUnchanged: async () => {
      const now = await current();
      if (now?.revision !== account.revision) {
        throw new ConnectionAccountRevisionConflictError(account.id, account.revision, now?.revision ?? 0);
      }
    },
    // The key is tombstoned only when the slot no longer serves the destination it was checked against.
    retired: async () => {
      try {
        const now = await current();
        return !now || now.lifecycle === 'revoked' ||
          connectionSetupBinding({ account: now, binding } as AgentConnectionEntry) !== connectionSetupBinding(entry);
      } catch {
        return undefined;
      }
    },
  };
}
