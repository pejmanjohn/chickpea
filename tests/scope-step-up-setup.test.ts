import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AGENT_ID, CHICKPEA_ORIGIN, TARGET_ORIGIN, createDoorFixture, declineThrough, signInThrough, withTargetNetwork, type DoorFixture } from '../qa/connection-gauntlet/harness.ts';
import { connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { mcpOAuthSettingKeys } from '../src/config/mcp-oauth.ts';
import { createGauntletTarget } from '../qa/connection-gauntlet/target/app.ts';
import type { ManagementApplyResult } from '../src/management/types.ts';

/** A Slack turn's request_setup for one MCP connection, as the Agent sends it after a refusal. */
async function requestSetup(f: DoorFixture, target: Record<string, unknown>) {
  const result = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `step-up-${crypto.randomUUID()}`,
    operations: [{ itemId: 'setup', kind: 'request_setup', target }],
  } as never, 'sign in again');
  if (!result.ok) return { error: (result as { error: { code: string; message: string } }).error };
  const outcome = (result as { result: ManagementApplyResult }).result.outcomes[0]!;
  const setup = outcome.setupOperationId ? await f.management.getSetup(outcome.setupOperationId) : undefined;
  return { outcome, setup };
}

async function withConnection(
  server: Record<string, unknown>,
  run: (f: DoorFixture, connectionId: string) => Promise<void>,
): Promise<void> {
  const target = createGauntletTarget();
  const f = await createDoorFixture(`step-up-${crypto.randomUUID()}`);
  try {
    await withTargetNetwork(target, async () => {
      const agent = await f.config.getAgent(AGENT_ID);
      const added = await f.slackTool('apply_workspace_changes', {
        idempotencyKey: 'step-up-add',
        operations: [{
          itemId: 'add', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision,
          patch: { mcpServers: [{ id: 'trackly', displayName: 'Trackly', transport: 'streamable-http', headerNames: [], enabled: true, allowedTools: [], ...server }] },
        }],
      } as never, `connect Trackly at ${String(server.url)}`);
      assert.ok(added.ok, JSON.stringify(added));
      const held = (added as { result: ManagementApplyResult }).result.outcomes
        .find((outcome) => outcome.disposition === 'confirmation_required');
      if (held?.proposalId) await f.slackApprove(held.proposalId);
      const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === 'Trackly');
      assert.ok(account);
      await run(f, account.id);
    });
  } finally {
    target.closeStreams();
    f.close();
  }
}

/** The connection's first sign-in, finished, so it is ready. */
async function signIn(f: DoorFixture, connectionId: string): Promise<void> {
  const first = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId });
  assert.equal((await signInThrough(f, first.outcome!.setupUrl!)).kind, 'connected');
}

test('a step-up link asks for the connection\'s scope plus the ones added, and leaves the policy as it was', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth', oauthScope: 'notes:read' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    const { outcome, setup } = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    assert.equal(outcome?.disposition, 'setup_required', JSON.stringify(outcome));
    assert.equal(setup?.action, 'mcp_oauth');
    assert.deepEqual(setup?.scopes, ['notes:read', 'notes:write']);
    const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === connectionId);
    assert.equal(account?.policy.kind === 'mcp' ? account.policy.oauthScope : undefined, 'notes:read');

    // Without addScopes, re-signing a working connection replaces it outright, which Slack still leaves to Admin.
    const plain = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId });
    assert.equal(plain.setup, undefined);
    assert.equal(plain.outcome?.code, 'credential_replacement');
  });
});

test('a step-up is refused for a key and for scope names a server could not have sent', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth' }, async (f, connectionId) => {
    for (const addScopes of [['notes write'], ['say "hi"'], ['a', 'b', 'c', 'd', 'e', 'f']]) {
      const refused = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes });
      const failed = refused.outcome ?? refused.error;
      assert.ok(refused.error || refused.outcome?.disposition === 'failed', JSON.stringify(refused));
      assert.match(JSON.stringify(failed), /scope|invalid/i);
      assert.equal(refused.setup, undefined);
    }
  });
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/bearer`, authMode: 'bearer' }, async (f, connectionId) => {
    const refused = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    assert.equal(refused.setup, undefined);
    assert.match(JSON.stringify(refused.outcome ?? refused.error), /takes a key, and only a sign-in can add permissions/);
  });
});

test('a step-up that adds nothing to the connection\'s own scope is refused: it would be a plain reconnect', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth', oauthScope: 'notes:read notes:write' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    const refused = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    assert.equal(refused.setup, undefined);
    assert.match(JSON.stringify(refused.outcome ?? refused.error), /already asks for notes:write, so signing in again would add nothing/);
  });
});

test('a step-up whose check fails after its tokens arrive puts the earlier sign-in back', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth' }, async (f, connectionId) => {
    const first = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId });
    assert.equal((await signInThrough(f, first.outcome!.setupUrl!)).kind, 'connected');
    const tokenKey = mcpOAuthSettingKeys(connectionAccountOAuthRef(connectionId))[2];
    const before = await f.settings.getSetting(tokenKey);
    assert.match(before ?? '', /notes:read/);

    // notes:broken is granted, then the server fails the listing that checks the new sign-in.
    const stepUp = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:broken'] });
    assert.deepEqual(stepUp.setup?.scopes, ['notes:read', 'notes:broken']);
    const page = await signInThrough(f, stepUp.outcome!.setupUrl!);
    assert.equal(page.kind, 'refused');
    assert.equal(page.authorizationUrl?.searchParams.get('scope'), 'notes:read notes:broken');
    assert.equal(await f.settings.getSetting(tokenKey), before, 'the earlier sign-in is the stored one again');
    const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === connectionId);
    assert.equal(account?.lifecycle, 'ready');
  });
});

test('a step-up after a declined one asks again only for what the sign-in holds plus the new scope', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth' }, async (f, connectionId) => {
    const first = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId });
    assert.equal((await signInThrough(f, first.outcome!.setupUrl!)).kind, 'connected');
    const declined = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    await declineThrough(f, declined.outcome!.setupUrl!);
    assert.equal((await f.management.getSetup(declined.outcome!.setupOperationId!))?.failureCode, 'authorization_cancelled');
    const next = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:broken'] });
    assert.deepEqual(next.setup?.scopes, ['notes:read', 'notes:broken'], 'the declined notes:write is not counted as held');
  });
});

/** Opens a setup link and presses Continue, stopping at the provider: what finishing it later would do. */
async function startSignIn(f: DoorFixture, link: string): Promise<{ authorizationUrl: URL; finish(): Promise<number> }> {
  const url = new URL(link);
  const setupId = decodeURIComponent(url.pathname.split('/')[2] ?? '');
  const setup = await f.management.getSetup(setupId);
  const page = f.setupPage(setup!.createdAt);
  const claimed = await page.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/exchange`, {
    method: 'POST', headers: { origin: CHICKPEA_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ capability: url.hash.slice('#setup='.length) }),
  });
  const cookie = claimed.headers.get('set-cookie') ?? '';
  const posted = await page.request(`${CHICKPEA_ORIGIN}/setup/${setupId}/authorize`, {
    method: 'POST', headers: { origin: CHICKPEA_ORIGIN, cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: '',
  });
  const authorizationUrl = new URL(/href="(https:[^"]+)"/.exec((await posted.text()).replaceAll('&amp;', '&'))![1]!);
  return {
    authorizationUrl,
    async finish() {
      const signedIn = await globalThis.fetch(authorizationUrl, { redirect: 'manual' });
      return (await page.request(signedIn.headers.get('location')!, { headers: { cookie } })).status;
    },
  };
}

test('a step-up finished after a newer sign-in landed changes nothing', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth' }, async (f, connectionId) => {
    const first = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId });
    assert.equal((await signInThrough(f, first.outcome!.setupUrl!)).kind, 'connected');
    const stale = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:broken'] });
    const started = await startSignIn(f, stale.outcome!.setupUrl!);
    assert.equal(started.authorizationUrl.searchParams.get('scope'), 'notes:read notes:broken');

    const newer = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    assert.equal((await signInThrough(f, newer.outcome!.setupUrl!)).kind, 'connected');
    const tokenKey = mcpOAuthSettingKeys(connectionAccountOAuthRef(connectionId))[2];
    const landed = await f.settings.getSetting(tokenKey);
    assert.match(landed ?? '', /notes:read notes:write/);

    await started.finish();
    assert.equal(await f.settings.getSetting(tokenKey), landed, 'the newer sign-in is still the stored one');
    assert.equal((await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === connectionId)?.lifecycle, 'ready');
  });
});

test('a step-up on a connection that isn\'t working is refused: it needs a full sign-in, which Slack reviews', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth' }, async (f, connectionId) => {
    const refused = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    assert.equal(refused.setup, undefined);
    assert.match(JSON.stringify(refused.outcome ?? refused.error), /isn't working right now, so it needs a full sign-in first/);
  });
});

test('a step-up that fails after a renewal replaced its tokens keeps the renewal and deletes nothing', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    const tokenKey = mcpOAuthSettingKeys(connectionAccountOAuthRef(connectionId))[2];
    const stepUp = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:broken'] });
    // While Chickpea checks the new sign-in, a renewal rewrites the token record.
    const renewed = JSON.stringify({ ...JSON.parse((await f.settings.getSetting(tokenKey))!), obtainedAt: 7 });
    const network = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === 'POST' && /broken/.test(request.headers.get('authorization') ?? '')) {
        const body = await request.clone().text();
        if (body.includes('tools/list')) await f.settings.setSetting(tokenKey, renewed);
      }
      return network(request);
    }) as typeof fetch;
    try {
      assert.equal((await signInThrough(f, stepUp.outcome!.setupUrl!)).kind, 'refused');
    } finally {
      globalThis.fetch = network;
    }
    assert.equal(await f.settings.getSetting(tokenKey), renewed, 'the renewal stays: nothing was put back over it, and nothing deleted');
  });
});

test('a step-up whose new token can\'t be used puts the earlier sign-in back, and the connection stays working', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    const tokenKey = mcpOAuthSettingKeys(connectionAccountOAuthRef(connectionId))[2];
    const before = await f.settings.getSetting(tokenKey);
    // notes:expired comes with a token that has already expired, and its renewal is refused.
    const stepUp = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:expired'] });
    assert.equal((await signInThrough(f, stepUp.outcome!.setupUrl!)).kind, 'refused');
    assert.equal(await f.settings.getSetting(tokenKey), before);
    assert.equal((await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === connectionId)?.lifecycle, 'ready');
  });
});

test('a step-up link opened after its connection stopped working is refused, and leaves the connection as it is', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    const stepUp = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === connectionId)!;
    const { identity: _identity, ...rest } = account;
    await f.config.putConnectionAccount({ ...rest, lifecycle: 'needs_attention' }, account.revision);
    const page = await signInThrough(f, stepUp.outcome!.setupUrl!);
    assert.equal(page.kind, 'refused');
    assert.equal(page.failureCode, 'target_changed');
    assert.equal((await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === connectionId)?.lifecycle, 'needs_attention');
  });
});
