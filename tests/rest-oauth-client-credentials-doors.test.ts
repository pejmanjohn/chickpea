import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { runDoor } from '../qa/connection-gauntlet/doors.ts';
import {
  AGENT_ID,
  createDoorFixture,
  TARGET_HOST,
  TARGET_ORIGIN,
  useSetupLink,
  withTargetNetwork,
  type DoorFixture,
} from '../qa/connection-gauntlet/harness.ts';
import { SCENARIOS } from '../qa/connection-gauntlet/scenarios.ts';
import { createGauntletTarget } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET } from '../qa/connection-gauntlet/target/credentials.ts';
import { customApiOAuthClientRaw, parseCustomApiOAuthClient } from '../src/config/api-oauth-custom.ts';
import { apiOAuthSettingKeys, connectionAccountOAuthRef } from '../src/config/api-oauth.ts';

/**
 * U8-2 through Core's own doors against the gauntlet target in process: the
 * plugin's connect_service, Admin's create and hand-off, the setup page,
 * update_connection's recheck and test_connection. Synthetic values only.
 */

const PREFIX = '/rest/client-credentials/v1';
const TOKEN_URL = `${TARGET_ORIGIN}/rest/client-credentials/oauth/token`;

async function world(t: TestContext, suffix: string) {
  const target = createGauntletTarget();
  t.after(() => target.closeStreams());
  const f = await createDoorFixture(`cc-${suffix}`);
  t.after(() => f.close());
  return { f, run: <T>(work: () => Promise<T>) => withTargetNetwork(target, work) };
}

function structured(result: Awaited<ReturnType<DoorFixture['mcpTool']>>): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent!;
}

async function connect(f: DoorFixture, checkPath: string) {
  const agent = structured(await f.mcpTool('get_agent', { agentId: AGENT_ID }));
  return structured(await f.mcpTool('connect_service', {
    agentId: AGENT_ID, version: agent.version, idempotencyKey: `connect-${checkPath.length}`, checkPath,
    custom: {
      kind: 'api', name: 'Gauntlet Machine', hosts: [TARGET_HOST], pathPrefixes: [PREFIX],
      oauthGrant: 'client_credentials', oauthTokenUrl: TOKEN_URL, oauthClientId: GAUNTLET.clientId,
    },
  }));
}

async function accountOf(f: DoorFixture) {
  return (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === 'Gauntlet Machine')!;
}

// Defect caught (U8-2 review 1): Admin's hand-off for a custom API sign-in had only the gauntlet's cell.
test('Admin\'s Sign in on a client-credentials API answers with a setup link, where the app reaches ready', async (t) => {
  const { f, run } = await world(t, 'admin');
  const scenario = SCENARIOS.find(({ id }) => id === 'rest-oauth-client-credentials')!;
  const cell = await run(() => runDoor('admin', scenario, { f, setDriftVersion: async () => {}, setKeyRevoked: async () => {} }));
  assert.equal(cell.outcome, 'connected', JSON.stringify(cell));
  assert.match(cell.sentence, /Admin's Sign in sends the person to the setup page/);
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ policy }) => policy.kind === 'api' && policy.oauthProvider === 'custom')!;
  assert.equal(account.lifecycle, 'ready');
  // The start itself, again: a custom row answers 409 with the deployment's own setup link, never Google's sign-in.
  const started = await run(() => f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections/${account.id}/oauth/api/start`, {}));
  assert.equal(started.status, 409);
  assert.equal(started.body.error, 'oauth_client_required');
  assert.match(String(started.body.setupUrl), /\/setup\/setup_[^#]+#setup=/);
  assert.equal((await f.management.getSetup(new URL(String(started.body.setupUrl)).pathname.split('/')[2]!))?.action, 'api_oauth_custom');
});

// Defect caught (U8-2 review 1): an app saved pending could never come into use; nothing read it again.
test('an app saved pending after a check that found nothing comes into use when update_connection names a read that works', async (t) => {
  const { f, run } = await world(t, 'pending');
  const added = await connect(f, `${PREFIX}/missing`);
  assert.equal(added.status, 'needs_setup', JSON.stringify(added));
  const page = await run(() => useSetupLink(f, added.setup.url, { clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret, tokenEndpoint: TOKEN_URL }));
  assert.equal(page.kind, 'refused', JSON.stringify(page));
  assert.match(page.sentence, /^Chickpea saved this app, but it isn't in use yet\./);
  const pending = await accountOf(f);
  assert.equal(pending.lifecycle, 'pending');
  assert.ok(pending.policy.kind === 'api' && pending.policy.pendingKey, 'the reason is kept beside the app');

  const agent = structured(await f.mcpTool('get_agent', { agentId: AGENT_ID }));
  const connectionId = agent.connections.find(({ name }: { name: string }) => name === 'Gauntlet Machine').connectionId;
  const rechecked = structured(await run(() => f.mcpTool('update_connection', {
    agentId: AGENT_ID, connectionId, version: agent.version, changes: {}, checkPath: `${PREFIX}/me`, idempotencyKey: 'recheck-app',
  })));
  assert.equal(rechecked.status, 'done', JSON.stringify(rechecked));
  const ready = await accountOf(f);
  assert.equal(ready.lifecycle, 'ready', 'the saved app works at the read, so it is in use, with nothing typed again');
  assert.deepEqual(ready.policy.kind === 'api' && [ready.policy.pendingKey, ready.policy.checkRequest],
    [undefined, { method: 'GET', path: `${PREFIX}/me` }]);
});

// Defect caught (U8-2 review 1): checks of a ready client-credentials connection had no test.
test('test_connection reads a ready connection with its token; a refused app is reported, and nothing changes', async (t) => {
  const { f, run } = await world(t, 'checks');
  const added = await connect(f, `${PREFIX}/me`);
  const page = await run(() => useSetupLink(f, added.setup.url, { clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret, tokenEndpoint: TOKEN_URL }));
  assert.equal(page.kind, 'saved', JSON.stringify(page));
  const agent = structured(await f.mcpTool('get_agent', { agentId: AGENT_ID }));
  const connectionId = agent.connections.find(({ name }: { name: string }) => name === 'Gauntlet Machine').connectionId;
  const works = structured(await run(() => f.mcpTool('test_connection', { agentId: AGENT_ID, connectionId })));
  assert.deepEqual([works.works, works.status], [true, 200], JSON.stringify(works));

  // The service stopped taking the saved secret, and the token in hand has gone.
  const account = await accountOf(f);
  const [clientKey, , tokensKey] = apiOAuthSettingKeys(connectionAccountOAuthRef(account.id));
  const client = parseCustomApiOAuthClient((await f.settings.getSetting(clientKey))!)!;
  const revoked = customApiOAuthClientRaw({ ...client, clientInformation: { ...client.clientInformation, client_secret: 'gauntlet_rotated_away_0000' } });
  await f.settings.setSetting(clientKey, revoked);
  await f.settings.deleteSetting(tokensKey);
  const refused = structured(await run(() => f.mcpTool('test_connection', { agentId: AGENT_ID, connectionId })));
  assert.equal(refused.works, false, JSON.stringify(refused));
  assert.match(refused.reason.summary, /The service refused Gauntlet Machine's OAuth app\./);
  const after = await accountOf(f);
  assert.deepEqual([after.lifecycle, after.revision], [account.lifecycle, account.revision], 'a check never turns a connection off');
  assert.equal(await f.settings.getSetting(clientKey), revoked, 'and forgets nothing');
});
