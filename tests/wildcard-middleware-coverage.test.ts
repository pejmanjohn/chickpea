import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { Hono, type MiddlewareHandler } from 'hono';

import { getNodeBetterAuthBackend } from '../src/auth/better-auth-node.ts';
import { activateInstallerOwner } from '../src/auth/installer-owner.ts';
import {
  closeNodeStateStores, getConfigStore, getIdentityStore, type PlatformEnv,
} from '../src/config/state-backend.ts';

// GHSA-h7mg-cq63-vhpq: Hono's default router (RegExpRouter, through SmartRouter)
// skipped wildcard middleware in three cases. Admin's sign-in runs as `/admin/*`
// middleware, so every case must reach it.

// The application keeps Node state in this process's state database; give it
// a private one before it loads.
const stateDir = mkdtempSync(join(tmpdir(), 'chickpea-wildcard-middleware-'));
process.env.SLACK_STATE_DB_PATH = join(stateDir, 'state.db');
process.env.CHICKPEA_CREDENTIAL_KEYRING_PATH = join(stateDir, 'keyring.json');
const { default: app } = await import('../src/app.ts');
after(() => {
  closeNodeStateStores();
  getNodeBetterAuthBackend().close();
  rmSync(stateDir, { recursive: true, force: true });
});

/** The encoded line terminators the advisory names. */
const LINE_TERMINATORS = ['%0A', '%0D', '%E2%80%A8', '%E2%80%A9'] as const;

const signIn: MiddlewareHandler = async (c) => c.json({ error: 'unauthorized' }, 401);
const guarded = (probe: Hono) => probe.notFound((c) => c.text('not found', 404));

test('a parameter spelled with the default pattern in the middleware path still guards the route', async () => {
  const probe = guarded(new Hono());
  probe.use('/x/:p{[^/]+}/admin/*', signIn);
  probe.get('/x/:p/admin/:id', (c) => c.text('protected'));
  const response = await probe.request('/x/team/admin/7');
  assert.equal(response.status, 401);
});

test('a /prefix* route next to /prefix/* middleware is guarded under the prefix', async () => {
  const probe = guarded(new Hono());
  probe.use('/admin/*', signIn);
  probe.get('/admin*', (c) => c.text('protected'));
  for (const path of ['/admin/settings', '/admin/api/team']) {
    const response = await probe.request(path);
    assert.equal(response.status, 401, path);
  }
});

test('a path with an encoded line terminator still meets the wildcard middleware', async () => {
  const probe = guarded(new Hono());
  probe.use('/admin/*', signIn);
  probe.get('/admin/*', (c) => c.text('protected'));
  for (const terminator of LINE_TERMINATORS) {
    for (const path of [`/admin/x${terminator}`, `/admin/${terminator}`, `/admin/a${terminator}/b`]) {
      const response = await probe.request(path);
      assert.equal(response.status, 401, path);
    }
  }
});

// The application itself, with one signed-in Owner: every shape above, sent
// without a session, is refused by Admin's sign-in and the MCP resource's
// challenge, and returns nothing the session gets.
const ORIGIN = 'https://admin.example';
const SECRET = Buffer.from(Uint8Array.from({ length: 32 }, (_, index) => index + 7)).toString('base64url');
const ENV = { CHICKPEA_AUTH_SECRET: SECRET } as PlatformEnv;
const OWNER = 'Wildcard Owner';
const AGENT_ID = 'agent_wildcard';
const AGENT = 'Wildcard Agent';

async function ownerCookie(): Promise<string> {
  const signedIn = await activateInstallerOwner({
    identity: getIdentityStore(),
    environment: { backend: getNodeBetterAuthBackend(), baseURL: ORIGIN, secret: SECRET },
    proof: { slackTeamId: 'TACME', slackUserId: 'UOWNER', displayName: OWNER, eligibility: 'install_grant' },
    installGrant: { slackTeamId: 'TACME', installerSlackUserId: 'UOWNER' },
    capability: 'wildcard-middleware-capability-0123456789',
    request: new Request(`${ORIGIN}/auth/slack/install/callback`),
  });
  const cookie = signedIn.headers.getSetCookie().map((value) => value.split(';', 1)[0]).join('; ');
  assert.match(cookie, /session_token/);
  return cookie;
}

const send = (path: string, init: RequestInit = {}) => app.request(`${ORIGIN}${path}`, init, ENV);

/**
 * A path under /admin/ and the same path with an encoded line terminator
 * ending each segment after /admin, or as a segment of its own.
 */
function shapes(path: string): string[] {
  const segments = path.split('/').slice(2);
  return [
    path,
    ...LINE_TERMINATORS.flatMap((terminator) => [
      ...segments.map((_, at) =>
        `/admin/${segments.map((segment, index) => (index === at ? `${segment}${terminator}` : segment)).join('/')}`),
      `${path}/${terminator}`,
    ]),
  ];
}

test('Admin refuses every shape without a session, and serves the Owner with one', async () => {
  const cookie = await ownerCookie();
  await getConfigStore().createAgent({
    id: AGENT_ID, name: AGENT, instructions: 'Synthetic.', enabled: true,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  // What a session gets: the Team list names the Owner, and the Agent route,
  // a parameter under /admin/api/*, names the Agent.
  for (const [path, content] of [['/admin/api/team', OWNER], [`/admin/api/agents/${AGENT_ID}`, AGENT]] as const) {
    const response = await send(path, { headers: { cookie } });
    assert.equal(response.status, 200, path);
    assert.match(await response.text(), new RegExp(content), path);
  }

  // Admin's sign-in answers an API request with 401 and a page with sign-in.
  let api = 0;
  let pages = 0;
  for (const path of ['/admin/api/team', `/admin/api/agents/${AGENT_ID}`, '/admin/api/providers', '/admin/agents', '/admin/team']) {
    for (const shape of shapes(path)) {
      const response = await send(shape);
      const body = await response.text();
      if (response.status === 401) {
        api += 1;
        assert.equal(body, '{"error":"unauthorized"}', shape);
      } else {
        pages += 1;
        assert.equal(response.status, 303, shape);
        assert.match(response.headers.get('location') ?? '', /^\/auth\/slack\/sign-in\?destination=/, shape);
        assert.doesNotMatch(body, new RegExp(`${OWNER}|${AGENT}`), shape);
      }
    }
  }
  assert.ok(api > 0 && pages > 0, 'both answers were exercised');
});

test('the MCP resource challenges every shape without an access token', async () => {
  const initialize = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } },
  });
  const post = (path: string) => send(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: initialize,
  });
  const challenge = await post('/mcp');
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate') ?? '', /resource_metadata=/);
  assert.doesNotMatch(await challenge.text(), /serverInfo|protocolVersion/);
  for (const terminator of LINE_TERMINATORS) {
    for (const path of [`/mcp${terminator}`, `/mcp/${terminator}`, `/auth/mcp/${terminator}`]) {
      const response = await post(path);
      assert.equal(response.status, 404, path);
      assert.doesNotMatch(await response.text(), /serverInfo|protocolVersion|chickpea/i, path);
    }
  }
});
