import { CoreError } from '../core-error.ts';
import { codexAuth, codexClaims } from '../sandbox/native/codex-auth.ts';
import { readBoundedRequestBody } from '../security/request-body-limit.ts';
const deviceTimeout = 10_000;

// The issuer and public client belong to this credential format. Never take
// either, or a callback URL, from a request or a device response.
const issuer = 'https://auth.openai.com';
const client = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const verificationUri = issuer + '/codex/device';
export class AuthorizationFailed extends CoreError {}

function field(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 16384 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new AuthorizationFailed();
  }
  return value;
}

async function post(send: typeof fetch, path: string, body: Record<string, string> | URLSearchParams, deadline: number) {
  const until = Math.min(Date.now() + deviceTimeout, deadline);
  if (until <= Date.now()) throw new Error('unavailable');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('unavailable'));
    }, until - Date.now());
  });
  const read = async () => {
    const response = await send(issuer + path, {
      method: 'POST', redirect: 'manual', signal: controller.signal,
      ...(body instanceof URLSearchParams ? { body } :
        { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => undefined);
      if (response.redirected) throw new AuthorizationFailed();
      if (path === '/api/accounts/deviceauth/token' && [403, 404].includes(response.status)) return null;
      if (response.status === 429 || response.status >= 500 || response.status === 408) throw new Error('unavailable');
      throw new AuthorizationFailed();
    }
    const result = await readBoundedRequestBody(response, 65536);
    if (!result.ok || !result.body) throw new AuthorizationFailed();
    try {
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.body));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* No upstream data in errors. */ }
    throw new AuthorizationFailed();
  };
  try {
    const result = await Promise.race([read(), timeout]);
    if (Date.now() >= until) throw new Error('unavailable');
    return result;
  } finally {
    clearTimeout(timer);
  }
}

export async function requestDevice(send: typeof fetch, deadline: number) {
  const value = await post(send, '/api/accounts/deviceauth/usercode', { client_id: client }, deadline);
  if (value?.user_code !== undefined && value.usercode !== undefined) throw new AuthorizationFailed();
  const seconds = value?.interval === undefined ? '0' : value.interval;
  if (typeof seconds !== 'string' || !/^\d+$/.test(seconds.trim()) || Number(seconds) > 60) {
    throw new AuthorizationFailed();
  }
  return { deviceAuthId: field(value?.device_auth_id), userCode: field(value?.user_code ?? value?.usercode),
    interval: (Number(seconds) || 5) * 1000 };
}

export async function pollDevice(send: typeof fetch, deadline: number, deviceAuthId: string, userCode: string) {
  const value = await post(send, '/api/accounts/deviceauth/token', {
    device_auth_id: field(deviceAuthId), user_code: field(userCode),
  }, deadline);
  if (!value) return;
  field(value.code_challenge);
  return { code: field(value.authorization_code), code_verifier: field(value.code_verifier) };
}

// Decode only a direct response from the pinned exchange. These claims
// identify the vendor account, never a Chickpea user or session.
function claims(token: string) {
  const claims = codexClaims(token);
  if (!claims) throw new AuthorizationFailed();
  return { accountId: field(claims.accountId), exp: claims.exp };
}

export async function exchangeDevice(send: typeof fetch, deadline: number, grant: { code: string; code_verifier: string }) {
  const at = Date.now();
  const value = await post(send, '/oauth/token', new URLSearchParams({
    grant_type: 'authorization_code', client_id: client, ...grant, redirect_uri: issuer + '/deviceauth/callback',
  }), deadline);
  const accessToken = field(value?.access_token);
  const refreshToken = field(value?.refresh_token);
  const { accountId, exp } = claims(accessToken);
  const id = claims(field(value?.id_token));
  if (id.accountId !== accountId || accountId === 'synthetic-account' || accessToken.startsWith('cpe-codex-') ||
      !codexAuth(JSON.stringify({ accessToken, accountId })) || !Number.isSafeInteger(exp) || !Number.isSafeInteger(exp * 1000) ||
      (value?.token_type !== undefined && value.token_type !== 'Bearer')) throw new AuthorizationFailed();
  const ttl = value?.expires_in;
  const expiresAt = typeof ttl === 'number' && Number.isSafeInteger(ttl) && ttl > 0 ?
    Math.min(exp * 1000, at + ttl * 1000) : exp * 1000;
  if (expiresAt <= Date.now()) throw new AuthorizationFailed();
  return { accessToken, refreshToken, accountId, expiresAt };
}

// Only fixed classifications may leave the issuer response parser on failure.
export type RefreshFailure =
  | { outcome: 'lost' }
  | { outcome: 'transient'; class: 'redirect' | 'server' | 'client' | 'invalid' | 'timeout' | 'network' }
  | { outcome: 'retired'; class: 'unauthorized' | 'grant' | 'expired' | 'reused' | 'invalidated' | 'account' };
type RefreshResult = RefreshFailure | {
  refreshToken: string; access?: { accessToken: string; expiresAt: number };
};

function rejection(body: { error?: string | { code?: unknown }; code?: unknown }): RefreshFailure {
  const code = typeof body.error === 'string' ? body.error : body.error?.code ?? body.code;
  switch (typeof code === 'string' && code.toLowerCase()) {
    case 'invalid_grant': return { outcome: 'retired', class: 'grant' };
    case 'refresh_token_expired': return { outcome: 'retired', class: 'expired' };
    case 'refresh_token_reused': return { outcome: 'retired', class: 'reused' };
    case 'refresh_token_invalidated': return { outcome: 'retired', class: 'invalidated' };
    default: return { outcome: 'transient', class: 'client' };
  }
}

export async function refreshCodex(send: typeof fetch, deadline: number, accountId: string, refreshToken: string): Promise<RefreshResult> {
  const controller = new AbortController();
  const { promise, resolve } = Promise.withResolvers<RefreshFailure>();
  const timer = setTimeout(() => {
    controller.abort();
    resolve({ outcome: 'transient', class: 'timeout' });
  }, deadline - Date.now());
  const attempt = async (): Promise<RefreshResult> => {
    const response = await send(issuer + '/oauth/token', {
      method: 'POST', redirect: 'manual', signal: controller.signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: client, grant_type: 'refresh_token', refresh_reason: 'proactive_expiry', refresh_token: refreshToken }),
    });
    const clientError = response.status >= 400 && response.status < 500;
    if (response.redirected || response.status === 401 || (!response.ok && !clientError)) {
      void response.body?.cancel().catch(() => undefined);
      if (response.redirected || response.status < 400) return { outcome: 'transient', class: 'redirect' };
      return response.status === 401 ? { outcome: 'retired', class: 'unauthorized' } : { outcome: 'transient', class: 'server' };
    }
    const result = await readBoundedRequestBody(response, 65536).catch(() => undefined);
    if (!result) return { outcome: 'lost' };
    const invalid = { outcome: 'transient', class: 'invalid' } as const;
    if (!result.ok || !result.body) return invalid;
    try {
      const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.body));
      if (clientError) return rejection(body);
      if (body.access_token == null) {
        return body.refresh_token == null ? invalid : { refreshToken: field(body.refresh_token) };
      }
      const accessToken = field(body.access_token);
      const { accountId: received, exp } = claims(accessToken);
      if (received !== accountId) return { outcome: 'retired', class: 'account' };
      const expiresAt = exp * 1000;
      if (!Number.isSafeInteger(exp) || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
          accessToken.startsWith('cpe-codex-') || !codexAuth(JSON.stringify({ accessToken, accountId }))) return invalid;
      return { access: { accessToken, expiresAt }, refreshToken: body.refresh_token == null ? refreshToken : field(body.refresh_token) };
    } catch { return invalid; }
  };
  try {
    // A complete answer already in hand can still win the conditional commit.
    return await Promise.race([attempt(), promise]);
  } catch {
    return { outcome: 'transient', class: 'network' };
  } finally {
    clearTimeout(timer);
  }
}
