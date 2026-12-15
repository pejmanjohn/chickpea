/**
 * A reviewed connector's tools as the plugin reads and changes them through
 * its review (get_agent's reviewedTools and update_connection's addTools
 * and refreshTools, and Admin's Refresh tools), and the refusals those doors
 * share. Nothing at Worker startup loads it: a change imports it when it
 * runs, and get_agent's reviewedTools come from mcp-v5/check.ts.
 */
import { BugsnagAccessPolicyError, compileBugsnagToolAccess, isBugsnagMcpConnection } from '../config/bugsnag-policy.ts';
import { allowedToolsAfterMcpDiscovery, isMcpToolReviewRequired } from '../config/mcp-access.ts';
import {
  approvedMetaAdsAccountIds,
  compileMetaAdsToolAccess,
  isMetaAdsMcpConnection,
  isMetaAdsView,
  isReviewedMetaAdsTool,
  META_ADS_VIEWS,
  metaAdsOfferedTools,
  metaAdsToolEffect,
  metaAdsToolGrantable,
  MetaAdsAccessPolicyError,
} from '../config/meta-ads-policy.ts';
import type { AgentConnectionBinding, ConnectionAccount, ConnectionAccountMcpPolicy, McpConnectionToolInfo } from '../config/types.ts';
import {
  listedTools,
  metaAdsAccessLevel,
  toolStatesOf,
  TOOL_STATE_NEXT_STEP,
  type BlockedToolReason,
  type McpToolStates,
  type UnavailableToolReason,
} from '../connections/tool-states.ts';
import type { AgentConnectionEntry } from './agent-connections.ts';
import { canonicalJson } from './contracts.ts';
import type { ManagedMcpListing } from './discovery.ts';
import { withListing } from './mcp-listing.ts';
import { AgentWriteRuleError, ManagementError } from './types.ts';

/** What a coding agent does about a reviewed connector's tools, as get_agent says it. */
export const REVIEWED_NEXT_STEP = {
  offered: 'update_connection addTools adds one once the person agrees: it lists the service again when needed, keeps every tool the Agent has, and on Meta Ads limits the new one to the same ad accounts.',
  not_listed: 'The Agent can\'t call it now. refreshTools removes it, and adding it back later needs the person.',
  refresh: 'refreshTools lists the service again and removes tools it no longer lists or whose inputs Chickpea\'s review no longer accepts, so tell the person that before it runs.',
} as const;

/** A name's possessive, as a person writes it: Meta Ads', BugSnag's. */
export function possessive(name: string): string {
  return name.endsWith('s') ? `${name}'` : `${name}'s`;
}

/** How long a stored listing serves before a person's grant lists the service again. */
export const TOOL_LISTING_FRESH_MS = 24 * 60 * 60_000;

/** Whether a stored listing is older than a person's grant uses as it is, or was never recorded. */
export function listingStale(policy: Pick<ConnectionAccountMcpPolicy, 'toolsListed'>, now: number): boolean {
  return policy.toolsListed === undefined || now - policy.toolsListed.at > TOOL_LISTING_FRESH_MS;
}

/** A reviewed connector's tools as get_agent gives them, for the plugin to change through its review. */
export interface ReviewedToolsView {
  allowedTools: string[];
  availableTools?: Array<{ name: string; title?: string }>;
  blockedTools?: McpToolStates['blocked'];
  unavailableTools?: McpToolStates['unavailable'];
  approvedAccountIds?: string[];
  accessLevel?: 'reporting' | 'reporting_and_editing';
  nextStep?: string;
}

/**
 * A reviewed connector's tools for get_agent: what the Agent may use,
 * the tools the plugin may add, why the others can't be called or
 * added, and for Meta Ads its ad accounts and access level. `nextStep` says
 * what to do when the stored listing is a day old or was never recorded.
 * Undefined for a connection Chickpea's review doesn't choose tools for.
 */
export function reviewedToolsView(
  account: Pick<ConnectionAccount, 'lifecycle' | 'policy' | 'label'>,
  binding: Pick<AgentConnectionBinding, 'allowedCapabilities' | 'enabled'>,
  now: number,
): ReviewedToolsView | undefined {
  const { policy } = account;
  if (policy.kind !== 'mcp' || !isMcpToolReviewRequired(policy)) return undefined;
  const states = toolStatesOf(account, binding, 'plugin')!;
  const metaAds = isMetaAdsMcpConnection(policy);
  const titles = new Map(listedTools(policy).map(({ name, title }) => [name, title]));
  const { accountIds } = approvedMetaAdsAccountIds(policy);
  const stale = `Chickpea hasn't listed ${possessive(account.label)} tools in the last day, so a tool it added since may be missing here. ${REVIEWED_NEXT_STEP.offered} ${REVIEWED_NEXT_STEP.refresh}`;
  return {
    allowedTools: [...policy.allowedTools],
    ...(states.offered.length > 0
      ? { availableTools: states.offered.map((name) => ({ name, ...(titles.get(name) ? { title: titles.get(name)! } : {}) })) }
      : {}),
    ...(states.blocked.length > 0 ? { blockedTools: states.blocked } : {}),
    ...(states.unavailable.length > 0 ? { unavailableTools: states.unavailable } : {}),
    ...(metaAds && accountIds.length > 0 ? { approvedAccountIds: accountIds } : {}),
    ...(metaAds ? { accessLevel: metaAdsAccessLevel(policy) } : {}),
    ...(listingStale(policy, now) ? { nextStep: stale } : {}),
  };
}

/**
 * Why update_connection can't add these tools to a reviewed connector, from
 * their names alone: on Meta Ads, a tool outside its review, or one that
 * changes ads on a sign-in with Reporting access only. The plugin adds any
 * other tool Admin may grant.
 */
export function reviewedAddRefusal(
  policy: Pick<ConnectionAccountMcpPolicy, 'presetId' | 'url' | 'authMode' | 'oauthScope'>,
  label: string,
  addTools: readonly string[],
): { reason: Extract<UnavailableToolReason, 'not_reviewed' | 'needs_editing_access'>; message: string } | undefined {
  if (addTools.length === 0 || !isMetaAdsMcpConnection(policy)) return undefined;
  const unreviewed = addTools.filter((name) => !isReviewedMetaAdsTool(name));
  if (unreviewed.length > 0) {
    return { reason: 'not_reviewed', message: `Chickpea hasn't reviewed ${unreviewed.join(', ')}, so ${unreviewed.length === 1 ? 'it' : 'they'} can't be added.` };
  }
  const writes = addTools.filter((name) => metaAdsToolEffect(name) === 'write');
  if (writes.length > 0 && metaAdsAccessLevel(policy) === 'reporting') {
    return {
      reason: 'needs_editing_access',
      message: `${writes.join(', ')} ${writes.length === 1 ? 'changes' : 'change'} ads, and ${label} is signed in with Reporting access only, so nothing changed.`,
    };
  }
  return undefined;
}

/**
 * A reviewed connector's grant after a person lists its tools again. Its
 * review's rule (allowedToolsAfterMcpDiscovery) keeps each granted tool the
 * new listing still offers with inputs the review accepts, and each kept
 * tool keeps its stored limit. `removed` names every other granted tool:
 * `not_listed` when the service no longer lists it, else `incompatible`.
 */
export function reviewedGrantAfterListing(
  policy: ConnectionAccountMcpPolicy,
  discoveredTools: McpConnectionToolInfo[],
): Pick<ConnectionAccountMcpPolicy, 'allowedTools' | 'toolPolicies'> & { removed: Array<{ name: string; reason: BlockedToolReason }> } {
  const kept = [...new Set(allowedToolsAfterMcpDiscovery(policy, discoveredTools))];
  // A name Meta lists twice has no grant its review admits, so it goes like any other tool the review refuses.
  const allowedTools = isMetaAdsMcpConnection(policy) ? kept.filter((name) => metaAdsToolGrantable(discoveredTools, name)) : kept;
  const offered = new Set(listedTools({ ...policy, discoveredTools }).map(({ name }) => name));
  const removed = policy.allowedTools.filter((name) => !allowedTools.includes(name))
    .map((name) => ({ name, reason: offered.has(name) ? 'incompatible' as const : 'not_listed' as const }));
  return {
    allowedTools,
    ...(policy.toolPolicies
      ? { toolPolicies: Object.fromEntries(Object.entries(policy.toolPolicies).filter(([name]) => allowedTools.includes(name))) }
      : {}),
    removed,
  };
}

export interface ReviewedToolsChange {
  addTools?: string[];
  refresh?: true;
}

/**
 * The policy a reviewed connector's tool change writes, and a note naming
 * any tool it removed. The plugin adds any tool Admin and the setup page may
 * grant (the maintainer's 2026-12-15 ruling); reviewedAddRefusal and the
 * grant refuse the rest.
 *
 * The service is listed again with its saved sign-in or key for `refresh`,
 * and before `addTools` when the stored listing lacks a named tool or is a
 * day old. A listing keeps, by the review's rule, the granted tools the
 * service still offers with inputs the review accepts; a refresh names each
 * one it removes, and addTools refuses instead, so it never removes one. A
 * grant is compiled by the connector's review, Meta's with the ad accounts
 * every granted tool already has, and leaves each granted tool's limit byte
 * for byte. No sign-in starts, and the sign-in, its scope and attempt are kept.
 */
export async function reviewedToolsPolicy(input: {
  entry: AgentConnectionEntry;
  change: ReviewedToolsChange;
  now: number;
  /** Lists the service with its saved sign-in or key; absent where this workspace can't. */
  list?: (grantedTools: readonly string[]) => Promise<ManagedMcpListing>;
}): Promise<{ policy: ConnectionAccountMcpPolicy; note?: string }> {
  const { account, binding } = input.entry;
  const { policy, label } = account;
  if (policy.kind !== 'mcp' || !isMcpToolReviewRequired(policy)) {
    throw new AgentWriteRuleError(`Chickpea's review doesn't choose ${possessive(label)} tools.`);
  }
  const addTools = [...new Set(input.change.addTools ?? [])];
  const refused = reviewedAddRefusal(policy, label, addTools);
  if (refused) throw new AgentWriteRuleError(refused.message);
  if (account.lifecycle !== 'ready') {
    throw new AgentWriteRuleError(`${label} isn't ready, so Chickpea can't change its tools. Finish its setup, then try again.`);
  }
  const offered = new Set(listedTools(policy).map(({ name }) => name));
  const lists = input.change.refresh === true || listingStale(policy, input.now) ||
    addTools.some((name) => !policy.allowedTools.includes(name) && !offered.has(name));
  let next = policy;
  let removed: Array<{ name: string; reason: BlockedToolReason }> = [];
  if (lists) {
    if (!input.list) throw new ManagementError('invalid_request', 'Listing a connection\'s tools is unavailable in this workspace.');
    const result = await input.list(policy.allowedTools);
    if (!result.ok) throw new AgentWriteRuleError(`Nothing changed: Chickpea couldn't list ${possessive(label)} tools. ${result.message}`);
    const { removed: dropped, toolPolicies, ...grant } = reviewedGrantAfterListing(policy, result.listing.tools);
    removed = dropped;
    const { toolPolicies: _stored, ...listed } = withListing(policy, result.listing, input.now);
    next = { ...listed, ...grant, ...(toolPolicies ? { toolPolicies } : {}) };
  }
  if (addTools.length > 0) {
    // A granted tool the review no longer admits would go at the next refresh; adding never takes it away.
    const going = removed.length > 0 ? removed : goingAtRefresh(next);
    if (going.length > 0) {
      throw new AgentWriteRuleError(`${going.map(({ name }) => name).join(', ')} would be removed by refreshing ${label}, so nothing was changed: ${removalReasons(label, going)}.`);
    }
    next = { ...next, ...reviewedGrant(label, next, addTools, binding.allowedCapabilities) };
  }
  const note = removed.length > 0
    ? `Refreshing ${label} removed ${removed.map(({ name }) => name).join(', ')} from the tools the Agent may use: ${removalReasons(label, removed)}.`
    : undefined;
  return { policy: next, ...(note ? { note } : {}) };
}

/** The granted tools a refresh would remove if the service listed what is stored again. */
function goingAtRefresh(policy: ConnectionAccountMcpPolicy): Array<{ name: string; reason: BlockedToolReason }> {
  if (!isMetaAdsMcpConnection(policy)) return reviewedGrantAfterListing(policy, policy.discoveredTools).removed;
  const offered = new Set(metaAdsOfferedTools(policy.discoveredTools).map(({ name }) => name));
  return policy.allowedTools.filter((name) => !metaAdsToolGrantable(policy.discoveredTools, name))
    .map((name) => ({ name, reason: offered.has(name) ? 'incompatible' as const : 'not_listed' as const }));
}

/**
 * The grant of `policy`'s tools and `addTools`. Refuses a tool the service
 * doesn't list now, one outside the binding's ceiling, and on Meta Ads one
 * whose inputs the review doesn't accept and granted tools limited to
 * different accounts. Meta's review and BugSnag's compile the grant, Meta's
 * with the ad accounts the granted tools have, and a compile that would
 * change a granted tool's limit is refused as a backstop. Another reviewed
 * server's new tool joins as Admin grants it, with no limit.
 */
function reviewedGrant(
  label: string,
  policy: ConnectionAccountMcpPolicy,
  addTools: readonly string[],
  ceiling: readonly string[],
): Pick<ConnectionAccountMcpPolicy, 'allowedTools' | 'toolPolicies'> {
  const adding = addTools.filter((name) => !policy.allowedTools.includes(name));
  const offered = listedTools(policy).map(({ name }) => name);
  const unlisted = adding.filter((name) => !offered.includes(name));
  if (unlisted.length > 0) {
    const others = offered.filter((name) => !policy.allowedTools.includes(name));
    throw new AgentWriteRuleError(`${label} doesn't list ${unlisted.join(', ')} now. ${others.length > 0
      ? `The tools it lists that the Agent doesn't use: ${others.join(', ')}.` : 'It lists no tool the Agent doesn\'t use.'}`);
  }
  const metaAds = isMetaAdsMcpConnection(policy);
  const incompatible = metaAds ? adding.filter((name) => !metaAdsToolGrantable(policy.discoveredTools, name)) : [];
  if (incompatible.length > 0) {
    throw new AgentWriteRuleError(`${label} changed the inputs of ${incompatible.join(', ')} in a way Chickpea's review doesn't accept, so ${incompatible.length === 1 ? 'it' : 'they'} can't be added yet.`);
  }
  const outside = adding.filter((name) => ceiling.length > 0 && !ceiling.includes(name));
  if (outside.length > 0) {
    throw new AgentWriteRuleError(`${outside.join(', ')} ${outside.length === 1 ? 'is' : 'are'} outside the tools ${label} was connected with. ${TOOL_STATE_NEXT_STEP.outside_ceiling}`);
  }
  const requestedTools = [...policy.allowedTools, ...adding];
  let compiled: { allowedTools: string[]; toolPolicies: NonNullable<ConnectionAccountMcpPolicy['toolPolicies']> } | undefined;
  try {
    compiled = metaAds
      ? compileMetaAdsToolAccess({ discoveredTools: policy.discoveredTools, requestedTools, approvedAccountIds: sameAdAccounts(label, policy) })
      : isBugsnagMcpConnection(policy) ? compileBugsnagToolAccess({ discoveredTools: policy.discoveredTools, requestedTools }) : undefined;
  } catch (error) {
    if (error instanceof MetaAdsAccessPolicyError || error instanceof BugsnagAccessPolicyError) {
      throw new AgentWriteRuleError(`Nothing changed: ${error.message}`);
    }
    throw error;
  }
  if (!compiled) return { allowedTools: requestedTools };
  const changed = policy.allowedTools.filter((name) =>
    canonicalJson(compiled.toolPolicies[name]) !== canonicalJson(policy.toolPolicies?.[name]));
  if (changed.length > 0) {
    throw new AgentWriteRuleError(`Nothing changed: ${possessive(label)} limits on ${changed.join(', ')} were saved in a form a new grant can't keep as they are. Choose the tool on the Agent's page in Admin.`);
  }
  return { allowedTools: compiled.allowedTools, toolPolicies: compiled.toolPolicies };
}

/** The ad accounts every granted Meta tool is limited to, which a new tool takes; refused when they differ or there are none. */
function sameAdAccounts(label: string, policy: ConnectionAccountMcpPolicy): string[] {
  const { accountIds, same } = approvedMetaAdsAccountIds(policy);
  if (same) return accountIds;
  throw new AgentWriteRuleError(accountIds.length === 0
    ? `${label} has no ad accounts approved for this Agent yet, so a new tool has none to be limited to. Choose its ad accounts and tools on the Agent's page in Admin.`
    : `${possessive(label)} tools are limited to different ad accounts, so update_connection can't tell which ones a new tool may use. Choose it on the Agent's page in Admin.`);
}

function removalReasons(label: string, removed: ReadonlyArray<{ name: string; reason: BlockedToolReason }>): string {
  // Meta never lists a view: it goes when Meta stops listing the tool it reads.
  return removed.map(({ name, reason }) => reason !== 'not_listed' ? `Chickpea's review doesn't accept ${name}'s inputs now`
    : isMetaAdsView(name) ? `${label} doesn't list ${META_ADS_VIEWS[name].source}, which ${name} reads, now`
      : `${label} doesn't list ${name} now`).join('; ');
}

