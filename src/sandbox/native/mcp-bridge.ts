import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { PrivateTurn } from '../../agents/native-practice.ts';

const MAX_BODY = 1024 * 1024;

type Rpc = { id?: unknown; method?: unknown; params?: unknown };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function readBody(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('MCP request too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function json(res: ServerResponse, body: unknown) {
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

/** Loopback streamable-HTTP MCP endpoint that carries only this turn's declared reads. */
export async function startMcpBridge(
  reads: PrivateTurn['reads'],
  beforeResult: () => Promise<void>,
): Promise<{ url: string; close(): Promise<void> }> {
  const path = '/' + randomUUID();
  let calling = false;

  async function call(params: Record<string, unknown> | undefined) {
    const read = reads.find(({ name }) => name === params?.name);
    const args = record(params?.arguments ?? {});
    if (!read || !args) return { error: { code: -32602, message: 'Unknown tool or invalid arguments' } };
    if (calling) {
      return { result: { isError: true, content: [{ type: 'text', text: 'Only one tool call can run at a time. Call tools one by one.' }] } };
    }
    calling = true;
    try {
      const toolUseId = record(params?._meta)?.['claudecode/toolUseId'];
      const output = await read.call(args, typeof toolUseId === 'string' && toolUseId ? toolUseId : undefined);
      await beforeResult();
      return { result: { content: [{ type: 'text', text: output }] } };
    } catch {
      return { error: { code: -32603, message: 'Tool call failed' } };
    } finally {
      calling = false;
    }
  }

  async function answer(rpc: Rpc) {
    const params = record(rpc.params);
    if (rpc.method === 'initialize') {
      return { result: {
        protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'practice', version: '1.0' },
      } };
    }
    if (rpc.method === 'tools/list') {
      return { result: { tools: reads.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } };
    }
    if (rpc.method === 'tools/call') return call(params);
    return { error: { code: -32601, message: 'Method not found' } };
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.url !== path) return void res.writeHead(404).end();
    if (req.method !== 'POST') return void res.writeHead(405).end();
    const rpc = record(JSON.parse(await readBody(req))) as Rpc | undefined;
    if (!rpc || typeof rpc.method !== 'string') return void res.writeHead(400).end();
    if (rpc.id === undefined) return void res.writeHead(202).end();
    json(res, { jsonrpc: '2.0', id: rpc.id, ...await answer(rpc) });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  let closing: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${port}${path}`,
    close() {
      closing ??= new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
