/**
 * A streamable-HTTP MCP server at one URL, answered in process. The Node MCP
 * transport sends every request through `https.request` pinned to the
 * address the guard checked (config/mcp-url.ts), so this replaces that one
 * function for the stub's origin and passes everything else through.
 */
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';

type JsonRpc = { jsonrpc: '2.0'; id?: number | string; method: string; params?: Record<string, unknown> };

export interface StubMcpServer {
  /** Every tool the server was asked to run, in order. */
  calls: string[];
  restore(): void;
}

export function installStubMcpServer(url: string, tools: readonly string[], fixture?: {
  inputSchema: object;
  description?: string;
  toolStream?: 'complete' | 'interrupted' | undefined;
  onRequest?(method: string, authorization: string | undefined): Promise<401 | 403 | 307 | void>;
  answer(args: unknown): string | Error;
}): StubMcpServer {
  const origin = new URL(url).origin;
  const original = https.request;
  const calls: string[] = [];
  const answer = (message: JsonRpc): unknown => {
    switch (message.method) {
      case 'initialize':
        return {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'stub-orders', version: '1.0.0' },
        };
      case 'tools/list':
        return {
          tools: tools.map((name) => ({
            name, description: fixture?.description ?? `The stub ${name}.`, inputSchema: fixture?.inputSchema ?? { type: 'object', properties: {} },
          })),
        };
      case 'tools/call':
        calls.push(String(message.params?.name));
        const result = fixture?.answer(message.params?.arguments) ?? 'stub answer';
        if (result instanceof Error) return { isError: true, content: [{ type: 'text', text: result.message }] };
        return { content: [{ type: 'text', text: result }] };
      default:
        return {};
    }
  };
  const respond = async (method: string, payload: Buffer | undefined, authorization?: string) => {
    if (method !== 'POST' || !payload) {
      await fixture?.onRequest?.(method, authorization);
      return { status: 405, body: undefined };
    }
    const parsed = JSON.parse(payload.toString('utf8')) as JsonRpc | JsonRpc[];
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const message of messages) {
      const status = await fixture?.onRequest?.(message.method, authorization);
      if (status) return { status, body: 'Request refused' };
    }
    const replies = messages
      .filter((message) => message.id !== undefined)
      .map((message) => ({ jsonrpc: '2.0', id: message.id, result: answer(message) }));
    if (replies.length === 0) return { status: 202, body: undefined };
    if (fixture?.toolStream && messages[0]?.method === 'tools/call') {
      const priming = 'retry: 1\nid: order-42\nevent: priming\ndata: waiting\n\n';
      const result = fixture.toolStream === 'complete' ? 'data: ' + JSON.stringify(replies[0]) + '\n\n' : '';
      return { status: 200, body: priming + result, contentType: 'text/event-stream' };
    }
    return { status: 200, body: JSON.stringify(Array.isArray(parsed) ? replies : replies[0]) };
  };
  const stub = ((target: string | URL, options: { method?: string; headers?: Record<string, string> }, callback: (incoming: Readable) => void) => {
    if (new URL(String(target)).origin !== origin) {
      return (original as (...args: unknown[]) => unknown)(target, options, callback);
    }
    const outgoing = Object.assign(new EventEmitter(), {
      end(payload?: Buffer) {
        void respond(options.method ?? 'GET', payload, options.headers?.authorization).then(({ status, body, contentType }) => {
          const incoming = Object.assign(new Readable({ read() {} }), {
            statusCode: status,
            statusMessage: status === 200 ? 'OK' : 'Stub',
            rawHeaders: status === 307 ? ['location', url] : body === undefined ? [] : ['content-type', contentType ?? 'application/json'],
          });
          callback(incoming);
          if (body !== undefined) incoming.push(Buffer.from(body));
          incoming.push(null);
        }).catch((error) => outgoing.emit('error', error));
      },
    });
    return outgoing;
  }) as unknown as typeof https.request;
  https.request = stub;
  syncBuiltinESMExports();
  return {
    calls,
    restore() {
      https.request = original;
      syncBuiltinESMExports();
    },
  };
}
