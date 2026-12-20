import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { environmentAuthorityResponse } from '../src/admin/environment-authority.ts';
import { createAdminRoutes } from '../src/admin/routes.ts';
import type { GatewayInstallationAuthority } from '../src/slack/gateway/installation-authority.ts';
import type { GatewaySessionStatusSnapshot } from '../src/slack/gateway/session-runner.ts';

const NOW = Date.parse('2026-09-02T12:00:00.000Z');
const TOKEN = Buffer.alloc(32, 10).toString('base64url');
const VERSION = '11111111-2222-3333-4444-555555555555';
const fingerprint = (value: Buffer | string) => `sha256:${createHash('sha256').update(value).digest('hex')}`;

function fixture() {
  const installation: GatewayInstallationAuthority = {
    protocolVersion: 1, kind: 'installation.status', requestId: 'request',
    binding: { bindingId: 'binding', deploymentId: 'deployment', workspaceId: 'TAMBER',
      appId: 'ASHARED', botUserId: 'UBOT', installedAt: NOW },
    grantedScopes: ['users:read', 'chat:write'], grantedUserScopes: ['usergroups:write'],
    health: 'needs_attention', observedAt: NOW,
  };
  const auth: Record<string, unknown> = { ok: true, team_id: 'TAMBER', user_id: 'UBOT' };
  const session: GatewaySessionStatusSnapshot = {
    healthy: true, phase: 'healthy', detail: null, generation: 2, versionId: VERSION,
  };
  const env: Record<string, unknown> = {
    CHICKPEA_ENV_TARGET: 'amber', CHICKPEA_ENV_AUTHORITY_READ_TOKEN: TOKEN,
    CF_VERSION_METADATA: { id: VERSION },
    CHICKPEA_AUTH_SECRET: Buffer.alloc(32, 1).toString('base64url'),
    CHICKPEA_RECOVERY_TOKEN: Buffer.alloc(32, 2).toString('base64url'),
    CHICKPEA_SETUP_CAPABILITY_DIGEST: Buffer.alloc(32, 3).toString('base64url'),
    CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: 'current',
    CHICKPEA_CREDENTIAL_KEY_CURRENT: Buffer.alloc(32, 4).toString('base64url'),
  };
  const calls: string[] = [];
  const input = {
    authorization: `Bearer ${TOKEN}`, env, now: () => NOW,
    gateway: () => ({
      installationAuthority: async () => { calls.push('installation'); return installation; },
      call: async () => { calls.push('auth.test'); return auth; },
    }),
    session: async () => { calls.push('session'); return session; },
  };
  return { installation, auth, session, env, calls, input };
}

test('environment authority is disabled outside the fixed fleet and requires its separate token', async () => {
  for (const change of [
    { authorization: undefined }, { authorization: 'Bearer wrong' },
    { authorization: `Bearer ${'x'.repeat(43)}` },
    { env: {} }, { env: { ...fixture().env, CHICKPEA_ENV_TARGET: 'production' } },
    { env: { ...fixture().env, CHICKPEA_ENV_TARGET: 'fern' } },
  ]) {
    const f = fixture();
    const response = await environmentAuthorityResponse({ ...f.input, ...change });
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(f.calls, []);
  }
  // Exercises the actual route; no Admin sign-in or setup capability bypasses it.
  const app = createAdminRoutes();
  assert.equal((await app.request('http://localhost/internal/environment/authority')).status, 404);
});

test('environment authority projects only actual bindings and fresh Slack/version identity', async () => {
  const f = fixture();
  const response = await environmentAuthorityResponse(f.input);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    schemaVersion: 'chickpea-environment-runtime-authority/v2', target: 'amber',
    observedAt: new Date(NOW).toISOString(),
    secretFingerprints: {
      schemaVersion: 'chickpea-environment-runtime-secret-fingerprints/v2',
      sourceBindings: {
        auth: 'CHICKPEA_AUTH_SECRET', cookie: 'CHICKPEA_AUTH_SECRET',
        signing: 'slack.gateway.deploymentIdentity.v1.deploymentId',
        recovery: 'CHICKPEA_RECOVERY_TOKEN', setup: 'CHICKPEA_SETUP_CAPABILITY_DIGEST',
        encryption: 'CHICKPEA_CREDENTIAL_KEY_CURRENT_ID+CHICKPEA_CREDENTIAL_KEY_<ID>',
      },
      fingerprints: {
        auth: fingerprint(Buffer.alloc(32, 1)), cookie: fingerprint(Buffer.alloc(32, 1)),
        signing: fingerprint('deployment'), recovery: fingerprint(Buffer.alloc(32, 2)),
        setup: fingerprint(Buffer.alloc(32, 3)), encryption: fingerprint(Buffer.alloc(32, 4)),
      },
    },
    slack: { teamId: 'TAMBER', appId: 'ASHARED', botUserId: 'UBOT', replySenderId: 'UBOT',
      scopes: ['chat:write', 'users:read'] },
    transportAuthority: f.session,
  });
  assert.deepEqual(f.calls, ['installation', 'auth.test', 'session']);
});

test('Violet uses the same authenticated runtime authority contract', async () => {
  const f = fixture();
  f.env.CHICKPEA_ENV_TARGET = 'violet';
  const response = await environmentAuthorityResponse(f.input);
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { target: string }).target, 'violet');
});

test('environment authority reports only a fixed failure stage, never remote diagnostics or values', async () => {
  for (const [stage, mutate] of [
    ['installation', (f) => { f.installation.health = 'revoked'; }],
    ['slack_identity', (f) => { f.auth.team_id = 'TOTHER'; }],
    ['slack_identity', (f) => { f.auth.user_id = 'UOTHER'; }],
    ['slack_identity', (f) => { f.auth.app_id = 'AOTHER'; }],
    ['slack_identity', (f) => { f.auth.ok = false; }],
    ['session_version', (f) => { f.session.versionId = 'old'; }],
    ['session_health', (f) => { f.session.healthy = false; }],
    ['worker_version', (f) => { delete f.env.CF_VERSION_METADATA; }],
    ['credential_fingerprints', (f) => { f.env.CHICKPEA_AUTH_SECRET = 'private-invalid-value'; }],
    ['installation', (f) => { f.input.gateway = () => { throw new Error('private diagnostic'); }; }],
    ['session_read', (f) => { f.input.session = async () => { throw new Error('private diagnostic'); }; }],
  ] satisfies Array<[string, (f: ReturnType<typeof fixture>) => void]>) {
    const f = fixture();
    mutate(f);
    const response = await environmentAuthorityResponse(f.input);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'environment_authority_unavailable', stage });
  }
});

test('cleanup confirms an empty census only for unbound main under live QA authority', async () => {
  const { env, input, calls } = fixture();
  let control = false;
  const rows: { credentialClass: string; keyId: string }[] = [];
  Object.assign(env, { CHICKPEA_ENV_CLAIM_NONCE: 'fixture',
    TAG_STATE: { getByName: () => ({ async encryptedCredentialCensus() { return { ok: true, value: rows }; }, async hasCodexConnections() { return { ok: true, value: control }; } }) } });
  const check = () => environmentAuthorityResponse({ ...input, memberCleanup: true });
  assert.deepEqual(await (await check()).json(), { target: env.CHICKPEA_ENV_TARGET, version: VERSION, empty: true });
  control = true;
  assert.equal((await (await check()).json() as { empty: boolean }).empty, false);
  control = false;
  rows.push({ credentialClass: 'engine_subscription', keyId: 'other' });
  assert.equal((await (await check()).json() as { empty: boolean }).empty, false);
  for (const binding of ['ENGINE', 'CHICKPEA_ENGINE_MEMBER_KEY_ID', 'CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED']) {
    env[binding] = 'configured';
    assert.equal((await check()).status, 503);
    delete env[binding];
  }
  assert.equal(calls.length, 0);
});

for (const other of [false, true]) test('cleanup refuses a dedicated slot used by ' + (other ? 'another class' : 'the ordinary selector'), async () => {
  const { env, input } = fixture();
  const rows = other ? [{ credentialClass: 'model', keyId: 'engine_fixture', count: 1 }] : [];
  Object.assign(env, { CHICKPEA_ENV_CLAIM_NONCE: 'fixture',
    CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE: Buffer.alloc(32, 7).toString('base64url'),
    TAG_STATE: { getByName: () => ({ async encryptedCredentialCensus() { return { ok: true, value: rows }; } }) } });
  if (!other) env.CHICKPEA_CREDENTIAL_KEY_CURRENT_ID = 'engine_fixture';
  const response = await environmentAuthorityResponse({ ...input, memberCleanup: true });
  if (other) assert.equal((await response.json() as { empty: boolean }).empty, false);
  else assert.equal(response.status, 503);
});

test('a remaining Codex operator switch blocks the member census before state access', async () => {
  const { env, input } = fixture();
  let calls = 0;
  Object.assign(env, { CHICKPEA_ENV_CLAIM_NONCE: 'fixture', CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on',
    TAG_STATE: { getByName: () => ({ async encryptedCredentialCensus() { calls++; return { ok: true, value: [] }; } }) } });
  assert.equal((await environmentAuthorityResponse({ ...input, memberCleanup: true })).status, 503);
  assert.equal(calls, 0);
});
