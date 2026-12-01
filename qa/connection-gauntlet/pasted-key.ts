/**
 * "Key pasted in Slack chat" for an MCP server: the person types the
 * server's URL and pastes its key in one message. The Agent adds the server,
 * tries the key with `try_connection` (it lists the server's tools and saves
 * nothing), then saves it with `save_connection_key`, which saves it only
 * once the listing works. A key pasted in chat is a Slack door's input; the
 * other doors take keys only on a setup page.
 */
import type { ManagementMcpConnection } from '../../src/management/agent-connections.ts';
import type { ManagementApplyResult, SaveConnectionKeyResult, TryConnectionResult } from '../../src/management/types.ts';
import type { Cell, DoorContext } from './doors.ts';
import { AGENT_ID, TARGET_ORIGIN } from './harness.ts';
import type { Door, McpScenario } from './scenarios.ts';

const CONNECTION_ID = 'gauntlet';

export async function pastedKey(door: Door, scenario: McpScenario, { f }: DoorContext, name: string): Promise<Cell> {
  if (door !== 'slack') return { outcome: 'n/a', code: '-', sentence: 'A key pasted in Slack chat is a Slack row.' };
  const { auth } = scenario;
  if (auth.kind !== 'bearer' && auth.kind !== 'header') {
    return { outcome: 'n/a', code: '-', sentence: 'The row needs a key.' };
  }
  const url = TARGET_ORIGIN + scenario.path;
  const message = `connect our ${name} MCP server at ${url}, the key is ${auth.key}`;
  const server: ManagementMcpConnection = {
    id: CONNECTION_ID, displayName: name, url, transport: scenario.transport,
    authMode: 'bearer', headerNames: [], enabled: true, allowedTools: [],
  };
  const agent = await f.config.getAgent(AGENT_ID);
  const added = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `gauntlet-pasted-${agent.revision}`,
    operations: [{ itemId: 'connect', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision, patch: { mcpServers: [server] } }],
  } as never, message);
  const outcome = added.ok ? (added as { result: ManagementApplyResult }).result.outcomes[0] : undefined;
  if (outcome?.disposition !== 'applied') {
    return { outcome: 'refused', code: outcome?.code ?? 'not_applied', sentence: JSON.stringify(added).slice(0, 300) };
  }
  const tried = await f.slackTool('try_connection', { connectionId: CONNECTION_ID, key: auth.key, turnTriesLeft: 7 } as never, message);
  const tryCheck = tried.ok ? (tried as { result: TryConnectionResult }).result.check : undefined;
  const triedSaid = tryCheck
    ? `try_connection: ${tryCheck.kind}${'tools' in tryCheck ? `, ${tryCheck.toolsTotal} tools` : ''}`
    : `try_connection refused: ${(tried as { error: { message: string } }).error.message}`;
  const saved = await f.slackTool('save_connection_key', { connectionId: CONNECTION_ID, key: auth.key } as never, message);
  if (saved.ok) {
    const { check } = (saved as { result: SaveConnectionKeyResult }).result;
    const tools = 'tools' in check ? check.tools.join(', ') : '?';
    return { outcome: 'connected', code: check.kind, sentence: `(${triedSaid}. save_connection_key saved it and listed ${tools}.)` };
  }
  const { code, message: refusal } = (saved as { error: { code: string; message: string } }).error;
  // What was found, before the model's instruction for what to tell the person.
  const found = refusal.split(/ (?=Tell the person|Next step:)/)[0] ?? refusal;
  const reason = tryCheck && 'reason' in tryCheck ? tryCheck.reason?.code : undefined;
  return { outcome: 'refused', code: reason ?? code, sentence: `(${triedSaid}.) ${found}` };
}
