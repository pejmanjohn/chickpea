import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { PrivateTurn } from '../../agents/native-practice.ts';
import type { EngineTiming } from './engine-timing.ts';
import { MAX_ENGINE_RESULT_LENGTH, ToolFailure } from './practice-worker.ts';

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

function toolResult(text: string, error = false) {
  return { ...(error ? { isError: true } : {}), content: [{ type: 'text', text }] };
}

const event = (data: unknown) => 'event: message\ndata: ' + JSON.stringify(data) + '\n\n';

/** Loopback streamable-HTTP MCP endpoint for the tools mounted on this turn. */
export async function startMcpBridge(
  reads: PrivateTurn['reads'],
  beforeResult: () => Promise<void>,
  timing?: EngineTiming,
  canCall: () => boolean = () => true,
) {
  const path = '/' + randomUUID();
  let listed: string | undefined;
  let stream: ServerResponse | undefined;
  let relisted: (() => void) | undefined;
  function catalog(tools = reads) {
    return tools.map(({ name, description, inputSchema }) => ({
      name, description, inputSchema, _meta: { 'anthropic/maxResultSizeChars': MAX_ENGINE_RESULT_LENGTH },
    }));
  }
  // The host binds one pending tool and its continuation permit at a time.
  let tail = Promise.resolve();
  let pending = false;
  let changed = false;
  let onListed: (() => void) | undefined;

  async function refresh(res: ServerResponse) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(event({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
    await new Promise<void>((resolve) => {
      const fallback = setTimeout(done, 5000);
      let settle: NodeJS.Timeout | undefined;
      function done() {
        onListed = undefined;
        clearTimeout(fallback);
        clearTimeout(settle);
        res.off('close', done);
        resolve();
      }
      res.once('close', done);
      // The CLI can start its next model request before it has applied a freshly written list.
      onListed = () => { settle ??= setTimeout(done, 50); };
    });
  }

  async function call(res: ServerResponse, id: unknown, params: Record<string, unknown> | undefined) {
    const reply = { jsonrpc: '2.0', id };
    const read = reads.find(({ name }) => name === params?.name);
    if (!canCall() || !read) return json(res, { ...reply, result: toolResult('This tool is unavailable.', true) });
    const args = record(params?.arguments ?? {});
    if (!args) return json(res, { ...reply, error: { code: -32602, message: 'Invalid arguments' } });
    changed = false;
    try {
      const toolUseId = record(params?._meta)?.['claudecode/toolUseId'];
      let result;
      try {
        const callId = typeof toolUseId === 'string' && toolUseId ? toolUseId : undefined;
        const value = read.callWithImages ? await read.callWithImages(args, callId) : { output: await read.call(args, callId) };
        result = { content: [
          { type: 'text', text: value.output },
          ...(value.images ?? []).map(({ mediaType, bytes }) => ({ type: 'image', mimeType: mediaType, data: bytes })),
        ] };
      } catch (error) {
        if (!(error instanceof ToolFailure)) throw error;
        result = toolResult(error.output, true);
      }
      await beforeResult();
      if (!changed) return json(res, { ...reply, result });
      await refresh(res);
      res.end(event({ ...reply, result }));
    } catch {
      json(res, { ...reply, error: { code: -32603, message: 'Tool call failed' } });
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.url !== path) return void res.writeHead(404).end();
    if (req.method === 'GET' && req.headers.accept?.includes('text/event-stream')) {
      stream?.end();
      stream = res;
      // Claude treats a silent subscription reconnect as a lost tools/call
      // response, even though that POST is still open on another socket.
      const keepAlive = setInterval(() => res.write(':\n\n'), 60_000);
      res.once('close', () => {
        clearInterval(keepAlive);
        if (stream === res) stream = undefined;
      });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      return res.flushHeaders();
    }
    if (req.method !== 'POST') return void res.writeHead(405).end();
    // A slow POST begun while parked must not inherit a later claim.
    const callable = canCall();
    const available = reads;
    const confirm = relisted;
    const started = timing?.now();
    const rpc = record(JSON.parse(await readBody(req))) as Rpc | undefined;
    if (!rpc || typeof rpc.method !== 'string') return void res.writeHead(400).end();
    if (rpc.id === undefined) return void res.writeHead(202).end();
    const reply = { jsonrpc: '2.0', id: rpc.id };
    const params = record(rpc.params);
    if (timing && (rpc.method === 'initialize' || rpc.method === 'tools/list')) {
      const finish = timing.start('cli', rpc.method === 'initialize' ? 'mcp_initialize' : 'mcp_tools_list', started);
      res.once('finish', () => finish());
      res.once('close', () => finish('error'));
    }
    if (rpc.method === 'initialize') {
      return json(res, { ...reply, result: {
        protocolVersion: params?.protocolVersion, capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'chickpea', version: '1.0' },
      } });
    }
    if (rpc.method === 'tools/list') {
      const tools = catalog(available);
      const served = JSON.stringify(tools);
      res.once('finish', () => {
        if (available !== reads || confirm !== relisted) return;
        listed = served;
        confirm?.();
      });
      if (onListed) res.once('finish', onListed);
      return json(res, { ...reply, result: { tools } });
    }
    if (rpc.method === 'tools/call') {
      const previous = tail;
      const done = Promise.withResolvers<void>();
      tail = done.promise;
      try {
        await previous;
        if (!closing && !res.destroyed) {
          pending = true;
          await call(res, rpc.id, callable ? params : undefined);
        }
      } finally {
        pending = false;
        done.resolve();
      }
      return;
    }
    json(res, { ...reply, error: { code: -32601, message: 'Method not found' } });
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
    get pending() { return pending; },
    // A parked list, even another empty one, cannot confirm this claim.
    async mount(next: PrivateTurn['reads'], ms: number) {
      reads = next;
      listed = undefined;
      if (!stream || stream.destroyed) return false;
      const receipt = Promise.withResolvers<boolean>();
      relisted = () => receipt.resolve(true);
      const timeout = setTimeout(() => receipt.resolve(false), ms);
      try {
        stream.write(event({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
        return await receipt.promise;
      } finally {
        clearTimeout(timeout);
        relisted = undefined;
      }
    },
    matches(names: string[]) {
      const remaining = new Set(names);
      return names.length === reads.length && reads.every(({ name }) => remaining.delete(name)) &&
        listed === JSON.stringify(catalog());
    },
    retool(next: PrivateTurn['reads']) {
      reads = next;
      changed = true;
    },
    close() {
      closing ??= new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
