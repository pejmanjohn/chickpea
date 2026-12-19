import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  completeApiOAuthAuthorization,
  resolveApiOAuthAccessToken,
  saveApiOAuthClient,
  startApiOAuthAuthorization,
} from '../src/config/api-oauth.ts';
import { encryptedSettingsStore } from './helpers/connection-secrets.ts';

const REF = { agentId: 'agent_google', connectionId: 'google-workspace' };
const CALLBACK_URL = 'https://chickpea.example.test/oauth/api/callback';

/**
 * Google's sign-in as it reaches Google, byte for byte: the authorization
 * redirect, the code exchange, the identity read and a refresh. A custom
 * sign-in sits beside this engine and must never change what Google sees.
 */
test('Google\'s authorize, token, identity and refresh requests are pinned byte for byte', async () => {
  const settings = encryptedSettingsStore();
  const sent: string[] = [];
  let now = 1_800_000_000_000;
  let nonce = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const headers = [...request.headers].map(([name, value]) => `${name}: ${value}`).sort().join('\n');
    sent.push(`${request.method} ${request.url}\n${headers}\n\n${await request.text()}`);
    if (request.url === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json({ email: 'operator@example.com' });
    const grant = new URLSearchParams(await new Request(input, init).text()).get('grant_type');
    return Response.json(grant === 'authorization_code'
      ? { access_token: 'access-initial', refresh_token: 'refresh-initial', token_type: 'Bearer', expires_in: 1 }
      : { access_token: 'access-refreshed', token_type: 'Bearer', expires_in: 3600 });
  };
  const dependencies = { settings, fetchFn, now: () => now, randomId: () => `nonce-${++nonce}` };
  try {
    await saveApiOAuthClient(REF, { provider: 'google', clientId: 'google-client-id', clientSecret: 'google-client-secret' }, settings, 'system');
    const started = await startApiOAuthAuthorization({
      ref: REF, provider: 'google', callbackUrl: CALLBACK_URL,
      scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/calendar.events'],
    }, dependencies);
    assert.equal(started.authorizationUrl.href, 'https://accounts.google.com/o/oauth2/v2/auth?client_id=google-client-id&redirect_uri=https%3A%2F%2Fchickpea.example.test%2Foauth%2Fapi%2Fcallback&response_type=code&scope=openid+email+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fgmail.readonly+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcalendar.events&access_type=offline&prompt=consent&state=eyJhIjoiYWdlbnRfZ29vZ2xlIiwiYyI6Imdvb2dsZS13b3Jrc3BhY2UiLCJwIjoiZ29vZ2xlIiwibiI6Im5vbmNlLTEifQ&code_challenge=DPWCTgfN6leIwJoCYchd9G0SsM1ScsSVU4jEKXtyPBs&code_challenge_method=S256');
    await completeApiOAuthAuthorization({ code: 'provider-code', state: started.state }, dependencies);
    now += 2_000;
    assert.equal(await resolveApiOAuthAccessToken({ ref: REF, provider: 'google' }, dependencies), 'access-refreshed');
    assert.deepEqual(sent, [
      'POST https://oauth2.googleapis.com/token\ncontent-type: application/x-www-form-urlencoded\n\n' +
        'client_id=google-client-id&client_secret=google-client-secret&code=provider-code' +
        '&code_verifier=nonce-2-nonce-3-nonce-4-nonce-5-nonce-6-nonce-7-nonce-8-nonce-9&grant_type=authorization_code' +
        '&redirect_uri=https%3A%2F%2Fchickpea.example.test%2Foauth%2Fapi%2Fcallback',
      'GET https://openidconnect.googleapis.com/v1/userinfo\nauthorization: Bearer access-initial\n\n',
      'POST https://oauth2.googleapis.com/token\ncontent-type: application/x-www-form-urlencoded\n\n' +
        'client_id=google-client-id&client_secret=google-client-secret&grant_type=refresh_token&refresh_token=refresh-initial',
    ]);
  } finally {
    settings.close();
  }
});
