/**
 * A key typed for one of an Agent's connections, checked and saved from a
 * chat door: save_connection_key and an MCP connection's try_connection.
 * An API gets one GET; an MCP server lists its tools, sent the key the way
 * its turns send it. discovery.ts loads this module only when a key is tried
 * or saved, so Worker startup never pays for it.
 */
import { resolveConnectionAccountSecret } from '../config/connector-secrets.ts';
import { ConnectionAccountRevisionConflictError } from '../config/errors.ts';
import { allowedToolsAfterMcpDiscovery, toolsPastFirstListing } from '../config/mcp-access.ts';
import { McpBlockedUrlError } from '../config/mcp-errors.ts';
import { validateMcpUrl } from '../config/mcp-url.ts';
import { mcpKeyRequest, resolveConnectionAccountMcpSecrets } from '../config/profile-mcp.ts';
import type { ConnectionAccountApiPolicy, ConnectionAccountMcpPolicy } from '../config/types.ts';
import {
  checkConnection,
  checkReplacementKey,
  connectionHeaderCredential,
  keyInPath,
  mcpCheckFailure,
  type ConnectionAuthShape,
  type ConnectionCheckOptions,
} from '../connections/connection-check.ts';
import type { ConnectionReason } from '../connections/connection-reason.ts';
import { ConnectionKeyShapeUnsupportedError } from '../connections/errors.ts';
import { keySendingOf, sendableByThisBuild, type TypedKey } from '../connections/key-sending.ts';
import { projectEffectiveMcpConnections } from '../connections/runtime.ts';
import {
  agentConnections,
  connectionSetupBinding,
  type AgentConnectionEntry,
  type NativeConnectionPolicy,
} from './agent-connections.ts';
import {
  API_PATH_REQUIRED,
  assertPathInsideConnection,
  CONNECTION_CHANGED,
  ConnectionKeyRefusedError,
  mcpServerAddress,
  memberConnection,
  savedKeyForTrial,
  TRIAL_CONNECTION_CHANGED,
  type McpConnectionTrialRequest,
  type RefusedConnectionKeyCheck,
  type SaveManagedConnectionKeyInput,
  type TryDependencies,
} from './discovery.ts';
import { checkMcpListing, withListing, type CheckedMcpListing } from './mcp-listing.ts';
import { saveTypedKey } from './typed-key.ts';
import { ManagementError, type McpKeyCheck, type SavedConnectionKeyCheck } from './types.ts';

/** A server whose URL is its secret takes that URL only on Chickpea's page, never from chat. */
const SERVER_URL_ON_SETUP_PAGE = 'Nothing was saved: this MCP server\'s URL is its secret, and the person pastes that URL only on Chickpea\'s setup page, never in chat. Ask for it with request_setup.';
const NO_UNUSED_KEY = 'Nothing was checked: this connection has no saved key waiting to be used. Pass the key the requester typed as key, or ask for the key with request_setup.';

/** The key a save checks, as the check sends it, and the value the connection's slot holds. */
interface KeyToSave {
  check: { credential: TypedKey; authShape?: ConnectionAuthShape };
  saved: TypedKey;
}

type KeyCheckToSave =
  | { ok: true; check: SavedConnectionKeyCheck; policy?: ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy }
  | { ok: false; refused: RefusedConnectionKeyCheck };

/**
 * Checks a key against one of an Agent's connections and saves it only when
 * the check shows it works, by the one save rule (typed-key.ts), so the
 * account becomes ready. An API gets one GET to `path`, which becomes the
 * connection's stored check; an MCP server lists its tools, sent the key the
 * way its turns send it, and the connection keeps the tools it listed.
 * Unlike the setup page, nothing is saved on any other answer: a 403 can
 * mean an invalid key, and many APIs answer 404 at a bare prefix whatever
 * the key. A ready connection keeps its working key unless the new one works
 * where a key that cannot work does not. The check and the save are fenced
 * on the account revision the caller checked, and the key is written only
 * while the connection still sends it where it was checked.
 *
 * Without `key`, the key the connection saved but doesn't use yet is checked
 * the same way and, once it works, the connection uses it.
 */
export async function saveKeyFromChat(
  input: SaveManagedConnectionKeyInput,
): Promise<SavedConnectionKeyCheck> {
  const entry = await memberConnection(input);
  const policy = entry?.account.policy;
  if (!entry || !policy || entry.account.revision !== input.expectedRevision || !takesKey(policy)) {
    throw new ManagementError('invalid_request', CONNECTION_CHANGED);
  }
  if (input.key !== undefined && policy.kind === 'mcp' && keySendingOf(policy).kind === 'server_url') {
    throw new ManagementError('invalid_request', SERVER_URL_ON_SETUP_PAGE);
  }
  const key = input.key === undefined ? await savedUnusedKey(input, entry) : typedKey(input, policy, input.key);
  if (input.key !== undefined && input.surface === 'slack' &&
      await keySavedOnAnotherConnection(input, [input.key].concat(key.saved), entry.account.id)) {
    throw new ManagementError(
      'invalid_request',
      'Nothing was saved: this key is already saved on another of this Agent\'s connections, and a key pasted in chat fills one connection. Ask for its key with request_setup instead.',
    );
  }
  const unchanged = async () =>
    (await memberConnection(input).catch(() => undefined))?.account.revision === entry.account.revision;
  // A ready connection keeps its working key: nothing is written unless the new one works where a key that
  // cannot work does not, so an address that answers anyone never replaces it.
  const ready = entry.account.lifecycle === 'ready';
  const checked = policy.kind === 'api'
    ? await checkApiKeyToSave(input, policy, key, ready, unchanged)
    : await checkMcpKeyToSave(input, entry, policy, key.saved, ready, unchanged);
  if (!checked.ok) throw new ConnectionKeyRefusedError(checked.refused, undefined, ready);
  await saveTypedKey({
    config: input.config,
    settings: input.settings,
    platformEnv: input.env,
    productTelemetry: input.productTelemetry,
  }, entry, key.saved, { ok: true, ...(checked.policy ? { changes: { policy: checked.policy } } : {}) }, {
    editor: { kind: 'member', membershipId: input.actor.actorMembershipId },
    surface: input.surface,
    now: Date.now(),
    retired: async () => {
      try {
        const current = await memberConnection(input);
        return !current || connectionSetupBinding(current) !== connectionSetupBinding(entry);
      } catch {
        return undefined;
      }
    },
  }).catch((error: unknown) => {
    throw error instanceof ConnectionAccountRevisionConflictError ? new ManagementError('invalid_request', CONNECTION_CHANGED) : error;
  });
  return checked.check;
}

/** Whether Chickpea sends this connection a key of its own: an API key, or an MCP server's bearer token or key header. */
function takesKey(policy: NativeConnectionPolicy): boolean {
  if (policy.kind === 'api') return policy.authMode === 'credential';
  return policy.authMode === 'bearer' || (policy.authMode !== 'oauth' && policy.credentialHeaderName !== undefined);
}

function typedKey(
  input: SaveManagedConnectionKeyInput,
  policy: ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy,
  key: string,
): KeyToSave {
  if (policy.kind === 'mcp') return { check: { credential: key }, saved: key };
  return {
    check: { credential: key, ...(input.authShape ? { authShape: input.authShape } : {}) },
    saved: connectionHeaderCredential(key, input.authShape),
  };
}

/** The key a connection with no working key saved beside the reason it isn't used yet, as its slot holds it. */
async function savedUnusedKey(input: SaveManagedConnectionKeyInput, entry: AgentConnectionEntry): Promise<KeyToSave> {
  const { account } = entry;
  const saved = account.lifecycle === 'pending' && account.policy.pendingKey
    ? await resolveConnectionAccountSecret(account, input.env, input.settings)
    : undefined;
  if (saved === undefined) throw new ManagementError('invalid_request', NO_UNUSED_KEY);
  return { check: { credential: saved }, saved };
}

async function checkApiKeyToSave(
  input: SaveManagedConnectionKeyInput,
  policy: ConnectionAccountApiPolicy,
  key: KeyToSave,
  replacement: boolean,
  unchanged: () => Promise<boolean>,
): Promise<KeyCheckToSave> {
  const { path } = input;
  if (path === undefined) throw new ManagementError('invalid_request', API_PATH_REQUIRED);
  assertPathInsideConnection(policy, path);
  // The path is stored as the connection's check, in the clear, so it never holds the key.
  if (keyInPath(path, key.check.credential)) {
    throw new ManagementError(
      'invalid_request',
      'Nothing was sent or saved: path contains the key. A key goes only in the auth header; pass a path without it.',
    );
  }
  const target = { kind: 'api' as const, connection: policy, ...key.check, path, authorize: unchanged };
  const check = replacement
    ? await checkReplacementKey(target, input.connectionCheck)
    : await checkConnection(target, input.connectionCheck);
  if (check.kind !== 'ok') return { ok: false, refused: check };
  // The path that showed the key works becomes the connection's check, which every later check without a path sends.
  const kept = policy.checkRequest?.method === 'GET' && policy.checkRequest.path === path;
  return { ok: true, check, ...(kept ? {} : { policy: { ...policy, checkRequest: { method: 'GET', path } } }) };
}

/**
 * Lists the server's tools with the key. A key that would replace a working
 * one counts only when the server refuses a key that cannot work: a server
 * that lists its tools for any key shows nothing about the new one.
 */
async function checkMcpKeyToSave(
  input: SaveManagedConnectionKeyInput,
  entry: AgentConnectionEntry,
  policy: ConnectionAccountMcpPolicy,
  key: TypedKey,
  replacement: boolean,
  unchanged: () => Promise<boolean>,
): Promise<KeyCheckToSave> {
  const server = mcpServerAddress(policy.url);
  const check = await checkMcpKey(entry, policy, key, unchanged, input.connectionCheck);
  // An edit that lands during the check stops its requests, which reads as a failed connection.
  if (check.kind !== 'ok' && !await unchanged()) throw new ManagementError('invalid_request', CONNECTION_CHANGED);
  if (check.kind !== 'ok') return { ok: false, refused: { ...check, server } };
  if (replacement && (await checkMcpKey(entry, policy, unusableKey(), unchanged, input.connectionCheck)).kind === 'ok') {
    const host = new URL(server).host;
    return {
      ok: false,
      refused: {
        kind: 'inconclusive',
        server,
        detail: 'This server also listed its tools for a key that cannot work, so the listing shows nothing about the key.',
        reason: {
          code: 'inconclusive',
          summary: `${host} lists its tools for any key, so Chickpea couldn't tell whether the new key works.`,
          evidence: { host },
          nextStep: 'The connection keeps its current key. Ask the person to add the new key with the Replace key form, which checks it the same way, or keep the current key.',
        } satisfies ConnectionReason,
      },
    };
  }
  const listed = {
    ...withListing(policy, check.listing, Date.now()),
    allowedTools: allowedToolsAfterMcpDiscovery(policy, check.listing.tools),
  };
  const notFound = toolsPastFirstListing(policy.allowedTools, listed);
  return {
    ok: true,
    check: { ...listedTools(listed.allowedTools), ...notFound.length ? { toolsNotFound: notFound } : {} },
    policy: listed,
  };
}

/**
 * Lists an MCP connection's tools with `key`, sent in the connection's own
 * header and prefix to its own URL, as its turns send it. Every request asks
 * first whether the connection still has the revision this check read.
 */
async function checkMcpKey(
  { account, binding }: AgentConnectionEntry,
  policy: ConnectionAccountMcpPolicy,
  key: TypedKey,
  unchanged: () => Promise<boolean>,
  options: ConnectionCheckOptions = {},
): Promise<CheckedMcpListing> {
  const validated = validateMcpUrl(policy.url);
  if (!validated.ok) return mcpCheckFailure(new McpBlockedUrlError(validated.reason));
  if (!sendableByThisBuild(policy)) {
    return mcpCheckFailure(new ConnectionKeyShapeUnsupportedError(), { host: new URL(validated.url).host });
  }
  const [server] = projectEffectiveMcpConnections([{
    account, binding, policy, scope: account.ownerKind === 'team' ? 'team' : 'personal',
  }]);
  if (!server) throw new ManagementError('invalid_request', CONNECTION_CHANGED);
  return checkMcpListing({
    id: account.id,
    url: validated.url,
    transport: policy.transport,
    ...mcpKeyRequest(policy.authMode, await resolveConnectionAccountMcpSecrets(server, async () => key)),
    grantedTools: policy.allowedTools,
    authorizeRequest: async () => {
      if (!await unchanged()) throw new Error('connection_changed');
    },
  }, options);
}

/** A random key no service issued. */
function unusableKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `chickpea-check-${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** An MCP server's tools as a try or a save reports them: at most this many names, and how many there are. */
const MAX_TOOL_NAMES = 64;

function listedTools(names: readonly string[]): Extract<McpKeyCheck, { kind: 'ok' }> {
  return { kind: 'ok', tools: names.slice(0, MAX_TOOL_NAMES), toolsTotal: names.length };
}

/** try_connection on an MCP connection: its tools listed with the pasted or saved key, nothing saved. */
export async function tryMcpKey(input: McpConnectionTrialRequest & TryDependencies): Promise<McpKeyCheck> {
  const { within } = input.credential;
  const lookup = { agentId: input.agentId, connectionId: within.connectionId, actor: input.actor, config: input.config };
  const entry = await memberConnection(lookup);
  const policy = entry?.account.policy;
  if (!entry || entry.account.revision !== within.revision || policy?.kind !== 'mcp' || !takesKey(policy)) {
    throw new ManagementError('invalid_request', TRIAL_CONNECTION_CHANGED);
  }
  let key: TypedKey;
  if (input.credential.kind === 'key') {
    if (keySendingOf(policy).kind === 'server_url') throw new ManagementError('invalid_request', SERVER_URL_ON_SETUP_PAGE);
    key = input.credential.key;
  } else {
    try {
      key = await savedKeyForTrial(input, within);
    } catch {
      return {
        kind: 'inconclusive',
        detail: 'The saved key could not be read for this check.',
        reason: {
          code: 'inconclusive',
          summary: 'Chickpea couldn\'t read the saved key for this check.',
          evidence: {},
          nextStep: 'Check the connection with test_connection, or ask for a new key with request_setup.',
        },
      };
    }
  }
  const unchanged = async () => (await memberConnection(lookup).catch(() => undefined))?.account.revision === within.revision;
  const check = await checkMcpKey(entry, policy, key, unchanged, input.connectionCheck);
  if (check.kind !== 'ok' && !await unchanged()) throw new ManagementError('invalid_request', TRIAL_CONNECTION_CHANGED);
  return check.kind === 'ok' ? listedTools(check.listing.tools.map(({ name }) => name)) : check;
}

/**
 * Whether another of the Agent's connections already holds the key, in any
 * of the forms `values` lists. One message can name the key's service and
 * other URLs; this stops a second connection to one of those URLs from
 * receiving the same pasted key.
 */
async function keySavedOnAnotherConnection(
  input: Pick<SaveManagedConnectionKeyInput, 'agentId' | 'actor' | 'config' | 'settings' | 'env'>,
  values: readonly string[],
  connectionId: string,
): Promise<boolean> {
  const [accounts, bindings] = await Promise.all([
    input.config.listConnectionAccounts(input.actor.workspaceId),
    input.config.listAgentConnectionBindings(input.agentId),
  ]);
  const connections = agentConnections(accounts, bindings, input.actor.actorMembershipId);
  for (const { account } of [...connections.api.values(), ...connections.mcp.values()]) {
    if (account.id === connectionId) continue;
    const saved = await resolveConnectionAccountSecret(account, input.env, input.settings);
    if (saved !== undefined && [saved].flat().some((value) => values.includes(value))) return true;
  }
  return false;
}
