import type { RunnerTurnBegin } from './thread-runner-rpc.ts';
import type { TurnExecutionPorts } from './turn-executor.ts';
import type { FlueSettlementCheckpointV1 } from './turn-job-types.ts';

/** Only early start on a later turn needs these hints. Preserve every other field for strict validation. */
function legacySettlement(value: FlueSettlementCheckpointV1): FlueSettlementCheckpointV1 {
  if (value.outcome !== 'completed') return value;
  const { fileRepairRequested, workspaceChangeToolsKept, ...checkpoint } = value;
  return checkpoint;
}

/** Scoped to one begin. A runner can outlive the state object it called. */
export function portsForBegin(ports: TurnExecutionPorts, begin: Pick<RunnerTurnBegin, 'nativeTurns'>): TurnExecutionPorts {
  const current = begin.nativeTurns === true;
  const rows = ports.turnJobs;
  return {
    ...ports,
    turnJobs: {
      ...rows,
      async recordFlueSettlement(id, value) {
        if (current) {
          try {
            return await rows.recordFlueSettlement(id, value);
          } catch (error) {
            // A restore after begin can put the old parser back before this write.
            if (value.outcome !== 'completed' || !(error instanceof Error) ||
                !/^Flue settlement has unknown field (fileRepairRequested|workspaceChangeToolsKept)\.$/.test(error.message)) throw error;
          }
        }
        return rows.recordFlueSettlement(id, legacySettlement(value));
      },
      freezeRuntimePlan(id, plan) {
        if (!current && plan.runtimeModelRoute?.source === 'native_engine') throw new Error('State store lacks engine support.');
        // No released owner advertises nativeTurns without also reading routed plans.
        if (current || !plan.modelRoute) return rows.freezeRuntimePlan(id, plan);
        return import('../agents/runtime-plan.ts').then(async ({ implicitPlanForLegacyReader }) =>
          rows.freezeRuntimePlan(id, await implicitPlanForLegacyReader(plan, ports.env) ?? plan));
      },
    },
  };
}
