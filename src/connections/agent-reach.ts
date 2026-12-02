import type { AgentConnectionBinding } from '../config/types.ts';
import { readGoogleFileChoice, type GoogleFileId, type GoogleFileLabel } from './google-files.ts';
import { readAgentPageChoice, type NotionId } from './notion-pages.ts';

/**
 * What one Agent may reach on one connection, beyond its tool choice. The
 * kind is the binding key that holds it; undefined means no limit.
 */
export type AgentReach =
  | { kind: 'notionPages'; allow: ReadonlySet<NotionId> }
  | { kind: 'googleFiles'; files: ReadonlyMap<GoogleFileId, GoogleFileLabel | undefined> };

export type ReachKey = AgentReach['kind'];

export type NotionReach = Extract<AgentReach, { kind: 'notionPages' }>;
export type GoogleFileReach = Extract<AgentReach, { kind: 'googleFiles' }>;

const REACH_KEYS: Record<ReachKey, true> = { notionPages: true, googleFiles: true };

export function isReachKey(key: string): key is ReachKey {
  return Object.hasOwn(REACH_KEYS, key);
}

/** The connector's reach as this binding sets it. An absent key is no limit. */
export function readAgentReach(
  key: ReachKey,
  binding: Pick<AgentConnectionBinding, 'resourceConstraints' | 'resourceLabels'>,
): AgentReach | undefined {
  switch (key) {
    case 'notionPages': {
      const choice = readAgentPageChoice(binding.resourceConstraints);
      return choice && { kind: key, allow: new Set(choice) };
    }
    case 'googleFiles': {
      const choice = readGoogleFileChoice(binding);
      return choice.mode === 'all' ? undefined : { kind: key, files: choice.files };
    }
  }
}

function reachedIds(reach: AgentReach): ReadonlySet<string> {
  return reach.kind === 'notionPages' ? reach.allow : new Set(reach.files.keys());
}

/** Whether a call admitted under `admitted` may still run under `current`. */
export function reachNotNarrowed(admitted: AgentReach | undefined, current: AgentReach | undefined): boolean {
  if (!admitted || !current) return admitted === current;
  if (admitted.kind !== current.kind) return false;
  const before = reachedIds(admitted);
  const after = reachedIds(current);
  return before.size === after.size && [...before].every((id) => after.has(id));
}
