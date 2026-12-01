import type { McpDiscoveryResult } from '../../src/config/mcp-test.ts';

/** A fake server's listing: these tools, all it has. */
export function listedTools(tools: McpDiscoveryResult['tools']): McpDiscoveryResult {
  return { tools, total: tools.length };
}

/** A fake listing of a server with more tools than discovery kept: 70 counted, and a page cursor left. */
export function listedWithMore(tools: McpDiscoveryResult['tools']): McpDiscoveryResult {
  return { tools, total: 70, more: true };
}
