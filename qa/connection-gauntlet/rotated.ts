/**
 * "Key replaced while it works": a connection a door saved with `key` gets a
 * new key from the same door. First a key the service refuses (403, a key
 * that lacks a scope), which must change nothing: the old key is still saved
 * and still answers, and a schedule that needs the connection stays active.
 * Then a working key, which must replace the old one in place, with the
 * schedule still active.
 *
 * - slack: an API key pasted in chat (`save_connection_key`, the key typed
 *   alone), an MCP key through `request_setup`'s Replace key form, or, for a
 *   `rotated_in_chat` row, pasted in chat too.
 * - mcp: `reconnect_service`, then its setup link.
 * - admin: engine level, as everywhere in this runner. The connection is
 *   stored as Admin's create route stores it (an API's check is a GET of the
 *   URL its form took), then Admin's Replace key runs (src/admin/connection-key-replacement.ts).
 */
import { CURRENT_KEY_KEPT, replaceConnectionKey } from '../../src/admin/connection-key-replacement.ts';
import { resolveConnectionAccountSecret } from '../../src/config/connector-secrets.ts';
import type { ConnectionAccountPolicy } from '../../src/config/types.ts';
import { connectionCheckUrl } from '../../src/connections/connection-check.ts';
import { ConnectionAccountService } from '../../src/connections/store.ts';
import { testManagedConnection } from '../../src/management/discovery.ts';
import type { WorkspaceManagementToolResult } from '../../src/management/tool-adapter.ts';
import type { ManagementApplyResult } from '../../src/management/types.ts';
import type { Cell, DoorContext } from './doors.ts';
import { AGENT_ID, TARGET_HOST, TARGET_ORIGIN, discoverOnWorkers, useSetupLink, workersGuardedFetch, type DoorFixture } from './harness.ts';
import type { ApiScenario, Door, McpScenario } from './scenarios.ts';
import { GAUNTLET } from './target/credentials.ts';

const SCHEDULE_ID = 'schedule_gauntlet_rotated';

/** One rotation attempt as the door reports it. */
interface Attempt {
  replaced: boolean;
  /** What the person (or, at the MCP door, the coding agent) is told. */
  sentence: string;
}

type Rotate = (key: string) => Promise<Attempt>;

export async function rotated(door: Door, scenario: McpScenario | ApiScenario, context: DoorContext, name: string): Promise<Cell> {
  const { f } = context;
  if (door === 'admin') await storeAsAdmin(f, scenario, name);
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === name);
  if (!account) return { outcome: 'refused', code: 'no_account', sentence: 'The door said connected but stored no connection.' };
  const actor = { workspaceId: f.workspaceId, actorMembershipId: f.owner.membership.id };
  await f.config.putAgentScheduleReference({
    scheduleId: SCHEDULE_ID, agentId: AGENT_ID, workspaceId: f.workspaceId, channelId: 'C_GAUNTLET',
    destinationKind: 'channel', destinationBindingDigest: null,
    createdByMembershipId: actor.actorMembershipId, runsAsMembershipId: actor.actorMembershipId,
    authorityReceiptId: 'authority_gauntlet_rotated', requiredConnectionAccountIds: [account.id], state: 'active',
  });
  const state = async () => {
    const current = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === account.id);
    const check = await testManagedConnection({
      agentId: AGENT_ID, connectionId: account.id, actor, failedRenewal: 'report', config: f.config, identity: f.identity, settings: f.settings,
      connectionCheck: { cloudflare: true }, createGuardedFetch: workersGuardedFetch,
      ...(scenario.kind === 'api' ? { path: scenario.checkPath } : {}),
    }).catch(() => undefined);
    return {
      key: current ? await resolveConnectionAccountSecret(current, undefined, f.settings) : undefined,
      lifecycle: current?.lifecycle,
      schedule: (await f.config.getAgentScheduleReference(SCHEDULE_ID))?.state,
      answers: check?.kind === 'ok',
    };
  };
  const rotate = rotationAt(door, scenario, context, name, account.id);
  if ('outcome' in rotate) return rotate;

  const failing = await rotate(GAUNTLET.limitedKey);
  const kept = await state();
  if (failing.replaced || kept.key !== GAUNTLET.key) {
    return { outcome: 'connected', code: 'old_key_lost', sentence: `A key the service refused replaced the working one. ${failing.sentence}` };
  }
  if (kept.lifecycle !== 'ready' || kept.schedule !== 'active' || !kept.answers) {
    return {
      outcome: 'connected', code: 'old_key_broken',
      sentence: `After a refused key the connection is ${kept.lifecycle}, its schedule ${kept.schedule}, and the old key ${kept.answers ? 'answers' : 'no longer answers'}.`,
    };
  }
  const working = await rotate(GAUNTLET.rotatedKey);
  const after = await state();
  if (!working.replaced || after.key !== GAUNTLET.rotatedKey) {
    return { outcome: 'refused', code: 'not_rotated', sentence: `Refused key: "${failing.sentence}" Working key: "${working.sentence}"` };
  }
  return {
    outcome: 'connected',
    code: after.lifecycle === 'ready' && after.schedule === 'active' && after.answers ? 'rotated_in_place' : 'rotated_but_broken',
    sentence: `Refused key: "${failing.sentence}" The old key still answers and the schedule stayed active. ` +
      `Working key: "${working.sentence}" The connection is ${after.lifecycle}, the schedule ${after.schedule}, and the new key ${after.answers ? 'answers' : 'does not answer'}.`,
  };
}

function rotationAt(
  door: Door,
  scenario: McpScenario | ApiScenario,
  { f }: DoorContext,
  name: string,
  accountId: string,
): Rotate | Cell {
  switch (door) {
    case 'slack':
      return scenario.kind === 'api' || scenario.inspect === 'rotated_in_chat' ? slackPasted(f, scenario) : slackForm(f);
    case 'mcp':
      return mcpReconnect(f, name);
    case 'admin':
      return adminReplace(f, accountId, scenario.kind === 'api' ? scenario.checkPath : undefined);
  }
}

/** The person pastes the new key alone in chat; the Agent saves it with the read path an API already uses. */
function slackPasted(f: DoorFixture, scenario: McpScenario | ApiScenario): Rotate {
  return async (key) => {
    const result = await f.slackTool('save_connection_key', {
      connectionId: 'gauntlet', key, ...(scenario.kind === 'api' ? { path: scenario.checkPath } : {}),
    }, `I rotated the key, the new one is ${key}`);
    return result.ok
      ? { replaced: true, sentence: '(save_connection_key replaced it.)' }
      : { replaced: false, sentence: refusalText(result) };
  };
}

/** request_setup on the working connection, then the Replace key form. */
function slackForm(f: DoorFixture): Rotate {
  return async (key) => {
    const result: WorkspaceManagementToolResult = await f.slackTool('apply_workspace_changes', {
      idempotencyKey: `gauntlet-rotate-${key}`,
      operations: [{ itemId: 'setup', kind: 'request_setup', target: { kind: 'mcp_connection', agentId: AGENT_ID, connectionId: 'gauntlet' } }],
    } as never, 'here is a new key for it');
    const outcome = result.ok ? (result as { result: ManagementApplyResult }).result.outcomes[0] : undefined;
    if (!outcome?.setupOperationId) {
      return { replaced: false, sentence: `request_setup: ${outcome?.code ?? 'no setup'}: ${outcome?.instruction ?? JSON.stringify(result).slice(0, 200)}` };
    }
    const saved = await f.slackFormKey(outcome.setupOperationId, key);
    if (saved.kind === 'saved') return { replaced: true, sentence: '(Replace key form: replaced.)' };
    // What the card says (src/slack/ui/key-card.ts): the check's reason, then whether the current key stays.
    const found = 'reason' in saved ? `${saved.reason.summary} It wasn't saved.` : `not saved, ${saved.kind}.`;
    const kept = 'kept' in saved && saved.kept ? ' The current key is still in use.' : '';
    return { replaced: false, sentence: `(Replace key form: ${found})${kept}` };
  };
}

/** reconnect_service, then its setup link with the new key. */
function mcpReconnect(f: DoorFixture, name: string): Rotate {
  return async (key) => {
    const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent;
    const connection = (agent?.connections as Array<{ connectionId: string; name: string }> | undefined)
      ?.find((row) => row.name === name);
    if (!connection) return { replaced: false, sentence: 'get_agent lists no such connection.' };
    const result = await f.mcpTool('reconnect_service', { agentId: AGENT_ID, connectionId: connection.connectionId });
    const link = (result.structuredContent?.setup as { url?: string } | undefined)?.url;
    if (result.isError || !link) return { replaced: false, sentence: `reconnect_service gave no link: ${result.content.map(({ text }) => text).join(' ')}` };
    const setupId = decodeURIComponent(new URL(link).pathname.split('/')[2] ?? '');
    const field = (await f.management.getSetup(setupId))?.target.formFields?.[0] ?? 'credential';
    const page = await useSetupLink(f, link, { [field]: key });
    return { replaced: page.kind === 'saved', sentence: page.sentence };
  };
}

/**
 * Admin's Replace key, as its credential route calls it. Once a check lands
 * where the API has nothing, Admin's editor asks for an address to check, and
 * the person names the read they know (assets/admin-ui/admin.js).
 */
function adminReplace(f: DoorFixture, accountId: string, readPath: string | undefined): Rotate {
  return async (key) => {
    const replace = async (checkPath?: string) => {
      const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === accountId)!;
      const binding = (await f.config.listAgentConnectionBindings(AGENT_ID)).find(({ connectionAccountId }) => connectionAccountId === accountId)!;
      return replaceConnectionKey({
        stores: { config: f.config, settings: f.settings },
        account, binding, credential: key, ...(checkPath ? { checkPath } : {}),
        connectionCheck: { cloudflare: true }, discoverMcp: discoverOnWorkers,
      });
    };
    const said = (result: Awaited<ReturnType<typeof replace>>) => result.replaced
      ? '(Admin replaced it.)'
      // As the credential route words a refusal (src/admin/routes.ts).
      : `${result.reason.summary} ${CURRENT_KEY_KEPT}`;
    const first = await replace();
    if (first.replaced || first.reason.code !== 'path_not_found' || !readPath) {
      return { replaced: first.replaced, sentence: said(first) };
    }
    const named = await replace(readPath);
    return { replaced: named.replaced, sentence: `${said(first)} Address to check ${readPath}: ${said(named)}` };
  };
}

/** The working connection as Admin's create route stores it, with `key`. */
async function storeAsAdmin(f: DoorFixture, scenario: McpScenario | ApiScenario, name: string): Promise<void> {
  let policy: ConnectionAccountPolicy;
  if (scenario.kind === 'api') {
    const api = {
      kind: 'api' as const, allowedHosts: [TARGET_HOST], pathPrefixes: [scenario.prefix],
      headerName: 'Authorization', headerValuePrefix: 'Bearer ', allowedMethods: ['GET', 'HEAD'], authMode: 'credential' as const,
    };
    // src/admin/routes.ts: a GET of the URL the form took is a custom API's check.
    policy = { ...api, checkRequest: { method: 'GET', path: new URL(connectionCheckUrl(api)!).pathname } };
  } else {
    const { tools } = await discoverOnWorkers({
      id: 'gauntlet', url: TARGET_ORIGIN + scenario.path, transport: scenario.transport,
      headers: { authorization: `Bearer ${GAUNTLET.key}` },
    });
    policy = {
      kind: 'mcp', url: TARGET_ORIGIN + scenario.path, transport: scenario.transport, authMode: 'bearer', headerNames: [],
      discoveredTools: tools, allowedTools: tools.map((tool) => tool.name),
    };
  }
  await new ConnectionAccountService({ config: f.config, settings: f.settings }).createForAgent({
    principal: f.ownerPrincipal, agentId: AGENT_ID, workspaceId: f.workspaceId, ownerKind: 'team',
    providerId: 'gauntlet', label: name, policy, credential: GAUNTLET.key, allowedCapabilities: [],
  });
}

function refusalText(result: WorkspaceManagementToolResult): string {
  const message = (result as { error?: { message?: string } }).error?.message ?? '';
  // The sentences up to the model's instruction: what was found, not what to tell the person.
  return message.split(/ (?=Tell the person|To check it)/)[0] ?? message;
}
