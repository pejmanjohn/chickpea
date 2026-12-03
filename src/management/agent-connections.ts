import { randomUUID } from 'node:crypto';

import {
  connectionAccountCredentialBinding,
  connectionAccountCredentialBindingHolds,
  sameApiCredentialDestination,
  sameApiCredentialPolicy,
  sameMcpCredentialDestination,
  sameMcpCredentialPolicy,
} from '../config/connection-credential-binding.ts';
import type {
  AgentConnectionBinding,
  ApiConnectionConfig,
  ConnectionAccount,
  ConnectionAccountApiPolicy,
  ConnectionAccountMcpPolicy,
  CustomAgentConfig,
  KeyPart,
  KeySending,
  McpConnectionConfig,
  McpConnectionIdentity,
  McpConnectionToolInfo,
} from '../config/types.ts';
import { CONNECTION_ID_PATTERN } from '../config/agent-write-rules.ts';
import { carriedSignInFields, copyOAuthServer, customSignInProblem, isCustomSignIn } from '../config/api-oauth-custom-policy.ts';
import { keptToolPolicies, withoutMarks } from '../config/mcp-tool-policy.ts';
import { canonicalMcpServerUrl } from '../config/mcp-url.ts';
import { connectionReason } from '../connections/health-view.ts';
import {
  apiLegacyKeyFields,
  carriedKeyFields,
  copyHostPaths,
  copyKeySending,
  hostPathsFitLegacyFields,
  hostPathsLegacyFields,
  isHeaderPart,
  keyPartsOf,
  keyQueryParamOf,
  keySendingOf,
  movesOneKeyBetweenFamilies,
  queryKeySending,
} from '../connections/key-sending.ts';
import { toolStatesOf, type McpToolStates } from '../connections/tool-states.ts';
import { canonicalJson } from './contracts.ts';
import { AgentWriteRuleError, type ManagementSetupRecord } from './types.ts';

/**
 * The connection fields a management client reads from inspect_workspace and
 * writes back. The server owns every other field: the credential namespace and
 * header policy, status, discovered tools and their schema fingerprints, review
 * mode, and the provider-reported identity.
 */
export const MCP_CLIENT_FIELDS = [
  'id',
  'displayName',
  'url',
  'transport',
  'authMode',
  'headerNames',
  'enabled',
  'allowedTools',
  'toolPolicies',
  'oauthScope',
  'presetId',
  'guide',
] as const satisfies readonly (keyof McpConnectionConfig)[];

export const API_CLIENT_FIELDS = [
  'id',
  'displayName',
  'allowedHosts',
  'pathPrefixes',
  'headerName',
  'headerValuePrefix',
  'allowedMethods',
  'enabled',
  'authMode',
  'oauthProvider',
  'oauthScopes',
  'oauthAppType',
  'presetId',
  'guide',
] as const satisfies readonly (keyof ApiConnectionConfig)[];

const MCP_HEADER_POLICY_FIELDS = [
  'credentialHeaderName',
  'credentialValuePrefix',
  'credentialOptional',
] as const satisfies readonly (keyof McpConnectionConfig)[];

const MCP_OBSERVED_FIELDS = [
  'credentialRef',
  'lifecycleStatus',
  'statusText',
  'discoveredTools',
  'toolsListed',
  'oauthAttemptId',
  'lastCheckedAt',
  'identity',
] as const satisfies readonly (keyof McpConnectionConfig)[];

const API_OBSERVED_FIELDS = [
  'credentialRef',
  'lifecycleStatus',
  'statusText',
  'identity',
] as const satisfies readonly (keyof ApiConnectionConfig)[];

/**
 * An MCP connection as a management write gives it. Only the management MCP
 * door's next surface also sends `credentialValuePrefix`, the text before an
 * MCP server's key in its header; no snapshot shows it. No door sends
 * `keySending` yet: a write that leaves it out keeps the stored one while the
 * legacy fields still say what it stands for (connections/key-sending.ts).
 */
export type ManagementMcpConnection = Pick<McpConnectionConfig, typeof MCP_CLIENT_FIELDS[number]> &
  Partial<Pick<McpConnectionConfig, 'credentialValuePrefix' | 'keySending'>> & KeyQueryParamField & ServerUrlKeyField;
/** An API connection as a management write gives it; `keySending`, `hostPaths`, `oauthServer` and `oauthGrant` as for MCP. */
export type ManagementApiConnection = Pick<ApiConnectionConfig, typeof API_CLIENT_FIELDS[number]> &
  Partial<Pick<ApiConnectionConfig, 'keySending' | 'hostPaths' | 'oauthServer' | 'oauthGrant'>> & KeyQueryParamField &
  { keyParts?: ManagementKeyPart[] };

/** Shown by snapshots; a write stores it as keySending. */
type KeyQueryParamField = { keyQueryParam?: string };
/** An MCP server whose URL is its secret, which the person pastes on the setup page: shown by snapshots, stored as keySending. */
type ServerUrlKeyField = { keyFormat?: 'server_url' };

/** A key part as snapshots show it and a write gives it; stored as keySending parts. A write's `keyParts: []` is one key again. */
export type ManagementKeyPart = { label: string; header?: string; prefix?: string; queryParam?: string };

/** Read-only server state of one Agent connection, reported beside the writable policy. */
export interface ManagementConnectionStatus {
  kind: 'mcp' | 'api';
  id: string;
  lifecycleStatus: 'pending' | 'ready' | 'failed';
  statusText: string;
  discoveredTools?: Array<Omit<McpConnectionToolInfo, 'inputSchema'>>;
  /** MCP: granted tools the Agent can't call now, and why (connections/tool-states.ts). */
  blockedTools?: McpToolStates['blocked'];
  /** MCP: listed tools no management door grants, and why. */
  unavailableTools?: McpToolStates['unavailable'];
  identity?: McpConnectionIdentity;
  lastCheckedAt?: number;
}

/**
 * What an edit must keep the same for a connection's saved key to stay:
 * `destination`, where the key goes (connection-credential-binding.ts), or
 * `policy`, every field of how it is sent as well. Every door uses
 * `destination`, except the management MCP's frozen surface, whose
 * update_connection says a header or prefix change deletes the key.
 */
export type CredentialFence = 'destination' | 'policy';

export function managementMcpConnection(connection: ManagementMcpConnection): ManagementMcpConnection {
  return withTrimmedGuide(pickDefined(connection, MCP_CLIENT_FIELDS));
}

export function managementApiConnection(connection: ManagementApiConnection): ManagementApiConnection {
  return withTrimmedGuide(pickDefined(connection, API_CLIENT_FIELDS));
}

/** As a snapshot shows it, with its key's query parameter, or that its URL holds the secret. */
export function snapshotMcpConnection(connection: McpConnectionConfig): ManagementMcpConnection {
  const keyQueryParam = keyQueryParamOf(connection);
  return {
    ...managementMcpConnection(connection),
    ...(keyQueryParam === undefined ? {} : { keyQueryParam }),
    ...(keySendingOf(connection).kind === 'server_url' ? { keyFormat: 'server_url' as const } : {}),
  };
}

/** As a snapshot shows it, with its key's query parameter or its key parts, and each host's own path prefixes. */
export function snapshotApiConnection(connection: ApiConnectionConfig): ManagementApiConnection {
  const keyQueryParam = keyQueryParamOf(connection);
  const keyParts = keyPartsOf(connection)?.map(managementKeyPart);
  return {
    ...managementApiConnection(connection),
    ...(keyQueryParam === undefined ? {} : { keyQueryParam }),
    ...(keyParts ? { keyParts } : {}),
    ...(connection.hostPaths ? { hostPaths: copyHostPaths(connection.hostPaths) } : {}),
    // A custom sign-in's server and grant, which get_agent names; a write that resends them keeps them.
    ...(isCustomSignIn(connection) && connection.oauthServer ? { oauthServer: copyOAuthServer(connection.oauthServer) } : {}),
    ...(isCustomSignIn(connection) && connection.oauthGrant ? { oauthGrant: connection.oauthGrant } : {}),
  };
}

function managementKeyPart(part: KeyPart): ManagementKeyPart {
  return isHeaderPart(part)
    ? { label: part.label, header: part.header, ...(part.prefix ? { prefix: part.prefix } : {}) }
    : { label: part.label, queryParam: part.query };
}

/** keyQueryParam or keyParts as the keySending they stand for, with the header fields it projects to. */
function namedApiKeySending({ keyQueryParam, keyParts, ...rest }: ManagementApiConnection): ManagementApiConnection {
  if (keyParts?.length) {
    if (keyQueryParam !== undefined || rest.keySending) throw new AgentWriteRuleError(`Connection ${rest.id} takes keyParts or keyQueryParam, not both.`);
    if (rest.authMode === 'oauth') throw new AgentWriteRuleError(`Connection ${rest.id} signs in, so it takes no keyParts.`);
    const keySending: KeySending = { kind: 'parts', parts: keyParts.map((part, index) => storedKeyPart(rest.id, part, index)) };
    const { headerValuePrefix: _prefix, ...unprefixed } = rest;
    return { ...unprefixed, ...apiLegacyKeyFields(keySending), keySending };
  }
  if (keyQueryParam === undefined) return rest;
  if (rest.headerName.toLowerCase() !== 'authorization' || rest.headerValuePrefix || rest.keySending) {
    throw queryKeyRefusal(rest.id, keyQueryParam, 'headerName is Authorization with no headerValuePrefix');
  }
  return { ...rest, headerName: 'Authorization', keySending: queryKeySending(keyQueryParam) };
}

/** namedApiKeySending for an MCP server, and keyFormat server_url as the keySending it stands for. */
function namedMcpKeySending({ keyQueryParam, keyFormat, ...rest }: ManagementMcpConnection): ManagementMcpConnection {
  if (keyFormat === 'server_url') {
    if (keyQueryParam !== undefined || rest.authMode !== 'bearer' || rest.headerNames.length > 0 || rest.credentialValuePrefix ||
        (rest.keySending && rest.keySending.kind !== 'server_url')) {
      throw new AgentWriteRuleError(`Connection ${rest.id}'s URL is its secret, which the person pastes on the setup page, so its authMode is bearer with no headerNames or keyQueryParam.`);
    }
    return { ...rest, keySending: { kind: 'server_url' } };
  }
  if (keyQueryParam === undefined) return rest;
  if (rest.authMode !== 'bearer' || rest.headerNames.length > 0 || rest.credentialValuePrefix || rest.keySending) {
    throw queryKeyRefusal(rest.id, keyQueryParam, 'authMode is bearer with no headerNames');
  }
  return { ...rest, keySending: queryKeySending(keyQueryParam) };
}

function storedKeyPart(id: string, { label, header, prefix, queryParam }: ManagementKeyPart, index: number): KeyPart {
  if ((header === undefined) === (queryParam === undefined) || (prefix !== undefined && header === undefined)) {
    throw new AgentWriteRuleError(`Connection ${id} key part ${index + 1} goes in a header, with an optional prefix, or a queryParam.`);
  }
  return header !== undefined ? { label, header, ...(prefix ? { prefix } : {}) } : { label, query: queryParam! };
}

function queryKeyRefusal(id: string, param: string, fields: string): AgentWriteRuleError {
  return new AgentWriteRuleError(`Connection ${id} sends its key as the ${param} query parameter, so its ${fields}.`);
}

/** Trims the guide of a picked copy in place, dropping a blank one. */
function withTrimmedGuide<T extends { guide?: string }>(picked: T): T {
  const guide = picked.guide?.trim();
  if (guide) picked.guide = guide;
  else delete picked.guide;
  return picked;
}

/**
 * The stored MCP connections after a management write. Each takes only the
 * client fields from the write, except that a write which leaves out
 * toolPolicies leaves them unchanged. Matched by id, the stored connection
 * supplies review mode and its header policy, and, while the fence holds, its
 * secret namespace and observed state. A connection that is new or whose
 * fence broke starts unconfigured.
 */
export function mcpConnectionsAfterWrite(
  stored: readonly McpConnectionConfig[],
  written: readonly ManagementMcpConnection[],
  fence: CredentialFence = 'destination',
): McpConnectionConfig[] {
  const storedById = new Map(stored.map((connection) => [connection.id, connection]));
  return written.map((given) => {
    const input = namedMcpKeySending(given);
    const policy = managementMcpConnection(input);
    const previous = storedById.get(policy.id);
    // A mark goes with its tool's allowance and a limit stays with its tool, as on Admin's tool editor and update_connection.
    const toolPolicies = policy.toolPolicies
      ? withoutMarks(policy.toolPolicies, (tool) => !policy.allowedTools.includes(tool))
      : previous?.toolPolicies && keptToolPolicies(previous, policy.allowedTools);
    if (toolPolicies) policy.toolPolicies = toolPolicies;
    const kept: Omit<McpConnectionConfig, 'lifecycleStatus' | 'statusText' | 'discoveredTools'> = {
      ...policy,
      ...(previous && headerPolicyStillApplies(previous, policy)
        ? pickDefined(previous, MCP_HEADER_POLICY_FIELDS)
        : {}),
      ...(input.credentialValuePrefix !== undefined ? { credentialValuePrefix: input.credentialValuePrefix } : {}),
      ...(previous?.toolAccessMode ? { toolAccessMode: previous.toolAccessMode } : {}),
    };
    Object.assign(kept, carriedKeyFields(kept, input, previous));
    if (previous) {
      const carried: McpConnectionConfig = { ...pickDefined(previous, MCP_OBSERVED_FIELDS), ...kept };
      if (sameMcpCredentialPolicy(previous, carried)) return carried;
    }
    // An account stores one credential; with no bearer or OAuth auth it goes in the one header.
    const [onlyHeader] = kept.headerNames;
    if (!kept.credentialHeaderName && kept.authMode === 'none' && onlyHeader !== undefined) {
      kept.credentialHeaderName = onlyHeader;
    }
    // A new header or transport for the same server: the key and what Chickpea saw of the server stay.
    if (previous && fence === 'destination' && sameMcpCredentialDestination(previous, kept)) {
      return { ...pickDefined(previous, MCP_OBSERVED_FIELDS), ...kept };
    }
    const ready = kept.authMode === 'none' &&
      (!kept.credentialHeaderName || kept.credentialOptional === true);
    return {
      ...kept,
      lifecycleStatus: ready ? 'ready' : 'pending',
      statusText: ready ? 'Ready' : 'Setup required',
      // Discovery narrows a non-empty grant to these names. An empty list
      // counts as never discovered, so outside review mode the first
      // discovery grants every tool the server offers.
      discoveredTools: kept.allowedTools.map((name) => ({ name })),
    };
  });
}

/** The stored API connections after a management write; see mcpConnectionsAfterWrite. */
export function apiConnectionsAfterWrite(
  stored: readonly ApiConnectionConfig[],
  written: readonly ManagementApiConnection[],
  fence: CredentialFence = 'destination',
): ApiConnectionConfig[] {
  const storedById = new Map(stored.map((connection) => [connection.id, connection]));
  return written.map((given) => {
    const input = namedApiKeySending(given);
    const picked = managementApiConnection(input);
    const previous = storedById.get(picked.id);
    // `keyParts: []` takes key parts back to one key, even in the header the first part used.
    const carryFrom = given.keyParts?.length === 0 && previous
      ? { ...(previous.hostPaths ? { hostPaths: previous.hostPaths } : {}) }
      : previous;
    const policy = inHostPathsOrder({ ...picked, ...carriedKeyFields(picked, input, carryFrom), ...carriedSignInFields(picked, input, previous) });
    const kept = apiConnectionStateKept(previous, policy) ??
      (previous && fence === 'destination' && sameApiCredentialDestination(previous, policy)
        ? pickDefined(previous, API_OBSERVED_FIELDS)
        : undefined);
    return { ...(kept ?? API_CONNECTION_AWAITING_CREDENTIAL), ...policy };
  });
}

/**
 * The connection with its hosts and prefixes in its hostPaths' order, so the
 * first host is the one every check reads (connections/connection-check.ts).
 * Only when they already say what hostPaths stands for: a write that
 * contradicts it is left for the write rules to refuse.
 */
function inHostPathsOrder<Connection extends ManagementApiConnection>(connection: Connection): Connection {
  const { hostPaths } = connection;
  return hostPaths && hostPathsFitLegacyFields(connection, hostPaths)
    ? { ...connection, ...hostPathsLegacyFields(hostPaths) }
    : connection;
}

/** A new API connection, or one whose credential policy changed, waits for its credential. */
export const API_CONNECTION_AWAITING_CREDENTIAL = {
  lifecycleStatus: 'pending',
  statusText: 'Setup required',
} as const satisfies Pick<ApiConnectionConfig, 'lifecycleStatus' | 'statusText'>;

/**
 * The server-owned state a written API connection keeps from its stored
 * entry: all of it while the credential policy is unchanged, none otherwise.
 * Admin and management writes both take it from storage, never from input.
 */
export function apiConnectionStateKept(
  previous: ApiConnectionConfig | undefined,
  next: ManagementApiConnection,
): Pick<ApiConnectionConfig, typeof API_OBSERVED_FIELDS[number]> | undefined {
  return previous && sameApiCredentialPolicy(previous, next)
    ? pickDefined(previous, API_OBSERVED_FIELDS)
    : undefined;
}

export function managementConnectionStatus(
  agent: Pick<CustomAgentConfig, 'mcpServers' | 'apiConnections'> & { mcp?: AgentConnections['mcp'] },
): ManagementConnectionStatus[] {
  return [
    ...agent.mcpServers.map((connection): ManagementConnectionStatus => ({
      kind: 'mcp',
      id: connection.id,
      lifecycleStatus: connection.lifecycleStatus,
      statusText: connection.statusText,
      discoveredTools: connection.discoveredTools.map(({ inputSchema: _inputSchema, ...tool }) => tool),
      ...toolStateLists(agent.mcp?.get(connection.id)),
      ...(connection.identity ? { identity: connection.identity } : {}),
      ...(connection.lastCheckedAt !== undefined ? { lastCheckedAt: connection.lastCheckedAt } : {}),
    })),
    ...agent.apiConnections.map((connection): ManagementConnectionStatus => ({
      kind: 'api',
      id: connection.id,
      // A legacy credential connection has no status and is in use.
      lifecycleStatus: connection.lifecycleStatus ?? 'ready',
      statusText: connection.statusText ?? '',
      ...(connection.identity ? { identity: connection.identity } : {}),
    })),
  ];
}

/**
 * A connection's blocked and unavailable tools, each list only when it names
 * one. Slack reads them, so a reviewed connector's tools read as Slack grants
 * them: none. The plugin's get_agent gives a reviewed connector its own
 * reviewedTools instead.
 */
function toolStateLists(entry: AgentConnectionEntry | undefined): Pick<ManagementConnectionStatus, 'blockedTools' | 'unavailableTools'> {
  const states = entry && toolStatesOf(entry.account, entry.binding, 'slack');
  return {
    ...(states?.blocked.length ? { blockedTools: states.blocked } : {}),
    ...(states?.unavailable.length ? { unavailableTools: states.unavailable } : {}),
  };
}

export type ConnectionLane = 'mcp' | 'api';

export type NativeConnectionAccount = ConnectionAccount & {
  policy: ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy;
};

export interface AgentConnectionEntry {
  account: NativeConnectionAccount;
  binding: AgentConnectionBinding;
}

/**
 * An Agent's MCP servers and API connections as one member manages them: the
 * Agent's enabled bindings to native connection accounts, team-owned or the
 * member's own, which are the accounts Admin lists under "In this Agent". A
 * connection's id is its account's provider id, or the account id when two
 * connections in the lane share a provider id.
 */
export interface AgentConnections {
  mcpServers: McpConnectionConfig[];
  apiConnections: ApiConnectionConfig[];
  mcp: ReadonlyMap<string, AgentConnectionEntry>;
  api: ReadonlyMap<string, AgentConnectionEntry>;
}


const ACCOUNT_STATUS = {
  ready: { lifecycleStatus: 'ready', statusText: 'Connected' },
  pending: { lifecycleStatus: 'pending', statusText: 'Setup required' },
  needs_attention: { lifecycleStatus: 'failed', statusText: 'Needs attention' },
} as const satisfies Record<
  Exclude<ConnectionAccount['lifecycle'], 'revoked'>,
  { lifecycleStatus: McpConnectionConfig['lifecycleStatus']; statusText: string }
>;

/** An account's status, and why it isn't working. A ready account has a working credential. */
function accountStatus(account: NativeConnectionAccount, lifecycle: Exclude<ConnectionAccount['lifecycle'], 'revoked'>) {
  const status = ACCOUNT_STATUS[lifecycle];
  const reason = connectionReason(account);
  if (!reason) return status;
  return {
    ...status,
    statusText: reason.from === 'attention'
      ? `${status.statusText}. ${reason.summary}`
      : `Key saved, but not working yet. ${reason.summary}`,
  };
}

export function agentConnections(
  accounts: readonly ConnectionAccount[],
  bindings: readonly AgentConnectionBinding[],
  membershipId: string,
): AgentConnections {
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const entries = bindings.flatMap((binding): AgentConnectionEntry[] => {
    const account = byId.get(binding.connectionAccountId);
    return account && isNativeAccount(account) && binding.enabled &&
        account.providerId === binding.providerId && account.lifecycle !== 'revoked' &&
        (account.ownerKind === 'team' || account.ownerMembershipId === membershipId)
      ? [{ account, binding }]
      : [];
  });
  const mcp = laneEntries(entries, 'mcp');
  const api = laneEntries(entries, 'api');
  return {
    mcp,
    api,
    mcpServers: [...mcp].map(([id, entry]) => mcpConnectionFromAccount(id, entry)),
    apiConnections: [...api].map(([id, entry]) => apiConnectionFromAccount(id, entry)),
  };
}

/** The connection id an existing connection has in the lane, given its connection or account id. */
export function resolveAgentConnectionId(
  connections: AgentConnections,
  lane: ConnectionLane,
  id: string,
): string | undefined {
  const entries = connections[lane];
  if (entries.has(id)) return id;
  for (const [connectionId, { account }] of entries) {
    if (account.id === id) return connectionId;
  }
  return undefined;
}

/**
 * The written connections with each existing one named by its connection id.
 * Any other id names a new connection and must be a new provider id.
 */
export function withAgentConnectionIds<T extends { id: string }>(
  connections: AgentConnections,
  lane: ConnectionLane,
  written: readonly T[],
): T[] {
  const providerIds = [...connections[lane].values()].map(({ account }) => account.providerId);
  const shared = new Set(providerIds.filter((id, index) => providerIds.indexOf(id) !== index));
  return written.map((connection) => {
    const id = resolveAgentConnectionId(connections, lane, connection.id);
    if (id !== undefined) return { ...connection, id };
    if (shared.has(connection.id)) {
      throw new AgentWriteRuleError(
        `More than one connection uses ${connection.id}, so Chickpea could not tell which one to change. Name it by its own connection id.`,
      );
    }
    // A new connection's id becomes its account's provider id; account ids start with connection_.
    if (!CONNECTION_ID_PATTERN.test(connection.id) || connection.id.startsWith('connection_')) {
      throw new AgentWriteRuleError(
        `Connection ${connection.id} is not on this Agent. A new connection needs a short id of lowercase letters, digits, "-" or "_".`,
      );
    }
    return connection;
  });
}

export type NativeConnectionPolicy = ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy;

export type AgentConnectionWrite =
  | { kind: 'create'; providerId: string; label: string; policy: NativeConnectionPolicy }
  | {
      kind: 'update';
      entry: AgentConnectionEntry;
      label: string;
      policy: NativeConnectionPolicy;
      identity?: McpConnectionIdentity;
      /** Where the key goes changed (or, on the policy fence, how it is sent): the saved key is dropped. */
      resetCredential: boolean;
      /** How the key is sent changed and the key stays: a saved key is checked again under the new policy. */
      keyShapeChanged: boolean;
    }
  | { kind: 'revoke'; entry: AgentConnectionEntry };

/**
 * The account writes that turn an Agent's current connections into the
 * desired ones, which mcpConnectionsAfterWrite and apiConnectionsAfterWrite
 * computed over the current connections. A lane the write leaves out stays.
 */
export function agentConnectionWrites(
  current: AgentConnections,
  desired: { mcpServers?: readonly McpConnectionConfig[]; apiConnections?: readonly ApiConnectionConfig[] },
  fence: CredentialFence,
): AgentConnectionWrite[] {
  const mcpKeyStays = fence === 'destination' ? sameMcpCredentialDestination : sameMcpCredentialPolicy;
  const apiKeyStays = fence === 'destination' ? sameApiCredentialDestination : sameApiCredentialPolicy;
  const mcpKeyMoves = (left: McpConnectionConfig, right: McpConnectionConfig) =>
    fence === 'destination' && movesOneKeyBetweenFamilies(left, right, sameMcpCredentialDestination);
  const apiKeyMoves = (left: ApiConnectionConfig, right: ApiConnectionConfig) =>
    fence === 'destination' && movesOneKeyBetweenFamilies(left, right, sameApiCredentialDestination);
  return [
    ...laneWrites(current, 'mcp', current.mcpServers, desired.mcpServers, mcpAccountPolicy, mcpKeyStays, sameMcpCredentialPolicy, mcpKeyMoves),
    ...laneWrites(current, 'api', current.apiConnections, desired.apiConnections, apiAccountPolicy, apiKeyStays, sameApiKeySending, apiKeyMoves),
  ];
}

/** A saved, unused key survives a wrong guess of how it is sent (U4c). */
function holdsPendingKey({ account }: AgentConnectionEntry): boolean {
  return account.lifecycle === 'pending' && account.policy.pendingKey !== undefined;
}

/** Whether an API key is sent the same way: methods change what it may do, not how it is sent. */
function sameApiKeySending(left: ApiConnectionConfig, right: ApiConnectionConfig): boolean {
  return sameApiCredentialPolicy(left, { ...right, allowedMethods: left.allowedMethods });
}

function laneWrites<T extends McpConnectionConfig | ApiConnectionConfig>(
  current: AgentConnections,
  lane: ConnectionLane,
  stored: readonly T[],
  next: readonly T[] | undefined,
  accountPolicy: (connection: T, stored?: AgentConnectionEntry, resetCredential?: boolean) => NativeConnectionPolicy,
  keyStays: (left: T, right: T) => boolean,
  sameKeySending: (left: T, right: T) => boolean,
  keyMoves: (left: T, right: T) => boolean,
): AgentConnectionWrite[] {
  if (!next) return [];
  const storedById = new Map(stored.map((connection) => [connection.id, connection]));
  const writes: AgentConnectionWrite[] = next.flatMap((connection): AgentConnectionWrite[] => {
    const entry = current[lane].get(connection.id);
    const previous = storedById.get(connection.id);
    if (!entry || !previous) {
      return [{
        kind: 'create',
        providerId: connection.id,
        label: connection.displayName,
        policy: accountPolicy(connection),
      }];
    }
    const stays = keyStays(previous, connection);
    const movesKey = !stays && holdsPendingKey(entry) && keyMoves(previous, connection);
    const resetCredential = !stays && !movesKey;
    const policy = accountPolicy(connection, entry, resetCredential);
    if (!resetCredential && entry.account.label === connection.displayName &&
        canonicalJson(entry.account.policy) === canonicalJson(policy)) return [];
    return [{
      kind: 'update',
      entry,
      label: connection.displayName,
      policy,
      ...(connection.identity ? { identity: connection.identity } : {}),
      resetCredential,
      keyShapeChanged: movesKey || (!resetCredential && !sameKeySending(previous, connection)),
    }];
  });
  const kept = new Set(next.map(({ id }) => id));
  for (const [id, entry] of current[lane]) {
    if (!kept.has(id)) writes.push({ kind: 'revoke', entry });
  }
  return writes;
}

/** The fence a setup link holds on one connection: its account's secret slot and where its key goes. */
export function connectionSetupBinding(entry: AgentConnectionEntry): string {
  const { account } = entry;
  return connectionAccountCredentialBinding(account.secretRefId, laneConnection(entry));
}

/** Whether a binding a setup link stored, new or from before destination bindings, still fences this connection. */
export function connectionSetupBindingHolds(entry: AgentConnectionEntry, stored: string | undefined): boolean {
  return connectionAccountCredentialBindingHolds(stored, entry.account.secretRefId, laneConnection(entry));
}

function laneConnection(entry: AgentConnectionEntry) {
  const { account } = entry;
  return account.policy.kind === 'mcp'
    ? { lane: 'mcp' as const, policy: mcpConnectionFromAccount(account.id, entry) }
    : { lane: 'api' as const, policy: apiConnectionFromAccount(account.id, entry) };
}

/** The setup's connection on its Agent as the requesting member manages it, if it is still there. */
export function findSetupConnection(
  setup: ManagementSetupRecord,
  accounts: readonly ConnectionAccount[],
  bindings: readonly AgentConnectionBinding[],
): AgentConnectionEntry | undefined {
  const lane = setup.target.kind === 'mcp_connection' ? 'mcp' : 'api';
  return [...agentConnections(accounts, bindings, setup.actorMembershipId)[lane].values()]
    .find(({ account }) => account.id === setup.target.connectionId);
}

/**
 * The setup's connection while its label and credential binding are as the
 * setup froze them, on an Agent that is not archived. The setup page and the
 * Slack key form finish a connection's setup only then. Other Agent edits
 * leave the link working: a stored key survives them too.
 */
export function setupConnectionTarget(
  setup: ManagementSetupRecord,
  agent: Pick<CustomAgentConfig, 'lifecycle'>,
  accounts: readonly ConnectionAccount[],
  bindings: readonly AgentConnectionBinding[],
): AgentConnectionEntry | undefined {
  if (agent.lifecycle === 'archived') return undefined;
  const entry = findSetupConnection(setup, accounts, bindings);
  return entry && entry.account.label === setup.target.targetLabel &&
      connectionSetupBindingHolds(entry, setup.target.credentialBinding)
    ? entry
    : undefined;
}

/** The one setup form field an MCP connection's credential goes in: for a server whose URL is its secret, that URL. */
export function mcpCredentialField(policy: ConnectionAccountMcpPolicy): string {
  if (keySendingOf(policy).kind === 'server_url') return 'server_url';
  return policy.credentialHeaderName ? `header:${policy.credentialHeaderName}` : 'bearerToken';
}

export function isNativeAccount(account: ConnectionAccount): account is NativeConnectionAccount {
  return account.policy.kind === 'mcp' || account.policy.kind === 'api';
}

function laneEntries(
  entries: readonly AgentConnectionEntry[],
  lane: ConnectionLane,
): Map<string, AgentConnectionEntry> {
  const inLane = entries.filter(({ account }) => account.policy.kind === lane);
  const providerCounts = new Map<string, number>();
  for (const { account } of inLane) {
    providerCounts.set(account.providerId, (providerCounts.get(account.providerId) ?? 0) + 1);
  }
  return new Map(inLane.map((entry) => [
    providerCounts.get(entry.account.providerId) === 1 ? entry.account.providerId : entry.account.id,
    entry,
  ]));
}

function mcpConnectionFromAccount(id: string, { account, binding }: AgentConnectionEntry): McpConnectionConfig {
  const { policy, lifecycle } = account;
  if (policy.kind !== 'mcp' || lifecycle === 'revoked') throw new Error('Not a connected MCP server.');
  return {
    id,
    displayName: account.label,
    url: policy.url,
    transport: policy.transport,
    authMode: policy.authMode,
    headerNames: [...policy.headerNames],
    ...pickDefined(policy, MCP_HEADER_POLICY_FIELDS),
    ...(policy.keySending ? { keySending: copyKeySending(policy.keySending) } : {}),
    enabled: binding.enabled,
    ...accountStatus(account, lifecycle),
    discoveredTools: [...policy.discoveredTools],
    ...(policy.toolsListed ? { toolsListed: { ...policy.toolsListed } } : {}),
    ...(policy.toolAccessMode ? { toolAccessMode: policy.toolAccessMode } : {}),
    ...(policy.toolPolicies ? { toolPolicies: keptToolPolicies(policy, policy.allowedTools) } : {}),
    allowedTools: [...policy.allowedTools],
    ...(policy.oauthScope ? { oauthScope: policy.oauthScope } : {}),
    ...(policy.oauthAttemptId ? { oauthAttemptId: policy.oauthAttemptId } : {}),
    ...(account.identity ? { identity: account.identity } : {}),
    ...(policy.presetId ? { presetId: policy.presetId } : {}),
    ...(policy.guide ? { guide: policy.guide } : {}),
  };
}

function apiConnectionFromAccount(id: string, { account, binding }: AgentConnectionEntry): ApiConnectionConfig {
  const { policy, lifecycle } = account;
  if (policy.kind !== 'api' || lifecycle === 'revoked') throw new Error('Not a connected API connection.');
  return {
    id,
    displayName: account.label,
    allowedHosts: [...policy.allowedHosts],
    pathPrefixes: [...policy.pathPrefixes],
    headerName: policy.headerName,
    ...(policy.headerValuePrefix ? { headerValuePrefix: policy.headerValuePrefix } : {}),
    ...(policy.keySending ? { keySending: copyKeySending(policy.keySending) } : {}),
    ...(policy.hostPaths ? { hostPaths: copyHostPaths(policy.hostPaths) } : {}),
    allowedMethods: [...policy.allowedMethods],
    enabled: binding.enabled,
    authMode: policy.authMode,
    ...(policy.oauthProvider ? { oauthProvider: policy.oauthProvider } : {}),
    ...(policy.oauthScopes ? { oauthScopes: [...policy.oauthScopes] } : {}),
    ...(policy.oauthAppType ? { oauthAppType: policy.oauthAppType } : {}),
    ...(policy.oauthServer ? { oauthServer: copyOAuthServer(policy.oauthServer) } : {}),
    ...(policy.oauthGrant ? { oauthGrant: policy.oauthGrant } : {}),
    ...accountStatus(account, lifecycle),
    ...(account.identity ? { identity: account.identity } : {}),
    ...(policy.presetId ? { presetId: policy.presetId } : {}),
    ...(policy.guide ? { guide: policy.guide } : {}),
  };
}

/**
 * The MCP account policy an Agent write stores. A saved key that doesn't work
 * yet, and why the connection was turned off, stay while the write keeps it.
 */
function mcpAccountPolicy(
  connection: McpConnectionConfig,
  stored?: AgentConnectionEntry,
  resetCredential = false,
): ConnectionAccountMcpPolicy {
  const pendingKey = resetCredential ? undefined : stored?.account.policy.pendingKey;
  const attention = resetCredential ? undefined : stored?.account.policy.attention;
  return {
    kind: 'mcp',
    url: canonicalMcpServerUrl(connection.url),
    transport: connection.transport,
    authMode: connection.authMode,
    headerNames: [...connection.headerNames],
    ...pickDefined(connection, MCP_HEADER_POLICY_FIELDS),
    ...(connection.keySending ? { keySending: copyKeySending(connection.keySending) } : {}),
    discoveredTools: [...connection.discoveredTools],
    ...(connection.toolsListed ? { toolsListed: { ...connection.toolsListed } } : {}),
    ...(connection.toolAccessMode ? { toolAccessMode: connection.toolAccessMode } : {}),
    ...(connection.toolPolicies ? { toolPolicies: connection.toolPolicies } : {}),
    allowedTools: [...connection.allowedTools],
    ...(connection.oauthScope ? { oauthScope: connection.oauthScope } : {}),
    ...(connection.oauthAttemptId ? { oauthAttemptId: connection.oauthAttemptId } : {}),
    ...(connection.presetId ? { presetId: connection.presetId } : {}),
    ...(connection.guide ? { guide: connection.guide } : {}),
    ...(pendingKey ? { pendingKey: { ...pendingKey } } : {}),
    ...(attention ? { attention: { ...attention } } : {}),
  };
}

/**
 * The API account policy an Agent write stores. Four fields are the
 * server's, so a write never carries them: the OAuth attempt, a saved key's
 * pending reason and `attention`, kept while the key is, and the check request,
 * kept until a key is saved against another path. A check ignores a stored
 * request that no longer fits the connection. A custom sign-in whose
 * destination changed gets a new attempt, so a token stored afterwards is never used.
 */
function apiAccountPolicy(
  connection: ApiConnectionConfig,
  stored?: AgentConnectionEntry,
  resetCredential = false,
): ConnectionAccountApiPolicy {
  // The write rules saw the write as sent; this is the connection as it will be stored, before any account write.
  const signInProblem = isCustomSignIn(connection) ? customSignInProblem(connection, true) : undefined;
  if (signInProblem) throw new AgentWriteRuleError(signInProblem);
  const storedPolicy = stored?.account.policy.kind === 'api' ? stored.account.policy : undefined;
  const attempt = !resetCredential ? storedPolicy?.oauthAttemptId
    : isCustomSignIn(connection) ? randomUUID()
    : undefined;
  const pendingKey = resetCredential ? undefined : storedPolicy?.pendingKey;
  const attention = resetCredential ? undefined : storedPolicy?.attention;
  const checkRequest = storedPolicy?.checkRequest;
  return {
    kind: 'api',
    allowedHosts: [...connection.allowedHosts],
    pathPrefixes: [...connection.pathPrefixes],
    headerName: connection.headerName,
    ...(connection.headerValuePrefix ? { headerValuePrefix: connection.headerValuePrefix } : {}),
    ...(connection.keySending ? { keySending: copyKeySending(connection.keySending) } : {}),
    ...(connection.hostPaths ? { hostPaths: copyHostPaths(connection.hostPaths) } : {}),
    allowedMethods: [...connection.allowedMethods],
    authMode: connection.authMode ?? 'credential',
    ...(connection.oauthProvider ? { oauthProvider: connection.oauthProvider } : {}),
    ...(connection.oauthScopes ? { oauthScopes: [...connection.oauthScopes] } : {}),
    ...(connection.oauthAppType ? { oauthAppType: connection.oauthAppType } : {}),
    ...(connection.oauthServer ? { oauthServer: copyOAuthServer(connection.oauthServer) } : {}),
    ...(connection.oauthGrant ? { oauthGrant: connection.oauthGrant } : {}),
    ...(attempt ? { oauthAttemptId: attempt } : {}),
    ...(connection.presetId ? { presetId: connection.presetId } : {}),
    ...(connection.guide ? { guide: connection.guide } : {}),
    ...(checkRequest ? { checkRequest: { ...checkRequest } } : {}),
    ...(pendingKey ? { pendingKey: { ...pendingKey } } : {}),
    ...(attention ? { attention: { ...attention } } : {}),
  };
}

function headerPolicyStillApplies(
  previous: McpConnectionConfig,
  next: ManagementMcpConnection,
): boolean {
  const header = previous.credentialHeaderName?.toLowerCase();
  return previous.authMode === next.authMode &&
    (header === undefined || next.headerNames.some((name) => name.toLowerCase() === header));
}

/** Copies the named fields that hold a value; an absent optional field stays absent. */
function pickDefined<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.flatMap((key) =>
    value[key] === undefined ? [] : [[key, value[key]]])) as Pick<T, K>;
}
