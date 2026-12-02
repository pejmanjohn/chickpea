import {
  apiOAuthSettingKeys,
  connectionAccountIdFromOAuthRef,
  connectionAccountOAuthRef,
  resolveApiOAuthAccessToken,
  type ApiOAuthProvider,
  type ApiOAuthRef,
} from '../config/api-oauth.ts';
import { mcpOAuthSettingKeys, resolveMcpOAuthAccessToken } from '../config/mcp-oauth.ts';
import {
  boundApiCredentialRef,
  boundMcpCredentialRef,
  validConnectionCredentialRef,
} from '../config/connection-credential-binding.ts';
import type { McpSecretRef } from '../config/mcp-secrets.ts';
import { sameMcpServerUrl, validateMcpUrl } from '../config/mcp-url.ts';
import type { OAuthRefreshTelemetryEvent } from '../config/oauth-refresh-telemetry.ts';
import { OAUTH_KEEPALIVE_AGE_MS } from '../config/oauth-shared.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { ConfigStore } from '../config/store.ts';
import { customSignInGrant, isCustomSignIn } from '../config/api-oauth-custom-policy.ts';
import { apiOAuthLifecycleDependencies } from './api-oauth-lifecycle.ts';
import { sendableByThisBuild } from './key-sending.ts';
import { mcpOAuthLifecycleDependencies } from './mcp-oauth-lifecycle.ts';

/**
 * Credential keep-alive. Chickpea otherwise renews OAuth credentials only when
 * an Agent uses them, so a connection left idle longer than its provider's
 * refresh-token lifetime would silently stop working. This sweep renews every
 * refreshable credential that has gone OAUTH_KEEPALIVE_AGE_MS without one,
 * through the same leased, compare-and-set refresh a turn uses.
 */

export const OAUTH_KEEPALIVE_INTERVAL_MS = 10 * 60_000;
const RETRY_WINDOW_MS = 60 * 60_000;
const MAX_RENEWALS_PER_SWEEP = 10;

export function isOAuthKeepAliveMinute(scheduledTime: number): boolean {
  return new Date(scheduledTime).getUTCMinutes() % (OAUTH_KEEPALIVE_INTERVAL_MS / 60_000) === 0;
}

/**
 * Due once the credential is OAUTH_KEEPALIVE_AGE_MS old. A failed renewal
 * leaves the issue time unchanged, so it is retried on every sweep for the
 * first hour and then hourly, without any separately stored retry state.
 */
export function isOAuthKeepAliveDue(obtainedAt: number, now: number): boolean {
  const overdue = now - (obtainedAt + OAUTH_KEEPALIVE_AGE_MS);
  if (overdue < 0) return false;
  return overdue < RETRY_WINDOW_MS || overdue % RETRY_WINDOW_MS < OAUTH_KEEPALIVE_INTERVAL_MS;
}

type KeepAliveCredential =
  | { lane: 'mcp'; ref: McpSecretRef; workspaceId?: string; serverUrl: string }
  | { lane: 'api'; ref: ApiOAuthRef; workspaceId?: string; provider: ApiOAuthProvider }
  /** A custom API's authorization-code sign-in (config/api-oauth-custom.ts); client credentials never refresh. */
  | { lane: 'custom'; ref: ApiOAuthRef; workspaceId: string; accountId: string };

export interface OAuthKeepAliveSummary {
  event: 'chickpea.oauth.keepalive';
  credentials: number;
  due: number;
  renewed: number;
  unavailable: number;
  rejected: number;
  /** Another caller held the refresh lease, or the connection changed meanwhile. */
  skipped: number;
  /** An unexpected error; logged separately with its bounded code. */
  failed: number;
  deferred: number;
  durationMs: number;
}

export async function runOAuthKeepAliveSweep(input: {
  config: ConfigStore;
  settings: SettingsStore;
  now?: () => number;
  fetchFn?: typeof fetch;
  maxRenewals?: number;
  emit?: (event: OAuthKeepAliveSummary | OAuthRefreshTelemetryEvent) => void;
}): Promise<OAuthKeepAliveSummary> {
  const now = input.now ?? Date.now;
  const startedAt = now();
  const credentials = await listOAuthCredentials(input.config);
  const tokens = await input.settings.getSettings(credentials.map(tokenKey));
  // Oldest first, so a backlog of failing renewals cannot starve the rest.
  const due = credentials.flatMap((credential, index) => {
    const renewal = renewalState(credential.lane, tokens[index]);
    // A sign-in with no refresh token is due once its token expires, when it is turned off as not renewable.
    const isDue = renewal !== undefined && (renewal.expiresAt !== undefined
      ? renewal.expiresAt <= startedAt
      : isOAuthKeepAliveDue(renewal.obtainedAt, startedAt));
    return isDue ? [{ credential, obtainedAt: renewal.obtainedAt }] : [];
  }).sort((a, b) => a.obtainedAt - b.obtainedAt);
  const limit = input.maxRenewals ?? MAX_RENEWALS_PER_SWEEP;
  const summary: OAuthKeepAliveSummary = {
    event: 'chickpea.oauth.keepalive',
    credentials: credentials.length,
    due: due.length,
    renewed: 0,
    unavailable: 0,
    rejected: 0,
    skipped: 0,
    failed: 0,
    deferred: Math.max(0, due.length - limit),
    durationMs: 0,
  };
  for (const { credential } of due.slice(0, limit)) {
    summary[await renew(credential, input, now)] += 1;
  }
  summary.durationMs = Math.max(0, now() - startedAt);
  try {
    (input.emit ?? ((event) => console.info(event)))(summary);
  } catch {
    // Observability must not alter credential behavior.
  }
  return summary;
}

async function renew(
  credential: KeepAliveCredential,
  input: Parameters<typeof runOAuthKeepAliveSweep>[0],
  now: () => number,
): Promise<'renewed' | 'unavailable' | 'rejected' | 'skipped' | 'failed'> {
  // The refresh reports its own outcome; without a 'refreshed' report, the
  // lease let another caller renew first and its result stands.
  let renewed = false;
  const shared = {
    settings: input.settings,
    now,
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    refreshTelemetry: {
      trigger: 'keepalive' as const,
      emit: (event: OAuthRefreshTelemetryEvent) => {
        if (event.outcome === 'refreshed') renewed = true;
        (input.emit ?? ((value) => console.info(value)))(event);
      },
    },
  };
  const refreshIfObtainedBefore = now() - OAUTH_KEEPALIVE_AGE_MS;
  if (credential.lane === 'custom') return renewCustomSignIn(credential, input, now, refreshIfObtainedBefore);
  try {
    if (credential.lane === 'mcp') {
      await resolveMcpOAuthAccessToken({ ref: credential.ref, serverUrl: credential.serverUrl, refreshIfObtainedBefore }, {
        ...shared,
        ...mcpOAuthLifecycleDependencies(input.config, input.settings, credential.workspaceId),
        validateConnection: (_ref, serverUrl, _revision, attemptId) =>
          isCurrentCredential(input.config, credential, serverUrl, attemptId),
      });
    } else {
      await resolveApiOAuthAccessToken({ ref: credential.ref, provider: credential.provider, refreshIfObtainedBefore }, {
        ...shared,
        ...apiOAuthLifecycleDependencies(input.config, input.settings, credential.workspaceId),
        validateConnection: (_ref, provider, _revision, attemptId) =>
          isCurrentCredential(input.config, credential, provider, attemptId),
      });
    }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : undefined;
    if (code === 'oauth_unavailable') return 'unavailable';
    if (code === 'reauthorization_required') return 'rejected';
    if (code === 'connection_missing' || code === 'oauth_attempt_superseded') return 'skipped';
    console.warn(`[chickpea] OAuth keep-alive could not renew a credential (${
      code && /^[a-z_]{1,64}$/.test(code) ? code : 'unexpected_error'
    })`);
    return 'failed';
  }
  return renewed ? 'renewed' : 'skipped';
}

/** Every refreshable-lane OAuth credential that is currently expected to work. */
async function listOAuthCredentials(config: ConfigStore): Promise<KeepAliveCredential[]> {
  const credentials: KeepAliveCredential[] = [];
  for (const { workspaceId } of await config.listWorkspaceInstallations()) {
    for (const account of await config.listConnectionAccounts(workspaceId)) {
      if (account.lifecycle !== 'ready' || account.policy.kind === 'managed' ||
          account.policy.authMode !== 'oauth') continue;
      const ref = connectionAccountOAuthRef(account.id);
      if (account.policy.kind === 'mcp') {
        const validated = validateMcpUrl(account.policy.url);
        if (validated.ok) credentials.push({ lane: 'mcp', ref, workspaceId, serverUrl: validated.url });
      } else if (account.policy.oauthProvider === 'google') {
        credentials.push({ lane: 'api', ref, workspaceId, provider: account.policy.oauthProvider });
      } else if (isCustomSignIn(account.policy) && customSignInGrant(account.policy) === 'authorization_code' &&
          sendableByThisBuild(account.policy)) {
        // Client credentials gets a new token when a request needs one, never by a refresh token.
        credentials.push({ lane: 'custom', ref, workspaceId, accountId: account.id });
      }
    }
  }
  // Per-Agent connections that predate connection accounts. One without a
  // credential reference has no sign-in to renew.
  for (const agent of await config.listAgents()) {
    for (const server of agent.mcpServers) {
      if (!server.enabled || server.authMode !== 'oauth' || server.lifecycleStatus !== 'ready' ||
          !validConnectionCredentialRef(server.credentialRef)) continue;
      const validated = validateMcpUrl(server.url);
      if (validated.ok) {
        credentials.push({
          lane: 'mcp',
          ref: boundMcpCredentialRef(agent.id, server),
          serverUrl: validated.url,
        });
      }
    }
    for (const connection of agent.apiConnections) {
      if (!connection.enabled || connection.authMode !== 'oauth' || connection.oauthProvider !== 'google' ||
          (connection.lifecycleStatus !== undefined && connection.lifecycleStatus !== 'ready') ||
          !validConnectionCredentialRef(connection.credentialRef)) continue;
      credentials.push({
        lane: 'api',
        ref: boundApiCredentialRef(agent.id, connection),
        provider: connection.oauthProvider,
      });
    }
  }
  return credentials;
}

/** The credential's connection still exists, is ready, and targets the same server. */
async function isCurrentCredential(
  config: ConfigStore,
  credential: KeepAliveCredential,
  target: string,
  attemptId: string | undefined,
): Promise<boolean> {
  const accountId = connectionAccountIdFromOAuthRef(credential.ref);
  if (accountId) {
    const account = credential.workspaceId === undefined
      ? undefined
      : (await config.listConnectionAccounts(credential.workspaceId)).find(({ id }) => id === accountId);
    if (!account || account.lifecycle !== 'ready' || account.policy.kind === 'managed' ||
        account.policy.authMode !== 'oauth' ||
        (attemptId !== undefined && account.policy.oauthAttemptId !== attemptId)) return false;
    if (account.policy.kind === 'mcp') {
      return credential.lane === 'mcp' && sameMcpServerUrl(account.policy.url, target);
    }
    return credential.lane === 'api' && account.policy.oauthProvider === target;
  }
  try {
    const agent = await config.getAgent(credential.ref.agentId);
    if (credential.lane === 'mcp') {
      const server = agent.mcpServers.find(({ id }) => id === credential.ref.connectionId);
      return !!server && server.enabled && server.authMode === 'oauth' &&
        (credential.ref.credentialRef === undefined ||
          server.credentialRef === credential.ref.credentialRef) &&
        server.lifecycleStatus === 'ready' && sameMcpServerUrl(server.url, target);
    }
    const connection = agent.apiConnections.find(({ id }) => id === credential.ref.connectionId);
    return !!connection && connection.enabled && connection.authMode === 'oauth' &&
      credential.ref.credentialRef !== undefined &&
      connection.credentialRef === credential.ref.credentialRef &&
      connection.oauthProvider === target;
  } catch {
    return false;
  }
}

function tokenKey(credential: KeepAliveCredential): string {
  return credential.lane === 'mcp'
    ? mcpOAuthSettingKeys(credential.ref)[2]
    : apiOAuthSettingKeys(credential.ref)[2];
}

/**
 * Issue time of a credential worth keeping alive: one with a refresh token and
 * an expiring access token. A custom sign-in with an expiring token and no
 * refresh token also gets its expiry, when it is turned off as not renewable.
 * Unreadable records are left to the turn path, which reports them.
 */
function renewalState(
  lane: KeepAliveCredential['lane'],
  raw: string | undefined,
): { obtainedAt: number; expiresAt?: number } | undefined {
  if (!raw) return undefined;
  try {
    const bundle: unknown = JSON.parse(raw);
    if (!bundle || typeof bundle !== 'object') return undefined;
    const record = bundle as Record<string, unknown>;
    const tokens = (lane === 'mcp' ? record.tokens : record) as Record<string, unknown> | undefined;
    const refreshToken = lane === 'mcp' ? tokens?.refresh_token : tokens?.refreshToken;
    const expiresIn = lane === 'mcp' ? tokens?.expires_in : tokens?.expiresIn;
    if (typeof expiresIn !== 'number' || typeof record.obtainedAt !== 'number') return undefined;
    if (typeof refreshToken === 'string') return { obtainedAt: record.obtainedAt };
    return lane === 'custom' && refreshToken === undefined
      ? { obtainedAt: record.obtainedAt, expiresAt: record.obtainedAt + expiresIn * 1_000 }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A custom authorization-code sign-in's renewal, through the same leased,
 * compare-and-set refresh a turn uses. A refused refresh token, a refused app
 * or an expiry with no way to renew turns the connection off with why and
 * pauses its schedules, as on a turn; a 5xx, a 429 or a network failure
 * changes nothing.
 */
async function renewCustomSignIn(
  credential: Extract<KeepAliveCredential, { lane: 'custom' }>,
  input: Parameters<typeof runOAuthKeepAliveSweep>[0],
  now: () => number,
  renewIfObtainedBefore: number,
): Promise<'renewed' | 'unavailable' | 'rejected' | 'skipped' | 'failed'> {
  const [custom, { renewalRefusalAttention }, { attentionNow, markConnectionAccountNeedsAttention }] = await Promise.all([
    import('../config/api-oauth-custom.ts'),
    import('./connection-token.ts'),
    import('./store.ts'),
  ]);
  const before = await input.settings.getSetting(tokenKey(credential));
  try {
    const token = await custom.resolveCustomApiAccessToken({
      account: async () => (await input.config.listConnectionAccounts(credential.workspaceId))
        .find(({ id, lifecycle }) => id === credential.accountId && lifecycle === 'ready'),
      renewIfObtainedBefore,
      onRenewalRefused: async (account, refusal) => {
        await markConnectionAccountNeedsAttention(input.config, account, attentionNow(renewalRefusalAttention(refusal)));
      },
    }, { settings: input.settings, now, ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}) });
    const was = before === undefined ? undefined : custom.parseCustomApiOAuthTokens(before)?.accessToken;
    return token !== was ? 'renewed' : 'skipped';
  } catch (error) {
    if (!(error instanceof custom.CustomApiTokenError)) {
      console.warn('[chickpea] OAuth keep-alive could not renew a credential (unexpected_error)');
      return 'failed';
    }
    switch (error.failure) {
      case 'unavailable': return 'unavailable';
      case 'sign_in_expired': case 'not_renewable': case 'client_rejected': case 'grant_refused': return 'rejected';
      case 'not_usable': return 'skipped';
      default:
        console.warn(`[chickpea] OAuth keep-alive could not renew a credential (${error.failure})`);
        return 'failed';
    }
  }
}
