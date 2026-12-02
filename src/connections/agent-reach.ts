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

/**
 * Whether a call admitted under `admitted` may still run under `current`.
 * A limit lifted mid-call only widens. Notion's choice must stay as it was;
 * Google files may join, as one the Agent creates does, but none may leave.
 */
export function reachNotNarrowed(admitted: AgentReach | undefined, current: AgentReach | undefined): boolean {
  if (!current) return true;
  switch (current.kind) {
    case 'notionPages':
      return admitted?.kind === 'notionPages' && admitted.allow.size === current.allow.size &&
        [...admitted.allow].every((id) => current.allow.has(id));
    case 'googleFiles':
      return admitted?.kind === 'googleFiles' && [...admitted.files.keys()].every((id) => current.files.has(id));
  }
}
