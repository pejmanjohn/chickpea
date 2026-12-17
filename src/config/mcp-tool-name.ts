/**
 * The name Flue mounts an MCP tool under: `mcp__<server>__<tool>`, each part
 * sanitized as Flue's `createToolName` does. Chickpea passes a connection's ID
 * as the server name (profile-mcp.ts). A model can call a tool by no other name.
 */
export function mountedMcpToolName(connectionId: string, tool: string): string {
  return `${mountedMcpToolPrefix(connectionId)}${mcpToolNamePart(tool)}`;
}

/** What every mounted tool name of one connection starts with. */
export function mountedMcpToolPrefix(connectionId: string): string {
  return `mcp__${mcpToolNamePart(connectionId)}__`;
}

/** Flue's `sanitizeToolNamePart`; tests/connection-guide.test.ts holds the two together. */
export function mcpToolNamePart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'unnamed';
}
