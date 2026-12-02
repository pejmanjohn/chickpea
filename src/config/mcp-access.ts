import { isMetaAdsMcpConnection, metaAdsGrantSurvivesDiscovery, metaAdsOfferedTools } from './meta-ads-policy.ts';
import { isBugsnagMcpConnection } from './bugsnag-policy.ts';
import type { McpConnectionConfig } from './types.ts';

type ReviewPolicy = { presetId?: string | undefined; toolAccessMode?: 'auto' | 'review' | undefined; url?: string | undefined };

type DiscoveryPolicy = Pick<McpConnectionConfig, 'allowedTools' | 'discoveredTools' | 'toolsListed'> &
  ReviewPolicy;

export function isMcpToolReviewRequired(connection: ReviewPolicy): boolean {
  return connection.toolAccessMode === 'review' || isBugsnagMcpConnection(connection) || isMetaAdsMcpConnection(connection);
}

/**
 * The grant after a listing writer stores a fresh listing.
 *
 * Outside review mode a listing never narrows a grant on the server that was
 * listed before (`toolsListed` is present, and every destination change
 * clears it): a tool the server stops listing stays granted and works again
 * when the server lists it again. A new destination, or a row no listing has
 * recorded, keeps only the granted tools the server lists, since a name on
 * another server is another tool. A listing that stopped with pages unread
 * (`more`) can't say a granted tool is missing, so the grant stays as it is
 * and the conversation's own listing finds the rest. Only a connection with
 * no tools listed and none granted takes every tool the server offers.
 *
 * Review mode can narrow a grant, but cannot create or broaden one. A
 * reviewed tool whose schema changed is dropped, except on Meta, whose
 * reviewed contract says what each tool may send: a Meta tool stays while the
 * contract still admits it with the same account field, and a Meta view while
 * its source is offered.
 */
export function allowedToolsAfterMcpDiscovery(
  connection: DiscoveryPolicy,
  listing: { tools: McpConnectionConfig['discoveredTools']; more?: true | undefined },
): string[] {
  const discoveredTools = listing.tools;
  const review = isMcpToolReviewRequired(connection);
  if (!review) {
    if (connection.discoveredTools.length === 0 && connection.allowedTools.length === 0) {
      return discoveredTools.map((tool) => tool.name);
    }
    if (connection.toolsListed || listing.more) return [...connection.allowedTools];
  }
  const allowed = new Set(connection.allowedTools);
  const metaAds = isMetaAdsMcpConnection(connection);
  const previousTools = metaAds ? metaAdsOfferedTools(connection.discoveredTools) : connection.discoveredTools;
  const keptThroughChange: string[] = [];
  const kept = (metaAds ? metaAdsOfferedTools(discoveredTools) : discoveredTools).filter((tool) => {
    if (!allowed.has(tool.name)) return false;
    if (!review) return true;
    const previous = previousTools.find((entry) => entry.name === tool.name);
    const unchanged = Boolean(previous?.inputSchema?.fingerprint &&
      previous.inputSchema.fingerprint === tool.inputSchema?.fingerprint);
    if (!metaAds) return unchanged;
    if (!metaAdsGrantSurvivesDiscovery(previous, tool)) return false;
    if (!unchanged) keptThroughChange.push(tool.name);
    return true;
  }).map((tool) => tool.name);
  if (keptThroughChange.length > 0) {
    console.info({ event: 'chickpea.meta_ads.grant_kept_through_schema_change', tools: keptThroughChange });
  }
  return kept;
}
