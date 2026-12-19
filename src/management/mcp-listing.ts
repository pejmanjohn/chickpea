/**
 * A listing writer stores an MCP server's tools from a fresh listing. It sets
 * the tools and what the listing learned (`toolsListed`) together, through
 * withListing; nothing else writes `toolsListed`. Checks list tools too, and
 * write neither. A conversation's own listing is recorded, with no request,
 * by mcp-listing-record.ts.
 */
import type { McpConnectInput, McpDiscoveryResult } from '../config/mcp-test.ts';
import type { McpConnectionToolInfo, McpToolsListed } from '../config/types.ts';
import {
  checkConnection,
  type CheckedMcpConnection,
  type ConnectionCheckOptions,
} from '../connections/connection-check.ts';

/** A fresh listing on a policy: its tools, and when, how many and whether the server has more. */
export function withListing<Policy extends { discoveredTools: McpConnectionToolInfo[]; toolsListed?: McpToolsListed }>(
  policy: Policy,
  discovery: McpDiscoveryResult,
  now: number,
): Policy {
  return {
    ...policy,
    discoveredTools: discovery.tools,
    toolsListed: { at: now, total: discovery.total, ...(discovery.more ? { more: true as const } : {}) },
  };
}

export type CheckedMcpListing =
  | Exclude<CheckedMcpConnection, { kind: 'ok' }>
  | { kind: 'ok'; listing: McpDiscoveryResult };

/**
 * checkConnection's MCP check, for a writer: the same requests and failures,
 * with the whole listing where checkConnection keeps only the tools. The
 * listing holds nothing of the credential the check sent (reflected-credential.ts).
 */
export async function checkMcpListing(
  server: McpConnectInput,
  options: ConnectionCheckOptions = {},
): Promise<CheckedMcpListing> {
  const discover = options.discoverMcp ?? (await import('../config/mcp-test.ts')).discoverMcpTools;
  const { listingWithoutCredential } = await import('../connections/reflected-credential.ts');
  const listed: { discovery?: McpDiscoveryResult } = {};
  const check = await checkConnection({ kind: 'mcp', server }, {
    ...options,
    discoverMcp: async (input) => (listed.discovery = await listingWithoutCredential(await discover(input), input)),
  });
  if (check.kind !== 'ok') return check;
  if (!listed.discovery) throw new Error('An MCP check passed without listing tools.');
  return { kind: 'ok', listing: listed.discovery };
}
