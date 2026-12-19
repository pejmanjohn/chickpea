import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AGENT_ID, CHICKPEA_ORIGIN, TARGET_ORIGIN, createDoorFixture, declineThrough, signInThrough, withTargetNetwork, type DoorFixture } from '../qa/connection-gauntlet/harness.ts';
import { connectionAccountOAuthRef } from '../src/config/api-oauth.ts';
import { mcpOAuthSettingKeys } from '../src/config/mcp-oauth.ts';
import { createGauntletTarget } from '../qa/connection-gauntlet/target/app.ts';
import { SCOPE_CHALLENGE_TTL_MS, recordScopeChallenge, scopeChallengeKey } from '../src/connections/scope-step-up.ts';
import type { ManagementApplyResult } from '../src/management/types.ts';
import { FIXTURE_NOW } from './helpers/management-adapter-fixture.ts';

/** A Slack turn's request_setup for one MCP connection, as the Agent sends it after a refusal. */
async function requestSetup(f: DoorFixture, target: Record<string, unknown>) {
  const result = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `step-up-${crypto.randomUUID()}`,
    operations: [{ itemId: 'setup', kind: 'request_setup', target }],
  } as never, 'sign in again');
  if (!result.ok) return { error: (result as { error: { code: string; message: string } }).error };
  const applied = (result as { result: ManagementApplyResult }).result;
  const outcome = applied.outcomes[0]!;
  const setup = outcome.setupOperationId ? await f.management.getSetup(outcome.setupOperationId) : undefined;
  return { outcome, setup, applied };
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

/** The server refused a tool call for `scopes`, as the runtime records it; `at` dates the refusal on the service's clock. */
async function refusedFor(f: DoorFixture, connectionId: string, scopes: string, at = FIXTURE_NOW): Promise<void> {
  await recordScopeChallenge(f.settings, connectionId, `Bearer error="insufficient_scope", scope="${scopes}"`, at);
}

/** The connection's first sign-in, finished, so it is ready. */
async function signIn(f: DoorFixture, connectionId: string): Promise<void> {
  const first = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId });
  assert.equal((await signInThrough(f, first.outcome!.setupUrl!)).kind, 'connected');
}

test('a step-up link asks for the connection\'s scope plus the ones added, and leaves the policy as it was', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth', oauthScope: 'notes:read' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    await refusedFor(f, connectionId, 'notes:write');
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
    await refusedFor(f, connectionId, 'notes:broken');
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
    await refusedFor(f, connectionId, 'notes:write');
    const declined = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    await declineThrough(f, declined.outcome!.setupUrl!);
    assert.equal((await f.management.getSetup(declined.outcome!.setupOperationId!))?.failureCode, 'authorization_cancelled');
    await refusedFor(f, connectionId, 'notes:broken');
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
    await refusedFor(f, connectionId, 'notes:broken');
    const stale = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:broken'] });
    const started = await startSignIn(f, stale.outcome!.setupUrl!);
    assert.equal(started.authorizationUrl.searchParams.get('scope'), 'notes:read notes:broken');

    await refusedFor(f, connectionId, 'notes:write');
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
    await refusedFor(f, connectionId, 'notes:broken');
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
    await refusedFor(f, connectionId, 'notes:expired');
    const stepUp = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:expired'] });
    assert.equal((await signInThrough(f, stepUp.outcome!.setupUrl!)).kind, 'refused');
    assert.equal(await f.settings.getSetting(tokenKey), before);
    assert.equal((await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === connectionId)?.lifecycle, 'ready');
  });
});

test('a step-up link opened after its connection stopped working is refused, and leaves the connection as it is', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    await refusedFor(f, connectionId, 'notes:write');
    const stepUp = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === connectionId)!;
    const { identity: _identity, ...rest } = account;
    await f.config.putConnectionAccount({ ...rest, lifecycle: 'needs_attention' }, account.revision, 'system');
    const page = await signInThrough(f, stepUp.outcome!.setupUrl!);
    assert.equal(page.kind, 'refused');
    assert.equal(page.failureCode, 'target_changed');
    assert.equal((await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === connectionId)?.lifecycle, 'needs_attention');
  });
});

/** The setup link a Slack approval receipt carries. */
function receiptLink(text: string): string {
  const link = /\[Connect [^\]]+\]\((https?:[^)]+)\)/.exec(text)?.[1];
  assert.ok(link, text);
  return link;
}

test('a step-up adding a scope no refusal named waits for the person\'s approval, and only the approval issues its link', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth', oauthScope: 'notes:read' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    const issued: string[] = [];
    const putSetup = f.management.putSetup.bind(f.management);
    f.management.putSetup = async (input) => {
      issued.push(input.record.setupOperationId);
      return putSetup(input);
    };
    const held = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    assert.equal(held.outcome?.disposition, 'confirmation_required', JSON.stringify(held.outcome));
    assert.equal(held.outcome?.setupUrl, undefined, 'no link before the approval');
    assert.equal(held.outcome?.setupOperationId, undefined);
    assert.deepEqual(issued, [], 'no setup was made, so no link exists');
    // The card names what the link would add.
    const proposal = await f.management.getChangeSetProposal(held.outcome!.proposalId!);
    assert.deepEqual(proposal?.preview.changes[0]?.statement, { kind: 'request_setup', setup: 'Trackly', addScopes: ['notes:write'] });
    assert.match(JSON.stringify(held.applied?.presentation), /Ask \*?Trackly\*? for more permissions: `notes:write`/);

    const receipt = await f.slackApprove(held.outcome!.proposalId!);
    assert.equal(issued.length, 1, 'the approval made the one link');
    assert.equal(receipt.kind, 'message');
    const text = (receipt as { text: string }).text;
    assert.match(text, /^Approved\. Open the link to sign in again\./);
    const page = await signInThrough(f, receiptLink(text));
    assert.equal(page.authorizationUrl?.searchParams.get('scope'), 'notes:read notes:write');
    assert.equal(page.kind, 'connected', page.sentence);
    const tokenKey = mcpOAuthSettingKeys(connectionAccountOAuthRef(connectionId))[2];
    assert.match(await f.settings.getSetting(tokenKey) ?? '', /notes:read notes:write/);
  });
});

test('a refusal binds a step-up only to its own connection, its own scopes, and for 30 minutes', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth', oauthScope: 'notes:read' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    const ask = (addScopes: string[]) => requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes });

    // Another connection's refusal.
    await refusedFor(f, `connection_${'0'.repeat(32)}`, 'notes:write');
    assert.equal((await ask(['notes:write'])).outcome?.disposition, 'confirmation_required');
    // This connection's, recorded more than 30 minutes ago.
    await refusedFor(f, connectionId, 'notes:write', FIXTURE_NOW - SCOPE_CHALLENGE_TTL_MS - 1_000);
    assert.equal((await ask(['notes:write'])).outcome?.disposition, 'confirmation_required');
    // A fresh one: more than it named waits; exactly it, or with a scope the sign-in already asks for, doesn't.
    await refusedFor(f, connectionId, 'notes:write');
    assert.equal((await ask(['notes:write', 'notes:admin'])).outcome?.disposition, 'confirmation_required');
    assert.equal((await ask(['notes:read', 'notes:write'])).outcome?.disposition, 'setup_required');
    const bound = await ask(['notes:write']);
    assert.equal(bound.outcome?.disposition, 'setup_required');
    assert.ok(bound.outcome?.setupUrl);
  });
});

test('on the plugin, reconnect_service with addScopes makes its link at once: the signed-in person asks for it', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth', oauthScope: 'notes:read' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent as { connections?: Array<{ name: string; connectionId: string }> };
    const row = agent.connections?.find(({ name }) => name === 'Trackly');
    assert.ok(row, JSON.stringify(agent));
    const result = await f.mcpTool('reconnect_service', { agentId: AGENT_ID, connectionId: row.connectionId, addScopes: ['notes:write'] });
    const setup = (result.structuredContent as { setup?: { url?: string; setupToken?: string } } | undefined)?.setup;
    assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
    assert.ok(setup?.url && setup.setupToken);
    assert.deepEqual((await f.management.getSetup(setup.setupToken))?.scopes, ['notes:read', 'notes:write']);
  });
});

test('scopes the sign-in already holds need no refusal: one naming only the new scope binds the step-up', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth', oauthScope: 'notes:read' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    await refusedFor(f, connectionId, 'notes:write');
    const first = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    assert.equal((await signInThrough(f, first.outcome!.setupUrl!)).kind, 'connected');
    // notes:write is now held; a refusal names only notes:admin.
    await f.settings.deleteSetting(scopeChallengeKey(connectionId));
    await refusedFor(f, connectionId, 'notes:admin');
    const next = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write', 'notes:admin'] });
    assert.equal(next.outcome?.disposition, 'setup_required', JSON.stringify(next.outcome));
    assert.deepEqual(next.setup?.scopes, ['notes:read', 'notes:write', 'notes:admin']);
  });
});

/** apply_workspace_changes with an edit Slack reviews, then a step-up after it. */
async function editThenStepUp(f: DoorFixture, connectionId: string) {
  const agent = await f.config.getAgent(AGENT_ID);
  const result = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `edit-then-step-up-${crypto.randomUUID()}`,
    operations: [
      { itemId: 'edit', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision, patch: { editPolicy: 'all_workspace_members' } },
      { itemId: 'setup', kind: 'request_setup', target: { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] } },
    ],
  } as never, 'let everyone edit it, and sign it in again with notes:write');
  assert.ok(result.ok, JSON.stringify(result));
  return (result as { result: ManagementApplyResult }).result.outcomes;
}

/** Counts the setups the service makes from now on. */
function countSetups(f: DoorFixture): string[] {
  const issued: string[] = [];
  const putSetup = f.management.putSetup.bind(f.management);
  f.management.putSetup = async (input) => {
    issued.push(input.record.setupOperationId);
    return putSetup(input);
  };
  return issued;
}

test('an unrecorded step-up behind another change is refused at once: that change\'s approval never issues its link', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth', oauthScope: 'notes:read' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    const issued = countSetups(f);
    const [edit, setup] = await editThenStepUp(f, connectionId);
    assert.equal(edit?.disposition, 'confirmation_required');
    assert.equal(setup?.disposition, 'failed', JSON.stringify(setup));
    assert.equal(setup?.code, 'unchallenged_scope_step_up');
    assert.match(setup?.instruction ?? '', /approves it on its own card.*alone in its call/);
    const receipt = await f.slackApprove(edit!.proposalId!);
    assert.equal((await f.config.getAgent(AGENT_ID)).editPolicy, 'all_workspace_members');
    assert.doesNotMatch((receipt as { text: string }).text, /Connect /);
    assert.deepEqual(issued, []);
  });
});

test('a step-up held behind another change whose refusal record is gone by the approval gets no link from it', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth', oauthScope: 'notes:read' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    await refusedFor(f, connectionId, 'notes:write');
    const issued = countSetups(f);
    const [edit, setup] = await editThenStepUp(f, connectionId);
    assert.equal(setup?.code, 'setup_after_approval', 'recorded, it waits to follow the approval');
    await f.settings.deleteSetting(scopeChallengeKey(connectionId));
    const receipt = await f.slackApprove(edit!.proposalId!);
    assert.deepEqual(issued, [], 'the approval of the edit issued no step-up link');
    assert.doesNotMatch((receipt as { text: string }).text, /Connect /);
  });
});

test('a replayed approval of a step-up says its link can\'t be shown again', async () => {
  await withConnection({ url: `${TARGET_ORIGIN}/mcp/oauth-scoped`, authMode: 'oauth', oauthScope: 'notes:read' }, async (f, connectionId) => {
    await signIn(f, connectionId);
    const held = await requestSetup(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId, addScopes: ['notes:write'] });
    const first = await f.slackApprove(held.outcome!.proposalId!);
    assert.match((first as { text: string }).text, /^Approved\. Open the link/);
    const again = await f.slackApprove(held.outcome!.proposalId!);
    assert.equal(again.kind, 'message');
    assert.match((again as { text: string }).text, /^Approved, but I can’t show its sign-in link again here/);
    assert.doesNotMatch((again as { text: string }).text, /Connect /);
  });
});
