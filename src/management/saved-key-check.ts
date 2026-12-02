/**
 * Checks a connection's key the way the connection sends it: a key a person
 * just typed, or the key already saved, against a new way of sending it to
 * the same destination. The key never leaves its destination: a caller checks
 * only a policy whose destination matches the account's
 * (sameMcpCredentialDestination, sameApiCredentialDestination), and every
 * request is fenced on the account revision it read.
 *
 * Callers load this module only for such a check, so Worker startup never
 * pays for it.
 */
import { customSignInGrant, isCustomSignIn } from '../config/api-oauth-custom-policy.ts';
import { resolveConnectionAccountSecret } from '../config/connector-secrets.ts';
import { allowedToolsAfterMcpDiscovery, toolsPastFirstListing } from '../config/mcp-access.ts';
import { addToolsNote } from './tools-not-found.ts';
import { McpBlockedUrlError } from '../config/mcp-errors.ts';
import type { McpConnectInput, McpDiscoveryResult } from '../config/mcp-test.ts';
import { validateMcpUrl } from '../config/mcp-url.ts';
import { mcpKeyRequest, resolveConnectionAccountMcpSecrets } from '../config/profile-mcp.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type {
  AgentConnectionBinding,
  ConnectionAccount,
  ConnectionAccountApiPolicy,
  ConnectionAccountMcpPolicy,
} from '../config/types.ts';
import {
  checkConnection,
  checkReplacementKey,
  keyInPath,
  mcpCheckFailure,
  pathInsideConnection,
  type ConnectionCheckOptions,
} from '../connections/connection-check.ts';
import { apiNotCheckedReason, type ConnectionReason } from '../connections/connection-reason.ts';
import { ConnectionKeyShapeUnsupportedError } from '../connections/errors.ts';
import { sendableByThisBuild, type TypedKey } from '../connections/key-sending.ts';
import { projectEffectiveMcpConnections } from '../connections/runtime.ts';
import { nativeCredentialRequired } from '../connections/store.ts';
import {
  resolveAgentConnectionId,
  type AgentConnections,
  type AgentConnectionWrite,
  type NativeConnectionPolicy,
} from './agent-connections.ts';
import { withoutPendingKey } from './connection-credential.ts';
import { checkMcpListing, withListing } from './mcp-listing.ts';
import { pendingConnectionKey } from './typed-key.ts';
import { AgentWriteRuleError } from './types.ts';

export interface KeyCheckInput {
  account: ConnectionAccount;
  binding: AgentConnectionBinding;
  /** The policy to check the saved key under: the account's, or an edit of it to the same destination. */
  policy: ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy;
  /** A ready connection's check: a 2xx counts only where a key that cannot work is refused, as for a new key. */
  replacement: boolean;
  /** API only: a read endpoint on the first host to check instead of the stored check. */
  path?: string;
  /** Whether the account still has the revision this check read; every request asks first. */
  unchanged: () => Promise<boolean>;
}

export type SavedKeyCheckInput = KeyCheckInput;

/**
 * - `works`: the key answered 2xx. The policy is the one checked, with an API
 *   check's new stored path or an MCP server's listed tools.
 * - `fails`: it did not, and why.
 */
export type KeyCheckResult =
  | { kind: 'works'; policy: ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy }
  | { kind: 'fails'; reason: ConnectionReason };

/** A saved key's check, or `no_key` when the slot holds none. */
export type SavedKeyCheckResult = KeyCheckResult | { kind: 'no_key' };

/** Test seams; production checks on the running target. */
export interface KeyCheckSeams {
  connectionCheck?: ConnectionCheckOptions | undefined;
  discoverMcp?: ((input: McpConnectInput) => Promise<McpDiscoveryResult>) | undefined;
}

export interface SavedKeyCheckDependencies extends KeyCheckSeams {
  env?: PlatformEnv | undefined;
  settings: SettingsStore;
}

export async function checkSavedKey(
  input: SavedKeyCheckInput,
  dependencies: SavedKeyCheckDependencies,
): Promise<SavedKeyCheckResult> {
  if (input.policy.kind === 'api' && isCustomSignIn(input.policy)) return checkSavedApp(input, input.policy, dependencies);
  const credential = await resolveConnectionAccountSecret(input.account, dependencies.env, dependencies.settings);
  return credential === undefined ? { kind: 'no_key' } : checkKey({ ...input, credential }, dependencies);
}

/**
 * A custom sign-in that its setup page saved while the token didn't read the
 * API yet: for client credentials a token from that app, for a person's
 * sign-in the token it got, under the attempt the setup wrote (the setup
 * page's own exception, R10), then the same check a key gets. `no_key` when
 * there is no app or sign-in to use.
 */
async function checkSavedApp(
  input: SavedKeyCheckInput,
  policy: ConnectionAccountApiPolicy,
  dependencies: SavedKeyCheckDependencies,
): Promise<SavedKeyCheckResult> {
  if (input.replacement || input.account.lifecycle !== 'pending') return { kind: 'no_key' };
  const [custom, { customTokenFailureReason }] = await Promise.all([
    import('../config/api-oauth-custom.ts'),
    import('../connections/connection-reason.ts'),
  ]);
  let token: string;
  try {
    token = await custom.resolveCustomApiAccessToken({
      account: async () => (await input.unchanged()) ? input.account : undefined,
      settingUp: true,
    }, {
      settings: dependencies.settings,
      // A check that runs as on Workers sends through the platform fetch, as every other request of it does.
      ...(dependencies.connectionCheck?.cloudflare ? { fetchFn: (request, init) => globalThis.fetch(request, init) } : {}),
    });
  } catch (error) {
    if (!(error instanceof custom.CustomApiTokenError)) throw error;
    if (error.failure === 'not_usable') return { kind: 'no_key' };
    return { kind: 'fails', reason: customTokenFailureReason(error, input.account.label, customSignInGrant(policy) === 'authorization_code') };
  }
  // As a turn sends it: "Bearer " when the connection names no prefix.
  const result = await checkKey({ ...input, policy: { ...policy, headerValuePrefix: policy.headerValuePrefix || 'Bearer ' }, credential: token });
  if (result.kind !== 'works' || result.policy.kind !== 'api') return result;
  const { headerValuePrefix: _sent, ...checked } = result.policy;
  return { kind: 'works', policy: { ...checked, ...(policy.headerValuePrefix !== undefined ? { headerValuePrefix: policy.headerValuePrefix } : {}) } };
}

export async function checkKey(
  input: KeyCheckInput & { credential: TypedKey },
  seams: KeyCheckSeams = {},
): Promise<KeyCheckResult> {
  const { account, binding, policy, credential } = input;
  if (policy.kind === 'api') {
    const { path } = input;
    const host = policy.allowedHosts[0];
    if (path !== undefined && !pathInsideConnection(policy, path)) {
      return { kind: 'fails', reason: apiNotCheckedReason(host, 'That address isn\'t part of this connection, so Chickpea didn\'t send the key there.', 'Name a read endpoint inside the connection\'s hosts and paths.') };
    }
    // A stored check is sent in the clear later, so it never holds the key.
    if (path !== undefined && keyInPath(path, credential)) {
      return { kind: 'fails', reason: apiNotCheckedReason(host, 'That address contains the key, so Chickpea didn\'t send it.', 'Name the address without the key; the key goes only in its own field.') };
    }
    const target = {
      kind: 'api' as const,
      connection: policy,
      credential,
      authorize: input.unchanged,
      ...(path === undefined ? {} : { path }),
    };
    const check = input.replacement
      ? await checkReplacementKey(target, seams.connectionCheck)
      : await checkConnection(target, seams.connectionCheck);
    if (check.kind !== 'ok') return { kind: 'fails', reason: check.reason };
    const kept = path === undefined || (policy.checkRequest?.method === 'GET' && policy.checkRequest.path === path);
    return { kind: 'works', policy: kept ? policy : { ...policy, checkRequest: { method: 'GET', path } } };
  }
  const validated = validateMcpUrl(policy.url);
  if (!validated.ok) return { kind: 'fails', reason: (await mcpCheckFailure(new McpBlockedUrlError(validated.reason))).reason };
  if (!sendableByThisBuild(policy)) {
    return { kind: 'fails', reason: (await mcpCheckFailure(new ConnectionKeyShapeUnsupportedError(), { host: new URL(validated.url).host })).reason };
  }
  const [server] = projectEffectiveMcpConnections([{
    account, binding, policy, scope: account.ownerKind === 'team' ? 'team' : 'personal',
  }]);
  if (!server) throw new Error('The connection is not available to this Agent');
  const check = await checkMcpListing({
    id: account.id,
    url: validated.url,
    transport: policy.transport,
    ...mcpKeyRequest(policy.authMode, await resolveConnectionAccountMcpSecrets(server, async () => credential)),
    grantedTools: policy.allowedTools,
    authorizeRequest: async () => {
      if (!await input.unchanged()) throw new Error('connection_changed');
    },
  }, { ...seams.connectionCheck, ...(seams.discoverMcp ? { discoverMcp: seams.discoverMcp } : {}) });
  if (check.kind !== 'ok') return { kind: 'fails', reason: check.reason };
  return {
    kind: 'works',
    policy: {
      ...withListing(policy, check.listing, Date.now()),
      allowedTools: allowedToolsAfterMcpDiscovery(policy, check.listing.tools),
    },
  };
}

/**
 * Checks each connection whose key stays through an Agent edit while how it
 * is sent changes (or, for an API connection, whose saved key the edit names a
 * read endpoint for), with its saved key under the new settings:
 *
 * - A ready connection changes only once the key answers 2xx with the new
 *   settings, at replacement strength; otherwise nothing is written.
 * - A connection whose saved key doesn't work yet becomes ready on a 2xx,
 *   and otherwise keeps its key beside the new reason.
 *
 * The key goes only where it already went: its destination is unchanged.
 * `notes` tells the caller, in a sentence each, whether each key works now.
 */
/** How an agent checks a key at a real read endpoint instead of the stored check. */
const CHECK_ELSEWHERE = 'On update_connection, checkPath names a read endpoint to check it at.';

export async function checkedKeyShapes(input: {
  writes: readonly AgentConnectionWrite[];
  connections: AgentConnections;
  /** For an API connection the edit names, a read endpoint to check its saved key at. */
  checkPath: { connectionId: string; path: string } | undefined;
  check: (input: SavedKeyCheckInput) => Promise<SavedKeyCheckResult>;
  /** Whether the actor may change this account; a saved key it may not is never sent for it. */
  mayManage: (account: ConnectionAccount) => boolean;
  /** The account's revision as it is now, so every request is fenced on the one this check read. */
  revisionOf: (account: ConnectionAccount) => Promise<number | undefined>;
}): Promise<{ writes: Array<AgentConnectionWrite & { promote?: true }>; notes: string[] }> {
  const { connections, checkPath, check } = input;
  const pathFor = checkPath && connections.api.get(resolveAgentConnectionId(connections, 'api', checkPath.connectionId) ?? '');
  // A check path alone checks the saved key there with nothing else changing.
  const recheck: AgentConnectionWrite[] = pathFor && (pathFor.account.lifecycle === 'ready' || pathFor.account.policy.pendingKey) &&
      !input.writes.some((write) => write.kind === 'update' && write.entry.account.id === pathFor.account.id)
    ? [{
        kind: 'update',
        entry: pathFor,
        label: pathFor.account.label,
        policy: pathFor.account.policy,
        resetCredential: false,
        keyShapeChanged: false,
      }]
    : [];
  const notes: string[] = [];
  const writes = await Promise.all([...input.writes, ...recheck].map(async (write): Promise<AgentConnectionWrite & { promote?: true }> => {
    if (write.kind !== 'update' || write.resetCredential || !input.mayManage(write.entry.account)) return write;
    const { account, binding } = write.entry;
    const path = pathFor && pathFor.account.id === account.id ? checkPath.path : undefined;
    const hasKey = account.lifecycle !== 'revoked' && (account.lifecycle !== 'pending' || account.policy.pendingKey !== undefined);
    // A custom client-credentials app the setup page saved pending is checked as a saved key is (checkSavedApp).
    const pendingApp = write.policy.kind === 'api' && isCustomSignIn(write.policy) && account.lifecycle === 'pending' &&
      account.policy.pendingKey !== undefined;
    if ((!write.keyShapeChanged && path === undefined) || !hasKey || (write.policy.authMode === 'oauth' && !pendingApp) ||
        !nativeCredentialRequired(write.policy)) return write;
    const replacement = account.lifecycle === 'ready';
    const result = await check({
      account,
      binding,
      policy: write.policy,
      replacement,
      ...(path === undefined ? {} : { path }),
      unchanged: async () => await input.revisionOf(account).catch(() => undefined) === account.revision,
    });
    // No key to carry to settings that need one: the connection waits for setup, as after a destination change.
    if (result.kind === 'no_key') {
      if (pendingApp) notes.push(`${write.label} has no saved app secret to check, so it waits for setup again. Send the person its setup link.`);
      return { ...write, policy: withoutPendingKey(write.policy), resetCredential: true, keyShapeChanged: false };
    }
    if (result.kind === 'works') {
      notes.push(replacement
        ? `Chickpea checked ${write.label}'s saved key with these settings, and it works.`
        : `${write.label}'s saved key works with these settings, so it is ready now.`);
      const notFound = write.policy.kind === 'mcp' && result.policy.kind === 'mcp'
        ? toolsPastFirstListing(write.policy.allowedTools, result.policy) : [];
      if (notFound.length > 0) notes.push(addToolsNote(write.label, notFound));
      return { ...write, policy: withoutPendingKey(result.policy), ...(replacement ? {} : { promote: true as const }) };
    }
    if (replacement) {
      // A ready connection keeps the settings its key works with. When its check can't show the key works with
      // those either, the check says nothing about this change, which applies with the key as it was.
      const current = write.keyShapeChanged && await check({
        account,
        binding,
        policy: account.policy as NativeConnectionPolicy,
        replacement,
        ...(path === undefined ? {} : { path }),
        unchanged: async () => await input.revisionOf(account).catch(() => undefined) === account.revision,
      });
      if (current && current.kind === 'fails') {
        notes.push(`Chickpea couldn't confirm ${write.label}'s saved key with these settings or the ones before: ${result.reason.summary} The change is saved, and the key is in use as before. ${CHECK_ELSEWHERE}`);
        return write;
      }
      throw new AgentWriteRuleError(
        `Nothing changed: ${write.label}'s saved key doesn't work with ${write.keyShapeChanged ? 'these settings, so it keeps the ones that work' : 'that address'}. ${result.reason.summary} ${result.reason.nextStep}`,
      );
    }
    notes.push(`${write.label}'s saved key still doesn't work with these settings, so it is not in use yet. ${result.reason.summary} ${result.reason.nextStep}`);
    const policy: NativeConnectionPolicy = account.policy.pendingKey
      ? { ...write.policy, pendingKey: pendingConnectionKey(result.reason, Date.now()) }
      : write.policy;
    return { ...write, policy };
  }));
  return { writes, notes };
}
