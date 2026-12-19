/**
 * "Key revoked later": a key a door saved stops working when the service
 * revokes it. The row then drives what turns do with the 401s: a burst of
 * three failing calls through the runtime's own request (connection_request
 * for an API, the MCP request with the saved key for MCP), each reporting to
 * the connection health check with this fixture's stores, the real confirming
 * check over the target, and a captured DM in place of Slack. Record mode
 * first, then act, then a new key saved where Admin saves one.
 */
import { resolveConnectionAccountSecret } from '../../src/config/connector-secrets.ts';
import { buildMcpRequestHeaders } from '../../src/config/mcp-secrets.ts';
import { resolveConnectionAccountMcpSecrets } from '../../src/config/profile-mcp.ts';
import type { ConnectionAccount } from '../../src/config/types.ts';
import { buildConnectionAccess } from '../../src/connections/access.ts';
import {
  CredentialRejectionMonitor,
  KEY_REJECTED_EVENT,
  demotedNote,
  type ConnectionHealthDependencies,
  type ConnectionHealthMode,
  type KeyRejectedMessage,
} from '../../src/connections/connection-health.ts';
import { createConnectionRequestTool } from '../../src/connections/request-tool.ts';
import { projectEffectiveMcpConnections } from '../../src/connections/runtime.ts';
import { ConnectionAccountService } from '../../src/connections/store.ts';
import { testManagedConnection } from '../../src/management/discovery.ts';
import type { Cell, DoorContext } from './doors.ts';
import { AGENT_ID, CHICKPEA_ORIGIN, TARGET_ORIGIN, discoverOnWorkers, workersGuardedFetch } from './harness.ts';
import type { ApiScenario, McpScenario } from './scenarios.ts';
import { GAUNTLET } from './target/credentials.ts';

const SCHEDULE_ID = 'schedule_gauntlet_revoked';
const BURST = 3;

interface Turn {
  status: number | undefined;
  /** What the turn read after Chickpea acted. */
  note?: string;
}

interface Run {
  turns: Turn[];
  events: Array<Record<string, unknown>>;
  dms: KeyRejectedMessage[];
}

export async function revokedLater(scenario: McpScenario | ApiScenario, context: DoorContext, name: string): Promise<Cell> {
  const { f } = context;
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === name);
  if (!account) return { outcome: 'refused', code: 'no_account', sentence: 'The door said connected but stored no connection.' };
  const actor = { workspaceId: f.workspaceId, actorMembershipId: f.owner.membership.id };
  await f.config.putAgentScheduleReference({
    scheduleId: SCHEDULE_ID, agentId: AGENT_ID, workspaceId: f.workspaceId, channelId: 'C_GAUNTLET',
    destinationKind: 'channel', destinationBindingDigest: null,
    createdByMembershipId: actor.actorMembershipId, runsAsMembershipId: actor.actorMembershipId,
    authorityReceiptId: 'authority_gauntlet_revoked', requiredConnectionAccountIds: [account.id], state: 'active',
  }, undefined, 'system');
  // The confirming check runs as the runtime's does, with no path; the person's own read proves the new key.
  const check = (path?: string) => testManagedConnection({
    agentId: AGENT_ID, connectionId: account.id, actor, failedRenewal: 'retire', config: f.config, identity: f.identity, settings: f.settings,
    connectionCheck: { cloudflare: true }, createGuardedFetch: workersGuardedFetch, ...(path ? { path } : {}),
  });
  const state = async () => ({
    lifecycle: (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === account.id)?.lifecycle,
    schedule: (await f.config.getAgentScheduleReference(SCHEDULE_ID))?.state,
  });

  const burst = async (mode: ConnectionHealthMode): Promise<Run> => {
    const run: Run = { turns: [], events: [], dms: [] };
    const dependencies: ConnectionHealthDependencies = {
      config: f.config,
      identity: f.identity,
      mode,
      now: () => 1_800_000_000_000,
      check: () => check(),
      sendDm: async (_workspaceId, _slackUserId, message) => {
        run.dms.push(message);
        return true;
      },
      connectionsUrl: async (agentId) => `${CHICKPEA_ORIGIN}/admin/agents/${agentId}?tab=connections`,
      log: (event) => run.events.push(event),
    };
    const monitor = new CredentialRejectionMonitor();
    const report = async (connectionAccountId: string) => {
      const outcome = await monitor.report({ ...actor, agentId: AGENT_ID, connectionAccountId }, async () => dependencies);
      return outcome.kind === 'demoted' ? demotedNote(outcome, actor.actorMembershipId) : undefined;
    };
    const current = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === account.id)!;
    run.turns = await Promise.all(Array.from({ length: BURST }, () => turn(scenario, context, current, report)));
    return run;
  };

  await context.setKeyRevoked(true);
  try {
    const recorded = await burst('record');
    const afterRecord = await state();
    const rejected = recorded.events.filter(({ event }) => event === KEY_REJECTED_EVENT);
    if (recorded.turns.some(({ status }) => status !== 401)) {
      return { outcome: 'refused', code: 'not_rejected', sentence: `A turn after the revoke got ${recorded.turns.map(({ status }) => status).join(', ')}, not 401.` };
    }
    if (rejected.length !== 1 || rejected[0]!.action !== 'would_demote' || afterRecord.lifecycle !== 'ready' ||
        afterRecord.schedule !== 'active' || recorded.dms.length > 0 || recorded.turns.some(({ note }) => note)) {
      return { outcome: 'refused', code: 'record_acted', sentence: `Record mode logged ${rejected.length} rejections and left the connection ${afterRecord.lifecycle}, the schedule ${afterRecord.schedule}.` };
    }

    const acted = await burst('act');
    const afterAct = await state();
    const note = acted.turns.find(({ note: read }) => read)?.note;
    if (afterAct.lifecycle !== 'needs_attention' || afterAct.schedule !== 'needs_attention') {
      return { outcome: 'connected', code: 'not_demoted', sentence: `Act mode left the connection ${afterAct.lifecycle} and the schedule ${afterAct.schedule}.` };
    }
    if (acted.dms.length !== 1 || !note || acted.turns.some(({ note: read }) => read !== note)) {
      return { outcome: 'connected', code: `dms_${acted.dms.length}`, sentence: `Act mode sent ${acted.dms.length} DMs for ${BURST} failing calls.` };
    }

    const service = new ConnectionAccountService({ config: f.config, settings: f.settings });
    const demoted = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === account.id)!;
    await service.setCredentialForAgent({
      principal: f.ownerPrincipal, agentId: AGENT_ID, connectionAccountId: account.id,
      expectedRevision: demoted.revision, credential: GAUNTLET.rotatedKey,
    });
    const afterKey = await state();
    const rechecked = await check(scenario.kind === 'api' ? scenario.checkPath : undefined);
    const recovered = afterKey.lifecycle === 'ready' && afterKey.schedule === 'active' && rechecked.kind === 'ok';
    return {
      outcome: 'connected',
      code: recovered ? 'demoted_then_recovered' : 'not_recovered',
      sentence: `Record: one check for ${BURST} failing calls, logged would_demote, nothing changed. ` +
        `Act: one DM: "${acted.dms[0]!.text}" The turn read: "${note}" ` +
        `New key: the connection is ${afterKey.lifecycle}, the schedule ${afterKey.schedule}, and its check ${rechecked.kind}.`,
    };
  } finally {
    await context.setKeyRevoked(false);
  }
}

/** One turn's request with the connection's saved key, as the runtime sends it. */
async function turn(
  scenario: McpScenario | ApiScenario,
  { f }: DoorContext,
  account: ConnectionAccount,
  report: (connectionAccountId: string) => Promise<string | undefined>,
): Promise<Turn> {
  const secret = await resolveConnectionAccountSecret({ secretRefId: account.secretRefId }, undefined, f.settings);
  if (!secret) throw new Error('gauntlet: the saved key is missing');
  if (scenario.kind === 'api') {
    if (account.policy.kind !== 'api') throw new Error('gauntlet: not an API connection');
    const { policy } = account;
    const tool = createConnectionRequestTool({
      agentId: AGENT_ID,
      resolveAccess: async () => buildConnectionAccess([{
        policy: { id: account.id, displayName: account.label, headerName: policy.headerName },
        connectors: [{
          allowedHosts: policy.allowedHosts, pathPrefixes: policy.pathPrefixes, headerName: policy.headerName,
          headerValue: (policy.headerValuePrefix ?? '') + secret, allowedMethods: policy.allowedMethods,
        }],
      }], { cloudflare: true, timeoutMs: 60_000 }),
      log: () => undefined,
      onCredentialRejected: report,
    });
    const result = await (tool.run as (context: unknown) => Promise<{ output: Record<string, unknown> }>)({
      data: { url: TARGET_ORIGIN + scenario.checkPath },
      toolCallId: 'gauntlet_revoked',
      log: { info() {}, warn() {}, error() {} },
    });
    const note = result.output.connectionHealth;
    return { status: Number(result.output.status), ...(typeof note === 'string' ? { note } : {}) };
  }
  const binding = (await f.config.listAgentConnectionBindings(AGENT_ID)).find(({ connectionAccountId }) => connectionAccountId === account.id)!;
  if (account.policy.kind !== 'mcp') throw new Error('gauntlet: not an MCP connection');
  const [server] = projectEffectiveMcpConnections([{ account, binding, policy: account.policy, scope: 'team' }]);
  const headers = buildMcpRequestHeaders(server!.authMode, await resolveConnectionAccountMcpSecrets(server!, async () => secret));
  try {
    await discoverOnWorkers({ id: account.id, url: server!.url, transport: server!.transport, headers });
    return { status: 200 };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const status = typeof code === 'number' ? code : undefined;
    const note = status === 401 ? await report(account.id) : undefined;
    return { status, ...(note ? { note } : {}) };
  }
}
