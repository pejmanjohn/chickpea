import { scheduleKit } from './helpers/funded-schedule.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminRoutes } from '../src/admin/routes.ts';
import { agentEditor } from '../src/config/store.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { AGENT, ADMIN, CREATOR, recipeAgent, recipeKit, waitingSetup } from './helpers/agent-recipe-setup.ts';
import { missingMethodError } from './helpers/mixed-build.ts';
import { enroll, routeForEnrollment } from './fixtures/engine-binding.ts';
import { forbidsOrdinaryCredentials } from '../src/config/model-access.ts';

const choice = { kind: 'engine', engine: 'claude-code', modelPin: 'anthropic/claude-sonnet-4-6' };
const ordinary = { kind: 'ordinary' };

test('only a same-origin creator session can compare and change funding on a standalone installation', async t => {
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
  const read = async (expected: unknown, body?: unknown) => {
    const response = await request(body);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const output = await response.json() as { comparison: string };
    assert.match(output.comparison, /^[a-f0-9]{64}$/);
    assert.deepEqual(output, { funding: expected, comparison: output.comparison });
    return output.comparison;
  };
  const first = await read(ordinary);
  const write = { comparison: first, funding: choice };
  for (const body of [undefined, write]) {
    assert.equal((await request(body, ADMIN)).status, 404);
    assert.equal((await request(body, CREATOR, {}, true)).status, 404);
    assert.equal((await request(body, CREATOR, {}, false, true)).status, 403);
    assert.equal((await request(body, CREATOR, {}, false, false, true)).status, 403);
    assert.equal((await request(body, CREATOR, { authorization: '' })).status, 401);
  }
  for (const headers of [{ origin: 'https://elsewhere.invalid' }, { 'sec-fetch-site': 'cross-site' }, { 'content-type': 'text/plain' }]) {
    assert.ok((await request(write, CREATOR, headers)).status >= 400);
  }
  for (const patch of [{ engine: 'unknown' }, { modelPin: 'invalid' }, { ownerMembershipId: ADMIN }]) {
    assert.equal((await request({ ...write, funding: { ...choice, ...patch } })).status, 400);
  }
  assert.equal((await request(write)).status, 400);
  const other = routeForEnrollment('another-agent', CREATOR);
  assert.equal((await request(write)).status, 400);
  assert.equal(await read(ordinary), first);
  other();
  const restore = routeForEnrollment(AGENT, CREATOR);
  const second = await read(choice, write);
  assert.equal((await request(write)).status, 409);
  const replacement = { ...choice, modelPin: 'anthropic/claude-opus-4-6' };
  const third = await read(replacement, { comparison: second, funding: replacement });
  const codex = { ...choice, engine: 'codex', modelPin: 'openai/gpt-6.1-terra' };
  for (const modelPin of [choice.modelPin, 'openai/gpt-5.4', 'openai/gpt-5.5', 'openai/gpt-5.5-other']) {
    assert.equal((await request({ comparison: third, funding: { ...codex, modelPin } })).status, 400);
  }
  const fourth = await read(codex, { comparison: third, funding: codex });
  await read(codex);
  restore();
  const final = await read(ordinary, { comparison: fourth, funding: ordinary });
  assert.notEqual(first, final);
  await config.archiveAgent(AGENT, {}, agentEditor(await config.getAgent(AGENT), CREATOR));
  const archived = await read(ordinary);
  assert.equal((await request({ comparison: archived, funding: choice })).status, 409);
  assert.equal(await read(ordinary), archived);
  assert.equal((await request(write)).status, 409);
});

for (const path of ['definition', 'model roles', 'archive', 'restore'] as const) {
  test(path + ' carries creator and system funding, suspends after an admin edit until confirmation', async t => {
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
      const funding = await config.getAgentFunding(AGENT);
      assert.equal(funding.kind, member === ADMIN ? 'unavailable' : 'engine');
      assert.equal(forbidsOrdinaryCredentials({ funding }, 'reply'), true);
      assert.equal(forbidsOrdinaryCredentials({ funding }, 'intent'), true);
      if (member === ADMIN) {
        await config.updateAgent(AGENT, {}, undefined, agentEditor(agent, CREATOR));
        await config.updateAgent(AGENT, {}, undefined, 'system');
        assert.equal((await config.getAgentFunding(AGENT)).kind, 'unavailable');
        if (path === 'archive') {
          const current = await config.getAgent(AGENT);
          await config.restoreAgent(AGENT, current.revision, undefined, agentEditor(current, CREATOR));
        }
        await enroll(config, AGENT);
        assert.equal((await config.getAgentFunding(AGENT)).kind, 'engine');
      }
    }
  });
}


test('pending recipe changes carry only verified creator and system writes', async t => {
  for (const member of [CREATOR, ADMIN, 'system']) {
    const kit = recipeKit();
    t.after(() => kit.db.close());
    await kit.create();
    await enroll(kit.config, AGENT);
    const agent = await kit.config.getAgent(AGENT);
    const result = await kit.config.updateAgentPendingSetup(AGENT, waitingSetup({ schedules: [] }),
      agent.revision, member === 'system' ? member : agentEditor(agent, member));
    assert.equal(result.outcome, 'written');
    assert.equal((await kit.config.getAgentFunding(AGENT)).kind, member === ADMIN ? 'unavailable' : 'engine');
  }
});

test('the ordinary reply lookup is one indexed funding miss, without a comparison hash', async t => {
  const { config, db } = recipeKit();
  t.after(() => db.close());
  await config.createAgent(recipeAgent());
  const reads = t.mock.method(db, 'get');
  assert.deepEqual(await config.getAgentFunding(AGENT), { kind: 'ordinary', comparison: '' });
  assert.equal(reads.mock.callCount(), 1);
  const [sql, ...args] = reads.mock.calls[0]!.arguments;
  assert.deepEqual(args, [AGENT]);
  const plan = db.all('EXPLAIN QUERY PLAN ' + sql, ...args);
  assert.match(String(plan[0]!.detail), /SEARCH f USING INDEX .*agent_id=/);
  assert.ok(plan.every(row => !String(row.detail).includes('SCAN')));
});

test('only a missing reply method on a pre-funding store means ordinary', async () => {
  const { CfConfigStore } = await import('../src/config/cf-state-proxies.ts');
  const old = new CfConfigStore({} as never);
  assert.deepEqual(await old.getAgentFunding(AGENT), { kind: 'ordinary', comparison: '' });
  await assert.rejects(old.getAgentFunding(AGENT, CREATOR));
  await assert.rejects(old.changeAgentFunding({} as never));
  const broken = new CfConfigStore({ async configGetAgentFunding() { throw new Error('offline'); } } as never);
  await assert.rejects(broken.getAgentFunding(AGENT), /offline/);
  const bad = new CfConfigStore({ async configGetAgentFunding() { throw new Error('db.get is not a function'); } } as never);
  await assert.rejects(bad.getAgentFunding(AGENT), /db.get/);
});

test('external edits suspend before the effect and after concurrent confirmation even on failure', async t => {
  const { withAgentEdit } = await import('../src/config/agent-edit.ts');
  const { config, db } = recipeKit();
  t.after(() => db.close());
  await config.createAgent(recipeAgent());
  await enroll(config, AGENT);
  await withAgentEdit(config, CREATOR, [AGENT], async () => {});
  assert.equal((await config.getAgentFunding(AGENT)).kind, 'engine');
  const revision = (await config.getAgent(AGENT)).revision;
  await assert.rejects(withAgentEdit(config, ADMIN, [AGENT], async () => {
    assert.equal((await config.getAgentFunding(AGENT)).kind, 'unavailable');
    assert.equal((await config.getAgent(AGENT)).revision, revision, 'keep the definition CAS intact');
    await enroll(config, AGENT);
    assert.equal((await config.getAgentFunding(AGENT)).kind, 'engine');
    throw new Error('cleanup failed');
  }), /cleanup failed/);
  await config.updateAgent(AGENT, {}, undefined, 'system');
  assert.equal((await config.getAgentFunding(AGENT)).kind, 'unavailable');
});

test('the inference guard stays closed even for a future payer shape or an image purpose', () => {
  const payer = { agentId: AGENT, ownerMembershipId: CREATOR, kind: 'ordinary' };
  assert.equal(forbidsOrdinaryCredentials({ payer }, 'intent'), true);
  assert.equal(forbidsOrdinaryCredentials({ payer }, 'image'), true);
});

for (const editor of ['system', 'unverified', { kind: 'creator', membershipId: CREATOR },
  { kind: 'member', membershipId: ADMIN }] as const) {
test('credential readiness and rotation respect the editor ' + (typeof editor === 'string' ? editor : editor.kind), async t => {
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
    assert.equal(configLogic.markApiCredentialReady(target, editor), pending);
    const carries = editor === 'system' || (typeof editor !== 'string' && editor.kind === 'creator');
    assert.equal((await config.getAgentFunding(AGENT)).kind, carries ? 'engine' : 'unavailable');
  }
});
}

test('a held store can answer only the reply lookup as ordinary, never an Admin read or write', async t => {
  const { config, db } = recipeKit();
  t.after(() => db.close());
  const agent = await config.createAgent(recipeAgent());
  const { CfConfigStore } = await import('../src/config/cf-state-proxies.ts');
  const store = new CfConfigStore({
    configGetAgentFunding: async () => { throw missingMethodError('configGetAgentFunding'); },
    configChangeAgentFunding: async () => { throw missingMethodError('configChangeAgentFunding'); },
    configGetAgent: () => ({ ok: true, value: agent }),
  } as never);
  assert.equal((await store.getAgentFunding(AGENT)).kind, 'ordinary');
  t.after(routeForEnrollment(AGENT, CREATOR));
  assert.deepEqual(await store.getAgentFunding(AGENT), { kind: 'unavailable', comparison: '' });
  const app = createAdminRoutes({ store, ...testAdminAuthority('fixture', undefined, undefined, {
    userId: 'user', membershipId: CREATOR, role: 'member', organizationId: 'org', correlationId: 'request',
    credentialId: 'fixture', authenticatorKind: 'better_auth', machine: false,
  }) });
  for (const method of ['GET', 'PUT']) {
    const response = await app.request('http://localhost/admin/api/agents/' + AGENT + '/funding', {
      method, headers: testAdminHeaders('fixture', { 'content-type': 'application/json' }),
      ...(method === 'PUT' ? { body: JSON.stringify({ comparison: '', funding: choice }) } : {}),
    }, {});
    assert.equal(response.status, 503);
    assert.equal(await response.text(), '');
  }
  const broken = new CfConfigStore({ configGetAgentFunding() {
    throw new TypeError('configGetAgentFunding: db.get is not a function');
  } } as never);
  await assert.rejects(broken.getAgentFunding(AGENT), /db.get/);
});

test('the released recipe request can reduce setup but cannot carry a subscription', async t => {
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
  assert.equal((await kit.config.getAgentFunding(AGENT)).kind, 'unavailable');
});

for (const status of ['admitting', 'running']) {
  test('funding conflicts atomically while a schedule is ' + status, async t => {
    const f = await scheduleKit();
    t.after(() => f.db.close());
    await f.add();
    const queued = await f.manual();
    await f.add('routine_busy');
    const run = await f.manual('routine_busy');
    await f.routines.startAdmissionAttempt({
      occurrenceId: run.id, owner: 'test', invokeStartedAt: run.queuedAt, leaseUntil: run.queuedAt + 5000,
    });
    if (status === 'running') await f.routines.beginOccurrence({
      occurrenceId: run.id, flueRunId: 'flue_busy', startedAt: run.queuedAt + 1,
    });
    await assert.rejects(enroll(f.config, AGENT), /conflict/);
    assert.equal((await f.config.getAgentFunding(AGENT)).kind, 'ordinary');
    assert.equal((await f.routines.getRun(queued.id))?.status, 'queued');
    assert.equal((await f.routines.getRoutine(queued.routineId))?.state, 'active');
  });
}
