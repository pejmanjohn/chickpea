import type { FlueSettlementCheckpointV1 } from '../../src/slack/turn-job-types.ts';

// 803d7fb1 src/slack/turn-jobs.ts:3827 and :4081. The current parser still checks the values.
export function releasedSettlement(value: FlueSettlementCheckpointV1) {
  const allowed = ['outcome', 'settledAt', 'result', 'failureKind', 'dailyLimit', 'toolCallCount', 'debugDiagnostic'];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`Flue settlement has unknown field ${key}.`);
  }
  return value;
}
