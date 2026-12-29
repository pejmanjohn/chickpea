import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { isDeepStrictEqual } from 'node:util';

import { bindNativeTools } from '../../agents/native-tool-name.ts';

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

/** Synchronous, side-effect-free check of the entire terminal answer. */
type ReviewReply = (text: string) => boolean;
type ReadResult = { output: string } & (
  | { expectedReply: string; more?: never; reviewReply?: never }
  | { more: true; expectedReply?: never; reviewReply?: never }
  // The agent can finish here or ask for another read. Each new read
  // replaces this check, so bind it to all evidence needed for the answer.
  | { reviewReply: ReviewReply; expectedReply?: never; more?: never }
);
type ExecuteRead = (signal: AbortSignal) => Promise<ReadResult>;

/** The host supplies reviewed declarations and validates each proposed
 * operation against the current turn. Preparing is synchronous and has no
 * effects. Only the returned closure may perform the approved read. The
 * CLI supplies callId for correlation. The host owns the operation ID,
 * result screening and the decision to allow another read. */
export interface ApprovedReadCatalog {
  tools: readonly { name: string; description: string; inputSchema: Data }[];
  /** Omit to require at least one read, even if the agent already has context. */
  reviewWithoutRead?: ReviewReply;
  /** Decline a read that would need more calls than remainingAfter allows. */
  prepare(name: string, args: Data, call: { callId: string; remainingAfter: number }): ExecuteRead | undefined;
}

export type ReadBridge = Awaited<ReturnType<typeof openReadCatalog>>;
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

// Keep the original one-use assignment closed to any other argument or read.
export async function openReadBridge(read: ApprovedRead) {
  const { name, description, field, value, execute } = read;
  const identifier = /^[a-z][a-z0-9_]{0,63}$/;
  if (!identifier.test(name) || !identifier.test(field) || !value.trim() || value.length > 256) {
    throw new Error('Unavailable read.');
  }
  return openCatalog({
    tools: [{ name, description, inputSchema: {
      type: 'object', additionalProperties: false, required: [field],
      properties: { [field]: { type: 'string', enum: [value] } },
    } }],
    prepare(_, args) {
      if (!isDeepStrictEqual(args, { [field]: value })) return;
      return async signal => {
        const { output, expectedReply } = await execute(signal);
        return { output, expectedReply };
      };
    },
  }, read, 1);
}

const MAX_READS = 12;

type Access = Pick<ApprovedRead, 'signal' | 'authorize'>;

export function openReadCatalog(catalog: ApprovedReadCatalog, access: Access) {
  return openCatalog(catalog, access, MAX_READS);
}

async function openCatalog(catalog: ApprovedReadCatalog, access: Access, maxReads: number) {
  const { signal: lifetime, authorize } = access;
  const { tools, reviewWithoutRead } = catalog;
  if ((reviewWithoutRead !== undefined && typeof reviewWithoutRead !== 'function') ||
      !tools.length || tools.length > 128 || new Set(tools.map(tool => tool.name)).size !== tools.length ||
      tools.some(tool => !tool.name.trim() || !tool.description.trim() || tool.description.length > 1024 ||
        tool.inputSchema.type !== 'object' || Object.hasOwn(record(tool.inputSchema.properties) ?? {}, 'toolSummary'))) {
    throw new Error('Unavailable read.');
  }
  // A fixed assignment already has its CLI name. Allow each additional
  // read a call, a list refresh, a ping and a transport probe.
  const maxRequests = 32 + 4 * (maxReads - 1);
  const reserved = maxReads === 1 ? /^$/ : /^(mcp__|cp_)/;
  const bindings = bindNativeTools(tools, reserved, tool => structuredClone(tool.inputSchema));
  if (!bindings) throw new Error('Unavailable read.');
  const aliases = bindings.tools;
  const listing = bindings.reads.map(tool => ({
    ...tool, annotations: { readOnlyHint: true, destructiveHint: false },
  }));
  if (Buffer.byteLength(JSON.stringify(listing)) > 512 * 1024 || lifetime.aborted || await authorize() !== true ||
      lifetime.aborted) throw new Error('Unavailable read.');
  const path = '/' + randomBytes(24).toString('hex');
  const token = randomBytes(32).toString('hex');
  const credential = Buffer.from('Bearer ' + token);
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, lifetime, AbortSignal.timeout(120_000)]);
  const validText = (text: unknown) => typeof text === 'string' && text.trim() && text.length <= 16_384 &&
    !text.includes(token) && !text.includes(path);
  const calls = new Set<string>();
  let pending: { id: string; alias: string; args: Data; execute: ExecuteRead } | undefined;
  let stage: 'ready' | 'permitted' | 'reading' | 'released' | 'done' = 'ready';
  let approval: string | ReviewReply | undefined = reviewWithoutRead;
  let requests = 0;

  function ready() {
    return !signal.aborted && stage === 'ready' && calls.size < maxReads;
  }

  function argumentsOf(args: unknown) {
    const input = record(args);
    if (!input || !display(input.toolSummary)) return;
    const { toolSummary: _, ...rest } = input;
    return rest;
  }

  // Only a proxied MCP call of the exact name and shape can unlock the
  // corresponding HTTP read. Never approve a shell command by its title.
  function permission(params: Data, toolId: string) {
    if (!ready() || !toolId || toolId.length > 256 || calls.has(toolId)) return;
    const call = record(params.toolCall);
    const raw = record(call?.rawInput);
    const alias = raw?.ToolName;
    if (typeof alias !== 'string') return;
    const name = aliases.get(alias);
    const args = argumentsOf(raw?.Arguments);
    const options = Array.isArray(params.options) ? params.options.map(record) : [];
    const choices = options.filter(item => item?.kind === 'allow_once');
    const id = choices[0]?.optionId;
    if (!call || call.toolCallId !== toolId || call.kind !== 'execute' || typeof call.title !== 'string' ||
        !['MCP Tool ' + alias, 'MCP Tool ' + alias + '?', 'Run mcp_chickpea_' + alias,
          'Run mcp_chickpea_' + alias + '?'].includes(call.title) ||
        !raw || raw.ServerName !== 'chickpea' || !name || !args ||
        Object.keys(raw).some(key => !['ServerName', 'ToolName', 'Arguments'].includes(key)) ||
        choices.length !== 1 || typeof id !== 'string' || !id || id.length > 128 ||
        options.filter(item => item?.optionId === id).length !== 1) return;
    const execute = catalog.prepare(name, structuredClone(args), {
      callId: toolId, remainingAfter: maxReads - calls.size - 1,
    });
    if (!execute || !ready()) return;
    calls.add(toolId);
    approval = undefined;
    pending = { id: toolId, alias, args, execute };
    stage = 'permitted';
    return id;
  }

  // A second call needs both a screened HTTP result and the matching ACP
  // completion. An exact reply permanently closes the catalog to new calls.
  function complete(toolId: string) {
    if (signal.aborted || stage !== 'released' || pending?.id !== toolId) return false;
    pending = undefined;
    stage = typeof approval === 'string' || calls.size === maxReads ? 'done' : 'ready';
    return true;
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
          ++requests > maxRequests || signal.aborted) return refuse();
      if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
      // A call whose body started before authorization cannot inherit it.
      const permitted = stage === 'permitted' ? pending : undefined;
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
      if (method === 'tools/list') return reply({ result: { tools: listing } });
      if (method !== 'tools/call') return reply({ error: { code: -32601, message: 'Unavailable' } });
      if (!permitted || permitted !== pending || stage !== 'permitted' || params?.name !== permitted.alias ||
          !isDeepStrictEqual(argumentsOf(params.arguments), permitted.args)) return refuse();
      stage = 'reading';
      // The request is complete. The connector runs under the turn's abort
      // signal and deadline, outside the socket's slow-upload timeout.
      req.socket.setTimeout(0);
      const result = await permitted.execute(signal);
      const { output, expectedReply, reviewReply } = result;
      if (result.more === true) {
        if (expectedReply !== undefined || reviewReply !== undefined || calls.size >= maxReads) return refuse();
      } else if (reviewReply !== undefined) {
        if (typeof reviewReply !== 'function' || expectedReply !== undefined || result.more !== undefined) return refuse();
      } else if (result.more !== undefined || !validText(expectedReply)) return refuse();
      if (!validText(output) || !await allowed() || res.destroyed) return refuse();
      approval = expectedReply ?? reviewReply;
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
    approval = undefined;
  }
  function released() {
    return !signal.aborted && (typeof approval === 'string' ||
      (typeof approval === 'function' && (stage === 'ready' || stage === 'done')));
  }
  function accepts(text: string) {
    if (!released() || !validText(text)) return false;
    if (typeof approval !== 'function') return text === approval;
    return approval(text) === true && !signal.aborted;
  }
  let closing: Promise<void> | undefined;
  return {
    server: {
      name: 'chickpea', type: 'http', url: 'http://127.0.0.1:' + address.port + path,
      headers: [{ name: 'Authorization', value: credential.toString() }],
    },
    ready, permission, complete,
    released, accepts,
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
