import { SCHEDULE_AGENT_NOT_AVAILABLE, type ConfigStore } from '../config/store.ts';
import { scheduleRoute } from '../slack/turn-payer.ts';

export async function scheduleRefusal(
  config: Pick<ConfigStore, 'getAgentFunding' | 'getAgentScheduleReference'>,
  { agentId, routineId, actorMembershipId, kind }: {
    agentId?: string;
    routineId?: string;
    actorMembershipId?: string | undefined;
    kind?: string;
  },
): Promise<string | undefined> {
  const bound = routineId ? await config.getAgentScheduleReference(routineId) : undefined;
  if (bound) {
    const route = scheduleRoute(bound.agentId, bound.runsAsMembershipId, await config.getAgentFunding(bound.agentId));
    if (route === 'unavailable' || (route === 'engine' &&
        (kind === 'run' || kind === 'run_routine' || kind === 'clone') &&
        actorMembershipId !== bound.runsAsMembershipId)) return SCHEDULE_AGENT_NOT_AVAILABLE;
  }
  // A preview has no scheduled principal. It still needs ordinary funding.
  if (agentId && agentId !== bound?.agentId &&
      scheduleRoute(agentId, actorMembershipId, await config.getAgentFunding(agentId)) === 'unavailable') {
    return SCHEDULE_AGENT_NOT_AVAILABLE;
  }
  return undefined;
}
