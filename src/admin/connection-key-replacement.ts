/**
 * Admin's Replace key: a new key for a connection that already works. The
 * new key is checked first, with the connection's own check (an API's stored
 * check, an MCP server's tool list), and replaces the saved key only when
 * that check answers 2xx. Any other answer writes nothing, so the old key,
 * the account and the schedules that use it stay as they were.
 *
 * The Admin route loads this module only for a replacement, so Worker
 * startup never pays for it.
 */
import { ConnectionAccountRevisionConflictError } from '../config/errors.ts';
import { allowedToolsAfterMcpDiscovery } from '../config/mcp-access.ts';
import { McpBlockedUrlError } from '../config/mcp-errors.ts';
import { buildMcpRequestHeaders } from '../config/mcp-secrets.ts';
import type { McpConnectInput, McpDiscoveryResult } from '../config/mcp-test.ts';
import { validateMcpUrl } from '../config/mcp-url.ts';
import { resolveConnectionAccountMcpSecrets } from '../config/profile-mcp.ts';
import type { AgentConnectionBinding, ConnectionAccount } from '../config/types.ts';
import {
  checkConnection,
  checkReplacementKey,
  keyInPath,
  mcpCheckFailure,
  pathInsideConnection,
  type ConnectionCheckOptions,
} from '../connections/connection-check.ts';
import { apiNotCheckedReason, type ConnectionReason } from '../connections/connection-reason.ts';
import { projectEffectiveMcpConnections } from '../connections/runtime.ts';
import { connectionSetupBinding, type AgentConnectionEntry } from '../management/agent-connections.ts';
import { saveConnectionCredential, type ConnectionCredentialStores } from '../management/connection-credential.ts';

export type ConnectionKeyReplacement =
  | { replaced: true; account: ConnectionAccount }
  | { replaced: false; reason: ConnectionReason };

/** The sentence a failed replacement ends with: nothing changed. */
export const CURRENT_KEY_KEPT = 'Your current key is still in use.';

/**
 * A ready connection whose key a person types: an API key, or an MCP server's
 * bearer or required header key. A server whose key is optional answers its
 * tool list with any key or none, so no check could refuse a wrong one.
 */
export function replacesConnectionKey(account: ConnectionAccount): boolean {
  const { policy } = account;
  if (account.lifecycle !== 'ready') return false;
  if (policy.kind === 'api') return policy.authMode === 'credential';
  return policy.kind === 'mcp' && policy.authMode !== 'oauth' &&
    (policy.authMode === 'bearer' || (policy.credentialHeaderName !== undefined && policy.credentialOptional !== true));
}

/**
 * Check `credential` against the connection, and save it in place of the
 * current key only when the check answers 2xx. The check and the save are
 * fenced on the revision the caller read. An API connection checks
 * `checkPath` when the person names one, and that path becomes its check once
 * it answers 2xx; otherwise it sends its stored check. An MCP connection's
 * tool list is refreshed from the new key's answer, as the setup page does.
 */
export async function replaceConnectionKey(input: {
  stores: ConnectionCredentialStores;
  account: ConnectionAccount;
  binding: AgentConnectionBinding;
  credential: string;
  /** For an API connection: a read endpoint on its first host the person named, inside the connection. */
  checkPath?: string | undefined;
  /** Test seams; production checks on the running target. */
  connectionCheck?: ConnectionCheckOptions;
  discoverMcp?: (input: McpConnectInput) => Promise<McpDiscoveryResult>;
}): Promise<ConnectionKeyReplacement> {
  const { account, binding, credential, stores } = input;
  if (!replacesConnectionKey(account)) throw new Error('Only a ready connection that takes a key can have it replaced');
  const entry = { account, binding } as AgentConnectionEntry;
  const current = async () => (await stores.config.listConnectionAccounts(account.workspaceId))
    .find(({ id }) => id === account.id);
  const unchanged = async () => (await current().catch(() => undefined))?.revision === account.revision;
  // A check the fence stopped, or that ran while the connection changed, says nothing about the key.
  const refused = async (reason: ConnectionReason): Promise<ConnectionKeyReplacement> => {
    const now = await current();
    if (now?.revision !== account.revision) {
      throw new ConnectionAccountRevisionConflictError(account.id, account.revision, now?.revision ?? 0);
    }
    return { replaced: false, reason };
  };
  const { policy } = account;
  let changes: Partial<Pick<ConnectionAccount, 'policy'>> = {};
  if (policy.kind === 'api') {
    const { checkPath } = input;
    const host = policy.allowedHosts[0];
    if (checkPath !== undefined && !pathInsideConnection(policy, checkPath)) {
      return { replaced: false, reason: apiNotCheckedReason(host, 'That address isn\'t part of this connection, so Chickpea didn\'t send the key there.', 'Name a read endpoint inside the connection\'s hosts and paths.') };
    }
    // A stored check is sent in the clear later, so it never holds the key.
    if (checkPath !== undefined && keyInPath(checkPath, credential)) {
      return { replaced: false, reason: apiNotCheckedReason(host, 'That address contains the key, so Chickpea didn\'t send it.', 'Name the address without the key; the key goes only in its own field.') };
    }
    // A 2xx counts only where a key that cannot work is refused, so an address that answers anyone replaces nothing.
    const check = await checkReplacementKey({
      kind: 'api', connection: policy, credential, authorize: unchanged, ...(checkPath === undefined ? {} : { path: checkPath }),
    }, input.connectionCheck);
    if (check.kind !== 'ok') return refused(check.reason);
    // The path that showed the new key works becomes the connection's check.
    if (checkPath !== undefined && !(policy.checkRequest?.method === 'GET' && policy.checkRequest.path === checkPath)) {
      changes = { policy: { ...policy, checkRequest: { method: 'GET', path: checkPath } } };
    }
  } else if (policy.kind === 'mcp') {
    const validated = validateMcpUrl(policy.url);
    if (!validated.ok) {
      return { replaced: false, reason: (await mcpCheckFailure(new McpBlockedUrlError(validated.reason))).reason };
    }
    const [server] = projectEffectiveMcpConnections([{
      account, binding, policy, scope: account.ownerKind === 'team' ? 'team' : 'personal',
    }]);
    if (!server) throw new Error('The connection is not available to this Agent');
    const headers = buildMcpRequestHeaders(policy.authMode, await resolveConnectionAccountMcpSecrets(server, async () => credential));
    const check = await checkConnection({
      kind: 'mcp',
      server: {
        id: account.id,
        url: validated.url,
        transport: policy.transport,
        headers,
        authorizeRequest: async () => {
          if (!await unchanged()) throw new Error('connection_changed');
        },
      },
    }, { ...input.connectionCheck, ...(input.discoverMcp ? { discoverMcp: input.discoverMcp } : {}) });
    if (check.kind !== 'ok') return refused(check.reason);
    changes = {
      policy: { ...policy, discoveredTools: check.tools, allowedTools: allowedToolsAfterMcpDiscovery(policy, check.tools) },
    };
  }
  const replaced = await saveConnectionCredential(stores, entry, credential, {
    changes,
    surface: 'admin',
    // The key is tombstoned only when the slot no longer serves the policy it was checked against.
    retired: async () => {
      try {
        const now = await current();
        return !now || now.lifecycle === 'revoked' || connectionSetupBinding({ account: now, binding } as AgentConnectionEntry) !==
          connectionSetupBinding(entry);
      } catch {
        return undefined;
      }
    },
  });
  return { replaced: true, account: replaced };
}
