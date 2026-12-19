import { SCHEDULE_AGENT_NOT_AVAILABLE, type ConfigStore } from '../config/store.ts';

export async function scheduleRefusal(
  config: Pick<ConfigStore, 'getAgentFunding' | 'getAgentScheduleReference'>,
  { agentId, routineId }: { agentId?: string; routineId?: string },
): Promise<string | undefined> {
  const bound = routineId ? (await config.getAgentScheduleReference(routineId))?.agentId : undefined;
  if (bound && (await config.getAgentFunding(bound)).kind !== 'ordinary') return SCHEDULE_AGENT_NOT_AVAILABLE;
  if (agentId && agentId !== bound && (await config.getAgentFunding(agentId)).kind !== 'ordinary') {
    return SCHEDULE_AGENT_NOT_AVAILABLE;
  }
  return undefined;
}
