/**
 * "Wrong header guess, fixed without re-typing": the key goes in x-api-key,
 * but the door first sends it as Authorization: Bearer, as an agent that
 * guessed would. The person types the key once. The door then fixes the
 * header, and the row passes only if the connection works with that same
 * key, nothing typed again.
 *
 * - mcp: connect_service with the guess, the setup page (the key is saved
 *   unused), then update_connection with the right header.
 * - slack: the connection added with the guess, Slack's Add key form (the
 *   key is saved unused), then apply_workspace_changes with the right header.
 * - admin: Admin's own routes. An API's create saves the key unused, then
 *   Edit connection fixes the header. An MCP server's Test connection fails
 *   with the guess, and the form keeps the key while the person picks "Key in
 *   a header", tests again and saves.
 */
import { resolveConnectionAccountSecret } from '../../src/config/connector-secrets.ts';
import type { ManagementApiConnection, ManagementMcpConnection } from '../../src/management/agent-connections.ts';
import type { ManagementApplyResult } from '../../src/management/types.ts';
import type { Cell, DoorContext } from './doors.ts';
import { AGENT_ID, TARGET_HOST, TARGET_ORIGIN, useSetupLink, type DoorFixture } from './harness.ts';
import type { ApiScenario, Door, McpScenario } from './scenarios.ts';

const CONNECTION_ID = 'gauntlet';

/** The key, how the door first sent it, and how the scenario says it goes. */
interface Shapes {
  key: string;
  header: string;
}

export async function wrongHeader(door: Door, scenario: McpScenario | ApiScenario, { f }: DoorContext, name: string): Promise<Cell> {
  const { auth } = scenario;
  if (auth.kind !== 'header') return { outcome: 'n/a', code: '-', sentence: 'The row needs a key in a named header.' };
  const shapes = { key: auth.key, header: auth.header };
  switch (door) {
    case 'admin':
      return scenario.kind === 'api' ? adminEdit(f, scenario, shapes, name) : adminMcpForm(f, scenario, shapes, name);
    case 'slack':
      return slackFix(f, scenario, shapes, name);
    case 'mcp':
      return mcpFix(f, scenario, shapes, name);
  }
}

/** The key typed once is the key saved, and the connection is ready with it. */
async function fixedWith(f: DoorFixture, name: string, key: string): Promise<{ ready: boolean; sameKey: boolean }> {
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === name);
  return {
    ready: account?.lifecycle === 'ready',
    sameKey: account !== undefined && await resolveConnectionAccountSecret(account, undefined, f.settings) === key,
  };
}

function verdict(fixed: { ready: boolean; sameKey: boolean }, guessed: string, fixedSaid: string): Cell {
  const sentence = `Guess: "${guessed}" Fix: "${fixedSaid}"`;
  if (fixed.ready && fixed.sameKey) return { outcome: 'connected', code: 'fixed_without_retyping', sentence };
  return fixed.sameKey
    ? { outcome: 'saved_pending', code: 'still_pending', sentence }
    : { outcome: 'refused', code: 'key_lost', sentence };
}

async function mcpFix(f: DoorFixture, scenario: McpScenario | ApiScenario, { key, header }: Shapes, name: string): Promise<Cell> {
  const custom: Record<string, unknown> = scenario.kind === 'api'
    ? { kind: 'api', name, hosts: [TARGET_HOST], pathPrefixes: [scenario.prefix], methods: scenario.methods }
    : { kind: 'mcp', name, url: TARGET_ORIGIN + scenario.path };
  const version = async () => (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent?.version;
  const added = (await f.mcpTool('connect_service', {
    agentId: AGENT_ID, custom, ...(scenario.kind === 'api' ? { checkPath: scenario.checkPath } : {}),
    version: await version(), idempotencyKey: 'gauntlet-guess',
  })).structuredContent;
  const link = (added?.setup as { url?: string } | undefined)?.url;
  if (!link) return { outcome: 'refused', code: 'no_setup_link', sentence: JSON.stringify(added).slice(0, 300) };
  const setupId = decodeURIComponent(new URL(link).pathname.split('/')[2] ?? '');
  const field = (await f.management.getSetup(setupId))?.target.formFields?.[0] ?? 'credential';
  const page = await useSetupLink(f, link, { [field]: key });
  const connectionId = ((await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent?.connections as
    Array<{ connectionId: string; name: string }> | undefined)?.find((row) => row.name === name)?.connectionId;
  const changes = scenario.kind === 'api'
    ? { headerName: header, headerValuePrefix: '' }
    // Next only: an MCP server's key header.
    : { mcpKeyHeader: header };
  const result = await f.mcpTool('update_connection', {
    agentId: AGENT_ID, connectionId, version: await version(), changes, idempotencyKey: 'gauntlet-fix',
  });
  const said = result.isError
    ? String((result.structuredContent?.error as { message?: string } | undefined)?.message ?? result.content.map(({ text }) => text).join(' '))
    : [result.structuredContent?.summary, ...((result.structuredContent?.warnings as string[] | undefined) ?? [])].join(' ');
  return verdict(await fixedWith(f, name, key), page.sentence, said);
}

async function slackFix(f: DoorFixture, scenario: McpScenario | ApiScenario, { key, header }: Shapes, name: string): Promise<Cell> {
  const guess: Record<string, unknown> = scenario.kind === 'api'
    ? {
        apiConnections: [{
          id: CONNECTION_ID, displayName: name, allowedHosts: [TARGET_HOST], pathPrefixes: [scenario.prefix],
          headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: scenario.methods, enabled: true,
          authMode: 'credential',
        } satisfies ManagementApiConnection],
      }
    : {
        mcpServers: [{
          id: CONNECTION_ID, displayName: name, url: TARGET_ORIGIN + scenario.path, transport: scenario.transport,
          authMode: 'bearer', headerNames: [], enabled: true, allowedTools: [],
        } satisfies ManagementMcpConnection],
      };
  const added = await slackEdit(f, guess, `connect ${name} at ${TARGET_ORIGIN}`);
  if (added) return added;
  const setup = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: 'gauntlet-guess-setup',
    operations: [{
      itemId: 'setup', kind: 'request_setup',
      target: scenario.kind === 'api'
        ? { kind: 'api_connection', agentId: AGENT_ID, connectionId: CONNECTION_ID, path: scenario.checkPath }
        : { kind: 'mcp_connection', agentId: AGENT_ID, connectionId: CONNECTION_ID },
    }],
  } as never, 'set it up');
  const setupId = setup.ok ? (setup as { result: ManagementApplyResult }).result.outcomes[0]?.setupOperationId : undefined;
  if (!setupId) return { outcome: 'refused', code: 'no_setup', sentence: JSON.stringify(setup).slice(0, 300) };
  const typed = await f.slackFormKey(setupId, key);
  const guessed = `(Add key form: ${typed.kind}${'reason' in typed ? `, ${typed.reason.code}` : ''}.)`;
  const snapshot = await f.service.inspectWorkspace(f.slackContext('fix the header'));
  const agent = snapshot.agents.find(({ id }) => id === AGENT_ID)!;
  const patch = scenario.kind === 'api'
    ? { apiConnections: agent.apiConnections.map((api) => api.id === CONNECTION_ID ? { ...api, headerName: header, headerValuePrefix: '' } : api) }
    : { mcpServers: agent.mcpServers.map((mcp) => mcp.id === CONNECTION_ID ? { ...mcp, authMode: 'none' as const, headerNames: [header] } : mcp) };
  const refused = await slackEdit(f, patch, `the key goes in ${header}, fix it`);
  const fixed = await fixedWith(f, name, key);
  return verdict(fixed, guessed, refused ? refused.sentence : `(apply_workspace_changes: ${fixed.ready ? 'the saved key works with these settings' : 'saved'}.)`);
}

/** One Slack edit, approved if Slack holds it; a cell only when it stops there. */
async function slackEdit(f: DoorFixture, patch: Record<string, unknown>, message: string): Promise<Cell | undefined> {
  const agent = await f.config.getAgent(AGENT_ID);
  const result = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `gauntlet-edit-${agent.revision}`,
    operations: [{ itemId: 'edit', kind: 'update_agent', agentId: AGENT_ID, expectedRevision: agent.revision, patch }],
  } as never, message);
  if (!result.ok) {
    const error = (result as { error: { code: string; message: string } }).error;
    return { outcome: 'refused', code: error.code, sentence: error.message };
  }
  const applied = (result as { result: ManagementApplyResult }).result;
  const held = applied.outcomes.find((outcome) => outcome.disposition === 'confirmation_required');
  if (held?.proposalId) {
    await f.slackApprove(held.proposalId);
    return undefined;
  }
  const failed = applied.outcomes.find((outcome) => outcome.disposition !== 'applied');
  return failed
    ? { outcome: 'refused', code: failed.code ?? failed.disposition, sentence: failed.warning ?? failed.instruction ?? failed.disposition }
    : undefined;
}

/** Admin's custom API create with the guess, then Edit connection with the right header. */
async function adminEdit(f: DoorFixture, scenario: ApiScenario, { key, header }: Shapes, name: string): Promise<Cell> {
  const scope = { allowedHosts: [TARGET_HOST], pathPrefixes: [scenario.prefix], allowedMethods: ['GET', 'HEAD'] };
  const created = await f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections`, {
    workspaceId: f.workspaceId, ownerKind: 'team', providerId: CONNECTION_ID, label: name, allowedCapabilities: [],
    credential: key, checkPath: scenario.checkPath,
    api: {
      id: CONNECTION_ID, displayName: name, ...scope, headerName: 'Authorization', headerValuePrefix: 'Bearer ',
      enabled: true, authMode: 'credential',
    },
  });
  const pending = created.body.keyNotInUse as { message: string } | undefined;
  const account = created.body.account as { id: string; revision: number } | undefined;
  if (!pending || !account) return { outcome: 'refused', code: String(created.status), sentence: 'Admin\'s create didn\'t keep the guessed key unused.' };
  const edited = await f.admin('PUT', `/admin/api/agents/${AGENT_ID}/connections/${account.id}/settings`, {
    expectedRevision: account.revision, label: name, api: { ...scope, headerName: header, headerValuePrefix: '' },
  });
  // The notice Admin's page shows after Edit connection (assets/admin-ui/admin.js saveConnectionSettings).
  const said = edited.status !== 200 ? String(edited.body.message ?? edited.status)
    : edited.body.keyCheck === 'works' ? `${name} is saved, and its key works with these settings.`
    : `${name} is saved, but Chickpea couldn't confirm its key with these settings. ${String(edited.body.message ?? '')}`.trim();
  return verdict(await fixedWith(f, name, key), pending.message, said);
}

/** Admin's custom MCP form: Test connection with a bearer guess, then with the key in its header; the form keeps the key. */
async function adminMcpForm(f: DoorFixture, scenario: McpScenario, { key, header }: Shapes, name: string): Promise<Cell> {
  const url = TARGET_ORIGIN + scenario.path;
  const test = (headers: Record<string, string>) => f.admin('POST', `/admin/api/agents/${AGENT_ID}/mcp/test`, {
    id: CONNECTION_ID, url, transport: scenario.transport, ...headers.authorization
      ? { authMode: 'bearer', bearerToken: key }
      : { authMode: 'none', headerNames: [header], headers },
  });
  const guessed = await test({ authorization: `Bearer ${key}` });
  if (guessed.body.ok === true) return { outcome: 'refused', code: 'guess_worked', sentence: 'The server took the guessed header.' };
  const fixed = await test({ [header]: key });
  if (fixed.body.ok !== true) return { outcome: 'refused', code: String(fixed.body.code), sentence: String(fixed.body.message) };
  const tools = (fixed.body.tools as Array<{ name: string }>).map(({ name: tool }) => ({ name: tool }));
  const created = await f.admin('POST', `/admin/api/agents/${AGENT_ID}/connections`, {
    workspaceId: f.workspaceId, ownerKind: 'team', providerId: CONNECTION_ID, label: name, allowedCapabilities: [], credential: key,
    mcp: {
      id: CONNECTION_ID, displayName: name, url, transport: scenario.transport, authMode: 'none', headerNames: [header],
      credentialHeaderName: header, enabled: true, lifecycleStatus: 'pending', statusText: '',
      discoveredTools: tools, allowedTools: tools.map(({ name: tool }) => tool),
    },
  });
  return verdict(await fixedWith(f, name, key), String(guessed.body.message),
    created.status === 201 ? `(The form keeps the same key; with Key in a header, ${header}, Admin tests and saves it.)` : String(created.body.message));
}
