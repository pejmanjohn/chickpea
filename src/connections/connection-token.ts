/**
 * A connection whose token Chickpea gets and renews (a custom API's own OAuth
 * sign-in, by client credentials or a person's authorization code, U8) sends it at the last step before a request leaves,
 * after every route, method and authority check (config/egress.ts), never as
 * a static header and never in the shell. A 401 renews it once and sends the
 * request again when its body can be sent again. Every token it sends comes
 * off the URL, headers and error that come back; the body is the caller's to
 * redact with the same values (connections/access.ts). Callers load this
 * module on first use, so Worker startup never pays for it.
 */
import type { SecureFetch } from 'just-bash';

import type { ConnectionFetchResult, ConnectorToken } from '../config/egress.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { ConfigStore } from '../config/store.ts';
import type { CustomRenewalRefusal } from '../config/api-oauth-custom.ts';
import type { ApiConnectionConfig, ConnectionAccount, ConnectionAttentionCode } from '../config/types.ts';
import { resolveEffectiveConnectionAccounts } from './runtime.ts';
import { attentionNow, markConnectionAccountNeedsAttention } from './store.ts';
import { CREDENTIAL_REPLACEMENT } from '../security/content-validation.ts';
import { cleanedError } from './query-key.ts';
import { MIN_REDACTED_SECRET_LENGTH, secretForms } from './response.ts';

type SendOptions = Parameters<SecureFetch>[1];

/** Every form of every token `token` has sent, longest first, as redaction needs them. */
export function tokenSecrets(token: Pick<ConnectorToken, 'prefix' | 'sent'>): string[] {
  return [...new Set(token.sent.flatMap((value) => [token.prefix + value, ...secretForms(value)]))]
    .filter((form) => form.length >= MIN_REDACTED_SECRET_LENGTH)
    .sort((left, right) => right.length - left.length);
}

/** Text with every token `token` has sent taken out. */
export function tokenCleaner(token: Pick<ConnectorToken, 'prefix' | 'sent'>): (text: string) => string {
  return (text) => tokenSecrets(token).reduce((value, secret) => value.split(secret).join(CREDENTIAL_REPLACEMENT), text);
}

/**
 * Sends a connection fetch's request with the connection's current token in
 * its header. A 401 renews the token, which the token limits to once a minute,
 * and sends the request once more with the new one when its body can be sent
 * again; a streamed body can't, so that answer says the token was renewed and
 * the request not sent again.
 */
export async function sendWithToken(
  token: ConnectorToken,
  delegate: SecureFetch,
  url: string,
  options: SendOptions,
): Promise<ConnectionFetchResult> {
  const clean = tokenCleaner(token);
  const send = async (value: string) => {
    try {
      return await delegate(url, { ...options, headers: withHeader(options?.headers, token.header, token.prefix + value) });
    } catch (error) {
      throw cleanedError(error, clean);
    }
  };
  const first = await currentToken(token, clean);
  const answered = await send(first);
  if (answered.status !== 401) return cleaned(answered, clean);
  let renewed: string;
  try {
    renewed = await token.current(first);
  } catch {
    // No new token: the service's refusal stands, and the connection's state is the renewal's to decide.
    return cleaned(answered, clean);
  }
  if (renewed === first) return cleaned(answered, clean);
  if (!resendable(options)) return { ...cleaned(answered, clean), tokenRenewedNotResent: true };
  return cleaned(await send(renewed), clean);
}

async function currentToken(token: ConnectorToken, clean: (text: string) => string): Promise<string> {
  try {
    return await token.current();
  } catch (error) {
    // A token request's own error holds no token (config/api-oauth-custom.ts), and its failure and evidence say
    // what to do next, so it goes on whole.
    throw error instanceof Error && error.name === 'CustomApiTokenError' ? error : cleanedError(error, clean);
  }
}

/** A body that can be sent a second time: none, text or bytes, or a Blob. A stream is read once. */
function resendable(options: SendOptions): boolean {
  const body = (options as { body?: unknown } | undefined)?.body;
  return body === undefined || typeof body === 'string' || body instanceof Uint8Array || body instanceof ArrayBuffer ||
    (typeof Blob !== 'undefined' && body instanceof Blob);
}

/** The request's headers with `name` set to `value`, in place of any header of that name in any case. */
function withHeader(headers: NonNullable<SendOptions>['headers'], name: string, value: string): Headers {
  const result = new Headers(headers);
  result.set(name, value);
  return result;
}

function cleaned(result: Awaited<ReturnType<SecureFetch>>, clean: (text: string) => string): ConnectionFetchResult {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(result.headers)) headers[name] = clean(value);
  return { ...result, url: clean(result.url), headers };
}

/**
 * A custom API sign-in's token for one connection, by either grant, resolved
 * at each request by the renewal the API lane keeps (config/api-oauth-custom.ts).
 * On the runtime path, a renewal that can't succeed until a person acts turns
 * the connection off by `onRenewalRefused`; a check passes none.
 */
export function customSignInToken(input: {
  header: string;
  prefix: string;
  /** The connection's account as the actor may use it now; undefined once it can't. */
  account: () => Promise<ConnectionAccount | undefined>;
  settings: SettingsStore;
  onRenewalRefused?: (account: ConnectionAccount, refusal: CustomRenewalRefusal) => Promise<void>;
  /**
   * The connection signs a person in (authorization code). Its token errors say
   * so even once the account is gone from `account`, as after a demotion.
   */
  signsIn?: boolean;
  /** Test seam; production asks the token endpoint through the guarded fetch on the running target. */
  fetchFn?: typeof fetch;
}): ConnectorToken {
  const sent: string[] = [];
  return {
    header: input.header,
    prefix: input.prefix,
    sent,
    async current(rejected) {
      const { CustomApiTokenError, resolveCustomApiAccessToken } = await import('../config/api-oauth-custom.ts');
      const value = await resolveCustomApiAccessToken({
        account: input.account,
        ...(rejected !== undefined ? { rejectedToken: rejected } : {}),
        ...(input.onRenewalRefused ? { onRenewalRefused: input.onRenewalRefused } : {}),
      }, { settings: input.settings, ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}) }).catch((error: unknown) => {
        throw input.signsIn && error instanceof CustomApiTokenError && !error.signsIn
          ? new CustomApiTokenError(error.failure, error.evidence, true)
          : error;
      });
      if (!sent.includes(value)) sent.push(value);
      return value;
    },
  };
}

/** Why a refused renewal turned a connection off (connections/health-view.ts says each to the person). */
export function renewalRefusalAttention(refusal: CustomRenewalRefusal): ConnectionAttentionCode {
  switch (refusal) {
    case 'client_rejected':
    case 'grant_refused': return 'oauth_client_rejected';
    case 'sign_in_expired': return 'sign_in_expired';
    case 'not_renewable': return 'sign_in_not_renewable';
  }
}

/**
 * A custom API sign-in's token for a turn's actor: resolved at each request
 * from the account as the actor may use it then. A renewal refused until a
 * person acts turns off the account it answered, with why (D2 N18:
 * invalid_client has already forgotten the secret; unauthorized_client keeps
 * it; a refused refresh token is deleted).
 */
export function turnCustomSignInToken(input: {
  agentId: string;
  connection: Pick<ApiConnectionConfig, 'id' | 'headerName' | 'headerValuePrefix' | 'oauthGrant'>;
  config: ConfigStore;
  settings: SettingsStore;
  workspaceId: string;
  actorMembershipId: string;
  /**
   * Whether the connection is still the one the turn mounted, for this actor
   * (the route's own authority check). Read before a stored token is used and
   * after a renewal, so a token is never placed on a request whose destination
   * an edit moved while the token waited on a renewal.
   */
  mounted: () => Promise<boolean>;
  /** Test seam; production asks the token endpoint through the guarded fetch on the running target. */
  fetchFn?: typeof fetch;
}): ConnectorToken {
  const { agentId, connection, config, workspaceId, actorMembershipId } = input;
  return customSignInToken({
    header: connection.headerName,
    prefix: signInTokenPrefix(connection),
    // A custom sign-in without a grant signs a person in (customSignInGrant).
    signsIn: connection.oauthGrant !== 'client_credentials',
    settings: input.settings,
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    account: async () => {
      if (!(await input.mounted())) return undefined;
      return (await resolveEffectiveConnectionAccounts({ config, workspaceId, agentId, actorMembershipId }))
        .find(({ account }) => account.id === connection.id)?.account;
    },
    onRenewalRefused: async (account, refusal) => {
      await markConnectionAccountNeedsAttention(config, account, attentionNow(renewalRefusalAttention(refusal)));
    },
  });
}

/** The text before a custom sign-in's token: its prefix, or "Bearer " when it names none, the only kind it sends. */
export function signInTokenPrefix(policy: { headerValuePrefix?: string | undefined }): string {
  return policy.headerValuePrefix || 'Bearer ';
}
