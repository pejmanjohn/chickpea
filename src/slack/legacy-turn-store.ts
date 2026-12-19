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
  if (begin.nativeTurns === true) return ports;
  const rows = ports.turnJobs;
  return {
    ...ports,
    turnJobs: {
      ...rows,
      recordFlueSettlement: (id, value) => rows.recordFlueSettlement(id, legacySettlement(value)),
      freezeRuntimePlan(id, plan) {
        if (plan.runtimeModelRoute?.source === 'native_engine') throw new Error('State store lacks engine support.');
        return rows.freezeRuntimePlan(id, plan);
      },
    },
  };
}
