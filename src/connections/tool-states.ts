/**
 * Each tool of one MCP connection, as one Agent may use it: callable now,
 * blocked (granted but not callable now), offered (listed, not granted, and
 * a person may grant it through this door), or unavailable (listed, and this
 * door doesn't grant it). Derived from what is stored, with no request: the
 * account's grant and its last listing, and the binding's ceiling.
 */
import { isMcpToolReviewRequired } from '../config/mcp-access.ts';
import { META_ADS_OAUTH_MANAGEMENT_SCOPE } from '../config/mcp-oauth-clients.ts';
import {
  isMetaAdsMcpConnection,
  isReviewedMetaAdsTool,
  metaAdsOfferedTools,
  metaAdsRuntimeAllowedTools,
  metaAdsToolEffect,
  metaAdsToolGrantable,
} from '../config/meta-ads-policy.ts';
import type {
  AgentConnectionBinding,
  ConnectionAccount,
  ConnectionAccountMcpPolicy,
  McpConnectionToolInfo,
} from '../config/types.ts';

/**
 * Why a granted tool isn't callable now.
 * - `not_listed`: missing from a complete listing. Outside review it stays
 *   granted, and works again when the server lists it again.
 * - `incompatible`: a reviewed connector's contract no longer admits its
 *   stored schema or account limit, so the runtime withholds it.
 */
export type BlockedToolReason = 'not_listed' | 'incompatible';

/**
 * Why a listed tool can't be granted through this door.
 * - `outside_ceiling`: a catalog service grants the tools it listed when it
 *   was connected; one listed later needs a reconnect. A granted tool outside
 *   the binding's ceiling reads this way too: the runtime drops it, and a
 *   reconnect is what grants it.
 * - `admin_only`: a reviewed connector's tool that only Admin and the setup
 *   page grant: Meta Ads tools that change ads, every BugSnag tool, and in
 *   Slack every reviewed tool.
 * - `needs_editing_access`: a Meta Ads tool that changes ads, on a sign-in
 *   with Reporting access only.
 * - `incompatible`: a reviewed tool whose inputs Chickpea's review doesn't
 *   accept now.
 * - `not_reviewed`: a tool outside Chickpea's review.
 */
export type UnavailableToolReason = 'outside_ceiling' | 'admin_only' | 'needs_editing_access' | 'incompatible' | 'not_reviewed';

/** Why Chickpea's review keeps a person from choosing a listed tool anywhere now, Admin included. */
export type ReviewedToolProblem = Extract<UnavailableToolReason, 'needs_editing_access' | 'incompatible' | 'not_reviewed'>;

/**
 * Who would grant a tool. The plugin's update_connection grants a custom
 * server's tools and Meta Ads' read tools; Slack grants a custom server's
 * tools only.
 */
export type ToolGrantDoor = 'plugin' | 'slack';

export interface McpToolStates {
  /** The connection is ready and turned on for this Agent; until it is, no tool is callable. */
  ready: boolean;
  /**
   * Granted tools the Agent calls now. A granted tool past what an
   * incomplete listing read counts here: the server may still list it. A
   * Meta write granted on a Reporting sign-in would count here too, though
   * the runtime refuses it; no writer leaves that grant (a reconnect to
   * Reporting drops granted writes).
   */
  callable: string[];
  blocked: Array<{ name: string; reason: BlockedToolReason }>;
  /** Listed tools the Agent doesn't use, which a person may grant through this door. */
  offered: string[];
  unavailable: Array<{ name: string; reason: UnavailableToolReason }>;
}

/**
 * What a coding agent does about each state, as next's get_agent and
 * update_connection say it. Only next names addTools and refreshTools.
 */
export const TOOL_STATE_NEXT_STEP = {
  offered: 'update_connection addTools adds one, once the person agrees.',
  stale: 'For a tool the person names that isn\'t listed, or a listing a day old (connectionHealth toolsListedAt), update_connection refreshTools lists the server again.',
  not_listed: 'It stays allowed and works again once the server lists it, so nothing needs doing.',
  incompatible: 'The service changed its inputs in a way Chickpea\'s review doesn\'t accept, so the Agent can\'t call or add it until they change back. Tell the person.',
  outside_ceiling: 'A catalog service has the tools it listed when it was connected; reconnect_service signs it in again and adds what it lists then.',
  admin_only: 'It is chosen on the Agent\'s page in Admin.',
  needs_editing_access: 'It changes ads: the person chooses it on the Agent\'s page in Admin, after signing in with Reporting and editing access.',
  not_reviewed: 'Chickpea hasn\'t reviewed it, so it can\'t be added.',
} as const satisfies Record<BlockedToolReason | UnavailableToolReason | 'offered' | 'stale', string>;

/** A Meta Ads sign-in's access: Reporting, or Reporting and editing, which tools that change ads need. */
export function metaAdsAccessLevel(policy: Pick<ConnectionAccountMcpPolicy, 'authMode' | 'oauthScope'>): 'reporting' | 'reporting_and_editing' {
  return policy.authMode === 'oauth' && policy.oauthScope === META_ADS_OAUTH_MANAGEMENT_SCOPE ? 'reporting_and_editing' : 'reporting';
}

/**
 * The state of each tool of one MCP connection account for the Agent the
 * binding gives it to, as `door` would grant it. Pure, and makes no request.
 * Undefined for an account that isn't an MCP server.
 */
export function toolStatesOf(
  account: Pick<ConnectionAccount, 'lifecycle' | 'policy'>,
  binding: Pick<AgentConnectionBinding, 'allowedCapabilities' | 'enabled'>,
  door: ToolGrantDoor = 'plugin',
): McpToolStates | undefined {
  const { policy } = account;
  if (policy.kind !== 'mcp') return undefined;
  const ceiling = binding.allowedCapabilities;
  const withinCeiling = (name: string) => ceiling.length === 0 || ceiling.includes(name);
  const metaAds = isMetaAdsMcpConnection(policy);
  // Meta never lists a view: it is offered wherever Meta lists its source.
  const listed = new Set(listedTools(policy).map(({ name }) => name));
  const complete = listingComplete(policy);
  const review = isMcpToolReviewRequired(policy);
  const admitted = metaAds ? new Set(metaAdsRuntimeAllowedTools(policy)) : undefined;
  const ready = account.lifecycle === 'ready' && binding.enabled;
  const states: McpToolStates = { ready, callable: [], blocked: [], offered: [], unavailable: [] };
  for (const name of policy.allowedTools) {
    if (!withinCeiling(name)) states.unavailable.push({ name, reason: 'outside_ceiling' });
    else if (complete && !listed.has(name)) states.blocked.push({ name, reason: 'not_listed' });
    else if (admitted && !admitted.has(name)) states.blocked.push({ name, reason: 'incompatible' });
    else if (ready) states.callable.push(name);
  }
  const granted = new Set(policy.allowedTools);
  for (const name of listed) {
    if (granted.has(name)) continue;
    const reason = !withinCeiling(name) ? 'outside_ceiling'
      : review ? reviewedToolReason(policy, name, door)
        : policy.presetId !== undefined ? 'outside_ceiling' : undefined;
    if (reason) states.unavailable.push({ name, reason });
    else states.offered.push(name);
  }
  return states;
}

/** A reviewed connector's listed, ungranted tool: why this door can't grant it, or undefined when it can. */
function reviewedToolReason(policy: ConnectionAccountMcpPolicy, name: string, door: ToolGrantDoor): UnavailableToolReason | undefined {
  const problem = reviewedToolProblem(policy, name);
  if (problem) return problem;
  // B4 and R3: the plugin grants Meta's reads, whose effect is the contract's, never a BugSnag server's hint.
  return door === 'plugin' && isMetaAdsMcpConnection(policy) && metaAdsToolEffect(name) === 'read' ? undefined : 'admin_only';
}

/**
 * Why Chickpea's review keeps a person from choosing a Meta Ads tool it
 * lists now, wherever they choose it: outside the contract, inputs the
 * contract doesn't admit, or a tool that changes ads on a sign-in with
 * Reporting access only. Undefined when Admin and the setup page may grant
 * it, and for every other connector, whose page offers each tool it lists.
 */
export function reviewedToolProblem(policy: ConnectionAccountMcpPolicy, name: string): ReviewedToolProblem | undefined {
  if (!isMetaAdsMcpConnection(policy)) return undefined;
  if (!isReviewedMetaAdsTool(name)) return 'not_reviewed';
  if (!metaAdsToolGrantable(policy.discoveredTools, name)) return 'incompatible';
  return metaAdsToolEffect(name) === 'write' && metaAdsAccessLevel(policy) === 'reporting' ? 'needs_editing_access' : undefined;
}

/** The tools a connection's stored listing offers: Meta's views beside the tools Meta lists. */
export function listedTools(policy: Pick<ConnectionAccountMcpPolicy, 'discoveredTools' | 'presetId' | 'url'>): McpConnectionToolInfo[] {
  return isMetaAdsMcpConnection(policy) ? metaAdsOfferedTools(policy.discoveredTools) : policy.discoveredTools;
}

/**
 * Whether the stored listing shows every tool the server lists, so a granted
 * tool missing from it isn't listed: a listing was recorded, read to the
 * server's last page, and stored every usable tool it counted. A listing
 * that stopped early, or kept fewer than it counted, may have passed a
 * granted tool by.
 */
export function listingComplete(policy: Pick<ConnectionAccountMcpPolicy, 'toolsListed' | 'discoveredTools'>): boolean {
  const { toolsListed } = policy;
  return toolsListed !== undefined && !toolsListed.more && toolsListed.total <= policy.discoveredTools.length;
}
