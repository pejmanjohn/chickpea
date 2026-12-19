import { clearFunding } from './helpers/funded-schedule.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { copyApiOAuthClient, deleteApiOAuthSettings, replaceApiOAuthClient, saveApiOAuthClient } from '../src/config/api-oauth.ts';
import { saveCustomApiOAuthClientId } from '../src/config/api-oauth-custom.ts';
import { connectionSecretCustody, withConnectionSecretCustody } from '../src/config/connection-secret-store.ts';
import { clearConnectorCredential, saveConnectionAccountSecret, saveConnectorCredential, tombstoneConnectionAccountSecret } from '../src/config/connector-secrets.ts';
import { deleteMcpOAuthSettings, saveRegisteredMcpOAuthClientId } from '../src/config/mcp-oauth.ts';
import { deleteMcpSecrets, saveMcpSecrets } from '../src/config/mcp-secrets.ts';
import { SettingsStoreLogic } from '../src/config/settings-store.ts';
import type { AgentEditor } from '../src/config/store.ts';
import { MemoryStoreLogic } from '../src/memory/store.ts';
import { promisify } from '../src/state/async-facade.ts';
import { enroll } from './fixtures/engine-binding.ts';
import { ADMIN, AGENT, CHANNEL, CREATOR, WORKSPACE, recipeAgent, recipeKit } from './helpers/agent-recipe-setup.ts';
import { TEST_CONNECTION_KEYRING } from './helpers/connection-secrets.ts';

const editors = ['system', { kind: 'creator', membershipId: CREATOR }, { kind: 'member', membershipId: ADMIN },
  'unverified'] as const satisfies readonly AgentEditor[];

for (const editor of editors) {
  const label = typeof editor === 'string' ? editor : editor.kind;
  test('related writes apply the editor at commit: ' + label, async t => {
    const { db, config } = recipeKit();
    t.after(() => db.close());
    await config.createAgent(recipeAgent());
    const check = async <T>(name: string, write: () => Promise<T>) => {
      await enroll(config, AGENT);
      const result = await write();
      assert.equal((await config.getAgentFunding(AGENT)).kind,
        label === 'creator' || label === 'system' ? 'engine' : 'unavailable', name);
      return result;
    };
    const scope = { agentId: AGENT, workspaceId: WORKSPACE, channelId: CHANNEL, createdByMembershipId: CREATOR };
    await check('model role', () => config.putAgentModelRole({ agentId: AGENT, role: 'image', modelId: 'openai/gpt-image-2.5-flare' }, 0, editor));
    await check('grant', () => config.putAgentChannelGrant({ ...scope, status: 'active' }, 0, editor));
    await check('remove grant', () => config.deleteAgentChannelGrant(WORKSPACE, CHANNEL, AGENT, editor));
    const { account, binding } = await check('create account and binding', () => config.createAgentOwnedConnection({
      account: {
        id: 'connection_orders', workspaceId: WORKSPACE, ownerKind: 'team', createdByMembershipId: CREATOR,
        providerId: 'orders', label: 'Orders', policy: { kind: 'api', allowedHosts: ['orders.example.com'],
          pathPrefixes: ['/'], headerName: 'Authorization', allowedMethods: ['GET'], authMode: 'credential' },
        secretRefId: 'secret_orders', lifecycle: 'ready',
      },
      binding: { agentId: AGENT, connectionAccountId: 'connection_orders', providerId: 'orders', allowedCapabilities: [], enabled: true },
    }, editor));
    await check('account', () => config.putConnectionAccount({ ...account, label: 'New name' }, account.revision, editor));
    const changed = await check('binding', () => config.putAgentConnectionBinding({ ...binding, enabled: false }, editor));
    await check('conditional binding', () => config.putAgentConnectionBindingIfUnchanged(changed, binding, editor));
    await enroll(config, AGENT);
    const proposed = {
      ...scope, scheduleId: 'routine_orders', runsAsMembershipId: CREATOR, authorityReceiptId: 'schedule_authority_orders',
      requiredConnectionAccountIds: [], state: 'active' as const,
    };
    await assert.rejects(config.putAgentScheduleReference(proposed, 0, editor), /not available/);
    assert.equal((await config.getAgentFunding(AGENT)).kind, 'engine');
    await clearFunding(config, AGENT);
    const schedule = await config.putAgentScheduleReference(proposed, 0, editor);
    await check('retire schedule', () => config.retireAgentScheduleReference(schedule.scheduleId, editor));
    const memory = new MemoryStoreLogic(db);
    await check('memory', async () => memory.putAgentMemory({ agentId: AGENT, body: 'Remember orders.', expectedRevision: 0 }, editor));

    const settings = withConnectionSecretCustody(promisify(new SettingsStoreLogic(db), { close() {} }),
      connectionSecretCustody(undefined, TEST_CONNECTION_KEYRING));
    const edit = { agentId: AGENT, editor };
    const ref = { agentId: AGENT, connectionId: 'orders', credentialRef: 'connection_' + 'a'.repeat(32), credentialBinding: 'test:orders' };
    await check('account key', () => saveConnectionAccountSecret(account, 'fixture', undefined, settings, edit));
    const { moveConnectionAccountKey } = await import('../src/config/connection-key-move.ts');
    assert.ok(account.policy.kind === 'api');
    const moved = { ...account.policy, hostPaths: [] };
    await check('move account key', () => moveConnectionAccountKey(account.secretRefId, account.policy, moved, settings, edit));
    await check('account key delete', () => tombstoneConnectionAccountSecret(account.secretRefId, undefined, settings, edit));
    await check('API key', () => saveConnectorCredential(ref, 'fixture', undefined, settings, edit));
    await check('API key delete', () => clearConnectorCredential(ref, undefined, settings, edit));
    await check('MCP key', () => saveMcpSecrets(ref, { bearerToken: 'fixture' }, undefined, settings, edit));
    await check('MCP key delete', () => deleteMcpSecrets(ref, [], undefined, settings, edit));
    const client = { provider: 'google' as const, clientId: 'fixture', clientSecret: 'fixture' };
    await check('API client', () => saveApiOAuthClient(ref, client, settings, edit));
    await check('API client copy', () => copyApiOAuthClient(ref, { agentId: AGENT, connectionId: 'other' }, settings, edit));
    await check('API client replace', () => replaceApiOAuthClient(ref, client, settings, edit));
    await check('API client delete', () => deleteApiOAuthSettings(ref, settings, edit));
    await check('custom API client', () => saveCustomApiOAuthClientId(settings, account.id, undefined, 'fixture', edit));
    await check('MCP client', () => saveRegisteredMcpOAuthClientId(ref, { clientId: 'fixture' }, settings, edit));
    await check('MCP client delete', () => deleteMcpOAuthSettings(ref, settings, edit));
    const custom = await import('../src/config/api-oauth-custom.ts');
    const { publishFencedOAuthState } = await import('../src/config/oauth-shared.ts');
    await check('OAuth publication', () => publishFencedOAuthState('fixture.token', { accountRevision: 1 }, settings, {
      agentEdit: edit, parseCurrent: JSON.parse, superseded: () => Error('stale'), unavailable: () => Error('failed'),
    }));
    const server = { tokenEndpoint: 'https://orders.example.com/token', authorizationEndpoint: 'https://orders.example.com/auth' };
    const app = custom.clientCredentialsClient({ clientId: 'fixture', clientSecret: 'fixture', tokenEndpoint: server.tokenEndpoint });
    const accountId = 'connection_app';
    const { deleteRevokedConnectionOAuthSettings } = await import('../src/connections/store.ts');
    const revoked = { ...account, policy: { ...account.policy, authMode: 'oauth' as const } };
    await check('revoked account cleanup', () => deleteRevokedConnectionOAuthSettings(revoked, undefined, settings, edit));
    await check('client credentials', () => custom.storeClientCredentialsApp({
      agentEdit: edit, settings, accountId, expectedClientRaw: null, client: app, retired: async () => false,
    }));
    const raw = custom.customApiOAuthClientRaw(app);
    await check('forget rejected secret', () => custom.forgetCustomApiOAuthClientSecret(settings, accountId, custom.oauthClientBinding(raw), edit));
    const pending = { ...account, id: 'connection_auth_code', lifecycle: 'pending' as const, policy: {
      kind: 'api' as const, allowedHosts: ['orders.example.com'], pathPrefixes: ['/'], headerName: 'Authorization',
      allowedMethods: ['GET'], authMode: 'oauth' as const, oauthProvider: 'custom' as const,
      oauthGrant: 'authorization_code' as const, oauthServer: server, oauthAttemptId: '4d9f3a2b-0c5e-4f8a-9b7d-2e3f4a5b6c7d',
    } };
    const url = await check('authorization start', () => custom.startCustomApiOAuthAuthorization({
      settings, agentEdit: edit, account: pending, expectedClientRaw: null, server, setupOperationId: 'fixture',
      client: custom.authorizationCodeClient({ clientId: 'fixture', server, callbackUrl: 'https://orders.example.com/callback' }),
      retired: async () => false,
    }));
    await check('authorization return', () => custom.completeCustomApiOAuthAuthorization({
      agentEdit: edit, state: url.searchParams.get('state')!, code: 'fixture', iss: null, account: async () => pending,
    }, { settings, fetchFn: async () => Response.json({ access_token: 'fixture', token_type: 'Bearer' }) }));
  });
}

test('refusing a move to a funded Agent suspends neither choice', async t => {
  const { config, db } = recipeKit();
  t.after(() => db.close());
  await config.createAgent(recipeAgent());
  const { slackPresence: _, ...second } = recipeAgent({ id: 'agent_other', name: 'Other' });
  const other = await config.createAgent(second);
  const original = await config.putAgentScheduleReference({
    agentId: AGENT, workspaceId: WORKSPACE, channelId: CHANNEL, createdByMembershipId: CREATOR,
    scheduleId: 'routine_move', runsAsMembershipId: CREATOR, authorityReceiptId: 'schedule_authority_old',
    requiredConnectionAccountIds: [], state: 'active',
  }, 0, 'system');
  await enroll(config, AGENT);
  await enroll(config, other.id);
  const move = () => config.putAgentScheduleReference({ ...original, agentId: other.id, authorityReceiptId: 'schedule_authority_new' },
    original.revision, { kind: 'member', membershipId: ADMIN });
  await assert.rejects(move(), /not available/);
  for (const id of [AGENT, other.id]) assert.equal((await config.getAgentFunding(id)).kind, 'engine');
  assert.deepEqual(await config.getAgentScheduleReference(original.scheduleId), original);
  await clearFunding(config, other.id);
  assert.equal((await move()).agentId, other.id);
  assert.equal((await config.getAgentFunding(AGENT)).kind, 'unavailable');
  assert.equal((await config.getAgentFunding(other.id)).kind, 'ordinary');
});

test('a stale write rolls back suspension and a failed suspension rolls back the write', async t => {
  const { config, db } = recipeKit();
  t.after(() => db.close());
  await config.createAgent(recipeAgent());
  await enroll(config, AGENT);
  const grant = { workspaceId: WORKSPACE, channelId: CHANNEL, agentId: AGENT, status: 'active' as const, createdByMembershipId: ADMIN };
  const editor = { kind: 'member' as const, membershipId: ADMIN };
  await assert.rejects(config.putAgentChannelGrant(grant, 1, editor), /revision/);
  assert.equal((await config.getAgentFunding(AGENT)).kind, 'engine');
  db.exec("CREATE TRIGGER fail_suspend BEFORE UPDATE ON config_agent_funding BEGIN SELECT RAISE(ABORT, 'stop suspension'); END;");
  await assert.rejects(config.putAgentChannelGrant(grant, 0, editor), /stop suspension/);
  assert.deepEqual(await config.listAgentChannelGrants(), []);
  assert.equal((await config.getAgentFunding(AGENT)).kind, 'engine');
});

const source = (file: string) => readFileSync(new URL('../src/' + file + '.ts', import.meta.url), 'utf8');

test('only creator reads load the comparison module, and old credential saves have an unverified editor', () => {
  const worker = source('cloudflare');
  const read = worker.split('async configGetAgentFunding(')[1]!.split('\n  }')[0]!;
  assert.match(read, /creator === undefined\) return .*replyFunding.*\n.*import\('\.\/config\/agent-funding.ts'\)/);
  assert.match(worker, /markApiCredentialReady\(target, editor \?\? 'unverified'\)/);
});

test('candidate promotion tests the refreshed payer before restoring credential attribution', () => {
  const admission = source('channels/slack-admission');
  assert.match(admission, /payer = turnPayer\([^;]+;\s+assignment = funding.kind === 'engine' [^:]+: payer \? assignment : await withAdmittedModelCredential/);
});
