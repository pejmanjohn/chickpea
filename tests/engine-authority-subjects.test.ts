import { opaqueId } from '../src/work/admission.ts';
import assert from 'node:assert/strict';
import timers from 'node:timers/promises';
import { test } from 'node:test';
import { authorizeEngineSource } from '../src/config/engine-source.ts';
import { runningEngine } from '../src/routines/engine-execution.ts';
import { connectEngine } from '../src/sandbox/native/engine-connection.ts';
import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import { occurrenceHost } from '../src/sandbox/native/engine-host.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { checkEngineAuthority } from '../src/config/engine-authority.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import type { RoutineRpcRequest } from '../src/routines/types.ts';
import { seedHostedClaude } from './fixtures/hosted-claude.ts';
import { enroll, hostedPin, installHostedPin } from './fixtures/engine-binding.ts';
import { localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { resetEngineModelsForTests } from '../src/model-catalog/engines.ts';
import { START } from './helpers/agent-recipe-setup.ts';
import { fixture } from './helpers/engine-occurrence.ts';

for (const [change, decision] of [
  ['membership', 'member_inactive'], ['overlay', 'member_inactive'], ['binding', 'member_inactive'],
  ['memory', 'allowed'], ['agent', 'allowed'], ['MCP', 'allowed'],
] as const) {
  test('Slack and occurrence authority both observe a changed ' + change, async t => {
    const { stores, slack, subject, db, env, payer, account, agent } = await fixture(t);
    const check = (expected: string) => {
      for (const request of [slack, { ...slack, kind: 'slack_turn' as const }, subject]) {
        assert.equal(checkEngineAuthority(stores, request, env), expected);
      }
    };
    check('allowed');
    switch (change) {
      case 'membership': db.run("UPDATE identity_memberships SET status = 'removed' WHERE membership_id = ?", payer); break;
      case 'overlay': stores.identity.setMembershipAccessOverlay({
        membershipId: payer, organizationId: stores.identity.getOrganization()!.id, accessStatus: 'suspended',
      }); break;
      case 'binding': t.mock.method(stores.identity, 'resolveSlackIdentity', () => undefined); break;
      case 'memory': stores.memory.putAgentMemory({ agentId: agent.id, expectedRevision: 0, body: 'New' }); break;
      case 'agent': stores.config.updateAgent(agent.id, { instructions: 'Edited' }, agent.revision); break;
      case 'MCP': stores.config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision); break;
    }
    check(decision);
  });
}

test('a cold standalone state owner checks the staged model against its stored engine list', async t => {
  const { stores, slack, env } = await fixture(t);
  t.after(resetEngineModelsForTests);
  const view = stores.turnJobs.runnerView(slack.turnJobId);
  const plan = view.job!.runtimePlan!;
  t.mock.method(stores.turnJobs, 'runnerView', () => view);
  const check = (model: string) => {
    view.job!.runtimePlan = { ...plan, model, runtimeModel: 'claude-code/' + model.split('/')[1] };
    return checkEngineAuthority(stores, slack, env);
  };
  await installHostedPin(localGatewayAppStores(stores).settings);
  resetEngineModelsForTests();
  assert.equal(check(hostedPin), 'allowed');
  assert.equal(check(hostedPin + '-missing'), 'route_changed');
});

test('only the winning attempt and persisted submission have authority until first settlement', async t => {
  const { db, stores, env, subject, slack, attach, settle, control } = await fixture(t, false);
  const check = () => checkEngineAuthority(stores, subject, env);
  assert.equal(check(), 'turn_ended');
  attach();
  assert.equal(check(), 'allowed');
  for (const wrong of [{ attemptId: 'other' }, { instanceId: 'other' }, { submissionId: 'other' },
    { occurrenceId: 'other' }, { early: {} }, { v: 2 }]) {
    assert.notEqual(checkEngineAuthority(stores, { ...subject, ...wrong } as typeof subject, env), 'allowed');
  }
  assert.notEqual(checkEngineAuthority(stores, { ...slack, kind: 'unknown' } as never, env), 'allowed');
  assert.notEqual(checkEngineAuthority(stores, subject, { ...env, CHICKPEA_NATIVE_ENGINES: '[]' }), 'allowed');
  const receipt = (id: string) => db.run(
    "UPDATE routine_run_admissions SET flue_agent_receipt_json = json_set(flue_agent_receipt_json, '$.submissionId', ?)", id);
  receipt('other');
  assert.equal(check(), 'turn_ended');
  receipt(subject.submissionId);
  assert.equal(check(), 'allowed');
  assert.equal(settle().status, 'running');
  assert.equal(check(), 'turn_ended');
  assert.equal(checkEngineAuthority(stores, slack, env), 'allowed');
  control('pause');
  assert.equal(stores.routines.claimDelivery({
    occurrenceId: subject.occurrenceId, at: START, leaseUntil: START + 10,
  }), 'superseded');
});

test('only an exact versioned execution reply permits an occurrence authority call, never a Slack allow', async t => {
  const { subject, stores, env } = await fixture(t);
  const { lookupOccurrenceExecution, executionReply } = await import('../src/routines/engine-execution.ts');
  const { instanceId, submissionId } = subject;
  let calls = 0;
  let reply: unknown;
  let decision: unknown = 'allowed';
  const stub = {
    async routinesExecute(request: RoutineRpcRequest) {
      assert.deepEqual(request, { kind: 'engine_execution', v: 1, instanceId, submissionId });
      return { ok: true, value: reply };
    },
    async engineAuthority(request: typeof subject) {
      calls++;
      assert.deepEqual(request, subject);
      return { ok: true, value: decision };
    },
  } as unknown as TagStateRpc;
  const lookup = () => lookupOccurrenceExecution(stub, instanceId, submissionId);
  assert.equal(await lookupOccurrenceExecution({} as TagStateRpc, instanceId, submissionId), undefined);
  const answer = executionReply(stores.routines, { kind: 'engine_execution', v: 1, instanceId, submissionId });
  for (reply of [undefined, {}, { kind: 'agent_dispatch', envelope: {} }, { ...answer, v: 2 }, { ...answer, execution: null }]) {
    assert.equal(await lookup(), undefined);
  }
  assert.equal(calls, 0);
  reply = answer;
  const execution = await lookup();
  assert.ok(execution);
  for (decision of ['allowed', undefined, {}, { kind: 'occurrence', v: 2, decision: 'allowed' }]) {
    assert.equal(await execution.check(), 'turn_ended');
  }
  decision = { kind: 'occurrence', v: 1, decision: checkEngineAuthority(stores, subject, env) };
  assert.equal(await execution.check(), 'allowed');
  assert.equal(calls, 5);
});

test('winning prepare owns one private job through reattachment and bounds it by the occurrence deadline', async t => {
  const { state, marker, prepare, stores, subject } = await fixture(t);
  const first = state();
  assert.match(first.firstJobId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(first, { ...marker, firstJobId: first.firstJobId });
  assert.equal(prepare(), 'started');
  assert.deepEqual(state(), first);
  assert.doesNotMatch(JSON.stringify(stores.routines.listRuns()), /engine_run_json|firstJobId|requesterMembershipId/);
  assert.equal(stores.routines.findRunningAgentDispatch(subject.instanceId), undefined);
  const { executionReply } = await import('../src/routines/engine-execution.ts');
  const { execution } = executionReply(stores.routines, { kind: 'engine_execution', v: 1,
    instanceId: subject.instanceId, submissionId: subject.submissionId });
  assert.equal(execution?.expiresAt, START + 60_000);
  assert.equal(execution?.firstJobId, first.firstJobId);
});

for (const engine of ['claude-code', 'codex'] as const) {
  test(engine + ' recreating the same Agent id with the same payer and pin cannot authorize the deleted Agent’s job', async t => {
    const { stores, slack, env, agent, account, payer, db, plan, config, subject } = await fixture(t, true, engine);
    assert.equal(checkEngineAuthority(stores, slack, env), 'allowed');
    // End the occurrence so the replacement can enroll while the Slack job is still staged.
    db.run("UPDATE routine_runs SET status = 'failed', finished_at = started_at WHERE id = ?", subject.occurrenceId);
    stores.config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision);
    assert.ok(stores.config.deleteAgent(agent.id));
    stores.config.createAgent({ id: agent.id, name: 'Replacement', instructions: 'Read.', enabled: true,
      creatorMembershipId: payer, lifecycle: 'active', model: plan.model, skills: [], mcpServers: [], apiConnections: [], repositories: [] });
    await enroll(config, agent.id, plan.model, engine);
    assert.notEqual(stores.config.getAgent(agent.id).credentialIncarnation, agent.credentialIncarnation);
    assert.equal(checkEngineAuthority(stores, slack, env), 'agent_changed');
  });

  test(engine + ' admits a conversational Slack requester only with the matching staged turn', async t => {
    const { stores, env, slack } = await fixture(t, true, engine);
    const view = stores.turnJobs.runnerView(slack.turnJobId);
    const job = view.job!;
    t.mock.method(stores.turnJobs, 'runnerView', () => view);
    const { actorMembershipId: _actor, ...request } = slack;
    const check = () => checkEngineAuthority(stores, request, env);
    assert.equal(check(), 'not_staged');
    delete job.turn.actorMembershipId;
    assert.equal(check(), 'not_staged');
    const plan = job.runtimePlan!;
    delete plan.actorMembershipId;
    plan.connectionAccountIds = [];
    delete plan.managedConnections;
    delete plan.connectionSelections;
    assert.equal(check(), 'allowed');
    job.turn.userId = '';
    assert.equal(check(), 'not_staged');
  });

  test(engine + ' the staged turn and plan must agree on the active requester', async t => {
    const { stores, env, slack, payer } = await fixture(t, true, engine);
    const { resolution } = stores.identity.provisionSlackMember({ slackTeamId: slack.workspaceId, slackUserId: 'U23456789' });
    const other = resolution.membership.id;
    assert.equal(resolution.membership.status, 'active');
    assert.notEqual(other, payer);
    const request = { ...slack, actorMembershipId: other };
    const view = stores.turnJobs.runnerView(slack.turnJobId);
    const job = view.job!;
    t.mock.method(stores.turnJobs, 'runnerView', () => view);
    const check = () => checkEngineAuthority(stores, request, env);
    assert.equal(check(), 'not_staged');
    job.turn.actorMembershipId = other;
    assert.equal(check(), 'not_staged');
    job.turn.actorMembershipId = payer;
    job.runtimePlan!.actorMembershipId = other;
    assert.equal(check(), 'not_staged');
    job.turn.actorMembershipId = other;
    assert.equal(check(), 'allowed');
  });

  for (const change of ['clear', 'replace', 'incarnation', 'route', 'inactive', 'delete'] as const) {
    test(engine + ' — a teammate edit preserves both frozen plans until authority changes — ' + change, async t => {
      const { agent, db, stores, subject, env, slack, payer, account } = await fixture(t, true, engine);
      stores.config.updateAgent(agent.id, {}, agent.revision);
      const decide = () => [slack, subject].map(input => checkEngineAuthority(stores, input, env));
      assert.deepEqual(decide(), ['allowed', 'allowed']);
      for (const wrong of [{ workspaceId: 'other' }, { agentId: 'other' }]) {
        assert.notEqual(checkEngineAuthority(stores, { ...slack, ...wrong }, env), 'allowed');
      }
      switch (change) {
        case 'clear': db.run("DELETE FROM app_settings WHERE key LIKE 'provider.%.connection'"); break;
        case 'replace': db.run("UPDATE app_settings SET value = json_set(value, '$.revision', ?) WHERE key LIKE 'provider.%.connection'", crypto.randomUUID()); break;
        case 'incarnation': db.run("UPDATE config_agents SET credential_incarnation = ? WHERE id = ?",
          'agent_' + '0'.repeat(32), agent.id); break;
        case 'route': env.CHICKPEA_NATIVE_ENGINES = '[]'; break;
        case 'inactive': db.run("UPDATE identity_memberships SET status = 'removed' WHERE membership_id = ?", payer); break;
        case 'delete':
          stores.config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision);
          assert.ok(stores.config.deleteAgent(agent.id));
          break;
      }
      for (const result of decide()) assert.notEqual(result, 'allowed');
    });
  }
}

for (const engine of ['claude-code', 'codex'] as const) {
  test(engine + ' enrollment cannot authorize a matching hosted plan, issue access or reseal it', async t => {
    const { bindEngineEnv, configureWorkspaceSubscriptionEnrollment, workspaceSubscriptionEnabled } =
      await import('../src/config/installation-admission.ts');
    const { scopeInstallationEnv } = await import('../src/config/installation-scope.ts');
    const { installedEngines, matchesConnection } = await import('../src/config/model-routing.ts');
    const { engineAccess, EngineReplyRefused, liveEngineModel, engineRouteFor } = await import('../src/agents/engine-route.ts');
    const { engineScope } = await import('../src/config/engine-source.ts');
    const { issueSource } = await import('../src/config/engine-transport.ts');
    const { readWorkspaceConnection } = await import('../src/config/workspace-connection-record.ts');
    const f = await fixture(t, true, engine);
    const { stores, db, plan, slack } = f;
    const route = plan.modelRoute!;
    const provider = engine === 'codex' ? 'openai' : 'anthropic';
    const installationId = route.connection!.installationId;
    assert.equal(checkEngineAuthority(stores, slack, f.env), 'allowed');
    assert.ok(engineAccess(f.env, plan, slack.submissionId));
    const env = scopeInstallationEnv({ ...f.env, CHICKPEA_TENANCY: 'installation' }, { installationId });
    bindEngineEnv(db, env);
    const view = stores.turnJobs.runnerView(slack.turnJobId);
    const hosted = { ...plan, installation: { version: 1 as const, installationId } };
    view.job!.runtimePlan = hosted;
    t.mock.method(stores.turnJobs, 'runnerView', () => view);
    configureWorkspaceSubscriptionEnrollment(async () => true);
    t.after(() => configureWorkspaceSubscriptionEnrollment(undefined));
    assert.ok(await workspaceSubscriptionEnabled(env, provider));
    assert.deepEqual(installedEngines(env), [{ engine }]);
    const store = { db, env, identity: stores.identity, settings: stores.settings };
    if (provider === 'anthropic') await seedHostedClaude(store);
    else {
      assert.equal(readWorkspaceConnection(store, provider).usable, false);
      const { seedSubscription } = await import('./fixtures/workspace-subscription.ts');
      await seedSubscription(db, provider, undefined, env);
    }
    const current = readWorkspaceConnection(store, provider);
    assert.ok(current.usable && matchesConnection(route, current));
    assert.equal(engineRouteFor(env, plan.agentId, plan.model), undefined);
    assert.deepEqual(liveEngineModel(env, hosted), { model: plan.model });
    assert.throws(() => engineAccess(env, hosted, slack.submissionId), EngineReplyRefused);
    assert.equal(checkEngineAuthority(stores, slack, env), 'route_changed');
    assert.equal(engineScope(stores, env, engine), null);
    assert.equal(await authorizeEngineSource(stores, env, slack), 'route_changed');
    await assert.rejects(issueSource(store, current), /invalid_engine_binding/);
  });
}

for (const engine of ['claude-code', 'codex'] as const) {
  test(engine + ' hosted occurrence permits bind the installation and exact attached run in both directions', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: START + 2 });
    const a = await fixture(t, true, engine, 'scope_a');
    const b = await fixture(t, true, engine, 'scope_b');
    for (const [own, other] of [[a, b], [b, a]] as const) {
      const { stores, subject, env, plan } = own;
      const { target } = runningEngine(stores.routines, subject.occurrenceId)!;
      const host = occurrenceHost(env, target, { route: plan.modelRoute });
      const issue = (nonce: string) => withCloudflareUserAgent(() =>
        authorizeEngineSource(stores, env, { ...subject, nonce }, true));
      assert.equal(await withCloudflareUserAgent(() => authorizeEngineSource(stores, env, subject, true)), 'allowed');
      assert.equal(await authorizeEngineSource(stores, env, subject), 'route_changed');
      const nonce = crypto.randomUUID();
      const answer = await issue(nonce);
      assert.equal(typeof answer, 'object', String(answer));
      assert.ok(typeof answer === 'object' && answer.kind === 'workspace');
      assert.equal(host.authorizeSource(answer.source), false);
      assert.equal(await host.authorizePermit(async () => answer), false);
      assert.throws(() => occurrenceHost(other.env, target, { route: other.plan.modelRoute }));
      for (const [db, scope] of [[other.stores, env], [stores, other.env], [other.stores, other.env]] as const) {
        const crossed = await authorizeEngineSource(db, scope, { ...subject, nonce }, true);
        assert.ok(typeof crossed === 'string' && crossed !== 'allowed');
      }
      const changedRoute = occurrenceHost(env, target, { route: { ...plan.modelRoute!, incarnation: 'replaced' } });
      assert.equal(await changedRoute.authorizePermit((_, challenge) => issue(challenge)), false);
      const foreign = runningEngine(other.stores.routines, other.subject.occurrenceId)!;
      const crossed = occurrenceHost(other.env, foreign.target, { route: other.plan.modelRoute });
      assert.equal(await crossed.authorizePermit((_, challenge) => issue(challenge)), false);
      for (const field of ['firstJobId', 'runsAsMembershipId', 'agentId', 'submissionId', 'occurrenceId']) {
        const changed = occurrenceHost(env, { ...target, [field]: crypto.randomUUID() }, { route: plan.modelRoute });
        assert.equal(await changed.authorizePermit((_, challenge) => issue(challenge)), false);
      }
      assert.equal(await host.authorizePermit((_, challenge) => issue(challenge)), true);
      assert.equal(await host.authorizePermit((_, challenge) => issue(challenge)), false);
    }
  });
}

for (const engine of ['claude-code', 'codex'] as const) {
  for (const change of ['remove', 'replace', 'withdraw', 'member', 'incarnation', 'grant', 'pause', 'delete'] as const) {
    test(engine + ' hosted occurrence rechecks ' + change + ' before the next permit', async t => {
      t.mock.timers.enable({ apis: ['Date'], now: START + 2 });
      const { db, stores, env, subject, payer, control, agent } = await fixture(t, true, engine, 'scope_a');
      const issue = () => withCloudflareUserAgent(() =>
        authorizeEngineSource(stores, env, { ...subject, nonce: crypto.randomUUID() }, true));
      assert.equal(typeof await issue(), 'object');
      switch (change) {
        case 'remove': db.run("DELETE FROM app_settings WHERE key LIKE 'provider.%.connection'"); break;
        case 'replace': db.run("UPDATE app_settings SET value = json_set(value, '$.revision', ?) WHERE key LIKE 'provider.%.connection'", crypto.randomUUID()); break;
        case 'withdraw': (await import('../src/config/installation-admission.ts')).configureWorkspaceSubscriptionEnrollment(async () => false); break;
        case 'member': db.run("UPDATE identity_memberships SET status = 'removed' WHERE membership_id = ?", payer); break;
        case 'incarnation': db.run('UPDATE config_agents SET credential_incarnation = ? WHERE id = ?', 'agent_' + '0'.repeat(32), agent.id); break;
        case 'grant': t.mock.method(stores.config, 'listAgentChannelGrants', () => []); break;
        case 'pause': control('pause'); break;
        case 'delete': db.run('UPDATE routines SET deleted_at = ?', START); break;
      }
      const denied = await issue();
      assert.ok(typeof denied === 'string' && denied !== 'allowed');
    });
  }
}

test('a hosted source expires at fifteen seconds and cannot be reused for a second claim', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START + 2 });
  const { stores, env, plan, subject } = await fixture(t, true, 'claude-code', 'scope_a');
  const { target } = runningEngine(stores.routines, subject.occurrenceId)!;
  const engineLink = t.mock.fn(async () => ({ ok: false, reason: 'capacity' } as const));
  const { startCommand } = await import('./fixtures/engine-container.ts');
  for (const expired of [true, false]) {
    const host = occurrenceHost(env, target, { route: plan.modelRoute, sandbox: { engineLink } });
    const session = host.open();
    const check = (_: boolean, nonce: string) => withCloudflareUserAgent(() =>
      authorizeEngineSource(stores, env, { ...subject, nonce }, true));
    assert.equal(await host.authorizePermit(check), true);
    if (expired) t.mock.timers.tick(15_000);
    const send = () => session.exchange({ job: session.job, command: startCommand });
    await assert.rejects(send);
    await assert.rejects(send);
    assert.equal(engineLink.mock.callCount(), expired ? 0 : 1);
  }
});

test('a hosted schedule waits out an owner clock that runs ahead', async t => {
  const now = START + 2;
  t.mock.timers.enable({ apis: ['Date'], now });
  const waits: number[] = [];
  t.mock.method(timers, 'setTimeout', async (ms: number) => { waits.push(ms); t.mock.timers.tick(ms); });
  const { stores, env, plan, subject } = await fixture(t, true, 'claude-code', 'scope_a');
  const { target } = runningEngine(stores.routines, subject.occurrenceId)!;
  const engineLink = t.mock.fn(async () => ({ ok: false, reason: 'capacity' } as const));
  const { startCommand } = await import('./fixtures/engine-container.ts');
  for (const lead of [6000, 1500]) {
    const host = occurrenceHost(env, target, { route: plan.modelRoute, sandbox: { engineLink } });
    const session = host.open();
    const permitted = await host.authorizePermit(async (_, nonce) => {
      t.mock.timers.setTime(now + lead);
      const decision = await withCloudflareUserAgent(() => authorizeEngineSource(stores, env, { ...subject, nonce }, true));
      t.mock.timers.setTime(now);
      return decision;
    });
    assert.equal(permitted, lead === 1500);
    if (permitted) await assert.rejects(session.exchange({ job: session.job, command: startCommand }));
  }
  assert.deepEqual(waits, [1500]);
  assert.equal(engineLink.mock.callCount(), 1, 'the source reached the companion');
});

for (const engine of ['claude-code', 'codex'] as const) for (const ending of ['replacement', 'release']) {
  test(engine + ' hosted schedule can return a browser picture only on its own link before ' + ending, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: START + 2 });
    const { stores, env, plan, subject } = await fixture(t, true, engine, 'scope_a');
    const { target } = runningEngine(stores.routines, subject.occurrenceId)!;
    const { startCommand } = await import('./fixtures/engine-container.ts');
    const { privatePreview } = await import('./fixtures/engine-media.ts');
    const { images, output } = privatePreview('browser_call');
    const seen: unknown[] = [];
    let misdirected: Awaited<ReturnType<typeof wrongHost.engineLink>> | undefined;
    const wrongHost = connectEngine({ ...env, ENGINE: { idFromName: String, get: () => ({
      engineLink: async () => ({ ok: true, installationId: 'scope_a' }),
    }) } }, engineSandboxId('another_turn', 'scope_a'));
    const host = occurrenceHost(env, target, { route: plan.modelRoute, sandbox: {
      async engineLink(call) {
        assert.equal(call.installationId, 'scope_a');
        // A real, still-authorized result cannot be sent to a different turn at this installation.
        if (call.op === 'exchange' && call.request.command.kind === 'result') {
          misdirected = await wrongHost.engineLink(call);
        }
        if (call.op === 'exchange') seen.push(call.request.command);
        return { ok: true, installationId: 'scope_a', spent: 0, occurrenceReport: 1, media: true, followUp: true,
          ...(call.op === 'claim' && { sourceVersion: 1, bindingDigest: call.source!.bindingDigest, pageBoot: crypto.randomUUID() }) };
      },
    } });
    const link = host.open();
    assert.ok(await host.authorizePermit((_, nonce) => withCloudflareUserAgent(() =>
      authorizeEngineSource(stores, env, { ...subject, nonce }, true))));
    const { job } = link;
    await link.exchange({ job, command: startCommand });
    assert.ok(link.media);
    assert.equal(link.renderPage, undefined);
    assert.equal(link.followUp, false);
    await assert.rejects(link.exchange({ job, command: { kind: 'permit', seq: 3, followUp: 'another request' } }));
    const command = { kind: 'result' as const, seq: 2, output, images };
    await assert.rejects(link.exchange({ job: { ...job, submissionId: crypto.randomUUID() }, command }));
    await assert.rejects(link.exchange({ job, command: { ...command, images: [...images, ...images] } }));
    await link.exchange({ job, command });
    assert.deepEqual(misdirected, { ok: false, reason: 'no_grant' });
    // Neither replacement nor release sends erase on the old link, so its negotiated media is still set.
    if (ending === 'replacement') host.open();
    else assert.ok(await host.release());
    assert.ok(link.media);
    await assert.rejects(link.exchange({ job, command }), { reason: 'no_grant' });
    await link.exchange({ job, command: { kind: 'erase' } });
    await assert.rejects(link.exchange({ job, command }));
    assert.deepEqual(seen, [command, { kind: 'erase' }]);
  });
}

for (const [fact, reason] of [
  ['installation', 'owner_installation'], ['organization', 'owner_organization'], ['workspace', 'owner_workspace'],
  ['instance', 'not_owner'], ['claimBy', 'not_owner'], ['receipt', 'not_staged'], ['route', 'unbound'],
  ['expiry', 'turn_ended'], ['event editor', 'member_inactive'],
] as const) {
  test('hosted occurrence authority checks ' + fact, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: START + 2 });
    const { hostedOccurrenceAuthority } = await import('../src/config/engine-authority.ts');
    const { db, stores, env, subject, payer, agent } = await fixture(t, true, 'claude-code', 'scope_a');
    const scope = { ...env };
    const check = () => withCloudflareUserAgent(async () => hostedOccurrenceAuthority(stores, subject, scope));
    assert.equal(await withCloudflareUserAgent(() => authorizeEngineSource(stores, env, subject, true)), 'allowed');
    assert.ok('plan' in await check());
    switch (fact) {
      case 'installation': db.run("UPDATE installation_binding SET installation_id = 'other'"); break;
      case 'organization': db.run("UPDATE installation_binding SET organization_id = 'other'"); break;
      case 'workspace': {
        const org = stores.identity.getOrganization()!;
        t.mock.method(stores.identity, 'getOrganization', () => ({ ...org, slackTeamId: 'other' }));
        break;
      }
      case 'instance': subject.instanceId = 'unscoped'; break;
      case 'claimBy': Object.assign(subject, { claimBy: START + 10 }); break;
      case 'receipt': db.run("UPDATE config_agent_schedule_references SET authority_receipt_id = 'other'"); break;
      case 'route': Reflect.deleteProperty(scope, 'ENGINE'); break;
      case 'expiry': t.mock.timers.tick(59_998); break;
      case 'event editor': {
        db.run("UPDATE routine_runs SET trigger_source = 'event'");
        db.run("UPDATE routines SET trigger_kind = 'event'");
        t.mock.method(stores.config, 'getAgent', () => ({ ...agent, creatorMembershipId: 'other', editPolicy: 'creator' }));
        assert.ok('plan' in await check());
        db.run("UPDATE identity_memberships SET role = 'member' WHERE membership_id = ?", payer);
        break;
      }
    }
    const result = await check();
    assert.ok('decision' in result);
    assert.equal(result.reason, reason);
  });
}

test('automatic pause after three failures preserves another attached run, while a person stops it', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START + 2 });
  const { db, stores, env, subject, state, control } = await fixture(t, true, 'claude-code', 'scope_a');
  const check = () => withCloudflareUserAgent(() => authorizeEngineSource(stores, env, subject, true));
  assert.equal(await check(), 'allowed');
  // One active run per routine. Simulate the state left by a sibling's automatic pause.
  db.run("UPDATE routines SET state = 'paused', paused_reason = 'consecutive_failures', consecutive_failures = 3");
  assert.equal(state().stopPending, undefined);
  assert.equal(await check(), 'allowed');
  control('pause');
  assert.equal(state().stopPending, true);
  assert.equal(await check(), 'stopped');
});

test('a replaced connection during ChatGPT renewal is a route change', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START + 2 });
  const { db, stores, env, subject } = await fixture(t, true, 'codex', 'scope_a');
  const { seedSubscription } = await import('./fixtures/workspace-subscription.ts');
  await seedSubscription(db, 'openai', 90_000, env);
  const fetch = t.mock.fn(async () => {
    db.run("UPDATE app_settings SET value = json_set(value, '$.revision', ?) WHERE key LIKE 'provider.%.connection'", crypto.randomUUID());
    return new Response(null, { status: 503 });
  });
  assert.equal(await withCloudflareUserAgent(() => authorizeEngineSource(stores, env,
    { ...subject, nonce: crypto.randomUUID() }, true, { fetch })), 'route_changed');
  assert.equal(fetch.mock.callCount(), 1);
});

test('an owner timeout records only a reason and an opaque occurrence reference', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START + 2 });
  const { stores, env, subject } = await fixture(t, true, 'claude-code', 'scope_a');
  const warn = t.mock.method(console, 'warn', () => {});
  const { configureInstallationAdmission } = await import('../src/config/installation-admission.ts');
  configureInstallationAdmission(async () => { t.mock.timers.tick(15_000); return 'admitted'; });
  assert.equal(await withCloudflareUserAgent(() => authorizeEngineSource(stores, env,
    { ...subject, nonce: crypto.randomUUID() }, true)), 'turn_ended');
  const log = warn.mock.calls.at(-1)!.arguments[0];
  assert.ok(log.turnRef && !JSON.stringify(log).includes(subject.occurrenceId));
  assert.deepEqual(log, { event: 'chickpea.native_engine.hosted_refusal', site: 'owner_permit', reason: 'timeout', flueSubmissionRef: opaqueId('fluesubmission', subject.submissionId), turnRef: log.turnRef });
});

test('each signed occurrence field is required even with an otherwise valid source', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START + 2 });
  const { stores, env, plan, subject } = await fixture(t, true, 'claude-code', 'scope_a');
  const { hostedSourceRefusal } = await import('../src/config/hosted-source-verifier.ts');
  const { target } = runningEngine(stores.routines, subject.occurrenceId)!;
  const route = plan.modelRoute!;
  const nonce = crypto.randomUUID();
  const decision = await withCloudflareUserAgent(() => authorizeEngineSource(stores, env, { ...subject, nonce }, true));
  assert.ok(typeof decision === 'object' && decision.kind === 'workspace');
  const verify = (changedTarget = target, changedRoute = route) => hostedSourceRefusal(env, decision.source,
    'anthropic', route.connection!, { nonce, target: changedTarget, route: changedRoute, proof: decision.occurrenceProof });
  assert.equal(verify(), undefined);
  for (const field of ['engine', 'model', 'expiresAt', 'instanceId']) {
    assert.equal(verify({ ...target, [field]: field === 'expiresAt' ? target.expiresAt + 1 : 'other' }), 'source_proof', field);
  }
  for (const field of ['incarnation', 'tableRevision', 'modelsPolicyId', 'sendPolicyId']) {
    assert.equal(verify(target, { ...route, [field]: 'other' }), 'source_proof', field);
  }
  assert.equal(verify(target, { ...route, connection: { ...route.connection!, endpointPolicyId: 'other' } }), 'source_proof');
});

test('a scheduled run never enables a follow-up, even if a companion offers it', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START + 2 });
  const { stores, env, plan, subject } = await fixture(t, true, 'claude-code', 'scope_a');
  const { target } = runningEngine(stores.routines, subject.occurrenceId)!;
  const { startCommand } = await import('./fixtures/engine-container.ts');
  const engineLink = t.mock.fn(async (call: import('../src/sandbox/native/engine-contract.ts').EngineLinkCall) => {
    assert.ok('source' in call && call.source);
    return { ok: true, installationId: 'scope_a', spent: 1, occurrenceReport: 1, followUp: true,
      sourceVersion: 1, bindingDigest: call.source.bindingDigest } as const;
  });
  const host = occurrenceHost(env, target, { route: plan.modelRoute, sandbox: { engineLink } });
  const session = host.open();
  const check = (_: boolean, nonce: string) => withCloudflareUserAgent(() =>
    authorizeEngineSource(stores, env, { ...subject, nonce }, true));
  assert.equal(await host.authorizePermit(check), true);
  await session.exchange({ job: session.job, command: startCommand });
  assert.equal(session.followUp, false);
  assert.equal(await host.authorizePermit(check), true);
  await assert.rejects(session.exchange({ job: session.job, command: { kind: 'permit', seq: 2, followUp: 'Other task' } }));
  assert.equal(engineLink.mock.callCount(), 1);
});
