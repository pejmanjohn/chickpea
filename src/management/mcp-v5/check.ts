
import type { z } from 'zod';

import { browserCapabilityForTurn } from '../../browser/capability.ts';
import { getGithubConnection, type GithubConnection } from '../../config/github-app.ts';
import { MAX_MCP_TOOL_MATCHES, MAX_MCP_TOOLS } from '../../config/mcp-limits.ts';
import { isMetaAdsMcpConnection, metaAdsOfferedTools } from '../../config/meta-ads-policy.ts';
import { isProviderKeyId, PROVIDER_DISPLAY_NAMES } from '../../config/provider-key-ids.ts';
import {
  unplacedDmAccessOf,
  type ConnectionAccount,
  type ConnectionAttentionCode,
  type McpConnectionToolInfo,
} from '../../config/types.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../../connections/catalog/index.ts';
import type { ConnectionCheckOutcome } from '../../connections/connection-check.ts';
import type { ConnectionReason } from '../../connections/connection-reason.ts';
import { attentionOf, connectionReason } from '../../connections/health-view.ts';
import type { OrganizationRole } from '../../identity/types.ts';
import { isEventTriggerId } from '../../routines/ids.ts';
import { mayDmUnplacedAgent } from '../../slack/agent-access.ts';
import { ADMIN_PATH, adminOrigin, adminSettingsLinks, adminTeamLinks } from '../admin-links.ts';
import { agentConnections, type AgentConnectionEntry } from '../agent-connections.ts';
import { reviewedToolsView } from '../reviewed-tools.ts';
import { connectionWorkspaceIds, visibleConnectionAccountsOf } from '../service.ts';
import { ManagementError, type ManagementActorContext, type ManagementWorkspaceSnapshot } from '../types.ts';
import {
  readAgentRun,
  readingView,
  resolveAgentModel,
  seesChannel,
  type AgentAdmissionReading,
  type AgentRunReading,
  type AgentRunStores,
} from './agent-run.ts';
import { fail, type McpErrorFix } from './conventions.ts';
import {
  agentAvatar,
  agentVersion,
  connectionLabels,
  connectionRows,
  NOT_IN_SLACK,
  notInSlack,
  presenceProblem,
  repositoryProblems,
  requireAgent,
  scheduleHold,
  type FiveZeroDeps,
} from './reads.ts';
import type * as schemas from './schemas.ts';

type Output = z.infer<typeof schemas.checkAgentOutput>;
type Check = Output['checks'][number];
type TestOutput = z.infer<typeof schemas.testConnectionOutput>;
type ConnectionRow = ReturnType<typeof connectionRows>[number];
type ConnectionStatus = ConnectionRow['status'];
type ConnectionHealth = NonNullable<ConnectionRow['connectionHealth']>;
type SnapshotConnection = NonNullable<ManagementWorkspaceSnapshot['agents'][number]['connections']>[number];

/**
 * Every part of one Agent, checked the way Admin would, with a fix the
 * caller can act on for each failing part. No model call. The only requests
 * that leave Chickpea are the service's connection checks of the Agent's own
 * custom API and MCP connections. Each row's `plain` is what a card shows:
 * its detail without a status code, the service's own words or an ID.
 */
export async function checkAgent(
  deps: FiveZeroDeps,
  input: z.infer<typeof schemas.checkAgentInput>,
): Promise<Output> {
  const reading = await readAgentRun(deps, input);
  const groups = await Promise.all([
    connectionChecks(deps, reading),
    modelChecks(deps, reading),
    slackChecks(deps, reading),
    channelChecks(deps, reading),
    scheduleChecks(deps, reading),
    repositoryChecks(deps, reading),
    websiteLoginChecks(deps, reading),
    admissionChecks(deps, reading),
  ]);
  // A row whose detail is already Chickpea's own words shows it as it is.
  const checks = groups.flat().map((check) => check.plain === undefined ? { ...check, plain: check.detail } : check);
  const view = readingView(reading);
  return {
    ...view,
    agent: { ...view.agent, ...agentAvatar(deps, reading.agent) },
    healthy: !checks.some(({ status }) => status === 'failing'),
    checks,
  };
}

export function agentAdminFix(deps: FiveZeroDeps, reading: { agent: { id: string } }, label: string): McpErrorFix | undefined {
  const origin = adminOrigin(deps.baseUrl);
  return origin ? { label, url: `${origin}${ADMIN_PATH}/agents/${encodeURIComponent(reading.agent.id)}` } : undefined;
}

/**
 * A turned-off Agent's fix: turning it back on, through update_agent, which
 * the model proposes in the chat. Everyone a reading is for may do it: both
 * readings refuse an Agent the caller cannot edit, as get_agent does.
 */
export function turnOnFix(reading: Pick<AgentAdmissionReading, 'agent'>): McpErrorFix {
  return { label: 'Turn it back on', tool: 'update_agent', arguments: { agentId: reading.agent.id, on: true } };
}

function settingsFix(deps: FiveZeroDeps, reading: AgentAdmissionReading, section: 'providers' | 'github' | 'browser', label: string) {
  if (reading.actor.role === 'member') return undefined;
  const url = adminSettingsLinks(deps.baseUrl, section, reading.stores.env)?.admin;
  return url ? { label, url } : undefined;
}

function withFix(check: Omit<Check, 'fix'>, fix: McpErrorFix | undefined): Check {
  return fix ? { ...check, fix } : check;
}

/** A connection's reconnect link, through the 5.0 tool that hands it out. */
function reconnectFix(agentId: string, label: string, connectionId: string): McpErrorFix {
  return { label, tool: 'reconnect_service', arguments: { agentId, connectionId } };
}

/**
 * The fix for a connection that is off or waiting, as check_agent and
 * get_agent give it: reconnect_service's link when the caller may manage the
 * connection, else the Agent's page in Admin. A member's snapshot shows only
 * their own personal accounts; team ones are an Owner's or Admin's to rekey.
 */
function connectionFix(
  deps: FiveZeroDeps,
  agentId: string,
  role: OrganizationRole,
  row: Pick<ConnectionRow, 'connectionId' | 'name' | 'status'>,
  account: SnapshotConnection | undefined,
  stored: ConnectionAccount | undefined,
): McpErrorFix | undefined {
  const reconnect = account?.reconnect && reconnectFix(agentId, `Reconnect ${account.label}`, row.connectionId);
  if (row.status === 'needs_attention') return reconnect || agentAdminFix(deps, { agent: { id: agentId } }, 'Reconnect it in Admin');
  if (row.status !== 'waiting_for_setup') return undefined;
  if (stored?.policy.kind === 'managed' && stored.lifecycle === 'pending' &&
      (role !== 'member' || stored.ownerKind === 'member') &&
      MANAGED_CONNECTOR_CATALOG.connector(stored.policy.toolkit)?.resources?.some(({ required }) => required)) {
    return { label: 'Choose resources', tool: 'get_connection_access', arguments: { agentId, connectionId: stored.id } };
  }
  // A key or sign-in left unfinished gets reconnect_service's link, as a connection just added does.
  const mayReplaceKey = account !== undefined && (role !== 'member' || account.ownerKind === 'member');
  return reconnect || (mayReplaceKey ? reconnectFix(agentId, `Finish setting up ${row.name}`, row.connectionId)
    : agentAdminFix(deps, { agent: { id: agentId } }, 'Finish its setup in Admin'));
}

/** What Chickpea stored about one Agent's connections, as the caller may see them. */
interface HealthRecords {
  /** Each stored account, by the connectionId its row has and by its own id. */
  accounts: ReadonlyMap<string, ConnectionAccount>;
  /** How many of the Agent's schedules each account holds paused, by account id. */
  paused: ReadonlyMap<string, number>;
  /** Each MCP connection's account and its binding to the Agent, by connectionId. */
  mcp: ReadonlyMap<string, AgentConnectionEntry>;
}

const NO_RECORDS: HealthRecords = { accounts: new Map(), paused: new Map(), mcp: new Map() };

async function readHealthRecords(
  stores: Pick<AgentRunStores, 'config' | 'identity'>,
  actor: AgentRunReading['actor'],
  agentId: string,
): Promise<HealthRecords> {
  const workspaceIds = connectionWorkspaceIds(actor, await stores.identity.getOrganization());
  const [accounts, bindings, references] = await Promise.all([
    Promise.all(workspaceIds.map((id) => stores.config.listConnectionAccounts(id))).then((groups) => groups.flat()),
    stores.config.listAgentConnectionBindings(agentId),
    stores.config.listAgentScheduleReferences(agentId),
  ]);
  const byId = new Map<string, ConnectionAccount>(visibleConnectionAccountsOf(accounts, actor.membershipId));
  const lanes = agentConnections(accounts, bindings, actor.membershipId);
  for (const [connectionId, { account }] of [...lanes.mcp, ...lanes.api]) byId.set(connectionId, account);
  const paused = new Map<string, number>();
  for (const { scheduleId, state, connectionPauseAccountIds } of references) {
    if (state !== 'needs_attention' || isEventTriggerId(scheduleId)) continue;
    for (const id of connectionPauseAccountIds ?? []) paused.set(id, (paused.get(id) ?? 0) + 1);
  }
  return { accounts: byId, paused, mcp: lanes.mcp };
}

/** What fixes a connection, by why it is off or its saved key isn't in use. */
type Remedy = 'new_key' | 'sign_in' | 'switch_to_sign_in' | 'check_path' | 'check_again';

const ATTENTION_REMEDY: Readonly<Record<ConnectionAttentionCode, Remedy>> = {
  key_rejected: 'new_key',
  key_missing: 'new_key',
  needs_sign_in: 'switch_to_sign_in',
  sign_in_expired: 'sign_in',
  sign_in_app_changed: 'sign_in',
  sign_in_failed: 'sign_in',
  switched_to_sign_in: 'sign_in',
  oauth_client_rejected: 'sign_in',
  sign_in_not_renewable: 'sign_in',
};

/** A saved key that isn't in use, by its check's reason code. */
function pendingKeyRemedy(code: string, kind: ConnectionRow['kind']): Remedy {
  if (code === 'key_rejected' || code === 'not_permitted') return 'new_key';
  if (code === 'needs_sign_in') return 'switch_to_sign_in';
  return (code === 'path_not_found' || code === 'inconclusive') && kind === 'custom_api' ? 'check_path' : 'check_again';
}

const IN_ADMIN = 'on the Agent\'s Connections tab in Admin';

/** The next step for a remedy, through the fix the caller has: reconnect_service's link, or Admin. */
function remedyStep(remedy: Remedy, link: boolean, kind: ConnectionRow['kind']): string {
  switch (remedy) {
    case 'new_key':
      return link ? 'reconnect_service gives the person a link to save a working key.' : `Whoever manages it saves a working key ${IN_ADMIN}.`;
    case 'sign_in':
      return link ? 'reconnect_service gives the person a link to sign in again.' : `Whoever manages it signs in again ${IN_ADMIN}.`;
    case 'switch_to_sign_in':
      return link && kind === 'custom_mcp'
        ? 'Call update_connection with mcpAuth sign_in, which switches it to a sign-in in place, and send the person the link its result gives.'
        : `Whoever manages it chooses Sign in with OAuth ${IN_ADMIN}.`;
    case 'check_path':
      return link
        ? 'Its saved key was not checked at a read endpoint. update_connection with checkPath set to one, such as a list endpoint, checks it there and puts it in use once it works.'
        : `Its saved key was not checked at a read endpoint: whoever manages it names one ${IN_ADMIN}.`;
    case 'check_again':
      return link
        ? 'The check that would put its saved key in use got no clear answer. reconnect_service gives the person a link to try again.'
        : `The check that would put its saved key in use got no clear answer: whoever manages it tries again ${IN_ADMIN}.`;
  }
}

/** Why a stored connection isn't working, when Chickpea recorded why, with the step that fixes it. */
function recordedReason(
  account: ConnectionAccount,
  kind: ConnectionRow['kind'],
  fix: McpErrorFix | undefined,
): { reason: NonNullable<ConnectionHealth['reason']>; since: number } | undefined {
  const found = connectionReason(account);
  const attention = found?.from === 'attention' ? attentionOf(account) : undefined;
  const code = attention?.code ?? (account.policy.kind === 'managed' ? undefined : account.policy.pendingKey?.code);
  if (!found || code === undefined) return undefined;
  return {
    reason: {
      code,
      summary: found.summary,
      evidence: attention?.status === undefined ? {} : { status: attention.status },
      nextStep: remedyStep(attention ? ATTENTION_REMEDY[attention.code] : pendingKeyRemedy(code, kind), fix !== undefined && 'tool' in fix, kind),
    },
    since: found.since,
  };
}

/**
 * get_agent's connectionHealth for one row: why it is off or its saved key
 * isn't in use, and since when; the schedules that wait on it; when its MCP
 * tools were last listed; and its fix. Undefined when there is nothing to say.
 */
function connectionHealth(
  deps: FiveZeroDeps,
  agentId: string,
  role: OrganizationRole,
  row: ConnectionRow,
  snapshotAccount: SnapshotConnection | undefined,
  records: HealthRecords,
): ConnectionHealth | undefined {
  const stored = records.accounts.get(row.connectionId);
  const fix = connectionFix(deps, agentId, role, row, snapshotAccount, stored);
  const recorded = stored && recordedReason(stored, row.kind, fix);
  const listed = stored?.policy.kind === 'mcp' ? stored.policy.toolsListed : undefined;
  const health: ConnectionHealth = {
    ...recorded ? { reason: recorded.reason, since: new Date(recorded.since).toISOString() } : {},
    ...stored?.lifecycle === 'needs_attention' ? { pausedSchedules: records.paused.get(stored.id) ?? 0 } : {},
    ...listed ? {
      toolsListedAt: new Date(listed.at).toISOString(),
      toolsOnServer: { total: listed.total, ...listed.more ? { more: true as const } : {} },
    } : {},
    ...fix ? { fix } : {},
  };
  return Object.keys(health).length > 0 ? health : undefined;
}

/**
 * get_agent's rows on next, each with its connectionHealth, and a reviewed
 * connector's with its reviewedTools: what the plugin may change through its
 * review.
 */
export async function withConnectionHealth(
  deps: FiveZeroDeps,
  context: ManagementActorContext,
  agent: ManagementWorkspaceSnapshot['agents'][number],
  rows: ConnectionRow[],
): Promise<ConnectionRow[]> {
  if (rows.length === 0) return rows;
  const reader = await deps.service.agentReader(context, agent.id).catch((error: unknown) => {
    if (error instanceof ManagementError) return undefined;
    throw error;
  });
  if (!reader) return rows;
  const records = await readHealthRecords(reader.stores, reader.actor, agent.id);
  const accounts = agent.connections ?? [];
  return rows.map((row) => {
    const account = accounts.find(({ id, providerId }) => id === row.connectionId || providerId === row.connectionId);
    const health = connectionHealth(deps, agent.id, reader.actor.role, row, account, records);
    const entry = row.kind === 'custom_api' ? undefined : records.mcp.get(row.connectionId);
    const reviewed = entry && reviewedToolsView(entry.account, entry.binding, Date.now());
    return { ...row, ...health ? { connectionHealth: health } : {}, ...reviewed ? { reviewedTools: reviewed } : {} };
  });
}

/** The schedules a connection holds paused, in a sentence; empty when none. */
function pausedSentence(count: number): string {
  if (count === 0) return '';
  return count === 1
    ? 'Chickpea paused one of the Agent\'s schedules that uses it; it resumes once the connection works again.'
    : `Chickpea paused ${count} of the Agent's schedules that use it; they resume once the connection works again.`;
}

/**
 * A connection row that is off or waiting, in the words of what Chickpea
 * recorded about it: why, the schedules it holds, and the next step. A card
 * shows only why. Without a record it reads as it always has.
 */
function storedRowText(
  row: ConnectionRow,
  stored: ConnectionAccount | undefined,
  records: HealthRecords,
  fix: McpErrorFix | undefined,
): Pick<Check, 'detail' | 'plain'> {
  const paused = row.status === 'needs_attention' && stored ? pausedSentence(records.paused.get(stored.id) ?? 0) : '';
  const recorded = stored && recordedReason(stored, row.kind, fix);
  if (fix && 'tool' in fix && fix.tool === 'get_connection_access') {
    return { detail: 'Choose which resources this Agent may use.', plain: 'Choose which resources this Agent may use.' };
  }
  const plain = recorded?.reason.summary ??
    (row.status === 'needs_attention' ? 'It needs to be reconnected.' : 'Its setup has not finished.');
  return { detail: [plain, paused, recorded?.reason.nextStep].filter(Boolean).join(' '), plain };
}

const CHECK_DETAIL: Readonly<Record<Exclude<ConnectionCheckOutcome['kind'], 'ok'>, [Check['status'], string]>> = {
  key_rejected: ['failing', 'The service rejected its saved key.'],
  not_permitted: ['failing', 'The saved key works but lacks permission.'],
  path_not_found: ['warning', 'The service answered, but the path Chickpea checks was not found.'],
  unreachable: ['failing', 'Chickpea could not reach the service.'],
  inconclusive: ['unknown', 'The check could not tell whether it works.'],
};

async function connectionChecks(deps: FiveZeroDeps, reading: AgentRunReading): Promise<Check[]> {
  const accounts = reading.snapshotAgent.connections ?? [];
  const accountFor = (id: string) => accounts.find((account) => account.id === id || account.providerId === id);
  const rows = connectionRows(reading.snapshotAgent);
  const unready = (status: ConnectionStatus) => status === 'needs_attention' || status === 'waiting_for_setup';
  const records = rows.some(({ status }) => unready(status))
    ? await readHealthRecords(reading.stores, reading.actor, reading.agent.id)
    : NO_RECORDS;
  return Promise.all(rows.map(async (row): Promise<Check> => {
    const base = { part: 'connection' as const, name: row.name, connectionId: row.connectionId };
    const account = accountFor(row.connectionId);
    const mayReplaceKey = account !== undefined && (reading.actor.role !== 'member' || account.ownerKind === 'member');
    if (row.status === 'off') return { ...base, status: 'ok', detail: 'Turned off for this Agent.' };
    if (unready(row.status)) {
      const fix = connectionFix(deps, reading.agent.id, reading.actor.role, row, account, records.accounts.get(row.connectionId));
      const text = storedRowText(row, records.accounts.get(row.connectionId), records, fix);
      return withFix({ ...base, status: row.status === 'needs_attention' ? 'failing' : 'warning', ...text }, fix);
    }
    // A catalog service gets its stored state only; no new call goes to it.
    if (row.kind === 'service') return { ...base, status: 'ok', detail: 'Connected.' };
    let outcome: ConnectionCheckOutcome;
    try {
      outcome = await deps.service.testConnection(reading.context, { agentId: reading.agent.id, connectionId: row.connectionId });
    } catch (error) {
      // Testing unavailable here, an ambiguous connectionId, or a connection that is gone: nothing was checked.
      if (error instanceof ManagementError) return { ...base, status: 'unknown', detail: error.message, plain: CHECK_DETAIL.inconclusive[1] };
      throw error;
    }
    if (outcome.kind === 'ok') {
      return 'tools' in outcome
        ? listingCheck(reading, base, row.custom?.allowedTools ?? [], outcome.tools, isMetaAdsMcpConnection({ url: row.custom?.url }), mayReplaceKey)
        : { ...base, status: 'ok', detail: `Answered with HTTP ${outcome.status}.`, plain: 'It answered.' };
    }
    const [status, summary] = CHECK_DETAIL[outcome.kind];
    const fix = (outcome.kind === 'key_rejected' || outcome.kind === 'not_permitted') && mayReplaceKey
      ? reconnectFix(reading.agent.id, 'Send a link to save a new key', row.connectionId)
      : undefined;
    if (outcome.reason) return withFix({ ...base, status, ...await reasonDetail(outcome.reason) }, fix);
    const detail = [summary, 'status' in outcome && outcome.status ? `HTTP ${outcome.status}.` : '', outcome.detail]
      .filter(Boolean).join(' ');
    return withFix({ ...base, status, detail, plain: summary }, fix);
  }));
}

/**
 * An MCP server's row from the tools it listed: which tools the Agent may use
 * it left out, when the listing read to the server's last page. Discovery
 * reads on until it keeps MAX_MCP_TOOLS, so a shorter listing is the whole
 * one; Meta Ads' is read to its end, and offers Chickpea's views of the tools
 * it lists. The row fails only when it lists none of them, since the Agent
 * then can't use the server; a tool left out stays allowed and works again
 * once the server lists it.
 */
function listingCheck(
  reading: AgentRunReading,
  base: Pick<Check, 'part' | 'name' | 'connectionId'>,
  allowed: readonly string[],
  tools: readonly McpConnectionToolInfo[],
  metaAds: boolean,
  mayManage: boolean,
): Check {
  const count = tools.length;
  const missing = unlistedAllowedTools(allowed, tools, metaAds);
  if (missing.length === 0) {
    const mayCall = allowed.length === count ? '' : `; this Agent may call ${allowed.length}`;
    return { ...base, status: 'ok', detail: `Answered and listed ${count} ${count === 1 ? 'tool' : 'tools'}${mayCall}.` };
  }
  const names = missing.join(', ');
  const lists = `Lists ${count} ${count === 1 ? 'tool' : 'tools'}`;
  if (missing.length < allowed.length) {
    return { ...base, status: 'ok', detail: `${lists}; ${names}, which this Agent may use, ${missing.length === 1 ? 'isn\'t' : 'aren\'t'} among them now.` };
  }
  return withFix({
    ...base,
    status: 'failing',
    detail: `${lists}; none of them is one this Agent may use (${names}), so it can't use ${base.name} now.`,
  }, mayManage ? chooseToolsFix(reading.agent.id) : undefined);
}

export function chooseToolsFix(agentId: string): McpErrorFix {
  return { label: 'Review available tools', tool: 'get_agent', arguments: { agentId } };
}

/**
 * The allowed tools a listing left out, when it read to the server's last
 * page: discovery reads on until it keeps MAX_MCP_TOOLS, so a shorter
 * listing is the whole one. Meta Ads' is read to its end, and offers
 * Chickpea's views of the tools it lists.
 */
function unlistedAllowedTools(allowed: readonly string[], tools: readonly McpConnectionToolInfo[], metaAds: boolean): string[] {
  const offered = metaAds ? metaAdsOfferedTools(tools) : tools;
  return metaAds || tools.length < MAX_MCP_TOOLS ? allowed.filter((name) => !offered.some((tool) => tool.name === name)) : [];
}

/**
 * A failed check's row from its reason: what was found and what to do, for
 * the model, with the service's own answer when an API gave one; for a card,
 * the finding alone, and how long to wait when the service is limiting
 * requests. The finding never carries a status code.
 */
async function reasonDetail(reason: ConnectionReason): Promise<Pick<Check, 'detail' | 'plain'>> {
  const { excerpt, retryAfterSeconds } = reason.evidence;
  const wait = reason.code === 'rate_limited'
    ? ` Wait ${(await import('../../connections/connection-reason.ts')).retryWait(retryAfterSeconds)}, then check again.`
    : '';
  return {
    detail: `${reason.summary} ${reason.nextStep}${excerpt ? ` Its answer began: ${excerpt}` : ''}`,
    plain: `${reason.summary}${wait}`,
  };
}

/**
 * One of an Agent's connections tested once with its saved key or sign-in, by
 * the same service call check_agent makes: an API connection sends its check
 * request (connection-check.ts), an MCP server lists its tools. It takes no
 * request from the caller and writes nothing; the only request that leaves
 * Chickpea goes to the connection's own hosts. A member's personal connection
 * is listed, and tested, for that member only. `toolSearch` reads on past the
 * tools discovery keeps and is matched in Chickpea, never sent.
 */
export async function testConnection(
  deps: FiveZeroDeps,
  input: z.infer<typeof schemas.testConnectionInput>,
): Promise<TestOutput> {
  const context = await deps.context();
  const agent = requireAgent(await deps.service.inspectWorkspace(context), input.agentId);
  const row = connectionRows(agent).find(({ connectionId }) => connectionId === input.connectionId);
  if (!row) {
    fail('not_found', `${agent.name} has no connection you can use with that connectionId.`, {
      nextStep: 'Call get_agent for its connectionIds. A teammate\'s personal connection is theirs to test.',
    });
  }
  const connection = { connectionId: row.connectionId, name: row.name, kind: row.kind };
  const untested = row.status === 'ready' ? undefined : UNTESTED[row.status];
  if (untested) {
    // Why Chickpea turned it off, or why its saved key isn't in use, when it recorded why.
    const [recorded] = row.status === 'off' ? [] : await withConnectionHealth(deps, context, agent, [row]);
    const reason = recorded?.connectionHealth?.reason;
    const nextStep = reason?.nextStep ?? untested.nextStep;
    return {
      connection,
      works: false,
      summary: reason ? `${reason.summary} Chickpea sent nothing.` : `${row.name} ${untested.why}, so Chickpea sent nothing.`,
      ...(nextStep ? { nextStep } : {}),
    };
  }
  if (input.toolSearch !== undefined && !agent.mcpServers.some(({ id }) => id === row.connectionId)) {
    fail('invalid_input', `${row.name} isn't an MCP server, so it has no tools to search. Chickpea sent nothing.`, {
      nextStep: 'Send toolSearch with a custom_mcp connectionId from get_agent.',
    });
  }
  // A turned-off connection is in neither lane, so only a provider's own sign-in reaches here.
  if (![...agent.apiConnections, ...agent.mcpServers].some(({ id }) => id === row.connectionId)) {
    fail('invalid_input', `${row.name} signs in through its provider, so Chickpea has no key of its own to test it with.`, {
      nextStep: UNCHECKED_NEXT_STEP,
    });
  }
  // A catalog API names no read endpoint, so a test would GET its bare prefix, where a working key can
  // answer 404 as well as a wrong one. check_agent reports it from storage, and so does this refusal.
  // One whose key was saved against a checkPath has a read endpoint, and is tested there.
  if (agent.apiConnections.some(({ id, presetId }) => id === row.connectionId && presetId !== undefined) &&
    !await hasStoredCheck(deps, context, agent.id, row.connectionId)) {
    fail('invalid_input', `${row.name} is a catalog service with no read endpoint for Chickpea to check its key at, so Chickpea sent nothing.`, {
      nextStep: UNCHECKED_NEXT_STEP,
    });
  }
  const outcome = await deps.service.testConnection(context, {
    agentId: agent.id,
    connectionId: row.connectionId,
    ...(input.toolSearch === undefined ? {} : { toolSearch: input.toolSearch }),
  });
  if ('tools' in outcome) {
    // Discovery keeps at most MAX_MCP_TOOLS from a server, but a reviewed catalog's whole list, such as Meta Ads'.
    const total = outcome.tools.length;
    const listed = total > MAX_MCP_TOOLS ? `; the first ${MAX_MCP_TOOLS} are named`
      : total === MAX_MCP_TOOLS ? ', the most Chickpea keeps from one server' : '';
    const { matches } = outcome;
    const found = matches === undefined ? '' : ` ${searchSentence(matches.length, outcome)}`;
    const server = agent.mcpServers.find(({ id }) => id === row.connectionId);
    // The tools this Agent may call: its allowed ones, less any the listing shows the server no longer has.
    const allowed = server?.allowedTools ?? [];
    const mayCall = allowed.length - unlistedAllowedTools(allowed, outcome.tools, isMetaAdsMcpConnection({ url: server?.url, presetId: server?.presetId })).length;
    return {
      connection,
      works: true,
      tools: { total, names: outcome.tools.slice(0, MAX_MCP_TOOLS).map(({ name }) => name) },
      ...(outcome.total === undefined ? {} : { toolsOnServer: { total: outcome.total, ...(outcome.more ? { more: true as const } : {}) } }),
      ...(server ? { toolsAllowed: { total: mayCall } } : {}),
      ...(matches === undefined ? {} : { matches }),
      summary: `${row.name} ${mcpAnswered(server)} and listed ${total} ${total === 1 ? 'tool' : 'tools'}${listed}.${
        server && mayCall !== total ? ` This Agent may call ${mayCall} of them.` : ''}${found}`,
    };
  }
  const sent = 'url' in outcome && outcome.url
    ? { checkRequest: { method: outcome.method ?? 'GET', url: outcome.url }, ...outcome.status === undefined ? {} : { status: outcome.status } }
    : {};
  if (outcome.kind === 'ok') {
    return {
      connection,
      works: true,
      ...sent,
      summary: `${row.name} accepted the saved key: ${outcome.method ?? 'GET'} ${outcome.url} answered ${outcome.status}.`,
    };
  }
  const { reason } = outcome;
  return {
    connection,
    works: false,
    ...sent,
    ...(reason ? { reason } : {}),
    summary: reason?.summary ?? outcome.detail,
    ...(reason ? { nextStep: reason.nextStep } : {}),
  };
}

/** How many tools a search matched, and in how much of the server's list. */
function searchSentence(count: number, listing: { total?: number | undefined; more?: true | undefined }): string {
  const read = listing.more && listing.total !== undefined
    ? ` in the first ${listing.total} Chickpea read; the server lists more`
    : '';
  return count === 0
    ? `No tool's name or title holds every word of the search${read}.`
    : `${count} ${count === 1 ? 'tool matches' : 'tools match'} the search${read}${count === MAX_MCP_TOOL_MATCHES ? ', the most Chickpea returns' : ''}.`;
}

/** How an MCP server answered a test: with its sign-in, its saved key, or no key at all when it is open. */
function mcpAnswered(server: { authMode: 'none' | 'bearer' | 'oauth'; headerNames: readonly string[]; credentialOptional?: boolean } | undefined): string {
  if (server?.authMode === 'oauth') return 'answered with its sign-in';
  if (server?.authMode === 'bearer' || (server?.headerNames.length && !server.credentialOptional)) return 'answered with its saved key';
  if (server?.authMode === 'none' && server.headerNames.length === 0) return 'answered without a key';
  return 'answered';
}

/** Whether an API connection's key was last saved against a read endpoint, which every later test sends. */
async function hasStoredCheck(deps: FiveZeroDeps, context: ManagementActorContext, agentId: string, connectionId: string): Promise<boolean> {
  const reader = await deps.service.agentReader(context, agentId);
  const stored = (await readHealthRecords(reader.stores, reader.actor, agentId)).accounts.get(connectionId);
  return stored?.policy.kind === 'api' && stored.policy.checkRequest !== undefined;
}

const UNCHECKED_NEXT_STEP = 'check_agent reports whether it is connected; practice_agent tries it with a real question.';

/** A connection a test does not reach, by its row's status, and why. */
const UNTESTED = {
  off: { why: 'is turned off for this Agent', nextStep: undefined },
  waiting_for_setup: {
    why: 'has no saved key or sign-in yet',
    nextStep: 'reconnect_service gives the person a link to finish its setup.',
  },
  needs_attention: {
    why: 'needs to be reconnected',
    nextStep: 'reconnect_service gives the person a link to sign it in again or replace its key.',
  },
} as const satisfies Record<Exclude<ConnectionStatus, 'ready'>, { why: string; nextStep: string | undefined }>;

/** `resolved` is the model resolveAgentModel already read for this reading, if any. */
export async function modelChecks(
  deps: FiveZeroDeps,
  reading: AgentAdmissionReading,
  resolved?: Awaited<ReturnType<typeof resolveAgentModel>>,
): Promise<Check[]> {
  const { model } = resolved ?? await resolveAgentModel(reading);
  const name = model.model ?? 'The workspace chat model';
  if (model.canRun) return [{ part: 'model', name, status: 'ok', detail: `It runs on ${name}.` }];
  const provider = model.model?.split('/')[0];
  let providerFix: McpErrorFix | undefined;
  if (provider && isProviderKeyId(provider) && reading.actor.role !== 'member' && model.unavailable === 'credential_missing') {
    const choice = (provider === 'anthropic' || provider === 'openai') &&
      (await (await import('./model-subscriptions.ts')).subscriptionOffers(deps.env))[provider] !== 'unavailable';
    providerFix = choice
      ? settingsFix(deps, reading, 'providers', `Choose how to connect ${PROVIDER_DISPLAY_NAMES[provider]}`)
      : { label: `Set up ${PROVIDER_DISPLAY_NAMES[provider]}`, tool: 'connect_model_provider', arguments: { provider } };
  }
  const fix = providerFix ?? { label: 'Choose a ready model', tool: 'list_models', arguments: {} };
  const owner = reading.actor.role === 'member' && model.unavailable === 'credential_missing' ? ' An Owner or Admin can set up this provider.' : '';
  const detail = `${model.why ?? 'It cannot run now.'}${owner}`;
  // A model Chickpea could not resolve explains itself in engineering terms
  // (an Agent ID, an environment variable), which only the model should see.
  const plain = model.unavailable === 'unresolved' ? 'No model is ready for it. Choose a model that can run.' : detail;
  return [withFix({ part: 'model', name, status: 'failing', detail, plain }, fix)];
}

async function slackChecks(deps: FiveZeroDeps, reading: AgentRunReading): Promise<Check[]> {
  const presence = reading.snapshotAgent.slackPresence;
  const name = presence?.normalizedHandle ? `@${presence.normalizedHandle}` : 'Slack';
  if (notInSlack(presence)) return [{ part: 'slack', name, status: 'warning', detail: NOT_IN_SLACK }];
  if (presence.health === 'healthy') return [{ part: 'slack', name, status: 'ok', detail: 'Ready in Slack.' }];
  if (presence.health === 'pending') return [{ part: 'slack', name, status: 'warning', detail: 'Still joining Slack.' }];
  return [withFix({ part: 'slack', name, status: 'failing', detail: presenceProblem(presence.errorCode) },
    presence.errorCode === 'handle_collision'
      ? { label: 'Choose another handle', tool: 'get_agent', arguments: { agentId: reading.agent.id } }
      : reading.stores.publishAgentPresence
        ? { label: 'Retry Slack setup', tool: 'retry_agent_slack', arguments: {
            agentId: reading.agent.id, version: agentVersion(reading.snapshot, reading.snapshotAgent),
          } }
        : agentAdminFix(deps, reading, 'Review the Slack setup and retry'))];
}

async function channelChecks(deps: FiveZeroDeps, reading: AgentRunReading): Promise<Check[]> {
  const grants = reading.grants.filter(({ agentId, channelId }) => agentId === reading.agent.id && seesChannel(reading, channelId));
  if (grants.length === 0) {
    return [{ part: 'channel', name: 'Channels', status: 'ok', detail: 'Not added to any Channel; it answers only in DMs.' }];
  }
  return grants.map((grant): Check => {
    const channel = reading.snapshot.channels.find(({ channelId }) => channelId === grant.channelId);
    const base = { part: 'channel' as const, name: channel?.label ? `#${channel.label}` : grant.channelId, channelId: grant.channelId };
    if (channel?.lifecycle === 'archived') {
      return withFix({ ...base, status: 'failing', detail: 'This Channel is turned off in Chickpea.' },
        reading.actor.role === 'member' ? undefined :
          { label: 'Turn the Channel back on', tool: 'save_channel_settings', arguments: { channelId: grant.channelId, on: true } });
    }
    if (grant.status === 'active') return { ...base, status: 'ok', detail: 'Answers here.' };
    const blocked = grant.status === 'pending' ? joinBlocked(reading) : undefined;
    if (blocked) {
      return withFix({ ...base, status: 'failing', detail: `Not in this Channel yet. ${blocked}` },
        { label: 'Retry after fixing Slack access', tool: 'add_agent_to_channel', arguments: { agentId: reading.agent.id, channelId: grant.channelId } });
    }
    if (grant.status === 'pending') return { ...base, status: 'warning', detail: 'Still joining this Channel.' };
    return withFix({ ...base, status: 'failing', detail: 'Chickpea cannot answer here; invite Chickpea to the Channel again.' },
      agentAdminFix(deps, reading, 'Open the Agent in Admin'));
  });
}

/**
 * A Channel add finishes only after the Agent's Slack presence does. A
 * presence that failed, such as a handle Slack refuses on a free plan,
 * leaves the grant pending until the problem is fixed and Admin's Retry
 * adds it again, so that grant is not still joining.
 */
function joinBlocked(reading: Pick<AgentAdmissionReading, 'agent'>): string | undefined {
  const presence = reading.agent.slackPresence;
  return presence?.health === 'needs_attention' ? presenceProblem(presence.errorCode) : undefined;
}

const RECENT_RUNS = 5;

async function scheduleChecks(deps: FiveZeroDeps, reading: AgentRunReading): Promise<Check[]> {
  const { stores } = reading;
  if (!stores.routines) return [];
  const { routines } = await deps.service.inspectRoutines(reading.context, { workspaceId: reading.workspaceId })
    .catch(() => ({ routines: [] }));
  const own = routines.filter(({ owningAgentId, state }) => owningAgentId === reading.agent.id && state !== 'deleted');
  const connectionLabel = connectionLabels(reading.snapshot);
  return Promise.all(own.map(async (routine): Promise<Check> => {
    const base = { part: 'schedule' as const, name: routine.name ?? routine.scheduleInput, scheduleId: routine.id };
    const next = routine.nextRunTime ? `Next run ${routine.nextRunTime.display}.` : 'No run is scheduled.';
    const fix = { label: 'Review the schedule', tool: 'list_schedules', arguments: { scheduleId: routine.id } };
    const hold = scheduleHold(routine, connectionLabel);
    if (routine.state === 'pending_authority' || hold?.by === 'access') {
      return withFix({ ...base, status: 'failing', detail: 'Waiting for access: the person it runs as can no longer use something it needs.' }, fix);
    }
    if (hold) return withFix({ ...base, status: hold.by === 'connection' ? 'failing' : 'warning', detail: `Paused. ${hold.why}` }, fix);
    if (routine.state === 'paused' || routine.state === 'disabled') {
      const why = routine.pausedReason ?? routine.disabledReason;
      const state = routine.state === 'paused' ? 'Paused.' : 'Turned off.';
      return withFix({ ...base, status: 'warning', detail: `${state}${why ? ` ${why}` : ''}`, plain: state }, fix);
    }
    if (routine.state === 'completed') return { ...base, status: 'ok', detail: 'Finished its one run.' };
    const runs = await stores.routines!.listRuns({ routineId: routine.id, limit: RECENT_RUNS });
    const failed = runs.filter(({ status }) => status === 'failed');
    const lastError = failed[0]?.publicError;
    if (runs[0]?.status === 'failed') {
      return withFix({
        ...base,
        status: 'failing',
        detail: `Its last run failed${lastError ? `: ${lastError}` : '.'} ${next}`,
        plain: `Its last run failed. ${next}`,
      }, fix);
    }
    if (failed.length > 0) {
      return withFix({
        ...base,
        status: 'warning',
        detail: `${failed.length} of its last ${runs.length} runs failed${lastError ? `: ${lastError}` : '.'} ${next}`,
        plain: `${failed.length} of its last ${runs.length} runs failed. ${next}`,
      }, fix);
    }
    return { ...base, status: 'ok', detail: next };
  }));
}

async function repositoryChecks(deps: FiveZeroDeps, reading: AgentRunReading): Promise<Check[]> {
  const grants = reading.agent.repositories.filter(({ enabled }) => enabled);
  if (grants.length === 0 || !reading.stores.settings) return [];
  const github = await getGithubConnection(reading.stores.settings, reading.stores.env)
    .catch((): GithubConnection => ({ mode: 'none' }));
  const problems = repositoryProblems(grants, github);
  const [first] = problems;
  if (first?.kind === 'github_not_connected') {
    return [withFix({
      part: 'repository',
      name: 'GitHub',
      status: 'failing',
      detail: `${first.detail}${reading.actor.role === 'member' ? ' An Owner or Admin can connect it.' : ''}`,
    }, settingsFix(deps, reading, 'github', 'Connect GitHub in Admin'))];
  }
  return grants.map((grant): Check => {
    const name = grant.allRepos ? `${grant.accountLogin}/*` : grant.fullName;
    const problem = problems.find((each) => 'grant' in each && each.grant === grant);
    if (!problem) return { part: 'repository', name, status: 'ok', detail: 'GitHub access is installed.' };
    return withFix({ part: 'repository', name, status: 'failing', detail: problem.detail }, problem.kind === 'app_not_installed'
      ? { label: 'Review repository access', tool: 'get_agent', arguments: { agentId: reading.agent.id } }
      : settingsFix(deps, reading, 'github', 'Open GitHub in Admin'));
  });
}

async function websiteLoginChecks(deps: FiveZeroDeps, reading: AgentRunReading): Promise<Check[]> {
  const logins = reading.snapshotAgent.websiteLogins ?? [];
  if (logins.length === 0 || !reading.stores.settings) return [];
  const browser = await browserCapabilityForTurn(reading.stores.settings, reading.stores.env).catch(() => undefined);
  return logins.map((login): Check => {
    const base = { part: 'website_login' as const, name: login.host, loginId: login.loginId };
    const used = login.lastUsedAt === undefined
      ? 'Not used yet.'
      : `Last used ${new Date(login.lastUsedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}.`;
    if (!login.enabled) return { ...base, status: 'ok', detail: `Turned off for this Agent. ${used}` };
    if (!browser) {
      return withFix({ ...base, status: 'failing', detail: `No hosted browser is connected, so it cannot sign in. ${used}` },
        settingsFix(deps, reading, 'browser', 'Connect a browser in Admin'));
    }
    return { ...base, status: 'ok', detail: used };
  });
}

/**
 * Would a message from this person in this place reach this Agent, from
 * stored configuration only: the Agent's state, the person's membership,
 * the Channel grant, and who may use it in a DM. Whether the person is in a
 * private Channel is Slack's to say when the message arrives.
 */
export function admissionChecks(deps: FiveZeroDeps, reading: AgentAdmissionReading): Check[] {
  const { agent, person, place } = reading;
  const who = person.you ? 'you' : person.name ?? 'this person';
  const name = place.kind === 'dm' ? `${who}, in a DM` : `${who}, in ${place.name ? `#${place.name}` : place.channelId}`;
  const fix = agentAdminFix(deps, reading, 'Open the Agent in Admin');
  const no = (detail: string, to = fix): Check[] => [withFix({ part: 'admission', name, status: 'failing', detail }, to)];
  if (agent.lifecycle === 'archived') return no(`${agent.name} is archived, so it answers no one.`);
  if (!agent.enabled) return no(`${agent.name} is turned off, so it answers no one.`, turnOnFix(reading));
  if (person.status !== 'active') {
    const team = reading.actor.role === 'member' ? undefined : adminTeamLinks(deps.baseUrl)?.admin;
    return no(`${person.you ? 'Your' : 'Their'} Chickpea membership is ${person.status}, so Chickpea ignores ${person.you ? 'your' : 'their'} messages.`,
      team ? { label: 'Open Team in Admin', url: team } : undefined);
  }
  const checks = place.kind === 'dm' ? dmAdmission(reading, name) : [channelAdmission(reading, name, place.channelId)];
  return checks.map((check) => check.status === 'failing' && fix ? { ...check, fix } : check);
}

/**
 * Who may DM the Agent, and how a DM reaches it. The card shows one
 * sentence with what to do (`plain`); how Chickpea routes the DM stays in
 * `detail` for the model.
 */
function dmAdmission(reading: AgentAdmissionReading, name: string): Check[] {
  const { agent, person, installation, snapshotAgent } = reading;
  const active = reading.grants.filter(({ agentId, status }) => agentId === agent.id && status === 'active');
  const check = (status: Check['status'], detail: string, plain: string): Check => ({ part: 'admission', name, status, detail, plain });
  const who = person.you ? 'You' : person.name ?? 'This person';
  const how = snapshotAgent.ownSlackApp ? `message @${snapshotAgent.ownSlackApp.handle}`
    : installation?.defaultAgentId === agent.id ? 'message Chickpea'
      : 'choose it in Chickpea\'s Home tab in Slack';
  let audience: Check;
  if (active.length === 0) {
    const open = unplacedDmAccessOf(agent) === 'creator_and_admins';
    const rule = `It is in no Channel, so only its creator${open ? ' and the workspace\'s Owners and Admins' : ''} may DM it`;
    const standing = agent.creatorMembershipId === person.membershipId ? 'its creator'
      : person.role === 'owner' ? 'an Owner' : 'an Admin';
    audience = mayDmUnplacedAgent(agent, { fullMember: person.status === 'active', membershipId: person.membershipId, role: person.role })
      ? check('ok', `${rule}, and ${person.you ? 'you are' : 'they are'} ${standing}.`, `${who} can DM it: ${how}.`)
      : check('failing', `${rule}. Adding it to a public Channel lets the whole workspace use it.`,
        `Only its creator${open ? ', Owners, and Admins' : ''} can DM it until it is in a public Channel.`);
  } else if (active.some(({ channelIsPrivate }) => channelIsPrivate === false)) {
    audience = check('ok', 'It is in a public Channel, so everyone in the workspace may DM it.', `${who} can DM it: ${how}.`);
  } else {
    audience = check('unknown', 'It is only in private Channels, so only their members may DM it. Slack says whether this person is one when the message arrives.',
      `${who} may not be able to DM it: it is only in private Channels.`);
  }
  if (audience.status === 'failing') return [audience];
  const route = snapshotAgent.ownSlackApp
    ? `A DM to its own Slack app, @${snapshotAgent.ownSlackApp.handle}, reaches it directly.`
    : installation?.defaultAgentId === agent.id
      ? 'It is the workspace\'s default Agent, so a DM to Chickpea reaches it.'
      : 'A DM to Chickpea goes first to the default Agent, whose front desk may hand it to this one or keep it; choosing this Agent in Chickpea\'s Home tab starts a DM with it.';
  return [{ ...audience, detail: `${audience.detail} ${route}` }];
}

function channelAdmission(reading: AgentAdmissionReading, name: string, channelId: string): Check {
  const { agent, snapshotAgent } = reading;
  const check = (status: Check['status'], detail: string): Check => ({ part: 'admission', name, status, detail, channelId });
  const channel = reading.snapshot.channels.find((candidate) => candidate.channelId === channelId);
  if (channel?.lifecycle === 'archived') return check('failing', 'This Channel is turned off in Chickpea.');
  const inChannel = seesChannel(reading, channelId) ? reading.grants.filter((grant) => grant.channelId === channelId) : [];
  const grant = inChannel.find(({ agentId }) => agentId === agent.id);
  if (!grant) return check('failing', `${agent.name} is not added to this Channel.`);
  const blocked = grant.status === 'pending' ? joinBlocked(reading) : undefined;
  if (blocked) return check('failing', `${agent.name} is not in this Channel yet. ${blocked}`);
  if (grant.status === 'pending') return check('warning', `${agent.name} is still joining this Channel.`);
  if (grant.status !== 'active') return check('failing', 'Chickpea cannot answer in this Channel until it is invited again.');
  const handle = snapshotAgent.slackPresence?.normalizedHandle;
  const others = inChannel.filter(({ agentId, status }) => agentId !== agent.id && status === 'active').length;
  const mention = others > 0
    ? `${others + 1} Agents answer here, so a message reaches it when it mentions ${handle ? `@${handle}` : 'it'}.`
    : `It is the only Agent here, so a message that mentions ${handle ? `@${handle}` : 'Chickpea'} reaches it.`;
  const membership = grant.channelIsPrivate === false ? ''
    : ' The Channel is private or Chickpea has not recorded which, so Slack decides when the message arrives whether this person is in it.';
  return check(grant.channelIsPrivate === false ? 'ok' : 'unknown', `${mention}${membership}`);
}
