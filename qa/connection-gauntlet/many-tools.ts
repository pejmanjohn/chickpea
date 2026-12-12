/**
 * "Many tools": `/mcp/many` lists 100 tools, 25 to a page, more than the 64
 * Chickpea keeps, so the first listing stores 64 of at least 75. Each door
 * then grants tool 80 (many_080) by name, as a person who read the server's
 * docs would ask:
 *
 * - The plugin: update_connection addTools, which lists the server first and
 *   reads on to find it.
 * - Slack: apply_workspace_changes with the tool added to the server's tools,
 *   which lists the server before the proposal and again when it applies.
 * - Admin: its tool picker shows the tools Chickpea kept, with a count line,
 *   and has no way to name another.
 *
 * Then the plugin lists the tools again (refreshTools), a conversation's
 * mount calls on the grant through the runtime's tools/list filter, and its
 * listing is recorded (management/mcp-listing-record.ts), which counts every
 * page.
 */
import { createMcpConnection } from '@flue/runtime';

import { createMcpToolsListFilter } from '../../src/config/mcp-tools-list.ts';
import type { ConnectionAccount } from '../../src/config/types.ts';
import type { ManagementMcpConnection } from '../../src/management/agent-connections.ts';
import { recordMcpListing } from '../../src/management/mcp-listing-record.ts';
import { slackApply, type Cell, type DoorContext } from './doors.ts';
import { AGENT_ID, TARGET_ORIGIN, workersGuardedFetch, type DoorFixture } from './harness.ts';
import type { Door, McpScenario } from './scenarios.ts';
import { manyToolName } from './target/many.ts';

const TOOL_80 = manyToolName(80);
/** A conversation records a changed listing once the stored one is 10 minutes old. */
const LATER = 11 * 60_000;

export async function manyTools(door: Door, scenario: McpScenario, { f }: DoorContext, name: string): Promise<Cell> {
  const url = TARGET_ORIGIN + scenario.path;
  const first = await stored(f, name);
  if (first?.policy.kind !== 'mcp') return { outcome: 'refused', code: 'no_account', sentence: 'The door said connected but stored no MCP connection.' };
  const listed = `The first listing stored ${first.policy.discoveredTools.length} of ${first.policy.toolsListed?.more ? 'at least ' : ''}${first.policy.toolsListed?.total ?? '?'} tools.`;
  const granted = await grant(door, f, first);
  if (granted) return { ...granted, sentence: `${listed} ${granted.sentence}` };
  const relisted = door === 'mcp' ? await refresh(f) : undefined;
  if (relisted) return relisted;
  const after = await stored(f, name);
  if (after?.policy.kind !== 'mcp' || !after.policy.allowedTools.includes(TOOL_80)) {
    return { outcome: 'connected', code: 'grant_not_kept', sentence: `${listed} After the re-list, ${TOOL_80} is no longer granted.` };
  }
  const observed: Array<readonly Record<string, unknown>[]> = [];
  const mounted = await mountedTools(url, scenario.transport, after.policy.allowedTools, (tools) => observed.push(tools));
  if (!mounted.includes(TOOL_80)) {
    return { outcome: 'connected', code: 'not_mounted', sentence: `${listed} A conversation mounts ${mounted.length} tools, not ${TOOL_80}.` };
  }
  await recordMcpListing({
    config: f.config, account: after, url, transport: scenario.transport, authMode: after.policy.authMode,
    tools: observed[0] ?? [], sent: { headers: {} }, now: (after.policy.toolsListed?.at ?? Date.now()) + LATER,
  });
  const recorded = await stored(f, name);
  const total = recorded?.policy.kind === 'mcp' ? recorded.policy.toolsListed?.total : undefined;
  return total === 100
    ? { outcome: 'connected', code: 'tool_past_64_kept', sentence: `${listed} ${TOOL_80} is granted by name, kept by a re-list, mounted by a conversation, and its listing counts all 100 tools.` }
    : { outcome: 'connected', code: `total_${total ?? 'unknown'}`, sentence: `${listed} ${TOOL_80} works, but the recorded listing counts ${total ?? 'no'} tools.` };
}

async function stored(f: DoorFixture, name: string): Promise<ConnectionAccount | undefined> {
  return (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === name);
}

/** Each door's grant of tool 80 by name; a refusal is the cell. */
async function grant(door: Door, f: DoorFixture, account: ConnectionAccount): Promise<Cell | undefined> {
  if (account.policy.kind !== 'mcp') return { outcome: 'refused', code: 'not_mcp', sentence: 'The stored connection is not an MCP server.' };
  if (door === 'admin') {
    return {
      outcome: 'unsupported', code: '-',
      sentence: 'Admin\'s tool picker shows the tools Chickpea kept and how many the server has; it has no way to name a tool past them.',
    };
  }
  if (door === 'slack') {
    // The server as the Slack door added it (doors.ts), with tool 80 added to its tools.
    const { policy } = account;
    const server: ManagementMcpConnection = {
      id: account.providerId, displayName: account.label, url: policy.url, transport: policy.transport, authMode: policy.authMode,
      headerNames: policy.headerNames, enabled: true, allowedTools: [...policy.allowedTools, TOOL_80],
    };
    const applied = await slackApply(f, { mcpServers: [server] }, `let the Agent use ${TOOL_80} from the ${account.label} server too`);
    if (applied) return applied;
    const after = await stored(f, account.label);
    if (after?.policy.kind === 'mcp' && after.policy.allowedTools.includes(TOOL_80)) return undefined;
    return {
      outcome: 'refused', code: 'not_granted',
      sentence: `The person approved adding ${TOOL_80}, and it isn't granted.`,
    };
  }
  const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
  const row = (agent.connections as Array<{ connectionId: string; kind: string }>).find(({ kind }) => kind === 'custom_mcp');
  if (!row) return { outcome: 'refused', code: 'no_row', sentence: 'get_agent shows no custom MCP connection.' };
  const result = await f.mcpTool('update_connection', {
    agentId: AGENT_ID, connectionId: row.connectionId, version: agent.version, changes: { addTools: [TOOL_80] }, idempotencyKey: 'gauntlet-many-add',
  });
  return result.isError
    ? { outcome: 'refused', code: 'grant_refused', sentence: result.content.map(({ text }) => text).join(' ') }
    : undefined;
}

/** update_connection refreshTools, as a coding agent lists the tools again. */
async function refresh(f: DoorFixture): Promise<Cell | undefined> {
  const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
  const row = (agent.connections as Array<{ connectionId: string; kind: string }>).find(({ kind }) => kind === 'custom_mcp')!;
  const result = await f.mcpTool('update_connection', {
    agentId: AGENT_ID, connectionId: row.connectionId, version: agent.version, changes: { refreshTools: true }, idempotencyKey: 'gauntlet-many-refresh',
  });
  return result.isError
    ? { outcome: 'connected', code: 'refresh_refused', sentence: result.content.map(({ text }) => text).join(' ') }
    : undefined;
}

/** The tools a conversation mounts from the server, through the runtime's filter, for this grant. */
async function mountedTools(
  url: string,
  transport: McpScenario['transport'],
  grantedTools: readonly string[],
  observeListing: (tools: readonly Record<string, unknown>[]) => void,
): Promise<string[]> {
  const filter = createMcpToolsListFilter({ connectionId: 'gauntlet', grant: [...grantedTools], transport, observeListing });
  const guarded = workersGuardedFetch({ allowedOrigin: new URL(url).origin });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const rpc = request.method === 'POST' ? await request.clone().json() as { id?: unknown; method?: unknown } : undefined;
    const read = filter.request(rpc, 'Gauntlet');
    const response = await guarded(request);
    return read ? read(response) : response;
  };
  const connection = await createMcpConnection({ name: 'gauntlet', url, transport, fetch: filter.guardGets(fetch) });
  try {
    return connection.tools.map(({ name }) => name.replace(/^mcp__gauntlet__/, ''));
  } finally {
    await connection.close();
  }
}
