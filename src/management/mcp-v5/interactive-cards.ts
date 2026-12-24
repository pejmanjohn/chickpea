import { z } from 'zod';
import { agentAvatar, getAgent, forManagedAgent, type FiveZeroDeps } from './reads.ts';
import { getAgentOutput, zAgentId } from './schemas.ts';
import { previewScheduleInput, previewScheduleOutput } from './schedule-preview-schemas.ts';
import { getAgentSetup, setupOutput } from './setup-checklist.ts';

export const agentInput = z.strictObject({ agentId: zAgentId });
const identity = { agentId: z.string(), name: z.string(), avatarUrl: getAgentOutput.shape.avatarUrl, nextStep: z.string() };

export const accessOutput = z.strictObject({
  ...identity,
  version: getAgentOutput.shape.version,
  repositories: getAgentOutput.shape.repositories,
  connections: z.array(getAgentOutput.shape.connections.element.pick({ connectionId: true, name: true, resourcePicker: true })),
  links: z.strictObject({ connections: z.string().optional(), repositories: z.string().optional() }),
});

export async function showAccess(deps: FiveZeroDeps, input: z.output<typeof agentInput>) {
  const { agentId, name, avatarUrl, version, repositories, connections, links } = await getAgent(deps, input);
  return {
    agentId, name, avatarUrl, version, repositories,
    connections: connections.flatMap(({ connectionId, name, resourcePicker }) =>
      resourcePicker ? [{ connectionId, name, resourcePicker }] : []),
    links: { connections: links?.connections, repositories: links?.repositories },
    nextStep: 'Let the person review and save their selection. Without a card, use get_connection_access and list_repository_accounts. Only change the access they choose.',
  };
}

export const checklistOutput = setupOutput.extend(identity);
export async function showSetup(deps: FiveZeroDeps, input: z.output<typeof agentInput>) {
  const setup = await getAgentSetup(deps, input);
  const { agent } = await forManagedAgent(deps.service.agentReader(await deps.context(), input.agentId));
  return {
    ...input, ...setup, name: agent.name, ...agentAvatar(deps, agent),
    nextStep: setup.status === 'complete' ? 'Setup is complete. Carry on.' :
      'The creator can finish setup here. Without a card, use get_agent_setup. Never start schedules without reviewing the complete tasks and confirming.',
  };
}

export const replayInput = previewScheduleInput.required();
export const replayOutput = previewScheduleOutput.extend({
  ...identity, scheduleName: z.string(), destination: z.string(),
});
