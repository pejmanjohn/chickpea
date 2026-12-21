import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminRoutes } from '../src/admin/routes.ts';
import { agentEditor } from '../src/config/store.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { AGENT, ADMIN, CREATOR, recipeAgent, recipeKit, waitingSetup } from './helpers/agent-recipe-setup.ts';
import { enroll } from './fixtures/engine-binding.ts';
import { savedSubscription } from './fixtures/engine-binding.ts';

const choice = { kind: 'engine', engine: 'claude-code', modelPin: 'anthropic/claude-sonnet-4-6' };

test('the per-Agent funding route is absent even for its creator', async t => {
  const { db, config } = recipeKit();
  t.after(() => db.close());
  await config.createAgent(recipeAgent());
  const route = 'http://localhost/admin/api/agents/' + AGENT + '/funding';
  const request = (body?: unknown, member = CREATOR, headers: Record<string, string> = {}, hosted = false, machine = false, personal = false) => {
    const app = createAdminRoutes({ store: config, ...testAdminAuthority('fixture', undefined, undefined, {
      userId: 'user', membershipId: member, role: member === CREATOR ? 'member' : 'admin', organizationId: 'org', correlationId: 'request',
      credentialId: 'fixture', authenticatorKind: machine || personal ? 'personal_token' : 'better_auth', machine,
    }) });
    return app.request(route, {
      headers: testAdminHeaders('fixture', { 'content-type': 'application/json', ...headers }),
      ...(body ? { method: 'PUT', body: JSON.stringify(body) } : {}),
    }, hosted ? { CHICKPEA_TENANCY: 'installation' } : {});
  };
  for (const body of [undefined, choice]) assert.equal((await request(body)).status, 404);
});

for (const path of ['definition', 'model roles', 'archive', 'restore'] as const) {
  test(path + ' preserves funding across creator, system and admin edits', async t => {
    for (const member of [CREATOR, ADMIN, 'system']) {
      const { db, config } = recipeKit();
      t.after(() => db.close());
      let agent = await config.createAgent(recipeAgent());
      await enroll(config, AGENT);
      agent = await config.getAgent(AGENT);
      const editor = member === 'system' ? member : agentEditor(agent, member);
      if (path === 'definition') await config.updateAgent(AGENT, { instructions: 'Summarize.' }, agent.revision, editor);
      if (path === 'model roles') await config.updateAgentWithModelRoles(AGENT, {}, [{ role: 'image', modelId: null }], agent.revision, editor);
      if (path === 'archive') await config.archiveAgent(AGENT, {}, editor);
      if (path === 'restore') {
        const archived = await config.archiveAgent(AGENT, {}, 'system');
        await config.restoreAgent(AGENT, archived.revision, undefined, editor);
      }
      const funding = savedSubscription(config);
      assert.ok(funding);
      if (member === ADMIN) {
        await config.updateAgent(AGENT, {}, undefined, agentEditor(agent, CREATOR));
        await config.updateAgent(AGENT, {}, undefined, 'system');
        assert.ok(savedSubscription(config));
        if (path === 'archive') {
          const current = await config.getAgent(AGENT);
          await config.restoreAgent(AGENT, current.revision, undefined, agentEditor(current, CREATOR));
        }
        assert.deepEqual(savedSubscription(config), funding);
      }
    }
  });
}


test('pending recipe changes leave the funding choice intact', async t => {
  for (const member of [CREATOR, ADMIN, 'system']) {
    const kit = recipeKit();
    t.after(() => kit.db.close());
    await kit.create();
    await enroll(kit.config, AGENT);
    const agent = await kit.config.getAgent(AGENT);
    const result = await kit.config.updateAgentPendingSetup(AGENT, waitingSetup({ schedules: [] }),
      agent.revision, member === 'system' ? member : agentEditor(agent, member));
    assert.equal(result.outcome, 'written');
    assert.ok(savedSubscription(kit.config));
  }
});

for (const editor of ['system', 'unverified', { kind: 'creator', membershipId: CREATOR },
  { kind: 'member', membershipId: ADMIN }] as const) {
test('credential readiness and rotation preserve funding for ' + (typeof editor === 'string' ? editor : editor.kind), async t => {
  const { config, configLogic, db } = recipeKit();
  t.after(() => db.close());
  const agent = await config.createAgent(recipeAgent({ apiConnections: [{
    id: 'billing', displayName: 'Billing', allowedHosts: ['billing.example.test'],
    pathPrefixes: ['/'], headerName: 'Authorization', headerValuePrefix: 'Bearer ',
    allowedMethods: ['GET'], enabled: true, authMode: 'credential', lifecycleStatus: 'pending', statusText: '',
  }] }));
  const target = { agentId: AGENT, connectionId: 'billing', credentialRef: agent.apiConnections[0]!.credentialRef! };
  for (const pending of [true, false]) {
    await enroll(config, AGENT);
    const before = savedSubscription(config);
    assert.equal(configLogic.markApiCredentialReady(target, editor), pending);
    assert.deepEqual(savedSubscription(config), before);
  }
});
}

test('the released recipe request can reduce setup without invalidating a subscription', async t => {
  const { executeConfigRecipeRequest } = await import('../src/config/agent-recipe-store.ts');
  const kit = recipeKit();
  t.after(() => kit.db.close());
  await kit.create();
  await enroll(kit.config, AGENT);
  const result = executeConfigRecipeRequest(kit.configLogic, {
    kind: 'update_pending_setup', agentId: AGENT, pendingSetup: waitingSetup({ schedules: [] }),
    expectedRevision: (await kit.config.getAgent(AGENT)).revision,
  });
  assert.equal(result.kind, 'pending_setup_write');
  assert.equal(result.write.outcome, 'written');
  assert.ok(savedSubscription(kit.config));
});
