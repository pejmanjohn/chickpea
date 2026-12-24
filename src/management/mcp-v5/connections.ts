import { createHash, randomUUID } from 'node:crypto';

import type { z } from 'zod';

import { headerValuePrefixProblem } from '../../config/agent-write-rules.ts';
import { isMcpToolReviewRequired } from '../../config/mcp-access.ts';
import { keptToolPolicies } from '../../config/mcp-tool-policy.ts';
import { CONNECTION_CATALOG_PRESETS, resolveConnectorCatalogPreset } from '../../config/presets.ts';
import { ADMIN_PATH, adminOrigin } from '../admin-links.ts';
import {
  ManagementError,
  type ManagementActorContext,
  type ManagementOperation,
  type ManagementWorkspaceSnapshot,
  type PrepareConnectorSetupResult,
} from '../types.ts';
import {
  agentSummary,
  applyChange,
  callOperationId,
  changeResult,
  CONFIRMATION_LIFETIME_MS,
  requireVersion,
  type ChangeResult,
} from './changes.ts';
import { fail, versionToken } from './conventions.ts';
import { updateManagedTools } from './managed-add-tools.ts';
import { agentConnectionsOf, agentVersion, catalogConnection, connectionRows, forManagedAgent, isSetupStatus, requireAgent, type FiveZeroDeps } from './reads.ts';
import type * as schemas from './schemas.ts';
import type { ManagementKeyPart } from '../agent-connections.ts';
import type { ConnectionInspection } from '../../connections/inspect.ts';
import { BASIC_PREFIX, copyHostPaths, hostPathsLegacyFields, keySendingOf } from '../../connections/key-sending.ts';
import { TOOL_STATE_NEXT_STEP } from '../../connections/tool-states.ts';
import { possessive, reviewedAddRefusal } from '../reviewed-tools.ts';
import { editableAgent } from './writes.ts';

/**
 * Connections and repositories. A catalog service gets the connector setup
 * link Admin hands out, from the same service methods; a custom API or MCP
 * connection gets a request_setup link. No tool takes a key.
 */

type In<T extends z.ZodType> = z.output<T>;
type SnapshotAgent = ManagementWorkspaceSnapshot['agents'][number];
type SetupTarget = Extract<ManagementOperation, { kind: 'request_setup' }>['target'];
type Setup = NonNullable<ChangeResult['setup']>;
type ConnectionRow = ReturnType<typeof connectionRows>[number];

/**
 * For the model: hand the link over. Only a link with a setupToken can be
 * followed. It says to send the link in a message first: a client that shows
 * tool results collapsed, or not at all, would otherwise wait on a link the
 * person never saw. A card host never reads this: the card holds the link,
 * and card-host.ts gives its model the card's words instead.
 */
function setupNextStep(setups: readonly Setup[]): string {
  return [
    `Send the person ${setups.length === 1 ? 'this link' : 'each link'} in a message now: a link only in this result never reaches them. They finish there.`,
    'Never ask for the key or password itself.',
    ...(setups.some(({ setupToken }) => setupToken) ? ['get_setup_status with a setupToken says when it is done.'] : []),
  ].join(' ');
}

async function readAgent(deps: FiveZeroDeps, context: ManagementActorContext, agentId: string, version?: string) {
  const snapshot = await deps.service.inspectWorkspace(context);
  const agent = requireAgent(snapshot, agentId);
  if (version !== undefined) requireVersion(agentVersion(snapshot, agent), version, agent.name, 'get_agent');
  return { snapshot, agent };
}

function needsSetup(
  agent: ChangeResult['agent'],
  setup: Setup,
  summary: string,
): ChangeResult {
  return { status: 'needs_setup', summary, nextStep: setupNextStep([setup]), ...(agent ? { agent } : {}), setup };
}

/**
 * Chickpea's page for a new connection asks whose account it is, so its
 * owner is named only where it is fixed: a reconnect keeps its account's,
 * and Admin's page opens on the one the call asked for.
 */
function linkFrom(result: PrepareConnectorSetupResult, ownerAsked = true): Setup {
  const fixed = result.reconnect !== undefined || ownerAsked && result.setupOperationId === undefined;
  return {
    url: result.handoffUrl,
    ...(result.setupOperationId ? { setupToken: result.setupOperationId } : {}),
    what: result.connector.name,
    ...(fixed ? { owner: result.ownerKind } : {}),
  };
}

/**
 * One setup request under `key`: the link it makes, or, when a request under
 * that key already made one, that link's setupToken alone. Only a digest of
 * a link's secret is kept, so a stored request cannot show its URL again.
 */
async function requestSetup(
  deps: FiveZeroDeps,
  context: ManagementActorContext,
  target: SetupTarget,
  key: string,
): Promise<{ setupToken: string; url?: string }> {
  const result = await deps.service.applyWorkspaceChanges({
    context,
    idempotencyKey: key,
    operations: [{ itemId: 'setup', kind: 'request_setup', target }],
    operationId: callOperationId(context, 'request_setup', { target, key }),
    // A setup applies at once today. Were it ever to wait for confirmation, it expires as every 5.0 one does.
    confirmationLifetimeMs: CONFIRMATION_LIFETIME_MS,
  });
  const outcome = 'outcomes' in result ? result.outcomes[0] : undefined;
  if (outcome?.disposition === 'setup_required' && outcome.setupOperationId) {
    return { setupToken: outcome.setupOperationId, ...(outcome.setupUrl ? { url: outcome.setupUrl } : {}) };
  }
  await changeResult(deps, context, result);
  return fail('temporarily_unavailable', 'Chickpea could not make the setup link.', { nextStep: 'Try the same call again in a moment.' });
}

/** A fresh setup link for one connection or repository, whatever made one before. */
async function issueSetup(
  deps: FiveZeroDeps,
  context: ManagementActorContext,
  target: SetupTarget,
  what: string,
): Promise<Setup> {
  const { setupToken, url } = await requestSetup(deps, context, target, `setup:${randomUUID()}`);
  if (url) return { url, setupToken, what };
  return fail('temporarily_unavailable', 'Chickpea could not make the setup link.', { nextStep: 'Try the same call again in a moment.' });
}

/** How many of one call's links a retry looks through before it gives up. */
const MAX_CALL_LINKS = 8;

/**
 * The setup link of one connect_service call, `callId` being the
 * call's operation ID. Its link is requested under a key the call derives, so
 * a retry of the call finds the link it made. That URL can't be shown again,
 * so while nobody has opened it, the retry cancels it and hands out a new
 * one, under a key derived from the old one for the next retry to find: the
 * call keeps one live link. A link the person already opened stays theirs,
 * and the retry's new link goes beside it, except one opened in the moment
 * between the read and the cancel. Whichever they finish, both read
 * done (readSetupStatus). The link comes back with whether it cancelled one,
 * for the result to say.
 */
async function callSetup(
  deps: FiveZeroDeps,
  context: ManagementActorContext,
  target: SetupTarget,
  what: string,
  callId: string,
): Promise<{ setup: Setup; cancelled: boolean }> {
  let key = `setup:${callId}`;
  let cancelled = false;
  for (let looked = 0; looked < MAX_CALL_LINKS; looked += 1) {
    const { setupToken, url } = await requestSetup(deps, context, target, key);
    if (url) return { setup: { url, setupToken, what }, cancelled };
    const earlier = await deps.service.getOperation(context, setupToken);
    if (isSetupStatus(earlier) && earlier.status === 'pending') {
      cancelled = await deps.service.revokeSetupLink(context, setupToken).then(() => true, (error: unknown) => {
        // It began a sign-in, finished or ran out since it was read. A link opened in that same moment is
        // cancelled all the same, since the store revokes an opened link too.
        if (error instanceof ManagementError && (error.code === 'setup_unavailable' || error.code === 'setup_expired')) return cancelled;
        throw error;
      });
    }
    key = `setup:${callId}:after:${setupToken}`;
  }
  return fail('temporarily_unavailable', 'This call was sent again more often than Chickpea follows its setup links.', {
    nextStep: 'Call reconnect_service with the connection\'s connectionId from get_agent for a new link.',
  });
}

export async function connectService(
  deps: FiveZeroDeps,
  input: In<typeof schemas.connectServiceInput>,
): Promise<ChangeResult> {
  if (input.custom) return connectCustom(deps, input, input.custom);
  const context = await deps.context();
  const { snapshot, agent } = await readAgent(deps, context, input.agentId);
  const connector = resolveConnectorCatalogPreset(input.service!);
  if (!connector) {
    fail('invalid_input', `Chickpea does not list a service called ${input.service}.`, {
      nextStep: 'Call list_services and send a service from it, or connect it with custom.',
    });
  }
  if (input.owner === 'team' && snapshot.caller.role === 'member') teamConnectionRefused(`connect ${connector.name}`);
  // Without an owner, Chickpea's page asks: refuse only when each account the person may pick there is taken.
  const lanes: Array<'team' | 'member'> = input.owner ? [input.owner === 'team' ? 'team' : 'member']
    : snapshot.caller.role === 'member' ? ['member'] : ['team', 'member'];
  const view = 'managedToolkit' in connector && agent.connections?.length
    ? await agentConnectionsOf(deps, context, agent.id) ?? agent : agent;
  const held = lanes.map((lane) => catalogConnection(view, connector, lane));
  const ownerKind = lanes.find((_, index) => !held[index]);
  if (!ownerKind) alreadyConnected(agent, held[0]!);
  const setup = await forManagedAgent(deps.service.prepareConnectorSetup(context, {
    agentId: agent.id,
    connector: connector.id,
    ownerKind,
  }));
  // The service signs an existing connection in again; that is reconnect_service's to do.
  if (setup.reconnect) {
    if (setup.setupOperationId) await deps.service.revokeSetupLink(context, setup.setupOperationId);
    alreadyConnected(agent, { connectionId: setup.reconnect.connectionId, name: setup.reconnect.label });
  }
  const { agent: summary } = await agentSummary(deps, context, agent.id);
  return needsSetup(summary, linkFrom(setup, input.owner !== undefined), `Open the link to connect ${connector.name} to ${agent.name}.`);
}

function alreadyConnected(agent: SnapshotAgent, connection: { connectionId: string; name: string }): never {
  return fail('invalid_input', `${agent.name} already has ${connection.name}, so no link was made.`, {
    nextStep: 'To sign it in again or replace its key, call reconnect_service with its connectionId.',
    fix: {
      label: `Reconnect ${connection.name}`,
      tool: 'reconnect_service',
      arguments: { agentId: agent.id, connectionId: connection.connectionId },
    },
  });
}

type Custom = In<typeof schemas.zCustomConnection>;
type CustomChanges = In<typeof schemas.updateConnectionInput>['changes'];

/**
 * A new custom connection's ID: its name's slug, with the next free suffix
 * when another connection holds it, as two names with no Latin letters would.
 * An account's ID starts with connection_, so a new connection's never does.
 */
function freeConnectionId(name: string, taken: ReadonlySet<string>): string {
  const slug = (name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'connection')
    .replace(/^connection_/, 'connection-');
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? '' : `-${n}`;
    const id = `${slug.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken.has(id)) return id;
  }
}

function sameName(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/** keyFormat basic, as the header and prefix it stands for: HTTP Basic auth goes in Authorization after "Basic ". */
function withKeyFormat<Fields extends { keyFormat?: 'basic' | 'server_url' | undefined; headerName?: string | undefined; headerValuePrefix?: string | undefined }>(
  fields: Fields,
): Omit<Fields, 'keyFormat'> {
  const { keyFormat, ...rest } = fields;
  return keyFormat === 'basic' ? { ...rest, headerName: 'Authorization', headerValuePrefix: BASIC_PREFIX } : rest;
}

type ApiEntry = SnapshotAgent['apiConnections'][number];
type SignInFields = Pick<Custom, 'oauthGrant' | 'oauthIssuer' | 'oauthAuthorizationUrl' | 'oauthTokenUrl' | 'oauthAudience' | 'oauthResource'>;

/** oauthGrant, as the stored fields say it: the token goes in Authorization after "Bearer ". */
function signInEntry(given: SignInFields, scope: string | null | undefined): Partial<ApiEntry> {
  return {
    headerName: 'Authorization',
    headerValuePrefix: 'Bearer ',
    authMode: 'oauth',
    oauthProvider: 'custom',
    ...(given.oauthGrant ? { oauthGrant: given.oauthGrant } : {}),
    ...(signInServerNamed(given) ? { oauthServer: signInServer(given) } : {}),
    ...(scope !== undefined ? { oauthScopes: scope?.split(' ').filter(Boolean) ?? [] } : {}),
  };
}

function signInServerNamed(given: SignInFields): boolean {
  return [given.oauthIssuer, given.oauthAuthorizationUrl, given.oauthTokenUrl, given.oauthAudience, given.oauthResource]
    .some((value) => value !== undefined);
}

function signInServer(given: SignInFields): NonNullable<ApiEntry['oauthServer']> {
  return {
    ...(given.oauthIssuer !== undefined ? { issuer: given.oauthIssuer } : {}),
    ...(given.oauthAuthorizationUrl !== undefined ? { authorizationEndpoint: given.oauthAuthorizationUrl } : {}),
    ...(given.oauthTokenUrl !== undefined ? { tokenEndpoint: given.oauthTokenUrl } : {}),
    ...(given.oauthAudience !== undefined ? { audience: given.oauthAudience } : {}),
    ...(given.oauthResource !== undefined ? { resource: given.oauthResource } : {}),
  };
}

/** A custom API that gets its token from its own OAuth server (U8). */
function signsInWithOwnServer(entry: Pick<ApiEntry, 'authMode' | 'oauthProvider'>): boolean {
  return entry.authMode === 'oauth' && entry.oauthProvider === 'custom';
}

/**
 * update_connection's sign-in changes on a custom API. oauthGrant turns a
 * key into a sign-in; a server field sends the whole server, so the ones left
 * out are removed; oauthScope changes only the scopes. Any of them moves
 * where the token goes, so the saved app and token are deleted and the result
 * links to enter the app again.
 */
function apiChanged(entry: ApiEntry, changes: CustomChanges): ApiEntry {
  const {
    oauthGrant, oauthIssuer, oauthAuthorizationUrl, oauthTokenUrl, oauthAudience, oauthResource, oauthScope, keyQueryParam, keyParts,
    hostPaths: _hostPaths, ...rest
  } = changes;
  const server = { oauthGrant, oauthIssuer, oauthAuthorizationUrl, oauthTokenUrl, oauthAudience, oauthResource };
  const signsIn = signsInWithOwnServer(entry) || oauthGrant !== undefined;
  if (!signsIn && (signInServerNamed(server) || oauthScope !== undefined)) {
    fail('invalid_input', `${entry.displayName} takes a key, so it has no OAuth server or scope to change.`, {
      nextStep: 'Send oauthGrant with them to have it get a token from its OAuth server instead.',
    });
  }
  const keyed = [
    ...['headerName', 'headerValuePrefix', 'keyFormat'].filter((field) => rest[field as keyof typeof rest] !== undefined),
    ...(keyQueryParam !== undefined ? ['keyQueryParam'] : []),
    ...(keyParts !== undefined ? ['keyParts'] : []),
  ];
  if (signsIn && keyed.length > 0) {
    fail('invalid_input', `${entry.displayName} gets a token from its OAuth server and sends it in Authorization after "Bearer ", so it has no ${keyed.join(' or ')} to change.`);
  }
  if (signsIn && changes.hostPaths !== undefined) {
    fail('invalid_input', `${entry.displayName} gets a token from its OAuth server and sends it to every host and path it lists, so it takes no hostPaths.`, {
      nextStep: 'Change its hosts and pathPrefixes instead.',
    });
  }
  if (!signsInWithOwnServer(entry) && oauthGrant !== undefined && oauthIssuer === undefined && oauthTokenUrl === undefined) {
    fail('invalid_input', 'oauthGrant needs oauthIssuer or oauthTokenUrl: where the app gets its token.', {
      nextStep: 'Send the token URL from the service\'s docs as oauthTokenUrl, or its issuer as oauthIssuer, beside oauthGrant.',
    });
  }
  if (signInServerNamed(server) && oauthIssuer === undefined && oauthTokenUrl === undefined) {
    fail('invalid_input', 'Send the whole OAuth server: oauthIssuer or oauthTokenUrl, with oauthAuthorizationUrl, oauthAudience and oauthResource when it needs them.', {
      nextStep: 'The fields left out are removed, so name the issuer or token URL again beside the change.',
    });
  }
  const grant = oauthGrant ?? entry.oauthGrant ?? 'authorization_code';
  if (signsIn && grant === 'authorization_code' && oauthIssuer === undefined && oauthTokenUrl !== undefined &&
      oauthAuthorizationUrl === undefined) {
    fail('invalid_input', `${entry.displayName} signs a person in, so its server needs oauthAuthorizationUrl beside oauthTokenUrl.`, {
      nextStep: 'Send the sign-in (authorize) URL from the service\'s docs as oauthAuthorizationUrl with the token URL, or its issuer as oauthIssuer.',
    });
  }
  const changed = changedEntry(entry, withKeyFormat(rest), API_CHANGES, 'API');
  if (!signsIn) return changed;
  // A sign-in sends its token in Authorization, so a key's query parameter or key parts go.
  const { keyQueryParam: _query, keyParts: _parts, ...unqueried } = changed;
  return { ...unqueried, ...signInEntry(server, oauthScope) };
}

/**
 * keyQueryParam on an update: the key goes in that query parameter,
 * which Authorization with no prefix stands for. A change to the key's header,
 * prefix or format, or for MCP its auth, takes a query key back to a header.
 */
function withKeyQueryParamChange<Entry extends { keyQueryParam?: string }>(
  entry: Entry,
  changes: CustomChanges,
  sendsElsewhere: readonly (keyof CustomChanges)[],
  asQueryKey: (entry: Entry) => Entry,
): Entry {
  if (changes.keyQueryParam !== undefined) return { ...asQueryKey(entry), keyQueryParam: changes.keyQueryParam };
  if (entry.keyQueryParam === undefined || !sendsElsewhere.some((field) => changes[field] !== undefined)) return entry;
  const { keyQueryParam: _moved, ...unqueried } = entry;
  return unqueried as Entry;
}

/**
 * keyFormat server_url on an MCP update: the URL the person pastes
 * holds the secret. A change to its key's header, prefix, auth or query
 * parameter takes it back to a key of its own.
 */
function withServerUrlChange(
  entry: SnapshotAgent['mcpServers'][number],
  changes: CustomChanges,
): SnapshotAgent['mcpServers'][number] {
  if (changes.keyFormat === 'server_url') {
    const { credentialValuePrefix: _prefix, keyQueryParam: _query, ...unkeyed } = entry;
    return { ...unkeyed, authMode: 'bearer', headerNames: [], keyFormat: 'server_url' };
  }
  if (entry.keyFormat !== 'server_url' ||
      !(['mcpKeyHeader', 'mcpKeyPrefix', 'mcpAuth', 'keyQueryParam'] as const).some((field) => changes[field] !== undefined)) return entry;
  const { keyFormat: _moved, ...keyed } = entry;
  return keyed;
}

/**
 * A server whose URL is its secret can't become one that takes a key in
 * Authorization after "Bearer " in place: both are stored the same way beside
 * the same address, so the write would keep the URL as the key. Refused, with
 * the ways that do work, rather than saved as if it changed.
 */
function refuseBearerInPlaceOfServerUrl(
  stored: SnapshotAgent['mcpServers'][number],
  written: SnapshotAgent['mcpServers'][number] | undefined,
): void {
  if (stored.keyFormat !== 'server_url' || !written || written.keyFormat !== undefined) return;
  if (written.authMode !== 'bearer' || written.headerNames.length > 0 || written.keyQueryParam !== undefined) return;
  fail('invalid_input', `${stored.displayName}'s URL is its secret, and it can't switch to a key in Authorization after "Bearer " in place.`, {
    nextStep: 'To send a key that way, remove the connection and connect it again with auth key and the server\'s full address. A key in another header, a query key or a sign-in can change in place; send url with it when the server answers at a longer address than this connection\'s url, which holds no secret part.',
  });
}

/**
 * keyParts on an update: the values go where the parts say, in place
 * of a header key or a query key. A change to the key's header, prefix,
 * format or query parameter takes key parts back to one key.
 */
function withKeyPartsChange(
  entry: SnapshotAgent['apiConnections'][number],
  changes: CustomChanges,
): SnapshotAgent['apiConnections'][number] {
  const { keyParts: _parts, keyQueryParam: _query, headerValuePrefix: _prefix, ...unkeyed } = entry;
  if (changes.keyParts !== undefined) return { ...unkeyed, headerName: 'Authorization', keyParts: givenKeyParts(changes.keyParts) };
  if (entry.keyParts === undefined ||
      !(['headerName', 'headerValuePrefix', 'keyFormat', 'keyQueryParam'] as const).some((field) => changes[field] !== undefined)) return entry;
  const { keyParts: _moved, ...unparted } = entry;
  return { ...unparted, keyParts: [] };
}

/**
 * hostPaths on an update: each host with its own path prefixes, and
 * the hosts and prefixes they stand for. hosts or pathPrefixes alone leave
 * hostPaths out of the write, so the stored connection's carry rule decides
 * (connections/key-sending.ts): a change sends the key to every host with
 * every prefix again, and a restatement of the same hosts and prefixes keeps
 * each host's own paths.
 */
function withHostPathsChange(entry: ApiEntry, changes: CustomChanges): ApiEntry {
  if (changes.hostPaths !== undefined) {
    return { ...entry, ...hostPathsLegacyFields(changes.hostPaths), hostPaths: copyHostPaths(changes.hostPaths) };
  }
  if (entry.hostPaths === undefined) return entry;
  if (changes.hosts !== undefined || changes.pathPrefixes !== undefined) {
    const { hostPaths: _cleared, ...unscoped } = entry;
    return unscoped;
  }
  if (changes.oauthGrant !== undefined) {
    fail('invalid_input', `${entry.displayName} sends its key to each host's own paths, and a token from its OAuth server would go to every host and path it lists.`, {
      nextStep: 'Send hosts and pathPrefixes beside oauthGrant, for the hosts and paths the token goes to.',
    });
  }
  return entry;
}

/** Key parts as the door took them, with the fields each leaves out absent. */
function givenKeyParts(parts: NonNullable<CustomChanges['keyParts']>): ManagementKeyPart[] {
  return parts.map(({ label, header, prefix, queryParam }) => ({
    label,
    ...(header !== undefined ? { header } : {}),
    ...(prefix !== undefined ? { prefix } : {}),
    ...(queryParam !== undefined ? { queryParam } : {}),
  }));
}

function apiEntry(id: string, given: Custom): SnapshotAgent['apiConnections'][number] {
  // Each host with its own prefixes stands for every host and the union of their prefixes (management/agent-connections.ts).
  if (given.hostPaths !== undefined) {
    const { hostPaths, ...unscoped } = given;
    const { allowedHosts, pathPrefixes } = hostPathsLegacyFields(hostPaths);
    return { ...apiEntry(id, { ...unscoped, hosts: allowedHosts, pathPrefixes }), hostPaths: copyHostPaths(hostPaths) };
  }
  if (given.oauthGrant !== undefined) {
    const { oauthGrant, oauthIssuer, oauthAuthorizationUrl, oauthTokenUrl, oauthAudience, oauthResource, oauthScope, ...keyless } = given;
    return {
      ...apiEntry(id, keyless),
      ...signInEntry({ oauthGrant, oauthIssuer, oauthAuthorizationUrl, oauthTokenUrl, oauthAudience, oauthResource }, oauthScope ?? null),
    } as ApiEntry;
  }
  const custom = withKeyFormat(given);
  // Key parts set the header fields they stand for when the write stores them (management/agent-connections.ts).
  if (custom.keyParts !== undefined) {
    return {
      id,
      displayName: custom.name,
      allowedHosts: custom.hosts!,
      pathPrefixes: custom.pathPrefixes ?? [],
      headerName: 'Authorization',
      keyParts: givenKeyParts(custom.keyParts),
      allowedMethods: custom.methods ?? ['GET', 'HEAD'],
      enabled: true,
      authMode: 'credential',
      ...(custom.guide ? { guide: custom.guide } : {}),
    };
  }
  // A key in the query: Authorization with no prefix stands for it (management/agent-connections.ts).
  if (custom.keyQueryParam !== undefined) {
    return {
      id,
      displayName: custom.name,
      allowedHosts: custom.hosts!,
      pathPrefixes: custom.pathPrefixes ?? [],
      headerName: 'Authorization',
      keyQueryParam: custom.keyQueryParam,
      allowedMethods: custom.methods ?? ['GET', 'HEAD'],
      enabled: true,
      authMode: 'credential',
      ...(custom.guide ? { guide: custom.guide } : {}),
    };
  }
  return {
    id,
    displayName: custom.name,
    allowedHosts: custom.hosts!,
    pathPrefixes: custom.pathPrefixes ?? [],
    headerName: custom.headerName ?? 'Authorization',
    ...(custom.headerValuePrefix !== undefined || custom.headerName === undefined
      ? { headerValuePrefix: custom.headerValuePrefix ?? 'Bearer ' }
      : {}),
    allowedMethods: custom.methods ?? ['GET', 'HEAD'],
    enabled: true,
    authMode: 'credential',
    ...(custom.guide ? { guide: custom.guide } : {}),
  };
}

/** The header a custom MCP server's key goes in, when it is not Authorization. */
function mcpKeyHeader(custom: Custom): string | undefined {
  return (custom.auth ?? 'key') === 'key' && custom.headerName && custom.headerName.toLowerCase() !== 'authorization'
    ? custom.headerName
    : undefined;
}

/**
 * A custom MCP server's key goes as "Bearer <key>" in Authorization, or bare
 * in another header. Its connection stores no other prefix, so one is refused
 * rather than dropped.
 */
function refuseMcpPrefix(custom: Custom): void {
  const prefix = custom.headerValuePrefix?.trim();
  if (custom.kind !== 'mcp' || !prefix) return;
  const auth = custom.auth ?? 'key';
  const sent = auth !== 'key' ? undefined : mcpKeyHeader(custom) ? '' : 'bearer';
  if (prefix.toLowerCase() === sent) return;
  // A key takes any short prefix through mcpKeyHeader and mcpKeyPrefix.
  const key = auth === 'key';
  fail('invalid_input', `${key ? 'With headerName and headerValuePrefix, a' : 'A'} custom MCP connection sends its key as "Bearer <key>" in Authorization, or with no prefix in another header, so ${custom.name} cannot send "${prefix}" before it.`, {
    nextStep: key
      ? 'Send mcpKeyHeader and mcpKeyPrefix in place of headerName and headerValuePrefix: mcpKeyPrefix takes any short text before the key.'
      : 'Leave out headerValuePrefix: this server takes no key.',
  });
}

/**
 * How an MCP server's key is sent, from mcpKeyHeader and mcpKeyPrefix:
 * "Bearer " in Authorization is a bearer token; any other header or prefix
 * is that header with that prefix. A prefix left out is the header's usual
 * one, "Bearer " in Authorization and none elsewhere.
 */
function mcpKeyShape(header: string, prefix: string | undefined): Pick<SnapshotAgent['mcpServers'][number], 'authMode' | 'headerNames' | 'credentialValuePrefix'> {
  return header.toLowerCase() === 'authorization' && (prefix === undefined || prefix === 'Bearer ')
    ? { authMode: 'bearer', headerNames: [] }
    : { authMode: 'none', headerNames: [header], credentialValuePrefix: prefix ?? '' };
}

/** A key prefix stored as plain config: a short scheme such as "Token ", never a key. */
function refuseKeyPrefix(name: string, prefix: string | undefined): void {
  if (prefix === undefined || !headerValuePrefixProblem([{ id: name, headerValuePrefix: prefix }])) return;
  fail('invalid_input', `${name}'s mcpKeyPrefix must be the short text before the key, such as "Token ", never the key.`, {
    nextStep: 'Send only the scheme the service\'s docs put before the key. The person enters the key on the setup page.',
  });
}

function mcpEntry(id: string, custom: Custom): SnapshotAgent['mcpServers'][number] {
  const auth = custom.auth ?? 'key';
  const header = mcpKeyHeader(custom);
  const shape = auth === 'key' && (custom.mcpKeyHeader !== undefined || custom.mcpKeyPrefix !== undefined)
    ? mcpKeyShape(custom.mcpKeyHeader ?? 'Authorization', custom.mcpKeyPrefix)
    : undefined;
  return {
    id,
    displayName: custom.name,
    url: custom.url!,
    transport: custom.mcpTransport ?? 'streamable-http',
    // A key in Authorization is a bearer token; in another header, that header carries it. A key in the query is
    // a keyed server with no header (management/agent-connections.ts).
    authMode: shape?.authMode ?? (auth === 'sign_in' ? 'oauth' : auth === 'key' && !header ? 'bearer' : 'none'),
    headerNames: shape?.headerNames ?? (header ? [header] : []),
    ...(custom.keyQueryParam !== undefined ? { keyQueryParam: custom.keyQueryParam } : {}),
    // A URL that holds the secret is a keyed server with no header; the person pastes the URL on the setup page.
    ...(custom.keyFormat === 'server_url' ? { keyFormat: 'server_url' as const } : {}),
    ...(shape?.credentialValuePrefix !== undefined ? { credentialValuePrefix: shape.credentialValuePrefix } : {}),
    enabled: true,
    allowedTools: custom.allowedTools ?? [],
    ...(auth === 'sign_in' && custom.oauthScope ? { oauthScope: custom.oauthScope } : {}),
    ...(custom.guide ? { guide: custom.guide } : {}),
  };
}

/**
 * keyFormat server_url's url is the server's address without its secret, which
 * the person pastes only on the setup page; a url that looks like it holds one
 * is refused rather than stored in the clear.
 */
async function refuseSecretInServerUrl(name: string, url: string): Promise<void> {
  const { credentialLikeUrl } = await import('../../connections/credential-url.ts');
  if (!URL.canParse(url) || !credentialLikeUrl(url)) return;
  fail('invalid_input', `${name}'s url looks like it holds the secret part of its server URL, and with keyFormat server_url, url is only the server's address.`, {
    nextStep: 'Send url as the address before the secret part, such as https://mcp.example.com. The person pastes the whole URL on Chickpea\'s setup page; never ask for it yourself.',
  });
}

/** The setup target a custom connection's key or sign-in takes. */
function connectionTarget(
  agentId: string,
  kind: 'api' | 'mcp',
  connectionId: string,
  checkPath?: string,
  addScopes?: string[],
): SetupTarget {
  return kind === 'api'
    ? { kind: 'api_connection', agentId, connectionId, ...(checkPath ? { path: checkPath } : {}) }
    : { kind: 'mcp_connection', agentId, connectionId, ...(addScopes ? { addScopes } : {}) };
}

/**
 * Adds the connection to the Agent, then makes its setup link: the add is
 * stored under the call's key, and so is the link (callSetup).
 */
async function connectCustom(
  deps: FiveZeroDeps,
  input: In<typeof schemas.connectServiceInput>,
  custom: Custom,
): Promise<ChangeResult> {
  refuseMcpPrefix(custom);
  refuseKeyPrefix(custom.name, custom.mcpKeyPrefix);
  if (custom.keyFormat === 'server_url') await refuseSecretInServerUrl(custom.name, custom.url!);
  const context = await deps.context();
  let addedId: string | undefined;
  let inspected: ConnectionInspection | undefined;
  const added = await applyChange(deps, context, {
    tool: 'connect_service',
    args: input,
    operations: async () => {
      // Here, so a retry of a call that already added the server replays it unchecked. A server whose URL is its
      // secret answers only at that URL, so its address alone isn't checked.
      if (custom.kind === 'mcp' && custom.keyFormat !== 'server_url') {
        inspected = await refuseContradictedServer(deps, context, input, custom);
      }
      const { agent } = await readAgent(deps, context, input.agentId, input.version);
      const rows = connectionRows(agent);
      const existing = rows.find(({ name }) => sameName(name, custom.name));
      if (existing) alreadyConnected(agent, existing);
      const id = freeConnectionId(custom.name, new Set([
        ...rows.map(({ connectionId }) => connectionId),
        ...(agent.connections ?? []).map(({ providerId }) => providerId),
      ]));
      addedId = id;
      const patch = custom.kind === 'api'
        ? { apiConnections: [...agent.apiConnections, apiEntry(id, custom)] }
        : { mcpServers: [...agent.mcpServers, mcpEntry(id, custom)] };
      return [{ itemId: 'connect_service', kind: 'update_agent', agentId: agent.id, expectedRevision: agent.revision, patch }];
    },
  });
  const saved = await changeResult(deps, context, added, { agentId: input.agentId, summary: `Added ${custom.name}.` });
  // A replay runs no operations; the connection it added is the one with this name.
  const isAdded = (row: ConnectionRow) => addedId ? row.connectionId === addedId : sameName(row.name, custom.name);
  const oauthApp = await saveOAuthApp(deps, context, input.agentId, custom, inspected, saved, isAdded);
  const callId = callOperationId(context, 'connect_service', input);
  return withSetup(deps, context, saved, input.agentId, isAdded, input.checkPath, oauthApp, callId);
}

/**
 * A sign-in with an OAuth app the person registered with the
 * service. With oauthClientId, or for a server inspection found registers no
 * client itself, the connection records that it uses the person's app, so its
 * setup page opens at the app's fields and shows the authorization server
 * inspection found. Whether the page already has the client ID, or undefined
 * when the sign-in uses a client Chickpea gets itself.
 */
async function saveOAuthApp(
  deps: FiveZeroDeps,
  context: ManagementActorContext,
  agentId: string,
  custom: Custom,
  inspected: ConnectionInspection | undefined,
  saved: ChangeResult,
  isAdded: (row: ConnectionRow) => boolean,
): Promise<'client_id' | 'needs_client_id' | undefined> {
  if (custom.kind === 'api') {
    if (custom.oauthGrant === undefined || saved.status !== 'done') return undefined;
    const { agent } = await readAgent(deps, context, agentId);
    const row = connectionRows(agent).find(isAdded);
    if (!row) return undefined;
    if (custom.oauthClientId === undefined) return 'needs_client_id';
    await deps.service.saveApiOAuthAppClientId(context, { agentId, connectionId: row.connectionId, clientId: custom.oauthClientId });
    return 'client_id';
  }
  if (custom.auth !== 'sign_in' || saved.status !== 'done') return undefined;
  if (custom.oauthClientId === undefined && inspected?.auth.plan !== 'sign_in_needs_client') return undefined;
  const { agent } = await readAgent(deps, context, agentId);
  const row = connectionRows(agent).find(isAdded);
  if (!row) return undefined;
  const issuer = inspected?.auth.oauth?.issuer;
  await deps.service.saveMcpOAuthAppClientId(context, {
    agentId,
    connectionId: row.connectionId,
    ...(custom.oauthClientId !== undefined ? { clientId: custom.oauthClientId } : {}),
    ...(issuer ? { issuer } : {}),
  });
  return custom.oauthClientId !== undefined ? 'client_id' : 'needs_client_id';
}

/**
 * Checks the server before adding it, and refuses auth or a
 * transport it contradicts with the custom block that would work, instead of
 * a link that can't. Only a person who may edit the Agent gets the check, and
 * it takes one of the workspace's inspect_connection looks. A server
 * Chickpea can't inspect, or a workspace with no looks left, adds as asked.
 */
async function refuseContradictedServer(
  deps: FiveZeroDeps,
  context: ManagementActorContext,
  input: In<typeof schemas.connectServiceInput>,
  custom: Custom,
): Promise<ConnectionInspection | undefined> {
  await editableAgent(deps, context, input.agentId, input.version);
  let inspection: ConnectionInspection;
  try {
    inspection = await deps.service.inspectConnection(context, { url: custom.url! });
  } catch {
    return undefined;
  }
  const { connectConflict } = await import('../../connections/inspect.ts');
  const conflict = connectConflict(custom, inspection);
  if (!conflict) return inspection;
  const { corrected } = conflict;
  const { mcpTransport: _declared, oauthScope, ...declared } = custom;
  // A key's header and prefix go only with a key: a sign-in block that kept them would be refused.
  const { mcpKeyHeader: _header, mcpKeyPrefix: _prefix, ...unkeyed } = declared;
  const fixed = {
    ...(corrected.auth === 'key' ? declared : unkeyed),
    auth: corrected.auth,
    ...(corrected.mcpTransport ? { mcpTransport: corrected.mcpTransport } : {}),
    // A scope goes only with a sign-in.
    ...(corrected.auth === 'sign_in' && oauthScope ? { oauthScope } : {}),
  };
  const needsApp = inspection.auth.plan === 'sign_in_needs_client';
  fail('invalid_input', conflict.message, {
    nextStep: `Call connect_service again with fix.arguments, which keeps your custom block with auth and mcpTransport corrected, and a new idempotencyKey.${needsApp
      ? ' The sign-in needs an OAuth app the person registers with the service: tell them where, with the redirect URI and scopes inspect_connection names. Add oauthClientId once they give you its client ID; otherwise the setup page asks for it.'
      : ''}`,
    fix: {
      label: corrected.auth === 'sign_in' ? 'Connect with a sign-in' : corrected.auth === 'key' ? 'Connect with a key' : 'Connect it',
      tool: 'connect_service',
      arguments: { agentId: input.agentId, version: input.version, custom: fixed },
    },
  });
}

/**
 * The change's result, or the setup link its connection now waits for. A
 * connection whose typed key is saved but not working yet gets a link too,
 * for when the key itself is wrong. With `callId`, the link is that call's
 * (callSetup).
 */
async function withSetup(
  deps: FiveZeroDeps,
  context: ManagementActorContext,
  saved: ChangeResult,
  agentId: string,
  isConnection: (row: ConnectionRow) => boolean,
  checkPath: string | undefined,
  oauthApp?: 'client_id' | 'needs_client_id',
  callId?: string,
): Promise<ChangeResult> {
  if (saved.status !== 'done') return saved;
  const { agent } = await readAgent(deps, context, agentId);
  const row = connectionRows(agent).find(isConnection);
  if (row?.status !== 'waiting_for_setup') return saved;
  const mcp = agent.mcpServers.find(({ id }) => id === row.connectionId);
  const target = connectionTarget(agentId, mcp ? 'mcp' : 'api', row.connectionId, checkPath);
  const issued = callId
    ? await callSetup(deps, context, target, row.name, callId)
    : { setup: await issueSetup(deps, context, target, row.name), cancelled: false };
  const setup = { ...issued.setup, ...(row.owner ? { owner: row.owner } : {}) };
  // A retry's link replaces the one this call made before: the person never sees two.
  const replaced = issued.cancelled ? ' This link replaces the one this call made before, which nobody opened and no longer works.' : '';
  const account = agent.connections?.find(({ id, providerId }) => id === row.connectionId || providerId === row.connectionId);
  if (account?.savedKeyNotInUse) {
    return {
      ...saved,
      status: 'needs_setup',
      summary: `${saved.summary} Its saved key isn't in use yet; the link takes a different key if the key itself is wrong.${replaced}`,
      nextStep: `If the key's header, prefix or check path may still be wrong, fix it with update_connection first: Chickpea checks the saved key again, so the person types nothing. ${setupNextStep([setup])}`,
      setup,
    };
  }
  const api = agent.apiConnections.find(({ id }) => id === row.connectionId);
  const finish = api && signsInWithOwnServer(api)
    ? api.oauthGrant === 'client_credentials'
      ? `add its OAuth app: the page takes the app's ${oauthApp === 'client_id' ? 'client secret' : 'client ID and client secret'}, and Chickpea gets its token`
      : `sign it in with the person's OAuth app: the page takes the app's ${oauthApp === 'client_id' ? 'client secret, if it has one' : 'client ID, and its client secret if it has one'}, then the person signs in at the service`
    : oauthApp === 'client_id' ? 'sign it in with the person\'s OAuth app: the page takes the app\'s client secret, if it has one'
    : oauthApp === 'needs_client_id' ? 'sign it in with an OAuth app the person registers with the service: the page takes the app\'s client ID, and its client secret if it has one'
      : mcp?.authMode === 'oauth' ? 'sign it in'
      : mcp?.keyFormat === 'server_url' ? 'paste the whole server URL the service gave the person'
        : api && keySendingOf(api).kind === 'basic' ? 'add its username and password or token' : 'add its key';
  return { ...saved, status: 'needs_setup', summary: `${saved.summary} Open the link to ${finish}.${replaced}`, nextStep: setupNextStep([setup]), setup };
}

export async function inspectConnection(
  deps: FiveZeroDeps,
  input: In<typeof schemas.inspectConnectionInput>,
): Promise<ConnectionInspection> {
  return suggestedKeyFormat(await deps.service.inspectConnection(await deps.context(), input));
}

/** A suggested custom API that sends HTTP Basic, as connect_service takes it here: keyFormat basic, in place of its header and prefix. */
function suggestedKeyFormat(inspection: ConnectionInspection): ConnectionInspection {
  const { suggested } = inspection;
  const custom = suggested?.custom;
  if (!suggested || custom?.kind !== 'api' || custom.headerName?.toLowerCase() !== 'authorization' || custom.headerValuePrefix !== BASIC_PREFIX) {
    return inspection;
  }
  const { headerName: _header, headerValuePrefix: _prefix, ...rest } = custom;
  return { ...inspection, suggested: { ...suggested, custom: { ...rest, keyFormat: 'basic' } } };
}

export async function reconnectService(
  deps: FiveZeroDeps,
  input: In<typeof schemas.reconnectServiceInput>,
): Promise<ChangeResult> {
  const context = await deps.context();
  const { snapshot, agent } = await readAgent(deps, context, input.agentId);
  const row = connectionRows(agent).find(({ connectionId }) => connectionId === input.connectionId);
  if (!row) {
    fail('not_found', `${agent.name} no longer has that connection.`, { nextStep: 'Call get_agent for its connectionIds.' });
  }
  const { agent: summary } = await agentSummary(deps, context, agent.id);
  const laneEntry = [...agent.apiConnections, ...agent.mcpServers].find(({ id }) => id === row.connectionId);
  const lane = agent.apiConnections.some(({ id }) => id === row.connectionId) ? 'api'
    : agent.mcpServers.some(({ id }) => id === row.connectionId) ? 'mcp' : undefined;
  const laneLink = async () => needsSetup(
    summary,
    {
      ...await issueSetup(deps, context, connectionTarget(agent.id, lane!, row.connectionId, input.checkPath, input.addScopes), row.name),
      ...(row.owner ? { owner: row.owner } : {}),
    },
    `Open the link to reconnect ${row.name}.`,
  );
  const lanePreset = laneEntry?.presetId ? resolveConnectorCatalogPreset(laneEntry.presetId) : undefined;
  // A catalog connection whose sign-in was left unfinished or needs attention gets the page connect_service gives.
  const catalogPreset = lanePreset && !('managedToolkit' in lanePreset) && row.status !== 'ready' ? lanePreset : undefined;
  // A step-up signs an MCP server in again; a catalog sign-in that needs attention goes through its connector page.
  if (input.addScopes && (lane !== 'mcp' || catalogPreset)) {
    fail('invalid_input', 'addScopes is only for a custom MCP server that signs in.', {
      nextStep: 'Call reconnect_service without addScopes.',
    });
  }
  if (lane && !catalogPreset) return laneLink();
  // A catalog sign-in: the same link the service's connector setup makes for it.
  const account = agent.connections?.find(({ id, providerId }) => id === row.connectionId || providerId === row.connectionId);
  if (!account) cannotReconnect(deps, agent.id, row.name);
  const toolkit = catalogPreset ? undefined : (await agentConnectionsOf(deps, context, agent.id))?.managedToolkits?.get(account.id);
  const connector = catalogPreset?.id ?? CONNECTION_CATALOG_PRESETS.find((preset) =>
    'managedToolkit' in preset && preset.managedToolkit === toolkit)?.id;
  if (!connector) cannotReconnect(deps, agent.id, row.name);
  if (account.ownerKind === 'team' && snapshot.caller.role === 'member') teamConnectionRefused(`reconnect ${row.name}`);
  const setup = await forManagedAgent(deps.service.prepareConnectorSetup(context, {
    agentId: agent.id,
    connector,
    ownerKind: account.ownerKind,
  }));
  // A catalog connection the setup page cannot serve, such as Sentry, keeps its own sign-in link.
  if (setup.reconnect?.connectionId !== account.id || lane && !setup.setupOperationId) {
    if (setup.setupOperationId) await deps.service.revokeSetupLink(context, setup.setupOperationId);
    if (lane) return laneLink();
    cannotReconnect(deps, agent.id, row.name);
  }
  return needsSetup(summary, linkFrom(setup), `Open the link to reconnect ${row.name}.`);
}

function teamConnectionRefused(what: string): never {
  return fail('not_allowed', `Only an Owner or Admin can ${what} for the whole team.`, {
    nextStep: 'Call connect_service without owner to connect the person\'s own account, or tell them an Owner or Admin can do it.',
  });
}

function cannotReconnect(deps: FiveZeroDeps, agentId: string, name: string): never {
  const origin = adminOrigin(deps.baseUrl);
  return fail('not_allowed', `Chickpea cannot make a link to reconnect ${name} for you.`, {
    nextStep: 'Only the person who connected it, or an Owner or Admin for a team connection, can reconnect it.',
    ...(origin ? { fix: { label: 'Open the Agent in Admin', url: `${origin}${ADMIN_PATH}/agents/${encodeURIComponent(agentId)}` } } : {}),
  });
}

const API_CHANGES = { name: 'displayName', hosts: 'allowedHosts', pathPrefixes: 'pathPrefixes', methods: 'allowedMethods', headerName: 'headerName', headerValuePrefix: 'headerValuePrefix', guide: 'guide' } as const;
const MCP_CHANGES = { name: 'displayName', url: 'url', allowedTools: 'allowedTools', oauthScope: 'oauthScope', guide: 'guide' } as const;
/** An MCP connection's marks, which markedTools applies after the fields above. */
const MCP_MARKS: readonly string[] = ['readTools', 'writeTools'] satisfies Array<keyof CustomChanges>;
/** How an MCP connection reaches its server and sends its key, which mcpShapeChanged applies. */
const MCP_SHAPE: readonly string[] = ['mcpKeyHeader', 'mcpKeyPrefix', 'mcpTransport', 'mcpAuth', 'keyQueryParam', 'keyFormat'] satisfies Array<keyof CustomChanges>;
/** The tool changes, which toolListing and the service's listing apply. */
const MCP_TOOLS: readonly string[] = ['addTools', 'refreshTools'] satisfies Array<keyof CustomChanges>;
/** Changes to where an MCP server is or how it signs in; a listing uses the key or sign-in as it is, so it goes alone. */
const MCP_DESTINATION: readonly string[] = ['url', 'oauthScope', 'mcpKeyHeader', 'mcpKeyPrefix', 'mcpTransport', 'mcpAuth', 'keyQueryParam', 'keyFormat'] satisfies Array<keyof CustomChanges>;

/**
 * addTools and refreshTools on a custom MCP server: the tools the
 * Agent may use after adding the named ones, and whether the service lists
 * the server first. It lists for refreshTools, and on a ready connection for
 * a chosen tool that is neither in its stored listing nor granted, so the
 * refusal names what the server lists now.
 */
function toolListing(
  entry: SnapshotAgent['mcpServers'][number],
  changes: CustomChanges,
  status: SnapshotAgent['connectionStatus'][number] | undefined,
): { allowedTools?: string[]; lists: boolean } {
  const { addTools, refreshTools, allowedTools } = changes;
  if (addTools && allowedTools) {
    fail('invalid_input', 'Send addTools or allowedTools, not both.', {
      nextStep: 'addTools keeps the tools it has; allowedTools replaces them all.',
    });
  }
  const moved = MCP_DESTINATION.filter((field) => changes[field as keyof CustomChanges] !== undefined);
  if ((addTools || refreshTools) && moved.length > 0) {
    fail('invalid_input', `addTools and refreshTools list ${entry.displayName}'s tools with its key or sign-in as it is now, so they go without ${moved.join(' or ')}.`, {
      nextStep: 'Send them in an update_connection call of their own.',
    });
  }
  const chosen = addTools ? [...new Set([...entry.allowedTools, ...addTools])] : allowedTools;
  const discovered = status?.discoveredTools ?? [];
  const unknown = (chosen ?? []).filter((name) => !entry.allowedTools.includes(name) && !discovered.some((tool) => tool.name === name));
  const lists = moved.length === 0 &&
    (refreshTools === true || (unknown.length > 0 && status?.lifecycleStatus === 'ready'));
  return { ...(chosen ? { allowedTools: chosen } : {}), lists };
}

/**
 * The MCP connection with its transport, auth, key header and prefix
 * changes. A key's header or prefix alone keeps it a key; mcpAuth sign_in or
 * none takes the key away, and the service then deletes a saved one.
 */
function mcpShapeChanged(
  entry: SnapshotAgent['mcpServers'][number],
  changes: CustomChanges,
): SnapshotAgent['mcpServers'][number] {
  const { mcpKeyHeader, mcpKeyPrefix, mcpTransport, mcpAuth } = changes;
  const next = mcpTransport ? { ...entry, transport: mcpTransport } : entry;
  const keyed = mcpKeyHeader !== undefined || mcpKeyPrefix !== undefined;
  const auth = mcpAuth ?? (keyed ? 'key' : undefined);
  if (auth === undefined) return next;
  if (keyed && auth !== 'key') {
    fail('invalid_input', 'mcpKeyHeader and mcpKeyPrefix go with mcpAuth key.', {
      nextStep: 'Leave them out to switch to a sign-in or no key, or send mcpAuth key.',
    });
  }
  if (auth !== 'sign_in' && changes.oauthScope !== undefined) {
    fail('invalid_input', 'oauthScope goes with mcpAuth sign_in.', {
      nextStep: 'Leave out oauthScope: a connection with a key, or with none, has no sign-in to scope.',
    });
  }
  const { credentialValuePrefix: _prefix, oauthScope: _scope, ...unkeyed } = next;
  if (auth === 'sign_in') return { ...next, authMode: 'oauth', headerNames: [] };
  if (auth === 'none') return { ...unkeyed, authMode: 'none', headerNames: [] };
  const header = entry.authMode === 'bearer' ? 'Authorization' : entry.authMode === 'none' ? entry.headerNames[0] : undefined;
  if (!keyed && header !== undefined) return next;
  return { ...unkeyed, ...mcpKeyShape(mcpKeyHeader ?? header ?? 'Authorization', mcpKeyPrefix) };
}

/** The changed entry, or a refusal naming a field the connection's kind does not have. */
function changedEntry<T extends object>(
  entry: T,
  changes: CustomChanges,
  fields: Readonly<Record<string, string>>,
  kind: string,
  others: readonly string[] = [],
): T {
  const wrong = Object.keys(changes).filter((field) => !(field in fields) && !others.includes(field));
  if (wrong.length) fail('invalid_input', `A custom ${kind} connection has no ${wrong.join(' or ')} to change.`);
  return {
    ...entry,
    ...Object.fromEntries(Object.entries(changes).flatMap(([field, value]) => field in fields ? [[fields[field]!, value]] : [])),
  };
}

/** An oauthScope changed to null: the connection's sign-in asks for the server's default scope again. */
function scopeCleared(entry: SnapshotAgent['mcpServers'][number]): SnapshotAgent['mcpServers'][number] {
  if ((entry as { oauthScope?: unknown }).oauthScope !== null) return entry;
  const { oauthScope: _cleared, ...rest } = entry;
  return rest;
}

/**
 * The MCP connection with the named tools marked as reads or writes, the
 * tool policy Admin's API and the Slack door declare; a tool not named keeps its mark
 * while it stays allowed. A tool this change dis-allows or allows again loses
 * its mark, and every tool keeps its argument limits (keptToolPolicies). Only
 * an allowed tool can be marked, and never as a read when its server says it
 * writes. A practice run calls only the tools marked as reads.
 */
function markedTools(
  stored: SnapshotAgent['mcpServers'][number],
  entry: SnapshotAgent['mcpServers'][number],
  changes: CustomChanges,
  discovered: ReadonlyArray<{ name: string; readOnlyHint?: boolean }> = [],
) {
  const { readTools = [], writeTools = [] } = changes;
  // The server's own word that a tool writes stands: a practice run must never call it.
  const writes = readTools.filter((tool) => discovered.some(({ name, readOnlyHint }) => name === tool && readOnlyHint === false));
  if (writes.length) {
    fail('invalid_input', `${writes.join(', ')} ${writes.length === 1 ? 'says it changes' : 'say they change'} things, so ${writes.length === 1 ? 'it' : 'they'} can't be marked as a read.`, {
      nextStep: `Leave ${writes.length === 1 ? 'it' : 'them'} out of readTools. A practice run never calls a tool that is not marked as a read.`,
    });
  }
  if ((changes.readTools || changes.writeTools) && readTools.length + writeTools.length === 0) {
    fail('invalid_input', 'An empty readTools or writeTools marks nothing, so nothing changed.', {
      nextStep: 'Name at least one of its allowedTools from get_agent in readTools or writeTools, or leave both out.',
    });
  }
  const both = readTools.filter((tool) => writeTools.includes(tool));
  if (both.length) fail('invalid_input', `Mark ${both.join(', ')} as a read or as a write, not both.`);
  const unknown = [...readTools, ...writeTools].filter((tool) => !entry.allowedTools.includes(tool));
  if (unknown.length) {
    fail('invalid_input', `${entry.displayName} does not allow ${unknown.join(', ')}, so it cannot be marked.`, {
      nextStep: entry.allowedTools.length > 0
        ? `Mark only its allowedTools from get_agent: ${entry.allowedTools.join(', ')}.`
        : 'It allows no tools yet; once its setup finishes, get_agent lists them.',
    });
  }
  const toolPolicies = keptToolPolicies(stored, entry.allowedTools);
  for (const [tools, effect] of [[readTools, 'read'], [writeTools, 'write']] as const) {
    for (const tool of tools) toolPolicies[tool] = { ...toolPolicies[tool], effect };
  }
  const { toolPolicies: _stored, ...unmarked } = entry;
  return Object.keys(toolPolicies).length > 0 ? { ...unmarked, toolPolicies } : unmarked;
}

/**
 * A catalog MCP service with its tools marked, the one change update_connection
 * makes to it: its server, key and tool list are Chickpea's. It takes the
 * custom connection's marks, check and write. A reviewed connector (Bugsnag,
 * Meta Ads) is not one: Chickpea's review marks its tools.
 */
function catalogMarks(agent: SnapshotAgent, entry: SnapshotAgent['mcpServers'][number], changes: CustomChanges) {
  const listing = MCP_TOOLS.filter((field) => changes[field as keyof CustomChanges] !== undefined);
  if (listing.length) {
    fail('invalid_input', `${entry.displayName} is a catalog service, so update_connection doesn't add or list its tools.`, {
      nextStep: TOOL_STATE_NEXT_STEP.outside_ceiling,
    });
  }
  const others = Object.keys(changes).filter((field) => !MCP_MARKS.includes(field));
  if (others.length) {
    fail('invalid_input', `${entry.displayName} is a catalog service, so update_connection changes only its readTools and writeTools.`, {
      nextStep: `Leave out ${others.join(' and ')}. reconnect_service signs it in again.`,
    });
  }
  return markedTools(entry, entry, changes, agent.connectionStatus.find(({ kind, id }) => kind === 'mcp' && id === entry.id)?.discoveredTools);
}

/**
 * addTools and refreshTools on a reviewed connector (Meta Ads,
 * BugSnag, or a custom row at one's URL): one edit that leaves the
 * connection as it is and names the change for the service, which makes it
 * through the connector's review. The plugin adds what Admin may grant; a
 * name alone that can't be one is refused here, before any listing.
 */
function reviewedToolsChange(
  deps: FiveZeroDeps,
  agent: SnapshotAgent,
  entry: SnapshotAgent['mcpServers'][number],
  input: In<typeof schemas.updateConnectionInput>,
): ManagementOperation[] {
  const { addTools, refreshTools } = input.changes;
  const others = Object.keys(input.changes).filter((field) => !MCP_TOOLS.includes(field));
  if (others.length > 0 || input.checkPath !== undefined) {
    fail('invalid_input', `Chickpea's review chooses ${possessive(entry.displayName)} tools, so update_connection changes only them, with addTools or refreshTools alone.`, {
      nextStep: `Leave out ${[...others, ...input.checkPath === undefined ? [] : ['checkPath']].join(' and ') || 'the other changes'}.`,
    });
  }
  const refused = reviewedAddRefusal(entry, entry.displayName, addTools ?? []);
  if (refused) {
    const origin = adminOrigin(deps.baseUrl);
    fail('invalid_input', refused.message, {
      nextStep: TOOL_STATE_NEXT_STEP[refused.reason],
      ...(origin && refused.reason !== 'not_reviewed'
        ? { fix: { label: 'Open the Agent in Admin', url: `${origin}${ADMIN_PATH}/agents/${encodeURIComponent(agent.id)}` } }
        : {}),
    });
  }
  return [{
    itemId: 'update_connection', kind: 'update_agent', agentId: agent.id, expectedRevision: agent.revision,
    patch: { mcpServers: agent.mcpServers },
    reviewedTools: { connectionId: entry.id, ...addTools ? { addTools } : {}, ...refreshTools ? { refresh: true as const } : {} },
  }];
}

/**
 * Changes a custom connection's settings, or a catalog MCP service's marks.
 * A change to where the key goes (hosts, paths, or an MCP server's URL or
 * sign-in) makes the service delete the saved key, so the result carries a
 * link to enter it again. A change to how it is sent (header, prefix,
 * methods) keeps the key and checks it again, and checkPath alone checks a
 * saved key at that read endpoint; a key that works is in use at once.
 */
export async function updateConnection(
  deps: FiveZeroDeps,
  input: In<typeof schemas.updateConnectionInput>,
): Promise<ChangeResult> {
  const context = await deps.context();
  if (input.changes.addTools || input.changes.managedTools) {
    const read = await readAgent(deps, context, input.agentId);
    const lane = [...read.agent.apiConnections, ...read.agent.mcpServers].some(({ id }) => id === input.connectionId);
    if (!lane) return updateManagedTools(deps, context, read, input);
    if (input.changes.managedTools) fail('invalid_input', 'Only a managed service has managedTools. Nothing changed.');
  }
  const saved = await applyChange(deps, context, {
    tool: 'update_connection',
    args: input,
    operations: async () => {
      const { agent } = await readAgent(deps, context, input.agentId, input.version);
      const api = agent.apiConnections.find(({ id }) => id === input.connectionId);
      const mcp = agent.mcpServers.find(({ id }) => id === input.connectionId);
      if (mcp?.presetId && !isMcpToolReviewRequired(mcp)) {
        const patch = { mcpServers: agent.mcpServers.map((entry) => entry === mcp ? catalogMarks(agent, entry, input.changes) : entry) };
        return [{ itemId: 'update_connection', kind: 'update_agent', agentId: agent.id, expectedRevision: agent.revision, patch }];
      }
      if (mcp && isMcpToolReviewRequired(mcp) && MCP_TOOLS.some((field) => input.changes[field as keyof CustomChanges] !== undefined)) {
        return reviewedToolsChange(deps, agent, mcp, input);
      }
      if (mcp?.presetId) {
        const origin = adminOrigin(deps.baseUrl);
        fail('invalid_input', `${mcp.displayName}'s tools are chosen on the Agent's page in Admin, so update_connection doesn't mark them.`, {
          nextStep: 'Its tools are chosen on the Agent\'s page in Admin, where Chickpea marks the ones that only read.',
          ...(origin ? { fix: { label: 'Open the Agent in Admin', url: `${origin}${ADMIN_PATH}/agents/${encodeURIComponent(agent.id)}` } } : {}),
        });
      }
      // A catalog API's settings are Chickpea's, but a check path alone only checks its saved key.
      if (api?.presetId && input.checkPath && Object.keys(input.changes).length === 0) {
        return [{
          itemId: 'update_connection', kind: 'update_agent', agentId: agent.id, expectedRevision: agent.revision,
          patch: { apiConnections: agent.apiConnections }, savedKeyCheckPath: { connectionId: api.id, path: input.checkPath },
        }];
      }
      if ((!api && !mcp) || api?.presetId) {
        fail('invalid_input', `${agent.name} has no custom connection or catalog MCP service with that connectionId.`, {
          nextStep: 'Send a custom_api or custom_mcp connectionId from get_agent, or a service\'s that lists tools. Another catalog service\'s settings are Chickpea\'s; reconnect_service signs it in again.',
        });
      }
      if (mcp && input.changes.oauthScope !== undefined && mcp.authMode !== 'oauth' && input.changes.mcpAuth !== 'sign_in') {
        fail('invalid_input', `${mcp.displayName} doesn't sign in with OAuth, so it has no OAuth scope to change.`, {
          nextStep: 'Leave out oauthScope, or send mcpAuth sign_in with it to have it sign in instead.',
        });
      }
      const fence = api && input.checkPath ? { savedKeyCheckPath: { connectionId: api.id, path: input.checkPath } } : {};
      if (mcp) refuseKeyPrefix(mcp.displayName, input.changes.mcpKeyPrefix);
      if (api && input.changes.keyFormat === 'server_url') {
        fail('invalid_input', `${api.displayName} is an API connection, and keyFormat server_url is for an MCP server whose URL holds its secret.`);
      }
      if (mcp && input.changes.keyFormat === 'basic') {
        fail('invalid_input', `${mcp.displayName} is an MCP server, and keyFormat basic is for an API connection.`);
      }
      if (mcp && (input.changes.keyFormat === 'server_url' || (mcp.keyFormat === 'server_url' && input.changes.url !== undefined))) {
        await refuseSecretInServerUrl(mcp.displayName, input.changes.url ?? mcp.url);
      }
      const status = mcp && agent.connectionStatus.find(({ kind, id }) => kind === 'mcp' && id === mcp.id);
      const tools = mcp && toolListing(mcp, input.changes, status);
      const patch = api
        ? {
            apiConnections: agent.apiConnections.map((entry) => entry === api
              ? apiChanged(withHostPathsChange(withKeyPartsChange(withKeyQueryParamChange(entry, input.changes, ['headerName', 'headerValuePrefix', 'keyFormat'],
                ({ headerValuePrefix: _prefix, ...unprefixed }) => ({ ...unprefixed, headerName: 'Authorization' })), input.changes), input.changes),
              input.changes)
              : entry),
          }
        : {
            mcpServers: agent.mcpServers.map((entry) => entry === mcp
              ? markedTools(entry, mcpShapeChanged(
                scopeCleared({
                  ...changedEntry(withServerUrlChange(withKeyQueryParamChange(entry, input.changes, ['mcpKeyHeader', 'mcpKeyPrefix', 'mcpAuth', 'keyFormat'],
                    ({ credentialValuePrefix: _prefix, ...unprefixed }) => ({ ...unprefixed, authMode: 'bearer', headerNames: [] })), input.changes),
                  input.changes, MCP_CHANGES, 'MCP', [...MCP_MARKS, ...MCP_SHAPE, ...MCP_TOOLS]),
                  ...tools?.allowedTools ? { allowedTools: tools.allowedTools } : {},
                }), input.changes,
              ), input.changes, status?.discoveredTools)
              : entry),
          };
      if (mcp) refuseBearerInPlaceOfServerUrl(mcp, patch.mcpServers?.find(({ id }) => id === mcp.id));
      return [{
        itemId: 'update_connection', kind: 'update_agent', agentId: agent.id, expectedRevision: agent.revision, patch, ...fence,
        ...mcp && tools?.lists ? { listMcpTools: { connectionId: mcp.id } } : {},
      }];
    },
  });
  const { addTools, refreshTools } = input.changes;
  const summary = addTools ? `Added ${addTools.join(', ')} to the tools the Agent may use.`
    : refreshTools ? 'Listed the server\'s tools again; the tools the Agent may use are unchanged.' : 'Saved the connection.';
  const changed = await changeResult(deps, context, saved, { agentId: input.agentId, summary });
  // A listing alone warns only when it changed the grant: a tool it dropped, or a first listing's tools.
  const result = refreshTools && !addTools && changed.warnings?.length
    ? { ...changed, summary: 'Listed the server\'s tools again.' } : changed;
  // A catalog service's sign-in is reconnect_service's, never a custom key link.
  return withSetup(deps, context, result, input.agentId,
    ({ connectionId, kind }) => connectionId === input.connectionId && kind !== 'service', input.checkPath);
}

export async function removeConnection(
  deps: FiveZeroDeps,
  input: In<typeof schemas.removeConnectionInput>,
): Promise<ChangeResult> {
  const context = await deps.context();
  const result = await applyChange(deps, context, {
    tool: 'remove_connection',
    args: input,
    operations: async () => {
      const agent = await editableAgent(deps, context, input.agentId);
      return [{ itemId: 'remove_connection', kind: 'disconnect_connection', agentId: agent.id, connectionId: input.connectionId }];
    },
  });
  return changeResult(deps, context, result, { agentId: input.agentId, summary: 'Removed the connection.' });
}

type Grant = SnapshotAgent['repositories'][number];

/**
 * A new grant's ID: its repository's slug, readable in Admin, and a digest of
 * the exact name, because acme/x-y and acme-x/y share a slug.
 */
function grantId(fullName: string): string {
  const name = fullName.toLowerCase();
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 12);
  return `repo_${name.replace(/[^a-z0-9]+/g, '_').slice(0, 100)}_${digest}`;
}

async function repositoryAccounts(deps: FiveZeroDeps, context: ManagementActorContext, agentId: string) {
  await deps.service.settingsReader(context);
  await forManagedAgent(deps.service.agentReader(context, agentId));
  const installations = await deps.service.repositoryAccounts(context).catch(() => {
    fail('temporarily_unavailable', 'Chickpea could not check the connected GitHub accounts.');
  });
  return installations.map(({ id, accountLogin }) => ({
    id, accountLogin,
    repository: accountLogin + '/*',
    accountVersion: versionToken('repository_account', accountLogin, id, JSON.stringify([context.organizationId, agentId])),
  }));
}

export async function listRepositoryAccounts(deps: FiveZeroDeps, input: In<typeof schemas.repositoryAccountsInput>) {
  const accounts = await repositoryAccounts(deps, await deps.context(), input.agentId);
  const start = input.offset ?? 0;
  const page = accounts.slice(start, start + 40);
  return {
    accounts: page.map(({ repository, accountVersion }) => ({ repository, accountVersion })),
    ...(start + page.length < accounts.length ? { nextOffset: start + page.length } : {}),
  };
}

export async function listRepositories(deps: FiveZeroDeps, input: In<typeof schemas.repositoriesInput>) {
  const context = await deps.context();
  const accounts = await repositoryAccounts(deps, context, input.agentId);
  const selected = accounts.find(account => account.accountVersion === input.accountVersion);
  const connection = await deps.service.githubConnection(context);
  const { connectionHoldsInstallation, listInstallationRepos } = await import('../../config/github-app.ts');
  if (!selected || !connection || !connectionHoldsInstallation(connection, selected.id)) {
    fail('changed_since_read', 'Choose the connected account again with list_repository_accounts.');
  }
  const page = input.page ?? 1;
  const result = await listInstallationRepos(connection, selected.id, { page, singlePage: true, q: input.query ?? '' })
    .catch(() => fail('temporarily_unavailable', 'Chickpea could not read that GitHub account. Check its installation.'));
  return {
    repositories: result.repositories.map(({ fullName, private: restricted, defaultBranch }) => ({
      repository: fullName, private: restricted, defaultBranch,
    })),
    ...(result.truncated ? { nextPage: page + 1 } : {}),
  };
}

async function repositoryGrants(
  deps: FiveZeroDeps, context: ManagementActorContext, agent: SnapshotAgent,
  asked: In<typeof schemas.setAgentRepositoriesInput>['repositories'],
): Promise<Grant[]> {
  const unique = new Map(asked.map((entry) => [entry.repository.toLowerCase(), entry]));
  const grants: Grant[] = [];
  let accounts: Awaited<ReturnType<typeof repositoryAccounts>> | undefined;
  for (const { repository, accountVersion } of unique.values()) {
    const [owner] = repository.split('/') as [string];
    const wildcard = repository.endsWith('/*');
    if (!wildcard && unique.has(owner.toLowerCase() + '/*')) {
      fail('invalid_input', 'Choose either specific repositories or every repository for this GitHub account.');
    }
    const held = agent.repositories.find((grant) => wildcard
      ? grant.allRepos && grant.accountLogin.toLowerCase() === owner.toLowerCase()
      : !grant.allRepos && grant.fullName.toLowerCase() === repository.toLowerCase());
    if (held && (!wildcard || (held.enabled && !accountVersion))) {
      grants.push({ ...held, enabled: true });
    } else if (!wildcard) {
      grants.push({ id: grantId(repository), installationId: null, accountLogin: owner, fullName: repository, enabled: true });
    } else {
      if (!accountVersion) {
        const origin = adminOrigin(deps.baseUrl);
        fail('invalid_input', 'Choose the GitHub account before granting all its repositories.', {
          nextStep: 'An Owner or Admin can use list_repository_accounts. Ask before granting every repository.',
          ...(origin ? { fix: { label: 'Open the Agent in Admin', url: `${origin}${ADMIN_PATH}/agents/${encodeURIComponent(agent.id)}` } } : {}),
        });
      }
      accounts ??= await repositoryAccounts(deps, context, agent.id);
      const selected = accounts.find((entry) =>
        entry.repository.toLowerCase() === repository.toLowerCase() && entry.accountVersion === accountVersion);
      if (!selected) fail('changed_since_read', 'Choose the connected account again with list_repository_accounts.');
      grants.push({
        id: held?.id ?? grantId(repository), installationId: selected.id, accountLogin: selected.accountLogin,
        fullName: '', allRepos: true, enabled: true,
      });
    }
  }
  return grants;
}

export async function setAgentRepositories(
  deps: FiveZeroDeps,
  input: In<typeof schemas.setAgentRepositoriesInput>,
): Promise<z.infer<typeof schemas.setAgentRepositoriesOutput>> {
  const context = await deps.context();
  const saved = await applyChange(deps, context, {
    tool: 'set_agent_repositories',
    args: input,
    operations: async () => {
      const { agent } = await readAgent(deps, context, input.agentId, input.version);
      return [{
        itemId: 'set_agent_repositories',
        kind: 'update_agent',
        agentId: agent.id,
        expectedRevision: agent.revision,
        patch: { repositories: await repositoryGrants(deps, context, agent, input.repositories) },
      }];
    },
  });
  const result = await changeResult(deps, context, saved, { agentId: input.agentId, summary: 'Saved the Agent\'s repositories.' });
  if (result.status !== 'done') return result;
  const { agent } = await readAgent(deps, context, input.agentId);
  const waiting = agent.repositories.filter(({ enabled, installationId }) => enabled && installationId === null);
  if (waiting.length === 0) return result;
  // One at a time: each link is its own request in the management store.
  const links: Setup[] = [];
  for (const grant of waiting) {
    links.push(await issueSetup(deps, context, { kind: 'repository_access', agentId: agent.id, repositoryId: grant.id }, grant.fullName));
  }
  const [first, ...rest] = links;
  return {
    ...result,
    status: 'needs_setup',
    summary: `${result.summary} ${waiting.length === 1 ? 'It needs' : `${waiting.length} need`} GitHub access before the Agent can use ${waiting.length === 1 ? 'it' : 'them'}.`,
    nextStep: setupNextStep(links),
    setup: first!,
    ...(rest.length ? { moreSetups: rest } : {}),
  };
}
