import type { FlueSettlementCheckpointV1 } from '../../src/slack/turn-job-types.ts';

/** workerd quotes the method name and ends with a period. */
export function missingMethodError(name: string) {
  return new TypeError(`The RPC receiver does not implement the method "${name}".`);
}

// 803d7fb1 src/slack/turn-jobs.ts:3827 and :4081. The current parser still checks the values.
export function releasedSettlement(value: FlueSettlementCheckpointV1) {
  const allowed = ['outcome', 'settledAt', 'result', 'failureKind', 'dailyLimit', 'toolCallCount', 'debugDiagnostic'];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`Flue settlement has unknown field ${key}.`);
  }
  return value;
}

// 803d7fb1 agents/runtime-plan.ts:1017,2450. Keep the released field gate
// in front of the real validators (including the revision check).
export function releasedPlan(value: unknown) {
  for (const key of Object.keys(value as object)) {
    if (key === 'modelRoute' || key === 'toolSelections') {
      throw new Error(`Runtime plan runtime plan has unknown field ${key}.`);
    }
  }
}

/** A remote store that answers settings pairs but has no model selection method. */
export async function releasedSelectionReader(
  settings?: Pick<import('../../src/config/settings-store.ts').SettingsStore, 'getSettings'>,
) {
  const { CfConfigStore } = await import('../../src/config/cf-state-proxies.ts');
  const { answerStateReads } = await import('../../src/config/turn-read-batch.ts');
  const owner = new CfConfigStore({
    stateReadBatch: reads => answerStateReads(reads, {
      async settingGetMany(keys: string[]) {
        return { ok: true, value: settings
          ? (await settings.getSettings(keys)).map(value => value ?? null) : keys.map(() => null) };
      },
    }),
  } as import('../../src/config/state-rpc.ts').TagStateRpc);
  return owner.getLegacyModelConnections.bind(owner);
}
