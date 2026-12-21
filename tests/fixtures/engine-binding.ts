import { useOfflineEngineLaneForTests as setEngineLane } from '../../src/agents/engine-route.ts';
import { bindTurnPayerEnv, deploymentRoute } from '../../src/slack/turn-payer.ts';

import { seedSubscription, workspaceEnv } from './workspace-subscription.ts';
export { workspaceEnv };

export function useOfflineEngineLaneForTests(env: Parameters<typeof setEngineLane>[0]) {
  setEngineLane(env);
  bindTurnPayerEnv(() => env);
}

export const unusedEngineBinding = {
  idFromName() { throw new Error('Unexpected engine lookup.'); },
  get() { throw new Error('Unexpected engine RPC.'); },
};

export function routeForEnrollment(agentId: string, ownerMembershipId: string, engine = 'claude-code') {
  const env = { ...workspaceEnv, ENGINE: unusedEngineBinding,
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId, ownerMembershipId, engine }]) };
  return bindTurnPayerEnv(() => env);
}

export async function enroll(config: import('../../src/config/store.ts').ConfigStore, agentId: string,
  modelPin = 'anthropic/claude-sonnet-4-6', engine: 'claude-code' | 'codex' = 'claude-code') {
  const { db } = config as unknown as import('../../src/config/store.ts').ConfigStoreLogic;
  if (db) await seedSubscription(db, engine === 'codex' ? 'openai' : 'anthropic');
  const { revision, creatorMembershipId } = await config.getAgent(agentId);
  const previous = await config.getAgentFunding(agentId, creatorMembershipId!);
  // Some tests seed a funded row before removing the route. Keep a configured lane intact.
  const restore = deploymentRoute(undefined, agentId) ? undefined : routeForEnrollment(agentId, creatorMembershipId!, engine);
  const saved = await config.changeAgentFunding({
    agentId, actorMembershipId: creatorMembershipId!, expectedRevision: revision, expectedComparison: previous.comparison,
    choice: { kind: 'engine', engine, modelPin },
  }).finally(restore);
  if (saved.outcome !== 'written') throw new Error(saved.reason);
}

export const hostedPin = 'anthropic/claude-zeta-9';

export async function installHostedPin(settings: import('../../src/config/settings-store.ts').SettingsStore) {
  const { acceptModelCatalogCandidate } = await import('../../src/model-catalog/store.ts');
  const at = Date.now();
  await acceptModelCatalogCandidate(settings, {
    bytes: new TextEncoder().encode(JSON.stringify({
      schemaVersion: 1, revision: 30, generatedAt: '2026-11-06T00:00:00Z',
      entries: [{ canonical: hostedPin, lanes: { apiKey: 'anthropic-messages-sonnet-tier@1' } }],
    })), checkedAt: at, nextRefreshAt: at + 60_000,
  });
}
