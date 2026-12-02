import type { AgentConnectionBinding } from '../config/types.ts';
import { readAgentPageChoice, type NotionId } from './notion-pages.ts';

/**
 * What one Agent may reach on one connection, beyond its tool choice. The
 * kind is the binding key that holds it; undefined means no limit.
 */
export type AgentReach = { kind: 'notionPages'; allow: ReadonlySet<NotionId> };

export type ReachKey = AgentReach['kind'];

export type NotionReach = Extract<AgentReach, { kind: 'notionPages' }>;

/** The connector's reach as this binding sets it. An absent key is no limit. */
export function readAgentReach(
  key: ReachKey,
  binding: Pick<AgentConnectionBinding, 'resourceConstraints'>,
): AgentReach | undefined {
  const choice = readAgentPageChoice(binding.resourceConstraints);
  return choice && { kind: key, allow: new Set(choice) };
}

/** Whether a call admitted under `admitted` may still run under `current`. */
export function reachNotNarrowed(admitted: AgentReach | undefined, current: AgentReach | undefined): boolean {
  if (!admitted || !current) return admitted === current;
  return admitted.allow.size === current.allow.size && [...admitted.allow].every((id) => current.allow.has(id));
}
