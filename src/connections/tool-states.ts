/**
 * Each tool of one MCP connection, as one Agent may use it: callable now,
 * blocked (granted but not callable now), offered (listed, not granted, and
 * a person may grant it through update_connection), or unavailable (listed,
 * and no management door grants it). Derived from what is stored, with no
 * request: the account's grant and its last listing, and the binding's
 * ceiling.
 */
import { isMcpToolReviewRequired } from '../config/mcp-access.ts';
import { isMetaAdsMcpConnection, metaAdsOfferedTools, metaAdsRuntimeAllowedTools } from '../config/meta-ads-policy.ts';
import type { AgentConnectionBinding, ConnectionAccount, ConnectionAccountMcpPolicy } from '../config/types.ts';

/**
 * Why a granted tool isn't callable now.
 * - `not_listed`: missing from a complete listing. It stays granted, and
 *   works again when the server lists it again.
 * - `incompatible`: a reviewed connector's contract no longer admits its
 *   stored schema or account limit, so the runtime withholds it.
 */
export type BlockedToolReason = 'not_listed' | 'incompatible';

/**
 * Why a listed tool can't be granted through update_connection or Slack.
 * - `outside_ceiling`: a catalog service grants the tools it listed when it
 *   was connected; one listed later needs a reconnect. A granted tool outside
 *   the binding's ceiling reads this way too: the runtime drops it, and a
 *   reconnect is what grants it.
 * - `admin_only`: a reviewed connector's tool, chosen on the Agent's page in
 *   Admin.
 */
export type UnavailableToolReason = 'outside_ceiling' | 'admin_only';

export interface McpToolStates {
  /** The connection is ready and turned on for this Agent; until it is, no tool is callable. */
  ready: boolean;
  /**
   * Granted tools the Agent calls now. A granted tool past what an
   * incomplete listing read counts here: the server may still list it.
   */
  callable: string[];
  blocked: Array<{ name: string; reason: BlockedToolReason }>;
  /** Listed tools the Agent doesn't use, which a person may grant. */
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
  incompatible: 'The Agent can\'t call it until the service\'s inputs for it change back.',
  outside_ceiling: 'A catalog service has the tools it listed when it was connected; reconnect_service signs it in again and adds what it lists then.',
  admin_only: 'It is chosen on the Agent\'s page in Admin.',
} as const satisfies Record<BlockedToolReason | UnavailableToolReason | 'offered' | 'stale', string>;

/**
 * The state of each tool of one MCP connection account for the Agent the
 * binding gives it to. Pure, and makes no request. Undefined for an account
 * that isn't an MCP server.
 */
export function toolStatesOf(
  account: Pick<ConnectionAccount, 'lifecycle' | 'policy'>,
  binding: Pick<AgentConnectionBinding, 'allowedCapabilities' | 'enabled'>,
): McpToolStates | undefined {
  const { policy } = account;
  if (policy.kind !== 'mcp') return undefined;
  const ceiling = binding.allowedCapabilities;
  const withinCeiling = (name: string) => ceiling.length === 0 || ceiling.includes(name);
  const metaAds = isMetaAdsMcpConnection(policy);
  // Meta never lists a view: it is offered wherever Meta lists its source.
  const listed = new Set((metaAds ? metaAdsOfferedTools(policy.discoveredTools) : policy.discoveredTools).map(({ name }) => name));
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
    if (review) states.unavailable.push({ name, reason: 'admin_only' });
    else if (policy.presetId !== undefined || !withinCeiling(name)) states.unavailable.push({ name, reason: 'outside_ceiling' });
    else states.offered.push(name);
  }
  return states;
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
