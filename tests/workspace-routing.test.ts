import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEngineRoutes, companionRoutes } from '../src/sandbox/native/engine-spec.ts';
import { routeFor, validateFrozenRoute } from '../src/config/model-routing.ts';
import { unusedEngineBinding } from './fixtures/engine-binding.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';

for (const [provider, engine] of [['anthropic', 'claude-code'], ['openai', 'codex']] as const) {
  const env = { ENGINE: unusedEngineBinding, CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine }]) };
  test(provider + ' rejects mixed deployment declarations in both directions', () => {
    const old = [{ agentId: 'agent_one', ownerMembershipId: 'member_one', engine }];
    const legacy = (raw: string) => JSON.parse(raw).every((r: typeof old[number]) =>
      !!r.agentId && !!r.ownerMembershipId && r.engine === engine);
    for (const parse of [parseEngineRoutes, companionRoutes]) {
      assert.deepEqual(parse(JSON.stringify(old)), []);
      assert.deepEqual(parse(JSON.stringify([...old, { engine }])), []);
      assert.deepEqual(parse(env.CHICKPEA_NATIVE_ENGINES), [{ engine }]);
    }
    assert.ok(!legacy(env.CHICKPEA_NATIVE_ENGINES));
  });
  test(provider + ' refuses substitutions and keeps an active route through an overlay edit', () =>
    withCloudflareUserAgent(async () => {
      const payer = 'workspace-subscription';
      const row = { provider, payer, harness: engine };
      const frozen = routeFor(provider, payer, env)!;
      assert.equal(frozen.harness, engine);
      assert.equal(routeFor(provider, payer, {}), undefined);
      for (const raw of ['[', '{}', JSON.stringify([row, row]), JSON.stringify([{ ...row, extra: true }]),
        JSON.stringify([{ ...row, harness: 'standard' }])]) {
        const changed = { ...env, CHICKPEA_MODEL_ROUTES: raw };
        assert.equal(routeFor(provider, payer, changed), undefined);
        assert.equal(validateFrozenRoute(frozen, changed), true);
      }
      for (const funding of ['workspace-key', 'platform-credit'] as const) {
        assert.equal(routeFor(provider, funding, env)?.harness, 'standard');
        assert.equal(routeFor(provider, funding, { ...env, CHICKPEA_MODEL_ROUTES: JSON.stringify([{ ...row, payer: funding }]) }), undefined);
      }
    }));
}

import { closeNodeStateStores, getConfigStore } from '../src/config/state-backend.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';
import { withEnv } from './helpers/env.ts';
import { seedSubscription, workspaceEnv } from './fixtures/workspace-subscription.ts';
import { configureModelAccessResolver, resetModelAccessForTests, sendImageRequest, withModelAccess } from '../src/config/model-access.ts';
import { RuntimeModelReadinessError } from '../src/config/installation-model-access.ts';
import { resolveModelRoute, useOfflineEngineLaneForTests } from '../src/config/model-routing.ts';
import type { ConfigStoreLogic } from '../src/config/store.ts';
import { removePart, setting } from '../src/config/workspace-connection-record.ts';

for (const [vendor, engine, model] of [
  ['anthropic', 'claude-code', 'anthropic/claude-sonnet-4-6'],
  ['openai', 'codex', 'openai/gpt-6.1-terra'],
] as const) {
  test(vendor + ' fences key transports before resolution across connection failures and replacement', async t => {
    closeNodeStateStores();
    t.after((await import('./fixtures/engine-binding.ts')).fixtureKeyring());
    t.after(closeNodeStateStores);
    t.after(resetModelAccessForTests);
    const env = { ...workspaceEnv, ENGINE: unusedEngineBinding,
      CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine }]), [vendor.toUpperCase() + '_API_KEY']: 'environment_decoy' };
    t.after(useOfflineEngineLaneForTests(env));
    await withEnv({ TAG_DB_PATH: ':memory:', SLACK_STATE_DB_PATH: ':memory:',
      [vendor.toUpperCase() + '_API_KEY']: 'environment_decoy' }, async () => {
      const config = getConfigStore();
      const { db } = config as unknown as ConfigStoreLogic;
      const state = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'fixture' });
      await createSlackOwner(localGatewayAppStores(state).identity, { teamId: 'T_FIXTURE', userId: 'U_FIXTURE' });
      state.settings.setSetting('provider.' + vendor + '.apiKey', 'saved_decoy');
      const { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } = await import('../src/slack/gateway/identity.ts');
      state.settings.setSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING, JSON.stringify({
        version: 1, deploymentId: 'deployment_' + 'x'.repeat(32),
      }));
      // A queued start from before the cutover cannot take the newly available key.
      const initial = await resolveModelRoute(model, config, env);
      assert.equal(initial?.harness, 'standard');
      assert.ok(initial.connection);
      const { turnJob } = await import('./fixtures/state-db/maintenance.ts');
      const { freezeRuntimePlanForTurn } = await import('../src/slack/run-turn.ts');
      const job = turnJob('turn_previous');
      job.turn.workspaceId = job.assignment.workspaceId = 'T_FIXTURE';
      job.assignment.model = model;
      assert.ok(state.turnJobs.enqueue(job));
      db.run('UPDATE turn_jobs SET early_engine_json = ? WHERE id = ?', JSON.stringify({ version: 1, engine }), job.id);
      const view = state.turnJobs.runnerView(job.id);
      assert.equal(view.status, 'pending');
      assert.ok(view.job);
      await assert.rejects(freezeRuntimePlanForTurn({
        ...view.job, configStore: config, platformEnv: env, memoryEpoch: Promise.resolve(1),
      }), RuntimeModelReadinessError);
      if (vendor === 'openai') {
        // Even an already resolved key must be checked again at the actual fetch.
        let fetched = 0;
        configureModelAccessResolver({ resolve: async () => ({ apiKey: 'unused' }) });
        await assert.rejects(sendImageRequest({
          grant: { credentialRefId: initial.connection.ref, providerId: vendor, fundingSource: 'customer',
            installationId: 'installation_oss', credentialVersion: 1, runId: 'fixture' },
          env, model: 'gpt-image-2.5-flare', defaultBaseUrl: 'https://example.invalid',
          fetchImpl: async () => { fetched++; throw new Error('unexpected fetch'); },
        }, async send => {
          await seedSubscription(db, vendor);
          await send('/images/edits', { headers: {}, body: '{}', signal: new AbortController().signal });
          throw new Error('unexpected send');
        }), RuntimeModelReadinessError);
        assert.equal(fetched, 0);
        resetModelAccessForTests();
      } else {
        await seedSubscription(db, vendor);
      }
      assert.equal(await resolveModelRoute(model, config, env, initial), undefined);
      const selected = JSON.parse(state.settings.getSetting(setting(vendor))!);
      const current = await config.getModelConnection(vendor, env);
      assert.equal(current.method, 'subscription');
      assert.equal('envelope' in current, false);
      const frozen = await resolveModelRoute(model, config, env);
      assert.equal(frozen?.harness, engine);
      assert.equal(frozen?.connection?.selectionRevision, selected.revision);
      const { freezeCodingModelForTurn } = await import('../src/agents/run-plan-resolution.ts');
      let bindings = 0;
      const coding = await freezeCodingModelForTurn({
        workspaceId: 'T_FIXTURE', agent: job.assignment.agent,
        agentRoute: { model: 'local-stub/other', runtimeModel: 'local-stub/other' },
        settings: localGatewayAppStores(state).settings, env,
        reader: {
          async getAgentModelRole() { return undefined; },
          async getWorkspaceModelRole(workspaceId, role) {
            return { workspaceId, role, modelId: model, revision: 1, createdAt: 1, updatedAt: 1 };
          },
        },
        async resolveModel() { bindings++; throw new Error('subscription must not bind a Worker model'); },
      });
      assert.equal(bindings, 0);
      assert.equal(coding.model, model);
      assert.equal(coding.modelUnavailable, true);
      const disabled = { ...env, CHICKPEA_MODEL_ROUTES: '[null]' };
      assert.equal(await resolveModelRoute(model, config, disabled), undefined);
      assert.deepEqual(await resolveModelRoute(model, config, disabled, frozen), frozen);
      const counts = { customer: 0, platform: 0, stream: 0, image: 0 };
      configureModelAccessResolver({ resolve: async grant => {
        counts[grant.fundingSource]++;
        return { apiKey: 'decoy' };
      } });
      const variants = {
        active: selected,
        unreadable: {},
        ...(vendor === 'openai' ? { expired: selected } : {}),
        replaced: { ...selected, revision: crypto.randomUUID() },
        absent: selected,
        disconnected: { ...selected, subscription: undefined, method: null },
        rejected: { ...selected, subscription: undefined, retired: true },
      };
      for (const [name, record] of Object.entries(variants)) {
        const clock = name === 'expired' ? t.mock.method(Date, 'now', () => selected.subscription.expiresAt + 1) : undefined;
        if (name === 'disconnected') db.transaction(() => {
          const store = { db, settings: state.settings, identity: state.identity, env };
          removePart(store, vendor, 'access');
          removePart(store, vendor, 'refresh');
        });
        state.settings.setSetting(setting(vendor), JSON.stringify(record));
        const expected = { disconnected: 'disconnected', rejected: 'retired', expired: 'unavailable',
          unreadable: 'needs_reconnect' }[name] ?? 'active';
        assert.equal((await config.getModelConnection(vendor, env)).state, expected, name);
        const deployment = name === 'absent' ? { ...env, CHICKPEA_NATIVE_ENGINES: '[]' } : env;
        if (['disconnected', 'rejected', 'unreadable', 'replaced', 'absent'].includes(name)) {
          assert.equal(await resolveModelRoute(model, config, deployment, frozen), undefined, name);
        }
        const { prepareCodingModel } = await import('../src/agents/coding-worker.ts');
        await assert.rejects(prepareCodingModel({
          schemaVersion: 1, workspaceId: 'T_FIXTURE', agentId: job.assignment.agentId,
          codingModel: { model, runtimeModel: model }, repositories: [],
        }, deployment, { envelope: async () => ({ agent: { enabled: true } }) } as never), RuntimeModelReadinessError);
        const { requireStandardRoute } = await import('../src/config/model-routing.ts');
        await assert.rejects(requireStandardRoute(model, deployment), RuntimeModelReadinessError, name);
        const { installationModelAccessGrant, withStatelessModelAccess } = await import('../src/config/installation-model-access.ts');
        assert.equal(await installationModelAccessGrant(vendor, deployment, 'practice'), undefined);
        for (const purpose of ['intent', 'attachment', 'compaction', 'vision'] as const) {
          await assert.rejects(withStatelessModelAccess(model, { env: deployment, runId: 'side', purpose },
            async () => { counts.stream++; }), RuntimeModelReadinessError, name);
        }
        if (vendor === 'openai') {
          const { resolveImageProvider } = await import('../src/images/provider.ts');
          assert.deepEqual(await resolveImageProvider('openai/gpt-image-2.5-flare', deployment, localGatewayAppStores(state).settings),
            { ok: false, reason: 'misconfigured', detail: 'missing_api_key' });
        }
        for (const fundingSource of ['customer', 'platform'] as const) {
          const grant = { credentialRefId: fundingSource === 'platform' ? 'platform:' + vendor : 'cred_' + vendor + '_environment',
            providerId: vendor, fundingSource, installationId: 'installation_oss', credentialVersion: 1, runId: 'fixture' };
          for (const purpose of ['reply', 'intent', 'attachment', 'compaction', 'vision'] as const) {
            await assert.rejects(withModelAccess(grant, deployment, purpose, async () => { counts.stream++; }),
              RuntimeModelReadinessError, name + '/' + purpose);
          }
          if (vendor === 'openai' && fundingSource === 'customer') {
            await assert.rejects(sendImageRequest({ grant, env: deployment, model: 'gpt-image-2.5-flare',
              defaultBaseUrl: 'https://example.invalid' }, async () => {
              counts.image++;
              throw new Error('unexpected image request');
            }), RuntimeModelReadinessError);
          }
        }
        clock?.mock.restore();
        assert.deepEqual(counts, { customer: 0, platform: 0, stream: 0, image: 0 }, name);
      }

      assert.deepEqual(counts, { customer: 0, platform: 0, stream: 0, image: 0 });
    });
  });
}
