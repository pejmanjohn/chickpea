// Shared by the archived compiler and the candidate. Use only APIs present on
// both builds here. The archived owner has no configModelConnection method.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { deriveRuntimePlanInstanceId, type RuntimePlanV2 } from '../../../src/agents/runtime-plan.ts';
import { resolveAgentRunPlan } from '../../../src/agents/run-plan-resolution.ts';
import { compileTestRunPlan } from '../../../src/agents/test-run-plan.ts';
import { missingMethodError } from '../../helpers/mixed-build.ts';
import { CfConfigStore, CfSettingsStore } from '../../../src/config/cf-state-proxies.ts';
import { configureHostedGithub } from '../../../src/config/hosted-github.ts';
import { configureHostedSandboxPolicy } from '../../../src/config/hosted-sandbox-policy.ts';
import { configureInstallationAdmission } from '../../../src/config/installation-admission.ts';
import { installationOwnershipOf, scopeInstallationEnv } from '../../../src/config/installation-scope.ts';
import { resolveModelCredentialAttribution } from '../../../src/config/model-credential-refs.ts';
import { configurePlatformFunding } from '../../../src/config/platform-funding.ts';
import type { PlatformEnv } from '../../../src/config/state-backend.ts';
import type { TagStateRpc } from '../../../src/config/state-rpc.ts';
import { answerStateReads } from '../../../src/config/turn-read-batch.ts';
import { withTurnReads, type StateRead } from '../../../src/config/turn-reads.ts';
import { resolveRuntimeModel } from '../../../src/config/runtime-model.ts';
import { SqliteRoutineStore } from '../../../src/routines/store.ts';
import { runScheduledOccurrence, saveScheduledRoutine, SCHEDULED_DUE_AT } from '../../helpers/scheduled-occurrence.ts';
import { freezeRuntimePlanForTurn } from '../../../src/slack/run-turn.ts';
import { encryptModelProviderKeyEnvelope } from '../../../src/slack/secret-envelope.ts';
import type { PendingTurnJob } from '../../../src/slack/turn-jobs.ts';
import { prefetchTurnReads } from '../../../src/slack/turn-plan-reads.ts';
import type { NormalizedSlackTurn } from '../../../src/slack/types.ts';
import { openStateDb } from '../../../src/state/node-state-db.ts';
import { buildTagStateStores } from '../../../src/state/tag-state-stores.ts';
import { withCloudflareUserAgent } from '../../helpers/cloudflare-target.ts';
import { withEnv } from '../../helpers/env.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from '../../helpers/platform-funding.ts';

export const models = {
  anthropic: 'anthropic/claude-sonnet-5-5', openai: 'openai/gpt-5.6-terra',
  openrouter: 'openrouter/meta/muse-spark-1.1', google: 'google/gemini-4-argon',
  workers: 'cloudflare-workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast',
};
export interface Scenario {
  keys: 'none' | 'anthropic' | 'openai' | 'both';
  funding: 'customer' | 'platform';
  reply: keyof typeof models;
  image: boolean;
  coding: boolean;
  surface: 'channel' | 'dm' | 'web' | 'schedule' | 'practice' | 'preview';
}

export async function withCompiler<T>(run: () => Promise<T>) {
  mock.timers.enable({ apis: ['Date'], now: SCHEDULED_DUE_AT });
  configureInstallationAdmission(async () => 'admitted');
  configureHostedSandboxPolicy(() => ({ enabled: true, allowedHosts: [], monthlySessionCap: 1,
    monthlyContainerHours: 1, maxRunningContainers: 1 }));
  configureHostedGithub({
    app: () => ({ appId: '1', appSlug: 'sample', privateKeyPem: 'fixture PRIVATE KEY-----', botUserId: 1 }),
    bindings: {
      list: async () => [{ githubInstallationId: 1, accountLogin: 'sample', accountType: 'Organization',
        repositorySelection: 'all', status: 'active' }],
      disconnect: async () => false, reportGone() {},
    },
  });
  try {
    return await withEnv({ ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined, EXA_API_KEY: undefined,
      GEMINI_API_KEY: undefined, OPENROUTER_API_KEY: undefined, CLOUDFLARE_API_TOKEN: undefined,
      CHICKPEA_MODEL_ROUTES: undefined, CHICKPEA_TENANCY: undefined,
      TAG_DB_PATH: ':memory:', SLACK_STATE_DB_PATH: ':memory:', CHICKPEA_AUTH_DB_PATH: ':memory:' }, run);
  } finally {
    mock.timers.reset();
    configurePlatformFunding(undefined);
    configureInstallationAdmission(undefined);
    configureHostedGithub(undefined);
    configureHostedSandboxPolicy(undefined);
  }
}

export async function installation(input: Scenario, workspaceId = 'workspace') {
  const { keys, reply, funding } = input;
  const standalone = reply === 'workers' && funding === 'customer';
  const installationId = 'inst_' + '1'.repeat(32);
  const key = Buffer.alloc(32, 1).toString('base64url');
  const db = openStateDb(':memory:');
  const bindings = { SANDBOX: {}, AI: {}, TAG_STATE: { getByName: (): TagStateRpc => rpc },
    CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: 'fixture', CHICKPEA_CREDENTIAL_KEY_FIXTURE: key };
  const env: PlatformEnv = standalone ? bindings :
    scopeInstallationEnv({ ...bindings, CHICKPEA_TENANCY: 'installation' }, { installationId });
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES,
    funding: async () => funding, admit: async () => 'admitted', charge: async () => {} });
  const { config, settings } = buildTagStateStores(db, env, { gatewayLeaseOwner: 'fixture' });
  // Only the two selectable vendors vary. Supply another provider's key
  // solely for its own reply, so single-key examples have exactly one key.
  const has = (vendor: string) => vendor === 'openrouter' || vendor === 'google'
    ? vendor === reply : keys === 'both' || vendor === keys;
  for (const providerId of ['anthropic', 'openai', 'openrouter', 'google'] as const) {
    if (!has(providerId)) continue;
    if (standalone) {
      settings.setSetting('provider.' + providerId + '.apiKey', 'fixture');
      continue;
    }
    const credentialRefId = 'cred_' + providerId + '_fixture';
    const envelope = await encryptModelProviderKeyEnvelope({ currentKeyId: 'fixture', keys: { fixture: key } },
      { purpose: 'model_provider_key', installationId, providerId, credentialRefId, credentialVersion: 1 }, 'fixture');
    assert.ok(settings.publishModelCredential({ providerId, credentialRefId, envelope, expectedVersion: 0, version: 1, activeFrom: 1 }));
  }
  settings.setSetting('sandbox.enabled', 'true');
  settings.setSetting('github.app.id', '1');
  settings.setSetting('github.app.private_key', 'fixture');
  const ok = (value: unknown) => ({ ok: true, value: value ?? null });
  const owner = {
    slackReserveRead: async () => ok({ outcome: 'reserved' }),
    settingGet: (name: string) => ok(settings.getSetting(name)),
    settingGetMany: (names: string[]) => ok(settings.getSettings(names).map(value => value ?? null)),
    modelCredentialRead: (id: string) => ok(settings.readModelCredential(id)),
    async configModelConnection(vendor: 'anthropic' | 'openai') {
      if (released) throw missingMethodError('configModelConnection');
      return ok(await config.getModelConnection(vendor, env));
    },
    configListAgentConnectionBindings: () => ok([]),
    configListConnectionAccounts: () => ok([]),
    configGetAgentModelRole: () => ok(null),
    configGetWorkspaceModelRole(workspaceId: string, role: string) {
      const modelId = role === 'coding' ? models.openai : input.image ? 'openai/gpt-image-2.5-flare' : undefined;
      return ok(modelId && { workspaceId, role, modelId, revision: 1, createdAt: 1, updatedAt: 1 });
    },
  };
  let batches = 0;
  let released = false;
  let answer = answerStateReads;
  const rpc = { ...owner, stateReadBatch(reads: StateRead[]) {
    batches++;
    return answer(reads, released ? { ...owner, configModelConnection: undefined } : owner);
  } } as unknown as TagStateRpc;
  const settingsStore = new CfSettingsStore(rpc);
  const configStore = new CfConfigStore(rpc);
  async function compile(scenario: Scenario, modelRoute?: RuntimePlanV2['modelRoute'], actorMembershipId?: string,
    held?: RuntimePlanV2): Promise<RuntimePlanV2> {
    const { surface, coding } = scenario;
    input = scenario;
    const model = models[reply];
    const modelCredential = await withCloudflareUserAgent(() =>
      resolveModelCredentialAttribution(model, env, settingsStore, undefined, { registerUsage: false }));
    const turn: NormalizedSlackTurn = {
      workspaceId, channelId: surface === 'web' ? 'Dweb_abcdefghijklmnop' : surface === 'dm' ? 'Ddirect' : 'Cchannel',
      eventId: 'event', text: 'Summarize.', userId: 'requester', messageTs: '1793440000.000200', threadTs: '1793440000.000100',
      ...(actorMembershipId ? { actorMembershipId } : {}),
      contextMode: 'thread', source: surface === 'channel' ? 'app_mention' : 'dm_message',
    };
    const agent = { id: 'agent_example', kind: 'user' as const, revision: 1, name: 'Example', instructions: 'Answer.',
      enabled: true, skills: [], mcpServers: [], apiConnections: [],
      repositories: coding ? [{ id: 'grant', installationId: 1, accountLogin: 'sample', fullName: 'sample/app', enabled: true }] : [] };
    const assignment = { workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: agent.id, agent, model,
      ...(modelCredential ? { modelCredential } : {}) };
    if (surface === 'practice' || surface === 'preview') {
      return withCloudflareUserAgent(async () => {
        const parts = await resolveAgentRunPlan({
          assignment: { ...assignment, ...(modelRoute ? { modelRoute } : {}) }, model, workspaceId: turn.workspaceId,
          connections: surface === 'preview' ? { admitted: [] } : { actorMembershipId: 'membership',
            config: { listConnectionAccounts: async () => [], listAgentConnectionBindings: async () => [] } },
          env, settings: settingsStore, roles: configStore,
        });
        const installation = installationOwnershipOf(env);
        return compileTestRunPlan(parts, {
          workspaceId: turn.workspaceId, actorMembershipId: 'membership', testRunId: 'testrun_' + surface,
          coordinateToken: 'abcdefghijklmnopqrstuvwxyz', ...(installation ? { installation } : {}),
          instructions: surface === 'preview' ? 'Report scheduled results.' : agent.instructions, memoryEpoch: 1,
        });
      });
    }
    if (surface === 'schedule') {
      const store = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
      try {
        await saveScheduledRoutine(store, { taskText: 'Summarize.', workspaceId: turn.workspaceId, provenance: null });
        const provider = model.split('/')[0]!;
        return await withCloudflareUserAgent(async () => {
          // Let a refused model surface its exact readiness error before the
          // executor converts it into a terminal routine outcome.
          await resolveRuntimeModel(agent.id, model, { env, settings: settingsStore });
          const result = await runScheduledOccurrence(store, {
            env, config: { ...assignment, provider, instructions: agent.instructions,
              modelAttribution: { source: 'pinned', providerId: provider }, ...(modelRoute ? { modelRoute } : {}) },
            dependencies: { resolveModel: resolveRuntimeModel, settingsStore, modelRoleReader: configStore,
              codingWorkspaceConfigured: async () => coding },
          });
          return result.runtimePlan;
        });
      } finally { store.close(); }
    }
    const job: PendingTurnJob = { id: 'job', evtKey: 'event', msgKey: 'message', turn, assignment,
      executionAuthority: 'legacy', attempts: 0, progress: {} };
    const before = batches;
    const { decision } = await withCloudflareUserAgent(() => withTurnReads(prefetchTurnReads(env, job),
      () => freezeRuntimePlanForTurn({
        turn, assignment, platformEnv: env, settingsStore, configStore, memoryEpoch: Promise.resolve(1),
        persist: candidate => {
          const runtimePlan = held ?? candidate;
          return { runtimePlan, instanceId: deriveRuntimePlanInstanceId(runtimePlan) };
        },
      })));
    assert.equal(batches, before + 1);
    assert.equal(!!decision.runtimePlan.codingWorkspace, coding);
    return decision.runtimePlan;
  }
  return { db, env, configStore, compile, useReleasedOwner(reader = answerStateReads) { released = true; answer = reader; } };
}

export function scenarioName(s: Scenario) {
  return [s.keys, s.funding, s.reply, s.image ? 'image' : '-', s.coding ? 'coding' : '-', s.surface].join('/');
}

export async function matrix(visit: (s: Scenario, owner: Awaited<ReturnType<typeof installation>>) => Promise<void>) {
  for (const keys of ['none', 'anthropic', 'openai', 'both'] as const)
    for (const funding of ['customer', 'platform'] as const)
      for (const reply of Object.keys(models) as Scenario['reply'][]) {
        const group = { keys, funding, reply };
        const owner = await installation({ ...group, image: false, coding: false, surface: 'channel' });
        try {
          for (const image of [false, true]) for (const coding of [false, true])
            for (const surface of ['channel', 'dm', 'web', 'schedule', 'practice', 'preview'] as const) {
              const scenario = { ...group, image, coding, surface };
              try { await visit(scenario, owner); }
              catch (error) { throw new Error(scenarioName(scenario), { cause: error }); }
            }
        } finally { owner.db.close(); }
      }
}
