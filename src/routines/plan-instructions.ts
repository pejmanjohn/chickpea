/** The instructions a routine's run is given. A preview of a run takes them from here too, so the two cannot differ. */
import { externalActionAuthorityInstructions } from '../connections/runtime.ts';
import { eventExecutionInstructions, routineExecutionInstructions } from './prompt.ts';
import type { RoutineRuntimeAccess } from './runtime.ts';
import type { RoutineDefinition, RoutineRun } from './types.ts';

export function routinePlanInstructions(
  { destination }: Pick<RoutineDefinition, 'destination'>,
  { triggerSource }: Pick<RoutineRun, 'triggerSource'>,
  access: Pick<RoutineRuntimeAccess, 'config' | 'actorMembershipId'>,
): string {
  return [
    access.config.instructions,
    externalActionAuthorityInstructions(access.config.agent.instructions),
    ...(triggerSource === 'event' ? eventExecutionInstructions()
      : routineExecutionInstructions(destination.kind, Boolean(destination.threadTs), Boolean(access.actorMembershipId))),
  ].join('\n');
}
