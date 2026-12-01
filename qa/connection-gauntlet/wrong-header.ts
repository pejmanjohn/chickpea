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
 * - admin: engine level, as everywhere in this runner. Admin's create form
 *   refuses a key its check rejects and keeps what the person typed, so the
 *   person fixes the header under Advanced and saves the same key. Its custom
 *   MCP form has no header field.
 */
import { resolveConnectionAccountSecret } from '../../src/config/connector-secrets.ts';
import { checkConnection } from '../../src/connections/connection-check.ts';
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
      return scenario.kind === 'api' ? adminForm(scenario, shapes) : {
        outcome: 'unsupported', code: '-',
        sentence: 'Admin\'s custom MCP form has no header field; only OAuth, Bearer token or None (assets/admin-ui/admin.js).',
      };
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
    // Next only: the MCP key's header (U4c's second PR adds it).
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

/**
 * Admin's create form, as its route checks a typed key (src/admin/routes.ts):
 * a key its check rejects is refused, and the form keeps what the person typed.
 */
async function adminForm(scenario: ApiScenario, { key, header }: Shapes): Promise<Cell> {
  const check = (headerName: string, headerValuePrefix: string) => checkConnection({
    kind: 'api',
    connection: {
      allowedHosts: [TARGET_HOST], pathPrefixes: [scenario.prefix], headerName, headerValuePrefix, allowedMethods: ['GET', 'HEAD'],
      checkRequest: { method: 'GET', path: scenario.checkPath },
    },
    credential: key,
  }, { cloudflare: true });
  const guessed = await check('Authorization', 'Bearer ');
  if (guessed.kind !== 'key_rejected') {
    return { outcome: 'refused', code: guessed.kind, sentence: 'Admin\'s check did not refuse the guessed header.' };
  }
  const fixed = await check(header, '');
  return fixed.kind === 'ok'
    ? {
        outcome: 'connected', code: 'fixed_without_retyping',
        sentence: `Guess: "${TARGET_HOST} rejected this token. Check the token, and the token header and prefix under Advanced, then save again." Fix: the form keeps the same key; with ${header} under Advanced, Admin saves it.`,
      }
    : { outcome: 'refused', code: fixed.kind, sentence: 'The right header did not work either.' };
}
