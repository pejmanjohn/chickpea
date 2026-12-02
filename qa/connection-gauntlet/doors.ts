/**
 * How each door takes a scenario's inputs and what the person meets.
 *
 * - mcp: the management MCP door, for real. `connect_service` through the MCP
 *   server a plugin calls, then the setup link it returns, opened and
 *   submitted as the person would.
 * - slack: the Slack door's management tools, for real (`apply_workspace_changes`,
 *   `save_connection_key`, `request_setup`), with the person's message as the
 *   tools see it. A held change is approved through the Slack host's approval
 *   handler. An API key pasted in chat goes through `save_connection_key`, an
 *   MCP key through the Add key form's save (or, in a pasted row, through
 *   `try_connection` and `save_connection_key`), and a sign-in through the
 *   setup link.
 * - admin: Admin's own routes (src/admin/routes.ts) with the owner signed in,
 *   called with the bodies Admin's page sends (assets/admin-ui/admin.js): a
 *   custom MCP server's Test connection then create, a custom API's create
 *   with the read path the person names, and a sign-in's start. A plain
 *   sign-in stops at the authorization redirect, at engine level. What the
 *   form can't express is `unsupported`.
 *
 * A door that can't take an input returns `unsupported` with the reason. When
 * a later unit adds the input, change the door here and rerun.
 */
import { createMcpConnection } from '@flue/runtime';

import { connectionAccountOAuthRef } from '../../src/config/api-oauth.ts';
import { McpOAuthError } from '../../src/config/mcp-oauth.ts';
import { createMcpToolsListFilter } from '../../src/config/mcp-tools-list.ts';
import type { ManagementApiConnection, ManagementMcpConnection } from '../../src/management/agent-connections.ts';
import type { WorkspaceManagementToolResult } from '../../src/management/tool-adapter.ts';
import type { SlackFormKeyOutcome } from '../../src/management/slack-key-save.ts';
import type { ManagementApplyResult } from '../../src/management/types.ts';
import {
  AGENT_ID,
  CHICKPEA_ORIGIN,
  discoverOnWorkers,
  SECOND_TARGET_HOST,
  SECOND_TARGET_ORIGIN,
  signInWithOAuthApp,
  startOAuthOnWorkers,
  TARGET_HOST,
  TARGET_ORIGIN,
  useSetupLink,
  workersGuardedFetch,
  type DoorFixture,
  type McpToolResult,
  type OAuthAppEntry,
  type SetupPageResult,
} from './harness.ts';
import { drift } from './drift.ts';
import { healthAfterDemotion } from './health-after-demotion.ts';
import { hostScoped } from './host-scoped.ts';
import { manyTools } from './many-tools.ts';
import { pastedKey } from './pasted-key.ts';
import { sentTwice } from './sent-twice.ts';
import { revokedLater } from './revoked-later.ts';
import { rotated } from './rotated.ts';
import { scopeStepUp } from './scope-step-up.ts';
import { wrongHeader } from './wrong-header.ts';
import type { ApiScenario, CompatScenario, Door, InspectScenario, McpScenario, Outcome, Scenario } from './scenarios.ts';
import { ACCEPTED_PATTERN, INJECTED_DESCRIPTION, INJECTED_MARKER, REFUSED_PATTERN } from './target/app.ts';
import { GAUNTLET } from './target/credentials.ts';

export interface Cell {
  outcome: Outcome;
  /** Why: a check kind, failure code, client kind, or inspection result. */
  code: string;
  /** What the person (or, at the MCP door, the coding agent) is told. */
  sentence: string;
}

export interface DoorContext {
  f: DoorFixture;
  /** Flip the drift server between its tool lists. */
  setDriftVersion(version: 1 | 2): Promise<void>;
  /** Revoke, or restore, the key the revocable shapes accept. */
  setKeyRevoked(revoked: boolean): Promise<void>;
}

const CONNECTION_ID = 'gauntlet';
/** Admin saves a custom API connection whose key works, and says so. */
const ADMIN_SAVED = '(Admin saves it: the key works.)';
const NAME = 'Gauntlet';

export async function runDoor(door: Door, scenario: Scenario, context: DoorContext): Promise<Cell> {
  if (scenario.kind === 'compat') {
    return door === 'mcp' ? compatAtMcpDoor(scenario, context) : notApplicable();
  }
  if (scenario.kind === 'inspect') return inspectAt(door, scenario, context);
  if (scenario.inspect === 'wrong_header') return wrongHeader(door, scenario, context, NAME);
  if (scenario.kind === 'mcp' && scenario.inspect === 'pasted') return pastedKey(door, scenario, context, NAME);
  if (scenario.kind === 'mcp' && scenario.inspect === 'sent_twice') return sentTwice(door, scenario, context, NAME);
  if (scenario.kind === 'mcp' && scenario.inspect === 'rotated_in_chat' && door !== 'slack') {
    return { outcome: 'n/a', code: '-', sentence: 'A key pasted in Slack chat is a Slack row.' };
  }
  const run = { admin: adminDoor, slack: slackDoor, mcp: mcpDoor }[door];
  const cell = await run(scenario, context);
  // A saved key is replaced however its first check went.
  if ((scenario.inspect === 'rotated' || scenario.inspect === 'rotated_in_chat') &&
      (cell.outcome === 'connected' || cell.outcome === 'saved_unverified')) {
    return rotated(door, scenario, context, NAME);
  }
  if (scenario.kind === 'mcp' && scenario.inspect === 'scope_step_up') {
    return cell.outcome === 'sign_in_ready' || cell.outcome === 'connected' ? scopeStepUp(door, scenario, context, NAME) : cell;
  }
  if (cell.outcome !== 'connected' || !scenario.inspect) return cell;
  if (scenario.inspect === 'health_after_demotion' && scenario.kind === 'mcp') return healthAfterDemotion(door, scenario, context, NAME);
  if (scenario.inspect === 'revoked_later') return revokedLater(scenario, context, NAME);
  if (scenario.inspect === 'host_scoped' && scenario.kind === 'api') return hostScoped(scenario, context, NAME, cell);
  return scenario.kind === 'mcp' ? inspect(door, scenario, context, cell) : cell;
}

/** Where an API row's key goes: the target's host and prefix, and a second host's beside it, each with its own. */
function apiAddress(scenario: ApiScenario): Pick<ManagementApiConnection, 'allowedHosts' | 'pathPrefixes' | 'hostPaths'> {
  if (!scenario.secondHost) return { allowedHosts: [TARGET_HOST], pathPrefixes: [scenario.prefix] };
  const hostPaths = [
    { host: TARGET_HOST, pathPrefixes: [scenario.prefix] },
    { host: SECOND_TARGET_HOST, pathPrefixes: [scenario.secondHost.prefix] },
  ];
  return { allowedHosts: hostPaths.map(({ host }) => host), pathPrefixes: hostPaths.map(({ pathPrefixes: [prefix] }) => prefix!), hostPaths };
}

/** The URLs the person types for an API row. */
function typedUrls(scenario: ApiScenario): string {
  return scenario.secondHost
    ? `${TARGET_ORIGIN}${scenario.prefix} and ${SECOND_TARGET_ORIGIN}${scenario.secondHost.prefix}`
    : `${TARGET_ORIGIN}${scenario.prefix}`;
}

// ---------------------------------------------------------------------------
// Admin

async function adminDoor(scenario: McpScenario | ApiScenario, { f }: DoorContext): Promise<Cell> {
  if (scenario.kind === 'mcp') {
    const url = TARGET_ORIGIN + scenario.path;
    const { auth } = scenario;
    switch (auth.kind) {
      case 'sign_in':
        return engineSignIn(f, url);
      case 'sign_in_client':
        return adminOwnOAuthApp(f, url, auth);
      // Admin's form takes the whole URL into the connection's settings; it gets a field for a secret URL in U7d.
      case 'none':
      case 'server_url':
        return adminMcpForm(f, url, scenario.transport, undefined);
      case 'bearer':
      case 'header':
        return adminMcpForm(f, url, scenario.transport, auth);
    }
  }
  if (scenario.secondHost) {
    return unsupported('Admin\'s custom connection form takes one URL, a host and a path (assets/admin-ui/admin.js); hosts with their own paths come from another door.');
  }
  if (scenario.auth.kind === 'basic') return adminBasicKeyEditor(f, scenario, scenario.auth);
  if (scenario.auth.kind === 'client_credentials') return adminClientCredentials(f, scenario, scenario.auth);
  if (scenario.auth.kind === 'authorization_code') return adminAuthorizationCode(f, scenario, scenario.auth);
  const shape = adminApiShape(scenario);
  if ('unsupported' in shape) return unsupported(shape.unsupported);
  // The form takes one URL, which becomes the host and path prefix, and the read the person names to check the key at.
  const created = await f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections`, adminCreateBody(f, {
    credential: shape.credential,
    checkPath: scenario.checkPath,
    api: {
      id: CONNECTION_ID, displayName: NAME, allowedHosts: [TARGET_HOST], pathPrefixes: [scenario.prefix],
      headerName: shape.headerName, ...(shape.headerValuePrefix ? { headerValuePrefix: shape.headerValuePrefix } : {}),
      // Admin offers "Read only (GET, HEAD)" or "Read and write" (all six).
      allowedMethods: scenario.methods.every((method) => method === 'GET' || method === 'HEAD')
        ? ['GET', 'HEAD'] : ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
      enabled: true, authMode: 'credential',
    },
  }));
  return fromAdminCreate(created);
}

/**
 * Admin through its key editor: the person adds the API with the prefix
 * "Basic " under Advanced and no token, then its Set up asks for a username
 * and a password (assets/admin-ui/admin.js), which the credential route
 * composes. When that check lands where the API has nothing, the editor asks
 * for an address to check, and the person names the read.
 */
async function adminBasicKeyEditor(f: DoorFixture, scenario: ApiScenario, auth: { username: string; password: string }): Promise<Cell> {
  const created = await f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections`, adminCreateBody(f, {
    api: {
      id: CONNECTION_ID, displayName: NAME, allowedHosts: [TARGET_HOST], pathPrefixes: [scenario.prefix],
      headerName: 'Authorization', headerValuePrefix: 'Basic ', allowedMethods: ['GET', 'HEAD'], enabled: true, authMode: 'credential',
    },
  }));
  const account = created.body.account as { id?: string; revision?: number } | undefined;
  if (created.status !== 201 || !account?.id || account.revision === undefined) return fromAdminCreate(created);
  const setUp = (revision: number, checkPath?: string) => f.admin('PUT', `/admin/api/agents/${AGENT_ID}/connections/${account.id}/credential`, {
    expectedRevision: revision, username: auth.username, password: auth.password, ...(checkPath ? { checkPath } : {}),
  });
  let saved = await setUp(account.revision);
  if (saved.status === 422 && saved.body.reason !== 'key_rejected' && saved.body.reason !== 'needs_sign_in') {
    saved = await setUp((saved.body.account as { revision?: number } | undefined)?.revision ?? account.revision, scenario.checkPath);
  }
  if (saved.status !== 200) {
    return {
      outcome: saved.body.error === 'key_not_in_use' ? 'saved_pending' : 'refused',
      code: String(saved.body.reason ?? saved.body.error ?? saved.status),
      sentence: String(saved.body.message ?? ''),
    };
  }
  return { outcome: 'connected', code: 'ok', sentence: '(Admin\'s Set up takes the username and password: the key works.)' };
}

/**
 * A custom API that gets its token by client credentials, created through
 * Admin's create route with its token URL and the read to check. Admin's
 * Sign in then hands off to the setup page, where the person enters the app,
 * as U7d does for an MCP app. Admin's form has no fields for it yet.
 */
async function adminClientCredentials(
  f: DoorFixture,
  scenario: ApiScenario,
  auth: Extract<ApiScenario['auth'], { kind: 'client_credentials' }>,
): Promise<Cell> {
  const tokenEndpoint = TARGET_ORIGIN + auth.tokenPath;
  const created = await f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections`, adminCreateBody(f, {
    checkPath: scenario.checkPath,
    api: {
      id: CONNECTION_ID, displayName: NAME, allowedHosts: [TARGET_HOST], pathPrefixes: [scenario.prefix],
      headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET', 'HEAD'], enabled: true,
      authMode: 'oauth', oauthProvider: 'custom', oauthGrant: 'client_credentials', oauthServer: { tokenEndpoint }, oauthScopes: [],
    },
  }));
  const account = created.body.account as { id?: string } | undefined;
  if (created.status !== 201 || !account?.id) return fromAdminCreate(created);
  const started = await f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections/${account.id}/oauth/api/start`, {});
  if (started.body.error !== 'oauth_client_required' || typeof started.body.setupUrl !== 'string') {
    return { outcome: 'refused', code: String(started.body.error ?? started.status), sentence: firstSentences(JSON.stringify(started.body)) };
  }
  const cell = fromSetupPage(await useSetupLink(f, started.body.setupUrl, { clientId: auth.clientId, clientSecret: auth.clientSecret, tokenEndpoint }));
  return { ...cell, sentence: `(Admin's Sign in sends the person to the setup page for their OAuth app; Admin's form has no fields for it yet.) ${cell.sentence}` };
}

type AuthorizationCodeAuth = Extract<ApiScenario['auth'], { kind: 'authorization_code' }>;

/** A sign-in's server as a door names it: the issuer, or the sign-in and token URLs from the docs. */
function authorizationCodeServer(auth: AuthorizationCodeAuth): { issuer: string } | { authorizationEndpoint: string; tokenEndpoint: string } {
  return auth.issuerPath
    ? { issuer: TARGET_ORIGIN + auth.issuerPath }
    : { authorizationEndpoint: TARGET_ORIGIN + auth.authorizePath!, tokenEndpoint: TARGET_ORIGIN + auth.tokenPath! };
}

/**
 * A custom API a person signs in to with their own OAuth app, created
 * through Admin's create route with its server and the read to check.
 * Admin's Sign in hands off to the setup page, where the person enters the
 * app and signs in; the service returns to Chickpea's fixed callback.
 */
async function adminAuthorizationCode(f: DoorFixture, scenario: ApiScenario, auth: AuthorizationCodeAuth): Promise<Cell> {
  const created = await f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections`, adminCreateBody(f, {
    checkPath: scenario.checkPath,
    api: {
      id: CONNECTION_ID, displayName: NAME, allowedHosts: [TARGET_HOST], pathPrefixes: [scenario.prefix],
      headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET', 'HEAD'], enabled: true,
      authMode: 'oauth', oauthProvider: 'custom', oauthGrant: 'authorization_code', oauthServer: authorizationCodeServer(auth), oauthScopes: [],
    },
  }));
  const account = created.body.account as { id?: string } | undefined;
  if (created.status !== 201 || !account?.id) return fromAdminCreate(created);
  const started = await f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections/${account.id}/oauth/api/start`, {});
  if (started.body.error !== 'oauth_client_required' || typeof started.body.setupUrl !== 'string') {
    return { outcome: 'refused', code: String(started.body.error ?? started.status), sentence: firstSentences(JSON.stringify(started.body)) };
  }
  const cell = fromSetupPage(await signInWithOAuthApp(f, started.body.setupUrl, auth, auth.until));
  return { ...cell, sentence: `(Admin's Sign in sends the person to the setup page for their OAuth app.) ${cell.sentence}` };
}

/** The create body Admin's custom connection form sends (assets/admin-ui/admin.js). */
function adminCreateBody(f: DoorFixture, fields: Record<string, unknown>) {
  return { workspaceId: f.workspaceId, ownerKind: 'team', providerId: CONNECTION_ID, label: NAME, allowedCapabilities: [], ...fields };
}

/**
 * Admin's custom MCP form: Test connection lists the server's tools with the
 * key in its header, the person keeps every tool, and the create route lists
 * them again on the server and saves the key by the one save rule.
 */
async function adminMcpForm(
  f: DoorFixture,
  url: string,
  transport: McpScenario['transport'],
  auth: Extract<McpScenario['auth'], { kind: 'bearer' | 'header' }> | undefined,
): Promise<Cell> {
  const header = auth?.kind === 'header' ? auth.header : undefined;
  const tested = await f.admin('POST', `/admin/api/agents/${AGENT_ID}/mcp/test`, {
    id: CONNECTION_ID, url, transport, authMode: auth?.kind === 'bearer' ? 'bearer' : 'none',
    ...(auth?.kind === 'bearer' ? { bearerToken: auth.key } : {}),
    ...(header && auth ? { headerNames: [header], headers: { [header]: auth.key } } : {}),
  });
  if (tested.body.ok !== true) {
    return { outcome: 'refused', code: String(tested.body.code ?? tested.status), sentence: String(tested.body.message ?? '') };
  }
  const tools = (tested.body.tools as Array<{ name: string }>).map(({ name }) => ({ name }));
  return fromAdminCreate(await f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections`, adminCreateBody(f, {
    ...(auth ? { credential: auth.key } : {}),
    mcp: {
      id: CONNECTION_ID, displayName: NAME, url, transport, authMode: auth?.kind === 'bearer' ? 'bearer' : 'none',
      headerNames: header ? [header] : [], ...(header ? { credentialHeaderName: header } : {}),
      enabled: true, lifecycleStatus: 'pending', statusText: '', discoveredTools: tools, allowedTools: tools.map(({ name }) => name),
    },
  })), 'tools');
}

/**
 * Admin's sign-in for a server that registers no client: the start answers
 * with a setup link, where the person enters the OAuth app they registered.
 */
async function adminOwnOAuthApp(f: DoorFixture, url: string, app: OAuthAppEntry): Promise<Cell> {
  const created = await f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections`, adminCreateBody(f, {
    mcp: {
      id: CONNECTION_ID, displayName: NAME, url, transport: 'streamable-http', authMode: 'oauth', headerNames: [],
      enabled: true, lifecycleStatus: 'pending', statusText: '', discoveredTools: [], allowedTools: [],
    },
  }));
  const account = created.body.account as { id?: string } | undefined;
  if (created.status !== 201 || !account?.id) return fromAdminCreate(created);
  const started = await f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections/${account.id}/oauth/mcp/start`, {});
  if (started.body.error !== 'oauth_client_required' || typeof started.body.setupUrl !== 'string') {
    return { outcome: 'refused', code: String(started.body.error ?? started.status), sentence: firstSentences(JSON.stringify(started.body)) };
  }
  const cell = fromSetupPage(await signInWithOAuthApp(f, started.body.setupUrl, app));
  return { ...cell, sentence: `(Admin sends the person to the setup page for their OAuth app.) ${cell.sentence}` };
}

/** What Admin's create route answered, as the page shows it (assets/admin-ui/admin.js). */
function fromAdminCreate(created: { status: number; body: Record<string, unknown> }, lane: 'tools' | 'check' = 'check'): Cell {
  const { body } = created;
  if (created.status !== 201) {
    return { outcome: 'refused', code: String(body.reason ?? body.error ?? created.status), sentence: String(body.message ?? body.error ?? '') };
  }
  const pending = body.keyNotInUse as { reason: string; message: string } | undefined;
  if (pending) return { outcome: 'saved_pending', code: pending.reason, sentence: pending.message };
  const account = body.account as { lifecycle: string; policy: { discoveredTools?: unknown[]; pendingKey?: { code: string; summary: string } } };
  if (account.lifecycle !== 'ready') {
    const reason = account.policy.pendingKey;
    return { outcome: 'saved_pending', code: reason?.code ?? account.lifecycle, sentence: reason?.summary ?? '' };
  }
  return lane === 'tools'
    ? { outcome: 'connected', code: `tools:${account.policy.discoveredTools?.length ?? 0}`, sentence: '(Admin lists the tools to pick, then saves.)' }
    : { outcome: 'connected', code: String((body.check as { kind?: string } | undefined)?.kind ?? 'ok'), sentence: ADMIN_SAVED };
}

function adminApiShape(scenario: ApiScenario):
  | { headerName: string; headerValuePrefix: string; credential: string }
  | { unsupported: string } {
  const { auth } = scenario;
  switch (auth.kind) {
    case 'bearer': return { headerName: 'Authorization', headerValuePrefix: 'Bearer ', credential: auth.key };
    case 'header': return { headerName: auth.header, headerValuePrefix: '', credential: auth.key };
    // A username and password go through the key editor (adminBasicKeyEditor); a key as the username is typed in the form.
    case 'basic': return { unsupported: 'Admin\'s key editor takes the username and password.' };
    case 'basic_key': return { headerName: 'Authorization', headerValuePrefix: 'Basic ', credential: auth.key };
    case 'query': return { unsupported: 'Admin\'s custom connection form sends a key only in a header (assets/admin-ui/admin.js); its key editor takes a query key once another door adds the connection.' };
    case 'headers': return { unsupported: 'Admin\'s custom connection form sends one key in one header (assets/admin-ui/admin.js); its key editor takes each value once another door adds the connection.' };
    case 'client_credentials': return { unsupported: 'Admin hands client credentials to the setup page (adminClientCredentials).' };
    case 'authorization_code': return { unsupported: 'Admin hands a person\'s sign-in to the setup page (adminAuthorizationCode).' };
  }
}

// ---------------------------------------------------------------------------
// Slack

async function slackDoor(scenario: McpScenario | ApiScenario, { f }: DoorContext): Promise<Cell> {
  if (scenario.kind === 'mcp') {
    const url = TARGET_ORIGIN + scenario.path;
    const { auth } = scenario;
    if (auth.kind === 'server_url') return slackServerUrl(f, scenario);
    const server: ManagementMcpConnection = {
      id: CONNECTION_ID,
      displayName: NAME,
      url,
      transport: scenario.transport,
      authMode: auth.kind === 'sign_in' || auth.kind === 'sign_in_client' ? 'oauth' : auth.kind === 'bearer' ? 'bearer' : 'none',
      headerNames: auth.kind === 'header' ? [auth.header] : [],
      enabled: true,
      allowedTools: [],
    };
    const added = await slackApply(f, { mcpServers: [server] }, `connect our ${NAME} MCP server at ${url}`);
    if (added) return added;
    if (auth.kind === 'none') return { outcome: 'connected', code: 'ok', sentence: '(Applied; tools listed when the server was added.)' };
    const setup = await slackRequestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId: CONNECTION_ID });
    if ('outcome' in setup) return setup;
    if (auth.kind === 'sign_in' || auth.kind === 'sign_in_client') {
      if (!setup.url) return { outcome: 'refused', code: 'no_setup_link', sentence: 'request_setup gave no sign-in link.' };
      return fromSetupPage(auth.kind === 'sign_in_client'
        ? await signInWithOAuthApp(f, setup.url, auth)
        : await useSetupLink(f, setup.url, 'sign_in'));
    }
    // A key goes through Slack's Add key form, never a link.
    return fromSlackForm(await f.slackFormKey(setup.setupOperationId, auth.key));
  }

  const { auth } = scenario;
  if (auth.kind === 'basic') return slackBasicForm(f, scenario, auth);
  if (auth.kind === 'client_credentials') return slackClientCredentials(f, scenario, auth);
  if (auth.kind === 'authorization_code') return slackAuthorizationCode(f, scenario, auth);
  if (auth.kind === 'query') return slackQueryKey(f, scenario, auth);
  if (auth.kind === 'headers') return slackKeyParts(f, scenario, auth);
  let headerName = 'Authorization';
  let headerValuePrefix = 'Bearer ';
  let key: string;
  let authShape: 'header' | 'basic_username' | undefined;
  switch (auth.kind) {
    case 'bearer': key = auth.key; break;
    case 'header': headerName = auth.header; headerValuePrefix = ''; key = auth.key; break;
    case 'basic_key': headerValuePrefix = 'Basic '; key = auth.key; authShape = 'basic_username'; break;
  }
  const connection: ManagementApiConnection = {
    id: CONNECTION_ID,
    displayName: NAME,
    ...apiAddress(scenario),
    headerName,
    headerValuePrefix,
    allowedMethods: scenario.methods,
    enabled: true,
    authMode: 'credential',
  };
  // The person types the API's URL and pastes the key, as the Slack guidance expects.
  const message = `connect the ${NAME} API at ${typedUrls(scenario)}, the key is ${key}`;
  const added = await slackApply(f, { apiConnections: [connection] }, message);
  if (added) return added;
  const saved = await f.slackTool('save_connection_key', {
    connectionId: CONNECTION_ID, key, path: scenario.checkPath, ...(authShape ? { authShape } : {}),
  }, message);
  if (saved.ok) {
    const check = (saved.result as { check?: { kind?: string; url?: string } }).check;
    // Today Core saves a key pasted in Slack only when its check is ok; the outcome still follows the check it reports.
    return {
      outcome: check?.kind === 'ok' ? 'connected' : 'saved_unverified',
      code: check?.kind ?? 'unknown',
      sentence: `(save_connection_key saved it; its check at ${check?.url ?? '?'} found ${check?.kind ?? '?'}.)`,
    };
  }
  const { code, message: refusal } = (saved as { error: { code: string; message: string } }).error;
  return { outcome: 'refused', code: refusalCheck(refusal) ?? code, sentence: refusal };
}

/**
 * A server whose URL holds the secret: the Agent adds it at the server's
 * address with keyFormat server_url, as the tool's field says, and the person
 * pastes the whole URL on the setup page request_setup gives, never in chat.
 */
async function slackServerUrl(f: DoorFixture, scenario: McpScenario): Promise<Cell> {
  const server: ManagementMcpConnection = {
    id: CONNECTION_ID, displayName: NAME, url: TARGET_ORIGIN, transport: scenario.transport,
    authMode: 'bearer', headerNames: [], enabled: true, allowedTools: [], keyFormat: 'server_url',
  };
  const added = await slackApply(f, { mcpServers: [server] }, `connect our ${NAME} MCP server at ${TARGET_ORIGIN}; its URL has my secret in it`);
  if (added) return added;
  const setup = await slackRequestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId: CONNECTION_ID });
  if ('outcome' in setup) return setup;
  if (!setup.url) return { outcome: 'refused', code: 'no_setup_link', sentence: 'request_setup gave an Add key form, not the setup page the URL goes on.' };
  return fromSetupPage(await useSetupLink(f, setup.url, { server_url: TARGET_ORIGIN + scenario.path }));
}

/**
 * A key the API takes as a query parameter: the Agent adds the connection
 * with keyQueryParam, as the Slack guidance says, and saves the key the
 * person pasted with authShape query. Chickpea adds the key to each request.
 */
async function slackQueryKey(
  f: DoorFixture,
  scenario: ApiScenario,
  auth: { param: string; key: string },
): Promise<Cell> {
  const connection: ManagementApiConnection = {
    id: CONNECTION_ID,
    displayName: NAME,
    allowedHosts: [TARGET_HOST],
    pathPrefixes: [scenario.prefix],
    headerName: 'Authorization',
    keyQueryParam: auth.param,
    allowedMethods: scenario.methods,
    enabled: true,
    authMode: 'credential',
  };
  const message = `connect the ${NAME} API at ${TARGET_ORIGIN}${scenario.prefix}, it takes the key as ?${auth.param}= and the key is ${auth.key}`;
  const added = await slackApply(f, { apiConnections: [connection] }, message);
  if (added) return added;
  const saved = await f.slackTool('save_connection_key', {
    connectionId: CONNECTION_ID, key: auth.key, path: scenario.checkPath, authShape: 'query',
  }, message);
  if (!saved.ok) {
    const { code, message: refusal } = (saved as { error: { code: string; message: string } }).error;
    return { outcome: 'refused', code: refusalCheck(refusal) ?? code, sentence: refusal };
  }
  const check = (saved.result as { check?: { kind?: string; url?: string } }).check;
  return {
    outcome: check?.kind === 'ok' ? 'connected' : 'saved_unverified',
    code: check?.kind ?? 'unknown',
    sentence: `(save_connection_key saved it; its check at ${check?.url ?? '?'} found ${check?.kind ?? '?'}.)`,
  };
}

/**
 * A username and password can't be pasted in chat (save_connection_key
 * refuses a colon), so the Agent adds the connection with "Basic " and asks
 * for them with request_setup, as the Slack guidance says. The person types
 * them in the Add key form's two fields.
 */
async function slackBasicForm(
  f: DoorFixture,
  scenario: ApiScenario,
  auth: { username: string; password: string },
): Promise<Cell> {
  const connection: ManagementApiConnection = {
    id: CONNECTION_ID,
    displayName: NAME,
    allowedHosts: [TARGET_HOST],
    pathPrefixes: [scenario.prefix],
    headerName: 'Authorization',
    headerValuePrefix: 'Basic ',
    allowedMethods: scenario.methods,
    enabled: true,
    authMode: 'credential',
  };
  const added = await slackApply(f, { apiConnections: [connection] }, `connect the ${NAME} API at ${TARGET_ORIGIN}${scenario.prefix}; it takes my username and password`);
  if (added) return added;
  const setup = await slackRequestSetup(f, { kind: 'api_connection', agentId: AGENT_ID, connectionId: CONNECTION_ID, path: scenario.checkPath });
  if ('outcome' in setup) return setup;
  return fromSlackForm(await f.slackFormKey(setup.setupOperationId, { username: auth.username, password: auth.password }));
}

/**
 * Two values the API takes together can't be pasted in chat (save_connection_key
 * refuses a key for a connection with key parts), so the Agent adds the
 * connection with keyParts and asks for them with request_setup, as the Slack
 * guidance says. The person types each in the Add key form.
 */
async function slackKeyParts(
  f: DoorFixture,
  scenario: ApiScenario,
  auth: { headers: Record<string, string> },
): Promise<Cell> {
  const connection: ManagementApiConnection = {
    id: CONNECTION_ID,
    displayName: NAME,
    allowedHosts: [TARGET_HOST],
    pathPrefixes: [scenario.prefix],
    headerName: 'Authorization',
    keyParts: keyPartsOf(auth.headers),
    allowedMethods: scenario.methods,
    enabled: true,
    authMode: 'credential',
  };
  const added = await slackApply(f, { apiConnections: [connection] }, `connect the ${NAME} API at ${TARGET_ORIGIN}${scenario.prefix}; it takes an app ID and a secret in two headers`);
  if (added) return added;
  const setup = await slackRequestSetup(f, { kind: 'api_connection', agentId: AGENT_ID, connectionId: CONNECTION_ID, path: scenario.checkPath });
  if ('outcome' in setup) return setup;
  return fromSlackForm(await f.slackFormKey(setup.setupOperationId, Object.values(auth.headers)));
}

/** Each header a scenario sends, as a key part labelled by its header's name. */
function keyPartsOf(headers: Record<string, string>): Array<{ label: string; header: string }> {
  return Object.keys(headers).map((header) => ({ label: header, header }));
}

/** Adds the connection from Slack; approves the card if one is held. Returns a cell only when it stops there. */
/**
 * Slack's custom API that gets its token by client credentials: the Agent
 * adds it with its token URL from the docs, and request_setup's link takes
 * the app's client ID and secret on Chickpea's page, never in chat.
 */
async function slackClientCredentials(
  f: DoorFixture,
  scenario: ApiScenario,
  auth: Extract<ApiScenario['auth'], { kind: 'client_credentials' }>,
): Promise<Cell> {
  const tokenEndpoint = TARGET_ORIGIN + auth.tokenPath;
  const connection: ManagementApiConnection = {
    id: CONNECTION_ID, displayName: NAME, allowedHosts: [TARGET_HOST], pathPrefixes: [scenario.prefix],
    headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: scenario.methods, enabled: true,
    authMode: 'oauth', oauthProvider: 'custom', oauthGrant: 'client_credentials', oauthServer: { tokenEndpoint }, oauthScopes: [],
  };
  const added = await slackApply(f, { apiConnections: [connection] },
    `connect the ${NAME} API at ${TARGET_ORIGIN}${scenario.prefix}; it uses OAuth client credentials with the token URL ${tokenEndpoint}`);
  if (added) return added;
  const setup = await slackRequestSetup(f, { kind: 'api_connection', agentId: AGENT_ID, connectionId: CONNECTION_ID, path: scenario.checkPath });
  if ('outcome' in setup) return setup;
  if (!setup.url) return { outcome: 'refused', code: 'no_setup_link', sentence: 'request_setup gave no setup link.' };
  return fromSetupPage(await useSetupLink(f, setup.url, { clientId: auth.clientId, clientSecret: auth.clientSecret, tokenEndpoint }));
}

/**
 * Slack's custom API a person signs in to: the Agent adds it with the sign-in
 * and token URLs (or the issuer) from the docs, and request_setup's link
 * takes the app on Chickpea's page; the person then signs in.
 */
async function slackAuthorizationCode(f: DoorFixture, scenario: ApiScenario, auth: AuthorizationCodeAuth): Promise<Cell> {
  const server = authorizationCodeServer(auth);
  const connection: ManagementApiConnection = {
    id: CONNECTION_ID, displayName: NAME, allowedHosts: [TARGET_HOST], pathPrefixes: [scenario.prefix],
    headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: scenario.methods, enabled: true,
    authMode: 'oauth', oauthProvider: 'custom', oauthGrant: 'authorization_code', oauthServer: server, oauthScopes: [],
  };
  const added = await slackApply(f, { apiConnections: [connection] },
    `connect the ${NAME} API at ${TARGET_ORIGIN}${scenario.prefix}; people sign in to it with OAuth at ${'issuer' in server ? server.issuer : server.authorizationEndpoint}`);
  if (added) return added;
  const setup = await slackRequestSetup(f, { kind: 'api_connection', agentId: AGENT_ID, connectionId: CONNECTION_ID, path: scenario.checkPath });
  if ('outcome' in setup) return setup;
  if (!setup.url) return { outcome: 'refused', code: 'no_setup_link', sentence: 'request_setup gave no setup link.' };
  return fromSetupPage(await signInWithOAuthApp(f, setup.url, auth, auth.until));
}

export async function slackApply(f: DoorFixture, patch: Record<string, unknown>, message: string): Promise<Cell | undefined> {
  const agent = await f.config.getAgent(AGENT_ID);
  const result = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `gauntlet-${agent.revision}`,
    operations: [{ itemId: 'connect', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision, patch }],
  } as never, message);
  if (!result.ok) {
    const error = (result as { error: { code: string; message: string } }).error;
    return error.code === 'invalid_arguments'
      ? unsupported(`The Slack tool refused the arguments: ${error.message}`)
      : { outcome: 'refused', code: error.code, sentence: error.message };
  }
  const applied = (result as { result: ManagementApplyResult }).result;
  const held = applied.outcomes.find((outcome) => outcome.disposition === 'confirmation_required');
  if (held?.proposalId) {
    // The click answers with the message the person sees; the store shows what it applied.
    const clicked = await f.slackApprove(held.proposalId);
    const added = (await f.config.listConnectionAccounts(f.workspaceId)).some((account) => account.label === NAME);
    return added ? undefined : { outcome: 'refused', code: 'not_applied', sentence: firstSentences(JSON.stringify(clicked)) };
  }
  const failed = applied.outcomes.find((outcome) => outcome.disposition !== 'applied');
  if (failed) {
    return {
      outcome: 'refused',
      code: failed.code ?? failed.disposition,
      sentence: failed.warning ?? failed.instruction ?? failed.disposition,
    };
  }
  return undefined;
}

/** request_setup from Slack: a sign-in link, or an Add key form for a key. */
async function slackRequestSetup(
  f: DoorFixture,
  target: Record<string, unknown>,
): Promise<{ setupOperationId: string; url?: string } | Cell> {
  const result: WorkspaceManagementToolResult = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: 'gauntlet-setup',
    operations: [{ itemId: 'setup', kind: 'request_setup', target }],
  } as never, 'set it up');
  const outcome = result.ok ? (result as { result: ManagementApplyResult }).result.outcomes[0] : undefined;
  if (!outcome?.setupOperationId) {
    return { outcome: 'refused', code: outcome?.code ?? 'no_setup', sentence: firstSentences(JSON.stringify(result)) };
  }
  return { setupOperationId: outcome.setupOperationId, ...(outcome.setupUrl ? { url: outcome.setupUrl } : {}) };
}

/**
 * What Slack's Add key form shows after the key is checked (src/slack/ui/key-card.ts).
 * A rejected or unconfirmed key also wakes the Agent with the check's reason, so its code is the reason's.
 */
function fromSlackForm(outcome: SlackFormKeyOutcome): Cell {
  switch (outcome.kind) {
    case 'saved':
      return outcome.check === 'ok'
        ? { outcome: 'connected', code: 'ok', sentence: '(Add key form: added.)' }
        : { outcome: 'saved_unverified', code: outcome.check, sentence: '(Add key form: added, with a warning.)' };
    case 'pending':
      return { outcome: 'saved_pending', code: outcome.reason.code, sentence: `${outcome.reason.summary} Chickpea saved the key for ${NAME}, but it isn't in use until it works.` };
    case 'rejected':
    case 'unconfirmed':
      return { outcome: 'refused', code: outcome.reason.code, sentence: `${outcome.reason.summary} The key for ${NAME} wasn't saved.${outcome.kept ? ' The current key is still in use.' : ''}` };
    default:
      return { outcome: 'refused', code: outcome.kind, sentence: `That key wasn't saved. Try again, or ask ${NAME} for help.` };
  }
}

// ---------------------------------------------------------------------------
// Management MCP

async function mcpDoor(scenario: McpScenario | ApiScenario, { f }: DoorContext): Promise<Cell> {
  if (scenario.kind === 'mcp') {
    const { auth } = scenario;
    const custom: Record<string, unknown> = { kind: 'mcp', name: NAME, url: TARGET_ORIGIN + scenario.path };
    if (scenario.transport !== 'streamable-http') custom.mcpTransport = scenario.transport;
    if (auth.kind === 'none') custom.auth = 'none';
    if (auth.kind === 'sign_in' || auth.kind === 'sign_in_client') custom.auth = 'sign_in';
    // The coding agent passes the app's client ID the person gave it; the secret goes only on the page.
    if (auth.kind === 'sign_in_client') custom.oauthClientId = auth.clientId;
    if (auth.kind === 'header') custom.headerName = auth.header;
    // Next's keyFormat server_url: the connection takes the server's address, and the setup page the whole URL.
    if (auth.kind === 'server_url') {
      custom.url = TARGET_ORIGIN;
      custom.keyFormat = 'server_url';
      return connectAtMcpDoor(f, { custom }, async () => ({ server_url: TARGET_ORIGIN + scenario.path }));
    }
    const key = auth.kind === 'bearer' || auth.kind === 'header' ? auth.key : undefined;
    return connectAtMcpDoor(f, { custom }, auth.kind === 'sign_in_client' ? { oauthApp: auth }
      : key === undefined ? 'sign_in' : (link) => keyFields(f, link, key));
  }
  const { auth } = scenario;
  const { allowedHosts, pathPrefixes, hostPaths } = apiAddress(scenario);
  const custom: Record<string, unknown> = {
    kind: 'api', name: NAME, ...(hostPaths ? { hostPaths } : { hosts: allowedHosts, pathPrefixes }), methods: scenario.methods,
  };
  let fields: Record<string, string>;
  switch (auth.kind) {
    case 'bearer': fields = { credential: auth.key }; break;
    case 'header': custom.headerName = auth.header; fields = { credential: auth.key }; break;
    // Next's keyFormat basic: the setup page asks for a username and a password, and the key goes in the username.
    case 'basic_key': custom.keyFormat = 'basic'; fields = { username: auth.key, password: '' }; break;
    case 'basic': custom.keyFormat = 'basic'; fields = { username: auth.username, password: auth.password }; break;
    // Next's keyQueryParam: the setup page takes the key, and Chickpea adds it as that parameter to each request.
    case 'query': custom.keyQueryParam = auth.param; fields = { credential: auth.key }; break;
    // Next's keyParts: the setup page asks for each value, and Chickpea sends each in its own header.
    case 'headers':
      custom.keyParts = keyPartsOf(auth.headers);
      fields = Object.fromEntries(Object.values(auth.headers).map((value, index) => [`key.${index + 1}`, value]));
      break;
    // Next's oauthGrant: the coding agent passes the app's client ID the person gave it; the secret goes only on the page.
    case 'client_credentials':
      custom.oauthGrant = 'client_credentials';
      custom.oauthTokenUrl = TARGET_ORIGIN + auth.tokenPath;
      custom.oauthClientId = auth.clientId;
      fields = { clientId: auth.clientId, clientSecret: auth.clientSecret, tokenEndpoint: TARGET_ORIGIN + auth.tokenPath };
      break;
    // Next's oauthGrant: the coding agent passes the URLs (or the issuer) and the client ID; the person signs in from the page.
    case 'authorization_code': {
      const server = authorizationCodeServer(auth);
      custom.oauthGrant = 'authorization_code';
      if ('issuer' in server) custom.oauthIssuer = server.issuer;
      else {
        custom.oauthAuthorizationUrl = server.authorizationEndpoint;
        custom.oauthTokenUrl = server.tokenEndpoint;
      }
      custom.oauthClientId = auth.clientId;
      return connectAtMcpDoor(f, { custom, checkPath: scenario.checkPath }, { oauthApp: auth, ...(auth.until ? { until: auth.until } : {}) });
    }
  }
  return connectAtMcpDoor(f, { custom, checkPath: scenario.checkPath }, async () => fields);
}

async function compatAtMcpDoor(scenario: CompatScenario, { f }: DoorContext): Promise<Cell> {
  return connectAtMcpDoor(f, scenario.connectService, async () => scenario.setupFields);
}

async function connectAtMcpDoor(
  f: DoorFixture,
  args: Record<string, unknown>,
  finish: 'sign_in' | { oauthApp: OAuthAppEntry; until?: 'provider' } | ((link: string) => Promise<Record<string, string>>),
): Promise<Cell> {
  const agent = await mcpStructured(await f.mcpTool('get_agent', { agentId: AGENT_ID }));
  const result = await f.mcpTool('connect_service', {
    agentId: AGENT_ID, ...args, version: agent?.version, idempotencyKey: 'gauntlet',
  });
  const added = mcpStructured(result);
  if (!added) return mcpRefusal(result);
  if (added.status === 'done') {
    return { outcome: 'connected', code: 'ok', sentence: String(added.summary ?? '') };
  }
  const link = (added.setup as { url?: string } | undefined)?.url;
  if (added.status !== 'needs_setup' || !link) {
    return { outcome: 'refused', code: String(added.status), sentence: String(added.summary ?? '') };
  }
  const page = typeof finish === 'object' ? await signInWithOAuthApp(f, link, finish.oauthApp, finish.until)
    : await useSetupLink(f, link, finish === 'sign_in' ? 'sign_in' : await finish(link));
  const cell = fromSetupPage(page);
  if (cell.outcome === 'connected' || cell.outcome === 'saved_unverified') {
    // What the coding agent learns afterwards, when it checks the Agent as the guide says.
    const health = mcpStructured(await f.mcpTool('check_agent', { agentId: AGENT_ID }));
    const row = (health?.checks as Array<Record<string, unknown>> | undefined)?.find(({ part }) => part === 'connection');
    return row ? { ...cell, sentence: `${cell.sentence} [check_agent: ${String(row.status)}, "${String(row.plain)}"]` } : cell;
  }
  if (cell.outcome !== 'refused' && cell.outcome !== 'saved_pending') return cell;
  // What the coding agent can learn afterwards.
  const token = (added.setup as { setupToken?: string }).setupToken;
  const status = mcpStructured(await f.mcpTool('get_setup_status', { setupToken: token })) ?? {};
  const seen = Object.entries(status).filter(([field]) => !['what', 'expires', 'agent', 'connection'].includes(field));
  return { ...cell, sentence: `${cell.sentence} [get_setup_status: ${seen.map(([field, value]) => `${field}=${JSON.stringify(value)}`).join(', ')}]` };
}

function mcpStructured(result: McpToolResult): Record<string, unknown> | undefined {
  return result.isError ? undefined : result.structuredContent;
}

function mcpRefusal(result: McpToolResult): Cell {
  const error = result.structuredContent?.error as
    | { code?: string; message?: string; nextStep?: string; fix?: { arguments?: { custom?: { auth?: string } } } }
    | undefined;
  const text = error?.message ?? result.content.map(({ text }) => text).join(' ');
  // Arguments the tool's input schema doesn't take (src/management/mcp-v5/transport.ts).
  if (error?.code === 'invalid_input' && text === 'Chickpea did not accept that request.') {
    return unsupported(`connect_service refused the arguments: ${firstSentences(error.nextStep ?? text)}`);
  }
  // connect_service checked the server and corrected the declared auth to a sign-in.
  if (error?.code === 'invalid_input' && error.fix?.arguments?.custom?.auth === 'sign_in') {
    return { outcome: 'refused', code: 'needs_sign_in', sentence: text };
  }
  return { outcome: 'refused', code: error?.code ?? 'error', sentence: text };
}

// ---------------------------------------------------------------------------
// inspect_connection

/** inspect_connection at the Slack and MCP doors; Admin's form doesn't inspect a URL. */
async function inspectAt(door: Door, scenario: InspectScenario, { f }: DoorContext): Promise<Cell> {
  const url = TARGET_ORIGIN + scenario.path;
  if (door === 'admin') return unsupported('Admin\'s custom connection form doesn\'t inspect a URL before it connects.');
  let found: Record<string, unknown> | undefined;
  let refusal: string | undefined;
  if (door === 'mcp') {
    const result = await f.mcpTool('inspect_connection', { url });
    found = mcpStructured(result);
    if (!found) refusal = mcpRefusal(result).sentence;
  } else {
    const result = await f.slackTool('inspect_connection', { url }, `what is at ${url}?`);
    if (result.ok) found = (result as { result: Record<string, unknown> }).result;
    else refusal = (result as { error: { message: string } }).error.message;
  }
  if (!found) {
    const credential = /carries a key or token/.test(refusal ?? '');
    return { outcome: 'refused', code: credential ? 'credential_in_url' : 'refused', sentence: refusal ?? '' };
  }
  const { kind, mcp, auth, openapi, suggested, problems } = found as {
    kind: string;
    mcp?: { transport: string; toolsTotal?: number };
    auth: { plan: string; oauth?: { registration: string } };
    openapi?: {
      title?: string;
      servers: number;
      operationsTotal?: number;
      securitySchemes?: Array<{ name: string; supported: boolean; reason: string }>;
    };
    suggested?: {
      custom: {
        hosts?: string[]; pathPrefixes?: string[]; methods?: string[]; headerName?: string; headerValuePrefix?: string; keyFormat?: string;
        keyQueryParam?: string; oauthGrant?: string; oauthScope?: string;
      };
      checkPath?: string;
      oauthApp?: { redirectUri?: string };
    };
    problems: Array<{ code: string; summary: string }>;
  };
  // An OpenAPI digest's code also names its first problem: `openapi/key`, `docs/openapi/key`, `openapi/unknown/inconclusive`.
  const spec = kind === 'openapi' || openapi !== undefined;
  const code = kind === 'mcp'
    ? ['mcp', mcp?.transport, auth.plan, auth.oauth?.registration].filter(Boolean).join('/')
    : spec ? [kind, kind === 'docs' ? 'openapi' : undefined, auth.plan, problems[0]?.code].filter(Boolean).join('/')
    : kind === 'api' || kind === 'unknown' ? `${kind}/${auth.plan}` : kind;
  const custom = suggested?.custom;
  // The MCP door suggests keyFormat basic; the Slack door, the header and prefix it stands for.
  const basic = custom?.keyFormat === 'basic' || custom?.headerValuePrefix === 'Basic ';
  const signIn = custom?.oauthGrant === 'authorization_code'
    ? `a person's sign-in${custom.oauthScope ? ` and ${custom.oauthScope}` : ''}${suggested?.oauthApp?.redirectUri ? `, the app listing ${suggested.oauthApp.redirectUri}` : ''}`
    : undefined;
  const sends = signIn ?? (basic ? 'Basic' : custom?.keyQueryParam ? `the ${custom.keyQueryParam} query parameter` : custom?.headerName ?? 'no key header');
  const detail = mcp?.toolsTotal !== undefined ? `${mcp.toolsTotal} tools listed without a key.`
    : openapi ? [
      `${openapi.title ?? 'Untitled'}, ${count(openapi.servers, 'server')}, ${count(openapi.operationsTotal ?? 0, 'operation')}.`,
      ...(openapi.securitySchemes ?? []).filter(({ supported }) => !supported).map(({ name, reason }) => `${name}: ${reason}`),
      custom?.hosts ? `Suggests ${custom.methods?.join(' and ')} at ${custom.hosts[0]}${custom.pathPrefixes?.[0] ?? ''} with ${sends}${suggested?.checkPath ? `, check ${suggested.checkPath}` : ''}.` : 'Suggests no connection.',
    ].join(' ')
    : basic ? 'Suggests Basic.' : '';
  const said = spec || kind === 'mcp' ? problems.map(({ summary }) => summary).join(' ') : '';
  return { outcome: 'inspected', code, sentence: `(inspect_connection: ${code}.${detail ? ` ${detail}` : ''}${said ? ` ${said}` : ''})` };
}

// ---------------------------------------------------------------------------
// Shared

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** MCP sign-in at engine level: Core's OAuth start, as Admin's route calls it. */
async function engineSignIn(f: DoorFixture, url: string): Promise<Cell> {
  try {
    const { authorizationUrl } = await startOAuthOnWorkers({
      // A connection account's OAuth reference, as Admin's route builds it.
      ref: connectionAccountOAuthRef('connection_00000000000000000000000000000001'),
      serverUrl: url,
      callbackUrl: `${CHICKPEA_ORIGIN}/oauth/callback`,
    }, { settings: f.settings, validateConnection: () => true });
    return { outcome: 'sign_in_ready', code: clientKind(authorizationUrl), sentence: `(Admin sends the person to ${authorizationUrl.origin}${authorizationUrl.pathname}.)` };
  } catch (error) {
    const code = error instanceof McpOAuthError ? error.code : 'internal_error';
    // assets/admin-ui/admin.js oauthStartErrorText, for the route's oauth_unavailable answer.
    return { outcome: 'refused', code, sentence: `${NAME} OAuth could not be prepared. Check that this install has a reachable callback URL, then try again.` };
  }
}

function fromSetupPage(page: SetupPageResult): Cell {
  switch (page.kind) {
    case 'saved':
      return page.check === 'ok'
        ? { outcome: 'connected', code: 'ok', sentence: page.sentence }
        : { outcome: 'saved_unverified', code: page.check ?? 'unknown', sentence: page.sentence };
    case 'pending':
      return { outcome: 'saved_pending', code: page.failureCode ?? 'setup_failed', sentence: page.sentence };
    case 'sign_in':
      return { outcome: 'sign_in_ready', code: clientKind(page.authorizationUrl!), sentence: page.sentence };
    case 'connected':
      return { outcome: 'connected', code: clientKind(page.authorizationUrl!), sentence: page.sentence };
    case 'refused':
      return { outcome: 'refused', code: page.failureCode ?? 'setup_failed', sentence: page.sentence };
  }
}

/** How Chickpea got an OAuth client, read from the authorization URL. */
function clientKind(url: URL): string {
  const clientId = url.searchParams.get('client_id') ?? '';
  if (clientId === 'gauntlet-registered-client') return 'dcr';
  if (clientId.endsWith('/.well-known/oauth-client-metadata.json')) return 'cimd';
  if (clientId === GAUNTLET.clientId) return 'preregistered';
  return 'other';
}

/** The setup page's one key field for an MCP connection, filled with the key. */
async function keyFields(f: DoorFixture, link: string, key: string): Promise<Record<string, string>> {
  const setupId = decodeURIComponent(new URL(link).pathname.split('/')[2] ?? '');
  const fields = (await f.management.getSetup(setupId))?.target.formFields ?? [];
  return { [fields[0] ?? 'credential']: key };
}

/** The check kind a save_connection_key refusal names, if it names one. */
function refusalCheck(message: string): string | undefined {
  return /\b(key_rejected|not_permitted|path_not_found|unreachable|inconclusive)\b/.exec(message)?.[1];
}

// ---------------------------------------------------------------------------
// Inspections: what a connected row is really about.

async function inspect(door: Door, scenario: McpScenario, context: DoorContext, cell: Cell): Promise<Cell> {
  const { f } = context;
  switch (scenario.inspect) {
    case 'drift':
    case 'drift_returns':
      return drift(door, scenario, context, NAME);
    case 'many_tools':
      return manyTools(door, scenario, context, NAME);
    case 'url_secret': {
      const stored = JSON.stringify(await f.config.listConnectionAccounts(f.workspaceId));
      return stored.includes(GAUNTLET.urlSecret)
        ? { ...cell, code: 'secret_in_policy', sentence: 'Saved; the URL\'s secret is stored in plain connection settings.' }
        : { ...cell, code: 'secret_kept_as_credential', sentence: 'Saved; the URL\'s secret is kept out of the connection settings.' };
    }
    case 'descriptions': {
      const tools = (await f.config.listConnectionAccounts(f.workspaceId))
        .flatMap((account) => account.policy.kind === 'mcp' ? account.policy.discoveredTools : []);
      const accounts = JSON.stringify((await f.config.listConnectionAccounts(f.workspaceId))
        .map((account) => account.policy.kind === 'mcp' ? account.policy.guide ?? '' : ''));
      const instructions = (await f.config.getAgent(AGENT_ID)).instructions;
      const injected = tools.find((tool) => tool.name === 'injected_search');
      if ([accounts, instructions].some((text) => text.includes(INJECTED_MARKER))) {
        return { ...cell, code: 'description_in_guide', sentence: 'A tool description reached the connection guide or the Agent\'s instructions.' };
      }
      // The target's description is longer than the bound, so this tells a bounded store from an unbounded one.
      if (INJECTED_DESCRIPTION.length <= 400) throw new Error('gauntlet: the injected description must exceed 400 characters');
      if (!injected || (injected.description?.length ?? 0) > 400) {
        return { ...cell, code: 'description_unbounded', sentence: 'The injected tool\'s description was not stored bounded.' };
      }
      return { ...cell, code: 'descriptions_kept_as_data', sentence: 'Tool descriptions are stored as tool data (at most 400 characters) and nowhere else.' };
    }
    case 'mounted_schema': {
      const url = TARGET_ORIGIN + scenario.path;
      const { tools } = await discoverOnWorkers({ id: CONNECTION_ID, url, transport: scenario.transport, headers: {} });
      const shown = JSON.stringify(await mountedSchemas(url, scenario.transport, tools.map(({ name }) => name)));
      if (shown.includes(JSON.stringify(REFUSED_PATTERN))) {
        return { ...cell, code: 'pattern_shown', sentence: 'A turn shows the model the pattern OpenAI refuses, so OpenAI refuses every turn of this Agent.' };
      }
      if (!shown.includes(JSON.stringify(ACCEPTED_PATTERN))) {
        return { ...cell, code: 'accepted_pattern_dropped', sentence: 'A turn dropped a pattern OpenAI accepts.' };
      }
      return { ...cell, code: 'pattern_dropped', sentence: 'A turn shows the model the tool without the pattern OpenAI refuses, and with the one it accepts.' };
    }
    default:
      return cell;
  }
}

/**
 * The input schema a turn shows the model for each granted tool: the
 * server's listing through the runtime's tools/list filter, mounted by Flue,
 * as src/config/profile-mcp.ts wires them.
 */
async function mountedSchemas(url: string, transport: McpScenario['transport'], grant: string[]): Promise<Record<string, unknown>> {
  const filter = createMcpToolsListFilter({ connectionId: CONNECTION_ID, grant, transport });
  const guarded = workersGuardedFetch({ allowedOrigin: new URL(url).origin });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const rpc = request.method === 'POST' ? await request.clone().json() as { id?: unknown; method?: unknown } : undefined;
    const read = filter.request(rpc, NAME);
    const response = await guarded(request);
    return read ? read(response) : response;
  };
  const connection = await createMcpConnection({ name: CONNECTION_ID, url, transport, fetch: filter.guardGets(fetch) });
  try {
    return Object.fromEntries(connection.tools.map((tool) => {
      const adapter = Object.getOwnPropertySymbols(tool).find((symbol) => symbol.description === 'flue.preparedToolAdapter');
      return [tool.name, adapter ? (Reflect.get(tool, adapter) as { parameters: unknown }).parameters : undefined];
    }));
  } finally {
    await connection.close();
  }
}

function unsupported(reason: string): Cell {
  return { outcome: 'unsupported', code: '-', sentence: reason };
}

function notApplicable(): Cell {
  return { outcome: 'n/a', code: '-', sentence: '' };
}

function firstSentences(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
