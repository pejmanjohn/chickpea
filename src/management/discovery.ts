import { connectionAccountOAuthRef } from '../config/api-oauth.ts';
import { resolveConnectionAccountSecret } from '../config/connector-secrets.ts';
import { ConnectionAccountRevisionConflictError } from '../config/errors.ts';
import { matchesEgressPrefix } from '../config/egress.ts';
import { allowedToolsAfterMcpDiscovery } from '../config/mcp-access.ts';
import {
  classifyMcpError,
  McpBlockedUrlError,
  type McpErrorCode,
} from '../config/mcp-errors.ts';
import { McpOAuthError, resolveMcpOAuthAccessToken } from '../config/mcp-oauth.ts';
import { buildMcpRequestHeaders } from '../config/mcp-secrets.ts';
import { discoverMcpTools, type McpDiscoveryResult } from '../config/mcp-test.ts';
import { sameMcpServerUrl, validateMcpUrl, type createMcpGuardedFetch } from '../config/mcp-url.ts';
import { resolveConnectionAccountMcpSecrets } from '../config/profile-mcp.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { ConnectionAccountApiPolicy, ConnectionAccountMcpPolicy } from '../config/types.ts';
import {
  apiCheckRequest,
  checkConnection,
  checkReplacementKey,
  connectionCheckUrl,
  connectionHeaderCredential,
  keyInPath,
  connectionUrlPrefixes,
  mcpCheckFailure,
  pathInsideConnection,
  type ApiConnectionCheck,
  type ApiConnectionScope,
  type CheckedMcpConnection,
  type ConnectionAuthShape,
  type ConnectionCheckOptions,
  type ConnectionCheckOutcome,
} from '../connections/connection-check.ts';
import type { ConnectionReason } from '../connections/connection-reason.ts';
import { mcpOAuthLifecycleDependencies } from '../connections/mcp-oauth-lifecycle.ts';
import {
  isActiveConnectionActor,
  projectEffectiveConnectionAccounts,
  projectEffectiveMcpConnections,
  resolveConnectionSecretForInvocation,
  resolveEffectiveConnectionAccounts,
} from '../connections/runtime.ts';
import type { IdentityStore } from '../identity/types.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import {
  agentConnections,
  connectionSetupBinding,
  type AgentConnectionEntry,
  type NativeConnectionPolicy,
} from './agent-connections.ts';
import { ManagementError, type ManagementOrigin, type McpKeyCheck, type SavedConnectionKeyCheck } from './types.ts';

/** The member testing a connection, in the workspace that owns its accounts. */
export interface ConnectionTestActor {
  workspaceId: string;
  actorMembershipId: string;
}

interface TestManagedConnectionInput {
  agentId: string;
  connectionId: string;
  actor: ConnectionTestActor;
  /** For an API connection: the path to GET on its first host, inside its scope. */
  path?: string;
  env?: PlatformEnv;
  config: ConfigStore;
  identity: Pick<
    IdentityStore,
    'getOrganization' | 'getMembership' | 'getMembershipAccessOverlay' | 'getUser' | 'resolveSlackIdentity'
  >;
  settings: SettingsStore;
  /** Test seam; production uses the SSRF-guarded fetch implementation. */
  createGuardedFetch?: typeof createMcpGuardedFetch;
  /** Test seam; production checks an API connection on the running target. */
  connectionCheck?: ConnectionCheckOptions;
}

export type McpConnectionTestResult =
  | { ok: true; tools: McpDiscoveryResult['tools'] }
  | { ok: false; code: McpErrorCode; message: string };

/** An MCP server that needs no credential, before Chickpea saves it. */
export interface OpenMcpServer {
  id: string;
  url: string;
  transport: 'streamable-http' | 'sse';
}

const NOT_FOUND = 'The connection was not found.';

/**
 * Checks one API or MCP connection with its saved credential, as the actor's
 * turn would use it: team accounts and the actor's own personal accounts,
 * never another member's.
 */
export async function testManagedConnection(
  input: TestManagedConnectionInput,
): Promise<ConnectionCheckOutcome> {
  const { actor } = input;
  const [accounts, bindings] = await Promise.all([
    input.config.listConnectionAccounts(actor.workspaceId),
    input.config.listAgentConnectionBindings(input.agentId),
  ]);
  const account = accounts.find(({ id }) => id === input.connectionId);
  if (!account || (account.policy.kind !== 'mcp' && account.policy.kind !== 'api') ||
      account.lifecycle === 'revoked' ||
      (account.ownerKind !== 'team' && account.ownerMembershipId !== actor.actorMembershipId) ||
      !bindings.some((binding) =>
        binding.connectionAccountId === account.id && binding.providerId === account.providerId)) {
    throw new ManagementError('invalid_request', NOT_FOUND);
  }
  if (account.policy.kind === 'api' && account.policy.authMode !== 'credential') {
    throw new ManagementError('invalid_request', 'Only API connections with a key and MCP connections can be tested. This one signs in with Google.');
  }
  if (input.path !== undefined && account.policy.kind !== 'api') {
    throw new ManagementError('invalid_request', 'path applies only to API connections.');
  }
  const selected = projectEffectiveConnectionAccounts(accounts, bindings, actor.actorMembershipId)
    .find((effective) => effective.account.id === account.id);
  if (!selected) {
    return {
      kind: 'inconclusive',
      detail: 'This connection is not ready for this Agent. Finish its setup, then test it again.',
    };
  }
  const { policy } = selected;
  if (policy.kind === 'api' && input.path !== undefined) assertPathInsideConnection(policy, input.path);
  const effective = async () => {
    if (!(await isActiveConnectionActor({ identity: input.identity, ...actor }))) {
      throw new Error('connection_changed');
    }
    return (await resolveEffectiveConnectionAccounts({ ...actor, config: input.config, agentId: input.agentId }))
      .find((entry) => entry.account.id === account.id);
  };
  const authorizeRequest = async () => {
    if ((await effective())?.account.revision !== account.revision) throw new Error('connection_changed');
  };
  const savedSecret = (connectionAccountId: string) => resolveConnectionSecretForInvocation({
    ...actor,
    config: input.config,
    settings: input.settings,
    identity: input.identity,
    ...(input.env ? { env: input.env } : {}),
    agentId: input.agentId,
    connectionAccountId,
  });
  if (policy.kind === 'api') {
    let credential: string;
    try {
      credential = await savedSecret(account.id);
    } catch {
      return {
        kind: 'inconclusive',
        url: connectionCheckUrl(policy, apiCheckRequest(policy, '', input.path).path) ?? '',
        detail: 'The saved key could not be read for this check.',
      };
    }
    return checkConnection({
      kind: 'api',
      connection: policy,
      credential,
      ...(input.path === undefined ? {} : { path: input.path }),
      authorize: async () => {
        try {
          await authorizeRequest();
          return true;
        } catch {
          return false;
        }
      },
    }, input.connectionCheck);
  }
  const server = projectEffectiveMcpConnections([selected])[0]!;
  let headers: Record<string, string>;
  try {
    const secrets = await resolveConnectionAccountMcpSecrets(server, savedSecret);
    if (server.authMode === 'oauth') {
      secrets.bearer = await resolveMcpOAuthAccessToken(
        { ref: connectionAccountOAuthRef(server.id), serverUrl: server.url },
        {
          settings: input.settings,
          refreshTelemetry: { trigger: 'admin' },
          ...mcpOAuthLifecycleDependencies(input.config, input.settings, actor.workspaceId),
          validateConnection: async (_ref, serverUrl, _revision, attemptId) => {
            const current = (await effective())?.policy;
            return current?.kind === 'mcp' && current.authMode === 'oauth' && sameMcpServerUrl(current.url, serverUrl) &&
              (attemptId === undefined || current.oauthAttemptId === attemptId);
          },
        },
      );
    }
    await authorizeRequest();
    headers = buildMcpRequestHeaders(server.authMode, secrets);
  } catch (error) {
    return mcpCheckFailure(error);
  }
  return checkConnection({
    kind: 'mcp',
    server: { id: server.id, url: server.url, transport: server.transport, headers, authorizeRequest },
  }, { discoverMcp: (target) => discoverMcpTools(target, undefined, input.createGuardedFetch) });
}

interface SaveManagedConnectionKeyInput {
  agentId: string;
  /** The connection account id. */
  connectionId: string;
  actor: ConnectionTestActor;
  /** A key the person typed. Without it, the key the connection saved but doesn't use yet is checked again. */
  key?: string | undefined;
  /** API only: the read endpoint the check GETs on the connection's first host. */
  path?: string | undefined;
  /** basic_username saves base64 of `key:`, for a connection that sends `Authorization: Basic `. */
  authShape?: ConnectionAuthShape;
  /** The account revision whose destination the caller checked the key may reach. */
  expectedRevision: number;
  surface: ManagementOrigin['kind'];
  env?: PlatformEnv;
  config: ConfigStore;
  settings: SettingsStore;
  productTelemetry?: ProductTelemetryCapture;
  /** Test seam; production checks the key on the running target. */
  connectionCheck?: ConnectionCheckOptions;
}

const CONNECTION_CHANGED = 'The connection changed while the key was being saved, so nothing was saved. Inspect the workspace again, then retry.';
const NO_UNUSED_KEY = 'Nothing was checked: this connection has no saved key waiting to be used. Pass the key the requester typed as key, or ask for the key with request_setup.';

/**
 * A check whose answer did not show the key works, so nothing was saved: an
 * API's one GET, or the tool list of the MCP server at `server`.
 */
export type RefusedConnectionKeyCheck =
  | Exclude<ApiConnectionCheck, { kind: 'ok' }>
  | (Exclude<CheckedMcpConnection, { kind: 'ok' }> & { server: string });

export type RefusedKeySetup = { url: string; pastedInChat: boolean } | { form: true };

export class ConnectionKeyRefusedError extends ManagementError {
  /**
   * @param kept the connection already had a working key, which it keeps: a
   *   replacement key is saved only once its check works.
   */
  constructor(
    readonly check: RefusedConnectionKeyCheck,
    setup?: RefusedKeySetup,
    readonly kept = false,
  ) {
    super(
      check.kind === 'key_rejected' ? 'key_rejected' : 'key_unconfirmed',
      !setup ? refusalWithoutSetupLink(check, kept)
        : 'form' in setup ? refusalWithKeyForm(check, kept)
          : refusalWithSetupLink(check, setup, kept),
    );
  }
}

function checkFinding(check: RefusedConnectionKeyCheck, kept: boolean): string {
  if ('server' in check) {
    const answer = check.status === undefined ? '' : ` ${check.server} answered HTTP ${check.status}.`;
    const saved = kept ? 'Nothing was saved: the connection keeps its current key.' : 'Nothing was saved.';
    return `${saved}${answer} ${check.reason.summary} Next step: ${check.reason.nextStep}`;
  }
  if (kept) {
    const answer = check.status === undefined ? '' : ` ${check.url} answered HTTP ${check.status}.`;
    return `Nothing was saved: the connection keeps its current key.${answer} ${check.reason?.summary ?? check.detail}`;
  }
  if (check.kind === 'key_rejected') {
    return `${new URL(check.url).host} rejected this key (HTTP 401), so nothing was saved.`;
  }
  const answer = check.status === undefined ? check.detail : `${check.url} answered HTTP ${check.status}.`;
  // Some APIs (Datadog, AWS API Gateway) answer 403 to an invalid key, so a 403 confirms nothing.
  const reading = check.kind === 'not_permitted'
    ? ' A 403 can mean the key is invalid or that it lacks access to that path.'
    : '';
  return `Nothing was saved, because Chickpea could not confirm the key. ${answer}${reading}`;
}

function refusalWithoutSetupLink(check: RefusedConnectionKeyCheck, kept: boolean): string {
  if ('server' in check) {
    return `${checkFinding(check, kept)} Tell the person in one sentence why the key wasn't saved${kept ? ' and that the connection still uses its current key' : ''}. Never repeat the key, and never ask them to paste a key in chat.`;
  }
  return check.kind === 'key_rejected'
    ? `${checkFinding(check, kept)} Tell the person the key did not work and ask for a working key with request_setup for this connection. Never ask them to paste a key in chat.`
    : `${checkFinding(check, kept)} To check it, call save_connection_key again with path set to a read endpoint of this API that the key can read, such as a list endpoint, or ask for the key with request_setup. Never repeat the key.`;
}

/** What the person is told about a key that wasn't saved. */
function refusalOutcome(check: RefusedConnectionKeyCheck, kept: boolean): string {
  const outcome = 'server' in check ? 'in one sentence why the key wasn\'t saved'
    : check.kind === 'key_rejected' ? 'the key did not work' : 'Chickpea could not confirm the key works';
  return `${outcome}${kept ? ' and that the connection still uses its current key' : ''}`;
}

function refusalWithKeyForm(check: RefusedConnectionKeyCheck, kept: boolean): string {
  return `${checkFinding(check, kept)} Tell the person ${refusalOutcome(check, kept)}, suggest they rotate the key at the service because they pasted it in chat, and point them to the ${kept ? 'Replace key' : 'Add key'} button Chickpea posts under your reply, where they add the key in a private Slack form. Never repeat the key, and never ask them to paste a key in chat.`;
}

function refusalWithSetupLink(
  check: RefusedConnectionKeyCheck,
  { url, pastedInChat }: { url: string; pastedInChat: boolean },
  kept: boolean,
): string {
  const rotate = pastedInChat ? ', suggest they rotate the key at the service because they pasted it in chat,' : '';
  return `${checkFinding(check, kept)} Tell the person ${refusalOutcome(check, kept)}${rotate} and give them the setup link below, where they can enter the key on a Chickpea page. Never repeat the key, and never ask them to paste a key in chat. Setup link: ${url}`;
}

/** The key a save checks, as the check sends it, and the value the connection's slot holds. */
interface KeyToSave {
  check: { credential: string; authShape?: ConnectionAuthShape };
  saved: string;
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
export async function saveManagedConnectionKey(
  input: SaveManagedConnectionKeyInput,
): Promise<SavedConnectionKeyCheck> {
  const entry = await memberConnection(input);
  const policy = entry?.account.policy;
  if (!entry || !policy || entry.account.revision !== input.expectedRevision || !takesKey(policy)) {
    throw new ManagementError('invalid_request', CONNECTION_CHANGED);
  }
  const key = input.key === undefined ? await savedUnusedKey(input, entry) : typedKey(input, policy, input.key);
  if (input.key !== undefined && input.surface === 'slack' &&
      await keySavedOnAnotherConnection(input, [input.key, key.saved], entry.account.id)) {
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
  const { saveTypedKey } = await import('./typed-key.ts');
  await saveTypedKey({
    config: input.config,
    settings: input.settings,
    platformEnv: input.env,
    productTelemetry: input.productTelemetry,
  }, entry, key.saved, { ok: true, ...(checked.policy ? { changes: { policy: checked.policy } } : {}) }, {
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
  return policy.kind === 'mcp' && policy.authMode !== 'oauth' &&
    (policy.authMode === 'bearer' || policy.credentialHeaderName !== undefined);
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
  key: string,
  replacement: boolean,
  unchanged: () => Promise<boolean>,
): Promise<KeyCheckToSave> {
  const server = mcpServerAddress(policy.url);
  const check = await checkMcpKey(entry, policy, key, unchanged, input.connectionCheck);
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
  const listed = { ...policy, discoveredTools: check.tools, allowedTools: allowedToolsAfterMcpDiscovery(policy, check.tools) };
  return { ok: true, check: listedTools(listed.allowedTools), policy: listed };
}

/**
 * Lists an MCP connection's tools with `key`, sent in the connection's own
 * header and prefix to its own URL, as its turns send it. Every request asks
 * first whether the connection still has the revision this check read.
 */
async function checkMcpKey(
  { account, binding }: AgentConnectionEntry,
  policy: ConnectionAccountMcpPolicy,
  key: string,
  unchanged: () => Promise<boolean>,
  options: ConnectionCheckOptions = {},
): Promise<CheckedMcpConnection> {
  const validated = validateMcpUrl(policy.url);
  if (!validated.ok) return mcpCheckFailure(new McpBlockedUrlError(validated.reason));
  const [server] = projectEffectiveMcpConnections([{
    account, binding, policy, scope: account.ownerKind === 'team' ? 'team' : 'personal',
  }]);
  if (!server) throw new ManagementError('invalid_request', CONNECTION_CHANGED);
  const headers = buildMcpRequestHeaders(policy.authMode, await resolveConnectionAccountMcpSecrets(server, async () => key));
  return checkConnection({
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
  }, options);
}

/** A server URL's query can carry a token, so only its origin and path are ever shown. */
export function mcpServerAddress(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return 'the server';
  }
}

/** A random key no service issued. */
function unusableKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `chickpea-check-${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export const API_PATH_REQUIRED = 'Nothing was sent: an API connection needs path, a read endpoint inside the connection that the key can read, such as a list endpoint (for example `.../articles`), never the bare prefix.';

type UrlScope = Pick<ApiConnectionScope, 'allowedHosts' | 'pathPrefixes'>;

/** The connection a try stays inside: its account id and the revision the door admitted. */
export interface ConnectionTrialBound {
  connectionId: string;
  revision: number;
}

/**
 * The key one try sends. A pasted key may be bounded by the connection it is
 * meant for; a saved key always is, and is read from that connection.
 */
export type ConnectionTrialCredential =
  | { kind: 'key'; key: string; within?: ConnectionTrialBound }
  | { kind: 'saved'; within: ConnectionTrialBound };

/** One try_connection GET as the door admitted it. */
export interface ApiConnectionTrialRequest {
  kind?: 'api';
  agentId: string;
  actor: ConnectionTestActor;
  /** Where the key goes and in which header. Only GET is ever sent. */
  scope: Omit<ApiConnectionScope, 'allowedMethods'>;
  authShape: ConnectionAuthShape;
  path: string;
  credential: ConnectionTrialCredential;
}

/**
 * One try_connection tool list on one of the Agent's MCP connections, as the
 * door admitted it: to the connection's own URL, in its own header.
 */
export interface McpConnectionTrialRequest {
  kind: 'mcp';
  agentId: string;
  actor: ConnectionTestActor;
  credential: Extract<ConnectionTrialCredential, { kind: 'saved' }> | { kind: 'key'; key: string; within: ConnectionTrialBound };
}

export type ConnectionTrialRequest = ApiConnectionTrialRequest | McpConnectionTrialRequest;

interface TryDependencies {
  env?: PlatformEnv;
  config: ConfigStore;
  settings: SettingsStore;
  identity: TestManagedConnectionInput['identity'];
  /** Test seam; production checks on the running target. */
  connectionCheck?: ConnectionCheckOptions;
}

type TryManagedConnectionInput = ConnectionTrialRequest & TryDependencies;

/** An MCP server's tools as a try or a save reports them: at most this many names, and how many there are. */
const MAX_TOOL_NAMES = 64;

function listedTools(names: readonly string[]): Extract<McpKeyCheck, { kind: 'ok' }> {
  return { kind: 'ok', tools: names.slice(0, MAX_TOOL_NAMES), toolsTotal: names.length };
}

/**
 * Sends one GET for try_connection, or for an MCP connection lists its tools,
 * and saves nothing. A bounded try finds its connection among the Agent's
 * connections this member manages, never by an account id alone, stays
 * inside that connection's hosts and paths, and stops if the connection
 * changes before the request leaves.
 */
export async function tryManagedConnection(input: TryManagedConnectionInput): Promise<ApiConnectionCheck | McpKeyCheck> {
  if (input.kind === 'mcp') return tryManagedMcpConnection(input);
  const { within } = input.credential;
  const scope: ApiConnectionScope = { ...input.scope, allowedMethods: ['GET'] };
  let authorize: (() => Promise<boolean>) | undefined;
  if (within) {
    const lookup = { agentId: input.agentId, connectionId: within.connectionId, actor: input.actor, config: input.config };
    const entry = await memberConnection(lookup);
    const policy = entry?.account.policy;
    if (!entry || entry.account.revision !== within.revision || policy?.kind !== 'api' ||
        policy.authMode !== 'credential') {
      throw new ManagementError('invalid_request', TRIAL_CONNECTION_CHANGED);
    }
    assertScopeInsideConnection(scope, policy);
    authorize = async () => (await memberConnection(lookup).catch(() => undefined))?.account.revision === within.revision;
  }
  assertPathInsideConnection(scope, input.path);
  let key: string;
  if (input.credential.kind === 'key') {
    key = input.credential.key;
  } else {
    try {
      key = await savedKeyForTrial(input, input.credential.within);
    } catch {
      return {
        kind: 'inconclusive',
        url: connectionCheckUrl(scope, input.path) ?? '',
        detail: 'The saved key could not be read for this check.',
      };
    }
  }
  return checkConnection({
    kind: 'api',
    connection: scope,
    credential: key,
    authShape: input.authShape,
    path: input.path,
    ...(authorize ? { authorize } : {}),
  }, input.connectionCheck);
}

const TRIAL_CONNECTION_CHANGED = 'The connection changed, so nothing was sent. Inspect the workspace again, then retry.';

/** try_connection on an MCP connection: its tools listed with the pasted or saved key, nothing saved. */
async function tryManagedMcpConnection(input: McpConnectionTrialRequest & TryDependencies): Promise<McpKeyCheck> {
  const { within } = input.credential;
  const lookup = { agentId: input.agentId, connectionId: within.connectionId, actor: input.actor, config: input.config };
  const entry = await memberConnection(lookup);
  const policy = entry?.account.policy;
  if (!entry || entry.account.revision !== within.revision || policy?.kind !== 'mcp' || !takesKey(policy)) {
    throw new ManagementError('invalid_request', TRIAL_CONNECTION_CHANGED);
  }
  let key: string;
  if (input.credential.kind === 'key') {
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
  return check.kind === 'ok' ? listedTools(check.tools.map(({ name }) => name)) : check;
}

/** A ready connection's saved key, read as the actor's turn would read it. */
function savedKeyForTrial(input: TryManagedConnectionInput, within: ConnectionTrialBound): Promise<string> {
  return resolveConnectionSecretForInvocation({
    ...input.actor,
    config: input.config,
    settings: input.settings,
    identity: input.identity,
    ...(input.env ? { env: input.env } : {}),
    agentId: input.agentId,
    connectionAccountId: within.connectionId,
  });
}

/** The URLs the scope sends to that sit inside none of the connection's own. */
export function urlsOutsideConnection(scope: UrlScope, connection: UrlScope): string[] {
  const own = connectionUrlPrefixes(connection);
  return connectionUrlPrefixes(scope).filter((url) => !own.some((prefix) => matchesEgressPrefix(url, prefix)));
}

/** Every URL the scope sends to sits inside one of the connection's own. */
export function assertScopeInsideConnection(scope: UrlScope, connection: UrlScope): void {
  const outside = urlsOutsideConnection(scope, connection);
  if (outside.length > 0) {
    const own = connectionUrlPrefixes(connection);
    throw new ManagementError(
      'invalid_request',
      `Nothing was sent: this connection's key goes only to ${own.join(', ')}, not ${outside.join(', ')}.`,
    );
  }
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
    if (saved !== undefined && values.includes(saved)) return true;
  }
  return false;
}

/** The Agent's API or MCP connection with this account id, as the member manages it. */
async function memberConnection(
  input: Pick<SaveManagedConnectionKeyInput, 'agentId' | 'connectionId' | 'actor' | 'config'>,
): Promise<AgentConnectionEntry | undefined> {
  const [accounts, bindings] = await Promise.all([
    input.config.listConnectionAccounts(input.actor.workspaceId),
    input.config.listAgentConnectionBindings(input.agentId),
  ]);
  const connections = agentConnections(accounts, bindings, input.actor.actorMembershipId);
  return [...connections.api.values(), ...connections.mcp.values()]
    .find(({ account }) => account.id === input.connectionId);
}

export function assertPathInsideConnection(policy: UrlScope, path: string): void {
  if (!pathInsideConnection(policy, path)) {
    throw new ManagementError(
      'invalid_request',
      `path must be inside the connection on its first host: ${connectionUrlPrefixes(policy).join(', ')}.`,
    );
  }
}

/** Lists an open server's tools exactly as Admin's Test connection does before it saves one. */
export async function discoverOpenMcpServer(input: {
  server: OpenMcpServer;
  /** Test seam; production uses the SSRF-guarded fetch implementation. */
  createGuardedFetch?: typeof createMcpGuardedFetch;
}): Promise<McpConnectionTestResult> {
  const validated = validateMcpUrl(input.server.url);
  if (!validated.ok) return testFailure(new McpBlockedUrlError(validated.reason), input.server.url);
  try {
    const result = await discoverMcpTools({
      id: input.server.id,
      url: validated.url,
      transport: input.server.transport,
      headers: {},
    }, undefined, input.createGuardedFetch);
    return { ok: true, tools: result.tools };
  } catch (error) {
    return testFailure(error, input.server.url);
  }
}

/** Why an open server's tools couldn't be listed, in the sentence its reason gives a person. */
async function testFailure(error: unknown, url: string): Promise<McpConnectionTestResult> {
  if (error instanceof McpOAuthError && error.code === 'reauthorization_required') {
    return { ok: false, code: 'unauthorized', message: 'This connection needs OAuth authorization.' };
  }
  const { mcpFailureReason } = await import('../connections/connection-reason.ts');
  const host = URL.canParse(url) ? new URL(url).host : undefined;
  const reason = mcpFailureReason(error, { ...(host ? { host } : {}), sentCredential: false });
  return { ok: false, code: classifyMcpError(error), message: reason.summary };
}
