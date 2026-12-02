/**
 * An MCP server with more tools than Chickpea keeps, on the official server
 * SDK: `count` tools, `pageSize` to a tools/list page. Every twentieth is
 * titled "Create invoice …" and writes; the rest are titled "Look up record …"
 * and read only. Tool 80 is many_080. Every call answers "gauntlet <name> ok".
 */
import { createMcpHandler, Server } from '@modelcontextprotocol/server';

export const MANY_TOOLS = 100;
export const MANY_PAGE_SIZE = 25;

export interface ManyToolsOptions {
  count?: number;
  pageSize?: number;
  /** Milliseconds to wait before answering the page at this cursor, to pass a client's deadline. */
  delayMs?: (cursor: string | undefined) => number;
}

export function manyToolName(position: number): string {
  return `many_${String(position).padStart(3, '0')}`;
}

export function manyToolsServer(options: ManyToolsOptions = {}): { fetch(request: Request): Promise<Response> } {
  const count = options.count ?? MANY_TOOLS;
  const pageSize = options.pageSize ?? MANY_PAGE_SIZE;
  const tools = Array.from({ length: count }, (_, index) => {
    const position = index + 1;
    const invoice = position % 20 === 0;
    return {
      name: manyToolName(position),
      title: invoice ? `Create invoice ${position}` : `Look up record ${position}`,
      description: invoice ? 'Creates an invoice. Takes no input.' : 'Returns a fixed record. Takes no input.',
      inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: !invoice, destructiveHint: false, openWorldHint: false },
    };
  });
  return createMcpHandler(() => {
    const server = new Server({ name: 'chickpea-gauntlet-many', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async (request) => {
      const cursor = request.params?.cursor;
      const wait = options.delayMs?.(cursor) ?? 0;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const start = cursor === undefined ? 0 : Number(cursor);
      if (!Number.isInteger(start) || start < 0 || start >= count) throw new Error(`Unknown cursor: ${cursor}`);
      const next = start + pageSize;
      return { tools: tools.slice(start, next), ...(next < count ? { nextCursor: String(next) } : {}) };
    });
    server.setRequestHandler('tools/call', async (request) => {
      const { name } = request.params;
      if (!tools.some((tool) => tool.name === name)) throw new Error(`Unknown tool: ${name}`);
      return { content: [{ type: 'text', text: `gauntlet ${name} ok` }] };
    });
    return server;
  }, { legacy: 'stateless' });
}
