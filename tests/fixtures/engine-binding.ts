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
