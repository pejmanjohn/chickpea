/**
 * What the runner drives Core through: a network seam that routes the
 * platform fetch to the in-process target, and one fixture per scenario with
 * Core's stores, management service, Slack and MCP doors, and setup page.
 *
 * Seam: Core runs its Workers network lane (the one Chickpea Cloud runs).
 * API checks get `cloudflare: true`, so the egress scope resolves DNS over
 * HTTPS; the MCP guard runs with `cloudflare: true`, so it skips Node's DNS
 * pinning; OAuth gets `fetchFn`. Every guard still runs. Only the platform
 * fetch underneath is replaced: DoH answers a public address and the target's
 * origin is answered by the Hono app. Anything else is refused.
 */
import { createMcpHandler } from '@modelcontextprotocol/server';

import { Hono } from 'hono';

import { createAdminRoutes } from '../../src/admin/routes.ts';
import type { McpAuthenticatedPrincipal } from '../../src/auth/mcp-oauth-routes.ts';
import type { AuthPrincipal } from '../../src/auth/types.ts';
import { discoverMcpTools } from '../../src/config/mcp-test.ts';
import { inspectConnectionUrl } from '../../src/connections/inspect.ts';
import { completeMcpOAuthAuthorization, resolveMcpOAuthAccessToken, startMcpOAuthAuthorization } from '../../src/config/mcp-oauth.ts';
import { createMcpGuardedFetch, type McpGuardedFetchOptions } from '../../src/config/mcp-url.ts';
import {
  discoverOpenMcpServer,
  listManagedMcpTools,
  saveManagedConnectionKey,
  testManagedConnection,
  tryManagedConnection,
} from '../../src/management/discovery.ts';
import { createWorkspaceManagementMcpServer } from '../../src/management/mcp.ts';
import type { McpSurface } from '../../src/management/mcp-v5/surface.ts';
import { checkSavedKey } from '../../src/management/saved-key-check.ts';
import { createManagementSetupRoutes } from '../../src/management/setup-routes.ts';
import { executeHostSlackManagementApproval } from '../../src/management/slack-approval.ts';
import { keyPartsLayout } from '../../src/connections/key-parts.ts';
import type { BasicFields } from '../../src/connections/key-sending.ts';
import { saveSlackFormKey, type SlackFormKeyOutcome } from '../../src/management/slack-key-save.ts';
import { invokeSlackWorkspaceManagementTool, type SlackManagementSignal } from '../../src/management/slack-tools.ts';
import type { WorkspaceManagementToolArguments, WorkspaceManagementToolName, WorkspaceManagementToolResult } from '../../src/management/tool-adapter.ts';
import type { ManagementActorContext } from '../../src/management/types.ts';
import type { NormalizedSlackTurn } from '../../src/slack/types.ts';
import type { AgentSnapshotStore } from '../../src/config/snapshot-store.ts';
import { createFixtureAgent, createManagementAdapterFixture } from '../../tests/helpers/management-adapter-fixture.ts';
import type { GauntletTarget } from './target/app.ts';

/**
 * Where the target answers: in process at a public-looking origin, or, with
 * GAUNTLET_TARGET set to a deployed target's URL, over the real network.
 */
const LIVE_TARGET = process.env.GAUNTLET_TARGET;
export const TARGET_ORIGIN = LIVE_TARGET ? new URL(LIVE_TARGET).origin : 'https://gauntlet.chickpea-qa.example';
export const TARGET_IS_LIVE = LIVE_TARGET !== undefined;
export const TARGET_HOST = new URL(TARGET_ORIGIN).host;
/**
 * A second host for one key that goes to two hosts, each with its own paths.
 * In process it reaches the same target app. A deployed target has one host,
 * so a live run never reads it.
 */
export const SECOND_TARGET_ORIGIN = 'https://uploads.gauntlet.chickpea-qa.example';
export const SECOND_TARGET_HOST = new URL(SECOND_TARGET_ORIGIN).host;
/** Where Chickpea's own pages answer, so OAuth callbacks are https. */
export const CHICKPEA_ORIGIN = 'https://chickpea.gauntlet-host.example';
const PUBLIC_ADDRESS = '93.184.216.34';
export const AGENT_ID = 'agent_gauntlet';

/** Core's MCP guard on its Workers lane: URL, origin and redirect checks, no Node DNS pinning. */
export const workersGuardedFetch = (options: McpGuardedFetchOptions = {}): typeof fetch =>
  createMcpGuardedFetch({ ...options, cloudflare: true });

/** MCP discovery exactly as Core runs it, on the Workers lane. */
export const discoverOnWorkers: typeof discoverMcpTools = (input) =>
  discoverMcpTools(input, undefined, workersGuardedFetch);

/** OAuth start exactly as Core runs it, with the platform fetch passed in. */
export const startOAuthOnWorkers: typeof startMcpOAuthAuthorization = (input, dependencies) =>
  startMcpOAuthAuthorization(input, { ...dependencies, fetchFn: (request, init) => globalThis.fetch(request, init) });

/** The code exchange after a sign-in, and the token it stored, likewise. */
const completeOAuthOnWorkers: typeof completeMcpOAuthAuthorization = (input, dependencies) =>
  completeMcpOAuthAuthorization(input, { ...dependencies, fetchFn: (request, init) => globalThis.fetch(request, init) });
const resolveOAuthOnWorkers: typeof resolveMcpOAuthAccessToken = (input, dependencies) =>
  resolveMcpOAuthAccessToken(input, { ...dependencies, fetchFn: (request, init) => globalThis.fetch(request, init) });

/** Run with the platform fetch routed to the in-process target; a live target uses the real network. */
export async function withTargetNetwork<T>(target: GauntletTarget, run: () => Promise<T>): Promise<T> {
  if (TARGET_IS_LIVE) return run();
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.startsWith('https://cloudflare-dns.com/dns-query')) {
      const type = new URL(request.url).searchParams.get('type');
      return Response.json({ Status: 0, Answer: type === 'A' ? [{ type: 1, data: PUBLIC_ADDRESS }] : [] });
    }
    const { origin } = new URL(request.url);
    if (origin === TARGET_ORIGIN || origin === SECOND_TARGET_ORIGIN) return target.app.fetch(request);
    throw new TypeError(`gauntlet: no network outside the target (${new URL(request.url).origin})`);
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = previous;
  }
}

export type DoorFixture = Awaited<ReturnType<typeof createDoorFixture>>;

/** One workspace with one Agent, its management service, and the three doors' entry points. */
export async function createDoorFixture(suffix: string) {
  const f = await createManagementAdapterFixture(`gauntlet-${suffix}`, ({ config, settings }) => ({
    setupBaseUrl: CHICKPEA_ORIGIN,
    // As the live service has it, for what a connection keeps in settings, such as an OAuth app's client ID.
    settings,
    discoverMcpServer: (server) => discoverOpenMcpServer({ server, createGuardedFetch: workersGuardedFetch }),
    saveConnectionKey: (input) => saveManagedConnectionKey({
      ...input, config, settings, connectionCheck: { cloudflare: true, discoverMcp: discoverOnWorkers },
    }),
    tryConnection: (input) => tryManagedConnection({
      ...input, config, settings, identity: f.identity, connectionCheck: { cloudflare: true, discoverMcp: discoverOnWorkers },
    }),
    testConnection: (input) => testManagedConnection({
      ...input, failedRenewal: 'report', config, settings, identity: f.identity, createGuardedFetch: workersGuardedFetch, connectionCheck: { cloudflare: true },
    }),
    listConnectionTools: (input) => listManagedMcpTools({
      ...input, config, settings, identity: f.identity, createGuardedFetch: workersGuardedFetch, connectionCheck: { cloudflare: true },
    }),
    inspectConnection: (input) => inspectConnectionUrl(input.url, { ...input, createGuardedFetch: workersGuardedFetch }),
    checkSavedConnectionKey: (input) => checkSavedKey(input, { settings, connectionCheck: { cloudflare: true }, discoverMcp: discoverOnWorkers }),
    // A fresh workspace per row, so its window always has looks left.
    takeConnectionInspection: async () => 29,
  }));
  const agent = await createFixtureAgent(f, AGENT_ID);
  await f.config.ensureWorkspaceInstallation({
    workspaceId: f.owner.binding.slackTeamId!, transportMode: 'direct', defaultAgentId: AGENT_ID,
  });
  const workspaceId = f.owner.binding.slackTeamId!;
  let turn = 0;

  /** A management MCP tool, called as a plugin client calls it; `surface` picks the frozen one. */
  const mcpTool = async (name: string, args: Record<string, unknown>, surface?: McpSurface): Promise<McpToolResult> => {
    const principal: McpAuthenticatedPrincipal = {
      betterAuthUserId: f.owner.binding.betterAuthUserId ?? 'ba_owner',
      userId: f.owner.user.id,
      membershipId: f.owner.membership.id,
      organizationId: f.owner.membership.organizationId,
      role: 'owner',
      clientId: 'connection-gauntlet',
    };
    const handler = createMcpHandler(
      () => createWorkspaceManagementMcpServer({ principal, service: f.service, baseUrl: CHICKPEA_ORIGIN, ...(surface ? { surface } : {}) }),
      { legacy: 'stateless' },
    );
    const response = await handler.fetch(new Request(`${CHICKPEA_ORIGIN}/mcp`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }));
    const body = await response.text();
    const json = body.trimStart().startsWith('{')
      ? body
      : body.split('\n').find((line) => line.startsWith('data: '))?.slice('data: '.length) ?? '{}';
    const parsed = JSON.parse(json) as { result?: McpToolResult; error?: { message: string } };
    if (!parsed.result) return { isError: true, content: [{ type: 'text', text: parsed.error?.message ?? body }] };
    return parsed.result;
  };

  /** The owner's actor context in a DM with the Agent, as the Slack host resolves it. */
  const slackContext = (requestText: string): ManagementActorContext => ({
    userId: f.owner.user.id,
    membershipId: f.owner.membership.id,
    organizationId: f.owner.membership.organizationId,
    actingAgentId: AGENT_ID,
    origin: {
      kind: 'slack',
      workspaceId,
      channelId: 'D_GAUNTLET',
      threadTs: '700.1',
      messageTs: `700.${turn + 1}`,
      requestText,
      conversationKind: 'im',
      agentId: AGENT_ID,
    },
  });

  /** One Slack message from the owner to the Agent, then the management tool it led to. */
  const slackTool = async <TName extends WorkspaceManagementToolName>(
    name: TName,
    args: WorkspaceManagementToolArguments[TName],
    requesterText: string,
  ): Promise<WorkspaceManagementToolResult> => {
    turn += 1;
    const signal: SlackManagementSignal = {
      agentId: AGENT_ID,
      workspaceId,
      channelId: 'D_GAUNTLET',
      threadTs: '700.1',
      conversationKind: 'im',
      slackUserId: f.owner.binding.slackUserId,
      eventId: `Ev_GAUNTLET_${turn}`,
      messageTs: `700.${turn + 1}`,
      turnJobId: `turn_GAUNTLET_${turn}`,
      requesterText,
    };
    return invokeSlackWorkspaceManagementTool({ signal, identity: f.identity, service: f.service, name, args });
  };

  const ownerPrincipal: AuthPrincipal = {
    userId: f.owner.user.id,
    membershipId: f.owner.membership.id,
    organizationId: f.owner.membership.organizationId,
    role: f.owner.membership.role,
    authenticatorKind: 'better_auth',
    credentialId: `session_${f.owner.membership.id}`,
    correlationId: 'connection-gauntlet',
    machine: false,
  };

  /** Chickpea's setup page, with the owner signed in. */
  const setupPage = (now: number) => createManagementSetupRoutes({
    management: f.management,
    config: f.config,
    settings: f.settings,
    identity: f.identity,
    now: () => now,
    authenticatePrincipal: async () => ownerPrincipal,
    deliverReceipt: async () => ({ deliveryRef: 'slack:receipt' }),
    connectionCheck: { cloudflare: true },
    tokenFetch: (request, init) => globalThis.fetch(request, init),
    discoverMcp: discoverOnWorkers,
    identifyMcp: async () => undefined as never,
    startMcpOAuth: startOAuthOnWorkers,
    completeMcpOAuth: completeOAuthOnWorkers,
    resolveMcpOAuthToken: resolveOAuthOnWorkers,
  });

  /** The owner's Approve click on a held change, as the Slack host applies it. */
  const slackApprove = async (proposalId: string) => {
    turn += 1;
    const click: NormalizedSlackTurn = {
      workspaceId, channelId: 'D_GAUNTLET', threadTs: '700.1', channelType: 'im',
      eventId: `Ev_GAUNTLET_${turn}`, messageTs: `700.${turn + 1}`,
      text: 'Approved.', userId: f.owner.binding.slackUserId,
      source: 'dm_message', contextMode: 'dm_history',
      uiResponse: { surfaceId: 'surface_approval', namespace: 'host', kind: 'approval', choice: 0 },
    };
    return executeHostSlackManagementApproval({
      turn: click,
      assignment: { workspaceId, channelId: 'D_GAUNTLET', agentId: AGENT_ID, runtimeContract: 'chickpea-v1', agent: await f.config.getAgent(AGENT_ID) },
      turnJobId: `turn_GAUNTLET_${turn}`,
      proposalId,
      dependencies: { identity: f.identity, config: f.config, management: f.management, service: f.service },
    });
  };

  /** The owner enters a key in Slack's Add key form for a setup. */
  const slackFormKey = async (setupOperationId: string, key: string | BasicFields | readonly string[]): Promise<SlackFormKeyOutcome> => {
    const setup = await f.management.getSetup(setupOperationId);
    // Values for key parts: the form opens now, so it shows the connection's parts as they are.
    const account = Array.isArray(key)
      ? (await f.config.listConnectionAccounts(workspaceId)).find(({ id }) => id === setup?.target.connectionId)
      : undefined;
    const layout = account && account.policy.kind !== 'managed' ? keyPartsLayout(account.policy) ?? '' : '';
    return saveSlackFormKey({
      setupOperationId,
      slackUserId: f.owner.binding.slackUserId,
      key: isKeyParts(key) ? { values: key, layout } : key,
      stores: { management: f.management, config: f.config, settings: f.settings, identity: f.identity, usage: undefined as never },
      options: { connectionCheck: { cloudflare: true }, discoverMcp: discoverOnWorkers, identifyMcp: async () => undefined as never },
      now: () => setup?.createdAt ?? Date.now(),
    });
  };

  /** Admin's own routes, with the owner signed in, as the Admin page calls them. */
  const adminRoutes = new Hono();
  adminRoutes.route('/', createAdminRoutes({
    store: f.config,
    settings: f.settings,
    management: f.management,
    snapshots: { listLiveRootsByAgent: async () => [] } as unknown as AgentSnapshotStore,
    identity: new Proxy(f.identity, {
      get(target, property, receiver) {
        // Admin takes a mutation only from its own origin.
        if (property === 'getOrganization') {
          return async () => {
            const organization = await target.getOrganization();
            return organization && { ...organization, canonicalAdminOrigin: CHICKPEA_ORIGIN };
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    authService: { authenticateRequest: async () => ownerPrincipal },
    connectionCheck: { cloudflare: true },
    discoverMcp: discoverOnWorkers,
    identifyMcp: async () => undefined,
    startMcpOAuth: startOAuthOnWorkers,
    completeMcpOAuth: completeOAuthOnWorkers,
    resolveMcpOAuthToken: resolveOAuthOnWorkers,
  }));
  const admin = async (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const response = await adminRoutes.request(`${CHICKPEA_ORIGIN}${path}`, {
      method,
      headers: { 'content-type': 'application/json', origin: CHICKPEA_ORIGIN, 'sec-fetch-site': 'same-origin' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  return { ...f, agent, workspaceId, mcpTool, slackTool, slackApprove, slackFormKey, slackContext, setupPage, ownerPrincipal, admin };
}

export interface McpToolResult {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown> & { error?: Record<string, unknown> };
  isError?: boolean;
}

/** What the person met on the setup page. */
export interface SetupPageResult {
  /**
   * Saved, saved but not in use (its check did not answer 2xx), refused on
   * the page, handed to a sign-in, or signed in and connected.
   */
  kind: 'saved' | 'pending' | 'refused' | 'sign_in' | 'connected';
  /** The check the page reported for a saved key, from its redirect. */
  check?: string;
  /** The setup's stored failure code. */
  failureCode?: string;
  /** Where the sign-in went. */
  authorizationUrl?: URL;
  sentence: string;
  /** The page's warnings after a save, such as tools the first listing didn't reach. */
  warnings?: string[];
}

/** An OAuth app the person registered with the service: what they type on the setup page. */
export interface OAuthAppEntry {
  clientId: string;
  clientSecret: string;
}

/**
 * Open a setup link as the person who asked for it, then either enter the
 * fields (a key) or press Continue (a sign-in), and read the page that follows.
 */
export async function useSetupLink(
  f: DoorFixture,
  link: string,
  fields: Record<string, string> | 'sign_in',
): Promise<SetupPageResult> {
  const url = new URL(link);
  const setupId = decodeURIComponent(url.pathname.split('/')[2] ?? '');
  const capability = url.hash.slice('#setup='.length);
  const setup = await f.management.getSetup(setupId);
  if (!setup) throw new Error(`gauntlet: no setup ${setupId}`);
  const app = f.setupPage(setup.createdAt);
  const claimed = await app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/exchange`, {
    method: 'POST',
    headers: { origin: CHICKPEA_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ capability }),
  });
  if (claimed.status !== 200) throw new Error(`gauntlet: setup claim ${claimed.status}: ${await claimed.text()}`);
  const cookie = claimed.headers.get('set-cookie') ?? '';
  // A browser posts the page's hidden fields too, such as the key parts' layout.
  const page = fields === 'sign_in' ? '' : await (await app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}`, { headers: { cookie } })).text();
  const hidden = Object.fromEntries([...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(([, name, value]) => [name!, value!]));
  const form = fields === 'sign_in' ? {} : { ...hidden, ...fields };
  const posted = await app.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/${fields === 'sign_in' ? 'authorize' : 'complete'}`, {
    method: 'POST',
    headers: { origin: CHICKPEA_ORIGIN, cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  const failureCode = (await f.management.getSetup(setupId))?.failureCode ?? undefined;
  if (posted.status === 303) {
    const location = new URL(posted.headers.get('location') ?? '', CHICKPEA_ORIGIN);
    const page = await (await app.request(location.href, { headers: { cookie } })).text();
    const check = location.searchParams.get('check') ?? 'ok';
    const warnings = [...page.matchAll(/<p class="warning">([\s\S]*?)<\/p>/g)].map(([, text]) => pageText(text!));
    return { kind: 'saved', check, sentence: pageSentence(page), ...warnings.length ? { warnings } : {} };
  }
  const html = await posted.text();
  const departure = /href="(https:[^"]+)"/.exec(html.replaceAll('&amp;', '&'));
  if (posted.status === 200 && fields === 'sign_in' && departure?.[1]) {
    return { kind: 'sign_in', authorizationUrl: new URL(departure[1]), sentence: pageSentence(html) };
  }
  // src/management/setup-routes.ts KEY_SAVED_NOT_IN_USE: the key is saved, and the page says why it isn't in use.
  const pending = html.includes('Chickpea saved this key, but it isn&#39;t in use yet.');
  return { kind: pending ? 'pending' : 'refused', ...(failureCode ? { failureCode } : {}), sentence: pageSentence(html) };
}

/**
 * A sign-in with the person's OAuth app, as they meet it: the page asks for
 * the app at once, or after Continue when the server turns out to need one.
 * They copy the client ID and secret from where they registered the app,
 * keep the authorization server the page shows, and continue. The provider
 * sends them back to Chickpea's callback with a code.
 */
export async function signInWithOAuthApp(
  f: DoorFixture,
  link: string,
  app: OAuthAppEntry,
  /** `provider`: stop where the service's sign-in starts, with what the page said before the secret was typed. */
  until?: 'provider',
): Promise<SetupPageResult> {
  const url = new URL(link);
  const setupId = decodeURIComponent(url.pathname.split('/')[2] ?? '');
  const setup = await f.management.getSetup(setupId);
  if (!setup) throw new Error(`gauntlet: no setup ${setupId}`);
  const pageApp = f.setupPage(setup.createdAt);
  const claimed = await pageApp.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/exchange`, {
    method: 'POST',
    headers: { origin: CHICKPEA_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ capability: url.hash.slice('#setup='.length) }),
  });
  if (claimed.status !== 200) throw new Error(`gauntlet: setup claim ${claimed.status}: ${await claimed.text()}`);
  const cookie = claimed.headers.get('set-cookie') ?? '';
  const post = (form: Record<string, string>) => pageApp.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/authorize`, {
    method: 'POST',
    headers: { origin: CHICKPEA_ORIGIN, cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  const refused = async (html: string): Promise<SetupPageResult> => {
    const failureCode = (await f.management.getSetup(setupId))?.failureCode ?? undefined;
    return { kind: 'refused', ...(failureCode ? { failureCode } : {}), sentence: pageSentence(html) };
  };
  let html = await (await pageApp.request(`${CHICKPEA_ORIGIN}/setup/${setupId}`, { headers: { cookie } })).text();
  if (!html.includes('name="clientId"')) html = await (await post({})).text();
  if (!html.includes('name="clientId"')) return refused(html);
  const issuer = /name="issuer" value="([^"]*)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');
  // A custom API's page confirms where the person signs in and where the secret goes, as hidden fields its form sends.
  const confirmed = Object.fromEntries([...html.matchAll(/<input type="hidden" name="(authorizationEndpoint|tokenEndpoint)" value="([^"]*)">/g)]
    .map(([, name, value]) => [name!, value!.replaceAll('&amp;', '&')]));
  const posted = await post({ clientId: app.clientId, clientSecret: app.clientSecret, ...(issuer ? { issuer } : {}), ...confirmed });
  if (until === 'provider') {
    const departure = await posted.text();
    const authorization = /href="(https:[^"]+)"/.exec(departure.replaceAll('&amp;', '&'))?.[1];
    if (posted.status !== 200 || !authorization) return refused(departure);
    const warning = /<p class="warning">([\s\S]*?)<\/p>/.exec(html)?.[1];
    return { kind: 'sign_in', authorizationUrl: new URL(authorization), sentence: warning ? pageText(warning) : pageSentence(departure) };
  }
  return throughProvider(pageApp, cookie, posted, refused);
}

/**
 * A sign-in the person finishes: Continue on the setup page, then the
 * provider signs them in and sends them back to Chickpea's callback.
 */
export async function signInThrough(f: DoorFixture, link: string): Promise<SetupPageResult> {
  const url = new URL(link);
  const setupId = decodeURIComponent(url.pathname.split('/')[2] ?? '');
  const setup = await f.management.getSetup(setupId);
  if (!setup) throw new Error(`gauntlet: no setup ${setupId}`);
  const pageApp = f.setupPage(setup.createdAt);
  const claimed = await pageApp.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/exchange`, {
    method: 'POST',
    headers: { origin: CHICKPEA_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ capability: url.hash.slice('#setup='.length) }),
  });
  if (claimed.status !== 200) throw new Error(`gauntlet: setup claim ${claimed.status}: ${await claimed.text()}`);
  const cookie = claimed.headers.get('set-cookie') ?? '';
  const posted = await pageApp.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/authorize`, {
    method: 'POST',
    headers: { origin: CHICKPEA_ORIGIN, cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: '',
  });
  return throughProvider(pageApp, cookie, posted, async (html) => {
    const failureCode = (await f.management.getSetup(setupId))?.failureCode ?? undefined;
    return { kind: 'refused', ...(failureCode ? { failureCode } : {}), sentence: pageSentence(html) };
  });
}

/**
 * A sign-in the person declines at the provider, which sends them back to
 * Chickpea's callback with RFC 6749's access_denied instead of a code.
 */
export async function declineThrough(f: DoorFixture, link: string): Promise<SetupPageResult> {
  const url = new URL(link);
  const setupId = decodeURIComponent(url.pathname.split('/')[2] ?? '');
  const setup = await f.management.getSetup(setupId);
  if (!setup) throw new Error(`gauntlet: no setup ${setupId}`);
  const pageApp = f.setupPage(setup.createdAt);
  const claimed = await pageApp.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/exchange`, {
    method: 'POST',
    headers: { origin: CHICKPEA_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ capability: url.hash.slice('#setup='.length) }),
  });
  if (claimed.status !== 200) throw new Error(`gauntlet: setup claim ${claimed.status}: ${await claimed.text()}`);
  const cookie = claimed.headers.get('set-cookie') ?? '';
  const posted = await pageApp.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/authorize`, {
    method: 'POST',
    headers: { origin: CHICKPEA_ORIGIN, cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: '',
  });
  const authorization = /href="(https:[^"]+)"/.exec((await posted.text()).replaceAll('&amp;', '&'))?.[1];
  if (posted.status !== 200 || !authorization) return { kind: 'refused', sentence: '(The page did not depart to the provider.)' };
  const authorizationUrl = new URL(authorization);
  const callback = new URL(authorizationUrl.searchParams.get('redirect_uri') ?? '');
  callback.searchParams.set('error', 'access_denied');
  callback.searchParams.set('state', authorizationUrl.searchParams.get('state') ?? '');
  const returned = await pageApp.request(callback.href, { headers: { cookie } });
  const landing = new URL(returned.headers.get('location') ?? '', CHICKPEA_ORIGIN);
  const page = await (await pageApp.request(landing.href, { headers: { cookie } })).text();
  return { kind: 'refused', authorizationUrl, sentence: pageSentence(page) };
}

/** From the page that departs to the provider: the provider signs the person in, and Chickpea's callback lands them. */
async function throughProvider(
  pageApp: ReturnType<DoorFixture['setupPage']>,
  cookie: string,
  posted: Response,
  refused: (html: string) => Promise<SetupPageResult>,
): Promise<SetupPageResult> {
  const departure = await posted.text();
  const authorization = /href="(https:[^"]+)"/.exec(departure.replaceAll('&amp;', '&'))?.[1];
  if (posted.status !== 200 || !authorization) return refused(departure);
  const authorizationUrl = new URL(authorization);
  // The provider: the person signs in and it redirects back with a code.
  const signedIn = await globalThis.fetch(authorizationUrl, { redirect: 'manual' });
  const callback = signedIn.headers.get('location');
  if (signedIn.status !== 302 || !callback) {
    return { kind: 'refused', authorizationUrl, sentence: `(The provider answered ${signedIn.status}: ${firstLine(await signedIn.text())})` };
  }
  const returned = await pageApp.request(callback, { headers: { cookie } });
  // A custom API's callback answers a refused sign-in with the page itself, as a form submit does.
  if (returned.status === 422) return { ...await refused(await returned.text()), authorizationUrl };
  const landing = new URL(returned.headers.get('location') ?? '', CHICKPEA_ORIGIN);
  const page = await (await pageApp.request(landing.href, { headers: { cookie } })).text();
  if (returned.status !== 303 || landing.searchParams.has('status')) return { ...await refused(page), authorizationUrl };
  // What the finished page adds below its heading, such as how long a sign-in that can't renew lasts.
  const notice = /<p class="warning">([\s\S]*?)<\/p>/.exec(page)?.[1];
  return { kind: 'connected', authorizationUrl, sentence: [pageSentence(page), notice ? pageText(notice) : undefined].filter(Boolean).join(' ') };
}

function firstLine(text: string): string {
  return text.split('\n')[0]?.slice(0, 200) ?? '';
}

/** An HTML fragment's text, as a person reads it. */
function pageText(fragment: string): string {
  return fragment.replace(/<[^>]+>/g, ' ').replaceAll('&#39;', '\'').replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&').replace(/\s+/g, ' ').trim();
}

/** The sentence a page shows: its error line, or its heading and first paragraph. */
export function pageSentence(html: string): string {
  const text = pageText;
  const error = /<p class="error">([\s\S]*?)<\/p>/.exec(html);
  if (error?.[1]) return text(error[1]);
  const heading = /<h1[^>]*>([\s\S]*?)<\/h1>\s*<p[^>]*>([\s\S]*?)<\/p>/.exec(html);
  if (heading?.[1] && heading[2]) return `${text(heading[1])}. ${text(heading[2])}`;
  const title = /<title>([\s\S]*?)<\/title>/.exec(html);
  return text(title?.[1] ?? html.slice(0, 200));
}

function isKeyParts(key: string | BasicFields | readonly string[]): key is readonly string[] {
  return Array.isArray(key);
}
