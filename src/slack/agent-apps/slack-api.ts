/**
 * The Slack calls an Agent app's lifecycle makes, parsed into domain results.
 * Nothing here returns a raw payload, and no error carries a token.
 */
import { slackCode } from '../../observability/error-facts.ts';
import { readBoundedText } from '../../http/bounded-body.ts';
import { createdSlackApp, safeSlackError } from '../app-creation.ts';
import type { SlackAppCreateManifest, SlackAppManifest } from '../app-manifest.ts';
import { webConversationRefusal } from '../web-conversation-id.ts';

const SLACK_API = 'https://slack.com/api';
const MAX_RESPONSE_BYTES = 64 * 1_024;
const ICON_TIMEOUT_MS = 5_000;
/**
 * Per call that retires a pair Chickpea no longer keeps, where an unanswered
 * call loses nothing. Retiring one pair makes at most five such calls (a
 * rotation and two revokes, each tried twice), and a removal whose second try
 * retires a second pair ten, so at worst 50 s, under the 100 s Cloudflare
 * waits for a response. A paste retires at most one pair, 25 s, after its own
 * rotation, which has no limit.
 */
const RETIRE_TIMEOUT_MS = 5_000;
const SLACK_ID = /^[A-Z][A-Z0-9]{1,63}$/;
const MAX_PROBLEMS = 5;
const MAX_PROBLEM_TEXT = 200;
/** Slack answers these for a bot whose app is gone or whose token is dead. */
const BOT_GONE = new Set(['account_inactive', 'invalid_auth', 'token_revoked', 'not_authed', 'app_not_installed']);

/**
 * One entry of the list Slack sends with `invalid_manifest`: where in the
 * manifest, and what is wrong unless saying so quotes the manifest itself.
 */
export interface SlackManifestProblem {
  readonly message?: string;
  readonly pointer: string;
}

/** Slack answered the request and said no. */
export class SlackRefused extends Error {
  readonly name = 'SlackRefused';
  constructor(readonly method: string, readonly code: string, readonly errors: readonly SlackManifestProblem[] = []) {
    super(`Slack refused ${method}: ${code}`);
  }
}

export type AgentAppSlackStep = 'rotate' | 'revoke' | 'release_handle' | 'create' | 'export' | 'update' | 'icon' | 'exchange' | 'uninstall' | 'delete' | 'invite' | 'join' | 'restore_handle';

// Slack controls both the explanation and the JSON pointer. Keep only
// locations in the manifest we send, never arbitrary field names or values.
const MANIFEST_FIELDS = new Set([
  'display_information', 'name', 'description', 'background_color', 'features', 'app_home',
  'home_tab_enabled', 'messages_tab_enabled', 'messages_tab_read_only_enabled', 'bot_user',
  'display_name', 'always_online', 'agent_view', 'agent_description', 'suggested_prompts',
  'title', 'message', 'oauth_config', 'redirect_urls', 'scopes', 'bot', 'user', 'settings',
  'org_deploy_enabled', 'socket_mode_enabled', 'token_rotation_enabled', 'is_mcp_enabled',
  'event_subscriptions', 'request_url', 'bot_events', 'interactivity', 'is_enabled',
]);

/** One structured line per Slack refusal in an Agent app's lifecycle; for the operator, never the customer. */
export function logSlackRefusal(
  step: AgentAppSlackStep,
  ids: { agentId?: string; appId?: string; channelId?: string },
  refusal: { code: string; errors?: readonly SlackManifestProblem[] },
): void {
  console.warn({
    event: 'chickpea.agent_app.slack_refused',
    step,
    agentId: ids.agentId ?? null,
    appId: ids.appId ?? null,
    ...(ids.channelId ? { channelId: ids.channelId } : {}),
    code: slackCode(refusal.code),
    errors: (refusal.errors ?? []).slice(0, MAX_PROBLEMS).map(({ pointer }) => ({
      pointer: pointer.startsWith('/') && pointer.length <= MAX_PROBLEM_TEXT &&
        pointer.slice(1).split('/').every(key => MANIFEST_FIELDS.has(key) || /^\d{1,2}$/.test(key))
        ? pointer : 'unknown',
    })),
  });
}

/** Slack may or may not have done it; nothing repeats this call by itself. */
export class AmbiguousEffect extends Error {
  readonly name = 'AmbiguousEffect';
  constructor(readonly method: string, readonly reason: string) {
    super(`Slack's answer to ${method} is unknown: ${reason}`);
  }
}

/** Slack did not answer, or answered with an outage. */
export class SlackUnavailable extends Error {
  readonly name = 'SlackUnavailable';
  constructor(readonly method: string, readonly reason: string) {
    super(`Slack did not answer ${method}: ${reason}`);
  }
}

export interface RotatedConfigurationToken {
  accessToken: string;
  refreshToken: string;
  teamId: string;
  expiresAt: number;
}

export interface CreatedAgentApp {
  appId: string;
  clientId: string;
  clientSecret: string;
  signingSecret: string;
}

export interface AgentAppGrant {
  botToken: string;
  botUserId: string;
  teamId: string;
  appId: string;
  /** The person who chose Allow in Slack. */
  installerUserId: string;
  scopes: string[];
}

export interface AgentAppSlackApi {
  /**
   * `retiring` puts a time limit on the call. A rotation whose pair is kept
   * has none: Slack answering after the limit would have rotated, and the
   * stored refresh token would be spent with its successor dropped.
   */
  rotate(refreshToken: string, options?: { retiring?: boolean }): Promise<RotatedConfigurationToken>;
  /**
   * auth.revoke on a configuration access token, sent with no other credential; one already revoked is done. Only
   * retiring a pair revokes, so it always has the time limit. Chickpea never revokes a refresh token: see `retirePair`.
   */
  revoke(token: string): Promise<void>;
  /** Throws AmbiguousEffect when Slack's answer is unknown and SlackRefused when it said no. */
  create(token: string, manifest: SlackAppCreateManifest): Promise<CreatedAgentApp>;
  /** The bot scopes the app's own definition in Slack holds, from its exported manifest. */
  definedBotScopes(token: string, appId: string): Promise<string[]>;
  update(token: string, appId: string, manifest: SlackAppManifest): Promise<void>;
  setIcon(token: string, appId: string, png: Uint8Array<ArrayBuffer>): Promise<void>;
  exchange(input: { clientId: string; clientSecret: string; code: string; redirectUri: string }): Promise<AgentAppGrant>;
  uninstall(input: { clientId: string; clientSecret: string; botToken: string }): Promise<'removed' | 'absent'>;
  delete(token: string, appId: string): Promise<'deleted' | 'absent'>;
  /** auth.test with an app's own bot token: false when Slack refuses it as revoked, inactive or invalid. */
  botInstalled(botToken: string): Promise<boolean>;
}

export interface AgentAppSlackApiOptions {
  fetch?: typeof fetch;
  apiBaseUrl?: string;
  /** For tests. */
  retireTimeoutMs?: number;
}

type Answer =
  | { kind: 'ok'; payload: Record<string, unknown> }
  | { kind: 'refused'; code: string; errors: SlackManifestProblem[] }
  | { kind: 'unavailable'; reason: string };

export function createAgentAppSlackApi(options: AgentAppSlackApiOptions = {}): AgentAppSlackApi {
  const fetchImpl = options.fetch ?? fetch;
  const base = options.apiBaseUrl?.trim().replace(/\/+$/, '') || SLACK_API;
  const url = (method: string): string => `${base}/${method}`;
  const retireTimeoutMs = options.retireTimeoutMs ?? RETIRE_TIMEOUT_MS;

  async function call(method: string, init: RequestInit, manifest?: SlackAppCreateManifest | SlackAppManifest): Promise<Answer> {
    const refusal = webConversationRefusal(init.body);
    if (refusal) return { kind: 'refused', code: refusal, errors: [] };
    let response: Response;
    try {
      response = await fetchImpl(url(method), init);
    } catch (error) {
      return { kind: 'unavailable', reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network_error' };
    }
    let payload: Record<string, unknown>;
    try {
      payload = asRecord(JSON.parse(await readBoundedText(response, {
        maxBytes: MAX_RESPONSE_BYTES,
        onOversize: () => new Error('oversize'),
        onMissingBody: () => new Error('empty'),
        fatalDecoder: true,
      })));
    } catch {
      return response.status >= 500
        ? { kind: 'unavailable', reason: `http_${response.status}` }
        : { kind: 'unavailable', reason: 'invalid_slack_response' };
    }
    if (response.ok && payload.ok === true) return { kind: 'ok', payload };
    const code = safeSlackError(payload.error);
    if (response.status >= 500 || code === 'fatal_error' || code === 'internal_error' || code === 'service_unavailable') {
      return { kind: 'unavailable', reason: code || `http_${response.status}` };
    }
    return {
      kind: 'refused',
      code: code || (response.status === 429 ? 'ratelimited' : `http_${response.status}`),
      // `errors` is Slack's list for `invalid_manifest`; on any other call it could quote what was sent.
      errors: manifest ? manifestProblems(payload.errors, manifest) : [],
    };
  }

  const json = (token: string, body: unknown): RequestInit => ({
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  });
  const form = (params: Record<string, string>, token?: string): RequestInit => ({
    method: 'POST',
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body: new URLSearchParams(params).toString(),
  });
  const tokenCall = (params: Record<string, string>, retiring: boolean): RequestInit => ({
    ...form(params),
    ...(retiring ? { signal: AbortSignal.timeout(retireTimeoutMs) } : {}),
  });

  function settled(method: string, answer: Answer): Record<string, unknown> {
    if (answer.kind === 'ok') return answer.payload;
    if (answer.kind === 'refused') throw new SlackRefused(method, answer.code, answer.errors);
    throw new SlackUnavailable(method, answer.reason);
  }

  return {
    async rotate(refreshToken, rotateOptions) {
      const payload = settled('tooling.tokens.rotate', await call('tooling.tokens.rotate', tokenCall({ refresh_token: refreshToken }, rotateOptions?.retiring === true)));
      const expires = payload.exp;
      const teamId = payload.team_id;
      if (typeof expires !== 'number' || !Number.isFinite(expires) || typeof teamId !== 'string' || !SLACK_ID.test(teamId)) {
        throw new SlackUnavailable('tooling.tokens.rotate', 'invalid_slack_response');
      }
      return {
        accessToken: requiredString(payload.token, 'tooling.tokens.rotate'),
        refreshToken: requiredString(payload.refresh_token, 'tooling.tokens.rotate'),
        teamId,
        expiresAt: expires * 1_000,
      };
    },

    async revoke(token) {
      const answer = await call('auth.revoke', tokenCall({ token }, true));
      if (answer.kind === 'refused' && answer.code === 'token_revoked') return;
      const payload = settled('auth.revoke', answer);
      if (payload.revoked !== true) throw new SlackUnavailable('auth.revoke', 'invalid_slack_response');
    },

    async create(token, manifest) {
      const answer = await call('apps.manifest.create', json(token, { manifest }), manifest);
      if (answer.kind === 'unavailable') throw new AmbiguousEffect('apps.manifest.create', answer.reason);
      if (answer.kind === 'refused') throw new SlackRefused('apps.manifest.create', answer.code, answer.errors);
      try {
        return createdSlackApp(answer.payload);
      } catch {
        throw new AmbiguousEffect('apps.manifest.create', 'incomplete_slack_success');
      }
    },

    async definedBotScopes(token, appId) {
      const payload = settled('apps.manifest.export', await call('apps.manifest.export', form({ app_id: appId }, token)));
      const scopes = asRecord(asRecord(asRecord(payload.manifest).oauth_config).scopes).bot;
      // An Agent app always holds bot scopes: an empty list is no answer, and sending it back would drop them all.
      if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((scope) => typeof scope === 'string' && scope.trim() !== '')) {
        throw new SlackUnavailable('apps.manifest.export', 'invalid_slack_response');
      }
      return scopes;
    },

    async update(token, appId, manifest) {
      settled('apps.manifest.update', await call('apps.manifest.update', json(token, { app_id: appId, manifest }), manifest));
    },

    async setIcon(token, appId, png) {
      const body = new FormData();
      body.set('app_id', appId);
      body.set('file', new Blob([png], { type: 'image/png' }), 'icon.png');
      settled('apps.icon.set', await call('apps.icon.set', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body,
        signal: AbortSignal.timeout(ICON_TIMEOUT_MS),
      }));
    },

    async exchange(input) {
      const answer = await call('oauth.v2.access', form({
        client_id: input.clientId,
        client_secret: input.clientSecret,
        code: input.code,
        redirect_uri: input.redirectUri,
      }));
      const payload = settled('oauth.v2.access', answer);
      const team = asRecord(payload.team);
      const teamId = team.id;
      const appId = payload.app_id;
      if (typeof teamId !== 'string' || !SLACK_ID.test(teamId) || typeof appId !== 'string' || !SLACK_ID.test(appId)) {
        throw new SlackUnavailable('oauth.v2.access', 'invalid_slack_response');
      }
      const scope = typeof payload.scope === 'string' ? payload.scope : '';
      return {
        botToken: requiredString(payload.access_token, 'oauth.v2.access'),
        botUserId: requiredString(payload.bot_user_id, 'oauth.v2.access'),
        teamId,
        appId,
        installerUserId: requiredString(asRecord(payload.authed_user).id, 'oauth.v2.access'),
        scopes: [...new Set(scope.split(',').map((item) => item.trim()).filter(Boolean))],
      };
    },

    async uninstall(input) {
      const answer = await call('apps.uninstall', form({ client_id: input.clientId, client_secret: input.clientSecret }, input.botToken));
      if (answer.kind === 'ok') return 'removed';
      if (answer.kind === 'refused' && BOT_GONE.has(answer.code)) return 'absent';
      settled('apps.uninstall', answer);
      return 'removed';
    },

    async delete(token, appId) {
      const answer = await call('apps.manifest.delete', json(token, { app_id: appId }));
      if (answer.kind === 'ok') return 'deleted';
      if (answer.kind === 'refused' && answer.code === 'app_not_found') return 'absent';
      settled('apps.manifest.delete', answer);
      return 'deleted';
    },

    async botInstalled(botToken) {
      const answer = await call('auth.test', form({}, botToken));
      if (answer.kind === 'refused' && BOT_GONE.has(answer.code)) return false;
      settled('auth.test', answer);
      return true;
    },
  };
}


/**
 * Slack's `errors` list, bounded. A URL in it becomes `<url>`: a Request URL
 * carries its app's path token. A message that quotes any of the manifest's
 * own strings is dropped, since those hold the Agent's name and description.
 */
function manifestProblems(value: unknown, manifest: SlackAppCreateManifest | SlackAppManifest): SlackManifestProblem[] {
  if (!Array.isArray(value)) return [];
  const quotable = stringsIn(manifest);
  return value.slice(0, MAX_PROBLEMS).map((entry) => {
    const problem = asRecord(entry);
    const pointer = problemText(problem.pointer);
    const message = typeof problem.message === 'string' ? problem.message.toLowerCase() : '';
    return quotable.some((text) => message.includes(text)) ? { pointer } : { message: problemText(problem.message), pointer };
  });
}

/** Every non-blank string in `value`, lowercased. */
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value.toLowerCase()] : [];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  return value && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : [];
}

function problemText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/https?:\/\/\S+/g, '<url>').replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, MAX_PROBLEM_TEXT);
}

function requiredString(value: unknown, method: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4_096) {
    throw new SlackUnavailable(method, 'invalid_slack_response');
  }
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
