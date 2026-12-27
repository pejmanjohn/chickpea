import assert from 'node:assert/strict';
import { test } from 'node:test';
import bundled from '../catalog/engines.json' with { type: 'json' };
import { engineRoom } from '../src/agents/engine-history.ts';
import { engineAccess, EngineReplyRefused, engineRouteFor, engineRuntimeModel, liveEngineModel } from '../src/agents/engine-route.ts';
import { engineSettings } from '../src/agents/engine-settings.ts';
import { registerNativeEngineModel } from '../src/agents/native-engine-provider.ts';
import { compileRuntimePlanV2, parseRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { ModelResolutionError } from '../src/config/errors.ts';
import { chatModelPickerProviders, workspaceModelChoiceRefusal } from '../src/config/model-choices.ts';
import { MODEL_EFFORTS } from '../src/config/model-effort.ts';
import { resolveModelEfforts } from '../src/config/model-effort-capability.ts';
import { resolveModelPolicyForAssignment } from '../src/config/model-policy.ts';
import { resolveModelReadiness } from '../src/config/model-readiness.ts';
import { resolveModelRoute, routeAssignment, type ModelConnection } from '../src/config/model-routing.ts';
import { registeredPiProvider } from '../src/config/pi-provider-registry.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import type { ResolvedAssignment, WorkspaceInstallation } from '../src/config/types.ts';
import { resetEngineModelsForTests, engineModel } from '../src/model-catalog/engines.ts';
import { refreshEngineModels } from '../src/model-catalog/refresh.ts';
import { unusedEngineBinding } from './fixtures/engine-binding.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';

const limits = { name: 'Synthetic model', contextWindow: 444000, maxTokens: 42000, efforts: ['low', 'high'] };
const engines = {
  'claude-code': [{ ...limits, id: 'claude-test-900' }, { ...limits, id: 'claude-old-test-900', legacy: true }],
  codex: [{ ...limits, id: 'gpt-900.1-later-test', clientWindow: 600000 }, { ...limits, id: 'gpt-900-old', legacy: true }],
};
const revision = bundled.revision + 1;
const workspaceId = 'T_TEST';
for (const [engine, vendor, label] of [['claude-code', 'anthropic', 'Anthropic'], ['codex', 'openai', 'OpenAI']] as const) {
  test(engine + ' admits an unpublished-to-Pi id from the picker through the frozen launch, only on subscription', async t => {
    const settings = new SqliteSettingsStore(':memory:');
    t.after(() => { settings.close(); resetEngineModelsForTests(); });
    const id = engines[engine][0]!.id;
    const model = vendor + '/' + id;
    const legacy = vendor + '/' + engines[engine][1]!.id;
    const selection: ModelConnection = { vendor, installationId: 'installation', workspaceId, method: 'subscription',
      revision: 'choice', generation: 'generation', accessRevision: 'access', ref: 'ref', endpointPolicyId: 'policy',
      state: 'active', usable: true };
    const env = {
      ENGINE: unusedEngineBinding, CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine }]),
      TAG_STATE: { getByName: () => ({ configModelConnection: async () => ({ ok: true, value: selection }) }) },
    };
    const reader = {
      getModelConnection: async () => selection,
      getWorkspaceInstallation: async () => ({ runtimeContract: 'chickpea-v1' } as WorkspaceInstallation),
      getWorkspaceModelDefault: async () => ({ workspaceId, revision: 1, modelId: model, effort: 'high' as const,
        provenance: 'admin_selected' as const, createdAt: 1, updatedAt: 1 }),
    };
    const base: ResolvedAssignment = {
      workspaceId, channelId: 'D_TEST', agentId: 'agent_test',
      agent: { kind: 'user', id: 'agent_test', name: 'Test', revision: 1, instructions: 'Help.', enabled: true,
        skills: [], mcpServers: [], apiConnections: [], repositories: [] },
    };
    const policy = (pin?: string) => resolveModelPolicyForAssignment(pin ? { ...base, agent: { ...base.agent, model: pin } } : base,
      reader, settings, process.env, undefined, env);
    const options = { settings, env, runtimeProviders: [{ id: vendor, configured: true, source: 'key', suggestions: [] }] };
    const choose = (modelId: string) => workspaceModelChoiceRefusal({ ...options, modelId, role: 'chat', effort: 'high' });
    await withCloudflareUserAgent(async () => {
      await settings.setSetting('provider.' + vendor + '.authMethod', 'subscription');
      await refreshEngineModels({ settings, env, fetch: async () => Response.json({ ...bundled, revision, engines }) });
      const [picker] = await chatModelPickerProviders(options);
      assert.deepEqual(picker?.suggestions, [model]);
      assert.equal(picker?.modelNames[model], limits.name);
      assert.equal(await choose(model), undefined);
      assert.equal((await choose(legacy))?.code, 'invalid_request');
      assert.deepEqual(await resolveModelEfforts(model, options), limits.efforts);
      assert.equal(await (await resolveModelReadiness(options))(model), undefined);
      resetEngineModelsForTests();
      const assignment = await routeAssignment(await policy(), reader, env);
      assert.equal(assignment.modelAttribution.catalogRevision, String(revision));
      assert.equal(assignment.modelRoute?.harness, engine);
      assert.equal((await routeAssignment(await policy(legacy), reader, env)).modelRoute?.harness, engine);
      const route = engineRouteFor(env, base.agentId, model);
      assert.ok(route);
      const plan = compileRuntimePlanV2({
        assignment, instructions: 'Help.', memoryEpoch: 1, ...engineRuntimeModel(route, model),
        turn: { workspaceId, channelId: base.channelId, channelType: 'im', eventId: 'Ev_TEST', text: 'Hi',
          userId: 'U_TEST', actorMembershipId: 'member_test', messageTs: '1790300000.000100', threadTs: '1790300000.000100',
          source: 'dm_message', contextMode: 'thread' },
      });
      const frozen = parseRuntimePlanV2(JSON.parse(JSON.stringify(plan)));
      assert.equal(frozen.runtimeModel, engine + '/' + id);
      assert.ok(engineAccess(env, frozen, 'run'));
      const absent = model + '-missing';
      const unlisted = { ...frozen, model: absent, ...engineRuntimeModel(route, absent) };
      assert.equal(await resolveModelRoute(absent, reader, env, frozen.modelRoute), undefined);
      assert.deepEqual(liveEngineModel(env, unlisted), { model: absent });
      assert.throws(() => engineAccess(env, unlisted, 'run'), EngineReplyRefused);
      const launch = engineSettings(frozen, engine, env);
      assert.deepEqual(launch, engine === 'codex' ? { effort: 'high', clientWindow: 600000 } : { effort: 'high', maxOutputTokens: 42000 });
      assert.equal(engineSettings({ model, effort: 'medium' }, engine, env).effort, 'high');
      const turn = { ...launch, instructions: 'Help.', message: 'Hi', reads: [] };
      const fixed = Math.ceil((Buffer.byteLength(JSON.stringify(turn)) + 16384) / 3);
      const room = engineRoom({ model, harness: engine, env }, turn);
      assert.equal(room.tokens, Math.floor(limits.contextWindow * (engine === 'codex' ? 0.9 : 1)) - limits.maxTokens - fixed);
      if (engine === 'codex') assert.equal(room.denseTokens, 600000 * 0.9 - fixed - 12288);
      registerNativeEngineModel(engine, id);
      const registered = registeredPiProvider(engine)?.getModels().find(m => m.id === id);
      assert.equal(registered?.contextWindow, limits.contextWindow);
      assert.equal(registered?.maxTokens, limits.maxTokens);

      selection.method = 'api_key';
      selection.revision = null;
      await settings.setSetting('provider.' + vendor + '.authMethod', 'api_key');
      assert.deepEqual((await chatModelPickerProviders(options))[0]?.suggestions.includes(model), false);
      assert.deepEqual(await choose(model), { code: 'invalid_request', message: 'The active ' + label + ' API-key catalog does not support this model.' });
      assert.deepEqual(await resolveModelEfforts(model, options), []);
      await assert.rejects(policy(), ModelResolutionError);
      await assert.rejects(policy(model), /not supported by the active catalog/);
    });
  });
}

test('the default Codex start still fits a released companion projection', () => {
  const settings = engineSettings({ model: 'openai/gpt-6-astra', effort: 'high' }, 'codex');
  assert.deepEqual(settings, { effort: 'high' });
});

test('pre-list engines keep every routed effort, thinking budget and output limit', () => {
  const groups = [
    ['adaptive', 'fable-5 fable-5-1 fable-5-2 haiku-5-5 opus-4-7 opus-4-8 opus-5 opus-5-5 sonnet-5 sonnet-5-5'],
    ['no-xhigh', 'opus-4-6 sonnet-4-6'],
    ['budget', 'haiku-4-5 haiku-4-5-20251001 opus-4-5 opus-4-5-20251101 sonnet-4-5 sonnet-4-5-20250929'],
    ['codex', '6.3-astra 6.2-sol 6.2-astra 6.1-sol 6.1-terra 6-astra 6-sol 6-luna 5.6-sol 5.6-terra 5.6-luna'],
  ] as const;
  for (const [mode, slugs] of groups) for (const slug of slugs.split(' ')) {
    const codex = mode === 'codex';
    const engine = codex ? 'codex' : 'claude-code';
    const model = (codex ? 'openai/gpt-' : 'anthropic/claude-') + slug;
    const levels = codex ? MODEL_EFFORTS.slice(0, 4) : mode === 'budget' ? MODEL_EFFORTS.slice(0, 3)
      : mode === 'no-xhigh' ? MODEL_EFFORTS.filter(e => e !== 'xhigh') : MODEL_EFFORTS;
    assert.deepEqual(engineModel(engine, model)?.efforts, levels, model);
    for (const effort of MODEL_EFFORTS) {
      const expected = codex ? { effort: effort === 'max' ? 'xhigh' : effort,
        ...(['6.1-sol', '6.1-terra', '6.2-sol'].includes(slug) && { clientWindow: 500000 }) } : {
        effort: levels.includes(effort) ? effort : 'high', maxOutputTokens: mode === 'budget' ? 64000 : 128000,
        ...(mode === 'budget' && { maxThinkingTokens: effort === 'low' ? 2048 : effort === 'medium' ? 8192 : 16384 }),
      };
      assert.deepEqual(engineSettings({ model, effort }, engine), expected, model + ' ' + effort);
    }
  }
});
