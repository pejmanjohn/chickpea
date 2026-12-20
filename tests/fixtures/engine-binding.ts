import { useOfflineEngineLaneForTests as setEngineLane } from '../../src/agents/engine-route.ts';
import { bindTurnPayerEnv, deploymentRoute } from '../../src/slack/turn-payer.ts';

import { boundPayerEnv } from '../../src/config/agent-funding-read.ts';
import { parseEngineRoutes } from '../../src/sandbox/native/engine-routes.ts';
import { QA_TARGETS } from '../../src/config/qa-targets.ts';

const claim = { CHICKPEA_ENV_TARGET: QA_TARGETS[0], CHICKPEA_ENV_CLAIM_NONCE: 'fixture' };
export const operatorMode = { ...claim, CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED: 'on' };
export const codexOperatorMode = { ...claim, CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED: 'on' };

export function useOfflineEngineLaneForTests(env: Parameters<typeof setEngineLane>[0]) {
  setEngineLane(env);
  const routes = parseEngineRoutes(env?.CHICKPEA_NATIVE_ENGINES);
  const mode = routes.some(route => route.engine === 'codex') ? codexOperatorMode : operatorMode;
  bindTurnPayerEnv(() => {
    if (!env || env.CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED || env.CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED) return env;
    return { ...mode, ...env };
  });
}

export const unusedEngineBinding = {
  idFromName() { throw new Error('Unexpected engine lookup.'); },
  get() { throw new Error('Unexpected engine RPC.'); },
};

export function routeForEnrollment(agentId: string, ownerMembershipId: string, engine = 'claude-code') {
  // Existing operator-funded fixtures keep their payer even while the route is unbound.
  const mode = engine === 'codex' ? codexOperatorMode : operatorMode;
  if (!boundPayerEnv()) bindTurnPayerEnv(() => mode);
  const env = { ...mode, ENGINE: unusedEngineBinding,
    CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId, ownerMembershipId, engine }]) };
  return bindTurnPayerEnv(() => env);
}

export async function enroll(config: import('../../src/config/store.ts').ConfigStore, agentId: string,
  modelPin = 'anthropic/claude-sonnet-4-6', engine: 'claude-code' | 'codex' = 'claude-code') {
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
