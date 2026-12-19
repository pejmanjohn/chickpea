import { useOfflineEngineLaneForTests as setEngineLane } from '../../src/agents/engine-route.ts';
import { bindTurnPayerEnv } from '../../src/slack/turn-payer.ts';

export function useOfflineEngineLaneForTests(env: Parameters<typeof setEngineLane>[0]) {
  setEngineLane(env);
  bindTurnPayerEnv(() => env);
}

export const unusedEngineBinding = {
  idFromName() { throw new Error('Unexpected engine lookup.'); },
  get() { throw new Error('Unexpected engine RPC.'); },
};

export async function enroll(config: import('../../src/config/store.ts').ConfigStore, agentId: string,
  modelPin = 'anthropic/claude-sonnet-4-6', engine: 'claude-code' | 'codex' = 'claude-code') {
  const { revision, creatorMembershipId } = await config.getAgent(agentId);
  const previous = await config.getAgentFunding(agentId, creatorMembershipId!);
  const saved = await config.changeAgentFunding({
    agentId, actorMembershipId: creatorMembershipId!, expectedRevision: revision, expectedComparison: previous.comparison,
    choice: { kind: 'engine', engine, modelPin },
  });
  if (saved.outcome !== 'written') throw new Error(saved.reason);
}
