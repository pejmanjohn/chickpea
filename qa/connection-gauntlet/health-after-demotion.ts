/**
 * "Health after demotion": the service revokes a saved key, and the health
 * check in act mode confirms it and turns the connection off. The row then
 * reads what each door shows afterwards: Slack's inspect_workspace status and
 * the note the Agent's next turn reads, Admin's account row, and the
 * management MCP's check_agent and, on next, get_agent's connectionHealth.
 * Each must say why the connection is off.
 */
import {
  confirmRejectedCredential,
  type ConnectionHealthDependencies,
} from '../../src/connections/connection-health.ts';
import { resolveConnectionAccountContext } from '../../src/connections/runtime.ts';
import { toConnectionAccountView } from '../../src/connections/store.ts';
import { testManagedConnection } from '../../src/management/discovery.ts';
import type { Cell, DoorContext } from './doors.ts';
import { AGENT_ID, CHICKPEA_ORIGIN, workersGuardedFetch } from './harness.ts';
import type { Door, McpScenario } from './scenarios.ts';

export async function healthAfterDemotion(door: Door, _scenario: McpScenario, context: DoorContext, name: string): Promise<Cell> {
  const { f } = context;
  const actor = { workspaceId: f.workspaceId, actorMembershipId: f.owner.membership.id };
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === name);
  if (!account) return { outcome: 'refused', code: 'no_account', sentence: 'The door said connected but stored no connection.' };

  await context.setKeyRevoked(true);
  try {
    const dependencies: ConnectionHealthDependencies = {
      config: f.config,
      identity: f.identity,
      mode: 'act',
      now: () => 1_800_000_000_000,
      check: () => testManagedConnection({
        agentId: AGENT_ID, connectionId: account.id, actor, failedRenewal: 'retire',
        config: f.config, identity: f.identity, settings: f.settings,
        connectionCheck: { cloudflare: true }, createGuardedFetch: workersGuardedFetch,
      }),
      sendDm: async () => true,
      connectionsUrl: async (agentId) => `${CHICKPEA_ORIGIN}/admin/agents/${agentId}?tab=connections`,
      log: () => undefined,
    };
    const outcome = await confirmRejectedCredential({ ...actor, agentId: AGENT_ID, connectionAccountId: account.id }, dependencies);
    if (outcome.kind !== 'demoted') {
      return { outcome: 'connected', code: `not_demoted_${outcome.kind}`, sentence: `The health check did not turn it off (${outcome.kind}).` };
    }
    const shown = await shownAt(door, context, account.id);
    return { outcome: 'connected', code: shown.complete ? 'demoted' : 'demoted_partly_shown', sentence: shown.sentence };
  } finally {
    await context.setKeyRevoked(false);
  }
}

/** What the door shows for the connection once it is off; incomplete when one of its places says nothing of why. */
async function shownAt(door: Door, context: DoorContext, accountId: string): Promise<{ sentence: string; complete: boolean }> {
  if (door === 'mcp') return shownAtMcp(context);
  return { sentence: await shownElsewhere(door, context, accountId), complete: true };
}

/** check_agent's row on both surfaces, and get_agent's connectionHealth on next. */
async function shownAtMcp({ f }: DoorContext): Promise<{ sentence: string; complete: boolean }> {
  const checked = await f.mcpTool('check_agent', { agentId: AGENT_ID });
  const row = (checked.structuredContent?.checks as Array<{ part: string; detail: string }> | undefined)
    ?.find(({ part }) => part === 'connection');
  const agent = await f.mcpTool('get_agent', { agentId: AGENT_ID });
  const health = (agent.structuredContent?.connections as Array<{ connectionHealth?: { reason?: { summary: string }; since?: string } }> | undefined)
    ?.find(({ connectionHealth }) => connectionHealth?.reason)?.connectionHealth;
  return {
    sentence: `check_agent: "${row?.detail ?? '(no row)'}" get_agent: "${health?.reason?.summary ?? '(no reason)'}"${health?.since ? ` since ${health.since}` : ''}`,
    complete: health?.reason !== undefined && health.since !== undefined,
  };
}

async function shownElsewhere(door: Exclude<Door, 'mcp'>, { f }: DoorContext, accountId: string): Promise<string> {
  if (door === 'admin') {
    const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === accountId)!;
    const note = toConnectionAccountView(account).attentionNote;
    return `Admin's row: "Needs attention${note ? `. ${note.summary}` : ''}"`;
  }
  const inspected = await f.slackTool('inspect_workspace', {}, 'Is the tracker working?');
  const status = /"statusText":"(Needs attention[^"]*)"/.exec(JSON.stringify(inspected))?.[1] ?? '(no status)';
  const context = await resolveConnectionAccountContext({ config: f.config, workspaceId: f.workspaceId, agentId: AGENT_ID, actorMembershipId: f.owner.membership.id });
  const note = context.teamReconnects.find(({ label }) => label === 'Gauntlet')?.reason ?? '(no reason)';
  return `inspect_workspace: "${status}" The next turn reads: "${note}"`;
}
