import { errorKind } from '../observability/error-facts.ts';
import { connectionAccountOAuthRef } from './api-oauth.ts';
import { isActiveConnectionActor, projectEffectiveMcpConnections, resolveEffectiveConnectionAccounts, resolveConnectionSecretForInvocation } from '../connections/runtime.ts';
import { mcpOAuthLifecycleDependencies } from '../connections/mcp-oauth-lifecycle.ts';
import type { McpConnectionDefinition } from '@flue/runtime';

import { withMcpHttpTelemetry } from './mcp-telemetry.ts';
import { assertMcpToolArgumentKeys, assertMcpToolArguments, mcpToolDeclaredRead } from './mcp-tool-policy.ts';
import {
  META_ADS_ACCOUNT_HELPER,
  META_ADS_VIEWS,
  assertMetaAdsActivationArguments,
  assertMetaAdsHelperArguments,
  isMetaAdsMcpConnection,
  isMetaAdsHelperTool,
  isMetaAdsAccountScopeTool,
  isMetaAdsView,
  isMetaAdsWriteTool,
  metaAdsApprovedAccountIds,
  metaAdsRuntimeAllowedTools,
  metaAdsRuntimeConstraint,
  metaAdsRuntimePolicyConstraint,
  metaAdsRuntimePropertyNames,
  metaAdsToolEffect,
  metaAdsViewSourceArguments,
  type MetaAdsViewName,
} from './meta-ads-policy.ts';
import type { MetaAdsBudgetHistoryWindow } from './meta-ads-budget-history.ts';
import {
  advertiseMetaAdsAccountHelper,
  advertiseMetaAdsAccountHelperOutput,
  reviewedMetaAdsTools,
  sanitizeMetaAdsAccountHelperResponse,
} from './meta-ads-response.ts';
import { McpBlockedUrlError, McpConnectionChangedError, McpCredentialRejectedError, McpInsufficientScopeError } from './mcp-errors.ts';
import { createMcpToolsListFilter, type ToolsRewrite } from './mcp-tools-list.ts';
import {
  assertMetaAdsWriteAccountOwnership,
  META_ADS_OWNERSHIP_ORIGIN,
  type MetaAdsWritePlan,
} from './meta-ads-write-guard.ts';
import type { MetaAdsBudgetDrafts, MetaAdsBudgetEditCall } from './meta-ads-budget-drafts.ts';
import { META_ADS_OAUTH_MANAGEMENT_SCOPE } from './mcp-oauth-clients.ts';
import {
  isCurrentMcpOAuthConnection,
  resolveMcpOAuthAccessToken,
  UNAUTHORIZED_REFRESH_MIN_AGE_MS,
  type ResolveMcpOAuthAccessInput,
} from './mcp-oauth.ts';
import {
  buildMcpRequestHeaders,
  resolveMcpHeaders,
  resolveMcpSecrets,
  type McpSecretRef,
  type ResolvedMcpSecrets,
} from './mcp-secrets.ts';
import { boundMcpCredentialRef } from './connection-credential-binding.ts';
import { createMcpGuardedFetch, sameMcpServerUrl, validateMcpUrl } from './mcp-url.ts';
import {
  assertInstallationOwnership, InstallationContextError, parseInstallationOwnership, type InstallationOwnership,
} from './installation-scope.ts';
import { requireInstallationAdmitted } from './installation-admission.ts';
import { isCloudflareTarget } from './runtime-target.ts';
import {
  getConfigStore,
  getIdentityStore,
  getSettingsStore,
  type PlatformEnv,
} from './state-backend.ts';
import type { ConnectionAccount, McpConnectionConfig } from './types.ts';
import { isMcpToolReviewRequired } from './mcp-access.ts';
import type { RuntimePlanMcpConnectionV2 } from '../agents/runtime-plan.ts';
import { ConnectionCredentialUnavailableError, ConnectionKeyShapeUnsupportedError } from '../connections/errors.ts';
import type { SentCredential } from '../connections/reflected-credential.ts';
import { keyQueryParamOf, keySendingOf, sendableByThisBuild, type KeyQueryParam, type TypedKey } from '../connections/key-sending.ts';

/**
 * Turn-time MCP connection declarations for Flue. Definitions carry policy
 * only (URL, transport, the approved tools); Flue owns discovery and
 * namespacing. Every request re-reads the live connection policy, and secrets
 * always resolve live from env/settings, so a revoked connection or rotated
 * credential takes effect on the next call.
 */

interface ResolveProfileMcpConnectionsOptions {
  /** Durable profile id; definitions close over this id, never a token. */
  agentId: string;
  env?: PlatformEnv | undefined;
  resolveOAuthAccessToken?: (
    input: ResolveMcpOAuthAccessInput,
  ) => Promise<string>;
  resolveBearerCredential?: (connectionId: string) => Promise<string>;
  /** Test/account seam; production falls back to the live Agent profile. */
  resolveCurrentConnection?: (connectionId: string) => Promise<McpConnectionConfig | undefined>;
  onConnectionStart?: (connection: { id: string; displayName: string }) => void;
  /** Test seam; production uses the SSRF-guarded fetch implementation. */
  createGuardedFetch?: typeof createMcpGuardedFetch;
}

function isProfileMcpServerEligible(server: McpConnectionConfig): boolean {
  return server.enabled && server.lifecycleStatus === 'ready' && server.allowedTools.length > 0;
}

/**
 * Flue 2-native MCP declarations. Tool discovery, namespacing, strict
 * allowlists, caching, and optional-resource narration belong to Flue; this
 * adapter owns only Chickpea policy, SSRF defense, and live auth resolution.
 */
export function resolveProfileMcpConnections(
  servers: readonly McpConnectionConfig[] | undefined,
  opts: ResolveProfileMcpConnectionsOptions,
): McpConnectionDefinition[] {
  return (servers ?? [])
    .filter(isProfileMcpServerEligible)
    .flatMap((server) => {
      const allowedTools = runtimeAllowedToolsForServer(server);
      if (allowedTools.length === 0) return [];
      const validated = validateMcpUrl(server.url);
      if (!validated.ok) {
        console.warn(`[chickpea] MCP connection ${server.id} skipped: blocked URL`);
        return [];
      }
      try {
        opts.onConnectionStart?.({ id: server.id, displayName: server.displayName });
      } catch {
        // Status narration is cosmetic and must never block a connection.
      }
      const authorizeRequest = async () => {
        await requireCurrentProfileMcpServer(server, opts);
      };
      const guardedFetch = (opts.createGuardedFetch ?? createMcpGuardedFetch)({
        allowedOrigin: new URL(validated.url).origin,
        authorizeRequest,
      });
      const fetchWithLiveCustomHeaders = withMcpHttpTelemetry(async (input, init) => {
        const request = new Request(input, init);
        const advertisedRequest = usesMetaAdsOutputAdapter(server) ? request.clone() : undefined;
        const invocation = serverNeedsInvocationGuard(server)
          ? await mcpToolInvocation(request) : undefined;
        if (invocation) assertServerMcpToolInvocation(server, allowedTools, invocation);
        const liveMetaServer = invocation && isMetaAdsMcpConnection(server)
          ? await requireCurrentProfileMcpServer(server, opts)
          : undefined;
        if (liveMetaServer && invocation) {
          assertServerMcpToolInvocation(liveMetaServer, allowedTools, invocation);
        }
        const liveServer = await requireCurrentProfileMcpServer(server, opts);
        const customHeaders = server.headerNames.length === 0
          ? {}
          : await resolveMcpHeaders(
              boundMcpCredentialRef(opts.agentId, liveServer),
              server.headerNames,
              opts.env,
            );
        const headers = new Headers(request.headers);
        for (const [name, value] of Object.entries(buildMcpRequestHeaders(
          server.authMode,
          { headers: customHeaders },
        ))) {
          headers.set(name, value);
        }
        const outbound = new Request(request, { headers });
        if (liveMetaServer && invocation && isMetaAdsWriteTool(invocation.name)) {
          await assertMetaWriteOwnership(liveMetaServer, invocation, headers, {
            createGuardedFetch: opts.createGuardedFetch,
            signal: request.signal,
            authorizeRequest,
          });
          const current = await requireCurrentProfileMcpServer(server, opts);
          assertServerMcpToolInvocation(current, allowedTools, invocation);
        }
        await requireCurrentProfileMcpServer(server, opts);
        const response = await guardedFetch(outbound);
        const advertised = advertisedRequest
          ? await advertiseMetaAdsAccountHelperOutput(advertisedRequest, response)
          : response;
        if (!liveMetaServer || !invocation) {
          return advertised;
        }
        const sanitized = invocation.name === META_ADS_ACCOUNT_HELPER
          ? await sanitizeAccountHelperResponse(liveMetaServer, advertised)
          : advertised;
        await requireCurrentProfileMcpServer(server, opts);
        return sanitized;
      }, { connectionId: server.id, authMode: server.authMode });
      return [{
        name: server.id,
        url: validated.url,
        transport: server.transport,
        tools: allowedTools,
        optional: true,
        timeoutMs: 30_000,
        fetch: fetchWithLiveCustomHeaders,
        ...(server.authMode === 'bearer' || server.authMode === 'oauth'
          ? { auth: () => resolveLiveMcpBearer(server, opts) }
          : {}),
      }];
    });
}

/**
 * Materialize a frozen RuntimePlanV2 MCP declaration without capturing a
 * token or request. Only a hosted private read binds a Worker env, for
 * that execution alone. Each request re-reads the
 * current profile row, requires it to remain within the frozen declaration,
 * and resolves credentials from the trusted settings seam. With `readsOnly`
 * (a test run), every tool must also still be declared a read.
 *
 * Flue mounts what tools/list returns, and every listing, on either transport,
 * is filtered to the granted tools the server still lists, in grant order. A
 * tool the server stops listing leaves the rest working, and comes back when
 * the server lists it again; the grant itself is never rewritten. A Meta tool
 * shows only the arguments its reviewed contract lets a call send.
 */
export function resolveRuntimePlanMcpConnections(
  profileId: string,
  declarations: readonly RuntimePlanMcpConnectionV2[],
  onConnectionStart?: (connection: { id: string; displayName: string }) => void,
  accountContext?: { workspaceId: string; actorMembershipId: string },
  options: {
    readsOnly?: boolean;
    /** sendToServer supplies the bearer. Private reads never follow redirects or trigger a 401 health check. */
    privateRead?: {
      /** Practice uses Flue. A separate host supplies scoped Worker bindings
       * and ownership from the saved job, never from tool input. */
      context: 'flue' | { env: PlatformEnv; installation: InstallationOwnership };
      authorize(): Promise<void>;
      screen(sent: SentCredential): Promise<void>;
    };
    /** Tests only. */
    createGuardedFetch?: typeof createMcpGuardedFetch;
    /** Tests only: each listing record, once it has started. */
    onListingRecord?: (record: Promise<unknown>) => void;
    /**
     * A saved key got a 401: what the turn should read instead of the
     * server's answer, when Chickpea acted on it. Defaults to the connection
     * health check for an account-backed turn.
     */
    onCredentialRejected?: (connectionAccountId: string, env: PlatformEnv | undefined) => Promise<string | undefined>;
  } = {},
): McpConnectionDefinition[] {
  const { privateRead } = options;
  if (privateRead && (!accountContext || !options.readsOnly)) throw new Error('Private reads need a read-only account.');
  const resolveEnv = privateRead && privateRead.context !== 'flue'
    ? hostedPrivateReadEnv(privateRead.context)
    : resolveCurrentMcpEnv;
  const onCredentialRejected = privateRead ? undefined : options.onCredentialRejected ?? (accountContext
    ? async (connectionAccountId: string, env: PlatformEnv | undefined) =>
      (await import('../connections/connection-health.ts')).noteForRejectedCredential(
        { ...accountContext, agentId: profileId, connectionAccountId }, env,
      )
    : undefined);
  return declarations.flatMap((declaration) => {
    const allowedTools = runtimeAllowedToolsForDeclaration(declaration);
    if (allowedTools.length === 0) return [];
    const effectiveDeclaration: RuntimePlanMcpConnectionV2 = {
      ...declaration,
      allowedTools,
      ...(declaration.readOnlyTools
        ? { readOnlyTools: declaration.readOnlyTools.filter((tool) => allowedTools.includes(tool)) } : {}),
      ...(declaration.writeTools
        ? { writeTools: declaration.writeTools.filter((tool) => allowedTools.includes(tool)) } : {}),
      ...(declaration.toolArgumentConstraints
        ? { toolArgumentConstraints: Object.fromEntries(Object.entries(declaration.toolArgumentConstraints)
            .filter(([tool]) => allowedTools.includes(tool))) } : {}),
    };
    const validated = validateMcpUrl(declaration.url);
    if (!validated.ok) {
      throw new Error(`Runtime plan MCP connection ${declaration.id} has a blocked URL.`);
    }
    // The OAuth access token this server last answered 401. The MCP transport
    // retries a 401 once and re-resolves auth first; that resolution renews
    // the credential so a grant revoked before expiry is classified now.
    let rejectedAccessToken: string | undefined;
    // Flue keeps the first connection's fetch for the conversation, so these are its offers to add a scope.
    const stepUpOffers = { scopes: new Map<string, number>(), times: [] as number[] };
    let stepUpBearer: string | undefined;
    const takeRejectedAccessToken = (ref: McpSecretRef): string | undefined => {
      const token = rejectedAccessToken;
      rejectedAccessToken = undefined;
      return token !== undefined && claimUnauthorizedRefresh(ref) ? token : undefined;
    };
    const requireCurrentServer = async (): Promise<{
      server: McpConnectionConfig;
      env: PlatformEnv | undefined;
      /** The connection account behind an account-backed server, as this read saw it. */
      account?: ConnectionAccount;
    }> => {
      const env = await resolveEnv();
      const config = getConfigStore(env);
      let server: McpConnectionConfig | undefined;
      let account: ConnectionAccount | undefined;
      if (accountContext) {
        if (!(await isActiveConnectionActor({ ...accountContext, identity: getIdentityStore(env) }))) {
          throw new McpConnectionChangedError('Connection account is not available to this actor');
        }
        const accounts = await resolveEffectiveConnectionAccounts({
          ...accountContext, config, agentId: profileId,
        });
        server = projectEffectiveMcpConnections(accounts).find((candidate) => candidate.id === declaration.id);
        account = accounts.find((entry) => entry.account.id === declaration.id)?.account;
      } else {
        const profile = await config.getAgent(profileId);
        server = profile.mcpServers.find((candidate) => candidate.id === declaration.id);
      }
      if (!server || !runtimeMcpDeclarationStillAllowed(server, effectiveDeclaration) ||
          (privateRead && (server.keySending || server.credentialHeaderName || server.credentialValuePrefix ||
            server.credentialOptional || server.headerNames.length || server.authMode === 'oauth' ||
            server.transport !== 'streamable-http' || server.presetId)) ||
          (options.readsOnly && !effectiveDeclaration.allowedTools.every((tool) => mcpToolDeclaredRead(server, tool)))) {
        throw new McpConnectionChangedError('MCP connection policy changed; a new agent instance is required.');
      }
      try {
        onConnectionStart?.({ id: server.id, displayName: server.displayName });
      } catch {
        // Activity narration is cosmetic.
      }
      return { server, env, ...(account ? { account } : {}) };
    };
    const guardedFetch = (options.createGuardedFetch ?? createMcpGuardedFetch)({
      allowedOrigin: new URL(validated.url).origin,
      ...(privateRead ? { maxRedirects: 0 } : {}),
      authorizeRequest: async () => {
        await requireCurrentServer();
        if (privateRead) await privateRead.authorize();
      },
    });
    // A conversation's own listing is recorded for an account-backed server outside review mode, never in a test
    // run. It is fenced on the account as the listing's first request read it, and nothing waits for it.
    const recordsListing = accountContext !== undefined && !options.readsOnly &&
      !isMcpToolReviewRequired({ presetId: declaration.presetId, url: declaration.url });
    let listingStart: { account: ConnectionAccount; env: PlatformEnv | undefined; sent: SentCredential } | undefined;
    const observeListing = (tools: readonly Record<string, unknown>[]) => {
      const start = listingStart;
      listingStart = undefined;
      if (!start || start.account.policy.kind !== 'mcp') return;
      const { account, env, sent } = start;
      const record = import('../management/mcp-listing-record.ts')
        .then(({ recordMcpListing }) => recordMcpListing({
          config: getConfigStore(env), account, url: validated.url, transport: declaration.transport,
          authMode: declaration.authMode, tools, sent, now: Date.now(),
        }))
        .catch((error: unknown) => {
          console.warn({
            event: 'chickpea.mcp.tools_record_failed', connectionId: declaration.id,
            error: errorKind(error),
          });
        });
      options.onListingRecord?.(record);
    };
    const toolsList = createMcpToolsListFilter({
      connectionId: declaration.id, grant: allowedTools, transport: declaration.transport,
      ...(recordsListing ? { observeListing } : {}),
    });
    // The conversation's staged Meta budget edits, kept from its first Meta write on.
    let budgetDrafts: MetaAdsBudgetDrafts | undefined;
    // Where a legacy SSE server whose URL is its secret said to send messages.
    const serverUrlSession: { endpoint?: string } = {};
    const sendToServer = async (
      request: Request,
      rpc: McpRpcRequest | undefined,
      invocation: McpToolInvocation | undefined,
      budgetEdit: MetaAdsBudgetEditCall | undefined,
    ): Promise<Response> => {
      const authorized = await requireCurrentServer();
      const { server, env } = authorized;
      if (invocation && isMetaAdsMcpConnection(server)) {
        assertServerMcpToolInvocation(server, effectiveDeclaration.allowedTools, invocation);
      }
      const viewCall = invocation && isMetaAdsMcpConnection(server) && isMetaAdsView(invocation.name)
        ? metaAdsViewCall(rpc!, invocation.name)
        : undefined;
      const accountSecrets = accountContext
        ? await resolveConnectionAccountMcpSecrets(server, (connectionAccountId) =>
            resolveConnectionSecretForInvocation({ ...accountContext, config: getConfigStore(env),
              settings: getSettingsStore(env), ...(env ? { env } : {}), agentId: profileId, connectionAccountId }))
        : undefined;
      const customHeaders = accountSecrets
        ? accountSecrets.headers
        : declaration.headerNames.length === 0
          ? {}
          : await resolveMcpHeaders(
              boundMcpCredentialRef(profileId, server), declaration.headerNames, env,
            );
      const headers = new Headers(request.headers);
      const keyHeaders = buildMcpRequestHeaders(declaration.authMode,
        privateRead && accountSecrets ? accountSecrets : { headers: customHeaders });
      if (privateRead) {
        headers.delete('authorization');
        if (declaration.authMode === 'bearer') {
          if (!keyHeaders.Authorization) throw new Error('Missing practice credential.');
          await privateRead.screen({ headers: keyHeaders });
        }
      }
      for (const [name, value] of Object.entries(keyHeaders)) {
        headers.set(name, value);
      }
      // A key that goes in the query or the URL goes in no header, whatever the transport's auth set.
      if (accountSecrets?.query || accountSecrets?.serverUrl) headers.delete('authorization');
      if (invocation && isMetaAdsMcpConnection(server) && isMetaAdsWriteTool(invocation.name)) {
        const plan = await assertMetaWriteOwnership(server, invocation, headers, {
          createGuardedFetch: options.createGuardedFetch,
          signal: budgetEdit?.deadline ?? request.signal,
          authorizeRequest: async () => { await requireCurrentServer(); },
          budgetDrafts: budgetEdit !== undefined,
        });
        const current = (await requireCurrentServer()).server;
        assertUnchangedMetaInvocationSchema(server, current, invocation.name);
        assertServerMcpToolInvocation(current, effectiveDeclaration.allowedTools, invocation);
        await budgetEdit?.prepare(plan, {
          server: current, grant: effectiveDeclaration.allowedTools, transport: declaration.transport,
          fetch: guardedFetch, url: request.url, headers,
        });
      }
      await requireCurrentServer();
      if (recordsListing && rpc?.method === 'tools/list' && rpc.params?.cursor === undefined) {
        // The read this request's key came from: a change after it leaves the record nothing to write.
        const authorization = headers.get('authorization');
        listingStart = authorized.account ? {
          account: authorized.account,
          env,
          sent: {
            headers: { ...keyHeaders, ...(authorization ? { authorization } : {}) },
            query: accountSecrets?.query,
            serverUrl: accountSecrets?.serverUrl,
          },
        } : undefined;
      }
      const readAnswer = toolsList.request(rpc, server.displayName, metaAdsToolsRewrite(server));
      if (viewCall) headers.delete('content-length');
      const send = accountSecrets?.query
        ? (await import('../connections/query-key.ts')).fetchWithQueryKey(guardedFetch, accountSecrets.query)
        : accountSecrets?.serverUrl
          ? (await import('../connections/server-url.ts')).fetchWithServerUrl(guardedFetch, {
              publicUrl: validated.url, serverUrl: accountSecrets.serverUrl, transport: declaration.transport, session: serverUrlSession,
            })
          : guardedFetch;
      const outbound = new Request(request, { headers, ...(viewCall ? { body: viewCall.body } : {}) });
      const response = await (budgetEdit ? budgetEdit.send(() => send(outbound)) : send(outbound));
      if (response.status === 403 && invocation) {
        // A missing scope: the turn reads what to do instead of the server's answer, and nothing is turned off.
        // A new token, after a step-up or a renewal, may hold the scope, so its repeats start over; the cap doesn't.
        const presented = presentedBearerToken(headers);
        if (presented !== stepUpBearer) {
          stepUpOffers.scopes.clear();
          stepUpBearer = presented;
        }
        const credential = server.authMode === 'oauth' ? isMetaAdsMcpConnection(server) ? 'reviewed_sign_in' : 'sign_in'
          : sendsSavedKey(server) ? 'key' : 'none';
        const stepUp = await import('../connections/scope-step-up.ts');
        const challenge = response.headers.get('www-authenticate') ?? undefined;
        const note = stepUp.insufficientScopeRefusal(
          challenge,
          { connectionId: server.id, label: server.displayName, tool: invocation.name, credential },
          stepUpOffers,
        );
        if (note) {
          void response.body?.cancel().catch(() => undefined);
          // What the server named lets a step-up for exactly that skip the person's approval; unrecorded, it waits for it.
          if (accountContext && credential === 'sign_in') {
            await stepUp.recordScopeChallenge(getSettingsStore(env), server.id, challenge).catch(() => undefined);
          }
          throw new McpInsufficientScopeError(note);
        }
      }
      if (response.status === 401 && declaration.authMode === 'oauth') {
        rejectedAccessToken = presentedBearerToken(headers);
      }
      if (response.status === 401 && onCredentialRejected && sendsSavedKey(server)) {
        const note = await onCredentialRejected(server.id, env).catch(() => undefined);
        if (note) throw new McpCredentialRejectedError(note);
      }
      const advertised = readAnswer ? await readAnswer(response) : response;
      if (!invocation || !isMetaAdsMcpConnection(server)) {
        return advertised;
      }
      const sanitized = invocation.name === META_ADS_ACCOUNT_HELPER
        ? await sanitizeAccountHelperResponse(server, advertised)
        : viewCall
          ? await (await import('./meta-ads-budget-history.ts')).sanitizeMetaAdsBudgetHistoryResponse(advertised, viewCall.window)
          : budgetEdit ? await budgetEdit.answered(advertised, rpc?.id) : advertised;
      await requireCurrentServer();
      return sanitized;
    };
    const fetchWithLiveHeaders = withMcpHttpTelemetry(async (input, init) => {
      const request = new Request(input, init);
      const rpc = await mcpRpcRequest(request);
      const invocation = mcpToolInvocationIn(rpc);
      if (invocation) {
        if (!effectiveDeclaration.allowedTools.includes(invocation.name)) {
          throw new Error('MCP tool is not selected for this Agent.');
        }
        if (effectiveDeclaration.toolArgumentConstraints &&
            !(isMetaAdsMcpConnection(effectiveDeclaration) && isMetaAdsAccountScopeTool(invocation.name))) {
          assertMcpToolArguments(invocation.name, invocation.arguments, effectiveDeclaration.toolArgumentConstraints);
        }
      }
      let budgetEdit: MetaAdsBudgetEditCall | undefined;
      if (invocation && isMetaAdsMcpConnection(effectiveDeclaration) && isMetaAdsWriteTool(invocation.name)) {
        const { MetaAdsBudgetDrafts } = await import('./meta-ads-budget-drafts.ts');
        budgetDrafts ??= new MetaAdsBudgetDrafts(declaration.id);
        // Synchronous from here to the claim, so two calls on one campaign can't both pass it.
        budgetEdit = budgetDrafts.claim(invocation.name, invocation.arguments, request.signal);
      }
      try {
        return await sendToServer(request, rpc, invocation, budgetEdit);
      } finally {
        budgetEdit?.release();
      }
    }, { connectionId: declaration.id, authMode: declaration.authMode });
    return {
      name: declaration.id,
      url: validated.url,
      transport: declaration.transport,
      optional: declaration.optional,
      timeoutMs: 30_000,
      fetch: toolsList.guardGets(fetchWithLiveHeaders),
      ...(privateRead || declaration.authMode === 'none'
        ? {}
        : {
            auth: async () => {
              const { server, env } = await requireCurrentServer();
              if (accountContext) {
                if (server.authMode === 'oauth') {
                  const ref = connectionAccountOAuthRef(server.id);
                  const rejected = takeRejectedAccessToken(ref);
                  return resolveMcpOAuthAccessToken({
                    ref, serverUrl: server.url,
                    ...(rejected ? { rejectedAccessToken: rejected } : {}),
                  }, {
                    settings: getSettingsStore(env),
                    ...(rejected ? { refreshTelemetry: { trigger: 'unauthorized' as const } } : {}),
                    ...mcpOAuthLifecycleDependencies(
                      getConfigStore(env), getSettingsStore(env), accountContext.workspaceId,
                    ),
                    validateConnection: async (_ref, serverUrl, _revision, attemptId) => {
                      await requireCurrentServer();
                      const accounts = await resolveEffectiveConnectionAccounts({
                        ...accountContext, config: getConfigStore(env), agentId: profileId,
                      });
                      const account = accounts.find(({ account }) => account.id === server.id)?.account;
                      return account?.policy.kind === 'mcp' && account.policy.authMode === 'oauth' &&
                        sameMcpServerUrl(account.policy.url, serverUrl) &&
                        (attemptId === undefined || account.policy.oauthAttemptId === attemptId);
                    },
                  });
                }
                // The fetch puts a query key on the URL, or sends to the secret URL, so the transport gets no token to send.
                if (keyQueryParamOf(server) !== undefined || keySendingOf(server).kind === 'server_url') return '';
                return oneKey(await resolveConnectionSecretForInvocation({
                  ...accountContext, config: getConfigStore(env), settings: getSettingsStore(env),
                  ...(env ? { env } : {}), agentId: profileId, connectionAccountId: server.id,
                }));
              }
              const rejected = takeRejectedAccessToken({ agentId: profileId, connectionId: server.id });
              return resolveLiveMcpBearer(server, { agentId: profileId, env }, true, rejected);
            },
          }),
    };
  });
}

/** An MCP server takes one key: key parts are never sent to one. */
function oneKey(key: TypedKey): string {
  if (typeof key !== 'string') throw new ConnectionKeyShapeUnsupportedError();
  return key;
}

/** A key of the connection's own that Chickpea sent: a bearer, or a required credential header. */
function sendsSavedKey(server: McpConnectionConfig): boolean {
  return server.authMode !== 'oauth' && (server.authMode === 'bearer' ||
    (server.credentialHeaderName !== undefined && server.credentialOptional !== true));
}

function runtimeMcpDeclarationStillAllowed(
  server: McpConnectionConfig,
  declaration: RuntimePlanMcpConnectionV2,
): boolean {
  if (isMetaAdsMcpConnection(server) !== isMetaAdsMcpConnection(declaration)) return false;
  if (isMetaAdsMcpConnection(server) && declaration.allowedTools.some(isMetaAdsWriteTool) &&
      (server.oauthScope !== declaration.oauthScope || server.oauthAttemptId !== declaration.oauthAttemptId)) {
    return false;
  }
  return isProfileMcpServerEligible(server) &&
    (declaration.displayName === undefined || server.displayName === declaration.displayName) &&
    declaration.allowedTools.every((tool) => {
      const current = server.toolPolicies?.[tool]?.argumentConstraints ?? {};
      const frozen = declaration.toolArgumentConstraints?.[tool] ?? {};
      const canonical = (fields: Record<string, string[]>) => JSON.stringify(Object.entries(fields)
        .sort(([a], [b]) => a.localeCompare(b)).map(([key, values]) => [key, [...values].sort()]));
      return canonical(current) === canonical(frozen);
    }) &&
    sameMcpServerUrl(server.url, declaration.url) &&
    server.credentialRef === declaration.credentialRef &&
    server.transport === declaration.transport &&
    server.authMode === declaration.authMode &&
    JSON.stringify([...server.headerNames].map((name) => name.toLowerCase()).sort()) ===
      JSON.stringify([...declaration.headerNames].sort()) &&
    declaration.allowedTools.every((tool) => server.allowedTools.includes(tool));
}

// Bind once per execution. A missing or invalid explicit scope may never
// fall through to an ambient Flue context or the local Node singleton.
function hostedPrivateReadEnv(hosted: { env: PlatformEnv; installation: InstallationOwnership } | undefined) {
  const env = hosted?.env;
  const worker = () => {
    if (!env || !isCloudflareTarget()) {
      throw new InstallationContextError('installation_context_missing', 'Hosted reads require scoped Worker bindings.');
    }
    return env;
  };
  const scoped = worker();
  const installation = parseInstallationOwnership(hosted?.installation);
  assertInstallationOwnership(installation, scoped);
  return async () => {
    assertInstallationOwnership(installation, worker());
    await requireInstallationAdmitted(installation.installationId);
    return worker();
  };
}

async function resolveCurrentMcpEnv(): Promise<PlatformEnv | undefined> {
  if (!isCloudflareTarget()) return undefined;
  const { getCloudflareContext } = await import('@flue/runtime/cloudflare');
  return getCloudflareContext().env as PlatformEnv;
}

/** Last forced 401 renewal per OAuth credential in this isolate. */
const unauthorizedRefreshAt = new Map<string, number>();

/**
 * Allow one 401-forced renewal per credential per window, so a token endpoint
 * that fails transiently is not retried on every rejected request.
 */
function claimUnauthorizedRefresh(ref: McpSecretRef): boolean {
  const now = Date.now();
  for (const [key, at] of unauthorizedRefreshAt) {
    if (now - at >= UNAUTHORIZED_REFRESH_MIN_AGE_MS) unauthorizedRefreshAt.delete(key);
  }
  const key = `${ref.agentId}/${ref.connectionId}`;
  if (unauthorizedRefreshAt.has(key)) return false;
  unauthorizedRefreshAt.set(key, now);
  return true;
}

function presentedBearerToken(headers: Headers): string | undefined {
  return /^Bearer\s+(\S+)$/i.exec(headers.get('authorization') ?? '')?.[1];
}

async function resolveLiveMcpBearer(
  server: McpConnectionConfig,
  opts: ResolveProfileMcpConnectionsOptions,
  connectionAlreadyValidated = false,
  rejectedAccessToken?: string,
): Promise<string> {
  if (server.authMode === 'oauth') {
    const configStore = getConfigStore(opts.env);
    let useValidatedConnection = connectionAlreadyValidated;
    return (
      opts.resolveOAuthAccessToken ??
      ((input) => {
        return resolveMcpOAuthAccessToken(input, {
          settings: getSettingsStore(opts.env),
          ...(rejectedAccessToken ? { refreshTelemetry: { trigger: 'unauthorized' as const } } : {}),
          validateConnection: (ref, serverUrl) => {
            if (useValidatedConnection) {
              useValidatedConnection = false;
              return ref.agentId === opts.agentId &&
                ref.connectionId === server.id &&
                ref.credentialRef === server.credentialRef &&
                server.authMode === 'oauth' &&
                sameMcpServerUrl(server.url, serverUrl);
            }
            return isCurrentMcpOAuthConnection(configStore, ref, serverUrl);
          },
          onReauthorizationRequired: async (ref, serverUrl) => {
            await configStore.markOAuthReauthorizationRequired({
              lane: 'mcp',
              ...ref,
              serverUrl,
            });
          },
        });
      })
    )({
      ref: boundMcpCredentialRef(opts.agentId, server),
      serverUrl: server.url,
      ...(rejectedAccessToken ? { rejectedAccessToken } : {}),
    });
  }
  const liveServer = connectionAlreadyValidated
    ? server
    : await requireCurrentProfileMcpServer(server, opts);
  if (opts.resolveBearerCredential) return opts.resolveBearerCredential(server.id);
  const secrets = await resolveMcpSecrets(
    boundMcpCredentialRef(opts.agentId, liveServer),
    [],
    opts.env,
  );
  if (!secrets.bearer) throw new Error('MCP bearer credential is unavailable.');
  return secrets.bearer;
}

function legacyMcpServerStillAllowed(
  current: McpConnectionConfig,
  frozen: McpConnectionConfig,
): boolean {
  if (isMetaAdsMcpConnection(current) !== isMetaAdsMcpConnection(frozen)) return false;
  if (!isProfileMcpServerEligible(current) || current.id !== frozen.id || !sameMcpServerUrl(current.url, frozen.url) ||
      current.credentialRef !== frozen.credentialRef ||
      current.transport !== frozen.transport || current.authMode !== frozen.authMode ||
      JSON.stringify([...current.headerNames].map((name) => name.toLowerCase()).sort()) !==
        JSON.stringify([...frozen.headerNames].map((name) => name.toLowerCase()).sort())) return false;
  if (isMetaAdsMcpConnection(frozen) &&
      (current.oauthAttemptId !== frozen.oauthAttemptId || current.oauthScope !== frozen.oauthScope)) return false;
  const currentAllowed = new Set(runtimeAllowedToolsForServer(current));
  return runtimeAllowedToolsForServer(frozen).every((name) => {
    if (!currentAllowed.has(name)) return false;
    if (canonicalMcpToolConstraint(current, name) !== canonicalMcpToolConstraint(frozen, name)) return false;
    if (!isMetaAdsMcpConnection(frozen)) return true;
    const currentSchema = current.discoveredTools.find((tool) => tool.name === name)?.inputSchema?.fingerprint;
    const frozenSchema = frozen.discoveredTools.find((tool) => tool.name === name)?.inputSchema?.fingerprint;
    return Boolean(currentSchema && currentSchema === frozenSchema);
  });
}

function canonicalMcpToolConstraint(server: McpConnectionConfig, name: string): string {
  const constraint = server.toolPolicies?.[name]?.argumentConstraints ?? {};
  return JSON.stringify(Object.entries(constraint).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, values]) => [key, [...values].sort()]));
}

interface McpToolInvocation {
  name: string;
  arguments: unknown;
}

interface McpRpcRequest {
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown; cursor?: unknown };
}

/** The JSON-RPC request in a POST body. A body that is not one object is refused. */
async function mcpRpcRequest(request: Request): Promise<McpRpcRequest | undefined> {
  if (request.method !== 'POST') return undefined;
  const rpc = await request.clone().json() as McpRpcRequest;
  if (!rpc || typeof rpc !== 'object' || Array.isArray(rpc)) {
    throw new Error('Invalid MCP tool invocation.');
  }
  return rpc;
}

function mcpToolInvocationIn(rpc: McpRpcRequest | undefined): McpToolInvocation | undefined {
  if (rpc?.method !== 'tools/call') return undefined;
  if (typeof rpc.params?.name !== 'string') throw new Error('Invalid MCP tool invocation.');
  return { name: rpc.params.name, arguments: rpc.params.arguments };
}

async function mcpToolInvocation(request: Request): Promise<McpToolInvocation | undefined> {
  return mcpToolInvocationIn(await mcpRpcRequest(request));
}

/**
 * A view's call as Meta receives it: a call to its source, rebuilt from the
 * parsed request once every check has passed. Only the request's id, method
 * and checked arguments carry over.
 */
function metaAdsViewCall(
  rpc: McpRpcRequest,
  name: MetaAdsViewName,
): { body: string; window: MetaAdsBudgetHistoryWindow } {
  if (!rpc.params || Object.keys(rpc.params).some((key) => key !== 'name' && key !== 'arguments')) {
    throw new Error(`Meta Ads tool ${name} accepts only a tool name and arguments.`);
  }
  const args = metaAdsViewSourceArguments(name, rpc.params.arguments);
  return {
    body: JSON.stringify({
      jsonrpc: '2.0', id: rpc.id, method: 'tools/call',
      params: { name: META_ADS_VIEWS[name].source, arguments: args },
    }),
    window: {
      ...(typeof args.start_time === 'string' ? { start_time: args.start_time } : {}),
      ...(typeof args.end_time === 'string' ? { end_time: args.end_time } : {}),
      limit: args.limit,
    },
  };
}

/** The legacy profile path offers no views: only a runtime plan rewrites a view's call. */
function runtimeAllowedToolsForServer(server: McpConnectionConfig): string[] {
  return isMetaAdsMcpConnection(server)
    ? metaAdsRuntimeAllowedTools(server).filter((name) => !isMetaAdsView(name))
    : [...server.allowedTools];
}

function usesMetaAdsOutputAdapter(connection: Pick<McpConnectionConfig, 'url'>): boolean {
  try {
    const url = new URL(connection.url);
    const path = decodeURIComponent(url.pathname).replace(/\/+$/, '');
    return url.protocol === 'https:' && url.hostname === 'mcp.facebook.com' && url.port === '' &&
      url.username === '' && url.password === '' && url.search === '' && url.hash === '' && path === '/ads';
  } catch {
    return false;
  }
}

/** Meta's listing as the model may use it: the account helper's rebuilt contract, and reviewed arguments only. */
function metaAdsToolsRewrite(server: McpConnectionConfig): ToolsRewrite | undefined {
  if (!isMetaAdsMcpConnection(server)) return undefined;
  return (tools) =>
    reviewedMetaAdsTools(usesMetaAdsOutputAdapter(server) ? advertiseMetaAdsAccountHelper(tools) : tools, server);
}

function serverNeedsInvocationGuard(server: McpConnectionConfig): boolean {
  return isMetaAdsMcpConnection(server) || server.allowedTools.some((name) =>
    server.toolPolicies?.[name]?.argumentConstraints !== undefined);
}

function runtimeAllowedToolsForDeclaration(declaration: RuntimePlanMcpConnectionV2): string[] {
  if (!isMetaAdsMcpConnection(declaration)) return [...declaration.allowedTools];
  return declaration.allowedTools.filter((name) =>
    metaAdsToolEffect(name) !== undefined &&
      metaAdsRuntimePolicyConstraint(name, declaration.toolArgumentConstraints?.[name]) !== undefined);
}

function assertServerMcpToolInvocation(
  server: McpConnectionConfig,
  allowedTools: readonly string[],
  invocation: McpToolInvocation,
): void {
  if (!allowedTools.includes(invocation.name)) {
    throw new Error('MCP tool is not selected for this Agent.');
  }
  const constraints = isMetaAdsMcpConnection(server)
    ? metaAdsRuntimeConstraint(server, invocation.name)
    : server.toolPolicies?.[invocation.name]?.argumentConstraints;
  if (isMetaAdsMcpConnection(server) && !constraints) {
    throw new Error('Meta Ads tool access changed; review the connection before using it.');
  }
  if (isMetaAdsMcpConnection(server)) {
    if (isMetaAdsWriteTool(invocation.name) &&
        (server.authMode !== 'oauth' || server.oauthScope !== META_ADS_OAUTH_MANAGEMENT_SCOPE)) {
      throw new Error('Reconnect Meta Ads with Reporting and editing access before using write tools.');
    }
    const propertyNames = metaAdsRuntimePropertyNames(server, invocation.name);
    if (!propertyNames) {
      throw new Error('Meta Ads tool schema changed; review the connection before using it.');
    }
    if (invocation.name === 'ads_activate_entity') assertMetaAdsActivationArguments(invocation.arguments);
    assertMcpToolArgumentKeys(invocation.name, invocation.arguments, propertyNames);
    if (isMetaAdsHelperTool(invocation.name)) {
      assertMetaAdsHelperArguments(invocation.name, invocation.arguments);
    }
  }
  if (constraints && !(isMetaAdsMcpConnection(server) && isMetaAdsAccountScopeTool(invocation.name))) {
    assertMcpToolArguments(invocation.name, invocation.arguments, { [invocation.name]: constraints });
  }
}

function assertUnchangedMetaInvocationSchema(
  frozen: McpConnectionConfig,
  current: McpConnectionConfig,
  name: string,
): void {
  if (current.oauthAttemptId !== frozen.oauthAttemptId || current.oauthScope !== frozen.oauthScope) {
    throw new Error('Meta Ads authorization changed; start a new request before using it.');
  }
  const before = frozen.discoveredTools.find((tool) => tool.name === name)?.inputSchema?.fingerprint;
  const after = current.discoveredTools.find((tool) => tool.name === name)?.inputSchema?.fingerprint;
  if (!before || before !== after) throw new Error('Meta Ads tool schema changed; review the connection before using it.');
}

async function assertMetaWriteOwnership(
  server: McpConnectionConfig,
  invocation: McpToolInvocation,
  headers: Headers,
  options: {
    createGuardedFetch?: typeof createMcpGuardedFetch | undefined;
    signal?: AbortSignal;
    authorizeRequest?: () => Promise<void>;
    budgetDrafts?: boolean;
  },
): Promise<MetaAdsWritePlan> {
  // Never send a custom MCP server's credential to Graph based on a forged preset ID.
  if (!usesMetaAdsOutputAdapter(server)) throw new Error('Meta Ads writes require the official Meta Ads endpoint.');
  const constraints = metaAdsRuntimeConstraint(server, invocation.name);
  const approved = constraints ? Object.values(constraints).flat() : [];
  return assertMetaAdsWriteAccountOwnership({
    name: invocation.name,
    argumentsValue: invocation.arguments,
    approvedAccountIds: approved,
    authorization: headers.get('authorization'),
    fetch: (options.createGuardedFetch ?? createMcpGuardedFetch)({
      allowedOrigin: META_ADS_OWNERSHIP_ORIGIN,
      maxRedirects: 0,
      ...(options.authorizeRequest ? { authorizeRequest: options.authorizeRequest } : {}),
    }),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.budgetDrafts ? { budgetDrafts: true } : {}),
  });
}

async function sanitizeAccountHelperResponse(
  server: McpConnectionConfig,
  response: Response,
): Promise<Response> {
  const constraints = metaAdsRuntimeConstraint(server, META_ADS_ACCOUNT_HELPER);
  const approvedAccountIds = metaAdsApprovedAccountIds(constraints);
  if (!approvedAccountIds) {
    throw new Error('Meta Ads account verification scope changed; review the connection before using it.');
  }
  return sanitizeMetaAdsAccountHelperResponse(response, approvedAccountIds, { connectionId: server.id });
}

async function requireCurrentProfileMcpServer(
  frozen: McpConnectionConfig,
  opts: ResolveProfileMcpConnectionsOptions,
): Promise<McpConnectionConfig> {
  const current = opts.resolveCurrentConnection
    ? await opts.resolveCurrentConnection(frozen.id)
    : (await getConfigStore(opts.env).getAgent(opts.agentId)).mcpServers
        .find((candidate) => candidate.id === frozen.id);
  if (!current || !legacyMcpServerStillAllowed(current, frozen)) {
    throw new Error('MCP connection policy changed; a new agent instance is required.');
  }
  return current;
}

/**
 * An account's MCP key as requests carry it. `serverUrl`: the URL requests go
 * to in place of the server's public one, for a server whose URL is its secret.
 */
export type McpConnectionSecrets = ResolvedMcpSecrets & { query?: KeyQueryParam[]; serverUrl?: string };

/** An MCP check's headers, its key's query parameters, and the secret URL it goes to. */
export function mcpKeyRequest(
  authMode: McpConnectionConfig['authMode'],
  secrets: McpConnectionSecrets,
): { headers: Record<string, string>; query?: KeyQueryParam[]; serverUrl?: string } {
  return {
    headers: buildMcpRequestHeaders(authMode, secrets),
    ...(secrets.query ? { query: secrets.query } : {}),
    ...(secrets.serverUrl ? { serverUrl: secrets.serverUrl } : {}),
  };
}

/**
 * The headers, or query parameters, of a connection account's MCP key, for
 * the runtime and every check. A shape this build doesn't send is never sent.
 * A server URL that holds the secret goes in no header, and only to the
 * server's own origin, whoever saved it.
 */
export async function resolveConnectionAccountMcpSecrets(
  server: McpConnectionConfig,
  resolveKey: (connectionId: string) => Promise<TypedKey>,
): Promise<McpConnectionSecrets> {
  if (!sendableByThisBuild(server)) throw new ConnectionKeyShapeUnsupportedError();
  const resolveCredential = async (connectionId: string) => oneKey(await resolveKey(connectionId));
  if (keySendingOf(server).kind === 'server_url') {
    const { admitServerUrl } = await import('../connections/server-url.ts');
    const admitted = admitServerUrl(await resolveCredential(server.id), server.url);
    if (!admitted.ok) throw new McpBlockedUrlError('The saved server URL is not on this connection\'s server.');
    return { headers: {}, serverUrl: admitted.url };
  }
  const queryParam = keyQueryParamOf(server);
  if (queryParam !== undefined) return { headers: {}, query: [{ name: queryParam, value: await resolveCredential(server.id) }] };
  const credentialNeeded = server.authMode === 'bearer' || !!server.credentialHeaderName;
  let credential: string | undefined;
  if (credentialNeeded) {
    try {
      credential = await resolveCredential(server.id);
    } catch (error) {
      if (!server.credentialOptional ||
          !(error instanceof ConnectionCredentialUnavailableError)) throw error;
    }
  }
  const prefix = server.credentialValuePrefix ?? '';
  return {
    ...(server.authMode === 'bearer' && credential ? { bearer: credential } : {}),
    headers: server.credentialHeaderName && credential
      ? {
          [server.credentialHeaderName]: prefix && !credential.startsWith(prefix)
            ? prefix + credential
            : credential,
        }
      : {},
  };
}
