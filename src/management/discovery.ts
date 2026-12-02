import { connectionAccountOAuthRef } from '../config/api-oauth.ts';
import { customSignInGrant, isCustomSignIn } from '../config/api-oauth-custom-policy.ts';
import type { ConnectionAccount } from '../config/types.ts';
import { matchesEgressPrefix } from '../config/egress.ts';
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
import {
  apiCheckRequest,
  checkConnection,
  connectionCheckUrl,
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
import { agentConnections, type AgentConnectionEntry } from './agent-connections.ts';
import { checkMcpListing } from './mcp-listing.ts';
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
  /**
   * An OAuth sign-in that can't be renewed: `retire` deletes it and turns the
   * account off, as the runtime does; `report` (check_agent, test_connection)
   * only fails the check.
   */
  failedRenewal: 'retire' | 'report';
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
  /** MCP: the tools the listing keeps wherever they appear; absent, the ones the connection grants. */
  grantedTools?: readonly string[];
}

export type McpConnectionTestResult =
  | ({ ok: true } & McpDiscoveryResult)
  | { ok: false; code: McpErrorCode; message: string };

/** An MCP server that needs no credential, before Chickpea saves it. */
export interface OpenMcpServer {
  id: string;
  url: string;
  transport: 'streamable-http' | 'sse';
  /** The tools the connection grants, which its listing keeps wherever they appear. */
  grantedTools?: readonly string[];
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
  const checked = await checkManagedConnection(input);
  return 'listing' in checked ? { kind: 'ok', tools: checked.listing.tools } : checked;
}

/** A listing of one MCP connection's tools with its saved key or sign-in, or why there is none. */
export type ManagedMcpListing =
  | { ok: true; listing: McpDiscoveryResult }
  /** `summary` is the reason alone, for a person; `message` adds a coding agent's next step. */
  | { ok: false; message: string; summary?: string };

/**
 * Lists one MCP connection's tools with its saved key or sign-in, the way
 * testManagedConnection checks it: a sign-in that can't be renewed fails the
 * listing and is kept, so a listing never demotes a connection. Every request
 * stops once the account changes from the revision it read. It keeps
 * `grantedTools` wherever the server lists them.
 */
export async function listManagedMcpTools(
  input: Omit<TestManagedConnectionInput, 'path' | 'failedRenewal' | 'grantedTools'> & { grantedTools: readonly string[] },
): Promise<ManagedMcpListing> {
  const checked = await checkManagedConnection({ ...input, failedRenewal: 'report' });
  if ('listing' in checked) return { ok: true, listing: checked.listing };
  if (checked.kind === 'ok') throw new ManagementError('invalid_request', 'Only an MCP connection lists tools.');
  const reason = 'reason' in checked ? checked.reason : undefined;
  return {
    ok: false,
    message: reason ? `${reason.summary} ${reason.nextStep}` : checked.detail,
    ...(reason ? { summary: reason.summary } : {}),
  };
}

async function checkManagedConnection(
  input: TestManagedConnectionInput,
): Promise<ApiConnectionCheck | Exclude<CheckedMcpConnection, { kind: 'ok' }> | { kind: 'inconclusive'; detail: string } | { kind: 'ok'; listing: McpDiscoveryResult }> {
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
  if (account.policy.kind === 'api' && isCustomSignIn(account.policy)) return checkCustomSignIn(input, account);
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
          ...(input.failedRenewal === 'retire'
            ? mcpOAuthLifecycleDependencies(input.config, input.settings, actor.workspaceId)
            : { keepUnusableAuthorization: true as const }),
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
  const checked = await checkMcpListing({
    id: server.id, url: server.url, transport: server.transport, headers, authorizeRequest,
    grantedTools: input.grantedTools ?? server.allowedTools,
  }, { discoverMcp: (target) => discoverMcpTools(target, undefined, input.createGuardedFetch) });
  if (checked.kind === 'ok') return { kind: 'ok', listing: checked.listing };
  if (server.authMode !== 'oauth' || checked.reason.code !== 'not_permitted') return checked;
  // A sign-in, not a key, lacks the permission, and signing in again can add it.
  const { signInCheckReason } = await import('../connections/connection-reason.ts');
  return { ...checked, reason: signInCheckReason(checked.reason) };
}

export interface SaveManagedConnectionKeyInput {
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

export const CONNECTION_CHANGED = 'The connection changed while the key was being saved, so nothing was saved. Inspect the workspace again, then retry.';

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

/**
 * Checks a key against one of an Agent's connections and saves it only when
 * the check shows it works (key-in-chat.ts). Loaded only when a key is
 * saved, so Worker startup never pays for it.
 */
export async function saveManagedConnectionKey(
  input: SaveManagedConnectionKeyInput,
): Promise<SavedConnectionKeyCheck> {
  return (await import('./key-in-chat.ts')).saveKeyFromChat(input);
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

export interface TryDependencies {
  env?: PlatformEnv;
  config: ConfigStore;
  settings: SettingsStore;
  identity: TestManagedConnectionInput['identity'];
  /** Test seam; production checks on the running target. */
  connectionCheck?: ConnectionCheckOptions;
}

export type TryManagedConnectionInput = ConnectionTrialRequest & TryDependencies;

/**
 * Sends one GET for try_connection, or for an MCP connection lists its tools,
 * and saves nothing. A bounded try finds its connection among the Agent's
 * connections this member manages, never by an account id alone, stays
 * inside that connection's hosts and paths, and stops if the connection
 * changes before the request leaves.
 */
export async function tryManagedConnection(input: TryManagedConnectionInput): Promise<ApiConnectionCheck | McpKeyCheck> {
  if (input.kind === 'mcp') return (await import('./key-in-chat.ts')).tryMcpKey(input);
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

export const TRIAL_CONNECTION_CHANGED = 'The connection changed, so nothing was sent. Inspect the workspace again, then retry.';

/** A ready connection's saved key, read as the actor's turn would read it. */
export function savedKeyForTrial(input: TryManagedConnectionInput, within: ConnectionTrialBound): Promise<string> {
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

/** The Agent's API or MCP connection with this account id, as the member manages it. */
export async function memberConnection(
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
      ...(input.server.grantedTools ? { grantedTools: input.server.grantedTools } : {}),
    }, undefined, input.createGuardedFetch);
    return { ok: true, ...result };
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

/**
 * A custom sign-in's check: a token by the same renewal a turn uses, then one
 * read with it. A check passes no demotion, so a refusal from the token
 * endpoint changes nothing; a token it gets is stored, as a sign-in needs.
 * Only client credentials gets a token in this build.
 */
async function checkCustomSignIn(
  input: TestManagedConnectionInput,
  account: ConnectionAccount,
): Promise<ApiConnectionCheck | { kind: 'inconclusive'; detail: string }> {
  const { policy } = account;
  if (policy.kind !== 'api' || customSignInGrant(policy) !== 'client_credentials') {
    return { kind: 'inconclusive', detail: 'This version of Chickpea can\'t sign in with this connection yet, so nothing was sent.' };
  }
  if (account.lifecycle !== 'ready') {
    return { kind: 'inconclusive', detail: 'This connection is not ready for this Agent. Finish its setup, then test it again.' };
  }
  if (input.path !== undefined) assertPathInsideConnection(policy, input.path);
  const { actor } = input;
  const current = async () => {
    if (!(await isActiveConnectionActor({ identity: input.identity, ...actor }))) return undefined;
    return (await input.config.listConnectionAccounts(actor.workspaceId)).find(({ id }) => id === account.id);
  };
  const [custom, reasons] = await Promise.all([import('../config/api-oauth-custom.ts'), import('../connections/connection-reason.ts')]);
  const url = connectionCheckUrl(policy, apiCheckRequest(policy, '', input.path).path) ?? '';
  let token: string;
  try {
    token = await custom.resolveCustomApiAccessToken({ account: current }, { settings: input.settings });
  } catch (error) {
    if (!(error instanceof custom.CustomApiTokenError)) throw error;
    const reason = reasons.customTokenFailureReason(error, account.label);
    const kind = error.failure === 'client_rejected' ? 'key_rejected' as const
      : error.failure === 'grant_refused' ? 'not_permitted' as const
      : error.failure === 'unavailable' && error.evidence.error === undefined ? 'unreachable' as const
      : 'inconclusive' as const;
    return { kind, url, detail: reason.summary, reason, ...(error.evidence.status ? { status: error.evidence.status } : {}) };
  }
  return checkConnection({
    kind: 'api',
    connection: {
      allowedHosts: policy.allowedHosts,
      pathPrefixes: policy.pathPrefixes,
      headerName: policy.headerName,
      ...(policy.headerValuePrefix !== undefined ? { headerValuePrefix: policy.headerValuePrefix } : {}),
      allowedMethods: policy.allowedMethods,
      ...(policy.checkRequest ? { checkRequest: policy.checkRequest } : {}),
    },
    credential: token,
    ...(input.path === undefined ? {} : { path: input.path }),
    authorize: async () => (await current())?.revision === account.revision,
  }, input.connectionCheck);
}
