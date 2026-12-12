/**
 * "Drift": the drift server's tools move from v1 (drift_alpha, drift_beta,
 * drift_gamma) to v2 (drift_alpha, drift_gamma, drift_delta) after the
 * connection is made, and Chickpea lists them again.
 *
 * - The plugin lists them with update_connection refreshTools.
 * - Slack and Admin have no re-list of their own for an open server, so a
 *   conversation's mount records the listing it makes, as a new Slack thread
 *   would (management/mcp-listing-record.ts).
 *
 * `mcp-drift` reads what each door then shows: drift_delta offered and not
 * granted, drift_beta granted but not listed. `mcp-drift-returns` goes on:
 * Admin saves the tool picker as shown, the server goes back to v1, and a
 * conversation's mount calls drift_beta with no step from a person.
 */
import { createMcpConnection } from '@flue/runtime';

import { createMcpToolsListFilter } from '../../src/config/mcp-tools-list.ts';
import type { ConnectionAccount, ConnectionAccountMcpPolicy } from '../../src/config/types.ts';
import { recordMcpListing } from '../../src/management/mcp-listing-record.ts';
import type { Cell, DoorContext } from './doors.ts';
import { AGENT_ID, TARGET_ORIGIN, workersGuardedFetch, type DoorFixture } from './harness.ts';
import type { Door, McpScenario } from './scenarios.ts';

const ADDED = 'drift_delta';
const DROPPED = 'drift_beta';
/** A conversation records a changed listing once the stored one is 10 minutes old. */
const LATER = 11 * 60_000;

export async function drift(door: Door, scenario: McpScenario, context: DoorContext, name: string): Promise<Cell> {
  const { f } = context;
  const url = TARGET_ORIGIN + scenario.path;
  const before = await stored(f, name);
  if (!before) return { outcome: 'refused', code: 'no_account', sentence: 'The door said connected but stored no connection.' };
  await context.setDriftVersion(2);
  try {
    const relisted = door === 'mcp' ? await refreshAtMcp(f, before.id) : await conversationListing(f, before, url, scenario.transport);
    if (relisted) return relisted;
    if (scenario.inspect === 'drift') return await shown(door, f, name);
    if (door === 'admin') {
      const saved = await adminSavesPicker(f, name);
      if (saved) return saved;
    }
  } finally {
    await context.setDriftVersion(1);
  }
  const after = await stored(f, name);
  const mounted = await mountedTools(url, scenario.transport, after?.policy.kind === 'mcp' ? after.policy.allowedTools : []);
  return mounted.includes(DROPPED)
    ? { outcome: 'connected', code: 'granted_tool_returns', sentence: `Back on v1, a conversation calls ${mounted.join(', ')}: ${DROPPED} works again with no step from a person.` }
    : { outcome: 'connected', code: 'grant_dropped', sentence: `Back on v1, a conversation calls only ${mounted.join(', ') || 'nothing'}: ${DROPPED} needs a person to choose it again.` };
}

async function stored(f: DoorFixture, name: string): Promise<ConnectionAccount | undefined> {
  return (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === name);
}

/** update_connection refreshTools, as a coding agent calls it; a refusal is the cell. */
async function refreshAtMcp(f: DoorFixture, accountId: string): Promise<Cell | undefined> {
  const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
  const connections = agent.connections as Array<{ connectionId: string; kind: string }>;
  const row = connections.find(({ kind }) => kind === 'custom_mcp');
  if (!row) return { outcome: 'refused', code: 'no_row', sentence: `get_agent shows no custom MCP connection (account ${accountId}).` };
  const result = await f.mcpTool('update_connection', {
    agentId: AGENT_ID, connectionId: row.connectionId, version: agent.version, changes: { refreshTools: true }, idempotencyKey: 'gauntlet-drift-refresh',
  });
  if (!result.isError) return undefined;
  return { outcome: 'refused', code: 'refresh_refused', sentence: result.content.map(({ text }) => text).join(' ') };
}

/**
 * A conversation's mount of the connection: the listing it makes through the
 * runtime's tools/list filter, recorded as profile-mcp.ts records it, on the
 * account as it stood when the listing began, LATER than the last record.
 */
async function conversationListing(
  f: DoorFixture,
  account: ConnectionAccount,
  url: string,
  transport: McpScenario['transport'],
): Promise<Cell | undefined> {
  if (account.policy.kind !== 'mcp') return { outcome: 'refused', code: 'not_mcp', sentence: 'The stored connection is not an MCP server.' };
  const { policy } = account;
  const observed: Array<readonly Record<string, unknown>[]> = [];
  await mountedTools(url, transport, policy.allowedTools, (tools) => observed.push(tools));
  const record = await recordMcpListing({
    config: f.config, account, url, transport, authMode: policy.authMode, tools: observed[0] ?? [], sent: { headers: {} },
    now: (policy.toolsListed?.at ?? Date.now()) + LATER,
  });
  return record === 'recorded' ? undefined
    : { outcome: 'connected', code: `not_recorded_${record}`, sentence: `A conversation's listing was not recorded (${record}).` };
}

/** The tools a conversation mounts from the server, through the runtime's filter, for this grant. */
async function mountedTools(
  url: string,
  transport: McpScenario['transport'],
  grant: readonly string[],
  observeListing?: (tools: readonly Record<string, unknown>[]) => void,
): Promise<string[]> {
  const filter = createMcpToolsListFilter({ connectionId: 'gauntlet', grant: [...grant], transport, ...(observeListing ? { observeListing } : {}) });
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

/** What each door shows after v2 is listed: the tool added, and the granted one left out. */
async function shown(door: Door, f: DoorFixture, name: string): Promise<Cell> {
  const view = await viewAt(door, f, name);
  const pending = view.offered.includes(ADDED) && !view.granted.includes(ADDED);
  const blocked = view.notListed.includes(DROPPED) && view.granted.includes(DROPPED);
  return {
    outcome: 'connected',
    code: pending && blocked ? 'added_tool_pending' : 'drift_not_shown',
    sentence: `${view.where}: offered ${view.offered.join(', ') || 'none'}; allowed ${view.granted.join(', ')}; not listed now ${view.notListed.join(', ') || 'none'}.`,
  };
}

interface DoorView { where: string; offered: string[]; granted: string[]; notListed: string[] }

async function viewAt(door: Door, f: DoorFixture, name: string): Promise<DoorView> {
  if (door === 'mcp') {
    const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent!;
    const custom = (agent.connections as Array<{ kind: string; custom?: {
      allowedTools?: string[]; availableTools?: Array<{ name: string }>; blockedTools?: Array<{ name: string; reason: string }>;
    } }>).find(({ kind }) => kind === 'custom_mcp')?.custom;
    return {
      where: 'get_agent',
      offered: (custom?.availableTools ?? []).map((tool) => tool.name),
      granted: custom?.allowedTools ?? [],
      notListed: (custom?.blockedTools ?? []).filter(({ reason }) => reason === 'not_listed').map((tool) => tool.name),
    };
  }
  if (door === 'slack') {
    const inspected = await f.slackTool('inspect_workspace', {}, 'Which tools can the Agent use from Gauntlet?');
    const snapshot = (inspected.ok ? inspected.result : undefined) as { agents?: Array<{
      id: string;
      mcpServers: Array<{ id: string; displayName: string; allowedTools: string[] }>;
      connectionStatus: Array<{ kind: string; id: string; discoveredTools?: Array<{ name: string }>; blockedTools?: Array<{ name: string; reason: string }> }>;
    }> } | undefined;
    const agent = snapshot?.agents?.find(({ id }) => id === AGENT_ID);
    const server = agent?.mcpServers.find(({ displayName }) => displayName === name);
    const status = agent?.connectionStatus.find(({ kind, id }) => kind === 'mcp' && id === server?.id);
    const granted = server?.allowedTools ?? [];
    return {
      where: 'inspect_workspace',
      offered: (status?.discoveredTools ?? []).map((tool) => tool.name).filter((tool) => !granted.includes(tool)),
      granted,
      notListed: (status?.blockedTools ?? []).filter(({ reason }) => reason === 'not_listed').map((tool) => tool.name),
    };
  }
  // Admin's tool picker, as assets/admin-ui/admin.js draws it from the account Admin's connections route sends.
  const sent = await f.admin('GET', `/admin/api/agents/${AGENT_ID}/connections?workspaceId=${encodeURIComponent(f.workspaceId)}`);
  const attached = (sent.body.attached ?? []) as Array<{ account: { label: string; policy: Partial<ConnectionAccountMcpPolicy> } }>;
  const policy = attached.find(({ account }) => account.label === name)?.account.policy;
  const listed = (policy?.discoveredTools ?? []).map((tool) => tool.name);
  const granted = policy?.allowedTools ?? [];
  const complete = !policy?.toolsListed?.more;
  return {
    where: 'Admin\'s tool picker',
    offered: listed.filter((tool) => !granted.includes(tool)),
    granted,
    notListed: complete ? granted.filter((tool) => !listed.includes(tool)) : [],
  };
}

/** Admin's Save on the tool picker with its checked rows as drawn: the granted tools, one of them not listed now. */
async function adminSavesPicker(f: DoorFixture, name: string): Promise<Cell | undefined> {
  const account = await stored(f, name);
  if (account?.policy.kind !== 'mcp') return { outcome: 'refused', code: 'not_mcp', sentence: 'The stored connection is not an MCP server.' };
  const saved = await f.admin('PUT', `/admin/api/agents/${AGENT_ID}/connections/${account.id}/mcp/tools`, {
    expectedRevision: account.revision, allowedTools: account.policy.allowedTools,
  });
  return saved.status === 200 ? undefined
    : { outcome: 'refused', code: `picker_save_${saved.status}`, sentence: `Admin refused the picker's save: ${JSON.stringify(saved.body)}` };
}
