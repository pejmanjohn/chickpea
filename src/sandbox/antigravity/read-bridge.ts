import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';

/** A single host-approved read. The host owns the connection, operation
 * journal and response screening. Neither the CLI nor an MCP request gets
 * to choose the resource, operation ID, connection or recipient. */
export interface ApprovedRead {
  name: string;
  description: string;
  field: string;
  value: string;
  signal: AbortSignal;
  authorize(): Promise<boolean>;
  /** Honor cancellation promptly, including any in-flight connector I/O. */
  execute(signal: AbortSignal): Promise<{ output: string; expectedReply: string }>;
}

export type ReadBridge = Awaited<ReturnType<typeof openReadBridge>>;
type Data = Record<string, unknown>;

function record(input: unknown): Data | undefined {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Data : undefined;
}

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > 32_768) throw new Error('MCP request too large.');
    chunks.push(chunk);
  }
  return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
}

function display(value: unknown) {
  return value === undefined || (typeof value === 'string' && value.length <= 2048);
}

export async function openReadBridge(read: ApprovedRead) {
  const { name, description, field, value, authorize, execute } = read;
  const identifier = /^[a-z][a-z0-9_]{0,63}$/;
  if (!identifier.test(name) || !identifier.test(field) || !description.trim() || description.length > 1024 ||
      !value.trim() || value.length > 256 || read.signal.aborted || await authorize() !== true) {
    throw new Error('Unavailable read.');
  }
  const tool = {
    name, description, annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false, required: [field],
      properties: { [field]: { type: 'string', enum: [value] } },
    },
  };
  const path = '/' + randomBytes(24).toString('hex');
  const token = randomBytes(32).toString('hex');
  const credential = Buffer.from('Bearer ' + token);
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, read.signal, AbortSignal.timeout(120_000)]);
  let stage: 'listing' | 'permitted' | 'reading' | 'released' = 'listing';
  let expected: string | undefined;
  let requests = 0;

  function matches(args: unknown) {
    const input = record(args);
    return input !== undefined && Object.hasOwn(input, field) && input[field] === value &&
      display(input.toolSummary) && Object.keys(input).every(key => key === field || key === 'toolSummary');
  }

  // Only a proxied MCP call of the exact name and shape can unlock the
  // corresponding HTTP read. Never approve a shell command by its title.
  function permission(params: Data, toolId: string) {
    if (signal.aborted || stage !== 'listing') return;
    const call = record(params.toolCall);
    const raw = record(call?.rawInput);
    const options = Array.isArray(params.options) ? params.options.map(record) : [];
    const choices = options.filter(item => item?.kind === 'allow_once');
    const id = choices[0]?.optionId;
    if (!call || call.toolCallId !== toolId || call.kind !== 'execute' || typeof call.title !== 'string' ||
        !['MCP Tool ' + name, 'MCP Tool ' + name + '?', 'Run mcp_chickpea_' + name,
          'Run mcp_chickpea_' + name + '?'].includes(call.title) ||
        !raw || raw.ServerName !== 'chickpea' || raw.ToolName !== name ||
        Object.keys(raw).some(key => !['ServerName', 'ToolName', 'Arguments'].includes(key)) ||
        !matches(raw.Arguments) || choices.length !== 1 || typeof id !== 'string' || !id || id.length > 128 ||
        options.filter(item => item?.optionId === id).length !== 1) return;
    stage = 'permitted';
    return id;
  }

  async function allowed() {
    return !signal.aborted && await authorize() === true && !signal.aborted;
  }

  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 5000 }, async (req, res) => {
    function refuse() {
      if (!res.destroyed && !res.headersSent) res.writeHead(403).end();
    }
    try {
      const supplied = Buffer.from(req.headers.authorization ?? '');
      if (req.url !== path || req.headers.origin !== undefined ||
          supplied.length !== credential.length || !timingSafeEqual(supplied, credential) ||
          ++requests > 32 || signal.aborted) return refuse();
      if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
      // A call whose body started before authorization cannot inherit it.
      const permitted = stage === 'permitted';
      const rpc = await body(req);
      if (!rpc || rpc.jsonrpc !== '2.0' || !await allowed() || res.destroyed) return refuse();
      const { method, id } = rpc;
      if (typeof method === 'string' && method.startsWith('notifications/') && id === undefined) {
        return res.writeHead(202).end();
      }
      if (!(typeof id === 'string' && id.length <= 128 || Number.isSafeInteger(id))) return refuse();
      function reply(payload: Data) {
        if (signal.aborted || res.destroyed) return refuse();
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
      }
      const params = record(rpc.params);
      if (method === 'initialize') {
        const protocol = params?.protocolVersion;
        const supported = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
        return reply({ result: {
          protocolVersion: typeof protocol === 'string' && supported.includes(protocol) ? protocol : '2025-06-18',
          capabilities: { tools: {} }, serverInfo: { name: 'chickpea', version: '1' },
        } });
      }
      if (method === 'ping') return reply({ result: {} });
      if (method === 'tools/list') return reply({ result: { tools: [tool] } });
      if (method !== 'tools/call') return reply({ error: { code: -32601, message: 'Unavailable' } });
      if (!permitted || stage !== 'permitted' || params?.name !== name || !matches(params.arguments)) return refuse();
      stage = 'reading';
      // The request is complete. The connector runs under the turn's abort
      // signal and deadline, outside the socket's slow-upload timeout.
      req.socket.setTimeout(0);
      const { output, expectedReply } = await execute(signal);
      if (!output.trim() || output.length > 16_384 || !expectedReply.trim() || expectedReply.length > 16_384 ||
          [output, expectedReply].some(text => text.includes(token) || text.includes(path)) ||
          !await allowed() || res.destroyed) return refuse();
      expected = expectedReply;
      stage = 'released';
      return reply({ result: { content: [{ type: 'text', text: output }] } });
    } catch {
      refuse();
    }
  });
  server.maxConnections = 8;
  server.setTimeout(5000, socket => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string' || signal.aborted) {
    server.close();
    throw new Error('Unavailable read.');
  }
  function revoke() {
    stop.abort();
    expected = undefined;
  }
  let closing: Promise<void> | undefined;
  return {
    server: {
      name: 'chickpea', type: 'http', url: 'http://127.0.0.1:' + address.port + path,
      headers: [{ name: 'Authorization', value: credential.toString() }],
    },
    permission,
    released: () => !signal.aborted && expected !== undefined,
    accepts: (text: string) => !signal.aborted && expected !== undefined && text === expected,
    revoke,
    close() {
      revoke();
      if (!closing) {
        closing = new Promise<void>(resolve => server.close(() => resolve()));
        server.closeAllConnections();
      }
      return closing;
    },
  };
}
