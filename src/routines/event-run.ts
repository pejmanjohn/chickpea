/**
 * What an event run may use (docs/design/event-triggers.md). Text from
 * strangers reaches it, so its plan starts empty and names each thing it
 * keeps: a capability a later release adds to a run stays out of this one.
 */
import type { AgentRunPlanParts } from '../agents/run-plan-resolution.ts';

export function eventRunParts(parts: AgentRunPlanParts): AgentRunPlanParts {
  const { assignment, runtimeModel, runtimeModelRoute, webSearch, connections } = parts;
  const { websiteLogins: _websiteLogins, ...agent } = assignment.agent;
  return {
    assignment: { ...assignment, agent: { ...agent, repositories: [] } },
    runtimeModel,
    ...(runtimeModelRoute ? { runtimeModelRoute } : {}),
    webSearch,
    connections,
    imageCapability: { role: 'image', filled: false, acceptsImageInput: false },
    sandboxUnavailableFallback: false,
    websiteLogins: [],
  };
}

/** What the work ledger keeps in place of an event run's prompt, which holds the event. */
export const EVENT_RUN_LEDGER_INPUT = 'This run was started by an event. Its input is not kept here.';
