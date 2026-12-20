import { engineRunPlanOptions } from '../agents/engine-route.ts';
import { parseRoutineExecutionInitialData } from '../agents/routine-execution-data.ts';
import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME } from '../agents/names.ts';
import type { AgentFunding } from '../config/agent-funding-read.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import { agentObjectBindingName } from '../slack/bounded-agent-observation.ts';
import { fundedAssignment, resolveFundedAssignment } from '../slack/turn-funding.ts';
import type { PrepareRoutineAgentDispatchInput } from './types.ts';

export async function scheduledAssignment(
  env: PlatformEnv | undefined, assignment: ResolvedAssignment, actor: string, funding: AgentFunding,
  config: Parameters<typeof resolveFundedAssignment>[2],
) {
  const engine = engineRunPlanOptions(env, assignment.agentId, funding, actor);
  if (funding.kind !== 'engine') throw new Error('Engine funding unavailable.');
  return {
    assignment: await resolveFundedAssignment(assignment, funding.modelPin, config),
    engine: {
      ...engine,
      decideCodingWorkspace: async () => ({ capability: 'unavailable' as const, unavailableFallback: false }),
    },
  };
}

/** Delivery checks live access but cannot move a dispatched run onto a new payer. */
export function frozenAssignment(assignment: ResolvedAssignment, initialData: unknown) {
  const { runtimePlan } = parseRoutineExecutionInitialData(initialData);
  const { effort, ...current } = fundedAssignment(assignment, runtimePlan.model);
  return { ...current, ...(runtimePlan.effort ? { effort: runtimePlan.effort } : {}) };
}

export async function prepareEngineDispatch(env: PlatformEnv, input: PrepareRoutineAgentDispatchInput) {
  const response = await tagStateStub(env).routinesExecute({ kind: 'engine_prepare', v: 1, input });
  if (response?.ok !== true || Object.keys(response).length !== 2 || response.value?.kind !== 'engine_prepare' ||
      Object.keys(response.value).length !== 3 || response.value.v !== 1 ||
      (response.value.outcome !== 'started' && response.value.outcome !== 'superseded')) {
    throw new Error('Routine engine preparation unavailable.');
  }
  return response.value.outcome;
}

export async function requireRoutineEngine(env: PlatformEnv, instanceId: string) {
  const binding = env[agentObjectBindingName(CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME)] as {
    idFromName(id: string): unknown;
    get(id: unknown): { chickpeaRoutineEngine(): Promise<1> };
  };
  const stub = binding.get(binding.idFromName(instanceId));
  if (await stub.chickpeaRoutineEngine() !== 1) throw new Error('Agent lacks engine support.');
}
