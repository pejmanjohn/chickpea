// Shared by the archived compiler and the candidate. Use only APIs present on
// both builds here. The archived owner has no configModelConnection method.
import assert from 'node:assert/strict';
import { deriveRuntimePlanInstanceId, type RuntimePlanV2 } from '../../../src/agents/runtime-plan.ts';
import { CfConfigStore, CfSettingsStore } from '../../../src/config/cf-state-proxies.ts';
import { configureHostedGithub } from '../../../src/config/hosted-github.ts';
import { configureHostedSandboxPolicy } from '../../../src/config/hosted-sandbox-policy.ts';
import { configureInstallationAdmission } from '../../../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../../../src/config/installation-scope.ts';
import { resolveModelCredentialAttribution } from '../../../src/config/model-credential-refs.ts';
import { configurePlatformFunding } from '../../../src/config/platform-funding.ts';
import type { PlatformEnv } from '../../../src/config/state-backend.ts';
import type { TagStateRpc } from '../../../src/config/state-rpc.ts';
import { answerStateReads } from '../../../src/config/turn-read-batch.ts';
import { withTurnReads, type StateRead } from '../../../src/config/turn-reads.ts';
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
  surface: 'channel' | 'dm' | 'web' | 'schedule';
}

export async function withCompiler<T>(run: () => Promise<T>) {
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
      CLOUDFLARE_API_TOKEN: undefined, CHICKPEA_MODEL_ROUTES: undefined, CHICKPEA_TENANCY: undefined,
      TAG_DB_PATH: ':memory:', SLACK_STATE_DB_PATH: ':memory:', CHICKPEA_AUTH_DB_PATH: ':memory:' }, run);
  } finally {
    configurePlatformFunding(undefined);
    configureInstallationAdmission(undefined);
    configureHostedGithub(undefined);
    configureHostedSandboxPolicy(undefined);
  }
}

export async function installation(input: Scenario) {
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
  const has = (vendor: string) => keys === 'both' || vendor === keys || vendor === 'openrouter' || vendor === 'google';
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
    settingGet: (name: string) => ok(settings.getSetting(name)),
    settingGetMany: (names: string[]) => ok(settings.getSettings(names).map(value => value ?? null)),
    modelCredentialRead: (id: string) => ok(settings.readModelCredential(id)),
    async configModelConnection(vendor: 'anthropic' | 'openai') {
      const view = await config.getModelConnection(vendor, env);
      return ok(simulateUnavailable && !has(vendor) ? { ...view, usable: false } : view);
    },
    configGetAgentModelRole: () => ok(null),
    configGetWorkspaceModelRole(workspaceId: string, role: string) {
      const modelId = role === 'coding' ? models.openai : input.image ? 'openai/gpt-image-2.5-flare' : undefined;
      return ok(modelId && { workspaceId, role, modelId, revision: 1, createdAt: 1, updatedAt: 1 });
    },
  };
  let simulateUnavailable = false;
  let batches = 0;
  const rpc = { ...owner, stateReadBatch(reads: StateRead[]) {
    batches++;
    return answerStateReads(reads, owner);
  } } as unknown as TagStateRpc;
  const settingsStore = new CfSettingsStore(rpc);
  const configStore = new CfConfigStore(rpc);
  async function compile(scenario: Scenario, unavailable = false): Promise<RuntimePlanV2> {
    const { surface, coding } = scenario;
    input = scenario;
    simulateUnavailable = unavailable;
    const model = models[reply];
    const modelCredential = await withCloudflareUserAgent(() =>
      resolveModelCredentialAttribution(model, env, settingsStore, undefined, { registerUsage: false }));
    const turn: NormalizedSlackTurn = {
      workspaceId: 'workspace', channelId: surface === 'web' ? 'Dweb_abcdefghijklmnop' : surface === 'dm' ? 'Ddirect' : 'Cchannel',
      eventId: 'event', text: 'Summarize.', userId: 'requester', messageTs: '1793440000.000200', threadTs: '1793440000.000100',
      contextMode: 'thread', source: surface === 'channel' ? 'app_mention' : 'dm_message',
    };
    const agent = { id: 'agent_example', kind: 'user' as const, revision: 1, name: 'Example', instructions: 'Answer.',
      enabled: true, skills: [], mcpServers: [], apiConnections: [],
      repositories: coding ? [{ id: 'grant', installationId: 1, accountLogin: 'sample', fullName: 'sample/app', enabled: true }] : [] };
    const assignment = { workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: agent.id, agent, model,
      ...(modelCredential ? { modelCredential } : {}) };
    const job = { turn, assignment } as PendingTurnJob;
    const before = batches;
    const { decision } = await withCloudflareUserAgent(() => withTurnReads(prefetchTurnReads(env, job),
      () => freezeRuntimePlanForTurn({
        turn, assignment, platformEnv: env, settingsStore, configStore, memoryEpoch: Promise.resolve(1),
        persist: runtimePlan => ({ runtimePlan, instanceId: deriveRuntimePlanInstanceId(runtimePlan) }),
      })));
    assert.equal(batches, before + 1);
    assert.equal(!!decision.runtimePlan.codingWorkspace, coding);
    return decision.runtimePlan;
  }
  return { db, env, configStore, settingsStore, compile };
}
